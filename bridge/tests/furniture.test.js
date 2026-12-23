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
