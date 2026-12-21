import { createHomeAssistantService } from './services/homeassistant.js';
import { createHueService } from './services/hue.js';
import { createHomebridgeService } from './services/homebridge.js';
import { createRoborockService } from './services/roborock.js';
import { createTVService } from './services/tv.js';

function streamKindFromUrl(url) {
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

  const scheduleRefresh = () => {
    if (stopped) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      if (stopped || !hasClients()) return;
      const update = await poll();
      if (update) onRemoteUpdate(update);
    }, 300);
  };

  const homeassistant = providedServices?.homeassistant || createHomeAssistantService({ storage, onChange: scheduleRefresh });
  const hue = providedServices?.hue || createHueService({ storage, onChange: scheduleRefresh });
  const homebridge = providedServices?.homebridge || createHomebridgeService({ storage, onChange: scheduleRefresh });
  const roborock = providedServices?.roborock || createRoborockService({ storage, onChange: scheduleRefresh });
  const tv = providedServices?.tv || createTVService({ storage, onChange: scheduleRefresh });

  const serviceMap = { homeassistant, hue, homebridge, roborock, tv };
  const serviceList = [homeassistant, hue, homebridge, roborock, tv];

  // Plan links: appId -> { kind, service, id, sensor }
  let links = new Map();
  // Direct IP cameras: appId -> url
  let directCameras = new Map();
  // Serial command queue per device key
  const commandQueues = new Map();

  async function init() {
    await Promise.all(serviceList.map((s) => s.init?.()));
    if (pollIntervalMs > 0) {
      pollTimer = setInterval(async () => {
        if (stopped || !hasClients() || !hasLinkedActiveDevices()) return;
        const update = await poll();
        if (update) onRemoteUpdate(update);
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
      homebridge: new Set(),
      roborock: new Set(),
      tv: new Set(),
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
          if (kind === 'camera' && typeof item.stream?.url === 'string' && /^https?:\/\//i.test(item.stream.url.trim())) {
            directCameras.set(item.id, item.stream.url.trim());
          }
          if (item.link?.service && item.link?.id) {
            links.set(item.id, { kind, service: item.link.service, id: item.link.id, sensor });
            if (watchByService[item.link.service]) watchByService[item.link.service].add(item.link.id);
          } else if (sensor && kind === 'ac') {
            links.set(item.id, { kind: 'ac', service: '', id: '', sensor });
          }
          if (sensor && watchByService[sensor.service]) watchByService[sensor.service].add(sensor.id);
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
    }
    return false;
  }

  function servicesInfo() {
    return {
      homeassistant: homeassistant.info(),
      hue: hue.info(),
      homebridge: homebridge.info(),
      roborock: roborock.info(),
      tv: tv.info(),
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

  async function poll() {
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
    }
    if (!neededByService.size) return null;

    const readings = {};
    let answered = false;
    await Promise.all(
      [...neededByService.entries()].map(async ([serviceId, ids]) => {
        try {
          readings[serviceId] = await serviceMap[serviceId].read(ids);
          answered = true;
        } catch { /* keep previous state for this service */ }
      }),
    );
    if (!answered) return null;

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
    };

    for (const [appId, link] of links.entries()) {
      const reading = link.service ? readings[link.service]?.[link.id] : null;
      if (link.kind === 'tv' && reading) {
        out.tvs[appId] = { ...(reading.tv || {}), online: reading.online !== false };
        if (reading.tvFeatures) out.tvFeatures[appId] = reading.tvFeatures;
      } else if (link.kind === 'camera' && reading) {
        out.cameras[appId] = reading.camera || { online: reading.online !== false };
        if (reading.cameraFeatures) out.cameraFeatures[appId] = reading.cameraFeatures;
      } else if (link.kind === 'vacuum' && reading) {
        out.vacuums[appId] = { ...(reading.vacuum || {}), online: reading.online !== false };
        if (reading.vacuumFeatures) out.vacuumFeatures[appId] = reading.vacuumFeatures;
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
      }
    }

    return out;
  }

  async function command(message) {
    const appId = message?.id;
    const link = appId ? links.get(appId) : null;
    if (!link || !link.id) return { ok: true }; // simulated device
    const svc = serviceMap[link.service];
    if (!svc || !svc.isConnected()) {
      return { error: `${svc?.title || link.service} is not connected` };
    }

    const queueKey = `${link.service}:${link.id}`;
    const prev = commandQueues.get(queueKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      try {
        await svc.send(link.kind, link.id, message.patch || {}, message.state || {});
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
    const link = links.get(appId);
    if (link && link.kind === 'camera' && link.id) {
      const svc = serviceMap[link.service];
      if (!svc || !svc.isConnected()) throw new Error(`Connect ${svc?.title || link.service} to see this camera`);
      if (!svc.cameraSnapshot) throw new Error(`${svc.title} cameras do not support snapshots`);
      return svc.cameraSnapshot(link.id);
    }
    const directUrl = directCameras.get(appId);
    if (directUrl) {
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
      if (!stream?.url) return null;
      return {
        kind: stream.kind,
        url: stream.kind === 'hls'
          ? `/api/camera/hls/${encodeURIComponent(appId)}?url=${encodeURIComponent(stream.url)}`
          : `/api/camera/proxy/${encodeURIComponent(appId)}`,
        rawUrl: stream.url,
        headers: stream.headers || {},
      };
    }
    return null;
  }

  async function discover(service) {
    if (service === 'hue' && hue.discover) return hue.discover();
    if (service === 'tv' && tv.discover) return tv.discover();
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

  async function disconnect(service) {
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
    await Promise.all(serviceList.map((s) => s.init?.()));
    if (plan !== undefined) setLinks(plan);
    onServicesChanged(servicesInfo());
    scheduleRefresh();
  }

  function dispose() {
    stopped = true;
    clearTimeout(refreshTimer);
    clearInterval(pollTimer);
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
    directCameraUrl,
    cameraLink,
    getService,
    discover,
    connectHomeAssistant,
    pairHue,
    connectHomebridge,
    requestRoborockCode,
    connectRoborock,
    pairTV,
    tvCode,
    tvSkip,
    tvCancel,
    removeTV,
    disconnect,
    scheduleRefresh,
    dispose,
  };
}
