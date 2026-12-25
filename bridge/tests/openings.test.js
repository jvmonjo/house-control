import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildHomeAssistantCalls,
  mapHomeAssistantDevice,
  mapHomeAssistantReading,
} from '../src/services/homeassistant.js';
import { createHub } from '../src/hub.js';

test('homeassistant: contact sensors and covers map to contact/blind devices', () => {
  const door = mapHomeAssistantDevice({
    entity_id: 'binary_sensor.front_door',
    state: 'off',
    attributes: { friendly_name: 'Front door', device_class: 'door' },
  });
  assert.equal(door.kind, 'contact');
  assert.equal(door.detail, 'contact sensor · door');
  assert.equal(door.service, 'homeassistant');
  assert.equal(door.online, true);

  for (const deviceClass of ['window', 'opening', 'garage_door']) {
    const dev = mapHomeAssistantDevice({
      entity_id: 'binary_sensor.x',
      state: 'on',
      attributes: { device_class: deviceClass },
    });
    assert.equal(dev.kind, 'contact', deviceClass);
  }

  // Other binary sensors would flood the device list; they are not contacts.
  assert.equal(mapHomeAssistantDevice({
    entity_id: 'binary_sensor.motion',
    state: 'off',
    attributes: { device_class: 'motion' },
  }), null);
  assert.equal(mapHomeAssistantDevice({
    entity_id: 'binary_sensor.plain',
    state: 'off',
    attributes: {},
  }), null);

  const blind = mapHomeAssistantDevice({
    entity_id: 'cover.bedroom_blind',
    state: 'open',
    attributes: { friendly_name: 'Bedroom blind', device_class: 'blind' },
  });
  assert.equal(blind.kind, 'blind');
  assert.equal(blind.detail, 'cover · blind');

  const plainCover = mapHomeAssistantDevice({
    entity_id: 'cover.awning',
    state: 'closed',
    attributes: {},
  });
  assert.equal(plainCover.kind, 'blind');
  assert.equal(plainCover.detail, 'cover');
});

test('homeassistant: contact and cover readings, with blind position inverted', () => {
  assert.deepEqual(
    mapHomeAssistantReading({ entity_id: 'binary_sensor.door', state: 'on', attributes: {} }).contact,
    { open: true },
  );
  assert.deepEqual(
    mapHomeAssistantReading({ entity_id: 'binary_sensor.door', state: 'off', attributes: {} }).contact,
    { open: false },
  );
  const gone = mapHomeAssistantReading({ entity_id: 'binary_sensor.door', state: 'unavailable', attributes: {} });
  assert.equal(gone.online, false);
  assert.deepEqual(gone.contact, { online: false });

  // HA current_position 65 means 65% open; House Control blind 0.35 = 35% down.
  const partial = mapHomeAssistantReading({
    entity_id: 'cover.blind',
    state: 'open',
    attributes: { current_position: 65 },
  });
  assert.ok(Math.abs(partial.blind.blind - 0.35) < 1e-9);
  assert.equal(partial.blind.moving, false);

  const moving = mapHomeAssistantReading({
    entity_id: 'cover.blind',
    state: 'closing',
    attributes: { current_position: 40 },
  });
  assert.equal(moving.blind.moving, true);
  assert.ok(Math.abs(moving.blind.blind - 0.6) < 1e-9);

  // No position attribute: fall back to the state, omitting what is unknown.
  assert.deepEqual(
    mapHomeAssistantReading({ entity_id: 'cover.blind', state: 'closed', attributes: {} }).blind,
    { moving: false, dir: 0, blind: 1 },
  );
  assert.deepEqual(
    mapHomeAssistantReading({ entity_id: 'cover.blind', state: 'opening', attributes: {} }).blind,
    { moving: true, dir: -1 },
  );
  const blindGone = mapHomeAssistantReading({ entity_id: 'cover.blind', state: 'unknown', attributes: {} });
  assert.equal(blindGone.online, false);
  assert.deepEqual(blindGone.blind, { online: false });
});

test('homeassistant: cover calls invert position and map up/down/stop', () => {
  const setPos = buildHomeAssistantCalls('cover.blind', { blind: 0.35 });
  assert.equal(setPos.length, 1);
  assert.equal(setPos[0].domain, 'cover');
  assert.equal(setPos[0].service, 'set_cover_position');
  assert.equal(setPos[0].data.entity_id, 'cover.blind');
  assert.equal(setPos[0].data.position, 65);

  assert.equal(buildHomeAssistantCalls('cover.blind', { blind: 0 })[0].data.position, 100);
  assert.equal(buildHomeAssistantCalls('cover.blind', { blind: 1 })[0].data.position, 0);

  assert.equal(buildHomeAssistantCalls('cover.blind', { action: 'up' })[0].service, 'open_cover');
  assert.equal(buildHomeAssistantCalls('cover.blind', { action: 'down' })[0].service, 'close_cover');
  assert.equal(buildHomeAssistantCalls('cover.blind', { action: 'stop' })[0].service, 'stop_cover');
  assert.deepEqual(buildHomeAssistantCalls('cover.blind', {}), []);
});

function fakeService(id, { read, send, connected = true } = {}) {
  const watched = [];
  return {
    id,
    title: id,
    watched,
    init: async () => {},
    isConnected: () => connected,
    info: () => ({ connected }),
    watch: (ids) => watched.push([...ids]),
    read: read || (async () => ({})),
    send: send || (async () => {}),
    dispose: () => {},
  };
}

test('hub: opening sensor and blind readings merge into one update entry', async () => {
  const readIds = [];
  const ha = fakeService('homeassistant', {
    read: async (ids) => {
      readIds.push([...ids]);
      return {
        'binary_sensor.bedroom_window': { online: true, contact: { open: true } },
        'cover.bedroom_blind': { online: true, blind: { blind: 0.35, moving: true } },
        'cover.living_blind': { online: true, blind: { blind: 1, moving: false } },
      };
    },
  });
  const hub = createHub({ pollIntervalMs: 0, services: { homeassistant: ha } });
  try {
    hub.setLinks({
      openings: [
        {
          id: 'window.bedroom', type: 'window', blind: true,
          link: { service: 'homeassistant', id: 'binary_sensor.bedroom_window' },
          blindLink: { service: 'homeassistant', id: 'cover.bedroom_blind' },
        },
        // Blind-only opening: no sensor, still linked, watched and polled.
        {
          id: 'window.living', type: 'window', blind: true,
          blindLink: { service: 'homeassistant', id: 'cover.living_blind' },
        },
        // Open passages and unlinked openings carry no state.
        { id: 'passage', type: 'open', link: { service: 'homeassistant', id: 'binary_sensor.x' } },
        { id: 'door.sim', type: 'door' },
      ],
    });

    assert.deepEqual(
      ha.watched.at(-1).sort(),
      ['binary_sensor.bedroom_window', 'cover.bedroom_blind', 'cover.living_blind'],
    );

    const update = await hub.poll();
    assert.deepEqual(
      readIds[0].sort(),
      ['binary_sensor.bedroom_window', 'cover.bedroom_blind', 'cover.living_blind'],
    );
    assert.deepEqual(update.openings['window.bedroom'], {
      online: true, open: true, known: true,
      blindOnline: true, blind: 0.35, blindKnown: true, moving: true,
    });
    assert.deepEqual(update.openings['window.living'], {
      blindOnline: true, online: true, blind: 1, blindKnown: true, moving: false,
    });
    assert.equal(update.openings.passage, undefined);
    assert.equal(update.openings['door.sim'], undefined);
  } finally {
    hub.dispose();
  }
});

test('hub: unavailable sensor and cover report online/known honestly', async () => {
  const ha = fakeService('homeassistant', {
    read: async () => ({
      'binary_sensor.door': { online: false, contact: { online: false } },
      'cover.blind': { online: false, blind: { online: false } },
    }),
  });
  const hub = createHub({ pollIntervalMs: 0, services: { homeassistant: ha } });
  try {
    hub.setLinks({
      openings: [{
        id: 'door.front', type: 'door', blind: true,
        link: { service: 'homeassistant', id: 'binary_sensor.door' },
        blindLink: { service: 'homeassistant', id: 'cover.blind' },
      }],
    });
    const update = await hub.poll();
    assert.deepEqual(update.openings['door.front'], {
      online: false, known: false, blindOnline: false, blindKnown: false,
    });
  } finally {
    hub.dispose();
  }
});

test('hub: blind commands route to the cover entity; simulated blinds are ok', async () => {
  const sent = [];
  const ha = fakeService('homeassistant', {
    send: async (kind, id, patch, state) => { sent.push({ kind, id, patch, state }); },
  });
  const hub = createHub({ pollIntervalMs: 0, services: { homeassistant: ha } });
  try {
    hub.setLinks({
      openings: [
        {
          id: 'window.bedroom', type: 'window', blind: true,
          link: { service: 'homeassistant', id: 'binary_sensor.bedroom_window' },
          blindLink: { service: 'homeassistant', id: 'cover.bedroom_blind' },
        },
        { id: 'window.sim', type: 'window', blind: true },
      ],
    });

    assert.deepEqual(
      await hub.command({ kind: 'blind', id: 'window.bedroom', patch: { blind: 0.65 } }),
      { ok: true },
    );
    assert.deepEqual(
      await hub.command({ kind: 'blind', id: 'window.bedroom', patch: { action: 'stop' } }),
      { ok: true },
    );
    assert.deepEqual(sent, [
      { kind: 'blind', id: 'cover.bedroom_blind', patch: { blind: 0.65 }, state: {} },
      { kind: 'blind', id: 'cover.bedroom_blind', patch: { action: 'stop' }, state: {} },
    ]);

    // No blind link: simulated, nothing sent.
    assert.deepEqual(
      await hub.command({ kind: 'blind', id: 'window.sim', patch: { action: 'down' } }),
      { ok: true },
    );
    assert.equal(sent.length, 2);
  } finally {
    hub.dispose();
  }
});

test('hub: blind command errors when the cover service is not connected', async () => {
  const ha = fakeService('homeassistant', { connected: false });
  const hub = createHub({ pollIntervalMs: 0, services: { homeassistant: ha } });
  try {
    hub.setLinks({
      openings: [{
        id: 'window.bedroom', type: 'window', blind: true,
        blindLink: { service: 'homeassistant', id: 'cover.bedroom_blind' },
      }],
    });
    const result = await hub.command({ kind: 'blind', id: 'window.bedroom', patch: { action: 'up' } });
    assert.match(result.error, /not connected/);
  } finally {
    hub.dispose();
  }
});

test('hub: double window merges two covers and routes commands by index', async () => {
  const sent = [];
  const ha = fakeService('homeassistant', {
    read: async () => ({
      'binary_sensor.double_window': { online: true, contact: { open: false } },
      'cover.blind_left': { online: true, blind: { blind: 0, moving: false } },
      // Positionless second cover: known must stay false, moving still reports.
      'cover.blind_right': { online: true, blind: { moving: true } },
      'cover.ignored': { online: true, blind: { blind: 1, moving: false } },
    }),
    send: async (kind, id, patch) => { sent.push({ kind, id, patch }); },
  });
  const hub = createHub({ pollIntervalMs: 0, services: { homeassistant: ha } });
  try {
    hub.setLinks({
      openings: [
        {
          id: 'window.double', type: 'window', blinds: 2,
          link: { service: 'homeassistant', id: 'binary_sensor.double_window' },
          blindLink: { service: 'homeassistant', id: 'cover.blind_left' },
          blindLink2: { service: 'homeassistant', id: 'cover.blind_right' },
        },
        // blinds: 1 ignores blindLink2; blinds: 0 ignores both cover links.
        {
          id: 'window.single', type: 'window', blinds: 1,
          blindLink: { service: 'homeassistant', id: 'cover.blind_left' },
          blindLink2: { service: 'homeassistant', id: 'cover.ignored' },
        },
        {
          id: 'window.none', type: 'window', blinds: 0,
          blindLink: { service: 'homeassistant', id: 'cover.ignored' },
          blindLink2: { service: 'homeassistant', id: 'cover.ignored' },
        },
      ],
    });
    assert.deepEqual(
      ha.watched.at(-1).sort(),
      ['binary_sensor.double_window', 'cover.blind_left', 'cover.blind_right'],
    );

    const update = await hub.poll();
    assert.deepEqual(update.openings['window.double'], {
      online: true, open: false, known: true,
      blindOnline: true, blind: 0, blindKnown: true, moving: false,
      blindOnline2: true, blindKnown2: false, moving2: true,
    });
    assert.equal(update.openings['window.none'], undefined);

    assert.deepEqual(
      await hub.command({ kind: 'blind', id: 'window.double', patch: { blind: 0.5 } }),
      { ok: true },
    );
    assert.deepEqual(
      await hub.command({ kind: 'blind', id: 'window.double', patch: { action: 'down', index: 1 } }),
      { ok: true },
    );
    assert.deepEqual(sent, [
      { kind: 'blind', id: 'cover.blind_left', patch: { blind: 0.5 } },
      { kind: 'blind', id: 'cover.blind_right', patch: { action: 'down', index: 1 } },
    ]);

    // A second-blind command on a one-blind window is simulated, nothing sent.
    assert.deepEqual(
      await hub.command({ kind: 'blind', id: 'window.single', patch: { action: 'up', index: 1 } }),
      { ok: true },
    );
    assert.equal(sent.length, 2);
  } finally {
    hub.dispose();
  }
});

test('hub: double window merges two contact sensors, right unavailable is unknown', async () => {
  let rightOnline = true;
  const ha = fakeService('homeassistant', {
    read: async () => ({
      'binary_sensor.window_left': { online: true, contact: { open: true } },
      'binary_sensor.window_right': rightOnline
        ? { online: true, contact: { open: false } }
        : { online: false, contact: { online: false } },
    }),
  });
  const hub = createHub({ pollIntervalMs: 0, services: { homeassistant: ha } });
  try {
    hub.setLinks({
      openings: [{
        id: 'window.double', type: 'window', panes: 2,
        link: { service: 'homeassistant', id: 'binary_sensor.window_left' },
        link2: { service: 'homeassistant', id: 'binary_sensor.window_right' },
      }],
    });
    assert.deepEqual(
      ha.watched.at(-1).sort(),
      ['binary_sensor.window_left', 'binary_sensor.window_right'],
    );

    let update = await hub.poll();
    assert.deepEqual(update.openings['window.double'], {
      online: true, open: true, known: true,
      online2: true, open2: false, known2: true,
    });

    rightOnline = false;
    update = await hub.poll();
    assert.deepEqual(update.openings['window.double'], {
      online: true, open: true, known: true,
      online2: false, known2: false,
    });
  } finally {
    hub.dispose();
  }
});

test('aqara contact sensors map to contact devices with open state', async () => {
  const { mapAqaraDevice, mapAqaraReading } = await import('../src/services/aqara.js');
  for (const model of ['lumi.sensor_magnet.aq2', 'lumi.magnet.acn001', 'lumi.magnet.agl02']) {
    const dev = mapAqaraDevice({ did: 'lumi.1', deviceName: 'Porta', model, state: 1 });
    assert.equal(dev.kind, 'contact', model);
    assert.equal(dev.service, 'aqara');
  }
  const dev = { did: 'lumi.1', model: 'lumi.sensor_magnet.aq2', state: 1, kind: 'contact' };
  assert.deepEqual(mapAqaraReading(dev, { '3.1.85': '1' }).contact, { open: true });
  assert.deepEqual(mapAqaraReading(dev, { '3.1.85': '0' }).contact, { open: false });
  assert.equal(mapAqaraReading(dev, {}).contact, undefined);
  assert.deepEqual(mapAqaraReading({ ...dev, state: 0 }, {}).contact, { online: false });
});
