import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuth, normalizeHomes, canAccessHome, filterHomes } from '../src/auth.js';

function fakeStorage() {
  const stores = { users: [], sessions: [], tokens: [] };
  return {
    stores,
    readAuthStore: async (name) => stores[name],
    writeAuthStore: async (name, value) => { stores[name] = value; },
  };
}

async function freshAuth() {
  const storage = fakeStorage();
  const auth = createAuth({ storage });
  await auth.init();
  await auth.setupFirstAdmin({ username: 'admin', password: 'admin-password' }, null);
  return { auth, storage };
}

test('normalizeHomes: null means all, arrays are cleaned and validated', () => {
  assert.equal(normalizeHomes(undefined), null);
  assert.equal(normalizeHomes(null), null);
  assert.deepEqual(normalizeHomes(['custom', ' vut ', 'custom']), ['custom', 'vut']);
  assert.deepEqual(normalizeHomes([]), []);
  assert.throws(() => normalizeHomes('custom'), /array of home ids/);
  assert.throws(() => normalizeHomes([42]), /array of home ids/);
  assert.throws(() => normalizeHomes(['']), /array of home ids/);
});

test('canAccessHome: admin all, null all, list restricts', () => {
  const homes = [{ id: 'custom' }, { id: 'vut' }];
  assert.equal(canAccessHome({ role: 'admin', user: { homes: [] } }, 'vut'), true);
  assert.equal(canAccessHome({ role: 'member', user: { homes: null } }, 'vut'), true);
  assert.equal(canAccessHome({ role: 'member', user: {} }, 'vut'), true);
  assert.equal(canAccessHome({ role: 'guest', user: { homes: ['vut'] } }, 'vut'), true);
  assert.equal(canAccessHome({ role: 'guest', user: { homes: ['vut'] } }, 'custom'), false);
  assert.equal(canAccessHome({ role: 'guest', user: { homes: [] } }, 'custom'), false);
  assert.equal(canAccessHome(null, 'custom'), false);
  assert.deepEqual(
    filterHomes({ role: 'member', user: { homes: ['vut'] } }, homes).map((h) => h.id),
    ['vut'],
  );
});

test('createUser/updateUser store and expose homes; admin reports null', async () => {
  const { auth } = await freshAuth();
  const guest = await auth.createUser({
    username: 'guest1', password: 'guest-password', role: 'guest', homes: ['vut'],
  });
  assert.deepEqual(guest.homes, ['vut']);

  const open = await auth.createUser({ username: 'member1', password: 'member-password' });
  assert.equal(open.homes, null);

  const updated = await auth.updateUser(guest.id, { homes: ['custom', 'vut'] });
  assert.deepEqual(updated.homes, ['custom', 'vut']);
  const cleared = await auth.updateUser(guest.id, { homes: null });
  assert.equal(cleared.homes, null);
  await assert.rejects(() => auth.updateUser(guest.id, { homes: 'vut' }), /array of home ids/);
  await assert.rejects(
    () => auth.createUser({ username: 'bad1', password: 'bad-password', homes: [1] }),
    /array of home ids/,
  );

  const admin = auth.listUsers().find((u) => u.username === 'admin');
  assert.equal(admin.homes, null);
  const restrictedAdmin = await auth.updateUser(admin.id, { homes: [] });
  assert.equal(restrictedAdmin.homes, null, 'admin always reports all homes');
});
