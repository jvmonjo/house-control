import https from 'node:https';
import { clamp, hexToXy, kelvin, mired, xyToHex } from '../color.js';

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
    .replace(/\/+$/, '');
}

export function mapHueLightState(light) {
  const out = {};
  if (typeof light?.on?.on === 'boolean') out.on = light.on.on;
  if (typeof light?.dimming?.brightness === 'number') {
    out.brightness = clamp(light.dimming.brightness / 100, 0.05, 1);
  }
  const ct = light?.color_temperature;
  if (ct?.mirek_valid === true && typeof ct.mirek === 'number') {
    out.temp = clamp(kelvin(ct.mirek), 2200, 6500);
    out.color = null;
  } else if (typeof light?.color?.xy?.x === 'number' && typeof light?.color?.xy?.y === 'number') {
    out.color = xyToHex(light.color.xy.x, light.color.xy.y);
  }
  return out;
}

export function buildHueLightBody(patch = {}) {
  const body = {};
  if (typeof patch.on === 'boolean') body.on = { on: patch.on };
  if (typeof patch.brightness === 'number') body.dimming = { brightness: Math.round(clamp(patch.brightness, 0, 1) * 1000) / 10 };
  if (typeof patch.temp === 'number') body.color_temperature = { mirek: Math.round(mired(patch.temp)) };
  if (typeof patch.color === 'string') {
    const xy = hexToXy(patch.color);
    if (xy) body.color = { xy };
  }
  return body;
}

export function mapHueLightDevice(light) {
  if (!light?.id) return null;
  const caps = [];
  if (light.dimming) caps.push('brightness');
  if (light.color_temperature) caps.push('temp');
  if (light.color) caps.push('color');
  const archetype = (light.metadata?.archetype || 'light').replace(/_/g, ' ');
  return {
    id: light.id,
    name: light.metadata?.name || 'Hue light',
    kind: 'light',
    service: 'hue',
    capabilities: caps,
    detail: `${archetype} · ${caps.length ? caps.join(', ') : 'on/off'}`,
  };
}

function mapHueTemperature(sensor) {
  const t = sensor?.temperature;
  if (typeof t?.temperature_report?.temperature === 'number') return t.temperature_report.temperature;
  if (typeof t?.temperature === 'number') return t.temperature;
  return null;
}

function roomIndex(rooms = []) {
  const out = {};
  for (const room of rooms) {
    const name = room?.metadata?.name;
    if (!name) continue;
    for (const child of room.children || []) {
      if (child?.rid) out[child.rid] = name;
    }
  }
  return out;
}

export function createHueService({ storage, requestImpl = httpsRequest, fetchImpl = fetch, onChange = () => {} } = {}) {
  // Hue Bridges use a self-signed certificate on the local network.
  const agent = new https.Agent({ rejectUnauthorized: false });
  let config = null;
  let watched = new Set();
  let streamReq = null;
  let retryTimer = null;
  let stopped = false;

  async function init() {
    stopStream();
    config = await storage.readSecret('hue');
    if (config && !stopped) listen();
  }

  function isConnected() {
    return Boolean(config?.host && config?.key);
  }

  function info() {
    if (!isConnected()) return { connected: false };
    return {
      connected: true,
      host: config.host,
      name: config.name || 'Hue Bridge',
      bridgeId: config.bridgeId || '',
    };
  }

  async function call(method, pathname, body, target = config) {
    if (!target?.host || !target?.key) throw new Error('Pair a Hue Bridge first');
    const headers = { 'hue-application-key': target.key };
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await requestImpl(`https://${target.host}${pathname}`, { method, headers, body: payload, agent });
    } catch (err) {
      throw new Error(`The Hue Bridge at ${target.host} did not answer: ${err.message}`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error('The Hue Bridge no longer accepts this key. Pair it again.');
    }
    let json = {};
    try { json = res.text ? JSON.parse(res.text) : {}; } catch { json = {}; }
    if (res.status < 200 || res.status >= 300) {
      const reason = json?.errors?.[0]?.description || `status ${res.status}`;
      throw new Error(`Hue: ${reason}`);
    }
    return json;
  }

  async function getList(pathname, target = config) {
    const json = await call('GET', pathname, undefined, target);
    return Array.isArray(json?.data) ? json.data : [];
  }

  async function pair({ host: rawHost, bridgeId, name }) {
    const host = cleanHost(rawHost);
    if (!host) throw new Error('Enter the bridge’s address');
    let res;
    try {
      res = await requestImpl(`https://${host}/api`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ devicetype: 'house_control#docker', generateclientkey: true }),
        agent,
      });
    } catch (err) {
      throw new Error(`No Hue Bridge answered at ${host}: ${err.message}`);
    }
    let parsed;
    try { parsed = JSON.parse(res.text); } catch { parsed = []; }
    const answer = Array.isArray(parsed) ? parsed[0] || {} : {};
    if (answer.error) {
      if (answer.error.type === 101) {
        const err = new Error('Press the round button on the Hue Bridge.');
        err.code = 'BUTTON_NOT_PRESSED';
        throw err;
      }
      throw new Error(`The bridge said: ${answer.error.description || 'error'}`);
    }
    const key = answer?.success?.username;
    if (!key) throw new Error(`The bridge at ${host} did not answer like a Hue Bridge`);

    const paired = { host, key, bridgeId: bridgeId || '', name: name || 'Hue Bridge' };
    try {
      const [bridges, deviceList] = await Promise.all([
        getList('/clip/v2/resource/bridge', paired),
        getList('/clip/v2/resource/device', paired),
      ]);
      const bridge = bridges[0];
      if (bridge) {
        paired.bridgeId = bridge.bridge_id || paired.bridgeId;
        const dev = deviceList.find((d) => (d.services || []).some((s) => s.rid === bridge.id));
        if (dev?.metadata?.name) paired.name = dev.metadata.name;
      }
    } catch { /* keep defaults */ }

    config = paired;
    await storage.writeSecret('hue', paired);
    listen();
    return info();
  }

  async function disconnect() {
    config = null;
    await storage.writeSecret('hue', null);
    stopStream();
  }

  function watch(ids) {
    watched = new Set(ids || []);
  }

  async function devices() {
    const [lights, rooms, sensors, hardware, links] = await Promise.all([
      getList('/clip/v2/resource/light'),
      getList('/clip/v2/resource/room'),
      getList('/clip/v2/resource/temperature'),
      getList('/clip/v2/resource/device'),
      getList('/clip/v2/resource/zigbee_connectivity'),
    ]);
    const roomOf = roomIndex(rooms);
    const deviceNames = {};
    for (const d of hardware) {
      if (d?.id && d?.metadata?.name) deviceNames[d.id] = d.metadata.name;
    }
    const offline = new Set(
      links.filter((l) => l.status !== 'connected').map((l) => l.owner?.rid).filter(Boolean),
    );
    const out = [];
    for (const light of lights) {
      const d = mapHueLightDevice(light);
      if (!d) continue;
      const owner = light.owner?.rid || '';
      if (roomOf[owner]) d.room = roomOf[owner];
      d.online = !offline.has(owner);
      out.push(d);
    }
    for (const sensor of sensors) {
      if (!sensor?.id) continue;
      const owner = sensor.owner?.rid || '';
      out.push({
        id: sensor.id,
        name: deviceNames[owner] || 'Hue sensor',
        kind: 'sensor',
        service: 'hue',
        room: roomOf[owner],
        detail: 'temperature sensor',
        online: !offline.has(owner),
      });
    }
    return out.sort((a, b) => (a.kind + a.name).localeCompare(b.kind + b.name));
  }

  async function read(ids) {
    const idSet = new Set(ids || []);
    if (!idSet.size) return {};
    const [lights, sensors] = await Promise.all([
      getList('/clip/v2/resource/light'),
      getList('/clip/v2/resource/temperature'),
    ]);
    const out = {};
    for (const light of lights) {
      if (idSet.has(light.id)) out[light.id] = { online: true, light: mapHueLightState(light) };
    }
    for (const sensor of sensors) {
      if (idSet.has(sensor.id)) out[sensor.id] = { online: true, temperature: mapHueTemperature(sensor) };
    }
    return out;
  }

  async function send(kind, id, patch, state = {}) {
    if (kind !== 'light') throw new Error('Hue has no air conditioners');
    const merged = { ...patch };
    if (merged.on === undefined && (merged.brightness != null || merged.temp != null || merged.color != null)) {
      if (!state.on) merged.on = true;
    }
    const body = buildHueLightBody(merged);
    if (!Object.keys(body).length) return;
    const answer = await call('PUT', `/clip/v2/resource/light/${encodeURIComponent(id)}`, body);
    if (Array.isArray(answer?.errors) && answer.errors.length) {
      throw new Error(`Hue: ${answer.errors[0].description || 'the bridge refused the change'}`);
    }
  }

  async function discover() {
    try {
      const res = await fetchImpl('https://discovery.meethue.com', { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return [];
      const list = await res.json();
      if (!Array.isArray(list)) return [];
      return list
        .filter((b) => b?.internalipaddress)
        .map((b) => ({
          host: b.internalipaddress,
          bridgeId: b.id || '',
          name: b.name || 'Hue Bridge',
        }));
    } catch {
      return [];
    }
  }

  function stopStream() {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (streamReq) {
      const r = streamReq;
      streamReq = null;
      try { r.destroy(); } catch { /* ignore */ }
    }
  }

  function scheduleReconnect() {
    if (stopped || !isConnected()) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (!stopped && isConnected()) listen();
    }, 10_000);
  }

  function listen() {
    stopStream();
    if (stopped || !isConnected()) return;
    const url = new URL(`https://${config.host}/eventstream/clip/v2`);
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname,
        method: 'GET',
        headers: {
          'hue-application-key': config.key,
          Accept: 'text/event-stream',
        },
        agent,
      },
      (res) => {
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            for (const id of watched) {
              if (line.includes(id)) {
                onChange();
                break;
              }
            }
          }
        });
        res.on('end', () => {
          if (streamReq === req) {
            streamReq = null;
            scheduleReconnect();
          }
        });
        res.on('error', () => {
          if (streamReq === req) {
            streamReq = null;
            scheduleReconnect();
          }
        });
      },
    );
    streamReq = req;
    req.on('error', () => {
      if (streamReq === req) {
        streamReq = null;
        scheduleReconnect();
      }
    });
    req.end();
  }

  function dispose() {
    stopped = true;
    stopStream();
    agent.destroy();
  }

  return {
    id: 'hue',
    title: 'Philips Hue',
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
