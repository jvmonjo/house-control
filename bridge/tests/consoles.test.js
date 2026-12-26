import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { createConsolesService, parsePlayStationReply, arpPresent } from '../src/services/consoles.js';

const reply = (status, name = 'PS5-123', type = 'PS5') =>
  `HTTP/1.1 ${status} ${status === 200 ? 'OK' : 'Server Standby'}\r\nhost-id:ABC\r\nhost-type:${type}\r\nhost-name:${name}\r\nsystem-version:09000001\r\n`;

test('PlayStation discovery reply: 200 is on, 620 is rest mode', () => {
  const on = parsePlayStationReply(reply(200), '192.168.1.80');
  assert.equal(on.on, true);
  assert.equal(on.standby, false);
  assert.equal(on.type, 'ps5');
  assert.equal(on.name, 'PS5-123');
  const rest = parsePlayStationReply(reply(620, 'PS4-9', 'PS4'), '192.168.1.81');
  assert.equal(rest.on, false);
  assert.equal(rest.standby, true);
  assert.equal(rest.type, 'ps4');
  assert.equal(parsePlayStationReply('garbage', '192.168.1.82'), null);
});

test('consoles service: discovery lists PlayStations, read distinguishes rest mode', async () => {
  const svc = createConsolesService({
    prefix: '192.168.1',
    broadcast: async () => [parsePlayStationReply(reply(620), '192.168.1.80')],
    probe: async (host) => parsePlayStationReply(reply(620), host),
    presence: async () => false,
  });
  const devices = await svc.devices();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].kind, 'console');
  assert.equal(devices[0].consoleType, 'ps5');
  const out = await svc.read(new Set(['PS5-123']));
  assert.equal(out['PS5-123'].light.on, false);
  assert.equal(out['PS5-123'].console.standby, true);
});

test('manual address: Switch presence only, no PlayStation answer', async () => {
  const svc = createConsolesService({
    prefix: '192.168.1',
    broadcast: async () => [],
    probe: async () => null,
    presence: async (host) => host === '192.168.1.90',
  });
  const out = await svc.read(new Set(['192.168.1.90', '192.168.1.91']));
  assert.equal(out['192.168.1.90'].light.on, true);
  assert.equal(out['192.168.1.90'].console.presence, true);
  assert.equal(out['192.168.1.91'].light.on, false);
});

test('arpPresent reads a resolved ARP entry as presence', async () => {
  const arp = 'IP address       HW type     Flags       HW address            Mask     Device\n'
    + '192.168.1.90     0x1         0x2         aa:bb:cc:dd:ee:ff     *        tv-lan\n'
    + '192.168.1.91     0x1         0x0         00:00:00:00:00:00     *        tv-lan\n';
  assert.equal(await arpPresent('192.168.1.90', { readArp: () => arp, ms: 10 }), true);
  assert.equal(await arpPresent('192.168.1.91', { readArp: () => arp, ms: 10 }), false);
});

test('console models and category are wired in the web app', () => {
  const furniture = fs.readFileSync(new URL('../../web/src/three/furniture.js', import.meta.url), 'utf8');
  for (const type of ['ps4', 'ps5', 'switch']) assert.match(furniture, new RegExp(`${type}\\(`));
  assert.match(furniture, /orientation !== 'horizontal'/);
  assert.match(furniture, /consoleLightMat/);
  const editor = fs.readFileSync(new URL('../../web/src/editor/editor.js', import.meta.url), 'utf8');
  assert.match(editor, /\['Video games', \['ps4', 'ps5', 'switch'\]\]/);
  assert.match(editor, /'console', 'gamepad', t\('Video games'\)/);
  const hub = fs.readFileSync(new URL('../src/hub.js', import.meta.url), 'utf8');
  assert.match(hub, /createConsolesService/);
  assert.match(hub, /'ps4', 'ps5', 'switch'/);
});
