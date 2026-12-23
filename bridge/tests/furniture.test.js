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

test('built-in wardrobe sinks to a curb in front of its room, stands full at the back', () => {
  // Doors face -z (rot 180), back against the +z wall, as in Veramar's main
  // bedroom: a camera on the +z side sees its back, in front of the room.
  const item = { type: 'builtInWardrobe', pos: [0, 0], rot: 180, width: 2.24, doors: 4 };
  const root = buildFurniture([item]);
  const top = () => new THREE.Box3().setFromObject(root).max.y;

  root.userData.cutawayView(0, 1);
  assert.ok(Math.abs(top() - 0.14) < 0.02, `cut to the wall curb, got ${top()}`);

  // Orbit to the front: it rises again over the wall timing, not at once.
  root.userData.cutawayView(0, -1);
  assert.equal(root.userData.cutawayUpdate(0.14), 'moving');
  assert.ok(top() > 0.14 && top() < 2.6, `half-risen, got ${top()}`);
  assert.equal(root.userData.cutawayUpdate(0.14), 'stopped');
  assert.ok(Math.abs(top() - 2.6) < 0.08, `full height at the back, got ${top()}`);
  assert.equal(root.userData.cutawayUpdate(0.14), null);

  // Hysteresis, like the walls: just past square-on it keeps its mind.
  root.userData.cutawayView(0.99, 0.17);
  assert.equal(root.userData.cutawayUpdate(1), null);
  assert.ok(Math.abs(top() - 2.6) < 0.08, 'still standing inside the band');
  root.userData.cutawayView(0.97, 0.25);
  assert.equal(root.userData.cutawayUpdate(1), 'stopped');
  assert.ok(Math.abs(top() - 0.14) < 0.02, 'sinks once clearly facing the camera');
});
