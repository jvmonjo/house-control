import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import WebSocket from 'ws';

// Shared utilities for TV drivers: vocabulary, Wake-on-LAN, trusting HTTP/WebSocket helpers,
// minimal XML parser (Roku ECP & Samsung UPnP), and protobuf varint/message helpers.

// MARK: - Vocabulary

export const TVVocabulary = {
  keys: [
    'up', 'down', 'left', 'right', 'ok', 'back', 'home', 'menu', 'info', 'guide', 'settings', 'input',
    'playpause', 'play', 'pause', 'stop', 'next', 'previous', 'rewind', 'forward',
    'volumeUp', 'volumeDown', 'mute', 'channelUp', 'channelDown', 'power',
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  ],
  basicKeys: [
    'up', 'down', 'left', 'right', 'ok', 'back', 'home', 'menu',
    'playpause', 'volumeUp', 'volumeDown', 'mute',
  ],
  playing: ['playing', 'paused', 'idle'],
  knownApps: [
    ['YouTube', ['com.google.android.youtube.tv', 'com.google.android.youtube.tvkids', 'youtube.leanback.v4', '837', '111299001912', '233637DE', 'com.google.ios.youtube', 'com.google.ios.youtubekids']],
    ['Netflix', ['com.netflix.ninja', 'netflix', '12', '3201907018807', 'CA5E8412', 'com.netflix.Netflix']],
    ['Prime Video', ['com.amazon.amazonvideo.livingroom', 'amazon', '13', '3201910019365', 'com.amazon.aiv.AIVApp']],
    ['Disney+', ['com.disney.disneyplus', '291097', '3201901017640']],
    ['Apple TV', ['com.apple.atve.androidtv.appletv', 'com.apple.appletv', '551012', '3201807016597', 'com.apple.TVWatchList', 'com.apple.TVMovies', 'com.apple.TVShows']],
    ['Apple Music', ['com.apple.TVMusic']],
    ['Spotify', ['com.spotify.tv.android', 'spotify-beehive', '22297', '3201606009684', 'CC32E753', 'com.spotify.client']],
    ['Twitch', ['tv.twitch.android.app', 'tv.twitch.android.viewer', '50539', 'tv.twitch']],
    ['Plex', ['com.plexapp.android', 'cdm.plex', '13535', '3201512006963', 'com.plexapp.plex']],
    ['Kodi', ['org.xbmc.kodi']],
    ['VLC', ['org.videolan.vlc', 'org.videolan.vlc-ios']],
    ['Infuse', ['com.firecore.infuse', 'com.firecore.infuse.pro']],
    ['Max', ['com.wbd.stream', 'com.hbo.hbonow', '61322']],
    ['YouTube Music', ['com.google.android.youtube.tvmusic']],
    ['Kinopoisk', ['ru.kinopoisk.tv', 'ru.kinopoisk', 'ru.kinopoisk.appletv']],
    ['Okko', ['ru.more.play', 'tv.okko.androidtv', 'com.okko.appletv']],
    ['Ivi', ['ru.ivi.client']],
    ['Wink', ['ru.rt.video.app.tv']],
    ['VK Video', ['com.vk.tv', 'com.vk.vkvideo']],
    ['Google TV', ['com.google.android.tvlauncher', 'com.google.android.apps.tv.launcherx']],
    ['Home', ['com.google.android.leanbacklauncher', 'com.mitv.tvhome', 'com.tcl.home', 'com.apple.HeadBoard']],
    ['Live TV', ['com.google.android.tv', 'com.android.tv', 'com.tcl.tvinput', 'com.tcl.tv', 'com.mitv.livetv']],
    ['Settings', ['com.android.tv.settings', 'com.android.settings', 'com.apple.TVSettings']],
    ['Play Store', ['com.android.vending']],
    ['App Store', ['com.apple.TVAppStore']],
    ['Photos', ['com.apple.TVPhotos']],
    ['Podcasts', ['com.apple.Podcasts', 'com.apple.podcasts']],
    ['Fitness+', ['com.apple.Fitness']],
    ['Arcade', ['com.apple.Arcade']],
  ],
  androidTVApps: [
    ['YouTube', 'com.google.android.youtube.tv'],
    ['Netflix', 'com.netflix.ninja'],
    ['Prime Video', 'com.amazon.amazonvideo.livingroom'],
    ['Disney+', 'com.disney.disneyplus'],
    ['Apple TV', 'com.apple.atve.androidtv.appletv'],
    ['Max', 'com.wbd.stream'],
    ['Spotify', 'com.spotify.tv.android'],
    ['YouTube Music', 'com.google.android.youtube.tvmusic'],
    ['Twitch', 'tv.twitch.android.app'],
    ['Plex', 'com.plexapp.android'],
    ['Kodi', 'org.xbmc.kodi'],
    ['Kinopoisk', 'ru.kinopoisk.tv'],
    ['Okko', 'ru.more.play'],
    ['Wink', 'ru.rt.video.app.tv'],
    ['VK Video', 'com.vk.tv'],
    ['Play Store', 'com.android.vending'],
  ].map(([name, id]) => ({ id, name })),

  appName(id) {
    const known = TVVocabulary.knownApps.find(([, ids]) => ids.includes(id));
    if (known) return known[0];
    const parts = String(id || '').split('.');
    const last = parts[parts.length - 1] || String(id || '');
    return last ? last[0].toUpperCase() + last.slice(1) : '';
  },
};

export function kindTitle(kind) {
  switch (kind) {
    case 'androidtv': return 'Android TV';
    case 'appletv': return 'Apple TV';
    case 'cast': return 'Google Cast';
    case 'samsung': return 'Samsung';
    case 'lg': return 'LG webOS';
    case 'roku': return 'Roku';
    default: return kind;
  }
}

// MARK: - Helpers

export function withTimeout(ms, work, message = 'The TV did not answer') {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, ms);
    timer.unref?.();
    Promise.resolve()
      .then(() => (typeof work === 'function' ? work() : work))
      .then(
        (val) => { if (!settled) { settled = true; clearTimeout(timer); resolve(val); } },
        (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } },
      );
  });
}

export function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function stripBrackets(host) {
  return String(host || '').trim().replace(/^\[|\]$/g, '');
}

export function baseUrl(host, port, scheme = 'http') {
  const clean = stripBrackets(host);
  const formatted = clean.includes(':') ? `[${clean}]` : clean;
  return `${scheme}://${formatted}:${port}`;
}

export function safeJson(data) {
  try {
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// MARK: - Wake-on-LAN

export function wolPacket(mac) {
  const hex = String(mac || '').replace(/[^0-9a-f]/gi, '');
  if (hex.length !== 12) return null;
  const addr = Buffer.from(hex, 'hex');
  if (addr.length !== 6) return null;
  const out = Buffer.allocUnsafe(6 + 16 * 6);
  out.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) {
    addr.copy(out, 6 + i * 6);
  }
  return out;
}

export function wolBroadcast(host) {
  if (!host) return null;
  const parts = String(host).trim().split('.');
  if (parts.length !== 4) return null;
  if (!parts.every((p) => /^\d+$/.test(p) && Number(p) >= 0 && Number(p) <= 255)) return null;
  return `${parts[0]}.${parts[1]}.${parts[2]}.255`;
}

export async function sendWakeOnLAN(mac, host) {
  const packet = wolPacket(mac);
  if (!packet) return;
  const targets = ['255.255.255.255'];
  const local = wolBroadcast(host);
  if (local) targets.push(local);

  await new Promise((resolve) => {
    let socket;
    try {
      socket = dgram.createSocket('udp4');
    } catch {
      resolve();
      return;
    }
    const finish = () => {
      try { socket.close(); } catch { /* ignore */ }
      resolve();
    };
    socket.once('error', finish);
    socket.bind(0, () => {
      try { socket.setBroadcast(true); } catch { finish(); return; }
      let round = 0;
      const sendRound = () => {
        for (const target of targets) {
          try { socket.send(packet, 9, target); } catch { /* ignore */ }
        }
        round += 1;
        if (round < 3) {
          const t = setTimeout(sendRound, 100);
          t.unref?.();
        } else {
          const t = setTimeout(finish, 30);
          t.unref?.();
        }
      };
      sendRound();
    });
  });
}

// MARK: - Networking (trusting self-signed TV certificates)

export function tvFetch(urlStr, { method = 'GET', body = null, headers = {}, timeout = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      reject(new Error(`Bad TV address: ${urlStr}`));
      return;
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    const payload = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(body));
    const reqHeaders = { ...headers };
    if (payload && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = payload.length;
    }
    const req = mod.request({
      hostname: stripBrackets(parsed.hostname),
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: reqHeaders,
      timeout,
      rejectUnauthorized: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ data: Buffer.concat(chunks), status: res.statusCode || 0 }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('The TV did not answer')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function tvGet(urlStr, timeout = 4000) {
  try {
    const { data, status } = await tvFetch(urlStr, { timeout });
    return status === 200 ? data : null;
  } catch {
    return null;
  }
}

export function portOpen(host, port, timeout = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const socket = net.connect({ host: stripBrackets(host), port });
    const finish = (open) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(open);
    };
    const timer = setTimeout(() => finish(false), timeout);
    timer.unref?.();
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export function openTVWebSocket(urlStr, timeout = 4000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(urlStr, {
      rejectUnauthorized: false,
      maxPayload: 8 << 20,
      handshakeTimeout: timeout,
    });

    const queue = [];
    const waiters = [];
    let closed = false;
    let closeError = null;

    const failWaiters = (err) => {
      while (waiters.length) {
        waiters.shift().reject(err);
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch { /* ignore */ }
      let host = '';
      try { host = new URL(urlStr).host; } catch { /* ignore */ }
      reject(new Error(`The TV did not answer at ${host}`));
    }, timeout);
    timer.unref?.();

    const wrapper = {
      onClose: null,
      get isOpen() {
        return !closed && ws.readyState === WebSocket.OPEN;
      },
      send(text) {
        return new Promise((res, rej) => {
          if (closed || ws.readyState !== WebSocket.OPEN) {
            rej(new Error('The TV closed the connection'));
            return;
          }
          ws.send(text, (err) => (err ? rej(err) : res()));
        });
      },
      receive() {
        if (queue.length) return Promise.resolve(queue.shift());
        if (closed) return Promise.reject(closeError || new Error('The TV closed the connection'));
        return new Promise((res, rej) => {
          waiters.push({ resolve: res, reject: rej });
        });
      },
      close() {
        if (closed) return;
        closed = true;
        closeError = new Error('The TV closed the connection');
        try { ws.close(1000); } catch { try { ws.terminate(); } catch { /* ignore */ } }
        failWaiters(closeError);
      },
    };

    ws.on('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(wrapper);
    });

    ws.on('message', (data) => {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      if (waiters.length) waiters.shift().resolve(text);
      else queue.push(text);
    });

    ws.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      } else if (!closed) {
        closeError = err;
      }
    });

    ws.on('close', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(closeError || new Error('The TV closed the connection'));
      }
      if (!closed) {
        closed = true;
        failWaiters(closeError || new Error('The TV closed the connection'));
        wrapper.onClose?.();
      }
    });
  });
}

// MARK: - Minimal XML parser (Roku ECP, Samsung UPnP, Apple TV XML plist)

export function decodeXmlEntities(str) {
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, ent) => {
    const low = ent.toLowerCase();
    if (low === 'amp') return '&';
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    if (low.startsWith('#x')) return String.fromCodePoint(parseInt(low.slice(2), 16));
    if (low.startsWith('#')) return String.fromCodePoint(parseInt(low.slice(1), 10));
    return match;
  });
}

function parseAttributes(raw) {
  const attrs = {};
  const re = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

export function parseXmlElements(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input || '');
  const out = [];
  const open = [];
  let i = 0;

  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt === -1) {
      if (open.length) out[open[open.length - 1]].text += text.slice(i);
      break;
    }
    if (lt > i && open.length) {
      out[open[open.length - 1]].text += text.slice(i, lt);
    }
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end === -1) return null;
      i = end + 3;
      continue;
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      if (end === -1) return null;
      if (open.length) out[open[open.length - 1]].text += text.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    const gt = text.indexOf('>', lt + 1);
    if (gt === -1) return null;
    const tagBody = text.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!tagBody) return null;
    if (tagBody.startsWith('!')) continue; // DOCTYPE etc.

    if (tagBody.startsWith('/')) {
      const rawName = tagBody.slice(1).trim();
      const name = rawName.includes(':') ? rawName.split(':').pop() : rawName;
      if (!open.length) return null;
      const idx = open.pop();
      if (out[idx].name !== name) return null;
      out[idx].text = decodeXmlEntities(out[idx].text).trim();
      continue;
    }

    const selfClosing = tagBody.endsWith('/');
    const clean = selfClosing ? tagBody.slice(0, -1).trim() : tagBody;
    const wsIdx = clean.search(/\s/);
    const rawName = wsIdx === -1 ? clean : clean.slice(0, wsIdx);
    const attrRaw = wsIdx === -1 ? '' : clean.slice(wsIdx + 1);
    const name = rawName.includes(':') ? rawName.split(':').pop() : rawName;
    const el = { name, attributes: parseAttributes(attrRaw), text: '', depth: open.length };
    out.push(el);
    if (!selfClosing) {
      open.push(out.length - 1);
    }
  }

  if (open.length !== 0) return null;
  return out;
}

export function parseXmlValues(input) {
  const elements = parseXmlElements(input);
  if (!elements) return {};
  const out = {};
  for (const el of elements) {
    if (out[el.name] === undefined && el.text) {
      out[el.name] = el.text;
    }
  }
  return out;
}

// MARK: - Protobuf helpers (Android TV & Apple TV MRP)

export function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt.asUintN(64, BigInt(Math.trunc(value)));
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) b |= 0x80;
    bytes.push(b);
  } while (v !== 0n);
  return Buffer.from(bytes);
}

export function readVarint(buf, state) {
  let result = 0n;
  let shift = 0n;
  while (state.i < buf.length) {
    const b = buf[state.i++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result;
    shift += 7n;
    if (shift > 63n) return null;
  }
  return null;
}

export class ProtoBuilder {
  constructor() {
    this._chunks = [];
  }

  int(field, value) {
    this._chunks.push(encodeVarint(BigInt(field << 3)));
    this._chunks.push(encodeVarint(BigInt.asUintN(64, BigInt(Math.trunc(value)))));
    return this;
  }

  bytes(field, value) {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    this._chunks.push(encodeVarint(BigInt((field << 3) | 2)));
    this._chunks.push(encodeVarint(BigInt(buf.length)));
    this._chunks.push(buf);
    return this;
  }

  string(field, value) {
    return this.bytes(field, Buffer.from(String(value), 'utf8'));
  }

  message(field, buildFn) {
    const inner = new ProtoBuilder();
    buildFn(inner);
    return this.bytes(field, inner.toBuffer());
  }

  toBuffer() {
    return Buffer.concat(this._chunks);
  }

  framed() {
    const body = this.toBuffer();
    return Buffer.concat([encodeVarint(BigInt(body.length)), body]);
  }
}

export function parseProto(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const state = { i: 0 };
  const ints = new Map();
  const blobs = new Map();
  while (state.i < buf.length) {
    const key = readVarint(buf, state);
    if (key == null) return null;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      const v = readVarint(buf, state);
      if (v == null) return null;
      ints.set(field, Number(BigInt.asIntN(32, v)));
    } else if (wire === 2) {
      const lenBig = readVarint(buf, state);
      if (lenBig == null) return null;
      const len = Number(lenBig);
      if (len < 0 || state.i + len > buf.length) return null;
      blobs.set(field, Buffer.from(buf.subarray(state.i, state.i + len)));
      state.i += len;
    } else if (wire === 1) {
      state.i += 8;
    } else if (wire === 5) {
      state.i += 4;
    } else {
      return null;
    }
  }
  return {
    ints,
    blobs,
    int: (f) => (ints.has(f) ? ints.get(f) : null),
    message: (f) => (blobs.has(f) ? parseProto(blobs.get(f)) : null),
    string: (f) => (blobs.has(f) ? blobs.get(f).toString('utf8') : null),
    has: (f) => ints.has(f) || blobs.has(f),
  };
}

export function unframeProto(buffer) {
  let buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const messages = [];
  while (buf.length > 0) {
    const state = { i: 0 };
    const lenBig = readVarint(buf, state);
    if (lenBig == null) break;
    const len = Number(lenBig);
    if (len < 0 || buf.length < state.i + len) break;
    messages.push(Buffer.from(buf.subarray(state.i, state.i + len)));
    buf = buf.subarray(state.i + len);
  }
  return { messages, rest: buf };
}
