import crypto from 'node:crypto';
import { clamp, hexToRgb, rgbToHex } from '../color.js';
import { createEgressClient } from '../egress/client.js';

export const AQARA_REGIONS = {
  eu: { label: 'Europe (EU)', host: 'open-ger.aqara.com' },
  us: { label: 'United States (US)', host: 'open-usa.aqara.com' },
  cn: { label: 'China (CN)', host: 'open-cn.aqara.com' },
  sg: { label: 'Singapore (SG)', host: 'open-sg.aqara.com' },
  kr: { label: 'Korea (KR)', host: 'open-kr.aqara.com' },
  ru: { label: 'Russia (RU)', host: 'open-ru.aqara.com' },
};

const TOKEN_ERROR_CODES = new Set([108, 109, 401, 10002, 20004]);

const AC_MODES_BY_NUM = {
  0: 'heat',
  1: 'cool',
  2: 'auto',
  3: 'dry',
  4: 'fan',
};
const AC_MODE_TO_NUM = {
  heat: '0',
  cool: '1',
  auto: '2',
  dry: '3',
  fan: '4',
};

const AC_FANS_BY_NUM = {
  0: 'low',
  1: 'medium',
  2: 'high',
  3: 'auto',
};
const AC_FAN_TO_NUM = {
  low: '0',
  medium: '1',
  high: '2',
  auto: '3',
};

const NIGHT_BY_NUM = {
  0: 'off',
  1: 'on',
  2: 'auto',
};
const NIGHT_TO_NUM = {
  off: '0',
  on: '1',
  auto: '2',
};

const PTZ_TO_NUM = {
  left: '0',
  right: '1',
  up: '2',
  down: '3',
};

function toNum(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function isOn(v) {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'on';
  }
  return false;
}

function splitDeviceId(id) {
  const s = String(id || '');
  const idx = s.indexOf('#');
  if (idx === -1) return { baseDid: s, ch: '1' };
  const ch = s.slice(idx + 1).trim();
  return { baseDid: s.slice(0, idx), ch: /^\d+$/.test(ch) ? ch : '1' };
}

function parseColorInt(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw) & 0xffffff;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (s.startsWith('#')) {
      const rgb = hexToRgb(s);
      if (!rgb) return null;
      return ((Math.round(rgb.r * 255) & 0xff) << 16)
        | ((Math.round(rgb.g * 255) & 0xff) << 8)
        | (Math.round(rgb.b * 255) & 0xff);
    }
    const n = Number(s);
    if (Number.isFinite(n)) return Math.round(n) & 0xffffff;
  }
  return null;
}

function normalizeRegion(region) {
  const key = String(region || 'eu').trim().toLowerCase();
  return AQARA_REGIONS[key] ? key : 'eu';
}

export function aqaraBaseUrl(region = 'eu') {
  const key = normalizeRegion(region);
  return `https://${AQARA_REGIONS[key].host}`;
}

export function signAqaraHeaders({
  appId,
  keyId,
  appKey,
  accessToken = '',
  nonce = crypto.randomBytes(8).toString('hex'),
  time = Date.now(),
}) {
  const parts = [];
  if (accessToken) parts.push(`Accesstoken=${accessToken}`);
  parts.push(`Appid=${appId}`);
  parts.push(`Keyid=${keyId}`);
  parts.push(`Nonce=${nonce}`);
  parts.push(`Time=${time}`);
  const preSign = `${parts.join('&')}${appKey}`.toLowerCase();
  const sign = crypto.createHash('md5').update(preSign, 'utf8').digest('hex');

  const headers = {
    'Content-Type': 'application/json',
    Appid: String(appId),
    Keyid: String(keyId),
    Nonce: String(nonce),
    Time: String(time),
    Sign: sign,
    Lang: 'en',
  };
  if (accessToken) {
    headers.Accesstoken = String(accessToken);
  }
  return headers;
}

export function aqaraAuthorizeUrl({ region = 'eu', appId, redirectUri, state = 'housecontrol' }) {
  const base = aqaraBaseUrl(region);
  return `${base}/v3.0/open/authorize?client_id=${encodeURIComponent(String(appId || '').trim())}&response_type=code&redirect_uri=${encodeURIComponent(String(redirectUri || '').trim())}&state=${encodeURIComponent(String(state || 'housecontrol'))}`;
}

function modelKind(model) {
  const m = String(model || '').toLowerCase();
  if (/^(lumi|aqara)\.(camera|doorbell)\./.test(m)) return 'camera';
  if (/^(lumi|aqara)\.light\./.test(m)) return 'light';
  if (/^(lumi|aqara)\.(switch|ctrl_neutral|ctrl_ln|relay|plug)/.test(m)) return 'switch';
  if (/^(lumi|aqara)\.(airrtc|acpartner|thermostat|aircondition)\./.test(m)) return 'ac';
  if (/^(lumi|aqara)\.(sensor_magnet|magnet)\./.test(m)) return 'contact';
  // Matter-native models report differently (e.g. aqara.doorwindow.*).
  if (/(magnet|doorwindow|door_window|contact)/.test(m)) return 'contact';
  // Matter-native devices report aqara.matter.<vid>_<pid>: 4447_8194 is the
  // Door and Window Sensor P2 (4447_10247 is the U200 lock, not a contact).
  if (m === 'aqara.matter.4447_8194') return 'contact';
  if (/^(lumi|aqara)\.(weather|sensor_ht|airmonitor|sensor_temp|climate)\./.test(m)) return 'sensor';
  return null;
}

function lightCapabilitiesForModel(model) {
  const m = String(model || '').toLowerCase();
  if (/(rgb|strip|acn032|acn014|lcn001|agl001|acn015|acn031)/.test(m)) {
    return ['brightness', 'temp', 'color'];
  }
  if (/(cw|aqcn02|acn003|agl002|acn004)/.test(m)) {
    return ['brightness', 'temp'];
  }
  return ['brightness'];
}

function cameraSupportsPtz(model, resources = {}) {
  if (Object.prototype.hasOwnProperty.call(resources, '14.12.85')
    || Object.prototype.hasOwnProperty.call(resources, '14.11.85')) {
    return true;
  }
  const m = String(model || '').toLowerCase();
  return /(g3|e1|gwpgl01|gwagl02)/.test(m);
}

export function mapAqaraDevice(dev, roomName = '') {
  if (!dev?.did) return null;
  const model = String(dev.model || '');
  const classified = modelKind(model);
  if (!classified) return null;

  const name = dev.deviceName || dev.name || dev.did;
  const online = Number(dev.state) === 1;
  let device;

  if (classified === 'camera') {
    device = {
      id: dev.did,
      name,
      kind: 'camera',
      service: 'aqara',
      online,
      model,
      detail: `Aqara camera · ${model}`,
    };
  } else if (classified === 'light') {
    device = {
      id: dev.did,
      name,
      kind: 'light',
      service: 'aqara',
      online,
      model,
      capabilities: lightCapabilitiesForModel(model),
      detail: `light · ${model}`,
    };
  } else if (classified === 'switch') {
    device = {
      id: dev.did,
      name,
      kind: 'light',
      service: 'aqara',
      online,
      model,
      capabilities: [],
      detail: `switch · ${model}`,
    };
  } else if (classified === 'ac') {
    device = {
      id: dev.did,
      name,
      kind: 'ac',
      service: 'aqara',
      online,
      model,
      min: 16,
      max: 30,
      detail: `climate · ${model}`,
    };
  } else if (classified === 'contact') {
    device = {
      id: dev.did,
      name,
      kind: 'contact',
      service: 'aqara',
      online,
      model,
      detail: `contact sensor · ${model}`,
    };
  } else if (classified === 'sensor') {
    device = {
      id: dev.did,
      name,
      kind: 'sensor',
      service: 'aqara',
      online,
      model,
      detail: `temperature sensor · ${model}`,
    };
  } else {
    return null;
  }

  if (roomName) device.room = roomName;
  return device;
}

const resourceLogged = new Set();

export function mapAqaraReading(dev, resources = {}) {
  const model = String(dev?.model || '');
  const classified = dev?.kind === 'camera'
    ? 'camera'
    : dev?.kind === 'ac'
      ? 'ac'
      : dev?.kind === 'contact'
        ? 'contact'
        : dev?.kind === 'sensor'
          ? 'sensor'
        : dev?.kind === 'light'
          ? 'light'
          : modelKind(model);

  const online = dev ? Number(dev.state) === 1 : true;
  const reading = { online };
  const res = resources && typeof resources === 'object' ? resources : {};
  const has = (key) => Object.prototype.hasOwnProperty.call(res, key);

  if (classified === 'camera') {
    const sleepRes = has('14.1.85') ? '14.1.85' : null;
    const powerRes = has('4.1.85') ? '4.1.85' : null;
    const ledRes = has('4.9.85') ? '4.9.85' : has('14.6.85') ? '14.6.85' : null;
    const flipRes = has('4.10.85') ? '4.10.85' : has('14.9.85') ? '14.9.85' : null;
    const hasNight = has('14.10.85');
    const hasMotion = has('4.12.85');
    const ptz = cameraSupportsPtz(model, res);

    const camera = { online };
    if (sleepRes) {
      // Sleep mode: '1' means sleeping (privacy on, camera off).
      camera.on = !isOn(res[sleepRes]);
    } else if (powerRes) {
      camera.on = isOn(res[powerRes]);
    } else {
      camera.on = true;
    }
    if (ledRes) camera.led = isOn(res[ledRes]);
    if (flipRes) camera.flip = isOn(res[flipRes]);
    if (hasNight) {
      const n = toNum(res['14.10.85']);
      if (n != null && NIGHT_BY_NUM[n]) camera.night = NIGHT_BY_NUM[n];
    }
    if (hasMotion) camera.motion = isOn(res['4.12.85']);

    reading.camera = camera;
    reading.cameraFeatures = {
      privacy: Boolean(sleepRes || powerRes),
      led: Boolean(ledRes),
      flip: Boolean(flipRes),
      night: hasNight,
      motion: hasMotion,
      record: false,
      ptz,
      snapshot: false,
      stream: false,
    };
    return reading;
  }

  if (classified === 'light' || classified === 'switch') {
    const { ch } = splitDeviceId(dev?.id || dev?.did);
    const powerKey = has(`4.${ch}.85`) ? `4.${ch}.85` : '4.1.85';
    const light = { on: has(powerKey) ? isOn(res[powerKey]) : false };
    if (has('14.1.85')) {
      const bri = toNum(res['14.1.85']);
      if (bri != null) light.brightness = clamp(bri / 100, 0.05, 1);
    }
    if (has('14.2.85')) {
      const temp = toNum(res['14.2.85']);
      if (temp != null && temp > 0) {
        light.temp = temp <= 600
          ? clamp(Math.round(1_000_000 / temp), 2200, 6500)
          : clamp(Math.round(temp), 2200, 6500);
      }
    }
    if (has('14.7.85')) {
      const colorInt = parseColorInt(res['14.7.85']);
      if (colorInt != null) {
        light.color = rgbToHex(
          ((colorInt >> 16) & 0xff) / 255,
          ((colorInt >> 8) & 0xff) / 255,
          (colorInt & 0xff) / 255,
        );
      }
    }
    reading.light = light;
    return reading;
  }

  if (classified === 'ac') {
    const ac = { on: has('4.1.85') ? isOn(res['4.1.85']) : false };
    if (has('14.1.85')) {
      const modeNum = toNum(res['14.1.85']);
      if (modeNum != null && AC_MODES_BY_NUM[modeNum]) ac.mode = AC_MODES_BY_NUM[modeNum];
    }
    const targetRaw = has('14.2.85') ? toNum(res['14.2.85']) : has('14.7.85') ? toNum(res['14.7.85']) : null;
    if (targetRaw != null) {
      const target = Math.abs(targetRaw) > 100 ? targetRaw / 100 : targetRaw;
      ac.target = clamp(target, 10, 35);
    }
    if (has('14.3.85')) {
      const fanNum = toNum(res['14.3.85']);
      if (fanNum != null && AC_FANS_BY_NUM[fanNum]) ac.fan = AC_FANS_BY_NUM[fanNum];
    }
    if (has('0.1.85')) {
      const roomRaw = toNum(res['0.1.85']);
      if (roomRaw != null) {
        ac.roomTemp = Math.abs(roomRaw) > 100 ? roomRaw / 100 : roomRaw;
      }
    }
    reading.ac = ac;
    reading.features = {
      modes: ['cool', 'heat', 'dry', 'fan', 'auto'],
      fans: ['auto', 'low', 'medium', 'high'],
      swing: false,
      sleep: false,
      eco: false,
    };
    return reading;
  }

  if (classified === 'contact') {
    // 3.1.85 is the legacy motion/contact resource: 1 while the magnet is away.
    if (has('3.1.85')) reading.contact = { open: isOn(res['3.1.85']) };
    else if (!online) reading.contact = { online: false };
    else if (Object.keys(res).length) {
      // Unknown contact resource (Matter models): log the keys once so the
      // right one can be wired up from the bridge log.
      const key = `contact:${model}:${Object.keys(res).sort().join(',')}`;
      if (!resourceLogged.has(key)) {
        resourceLogged.add(key);
        console.log(`[aqara] contact ${model} resources: ${JSON.stringify(res)}`);
      }
    }
    return reading;
  }

  if (classified === 'sensor') {
    if (has('0.1.85')) {
      const rawTemp = toNum(res['0.1.85']);
      if (rawTemp != null) {
        reading.temperature = Math.abs(rawTemp) > 100 ? rawTemp / 100 : rawTemp;
      }
    }
    return reading;
  }

  return reading;
}

export function buildAqaraWriteResources(kind, id, patch = {}, _state = {}, meta = {}) {
  const out = [];
  const { ch } = splitDeviceId(id);

  if (kind === 'light') {
    if (typeof patch.on === 'boolean') {
      out.push({ resourceId: `4.${ch}.85`, value: patch.on ? '1' : '0' });
    }
    if (typeof patch.brightness === 'number' && Number.isFinite(patch.brightness)) {
      out.push({ resourceId: '14.1.85', value: String(Math.round(clamp(patch.brightness, 0.05, 1) * 100)) });
    }
    if (typeof patch.temp === 'number' && Number.isFinite(patch.temp)) {
      const k = clamp(patch.temp, 2200, 6500);
      const val = meta.tempUnit === 'kelvin' ? Math.round(k) : Math.round(1_000_000 / k);
      out.push({ resourceId: '14.2.85', value: String(val) });
    }
    if (typeof patch.color === 'string' && patch.color.trim()) {
      const rgb = hexToRgb(patch.color);
      if (rgb) {
        const packed = ((Math.round(rgb.r * 255) & 0xff) << 16)
          | ((Math.round(rgb.g * 255) & 0xff) << 8)
          | (Math.round(rgb.b * 255) & 0xff);
        out.push({ resourceId: '14.7.85', value: String(packed) });
      }
    }
    return out;
  }

  if (kind === 'ac') {
    if (typeof patch.on === 'boolean') {
      out.push({ resourceId: '4.1.85', value: patch.on ? '1' : '0' });
    }
    if (typeof patch.mode === 'string' && AC_MODE_TO_NUM[patch.mode]) {
      out.push({ resourceId: '14.1.85', value: AC_MODE_TO_NUM[patch.mode] });
    }
    if (typeof patch.target === 'number' && Number.isFinite(patch.target)) {
      const target = clamp(Math.round(patch.target), 10, 35);
      out.push({ resourceId: '14.2.85', value: String(target) });
    }
    if (typeof patch.fan === 'string' && AC_FAN_TO_NUM[patch.fan]) {
      out.push({ resourceId: '14.3.85', value: AC_FAN_TO_NUM[patch.fan] });
    }
    return out;
  }

  if (kind === 'camera') {
    if (typeof patch.on === 'boolean') {
      if (meta.sleepRes === '14.1.85') {
        out.push({ resourceId: '14.1.85', value: patch.on ? '0' : '1' });
      } else {
        out.push({ resourceId: '4.1.85', value: patch.on ? '1' : '0' });
      }
    }
    if (typeof patch.led === 'boolean') {
      out.push({ resourceId: meta.ledRes || '4.9.85', value: patch.led ? '1' : '0' });
    }
    if (typeof patch.flip === 'boolean') {
      out.push({ resourceId: meta.flipRes || '4.10.85', value: patch.flip ? '1' : '0' });
    }
    if (typeof patch.night === 'string' && NIGHT_TO_NUM[patch.night]) {
      out.push({ resourceId: '14.10.85', value: NIGHT_TO_NUM[patch.night] });
    }
    if (typeof patch.motion === 'boolean') {
      out.push({ resourceId: '4.12.85', value: patch.motion ? '1' : '0' });
    }
    if (typeof patch.ptz === 'string' && PTZ_TO_NUM[patch.ptz]) {
      out.push({ resourceId: '14.12.85', value: PTZ_TO_NUM[patch.ptz] });
    }
    return out;
  }

  return out;
}

export function createAqaraService({
  storage,
  cloudEgress = process.env.CLOUD_EGRESS_SOCKET
    ? createEgressClient(process.env.CLOUD_EGRESS_SOCKET, 'aqara') : null,
  fetchImpl = cloudEgress?.fetch ?? globalThis.fetch,
  onChange = () => {},
} = {}) {
  let config = null;
  let lastError = '';
  const deviceMeta = new Map();
  const unmappedLogged = new Set();
  let refreshing = null;

  async function init() {
    deviceMeta.clear();
    lastError = '';
    config = await storage.readSecret('aqara');
  }

  function isConnected() {
    return Boolean(
      config?.appId
      && config?.keyId
      && config?.appKey
      && config?.accessToken
      && !config?.needsSignIn,
    );
  }

  function info() {
    if (!config?.appId) return { connected: false };
    return {
      connected: isConnected(),
      region: normalizeRegion(config.region),
      account: config.account || '',
      openId: config.openId || '',
      appId: config.appId || '',
      keyId: config.keyId || '',
      needsSignIn: Boolean(config.needsSignIn),
      ...(lastError ? { error: lastError } : {}),
    };
  }

  async function apiCall(intent, data = {}, { candidate = config, accessToken, allowRefresh = true } = {}) {
    if (!candidate?.appId || !candidate?.keyId || !candidate?.appKey) {
      throw new Error('Aqara AppId, KeyId and AppKey are required');
    }
    const base = aqaraBaseUrl(candidate.region);
    const token = accessToken !== undefined ? accessToken : (candidate.accessToken || '');
    const headers = signAqaraHeaders({
      appId: candidate.appId,
      keyId: candidate.keyId,
      appKey: candidate.appKey,
      accessToken: token,
    });
    let res;
    try {
      res = await fetchImpl(`${base}/v3.0/open/api`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ intent, data }),
        signal: AbortSignal.timeout(12_000),
      });
    } catch (err) {
      throw new Error(`Aqara API unreachable: ${err.message}`);
    }
    const payload = await res.json().catch(() => null);
    if (!payload || typeof payload !== 'object') {
      throw new Error(`Aqara API answered ${res.status} with an invalid response`);
    }
    const code = Number(payload.code);
    if (code === 0) return payload.result ?? {};

    if (
      allowRefresh
      && candidate === config
      && candidate.refreshToken
      && TOKEN_ERROR_CODES.has(code)
      && intent !== 'config.auth.refreshToken'
    ) {
      await refreshTokens();
      return apiCall(intent, data, { candidate: config, allowRefresh: false });
    }

    const err = new Error(`Aqara API error ${code}: ${payload.message || 'request failed'}`);
    err.aqaraCode = code;
    throw err;
  }

  async function refreshTokens() {
    if (!config?.refreshToken) {
      throw new Error('Aqara session expired. Sign in again.');
    }
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const result = await apiCall(
          'config.auth.refreshToken',
          { refreshToken: config.refreshToken },
          { candidate: config, accessToken: '', allowRefresh: false },
        );
        if (!result?.accessToken) {
          throw new Error('Aqara did not return a refreshed accessToken');
        }
        const expiresIn = toNum(result.expiresIn) || (7 * 86400);
        config = {
          ...config,
          accessToken: String(result.accessToken),
          refreshToken: String(result.refreshToken || config.refreshToken),
          openId: String(result.openId || config.openId || ''),
          expiresAt: Date.now() + expiresIn * 1000,
          needsSignIn: false,
        };
        lastError = '';
        await storage.writeSecret('aqara', config);
      } catch (err) {
        config = { ...config, needsSignIn: true };
        lastError = err.message;
        await storage.writeSecret('aqara', config).catch(() => {});
        throw new Error(`Aqara session expired (${err.message}). Sign in again.`);
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  async function ensureFreshToken() {
    if (!config?.accessToken) throw new Error('Connect Aqara first');
    if (config.refreshToken && config.expiresAt && config.expiresAt - Date.now() < 5 * 60_000) {
      await refreshTokens();
    }
  }

  async function fetchPaginated(intent, baseData = {}, { candidate = config, pageSize = 50, maxPages = 20 } = {}) {
    const items = [];
    for (let pageNum = 1; pageNum <= maxPages; pageNum += 1) {
      const result = await apiCall(
        intent,
        { ...baseData, pageNum, pageSize },
        { candidate, allowRefresh: candidate === config },
      );
      const list = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
      items.push(...list);
      const total = toNum(result?.totalCount);
      if (list.length < pageSize || (total != null && items.length >= total)) break;
    }
    return items;
  }

  function validateCredentials({ region, appId, keyId, appKey }) {
    const cleanAppId = String(appId || '').trim();
    const cleanKeyId = String(keyId || '').trim();
    const cleanAppKey = String(appKey || '').trim();
    if (!cleanAppId || !cleanKeyId || !cleanAppKey) {
      throw new Error('Enter your Aqara Developer AppId, KeyId and AppKey');
    }
    return {
      region: normalizeRegion(region),
      appId: cleanAppId,
      keyId: cleanKeyId,
      appKey: cleanAppKey,
    };
  }

  async function requestCode({ region, appId, keyId, appKey, account } = {}) {
    const creds = validateCredentials({ region, appId, keyId, appKey });
    const cleanAccount = String(account || '').trim();
    if (!cleanAccount) throw new Error('Enter your Aqara account email or phone number');
    await apiCall(
      'config.auth.getAuthCode',
      { account: cleanAccount, accountType: 0, accessTokenValidity: '30d' },
      { candidate: creds, accessToken: '', allowRefresh: false },
    );
    return { ok: true };
  }

  async function connect({
    region,
    appId,
    keyId,
    appKey,
    account = '',
    authCode = '',
    mode = '',
    code = '',
    redirectUri = '',
    accessToken = '',
    refreshToken = '',
  } = {}) {
    const creds = validateCredentials({ region, appId, keyId, appKey });
    const cleanAccount = String(account || '').trim();
    const effectiveMode = mode || (accessToken ? 'token' : (code && redirectUri) ? 'oauth' : 'code');
    let next;

    if (effectiveMode === 'oauth') {
      const cleanCode = String(code || authCode || '').trim();
      const cleanRedirect = String(redirectUri || '').trim();
      if (!cleanCode) throw new Error('Paste the authorization code returned by Aqara');
      if (!cleanRedirect) throw new Error('Enter the OAuth redirect URI configured in your Aqara app');
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: creds.appId,
        client_secret: creds.appKey,
        redirect_uri: cleanRedirect,
        code: cleanCode,
      });
      let res;
      try {
        res = await fetchImpl(`${aqaraBaseUrl(creds.region)}/v3.0/open/access_token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
          signal: AbortSignal.timeout(12_000),
        });
      } catch (err) {
        throw new Error(`Aqara OAuth token request failed: ${err.message}`);
      }
      const data = await res.json().catch(() => null);
      const tokenPayload = data?.result && typeof data.result === 'object' ? data.result : data;
      const issuedAccess = tokenPayload?.access_token || tokenPayload?.accessToken || '';
      const issuedRefresh = tokenPayload?.refresh_token || tokenPayload?.refreshToken || '';
      if (!res.ok || !issuedAccess || (data?.code != null && Number(data.code) !== 0)) {
        throw new Error(`Aqara OAuth failed: ${data?.message || data?.error_description || res.status}`);
      }
      const expiresIn = toNum(tokenPayload.expires_in ?? tokenPayload.expiresIn) || (7 * 86400);
      next = {
        ...creds,
        account: cleanAccount,
        openId: String(tokenPayload.openId || ''),
        accessToken: String(issuedAccess),
        refreshToken: String(issuedRefresh),
        expiresAt: Date.now() + expiresIn * 1000,
        needsSignIn: false,
      };
    } else if (effectiveMode === 'token') {
      const cleanAccess = String(accessToken || '').trim();
      const cleanRefresh = String(refreshToken || '').trim();
      if (!cleanAccess) throw new Error('Paste your Aqara accessToken');
      const candidate = {
        ...creds,
        account: cleanAccount,
        openId: '',
        accessToken: cleanAccess,
        refreshToken: cleanRefresh,
        expiresAt: null,
        needsSignIn: false,
      };
      // Verify token works before saving.
      await apiCall('query.device.info', { pageNum: 1, pageSize: 10 }, { candidate, allowRefresh: false });
      next = candidate;
    } else {
      const cleanAuthCode = String(authCode || code || '').trim();
      if (!cleanAccount) throw new Error('Enter your Aqara account email or phone number');
      if (!cleanAuthCode) throw new Error('Enter the verification code sent by Aqara');
      const result = await apiCall(
        'config.auth.getToken',
        { authCode: cleanAuthCode, account: cleanAccount, accountType: 0 },
        { candidate: creds, accessToken: '', allowRefresh: false },
      );
      if (!result?.accessToken) throw new Error('Aqara did not return an accessToken');
      const expiresIn = toNum(result.expiresIn) || (7 * 86400);
      next = {
        ...creds,
        account: cleanAccount,
        openId: String(result.openId || ''),
        accessToken: String(result.accessToken),
        refreshToken: String(result.refreshToken || ''),
        expiresAt: Date.now() + expiresIn * 1000,
        needsSignIn: false,
      };
    }

    config = next;
    lastError = '';
    deviceMeta.clear();
    await storage.writeSecret('aqara', config);
    onChange();
    return info();
  }

  async function disconnect() {
    config = null;
    lastError = '';
    deviceMeta.clear();
    await storage.writeSecret('aqara', null);
    onChange();
  }

  async function fetchRoomsMap() {
    try {
      const positions = await fetchPaginated('query.position.info', {});
      const rooms = new Map();
      for (const p of positions) {
        if (p?.positionId && p?.positionName) {
          rooms.set(p.positionId, p.positionName);
        }
      }
      return rooms;
    } catch {
      return new Map();
    }
  }

  async function devices() {
    await ensureFreshToken();
    const [rawDevices, rooms] = await Promise.all([
      fetchPaginated('query.device.info', {}),
      fetchRoomsMap(),
    ]);
    const list = [];
    for (const dev of rawDevices) {
      if (!dev?.did) continue;
      const roomName = dev.positionId ? (rooms.get(dev.positionId) || '') : '';
      const mapped = mapAqaraDevice(dev, roomName);
      if (!mapped) {
        const key = `${dev.did}:${dev.model || ''}`;
        if (!unmappedLogged.has(key)) {
          unmappedLogged.add(key);
          console.log(`[aqara] unmapped device ${dev.deviceName || dev.name || dev.did} model=${dev.model || '(none)'}`);
        }
        continue;
      }
      deviceMeta.set(dev.did, {
        ...(deviceMeta.get(dev.did) || {}),
        did: dev.did,
        model: dev.model || '',
        kind: mapped.kind,
        state: dev.state,
        tempUnit: 'mired',
      });
      list.push(mapped);
    }
    return list.sort((a, b) => (a.kind + a.name).localeCompare(b.kind + b.name));
  }

  async function ensureDeviceMeta(baseDids) {
    const missing = baseDids.filter((d) => !deviceMeta.has(d));
    if (!missing.length) return;
    await devices();
  }

  async function read(ids) {
    const requested = [...(ids || [])];
    if (!requested.length) return {};
    await ensureFreshToken();
    const baseDids = [...new Set(requested.map((id) => splitDeviceId(id).baseDid))];
    await ensureDeviceMeta(baseDids);

    const resourcesByDid = new Map();
    for (let i = 0; i < baseDids.length; i += 40) {
      const chunk = baseDids.slice(i, i + 40);
      const result = await apiCall('query.resource.value', {
        resources: chunk.map((subjectId) => ({ subjectId, resourceIds: [] })),
      });
      const list = Array.isArray(result) ? result : (Array.isArray(result?.data) ? result.data : []);
      for (const item of list) {
        const sid = item?.subjectId;
        const rid = item?.resourceId;
        if (!sid || !rid) continue;
        if (!resourcesByDid.has(sid)) resourcesByDid.set(sid, {});
        resourcesByDid.get(sid)[rid] = item.value;
      }
    }

    const out = {};
    for (const id of requested) {
      const { baseDid } = splitDeviceId(id);
      const meta = deviceMeta.get(baseDid) || { did: baseDid, model: '' };
      const resMap = resourcesByDid.get(baseDid) || {};
      if (meta.kind === 'camera') {
        meta.sleepRes = Object.prototype.hasOwnProperty.call(resMap, '14.1.85') ? '14.1.85' : null;
        meta.ledRes = Object.prototype.hasOwnProperty.call(resMap, '4.9.85')
          ? '4.9.85'
          : Object.prototype.hasOwnProperty.call(resMap, '14.6.85') ? '14.6.85' : null;
        meta.flipRes = Object.prototype.hasOwnProperty.call(resMap, '4.10.85')
          ? '4.10.85'
          : Object.prototype.hasOwnProperty.call(resMap, '14.9.85') ? '14.9.85' : null;
        deviceMeta.set(baseDid, meta);
      } else if (meta.kind === 'light' && Object.prototype.hasOwnProperty.call(resMap, '14.2.85')) {
        const n = toNum(resMap['14.2.85']);
        if (n != null) meta.tempUnit = n > 600 ? 'kelvin' : 'mired';
      }
      out[id] = mapAqaraReading({ ...meta, id, did: baseDid }, resMap);
    }
    return out;
  }

  async function send(kind, id, patch, state = {}) {
    await ensureFreshToken();
    const { baseDid } = splitDeviceId(id);
    const meta = deviceMeta.get(baseDid) || {};
    const data = buildAqaraWriteResources(kind, id, patch, state, meta);
    if (!data.length) return;
    await apiCall('write.resource.device', { subjectId: baseDid, data });
    onChange();
  }

  function watch() {}
  function dispose() {
    void cloudEgress?.close?.().catch(() => {});
  }

  return {
    id: 'aqara',
    title: 'Aqara',
    init,
    isConnected,
    info,
    requestCode,
    authorizeUrl: aqaraAuthorizeUrl,
    connect,
    disconnect,
    devices,
    read,
    send,
    watch,
    dispose,
  };
}
