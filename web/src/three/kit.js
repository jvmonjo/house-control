// Small modelling kit: cached materials, primitive helpers and procedural floor textures.
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

const materials = new Map();

export function mat(color, { rough = 0.85, metal = 0, emissive = null, emissiveIntensity = 1, opacity = 1 } = {}) {
  const key = [color, rough, metal, emissive, emissiveIntensity, opacity].join('|');
  let m = materials.get(key);
  if (!m) {
    m = new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal });
    if (emissive) { m.emissive = new THREE.Color(emissive); m.emissiveIntensity = emissiveIntensity; }
    if (opacity < 1) { m.transparent = true; m.opacity = opacity; }
    materials.set(key, m);
  }
  return m;
}

// Box standing on y = 0, centred on x/z.
export function box(w, h, d, material, { r = 0.02 } = {}) {
  const radius = Math.max(0, Math.min(r, Math.min(w, h, d) / 2 - 0.001));
  const geo = radius > 0.002 ? new RoundedBoxGeometry(w, h, d, 2, radius) : new THREE.BoxGeometry(w, h, d);
  geo.translate(0, h / 2, 0);
  return new THREE.Mesh(geo, material);
}

// Cylinder standing on y = 0.
export function cyl(rTop, rBottom, h, material, seg = 28) {
  const geo = new THREE.CylinderGeometry(rTop, rBottom, h, seg);
  geo.translate(0, h / 2, 0);
  return new THREE.Mesh(geo, material);
}

export function at(mesh, x = 0, y = 0, z = 0) {
  mesh.position.set(x, y, z);
  return mesh;
}

export function shadows(root, cast = true, receive = true) {
  root.traverse((o) => {
    if (o.isMesh) { o.castShadow = cast; o.receiveShadow = receive; }
  });
  return root;
}

// Deterministic pseudo-random so a plan always renders identically.
export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------- floor textures ---------- */

const TILE = 2.4; // metres covered by one texture repeat

function canvasTexture(size, draw) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function shade(hex, amount) {
  const c = new THREE.Color(hex);
  const hsl = {};
  c.getHSL(hsl);
  c.setHSL(hsl.h, hsl.s, Math.min(1, Math.max(0, hsl.l + amount)));
  return `#${c.getHexString()}`;
}

function planks(base) {
  return canvasTexture(1024, (g, s) => {
    const rand = rng(base.length * 97 + base.charCodeAt(3));
    const rows = 16;
    const rh = s / rows;
    for (let r = 0; r < rows; r++) {
      let x = -rand() * s * 0.5;
      while (x < s) {
        const len = s * (0.35 + rand() * 0.35);
        g.fillStyle = shade(base, (rand() - 0.5) * 0.09);
        g.fillRect(x, r * rh, len, rh);
        g.fillStyle = 'rgba(0,0,0,0.28)';
        g.fillRect(x, r * rh, 1.5, rh);
        // faint grain
        g.strokeStyle = 'rgba(0,0,0,0.05)';
        for (let k = 0; k < 3; k++) {
          const y = r * rh + rand() * rh;
          g.beginPath(); g.moveTo(x, y); g.lineTo(x + len, y + (rand() - 0.5) * 3); g.stroke();
        }
        x += len;
      }
      g.fillStyle = 'rgba(0,0,0,0.3)';
      g.fillRect(0, r * rh, s, 1.5);
    }
  });
}

function tiles(base, perSide, grout) {
  return canvasTexture(512, (g, s) => {
    const rand = rng(perSide * 31 + base.charCodeAt(2));
    const t = s / perSide;
    g.fillStyle = grout;
    g.fillRect(0, 0, s, s);
    for (let i = 0; i < perSide; i++) {
      for (let j = 0; j < perSide; j++) {
        g.fillStyle = shade(base, (rand() - 0.5) * 0.05);
        g.fillRect(i * t + 2, j * t + 2, t - 4, t - 4);
      }
    }
  });
}

export const FLOOR_DEFAULTS = { oak: '#c7a47c', walnut: '#94705a', tile: '#d5dade', stone: '#a2a7ae' };
const FLOORS = {
  oak: (base) => planks(base),
  walnut: (base) => planks(base),
  tile: (base) => tiles(base, 4, shade(base, -0.14)),
  stone: (base) => tiles(base, 3, shade(base, -0.14)),
};

const floorMaterials = new Map();

export function floorMaterial(kind, colour) {
  const name = FLOORS[kind] ? kind : 'oak';
  const base = /^#[0-9a-f]{6}$/i.test(colour || '') ? colour.toLowerCase() : FLOOR_DEFAULTS[name];
  const key = `${name}:${base}`;
  if (!floorMaterials.has(key)) {
    floorMaterials.set(key, new THREE.MeshStandardMaterial({
      map: FLOORS[name](base),
      roughness: name === 'tile' || name === 'stone' ? 0.55 : 0.75,
    }));
  }
  return floorMaterials.get(key);
}

import { roomRects, isPolyRoom } from '../room-geo.js';

// Floor mesh whose UVs are in world metres, so every room shares one texture scale.
export function floorMesh(room, kind, colour) {
  if (isPolyRoom(room)) {
    // ShapeGeometry triangulates any simple polygon; shape y is -z so that
    // rotateX(-90°) lays it flat with plan coordinates intact.
    const shape = new THREE.Shape(room.poly.map(([x, z]) => new THREE.Vector2(x, -z)));
    const geo = new THREE.ShapeGeometry(shape);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    const uv = geo.attributes.uv;
    for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / TILE, pos.getZ(i) / TILE);
    const mesh = new THREE.Mesh(geo, floorMaterial(kind, colour));
    mesh.receiveShadow = true;
    return mesh;
  }
  const rects = roomRects(room);
  let geo;
  if (rects.length <= 1) {
    const [rx, rz, rw, rd] = rects[0] || [room.x, room.z, room.w, room.d];
    geo = new THREE.PlaneGeometry(rw, rd);
    geo.rotateX(-Math.PI / 2);
    geo.translate(rx + rw / 2, 0, rz + rd / 2);
    const pos = geo.attributes.position;
    const uv = geo.attributes.uv;
    for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / TILE, pos.getZ(i) / TILE);
  } else {
    const positions = [];
    const normals = [];
    const uvs = [];
    for (const [rx, rz, rw, rd] of rects) {
      const x0 = rx; const x1 = rx + rw;
      const z0 = rz; const z1 = rz + rd;
      // Two upward-facing triangles per sub-rect (CCW viewed from +Y).
      positions.push(
        x0, 0, z0, x0, 0, z1, x1, 0, z1,
        x0, 0, z0, x1, 0, z1, x1, 0, z0,
      );
      for (let i = 0; i < 6; i += 1) normals.push(0, 1, 0);
      uvs.push(
        x0 / TILE, z0 / TILE, x0 / TILE, z1 / TILE, x1 / TILE, z1 / TILE,
        x0 / TILE, z0 / TILE, x1 / TILE, z1 / TILE, x1 / TILE, z0 / TILE,
      );
    }
    geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  }
  const mesh = new THREE.Mesh(geo, floorMaterial(kind, colour));
  mesh.receiveShadow = true;
  return mesh;
}
