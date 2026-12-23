import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import WebSocket from 'ws';
import { createServer } from '../src/index.js';
import { createStorage } from '../src/storage.js';
import {
  AQARA_REGIONS,
  aqaraAuthorizeUrl,
  aqaraBaseUrl,
  buildAqaraWriteResources,
  createAqaraService,
  mapAqaraDevice,
  mapAqaraReading,
  signAqaraHeaders,
} from '../src/services/aqara.js';
import {
  createGo2rtcService,
  formatHomekitPin,
  normalizeGo2rtcUrl,
  parseGo2rtcHomekitConfig,
  prettifyStreamName,
  removeHomekitEntryFromYaml,
} from '../src/services/go2rtc.js';
import { createRtspManager, isRtspUrl } from '../src/services/rtsp.js';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hc-aqara-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function makeFakeProc() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killedWith = [];
  proc.kill = (sig = 'SIGTERM') => {
    proc.killedWith.push(sig);
    proc.signalCode = sig;
    queueMicrotask(() => {
      proc.stdout.end();
      proc.stderr.end();
      proc.emit('close', null);
    });
    return true;
  };
  return proc;
}

function wsCall(ws, msg) {
  return new Promise((resolve) => {
    const onMsg = (raw) => {
      const data = JSON.parse(String(raw));
      if (data.reply === msg.callId) {
        ws.off('message', onMsg);
        resolve(data.result);
      }
    };
    ws.on('message', onMsg);
    ws.send(JSON.stringify(msg));
  });
}

async function loginCookie(base, username, password) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie') || '';
  return setCookie.split(';')[0];
}

function openWs(base, cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`, {
      headers: { Cookie: cookie },
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

test('aqara signing, regions, and authorize URL', () => {
  assert.equal(aqaraBaseUrl('eu'), `https://${AQARA_REGIONS.eu.host}`);
  assert.equal(aqaraBaseUrl('us'), 'https://open-usa.aqara.com');
  assert.equal(aqaraBaseUrl('unknown'), 'https://open-ger.aqara.com');

  const noToken = signAqaraHeaders({
    appId: 'App123',
    keyId: 'Key456',
    appKey: 'SecretKey',
    nonce: 'N1',
    time: 1700000000000,
  });
  const expectedNoToken = crypto
    .createHash('md5')
    .update('appid=app123&keyid=key456&nonce=n1&time=1700000000000secretkey')
    .digest('hex');
  assert.equal(noToken.Sign, expectedNoToken);
  assert.equal(noToken.Accesstoken, undefined);

  const withToken = signAqaraHeaders({
    appId: 'App123',
    keyId: 'Key456',
    appKey: 'SecretKey',
    accessToken: 'TokABC',
    nonce: 'N2',
    time: 1700000000001,
  });
  const expectedWithToken = crypto
    .createHash('md5')
    .update('accesstoken=tokabc&appid=app123&keyid=key456&nonce=n2&time=1700000000001secretkey')
    .digest('hex');
  assert.equal(withToken.Sign, expectedWithToken);
  assert.equal(withToken.Accesstoken, 'TokABC');

  const url = aqaraAuthorizeUrl({
    region: 'eu',
    appId: 'my-app',
    redirectUri: 'http://localhost:8765/callback',
    state: 'xyz',
  });
  assert.equal(
    url,
    'https://open-ger.aqara.com/v3.0/open/authorize?client_id=my-app&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A8765%2Fcallback&state=xyz',
  );
});

test('aqara device, reading, and write resource mapping', () => {
  const rgbLight = mapAqaraDevice({ did: 'lumi.1', model: 'lumi.light.rgbacn032', deviceName: 'Strip', state: 1 }, 'Living');
  assert.deepEqual(rgbLight.capabilities, ['brightness', 'temp', 'color']);
  assert.equal(rgbLight.room, 'Living');
  assert.equal(rgbLight.online, true);

  const cwLight = mapAqaraDevice({ did: 'lumi.2', model: 'lumi.light.aqcn02', deviceName: 'Bulb', state: 1 });
  assert.deepEqual(cwLight.capabilities, ['brightness', 'temp']);

  const plug = mapAqaraDevice({ did: 'lumi.3', model: 'lumi.plug.maeu01', deviceName: 'Plug', state: 0 });
  assert.equal(plug.kind, 'light');
  assert.deepEqual(plug.capabilities, []);
  assert.equal(plug.online, false);

  const ac = mapAqaraDevice({ did: 'lumi.4', model: 'lumi.airrtc.agl001', deviceName: 'Thermostat', state: 1 });
  assert.equal(ac.kind, 'ac');

  const sensor = mapAqaraDevice({ did: 'lumi.5', model: 'lumi.weather.v1', deviceName: 'Weather', state: 1 });
  assert.equal(sensor.kind, 'sensor');

  const cam = mapAqaraDevice({ did: 'lumi.6', model: 'lumi.camera.gwpgl01', deviceName: 'G3 Cam', state: 1 });
  assert.equal(cam.kind, 'camera');

  assert.equal(mapAqaraDevice({ did: 'lumi.7', model: 'lumi.sensor_magnet.v2', deviceName: 'Door', state: 1 }).kind, 'contact');

  const lightReading = mapAqaraReading({ ...rgbLight, state: 1 }, {
    '4.1.85': '1',
    '14.1.85': '50',
    '14.2.85': '250', // mireds -> 4000K
    '14.7.85': String(0xff8040),
  });
  assert.equal(lightReading.light.on, true);
  assert.equal(lightReading.light.brightness, 0.5);
  assert.equal(lightReading.light.temp, 4000);
  assert.equal(lightReading.light.color, '#ff8040');

  const acReading = mapAqaraReading({ ...ac, state: 1 }, {
    '4.1.85': '1',
    '14.1.85': '1',
    '14.2.85': '2200',
    '14.3.85': '3',
    '0.1.85': '2450',
  });
  assert.equal(acReading.ac.on, true);
  assert.equal(acReading.ac.mode, 'cool');
  assert.equal(acReading.ac.target, 22);
  assert.equal(acReading.ac.fan, 'auto');
  assert.equal(acReading.ac.roomTemp, 24.5);

  const sensorReading = mapAqaraReading({ ...sensor, state: 1 }, { '0.1.85': '2130' });
  assert.equal(sensorReading.temperature, 21.3);

  const camReading = mapAqaraReading({ ...cam, state: 1 }, {
    '14.1.85': '1', // sleep mode on -> privacy -> on: false
    '4.9.85': '1',
    '4.10.85': '0',
    '14.10.85': '2',
    '4.12.85': '1',
  });
  assert.equal(camReading.camera.on, false);
  assert.equal(camReading.camera.led, true);
  assert.equal(camReading.camera.flip, false);
  assert.equal(camReading.camera.night, 'auto');
  assert.equal(camReading.camera.motion, true);
  assert.equal(camReading.cameraFeatures.privacy, true);
  assert.equal(camReading.cameraFeatures.ptz, true);
  assert.equal(camReading.cameraFeatures.snapshot, false);

  const lightWrites = buildAqaraWriteResources('light', 'lumi.1#2', {
    on: true,
    brightness: 0.75,
    temp: 4000,
    color: '#112233',
  });
  assert.deepEqual(lightWrites, [
    { resourceId: '4.2.85', value: '1' },
    { resourceId: '14.1.85', value: '75' },
    { resourceId: '14.2.85', value: '250' },
    { resourceId: '14.7.85', value: String(0x112233) },
  ]);

  const camWrites = buildAqaraWriteResources('camera', 'lumi.6', { on: true, night: 'on', ptz: 'left' }, {}, { sleepRes: '14.1.85' });
  assert.deepEqual(camWrites, [
    { resourceId: '14.1.85', value: '0' },
    { resourceId: '14.10.85', value: '1' },
    { resourceId: '14.12.85', value: '0' },
  ]);
});

test('aqara service auth modes, token refresh, encrypted storage, and backup round-trip', async () => {
  await withTempDir(async (dir) => {
    const storage = createStorage({ dataDir: dir });
    await storage.ensureDirs();

    let tokenVersion = 1;
    const calls = [];
    const fakeFetch = async (url, init = {}) => {
      calls.push({ url, headers: init.headers, body: init.body });
      if (url.endsWith('/v3.0/open/access_token')) {
        return new Response(JSON.stringify({
          code: 0,
          result: {
            access_token: 'oauth-access-1',
            refresh_token: 'oauth-refresh-1',
            openId: 'oid-oauth',
            expires_in: 3600,
          },
        }), { status: 200 });
      }
      const req = JSON.parse(String(init.body || '{}'));
      if (req.intent === 'config.auth.getAuthCode') {
        return new Response(JSON.stringify({ code: 0, result: {} }), { status: 200 });
      }
      if (req.intent === 'config.auth.getToken') {
        return new Response(JSON.stringify({
          code: 0,
          result: {
            accessToken: 'acc-v1',
            refreshToken: 'ref-v1',
            openId: 'oid-1',
            expiresIn: 3600,
          },
        }), { status: 200 });
      }
      if (req.intent === 'config.auth.refreshToken') {
        tokenVersion = 2;
        return new Response(JSON.stringify({
          code: 0,
          result: {
            accessToken: 'acc-v2',
            refreshToken: 'ref-v2',
            openId: 'oid-1',
            expiresIn: 3600,
          },
        }), { status: 200 });
      }
      if (req.intent === 'query.position.info') {
        return new Response(JSON.stringify({
          code: 0,
          result: { data: [{ positionId: 'pos.1', positionName: 'Lounge' }], totalCount: 1 },
        }), { status: 200 });
      }
      if (req.intent === 'query.device.info') {
        if (init.headers.Accesstoken === 'acc-v1' && tokenVersion === 1) {
          return new Response(JSON.stringify({ code: 108, message: 'token expired' }), { status: 200 });
        }
        return new Response(JSON.stringify({
          code: 0,
          result: {
            data: [
              { did: 'lumi.cam1', model: 'lumi.camera.gwpgl01', deviceName: 'G3', state: 1, positionId: 'pos.1' },
              { did: 'lumi.light1', model: 'lumi.light.rgbacn032', deviceName: 'Lamp', state: 1, positionId: 'pos.1' },
            ],
            totalCount: 2,
          },
        }), { status: 200 });
      }
      if (req.intent === 'query.resource.value') {
        return new Response(JSON.stringify({
          code: 0,
          result: [
            { subjectId: 'lumi.cam1', resourceId: '14.1.85', value: '0' },
            { subjectId: 'lumi.cam1', resourceId: '4.9.85', value: '1' },
            { subjectId: 'lumi.light1', resourceId: '4.1.85', value: '1' },
          ],
        }), { status: 200 });
      }
      if (req.intent === 'write.resource.device') {
        return new Response(JSON.stringify({ code: 0, result: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 999, message: 'unexpected' }), { status: 500 });
    };

    const aq = createAqaraService({ storage, fetchImpl: fakeFetch });
    await aq.init();
    assert.equal(aq.isConnected(), false);

    // 1. Code auth flow
    await aq.requestCode({ region: 'eu', appId: 'app1', keyId: 'key1', appKey: 'sec1', account: 'me@example.com' });
    const info1 = await aq.connect({
      region: 'eu', appId: 'app1', keyId: 'key1', appKey: 'sec1', account: 'me@example.com', authCode: '123456',
    });
    assert.equal(info1.connected, true);
    assert.equal(info1.appKey, undefined);
    assert.equal(info1.accessToken, undefined);

    // Secret is encrypted on disk
    const rawEnc = await fs.readFile(path.join(dir, 'secrets', 'aqara.enc'), 'utf8');
    assert.equal(rawEnc.includes('sec1'), false);
    assert.equal(rawEnc.includes('acc-v1'), false);

    // 2. Calling devices() triggers automatic refresh on error code 108
    const devs = await aq.devices();
    assert.equal(devs.length, 2);
    assert.equal(devs[0].room, 'Lounge');
    assert.equal(tokenVersion, 2);

    const read = await aq.read(['lumi.cam1', 'lumi.light1']);
    assert.equal(read['lumi.cam1'].camera.on, true);
    assert.equal(read['lumi.cam1'].camera.led, true);
    assert.equal(read['lumi.light1'].light.on, true);

    await aq.send('camera', 'lumi.cam1', { on: false });
    const lastWrite = JSON.parse(calls.at(-1).body);
    assert.equal(lastWrite.intent, 'write.resource.device');
    assert.deepEqual(lastWrite.data.data, [{ resourceId: '14.1.85', value: '1' }]);

    // 3. OAuth2 auth flow
    await aq.connect({
      region: 'eu', appId: 'app1', keyId: 'key1', appKey: 'sec1', mode: 'oauth', code: 'authz-code', redirectUri: 'http://localhost:8765/callback',
    });
    assert.equal(aq.info().openId, 'oid-oauth');

    // 4. Direct token auth flow
    await aq.connect({
      region: 'eu', appId: 'app1', keyId: 'key1', appKey: 'sec1', mode: 'token', accessToken: 'direct-tok',
    });
    assert.equal(aq.isConnected(), true);

    // Backup round-trip includes aqara
    const exported = await storage.exportBackupData({ includePlan: false, includeUsers: false, includeSecrets: true });
    assert.equal(exported.secrets.aqara.accessToken, 'direct-tok');

    await aq.disconnect();
    assert.equal(aq.isConnected(), false);

    await storage.restoreBackupData(exported, { restorePlan: false, restoreUsers: false, restoreSecrets: true });
    await aq.init();
    assert.equal(aq.isConnected(), true);
  });
});

test('rtsp manager: MJPEG stream, disconnect kill, snapshot caching, ENOENT, and dispose', async () => {
  assert.equal(isRtspUrl('rtsp://user:pass@192.168.1.20:8554/stream'), true);
  assert.equal(isRtspUrl('rtsps://cam.local/live'), true);
  assert.equal(isRtspUrl('http://cam.local/live.m3u8'), false);

  const procs = [];
  let mode = 'stream';
  const spawnImpl = () => {
    const p = makeFakeProc();
    procs.push(p);
    if (mode === 'enoent') {
      queueMicrotask(() => {
        const err = new Error('spawn ffmpeg ENOENT');
        err.code = 'ENOENT';
        p.emit('error', err);
      });
    } else if (mode === 'snapshot') {
      queueMicrotask(() => {
        p.stdout.write(Buffer.from('JPEGDATA'));
        p.stdout.end();
        p.exitCode = 0;
        p.emit('close', 0);
      });
    } else if (mode === 'stream') {
      queueMicrotask(() => {
        p.stdout.write(Buffer.from('--frame\r\nContent-Type: image/jpeg\r\n\r\nABC'));
      });
    }
    return p;
  };

  const mgr = createRtspManager({ spawnImpl, snapshotCacheMs: 5000 });

  // Snapshot + cache hit
  mode = 'snapshot';
  const snap1 = await mgr.snapshot('rtsp://192.168.1.10/live');
  const snap2 = await mgr.snapshot('rtsp://192.168.1.10/live');
  assert.equal(snap1.toString(), 'JPEGDATA');
  assert.equal(snap2.toString(), 'JPEGDATA');
  assert.equal(procs.length, 1);

  // Stream piping + disconnect kills ffmpeg
  mode = 'stream';
  const fakeRes = new PassThrough();
  let statusWritten = 0;
  let headersWritten = null;
  fakeRes.headersSent = false;
  fakeRes.writeHead = (s, h) => {
    statusWritten = s;
    headersWritten = h;
    fakeRes.headersSent = true;
  };
  const chunks = [];
  fakeRes.on('data', (c) => chunks.push(c));

  const streamPromise = mgr.streamMjpeg('rtsp://192.168.1.10/live', fakeRes);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(statusWritten, 200);
  assert.match(headersWritten['Content-Type'], /multipart\/x-mixed-replace/);
  assert.match(Buffer.concat(chunks).toString(), /--frame/);
  assert.equal(mgr.activeCount(), 1);

  fakeRes.emit('close');
  await streamPromise;
  assert.deepEqual(procs.at(-1).killedWith, ['SIGTERM']);

  // ENOENT returns friendly 503
  mode = 'enoent';
  const errRes = new PassThrough();
  errRes.headersSent = false;
  let errStatus = 0;
  const errBody = [];
  errRes.writeHead = (s) => { errStatus = s; errRes.headersSent = true; };
  errRes.on('data', (c) => errBody.push(c));
  await mgr.streamMjpeg('rtsp://192.168.1.10/missing', errRes);
  assert.equal(errStatus, 503);
  assert.match(Buffer.concat(errBody).toString(), /ffmpeg/i);

  // Dispose kills active processes
  mode = 'stream';
  const activeRes = new PassThrough();
  activeRes.headersSent = false;
  activeRes.writeHead = () => { activeRes.headersSent = true; };
  const activeStream = mgr.streamMjpeg('rtsp://192.168.1.10/persist', activeRes);
  await new Promise((r) => setTimeout(r, 20));
  const activeProc = procs.at(-1);
  mgr.dispose();
  assert.deepEqual(activeProc.killedWith, ['SIGTERM']);
  activeRes.emit('close');
  await activeStream;
});

test('go2rtc service: normalization, auth headers, streams, snapshot, addStream, and encrypted backup', async () => {
  assert.equal(normalizeGo2rtcUrl('go2rtc'), 'http://go2rtc:1984');
  assert.equal(normalizeGo2rtcUrl('http://192.168.1.5:1984/'), 'http://192.168.1.5:1984');
  assert.equal(prettifyStreamName('aqara_g3_living-room'), 'Aqara g3 living room');

  await withTempDir(async (dir) => {
    const storage = createStorage({ dataDir: dir });
    await storage.ensureDirs();

    const seen = [];
    const streams = {
      aqara_g3_living: { producers: [{ url: 'homekit://192.168.1.30:80', medias: ['video, recvonly, H264'] }] },
    };
    const fakeFetch = async (url, init = {}) => {
      seen.push({ url, method: init.method || 'GET', auth: init.headers?.Authorization });
      if (url.endsWith('/api')) {
        return new Response(JSON.stringify({ version: '1.9.14' }), { status: 200 });
      }
      if (url.endsWith('/api/streams') && (!init.method || init.method === 'GET')) {
        return new Response(JSON.stringify(streams), { status: 200 });
      }
      if (url.includes('/api/streams?') && init.method === 'PUT') {
        const u = new URL(url);
        streams[u.searchParams.get('name')] = { producers: [{ url: u.searchParams.get('src') }] };
        return new Response('', { status: 200 });
      }
      if (url.includes('/api/frame.jpeg?src=')) {
        return new Response(Buffer.from('G2JPEG'), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const g2 = createGo2rtcService({ storage, fetchImpl: fakeFetch });
    await g2.init();
    const info = await g2.connect({ url: 'http://go2rtc:1984', username: 'admin', password: 'pw!' });
    assert.equal(info.connected, true);
    assert.equal(info.version, '1.9.14');
    assert.equal(info.hasAuth, true);
    assert.equal(info.password, undefined);

    const rawEnc = await fs.readFile(path.join(dir, 'secrets', 'go2rtc.enc'), 'utf8');
    assert.equal(rawEnc.includes('pw!'), false);

    const devs = await g2.devices();
    assert.equal(devs.length, 1);
    assert.equal(devs[0].kind, 'camera');
    assert.equal(devs[0].name, 'Aqara g3 living');
    assert.match(devs[0].detail, /homekit/);

    await g2.addStream({ name: 'aqara_g5_pro', src: 'rtsp://u:p@192.168.1.20:8554/stream' });
    const devs2 = await g2.devices();
    assert.equal(devs2.length, 2);

    const read = await g2.read(['aqara_g5_pro', 'missing']);
    assert.equal(read.aqara_g5_pro.online, true);
    assert.equal(read.missing.online, false);

    const snap = await g2.cameraSnapshot('aqara_g3_living');
    assert.equal(snap.toString(), 'G2JPEG');

    const stream = await g2.cameraStream('aqara_g3_living');
    assert.equal(stream.kind, 'mp4');
    assert.match(stream.url, /\/api\/stream\.mp4\?src=aqara_g3_living$/);
    assert.match(stream.hlsUrl, /\/api\/stream\.m3u8\?src=aqara_g3_living$/);
    assert.ok(stream.headers.Authorization.startsWith('Basic '));

    const exported = await storage.exportBackupData({ includePlan: false, includeUsers: false, includeSecrets: true });
    assert.equal(exported.secrets.go2rtc.password, 'pw!');
  });
});

test('go2rtc HomeKit Server helpers: PIN validation, YAML parse/remove, and export/remove API calls', async () => {
  assert.deepEqual(formatHomekitPin(''), { raw: '19550224', display: '195-50-224' });
  assert.deepEqual(formatHomekitPin('482-59-136'), { raw: '48259136', display: '482-59-136' });
  assert.throws(() => formatHomekitPin('1234'), /8 digits/);
  assert.throws(() => formatHomekitPin('12345678'), /trivial/);
  assert.throws(() => formatHomekitPin('11111111'), /trivial/);

  const sampleYaml = [
    'api:',
    '  listen: ":1984"',
    'streams:',
    '  aqara_g3: homekit://192.168.1.30:80',
    '  aqara_g5: rtsp://192.168.1.20:8554/live',
    'homekit:',
    '  aqara_g3:',
    '    pin: "48259136"',
    '    name: "Living G3"',
    '    pairings:',
    '      - client_id=abc123',
    '  aqara_g5:',
    '    pin: 19550224',
    '    pairings: []',
    'webrtc:',
    '  listen: ":8555"',
    '',
  ].join('\n');

  const parsed = parseGo2rtcHomekitConfig(sampleYaml);
  assert.deepEqual(parsed.aqara_g3, {
    pin: '48259136',
    pinDisplay: '482-59-136',
    name: 'Living G3',
    paired: true,
    pairingsCount: 1,
  });
  assert.deepEqual(parsed.aqara_g5, {
    pin: '19550224',
    pinDisplay: '195-50-224',
    name: '',
    paired: false,
    pairingsCount: 0,
  });

  const removed = removeHomekitEntryFromYaml(sampleYaml, 'aqara_g3');
  assert.equal(removed.includes('aqara_g3:\n    pin'), false);
  assert.equal(removed.includes('aqara_g5:'), true);
  assert.equal(removed.includes('streams:'), true);
  assert.equal(removed.includes('webrtc:'), true);
  assert.equal(removed.includes('listen: ":8555"'), true);

  await withTempDir(async (dir) => {
    const storage = createStorage({ dataDir: dir });
    await storage.ensureDirs();

    let liveYaml = sampleYaml;
    const ops = [];
    const fakeFetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const pathname = new URL(url).pathname;
      ops.push({ method, pathname, body: init.body });
      if (pathname === '/api') {
        return new Response(JSON.stringify({ version: '1.9.14' }), { status: 200 });
      }
      if (pathname === '/api/config' && method === 'GET') {
        return new Response(liveYaml, { status: 200 });
      }
      if (pathname === '/api/config' && method === 'PATCH') {
        liveYaml = `${liveYaml}\n${init.body}`;
        return new Response('', { status: 200 });
      }
      if (pathname === '/api/config' && method === 'POST') {
        liveYaml = String(init.body || '');
        return new Response('', { status: 200 });
      }
      if (pathname === '/api/restart' && method === 'POST') {
        throw new Error('socket hang up');
      }
      return new Response('not found', { status: 404 });
    };

    const g2 = createGo2rtcService({ storage, fetchImpl: fakeFetch });
    await g2.connect({ url: 'http://go2rtc:1984' });

    const initial = await g2.homekitExports();
    assert.equal(initial.aqara_g3.paired, true);

    const enabled = await g2.setHomekitExport({
      stream: 'aqara_e1',
      enabled: true,
      pin: '654-32-198',
      name: 'Hall E1',
    });
    assert.equal(enabled.ok, true);
    assert.equal(enabled.pinDisplay, '654-32-198');
    assert.ok(ops.some((o) => o.method === 'PATCH' && o.pathname === '/api/config'));
    assert.ok(ops.some((o) => o.method === 'POST' && o.pathname === '/api/restart'));

    const disabled = await g2.setHomekitExport({ stream: 'aqara_g3', enabled: false });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.enabled, false);
    assert.ok(ops.some((o) => o.method === 'POST' && o.pathname === '/api/config'));
    assert.equal(liveYaml.includes('Living G3'), false);
    assert.equal(liveYaml.includes('aqara_g5:'), true);
  });
});

test('bridge integration: Aqara/go2rtc RBAC, RTSP proxy/snapshot, go2rtc HLS/MP4 SSRF guard, and combined Aqara+RTSP camera', async () => {
  await withTempDir(async (dir) => {
    // Tiny upstream HTTP server emulating go2rtc
    const upstream = http.createServer((req, res) => {
      if (req.headers.authorization !== `Basic ${Buffer.from('g2u:g2p').toString('base64')}`) {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      if (req.url.startsWith('/api/stream.mp4?')) {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(Buffer.from('MP4STREAM'));
        return;
      }
      if (req.url.startsWith('/api/stream.m3u8?')) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end('#EXTM3U\nseg0.ts\n');
        return;
      }
      if (req.url.startsWith('/api/frame.jpeg?')) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.end(Buffer.from('G2UPSTREAMJPEG'));
        return;
      }
      res.writeHead(404);
      res.end('nope');
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

    const mockAqara = {
      id: 'aqara',
      title: 'Aqara',
      init: async () => {},
      isConnected: () => true,
      info: () => ({ connected: true, region: 'eu', account: 'me@example.com' }),
      requestCode: async () => {},
      authorizeUrl: () => 'https://open-ger.aqara.com/v3.0/open/authorize?client_id=x',
      connect: async () => {},
      disconnect: async () => {},
      devices: async () => [{ id: 'lumi.cam1', name: 'G5 Pro', kind: 'camera', service: 'aqara', online: true }],
      read: async () => ({
        'lumi.cam1': {
          online: true,
          camera: { online: true, on: true, led: true },
          cameraFeatures: { privacy: true, led: true, ptz: false, night: false, flip: false, motion: false, record: false, snapshot: false, stream: false },
        },
      }),
      send: async () => {},
      watch: () => {},
      dispose: () => {},
    };

    const g2Auth = { Authorization: `Basic ${Buffer.from('g2u:g2p').toString('base64')}` };
    const mockGo2rtc = {
      id: 'go2rtc',
      title: 'go2rtc',
      init: async () => {},
      isConnected: () => true,
      info: () => ({ connected: true, url: upstreamUrl, version: '1.9.14', hasAuth: true }),
      authHeaders: () => g2Auth,
      discover: async () => [{ url: upstreamUrl, name: 'go2rtc', version: '1.9.14' }],
      connect: async () => {},
      disconnect: async () => {},
      addStream: async ({ name }) => ({ ok: true, name }),
      homekitExports: async () => ({
        g3_cam: { pin: '48259136', pinDisplay: '482-59-136', name: 'G3', paired: true, pairingsCount: 1 },
      }),
      setHomekitExport: async ({ stream, enabled, pin }) => ({
        ok: true, stream, enabled, ...(enabled ? { pin: '48259136', pinDisplay: pin || '482-59-136' } : {}),
      }),
      devices: async () => [{ id: 'g3_cam', name: 'G3', kind: 'camera', service: 'go2rtc', online: true }],
      read: async () => ({ g3_cam: { online: true, camera: { online: true, on: true } } }),
      cameraSnapshot: async () => Buffer.from('G2UPSTREAMJPEG'),
      cameraStream: async (id) => ({
        kind: 'mp4',
        url: `${upstreamUrl}/api/stream.mp4?src=${encodeURIComponent(id)}`,
        hlsUrl: `${upstreamUrl}/api/stream.m3u8?src=${encodeURIComponent(id)}`,
        headers: g2Auth,
      }),
      send: async () => {},
      watch: () => {},
      dispose: () => {},
    };

    const mockRtsp = {
      streamMjpeg: async (_url, res) => {
        res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' });
        res.end('--frame\r\nContent-Type: image/jpeg\r\n\r\nRTSPFRAME');
      },
      snapshot: async () => Buffer.from('RTSPJPEG'),
      dispose: () => {},
    };

    const bridge = await createServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      pollIntervalMs: 0,
      services: { aqara: mockAqara, go2rtc: mockGo2rtc, rtsp: mockRtsp },
    });

    try {
      const base = `http://127.0.0.1:${bridge.port}`;
      // Bootstrap admin + member
      const setupRes = await fetch(`${base}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'StrongAdminPassword!1' }),
      });
      assert.equal(setupRes.status, 201);
      const adminCookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];

      const userRes = await fetch(`${base}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ username: 'guest', password: 'GuestPassword!1', role: 'member', camerasView: true }),
      });
      assert.equal(userRes.status, 201);
      const memberCookie = await loginCookie(base, 'guest', 'GuestPassword!1');

      // Save plan with combined Aqara link + RTSP stream, and a go2rtc camera
      const wsAdmin = await openWs(base, adminCookie);
      const wsMember = await openWs(base, memberCookie);
      try {
        const saved = await wsCall(wsAdmin, {
          callId: 1,
          type: 'savePlan',
          config: {
            name: 'Test Home',
            rooms: [{ id: 'r1', name: 'Room', rect: [0, 0, 4, 4] }],
            lights: [],
            acs: [],
            cameras: [
              { id: 'cam_aqara_rtsp', name: 'G5 Pro', room: 'r1', pos: [0, 0], wall: 'north', link: { service: 'aqara', id: 'lumi.cam1' }, stream: { url: 'rtsp://u:p@192.168.1.20:8554/live' } },
              { id: 'cam_g2', name: 'G3', room: 'r1', pos: [4, 0], wall: 'north', link: { service: 'go2rtc', id: 'g3_cam' } },
            ],
          },
        });
        assert.equal(saved.ok, true);

        // RBAC: member blocked from aqara/go2rtc management RPCs
        for (const [i, type] of ['aqara.requestCode', 'aqara.authorizeUrl', 'aqara.connect', 'go2rtc.connect', 'go2rtc.addStream', 'go2rtc.homekitExports', 'go2rtc.setHomekitExport'].entries()) {
          const r = await wsCall(wsMember, { callId: 10 + i, type });
          assert.match(r.error, /Forbidden/i);
        }

        // Admin can call aqara.authorizeUrl, go2rtc.addStream, and HomeKit export RPCs
        const authz = await wsCall(wsAdmin, {
          callId: 20, type: 'aqara.authorizeUrl', region: 'eu', appId: 'a1', redirectUri: 'http://localhost:8765/cb',
        });
        assert.match(authz.url, /open-ger\.aqara\.com/);
        const added = await wsCall(wsAdmin, {
          callId: 21, type: 'go2rtc.addStream', name: 'new_cam', src: 'rtsp://1.2.3.4/s',
        });
        assert.equal(added.ok, true);
        const hkList = await wsCall(wsAdmin, { callId: 24, type: 'go2rtc.homekitExports' });
        assert.equal(hkList.exports.g3_cam.paired, true);
        const hkSet = await wsCall(wsAdmin, { callId: 25, type: 'go2rtc.setHomekitExport', stream: 'g3_cam', enabled: true, pin: '482-59-136' });
        assert.equal(hkSet.ok, true);
        assert.equal(hkSet.pinDisplay, '482-59-136');

        // camera.stream returns RTSP proxy + snapshotUrl for Aqara+RTSP camera
        const aqStream = await wsCall(wsMember, { callId: 22, type: 'camera.stream', id: 'cam_aqara_rtsp' });
        assert.equal(aqStream.kind, 'rtsp');
        assert.equal(aqStream.url, '/api/camera/proxy/cam_aqara_rtsp');
        assert.equal(aqStream.snapshotUrl, '/api/camera/snapshot/cam_aqara_rtsp');

        // camera.stream returns mp4 + hlsUrl for go2rtc camera
        const g2Stream = await wsCall(wsMember, { callId: 23, type: 'camera.stream', id: 'cam_g2' });
        assert.equal(g2Stream.kind, 'mp4');
        assert.equal(g2Stream.url, '/api/camera/proxy/cam_g2');
        assert.ok(g2Stream.hlsUrl.startsWith('/api/camera/hls/cam_g2?url='));

        // HTTP proxy & snapshot endpoints
        const rtspProxy = await fetch(`${base}/api/camera/proxy/cam_aqara_rtsp`, { headers: { Cookie: memberCookie } });
        assert.equal(rtspProxy.status, 200);
        assert.match(await rtspProxy.text(), /RTSPFRAME/);

        const rtspSnap = await fetch(`${base}/api/camera/snapshot/cam_aqara_rtsp`, { headers: { Cookie: memberCookie } });
        assert.equal(rtspSnap.status, 200);
        assert.equal(await rtspSnap.text(), 'RTSPJPEG');

        const g2Proxy = await fetch(`${base}/api/camera/proxy/cam_g2`, { headers: { Cookie: memberCookie } });
        assert.equal(g2Proxy.status, 200);
        assert.equal(await g2Proxy.text(), 'MP4STREAM');

        const g2Snap = await fetch(`${base}/api/camera/snapshot/cam_g2`, { headers: { Cookie: memberCookie } });
        assert.equal(g2Snap.status, 200);
        assert.equal(await g2Snap.text(), 'G2UPSTREAMJPEG');

        // go2rtc HLS proxy rewrites playlist and enforces origin SSRF guard
        const hlsOk = await fetch(`${base}${g2Stream.hlsUrl}`, { headers: { Cookie: memberCookie } });
        assert.equal(hlsOk.status, 200);
        assert.match(await hlsOk.text(), /\/api\/camera\/hls\/cam_g2\?url=/);

        const hlsBlocked = await fetch(
          `${base}/api/camera/hls/cam_g2?url=${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`,
          { headers: { Cookie: memberCookie } },
        );
        assert.equal(hlsBlocked.status, 403);
      } finally {
        wsAdmin.close();
        wsMember.close();
      }
    } finally {
      await bridge.close();
      await new Promise((r) => upstream.close(r));
    }
  });
});
