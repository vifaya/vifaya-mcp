import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MockRelayCore as DeviceRelayCore } from './helpers/mock-relay-core.mjs';
import {
  BOT_REPLY,
  BOT_STATE,
  classifyVoiceUtterance,
  NOTIFY_LEVEL,
  VOICE_ACK_STATUS,
  VifayaBotDaemon,
  VifayaMcpServer,
  VifayaRelayClient,
} from '../dist/index.js';

/**
 * In-process WebSocket pair bridging `VifayaRelayClient` directly to the REAL `DeviceRelayCore`,
 * so tests exercise real scope checks, wireReqId translation, early-reply ordering, and at-most-once delivery.
 */
function createCoreHarness() {
  const sockets = new Set();
  const store = new Map();
  const core = new DeviceRelayCore({
    getWebSockets: () => [...sockets].filter(s => s.closed === null),
    acceptWebSocket: ws => {
      sockets.add(ws);
    },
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
          'X-Relay-Client-Id': 'host-iphone',
          'X-Relay-User-Id': 'u-owner',
          'X-Relay-Role': 'owner',
          'X-Relay-Platform': 'ios',
          'X-Relay-Label': 'iPhone',
          'X-Relay-Epoch': '1',
          'X-Relay-Is-Agent': '0',
          'X-Relay-Scopes': '["*"]',
        },
      }),
      ws
    );
    assert.equal(err, null);
    core.handleMessage(ws, JSON.stringify({ type: 'host_state', isHost: true, batteryPercent: 91 }));
    return ws;
  }

  function makeAgentWebSocketFactory(scopes = ['device:aibot', 'device:notify', 'device:remind']) {
    return () => {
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

      const err = core.acceptUpgrade(
        new Request('https://relay.internal/ws', {
          headers: {
            Upgrade: 'websocket',
            'X-Relay-Client-Id': 'mcp-agent-1',
            'X-Relay-User-Id': 'u-owner',
            'X-Relay-Role': 'editor',
            'X-Relay-Platform': 'mcp',
            'X-Relay-Label': 'VIFAYA MCP',
            'X-Relay-Epoch': '1',
            'X-Relay-Is-Agent': '1',
            'X-Relay-Token-Id': 'tok-mcp-1',
            'X-Relay-Scopes': JSON.stringify(scopes),
          },
        }),
        serverSide
      );
      assert.equal(err, null);
      queueMicrotask(() => {
        clientSide.readyState = 1;
        emit('open', {});
      });
      return clientSide;
    };
  }

  return { core, createHostSocket, makeAgentWebSocketFactory };
}

function sendBadgeReply(core, hostWs, wireReqId, action, selectedIdx = 0) {
  core.handleMessage(
    hostWs,
    JSON.stringify({
      type: 'device_event',
      eventType: 'aibot_reply',
      payloadB64: Buffer.from([wireReqId & 0xff, (wireReqId >> 8) & 0xff, action, selectedIdx]).toString('base64'),
    })
  );
}

test('MCP Server full voice-to-bot loop: voice notification -> wait -> progress -> early choice reply -> confirm -> done card', async () => {
  const { core, createHostSocket, makeAgentWebSocketFactory } = createCoreHarness();
  const hostWs = createHostSocket();

  const relay = new VifayaRelayClient({
    apiBase: 'https://vifaya.test',
    deviceId: 'dev-mcp-1',
    token: 'vf_agt_test',
    webSocketFactory: makeAgentWebSocketFactory(),
    log: () => {},
  });
  const emittedNotifications = [];
  const server = new VifayaMcpServer(relay, {
    writeOut: line => emittedNotifications.push(JSON.parse(line)),
  });

  try {
    const initResp = await server.handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initResp.result.serverInfo.name, '@vifaya/mcp-server');

    const toolsResp = await server.handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    // Agent token without workspace:read/write scopes hides workspace tools (18 badge tools)
    assert.equal(toolsResp.result.tools.length, 18);
    assert.ok(!toolsResp.result.tools.some(t => t.name.startsWith('workspace_')));
    const deniedWs = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'workspace_get_timeline', arguments: {} },
    });
    assert.equal(deniedWs.result.isError, true);
    assert.ok(deniedWs.result.content[0].text.includes('FORBIDDEN_SCOPE'));

    await relay.connect();
    await new Promise(r => setTimeout(r, 20));
    // Passive MCP server MUST stay aibotReady=false while idle so it never hijacks K1 voice!
    assert.equal(core.getPresence().processors.aibotReady, false);

    // Bot explicitly starts waiting via MCP tool -> temporarily claims aibotReady=true
    const waitPromise = server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'badge_wait_voice_command', arguments: { timeoutSec: 2 } },
    });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(core.getPresence().processors.aibotReady, true);

    // Host simulates user speaking on K1 (Flutter sends base64 JSON voice_transcript)
    core.handleMessage(
      hostWs,
      JSON.stringify({
        type: 'device_event',
        eventType: 'voice_transcript',
        payloadB64: Buffer.from(
          JSON.stringify({
            text: '帮我跑完测试并发布 staging',
            locale: 'zh-CN',
            pttSeq: 12,
            confidence: 0.94,
            source: 'native',
          })
        ).toString('base64'),
      })
    );

    const waitResp = await waitPromise;
    await new Promise(r => setTimeout(r, 20));
    // Immediately releases aibot capability back to false once wait finishes!
    assert.equal(core.getPresence().processors.aibotReady, false);

    // Verify MCP notifications fired for the received command
    assert.ok(emittedNotifications.some(n => n.method === 'notifications/resources/updated' && n.params.uri === 'vifaya://badge/inbox'));
    assert.ok(emittedNotifications.some(n => n.method === 'notifications/message' && n.params.data.transcript === '帮我跑完测试并发布 staging'));
    assert.equal(waitResp.result.structuredContent.received, true);
    assert.equal(waitResp.result.structuredContent.command.transcript, '帮我跑完测试并发布 staging');

    // Host auto-replies to commands — and for CHOICE (state=5), sends aibot_reply BEFORE command_result ACK!
    const receivedOnHost = [];
    hostWs.onMessage(msg => {
      if (msg.type !== 'forward_command') return;
      receivedOnHost.push(msg);
      if (msg.commandType === 'aibot_state' && msg.payload.state === BOT_STATE.CHOICE) {
        // Early reply before command_result!
        setTimeout(() => {
          sendBadgeReply(core, hostWs, msg.payload.reqId, BOT_REPLY.CHOICE, 1);
          core.handleMessage(
            hostWs,
            JSON.stringify({ type: 'command_result', reqId: msg.reqId, toClientId: msg.fromClientId, ok: true })
          );
        }, 5);
        return;
      }
      core.handleMessage(
        hostWs,
        JSON.stringify({ type: 'command_result', reqId: msg.reqId, toClientId: msg.fromClientId, ok: true })
      );
      if (msg.commandType === 'aibot_state' && msg.payload.state === BOT_STATE.CONFIRM) {
        setTimeout(() => {
          sendBadgeReply(core, hostWs, msg.payload.reqId, BOT_REPLY.APPROVE, 0);
        }, 5);
      }
    });

    // Progress -> Choice -> Confirm -> Done + pushCard
    const progResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'badge_update_progress',
        arguments: { state: 'running', progressPct: 35, title: 'Running tests...' },
      },
    });
    assert.equal(progResp.result.structuredContent.ok, true);

    const choiceResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'badge_ask_choice',
        arguments: { title: 'Select Plan', options: ['Fast Fix', 'Full Refactor'], timeoutSec: 5 },
      },
    });
    assert.equal(choiceResp.result.structuredContent.status, 'selected');
    assert.equal(choiceResp.result.structuredContent.selectedIndex, 1);
    assert.equal(choiceResp.result.structuredContent.selectedOption, 'Full Refactor');

    const confirmResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'badge_ask_confirm',
        arguments: { title: 'Deploy staging?', timeoutSec: 5 },
      },
    });
    assert.equal(confirmResp.result.structuredContent.status, 'approved');

    const doneResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'badge_update_progress',
        arguments: {
          state: 'done',
          progressPct: 100,
          title: 'Deploy OK',
          detail: 'All 24 server tests and 84 Flutter tests passed; staging deployed cleanly.',
          pushCard: true,
        },
      },
    });
    assert.equal(doneResp.result.structuredContent.ok, true);

    const doneFwd = receivedOnHost.find(m => m.commandType === 'aibot_state' && m.payload.state === BOT_STATE.DONE);
    assert.equal(doneFwd.payload.title, 'Deploy OK');
    assert.ok(doneFwd.payload.detail.includes('84 Flutter tests'));
    const cardFwd = receivedOnHost.find(m => m.commandType === 'usb_notify' && m.payload.level === NOTIFY_LEVEL.CHAT);
    assert.ok(cardFwd.payload.body.includes('All 24 server tests'));
  } finally {
    relay.close();
  }
});

test('Autonomous Daemon (demo + cmd with localhost bridge) handles cancel and full approve execution', async () => {
  const { core, createHostSocket, makeAgentWebSocketFactory } = createCoreHarness();
  const hostWs = createHostSocket();

  let confirmAction = BOT_REPLY.CANCEL;
  const hostStates = [];
  hostWs.onMessage(msg => {
    if (msg.type !== 'forward_command') return;
    core.handleMessage(
      hostWs,
      JSON.stringify({ type: 'command_result', reqId: msg.reqId, toClientId: msg.fromClientId, ok: true })
    );
    if (msg.commandType === 'aibot_state') {
      hostStates.push(msg.payload);
      if (msg.payload.state === BOT_STATE.CHOICE) {
        setTimeout(() => sendBadgeReply(core, hostWs, msg.payload.reqId, BOT_REPLY.CHOICE, 0), 5);
      } else if (msg.payload.state === BOT_STATE.CONFIRM) {
        setTimeout(() => sendBadgeReply(core, hostWs, msg.payload.reqId, confirmAction, 0), 5);
      }
    }
  });

  const relay = new VifayaRelayClient({
    apiBase: 'https://vifaya.test',
    deviceId: 'dev-daemon-1',
    token: 'vf_agt_daemon',
    webSocketFactory: makeAgentWebSocketFactory(),
    log: () => {},
  });

  // 1) Demo runner: cancel at confirm -> resets badge to IDLE
  const demoDaemon = new VifayaBotDaemon(relay, { runner: 'demo', log: () => {} });
  try {
    await demoDaemon.start();
    const resCancel = await demoDaemon.handleVoiceCommand({
      id: 'v1',
      transcript: '清理临时文件',
      locale: 'zh-CN',
      pttSeq: 1,
      confidence: 0.95,
      source: 'native',
      receivedAt: new Date().toISOString(),
    });
    assert.equal(resCancel.status, 'cancelled');
    assert.equal(hostStates.at(-1).state, BOT_STATE.IDLE);

    // 2) Demo runner: approve -> completes with DONE
    confirmAction = BOT_REPLY.APPROVE;
    const resOk = await demoDaemon.handleVoiceCommand({
      id: 'v2',
      transcript: '修复单元测试',
      locale: 'zh-CN',
      pttSeq: 2,
      confidence: 0.95,
      source: 'native',
      receivedAt: new Date().toISOString(),
    });
    assert.equal(resOk.status, 'done');
    assert.equal(resOk.selectedOption, 'Fast Fix');
    assert.equal(hostStates.at(-1).state, BOT_STATE.DONE);

    // 3) Custom CLI runner (`cmd`) using ephemeral localhost HTTP bridge (/choice + /confirm)
    const inlineBot = `node -e "
      (async () => {
        const h = { Authorization: 'Bearer ' + process.env.VIFAYA_BADGE_BRIDGE_TOKEN, 'Content-Type': 'application/json' };
        const base = process.env.VIFAYA_BADGE_BRIDGE_URL;
        const c = await (await fetch(base + '/choice', { method: 'POST', headers: h, body: JSON.stringify({ title: 'Bot Mode', options: ['Quick', 'Deep'] }) })).json();
        const ok = await (await fetch(base + '/confirm', { method: 'POST', headers: h, body: JSON.stringify({ title: 'Run ' + c.selectedOption + '?' }) })).json();
        console.log('Executed ' + process.env.VIFAYA_PROMPT + ' via ' + c.selectedOption + ' (' + ok.status + ')');
      })();
    "`;
    const cmdDaemon = new VifayaBotDaemon(relay, { runner: 'cmd', customCmd: inlineBot, log: () => {} });
    const resCmd = await cmdDaemon.handleVoiceCommand({
      id: 'v3',
      transcript: 'build release',
      locale: 'en-US',
      pttSeq: 3,
      confidence: 0.96,
      source: 'native',
      receivedAt: new Date().toISOString(),
    });
    assert.equal(resCmd.status, 'done');
    assert.ok(resCmd.detail.includes('Executed build release via Quick (approved)'));
  } finally {
    demoDaemon.stop();
  }
});

test('MCP raw voice fallback matches all 48 four-language vectors, rejects low-conf/negation/expired PTT, and exposes workspace tools when authorized', async () => {
  // 1. Shared 48 four-language contract vectors
  const vectors = JSON.parse(
    readFileSync(new URL('./fixtures/voice-reminder-vectors.json', import.meta.url), 'utf8')
  );
  for (const c of vectors.cases) {
    const parsed = classifyVoiceUtterance(c.text, new Date(c.now ?? vectors.now));
    assert.equal(parsed.kind, c.kind, c.text);
    const actualDur = parsed.reminder?.durationSec ?? (parsed.cancel ? 0 : undefined);
    assert.equal(actualDur, c.durationSec ?? undefined, c.text);
    const actualLabel = parsed.reminder?.displayLabel ?? (parsed.cancel ? '' : undefined);
    assert.equal(actualLabel, c.displayLabel ?? undefined, c.text);
    assert.equal(parsed.reminder?.language ?? undefined, c.language ?? undefined, c.text);
  }

  // 2. Raw audio fallback guardrails over real DeviceRelayCore
  const { core, createHostSocket, makeAgentWebSocketFactory } = createCoreHarness();
  const hostWs = createHostSocket();
  const forwarded = [];
  let rejectRoutedBotAck = false;
  hostWs.onMessage(msg => {
    if (msg.type !== 'forward_command') return;
    forwarded.push(msg);
    const ok = !(rejectRoutedBotAck && msg.commandType === 'voice_ack' && msg.payload.status === VOICE_ACK_STATUS.ROUTED_BOT);
    core.handleMessage(
      hostWs,
      JSON.stringify({
        type: 'command_result',
        reqId: msg.reqId,
        toClientId: msg.fromClientId,
        ok,
        ...(ok ? {} : { error: 'PTT_EXPIRED' }),
      })
    );
  });

  const origFetch = globalThis.fetch;
  let nextAsr = { text: '倒计时 5 分钟', confidence: 0.92, provider: 'cloud' };
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.endsWith('/api/devices/v1/voice/asr')) {
      return Response.json(nextAsr);
    }
    if (url.endsWith('/api/devices/v1/workspace/capabilities')) {
      return Response.json({ isAgent: true, workspaceRead: true, workspaceWrite: true, scopes: ['device:aibot', 'workspace:read', 'workspace:write'] });
    }
    return origFetch(input, init);
  };

  const relay = new VifayaRelayClient({
    apiBase: 'https://vifaya.test',
    deviceId: 'dev-raw-1',
    token: 'vf_agt_ws_enabled',
    capabilities: ['aibot', 'remind'],
    webSocketFactory: makeAgentWebSocketFactory(['device:aibot', 'device:remind', 'workspace:read', 'workspace:write']),
    log: () => {},
  });
  const server = new VifayaMcpServer(relay, { writeOut: () => {} });
  const receivedVoice = [];
  relay.onVoiceCommand(cmd => receivedVoice.push(cmd));

  function sendRawPtt(pttSeq) {
    const startPay = Buffer.from([1, 3, 0x80, 0x3e, 1, 0, 0, pttSeq]).toString('base64');
    const chunkPay = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 3]), Buffer.alloc(80, 0x12)]).toString('base64');
    const stopPay = Buffer.from([0, 3, 0x80, 0x3e, 1, 15, 0, pttSeq]).toString('base64');
    core.handleMessage(hostWs, JSON.stringify({ type: 'device_event', eventType: 'voice_ctrl', payloadB64: startPay }));
    for (let i = 0; i < 15; i++) {
      core.handleMessage(hostWs, JSON.stringify({ type: 'device_event', eventType: 'voice_chunk', payloadB64: chunkPay }));
    }
    core.handleMessage(hostWs, JSON.stringify({ type: 'device_event', eventType: 'voice_ctrl', payloadB64: stopPay }));
  }

  try {
    await relay.connect();
    await new Promise(r => setTimeout(r, 20));

    // Dynamic tools/list exposes all 19 tools when token has workspace:read
    const toolsResp = await server.handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(toolsResp.result.tools.length, 19);

    // A) AUTO reminder -> sets remind_set(300) and NEVER enqueues to Bot
    nextAsr = { text: '倒计时 5 分钟', confidence: 0.92, provider: 'cloud' };
    sendRawPtt(21);
    await new Promise(r => setTimeout(r, 60));
    assert.ok(forwarded.some(m => m.commandType === 'remind_set' && m.payload.durationSec === 300 && m.payload.pttSeq === 21));
    assert.equal(receivedVoice.length, 0);

    // B) Negation -> sends VOICE_ACK_CANCELLED and NEVER enqueues to Bot
    nextAsr = { text: '不用设倒计时', confidence: 0.95, provider: 'cloud' };
    sendRawPtt(22);
    await new Promise(r => setTimeout(r, 60));
    assert.ok(forwarded.some(m => m.commandType === 'voice_ack' && m.payload.pttSeq === 22 && m.payload.status === VOICE_ACK_STATUS.CANCELLED));
    assert.equal(receivedVoice.length, 0);

    // C) Low confidence (0.35 < 0.62) -> sends VOICE_ACK_REJECTED and NEVER enqueues to Bot
    nextAsr = { text: '帮我部署代码', confidence: 0.35, provider: 'cloud' };
    sendRawPtt(23);
    await new Promise(r => setTimeout(r, 60));
    assert.ok(forwarded.some(m => m.commandType === 'voice_ack' && m.payload.pttSeq === 23 && m.payload.status === VOICE_ACK_STATUS.REJECTED));
    assert.equal(receivedVoice.length, 0);

    // D) Expired PTT (voice_ack ROUTED_BOT rejected by device) -> NEVER enqueues to Bot
    rejectRoutedBotAck = true;
    nextAsr = { text: '帮我检查一下构建状态', confidence: 0.93, provider: 'cloud' };
    sendRawPtt(24);
    await new Promise(r => setTimeout(r, 60));
    assert.equal(receivedVoice.length, 0);

    // E) Valid Bot prompt with accepted ROUTED_BOT ack -> enqueues cleanly!
    rejectRoutedBotAck = false;
    sendRawPtt(25);
    await new Promise(r => setTimeout(r, 60));
    assert.equal(receivedVoice.length, 1);
    assert.equal(receivedVoice[0].transcript, '帮我检查一下构建状态');
  } finally {
    globalThis.fetch = origFetch;
    relay.close();
  }
});

test('MCP badge_show_text/image, deliveryId dedup, timeout cancelInteraction, and generic process runner roundtrip', async () => {
  const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const tmpDir = mkdtempSync(join(tmpdir(), 'vifaya-mcp-proc-'));
  const fakeAgent = join(tmpDir, 'fake-agent.mjs');
  writeFileSync(
    fakeAgent,
    `#!/usr/bin/env node
const url = process.env.VIFAYA_BADGE_BRIDGE_URL;
const tok = process.env.VIFAYA_BADGE_BRIDGE_TOKEN;
const headers = { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' };
const choiceResp = await fetch(url + '/choice', {
  method: 'POST',
  headers,
  body: JSON.stringify({ title: 'Agent Plan', options: ['Quick Fix', 'Deep Audit'] }),
});
const choice = await choiceResp.json();
const confirmResp = await fetch(url + '/confirm', {
  method: 'POST',
  headers,
  body: JSON.stringify({ title: 'Run ' + choice.selectedOption + '?' }),
});
await confirmResp.json();
process.stdout.write('Applied Quick Fix cleanly\\nAll checks green');
`
  );
  chmodSync(fakeAgent, 0o755);
  const sampleImg = join(tmpDir, 'dot.png');
  writeFileSync(sampleImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const { core, createHostSocket, makeAgentWebSocketFactory } = createCoreHarness();
  const hostWs = createHostSocket();
  const forwarded = [];
  let autoReplyInteractive = false;
  hostWs.onMessage(msg => {
    if (msg.type === 'forward_command') {
      forwarded.push(msg);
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
      if (autoReplyInteractive && msg.commandType === 'aibot_state') {
        if (msg.payload.state === BOT_STATE.CHOICE) {
          setTimeout(() => sendBadgeReply(core, hostWs, msg.payload.reqId, BOT_REPLY.CHOICE, 0), 5);
        } else if (msg.payload.state === BOT_STATE.CONFIRM) {
          setTimeout(() => sendBadgeReply(core, hostWs, msg.payload.reqId, BOT_REPLY.APPROVE, 0), 5);
        }
      }
    }
  });

  const relay = new VifayaRelayClient({
    apiBase: 'https://vifaya.test',
    deviceId: 'dev-mcp-2',
    token: 'vf_agt_demo',
    webSocketFactory: makeAgentWebSocketFactory([
      'device:aibot',
      'device:notify',
      'device:remind',
      'device:push_text',
      'device:push_media',
    ]),
    log: () => {},
  });
  const server = new VifayaMcpServer(relay, { writeOut: () => {} });
  const receivedVoice = [];
  relay.onVoiceCommand(cmd => receivedVoice.push(cmd));

  try {
    await relay.connect();
    await new Promise(r => setTimeout(r, 20));

    // 1) badge_show_text + short alias show_text
    const textResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'show_text',
        arguments: { text: '🚀', textColor: '#ACFF00', fontSize: 64, scrollSpeedPxPerSec: 140 },
      },
    });
    assert.equal(textResp.result.structuredContent.ok, true);
    assert.equal(textResp.result.structuredContent.disposition, 'applied');
    const textFwd = forwarded.find(m => m.commandType === 'push_text_card');
    assert.equal(textFwd.payload.text, '🚀');
    assert.equal(textFwd.payload.textColor, '#ACFF00');

    // 2) badge_show_image (local file succeeds, remote URL rejected)
    const imgResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'badge_show_image', arguments: { filePath: sampleImg, slotId: 2 } },
    });
    assert.equal(imgResp.result.structuredContent.ok, true);
    const mediaFwd = forwarded.find(m => m.commandType === 'push_media');
    assert.equal(mediaFwd.payload.slotId, 2);
    assert.ok(typeof mediaFwd.payload.imageB64 === 'string' && mediaFwd.payload.imageB64.length > 0);

    const remoteUrlErr = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'badge_show_image', arguments: { filePath: 'https://example.com/x.png' } },
    });
    assert.equal(remoteUrlErr.result.isError, true);
    assert.ok(remoteUrlErr.result.content[0].text.includes('UNSUPPORTED_REMOTE_URL'));

    // 3) deliveryId deduplication on duplicate voice_transcript (when active aibot listener is attached)
    relay.setCapabilities(['aibot']);
    relay.setVoiceAcceptor(null);
    const dupEvent = JSON.stringify({
      type: 'device_event',
      eventType: 'voice_transcript',
      deliveryId: 'dlv-unique-1',
      transcript: '运行测试',
    });
    // Simulate duplicate delivery directly through relay ws handler
    const clientWs = core.ctx.getWebSockets().find(s => s.deserializeAttachment()?.clientId === 'mcp-agent-1');
    clientWs.send(dupEvent);
    clientWs.send(dupEvent);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(receivedVoice.length, 1);
    assert.equal(receivedVoice[0].id, 'vc_dlv-unique-1');
    relay.setCapabilities([]);

    // 4) askConfirm timeout sends explicit cancelInteraction=true to dismiss card
    forwarded.length = 0;
    const timeoutRes = await relay.askConfirm({ title: 'Will timeout?', timeoutSec: 2 });
    assert.equal(timeoutRes.status, 'timeout');
    const cancelFwd = forwarded.find(
      m => m.commandType === 'aibot_state' && m.payload.cancelInteraction === true && m.payload.state === BOT_STATE.IDLE
    );
    assert.ok(cancelFwd);

    // 5) Generic process runner executes Bridge Choice -> Confirm -> Done with distinct reqIds
    forwarded.length = 0;
    autoReplyInteractive = true;
    const daemon = new VifayaBotDaemon(relay, {
      runner: 'process',
      workdir: tmpDir,
      executable: fakeAgent,
      choiceTimeoutSec: 5,
      confirmTimeoutSec: 5,
      log: () => {},
    });
    const taskRes = await daemon.handleVoiceCommand({
      id: 'vc_proc_1',
      transcript: 'Check repo health',
      locale: 'en-US',
      pttSeq: 9,
      confidence: 0.95,
      source: 'native',
      receivedAt: new Date().toISOString(),
    });
    assert.equal(taskRes.status, 'done');
    assert.equal(taskRes.summary, 'All checks green');
    const choiceCmd = forwarded.find(m => m.commandType === 'aibot_state' && m.payload.state === BOT_STATE.CHOICE);
    const confirmCmd = forwarded.find(m => m.commandType === 'aibot_state' && m.payload.state === BOT_STATE.CONFIRM);
    assert.ok(choiceCmd && confirmCmd);
    assert.notEqual(choiceCmd.payload.reqId, confirmCmd.payload.reqId);
    daemon.stop();

    // 6) Process-group cleanup: when parent shell exits on SIGTERM while a grandchild
    //    traps SIGTERM, stop() escalates to SIGKILL on the POSIX process group.
    if (process.platform !== 'win32') {
      const pidFile = join(tmpDir, 'grandchild.pid');
      const childJs = join(tmpDir, 'stubborn-child.mjs');
      writeFileSync(
        childJs,
        `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`
      );
      const stubbornRelay = new VifayaRelayClient({
        apiBase: 'https://vifaya.test',
        deviceId: 'dev-mcp-2',
        token: 'vf_agt_demo',
        webSocketFactory: makeAgentWebSocketFactory(['device:aibot', 'device:notify']),
        log: () => {},
      });
      await stubbornRelay.connect();
      await new Promise(r => setTimeout(r, 20));
      const stubbornScript = `node ${JSON.stringify(childJs)} & sleep 30`;
      const stubbornDaemon = new VifayaBotDaemon(stubbornRelay, {
        runner: 'cmd',
        customCmd: stubbornScript,
        workdir: tmpDir,
        killGraceMs: 150,
        log: () => {},
      });
      const runPromise = stubbornDaemon
        .handleVoiceCommand({
          id: 'vc_stop_tree',
          transcript: 'long job',
          locale: 'en-US',
          pttSeq: 12,
          confidence: 0.95,
          source: 'native',
          receivedAt: new Date().toISOString(),
        })
        .catch(() => null);

      let grandchildPid = 0;
      const waitPidDeadline = Date.now() + 3000;
      while (Date.now() < waitPidDeadline) {
        try {
          const txt = readFileSync(pidFile, 'utf8').trim();
          if (txt) {
            grandchildPid = Number(txt);
            break;
          }
        } catch {}
        await new Promise(r => setTimeout(r, 25));
      }
      assert.ok(grandchildPid > 0, 'expected stubborn grandchild PID to be written');

      stubbornDaemon.stop();
      await runPromise;
      await new Promise(r => setTimeout(r, 350));

      let stillAlive = false;
      try {
        process.kill(grandchildPid, 0);
        stillAlive = true;
      } catch {
        stillAlive = false;
      }
      assert.equal(stillAlive, false, 'grandchild trapping SIGTERM must be killed via SIGKILL');
    }
  } finally {
    relay.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
