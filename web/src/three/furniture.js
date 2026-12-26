// Procedural furniture library. Every builder returns a Group standing on y = 0,
// centred on its footprint and facing +z; the plan's "rot" turns it from there.
import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { box, cyl, mat, at, rng } from './kit.js';

const WOOD = '#a98459';
const DARK_WOOD = '#5a4334';
const WHITE = '#eceae5';
const BLACK = '#1b1c21';
const METAL = '#9a9fa8';

const group = (...children) => {
  const g = new THREE.Group();
  g.add(...children.flat().filter(Boolean));
  return g;
};

function darker(hex, k = 0.75) {
  return `#${new THREE.Color(hex).multiplyScalar(k).getHexString()}`;
}

// A computer screen that shows its state: black with a white Apple logo
// for a MacBook, blue with the Windows logo for a PC. The world pulses
// the material while the linked computer is awake and dims it when off.
function computerScreen(kind, w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = 256; canvas.height = Math.round(256 * h / w);
  const ctx = canvas.getContext('2d');
  if (kind === 'macbook') {
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff';
    ctx.font = `${canvas.height * 0.55}px -apple-system, "Segoe UI Symbol", sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('\uF8FF', canvas.width / 2, canvas.height / 2);
  } else {
    ctx.fillStyle = '#0b5fa5'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff';
    const s = canvas.height * 0.34, gap = s * 0.12, x = canvas.width / 2 - s - gap / 2, y = canvas.height / 2 - s - gap / 2;
    for (const dx of [0, s + gap]) for (const dy of [0, s + gap]) ctx.fillRect(x + dx, y + dy, s, s);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  // Off means off: a blank dark screen, no logo at all.
  const blank = document.createElement('canvas');
  blank.width = canvas.width; blank.height = canvas.height;
  const bctx = blank.getContext('2d');
  bctx.fillStyle = '#05070a'; bctx.fillRect(0, 0, blank.width, blank.height);
  const blankTexture = new THREE.CanvasTexture(blank);
  blankTexture.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.MeshBasicMaterial({ map: blankTexture });
  material.userData = { on: texture, off: blankTexture };
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), material);
  mesh.name = 'computerScreen';
  mesh.userData.computerKind = kind;
  // Light spilling from the screen onto the desk and whoever sits there.
  const glowCanvas = document.createElement('canvas');
  glowCanvas.width = glowCanvas.height = 128;
  const gctx = glowCanvas.getContext('2d');
  const gradient = gctx.createRadialGradient(64, 64, 4, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(255,255,255,0.85)');
  gradient.addColorStop(0.55, 'rgba(255,255,255,0.28)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  gctx.fillStyle = gradient;
  gctx.fillRect(0, 0, 128, 128);
  const glow = new THREE.Mesh(
    new THREE.PlaneGeometry(w * 2.1, h * 2.1),
    new THREE.MeshBasicMaterial({
      map: new THREE.CanvasTexture(glowCanvas),
      color: kind === 'macbook' ? '#dfe9ff' : '#7db9ff',
      transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false,
    }),
  );
  glow.position.z = 0.02;
  glow.name = 'computerGlow';
  mesh.add(glow);
  const light = new THREE.PointLight(kind === 'macbook' ? '#cfe0ff' : '#8fc3ff', 0, 1.6, 1.8);
  light.position.set(0, 0, 0.25);
  light.name = 'computerLight';
  mesh.add(light);
  return mesh;
}

// Backlit keyboard: dark keys whose material the world lights up while
// the linked computer is awake.
function keyboardBox(w, d, h = 0.004) {
  const mesh = box(w, h, d, new THREE.MeshStandardMaterial({
    color: '#23252c', roughness: 0.6, emissive: '#bcd8ff', emissiveIntensity: 0,
  }), { r: 0.003 });
  mesh.name = 'computerKeyboard';
  return mesh;
}

// PC tower glass: faintly lit only while the PC is awake.
function towerGlass() {
  const mesh = box(0.006, 0.38, 0.36, new THREE.MeshStandardMaterial({
    color: '#141a24', roughness: 0.1, metalness: 0.4, emissive: '#1d3a5f', emissiveIntensity: 0,
  }), { r: 0.004 });
  mesh.name = 'computerGlass';
  return mesh;
}

function legs(w, d, h, material, inset = 0.06, r = 0.022) {
  const out = [];
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    out.push(at(cyl(r, r * 0.8, h, material, 10), sx * (w / 2 - inset), 0, sz * (d / 2 - inset)));
  }
  return out;
}

function seating(width, depth, color, cushions) {
  const fabric = mat(color, { rough: 1 });
  const dark = mat(darker(color, 0.82), { rough: 1 });
  const arm = 0.2;
  const inner = width - arm * 2;
  const parts = [
    ...legs(width, depth, 0.1, mat(BLACK, { rough: 0.5 }), 0.08),
    at(box(width, 0.2, depth, dark, { r: 0.05 }), 0, 0.1, 0),
    at(box(inner, 0.52, 0.24, dark, { r: 0.09 }), 0, 0.3, -depth / 2 + 0.12),
  ];
  for (const sx of [-1, 1]) parts.push(at(box(arm, 0.36, depth, dark, { r: 0.08 }), sx * (width / 2 - arm / 2), 0.3, 0));
  const cw = inner / cushions;
  for (let i = 0; i < cushions; i++) {
    const x = -inner / 2 + cw * (i + 0.5);
    parts.push(at(box(cw - 0.02, 0.17, depth - 0.3, fabric, { r: 0.06 }), x, 0.3, 0.1));
    const back = at(box(cw - 0.04, 0.36, 0.16, fabric, { r: 0.07 }), x, 0.46, -depth / 2 + 0.3);
    back.rotation.x = -0.14;
    parts.push(back);
  }
  return group(parts);
}

function chair(color = BLACK) {
  const m = mat(color, { rough: 0.7 });
  const back = at(box(0.42, 0.4, 0.04, m, { r: 0.02 }), 0, 0.47, -0.2);
  back.rotation.x = -0.1;
  return group(...legs(0.42, 0.42, 0.44, m, 0.04, 0.015), at(box(0.44, 0.05, 0.44, m, { r: 0.02 }), 0, 0.42, 0), back);
}

// An office chair: five-star caster base, gas lift, armrests, high back.
function officeChair(color = '#2b2e37') {
  const m = mat(color, { rough: 0.75 });
  const dark = mat(BLACK, { rough: 0.4, metal: 0.4 });
  const g = group();
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    const spoke = at(box(0.3, 0.025, 0.045, dark, { r: 0.01 }), Math.cos(a) * 0.15, 0.045, Math.sin(a) * 0.15);
    spoke.rotation.y = -a;
    g.add(spoke, at(cyl(0.028, 0.028, 0.02, dark, 12), Math.cos(a) * 0.29, 0.0, Math.sin(a) * 0.29));
  }
  const back = at(box(0.46, 0.62, 0.06, m, { r: 0.03 }), 0, 0.62, -0.24);
  back.rotation.x = -0.09;
  g.add(
    at(cyl(0.026, 0.026, 0.34, mat(METAL, { rough: 0.25, metal: 0.9 }), 12), 0, 0.07, 0),
    at(box(0.48, 0.07, 0.46, m, { r: 0.03 }), 0, 0.44, 0),
    back,
    at(box(0.05, 0.03, 0.3, dark, { r: 0.01 }), -0.27, 0.66, 0),
    at(box(0.05, 0.03, 0.3, dark, { r: 0.01 }), 0.27, 0.66, 0),
    at(box(0.03, 0.16, 0.03, dark), -0.27, 0.5, -0.1),
    at(box(0.03, 0.16, 0.03, dark), 0.27, 0.5, -0.1),
  );
  return g;
}

function doorLines(width, height, y, z, count, material) {
  const out = [];
  for (let i = 1; i < count; i++) out.push(at(box(0.008, height, 0.006, material, { r: 0 }), -width / 2 + (width / count) * i, y, z));
  return out;
}

// Black synthetic rattan, as on a terrace set: a dark woven shell picked out
// with horizontal bands and vertical ribs, so it reads as weave at 3D scale
// without needing a texture (which the Node tests could not build anyway).
const RATTAN = '#26282e';
const RATTAN_RIB = '#3a3d45';
const CUSHION = '#f2f0ea';

function rattanMats(color) {
  return {
    shell: new THREE.MeshStandardMaterial({ color, roughness: 0.92, side: THREE.DoubleSide }),
    rib: mat(color === RATTAN ? RATTAN_RIB : darker(color, 1.35), { rough: 0.9 }),
    cushion: mat(CUSHION, { rough: 1 }),
  };
}

// A tube following points, for woven bands and rims.
function tube(points, radius, material, closed = false) {
  const curve = new THREE.CatmullRomCurve3(points, closed);
  return new THREE.Mesh(new THREE.TubeGeometry(curve, Math.max(12, points.length * 3), radius, 6, closed), material);
}

// Points round a lathe-like profile ([radius, y] pairs). Angle 0 is the front
// (+z), so a span that skips 0 leaves the front open, as an egg chair does.
function profilePoint([r, y], angle, lift = 0) {
  const back = Math.max(0, -Math.cos(angle));
  return new THREE.Vector3(
    Math.sin(angle) * r,
    y + lift * Math.pow(back, 1.5) * Math.pow(y / 0.78, 2),
    Math.cos(angle) * r,
  );
}


// Total depth of a chaise sofa, back of the seat to the end of the chaise.
// The editor footprint declares the same depth, centred on the piece, so the
// model must fill it exactly: seat pushed back, chaise reaching the front edge.
const CHAISE_DEPTH = 1.9;

// A sofa with a chaise longue extending towards the viewer on one side.
function chaiseSofa(width, color, side) {
  const seatDepth = 0.95;
  const seat = seating(width, seatDepth, color, width > 2.4 ? 3 : 2);
  seat.position.z = -(CHAISE_DEPTH - seatDepth) / 2;
  const g = group(seat);
  const fabric = mat(color, { rough: 1 });
  const dark = mat(darker(color, 0.82), { rough: 1 });
  const cw = 0.78;
  const x = side * (width / 2 - 0.2 - cw / 2);
  const ext = CHAISE_DEPTH - seatDepth;
  const extZ = ext / 2;
  g.add(
    at(box(cw, 0.2, ext, dark, { r: 0.05 }), x, 0.1, extZ),
    at(box(cw - 0.04, 0.17, ext - 0.04, fabric, { r: 0.06 }), x, 0.3, extZ),
    ...legs(cw, ext, 0.1, mat(BLACK, { rough: 0.5 }), 0.08).map((l) => { l.position.x += x; l.position.z += extZ; return l; }),
  );
  const pillow = at(box(0.36, 0.36, 0.12, mat('#d9b98a', { rough: 1 }), { r: 0.05 }), -side * (width / 2 - 0.42), 0.46, seat.position.z - 0.1);
  pillow.rotation.set(-0.25, -side * 0.3, -side * 0.1);
  g.add(pillow);
  return g;
}

function applianceFront({ drum = false, handle = true } = {}) {
  const body = mat('#f0f0ee', { rough: 0.32, metal: 0.15 });
  const trim = mat('#c9ccd2', { rough: 0.4, metal: 0.4 });
  const parts = [
    at(box(0.6, 0.85, 0.6, body, { r: 0.025 }), 0, 0.02, 0),
    at(box(0.58, 0.02, 0.58, trim, { r: 0.008 }), 0, 0.87, 0),
    at(box(0.54, 0.05, 0.54, mat('#3a3d45', { rough: 0.7 }), { r: 0.01 }), 0, 0, 0),
    // control panel: detergent drawer, programme dial, display, buttons
    at(box(0.56, 0.14, 0.012, mat('#e2e4e8', { rough: 0.35 }), { r: 0.006 }), 0, 0.72, 0.3),
    at(box(0.17, 0.1, 0.014, mat('#d4d7dd', { rough: 0.4 }), { r: 0.006 }), -0.175, 0.74, 0.302),
    at(box(0.1, 0.012, 0.006, mat('#9aa0ab'), { r: 0 }), -0.175, 0.795, 0.31),
    at(box(0.17, 0.055, 0.012, mat('#0d1420', { rough: 0.15, emissive: '#1d5f8a', emissiveIntensity: 0.55 }), { r: 0.004 }), 0.155, 0.775, 0.305),
  ];
  const dial = at(cyl(0.037, 0.037, 0.035, mat('#2f3239', { rough: 0.35, metal: 0.4 }), 24), -0.01, 0.735, 0.3);
  dial.rotation.x = Math.PI / 2;
  parts.push(dial);
  parts.push(at(box(0.006, 0.02, 0.006, mat(WHITE), { r: 0 }), -0.01, 0.79, 0.322));
  for (let i = 0; i < 3; i++) {
    const b = at(cyl(0.011, 0.011, 0.012, trim, 14), 0.1 + i * 0.055, 0.735, 0.305);
    b.rotation.x = Math.PI / 2;
    parts.push(b);
  }
  if (drum) {
    // Porthole centred on the front: chrome ring, dark glass, laundry inside.
    const cy = 0.4;
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.205, 0.028, 14, 40),
      mat('#b8bec9', { rough: 0.22, metal: 0.85 }),
    );
    ring.position.set(0, cy, 0.3);
    const glass = at(cyl(0.195, 0.195, 0.02, mat('#16202c', { rough: 0.08, metal: 0.5 }), 36), 0, cy, 0.3);
    glass.rotation.x = Math.PI / 2;
    const drumInner = at(cyl(0.175, 0.175, 0.015, mat('#4a5566', { rough: 0.5, metal: 0.6 }), 36), 0, cy, 0.308);
    drumInner.rotation.x = Math.PI / 2;
    parts.push(ring, glass, drumInner);
    const laundry = ['#d8d2c4', '#7f8fb5', '#c28a5a'];
    laundry.forEach((c, i) => {
      const blob = new THREE.Mesh(new THREE.IcosahedronGeometry(0.075 - i * 0.012, 1), mat(c, { rough: 1 }));
      blob.position.set(-0.07 + i * 0.07, cy - 0.09 + (i % 2) * 0.05, 0.315);
      blob.scale.z = 0.45;
      parts.push(blob);
    });
    parts.push(at(box(0.09, 0.025, 0.02, trim, { r: 0.008 }), 0.19, cy + 0.13, 0.315));
  } else if (handle) {
    parts.push(at(box(0.5, 0.025, 0.03, mat(METAL, { rough: 0.3, metal: 0.8 }), { r: 0.01 }), 0, 0.66, 0.315));
    parts.push(at(box(0.52, 0.52, 0.008, mat('#e2e4e8', { rough: 0.4 }), { r: 0.006 }), 0, 0.1, 0.3));
  }
  return group(parts);
}


// What a playing speaker shows: equalizer bars and notes
// drifting up. The world animates them from the speaker's state; each part
// has its own material so one speaker never lights another.
function speakerFx(topY, color) {
  const g = new THREE.Group();
  const bars = new THREE.Group();
  bars.name = 'speakerBars';
  for (let i = 0; i < 5; i += 1) {
    const bar = new THREE.Mesh(
      new THREE.BoxGeometry(0.016, 0.1, 0.016),
      new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 1.2, transparent: true, opacity: 0 }),
    );
    bar.geometry.translate(0, 0.05, 0);
    bar.position.set((i - 2) * 0.032, topY + 0.03, 0);
    bar.name = 'speakerBar';
    bars.add(bar);
  }
  g.add(bars);
  const notes = new THREE.Group();
  notes.name = 'speakerNotes';
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = color;
  ctx.font = '52px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('♪', 32, 34);
  const tex = new THREE.CanvasTexture(canvas);
  for (let i = 0; i < 3; i += 1) {
    const note = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false }));
    note.scale.setScalar(0.09);
    note.position.set((i - 1) * 0.09, topY + 0.16, 0);
    note.userData.phase = i / 3;
    note.name = 'speakerNote';
    notes.add(note);
  }
  g.add(notes);
  const light = new THREE.PointLight(color, 0, 1.6, 1.8);
  light.position.y = topY + 0.12;
  light.name = 'speakerLight';
  g.add(light);
  return g;
}

// The Echo Show screen when nothing is playing: a clock over a gradient.
// While music plays the world swaps in the cover art texture.
function speakerScreenTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 320; canvas.height = 200;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 320, 200);
  grad.addColorStop(0, '#1b3a5c'); grad.addColorStop(1, '#0e7490');
  ctx.fillStyle = grad; ctx.fillRect(0, 0, 320, 200);
  ctx.fillStyle = '#fff';
  ctx.font = '600 64px sans-serif';
  ctx.textAlign = 'center';
  const now = new Date();
  ctx.fillText(`${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`, 160, 118);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const builders = {
  rug({ size = [2, 1.4], color = '#3b4a66' }) {
    const g = group(
      at(box(size[0], 0.016, size[1], mat(color, { rough: 1 }), { r: 0.006 }), 0, 0, 0),
      at(box(size[0] - 0.24, 0.018, size[1] - 0.24, mat(darker(color, 1.18), { rough: 1 }), { r: 0.006 }), 0, 0, 0),
    );
    g.userData.flat = true;
    return g;
  },

  sofa({ width = 2.2, color = '#8b93a7' }) {
    const g = seating(width, 0.95, color, width > 2 ? 3 : 2);
    // throw pillow
    const pillow = at(box(0.36, 0.36, 0.12, mat('#d9b98a', { rough: 1 }), { r: 0.05 }), -width / 2 + 0.42, 0.46, -0.1);
    pillow.rotation.set(-0.25, 0.3, 0.1);
    g.add(pillow);
    return g;
  },

  armchair({ color = '#c28a5a' }) {
    return seating(0.92, 0.88, color, 1);
  },

  coffeeTable({ width = 1.1, color = WOOD }) {
    const wood = mat(color, { rough: 0.6 });
    return group(
      at(box(width, 0.04, 0.58, wood, { r: 0.015 }), 0, 0.36, 0),
      at(box(width - 0.16, 0.02, 0.44, mat(BLACK, { rough: 0.5 }), { r: 0.008 }), 0, 0.14, 0),
      ...legs(width, 0.58, 0.36, mat(BLACK, { rough: 0.5 }), 0.07, 0.015),
      at(box(0.24, 0.035, 0.17, mat('#c9553f', { rough: 0.9 }), { r: 0.006 }), 0.22, 0.4, 0.05),
      at(cyl(0.05, 0.04, 0.09, mat(WHITE, { rough: 0.4 })), -0.3, 0.4, -0.08),
    );
  },

  tv({ width = 1.7 }) {
    const sw = width * 0.84;
    const sh = sw * 0.5625;
    const screen = new THREE.MeshStandardMaterial({
      color: '#05070c', roughness: 0.25, emissive: '#27407a', emissiveIntensity: 0.35,
    });
    return group(
      at(box(width, 0.36, 0.4, mat(DARK_WOOD, { rough: 0.6 }), { r: 0.015 }), 0, 0.1, 0),
      ...legs(width, 0.4, 0.1, mat(BLACK), 0.08, 0.015),
      ...doorLines(width, 0.3, 0.13, 0.2, 3, mat(BLACK)),
      at(box(sw + 0.03, sh + 0.03, 0.035, mat(BLACK, { rough: 0.4 }), { r: 0.008 }), 0, 0.72, -0.15),
      at(box(sw - 0.02, sh - 0.02, 0.01, screen, { r: 0 }), 0, 0.745, -0.129),
      at(box(0.5, 0.07, 0.09, mat('#2a2c33', { rough: 0.7 }), { r: 0.02 }), 0, 0.46, 0.05),
    );
  },

  // IKEA BESTÅ-style TV bench: a low carcass with flat fronts and thin gaps,
  // on angled tapered legs or floating wall-mounted. Options: width, color
  // (white/black-brown/walnut/oak/grey presets or any hex), mount
  // 'legs'|'wall', fronts 'doors'|'drawers'|'open', modules (front count,
  // default one per 0.6 m like real BESTÅ frames).
  tvBench({ width = 1.8, color = '#f2f1ed', mount = 'legs', fronts = 'doors', modules } = {}) {
    const depth = 0.42;
    const carcassH = 0.36;
    const legH = 0.1;
    const baseY = mount === 'wall' ? 0.25 : legH;
    const n = Math.max(1, Math.min(6, Math.round(modules) || Math.round(width / 0.6) || 1));
    const body = mat(color, { rough: 0.55 });
    const frontMat = mat(darker(color, 0.97), { rough: 0.5 });
    const gapMat = mat(darker(color, 0.55), { rough: 0.8 });
    const g = group(
      // Carcass and a top panel with a slight overhang, as on BESTÅ.
      at(box(width, carcassH, depth - 0.02, body, { r: 0.008 }), 0, baseY, -0.01),
      at(box(width + 0.02, 0.025, depth + 0.015, frontMat, { r: 0.006 }), 0, baseY + carcassH, 0),
    );
    if (mount === 'wall') {
      // Recessed dark shadow gap behind/under the floating carcass.
      g.add(at(box(width - 0.08, carcassH - 0.06, 0.03, mat('#17181c', { rough: 0.9 }), { r: 0.004 }), 0, baseY + 0.03, -depth / 2 + 0.015));
    } else {
      // Angled, tapered BESTÅ legs (STUBBARP-style), splayed outwards.
      const legMat = mat('#2b2c30', { rough: 0.45, metal: 0.3 });
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        const leg = at(cyl(0.016, 0.011, legH + 0.02, legMat, 12), sx * (width / 2 - 0.09), 0, sz * (depth / 2 - 0.07));
        leg.rotation.z = -sx * 0.09;
        leg.rotation.x = sz * 0.09;
        g.add(leg);
      }
      if (width > 1.5) g.add(at(cyl(0.013, 0.01, legH, legMat, 10), 0, 0, 0));
    }
    const innerW = width - 0.04;
    const modW = innerW / n;
    const frontZ = depth / 2 - 0.005;
    for (let i = 0; i < n; i++) {
      const x = -innerW / 2 + modW * (i + 0.5);
      if (fronts === 'open') {
        // Open shelf: dark interior, mid shelf, a console and books.
        g.add(
          at(box(modW - 0.015, carcassH - 0.04, 0.02, gapMat, { r: 0.004 }), x, baseY + 0.02, frontZ - 0.035),
          at(box(modW - 0.03, 0.018, 0.3, frontMat, { r: 0.004 }), x, baseY + carcassH / 2, 0.02),
          at(box(modW * 0.55, 0.045, 0.24, mat('#23252c', { rough: 0.5 }), { r: 0.008 }), x - modW * 0.12, baseY + 0.025, 0.03),
          at(box(0.035, 0.16, 0.22, mat('#7a4a3a', { rough: 0.85 }), { r: 0.004 }), x + modW * 0.3, baseY + carcassH / 2 + 0.018, 0.02),
          at(box(0.03, 0.14, 0.2, mat('#3d5a6b', { rough: 0.85 }), { r: 0.004 }), x + modW * 0.3 + 0.04, baseY + carcassH / 2 + 0.018, 0.02),
        );
      } else if (fronts === 'drawers') {
        for (let r = 0; r < 2; r++) {
          const fh = (carcassH - 0.045) / 2;
          g.add(at(box(modW - 0.012, fh, 0.018, frontMat, { r: 0.004 }), x, baseY + 0.018 + r * (fh + 0.009), frontZ));
        }
      } else {
        g.add(at(box(modW - 0.012, carcassH - 0.036, 0.018, frontMat, { r: 0.004 }), x, baseY + 0.018, frontZ));
      }
    }
    // Thin vertical gaps between fronts read against the darker carcass edge.
    for (let i = 1; i < n; i++) {
      g.add(at(box(0.006, carcassH - 0.03, 0.006, gapMat, { r: 0 }), -innerW / 2 + modW * i, baseY + 0.015, frontZ + 0.008));
    }
    return g;
  },

  sideboard({ width = 1.6, color = WOOD }) {
    return group(
      ...legs(width, 0.42, 0.16, mat(BLACK), 0.07, 0.015),
      at(box(width, 0.6, 0.42, mat(color, { rough: 0.6 }), { r: 0.015 }), 0, 0.16, 0),
      ...doorLines(width, 0.54, 0.19, 0.21, 4, mat(DARK_WOOD)),
      at(cyl(0.07, 0.05, 0.26, mat('#3d6b8c', { rough: 0.35 })), -width / 2 + 0.3, 0.76, 0),
      at(box(0.3, 0.05, 0.2, mat('#d8c9a8', { rough: 0.9 }), { r: 0.006 }), width / 2 - 0.35, 0.76, 0),
    );
  },

  diningSet({ width = 1.8, chairs = 6, color = '#b48d63' }) {
    const depth = 0.95;
    const wood = mat(color, { rough: 0.55 });
    const g = group(
      at(box(width, 0.05, depth, wood, { r: 0.02 }), 0, 0.71, 0),
      ...legs(width, depth, 0.71, mat(BLACK, { rough: 0.5 }), 0.1, 0.028),
      at(cyl(0.16, 0.1, 0.07, mat(WHITE, { rough: 0.4 })), 0, 0.76, 0),
    );
    const perSide = Math.ceil(chairs / 2);
    for (let i = 0; i < chairs; i++) {
      const side = i < perSide ? 1 : -1;
      const k = i < perSide ? i : i - perSide;
      const n = i < perSide ? perSide : chairs - perSide;
      const c = chair('#2b2e37');
      c.position.set(-width / 2 + (width / n) * (k + 0.5), 0, side * (depth / 2 + 0.12));
      c.rotation.y = side > 0 ? Math.PI : 0;
      g.add(c);
    }
    return g;
  },

  island({ width = 2.0, stools = 3 }) {
    const g = group(
      at(box(width - 0.12, 0.88, 0.62, mat('#39424f', { rough: 0.7 }), { r: 0.015 }), 0, 0, -0.04),
      at(box(width, 0.05, 0.86, mat('#e9e7e2', { rough: 0.3 }), { r: 0.015 }), 0, 0.88, 0),
    );
    for (let i = 0; i < stools; i++) {
      const x = -width / 2 + (width / stools) * (i + 0.5);
      g.add(group(
        at(cyl(0.16, 0.16, 0.012, mat(BLACK, { rough: 0.4 })), x, 0, 0.62),
        at(cyl(0.015, 0.015, 0.64, mat(METAL, { rough: 0.3, metal: 0.8 }), 10), x, 0, 0.62),
        at(cyl(0.17, 0.15, 0.05, mat('#c28a5a', { rough: 0.9 })), x, 0.64, 0.62),
      ));
    }
    return g;
  },

  // A run of kitchen units. `upper: false` drops the wall cabinets.
  // `appliances: [{ type: 'oven'|'hob'|'sink'|'washer'|'dishwasher', at, hood? }]` (hood over the hob unless hood:false) slots
  // built-in appliances into the run, `at` being metres from its left end.
  kitchen({ width = 3, upper = true, appliances = [], hood = true }) {
    const front = mat('#e4e1da', { rough: 0.6 });
    const seam = mat('#b9b6ae');
    const n = Math.max(2, Math.round(width / 0.6));
    const g = group(
      at(box(width, 0.86, 0.6, front, { r: 0.008 }), 0, 0, 0),
      ...doorLines(width, 0.78, 0.06, 0.3, n, seam),
      at(box(width + 0.02, 0.04, 0.63, mat('#33363d', { rough: 0.35 }), { r: 0.008 }), 0, 0.86, 0.005),
    );
    for (const slot of Array.isArray(appliances) ? appliances : []) {
      const x = -width / 2 + (Number(slot.at) || 0) + 0.3;
      if (slot.type === 'hob') {
        g.add(at(box(0.58, 0.014, 0.52, mat('#0c0d10', { rough: 0.12 }), { r: 0.006 }), x, 0.9, 0));
        for (const [dx, dz, r] of [[-0.14, -0.13, 0.09], [0.15, -0.12, 0.07], [-0.13, 0.14, 0.07], [0.14, 0.13, 0.11]]) {
          g.add(at(cyl(r, r, 0.004, mat('#2c2f36', { rough: 0.4 }), 24), x + dx, 0.915, dz));
        }
        if (hood !== false && slot.hood !== false) {
          g.add(
            at(box(0.7, 0.07, 0.46, mat('#2f3239', { rough: 0.35, metal: 0.5 }), { r: 0.012 }), x, 1.52, -0.05),
            at(box(0.34, 0.62, 0.3, mat('#3a3d45', { rough: 0.4, metal: 0.5 }), { r: 0.012 }), x, 1.59, -0.12),
            at(box(0.6, 0.015, 0.36, mat('#171a20', { rough: 0.3, emissive: '#f2d492', emissiveIntensity: 0.35 }), { r: 0.004 }), x, 1.505, -0.03),
          );
        }
      } else if (slot.type === 'sink') {
        const steel = mat(METAL, { rough: 0.28, metal: 0.9 });
        const faucet = at(cyl(0.014, 0.014, 0.26, steel, 10), x, 0.9, -0.22);
        const spout = at(cyl(0.011, 0.011, 0.2, steel, 10), x, 1.15, -0.13);
        spout.rotation.x = Math.PI / 2;
        g.add(
          at(box(0.56, 0.03, 0.44, steel, { r: 0.01 }), x, 0.885, 0.02),
          at(box(0.48, 0.16, 0.36, mat('#7c8088', { rough: 0.35, metal: 0.85 }), { r: 0.02 }), x, 0.72, 0.02),
          at(cyl(0.035, 0.035, 0.008, mat('#4a4d55', { metal: 0.8, rough: 0.3 }), 16), x, 0.9, 0.02),
          faucet, spout,
          at(box(0.1, 0.014, 0.025, steel, { r: 0.006 }), x + 0.07, 1.02, -0.22),
        );
      } else if (slot.type === 'oven') {
        g.add(
          at(box(0.58, 0.58, 0.02, mat('#22252c', { rough: 0.3, metal: 0.4 }), { r: 0.01 }), x, 0.08, 0.3),
          at(box(0.46, 0.36, 0.012, mat('#14181f', { rough: 0.15, emissive: '#3a2410', emissiveIntensity: 0.35 }), { r: 0.006 }), x, 0.14, 0.312),
          at(box(0.5, 0.03, 0.035, mat(METAL, { rough: 0.3, metal: 0.8 }), { r: 0.012 }), x, 0.68, 0.32),
          at(box(0.58, 0.14, 0.02, mat('#c5c9d0', { rough: 0.3, metal: 0.6 }), { r: 0.008 }), x, 0.72, 0.3),
        );
      } else if (slot.type === 'washer' || slot.type === 'dishwasher') {
        const inner = applianceFront({ drum: slot.type === 'washer' });
        inner.position.set(x, 0, 0.01);
        inner.scale.set(0.97, 1.0, 0.97);
        g.add(inner);
      }
    }
    if (upper) {
      g.add(
        at(box(width, 0.72, 0.35, front, { r: 0.008 }), 0, 1.48, -0.125),
        ...doorLines(width, 0.66, 1.51, 0.05, n, seam),
      );
    }
    return g;
  },

  fridge() {
    const body = mat('#c5c9d0', { rough: 0.35, metal: 0.5 });
    return group(
      at(box(0.7, 1.92, 0.68, body, { r: 0.025 }), 0, 0, 0),
      at(box(0.66, 0.008, 0.005, mat('#7c8088'), { r: 0 }), 0, 1.25, 0.34),
      at(box(0.02, 0.5, 0.03, mat('#70747c', { metal: 0.7, rough: 0.3 }), { r: 0.008 }), -0.26, 1.34, 0.35),
      at(box(0.02, 0.4, 0.03, mat('#70747c', { metal: 0.7, rough: 0.3 }), { r: 0.008 }), -0.26, 0.76, 0.35),
    );
  },

  bed({ width = 1.6, color = '#7f8fb5' }) {
    const depth = 2.1;
    const linen = mat('#f1efea', { rough: 1 });
    const g = group(
      at(box(width + 0.1, 0.26, depth + 0.04, mat(DARK_WOOD, { rough: 0.7 }), { r: 0.03 }), 0, 0.04, 0),
      at(box(width + 0.16, 1.02, 0.1, mat(darker(color, 0.6), { rough: 1 }), { r: 0.04 }), 0, 0, -depth / 2),
      at(box(width, 0.2, depth - 0.06, linen, { r: 0.07 }), 0, 0.28, 0.02),
      at(box(width + 0.05, 0.13, depth * 0.63, mat(color, { rough: 1 }), { r: 0.06 }), 0, 0.4, depth * 0.17),
      at(box(width + 0.06, 0.05, 0.3, mat(darker(color, 0.8), { rough: 1 }), { r: 0.02 }), 0, 0.5, depth * 0.36),
    );
    for (const sx of [-1, 1]) {
      const pillow = at(box(width / 2 - 0.14, 0.13, 0.42, linen, { r: 0.06 }), sx * width / 4, 0.46, -depth / 2 + 0.36);
      pillow.rotation.x = -0.18;
      g.add(pillow);
    }
    return g;
  },

  nightstand({ color = WOOD } = {}) {
    return group(
      at(box(0.46, 0.44, 0.4, mat(color, { rough: 0.6 }), { r: 0.015 }), 0, 0.06, 0),
      ...legs(0.46, 0.4, 0.06, mat(BLACK), 0.06, 0.014),
      at(box(0.4, 0.006, 0.005, mat(DARK_WOOD), { r: 0 }), 0, 0.28, 0.2),
    );
  },

  dresser({ width = 1.3, color = WHITE }) {
    const g = group(
      ...legs(width, 0.45, 0.1, mat(BLACK), 0.06, 0.015),
      at(box(width, 0.74, 0.45, mat(color, { rough: 0.6 }), { r: 0.015 }), 0, 0.1, 0),
      at(cyl(0.09, 0.07, 0.18, mat('#c9a15e', { rough: 0.4 })), width / 2 - 0.3, 0.84, 0),
    );
    for (let i = 1; i < 3; i++) g.add(at(box(width - 0.06, 0.006, 0.005, mat('#b9b6ae'), { r: 0 }), 0, 0.1 + 0.247 * i, 0.226));
    return g;
  },

  plant({ height = 1.2 }) {
    const rand = rng(Math.round(height * 1000));
    const leaves = [mat('#3f7d52', { rough: 0.9 }), mat('#4f9462', { rough: 0.9 }), mat('#35694a', { rough: 0.9 })];
    const g = group(
      at(cyl(0.17, 0.12, 0.3, mat('#d7d0c4', { rough: 0.8 })), 0, 0, 0),
      at(cyl(0.15, 0.15, 0.02, mat('#3a2c22', { rough: 1 })), 0, 0.285, 0),
      at(cyl(0.015, 0.02, height * 0.55, mat('#6b4a33', { rough: 1 }), 8), 0, 0.3, 0),
    );
    const count = Math.round(6 + height * 5);
    for (let i = 0; i < count; i++) {
      const t = i / (count - 1);
      const y = 0.5 + t * (height - 0.62);
      const spread = 0.28 * Math.sin(Math.PI * (0.25 + t * 0.7));
      const a = rand() * Math.PI * 2;
      const blob = new THREE.Mesh(new THREE.IcosahedronGeometry(0.13 + rand() * 0.1, 1), leaves[i % 3]);
      blob.position.set(Math.cos(a) * spread * rand(), y, Math.sin(a) * spread * rand());
      blob.scale.y = 0.75 + rand() * 0.3;
      g.add(blob);
    }
    return g;
  },

  vanity({ width = 1.0, color = WOOD }) {
    const mirror = new THREE.MeshStandardMaterial({ color: '#b9c7dc', roughness: 0.12, metalness: 0.9 });
    return group(
      at(box(width, 0.62, 0.48, mat(color, { rough: 0.6 }), { r: 0.012 }), 0, 0.2, 0),
      ...doorLines(width, 0.56, 0.23, 0.24, 2, mat(DARK_WOOD)),
      at(box(width + 0.03, 0.04, 0.5, mat(WHITE, { rough: 0.25 }), { r: 0.012 }), 0, 0.82, 0),
      at(cyl(0.19, 0.15, 0.1, mat(WHITE, { rough: 0.2 })), 0, 0.86, 0.02),
      at(cyl(0.012, 0.012, 0.2, mat(METAL, { rough: 0.2, metal: 0.9 }), 10), 0, 0.86, -0.18),
      at(box(width * 0.82, 0.8, 0.025, mirror, { r: 0.01 }), 0, 1.08, -0.225),
    );
  },

  // Width is the tub's length (the long side, turned by rot); 1.7 m default.
  bathtub({ width = 1.7 }) {
    const length = Math.max(0.8, width);
    return group(
      at(box(length, 0.56, 0.78, mat(WHITE, { rough: 0.25 }), { r: 0.1 }), 0, 0, 0),
      at(box(length - 0.2, 0.02, 0.58, mat('#9fd3ec', { rough: 0.1, emissive: '#1d4f6b', emissiveIntensity: 0.25 }), { r: 0.009 }), 0, 0.545, 0),
      at(cyl(0.014, 0.014, 0.2, mat(METAL, { rough: 0.2, metal: 0.9 }), 10), -length / 2 + 0.11, 0.56, 0),
    );
  },

  toilet() {
    const c = mat(WHITE, { rough: 0.25 });
    const bowl = at(cyl(0.19, 0.13, 0.4, c), 0, 0, 0.1);
    bowl.scale.z = 1.25;
    const lid = at(cyl(0.2, 0.2, 0.03, c), 0, 0.4, 0.1);
    lid.scale.z = 1.25;
    return group(at(box(0.38, 0.78, 0.17, c, { r: 0.03 }), 0, 0, -0.24), bowl, lid);
  },

  desk({ width = 1.4, screen = true, chairType = 'normal', color = WOOD }) {
    const c = chairType === 'normal' ? chair('#2b2e37') : officeChair();
    c.position.z = 0.52;
    c.rotation.y = Math.PI;
    const parts = [
      at(box(width, 0.04, 0.65, mat(color, { rough: 0.55 }), { r: 0.012 }), 0, 0.72, 0),
      ...legs(width, 0.65, 0.72, mat(BLACK), 0.06, 0.02),
      c,
    ];
    if (screen !== false) {
      parts.push(
        at(box(0.56, 0.34, 0.025, mat(BLACK, { rough: 0.3 }), { r: 0.008 }), 0, 0.88, -0.18),
        at(box(0.52, 0.3, 0.006, mat('#7fb2e5', { rough: 0.15, emissive: '#2c5f8a', emissiveIntensity: 0.55 }), { r: 0.004 }), 0, 0.9, -0.164),
        at(box(0.2, 0.1, 0.12, mat(BLACK), { r: 0.008 }), 0, 0.76, -0.18),
        at(box(0.42, 0.018, 0.15, mat('#23252c', { rough: 0.5 }), { r: 0.006 }), 0, 0.76, 0.08),
      );
    }
    return group(...parts);
  },

  // A MacBook, open: aluminium base, keyboard, glowing screen with the
  // notch. Sits on a desk with y around 0.76.
  macbook() {
    const alu = mat('#c8ccd2', { rough: 0.35, metal: 0.85 });
    const lid = group(
      at(box(0.325, 0.215, 0.008, alu, { r: 0.006 }), 0, 0, 0),
      at(computerScreen('macbook', 0.305, 0.195), 0, 0.012 + 0.195 / 2, 0.005),
      at(box(0.05, 0.012, 0.004, mat(BLACK), { r: 0.002 }), 0, 0.2, 0.005),
    );
    lid.position.set(0, 0.012, -0.105);
    lid.rotation.x = -0.32;
    return group(
      at(box(0.325, 0.014, 0.225, alu, { r: 0.006 }), 0, 0, 0),
      at(keyboardBox(0.27, 0.1), 0, 0.014, -0.04),
      at(box(0.11, 0.003, 0.07, mat('#b4b9c1', { rough: 0.4, metal: 0.6 }), { r: 0.003 }), 0, 0.014, 0.06),
      lid,
    );
  },

  // A desktop PC: tower with a glass side and glowing fans, monitor,
  // keyboard and mouse. On a desk with y around 0.76.
  pc() {
    const dark = mat('#1d1f26', { rough: 0.4, metal: 0.3 });
    const tower = group(
      at(box(0.2, 0.44, 0.42, dark, { r: 0.012 }), 0, 0, 0),
      at(towerGlass(), 0.1, 0.03, 0),
    );
    for (let i = 0; i < 3; i++) {
      const fan = at(cyl(0.045, 0.045, 0.008, new THREE.MeshStandardMaterial({ color: '#22303c', roughness: 0.3, emissive: '#2aa8d8', emissiveIntensity: 0 }), 20), 0.104, 0.06 + i * 0.13, -0.12);
      fan.name = 'computerFan';
      fan.rotation.z = Math.PI / 2;
      tower.add(fan);
    }
    tower.position.set(0.42, 0, -0.02);
    return group(
      tower,
      at(box(0.58, 0.36, 0.025, mat(BLACK, { rough: 0.3 }), { r: 0.008 }), -0.05, 0.14, -0.16),
      at(computerScreen('pc', 0.54, 0.32), -0.05, 0.16 + 0.32 / 2, -0.144),
      at(box(0.05, 0.14, 0.04, dark, { r: 0.006 }), -0.05, 0, -0.16),
      at(box(0.24, 0.015, 0.18, dark, { r: 0.006 }), -0.05, 0, -0.13),
      at(keyboardBox(0.44, 0.15, 0.018), -0.05, 0, 0.1),
      at(box(0.06, 0.03, 0.1, mat('#23252c', { rough: 0.4 }), { r: 0.014 }), 0.24, 0, 0.1),
    );
  },

  // A PlayStation 4: two slanted black slabs with the light strip along
  // the top front edge, lit while it is on.
  ps4() {
    const black = mat('#17181d', { rough: 0.35, metal: 0.2 });
    const slab = (y) => {
      const m = at(box(0.275, 0.026, 0.305, black, { r: 0.004 }), 0, y, 0);
      m.rotation.x = 0.1;
      return m;
    };
    const strip = at(box(0.24, 0.004, 0.006, new THREE.MeshStandardMaterial({
      color: '#101820', roughness: 0.4, emissive: '#4db2ff', emissiveIntensity: 0,
    })), 0, 0.052, 0.148);
    strip.name = 'consoleLightMat';
    const light = new THREE.PointLight('#4db2ff', 0, 1.2, 1.8);
    light.position.set(0, 0.12, 0.25);
    light.name = 'consoleLight';
    return group(slab(0.004), slab(0.03), strip, light);
  },

  // A PlayStation 5: black core between two white fins, blue LED strip
  // along the core. `orientation: 'horizontal'` lays it down (tombada);
  // default stands upright (plantada).
  ps5({ orientation } = {}) {
    const core = at(box(0.085, 0.39, 0.26, mat('#101114', { rough: 0.3, metal: 0.3 }), { r: 0.01 }), 0, 0.005, 0);
    const finMat = mat('#f2f3f5', { rough: 0.45 });
    const fins = [-1, 1].map((side) => {
      const fin = at(box(0.018, 0.4, 0.27, finMat, { r: 0.008 }), side * 0.055, 0, 0);
      fin.rotation.z = side * -0.045;
      return fin;
    });
    const strip = at(box(0.004, 0.34, 0.006, new THREE.MeshStandardMaterial({
      color: '#101820', roughness: 0.4, emissive: '#2f7bff', emissiveIntensity: 0,
    })), 0.046, 0.03, 0.128);
    strip.name = 'consoleLightMat';
    const light = new THREE.PointLight('#2f7bff', 0, 1.4, 1.8);
    light.position.set(0, 0.25, 0.3);
    light.name = 'consoleLight';
    const upright = group(core, ...fins, strip, light);
    if (orientation !== 'horizontal') return upright;
    const laid = group(upright);
    upright.rotation.z = Math.PI / 2;
    upright.position.y = 0.075;
    return laid;
  },

  // A Nintendo Switch in its dock: black dock, tablet rising above it
  // with a glowing screen and neon Joy-Con either side.
  switch() {
    const dock = at(box(0.165, 0.105, 0.055, mat('#1c1d22', { rough: 0.4 }), { r: 0.008 }), 0, 0, 0);
    const screen = at(box(0.17, 0.095, 0.012, new THREE.MeshStandardMaterial({
      color: '#0a0d12', roughness: 0.25, emissive: '#7fd4ff', emissiveIntensity: 0,
    }), { r: 0.004 }), 0, 0.075, 0.004);
    screen.name = 'consoleLightMat';
    const joy = (x, color) => at(box(0.036, 0.1, 0.016, mat(color, { rough: 0.45 }), { r: 0.008 }), x, 0.072, 0.004);
    const led = at(box(0.008, 0.008, 0.004, new THREE.MeshStandardMaterial({
      color: '#101820', emissive: '#39ff88', emissiveIntensity: 0,
    })), -0.06, 0.012, 0.03);
    led.name = 'consoleLightMat';
    const light = new THREE.PointLight('#7fd4ff', 0, 1.1, 1.8);
    light.position.set(0, 0.18, 0.25);
    light.name = 'consoleLight';
    return group(dock, screen, joy(-0.104, '#00c3e3'), joy(0.104, '#ff4554'), led, light);
  },

  wardrobe({ width = 1.6, height = 2.1, color = WHITE }) {
    return group(
      at(box(width, height, 0.6, mat(color, { rough: 0.6 }), { r: 0.015 }), 0, 0, 0),
      ...doorLines(width, height - 0.08, 0.04, 0.3, Math.max(2, Math.round(width / 0.55)), mat('#b9b6ae')),
    );
  },

  // A wardrobe built into the wall: floor to ceiling, doors flush with a
  // trim frame, no free-standing carcass. `doors` hinged leaves, or
  // `style: 'sliding'` panels on two tracks. Place it against a wall with
  // its back (local -z) on the wall line; depth is how far it stands out.
  builtInWardrobe({ width = 1.8, height = 2.6, depth = 0.6, doors, style = 'hinged', color = '#e8e2d6' }) {
    const face = mat(color, { rough: 0.55 });
    const panel = mat(darker(color, 0.88), { rough: 0.6 });
    // Built in: the whole structure is wall-coloured; only the doors
    // carry the chosen colour.
    const trim = mat('#e7e3db', { rough: 0.95 });
    // The structure stops a shadow gap short of the ceiling and a few
    // millimetres inside the footprint: a wardrobe filling its niche
    // exactly otherwise ends coplanar with the wall cap and the wall
    // faces it crosses, and those shared planes flicker (z-fighting)
    // while the camera moves. The gap reads as the usual shadow line.
    const structureH = height - 0.012;
    const structure = (mesh) => { mesh.name = 'wardrobeStructure'; return mesh; };
    const g = group(
      // Recessed plinth and the shadow gap under the doors.
      structure(at(box(width - 0.08, 0.07, depth - 0.1, trim, { r: 0.005 }), 0, 0, -0.02)),
      // Carcass cheeks and pelmet, mostly hidden behind the trim.
      structure(at(box(0.03, structureH, depth - 0.01, trim, { r: 0.004 }), -width / 2 + 0.02, 0, 0.005)),
      structure(at(box(0.03, structureH, depth - 0.01, trim, { r: 0.004 }), width / 2 - 0.02, 0, 0.005)),
      structure(at(box(width - 0.01, 0.05, depth - 0.01, trim, { r: 0.004 }), 0, structureH - 0.05, 0.005)),
      // Trim frame standing proud of the doors, like architrave round a doorway.
      structure(at(box(0.07, structureH, 0.03, trim, { r: 0.006 }), -width / 2 - 0.02, 0, depth / 2)),
      structure(at(box(0.07, structureH, 0.03, trim, { r: 0.006 }), width / 2 + 0.02, 0, depth / 2)),
      structure(at(box(width + 0.11, 0.07, 0.03, trim, { r: 0.006 }), 0, structureH - 0.07, depth / 2)),
    );
    const count = Math.max(1, Math.round(doors || Math.max(2, Math.round(width / 0.55))));
    const doorW = width / count;
    const doorH = height - 0.12;
    for (let i = 0; i < count; i++) {
      const x = -width / 2 + doorW * (i + 0.5);
      const z = style === 'sliding' ? depth / 2 - 0.02 - (i % 2) * 0.035 : depth / 2 - 0.015;
      g.add(at(box(doorW - 0.012, doorH, 0.03, face, { r: 0.006 }), x, 0.07, z));
      // Shaker-style inset panel.
      g.add(at(box(Math.max(0.1, doorW - 0.16), doorH - 0.24, 0.012, panel, { r: 0.004 }), x, 0.19, z + 0.012));
      if (style !== 'sliding') {
        const hx = x + (i % 2 === 0 ? doorW / 2 - 0.07 : -doorW / 2 + 0.07);
        g.add(at(cyl(0.011, 0.011, 0.22, mat(METAL, { rough: 0.3, metal: 0.8 }), 10), hx, 1.0, z + 0.035));
      }
    }
    return g;
  },

  bookshelf({ width = 1.0, height = 1.8, color = WOOD }) {
    const rand = rng(Math.round(width * 100 + height * 7));
    const wood = mat(color, { rough: 0.6 });
    const g = group(at(box(width, height, 0.04, wood, { r: 0 }), 0, 0, -0.14));
    for (const sx of [-1, 1]) g.add(at(box(0.03, height, 0.32, wood, { r: 0 }), sx * (width / 2 - 0.015), 0, 0));
    const shelves = Math.round(height / 0.38);
    const colors = ['#c9553f', '#3d6b8c', '#d8c9a8', '#4f9462', '#8b93a7', '#d9b98a'];
    for (let i = 0; i <= shelves; i++) {
      const y = (height - 0.03) * (i / shelves);
      g.add(at(box(width, 0.03, 0.32, wood, { r: 0 }), 0, y, 0));
      if (i === shelves) break;
      let x = -width / 2 + 0.06;
      while (x < width / 2 - 0.12) {
        const bw = 0.03 + rand() * 0.04;
        const bh = 0.2 + rand() * 0.1;
        g.add(at(box(bw, bh, 0.2, mat(colors[Math.floor(rand() * colors.length)], { rough: 0.9 }), { r: 0 }), x + bw / 2, y + 0.03, 0));
        x += bw + 0.004;
        if (rand() < 0.12) x += 0.12;
      }
    }
    return g;
  },

  sofaChaiseLeft({ width = 2.6, color = '#8b93a7' }) {
    return chaiseSofa(width, color, -1);
  },

  sofaChaiseRight({ width = 2.6, color = '#8b93a7' }) {
    return chaiseSofa(width, color, 1);
  },

  shower({ width = 0.9 }) {
    const glass = mat('#bfe0ea', { rough: 0.08, metal: 0.2, opacity: 0.32 });
    const frame = mat(METAL, { rough: 0.3, metal: 0.8 });
    const g = group(
      at(box(width, 0.06, 0.9, mat(WHITE, { rough: 0.25 }), { r: 0.02 }), 0, 0, 0),
      at(cyl(0.05, 0.05, 0.012, frame, 16), 0, 0.06, 0),
      at(box(width, 2.0, 0.015, glass, { r: 0 }), 0, 0.06, 0.45),
      at(box(0.015, 2.0, 0.9, glass, { r: 0 }), -width / 2, 0.06, 0),
      at(box(width + 0.02, 0.04, 0.04, frame, { r: 0.01 }), 0, 2.02, 0.45),
      at(box(0.04, 0.04, 0.92, frame, { r: 0.01 }), -width / 2, 2.02, 0),
      at(box(0.03, 0.5, 0.03, frame, { r: 0.01 }), width / 2 - 0.09, 0.85, 0.47),
      at(cyl(0.012, 0.012, 1.9, frame, 10), width / 2 - 0.12, 0.06, -0.38),
      at(cyl(0.11, 0.13, 0.03, frame, 20), width / 2 - 0.24, 1.98, -0.3),
      at(box(0.1, 0.16, 0.04, frame, { r: 0.015 }), width / 2 - 0.12, 1.0, -0.42),
    );
    return g;
  },

  washer() {
    return applianceFront({ drum: true });
  },

  dryer() {
    const g = applianceFront({ drum: true });
    return g;
  },

  dishwasher() {
    return applianceFront({});
  },

  oven() {
    const steel = mat('#c5c9d0', { rough: 0.3, metal: 0.6 });
    return group(
      at(box(0.6, 0.85, 0.6, steel, { r: 0.02 }), 0, 0, 0),
      at(box(0.6, 0.02, 0.6, mat('#0c0d10', { rough: 0.15 }), { r: 0 }), 0, 0.85, 0),
      at(box(0.5, 0.42, 0.01, mat('#14181f', { rough: 0.15, emissive: '#3a2410', emissiveIntensity: 0.35 }), { r: 0 }), 0, 0.14, 0.3),
      at(box(0.52, 0.03, 0.035, mat(METAL, { rough: 0.3, metal: 0.8 }), { r: 0.012 }), 0, 0.6, 0.315),
      at(box(0.16, 0.05, 0.01, mat('#10151f', { rough: 0.2, emissive: '#c9553f', emissiveIntensity: 0.5 }), { r: 0 }), 0, 0.74, 0.305),
    );
  },

  bidet() {
    const c = mat(WHITE, { rough: 0.22 });
    const bowl = at(cyl(0.2, 0.12, 0.38, c, 28), 0, 0, 0.06);
    bowl.scale.z = 1.35;
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.185, 0.022, 12, 36), c);
    rim.rotation.x = Math.PI / 2;
    rim.scale.set(1, 1.35, 1);
    rim.position.set(0, 0.4, 0.06);
    const water = at(cyl(0.15, 0.15, 0.012, mat('#9fd3ec', { rough: 0.1, emissive: '#1d4f6b', emissiveIntensity: 0.2 }), 28), 0, 0.385, 0.08);
    water.scale.z = 1.3;
    const faucet = at(cyl(0.013, 0.013, 0.17, mat(METAL, { rough: 0.2, metal: 0.9 }), 10), 0, 0.4, -0.2);
    const spout = at(cyl(0.011, 0.011, 0.14, mat(METAL, { rough: 0.2, metal: 0.9 }), 10), 0, 0.555, -0.14);
    spout.rotation.x = Math.PI / 2;
    const lever = at(box(0.09, 0.015, 0.025, mat(METAL, { rough: 0.25, metal: 0.85 }), { r: 0.006 }), 0, 0.585, -0.2);
    return group(bowl, rim, water, faucet, spout, lever,
      at(box(0.34, 0.3, 0.12, c, { r: 0.03 }), 0, 0, -0.24));
  },

  outdoorSet({ width = 1.5, chairs = 4 }) {
    const top = mat('#8a6a4a', { rough: 0.8 });
    const g = group(
      at(box(width, 0.045, 0.9, top, { r: 0.015 }), 0, 0.7, 0),
      ...legs(width, 0.9, 0.7, mat('#4a4d55', { rough: 0.6 }), 0.08, 0.025),
      at(cyl(0.02, 0.02, 1.5, mat(WOOD, { rough: 0.7 }), 10), 0, 0.7, 0),
      at(cyl(0.02, 1.05, 0.32, mat('#e4dcc8', { rough: 1 }), 10), 0, 1.95, 0),
    );
    const perSide = Math.ceil(chairs / 2);
    for (let i = 0; i < chairs; i++) {
      const side = i < perSide ? 1 : -1;
      const k = i < perSide ? i : i - perSide;
      const n = i < perSide ? perSide : chairs - perSide;
      const c = chair('#5a6b5a');
      c.position.set(-width / 2 + (width / n) * (k + 0.5), 0, side * 0.68);
      c.rotation.y = side > 0 ? Math.PI : 0;
      g.add(c);
    }
    return g;
  },

  sunLounger({ color = '#d8d2c4' }) {
    const fabric = mat(color, { rough: 1 });
    const frame = mat('#6b4a33', { rough: 0.7 });
    const back = at(box(0.62, 0.05, 0.72, fabric, { r: 0.02 }), 0, 0.32, -0.62);
    back.rotation.x = 0.62;
    const pillow = at(box(0.4, 0.09, 0.24, mat(WHITE, { rough: 1 }), { r: 0.04 }), 0, 0.62, -0.82);
    pillow.rotation.x = 0.62;
    return group(
      at(box(0.66, 0.06, 1.25, frame, { r: 0.015 }), 0, 0.24, 0.28),
      at(box(0.62, 0.05, 1.2, fabric, { r: 0.02 }), 0, 0.3, 0.28),
      back, pillow,
      ...legs(0.66, 1.8, 0.24, frame, 0.07, 0.02),
    );
  },

  // Terrace egg chair in black rattan with a white seat cushion: a woven
  // shell open at the front, its back rising higher than the sides.
  rattanEggChair({ width = 0.78, color = RATTAN }) {
    const { shell, rib, cushion } = rattanMats(color);
    const profile = [[0.24, 0.02], [0.31, 0.08], [0.36, 0.22], [0.385, 0.42], [0.38, 0.62], [0.345, 0.78]];
    const lift = 0.18;
    const from = 0.82;
    const to = Math.PI * 2 - 0.82;
    const lathe = new THREE.LatheGeometry(
      profile.map(([r, y]) => new THREE.Vector2(r, y)), 36, from, to - from,
    );
    // Raise the back of the shell above the sides, egg-fashion.
    const pos = lathe.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i); const y = pos.getY(i); const z = pos.getZ(i);
      const back = Math.max(0, -z / (Math.hypot(x, z) || 1));
      pos.setY(i, y + lift * Math.pow(back, 1.5) * Math.pow(y / 0.78, 2));
    }
    lathe.computeVertexNormals();
    const g = group(new THREE.Mesh(lathe, shell));
    // Woven bands round the shell and ribs up it, following the raised back.
    for (const [r, y] of profile.slice(1)) {
      const points = [];
      for (let i = 0; i <= 24; i++) points.push(profilePoint([r + 0.004, y], from + (to - from) * (i / 24), lift));
      g.add(tube(points, y > 0.7 ? 0.016 : 0.007, rib));
    }
    for (let i = 0; i <= 12; i++) {
      const angle = from + (to - from) * (i / 12);
      g.add(tube(profile.map(([r, y]) => profilePoint([r + 0.004, y], angle, lift)), 0.006, rib));
    }
    const seat = at(cyl(0.28, 0.26, 0.11, cushion, 28), 0, 0.32, 0.02);
    seat.scale.z = 1.08;
    const backPad = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), cushion);
    backPad.scale.set(0.27, 0.33, 0.09);
    backPad.position.set(0, 0.58, -0.2);
    backPad.rotation.x = -0.18;
    const base = new THREE.Mesh(new THREE.TorusGeometry(0.25, 0.018, 8, 32), rib);
    base.rotation.x = Math.PI / 2;
    base.position.y = 0.025;
    g.add(seat, backPad, base);
    const s = width / 0.78;
    g.scale.set(s, 1, s);
    return g;
  },

  // Round rattan pouf with a thick white cushion on top, footstool to the
  // egg chair.
  rattanPouf({ width = 0.58, color = RATTAN }) {
    const { shell, rib, cushion } = rattanMats(color);
    const g = group(
      at(cyl(0.27, 0.24, 0.34, shell, 32), 0, 0.01, 0),
      at(cyl(0.27, 0.275, 0.09, cushion, 32), 0, 0.34, 0),
    );
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.255, 0.035, 10, 36), cushion);
    rim.rotation.x = Math.PI / 2;
    rim.position.y = 0.425;
    g.add(rim);
    for (const y of [0.08, 0.17, 0.26, 0.34]) {
      const r = 0.24 + (0.27 - 0.24) * ((y - 0.01) / 0.34) + 0.004;
      const band = new THREE.Mesh(new THREE.TorusGeometry(r, 0.007, 6, 40), rib);
      band.rotation.x = Math.PI / 2;
      band.position.y = y;
      g.add(band);
    }
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      g.add(tube([
        new THREE.Vector3(Math.sin(a) * 0.244, 0.02, Math.cos(a) * 0.244),
        new THREE.Vector3(Math.sin(a) * 0.274, 0.34, Math.cos(a) * 0.274),
      ], 0.006, rib));
    }
    const s = width / 0.58;
    g.scale.set(s, 1, s);
    return g;
  },

  // Round rattan side table on an hourglass pedestal, between the egg
  // chairs. `plant: true` stands a basket of greenery on it, as in the photo
  // this set was modelled from.
  rattanSideTable({ width = 0.54, color = RATTAN, plant = false }) {
    const { shell, rib } = rattanMats(color);
    const profile = [[0.2, 0.01], [0.19, 0.06], [0.135, 0.2], [0.13, 0.3], [0.19, 0.43], [0.23, 0.47]];
    const lathe = new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), 32);
    const g = group(
      new THREE.Mesh(lathe, shell),
      at(cyl(0.26, 0.25, 0.045, shell, 36), 0, 0.47, 0),
    );
    for (const [r, y] of profile.slice(1)) {
      const band = new THREE.Mesh(new THREE.TorusGeometry(r + 0.004, 0.007, 6, 40), rib);
      band.rotation.x = Math.PI / 2;
      band.position.y = y;
      g.add(band);
    }
    const topRim = new THREE.Mesh(new THREE.TorusGeometry(0.255, 0.012, 8, 44), rib);
    topRim.rotation.x = Math.PI / 2;
    topRim.position.y = 0.512;
    g.add(topRim);
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2;
      g.add(tube(profile.map(([r, y]) => new THREE.Vector3(Math.sin(a) * (r + 0.004), y, Math.cos(a) * (r + 0.004))), 0.006, rib));
    }
    if (plant) {
      const basket = mat('#b08d57', { rough: 1 });
      const leaf = mat('#4a7a3d', { rough: 1 });
      const leafDark = mat('#375e2e', { rough: 1 });
      g.add(at(cyl(0.11, 0.085, 0.13, basket, 20), 0, 0.515, 0));
      const rand = rng(23);
      for (let i = 0; i < 9; i++) {
        const a = rand() * Math.PI * 2;
        const blob = new THREE.Mesh(new THREE.IcosahedronGeometry(0.055 + rand() * 0.04, 1), i % 2 ? leaf : leafDark);
        blob.position.set(Math.sin(a) * 0.07 * rand(), 0.68 + rand() * 0.09, Math.cos(a) * 0.07 * rand());
        blob.scale.y = 0.75;
        g.add(blob);
      }
    }
    const s = width / 0.54;
    g.scale.set(s, 1, s);
    return g;
  },

  crib({ color = WHITE }) {
    const wood = mat(color, { rough: 0.6 });
    const g = group(
      at(box(1.24, 0.12, 0.64, mat('#f1efea', { rough: 1 }), { r: 0.04 }), 0, 0.32, 0),
      at(box(0.7, 0.05, 0.58, mat('#a8c4dd', { rough: 1 }), { r: 0.02 }), 0.22, 0.42, 0),
    );
    for (const sz of [-1, 1]) {
      g.add(at(box(1.3, 0.05, 0.04, wood, { r: 0.01 }), 0, 0.88, sz * 0.32));
      g.add(at(box(1.3, 0.05, 0.04, wood, { r: 0.01 }), 0, 0.18, sz * 0.32));
      for (let i = 0; i < 11; i++) g.add(at(box(0.025, 0.66, 0.025, wood, { r: 0 }), -0.6 + i * 0.12, 0.22, sz * 0.32));
    }
    for (const sx of [-1, 1]) {
      g.add(at(box(0.05, 0.95, 0.68, wood, { r: 0.02 }), sx * 0.65, 0, 0));
    }
    return g;
  },

  fireplace({ width = 1.3 }) {
    const stone = mat('#8d8578', { rough: 0.95 });
    return group(
      at(box(width, 1.15, 0.42, stone, { r: 0.02 }), 0, 0, 0),
      at(box(width + 0.12, 0.06, 0.5, mat(WOOD, { rough: 0.55 }), { r: 0.015 }), 0, 1.15, 0),
      at(box(width * 0.55, 0.62, 0.03, mat('#171310', { rough: 1 }), { r: 0 }), 0, 0.08, 0.2),
      at(box(width * 0.42, 0.3, 0.02, mat('#e2703a', { rough: 1, emissive: '#c24e12', emissiveIntensity: 1.1 }), { r: 0.01 }), 0, 0.12, 0.215),
      at(box(width * 0.3, 0.16, 0.02, mat('#f2b04a', { rough: 1, emissive: '#e08a1e', emissiveIntensity: 1.2 }), { r: 0.01 }), 0, 0.12, 0.225),
      at(box(width + 0.2, 0.04, 0.62, stone, { r: 0.01 }), 0, 0, 0.08),
    );
  },

  bench({ width = 1.2, color = '#c9b8a3' }) {
    return group(
      at(box(width, 0.16, 0.42, mat(color, { rough: 1 }), { r: 0.05 }), 0, 0.3, 0),
      at(box(width - 0.08, 0.26, 0.36, mat(WOOD, { rough: 0.65 }), { r: 0.015 }), 0, 0.04, 0),
      ...legs(width, 0.42, 0.08, mat(BLACK), 0.07, 0.015),
    );
  },

  shoeCabinet({ width = 0.9, color = WHITE }) {
    const g = group(
      at(box(width, 1.05, 0.3, mat(color, { rough: 0.6 }), { r: 0.015 }), 0, 0.06, 0),
      ...legs(width, 0.3, 0.06, mat(BLACK), 0.06, 0.014),
    );
    for (let i = 1; i < 3; i++) g.add(at(box(width - 0.06, 0.006, 0.005, mat('#b9b6ae'), { r: 0 }), 0, 0.06 + 0.35 * i, 0.151));
    for (let i = 0; i < 3; i++) g.add(at(box(0.18, 0.02, 0.02, mat(METAL, { metal: 0.7, rough: 0.3 }), { r: 0.008 }), 0, 0.32 + 0.35 * i, 0.16));
    return g;
  },


  // Wall-mounted electric water heater; hang it with "y" in the plan.
  // smart: true adds a glowing status ring and temperature display.
  waterHeater({ smart = false, color = '#f0f0ee' }) {
    const body = mat(color, { rough: 0.3, metal: 0.2 });
    const pipe = mat(METAL, { rough: 0.25, metal: 0.85 });
    const parts = [
      at(cyl(0.24, 0.24, 0.78, body, 28), 0, 0.06, 0),
      at(cyl(0.2, 0.24, 0.07, body, 28), 0, 0.84, 0),
      at(cyl(0.24, 0.19, 0.07, mat('#d4d7dd', { rough: 0.4 }), 28), 0, 0, 0),
      at(cyl(0.016, 0.016, 0.16, pipe, 10), -0.1, -0.14, 0),
      at(cyl(0.016, 0.016, 0.16, pipe, 10), 0.1, -0.14, 0),
      at(cyl(0.024, 0.024, 0.035, mat('#3d6b8c', { rough: 0.4 }), 14), -0.1, -0.17, 0),
      at(cyl(0.024, 0.024, 0.035, mat('#c9553f', { rough: 0.4 }), 14), 0.1, -0.17, 0),
      at(box(0.3, 0.05, 0.03, mat('#9aa0ab', { rough: 0.5, metal: 0.5 }), { r: 0.01 }), 0, 0.68, -0.24),
    ];
    if (smart) {
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(0.242, 0.008, 10, 44),
        mat('#35c4e8', { rough: 0.3, emissive: '#1899c2', emissiveIntensity: 1.4 }),
      );
      ring.rotation.x = Math.PI / 2;
      ring.position.y = 0.3;
      parts.push(ring);
      parts.push(at(box(0.13, 0.07, 0.012, mat('#0d1420', { rough: 0.15, emissive: '#1d5f8a', emissiveIntensity: 0.7 }), { r: 0.006 }), 0, 0.52, 0.238));
      const dot = at(cyl(0.008, 0.008, 0.01, mat('#35c4e8', { emissive: '#1899c2', emissiveIntensity: 1.6 }), 10), 0.09, 0.44, 0.232);
      dot.rotation.x = Math.PI / 2;
      parts.push(dot);
    } else {
      const dial = at(cyl(0.035, 0.035, 0.03, mat('#2f3239', { rough: 0.4 }), 20), 0, 0.34, 0.23);
      dial.rotation.x = Math.PI / 2;
      parts.push(dial);
      parts.push(at(box(0.006, 0.018, 0.006, mat('#c9553f'), { r: 0 }), 0, 0.395, 0.25));
    }
    return group(parts);
  },

  microwave({ smart = false }) {
    const body = mat('#c9ccd4', { rough: 0.3, metal: 0.55 });
    const parts = [
      at(box(0.5, 0.3, 0.36, body, { r: 0.02 }), 0, 0.02, 0),
      at(box(0.34, 0.22, 0.015, mat('#10151f', { rough: 0.12, emissive: smart ? '#7a4a12' : '#000000', emissiveIntensity: smart ? 0.5 : 0 }), { r: 0.008 }), -0.06, 0.06, 0.18),
      at(box(0.09, 0.22, 0.012, mat('#8f959f', { rough: 0.35, metal: 0.5 }), { r: 0.006 }), 0.185, 0.06, 0.18),
      at(box(0.07, 0.035, 0.01, mat('#0d1420', { rough: 0.15, emissive: '#1d5f8a', emissiveIntensity: 0.6 }), { r: 0.004 }), 0.185, 0.23, 0.188),
    ];
    const dial = at(cyl(0.026, 0.026, 0.025, mat('#9aa0ab', { rough: 0.3, metal: 0.7 }), 18), 0.185, 0.1, 0.185);
    dial.rotation.x = Math.PI / 2;
    parts.push(dial);
    if (smart) parts.push(at(box(0.5, 0.012, 0.012, mat('#35c4e8', { emissive: '#1899c2', emissiveIntensity: 1.3 }), { r: 0.004 }), 0, 0.325, 0.17));
    return group(parts);
  },

  // Capsule machine, Nespresso-style: slim body, lever on top, spout and cup.
  coffeeMaker({ smart = false }) {
    const body = mat('#c9ccd4', { rough: 0.3, metal: 0.55 });
    const dark = mat('#2b2e36', { rough: 0.4, metal: 0.3 });
    const parts = [
      at(box(0.13, 0.3, 0.34, body, { r: 0.03 }), 0, 0.03, -0.03),
      at(box(0.1, 0.22, 0.08, mat('#9fd3ec', { rough: 0.15, emissive: '#1d4f6b', emissiveIntensity: 0.25 }), { r: 0.02 }), 0, 0.05, -0.22),
      at(box(0.11, 0.05, 0.16, dark, { r: 0.02 }), 0, 0.33, 0.02),
      at(box(0.03, 0.015, 0.2, dark, { r: 0.006 }), 0, 0.375, 0.06),
      at(box(0.07, 0.07, 0.05, dark, { r: 0.015 }), 0, 0.24, 0.15),
      at(cyl(0.01, 0.01, 0.04, mat(METAL, { rough: 0.25, metal: 0.85 }), 10), 0, 0.2, 0.16),
      at(box(0.12, 0.025, 0.14, dark, { r: 0.008 }), 0, 0.03, 0.15),
      at(cyl(0.032, 0.026, 0.055, mat(WHITE, { rough: 0.3 }), 16), 0, 0.055, 0.16),
      at(cyl(0.026, 0.026, 0.008, mat('#4a2c17', { rough: 0.25 }), 16), 0, 0.1, 0.16),
    ];
    if (smart) {
      const dot = at(cyl(0.009, 0.009, 0.01, mat('#35c4e8', { emissive: '#1899c2', emissiveIntensity: 1.6 }), 10), 0.04, 0.36, 0.1);
      dot.rotation.x = Math.PI / 2;
      parts.push(dot);
    }
    return group(parts);
  },

  // Bean-to-cup superautomatic: hopper on top, display, twin spouts, milk jug.
  coffeeMakerAuto({ smart = false }) {
    const body = mat('#d8d2c4', { rough: 0.4, metal: 0.2 });
    const dark = mat('#2b2e36', { rough: 0.4, metal: 0.3 });
    const steel = mat('#b8bec9', { rough: 0.25, metal: 0.8 });
    const parts = [
      at(box(0.26, 0.4, 0.42, body, { r: 0.03 }), 0, 0.02, -0.02),
      at(box(0.2, 0.09, 0.24, dark, { r: 0.02 }), 0, 0.42, -0.08),
      at(box(0.16, 0.03, 0.18, mat('#4a2c17', { rough: 0.6 }), { r: 0.01 }), 0, 0.5, -0.08),
      at(box(0.17, 0.11, 0.012, mat('#0d1420', { rough: 0.15, emissive: '#1d5f8a', emissiveIntensity: 0.7 }), { r: 0.006 }), 0, 0.3, 0.195),
      at(box(0.14, 0.07, 0.06, steel, { r: 0.015 }), 0, 0.18, 0.18),
      at(cyl(0.008, 0.008, 0.04, steel, 8), -0.03, 0.14, 0.2),
      at(cyl(0.008, 0.008, 0.04, steel, 8), 0.03, 0.14, 0.2),
      at(box(0.24, 0.025, 0.16, steel, { r: 0.008 }), 0, 0.02, 0.16),
      at(cyl(0.034, 0.028, 0.06, mat(WHITE, { rough: 0.3 }), 16), -0.05, 0.045, 0.17),
      at(cyl(0.034, 0.028, 0.06, mat(WHITE, { rough: 0.3 }), 16), 0.05, 0.045, 0.17),
      at(cyl(0.028, 0.028, 0.008, mat('#4a2c17', { rough: 0.25 }), 16), -0.05, 0.095, 0.17),
      at(cyl(0.028, 0.028, 0.008, mat('#4a2c17', { rough: 0.25 }), 16), 0.05, 0.095, 0.17),
    ];
    if (smart) parts.push(at(box(0.26, 0.012, 0.012, mat('#35c4e8', { emissive: '#1899c2', emissiveIntensity: 1.3 }), { r: 0.004 }), 0, 0.425, 0.19));
    return group(parts);
  },

  // A straight flight up to the floor above: you step on at the front (+z) and climb towards the back.
  stairs({ width = 1, depth = 2.8, height = 2.9 }) {
    const steps = Math.max(3, Math.round(height / 0.18));
    const rise = height / steps;
    const run = depth / steps;
    const body = mat('#d9d4cb', { rough: 0.9 });
    const tread = mat(WOOD, { rough: 0.6 });
    const g = new THREE.Group();
    for (let i = 0; i < steps; i++) {
      const z = depth / 2 - run * (i + 0.5);
      g.add(at(box(width, rise * i + rise - 0.03, run, body, { r: 0 }), 0, 0, z));
      g.add(at(box(width + 0.02, 0.03, run + 0.02, tread, { r: 0.008 }), 0, rise * (i + 1) - 0.03, z));
    }
    // A handrail along the open side.
    const rail = mat(BLACK, { rough: 0.5 });
    const slope = Math.atan2(height, depth);
    const length = Math.hypot(height, depth);
    const bar = at(box(0.04, 0.04, length, rail, { r: 0.015 }), width / 2 - 0.03, height / 2 + 0.9, 0);
    bar.rotation.x = slope;
    g.add(bar);
    for (const t of [0.1, 0.5, 0.9]) {
      g.add(at(box(0.025, 0.9, 0.025, rail, { r: 0 }), width / 2 - 0.03, height * t, depth / 2 - depth * t));
    }
    return g;
  },
  // Cheval standing mirror: white frame on a trestle stand, tilted back,
  // with a real planar reflection (Reflector) instead of fake glass.
  mirror({ color = WHITE }) {
    const frame = mat(color, { rough: 0.55 });
    const g = new THREE.Group();
    const panel = new THREE.Group();
    panel.position.set(0, 0.95, 0);
    panel.rotation.x = -0.09;
    const W = 0.46, H = 1.5, T = 0.045;
    panel.add(at(box(W, H, 0.035, frame, { r: 0.008 }), 0, -H / 2, -0.02));
    const glass = new Reflector(new THREE.PlaneGeometry(W - 2 * T, H - 2 * T), {
      clipBias: 0.003, textureWidth: 512, textureHeight: 1024, color: 0xb8c4cc,
    });
    glass.position.set(0, 0, 0.001);
    glass.name = 'mirrorGlass';
    panel.add(glass);
    for (const sx of [-1, 1]) {
      panel.add(at(box(T, H, 0.05, frame, { r: 0.006 }), sx * (W / 2 - T / 2), -H / 2, 0));
    }
    panel.add(at(box(W, T, 0.05, frame, { r: 0.006 }), 0, -T / 2, 0));
    panel.add(at(box(W, T, 0.05, frame, { r: 0.006 }), 0, -H + T / 2, 0));
    panel.position.y = 1.72;
    g.add(panel);
    for (const sx of [-1, 1]) {
      g.add(at(box(0.04, 1.05, 0.04, frame, { r: 0.006 }), sx * 0.27, 0, -0.03));
      const foot = at(box(0.045, 0.05, 0.52, frame, { r: 0.01 }), sx * 0.27, 0, 0);
      g.add(foot);
      const knob = cyl(0.018, 0.018, 0.03, mat(METAL, { rough: 0.35, metal: 0.7 }));
      knob.rotation.z = Math.PI / 2;
      g.add(at(knob, sx * 0.3, 0.95, -0.03));
    }
    g.add(at(box(0.58, 0.05, 0.04, frame, { r: 0.006 }), 0, 0.16, -0.03));
    return g;
  },

  // Google Nest Mini: a flattened fabric dome with the four colour dots.
  nestMini({ color = '#d8d5cf' }) {
    const g = new THREE.Group();
    const dome = new THREE.Mesh(new THREE.SphereGeometry(0.085, 36, 20), mat(color, { rough: 1 }));
    dome.scale.y = 0.42;
    dome.position.y = 0.012;
    g.add(dome);
    g.add(at(cyl(0.07, 0.078, 0.014, mat('#b9b5ad', { rough: 0.7 })), 0, 0, 0));
    ['#4285f4', '#ea4335', '#fbbc05', '#34a853'].forEach((c, i) => {
      const dot = new THREE.Mesh(new THREE.CircleGeometry(0.007, 16),
        new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 0.35 }));
      dot.rotation.x = -Math.PI / 2;
      dot.position.set((i - 1.5) * 0.026, 0.048 - Math.abs(i - 1.5) * 0.004, 0);
      dot.name = 'speakerDot'; dot.userData.phase = i;
      g.add(dot);
    });
    g.add(speakerFx(0.055, '#4285f4'));
    return g;
  },

  // Amazon Echo Dot: a fabric sphere on a flat base, cyan ring underneath.
  echoDot({ color = '#3a4149' }) {
    const g = new THREE.Group();
    const ball = new THREE.Mesh(new THREE.SphereGeometry(0.082, 36, 24), mat(color, { rough: 1 }));
    ball.position.y = 0.082;
    g.add(ball);
    g.add(at(cyl(0.062, 0.068, 0.016, mat('#22262c', { rough: 0.6 })), 0, 0, 0));
    g.add(speakerFx(0.018, '#00caff'));
    return g;
  },

  // Amazon Echo Show: a tilted screen on a wedge base; the screen shows
  // the cover art while music plays.
  echoShow({ color = '#2b2f36' }) {
    const g = new THREE.Group();
    const wedge = at(box(0.3, 0.05, 0.14, mat(color, { rough: 0.7 }), { r: 0.02 }), 0, 0, -0.01);
    g.add(wedge);
    const panel = new THREE.Group();
    panel.position.set(0, 0.045, 0.02);
    panel.rotation.x = -0.28;
    panel.add(at(box(0.3, 0.19, 0.018, mat(color, { rough: 0.5 }), { r: 0.008 }), 0, 0, -0.01));
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.28, 0.17),
      new THREE.MeshStandardMaterial({ map: speakerScreenTexture(), emissive: '#ffffff', emissiveIntensity: 0.55, emissiveMap: null, roughness: 0.35 }));
    screen.material.emissiveMap = screen.material.map;
    screen.position.set(0, 0.095, 0.001);
    screen.name = 'speakerScreen';
    panel.add(screen);
    const cam = new THREE.Mesh(new THREE.CircleGeometry(0.004, 12), mat('#101216', { rough: 0.3 }));
    cam.position.set(0, 0.182, 0.001);
    panel.add(cam);
    g.add(panel);
    g.add(speakerFx(0.26, '#00caff'));
    return g;
  },

  // Apple HomePod: a tapered mesh cylinder with a glowing top disc.
  homepod({ color = '#e8e6e1' }) {
    const g = new THREE.Group();
    g.add(at(cyl(0.082, 0.09, 0.185, mat(color, { rough: 1 }), 40), 0, 0.004, 0));
    g.add(at(cyl(0.088, 0.09, 0.008, mat(darker(color, 0.85), { rough: 0.8 }), 40), 0, 0, 0));
    const swirl = document.createElement('canvas');
    swirl.width = swirl.height = 128;
    const sctx = swirl.getContext('2d');
    const grad = sctx.createConicGradient(0, 64, 64);
    grad.addColorStop(0, '#f472b6'); grad.addColorStop(0.3, '#a78bfa');
    grad.addColorStop(0.55, '#38bdf8'); grad.addColorStop(0.8, '#fbbf24');
    grad.addColorStop(1, '#f472b6');
    sctx.fillStyle = grad; sctx.fillRect(0, 0, 128, 128);
    const swirlTex = new THREE.CanvasTexture(swirl);
    swirlTex.colorSpace = THREE.SRGBColorSpace;
    const top = new THREE.Mesh(new THREE.CircleGeometry(0.068, 36),
      new THREE.MeshStandardMaterial({ map: swirlTex, emissive: '#ffffff', emissiveMap: swirlTex, emissiveIntensity: 0.12, roughness: 0.4 }));
    top.rotation.x = -Math.PI / 2;
    top.position.y = 0.19;
    top.name = 'speakerTop';
    g.add(top);
    g.add(speakerFx(0.195, '#a78bfa'));
    return g;
  },

  // Apple HomePod mini: a small fabric sphere (9.8 cm across, 8.4 cm tall)
  // with a flat touch top that glows with the Siri swirl while playing.
  homepodMini({ color = '#f2f1ed' }) {
    const g = new THREE.Group();
    // Procedural acoustic-mesh weave as a bump map over the fabric colour.
    const weave = document.createElement('canvas');
    weave.width = weave.height = 128;
    const wctx = weave.getContext('2d');
    wctx.fillStyle = '#808080'; wctx.fillRect(0, 0, 128, 128);
    for (let y = 0; y < 16; y += 1) for (let x = 0; x < 16; x += 1) {
      wctx.fillStyle = (x + y) % 2 ? '#a8a8a8' : '#585858';
      wctx.beginPath();
      wctx.arc(x * 8 + 4, y * 8 + 4, 2.6, 0, Math.PI * 2);
      wctx.fill();
    }
    const bump = new THREE.CanvasTexture(weave);
    bump.wrapS = bump.wrapT = THREE.RepeatWrapping;
    bump.repeat.set(10, 6);
    const fabric = new THREE.MeshStandardMaterial({ color, roughness: 1, bumpMap: bump, bumpScale: 0.6 });
    const ball = new THREE.Mesh(new THREE.SphereGeometry(0.049, 40, 28), fabric);
    ball.scale.y = 0.86;
    ball.position.y = 0.042;
    g.add(ball);
    // Flat base it stands on.
    g.add(at(cyl(0.03, 0.034, 0.006, mat(darker(color, 0.8), { rough: 0.8 }), 32), 0, 0, 0));
    // Flat-ish touch surface with the Siri swirl, scaled from the HomePod.
    const swirl = document.createElement('canvas');
    swirl.width = swirl.height = 128;
    const sctx = swirl.getContext('2d');
    const grad = sctx.createConicGradient(0, 64, 64);
    grad.addColorStop(0, '#f472b6'); grad.addColorStop(0.3, '#a78bfa');
    grad.addColorStop(0.55, '#38bdf8'); grad.addColorStop(0.8, '#fbbf24');
    grad.addColorStop(1, '#f472b6');
    sctx.fillStyle = grad; sctx.fillRect(0, 0, 128, 128);
    const swirlTex = new THREE.CanvasTexture(swirl);
    swirlTex.colorSpace = THREE.SRGBColorSpace;
    const top = new THREE.Mesh(new THREE.CircleGeometry(0.03, 32),
      new THREE.MeshStandardMaterial({ map: swirlTex, emissive: '#ffffff', emissiveMap: swirlTex, emissiveIntensity: 0.12, roughness: 0.35 }));
    top.rotation.x = -Math.PI / 2;
    top.position.y = 0.0835;
    top.name = 'speakerTop';
    g.add(top);
    // Touch-surface rim in a shade of the fabric colour.
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.031, 0.0025, 10, 36), mat(darker(color, 0.9), { rough: 0.5 }));
    rim.rotation.x = Math.PI / 2;
    rim.position.y = 0.0825;
    g.add(rim);
    g.add(speakerFx(0.09, '#a78bfa'));
    return g;
  },

  // LG-style soundbar: a long low bar, fabric front, little display.
  soundbar({ width = 1.1, color = '#26292f' }) {
    const g = new THREE.Group();
    g.add(at(box(width, 0.065, 0.1, mat(color, { rough: 0.65 }), { r: 0.018 }), 0, 0.004, 0));
    g.add(at(box(width - 0.06, 0.045, 0.012, mat('#17191d', { rough: 1 }), { r: 0.006 }), 0, 0.014, 0.048));
    for (const sx of [-1, 1]) {
      const cap = at(cyl(0.032, 0.032, 0.012, mat('#3a3e45', { rough: 0.5, metal: 0.4 }), 24), sx * (width / 2 - 0.03), 0.012, 0.05);
      cap.rotation.x = Math.PI / 2;
      g.add(cap);
    }
    const display = new THREE.Mesh(new THREE.PlaneGeometry(0.09, 0.02),
      new THREE.MeshStandardMaterial({ color: '#0b0d10', emissive: '#7dd3fc', emissiveIntensity: 0.5 }));
    display.position.set(0, 0.038, 0.055);
    display.name = 'speakerTop';
    g.add(display);
    for (let i = 0; i < 7; i += 1) {
      const led = new THREE.Mesh(new THREE.CircleGeometry(0.004, 12),
        new THREE.MeshStandardMaterial({ color: '#7dd3fc', emissive: '#38bdf8', emissiveIntensity: 0.15 }));
      led.position.set((i - 3) * 0.035, 0.06, 0.052);
      led.name = 'speakerDot'; led.userData.phase = i;
      g.add(led);
    }
    g.add(speakerFx(0.085, '#e60012'));
    return g;
  },

  // Original Google Home: a tall truncated cone, white top with the four
  // colour dots, grey fabric base.
  googleHome({ color = '#8a8d91' }) {
    const g = new THREE.Group();
    // Fabric base, wider at the bottom, with a slight waist.
    g.add(at(cyl(0.052, 0.068, 0.085, mat(color, { rough: 1 }), 40), 0, 0, 0));
    // White top, sloping in to a flat face.
    g.add(at(cyl(0.042, 0.053, 0.055, mat('#f2f1ed', { rough: 0.45 }), 40), 0, 0.082, 0));
    const face = new THREE.Mesh(new THREE.CircleGeometry(0.042, 36), mat('#f7f6f3', { rough: 0.4 }));
    face.rotation.x = -Math.PI / 2;
    face.position.y = 0.1375;
    face.name = 'speakerTop';
    g.add(face);
    ['#4285f4', '#ea4335', '#fbbc05', '#34a853'].forEach((c, i) => {
      const dot = new THREE.Mesh(new THREE.CircleGeometry(0.0055, 16),
        new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 0.4 }));
      dot.rotation.x = -Math.PI / 2;
      dot.position.set((i - 1.5) * 0.02, 0.1385, 0);
      dot.name = 'speakerDot'; dot.userData.phase = i;
      g.add(dot);
    });
    g.add(speakerFx(0.145, '#4285f4'));
    return g;
  },

};

export const FURNITURE_TYPES = Object.keys(builders);

// Approximate [width, depth] of each piece, for the 2D plan editor.
export function footprint(item) {
  const w = item.width;
  switch (item.type) {
    case 'rug': return item.size || [2, 1.4];
    case 'sofa': return [w || 2.2, 0.95];
    case 'armchair': return [0.92, 0.88];
    case 'coffeeTable': return [w || 1.1, 0.58];
    case 'tv': return [w || 1.7, 0.4];
    case 'sideboard': return [w || 1.6, 0.42];
    case 'tvBench': return [w || 1.8, 0.42];
    case 'diningSet': return [w || 1.8, 1.9];
    case 'island': return [w || 2, 1.1];
    case 'kitchen': return [w || 3, 0.62];
    case 'fridge': return [0.7, 0.68];
    case 'bed': return [(w || 1.6) + 0.1, 2.14];
    case 'nightstand': return [0.46, 0.4];
    case 'dresser': return [w || 1.3, 0.45];
    case 'plant': return [0.45, 0.45];
    case 'vanity': return [w || 1, 0.5];
    case 'bathtub': return [Math.max(0.8, w || 1.7), 0.78];
    case 'toilet': return [0.4, 0.66];
    case 'desk': return [w || 1.4, 0.65];
    case 'wardrobe': return [w || 1.6, 0.6];
    case 'builtInWardrobe': return [w || 1.8, item.depth || 0.6];
    case 'bookshelf': return [w || 1, 0.32];
    case 'sofaChaiseLeft':
    case 'sofaChaiseRight': return [w || 2.6, CHAISE_DEPTH];
    case 'shower': return [w || 0.9, 0.9];
    case 'washer':
    case 'dryer':
    case 'dishwasher':
    case 'oven': return [0.6, 0.6];
    case 'bidet': return [0.4, 0.62];
    case 'outdoorSet': return [w || 1.5, 1.7];
    case 'sunLounger': return [0.7, 1.9];
    case 'rattanEggChair': return [w || 0.78, ((w || 0.78) / 0.78) * 0.82];
    case 'rattanPouf': return [w || 0.58, w || 0.58];
    case 'rattanSideTable': return [w || 0.54, w || 0.54];
    case 'crib': return [1.35, 0.7];
    case 'fireplace': return [w || 1.3, 0.55];
    case 'bench': return [w || 1.2, 0.42];
    case 'shoeCabinet': return [w || 0.9, 0.32];
    case 'waterHeater': return [0.5, 0.5];
    case 'microwave': return [0.5, 0.38];
    case 'coffeeMaker': return [0.14, 0.5];
    case 'coffeeMakerAuto': return [0.27, 0.5];
    case 'macbook': return [0.33, 0.24];
    case 'pc': return [0.85, 0.45];
    case 'mirror': return [0.62, 0.52];
    case 'nestMini': return [0.18, 0.18];
    case 'googleHome': return [0.15, 0.15];
    case 'echoDot': return [0.18, 0.18];
    case 'echoShow': return [0.32, 0.18];
    case 'homepod': return [0.19, 0.19];
    case 'homepodMini': return [0.1, 0.1];
    case 'soundbar': return [w || 1.1, 0.12];
    case 'ps4': return [0.28, 0.31];
    case 'ps5': return item.orientation === 'horizontal' ? [0.42, 0.27] : [0.15, 0.27];
    case 'switch': return [0.25, 0.08];
    case 'stairs': return [w || 1, item.depth || 2.8];
    default: return [0.6, 0.6];
  }
}

// Built-in wardrobes are part of the wall they stand in, so they follow the
// walls' cutaway (house.js): when the wardrobe's back faces the camera it is
// in front of its room and sinks to the same curb height as a camera-facing
// outer wall; seen from the front, at the back of the room, it stands full
// height. Same thresholds, hysteresis and timing as the walls.
const WARDROBE_CURB = 0.14;
const WARDROBE_NEAR = 0.15;
const WARDROBE_NEAR_BAND = 0.05;
const WARDROBE_TIME = 0.28;

export function buildFurniture(items) {
  const root = new THREE.Group();
  const wardrobes = [];
  const computerScreens = [];
  const speakerParts = [];
  const consoleParts = [];
  for (const item of items) {
    const make = builders[item.type];
    if (!make || !Array.isArray(item.pos)) {
      console.warn(`[plan] skipping furniture of unknown type "${item.type}"`);
      continue;
    }
    const g = make(item);
    const defaultY = { microwave: 0.9, coffeeMaker: 0.9, coffeeMakerAuto: 0.9, waterHeater: 1.25, macbook: 0.76, pc: 0.76, ps4: 0.45, ps5: 0.45, switch: 0.45 }[item.type] || 0;
    g.position.set(item.pos[0], item.y ?? defaultY, item.pos[1]);
    g.rotation.y = THREE.MathUtils.degToRad(item.rot || 0);
    const flat = g.userData.flat;
    g.traverse((o) => {
      if (o.isMesh) {
        const fx = o.name === 'mirrorGlass' || o.name.startsWith('speaker') || o.name.startsWith('console');
        o.castShadow = !flat && !fx;
        // A built-in wardrobe's structure is wall, and the wall it crosses
        // is its own shadow caster: receiving there only buys shadow acne
        // flickering across the trim while the cutaway moves. The doors
        // still receive, so lamps keep modelling them.
        o.receiveShadow = !fx && o.name !== 'wardrobeStructure';
      }
    });
    root.add(g);
    const screenParts = { id: item.id || null };
    g.traverse((o) => {
      if (o.name === 'computerScreen') screenParts.material = o.material;
      if (o.name === 'computerKeyboard') screenParts.keyboard = o.material;
      if (o.name === 'computerGlow') screenParts.glow = o.material;
      if (o.name === 'computerLight') screenParts.light = o;
      if (o.name === 'computerFan') (screenParts.fans ||= []).push(o.material);
      if (o.name === 'computerGlass') screenParts.glass = o.material;
    });
    if (screenParts.material) computerScreens.push(screenParts);
    const sp = { id: item.id || null, bars: [], notes: [], dots: [] };
    g.traverse((o) => {
      if (o.name === 'speakerBar') sp.bars.push(o);
      if (o.name === 'speakerNote') sp.notes.push(o);
      if (o.name === 'speakerLight') sp.light = o;
      if (o.name === 'speakerScreen') sp.screen = o.material;
      if (o.name === 'speakerTop') { sp.top = o.material; sp.topMesh = o; }
      if (o.name === 'speakerDot') sp.dots.push(o);
    });
    if (sp.bars.length || sp.light) speakerParts.push(sp);
    const cp = { id: item.id || null, mats: [] };
    g.traverse((o) => {
      if (o.name === 'consoleLightMat') cp.mats.push(o.material);
      if (o.name === 'consoleLight') cp.light = o;
    });
    if (cp.mats.length) consoleParts.push(cp);
    if (item.type === 'builtInWardrobe') {
      const rot = THREE.MathUtils.degToRad(item.rot || 0);
      wardrobes.push({
        group: g,
        height: item.height || 2.6,
        // The doors face local +z; the back, against the wall, faces -z.
        back: [-Math.sin(rot), -Math.cos(rot)],
        near: null,
        up: 1,
      });
    }
  }

  const pose = (w) => {
    const low = Math.min(1, WARDROBE_CURB / w.height);
    w.group.scale.y = low + (1 - low) * w.up * w.up * (3 - 2 * w.up);
  };
  // The camera looks from (dx, dz), a horizontal unit vector, as in house.js.
  // The first call sets each wardrobe at once, without animating.
  root.userData.computerScreens = computerScreens;
  root.userData.speakerParts = speakerParts;
  root.userData.consoleParts = consoleParts;
  root.userData.cutawayView = (dx, dz) => {
    for (const w of wardrobes) {
      const facing = w.back[0] * dx + w.back[1] * dz;
      if (w.near === null) {
        w.near = facing > WARDROBE_NEAR;
        w.up = w.near ? 0 : 1;
        pose(w);
      } else {
        w.near = facing > WARDROBE_NEAR + (w.near ? -WARDROBE_NEAR_BAND : WARDROBE_NEAR_BAND);
      }
    }
  };
  // 'moving' while a wardrobe sinks or rises, 'stopped' on the frame the last
  // one rests (shadows are out of date then), null otherwise: as house.update.
  root.userData.cutawayUpdate = (dt) => {
    let moving = false;
    let stopped = false;
    for (const w of wardrobes) {
      const goal = w.near ? 0 : 1;
      if (w.up === goal) continue;
      const step = dt / WARDROBE_TIME;
      w.up = goal > w.up ? Math.min(goal, w.up + step) : Math.max(goal, w.up - step);
      pose(w);
      if (w.up === goal) stopped = true;
      else moving = true;
    }
    return moving ? 'moving' : stopped ? 'stopped' : null;
  };
  return root;
}
