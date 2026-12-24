import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { createTvLanCheck } from './tv/lan-state.js';
import { TVVocabulary, kindTitle, sendWakeOnLAN, withTimeout } from './tv/common.js';
import {
  castHostNear,
  companionPortNear,
  mdnsBrowse,
  probeTV,
  scanTVs,
} from './tv/discovery.js';
import { createRokuDriver, probeRoku } from './tv/roku.js';
import { createSamsungDriver, pairSamsung } from './tv/samsung.js';
import { createLGDriver, pairLG } from './tv/lg.js';
import { createCastDriver, probeCast } from './tv/cast.js';
import {
  AndroidTVPairing,
  createAndroidTVDriver,
  generateAndroidTVIdentity,
} from './tv/androidtv.js';
import {
  AppleTVPairing,
  createAppleTVDriver,
  fetchAppleTVInfo,
} from './tv/appletv.js';

export { kindTitle };

// Some Chromecasts have the Cast receiver disabled: the foreground app is
// still readable over ADB (port 5555) when debugging is on.
const adbCache = new Map();
function adbForeground(record) {
  const hit = adbCache.get(record.host);
  if (hit && Date.now() - hit.at < 20000) return Promise.resolve(hit.info);
  const run = (args) => new Promise((resolve) => {
    execFile('adb', args, { timeout: 4000, env: { ...process.env, HOME: process.env.DATA_DIR || process.env.HOME } },
      (err, stdout) => resolve(err ? '' : stdout));
  });
  return (async () => {
    await run(['connect', `${record.host}:5555`]);
    const out = await run(['-s', `${record.host}:5555`, 'shell',
      'dumpsys power | grep -m1 mWakefulness; dumpsys activity activities | grep -m1 topResumedActivity; dumpsys media_session']);
    const pkg = out.match(/topResumedActivity=ActivityRecord\{[^ ]+ u\d+ ([\w.]+)\//)?.[1];
    const app = pkg && !/launcher|freemytv/.test(pkg) ? TVVocabulary.appName(pkg) : null;
    // The media session of the foreground app carries title and state,
    // like Apple TV reports natively.
    let title = null; let playing = null;
    const sessions = out.split(/package=/).slice(1);
    for (const sess of sessions) {
      if (!sess.startsWith(`${pkg}\n`)) continue;
      const state = sess.match(/state=PlaybackState \{state=(\w+)/)?.[1];
      if (state) playing = state === 'PLAYING' ? 'playing' : state === 'PAUSED' ? 'paused' : 'idle';
      const desc = sess.match(/description=([^,]+),/)?.[1]?.trim();
      if (desc && desc !== 'null') title = desc;
      break;
    }
    const asleep = /mWakefulness=(Asleep|Dozing)/.test(out);
    const info = asleep ? { on: false, app: null, title: null, playing: null } : app ? { app, title, playing } : { app: null, title: null, playing: null };
    adbCache.set(record.host, { at: Date.now(), info });
    return info;
  })();
}


// TV service managing Android TV, Apple TV (AirPlay 2 + MRP + Companion Link),
// Samsung Tizen, LG webOS, Roku ECP, and Google Cast receivers.

function recordDict(r) {
  const out = {
    id: r.id,
    name: r.name,
    kind: r.kind,
    host: r.host,
    title: kindTitle(r.kind),
  };
  if (r.model) out.model = r.model;
  if (r.maker) out.maker = r.maker;
  if (r.mac) out.mac = r.mac;
  if (r.castHost) out.cast = true;
  return out;
}

function newId(kind) {
  return `${kind}-${crypto.randomUUID().slice(0, 8).toLowerCase()}`;
}

// One physical TV can answer through several protocols: a Chromecast with
// Google TV linked as Cast is the same device discovery later finds as
// Android TV at the same address (and vice versa). Treat those as one device
// so an already-linked TV is not offered again under its other protocol.
export function sameTVDevice(record, found) {
  if (!record || !found) return false;
  const crossProtocol = new Set([record.kind, found.kind]);
  const castAndroidPair = crossProtocol.size === 2
    && crossProtocol.has('cast') && crossProtocol.has('androidtv');
  if (record.host && record.host === found.host
    && (record.kind === found.kind || castAndroidPair)) return true;
  // An Android TV record remembers its Cast receiver address.
  if (found.kind === 'cast' && record.castHost && record.castHost === found.host) return true;
  if (record.kind === 'cast' && found.castHost && found.castHost === record.host) return true;
  // Address changed (DHCP): same name across the Cast/Android TV pair is
  // still the same television.
  if (castAndroidPair && record.name && found.name
    && record.name.trim().toLowerCase() === found.name.trim().toLowerCase()) return true;
  return false;
}

export function createTVService({
  storage,
  onChange = () => {},
  scanFn = scanTVs,
  probeFn = probeTV,
  castHostFn = castHostNear,
  companionPortFn = companionPortNear,
  fetchAppleTVInfoFn = fetchAppleTVInfo,
  createDriverFn = null,
  lanCheck = createTvLanCheck(),
} = {}) {
  let records = [];
  const drivers = new Map();
  const castHelpers = new Map();
  let watched = new Set();
  const problems = new Map();
  let lanProblem;
  let lanTimer;
  const startingPairings = new Set();
  let pending = null; // { kind: 'androidtv', record, pairing } | { kind: 'appletv', pairing }

  function lanAvailable() {
    if (!lanCheck) return true;
    const next = lanCheck();
    if (next !== lanProblem) {
      lanProblem = next;
      if (next) {
        for (const id of new Set([...drivers.keys(), ...castHelpers.keys()])) drop(id);
        for (const pairing of startingPairings) {
          try { pairing.cancel(); } catch { /* ignore */ }
        }
        cancelPairing();
      }
      onChange();
    }
    return next === null;
  }

  function requireLan() {
    if (!lanAvailable()) {
      throw Object.assign(new Error('TV LAN is not ready. House Control remains available.'), { status: 503 });
    }
  }

  async function startPairing(pairing, action) {
    startingPairings.add(pairing);
    try {
      requireLan();
      await action();
      requireLan();
    } catch (err) {
      try { pairing.cancel(); } catch { /* ignore */ }
      throw err;
    } finally {
      startingPairings.delete(pairing);
    }
  }

  async function save() {
    if (!storage?.writeSecret) return;
    await storage.writeSecret('tv', records.length ? records : null);
  }

  async function init() {
    for (const id of [...drivers.keys()]) drop(id);
    if (storage?.readSecret) {
      const saved = await storage.readSecret('tv');
      if (Array.isArray(saved)) {
        records = saved
          .filter((r) => r && typeof r === 'object' && r.id && r.kind && r.host)
          .map((r) => ({
            id: String(r.id),
            name: String(r.name || kindTitle(r.kind)),
            kind: String(r.kind),
            host: String(r.host),
            port: typeof r.port === 'number' ? r.port : null,
            mac: typeof r.mac === 'string' && r.mac ? r.mac : null,
            model: typeof r.model === 'string' && r.model ? r.model : null,
            maker: typeof r.maker === 'string' && r.maker ? r.maker : null,
            castHost: typeof r.castHost === 'string' && r.castHost ? r.castHost : null,
            secrets: r.secrets && typeof r.secrets === 'object' ? { ...r.secrets } : {},
          }));
      } else {
        records = [];
      }
    }
    problems.clear();
    if (lanCheck && !lanTimer) {
      lanAvailable();
      lanTimer = setInterval(lanAvailable, 1000);
      lanTimer.unref?.();
    }
  }

  function isConnected() {
    return lanAvailable() && records.length > 0;
  }

  function info() {
    const out = {
      connected: isConnected(),
      tvs: records.map((r) => {
        const d = recordDict(r);
        const problem = problems.get(r.id);
        if (problem) d.error = problem;
        return d;
      }),
    };
    if (lanCheck) {
      out.lanReady = lanProblem === null;
      if (lanProblem) out.lanState = lanProblem;
    }
    if (pending) {
      if (pending.kind === 'androidtv') {
        out.pairing = {
          ...recordDict(pending.record),
          codeLength: 6,
          codeNumeric: false,
        };
      } else if (pending.kind === 'appletv') {
        out.pairing = pending.pairing.pairingInfo;
      }
    }
    return out;
  }

  function updateRecord(updated) {
    const idx = records.findIndex((r) => r.id === updated.id);
    if (idx === -1) return;
    records[idx] = { ...updated, secrets: { ...(updated.secrets || {}) } };
    save().catch(() => {});
  }

  function makeDriver(record) {
    if (createDriverFn) return createDriverFn(record, updateRecord);
    switch (record.kind) {
      case 'androidtv':
        return createAndroidTVDriver(record);
      case 'appletv':
        return createAppleTVDriver(record, updateRecord, { findCompanionPort: companionPortFn });
      case 'cast':
        return createCastDriver(record);
      case 'samsung':
        return createSamsungDriver(record, updateRecord);
      case 'lg':
        return createLGDriver(record, updateRecord);
      case 'roku':
        return createRokuDriver(record);
      default:
        return null;
    }
  }

  function getDriver(id) {
    if (!lanAvailable()) return null;
    if (drivers.has(id)) return drivers.get(id);
    const record = records.find((r) => r.id === id);
    if (!record) return null;
    const made = makeDriver(record);
    if (!made) return null;
    made.onChange = () => onChange();
    made.watch?.(watched.has(id));
    drivers.set(id, made);
    return made;
  }

  function getCastHelper(record) {
    if (!lanAvailable()) return null;
    if (record.kind === 'cast') return null;
    // A Chromecast with Google TV answers Cast on the same address as
    // Android TV; records paired before castHost was remembered still get
    // the enrichment (the app actually on screen, e.g. Plex).
    const host = record.castHost || (record.kind === 'androidtv' ? record.host : null);
    if (!host) return null;
    if (castHelpers.has(record.id)) return castHelpers.get(record.id);
    const helper = createCastDriver({
      id: `${record.id}-cast`,
      name: record.name,
      kind: 'cast',
      host,
    });
    castHelpers.set(record.id, helper);
    return helper;
  }

  function drop(id) {
    const d = drivers.get(id);
    if (d) {
      drivers.delete(id);
      try { d.close?.(); } catch { /* ignore */ }
    }
    const c = castHelpers.get(id);
    if (c) {
      castHelpers.delete(id);
      try { c.close?.(); } catch { /* ignore */ }
    }
  }

  async function addRecord(record) {
    requireLan();
    drop(record.id);
    records = records.filter((r) => r.id !== record.id);
    records.push(record);
    problems.delete(record.id);
    await save();
    onChange();
  }

  async function devices() {
    const ready = lanAvailable();
    return records.map((r) => {
      const detail = [kindTitle(r.kind), r.model, r.host].filter(Boolean).join(' · ');
      return {
        id: r.id,
        name: r.name,
        kind: 'tv',
        service: 'tv',
        detail,
        online: ready && !problems.has(r.id),
      };
    });
  }

  async function read(ids) {
    const out = {};
    for (const id of ids) {
      if (!lanAvailable()) {
        out[id] = { tv: { on: false }, online: false };
        continue;
      }
      const record = records.find((r) => r.id === id);
      const drv = record ? getDriver(id) : null;
      if (!record || !drv) continue;
      try {
        const reading = await withTimeout(6000, () => drv.read());
        const cast = getCastHelper(record);
        if (cast && reading.tv?.on !== false) {
          try {
            const extraReading = await withTimeout(3000, () => cast.read());
            const extra = extraReading?.tv;
            if (extra) {
              const tv = { ...(reading.tv || {}) };
              for (const k of ['title', 'playing']) {
                if (tv[k] === undefined || tv[k] === null) {
                  if (extra[k] !== undefined) tv[k] = extra[k];
                }
              }
              // Cast knows the app actually on screen; it wins over the
              // Android TV driver's guess.
              if (extra.app) { tv.app = extra.app; if (extra.appId) tv.appId = extra.appId; }
              reading.tv = tv;
            }
          } catch (err) {
            // The Cast receiver may live at another address now (DHCP):
            // look it up by name and remember where it answered.
            try {
              const casts = await mdnsBrowse('_googlecast._tcp', 2);
              // Name only: matching by model adopts the other Chromecast
              // in the house and reports its content on this TV.
              const match = casts.find((c) => (c.txt?.fn || c.name) === record.name);
              if (match && match.host !== (record.castHost || record.host)) {
                record.castHost = match.host;
                drop(record.id);
                await save().catch(() => {});
              }
            } catch { /* rediscovery is best-effort */ }
            if (!reading.tv?.app && record.kind === 'androidtv') {
              const info = await adbForeground(record).catch(() => null);
              if (info) reading.tv = { ...(reading.tv || {}), ...info };
            }
          }
        }
        requireLan();
        problems.delete(id);
        out[id] = { ...reading, online: reading.online !== false };
      } catch (err) {
        problems.set(id, err.message);
        out[id] = { tv: { on: false }, online: false };
      }
    }
    return out;
  }

  async function send(_kind, id, patch = {}) {
    requireLan();
    const record = records.find((r) => r.id === id);
    const drv = record ? getDriver(id) : null;
    if (!record || !drv) throw new Error('This TV is no longer paired');
    if (patch.on === true && record.mac) {
      await sendWakeOnLAN(record.mac, record.host);
    }
    requireLan();
    const cast = getCastHelper(record);
    if (cast && typeof patch.key === 'string' && ['playpause', 'play', 'pause', 'stop'].includes(patch.key)) {
      try {
        const handled = await cast.sendMedia(patch.key);
        if (handled) return;
      } catch { /* fallback to native driver */ }
    }
    try {
      requireLan();
      await withTimeout(8000, () => drv.send(patch));
    } catch (err) {
      drop(id);
      throw err;
    }
  }

  function watch(ids) {
    watched = new Set(ids || []);
    if (!lanAvailable()) return;
    for (const [id, drv] of drivers.entries()) {
      drv.watch?.(watched.has(id));
    }
    for (const id of watched) {
      if (!drivers.has(id)) getDriver(id);
    }
  }

  async function discover() {
    requireLan();
    const found = await scanFn();
    requireLan();
    return found.map((tv) => ({
      ...tv,
      title: kindTitle(tv.kind),
      // One physical TV can host several systems (webOS + Chromecast +
      // Apple TV): only the same protocol at the same address counts as
      // paired, the others stay on offer.
      paired: records.some((r) => r.host === tv.host && r.kind === tv.kind),
    }));
  }

  async function pair({
    kind: rawKind = '',
    host: rawHost = '',
    port = null,
    name = '',
    model = null,
    maker = null,
    castHost = null,
    companionPort = null,
  } = {}) {
    requireLan();
    const host = String(rawHost || '').trim();
    if (!host) throw new Error("Type the TV's address");
    const parsedPort = typeof port === 'number' && Number.isFinite(port) && port > 0 ? Math.trunc(port) : null;
    const parsedCompPort = typeof companionPort === 'number' && Number.isFinite(companionPort) && companionPort > 0
      ? Math.trunc(companionPort)
      : null;
    const kind = String(rawKind || '').trim() || await probeFn(host);
    requireLan();
    let record = {
      id: newId(kind),
      name: String(name || '').trim() || kindTitle(kind),
      kind,
      host,
      port: parsedPort,
      mac: null,
      model: model ? String(model) : null,
      maker: maker ? String(maker) : null,
      castHost: castHost ? String(castHost) : null,
      secrets: {},
    };
    const old = records.find((r) => r.host === host && r.kind === kind);
    if (old) record.id = old.id;

    switch (kind) {
      case 'androidtv': {
        cancelPairing();
        const identity = generateAndroidTVIdentity('atvremote');
        record.secrets = { cert: identity.cert, key: identity.key };
        const pairing = new AndroidTVPairing(host, 6467, record.secrets);
        await startPairing(pairing, async () => {
          await pairing.start('House Control');
          requireLan();
          if (!record.castHost) record.castHost = await castHostFn(host);
        });
        pending = { kind: 'androidtv', record, pairing };
        return info();
      }
      case 'appletv': {
        cancelPairing();
        record.maker = 'Apple';
        record.port = parsedPort || 7000;
        const fetched = await fetchAppleTVInfoFn(host, record.port, 3000);
        if (fetched) {
          if (!record.name || record.name === kindTitle('appletv')) {
            if (fetched.name) record.name = fetched.name;
          }
          record.model = fetched.model || record.model;
          record.mac = fetched.mac || record.mac;
        }
        requireLan();
        const compPort = parsedCompPort || await companionPortFn(host, 1.5);
        const pairing = new AppleTVPairing(record, compPort, { findCompanionPort: companionPortFn });
        await startPairing(pairing, () => pairing.start());
        pending = { kind: 'appletv', pairing };
        return info();
      }
      case 'samsung':
        record = await pairSamsung(record);
        break;
      case 'lg':
        record = await pairLG(record);
        break;
      case 'roku':
        record = await probeRoku(record);
        break;
      case 'cast':
        record = await probeCast(record);
        break;
      default:
        throw new Error('House Control cannot pair this kind of TV');
    }

    await addRecord(record);
    return info();
  }

  async function finishPairing({ code = '' } = {}) {
    requireLan();
    if (!pending) throw new Error('Start pairing again: the TV no longer shows a code');
    const trimmed = String(code || '').trim().toUpperCase();
    if (pending.kind === 'androidtv') {
      const { record, pairing } = pending;
      await pairing.finish(trimmed);
      requireLan();
      pending = null;
      const paired = { ...record };
      const probe = createAndroidTVDriver(paired);
      try {
        await withTimeout(6000, () => probe.read());
        paired.model = probe.model || paired.model;
        paired.maker = probe.vendor || paired.maker;
      } catch { /* ignore */ }
      probe.close();
      await addRecord(paired);
      return info();
    }
    const { pairing } = pending;
    const done = await pairing.finish(trimmed);
    if (done) {
      pending = null;
      await addRecord(pairing.record);
    }
    return info();
  }

  async function skipPairing() {
    requireLan();
    if (!pending || pending.kind !== 'appletv' || !pending.pairing.canSkip) {
      throw new Error('Start pairing again: the TV no longer shows a code');
    }
    const paired = pending.pairing.skip();
    pending = null;
    await addRecord(paired);
    return info();
  }

  function cancelPairing() {
    if (pending) {
      try { pending.pairing.cancel(); } catch { /* ignore */ }
      pending = null;
    }
    return info();
  }

  async function remove(id) {
    drop(id);
    records = records.filter((r) => r.id !== id);
    problems.delete(id);
    await save();
    onChange();
    return info();
  }

  async function disconnect() {
    for (const id of [...drivers.keys()]) drop(id);
    cancelPairing();
    records = [];
    problems.clear();
    await save();
    onChange();
  }

  function dispose() {
    clearInterval(lanTimer);
    lanTimer = null;
    for (const id of new Set([...drivers.keys(), ...castHelpers.keys()])) drop(id);
    cancelPairing();
  }

  return {
    id: 'tv',
    title: 'TVs',
    init,
    isConnected,
    info,
    devices,
    read,
    send,
    watch,
    discover,
    pair,
    finishPairing,
    skipPairing,
    cancelPairing,
    remove,
    disconnect,
    dispose,
  };
}
