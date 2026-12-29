import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeviceRegistry, sanitizeMcpPayload, toSafeMcpError, VifayaMcpServer } from '../dist/index.js';
import { MockRelayCore } from './helpers/mock-relay-core.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('Zero-config stdio MCP starts with empty storeDir and returns PAIRING_REQUIRED before pairing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-zero-cfg-'));
  const cliPath = join(repoRoot, 'dist', 'cli.js');
  const child = spawn(process.execPath, [cliPath, 'mcp', '--store-dir', dir], {
    env: { PATH: process.env.PATH, HOME: dir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buf = '';
  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });
  const send = obj => child.stdin.write(`${JSON.stringify(obj)}\n`);
  const waitForId = async id => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const hit = responses.find(r => r.id === id);
      if (hit) return hit;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`Timeout waiting for response id=${id}`);
  };

  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const init = await waitForId(1);
    assert.equal(init.result.serverInfo.name, '@vifaya/mcp-server');

    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const list = await waitForId(2);
    const names = list.result.tools.map(t => t.name);
    assert.ok(names.includes('badge_connect_start'));
    assert.ok(names.includes('badge_connect_finish'));

    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'badge_list_devices', arguments: {} } });
    const devs = await waitForId(3);
    assert.equal(devs.result.structuredContent.paired, false);
    assert.deepEqual(devs.result.structuredContent.devices, []);

    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'badge_show_text', arguments: { text: 'Hi' } } });
    const errRes = await waitForId(4);
    assert.equal(errRes.result.isError, true);
    assert.equal(errRes.result.structuredContent.error, 'PAIRING_REQUIRED');
  } finally {
    child.stdin.end();
    await new Promise(r => child.once('close', r));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Corrupt credentials.json fails closed even with allowMissing=true', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-corrupt-'));
  try {
    await writeFile(join(dir, 'credentials.json'), '{not-valid-json', { mode: 0o600 });
    await assert.rejects(
      () => DeviceRegistry.openProfile('production-codex', { storeDir: dir, allowMissing: true }),
      /CREDENTIALS_CORRUPT/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('In-MCP badge_connect_start -> approve -> badge_connect_finish hot-reloads and controls badge without restart or secret leaks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-inmcp-pair-'));
  const rawDeviceId = 'RAW_DEV_SENTINEL_999';
  const rawToken = 'vf_agt_SENTINEL_SECRET_XYZ_123456';
  const rawTokenId = 'tok_SENTINEL_ID_777';
  const rawAccountRef = 'acct_SENTINEL_REF_888';

  let pendingReq = null;
  const desktopServer = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url === '/v1/pair/request') {
        pendingReq = {
          requestId: 'req_SENTINEL_123',
          pollSecretHash: body.pollSecretHash,
          client: body.client,
          approved: true,
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ requestId: pendingReq.requestId, deviceName: 'My Desk Badge', expiresInSec: 90, ackTtlSec: 45 }));
        return;
      }
      if (req.url === '/v1/pair/poll') {
        const hash = createHash('sha256').update(body.pollSecret, 'utf8').digest('hex');
        assert.equal(hash, pendingReq.pollSecretHash);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'approved',
            requestId: pendingReq.requestId,
            env: 'production',
            apiBase: 'https://vifaya.app',
            accountRef: rawAccountRef,
            deviceId: rawDeviceId,
            deviceName: 'My Desk Badge',
            modelId: 'vifaya-badge',
            tokenId: rawTokenId,
            token: rawToken,
            setAsDefault: true,
            voiceAgentApproved: false,
            voiceRoutingMode: null,
          })
        );
        return;
      }
      if (req.url === '/v1/pair/ack') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            status: 'acknowledged',
            requestId: pendingReq.requestId,
            env: 'production',
            client: pendingReq.client,
            accountRef: rawAccountRef,
            deviceId: rawDeviceId,
            tokenId: rawTokenId,
            voiceAgentApproved: false,
            voiceOwner: false,
            effectiveVoiceEnabled: false,
            voiceRoutingMode: null,
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(resolveListen => desktopServer.listen(0, '127.0.0.1', resolveListen));
  const port = desktopServer.address().port;

  // Wire mock relay so post-pairing badge_show_text succeeds immediately in the same process
  const sockets = new Set();
  const core = new MockRelayCore({
    getWebSockets: () => [...sockets].filter(s => s.closed === null),
    acceptWebSocket: ws => sockets.add(ws),
  });
  const hostSent = [];
  const hostWs = {
    attachment: null,
    closed: null,
    send(data) {
      const msg = JSON.parse(data);
      hostSent.push(msg);
      if (msg.type === 'forward_command') {
        core.handleMessage(hostWs, JSON.stringify({ type: 'command_result', reqId: msg.reqId, toClientId: msg.fromClientId, ok: true, disposition: 'applied' }));
      }
    },
    close() { this.closed = { code: 1000 }; },
    serializeAttachment(a) { this.attachment = a; },
    deserializeAttachment() { return this.attachment; },
  };
  core.acceptUpgrade(
    new Request('https://relay.internal/ws', {
      headers: {
        Upgrade: 'websocket',
        'X-Relay-Client-Id': 'host-desktop',
        'X-Relay-Role': 'owner',
        'X-Relay-Platform': 'macos',
        'X-Relay-Label': 'Desktop',
        'X-Relay-Is-Agent': '0',
        'X-Relay-Scopes': '["*"]',
      },
    }),
    hostWs
  );
  core.handleMessage(hostWs, JSON.stringify({ type: 'host_state', isHost: true, batteryPercent: 95 }));

  const wsFactory = () => {
    const listeners = new Map();
    const emit = (t, e) => { for (const fn of listeners.get(t) ?? []) fn(e); };
    const serverSide = {
      attachment: null,
      closed: null,
      send(data) { queueMicrotask(() => emit('message', { data })); },
      close(code = 1000) { this.closed = { code }; clientSide.readyState = 3; queueMicrotask(() => emit('close', { code })); },
      serializeAttachment(a) { this.attachment = a; },
      deserializeAttachment() { return this.attachment; },
    };
    const clientSide = {
      readyState: 0,
      send(data) { core.handleMessage(serverSide, data); },
      close(code = 1000) { serverSide.close(code); core.handleClose(serverSide, code); },
      addEventListener(t, fn) { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t).add(fn); },
      removeEventListener(t, fn) { listeners.get(t)?.delete(fn); },
    };
    core.acceptUpgrade(
      new Request('https://relay.internal/ws', {
        headers: {
          Upgrade: 'websocket',
          'X-Relay-Client-Id': 'mcp-hotreload',
          'X-Relay-Role': 'editor',
          'X-Relay-Platform': 'mcp',
          'X-Relay-Is-Agent': '1',
          'X-Relay-Scopes': JSON.stringify(['device:push_text', 'device:notify', 'device:remind', 'device:progress', 'device:interact']),
        },
      }),
      serverSide
    );
    queueMicrotask(() => { clientSide.readyState = 1; emit('open', {}); });
    return clientSide;
  };

  const registry = await DeviceRegistry.openProfile('production-codex', {
    allowMissing: true,
    storeDir: dir,
    watchIntervalMs: 0,
    pairingPortOverride: port,
    registerVoiceOnConnect: false,
    webSocketFactory: wsFactory,
    log: () => {},
  });
  const server = new VifayaMcpServer(registry, { writeOut: () => {} });

  const assertNoSecrets = obj => {
    const dump = JSON.stringify(obj);
    for (const s of [rawDeviceId, rawToken, rawTokenId, rawAccountRef, 'req_SENTINEL_123', dir]) {
      assert.ok(!dump.includes(s), `MCP output leaked sensitive value: ${s}`);
    }
  };

  try {
    const startResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'badge_connect_start', arguments: {} },
    });
    assert.equal(startResp.result.structuredContent.status, 'pending_approval');
    assert.match(startResp.result.structuredContent.confirmCode, /^\d{6}$/);
    assertNoSecrets(startResp);

    const finishResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'badge_connect_finish', arguments: {} },
    });
    assert.equal(finishResp.result.structuredContent.status, 'connected');
    assert.equal(finishResp.result.structuredContent.device, 'dev_1');
    assertNoSecrets(finishResp);

    // Passive MCP server must NEVER claim aibot capability after in-MCP pairing
    await new Promise(r => setTimeout(r, 20));
    assert.equal(core.getPresence().processors.aibotReady, false);

    // Immediately push text in the exact same MCP process without restarting!
    const textResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'badge_show_text', arguments: { text: 'Paired Live!' } },
    });
    assert.equal(textResp.result.structuredContent.ok, true);
    assert.equal(textResp.result.structuredContent.device, 'dev_1');
    assertNoSecrets(textResp);
    assert.ok(hostSent.some(m => m.commandType === 'push_text_card' && m.payload.text === 'Paired Live!'));
  } finally {
    registry.close();
    desktopServer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('mcp-output redacts sensitive keys, tokens, paths, and maps unknown errors safely', () => {
  const cleaned = sanitizeMcpPayload(
    {
      deviceId: 'raw-dev-123',
      token: 'vf_agt_secret',
      nested: { message: 'Failed at /Users/alice/.vifaya/credentials.json with Bearer secret_token_123456' },
    },
    { knownDeviceIds: new Map([['raw-dev-123', 'dev_1']]), forbiddenSecrets: ['vf_agt_secret'] }
  );
  assert.equal(cleaned.device, 'dev_1');
  assert.equal(cleaned.deviceId, undefined);
  assert.equal(cleaned.token, undefined);
  assert.ok(!JSON.stringify(cleaned).includes('vf_agt_secret'));
  assert.ok(!JSON.stringify(cleaned).includes('/Users/alice/.vifaya'));
  assert.ok(!JSON.stringify(cleaned).includes('secret_token_123456'));

  const safeErr = toSafeMcpError(new Error('raw stack /Users/alice/.vifaya/credentials.json vf_agt_abc123'));
  assert.equal(safeErr.code, 'INTERNAL_ERROR');
  assert.ok(!safeErr.message.includes('vf_agt_abc123'));
  assert.ok(!safeErr.message.includes('/Users/alice'));
});
