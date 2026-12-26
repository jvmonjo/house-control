// Home editor (a window on the Mac, full screen on the iPhone): a top-down plan you can drag
// things around on, an inspector for the selected item, a live 3D preview and the links to
// real devices. On a phone the same pieces are laid out for a finger: the plan fills the
// screen, the inspector is a sheet from the bottom, pinch zooms and drag pans.
import './editor.css';
import {
  normalize, loadRawConfig, LIGHT_KINDS, FLOOR_KINDS, isLinked, levelsOf,
  TREE_STYLES, TREE_COLORS, TREE_ORNAMENTS, TREE_TOPPERS, GARLAND_STYLES, FESTIVE_PALETTES, FESTIVE_EFFECTS,
} from '../config.js';
import { createWorld } from '../three/world.js';
import { FURNITURE_TYPES, footprint } from '../three/furniture.js';
import { h, clamp } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { isNative, isNativeShell, isBridge, isPhone, platform, call, post, haptic, incoming } from '../bridge.js';
import { createConnections } from './connections.js';
import { t, tc, tn, formatNumber } from '../i18n.js';
import {
  roomRects, rectBounds, normalizeRects, roomEdges, roomOutlinePath,
  pointInRoom, pointOnRoomEdge, roomArea, roomLabelPoint,
  roomsAreContiguous, areRoomsConnected, mergeRoomRects, openingOnInternalSeam,
  isPolyRoom, roomSegments, polyBounds,
  outlineVertices, rectFromPoly, moveVertex, insertVertex, deleteVertex,
  snapPoint, openingEdgeParams, pointOnSide, pointSegment,
} from '../room-geo.js';

const SVG = 'http://www.w3.org/2000/svg';
const sv = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  el.append(...kids.filter((k) => k != null));
  return el;
};

const KEYS = { room: 'rooms', light: 'lights', ac: 'acs', camera: 'cameras', vacuum: 'vacuums', tv: 'tvs', furniture: 'furniture', opening: 'openings', scene: 'scenes' };
const TITLES = { room: t('Rooms'), light: t('Lights'), ac: t('Air conditioners'), camera: t('Cameras'), vacuum: t('Robot vacuums'), tv: t('TVs'), furniture: t('Furniture'), opening: t('Doors & windows'), scene: t('Scenes') };
const ADD_TITLES = { room: t('Add a room'), light: t('Add a lamp'), ac: t('Add an air conditioner'), camera: t('Add a camera'), vacuum: t('Add a robot vacuum'), tv: t('Add a TV'), furniture: t('Add furniture'), opening: t('Add a door'), scene: t('Add a scene') };
const FLOOR_FILL = { oak: '#4a3d2e', walnut: '#3c2f28', tile: '#39424b', stone: '#30353c' };
const WALLS = ['north', 'east', 'south', 'west'];
// Names a new floor gets (written into the plan, in the language of the person adding it).
const LEVEL_NAMES = [t('Ground floor'), t('First floor'), t('Second floor'), t('Third floor'), t('Fourth floor'), t('Fifth floor')];
const HANDLES = { nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5] };
const MIN_ROOM = 0.6; // metres, either way
const SCENE_ICONS = ['sun', 'sofa', 'film', 'moon', 'door', 'table', 'bed', 'tv', 'power', 'sparkles'];
const REGIONS = [
  ['eu', t('Central Europe')], ['eu-w', t('Western Europe')], ['us', t('Western America')], ['us-e', t('Eastern America')],
  ['cn', t('China')], ['in', t('India')], ['sg', t('Singapore')],
];
// What the plan's own words (fixture types, walls, floorings…) are called on screen; the plan
// itself keeps the English ids.
const LIGHT_LABEL = { ceiling: t('Ceiling light'), pendant: t('Pendant'), spots: t('Spots'), floor: t('Floor lamp'), table: t('Table lamp'), strip: t('Light strip') };
const WALL_LABEL = { north: t('North wall'), east: t('East wall'), south: t('South wall'), west: t('West wall') };
const FLOOR_LABEL = { oak: t('Oak'), walnut: t('Walnut'), tile: t('Tiles'), stone: t('Stone') };
const OPENING_LABEL = { door: t('Door'), open: t('Open passage'), window: t('Window'), railing: t('Railing') };
const FURNITURE_LABEL = {
  rug: t('Rug'), sofa: t('Sofa'), armchair: t('Armchair'), coffeeTable: t('Coffee table'), tv: t('TV'), sideboard: t('Sideboard'), tvBench: t('TV bench (BESTÅ)'),
  diningSet: t('Dining table'), island: t('Kitchen island'), kitchen: t('Kitchen units'), fridge: t('Fridge'), bed: t('Bed'),
  nightstand: t('Nightstand'), dresser: t('Dresser'), plant: t('Plant'), vanity: t('Vanity'), bathtub: t('Bathtub'), toilet: t('Toilet'),
  desk: t('Desk'), wardrobe: t('Wardrobe'), builtInWardrobe: t('Built-in wardrobe'), bookshelf: t('Bookshelf'), stairs: t('Stairs'),
  sofaChaiseLeft: t('Sofa with chaise (left)'), sofaChaiseRight: t('Sofa with chaise (right)'),
  shower: t('Shower'), washer: t('Washing machine'), dryer: t('Tumble dryer'), dishwasher: t('Dishwasher'),
  oven: t('Oven'), bidet: t('Bidet'), outdoorSet: t('Outdoor table'), sunLounger: t('Sun lounger'),
  rattanEggChair: t('Rattan egg chair'), rattanPouf: t('Rattan pouf'), rattanSideTable: t('Rattan side table'),
  crib: t('Crib'), fireplace: t('Fireplace'), bench: t('Bench'), shoeCabinet: t('Shoe cabinet'), waterHeater: t('Water heater'), microwave: t('Microwave'), coffeeMaker: t('Capsule coffee maker'), coffeeMakerAuto: t('Bean-to-cup coffee machine'), macbook: t('MacBook'), pc: t('Desktop PC'), mirror: t('Standing mirror'),
  ps4: t('PlayStation 4'), ps5: t('PlayStation 5'), switch: t('Nintendo Switch'),
  nestMini: t('Google Nest Mini'), googleHome: t('Google Home'), echoDot: t('Amazon Echo Dot'), echoShow: t('Amazon Echo Show'), homepod: t('Apple HomePod'), homepodMini: t('HomePod mini'), soundbar: t('Soundbar'),
};

// The furniture catalogue, grouped so the type picker is not one long drawer.
const FURNITURE_GROUPS = [
  ['Living room', ['sofa', 'sofaChaiseLeft', 'sofaChaiseRight', 'armchair', 'coffeeTable', 'sideboard', 'tvBench', 'tv', 'rug', 'fireplace', 'plant']],
  ['Dining and kitchen', ['diningSet', 'kitchen', 'island', 'fridge']],
  ['Appliances', ['washer', 'dryer', 'dishwasher', 'oven', 'microwave', 'coffeeMaker', 'coffeeMakerAuto', 'waterHeater']],
  ['Computers', ['macbook', 'pc', 'desk']],
  ['Speakers', ['nestMini', 'googleHome', 'echoDot', 'echoShow', 'homepod', 'homepodMini', 'soundbar']],
  ['Video games', ['ps4', 'ps5', 'switch']],
  ['Bedroom', ['bed', 'nightstand', 'dresser', 'wardrobe', 'builtInWardrobe', 'crib', 'mirror']],
  ['Bathroom', ['bathtub', 'shower', 'toilet', 'bidet', 'vanity']],
  ['Storage and hall', ['bookshelf', 'shoeCabinet', 'bench']],
  ['Outdoor', ['outdoorSet', 'sunLounger', 'rattanEggChair', 'rattanPouf', 'rattanSideTable']],
  ['Structure', ['stairs']],
];
const ICON_LABEL = {
  sun: tc('icon', 'Sun'), sofa: tc('icon', 'Sofa'), film: tc('icon', 'Film'), moon: tc('icon', 'Moon'), door: tc('icon', 'Door'),
  table: tc('icon', 'Table'), bed: tc('icon', 'Bed'), tv: tc('icon', 'TV'), power: tc('icon', 'Power'), sparkles: tc('icon', 'Sparkles'),
};
// Christmas trees and garlands.
const TREE_STYLE_LABEL = { classic: tc('tree', 'Classic'), slim: tc('tree', 'Slim'), full: tc('tree', 'Full'), spiral: tc('tree', 'Spiral of lights') };
const TREE_COLOR_LABEL = { green: tc('tree', 'Green'), blue: tc('tree', 'Blue spruce'), frosted: tc('tree', 'Snowy'), white: tc('tree', 'White'), silver: tc('tree', 'Silver'), gold: tc('tree', 'Gold') };
const ORNAMENT_LABEL = { classic: tc('baubles', 'Red and gold'), silver: tc('baubles', 'Silver and blue'), candy: tc('baubles', 'Candy cane'), rainbow: tc('baubles', 'Rainbow'), none: tc('baubles', 'None') };
const TOPPER_LABEL = { star: tc('topper', 'Star'), snowflake: tc('topper', 'Snowflake'), none: tc('topper', 'None') };
const GARLAND_STYLE_LABEL = { swag: tc('garland', 'Draped'), straight: tc('garland', 'Straight'), curtain: tc('garland', 'Curtain') };
const PALETTE_LABEL = {
  multi: tc('lights', 'Multicolour'), warm: tc('lights', 'Warm white'), cool: tc('lights', 'Cool white'), blue: tc('lights', 'Blue'),
  icy: tc('lights', 'Icy'), red: tc('lights', 'Red'), green: tc('lights', 'Green'), purple: tc('lights', 'Purple'),
};
const EFFECT_LABEL = { steady: tc('lights', 'Steady'), twinkle: tc('lights', 'Twinkle'), chase: tc('lights', 'Chase'), fade: tc('lights', 'Fade') };
const label = (map, key) => map[key] || key;
const labelled = (keys, map) => keys.map((k) => [k, label(map, k)]);

const round = (v, step = 0.05) => Math.round(v / step) * step;
const fix = (v) => Math.round(v * 1000) / 1000;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'item';

// A TV on a stand leaves a plain TV cabinet in the plan's furniture too (`device` names it), so
// apps that do not know TVs still show it. The editor works without those and puts them back
// whenever it hands the plan over (withCabinets).
function prepareDoc(doc) {
  for (const key of Object.values(KEYS)) doc[key] ||= [];
  const tvIds = new Set(doc.tvs.map((v) => v.id));
  doc.furniture = doc.furniture.filter((f) => !(f.type === 'tv' && f.device && tvIds.has(f.device)));
  return doc;
}

function withCabinets(doc) {
  const out = structuredClone(doc);
  const level = (roomId) => out.rooms.find((r) => r.id === roomId)?.level;
  for (const v of out.tvs || []) {
    if (v.wall || !Array.isArray(v.pos)) continue;
    const cabinet = { type: 'tv', pos: [...v.pos], rot: v.rot || 0, width: Math.round(((v.width || 1.22) / 0.84) * 100) / 100, device: v.id };
    if (level(v.room)) cabinet.level = level(v.room);
    out.furniture.push(cabinet);
  }
  return out;
}

export async function bootEditor(root) {
  let doc = prepareDoc(structuredClone(await loadRawConfig()));

  // "connections", "service:smartlife|homeassistant|hue|homekit": where the editor opens
  // (HOUSE_OPEN_EDITOR, or the Mac's Settings window through incoming.openSection);
  // "light:<id>", "vacuum:<id>"…: that device, selected (the panel's "Change the look").
  const sectionSel = (at) => {
    if (at === 'connections') return { kind: 'connections' };
    if (at === 'devices') return { kind: 'devices' };
    if (at.startsWith('service:')) return { kind: 'service', service: at.slice(8) };
    if (at === 'tuya') return { kind: 'service', service: 'smartlife' };
    const [kind, id] = at.split(':');
    const index = KEYS[kind] && id ? (doc[KEYS[kind]] || []).findIndex((x) => x.id === id) : -1;
    return index >= 0 ? { kind, index } : { kind: 'home' };
  };
  let sel = sectionSel(window.__HOUSE_BOOT__?.section || new URLSearchParams(location.search).get('section') || '');
  // "Unsaved changes": the plan differs from the one last loaded or saved (`saved`, as JSON), so
  // undoing back to it clears the mark and redo sets it again. Set through setDirty().
  let dirty = false;
  let saved = '';
  let world = null;
  let phone = null; // the iPhone's layout and gestures, set up by buildPhoneLayout()
  let previewLights = true;
  let level = levelsOf(doc)[0].id; // the floor being edited
  let view = null; // the part of the plan on show, a box in metres, or null to fit the floor
  let mergeFrom = null; // room index when picking a contiguous room to merge with
  const undo = [];
  const redo = [];
  const tuya = {
    info: window.__HOUSE_BOOT__?.tuya || { configured: false, accessId: '', region: 'eu' },
    account: window.__HOUSE_BOOT__?.smartLife || { connected: false, userCode: '', account: '' },
    devices: null, busy: false, error: null, qr: null,
    get linked() { return this.account.connected || this.info.configured; },
  };
  const links = createConnections({
    rerender: () => {
      renderSidebar();
      if (['connections', 'service', 'devices', 'light', 'ac', 'camera', 'vacuum', 'tv', 'opening', 'furniture'].includes(sel.kind)) renderInspector();
    },
    toast,
    usedBy: () => links.usedMap(doc),
    // On the native iPhone app the connection screens are native ones, shown over the editor.
    onOpen: (service) => (isPhone && isNativeShell && service ? post('openConnection', { service })
      : select(service ? { kind: 'service', service } : { kind: 'connections' })),
  });
  // Smart Life signed in or out on its own screen: the overview and the pickers follow.
  const smartLifeChanged = () => links.refreshInfo().then(() => links.load({ quiet: true }));

  /* ---------- layout ---------- */

  const nameInput = h('input.title-input', { value: doc.name || t('Home'), spellcheck: 'false', 'aria-label': t('Home name') });
  nameInput.addEventListener('input', () => { snapshot('name'); doc.name = nameInput.value; touch({ inspector: sel.kind === 'home' }); });
  const status = h('div.status');
  const saveBtn = h('button.btn.primary', { onclick: save }, icon('check', 15, 2.4), t('Save & apply'));
  const closeLabel = h('span', t('Close'));
  const closeBtn = h('button.btn', { title: t('Close'), onclick: () => requestDesktopClose() }, icon('close', 14, 2.2), closeLabel);
  const mergeBar = h('div.merge-bar', { hidden: true });
  const hint = h('div.hint', t('Tap to select · drag what is selected · pinch to zoom'));
  const levelBar = h('div.levels', { role: 'tablist', 'aria-label': t('Floors') });
  // An empty floor says how to start it.
  const emptyCard = h('div.empty-card');
  const toastEl = h('div.toast');

  const closeEditor = () => {
    if (isNativeShell) post('close');
    else location.href = './';
  };

  let desktopDialog = null;
  const hideDesktopDialog = () => { if (desktopDialog) desktopDialog.hidden = true; };
  function requestDesktopClose() {
    if (!dirty) { closeEditor(); return; }
    if (!desktopDialog) {
      desktopDialog = h('div.ed-dialog-backdrop', { hidden: true, onclick: (ev) => { if (ev.target === desktopDialog) hideDesktopDialog(); } },
        h('div.ed-dialog', { role: 'dialog', 'aria-modal': 'true' },
          h('h3', t('Unsaved changes')),
          h('p', t('Save your changes before closing?')),
          h('div.ed-dialog-actions',
            h('button.btn.primary', { onclick: async () => { hideDesktopDialog(); await save(); if (!dirty) closeEditor(); } }, t('Save and close')),
            h('button.btn.danger', { onclick: () => { hideDesktopDialog(); setDirty(false); closeEditor(); } }, t('Discard changes')),
            h('button.btn', { onclick: hideDesktopDialog }, t('Keep editing')))));
      root.append(desktopDialog);
    }
    desktopDialog.hidden = false;
  }

  function syncCloseButton() {
    const label = dirty ? t('Cancel') : t('Close');
    closeLabel.textContent = label;
    closeBtn.title = label;
  }

  const sidebar = h('aside.side');
  const plan = sv('svg', { class: 'plan', tabindex: 0 });
  const inspector = h('div.inspector');
  const previewHost = h('div.preview');
  const previewToggle = h('button.chip', { onclick: () => { previewLights = !previewLights; schedulePreview(0); } });

  if (isPhone) buildPhoneLayout();
  else root.replaceChildren(h('div.editor',
    h('header.bar',
      !isNativeShell ? h('button.btn', { onclick: () => requestDesktopClose() }, icon('back', 15, 2.2), t('Back')) : null,
      h('div.bar-title', icon('home', 17), nameInput),
      h('div.bar-actions',
        h('button.btn', { title: t('Undo (⌘Z)'), onclick: () => stepHistory(undo, redo) }, t('Undo')),
        h('button.btn', { title: t('Redo (⇧⌘Z)'), onclick: () => stepHistory(redo, undo) }, t('Redo')),
        h('button.btn', { onclick: importPlan }, t('Import…')),
        h('button.btn', { onclick: exportPlan }, t('Export…')),
        closeBtn,
        saveBtn)),
    sidebar,
    h('main.canvas', plan, levelBar, mergeBar, emptyCard, addBar(), zoomBar()),
    h('aside.right', h('div.preview-wrap', previewHost, previewToggle), inspector),
    h('footer.foot', status),
    toastEl));

  /* ---------- history ---------- */

  let lastSnapshotKey = null;
  function snapshot(key = null) {
    if (key && key === lastSnapshotKey) return; // coalesce a drag or a burst of typing into one step
    lastSnapshotKey = key;
    undo.push(JSON.stringify(doc));
    if (undo.length > 100) undo.shift();
    redo.length = 0;
  }

  function stepHistory(from, to) {
    if (!from.length) return;
    to.push(JSON.stringify(doc));
    doc = JSON.parse(from.pop());
    lastSnapshotKey = null;
    mergeFrom = null;
    checkLevel();
    if (sel.index != null && !doc[KEYS[sel.kind]]?.[sel.index]) sel = { kind: 'home' };
    if (sel.kind === 'room' && sel.vertex != null && !doc.rooms[sel.index]?.poly?.[sel.vertex]) delete sel.vertex;
    if (sel.kind === 'rooms') {
      const kept = sel.indices.filter((i) => doc.rooms[i] && here('room', doc.rooms[i]));
      sel = kept.length > 1 ? { kind: 'rooms', indices: kept } : kept.length === 1 ? { kind: 'room', index: kept[0] } : { kind: 'home' };
    }
    if (sel.kind === 'level' && !levelList().some((l) => l.id === sel.id)) sel = { kind: 'home' };
    nameInput.value = doc.name || '';
    touch();
  }

  // The Mac shell is told, so closing the window or quitting can ask about unsaved changes.
  function setDirty(next) {
    if (next === dirty) return;
    dirty = next;
    syncCloseButton();
    if (platform === 'macos') post('editorDirty', { dirty });
  }

  function touch({ inspector: redrawInspector = true } = {}) {
    setDirty(JSON.stringify(doc) !== saved);
    renderSidebar();
    renderPlan();
    if (redrawInspector) renderInspector();
    validate();
    schedulePreview();
  }

  function select(next) {
    mergeFrom = null;
    // Something on another floor (picked in the list or a scene's rules): that floor comes up.
    const item = next.index != null ? doc[KEYS[next.kind]]?.[next.index] : null;
    const on = item && levelOf(next.kind, item);
    if (on && on !== level) { level = on; view = null; world?.setLevel(level); }
    sel = next;
    lastSnapshotKey = null;
    renderSidebar();
    renderPlan();
    renderInspector();
    if (isPhone) phone.selected(next);
  }

  function toast(text, bad = false) {
    toastEl.textContent = text;
    toastEl.className = `toast show${bad ? ' bad' : ''}`;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { toastEl.className = 'toast'; }, 2600);
  }

  /* ---------- floors ---------- */

  const levelList = () => levelsOf(doc);
  const firstLevel = () => levelList()[0].id;
  const levelName = (id) => levelList().find((l) => l.id === id)?.name || id;
  const roomLevel = (id) => doc.rooms.find((r) => r.id === id)?.level ?? firstLevel();
  const levelRooms = (id = level) => doc.rooms.filter((r) => (r.level ?? firstLevel()) === id);
  // The floor an item is on; null for a scene, which is for the whole home.
  function levelOf(kind, item) {
    if (kind === 'light' || kind === 'ac' || kind === 'camera' || kind === 'vacuum' || kind === 'tv') return roomLevel(item.room);
    if (kind === 'room' || kind === 'furniture' || kind === 'opening') return item.level ?? firstLevel();
    return null;
  }
  const here = (kind, item) => { const l = levelOf(kind, item); return l == null || l === level; };
  // New things on a home with floors say which one they are on.
  const stamp = (item) => (Array.isArray(doc.levels) && doc.levels.length ? { ...item, level } : item);
  // The floor right under the one being edited, drawn faintly to line things up with.
  function below(id = level) {
    const list = levelList();
    const i = list.findIndex((l) => l.id === id);
    return i > 0 ? list[i - 1] : null;
  }
  const outline = (rooms) => rooms.length && {
    minX: Math.min(...rooms.map((r) => r.rect[0])), minZ: Math.min(...rooms.map((r) => r.rect[1])),
    maxX: Math.max(...rooms.map((r) => r.rect[0] + r.rect[2])), maxZ: Math.max(...rooms.map((r) => r.rect[1] + r.rect[3])),
  };

  function checkLevel() {
    if (!levelList().some((l) => l.id === level)) level = firstLevel();
  }

  function setLevel(id) {
    if (id === level || !levelList().some((l) => l.id === id)) return;
    level = id;
    view = null;
    const item = sel.index != null ? doc[KEYS[sel.kind]]?.[sel.index] : null;
    if (item && !here(sel.kind, item)) sel = { kind: 'home' };
    if (sel.kind === 'level') sel = { kind: 'level', id };
    lastSnapshotKey = null;
    renderSidebar();
    renderPlan();
    renderInspector();
    world?.setLevel(level);
    haptic('tick');
  }

  // Before the floors change, everything says which one it is on (without "levels" in the
  // plan, or "level" on an item, it is on the first floor, and the first may be about to change).
  function pinLevels() {
    const first = firstLevel();
    for (const key of ['rooms', 'furniture', 'openings']) for (const item of doc[key]) item.level ??= first;
  }

  // Back to a home on one floor: the plan looks as if it never had floors.
  function unpinLevels() {
    delete doc.levels;
    for (const key of ['rooms', 'furniture', 'openings']) for (const item of doc[key]) delete item.level;
    level = firstLevel();
  }

  function addLevel(where = 'above') {
    snapshot();
    if (!Array.isArray(doc.levels) || !doc.levels.length) {
      const name = levelList()[0].name;
      doc.levels = [{ id: 'ground', name }];
      level = 'ground';
    }
    pinLevels();
    const ids = new Set(doc.levels.map((l) => l.id));
    let n = doc.levels.length + 1;
    while (ids.has(`floor${n}`)) n++;
    const id = `floor${n}`;
    const name = where === 'below' ? t('Basement') : LEVEL_NAMES[doc.levels.length] || t('Floor {n}', { n: doc.levels.length + 1 });
    doc.levels.splice(where === 'below' ? 0 : doc.levels.length, 0, { id, name });
    level = id;
    view = null;
    sel = { kind: 'level', id };
    world?.dispose();
    world = null;
    touch();
    toast(t('{name} added', { name }));
  }

  function removeLevel(id) {
    if (levelList().length < 2) return;
    snapshot();
    pinLevels();
    const gone = new Set(levelRooms(id).map((r) => r.id));
    dropRooms(gone);
    doc.furniture = doc.furniture.filter((f) => f.level !== id);
    doc.openings = doc.openings.filter((o) => o.level !== id);
    const name = levelName(id);
    doc.levels = doc.levels.filter((l) => l.id !== id);
    if (doc.levels.length === 1) unpinLevels();
    checkLevel();
    sel = { kind: 'home' };
    view = null;
    touch();
    toast(isPhone ? t('{name} removed · Undo brings it back', { name }) : t('{name} removed · ⌘Z brings it back', { name }));
  }

  function moveLevel(id, step) {
    pinLevels();
    const list = doc.levels;
    const i = list.findIndex((l) => l.id === id);
    const j = i + step;
    if (i < 0 || j < 0 || j >= list.length) return;
    snapshot();
    [list[i], list[j]] = [list[j], list[i]];
    touch();
  }

  // An opening on a wall only one room of the floor has (an outside wall).
  function outside(o, rooms) {
    const mid = [(o.from[0] + o.to[0]) / 2, (o.from[1] + o.to[1]) / 2];
    return rooms.filter((r) => pointOnRoomEdge(r, mid, 1e-2)).length < 2;
  }

  // The rooms of the floor below, copied up: the same walls, windows and inner doors.
  function copyRoomsFromBelow(id = level) {
    const from = below(id);
    if (!from) return;
    snapshot();
    pinLevels();
    const rooms = levelRooms(from.id);
    for (const r of rooms) {
      const next = { id: uniqueId(`${r.id}.${id}`.replace(/[^a-z0-9.]+/gi, '')), name: r.name, rect: [...r.rect], floor: r.floor, level: id };
      if (Array.isArray(r.rects) && r.rects.length > 1) next.rects = structuredClone(r.rects);
      if (isPolyRoom(r)) next.poly = structuredClone(r.poly);
      doc.rooms.push(next);
    }
    for (const o of doc.openings.filter((x) => x.level === from.id)) {
      if (o.type === 'door' && outside(o, rooms)) continue; // the front door stays downstairs
      doc.openings.push({ ...structuredClone(o), level: id });
    }
    view = null;
    touch();
    toast(tn(rooms.length, '{n} room copied from {floor}', '{n} rooms copied from {floor}', { floor: from.name }));
  }

  // One room as big as the floor below (or the whole home), to divide up.
  function fillLevel(id = level) {
    snapshot();
    pinLevels();
    const b = outline(below(id) ? levelRooms(below(id).id) : doc.rooms) || { minX: 0, minZ: 0, maxX: 6, maxZ: 4 };
    doc.rooms.push({
      id: uniqueId('room'), name: t('New room'), rect: [b.minX, b.minZ, fix(b.maxX - b.minX), fix(b.maxZ - b.minZ)], floor: 'oak',
      ...(Array.isArray(doc.levels) ? { level: id } : {}),
    });
    sel = { kind: 'room', index: doc.rooms.length - 1 };
    view = null;
    touch();
  }

  function renderLevels() {
    const list = levelList();
    levelBar.replaceChildren(
      ...list.map((l) => h(`button.level-tab${l.id === level ? '.active' : ''}`, {
        role: 'tab', 'aria-selected': String(l.id === level),
        title: l.id === level ? t('{floor} · click for its settings', { floor: l.name }) : t('Edit {floor}', { floor: l.name }),
        onclick: () => { if (l.id === level) select({ kind: 'level', id: l.id }); else setLevel(l.id); },
      }, l.name, h('span.n', levelRooms(l.id).length))),
      h('button.level-add', { title: t('Add a floor'), 'aria-label': t('Add a floor'), onclick: () => addLevel() }, icon('plus', 14, 2.4), isPhone ? null : t('Floor')));
    levelBar.querySelector('.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });

    const empty = !levelRooms().length;
    emptyCard.hidden = !empty;
    if (empty) {
      const under = below();
      emptyCard.replaceChildren(h('b', t('{floor} is empty', { floor: levelName(level) })),
        h('p', under ? t('Copy the rooms of {floor}, or start with one room as big as it and divide it up.', { floor: under.name }) : t('Add a room to start.')),
        h('div.empty-actions',
          under ? h('button.btn.primary', { onclick: () => copyRoomsFromBelow() }, icon('copy', 14, 2.2), t('Copy {floor}', { floor: under.name })) : null,
          h('button.btn', { onclick: () => fillLevel() }, icon('room', 14, 2.2), under ? t('One big room') : t('Add a room'))));
    }
  }

  /* ---------- view: what part of the plan is on show ---------- */

  function bounds() {
    const b = outline(levelRooms()) || outline(below() ? levelRooms(below().id) : []) || outline(doc.rooms);
    return b || { minX: 0, minZ: 0, maxX: 6, maxZ: 4 };
  }

  // The floor fitted into the plan's box, clear of the bars over it.
  function fitBox() {
    const b = bounds();
    const rect = plan.getBoundingClientRect();
    const W = rect.width || 390;
    const H = rect.height || 600;
    // On a phone the sides stay clear of the system's back gesture, so the handles there can be grabbed.
    const pad = isPhone ? { top: 64, side: 34, bottom: 24 } : { top: 64, side: 56, bottom: 84 };
    const scale = Math.max(1, Math.min((W - pad.side * 2) / (b.maxX - b.minX), (H - pad.top - pad.bottom) / (b.maxZ - b.minZ)));
    const w = W / scale;
    const hh = H / scale;
    const midY = pad.top + (H - pad.top - pad.bottom) / 2;
    return { x: (b.minX + b.maxX) / 2 - w / 2, y: (b.minZ + b.maxZ) / 2 - midY / scale, w, h: hh };
  }

  const box = () => view || fitBox();

  function applyView() {
    if (view) {
      // The plan's box changed shape (a sheet came up, the window was resized): keep the middle and the zoom.
      const rect = plan.getBoundingClientRect();
      const hh = rect.width ? view.w * rect.height / rect.width : view.h;
      view = { ...view, y: view.y + (view.h - hh) / 2, h: hh };
    }
    const v = box();
    plan.setAttribute('viewBox', `${v.x} ${v.y} ${v.w} ${v.h}`);
  }
  new ResizeObserver(() => applyView()).observe(plan);

  // Zooms by `factor` (above 1 is closer) keeping the plan point under (cx, cy) where it is.
  function zoomAt(factor, cx, cy) {
    const rect = plan.getBoundingClientRect();
    const v = box();
    const fit = fitBox();
    const w = clamp(v.w / factor, 1.6, Math.max(fit.w * 3, 30));
    const hh = w * rect.height / rect.width;
    const fx = (cx - rect.left) / rect.width;
    const fy = (cy - rect.top) / rect.height;
    view = { x: v.x + fx * v.w - fx * w, y: v.y + fy * v.h - fy * hh, w, h: hh };
    applyView();
  }
  function zoomBy(factor) {
    const rect = plan.getBoundingClientRect();
    zoomAt(factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }
  // Shows the whole floor again.
  function reveal() { view = null; applyView(); }

  // How many metres a few screen pixels are: snapping reaches as far.
  const pixels = (px) => px / (plan.getScreenCTM()?.a || 60);

  function zoomBar() {
    return h('div.zoom',
      h('button', { title: t('Zoom in (⌘+ or pinch)'), 'aria-label': t('Zoom in'), onclick: () => zoomBy(1.35) }, icon('zoomIn', 16, 2)),
      h('button', { title: t('Zoom out'), 'aria-label': t('Zoom out'), onclick: () => zoomBy(1 / 1.35) }, icon('zoomOut', 16, 2)),
      h('button', { title: t('Show the whole floor (⌘0)'), 'aria-label': t('Show the whole floor'), onclick: reveal }, icon('fit', 16, 2)));
  }

  // What can be added, for the bar under the plan (Mac) and the Add sheet (phone):
  // [key, icon, label, run, the button's tooltip].
  function addable() {
    return [
      ['room', 'room', t('Room'), () => add('room'), t('Add a room')],
      ['light', 'bulb', t('Lamp'), () => add('light'), t('Add a lamp')],
      ['outlet', 'plug', t('Outlet'), () => add('light', { outlet: true }), t('Add an outlet')],
      ['tree', 'tree', t('Tree'), () => add('light', { festive: 'tree' }), t('Add a Christmas tree')],
      ['garland', 'garland', t('Garland'), () => add('light', { festive: 'garland' }), t('Add a garland')],
      ['ac', 'ac', t('Air conditioner'), () => add('ac'), t('Add an air conditioner')],
      ['camera', 'cctv', t('Camera'), () => add('camera'), t('Add a camera')],
      ['vacuum', 'vacuum', t('Vacuum'), () => add('vacuum'), t('Add a robot vacuum')],
      ['tv', 'tv', t('TV'), () => add('tv'), t('Add a TV')],
      ['door', 'opening', t('Door'), () => add('opening', { type: 'door' }), t('Add a door')],
      ['window', 'window', t('Window'), () => add('opening', { type: 'window' }), t('Add a window')],
      ['railing', 'railing', t('Railing'), () => add('opening', { type: 'railing' }), t('Add a railing')],
      ['stairs', 'stairs', t('Stairs'), () => add('furniture', { type: 'stairs' }), t('Add stairs')],
      ['furniture', 'furniture', t('Furniture'), () => add('furniture'), t('Add furniture')],
      ['speaker', 'speaker', t('Speakers'), () => add('furniture', { type: 'nestMini' }), t('Add a smart speaker')],
      ['computer', 'laptop', t('Computers'), () => add('furniture', { type: 'macbook' }), t('Add a computer')],
      ['console', 'gamepad', t('Video games'), () => add('furniture', { type: 'ps5' }), t('Add a game console')],
    ];
  }

  function addBar() {
    return h('div.add-bar', addable().map(([key, name, text, run, title]) => h('button', {
      title, 'data-add': key, onclick: () => { run(); },
    }, icon(name, 18, 1.9), h('span', key === 'ac' ? t('AC') : text))));
  }

  /* ---------- validation + preview ---------- */

  let valid = null;
  function validate() {
    try {
      valid = normalize(structuredClone(doc));
      const linked = [...doc.lights, ...doc.acs, ...doc.cameras, ...doc.vacuums, ...doc.tvs].filter(isLinked).length;
      status.className = 'status';
      const parts = [
        levelList().length > 1 ? tn(levelList().length, '{n} floor', '{n} floors') : null,
        tn(doc.rooms.length, '{n} room', '{n} rooms'),
        tn(doc.lights.length, '{n} light', '{n} lights'),
        tn(doc.acs.length, '{n} AC', '{n} ACs'),
        doc.cameras.length ? tn(doc.cameras.length, '{n} camera', '{n} cameras') : null,
        doc.vacuums.length ? tn(doc.vacuums.length, '{n} vacuum', '{n} vacuums') : null,
        doc.tvs.length ? tn(doc.tvs.length, '{n} TV', '{n} TVs') : null,
        tn(linked, '{n} linked to real devices', '{n} linked to real devices'),
      ].filter(Boolean);
      status.replaceChildren(h('span.ok', '●'), ` ${parts.join(' · ')}`, dirty ? h('span.dirty', ` · ${t('unsaved changes')}`) : '');
    } catch (e) {
      valid = null;
      status.className = 'status bad';
      status.textContent = `⚠ ${e.message}`;
    }
    saveBtn.disabled = !valid;
    if (isPhone) phone.refresh();
  }

  function previewStore(cfg) {
    const state = { lights: {}, acs: {}, cameras: {}, vacuums: {}, tvs: {}, festive: false };
    for (const v of cfg.tvs || []) state.tvs[v.id] = { on: previewLights, app: null, playing: null, online: true };
    for (const l of cfg.lights) {
      state.lights[l.id] = { on: previewLights, brightness: 0.85, temp: 3200, color: l.color || null, palette: l.festive?.lights, effect: l.festive?.effect };
    }
    for (const v of cfg.vacuums) state.vacuums[v.id] = { status: 'docked', battery: 100, mop: 'off', job: null, online: true };
    for (const a of cfg.acs) state.acs[a.id] = { on: previewLights, mode: 'cool', fan: 'auto', swing: 'swing', sleep: false, target: 23 };
    for (const c of cfg.cameras) state.cameras[c.id] = { on: true, record: false, led: true, online: true, pan: 0, tiltBy: 0 };
    return { state, on: () => () => {}, isDemoVacuum: () => true };
  }

  let previewTimer = 0;
  function schedulePreview(delay = 350) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(buildPreview, delay);
  }

  function buildPreview() {
    previewToggle.replaceChildren(icon(previewLights ? 'bright' : 'moon', 14), previewLights ? t('Lights on') : t('Lights off'));
    if (!valid) return;
    if (isPhone && !phone.show3D) { world?.dispose(); world = null; previewHost.replaceChildren(); return; }
    world?.dispose();
    world = null;
    const canvas = h('canvas');
    previewHost.replaceChildren(canvas);
    try {
      world = createWorld(canvas, valid, previewStore(valid), {
        level,
        onHover() {},
        onPick(target) {
          if (!target) return;
          const index = doc[KEYS[target.kind]].findIndex((x) => x.id === target.id);
          if (index >= 0) select({ kind: target.kind, index });
        },
      });
      world.setInsets(isPhone ? 20 : 6, isPhone ? 20 : 6);
      world.setRunning(true);
      const w = world;
      new ResizeObserver(() => { if (world === w) w.resize(); }).observe(canvas);
    } catch (e) {
      previewHost.replaceChildren(h('div.preview-error', String(e.message || e)));
    }
  }

  /* ---------- sidebar ---------- */

  function rowLabel(kind, item) {
    if (kind === 'room') {
      if (Array.isArray(item.rects) && item.rects.length > 1) {
        return [item.name || item.id, t('{area} m²', { area: formatNumber(roomArea(item)) })];
      }
      return [item.name || item.id, t('{width} × {depth} m', { width: formatNumber(fix(item.rect[2])), depth: formatNumber(fix(item.rect[3])) })];
    }
    if (kind === 'light') {
      const look = item.tree ? t('Christmas tree') : item.garland ? t('Garland') : item.outlet ? t('Outlet') : label(LIGHT_LABEL, item.type);
      return [item.name || item.id, `${roomName(item.room)} · ${look}`];
    }
    if (kind === 'ac' || kind === 'camera') return [item.name || item.id, `${roomName(item.room)} · ${label(WALL_LABEL, item.wall)}`];
    if (kind === 'vacuum' || kind === 'tv') return [item.name || item.id, `${roomName(item.room)} · ${isLinked(item) ? t('Linked') : t('Demo')}`];
    if (kind === 'furniture') return [label(FURNITURE_LABEL, item.type), roomName(roomAt(item.pos)?.id) || '—'];
    if (kind === 'opening' && !item.to) return [label(OPENING_LABEL, item.type || 'door'), ''];
    if (kind === 'opening') return [label(OPENING_LABEL, item.type || 'door'), t('{length} m', { length: formatNumber(fix(Math.hypot(item.to[0] - item.from[0], item.to[1] - item.from[1]))) })];
    const rules = Object.keys(item.lights || {}).length;
    return [item.name || item.id, tn(rules, '{n} rule', '{n} rules')];
  }

  const roomName = (id) => doc.rooms.find((r) => r.id === id)?.name || id || '';
  const roomAt = (p) => levelRooms().find((r) => pointInRoom(r, p));
  const isRoomSelected = (i) => (sel.kind === 'room' && sel.index === i) || (sel.kind === 'rooms' && sel.indices.includes(i));
  const contiguousNeighbors = (i) => {
    const r = doc.rooms[i];
    if (!r) return [];
    const out = [];
    for (let j = 0; j < doc.rooms.length; j += 1) {
      if (j !== i && here('room', doc.rooms[j]) && roomsAreContiguous(r, doc.rooms[j])) out.push(j);
    }
    return out;
  };
  function toggleRoomSelection(index) {
    if (!doc.rooms[index] || !here('room', doc.rooms[index])) return;
    if (sel.kind === 'rooms') {
      const next = sel.indices.includes(index)
        ? sel.indices.filter((i) => i !== index)
        : [...sel.indices, index];
      if (next.length === 0) select({ kind: 'home' });
      else if (next.length === 1) select({ kind: 'room', index: next[0] });
      else select({ kind: 'rooms', indices: next });
    } else if (sel.kind === 'room' && sel.index !== index && here('room', doc.rooms[sel.index])) {
      select({ kind: 'rooms', indices: [sel.index, index] });
    } else {
      select({ kind: 'room', index });
    }
  }

  function linkedDeviceCount() {
    const all = [
      ...(doc.lights || []),
      ...(doc.acs || []),
      ...(doc.cameras || []),
      ...(doc.vacuums || []),
      ...(doc.tvs || []),
    ];
    return all.filter(isLinked).length;
  }

  function devicesSidebarRow(active, onSelect) {
    const n = linkedDeviceCount();
    return h(`button.row.tuya-row${active ? '.active' : ''}`, { onclick: onSelect },
      icon('sliders', 15), h('span.row-name', t('Devices')),
      h(`span.pill${n ? '.on' : ''}`, n ? tn(n, '{n} linked', '{n} linked') : t('Simulated')));
  }

  function renderSidebar() {
    const nodes = [h(`button.row.home-row${sel.kind === 'home' ? '.active' : ''}`, { onclick: () => select({ kind: 'home' }) },
      icon('home', 15), h('span.row-name', t('Home settings'))),
    links.sidebarRow(sel.kind === 'connections' || sel.kind === 'service', () => select({ kind: 'connections' })),
    devicesSidebarRow(sel.kind === 'devices', () => select({ kind: 'devices' }))];
    const list = levelList();
    nodes.push(h('div.group', h('span', t('Floors')), h('span.n', list.length),
      h('button.add', { title: t('Add a floor'), 'aria-label': t('Add a floor'), onclick: () => addLevel() }, icon('plus', 14, 2.4))));
    for (const l of [...list].reverse()) {
      const active = sel.kind === 'level' && sel.id === l.id;
      nodes.push(h(`div.row.level-row${active ? '.active' : ''}${l.id === level ? '.current' : ''}`, {
        role: 'button', tabindex: 0, onclick: () => { setLevel(l.id); select({ kind: 'level', id: l.id }); },
      }, icon('layers', 14, 2), h('span.row-name', l.name), h('span.row-sub', tn(levelRooms(l.id).length, '{n} room', '{n} rooms')),
      list.length > 1 ? h('button.del', { title: t('Remove this floor'), 'aria-label': t('Remove {name}', { name: l.name }), onclick: (e) => { e.stopPropagation(); removeLevel(l.id); } }, icon('close', 13, 2.4)) : null));
    }
    for (const kind of Object.keys(KEYS)) {
      const items = doc[KEYS[kind]];
      const shown = items.filter((item) => here(kind, item)).length;
      nodes.push(h('div.group',
        h('span', `${TITLES[kind]}`), h('span.n', shown),
        h('button.add', { title: ADD_TITLES[kind], 'aria-label': ADD_TITLES[kind], onclick: () => add(kind) }, icon('plus', 14, 2.4))));
      items.forEach((item, index) => {
        if (!here(kind, item)) return;
        const [name, sub] = rowLabel(kind, item);
        const active = kind === 'room' ? isRoomSelected(index) : sel.kind === kind && sel.index === index;
        nodes.push(h(`div.row${active ? '.active' : ''}`, {
          role: 'button',
          tabindex: 0,
          onclick: (e) => {
            if (kind === 'room' && mergeFrom !== null) {
              if (index !== mergeFrom && roomsAreContiguous(doc.rooms[mergeFrom], item)) mergeRooms([mergeFrom, index], mergeFrom);
              else { mergeFrom = null; select({ kind: 'room', index }); }
              return;
            }
            if (kind === 'room' && (e.shiftKey || e.metaKey || e.ctrlKey)) {
              toggleRoomSelection(index);
              return;
            }
            select({ kind, index });
          },
        },
        h('span.row-name', name),
        isLinked(item) ? h('span.linked', { title: t('Linked to a real device') }, icon('link', 12, 2.2)) : null,
        h('span.row-sub', sub),
        h('button.del', { title: t('Remove'), 'aria-label': t('Remove {name}', { name }), onclick: (e) => { e.stopPropagation(); remove(kind, index); } }, icon('close', 13, 2.4))));
      });
    }
    const top = sidebar.scrollTop;
    sidebar.replaceChildren(...nodes);
    sidebar.scrollTop = top;
  }

  function uniqueId(base) {
    const ids = new Set([...doc.rooms, ...doc.lights, ...doc.acs, ...doc.cameras, ...doc.vacuums, ...doc.tvs, ...doc.scenes, ...(doc.openings || []), ...(doc.furniture || [])].map((x) => x.id));
    if (!ids.has(base)) return base;
    for (let i = 2; ; i++) if (!ids.has(`${base}${i}`)) return `${base}${i}`;
  }

  function add(kind, { type, outlet = false, festive = null, from = null } = {}) {
    // On an empty floor the first room is as big as the floor below, ready to be divided.
    if (kind === 'room' && !levelRooms().length && below()) { fillLevel(); return; }
    snapshot();
    const rooms = levelRooms();
    const picked = sel.index != null ? doc[KEYS[sel.kind]]?.[sel.index] : null;
    const room = (sel.kind === 'room' && picked) || (picked?.room && rooms.find((r) => r.id === picked.room)) || rooms[0];
    const center = room ? [fix(room.rect[0] + room.rect[2] / 2), fix(room.rect[1] + room.rect[3] / 2)] : [1, 1];
    const list = doc[KEYS[kind]];
    if (kind === 'room') {
      const maxX = Math.max(0, ...rooms.map((r) => r.rect[0] + r.rect[2]));
      const minZ = Math.min(...rooms.map((r) => r.rect[1]), 0);
      list.push(stamp({ id: uniqueId('room'), name: t('New room'), rect: [fix(maxX), fix(rooms.length ? minZ : 0), 3, 3], floor: 'oak' }));
    } else if (kind === 'light') {
      if (!room) return toast(t('Add a room first'), true);
      if (festive === 'tree') {
        // In a corner of the room, away from the middle where people walk. Older apps show it as a floor lamp.
        const [x, z, w, d] = room.rect;
        list.push({ id: uniqueId(`${room.id}.tree`), name: t('Christmas tree'), room: room.id, type: 'floor',
          pos: [fix(x + w - 0.75), fix(z + d - 0.75)], capabilities: [],
          tree: { style: 'classic', height: 1.8, color: 'green', ornaments: 'classic', topper: 'star', lights: 'multi', effect: 'twinkle' } });
      } else if (festive === 'garland') {
        // Along the room's north wall, under the ceiling. Older apps show it as a light strip.
        const [x, z, w] = room.rect;
        list.push({ id: uniqueId(`${room.id}.garland`), name: t('Garland'), room: room.id, type: 'strip',
          pos: [fix(x + w / 2), fix(z + 0.15)], length: fix(Math.min(3, Math.max(0.8, w - 0.6))), capabilities: [],
          garland: { style: 'swag', lights: 'warm', effect: 'steady' } });
      } else if (outlet) {
        // On the room's north wall, away from the outlets already there.
        const [x, z, w] = room.rect;
        const taken = doc.lights.filter((l) => l.outlet && l.room === room.id).length;
        const along = fix(x + Math.min(w - 0.3, 0.6 + taken * 0.5));
        list.push({ id: uniqueId(`${room.id}.outlet`), name: t('New outlet'), room: room.id, type: 'table', outlet: true, pos: [along, fix(z + 0.15)], capabilities: [] });
      } else {
        list.push({ id: uniqueId(`${room.id}.light`), name: t('New light'), room: room.id, type: 'ceiling', pos: freeSpot(room, center), capabilities: [] });
      }
    } else if (kind === 'ac') {
      if (!room) return toast(t('Add a room first'), true);
      list.push({ id: uniqueId(`${room.id}.ac`), name: t('{room} AC', { room: room.name }), room: room.id, wall: 'north', pos: [center[0], room.rect[1]], y: 2.2 });
    } else if (kind === 'camera') {
      if (!room) return toast(t('Add a room first'), true);
      // In a corner of the north wall, looking across the room: a demo camera until it is linked.
      const [x, z, w] = room.rect;
      const right = doc.cameras.some((c) => c.room === room.id && c.pos[0] > x + w / 2);
      list.push({ id: uniqueId(`${room.id}.camera`), name: t('{room} camera', { room: room.name || room.id }), room: room.id, wall: 'north',
        pos: [fix(right ? x + 0.35 : x + w - 0.35), z], aim: right ? 38 : -38, tilt: 30 });
    } else if (kind === 'vacuum') {
      if (!room) return toast(t('Add a room first'), true);
      // Its dock against the room's north wall, near a corner: a demo vacuum until it is linked.
      const [x, z, w] = room.rect;
      list.push({ id: uniqueId(`${room.id}.vacuum`), name: t('Robot vacuum'), room: room.id, pos: [fix(x + Math.min(w / 2, 0.8)), fix(z + 0.15)] });
    } else if (kind === 'tv') {
      const home = (from && roomAt(from.pos)) || room;
      if (!home) return toast(t('Add a room first'), true);
      // A furniture TV made smart keeps its place; a new one stands against the room's west wall.
      const [x, z, , d] = home.rect;
      list.push({ id: uniqueId(`${home.id}.tv`), name: t('TV'), room: home.id,
        pos: from ? [...from.pos] : [fix(x + 0.32), fix(z + d / 2)], rot: from ? from.rot || 0 : 90,
        width: from ? fix((from.width || 1.7) * 0.84) : 1.22 });
    } else if (kind === 'furniture') {
      list.push(stamp(type === 'stairs' ? { type, pos: center, rot: 0, width: 1, depth: 2.8 } : { type: type || 'sofa', pos: center, rot: 0 }));
    } else if (kind === 'opening') {
      if (!room) return toast(t('Add a room first'), true);
      // A door on the near (south) wall; a window on the far (north) one, where the 3D model shows it.
      const half = type === 'window' ? 0.6 : type === 'railing' ? 0.9 : 0.45;
      const z = type === 'window' ? room.rect[1] : room.rect[1] + room.rect[3];
      list.push(stamp({
        id: uniqueId(`${room.id}.${type === 'window' ? 'window' : type === 'railing' ? 'railing' : 'door'}`),
        name: label(OPENING_LABEL, type || 'door'), room: room.id,
        type: type || 'door', from: [fix(center[0] - half), fix(z)], to: [fix(center[0] + half), fix(z)],
        ...(type === 'railing' ? { height: 1.05 } : {}),
      }));
    } else if (kind === 'scene') {
      list.push({ id: uniqueId('scene'), name: t('New scene'), icon: 'sparkles', lights: { '*': { on: false } } });
    }
    sel = { kind, index: list.length - 1 };
    if (view && !inView(list[list.length - 1])) view = null;
    touch();
    if (isPhone) phone.selected(sel);
  }

  // Whether an item's middle is in the part of the plan on show.
  function inView(item) {
    const p = item.pos || item.from || (item.rect && [item.rect[0] + item.rect[2] / 2, item.rect[1] + item.rect[3] / 2]);
    if (!p || !view) return true;
    return p[0] > view.x && p[0] < view.x + view.w && p[1] > view.y && p[1] < view.y + view.h;
  }

  // A copy of what is selected, beside it. A copied lamp or AC is not linked to the same device.
  function duplicate() {
    const kind = sel.kind;
    const item = sel.index != null ? doc[KEYS[kind]]?.[sel.index] : null;
    if (!item) return;
    snapshot();
    const copy = structuredClone(item);
    if (kind === 'room') {
      const shift = item.rect[2];
      copy.id = uniqueId(item.id);
      copy.name = `${item.name || item.id} 2`;
      copy.rect[0] = fix(item.rect[0] + shift);
      if (Array.isArray(copy.rects)) {
        for (const r of copy.rects) r[0] = fix(r[0] + shift);
      }
      if (Array.isArray(copy.poly)) copy.poly = copy.poly.map(([px, pz]) => [fix(px + shift), pz]);
    } else if (kind === 'light' || kind === 'ac' || kind === 'camera' || kind === 'vacuum' || kind === 'tv') {
      copy.id = uniqueId(item.id);
      for (const key of ['tuya', 'link', 'sensor', 'stream']) delete copy[key];
      if (kind === 'ac' || kind === 'camera') {
        const along = item.wall === 'north' || item.wall === 'south' ? 0 : 1;
        copy.pos[along] = fix(copy.pos[along] + 1.1);
      } else copy.pos = [fix(item.pos[0] + 0.5), fix(item.pos[1])];
    } else if (kind === 'furniture') {
      copy.pos = [fix(item.pos[0] + 0.4), fix(item.pos[1] + 0.4)];
    } else if (kind === 'opening') {
      if (copy.id) copy.id = uniqueId(item.id);
      for (const key of ['link', 'link2', 'blindLink', 'blindLink2']) delete copy[key];
      const alongX = item.from[1] === item.to[1];
      const len = Math.abs(alongX ? item.to[0] - item.from[0] : item.to[1] - item.from[1]) + 0.3;
      const k = alongX ? 0 : 1;
      copy.from[k] = fix(copy.from[k] + len);
      copy.to[k] = fix(copy.to[k] + len);
    } else if (kind === 'scene') {
      copy.id = uniqueId(item.id);
      copy.name = t('{name} copy', { name: item.name || item.id });
    }
    doc[KEYS[kind]].push(copy);
    sel = { kind, index: doc[KEYS[kind]].length - 1 };
    touch();
    toast(t('Duplicated'));
  }

  // Turns furniture or a lamp a quarter (or, with `step`, a little).
  function rotate(step = 90) {
    const item = sel.index != null ? doc[KEYS[sel.kind]]?.[sel.index] : null;
    if (!item || !['furniture', 'light', 'tv'].includes(sel.kind)) return;
    snapshot(`rotate${sel.kind}${sel.index}`);
    item.rot = (((item.rot || 0) + step) % 360 + 540) % 360 - 180;
    touch();
  }

  function unmergeRoom(index) {
    const room = doc.rooms[index];
    if (!room || !Array.isArray(room.rects) || room.rects.length <= 1) return;
    snapshot();
    const parts = room.rects.map((r) => [...r]);
    delete room.rects;
    room.rect = parts[0];
    const created = [room];
    for (let p = 1; p < parts.length; p += 1) {
      const next = structuredClone(room);
      next.id = uniqueId(`${room.id}-${p + 1}`);
      next.name = `${room.name || room.id} ${p + 1}`;
      next.rect = parts[p];
      doc.rooms.push(next);
      created.push(next);
    }
    const devs = [...doc.lights, ...doc.acs, ...doc.cameras, ...doc.vacuums, ...doc.tvs];
    for (const dev of devs) {
      if (dev.room !== room.id) continue;
      let target = created.find((r) => pointInRoom(r, dev.pos, 1e-4));
      if (!target) {
        let bestD = Infinity;
        for (const r of created) {
          const cx = r.rect[0] + r.rect[2] / 2;
          const cz = r.rect[1] + r.rect[3] / 2;
          const dist = Math.hypot(dev.pos[0] - cx, dev.pos[1] - cz);
          if (dist < bestD) { bestD = dist; target = r; }
        }
      }
      if (target) dev.room = target.id;
    }
    mergeFrom = null;
    sel = { kind: 'room', index };
    touch();
    toast(t('Split into {n} rooms', { n: created.length }));
  }

  function mergeRooms(indices, primaryIdx = indices[0]) {
    const unique = [...new Set(indices)].filter((i) => Number.isInteger(i) && doc.rooms[i]);
    if (unique.length < 2) return;
    const primary = doc.rooms[primaryIdx] || doc.rooms[unique[0]];
    const targets = unique.map((i) => doc.rooms[i]);
    const targetLevel = primary.level ?? firstLevel();
    if (targets.some((r) => (r.level ?? firstLevel()) !== targetLevel)) {
      toast(t('Selected rooms must touch to be merged'), true);
      return;
    }
    if (targets.some((r) => isPolyRoom(r))) {
      toast(t('Irregular rooms cannot be merged yet'), true);
      return;
    }
    if (!areRoomsConnected(targets)) {
      toast(t('Selected rooms must touch to be merged'), true);
      return;
    }
    snapshot();
    const merged = mergeRoomRects(targets);
    primary.rect = rectBounds(merged);
    if (merged.length > 1) primary.rects = merged;
    else delete primary.rects;

    const absorbedIds = new Set(targets.filter((r) => r !== primary).map((r) => r.id));
    for (const dev of [...doc.lights, ...doc.acs, ...doc.cameras, ...doc.vacuums, ...doc.tvs]) {
      if (absorbedIds.has(dev.room)) dev.room = primary.id;
    }
    doc.openings = doc.openings.filter((o) => {
      if ((o.level ?? firstLevel()) !== targetLevel) return true;
      return !openingOnInternalSeam(o, primary);
    });
    const dropIndices = unique.filter((i) => doc.rooms[i] !== primary).sort((a, b) => b - a);
    for (const idx of dropIndices) doc.rooms.splice(idx, 1);

    const newIndex = doc.rooms.indexOf(primary);
    mergeFrom = null;
    sel = { kind: 'room', index: newIndex, ...(merged.length > 1 ? { part: 0 } : {}) };
    touch();
    toast(t('Merged {n} rooms', { n: unique.length }));
  }

  function renderMergeBar() {
    if (mergeFrom !== null && doc.rooms[mergeFrom]) {
      const r = doc.rooms[mergeFrom];
      mergeBar.hidden = false;
      mergeBar.replaceChildren(
        icon('merge', 15, 2.1),
        h('span', t('Select a contiguous room to merge with {name}', { name: r.name || r.id })),
        h('button.btn', { onclick: () => { mergeFrom = null; renderPlan(); renderMergeBar(); } }, t('Cancel')),
      );
      return;
    }
    if (sel.kind === 'rooms' && sel.indices.length >= 2) {
      const targets = sel.indices.map((i) => doc.rooms[i]).filter(Boolean);
      const connected = areRoomsConnected(targets);
      mergeBar.hidden = false;
      mergeBar.replaceChildren(
        icon('merge', 15, 2.1),
        h('span', connected ? t('{n} rooms selected', { n: targets.length }) : t('Selected rooms must touch to be merged')),
        h('button.btn.primary', { disabled: !connected, onclick: () => mergeRooms(sel.indices, sel.indices[0]) }, t('Merge {n} rooms', { n: targets.length })),
        h('button.btn', { onclick: () => select({ kind: 'room', index: sel.indices[0] }) }, t('Cancel')),
      );
      return;
    }
    mergeBar.hidden = true;
    mergeBar.replaceChildren();
  }

  // Splits a room across its longer side (or separates a merged room into its parts).
  function splitRoom(index) {
    const room = doc.rooms[index];
    if (!room) return;
    if (isPolyRoom(room)) { toast(t('Irregular rooms cannot be split yet'), true); return; }
    if (Array.isArray(room.rects) && room.rects.length > 1) { unmergeRoom(index); return; }
    const [x, z, w, d] = room.rect;
    if (Math.max(w, d) < MIN_ROOM * 2) { toast(t('Too small to split'), true); return; }
    snapshot();
    const across = w >= d;
    const cut = round((across ? w : d) / 2, 0.05);
    const next = structuredClone(room);
    next.id = uniqueId(room.id);
    next.name = `${room.name || room.id} 2`;
    if (across) {
      room.rect = [x, z, fix(cut), d];
      next.rect = [fix(x + cut), z, fix(w - cut), d];
    } else {
      room.rect = [x, z, w, fix(cut)];
      next.rect = [x, fix(z + cut), w, fix(d - cut)];
    }
    doc.rooms.push(next);
    const inNext = ([px, pz]) => px >= next.rect[0] && px <= next.rect[0] + next.rect[2] && pz >= next.rect[1] && pz <= next.rect[1] + next.rect[3];
    for (const dev of [...doc.lights, ...doc.acs, ...doc.cameras, ...doc.vacuums, ...doc.tvs]) if (dev.room === room.id && inNext(dev.pos)) dev.room = next.id;
    const mid = across ? [fix(x + cut), fix(z + d / 2)] : [fix(x + w / 2), fix(z + cut)];
    const door = across ? { from: [mid[0], fix(mid[1] - 0.45)], to: [mid[0], fix(mid[1] + 0.45)] } : { from: [fix(mid[0] - 0.45), mid[1]], to: [fix(mid[0] + 0.45), mid[1]] };
    doc.openings.push(stamp({ type: 'door', ...door, ...(room.level ? { level: room.level } : {}) }));
    sel = { kind: 'room', index: doc.rooms.length - 1 };
    touch();
    toast(t('Split in two, with a door between'));
  }

  // Moves a room, and what stands in it, to another floor.
  function moveRoomToLevel(index, id) {
    const room = doc.rooms[index];
    if (!room || id === (room.level ?? firstLevel())) return;
    pinLevels();
    const inside = (p) => pointInRoom(room, p, 1e-6);
    for (const f of doc.furniture) if (f.level === room.level && Array.isArray(f.pos) && inside(f.pos)) f.level = id;
    for (const o of doc.openings) if (o.level === room.level && inside(o.from) && inside(o.to)) o.level = id;
    room.level = id;
    level = id;
    view = null;
    world?.setLevel(id);
  }

  // The middle of the room, or the nearest place around it no other lamp stands on.
  function freeSpot(room, center) {
    const taken = (p) => doc.lights.some((l) => here('light', l) && Math.hypot(l.pos[0] - p[0], l.pos[1] - p[1]) < 0.45);
    for (let ring = 0; ring < 4; ring++) {
      for (let k = 0; k < Math.max(1, ring * 6); k++) {
        const a = (k / Math.max(1, ring * 6)) * Math.PI * 2;
        const p = [fix(round(center[0] + Math.cos(a) * ring * 0.6)), fix(round(center[1] + Math.sin(a) * ring * 0.6))];
        if (pointInRoom(room, p, -0.2) && !taken(p)) return p;
      }
    }
    return center;
  }

  function remove(kind, index) {
    snapshot();
    const [gone] = doc[KEYS[kind]].splice(index, 1);
    if (kind === 'room') dropRooms(new Set([gone.id]));
    else if (kind === 'light' || kind === 'ac') forgetDevices();
    sel = { kind: 'home' };
    touch();
  }

  // Devices cannot outlive their room.
  function dropRooms(ids) {
    doc.rooms = doc.rooms.filter((r) => !ids.has(r.id));
    doc.lights = doc.lights.filter((l) => !ids.has(l.room));
    doc.acs = doc.acs.filter((a) => !ids.has(a.room));
    doc.cameras = doc.cameras.filter((c) => !ids.has(c.room));
    doc.vacuums = doc.vacuums.filter((v) => !ids.has(v.room));
    doc.tvs = doc.tvs.filter((v) => !ids.has(v.room));
    forgetDevices();
  }

  // Scenes let go of devices that are gone.
  function forgetDevices() {
    const ids = new Set([...doc.lights, ...doc.acs].map((d) => d.id));
    for (const sc of doc.scenes) {
      for (const map of [sc.lights, sc.acs]) for (const id of Object.keys(map || {})) if (id !== '*' && !ids.has(id)) delete map[id];
    }
  }

  /* ---------- plan (SVG) ---------- */

  const isSel = (kind, index) => sel.kind === kind && sel.index === index;
  const svText = (attrs, value) => sv('text', attrs, document.createTextNode(value));

  // A flight of stairs on the plan: its treads, and an arrow up from where you step on.
  function stairsMarks(w, d, cls) {
    const steps = Math.max(3, Math.round(d / 0.28));
    const marks = [];
    for (let i = 1; i < steps; i++) {
      const y = -d / 2 + (d * i) / steps;
      marks.push(sv('line', { x1: -w / 2, x2: w / 2, y1: y, y2: y, class: `${cls}-step` }));
    }
    marks.push(sv('path', { d: `M0 ${d / 2 - 0.25}V${-d / 2 + 0.3}M-0.16 ${-d / 2 + 0.5}L0 ${-d / 2 + 0.3}L0.16 ${-d / 2 + 0.5}`, class: `${cls}-arrow` }));
    return marks;
  }

  function renderPlan() {
    applyView();
    renderLevels();
    renderMergeBar();
    // Fingers are bigger than a mouse pointer: on a phone small things get a wider target.
    const big = isPhone;
    const kids = [
      sv('defs', {}, sv('pattern', { id: 'grid', width: 1, height: 1, patternUnits: 'userSpaceOnUse' },
        sv('path', { d: 'M1 0H0V1', fill: 'none', stroke: 'rgba(255,255,255,0.07)', 'stroke-width': 0.015 }),
        sv('path', { d: 'M0.5 0V1M0 0.5H1', fill: 'none', stroke: 'rgba(255,255,255,0.03)', 'stroke-width': 0.01 }))),
      sv('rect', { x: -500, y: -500, width: 1000, height: 1000, fill: 'url(#grid)', 'data-kind': 'none' }),
    ];

    // The floor below, faintly, to line the walls (and the stairs coming up) up with.
    const under = below();
    const ghostStairs = sv('g', { class: 'p-ghost' });
    if (under) {
      const ghost = sv('g', { class: 'p-ghost' });
      for (const r of levelRooms(under.id)) {
        const [lx, lz] = roomLabelPoint(r);
        if (isPolyRoom(r) || (Array.isArray(r.rects) && r.rects.length > 1)) {
          ghost.append(sv('path', { d: roomOutlinePath(r), 'fill-rule': 'evenodd' }), svText({ x: lx, y: lz, class: 'p-ghost-label' }, r.name || r.id));
        } else {
          const [x, z, w, d] = r.rect;
          ghost.append(sv('rect', { x, y: z, width: w, height: d }), svText({ x: x + w / 2, y: z + d / 2, class: 'p-ghost-label' }, r.name || r.id));
        }
      }
      kids.push(ghost);
      // The stairs coming up from below show over this floor's rooms: that is where the landing goes.
      for (const f of doc.furniture) {
        if (f.type !== 'stairs' || (f.level ?? firstLevel()) !== under.id || !Array.isArray(f.pos)) continue;
        const [w, d] = footprint(f);
        ghostStairs.append(sv('g', { transform: `translate(${f.pos[0]} ${f.pos[1]}) rotate(${-(f.rot || 0)})` },
          sv('rect', { x: -w / 2, y: -d / 2, width: w, height: d, class: 'p-ghost-stairs' }), ...stairsMarks(w, d, 'p-ghost')));
      }
    }

    doc.rooms.forEach((r, i) => {
      if (!here('room', r)) return;
      const isComposite = isPolyRoom(r) || (Array.isArray(r.rects) && r.rects.length > 1);
      const mergeTarget = mergeFrom !== null && i !== mergeFrom && doc.rooms[mergeFrom] && roomsAreContiguous(doc.rooms[mergeFrom], r);
      const cls = `p-room${isRoomSelected(i) ? ' sel' : ''}${mergeTarget ? ' merge-target' : ''}`;
      const fill = /^#[0-9a-f]{6}$/i.test(r.floorColor || '') ? r.floorColor : (FLOOR_FILL[r.floor] || FLOOR_FILL.oak);
      const [lx, lz] = roomLabelPoint(r);
      const dimText = isComposite ? t('{area} m²', { area: formatNumber(roomArea(r)) }) : `${fix(r.rect[2])} × ${fix(r.rect[3])}`;
      const shape = isComposite
        ? sv('path', { d: roomOutlinePath(r), fill, 'fill-rule': 'evenodd' })
        : sv('rect', { x: r.rect[0], y: r.rect[1], width: r.rect[2], height: r.rect[3], fill });
      const g = sv('g', { class: cls, 'data-kind': 'room', 'data-index': i },
        shape,
        svText({ x: lx, y: lz - 0.02, class: 'p-label' }, r.name || r.id),
        svText({ x: lx, y: lz + 0.3, class: 'p-dim' }, dimText));
      if (isComposite && !isPolyRoom(r) && sel.kind === 'room' && sel.index === i) {
        const activePart = clamp(sel.part ?? 0, 0, r.rects.length - 1);
        r.rects.forEach(([px, pz, pw, pd], pi) => {
          g.append(sv('rect', {
            x: px, y: pz, width: pw, height: pd,
            class: `p-room-part${pi === activePart ? ' active' : ''}`,
            'data-kind': 'room-part', 'data-index': i, 'data-part': pi,
          }));
        });
      }
      kids.push(g);
    });

    kids.push(ghostStairs);

    doc.furniture.forEach((f, i) => {
      if (!Array.isArray(f.pos) || !here('furniture', f)) return;
      const [w, d] = footprint(f);
      const stairs = f.type === 'stairs';
      // The round terrace pieces draw as they are: an egg chair is an oval
      // shell round its cushion, pouf and side table are circles.
      const round = {
        rattanEggChair: [
          sv('ellipse', { cx: 0, cy: 0, rx: w / 2, ry: d / 2 }),
          sv('ellipse', { cx: 0, cy: d * 0.08, rx: w * 0.34, ry: d * 0.34, class: 'inner' }),
        ],
        rattanPouf: [
          sv('circle', { cx: 0, cy: 0, r: w / 2 }),
          sv('circle', { cx: 0, cy: 0, r: w * 0.38, class: 'inner' }),
        ],
        rattanSideTable: [
          sv('circle', { cx: 0, cy: 0, r: w / 2 }),
          sv('circle', { cx: 0, cy: 0, r: w * 0.22, class: 'inner' }),
        ],
      }[f.type];
      kids.push(sv('g', {
        class: `p-furn${stairs ? ' stairs' : ''}${isSel('furniture', i) ? ' sel' : ''}`, 'data-kind': 'furniture', 'data-index': i,
        transform: `translate(${f.pos[0]} ${f.pos[1]}) rotate(${-(f.rot || 0)})`,
      },
        ...(round || [sv('rect', { x: -w / 2, y: -d / 2, width: w, height: d, rx: stairs ? 0.02 : 0.06 })]),
        ...(stairs ? stairsMarks(w, d, 'p-stairs')
          // a tick marks the front of the piece
          : [sv('path', { d: `M${-w / 4} ${d / 2}H${w / 4}`, class: 'front' })])));
    });

    doc.openings.forEach((o, i) => {
      if (!here('opening', o)) return;
      if (big) kids.push(sv('line', { class: 'p-hit', 'data-kind': 'opening', 'data-index': i, x1: o.from[0], y1: o.from[1], x2: o.to[0], y2: o.to[1] }));
      kids.push(sv('line', {
        class: `p-open ${o.type || 'door'}${isSel('opening', i) ? ' sel' : ''}`, 'data-kind': 'opening', 'data-index': i,
        x1: o.from[0], y1: o.from[1], x2: o.to[0], y2: o.to[1],
      }));
    });

    doc.acs.forEach((a, i) => {
      if (!here('ac', a)) return;
      const rot = { north: 0, east: 90, south: 180, west: 270 }[a.wall] || 0;
      kids.push(sv('g', {
        class: `p-ac${isSel('ac', i) ? ' sel' : ''}`, 'data-kind': 'ac', 'data-index': i,
        transform: `translate(${a.pos[0]} ${a.pos[1]}) rotate(${rot})`,
      }, big ? sv('rect', { x: -0.62, y: -0.12, width: 1.24, height: 0.74, class: 'hit' }) : null,
        sv('rect', { x: -0.47, y: 0.08, width: 0.94, height: 0.24, rx: 0.07 }),
        sv('path', { d: 'M-0.3 0.42v0.22M0 0.42v0.3M0.3 0.42v0.22', class: 'flow' })));
    });

    // A camera: a small body on its wall and a wedge for where it looks.
    doc.cameras.forEach((c, i) => {
      if (!here('camera', c)) return;
      const rot = ({ north: 0, east: 90, south: 180, west: 270 }[c.wall] || 0) - (c.aim || 0);
      const half = ((c.fov ?? 78) / 2) * (Math.PI / 180);
      const reach = 1.25;
      const wx = Math.sin(half) * reach;
      const wz = Math.cos(half) * reach;
      kids.push(sv('g', {
        class: `p-cam${isSel('camera', i) ? ' sel' : ''}${isLinked(c) ? ' linked' : ''}`, 'data-kind': 'camera', 'data-index': i,
        transform: `translate(${c.pos[0]} ${c.pos[1]}) rotate(${rot})`,
      }, big ? sv('circle', { r: 0.55, cy: 0.2, class: 'hit' }) : null,
        sv('path', { d: `M0 0.12L${-wx} ${0.12 + wz}A${reach} ${reach} 0 0 0 ${wx} ${0.12 + wz}Z`, class: 'wedge' }),
        sv('rect', { x: -0.13, y: 0.02, width: 0.26, height: 0.2, rx: 0.06 }),
        sv('circle', { cx: 0, cy: 0.22, r: 0.05, class: 'lens' })));
    });

    // A TV from above: its cabinet (or a thin panel on the wall) and the screen's front edge.
    doc.tvs.forEach((v, i) => {
      if (!here('tv', v)) return;
      const w = v.wall ? (v.width || 1.22) : (v.width || 1.22) / 0.84;
      const d = v.wall ? 0.12 : 0.4;
      kids.push(sv('g', {
        class: `p-tv${v.wall ? ' wall' : ''}${isSel('tv', i) ? ' sel' : ''}${isLinked(v) ? ' linked' : ''}`, 'data-kind': 'tv', 'data-index': i,
        transform: `translate(${v.pos[0]} ${v.pos[1]}) rotate(${-(v.rot || 0)})`,
      }, big ? sv('rect', { x: -w / 2 - 0.15, y: -0.45, width: w + 0.3, height: 0.9, class: 'hit' }) : null,
        sv('rect', { x: -w / 2, y: -d / 2, width: w, height: d, rx: 0.05, class: 'body' }),
        sv('path', { d: `M${-(v.width || 1.22) / 2} ${d / 2 - 0.03}H${(v.width || 1.22) / 2}`, class: 'screen' })));
    });

    // A robot vacuum: its dock (a square) with the robot in front of it.
    doc.vacuums.forEach((v, i) => {
      if (!here('vacuum', v)) return;
      kids.push(sv('g', {
        class: `p-vac${isSel('vacuum', i) ? ' sel' : ''}${isLinked(v) ? ' linked' : ''}`, 'data-kind': 'vacuum', 'data-index': i,
        transform: `translate(${v.pos[0]} ${v.pos[1]})`,
      }, big ? sv('circle', { r: 0.55, class: 'hit' }) : null,
        sv('circle', { r: 0.24, class: 'body' }), sv('circle', { cy: -0.07, r: 0.07, class: 'turret' })));
    });

    doc.lights.forEach((l, i) => {
      if (!here('light', l)) return;
      const g = sv('g', {
        class: `p-light ${l.tree ? 'tree' : l.garland ? 'garland' : l.outlet ? 'outlet' : l.type}${isSel('light', i) ? ' sel' : ''}${isLinked(l) ? ' linked' : ''}`, 'data-kind': 'light', 'data-index': i,
        transform: `translate(${l.pos[0]} ${l.pos[1]}) rotate(${-(l.rot || 0)})`,
      });
      if (big) g.append(sv('circle', { r: 0.58, class: 'hit' }));
      if (l.tree) {
        // A tree from above: its round crown, a star of branches and its height's worth of shadow.
        const r = Math.max(0.2, (l.tree.width ?? (l.tree.height ?? 1.8) * 0.6) / 2);
        const spokes = Array.from({ length: 8 }, (_, k) => { const a = (k * Math.PI) / 4; return `M0 0L${(Math.cos(a) * r * 0.85).toFixed(3)} ${(Math.sin(a) * r * 0.85).toFixed(3)}`; }).join('');
        g.append(sv('circle', { r, class: 'crown' }), sv('path', { d: spokes, class: 'branches' }), sv('circle', { r: 0.07, class: 'star' }));
      } else if (l.garland) {
        // Along the wall it hangs on: dots on a line, turned to run along that wall.
        const room = doc.rooms.find((r) => r.id === l.room);
        let along = true;
        if (room) {
          const edges = roomEdges(room);
          let bestD = Infinity;
          for (const e of edges) {
            const t = clamp(e.axis === 'x' ? l.pos[0] : l.pos[1], e.a, e.b);
            const dist = Math.hypot((e.axis === 'x' ? l.pos[0] - t : l.pos[0] - e.c), (e.axis === 'x' ? l.pos[1] - e.c : l.pos[1] - t));
            if (dist < bestD) { bestD = dist; along = e.axis === 'x'; }
          }
        }
        const len = l.length || 2.4;
        const dots = [];
        for (let k = 0; k <= Math.round(len / 0.25); k++) dots.push(sv('circle', { cx: -len / 2 + k * 0.25, cy: 0, r: 0.05, class: 'bulb' }));
        const line = sv('g', { transform: along ? '' : 'rotate(90)' }, sv('rect', { x: -len / 2, y: -0.06, width: len, height: 0.12, rx: 0.06, class: 'wire' }), ...dots);
        g.setAttribute('transform', `translate(${l.pos[0]} ${l.pos[1]})`);
        g.append(line);
      } else if (l.outlet) {
        g.append(sv('circle', { r: 0.34, class: 'halo' }), sv('rect', { x: -0.17, y: -0.17, width: 0.34, height: 0.34, rx: 0.07 }),
          sv('circle', { cx: -0.065, cy: 0, r: 0.035, class: 'pin' }), sv('circle', { cx: 0.065, cy: 0, r: 0.035, class: 'pin' }));
      } else if (l.type === 'spots') {
        // The 3D fixture is a 0.95 m bar with three heads; draw the same bar
        // on the plan so its rotation (already applied above) is visible.
        g.append(sv('rect', { x: -0.475, y: -0.06, width: 0.95, height: 0.12, rx: 0.06, class: 'bar' }),
          ...[-0.32, 0, 0.32].map((x) => sv('circle', { cx: x, cy: 0, r: 0.09, class: 'head' })));
      } else if (l.type === 'strip') {
        const len = l.length || 1;
        g.append(sv('rect', { x: -len / 2, y: -0.07, width: len, height: 0.14, rx: 0.07 }));
      } else {
        g.append(sv('circle', { r: 0.34, class: 'halo' }), sv('circle', { r: l.type === 'table' ? 0.13 : 0.19 }));
      }
      kids.push(g);
    });

    // Handles of what is selected, sized in screen pixels so they stay easy to grab at any zoom.
    const r = pixels(big ? 9 : 5.5);
    const reach = pixels(big ? 22 : 9);
    const room = sel.kind === 'room' && doc.rooms[sel.index];
    if (room && here('room', room) && isPolyRoom(room)) {
      // A point on every corner (drag to reshape) and a + in the middle of
      // every side (tap or drag to add a point there).
      room.poly.forEach(([cx, cz], vi) => {
        const attrs = { 'data-kind': 'vertex', 'data-index': sel.index, 'data-vertex': vi };
        const chosen = sel.vertex === vi;
        kids.push(sv('circle', { cx, cy: cz, r: reach, class: 'hit grab vertex', ...attrs }),
          sv('circle', { cx, cy: cz, r: chosen ? r * 1.25 : r, class: `p-handle vertex${chosen ? ' sel' : ''}`, ...attrs }));
      });
      room.poly.forEach(([ax, az], edge) => {
        const [bx, bz] = room.poly[(edge + 1) % room.poly.length];
        if (Math.hypot(bx - ax, bz - az) < 0.12) return; // no room for a new point
        const cx = (ax + bx) / 2; const cz = (az + bz) / 2;
        const attrs = { 'data-kind': 'vedge', 'data-index': sel.index, 'data-edge': edge };
        const arm = r * 0.55;
        kids.push(sv('circle', { cx, cy: cz, r: reach * 0.85, class: 'hit grab vedge', ...attrs }),
          sv('circle', { cx, cy: cz, r: r * 0.8, class: 'p-handle add', ...attrs }),
          sv('path', { d: `M${cx - arm} ${cz}H${cx + arm}M${cx} ${cz - arm}V${cz + arm}`, class: 'p-add-mark' }));
      });
    }
    if (room && here('room', room) && !isPolyRoom(room)) {
      const isComposite = Array.isArray(room.rects) && room.rects.length > 1;
      const activePart = isComposite ? clamp(sel.part ?? 0, 0, room.rects.length - 1) : null;
      const [x, z, w, d] = isComposite ? room.rects[activePart] : room.rect;
      for (const [name, [fx, fz]] of Object.entries(HANDLES)) {
        const cx = x + w * fx;
        const cz = z + d * fz;
        const attrs = {
          'data-kind': 'resize',
          'data-index': sel.index,
          'data-handle': name,
          ...(activePart !== null ? { 'data-part': activePart } : {}),
        };
        kids.push(sv('circle', { cx, cy: cz, r: reach, class: `hit grab ${name}`, ...attrs }),
          sv('circle', { cx, cy: cz, r: name.length === 2 ? r : r * 0.8, class: `p-handle ${name}`, ...attrs }));
      }
    }
    const open = sel.kind === 'opening' && doc.openings[sel.index];
    if (open && here('opening', open)) {
      const alongX = open.from[1] === open.to[1];
      for (const end of ['from', 'to']) {
        const [cx, cz] = open[end];
        const attrs = { 'data-kind': 'oend', 'data-index': sel.index, 'data-handle': end };
        kids.push(sv('circle', { cx, cy: cz, r: reach, class: `hit grab ${alongX ? 'e' : 's'}`, ...attrs }),
          sv('circle', { cx, cy: cz, r: r * 0.85, class: `p-handle ${alongX ? 'e' : 's'}`, ...attrs }));
      }
    }

    // Lines something being dragged has snapped to.
    for (const g of drag?.guides || []) {
      kids.push(g.axis === 'x'
        ? sv('line', { x1: g.c, x2: g.c, y1: -500, y2: 500, class: 'p-guide' })
        : sv('line', { x1: -500, x2: 500, y1: g.c, y2: g.c, class: 'p-guide' }));
    }
    plan.replaceChildren(...kids);
  }

  function planPoint(ev) {
    const pt = plan.createSVGPoint();
    pt.x = ev.clientX;
    pt.y = ev.clientY;
    const p = pt.matrixTransform(plan.getScreenCTM().inverse());
    return [p.x, p.y];
  }

  // Puts an AC (or a camera) on the nearest wall of the room under (or nearest to) the pointer,
  // `margin` metres clear of the corners.
  function snapAC(ac, [x, z], margin = 0.6) {
    const room = roomAt([x, z]) || doc.rooms.find((r) => r.id === ac.room);
    if (!room) return;
    const edges = roomEdges(room);
    if (!edges.length) return;
    const candidates = edges.map((e) => {
      const t = clamp(e.axis === 'x' ? x : z, e.a, e.b);
      const px = e.axis === 'x' ? t : e.c;
      const pz = e.axis === 'x' ? e.c : t;
      const dist = Math.hypot(x - px, z - pz);
      const wall = e.axis === 'x' ? (e.inside === 1 ? 'north' : 'south') : (e.inside === 1 ? 'west' : 'east');
      return { e, wall, dist };
    }).sort((p, q) => p.dist - q.dist);
    const best = candidates[0];
    const m = Math.min(margin, (best.e.b - best.e.a) / 3);
    ac.room = room.id;
    ac.wall = best.wall;
    const along = fix(clamp(round(best.e.axis === 'x' ? x : z), best.e.a + m, best.e.b - m));
    ac.pos = best.e.axis === 'x' ? [along, fix(best.e.c)] : [fix(best.e.c), along];
  }

  // Every room wall on this floor, as an oriented segment.
  function walls() {
    const out = [];
    for (const r of levelRooms()) out.push(...roomSegments(r));
    return out;
  }

  // Lays a door or a window of length `len` on the wall nearest to the point,
  // centred there, following the wall's angle.
  function placeOpening(o, [px, pz], len) {
    let best = null;
    for (const wall of walls()) {
      const dx = wall.to[0] - wall.from[0]; const dz = wall.to[1] - wall.from[1];
      const wallLen = Math.hypot(dx, dz);
      if (wallLen < len - 1e-6) continue;
      const ux = dx / wallLen; const uz = dz / wallLen;
      const along = clamp((px - wall.from[0]) * ux + (pz - wall.from[1]) * uz, len / 2, wallLen - len / 2);
      const cx = wall.from[0] + ux * along; const cz = wall.from[1] + uz * along;
      const dist = Math.hypot(px - cx, pz - cz);
      if (!best || dist < best.dist) best = { wall, ux, uz, along, dist };
    }
    if (!best) return;
    const { wall, ux, uz } = best;
    const along = clamp(round(best.along), len / 2, Math.hypot(wall.to[0] - wall.from[0], wall.to[1] - wall.from[1]) - len / 2);
    const at = (d) => [fix(wall.from[0] + ux * d), fix(wall.from[1] + uz * d)];
    o.from = at(along - len / 2);
    o.to = at(along + len / 2);
  }

  // The room edges (on this floor, and the one under it) a moving edge can snap to.
  function edgeLines(skip) {
    const xs = [];
    const zs = [];
    const rooms = [...levelRooms(), ...(below() ? levelRooms(below().id) : [])];
    for (const r of rooms) {
      if (r === skip) continue;
      for (const [rx, rz, rw, rd] of roomRects(r)) {
        xs.push(rx, rx + rw);
        zs.push(rz, rz + rd);
      }
    }
    return { xs, zs };
  }

  // The nearest line to any of `values` within reach: how far to move to sit on it, and where it is.
  function snapTo(values, lines) {
    let best = null;
    const reach = pixels(9);
    for (const v of values) for (const c of lines) {
      const d = c - v;
      if (Math.abs(d) <= reach && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, c };
    }
    return best;
  }

  /* ---------- editing a room's points ---------- */

  // Doors and windows on this room's walls, as (side, t) pairs, so they can
  // follow the wall when its points move, appear or go away.
  function captureOpenings(room) {
    if (!isPolyRoom(room)) return [];
    return doc.openings
      .filter((o) => here('opening', o))
      .map((o) => ({ o, ends: openingEdgeParams(room.poly, o) }))
      .filter((x) => x.ends);
  }
  function applyOpenings(captured, mapEnd) {
    for (const { o, ends } of captured) {
      o.from = mapEnd(ends[0], o.from);
      o.to = mapEnd(ends[1], o.to);
    }
  }

  // What a dragged point can snap to: other rooms' corners and wall lines,
  // this room's other corners' lines (so a rectangle stays rectangular).
  function vertexSnap(room, skipVertex) {
    const lines = edgeLines(room);
    const points = [];
    const rooms = [...levelRooms(), ...(below() ? levelRooms(below().id) : [])];
    for (const r of rooms) {
      if (r === room) continue;
      for (const pt of outlineVertices(r) || []) {
        points.push(pt);
        lines.xs.push(pt[0]);
        lines.zs.push(pt[1]);
      }
    }
    if (isPolyRoom(room)) {
      room.poly.forEach(([x, z], i) => {
        if (i === skipVertex) return;
        lines.xs.push(x);
        lines.zs.push(z);
      });
    }
    return { ...lines, points };
  }

  let lastVertexInsert = 0; // a double-click on a + must not delete what it just added

  // Adds a point in the middle of side `edge`; returns its index, or -1.
  function addVertex(index, edge) {
    const room = doc.rooms[index];
    if (!room || !isPolyRoom(room)) return -1;
    const captured = captureOpenings(room);
    const next = insertVertex(room.poly, edge);
    if (!next) { toast(t('That side is too short for a new point'), true); return -1; }
    snapshot();
    room.poly = next;
    room.rect = polyBounds(next);
    applyOpenings(captured, ({ edge: e, t: at }) => (e !== edge
      ? pointOnSide(next, e > edge ? e + 1 : e, at)
      : pointOnSide(next, at <= 0.5 ? edge : edge + 1, at <= 0.5 ? at * 2 : (at - 0.5) * 2)));
    lastVertexInsert = Date.now();
    sel = { kind: 'room', index, vertex: edge + 1 };
    touch();
    haptic('tick');
    return edge + 1;
  }

  function removeVertex(index, vertex) {
    const room = doc.rooms[index];
    if (!room || !isPolyRoom(room) || vertex == null) return;
    if (room.poly.length <= 3) { toast(t('A room needs at least three points'), true); return; }
    const captured = captureOpenings(room);
    const old = room.poly;
    const next = deleteVertex(old, vertex);
    if (!next) { toast(t('Removing that point would break the room shape'), true); return; }
    snapshot();
    room.poly = next;
    room.rect = polyBounds(next);
    const prev = (vertex - 1 + old.length) % old.length;
    applyOpenings(captured, ({ edge: e, t: at }, was) => {
      if (e !== prev && e !== vertex) return pointOnSide(next, e > vertex ? e - 1 : e, at);
      // The two sides either side of the point become one: keep the opening
      // where it was, projected onto the new side.
      const a = old[prev]; const b = old[(vertex + 1) % old.length];
      return pointSegment(was, a, b).point.map(fix);
    });
    sel = { kind: 'room', index };
    touch();
    haptic('tick');
  }

  // A rectangular (or merged) room becomes a polygon so its points can be edited.
  function convertToPoly(index) {
    const room = doc.rooms[index];
    const poly = room && outlineVertices(room);
    if (!poly || isPolyRoom(room)) return;
    snapshot();
    room.poly = poly;
    delete room.rects;
    room.rect = polyBounds(poly);
    sel = { kind: 'room', index };
    touch();
    toast(t('Drag its points to reshape it; tap a + on a side to add a point'));
  }

  // Typing a point's coordinates in the inspector, with the same guard as dragging it.
  function moveSelectedVertex(index, vertex, pt) {
    const room = doc.rooms[index];
    if (!room || !isPolyRoom(room)) return;
    const captured = captureOpenings(room);
    const next = moveVertex(room.poly, vertex, pt);
    if (!next) { toast(t('That would break the room shape'), true); renderInspector(); return; }
    room.poly = next;
    room.rect = polyBounds(next);
    applyOpenings(captured, ({ edge: e, t: at }) => pointOnSide(next, e, at));
  }

  function convertToRect(index) {
    const room = doc.rooms[index];
    const rect = room && isPolyRoom(room) ? rectFromPoly(room.poly) : null;
    if (!rect) return;
    snapshot();
    delete room.poly;
    room.rect = rect;
    sel = { kind: 'room', index };
    touch();
  }

  let drag = null;
  let pan = null; // dragging the plan itself around (Mac)
  plan.addEventListener('pointerdown', (ev) => {
    if (isPhone) return;
    plan.focus({ preventScroll: true });
    const el = ev.target.closest('[data-kind]');
    const kind = el?.dataset.kind;
    const index = Number(el?.dataset.index);
    plan.setPointerCapture(ev.pointerId);
    // The empty plan, the middle button or the space bar held: the plan moves.
    if (!kind || kind === 'none' || ev.button === 1 || spaceHeld) {
      pan = { x: ev.clientX, y: ev.clientY, v0: box(), moved: false, empty: !kind || kind === 'none' };
      plan.classList.add('panning');
      return;
    }
    // Merge pick mode: click a contiguous room to merge immediately.
    if (mergeFrom !== null && (kind === 'room' || kind === 'room-part')) {
      if (index !== mergeFrom && roomsAreContiguous(doc.rooms[mergeFrom], doc.rooms[index])) {
        mergeRooms([mergeFrom, index], mergeFrom);
      } else {
        mergeFrom = null;
        select({ kind: 'room', index });
      }
      return;
    }
    // Shift/Cmd/Ctrl-click rooms to multi-select for merging.
    if ((kind === 'room' || kind === 'room-part') && (ev.shiftKey || ev.metaKey || ev.ctrlKey)) {
      toggleRoomSelection(index);
      return;
    }
    if (kind === 'room-part') {
      const part = Number(el.dataset.part);
      sel = { kind: 'room', index, part };
      renderPlan();
      renderInspector();
      startDrag('room', index, ev, null, part);
      return;
    }
    const part = el.dataset.part != null ? Number(el.dataset.part) : null;
    startDrag(kind, index, ev, el.dataset.handle ?? el.dataset.vertex ?? el.dataset.edge, part);
  });

  plan.addEventListener('dblclick', (ev) => {
    if (isPhone) return;
    const el = ev.target.closest('[data-kind="vertex"]');
    if (!el || Date.now() - lastVertexInsert < 600) return;
    removeVertex(Number(el.dataset.index), Number(el.dataset.vertex));
  });

  // Picks up an item (or a handle of one) under the pointer.
  function startDrag(kind, index, ev, handle, part = null) {
    const start = planPoint(ev);
    if (kind === 'resize') {
      const room = doc.rooms[index];
      const usePart = part != null && Array.isArray(room.rects) && room.rects[part] ? part : null;
      const base = usePart !== null ? room.rects[usePart] : room.rect;
      drag = { kind, index, start, handle, part: usePart, rect: [...base] };
      return;
    }
    if (kind === 'vertex' || kind === 'vedge') {
      const room = doc.rooms[index];
      if (!room || !isPolyRoom(room)) return;
      let vertex = Number(handle);
      let inserted = false;
      if (kind === 'vedge') {
        vertex = addVertex(index, Number(handle));
        if (vertex < 0) return;
        inserted = true; // addVertex already took the snapshot for the whole gesture
      } else {
        sel = { kind: 'room', index, vertex };
        renderPlan();
        renderInspector();
      }
      drag = {
        kind: 'vertex', index, start, vertex, inserted,
        poly: room.poly.map((pt) => [...pt]),
        openings: captureOpenings(room),
        snap: vertexSnap(room, vertex),
        moved: inserted,
      };
      return;
    }
    if (kind === 'oend') {
      const o = doc.openings[index];
      drag = { kind, index, start, handle, from: [...o.from], to: [...o.to] };
      return;
    }
    if (kind === 'room') {
      if (sel.kind !== 'room' || sel.index !== index) select({ kind: 'room', index, ...(part != null ? { part } : {}) });
    } else if (!isSel(kind, index)) {
      select({ kind, index });
    }
    const item = doc[KEYS[kind]][index];
    drag = { kind, index, start, moved: false };
    if (kind === 'room') {
      const inside = (p) => pointInRoom(item, p, 1e-6);
      drag.rect = [...item.rect];
      drag.rects = Array.isArray(item.rects) ? item.rects.map((r) => [...r]) : null;
      drag.poly = isPolyRoom(item) ? item.poly.map((pt) => [...pt]) : null;
      // Everything standing in the room travels with it.
      drag.riders = [
        ...doc.lights.filter((l) => l.room === item.id).map((o) => ({ o, pos: [...o.pos] })),
        ...doc.acs.filter((a) => a.room === item.id).map((o) => ({ o, pos: [...o.pos] })),
        ...doc.cameras.filter((c) => c.room === item.id).map((o) => ({ o, pos: [...o.pos] })),
        ...doc.vacuums.filter((v) => v.room === item.id).map((o) => ({ o, pos: [...o.pos] })),
        ...doc.tvs.filter((v) => v.room === item.id).map((o) => ({ o, pos: [...o.pos] })),
        ...doc.furniture.filter((f) => Array.isArray(f.pos) && here('furniture', f) && inside(f.pos)).map((o) => ({ o, pos: [...o.pos] })),
      ];
      drag.openings = doc.openings.filter((o) => here('opening', o) && inside(o.from) && inside(o.to)).map((o) => ({ o, from: [...o.from], to: [...o.to] }));
      drag.lines = edgeLines(item);
    } else if (kind === 'opening') {
      drag.from = [...item.from];
      drag.to = [...item.to];
    } else {
      drag.pos = [...item.pos];
    }
  }

  plan.addEventListener('pointermove', (ev) => {
    if (isPhone) return;
    if (pan) {
      const dx = ev.clientX - pan.x;
      const dy = ev.clientY - pan.y;
      if (!pan.moved && Math.hypot(dx, dy) < 4) return;
      pan.moved = true;
      const rect = plan.getBoundingClientRect();
      view = { ...pan.v0, x: pan.v0.x - dx * pan.v0.w / rect.width, y: pan.v0.y - dy * pan.v0.h / rect.height };
      applyView();
      return;
    }
    moveDrag(ev);
  });

  function moveDrag(ev) {
    if (!drag) return;
    const [px, pz] = planPoint(ev);
    const dx = round(px - drag.start[0]);
    const dz = round(pz - drag.start[1]);
    if (!drag.moved && !dx && !dz) return;
    if (!drag.moved) { drag.moved = true; if (!drag.inserted) snapshot(); haptic('tick'); }
    const free = ev.altKey; // ⌥ held: no snapping to other rooms
    drag.guides = [];

    if (drag.kind === 'vertex') {
      const item = doc.rooms[drag.index];
      const base = drag.poly[drag.vertex];
      let pt = [round(base[0] + px - drag.start[0]), round(base[1] + pz - drag.start[1])];
      if (!free) {
        const snapped = snapPoint(pt, drag.snap, pixels(isPhone ? 14 : 9));
        pt = snapped.point;
        drag.guides = snapped.guides;
      }
      const next = moveVertex(drag.poly, drag.vertex, pt);
      if (!next) { drag.guides = []; renderPlan(); return; } // would cross itself: stay at the last good shape
      item.poly = next;
      item.rect = polyBounds(next);
      applyOpenings(drag.openings, ({ edge: e, t: at }) => pointOnSide(next, e, at));
    } else if (drag.kind === 'resize') {
      const item = doc.rooms[drag.index];
      const [x, z, w, d] = drag.rect;
      const lines = edgeLines(item);
      let [x0, z0, x1, z1] = [x, z, x + w, z + d];
      const hd = drag.handle;
      const edge = (v, list, axis) => {
        const s = !free && snapTo([v], list);
        if (s) { drag.guides.push({ axis, c: s.c }); return s.c; }
        return round(v);
      };
      if (hd.includes('w')) x0 = Math.min(edge(x + px - drag.start[0], lines.xs, 'x'), x1 - MIN_ROOM);
      if (hd.includes('e')) x1 = Math.max(edge(x + w + px - drag.start[0], lines.xs, 'x'), x0 + MIN_ROOM);
      if (hd.includes('n')) z0 = Math.min(edge(z + pz - drag.start[1], lines.zs, 'z'), z1 - MIN_ROOM);
      if (hd.includes('s')) z1 = Math.max(edge(z + d + pz - drag.start[1], lines.zs, 'z'), z0 + MIN_ROOM);
      const nextRect = [fix(x0), fix(z0), fix(x1 - x0), fix(z1 - z0)];
      if (drag.part != null && Array.isArray(item.rects) && item.rects[drag.part]) {
        item.rects[drag.part] = nextRect;
        item.rect = rectBounds(item.rects);
      } else {
        item.rect = nextRect;
      }
    } else if (drag.kind === 'oend') {
      // The end slides along the opening's own direction (any wall angle),
      // keeping at least 0.4 m of opening.
      const o = doc.openings[drag.index];
      const other = drag.handle === 'from' ? drag.to : drag.from;
      const start = drag[drag.handle];
      const dx = start[0] - other[0]; const dz = start[1] - other[1];
      const len = Math.hypot(dx, dz) || 1;
      const ux = dx / len; const uz = dz / len;
      const moved = round(len + (px - drag.start[0]) * ux + (pz - drag.start[1]) * uz);
      const next = Math.max(0.4, moved);
      o[drag.handle] = [fix(other[0] + ux * next), fix(other[1] + uz * next)];
    } else if (drag.kind === 'room') {
      const item = doc.rooms[drag.index];
      let mx = round(px - drag.start[0]);
      let mz = round(pz - drag.start[1]);
      const [x, z, w, d] = drag.rect;
      if (!free) {
        const sx = snapTo([x + mx, x + w + mx], drag.lines.xs);
        const sz = snapTo([z + mz, z + d + mz], drag.lines.zs);
        if (sx) { mx = fix(mx + sx.d); drag.guides.push({ axis: 'x', c: sx.c }); }
        if (sz) { mz = fix(mz + sz.d); drag.guides.push({ axis: 'z', c: sz.c }); }
      }
      item.rect[0] = fix(x + mx);
      item.rect[1] = fix(z + mz);
      if (drag.rects && Array.isArray(item.rects)) {
        item.rects = drag.rects.map((r) => [fix(r[0] + mx), fix(r[1] + mz), r[2], r[3]]);
      }
      if (drag.poly) {
        item.poly = drag.poly.map(([px, pz]) => [fix(px + mx), fix(pz + mz)]);
        item.rect = polyBounds(item.poly);
      }
      for (const r of drag.riders) r.o.pos = [fix(r.pos[0] + mx), fix(r.pos[1] + mz)];
      for (const r of drag.openings) {
        r.o.from = [fix(r.from[0] + mx), fix(r.from[1] + mz)];
        r.o.to = [fix(r.to[0] + mx), fix(r.to[1] + mz)];
      }
    } else if (drag.kind === 'opening') {
      const item = doc.openings[drag.index];
      const len = Math.hypot(drag.to[0] - drag.from[0], drag.to[1] - drag.from[1]);
      const mid = [(drag.from[0] + drag.to[0]) / 2 + px - drag.start[0], (drag.from[1] + drag.to[1]) / 2 + pz - drag.start[1]];
      if (free) {
        item.from = [fix(drag.from[0] + dx), fix(drag.from[1] + dz)];
        item.to = [fix(drag.to[0] + dx), fix(drag.to[1] + dz)];
      } else placeOpening(item, mid, len); // doors and windows slide along the walls, and jump to the nearest one
    } else if (drag.kind === 'ac') {
      snapAC(doc.acs[drag.index], [px, pz]);
    } else if (drag.kind === 'camera') {
      snapAC(doc.cameras[drag.index], [px, pz], 0.3);
    } else {
      const item = doc[KEYS[drag.kind]][drag.index];
      item.pos = [fix(drag.pos[0] + dx), fix(drag.pos[1] + dz)];
      if (drag.kind === 'light' || drag.kind === 'vacuum' || drag.kind === 'tv') {
        const room = roomAt(item.pos);
        if (room) item.room = room.id;
      }
    }
    touch();
  }

  const endDrag = () => {
    const guides = drag?.guides?.length;
    if (drag?.kind === 'resize' && drag.moved && drag.part != null) {
      const item = doc.rooms[drag.index];
      if (item && Array.isArray(item.rects)) {
        const norm = normalizeRects(item.rects);
        if (norm.length > 1) {
          item.rects = norm;
          item.rect = rectBounds(norm);
          if (sel.kind === 'room' && sel.index === drag.index) {
            sel.part = clamp(sel.part ?? 0, 0, norm.length - 1);
          }
        } else if (norm.length === 1) {
          item.rect = norm[0];
          delete item.rects;
          if (sel.kind === 'room' && sel.index === drag.index) delete sel.part;
        }
        drag = null;
        lastSnapshotKey = null;
        touch();
        return;
      }
    }
    drag = null;
    lastSnapshotKey = null;
    if (guides) renderPlan();
  };
  const endPointer = (ev) => {
    if (isPhone) return;
    if (pan) {
      if (!pan.moved && pan.empty && ev.type === 'pointerup') {
        mergeFrom = null;
        select({ kind: 'home' });
      }
      pan = null;
      plan.classList.remove('panning');
    }
    endDrag();
  };
  plan.addEventListener('pointerup', endPointer);
  plan.addEventListener('pointercancel', endPointer);

  // Two fingers on a trackpad scroll the plan; a pinch (or ⌘ / Ctrl and the wheel) zooms.
  plan.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    if (ev.ctrlKey || ev.metaKey) {
      zoomAt(Math.exp(-ev.deltaY * (ev.deltaMode === 1 ? 0.05 : 0.0075)), ev.clientX, ev.clientY);
      return;
    }
    const rect = plan.getBoundingClientRect();
    const v = box();
    const k = ev.deltaMode === 1 ? 16 : 1;
    view = { ...v, x: v.x + ev.deltaX * k * v.w / rect.width, y: v.y + ev.deltaY * k * v.h / rect.height };
    applyView();
  }, { passive: false });
  let spaceHeld = false;
  window.addEventListener('keyup', (ev) => { if (ev.code === 'Space') { spaceHeld = false; plan.classList.remove('can-pan'); } });

  /* ---------- inspector ---------- */

  // A labelled input bound to a getter/setter; edits redraw everything except the form itself.
  function bind(label, input, { get, set, parse = (v) => v, event = 'input' }) {
    const v = get();
    if (input.type === 'checkbox') input.checked = Boolean(v);
    else input.value = v ?? '';
    input.addEventListener(event, () => {
      const raw = input.type === 'checkbox' ? input.checked : input.value;
      const next = parse(raw);
      if (next === undefined) return;
      snapshot(label + sel.kind + sel.index);
      set(next);
      // Pickers and checkboxes can change which fields exist; typing must keep its focus.
      touch({ inspector: event === 'change' });
    });
    return h('label.field', h('span', label), input);
  }

  // Not type=number/inputmode=decimal: the iOS decimal keyboard has no
  // minus key, so negative values (rotation, position) could not be typed.
  const number = (step = 0.05) => h('input', { type: 'text', step, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' });
  const parseNum = (v) => {
    const n = Number(String(v).trim().replace(',', '.'));
    return v === '' || Number.isNaN(n) ? undefined : n;
  };
  const text = () => h('input', { type: 'text', spellcheck: 'false' });
  const choice = (options) => h('select', options.map((o) => (Array.isArray(o) ? h('option', { value: o[0] }, o[1]) : h('option', { value: o }, o))));
  const groupedChoice = (groups) => h('select', groups.map(([name, options]) => h('optgroup', { label: name },
    options.map((o) => h('option', { value: o[0] }, o[1])))));

  const prop = (obj, key, fallback) => ({ get: () => obj[key] ?? fallback, set: (v) => { obj[key] = v; } });
  const at = (obj, key, i) => ({ get: () => obj[key][i], set: (v) => { obj[key][i] = v; } });
  const optional = (obj, key) => ({
    get: () => obj[key] ?? '',
    set: (v) => { if (v === '' || v == null) delete obj[key]; else obj[key] = v; },
  });
  const optNum = (v) => (v === '' ? '' : parseNum(v));

  // A colour field: the native picker (wheel on iOS/macOS) beside the hex
  // text, kept in sync both ways. Empty hex = no colour (the piece keeps
  // its default); the picker then just seeds from a neutral grey until used.
  const HEX_RE = /^#?[0-9a-f]{6}$/i;
  const normHex = (v) => (HEX_RE.test(String(v).trim()) ? `#${String(v).trim().replace(/^#/, '').toLowerCase()}` : null);
  function colorField(label, item, key = 'color', seed = '#8a8f98') {
    const picker = h('input.color-picker', { type: 'color', 'aria-label': t('Pick a colour') });
    const hex = h('input', { type: 'text', spellcheck: 'false', placeholder: '#rrggbb', 'aria-label': label });
    const clear = h('button.btn.color-clear', { type: 'button', title: t('Clear'), 'aria-label': t('Clear') }, icon('close', 13, 2.2));
    const sync = () => {
      const cur = normHex(item[key] || '');
      // Never write back into the picker while its native wheel is open:
      // iOS treats that (and removing the element) as a dismissal.
      if (document.activeElement !== picker && picker.value !== (cur || seed)) picker.value = cur || seed;
      if (document.activeElement !== hex) hex.value = cur || '';
      clear.hidden = !cur;
    };
    const apply = (v) => {
      snapshot(label + sel.kind + sel.index);
      if (v) item[key] = v; else delete item[key];
      // No inspector redraw: rebuilding it would remove the picker element
      // mid-drag and iOS closes the native wheel at the first input event.
      // The plan, sidebar and 3D preview still update live; sync() above
      // keeps the hex text and clear button current in place.
      touch({ inspector: false });
      sync();
    };
    picker.addEventListener('input', () => apply(normHex(picker.value)));
    hex.addEventListener('input', () => {
      if (hex.value.trim() === '') { apply(null); return; }
      const v = normHex(hex.value);
      if (v) apply(v);
    });
    hex.addEventListener('change', sync);
    clear.addEventListener('click', () => { hex.value = ''; apply(null); });
    sync();
    return h('label.field', h('span', label), h('div.color-field', picker, hex, clear));
  }

  const row = (...fields) => h('div.fields', fields);
  const section = (title, ...nodes) => h('section.block', h('h3', title), nodes);
  // A button that asks once more before it does something big.
  function confirmButton(label, run) {
    const b = h('button.btn.wide.danger', {
      onclick: () => {
        if (b.dataset.armed) { run(); return; }
        b.dataset.armed = '1';
        b.textContent = t('Tap again to remove');
        haptic('medium');
        setTimeout(() => { delete b.dataset.armed; b.textContent = label; }, 3000);
      },
    }, label);
    return b;
  }

  // Linking to a real device: links.deviceSection / links.sensorSection (connections.js).
  const linkHooks = { snapshot: () => snapshot(), changed: (note) => { touch(); if (note) toast(note); } };

  function renderInspector() {
    const kind = sel.kind;
    const item = sel.index != null ? doc[KEYS[kind]]?.[sel.index] : null;
    const nodes = [];
    const head = (title, sub) => nodes.push(isPhone
      ? h('div.insp-head', h('div.insp-titles', h('h2', title), sub ? h('span', sub) : null), phone.headActions())
      : h('div.insp-head', h('h2', title), sub ? h('span', sub) : null));

    if (kind === 'home') {
      head(t('Home'), t('Global settings of this plan'));
      doc.camera ||= { azimuth: 34, elevation: 47 };
      if (isPhone) {
        nodes.push(section(t('Real devices'),
          links.sidebarRow(false, () => select({ kind: 'connections' })),
          devicesSidebarRow(false, () => select({ kind: 'devices' }))));
      }
      if (isPhone && !isNativeShell) {
        nodes.push(section(t('Plan file'),
          h('div.fields',
            h('button.btn.wide', { onclick: importPlan }, t('Import…')),
            h('button.btn.wide', { onclick: exportPlan }, t('Export…')))));
      }
      nodes.push(section(t('Building'),
        row(bind(t('Wall height, m'), number(0.1), { ...prop(doc, 'wallHeight', 2.6), parse: parseNum }),
          bind(t('Inner walls shown, m'), number(0.05), { ...prop(doc, 'interiorWallHeight', 1.25), parse: parseNum })),
        bind(t('Outdoor temperature, °C'), number(1), { ...prop(doc, 'outdoorTemp', 27), parse: parseNum })),
      section(t('Default camera'),
        row(bind(t('Azimuth, °'), number(1), { ...prop(doc.camera, 'azimuth', 34), parse: parseNum }),
          bind(t('Elevation, °'), number(1), { ...prop(doc.camera, 'elevation', 47), parse: parseNum })),
        h('p.note', t('Walls facing the camera are cut away, so the azimuth decides which side of the home is open.'))),
      isPhone ? null : section(t('Shortcuts'),
        h('dl.keys',
          h('dt', t('Scroll · ⌘ scroll or pinch')), h('dd', t('Move around · zoom')),
          h('dt', t('Drag the empty plan · Space-drag')), h('dd', t('Move around')),
          h('dt', '⌘D · R · ⇧R'), h('dd', t('Duplicate · turn 90° · turn 15°')),
          h('dt', t('Arrows · ⇧ arrows')), h('dd', t('Nudge 5 cm · 50 cm')),
          h('dt', t('⌥ while dragging')), h('dd', t('No snapping')),
          h('dt', t('Page Up · Page Down')), h('dd', t('Floor above · below')),
          h('dt', t('⇧-click rooms')), h('dd', t('Select multiple rooms to merge')),
          h('dt', '⌘0 · Esc · ⌫'), h('dd', t('Whole floor · deselect · remove')))),
      section(t('How it works'),
        h('p.note', isPhone
          ? t('Tap anything on the plan, or find it under Items, to edit it. “Save” keeps the plan on this iPhone and sends it to your paired computer. Coordinates are metres: x grows to the right (east), z grows downwards (south).')
          : t('Pick anything on the plan or in the list to edit it. “Save & apply” writes the plan to disk and reloads the menu bar panel. Coordinates are metres: x grows to the right (east), z grows downwards (south).'))));
    } else if (kind === 'level') {
      const l = levelList().find((x) => x.id === sel.id) || levelList().find((x) => x.id === level);
      const list = levelList();
      const i = list.indexOf(l);
      const rooms = levelRooms(l.id);
      const under = below(l.id);
      head(l.name, `${tn(rooms.length, '{n} room', '{n} rooms')} · ${t('floor {n} of {total}', { n: i + 1, total: list.length })}`);
      const own = Array.isArray(doc.levels) ? doc.levels.find((x) => x.id === l.id) : null;
      // A home without "levels" gets them as soon as its one floor is named or given a height.
      const editable = () => {
        if (!Array.isArray(doc.levels) || !doc.levels.length) {
          doc.levels = [{ id: 'ground', name: l.name }];
          level = 'ground';
          sel = { kind: 'level', id: 'ground' };
        }
        return doc.levels.find((x) => x.id === sel.id);
      };
      nodes.push(section(t('Floor'),
        bind(t('Name'), text(), { get: () => l.name, set: (v) => { editable().name = v; } }),
        bind(t('Ceiling height, m'), number(0.1), {
          get: () => own?.wallHeight ?? '',
          set: (v) => { const x = editable(); if (v === '') delete x.wallHeight; else x.wallHeight = v; },
          parse: optNum,
        }),
        h('p.note', t('Empty: the home’s wall height ({height} m). Floors stack in this order; the 3D view shows one floor at a time, with the floors under it.', { height: formatNumber(doc.wallHeight ?? 2.6) }))),
      section(t('Arrange'),
        h('div.fields',
          h('button.btn', { disabled: i === list.length - 1, onclick: () => moveLevel(l.id, 1) }, icon('stairs', 14, 2.2), t('Move up')),
          h('button.btn', { disabled: i === 0, onclick: () => moveLevel(l.id, -1) }, icon('down', 14, 2.2), t('Move down'))),
        h('div.fields',
          h('button.btn', { onclick: () => addLevel('above') }, icon('plus', 14, 2.2), t('Floor above')),
          i === 0 ? h('button.btn', { onclick: () => addLevel('below') }, icon('plus', 14, 2.2), t('Basement')) : null),
        under && !rooms.length ? h('button.btn.primary.wide', { onclick: () => copyRoomsFromBelow(l.id) }, icon('copy', 14, 2.2), t('Copy the rooms of {floor}', { floor: under.name })) : null,
        under ? h('p.note', t('{floor} shows faintly under this floor, with its stairs, so walls and stairs line up.', { floor: under.name })) : null),
      list.length > 1 ? section(t('Remove'),
        confirmButton(t('Remove {name}', { name: l.name }), () => removeLevel(l.id)),
        h('p.note', tn(rooms.length, 'Takes its {n} room with its lamps, ACs, furniture, doors and windows.', 'Takes its {n} rooms with their lamps, ACs, furniture, doors and windows.'))) : null);
    } else if (kind === 'connections') {
      head(t('Connections'), t('Where your real lamps and air conditioners live'));
      if (isPhone) nodes.push(h('button.back-link', { onclick: () => select({ kind: 'home' }) }, icon('back', 14, 2.2), t('Home')));
      nodes.push(...links.overview());
    } else if (kind === 'service') {
      nodes.push(h('button.back-link', { onclick: () => { links.stopPairing(); select({ kind: 'connections' }); } }, icon('back', 14, 2.2), t('Connections')));
      nodes.push(h('div.insp-head.svc-head', links.tile(sel.service, 40),
        h('div', h('h2', links.title(sel.service)), h('span', links.blurb(sel.service)))));
      nodes.push(...[links.detail(sel.service, tuyaPanel)].flat());
    } else if (kind === 'devices') {
      head(t('Devices'), t('Link the plan to your real devices'));
      if (isPhone) nodes.push(h('button.back-link', { onclick: () => select({ kind: 'home' }) }, icon('back', 14, 2.2), t('Home')));
      if (!links.anyConnected()) {
        nodes.push(section(t('Connections'),
          h('p.note', t('Simulated. Connect Smart Life, Home Assistant, Philips Hue, Homebridge or Apple Home to control the real one.')),
          h('button.btn.primary.wide', { onclick: () => select({ kind: 'connections' }) }, icon('link', 14), t('Open Connections'))));
      } else {
        nodes.push(h('button.btn.wide', { onclick: () => select({ kind: 'connections' }) }, icon('link', 14), t('Connections')));
      }
      const KIND_NAMES = { light: t('Light'), ac: t('AC'), camera: t('Camera'), vacuum: t('Vacuum'), tv: t('TV') };
      const allByKind = ['light', 'ac', 'camera', 'vacuum', 'tv'];
      let shownRooms = 0;
      for (const room of doc.rooms || []) {
        const rows = [];
        for (const k of allByKind) {
          const list = doc[KEYS[k]] || [];
          list.forEach((entry, index) => {
            if (entry.room !== room.id) return;
            const editBtn = h('button.btn', {
              type: 'button',
              title: t('Edit'),
              onclick: () => select({ kind: k, index }),
            }, icon('edit', 13, 2.1));
            const labelRow = h('div.fields',
              h('span', `${entry.name || entry.id} · ${KIND_NAMES[k] || k}`),
              editBtn);
            if (links.anyConnected()) {
              rows.push(h('div.block',
                labelRow,
                h('label.field', h('span', t('Real device')), links.inlinePicker(entry, k, linkHooks))));
            } else {
              rows.push(h('div.device',
                h('div', h('b', entry.name || entry.id), h('span', KIND_NAMES[k] || k)),
                editBtn));
            }
          });
        }
        if (rows.length) {
          shownRooms++;
          nodes.push(section(room.name || room.id, ...rows));
        }
      }
      if (!shownRooms) {
        nodes.push(h('p.note', t('Add lamps, ACs, cameras, vacuums or TVs to your rooms in the editor to link them here.')));
      }
      nodes.push(h('p.note', t('Remember to save the plan after linking your devices.')));
    } else if (kind === 'rooms') {
      const targets = (sel.indices || []).map((i) => ({ index: i, room: doc.rooms[i] })).filter((x) => x.room);
      const connected = areRoomsConnected(targets.map((x) => x.room));
      let primaryIdx = targets[0]?.index;
      head(t('Merge rooms'), t('{n} rooms selected', { n: targets.length }));
      const primarySel = choice(targets.map(({ index: ri, room: rr }) => [String(ri), rr.name || rr.id]));
      primarySel.addEventListener('change', () => { primaryIdx = Number(primarySel.value); });
      nodes.push(section(t('Merge rooms'),
        h('label.field', h('span', t('Keep name and flooring from')), primarySel),
        connected
          ? h('p.note', t('Total area: {area} m²', { area: formatNumber(roomArea({ rects: mergeRoomRects(targets.map((x) => x.room)) })) }))
          : h('p.note', t('Selected rooms must touch to be merged')),
        h('button.btn.primary.wide', {
          disabled: !connected,
          onclick: () => mergeRooms(targets.map((x) => x.index), primaryIdx),
        }, icon('merge', 14, 2.1), t('Merge {n} rooms', { n: targets.length })),
        h('button.btn.wide', { onclick: () => select({ kind: 'room', index: targets[0]?.index ?? 0 }) }, t('Cancel'))));
    } else if (!item) {
      head(t('Nothing selected'));
      if (isPhone) nodes.push(h('p.note', t('Tap a room, a lamp or anything else on the plan.')));
    } else if (kind === 'room') {
      const isPoly = isPolyRoom(item);
      // A poly room has no rects: only a merged rect room has parts to edit.
      const isParts = !isPoly && Array.isArray(item.rects) && item.rects.length > 1;
      const isComposite = isPoly || isParts;
      const activePart = isParts ? clamp(sel.part ?? 0, 0, item.rects.length - 1) : null;
      const neighbors = contiguousNeighbors(sel.index);
      head(item.name || item.id, isComposite
        ? `${t('id: {id}', { id: item.id })} · ${t('Total area: {area} m²', { area: formatNumber(roomArea(item)) })}`
        : t('id: {id}', { id: item.id }));
      const list = levelList();
      const bindRect = (lbl, idx) => bind(lbl, number(0.1), {
        get: () => (isParts ? item.rects[activePart][idx] : item.rect[idx]),
        set: (v) => {
          if (isParts) {
            item.rects[activePart][idx] = idx >= 2 ? Math.max(MIN_ROOM, v) : v;
            item.rect = rectBounds(item.rects);
          } else {
            item.rect[idx] = idx >= 2 ? Math.max(MIN_ROOM, v) : v;
          }
        },
        parse: parseNum,
      });
      nodes.push(section(t('Room'),
        bind(t('Name'), text(), prop(item, 'name', '')),
        row(bind(t('Flooring'), choice(labelled(FLOOR_KINDS, FLOOR_LABEL)), { ...prop(item, 'floor', 'oak'), event: 'change' }),
          colorField(t('Floor colour (hex, optional)'), item, 'floorColor', { oak: '#c7a47c', walnut: '#94705a', tile: '#d5dade', stone: '#a2a7ae' }[item.floor] || '#d5dade'),
          list.length > 1 ? bind(t('On floor'), choice(list.map((l) => [l.id, l.name])), {
            get: () => item.level ?? firstLevel(), set: (v) => moveRoomToLevel(sel.index, v), event: 'change',
          }) : null),
        h('div.fields',
          h('button.btn', { onclick: () => splitRoom(sel.index) }, icon('split', 14, 2.2), isComposite ? t('Split into parts') : t('Split in two')),
          h('button.btn', { onclick: duplicate }, icon('duplicate', 14, 2.2), t('Duplicate'))),
        neighbors.length ? h('button.btn.wide', {
          onclick: () => { mergeFrom = sel.index; renderPlan(); renderMergeBar(); },
        }, icon('merge', 14, 2.1), t('Merge…')) : null),
      neighbors.length ? section(t('Merge with contiguous room'),
        h('div.merge-list', neighbors.map((ni) => h('button.btn.wide', {
          onclick: () => mergeRooms([sel.index, ni], sel.index),
        }, icon('merge', 14, 2.1), t('Merge with {name}', { name: doc.rooms[ni].name || doc.rooms[ni].id }))))) : null,
      isPoly ? section(t('Irregular room'),
        h('p.note', t('This room has an irregular shape ({n} points, {area} m²). Drag a point to reshape it, tap a + on a side to add a point there, and drag the room itself to move it whole.', { n: item.poly.length, area: formatNumber(roomArea(item)) })),
        sel.vertex != null && item.poly[sel.vertex] ? row(
          bind(t('Point X'), number(0.05), {
            get: () => item.poly[sel.vertex][0],
            set: (v) => moveSelectedVertex(sel.index, sel.vertex, [v, item.poly[sel.vertex][1]]),
            parse: parseNum,
          }),
          bind(t('Point Z'), number(0.05), {
            get: () => item.poly[sel.vertex][1],
            set: (v) => moveSelectedVertex(sel.index, sel.vertex, [item.poly[sel.vertex][0], v]),
            parse: parseNum,
          })) : null,
        h('div.fields',
          h('button.btn', {
            disabled: sel.vertex == null || item.poly.length <= 3,
            onclick: () => removeVertex(sel.index, sel.vertex),
          }, icon('trash', 14, 2.2), t('Remove point')),
          rectFromPoly(item.poly) ? h('button.btn', { onclick: () => convertToRect(sel.index) }, t('Back to rectangle')) : null),
        h('p.note', isPhone
          ? t('Tap a point to select it, then Remove point takes it away. Points snap to other rooms.')
          : t('Click a point to select it; double-click removes it. Points snap to other rooms (hold ⌥ not to).')))
      : section(t('Position & size, m'),
        isParts ? h('div.part-tabs', item.rects.map((_, pi) => h(`button.btn${pi === activePart ? '.active' : ''}`, {
          onclick: () => { sel = { kind: 'room', index: sel.index, part: pi }; renderPlan(); renderInspector(); },
        }, t('Part {n}', { n: pi + 1 })))) : null,
        row(bindRect('X', 0), bindRect('Z', 1)),
        row(bindRect(t('Width'), 2), bindRect(t('Depth'), 3)),
        h('p.note', isPhone ? t('Drag the dots on its corners and sides to resize it. Rooms that share an edge get an interior wall there; add a door or an “open” gap to connect them.')
          : t('Drag the dots on its corners and sides to resize it; edges snap to other rooms (hold ⌥ not to). Rooms that share an edge get an interior wall there; add a door or an “open” gap to connect them.')),
        outlineVertices(item) ? h('button.btn.wide', { onclick: () => convertToPoly(sel.index) },
          t('Edit its points (irregular shape)')) : null));
    } else if (kind === 'light') {
      head(item.name || item.id, t('id: {id}', { id: item.id }));
      item.capabilities ||= [];
      const cap = (name) => ({
        get: () => item.capabilities.includes(name),
        set: (on) => { item.capabilities = item.capabilities.filter((c) => c !== name); if (on) item.capabilities.push(name); },
      });
      // A lamp or an outlet: the same device to the panel, shown as one or the other.
      // A lamp, an outlet, a Christmas tree or a garland: the same device to the panel, shown as
      // one or another. The lamp type is kept for older apps, which show a tree as a floor lamp.
      const look = {
        get: () => (item.tree ? 'tree' : item.garland ? 'garland' : item.outlet ? 'outlet' : 'lamp'),
        set: (v) => {
          if (v !== 'tree') delete item.tree;
          if (v !== 'garland') delete item.garland;
          if (v === 'outlet') item.outlet = true; else delete item.outlet;
          if (v === 'tree' && !item.tree) { item.tree = { style: 'classic', height: 1.8, lights: 'multi', effect: 'twinkle' }; item.type = 'floor'; }
          if (v === 'garland' && !item.garland) { item.garland = { style: 'swag', lights: 'warm', effect: 'steady' }; item.type = 'strip'; item.length ??= 2.4; }
        },
      };
      const showAs = bind(t('Shown as'), choice([['lamp', t('Lamp')], ['outlet', t('Outlet')], ['tree', t('Christmas tree')], ['garland', t('Garland')]]), { ...look, event: 'change' });
      // A field of the tree's or garland's own settings (`obj` is item.tree or item.garland).
      const sub = (obj, key, fallback) => ({ get: () => obj[key] ?? fallback, set: (v) => { obj[key] = v; } });
      const optSub = (obj, key) => ({ get: () => obj[key] ?? '', set: (v) => { if (v === '' || v == null) delete obj[key]; else obj[key] = v; } });
      if (item.tree) {
        const tr = item.tree;
        nodes.push(section(t('Christmas tree'),
          bind(t('Name'), text(), prop(item, 'name', '')),
          row(bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }), showAs)),
        section(t('Look'),
          row(bind(t('Style'), choice(labelled(TREE_STYLES, TREE_STYLE_LABEL)), { ...sub(tr, 'style', 'classic'), event: 'change' }),
            tr.style === 'spiral' ? null : bind(t('Needles'), choice(labelled(TREE_COLORS, TREE_COLOR_LABEL)), { ...sub(tr, 'color', 'green'), event: 'change' })),
          row(bind(t('Height, m'), number(0.1), { ...sub(tr, 'height', 1.8), parse: parseNum }),
            bind(t('Width, m (auto if empty)'), number(0.1), { ...optSub(tr, 'width'), parse: optNum })),
          row(tr.style === 'spiral' ? null : bind(t('Baubles'), choice(labelled(TREE_ORNAMENTS, ORNAMENT_LABEL)), { ...sub(tr, 'ornaments', 'classic'), event: 'change' }),
            bind(t('On top'), choice(labelled(TREE_TOPPERS, TOPPER_LABEL)), { ...sub(tr, 'topper', 'star'), event: 'change' })),
          bind(t('Presents under the tree'), h('input', { type: 'checkbox' }), {
            get: () => tr.gifts !== false, set: (v) => { if (v) delete tr.gifts; else tr.gifts = false; }, event: 'change',
          })),
        section(t('Lights'),
          row(bind(t('Colour'), choice(labelled(FESTIVE_PALETTES, PALETTE_LABEL)), { ...sub(tr, 'lights', 'multi'), event: 'change' }),
            bind(t('Effect'), choice(labelled(FESTIVE_EFFECTS, EFFECT_LABEL)), { ...sub(tr, 'effect', 'twinkle'), event: 'change' })),
          h('p.note', t('What the lights start with. Change them any time in the tree’s card in the panel. Link the tree to the smart plug its lights are plugged into to switch them for real.'))),
        section(t('Position, m'),
          row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum })),
          bind(t('Rotation, °'), number(15), { ...prop(item, 'rot', 0), parse: parseNum })),
        links.deviceSection(item, 'light', linkHooks));
      } else if (item.garland) {
        const gl = item.garland;
        nodes.push(section(t('Garland'),
          bind(t('Name'), text(), prop(item, 'name', '')),
          row(bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }), showAs)),
        section(t('Look'),
          row(bind(t('Style'), choice(labelled(GARLAND_STYLES, GARLAND_STYLE_LABEL)), { ...sub(gl, 'style', 'swag'), event: 'change' }),
            bind(t('Length, m'), number(0.1), { ...prop(item, 'length', 2.4), parse: parseNum })),
          gl.style === 'curtain' ? bind(t('Drop, m (auto if empty)'), number(0.1), { ...optSub(gl, 'drop'), parse: optNum }) : null,
          bind(t('Height (auto if empty)'), number(), { ...optional(item, 'y'), parse: optNum }),
          h('p.note', t('A garland hangs under the ceiling on the wall of its room nearest to where you put it.'))),
        section(t('Lights'),
          row(bind(t('Colour'), choice(labelled(FESTIVE_PALETTES, PALETTE_LABEL)), { ...sub(gl, 'lights', 'warm'), event: 'change' }),
            bind(t('Effect'), choice(labelled(FESTIVE_EFFECTS, EFFECT_LABEL)), { ...sub(gl, 'effect', 'steady'), event: 'change' }))),
        section(t('Position, m'),
          row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum }))),
        links.deviceSection(item, 'light', linkHooks));
      } else if (item.outlet) {
        nodes.push(section(t('Outlet'),
          bind(t('Name'), text(), prop(item, 'name', '')),
          row(bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }), showAs),
          h('p.note', t('An outlet switches on and off. It sits on the wall of its room nearest to where you put it; choose Lamp to show a lamp plugged into it as a lamp.'))),
        section(t('Position, m'),
          row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum }))),
        links.deviceSection(item, 'light', linkHooks));
      } else nodes.push(section(t('Light'),
        bind(t('Name'), text(), prop(item, 'name', '')),
        row(bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
          bind(t('Fixture'), choice(labelled(LIGHT_KINDS, LIGHT_LABEL)), { ...prop(item, 'type'), event: 'change' })),
        showAs),
      section(t('Position, m'),
        row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum })),
        row(bind(t('Height (auto if empty)'), number(), { ...optional(item, 'y'), parse: optNum }),
          bind(t('Rotation, °'), number(15), { ...prop(item, 'rot', 0), parse: parseNum })),
        ['strip', 'spots'].includes(item.type)
          ? h('div.fields', h('button.btn', { onclick: () => rotate(90) }, icon('rotateCw', 14, 2.2), t('Turn 90°')))
          : null,
        item.type === 'strip' ? bind(t('Strip length, m'), number(0.1), { ...prop(item, 'length', 1), parse: parseNum }) : null),
      section(t('What it can do'),
        h('div.checks',
          bind(t('Dimming'), h('input', { type: 'checkbox' }), { ...cap('brightness'), event: 'change' }),
          bind(t('White temperature'), h('input', { type: 'checkbox' }), { ...cap('temp'), event: 'change' }),
          bind(t('Colour'), h('input', { type: 'checkbox' }), { ...cap('color'), event: 'change' })),
        h('p.note', t('Leave all three off for a lamp on a plain smart plug: it is then a simple on/off switch.'))),
      links.deviceSection(item, 'light', linkHooks));
    } else if (kind === 'ac') {
      head(item.name || item.id, t('id: {id}', { id: item.id }));
      nodes.push(section(t('Air conditioner'),
        bind(t('Name'), text(), prop(item, 'name', '')),
        row(bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
          bind(t('Mounted on wall'), choice(labelled(WALLS, WALL_LABEL)), { ...prop(item, 'wall', 'north'), event: 'change' }))),
      section(t('Position, m'),
        row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum })),
        row(bind(t('Height'), number(), { ...prop(item, 'y', 2.2), parse: parseNum }),
          bind(t('Min / max °C'), text(), {
            get: () => `${item.min ?? 16}-${item.max ?? 30}`,
            set: ([a, b]) => { item.min = a; item.max = b; },
            parse: (v) => { const m = /^(\d+)\s*-\s*(\d+)$/.exec(v.trim()); return m && +m[1] < +m[2] ? [+m[1], +m[2]] : undefined; },
          })),
        h('p.note', t('Dragging the unit on the plan snaps it to the nearest wall of its room.'))),
      links.deviceSection(item, 'ac', linkHooks),
      links.sensorSection(item, linkHooks));
    } else if (kind === 'camera') {
      head(item.name || item.id, t('id: {id}', { id: item.id }));
      nodes.push(section(t('Camera'),
        bind(t('Name'), text(), prop(item, 'name', '')),
        row(bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
          bind(t('Mounted on wall'), choice(labelled(WALLS, WALL_LABEL)), { ...prop(item, 'wall', 'north'), event: 'change' }))),
      section(t('Position, m'),
        row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum })),
        row(bind(t('Height (auto if empty)'), number(), { ...optional(item, 'y'), parse: optNum }),
          bind(t('Angle of view, °'), number(5), { ...prop(item, 'fov', 78), parse: parseNum })),
        row(bind(t('Turn, °'), number(5), { ...prop(item, 'aim', 0), parse: parseNum }),
          bind(t('Tilt down, °'), number(5), { ...prop(item, 'tilt', 28), parse: parseNum })),
        h('p.note', t('Dragging the camera on the plan snaps it to the nearest wall of its room. Turn it left (+) or right (−) to aim it where you want.'))),
      links.cameraSection(item, linkHooks));
    } else if (kind === 'vacuum') {
      head(item.name || item.id, t('id: {id}', { id: item.id }));
      nodes.push(section(t('Robot vacuum'),
        bind(t('Name'), text(), prop(item, 'name', '')),
        bind(t('Dock in room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
        h('p.note', t('Put the dot where its dock stands: it snaps to the nearest wall of its room. It cleans the rooms of its floor and drives through the doors between them.'))),
      section(t('Position, m'),
        row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum }))),
      links.deviceSection(item, 'vacuum', linkHooks));
    } else if (kind === 'tv') {
      head(item.name || item.id, t('id: {id}', { id: item.id }));
      nodes.push(section(t('TV'),
        bind(t('Name'), text(), prop(item, 'name', '')),
        bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
        bind(t('Stands'), choice([['stand', t('On a TV cabinet')], ['wall', t('On the wall')]]),
          { get: () => (item.wall ? 'wall' : 'stand'), set: (v) => { if (v === 'wall') item.wall = true; else delete item.wall; }, event: 'change' }),
        row(bind(t('Screen width, m'), number(0.05), { ...prop(item, 'width', 1.22), parse: parseNum }),
          bind(t('Rotation, °'), number(15), { ...prop(item, 'rot', 0), parse: parseNum })),
        h('p.note', t('A 55-inch screen is 1.22 m wide, a 65-inch one 1.43 m. The short line on the plan is its screen; rotation 0° faces south.'))),
      section(t('Position, m'),
        row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum })),
        h('div.fields', h('button.btn', { onclick: () => rotate(90) }, icon('rotateCw', 14, 2.2), t('Turn 90°')))),
      links.tvSection(item, linkHooks), links.irKeysSection(item, linkHooks));
    } else if (kind === 'furniture') {
      const stairs = item.type === 'stairs';
      head(label(FURNITURE_LABEL, item.type), stairs ? t('Up to the floor above') : t('Decoration only'));
      if (item.type === 'tv') {
        nodes.push(section(t('A real TV?'),
          h('p.note', t('Make it a TV you can switch on, turn up and change the channel of from the panel: a demo one, or your real TV once it is linked.')),
          h('button.btn.wide.primary', { onclick: () => {
            snapshot();
            const from = doc.furniture.splice(sel.index, 1)[0];
            sel = { kind: 'home' };
            add('tv', { from });
          } }, icon('tv', 14), t('Make it a smart TV'))));
      }
      nodes.push(section(t('Furniture'),
        bind(t('Type'), groupedChoice(FURNITURE_GROUPS.map(([name, types]) => [t(name),
          labelled(types.filter((type) => FURNITURE_TYPES.includes(type)), FURNITURE_LABEL)])), { ...prop(item, 'type'), event: 'change' }),
        row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum })),
        row(bind(t('Rotation, °'), number(15), { ...prop(item, 'rot', 0), parse: parseNum }),
          bind(item.type === 'bathtub' ? t('Length, m') : t('Width, m'), number(0.1), { ...optional(item, 'width'), parse: optNum })),
        stairs ? bind(t('Length, m'), number(0.1), { ...optional(item, 'depth'), parse: optNum }) : colorField(t('Colour (hex, optional)'), item),
        h('div.fields',
          h('button.btn', { onclick: () => rotate(90) }, icon('rotateCw', 14, 2.2), t('Turn 90°')),
          h('button.btn', { onclick: duplicate }, icon('duplicate', 14, 2.2), t('Duplicate'))),
        h('p.note', stairs ? t('Stairs climb in the direction of the arrow and reach the floor above; the floor above shows them faintly, to line its landing up.')
          : item.type === 'bathtub' ? t('Length is the long side of the tub; empty is 1.7 m. Turn it 90° to run it along a side wall.')
          : t('The short line on the plan marks the front. Rotation 0° faces south (towards the bottom of the plan).'))));
      if (item.type === 'diningSet' || item.type === 'island') {
        const key = item.type === 'diningSet' ? 'chairs' : 'stools';
        const perSide = () => item.type === 'diningSet' ? Math.ceil((item.chairs ?? 6) / 2) : (item.stools ?? 3);
        nodes.push(section(t(item.type === 'diningSet' ? 'Dining table' : 'Kitchen island'),
          bind(t(item.type === 'diningSet' ? 'Chairs' : 'Stools'), number(1), {
            get: () => item[key] ?? (key === 'chairs' ? 6 : 3),
            set: (v) => {
              const n = Math.max(0, Math.round(parseNum(v) || 0));
              item[key] = n;
              item.width = Math.round(Math.max(0.9, perSide() * 0.6) * 10) / 10;
            },
            parse: parseNum,
          }),
          h('p.note', t('Width follows the seats: about 0.6 m each. Adjust it afterwards if your table differs.'))));
      }
      if (item.type === 'tvBench') {
        nodes.push(section(t('TV bench'),
          bind(t('Colour'), choice([
            ['#f2f1ed', t('White')], ['#3a2e28', t('Black-brown')], ['#6b4a35', t('Walnut effect')],
            ['#c8a87e', t('Oak effect')], ['#8a8d91', t('Grey')],
          ]), { get: () => item.color || '#f2f1ed', set: (v) => { item.color = v; }, event: 'change' }),
          bind(t('Mounting'), choice([['legs', t('Legs')], ['wall', t('Wall-mounted')]]), {
            get: () => item.mount || 'legs',
            set: (v) => { if (v === 'legs') delete item.mount; else item.mount = v; },
            event: 'change',
          }),
          bind(t('Fronts'), choice([['doors', t('Doors')], ['drawers', t('Drawers')], ['open', t('Open shelves')]]), {
            get: () => item.fronts || 'doors',
            set: (v) => { if (v === 'doors') delete item.fronts; else item.fronts = v; },
            event: 'change',
          }),
          bind(t('Modules'), number(1), {
            get: () => item.modules ?? '',
            set: (v) => {
              const n = Math.round(parseNum(v));
              if (!n) delete item.modules; else item.modules = Math.max(1, Math.min(6, n));
            },
            parse: parseNum,
          }),
          h('p.note', t('BESTÅ-style: one module per 0.6 m if Modules is empty. Any other colour can be set with the colour picker above.'))));
      }
      if (item.type === 'desk') {
        nodes.push(section(t('Desk'),
          bind(t('Screen'), h('input', { type: 'checkbox' }), {
            get: () => item.screen !== false,
            set: (v) => { if (v) delete item.screen; else item.screen = false; },
            event: 'change',
          }),
          bind(t('Chair'), choice([['normal', t('Normal chair')], ['office', t('Office chair')]]), {
            get: () => item.chairType || 'normal',
            set: (v) => { if (v === 'normal') delete item.chairType; else item.chairType = v; },
            event: 'change',
          })));
      }
      if (item.type === 'macbook' || item.type === 'pc') {
        if (!item.id) item.id = uniqueId(item.type);
        nodes.push(section(t('Computer'),
          bind(t('Name'), text(), prop(item, 'name', '')),
          bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
          bind(t('Height above floor, m'), number(0.05), {
            get: () => item.y ?? 0.76,
            set: (v) => { const n = optNum(v); if (n === undefined) delete item.y; else item.y = n; },
          }),
          h('p.note', t('On a desk the height is about 0.76 m, on a dresser about 0.84 m. Link it to a computer found on the network to see whether it is awake.'))));
        nodes.push(links.deviceSection(item, 'computer', linkHooks));
      }
      if (['ps4', 'ps5', 'switch'].includes(item.type)) {
        if (!item.id) item.id = uniqueId(item.type);
        nodes.push(section(t('Game console'),
          bind(t('Name'), text(), prop(item, 'name', '')),
          bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
          bind(t('Height above floor, m'), number(0.05), {
            get: () => item.y ?? 0.45,
            set: (v) => { const n = optNum(v); if (n === undefined) delete item.y; else item.y = n; },
          }),
          item.type === 'ps5' ? bind(t('Position'), choice([['vertical', t('Standing')], ['horizontal', t('Lying down')]]), {
            get: () => item.orientation || 'vertical',
            set: (v) => { if (v === 'vertical') delete item.orientation; else item.orientation = v; },
            event: 'change',
          }) : null,
          bind(t('Manual address (IP)'), text(), {
            get: () => item.host || '',
            set: (v) => {
              const host = String(v || '').trim();
              if (host) { item.host = host; item.link = { service: 'consoles', id: host }; }
              else { delete item.host; if (/^\d+\.\d+\.\d+\.\d+$/.test(item.link?.id || '')) delete item.link; }
            },
          }),
          h('p.note', t('On a TV bench the height is about 0.45 m. A PlayStation is found on the network by itself and reports whether it is on or in rest mode. A Switch announces nothing: give it a manual address and it is detected by presence only.'))));
        nodes.push(links.deviceSection(item, 'console', linkHooks));
      }
      if (['nestMini', 'googleHome', 'echoDot', 'echoShow', 'homepod', 'homepodMini', 'soundbar'].includes(item.type)) {
        if (!item.id) item.id = uniqueId(item.type);
        nodes.push(section(t('Speaker'),
          bind(t('Name'), text(), prop(item, 'name', '')),
          bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
          bind(t('Height above floor, m'), number(0.05), {
            get: () => item.y ?? 0,
            set: (v) => { const n = optNum(v); if (n === undefined) delete item.y; else item.y = n; },
          }),
          item.type === 'homepodMini' ? bind(t('Colour'), choice([
            ['#f2f1ed', t('White')], ['#2e2f33', t('Midnight')], ['#f5c518', t('Yellow')],
            ['#f97316', t('Orange')], ['#2563eb', t('Blue')],
          ]), { get: () => item.color || '#f2f1ed', set: (v) => { item.color = v; }, event: 'change' }) : null,
          h('p.note', t('On a counter or sideboard the height is about 0.9 m; a soundbar under the TV about 0.45 m. Link it to a speaker from Home Assistant to see and control what is playing.'))));
        nodes.push(links.deviceSection(item, 'speaker', linkHooks));
      }
      if (item.type === 'kitchen') {
        const slot = (type, labelText) => {
          const cur = () => (item.appliances || []).find((a) => a.type === type);
          return row(
            bind(labelText, h('input', { type: 'checkbox' }), {
              get: () => Boolean(cur()),
              set: (v) => {
                item.appliances = (item.appliances || []).filter((a) => a.type !== type);
                if (v) item.appliances.push({ type, at: 0 });
                if (!item.appliances.length) delete item.appliances;
              },
              event: 'change',
            }),
            bind(t('From left, m'), number(0.1), {
              get: () => cur()?.at ?? 0,
              set: (v) => { const c = cur(); if (c) c.at = parseNum(v); },
              parse: parseNum,
            }));
        };
        nodes.push(section(t('Kitchen units'),
          bind(t('Wall cabinets'), h('input', { type: 'checkbox' }), {
            get: () => item.upper !== false,
            set: (v) => { if (v) delete item.upper; else item.upper = false; },
            event: 'change',
          }),
          slot('hob', t('Hob')), slot('oven', t('Oven')), slot('sink', t('Sink')), slot('washer', t('Washing machine')), slot('dishwasher', t('Dishwasher')),
          bind(t('Extractor hood over the hob'), h('input', { type: 'checkbox' }), {
            get: () => item.hood !== false && (item.appliances || []).find((a) => a.type === 'hob')?.hood !== false,
            set: (v) => { if (v) delete item.hood; else item.hood = false; const hob = (item.appliances || []).find((a) => a.type === 'hob'); if (hob) { if (v) delete hob.hood; else hob.hood = false; } },
            event: 'change',
          }),
          h('p.note', t('Built-in appliances slot into the run; position is metres from its left end.'))));
      }
      if (item.type === 'builtInWardrobe') {
        nodes.push(section(t('Built-in wardrobe'),
          row(bind(t('Height, m'), number(0.05), { ...optional(item, 'height'), parse: optNum }),
            bind(t('Depth, m'), number(0.05), { ...optional(item, 'depth'), parse: optNum })),
          row(bind(t('Doors'), number(1), { ...optional(item, 'doors'), parse: optNum }),
            bind(t('Style'), choice([['hinged', t('Hinged')], ['sliding', t('Sliding')]]), {
              get: () => item.style || 'hinged',
              set: (v) => { if (v === 'hinged') delete item.style; else item.style = v; },
              event: 'change',
            })),
          h('p.note', t('Floor to ceiling and flush with the wall: put its back on the wall line and turn the front into the room. Empty height is 2.6 m, empty depth 0.6 m.'))));
      }
      if (['microwave', 'coffeeMaker', 'coffeeMakerAuto', 'waterHeater'].includes(item.type)) {
        if (!item.id) item.id = uniqueId(item.type);
        nodes.push(section(t('Smart appliance'),
          bind(t('Smart (switchable)'), h('input', { type: 'checkbox' }), {
            get: () => item.smart === true,
            set: (v) => { if (v) item.smart = true; else { delete item.smart; delete item.link; } },
            event: 'change',
          }),
          item.smart ? bind(t('Name'), text(), prop(item, 'name', '')) : null,
          item.smart ? bind(t('Room'), choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }) : null,
          bind(t('Height above floor, m'), number(0.05), {
            get: () => item.y ?? ({ microwave: 0.9, coffeeMaker: 0.9, coffeeMakerAuto: 0.9, waterHeater: 1.25 }[item.type] ?? ''),
            set: (v) => { const n = optNum(v); if (n === undefined) delete item.y; else item.y = n; },
          }),
          h('p.note', t('On a kitchen counter the height is about 0.9 m; a water heater hangs at about 1.25 m. Link a real switch below, or leave it simulated.'))));
        if (item.smart) nodes.push(links.deviceSection(item, 'light', linkHooks));
      }
    } else if (kind === 'opening') {
      if (!item.id && item.type !== 'open') item.id = uniqueId(item.type === 'window' ? 'window' : item.type === 'railing' ? 'railing' : 'door');
      head(item.name || label(OPENING_LABEL, item.type || 'door'),
        item.type === 'railing' ? t('A railing in place of the wall') : t('A gap or a window in a wall'));
      nodes.push(section(t('Opening'),
        item.type !== 'open' ? bind(t('Name'), text(), prop(item, 'name', '')) : null,
        row(bind(t('Type'), choice(labelled(['door', 'open', 'window', 'railing'], OPENING_LABEL)), { ...prop(item, 'type', 'door'), event: 'change' }),
          item.type !== 'open'
            ? bind(t('Room'), choice([['', t('Automatic')], ...doc.rooms.map((r) => [r.id, r.name || r.id])]),
              { get: () => item.room || '', set: (v) => { if (v) item.room = v; else delete item.room; }, event: 'change' })
            : null),
        row(bind(t('From X'), number(), { ...at(item, 'from', 0), parse: parseNum }), bind(t('From Z'), number(), { ...at(item, 'from', 1), parse: parseNum })),
        row(bind(t('To X'), number(), { ...at(item, 'to', 0), parse: parseNum }), bind(t('To Z'), number(), { ...at(item, 'to', 1), parse: parseNum })),
        item.type === 'railing' ? row(bind(t('Height, m'), number(0.05), { ...prop(item, 'height', 1.05), parse: parseNum }),
          colorField(t('Colour (hex, optional)'), item)) : null,
        item.type === 'window' ? row(bind(t('Sill, m'), number(), { ...prop(item, 'sill', 0.85), parse: parseNum }),
          bind(t('Head, m'), number(), { ...prop(item, 'head', 2.1), parse: parseNum })) : null,
        item.type === 'door' ? row(
          bind(t('Door'), choice([['1', t('Single')], ['2', t('Double')]]), {
            get: () => String(item.panes === 2 ? 2 : 1),
            set: (v) => { if (v === '2') item.panes = 2; else { delete item.panes; delete item.link2; } },
            event: 'change',
          }),
          bind(t('Glass'), h('input', { type: 'checkbox' }), {
            get: () => item.glass === true,
            set: (v) => {
              if (v) item.glass = true;
              else { delete item.glass; delete item.blinds; delete item.blind; delete item.blindLink; delete item.blindLink2; }
            },
            event: 'change',
          })) : null,
        item.type === 'door' ? colorField(t('Door colour (hex, optional)'), item, 'color', '#a9744f') : null,
        item.type === 'door' && item.glass === true ? bind(t('Blinds'),
          choice(item.panes === 2
            ? [['0', t('None')], ['1', t('One blind')], ['2', t('Two blinds')]]
            : [['0', t('None')], ['1', t('One blind')]]), {
            get: () => String(item.blinds === 2 ? 2 : item.blinds === 1 || item.blind === true ? 1 : 0),
            set: (v) => {
              delete item.blind;
              if (v === '0') { delete item.blinds; delete item.blindLink; delete item.blindLink2; }
              else if (v === '1') { item.blinds = 1; delete item.blindLink2; }
              else item.blinds = 2;
            },
            event: 'change',
          }) : null,
        item.type === 'window' ? row(
          bind(t('Window'), choice([['1', t('Single')], ['2', t('Double')]]), {
            get: () => String(item.panes === 2 ? 2 : 1),
            set: (v) => { if (v === '2') item.panes = 2; else { delete item.panes; delete item.link2; } },
            event: 'change',
          }),
          bind(t('Blinds'), choice([['0', t('None')], ['1', t('One blind')], ['2', t('Two blinds')]]), {
            get: () => String(item.blinds === 2 ? 2 : item.blinds === 1 || item.blind === true ? 1 : 0),
            set: (v) => {
              delete item.blind;
              if (v === '0') { delete item.blinds; delete item.blindLink; delete item.blindLink2; }
              else if (v === '1') { item.blinds = 1; delete item.blindLink2; }
              else item.blinds = 2;
            },
            event: 'change',
          })) : null,
        h('p.note', `${isPhone
          ? t('Drag it along a wall. To turn it, drag it onto a wall that runs the other way: it snaps to that wall and turns with it. Drag the dots at its ends to make it wider.')
          : t('Drag it along a wall. To turn it, drag it onto a wall that runs the other way: it snaps to that wall and turns with it (hold ⌥ not to snap). Drag the dots at its ends to make it wider.')} ${
          t('Windows only show on the far walls; the walls facing the camera are cut away.')}`)),
        item.type === 'door' || item.type === 'window' ? links.openingSection(item, linkHooks) : null);
    } else if (kind === 'scene') {
      head(item.name || item.id, t('id: {id}', { id: item.id }));
      item.lights ||= {};
      const rule = (id) => ({
        get: () => (item.lights[id]?.on === true ? 'on' : item.lights[id]?.on === false ? 'off' : ''),
        set: (v) => {
          if (v === '') delete item.lights[id];
          else item.lights[id] = { ...(item.lights[id] || {}), on: v === 'on' };
        },
      });
      const tri = () => choice([['', t('Leave as is')], ['on', t('On')], ['off', t('Off')]]);
      nodes.push(section(t('Scene'),
        row(bind(t('Name'), text(), prop(item, 'name', '')), bind(t('Icon'), choice(labelled(SCENE_ICONS, ICON_LABEL)), { ...prop(item, 'icon', 'sun'), event: 'change' })),
        bind(t('On/off button'), h('input', { type: 'checkbox' }), {
          get: () => item.toggle === true,
          set: (v) => { if (v) item.toggle = true; else delete item.toggle; },
          event: 'change',
        }),
        h('p.note', item.toggle
          ? t('A tap turns on the lights set to On; the next tap, while any of them is on, turns them off again.')
          : t('Tick it for a room button: one tap on, the next tap off.'))),
      section(t('Lights'),
        bind(t('All lights (default)'), tri(), { ...rule('*'), event: 'change' }),
        doc.lights.map((l) => bind(`${l.name} · ${roomName(l.room)}`, tri(), { ...rule(l.id), event: 'change' })),
        h('p.note', t('Brightness, temperature and colour per light are kept from the plan file; edit them there for fine control.'))),
      section(t('Air conditioners'),
        bind(t('All ACs'), choice([['', t('Leave as is')], ['off', t('Turn off')], ['on', t('Turn on')]]), {
          get: () => (item.acs?.['*']?.on === true ? 'on' : item.acs?.['*']?.on === false ? 'off' : ''),
          set: (v) => { item.acs ||= {}; if (v === '') delete item.acs['*']; else item.acs['*'] = { on: v === 'on' }; },
          event: 'change',
        })));
    }
    const key = `${sel.kind}:${sel.index ?? sel.service ?? sel.id ?? ''}`;
    const same = key === inspector.dataset.key;
    const top = same ? inspector.scrollTop : 0;
    // A refresh of the same screen (devices arriving) keeps the field being typed in.
    const fields = () => [...inspector.querySelectorAll('input, select, textarea')];
    const focused = same ? fields().indexOf(document.activeElement) : -1;
    const caret = focused >= 0 ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    inspector.dataset.key = key;
    inspector.replaceChildren(...nodes.flat(2).filter(Boolean));
    inspector.scrollTop = top;
    if (focused >= 0) {
      const el = fields()[focused];
      el?.focus();
      try { if (caret?.[0] != null) el.setSelectionRange(caret[0], caret[1]); } catch { /* not a text field */ }
    }
  }

  /* ---------- Smart Life ---------- */

  let loginTimer = 0;
  function stopLoginPolling() { clearInterval(loginTimer); loginTimer = 0; }

  async function fetchDevices() {
    tuya.busy = true; tuya.error = null;
    if (sel.kind === 'service') renderInspector();
    try {
      tuya.devices = (await call('tuya.devices')).devices;
    } catch (e) {
      tuya.error = e.message;
      tuya.devices = null;
    }
    tuya.busy = false;
    renderSidebar();
    if (sel.kind === 'service') renderInspector();
  }

  function deviceList() {
    if (tuya.busy) return h('p.note', t('Talking to Smart Life…'));
    if (tuya.error) return h('p.note.bad', tuya.error);
    if (!tuya.devices) return null;
    if (!tuya.devices.length) return h('p.note.bad', t('Connected, but this account has no devices yet.'));
    const used = new Map([...doc.lights, ...doc.acs].filter((d) => d.tuya?.deviceId).map((d) => [d.tuya.deviceId, d.name]));
    return h('div.devices-list', h('h3', tn(tuya.devices.length, '{n} device in your account', '{n} devices in your account')), tuya.devices.map((d) => h('div.device',
      h(`span.dot${d.online ? '.on' : ''}`),
      h('div', h('b', d.name), h('span', `${d.product || d.category || t('device')} · ${d.codes.join(', ') || t('no functions reported')}`)),
      used.has(d.id) ? h('span.pill.on', used.get(d.id)) : null)));
  }

  function tuyaPanel() {
    const nodes = [];
    if (!isNative) nodes.push(h('p.note.bad', t('Connecting works inside the House Control app (this is the browser preview).')));

    // Smart Life stopped taking the stored sign-in: nothing reaches the devices until a new
    // QR login, which keeps the plan and its links (the User Code is already filled in).
    const expired = tuya.account.connected && tuya.account.expired;
    if (expired) {
      nodes.push(h('div.notice.bad',
        icon('alert', 18, 2.2),
        h('div', h('b', t('Sign-in expired')),
          h('span', t('Smart Life no longer accepts this Mac’s sign-in, so lights and air conditioners can’t be switched. Show a new QR code and scan it with the Smart Life app; your floor plan and links stay as they are.')))));
    }
    if (tuya.account.connected && !expired) {
      nodes.push(section(t('Smart Life account'),
        h('div.device', h('span.dot.on'), h('div', h('b', tuya.account.account || t('Signed in')), h('span', t('User Code {code}', { code: tuya.account.userCode })))),
        h('div.fields',
          h('button.btn', { onclick: fetchDevices }, t('Refresh devices')),
          h('button.btn', { onclick: async () => {
            stopLoginPolling();
            tuya.account = await call('smartlife.signOut');
            tuya.devices = null; tuya.qr = null;
            renderSidebar(); renderInspector();
            smartLifeChanged();
          } }, t('Sign out'))),
        h('p.note', t('Pick a lamp or an AC on the plan, choose its device under “Smart Life device”, then press “Save & apply”.'))),
      deviceList());
      if (!tuya.devices && !tuya.busy && !tuya.error && isNative) setTimeout(fetchDevices, 0);
    } else {
      const codeInput = text();
      codeInput.value = tuya.account.userCode || '';
      codeInput.placeholder = t('e.g. {example}', { example: 'aB12cD3' });
      const message = h('p.note');
      const qrBox = h('div.qr');
      const start = async () => {
        stopLoginPolling();
        message.className = 'note';
        message.textContent = t('Requesting a login code…');
        qrBox.replaceChildren();
        try {
          const userCode = codeInput.value.trim();
          const { token, qr } = await call('smartlife.begin', { userCode });
          qrBox.replaceChildren(h('img', { src: qr, alt: t('Smart Life login QR code'), width: 220, height: 220 }));
          message.textContent = t('Scan this code with the Smart Life app (the scan icon on the Home tab) and confirm the login. Waiting…');
          let tries = 0;
          loginTimer = setInterval(async () => {
            if (++tries > 90) { stopLoginPolling(); message.className = 'note bad'; message.textContent = t('The code expired. Press “Show QR code” again.'); return; }
            const r = await call('smartlife.poll', { token, userCode }).catch(() => null);
            if (!r?.connected) return;
            stopLoginPolling();
            tuya.account = r.info;
            renderSidebar();
            renderInspector();
            smartLifeChanged();
          }, 2000);
        } catch (e) {
          message.className = 'note bad';
          message.textContent = e.message;
        }
      };
      nodes.push(section(t('Sign in with the Smart Life app'),
        h('ol.steps',
          h('li', t('In the Smart Life app open Me → ⚙ Settings → Account and Security and copy the User Code at the bottom.')),
          h('li', t('Type it here and press “Show QR code”.')),
          h('li', t('Scan the code with the Smart Life app and confirm.'))),
        h('label.field', h('span', t('User Code')), codeInput),
        h('button.btn.primary.wide', { onclick: start, disabled: !isNative }, t('Show QR code')),
        qrBox, message,
        h('p.note', t('Free and needs no Tuya developer account: this is the same sign-in the Home Assistant integration uses. The session is stored only on this Mac.'))));
    }

    // The developer-project route stays available for those who already have one.
    const idInput = text();
    idInput.value = tuya.info.accessId || '';
    idInput.placeholder = t('Access ID / Client ID');
    const secretInput = h('input', { type: 'password', autocomplete: 'off' });
    secretInput.placeholder = tuya.info.hasSecret ? `•••••••• ${t('(saved — leave empty to keep)')}` : t('Access Secret / Client Secret');
    const region = choice(REGIONS.map(([id, label]) => [id, `${label} (${id})`]));
    region.value = tuya.info.region || 'eu';
    const saveCloud = async () => {
      try {
        tuya.info = await call('tuya.save', { accessId: idInput.value, accessSecret: secretInput.value, region: region.value });
        renderSidebar();
        smartLifeChanged();
        if (tuya.info.configured) await fetchDevices(); else renderInspector();
      } catch (e) { toast(e.message, true); }
    };
    nodes.push(h('details.advanced', h('summary', t('Advanced: Tuya Cloud project instead')),
      h('p.note', t('Only if you already have a project on platform.tuya.com with your app account linked. The QR sign-in above takes priority when both are set.')),
      h('label.field', h('span', t('Access ID')), idInput),
      h('label.field', h('span', t('Access Secret')), secretInput),
      h('label.field', h('span', t('Data center')), region),
      h('button.btn.wide', { onclick: saveCloud, disabled: !isNative }, t('Save & fetch devices')),
      tuya.account.connected && !expired ? null : deviceList()));
    return nodes;
  }

  /* ---------- file actions ---------- */

  async function save() {
    if (!valid) return;
    if (!isNative) {
      download();
      toast(t('Browser preview: the plan was downloaded instead of applied'));
      return;
    }
    try {
      const sent = JSON.stringify(doc);
      await call('savePlan', { config: withCabinets(doc) });
      saved = sent;
      setDirty(JSON.stringify(doc) !== saved);
      validate();
      haptic('success');
      toast(isPhone || isBridge ? t('Saved') : t('Saved — the menu bar panel now shows this home'));
    } catch (e) {
      toast(e.message, true);
    }
  }

  function download() {
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(withCabinets(doc), null, 2)], { type: 'application/json' })), download: `${slug(doc.name)}.json` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async function exportPlan() {
    if (!isNativeShell) { download(); return; }
    try {
      const r = await call('exportPlan', { config: withCabinets(doc) });
      if (r.ok) toast(t('Plan exported'));
    } catch (e) { toast(e.message, true); }
  }

  async function importPlan() {
    const load = (json) => {
      try {
        normalize(structuredClone(json));
      } catch (e) {
        toast(t('Not a valid plan: {error}', { error: e.message }), true);
        return;
      }
      snapshot();
      doc = prepareDoc(json);
      nameInput.value = doc.name || t('Home');
      sel = { kind: 'home' };
      checkLevel();
      view = null;
      touch();
      toast(t('Plan imported — review it and press “Save & apply”'));
    };
    if (isNativeShell) {
      try {
        const r = await call('importPlan');
        if (r.config) load(r.config);
      } catch (e) { toast(e.message, true); }
      return;
    }
    const input = h('input', { type: 'file', accept: 'application/json,.json' });
    input.addEventListener('change', async () => {
      try {
        const file = input.files[0];
        const text = await file.text().catch(() => new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsText(file);
        }));
        load(JSON.parse(text));
      } catch (e) { toast(t('Could not read the file: {error}', { error: e.message }), true); }
    });
    input.click();
  }

  /* ---------- keyboard ---------- */

  window.addEventListener('keydown', (ev) => {
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '');
    const cmd = ev.metaKey || ev.ctrlKey;
    const key = ev.key.toLowerCase();
    if (cmd && key === 'z' && !typing) {
      ev.preventDefault();
      if (ev.shiftKey) stepHistory(redo, undo); else stepHistory(undo, redo);
    } else if (cmd && key === 's') {
      ev.preventDefault();
      save();
    } else if (typing) {
      // the field gets the key
    } else if (cmd && key === 'd') {
      ev.preventDefault();
      duplicate();
    } else if (cmd && (key === '0' || key === '=' || key === '+' || key === '-')) {
      ev.preventDefault();
      if (key === '0') reveal(); else zoomBy(key === '-' ? 1 / 1.35 : 1.35);
    } else if (ev.code === 'Space' && !isPhone) {
      ev.preventDefault();
      spaceHeld = true;
      plan.classList.add('can-pan');
    } else if (ev.key === 'Escape') {
      if (desktopDialog && !desktopDialog.hidden) { hideDesktopDialog(); return; }
      if (mergeFrom !== null) { mergeFrom = null; renderPlan(); renderMergeBar(); return; }
      if (sel.kind !== 'home') select({ kind: 'home' });
    } else if (key === 'r' && !cmd) {
      rotate(ev.shiftKey ? 15 : 90);
    } else if (ev.key === 'PageUp' || ev.key === 'PageDown') {
      ev.preventDefault();
      const list = levelList();
      const next = list[list.findIndex((l) => l.id === level) + (ev.key === 'PageUp' ? 1 : -1)];
      if (next) setLevel(next.id);
    } else if ((ev.key === 'Backspace' || ev.key === 'Delete') && sel.kind === 'room' && sel.vertex != null) {
      ev.preventDefault();
      removeVertex(sel.index, sel.vertex);
    } else if ((ev.key === 'Backspace' || ev.key === 'Delete') && sel.index != null && sel.kind !== 'rooms') {
      ev.preventDefault();
      remove(sel.kind, sel.index);
    } else if (ev.key.startsWith('Arrow') && sel.index != null && sel.kind !== 'rooms') {
      const item = doc[KEYS[sel.kind]][sel.index];
      const targets = item.from ? [item.from, item.to] : [item.pos || item.rect].filter(Boolean);
      if (sel.kind === 'room' && Array.isArray(item.rects)) targets.push(...item.rects);
      if (sel.kind === 'room' && isPolyRoom(item)) {
        // Arrows move the selected point, or the whole room with all its points.
        ev.preventDefault();
        const stepSize = ev.shiftKey ? 0.5 : 0.05;
        const dx = ev.key === 'ArrowLeft' ? -stepSize : ev.key === 'ArrowRight' ? stepSize : 0;
        const dz = ev.key === 'ArrowUp' ? -stepSize : ev.key === 'ArrowDown' ? stepSize : 0;
        if (sel.vertex != null && item.poly[sel.vertex]) {
          const captured = captureOpenings(item);
          const at = item.poly[sel.vertex];
          const next = moveVertex(item.poly, sel.vertex, [fix(at[0] + dx), fix(at[1] + dz)]);
          if (!next) return;
          snapshot(`vertex${sel.index}:${sel.vertex}`);
          item.poly = next;
          item.rect = polyBounds(next);
          applyOpenings(captured, ({ edge: e, t: t2 }) => pointOnSide(next, e, t2));
        } else {
          snapshot(`nudge${sel.kind}${sel.index}`);
          item.poly = item.poly.map(([x, z]) => [fix(x + dx), fix(z + dz)]);
          item.rect = polyBounds(item.poly);
        }
        touch();
        return;
      }
      if (!targets.length) return;
      ev.preventDefault();
      const stepSize = ev.shiftKey ? 0.5 : 0.05;
      snapshot(`nudge${sel.kind}${sel.index}`);
      for (const target of targets) {
        if (ev.key === 'ArrowLeft') target[0] = fix(target[0] - stepSize);
        if (ev.key === 'ArrowRight') target[0] = fix(target[0] + stepSize);
        if (ev.key === 'ArrowUp') target[1] = fix(target[1] - stepSize);
        if (ev.key === 'ArrowDown') target[1] = fix(target[1] + stepSize);
      }
      touch();
    }
  });

  /* ---------- iPhone ---------- */

  // The plan fills the screen; a bar on top (close, name, undo, save), tools at the bottom
  // (add, items, 3D, home) and the inspector as a sheet that rises when something is picked.
  function buildPhoneLayout() {
    const canvas = h('main.canvas');
    const sheet = h('section.p-sheet', { 'aria-label': t('Details') });
    const grip = h('div.p-grip', { role: 'button', 'aria-label': t('Resize details') }, h('span'));
    const scrim = h('div.p-scrim');
    const listSheet = h('section.p-modal', { 'aria-label': t('Items') });
    const addSheet = h('section.p-modal.p-add', { 'aria-label': t('Add') });
    const confirmSheet = h('section.p-modal.p-confirm', { 'aria-label': t('Unsaved changes') });
    const undoBtn = h('button.p-icon', { 'aria-label': t('Undo'), onclick: () => { stepHistory(undo, redo); haptic('light'); } }, icon('undo', 19, 2.1));
    const redoBtn = h('button.p-icon', { 'aria-label': t('Redo'), onclick: () => { stepHistory(redo, undo); haptic('light'); } }, icon('redo', 19, 2.1));
    const doneBtn = h('button.p-save', { onclick: () => (dirty ? save() : close()) });
    const issue = h('div.p-issue');
    const fitBtn = h('button.p-float', { 'aria-label': t('Show the whole floor'), onclick: () => { reveal(); haptic('light'); } }, icon('fit', 18, 2));
    const tool = (name, text, onclick) => h('button.p-tool', { onclick }, icon(name, 22, 1.9), h('span', text));
    const view3d = tool('box', t('3D'), () => setShow3D(!ui.show3D));
    const tools = h('nav.p-tools',
      tool('plus', t('Add'), () => openModal(addSheet)),
      tool('list', t('Items'), () => openModal(listSheet)),
      view3d,
      tool('home', t('Home'), () => { select({ kind: 'home' }); setSheet('full'); }));

    nameInput.setAttribute('enterkeyhint', 'done');
    nameInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') nameInput.blur(); });
    sidebar.classList.add('p-list');
    listSheet.append(h('div.p-modal-head', h('b', t('Items')), h('button.p-text', { onclick: closeModals }, t('Done'))), sidebar);
    const addables = [
      ...addable(),
      ['level', 'layers', t('Floor'), () => addLevel()],
      ['scene', 'sparkles', t('Scene'), () => add('scene')],
    ];
    addSheet.append(h('div.p-modal-head', h('b', t('Add to the plan')), h('button.p-text', { onclick: closeModals }, t('Cancel'))),
      h('div.p-add-grid', addables.map(([, name, text, run]) => h('button.p-add-item', {
        onclick: () => { closeModals(); run(); haptic('light'); if (sel.kind !== 'level') setSheet('peek'); else setSheet('full'); },
      }, icon(name, 24, 1.8), h('span', text)))));
    confirmSheet.append(h('div.p-modal-head', h('b', t('Unsaved changes'))),
      h('p.note', t('Save them before closing? Saved plans reach your paired computer too.')),
      h('div.p-confirm-actions',
        h('button.btn.primary.wide', { onclick: async () => { closeModals(); await save(); if (!dirty) close(); } }, t('Save and close')),
        h('button.btn.wide.danger', { onclick: () => { closeModals(); setDirty(false); close(); } }, t('Discard changes')),
        h('button.btn.wide', { onclick: closeModals }, t('Keep editing'))));

    sheet.append(grip, inspector);
    canvas.append(plan, levelBar, mergeBar, emptyCard, h('div.p-preview', previewHost, previewToggle), issue, fitBtn, hint);
    const shell = h('div.editor.phone',
      h('header.p-bar', h('button.p-icon', { 'aria-label': t('Close'), onclick: requestClose }, icon('close', 20, 2.2)),
        nameInput, undoBtn, redoBtn, doneBtn),
      canvas, tools, scrim, sheet, listSheet, addSheet, confirmSheet, toastEl);
    root.replaceChildren(shell);

    /* sheet: closed, peek (the bottom part of the screen) or full */
    function setSheet(next) {
      ui.sheet = next;
      sheet.dataset.state = next;
      shell.dataset.sheet = next;
      sheet.style.height = '';
      document.activeElement?.blur?.();
    }
    let gripDrag = null;
    // Docked beside the plan on a wide screen (editor.css), the details have no height to drag.
    const docked = matchMedia('(min-width: 720px) and (min-aspect-ratio: 23/20)');
    const startGrip = (ev) => {
      if (docked.matches || ev.target.closest('button, input, select, textarea, a')) return;
      gripDrag = { y: ev.clientY, h: sheet.getBoundingClientRect().height, id: ev.pointerId, moved: false };
    };
    grip.addEventListener('pointerdown', startGrip);
    inspector.addEventListener('pointerdown', (ev) => { if (ev.target.closest('.insp-head')) startGrip(ev); });
    window.addEventListener('pointermove', (ev) => {
      if (!gripDrag || ev.pointerId !== gripDrag.id) return;
      const dy = ev.clientY - gripDrag.y;
      if (!gripDrag.moved && Math.abs(dy) < 6) return;
      gripDrag.moved = true;
      sheet.classList.add('dragging');
      sheet.style.height = `${Math.max(80, gripDrag.h - dy)}px`;
    });
    const endGrip = (ev) => {
      if (!gripDrag || ev.pointerId !== gripDrag.id) return;
      const { moved, h: from } = gripDrag;
      gripDrag = null;
      sheet.classList.remove('dragging');
      if (!moved) { if (ev.target.closest('.p-grip')) setSheet(ui.sheet === 'full' ? 'peek' : 'full'); return; }
      const now = sheet.getBoundingClientRect().height;
      const screen = window.innerHeight;
      if (now < Math.min(from, screen * 0.42) * 0.7) closeSheet();
      else setSheet(now > screen * 0.62 ? 'full' : 'peek');
    };
    window.addEventListener('pointerup', endGrip);
    window.addEventListener('pointercancel', endGrip);

    function closeSheet() {
      setSheet('closed');
      if (sel.kind !== 'home') { sel = { kind: 'home' }; renderSidebar(); renderPlan(); renderInspector(); }
    }

    function openModal(el) {
      closeModals();
      if (el === listSheet) renderSidebar();
      el.classList.add('open');
      scrim.classList.add('open');
      haptic('light');
    }
    function closeModals() {
      for (const el of [listSheet, addSheet, confirmSheet]) el.classList.remove('open');
      scrim.classList.remove('open');
    }
    scrim.addEventListener('click', closeModals);

    function requestClose() {
      if (dirty) openModal(confirmSheet); else close();
    }
    function close() {
      if (isBridge) { location.href = './'; return; }
      post('close');
    }

    function setShow3D(on) {
      ui.show3D = on;
      canvas.classList.toggle('show-3d', on);
      view3d.replaceChildren(icon(on ? 'map' : 'box', 22, 1.9), h('span', on ? t('Plan') : t('3D')));
      schedulePreview(0);
      haptic('light');
    }

    // One finger on what is selected drags it; anywhere else it pans, and a tap picks.
    // Two fingers pinch to zoom.
    const fingers = new Map();
    let gesture = null;
    const spread = () => { const [a, b] = [...fingers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    const middle = () => { const [a, b] = [...fingers.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };

    plan.addEventListener('pointerdown', (ev) => {
      // A first finger starts afresh: a gesture the system took over (a back swipe) never ended here.
      if (ev.isPrimary && (fingers.size || gesture)) {
        fingers.clear();
        gesture = null;
        if (drag) endDrag();
      }
      plan.setPointerCapture(ev.pointerId);
      fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (fingers.size === 2) {
        if (drag) endDrag();
        const rect = plan.getBoundingClientRect();
        const v = box();
        const mid = middle();
        gesture = { type: 'pinch', d0: spread(), v0: v, at: { x: v.x + (mid.x - rect.left) * v.w / rect.width, y: v.y + (mid.y - rect.top) * v.h / rect.height } };
        return;
      }
      if (fingers.size > 2) return;
      const el = ev.target.closest('[data-kind]');
      const kind = el?.dataset.kind;
      const index = Number(el?.dataset.index);
      const part = el?.dataset.part != null ? Number(el.dataset.part) : null;
      if (mergeFrom !== null && (kind === 'room' || kind === 'room-part')) {
        if (index !== mergeFrom && roomsAreContiguous(doc.rooms[mergeFrom], doc.rooms[index])) {
          mergeRooms([mergeFrom, index], mergeFrom);
        } else {
          mergeFrom = null;
          select({ kind: 'room', index });
        }
        gesture = null;
        return;
      }
      // A selected room is grabbed anywhere inside it, even over its furniture and lamps.
      const room = sel.kind === 'room' && doc.rooms[sel.index];
      const [px, pz] = planPoint(ev);
      const inRoom = room && pointInRoom(room, [px, pz]);
      const handle = kind === 'resize' || kind === 'oend' || kind === 'vertex' || kind === 'vedge';
      if (kind === 'room-part') {
        sel = { kind: 'room', index, part };
        renderPlan();
        renderInspector();
        if (!view) view = fitBox();
        startDrag('room', index, ev, null, part);
        gesture = { type: 'drag' };
        return;
      }
      if (handle || (kind && kind !== 'none' && isSel(kind, index)) || (inRoom && kind !== 'light' && kind !== 'ac')) {
        const what = handle || isSel(kind, index) ? [kind, index] : ['room', sel.index];
        // The view holds still while something is dragged past the plan's edge.
        if (!view) view = fitBox();
        startDrag(what[0], what[1], ev, el?.dataset.handle ?? el?.dataset.vertex ?? el?.dataset.edge, part);
        gesture = { type: 'drag' };
        return;
      }
      gesture = { type: 'pan', x: ev.clientX, y: ev.clientY, v0: box(), moved: false, kind, index };
    });

    plan.addEventListener('pointermove', (ev) => {
      if (!fingers.has(ev.pointerId)) return;
      fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (!gesture) return;
      if (gesture.type === 'drag') { moveDrag(ev); return; }
      const rect = plan.getBoundingClientRect();
      if (gesture.type === 'pinch' && fingers.size === 2) {
        const fit = fitBox();
        const w = clamp(gesture.v0.w * gesture.d0 / Math.max(1, spread()), 1.6, Math.max(fit.w * 2.5, 24));
        const hh = w * rect.height / rect.width;
        const mid = middle();
        view = { x: gesture.at.x - (mid.x - rect.left) * w / rect.width, y: gesture.at.y - (mid.y - rect.top) * hh / rect.height, w, h: hh };
        applyView();
      } else if (gesture.type === 'pan') {
        const dx = ev.clientX - gesture.x;
        const dy = ev.clientY - gesture.y;
        if (!gesture.moved && Math.hypot(dx, dy) < 8) return;
        gesture.moved = true;
        const v = gesture.v0;
        view = { ...v, x: v.x - dx * v.w / rect.width, y: v.y - dy * v.h / rect.height };
        applyView();
      }
    });

    const lift = (ev) => {
      if (!fingers.delete(ev.pointerId)) return;
      if (!gesture) return;
      if (gesture.type === 'drag') {
        // A tap on what is already selected (just added, say) brings up its details.
        const tapped = ev.type === 'pointerup' && drag && !drag.moved && drag.kind !== 'resize' && drag.kind !== 'oend';
        endDrag();
        gesture = null;
        if (tapped && ui.sheet === 'closed') { haptic('light'); setSheet('peek'); }
        return;
      }
      if (gesture.type === 'pinch') {
        // One finger stays down: it carries on panning from here.
        const [rest] = [...fingers.values()];
        gesture = rest ? { type: 'pan', x: rest.x, y: rest.y, v0: box(), moved: true } : null;
        return;
      }
      if (gesture.type === 'pan' && !gesture.moved && ev.type === 'pointerup') {
        const { kind, index } = gesture;
        if (kind && kind !== 'none' && kind !== 'resize' && kind !== 'oend' && kind !== 'vertex' && kind !== 'vedge') { haptic('light'); select({ kind, index }); }
        else if (ui.sheet !== 'closed') closeSheet();
      }
      gesture = null;
    };
    plan.addEventListener('pointerup', lift);
    plan.addEventListener('pointercancel', lift);

    const ui = {
      sheet: 'closed',
      show3D: false,
      // Something was picked (on the plan, in the list, in 3D): its details come up.
      selected(next) {
        closeModals();
        if (next.kind === 'connections' || next.kind === 'service' || next.kind === 'devices' || next.kind === 'level') setSheet('full');
        else if (next.kind !== 'home' && ui.sheet === 'closed') setSheet('peek');
      },
      headActions() {
        const nodes = [];
        if (sel.kind === 'furniture' || sel.kind === 'tv' || (sel.kind === 'light' && ['strip', 'spots'].includes(doc.lights[sel.index]?.type))) {
          nodes.push(h('button.p-icon', { 'aria-label': t('Turn 90°'), onclick: () => { haptic('light'); rotate(90); } }, icon('rotateCw', 18, 2)));
        }
        if (sel.index != null) {
          nodes.push(h('button.p-icon', { 'aria-label': t('Duplicate'), onclick: () => { haptic('light'); duplicate(); } }, icon('duplicate', 18, 2)));
          nodes.push(h('button.p-icon.danger', {
            'aria-label': t('Remove'), onclick: () => { haptic('medium'); remove(sel.kind, sel.index); setSheet('closed'); },
          }, icon('trash', 18, 2)));
        }
        nodes.push(h('button.p-icon', { 'aria-label': t('Close details'), onclick: closeSheet }, icon('down', 20, 2.2)));
        return h('div.p-head-actions', nodes);
      },
      refresh() {
        doneBtn.textContent = dirty ? t('Save') : t('Done');
        doneBtn.classList.toggle('primary', dirty);
        doneBtn.disabled = dirty && !valid;
        undoBtn.disabled = !undo.length;
        redoBtn.disabled = !redo.length;
        issue.textContent = valid ? '' : status.textContent;
        issue.classList.toggle('show', !valid);
      },
    };
    setSheet(sel.kind === 'connections' || sel.kind === 'service' || sel.kind === 'devices' ? 'full' : 'closed');
    phone = ui;
  }

  renderSidebar();
  renderPlan();
  renderInspector();
  validate();
  saved = JSON.stringify(doc);
  dirty = false;
  validate();
  schedulePreview(0);
  incoming.openSection = (at) => select(sectionSel(at));
  // The Mac's Smart Life sign-in expired, or works again after a new login.
  incoming.smartLifeChanged = (account) => {
    tuya.account = account;
    renderSidebar();
    if (sel.kind === 'service') renderInspector();
  };
  // A plan saved on the other device (the Mac, or the paired iPhone) while this editor is open.
  incoming.planArrived = (config, from) => {
    if (dirty) {
      toast(from ? t('{device} saved a newer plan. Saving here replaces it.', { device: from })
        : t('Your other device saved a newer plan. Saving here replaces it.'), true);
      return;
    }
    doc = prepareDoc(structuredClone(config));
    nameInput.value = doc.name || t('Home');
    checkLevel();
    if (sel.index != null && !doc[KEYS[sel.kind]]?.[sel.index]) sel = { kind: 'home' };
    if (sel.kind === 'level' && !levelList().some((l) => l.id === sel.id)) sel = { kind: 'home' };
    saved = JSON.stringify(doc);
    touch();
    toast(from ? t('Updated from {device}', { device: from }) : t('Updated from your other device'));
  };

  // The Mac's "Save" in its unsaved-changes alert: the same as “Save & apply”; true once saved.
  incoming.saveForClose = async () => {
    if (!valid) toast(status.textContent, true);
    await save();
    return !dirty;
  };

  window.__editor = { get doc() { return doc; }, select, tuya, links, phone };
  post('ready');
}
