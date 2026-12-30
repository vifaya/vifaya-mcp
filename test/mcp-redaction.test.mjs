import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION } from '../dist/index.js';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('PACKAGE_VERSION matches package.json and stdio token mode hides raw deviceId/token', async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(PACKAGE_VERSION, pkg.version);

  const cliPath = join(repoRoot, 'dist', 'cli.js');
  const rawDeviceId = 'secret-device-id-999';
  const rawToken = 'vf_agt_secret_token_xyz';

  const child = spawn(process.execPath, [cliPath, 'mcp'], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      VIFAYA_API_BASE: 'http://127.0.0.1:1',
      VIFAYA_DEVICE_ID: rawDeviceId,
      VIFAYA_TOKEN: rawToken,
      VIFAYA_LABEL: 'TestMCP',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const send = obj => {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  };

  const waitForId = async id => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const hit = responses.find(r => r.id === id);
      if (hit) return hit;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for JSON-RPC response id=${id}`);
  };

  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const init = await waitForId(1);
    assert.equal(init.result.serverInfo.name, '@vifaya/mcp-server');
    assert.equal(init.result.serverInfo.version, PACKAGE_VERSION);

    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const list = await waitForId(2);
    assert.equal(list.result.tools.length, 18);

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'badge_list_devices', arguments: {} },
    });
    const devices = await waitForId(3);
    const serialized = JSON.stringify(devices);
    assert.equal(devices.result.structuredContent.defaultDevice, 'dev_1');
    assert.ok(!serialized.includes(rawDeviceId), 'must never leak raw deviceId');
    assert.ok(!serialized.includes(rawToken), 'must never leak raw token');
  } finally {
    child.stdin.end();
    await new Promise(resolveExit => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolveExit();
      }, 2000);
      child.once('close', () => {
        clearTimeout(t);
        resolveExit();
      });
    });
  }
});
