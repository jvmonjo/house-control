import crypto from 'node:crypto';
import zlib from 'node:zlib';

// Pure computation helpers for Roborock's cloud protocol: account API signatures,
// MQTT credentials, V1 "1.0" AES-128-ECB frames, and status vocabulary mapping.

export const FRAME_SALT = 'TXdfu$jyZ#TZHsg4';
export const VACUUM_FANS = ['quiet', 'balanced', 'turbo', 'max'];
export const VACUUM_MOPS = ['off', 'low', 'medium', 'high'];

export function md5(data) {
  return crypto.createHash('md5').update(data).digest();
}

export function md5Hex(text) {
  return md5(Buffer.from(text, 'utf8')).toString('hex');
}

export function hex(buf) {
  return Buffer.from(buf).toString('hex');
}

export function dataFromHex(str) {
  const clean = String(str || '');
  if (clean.length % 2 !== 0 || /[^0-9a-f]/i.test(clean)) return null;
  return Buffer.from(clean, 'hex');
}

const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function randomAlphanumeric(count) {
  const bytes = crypto.randomBytes(count);
  let out = '';
  for (let i = 0; i < count; i++) {
    out += ALPHANUMERIC[bytes[i] % ALPHANUMERIC.length];
  }
  return out;
}

export function randomBytes(count) {
  return crypto.randomBytes(count);
}

export function base64URL(buf) {
  return Buffer.from(buf).toString('base64url');
}

// MARK: - Account API

export function newDeviceIdentifier() {
  return base64URL(randomBytes(16));
}

export function clientId(email, deviceIdentifier) {
  return md5(Buffer.concat([Buffer.from(email, 'utf8'), Buffer.from(deviceIdentifier, 'utf8')])).toString('base64');
}

export function hawk({ id, session, key, path, params = {}, timestamp, nonce }) {
  const keys = Object.keys(params || {}).sort();
  const paramsHash = keys.length
    ? md5Hex(keys.map((k) => `${k}=${params[k]}`).join('&'))
    : '';
  const prestr = [id, session, nonce, String(timestamp), md5Hex(path), paramsHash, ''].join(':');
  const mac = crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(prestr, 'utf8').digest('base64');
  return `Hawk id="${id}",s="${session}",ts="${timestamp}",nonce="${nonce}",mac="${mac}"`;
}

export function hawkNonce() {
  return base64URL(randomBytes(6));
}

// MARK: - MQTT

export function mqttCredentials({ u, s, k }) {
  const user = md5Hex(`${u}:${k}`);
  const pass = md5Hex(`${s}:${k}`);
  return {
    username: user.slice(2, 10),
    password: pass.slice(-16),
  };
}

export function endpoint(k) {
  return md5(Buffer.from(k, 'utf8')).subarray(8, 14).toString('base64');
}

// MARK: - V1 "1.0" Frames

export function encodeTimestamp(timestamp) {
  const h = (timestamp >>> 0).toString(16).padStart(8, '0');
  return [5, 6, 3, 7, 1, 2, 0, 4].map((i) => h[i]).join('');
}

export function frameKey(localKey, timestamp) {
  return md5(Buffer.from(encodeTimestamp(timestamp) + localKey + FRAME_SALT, 'utf8'));
}

export function crc32(buf) {
  return zlib.crc32(buf) >>> 0;
}

export function aesECB(input, key, encrypt) {
  const cipher = encrypt
    ? crypto.createCipheriv('aes-128-ecb', key, null)
    : crypto.createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(input), cipher.final()]);
}

export function encodeFrame({ seq, random, timestamp, proto, payload }, localKey) {
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const cipher = aesECB(payloadBuf, frameKey(localKey, timestamp), true);
  const header = Buffer.allocUnsafe(19);
  header.write('1.0', 0, 'ascii');
  header.writeUInt32BE(seq >>> 0, 3);
  header.writeUInt32BE(random >>> 0, 7);
  header.writeUInt32BE(timestamp >>> 0, 11);
  header.writeUInt16BE(proto & 0xffff, 15);
  header.writeUInt16BE(cipher.length & 0xffff, 17);
  const body = Buffer.concat([header, cipher]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([body, crcBuf]);
}

export function decodeFrame(data, localKey) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < 23) throw new Error('Roborock frame too short');
  if (buf[0] !== 0x31 || buf[1] !== 0x2e || buf[2] !== 0x30) throw new Error('Invalid Roborock frame version');
  const length = buf.readUInt16BE(17);
  if (buf.length < 19 + length + 4) throw new Error('Roborock frame truncated');
  const body = buf.subarray(0, 19 + length);
  if (crc32(body) !== buf.readUInt32BE(19 + length)) throw new Error('Roborock frame checksum mismatch');
  const timestamp = buf.readUInt32BE(11);
  let payload;
  try {
    payload = aesECB(buf.subarray(19, 19 + length), frameKey(localKey, timestamp), false);
  } catch {
    throw new Error('Roborock frame decrypt failed');
  }
  return {
    seq: buf.readUInt32BE(3),
    random: buf.readUInt32BE(7),
    timestamp,
    proto: buf.readUInt16BE(15),
    payload,
  };
}

export function requestPayload({ id, method, params, timestamp, security }) {
  // Keys sorted to match Swift's JSONSerialization [.sortedKeys]
  const inner = { id, method, params };
  if (security) {
    inner.security = { endpoint: security.endpoint, nonce: security.nonce };
  }
  const innerText = JSON.stringify(inner);
  const outer = { dps: { 101: innerText }, t: timestamp };
  return Buffer.from(JSON.stringify(outer), 'utf8');
}

// MARK: - Status vocabulary

export function panelStatus(state, battery) {
  if (state >= 6301 && state <= 6310) return 'cleaning';
  switch (state) {
    case 4:
    case 5:
    case 7:
    case 11:
    case 16:
    case 17:
    case 18:
    case 29:
      return 'cleaning';
    case 6:
    case 15:
    case 26:
      return 'returning';
    case 8:
      return battery < 100 ? 'charging' : 'docked';
    case 14:
    case 22:
    case 23:
    case 100:
      return 'docked';
    case 10:
      return 'paused';
    case 9:
    case 12:
      return 'error';
    case 101:
      return null;
    default:
      return 'idle';
  }
}

export function isPercentFan(value) {
  return !(value >= 101 && value <= 110);
}

export function mapFan(value) {
  if (value === 101) return 'quiet';
  if (value === 102) return 'balanced';
  if (value === 103) return 'turbo';
  if (value === 104 || value === 108) return 'max';
  if (value === 105 || value === 106 || value === 109 || value === 110) return null;
  if (value <= 40) return 'quiet';
  if (value <= 65) return 'balanced';
  if (value <= 80) return 'turbo';
  return 'max';
}

export function fanValue(name, percent) {
  const codes = percent
    ? { quiet: 38, balanced: 60, turbo: 75, max: 100 }
    : { quiet: 101, balanced: 102, turbo: 103, max: 104 };
  return Object.prototype.hasOwnProperty.call(codes, name) ? codes[name] : null;
}

export function mapMop(value) {
  switch (value) {
    case 200: return 'off';
    case 201: return 'low';
    case 202:
    case 207: return 'medium';
    case 203: return 'high';
    default: return null;
  }
}

export function mopValue(name) {
  const codes = { off: 200, low: 201, medium: 202, high: 203 };
  return Object.prototype.hasOwnProperty.call(codes, name) ? codes[name] : null;
}

const ERROR_TEXT = {
  1: 'Lidar blocked',
  2: 'Bumper stuck',
  3: 'Wheels suspended',
  4: 'Cliff sensor dirty',
  5: 'Main brush jammed',
  6: 'Side brush jammed',
  7: 'Wheels jammed',
  8: 'Robot trapped',
  9: 'No dustbin',
  10: 'Filter blocked',
  11: 'Magnetic strip detected',
  12: 'Low battery',
  13: 'Charging error',
  14: 'Battery error',
  15: 'Wall sensor dirty',
  16: 'Robot tilted',
  17: 'Side brush error',
  18: 'Fan error',
  19: 'Dock has no power',
  20: 'Optical sensor dirty',
  21: 'Bumper error',
  22: 'Cannot find the dock',
  23: 'Could not return to the dock',
  24: 'In a no-go zone',
  25: 'Camera error',
  26: 'Wall sensor error',
  27: 'Mop lift jammed',
  28: 'On carpet',
  29: 'Filter blocked',
  30: 'Invisible wall',
  31: 'Cannot cross carpet',
  32: 'Internal error',
  38: 'Water tank problem',
  39: 'Water tank problem',
  40: 'Water tank problem',
  41: 'Clean water tank empty',
};

export function errorText(code) {
  return ERROR_TEXT[code] || `Error ${code}`;
}

function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asInt(value) {
  const n = asNumber(value);
  return n == null ? null : Math.trunc(n);
}

export function mapRoborockReading(status) {
  const code = asInt(status?.state) ?? 0;
  const battery = asInt(status?.battery) ?? 0;
  const state = { battery };
  const errorCode = asInt(status?.error_code) ?? 0;
  const panel = panelStatus(code, battery);
  if (panel != null) state.status = panel;
  if (panel === 'error') state.error = errorText(errorCode);
  const fanRaw = asInt(status?.fan_power);
  const fan = fanRaw != null ? mapFan(fanRaw) : null;
  if (fan != null) state.fan = fan;
  const mopRaw = asInt(status?.water_box_mode);
  const mop = mopRaw != null ? mapMop(mopRaw) : null;
  if (mop != null) state.mop = mop;
  const area = asNumber(status?.clean_area);
  if (area != null) state.area = Math.round(area / 1e5) / 10;
  const seconds = asNumber(status?.clean_time);
  if (seconds != null) state.time = Math.round(seconds / 60);
  return { state, online: code !== 101 };
}

export function mapRoborockFeatures(status, rooms = []) {
  return {
    fans: [...VACUUM_FANS],
    mops: status?.water_box_mode == null ? [] : [...VACUUM_MOPS],
    locate: true,
    stop: true,
    rooms,
  };
}
