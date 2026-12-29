import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MockRelayCore as DeviceRelayCore } from './helpers/mock-relay-core.mjs';
import {
  agentInstanceId,
  BOT_REPLY,
  BOT_STATE,
  DeviceRegistry,
  ensureStableCliEntry,
  getAgentStatus,
  installAgent,
  readAgentState,
  renderLaunchAgentPlist,
  runBadgeCommand,
  runManagedAgent,
  stopAgent,
  uninstallAgent,
  upsertPairedDevice,
  VifayaBotDaemon,
  VifayaMcpServer,
  VifayaRelayClient,
} from '../dist/index.js';

const TEST_STAGING_API_BASE = 'https://staging.vifaya.test';
process.env.VIFAYA_STAGING_API_BASE = TEST_STAGING_API_BASE;

function createRealRelayHarness() {
  const sockets = new Set();
  const store = new Map();
  let clientCounter = 0;
  const core = new DeviceRelayCore({
    getWebSockets: () => [...sockets].filter(s => s.closed === null),
    acceptWebSocket: ws => sockets.add(ws),
    kv: {
      get: k => store.get(k),
      put: (k, v) => store.set(k, structuredClone(v)),
      delete: k => store.delete(k),
    },
  });

  function createHostSocket() {
    const sent = [];
    const handlers = [];
    const ws = {
      attachment: null,
      sent,
      closed: null,
      send(data) {
        const msg = JSON.parse(data);
        sent.push(msg);
        for (const h of handlers) h(msg);
      },
      close(code = 1000, reason = '') {
        this.closed = { code, reason };
      },
      serializeAttachment(att) {
        this.attachment = att;
      },
      deserializeAttachment() {
        return this.attachment;
      },
      onMessage(fn) {
        handlers.push(fn);
      },
    };
    const err = core.acceptUpgrade(
      new Request('https://relay.internal/ws', {
        headers: {
          Upgrade: 'websocket',
          'X-Relay-Client-Id': 'host-mac',
          'X-Relay-User-Id': 'u-owner',
          'X-Relay-Role': 'owner',
          'X-Relay-Platform': 'macos',
          'X-Relay-Label': 'VIFAYA Desktop',
          'X-Relay-Epoch': '1',
          'X-Relay-Is-Agent': '0',
          'X-Relay-Scopes': '["*"]',
        },
      }),
      ws
    );
    assert.equal(err, null);
    core.handleMessage(ws, JSON.stringify({ type: 'host_state', isHost: true, batteryPercent: 88 }));
    return ws;
  }

  function makeAgentWsFactory(
    scopes = ['device:aibot', 'device:notify', 'device:remind', 'device:push_text', 'device:push_media']
  ) {
    return () => {
      const id = `agent-${++clientCounter}`;
      const listeners = new Map();
      const emit = (type, event) => {
        for (const fn of listeners.get(type) ?? []) fn(event);
      };
      const serverSide = {
        attachment: null,
        closed: null,
        send(data) {
          queueMicrotask(() => emit('message', { data }));
        },
        close(code = 1000, reason = '') {
          this.closed = { code, reason };
          clientSide.readyState = 3;
          queueMicrotask(() => emit('close', { code, reason }));
        },
        serializeAttachment(att) {
          this.attachment = att;
        },
        deserializeAttachment() {
          return this.attachment;
        },
      };
      const clientSide = {
        readyState: 0,
        serverSide,
        send(data) {
          if (data === 'ping') {
            queueMicrotask(() => emit('message', { data: 'pong' }));
            return;
          }
          core.handleMessage(serverSide, data);
        },
        close(code = 1000, reason = '') {
          serverSide.close(code, reason);
          core.handleClose(serverSide, code, reason);
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
      };

      queueMicrotask(() => {
        clientSide.readyState = 1;
        emit('open', {});
        const err = core.acceptUpgrade(
          new Request('https://relay.internal/ws', {
            headers: {
              Upgrade: 'websocket',
              'X-Relay-Client-Id': id,
              'X-Relay-User-Id': 'u-owner',
              'X-Relay-Role': 'editor',
              'X-Relay-Platform': 'mcp',
              'X-Relay-Label': `Client ${id}`,
              'X-Relay-Epoch': '1',
              'X-Relay-Is-Agent': '1',
              'X-Relay-Token-Id': `tok-${id}`,
              'X-Relay-Scopes': JSON.stringify(scopes),
            },
          }),
          serverSide
        );
        assert.equal(err, null);
      });
      return clientSide;
    };
  }

  return { core, createHostSocket, makeAgentWsFactory };
}

test('Passive multi-window MCP servers stay aibotReady=false and never hijack voice from an active daemon', async () => {
  const { core, createHostSocket, makeAgentWsFactory } = createRealRelayHarness();
  const hostWs = createHostSocket();
  const wsFactory = makeAgentWsFactory();

  // Two idle passive Codex MCP windows
  const mcpRelay1 = new VifayaRelayClient({
    apiBase: 'https://staging.vifaya.test',
    deviceId: 'dev-coexist',
    token: 'vf_agt_1',
    webSocketFactory: wsFactory,
    log: () => {},
  });
  const mcpRelay2 = new VifayaRelayClient({
    apiBase: 'https://staging.vifaya.test',
    deviceId: 'dev-coexist',
    token: 'vf_agt_1',
    webSocketFactory: wsFactory,
    log: () => {},
  });
  const mcp1 = new VifayaMcpServer(mcpRelay1, { writeOut: () => {} });
  const mcp2 = new VifayaMcpServer(mcpRelay2, { writeOut: () => {} });

  // Dedicated background voice daemon
  const agentRelay = new VifayaRelayClient({
    apiBase: 'https://staging.vifaya.test',
    deviceId: 'dev-coexist',
    token: 'vf_agt_1',
    webSocketFactory: wsFactory,
    log: () => {},
  });
  const daemon = new VifayaBotDaemon(agentRelay, {
    runner: 'demo',
    choiceTimeoutSec: 5,
    confirmTimeoutSec: 5,
    log: () => {},
  });

  const done = Promise.withResolvers();
  const daemonCommands = [];
  hostWs.onMessage(msg => {
    if (msg.type !== 'forward_command') return;
    daemonCommands.push(msg);
    if (msg.commandType === "aibot_state" && msg.payload.state === BOT_STATE.DONE) done.resolve();
    core.handleMessage(
      hostWs,
      JSON.stringify({ type: 'command_result', reqId: msg.reqId, toClientId: msg.fromClientId, ok: true })
    );
    if (msg.commandType === 'aibot_state' && msg.payload.state === BOT_STATE.CHOICE) {
      setTimeout(() => {
        core.handleMessage(
          hostWs,
          JSON.stringify({
            type: 'device_event',
            eventType: 'aibot_reply',
            payloadB64: Buffer.from([
              msg.payload.reqId & 0xff,
              (msg.payload.reqId >> 8) & 0xff,
              BOT_REPLY.CHOICE,
              0,
            ]).toString('base64'),
          })
        );
      }, 5);
    } else if (msg.commandType === 'aibot_state' && msg.payload.state === BOT_STATE.CONFIRM) {
      setTimeout(() => {
        core.handleMessage(
          hostWs,
          JSON.stringify({
            type: 'device_event',
            eventType: 'aibot_reply',
            payloadB64: Buffer.from([
              msg.payload.reqId & 0xff,
              (msg.payload.reqId >> 8) & 0xff,
              BOT_REPLY.APPROVE,
              0,
            ]).toString('base64'),
          })
        );
      }, 5);
    }
  });

  try {
    await mcpRelay1.connect();
    await mcpRelay2.connect();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(core.getPresence().processors.aibotReady, false);

    // Start dedicated background daemon -> now aibotReady flips to true
    await daemon.start();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(core.getPresence().processors.aibotReady, true);

    // User presses K1 on badge -> routes straight to daemon (never swallowed by idle mcp1/mcp2!)
    core.handleMessage(
      hostWs,
      JSON.stringify({
        type: 'device_event',
        eventType: 'voice_transcript',
        transcript: '帮我检查当前代码',
        locale: 'zh-CN',
        pttSeq: 9,
      })
    );
    let timeout;
    try {
      await Promise.race([done.promise, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('missing daemon DONE')), 5000);
      })]);
    } finally {
      clearTimeout(timeout);
    }

    assert.ok(daemonCommands.some(c => c.commandType === 'aibot_state' && c.payload.state === BOT_STATE.DONE));
    assert.equal(mcpRelay1.peekVoiceInbox().length, 0);
    assert.equal(mcpRelay2.peekVoiceInbox().length, 0);

    // Also verify mcp1 can still push text to badge while daemon handles voice!
    const textResp = await mcp1.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'badge_show_text', arguments: { text: 'MCP Control OK' } },
    });
    assert.equal(textResp.result.structuredContent.ok, true);
    assert.ok(daemonCommands.some(c => c.commandType === 'push_text_card'));
  } finally {
    await daemon.stopAndWait();
    mcpRelay1.close();
    mcpRelay2.close();
    void mcp2;
  }
});

test('MCP notifications/cancelled aborts in-flight badge_wait_voice_command and clears aibotReady immediately', async () => {
  const { core, createHostSocket, makeAgentWsFactory } = createRealRelayHarness();
  createHostSocket();
  const relay = new VifayaRelayClient({
    apiBase: 'https://staging.vifaya.test',
    deviceId: 'dev-cancel',
    token: 'vf_agt_cancel',
    webSocketFactory: makeAgentWsFactory(),
    log: () => {},
  });
  const server = new VifayaMcpServer(relay, { writeOut: () => {} });

  try {
    await relay.connect();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(core.getPresence().processors.aibotReady, false);

    const waitPromise = server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'badge_wait_voice_command', arguments: { timeoutSec: 30 } },
    });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(core.getPresence().processors.aibotReady, true);

    // Client cancels request 99 via MCP notifications/cancelled
    await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 99, reason: 'User cancelled' },
    });

    const resp = await waitPromise;
    assert.equal(resp, null);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(core.getPresence().processors.aibotReady, false);
  } finally {
    relay.close();
  }
});

test('Direct badge CLI subcommands work immediately with capabilities=[] and zero secret leaks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-badge-cli-'));
  const { core, createHostSocket, makeAgentWsFactory } = createRealRelayHarness();
  const hostWs = createHostSocket();
  const received = [];
  hostWs.onMessage(msg => {
    if (msg.type !== 'forward_command') return;
    received.push(msg);
    core.handleMessage(
      hostWs,
      JSON.stringify({
        type: 'command_result',
        reqId: msg.reqId,
        toClientId: msg.fromClientId,
        ok: true,
        disposition: 'applied',
      })
    );
  });

  try {
    await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_cli',
      deviceId: 'raw-secret-dev-id',
      deviceName: 'Desk Moodi',
      modelId: 'vifaya-badge',
      tokenId: 'agt_cli_1',
      token: 'vf_agt_super_secret_token',
      setAsDefault: true,
    });

    const wsFactory = makeAgentWsFactory();
    const listRes = await runBadgeCommand('list', { profile: 'staging-codex', 'store-dir': dir }, [], {
      webSocketFactory: wsFactory,
      log: () => {},
    });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.data.defaultDevice, 'dev_1');
    assert.equal(listRes.data.devices[0].online, true);
    assert.equal(listRes.data.devices[0].batteryPercent, 88);
    assert.ok(!JSON.stringify(listRes.data).includes('raw-secret-dev-id'));
    assert.ok(!JSON.stringify(listRes.data).includes('vf_agt_super_secret_token'));
    assert.equal(core.getPresence().processors.aibotReady, false);

    const textRes = await runBadgeCommand(
      'show-text',
      {
        profile: 'staging-codex',
        'store-dir': dir,
        text: 'Focus Now',
        color: '#ACFF00',
        'font-size': '64',
      },
      [],
      { webSocketFactory: wsFactory, log: () => {} }
    );
    assert.equal(textRes.data.ok, true);
    assert.equal(textRes.data.device, 'dev_1');
    const textFwd = received.find(m => m.commandType === 'push_text_card');
    assert.equal(textFwd.payload.text, 'Focus Now');
    assert.equal(textFwd.payload.textColor, '#ACFF00');
    assert.equal(textFwd.payload.fontSize, 64);

    const remRes = await runBadgeCommand(
      'remind',
      { profile: 'staging-codex', 'store-dir': dir, seconds: '120', label: 'Tea' },
      [],
      { webSocketFactory: wsFactory, log: () => {} }
    );
    assert.equal(remRes.data.ok, true);
    const remFwd = received.find(m => m.commandType === 'remind_set');
    assert.equal(remFwd.payload.durationSec, 120);
    assert.equal(remFwd.payload.label, 'Tea');
    assert.equal(core.getPresence().processors.aibotReady, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('VifayaBotDaemon probes runner before claiming aibot and passes safe Codex flags', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'vifaya-daemon-probe-'));
  const { core, createHostSocket, makeAgentWsFactory } = createRealRelayHarness();
  const hostWs = createHostSocket();
  const wsFactory = makeAgentWsFactory();

  try {
    // 1. Missing runner -> start() throws BEFORE registering aibot!
    const relayMissing = new VifayaRelayClient({
      apiBase: 'https://staging.vifaya.test',
      deviceId: 'dev-probe',
      token: 'vf_agt_probe',
      webSocketFactory: wsFactory,
      log: () => {},
    });
    const badDaemon = new VifayaBotDaemon(relayMissing, {
      runner: 'codex',
      executableOverrides: { codex: join(tmp, 'nonexistent-codex-bin') },
      log: () => {},
    });
    await assert.rejects(() => badDaemon.start(), /RUNNER_NOT_FOUND/);
    assert.equal(core.getPresence().processors.aibotReady, false);
    relayMissing.close();

    // 2. Fake Codex executable captures exact CLI flags passed during Plan & Exec
    const argsLogFile = join(tmp, 'codex-args.jsonl');
    const fakeCodex = join(tmp, 'fake-codex.mjs');
    await writeFile(
      fakeCodex,
      [
        '#!/usr/bin/env node',
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(argsLogFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
        "const prompt = process.argv.at(-1) || '';",
        "if (prompt.includes('Output ONLY a raw JSON object')) {",
        `  console.log(JSON.stringify({ title: 'Codex Plan', options: ['Quick Check', 'Full Audit'], details: ['read-only'] }));`,
        '} else {',
        "  console.log('All checks passed cleanly');",
        '}',
      ].join('\n'),
      { mode: 0o755 }
    );
    await chmod(fakeCodex, 0o755);

    hostWs.onMessage(msg => {
      if (msg.type !== 'forward_command') return;
      core.handleMessage(
        hostWs,
        JSON.stringify({ type: 'command_result', reqId: msg.reqId, toClientId: msg.fromClientId, ok: true })
      );
      if (msg.commandType === 'aibot_state' && msg.payload.state === BOT_STATE.CHOICE) {
        setTimeout(() => {
          core.handleMessage(
            hostWs,
            JSON.stringify({
              type: 'device_event',
              eventType: 'aibot_reply',
              payloadB64: Buffer.from([
                msg.payload.reqId & 0xff,
                (msg.payload.reqId >> 8) & 0xff,
                BOT_REPLY.CHOICE,
                0,
              ]).toString('base64'),
            })
          );
        }, 5);
      } else if (msg.commandType === 'aibot_state' && msg.payload.state === BOT_STATE.CONFIRM) {
        setTimeout(() => {
          core.handleMessage(
            hostWs,
            JSON.stringify({
              type: 'device_event',
              eventType: 'aibot_reply',
              payloadB64: Buffer.from([
                msg.payload.reqId & 0xff,
                (msg.payload.reqId >> 8) & 0xff,
                BOT_REPLY.APPROVE,
                0,
              ]).toString('base64'),
            })
          );
        }, 5);
      }
    });

    const relayOk = new VifayaRelayClient({
      apiBase: 'https://staging.vifaya.test',
      deviceId: 'dev-probe',
      token: 'vf_agt_probe',
      webSocketFactory: wsFactory,
      log: () => {},
    });
    const goodDaemon = new VifayaBotDaemon(relayOk, {
      runner: 'codex',
      workdir: join(tmp, 'isolated-workspace'),
      executableOverrides: { codex: fakeCodex },
      choiceTimeoutSec: 5,
      confirmTimeoutSec: 5,
      log: () => {},
    });
    await goodDaemon.start();
    assert.equal(core.getPresence().processors.aibotReady, true);

    const res = await goodDaemon.handleVoiceCommand({
      id: 'vc_codex_1',
      transcript: 'Summarize status',
      locale: 'en-US',
      pttSeq: 2,
      confidence: 0.95,
      source: 'native',
      receivedAt: new Date().toISOString(),
    });
    assert.equal(res.status, 'done');

    const invocations = (await readFile(argsLogFile, 'utf8'))
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    assert.equal(invocations.length, 2);
    for (const argv of invocations) {
      assert.equal(argv[0], 'exec');
      assert.ok(argv.includes('--skip-git-repo-check'));
      assert.ok(argv.includes('--ephemeral'));
      assert.ok(argv.includes('mcp_servers.vifaya.enabled=false'));
      assert.ok(argv.includes('--sandbox'));
      assert.ok(argv.includes('read-only'));
    }

    await goodDaemon.stopAndWait();
    assert.equal(core.getPresence().processors.aibotReady, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('agent-manager: LaunchAgent plist has zero secrets, _npx snapshot persists, sandbox fallback & 4001 revocation stop respawn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-agent-mgr-'));
  const launchDir = join(dir, 'LaunchAgents');
  const fakeBinDir = join(dir, 'bin');
  await mkdir(fakeBinDir, { recursive: true });
  const fakeCodex = join(fakeBinDir, 'codex');
  await writeFile(fakeCodex, '#!/bin/sh\necho ok\n', { mode: 0o755 });
  await chmod(fakeCodex, 0o755);

  try {
    await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_agent',
      deviceId: 'raw-dev-agent-99',
      deviceName: 'Moodi Pro',
      modelId: 'vifaya-badge',
      tokenId: 'tok_v1',
      token: 'vf_agt_secret_agent_token_v1',
      setAsDefault: true,
      voiceAuthorized: true,
      voiceRoutingMode: 'wake_word',
    });

    // 1. Verify ensureStableCliEntry snapshots ephemeral _npx path into ~/.vifaya/runtime/
    const fakeNpxPkg = join(dir, 'cache', '_npx', 'abc123', 'node_modules', '@vifaya', 'mcp-server');
    await mkdir(join(fakeNpxPkg, 'dist'), { recursive: true });
    await writeFile(join(fakeNpxPkg, 'package.json'), JSON.stringify({ name: '@vifaya/mcp-server', version: '0.2.0' }));
    await writeFile(join(fakeNpxPkg, 'dist', 'cli.js'), '#!/usr/bin/env node\nconsole.log("ok");\n', { mode: 0o755 });
    const stablePath = await ensureStableCliEntry(join(fakeNpxPkg, 'dist', 'cli.js'), dir);
    assert.ok(stablePath.includes(join('runtime', 'v0.2.0', 'dist', 'cli.js')));
    await stat(stablePath);

    // 2. Verify renderLaunchAgentPlist invariants (zero secrets, KeepAlive.SuccessfulExit=false)
    const plistXml = renderLaunchAgentPlist({
      label: 'app.vifaya.agent.test1234',
      nodePath: '/opt/homebrew/bin/node',
      cliPath: stablePath,
      profileName: 'staging-codex',
      deviceAlias: 'dev_1',
      runner: 'codex',
      workdir: join(dir, 'workspaces', 'staging-codex'),
      sandbox: 'read-only',
      logPath: join(dir, 'logs', 'agent.log'),
      envPath: '/opt/homebrew/bin:/usr/bin:/bin',
    });
    assert.ok(plistXml.includes('<key>SuccessfulExit</key>'));
    assert.ok(plistXml.includes('<false/>'));
    assert.ok(plistXml.includes('/opt/homebrew/bin/node'));
    assert.ok(!plistXml.includes('vf_agt_'));
    assert.ok(!plistXml.includes('raw-dev-agent-99'));

    // 3. Sandbox failure during launchctl bootstrap degrades gracefully to manual_required
    const sandboxRes = await installAgent({
      profileName: 'staging-codex',
      runner: 'codex',
      cliPath: stablePath,
      storeDir: dir,
      launchAgentsDir: launchDir,
      platform: 'darwin',
      uid: 501,
      executableOverrides: { codex: fakeCodex },
      execCommand: async (_file, args) => {
        if (args[0] === 'bootstrap') {
          return { stdout: '', stderr: 'Bootstrap failed: 1: Operation not permitted', code: 1 };
        }
        return { stdout: '', stderr: '', code: 0 };
      },
    });
    assert.equal(sandboxRes.ok, false);
    assert.equal(sandboxRes.status, 'manual_required');
    assert.equal(sandboxRes.sandboxBlocked, true);
    assert.ok(sandboxRes.manualCommand.includes('agent install --profile staging-codex'));

    // 4. Successful macOS install writes 0600 plist atomically and invokes /bin/launchctl bootstrap (no kickstart -k)
    const launchCalls = [];
    const okRes = await installAgent({
      profileName: 'staging-codex',
      runner: 'codex',
      cliPath: stablePath,
      storeDir: dir,
      launchAgentsDir: launchDir,
      platform: 'darwin',
      uid: 501,
      startupVerifyMs: 0,
      executableOverrides: { codex: fakeCodex },
      execCommand: async (file, args) => {
        launchCalls.push([file, ...args]);
        return { stdout: '', stderr: '', code: 0 };
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 'installed');
    assert.ok(launchCalls.some(c => c[0] === '/bin/launchctl' && c[1] === 'bootstrap'));
    assert.ok(!launchCalls.some(c => c[1] === 'kickstart'));
    if (process.platform !== 'win32') {
      const plistSt = await stat(okRes.plistPath);
      assert.equal(plistSt.mode & 0o777, 0o600);
    }
    await upsertPairedDevice({
      storeDir: dir, env: 'staging', client: 'claude',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_agent', deviceId: 'raw-dev-agent-99', deviceName: 'Moodi Pro',
      modelId: 'vifaya-badge', tokenId: 'tok_other', token: 'vf_agt_other',
      setAsDefault: true, voiceAuthorized: false,
    });
    const other = { profileName: 'staging-claude', storeDir: dir, launchAgentsDir: launchDir };
    await assert.rejects(stopAgent(other), /AGENT_PROFILE_MISMATCH/);
    await assert.rejects(uninstallAgent(other), /AGENT_PROFILE_MISMATCH/);
    await assert.rejects(uninstallAgent({
      ...other, profileName: 'staging-codex', platform: 'darwin',
      execCommand: async () => ({ code: 1, stderr: 'Operation not permitted', stdout: '' }),
    }), /AGENT_BOOTOUT_FAILED/);
    const writtenPlist = await readFile(okRes.plistPath, 'utf8');
    assert.ok(!writtenPlist.includes('vf_agt_secret_agent_token_v1'));
    assert.ok(!writtenPlist.includes('raw-dev-agent-99'));

    // 5. runManagedAgent: device lock prevents duplicate concurrent instances + 4001 persists revoked + prevents respawn!
    let activeSocket = null;
    const mockWsFactory = () => {
      const listeners = new Map();
      const ws = {
        readyState: 0,
        send() {},
        close(code = 1000, reason = '') {
          ws.readyState = 3;
          for (const fn of listeners.get('close') ?? []) fn({ code, reason });
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        triggerOpen() {
          ws.readyState = 1;
          for (const fn of listeners.get('open') ?? []) fn({});
        },
      };
      activeSocket = ws;
      queueMicrotask(() => ws.triggerOpen());
      return ws;
    };

    const bootoutCalls = [];
    const firstRunPromise = runManagedAgent({
      profileName: 'staging-codex',
      runner: 'demo',
      storeDir: dir,
      platform: 'darwin',
      uid: 501,
      webSocketFactory: mockWsFactory,
      execCommand: async (file, args) => {
        bootoutCalls.push([file, ...args]);
        return { stdout: '', stderr: '', code: 0 };
      },
      log: () => {},
    });

    await new Promise(r => setTimeout(r, 30));

    // Concurrent second instance for same device exits 0 immediately due to single-instance lock!
    const dupRes = await runManagedAgent({
      profileName: 'staging-codex',
      runner: 'demo',
      storeDir: dir,
      platform: 'darwin',
      uid: 501,
      webSocketFactory: mockWsFactory,
      log: () => {},
    });
    assert.equal(dupRes.exitCode, 0);
    assert.equal(dupRes.reason, 'already_running');

    // Simulate 4001 revocation on active socket -> exits 0, persists status='revoked', calls bootout!
    activeSocket.close(4001, 'revoked');
    const firstRes = await firstRunPromise;
    assert.equal(firstRes.exitCode, 0);
    assert.equal(firstRes.reason, 'revoked');
    assert.ok(bootoutCalls.some(c => c[1] === 'bootout'));

    const id = agentInstanceId('staging', 'acct_agent', 'raw-dev-agent-99');
    const persisted = await readAgentState(id, dir);
    assert.equal(persisted.status, 'revoked');
    assert.equal(persisted.tokenId, 'tok_v1');

    // B2: stop / uninstall / install MUST NOT bypass permanent revocation tombstone for tok_v1!
    await stopAgent({
      profileName: 'staging-codex',
      storeDir: dir,
      launchAgentsDir: launchDir,
      platform: 'darwin',
      uid: 501,
      execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    });
    await uninstallAgent({
      profileName: 'staging-codex',
      storeDir: dir,
      launchAgentsDir: launchDir,
      platform: 'darwin',
      uid: 501,
      execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    });
    const reinstallRevoked = await installAgent({
      profileName: 'staging-codex',
      runner: 'codex',
      cliPath: stablePath,
      storeDir: dir,
      launchAgentsDir: launchDir,
      platform: 'darwin',
      uid: 501,
      startupVerifyMs: 0,
      executableOverrides: { codex: fakeCodex },
      execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    });
    assert.equal(reinstallRevoked.ok, false);
    assert.equal(reinstallRevoked.status, 'revoked');

    // Restarting with same revoked tokenId after uninstall STILL exits 0 without connecting!
    let connectAttempted = false;
    const respawnRes = await runManagedAgent({
      profileName: 'staging-codex',
      runner: 'demo',
      storeDir: dir,
      platform: 'darwin',
      uid: 501,
      webSocketFactory: () => {
        connectAttempted = true;
        return mockWsFactory();
      },
      log: () => {},
    });
    assert.equal(respawnRes.exitCode, 0);
    assert.equal(respawnRes.reason, 'previously_revoked');
    assert.equal(connectAttempted, false);

    // Re-pairing mints new tokenId='tok_v2' -> runManagedAgent resumes cleanly!
    await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_agent',
      deviceId: 'raw-dev-agent-99',
      deviceName: 'Moodi Pro',
      modelId: 'vifaya-badge',
      tokenId: 'tok_v2',
      token: 'vf_agt_secret_agent_token_v2',
      setAsDefault: true,
      voiceAuthorized: true,
      voiceRoutingMode: 'wake_word',
    });
    const stopCtrl = new AbortController();
    const resumedPromise = runManagedAgent({
      profileName: 'staging-codex',
      runner: 'demo',
      storeDir: dir,
      platform: 'darwin',
      uid: 501,
      stopSignal: stopCtrl.signal,
      webSocketFactory: mockWsFactory,
      log: () => {},
    });
    await new Promise(r => setTimeout(r, 30));
    const status = await getAgentStatus({ profileName: 'staging-codex', storeDir: dir, launchAgentsDir: launchDir });
    assert.equal(status.running, true);
    stopCtrl.abort();
    const resumedRes = await resumedPromise;
    assert.equal(resumedRes.exitCode, 0);
    assert.equal(resumedRes.reason, 'stopped');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('B1/B3/B4/H4/H5/H7/H9 regression suite: voiceAuthorized, HTTP 401 offline revoke, idle duplicate ACK, cap clear fail-closed, workdir perms, and standalone process survival on 1006', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vifaya-v02-regress-'));
  const launchDir = join(dir, 'LaunchAgents');
  try {
    // 1. B1: Declining voice (voiceAuthorized=false) MUST NOT claim voiceOwner; second approved profile claims it!
    const deniedFirst = await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_b1',
      deviceId: 'raw-dev-b1',
      deviceName: 'Shared Badge',
      modelId: 'vifaya-badge',
      tokenId: 'tok_b1_1',
      token: 'vf_agt_b1_1',
      setAsDefault: true,
      voiceAuthorized: false,
    });
    assert.equal(deniedFirst.voiceEnabled, false);

    const approvedSecond = await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'claude',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_b1',
      deviceId: 'raw-dev-b1',
      deviceName: 'Shared Badge',
      modelId: 'vifaya-badge',
      tokenId: 'tok_b1_2',
      token: 'vf_agt_b1_2',
      setAsDefault: true,
      voiceAuthorized: true,
    });
    assert.equal(approvedSecond.voiceEnabled, true);
    assert.equal(approvedSecond.voiceOwnerProfile, null);

    // Re-pairing claude with voiceAuthorized=false releases voice ownership!
    const revokedOnRepair = await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'claude',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_b1',
      deviceId: 'raw-dev-b1',
      deviceName: 'Shared Badge',
      modelId: 'vifaya-badge',
      tokenId: 'tok_b1_3',
      token: 'vf_agt_b1_3',
      setAsDefault: true,
      voiceAuthorized: false,
    });
    assert.equal(revokedOnRepair.voiceEnabled, false);
    assert.equal(revokedOnRepair.previousVoiceEnabled, true);

    // 2. B3: Offline revocation returning 1006 on WS upgrade + HTTP 401 on auth probe -> persists tombstone & exits 0!
    await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'codex',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_b1',
      deviceId: 'raw-dev-b1',
      deviceName: 'Shared Badge',
      modelId: 'vifaya-badge',
      tokenId: 'tok_b3_revoked',
      token: 'vf_agt_b3_revoked',
      setAsDefault: true,
      voiceAuthorized: true,
    });
    const b3Bootout = [];
    const b3Res = await runManagedAgent({
      profileName: 'staging-codex',
      runner: 'demo',
      storeDir: dir,
      platform: 'darwin',
      uid: 501,
      webSocketFactory: () => {
        const listeners = new Map();
        const ws = {
          readyState: 0,
          send() {},
          close() {},
          addEventListener(t, fn) {
            if (!listeners.has(t)) listeners.set(t, new Set());
            listeners.get(t).add(fn);
          },
          removeEventListener() {},
        };
        queueMicrotask(() => {
          ws.readyState = 3;
          for (const fn of listeners.get('close') ?? []) fn({ code: 1006, reason: 'handshake_rejected' });
        });
        return ws;
      },
      fetchFn: async () => new Response('{"code":"UNAUTHORIZED"}', { status: 401 }),
      execCommand: async (file, args) => {
        b3Bootout.push([file, ...args]);
        return { stdout: '', stderr: '', code: 0 };
      },
      log: () => {},
    });
    assert.equal(b3Res.exitCode, 0);
    assert.equal(b3Res.reason, 'revoked');
    assert.ok(b3Bootout.some(c => c[0] === '/bin/launchctl' && c[1] === 'bootout'));

    // 3. H4 & H5: Idle duplicate deliveryId sends ZERO ACK; failed clear [] closes socket!
    const sentFrames = [];
    let failCapClear = false;
    let closedByClient = false;
    const listeners = new Map();
    const fakeWs = {
      readyState: 1,
      send(data) {
        const parsed = JSON.parse(data);
        if (failCapClear && parsed.type === 'register_capabilities' && parsed.capabilities.length === 0) {
          throw new Error('WS_SEND_BROKEN');
        }
        sentFrames.push(parsed);
      },
      close() {
        closedByClient = true;
        fakeWs.readyState = 3;
      },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t).add(fn);
      },
      removeEventListener() {},
    };
    const relayH4 = new VifayaRelayClient({
      apiBase: 'https://staging.vifaya.test',
      deviceId: 'raw-dev-h4',
      token: 'vf_agt_h4',
      webSocketFactory: () => {
        queueMicrotask(() => {
          for (const fn of listeners.get('open') ?? []) fn({});
        });
        return fakeWs;
      },
      log: () => {},
    });
    await relayH4.connect();
    const waitP = relayH4.waitForVoiceCommand(2);
    for (const fn of listeners.get('message') ?? []) {
      fn({
        data: JSON.stringify({
          type: 'device_event',
          eventType: 'voice_transcript',
          deliveryId: 'dup_seen_1',
          transcript: 'first',
        }),
      });
    }
    const got = await waitP;
    assert.equal(got.transcript, 'first');
    assert.equal(sentFrames.filter(f => f.type === 'voice_delivery_ack').length, 1);

    // Now idle (no waiter, no acceptor, capabilities=[]) -> duplicate deliveryId MUST NOT send ACK!
    sentFrames.length = 0;
    for (const fn of listeners.get('message') ?? []) {
      fn({
        data: JSON.stringify({
          type: 'device_event',
          eventType: 'voice_transcript',
          deliveryId: 'dup_seen_1',
          transcript: 'first',
        }),
      });
    }
    assert.equal(sentFrames.filter(f => f.type === 'voice_delivery_ack').length, 0);

    // H5: If clearing capabilities to [] throws on send, socket MUST be closed so Relay drops attachment!
    relayH4.setCapabilities(['aibot']);
    failCapClear = true;
    relayH4.setCapabilities([]);
    assert.equal(closedByClient, true);
    relayH4.close();

    // 4. H7 & H9: customCmd NEVER written to plist; user-supplied existing --workdir mode 0755 preserved!
    const customWorkdir = join(dir, 'user-repo');
    await mkdir(customWorkdir, { recursive: true });
    if (process.platform !== 'win32') {
      await chmod(customWorkdir, 0o755);
    }
    await upsertPairedDevice({
      storeDir: dir,
      env: 'staging',
      client: 'gemini',
      apiBase: 'https://staging.vifaya.test',
      accountRef: 'acct_h7',
      deviceId: 'raw-dev-h7',
      deviceName: 'H7 Badge',
      modelId: 'vifaya-badge',
      tokenId: 'tok_h7_1',
      token: 'vf_agt_h7_1',
      setAsDefault: true,
      voiceAuthorized: true,
    });
    const h7Res = await installAgent({
      profileName: 'staging-gemini',
      runner: 'cmd',
      customCmd: 'python3 bot.py --api-key=SUPER_SECRET_KEY_123',
      workdir: customWorkdir,
      cliPath: resolve('dist/cli.js'),
      storeDir: dir,
      launchAgentsDir: launchDir,
      platform: 'darwin',
      uid: 501,
      startupVerifyMs: 0,
      execCommand: async () => ({ stdout: '', stderr: '', code: 0 }),
    });
    assert.equal(h7Res.ok, true);
    const h7Plist = await readFile(h7Res.plistPath, 'utf8');
    assert.ok(!h7Plist.includes('SUPER_SECRET_KEY_123'));
    assert.ok(!h7Plist.includes('--cmd'));
    assert.ok(h7Plist.includes('<key>VIFAYA_STAGING_API_BASE</key>'));
    assert.ok(h7Plist.includes(`<string>${TEST_STAGING_API_BASE}</string>`));
    if (process.platform !== 'win32') {
      const workdirSt = await stat(customWorkdir);
      assert.equal(workdirSt.mode & 0o777, 0o755);
    }

    // 5. B4: Standalone Node subprocess stays alive across 1006 disconnect (does NOT hit beforeExit 0!)
    const probeScript = join(dir, 'b4-child.mjs');
    const distUrl = new URL('../dist/index.js', import.meta.url).href;
    await writeFile(
      probeScript,
      `
import { VifayaRelayClient } from ${JSON.stringify(distUrl)};
let attempts = 0;
const relay = new VifayaRelayClient({
  apiBase: 'https://staging.vifaya.test',
  deviceId: 'dev-b4',
  token: 'vf_agt_b4',
  keepProcessAlive: true,
  log: () => {},
  webSocketFactory: () => {
    attempts++;
    const listeners = new Map();
    const ws = {
      readyState: 0,
      send() {},
      close() { ws.readyState = 3; },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t).add(fn);
      },
      removeEventListener() {},
    };
    setTimeout(() => {
      if (attempts === 1) {
        ws.readyState = 1;
        for (const fn of listeners.get('open') ?? []) fn({});
        setTimeout(() => {
          ws.readyState = 3;
          for (const fn of listeners.get('close') ?? []) fn({ code: 1006, reason: 'net_drop' });
        }, 20);
      } else {
        ws.readyState = 1;
        for (const fn of listeners.get('open') ?? []) fn({});
        process.stdout.write('RECONNECTED_OK\\n');
        relay.close();
      }
    }, 10);
    return ws;
  },
});
await relay.connect();
`,
      'utf8'
    );
    const childResult = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [probeScript], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        rejectPromise(new Error('B4_SUBPROCESS_TIMEOUT'));
      }, 6000);
      child.stdout.on('data', d => {
        out += d.toString('utf8');
      });
      child.stderr.on('data', d => {
        err += d.toString('utf8');
      });
      child.on('close', code => {
        clearTimeout(t);
        resolvePromise({ code, out, err });
      });
    });
    assert.equal(childResult.code, 0, `stderr: ${childResult.err}`);
    assert.ok(childResult.out.includes('RECONNECTED_OK'), `stdout: ${childResult.out}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
