import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  createIkeaService,
  pkcePair,
  mapIkeaDevice,
  mapIkeaReading,
  buildIkeaLightAttributes,
  buildIkeaBlindAttributes,
} from '../src/services/ikea.js';

const light = {
  id: 'light-1',
  deviceType: 'light',
  isReachable: true,
  room: { name: 'Saló' },
  capabilities: { canReceive: ['isOn', 'lightLevel', 'colorTemperature', 'colorHue', 'colorSaturation'] },
  attributes: {
    customName: 'Làmpada saló', model: 'TRADFRI bulb E27 CWS',
    isOn: true, lightLevel: 60, colorMode: 'temperature', colorTemperature: 2700,
  },
};
const blind = {
  id: 'blind-1',
  deviceType: 'blinds',
  isReachable: true,
  attributes: { customName: 'Persiana', model: 'FYRTUR', blindsCurrentLevel: 40, blindsState: 'down' },
};
const contact = {
  id: 'contact-1',
  deviceType: 'openCloseSensor',
  isReachable: true,
  attributes: { customName: 'Porta', model: 'PARASOLL', isOpen: true },
};
const remote = { id: 'remote-1', deviceType: 'controller', attributes: { customName: 'Comandament' } };

test('pkce challenge is the sha256 of the verifier', () => {
  const { verifier, challenge } = pkcePair(() => Buffer.alloc(32, 7));
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));
});

test('devices map to kinds with capabilities, remotes skipped', () => {
  const mapped = mapIkeaDevice(light);
  assert.equal(mapped.kind, 'light');
  assert.deepEqual(mapped.capabilities, ['brightness', 'temp', 'color']);
  assert.equal(mapped.room, 'Saló');
  assert.equal(mapIkeaDevice(blind).kind, 'blind');
  assert.equal(mapIkeaDevice(contact).kind, 'contact');
  assert.equal(mapIkeaDevice(remote), null);
});

test('readings: light temp, blind fraction down, contact open', () => {
  assert.deepEqual(mapIkeaReading(light).light, { on: true, brightness: 0.6, temp: 2700, color: null });
  const b = mapIkeaReading(blind).blind;
  assert.equal(b.blind, 0.4);
  assert.equal(b.moving, true);
  assert.equal(b.dir, 1);
  assert.deepEqual(mapIkeaReading(contact).contact, { open: true });
  const colour = mapIkeaReading({
    ...light,
    attributes: { ...light.attributes, colorMode: 'color', colorHue: 0, colorSaturation: 1 },
  }).light;
  assert.equal(colour.color, '#ff0000');
});

test('command payloads', () => {
  assert.deepEqual(buildIkeaLightAttributes({ on: true, brightness: 0.5, temp: 3000 }),
    { isOn: true, lightLevel: 50, colorTemperature: 3000 });
  const colour = buildIkeaLightAttributes({ color: '#ff0000' });
  assert.equal(colour.colorHue, 0);
  assert.equal(colour.colorSaturation, 1);
  assert.deepEqual(buildIkeaBlindAttributes({ blind: 0.25 }), { blindsTargetLevel: 25 });
  assert.deepEqual(buildIkeaBlindAttributes({ action: 'up' }), { blindsTargetLevel: 0 });
  assert.deepEqual(buildIkeaBlindAttributes({ action: 'stop' }), { blindsState: 'stopped' });
});

function fakeStorage() {
  const secrets = {};
  return {
    secrets,
    readSecret: async (name) => secrets[name] || null,
    writeSecret: async (name, value) => { secrets[name] = value; },
  };
}

test('pairing trades the code for a token and stores it as a secret', async () => {
  const storage = fakeStorage();
  const calls = [];
  const requestImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith('/v1/oauth/authorize')) {
      const body = JSON.parse(opts.body);
      assert.equal(body.audience, 'homesmart.local');
      assert.equal(body.code_challenge_method, 'S256');
      return { status: 200, text: JSON.stringify({ code: 'the-code' }) };
    }
    if (url.endsWith('/v1/oauth/token')) {
      const body = JSON.parse(opts.body);
      assert.equal(body.grant_type, 'authorization_code');
      assert.equal(body.code, 'the-code');
      assert.ok(body.code_verifier);
      return { status: 200, text: JSON.stringify({ access_token: 'the-token' }) };
    }
    if (url.endsWith('/v1/devices')) {
      assert.equal(opts.headers.Authorization, 'Bearer the-token');
      return { status: 200, text: JSON.stringify([{ id: 'gw', deviceType: 'gateway', attributes: { customName: 'Casa' } }]) };
    }
    throw new Error(`unexpected ${url}`);
  };
  const svc = createIkeaService({ storage, requestImpl, browseImpl: async () => [] });
  const info = await svc.pair({ host: '192.168.1.30' });
  assert.equal(info.connected, true);
  assert.equal(info.name, 'Casa');
  assert.equal(storage.secrets.ikea.token, 'the-token');
  svc.dispose();
});

test('pairing without the button press reports waiting', async () => {
  const svc = createIkeaService({
    storage: fakeStorage(),
    requestImpl: async () => ({ status: 403, text: '{}' }),
    browseImpl: async () => [],
  });
  await assert.rejects(() => svc.pair({ host: '192.168.1.30' }), (err) => err.code === 'BUTTON_NOT_PRESSED');
  svc.dispose();
});

test('send patches attributes as an array', async () => {
  const storage = fakeStorage();
  storage.secrets.ikea = { host: '192.168.1.30', token: 'the-token', name: 'DIRIGERA' };
  const calls = [];
  const svc = createIkeaService({
    storage,
    browseImpl: async () => [],
    requestImpl: async (url, opts) => {
      calls.push({ url, opts });
      return { status: 200, text: '{}' };
    },
  });
  await svc.init();
  await svc.send('light', 'light-1', { brightness: 0.5 }, { on: false });
  assert.equal(calls[0].opts.method, 'PATCH');
  assert.deepEqual(JSON.parse(calls[0].opts.body), [{ attributes: { isOn: true, lightLevel: 50 } }]);
  await svc.send('blind', 'blind-1', { blind: 1 });
  assert.deepEqual(JSON.parse(calls[1].opts.body), [{ attributes: { blindsTargetLevel: 100 } }]);
  svc.dispose();
});
