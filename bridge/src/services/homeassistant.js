import WebSocket from 'ws';
import { clamp, hexToRgb, rgbToHex } from '../color.js';

const FAN_ORDER = ['auto', 'low', 'medium', 'high', 'turbo'];
const VACUUM_STATUSES = new Set(['docked', 'charging', 'cleaning', 'paused', 'returning', 'idle', 'error']);
const VACUUM_FANS = ['quiet', 'balanced', 'turbo', 'max'];

const VACUUM_STOP = 8;
const VACUUM_FAN_SPEED = 32;
const VACUUM_LOCATE = 512;
const VACUUM_CLEAN_AREA = 16384;

const MP_PAUSE = 1;
const MP_VOLUME_SET = 4;
const MP_VOLUME_MUTE = 8;
const MP_PREVIOUS = 16;
const MP_NEXT = 32;
const MP_TURN_ON = 128;
const MP_TURN_OFF = 256;
const MP_PLAY_MEDIA = 512;
const MP_VOLUME_STEP = 1024;
const MP_SELECT_SOURCE = 2048;
const MP_STOP = 4096;
const MP_PLAY = 16384;

const CAMERA_ON_OFF = 1;
const CAMERA_STREAM = 2;

// Contact sensors that can stand for a door or window opening. Other binary
// sensors (motion, occupancy, ...) are left out so the device list stays usable.
const CONTACT_CLASSES = new Set(['door', 'window', 'opening', 'garage_door']);
const COVER_CLASSES = new Set(['blind', 'shutter', 'window', 'door', 'garage', 'curtain', 'awning']);

function toNum(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function normalizeHomeAssistantUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('Enter the address of your Home Assistant, for example http://homeassistant.local:8123');
  if (!s.includes('://')) s = `http://${s}`;
  while (s.endsWith('/')) s = s.slice(0, -1);
  let url;
  try {
    url = new URL(s);
  } catch {
    throw new Error(`"${raw}" is not a web address`);
  }
  if (!url.hostname || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`"${raw}" is not a web address`);
  }
  if (!url.port && url.protocol === 'http:' && (url.hostname.endsWith('.local') || url.hostname === 'homeassistant')) {
    s += ':8123';
  }
  return s;
}

function lightCapabilities(modes = []) {
  const caps = [];
  if (modes.some((m) => m !== 'onoff')) caps.push('brightness');
  if (modes.includes('color_temp')) caps.push('temp');
  if (modes.some((m) => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(m))) caps.push('color');
  return caps;
}

function isTemperature(attrs = {}) {
  return attrs.device_class === 'temperature' || ['°C', '°F'].includes(attrs.unit_of_measurement);
}

function modeTable(hvacModes = []) {
  const out = {};
  const pairs = [
    ['cool', ['cool']],
    ['heat', ['heat']],
    ['dry', ['dry']],
    ['fan', ['fan_only']],
    ['auto', ['auto', 'heat_cool']],
  ];
  for (const [panel, names] of pairs) {
    const found = names.find((n) => hvacModes.includes(n));
    if (found) out[panel] = found;
  }
  return out;
}

function fanPanelName(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (['auto', 'automatic'].includes(s)) return 'auto';
  if (['low', 'quiet', 'silent', 'min', '1'].includes(s)) return 'low';
  if (['medium', 'mid', 'med', 'normal', '2'].includes(s)) return 'medium';
  if (['high', 'max', 'strong', '3'].includes(s)) return 'high';
  if (['turbo', 'boost', 'power', 'powerful', '4'].includes(s)) return 'turbo';
  return null;
}

function fanTable(fanModes = []) {
  const out = {};
  for (const name of fanModes) {
    const panel = fanPanelName(name);
    if (panel && !out[panel]) out[panel] = name;
  }
  return out;
}

function vacuumFanPanel(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (['quiet', 'silent', 'gentle', 'min', 'eco', 'low'].includes(s)) return 'quiet';
  if (['balanced', 'standard', 'normal', 'medium', 'mid', 'auto'].includes(s)) return 'balanced';
  if (['turbo', 'strong', 'high'].includes(s)) return 'turbo';
  if (['max', 'max+', 'max_plus', 'gentle_plus'].includes(s)) return 'max';
  return null;
}

function vacuumFanTable(list = []) {
  const out = {};
  for (const name of list) {
    const panel = vacuumFanPanel(name);
    if (panel && !out[panel]) out[panel] = name;
  }
  return out;
}

export function mapHomeAssistantDevice(state) {
  const id = state?.entity_id;
  if (!id || typeof id !== 'string') return null;
  const attrs = state.attributes || {};
  const name = attrs.friendly_name || id;
  const domain = id.split('.')[0];
  let device;

  switch (domain) {
    case 'light': {
      const modes = Array.isArray(attrs.supported_color_modes) ? attrs.supported_color_modes : [];
      device = {
        id,
        name,
        kind: 'light',
        capabilities: lightCapabilities(modes),
        detail: `light · ${modes.length ? modes.join(', ') : 'on/off'}`,
      };
      break;
    }
    case 'switch':
    case 'input_boolean':
      device = { id, name, kind: 'light', capabilities: [], detail: `${domain} · on/off` };
      break;
    case 'climate': {
      const lo = toNum(attrs.min_temp);
      const hi = toNum(attrs.max_temp);
      device = {
        id,
        name,
        kind: 'ac',
        detail: `climate · ${(Array.isArray(attrs.hvac_modes) ? attrs.hvac_modes : []).join(', ')}`,
      };
      if (lo != null && hi != null) {
        device.min = Math.max(lo, 10);
        device.max = Math.min(hi, 32);
      }
      break;
    }
    case 'camera':
      device = {
        id,
        name,
        kind: 'camera',
        detail: ['camera', attrs.brand, attrs.model_name].filter(Boolean).join(' · '),
      };
      break;
    case 'vacuum': {
      const speeds = Array.isArray(attrs.fan_speed_list) ? attrs.fan_speed_list : [];
      device = {
        id,
        name,
        kind: 'vacuum',
        detail: speeds.length ? `vacuum · ${speeds.join(', ')}` : 'vacuum',
      };
      break;
    }
    case 'media_player': {
      device = {
        id,
        name,
        kind: attrs.device_class === 'speaker' ? 'speaker' : 'tv',
        detail: attrs.device_class ? `media player · ${attrs.device_class}` : 'media player',
      };
      break;
    }
    case 'sensor':
      if (!isTemperature(attrs)) return null;
      device = { id, name, kind: 'sensor', detail: 'temperature sensor' };
      break;
    case 'binary_sensor':
      if (!CONTACT_CLASSES.has(attrs.device_class)) return null;
      device = { id, name, kind: 'contact', detail: `contact sensor · ${attrs.device_class}` };
      break;
    case 'cover':
      device = {
        id,
        name,
        kind: 'blind',
        detail: COVER_CLASSES.has(attrs.device_class) ? `cover · ${attrs.device_class}` : 'cover',
      };
      break;
    default:
      return null;
  }

  device.service = 'homeassistant';
  device.online = !['unavailable', 'unknown'].includes(state.state);
  return device;
}

export function mapHomeAssistantReading(state) {
  const id = state?.entity_id || '';
  const value = String(state?.state ?? '');
  const attrs = state?.attributes || {};
  const online = !['unavailable', 'unknown'].includes(value);
  const reading = { online };

  if (!online) {
    if (id.startsWith('camera.')) reading.camera = { online: false };
    if (id.startsWith('media_player.')) { reading.tv = { on: false, online: false }; reading.speaker = { on: false, online: false, known: false }; }
    if (id.startsWith('binary_sensor.')) reading.contact = { online: false };
    if (id.startsWith('cover.')) reading.blind = { online: false };
    return reading;
  }

  if (id.startsWith('light.') || id.startsWith('switch.') || id.startsWith('input_boolean.')) {
    const light = { on: value === 'on' };
    const brightness = toNum(attrs.brightness);
    if (value === 'on' && brightness != null) light.brightness = clamp(brightness / 255, 0.05, 1);
    const colorMode = attrs.color_mode;
    if (colorMode === 'color_temp') {
      const k = toNum(attrs.color_temp_kelvin);
      if (k != null) {
        light.temp = clamp(k, 2200, 6500);
        light.color = null;
      }
    } else if (['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(colorMode)) {
      if (Array.isArray(attrs.rgb_color) && attrs.rgb_color.length === 3) {
        const [r, g, b] = attrs.rgb_color.map((c) => Number(c) / 255);
        if ([r, g, b].every(Number.isFinite)) light.color = rgbToHex(r, g, b);
      }
    }
    reading.light = light;
    return reading;
  }

  if (id.startsWith('climate.')) {
    const hvacModes = Array.isArray(attrs.hvac_modes) ? attrs.hvac_modes : [];
    const modes = modeTable(hvacModes);
    const ac = { on: value !== 'off' };
    const action = attrs.hvac_action;
    ac.idle = value !== 'off' && (action === 'idle' || action === 'off');
    const matchedMode = Object.entries(modes).find(([, haMode]) => haMode === value)?.[0];
    if (matchedMode) ac.mode = matchedMode;
    const temp = toNum(attrs.temperature);
    const low = toNum(attrs.target_temp_low);
    const high = toNum(attrs.target_temp_high);
    if (temp != null) ac.target = temp;
    else if (low != null && high != null) ac.target = Math.round((low + high) / 2);
    const roomTemp = toNum(attrs.current_temperature);
    if (roomTemp != null) ac.roomTemp = roomTemp;
    const fans = fanTable(Array.isArray(attrs.fan_modes) ? attrs.fan_modes : []);
    if (attrs.fan_mode) {
      const fan = fanPanelName(attrs.fan_mode);
      if (fan && fans[fan]) ac.fan = fan;
    }
    const swings = Array.isArray(attrs.swing_modes) ? attrs.swing_modes : [];
    if (attrs.swing_mode && swings.length) ac.swing = attrs.swing_mode === 'off' ? 'off' : 'swing';
    const presets = Array.isArray(attrs.preset_modes) ? attrs.preset_modes : [];
    const preset = attrs.preset_mode || '';
    if (presets.includes('sleep')) ac.sleep = preset === 'sleep';
    if (presets.includes('eco')) ac.eco = preset === 'eco';
    reading.ac = ac;
    reading.features = {
      modes: ['cool', 'heat', 'dry', 'fan', 'auto'].filter((m) => modes[m]),
      fans: FAN_ORDER.filter((f) => fans[f]),
      swing: swings.includes('off') && swings.length > 1,
      sleep: presets.includes('sleep'),
      eco: presets.includes('eco'),
    };
    return reading;
  }

  if (id.startsWith('camera.')) {
    const bits = toNum(attrs.supported_features) || 0;
    const camera = { online: true, record: value === 'recording', motion: attrs.motion_detection === true };
    if (value === 'off') camera.on = false;
    reading.camera = camera;
    reading.cameraFeatures = {
      privacy: Boolean(bits & CAMERA_ON_OFF),
      motion: true,
      record: false,
      night: false,
      flip: false,
      led: false,
      ptz: false,
      snapshot: true,
      stream: Boolean(bits & CAMERA_STREAM),
    };
    return reading;
  }

  if (id.startsWith('vacuum.')) {
    const bits = toNum(attrs.supported_features) || 0;
    const table = vacuumFanTable(Array.isArray(attrs.fan_speed_list) ? attrs.fan_speed_list : []);
    const vacuum = { status: VACUUM_STATUSES.has(value) ? value : 'idle' };
    const bat = toNum(attrs.battery_level);
    if (bat != null) vacuum.battery = Math.round(clamp(bat, 0, 100));
    if (attrs.fan_speed) {
      const fan = vacuumFanPanel(attrs.fan_speed);
      if (fan && table[fan]) vacuum.fan = fan;
    }
    const area = toNum(attrs.cleaned_area);
    if (area != null) vacuum.area = area;
    if (vacuum.status === 'error' && attrs.status) {
      vacuum.error = String(attrs.status).replace(/_/g, ' ');
    }
    reading.vacuum = vacuum;
    reading.vacuumFeatures = {
      fans: (bits & VACUUM_FAN_SPEED) ? VACUUM_FANS.filter((f) => table[f]) : [],
      mops: [],
      locate: Boolean(bits & VACUUM_LOCATE),
      stop: Boolean(bits & VACUUM_STOP),
      rooms: [],
    };
    return reading;
  }

  if (id.startsWith('media_player.')) {
    const bits = toNum(attrs.supported_features) || 0;
    const sources = Array.isArray(attrs.source_list) ? attrs.source_list : [];
    const on = !['off', 'standby'].includes(value);
    const tv = { on };
    const vol = toNum(attrs.volume_level);
    if (vol != null) tv.volume = Math.round(clamp(vol * 100, 0, 100));
    if (typeof attrs.is_volume_muted === 'boolean') tv.muted = attrs.is_volume_muted;
    if (attrs.source) tv.source = String(attrs.source);
    if (attrs.app_name) tv.app = String(attrs.app_name);
    if (attrs.app_id) tv.appId = String(attrs.app_id);
    if (attrs.media_title) tv.title = String(attrs.media_title);
    if (on && ['playing', 'paused', 'idle'].includes(value)) tv.playing = value;
    const keys = [];
    if (bits & (MP_PLAY | MP_PAUSE)) keys.push('playpause');
    if (bits & MP_PLAY) keys.push('play');
    if (bits & MP_PAUSE) keys.push('pause');
    if (bits & MP_STOP) keys.push('stop');
    if (bits & MP_NEXT) keys.push('next');
    if (bits & MP_PREVIOUS) keys.push('previous');
    if (bits & (MP_VOLUME_SET | MP_VOLUME_STEP)) keys.push('volumeUp', 'volumeDown');
    if (bits & MP_VOLUME_MUTE) keys.push('mute');
    if (bits & (MP_TURN_ON | MP_TURN_OFF)) keys.push('power');
    reading.tv = tv;
    // Speakers (Nest, Echo, HomePod, soundbar) report the same player with
    // the music fields a TV reading drops: artist, album, cover art and
    // where the track has got to. Volume stays a 0..1 fraction here.
    const speaker = { on, known: true, online: true, playing: tv.playing || (on ? 'idle' : null) };
    if (vol != null) speaker.volume = clamp(vol, 0, 1);
    if (typeof attrs.is_volume_muted === 'boolean') speaker.muted = attrs.is_volume_muted;
    if (attrs.media_title) speaker.title = String(attrs.media_title);
    if (attrs.media_artist) speaker.artist = String(attrs.media_artist);
    if (attrs.media_album_name) speaker.album = String(attrs.media_album_name);
    if (attrs.app_name) speaker.app = String(attrs.app_name);
    else if (attrs.source) speaker.app = String(attrs.source);
    const art = attrs.entity_picture || attrs.media_image_url;
    if (art) speaker.art = String(art);
    const pos = toNum(attrs.media_position);
    const dur = toNum(attrs.media_duration);
    if (pos != null) speaker.position = pos;
    if (dur != null) speaker.duration = dur;
    reading.speaker = speaker;
    reading.tvFeatures = {
      power: Boolean(bits & (MP_TURN_ON | MP_TURN_OFF)),
      volume: (bits & MP_VOLUME_SET) ? 'level' : (bits & MP_VOLUME_STEP) ? 'steps' : 'none',
      mute: Boolean(bits & MP_VOLUME_MUTE),
      keys,
      apps: [],
      sources: sources.map((s) => ({ id: String(s), name: String(s) })),
      text: false,
    };
    return reading;
  }

  if (id.startsWith('binary_sensor.')) {
    // 'on' is the open state for door/window/opening/garage_door contacts.
    reading.contact = { open: value === 'on' };
    return reading;
  }

  if (id.startsWith('cover.')) {
    // House Control counts a blind down from the top: 0 up/open, 1 down/closed.
    // Home Assistant's current_position counts the other way: 100 fully open.
    const blind = { moving: value === 'opening' || value === 'closing', dir: value === 'closing' ? 1 : value === 'opening' ? -1 : 0 };
    const position = toNum(attrs.current_position);
    if (position != null) blind.blind = 1 - clamp(position, 0, 100) / 100;
    else if (value === 'closed') blind.blind = 1;
    else if (value === 'open') blind.blind = 0;
    reading.blind = blind;
    return reading;
  }

  if (id.startsWith('sensor.')) {
    const t = toNum(value);
    if (t != null) reading.temperature = attrs.unit_of_measurement === '°F' ? ((t - 32) * 5) / 9 : t;
    return reading;
  }

  return reading;
}

export function buildHomeAssistantCalls(id, patch = {}, state = {}, { fans = {}, modes = {}, tvFeatures = null, tvSources = [], kind = null } = {}) {
  const domain = id.split('.')[0];
  const target = { entity_id: id };
  const call = (service, data = {}, d = domain) => ({ domain: d, service, data: { ...target, ...data } });

  if (domain === 'switch' || domain === 'input_boolean') {
    if (typeof patch.on !== 'boolean') return [];
    return [call(patch.on ? 'turn_on' : 'turn_off')];
  }

  if (domain === 'light') {
    if (patch.on === false) return [call('turn_off')];
    const data = {};
    if (typeof patch.brightness === 'number') data.brightness_pct = Math.round(clamp(patch.brightness * 100, 1, 100));
    if (typeof patch.temp === 'number') data.color_temp_kelvin = Math.round(patch.temp);
    if (typeof patch.color === 'string') {
      const rgb = hexToRgb(patch.color);
      if (rgb) data.rgb_color = [Math.round(rgb.r * 255), Math.round(rgb.g * 255), Math.round(rgb.b * 255)];
    }
    if (!Object.keys(data).length && patch.on !== true) return [];
    return [call('turn_on', data)];
  }

  if (domain === 'climate') {
    const out = [];
    if (patch.on === false) return [call('set_hvac_mode', { hvac_mode: 'off' })];
    if (patch.on === true || patch.mode != null) {
      const mode = patch.mode || state.mode || 'cool';
      const haMode = modes[mode] || Object.values(modes)[0];
      if (haMode) out.push(call('set_hvac_mode', { hvac_mode: haMode }));
    }
    if (typeof patch.target === 'number') out.push(call('set_temperature', { temperature: patch.target }));
    if (patch.fan && fans[patch.fan]) out.push(call('set_fan_mode', { fan_mode: fans[patch.fan] }));
    if (patch.swing) out.push(call('set_swing_mode', { swing_mode: patch.swing === 'off' ? 'off' : 'on' }));
    for (const preset of ['sleep', 'eco']) {
      if (typeof patch[preset] === 'boolean') {
        out.push(call('set_preset_mode', { preset_mode: patch[preset] ? preset : 'none' }));
      }
    }
    return out;
  }

  if (domain === 'camera') {
    const out = [];
    if (typeof patch.on === 'boolean') out.push(call(patch.on ? 'turn_on' : 'turn_off'));
    if (typeof patch.motion === 'boolean') {
      out.push(call(patch.motion ? 'enable_motion_detection' : 'disable_motion_detection'));
    }
    return out;
  }

  if (domain === 'vacuum') {
    const out = [];
    if (patch.fan && fans[patch.fan]) out.push(call('set_fan_speed', { fan_speed: fans[patch.fan] }));
    switch (patch.action) {
      case 'clean': {
        const rooms = Array.isArray(patch.rooms) ? patch.rooms.filter((r) => typeof r === 'string') : [];
        out.push(rooms.length ? call('clean_area', { cleaning_area_id: rooms }) : call('start'));
        break;
      }
      case 'pause': out.push(call('pause')); break;
      case 'stop': out.push(call('stop')); break;
      case 'dock': out.push(call('return_to_base')); break;
      case 'locate': out.push(call('locate')); break;
      default: break;
    }
    return out;
  }

  if (domain === 'media_player') {
    const out = [];
    if (patch.on === true) out.push(call('turn_on'));
    if (patch.on === false) out.push(call('turn_off'));
    if (typeof patch.source === 'string') out.push(call('select_source', { source: patch.source }));
    if (typeof patch.app === 'string') {
      const match = tvSources.find((s) => s === patch.app || s.toLowerCase() === patch.app.toLowerCase());
      if (match) out.push(call('select_source', { source: match }));
      else if (patch.app.includes('://') && (tvFeatures == null || (tvFeatures & MP_PLAY_MEDIA))) {
        out.push(call('play_media', { media_content_type: 'url', media_content_id: patch.app }));
      }
    }
    if (patch.playMedia?.url) {
      out.push(call('play_media', {
        media_content_type: patch.playMedia.contentType || 'url',
        media_content_id: patch.playMedia.url,
      }));
    }
    if (typeof patch.volume === 'number') {
      // A speaker's volume is a 0..1 fraction; a TV's is a percentage.
      const level = kind === 'speaker' ? clamp(patch.volume, 0, 1) : clamp(patch.volume, 0, 100) / 100;
      out.push(call('volume_set', { volume_level: Math.round(level * 100) / 100 }));
    }
    if (typeof patch.muted === 'boolean') out.push(call('volume_mute', { is_volume_muted: patch.muted }));
    if (typeof patch.key === 'string') {
      const keyMap = {
        playpause: 'media_play_pause',
        play: 'media_play',
        pause: 'media_pause',
        stop: 'media_stop',
        next: 'media_next_track',
        previous: 'media_previous_track',
        volumeUp: 'volume_up',
        volumeDown: 'volume_down',
      };
      if (patch.key === 'power') out.push(call(state.on === false ? 'turn_on' : 'turn_off'));
      else if (patch.key === 'mute') out.push(call('volume_mute', { is_volume_muted: !state.muted }));
      else if (keyMap[patch.key]) out.push(call(keyMap[patch.key]));
    }
    return out;
  }

  if (domain === 'cover') {
    const out = [];
    if (typeof patch.blind === 'number' && Number.isFinite(patch.blind)) {
      out.push(call('set_cover_position', { position: Math.round((1 - clamp(patch.blind, 0, 1)) * 100) }));
    }
    switch (patch.action) {
      case 'up': out.push(call('open_cover')); break;
      case 'down': out.push(call('close_cover')); break;
      case 'stop': out.push(call('stop_cover')); break;
      default: break;
    }
    return out;
  }

  return [];
}


// Cover art travels as a data URI: HA entity_picture is a tokenised
// relative path on the HA origin, which the phone browser often cannot
// load (internal address, auth, mixed content). The bridge fetches it
// with its own credentials and inlines it, cached per URL.
export function artDataUri(buf) {
  if (!buf || !buf.length || buf.length > 600_000) return null;
  let type = null;
  if (buf[0] === 0xff && buf[1] === 0xd8) type = 'image/jpeg';
  else if (buf[0] === 0x89 && buf[1] === 0x50) type = 'image/png';
  else if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') type = 'image/webp';
  else if (buf.toString('ascii', 0, 3) === 'GIF') type = 'image/gif';
  if (!type) return null;
  return `data:${type};base64,${buf.toString('base64')}`;
}

export function createHomeAssistantService({ storage, fetchImpl = fetch, WebSocketImpl = WebSocket, onChange = () => {} } = {}) {
  let config = null;
  let watched = new Set();
  let socket = null;
  let retryTimer = null;
  let retryDelay = 2000;
  let stopped = false;

  const fanNames = new Map();
  const modeNames = new Map();
  const tvFeatureBits = new Map();
  const tvSources = new Map();
  const artCache = new Map();

  async function init() {
    stopSocket();
    fanNames.clear();
    modeNames.clear();
    tvFeatureBits.clear();
    tvSources.clear();
    config = await storage.readSecret('homeassistant');
    if (config && !stopped) listen();
  }

  function isConnected() {
    return Boolean(config?.url && config?.token);
  }

  function info() {
    if (!isConnected()) return { connected: false };
    return {
      connected: true,
      url: config.url,
      name: config.name || 'Home Assistant',
      version: config.version || '',
    };
  }

  async function request(method, pathname, { body, raw = false, binary = false, candidate = config } = {}) {
    if (!candidate?.url || !candidate?.token) throw new Error('Connect Home Assistant first');
    const headers = { Authorization: `Bearer ${candidate.token}` };
    const initOpts = { method, headers, signal: AbortSignal.timeout(10_000) };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      initOpts.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetchImpl(`${candidate.url}${pathname}`, initOpts);
    } catch (err) {
      throw new Error(`Home Assistant at ${candidate.url} did not answer: ${err.message}`);
    }
    if (res.status === 401) throw new Error('Home Assistant refused the token. Create a new long-lived access token and connect again.');
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 500 && /invalid or could not be processed/i.test(text)) {
        throw new Error('Home Assistant could not play that on this speaker. If it is a Music Assistant queue, check the stream address in Connections → Music is reachable from the speaker.');
      }
      throw new Error(`Home Assistant answered ${res.status}${text ? ` ${text.slice(0, 160)}` : ''}`);
    }
    if (binary) return Buffer.from(await res.arrayBuffer());
    if (raw) return res.text();
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async function connect({ url: rawUrl, token: rawToken }) {
    const url = normalizeHomeAssistantUrl(rawUrl);
    const token = String(rawToken || '').trim();
    if (!token) throw new Error('Paste a long-lived access token (your profile in Home Assistant → Security).');
    const candidate = { url, token };
    const about = (await request('GET', '/api/config', { candidate })) || {};
    candidate.name = about.location_name || 'Home Assistant';
    candidate.version = about.version || '';
    config = candidate;
    await storage.writeSecret('homeassistant', candidate);
    listen();
    return info();
  }

  async function disconnect() {
    config = null;
    await storage.writeSecret('homeassistant', null);
    stopSocket();
    fanNames.clear();
    modeNames.clear();
    tvFeatureBits.clear();
    tvSources.clear();
  }

  function watch(ids) {
    watched = new Set(ids || []);
  }

  async function areaNames() {
    try {
      const template = '{% for e in states %}{{ e.entity_id }}\t{{ area_name(e.entity_id) or \'\' }}\n{% endfor %}';
      const text = await request('POST', '/api/template', { body: { template }, raw: true });
      const out = {};
      for (const line of String(text || '').split('\n')) {
        const idx = line.indexOf('\t');
        if (idx === -1) continue;
        const id = line.slice(0, idx);
        const area = line.slice(idx + 1).trim();
        if (area && area !== 'None') out[id] = area;
      }
      return out;
    } catch {
      return {};
    }
  }


  async function inlineArt(art) {
    if (!art || art.startsWith('data:')) return art || null;
    if (artCache.has(art)) return artCache.get(art);
    let uri = null;
    try {
      const buf = art.startsWith('/')
        ? await request('GET', art, { binary: true })
        : Buffer.from(await (await fetchImpl(art, { signal: AbortSignal.timeout(8000) })).arrayBuffer());
      uri = artDataUri(buf);
    } catch { uri = null; }
    if (artCache.size > 24) artCache.clear();
    artCache.set(art, uri);
    return uri;
  }

  async function devices() {
    const states = (await request('GET', '/api/states')) || [];
    const areas = await areaNames();
    return states
      .map((s) => {
        const d = mapHomeAssistantDevice(s);
        if (!d) return null;
        if (areas[d.id]) d.room = areas[d.id];
        return d;
      })
      .filter(Boolean)
      .sort((a, b) => (a.kind + a.name).localeCompare(b.kind + b.name));
  }

  async function read(ids) {
    const idSet = new Set(ids || []);
    if (!idSet.size) return {};
    const states = (await request('GET', '/api/states')) || [];
    const out = {};
    for (const s of states) {
      const id = s?.entity_id;
      if (!idSet.has(id)) continue;
      const attrs = s.attributes || {};
      if (id.startsWith('climate.')) {
        fanNames.set(id, fanTable(Array.isArray(attrs.fan_modes) ? attrs.fan_modes : []));
        modeNames.set(id, modeTable(Array.isArray(attrs.hvac_modes) ? attrs.hvac_modes : []));
      } else if (id.startsWith('vacuum.')) {
        fanNames.set(id, vacuumFanTable(Array.isArray(attrs.fan_speed_list) ? attrs.fan_speed_list : []));
      } else if (id.startsWith('media_player.')) {
        tvFeatureBits.set(id, toNum(attrs.supported_features) || 0);
        tvSources.set(id, Array.isArray(attrs.source_list) ? attrs.source_list : []);
      }
      out[id] = mapHomeAssistantReading(s);
      if (out[id]?.speaker?.art) out[id].speaker.art = await inlineArt(out[id].speaker.art);
    }
    return out;
  }

  async function send(kind, id, patch, state = {}) {
    if (id.startsWith('climate.') && (!modeNames.has(id) || !fanNames.has(id))) {
      await read([id]).catch(() => {});
    } else if (id.startsWith('vacuum.') && !fanNames.has(id)) {
      await read([id]).catch(() => {});
    }
    const calls = buildHomeAssistantCalls(id, patch, state, {
      fans: fanNames.get(id) || {},
      modes: modeNames.get(id) || {},
      tvFeatures: tvFeatureBits.has(id) ? tvFeatureBits.get(id) : null,
      tvSources: tvSources.get(id) || [],
      kind,
    });
    for (const c of calls) {
      await request('POST', `/api/services/${c.domain}/${c.service}`, { body: c.data });
    }
  }

  async function cameraSnapshot(id) {
    if (!String(id).startsWith('camera.')) throw new Error(`${id} is not a camera`);
    const buf = await request('GET', `/api/camera_proxy/${encodeURIComponent(id)}`, { binary: true });
    if (!buf || !buf.length) throw new Error(`Home Assistant sent no picture for ${id}`);
    return buf;
  }

  async function socketCall(command) {
    if (!isConnected()) return null;
    const wsUrl = config.url.replace(/^http/i, 'ws') + '/api/websocket';
    return new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        resolve(val);
      };
      const ws = new WebSocketImpl(wsUrl);
      const timer = setTimeout(() => finish(null), 6000);
      ws.on('error', () => finish(null));
      ws.on('close', () => finish(null));
      ws.on('message', (data) => {
        let msg;
        try { msg = JSON.parse(String(data)); } catch { return; }
        if (msg.type === 'auth_required') {
          ws.send(JSON.stringify({ type: 'auth', access_token: config.token }));
        } else if (msg.type === 'auth_ok') {
          ws.send(JSON.stringify({ ...command, id: 1 }));
        } else if (msg.type === 'auth_invalid') {
          finish(null);
        } else if (msg.id === 1) {
          finish(msg.success ? msg.result : null);
        }
      });
    });
  }

  async function cameraStream(id) {
    if (!isConnected() || !String(id).startsWith('camera.')) return null;
    const result = await socketCall({ type: 'camera/stream', entity_id: id, format: 'hls' });
    if (result?.url) {
      const targetUrl = /^https?:\/\//i.test(result.url)
        ? result.url
        : `${config.url}${result.url.startsWith('/') ? '' : '/'}${result.url}`;
      return {
        kind: 'hls',
        url: targetUrl,
        headers: { Authorization: `Bearer ${config.token}` },
      };
    }
    return {
      kind: 'mjpeg',
      url: `${config.url}/api/camera_proxy_stream/${encodeURIComponent(id)}`,
      headers: { Authorization: `Bearer ${config.token}` },
    };
  }

  function authHeaders() {
    return isConnected() ? { Authorization: `Bearer ${config.token}` } : {};
  }

  function stopSocket() {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (socket) {
      const s = socket;
      socket = null;
      try { s.close(); } catch { /* ignore */ }
    }
  }

  function scheduleReconnect() {
    if (stopped || !isConnected()) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (!stopped && isConnected()) listen();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 1.8, 30_000);
  }

  function listen() {
    stopSocket();
    if (stopped || !isConnected()) return;
    const wsUrl = config.url.replace(/^http/i, 'ws') + '/api/websocket';
    let ws;
    try {
      ws = new WebSocketImpl(wsUrl);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.on('message', (data) => {
      if (socket !== ws) return;
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: config.token }));
      } else if (msg.type === 'auth_ok') {
        retryDelay = 2000;
        ws.send(JSON.stringify({ id: 1, type: 'subscribe_events', event_type: 'state_changed' }));
      } else if (msg.type === 'event' && msg.event?.data?.entity_id) {
        if (watched.has(msg.event.data.entity_id)) onChange();
      } else if (msg.type === 'auth_invalid') {
        stopSocket();
      }
    });
    ws.on('error', () => { /* close fires next */ });
    ws.on('close', () => {
      if (socket === ws) {
        socket = null;
        scheduleReconnect();
      }
    });
  }

  function dispose() {
    stopped = true;
    stopSocket();
  }

  return {
    id: 'homeassistant',
    title: 'Home Assistant',
    controlsDevices: true,
    init,
    isConnected,
    info,
    connect,
    disconnect,
    watch,
    devices,
    read,
    send,
    cameraSnapshot,
    cameraStream,
    authHeaders,
    dispose,
  };
}
