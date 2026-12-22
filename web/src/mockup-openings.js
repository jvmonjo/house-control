// Mockup (feat/openings-state-mockup): opening states on the real Three.js model.
//
// Doors and windows are read-only here, exactly as they would be with a contact
// sensor: the buttons below stand in for the sensor reporting a change, and the
// leaf/sash animates to the new state. The blind is driven from this UI.
import { normalize } from './config.js';
import { createStore } from './store.js';
import { createWorld } from './three/world.js';

const params = new URLSearchParams(location.search);
const canvas = document.getElementById('stage');
const $ = (id) => document.getElementById(id);

const raw = await (await fetch('./plans/home.json')).json();
// Give the featured openings the identity a real plan would carry in the editor.
Object.assign(raw.openings[0], { id: 'door.bedroom', name: 'Porta del dormitori' });
Object.assign(raw.openings[4], { id: 'window.bedroom', name: 'Finestra del dormitori', panes: 2, blinds: 1 });
Object.assign(raw.openings[5], { id: 'window.living', name: 'Finestra del menjador', panes: 2, blinds: 1 });
raw.camera = { azimuth: 30, elevation: 44 };

const config = normalize(structuredClone(raw));
const store = createStore(config);
const cozy = config.scenes.find((s) => s.id === 'cozy') || config.scenes[0];
if (cozy) store.applyScene(cozy.id);

const world = createWorld(canvas, config, store, { onHover() {}, onPick() {} });
world.setInsets(76, 210);
world.setRunning(true);
world.focus({ kind: 'room', id: 'bedroom' }); // frame the room whose openings are on show
addEventListener('resize', () => world.resize());

const sensor = { door: false, window: false };

function render() {
  const door = world.openingState('door.bedroom');
  const win = world.openingState('window.bedroom');
  $('st-door').textContent = door.open ? 'Oberta' : 'Tancada';
  $('st-window').textContent = win.open ? 'Oberta' : 'Tancada';
  $('tile-door').classList.toggle('open', door.open);
  $('tile-window').classList.toggle('open', win.open);
  const pct = Math.round(win.blind * 100);
  $('st-blind').textContent = pct === 0 ? 'Pujada' : pct === 100 ? 'Baixada del tot' : `${pct}% baixada`;
  $('tile-blind').classList.toggle('open', pct > 0);
  if (document.activeElement !== $('blind-range')) $('blind-range').value = Math.round(win.targetBlind * 100);
}

// A sensor reporting a change: the state flips and the model animates to it.
function sensorChange(kind) {
  sensor[kind] = !sensor[kind];
  world.setOpening(kind === 'door' ? 'door.bedroom' : 'window.bedroom', { open: sensor[kind] });
  render();
}
$('sim-door').addEventListener('click', () => sensorChange('door'));
$('sim-window').addEventListener('click', () => sensorChange('window'));

// The blind is operable: buttons and slider set a target position.
const setBlind = (pos) => { world.setOpening('window.bedroom', { blind: pos }); render(); };
$('blind-up').addEventListener('click', () => setBlind(0));
$('blind-down').addEventListener('click', () => setBlind(1));
$('blind-stop').addEventListener('click', () => setBlind(world.openingState('window.bedroom').blind));
$('blind-range').addEventListener('input', (e) => setBlind(Number(e.target.value) / 100));

let demoTimers = [];
function demo() {
  demoTimers.forEach(clearTimeout);
  const at = (ms, fn) => demoTimers.push(setTimeout(fn, ms));
  sensor.door = false; sensor.window = false;
  world.setOpening('door.bedroom', { open: false });
  world.setOpening('window.bedroom', { open: false, blind: 0 });
  render();
  at(700, () => sensorChange('door'));
  at(1800, () => sensorChange('window'));
  at(2700, () => setBlind(0.65));
  at(5600, () => setBlind(0));
  at(8200, () => sensorChange('window'));
  at(9100, () => sensorChange('door'));
}
$('demo').addEventListener('click', demo);

// Initial state from the URL, for screenshots: ?door=1&window=1&blind=65
if (params.has('door') || params.has('window') || params.has('blind')) {
  sensor.door = params.get('door') === '1';
  sensor.window = params.get('window') === '1';
  world.setOpening('door.bedroom', { open: sensor.door }, { instant: true });
  world.setOpening('window.bedroom',
    { open: sensor.window, blind: Number(params.get('blind') || 0) / 100 }, { instant: true });
}
render();
setInterval(render, 120);
if (params.get('demo') === '1') setTimeout(demo, 600);

window.__mockup = { world, sensorChange, setBlind, demo };
