// The 3D stage: renderer, camera rig, picking and the per-frame animation loop.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { buildHouse } from './house.js';
import { buildFurniture, footprint } from './furniture.js';
import { LightUnit } from './lights.js';
import { ACUnit } from './ac.js';
import { CameraUnit, verticalFov } from './camera.js';
import { festiveUnit } from './festive.js';
import { createChristmas } from './christmas.js';
import { VacuumUnit } from './vacuum.js';
import { TVUnit } from './tv.js';
import { createAtmosphere } from './atmosphere.js';

export const STAGE_BG = '#0a0e1a';

const rad = THREE.MathUtils.degToRad;
const clamp = THREE.MathUtils.clamp;
const EL_MIN = 6;          // almost level with the floor
const EL_MAX = 89;         // straight down, short of where "up" stops meaning anything
const ZOOM_MIN = 0.3;      // closest
const ZOOM_MAX = 1.2;
const PAN_MARGIN = 1;      // metres the view's centre may go past the edge of the floor
const PAN_TILT_MIN = 0.35; // keeps a two-finger drag sane when looking almost along the floor

export function createWorld(canvas, config, store, { onHover, onPick, onLongPick = () => {}, onLevel = () => {}, onView = () => {}, level: firstLevel, background = STAGE_BG }) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // the model is static: shadow maps are rendered once

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(background);

  const camera = new THREE.PerspectiveCamera(24, 1, 0.5, 120);

  const { minX, minZ, maxX, maxZ } = config.bounds;
  const center = new THREE.Vector3((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
  const span = Math.max(maxX - minX, maxZ - minZ);
  // A home on several floors shows one at a time, with the floors under it: `level` is it.
  const levelById = new Map(config.levels.map((l) => [l.id, l]));
  let level = levelById.get(firstLevel) || config.levels[0];

  const baseAz = config.camera.azimuth;
  const baseEl = config.camera.elevation;

  /* ---------- content ---------- */

  let shadowFrames = 3; // shadow maps are rendered again for this many frames
  let wallsMoved = false; // the lamps' shadow maps are out of date
  const floors = new Map(); // level id -> { group, house }
  for (const l of config.levels) {
    const group = new THREE.Group();
    group.position.y = l.elevation;
    const house = buildHouse(config, l);
    const furniture = buildFurniture(config.furniture.filter((f) => f.level === l.id));
    group.add(house.group, furniture);
    scene.add(group);
    floors.set(l.id, { group, house, furniture });
  }

  const lights = new Map();
  // A lamp's shadows only change when the walls do, and they are the costly ones: six faces a
  // lamp. They are drawn on request, the moon's whenever any shadow map is.
  const lampShadows = [];
  for (const cfg of config.lights) {
    const H = levelById.get(cfg.level).wallHeight;
    const unit = cfg.festive ? festiveUnit(cfg, H) : new LightUnit(cfg, H);
    lights.set(cfg.id, unit);
    floors.get(cfg.level).group.add(unit.group);
    for (const l of unit.lights) {
      if (l.userData.canShadow) { l.shadow.autoUpdate = false; lampShadows.push(l.shadow); }
    }
  }

  // Every shadow-casting lamp costs the shader a texture sampler, and WebGL caps how many
  // one program may use (16 on Apple GPUs — and the moonlight takes one of them too). Past
  // the cap the program no longer links, three.js logs `useProgram: program not valid` on
  // every draw and the whole stage renders black. The bundled demo plans have 11 lamps, so
  // this only shows up on a real floor plan. Give the most important lamps the shadow slots
  // and let the rest light the room without casting.
  const SHADOW_PRIORITY = { ceiling: 0, pendant: 1, floor: 2, spots: 3, table: 4, strip: 9 };
  const canShadow = (unit) => unit.lights.some((l) => l.userData.canShadow);
  const shadowCap = Math.max(1, Math.min(8, renderer.capabilities.maxTextures - 6));
  // Only the floor on show lights its rooms, so the slots go to its lamps.
  function assignShadows() {
    const ranked = [...lights.values()].filter((u) => u.cfg.level === level.id).sort((a, b) =>
      (SHADOW_PRIORITY[a.cfg.type] ?? 9) - (SHADOW_PRIORITY[b.cfg.type] ?? 9));
    // One lamp per room first, so every room keeps some depth, then fill up to the cap.
    const shadowOrder = [];
    const seenRooms = new Set();
    for (const unit of ranked) {
      if (shadowOrder.length >= shadowCap) break;
      if (canShadow(unit) && !seenRooms.has(unit.cfg.room)) { shadowOrder.push(unit); seenRooms.add(unit.cfg.room); }
    }
    for (const unit of ranked) {
      if (shadowOrder.length >= shadowCap) break;
      if (canShadow(unit) && !shadowOrder.includes(unit)) shadowOrder.push(unit);
    }
    for (const unit of lights.values()) {
      const keep = shadowOrder.includes(unit);
      for (const l of unit.lights) if (l.userData.canShadow) l.castShadow = keep;
    }
  }

  const acs = new Map();
  for (const cfg of config.acs) {
    const unit = new ACUnit(cfg);
    acs.set(cfg.id, unit);
    floors.get(cfg.level).group.add(unit.group);
  }
  const cameras = new Map();
  for (const cfg of config.cameras || []) {
    const unit = new CameraUnit(cfg);
    cameras.set(cfg.id, unit);
    floors.get(cfg.level).group.add(unit.group);
  }
  const vacuums = new Map();
  for (const cfg of config.vacuums || []) {
    const unit = new VacuumUnit(cfg, config, { onReturnTime: (seconds) => store.setReturnTime?.(cfg.id, seconds) });
    vacuums.set(cfg.id, unit);
    floors.get(cfg.level).group.add(unit.group);
  }
  const tvs = new Map();
  for (const cfg of config.tvs || []) {
    const unit = new TVUnit(cfg);
    tvs.set(cfg.id, unit);
    floors.get(cfg.level).group.add(unit.group);
  }
  // What a vacuum unit is shown: its state, and whether it is a real one (whose clean never ends here).
  const vacuumState = (id) => ({ ...store.state.vacuums[id], real: !store.isDemoVacuum(id) });
  let hitTargets = [];
  // Invisible tap targets over linked computers, so touching the model
  // opens its details with a zoom, like a TV.
  const computerHits = [];
  for (const item of config.furniture || []) {
    const speaker = ['nestMini', 'googleHome', 'echoDot', 'echoShow', 'homepod', 'homepodMini', 'soundbar'].includes(item.type);
    if ((!['macbook', 'pc', 'ps4', 'ps5', 'switch'].includes(item.type) && !speaker) || !item.id || !item.pos) continue;
    const cfg = { id: item.id, level: item.level };
    const hit = new THREE.Mesh(
      new THREE.BoxGeometry(speaker ? 0.7 : 1.1, 0.9, 0.9),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }),
    );
    hit.position.set(item.pos[0], (item.y ?? (speaker ? 0 : ['ps4', 'ps5', 'switch'].includes(item.type) ? 0.45 : 0.76)) + 0.2, item.pos[1]);
    hit.userData = { kind: speaker ? 'speaker' : 'appliance', id: cfg.id, level: cfg.level };
    floors.get(cfg.level)?.group.add(hit);
    computerHits.push(hit);
  }
  // Christmas mode round the home: made the first time it is switched on.
  let christmas = null;
  let atmosphere = null;
  function setFestive(on) {
    if (on && !christmas) christmas = createChristmas(scene, config, [...floors.values()], { azimuth: () => rig.az });
    if (!christmas) return;
    christmas.set(on);
    christmas.setLevel(level);
    wake(4);
  }

  // The floors above the one on show are lifted off; the ones under it stay, unlit, as its base.
  function showLevel() {
    for (const [id, { group }] of floors) group.visible = levelById.get(id).elevation <= level.elevation;
    for (const unit of [...lights.values(), ...acs.values(), ...cameras.values(), ...vacuums.values(), ...tvs.values()]) unit.group.visible = unit.cfg.level === level.id;
    hitTargets = [
      ...[...tvs.values()].filter((u) => u.group.visible).map((u) => u.hit),
      ...[...vacuums.values()].filter((u) => u.group.visible).map((u) => u.hit),
      ...[...lights.values()].filter((u) => u.group.visible).map((u) => u.hit),
      ...[...acs.values()].filter((u) => u.group.visible).map((u) => u.hit),
      ...[...cameras.values()].filter((u) => u.group.visible).map((u) => u.hit),
      ...computerHits.filter((h) => h.userData.level === level.id),
      ...floors.get(level.id).house.openingHits,
      ...floors.get(level.id).house.floors,
    ];
    assignShadows();
    moon.target.position.set(center.x, level.elevation, center.z);
    christmas?.setLevel(level);
    shadowFrames = 3;
  }

  // The moon goes round with the camera, steep and from the viewer's side, so the faces we
  // look at stay readable. Its shadow map is redrawn as it goes (see frame).
  function placeMoon(az) {
    if (atmosphere?.active) return;
    const a = rad(baseAz);
    const x = Math.sin(a) * 3.2 + 1.5;
    const z = Math.cos(a) * 3.2 - 1.5;
    const turn = rad(az - baseAz);
    const c = Math.cos(turn);
    const s = Math.sin(turn);
    moon.position.set(center.x + x * c + z * s, level.elevation + 10, center.z + z * c - x * s);
  }

  // Night-time ambience: enough to read the model with every lamp off.
  const hemi = new THREE.HemisphereLight(0x8ea6ff, 0x0b0e17, 0.42);
  scene.add(hemi);
  const moon = new THREE.DirectionalLight(0xa9c0ff, 0.6);
  moon.castShadow = true;
  moon.shadow.mapSize.set(2048, 2048);
  const sc = moon.shadow.camera;
  sc.left = sc.bottom = -span * 0.85;
  sc.right = sc.top = span * 0.85;
  sc.near = 1;
  sc.far = 30;
  showLevel();
  moon.shadow.bias = -0.0008;
  moon.shadow.normalBias = 0.04;
  moon.shadow.radius = 4;
  scene.add(moon, moon.target);
  atmosphere = createAtmosphere(scene, { center, span, baseBg: background });

  /* ---------- post-processing ---------- */

  const target = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(4, 4), 0.34, 0.5, 1.0);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  /* ---------- camera rig ---------- */

  const rig = {
    az: baseAz, el: baseEl, dist: 30, target: center.clone(),
    goal: { az: baseAz, el: baseEl, dist: 30, target: center.clone() },
    zoom: 1, focus: null,
    pan: new THREE.Vector3(), // the view's centre, moved off what it is framing
    framed: center.clone(),   // the centre of what it is framing
  };
  // Where the person has put the camera: a room is framed from this angle, and leaving a room
  // or a device goes back to this whole view.
  const home = { az: baseAz, el: baseEl, zoom: 1, pan: new THREE.Vector3() };
  // The same direction as `az`, the fewest degrees from `from`, so a full turn is not unwound.
  const nearestAz = (az, from) => from + ((((az - from) % 360) + 540) % 360) - 180;
  let width = 1;
  let height = 1;
  let topInset = 0;    // pixels at the top covered by the header
  let bottomInset = 0; // pixels at the bottom covered by the panel

  const v = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const fwd = new THREE.Vector3();

  function basis(az, el) {
    const a = rad(az);
    const e = rad(el);
    fwd.set(-Math.sin(a) * Math.cos(e), -Math.sin(e), -Math.cos(a) * Math.cos(e));
    right.set(Math.cos(a), 0, -Math.sin(a));
    up.crossVectors(right, fwd);
  }

  // Smallest distance at which `box` fits the usable part of the viewport.
  function fitDistance(box, az, el, fill) {
    basis(az, el);
    const c = box.getCenter(new THREE.Vector3());
    const usableH = Math.max(0.3, (height - topInset - bottomInset) / height);
    const tanV = Math.tan(rad(camera.fov / 2)) * fill * usableH;
    const tanH = Math.tan(rad(camera.fov / 2)) * camera.aspect * fill;
    let dist = 0;
    for (let i = 0; i < 8; i++) {
      v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(c);
      const depth = v.dot(fwd);
      dist = Math.max(dist, Math.abs(v.dot(right)) / tanH - depth, Math.abs(v.dot(up)) / tanV - depth);
    }
    return { dist, center: c };
  }

  function frameGoal() {
    const f = rig.focus;
    let box;
    let fill = 0.96;
    const y = level.elevation;
    const H = level.wallHeight;
    if (f?.kind === 'room') {
      const r = config.rooms.find((x) => x.id === f.id);
      box = new THREE.Box3(new THREE.Vector3(r.x, y, r.z), new THREE.Vector3(r.x + r.w, y + H * 0.75, r.z + r.d));
      fill = 0.84;
    } else if (f?.kind === 'opening') {
      const cfg = (config.openings || []).find((o) => o.id === f.id);
      const mx = (cfg.from[0] + cfg.to[0]) / 2;
      const mz = (cfg.from[1] + cfg.to[1]) / 2;
      box = new THREE.Box3(new THREE.Vector3(mx - 1.1, y, mz - 1.1), new THREE.Vector3(mx + 1.1, y + H * 0.8, mz + 1.1));
      fill = 0.88;
    } else if (f?.kind === 'camera') {
      // The camera and the part of its room it looks at.
      const unit = cameras.get(f.id);
      const p = unit.group.getWorldPosition(new THREE.Vector3());
      const out = new THREE.Vector3(0, 0, 1).applyQuaternion(unit.group.quaternion);
      box = new THREE.Box3().setFromCenterAndSize(
        new THREE.Vector3(p.x + out.x * 0.7, p.y - 0.3, p.z + out.z * 0.7), new THREE.Vector3(2.6, 2.0, 2.6));
      fill = 0.9;
    } else if (f?.kind === 'appliance' || f?.kind === 'speaker') {
      // Centre on the object itself, at its own height, framed by its size:
      // a HomePod mini is inspected closer than a soundbar or a PC.
      const item = (config.furniture || []).find((x) => x.id === f.id);
      const hit = computerHits.find((h) => h.userData.id === f.id);
      const p = hit ? hit.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3(center.x, y + 1, center.z);
      const heights = { homepodMini: 0.09, nestMini: 0.05, echoDot: 0.09, googleHome: 0.15, homepod: 0.17, echoShow: 0.25, soundbar: 0.07, macbook: 0.25, pc: 0.5, ps4: 0.06, ps5: 0.4, switch: 0.17 };
      const hgt = heights[item?.type] ?? 0.3;
      const baseY = y + (item?.y ?? (f.kind === 'speaker' ? 0 : ['ps4', 'ps5', 'switch'].includes(item?.type) ? 0.45 : 0.76));
      const fp = item ? footprint(item) : [0.4, 0.4];
      const spanObj = clamp(Math.max(fp[0], fp[1], hgt) * 2.2, 0.38, 2.4);
      box = new THREE.Box3().setFromCenterAndSize(
        new THREE.Vector3(p.x, baseY + hgt / 2, p.z), new THREE.Vector3(spanObj, spanObj * 0.8, spanObj));
      fill = 0.92;
    } else if (f?.kind === 'tv') {
      // The screen and the sofa side of the room in front of it.
      const unit = tvs.get(f.id);
      const p = unit.focusPoint(new THREE.Vector3());
      const out = new THREE.Vector3(0, 0, 1).applyQuaternion(unit.group.quaternion);
      const w = unit.cfg.width;
      box = new THREE.Box3().setFromCenterAndSize(
        new THREE.Vector3(p.x + out.x * 0.35, p.y, p.z + out.z * 0.35), new THREE.Vector3(w + 0.9, w * 0.62 + 0.5, w + 0.9));
      fill = 0.9;
    } else if (f?.kind === 'vacuum') {
      // The room the robot is in, or its dock's.
      const unit = vacuums.get(f.id);
      const id = unit.roomOf(unit.where) || unit.cfg.room;
      const r = config.rooms.find((x) => x.id === id);
      box = new THREE.Box3(new THREE.Vector3(r.x, y, r.z), new THREE.Vector3(r.x + r.w, y + H * 0.5, r.z + r.d));
      fill = 0.84;
    } else if (f?.kind === 'light') {
      // A tree or a garland, and a little of the room round it.
      const unit = lights.get(f.id);
      const p = unit.group.getWorldPosition(new THREE.Vector3());
      const tree = unit.cfg.festive?.kind === 'tree';
      const size = tree ? Math.max(1.6, unit.cfg.festive.width + 1) : Math.max(2.2, (unit.cfg.festive?.length ?? 1) + 0.8);
      const out = new THREE.Vector3(0, 0, 1).applyQuaternion(unit.group.quaternion);
      const c = tree ? p.clone() : p.clone().addScaledVector(out, 0.9);
      const h = tree ? unit.cfg.festive.height + 0.2 : H;
      box = new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(c.x, y + h / 2, c.z), new THREE.Vector3(size, h, size));
      fill = 0.86;
    } else if (f?.kind === 'ac') {
      const unit = acs.get(f.id);
      const p = unit.group.getWorldPosition(new THREE.Vector3());
      const out = new THREE.Vector3(0, 0, 1).applyQuaternion(unit.group.quaternion);
      box = new THREE.Box3().setFromCenterAndSize(
        new THREE.Vector3(p.x + out.x * 0.6, p.y - 0.2, p.z + out.z * 0.6), new THREE.Vector3(2.8, 2.2, 2.8));
      fill = 0.92;
    } else {
      const b = level.bounds;
      box = new THREE.Box3(new THREE.Vector3(b.minX, y, b.minZ), new THREE.Vector3(b.maxX, y + H * 0.8, b.maxZ));
    }
    const { dist, center: c } = fitDistance(box, rig.goal.az, rig.goal.el, fill);
    rig.goal.dist = dist * rig.zoom;
    rig.framed.copy(c);
    const b = level.bounds;
    rig.goal.target.copy(c).add(rig.pan);
    rig.goal.target.x = clamp(rig.goal.target.x, b.minX - PAN_MARGIN, b.maxX + PAN_MARGIN);
    rig.goal.target.z = clamp(rig.goal.target.z, b.minZ - PAN_MARGIN, b.maxZ + PAN_MARGIN);
    rig.pan.subVectors(rig.goal.target, c);
  }

  // Where on the floor a point `px, py` pixels off the view's centre lies, relative to that centre.
  function floorOffset(px, py, dist) {
    const a = rad(rig.goal.az);
    const scale = (2 * dist * Math.tan(rad(camera.fov / 2))) / height;
    const away = (-py * scale) / Math.max(PAN_TILT_MIN, Math.sin(rad(rig.goal.el)));
    return {
      x: Math.cos(a) * px * scale - Math.sin(a) * away,
      z: -Math.sin(a) * px * scale - Math.cos(a) * away,
    };
  }

  // Tells the page whether the camera is somewhere it can be sent back from.
  let viewMoved = false;
  function reportView() {
    const off = Math.abs(nearestAz(rig.goal.az, baseAz) - baseAz) > 1 || Math.abs(rig.goal.el - baseEl) > 1
      || Math.abs(rig.zoom - 1) > 0.01 || rig.pan.lengthSq() > 0.01;
    if (off !== viewMoved) { viewMoved = off; onView(off); }
  }

  // The person moved the camera: remember it, so it is still there after a room or a device.
  function userMoved() {
    if (!['ac', 'camera', 'light', 'tv'].includes(rig.focus?.kind)) { home.az = rig.goal.az; home.el = rig.goal.el; }
    if (!rig.focus) { home.zoom = rig.zoom; home.pan.copy(rig.pan); }
    reportView();
  }

  function updateRig(dt, instant = false) {
    // Two fingers move the model with them, so it stays under them; the rest glides.
    const held = pinch || magnify || performance.now() < wheelUntil;
    const k = instant ? 1 : 1 - Math.exp(-dt * (held ? 28 : 5.5));
    const g = rig.goal;
    const delta = Math.abs(g.az - rig.az) + Math.abs(g.el - rig.el) + Math.abs(g.dist - rig.dist) * 2
      + rig.target.distanceTo(g.target) * 4;
    rig.az += (g.az - rig.az) * k;
    rig.el += (g.el - rig.el) * k;
    rig.dist += (g.dist - rig.dist) * k;
    rig.target.lerp(g.target, k);
    basis(rig.az, rig.el);
    camera.position.copy(rig.target).addScaledVector(fwd, -rig.dist);
    camera.up.set(0, 1, 0);
    camera.lookAt(rig.target);
    const a = rad(rig.az);
    for (const { house, furniture } of floors.values()) {
      house.view(Math.sin(a), Math.cos(a));
      furniture.userData.cutawayView(Math.sin(a), Math.cos(a));
    }
    if (instant) hangOnWalls();
    placeMoon(rig.az);
    return delta > 0.002;
  }

  // The outer walls follow the camera, and built-in wardrobes sink with them.
  // The lamps' shadows wait for it to stop, so turning never stutters; the
  // moon's are redrawn as it goes (see frame), or a wardrobe crossing a
  // wall flickers through the stale map until the shadow finally lands.
  function updateWalls(dt) {
    let active = false;
    for (const { house, furniture } of floors.values()) {
      for (const state of [house.update(dt), furniture.userData.cutawayUpdate(dt)]) {
        if (state) active = true;
        if (state === 'stopped') wallsMoved = true;
      }
    }
    if (active) hangOnWalls();
    return active;
  }

  // A garland on an outer wall goes with the wall when it is cut away for the camera, instead
  // of hanging in the air where the wall was.
  const onOuterWalls = [...lights.values()].filter((u) => u.cfg.festive?.kind === 'garland' && u.cfg.mount && !u.cfg.mount.interior);
  function hangOnWalls() {
    for (const unit of onOuterWalls) {
      const [nx, nz] = unit.cfg.mount.out;
      const standing = floors.get(unit.cfg.level).house.standing(nx, nz);
      unit.model.visible = standing;
      for (const l of unit.lights) l.visible = standing;
    }
  }

  /* ---------- state sync ---------- */

  function syncAll(opts = {}) {
    let i = 0;
    for (const [id, unit] of lights) {
      unit.apply(store.state.lights[id], { ...opts, delay: opts.stagger ? 0.25 + i++ * 0.06 : 0 });
    }
    for (const [id, unit] of acs) unit.apply(store.state.acs[id], opts);
    for (const [id, unit] of cameras) unit.apply(store.state.cameras[id], opts);
    for (const [id, unit] of vacuums) unit.apply(vacuumState(id), opts);
    for (const [id, unit] of tvs) unit.apply(store.state.tvs[id], opts);
    for (const cfg of config.openings || []) {
      const st = store.state.openings?.[cfg.id];
      if (st) for (const { house } of floors.values()) house.setOpening(cfg.id, st, { instant: Boolean(opts.instant) });
    }
    setFestive(store.state.festive);
    wake();
  }

  const unsubscribe = store.on((change) => {
    if (change.type === 'tick' || change.type === 'event') return;
    if (change.type === 'camera') cameras.get(change.id)?.apply(store.state.cameras[change.id]);
    else if (change.type === 'tv') {
      const unit = tvs.get(change.id);
      unit?.apply(store.state.tvs[change.id]);
      if (change.key) unit?.pulse();
    }
    else if (change.type === 'vacuum') {
      const unit = vacuums.get(change.id);
      if (change.locate) unit?.locate(); else unit?.apply(vacuumState(change.id));
    }
    else if (change.type === 'opening') {
      const st = store.state.openings[change.id];
      for (const { house } of floors.values()) house.setOpening(change.id, st);
    }
    else if (change.type === 'light') lights.get(change.id).apply(store.state.lights[change.id]);
    else if (change.type === 'ac') acs.get(change.id).apply(store.state.acs[change.id]);
    else syncAll();
    wake();
  });

  /* ---------- picking ---------- */

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let hovered = null;
  let drag = null;

  function pick(ev) {
    const r = canvas.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(hitTargets, false);
    // Devices win over the floor they stand on.
    const device = hits.find((h) => h.object.userData.kind !== 'room');
    if (device) return device.object.userData;
    // A small computer on furniture is easy to miss with a finger: accept
    // a tap near its projected centre too.
    let best = null;
    for (const hit of computerHits) {
      if (hit.userData.level !== level.id) continue;
      const p = hit.getWorldPosition(new THREE.Vector3()).project(camera);
      const dx = (p.x * 0.5 + 0.5) * r.width - (ev.clientX - r.left);
      const dy = (-p.y * 0.5 + 0.5) * r.height - (ev.clientY - r.top);
      const d = Math.hypot(dx, dy);
      if (d < 34 && (!best || d < best.d)) best = { d, data: hit.userData };
    }
    if (best) return best.data;
    return hits.length ? hits[0].object.userData : null;
  }

  function unitOf(t) {
    if (t?.kind === 'opening') {
      const hit = floors.get(level.id)?.house.openingHits.find((m) => m.userData.id === t.id);
      return hit ? { hoverGoal: 0, anchor: (v) => hit.getWorldPosition(v) } : null;
    }
    return t?.kind === 'light' ? lights.get(t.id) : t?.kind === 'ac' ? acs.get(t.id) : t?.kind === 'camera' ? cameras.get(t.id)
      : t?.kind === 'vacuum' ? vacuums.get(t.id) : t?.kind === 'tv' ? tvs.get(t.id) : null;
  }

  function screenAnchor(t) {
    const unit = unitOf(t);
    if (!unit) return null;
    unit.anchor(v).project(camera);
    return { x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height };
  }

  function setHover(t) {
    const same = hovered?.kind === t?.kind && hovered?.id === t?.id;
    if (same) return;
    const prev = unitOf(hovered);
    if (prev) prev.hoverGoal = 0;
    hovered = t && t.kind !== 'room' ? t : null;
    const next = unitOf(hovered);
    if (next) next.hoverGoal = 1;
    canvas.style.cursor = hovered ? 'pointer' : drag?.moved ? 'grabbing' : 'grab';
    onHover(hovered ? { ...hovered, ...screenAnchor(hovered) } : null);
    wake();
  }

  // Two fingers move the model and pinch to zoom, keeping what is under them under them.
  // A mouse moves it the same way, with the right or middle button or Shift held.
  const fingers = new Map();
  let pinch = null;
  let magnify = null;  // a trackpad's pinch
  let wheelMode = null;
  let wheelAt = 0;
  let wheelUntil = 0;
  const pair = () => {
    const [a, b = a] = fingers.values();
    return [a, b];
  };
  const spread = () => {
    const [a, b] = pair();
    return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  };
  // A point of the window, in pixels off the centre of the view.
  const offCentre = (x, y) => {
    const r = canvas.getBoundingClientRect();
    return { x: x - r.left - width / 2, y: y - r.top - height / 2 - (topInset - bottomInset) / 2 };
  };
  const between = () => {
    const [a, b] = pair();
    return offCentre((a.x + b.x) / 2, (a.y + b.y) / 2);
  };
  // The spot on the floor at a point off the centre, and moving the view to put it back there.
  const spotAt = (m) => {
    const off = floorOffset(m.x, m.y, rig.goal.dist);
    return { x: rig.goal.target.x + off.x, z: rig.goal.target.z + off.z };
  };
  function holdSpot(spot, m) {
    const off = floorOffset(m.x, m.y, rig.goal.dist);
    rig.pan.set(spot.x - off.x - rig.framed.x, 0, spot.z - off.z - rig.framed.z);
    frameGoal();
    userMoved();
    wake();
  }
  function zoomTo(zoom, spot, m) {
    rig.zoom = clamp(zoom, ZOOM_MIN, ZOOM_MAX);
    frameGoal();
    holdSpot(spot, m);
  }
  function startPinch() {
    pinch = { fingers: Math.min(2, fingers.size), spread: spread(), zoom: rig.zoom, spot: spotAt(between()) };
  }
  const movePinch = () => zoomTo(pinch.zoom * pinch.spread / spread(), pinch.spot, between());

  canvas.addEventListener('pointerdown', (ev) => {
    canvas.setPointerCapture(ev.pointerId);
    fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    const mouseMoves = ev.pointerType === 'mouse' && (ev.button === 1 || ev.button === 2 || ev.shiftKey);
    if (fingers.size === 2 || mouseMoves) {
      startPinch();
      drag = null;
      setHover(null);
      if (mouseMoves) canvas.style.cursor = 'grabbing';
      return;
    }
    if (fingers.size > 2) return;
    drag = { x: ev.clientX, y: ev.clientY, az: rig.goal.az, el: rig.goal.el, moved: false };
    // Holding a lamp still opens its expanded controls instead of toggling
    // it on release, like a long press in Apple Home.
    const held = pick(ev);
    if (held?.kind === 'light') {
      drag.hold = setTimeout(() => {
        if (!drag || drag.moved) return;
        drag.longPicked = true;
        lights.get(held.id).bump();
        onLongPick(held);
        wake();
      }, 450);
    }
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (fingers.has(ev.pointerId)) fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pinch) {
      if (fingers.size >= pinch.fingers) movePinch();
      return;
    }
    if (drag) {
      const dx = ev.clientX - drag.x;
      const dy = ev.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) > 5) { drag.moved = true; clearTimeout(drag.hold); setHover(null); canvas.style.cursor = 'grabbing'; }
      if (drag.moved) {
        rig.goal.az = drag.az - dx * 0.35;
        rig.goal.el = clamp(drag.el + dy * 0.3, EL_MIN, EL_MAX);
        frameGoal();
        userMoved();
        wake();
      }
      return;
    }
    setHover(pick(ev));
  });
  const release = (ev) => {
    fingers.delete(ev.pointerId);
    if (pinch) { // lifting after a pinch picks nothing
      if (!fingers.size) { pinch = null; canvas.style.cursor = 'grab'; }
      else if (fingers.size >= 2) startPinch();
      return;
    }
    if (!drag) return;
    const wasDrag = drag.moved || drag.longPicked;
    clearTimeout(drag.hold);
    drag = null;
    canvas.style.cursor = 'grab';
    if (wasDrag) return;
    const t = pick(ev);
    if (!t) { onPick(null); return; }
    if (t.kind === 'light') lights.get(t.id).bump();
    onPick(t);
    wake();
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', (ev) => {
    fingers.delete(ev.pointerId);
    if (!fingers.size) { pinch = null; canvas.style.cursor = 'grab'; }
    else if (pinch && fingers.size >= 2) startPinch();
    clearTimeout(drag?.hold);
    drag = null;
  });
  canvas.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    const t = pick(ev);
    if (t?.kind === 'light' && !drag?.moved) {
      clearTimeout(drag?.hold);
      if (drag) drag.longPicked = true;
      onLongPick(t);
    }
  });
  canvas.addEventListener('pointerleave', () => { if (!drag) setHover(null); });
  // Two fingers on a trackpad move the model. A mouse wheel, which clicks by whole notches,
  // zooms, and so does ⌘ / Ctrl with either. One burst of scrolling is all one or the other.
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const held = ev.ctrlKey || ev.metaKey;
    const notch = ev.deltaMode === 1 || (ev.deltaX === 0 && ev.wheelDeltaY !== 0 && ev.wheelDeltaY % 120 === 0);
    if (ev.timeStamp - wheelAt > 160) wheelMode = notch ? 'zoom' : 'pan';
    wheelAt = ev.timeStamp;
    wheelUntil = performance.now() + 200;
    const unit = ev.deltaMode === 1 ? 16 : 1;
    if (held || wheelMode === 'zoom') {
      const m = offCentre(ev.clientX, ev.clientY);
      zoomTo(rig.zoom * Math.exp(ev.deltaY * unit * (held ? 0.0075 : 0.0015)), spotAt(m), m);
      return;
    }
    const off = floorOffset(ev.deltaX * unit, ev.deltaY * unit, rig.goal.dist);
    rig.pan.x += off.x;
    rig.pan.z += off.z;
    frameGoal();
    userMoved();
    wake();
  }, { passive: false });
  // A pinch on a trackpad (Safari's and WKWebView's own events; a finger pinch never gets here).
  canvas.addEventListener('gesturestart', (ev) => {
    if (fingers.size) return;
    ev.preventDefault();
    const m = offCentre(ev.clientX, ev.clientY);
    magnify = { zoom: rig.zoom, spot: spotAt(m), m };
  });
  canvas.addEventListener('gesturechange', (ev) => {
    if (!magnify) return;
    ev.preventDefault();
    zoomTo(magnify.zoom / ev.scale, magnify.spot, magnify.m);
  });
  canvas.addEventListener('gestureend', () => { magnify = null; });
  canvas.style.cursor = 'grab';

  /* ---------- loop ---------- */

  let raf = 0;
  let gentle = 0;      // the timer of a frame drawn at the gentler pace (see frame)
  let last = 0;
  let awake = 0;       // frames still owed after the last change
  let running = false;
  let shadowAz = baseAz; // where the moon was when its shadows were last drawn

  function wake(frames = 2) {
    awake = Math.max(awake, frames);
    if (gentle) { clearTimeout(gentle); gentle = 0; }
    if (running && !raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
  }

  function frame(now) {
    raf = 0;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    let active = updateRig(dt);
    const wallsActive = updateWalls(dt);
    active = wallsActive || active;
    for (const unit of lights.values()) active = unit.update(dt) || active;
    for (const unit of acs.values()) active = unit.update(dt) || active;
    for (const unit of cameras.values()) active = unit.update(dt) || active;
    for (const unit of vacuums.values()) if (unit.group.visible) active = unit.update(dt) || active;
    // A TV that plays is ambient, like a twinkling tree; one fading in or out is a real change.
    for (const unit of tvs.values()) if (unit.group.visible) active = (unit.update(dt) && !unit.animating) || active;
    // Trees that twinkle and snow that falls keep the stage drawing, but at a gentler pace than
    // a real change: about 30 frames a second, which is plenty for lights and costs half.
    let ambient = false;
    // A linked computer that is awake blinks its logo screen.
    for (const { furniture } of floors.values()) {
      for (const screen of furniture.userData.computerScreens || []) {
        const on = Boolean(screen.id && store.state.appliances?.[screen.id]?.on);
        const pulse = 0.5 + 0.5 * Math.sin(now / 380);
        const wantMap = on ? screen.material.userData.on : screen.material.userData.off;
        if (screen.material.map !== wantMap) { screen.material.map = wantMap; screen.material.needsUpdate = true; }
        screen.material.color.setScalar(on ? 0.25 + 1.35 * pulse : 1);
        for (const fan of screen.fans || []) fan.emissiveIntensity = on ? 0.6 + 0.6 * pulse : 0;
        if (screen.glass) screen.glass.emissiveIntensity = on ? 0.35 : 0;
        if (screen.keyboard) screen.keyboard.emissiveIntensity = on ? 0.35 + 0.85 * pulse : 0;
        if (screen.glow) screen.glow.opacity = on ? 0.10 + 0.22 * pulse : 0;
        if (screen.light) screen.light.intensity = on ? 0.35 + 0.75 * pulse : 0;
        if (on) ambient = true;
      }
    }
    // A console that is on lights its strip/screen, gently pulsing;
    // off (or PlayStation rest mode) stays dark.
    for (const { furniture } of floors.values()) {
      for (const cp of furniture.userData.consoleParts || []) {
        const on = Boolean(cp.id && store.state.appliances?.[cp.id]?.on);
        const pulse = 0.5 + 0.5 * Math.sin(now / 420);
        for (const m of cp.mats) m.emissiveIntensity = on ? 1.1 + 0.9 * pulse : 0;
        if (cp.light) cp.light.intensity = on ? 0.25 + 0.45 * pulse : 0;
        if (on) ambient = true;
      }
    }
    // A playing speaker glows, its equalizer dances and notes drift up;
    // an Echo Show swaps its clock for the cover art.
    for (const { furniture } of floors.values()) {
      for (const sp of furniture.userData.speakerParts || []) {
        const st = sp.id ? store.state.speakers?.[sp.id] : null;
        const playing = st?.playing === 'playing';
        const paused = st?.playing === 'paused';
        const pulse = 0.5 + 0.5 * Math.sin(now / 300);
        if (sp.top) sp.top.emissiveIntensity = playing ? 0.7 + 0.6 * pulse : paused ? 0.3 : 0.12;
        // Per-brand light play: Google dots chase in sequence, the Echo
        // the HomePod top swirls, soundbar LEDs dance.
        for (const dot of sp.dots || []) {
          const chase = 0.5 + 0.5 * Math.sin(now / 220 - (dot.userData.phase || 0) * 1.1);
          dot.material.emissiveIntensity = playing ? 0.4 + 2.2 * chase * chase : paused ? 0.5 : 0.18;
          const sc = playing ? 1 + 0.45 * chase : 1;
          dot.scale.setScalar(sc);
        }
        if (sp.topMesh && playing) sp.topMesh.rotation.z = now / 900;
        if (sp.light) sp.light.intensity = playing ? 0.3 + 0.5 * pulse : 0;
        sp.bars.forEach((bar, i) => {
          bar.material.opacity = playing ? 0.95 : 0;
          bar.scale.y = playing ? 0.35 + 0.65 * Math.abs(Math.sin(now / 240 + i * 1.3)) : 0.1;
        });
        for (const note of sp.notes) {
          const t = ((now / 2600) + note.userData.phase) % 1;
          note.material.opacity = playing ? Math.sin(t * Math.PI) * 0.9 : 0;
          note.position.y += 0; // base kept below via userData
          if (note.userData.baseY === undefined) note.userData.baseY = note.position.y;
          note.position.y = note.userData.baseY + t * 0.35;
          note.position.x = (note.userData.phase - 1 / 3) * 0.27 + Math.sin(now / 500 + note.userData.phase * 6) * 0.02;
        }
        if (sp.screen) {
          const art = playing || paused ? st?.art : null;
          if (art && sp.screen.userData.artUrl !== art) {
            sp.screen.userData.artUrl = art;
            new THREE.TextureLoader().load(art, (tex) => {
              tex.colorSpace = THREE.SRGBColorSpace;
              if (sp.screen.userData.artUrl === art) {
                sp.screen.map = tex; sp.screen.emissiveMap = tex; sp.screen.needsUpdate = true;
              }
            }, undefined, () => { sp.screen.userData.artUrl = null; });
          } else if (!art && sp.screen.userData.artUrl) {
            sp.screen.userData.artUrl = null;
            sp.screen.map = sp.screen.userData.clock || sp.screen.map;
            sp.screen.emissiveMap = sp.screen.map;
            sp.screen.needsUpdate = true;
          }
          if (!sp.screen.userData.clock) sp.screen.userData.clock = sp.screen.map;
          sp.screen.emissiveIntensity = playing || paused ? 0.85 : 0.55;
        }
        if (playing) ambient = true;
      }
    }
    for (const unit of lights.values()) if (unit.animating && unit.group.visible) ambient = true;
    if (atmosphere.update(dt, now)) ambient = true;
    if (christmas?.animating) {
      christmas.update(dt);
      ambient = true;
    }
    for (const unit of vacuums.values()) if (unit.animating && unit.group.visible) ambient = true;
    for (const unit of tvs.values()) if (unit.animating && unit.group.visible) ambient = true;
    // The moon goes round with the camera and the walls/wardrobes sink
    // while it turns, so its one directional map is redrawn whenever
    // either has moved: a frozen map makes surfaces crossing a wall
    // (a built-in wardrobe above all) flicker with shadow acne until
    // the camera rests and the shadow is finally projected. The lamps'
    // six-face maps stay on request, as before: they only catch up
    // once everything stops, which is where the stutter would be.
    const moonMoved = wallsActive || (!atmosphere.active && Math.abs(rig.az - shadowAz) > 0.35);
    if (shadowFrames > 0 || moonMoved || (!active && (wallsMoved || Math.abs(rig.az - shadowAz) > 1))) {
      if (shadowFrames > 0 || (!active && wallsMoved)) {
        for (const shadow of lampShadows) shadow.needsUpdate = true;
        wallsMoved = false;
      }
      renderer.shadowMap.needsUpdate = true;
      shadowFrames = Math.max(0, shadowFrames - 1);
      shadowAz = rig.az;
      active = true;
    }
    if (active || awake > 0 || ambient) {
      composer.render(dt);
      awake = Math.max(0, awake - 1);
      if (hovered && active) onHover({ ...hovered, ...screenAnchor(hovered) });
    }
    if (running && (active || awake > 0)) raf = requestAnimationFrame(frame);
    else if (running && ambient) {
      gentle = setTimeout(() => { gentle = 0; if (running && !raf) raf = requestAnimationFrame(frame); }, 1000 / 30 - 16);
    }
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    width = r.width;
    height = r.height;
    const pr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(pr);
    renderer.setSize(width, height, false);
    composer.setPixelRatio(pr);
    composer.setSize(width, height);
    camera.aspect = width / height;
    // Centre the model between header and panel by shifting the projection window.
    camera.setViewOffset(width, height, 0, -(topInset - bottomInset) / 2, width, height);
    camera.updateProjectionMatrix();
    frameGoal();
    wake(3);
  }

  /* ---------- what a demo camera sees ---------- */

  // A demo camera films the model itself: the scene is drawn from its lens into a small
  // off-screen target, tone-mapped like the stage, and read back for the page to draw on.
  const feedCam = new THREE.PerspectiveCamera(50, 16 / 9, 0.05, 40);
  const feedOutput = new OutputPass();
  const feed = { w: 0, h: 0, hdr: null, ldr: null, pixels: null };

  function feedTargets(w, h) {
    if (feed.w === w && feed.h === h) return;
    feed.hdr?.dispose();
    feed.ldr?.dispose();
    feed.w = w;
    feed.h = h;
    feed.hdr = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType });
    feed.ldr = new THREE.WebGLRenderTarget(w, h);
    feed.pixels = new Uint8Array(w * h * 4);
  }

  // Draws what camera `id` sees into `out` (RGBA, `w`×`h`, top row first). Its floor is shown
  // for the moment, whichever one the stage shows. Returns false for an unknown camera.
  function renderFeed(id, out, w, h) {
    const unit = cameras.get(id);
    if (!unit) return false;
    feedTargets(w, h);
    unit.lens(feedCam);
    feedCam.aspect = w / h;
    feedCam.fov = verticalFov(unit.cfg.fov, w / h);
    feedCam.updateProjectionMatrix();
    const camLevel = levelById.get(unit.cfg.level);
    const shown = new Map();
    const show = (obj, on) => { shown.set(obj, obj.visible); obj.visible = on; };
    if (camLevel !== level) {
      for (const [lid, { group }] of floors) show(group, levelById.get(lid).elevation <= camLevel.elevation);
      for (const u of [...lights.values(), ...acs.values(), ...cameras.values(), ...vacuums.values(), ...tvs.values()]) show(u.group, u.cfg.level === camLevel.id);
    }
    for (const u of cameras.values()) show(u.cone, false);
    const before = renderer.getRenderTarget();
    renderer.setRenderTarget(feed.hdr);
    renderer.clear();
    renderer.render(scene, feedCam);
    feedOutput.renderToScreen = false;
    feedOutput.render(renderer, feed.ldr, feed.hdr);
    renderer.readRenderTargetPixels(feed.ldr, 0, 0, w, h, feed.pixels);
    renderer.setRenderTarget(before);
    for (const [obj, visible] of shown) obj.visible = visible;
    // WebGL's rows run bottom up.
    const row = w * 4;
    for (let y = 0; y < h; y++) out.set(feed.pixels.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    return true;
  }

  const world = {
    lights,
    acs,
    cameras,
    vacuums,
    tvs,
    renderFeed,
    get debug() { return import.meta.env.DEV ? { renderer, composer, scene, camera, christmas } : null; },

    setInsets(top, bottom) { topInset = top; bottomInset = bottom; resize(); },
    // Opening states (mockup): show a door/window state, drive a blind.
    setOpening(id, patch, opts) {
      let state = null;
      for (const { house } of floors.values()) state = house.setOpening(id, patch, opts) || state;
      wake(4);
      return state;
    },
    openingState(id) {
      for (const { house } of floors.values()) {
        const state = house.openingState(id);
        if (state) return state;
      }
      return null;
    },
    resize,
    setAtmosphere(next) { atmosphere.set(next); shadowFrames = 3; wake(4); },
    refreshAtmosphere() { if (atmosphere.active) { atmosphere.apply(); shadowFrames = 3; wake(4); } },

    get level() { return level.id; },

    // Shows another floor of the home (and the ones under it).
    setLevel(id) {
      const next = levelById.get(id);
      if (!next || next === level) return;
      level = next;
      showLevel();
      if (rig.focus && levelOf(rig.focus) !== level.id) rig.focus = null;
      placeMoon(rig.az);
      frameGoal();
      userMoved();
      wake(4);
      onLevel(level.id);
    },

    focus(next) {
      const on = next && levelOf(next);
      if (on && on !== level.id) world.setLevel(on);
      rig.focus = next;
      rig.zoom = next ? 1 : home.zoom;
      if (next) rig.pan.set(0, 0, 0);
      else rig.pan.copy(home.pan);
      rig.goal.az = nearestAz(next?.kind === 'ac' ? acView(acs.get(next.id).cfg) : next?.kind === 'camera' ? acView(cameras.get(next.id).cfg)
        : next?.kind === 'light' ? festiveView(lights.get(next.id)) : next?.kind === 'tv' ? tvView(tvs.get(next.id)) : home.az, rig.goal.az);
      rig.goal.el = next?.kind === 'ac' ? 30 : next?.kind === 'camera' ? 36 : next?.kind === 'opening' ? 38 : next?.kind === 'light' ? 24 : next?.kind === 'tv' ? 22 : (next?.kind === 'appliance' || next?.kind === 'speaker') ? 34 : home.el;
      for (const [id, unit] of cameras) unit.showCone(next?.kind === 'camera' && next.id === id);
      frameGoal();
      reportView();
      wake();
    },

    // Back to the plan's own view, of whatever is in focus.
    resetView() {
      home.az = baseAz;
      home.el = baseEl;
      home.zoom = 1;
      home.pan.set(0, 0, 0);
      rig.zoom = 1;
      rig.pan.set(0, 0, 0);
      const unit = rig.focus?.kind === 'ac' ? acs.get(rig.focus.id) : rig.focus?.kind === 'camera' ? cameras.get(rig.focus.id) : null;
      rig.goal.az = nearestAz(unit ? acView(unit.cfg) : baseAz, rig.goal.az);
      rig.goal.el = rig.focus?.kind === 'ac' ? 30 : rig.focus?.kind === 'camera' ? 36 : baseEl;
      frameGoal();
      reportView();
      wake();
    },

    // Camera sweep + staggered light-up, played whenever the panel appears.
    intro() {
      syncAll({ instant: true });
      for (const unit of lights.values()) { unit.level = 0; unit.write(); }
      for (const unit of acs.values()) unit.power = 0;
      syncAll({ stagger: true });
      for (const [id, unit] of cameras) unit.apply(store.state.cameras[id], { instant: true });
      frameGoal();
      rig.az = rig.goal.az - 16;
      rig.el = rig.goal.el + 9;
      rig.dist = rig.goal.dist * 1.28;
      rig.target.copy(rig.goal.target);
      wake(4);
    },

    setRunning(on) {
      running = on;
      if (on) wake(4);
      else {
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        if (gentle) { clearTimeout(gentle); gentle = 0; }
      }
    },

    dispose() {
      unsubscribe();
      running = false;
      if (gentle) clearTimeout(gentle);
      christmas?.dispose();
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      composer.dispose();
      target.dispose();
      feed.hdr?.dispose();
      feed.ldr?.dispose();
      feedOutput.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },

    /** Sends Santa's sleigh over the home now, in Christmas mode (it also comes by itself now and then). */
    santa() { christmas?.santa(); wake(); },

    // Jump every running animation to its end state (used by tests and screenshots).
    settle(seconds = 6) {
      for (let t = 0; t < seconds; t += 0.05) {
        updateRig(0.05);
        updateWalls(0.05);
        for (const unit of lights.values()) unit.update(0.05);
        for (const unit of acs.values()) unit.update(0.05);
        for (const unit of cameras.values()) unit.update(0.05);
        for (const unit of vacuums.values()) unit.update(0.05);
        for (const unit of tvs.values()) unit.update(0.05);
        christmas?.update(0.05);
      }
      for (const shadow of lampShadows) shadow.needsUpdate = true;
      renderer.shadowMap.needsUpdate = true;
      composer.render(0);
    },
  };

  // Looking at an AC slightly from the side shows its airflow better.
  const acView = (cfg) => baseAz + (WALL_SIDE[cfg.wall] ?? 0);
  // A garland is looked at face on, from the room; a tree from where the home is looked at.
  const festiveView = (unit) => {
    if (unit.cfg.festive?.kind !== 'garland') return home.az;
    return THREE.MathUtils.radToDeg(unit.group.rotation.y);
  };

  // A TV is looked at from in front, a little to the side, the way one sits to watch it.
  const tvView = (unit) => THREE.MathUtils.radToDeg(unit.group.rotation.y) + 18;

  // The floor a room, a lamp or an AC is on.
  function levelOf(t) {
    if (t.kind === 'room') return config.rooms.find((r) => r.id === t.id)?.level;
    if (t.kind === 'appliance') return (config.appliances || []).find((a) => a.id === t.id)?.level;
    if (t.kind === 'speaker') return (config.speakers || []).find((a) => a.id === t.id)?.level;
    return t.kind === 'opening' ? (config.openings || []).find((o) => o.id === t.id)?.level
      : (t.kind === 'ac' ? acs : t.kind === 'camera' ? cameras : t.kind === 'vacuum' ? vacuums : t.kind === 'tv' ? tvs : lights).get(t.id)?.cfg.level;
  }

  syncAll({ instant: true });
  resize();
  updateRig(0, true);
  return world;
}

const WALL_SIDE = { north: -14, west: 14, south: 0, east: 0 };
