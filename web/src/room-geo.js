// Pure geometry helpers for rectangular, composite (merged multi-rect) and
// polygonal rooms. A room has either:
//   - `rect: [x, z, w, d]` (plain rectangular room),
//   - `rects: [[x, z, w, d], ...]` (irregular composite room) with `rect` set to its bounding box, or
//   - `poly: [[x, z], ...]` (simple polygon, e.g. a curved facade as a polyline)
//     with `rect` set to its bounding box. Openings may lie on a polygon side
//     at any angle; rectangular rooms keep axis-aligned openings.

export const fix = (v) => Math.round(v * 1000) / 1000;
const mm = (v) => Math.round(v * 1000);

export const isPolyRoom = (room) => Array.isArray(room?.poly) && room.poly.length >= 3;

export function roomPolygon(room) {
  if (isPolyRoom(room)) return room.poly.map(([x, z]) => [x, z]);
  const rects = roomRects(room);
  if (rects.length === 1) {
    const [x, z, w, d] = rects[0];
    return [[x, z], [x + w, z], [x + w, z + d], [x, z + d]];
  }
  return null; // composite rooms: outline comes from roomEdges
}

export function polygonSignedArea(poly) {
  let sum = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const [x1, z1] = poly[i];
    const [x2, z2] = poly[(i + 1) % poly.length];
    sum += x1 * z2 - x2 * z1;
  }
  return sum / 2;
}

function segmentsCross(a, b, c, d) {
  const orient = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  const o1 = orient(a, b, c); const o2 = orient(a, b, d);
  const o3 = orient(c, d, a); const o4 = orient(c, d, b);
  return o1 !== o2 && o3 !== o4 && o1 !== 0 && o3 !== 0;
}

/** Why a polygon is not usable as a room, or null when it is. */
export function validatePolygon(poly) {
  if (!Array.isArray(poly) || poly.length < 3) return 'needs at least 3 points';
  for (const pt of poly) {
    if (!Array.isArray(pt) || pt.length !== 2 || !pt.every(Number.isFinite)) return 'points must be [x, z] numbers';
  }
  const n = poly.length;
  for (let i = 0; i < n; i += 1) {
    const a = poly[i]; const b = poly[(i + 1) % n];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.05) return 'a side is shorter than 5 cm';
  }
  if (Math.abs(polygonSignedArea(poly)) < 0.05) return 'area is too small';
  for (let i = 0; i < n; i += 1) {
    // A side folding back over its neighbour is a spike, not a room corner
    // (a straight-through point, from inserting on a side, stays allowed).
    const prev = poly[(i - 1 + n) % n]; const at = poly[i]; const next = poly[(i + 1) % n];
    const ux = at[0] - prev[0]; const uz = at[1] - prev[1];
    const vx = next[0] - at[0]; const vz = next[1] - at[1];
    if (Math.abs(ux * vz - uz * vx) < 1e-9 && ux * vx + uz * vz < 0) return 'polygon crosses itself';
    for (let j = i + 1; j < n; j += 1) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue; // neighbours share a vertex
      if (segmentsCross(poly[i], poly[(i + 1) % n], poly[j], poly[(j + 1) % n])) return 'polygon crosses itself';
      // A vertex lying on a side it does not belong to pinches the room shut.
      const hit = pointSegment(poly[i], poly[j], poly[(j + 1) % n]);
      if (hit.dist < 1e-6 && hit.t > 0 && hit.t < 1) return 'polygon crosses itself';
    }
  }
  return null;
}

export function polyBounds(poly) {
  const xs = poly.map((p) => p[0]); const zs = poly.map((p) => p[1]);
  const minX = Math.min(...xs); const minZ = Math.min(...zs);
  return [fix(minX), fix(minZ), fix(Math.max(...xs) - minX), fix(Math.max(...zs) - minZ)];
}

/** Distance from point to segment a-b, and where along it (0..1) the closest point sits. */
export function pointSegment(point, a, b) {
  const dx = b[0] - a[0]; const dz = b[1] - a[1];
  const len2 = dx * dx + dz * dz;
  const t = len2 ? Math.min(1, Math.max(0, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / len2)) : 0;
  const px = a[0] + dx * t; const pz = a[1] + dz * t;
  return { dist: Math.hypot(point[0] - px, point[1] - pz), t, point: [px, pz] };
}

/**
 * Every wall of a room as an oriented segment { from, to, normal } with the
 * normal pointing into the room. Rectangular/composite rooms derive theirs
 * from roomEdges; polygonal rooms use their sides, at any angle.
 */
export function roomSegments(room) {
  if (isPolyRoom(room)) {
    const poly = room.poly;
    // In plan coordinates (x right, z down) a positive signed area runs
    // clockwise on screen, so the interior is to the right of each side.
    const cw = polygonSignedArea(poly) > 0;
    return poly.map((from, i) => {
      const to = poly[(i + 1) % poly.length];
      const dx = to[0] - from[0]; const dz = to[1] - from[1];
      const len = Math.hypot(dx, dz) || 1;
      const normal = cw ? [-dz / len, dx / len] : [dz / len, -dx / len];
      return { from: [...from], to: [...to], normal };
    });
  }
  return roomEdges(room).map((e) => {
    if (e.axis === 'x') {
      return e.inside === 1
        ? { from: [e.a, e.c], to: [e.b, e.c], normal: [0, 1] }
        : { from: [e.b, e.c], to: [e.a, e.c], normal: [0, -1] };
    }
    return e.inside === 1
      ? { from: [e.c, e.b], to: [e.c, e.a], normal: [1, 0] }
      : { from: [e.c, e.a], to: [e.c, e.b], normal: [-1, 0] };
  });
}

export function roomRects(room) {
  if (!room) return [];
  if (isPolyRoom(room)) return [polyBounds(room.poly)]; // bounding box only
  if (Array.isArray(room.rects) && room.rects.length > 0) {
    return room.rects.map(([x, z, w, d]) => [x, z, w, d]);
  }
  if (Array.isArray(room.rect) && room.rect.length === 4) {
    return [[room.rect[0], room.rect[1], room.rect[2], room.rect[3]]];
  }
  if (
    Number.isFinite(room.x) &&
    Number.isFinite(room.z) &&
    Number.isFinite(room.w) &&
    Number.isFinite(room.d)
  ) {
    return [[room.x, room.z, room.w, room.d]];
  }
  return [];
}

export function rectBounds(rects) {
  if (!rects || !rects.length) return [0, 0, 0, 0];
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const [x, z, w, d] of rects) {
    if (x < minX) minX = x;
    if (z < minZ) minZ = z;
    if (x + w > maxX) maxX = x + w;
    if (z + d > maxZ) maxZ = z + d;
  }
  return [fix(minX), fix(minZ), fix(maxX - minX), fix(maxZ - minZ)];
}

function buildGrid(rects) {
  const xSet = new Set();
  const zSet = new Set();
  for (const [x, z, w, d] of rects) {
    if (!(w > 0 && d > 0)) continue;
    xSet.add(mm(x));
    xSet.add(mm(x + w));
    zSet.add(mm(z));
    zSet.add(mm(z + d));
  }
  const xs = [...xSet].sort((a, b) => a - b);
  const zs = [...zSet].sort((a, b) => a - b);
  const nx = Math.max(0, xs.length - 1);
  const nz = Math.max(0, zs.length - 1);
  const occ = Array.from({ length: nz }, () => new Uint8Array(nx));

  for (const [x, z, w, d] of rects) {
    if (!(w > 0 && d > 0)) continue;
    const x0 = mm(x);
    const x1 = mm(x + w);
    const z0 = mm(z);
    const z1 = mm(z + d);
    for (let iz = 0; iz < nz; iz += 1) {
      if (zs[iz] < z0 || zs[iz + 1] > z1) continue;
      for (let ix = 0; ix < nx; ix += 1) {
        if (xs[ix] < x0 || xs[ix + 1] > x1) continue;
        occ[iz][ix] = 1;
      }
    }
  }
  return { xs, zs, nx, nz, occ };
}

export function normalizeRects(rects) {
  const valid = (rects || []).filter(
    (r) => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) && r[2] > 1e-4 && r[3] > 1e-4,
  );
  if (!valid.length) return [];
  const { xs, zs, nx, nz, occ } = buildGrid(valid);
  if (!nx || !nz) return [];

  // 1. Merge horizontally contiguous spans on each row.
  const rows = [];
  for (let iz = 0; iz < nz; iz += 1) {
    const spans = [];
    let ix = 0;
    while (ix < nx) {
      if (!occ[iz][ix]) { ix += 1; continue; }
      const start = ix;
      while (ix < nx && occ[iz][ix]) ix += 1;
      spans.push([start, ix]);
    }
    rows.push(spans);
  }

  // 2. Merge vertically adjacent rows with identical horizontal spans.
  const active = new Map(); // "ix0:ix1" -> { ix0, ix1, iz0, iz1 }
  const out = [];
  for (let iz = 0; iz < nz; iz += 1) {
    const present = new Set();
    for (const [ix0, ix1] of rows[iz]) {
      const key = `${ix0}:${ix1}`;
      present.add(key);
      if (active.has(key)) {
        active.get(key).iz1 = iz + 1;
      } else {
        active.set(key, { ix0, ix1, iz0: iz, iz1: iz + 1 });
      }
    }
    for (const [key, box] of [...active.entries()]) {
      if (!present.has(key)) {
        out.push(box);
        active.delete(key);
      }
    }
  }
  for (const box of active.values()) out.push(box);

  return out
    .map(({ ix0, ix1, iz0, iz1 }) => [
      fix(xs[ix0] / 1000),
      fix(zs[iz0] / 1000),
      fix((xs[ix1] - xs[ix0]) / 1000),
      fix((zs[iz1] - zs[iz0]) / 1000),
    ])
    .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

export function roomEdges(room) {
  const rects = roomRects(room);
  if (!rects.length) return [];
  const { xs, zs, nx, nz, occ } = buildGrid(rects);
  if (!nx || !nz) return [];

  const edges = [];

  // Horizontal edges (axis: 'x', constant z = zs[iz]).
  for (let iz = 0; iz <= nz; iz += 1) {
    let cur = null;
    for (let ix = 0; ix < nx; ix += 1) {
      const above = iz > 0 ? occ[iz - 1][ix] : 0;
      const below = iz < nz ? occ[iz][ix] : 0;
      if (above === below) {
        if (cur) { edges.push(cur); cur = null; }
        continue;
      }
      const inside = below ? 1 : -1;
      if (cur && cur.inside === inside && cur.b === xs[ix]) {
        cur.b = xs[ix + 1];
      } else {
        if (cur) edges.push(cur);
        cur = { axis: 'x', c: zs[iz], a: xs[ix], b: xs[ix + 1], inside };
      }
    }
    if (cur) edges.push(cur);
  }

  // Vertical edges (axis: 'z', constant x = xs[ix]).
  for (let ix = 0; ix <= nx; ix += 1) {
    let cur = null;
    for (let iz = 0; iz < nz; iz += 1) {
      const left = ix > 0 ? occ[iz][ix - 1] : 0;
      const right = ix < nx ? occ[iz][ix] : 0;
      if (left === right) {
        if (cur) { edges.push(cur); cur = null; }
        continue;
      }
      const inside = right ? 1 : -1;
      if (cur && cur.inside === inside && cur.b === zs[iz]) {
        cur.b = zs[iz + 1];
      } else {
        if (cur) edges.push(cur);
        cur = { axis: 'z', c: xs[ix], a: zs[iz], b: zs[iz + 1], inside };
      }
    }
    if (cur) edges.push(cur);
  }

  return edges.map((e) => ({
    axis: e.axis,
    c: fix(e.c / 1000),
    a: fix(e.a / 1000),
    b: fix(e.b / 1000),
    inside: e.inside,
  }));
}

export function roomOutlinePath(room) {
  if (isPolyRoom(room)) {
    const poly = room.poly;
    return `M${poly[0][0]} ${poly[0][1]}${poly.slice(1).map(([x, z]) => `L${x} ${z}`).join('')}Z`;
  }
  const edges = roomEdges(room);
  if (!edges.length) return '';

  // Orient every outer edge so the room interior lies to the right of the directed segment
  // in SVG coordinates (x right, z down).
  //   axis 'x', inside +1 (interior south): (a, c) -> (b, c)   dir (+1, 0)
  //   axis 'x', inside -1 (interior north): (b, c) -> (a, c)   dir (-1, 0)
  //   axis 'z', inside +1 (interior east):  (c, b) -> (c, a)   dir (0, -1)
  //   axis 'z', inside -1 (interior west):  (c, a) -> (c, b)   dir (0, +1)
  const dirKey = (dx, dz) => `${dx},${dz}`;
  const rightTurn = {
    '1,0': ['0,1', '1,0', '0,-1'],
    '0,1': ['-1,0', '0,1', '1,0'],
    '-1,0': ['0,-1', '-1,0', '0,1'],
    '0,-1': ['1,0', '0,-1', '-1,0'],
  };

  const ptKey = (x, z) => `${mm(x)},${mm(z)}`;
  const segs = [];
  const byStart = new Map();

  for (const e of edges) {
    let x1; let z1; let x2; let z2; let dx; let dz;
    if (e.axis === 'x' && e.inside === 1) {
      x1 = e.a; z1 = e.c; x2 = e.b; z2 = e.c; dx = 1; dz = 0;
    } else if (e.axis === 'x' && e.inside === -1) {
      x1 = e.b; z1 = e.c; x2 = e.a; z2 = e.c; dx = -1; dz = 0;
    } else if (e.axis === 'z' && e.inside === 1) {
      x1 = e.c; z1 = e.b; x2 = e.c; z2 = e.a; dx = 0; dz = -1;
    } else {
      x1 = e.c; z1 = e.a; x2 = e.c; z2 = e.b; dx = 0; dz = 1;
    }
    const seg = { x1, z1, x2, z2, dx, dz, used: false, start: ptKey(x1, z1), end: ptKey(x2, z2) };
    segs.push(seg);
    if (!byStart.has(seg.start)) byStart.set(seg.start, []);
    byStart.get(seg.start).push(seg);
  }

  const loops = [];
  for (const first of segs) {
    if (first.used) continue;
    const pts = [];
    let cur = first;
    while (cur && !cur.used) {
      cur.used = true;
      pts.push([cur.x1, cur.z1]);
      if (cur.end === first.start) break;
      const candidates = (byStart.get(cur.end) || []).filter((s) => !s.used);
      if (!candidates.length) break;
      if (candidates.length === 1) {
        cur = candidates[0];
      } else {
        const order = rightTurn[dirKey(cur.dx, cur.dz)];
        cur = candidates.sort(
          (a, b) => order.indexOf(dirKey(a.dx, a.dz)) - order.indexOf(dirKey(b.dx, b.dz)),
        )[0];
      }
    }
    if (pts.length >= 3) {
      // Remove collinear mid-points to keep the SVG path crisp.
      const clean = [];
      for (let i = 0; i < pts.length; i += 1) {
        const prev = pts[(i - 1 + pts.length) % pts.length];
        const p = pts[i];
        const next = pts[(i + 1) % pts.length];
        const sameX = Math.abs(prev[0] - p[0]) < 1e-6 && Math.abs(p[0] - next[0]) < 1e-6;
        const sameZ = Math.abs(prev[1] - p[1]) < 1e-6 && Math.abs(p[1] - next[1]) < 1e-6;
        if (!sameX && !sameZ) clean.push(p);
      }
      if (clean.length >= 3) {
        loops.push(`M${clean[0][0]} ${clean[0][1]}${clean.slice(1).map(([x, z]) => `L${x} ${z}`).join('')}Z`);
      }
    }
  }
  return loops.join('');
}

export function pointInRoom(room, point, eps = 0) {
  if (!room || !Array.isArray(point)) return false;
  const [px, pz] = point;
  if (isPolyRoom(room)) {
    const poly = room.poly;
    if (eps !== 0 && poly.some((a, i) => pointSegment(point, a, poly[(i + 1) % poly.length]).dist <= Math.abs(eps))) {
      return eps > 0;
    }
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
      const [xi, zi] = poly[i]; const [xj, zj] = poly[j];
      if ((zi > pz) !== (zj > pz) && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) inside = !inside;
    }
    return inside;
  }
  for (const [x, z, w, d] of roomRects(room)) {
    if (px >= x - eps && px <= x + w + eps && pz >= z - eps && pz <= z + d + eps) {
      return true;
    }
  }
  return false;
}

export function pointOnRoomEdge(room, point, eps = 0.02) {
  if (!room || !Array.isArray(point)) return false;
  return roomSegments(room).some((seg) => pointSegment(point, seg.from, seg.to).dist <= eps);
}

export function roomArea(room) {
  if (isPolyRoom(room)) return Math.round(Math.abs(polygonSignedArea(room.poly)) * 100) / 100;
  const norm = normalizeRects(roomRects(room));
  let sum = 0;
  for (const [, , w, d] of norm) sum += w * d;
  return Math.round(sum * 100) / 100;
}

export function roomLabelPoint(room) {
  if (isPolyRoom(room)) {
    const poly = room.poly;
    const area = polygonSignedArea(poly);
    let cx = 0; let cz = 0;
    for (let i = 0; i < poly.length; i += 1) {
      const [x1, z1] = poly[i]; const [x2, z2] = poly[(i + 1) % poly.length];
      const cross = x1 * z2 - x2 * z1;
      cx += (x1 + x2) * cross; cz += (z1 + z2) * cross;
    }
    const centroid = [fix(cx / (6 * area)), fix(cz / (6 * area))];
    if (pointInRoom(room, centroid)) return centroid;
    // Concave polygon: the inside point of a coarse grid farthest from the walls.
    const [bx, bz, bw, bd] = polyBounds(poly);
    let best = centroid; let bestDist = -1;
    for (let ix = 0; ix <= 10; ix += 1) for (let iz = 0; iz <= 10; iz += 1) {
      const pt = [bx + (bw * ix) / 10, bz + (bd * iz) / 10];
      if (!pointInRoom(room, pt)) continue;
      const dist = Math.min(...poly.map((a, i) => pointSegment(pt, a, poly[(i + 1) % poly.length]).dist));
      if (dist > bestDist) { bestDist = dist; best = [fix(pt[0]), fix(pt[1])]; }
    }
    return best;
  }
  const rects = roomRects(room);
  if (!rects.length) return [0, 0];
  let best = rects[0];
  let bestArea = best[2] * best[3];
  for (let i = 1; i < rects.length; i += 1) {
    const a = rects[i][2] * rects[i][3];
    if (a > bestArea) { best = rects[i]; bestArea = a; }
  }
  return [fix(best[0] + best[2] / 2), fix(best[1] + best[3] / 2)];
}

function rectsAreContiguous(a, b, eps = 0.06) {
  const [ax0, az0, aw, ad] = a;
  const [bx0, bz0, bw, bd] = b;
  const ax1 = ax0 + aw;
  const az1 = az0 + ad;
  const bx1 = bx0 + bw;
  const bz1 = bz0 + bd;

  const ovX = Math.min(ax1, bx1) - Math.max(ax0, bx0);
  const ovZ = Math.min(az1, bz1) - Math.max(az0, bz0);

  // 2D overlap
  if (ovX > 0.01 && ovZ > 0.01) return true;
  // Shared vertical edge (or tiny gap) with overlapping Z span
  if (ovZ > 0.01 && (Math.abs(ax1 - bx0) <= eps || Math.abs(bx1 - ax0) <= eps)) return true;
  // Shared horizontal edge (or tiny gap) with overlapping X span
  if (ovX > 0.01 && (Math.abs(az1 - bz0) <= eps || Math.abs(bz1 - az0) <= eps)) return true;
  return false;
}

export function roomsAreContiguous(roomA, roomB, eps = 0.06) {
  if (!roomA || !roomB || roomA === roomB) return false;
  if (roomA.level != null && roomB.level != null && roomA.level !== roomB.level) return false;
  if (!isPolyRoom(roomA) && !isPolyRoom(roomB)) {
    for (const a of roomRects(roomA)) {
      for (const b of roomRects(roomB)) {
        if (rectsAreContiguous(a, b, eps)) return true;
      }
    }
    return false;
  }
  // Polygonal rooms are contiguous when they share a collinear wall stretch,
  // or overlap.
  for (const sa of roomSegments(roomA)) {
    for (const sb of roomSegments(roomB)) {
      const dax = sa.to[0] - sa.from[0]; const daz = sa.to[1] - sa.from[1];
      const dbx = sb.to[0] - sb.from[0]; const dbz = sb.to[1] - sb.from[1];
      const la = Math.hypot(dax, daz); const lb = Math.hypot(dbx, dbz);
      if (Math.abs((dax * dbz - daz * dbx) / (la * lb)) > 0.01) continue; // not parallel
      if (pointSegment(sb.from, sa.from, sa.to).dist > eps) continue; // not the same line
      const t = (pt) => ((pt[0] - sa.from[0]) * dax + (pt[1] - sa.from[1]) * daz) / la;
      const overlap = Math.min(la, Math.max(t(sb.from), t(sb.to))) - Math.max(0, Math.min(t(sb.from), t(sb.to)));
      if (overlap > 0.01) return true;
    }
  }
  return roomPolygon(roomA)?.some((pt) => pointInRoom(roomB, pt, -0.01))
    || roomPolygon(roomB)?.some((pt) => pointInRoom(roomA, pt, -0.01)) || false;
}

export function areRoomsConnected(rooms, eps = 0.06) {
  if (!Array.isArray(rooms) || rooms.length < 2) return false;
  const visited = new Set([0]);
  const queue = [0];
  while (queue.length) {
    const cur = queue.shift();
    for (let j = 0; j < rooms.length; j += 1) {
      if (visited.has(j)) continue;
      if (roomsAreContiguous(rooms[cur], rooms[j], eps)) {
        visited.add(j);
        queue.push(j);
      }
    }
  }
  return visited.size === rooms.length;
}

export function mergeRoomRects(rooms, eps = 0.06) {
  const groups = (rooms || []).map((r) => roomRects(r).map((rect) => [...rect]));
  // Close microscopic gaps (0 < gap <= eps) between touching sub-rects from different rooms
  // so no sliver wall remains after merging.
  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) {
      for (const a of groups[i]) {
        for (const b of groups[j]) {
          const ovX = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
          const ovZ = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
          if (ovZ > 0.01) {
            const gapRight = b[0] - (a[0] + a[2]);
            if (gapRight > 0 && gapRight <= eps) {
              a[2] = fix(b[0] - a[0]);
            }
            const gapLeft = a[0] - (b[0] + b[2]);
            if (gapLeft > 0 && gapLeft <= eps) {
              b[2] = fix(a[0] - b[0]);
            }
          }
          if (ovX > 0.01) {
            const gapDown = b[1] - (a[1] + a[3]);
            if (gapDown > 0 && gapDown <= eps) {
              a[3] = fix(b[1] - a[1]);
            }
            const gapUp = a[1] - (b[1] + b[3]);
            if (gapUp > 0 && gapUp <= eps) {
              b[3] = fix(a[1] - b[1]);
            }
          }
        }
      }
    }
  }
  return normalizeRects(groups.flat());
}

export function openingOnInternalSeam(opening, mergedRoom, eps = 0.03) {
  if (!opening || !Array.isArray(opening.from) || !Array.isArray(opening.to)) return false;
  const mid = [(opening.from[0] + opening.to[0]) / 2, (opening.from[1] + opening.to[1]) / 2];
  return (
    pointInRoom(mergedRoom, opening.from, eps) &&
    pointInRoom(mergedRoom, opening.to, eps) &&
    pointInRoom(mergedRoom, mid, eps) &&
    !pointOnRoomEdge(mergedRoom, mid, eps)
  );
}

/* ---------- editing a room's points (phase 2) ---------- */

/**
 * The room's outline as editable vertices: a poly room's points, a plain
 * rect's corners, or a composite room's outer loop (null when the outline
 * is not one simple loop — holes, pinch corners — so it cannot become poly).
 */
export function outlineVertices(room) {
  if (isPolyRoom(room)) return room.poly.map(([x, z]) => [x, z]);
  const rects = roomRects(room);
  if (rects.length === 1) {
    const [x, z, w, d] = rects[0];
    return [[x, z], [x + w, z], [x + w, z + d], [x, z + d]];
  }
  if (!rects.length) return null;
  // Trace the directed outer edges (interior to the right, as roomOutlinePath).
  const segs = roomSegments(room).map((s) => ({ from: s.from, to: s.to, used: false }));
  const key = ([x, z]) => `${mm(x)},${mm(z)}`;
  const byStart = new Map();
  for (const s of segs) {
    if (!byStart.has(key(s.from))) byStart.set(key(s.from), []);
    byStart.get(key(s.from)).push(s);
  }
  const loops = [];
  for (const first of segs) {
    if (first.used) continue;
    const pts = [];
    let cur = first;
    while (cur && !cur.used) {
      cur.used = true;
      pts.push([...cur.from]);
      if (key(cur.to) === key(first.from)) break;
      const next = (byStart.get(key(cur.to)) || []).filter((s) => !s.used);
      if (next.length !== 1) { cur = null; break; } // pinch corner: not one simple loop
      cur = next[0];
    }
    if (!cur || pts.length < 3) return null;
    loops.push(pts);
  }
  if (loops.length !== 1) return null;
  // Drop collinear mid-points: they are not corners worth grabbing.
  const pts = loops[0];
  const clean = pts.filter((p, i) => {
    const prev = pts[(i - 1 + pts.length) % pts.length];
    const next = pts[(i + 1) % pts.length];
    const cross = (p[0] - prev[0]) * (next[1] - p[1]) - (p[1] - prev[1]) * (next[0] - p[0]);
    return Math.abs(cross) > 1e-9;
  });
  return clean.length >= 3 && !validatePolygon(clean) ? clean : null;
}

/** The rect a polygon is, when it is exactly an axis-aligned rectangle, else null. */
export function rectFromPoly(poly) {
  if (!Array.isArray(poly) || poly.length !== 4) return null;
  const [x, z, w, d] = polyBounds(poly);
  if (!(w > 0 && d > 0)) return null;
  const corners = new Set(poly.map(([px, pz]) => `${mm(px)},${mm(pz)}`));
  const want = [[x, z], [x + w, z], [x + w, z + d], [x, z + d]];
  return want.every(([px, pz]) => corners.has(`${mm(px)},${mm(pz)}`)) ? [x, z, w, d] : null;
}

const usable = (poly) => (validatePolygon(poly) ? null : poly.map(([x, z]) => [fix(x), fix(z)]));

/** Poly with vertex `i` moved to `pt`, or null when that shape is not a usable room. */
export function moveVertex(poly, i, pt) {
  if (!Array.isArray(poly) || !poly[i] || !Array.isArray(pt)) return null;
  return usable(poly.map((p, j) => (j === i ? [pt[0], pt[1]] : [...p])));
}

/**
 * Poly with a point inserted on side `edge` (from vertex `edge` to the next),
 * at `pt` or the side's midpoint. Null when a resulting side would be too
 * short or the shape unusable.
 */
export function insertVertex(poly, edge, pt = null) {
  if (!Array.isArray(poly) || poly.length < 3) return null;
  const a = poly[edge % poly.length];
  const b = poly[(edge + 1) % poly.length];
  if (!a || !b) return null;
  const at = pt || [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const next = [...poly.slice(0, edge + 1).map((p) => [...p]), [at[0], at[1]], ...poly.slice(edge + 1).map((p) => [...p])];
  return usable(next);
}

/** Poly with vertex `i` removed, or null when fewer than 3 would remain or it turns unusable. */
export function deleteVertex(poly, i) {
  if (!Array.isArray(poly) || poly.length <= 3 || !poly[i]) return null;
  return usable(poly.filter((_, j) => j !== i).map((p) => [...p]));
}

/**
 * Where a dragged point lands: snapped onto another room's vertex when one
 * is within `reach`, else onto the nearest vertical/horizontal wall lines,
 * else as given. Returns the point and the guide lines to draw.
 */
export function snapPoint(pt, { xs = [], zs = [], points = [] } = {}, reach = 0.15) {
  let best = null;
  for (const p of points) {
    const d = Math.hypot(p[0] - pt[0], p[1] - pt[1]);
    if (d <= reach && (!best || d < best.d)) best = { d, p };
  }
  if (best) {
    return { point: [fix(best.p[0]), fix(best.p[1])], guides: [{ axis: 'x', c: best.p[0] }, { axis: 'z', c: best.p[1] }] };
  }
  const guides = [];
  let [x, z] = pt;
  const line = (v, list, axis) => {
    let hit = null;
    for (const c of list) if (Math.abs(c - v) <= reach && (!hit || Math.abs(c - v) < Math.abs(hit - v))) hit = c;
    if (hit != null) guides.push({ axis, c: hit });
    return hit ?? v;
  };
  x = line(x, xs, 'x');
  z = line(z, zs, 'z');
  return { point: [fix(x), fix(z)], guides };
}

/**
 * Where each end of an opening sits on a polygon's sides: [{edge, t}, …]
 * (t along the side), or null when an end is not on any side (within 2 cm).
 * Lets doors/windows follow their wall when its points are edited.
 */
export function openingEdgeParams(poly, opening) {
  if (!Array.isArray(poly) || !opening) return null;
  const ends = [opening.from, opening.to].map((pt) => {
    let best = null;
    for (let edge = 0; edge < poly.length; edge += 1) {
      const hit = pointSegment(pt, poly[edge], poly[(edge + 1) % poly.length]);
      if (hit.dist <= 0.02 && (!best || hit.dist < best.dist)) best = { edge, t: hit.t, dist: hit.dist };
    }
    return best && { edge: best.edge, t: best.t };
  });
  return ends.every(Boolean) ? ends : null;
}

/** The point at parameter `t` along side `edge` of a polygon. */
export function pointOnSide(poly, edge, t) {
  const a = poly[edge % poly.length];
  const b = poly[(edge + 1) % poly.length];
  return [fix(a[0] + (b[0] - a[0]) * t), fix(a[1] + (b[1] - a[1]) * t)];
}
