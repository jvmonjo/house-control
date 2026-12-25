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

test('built-in wardrobe structure stops short of the wall cap and does not receive shadows', () => {
  // A wardrobe filling its niche exactly used to end coplanar with the
  // 2.6 m wall cap and receive the shadow of the wall it crosses: both
  // flickered while the camera moved, until the shadow map was redrawn
  // at rest. The structure now stops a shadow gap short and does not
  // receive; the doors still do.
  const root = buildFurniture([{ type: 'builtInWardrobe', pos: [0, 0], rot: 0, width: 2.24, doors: 4 }]);
  const structure = [];
  const doors = [];
  root.traverse((o) => {
    if (!o.isMesh) return;
    (o.name === 'wardrobeStructure' ? structure : doors).push(o);
  });
  assert.ok(structure.length >= 7, 'structure pieces are marked');
  const top = Math.max(...structure.map((m) => new THREE.Box3().setFromObject(m).max.y));
  assert.ok(top < 2.6 - 0.005 && top > 2.6 - 0.03, `shadow gap under the ceiling, top ${top}`);
  assert.ok(structure.every((m) => !m.receiveShadow), 'structure does not receive the wall shadow');
  assert.ok(doors.length && doors.every((m) => m.receiveShadow), 'doors still receive shadows');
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

test('rattan terrace set fills its footprints at terrace heights', () => {
  const heights = { rattanEggChair: [0.9, 1.02], rattanPouf: [0.42, 0.5], rattanSideTable: [0.5, 0.56] };
  for (const [type, [lo, hi]] of Object.entries(heights)) {
    const item = { type, pos: [0, 0], rot: 0 };
    const [w, d] = footprint(item);
    const bounds = new THREE.Box3().setFromObject(buildFurniture([item]));
    assert.ok(bounds.max.x - bounds.min.x <= w + 0.02, `${type}: width ${bounds.max.x - bounds.min.x} > ${w}`);
    assert.ok(bounds.max.z - bounds.min.z <= d + 0.02, `${type}: depth ${bounds.max.z - bounds.min.z} > ${d}`);
    assert.ok(bounds.max.y >= lo && bounds.max.y <= hi, `${type}: height ${bounds.max.y}`);
    assert.ok(bounds.min.y >= -0.02, `${type}: stands on the floor, min y ${bounds.min.y}`);
  }
  // The egg chair is open at the front (+z): its shell stays behind the
  // cushion, and the back rises above the sides.
  const chair = buildFurniture([{ type: 'rattanEggChair', pos: [0, 0], rot: 0 }]);
  const bounds = new THREE.Box3().setFromObject(chair);
  assert.ok(bounds.max.z < 0.41, `front within footprint, got ${bounds.max.z}`);
  // Width scales the round pieces, and the plant stays on the table.
  const wide = { type: 'rattanPouf', pos: [0, 0], rot: 0, width: 0.8 };
  const wideBounds = new THREE.Box3().setFromObject(buildFurniture([wide]));
  assert.ok(Math.abs((wideBounds.max.x - wideBounds.min.x) - 0.8) < 0.03, 'pouf width scales');
  const planted = new THREE.Box3().setFromObject(buildFurniture([{ type: 'rattanSideTable', pos: [0, 0], rot: 0, plant: true }]));
  assert.ok(planted.max.y > 0.65 && planted.max.x - planted.min.x <= 0.58, 'plant on the table, within reach of its top');
});

test('bathtub length is editable and fills its footprint', () => {
  for (const width of [undefined, 1.4, 2.0]) {
    const item = { type: 'bathtub', pos: [0, 0], rot: 0, width };
    const [w, d] = footprint(item);
    assert.equal(w, width ?? 1.7);
    const bounds = new THREE.Box3().setFromObject(buildFurniture([item]));
    assert.ok(Math.abs((bounds.max.x - bounds.min.x) - w) < 0.02, `length ${bounds.max.x - bounds.min.x} != ${w}`);
    assert.ok(Math.abs((bounds.max.z - bounds.min.z) - d) < 0.02, `depth ${bounds.max.z - bounds.min.z} != ${d}`);
  }
});
