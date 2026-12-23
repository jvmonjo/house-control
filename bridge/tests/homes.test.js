import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStorage } from '../src/storage.js';

const plan = (name) => ({ name, rooms: [{ id: 'living', name: 'Living', rect: [0, 0, 4, 3] }] });

async function fresh() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hc-homes-'));
  return createStorage({ dataDir: dir });
}

test('existing custom plan migrates as first home', async () => {
  const s = await fresh();
  await s.saveCustomPlan(plan('Serra d’Espadà'));
  assert.deepEqual(await s.listHomes(), [{ id: 'custom', name: 'Serra d’Espadà' }]);
  assert.equal(await s.getActivePlanId(), 'custom');
});

test('create, switch, save, rename and delete homes', async () => {
  const s = await fresh();
  await s.saveCustomPlan(plan('Casa'));
  const vut = await s.createHome('Veramar Patacona', plan('x'));
  assert.equal(vut.id, 'veramar-patacona');
  assert.equal((await s.listHomes()).length, 2);
  await s.setActivePlanId(vut.id);
  assert.equal((await s.loadPlan()).config.name, 'Veramar Patacona');
  await s.saveHomePlan(vut.id, plan('Veramar Patacona'));
  await s.renameHome(vut.id, 'VUT');
  assert.equal((await s.loadPlan(vut.id)).config.name, 'VUT');
  const rest = await s.deleteHome(vut.id);
  assert.deepEqual(rest.map((h) => h.id), ['custom']);
  assert.equal(await s.getActivePlanId(), 'custom');
  await assert.rejects(() => s.deleteHome('custom'), /only home/);
});

test('backup carries every home', async () => {
  const s = await fresh();
  await s.saveCustomPlan(plan('Casa'));
  await s.createHome('Segona', plan('Segona'));
  const bundle = await s.exportBackupData();
  assert.equal(bundle.homes.length, 2);
  const s2 = await fresh();
  await s2.restoreBackupData(bundle);
  assert.deepEqual((await s2.listHomes()).map((h) => h.name), ['Casa', 'Segona']);
});
