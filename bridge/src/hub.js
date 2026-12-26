import { createHomeAssistantService } from './services/homeassistant.js';
import { createHueService } from './services/hue.js';
import { createIkeaService } from './services/ikea.js';
import { createHomebridgeService } from './services/homebridge.js';
import { createRoborockService } from './services/roborock.js';
import { createTVService } from './services/tv.js';
import { createAqaraService } from './services/aqara.js';
import { createGo2rtcService } from './services/go2rtc.js';
import { createComputersService } from './services/computers.js';
import { createConsolesService } from './services/consoles.js';
import { createMusicService } from './services/music.js';
import { createRtspManager, isRtspUrl } from './services/rtsp.js';

function streamKindFromUrl(url) {
  if (isRtspUrl(url)) return 'rtsp';
  const clean = String(url || '').split('?')[0].toLowerCase();
  if (clean.endsWith('.m3u8')) return 'hls';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg') || clean.endsWith('.png') || clean.includes('snapshot')) {
    return 'jpeg';
  }
  return 'mjpeg';
}

export function createHub({
  storage,
  services: providedServices,
  onRemoteUpdate = () => {},
  onServicesChanged = () => {},
  hasClients = () => true,
  pollIntervalMs = 30_000,
} = {}) {
  let refreshTimer = null;
  let pollTimer = null;
  let stopped = false;
  let pollInFlight = null;
  const pollListeners = new Set();

  const scheduleRefresh = () => {
    if (stopped) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      if (stopped || !hasClients()) return;
      await poll((update) => onRemoteUpdate(update));
    }, 300);
    refreshTimer.unref?.();
  };

  const homeassistant = providedServices?.homeassistant || createHomeAssistantService({ storage, onChange: scheduleRefresh });
  const hue = providedServices?.hue || createHueService({ storage, onChange: scheduleRefresh });
  const ikea = providedServices?.ikea || createIkeaService({ storage, onChange: scheduleRefresh });
  const homebridge = providedServices?.homebridge || createHomebridgeService({ storage, onChange: scheduleRefresh });
  const roborock = providedServices?.roborock || createRoborockService({ storage, onChange: scheduleRefresh });
  const tv = providedServices?.tv || createTVService({ storage, onChange: scheduleRefresh });
  const aqara = providedServices?.aqara || createAqaraService({ storage, onChange: scheduleRefresh });
  const go2rtc = providedServices?.go2rtc || createGo2rtcService({ storage, onChange: scheduleRefresh });
  const computers = providedServices?.computers || createComputersService();
  const consoles = providedServices?.consoles || createConsolesService();
  // Music search/play (Navidrome, Spotify, YouTube, Apple Music): no devices
  // of its own, so it stays out of serviceList/polling; it plays through the
  // linked speaker (HA play_media) or Spotify Connect.
  const music = providedServices?.music || createMusicService({ storage });
  const rtsp = providedServices?.rtsp || createRtspManager();

  const serviceMap = { homeassistant, hue, ikea, homebridge, roborock, tv, aqara, go2rtc, computers, consoles };
  const serviceList = [homeassistant, hue, ikea, homebridge, roborock, tv, aqara, go2rtc, computers, consoles];

  // Plan links: appId -> { kind, service, id, sensor, blinds? }
  let links = new Map();
  // Direct IP cameras (HTTP/HTTPS or RTSP/RTSPS): appId -> url
  let directCameras = new Map();
  // Serial command queue per device key
  const commandQueues = new Map();
  // Commanded state, held against stale readings: a platform cache can
  // keep reporting the old value for a while after a switch, which made
  // a lamp flip back on in the model seconds after switching it off.
  // Until a reading agrees (or 90s pass), the commanded value wins.
  const commanded = new Map(); // appId -> { patch, until }
  const holdCommanded = (appId, reading) => {
    const held = commanded.get(appId);
    if (!held || !reading) return reading;
    if (Date.now() > held.until) { commanded.delete(appId); return reading; }
    const section = reading.light ? 'light' : reading.ac ? 'ac' : null;
    if (!section) return reading;
    const current = reading[section];
    const patch = { ...held.patch };
    for (const key of Object.keys(patch)) if (current[key] === patch[key]) delete patch[key];
    if (!Object.keys(patch).length) { commanded.delete(appId); return reading; }
    return { ...reading, [section]: { ...current, ...patch } };
  };

  async function init() {
    await Promise.all([...serviceList, music].map((s) => s.init?.()));
    if (pollIntervalMs > 0) {
      pollTimer = setInterval(async () => {
        if (stopped || !hasClients() || !hasLinkedActiveDevices()) return;
        await poll((update) => onRemoteUpdate(update));
      }, pollIntervalMs);
      pollTimer.unref?.();
    }
  }

  function setLinks(plan) {
    links = new Map();
    directCameras = new Map();
    const watchByService = {
      homeassistant: new Set(),
      hue: new Set(),
      ikea: new Set(),
      homebridge: new Set(),
      roborock: new Set(),
      tv: new Set(),
      aqara: new Set(),
      go2rtc: new Set(),
      computers: new Set(),
      consoles: new Set(),
    };

    if (plan && typeof plan === 'object') {
      const groups = [
        ['light', 'lights'],
        ['ac', 'acs'],
        ['camera', 'cameras'],
        ['vacuum', 'vacuums'],
        ['tv', 'tvs'],
      ];
      for (const [kind, key] of groups) {
        for (const item of Array.isArray(plan[key]) ? plan[key] : []) {
          if (!item?.id) continue;
          const sensor = item.sensor?.service && item.sensor?.id
            ? { service: item.sensor.service, id: item.sensor.id }
            : null;
          if (kind === 'camera' && typeof item.stream?.url === 'string' && /^(https?|rtsps?):\/\//i.test(item.stream.url.trim())) {
            directCameras.set(item.id, item.stream.url.trim());
          }
          if (item.link?.service && item.link?.id) {
            // A TV can link several systems on the same set (webOS +
            // Chromecast + Apple TV): item.links lists them, link is first.
            const systems = kind === 'tv' && Array.isArray(item.links)
              ? item.links.filter((l) => l?.service && l?.id).map((l) => ({ service: l.service, id: l.id }))
              : null;
            links.set(item.id, { kind, service: item.link.service, id: item.link.id, sensor, systems: systems?.length ? systems : null });
            for (const sys of systems?.length ? systems : [item.link]) {
              if (watchByService[sys.service]) watchByService[sys.service].add(sys.id);
            }
          } else if (sensor && kind === 'ac') {
            links.set(item.id, { kind: 'ac', service: '', id: '', sensor });
          }
          if (sensor && watchByService[sensor.service]) watchByService[sensor.service].add(sensor.id);
        }
      }

      // Smart appliances are furniture (microwave, coffee maker, water
      // heater) with an id and a switch link; unlinked ones are simulated.
      const seenFurnitureIds = new Set();
      for (const rawItem of Array.isArray(plan.furniture) ? plan.furniture : []) {
        if (!rawItem?.id) continue;
        // Same healing as the web config: duplicate ids (two "macbook")
        // get suffixed in plan order so each model keeps its own link.
        let item = rawItem;
        if (seenFurnitureIds.has(item.id)) {
          let n = 2;
          while (seenFurnitureIds.has(`${item.id}${n}`)) n += 1;
          item = { ...item, id: `${item.id}${n}` };
        }
        seenFurnitureIds.add(item.id);
        const speaker = ['nestMini', 'googleHome', 'echoDot', 'echoShow', 'homepod', 'homepodMini', 'soundbar'].includes(item.type);
        if (item.smart !== true && !['macbook', 'pc', 'ps4', 'ps5', 'switch'].includes(item.type) && !speaker) continue;
        if (item.link?.service && item.link?.id) {
          links.set(item.id, { kind: speaker ? 'speaker' : 'appliance', service: item.link.service, id: item.link.id, sensor: null });
          if (watchByService[item.link.service]) watchByService[item.link.service].add(item.link.id);
        }
      }

      // Openings carry contact sensor links that only report the door/window
      // state — one, or two on a double window (link = left, link2 = right) —
      // plus up to two cover links driving its blinds. Any of them may be
      // present on its own; an opening with none is simulated and unlinked.
      // `blinds: 0|1|2` says how many covers count; legacy `blind: true` is 1.
      for (const item of Array.isArray(plan.openings) ? plan.openings : []) {
        if (!item?.id || item.type === 'open' || item.type === 'railing') continue; // passages and railings have no state
        const sensorOf = (link) => (link?.service && link?.id
          ? { service: link.service, id: link.id }
          : null);
        const sensors = [sensorOf(item.link), sensorOf(item.link2)];
        const sensorLink = sensors[0];
        const blindCount = [0, 1, 2].includes(item.blinds)
          ? item.blinds
          : (item.blind === true || item.blindLink ? 1 : 0);
        const coverLink = (link) => (link?.service && link?.id
          ? { service: link.service, id: link.id }
          : null);
        const blinds = [
          blindCount >= 1 ? coverLink(item.blindLink) : null,
          blindCount >= 2 ? coverLink(item.blindLink2) : null,
        ];
        if (!sensors.some(Boolean) && !blinds.some(Boolean)) continue;
        links.set(item.id, {
          kind: 'opening',
          service: sensorLink?.service || '',
          id: sensorLink?.id || '',
          sensor: null,
          sensors,
          blinds,
        });
        for (const sensor of sensors) {
          if (sensor && watchByService[sensor.service]) watchByService[sensor.service].add(sensor.id);
        }
        for (const blind of blinds) {
          if (blind && watchByService[blind.service]) watchByService[blind.service].add(blind.id);
        }
      }
    }

    for (const s of serviceList) {
      s.watch?.(watchByService[s.id] || new Set());
    }
  }

  function hasLinkedActiveDevices() {
    for (const link of links.values()) {
      if (link.id && serviceMap[link.service]?.isConnected()) return true;
      if (link.sensor && serviceMap[link.sensor.service]?.isConnected()) return true;
      if (link.sensors?.some((sensor) => sensor && serviceMap[sensor.service]?.isConnected())) return true;
      if (link.blinds?.some((blind) => blind && serviceMap[blind.service]?.isConnected())) return true;
    }
    return false;
  }

  function servicesInfo() {
    return {
      homeassistant: homeassistant.info(),
      hue: hue.info(),
      ikea: ikea.info(),
      homebridge: homebridge.info(),
      roborock: roborock.info(),
      tv: tv.info(),
      aqara: aqara.info(),
      go2rtc: go2rtc.info(),
      computers: computers.info(),
      consoles: consoles.info(),
      music: music.info(),
    };
  }

  async function allDevices() {
    const devices = [];
    const errors = {};
    await Promise.all(
      serviceList
        .filter((s) => s.isConnected())
        .map(async (s) => {
          try {
            const list = await s.devices();
            devices.push(...list);
          } catch (err) {
            errors[s.id] = err.message;
          }
        }),
    );
    return { devices, errors };
  }

  function buildUpdate(readings) {
    const out = {
      lights: {},
      acs: {},
      features: {},
      cameras: {},
      cameraFeatures: {},
      vacuums: {},
      vacuumFeatures: {},
      tvs: {},
      tvFeatures: {},
      openings: {},
      appliances: {},
      speakers: {},
    };

    for (const [appId, link] of links.entries()) {
      const reading = holdCommanded(appId, link.service ? readings[link.service]?.[link.id] : null);
      if (link.kind === 'tv' && (reading || link.systems)) {
        const sysList = link.systems || [{ service: link.service, id: link.id }];
        const paired = sysList
          .map((sys) => ({ sys, reading: readings[sys.service]?.[sys.id] }))
          .filter((entry) => entry.reading);
        const parts = paired.map((entry) => entry.reading);
        if (parts.length) {
          // Precedence between systems on one set: what is playing beats
          // what is paused, which beats an app on screen, which beats an
          // input (HDMI2) or home screen, which beats merely on. Ties go
          // to the first linked system, so link order is the priority.
          const score = (r) => {
            const tv = r.tv || {};
            if (!tv.on) return 0;
            if (tv.playing === 'playing') return 5;
            if (tv.playing === 'paused') return 4;
            const app = String(tv.app || '').toLowerCase();
            if (app && !/hdmi|antenna|input|home|launcher|live tv/.test(app)) return 3;
            if (app || tv.source) return 2;
            return 1;
          };
          let best = parts.reduce((a, b) => (score(b) > score(a) ? b : a), parts[0]);
          // A manual pick in the sheet beats the precedence rule until
          // the user goes back to automatic.
          const manualIdx = link.manualSystem
            ? sysList.findIndex((sys) => `${sys.service}|${sys.id}` === link.manualSystem) : -1;
          if (manualIdx >= 0 && readings[sysList[manualIdx].service]?.[sysList[manualIdx].id]) {
            best = readings[sysList[manualIdx].service][sysList[manualIdx].id];
          }
          link.activeSystem = paired[parts.indexOf(best)]?.sys || sysList[manualIdx] || null;
          out.tvs[appId] = {
            ...(best.tv || {}),
            on: parts.some((r) => r.tv?.on),
            online: parts.some((r) => r.online !== false),
            systems: sysList.filter((sys) => readings[sys.service]?.[sys.id]).map((sys) => {
              const r = readings[sys.service]?.[sys.id];
              return {
                key: `${sys.service}|${sys.id}`,
                service: sys.service,
                name: r?.name || sys.id,
                app: r?.tv?.app || null,
                playing: r?.tv?.playing || null,
                on: Boolean(r?.tv?.on),
                active: link.activeSystem === sys,
              };
            }),
            manualSystem: manualIdx >= 0 ? link.manualSystem : null,
          };
          const feats = parts.map((r) => r.tvFeatures).filter(Boolean);
          if (feats.length) {
            const base = { ...(best.tvFeatures || feats[0]) };
            const apps = new Map();
            for (const f of feats) for (const a of f.apps || []) apps.set(a.id, a);
            if (apps.size) base.apps = [...apps.values()];
            out.tvFeatures[appId] = base;
          }
        }
      } else if (link.kind === 'camera' && reading) {
        out.cameras[appId] = reading.camera || { online: reading.online !== false };
        if (reading.cameraFeatures) out.cameraFeatures[appId] = reading.cameraFeatures;
      } else if (link.kind === 'vacuum' && reading) {
        out.vacuums[appId] = { ...(reading.vacuum || {}), online: reading.online !== false };
        if (reading.vacuumFeatures) out.vacuumFeatures[appId] = reading.vacuumFeatures;
      } else if (link.kind === 'speaker') {
        // Unknown until its service answers; never a guessed idle.
        out.speakers[appId] = reading?.speaker
          ? { ...reading.speaker, known: reading.online !== false && reading.speaker.known !== false, online: reading.online !== false }
          : { known: false, online: reading ? reading.online !== false : true, playing: null };
      } else if (link.kind === 'appliance' && reading) {
        out.appliances[appId] = {
          on: reading.online !== false && reading.light?.on === true,
          known: reading.online !== false && typeof reading.light?.on === 'boolean',
          online: reading.online !== false,
          // A PlayStation in rest mode says so itself; surface it so the
          // card can tell rest mode from fully off.
          ...(reading.console?.standby ? { standby: true } : {}),
        };
      } else if (link.kind === 'light' && reading?.light && reading.online !== false) {
        out.lights[appId] = reading.light;
      } else if (link.kind === 'ac') {
        const ac = reading && reading.online !== false && reading.ac ? { ...reading.ac } : {};
        if (link.sensor) {
          const sensorTemp = readings[link.sensor.service]?.[link.sensor.id]?.temperature;
          if (typeof sensorTemp === 'number') ac.roomTemp = sensorTemp;
        }
        if (Object.keys(ac).length) out.acs[appId] = ac;
        if (reading?.features) out.features[appId] = reading.features;
      } else if (link.kind === 'opening') {
        // Merge the contact sensor and the blind cover into one entry. Either
        // side may be missing (unlinked, or its service has not answered yet in
        // a partial poll), so only report what a reading actually said.
        const entry = {};
        if (reading) {
          entry.online = reading.online !== false;
          if (entry.online && typeof reading.contact?.open === 'boolean') {
            entry.open = reading.contact.open;
            entry.known = true;
          } else {
            entry.known = false;
          }
        }
        // The second pane's sensor reports under the same names suffixed 2,
        // with the same honesty: unavailable or silent means unknown.
        const sensor2 = link.sensors?.[1];
        if (sensor2) {
          const reading2 = readings[sensor2.service]?.[sensor2.id];
          if (reading2) {
            entry.online2 = reading2.online !== false;
            if (entry.online2 && typeof reading2.contact?.open === 'boolean') {
              entry.open2 = reading2.contact.open;
              entry.known2 = true;
            } else {
              entry.known2 = false;
            }
          } else if (readings[sensor2.service]) {
            entry.known2 = false;
          }
        }
        // Each cover reports under its own fields: blind/blindKnown/moving/
        // blindOnline for the first, the same names suffixed 2 for the second.
        (link.blinds || []).forEach((blind, index) => {
          const blindReading = blind ? readings[blind.service]?.[blind.id] : null;
          if (!blindReading) return;
          const suffix = index === 1 ? '2' : '';
          entry[`blindOnline${suffix}`] = blindReading.online !== false;
          if (!link.id && entry.online === undefined) entry.online = entry[`blindOnline${suffix}`];
          if (entry[`blindOnline${suffix}`] && typeof blindReading.blind?.blind === 'number') {
            entry[`blind${suffix}`] = blindReading.blind.blind;
            entry[`blindKnown${suffix}`] = true;
          } else {
            entry[`blindKnown${suffix}`] = false;
          }
          if (typeof blindReading.blind?.moving === 'boolean') {
            entry[`moving${suffix}`] = blindReading.blind.moving;
          }
          if (blindReading.blind?.dir) entry[`blindDir${suffix}`] = blindReading.blind.dir;
        });
        if (Object.keys(entry).length) out.openings[appId] = entry;
      }
    }

    return out;
  }

  function hasUpdateEntries(update) {
    return Object.values(update).some((entries) => Object.keys(entries).length > 0);
  }

  // Poll every needed service in parallel, but report each service as soon as
  // it answers: one slow integration must not hold back the state of the rest.
  // Concurrent callers (several clients opening at once, the interval timer,
  // a change notification) share the in-flight poll instead of stampeding
  // the integrations; every listener still receives every partial update.
  function poll(onPartial) {
    if (typeof onPartial === 'function') pollListeners.add(onPartial);
    if (pollInFlight) return pollInFlight;

    pollInFlight = (async () => {
      try {
        const neededByService = new Map();
        for (const link of links.values()) {
          if (link.id && serviceMap[link.service]?.isConnected()) {
            if (!neededByService.has(link.service)) neededByService.set(link.service, new Set());
            neededByService.get(link.service).add(link.id);
          }
          if (link.sensor && serviceMap[link.sensor.service]?.isConnected()) {
            if (!neededByService.has(link.sensor.service)) neededByService.set(link.sensor.service, new Set());
            neededByService.get(link.sensor.service).add(link.sensor.id);
          }
          for (const sensor of link.sensors || []) {
            if (sensor && serviceMap[sensor.service]?.isConnected()) {
              if (!neededByService.has(sensor.service)) neededByService.set(sensor.service, new Set());
              neededByService.get(sensor.service).add(sensor.id);
            }
          }
          for (const sys of link.systems || []) {
            if (serviceMap[sys.service]?.isConnected()) {
              if (!neededByService.has(sys.service)) neededByService.set(sys.service, new Set());
              neededByService.get(sys.service).add(sys.id);
            }
          }
          for (const blind of link.blinds || []) {
            if (blind && serviceMap[blind.service]?.isConnected()) {
              if (!neededByService.has(blind.service)) neededByService.set(blind.service, new Set());
              neededByService.get(blind.service).add(blind.id);
            }
          }
        }
        if (!neededByService.size) return null;

        const readings = {};
        let answered = false;
        await Promise.all(
          [...neededByService.entries()].map(async ([serviceId, ids]) => {
            try {
              readings[serviceId] = await serviceMap[serviceId].read(ids);
              answered = true;
              const partial = buildUpdate(readings);
              if (hasUpdateEntries(partial)) {
                for (const listener of [...pollListeners]) {
                  try { listener(partial); } catch { /* a listener must not break the poll */ }
                }
              }
            } catch { /* keep previous state for this service */ }
          }),
        );
        if (!answered) return null;
        return buildUpdate(readings);
      } finally {
        pollInFlight = null;
        pollListeners.clear();
      }
    })();
    return pollInFlight;
  }

  async function command(message) {
    const appId = message?.id;
    let link = appId ? links.get(appId) : null;

    // Blinds are the one part of an opening the UI drives; doors and windows
    // are state-only, so a blind command goes to the cover link, if any.
    if (message?.kind === 'blind') {
      const blind = link?.blinds?.[message.patch?.index === 1 ? 1 : 0];
      if (!blind) return { ok: true }; // simulated blind
      const svc = serviceMap[blind.service];
      if (!svc || !svc.isConnected()) {
        return { error: `${svc?.title || blind.service} is not connected` };
      }
      const queueKey = `${blind.service}:${blind.id}`;
      const prev = commandQueues.get(queueKey) || Promise.resolve();
      const run = prev.catch(() => {}).then(async () => {
        try {
          await svc.send('blind', blind.id, message.patch || {}, message.state || {});
          return { ok: true };
        } catch (err) {
          scheduleRefresh();
          return { error: err.message };
        }
      });
      commandQueues.set(queueKey, run);
      return run;
    }
    if (!link || !link.id) return { ok: true }; // simulated device
    // Picking which system to show is bridge state, not a device command.
    if (link.kind === 'tv' && message.patch && 'system' in message.patch) {
      link.manualSystem = message.patch.system || null;
      scheduleRefresh();
      return { ok: true };
    }
    if (link.kind === 'tv' && link.systems?.length) {
      const target = link.activeSystem || link.systems[0];
      link = { ...link, service: target.service, id: target.id };
    }
    const svc = serviceMap[link.service];
    if (!svc || !svc.isConnected()) {
      return { error: `${svc?.title || link.service} is not connected` };
    }

    const queueKey = `${link.service}:${link.id}`;
    const prev = commandQueues.get(queueKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      try {
        await svc.send(link.kind === 'appliance' ? 'light' : link.kind, link.id, message.patch || {}, message.state || {});
        if (message.patch && Object.keys(message.patch).length) {
          commanded.set(appId, { patch: { ...message.patch }, until: Date.now() + 90_000 });
        }
        return { ok: true };
      } catch (err) {
        scheduleRefresh();
        return { error: err.message };
      }
    });
    commandQueues.set(queueKey, run);
    return run;
  }

  async function cameraSnapshot(appId) {
    const directUrl = directCameras.get(appId);
    const link = links.get(appId);
    if (directUrl && (isRtspUrl(directUrl) || link?.service === 'aqara' || !link?.id)) {
      if (isRtspUrl(directUrl)) return rtsp.snapshot(directUrl);
      const res = await fetch(directUrl, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`Camera answered ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    }
    if (link && link.kind === 'camera' && link.id) {
      const svc = serviceMap[link.service];
      if (!svc || !svc.isConnected()) throw new Error(`Connect ${svc?.title || link.service} to see this camera`);
      if (!svc.cameraSnapshot) throw new Error(`${svc.title} cameras do not support snapshots`);
      return svc.cameraSnapshot(link.id);
    }
    if (directUrl) {
      if (isRtspUrl(directUrl)) return rtsp.snapshot(directUrl);
      const res = await fetch(directUrl, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`Camera answered ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    }
    throw new Error('This camera is not linked to a connected platform');
  }

  async function cameraStream(appId) {
    const directUrl = directCameras.get(appId);
    if (directUrl) {
      const kind = streamKindFromUrl(directUrl);
      if (kind === 'rtsp') {
        return {
          kind: 'rtsp',
          url: `/api/camera/proxy/${encodeURIComponent(appId)}`,
          snapshotUrl: `/api/camera/snapshot/${encodeURIComponent(appId)}`,
          rawUrl: directUrl,
        };
      }
      return {
        kind,
        url: kind === 'hls'
          ? `/api/camera/hls/${encodeURIComponent(appId)}?url=${encodeURIComponent(directUrl)}`
          : `/api/camera/proxy/${encodeURIComponent(appId)}`,
        rawUrl: directUrl,
      };
    }
    const link = links.get(appId);
    if (link && link.kind === 'camera' && link.id) {
      const svc = serviceMap[link.service];
      if (!svc?.isConnected() || !svc.cameraStream) return null;
      const stream = await svc.cameraStream(link.id);
      if (!stream?.url && !stream?.hlsUrl) return null;
      const out = {
        kind: stream.kind,
        url: stream.url
          ? (stream.kind === 'hls'
            ? `/api/camera/hls/${encodeURIComponent(appId)}?url=${encodeURIComponent(stream.url)}`
            : `/api/camera/proxy/${encodeURIComponent(appId)}`)
          : null,
        rawUrl: stream.url || null,
        headers: stream.headers || {},
      };
      if (stream.hlsUrl) {
        out.hlsUrl = `/api/camera/hls/${encodeURIComponent(appId)}?url=${encodeURIComponent(stream.hlsUrl)}`;
        out.rawHlsUrl = stream.hlsUrl;
      }
      return out;
    }
    return null;
  }

  async function streamRtsp(appId, res) {
    const directUrl = directCameras.get(appId);
    if (!directUrl || !isRtspUrl(directUrl)) {
      throw new Error('RTSP camera stream not found');
    }
    await rtsp.streamMjpeg(directUrl, res);
  }

  async function discover(service) {
    if (service === 'hue' && hue.discover) return hue.discover();
    if (service === 'ikea' && ikea.discover) return ikea.discover();
    if (service === 'tv' && tv.discover) return tv.discover();
    if (service === 'go2rtc' && go2rtc.discover) return go2rtc.discover();
    return [];
  }

  async function connectHomeAssistant(payload) {
    await homeassistant.connect(payload);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
    return servicesInfo();
  }

  async function pairHue(payload) {
    try {
      await hue.pair(payload);
      onServicesChanged(servicesInfo());
      scheduleRefresh();
      return servicesInfo();
    } catch (err) {
      if (err.code === 'BUTTON_NOT_PRESSED') return { waiting: true };
      throw err;
    }
  }

  async function pairIkea(payload) {
    try {
      await ikea.pair(payload);
      onServicesChanged(servicesInfo());
      scheduleRefresh();
      return servicesInfo();
    } catch (err) {
      if (err.code === 'BUTTON_NOT_PRESSED') return { waiting: true };
      throw err;
    }
  }

  async function connectHomebridge(payload) {
    try {
      await homebridge.connect(payload);
      onServicesChanged(servicesInfo());
      scheduleRefresh();
      return servicesInfo();
    } catch (err) {
      if (err.code === 'CODE_REQUIRED') return { needsCode: true };
      throw err;
    }
  }

  async function requestRoborockCode(payload) {
    await roborock.requestCode(payload);
    return { ok: true };
  }

  async function connectRoborock(payload) {
    await roborock.connect(payload);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
    return servicesInfo();
  }

  async function pairTV(payload) {
    await tv.pair(payload);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
    return servicesInfo();
  }

  async function tvCode(payload) {
    await tv.finishPairing(payload);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
    return servicesInfo();
  }

  async function tvSkip() {
    await tv.skipPairing();
    onServicesChanged(servicesInfo());
    scheduleRefresh();
    return servicesInfo();
  }

  async function tvCancel() {
    tv.cancelPairing();
    onServicesChanged(servicesInfo());
    return servicesInfo();
  }

  async function removeTV(id) {
    await tv.remove(id);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
    return servicesInfo();
  }

  async function requestAqaraCode(payload) {
    await aqara.requestCode(payload);
    return { ok: true };
  }

  function aqaraAuthorizeUrl(payload) {
    return aqara.authorizeUrl(payload);
  }

  async function connectAqara(payload) {
    await aqara.connect(payload);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
    return servicesInfo();
  }

  async function connectGo2rtc(payload) {
    await go2rtc.connect(payload);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
    return servicesInfo();
  }

  async function addGo2rtcStream(payload) {
    const out = await go2rtc.addStream(payload);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
    return out;
  }

  async function go2rtcHomekitExports() {
    return go2rtc.homekitExports();
  }

  async function setGo2rtcHomekitExport(payload) {
    const out = await go2rtc.setHomekitExport(payload);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
    return out;
  }

  async function connectMusic(provider, fields) {
    await music.connect(provider, fields);
    onServicesChanged(servicesInfo());
    return servicesInfo();
  }

  async function disconnectMusic(provider) {
    await music.disconnect(provider);
    onServicesChanged(servicesInfo());
    return servicesInfo();
  }

  function musicInfo() {
    return music.info();
  }

  function musicSearch(provider, query) {
    return music.search(provider, query);
  }

  function musicAuthorizeUrl(clientId, redirectUri) {
    return { url: music.authorizeUrl(clientId, redirectUri) };
  }

  // Play a search result on a linked speaker: Spotify goes through Connect
  // (matched by speaker name), Navidrome/YouTube hand the speaker a URL via
  // HA play_media. Apple Music cannot play on a speaker from here.
  async function musicPlay(appId, { provider, track, speakerName } = {}) {
    if (provider === 'apple') {
      throw new Error('Apple Music can be searched, but not played on a speaker from House Control: MusicKit only plays in the browser. Use AirPlay from the Music app.');
    }
    if (provider === 'spotify') {
      const uri = String(track || '').startsWith('spotify:') ? track : `spotify:track:${track}`;
      const out = await music.spotifyPlay(speakerName, uri);
      scheduleRefresh();
      return out;
    }
    const link = links.get(appId);
    if (!link || link.kind !== 'speaker' || !link.id) {
      throw new Error('Link this speaker to a real device first (editor → Real device).');
    }
    const target = music.playUrl(provider, track);
    if (!target) throw new Error(`Unknown music provider: ${provider}`);
    const svc = serviceMap[link.service];
    if (!svc || !svc.isConnected()) {
      throw new Error(`${svc?.title || link.service} is not connected`);
    }
    await svc.send('speaker', link.id, { playMedia: target }, {});
    scheduleRefresh();
    return { ok: true };
  }

  async function disconnect(service) {
    if (service === 'music') {
      await music.disconnect();
      onServicesChanged(servicesInfo());
      return servicesInfo();
    }
    if (serviceMap[service]) {
      await serviceMap[service].disconnect();
      onServicesChanged(servicesInfo());
    }
    return servicesInfo();
  }

  function directCameraUrl(appId) {
    return directCameras.get(appId) || null;
  }

  function cameraLink(appId) {
    const link = links.get(appId);
    return link && link.kind === 'camera' && link.id ? link : null;
  }

  function getService(id) {
    return serviceMap[id] || null;
  }

  async function reload(plan) {
    await Promise.all([...serviceList, music].map((s) => s.init?.()));
    if (plan !== undefined) setLinks(plan);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
  }

  function dispose() {
    stopped = true;
    clearTimeout(refreshTimer);
    clearInterval(pollTimer);
    rtsp.dispose?.();
    for (const s of serviceList) s.dispose?.();
  }

  return {
    init,
    reload,
    setLinks,
    servicesInfo,
    allDevices,
    poll,
    command,
    cameraSnapshot,
    cameraStream,
    streamRtsp,
    directCameraUrl,
    cameraLink,
    getService,
    discover,
    connectHomeAssistant,
    pairHue,
    pairIkea,
    connectHomebridge,
    requestRoborockCode,
    connectRoborock,
    requestAqaraCode,
    aqaraAuthorizeUrl,
    connectAqara,
    connectGo2rtc,
    addGo2rtcStream,
    go2rtcHomekitExports,
    setGo2rtcHomekitExport,
    pairTV,
    tvCode,
    tvSkip,
    tvCancel,
    removeTV,
    disconnect,
    connectMusic,
    disconnectMusic,
    musicInfo,
    musicSearch,
    musicAuthorizeUrl,
    musicPlay,
    scheduleRefresh,
    dispose,
  };
}
