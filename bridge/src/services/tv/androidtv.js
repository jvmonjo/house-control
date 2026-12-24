import crypto from 'node:crypto';
import tls from 'node:tls';
import { ProtoBuilder, TVVocabulary, asNumber, parseProto, stripBrackets, unframeProto } from './common.js';

// Android TV Remote v2 (protobuf over TLS with client certificate).
// Pairing port: 6467, Remote port: 6466.

// MARK: - Minimal DER & self-signed X.509 v3 RSA-2048 identity

function derTlv(tag, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const n = buf.length;
  let lenBytes;
  if (n < 0x80) {
    lenBytes = Buffer.from([n]);
  } else {
    const tmp = [];
    let v = n;
    while (v > 0) {
      tmp.unshift(v & 0xff);
      v >>= 8;
    }
    lenBytes = Buffer.from([0x80 | tmp.length, ...tmp]);
  }
  return Buffer.concat([Buffer.from([tag]), lenBytes, buf]);
}

const derSeq = (...items) => derTlv(0x30, Buffer.concat(items));
const derSet = (...items) => derTlv(0x31, Buffer.concat(items));
const DER_NULL = Buffer.from([0x05, 0x00]);
const derExplicit = (n, inner) => derTlv(0xa0 | n, inner);
const derUtf8 = (s) => derTlv(0x0c, Buffer.from(s, 'utf8'));
const derBitString = (d) => derTlv(0x03, Buffer.concat([Buffer.from([0]), d]));

function derInteger(bytes) {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  let b = bytes.subarray(start);
  if (b.length === 0) b = Buffer.from([0]);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derTlv(0x02, b);
}

function derOid(parts) {
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i];
    const chunk = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      chunk.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...chunk);
  }
  return derTlv(0x06, Buffer.from(out));
}

function derTime(date) {
  const y = date.getUTCFullYear();
  const pad = (n) => String(n).padStart(2, '0');
  const tail = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  if (y < 2050) {
    return derTlv(0x17, Buffer.from(`${String(y).slice(-2)}${tail}`, 'ascii'));
  }
  return derTlv(0x18, Buffer.from(`${String(y)}${tail}`, 'ascii'));
}

export function derToPem(der, label) {
  const b64 = Buffer.from(der).toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function trimLeadingZeros(buf) {
  let i = 0;
  while (i < buf.length && buf[i] === 0) i += 1;
  return Buffer.from(buf.subarray(i));
}

export function rsaNumbersFromCertDER(certDER) {
  try {
    const x509 = new crypto.X509Certificate(certDER);
    const jwk = x509.publicKey.export({ format: 'jwk' });
    if (!jwk || jwk.kty !== 'RSA' || !jwk.n || !jwk.e) return null;
    const modulus = trimLeadingZeros(Buffer.from(jwk.n, 'base64url'));
    const exponent = trimLeadingZeros(Buffer.from(jwk.e, 'base64url'));
    return { modulus, exponent };
  } catch {
    return null;
  }
}

export function generateAndroidTVIdentity(commonName = 'atvremote') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDER = publicKey.export({ type: 'spki', format: 'der' });
  const privateDER = privateKey.export({ type: 'pkcs1', format: 'der' });

  const now = Date.now();
  const notBefore = new Date(now - 86400 * 1000);
  const notAfter = new Date(now + 30 * 365 * 86400 * 1000);
  const name = derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derUtf8(commonName))));
  const alg = derSeq(derOid([1, 2, 840, 113549, 1, 1, 11]), DER_NULL); // sha256WithRSAEncryption
  const serial = crypto.randomBytes(8);
  serial[0] &= 0x7f;

  const tbs = derSeq(
    derExplicit(0, derInteger(Buffer.from([2]))), // v3
    derInteger(serial),
    alg,
    name,
    derSeq(derTime(notBefore), derTime(notAfter)),
    name,
    spkiDER,
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDER = derSeq(tbs, alg, derBitString(signature));

  return {
    cert: certDER.toString('base64'),
    key: privateDER.toString('base64'),
    certDER,
    keyDER: privateDER,
  };
}

function tlsOptionsFromSecrets(secrets) {
  if (!secrets?.cert || !secrets?.key) return null;
  const certDER = Buffer.from(secrets.cert, 'base64');
  const keyDER = Buffer.from(secrets.key, 'base64');
  if (!certDER.length || !keyDER.length) return null;
  return {
    certDER,
    keyDER,
    certPEM: derToPem(certDER, 'CERTIFICATE'),
    keyPEM: derToPem(keyDER, 'RSA PRIVATE KEY'),
  };
}

// MARK: - Key map

export const ANDROID_TV_KEYS = {
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  ok: 23,
  back: 4,
  home: 3,
  menu: 82,
  info: 165,
  guide: 172,
  settings: 176,
  input: 178,
  playpause: 85,
  play: 126,
  pause: 127,
  stop: 86,
  next: 87,
  previous: 88,
  rewind: 89,
  forward: 90,
  volumeUp: 24,
  volumeDown: 25,
  mute: 164,
  channelUp: 166,
  channelDown: 167,
  power: 26,
  0: 7,
  1: 8,
  2: 9,
  3: 10,
  4: 11,
  5: 12,
  6: 13,
  7: 14,
  8: 15,
  9: 16,
};

// MARK: - Framed protobuf TLS socket

class ProtoSocket {
  constructor(host, port, tlsCreds) {
    this.host = host;
    this.port = port;
    this.tlsCreds = tlsCreds;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.serverCertDER = null;
    this.onMessage = null;
    this.onClose = null;
    this.isOpen = false;
    this.closed = false;
  }

  open(timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = tls.connect({
        host: stripBrackets(this.host),
        port: this.port,
        cert: this.tlsCreds.certPEM,
        key: this.tlsCreds.keyPEM,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: false,
      });
      this.socket = socket;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error('The TV did not answer'));
      }, timeoutMs);
      timer.unref?.();

      socket.once('secureConnect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          const peer = socket.getPeerCertificate(false);
          if (peer?.raw) this.serverCertDER = Buffer.from(peer.raw);
        } catch { /* ignore */ }
        this.isOpen = true;
        resolve();
      });

      socket.on('data', (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        const { messages, rest } = unframeProto(this.buffer);
        this.buffer = rest;
        for (const msg of messages) this.onMessage?.(msg);
      });

      socket.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`The TV did not let House Control in (${err.message})`));
        } else {
          this._finish();
        }
      });

      socket.on('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('The connection to the TV closed'));
        } else {
          this._finish();
        }
      });
    });
  }

  send(builder) {
    if (!this.isOpen || !this.socket) return;
    this.socket.write(builder.framed());
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.isOpen = false;
    this.onMessage = null;
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.socket = null;
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    this.isOpen = false;
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.socket = null;
    this.onClose?.();
  }
}

class Inbox {
  constructor() {
    this.queued = [];
    this.waiter = null;
  }

  put(msg) {
    if (this.waiter && this.waiter.match(msg)) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve(msg);
    } else {
      this.queued.push(msg);
    }
  }

  fail(err) {
    if (!this.waiter) return;
    const w = this.waiter;
    this.waiter = null;
    clearTimeout(w.timer);
    w.reject(err);
  }

  next(timeoutMs, match) {
    const idx = this.queued.findIndex(match);
    if (idx !== -1) return Promise.resolve(this.queued.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error('The TV did not answer'));
      }, timeoutMs);
      timer.unref?.();
      this.waiter = { match, resolve, reject, timer };
    });
  }
}

// MARK: - Pairing

export class AndroidTVPairing {
  constructor(host, port, secrets) {
    this.host = host;
    this.port = port;
    this.secrets = secrets;
    this.socket = null;
    this.inbox = new Inbox();
  }

  _outer(buildFn) {
    const p = new ProtoBuilder();
    p.int(1, 2).int(2, 200);
    buildFn(p);
    return p;
  }

  async _answer(field) {
    const msg = await this.inbox.next(10000, (m) => m.has(field) || (m.int(2) ?? 200) !== 200);
    const status = msg.int(2);
    if (status !== null && status !== 200) {
      throw new Error(status === 402 ? 'That is not the code on the TV' : `The TV refused to pair (status ${status})`);
    }
    return msg;
  }

  async start(clientName = 'House Control') {
    const creds = tlsOptionsFromSecrets(this.secrets);
    if (!creds) throw new Error('The TV pairing is damaged: pair the TV again');
    const socket = new ProtoSocket(this.host, this.port, creds);
    this.socket = socket;
    socket.onMessage = (data) => {
      const fields = parseProto(data);
      if (fields) this.inbox.put(fields);
    };
    socket.onClose = () => this.inbox.fail(new Error('The TV closed the pairing'));
    await socket.open();
    socket.send(this._outer((p) => p.message(10, (m) => m.string(1, 'atvremote').string(2, clientName))));
    await this._answer(11);
    // Input role, six hexadecimal symbols.
    socket.send(this._outer((p) => p.message(20, (m) => m.message(1, (e) => e.int(1, 3).int(2, 6)).int(3, 1))));
    await this._answer(20);
    socket.send(this._outer((p) => p.message(30, (m) => m.message(1, (e) => e.int(1, 3).int(2, 6)).int(2, 1))));
    await this._answer(31);
  }

  async finish(rawCode) {
    if (!this.socket?.isOpen) throw new Error('Start pairing again: the TV closed the pairing');
    const code = String(rawCode || '').replace(/\s+/g, '').toUpperCase();
    if (!/^[0-9A-F]{6}$/.test(code)) {
      throw new Error('The code on the TV has six letters and digits');
    }
    const check = parseInt(code.slice(0, 2), 16);
    const tail = Buffer.from(code.slice(2), 'hex');
    const creds = tlsOptionsFromSecrets(this.secrets);
    const mine = creds ? rsaNumbersFromCertDER(creds.certDER) : null;
    const theirs = this.socket.serverCertDER ? rsaNumbersFromCertDER(this.socket.serverCertDER) : null;
    if (!mine || !theirs) throw new Error("Could not read the TV's certificate");

    const hash = crypto.createHash('sha256');
    hash.update(mine.modulus);
    hash.update(mine.exponent);
    hash.update(theirs.modulus);
    hash.update(theirs.exponent);
    hash.update(tail);
    const secret = hash.digest();
    if (secret[0] !== check) throw new Error('That is not the code on the TV');
    this.socket.send(this._outer((p) => p.message(40, (m) => m.bytes(1, secret))));
    await this._answer(41);
    this.socket.close();
  }

  cancel() {
    this.socket?.close();
    this.socket = null;
  }
}

// MARK: - Remote session

const ANDROID_TV_FEATURES = 1 | 2 | 4 | 32 | 64 | 512;

export class AndroidTVSession {
  constructor(host, port, tlsCreds) {
    this.socket = new ProtoSocket(host, port, tlsCreds);
    this.started = false;
    this.isOn = null;
    this.volume = null; // { level, max, muted }
    this.app = null;
    this.model = null;
    this.vendor = null;
    this.imeCounter = 0;
    this.fieldCounter = 0;
    this.lastHeard = Date.now();
    this.startWaiters = [];
    this.onUpdate = null;
    this.onClose = null;
  }

  get isAlive() {
    return this.socket.isOpen && Date.now() - this.lastHeard < 20000;
  }

  async open() {
    this.socket.onMessage = (data) => this._handle(data);
    this.socket.onClose = () => {
      const waiting = this.startWaiters.splice(0);
      const err = new Error('The TV closed the connection. If it keeps doing so, pair it again.');
      for (const w of waiting) w.reject(err);
      this.onClose?.();
    };
    await this.socket.open();
    if (this.started) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.started) return;
        const waiting = this.startWaiters.splice(0);
        const err = new Error('The TV did not answer');
        for (const w of waiting) w.reject(err);
      }, 6000);
      timer.unref?.();
      this.startWaiters.push({
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
    });
  }

  close() {
    this.socket.close();
  }

  _send(buildFn) {
    const p = new ProtoBuilder();
    buildFn(p);
    this.socket.send(p);
  }

  _handle(data) {
    this.lastHeard = Date.now();
    const m = parseProto(data);
    if (!m) return;
    let changed = false;
    const configure = m.message(1);
    if (configure) {
      const info = configure.message(2);
      this.model = info?.string(1) ?? this.model;
      this.vendor = info?.string(2) ?? this.vendor;
      const agreed = (configure.int(1) ?? ANDROID_TV_FEATURES) & ANDROID_TV_FEATURES;
      this._send((p) => p.message(1, (c) => c
        .int(1, agreed)
        .message(2, (i) => i.int(3, 1).string(4, '1').string(5, 'atvremote').string(6, '1.0.0'))));
    } else if (m.has(2)) {
      this._send((p) => p.message(2, (s) => s.int(1, ANDROID_TV_FEATURES)));
    } else if (m.message(8)) {
      const ping = m.message(8);
      this._send((p) => p.message(9, (r) => r.int(1, ping.int(1) ?? 0)));
    } else if (m.message(40)) {
      const start = m.message(40);
      this.isOn = (start.int(1) ?? 0) !== 0;
      this.started = true;
      changed = true;
      const waiting = this.startWaiters.splice(0);
      for (const w of waiting) w.resolve();
    } else if (m.message(50)) {
      const v = m.message(50);
      this.volume = {
        level: v.int(7) ?? 0,
        max: Math.max(1, v.int(6) ?? 100),
        muted: (v.int(8) ?? 0) !== 0,
      };
      changed = true;
    } else if (m.message(20)) {
      const ime = m.message(20);
      const info = ime.message(1);
      if (info) {
        const pkg = info.string(12);
        // The IME report names the input method, not the foreground app:
        // system keyboards/services (…inputmethod…, com.google.android.gms…)
        // must not pose as the app on screen ("Service").
        const system = !pkg || /inputmethod|\.gms\b|\.service$|^com\.android\./.test(pkg);
        // A known app package in the report is the app on screen, even
        // without Cast (which some Chromecasts refuse).
        const known = pkg && TVVocabulary.knownApps.some(([, ids]) => ids.includes(pkg));
        if (pkg && pkg !== this.lastPkg) { this.lastPkg = pkg; console.log(`[tv] ime pkg=${pkg}`); }
        if ((!system || known) && pkg !== this.app) { this.app = pkg; changed = true; }
        this.imeCounter = info.int(1) ?? this.imeCounter;
      }
      this.fieldCounter = ime.message(2)?.int(1) ?? this.fieldCounter;
    } else if (m.message(22)?.message(2)) {
      this.fieldCounter = m.message(22).message(2).int(1) ?? this.fieldCounter;
    } else if (m.message(21)) {
      const batch = m.message(21);
      this.imeCounter = batch.int(1) ?? this.imeCounter;
      this.fieldCounter = batch.int(2) ?? this.fieldCounter;
    }
    if (changed) this.onUpdate?.();
  }

  key(code, direction = 3) {
    this._send((p) => p.message(10, (k) => k.int(1, code).int(2, direction)));
  }

  link(url) {
    this._send((p) => p.message(90, (l) => l.string(1, url)));
  }

  text(value) {
    const str = String(value);
    const n = str.length; // UTF-16 code units, matching JS string.length
    this._send((p) => p.message(21, (b) => b
      .int(1, this.imeCounter)
      .int(2, this.fieldCounter)
      .message(3, (e) => e
        .int(1, 1)
        .message(2, (t) => t.int(1, n).int(2, n).string(3, str)))));
  }
}

// MARK: - Driver

export function createAndroidTVDriver(record) {
  let session = null;
  let opening = null;
  let watching = false;
  let closed = false;
  let reconnectTimer = null;

  const driver = {
    onChange: null,
    get model() { return session?.model ?? null; },
    get vendor() { return session?.vendor ?? null; },
  };

  async function connected() {
    if (session?.isAlive) return session;
    session?.close();
    session = null;
    if (opening) return opening;
    opening = (async () => {
      const creds = tlsOptionsFromSecrets(record.secrets);
      if (!creds) throw new Error('Pair this TV again: House Control lost its certificate');
      const made = new AndroidTVSession(record.host, record.port || 6466, creds);
      await made.open();
      for (let i = 0; i < 10 && made.volume === null && !closed; i += 1) {
        await new Promise((r) => { const t = setTimeout(r, 80); t.unref?.(); });
      }
      return made;
    })();
    let made;
    try {
      made = await opening;
    } finally {
      opening = null;
    }
    if (closed) { made.close(); throw new Error('Driver closed'); }
    made.onUpdate = () => driver.onChange?.();
    made.onClose = () => {
      if (session !== made) return;
      session = null;
      if (watching && !closed) {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(async () => {
          reconnectTimer = null;
          if (closed || !watching || session) return;
          try { await connected(); driver.onChange?.(); } catch { /* ignore */ }
        }, 5000);
        reconnectTimer.unref?.();
      }
    };
    session = made;
    return made;
  }

  driver.connected = connected;

  driver.read = async () => {
    const s = await connected();
    const tv = { on: Boolean(s.isOn) };
    if (s.volume) {
      tv.volume = Math.round((s.volume.level / s.volume.max) * 100);
      tv.muted = s.volume.muted;
    }
    if (s.app) {
      tv.appId = s.app;
      tv.app = TVVocabulary.appName(s.app);
    }
    const features = {
      power: true,
      volume: s.volume ? 'level' : 'steps',
      mute: true,
      keys: TVVocabulary.keys,
      apps: TVVocabulary.androidTVApps,
      text: true,
    };
    return { tv, tvFeatures: features };
  };

  driver.send = async (patch) => {
    const s = await connected();
    if (typeof patch.on === 'boolean') {
      if (s.isOn !== null) {
        if (s.isOn !== patch.on) s.key(26);
      } else {
        s.key(patch.on ? 224 : 223);
      }
    }
    const target = asNumber(patch.volume);
    if (target !== null && s.volume) {
      const want = Math.round((Math.max(0, Math.min(100, target)) / 100) * s.volume.max);
      const steps = want - s.volume.level;
      const count = Math.min(Math.abs(steps), 60);
      for (let i = 0; i < count; i += 1) {
        s.key(steps > 0 ? 24 : 25);
        await new Promise((r) => { const t = setTimeout(r, 40); t.unref?.(); });
      }
    }
    if (typeof patch.muted === 'boolean' && patch.muted !== (s.volume ? s.volume.muted : !patch.muted)) {
      s.key(164);
    }
    if (typeof patch.key === 'string') {
      const code = ANDROID_TV_KEYS[patch.key];
      if (code === undefined) throw new Error(`This TV has no ${patch.key} key`);
      s.key(code);
    }
    if (typeof patch.app === 'string' && patch.app) {
      s.link(patch.app.includes('://') ? patch.app : `market://launch?id=${patch.app}`);
    }
    if (typeof patch.text === 'string' && patch.text) {
      s.text(patch.text);
    }
  };

  driver.watch = (on) => {
    watching = on;
    if (on && !session) connected().catch(() => {});
    if (!on && reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  };

  driver.close = () => {
    closed = true;
    watching = false;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    session?.close();
    session = null;
  };

  return driver;
}
