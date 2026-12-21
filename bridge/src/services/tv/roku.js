import {
  TVVocabulary,
  baseUrl,
  kindTitle,
  parseXmlElements,
  sendWakeOnLAN,
  tvFetch,
  tvGet,
  wolPacket,
} from './common.js';

// Roku players and Roku TVs via External Control Protocol (HTTP on port 8060, no pairing).

export const ROKU_KEYS = {
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  ok: 'Select',
  back: 'Back',
  home: 'Home',
  info: 'Info',
  menu: 'Info',
  playpause: 'Play',
  play: 'Play',
  pause: 'Play',
  rewind: 'Rev',
  forward: 'Fwd',
  next: 'Fwd',
  previous: 'Rev',
  volumeUp: 'VolumeUp',
  volumeDown: 'VolumeDown',
  mute: 'VolumeMute',
  channelUp: 'ChannelUp',
  channelDown: 'ChannelDown',
  power: 'Power',
};

export function parseRokuDeviceInfo(data) {
  const elements = parseXmlElements(data);
  if (!elements || elements[0]?.name !== 'device-info') return null;
  const out = {};
  for (const el of elements) {
    if (el.depth === 1) out[el.name] = el.text;
  }
  return out;
}

export async function fetchRokuDeviceInfo(host, port = 8060, timeout = 4000) {
  const { data, status } = await tvFetch(`${baseUrl(host, port)}/query/device-info`, { timeout });
  const info = status === 200 ? parseRokuDeviceInfo(data) : null;
  if (!info) throw new Error(`No Roku answered at ${host}`);
  return info;
}

export function rokuName(info) {
  if (!info) return null;
  for (const key of ['user-device-name', 'friendly-device-name', 'default-device-name', 'model-name']) {
    if (info[key]) return info[key];
  }
  return null;
}

export function parseRokuActiveApp(data) {
  const elements = parseXmlElements(data);
  const app = elements?.find((el) => el.name === 'app');
  if (!app) return null;
  return { id: app.attributes.id || null, name: app.text };
}

export function parseRokuApps(data) {
  const elements = parseXmlElements(data) || [];
  const out = [];
  for (const el of elements) {
    if (el.name === 'app' && el.attributes.id) {
      out.push({ id: el.attributes.id, name: el.text, type: el.attributes.type || 'appl' });
    }
  }
  return out;
}

export function parseRokuPlaying(data) {
  const elements = parseXmlElements(data);
  const player = elements?.find((el) => el.name === 'player');
  const state = player?.attributes?.state;
  if (!state) return null;
  switch (state) {
    case 'play':
    case 'buffer':
    case 'startup':
    case 'open':
      return 'playing';
    case 'pause':
      return 'paused';
    case 'close':
    case 'stop':
    case 'none':
      return 'idle';
    default:
      return null;
  }
}

export function rokuPathPart(text) {
  return encodeURIComponent(String(text)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export async function probeRoku(record) {
  const info = await fetchRokuDeviceInfo(record.host, record.port || 8060, 4000);
  const out = { ...record };
  if (!out.name || out.name === kindTitle('roku')) {
    const name = rokuName(info);
    if (name) out.name = name;
  }
  out.model = info['model-name'] || out.model || null;
  out.maker = info['vendor-name'] || 'Roku';
  for (const key of ['ethernet-mac', 'wifi-mac']) {
    const mac = info[key];
    if (mac && wolPacket(mac) && mac !== '00:00:00:00:00:00') {
      out.mac = out.mac || mac;
      break;
    }
  }
  return out;
}

export function createRokuDriver(record) {
  let apps = null;
  let sources = null;
  let isTV = false;
  let playing = null;
  const port = record.port || 8060;
  const base = baseUrl(record.host, port);

  async function post(path) {
    const { status } = await tvFetch(`${base}${path}`, { method: 'POST', body: Buffer.alloc(0), timeout: 4000 });
    if (status === 403) {
      throw new Error('The Roku refuses remote control: turn on Settings › System › Advanced system settings › Control by mobile apps');
    }
    if (status < 200 || status >= 300) {
      throw new Error(`The Roku turned the command down (${status})`);
    }
  }

  async function press(key) {
    await post(`/keypress/${key}`);
  }

  const driver = {
    onChange: null,

    async read() {
      const info = await fetchRokuDeviceInfo(record.host, port, 3000);
      isTV = info['is-tv'] === 'true';
      const on = (info['power-mode'] || 'PowerOn') === 'PowerOn';
      const tv = { on };
      if (on) {
        const activeData = await tvGet(`${base}/query/active-app`, 3000);
        const app = activeData ? parseRokuActiveApp(activeData) : null;
        if (app) {
          if (app.id) {
            tv.appId = app.id;
            tv.app = app.name;
            if (app.id.startsWith('tvinput.')) tv.source = app.id;
          } else {
            tv.app = 'Home';
          }
        }
        const mediaData = await tvGet(`${base}/query/media-player`, 3000);
        if (mediaData) {
          playing = parseRokuPlaying(mediaData);
          if (playing) tv.playing = playing;
        }
      }
      if (apps === null) {
        const appsData = await tvGet(`${base}/query/apps`, 3000);
        if (appsData) {
          const all = parseRokuApps(appsData);
          apps = all.filter((a) => a.type !== 'tvin').map((a) => ({ id: a.id, name: a.name }));
          sources = all.filter((a) => a.type === 'tvin').map((a) => ({ id: a.id, name: a.name }));
        }
      }
      let keys = TVVocabulary.keys.filter((k) => ROKU_KEYS[k] !== undefined);
      if (!isTV) keys = keys.filter((k) => k !== 'channelUp' && k !== 'channelDown');
      const features = { power: true, volume: 'steps', mute: false, keys, text: true };
      if (apps) features.apps = apps;
      if (isTV && sources && sources.length) features.sources = sources;
      return { tv, tvFeatures: features };
    },

    async send(patch) {
      if (typeof patch.on === 'boolean') {
        if (patch.on && record.mac) sendWakeOnLAN(record.mac, record.host).catch(() => {});
        await press(patch.on ? 'PowerOn' : 'PowerOff');
      }
      if (patch.volume !== undefined && patch.volume !== null) {
        throw new Error('A Roku takes volume up and down only');
      }
      if (patch.muted !== undefined && patch.muted !== null) {
        await press('VolumeMute');
      }
      if (typeof patch.key === 'string') {
        const code = ROKU_KEYS[patch.key];
        if (!code) throw new Error(`A Roku has no ${patch.key} key`);
        if (patch.key === 'play' && playing === 'playing') return;
        if (patch.key === 'pause' && playing !== 'playing') return;
        await press(code);
        if (code === 'Play') playing = playing === 'playing' ? 'paused' : 'playing';
      }
      if (typeof patch.app === 'string' && patch.app) {
        await post(`/launch/${rokuPathPart(patch.app)}`);
      }
      if (typeof patch.source === 'string' && patch.source) {
        await post(`/launch/${rokuPathPart(patch.source)}`);
      }
      if (typeof patch.text === 'string') {
        for (const ch of patch.text) {
          await press(`Lit_${rokuPathPart(ch)}`);
        }
      }
    },

    watch() {},
    close() {},
  };

  return driver;
}
