import test from 'node:test';
import assert from 'node:assert/strict';
import {
  areRoomsConnected,
  mergeRoomRects,
  normalizeRects,
  openingOnInternalSeam,
  pointInRoom,
  pointOnRoomEdge,
  rectBounds,
  roomArea,
  roomEdges,
  roomLabelPoint,
  roomOutlinePath,
  roomRects,
  roomsAreContiguous,
} from '../../web/src/room-geo.js';

test('roomRects and rectBounds handle single and composite rooms', () => {
  const plain = { rect: [1, 2, 3, 4] };
  assert.deepEqual(roomRects(plain), [[1, 2, 3, 4]]);
  const comp = { rect: [0, 0, 5, 5], rects: [[0, 0, 3, 2], [0, 2, 5, 3]] };
  assert.deepEqual(roomRects(comp), [[0, 0, 3, 2], [0, 2, 5, 3]]);
  assert.deepEqual(rectBounds(comp.rects), [0, 0, 5, 5]);
  assert.deepEqual(roomRects({ x: 1, z: 2, w: 4, d: 5 }), [[1, 2, 4, 5]]);
});

test('normalizeRects collapses full-edge neighbors and keeps minimal L-shape', () => {
  // Full-edge side-by-side collapses to 1 rect
  assert.deepEqual(normalizeRects([[0, 0, 3, 4], [3, 0, 2, 4]]), [[0, 0, 5, 4]]);
  // Overlapping rects collapse cleanly
  assert.deepEqual(normalizeRects([[0, 0, 4, 4], [2, 0, 4, 4]]), [[0, 0, 6, 4]]);
  // L-shape produces 2 minimal non-overlapping rects
  const lShape = normalizeRects([[0, 0, 4, 3], [0, 3, 2, 2]]);
  assert.equal(lShape.length, 2);
  assert.equal(roomArea({ rects: lShape }), 4 * 3 + 2 * 2);
});

test('roomEdges cancels internal seams and roomOutlinePath produces closed SVG path', () => {
  const lRoom = { rects: [[0, 0, 4, 3], [0, 3, 2, 2]] };
  const edges = roomEdges(lRoom);
  // An L-shape has exactly 6 outer edges
  assert.equal(edges.length, 6);
  // Internal seam at z=3 from x=0..2 must NOT appear
  assert.equal(edges.some((e) => e.axis === 'x' && e.c === 3 && e.a === 0 && e.b === 2), false);
  // Remaining outer edge at z=3 from x=2..4 MUST appear
  assert.equal(edges.some((e) => e.axis === 'x' && e.c === 3 && e.a === 2 && e.b === 4 && e.inside === -1), true);

  const d = roomOutlinePath(lRoom);
  assert.ok(d.startsWith('M') && d.endsWith('Z'));
  // T-shape and U-shape paths should also close cleanly
  const tRoom = { rects: [[0, 0, 6, 2], [2, 2, 2, 3]] };
  assert.equal(roomEdges(tRoom).length, 8);
  assert.ok(roomOutlinePath(tRoom).endsWith('Z'));
  const uRoom = { rects: [[0, 0, 6, 2], [0, 2, 2, 3], [4, 2, 2, 3]] };
  assert.equal(roomEdges(uRoom).length, 8);
  assert.ok(roomOutlinePath(uRoom).endsWith('Z'));
  // Pinch corner (diagonal touching squares) should produce two valid closed loops
  const pinch = { rects: [[0, 0, 2, 2], [2, 2, 2, 2]] };
  const pinchPath = roomOutlinePath(pinch);
  assert.equal((pinchPath.match(/Z/g) || []).length, 2);
});

test('pointInRoom, pointOnRoomEdge, and roomLabelPoint respect concave shapes', () => {
  const lRoom = { rects: [[0, 0, 6, 3], [0, 3, 2, 2]] };
  assert.equal(pointInRoom(lRoom, [1, 4]), true);
  assert.equal(pointInRoom(lRoom, [4, 4]), false); // concave cutout
  assert.equal(pointOnRoomEdge(lRoom, [4, 3]), true);
  assert.equal(pointOnRoomEdge(lRoom, [1, 3]), false); // internal seam
  const [lx, lz] = roomLabelPoint(lRoom);
  assert.equal(lx, 3);
  assert.equal(lz, 1.5);
  assert.equal(pointInRoom(lRoom, [lx, lz]), true);
});

test('roomsAreContiguous, areRoomsConnected, mergeRoomRects, and openingOnInternalSeam', () => {
  const sala = { id: 'sala', rect: [0, 0, 6.66, 3.62], level: 'main' };
  const raco = { id: 'raco', rect: [0, 3.64, 3.26, 0.69], level: 'main' }; // 2cm rounding gap
  const cornerOnly = { id: 'corner', rect: [6.66, 3.62, 2, 2], level: 'main' };
  const upstairs = { id: 'up', rect: [0, 3.62, 3.26, 0.69], level: 'first' };

  assert.equal(roomsAreContiguous(sala, raco), true);
  assert.equal(roomsAreContiguous(sala, cornerOnly), false);
  assert.equal(roomsAreContiguous(sala, upstairs), false);
  assert.equal(areRoomsConnected([sala, raco]), true);
  assert.equal(areRoomsConnected([sala, cornerOnly]), false);

  // Micro-gap of 0.02m is closed cleanly on merge
  const mergedRects = mergeRoomRects([sala, raco]);
  assert.equal(mergedRects.length, 2);
  const mergedRoom = { id: 'sala', rect: rectBounds(mergedRects), rects: mergedRects };
  assert.equal(roomEdges(mergedRoom).length, 6);

  // Internal door between Sala and Sala (racó) sits on internal seam -> removed
  assert.equal(openingOnInternalSeam({ from: [1.0, 3.62], to: [1.9, 3.62] }, mergedRoom), true);
  // Outer door on Sala's east edge stays
  assert.equal(openingOnInternalSeam({ from: [6.66, 1.0], to: [6.66, 1.9] }, mergedRoom), false);
  // Outer window on Sala's north edge stays
  assert.equal(openingOnInternalSeam({ from: [2.0, 0], to: [3.2, 0] }, mergedRoom), false);
});

test('polygonal rooms: area, point tests, segments, outline, label', async () => {
  const { validatePolygon, roomSegments, isPolyRoom } = await import('../../web/src/room-geo.js');
  const galeria = { poly: [[3.2, 0.09], [4.05, 0.09], [4.35, 0.55], [4.5, 1.2], [4.62, 1.9], [4.65, 2.8], [3.95, 2.8], [3.52, 2.65], [3.52, 0.9], [3.2, 0.9]] };
  assert.equal(isPolyRoom(galeria), true);
  assert.equal(validatePolygon(galeria.poly), null);
  assert.ok(roomArea(galeria) > 2.5 && roomArea(galeria) < 3.2);
  assert.equal(pointInRoom(galeria, [3.85, 1.55]), true);
  assert.equal(pointInRoom(galeria, [4.6, 0.3]), false); // outside the curved facade
  assert.equal(pointOnRoomEdge(galeria, [4.42, 0.88]), true); // on a diagonal side
  assert.ok(roomOutlinePath(galeria).endsWith('Z'));
  const [lx, lz] = roomLabelPoint(galeria);
  assert.equal(pointInRoom(galeria, [lx, lz]), true);
  // Every segment normal points into the room.
  for (const seg of roomSegments(galeria)) {
    const mid = [(seg.from[0] + seg.to[0]) / 2 + seg.normal[0] * 0.05,
      (seg.from[1] + seg.to[1]) / 2 + seg.normal[1] * 0.05];
    assert.equal(pointInRoom(galeria, mid), true, `normal of ${seg.from}->${seg.to}`);
  }
  // Invalid polygons are rejected, never silently drawn.
  assert.ok(validatePolygon([[0, 0], [1, 0]]));
  assert.ok(validatePolygon([[0, 0], [2, 0], [0, 0.01]]));
  assert.ok(validatePolygon([[0, 0], [3, 0], [1, 1], [3, 2], [0, 2], [2, 1]])); // crosses itself
  // Contiguity across a shared diagonal wall.
  const a = { poly: [[0, 0], [2, 0], [3, 2], [0, 2]] };
  const b = { poly: [[2, 0], [4, 0], [4, 2], [3, 2]] };
  assert.equal(roomsAreContiguous(a, b), true);
  assert.equal(roomsAreContiguous(a, { rect: [10, 10, 2, 2] }), false);
});
