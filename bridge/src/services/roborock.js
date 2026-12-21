import {
  clientId,
  decodeFrame,
  encodeFrame,
  endpoint,
  fanValue,
  hawk,
  hawkNonce,
  hex,
  isPercentFan,
  mapRoborockFeatures,
  mapRoborockReading,
  mopValue,
  mqttCredentials,
  newDeviceIdentifier,
  randomAlphanumeric,
  randomBytes,
  requestPayload,
} from './roborock-protocol.js';
import { createEgressClient } from '../egress/client.js';
import { allowedDestination } from '../egress/policy.js';
import { MqttClosedError, MqttRefusedError, RoborockMQTT } from './roborock-mqtt.js';

const BASES = [
  'https://usiot.roborock.com',
  'https://euiot.roborock.com',
  'https://cniot.roborock.com',
  'https://ruiot.roborock.com',
];

const HOME_LIFETIME_MS = 30 * 60 * 1000;
const IDLE_TIMEOUT_MS = 120 * 1000;
const REPLY_TIMEOUT_MS = 10 * 1000;
const HTTP_TIMEOUT_MS = 15 * 1000;
const SECRET_NAME = 'roborock';

class NoReplyError extends Error {
  constructor() {
    super('The robot did not answer.');
    this.name = 'NoReplyError';
    this.code = 'NO_REPLY';
  }
}

function asText(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function encodeUnreserved(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (ch) => (
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  ));
}

export function encodeFormPairs(pairs) {
  return pairs.map(([k, v]) => `${encodeUnreserved(k)}=${encodeUnreserved(v)}`).join('&');
}

export function roborockApiFailure(answer) {
  switch (answer?.code) {
    case 2003:
      return new Error('Roborock says this is not a valid email address.');
    case 2008:
      return new Error('There is no Roborock account with this email. Check it, or create the account in the Roborock app first.');
    case 9002:
      return new Error('Roborock has sent too many codes to this email. Wait an hour and ask for a new one.');
    case 2018:
      return new Error('That code is not right or has expired. Ask for a new one.');
    case 3009:
      return new Error('Open the Roborock app and accept its latest user agreement, then sign in here again.');
    case 3006:
      return new Error('Open the Roborock app and accept its user agreement again. (Accounts made in Mi Home cannot sign in here.)');
    case 3039:
      return new Error('Roborock says this account belongs to another region. Sign in to the Roborock app once, then try again.');
    case 3030:
      return new Error('Roborock could not find this account in its regions.');
    case 2010:
      return new Error('Roborock ended the session. Sign in again under Connections → Roborock.');
    default: {
      const msg = answer?.message ? ` (${answer.message})` : '';
      return new Error(`Roborock answered ${answer?.code ?? 0}${msg}.`);
    }
  }
}

export function roborockRpcFailure(error) {
  const info = error && typeof error === 'object' ? error : {};
  if (info.code === -10007) {
    return new Error('The vacuum cannot do that right now.');
  }
  const message = asText(info.message) ?? asText(error) ?? 'unknown error';
  return new Error(`The vacuum refused: ${message}`);
}

export function parseUserData(data) {
  if (!data || typeof data !== 'object') return null;
  const token = asText(data.token);
  const r = data.rriot;
  if (!token || !r || typeof r !== 'object') return null;
  const u = asText(r.u);
  const s = asText(r.s);
  const h = asText(r.h);
  const k = asText(r.k);
  const ref = r.r;
  if (!u || !s || !h || !k || !ref || typeof ref !== 'object') return null;
  const a = asText(ref.a);
  const m = asText(ref.m);
  if (!a || !m) return null;
  const uidNum = asNumber(data.uid);
  return {
    uid: uidNum != null ? Math.trunc(uidNum) : null,
    token,
    rruid: asText(data.rruid),
    region: asText(data.region),
    countryCode: asText(data.countrycode),
    country: asText(data.country),
    nickname: asText(data.nickname),
    rriot: {
      u,
      s,
      h,
      k,
      r: {
        r: asText(ref.r),
        a,
        m,
        l: asText(ref.l),
      },
    },
  };
}

export function parseRoborockHome(result) {
  const products = new Map();
  for (const product of Array.isArray(result?.products) ? result.products : []) {
    const id = asText(product?.id);
    if (id) products.set(id, product);
  }
  const robots = {};
  const all = [
    ...(Array.isArray(result?.devices) ? result.devices : []),
    ...(Array.isArray(result?.receivedDevices) ? result.receivedDevices : []),
  ];
  for (const device of all) {
    const duid = asText(device?.duid);
    if (!duid) continue;
    const product = products.get(asText(device?.productId)) || {};
    const category = asText(product.category) || '';
    const protocolVersion = asText(device?.pv) || '';
    const localKey = asText(device?.localKey) || '';
    const isVacuum = category === 'robot.vacuum.cleaner';
    robots[duid] = {
      duid,
      name: asText(device?.name) || 'Roborock',
      localKey,
      protocolVersion,
      online: typeof device?.online === 'boolean' ? device.online : true,
      model: asText(product.model) || '',
      productName: asText(product.name) || '',
      category,
      isVacuum,
      supported: isVacuum && protocolVersion === '1.0' && localKey.length > 0,
    };
  }
  const rooms = {};
  for (const room of Array.isArray(result?.rooms) ? result.rooms : []) {
    const id = asText(room?.id);
    const name = asText(room?.name);
    if (id && name) rooms[id] = name;
  }
  return { robots, rooms };
}

export function mapRoborockRooms(mapping, names = {}) {
  if (!Array.isArray(mapping)) return [];
  const out = [];
  for (const entry of mapping) {
    if (!Array.isArray(entry) || !entry.length) continue;
    const segment = asText(entry[0]);
    if (!segment) continue;
    const roomId = entry.length > 1 ? asText(entry[1]) : null;
    out.push({ id: segment, name: (roomId && names[roomId]) || `Room ${segment}` });
  }
  return out;
}

export function buildRoborockCommand(action, rooms = [], status = null) {
  switch (action) {
    case 'clean': {
      if (rooms.length > 0) return ['app_segment_clean', [{ segments: rooms }]];
      const stateNum = status ? Math.trunc(asNumber(status.state) ?? 0) : 0;
      const inCleaning = status ? Math.trunc(asNumber(status.in_cleaning) ?? 0) : 0;
      const paused = stateNum === 10;
      if (paused && inCleaning === 3) return ['resume_segment_clean', []];
      if (paused && inCleaning === 2) return ['resume_zoned_clean', []];
      return ['app_start', []];
    }
    case 'pause':
      return ['app_pause', []];
    case 'stop':
      return ['app_stop', []];
    case 'dock':
      return ['app_charge', []];
    case 'locate':
      return ['find_me', []];
    default:
      throw new Error(`Roborock vacuums cannot “${action}”.`);
  }
}

export function checkRoborockResult(result, what) {
  const value = Array.isArray(result) ? result[0] : result;
  if (value === 'unknown_method') {
    throw new Error(`This Roborock does not support changing the ${what}.`);
  }
}

function checkEmail(raw) {
  const email = String(raw || '').trim();
  if (!email.includes('@') || email.length <= 3) {
    throw new Error('Enter the email address of your Roborock account.');
  }
  return email;
}

function randomInt(min, max) {
  const span = max - min + 1;
  return min + (randomBytes(4).readUInt32BE(0) % span);
}

export function createRoborockService({
  storage,
  onChange = () => {},
  cloudEgress = process.env.CLOUD_EGRESS_SOCKET
    ? createEgressClient(process.env.CLOUD_EGRESS_SOCKET, 'roborock') : null,
  fetchFn = cloudEgress?.fetch ?? globalThis.fetch,
  createMqtt = (opts) => new RoborockMQTT(opts),
  now = () => Date.now(),
} = {}) {
  let config = { deviceIdentifier: newDeviceIdentifier() };
  let needsSignIn = false;
  let pending = null; // { email, region }

  // Home data cache (tight rate limits)
  let home = null;
  let homeFetched = 0;
  let homeLoading = null;
  let homeFailedAt = 0;
  let homeError = null;
  let rrHomeId = null;

  // Robot state caches
  let statuses = new Map();
  let roomMaps = new Map(); // duid -> { rooms, fetched }
  let watched = new Set();
  let changePending = false;

  // MQTT broker lifecycle
  let mqtt = null;
  let opening = null;
  let subscribed = new Set();
  let lastUsed = 0;
  let idleWatch = null;
  let retryAt = 0;
  let retryDelayMs = 10_000;
  let brokerError = null;
  const replies = new Map(); // requestId -> { resolve, reject, timer }
  const timers = new Set();
  let disposed = false;

  function scheduleTimer(fn, ms) {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!disposed) fn();
    }, ms);
    t.unref?.();
    timers.add(t);
    return t;
  }

  function forgetCaches() {
    home = null;
    homeFetched = 0;
    homeLoading = null;
    homeFailedAt = 0;
    homeError = null;
    rrHomeId = null;
    statuses = new Map();
    roomMaps = new Map();
    retryAt = 0;
    retryDelayMs = 10_000;
    brokerError = null;
  }

  function failReplies(err) {
    const waiting = [...replies.values()];
    replies.clear();
    for (const w of waiting) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  function stopIdleWatch() {
    if (idleWatch) {
      clearInterval(idleWatch);
      idleWatch = null;
    }
  }

  function dropBroker() {
    opening = null;
    const client = mqtt;
    mqtt = null;
    subscribed = new Set();
    stopIdleWatch();
    client?.close();
    failReplies(new MqttClosedError());
  }

  function brokerLost() {
    mqtt = null;
    subscribed = new Set();
    stopIdleWatch();
    failReplies(new MqttClosedError());
    retryAt = Math.max(retryAt, now() + retryDelayMs);
    retryDelayMs = Math.min(retryDelayMs * 1.5, 600_000);
  }

  function watchIdle() {
    stopIdleWatch();
    idleWatch = setInterval(() => {
      if (disposed) {
        stopIdleWatch();
        return;
      }
      if (now() - lastUsed > IDLE_TIMEOUT_MS && replies.size === 0) {
        dropBroker();
      }
    }, 30_000);
    idleWatch.unref?.();
  }

  async function persistConfig() {
    await storage.writeSecret(SECRET_NAME, config);
  }

  async function init() {
    disposed = false;
    dropBroker();
    forgetCaches();
    needsSignIn = false;
    pending = null;
    const stored = await storage.readSecret(SECRET_NAME);
    if (stored && typeof stored === 'object') {
      config = {
        deviceIdentifier: asText(stored.deviceIdentifier) || newDeviceIdentifier(),
        ...(stored.email ? { email: stored.email } : {}),
        ...(stored.baseURL ? { baseURL: stored.baseURL } : {}),
        ...(stored.user ? { user: stored.user } : {}),
      };
    } else {
      config = { deviceIdentifier: newDeviceIdentifier() };
    }
  }

  function isConnected() {
    return Boolean(config.user);
  }

  function info() {
    if (!config.user) return { connected: false };
    const out = {
      connected: true,
      email: config.email || '',
      nickname: config.user.nickname || '',
      region: String(config.user.region || config.user.country || '').toUpperCase(),
    };
    if (needsSignIn) out.needsSignIn = true;
    if (brokerError && now() < retryAt) out.error = brokerError.message;
    return out;
  }

  function watch(ids) {
    watched = new Set(ids || []);
  }

  // MARK: - HTTP helpers

  async function api(method, address, { query = [], form = null, headers = {} } = {}) {
    const full = query.length ? `${address}?${encodeFormPairs(query)}` : address;
    const reqHeaders = { ...headers };
    let body;
    if (form) {
      reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
      body = encodeFormPairs(form);
    }
    let res;
    try {
      res = await fetchFn(full, {
        method,
        headers: reqHeaders,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`Roborock did not answer: ${err.message}`);
    }
    let json;
    try {
      json = await res.json();
    } catch {
      throw new Error('Roborock answered with something this app does not understand.');
    }
    if (!json || typeof json !== 'object') {
      throw new Error('Roborock answered with something this app does not understand.');
    }
    const code = Math.trunc(asNumber(json.code) ?? 0);
    return {
      code,
      message: asText(json.msg) || '',
      data: json.data === null ? undefined : json.data,
    };
  }

  async function iot(apiPath, user) {
    const url = `${user.rriot.r.a}${apiPath}`;
    const authHeader = hawk({
      id: user.rriot.u,
      session: user.rriot.s,
      key: user.rriot.h,
      path: apiPath,
      timestamp: Math.floor(now() / 1000),
      nonce: hawkNonce(),
    });
    let res;
    try {
      res = await fetchFn(url, {
        method: 'GET',
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`Roborock did not answer: ${err.message}`);
    }
    if (res.status === 401 || res.status === 403) {
      needsSignIn = true;
      throw roborockApiFailure({ code: 2010, message: '' });
    }
    let json;
    try {
      json = await res.json();
    } catch {
      throw new Error(`Roborock could not list your home (HTTP ${res.status}).`);
    }
    if (!json || json.success !== true) {
      throw new Error(`Roborock could not list your home (HTTP ${res.status}).`);
    }
    return json.result;
  }

  async function discover(email, base) {
    const answer = await api('POST', `${base}/api/v1/getUrlByEmail`, {
      query: [['email', email], ['needtwostepauth', 'false']],
    });
    if (answer.code !== 200 || !answer.data || typeof answer.data !== 'object' || !asText(answer.data.url)) {
      throw roborockApiFailure(answer);
    }
    return {
      url: answer.data.url,
      country: asText(answer.data.country),
      countryCode: asText(answer.data.countrycode),
    };
  }

  async function firstRegion(email) {
    let lastError = null;
    for (const base of BASES) {
      try {
        return await discover(email, base);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('Roborock could not be reached.');
  }

  // MARK: - Sign in

  async function requestCode({ email: rawEmail } = {}) {
    const email = checkEmail(rawEmail);
    const cid = clientId(email, config.deviceIdentifier);
    let lastError = null;
    for (const base of BASES) {
      let region;
      try {
        region = await discover(email, base);
      } catch (err) {
        if (err.message.includes('not a valid')) throw err;
        lastError = err;
        continue;
      }
      let answer;
      if (region.country != null) {
        answer = await api('POST', `${region.url}/api/v4/email/code/send`, {
          form: [['email', email], ['type', 'login'], ['platform', '']],
          headers: { header_clientlang: 'en', header_clientid: cid },
        });
      } else {
        answer = await api('POST', `${region.url}/api/v1/sendEmailCode`, {
          query: [['username', email], ['type', 'auth']],
          headers: { header_clientid: cid },
        });
      }
      if (answer.code === 3030) {
        lastError = roborockApiFailure(answer);
        continue;
      }
      if (answer.code !== 200) throw roborockApiFailure(answer);
      pending = { email, region };
      return { ok: true };
    }
    throw lastError || new Error('Roborock could not be reached. Check the internet connection and try again.');
  }

  async function connect({ email: rawEmail, code: rawCode } = {}) {
    const email = checkEmail(rawEmail);
    const code = String(rawCode || '').trim();
    if (!code) throw new Error('Enter the code Roborock emailed you.');
    const region = pending && pending.email === email ? pending.region : await firstRegion(email);
    const cid = clientId(email, config.deviceIdentifier);
    let answer;
    if (region.country != null) {
      const ks = randomAlphanumeric(16);
      const sign = await api('POST', `${region.url}/api/v3/key/sign`, {
        query: [['s', ks]],
        headers: { header_clientid: cid },
      });
      const k = sign.code === 200 && sign.data && typeof sign.data === 'object' ? asText(sign.data.k) : null;
      if (!k) throw roborockApiFailure(sign);
      let major = 14;
      let minor = 0;
      try {
        const agreement = await api('GET', `${region.url}/api/v3/app/agreement/latest`, {
          query: [['country', region.country]],
          headers: { header_clientlang: 'en', header_clientid: cid },
        });
        if (agreement.data && typeof agreement.data === 'object') {
          const maj = asNumber(agreement.data.majorVersion);
          const min = asNumber(agreement.data.minorVersion);
          if (maj != null) major = Math.trunc(maj);
          if (min != null) minor = Math.trunc(min);
        }
      } catch { /* use defaults */ }
      answer = await api('POST', `${region.url}/api/v4/auth/email/login/code`, {
        form: [
          ['country', region.country],
          ['countryCode', region.countryCode || ''],
          ['email', email],
          ['code', code],
          ['majorVersion', String(major)],
          ['minorVersion', String(minor)],
        ],
        headers: {
          'x-mercy-ks': ks,
          'x-mercy-k': k,
          header_clientlang: 'en',
          header_appversion: '4.54.02',
          header_phonesystem: 'iOS',
          header_phonemodel: 'iPhone16,1',
          header_clientid: cid,
        },
      });
    } else {
      answer = await api('POST', `${region.url}/api/v1/loginWithCode`, {
        query: [['username', email], ['verifycode', code], ['verifycodetype', 'AUTH_EMAIL_CODE']],
        headers: { header_clientid: cid },
      });
    }
    if (answer.code !== 200) throw roborockApiFailure(answer);
    const user = parseUserData(answer.data);
    if (!user) throw new Error('Roborock signed in, but its answer had no session in it.');

    dropBroker();
    forgetCaches();
    config = {
      deviceIdentifier: config.deviceIdentifier,
      email,
      baseURL: region.url,
      user,
    };
    needsSignIn = false;
    pending = null;
    await persistConfig();
    await loadHome({ force: true }).catch(() => {});
    return info();
  }

  async function disconnect() {
    dropBroker();
    forgetCaches();
    config = { deviceIdentifier: config.deviceIdentifier };
    pending = null;
    needsSignIn = false;
    await persistConfig();
  }

  // MARK: - Home data

  async function fetchHome() {
    const user = config.user;
    const base = config.baseURL;
    if (!user || !base) throw new Error('Sign in to Roborock first.');
    if (needsSignIn) throw roborockApiFailure({ code: 2010, message: '' });
    if (rrHomeId == null) {
      const cid = clientId(config.email || '', config.deviceIdentifier);
      const answer = await api('GET', `${base}/api/v1/getHomeDetail`, {
        headers: { Authorization: user.token, header_clientid: cid },
      });
      if (answer.code === 2010) needsSignIn = true;
      const id = answer.code === 200 && answer.data && typeof answer.data === 'object'
        ? asNumber(answer.data.rrHomeId)
        : null;
      if (id == null) {
        throw answer.code === 200
          ? new Error('This Roborock account has no home yet. Add the robot in the Roborock app first.')
          : roborockApiFailure(answer);
      }
      rrHomeId = Math.trunc(id);
    }
    const result = await iot(`/v3/user/homes/${rrHomeId}`, user);
    return parseRoborockHome(result || {});
  }

  async function loadHome({ force = false } = {}) {
    const age = now() - homeFetched;
    if (home && age < (force ? 60_000 : HOME_LIFETIME_MS)) return home;
    if (homeLoading) return homeLoading;
    if (homeFailedAt && now() - homeFailedAt < 60_000) {
      if (home) return home;
      throw homeError || new Error('Roborock could not list your home.');
    }
    const task = fetchHome();
    homeLoading = task;
    try {
      const fresh = await task;
      home = fresh;
      homeFetched = now();
      return fresh;
    } catch (err) {
      homeFailedAt = now();
      homeError = err;
      if (home && !needsSignIn) return home;
      throw err;
    } finally {
      if (homeLoading === task) homeLoading = null;
    }
  }

  // MARK: - MQTT Broker & RPC

  function topicsFor(duid) {
    const user = config.user;
    if (!user) throw new Error('Sign in to Roborock first.');
    const { username } = mqttCredentials(user.rriot);
    return {
      requests: `rr/m/i/${user.rriot.u}/${username}/${duid}`,
      replies: `rr/m/o/${user.rriot.u}/${username}/${duid}`,
    };
  }

  function received(topic, data) {
    const parts = String(topic || '').split('/');
    const duid = parts[parts.length - 1];
    const robot = home?.robots?.[duid];
    if (!robot) return;
    let frame;
    try {
      frame = decodeFrame(data, robot.localKey);
    } catch {
      return;
    }
    if (frame.proto !== 102) return;
    let json;
    try {
      json = JSON.parse(frame.payload.toString('utf8'));
    } catch {
      return;
    }
    const dps = json?.dps;
    if (!dps || typeof dps !== 'object') return;

    if (typeof dps['102'] === 'string') {
      try {
        const reply = JSON.parse(dps['102']);
        const reqId = asNumber(reply?.id);
        const waiting = reqId != null ? replies.get(Math.trunc(reqId)) : null;
        if (waiting) {
          replies.delete(Math.trunc(reqId));
          clearTimeout(waiting.timer);
          if (reply.error !== undefined && reply.error !== null) {
            waiting.reject(roborockRpcFailure(reply.error));
          } else {
            waiting.resolve(reply.result === undefined ? null : reply.result);
          }
        }
      } catch { /* ignore malformed reply */ }
    }

    // Pushed state updates: error, state, battery, fan_power, water_box_mode
    const pushed = {
      120: 'error_code',
      121: 'state',
      122: 'battery',
      123: 'fan_power',
      124: 'water_box_mode',
    };
    const cached = statuses.get(duid);
    if (!cached) return;
    let changed = false;
    for (const [dp, key] of Object.entries(pushed)) {
      if (typeof dps[dp] === 'number' && Number.isFinite(dps[dp])) {
        cached[key] = Math.trunc(dps[dp]);
        changed = true;
      }
    }
    if (changed && watched.has(duid) && !changePending) {
      changePending = true;
      scheduleTimer(() => {
        changePending = false;
        onChange();
      }, 400);
    }
  }

  async function openBroker(user) {
    let parsed;
    try {
      parsed = new URL(user.rriot.r.m);
    } catch {
      throw new Error('Roborock gave a server address this app cannot use.');
    }
    if (!parsed.hostname) throw new Error('Roborock gave a server address this app cannot use.');
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
    const useTls = ['ssl', 'tls', 'mqtts'].includes(scheme || 'ssl');
    const port = Number(parsed.port) || (useTls ? 8883 : 1883);
    if (cloudEgress && (!useTls || parsed.username || parsed.password ||
        !allowedDestination('roborock', parsed.hostname, port))) {
      throw new Error('Roborock gave a broker address this app cannot use.');
    }
    const creds = mqttCredentials(user.rriot);

    const client = createMqtt({
      host: parsed.hostname,
      port,
      tls: useTls,
      ...(cloudEgress ? { connectSocket: () => cloudEgress.connectTls(parsed.hostname, port) } : {}),
      clientId: hex(randomBytes(8)),
      username: creds.username,
      password: creds.password,
    });
    client.onMessage = (topic, data) => received(topic, data);
    client.onClose = () => {
      if (mqtt === client) brokerLost();
    };
    await client.connect();
    if (config.user !== user || disposed) {
      client.close();
      throw new MqttClosedError();
    }
    mqtt = client;
    subscribed = new Set();
    watchIdle();
    return client;
  }

  async function broker() {
    lastUsed = now();
    if (mqtt?.isOpen) return mqtt;
    if (opening) return opening;
    if (now() < retryAt) {
      throw brokerError || new Error("Roborock's server is not reachable right now.");
    }
    const user = config.user;
    if (!user) throw new Error('Sign in to Roborock first.');
    const task = openBroker(user);
    opening = task;
    try {
      const client = await task;
      retryDelayMs = 10_000;
      brokerError = null;
      return client;
    } catch (err) {
      if (err instanceof MqttRefusedError) {
        retryAt = now() + (err.reason === 135 ? 3 * 3600_000 : 3600_000);
        brokerError = new Error(
          err.reason === 135
            ? "Roborock's server turned the connection down (not authorized). The app will try again in a few hours; signing in again may help."
            : `Roborock's server refused the connection (code ${err.reason}). Sign in again under Connections → Roborock.`,
        );
      } else {
        retryAt = now() + retryDelayMs;
        retryDelayMs = Math.min(retryDelayMs * 1.5, 600_000);
        brokerError = new Error(`Roborock's server could not be reached: ${err.message}`);
      }
      throw brokerError;
    } finally {
      if (opening === task) opening = null;
    }
  }

  async function rpc(duid, method, params = []) {
    const robot = home?.robots?.[duid];
    const user = config.user;
    if (!robot || !user) throw new Error('This robot is not in the Roborock account.');
    const client = await broker();
    const topics = topicsFor(duid);
    if (!subscribed.has(duid)) {
      await client.subscribe(topics.replies);
      subscribed.add(duid);
    }
    lastUsed = now();
    let reqId = randomInt(10_000, 32_767);
    while (replies.has(reqId)) reqId = randomInt(10_000, 32_767);
    const timestamp = Math.floor(now() / 1000) >>> 0;
    const payload = requestPayload({
      id: reqId,
      method,
      params,
      timestamp,
      security: {
        endpoint: endpoint(user.rriot.k),
        nonce: hex(randomBytes(16)),
      },
    });
    const data = encodeFrame({
      seq: randomInt(100_000, 999_999),
      random: randomInt(10_000, 99_999),
      timestamp,
      proto: 101,
      payload,
    }, robot.localKey);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (replies.delete(reqId)) reject(new NoReplyError());
      }, REPLY_TIMEOUT_MS);
      timer.unref?.();
      replies.set(reqId, {
        resolve: (val) => { lastUsed = now(); resolve(val); },
        reject,
        timer,
      });
      client.publish(topics.requests, data).catch((err) => {
        const w = replies.get(reqId);
        if (w) {
          replies.delete(reqId);
          clearTimeout(w.timer);
          w.reject(err);
        }
      });
    });
  }

  // MARK: - DeviceService interface

  async function devices() {
    const h = await loadHome({ force: true });
    return Object.values(h.robots)
      .filter((r) => r.isVacuum)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((robot) => {
        const product = robot.productName || 'Roborock';
        const what = [product, robot.model].filter(Boolean).join(' · ');
        return {
          service: 'roborock',
          id: robot.duid,
          name: robot.name,
          kind: 'vacuum',
          online: Boolean(robot.supported && robot.online),
          detail: robot.supported ? what : `${what} · not supported yet`,
        };
      });
  }

  async function refreshRobot(duid) {
    try {
      const result = await rpc(duid, 'get_status');
      const status = Array.isArray(result) ? result[0] : result;
      if (!status || typeof status !== 'object') return 'failed';
      statuses.set(duid, { ...status });
    } catch (err) {
      if (err instanceof NoReplyError) return 'silent';
      return 'failed';
    }
    const existing = roomMaps.get(duid);
    if (!existing || now() - existing.fetched > HOME_LIFETIME_MS) {
      try {
        const mapping = await rpc(duid, 'get_room_mapping');
        roomMaps.set(duid, { rooms: mapRoborockRooms(mapping, home?.rooms || {}), fetched: now() });
      } catch {
        roomMaps.set(duid, { rooms: existing?.rooms || [], fetched: now() + 60_000 - HOME_LIFETIME_MS });
      }
    }
    return 'answered';
  }

  async function read(ids) {
    const idList = [...(ids || [])];
    if (!idList.length) return {};
    if (needsSignIn) throw roborockApiFailure({ code: 2010, message: '' });
    const h = await loadHome();
    const out = {};
    const live = [];
    for (const id of idList) {
      const robot = h.robots[id];
      if (!robot) continue;
      if (robot.supported && robot.online) live.push(id);
      else out[id] = { online: false };
    }
    if (!live.length) return out;
    await broker();
    const outcomes = await Promise.all(live.map((duid) => refreshRobot(duid)));
    for (let i = 0; i < live.length; i++) {
      const duid = live[i];
      const outcome = outcomes[i];
      if (outcome === 'answered') {
        const status = statuses.get(duid);
        if (!status) continue;
        const { state, online } = mapRoborockReading(status);
        out[duid] = {
          vacuum: state,
          vacuumFeatures: mapRoborockFeatures(status, roomMaps.get(duid)?.rooms || []),
          online,
        };
      } else if (outcome === 'silent') {
        out[duid] = { online: false };
      }
    }
    return out;
  }

  async function send(kind, id, patch = {}) {
    if (kind !== 'vacuum') return;
    const h = await loadHome();
    const robot = h.robots[id];
    if (!robot) throw new Error('This robot is no longer in the Roborock account.');
    if (!robot.supported) throw new Error(`${robot.name} uses a protocol this app does not support yet.`);

    if (typeof patch.fan === 'string') {
      const currentFan = asNumber(statuses.get(id)?.fan_power);
      const percent = currentFan != null ? isPercentFan(Math.trunc(currentFan)) : false;
      const value = fanValue(patch.fan, percent);
      if (value == null) throw new Error(`Unknown suction power “${patch.fan}”.`);
      checkRoborockResult(await rpc(id, 'set_custom_mode', [value]), 'suction power');
      const cached = statuses.get(id);
      if (cached) cached.fan_power = value;
    }

    if (typeof patch.mop === 'string') {
      const value = mopValue(patch.mop);
      if (value == null) throw new Error(`Unknown water level “${patch.mop}”.`);
      checkRoborockResult(await rpc(id, 'set_water_box_custom_mode', [value]), 'water level');
      const cached = statuses.get(id);
      if (cached) cached.water_box_mode = value;
    }

    if (typeof patch.action === 'string') {
      const rooms = Array.isArray(patch.rooms)
        ? patch.rooms.map((r) => asNumber(r)).filter((n) => n != null).map((n) => Math.trunc(n))
        : [];
      const [method, params] = buildRoborockCommand(patch.action, rooms, statuses.get(id) || null);
      checkRoborockResult(await rpc(id, method, params), patch.action);
    }

    scheduleTimer(() => onChange(), 2000);
  }

  function dispose() {
    disposed = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    dropBroker();
    void cloudEgress?.close?.().catch(() => {});
  }

  return {
    id: 'roborock',
    title: 'Roborock',
    init,
    isConnected,
    info,
    watch,
    requestCode,
    connect,
    disconnect,
    devices,
    read,
    send,
    dispose,
  };
}
