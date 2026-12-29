import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VifayaMcpServer, VifayaRelayClient } from '../dist/index.js';

for (const name of ['badge_ask_choice', 'badge_ask_confirm']) {
  test(name + ': cancellation clears just the active prompt without waiting for timeout', async () => {
    const relay = new VifayaRelayClient({
      apiBase: 'https://example.invalid', deviceId: 'fixture', token: 'fixture',
      webSocketFactory: () => { throw new Error('No network'); },
    });
    const sent = [];
    relay.sendCommand = async (type, payload) => {
      assert.equal(type, 'aibot_state');
      sent.push(payload);
      return {};
    };
    const server = new VifayaMcpServer(relay);
    const call = server.handleJsonRpcMessage({
      jsonrpc: '2.0', id: 42, method: 'tools/call',
      params: {name, arguments: {title: 'Review?', options: ['A', 'B'], timeoutSec: 2}},
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, 1);
    await server.handleJsonRpcMessage({
      jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 42},
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, 2);
    assert.equal(sent[1].cancelInteraction, true);
    assert.equal(sent[1].reqId, sent[0].reqId);
    assert.equal(await call, null);
    relay.close();
  });
}
