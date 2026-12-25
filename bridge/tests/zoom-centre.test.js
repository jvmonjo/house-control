import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const world = readFileSync(new URL('../../web/src/three/world.js', import.meta.url), 'utf8');

test('detail zoom centres on the object at its own height, sized by footprint', () => {
  assert.match(world, /homepodMini: 0\.09/);
  assert.match(world, /baseY \+ hgt \/ 2/);
  assert.match(world, /footprint\(item\)/);
  assert.match(world, /spanObj = clamp\(Math\.max\(fp\[0\], fp\[1\], hgt\) \* 3\.4, 0\.85, 2\.4\)/);
  assert.doesNotMatch(world, /new THREE\.Vector3\(p\.x, y \+ 0\.9, p\.z\), new THREE\.Vector3\(2\.2, 1\.8, 2\.2\)/);
});
