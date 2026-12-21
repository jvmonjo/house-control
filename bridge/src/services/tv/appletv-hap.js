import crypto from 'node:crypto';
import { parseXmlElements } from './common.js';

// Apple TV cryptographic primitives and binary encodings:
// - HAP TLV8 encoding/decoding
// - Ed25519 / X25519 raw key helpers (Node.js crypto PKCS#8 / SPKI DER wrappers)
// - RFC 5054 3072-bit SRP-6a with SHA-512 (native BigInt)
// - ChaCha20-Poly1305 cipher (8-byte HAP & 12-byte Companion nonces)
// - HAP IP encrypted stream framing (1024-byte blocks + 2-byte LE length AAD + 16-byte tag)
// - OPACK binary serialization (Companion Link)
// - Binary plist (bplist00) encoder/decoder + XML plist parser + RTIKeyedArchiver helpers

// MARK: - Raw Ed25519 / X25519 key wrappers

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

export function generateEd25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawPrivate = Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32));
  const rawPublic = Buffer.from(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  return { rawPrivate, rawPublic, privateKey, publicKey };
}

export function ed25519PrivateFromRaw(raw) {
  const key = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(raw)]),
    format: 'der',
    type: 'pkcs8',
  });
  const pub = crypto.createPublicKey(key);
  const rawPublic = Buffer.from(pub.export({ format: 'der', type: 'spki' }).subarray(-32));
  return { privateKey: key, publicKey: pub, rawPrivate: Buffer.from(raw), rawPublic };
}

export function ed25519PublicFromRaw(raw) {
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw)]),
    format: 'der',
    type: 'spki',
  });
}

export function generateX25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const rawPrivate = Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32));
  const rawPublic = Buffer.from(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  return { rawPrivate, rawPublic, privateKey, publicKey };
}

export function x25519PublicFromRaw(raw) {
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(raw)]),
    format: 'der',
    type: 'spki',
  });
}

// MARK: - BigInt byte helpers

function bigIntFromBytes(buf) {
  if (!buf || buf.length === 0) return 0n;
  const hex = Buffer.from(buf).toString('hex');
  return hex ? BigInt(`0x${hex}`) : 0n;
}

function bigIntToBytes(value) {
  if (value <= 0n) return Buffer.from([0]);
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return Buffer.from(hex, 'hex');
}

function bigIntToPaddedBytes(value, length) {
  const raw = bigIntToBytes(value);
  if (raw.length >= length) return raw;
  const out = Buffer.alloc(length);
  raw.copy(out, length - raw.length);
  return out;
}

function modPow(base, exp, mod) {
  if (mod === 1n) return 0n;
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

// MARK: - HAP TLV8

export const HAPTLV8 = {
  method: 0x00,
  identifier: 0x01,
  salt: 0x02,
  publicKey: 0x03,
  proof: 0x04,
  encryptedData: 0x05,
  seqNo: 0x06,
  error: 0x07,
  backOff: 0x08,
  signature: 0x0a,
  name: 0x11,
  flags: 0x13,

  errAuthentication: 0x02,
  errBackOff: 0x03,
  errMaxPeers: 0x04,
  errMaxTries: 0x05,
  errUnavailable: 0x06,
  errBusy: 0x07,

  encode(items) {
    const chunks = [];
    for (const [tag, rawValue] of items) {
      const value = Buffer.isBuffer(rawValue) ? rawValue : Buffer.from(rawValue);
      if (value.length === 0) {
        chunks.push(Buffer.from([tag, 0]));
        continue;
      }
      let offset = 0;
      while (offset < value.length) {
        const len = Math.min(255, value.length - offset);
        chunks.push(Buffer.from([tag, len]));
        chunks.push(value.subarray(offset, offset + len));
        offset += len;
      }
    }
    return Buffer.concat(chunks);
  },

  decode(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const out = new Map();
    let i = 0;
    while (i + 2 <= buf.length) {
      const tag = buf[i];
      const len = buf[i + 1];
      i += 2;
      if (i + len > buf.length) break;
      const slice = Buffer.from(buf.subarray(i, i + len));
      if (out.has(tag)) {
        out.set(tag, Buffer.concat([out.get(tag), slice]));
      } else {
        out.set(tag, slice);
      }
      i += len;
    }
    return out;
  },

  errorMessage(code) {
    switch (code) {
      case 0x02:
        return 'That is not the code on the TV';
      case 0x03:
      case 0x05:
        return 'Too many pairing attempts: wait a moment and try again';
      case 0x06:
        return 'Apple TV refused pairing. On the Apple TV, open Settings › AirPlay and HomeKit › Allow Access and choose Anyone on the Same Network.';
      case 0x07:
        return 'Apple TV is busy pairing with another device';
      default:
        return `Apple TV refused to pair (error ${code})`;
    }
  },
};

// MARK: - HAP Credentials

export function credentialsFromSecrets(secrets, prefix) {
  if (!secrets) return null;
  const ltpk = secrets[`${prefix}Ltpk`];
  const ltsk = secrets[`${prefix}Ltsk`];
  const atvId = secrets[`${prefix}AtvId`];
  const clientId = secrets[`${prefix}ClientId`];
  if (!ltpk || !ltsk || !atvId || !clientId) return null;
  return {
    ltpk: Buffer.from(ltpk, 'base64'),
    ltsk: Buffer.from(ltsk, 'base64'),
    atvId: Buffer.from(atvId, 'base64'),
    clientId: Buffer.from(clientId, 'base64'),
  };
}

export function writeCredentialsToSecrets(creds, secrets, prefix) {
  secrets[`${prefix}Ltpk`] = Buffer.from(creds.ltpk).toString('base64');
  secrets[`${prefix}Ltsk`] = Buffer.from(creds.ltsk).toString('base64');
  secrets[`${prefix}AtvId`] = Buffer.from(creds.atvId).toString('base64');
  secrets[`${prefix}ClientId`] = Buffer.from(creds.clientId).toString('base64');
}

// MARK: - ChaCha20-Poly1305 & HAPSession

function padNonce(nonce) {
  const buf = Buffer.isBuffer(nonce) ? nonce : Buffer.from(nonce);
  if (buf.length >= 12) return buf.subarray(0, 12);
  const out = Buffer.alloc(12);
  buf.copy(out, 12 - buf.length);
  return out;
}

export class HAPChaChaCipher {
  constructor(outputKey, inputKey, nonceLength = 8) {
    this.outKey = Buffer.from(outputKey);
    this.inKey = Buffer.from(inputKey);
    this.nonceLength = nonceLength;
    this.outCounter = 0n;
    this.inCounter = 0n;
  }

  _counterNonce(counter) {
    const out = Buffer.alloc(12);
    if (this.nonceLength === 12) {
      out.writeBigUInt64LE(counter, 0);
    } else {
      out.writeBigUInt64LE(counter, 4);
    }
    return out;
  }

  encrypt(plaintext, { nonce = null, aad = null } = {}) {
    let rawNonce;
    if (nonce !== null) {
      rawNonce = padNonce(nonce);
    } else {
      rawNonce = this._counterNonce(this.outCounter);
      this.outCounter = (this.outCounter + 1n) & 0xffffffffffffffffn;
    }
    const cipher = crypto.createCipheriv('chacha20-poly1305', this.outKey, rawNonce, { authTagLength: 16 });
    if (aad && aad.length) cipher.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
    return Buffer.concat([ct, cipher.getAuthTag()]);
  }

  decrypt(ciphertextWithTag, { nonce = null, aad = null } = {}) {
    const buf = Buffer.isBuffer(ciphertextWithTag) ? ciphertextWithTag : Buffer.from(ciphertextWithTag);
    if (buf.length < 16) throw new Error('Apple TV returned an incomplete encrypted frame');
    let rawNonce;
    if (nonce !== null) {
      rawNonce = padNonce(nonce);
    } else {
      rawNonce = this._counterNonce(this.inCounter);
      this.inCounter = (this.inCounter + 1n) & 0xffffffffffffffffn;
    }
    const ct = buf.subarray(0, buf.length - 16);
    const tag = buf.subarray(buf.length - 16);
    const decipher = crypto.createDecipheriv('chacha20-poly1305', this.inKey, rawNonce, { authTagLength: 16 });
    if (aad && aad.length) decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }
}

export class HAPSession {
  static frameLength = 1024;
  static tagLength = 16;

  constructor() {
    this.cipher = null;
    this.buffer = Buffer.alloc(0);
  }

  get isEnabled() {
    return this.cipher !== null;
  }

  enable(outputKey, inputKey) {
    this.cipher = new HAPChaChaCipher(outputKey, inputKey, 8);
  }

  encrypt(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!this.cipher) return buf;
    const chunks = [];
    let offset = 0;
    while (offset < buf.length) {
      const len = Math.min(HAPSession.frameLength, buf.length - offset);
      const aad = Buffer.allocUnsafe(2);
      aad.writeUInt16LE(len, 0);
      const sealed = this.cipher.encrypt(buf.subarray(offset, offset + len), { aad });
      chunks.push(aad, sealed);
      offset += len;
    }
    return Buffer.concat(chunks);
  }

  decrypt(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!this.cipher) return buf;
    this.buffer = Buffer.concat([this.buffer, buf]);
    const chunks = [];
    while (this.buffer.length >= 2) {
      const len = this.buffer.readUInt16LE(0);
      const total = 2 + len + HAPSession.tagLength;
      if (this.buffer.length < total) break;
      const aad = this.buffer.subarray(0, 2);
      const block = this.buffer.subarray(2, total);
      chunks.push(this.cipher.decrypt(block, { aad }));
      this.buffer = Buffer.from(this.buffer.subarray(total));
    }
    return Buffer.concat(chunks);
  }
}

// MARK: - HAP SRP-6a (RFC 5054 3072-bit + SHA-512)

const SRP_PRIME_HEX =
  'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA6' +
  '3B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245' +
  'E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F2411' +
  '7C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F' +
  '83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08' +
  'CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9' +
  'DE2BCBF6955817183995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D' +
  '04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7' +
  'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D8760273' +
  '3EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E208E24FA074E5AB31' +
  '43DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF';

function sha512(...parts) {
  const h = crypto.createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest();
}

const SRP_PRIME = BigInt(`0x${SRP_PRIME_HEX}`);
const SRP_GENERATOR = 5n;
const SRP_PRIME_BYTES = 384;
const SRP_MULTIPLIER = bigIntFromBytes(
  sha512(bigIntToBytes(SRP_PRIME), bigIntToPaddedBytes(SRP_GENERATOR, SRP_PRIME_BYTES)),
);

export const HAPSRP = {
  primeBytes: SRP_PRIME_BYTES,
  generator: SRP_GENERATOR,
  prime: SRP_PRIME,
  sha512,

  hkdf(salt, info, sharedSecret) {
    return Buffer.from(
      crypto.hkdfSync(
        'sha512',
        Buffer.from(sharedSecret),
        Buffer.from(salt, 'utf8'),
        Buffer.from(info, 'utf8'),
        32,
      ),
    );
  },

  clientPublic(a) {
    return modPow(SRP_GENERATOR, a, SRP_PRIME);
  },

  bigIntFromBytes,
  bigIntToBytes,

  process({ pin, salt, serverPublic, clientPrivate }) {
    const saltBuf = Buffer.from(salt);
    const B = bigIntFromBytes(serverPublic);
    if (B === 0n || B % SRP_PRIME === 0n) {
      throw new Error('Apple TV sent an invalid pairing key');
    }
    const a = typeof clientPrivate === 'bigint' ? clientPrivate : bigIntFromBytes(clientPrivate);
    const A = modPow(SRP_GENERATOR, a, SRP_PRIME);
    const innerHash = sha512(Buffer.from(`Pair-Setup:${pin}`, 'utf8'));
    const x = bigIntFromBytes(sha512(saltBuf, innerHash));
    const v = modPow(SRP_GENERATOR, x, SRP_PRIME);
    const u = bigIntFromBytes(sha512(bigIntToPaddedBytes(A, SRP_PRIME_BYTES), bigIntToPaddedBytes(B, SRP_PRIME_BYTES)));
    const kv = (SRP_MULTIPLIER * v) % SRP_PRIME;
    const base = B >= kv ? B - kv : B + SRP_PRIME - kv;
    const exp = a + u * x;
    const S = modPow(base, exp, SRP_PRIME);
    const K = sha512(bigIntToBytes(S));

    const hn = sha512(bigIntToBytes(SRP_PRIME));
    const hg = sha512(bigIntToBytes(SRP_GENERATOR));
    const xorRaw = Buffer.allocUnsafe(hn.length);
    for (let i = 0; i < hn.length; i += 1) xorRaw[i] = hn[i] ^ hg[i];
    const xorBytes = bigIntToBytes(bigIntFromBytes(xorRaw));
    const hi = bigIntToBytes(bigIntFromBytes(sha512(Buffer.from('Pair-Setup', 'utf8'))));
    const aBytes = bigIntToBytes(A);
    const bBytes = bigIntToBytes(B);
    const M1 = sha512(xorBytes, hi, saltBuf, aBytes, bBytes, K);
    const M2 = sha512(aBytes, M1, K);
    return { A: aBytes, M1, M2, K };
  },

  step3({ pairingId, signingKey, sessionKeyK, name = null }) {
    const iosDeviceX = HAPSRP.hkdf('Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', sessionKeyK);
    const encryptKey = HAPSRP.hkdf('Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', sessionKeyK);
    const pub = signingKey.rawPublic;
    const pid = Buffer.from(pairingId);
    const signature = crypto.sign(null, Buffer.concat([iosDeviceX, pid, pub]), signingKey.privateKey);
    const items = [
      [HAPTLV8.identifier, pid],
      [HAPTLV8.publicKey, pub],
      [HAPTLV8.signature, signature],
    ];
    if (name) {
      items.push([HAPTLV8.name, OPACK.pack(opackDict([['name', opackString(name)]]))]);
    }
    const cipher = new HAPChaChaCipher(encryptKey, encryptKey, 8);
    const encrypted = cipher.encrypt(HAPTLV8.encode(items), { nonce: Buffer.from('PS-Msg05', 'utf8') });
    return { encrypted, encryptKey };
  },

  step4({ encrypted, encryptKey, signingKey, pairingId }) {
    const cipher = new HAPChaChaCipher(encryptKey, encryptKey, 8);
    let plain;
    try {
      plain = cipher.decrypt(encrypted, { nonce: Buffer.from('PS-Msg06', 'utf8') });
    } catch {
      throw new Error('Could not verify Apple TV pairing response');
    }
    const tlv = HAPTLV8.decode(plain);
    const atvId = tlv.get(HAPTLV8.identifier);
    const ltpk = tlv.get(HAPTLV8.publicKey);
    if (!atvId || !ltpk) {
      throw new Error('Apple TV returned incomplete pairing credentials');
    }
    return {
      ltpk: Buffer.from(ltpk),
      ltsk: Buffer.from(signingKey.rawPrivate),
      atvId: Buffer.from(atvId),
      clientId: Buffer.from(pairingId),
    };
  },

  verify1({ credentials, ephemeral, serverPublic, encrypted }) {
    const peerPub = x25519PublicFromRaw(serverPublic);
    const sharedSecret = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: peerPub });
    const sessionKey = HAPSRP.hkdf('Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', sharedSecret);
    const cipher = new HAPChaChaCipher(sessionKey, sessionKey, 8);
    let decrypted;
    try {
      decrypted = cipher.decrypt(encrypted, { nonce: Buffer.from('PV-Msg02', 'utf8') });
    } catch {
      throw new Error('Apple TV rejected saved credentials: pair this Apple TV again');
    }
    const tlv = HAPTLV8.decode(decrypted);
    const identifier = tlv.get(HAPTLV8.identifier);
    const signature = tlv.get(HAPTLV8.signature);
    if (!identifier || !signature || !identifier.equals(credentials.atvId)) {
      throw new Error('Apple TV identity did not match saved credentials');
    }
    const ltpk = ed25519PublicFromRaw(credentials.ltpk);
    const valid = crypto.verify(
      null,
      Buffer.concat([Buffer.from(serverPublic), identifier, ephemeral.rawPublic]),
      ltpk,
      signature,
    );
    if (!valid) {
      throw new Error('Apple TV signature check failed: pair this Apple TV again');
    }
    const ltsk = ed25519PrivateFromRaw(credentials.ltsk);
    const clientSig = crypto.sign(
      null,
      Buffer.concat([ephemeral.rawPublic, credentials.clientId, Buffer.from(serverPublic)]),
      ltsk.privateKey,
    );
    const payload = HAPTLV8.encode([
      [HAPTLV8.identifier, credentials.clientId],
      [HAPTLV8.signature, clientSig],
    ]);
    const encryptedM3 = cipher.encrypt(payload, { nonce: Buffer.from('PV-Msg03', 'utf8') });
    return { encryptedM3, sharedSecret };
  },

  deriveKeys({ sharedSecret, salt, outputInfo, inputInfo }) {
    return {
      output: HAPSRP.hkdf(salt, outputInfo, sharedSecret),
      input: HAPSRP.hkdf(salt, inputInfo, sharedSecret),
    };
  },
};

// MARK: - OPACK binary serialization

export const opackNull = () => ({ t: 'null' });
export const opackBool = (v) => ({ t: 'bool', v: Boolean(v) });
export const opackInt = (v) => ({ t: 'int', v: BigInt(v) });
export const opackUint = (v) => ({ t: 'uint', v: BigInt.asUintN(64, BigInt(v)) });
export const opackDouble = (v) => ({ t: 'double', v: Number(v) });
export const opackString = (v) => ({ t: 'string', v: String(v) });
export const opackData = (v) => ({ t: 'data', v: Buffer.from(v) });
export const opackUuid = (v) => ({ t: 'uuid', v: Buffer.from(v) });
export const opackArray = (items) => ({ t: 'array', v: items });
export const opackDict = (pairs) => ({
  t: 'dict',
  v: pairs.map(([k, val]) => [typeof k === 'string' ? opackString(k) : k, val]),
});

export function opackGet(node, key) {
  if (!node || node.t !== 'dict') return undefined;
  const hit = node.v.find(([k]) => k.t === 'string' && k.v === key);
  return hit ? hit[1] : undefined;
}

export function opackAsString(node) {
  return node?.t === 'string' ? node.v : null;
}

export function opackAsData(node) {
  return node?.t === 'data' ? node.v : null;
}

export function opackAsInt(node) {
  if (!node) return null;
  if (node.t === 'int' || node.t === 'uint') return Number(node.v);
  return null;
}

export function opackAsDouble(node) {
  if (!node) return null;
  if (node.t === 'double') return node.v;
  if (node.t === 'int' || node.t === 'uint') return Number(node.v);
  return null;
}

function opackEqual(a, b) {
  if (!a || !b) return false;
  if (a.t === 'int' && b.t === 'uint') return a.v >= 0n && a.v === b.v;
  if (a.t === 'uint' && b.t === 'int') return b.v >= 0n && a.v === b.v;
  if (a.t !== b.t) return false;
  if (a.t === 'null') return true;
  if (a.t === 'data' || a.t === 'uuid') return a.v.equals(b.v);
  if (a.t === 'array') return a.v.length === b.v.length && a.v.every((x, i) => opackEqual(x, b.v[i]));
  if (a.t === 'dict') {
    return a.v.length === b.v.length && a.v.every(([k, v], i) => opackEqual(k, b.v[i][0]) && opackEqual(v, b.v[i][1]));
  }
  return a.v === b.v;
}

function leBytes(value, count) {
  const out = Buffer.allocUnsafe(count);
  let v = BigInt.asUintN(64, BigInt(value));
  for (let i = 0; i < count; i += 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function readLE(buf, state, count) {
  if (state.i + count > buf.length) throw new Error('Malformed OPACK');
  let out = 0n;
  for (let i = 0; i < count; i += 1) {
    out |= BigInt(buf[state.i + i]) << BigInt(8 * i);
  }
  state.i += count;
  return out;
}

function packUInt(value) {
  const v = BigInt.asUintN(64, BigInt(value));
  if (v < 0x28n) return Buffer.from([Number(v + 8n)]);
  if (v <= 0xffn) return Buffer.concat([Buffer.from([0x30]), leBytes(v, 1)]);
  if (v <= 0xffffn) return Buffer.concat([Buffer.from([0x31]), leBytes(v, 2)]);
  if (v <= 0xffffffffn) return Buffer.concat([Buffer.from([0x32]), leBytes(v, 4)]);
  return Buffer.concat([Buffer.from([0x33]), leBytes(v, 8)]);
}

function packNode(node, objectList) {
  let packed;
  switch (node.t) {
    case 'null':
      packed = Buffer.from([0x04]);
      break;
    case 'bool':
      packed = Buffer.from([node.v ? 0x01 : 0x02]);
      break;
    case 'uuid':
      packed = Buffer.concat([Buffer.from([0x05]), node.v.subarray(0, 16)]);
      break;
    case 'uint':
      packed = packUInt(node.v);
      break;
    case 'int':
      if (node.v >= 0n) packed = packUInt(node.v);
      else packed = Buffer.concat([Buffer.from([0x33]), leBytes(BigInt.asUintN(64, node.v), 8)]);
      break;
    case 'double': {
      const d = Buffer.allocUnsafe(8);
      d.writeDoubleLE(node.v, 0);
      packed = Buffer.concat([Buffer.from([0x36]), d]);
      break;
    }
    case 'string': {
      const enc = Buffer.from(node.v, 'utf8');
      const len = enc.length;
      if (len <= 0x20) packed = Buffer.concat([Buffer.from([0x40 + len]), enc]);
      else if (len <= 0xff) packed = Buffer.concat([Buffer.from([0x61]), leBytes(len, 1), enc]);
      else if (len <= 0xffff) packed = Buffer.concat([Buffer.from([0x62]), leBytes(len, 2), enc]);
      else if (len <= 0xffffff) packed = Buffer.concat([Buffer.from([0x63]), leBytes(len, 3), enc]);
      else packed = Buffer.concat([Buffer.from([0x64]), leBytes(len, 4), enc]);
      break;
    }
    case 'data': {
      const d = node.v;
      const len = d.length;
      if (len <= 0x20) packed = Buffer.concat([Buffer.from([0x70 + len]), d]);
      else if (len <= 0xff) packed = Buffer.concat([Buffer.from([0x91]), leBytes(len, 1), d]);
      else if (len <= 0xffff) packed = Buffer.concat([Buffer.from([0x92]), leBytes(len, 2), d]);
      else if (len <= 0xffffffff) packed = Buffer.concat([Buffer.from([0x93]), leBytes(len, 4), d]);
      else packed = Buffer.concat([Buffer.from([0x94]), leBytes(len, 8), d]);
      break;
    }
    case 'array': {
      const parts = [Buffer.from([0xd0 + Math.min(node.v.length, 0x0f)])];
      for (const item of node.v) parts.push(packNode(item, objectList));
      if (node.v.length >= 0x0f) parts.push(Buffer.from([0x03]));
      packed = Buffer.concat(parts);
      break;
    }
    case 'dict': {
      const parts = [Buffer.from([0xe0 + Math.min(node.v.length, 0x0f)])];
      for (const [k, v] of node.v) {
        parts.push(packNode(k, objectList));
        parts.push(packNode(v, objectList));
      }
      if (node.v.length >= 0x0f) parts.push(Buffer.from([0x03]));
      packed = Buffer.concat(parts);
      break;
    }
    default:
      throw new Error(`Unsupported OPACK type: ${node?.t}`);
  }

  const idx = objectList.findIndex((x) => x.equals(packed));
  if (idx !== -1) {
    if (idx < 0x21) return Buffer.from([0xa0 + idx]);
    if (idx <= 0xff) return Buffer.concat([Buffer.from([0xc1]), leBytes(idx, 1)]);
    if (idx <= 0xffff) return Buffer.concat([Buffer.from([0xc2]), leBytes(idx, 2)]);
    if (idx <= 0xffffffff) return Buffer.concat([Buffer.from([0xc3]), leBytes(idx, 4)]);
    return Buffer.concat([Buffer.from([0xc4]), leBytes(idx, 8)]);
  }
  if (packed.length > 1) {
    objectList.push(packed);
  }
  return packed;
}

function unpackNode(buf, state, objectList, depth) {
  if (depth >= 64) throw new Error('OPACK too deep');
  if (state.i >= buf.length) throw new Error('Malformed OPACK');
  const tag = buf[state.i++];
  let value;
  let addToList = true;

  if (tag === 0x01) {
    value = opackBool(true); addToList = false;
  } else if (tag === 0x02) {
    value = opackBool(false); addToList = false;
  } else if (tag === 0x04) {
    value = opackNull(); addToList = false;
  } else if (tag === 0x05) {
    if (state.i + 16 > buf.length) throw new Error('Malformed OPACK uuid');
    value = opackUuid(buf.subarray(state.i, state.i + 16));
    state.i += 16;
  } else if (tag === 0x06) {
    value = opackUint(readLE(buf, state, 8));
  } else if (tag >= 0x08 && tag <= 0x2f) {
    value = opackUint(tag - 8); addToList = false;
  } else if (tag >= 0x30 && tag <= 0x33) {
    const n = 1 << (tag & 0x0f);
    value = opackUint(readLE(buf, state, n));
  } else if (tag === 0x35) {
    const raw = readLE(buf, state, 4);
    const tmp = Buffer.allocUnsafe(4);
    tmp.writeUInt32LE(Number(raw), 0);
    value = opackDouble(tmp.readFloatLE(0));
  } else if (tag === 0x36) {
    const raw = readLE(buf, state, 8);
    const tmp = Buffer.allocUnsafe(8);
    tmp.writeBigUInt64LE(raw, 0);
    value = opackDouble(tmp.readDoubleLE(0));
  } else if (tag >= 0x40 && tag <= 0x60) {
    const len = tag - 0x40;
    if (state.i + len > buf.length) throw new Error('Malformed OPACK string');
    value = opackString(buf.subarray(state.i, state.i + len).toString('utf8'));
    state.i += len;
  } else if (tag >= 0x61 && tag <= 0x64) {
    const len = Number(readLE(buf, state, tag & 0x0f));
    if (state.i + len > buf.length) throw new Error('Malformed OPACK string');
    value = opackString(buf.subarray(state.i, state.i + len).toString('utf8'));
    state.i += len;
  } else if (tag >= 0x70 && tag <= 0x90) {
    const len = tag - 0x70;
    if (state.i + len > buf.length) throw new Error('Malformed OPACK data');
    value = opackData(buf.subarray(state.i, state.i + len));
    state.i += len;
  } else if (tag >= 0x91 && tag <= 0x94) {
    const len = Number(readLE(buf, state, 1 << ((tag & 0x0f) - 1)));
    if (state.i + len > buf.length) throw new Error('Malformed OPACK data');
    value = opackData(buf.subarray(state.i, state.i + len));
    state.i += len;
  } else if (tag >= 0xd0 && tag <= 0xdf) {
    const count = tag & 0x0f;
    const out = [];
    if (count === 0x0f) {
      while (true) {
        if (state.i >= buf.length) throw new Error('Malformed OPACK array');
        if (buf[state.i] === 0x03) { state.i += 1; break; }
        out.push(unpackNode(buf, state, objectList, depth + 1));
      }
    } else {
      for (let i = 0; i < count; i += 1) out.push(unpackNode(buf, state, objectList, depth + 1));
    }
    value = opackArray(out);
    addToList = false;
  } else if (tag >= 0xe0 && tag <= 0xef) {
    const count = tag & 0x0f;
    const out = [];
    if (count === 0x0f) {
      while (true) {
        if (state.i >= buf.length) throw new Error('Malformed OPACK dict');
        if (buf[state.i] === 0x03) { state.i += 1; break; }
        const k = unpackNode(buf, state, objectList, depth + 1);
        const v = unpackNode(buf, state, objectList, depth + 1);
        out.push([k, v]);
      }
    } else {
      for (let i = 0; i < count; i += 1) {
        const k = unpackNode(buf, state, objectList, depth + 1);
        const v = unpackNode(buf, state, objectList, depth + 1);
        out.push([k, v]);
      }
    }
    value = opackDict(out);
    addToList = false;
  } else if (tag >= 0xa0 && tag <= 0xc0) {
    const idx = tag - 0xa0;
    if (idx >= objectList.length) throw new Error('Malformed OPACK ref');
    return objectList[idx];
  } else if (tag >= 0xc1 && tag <= 0xc4) {
    const idx = Number(readLE(buf, state, tag - 0xc0));
    if (idx >= objectList.length) throw new Error('Malformed OPACK ref');
    return objectList[idx];
  } else {
    throw new Error(`Unsupported OPACK tag: 0x${tag.toString(16)}`);
  }

  if (addToList && !objectList.some((x) => opackEqual(x, value))) {
    objectList.push(value);
  }
  return value;
}

export const OPACK = {
  pack(node) {
    return packNode(node, []);
  },
  unpack(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    return unpackNode(buf, { i: 0 }, [], 0);
  },
};

// MARK: - Binary plist (bplist00) & XML plist & RTIKeyedArchiver

const bBool = (v) => ({ t: 'bool', v: Boolean(v) });
const bInt = (v) => ({ t: 'int', v });
const bStr = (v) => ({ t: 'string', v });
const bData = (v) => ({ t: 'data', v: Buffer.from(v) });
const bUid = (v) => ({ t: 'uid', v });
const bArr = (v) => ({ t: 'array', v });
const bDict = (v) => ({ t: 'dict', v });

function toBplistNode(value) {
  if (typeof value === 'boolean') return bBool(value);
  if (typeof value === 'bigint') return bInt(value);
  if (typeof value === 'number') return bInt(Math.trunc(value));
  if (typeof value === 'string') return bStr(value);
  if (Buffer.isBuffer(value)) return bData(value);
  if (Array.isArray(value)) return bArr(value.map(toBplistNode));
  if (value && typeof value === 'object') {
    if (value.t && (value.t === 'bool' || value.t === 'int' || value.t === 'string' || value.t === 'data' || value.t === 'uid' || value.t === 'array' || value.t === 'dict')) {
      return value;
    }
    return bDict(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, toBplistNode(v)]));
  }
  throw new Error(`Unsupported bplist JS value: ${typeof value}`);
}

export function encodeBplistValue(value) {
  return encodeBplist(toBplistNode(value));
}

export function encodeBplist(root) {
  const objects = [];

  const encodeInt = (val) => {
    const v = BigInt(val);
    if (v >= 0n && v <= 0xffn) return Buffer.from([0x10, Number(v)]);
    if (v >= 0n && v <= 0xffffn) return Buffer.from([0x11, Number((v >> 8n) & 0xffn), Number(v & 0xffn)]);
    if (v >= 0n && v <= 0xffffffffn) {
      const b = Buffer.allocUnsafe(5);
      b[0] = 0x12;
      b.writeUInt32BE(Number(v), 1);
      return b;
    }
    const b = Buffer.allocUnsafe(9);
    b[0] = 0x13;
    b.writeBigUInt64BE(BigInt.asUintN(64, v), 1);
    return b;
  };

  const countAndSize = (marker, count) => {
    if (count < 0x0f) return Buffer.from([marker | count]);
    return Buffer.concat([Buffer.from([marker | 0x0f]), encodeInt(count)]);
  };

  const appendNode = (node) => {
    const idx = objects.length;
    objects.push(null);
    let encoded;
    if (node.t === 'bool') {
      encoded = Buffer.from([node.v ? 0x09 : 0x08]);
    } else if (node.t === 'int') {
      encoded = encodeInt(node.v);
    } else if (node.t === 'string') {
      const s = String(node.v);
      const isAscii = /^[\x00-\x7f]*$/.test(s);
      if (isAscii) {
        const ascii = Buffer.from(s, 'ascii');
        encoded = Buffer.concat([countAndSize(0x50, ascii.length), ascii]);
      } else {
        const raw = Buffer.allocUnsafe(s.length * 2);
        for (let i = 0; i < s.length; i += 1) raw.writeUInt16BE(s.charCodeAt(i), i * 2);
        encoded = Buffer.concat([countAndSize(0x60, s.length), raw]);
      }
    } else if (node.t === 'data') {
      encoded = Buffer.concat([countAndSize(0x40, node.v.length), node.v]);
    } else if (node.t === 'uid') {
      encoded = Buffer.from([0x80, node.v & 0xff]);
    } else if (node.t === 'array') {
      const refs = Buffer.from(node.v.map((item) => appendNode(item)));
      encoded = Buffer.concat([countAndSize(0xa0, node.v.length), refs]);
    } else if (node.t === 'dict') {
      const keyRefs = Buffer.from(node.v.map(([k]) => appendNode(bStr(k))));
      const valRefs = Buffer.from(node.v.map(([, v]) => appendNode(v)));
      encoded = Buffer.concat([countAndSize(0xd0, node.v.length), keyRefs, valRefs]);
    } else {
      throw new Error(`Unsupported bplist node: ${node.t}`);
    }
    objects[idx] = encoded;
    return idx;
  };

  appendNode(root);
  const parts = [Buffer.from('bplist00', 'ascii')];
  let cursor = 8;
  const offsets = [];
  for (const obj of objects) {
    offsets.push(cursor);
    parts.push(obj);
    cursor += obj.length;
  }
  const offsetTableStart = cursor;
  const lastOff = offsets[offsets.length - 1] || 0;
  const offsetSize = lastOff <= 0xff ? 1 : lastOff <= 0xffff ? 2 : 4;
  const table = Buffer.allocUnsafe(offsets.length * offsetSize);
  for (let i = 0; i < offsets.length; i += 1) {
    const off = offsets[i];
    for (let s = offsetSize - 1; s >= 0; s -= 1) {
      table[i * offsetSize + (offsetSize - 1 - s)] = (off >> (s * 8)) & 0xff;
    }
  }
  const trailer = Buffer.alloc(32);
  trailer[6] = offsetSize;
  trailer[7] = 1; // objectRefSize
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(offsetTableStart), 24);
  parts.push(table, trailer);
  return Buffer.concat(parts);
}

export function decodeBplist(archive) {
  const buf = Buffer.isBuffer(archive) ? archive : Buffer.from(archive);
  if (buf.length < 40 || buf.subarray(0, 8).toString('ascii') !== 'bplist00') return null;
  const trailer = buf.subarray(buf.length - 32);
  const offsetIntSize = trailer[6];
  const objectRefSize = trailer[7];
  if (offsetIntSize < 1 || offsetIntSize > 8 || objectRefSize < 1 || objectRefSize > 8) return null;

  const readBE = (start, len) => {
    let v = 0n;
    for (let i = 0; i < len; i += 1) v = (v << 8n) | BigInt(buf[start + i]);
    return Number(v);
  };

  const numObjects = readBE(buf.length - 32 + 8, 8);
  const topObject = readBE(buf.length - 32 + 16, 8);
  const offsetTableOffset = readBE(buf.length - 32 + 24, 8);
  if (
    numObjects <= 0 ||
    topObject >= numObjects ||
    offsetTableOffset < 8 ||
    offsetTableOffset + numObjects * offsetIntSize > buf.length - 32
  ) return null;

  const offsets = [];
  for (let i = 0; i < numObjects; i += 1) {
    offsets.push(readBE(offsetTableOffset + i * offsetIntSize, offsetIntSize));
  }

  const readLength = (state, lo) => {
    if (lo !== 0x0f) return lo;
    if (state.pos >= offsetTableOffset || (buf[state.pos] & 0xf0) !== 0x10) return null;
    const n = 1 << (buf[state.pos] & 0x0f);
    state.pos += 1;
    if (state.pos + n > offsetTableOffset) return null;
    const val = readBE(state.pos, n);
    state.pos += n;
    return val;
  };

  const parseObject = (idx, depth = 0) => {
    if (depth >= 32 || idx < 0 || idx >= offsets.length) return undefined;
    const state = { pos: offsets[idx] };
    if (state.pos >= offsetTableOffset) return undefined;
    const marker = buf[state.pos++];
    const hi = marker & 0xf0;
    const lo = marker & 0x0f;

    if (marker === 0x00) return null;
    if (marker === 0x08) return false;
    if (marker === 0x09) return true;
    if (hi === 0x10) {
      const n = 1 << lo;
      if (state.pos + n > offsetTableOffset) return undefined;
      return readBE(state.pos, n);
    }
    if (hi === 0x20) {
      const n = 1 << lo;
      if (state.pos + n > offsetTableOffset) return undefined;
      if (n === 4) return buf.readFloatBE(state.pos);
      if (n === 8) return buf.readDoubleBE(state.pos);
      return undefined;
    }
    if (hi === 0x40) {
      const len = readLength(state, lo);
      if (len === null || state.pos + len > offsetTableOffset) return undefined;
      return Buffer.from(buf.subarray(state.pos, state.pos + len));
    }
    if (hi === 0x50) {
      const len = readLength(state, lo);
      if (len === null || state.pos + len > offsetTableOffset) return undefined;
      return buf.subarray(state.pos, state.pos + len).toString('ascii');
    }
    if (hi === 0x60) {
      const count = readLength(state, lo);
      if (count === null || state.pos + count * 2 > offsetTableOffset) return undefined;
      const slice = buf.subarray(state.pos, state.pos + count * 2);
      const swapped = Buffer.allocUnsafe(slice.length);
      for (let i = 0; i < slice.length; i += 2) {
        swapped[i] = slice[i + 1];
        swapped[i + 1] = slice[i];
      }
      return swapped.toString('utf16le');
    }
    if (hi === 0x80) {
      const n = lo + 1;
      if (state.pos + n > offsetTableOffset) return undefined;
      return { __uid: readBE(state.pos, n) };
    }
    if (hi === 0xa0) {
      const count = readLength(state, lo);
      if (count === null || state.pos + count * objectRefSize > offsetTableOffset) return undefined;
      const arr = [];
      for (let i = 0; i < count; i += 1) {
        const ref = readBE(state.pos + i * objectRefSize, objectRefSize);
        arr.push(parseObject(ref, depth + 1));
      }
      return arr;
    }
    if (hi === 0xd0) {
      const count = readLength(state, lo);
      if (count === null || state.pos + count * 2 * objectRefSize > offsetTableOffset) return undefined;
      const out = {};
      for (let i = 0; i < count; i += 1) {
        const kRef = readBE(state.pos + i * objectRefSize, objectRefSize);
        const vRef = readBE(state.pos + count * objectRefSize + i * objectRefSize, objectRefSize);
        const key = parseObject(kRef, depth + 1);
        const val = parseObject(vRef, depth + 1);
        if (typeof key === 'string' && val !== undefined) out[key] = val;
      }
      return out;
    }
    return undefined;
  };

  return parseObject(topObject, 0);
}

export function parseXmlPlist(data) {
  const elements = parseXmlElements(data);
  if (!elements || !elements.length) return null;
  let pos = elements[0].name === 'plist' ? 1 : 0;
  const parseAt = (depth) => {
    if (pos >= elements.length) return undefined;
    const el = elements[pos];
    if (el.depth < depth) return undefined;
    pos += 1;
    if (el.name === 'dict') {
      const out = {};
      while (pos < elements.length && elements[pos].depth > el.depth) {
        const keyEl = elements[pos++];
        if (keyEl.name !== 'key') break;
        const val = parseAt(el.depth + 1);
        if (val !== undefined) out[keyEl.text] = val;
      }
      return out;
    }
    if (el.name === 'array') {
      const arr = [];
      while (pos < elements.length && elements[pos].depth > el.depth) {
        const val = parseAt(el.depth + 1);
        if (val !== undefined) arr.push(val);
      }
      return arr;
    }
    if (el.name === 'string' || el.name === 'date') return el.text;
    if (el.name === 'integer') return Number.parseInt(el.text, 10);
    if (el.name === 'real') return Number.parseFloat(el.text);
    if (el.name === 'true') return true;
    if (el.name === 'false') return false;
    if (el.name === 'data') return Buffer.from(el.text.replace(/\s+/g, ''), 'base64');
    return undefined;
  };
  return parseAt(0) ?? null;
}

export const BinaryPlist = {
  encode: encodeBplist,
  decode(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length >= 8 && buf.subarray(0, 8).toString('ascii') === 'bplist00') {
      return decodeBplist(buf);
    }
    return parseXmlPlist(buf);
  },

  rtiInputTextPayload(sessionUUID, text) {
    return encodeBplist(bDict([
      ['$version', bInt(100000)],
      ['$archiver', bStr('RTIKeyedArchiver')],
      ['$top', bDict([['textOperations', bUid(1)]])],
      ['$objects', bArr([
        bStr('$null'),
        bDict([
          ['keyboardOutput', bUid(2)],
          ['$class', bUid(7)],
          ['targetSessionUUID', bUid(5)],
        ]),
        bDict([
          ['insertionText', bUid(3)],
          ['$class', bUid(4)],
        ]),
        bStr(text),
        bDict([
          ['$classname', bStr('TIKeyboardOutput')],
          ['$classes', bArr([bStr('TIKeyboardOutput'), bStr('NSObject')])],
        ]),
        bDict([
          ['NS.uuidbytes', bData(sessionUUID)],
          ['$class', bUid(6)],
        ]),
        bDict([
          ['$classname', bStr('NSUUID')],
          ['$classes', bArr([bStr('NSUUID'), bStr('NSObject')])],
        ]),
        bDict([
          ['$classname', bStr('RTITextOperations')],
          ['$classes', bArr([bStr('RTITextOperations'), bStr('NSObject')])],
        ]),
      ])],
    ]));
  },

  rtiClearTextPayload(sessionUUID) {
    return encodeBplist(bDict([
      ['$version', bInt(100000)],
      ['$archiver', bStr('RTIKeyedArchiver')],
      ['$top', bDict([['textOperations', bUid(1)]])],
      ['$objects', bArr([
        bStr('$null'),
        bDict([
          ['$class', bUid(7)],
          ['targetSessionUUID', bUid(5)],
          ['keyboardOutput', bUid(2)],
          ['textToAssert', bUid(4)],
        ]),
        bDict([['$class', bUid(3)]]),
        bDict([
          ['$classname', bStr('TIKeyboardOutput')],
          ['$classes', bArr([bStr('TIKeyboardOutput'), bStr('NSObject')])],
        ]),
        bStr(''),
        bDict([
          ['NS.uuidbytes', bData(sessionUUID)],
          ['$class', bUid(6)],
        ]),
        bDict([
          ['$classname', bStr('NSUUID')],
          ['$classes', bArr([bStr('NSUUID'), bStr('NSObject')])],
        ]),
        bDict([
          ['$classname', bStr('RTITextOperations')],
          ['$classes', bArr([bStr('RTITextOperations'), bStr('NSObject')])],
        ]),
      ])],
    ]));
  },

  readRTISessionUUID(archive) {
    const root = decodeBplist(archive);
    if (!root || typeof root !== 'object') return null;
    const top = root.$top;
    const objects = root.$objects;
    if (!top || !Array.isArray(objects)) return null;
    const resolve = (val) => {
      if (val && typeof val === 'object' && typeof val.__uid === 'number') {
        return objects[val.__uid];
      }
      return val;
    };
    const sessionObj = resolve(top.sessionUUID);
    if (Buffer.isBuffer(sessionObj)) return sessionObj;
    if (sessionObj && typeof sessionObj === 'object') {
      const raw = resolve(sessionObj['NS.uuidbytes']);
      if (Buffer.isBuffer(raw)) return raw;
    }
    return null;
  },
};
