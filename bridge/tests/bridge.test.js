import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import {
  decryptJson,
  decryptWithPassphrase,
  encryptJson,
  encryptWithPassphrase,
  hashPassword,
  resolveMasterKey,
  verifyPassword,
} from '../src/crypto.js';
import { createStorage } from '../src/storage.js';
import { createAuth, permissionsFor } from '../src/auth.js';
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
import {
  VACUUM_FANS,
  VACUUM_MOPS,
  clientId as roborockClientId,
  crc32,
  dataFromHex,
  decodeFrame,
  encodeFrame,
  encodeTimestamp,
  endpoint as roborockEndpoint,
  errorText as roborockErrorText,
  fanValue as roborockFanValue,
  frameKey,
  hawk as roborockHawk,
  hawkNonce,
  hex,
  isPercentFan,
  mapFan as roborockMapFan,
  mapMop as roborockMapMop,
  mapRoborockFeatures,
  mapRoborockReading,
  mopValue as roborockMopValue,
  mqttCredentials,
  newDeviceIdentifier,
  panelStatus as roborockPanelStatus,
  randomAlphanumeric,
  requestPayload,
} from '../src/services/roborock-protocol.js';
import { MQTTPacket } from '../src/services/roborock-mqtt.js';
import {
  buildRoborockCommand,
  checkRoborockResult,
  createRoborockService,
  encodeFormPairs,
  mapRoborockRooms,
  parseRoborockHome,
  parseUserData,
  roborockApiFailure,
  roborockRpcFailure,
} from '../src/services/roborock.js';
import { createServer } from '../src/index.js';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hc-bridge-test-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('crypto: AES-256-GCM encrypt/decrypt, AAD check, tamper detection, and scrypt', async () => {
  const key = crypto.randomBytes(32);
  const wrongKey = crypto.randomBytes(32);
  const secret = { url: 'http://ha.local:8123', token: 'super-secret-token' };

  const env = encryptJson(key, secret, 'secret:homeassistant');
  assert.equal(env.alg, 'aes-256-gcm');
  assert.ok(!JSON.stringify(env).includes('super-secret-token'));
  assert.deepEqual(decryptJson(key, env, 'secret:homeassistant'), secret);

  assert.throws(() => decryptJson(key, env, 'secret:other'));
  assert.throws(() => decryptJson(wrongKey, env, 'secret:homeassistant'));

  const tampered = { ...env, ct: Buffer.from(env.ct, 'base64').map((b, i) => (i === 0 ? b ^ 1 : b)).toString('base64') };
  assert.throws(() => decryptJson(key, tampered, 'secret:homeassistant'));

  const hashed = await hashPassword('CorrectHorseBatteryStaple!');
  assert.ok(hashed.startsWith('scrypt$'));
  assert.equal(await verifyPassword('CorrectHorseBatteryStaple!', hashed), true);
  assert.equal(await verifyPassword('wrong-password', hashed), false);
});

test('storage: encrypts secrets at rest and auto-migrates legacy plaintext .json files', async () => {
  await withTempDir(async (dir) => {
    const resolved = await resolveMasterKey({ dataDir: dir });
    assert.equal(resolved.source, 'generated');
    const keyStat = await fs.stat(path.join(dir, '.master.key'));
    assert.equal(keyStat.mode & 0o777, 0o600);

    const storage = createStorage({ dataDir: dir });
    await storage.ensureDirs();
    assert.equal(storage.keySource(), 'generated');

    // Legacy plaintext migration
    const legacyPath = path.join(dir, 'secrets', 'homeassistant.json');
    await fs.writeFile(legacyPath, JSON.stringify({ url: 'http://ha.local:8123', token: 'legacy-tok' }));

    const migrated = await storage.readSecret('homeassistant');
    assert.deepEqual(migrated, { url: 'http://ha.local:8123', token: 'legacy-tok' });

    // Plaintext file must be deleted and replaced with encrypted .enc
    await assert.rejects(() => fs.access(legacyPath));
    const encRaw = await fs.readFile(path.join(dir, 'secrets', 'homeassistant.enc'), 'utf8');
    assert.ok(!encRaw.includes('legacy-tok'));
    assert.ok(encRaw.includes('aes-256-gcm'));
    const encStat = await fs.stat(path.join(dir, 'secrets', 'homeassistant.enc'));
    assert.equal(encStat.mode & 0o777, 0o600);

    // Deleting secret removes .enc
    await storage.writeSecret('homeassistant', null);
    assert.equal(await storage.readSecret('homeassistant'), null);

    // Encrypted auth store round-trip
    await storage.writeAuthStore('users', [{ id: 'u1', username: 'alice' }]);
    const rawUsers = await fs.readFile(path.join(dir, 'auth', 'users.enc'), 'utf8');
    assert.ok(!rawUsers.includes('alice'));
    assert.deepEqual(await storage.readAuthStore('users'), [{ id: 'u1', username: 'alice' }]);
  });
});

test('auth: roles, last-admin protection, and headless env bootstrap', async () => {
  await withTempDir(async (dir) => {
    const storage = createStorage({ dataDir: dir, masterKey: 'a'.repeat(64) });
    await storage.ensureDirs();
    const auth = createAuth({ storage, adminUser: 'boss', adminPassword: 'boss-password-123' });
    await auth.init();

    assert.equal(auth.isSetupRequired(), false);
    const list = auth.listUsers();
    assert.equal(list.length, 1);
    assert.equal(list[0].username, 'boss');
    assert.equal(list[0].role, 'admin');

    // Cannot delete, disable, or demote the last admin
    await assert.rejects(() => auth.deleteUser(list[0].id));
    await assert.rejects(() => auth.updateUser(list[0].id, { disabled: true }));
    await assert.rejects(() => auth.updateUser(list[0].id, { role: 'member' }));

    // Permissions matrix
    assert.equal(permissionsFor('admin').usersManage, true);
    assert.equal(permissionsFor('member').devicesControl, true);
    assert.equal(permissionsFor('member').planWrite, false);
    assert.equal(permissionsFor('guest', false).devicesControl, false);
    assert.equal(permissionsFor('guest', false).camerasView, false);
    assert.equal(permissionsFor('guest', true).camerasView, true);

    auth.dispose();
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
  assert.equal(speakerDev.kind, 'speaker');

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
  assert.equal(dev.online, true);
  assert.deepEqual(dev.capabilities, ['brightness']);

  const entries = buildEntries(rawList);
  const reading = mapHomebridgeReading(entries.get('hb-light-1'));
  assert.equal(reading.light.on, true);
  assert.equal(reading.light.brightness, 0.65);
});

test('server: setup wizard, RBAC, session revocation (WS 4001), API tokens, rate limit, and SSRF protection', async () => {
  await withTempDir(async (dir) => {
    const camServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    });
    await new Promise((r) => camServer.listen(0, '127.0.0.1', r));
    const camPort = camServer.address().port;

    const staticDir = path.join(dir, 'static');
    await fs.mkdir(path.join(staticDir, 'plans'), { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><head></head><body>OK</body></html>');
    await fs.writeFile(
      path.join(staticDir, 'plans', 'home.json'),
      JSON.stringify({
        name: 'Test Home',
        rooms: [{ id: 'r1', name: 'Room', x: 0, z: 0, w: 4, d: 4 }],
        lights: [{ id: 'l1', name: 'Lamp', room: 'r1', type: 'ceiling', pos: [2, 2], link: { service: 'homeassistant', id: 'light.lamp' } }],
        cameras: [{ id: 'c1', name: 'IP Cam', room: 'r1', pos: [0, 0], stream: { url: `http://127.0.0.1:${camPort}/snap.jpg` } }],
      }),
    );

    const mockCommands = [];
    const mockHA = {
      id: 'homeassistant',
      title: 'Home Assistant',
      controlsDevices: true,
      init: async () => {},
      isConnected: () => true,
      info: () => ({ connected: true, url: 'http://ha.secret:8123', name: 'Mock HA', version: '2026.1' }),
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
      masterKey: crypto.randomBytes(32).toString('hex'),
      pollIntervalMs: 0,
      services: { homeassistant: mockHA },
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;

      // 1. Fresh instance requires setup, /api/health hides internal HA URL
      const health = await fetch(`${base}/api/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.setupRequired, true);
      assert.equal(health.services.homeassistant.connected, true);
      assert.equal(health.services.homeassistant.url, undefined);

      const setupHtml = await fetch(`${base}/`).then((r) => r.text());
      assert.ok(setupHtml.includes('"setupRequired":true'));
      assert.ok(!setupHtml.includes('Test Home'));

      // 2. First admin setup succeeds; second call fails 409
      const setupRes = await fetch(`${base}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', displayName: 'Josep', password: 'admin-password-123' }),
      });
      assert.equal(setupRes.status, 201);
      const adminCookie = setupRes.headers.get('set-cookie').split(';')[0];

      const secondSetup = await fetch(`${base}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'attacker', password: 'attacker-password' }),
      });
      assert.equal(secondSetup.status, 409);

      // 3. Create member and guest users
      const memberRes = await fetch(`${base}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ username: 'maria', password: 'maria-password-123', role: 'member' }),
      });
      assert.equal(memberRes.status, 201);

      const guestRes = await fetch(`${base}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ username: 'guest1', password: 'guest-password-123', role: 'guest', allowCameras: false }),
      });
      assert.equal(guestRes.status, 201);
      const guestId = (await guestRes.json()).user.id;

      // Login member & guest
      const login = async (username, password) => {
        const res = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        });
        assert.equal(res.status, 200);
        return res.headers.get('set-cookie').split(';')[0];
      };
      const memberCookie = await login('maria', 'maria-password-123');
      const guestCookie = await login('guest1', 'guest-password-123');

      // 4. Member sees sanitized services info (no HA URL), can access cameras, cannot access admin/editor
      const memberHtml = await fetch(`${base}/`, { headers: { Cookie: memberCookie } }).then((r) => r.text());
      assert.ok(memberHtml.includes('Test Home'));
      assert.ok(!memberHtml.includes('ha.secret'));

      const memberAdmin = await fetch(`${base}/api/admin/users`, { headers: { Cookie: memberCookie } });
      assert.equal(memberAdmin.status, 403);

      const memberEditor = await fetch(`${base}/?mode=editor`, { headers: { Cookie: memberCookie }, redirect: 'manual' });
      assert.equal(memberEditor.status, 302);

      const memberCam = await fetch(`${base}/api/camera/proxy/c1`, { headers: { Cookie: memberCookie } });
      assert.equal(memberCam.status, 200);

      // 5. Guest without allowCameras gets 403 on camera proxy; after enabling allowCameras gets 200
      const guestCamDenied = await fetch(`${base}/api/camera/proxy/c1`, { headers: { Cookie: guestCookie } });
      assert.equal(guestCamDenied.status, 403);

      await fetch(`${base}/api/admin/users/${guestId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ allowCameras: true }),
      });
      const guestCamOk = await fetch(`${base}/api/camera/proxy/c1`, { headers: { Cookie: guestCookie } });
      assert.equal(guestCamOk.status, 200);

      // 6. SSRF protection on HLS proxy
      const ssrf = await fetch(`${base}/api/camera/hls/c1?url=${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`, {
        headers: { Cookie: adminCookie },
      });
      assert.equal(ssrf.status, 403);

      // 7. Scoped API token (guest token owned by admin cannot control devices)
      const tokRes = await fetch(`${base}/api/account/tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name: 'ReadOnlyToken', role: 'guest' }),
      });
      assert.equal(tokRes.status, 201);
      const { token: rawToken, info: tokInfo } = await tokRes.json();
      assert.ok(rawToken.startsWith('hc_'));

      // 8. WebSocket RBAC enforcement + revocation close code 4001
      const openWs = (opts) => new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, opts);
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });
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

      const wsAdmin = await openWs({ headers: { Cookie: adminCookie } });
      const wsMember = await openWs({ headers: { Cookie: memberCookie } });
      const wsToken = await openWs({ headers: { Authorization: `Bearer ${rawToken}` } });

      // Guest token rejected for command
      const guestCmd = recv(wsToken, (m) => m.reply === 1);
      wsToken.send(JSON.stringify({ type: 'command', callId: 1, id: 'l1', kind: 'light', patch: { on: false } }));
      assert.ok((await guestCmd).result.error.includes('Forbidden'));

      // Member can command, cannot savePlan or list services
      const memberCmd = recv(wsMember, (m) => m.reply === 2);
      wsMember.send(JSON.stringify({ type: 'command', callId: 2, id: 'l1', kind: 'light', patch: { on: false } }));
      assert.equal((await memberCmd).result.ok, true);
      assert.deepEqual(mockCommands[0], { kind: 'light', id: 'light.lamp', patch: { on: false } });

      const memberSave = recv(wsMember, (m) => m.reply === 3);
      wsMember.send(JSON.stringify({ type: 'savePlan', callId: 3, config: { name: 'X', rooms: [{ id: 'r1', x: 0, z: 0, w: 3, d: 3 }] } }));
      assert.ok((await memberSave).result.error.includes('Forbidden'));

      const memberSvc = recv(wsMember, (m) => m.reply === 4);
      wsMember.send(JSON.stringify({ type: 'services.info', callId: 4 }));
      assert.ok((await memberSvc).result.error.includes('Forbidden'));

      // Admin sees full HA info & can save plan
      const adminSvc = recv(wsAdmin, (m) => m.reply === 5);
      wsAdmin.send(JSON.stringify({ type: 'services.info', callId: 5 }));
      assert.equal((await adminSvc).result.homeassistant.url, 'http://ha.secret:8123');

      // Revoking token immediately closes its live WebSocket with code 4001
      const closedPromise = new Promise((resolve) => wsToken.once('close', (code) => resolve(code)));
      const revokeRes = await fetch(`${base}/api/account/tokens/${tokInfo.id}`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      });
      assert.equal(revokeRes.status, 200);
      assert.equal(await closedPromise, 4001);

      // 9. Login rate limiting triggers 429 after 10 failures
      for (let i = 0; i < 10; i++) {
        const fail = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: 'wrong' }),
        });
        assert.equal(fail.status, 401);
      }
      const rateLimited = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'wrong' }),
      });
      assert.equal(rateLimited.status, 429);

      wsAdmin.close();
      wsMember.close();
    } finally {
      await srv.close();
      await new Promise((r) => camServer.close(r));
    }
  });
});

test('backup & plan API: passphrase round-trip, GET/PUT /api/plan RBAC, and cross-key restore', async () => {
  const backupObj = await encryptWithPassphrase('portable-backup-pass', { hello: 'world' });
  assert.equal(backupObj.kind, 'house-control-backup');
  assert.ok(!JSON.stringify(backupObj).includes('world'));
  assert.deepEqual(await decryptWithPassphrase('portable-backup-pass', backupObj), { hello: 'world' });
  await assert.rejects(() => decryptWithPassphrase('wrong-pass', backupObj));

  await withTempDir(async (dir) => {
    const staticDir = path.join(dir, 'static');
    await fs.mkdir(path.join(staticDir, 'plans'), { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), '<html><head></head></html>');
    await fs.writeFile(
      path.join(staticDir, 'plans', 'home.json'),
      JSON.stringify({ name: 'Demo', rooms: [{ id: 'r1', name: 'Room', x: 0, z: 0, w: 4, d: 4 }] }),
    );

    const srvA = await createServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(dir, 'hostA'),
      staticDir,
      masterKey: '1'.repeat(64),
      adminUser: 'admin',
      adminPassword: 'admin-password-A',
      pollIntervalMs: 0,
    });
    const srvB = await createServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(dir, 'hostB'),
      staticDir,
      masterKey: '2'.repeat(64),
      adminUser: 'admin',
      adminPassword: 'admin-password-B',
      pollIntervalMs: 0,
    });

    try {
      const baseA = `http://127.0.0.1:${srvA.port}`;
      const baseB = `http://127.0.0.1:${srvB.port}`;
      const login = async (base, username, password) => {
        const res = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        });
        assert.equal(res.status, 200);
        return res.headers.get('set-cookie').split(';')[0];
      };

      const cookieA = await login(baseA, 'admin', 'admin-password-A');
      const cookieB = await login(baseB, 'admin', 'admin-password-B');

      // Seed HA secret on hostA (encrypted with key 111...)
      await srvA.storage.writeSecret('homeassistant', { url: 'http://ha.local:8123', token: 'ha-token-123', name: 'Home' });

      // Create member on hostA and verify PUT /api/plan is forbidden (403)
      await fetch(`${baseA}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ username: 'member1', password: 'member-password-1', role: 'member' }),
      });
      const memberCookieA = await login(baseA, 'member1', 'member-password-1');

      const newPlan = {
        name: 'Migrated Flat',
        rooms: [{ id: 'living', name: 'Living', rect: [0, 0, 6, 5] }],
        lights: [{ id: 'l1', name: 'Lamp', room: 'living', type: 'ceiling', pos: [3, 2], link: { service: 'homeassistant', id: 'light.living' } }],
      };

      const memberPut = await fetch(`${baseA}/api/plan`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: memberCookieA },
        body: JSON.stringify(newPlan),
      });
      assert.equal(memberPut.status, 403);

      const adminPut = await fetch(`${baseA}/api/plan`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify(newPlan),
      });
      assert.equal(adminPut.status, 200);

      const getPlan = await fetch(`${baseA}/api/plan?download=1`, { headers: { Cookie: memberCookieA } });
      assert.equal(getPlan.status, 200);
      assert.ok(getPlan.headers.get('content-disposition')?.includes('migrated-flat.json'));
      assert.equal((await getPlan.json()).name, 'Migrated Flat');

      // Non-admin cannot export encrypted backup
      const memberExport = await fetch(`${baseA}/api/admin/backup/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: memberCookieA },
        body: JSON.stringify({ passphrase: 'backup-passphrase-1' }),
      });
      assert.equal(memberExport.status, 403);

      // Admin exports encrypted backup from hostA
      const exportRes = await fetch(`${baseA}/api/admin/backup/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          passphrase: 'backup-passphrase-1',
          includePlan: true,
          includeSecrets: true,
          includeUsers: true,
        }),
      });
      assert.equal(exportRes.status, 200);
      const { filename, backup } = await exportRes.json();
      assert.ok(filename.endsWith('.hcbackup.json'));
      assert.ok(!JSON.stringify(backup).includes('ha-token-123'));

      // Wrong passphrase rejected on hostB
      const badRestore = await fetch(`${baseB}/api/admin/backup/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieB },
        body: JSON.stringify({ passphrase: 'wrong-passphrase', backup }),
      });
      assert.equal(badRestore.status, 400);

      // Restore plan + secrets + users onto hostB (different masterKey!)
      const okRestore = await fetch(`${baseB}/api/admin/backup/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieB },
        body: JSON.stringify({
          passphrase: 'backup-passphrase-1',
          backup,
          restorePlan: true,
          restoreSecrets: true,
          restoreUsers: true,
        }),
      });
      assert.equal(okRestore.status, 200);
      const restoreBody = await okRestore.json();
      assert.equal(restoreBody.restored.plan, true);
      assert.equal(restoreBody.restored.users, true);
      assert.ok(restoreBody.restored.secrets.includes('homeassistant'));

      // Secret on hostB is re-encrypted under hostB's key and decrypts cleanly
      const restoredSecret = await srvB.storage.readSecret('homeassistant');
      assert.equal(restoredSecret.token, 'ha-token-123');
      const rawEncB = await fs.readFile(path.join(dir, 'hostB', 'secrets', 'homeassistant.enc'), 'utf8');
      assert.ok(!rawEncB.includes('ha-token-123'));

      // Restored users work on hostB with hostA's password; old hostB session is invalidated
      const oldSessionCheck = await fetch(`${baseB}/api/account/me`, { headers: { Cookie: cookieB } });
      assert.equal(oldSessionCheck.status, 401);

      const newCookieB = await login(baseB, 'admin', 'admin-password-A');
      const planB = await fetch(`${baseB}/api/plan`, { headers: { Cookie: newCookieB } }).then((r) => r.json());
      assert.equal(planB.name, 'Migrated Flat');
      assert.equal(planB.lights[0].link.id, 'light.living');
    } finally {
      await srvA.close();
      await srvB.close();
    }
  });
});

test('roborock protocol: exact known frame vector, CRC-32, Hawk, MQTT credentials, and form encoding', () => {
  const vectorPlaintext = '{"dps":{"101":"{\\"id\\":12345,\\"method\\":\\"get_status\\",\\"params\\":[]}"},"t":1700000000}';
  const vectorFrame = '312e30000186a1000030396553f10000650060cd75d0cc7be588661f01a212fcb60d6beb2cc7abec7dfb460f123abaa8f7c1749e39307b23d48dab10d077bd85816d986dc21cfda2fbf778441e893e19a2e78204c155cd49b2f2e43160389a86c8500ed340a39fd8e8af87a6ece520e97c666327991e3f';

  assert.equal(encodeTimestamp(1_700_000_000), '1030556f');
  assert.equal(hex(frameKey('0123456789abcdef', 1_700_000_000)), '636322e9ad7f7117a110699a5f24b854');

  const frame = {
    seq: 100_001,
    random: 12345,
    timestamp: 1_700_000_000,
    proto: 101,
    payload: Buffer.from(vectorPlaintext, 'utf8'),
  };
  assert.equal(hex(encodeFrame(frame, '0123456789abcdef')), vectorFrame);
  assert.deepEqual(decodeFrame(dataFromHex(vectorFrame), '0123456789abcdef'), frame);

  // Round-trip with security block and corruption/short/wrong-key checks
  const payload = requestPayload({
    id: 20000,
    method: 'app_segment_clean',
    params: [{ segments: [16, 17] }],
    timestamp: 1_712_345_678,
    security: { endpoint: 'QVQ26O4H', nonce: '00ff' },
  });
  const encoded = encodeFrame({ seq: 999_999, random: 99999, timestamp: 1_712_345_678, proto: 102, payload }, 'localKeyOfRobot1');
  const decoded = decodeFrame(encoded, 'localKeyOfRobot1');
  assert.equal(decoded.proto, 102);
  assert.deepEqual(decoded.payload, payload);

  const outer = JSON.parse(payload.toString('utf8'));
  assert.equal(outer.t, 1_712_345_678);
  const inner = JSON.parse(outer.dps['101']);
  assert.equal(inner.id, 20000);
  assert.equal(inner.method, 'app_segment_clean');
  assert.deepEqual(inner.params[0].segments, [16, 17]);
  assert.deepEqual(inner.security, { endpoint: 'QVQ26O4H', nonce: '00ff' });

  const corrupted = Buffer.from(encoded);
  corrupted[25] ^= 0x01;
  assert.throws(() => decodeFrame(corrupted, 'localKeyOfRobot1'));
  assert.throws(() => decodeFrame(encoded.subarray(0, 10), 'localKeyOfRobot1'));
  let wrongKeyPayload = null;
  try { wrongKeyPayload = decodeFrame(encoded, 'anotherRobotsKey').payload; } catch { /* expected */ }
  assert.notDeepEqual(wrongKeyPayload, payload);

  // CRC-32
  assert.equal(crc32(Buffer.from('123456789', 'utf8')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);

  // MQTT credentials & endpoint
  assert.deepEqual(mqttCredentials({ u: 'uid123', s: 'sec456', k: 'key789' }), {
    username: '418bf470',
    password: 'c20c862fba52bfd8',
  });
  assert.equal(roborockEndpoint('key789'), 'QVQ26O4H');

  // Hawk header
  assert.equal(
    roborockHawk({ id: 'uid123', session: 'sec456', key: 'hkey', path: '/v3/user/homes/123', timestamp: 1_700_000_000, nonce: 'AbCdEfGh' }),
    'Hawk id="uid123",s="sec456",ts="1700000000",nonce="AbCdEfGh",mac="xMaQeTqfnJ0VH43zRKj4qKBFOi3xIIiUUD+3de4MAgE="',
  );
  assert.ok(
    roborockHawk({ id: 'uid123', session: 'sec456', key: 'hkey', path: '/v3/user/homes/123', params: { b: '2', a: '1' }, timestamp: 1_700_000_000, nonce: 'AbCdEfGh' })
      .endsWith('mac="mMqbPD7SLjmSWBAwNlzqkK4nPy5cU7KKFI+/Knxgazs="'),
  );
  assert.equal(hawkNonce().length, 8);

  // Client ID, device identifier, random sign key, form encoding
  assert.equal(roborockClientId('owner@example.com', 'device-abc'), 'k3OA3E3nB0ubrC/jUbn2hg==');
  const identifier = newDeviceIdentifier();
  assert.equal(identifier.length, 22);
  assert.ok(!/[+/=]/.test(identifier));
  const ks = randomAlphanumeric(16);
  assert.equal(ks.length, 16);
  assert.ok(/^[A-Za-z0-9]+$/.test(ks));
  assert.equal(encodeFormPairs([['email', 'a+b@x.io'], ['platform', '']]), 'email=a%2Bb%40x.io&platform=');
});

test('roborock MQTT 5 packets: varint, encode, and stream parse', () => {
  const varintCases = [
    [0, [0x00]],
    [127, [0x7f]],
    [128, [0x80, 0x01]],
    [321, [0xc1, 0x02]],
    [16383, [0xff, 0x7f]],
    [16384, [0x80, 0x80, 0x01]],
    [2_097_152, [0x80, 0x80, 0x80, 0x01]],
  ];
  for (const [val, expected] of varintCases) {
    assert.deepEqual([...MQTTPacket.varint(val)], expected, `varint(${val})`);
  }

  assert.deepEqual(
    [...MQTTPacket.connect({ clientId: 'c', username: 'u', password: 'p', keepAlive: 45 })],
    [0x10, 20, 0, 4, 0x4d, 0x51, 0x54, 0x54, 5, 0xc2, 0, 45, 0, 0, 1, 0x63, 0, 1, 0x75, 0, 1, 0x70],
  );
  assert.deepEqual(
    [...MQTTPacket.subscribe({ packetId: 1, topic: 'a/b' })],
    [0x82, 9, 0, 1, 0, 0, 3, 0x61, 0x2f, 0x62, 0],
  );
  assert.deepEqual(
    [...MQTTPacket.publish({ topic: 't', payload: Buffer.from([0xaa, 0xbb]) })],
    [0x30, 6, 0, 1, 0x74, 0, 0xaa, 0xbb],
  );

  const big = MQTTPacket.publish({ topic: 't', payload: Buffer.alloc(200) });
  assert.deepEqual([...big.subarray(0, 3)], [0x30, 0xcc, 0x01]);
  assert.equal(big.length, 3 + 204);

  let buf = Buffer.from([
    0x20, 0x03, 0x00, 0x87, 0x00, // CONNACK 135
    0x90, 0x04, 0x00, 0x01, 0x00, 0x00, // SUBACK id 1, QoS 0
    0x30, 0x08, 0x00, 0x03, 0x61, 0x2f, 0x62, 0x00, 0x68, 0x69, // PUBLISH a/b "hi"
    0x32, 0x0a, 0x00, 0x01, 0x74, 0x00, 0x07, 0x02, 0x01, 0x01, 0x6f, 0x6b, // QoS 1 with property
    0xd0, 0x00, // PINGRESP
    0x30, 0x10, 0x00, // partial trailing PUBLISH
  ]);

  let res = MQTTPacket.parse(buf); buf = res.rest;
  assert.deepEqual(res.packet, { type: 'connack', reason: 135 });
  res = MQTTPacket.parse(buf); buf = res.rest;
  assert.deepEqual(res.packet, { type: 'suback', packetId: 1, reasons: [0] });
  res = MQTTPacket.parse(buf); buf = res.rest;
  assert.deepEqual(res.packet, { type: 'publish', topic: 'a/b', payload: Buffer.from('hi'), qos: 0, packetId: null });
  res = MQTTPacket.parse(buf); buf = res.rest;
  assert.deepEqual(res.packet, { type: 'publish', topic: 't', payload: Buffer.from('ok'), qos: 1, packetId: 7 });
  res = MQTTPacket.parse(buf); buf = res.rest;
  assert.deepEqual(res.packet, { type: 'pingResponse' });
  res = MQTTPacket.parse(buf); buf = res.rest;
  assert.equal(res.packet, null);
  assert.equal(buf.length, 3);
});

test('roborock status, commands, service lifecycle, WS RPC RBAC, and backup round-trip', async () => {
  // Status mapping
  const cleaning = mapRoborockReading({
    state: 5, battery: 87, fan_power: 102, water_box_mode: 201,
    clean_area: 25_500_000, clean_time: 1830, error_code: 0, in_cleaning: 1,
  });
  assert.equal(cleaning.online, true);
  assert.deepEqual(cleaning.state, { battery: 87, status: 'cleaning', fan: 'balanced', mop: 'low', area: 25.5, time: 31 });
  assert.equal(mapRoborockReading({ state: 8, battery: 64 }).state.status, 'charging');
  assert.equal(mapRoborockReading({ state: 8, battery: 100 }).state.status, 'docked');
  assert.equal(mapRoborockReading({ state: 100, battery: 100 }).state.status, 'docked');
  assert.equal(mapRoborockReading({ state: 15, battery: 40 }).state.status, 'returning');
  assert.equal(mapRoborockReading({ state: 10, battery: 40 }).state.status, 'paused');
  assert.equal(mapRoborockReading({ state: 3, battery: 40 }).state.status, 'idle');
  assert.equal(mapRoborockReading({ state: 6302, battery: 40 }).state.status, 'cleaning');
  assert.equal(mapRoborockReading({ state: 29, battery: 40 }).state.status, 'cleaning');
  assert.equal(mapRoborockReading({ state: 103, battery: 40 }).state.status, 'idle');
  const stuck = mapRoborockReading({ state: 12, battery: 40, error_code: 5 });
  assert.equal(stuck.state.status, 'error');
  assert.equal(stuck.state.error, 'Main brush jammed');
  assert.equal(roborockErrorText(41), 'Clean water tank empty');
  assert.equal(roborockErrorText(77), 'Error 77');
  assert.equal(mapRoborockReading({ state: 101, battery: 40 }).online, false);
  for (const s of [5, 8, 10, 12, 15, 3]) {
    assert.ok(['docked', 'charging', 'cleaning', 'returning', 'paused', 'idle', 'error'].includes(roborockPanelStatus(s, 50)));
  }

  // Fan & mop codes
  assert.equal(roborockMapFan(101), 'quiet');
  assert.equal(roborockMapFan(104), 'max');
  assert.equal(roborockMapFan(108), 'max');
  assert.equal(roborockMapFan(105), null);
  assert.deepEqual([38, 60, 75, 77, 90, 100].map(roborockMapFan), ['quiet', 'balanced', 'turbo', 'turbo', 'max', 'max']);
  assert.equal(isPercentFan(60), true);
  assert.equal(isPercentFan(102), false);
  assert.equal(roborockFanValue('balanced', true), 60);
  assert.equal(roborockFanValue('turbo', false), 103);
  assert.equal(roborockMapMop(207), 'medium');
  assert.equal(roborockMopValue('high'), 203);
  assert.deepEqual(mapRoborockFeatures({ water_box_mode: 200 }, []).mops, VACUUM_MOPS);
  assert.deepEqual(mapRoborockFeatures({ state: 8 }, []).mops, []);
  assert.deepEqual(mapRoborockFeatures({}, []).fans, VACUUM_FANS);

  // Commands & error formatting
  assert.equal(buildRoborockCommand('clean')[0], 'app_start');
  assert.equal(buildRoborockCommand('clean', [], { state: 10, in_cleaning: 3 })[0], 'resume_segment_clean');
  assert.equal(buildRoborockCommand('clean', [], { state: 10, in_cleaning: 2 })[0], 'resume_zoned_clean');
  assert.equal(buildRoborockCommand('clean', [], { state: 15, in_cleaning: 1 })[0], 'app_start');
  assert.equal(buildRoborockCommand('pause')[0], 'app_pause');
  assert.equal(buildRoborockCommand('stop')[0], 'app_stop');
  assert.equal(buildRoborockCommand('dock')[0], 'app_charge');
  assert.equal(buildRoborockCommand('locate')[0], 'find_me');
  assert.deepEqual(buildRoborockCommand('clean', [16, 18]), ['app_segment_clean', [{ segments: [16, 18] }]]);
  assert.throws(() => buildRoborockCommand('mow'));
  assert.doesNotThrow(() => checkRoborockResult(['ok'], 'fan'));
  assert.doesNotThrow(() => checkRoborockResult('ok', 'fan'));
  assert.throws(() => checkRoborockResult('unknown_method', 'fan'));
  assert.equal(roborockRpcFailure({ code: -10007, message: 'invalid status' }).message, 'The vacuum cannot do that right now.');
  assert.ok(roborockApiFailure({ code: 2018 }).message.includes('code is not right'));
  assert.ok(roborockApiFailure({ code: 3009 }).message.includes('agreement'));
  assert.ok(roborockApiFailure({ code: 9002 }).message.includes('too many codes'));
  assert.equal(roborockApiFailure({ code: 1234, message: 'nope' }).message, 'Roborock answered 1234 (nope).');

  // Home data & rooms parsing
  const home = parseRoborockHome({
    products: [
      { id: 'p1', name: 'Roborock Qrevo', model: 'roborock.vacuum.a75', category: 'robot.vacuum.cleaner' },
      { id: 'p2', name: 'Roborock Dyad', model: 'roborock.wetdryvac.a56', category: 'roborock.wetdryvac' },
      { id: 'p3', name: 'Roborock Saros', model: 'roborock.vacuum.b01', category: 'robot.vacuum.cleaner' },
    ],
    devices: [
      { duid: 'd1', name: 'Downstairs', localKey: '0123456789abcdef', productId: 'p1', pv: '1.0', online: true },
      { duid: 'd2', name: 'Dyad', localKey: 'k2', productId: 'p2', pv: 'A01', online: true },
    ],
    receivedDevices: [
      { duid: 'd3', name: 'Upstairs', localKey: 'k3', productId: 'p3', pv: 'B01', online: false },
    ],
    rooms: [
      { id: 1_234_567, name: 'Kitchen' },
      { id: 1_234_568, name: 'Hall' },
    ],
  });
  assert.equal(Object.keys(home.robots).length, 3);
  assert.equal(home.robots.d1.supported, true);
  assert.equal(home.robots.d2.isVacuum, false);
  assert.equal(home.robots.d3.isVacuum, true);
  assert.equal(home.robots.d3.supported, false);
  assert.equal(home.rooms['1234567'], 'Kitchen');
  assert.deepEqual(mapRoborockRooms([[16, '1234567'], [17, '1234568', 14], [18, '999']], home.rooms), [
    { id: '16', name: 'Kitchen' },
    { id: '17', name: 'Hall' },
    { id: '18', name: 'Room 18' },
  ]);

  const loginData = {
    uid: 4242,
    token: 'rr-token',
    rruid: 'rr123',
    region: 'eu',
    countrycode: '49',
    country: 'DE',
    nickname: 'Owner',
    rriot: {
      u: 'uid123',
      s: 'sec456',
      h: 'hkey',
      k: 'key789',
      r: { r: 'EU', a: 'https://api-eu.roborock.com', m: 'ssl://mqtt-eu-3.roborock.com:8883', l: 'https://wood-eu.roborock.com' },
    },
  };
  assert.equal(parseUserData(loginData).uid, 4242);
  assert.equal(parseUserData({ token: 'x' }), null);

  // Mocked end-to-end service lifecycle + encrypted storage + MQTT RPC + WS RBAC + backup
  await withTempDir(async (dir) => {
    const storage = createStorage({ dataDir: dir, masterKey: '2'.repeat(64) });
    await storage.ensureDirs();

    const sentRpcs = [];
    let pushedChanges = 0;
    let fakeMqtt = null;
    const robotKey = '0123456789abcdef';

    const fakeFetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/getUrlByEmail')) {
        return Response.json({ code: 200, msg: 'success', data: { url: 'https://euiot.roborock.com', country: 'ES', countrycode: '34' } });
      }
      if (u.includes('/api/v4/email/code/send')) {
        return Response.json({ code: 200, msg: 'success' });
      }
      if (u.includes('/api/v3/key/sign')) {
        return Response.json({ code: 200, msg: 'success', data: { k: 'signed-k' } });
      }
      if (u.includes('/api/v3/app/agreement/latest')) {
        return Response.json({ code: 200, msg: 'success', data: { majorVersion: 14, minorVersion: 1 } });
      }
      if (u.includes('/api/v4/auth/email/login/code')) {
        return Response.json({ code: 200, msg: 'success', data: loginData });
      }
      if (u.includes('/api/v1/getHomeDetail')) {
        return Response.json({ code: 200, msg: 'success', data: { rrHomeId: 999 } });
      }
      if (u.includes('/v3/user/homes/999')) {
        return Response.json({
          success: true,
          result: {
            products: [{ id: 'p1', name: 'Roborock Qrevo', model: 'roborock.vacuum.a75', category: 'robot.vacuum.cleaner' }],
            devices: [{ duid: 'd1', name: 'Qrevo', localKey: robotKey, productId: 'p1', pv: '1.0', online: true }],
            rooms: [{ id: 100, name: 'Salon' }],
          },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const makeFakeMqtt = () => {
      const client = {
        isOpen: false,
        onMessage: null,
        onClose: null,
        subscribed: [],
        async connect() { this.isOpen = true; },
        async subscribe(topic) { this.subscribed.push(topic); },
        async publish(topic, data) {
          const frame = decodeFrame(data, robotKey);
          const outer = JSON.parse(frame.payload.toString('utf8'));
          const inner = JSON.parse(outer.dps['101']);
          sentRpcs.push(inner);
          const duid = topic.split('/').at(-1);
          const replyTopic = `rr/m/o/uid123/418bf470/${duid}`;
          let result = ['ok'];
          if (inner.method === 'get_status') {
            result = [{ state: 8, battery: 92, fan_power: 102, water_box_mode: 201, clean_area: 12_000_000, clean_time: 600 }];
          } else if (inner.method === 'get_room_mapping') {
            result = [[16, '100']];
          }
          const replyPayload = Buffer.from(JSON.stringify({
            dps: { 102: JSON.stringify({ id: inner.id, result }) },
          }), 'utf8');
          const replyFrame = encodeFrame({ seq: 1, random: 1, timestamp: 1_700_000_000, proto: 102, payload: replyPayload }, robotKey);
          queueMicrotask(() => this.onMessage?.(replyTopic, replyFrame));
        },
        close() { this.isOpen = false; },
      };
      fakeMqtt = client;
      return client;
    };

    const rr = createRoborockService({
      storage,
      onChange: () => { pushedChanges++; },
      fetchFn: fakeFetch,
      createMqtt: makeFakeMqtt,
    });

    try {
      await rr.init();
      assert.equal(rr.isConnected(), false);

      await rr.requestCode({ email: 'owner@example.com' });
      const info = await rr.connect({ email: 'owner@example.com', code: '123456' });
      assert.equal(info.connected, true);
      assert.equal(info.email, 'owner@example.com');
      assert.equal(info.region, 'EU');

      // Persisted encrypted at rest
      const encRaw = await fs.readFile(path.join(dir, 'secrets', 'roborock.enc'), 'utf8');
      assert.ok(!encRaw.includes('rr-token'));
      const savedSecret = await storage.readSecret('roborock');
      const keptDeviceId = savedSecret.deviceIdentifier;
      assert.equal(savedSecret.user.token, 'rr-token');

      const devs = await rr.devices();
      assert.equal(devs.length, 1);
      assert.equal(devs[0].id, 'd1');
      assert.equal(devs[0].kind, 'vacuum');
      assert.equal(devs[0].online, true);

      rr.watch(['d1']);
      const readings = await rr.read(new Set(['d1']));
      assert.equal(readings.d1.online, true);
      assert.equal(readings.d1.vacuum.status, 'charging');
      assert.equal(readings.d1.vacuum.battery, 92);
      assert.deepEqual(readings.d1.vacuumFeatures.rooms, [{ id: '16', name: 'Salon' }]);

      await rr.send('vacuum', 'd1', { fan: 'turbo', mop: 'high', action: 'clean', rooms: ['16'] });
      assert.ok(sentRpcs.some((r) => r.method === 'set_custom_mode' && r.params[0] === 103));
      assert.ok(sentRpcs.some((r) => r.method === 'set_water_box_custom_mode' && r.params[0] === 203));
      assert.ok(sentRpcs.some((r) => r.method === 'app_segment_clean' && r.params[0].segments[0] === 16));

      // Pushed DP update triggers debounced onChange
      const pushFrame = encodeFrame({
        seq: 2, random: 2, timestamp: 1_700_000_001, proto: 102,
        payload: Buffer.from(JSON.stringify({ dps: { 121: 5, 122: 88 } }), 'utf8'),
      }, robotKey);
      fakeMqtt.onMessage('rr/m/o/uid123/418bf470/d1', pushFrame);
      await new Promise((r) => setTimeout(r, 500));
      assert.ok(pushedChanges >= 1);

      // Verify encrypted backup exports & restores roborock secret
      const backup = await storage.exportBackupData({ includePlan: false, includeSecrets: true, includeUsers: false });
      assert.equal(backup.secrets.roborock.user.token, 'rr-token');

      // Disconnect clears session while preserving deviceIdentifier
      await rr.disconnect();
      assert.equal(rr.isConnected(), false);
      const afterDisconnect = await storage.readSecret('roborock');
      assert.equal(afterDisconnect.deviceIdentifier, keptDeviceId);
      assert.equal(afterDisconnect.user, undefined);

      // Restore backup brings roborock session back
      const restored = await storage.restoreBackupData(backup, { restorePlan: false, restoreSecrets: true, restoreUsers: false });
      assert.ok(restored.secrets.includes('roborock'));
      assert.equal((await storage.readSecret('roborock')).user.token, 'rr-token');

      // Server WS RPC RBAC check
      const srv = await createServer({
        port: 0,
        dataDir: path.join(dir, 'srv'),
        masterKey: '3'.repeat(64),
        adminUser: 'admin',
        adminPassword: 'admin-password-1',
        pollIntervalMs: 0,
        services: { roborock: rr },
      });
      try {
        const base = `http://127.0.0.1:${srv.port}`;
        const loginRes = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: 'admin-password-1' }),
        });
        const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];

        const health = await fetch(`${base}/api/health`).then((r) => r.json());
        assert.ok(Object.prototype.hasOwnProperty.call(health.services, 'roborock'));

        await fetch(`${base}/api/admin/users`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ username: 'guest1', password: 'guest-password-1', role: 'guest' }),
        });
        const guestLogin = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'guest1', password: 'guest-password-1' }),
        });
        const guestCookie = guestLogin.headers.get('set-cookie').split(';')[0];

        const callWs = (cookie, msg) => new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Cookie: cookie } });
          ws.on('open', () => ws.send(JSON.stringify({ callId: 1, ...msg })));
          ws.on('message', (d) => {
            const parsed = JSON.parse(String(d));
            if (parsed.reply === 1) { ws.close(); resolve(parsed.result); }
          });
          ws.on('error', reject);
        });

        const guestDeny = await callWs(guestCookie, { type: 'roborock.requestCode', email: 'owner@example.com' });
        assert.ok(guestDeny.error?.includes('Forbidden'));
        const adminCode = await callWs(adminCookie, { type: 'roborock.requestCode', email: 'owner@example.com' });
        assert.equal(adminCode.ok, true);
        const adminConnect = await callWs(adminCookie, { type: 'roborock.connect', email: 'owner@example.com', code: '123456' });
        assert.equal(adminConnect.roborock.connected, true);
      } finally {
        await srv.close();
      }
    } finally {
      rr.dispose();
    }
  });
});
