import http from 'node:http';
import https from 'node:https';
import WebSocket from 'ws';
import { clamp, hexToHsv, hsvToHex, kelvin, mired } from '../color.js';

const SERVICE_KINDS = {
  '00000043-0000-1000-8000-0026BB765291': 'light',
  '00000047-0000-1000-8000-0026BB765291': 'outlet',
  '00000049-0000-1000-8000-0026BB765291': 'outlet',
  '000000BC-0000-1000-8000-0026BB765291': 'heaterCooler',
  '0000004A-0000-1000-8000-0026BB765291': 'thermostat',
  '0000008A-0000-1000-8000-0026BB765291': 'sensor',
  '000000D8-0000-1000-8000-0026BB765291': 'television',
};

const CHAR_NAMES = {
  '00000025-0000-1000-8000-0026BB765291': 'on',
  '00000008-0000-1000-8000-0026BB765291': 'brightness',
  '000000CE-0000-1000-8000-0026BB765291': 'colorTemperature',
  '00000013-0000-1000-8000-0026BB765291': 'hue',
  '0000002F-0000-1000-8000-0026BB765291': 'saturation',
  '000000B0-0000-1000-8000-0026BB765291': 'active',
  '000000B2-0000-1000-8000-0026BB765291': 'targetState',
  '00000033-0000-1000-8000-0026BB765291': 'targetHeatingCooling',
  '0000000D-0000-1000-8000-0026BB765291': 'coolingThreshold',
  '00000012-0000-1000-8000-0026BB765291': 'heatingThreshold',
  '00000029-0000-1000-8000-0026BB765291': 'rotationSpeed',
  '000000B6-0000-1000-8000-0026BB765291': 'swing',
  '00000011-0000-1000-8000-0026BB765291': 'currentTemperature',
  '00000035-0000-1000-8000-0026BB765291': 'targetTemperature',
  '000000E7-0000-1000-8000-0026BB765291': 'activeIdentifier',
  '000000E1-0000-1000-8000-0026BB765291': 'remoteKey',
  '000000E3-0000-1000-8000-0026BB765291': 'configuredName',
  '000000DF-0000-1000-8000-0026BB765291': 'powerModeSelection',
  '0000011A-0000-1000-8000-0026BB765291': 'mute',
  '00000119-0000-1000-8000-0026BB765291': 'volume',
  '000000EA-0000-1000-8000-0026BB765291': 'volumeSelector',
  '000000E9-0000-1000-8000-0026BB765291': 'volumeControlType',
  '000000E6-0000-1000-8000-0026BB765291': 'identifier',
  '00000200-0000-1000-8000-0026BB765291': 'isConfigured',
  '00000135-0000-1000-8000-0026BB765291': 'currentVisibilityState',
};

const TYPE_NAME_TO_SHORT = {
  On: 'on',
  Brightness: 'brightness',
  ColorTemperature: 'colorTemperature',
  Hue: 'hue',
  Saturation: 'saturation',
  Active: 'active',
  TargetHeaterCoolerState: 'targetState',
  TargetHeatingCoolingState: 'targetHeatingCooling',
  CurrentHeatingCoolingState: 'currentHeatingCooling',
  CoolingThresholdTemperature: 'coolingThreshold',
  HeatingThresholdTemperature: 'heatingThreshold',
  RotationSpeed: 'rotationSpeed',
  SwingMode: 'swing',
  CurrentTemperature: 'currentTemperature',
  TargetTemperature: 'targetTemperature',
  ActiveIdentifier: 'activeIdentifier',
  RemoteKey: 'remoteKey',
  ConfiguredName: 'configuredName',
  Mute: 'mute',
  Volume: 'volume',
  VolumeSelector: 'volumeSelector',
  VolumeControlType: 'volumeControlType',
  Identifier: 'identifier',
  IsConfigured: 'isConfigured',
  CurrentVisibilityState: 'currentVisibilityState',
};

const TV_SPEAKER_UUID = '00000113-0000-1000-8000-0026BB765291';
const INPUT_SOURCE_UUID = '000000D9-0000-1000-8000-0026BB765291';
const HEATER_COOLER_MODES = { 0: 'auto', 1: 'heat', 2: 'cool' };
const THERMOSTAT_MODES = { 1: 'heat', 2: 'cool', 3: 'auto' };
const REMOTE_KEYS = {
  rewind: 0, forward: 1, next: 2, previous: 3, up: 4, down: 5, left: 6, right: 7,
  ok: 8, back: 9, home: 10, playpause: 11, info: 15,
};

function toNum(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function normalizeHomebridgeUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('Enter the address of your Homebridge, for example homebridge.local:8581');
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
  if (!url.port && url.protocol === 'http:') s += ':8581';
  return s;
}

function defaultHttpRequest(urlString, { method = 'GET', headers = {}, body, timeout = 10_000, httpsAgent } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent: url.protocol === 'https:' ? httpsAgent : undefined,
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function serviceKind(service) {
  const uuid = String(service?.uuid || '').toUpperCase();
  if (SERVICE_KINDS[uuid]) return SERVICE_KINDS[uuid];
  const type = service?.type;
  if (type === 'Lightbulb') return 'light';
  if (type === 'Outlet' || type === 'Switch') return 'outlet';
  if (type === 'HeaterCooler') return 'heaterCooler';
  if (type === 'Thermostat') return 'thermostat';
  if (type === 'TemperatureSensor') return 'sensor';
  if (type === 'Television') return 'television';
  return null;
}

function parseEntry(service) {
  const kind = serviceKind(service);
  if (!kind) return null;
  const types = {};
  const values = {};
  const limits = {};
  let validModes = null;
  for (const c of service?.serviceCharacteristics || []) {
    const uuid = String(c?.uuid || '').toUpperCase();
    const shortName = CHAR_NAMES[uuid] || TYPE_NAME_TO_SHORT[c?.type];
    if (!shortName || !c?.type) continue;
    types[shortName] = c.type;
    if (c.value !== undefined && c.value !== null) values[shortName] = c.value;
    if (typeof c.minValue === 'number' && typeof c.maxValue === 'number') {
      limits[shortName] = [c.minValue, c.maxValue];
    }
    if ((shortName === 'targetState' || shortName === 'targetHeatingCooling') && Array.isArray(c.validValues)) {
      validModes = c.validValues.map(Number).filter(Number.isFinite);
    }
  }
  return { kind, types, values, limits, validModes, speaker: null, inputs: [] };
}

function parseLinked(service) {
  if (!service?.uniqueId) return null;
  const types = {};
  const values = {};
  for (const c of service?.serviceCharacteristics || []) {
    const uuid = String(c?.uuid || '').toUpperCase();
    const shortName = CHAR_NAMES[uuid] || TYPE_NAME_TO_SHORT[c?.type];
    if (!shortName || !c?.type) continue;
    types[shortName] = c.type;
    if (c.value !== undefined && c.value !== null) values[shortName] = c.value;
  }
  return { id: service.uniqueId, types, values, name: service.serviceName || null };
}

function deviceKindOf(entryKind) {
  if (entryKind === 'light' || entryKind === 'outlet') return 'light';
  if (entryKind === 'heaterCooler' || entryKind === 'thermostat') return 'ac';
  if (entryKind === 'sensor') return 'sensor';
  if (entryKind === 'television') return 'tv';
  return null;
}

export function buildEntries(list = []) {
  const accKey = (s) => `${s?.instance?.username || ''}|${s?.aid ?? -1}`;
  const out = new Map();
  for (const service of list) {
    const id = service?.uniqueId;
    if (!id) continue;
    const entry = parseEntry(service);
    if (!entry) continue;
    if (entry.kind === 'television') {
      const key = accKey(service);
      const siblings = list.filter((s) => accKey(s) === key);
      const linkedIds = new Set(Array.isArray(service.linked) ? service.linked.map(Number) : []);
      const pick = (uuid, typeName) => {
        const all = siblings.filter((s) => String(s?.uuid || '').toUpperCase() === uuid || s?.type === typeName);
        const linked = all.filter((s) => linkedIds.has(Number(s?.iid)));
        return linked.length ? linked : all;
      };
      const speakers = pick(TV_SPEAKER_UUID, 'TelevisionSpeaker');
      if (speakers[0]) entry.speaker = parseLinked(speakers[0]);
      entry.inputs = pick(INPUT_SOURCE_UUID, 'InputSource').map(parseLinked).filter(Boolean);
    }
    out.set(id, entry);
  }
  return out;
}

export function mapHomebridgeDevice(service) {
  const id = service?.uniqueId;
  if (!id) return null;
  const entry = parseEntry(service);
  if (!entry) return null;
  const info = service.accessoryInformation || {};
  const fallbackName = service.serviceName || info.Name || 'Homebridge device';
  const name = entry.kind === 'television' && entry.values.configuredName ? entry.values.configuredName : fallbackName;
  const kind = deviceKindOf(entry.kind);
  const device = { id, name, kind, service: 'homebridge', online: true };
  if (entry.kind === 'light') {
    const caps = [];
    if ('brightness' in entry.types) caps.push('brightness');
    if ('colorTemperature' in entry.types) caps.push('temp');
    if ('hue' in entry.types && 'saturation' in entry.types) caps.push('color');
    device.capabilities = caps;
  }
  if (kind === 'ac') {
    const key = entry.kind === 'thermostat' ? 'targetTemperature' : 'coolingThreshold';
    if (entry.limits[key]) {
      device.min = entry.limits[key][0];
      device.max = entry.limits[key][1];
    }
  }
  const maker = info.Manufacturer ? `${info.Manufacturer} · ` : '';
  const what = String(service.humanType || service.type || entry.kind).toLowerCase();
  device.detail = maker + what;
  return device;
}

function tvInputs(entry) {
  const out = [];
  for (const input of entry.inputs || []) {
    const v = input.values || {};
    const id = toNum(v.identifier);
    if (id == null) continue;
    const configured = toNum(v.isConfigured);
    if (configured != null && configured !== 1) continue;
    const hidden = toNum(v.currentVisibilityState);
    if (hidden != null && hidden !== 0) continue;
    out.push({ id: String(Math.round(id)), name: v.configuredName || input.name || `Input ${Math.round(id)}` });
  }
  return out;
}

export function mapHomebridgeReading(entry, whiteMode = null) {
  const v = entry.values || {};
  if (entry.kind === 'light' || entry.kind === 'outlet') {
    const light = {};
    if (typeof v.on === 'boolean') light.on = v.on;
    else {
      const n = toNum(v.on);
      if (n != null) light.on = n !== 0;
    }
    const b = toNum(v.brightness);
    if (b != null) light.brightness = clamp(b / 100, 0.05, 1);
    const hasWhite = toNum(v.colorTemperature) != null;
    const hasColor = toNum(v.hue) != null && toNum(v.saturation) != null;
    const isWhite = whiteMode ?? (hasWhite && (!hasColor || (toNum(v.saturation) ?? 0) < 15));
    if (isWhite && hasWhite) {
      light.temp = Math.round(clamp(kelvin(toNum(v.colorTemperature)), 2200, 6500));
      light.color = null;
    } else if (hasColor) {
      light.color = hsvToHex(toNum(v.hue), toNum(v.saturation) / 100);
    }
    return { online: true, light };
  }

  if (entry.kind === 'heaterCooler' || entry.kind === 'thermostat') {
    const ac = {};
    const room = toNum(v.currentTemperature);
    if (room != null) ac.roomTemp = Math.round(room * 10) / 10;
    if (entry.kind === 'thermostat') {
      const modeNum = Math.round(toNum(v.targetHeatingCooling) ?? 0);
      ac.on = modeNum !== 0;
      if (THERMOSTAT_MODES[modeNum]) ac.mode = THERMOSTAT_MODES[modeNum];
      const target = toNum(v.targetTemperature);
      if (target != null) ac.target = Math.round(target);
      const accepted = new Set(entry.validModes || Object.keys(THERMOSTAT_MODES).map(Number));
      return {
        online: true,
        ac,
        features: {
          modes: ['cool', 'heat', 'auto'].filter((m) => Object.entries(THERMOSTAT_MODES).some(([k, val]) => val === m && accepted.has(Number(k)))),
          fans: [],
          swing: false,
          sleep: false,
          eco: false,
        },
      };
    }
    const active = typeof v.active === 'boolean' ? (v.active ? 1 : 0) : toNum(v.active);
    if (active != null) ac.on = active === 1;
    const mode = HEATER_COOLER_MODES[Math.round(toNum(v.targetState) ?? 2)] || 'cool';
    ac.mode = mode;
    const cool = toNum(v.coolingThreshold);
    const heat = toNum(v.heatingThreshold);
    if (mode === 'heat' && (heat ?? cool) != null) ac.target = Math.round(heat ?? cool);
    else if (mode === 'auto' && cool != null && heat != null) ac.target = Math.round((cool + heat) / 2);
    else if ((cool ?? heat) != null) ac.target = Math.round(cool ?? heat);
    const speed = toNum(v.rotationSpeed);
    if (speed != null) ac.fan = speed <= 34 ? 'low' : speed <= 67 ? 'medium' : 'high';
    const swing = toNum(v.swing);
    if (swing != null) ac.swing = swing === 1 ? 'swing' : 'off';
    const accepted = new Set(entry.validModes || Object.keys(HEATER_COOLER_MODES).map(Number));
    return {
      online: true,
      ac,
      features: {
        modes: ['cool', 'heat', 'auto'].filter((m) => Object.entries(HEATER_COOLER_MODES).some(([k, val]) => val === m && accepted.has(Number(k)))),
        fans: 'rotationSpeed' in entry.types ? ['low', 'medium', 'high'] : [],
        swing: 'swing' in entry.types,
        sleep: false,
        eco: false,
      },
    };
  }

  if (entry.kind === 'sensor') {
    return { online: true, temperature: toNum(v.currentTemperature) };
  }

  if (entry.kind === 'television') {
    const tv = {};
    const active = typeof v.active === 'boolean' ? (v.active ? 1 : 0) : toNum(v.active);
    if (active != null) tv.on = active === 1;
    const activeId = toNum(v.activeIdentifier);
    if (activeId != null) tv.source = String(Math.round(activeId));
    const sv = entry.speaker?.values || {};
    const vol = toNum(sv.volume);
    if (vol != null) tv.volume = Math.round(clamp(vol, 0, 100));
    if (typeof sv.mute === 'boolean') tv.muted = sv.mute;
    else {
      const m = toNum(sv.mute);
      if (m != null) tv.muted = m !== 0;
    }
    const sHas = entry.speaker?.types || {};
    const hasVolume = 'volume' in sHas && toNum(sv.volumeControlType) !== 0;
    const volumeKind = hasVolume ? 'level' : 'volumeSelector' in sHas ? 'steps' : 'none';
    const keys = [];
    if ('remoteKey' in entry.types) keys.push(...Object.keys(REMOTE_KEYS));
    if (volumeKind !== 'none') keys.push('volumeUp', 'volumeDown');
    if ('mute' in sHas) keys.push('mute');
    if ('active' in entry.types) keys.push('power');
    return {
      online: true,
      tv,
      tvFeatures: {
        power: 'active' in entry.types,
        volume: volumeKind,
        mute: 'mute' in sHas,
        keys,
        apps: [],
        sources: tvInputs(entry),
        text: false,
      },
    };
  }

  return { online: true };
}

export function createHomebridgeService({ storage, requestImpl = defaultHttpRequest, WebSocketImpl = WebSocket, onChange = () => {} } = {}) {
  const httpsAgent = new https.Agent({ rejectUnauthorized: false });
  let config = null;
  let needsSignIn = false;
  let signingIn = null;
  let watched = new Set();
  let catalog = new Map();
  const whiteMode = new Map();
  let socket = null;
  let retryTimer = null;
  let changePending = false;
  let stopped = false;

  async function init() {
    stopSocket();
    needsSignIn = false;
    catalog.clear();
    whiteMode.clear();
    config = await storage.readSecret('homebridge');
    if (config && !stopped) listen();
  }

  function isConnected() {
    return Boolean(config?.url && config?.token);
  }

  function info() {
    if (!config?.url) return { connected: false };
    const out = {
      connected: true,
      url: config.url,
      name: config.name || 'Homebridge',
      version: config.version || '',
      user: config.username || '',
    };
    if (needsSignIn) out.expired = true;
    return out;
  }

  async function call(method, pathname, { body, candidate = config, allowRenew = true } = {}) {
    if (!candidate?.url) throw new Error('Connect Homebridge first');
    const headers = {};
    if (candidate.token) headers.Authorization = `Bearer ${candidate.token}`;
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await requestImpl(`${candidate.url}${pathname}`, { method, headers, body: payload, httpsAgent });
    } catch (err) {
      throw new Error(`Homebridge at ${candidate.url} did not answer: ${err.message}`);
    }
    let json = null;
    try { json = res.text ? JSON.parse(res.text) : null; } catch { json = null; }
    const message = json?.message || '';
    if (res.status >= 200 && res.status < 300) return json;
    if (res.status === 401 && allowRenew && candidate === config) {
      await renewSession();
      return call(method, pathname, { body, candidate: config, allowRenew: false });
    }
    if (res.status === 401) throw new Error('Homebridge ended the session. Connect it again under Connections → Homebridge.');
    if (res.status === 412 && pathname === '/api/auth/login') {
      const err = new Error('Enter the six-digit code from your authenticator app.');
      err.code = 'CODE_REQUIRED';
      throw err;
    }
    if (res.status === 403 && pathname === '/api/auth/login') {
      const err = new Error('Homebridge did not accept this user name and password (or the code).');
      err.code = 'WRONG_CREDENTIALS';
      throw err;
    }
    if (res.status === 403 && pathname === '/api/auth/noauth') {
      throw new Error('This Homebridge asks for a sign-in. Enter your user name and password.');
    }
    if (res.status === 429) {
      throw new Error('Homebridge refuses sign-ins for a while after several wrong attempts. Wait a few minutes and try again.');
    }
    if (res.status === 400 && String(message).toLowerCase().includes('insecure')) {
      throw new Error('Homebridge does not allow controlling accessories yet. Turn on “Enable UI Accessory Control (-I)” in Settings → Startup & Environment and restart Homebridge.');
    }
    if (res.status === 404) {
      throw new Error(`Homebridge does not know ${pathname}. Update the Homebridge UI plugin.`);
    }
    throw new Error(`Homebridge answered ${res.status} ${message || String(res.text || '').slice(0, 160)}`);
  }

  async function signIn(candidate, code) {
    let answer;
    if (candidate.username) {
      const body = { username: candidate.username, password: candidate.password || '' };
      if (code) body.otp = code;
      answer = await call('POST', '/api/auth/login', { body, candidate, allowRenew: false });
    } else {
      answer = await call('POST', '/api/auth/noauth', { candidate, allowRenew: false });
    }
    if (!answer?.access_token) throw new Error('Homebridge did not hand out a session.');
    return answer.access_token;
  }

  async function renewSession() {
    if (signingIn) return signingIn;
    if (!config) throw new Error('Connect Homebridge first');
    signingIn = (async () => {
      try {
        if (config.twoFactor) {
          const err = new Error('Homebridge asks for a two-factor code to sign in again.');
          err.code = 'CODE_REQUIRED';
          throw err;
        }
        const token = await signIn(config, null);
        config.token = token;
        needsSignIn = false;
        await storage.writeSecret('homebridge', config);
        return token;
      } catch (err) {
        if (err.code === 'CODE_REQUIRED' || err.code === 'WRONG_CREDENTIALS') {
          needsSignIn = true;
        }
        throw err;
      } finally {
        signingIn = null;
      }
    })();
    return signingIn;
  }

  function remember(list) {
    const fresh = buildEntries(Array.isArray(list) ? list : []);
    if (fresh.size || (Array.isArray(list) && list.length === 0)) catalog = fresh;
  }

  async function connect({ url: rawUrl, username = '', password = '', code = '' }) {
    const url = normalizeHomebridgeUrl(rawUrl);
    const candidate = { url };
    let settings;
    try {
      settings = (await call('GET', '/api/auth/settings', { candidate, allowRenew: false })) || {};
    } catch (err) {
      if (String(err.message).includes('does not know')) {
        throw new Error(`${url} is not the Homebridge UI. Use the address you open Homebridge’s web page with (port 8581 by default).`);
      }
      throw err;
    }
    const env = settings.env || {};
    if (!env.homebridgeVersion && env.packageName !== 'homebridge-config-ui-x') {
      throw new Error(`${url} answered, but not like the Homebridge UI.`);
    }
    candidate.name = env.homebridgeInstanceName || 'Homebridge';
    candidate.version = env.homebridgeVersion || '';

    const formAuth = settings.formAuth !== false;
    if (formAuth) {
      const user = String(username || '').trim();
      if (!user || !password) throw new Error('Enter the user name and password you sign in to Homebridge with.');
      const otp = String(code || '').replace(/\D/g, '');
      candidate.username = user;
      candidate.password = password;
      candidate.twoFactor = Boolean(otp);
      candidate.token = await signIn(candidate, otp);
    } else {
      candidate.token = await signIn(candidate, null);
    }

    const list = (await call('GET', '/api/accessories', { candidate, allowRenew: false })) || [];
    config = candidate;
    needsSignIn = false;
    await storage.writeSecret('homebridge', candidate);
    remember(list);
    listen();
    return info();
  }

  async function disconnect() {
    config = null;
    needsSignIn = false;
    catalog.clear();
    whiteMode.clear();
    await storage.writeSecret('homebridge', null);
    stopSocket();
  }

  function watch(ids) {
    watched = new Set(ids || []);
  }

  async function devices() {
    const list = (await call('GET', '/api/accessories')) || [];
    remember(list);
    return list.map(mapHomebridgeDevice).filter(Boolean).sort((a, b) => (a.kind + a.name).localeCompare(b.kind + b.name));
  }

  async function read(ids) {
    const idSet = new Set(ids || []);
    if (!idSet.size) return {};
    const list = (await call('GET', '/api/accessories')) || [];
    remember(list);
    const out = {};
    for (const id of idSet) {
      const entry = catalog.get(id);
      if (entry) out[id] = mapHomebridgeReading(entry, whiteMode.has(id) ? whiteMode.get(id) : null);
    }
    return out;
  }

  function clampLimit(entry, name, value) {
    const lim = entry.limits?.[name];
    return lim ? clamp(value, lim[0], lim[1]) : value;
  }

  async function send(kind, id, patch = {}, state = {}) {
    if (!catalog.has(id)) {
      const list = (await call('GET', '/api/accessories')) || [];
      remember(list);
    }
    const entry = catalog.get(id);
    if (!entry) throw new Error('This device is no longer in Homebridge');

    if (entry.kind === 'television') {
      const writes = [];
      if (typeof patch.on === 'boolean' && 'active' in entry.types) writes.push(['tv', 'active', patch.on ? 1 : 0]);
      if (typeof patch.source === 'string' && 'activeIdentifier' in entry.types) {
        writes.push(['tv', 'activeIdentifier', Number(patch.source)]);
      }
      if (typeof patch.volume === 'number' && entry.speaker && 'volume' in entry.speaker.types) {
        writes.push(['speaker', 'volume', Math.round(clamp(patch.volume, 0, 100))]);
      }
      if (typeof patch.muted === 'boolean' && entry.speaker && 'mute' in entry.speaker.types) {
        writes.push(['speaker', 'mute', patch.muted]);
      }
      if (typeof patch.key === 'string') {
        if (patch.key === 'power' && 'active' in entry.types) writes.push(['tv', 'active', state.on === false ? 1 : 0]);
        else if (patch.key === 'mute' && entry.speaker && 'mute' in entry.speaker.types) writes.push(['speaker', 'mute', !state.muted]);
        else if (patch.key === 'volumeUp' && entry.speaker && 'volumeSelector' in entry.speaker.types) writes.push(['speaker', 'volumeSelector', 0]);
        else if (patch.key === 'volumeDown' && entry.speaker && 'volumeSelector' in entry.speaker.types) writes.push(['speaker', 'volumeSelector', 1]);
        else if (patch.key in REMOTE_KEYS && 'remoteKey' in entry.types) writes.push(['tv', 'remoteKey', REMOTE_KEYS[patch.key]]);
      }
      for (const [part, name, value] of writes) {
        const targetId = part === 'speaker' ? entry.speaker.id : id;
        const type = part === 'speaker' ? entry.speaker.types[name] : entry.types[name];
        if (!type) continue;
        await call('PUT', `/api/accessories/${encodeURIComponent(targetId)}`, { body: { characteristicType: type, value } });
      }
      return;
    }

    const writes = [];
    if (kind === 'light') {
      const merged = { ...patch };
      if (merged.on === undefined && (merged.brightness != null || merged.temp != null || merged.color != null)) {
        if (!state.on) merged.on = true;
      }
      if (typeof merged.on === 'boolean') writes.push(['on', merged.on]);
      if (entry.kind === 'light') {
        if (typeof merged.brightness === 'number' && 'brightness' in entry.types) {
          writes.push(['brightness', Math.round(clampLimit(entry, 'brightness', merged.brightness * 100))]);
        }
        if (typeof merged.temp === 'number' && 'colorTemperature' in entry.types) {
          whiteMode.set(id, true);
          writes.push(['colorTemperature', Math.round(clampLimit(entry, 'colorTemperature', mired(merged.temp)))]);
        }
        if (typeof merged.color === 'string' && 'hue' in entry.types && 'saturation' in entry.types) {
          const hsv = hexToHsv(merged.color);
          if (hsv) {
            whiteMode.set(id, false);
            writes.push(['hue', Math.round(hsv.h * 10) / 10]);
            writes.push(['saturation', Math.round(hsv.s * 1000) / 10]);
          }
        }
      }
    } else {
      const mode = patch.mode || state.mode || 'cool';
      if (entry.kind === 'thermostat') {
        if (patch.on === false) writes.push(['targetHeatingCooling', 0]);
        else {
          if (patch.on === true || patch.mode != null) {
            const val = Object.entries(THERMOSTAT_MODES).find(([, m]) => m === mode)?.[0];
            if (val != null) writes.push(['targetHeatingCooling', Number(val)]);
          }
          if (typeof patch.target === 'number') writes.push(['targetTemperature', clampLimit(entry, 'targetTemperature', patch.target)]);
        }
      } else {
        if (typeof patch.on === 'boolean') writes.push(['active', patch.on ? 1 : 0]);
        if (patch.mode != null) {
          const val = Object.entries(HEATER_COOLER_MODES).find(([, m]) => m === mode)?.[0];
          if (val != null) writes.push(['targetState', Number(val)]);
        }
        const t = typeof patch.target === 'number' ? patch.target : patch.mode != null ? toNum(state.target) : null;
        if (t != null) {
          if (mode === 'heat') writes.push(['heatingThreshold', clampLimit(entry, 'heatingThreshold', t)]);
          else if (mode === 'auto') {
            if ('heatingThreshold' in entry.types) writes.push(['heatingThreshold', clampLimit(entry, 'heatingThreshold', t - 1)]);
            if ('coolingThreshold' in entry.types) writes.push(['coolingThreshold', clampLimit(entry, 'coolingThreshold', t + 1)]);
          } else writes.push(['coolingThreshold', clampLimit(entry, 'coolingThreshold', t)]);
        }
        if (patch.fan && 'rotationSpeed' in entry.types) {
          const speed = { low: 33, medium: 66, high: 100, turbo: 100 }[patch.fan] ?? 66;
          writes.push(['rotationSpeed', clampLimit(entry, 'rotationSpeed', speed)]);
        }
        if (patch.swing && 'swing' in entry.types) writes.push(['swing', patch.swing === 'off' ? 0 : 1]);
      }
    }

    for (const [name, value] of writes) {
      const type = entry.types[name];
      if (!type) continue;
      const updated = await call('PUT', `/api/accessories/${encodeURIComponent(id)}`, { body: { characteristicType: type, value } });
      if (updated && typeof updated === 'object') {
        const fresh = parseEntry(updated);
        if (fresh) catalog.set(id, fresh);
      }
    }
  }

  function watchedServices() {
    const out = new Set(watched);
    for (const id of watched) {
      const entry = catalog.get(id);
      if (entry?.kind !== 'television') continue;
      if (entry.speaker?.id) out.add(entry.speaker.id);
      for (const inp of entry.inputs || []) out.add(inp.id);
    }
    return out;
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

  function listen() {
    stopSocket();
    if (stopped || !isConnected()) return;
    let wsUrl;
    try {
      const parsed = new URL(`${config.url}/socket.io/`);
      parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      parsed.searchParams.set('EIO', '4');
      parsed.searchParams.set('transport', 'websocket');
      parsed.searchParams.set('token', config.token);
      wsUrl = parsed.toString();
    } catch {
      return;
    }
    let ws;
    try {
      ws = new WebSocketImpl(wsUrl, { rejectUnauthorized: false });
    } catch {
      return;
    }
    socket = ws;
    let quietUntil = Infinity;
    let refused = false;
    ws.on('message', (data) => {
      if (socket !== ws) return;
      const frame = String(data);
      if (frame === '2') { ws.send('3'); return; }
      if (frame.startsWith('0{')) { ws.send('40/accessories,'); return; }
      if (frame.startsWith('40/accessories')) {
        ws.send('42/accessories,["get-accessories"]');
        quietUntil = Date.now() + 5000;
        return;
      }
      if (frame.startsWith('44/accessories') || frame.startsWith('41/accessories')) {
        refused = true;
        ws.close();
        return;
      }
      if (frame.startsWith('42/accessories,["accessories-data"') && Date.now() > quietUntil && !changePending) {
        const wsSet = watchedServices();
        for (const id of wsSet) {
          if (frame.includes(id)) {
            changePending = true;
            setTimeout(() => {
              changePending = false;
              onChange();
            }, 400);
            break;
          }
        }
      }
    });
    ws.on('error', () => { /* close handles reconnect */ });
    ws.on('close', () => {
      if (socket !== ws) return;
      socket = null;
      if (stopped || !config) return;
      retryTimer = setTimeout(async () => {
        if (refused) {
          await renewSession().catch(() => {});
        }
        if (!stopped && config && !needsSignIn) listen();
      }, refused ? 2000 : 10_000);
    });
  }

  function dispose() {
    stopped = true;
    stopSocket();
    httpsAgent.destroy();
  }

  return {
    id: 'homebridge',
    title: 'Homebridge',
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
    dispose,
  };
}
