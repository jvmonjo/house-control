// Pure geometry helpers for rectangular and composite (merged multi-rect) rooms.
// A room has either:
//   - `rect: [x, z, w, d]` (plain rectangular room), or
//   - `rects: [[x, z, w, d], ...]` (irregular composite room) with `rect` set to its bounding box.

export const fix = (v) => Math.round(v * 1000) / 1000;
const mm = (v) => Math.round(v * 1000);

export function roomRects(room) {
  if (!room) return [];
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
  for (const [x, z, w, d] of roomRects(room)) {
    if (px >= x - eps && px <= x + w + eps && pz >= z - eps && pz <= z + d + eps) {
      return true;
    }
  }
  return false;
}

export function pointOnRoomEdge(room, point, eps = 0.02) {
  if (!room || !Array.isArray(point)) return false;
  const [px, pz] = point;
  for (const e of roomEdges(room)) {
    if (e.axis === 'x') {
      if (Math.abs(pz - e.c) <= eps && px >= e.a - eps && px <= e.b + eps) return true;
    } else if (Math.abs(px - e.c) <= eps && pz >= e.a - eps && pz <= e.b + eps) {
      return true;
    }
  }
  return false;
}

export function roomArea(room) {
  const norm = normalizeRects(roomRects(room));
  let sum = 0;
  for (const [, , w, d] of norm) sum += w * d;
  return Math.round(sum * 100) / 100;
}

export function roomLabelPoint(room) {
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
  const ra = roomRects(roomA);
  const rb = roomRects(roomB);
  for (const a of ra) {
    for (const b of rb) {
      if (rectsAreContiguous(a, b, eps)) return true;
    }
  }
  return false;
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
