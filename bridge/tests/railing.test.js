import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validatePlan } from '../src/plan-validate.js';
import { createHub } from '../src/hub.js';

// A railing opening replaces a stretch of wall (a terrace edge) with black
// metal bars. It is decoration: no sensor, no tile, no state, and the
// vacuum cannot drive through it.
const terrace = (openings) => ({
  name: 'Veramar',
  rooms: [{ id: 'terrassa', name: 'Terrassa', rect: [0, 0, 4.5, 2.5] }],
  openings,
});

test('validatePlan accepts a railing and refuses unknown opening types', () => {
  assert.equal(validatePlan(terrace([
    { type: 'railing', from: [0, 2.5], to: [4.5, 2.5], height: 1.05 },
  ])).name, 'Veramar');
  assert.throws(
    () => validatePlan(terrace([{ type: 'balustrade', from: [0, 2.5], to: [4.5, 2.5] }])),
    /Opening #1 has unknown type "balustrade"/,
  );
});

test('hub gives a railing no state, even if a link sneaks in', async () => {
  const watched = [];
  const ha = {
    id: 'homeassistant', title: 'HA',
    init: async () => {}, isConnected: () => true, info: () => ({ connected: true }),
    watch: (ids) => watched.push([...ids]),
    read: async () => ({}), send: async () => {}, dispose: () => {},
  };
  const hub = createHub({ pollIntervalMs: 0, services: { homeassistant: ha } });
  try {
    hub.setLinks({
      openings: [
        { id: 'terrassa.barana', type: 'railing', link: { service: 'homeassistant', id: 'binary_sensor.x' } },
        { id: 'door.front', type: 'door', link: { service: 'homeassistant', id: 'binary_sensor.door' } },
      ],
    });
    assert.deepEqual(watched.at(-1), ['binary_sensor.door']);
    const update = await hub.poll();
    assert.equal(update.openings['terrassa.barana'], undefined);
  } finally {
    hub.dispose();
  }
});

test('web: railing type, 3D bars, editor entry and vacuum exclusion', async () => {
  const read = (p) => readFile(new URL(p, import.meta.url), 'utf8');
  const [config, house, editor, vacuum] = await Promise.all([
    read('../../web/src/config.js'), read('../../web/src/three/house.js'),
    read('../../web/src/editor/editor.js'), read('../../web/src/three/vacuum.js'),
  ]);
  assert.match(config, /\['door', 'window', 'open', 'railing'\]/);
  assert.match(config, /height: clampNum\(o\.height, 0\.5, 1\.6, 1\.05\)/);
  assert.match(house, /function buildRailing\(o\)/);
  assert.match(house, /type === 'railing'\) \{ buildRailing\(s\.opening\); continue; \}/);
  assert.match(editor, /railing: t\('Railing'\)/);
  assert.match(editor, /\['door', 'open', 'window', 'railing'\]/);
  assert.match(vacuum, /o\.type === 'railing'\) continue/);
});

test('duplicate opening ids do not drop a railing (Veramar terrace)', async () => {
  // Josep's stored Veramar plan carried two railings both id "terrassa.door"
  // (south edge + east edge): the east segment is built first, so keying the
  // built-set on the id silently skipped the long south railing.
  const read = (p) => readFile(new URL(p, import.meta.url), 'utf8');
  const [config, house, editor] = await Promise.all([
    read('../../web/src/config.js'), read('../../web/src/three/house.js'),
    read('../../web/src/editor/editor.js'),
  ]);
  assert.match(house, /railingsBuilt\.has\(o\)/);
  assert.doesNotMatch(house, /railingsBuilt\.has\(o\.id\)/);
  // Normalize suffixes duplicate opening ids instead of colliding.
  assert.match(config, /openingIds\.has\(id\)/);
  // The editor's uniqueId counts openings, so it stops minting duplicates.
  assert.match(editor, /\.\.\.\(doc\.openings \|\| \[\]\), \.\.\.\(doc\.furniture \|\| \[\]\)\]\.map\(\(x\) => x\.id\)/);
});
