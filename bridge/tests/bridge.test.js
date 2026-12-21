import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { createAuth } from '../src/auth.js';
import { createStorage } from '../src/storage.js';
import {
  buildHomeAssistantCalls,
  mapHomeAssistantDevice,
  mapHomeAssistantReading,
  normalizeHomeAssistantUrl,
} from '../src/services/homeassistant.js';
import { buildHueLightBody, mapHueLightDevice, mapHueLightState } from '../src/services/hue.js';
import {
  buildEntries,
  mapHomebridgeDevice,
  mapHomebridgeReading,
  normalizeHomebridgeUrl,
} from '../src/services/homebridge.js';
import { createServer } from '../src/index.js';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hc-bridge-test-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('auth: disabled when no password or token', () => {
  const auth = createAuth({ password: '', token: '' });
  assert.equal(auth.isEnabled(), false);
  assert.equal(auth.isAuthenticated({ headers: {}, url: '/' }), true);
});

test('auth: supports password cookie, bearer token, and query token', () => {
  const auth = createAuth({ password: 'secret-password', token: 'api-tok-123' });
  assert.equal(auth.isEnabled(), true);
  assert.equal(auth.verifyCredential('secret-password'), true);
  assert.equal(auth.verifyCredential('api-tok-123'), true);
  assert.equal(auth.verifyCredential('wrong'), false);

  assert.equal(auth.isAuthenticated({ headers: {}, url: '/' }), false);
  assert.equal(
    auth.isAuthenticated({ headers: { authorization: 'Bearer api-tok-123' }, url: '/' }),
    true,
  );
  assert.equal(
    auth.isAuthenticated({ headers: {}, url: '/ws?token=api-tok-123' }),
    true,
  );

  const cookieHeader = auth.createSessionCookie({ headers: {}, socket: {} });
  const cookiePair = cookieHeader.split(';')[0];
  assert.equal(auth.isAuthenticated({ headers: { cookie: cookiePair }, url: '/' }), true);
});

test('storage: saves custom plans and secrets with restricted mode', async () => {
  await withTempDir(async (dir) => {
    const storage = createStorage({ dataDir: dir });
    assert.equal(await storage.hasCustomPlan(), false);
    const demo = await storage.loadPlan('home');
    assert.equal(demo.id, 'home');
    assert.ok(Array.isArray(demo.config.rooms));

    const custom = { name: 'My Flat', rooms: [{ id: 'r1', name: 'Living', x: 0, z: 0, w: 5, d: 4 }] };
    await storage.saveCustomPlan(custom);
    assert.equal(await storage.hasCustomPlan(), true);
    assert.equal(await storage.getActivePlanId(), 'custom');
    const loaded = await storage.loadPlan();
    assert.equal(loaded.id, 'custom');
    assert.equal(loaded.config.name, 'My Flat');

    await storage.writeSecret('homeassistant', { url: 'http://ha.local:8123', token: 'tok' });
    const secret = await storage.readSecret('homeassistant');
    assert.deepEqual(secret, { url: 'http://ha.local:8123', token: 'tok' });
    const stat = await fs.stat(path.join(dir, 'secrets', 'homeassistant.json'));
    assert.equal(stat.mode & 0o777, 0o600);
    await storage.writeSecret('homeassistant', null);
    assert.equal(await storage.readSecret('homeassistant'), null);
  });
});

test('homeassistant: url normalization, device mapping, reading, and calls', () => {
  assert.equal(normalizeHomeAssistantUrl('homeassistant.local'), 'http://homeassistant.local:8123');
  assert.equal(normalizeHomeAssistantUrl('https://ha.example.com/'), 'https://ha.example.com');

  const lightDev = mapHomeAssistantDevice({
    entity_id: 'light.salon',
    state: 'on',
    attributes: { friendly_name: 'Salon', supported_color_modes: ['color_temp', 'rgb'] },
  });
  assert.equal(lightDev.kind, 'light');
  assert.deepEqual(lightDev.capabilities, ['brightness', 'temp', 'color']);
  assert.equal(lightDev.service, 'homeassistant');

  const speakerDev = mapHomeAssistantDevice({
    entity_id: 'media_player.speaker',
    state: 'idle',
    attributes: { device_class: 'speaker' },
  });
  assert.equal(speakerDev, null);

  const lightRead = mapHomeAssistantReading({
    entity_id: 'light.salon',
    state: 'on',
    attributes: { brightness: 128, color_mode: 'color_temp', color_temp_kelvin: 3200 },
  });
  assert.equal(lightRead.light.on, true);
  assert.ok(lightRead.light.brightness > 0.49 && lightRead.light.brightness < 0.51);
  assert.equal(lightRead.light.temp, 3200);
  assert.equal(lightRead.light.color, null);

  const lightCalls = buildHomeAssistantCalls('light.salon', { on: true, brightness: 0.5, color: '#ff0000' });
  assert.equal(lightCalls.length, 1);
  assert.equal(lightCalls[0].domain, 'light');
  assert.equal(lightCalls[0].service, 'turn_on');
  assert.equal(lightCalls[0].data.brightness_pct, 50);
  assert.deepEqual(lightCalls[0].data.rgb_color, [255, 0, 0]);

  const acCalls = buildHomeAssistantCalls(
    'climate.bedroom',
    { on: true, mode: 'cool', target: 22, fan: 'low' },
    {},
    { modes: { cool: 'cool' }, fans: { low: 'quiet' } },
  );
  assert.equal(acCalls.length, 3);
  assert.equal(acCalls[0].service, 'set_hvac_mode');
  assert.equal(acCalls[1].data.temperature, 22);
  assert.equal(acCalls[2].data.fan_mode, 'quiet');
});

test('hue: device mapping, reading, and write body', () => {
  const dev = mapHueLightDevice({
    id: 'hue-1',
    metadata: { name: 'Desk Lamp', archetype: 'table_shade' },
    dimming: { brightness: 70 },
    color_temperature: { mirek: 333, mirek_valid: true },
    color: { xy: { x: 0.3, y: 0.3 } },
  });
  assert.equal(dev.kind, 'light');
  assert.deepEqual(dev.capabilities, ['brightness', 'temp', 'color']);

  const read = mapHueLightState({
    on: { on: true },
    dimming: { brightness: 50 },
    color_temperature: { mirek: 250, mirek_valid: true },
  });
  assert.equal(read.on, true);
  assert.equal(read.brightness, 0.5);
  assert.equal(read.temp, 4000);
  assert.equal(read.color, null);

  const body = buildHueLightBody({ on: true, brightness: 0.8, temp: 3000 });
  assert.deepEqual(body.on, { on: true });
  assert.deepEqual(body.dimming, { brightness: 80 });
  assert.equal(body.color_temperature.mirek, 333);
});

test('homebridge: url normalization, HAP mapping, and reading', () => {
  assert.equal(normalizeHomebridgeUrl('homebridge.local'), 'http://homebridge.local:8581');
  const rawList = [
    {
      uniqueId: 'hb-light-1',
      uuid: '00000043-0000-1000-8000-0026BB765291',
      serviceName: 'Floor Lamp',
      humanType: 'Lightbulb',
      accessoryInformation: { Manufacturer: 'Acme' },
      serviceCharacteristics: [
        { uuid: '00000025-0000-1000-8000-0026BB765291', type: 'On', value: true },
        { uuid: '00000008-0000-1000-8000-0026BB765291', type: 'Brightness', value: 65, minValue: 0, maxValue: 100 },
      ],
    },
  ];
  const dev = mapHomebridgeDevice(rawList[0]);
  assert.equal(dev.id, 'hb-light-1');
  assert.equal(dev.kind, 'light');
  assert.deepEqual(dev.capabilities, ['brightness']);

  const entries = buildEntries(rawList);
  const reading = mapHomebridgeReading(entries.get('hb-light-1'));
  assert.equal(reading.light.on, true);
  assert.equal(reading.light.brightness, 0.65);
});

test('server: auth gate, boot injection, WS RPC, multi-client adopt, and SSRF protection', async () => {
  await withTempDir(async (dir) => {
    const staticDir = path.join(dir, 'static');
    await fs.mkdir(path.join(staticDir, 'plans'), { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><head></head><body>OK</body></html>');
    await fs.writeFile(
      path.join(staticDir, 'plans', 'home.json'),
      JSON.stringify({
        name: 'Test Home',
        rooms: [{ id: 'r1', name: 'Room', x: 0, z: 0, w: 4, d: 4 }],
        lights: [{ id: 'l1', name: 'Lamp', room: 'r1', type: 'ceiling', pos: [2, 2], link: { service: 'homeassistant', id: 'light.lamp' } }],
        cameras: [{ id: 'c1', name: 'IP Cam', room: 'r1', pos: [0, 0], stream: { url: 'http://127.0.0.1:9999/stream.m3u8' } }],
      }),
    );

    const mockCommands = [];
    const mockHA = {
      id: 'homeassistant',
      title: 'Home Assistant',
      controlsDevices: true,
      init: async () => {},
      isConnected: () => true,
      info: () => ({ connected: true, url: 'http://ha.test:8123', name: 'Mock HA', version: '2026.1' }),
      watch: () => {},
      devices: async () => [{ id: 'light.lamp', name: 'Lamp', kind: 'light', service: 'homeassistant' }],
      read: async () => ({ 'light.lamp': { online: true, light: { on: true, brightness: 0.9 } } }),
      send: async (kind, id, patch) => { mockCommands.push({ kind, id, patch }); },
      dispose: () => {},
    };

    const srv = await createServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(dir, 'data'),
      staticDir,
      password: 'pw',
      pollIntervalMs: 0,
      services: { homeassistant: mockHA },
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;

      // Health is public
      const health = await fetch(`${base}/api/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.services.homeassistant.connected, true);

      // Unauthenticated index asks for auth
      const unauthHtml = await fetch(`${base}/`).then((r) => r.text());
      assert.ok(unauthHtml.includes('"authRequired":true'));
      assert.ok(!unauthHtml.includes('Test Home'));

      // Wrong password rejected
      const badLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'nope' }),
      });
      assert.equal(badLogin.status, 401);

      // Valid login sets cookie
      const goodLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'pw' }),
      });
      assert.equal(goodLogin.status, 200);
      const cookie = goodLogin.headers.get('set-cookie').split(';')[0];

      // Authenticated index injects plan config
      const authHtml = await fetch(`${base}/`, { headers: { Cookie: cookie } }).then((r) => r.text());
      assert.ok(authHtml.includes('"authRequired":false'));
      assert.ok(authHtml.includes('Test Home'));

      // SSRF protection on HLS proxy
      const ssrf = await fetch(`${base}/api/camera/hls/c1?url=${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`, {
        headers: { Cookie: cookie },
      });
      assert.equal(ssrf.status, 403);

      // WebSocket auth enforcement
      await assert.rejects(
        () => new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
          ws.on('open', resolve);
          ws.on('error', reject);
        }),
      );

      // Connect two authenticated WebSocket clients
      const openWs = () => new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Cookie: cookie } });
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });
      const ws1 = await openWs();
      const ws2 = await openWs();

      const recv = (ws, pred) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS timeout')), 3000);
        const onMsg = (raw) => {
          const msg = JSON.parse(String(raw));
          if (pred(msg)) {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolve(msg);
          }
        };
        ws.on('message', onMsg);
      });

      // Ready triggers initial applyRemote
      const initialRemote = recv(ws1, (m) => m.event === 'applyRemote');
      ws1.send(JSON.stringify({ type: 'ready' }));
      const remoteMsg = await initialRemote;
      assert.equal(remoteMsg.data.lights.l1.on, true);
      assert.equal(remoteMsg.data.lights.l1.brightness, 0.9);

      // RPC command forwards to HA mock
      const cmdReply = recv(ws1, (m) => m.reply === 42);
      ws1.send(JSON.stringify({ type: 'command', callId: 42, id: 'l1', kind: 'light', patch: { on: false } }));
      const reply = await cmdReply;
      assert.equal(reply.result.ok, true);
      assert.deepEqual(mockCommands[0], { kind: 'light', id: 'light.lamp', patch: { on: false } });

      // State broadcast reaches second client as adopt
      const adoptPromise = recv(ws2, (m) => m.event === 'adopt');
      ws1.send(JSON.stringify({ type: 'state', lights: { l1: { on: false } } }));
      const adopt = await adoptPromise;
      assert.equal(adopt.data.lights.l1.on, false);

      // Save custom plan broadcasts planChanged
      const planPromise = recv(ws2, (m) => m.event === 'planChanged');
      const saveReply = recv(ws1, (m) => m.reply === 43);
      ws1.send(JSON.stringify({
        type: 'savePlan',
        callId: 43,
        config: { name: 'Saved Flat', rooms: [{ id: 'r1', name: 'Room', x: 0, z: 0, w: 3, d: 3 }] },
      }));
      assert.equal((await saveReply).result.ok, true);
      assert.equal((await planPromise).data.plan, 'custom');

      ws1.close();
      ws2.close();
    } finally {
      await srv.close();
    }
  });
});

test('camera proxy: streams upstream direct camera content', async () => {
  await withTempDir(async (dir) => {
    const camServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    });
    await new Promise((r) => camServer.listen(0, '127.0.0.1', r));
    const camPort = camServer.address().port;

    const staticDir = path.join(dir, 'static');
    await fs.mkdir(path.join(staticDir, 'plans'), { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), '<html><head></head></html>');
    await fs.writeFile(
      path.join(staticDir, 'plans', 'home.json'),
      JSON.stringify({
        name: 'Cam Home',
        rooms: [{ id: 'r1', name: 'Room', x: 0, z: 0, w: 4, d: 4 }],
        cameras: [{ id: 'c1', name: 'Cam', room: 'r1', pos: [0, 0], stream: { url: `http://127.0.0.1:${camPort}/snap.jpg` } }],
      }),
    );

    const srv = await createServer({ port: 0, host: '127.0.0.1', dataDir: path.join(dir, 'data'), staticDir, pollIntervalMs: 0 });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/camera/proxy/c1`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/jpeg');
      const buf = Buffer.from(await res.arrayBuffer());
      assert.deepEqual(buf, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    } finally {
      await srv.close();
      await new Promise((r) => camServer.close(r));
    }
  });
});
