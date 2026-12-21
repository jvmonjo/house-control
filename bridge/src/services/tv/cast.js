import tls from 'node:tls';
import {
  ProtoBuilder,
  TVVocabulary,
  asNumber,
  baseUrl,
  kindTitle,
  safeJson,
  stripBrackets,
  tvGet,
} from './common.js';

// Google Cast v2 protocol (TLS on port 8009, 4-byte BE length + CastMessage protobuf).

export const CAST_NS = {
  connection: 'urn:x-cast:com.google.cast.tp.connection',
  heartbeat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  receiver: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media',
};

const CAST_SENDER = 'sender-0';
const CAST_RECEIVER = 'receiver-0';
const CAST_MAX_LENGTH = 1 << 20;

const CAST_MEDIA_KEYS = ['playpause', 'play', 'pause', 'stop'];
const CAST_APPS = [
  { id: '233637DE', name: 'YouTube' },
  { id: 'CA5E8412', name: 'Netflix' },
  { id: 'CC32E753', name: 'Spotify' },
];
const CAST_FEATURES = {
  power: false,
  volume: 'level',
  mute: true,
  keys: CAST_MEDIA_KEYS,
  apps: CAST_APPS,
};

function readVarintStrict(buf, state) {
  let value = 0n;
  let shift = 0n;
  while (state.i < buf.length && shift < 64n) {
    const byte = buf[state.i++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return value;
    shift += 7n;
  }
  throw new Error('Malformed CastMessage varint');
}

export function encodeCastMessage({ source, destination, namespace, payload = null, binary = null }) {
  const b = new ProtoBuilder();
  b.int(1, 0); // CASTV2_1_0
  b.string(2, source);
  b.string(3, destination);
  b.string(4, namespace);
  if (binary !== null && binary !== undefined) {
    b.int(5, 1);
    b.bytes(7, Buffer.isBuffer(binary) ? binary : Buffer.from(binary));
  } else {
    b.int(5, 0);
    b.string(6, payload ?? '');
  }
  return b.toBuffer();
}

export function decodeCastMessage(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const state = { i: 0 };
  const msg = { source: '', destination: '', namespace: '', payload: null, binary: null };
  let isBinary = false;
  let text = null;

  const chunk = (lenBig) => {
    const len = Number(lenBig);
    if (!Number.isSafeInteger(len) || len < 0 || state.i + len > buf.length) {
      throw new Error('Malformed CastMessage length');
    }
    const slice = buf.subarray(state.i, state.i + len);
    state.i += len;
    return Buffer.from(slice);
  };

  while (state.i < buf.length) {
    const key = readVarintStrict(buf, state);
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      const value = readVarintStrict(buf, state);
      if (field === 5) isBinary = value === 1n;
    } else if (wire === 1) {
      chunk(8n);
    } else if (wire === 2) {
      const bytes = chunk(readVarintStrict(buf, state));
      if (field === 2) msg.source = bytes.toString('utf8');
      else if (field === 3) msg.destination = bytes.toString('utf8');
      else if (field === 4) msg.namespace = bytes.toString('utf8');
      else if (field === 6) text = bytes.toString('utf8');
      else if (field === 7) msg.binary = bytes;
    } else if (wire === 5) {
      chunk(4n);
    } else {
      throw new Error('Malformed CastMessage wire type');
    }
  }

  if (!isBinary) {
    msg.payload = text ?? '';
    msg.binary = null;
  }
  return msg;
}

export function frameCastMessage(msg) {
  const body = encodeCastMessage(msg);
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

export function unframeCastMessage(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 4) return { message: null, rest: buf };
  const length = buf.readUInt32BE(0);
  if (length > CAST_MAX_LENGTH) throw new Error('CastMessage too long');
  if (buf.length < 4 + length) return { message: null, rest: buf };
  const body = buf.subarray(4, 4 + length);
  const rest = Buffer.from(buf.subarray(4 + length));
  return { message: decodeCastMessage(body), rest };
}

export function parseCastReceiverState(answer) {
  const status = answer?.status && typeof answer.status === 'object' ? answer.status : {};
  const tv = { on: status.isStandBy !== true };
  if (status.volume && typeof status.volume === 'object') {
    const level = asNumber(status.volume.level);
    if (level !== null) tv.volume = Math.round(Math.max(0, Math.min(1, level)) * 100);
    if (typeof status.volume.muted === 'boolean') tv.muted = status.volume.muted;
  }
  const first = Array.isArray(status.applications) ? status.applications[0] : null;
  if (!first || typeof first.appId !== 'string') return { tv, app: null };
  const namespaces = Array.isArray(first.namespaces)
    ? first.namespaces.map((n) => n?.name).filter((n) => typeof n === 'string')
    : [];
  const app = {
    appId: first.appId,
    name: typeof first.displayName === 'string' ? first.displayName : null,
    transportId: typeof first.transportId === 'string' ? first.transportId : null,
    hasMedia: namespaces.includes(CAST_NS.media),
    isIdle: first.isIdleScreen === true,
  };
  if (!app.isIdle) {
    tv.appId = app.appId;
    tv.app = app.name || TVVocabulary.appName(app.appId);
  }
  return { tv, app };
}

export function parseCastMediaState(answer) {
  const status = Array.isArray(answer?.status) ? answer.status[0] : null;
  const sessionId = status?.mediaSessionId;
  if (!status || typeof sessionId !== 'number') return null;
  let playing = 'idle';
  if (status.playerState === 'PLAYING' || status.playerState === 'BUFFERING') playing = 'playing';
  else if (status.playerState === 'PAUSED') playing = 'paused';
  const rawTitle = status.media?.metadata?.title;
  const title = typeof rawTitle === 'string' && rawTitle ? rawTitle : null;
  return { playing, title, sessionId };
}

export function parseCastEureka(data) {
  const json = safeJson(data);
  if (!json) return null;
  const device = json.device_info && typeof json.device_info === 'object' ? json.device_info : null;
  const name = typeof json.name === 'string' && json.name ? json.name : null;
  const model = typeof device?.model_name === 'string' && device.model_name ? device.model_name : null;
  const maker = typeof device?.manufacturer === 'string' && device.manufacturer ? device.manufacturer : null;
  if (!name && !model) return null;
  return { name, model, maker };
}

export class CastChannel {
  constructor(host, port = 8009) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.waiters = new Map();
    this.nextId = 1;
    this.joined = new Set();
    this.pingTimer = null;
    this.lastHeard = Date.now();
    this.isOpen = false;
    this.onMessage = null;
    this.onClose = null;
  }

  connect(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = tls.connect({
        host: stripBrackets(this.host),
        port: this.port,
        rejectUnauthorized: false,
      });
      this.socket = socket;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (this.socket === socket) this.socket = null;
        reject(new Error(`No Cast receiver answered at ${this.host}`));
      }, timeoutMs);
      timer.unref?.();

      socket.once('secureConnect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.isOpen = true;
        this.lastHeard = Date.now();
        try {
          this.join(CAST_RECEIVER);
        } catch (err) {
          this.close();
          reject(err);
          return;
        }
        this.pingTimer = setInterval(() => {
          if (!this.isOpen) return;
          if (Date.now() - this.lastHeard > 20000) {
            this._lost(socket);
            return;
          }
          try { this.post(CAST_NS.heartbeat, CAST_RECEIVER, { type: 'PING' }); } catch { /* ignore */ }
        }, 5000);
        this.pingTimer.unref?.();
        resolve();
      });

      socket.on('data', (chunk) => {
        this.lastHeard = Date.now();
        this.buffer = Buffer.concat([this.buffer, chunk]);
        try {
          while (true) {
            const { message, rest } = unframeCastMessage(this.buffer);
            this.buffer = rest;
            if (!message) break;
            this._handle(message);
          }
        } catch {
          this._lost(socket);
        }
      });

      socket.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (this.socket === socket) this.socket = null;
          reject(err);
        } else {
          this._lost(socket);
        }
      });

      socket.on('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (this.socket === socket) this.socket = null;
          reject(new Error('The Cast connection closed'));
        } else {
          this._lost(socket);
        }
      });
    });
  }

  join(destination) {
    if (this.joined.has(destination)) return;
    this.post(CAST_NS.connection, destination, {
      type: 'CONNECT',
      origin: {},
      userAgent: 'House Control',
    });
    this.joined.add(destination);
  }

  post(namespace, destination = CAST_RECEIVER, payload = {}) {
    if (!this.socket || !this.isOpen) throw new Error('The Cast connection closed');
    const frame = frameCastMessage({
      source: CAST_SENDER,
      destination,
      namespace,
      payload: JSON.stringify(payload),
    });
    this.socket.write(frame);
  }

  request(namespace, destination = CAST_RECEIVER, payload = {}, timeoutMs = 4000) {
    if (!this.isOpen) return Promise.reject(new Error('The Cast connection closed'));
    const id = this.nextId;
    this.nextId += 1;
    const body = { ...payload, requestId: id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.waiters.has(id)) return;
        this.waiters.delete(id);
        reject(new Error('The Cast receiver did not answer'));
      }, timeoutMs);
      timer.unref?.();
      this.waiters.set(id, { resolve, reject, timer });
      try {
        this.post(namespace, destination, body);
      } catch (err) {
        const w = this.waiters.get(id);
        if (w) {
          this.waiters.delete(id);
          clearTimeout(w.timer);
          w.reject(err);
        }
      }
    });
  }

  _handle(message) {
    const json = message.payload ? safeJson(message.payload) : null;
    if (!json) return;
    const type = json.type;
    if (message.namespace === CAST_NS.heartbeat) {
      if (type === 'PING') {
        try { this.post(CAST_NS.heartbeat, message.source, { type: 'PONG' }); } catch { /* ignore */ }
      }
      return;
    }
    if (message.namespace === CAST_NS.connection && type === 'CLOSE') {
      this.joined.delete(message.source);
      if (message.source === CAST_RECEIVER && this.socket) this._lost(this.socket);
      return;
    }
    const id = typeof json.requestId === 'number' ? json.requestId : 0;
    if (id !== 0 && this.waiters.has(id)) {
      const w = this.waiters.get(id);
      this.waiters.delete(id);
      clearTimeout(w.timer);
      w.resolve(json);
      return;
    }
    this.onMessage?.(message, json);
  }

  _lost(socket) {
    if (socket !== this.socket) return;
    this.close();
    this.onClose?.();
  }

  close() {
    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    this.isOpen = false;
    this.joined.clear();
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    try { sock.destroy(); } catch { /* ignore */ }
    const err = new Error('The Cast connection closed');
    for (const [, w] of this.waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.waiters.clear();
  }
}

export async function probeCast(record) {
  const out = { ...record };
  const data = await tvGet(`${baseUrl(record.host, 8008)}/setup/eureka_info?params=name,device_info`, 3000);
  const info = data ? parseCastEureka(data) : null;
  if (info) {
    if (!out.name || out.name === kindTitle('cast')) {
      if (info.name) out.name = info.name;
    }
    out.model = info.model || out.model || null;
    out.maker = info.maker || out.maker || null;
    return out;
  }
  const channel = new CastChannel(record.host, record.port || 8009);
  try {
    await channel.connect(4000);
    await channel.request(CAST_NS.receiver, CAST_RECEIVER, { type: 'GET_STATUS' });
    return out;
  } catch {
    throw new Error(`No Google Cast receiver answered at ${record.host}`);
  } finally {
    channel.close();
  }
}

export function createCastDriver(record) {
  let channel = null;
  let watching = false;
  let closed = false;
  let reconnectTimer = null;
  const port = record.kind === 'cast' ? (record.port || 8009) : 8009;

  const driver = { onChange: null };

  function reconnectLater() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (closed || !watching) return;
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (closed || !watching || channel) return;
      try { await open(); } catch { reconnectLater(); }
    }, 10000);
    reconnectTimer.unref?.();
  }

  async function open() {
    if (channel?.isOpen) return channel;
    channel?.close();
    channel = null;
    const fresh = new CastChannel(record.host, port);
    fresh.onMessage = (_msg, json) => {
      if (watching && (json.type === 'RECEIVER_STATUS' || json.type === 'MEDIA_STATUS')) {
        driver.onChange?.();
      }
    };
    fresh.onClose = () => {
      if (channel !== fresh) return;
      channel = null;
      if (watching && !closed) reconnectLater();
    };
    await fresh.connect();
    channel = fresh;
    return fresh;
  }

  async function withChannel(work) {
    const reused = Boolean(channel?.isOpen);
    try {
      return await work(await open());
    } catch (err) {
      if (!reused || closed) throw err;
      channel?.close();
      channel = null;
      return await work(await open());
    }
  }

  async function receiverStatus(ch) {
    const answer = await ch.request(CAST_NS.receiver, CAST_RECEIVER, { type: 'GET_STATUS' });
    if (answer.type !== 'RECEIVER_STATUS') {
      throw new Error(`The Cast receiver answered ${answer.type || 'something else'}`);
    }
    return answer;
  }

  async function getMedia(ch, app) {
    if (!app || !app.hasMedia || app.isIdle || !app.transportId) return null;
    ch.join(app.transportId);
    const answer = await ch.request(CAST_NS.media, app.transportId, { type: 'GET_STATUS' }, 3000);
    const media = parseCastMediaState(answer);
    return media ? { transport: app.transportId, media } : null;
  }

  driver.sendMedia = async (key) => withChannel(async (ch) => {
    const { app } = parseCastReceiverState(await receiverStatus(ch));
    const found = await getMedia(ch, app);
    if (!found) return false;
    let type = null;
    if (key === 'play') type = 'PLAY';
    else if (key === 'pause') type = 'PAUSE';
    else if (key === 'stop') type = 'STOP';
    else if (key === 'playpause') type = found.media.playing === 'playing' ? 'PAUSE' : 'PLAY';
    else return false;
    await ch.request(CAST_NS.media, found.transport, { type, mediaSessionId: found.media.sessionId });
    return true;
  });

  driver.read = async () => withChannel(async (ch) => {
    const { tv, app } = parseCastReceiverState(await receiverStatus(ch));
    try {
      const found = await getMedia(ch, app);
      if (found) {
        tv.playing = found.media.playing;
        if (found.media.title) tv.title = found.media.title;
      } else if (!app || app.isIdle) {
        tv.playing = 'idle';
      }
    } catch {
      if (!app || app.isIdle) tv.playing = 'idle';
    }
    return { tv, tvFeatures: CAST_FEATURES };
  });

  driver.send = async (patch) => {
    if (patch.on !== undefined && patch.on !== null) {
      throw new Error('Google Cast cannot switch this TV on or off');
    }
    const level = asNumber(patch.volume);
    if (level !== null) {
      const value = Math.max(0, Math.min(100, level)) / 100;
      await withChannel((ch) => ch.request(CAST_NS.receiver, CAST_RECEIVER, { type: 'SET_VOLUME', volume: { level: value } }));
    }
    if (typeof patch.muted === 'boolean') {
      await withChannel((ch) => ch.request(CAST_NS.receiver, CAST_RECEIVER, { type: 'SET_VOLUME', volume: { muted: patch.muted } }));
    }
    if (typeof patch.key === 'string') {
      if (!CAST_MEDIA_KEYS.includes(patch.key)) throw new Error(`Google Cast has no ${patch.key} key`);
      const sent = await driver.sendMedia(patch.key);
      if (!sent) throw new Error('Nothing is playing through Cast');
    }
    if (typeof patch.app === 'string' && patch.app) {
      const answer = await withChannel((ch) => ch.request(CAST_NS.receiver, CAST_RECEIVER, { type: 'LAUNCH', appId: patch.app }, 10000));
      if (answer.type === 'LAUNCH_ERROR') {
        throw new Error(`The Cast receiver could not open that app (${answer.reason || 'no reason given'})`);
      }
    }
  };

  driver.watch = (on) => {
    if (on === watching) return;
    watching = on;
    if (on && !channel) {
      open().catch(() => reconnectLater());
    }
    if (!on && reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  driver.close = () => {
    closed = true;
    watching = false;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    channel?.close();
    channel = null;
  };

  return driver;
}
