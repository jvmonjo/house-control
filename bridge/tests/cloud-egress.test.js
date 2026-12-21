import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowedDestination, publicIPv4 } from '../src/egress/policy.js';
import { createEgressServer } from '../src/egress/server.js';
import { createEgressClient } from '../src/egress/client.js';

test('cloud egress is opt-in by named provider, certificate hostname and port', () => {
  assert.equal(allowedDestination('roborock', 'euiot.roborock.com', 443), true);
  assert.equal(allowedDestination('roborock', 'api-eu.roborock.com', 443), true);
  assert.equal(allowedDestination('roborock', 'mqtt-eu-3.roborock.com', 8883), true);
  assert.equal(allowedDestination('roborock', 'mqtt-eu-3.roborock.com', 443), false);
  assert.equal(allowedDestination('homeassistant', 'euiot.roborock.com', 443), false);
  assert.equal(allowedDestination('roborock', 'example.org', 443), false);
  assert.equal(allowedDestination('roborock', 'euiot.roborock.com', 80), false);
  assert.equal(allowedDestination('aqara', 'open-ger.aqara.com', 443), true);
  assert.equal(allowedDestination('aqara', 'open-usa.aqara.com', 443), true);
  assert.equal(allowedDestination('aqara', 'open-ger.aqara.com', 80), false);
  assert.equal(allowedDestination('aqara', 'euiot.roborock.com', 443), false);
  assert.equal(allowedDestination('roborock', 'open-ger.aqara.com', 443), false);
});

test('outbound address policy accepts public IPv4 only', () => {
  assert.equal(publicIPv4('8.8.8.8'), true);
  for (const address of ['192.0.2.1', '172.16.1.2', '100.64.1.1', '10.0.0.1', '127.0.0.1',
    '169.254.3.4', '192.168.1.1', '224.1.2.3', '255.255.255.255', '::1', '2001:4860::1']) {
    assert.equal(publicIPv4(address), false, address);
  }
});

test('Unix-only gateway refuses a mixed special-use DNS answer before any dial', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'house-egress-'));
  const socketPath = join(temp, 'cloud.sock');
  let dialled = 0;
  let lookedUp = 0;
  const gateway = createEgressServer({
    resolve4: async () => { lookedUp++; return ['8.8.8.8', '192.0.2.1']; },
    dial: () => { dialled++; throw new Error('should not dial'); },
  });
  gateway.listen(socketPath);
  await once(gateway, 'listening');
  t.after(async () => { await new Promise((resolve) => gateway.close(resolve)); await rm(temp, { recursive: true }); });

  function status(authority, service) {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, path: authority, method: 'CONNECT',
        headers: { 'X-House-Integration': service }, agent: false });
      req.once('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
      req.once('error', reject);
      req.end();
    });
  }
  assert.equal(typeof gateway.address(), 'string');
  assert.equal(await status('example.org:443', 'roborock'), 403);
  assert.equal(await status('euiot.roborock.com:443', 'other'), 403);
  assert.equal(lookedUp, 0);
  assert.equal(await status('euiot.roborock.com:443', 'roborock'), 502);
  assert.equal(lookedUp, 1);
  assert.equal(dialled, 0);
});

test('configured cloud client fails closed instead of bypassing an absent gateway', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'house-no-egress-'));
  const client = createEgressClient(join(temp, 'absent.sock'), 'roborock');
  t.after(async () => { await client.close(); await rm(temp, { recursive: true }); });
  await assert.rejects(client.fetch('https://example.org/'), /not allowed/);
  await assert.rejects(client.fetch('https://euiot.roborock.com/'), (error) => error.cause?.code === 'ENOENT');
  await assert.rejects(client.connectTls('mqtt-eu-3.roborock.com', 8883), { code: 'ENOENT' });
});
