import crypto from 'node:crypto';
import net from 'node:net';
import { TVVocabulary, stripBrackets } from './common.js';
import {
  BinaryPlist,
  HAPChaChaCipher,
  HAPSRP,
  HAPTLV8,
  OPACK,
  generateEd25519,
  generateX25519,
  opackArray,
  opackAsData,
  opackAsDouble,
  opackAsInt,
  opackAsString,
  opackData,
  opackDict,
  opackDouble,
  opackGet,
  opackInt,
  opackString,
  opackUint,
} from './appletv-hap.js';

// Apple TV Companion Link (`_companion-link._tcp`): installed-app listing/launching,
// Remote Text Input (RTI), native instant sleep/wake, system attention state, and extra keys.

export const CompanionFrameType = {
  unknown: 0,
  noOp: 1,
  psStart: 3,
  psNext: 4,
  pvStart: 5,
  pvNext: 6,
  uOpack: 7,
  eOpack: 8,
  pOpack: 9,
};

export const CompanionHID = {
  up: 1,
  down: 2,
  left: 3,
  right: 4,
  menu: 5,
  select: 6,
  home: 7,
  volumeUp: 8,
  volumeDown: 9,
  siri: 10,
  screensaver: 11,
  sleep: 12,
  wake: 13,
  playPause: 14,
  channelUp: 15,
  channelDown: 16,
  guide: 17,
  pageUp: 18,
  pageDown: 19,
};

export const CompanionMediaCommand = {
  play: 1,
  pause: 2,
  nextTrack: 3,
  previousTrack: 4,
  getVolume: 5,
  setVolume: 6,
  skipBy: 7,
};

export function powerFromSystemStatus(state) {
  if (state === 1) return false; // Asleep
  if (state === 2 || state === 3 || state === 4) return true; // Screensaver / Awake / Idle
  return null;
}

function randomInt(min, max) {
  return min + crypto.randomInt(0, max - min + 1);
}

// MARK: - Companion TCP socket

export class CompanionSocket {
  constructor(host, port) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.cipher = null;
    this.isOpen = false;
    this.closed = false;
    this.onFrame = null;
    this.onClose = null;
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
        reject(new Error('Apple TV Companion did not answer'));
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
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this._drain();
      });

      socket.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Apple TV Companion did not answer (${err.message})`));
        } else {
          this._finish();
        }
      });

      socket.on('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('Apple TV Companion connection closed'));
        } else {
          this._finish();
        }
      });
    });
  }

  enableEncryption(outputKey, inputKey) {
    this.cipher = new HAPChaChaCipher(outputKey, inputKey, 12);
  }

  send(type, payload) {
    if (!this.isOpen || !this.socket) throw new Error('Apple TV Companion connection closed');
    const bodyPlain = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const wireLen = bodyPlain.length + (this.cipher && bodyPlain.length ? 16 : 0);
    const header = Buffer.from([
      type & 0xff,
      (wireLen >> 16) & 0xff,
      (wireLen >> 8) & 0xff,
      wireLen & 0xff,
    ]);
    const body = this.cipher && bodyPlain.length
      ? this.cipher.encrypt(bodyPlain, { aad: header })
      : bodyPlain;
    this.socket.write(Buffer.concat([header, body]));
  }

  _drain() {
    while (this.buffer.length >= 4) {
      const b0 = this.buffer[0];
      const wireLen = (this.buffer[1] << 16) | (this.buffer[2] << 8) | this.buffer[3];
      if (this.buffer.length < 4 + wireLen) break;
      const header = this.buffer.subarray(0, 4);
      const wireBody = this.buffer.subarray(4, 4 + wireLen);
      this.buffer = Buffer.from(this.buffer.subarray(4 + wireLen));
      try {
        const plain = this.cipher && wireBody.length
          ? this.cipher.decrypt(wireBody, { aad: header })
          : Buffer.from(wireBody);
        this.onFrame?.(b0, plain);
      } catch {
        this._finish();
        return;
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.isOpen = false;
    this.onFrame = null;
    this.onClose = null;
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

// MARK: - Companion Pairing (Stage 2, 4-digit PIN)

export class CompanionPairing {
  constructor() {
    this.socket = null;
    this.authWaiter = null;
    this.xid = randomInt(0x10000, 0x70000000);
    this.salt = Buffer.alloc(0);
    this.serverPublic = Buffer.alloc(0);
    this.signingKey = null;
    this.pairingId = Buffer.alloc(0);
  }

  async start(host, port) {
    this.cancel();
    const sock = new CompanionSocket(host, port);
    this.socket = sock;
    sock.onFrame = (type, data) => {
      if (type !== CompanionFrameType.psNext && type !== CompanionFrameType.psStart) return;
      let msg;
      try { msg = OPACK.unpack(data); } catch { return; }
      const w = this.authWaiter;
      this.authWaiter = null;
      if (w) { clearTimeout(w.timer); w.resolve(msg); }
    };
    sock.onClose = () => {
      const w = this.authWaiter;
      this.authWaiter = null;
      if (w) { clearTimeout(w.timer); w.reject(new Error('Apple TV closed Companion pairing')); }
    };
    await sock.open(6000);
    const m1 = HAPTLV8.encode([[HAPTLV8.method, Buffer.from([0])], [HAPTLV8.seqNo, Buffer.from([1])]]);
    const resp = await this._exchangeAuth(CompanionFrameType.psStart, opackDict([
      ['_pd', opackData(m1)],
      ['_pwTy', opackInt(1)],
    ]));
    const tlv = CompanionPairing._tlv(resp);
    const salt = tlv.get(HAPTLV8.salt);
    const pub = tlv.get(HAPTLV8.publicKey);
    if (!salt || !pub) throw new Error('Apple TV returned an unexpected Companion pairing answer');
    this.salt = salt;
    this.serverPublic = pub;
    this.signingKey = generateEd25519();
    this.pairingId = Buffer.from(crypto.randomUUID().toUpperCase(), 'utf8');
  }

  async finish(rawPin, clientName = 'House Control') {
    const code = String(rawPin || '').replace(/\D+/g, '');
    if (code.length !== 4) throw new Error('The code on the Apple TV has four digits');
    if (!this.signingKey || !this.socket?.isOpen) {
      throw new Error('Start pairing again: Apple TV closed Companion pairing');
    }
    const clientPrivate = crypto.randomBytes(32);
    const { A, M1, M2, K } = HAPSRP.process({
      pin: code,
      salt: this.salt,
      serverPublic: this.serverPublic,
      clientPrivate,
    });
    const tlv3 = HAPTLV8.encode([
      [HAPTLV8.seqNo, Buffer.from([3])],
      [HAPTLV8.publicKey, A],
      [HAPTLV8.proof, M1],
    ]);
    const resp4 = await this._exchangeAuth(CompanionFrameType.psNext, opackDict([
      ['_pd', opackData(tlv3)],
      ['_pwTy', opackInt(1)],
    ]));
    const tlv4 = CompanionPairing._tlv(resp4);
    const serverProof = tlv4.get(HAPTLV8.proof);
    if (serverProof && !serverProof.equals(M2)) throw new Error('That is not the code on the TV');

    const { encrypted: encM5, encryptKey } = HAPSRP.step3({
      pairingId: this.pairingId,
      signingKey: this.signingKey,
      sessionKeyK: K,
      name: clientName,
    });
    const tlv5 = HAPTLV8.encode([
      [HAPTLV8.seqNo, Buffer.from([5])],
      [HAPTLV8.encryptedData, encM5],
    ]);
    const resp6 = await this._exchangeAuth(CompanionFrameType.psNext, opackDict([
      ['_pd', opackData(tlv5)],
      ['_pwTy', opackInt(1)],
    ]));
    const tlv6 = CompanionPairing._tlv(resp6);
    const encM6 = tlv6.get(HAPTLV8.encryptedData);
    if (!encM6) throw new Error('Apple TV did not send Companion credentials');
    const creds = HAPSRP.step4({
      encrypted: encM6,
      encryptKey,
      signingKey: this.signingKey,
      pairingId: this.pairingId,
    });
    this.cancel();
    return creds;
  }

  cancel() {
    if (this.authWaiter) {
      const w = this.authWaiter;
      this.authWaiter = null;
      clearTimeout(w.timer);
      w.reject(new Error('Pairing canceled'));
    }
    this.socket?.close();
    this.socket = null;
  }

  _exchangeAuth(type, body, timeoutMs = 8000) {
    if (!this.socket?.isOpen) return Promise.reject(new Error('Apple TV closed Companion pairing'));
    this.xid += 1;
    const pairs = [...body.v, [opackString('_x'), opackInt(this.xid)]];
    const packed = OPACK.pack(opackDict(pairs));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.authWaiter) return;
        this.authWaiter = null;
        reject(new Error('Apple TV did not answer'));
      }, timeoutMs);
      timer.unref?.();
      this.authWaiter = { resolve, reject, timer };
      try {
        this.socket.send(type, packed);
      } catch (err) {
        this.authWaiter = null;
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  static _tlv(message) {
    const err = opackAsString(opackGet(message, '_em'));
    if (err) throw new Error(`Apple TV Companion error: ${err}`);
    const pd = opackAsData(opackGet(message, '_pd'));
    if (!pd) throw new Error('Apple TV returned no Companion pairing data');
    const tlv = HAPTLV8.decode(pd);
    const errData = tlv.get(HAPTLV8.error);
    if (errData?.length) throw new Error(HAPTLV8.errorMessage(errData[0]));
    return tlv;
  }
}

// MARK: - Companion Session

export class CompanionSession {
  constructor(host, port) {
    this.socket = new CompanionSocket(host, port);
    this.authWaiter = null;
    this.waiters = new Map();
    this.xid = randomInt(0x10000, 0x70000000);
    this.sid = 0n;
    this.powerOn = null;
    this.supportsVolume = false;
    this.volume = null;
    this.onUpdate = null;
    this.onClose = null;
  }

  get isOpen() {
    return this.socket.isOpen;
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
    this.socket.onFrame = (type, data) => this._handle(type, data);
    this.socket.onClose = () => this._handleClose();
    await this.socket.open(5000);

    // Pair-Verify M1..M4
    const eph = generateX25519();
    const m1 = HAPTLV8.encode([[HAPTLV8.seqNo, Buffer.from([1])], [HAPTLV8.publicKey, eph.rawPublic]]);
    const resp2 = await this._exchangeAuth(CompanionFrameType.pvStart, opackDict([
      ['_pd', opackData(m1)],
      ['_auTy', opackInt(4)],
    ]));
    const tlv2 = CompanionSession._authTLV(resp2);
    const serverPub = tlv2.get(HAPTLV8.publicKey);
    const encrypted = tlv2.get(HAPTLV8.encryptedData);
    if (!serverPub || !encrypted) throw new Error('Apple TV Companion verification failed');
    const { encryptedM3, sharedSecret } = HAPSRP.verify1({
      credentials,
      ephemeral: eph,
      serverPublic: serverPub,
      encrypted,
    });
    const m3 = HAPTLV8.encode([[HAPTLV8.seqNo, Buffer.from([3])], [HAPTLV8.encryptedData, encryptedM3]]);
    const resp4 = await this._exchangeAuth(CompanionFrameType.pvNext, opackDict([['_pd', opackData(m3)]]));
    CompanionSession._authTLV(resp4);

    const keys = HAPSRP.deriveKeys({
      sharedSecret,
      salt: '',
      outputInfo: 'ClientEncrypt-main',
      inputInfo: 'ServerEncrypt-main',
    });
    this.socket.enableEncryption(keys.output, keys.input);

    const clientIdStr = credentials.clientId.toString('utf8') || crypto.randomUUID().toUpperCase();
    const rpId = String(deviceId || '').replace(/:/g, '').toLowerCase();
    await this._request('_systemInfo', opackDict([
      ['_bf', opackInt(0)],
      ['_cf', opackInt(512)],
      ['_clFl', opackInt(128)],
      ['_i', opackString(rpId)],
      ['_idsID', opackString(clientIdStr)],
      ['_pubID', opackString(deviceId)],
      ['_sf', opackInt(256)],
      ['_sv', opackString('170.18')],
      ['model', opackString('iPhone14,3')],
      ['name', opackString('House Control')],
    ]));

    try {
      await this._request('_touchStart', opackDict([
        ['_height', opackDouble(1000.0)],
        ['_tFl', opackInt(0)],
        ['_width', opackDouble(1000.0)],
      ]));
    } catch { /* ignore */ }

    const localSid = BigInt(randomInt(1, 0x7fffffff));
    const sessionResp = await this._request('_sessionStart', opackDict([
      ['_srvT', opackString('com.apple.tvremoteservices')],
      ['_sid', opackUint(localSid)],
    ]));
    const remoteSidNode = opackGet(opackGet(sessionResp, '_c'), '_sid');
    if (remoteSidNode && (remoteSidNode.t === 'uint' || remoteSidNode.t === 'int')) {
      this.sid = (BigInt.asUintN(64, remoteSidNode.v) << 32n) | localSid;
    } else {
      this.sid = localSid;
    }

    try { await this._request('TVRCSessionStart', opackDict([['ProtocolVersionKey', opackString('1.2')]])); } catch { /* ignore */ }
    try { await this._request('_tiStart', opackDict([])); } catch { /* ignore */ }
    try {
      this._sendEvent('_interest', opackDict([
        ['_regEvents', opackArray([opackString('_iMC'), opackString('SystemStatus'), opackString('TVSystemStatus')])],
      ]));
    } catch { /* ignore */ }

    // Fetch initial attention/power state asynchronously (non-blocking)
    this._request('FetchAttentionState', opackDict([]), 2000)
      .then((att) => {
        const state = opackAsInt(opackGet(opackGet(att, '_c'), 'state'));
        const on = state !== null ? powerFromSystemStatus(state) : null;
        if (on !== null && on !== this.powerOn) {
          this.powerOn = on;
          this.onUpdate?.();
        }
      })
      .catch(() => {});
  }

  async fetchApps() {
    const resp = await this._request('FetchLaunchableApplicationsEvent', opackDict([]), 6000);
    const content = opackGet(resp, '_c');
    if (!content || content.t !== 'dict') return [];
    const knownOrder = new Map();
    TVVocabulary.knownApps.forEach(([, ids], idx) => {
      for (const id of ids) knownOrder.set(id, idx);
    });
    const items = [];
    for (const [k, v] of content.v) {
      const id = opackAsString(k);
      if (!id) continue;
      const name = opackAsString(v) || TVVocabulary.appName(id);
      items.push({ id, name });
    }
    items.sort((a, b) => {
      const ia = knownOrder.has(a.id) ? knownOrder.get(a.id) : Number.MAX_SAFE_INTEGER;
      const ib = knownOrder.has(b.id) ? knownOrder.get(b.id) : Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    return items;
  }

  async launchApp(bundleIdOrUrl) {
    const key = String(bundleIdOrUrl).includes('://') ? '_urlS' : '_bundleID';
    await this._request('_launchApp', opackDict([[key, opackString(bundleIdOrUrl)]]), 8000);
  }

  async pressHID(command, hold = false) {
    await this._request('_hidC', opackDict([['_hBtS', opackInt(1)], ['_hidC', opackInt(command)]]));
    if (hold) await new Promise((r) => { const t = setTimeout(r, 1000); t.unref?.(); });
    await this._request('_hidC', opackDict([['_hBtS', opackInt(2)], ['_hidC', opackInt(command)]]));
  }

  async wake() {
    await this._request('_hidC', opackDict([['_hBtS', opackInt(2)], ['_hidC', opackInt(CompanionHID.wake)]]));
  }

  async sleep() {
    await this._request('_hidC', opackDict([['_hBtS', opackInt(2)], ['_hidC', opackInt(CompanionHID.sleep)]]));
  }

  async mediaControl(command, extra = []) {
    return this._request('_mcc', opackDict([['_mcc', opackInt(command)], ...extra]));
  }

  async setVolume(percent) {
    const clamped = Math.max(0, Math.min(100, percent));
    await this.mediaControl(CompanionMediaCommand.setVolume, [['_vol', opackDouble(clamped / 100)]]);
    this.volume = Math.round(clamped);
  }

  async typeText(text) {
    try { await this._request('_tiStop', opackDict([]), 2000); } catch { /* ignore */ }
    const resp = await this._request('_tiStart', opackDict([]), 4000);
    const tiData = opackAsData(opackGet(opackGet(resp, '_c'), '_tiD'));
    const uuid = tiData ? BinaryPlist.readRTISessionUUID(tiData) : null;
    if (!uuid) throw new Error('Open a search or text field on the Apple TV first');
    const payload = BinaryPlist.rtiInputTextPayload(uuid, text);
    this._sendEvent('_tiC', opackDict([
      ['_tiV', opackInt(1)],
      ['_tiD', opackData(payload)],
    ]));
  }

  close() {
    if (this.socket.isOpen && this.sid !== 0n) {
      const msg = OPACK.pack(opackDict([
        ['_i', opackString('_sessionStop')],
        ['_t', opackInt(2)],
        ['_c', opackDict([['_srvT', opackString('com.apple.tvremoteservices')], ['_sid', opackUint(this.sid)]])],
        ['_x', opackInt(++this.xid)],
      ]));
      try { this.socket.send(CompanionFrameType.eOpack, msg); } catch { /* ignore */ }
    }
    this._failAll(new Error('Apple TV Companion connection closed'));
    this.socket.close();
  }

  _sendEvent(identifier, content) {
    const packed = OPACK.pack(opackDict([
      ['_i', opackString(identifier)],
      ['_t', opackInt(1)],
      ['_c', content],
      ['_x', opackInt(++this.xid)],
    ]));
    this.socket.send(CompanionFrameType.eOpack, packed);
  }

  async _request(identifier, content, timeoutMs = 5000) {
    if (!this.socket.isOpen) throw new Error('Apple TV Companion connection closed');
    const id = ++this.xid;
    const packed = OPACK.pack(opackDict([
      ['_i', opackString(identifier)],
      ['_t', opackInt(2)],
      ['_c', content],
      ['_x', opackInt(id)],
    ]));
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.waiters.has(id)) return;
        this.waiters.delete(id);
        reject(new Error(`Apple TV Companion did not answer (${identifier})`));
      }, timeoutMs);
      timer.unref?.();
      this.waiters.set(id, { resolve, reject, timer });
      try {
        this.socket.send(CompanionFrameType.eOpack, packed);
      } catch (err) {
        const w = this.waiters.get(id);
        if (w) { this.waiters.delete(id); clearTimeout(w.timer); w.reject(err); }
      }
    });
    const err = opackAsString(opackGet(response, '_em'));
    if (err) throw new Error(`Apple TV Companion refused ${identifier}: ${err}`);
    return response;
  }

  _exchangeAuth(type, body, timeoutMs = 5000) {
    if (!this.socket.isOpen) return Promise.reject(new Error('Apple TV Companion connection closed'));
    const pairs = [...body.v, [opackString('_x'), opackInt(++this.xid)]];
    const packed = OPACK.pack(opackDict(pairs));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.authWaiter) return;
        this.authWaiter = null;
        reject(new Error('Apple TV Companion did not answer'));
      }, timeoutMs);
      timer.unref?.();
      this.authWaiter = { resolve, reject, timer };
      try {
        this.socket.send(type, packed);
      } catch (err) {
        this.authWaiter = null;
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  _handle(type, data) {
    let msg;
    try { msg = OPACK.unpack(data); } catch { return; }
    if (
      type === CompanionFrameType.psStart ||
      type === CompanionFrameType.psNext ||
      type === CompanionFrameType.pvStart ||
      type === CompanionFrameType.pvNext
    ) {
      const w = this.authWaiter;
      this.authWaiter = null;
      if (w) { clearTimeout(w.timer); w.resolve(msg); }
      return;
    }
    if (type === CompanionFrameType.uOpack || type === CompanionFrameType.eOpack || type === CompanionFrameType.pOpack) {
      const msgType = opackAsInt(opackGet(msg, '_t'));
      if (msgType === 3) {
        const id = opackAsInt(opackGet(msg, '_x'));
        const w = id !== null ? this.waiters.get(id) : null;
        if (w) {
          this.waiters.delete(id);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      } else if (msgType === 1) {
        const event = opackAsString(opackGet(msg, '_i'));
        const content = opackGet(msg, '_c');
        if (event && content) this._handleEvent(event, content);
      }
    }
  }

  _handleEvent(name, content) {
    if (name === 'SystemStatus' || name === 'TVSystemStatus') {
      const state = opackAsInt(opackGet(content, 'state'));
      const on = state !== null ? powerFromSystemStatus(state) : null;
      if (on !== null && on !== this.powerOn) {
        this.powerOn = on;
        this.onUpdate?.();
      }
    } else if (name === '_iMC') {
      const flags = opackAsInt(opackGet(content, '_mcF'));
      if (flags === null) return;
      const hasVolume = (flags & 0x0100) !== 0;
      const changed = hasVolume !== this.supportsVolume;
      this.supportsVolume = hasVolume;
      if (hasVolume) {
        this.mediaControl(CompanionMediaCommand.getVolume)
          .then((resp) => {
            const v = opackAsDouble(opackGet(opackGet(resp, '_c'), '_vol'));
            if (v !== null) {
              this.volume = Math.round(Math.max(0, Math.min(1, v)) * 100);
              this.onUpdate?.();
            }
          })
          .catch(() => {});
      } else {
        this.volume = null;
        if (changed) this.onUpdate?.();
      }
    }
  }

  _handleClose() {
    this._failAll(new Error('Apple TV Companion connection closed'));
    this.onClose?.();
  }

  _failAll(err) {
    if (this.authWaiter) {
      const w = this.authWaiter;
      this.authWaiter = null;
      clearTimeout(w.timer);
      w.reject(err);
    }
    for (const [, w] of this.waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.waiters.clear();
  }

  static _authTLV(message) {
    const err = opackAsString(opackGet(message, '_em'));
    if (err) throw new Error(`Apple TV Companion error: ${err}`);
    const pd = opackAsData(opackGet(message, '_pd'));
    if (!pd) throw new Error('Apple TV returned no Companion verification data');
    const tlv = HAPTLV8.decode(pd);
    const errData = tlv.get(HAPTLV8.error);
    if (errData?.length) {
      if (errData[0] === HAPTLV8.errAuthentication) {
        throw new Error('Apple TV rejected saved Companion credentials: pair this Apple TV again');
      }
      throw new Error(HAPTLV8.errorMessage(errData[0]));
    }
    return tlv;
  }
}
