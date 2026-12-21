import crypto from 'node:crypto';
import net from 'node:net';
import {
  TVVocabulary,
  asNumber,
  baseUrl,
  encodeVarint,
  readVarint,
  stripBrackets,
  tvGet,
  wolPacket,
} from './common.js';
import {
  BinaryPlist,
  HAPSRP,
  HAPSession,
  HAPTLV8,
  credentialsFromSecrets,
  encodeBplistValue,
  generateEd25519,
  generateX25519,
  opackDouble,
  writeCredentialsToSecrets,
} from './appletv-hap.js';
import {
  CompanionHID,
  CompanionMediaCommand,
  CompanionPairing,
  CompanionSession,
} from './appletv-companion.js';

// Apple TV over local network (tvOS 15–27.2+):
// - AirPlay 2 + MRP tunnel on port 7000 (`_airplay._tcp`): 4-digit PIN pairing (HAP SRP-6a),
//   RTSP + HAP encrypted Event/DataStream channels carrying Media Remote Protocol protobufs.
// - Companion Link (`_companion-link._tcp`, ephemeral port): optional second 4-digit PIN pairing
//   for installed apps, launching apps, RTI text entry, native sleep/wake, and channel/guide keys.

// MARK: - Device Info

export const APPLE_TV_MODELS = {
  'AppleTV2,1': 'Apple TV (2nd gen)',
  'AppleTV3,1': 'Apple TV (3rd gen)',
  'AppleTV3,2': 'Apple TV (3rd gen)',
  'AppleTV5,3': 'Apple TV HD',
  'AppleTV6,2': 'Apple TV 4K',
  'AppleTV11,1': 'Apple TV 4K (2nd gen)',
  'AppleTV14,1': 'Apple TV 4K (3rd gen)',
};

export function appleTVModelName(raw) {
  return APPLE_TV_MODELS[raw] || raw;
}

export function isAppleTVModel(raw) {
  return typeof raw === 'string' && raw.startsWith('AppleTV');
}

export function parseAppleTVInfo(data) {
  const plist = BinaryPlist.decode(data);
  if (!plist || typeof plist !== 'object') return null;
  const rawModel = typeof plist.model === 'string' ? plist.model : null;
  if (!isAppleTVModel(rawModel)) return null;
  const name = typeof plist.name === 'string' && plist.name ? plist.name : null;
  const model = appleTVModelName(rawModel);
  const rawMac = typeof plist.macAddress === 'string' ? plist.macAddress : null;
  const mac = rawMac && wolPacket(rawMac) ? rawMac : null;
  return { name, model, rawModel, mac };
}

export async function fetchAppleTVInfo(host, port = 7000, timeout = 3000) {
  const data = await tvGet(`${baseUrl(host, port)}/info`, timeout);
  return data ? parseAppleTVInfo(data) : null;
}

function randomMAC() {
  return Array.from(crypto.randomBytes(6), (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(':');
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

// MARK: - AirPlay HTTP / RTSP TCP connection

export class AirPlayHTTP {
  constructor(host, port = 7000) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.session = new HAPSession();
    this.isOpen = false;
    this.closed = false;
    this.busy = false;
    this.turnWaiters = [];
    this.responseWaiter = null;
    this.onClose = null;
  }

  get localIP() {
    const addr = this.socket?.localAddress;
    if (!addr) return '127.0.0.1';
    return addr.split('%')[0] || '127.0.0.1';
  }

  static formatRequest({ method, uri, protocolVersion = 'HTTP/1.1', headers = [], body = null }) {
    const lines = [`${method} ${uri} ${protocolVersion}`];
    const lowerNames = new Set(headers.map(([k]) => k.toLowerCase()));
    if (!lowerNames.has('user-agent')) lines.push('User-Agent: AirPlay/550.10');
    const bodyBuf = body && body.length ? (Buffer.isBuffer(body) ? body : Buffer.from(body)) : null;
    if (bodyBuf && !lowerNames.has('content-length')) lines.push(`Content-Length: ${bodyBuf.length}`);
    for (const [k, v] of headers) lines.push(`${k}: ${v}`);
    const head = Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8');
    return bodyBuf ? Buffer.concat([head, bodyBuf]) : head;
  }

  static parseResponse(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const sep = buf.indexOf('\r\n\r\n');
    if (sep === -1) return { response: null, rest: buf };
    const headText = buf.subarray(0, sep).toString('utf8');
    const lines = headText.split('\r\n');
    const statusLine = lines[0] || '';
    const parts = statusLine.split(' ');
    const status = parts.length >= 2 ? Number.parseInt(parts[1], 10) : Number.NaN;
    if (!Number.isFinite(status)) return { response: null, rest: buf };
    const headers = {};
    for (const line of lines.slice(1)) {
      if (!line) continue;
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    const contentLength = headers['content-length'] ? Number.parseInt(headers['content-length'], 10) || 0 : 0;
    const bodyStart = sep + 4;
    if (buf.length - bodyStart < contentLength) return { response: null, rest: buf };
    const body = Buffer.from(buf.subarray(bodyStart, bodyStart + contentLength));
    const rest = Buffer.from(buf.subarray(bodyStart + contentLength));
    return { response: { status, headers, body }, rest };
  }

  open(timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.connect({ host: stripBrackets(this.host), port: this.port });
      socket.setKeepAlive(true, 10000);
      this.socket = socket;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error('Apple TV did not answer'));
      }, timeoutMs);
      timer.unref?.();

      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.isOpen = true;
        resolve();
      });

      socket.on('data', (chunk) => {
        try {
          const plain = this.session.decrypt(chunk);
          this.buffer = Buffer.concat([this.buffer, plain]);
          const { response, rest } = AirPlayHTTP.parseResponse(this.buffer);
          this.buffer = rest;
          if (response && this.responseWaiter) {
            const w = this.responseWaiter;
            this.responseWaiter = null;
            clearTimeout(w.timer);
            w.resolve(response);
          }
        } catch {
          this._finish();
        }
      });

      socket.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Apple TV did not answer (${err.message})`));
        } else {
          this._finish();
        }
      });

      socket.on('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('Apple TV connection closed'));
        } else {
          this._finish();
        }
      });
    });
  }

  enableEncryption(outputKey, inputKey) {
    this.session.enable(outputKey, inputKey);
  }

  _acquireTurn() {
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.turnWaiters.push(resolve));
  }

  _releaseTurn() {
    if (this.turnWaiters.length === 0) this.busy = false;
    else this.turnWaiters.shift()();
  }

  async request({ method, uri, protocolVersion = 'HTTP/1.1', headers = [], body = null, timeoutMs = 6000 }) {
    await this._acquireTurn();
    try {
      if (!this.isOpen || !this.socket) throw new Error('Apple TV connection closed');
      const raw = AirPlayHTTP.formatRequest({ method, uri, protocolVersion, headers, body });
      const wire = this.session.encrypt(raw);
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!this.responseWaiter) return;
          this.responseWaiter = null;
          reject(new Error('Apple TV did not answer'));
        }, timeoutMs);
        timer.unref?.();
        this.responseWaiter = { resolve, reject, timer };
        this.socket.write(wire, (err) => {
          if (err) this._finish();
        });
      });
    } finally {
      this._releaseTurn();
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.isOpen = false;
    this.onClose = null;
    if (this.responseWaiter) {
      const w = this.responseWaiter;
      this.responseWaiter = null;
      clearTimeout(w.timer);
      w.reject(new Error('Apple TV connection closed'));
    }
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.socket = null;
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    this.isOpen = false;
    if (this.responseWaiter) {
      const w = this.responseWaiter;
      this.responseWaiter = null;
      clearTimeout(w.timer);
      w.reject(new Error('Apple TV connection closed'));
    }
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.socket = null;
    this.onClose?.();
  }
}

// MARK: - AirPlay 2 Event & DataStream channels

export class AirPlayEventChannel {
  constructor(host, port, outputKey, inputKey) {
    this.host = host;
    this.port = port;
    this.session = new HAPSession();
    this.session.enable(outputKey, inputKey);
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
  }

  open(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.connect({ host: stripBrackets(this.host), port: this.port });
      this.socket = socket;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error('AirPlay event channel timed out'));
      }, timeoutMs);
      timer.unref?.();

      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });

      socket.on('data', (chunk) => {
        if (this.closed) return;
        try {
          this.buffer = Buffer.concat([this.buffer, this.session.decrypt(chunk)]);
          while (true) {
            const reply = this._consumeRequest();
            if (!reply) break;
            const wire = this.session.encrypt(reply);
            socket.write(wire);
          }
        } catch {
          this.close();
        }
      });

      socket.on('error', (err) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
        else this.close();
      });
      socket.on('close', () => {
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error('AirPlay event channel closed')); }
        else this.close();
      });
    });
  }

  _consumeRequest() {
    const sep = this.buffer.indexOf('\r\n\r\n');
    if (sep === -1) return null;
    const head = this.buffer.subarray(0, sep).toString('utf8');
    const lines = head.split('\r\n');
    const headers = {};
    for (const line of lines.slice(1)) {
      if (!line) continue;
      const colon = line.indexOf(':');
      if (colon !== -1) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    const bodyLen = headers['content-length'] ? Number.parseInt(headers['content-length'], 10) || 0 : 0;
    if (this.buffer.length - (sep + 4) < bodyLen) return null;
    this.buffer = Buffer.from(this.buffer.subarray(sep + 4 + bodyLen));
    const proto = (lines[0] || '').split(' ').pop() || 'RTSP/1.0';
    const reply = [`${proto} 200 OK`, 'Content-Length: 0', 'Audio-Latency: 0'];
    if (headers.server) reply.push(`Server: ${headers.server}`);
    if (headers.cseq) reply.push(`CSeq: ${headers.cseq}`);
    return Buffer.from(`${reply.join('\r\n')}\r\n\r\n`, 'utf8');
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.socket = null;
  }
}

export class AirPlayDataStreamChannel {
  static headerLength = 32;

  constructor(host, port, outputKey, inputKey) {
    this.host = host;
    this.port = port;
    this.session = new HAPSession();
    this.session.enable(outputKey, inputKey);
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.sendSeqNo = 0x100000000n + BigInt(crypto.randomInt(0, 0xffffffff));
    this.closed = false;
    this.onProtobuf = null;
    this.onClose = null;
  }

  static encodeFrame({ type, command, seqno, payload }) {
    const body = payload ? (Buffer.isBuffer(payload) ? payload : Buffer.from(payload)) : Buffer.alloc(0);
    const out = Buffer.alloc(AirPlayDataStreamChannel.headerLength + body.length);
    out.writeUInt32BE(out.length, 0);
    const typeBuf = Buffer.from(String(type), 'utf8').subarray(0, 12);
    typeBuf.copy(out, 4);
    const cmdBuf = Buffer.from(String(command), 'utf8').subarray(0, 4);
    cmdBuf.copy(out, 16);
    out.writeBigUInt64BE(BigInt.asUintN(64, BigInt(seqno)), 20);
    body.copy(out, AirPlayDataStreamChannel.headerLength);
    return out;
  }

  static decodeFrame(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const H = AirPlayDataStreamChannel.headerLength;
    if (buf.length < H) return { frame: null, rest: buf };
    const size = buf.readUInt32BE(0);
    if (size < H || buf.length < size) return { frame: null, rest: buf };
    const typeSlice = buf.subarray(4, 16);
    const typeZero = typeSlice.indexOf(0);
    const type = (typeZero === -1 ? typeSlice : typeSlice.subarray(0, typeZero)).toString('utf8');
    const cmdSlice = buf.subarray(16, 20);
    const cmdZero = cmdSlice.indexOf(0);
    const command = (cmdZero === -1 ? cmdSlice : cmdSlice.subarray(0, cmdZero)).toString('utf8');
    const seqno = buf.readBigUInt64BE(20);
    const payload = Buffer.from(buf.subarray(H, size));
    const rest = Buffer.from(buf.subarray(size));
    return { frame: { type, command, seqno, payload }, rest };
  }

  static encodeMRPData(messages) {
    const chunks = [];
    for (const msg of messages) {
      const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
      chunks.push(encodeVarint(BigInt(buf.length)), buf);
    }
    return Buffer.concat(chunks);
  }

  static decodeMRPData(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const out = [];
    const state = { i: 0 };
    while (state.i < buf.length) {
      if (buf[state.i] === 0x08) {
        out.push(Buffer.from(buf.subarray(state.i)));
        break;
      }
      const lenBig = readVarint(buf, state);
      if (lenBig === null) break;
      const len = Number(lenBig);
      if (len < 0 || state.i + len > buf.length) break;
      out.push(Buffer.from(buf.subarray(state.i, state.i + len)));
      state.i += len;
    }
    return out;
  }

  open(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.connect({ host: stripBrackets(this.host), port: this.port });
      this.socket = socket;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error('AirPlay data channel timed out'));
      }, timeoutMs);
      timer.unref?.();

      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });

      socket.on('data', (chunk) => {
        if (this.closed) return;
        try {
          this.buffer = Buffer.concat([this.buffer, this.session.decrypt(chunk)]);
          while (true) {
            const { frame, rest } = AirPlayDataStreamChannel.decodeFrame(this.buffer);
            this.buffer = rest;
            if (!frame) break;
            if (frame.payload.length) {
              const plist = BinaryPlist.decode(frame.payload);
              const mrpBytes = plist?.params?.data;
              if (Buffer.isBuffer(mrpBytes)) {
                for (const msg of AirPlayDataStreamChannel.decodeMRPData(mrpBytes)) {
                  this.onProtobuf?.(msg);
                }
              }
            }
            if (frame.type.startsWith('sync')) {
              const reply = AirPlayDataStreamChannel.encodeFrame({
                type: 'rply',
                command: '',
                seqno: frame.seqno,
                payload: Buffer.alloc(0),
              });
              socket.write(this.session.encrypt(reply));
            }
          }
        } catch {
          this._finish();
        }
      });

      socket.on('error', (err) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
        else this._finish();
      });
      socket.on('close', () => {
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error('AirPlay data channel closed')); }
        else this._finish();
      });
    });
  }

  sendProtobuf(raw) {
    if (this.closed || !this.socket) throw new Error('Apple TV connection closed');
    const plist = encodeBplistValue({
      params: { data: AirPlayDataStreamChannel.encodeMRPData([raw]) },
    });
    const frame = AirPlayDataStreamChannel.encodeFrame({
      type: 'sync',
      command: 'comm',
      seqno: this.sendSeqNo,
      payload: plist,
    });
    const wire = this.session.encrypt(frame);
    this.socket.write(wire, (err) => {
      if (err) this._finish();
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.onProtobuf = null;
    this.onClose = null;
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.socket = null;
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.socket = null;
    this.onClose?.();
  }
}

// MARK: - MRP protobuf wire codec

export class MRPWire {
  constructor() {
    this._chunks = [];
  }

  int(field, value) {
    this._chunks.push(encodeVarint(BigInt(field << 3)));
    this._chunks.push(encodeVarint(BigInt.asUintN(64, BigInt(Math.trunc(value)))));
    return this;
  }

  bool(field, value) {
    return this.int(field, value ? 1 : 0);
  }

  float(field, value) {
    const b = Buffer.allocUnsafe(4);
    b.writeFloatLE(value, 0);
    this._chunks.push(encodeVarint(BigInt((field << 3) | 5)), b);
    return this;
  }

  double(field, value) {
    const b = Buffer.allocUnsafe(8);
    b.writeDoubleLE(value, 0);
    this._chunks.push(encodeVarint(BigInt((field << 3) | 1)), b);
    return this;
  }

  bytes(field, value) {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    this._chunks.push(encodeVarint(BigInt((field << 3) | 2)), encodeVarint(BigInt(buf.length)), buf);
    return this;
  }

  string(field, value) {
    return this.bytes(field, Buffer.from(String(value), 'utf8'));
  }

  message(field, buildFn) {
    const inner = new MRPWire();
    buildFn(inner);
    return this.bytes(field, inner.toBuffer());
  }

  toBuffer() {
    return Buffer.concat(this._chunks);
  }

  static parse(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const state = { i: 0 };
    const ints = new Map();
    const floats = new Map();
    const doubles = new Map();
    const blobs = new Map();

    while (state.i < buf.length) {
      const key = readVarint(buf, state);
      if (key === null) return null;
      const field = Number(key >> 3n);
      const wire = Number(key & 7n);
      if (wire === 0) {
        const v = readVarint(buf, state);
        if (v === null) return null;
        ints.set(field, Number(BigInt.asIntN(32, v)));
      } else if (wire === 1) {
        if (state.i + 8 > buf.length) return null;
        doubles.set(field, buf.readDoubleLE(state.i));
        state.i += 8;
      } else if (wire === 2) {
        const lenBig = readVarint(buf, state);
        if (lenBig === null) return null;
        const len = Number(lenBig);
        if (len < 0 || state.i + len > buf.length) return null;
        if (!blobs.has(field)) blobs.set(field, []);
        blobs.get(field).push(Buffer.from(buf.subarray(state.i, state.i + len)));
        state.i += len;
      } else if (wire === 5) {
        if (state.i + 4 > buf.length) return null;
        floats.set(field, buf.readFloatLE(state.i));
        state.i += 4;
      } else {
        return null;
      }
    }

    return {
      ints,
      floats,
      doubles,
      blobs,
      int: (f) => (ints.has(f) ? ints.get(f) : null),
      float: (f) => (floats.has(f) ? floats.get(f) : null),
      double: (f) => (doubles.has(f) ? doubles.get(f) : null),
      bool: (f) => (ints.has(f) ? ints.get(f) !== 0 : null),
      string: (f) => {
        const arr = blobs.get(f);
        return arr?.length ? arr[arr.length - 1].toString('utf8') : null;
      },
      message: (f) => {
        const arr = blobs.get(f);
        return arr?.length ? MRPWire.parse(arr[arr.length - 1]) : null;
      },
      messages: (f) => (blobs.get(f) || []).map((b) => MRPWire.parse(b)).filter(Boolean),
    };
  }
}

export const MRPCodec = {
  msgSendCommand: 1,
  msgSendCommandResult: 2,
  msgSetState: 4,
  msgSendHIDEvent: 8,
  msgDeviceInfo: 15,
  msgClientUpdatesConfig: 16,
  msgVolumeControlAvailability: 17,
  msgGetKeyboardSession: 24,
  msgDeviceInfoUpdate: 37,
  msgSetConnectionState: 38,
  msgWakeDevice: 41,
  msgGeneric: 42,
  msgSetNowPlayingClient: 46,
  msgSetNowPlayingPlayer: 47,
  msgSetVolume: 51,
  msgVolumeDidChange: 52,
  msgRemoveClient: 53,
  msgRemovePlayer: 54,
  msgUpdateClient: 55,
  msgUpdateContentItem: 56,
  msgUpdatePlayer: 58,
  msgVolumeCapabilitiesDidChange: 64,
  msgSetDefaultSupportedCommands: 72,
  msgPlayerClientProperties: 104,

  extSendCommand: 6,
  extSendCommandResult: 7,
  extSetState: 9,
  extSendHIDEvent: 13,
  extDeviceInfo: 20,
  extClientUpdatesConfig: 21,
  extVolumeControlAvailability: 22,
  extGetKeyboardSession: 29,
  extSetConnectionState: 42,
  extWakeDevice: 45,
  extGeneric: 46,
  extSetNowPlayingClient: 50,
  extSetNowPlayingPlayer: 51,
  extSetVolume: 55,
  extVolumeDidChange: 56,
  extRemoveClient: 57,
  extRemovePlayer: 58,
  extUpdateClient: 59,
  extUpdateContentItem: 60,
  extUpdatePlayer: 62,
  extVolumeCapabilitiesDidChange: 68,
  extSetDefaultSupportedCommands: 75,
  extPlayerClientProperties: 86,

  cmdPlay: 1,
  cmdPause: 2,
  cmdTogglePlayPause: 3,
  cmdStop: 4,
  cmdNextTrack: 5,
  cmdPreviousTrack: 6,
  cmdSkipForward: 18,
  cmdSkipBackward: 19,

  hidKeys: {
    up: [1, 0x8c],
    down: [1, 0x8d],
    left: [1, 0x8b],
    right: [1, 0x8a],
    ok: [1, 0x89],
    back: [1, 0x86],
    home: [12, 0x40],
    menu: [12, 0x60],
    stop: [12, 0xb7],
    next: [12, 0xb5],
    previous: [12, 0xb6],
    volumeUp: [12, 0xe9],
    volumeDown: [12, 0xea],
  },

  envelope(type, { identifier = null, extField = null, buildExt = null } = {}) {
    const w = new MRPWire();
    w.int(1, type);
    if (identifier) w.string(2, identifier);
    w.int(4, 0); // errorCode = NoError
    if (extField !== null && buildExt && extField < 85) w.message(extField, buildExt);
    w.string(85, crypto.randomUUID().toUpperCase());
    if (extField !== null && buildExt && extField >= 85) w.message(extField, buildExt);
    return w.toBuffer();
  },

  deviceInfo(identifier, clientId, name = 'House Control') {
    return MRPCodec.envelope(MRPCodec.msgDeviceInfo, {
      identifier,
      extField: MRPCodec.extDeviceInfo,
      buildExt: (info) => info
        .string(1, clientId)
        .string(2, name)
        .string(3, 'iPhone')
        .string(4, '21A329')
        .string(5, 'com.apple.TVRemote')
        .string(6, '344.28')
        .int(7, 1)
        .int(8, 108)
        .bool(9, true)
        .bool(10, true)
        .string(12, 'com.apple.TVMusic')
        .bool(13, true)
        .bool(14, true)
        .bool(15, true)
        .int(17, 2)
        .int(21, 1)
        .int(22, 1),
    });
  },

  setConnectionStateConnected() {
    return MRPCodec.envelope(MRPCodec.msgSetConnectionState, {
      extField: MRPCodec.extSetConnectionState,
      buildExt: (m) => m.int(1, 2),
    });
  },

  clientUpdatesConfig(identifier) {
    return MRPCodec.envelope(MRPCodec.msgClientUpdatesConfig, {
      identifier,
      extField: MRPCodec.extClientUpdatesConfig,
      buildExt: (m) => m.bool(1, true).bool(2, false).bool(3, true).bool(4, true).bool(5, true),
    });
  },

  getKeyboardSession(identifier) {
    return MRPCodec.envelope(MRPCodec.msgGetKeyboardSession, { identifier });
  },

  wakeDevice() {
    return MRPCodec.envelope(MRPCodec.msgWakeDevice, {
      extField: MRPCodec.extWakeDevice,
      buildExt: () => {},
    });
  },

  generic(identifier) {
    return MRPCodec.envelope(MRPCodec.msgGeneric, {
      identifier,
      extField: MRPCodec.extGeneric,
      buildExt: () => {},
    });
  },

  hidEventData(usagePage, usage, down) {
    const prefix = Buffer.from(
      '438922cf08020000'
      + '0000000000000000010000000000000002000000200000000300000001000000000000',
      'hex',
    );
    const mid = Buffer.allocUnsafe(6);
    mid.writeUInt16BE(usagePage, 0);
    mid.writeUInt16BE(usage, 2);
    mid.writeUInt16BE(down ? 1 : 0, 4);
    const suffix = Buffer.from('0000000000000001000000', 'hex');
    return Buffer.concat([prefix, mid, suffix]);
  },

  sendHIDEvent(usagePage, usage, down) {
    return MRPCodec.envelope(MRPCodec.msgSendHIDEvent, {
      extField: MRPCodec.extSendHIDEvent,
      buildExt: (m) => m.bytes(1, MRPCodec.hidEventData(usagePage, usage, down)),
    });
  },

  sendCommand(command, identifier, skipInterval = null) {
    return MRPCodec.envelope(MRPCodec.msgSendCommand, {
      identifier,
      extField: MRPCodec.extSendCommand,
      buildExt: (m) => {
        m.int(1, command);
        if (skipInterval !== null) m.message(2, (opt) => opt.float(5, skipInterval));
      },
    });
  },

  setVolume(volume, deviceUID) {
    return MRPCodec.envelope(MRPCodec.msgSetVolume, {
      extField: MRPCodec.extSetVolume,
      buildExt: (m) => m.float(1, volume).string(2, deviceUID),
    });
  },
};

// MARK: - MRP State (includes tvOS 27.2 app-detection fixes)

function clientBundleId(msg) {
  const b = msg?.string(2);
  if (b) return b;
  const parent = msg?.string(3);
  return parent || null;
}

function parseSupportedCommands(msg) {
  const out = new Set();
  if (!msg) return out;
  for (const info of msg.messages(1)) {
    const cmd = info.int(1);
    if (cmd !== null && info.bool(2) !== false) out.add(cmd);
  }
  return out;
}

function parseContentItem(msg) {
  const id = msg.string(1) || '';
  const meta = msg.message(2);
  if (!meta) return null;
  return {
    identifier: id,
    title: meta.string(1) || null,
    artist: meta.string(7) || null,
    seriesName: meta.string(63) || null,
    playbackRate: meta.float(39),
  };
}

export class MRPState {
  constructor() {
    this.isOn = null;
    this.deviceUID = null;
    this.modelID = null;
    this.deviceName = null;
    this.volumeAvailable = false;
    this.volumeAbsolute = false;
    this.volumeRelative = false;
    this.volume = null;
    this.clients = new Map(); // bundleId -> { bundleId, displayName, activePlayerId, players: Map, defaultCommands: Set, lastPlayingTimestamp }
    this.activeClientId = null;
    this.nowPlayingClientReceived = false;
    this.clientGeneration = 0;
  }

  get appId() {
    return this.activeClientId || null;
  }

  get clientDisplayName() {
    const id = this.appId;
    if (!id) return null;
    const display = this.clients.get(id)?.displayName;
    return display || null;
  }

  get appName() {
    if (this.clientDisplayName) return this.clientDisplayName;
    return this.appId ? TVVocabulary.appName(this.appId) : null;
  }

  get _activePlayer() {
    if (!this.activeClientId) return null;
    const client = this.clients.get(this.activeClientId);
    if (!client) return null;
    const pid = client.activePlayerId || 'MediaRemote-DefaultPlayer';
    return client.players.get(pid) || null;
  }

  get _activeItem() {
    const p = this._activePlayer;
    if (!p || p.location < 0 || p.location >= p.items.length) return null;
    return p.items[p.location];
  }

  get playing() {
    const p = this._activePlayer;
    if (!p || p.playbackState === null) return 'idle';
    if (p.playbackState === 1 || p.playbackState === 5 || p.playbackState === 4) return 'playing';
    if (p.playbackState === 2) return this._activeItem ? 'paused' : 'idle';
    return 'idle';
  }

  get title() {
    const item = this._activeItem;
    if (!item?.title) return null;
    const by = [item.seriesName, item.artist].find((x) => x && x !== item.title);
    return by ? `${by} · ${item.title}` : item.title;
  }

  get supportsTogglePlayPause() {
    if (this._activePlayer?.enabledCommands?.has(MRPCodec.cmdTogglePlayPause)) return true;
    if (this.activeClientId && this.clients.get(this.activeClientId)?.defaultCommands?.has(MRPCodec.cmdTogglePlayPause)) return true;
    return false;
  }

  _snapshot() {
    return JSON.stringify([
      this.isOn,
      this.appId,
      this.appName,
      this.playing,
      this.title,
      this.volume,
      this.volumeAbsolute,
      this.volumeAvailable,
    ]);
  }

  clearIdleActiveClient() {
    if (this.playing !== 'idle' || this.activeClientId === null) return false;
    this.activeClientId = null;
    this.clientGeneration += 1;
    return true;
  }

  _ensureClient(bundle) {
    let client = this.clients.get(bundle);
    if (!client) {
      client = {
        bundleId: bundle,
        displayName: null,
        activePlayerId: null,
        players: new Map(),
        defaultCommands: new Set(),
        lastPlayingTimestamp: null,
      };
      this.clients.set(bundle, client);
    }
    return client;
  }

  _upsertClient(msg) {
    const bundle = clientBundleId(msg);
    if (!bundle) return;
    const client = this._ensureClient(bundle);
    const name = msg.string(7);
    if (name) client.displayName = name;
  }

  _upsertPlayerPath(path) {
    const clientMsg = path.message(2);
    const bundle = clientBundleId(clientMsg);
    if (!bundle) return;
    this._upsertClient(clientMsg);
    const pid = path.message(3)?.string(1);
    const client = this.clients.get(bundle);
    if (pid && client && !client.players.has(pid)) {
      client.players.set(pid, {
        identifier: pid,
        playbackState: null,
        playbackStateTimestamp: null,
        items: [],
        location: 0,
        enabledCommands: new Set(),
      });
    }
  }

  _updateVolumeCapabilities(msg) {
    this.volumeAvailable = msg.bool(1) ?? false;
    const cap = msg.int(2) ?? 0;
    this.volumeAbsolute = cap === 2 || cap === 3;
    this.volumeRelative = cap === 1 || cap === 3;
  }

  _applySetState(msg) {
    const primaryPath = msg.message(9);
    const resolvedPath = msg.message(3)?.message(5);
    const primaryClient = primaryPath?.message(2);
    const resolvedClient = resolvedPath?.message(2);
    const pathBundle = clientBundleId(primaryClient) || clientBundleId(resolvedClient);
    const displayID = msg.string(4) || null;
    const bundle = pathBundle || displayID;
    if (!bundle) return;
    if (primaryClient) this._upsertClient(primaryClient);
    if (resolvedClient) this._upsertClient(resolvedClient);
    const client = this._ensureClient(bundle);
    const fallbackName = primaryClient?.string(7) || resolvedClient?.string(7) || msg.string(5) || null;
    if (fallbackName && !client.displayName) client.displayName = fallbackName;

    const pid = primaryPath?.message(3)?.string(1)
      || resolvedPath?.message(3)?.string(1)
      || 'MediaRemote-DefaultPlayer';
    let player = client.players.get(pid);
    if (!player) {
      player = {
        identifier: pid,
        playbackState: null,
        playbackStateTimestamp: null,
        items: [],
        location: 0,
        enabledCommands: new Set(),
      };
    }
    const psVal = msg.int(6);
    if (psVal !== null) player.playbackState = psVal;
    const tsVal = msg.double(11);
    if (tsVal !== null && tsVal > 0) player.playbackStateTimestamp = tsVal;
    const cmds = msg.message(2);
    if (cmds) player.enabledCommands = parseSupportedCommands(cmds);
    const queue = msg.message(3);
    if (queue) {
      player.location = queue.int(1) ?? 0;
      player.items = queue.messages(2).map(parseContentItem).filter(Boolean);
    } else {
      const np = msg.message(1);
      if (np) {
        const item = {
          identifier: 'nowplaying',
          title: np.string(9) || null,
          artist: np.string(2) || null,
          seriesName: null,
          playbackRate: np.float(5),
        };
        if (item.title || item.artist) {
          player.location = 0;
          player.items = [item];
        }
      }
    }
    client.players.set(pid, player);

    const ps = player.playbackState;
    const isPlayingNow = ps === 1 || ps === 4 || ps === 5;
    const isActivePlayback = isPlayingNow || ps === 2;
    const hasContent = player.items.length > 0;
    const currentPlaying = this.playing;

    if (this.activeClientId === null) {
      if (isPlayingNow || (!this.nowPlayingClientReceived && (isActivePlayback || hasContent))) {
        this.activeClientId = bundle;
        this.clientGeneration += 1;
        if (!client.activePlayerId) client.activePlayerId = pid;
      }
    } else if (this.activeClientId !== bundle) {
      const activeTs = this._activePlayer?.playbackStateTimestamp;
      const newerPlayingTimestamp = isPlayingNow && player.playbackStateTimestamp !== null && activeTs !== null && activeTs !== undefined
        ? player.playbackStateTimestamp > activeTs
        : false;
      if (
        (isPlayingNow && (currentPlaying !== 'playing' || newerPlayingTimestamp)) ||
        (!this.nowPlayingClientReceived && currentPlaying === 'idle' && (isActivePlayback || hasContent)) ||
        (currentPlaying === 'idle' && ps === 2 && hasContent && !this._activeItem)
      ) {
        this.activeClientId = bundle;
        client.activePlayerId = pid;
        this.clientGeneration += 1;
      }
    } else if (!client.activePlayerId && (isActivePlayback || hasContent)) {
      client.activePlayerId = pid;
    }
  }

  apply(fields) {
    const before = this._snapshot();
    const type = fields?.int(1);
    if (type === null || type === undefined) return false;

    switch (type) {
      case MRPCodec.msgDeviceInfo:
      case MRPCodec.msgDeviceInfoUpdate: {
        const info = fields.message(MRPCodec.extDeviceInfo);
        if (info) {
          const name = info.string(2);
          if (name) this.deviceName = name;
          const cluster = info.string(35) || null;
          const uid = info.string(19) || null;
          if (cluster || uid) this.deviceUID = cluster || uid;
          const model = info.string(39);
          if (model) this.modelID = model;
          const count = info.int(22);
          if (count !== null) this.isOn = count >= 1;
        }
        break;
      }
      case MRPCodec.msgVolumeControlAvailability: {
        const v = fields.message(MRPCodec.extVolumeControlAvailability);
        if (v) this._updateVolumeCapabilities(v);
        break;
      }
      case MRPCodec.msgVolumeCapabilitiesDidChange: {
        const v = fields.message(MRPCodec.extVolumeCapabilitiesDidChange);
        if (v) {
          const targetUID = v.string(4);
          if (targetUID === null || targetUID === this.deviceUID) {
            const cap = v.message(1);
            if (cap) this._updateVolumeCapabilities(cap);
          }
        }
        break;
      }
      case MRPCodec.msgVolumeDidChange: {
        const v = fields.message(MRPCodec.extVolumeDidChange);
        if (v) {
          const targetUID = v.string(3);
          const level = v.float(1);
          if ((targetUID === null || targetUID === this.deviceUID) && level !== null) {
            this.volume = Math.round(Math.max(0, Math.min(1, level)) * 100);
          }
        }
        break;
      }
      case MRPCodec.msgSetNowPlayingClient: {
        const msg = fields.message(MRPCodec.extSetNowPlayingClient);
        const client = msg?.message(1);
        if (client) {
          const bundle = clientBundleId(client);
          if (bundle) {
            this.nowPlayingClientReceived = true;
            this._upsertClient(client);
            this.activeClientId = bundle;
          } else {
            this.activeClientId = null;
          }
          this.clientGeneration += 1;
        }
        break;
      }
      case MRPCodec.msgUpdateClient: {
        const client = fields.message(MRPCodec.extUpdateClient)?.message(1);
        if (client) this._upsertClient(client);
        break;
      }
      case MRPCodec.msgRemoveClient: {
        const client = fields.message(MRPCodec.extRemoveClient)?.message(1);
        const bundle = clientBundleId(client);
        if (bundle) {
          this.clients.delete(bundle);
          if (this.activeClientId === bundle) {
            this.activeClientId = null;
            this.clientGeneration += 1;
          }
        }
        break;
      }
      case MRPCodec.msgSetNowPlayingPlayer: {
        const msg = fields.message(MRPCodec.extSetNowPlayingPlayer);
        const path = msg?.message(1);
        const clientMsg = path?.message(2);
        const bundle = clientBundleId(clientMsg);
        if (bundle) {
          this._upsertClient(clientMsg);
          const client = this.clients.get(bundle);
          const pid = path.message(3)?.string(1) || '';
          client.activePlayerId = pid || null;
          if (pid && !client.players.has(pid)) {
            client.players.set(pid, {
              identifier: pid,
              playbackState: null,
              playbackStateTimestamp: null,
              items: [],
              location: 0,
              enabledCommands: new Set(),
            });
          }
          // tvOS 27.2+ omits SetNowPlayingClient and only sends SetNowPlayingPlayer / SetState.
          // Guard against idle system clients overwriting an app with a recorded lastPlayingTimestamp.
          const activeTs = this.activeClientId ? this.clients.get(this.activeClientId)?.lastPlayingTimestamp : null;
          if (!this.nowPlayingClientReceived && (this.activeClientId === null || activeTs === null || activeTs === undefined)) {
            this.activeClientId = bundle;
            this.clientGeneration += 1;
          }
        }
        break;
      }
      case MRPCodec.msgRemovePlayer: {
        const path = fields.message(MRPCodec.extRemovePlayer)?.message(1);
        const bundle = clientBundleId(path?.message(2));
        const pid = path?.message(3)?.string(1);
        if (bundle && pid) {
          const client = this.clients.get(bundle);
          if (client) {
            client.players.delete(pid);
            if (client.activePlayerId === pid) client.activePlayerId = null;
          }
        }
        break;
      }
      case MRPCodec.msgSetState: {
        const state = fields.message(MRPCodec.extSetState);
        if (state) this._applySetState(state);
        break;
      }
      case MRPCodec.msgSetDefaultSupportedCommands: {
        const msg = fields.message(MRPCodec.extSetDefaultSupportedCommands);
        if (msg) {
          const path = msg.message(9);
          const clientMsg = path?.message(2);
          const bundle = clientBundleId(clientMsg) || msg.string(4) || null;
          if (bundle) {
            if (clientMsg) this._upsertClient(clientMsg);
            const client = this._ensureClient(bundle);
            const name = clientMsg?.string(7) || msg.string(5) || null;
            if (name && !client.displayName) client.displayName = name;
            client.defaultCommands = parseSupportedCommands(msg.message(2));
          }
        }
        break;
      }
      case MRPCodec.msgUpdatePlayer: {
        const path = fields.message(MRPCodec.extUpdatePlayer)?.message(1);
        if (path) this._upsertPlayerPath(path);
        break;
      }
      case MRPCodec.msgPlayerClientProperties: {
        const msg = fields.message(MRPCodec.extPlayerClientProperties);
        const path = msg?.message(1);
        if (path) {
          this._upsertPlayerPath(path);
          const clientMsg = path.message(2);
          const bundle = clientBundleId(clientMsg);
          const ts = msg.double(2);
          if (bundle && ts !== null && ts > 0) {
            const client = this._ensureClient(bundle);
            client.lastPlayingTimestamp = Math.max(client.lastPlayingTimestamp ?? 0, ts);
            const pid = path.message(3)?.string(1) || null;
            if (this.playing !== 'playing') {
              if (this.activeClientId === null) {
                this.activeClientId = bundle;
                if (pid) client.activePlayerId = pid;
                this.clientGeneration += 1;
              } else if (this.activeClientId !== bundle) {
                const activeTs = this.clients.get(this.activeClientId)?.lastPlayingTimestamp;
                if (activeTs !== null && activeTs !== undefined && ts > activeTs) {
                  this.activeClientId = bundle;
                  if (pid) client.activePlayerId = pid;
                  this.clientGeneration += 1;
                }
              } else {
                let best = null;
                for (const c of this.clients.values()) {
                  if (c.bundleId !== bundle && (c.lastPlayingTimestamp ?? 0) > ts) {
                    if (!best || (c.lastPlayingTimestamp ?? 0) > (best.lastPlayingTimestamp ?? 0)) best = c;
                  }
                }
                if (best) {
                  this.activeClientId = best.bundleId;
                  if (!best.activePlayerId && best.players.size === 1) {
                    best.activePlayerId = best.players.keys().next().value;
                  }
                  this.clientGeneration += 1;
                }
              }
            }
          }
        }
        break;
      }
      case MRPCodec.msgUpdateContentItem: {
        const msg = fields.message(MRPCodec.extUpdateContentItem);
        const path = msg?.message(2);
        const bundle = clientBundleId(path?.message(2));
        const pid = path?.message(3)?.string(1);
        const player = bundle && pid ? this.clients.get(bundle)?.players.get(pid) : null;
        if (player) {
          for (const u of msg.messages(1).map(parseContentItem).filter(Boolean)) {
            const idx = player.items.findIndex((x) => x.identifier === u.identifier);
            if (idx !== -1) {
              if (u.title !== null) player.items[idx].title = u.title;
              if (u.artist !== null) player.items[idx].artist = u.artist;
              if (u.seriesName !== null) player.items[idx].seriesName = u.seriesName;
              if (u.playbackRate !== null) player.items[idx].playbackRate = u.playbackRate;
            }
          }
        }
        break;
      }
      default:
        break;
    }

    return this._snapshot() !== before;
  }
}

// MARK: - MRP-over-AirPlay 2 Session

export class MRPSession {
  constructor(host, port = 7000) {
    this.host = host;
    this.port = port;
    this.http = new AirPlayHTTP(host, port);
    this.eventChannel = null;
    this.dataChannel = null;
    this.feedbackTimer = null;
    this.waiters = new Map();
    this.cseq = 0;
    this.sessionId = 1 + crypto.randomInt(0, 0x7fffffff);
    this.dacpId = crypto.randomBytes(8).toString('hex').toUpperCase();
    this.activeRemote = 1 + crypto.randomInt(0, 0x7fffffff);
    this.state = new MRPState();
    this.isOpen = false;
    this.onUpdate = null;
    this.onClose = null;
  }

  async open(credentials, deviceId) {
    try {
      await this._openSession(credentials, deviceId);
    } catch (err) {
      this.close();
      throw err;
    }
  }

  async _openSession(credentials, deviceId) {
    this.http.onClose = () => this._handleClose();
    await this.http.open(5000);

    // AirPlay HAP Pair-Verify M1..M4
    const eph = generateX25519();
    const headers = [
      ['User-Agent', 'AirPlay/320.20'],
      ['Connection', 'keep-alive'],
      ['X-Apple-HKP', '3'],
      ['Content-Type', 'application/octet-stream'],
    ];
    const m1 = HAPTLV8.encode([[HAPTLV8.seqNo, Buffer.from([1])], [HAPTLV8.publicKey, eph.rawPublic]]);
    const r2 = await this.http.request({ method: 'POST', uri: '/pair-verify', headers, body: m1 });
    if (r2.status === 403 || r2.status === 470) {
      throw new Error('Apple TV rejected saved credentials: pair this Apple TV again');
    }
    if (r2.status !== 200) throw new Error(`Apple TV verification failed (HTTP ${r2.status})`);
    const tlv2 = HAPTLV8.decode(r2.body);
    const err2 = tlv2.get(HAPTLV8.error);
    if (err2?.length) {
      throw new Error(err2[0] === HAPTLV8.errAuthentication
        ? 'Apple TV rejected saved credentials: pair this Apple TV again'
        : HAPTLV8.errorMessage(err2[0]));
    }
    const serverPub = tlv2.get(HAPTLV8.publicKey);
    const encrypted = tlv2.get(HAPTLV8.encryptedData);
    if (!serverPub || !encrypted) throw new Error('Apple TV returned an unexpected verification answer');

    const { encryptedM3, sharedSecret } = HAPSRP.verify1({
      credentials,
      ephemeral: eph,
      serverPublic: serverPub,
      encrypted,
    });
    const m3 = HAPTLV8.encode([[HAPTLV8.seqNo, Buffer.from([3])], [HAPTLV8.encryptedData, encryptedM3]]);
    const r4 = await this.http.request({ method: 'POST', uri: '/pair-verify', headers, body: m3 });
    if (r4.status !== 200) throw new Error('Apple TV rejected saved credentials: pair this Apple TV again');

    const controlKeys = HAPSRP.deriveKeys({
      sharedSecret,
      salt: 'Control-Salt',
      outputInfo: 'Control-Write-Encryption-Key',
      inputInfo: 'Control-Read-Encryption-Key',
    });
    this.http.enableEncryption(controlKeys.output, controlKeys.input);

    // RTSP SETUP #1 -> EventChannel (read/write reversed)
    const s1Plist = await this._rtspPlist('SETUP', {
      isRemoteControlOnly: true,
      osName: 'iPhone OS',
      sourceVersion: '550.10',
      timingProtocol: 'None',
      model: 'iPhone14,3',
      deviceID: deviceId,
      osVersion: '17.0',
      osBuildVersion: '21A329',
      macAddress: deviceId,
      sessionUUID: crypto.randomUUID().toUpperCase(),
      name: 'House Control',
    });
    const eventPort = typeof s1Plist.eventPort === 'number' ? s1Plist.eventPort : null;
    if (!eventPort) throw new Error('Apple TV gave no AirPlay event port');
    const eventKeys = HAPSRP.deriveKeys({
      sharedSecret,
      salt: 'Events-Salt',
      outputInfo: 'Events-Read-Encryption-Key',
      inputInfo: 'Events-Write-Encryption-Key',
    });
    const ev = new AirPlayEventChannel(this.host, eventPort, eventKeys.output, eventKeys.input);
    await ev.open(5000);
    this.eventChannel = ev;

    // RTSP RECORD
    await this._rtsp('RECORD');

    // RTSP SETUP #2 -> DataStreamChannel (type 130 remote control tunnel)
    const seed = BigInt.asUintN(63, crypto.randomBytes(8).readBigUInt64BE(0)) || 1n;
    const s2Plist = await this._rtspPlist('SETUP', {
      streams: [{
        controlType: 2,
        channelID: crypto.randomUUID().toUpperCase(),
        seed,
        clientUUID: crypto.randomUUID().toUpperCase(),
        type: 130,
        wantsDedicatedSocket: true,
        clientTypeUUID: '1910A70F-DBC0-4242-AF95-115DB30604E1',
      }],
    });
    const dataPort = Array.isArray(s2Plist.streams) && typeof s2Plist.streams[0]?.dataPort === 'number'
      ? s2Plist.streams[0].dataPort
      : null;
    if (!dataPort) throw new Error('Apple TV gave no remote-control channel');
    const dsKeys = HAPSRP.deriveKeys({
      sharedSecret,
      salt: `DataStream-Salt${seed.toString()}`,
      outputInfo: 'DataStream-Output-Encryption-Key',
      inputInfo: 'DataStream-Input-Encryption-Key',
    });
    const ds = new AirPlayDataStreamChannel(this.host, dataPort, dsKeys.output, dsKeys.input);
    ds.onProtobuf = (data) => this._handleMRP(data);
    ds.onClose = () => this._handleClose();
    await ds.open(5000);
    this.dataChannel = ds;
    this.isOpen = true;

    this.feedbackTimer = setInterval(() => {
      if (!this.isOpen) return;
      this._rtsp('POST', { uri: '/feedback' }).catch(() => this._handleClose());
    }, 2000);
    this.feedbackTimer.unref?.();

    // MRP handshake
    const clientId = credentials.clientId.toString('utf8') || crypto.randomUUID().toUpperCase();
    const infoId = crypto.randomUUID().toUpperCase();
    const devReply = await this._sendMRPAndWait(MRPCodec.deviceInfo(infoId, clientId), infoId);
    this.state.apply(devReply);
    this._sendMRP(MRPCodec.setConnectionStateConnected());
    const cfgId = crypto.randomUUID().toUpperCase();
    try { await this._sendMRPAndWait(MRPCodec.clientUpdatesConfig(cfgId), cfgId, 3000); } catch { /* ignore */ }
    const kbId = crypto.randomUUID().toUpperCase();
    try { await this._sendMRPAndWait(MRPCodec.getKeyboardSession(kbId), kbId, 2000); } catch { /* ignore */ }
  }

  async wake() {
    this._sendMRP(MRPCodec.wakeDevice());
  }

  async sleep() {
    await this.pressHID('home', true);
    await sleepMs(150);
    await this.pressHID('ok', false);
  }

  clearIdleActiveClient() {
    if (this.state.clearIdleActiveClient()) this.onUpdate?.();
  }

  async pressHID(key, hold = false) {
    const code = MRPCodec.hidKeys[key];
    if (!code) throw new Error(`Apple TV has no ${key} key`);
    this._sendMRP(MRPCodec.sendHIDEvent(code[0], code[1], true));
    if (hold) await sleepMs(1000);
    this._sendMRP(MRPCodec.sendHIDEvent(code[0], code[1], false));
    const flushId = crypto.randomUUID().toUpperCase();
    try { await this._sendMRPAndWait(MRPCodec.generic(flushId), flushId, 2000); } catch { /* ignore */ }
  }

  async sendMediaCommand(command, skipInterval = null) {
    const id = crypto.randomUUID().toUpperCase();
    const reply = await this._sendMRPAndWait(MRPCodec.sendCommand(command, id, skipInterval), id);
    const err = reply.message(MRPCodec.extSendCommandResult)?.int(1);
    if (err !== null && err !== 0) {
      throw new Error(`Apple TV could not run that playback command (error ${err})`);
    }
  }

  async setVolume(percent) {
    if (!this.state.deviceUID) throw new Error('This Apple TV takes volume up and down only');
    const clamped = Math.max(0, Math.min(100, percent)) / 100;
    this._sendMRP(MRPCodec.setVolume(clamped, this.state.deviceUID));
  }

  close() {
    this.isOpen = false;
    if (this.feedbackTimer) { clearInterval(this.feedbackTimer); this.feedbackTimer = null; }
    this._failWaiters(new Error('Apple TV connection closed'));
    this.dataChannel?.close();
    this.dataChannel = null;
    this.eventChannel?.close();
    this.eventChannel = null;
    this.http.close();
  }

  async _rtsp(method, { uri = null, body = null, contentType = null } = {}) {
    const seq = this.cseq++;
    const headers = [
      ['CSeq', String(seq)],
      ['DACP-ID', this.dacpId],
      ['Active-Remote', String(this.activeRemote)],
      ['Client-Instance', this.dacpId],
      ['User-Agent', 'AirPlay/550.10'],
    ];
    if (contentType) headers.push(['Content-Type', contentType]);
    const target = uri || `rtsp://${this.http.localIP}/${this.sessionId}`;
    const res = await this.http.request({ method, uri: target, protocolVersion: 'RTSP/1.0', headers, body });
    if (res.status === 403 || res.status === 470) {
      throw new Error('Apple TV rejected saved credentials: pair this Apple TV again');
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Apple TV turned ${method} down (HTTP ${res.status})`);
    }
    return res.body;
  }

  async _rtspPlist(method, body) {
    const data = encodeBplistValue(body);
    const resp = await this._rtsp(method, { body: data, contentType: 'application/x-apple-binary-plist' });
    const plist = resp.length ? BinaryPlist.decode(resp) : null;
    return plist && typeof plist === 'object' ? plist : {};
  }

  _sendMRP(raw) {
    if (!this.dataChannel || !this.isOpen) throw new Error('Apple TV connection closed');
    this.dataChannel.sendProtobuf(raw);
  }

  _sendMRPAndWait(raw, identifier, timeoutMs = 5000) {
    if (!this.dataChannel || !this.isOpen) return Promise.reject(new Error('Apple TV connection closed'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.waiters.has(identifier)) return;
        this.waiters.delete(identifier);
        reject(new Error('Apple TV did not answer'));
      }, timeoutMs);
      timer.unref?.();
      this.waiters.set(identifier, { resolve, reject, timer });
      try {
        this.dataChannel.sendProtobuf(raw);
      } catch (err) {
        const w = this.waiters.get(identifier);
        if (w) { this.waiters.delete(identifier); clearTimeout(w.timer); w.reject(err); }
      }
    });
  }

  _handleMRP(raw) {
    const fields = MRPWire.parse(raw);
    if (!fields) return;
    const id = fields.string(2);
    if (id && this.waiters.has(id)) {
      const w = this.waiters.get(id);
      this.waiters.delete(id);
      clearTimeout(w.timer);
      w.resolve(fields);
      return;
    }
    if (this.state.apply(fields)) this.onUpdate?.();
  }

  _handleClose() {
    if (!this.isOpen) return;
    this.close();
    this.onClose?.();
  }

  _failWaiters(err) {
    for (const [, w] of this.waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.waiters.clear();
  }
}

// MARK: - 2-Stage Apple TV Pairing

export class AppleTVPairing {
  constructor(record, companionPort = null, { findCompanionPort = async () => null } = {}) {
    this.record = { ...record, secrets: { ...(record.secrets || {}) } };
    this.companionPort = companionPort;
    this.findCompanionPort = findCompanionPort;
    this.stage = 'airplay';
    this.airplayHTTP = null;
    this.airplaySalt = Buffer.alloc(0);
    this.airplayServerPublic = Buffer.alloc(0);
    this.airplaySigningKey = null;
    this.airplayPairingId = Buffer.alloc(0);
    this.companionPairing = null;
  }

  get canSkip() {
    return this.stage === 'companion';
  }

  get pairingInfo() {
    return {
      id: this.record.id,
      name: this.record.name,
      kind: this.record.kind,
      codeLength: 4,
      codeNumeric: true,
      stage: this.stage,
      step: this.stage === 'airplay' ? 1 : 2,
      steps: this.companionPort ? 2 : 1,
      skippable: this.canSkip,
    };
  }

  _airplayHeaders() {
    return [
      ['User-Agent', 'AirPlay/320.20'],
      ['Connection', 'keep-alive'],
      ['X-Apple-HKP', '3'],
      ['X-Apple-Client-Name', 'House Control'],
      ['Content-Type', 'application/octet-stream'],
    ];
  }

  async start() {
    const http = new AirPlayHTTP(this.record.host, this.record.port || 7000);
    this.airplayHTTP = http;
    try {
      await http.open(6000);
      try {
        await http.request({ method: 'POST', uri: '/pair-pin-start', headers: this._airplayHeaders() });
      } catch { /* ignore */ }
      const m1 = HAPTLV8.encode([[HAPTLV8.method, Buffer.from([0])], [HAPTLV8.seqNo, Buffer.from([1])]]);
      const resp = await http.request({ method: 'POST', uri: '/pair-setup', headers: this._airplayHeaders(), body: m1 });
      if (resp.status === 403 || resp.status === 470) {
        throw new Error('Apple TV refused pairing. On the Apple TV, open Settings › AirPlay and HomeKit › Allow Access and choose Anyone on the Same Network.');
      }
      const tlv = HAPTLV8.decode(resp.body);
      const err = tlv.get(HAPTLV8.error);
      if (err?.length) throw new Error(HAPTLV8.errorMessage(err[0]));
      const salt = tlv.get(HAPTLV8.salt);
      const pub = tlv.get(HAPTLV8.publicKey);
      if (resp.status !== 200 || !salt || !pub) {
        throw new Error(`Apple TV could not start pairing (HTTP ${resp.status})`);
      }
      this.airplaySalt = salt;
      this.airplayServerPublic = pub;
      this.airplaySigningKey = generateEd25519();
      this.airplayPairingId = Buffer.from(crypto.randomUUID().toUpperCase(), 'utf8');
      this.stage = 'airplay';
    } catch (err) {
      this.cancel();
      throw err;
    }
  }

  async finish(rawCode) {
    const digits = String(rawCode || '').replace(/\D+/g, '');
    if (digits.length !== 4) throw new Error('The code on the Apple TV has four digits');

    if (this.stage === 'airplay') {
      const http = this.airplayHTTP;
      if (!http?.isOpen || !this.airplaySigningKey) {
        throw new Error('Start pairing again: Apple TV closed the pairing');
      }
      const { A, M1, M2, K } = HAPSRP.process({
        pin: digits,
        salt: this.airplaySalt,
        serverPublic: this.airplayServerPublic,
        clientPrivate: crypto.randomBytes(32),
      });
      const m3 = HAPTLV8.encode([
        [HAPTLV8.seqNo, Buffer.from([3])],
        [HAPTLV8.publicKey, A],
        [HAPTLV8.proof, M1],
      ]);
      const resp4 = await http.request({ method: 'POST', uri: '/pair-setup', headers: this._airplayHeaders(), body: m3 });
      const tlv4 = HAPTLV8.decode(resp4.body);
      const err4 = tlv4.get(HAPTLV8.error);
      if (err4?.length) throw new Error(HAPTLV8.errorMessage(err4[0]));
      const proof = tlv4.get(HAPTLV8.proof);
      if (proof && !proof.equals(M2)) throw new Error('That is not the code on the TV');

      const { encrypted: encM5, encryptKey } = HAPSRP.step3({
        pairingId: this.airplayPairingId,
        signingKey: this.airplaySigningKey,
        sessionKeyK: K,
        name: 'House Control',
      });
      const m5 = HAPTLV8.encode([[HAPTLV8.seqNo, Buffer.from([5])], [HAPTLV8.encryptedData, encM5]]);
      const resp6 = await http.request({ method: 'POST', uri: '/pair-setup', headers: this._airplayHeaders(), body: m5 });
      const tlv6 = HAPTLV8.decode(resp6.body);
      const err6 = tlv6.get(HAPTLV8.error);
      if (err6?.length) throw new Error(HAPTLV8.errorMessage(err6[0]));
      const encM6 = tlv6.get(HAPTLV8.encryptedData);
      if (!encM6) throw new Error('Apple TV did not send pairing credentials');

      const creds = HAPSRP.step4({
        encrypted: encM6,
        encryptKey,
        signingKey: this.airplaySigningKey,
        pairingId: this.airplayPairingId,
      });
      writeCredentialsToSecrets(creds, this.record.secrets, 'airplay');
      this.record.secrets.deviceId = this.record.secrets.deviceId || randomMAC();
      http.close();
      this.airplayHTTP = null;

      let compPort = this.companionPort;
      if (!compPort) {
        compPort = await this.findCompanionPort(this.record.host, 1.5);
        this.companionPort = compPort;
      }
      if (compPort) {
        const comp = new CompanionPairing();
        try {
          await comp.start(this.record.host, compPort);
          this.companionPairing = comp;
          this.stage = 'companion';
          return false;
        } catch {
          comp.cancel();
          this.companionPort = null;
        }
      }
      return true;
    }

    if (!this.companionPairing) throw new Error('Start pairing again: Apple TV closed the pairing');
    const creds = await this.companionPairing.finish(digits, 'House Control');
    writeCredentialsToSecrets(creds, this.record.secrets, 'companion');
    if (this.companionPort) this.record.secrets.companionPort = String(this.companionPort);
    this.companionPairing = null;
    return true;
  }

  skip() {
    this.companionPairing?.cancel();
    this.companionPairing = null;
    return this.record;
  }

  cancel() {
    this.airplayHTTP?.close();
    this.airplayHTTP = null;
    this.companionPairing?.cancel();
    this.companionPairing = null;
  }
}

// MARK: - Apple TV Driver

export function createAppleTVDriver(record, save = () => {}, { findCompanionPort = async () => null } = {}) {
  let mrp = null;
  let companion = null;
  let openingMRP = null;
  let openingCompanion = null;
  let watching = false;
  let closed = false;
  let reconnectTimer = null;
  let apps = null;
  let loadingApps = false;
  let launchedAppId = null;
  let launchedAtGeneration = null;
  let lastNonZeroVolume = 30;

  const driver = { onChange: null };

  const hasCompanionCredentials = () => credentialsFromSecrets(record.secrets, 'companion') !== null;

  function deviceId() {
    if (record.secrets?.deviceId) return record.secrets.deviceId;
    const made = randomMAC();
    record.secrets = { ...(record.secrets || {}), deviceId: made };
    save(record);
    return made;
  }

  function resolvedAppName(id, mrpDisplayName) {
    if (mrpDisplayName) return mrpDisplayName;
    const found = apps?.find((a) => a.id === id);
    if (found?.name) return found.name;
    return TVVocabulary.appName(id);
  }

  function reconnectLater() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (closed || !watching) return;
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (closed || !watching) return;
      let mrpOK = false;
      try { await connectMRP(); mrpOK = true; } catch { /* retry */ }
      if (hasCompanionCredentials()) await connectCompanion();
      if (mrpOK) driver.onChange?.();
      else reconnectLater();
    }, 8000);
    reconnectTimer.unref?.();
  }

  async function connectMRP() {
    if (mrp?.isOpen) return mrp;
    mrp?.close();
    mrp = null;
    if (openingMRP) return openingMRP;
    openingMRP = (async () => {
      const creds = credentialsFromSecrets(record.secrets, 'airplay');
      if (!creds) throw new Error('Pair this Apple TV again: House Control lost its credentials');
      const session = new MRPSession(record.host, record.port || 7000);
      await session.open(creds, deviceId());
      for (let i = 0; i < 5 && !session.state.appId && !closed; i += 1) {
        await sleepMs(60);
      }
      return session;
    })();
    let made;
    try {
      made = await openingMRP;
    } finally {
      openingMRP = null;
    }
    if (closed) { made.close(); throw new Error('Driver closed'); }
    made.onUpdate = () => driver.onChange?.();
    made.onClose = () => {
      if (mrp !== made) return;
      mrp = null;
      if (watching && !closed) reconnectLater();
    };
    mrp = made;
    return made;
  }

  function loadAppsIfNeeded(session) {
    if (apps !== null || loadingApps) return;
    loadingApps = true;
    session.fetchApps()
      .then((list) => {
        if (Array.isArray(list) && list.length && !closed) {
          apps = list;
          driver.onChange?.();
        }
      })
      .catch(() => {})
      .finally(() => { loadingApps = false; });
  }

  async function connectCompanion() {
    if (companion?.isOpen) return companion;
    companion?.close();
    companion = null;
    const creds = credentialsFromSecrets(record.secrets, 'companion');
    if (!creds) return null;
    if (openingCompanion) return openingCompanion;
    openingCompanion = (async () => {
      const savedPort = record.secrets?.companionPort ? Number.parseInt(record.secrets.companionPort, 10) : null;
      if (savedPort) {
        const s = new CompanionSession(record.host, savedPort);
        try {
          await s.open(creds, deviceId());
          return s;
        } catch {
          s.close();
        }
      }
      const freshPort = await findCompanionPort(record.host, 1.8);
      if (!freshPort) return null;
      if (freshPort !== savedPort) {
        record.secrets = { ...(record.secrets || {}), companionPort: String(freshPort) };
        save(record);
      }
      const s = new CompanionSession(record.host, freshPort);
      try {
        await s.open(creds, deviceId());
        return s;
      } catch {
        s.close();
        return null;
      }
    })();
    let made;
    try {
      made = await openingCompanion;
    } catch {
      made = null;
    } finally {
      openingCompanion = null;
    }
    if (!made || closed) { made?.close(); return null; }
    made.onUpdate = () => driver.onChange?.();
    made.onClose = () => {
      if (companion !== made) return;
      companion = null;
      if (watching && !closed) reconnectLater();
    };
    companion = made;
    loadAppsIfNeeded(made);
    return made;
  }

  async function sendKey(key, mrpSession, compSession) {
    switch (key) {
      case 'power': {
        const isPlaying = mrpSession.state.playing === 'playing' || mrpSession.state.playing === 'paused';
        const currentlyOn = isPlaying ? true : (compSession?.powerOn ?? mrpSession.state.isOn ?? true);
        if (currentlyOn) {
          launchedAppId = null;
          launchedAtGeneration = null;
          if (compSession) await compSession.sleep();
          else await mrpSession.sleep();
        } else {
          if (compSession) try { await compSession.wake(); } catch { /* ignore */ }
          await mrpSession.wake();
        }
        break;
      }
      case 'mute': {
        const currentVol = mrpSession.state.volume ?? compSession?.volume;
        if (mrpSession.state.volumeAbsolute && currentVol !== null && currentVol !== undefined) {
          if (currentVol > 0) lastNonZeroVolume = currentVol;
          await mrpSession.setVolume(currentVol === 0 ? Math.max(1, lastNonZeroVolume) : 0);
        } else if (compSession?.supportsVolume && currentVol !== null && currentVol !== undefined) {
          if (currentVol > 0) lastNonZeroVolume = currentVol;
          await compSession.setVolume(currentVol === 0 ? Math.max(1, lastNonZeroVolume) : 0);
        } else {
          throw new Error('This Apple TV has no mute control');
        }
        break;
      }
      case 'channelUp':
        if (!compSession) throw new Error('Apple TV has no channel up key without Companion pairing');
        await compSession.pressHID(CompanionHID.channelUp);
        break;
      case 'channelDown':
        if (!compSession) throw new Error('Apple TV has no channel down key without Companion pairing');
        await compSession.pressHID(CompanionHID.channelDown);
        break;
      case 'guide':
        if (!compSession) throw new Error('Apple TV has no guide key without Companion pairing');
        await compSession.pressHID(CompanionHID.guide);
        break;
      case 'play':
        await mrpSession.sendMediaCommand(MRPCodec.cmdPlay);
        break;
      case 'pause':
        await mrpSession.sendMediaCommand(MRPCodec.cmdPause);
        break;
      case 'stop':
        await mrpSession.sendMediaCommand(MRPCodec.cmdStop);
        break;
      case 'next':
        await mrpSession.sendMediaCommand(MRPCodec.cmdNextTrack);
        break;
      case 'previous':
        await mrpSession.sendMediaCommand(MRPCodec.cmdPreviousTrack);
        break;
      case 'forward':
        try {
          await mrpSession.sendMediaCommand(MRPCodec.cmdSkipForward, 15);
        } catch (err) {
          if (!compSession) throw err;
          await compSession.mediaControl(CompanionMediaCommand.skipBy, [['_skpS', opackDouble(15)]]);
        }
        break;
      case 'rewind':
        try {
          await mrpSession.sendMediaCommand(MRPCodec.cmdSkipBackward, 15);
        } catch (err) {
          if (!compSession) throw err;
          await compSession.mediaControl(CompanionMediaCommand.skipBy, [['_skpS', opackDouble(-15)]]);
        }
        break;
      case 'playpause':
        if (mrpSession.state.supportsTogglePlayPause) {
          await mrpSession.sendMediaCommand(MRPCodec.cmdTogglePlayPause);
        } else if (mrpSession.state.playing === 'playing') {
          await mrpSession.sendMediaCommand(MRPCodec.cmdPause);
        } else if (mrpSession.state.playing === 'paused') {
          await mrpSession.sendMediaCommand(MRPCodec.cmdPlay);
        } else if (compSession) {
          await compSession.pressHID(CompanionHID.playPause);
        } else {
          await mrpSession.sendMediaCommand(MRPCodec.cmdTogglePlayPause);
        }
        break;
      default:
        if (key === 'home') {
          launchedAppId = null;
          launchedAtGeneration = null;
          mrpSession.clearIdleActiveClient();
        }
        await mrpSession.pressHID(key);
        break;
    }
  }

  driver.read = async () => {
    deviceId();
    const [mrpSession, compSession] = await Promise.all([connectMRP(), connectCompanion()]);
    const st = mrpSession.state;
    const playing = st.playing;
    const isPlayingOrPaused = playing === 'playing' || playing === 'paused';
    const on = isPlayingOrPaused ? true : (compSession?.powerOn ?? st.isOn ?? true);

    const tv = { on };
    const absVol = st.volumeAbsolute ? st.volume : (compSession?.supportsVolume ? compSession.volume : null);
    const hasAbsoluteVolume = st.volumeAbsolute || Boolean(compSession?.supportsVolume);

    if (!on) {
      launchedAppId = null;
      launchedAtGeneration = null;
    } else {
      if (launchedAppId && (st.clientGeneration !== launchedAtGeneration || st.appId === launchedAppId)) {
        launchedAppId = null;
        launchedAtGeneration = null;
      }
      if (launchedAppId) {
        tv.appId = launchedAppId;
        tv.app = resolvedAppName(launchedAppId, null);
        tv.playing = 'idle';
        tv.title = '';
      } else {
        tv.appId = st.appId || '';
        tv.app = st.appId ? resolvedAppName(st.appId, st.clientDisplayName) : '';
        tv.playing = playing;
        tv.title = st.title || '';
      }
      if (absVol !== null && absVol !== undefined) {
        tv.volume = absVol;
        tv.muted = absVol === 0;
        if (absVol > 0) lastNonZeroVolume = absVol;
      }
    }

    const keys = [
      'up', 'down', 'left', 'right', 'ok', 'back', 'home', 'menu',
      'playpause', 'play', 'pause', 'stop', 'next', 'previous', 'rewind', 'forward',
      'volumeUp', 'volumeDown', 'power',
    ];
    if (hasAbsoluteVolume) keys.push('mute');
    if (hasCompanionCredentials()) keys.push('channelUp', 'channelDown', 'guide');

    const features = {
      power: true,
      volume: hasAbsoluteVolume ? 'level' : 'steps',
      mute: hasAbsoluteVolume,
      keys: TVVocabulary.keys.filter((k) => keys.includes(k)),
      apps: apps || [],
      text: hasCompanionCredentials(),
    };
    return { tv, tvFeatures: features };
  };

  driver.send = async (patch) => {
    const [mrpSession, compSession] = await Promise.all([connectMRP(), connectCompanion()]);

    if (typeof patch.on === 'boolean') {
      if (patch.on) {
        if (compSession) try { await compSession.wake(); } catch { /* ignore */ }
        await mrpSession.wake();
      } else {
        launchedAppId = null;
        launchedAtGeneration = null;
        if (compSession) await compSession.sleep();
        else await mrpSession.sleep();
      }
    }

    const level = asNumber(patch.volume);
    if (level !== null) {
      const clamped = Math.max(0, Math.min(100, level));
      if (mrpSession.state.volumeAbsolute) {
        await mrpSession.setVolume(clamped);
        if (clamped > 0) lastNonZeroVolume = Math.round(clamped);
      } else if (compSession?.supportsVolume) {
        await compSession.setVolume(clamped);
        if (clamped > 0) lastNonZeroVolume = Math.round(clamped);
      } else {
        throw new Error('This Apple TV takes volume up and down only');
      }
    }

    if (typeof patch.muted === 'boolean') {
      const target = patch.muted ? 0 : Math.max(1, lastNonZeroVolume);
      if (mrpSession.state.volumeAbsolute) await mrpSession.setVolume(target);
      else if (compSession?.supportsVolume) await compSession.setVolume(target);
      else throw new Error('This Apple TV has no mute control');
    }

    if (typeof patch.key === 'string') {
      await sendKey(patch.key, mrpSession, compSession);
    }

    if (typeof patch.app === 'string' && patch.app) {
      if (!compSession) {
        throw new Error(hasCompanionCredentials()
          ? 'Could not reach Apple TV Companion to open apps'
          : 'Pair Step 2 (Companion) to open apps on this Apple TV');
      }
      await compSession.launchApp(patch.app);
      if (!patch.app.includes('://')) {
        launchedAppId = patch.app;
        launchedAtGeneration = mrpSession.state.clientGeneration;
      }
    }

    if (typeof patch.text === 'string' && patch.text) {
      if (!compSession) {
        throw new Error(hasCompanionCredentials()
          ? 'Could not reach Apple TV Companion to type text'
          : 'Pair Step 2 (Companion) to type text on this Apple TV');
      }
      await compSession.typeText(patch.text);
    }
  };

  driver.watch = (on) => {
    if (on === watching) return;
    watching = on;
    if (on) {
      connectMRP()
        .then(async () => {
          if (hasCompanionCredentials()) await connectCompanion();
          driver.onChange?.();
        })
        .catch(() => reconnectLater());
    } else if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  driver.close = () => {
    closed = true;
    watching = false;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    mrp?.close();
    mrp = null;
    companion?.close();
    companion = null;
  };

  return driver;
}
