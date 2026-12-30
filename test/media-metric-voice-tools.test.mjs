import test from 'node:test';
import assert from 'node:assert/strict';
import { VifayaMcpServer } from '../dist/mcp-server.js';
import { VifayaRelayClient } from '../dist/relay-client.js';

function createCommandMockWsFactory() {
  const sent = [];
  const sockets = [];
  const webSocketFactory = () => {
    const listeners = new Map();
    const ws = {
      readyState: 0,
      send(raw) {
        const msg = JSON.parse(raw);
        sent.push(msg);
        if (msg.type === 'command') {
          queueMicrotask(() => {
            for (const fn of listeners.get('message') ?? []) {
              fn({
                data: JSON.stringify({
                  type: 'command_result',
                  reqId: msg.reqId,
                  ok: true,
                  disposition: 'applied',
                }),
              });
            }
          });
        }
      },
      receive(obj) {
        for (const fn of listeners.get('message') ?? []) {
          fn({ data: JSON.stringify(obj) });
        }
      },
      close() {
        ws.readyState = 3;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
    };
    sockets.push(ws);
    setTimeout(() => {
      ws.readyState = 1;
      for (const fn of listeners.get('open') ?? []) fn({});
    }, 5);
    return ws;
  };
  return { webSocketFactory, sent, sockets };
}

test('v0.6.0 MCP tools: canonical MetricCardV1 wire format, video R2 upload, 2-6s duration guard, operation status, and real voice task lifecycle', async () => {
  const { webSocketFactory, sent, sockets } = createCommandMockWsFactory();
  const uploadCalls = [];

  const relay = new VifayaRelayClient({
    apiBase: 'https://vifaya.test',
    deviceId: 'dev-v06',
    token: 'vf_agt_v06',
    webSocketFactory,
    fetchFn: async (url, init) => {
      uploadCalls.push({ url: String(url), method: init?.method, headers: init?.headers });
      return new Response(
        JSON.stringify({
          assetId: 'asset_vid_12345678',
          mimeType: 'video/mp4',
          sizeBytes: 24,
          expiresAt: '2026-12-31T00:00:00Z',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    },
    log: () => {},
  });
  const server = new VifayaMcpServer(relay, { writeOut: () => {} });

  try {
    // 1. Short MP4 video uploads via R2 endpoint and dispatches assetId; duration < 2s rejected
    const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);
    const shortDurErr = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'badge_show_media',
        arguments: { mediaBase64: fakeMp4.toString('base64'), durationSec: 1 },
      },
    });
    assert.equal(shortDurErr.result.isError, true);

    const vidResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'badge_show_media',
        arguments: {
          mediaBase64: fakeMp4.toString('base64'),
          fps: 12,
          durationSec: 4,
          fit: 'cover',
        },
      },
    });
    assert.equal(vidResp.result.isError, undefined);
    assert.equal(vidResp.result.structuredContent.assetId, 'asset_vid_12345678');
    assert.equal(uploadCalls.length, 1);
    assert.ok(uploadCalls[0].url.includes('/api/devices/v1/mcp/media?deviceId=dev-v06'));
    const mediaCmd = sent.find(m => m.type === 'command' && m.commandType === 'push_media');
    assert.equal(mediaCmd.payload.assetId, 'asset_vid_12345678');
    assert.equal(mediaCmd.payload.fps, 12);
    assert.equal(mediaCmd.payload.durationSec, 4);

    // 2. SVG payload is rejected cleanly
    const svgResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'badge_show_media',
        arguments: {
          imageBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64'),
        },
      },
    });
    assert.equal(svgResp.result.isError, true);

    // 3. badge_show_metric dispatches canonical Flutter-compatible { metric: MetricCardV1 } envelope
    const metricResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'badge_show_metric',
        arguments: {
          metric: {
            version: 1,
            id: 'btc-usd',
            label: 'BTC / USD',
            value: 94210,
            unit: 'USD',
            precision: 0,
            delta: { value: 3.1, unit: 'percent', period: '24h' },
            layout: 'sparkline',
            history: [91000, 92400, 94210],
            status: 'good',
          },
        },
      },
    });
    assert.equal(metricResp.result.structuredContent.ok, true);
    const metricCmd = sent.find(m => m.type === 'command' && m.commandType === 'push_metric');
    assert.equal(metricCmd.payload.metric.version, 1);
    assert.equal(metricCmd.payload.metric.id, 'btc-usd');
    assert.equal(metricCmd.payload.metric.label, 'BTC / USD');
    assert.equal(metricCmd.payload.metric.value, 94210);
    assert.equal(metricCmd.payload.metric.layout, 'sparkline');
    assert.deepEqual(metricCmd.payload.metric.history, [91000, 92400, 94210]);

    // Unsupported metric version rejected strictly
    const badMetricResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: {
        name: 'badge_show_metric',
        arguments: { metric: { version: 2, id: 'x', label: 'X', value: 1 } },
      },
    });
    assert.equal(badMetricResp.result.isError, true);

    // badge_get_operation returns tracked operation record
    const opId = metricResp.result.structuredContent.operationId;
    assert.ok(typeof opId === 'string' && opId.startsWith('op_'));
    const opResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 32,
      method: 'tools/call',
      params: { name: 'badge_get_operation', arguments: { operationId: opId } },
    });
    assert.equal(opResp.result.structuredContent.operation.status, 'applied');

    // 4. badge_watch_metric uses canonical { symbol, intervalSec } and clamps >= 30s
    const watchResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'badge_watch_metric',
        arguments: { symbol: 'btc-usd', intervalSec: 5 },
      },
    });
    assert.equal(watchResp.result.structuredContent.intervalSec, 30);
    const watchCmd = sent.find(m => m.type === 'command' && m.commandType === 'watch_metric');
    assert.equal(watchCmd.payload.symbol, 'BTC-USD');
    assert.equal(watchCmd.payload.intervalSec, 30);

    // 5. badge_stop_metric
    const stopResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'badge_stop_metric', arguments: { symbol: 'BTC-USD' } },
    });
    assert.equal(stopResp.result.structuredContent.ok, true);
    assert.equal(stopResp.result.structuredContent.stopped, 'BTC-USD');

    // 6. Voice task lifecycle: unknown taskId MUST fail closed; real claimed task transitions cleanly!
    const unknownAck = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'badge_ack_voice_command', arguments: { taskId: 'vt_nonexistent', status: 'running' } },
    });
    assert.equal(unknownAck.result.isError, true);

    const waitPromise = server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'badge_wait_voice_command', arguments: { timeoutSec: 2 } },
    });
    await new Promise(r => setTimeout(r, 20));
    sockets[0].receive({
      type: 'device_event',
      eventType: 'voice_transcript',
      deliveryId: 'dlv_real_task_1',
      transcript: 'Deploy build',
    });
    const waitResp = await waitPromise;
    assert.equal(waitResp.result.structuredContent.received, true);
    const taskId = waitResp.result.structuredContent.command.id;

    const listResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'badge_list_voice_commands', arguments: {} },
    });
    assert.equal(listResp.result.structuredContent.tasks.length, 1);
    assert.equal(listResp.result.structuredContent.tasks[0].status, 'leased');

    const ackResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'badge_ack_voice_command', arguments: { taskId, status: 'running', summary: 'Working...' } },
    });
    assert.equal(ackResp.result.structuredContent.status, 'running');

    const replyResp = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'badge_reply_voice_command',
        arguments: { taskId, state: 'done', title: 'All Done', detail: 'PR #42 merged' },
      },
    });
    assert.equal(replyResp.result.structuredContent.status, 'completed');

    // Duplicate terminal reply fails closed!
    const dupReply = await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'badge_reply_voice_command', arguments: { taskId, state: 'done', title: 'Again' } },
    });
    assert.equal(dupReply.result.isError, true);

    // Regression: pending tasks cannot be acked before being claimed, and expired tasks are never delivered!
    const { DeviceRegistry } = await import('../dist/device-registry.js');
    const reg = DeviceRegistry.fromSingleClient(relay, { registerVoiceOnConnect: true });
    relay.setCapabilities(['aibot']);
    sockets[0].receive({
      type: 'device_event',
      eventType: 'voice_transcript',
      deliveryId: 'dlv_pending_guard',
      transcript: 'Pending task',
    });
    const pendingList = reg.listVoiceTasks();
    assert.equal(pendingList.length, 1);
    assert.equal(pendingList[0].status, 'pending');
    assert.throws(
      () => reg.ackVoiceTask({ taskId: pendingList[0].taskId, status: 'completed' }),
      /VOICE_TASK_NOT_CLAIMED/
    );
    // Force expiry and ensure waitForVoiceCommand skips the expired entry rather than resurrecting it
    const internalTask = reg.voiceTasks.get(pendingList[0].taskId);
    internalTask.expiresAt = Date.now() - 1000;
    const expiredClaim = await reg.waitForVoiceCommand({ timeoutSec: 0.15 });
    assert.equal(expiredClaim, null);
    assert.equal(internalTask.status, 'expired');
    reg.close();
  } finally {
    relay.close();
  }
});
