import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  connectFinish,
  connectStart,
  DeviceRegistry,
  loadPendingPair,
  loadProfile,
  parsePendingRecord,
  pendingPairPath,
  savePendingPair,
  upsertPairedDevice,
  validateApiBaseForEnv,
  VifayaBotDaemon,
  VifayaMcpServer,
  VifayaRelayClient,
  withCredentialsLock,
} from '../dist/index.js';

class MockWebSocket {
  static instances = [];
  readyState = 0;
  sent = [];
  listeners = new Map();
  constructor(url, headers) {
    this.url = url;
    this.headers = headers;
    MockWebSocket.instances.push(this);
  }
  addEventListener(type, fn) {
    const arr = this.listeners.get(type) || [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  emit(type, ev = {}) {
    for (const fn of this.listeners.get(type) || []) fn(ev);
  }
  open() {
    this.readyState = 1;
    this.emit('open', {});
  }
  send(data) {
    this.sent.push(data);
  }
  receiveJson(obj) {
    this.emit('message', { data: JSON.stringify(obj) });
  }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code, reason });
  }
}

const TEST_STAGING_API_BASE = 'https://staging.vifaya.test';
process.env.VIFAYA_STAGING_API_BASE = TEST_STAGING_API_BASE;

test('credentials-store enforces env apiBase allowlist, accountRef isolation, stable aliases, and voiceEnabled local mutex', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-cred-test-'));
  try {
    // Allowlist enforcement: staging fails closed when VIFAYA_STAGING_API_BASE is unset
    delete process.env.VIFAYA_STAGING_API_BASE;
    assert.throws(() => validateApiBaseForEnv('staging', TEST_STAGING_API_BASE), /UNTRUSTED_API_BASE/);
    process.env.VIFAYA_STAGING_API_BASE = TEST_STAGING_API_BASE;

    assert.equal(validateApiBaseForEnv('production', 'https://vifaya.app/'), 'https://vifaya.app');
    assert.equal(
      validateApiBaseForEnv('staging', TEST_STAGING_API_BASE),
      TEST_STAGING_API_BASE
    );
    assert.throws(() => validateApiBaseForEnv('production', 'https://evil.example'), /UNTRUSTED_API_BASE/);
    assert.throws(() => validateApiBaseForEnv('staging', 'https://staging-devices.vifaya.app'), /UNTRUSTED_API_BASE/);

    // Fail-closed: omitting voiceAuthorized MUST default to voiceEnabled=false and voiceRoutingMode=null
    const rFailClosed = await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'cursor',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_aaaa',
      deviceId: 'raw-device-A',
      deviceName: 'Desk Moodi',
      modelId: 'vifaya-badge',
      tokenId: 'tok_cursor_1',
      token: 'vf_agt_cursor_1',
      setAsDefault: false,
    });
    assert.equal(rFailClosed.voiceEnabled, false);
    assert.equal(rFailClosed.voiceRoutingMode, null);

    // Empty modelId MUST be rejected (no moodi-s3 fallback)
    await assert.rejects(
      () =>
        upsertPairedDevice({
          storeDir: dir,
          env: 'staging',
          client: 'codex',
          apiBase: 'https://staging.vifaya.test',
          accountRef: 'acct_aaaa',
          deviceId: 'raw-device-A',
          deviceName: 'Desk Moodi',
          modelId: '   ',
          tokenId: 'tok_empty_model',
          token: 'vf_agt_empty_model',
          setAsDefault: false,
          voiceAuthorized: true,
        }),
      /INVALID_PAIRING_PAYLOAD/
    );

    // First voice-authorized device in staging-codex becomes dev_1, default, voiceEnabled=true
    const r1 = await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_aaaa',
      deviceId: 'raw-device-A',
      deviceName: 'Desk Moodi',
      modelId: 'vifaya-badge',
      tokenId: 'tok_a1',
      token: 'vf_agt_a1',
      setAsDefault: false,
      voiceAuthorized: true,
      effectiveVoiceEnabled: true,
      voiceRoutingMode: 'wake_word',
    });
    assert.equal(r1.profileName, 'staging-codex');
    assert.equal(r1.alias, 'dev_1');
    assert.equal(r1.isDefault, true);
    assert.equal(r1.voiceEnabled, true);
    assert.equal(r1.voiceRoutingMode, 'wake_word');
    assert.equal(r1.previousTokenId, null);

    // Restart/reload preserves persisted voiceRoutingMode
    const loadedCodex = await loadProfile('staging-codex', { storeDir: dir });
    assert.equal(loadedCodex.profile.devices['raw-device-A'].modelId, 'vifaya-badge');
    assert.equal(loadedCodex.profile.devices['raw-device-A'].voiceRoutingMode, 'wake_word');

    // Check POSIX file mode 0600 on credentials.json
    if (process.platform !== 'win32') {
      const st = await stat(join(dir, 'credentials.json'));
      assert.equal(st.mode & 0o777, 0o600);
    }

    // Second device in same profile gets dev_2 and does NOT hijack default unless setAsDefault=true
    const r2 = await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_aaaa',
      deviceId: 'raw-device-B',
      deviceName: 'Backpack Moodi',
      modelId: 'vifaya-badge',
      tokenId: 'tok_b1',
      token: 'vf_agt_b1',
      setAsDefault: false,
      voiceAuthorized: true,
      effectiveVoiceEnabled: true,
      voiceRoutingMode: 'direct_ai',
    });
    assert.equal(r2.alias, 'dev_2');
    assert.equal(r2.isDefault, false);
    assert.equal(r2.voiceEnabled, true);
    assert.equal(r2.voiceRoutingMode, 'direct_ai');

    // Pairing same device A into a second client (staging-claude) triggers local voiceEnabled mutex!
    const r3 = await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'claude',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_aaaa',
      deviceId: 'raw-device-A',
      deviceName: 'Desk Moodi',
      modelId: 'vifaya-badge',
      tokenId: 'tok_a_claude',
      token: 'vf_agt_a_claude',
      setAsDefault: false,
      voiceAuthorized: true,
      voiceRoutingMode: 'wake_word',
    });
    assert.equal(r3.profileName, 'staging-claude');
    assert.equal(r3.alias, 'dev_1');
    assert.equal(r3.voiceEnabled, false);
    assert.equal(r3.voiceRoutingMode, null);
    assert.equal(r3.voiceOwnerProfile, 'staging-codex');

    // Re-pairing device A in staging-codex preserves alias dev_1 and returns previousTokenId
    const r4 = await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_aaaa',
      deviceId: 'raw-device-A',
      deviceName: 'Desk Moodi Renamed',
      modelId: 'vifaya-badge',
      tokenId: 'tok_a2',
      token: 'vf_agt_a2',
      setAsDefault: false,
      voiceAuthorized: true,
      effectiveVoiceEnabled: true,
      voiceRoutingMode: 'wake_word',
    });
    assert.equal(r4.alias, 'dev_1');
    assert.equal(r4.previousTokenId, 'tok_a1');
    assert.equal(r4.voiceEnabled, true);
    assert.equal(r4.voiceRoutingMode, 'wake_word');

    // Re-pairing with effectiveVoiceEnabled=false MUST disable voice even when voiceAuthorized=true
    const r5 = await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_aaaa',
      deviceId: 'raw-device-A',
      deviceName: 'Desk Moodi Renamed',
      modelId: 'vifaya-badge',
      tokenId: 'tok_a3',
      token: 'vf_agt_a3',
      setAsDefault: false,
      voiceAuthorized: true,
      effectiveVoiceEnabled: false,
      voiceRoutingMode: null,
    });
    assert.equal(r5.voiceEnabled, false);
    assert.equal(r5.previousVoiceEnabled, true);
    assert.equal(r5.voiceRoutingMode, null);

    // Merging a different VIFAYA accountRef into staging-codex is rejected
    await assert.rejects(
      () =>
        upsertPairedDevice({
          storeDir: dir,
          env: 'staging',
          client: 'codex',
          apiBase: 'https://staging.vifaya.test',
          accountRef: 'acct_bbbb_other_user',
          deviceId: 'raw-device-C',
          deviceName: 'Other User Badge',
          modelId: 'vifaya-badge',
          tokenId: 'tok_c1',
          token: 'vf_agt_c1',
          setAsDefault: false,
          voiceAuthorized: false,
          effectiveVoiceEnabled: false,
          voiceRoutingMode: null,
        }),
      /ACCOUNT_MISMATCH/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('connectStart -> approve -> connectFinish saves credentials, sends ACK, and returns zero secrets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-pair-cli-'));
  let session = null;
  let approved = false;
  let acked = false;
  let ackBodySeen = null;
  let pollMethodSeen = '';

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      assert.equal(req.headers['x-vifaya-local-pair'], '1');
      assert.equal(req.method, 'POST');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url === '/v1/pair/request') {
        session = {
          requestId: 'pair_test_001',
          pollSecretHash: body.pollSecretHash,
          confirmCode: body.confirmCode,
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            requestId: session.requestId,
            deviceName: 'Desk Moodi',
            env: 'staging',
            expiresInSec: 90,
          })
        );
        return;
      }
      if (req.url === '/v1/pair/poll') {
        pollMethodSeen = req.method || '';
        const hash = createHash('sha256').update(body.pollSecret, 'utf8').digest('hex');
        assert.equal(hash, session.pollSecretHash);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!approved) {
          res.end(JSON.stringify({ status: 'pending', requestId: session.requestId }));
        } else {
          res.end(
            JSON.stringify({
              status: 'approved',
              requestId: session.requestId,
              apiBase: 'https://staging.vifaya.test',
              env: 'staging',
              accountRef: 'acct_pair_01',
              deviceId: 'raw-secret-device-999',
              deviceName: 'Desk Moodi',
              modelId: 'vifaya-badge',
              tokenId: 'tok_live_999',
              token: 'vf_agt_live_secret_999',
              setAsDefault: false,
              voiceAgentApproved: true,
              voiceRoutingMode: 'wake_word',
            })
          );
        }
        return;
      }
      if (req.url === '/v1/pair/ack') {
        acked = true;
        ackBodySeen = body;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            status: 'acknowledged',
            requestId: session.requestId,
            env: 'staging',
            client: 'codex',
            accountRef: 'acct_pair_01',
            deviceId: 'raw-secret-device-999',
            tokenId: 'tok_live_999',
            voiceAgentApproved: true,
            voiceOwner: true,
            effectiveVoiceEnabled: true,
            voiceRoutingMode: 'wake_word',
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const startRes = await connectStart({
      env: 'staging',
      client: 'codex',
      storeDir: dir,
      portOverride: port,
    });
    assert.equal(startRes.status, 'pending_approval');
    assert.match(startRes.confirmCode, /^\d{6}$/);
    assert.equal('pollSecret' in startRes, false);

    // Finish before user clicks Allow -> pending
    const pendingRes = await connectFinish({
      env: 'staging',
      client: 'codex',
      storeDir: dir,
      portOverride: port,
    });
    assert.equal(pendingRes.status, 'pending');
    assert.equal(pollMethodSeen, 'POST');

    // User clicks Allow
    approved = true;
    const finishRes = await connectFinish({
      env: 'staging',
      client: 'codex',
      storeDir: dir,
      portOverride: port,
    });
    assert.equal(finishRes.status, 'connected');
    assert.equal(finishRes.alias, 'dev_1');
    assert.equal(finishRes.profileName, 'staging-codex');
    assert.equal(finishRes.voiceEnabled, true);
    assert.equal(finishRes.voiceAgentApproved, true);
    assert.equal(finishRes.voiceRoutingMode, 'wake_word');
    assert.equal(finishRes.acknowledged, true);
    assert.equal(acked, true);
    assert.equal(ackBodySeen.tokenId, 'tok_live_999');
    assert.equal(ackBodySeen.voiceOwner, true);
    assert.equal(ackBodySeen.effectiveVoiceEnabled, true);
    assert.equal(ackBodySeen.voiceRoutingMode, 'wake_word');

    // Output JSON must NEVER contain raw token or raw deviceId!
    const serialized = JSON.stringify(finishRes);
    assert.ok(!serialized.includes('vf_agt_live_secret_999'));
    assert.ok(!serialized.includes('raw-secret-device-999'));

    // Credentials file actually holds the secret, modelId & voiceRoutingMode safely
    const { profile } = await loadProfile('staging-codex', { storeDir: dir });
    assert.equal(profile.devices['raw-secret-device-999'].token, 'vf_agt_live_secret_999');
    assert.equal(profile.devices['raw-secret-device-999'].alias, 'dev_1');
    assert.equal(profile.devices['raw-secret-device-999'].modelId, 'vifaya-badge');
    assert.equal(profile.devices['raw-secret-device-999'].voiceEnabled, true);
    assert.equal(profile.devices['raw-secret-device-999'].voiceRoutingMode, 'wake_word');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Multi-device DeviceRegistry & MCP server: badge_list_devices, explicit routing, AMBIGUOUS_DEVICE, unified voice queue, and 4001 revocation isolation', async () => {
  MockWebSocket.instances = [];
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-reg-test-'));
  try {
    await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_multi',
      deviceId: 'raw-dev-alpha',
      deviceName: 'Desk Badge',
      modelId: 'vifaya-badge',
      tokenId: 'tok_1',
      token: 'vf_agt_alpha',
      setAsDefault: true,
      voiceAuthorized: true,
      voiceRoutingMode: 'wake_word',
    });
    await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_multi',
      deviceId: 'raw-dev-beta',
      deviceName: 'Travel Badge',
      modelId: 'vifaya-badge',
      tokenId: 'tok_2',
      token: 'vf_agt_beta',
      setAsDefault: false,
      voiceAuthorized: true,
      voiceRoutingMode: 'wake_word',
    });

    const socketsByDevId = new Map();
    const registry = await DeviceRegistry.fromProfile('staging-codex', {
      storeDir: dir,
      watchIntervalMs: 0,
      log: () => {},
      webSocketFactory: (url, headers) => {
        const ws = new MockWebSocket(url, headers);
        const match = url.match(/\/devices\/([^/]+)\/relay/);
        if (match) socketsByDevId.set(decodeURIComponent(match[1]), ws);
        setTimeout(() => {
          ws.open();
          ws.receiveJson({
            type: 'presence',
            host: { clientId: 'host_1', platform: 'macos', label: 'Mac', batteryPercent: 85 },
            connectedClients: 2,
            processors: { remindReady: true, aibotReady: true },
          });
        }, 5);
        return ws;
      },
    });
    const server = new VifayaMcpServer(registry, { writeOut: () => {} });
    registry.startBackground();
    await new Promise(r => setTimeout(r, 30));

    // Auto-reply to command messages on both sockets
    for (const ws of socketsByDevId.values()) {
      const origSend = ws.send.bind(ws);
      ws.send = data => {
        origSend(data);
        try {
          const parsed = JSON.parse(data);
          if (parsed.type === 'command') {
            setTimeout(() => {
              ws.receiveJson({ type: 'command_result', reqId: parsed.reqId, ok: true, disposition: 'applied' });
            }, 5);
          }
        } catch {}
      };
    }

    try {
      // 1. badge_list_devices exposes aliases & friendly names with ZERO raw deviceId or token
      const listResp = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'badge_list_devices', arguments: {} },
      });
      const listData = listResp.result.structuredContent;
      assert.equal(listData.defaultDevice, 'dev_1');
      assert.equal(listData.devices.length, 2);
      assert.ok(!JSON.stringify(listData).includes('raw-dev-alpha'));
      assert.ok(!JSON.stringify(listData).includes('vf_agt_'));

      // 2. Omitted device routes to default dev_1; explicit device="Travel Badge" routes to dev_2
      const rDef = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'badge_show_text', arguments: { text: 'Hello Default' } },
      });
      assert.equal(rDef.result.structuredContent.device, 'dev_1');

      const rBeta = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'badge_show_text', arguments: { device: 'Travel Badge', text: 'Hello Travel' } },
      });
      assert.equal(rBeta.result.structuredContent.device, 'dev_2');

      // 3. Passive MCP does NOT ACK/swallow voice while idle; active wait acquires ['aibot'],
      // receives tagged dev_2 command WITHOUT mutating defaultDevice (dev_1), then releases to []
      const betaWs = socketsByDevId.get('raw-dev-beta');
      const sentMsgs = () =>
        betaWs.sent
          .map(s => {
            try {
              return JSON.parse(s);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
      betaWs.receiveJson({
        type: 'device_event',
        eventType: 'voice_transcript',
        deliveryId: 'd_idle_ignored',
        transcript: 'Should not be swallowed while idle',
        pttSeq: 6,
      });
      assert.equal(
        sentMsgs().some(m => m.type === 'voice_delivery_ack' && m.deliveryId === 'd_idle_ignored'),
        false
      );

      const waitPromise = server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'badge_wait_voice_command', arguments: { timeoutSec: 2 } },
      });
      await new Promise(r => setTimeout(r, 15));
      assert.deepEqual(
        sentMsgs().filter(m => m.type === 'register_capabilities').at(-1)?.capabilities,
        ['aibot']
      );
      betaWs.receiveJson({
        type: 'device_event',
        eventType: 'voice_transcript',
        deliveryId: 'd_beta_1',
        transcript: 'Check build status',
        pttSeq: 7,
      });
      const voiceResp = await waitPromise;
      assert.equal(voiceResp.result.structuredContent.received, true);
      assert.equal(voiceResp.result.structuredContent.command.device, 'dev_2');
      assert.equal(voiceResp.result.structuredContent.command.deviceName, 'Travel Badge');
      assert.equal(registry.getDefaultAlias(), 'dev_1');
      assert.equal(
        sentMsgs().some(m => m.type === 'voice_delivery_ack' && m.deliveryId === 'd_beta_1'),
        true
      );
      assert.deepEqual(
        sentMsgs().filter(m => m.type === 'register_capabilities').at(-1)?.capabilities,
        []
      );

      // 4. Duplicate friendly name returns AMBIGUOUS_DEVICE
      await upsertPairedDevice({
        storeDir: dir,
        env: 'staging',
        client: 'codex',
        apiBase: 'https://staging.vifaya.test',
        accountRef: 'acct_multi',
        deviceId: 'raw-dev-gamma',
        deviceName: 'Travel Badge',
        modelId: 'vifaya-badge',
        tokenId: 'tok_3',
        token: 'vf_agt_gamma',
        setAsDefault: false,
        voiceAuthorized: true,
        voiceRoutingMode: 'wake_word',
      });
      await registry.reloadFromDisk();
      const ambigResp = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'badge_show_text', arguments: { device: 'Travel Badge', text: 'Oops' } },
      });
      assert.equal(ambigResp.result.isError, true);
      assert.match(ambigResp.result.content[0].text, /AMBIGUOUS_DEVICE/);

      // 5. Revoking default device (WS 4001) isolates failure & refuses silent fallback to dev_2!
      socketsByDevId.get('raw-dev-alpha').close(4001, 'token_revoked');
      const defAfterRevoke = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'badge_show_text', arguments: { text: 'Should Not Silently Route' } },
      });
      assert.equal(defAfterRevoke.result.isError, true);
      assert.match(defAfterRevoke.result.content[0].text, /DEFAULT_DEVICE_UNAVAILABLE/);

      // Explicit dev_2 STILL works cleanly despite dev_1 being revoked!
      const betaStillWorks = await server.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'badge_show_text', arguments: { device: 'dev_2', text: 'Still Alive' } },
      });
      assert.equal(betaStillWorks.result.structuredContent.ok, true);
      assert.equal(betaStillWorks.result.structuredContent.device, 'dev_2');

      // 6. Blocker 11: non-string / empty / reserved dev_N selector NEVER silently routes to default or friendly name
      for (const badDevice of [123, '', '   ', {}, 'dev_99']) {
        const badResp = await server.handleJsonRpcMessage({
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'badge_show_text', arguments: { device: badDevice, text: 'Should Fail' } },
        });
        assert.equal(badResp.result.isError, true, `expected error for device=${JSON.stringify(badDevice)}`);
      }

      // 7. Blocker 4: sanitizeWorkspacePayload maps known deviceId -> device alias & strips unknown deviceId/token
      const sanitized = registry.sanitizeWorkspacePayload({
        days: [
          {
            date: '2026-12-17',
            entries: [
              { id: 'e1', deviceId: 'raw-dev-beta', transcript: 'hi' },
              { id: 'e2', device_id: 'unknown-raw-id', token: 'vf_agt_leak', transcript: 'yo' },
            ],
          },
        ],
      });
      const serializedWs = JSON.stringify(sanitized);
      assert.ok(!serializedWs.includes('raw-dev-beta'));
      assert.ok(!serializedWs.includes('unknown-raw-id'));
      assert.ok(!serializedWs.includes('vf_agt_leak'));
      assert.equal(sanitized.days[0].entries[0].device, 'dev_2');
      assert.equal(sanitized.days[0].entries[1].device, undefined);
    } finally {
      registry.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Blocker 2 & 6: bypasses env proxy (agent:false) and rolls back credentials on ACK failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-ack-rollback-'));
  const prevProxy = process.env.HTTP_PROXY;
  const prevEnvProxy = process.env.NODE_USE_ENV_PROXY;
  process.env.HTTP_PROXY = 'http://127.0.0.1:9';
  process.env.NODE_USE_ENV_PROXY = '1';

  // Seed existing valid credential for device A
  await upsertPairedDevice({
    storeDir: dir,
    env: 'staging',
    client: 'codex',
    apiBase: 'https://staging.vifaya.test',
    accountRef: 'acct_rollback',
    deviceId: 'raw-dev-rollback',
    deviceName: 'Old Badge',
    modelId: 'vifaya-badge',
    tokenId: 'agt_old',
    token: 'vf_agt_old_working_token',
    setAsDefault: true,
    voiceAuthorized: true,
    voiceRoutingMode: 'direct_ai',
  });

  let ackShouldFail = true;
  let reqUrlSeen = '';
  const server = createServer((req, res) => {
    reqUrlSeen = req.url || '';
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/pair/request') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ requestId: 'pair_rb_1', deviceName: 'New Badge', env: 'staging', expiresInSec: 90 }));
        return;
      }
      if (req.url === '/v1/pair/poll') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'approved',
            requestId: 'pair_rb_1',
            apiBase: 'https://staging.vifaya.test',
            env: 'staging',
            accountRef: 'acct_rollback',
            deviceId: 'raw-dev-rollback',
            deviceName: 'New Badge',
            modelId: 'vifaya-badge',
            tokenId: 'agt_new',
            token: 'vf_agt_new_unacked_token',
            setAsDefault: true,
            voiceAgentApproved: true,
            voiceRoutingMode: 'direct_ai',
          })
        );
        return;
      }
      if (req.url === '/v1/pair/ack') {
        if (ackShouldFail) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'INTERNAL_ERROR' }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              status: 'acknowledged',
              requestId: 'pair_rb_1',
              env: 'staging',
              client: 'codex',
              accountRef: 'acct_rollback',
              deviceId: 'raw-dev-rollback',
              tokenId: 'agt_new',
              voiceAgentApproved: true,
              voiceOwner: true,
              effectiveVoiceEnabled: true,
              voiceRoutingMode: 'direct_ai',
            })
          );
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 1. Succeeds directly to 127.0.0.1 with relative origin-form path even when HTTP_PROXY is set!
    const startRes = await connectStart({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(startRes.status, 'pending_approval');
    assert.equal(reqUrlSeen, '/v1/pair/request');

    // 2. ACK failure MUST return status='failed' AND roll back credentials.json to old working token!
    const failedFinish = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(failedFinish.status, 'failed');
    const afterFail = await loadProfile('staging-codex', { storeDir: dir });
    assert.equal(afterFail.profile.devices['raw-dev-rollback'].token, 'vf_agt_old_working_token');

    // 3. Pending record was preserved so retrying connectFinish once Desktop recovers succeeds!
    ackShouldFail = false;
    const retryFinish = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(retryFinish.status, 'connected');
    const afterRetry = await loadProfile('staging-codex', { storeDir: dir });
    assert.equal(afterRetry.profile.devices['raw-dev-rollback'].token, 'vf_agt_new_unacked_token');
  } finally {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
    if (prevEnvProxy === undefined) delete process.env.NODE_USE_ENV_PROXY;
    else process.env.NODE_USE_ENV_PROXY = prevEnvProxy;
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Blocker 7 & 8: deep schema validation, POSIX 0600 enforcement, and owner-verified lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-schema-lock-'));
  try {
    // Missing accountRef with devices rejected
    const badPath = join(dir, 'credentials.json');
    await writeFile(
      badPath,
      JSON.stringify({
        version: 1,
        profiles: {
          'staging-codex': {
            env: 'staging',
            client: 'codex',
            apiBase: 'https://staging.vifaya.test',
            accountRef: '',
            defaultDeviceId: 'd1',
            nextAliasNum: 2,
            devices: {
              d1: {
                alias: 'dev_1',
                name: 'Badge',
                modelId: 'vifaya-badge',
                tokenId: 'agt_1',
                token: 'vf_agt_1',
                addedAt: '2026-12-17T00:00:00Z',
                voiceEnabled: true,
              },
            },
          },
        },
      }),
      { mode: 0o600 }
    );
    await assert.rejects(() => loadProfile('staging-codex', { storeDir: dir }), /CREDENTIALS_INVALID_SCHEMA/);

    // Insecure 0644 permissions rejected on POSIX
    if (process.platform !== 'win32') {
      await chmod(badPath, 0o644);
      await assert.rejects(() => loadProfile('staging-codex', { storeDir: dir }), /INSECURE_CREDENTIALS_PERMISSIONS/);
    }

    // Empty modelId or inconsistent voiceRoutingMode in credentials.json rejected by schema validator
    const badModelPath = join(dir, 'credentials.json');
    await writeFile(
      badModelPath,
      JSON.stringify({
        version: 1,
        profiles: {
          'staging-codex': {
            env: 'staging',
            client: 'codex',
            apiBase: 'https://staging.vifaya.test',
            accountRef: 'acct_ok',
            defaultDeviceId: 'd1',
            nextAliasNum: 2,
            devices: {
              d1: {
                alias: 'dev_1',
                name: 'Badge',
                modelId: '   ',
                tokenId: 'agt_1',
                token: 'vf_agt_1',
                addedAt: '2026-12-17T00:00:00Z',
                voiceEnabled: false,
                voiceRoutingMode: null,
              },
            },
          },
        },
      }),
      { mode: 0o600 }
    );
    if (process.platform !== 'win32') await chmod(badModelPath, 0o600);
    await assert.rejects(() => loadProfile('staging-codex', { storeDir: dir }), /empty modelId/);

    await writeFile(
      badModelPath,
      JSON.stringify({
        version: 1,
        profiles: {
          'staging-codex': {
            env: 'staging',
            client: 'codex',
            apiBase: 'https://staging.vifaya.test',
            accountRef: 'acct_ok',
            defaultDeviceId: 'd1',
            nextAliasNum: 2,
            devices: {
              d1: {
                alias: 'dev_1',
                name: 'Badge',
                modelId: 'vifaya-badge',
                tokenId: 'agt_1',
                token: 'vf_agt_1',
                addedAt: '2026-12-17T00:00:00Z',
                voiceEnabled: false,
                voiceRoutingMode: 'wake_word',
              },
            },
          },
        },
      }),
      { mode: 0o600 }
    );
    await assert.rejects(() => loadProfile('staging-codex', { storeDir: dir }), /voiceRoutingMode must be null/);

    // Lock owner verification + dead reclaimer crash recovery (no permanent deadlock!)
    const deadOwner = '2147483647-abcdef0123456789abcdef01';
    const deadReclaimer = '2147483646-fedcba9876543210fedcba98';
    await writeFile(
      join(dir, '.credentials.lock'),
      JSON.stringify({ pid: 2147483647, owner: deadOwner, acquiredAt: 1, expiresAt: 2 }),
      { mode: 0o600 }
    );
    await writeFile(
      join(dir, `.reclaim-${deadOwner}.lock`),
      JSON.stringify({ pid: 2147483646, owner: deadReclaimer, acquiredAt: 1, expiresAt: 2 }),
      { mode: 0o600 }
    );
    let acquiredAfterDeadReclaimer = false;
    await withCredentialsLock(
      dir,
      async () => {
        acquiredAfterDeadReclaimer = true;
        const lockRaw = JSON.parse(await readFile(join(dir, '.credentials.lock'), 'utf8'));
        assert.equal(lockRaw.pid, process.pid);
        assert.equal(typeof lockRaw.owner, 'string');
      },
      { timeoutMs: 1500 }
    );
    assert.equal(acquiredAfterDeadReclaimer, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Blocker 9 & 10: initial 1006 schedules reconnect and late open after close() never revives Relay', async () => {
  const created = [];
  const relay = new VifayaRelayClient({
    apiBase: 'https://staging.vifaya.test',
    deviceId: 'raw-dev-race',
    token: 'vf_agt_race',
    capabilities: ['aibot'],
    log: () => {},
    webSocketFactory: (url, headers) => {
      const ws = new MockWebSocket(url, headers);
      created.push(ws);
      return ws;
    },
  });

  // 1. Initial 1006 before open -> rejects AND schedules reconnect!
  const p1 = relay.connect();
  created[0].close(1006, 'offline');
  await assert.rejects(p1, /RELAY_CONNECT_CLOSED_1006/);
  relay.close();

  // 2. Sync WebSocket constructor throw must NOT poison connectPromise (reconnect actually fires!)
  let syncCalls = 0;
  const relaySync = new VifayaRelayClient({
    apiBase: 'https://staging.vifaya.test',
    deviceId: 'raw-dev-sync-throw',
    token: 'vf_agt_sync',
    capabilities: ['aibot'],
    log: () => {},
    webSocketFactory: (url, headers) => {
      syncCalls++;
      if (syncCalls === 1) throw new Error('SYNC_WS_INIT_BOOM');
      const ws = new MockWebSocket(url, headers);
      setTimeout(() => ws.open(), 5);
      return ws;
    },
  });
  await assert.rejects(() => relaySync.connect(), /SYNC_WS_INIT_BOOM/);
  // Calling connect() again immediately succeeds instead of reusing rejected promise
  await relaySync.connect();
  assert.equal(syncCalls, 2);
  relaySync.close();

  // 3. Late `open` AFTER close() never revives Relay
  const created2 = [];
  const relay2 = new VifayaRelayClient({
    apiBase: 'https://staging.vifaya.test',
    deviceId: 'raw-dev-late-open',
    token: 'vf_agt_late',
    capabilities: ['aibot'],
    log: () => {},
    webSocketFactory: (url, headers) => {
      const ws = new MockWebSocket(url, headers);
      created2.push(ws);
      return ws;
    },
  });
  const p2 = relay2.connect();
  p2.catch(() => {});
  relay2.close();
  created2[0].open();
  assert.equal(relay2.getPresence().connected, false);
  assert.equal(created2[0].sent.length, 0);

  // 4. Legacy DeviceRegistry.fromSingleClient purges voice inbox on 4001 revocation
  let legacyWs = null;
  const legacyRelay = new VifayaRelayClient({
    apiBase: 'https://staging.vifaya.test',
    deviceId: 'raw-dev-legacy',
    token: 'vf_agt_legacy',
    capabilities: ['aibot'],
    log: () => {},
    webSocketFactory: (url, headers) => {
      legacyWs = new MockWebSocket(url, headers);
      setTimeout(() => legacyWs.open(), 5);
      return legacyWs;
    },
  });
  const legacyReg = DeviceRegistry.fromSingleClient(legacyRelay);
  await legacyRelay.connect();
  legacyWs.receiveJson({
    type: 'device_event',
    eventType: 'voice_transcript',
    deliveryId: 'leg_1',
    transcript: 'stale voice before revoke',
    pttSeq: 1,
  });
  assert.equal(legacyReg.peekVoiceInbox().length, 1);
  legacyWs.close(4001, 'revoked');
  assert.equal(legacyReg.peekVoiceInbox().length, 0);
  legacyReg.close();
});

test('ACK accepted on Desktop but HTTP response lost recovers cleanly on retry via stagedApproval', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-ack-lost-'));
  let desktopState = 'approved';
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/pair/request') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ requestId: 'pair_lost_1', deviceName: 'Desk', env: 'staging', expiresInSec: 90 }));
        return;
      }
      if (req.url === '/v1/pair/poll') {
        if (desktopState === 'restarting') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'PAIR_REQUEST_NOT_FOUND' }));
          return;
        }
        if (desktopState === 'acknowledged') {
          const body = JSON.parse(Buffer.concat(chunks).toString());
          assert.deepEqual(body.recovery, {
            client: 'codex', deviceId: 'raw-dev-lost', tokenId: 'agt_lost_1', accountRef: 'acct_lost',
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (desktopState === 'approved') {
          res.end(
            JSON.stringify({
              status: 'approved',
              requestId: 'pair_lost_1',
              apiBase: 'https://staging.vifaya.test',
              env: 'staging',
              accountRef: 'acct_lost',
              deviceId: 'raw-dev-lost',
              deviceName: 'Desk',
              modelId: 'vifaya-badge',
              tokenId: 'agt_lost_1',
              token: 'vf_agt_lost_recovered',
              setAsDefault: true,
              voiceAgentApproved: true,
              voiceRoutingMode: 'wake_word',
            })
          );
        } else {
          res.end(
            JSON.stringify({
              ok: true,
              status: 'acknowledged',
              requestId: 'pair_lost_1',
              env: 'staging',
              client: 'codex',
              accountRef: 'acct_lost',
              deviceId: 'raw-dev-lost',
              tokenId: 'agt_lost_1',
              voiceAgentApproved: true,
              voiceOwner: true,
              effectiveVoiceEnabled: true,
              voiceRoutingMode: 'wake_word',
            })
          );
        }
        return;
      }
      if (req.url === '/v1/pair/ack') {
        // Desktop processes ACK and transitions to acknowledged, then drops the socket before replying!
        desktopState = 'acknowledged';
        req.socket?.destroy?.();
        res.destroy();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    await connectStart({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    const first = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(first.status, 'failed');

    // Pending file must persist all 12 stagedApproval fields BEFORE ACK was sent
    const pendingLoaded = await loadPendingPair({ storeDir: dir, env: 'staging', client: 'codex' });
    assert.ok(pendingLoaded?.record.stagedApproval);
    assert.equal(pendingLoaded.record.stagedApproval.voiceAgentApproved, true);
    assert.equal(pendingLoaded.record.stagedApproval.voiceOwner, true);
    assert.equal(pendingLoaded.record.stagedApproval.effectiveVoiceEnabled, true);
    assert.equal(pendingLoaded.record.stagedApproval.voiceRoutingMode, 'wake_word');

    desktopState = 'restarting';
    await assert.rejects(connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port }), /PAIR_RECOVERY_UNAVAILABLE/);
    desktopState = 'acknowledged';
    // Retry connectFinish: Desktop reports `acknowledged`, CLI recovers stagedApproval & preserves voiceRoutingMode='wake_word'!
    const recovered = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(recovered.status, 'connected');
    assert.equal(recovered.acknowledged, true);
    assert.equal(recovered.voiceEnabled, true);
    assert.equal(recovered.voiceAgentApproved, true);
    assert.equal(recovered.voiceRoutingMode, 'wake_word');
    const { profile } = await loadProfile('staging-codex', { storeDir: dir });
    assert.equal(profile.devices['raw-dev-lost'].token, 'vf_agt_lost_recovered');
    assert.equal(profile.devices['raw-dev-lost'].voiceEnabled, true);
    assert.equal(profile.devices['raw-dev-lost'].voiceRoutingMode, 'wake_word');
    assert.equal(await loadPendingPair({ storeDir: dir, env: 'staging', client: 'codex' }), null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Wave 2C: denied voice consent (voiceAgentApproved=false) & ACK-loss restart recovery stay fail-closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-denied-consent-'));
  let desktopState = 'approved';
  let ackBodySeen = null;

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      assert.equal(req.method, 'POST');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url === '/v1/pair/request') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ requestId: 'pair_denied_1', deviceName: 'Desk', env: 'staging', expiresInSec: 90 }));
        return;
      }
      if (req.url === '/v1/pair/poll') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (desktopState === 'approved') {
          res.end(
            JSON.stringify({
              status: 'approved',
              requestId: 'pair_denied_1',
              apiBase: 'https://staging.vifaya.test',
              env: 'staging',
              accountRef: 'acct_denied',
              deviceId: 'raw-dev-denied',
              deviceName: 'Desk',
              modelId: 'vifaya-badge',
              tokenId: 'agt_denied_1',
              token: 'vf_agt_denied_1',
              setAsDefault: true,
              voiceAgentApproved: false,
              voiceRoutingMode: null,
            })
          );
        } else {
          assert.deepEqual(body.recovery, {
            client: 'codex',
            accountRef: 'acct_denied',
            deviceId: 'raw-dev-denied',
            tokenId: 'agt_denied_1',
          });
          res.end(
            JSON.stringify({
              ok: true,
              status: 'acknowledged',
              requestId: 'pair_denied_1',
              env: 'staging',
              client: 'codex',
              accountRef: 'acct_denied',
              deviceId: 'raw-dev-denied',
              tokenId: 'agt_denied_1',
              voiceAgentApproved: false,
              voiceOwner: false,
              effectiveVoiceEnabled: false,
              voiceRoutingMode: null,
            })
          );
        }
        return;
      }
      if (req.url === '/v1/pair/ack') {
        ackBodySeen = body;
        desktopState = 'acknowledged';
        // Drop connection to simulate lost ACK response before Desktop restart
        req.socket?.destroy?.();
        res.destroy();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    await connectStart({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    const first = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(first.status, 'failed');
    assert.equal(ackBodySeen.tokenId, 'agt_denied_1');
    assert.equal(ackBodySeen.voiceOwner, false);
    assert.equal(ackBodySeen.effectiveVoiceEnabled, false);
    assert.equal(ackBodySeen.voiceRoutingMode, null);

    // Pending stagedApproval preserves denied consent across restart
    const stagedPending = await loadPendingPair({ storeDir: dir, env: 'staging', client: 'codex' });
    assert.equal(stagedPending.record.stagedApproval.voiceAgentApproved, false);
    assert.equal(stagedPending.record.stagedApproval.voiceOwner, false);
    assert.equal(stagedPending.record.stagedApproval.effectiveVoiceEnabled, false);
    assert.equal(stagedPending.record.stagedApproval.voiceRoutingMode, null);

    // Recovery after restart commits voiceEnabled=false & voiceRoutingMode=null
    const recovered = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(recovered.status, 'connected');
    assert.equal(recovered.voiceEnabled, false);
    assert.equal(recovered.voiceAgentApproved, false);
    assert.equal(recovered.voiceRoutingMode, null);

    const { profile } = await loadProfile('staging-codex', { storeDir: dir });
    assert.equal(profile.devices['raw-dev-denied'].voiceEnabled, false);
    assert.equal(profile.devices['raw-dev-denied'].voiceRoutingMode, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Wave 2C: rejects missing/malformed voiceAgentApproved, empty modelId, malformed stagedApproval, and env/client mismatch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-malformed-pair-'));
  const baseOuter = {
    requestId: 'pair_mal_1',
    pollSecret: 'a'.repeat(64),
    env: 'staging',
    client: 'codex',
    clientName: 'Codex',
    port: 47633,
    expiresAt: '2027-01-01T00:00:00.000Z',
  };
  const validStaged = {
    apiBase: 'https://staging.vifaya.test',
    accountRef: 'acct_mal',
    deviceId: 'raw-dev-mal',
    deviceName: 'Desk',
    modelId: 'vifaya-badge',
    tokenId: 'tok_mal',
    token: 'vf_agt_mal',
    setAsDefault: true,
    voiceAgentApproved: true,
    voiceOwner: true,
    effectiveVoiceEnabled: true,
    voiceRoutingMode: 'wake_word',
  };

  try {
    // 1. parsePendingRecord strictly validates all 12 stagedApproval fields & voice invariants
    const parsedOk = parsePendingRecord(JSON.stringify({ ...baseOuter, stagedApproval: validStaged }));
    assert.deepEqual(parsedOk.stagedApproval, validStaged);

    // Missing voice fields in stagedApproval MUST be rejected (never silently dropped!)
    const { voiceAgentApproved: _drop1, ...missingVoiceField } = validStaged;
    assert.throws(
      () => parsePendingRecord(JSON.stringify({ ...baseOuter, stagedApproval: missingVoiceField })),
      /PENDING_PAIR_INVALID/
    );

    // Violating invariant: effectiveVoiceEnabled=false with non-null voiceRoutingMode
    assert.throws(
      () =>
        parsePendingRecord(
          JSON.stringify({
            ...baseOuter,
            stagedApproval: {
              ...validStaged,
              voiceAgentApproved: false,
              voiceOwner: false,
              effectiveVoiceEnabled: false,
              voiceRoutingMode: 'wake_word',
            },
          })
        ),
      /PENDING_PAIR_INVALID/
    );

    // Violating invariant: effectiveVoiceEnabled=true with voiceOwner=false
    assert.throws(
      () =>
        parsePendingRecord(
          JSON.stringify({
            ...baseOuter,
            stagedApproval: {
              ...validStaged,
              voiceAgentApproved: true,
              voiceOwner: false,
              effectiveVoiceEnabled: true,
              voiceRoutingMode: 'wake_word',
            },
          })
        ),
      /PENDING_PAIR_INVALID/
    );

    // Violating invariant: empty modelId in stagedApproval
    assert.throws(
      () =>
        parsePendingRecord(
          JSON.stringify({
            ...baseOuter,
            stagedApproval: { ...validStaged, modelId: '' },
          })
        ),
      /PENDING_PAIR_INVALID/
    );

    // 2. loadPendingPair rejects outer file whose env/client mismatch the requested pending file
    const wrongContentPath = pendingPairPath({ storeDir: dir, env: 'staging', client: 'codex' });
    await writeFile(
      wrongContentPath,
      JSON.stringify({ ...baseOuter, env: 'production', client: 'claude' }),
      { mode: 0o600 }
    );
    await assert.rejects(
      () => loadPendingPair({ storeDir: dir, env: 'staging', client: 'codex' }),
      /PENDING_PAIR_INVALID/
    );
    await assert.rejects(() => loadPendingPair({ storeDir: dir }), /PENDING_PAIR_INVALID/);
    await rm(wrongContentPath, { force: true });

    // 3. connectFinish rejects approved polls with missing/malformed voiceAgentApproved, invalid voiceRoutingMode, or empty modelId
    const badPollCases = [
      { name: 'missing voiceAgentApproved', patch: { voiceAgentApproved: undefined } },
      { name: 'non-boolean voiceAgentApproved', patch: { voiceAgentApproved: 'true' } },
      { name: 'approved with null routing mode', patch: { voiceAgentApproved: true, voiceRoutingMode: null } },
      { name: 'approved with invalid routing mode', patch: { voiceAgentApproved: true, voiceRoutingMode: 'auto' } },
      { name: 'denied with non-null routing mode', patch: { voiceAgentApproved: false, voiceRoutingMode: 'wake_word' } },
      { name: 'empty modelId', patch: { modelId: '' } },
    ];

    let activePatch = {};
    const server = createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/v1/pair/request') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ requestId: 'pair_bad_poll', deviceName: 'Desk', env: 'staging', expiresInSec: 90 }));
          return;
        }
        if (req.url === '/v1/pair/poll') {
          const payload = {
            status: 'approved',
            requestId: 'pair_bad_poll',
            apiBase: 'https://staging.vifaya.test',
            env: 'staging',
            accountRef: 'acct_bad_poll',
            deviceId: 'raw-dev-bad-poll',
            deviceName: 'Desk',
            modelId: 'vifaya-badge',
            tokenId: 'tok_bad_poll',
            token: 'vf_agt_bad_poll',
            setAsDefault: true,
            voiceAgentApproved: true,
            voiceRoutingMode: 'wake_word',
            ...activePatch,
          };
          if (payload.voiceAgentApproved === undefined) delete payload.voiceAgentApproved;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
          return;
        }
        if (req.url === '/v1/pair/ack') {
          assert.fail('ACK must never be sent for malformed approved poll');
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      await connectStart({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
      for (const tc of badPollCases) {
        activePatch = tc.patch;
        await assert.rejects(
          () => connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port }),
          /INVALID_PAIRING_PAYLOAD/,
          `expected rejection for ${tc.name}`
        );
        // Ensure nothing was staged or committed
        const pendingAfter = await loadPendingPair({ storeDir: dir, env: 'staging', client: 'codex' });
        assert.equal(pendingAfter.record.stagedApproval, undefined, `must not stage for ${tc.name}`);
      }
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Wave 2C: ownership change between ACK and recovery restricts voice, never promotes disabled voice, and rejects server elevation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-owner-race-'));
  let scenario = 'restrict_on_recovery';
  let desktopState = 'approved';

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url === '/v1/pair/request') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ requestId: `pair_${scenario}`, deviceName: 'Desk', env: 'staging', expiresInSec: 90 }));
        return;
      }
      if (req.url === '/v1/pair/poll') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (desktopState === 'approved') {
          res.end(
            JSON.stringify({
              status: 'approved',
              requestId: `pair_${scenario}`,
              apiBase: 'https://staging.vifaya.test',
              env: 'staging',
              accountRef: 'acct_race',
              deviceId: 'raw-dev-race-owner',
              deviceName: 'Desk',
              modelId: 'vifaya-badge',
              tokenId: `tok_${scenario}`,
              token: `vf_agt_${scenario}`,
              setAsDefault: true,
              voiceAgentApproved: true,
              voiceRoutingMode: 'wake_word',
            })
          );
          return;
        }
        if (scenario === 'restrict_on_recovery') {
          res.end(
            JSON.stringify({
              ok: true,
              status: 'acknowledged',
              requestId: `pair_${scenario}`,
              env: 'staging',
              client: 'codex',
              accountRef: 'acct_race',
              deviceId: 'raw-dev-race-owner',
              tokenId: `tok_${scenario}`,
              voiceAgentApproved: true,
              voiceOwner: true,
              effectiveVoiceEnabled: true,
              voiceRoutingMode: 'wake_word',
            })
          );
          return;
        }
        if (scenario === 'never_promote_disabled') {
          res.end(
            JSON.stringify({
              ok: true,
              status: 'acknowledged',
              requestId: `pair_${scenario}`,
              env: 'staging',
              client: 'gemini',
              accountRef: 'acct_race',
              deviceId: 'raw-dev-race-owner',
              tokenId: `tok_${scenario}`,
              voiceAgentApproved: true,
              voiceOwner: false,
              effectiveVoiceEnabled: false,
              voiceRoutingMode: null,
            })
          );
          return;
        }
        if (scenario === 'reject_server_elevation') {
          // Server tries to elevate previously disabled stagedApproval to enabled!
          res.end(
            JSON.stringify({
              ok: true,
              status: 'acknowledged',
              requestId: `pair_${scenario}`,
              env: 'staging',
              client: 'cursor',
              accountRef: 'acct_race',
              deviceId: 'raw-dev-race-owner',
              tokenId: `tok_${scenario}`,
              voiceAgentApproved: true,
              voiceOwner: true,
              effectiveVoiceEnabled: true,
              voiceRoutingMode: 'wake_word',
            })
          );
          return;
        }
      }
      if (req.url === '/v1/pair/ack') {
        if (scenario === 'server_restricts_ack') {
          // Client staged voiceEnabled=true, server returns authoritative false -> never elevate!
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              status: 'acknowledged',
              requestId: `pair_${scenario}`,
              env: 'staging',
              client: 'codex',
              accountRef: 'acct_race',
              deviceId: 'raw-dev-race-owner',
              tokenId: `tok_${scenario}`,
              voiceAgentApproved: false,
              voiceOwner: false,
              effectiveVoiceEnabled: false,
              voiceRoutingMode: null,
            })
          );
          return;
        }
        void body;
        desktopState = 'acknowledged';
        req.socket?.destroy?.();
        res.destroy();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    // Case A: staging-codex ACKs with voiceOwner=true, response is lost, staging-claude acquires ownership before recovery!
    await connectStart({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    const firstA = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(firstA.status, 'failed');

    // Another profile acquires voice ownership before codex recovers
    const claudeSaved = await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'claude',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_race',
      deviceId: 'raw-dev-race-owner',
      deviceName: 'Desk',
      modelId: 'vifaya-badge',
      tokenId: 'tok_claude_owner',
      token: 'vf_agt_claude_owner',
      setAsDefault: true,
      voiceAuthorized: true,
      effectiveVoiceEnabled: true,
      voiceRoutingMode: 'direct_ai',
    });
    assert.equal(claudeSaved.voiceEnabled, true);

    // Codex recovers: restricted to voiceEnabled=false, voiceRoutingMode=null!
    const recoveredA = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(recoveredA.status, 'connected');
    assert.equal(recoveredA.voiceEnabled, false);
    assert.equal(recoveredA.voiceRoutingMode, null);
    assert.equal(recoveredA.voiceOwnerProfile, 'staging-claude');
    const codexProf = await loadProfile('staging-codex', { storeDir: dir });
    assert.equal(codexProf.profile.devices['raw-dev-race-owner'].voiceEnabled, false);
    assert.equal(codexProf.profile.devices['raw-dev-race-owner'].voiceRoutingMode, null);

    // Case B: staging-gemini stages with effectiveVoiceEnabled=false (claude owns), ACK lost,
    // claude releases ownership before recovery -> gemini MUST NOT promote disabled voice!
    scenario = 'never_promote_disabled';
    desktopState = 'approved';
    await connectStart({ env: 'staging', client: 'gemini', storeDir: dir, portOverride: port });
    const firstB = await connectFinish({ env: 'staging', client: 'gemini', storeDir: dir, portOverride: port });
    assert.equal(firstB.status, 'failed');
    const pendingB = await loadPendingPair({ storeDir: dir, env: 'staging', client: 'gemini' });
    assert.equal(pendingB.record.stagedApproval.voiceOwner, false);
    assert.equal(pendingB.record.stagedApproval.effectiveVoiceEnabled, false);
    assert.equal(pendingB.record.stagedApproval.voiceRoutingMode, null);

    // Claude releases ownership
    await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'claude',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_race',
      deviceId: 'raw-dev-race-owner',
      deviceName: 'Desk',
      modelId: 'vifaya-badge',
      tokenId: 'tok_claude_released',
      token: 'vf_agt_claude_released',
      setAsDefault: true,
      voiceAuthorized: false,
      effectiveVoiceEnabled: false,
      voiceRoutingMode: null,
    });

    const recoveredB = await connectFinish({ env: 'staging', client: 'gemini', storeDir: dir, portOverride: port });
    assert.equal(recoveredB.status, 'connected');
    assert.equal(recoveredB.voiceEnabled, false);
    assert.equal(recoveredB.voiceRoutingMode, null);
    assert.equal(recoveredB.voiceOwnerProfile, null);

    // Case C: Server attempts to elevate disabled stagedApproval during recovery -> rejected & pending preserved!
    scenario = 'reject_server_elevation';
    desktopState = 'acknowledged';
    await savePendingPair(
      {
        requestId: 'pair_reject_server_elevation',
        pollSecret: 'b'.repeat(64),
        env: 'staging',
        client: 'cursor',
        clientName: 'Cursor',
        port,
        expiresAt: '2027-01-01T00:00:00.000Z',
        stagedApproval: {
          apiBase: 'https://staging.vifaya.test',
          accountRef: 'acct_race',
          deviceId: 'raw-dev-race-owner',
          deviceName: 'Desk',
          modelId: 'vifaya-badge',
          tokenId: 'tok_reject_server_elevation',
          token: 'vf_agt_reject_server_elevation',
          setAsDefault: true,
          voiceAgentApproved: false,
          voiceOwner: false,
          effectiveVoiceEnabled: false,
          voiceRoutingMode: null,
        },
      },
      dir
    );
    await assert.rejects(
      () => connectFinish({ env: 'staging', client: 'cursor', storeDir: dir, portOverride: port }),
      /PAIR_RECOVERY_INVALID_ENVELOPE/
    );
    assert.ok(await loadPendingPair({ storeDir: dir, env: 'staging', client: 'cursor' }));

    // Case D: On direct ACK, server returns authoritative false while client staged true -> never elevate!
    scenario = 'server_restricts_ack';
    desktopState = 'approved';
    await connectStart({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    const restrictedAck = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(restrictedAck.status, 'connected');
    assert.equal(restrictedAck.voiceAgentApproved, false);
    assert.equal(restrictedAck.voiceEnabled, false);
    assert.equal(restrictedAck.voiceRoutingMode, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Wave 2C: ambiguous PAIR_NOT_READY preserves pending file, while terminal rejection deletes it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-ack-preserve-'));
  let ackMode = 'PAIR_NOT_READY';

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/pair/request') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ requestId: 'pair_ambig_1', deviceName: 'Desk', env: 'staging', expiresInSec: 90 }));
        return;
      }
      if (req.url === '/v1/pair/poll') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'approved',
            requestId: 'pair_ambig_1',
            apiBase: 'https://staging.vifaya.test',
            env: 'staging',
            accountRef: 'acct_ambig',
            deviceId: 'raw-dev-ambig',
            deviceName: 'Desk',
            modelId: 'vifaya-badge',
            tokenId: 'tok_ambig_1',
            token: 'vf_agt_ambig_1',
            setAsDefault: true,
            voiceAgentApproved: true,
            voiceRoutingMode: 'wake_word',
          })
        );
        return;
      }
      if (req.url === '/v1/pair/ack') {
        if (ackMode === 'PAIR_NOT_READY') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'PAIR_NOT_READY', status: 'acknowledging' }));
        } else if (ackMode === '404') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'PAIR_REQUEST_NOT_FOUND' }));
        } else if (ackMode === 'PAIR_EXPIRED') {
          res.writeHead(410, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'PAIR_EXPIRED' }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              status: 'acknowledged',
              requestId: 'pair_ambig_1',
              env: 'staging',
              client: 'codex',
              accountRef: 'acct_ambig',
              deviceId: 'raw-dev-ambig',
              tokenId: 'tok_ambig_1',
              voiceAgentApproved: true,
              voiceOwner: true,
              effectiveVoiceEnabled: true,
              voiceRoutingMode: 'wake_word',
            })
          );
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    await connectStart({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });

    // 1. PAIR_NOT_READY MUST preserve pending-pair file and stagedApproval
    ackMode = 'PAIR_NOT_READY';
    const rNotReady = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(rNotReady.status, 'failed');
    assert.match(rNotReady.message, /PAIR_NOT_READY/);
    const afterNotReady = await loadPendingPair({ storeDir: dir, env: 'staging', client: 'codex' });
    assert.ok(afterNotReady?.record.stagedApproval);

    // 2. 404 on ACK MUST also preserve pending-pair file
    ackMode = '404';
    const r404 = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(r404.status, 'failed');
    const after404 = await loadPendingPair({ storeDir: dir, env: 'staging', client: 'codex' });
    assert.ok(after404?.record.stagedApproval);

    // 3. Explicit terminal rejection (PAIR_EXPIRED) deletes pending-pair file
    ackMode = 'PAIR_EXPIRED';
    const rExpired = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(rExpired.status, 'failed');
    assert.match(rExpired.message, /PAIR_EXPIRED/);
    assert.equal(await loadPendingPair({ storeDir: dir, env: 'staging', client: 'codex' }), null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Wave 2C: 503 ACK_PERSIST_FAILED preserves pending file for retry while 409 ACK_DECISION_CONFLICT fails closed without committing credentials', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-ack-persist-conflict-'));
  let ackBehavior = '503';

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/pair/request') {
      res.writeHead(200);
      res.end(JSON.stringify({ requestId: 'pair_ack_edge_1', deviceName: 'Edge Moodi', expiresInSeconds: 120 }));
      return;
    }
    if (req.url === '/v1/pair/poll') {
      res.writeHead(200);
      res.end(JSON.stringify({
        status: 'approved',
        requestId: body.requestId,
        apiBase: 'https://staging.vifaya.test',
        env: 'staging',
        accountRef: 'acct_edge_1',
        deviceId: 'raw-dev-edge-1',
        deviceName: 'Edge Moodi',
        modelId: 'vifaya-badge',
        tokenId: 'agt_88888888-8888-4888-8888-888888888888',
        token: 'vf_agt_edge_1',
        setAsDefault: true,
        voiceAgentApproved: false,
        voiceRoutingMode: null,
      }));
      return;
    }
    if (req.url === '/v1/pair/ack') {
      if (ackBehavior === '503') {
        res.writeHead(503);
        res.end(JSON.stringify({ error: 'ACK_PERSIST_FAILED' }));
        return;
      }
      if (ackBehavior === '409') {
        res.writeHead(409);
        res.end(JSON.stringify({ error: 'ACK_DECISION_CONFLICT' }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({
        ok: true,
        status: 'acknowledged',
        requestId: body.requestId,
        env: 'staging',
        client: 'codex',
        accountRef: 'acct_edge_1',
        deviceId: 'raw-dev-edge-1',
        tokenId: 'agt_88888888-8888-4888-8888-888888888888',
        voiceAgentApproved: false,
        voiceOwner: false,
        effectiveVoiceEnabled: false,
        voiceRoutingMode: null,
      }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    await connectStart({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });

    // 1. 503 ACK_PERSIST_FAILED rolls back credentials AND preserves pending file so retry can succeed.
    ackBehavior = '503';
    const r503 = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(r503.status, 'failed');
    assert.match(r503.message, /ACK_PERSIST_FAILED|503/);
    assert.ok(await loadPendingPair({ storeDir: dir, env: 'staging', client: 'codex' }));
    await assert.rejects(() => loadProfile('staging-codex', { storeDir: dir }), /PROFILE_NOT_FOUND/);

    // 2. 409 ACK_DECISION_CONFLICT fails closed without committing credentials.
    ackBehavior = '409';
    const r409 = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(r409.status, 'failed');
    assert.match(r409.message, /ACK_DECISION_CONFLICT|409/);
    await assert.rejects(() => loadProfile('staging-codex', { storeDir: dir }), /PROFILE_NOT_FOUND/);

    // 3. Direct retry via connectFinish recovers the preserved pending file cleanly when Desktop returns 200 OK.
    ackBehavior = '200';
    const rOk = await connectFinish({ env: 'staging', client: 'codex', storeDir: dir, portOverride: port });
    assert.equal(rOk.status, 'connected');
    assert.equal(rOk.voiceEnabled, false);
    const saved = await loadProfile('staging-codex', { storeDir: dir });
    assert.equal(saved.profile.devices['raw-dev-edge-1'].modelId, 'vifaya-badge');
    assert.equal(saved.profile.devices['raw-dev-edge-1'].voiceEnabled, false);
    assert.equal(saved.profile.devices['raw-dev-edge-1'].voiceRoutingMode, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Blocker 3: daemon strips VIFAYA_TOKEN / VIFAYA_WORKSPACE_TOKEN / VIFAYA_DEVICE_ID from all AI runner subprocesses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-env-strip-'));
  const fakeBin = join(dir, 'fake-codex.mjs');
  await writeFile(
    fakeBin,
    [
      '#!/usr/bin/env node',
      'const leaked = Object.keys(process.env).filter(k => /vifaya_(token|workspace_token|device_id)/i.test(k));',
      'if (leaked.length > 0) { console.error("LEAKED:" + leaked.join(",")); process.exit(2); }',
      'if (process.argv.some(a => a.includes("Output ONLY a raw JSON"))) {',
      '  console.log(JSON.stringify({ title: "Plan", options: ["Run"], details: ["ok"] }));',
      '} else {',
      '  console.log("Clean Done");',
      '}',
    ].join('\n'),
    { mode: 0o755 }
  );

  const prevTok = process.env.VIFAYA_TOKEN;
  const prevWsTok = process.env.VIFAYA_WORKSPACE_TOKEN;
  const prevDev = process.env.VIFAYA_DEVICE_ID;
  process.env.VIFAYA_TOKEN = 'vf_agt_should_never_leak';
  process.env.VIFAYA_WORKSPACE_TOKEN = 'core_secret_should_never_leak';
  process.env.VIFAYA_DEVICE_ID = 'raw_dev_should_never_leak';

  let socket = null;
  const relay = new VifayaRelayClient({
    apiBase: 'https://staging.vifaya.test',
    deviceId: 'raw-dev-daemon',
    token: 'vf_agt_daemon',
    log: () => {},
    webSocketFactory: (url, headers) => {
      socket = new MockWebSocket(url, headers);
      setTimeout(() => socket.open(), 5);
      const origSend = socket.send.bind(socket);
      socket.send = data => {
        origSend(data);
        try {
          const parsed = JSON.parse(data);
          if (parsed.type === 'command') {
            setTimeout(() => {
              socket.receiveJson({ type: 'command_result', reqId: parsed.reqId, ok: true });
              if (parsed.commandType === 'aibot_state' && (parsed.payload.state === 5 || parsed.payload.state === 6)) {
                const reqId = parsed.payload.reqId;
                const action = parsed.payload.state === 5 ? 1 : 2; // BOT_REPLY.CHOICE (1) or BOT_REPLY.APPROVE (2)
                const buf = Buffer.from([reqId & 0xff, (reqId >> 8) & 0xff, action, 0]);
                socket.receiveJson({
                  type: 'device_event',
                  eventType: 'aibot_reply',
                  reqId,
                  payloadB64: buf.toString('base64'),
                });
              }
            }, 5);
          }
        } catch {}
      };
      return socket;
    },
  });

  const daemon = new VifayaBotDaemon(relay, {
    runner: 'codex',
    workdir: dir,
    executableOverrides: { codex: fakeBin },
    log: () => {},
  });

  try {
    await daemon.start();
    const res = await daemon.handleVoiceCommand({
      id: 'vc_env_1',
      transcript: 'Check env hygiene',
      locale: 'en-US',
      pttSeq: 1,
      confidence: 0.95,
      source: 'test',
      receivedAt: new Date().toISOString(),
    });
    assert.equal(res.status, 'done');
    assert.equal(res.summary, 'Clean Done');
  } finally {
    daemon.stop();
    if (prevTok === undefined) delete process.env.VIFAYA_TOKEN;
    else process.env.VIFAYA_TOKEN = prevTok;
    if (prevWsTok === undefined) delete process.env.VIFAYA_WORKSPACE_TOKEN;
    else process.env.VIFAYA_WORKSPACE_TOKEN = prevWsTok;
    if (prevDev === undefined) delete process.env.VIFAYA_DEVICE_ID;
    else process.env.VIFAYA_DEVICE_ID = prevDev;
    await rm(dir, { recursive: true, force: true });
  }
});
