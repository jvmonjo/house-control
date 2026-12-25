import https from 'node:https';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { clamp, hexToHsv, hsvToHex } from '../color.js';
import { mdnsBrowse } from './tv/discovery.js';

// IKEA DIRIGERA hub, straight over the LAN — no Home Assistant in between.
// The hub's local API (reverse-engineered, undocumented by IKEA) lives at
// https://<hub>:8443/v1 with a self-signed certificate. Pairing is OAuth
// with PKCE and needs the hub's physical button; the access token it gives
// is kept as an encrypted secret, like the Hue key.

function httpsRequest(urlString, { method = 'GET', headers = {}, body, timeout = 8000, agent } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent,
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

function cleanHost(raw) {
  return String(raw || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .replace(/:8443$/, '');
}

export function pkcePair(randomBytes = crypto.randomBytes) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

const attrsOf = (d) => d?.attributes || {};
const canReceive = (d) => d?.capabilities?.canReceive || [];

// DIRIGERA device types we can show. Remotes/controllers and the gateway
// itself are skipped: they have no state the plan can use.
export function mapIkeaDevice(d) {
  if (!d?.id) return null;
  const a = attrsOf(d);
  const type = d.deviceType || d.type || '';
  const base = {
    id: d.id,
    name: a.customName || a.model || 'IKEA device',
    service: 'ikea',
    room: d.room?.name || undefined,
    online: d.isReachable !== false,
  };
  if (type === 'light' || type === 'outlet') {
    const caps = [];
    if (canReceive(d).includes('lightLevel') || typeof a.lightLevel === 'number') caps.push('brightness');
    if (canReceive(d).includes('colorTemperature') || typeof a.colorTemperature === 'number') caps.push('temp');
    if (canReceive(d).includes('colorHue') || typeof a.colorHue === 'number') caps.push('color');
    return {
      ...base,
      kind: 'light',
      capabilities: caps,
      detail: `${a.model || type} · ${caps.length ? caps.join(', ') : 'on/off'}`,
    };
  }
  if (type === 'blinds') {
    return { ...base, kind: 'blind', detail: `${a.model || 'blind'} · blind` };
  }
  if (type === 'openCloseSensor') {
    return { ...base, kind: 'contact', detail: `${a.model || 'sensor'} · contact sensor` };
  }
  if (type === 'motionSensor') {
    return { ...base, kind: 'contact', detail: `${a.model || 'sensor'} · motion sensor` };
  }
  if (type === 'environmentSensor') {
    return { ...base, kind: 'sensor', detail: `${a.model || 'sensor'} · temperature sensor` };
  }
  return null;
}

export function mapIkeaReading(d) {
  const a = attrsOf(d);
  const type = d?.deviceType || d?.type || '';
  const online = d?.isReachable !== false;
  const reading = { online };
  if (type === 'light' || type === 'outlet') {
    const light = {};
    if (typeof a.isOn === 'boolean') light.on = a.isOn;
    if (typeof a.lightLevel === 'number') light.brightness = clamp(a.lightLevel / 100, 0.05, 1);
    if (a.colorMode === 'color' && typeof a.colorHue === 'number') {
      light.color = hsvToHex(a.colorHue, clamp(a.colorSaturation ?? 1, 0, 1));
    } else if (typeof a.colorTemperature === 'number') {
      light.temp = clamp(a.colorTemperature, 2200, 6500);
      light.color = null;
    }
    reading.light = light;
  } else if (type === 'blinds') {
    // DIRIGERA counts 0 = fully up/open, 100 = fully down/closed, which is
    // House Control's own direction (0 up, 1 down) scaled to a fraction.
    const blind = {
      moving: a.blindsState === 'up' || a.blindsState === 'down',
      dir: a.blindsState === 'down' ? 1 : a.blindsState === 'up' ? -1 : 0,
    };
    if (online && typeof a.blindsCurrentLevel === 'number') {
      blind.blind = clamp(a.blindsCurrentLevel / 100, 0, 1);
    }
    reading.blind = blind;
  } else if (type === 'openCloseSensor') {
    reading.contact = online && typeof a.isOpen === 'boolean' ? { open: a.isOpen } : { online: false };
  } else if (type === 'motionSensor') {
    reading.contact = online && typeof a.isDetected === 'boolean' ? { open: a.isDetected } : { online: false };
  } else if (type === 'environmentSensor') {
    reading.temperature = typeof a.currentTemperature === 'number' ? a.currentTemperature : null;
  }
  return reading;
}

export function buildIkeaLightAttributes(patch = {}) {
  const attributes = {};
  if (typeof patch.on === 'boolean') attributes.isOn = patch.on;
  if (typeof patch.brightness === 'number') {
    attributes.lightLevel = Math.round(clamp(patch.brightness, 0.01, 1) * 100);
  }
  if (typeof patch.temp === 'number') attributes.colorTemperature = Math.round(clamp(patch.temp, 2200, 6500));
  if (typeof patch.color === 'string') {
    const hsv = hexToHsv(patch.color);
    if (hsv) {
      attributes.colorHue = Math.round(hsv.h);
      attributes.colorSaturation = Math.round(clamp(hsv.s, 0, 1) * 100) / 100;
    }
  }
  return attributes;
}

export function buildIkeaBlindAttributes(patch = {}) {
  if (patch.action === 'stop') return { blindsState: 'stopped' };
  if (patch.action === 'up') return { blindsTargetLevel: 0 };
  if (patch.action === 'down') return { blindsTargetLevel: 100 };
  if (typeof patch.blind === 'number') {
    return { blindsTargetLevel: Math.round(clamp(patch.blind, 0, 1) * 100) };
  }
  return {};
}

export function createIkeaService({ storage, requestImpl = httpsRequest, browseImpl = mdnsBrowse, onChange = () => {} } = {}) {
  // The DIRIGERA hub uses a self-signed certificate on the local network.
  const agent = new https.Agent({ rejectUnauthorized: false });
  let config = null;
  let watched = new Set();
  let socket = null;
  let retryTimer = null;
  let stopped = false;

  async function init() {
    stopSocket();
    config = await storage.readSecret('ikea');
    if (config && !stopped) listen();
  }

  function isConnected() {
    return Boolean(config?.host && config?.token);
  }

  function info() {
    if (!isConnected()) return { connected: false };
    return { connected: true, host: config.host, name: config.name || 'DIRIGERA' };
  }

  async function call(method, pathname, body, target = config) {
    if (!target?.host) throw new Error('Pair a DIRIGERA hub first');
    const headers = {};
    if (target.token) headers.Authorization = `Bearer ${target.token}`;
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await requestImpl(`https://${target.host}:8443${pathname}`, { method, headers, body: payload, agent });
    } catch (err) {
      throw new Error(`The DIRIGERA hub at ${target.host} did not answer: ${err.message}`);
    }
    let json = {};
    try { json = res.text ? JSON.parse(res.text) : {}; } catch { json = {}; }
    if (res.status === 401 || res.status === 403) {
      throw new Error('The DIRIGERA hub no longer accepts this token. Pair it again.');
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`IKEA: ${json?.message || json?.error || `status ${res.status}`}`);
    }
    return json;
  }

  // One pairing attempt: ask for a code (the hub only grants it shortly
  // after its button is pressed), then trade it for the access token. The
  // UI retries like the Hue flow while it waits for the press.
  async function pair({ host: rawHost, name }) {
    const host = cleanHost(rawHost);
    if (!host) throw new Error('Enter the hub’s address');
    const { verifier, challenge } = pkcePair();
    let authorize;
    try {
      authorize = await requestImpl(`https://${host}:8443/v1/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audience: 'homesmart.local',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        }),
        agent,
        timeout: 10_000,
      });
    } catch (err) {
      if (/timed out/i.test(err.message)) {
        const waiting = new Error('Press the button on the DIRIGERA hub.');
        waiting.code = 'BUTTON_NOT_PRESSED';
        throw waiting;
      }
      throw new Error(`No DIRIGERA hub answered at ${host}: ${err.message}`);
    }
    let code = null;
    try { code = JSON.parse(authorize.text)?.code; } catch { code = null; }
    if (!code) {
      if (authorize.status >= 400 && authorize.status < 500) {
        const waiting = new Error('Press the button on the DIRIGERA hub.');
        waiting.code = 'BUTTON_NOT_PRESSED';
        throw waiting;
      }
      throw new Error(`The hub at ${host} did not answer like a DIRIGERA hub`);
    }
    const tokenAnswer = await call('POST', '/v1/oauth/token', {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
    }, { host });
    const token = tokenAnswer?.access_token;
    if (!token) throw new Error('The DIRIGERA hub did not hand over a token');

    const paired = { host, token, name: name || 'DIRIGERA' };
    try {
      const devices = await call('GET', '/v1/devices', undefined, paired);
      const gateway = (Array.isArray(devices) ? devices : [])
        .find((d) => (d.deviceType || d.type) === 'gateway');
      if (gateway?.attributes?.customName) paired.name = gateway.attributes.customName;
    } catch { /* keep defaults */ }

    config = paired;
    await storage.writeSecret('ikea', paired);
    listen();
    return info();
  }

  async function disconnect() {
    config = null;
    await storage.writeSecret('ikea', null);
    stopSocket();
  }

  function watch(ids) {
    watched = new Set(ids || []);
  }

  async function listDevices() {
    const devices = await call('GET', '/v1/devices');
    return Array.isArray(devices) ? devices : [];
  }

  async function devices() {
    const out = [];
    for (const d of await listDevices()) {
      const mapped = mapIkeaDevice(d);
      if (mapped) out.push(mapped);
    }
    return out.sort((a, b) => (a.kind + a.name).localeCompare(b.kind + b.name));
  }

  async function read(ids) {
    const idSet = new Set(ids || []);
    if (!idSet.size) return {};
    const out = {};
    for (const d of await listDevices()) {
      if (idSet.has(d.id)) out[d.id] = mapIkeaReading(d);
    }
    return out;
  }

  async function send(kind, id, patch, state = {}) {
    let attributes;
    if (kind === 'light') {
      const merged = { ...patch };
      if (merged.on === undefined && (merged.brightness != null || merged.temp != null || merged.color != null)) {
        if (!state.on) merged.on = true;
      }
      attributes = buildIkeaLightAttributes(merged);
    } else if (kind === 'blind') {
      attributes = buildIkeaBlindAttributes(patch);
    } else {
      throw new Error(`IKEA has no ${kind} devices House Control can drive`);
    }
    if (!Object.keys(attributes).length) return;
    await call('PATCH', `/v1/devices/${encodeURIComponent(id)}`, [{ attributes }]);
  }

  async function discover() {
    try {
      const found = await browseImpl('_ihsp._tcp', 3);
      return found.map((f) => ({ host: f.host, name: 'DIRIGERA' }));
    } catch {
      return [];
    }
  }

  function stopSocket() {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (socket) {
      const s = socket;
      socket = null;
      try { s.terminate(); } catch { /* ignore */ }
    }
  }

  function scheduleReconnect() {
    if (stopped || !isConnected()) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (!stopped && isConnected()) listen();
    }, 10_000);
    retryTimer.unref?.();
  }

  function listen() {
    stopSocket();
    if (stopped || !isConnected()) return;
    let ws;
    try {
      ws = new WebSocket(`wss://${config.host}:8443/v1`, {
        rejectUnauthorized: false,
        headers: { Authorization: `Bearer ${config.token}` },
      });
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.on('message', (data) => {
      const text = String(data);
      for (const id of watched) {
        if (text.includes(id)) {
          onChange();
          break;
        }
      }
    });
    ws.on('close', () => {
      if (socket === ws) {
        socket = null;
        scheduleReconnect();
      }
    });
    ws.on('error', () => {
      if (socket === ws) {
        socket = null;
        scheduleReconnect();
      }
    });
  }

  function dispose() {
    stopped = true;
    stopSocket();
    agent.destroy();
  }

  return {
    id: 'ikea',
    title: 'IKEA DIRIGERA',
    controlsDevices: true,
    init,
    isConnected,
    info,
    pair,
    disconnect,
    watch,
    devices,
    read,
    send,
    discover,
    dispose,
  };
}
