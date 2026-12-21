export function normalizeGo2rtcUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('Enter the address of your go2rtc server, for example http://go2rtc:1984');
  if (!s.includes('://')) s = `http://${s}`;
  while (s.endsWith('/')) s = s.slice(0, -1);
  let url;
  try {
    url = new URL(s);
  } catch {
    throw new Error(`"${raw}" is not a valid web address`);
  }
  if (!url.hostname || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`"${raw}" is not a valid web address`);
  }
  const host = url.hostname.toLowerCase();
  if (
    !url.port &&
    url.protocol === 'http:' &&
    (host === 'go2rtc' || host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local'))
  ) {
    url.port = '1984';
  }
  return url.origin;
}

export function prettifyStreamName(name) {
  const raw = String(name || '').trim();
  if (!raw) return 'Camera';
  const spaced = raw.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!spaced) return raw;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function summarizeProducers(entry) {
  const producers = Array.isArray(entry?.producers) ? entry.producers : [];
  if (!producers.length) return 'go2rtc stream';
  const parts = [];
  for (const p of producers) {
    const rawUrl = String(p?.url || '');
    const proto = rawUrl.includes(':') ? rawUrl.split(':')[0].toLowerCase() : '';
    if (proto && !parts.includes(proto)) parts.push(proto);
    if (Array.isArray(p?.medias)) {
      for (const m of p.medias) {
        const label = String(m || '').trim();
        if (label && parts.length < 3 && !parts.includes(label)) parts.push(label);
      }
    }
  }
  return parts.length ? `go2rtc · ${parts.join(', ')}` : 'go2rtc stream';
}

const DISALLOWED_HOMEKIT_PINS = new Set([
  '00000000', '11111111', '22222222', '33333333', '44444444',
  '55555555', '66666666', '77777777', '88888888', '99999999',
  '12345678', '87654321',
]);

export function formatHomekitPin(rawPin) {
  const cleaned = String(rawPin ?? '').replace(/[\s-]+/g, '').trim() || '19550224';
  if (!/^\d{8}$/.test(cleaned)) {
    const err = new Error('HomeKit PIN must contain exactly 8 digits');
    err.status = 400;
    throw err;
  }
  if (DISALLOWED_HOMEKIT_PINS.has(cleaned)) {
    const err = new Error('Apple Home rejects trivial HomeKit PINs such as 12345678 or repeated digits');
    err.status = 400;
    throw err;
  }
  return {
    raw: cleaned,
    display: `${cleaned.slice(0, 3)}-${cleaned.slice(3, 5)}-${cleaned.slice(5)}`,
  };
}

function unquoteYamlValue(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return s.replace(/\s+#.*$/, '').trim();
}

export function parseGo2rtcHomekitConfig(yamlText) {
  const lines = String(yamlText || '').replace(/\r\n/g, '\n').split('\n');
  const out = {};
  let inHomekit = false;
  let current = null;
  let inPairings = false;

  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^\S/.test(line)) {
      inHomekit = /^homekit\s*:\s*(#.*)?$/.test(line.trim());
      current = null;
      inPairings = false;
      continue;
    }
    if (!inHomekit) continue;

    const streamMatch = line.match(/^  ([a-zA-Z0-9._-]+)\s*:\s*(.*)$/);
    if (streamMatch) {
      current = streamMatch[1];
      inPairings = false;
      out[current] = {
        pin: '19550224',
        pinDisplay: '195-50-224',
        name: '',
        paired: false,
        pairingsCount: 0,
      };
      continue;
    }
    if (!current) continue;

    const kvMatch = line.match(/^    ([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (kvMatch) {
      const key = kvMatch[1];
      const val = kvMatch[2].trim();
      inPairings = false;
      if (key === 'pin') {
        const clean = unquoteYamlValue(val).replace(/[\s-]+/g, '');
        if (/^\d{8}$/.test(clean)) {
          out[current].pin = clean;
          out[current].pinDisplay = `${clean.slice(0, 3)}-${clean.slice(3, 5)}-${clean.slice(5)}`;
        }
      } else if (key === 'name') {
        out[current].name = unquoteYamlValue(val);
      } else if (key === 'pairings') {
        if (val.startsWith('[') && val.endsWith(']')) {
          const inner = val.slice(1, -1).trim();
          const count = inner ? inner.split(',').filter((x) => x.trim()).length : 0;
          out[current].pairingsCount = count;
          out[current].paired = count > 0;
        } else {
          inPairings = true;
        }
      }
      continue;
    }

    if (inPairings && /^\s{4,}-\s+\S/.test(line)) {
      out[current].pairingsCount += 1;
      out[current].paired = true;
    }
  }
  return out;
}

export function removeHomekitEntryFromYaml(yamlText, streamName) {
  const target = String(streamName || '').trim();
  const lines = String(yamlText || '').replace(/\r\n/g, '\n').split('\n');
  const result = [];
  let inHomekit = false;
  let skipping = false;

  for (const line of lines) {
    if (/^\S/.test(line)) {
      inHomekit = /^homekit\s*:\s*(#.*)?$/.test(line.trim());
      skipping = false;
      result.push(line);
      continue;
    }
    if (inHomekit) {
      const streamMatch = line.match(/^  ([a-zA-Z0-9._-]+)\s*:\s*(.*)$/);
      if (streamMatch) {
        skipping = streamMatch[1] === target;
        if (!skipping) result.push(line);
        continue;
      }
      if (skipping) {
        continue;
      }
    }
    result.push(line);
  }
  return result.join('\n');
}

export function createGo2rtcService({
  storage,
  fetchImpl = fetch,
  defaultUrl = process.env.GO2RTC_URL || '',
  onChange = () => {},
} = {}) {
  let config = null;

  async function init() {
    config = await storage.readSecret('go2rtc');
  }

  function isConnected() {
    return Boolean(config?.url);
  }

  function authHeaders(candidate = config) {
    const user = candidate?.username || '';
    const pass = candidate?.password || '';
    if (!user && !pass) return {};
    const token = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
    return { Authorization: `Basic ${token}` };
  }

  function info() {
    if (!isConnected()) return { connected: false };
    return {
      connected: true,
      url: config.url,
      version: config.version || '',
      hasAuth: Boolean(config.username || config.password),
    };
  }

  async function request(method, pathname, { candidate = config, binary = false, raw = false, body, contentType = '', timeoutMs = 10_000 } = {}) {
    if (!candidate?.url) throw new Error('Connect go2rtc first');
    const headers = authHeaders(candidate);
    if (contentType) headers['Content-Type'] = contentType;
    const initOpts = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined) initOpts.body = body;
    let res;
    try {
      res = await fetchImpl(`${candidate.url}${pathname}`, initOpts);
    } catch (err) {
      throw new Error(`go2rtc at ${candidate.url} did not answer: ${err.message}`);
    }
    if (res.status === 401) {
      throw new Error('go2rtc refused the credentials. Check the username and password.');
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`go2rtc answered ${res.status}${text ? ` ${text.slice(0, 160)}` : ''}`);
      err.status = res.status;
      throw err;
    }
    if (binary) return Buffer.from(await res.arrayBuffer());
    const text = await res.text();
    if (raw) return text;
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async function discover() {
    const candidates = [...new Set([defaultUrl, 'http://go2rtc:1984', 'http://127.0.0.1:1984'].map((u) => String(u || '').trim()).filter(Boolean))];
    const found = [];
    await Promise.all(
      candidates.map(async (raw) => {
        let base;
        try { base = normalizeGo2rtcUrl(raw); } catch { return; }
        try {
          const res = await fetchImpl(`${base}/api`, { signal: AbortSignal.timeout(1500) });
          if (!res.ok) return;
          const data = await res.json().catch(() => null);
          found.push({
            url: base,
            name: 'go2rtc',
            version: data?.version ? String(data.version) : '',
          });
        } catch {
          // unreachable candidate
        }
      }),
    );
    return found;
  }

  async function connect({ url: rawUrl, username = '', password = '' } = {}) {
    const url = normalizeGo2rtcUrl(rawUrl);
    const candidate = {
      url,
      username: String(username || '').trim(),
      password: String(password || ''),
      version: '',
    };
    try {
      const about = await request('GET', '/api', { candidate, timeoutMs: 6000 });
      if (about && typeof about === 'object' && about.version) {
        candidate.version = String(about.version);
      }
    } catch (err) {
      if (err.status === 404) {
        await request('GET', '/api/streams', { candidate, timeoutMs: 6000 });
      } else {
        throw err;
      }
    }
    config = candidate;
    await storage.writeSecret('go2rtc', candidate);
    onChange();
    return info();
  }

  async function disconnect() {
    config = null;
    await storage.writeSecret('go2rtc', null);
    onChange();
  }

  async function devices() {
    const streams = (await request('GET', '/api/streams')) || {};
    if (typeof streams !== 'object' || Array.isArray(streams)) return [];
    return Object.entries(streams)
      .map(([streamId, entry]) => ({
        id: streamId,
        name: prettifyStreamName(streamId),
        kind: 'camera',
        service: 'go2rtc',
        online: true,
        detail: summarizeProducers(entry),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async function read(ids) {
    const idList = [...(ids || [])];
    if (!idList.length) return {};
    const streams = (await request('GET', '/api/streams')) || {};
    const out = {};
    for (const id of idList) {
      const exists = Boolean(streams && typeof streams === 'object' && Object.prototype.hasOwnProperty.call(streams, id));
      out[id] = {
        online: exists,
        camera: { online: exists, on: true },
        cameraFeatures: {
          privacy: false,
          motion: false,
          record: false,
          night: false,
          flip: false,
          led: false,
          ptz: false,
          snapshot: true,
          stream: true,
        },
      };
    }
    return out;
  }

  async function addStream({ name, src } = {}) {
    const cleanName = String(name || '').trim();
    const cleanSrc = String(src || '').trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(cleanName)) {
      const err = new Error('Stream name may only contain letters, numbers, dots, dashes and underscores');
      err.status = 400;
      throw err;
    }
    if (!cleanSrc) {
      const err = new Error('Enter a stream source URL (for example rtsp://... or homekit://...)');
      err.status = 400;
      throw err;
    }
    await request('PUT', `/api/streams?name=${encodeURIComponent(cleanName)}&src=${encodeURIComponent(cleanSrc)}`);
    onChange();
    return { ok: true, name: cleanName };
  }

  async function cameraSnapshot(streamId) {
    const id = String(streamId || '').trim();
    if (!id) throw new Error('Missing go2rtc stream id');
    const buf = await request('GET', `/api/frame.jpeg?src=${encodeURIComponent(id)}`, { binary: true });
    if (!buf || !buf.length) throw new Error(`go2rtc sent no image for ${id}`);
    return buf;
  }

  async function cameraStream(streamId) {
    if (!isConnected()) return null;
    const id = String(streamId || '').trim();
    if (!id) return null;
    return {
      kind: 'mp4',
      url: `${config.url}/api/stream.mp4?src=${encodeURIComponent(id)}`,
      hlsUrl: `${config.url}/api/stream.m3u8?src=${encodeURIComponent(id)}`,
      headers: authHeaders(),
    };
  }

  async function restartQuietly() {
    try {
      await request('POST', '/api/restart', { timeoutMs: 4000 });
    } catch {
      // go2rtc may close the TCP connection immediately while restarting.
    }
  }

  async function homekitExports() {
    try {
      const yaml = await request('GET', '/api/config', { raw: true });
      return parseGo2rtcHomekitConfig(yaml);
    } catch (err) {
      if (err.status === 404 || err.status === 405) return {};
      throw err;
    }
  }

  async function setHomekitExport({ stream, enabled = true, pin = '19550224', name = '' } = {}) {
    const cleanStream = String(stream || '').trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(cleanStream)) {
      const err = new Error('Stream name may only contain letters, numbers, dots, dashes and underscores');
      err.status = 400;
      throw err;
    }
    if (enabled) {
      const formatted = formatHomekitPin(pin);
      const cleanName = String(name || '').trim();
      const lines = [
        'homekit:',
        `  ${cleanStream}:`,
        `    pin: ${JSON.stringify(formatted.raw)}`,
      ];
      if (cleanName) lines.push(`    name: ${JSON.stringify(cleanName)}`);
      const yamlPatch = `${lines.join('\n')}\n`;
      await request('PATCH', '/api/config', {
        body: yamlPatch,
        contentType: 'application/yaml',
      });
      await restartQuietly();
      onChange();
      return {
        ok: true,
        stream: cleanStream,
        enabled: true,
        pin: formatted.raw,
        pinDisplay: formatted.display,
      };
    }

    const currentYaml = await request('GET', '/api/config', { raw: true });
    const updatedYaml = removeHomekitEntryFromYaml(currentYaml, cleanStream);
    await request('POST', '/api/config', {
      body: updatedYaml,
      contentType: 'application/yaml',
    });
    await restartQuietly();
    onChange();
    return {
      ok: true,
      stream: cleanStream,
      enabled: false,
    };
  }

  async function send() {
    // go2rtc is a video source only.
  }

  function watch() {}
  function dispose() {}

  return {
    id: 'go2rtc',
    title: 'go2rtc',
    init,
    isConnected,
    info,
    authHeaders,
    discover,
    connect,
    disconnect,
    devices,
    read,
    send,
    addStream,
    homekitExports,
    setHomekitExport,
    cameraSnapshot,
    cameraStream,
    watch,
    dispose,
  };
}
