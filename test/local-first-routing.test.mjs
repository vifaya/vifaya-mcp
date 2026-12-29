import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import {
  dispatchLocalFirstCommand,
  signLocalRequest,
  VifayaRelayClient,
} from '../dist/index.js';

function signResponse(secret, statusCode, operationId, rawBody) {
  const bodyHash = createHash('sha256').update(rawBody, 'utf8').digest('hex');
  return createHmac('sha256', secret)
    .update(`${statusCode}\n${operationId}\n${bodyHash}`, 'utf8')
    .digest('hex');
}

test('Local-first executes over 127.0.0.1 bypassing HTTP_PROXY without touching Cloud Relay', async () => {
  const secret = 'vf_loc_secret_key_for_test_0123456789abcdef';
  const credId = 'lcred_test_1';
  const received = [];

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const opId = req.headers['x-vifaya-local-operation-id'];
      const ts = req.headers['x-vifaya-local-timestamp'];
      const nonce = req.headers['x-vifaya-local-nonce'];
      const providedSig = req.headers['x-vifaya-local-signature'];
      const bodyHash = createHash('sha256').update(rawBody, 'utf8').digest('hex');
      const expected = signLocalRequest({
        secret,
        method: req.method,
        path: req.url,
        bodySha256Hex: bodyHash,
        timestampMs: String(ts),
        nonce: String(nonce),
        operationId: String(opId),
      });
      assert.equal(providedSig, expected);
      received.push(JSON.parse(rawBody));

      const outBody = JSON.stringify({ ok: true, operationId: opId, status: 'applied', disposition: 'applied' });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Vifaya-Local-Response-Sig': signResponse(secret, 200, String(opId), outBody),
      });
      res.end(outBody);
    });
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const prevProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = 'http://127.0.0.1:1';
  let relayTouched = false;

  const relay = new VifayaRelayClient({
    apiBase: 'https://vifaya.app',
    deviceId: 'dev_1',
    token: 'vf_agt_1',
    localCommand: { port, credentialId: credId, secret },
    webSocketFactory: () => {
      relayTouched = true;
      throw new Error('Should not connect Relay when local direct succeeds');
    },
    log: () => {},
  });

  try {
    const ack = await relay.sendNotify({ source: 'Codex', body: 'Direct local OK' });
    assert.equal(ack.disposition, 'applied');
    assert.equal(relayTouched, false);
    assert.equal(received.length, 1);
    assert.equal(received[0].commandType, 'usb_notify');
  } finally {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
    relay.close();
    server.close();
  }
});

test('Local-first rejects spoofed loopback response signature and never falls back on OTA/401', async () => {
  const secret = 'vf_loc_secret_key_for_test_spoof';
  let mode = 'spoof';

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const opId = String(req.headers['x-vifaya-local-operation-id']);
      if (mode === 'spoof') {
        const out = JSON.stringify({ ok: true, status: 'applied' });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Vifaya-Local-Response-Sig': '0'.repeat(64),
        });
        res.end(out);
        return;
      }
      if (mode === 'ota') {
        const out = JSON.stringify({ ok: false, error: 'OTA_IN_PROGRESS', status: 'rejected' });
        res.writeHead(409, {
          'Content-Type': 'application/json',
          'X-Vifaya-Local-Response-Sig': signResponse(secret, 409, opId, out),
        });
        res.end(out);
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'ACCOUNT_MISMATCH' }));
    });
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const spoofRes = await dispatchLocalFirstCommand(
      { port, credentialId: 'c1', secret },
      { operationId: 'op_s1', commandType: 'usb_notify', payload: { body: 'hi' } }
    );
    assert.equal(spoofRes.kind, 'terminal_error');
    assert.equal(spoofRes.code, 'LOCAL_RESPONSE_SIGNATURE_INVALID');

    mode = 'ota';
    const otaRes = await dispatchLocalFirstCommand(
      { port, credentialId: 'c1', secret },
      { operationId: 'op_s2', commandType: 'usb_notify', payload: { body: 'hi' } }
    );
    assert.equal(otaRes.kind, 'terminal_error');
    assert.equal(otaRes.code, 'OTA_IN_PROGRESS');

    mode = 'acct';
    const acctRes = await dispatchLocalFirstCommand(
      { port, credentialId: 'c1', secret },
      { operationId: 'op_s3', commandType: 'usb_notify', payload: { body: 'hi' } }
    );
    assert.equal(acctRes.kind, 'terminal_error');
    assert.equal(acctRes.code, 'ACCOUNT_MISMATCH');
  } finally {
    server.close();
  }
});

test('Local-first recovers ACK loss via /v1/local/operation without duplicating on Relay, and falls back on HOST_DISCONNECTED', async () => {
  const secret = 'vf_loc_secret_ack_loss';
  const executed = new Map();
  let mode = 'drop_after_exec';

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const opId = String(req.headers['x-vifaya-local-operation-id']);
      if (req.url === '/v1/local/command') {
        if (mode === 'host_disconnected') {
          const out = JSON.stringify({ ok: false, status: 'failedBeforeExecution', error: 'HOST_DISCONNECTED' });
          res.writeHead(503, {
            'Content-Type': 'application/json',
            'X-Vifaya-Local-Response-Sig': signResponse(secret, 503, opId, out),
          });
          res.end(out);
          return;
        }
        // Execute locally, then drop the TCP connection before sending ACK!
        executed.set(opId, { ok: true, operationId: opId, status: 'applied', disposition: 'applied' });
        req.socket.destroy();
        return;
      }
      if (req.url === '/v1/local/operation') {
        const rec = executed.get(opId);
        const out = JSON.stringify(rec ?? { error: 'OPERATION_NOT_FOUND' });
        const status = rec ? 200 : 404;
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'X-Vifaya-Local-Response-Sig': signResponse(secret, status, opId, out),
        });
        res.end(out);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    // 1. ACK dropped after local execution -> recovers via /v1/local/operation as completed (NO Relay duplicate!)
    const recovered = await dispatchLocalFirstCommand(
      { port, credentialId: 'c1', secret },
      { operationId: 'op_drop_1', commandType: 'remind_set', payload: { durationSec: 60 } }
    );
    assert.equal(recovered.kind, 'completed');
    assert.equal(recovered.disposition, 'applied');

    // 2. Desktop does not own badge locally (503 failedBeforeExecution) -> cleanly falls back to Cloud Relay!
    mode = 'host_disconnected';
    const fb = await dispatchLocalFirstCommand(
      { port, credentialId: 'c1', secret },
      { operationId: 'op_fb_1', commandType: 'remind_set', payload: { durationSec: 60 } }
    );
    assert.equal(fb.kind, 'fallback');
    assert.equal(fb.reason, 'HOST_DISCONNECTED');
  } finally {
    server.close();
  }
});
