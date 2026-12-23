import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../../web/node_modules/three/build/three.module.js';
import { buildFurniture, footprint } from '../../web/src/three/furniture.js';

test('chaise sofa model fills its editor footprint exactly', () => {
  for (const type of ['sofaChaiseLeft', 'sofaChaiseRight']) {
    const item = { type, pos: [0, 0], rot: 0, width: 2.65 };
    const [w, d] = footprint(item);
    const bounds = new THREE.Box3().setFromObject(buildFurniture([item]));
    const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.01, `${type}: ${actual} != ${expected}`);
    near(bounds.min.x, -w / 2);
    near(bounds.max.x, w / 2);
    near(bounds.min.z, -d / 2);
    near(bounds.max.z, d / 2);
  }
});

test('built-in wardrobe fills its footprint and reaches the ceiling', () => {
  for (const style of ['hinged', 'sliding']) {
    const item = { type: 'builtInWardrobe', pos: [0, 0], rot: 0, width: 2.1, doors: 4, style };
    const [w, d] = footprint(item);
    const bounds = new THREE.Box3().setFromObject(buildFurniture([item]));
    assert.ok(Math.abs(bounds.max.y - 2.6) < 0.08, `${style}: height ${bounds.max.y}`);
    assert.ok(bounds.max.x - bounds.min.x <= w + 0.12, `${style}: trim only just past the width`);
    assert.ok(bounds.max.z - bounds.min.z <= d + 0.04, `${style}: depth ${bounds.max.z - bounds.min.z}`);
    assert.ok(bounds.min.z >= -d / 2 - 0.01, `${style}: back on the wall line`);
  }
});
