import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  outlineVertices, rectFromPoly, moveVertex, insertVertex, deleteVertex,
  snapPoint, openingEdgeParams, pointOnSide, validatePolygon, polyBounds,
} from '../../web/src/room-geo.js';

const rectRoom = { rect: [1, 2, 4, 3] };
const lRoom = { rects: [[0, 0, 4, 3], [0, 3, 2, 2]] };

test('outlineVertices: rect corners, composite loop, poly copy, pinch rejected', () => {
  assert.deepEqual(outlineVertices(rectRoom), [[1, 2], [5, 2], [5, 5], [1, 5]]);
  assert.deepEqual(outlineVertices(lRoom), [[0, 0], [4, 0], [4, 3], [2, 3], [2, 5], [0, 5]]);
  const poly = [[0, 0], [3, 0], [4, 2], [0, 2]];
  assert.deepEqual(outlineVertices({ poly }), poly);
  assert.equal(outlineVertices({ rects: [[0, 0, 2, 2], [2, 2, 2, 2]] }), null); // pinch corner
  assert.equal(outlineVertices({}), null);
});

test('rectFromPoly only for an exact axis-aligned rectangle', () => {
  assert.deepEqual(rectFromPoly(outlineVertices(rectRoom)), [1, 2, 4, 3]);
  assert.equal(rectFromPoly([[0, 0], [3, 0], [4, 2], [0, 2]]), null); // trapezoid
  assert.equal(rectFromPoly([[0, 0], [2, 0], [2, 2], [1, 2], [0, 2]]), null); // extra point
});

test('move/insert/delete vertex keep a usable polygon or refuse', () => {
  const poly = outlineVertices(rectRoom);
  // Dragging a corner out makes a trapezoid; bounds follow.
  const moved = moveVertex(poly, 1, [6, 1.5]);
  assert.deepEqual(moved[1], [6, 1.5]);
  assert.deepEqual(polyBounds(moved), [1, 1.5, 5, 3.5]);
  // Crossing itself, folding back in a spike, or a side under 5 cm: refused.
  assert.equal(moveVertex(poly, 1, [2, 6]), null);
  assert.equal(moveVertex([[0, 0], [2, 0], [2, 2], [0, 2]], 1, [3, 3]), null);
  assert.equal(moveVertex(poly, 1, [1.02, 2]), null);
  // Insert at a side's midpoint, then drag the new point out into a bay.
  const withPoint = insertVertex(poly, 0);
  assert.equal(withPoint.length, 5);
  assert.deepEqual(withPoint[1], [3, 2]);
  assert.equal(validatePolygon(withPoint), null); // straight-through point is fine
  assert.deepEqual(moveVertex(withPoint, 1, [3, 1])[1], [3, 1]);
  assert.equal(insertVertex([[0, 0], [0.08, 0], [0.08, 2], [0, 2]], 0), null); // side too short
  // Delete down to a triangle, never below.
  const tri = deleteVertex(poly, 0);
  assert.equal(tri.length, 3);
  assert.equal(deleteVertex(tri, 0), null);
  assert.equal(deleteVertex(withPoint, 1).length, 4);
});

test('snapPoint: corners first, then wall lines, guides reported', () => {
  const targets = { xs: [5], zs: [2], points: [[5, 5]] };
  assert.deepEqual(snapPoint([4.95, 5.04], targets, 0.15).point, [5, 5]);
  const lined = snapPoint([5.06, 3.4], targets, 0.15);
  assert.deepEqual(lined.point, [5, 3.4]);
  assert.deepEqual(lined.guides, [{ axis: 'x', c: 5 }]);
  assert.deepEqual(snapPoint([3, 3], targets, 0.15), { point: [3, 3], guides: [] });
});

test('openings follow their wall when points move, appear or go', () => {
  const poly = [[0, 0], [4, 0], [4, 3], [0, 3]];
  const door = { from: [1, 0], to: [2, 0] };
  const ends = openingEdgeParams(poly, door);
  assert.deepEqual(ends, [{ edge: 0, t: 0.25 }, { edge: 0, t: 0.5 }]);
  // Corner dragged: the door keeps its share of the side.
  const moved = moveVertex(poly, 1, [6, 0]);
  assert.deepEqual(pointOnSide(moved, ends[0].edge, ends[0].t), [1.5, 0]);
  assert.deepEqual(pointOnSide(moved, ends[1].edge, ends[1].t), [3, 0]);
  // Diagonal wall (Veramar gallery): params still land on the side.
  const gal = [[3.2, 0.9], [3.95, 2.8], [4.65, 2.8], [4.35, 0.55]];
  const win = { from: pointOnSide(gal, 3, 0.3), to: pointOnSide(gal, 3, 0.7) };
  assert.equal(openingEdgeParams(gal, win)[0].edge, 3);
  assert.equal(openingEdgeParams(poly, { from: [9, 9], to: [10, 9] }), null);
});

test('editor wires vertex handles on desktop and phone, with the safeguard intact', async () => {
  const src = await readFile(new URL('../../web/src/editor/editor.js', import.meta.url), 'utf8');
  assert.match(src, /'data-kind': 'vertex'/);
  assert.match(src, /'data-kind': 'vedge'/);
  assert.match(src, /const handle = kind === 'resize' \|\| kind === 'oend' \|\| kind === 'vertex' \|\| kind === 'vedge';/);
  assert.match(src, /moveVertex\(drag\.poly, drag\.vertex, pt\)/);
  assert.match(src, /snapPoint\(pt, drag\.snap/);
  assert.match(src, /convertToPoly\(sel\.index\)/);
  assert.match(src, /removeVertex\(sel\.index, sel\.vertex\)/);
});
