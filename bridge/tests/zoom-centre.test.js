import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const world = readFileSync(new URL('../../web/src/three/world.js', import.meta.url), 'utf8');

test('detail zoom centres on the object at its own height, sized by footprint', () => {
  assert.match(world, /homepodMini: 0\.09/);
  assert.match(world, /baseY \+ hgt \/ 2/);
  assert.match(world, /footprint\(item\)/);
  assert.match(world, /spanObj = clamp\(Math\.max\(fp\[0\], fp\[1\], hgt\) \* 2\.2, 0\.38, 2\.4\)/);
  assert.doesNotMatch(world, /new THREE\.Vector3\(p\.x, y \+ 0\.9, p\.z\), new THREE\.Vector3\(2\.2, 1\.8, 2\.2\)/);
});

const main = readFileSync(new URL('../../web/src/main.js', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../../web/src/ui/panel.js', import.meta.url), 'utf8');

test('an overlaying detail sheet counts as bottom inset so the object centres above it', () => {
  assert.match(panel, /get sheetInset\(\) \{ return ui\.sheet && ui\.controlsHidden \? sheet\.offsetHeight : 0; \}/);
  assert.match(main, /const sheetInset = panel\.sheetInset \|\| 0;/);
  assert.match(main, /observe\(panel\.sheet\)/);
});
