import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStorage } from '../src/storage.js';
import { validatePlan } from '../src/plan-validate.js';

const plan = (name) => ({
  name,
  rooms: [{ id: 'living', name: 'Living', rect: [0, 0, 4, 3] }],
  openings: [{ type: 'door', from: [0, 1], to: [0, 1.9] }],
});
// The Veramar incident: a diagonal opening the web app refuses to open.
const diagonal = (name) => ({
  name,
  rooms: [{ id: 'living', name: 'Living', rect: [0, 0, 4, 3] }],
  openings: [{ type: 'door', from: [1, 1], to: [2, 2] }],
});

async function fresh() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hc-safeguard-'));
  return { dir, s: createStorage({ dataDir: dir }) };
}

test('validatePlan mirrors the web fatal checks', () => {
  assert.equal(validatePlan(plan('Casa')).name, 'Casa');
  assert.throws(() => validatePlan(diagonal('X')), /Opening #1 must lie on a wall/);
  // A diagonal opening lying on a polygonal wall is valid (Veramar gallery).
  assert.equal(validatePlan({
    name: 'Veramar',
    rooms: [{ id: 'galeria', rect: [0, 0, 2, 2], poly: [[0, 0], [2, 0], [2, 2], [0, 1]] }],
    openings: [{ type: 'window', from: [0.5, 1.25], to: [1.5, 1.75] }],
  }).name, 'Veramar');
  assert.throws(() => validatePlan({ rooms: [] }), /at least one room/);
  assert.throws(() => validatePlan({ rooms: [{ id: 'a' }] }), /needs "rect"/);
  assert.throws(
    () => validatePlan({ rooms: [{ id: 'a', rect: [0, 0, 1, 1] }, { id: 'a', rect: [1, 0, 1, 1] }] }),
    /Duplicate id "a"/,
  );
  assert.throws(
    () => validatePlan({ ...plan('X'), lights: [{ id: 'l', room: 'nope', type: 'ceiling', pos: [1, 1] }] }),
    /unknown room "nope"/,
  );
});

test('importing or saving an invalid plan is refused and changes nothing', async () => {
  const { s } = await fresh();
  await s.saveCustomPlan(plan('Serra'));
  await assert.rejects(() => s.createHome('Veramar', diagonal('Veramar')), /must lie on a wall/);
  assert.deepEqual((await s.listHomes()).map((h) => h.id), ['custom']);
  assert.equal(await s.getActivePlanId(), 'custom');
  await assert.rejects(() => s.saveCustomPlan(diagonal('Serra')), /must lie on a wall/);
  assert.equal((await s.loadPlan()).config.name, 'Serra');
  const vut = await s.createHome('Veramar', plan('Veramar'));
  await assert.rejects(() => s.saveHomePlan(vut.id, diagonal('Veramar')), /must lie on a wall/);
  assert.equal((await s.loadPlan(vut.id)).config.name, 'Veramar');
});

test('an invalid plan cannot be activated; the previous home stays active', async () => {
  const { dir, s } = await fresh();
  await s.saveCustomPlan(plan('Serra'));
  const vut = await s.createHome('Veramar', plan('Veramar'));
  // Simulate a hand-edited / externally written broken plan file.
  await fs.writeFile(path.join(dir, 'plans', `${vut.id}.json`), JSON.stringify(diagonal('Veramar')));
  await assert.rejects(() => s.setActivePlanId(vut.id), /must lie on a wall/);
  assert.equal(await s.getActivePlanId(), 'custom');
});

test('boot falls back to the previous home when the active plan is invalid', async () => {
  const { dir, s } = await fresh();
  await s.saveCustomPlan(plan('Serra'));
  const vut = await s.createHome('Veramar', plan('Veramar'));
  await s.setActivePlanId(vut.id);
  await fs.writeFile(path.join(dir, 'plans', `${vut.id}.json`), JSON.stringify(diagonal('Veramar')));
  const loaded = await s.loadPlan();
  assert.equal(loaded.id, 'custom');
  assert.equal(loaded.config.name, 'Serra');
  assert.equal(loaded.invalidPlan.id, vut.id);
  assert.match(loaded.invalidPlan.error, /must lie on a wall/);
  // Fallback becomes active, broken home stays listed for fix/delete.
  assert.equal(await s.getActivePlanId(), 'custom');
  assert.deepEqual((await s.listHomes()).map((h) => h.id), ['custom', vut.id]);
  // Explicitly asking for the broken home also falls back, never errors.
  const again = await s.loadPlan(vut.id);
  assert.equal(again.id, 'custom');
  assert.equal(again.invalidPlan.id, vut.id);
});

test('unparseable plan file falls back too, demo when nothing valid', async () => {
  const { dir, s } = await fresh();
  await s.saveCustomPlan(plan('Serra'));
  await fs.writeFile(path.join(dir, 'plan.json'), '{not json');
  const loaded = await s.loadPlan();
  assert.equal(loaded.id, 'home');
  assert.equal(loaded.invalidPlan.id, 'custom');
});

test('backup restore skips invalid homes', async () => {
  const { s } = await fresh();
  await s.saveCustomPlan(plan('Serra'));
  const bundle = {
    version: 1,
    settings: { plan: 'veramar' },
    homes: [
      { id: 'custom', name: 'Serra', config: plan('Serra') },
      { id: 'veramar', name: 'Veramar', config: diagonal('Veramar') },
    ],
  };
  const restored = await s.restoreBackupData(bundle);
  assert.equal(restored.plan, true);
  assert.deepEqual((await s.listHomes()).map((h) => h.id), ['custom']);
  assert.equal(await s.getActivePlanId(), 'custom');
});
