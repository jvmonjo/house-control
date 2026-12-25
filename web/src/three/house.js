// Turns the rooms + openings of a plan into floors, walls and windows.
import * as THREE from 'three';
import { box, mat, at, floorMesh } from './kit.js';
import { SLAB } from '../config.js';
import { roomSegments, roomRects } from '../room-geo.js';

const EXT_T = 0.2;   // exterior wall thickness
const INT_T = 0.1;   // interior wall thickness
const CURB = 0.14;   // height of the cut-away walls on the camera side
const EPS = 1e-4;
const NEAR = 0.15;   // how squarely an outer wall must face the camera to be cut away
const NEAR_BAND = 0.05; // ...and how far past that before it changes its mind
const WALL_TIME = 0.28; // seconds for a wall to sink or rise

const key = (v) => Math.round(v * 1000);

// Splits every room wall into segments, classifying each as exterior /
// interior and attaching the opening (door, window, ...) that covers it.
// Walls are grouped by the infinite line they lie on (direction + signed
// distance), so a diagonal facade wall works like an axis-aligned one.
// Coordinates along a line are `u` (metres along its canonical direction);
// `pointAt(u)` turns one back into plan coordinates.
function wallSegments(config) {
  const lines = new Map();
  const lineFor = (from, to) => {
    let dx = to[0] - from[0]; let dz = to[1] - from[1];
    const len = Math.hypot(dx, dz);
    if (!len) return null;
    dx /= len; dz /= len;
    // Canonical direction, so the same line groups together either way round.
    if (dx < -1e-9 || (Math.abs(dx) <= 1e-9 && dz < 0)) { dx = -dx; dz = -dz; }
    const nx = -dz; const nz = dx; // canonical normal
    const c = nx * from[0] + nz * from[1];
    const k = `${key(dx)},${key(dz)}:${key(c)}`;
    if (!lines.has(k)) {
      lines.set(k, {
        dir: [dx, dz], normal: [nx, nz], c, edges: [], openings: [],
        pointAt: (u) => [dx * u + nx * c, dz * u + nz * c],
      });
    }
    return lines.get(k);
  };
  const uOf = (line, pt) => line.dir[0] * pt[0] + line.dir[1] * pt[1];

  for (const r of config.rooms) {
    for (const seg of roomSegments(r)) {
      const line = lineFor(seg.from, seg.to);
      if (!line) continue;
      const ua = uOf(line, seg.from); const ub = uOf(line, seg.to);
      line.edges.push({
        a: Math.min(ua, ub), b: Math.max(ua, ub),
        normal: seg.normal, // into this room
      });
    }
  }
  for (const o of config.openings) {
    // The opening must lie on a wall line: parallel to it and within 2 cm.
    let placed = false;
    for (const line of lines.values()) {
      const dx = o.to[0] - o.from[0]; const dz = o.to[1] - o.from[1];
      const len = Math.hypot(dx, dz);
      if (!len) continue;
      if (Math.abs((dx * line.dir[1] - dz * line.dir[0]) / len) > 0.02) continue;
      if (Math.abs(line.normal[0] * o.from[0] + line.normal[1] * o.from[1] - line.c) > 0.02) continue;
      const ua = uOf(line, o.from); const ub = uOf(line, o.to);
      line.openings.push({ ...o, a: Math.min(ua, ub), b: Math.max(ua, ub) });
      placed = true;
      break;
    }
    if (!placed) continue; // opening that is not on any wall: ignore
  }

  const segments = [];
  for (const line of lines.values()) {
    const pts = [...new Set([...line.edges, ...line.openings].flatMap((e) => [key(e.a), key(e.b)]))]
      .sort((p, q) => p - q).map((p) => p / 1000);
    const run = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const mid = (pts[i] + pts[i + 1]) / 2;
      const covering = line.edges.filter((e) => e.a < mid && mid < e.b);
      if (!covering.length) continue;
      const seg = {
        dir: line.dir, pointAt: line.pointAt, a: pts[i], b: pts[i + 1],
        kind: covering.length > 1 ? 'interior' : 'exterior',
        normal: covering[0].normal, // into the (first) room behind the wall
        opening: line.openings.find((o) => o.a < mid && mid < o.b) || null,
      };
      const prev = run[run.length - 1];
      if (prev && Math.abs(prev.b - seg.a) < EPS && prev.kind === seg.kind
        && prev.normal === seg.normal && prev.opening === seg.opening) prev.b = seg.b;
      else run.push(seg);
    }
    // Free ends get a small extension so corners close up.
    run.forEach((seg, i) => {
      seg.freeA = !(run[i - 1] && Math.abs(run[i - 1].b - seg.a) < EPS);
      seg.freeB = !(run[i + 1] && Math.abs(run[i + 1].a - seg.b) < EPS);
    });
    segments.push(...run);
  }
  return segments;
}

// One floor of the home, standing on y = 0: `level` is one of config.levels. The lowest
// stands on a plinth; a floor above it rests on a slab under each of its rooms.
// The outer walls facing the camera sink to a curb so the rooms stay in view: `view()` says
// where the camera is, `update()` moves the walls and reports when they have stopped.
export function buildHouse(config, level = config.levels[0]) {
  const group = new THREE.Group();
  const floors = [];
  const H = level.wallHeight;
  const Hi = Math.min(config.interiorWallHeight, H);
  const rooms = config.rooms.filter((r) => r.level === level.id);
  const openings = config.openings.filter((o) => o.level === level.id);
  const { minX, minZ, maxX, maxZ } = level.bounds;

  if (level.elevation === 0) {
    // Plinth the model stands on.
    const plinth = box(maxX - minX + 0.7, 0.3, maxZ - minZ + 0.7, mat('#141927', { rough: 0.9 }), { r: 0.12 });
    at(plinth, (minX + maxX) / 2, -0.305, (minZ + maxZ) / 2);
    plinth.receiveShadow = true;
    group.add(plinth);
  } else {
    const slab = mat('#1d2232', { rough: 0.9 });
    for (const r of rooms) {
      for (const [rx, rz, rw, rd] of roomRects(r)) {
        const s = box(rw + EXT_T, SLAB - 0.01, rd + EXT_T, slab, { r: 0 });
        at(s, rx + rw / 2, -SLAB, rz + rd / 2);
        s.receiveShadow = true;
        group.add(s);
      }
    }
  }

  for (const room of rooms) {
    const floor = floorMesh(room, room.floor, room.floorColor);
    floor.userData = { kind: 'room', id: room.id };
    floors.push(floor);
    group.add(floor);
  }

  const wallBody = mat('#e7e3db', { rough: 0.95 });
  const wallCap = mat('#262b3a', { rough: 0.8 });
  const wallMats = [wallBody, wallBody, wallCap, wallBody, wallBody, wallBody];
  const blocker = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
  const glass = new THREE.MeshStandardMaterial({
    color: '#9cc0ff', roughness: 0.08, transparent: true, opacity: 0.22,
    emissive: '#3d5fae', emissiveIntensity: 0.5,
  });
  const frame = mat('#2c3142', { rough: 0.6 });

  // A wall piece running from a..b along its line, between heights y0..y1.
  const piece = (s, a, b, y0, y1, t, materials = wallMats, parent = group) => {
    const len = b - a;
    // A glazed door carrying a blind stands full height like a window, so
    // the blind travel reads correctly; other interior doors are cut low
    // with the interior walls for the camera.
    const doorFullHeight = exterior || (o.type === 'door' && o.glass && o.blinds > 0);
    const doorHeight = doorFullHeight ? Math.min(2.08, H - 0.04) : Hi;
    const m = new THREE.Mesh(new THREE.BoxGeometry(len, y1 - y0, t), materials);
    const [mx, mz] = s.pointAt((a + b) / 2);
    m.position.set(mx, (y0 + y1) / 2, mz);
    m.rotation.y = -Math.atan2(s.dir[1], s.dir[0]);
    m.castShadow = m.receiveShadow = true;
    parent.add(m);
    return m;
  };

  // The four sides of the floor, each with its outer walls standing and cut away.
  const sides = new Map();
  const sideOf = (nx, nz) => {
    const k = `${Math.round(nx * 100) / 100},${Math.round(nz * 100) / 100}`;
    if (!sides.has(k)) {
      const side = { nx, nz, tall: new THREE.Group(), curb: new THREE.Group(), near: null, up: 1, decor: [], snow: [] };
      group.add(side.tall, side.curb);
      sides.set(k, side);
    }
    return sides.get(k);
  };

  /* ---------- opening states ----------
     A door gets a leaf, a window an opening sash, and a window with `blind: true`
     a slatted shutter on its outer face. The state is only ever *shown*: a sensor
     (real or simulated) says open/closed and the leaf/sash animates to match;
     nothing here opens a door or a window. A blind is the opposite: it is driven
     from the UI, so its position is a target the slats travel towards. */
  const openingUnits = new Map();
  const doorLeafMat = mat('#a9744f', { rough: 0.7 });
  const doorPanelMat = mat('#96653f', { rough: 0.75 });
  const blindMat = mat('#d7dde8', { rough: 0.55, metal: 0.25, emissive: '#39445c', emissiveIntensity: 0.45 });
  const handleMat = mat('#d9b878', { rough: 0.35, metal: 0.7 });
  const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

  // The opening itself (leaf/sash, blinds, bead) stands in the house group, not
  // in the wall's side group: when a camera-facing wall sinks to a curb, the
  // window or door in it stays visible and tappable instead of vanishing with
  // the wall. Only its jambs sink with the wall.
  function buildOpening(s, parent, exterior) {
    const o = s.opening;
    if (!o || openingUnits.has(o.id)) return openingUnits.get(o?.id);
    const a = o.a; const b = o.b;
    const len = b - a;
    // Local frame: +x runs from the hinge along the leaf/sash, +z points into
    // the room (the wall segment's inward normal), at whatever angle the
    // wall runs. The hinge is the end the local +x points away from.
    const inward = s.normal;
    const base = Math.atan2(inward[0], inward[1]);
    const dir = [Math.cos(base), -Math.sin(base)];
    const hinge = (dir[0] * (o.to[0] - o.from[0]) + dir[1] * (o.to[1] - o.from[1])) >= 0 ? o.from : o.to;
    const pivot = new THREE.Group();
    pivot.position.set(hinge[0], 0, hinge[1]);
    pivot.rotation.y = base;
    group.add(pivot);

    const unit = {
      id: o.id, type: o.type, pivot, base,
      swing: o.type === 'door' ? 1.85 : 1.15,
      openPos: [o.open ? 1 : 0, 0], targetOpen: [o.open ? 1 : 0, 0], anims: [null, null],
      blindPos: [o.blindPos || 0, o.blindPos2 || 0],
      targetBlinds: [o.blindPos || 0, o.blindPos2 || 0],
      curtains: [], sash2: null, sill: o.type === 'door' ? 0.02 : o.sill, head: o.type === 'door' ? doorHeight : o.head, known: true, known2: true, hit: null, bead: null,
    };

    const addBox = (group, w, h, d, material, x, y, z) => {
      const m = box(w, h, d, material, { r: 0.008 });
      at(m, x, y, z);
      m.castShadow = m.receiveShadow = true;
      group.add(m);
      return m;
    };

    // Slatted shutter(s) on the outer face, driven from the UI by position:
    // one curtain over the whole width, or two half-width curtains. Windows
    // and glazed doors share it; top/bottom are the drop's ends.
    const buildBlinds = (top, bottom) => {
      const blindCount = o.blinds === 2 ? 2 : o.blinds === 1 ? 1 : 0;
      if (!blindCount) return;
      const blindGroup = new THREE.Group();
      blindGroup.position.copy(pivot.position);
      blindGroup.rotation.y = base;
      group.add(blindGroup);
      const zOut = -(((exterior ? EXT_T : INT_T)) / 2 + 0.045);
      addBox(blindGroup, len + 0.08, 0.1, 0.1, frame, len / 2, top - 0.01, zOut);
      const step = 0.085;
      const count = Math.ceil((top - bottom) / step);
      for (let c = 0; c < blindCount; c++) {
        const w = len / blindCount;
        const cx = w * c + w / 2;
        const curtain = { slats: [], bottomBar: null };
        for (let i = 0; i < count; i++) {
          const slat = addBox(blindGroup, w - 0.03, 0.072, 0.028, blindMat, cx, top - 0.075 - i * step, zOut);
          curtain.slats.push(slat);
        }
        curtain.bottomBar = addBox(blindGroup, w - 0.01, 0.05, 0.04, frame, cx, top - 0.05, zOut);
        unit.curtains.push(curtain);
      }
    };

    if (o.type === 'door') {
      const height = doorHeight;
      const panes = o.panes === 2 ? 2 : 1;
      const leafW = len / panes;
      const leafMat = o.color ? mat(o.color, { rough: 0.7 }) : doorLeafMat;
      const panelMat = o.color
        ? mat(`#${new THREE.Color(o.color).multiplyScalar(0.82).getHexString()}`, { rough: 0.75 })
        : doorPanelMat;
      // One leaf per pane, hinged at its outer jamb; a double door's second
      // leaf hangs from the far jamb and swings the other way, like a window.
      const buildLeaf = (group, dir) => {
        let hit;
        if (o.glass) {
          // Glazed leaf: coloured frame around a see-through glass panel.
          hit = addBox(group, leafW - 0.14, height - 0.2, 0.025, glass, dir * leafW / 2, 0.1, 0);
          hit.castShadow = false;
          for (const fx of [0.035, leafW - 0.035]) {
            addBox(group, 0.07, height - 0.03, 0.05, leafMat, dir * fx, 0.015, 0);
          }
          addBox(group, leafW - 0.03, 0.09, 0.05, leafMat, dir * leafW / 2, height - 0.12, 0);
          addBox(group, leafW - 0.03, 0.16, 0.05, leafMat, dir * leafW / 2, 0.015, 0);
          addBox(group, leafW - 0.03, 0.05, 0.05, leafMat, dir * leafW / 2, height * 0.42, 0);
        } else {
          hit = addBox(group, leafW - 0.03, height - 0.03, 0.045, leafMat, dir * leafW / 2, 0.015, 0);
          const panelH = Math.max(0.18, height * 0.32);
          for (const z of [0.033, -0.033]) {
            addBox(group, Math.max(0.1, leafW - 0.26), panelH, 0.018, panelMat, dir * leafW / 2, height * 0.58, z);
            addBox(group, Math.max(0.1, leafW - 0.26), panelH, 0.018, panelMat, dir * leafW / 2, height * 0.1, z);
          }
        }
        hit.userData = { kind: 'opening', id: o.id };
        for (const z of [0.063, -0.063]) {
          const knob = new THREE.Mesh(new THREE.SphereGeometry(0.032, 18, 14), handleMat);
          knob.position.set(dir * (leafW - 0.12), Math.min(1.02, height * 0.55), z);
          knob.castShadow = true;
          group.add(knob);
        }
        return hit;
      };
      unit.hit = buildLeaf(pivot, 1);
      if (panes === 2) {
        const frameGroup = new THREE.Group();
        frameGroup.position.copy(pivot.position);
        frameGroup.rotation.y = base;
        group.add(frameGroup);
        unit.sash2 = new THREE.Group();
        unit.sash2.position.set(len, 0, 0);
        frameGroup.add(unit.sash2);
        buildLeaf(unit.sash2, -1);
      }
      // Jambs and lintel stay with the wall, not with the leaf.
      piece(s, a, a + 0.055, 0, height, (exterior ? EXT_T : INT_T) + 0.03, frame, parent);
      piece(s, b - 0.055, b, 0, height, (exterior ? EXT_T : INT_T) + 0.03, frame, parent);
      if (exterior) piece(s, a, b, height, H, EXT_T, wallMats, parent);
      if (o.glass) buildBlinds(height, 0.02);
    }

    if (o.type === 'window') {
      const { sill, head } = o;
      const panes = o.panes === 2 ? 2 : 1;
      const sashW = len / panes;
      // One sash per pane, hinged at its outer jamb, opening inwards. A double
      // window's second sash hangs from the far jamb and swings the other way.
      const buildSash = (group, dir) => {
        const glassMesh = addBox(group, sashW - 0.05, head - sill - 0.05, 0.025, glass,
          dir * sashW / 2, sill + 0.025, 0);
        glassMesh.castShadow = false;
        glassMesh.userData = { kind: 'opening', id: o.id };
        addBox(group, 0.05, head - sill, 0.065, frame, dir * 0.025, sill, 0);
        addBox(group, 0.05, head - sill, 0.065, frame, dir * (sashW - 0.025), sill, 0);
        addBox(group, sashW, 0.05, 0.065, frame, dir * sashW / 2, sill, 0);
        addBox(group, sashW, 0.05, 0.065, frame, dir * sashW / 2, head - 0.05, 0);
        addBox(group, 0.035, 0.22, 0.035, handleMat, dir * (sashW - 0.09), (sill + head) / 2 - 0.11, 0.055);
        return glassMesh;
      };
      unit.hit = buildSash(pivot, 1);
      if (panes === 2) {
        const frameGroup = new THREE.Group();
        frameGroup.position.copy(pivot.position);
        frameGroup.rotation.y = base;
        group.add(frameGroup);
        unit.sash2 = new THREE.Group();
        unit.sash2.position.set(len, 0, 0);
        frameGroup.add(unit.sash2);
        buildSash(unit.sash2, -1);
      }

      buildBlinds(head, sill);
    }

    {
      // A small bead on the frame's inside face: amber while open, grey while the
      // sensor has not reported (or is offline), hidden while closed.
      const beadGroup = new THREE.Group();
      beadGroup.position.copy(pivot.position);
      beadGroup.rotation.y = base;
      group.add(beadGroup);
      const top = o.type === 'door' ? doorHeight : o.head;
      unit.bead = new THREE.Mesh(new THREE.SphereGeometry(0.035, 16, 12),
        mat('#ffb46b', { rough: 0.4, emissive: '#ff9a3c', emissiveIntensity: 0.9 }));
      unit.bead.position.set(len - 0.09, top - 0.13, 0.075);
      beadGroup.add(unit.bead);
    }

    unit.apply = () => {
      pivot.rotation.y = base - unit.swing * unit.openPos[0];
      if (unit.sash2) unit.sash2.rotation.y = unit.swing * unit.openPos[1];
      // Each curtain unrolls from the housing: every slat travels downwards
      // with the bottom bar and new slats emerge at the top, never the other way.
      unit.curtains.forEach((curtain, c) => {
        const pos = unit.blindPos[c] || 0;
        const bottomY = unit.head - pos * (unit.head - unit.sill);
        curtain.slats.forEach((slat, i) => {
          const y = bottomY + i * 0.085;
          slat.visible = pos > 0.005 && y < unit.head - 0.03;
          slat.position.y = y;
        });
        curtain.bottomBar.visible = pos > 0.005;
        curtain.bottomBar.position.y = bottomY - 0.05;
      });
      if (unit.bead) {
        const anyOpen = unit.targetOpen.some((v) => v === 1);
        const allKnown = unit.known && unit.known2;
        unit.bead.visible = !allKnown || anyOpen;
        unit.bead.material = allKnown || anyOpen
          ? mat('#ffb46b', { rough: 0.4, emissive: '#ff9a3c', emissiveIntensity: 0.9 })
          : mat('#8b93a7', { rough: 0.6 });
      }
    };
    unit.apply();
    openingUnits.set(o.id, unit);
    return unit;
  }

  function setOpening(id, patch = {}, { instant = false } = {}) {
    const unit = openingUnits.get(id);
    if (!unit) return null;
    for (const [key, i] of [['open', 0], ['open2', 1]]) {
      if (patch[key] == null) continue;
      unit.targetOpen[i] = patch[key] ? 1 : 0;
      if (instant || unit.openPos[i] === unit.targetOpen[i]) {
        unit.openPos[i] = unit.targetOpen[i]; unit.anims[i] = null;
      } else unit.anims[i] = { from: unit.openPos[i], to: unit.targetOpen[i], t: 0, dur: 0.75 };
    }
    if (patch.known != null) unit.known = Boolean(patch.known);
    if (patch.known2 != null) unit.known2 = Boolean(patch.known2);
    if (patch.blind != null) {
      unit.targetBlinds[0] = Math.min(1, Math.max(0, patch.blind));
      if (instant) unit.blindPos[0] = unit.targetBlinds[0];
    }
    if (patch.blind2 != null) {
      unit.targetBlinds[1] = Math.min(1, Math.max(0, patch.blind2));
      if (instant) unit.blindPos[1] = unit.targetBlinds[1];
    }
    unit.apply();
    return openingState(id);
  }

  function openingState(id) {
    const unit = openingUnits.get(id);
    if (!unit) return null;
    return {
      id, type: unit.type, open: unit.targetOpen[0] === 1, openAmount: unit.openPos[0],
      open2: unit.targetOpen[1] === 1, openAmount2: unit.openPos[1],
      blind: unit.blindPos[0], targetBlind: unit.targetBlinds[0],
      blind2: unit.blindPos[1], targetBlind2: unit.targetBlinds[1],
      moving: unit.anims.some(Boolean) || unit.blindPos.some((v, i) => v !== unit.targetBlinds[i]),
      known: unit.known,
    };
  }

  // A railing in place of a stretch of wall: a wide top rail to lean on,
  // a low bottom rail and close vertical bars between, black metal unless
  // the plan says another colour. Built once per opening, in the house
  // group, so it never sinks with a cut-away wall.
  // Dedupe by the opening object, not its id: a plan may carry two railings
  // with the same id (the editor once minted duplicates), and keying on the
  // id silently dropped every railing after the first one built.
  const railingsBuilt = new Set();
  function buildRailing(o) {
    if (railingsBuilt.has(o)) return;
    railingsBuilt.add(o);
    const dx = o.to[0] - o.from[0]; const dz = o.to[1] - o.from[1];
    const len = Math.hypot(dx, dz);
    if (!len) return;
    const hgt = o.height ?? 1.05;
    const metal = mat(o.color || '#1c1f26', { rough: 0.45, metal: 0.65 });
    const g = new THREE.Group();
    g.position.set(o.from[0], 0, o.from[1]);
    g.rotation.y = -Math.atan2(dz, dx);
    group.add(g);
    const bar = (w, h, d, x, y) => {
      const m = box(w, h, d, metal, { r: 0.006 });
      at(m, x, y, 0);
      m.castShadow = m.receiveShadow = true;
      g.add(m);
    };
    bar(len, 0.055, 0.1, len / 2, hgt - 0.055);        // top rail
    bar(len, 0.045, 0.05, len / 2, 0.07);              // bottom rail
    bar(0.065, hgt, 0.065, 0.033, 0);                  // end posts
    bar(0.065, hgt, 0.065, len - 0.033, 0);
    const gaps = Math.max(1, Math.round(len / 0.115));
    for (let i = 1; i < gaps; i++) {
      bar(0.024, hgt - 0.17, 0.024, (len * i) / gaps, 0.115);
    }
  }

  for (const s of wallSegments({ rooms, openings })) {
    const exterior = s.kind === 'exterior';
    const t = exterior ? EXT_T : INT_T;
    const a = s.a - (s.freeA ? EXT_T / 2 : 0);
    const b = s.b + (s.freeB ? EXT_T / 2 : 0);
    const type = s.opening?.type;
    let parent = group;

    let side = null;
    if (exterior) {
      // Outward normal of an exterior wall points away from its room.
      side = sideOf(-s.normal[0], -s.normal[1]);
      if (type !== 'door' && type !== 'railing') piece(s, a, b, 0, CURB, t, wallMats, side.curb);
      parent = side.tall;
    }
    if (type === 'door') { buildOpening(s, parent, exterior); continue; }
    if (type === 'open') continue;
    if (type === 'railing') { buildRailing(s.opening); continue; }

    // Christmas mode hangs lights along the top of every outer wall and round its windows, on
    // the inside, where the camera sees them (festive.js). Points along `u` at height `y`, `off`
    // metres in from the wall's middle.
    if (side) {
      const put = (u, y, off = 0) => {
        const [px, pz] = s.pointAt(u);
        side.decor.push(px + s.normal[0] * off, y, pz + s.normal[1] * off);
      };
      for (let u = a + 0.08; u < b - 0.04; u += 0.16) put(u, H + 0.06);
      // ...and lays snow along that top, which the lights sit on.
      side.snow.push({ from: s.pointAt(a), to: s.pointAt(b), y: H });
      if (type === 'window') {
        const { sill, head } = s.opening;
        const off = t / 2 + 0.02;
        const top = Math.min(head, H) - 0.05;
        for (let u = s.a + 0.06; u < s.b - 0.03; u += 0.11) { put(u, top, off); put(u, sill + 0.05, off); }
        for (let y = sill + 0.16; y < top - 0.05; y += 0.11) { put(s.a + 0.06, y, off); put(s.b - 0.06, y, off); }
      }
    }

    const height = exterior ? H : Hi;
    if (type === 'window' && exterior) {
      const { sill, head } = s.opening;
      piece(s, a, b, 0, sill, t, wallMats, parent);
      piece(s, a, b, Math.min(head, H), H, t, wallMats, parent);
      buildOpening(s, parent, exterior);
      const fw = 0.05;
      const bars = [[a, a + fw, sill, head], [b - fw, b, sill, head], [a, b, sill, sill + fw], [a, b, head - fw, head]];
      if (s.opening.panes === 2) bars.push([(a + b) / 2 - fw / 2, (a + b) / 2 + fw / 2, sill, head]);
      for (const [fa, fb, y0, y1] of bars) piece(s, fa, fb, y0, y1, 0.07, frame, parent);
      continue;
    }
    if (type === 'window') {
      // A window in an interior wall (a terrace enclosure, say): the sash,
      // blinds and bead are built like an exterior one, with wall below the
      // sill and above the head up to the cut height.
      const { sill, head } = s.opening;
      buildOpening(s, parent, exterior);
      piece(s, a, b, 0, sill, t, wallMats, parent);
      if (head < height) piece(s, a, b, head, height, t, wallMats, parent);
      const fw = 0.05;
      const bars = [[a, a + fw, sill, head], [b - fw, b, sill, head], [a, b, sill, sill + fw], [a, b, head - fw, head]];
      if (s.opening.panes === 2) bars.push([(a + b) / 2 - fw / 2, (a + b) / 2 + fw / 2, sill, head]);
      for (const [fa, fb, y0, y1] of bars) piece(s, fa, fb, y0, y1, 0.07, frame, parent);
      continue;
    }

    piece(s, a, b, 0, height, t, wallMats, parent);
    // Interior walls are drawn cut low, but lamps should still be contained by the
    // real, full-height wall: an invisible shadow caster fills in the missing part.
    if (!exterior && Hi < H) piece(s, a, b, Hi, H, 0.04, blocker).receiveShadow = false;
  }

  const low = CURB / H;
  const pose = (side) => {
    const sunk = side.up === 0;
    side.curb.visible = sunk;
    side.tall.visible = !sunk;
    side.tall.scale.y = low + (1 - low) * side.up * side.up * (3 - 2 * side.up);
  };

  return {
    group,
    floors,
    // Where Christmas mode's lights go on each outer side: [x, y, z, …] in that side's wall group.
    decor: [...sides.values()].map((side) => ({ parent: side.tall, points: side.decor, snow: side.snow })),
    /** Whether the outer walls facing (nx, nz) are standing (not cut away for the camera). */
    setOpening,
    openingState,
    openingHits: [...openingUnits.values()].map((u) => u.hit).filter(Boolean),
    standing(nx, nz) { const side = sides.get(`${Math.round(nx * 100) / 100},${Math.round(nz * 100) / 100}`); return !side || side.up > 0.5; },
    // The camera looks from (dx, dz), a horizontal unit vector. The first call sets the walls at once.
    view(dx, dz) {
      for (const side of sides.values()) {
        const facing = side.nx * dx + side.nz * dz;
        if (side.near === null) {
          side.near = facing > NEAR;
          side.up = side.near ? 0 : 1;
          pose(side);
        } else {
          side.near = facing > NEAR + (side.near ? -NEAR_BAND : NEAR_BAND);
        }
      }
    },
    // Returns 'moving' while a wall is sinking or rising, 'stopped' on the frame the last one
    // comes to rest (the shadows are out of date then), and null otherwise.
    update(dt) {
      let moving = false;
      let stopped = false;
      for (const unit of openingUnits.values()) {
        let changed = false;
        for (let i = 0; i < 2; i++) {
          const anim = unit.anims[i];
          if (!anim) continue;
          anim.t += dt;
          const k = Math.min(1, anim.t / anim.dur);
          unit.openPos[i] = anim.from + (anim.to - anim.from) * easeInOut(k);
          if (k >= 1) { unit.anims[i] = null; stopped = true; } else moving = true;
          changed = true;
        }
        for (let c = 0; c < unit.curtains.length; c++) {
          if (unit.blindPos[c] === unit.targetBlinds[c]) continue;
          const step = dt * 0.3; // a blind travels its full drop in about three seconds
          unit.blindPos[c] = unit.targetBlinds[c] > unit.blindPos[c]
            ? Math.min(unit.targetBlinds[c], unit.blindPos[c] + step)
            : Math.max(unit.targetBlinds[c], unit.blindPos[c] - step);
          if (unit.blindPos[c] === unit.targetBlinds[c]) stopped = true; else moving = true;
          changed = true;
        }
        if (changed) unit.apply();
      }
      for (const side of sides.values()) {
        const goal = side.near ? 0 : 1;
        if (side.up === goal) continue;
        const step = dt / WALL_TIME;
        side.up = goal > side.up ? Math.min(goal, side.up + step) : Math.max(goal, side.up - step);
        pose(side);
        if (side.up === goal) stopped = true;
        else moving = true;
      }
      return moving ? 'moving' : stopped ? 'stopped' : null;
    },
  };
}
