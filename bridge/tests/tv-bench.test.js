import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// BESTÅ-style TV bench: legs or wall-mounted, doors/drawers/open fronts.
test('tv bench model and options are wired', async () => {
  const furniture = await readFile(new URL('../../web/src/three/furniture.js', import.meta.url), 'utf8');
  assert.match(furniture, /tvBench\(\{ width = 1\.8, color = '#f2f1ed', mount = 'legs', fronts = 'doors', modules \}/);
  assert.match(furniture, /case 'tvBench': return \[w \|\| 1\.8, 0\.42\]/);
  assert.match(furniture, /mount === 'wall' \? 0\.25/);
  const editor = await readFile(new URL('../../web/src/editor/editor.js', import.meta.url), 'utf8');
  assert.match(editor, /tvBench: t\('TV bench \(BESTÅ\)'\)/);
  assert.match(editor, /'sideboard', 'tvBench', 'tv'/);
  assert.match(editor, /#3a2e28/); // black-brown preset
  assert.match(editor, /'wall', t\('Wall-mounted'\)/);
  const agent = await readFile(new URL('../../web/src/agent/plan-edit.js', import.meta.url), 'utf8');
  assert.match(agent, /tvBench: 'IKEA BESTÅ-style TV bench/);
  assert.match(agent, /'mount', 'fronts', 'modules'/);
  const ca = JSON.parse(await readFile(new URL('../../web/src/locales/ca.json', import.meta.url), 'utf8'));
  assert.equal(ca['TV bench (BESTÅ)'], 'Moble de TV (BESTÅ)');
  assert.equal(ca['Wall-mounted'], 'Penjat a la paret');
  assert.equal(ca.Legs, 'Potes');
});
