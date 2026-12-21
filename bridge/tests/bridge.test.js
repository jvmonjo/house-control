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
        rooms: [{ id: 'living', name: 'Living', x: 0, z: 0, w: 6, d: 5 }],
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
