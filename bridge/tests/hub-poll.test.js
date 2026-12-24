import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHub } from '../src/hub.js';

function fakeService(id, read) {
  return {
    id,
    title: id,
    init: async () => {},
    isConnected: () => true,
    info: () => ({ connected: true }),
    watch: () => {},
    read,
    dispose: () => {},
  };
}

test('poll reports each service as soon as it answers and coalesces concurrent polls', async () => {
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  let fastReads = 0;
  let slowReads = 0;

  const hub = createHub({
    pollIntervalMs: 0,
    services: {
      homeassistant: fakeService('homeassistant', async () => {
        fastReads += 1;
        return { 'light.fast': { online: true, light: { on: true } } };
      }),
      hue: fakeService('hue', async () => {
        slowReads += 1;
        await slowGate;
        return { 'light.slow': { online: true, light: { on: false } } };
      }),
    },
  });

  try {
    hub.setLinks({
      lights: [
        { id: 'fast', link: { service: 'homeassistant', id: 'light.fast' } },
        { id: 'slow', link: { service: 'hue', id: 'light.slow' } },
      ],
    });

    const partials = [];
    const first = hub.poll((update) => partials.push(update));
    const second = hub.poll((update) => partials.push(update));

    // The fast service is reported while the slow one is still pending.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(partials.length, 2); // one per listener, same shared poll
    assert.deepEqual(partials[0].lights, { fast: { on: true } });
    assert.equal(fastReads, 1);
    assert.equal(slowReads, 1);

    releaseSlow();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a.lights, { fast: { on: true }, slow: { on: false } });
    assert.deepEqual(b, a);
    assert.equal(partials.length, 4);
    assert.deepEqual(partials[2].lights, { fast: { on: true }, slow: { on: false } });
  } finally {
    hub.dispose();
  }
});

test('poll returns null and emits nothing when no linked service is connected', async () => {
  const hub = createHub({ pollIntervalMs: 0, services: {} });
  try {
    hub.setLinks({
      lights: [{ id: 'x', link: { service: 'homeassistant', id: 'light.x' } }],
    });
    let emitted = 0;
    assert.equal(await hub.poll(() => { emitted += 1; }), null);
    assert.equal(emitted, 0);
  } finally {
    hub.dispose();
  }
});

test('a stale reading cannot flip a just-commanded light back (ghost flip)', async () => {
  let reported = true; // platform cache still says on after switch-off
  const hub = createHub({
    pollIntervalMs: 0,
    services: {
      homeassistant: {
        ...fakeService('homeassistant', async () => ({ 'light.josep': { online: true, light: { on: reported } } })),
        send: async () => {},
      },
    },
  });
  try {
    hub.setLinks({ lights: [{ id: 'josep', link: { service: 'homeassistant', id: 'light.josep' } }] });
    await hub.command({ kind: 'light', id: 'josep', patch: { on: false } });
    assert.deepEqual((await hub.poll(() => {})).lights, { josep: { on: false } });
    reported = false; // device catches up: agreement clears the hold
    assert.deepEqual((await hub.poll(() => {})).lights, { josep: { on: false } });
    reported = true; // a real later switch-on is reported again
    assert.deepEqual((await hub.poll(() => {})).lights, { josep: { on: true } });
  } finally {
    hub.dispose();
  }
});
