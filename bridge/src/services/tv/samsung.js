import {
  TVVocabulary,
  asNumber,
  baseUrl,
  kindTitle,
  openTVWebSocket,
  parseXmlValues,
  safeJson,
  tvFetch,
  tvGet,
  wolPacket,
} from './common.js';

// Samsung Tizen TVs (2016+): remote WebSocket on 8002 (TLS) or 8001 (WS),
// device info REST API on 8001/8002, and UPnP RenderingControl volume on 9197.

const CLIENT_NAME = 'House Control';

export const SAMSUNG_KEYS = {
  up: 'KEY_UP',
  down: 'KEY_DOWN',
  left: 'KEY_LEFT',
  right: 'KEY_RIGHT',
  ok: 'KEY_ENTER',
  back: 'KEY_RETURN',
  home: 'KEY_HOME',
  menu: 'KEY_MENU',
  info: 'KEY_INFO',
  guide: 'KEY_GUIDE',
  settings: 'KEY_MENU',
  input: 'KEY_SOURCE',
  playpause: 'KEY_PLAY',
  play: 'KEY_PLAY',
  pause: 'KEY_PAUSE',
  stop: 'KEY_STOP',
  next: 'KEY_FF_',
  previous: 'KEY_REWIND_',
  rewind: 'KEY_REWIND',
  forward: 'KEY_FF',
  volumeUp: 'KEY_VOLUP',
  volumeDown: 'KEY_VOLDOWN',
  mute: 'KEY_MUTE',
  channelUp: 'KEY_CHUP',
  channelDown: 'KEY_CHDOWN',
  power: 'KEY_POWER',
  0: 'KEY_0',
  1: 'KEY_1',
  2: 'KEY_2',
  3: 'KEY_3',
  4: 'KEY_4',
  5: 'KEY_5',
  6: 'KEY_6',
  7: 'KEY_7',
  8: 'KEY_8',
  9: 'KEY_9',
};

export const SAMSUNG_APPS = [
  ['YouTube', '111299001912'],
  ['Netflix', '3201907018807'],
  ['Prime Video', '3201910019365'],
  ['Disney+', '3201901017640'],
  ['Apple TV', '3201807016597'],
  ['Spotify', '3201606009684'],
  ['Plex', '3201512006963'],
].map(([name, id]) => ({ id, name }));

export function samsungSocketURLs(host, token = null) {
  // Keep raw base64 padding ("==") just like Samsung's own remote apps.
  const name = `name=${Buffer.from(CLIENT_NAME, 'utf8').toString('base64')}`;
  const path = '/api/v2/channels/samsung.remote.control?';
  let secure = `${baseUrl(host, 8002, 'wss')}${path}${name}`;
  if (token) secure += `&token=${encodeURIComponent(String(token))}`;
  return [secure, `${baseUrl(host, 8001, 'ws')}${path}${name}`];
}

export function samsungKeyMessage(code) {
  return JSON.stringify({
    method: 'ms.remote.control',
    params: { Cmd: 'Click', DataOfCmd: code, Option: 'false', TypeOfRemote: 'SendRemoteKey' },
  });
}

export function samsungTextMessage(text) {
  return JSON.stringify({
    method: 'ms.remote.control',
    params: {
      Cmd: Buffer.from(String(text), 'utf8').toString('base64'),
      DataOfCmd: 'base64',
      TypeOfRemote: 'SendInputString',
    },
  });
}

export function samsungLaunchMessage(appId) {
  return JSON.stringify({
    method: 'ms.channel.emit',
    params: {
      event: 'ed.apps.launch',
      to: 'host',
      data: { appId, action_type: 'DEEP_LINK' },
    },
  });
}

export function parseSamsungEvent(message) {
  if (!message || typeof message !== 'object') return { type: 'other' };
  switch (message.event) {
    case 'ms.channel.connect': {
      const raw = message.data?.token;
      const token = raw !== undefined && raw !== null ? String(raw) : null;
      return { type: 'connected', token };
    }
    case 'ms.channel.unauthorized':
      return { type: 'refused' };
    case 'ms.channel.timeOut':
      return { type: 'timedOut' };
    default:
      return { type: 'other' };
  }
}

export function parseSamsungInfo(data) {
  const json = safeJson(data);
  const device = json?.device;
  if (!device || typeof device !== 'object') return null;
  const type = String(device.type || json.type || '');
  if (!type.includes('Samsung') && device.OS !== 'Tizen') return null;
  let name = typeof device.name === 'string' ? device.name : (typeof json.name === 'string' ? json.name : null);
  if (name && name.startsWith('[TV] ')) name = name.slice(5);
  const rawMac = typeof device.wifiMac === 'string' ? device.wifiMac : null;
  const mac = rawMac && wolPacket(rawMac) ? rawMac : null;
  const power = typeof device.PowerState === 'string' ? device.PowerState.toLowerCase() : null;
  return {
    name: name || null,
    model: typeof device.modelName === 'string' ? device.modelName : null,
    mac,
    power,
  };
}

export async function fetchSamsungInfo(host, timeout = 4000) {
  for (const base of [baseUrl(host, 8001, 'http'), baseUrl(host, 8002, 'https')]) {
    const data = await tvGet(`${base}/api/v2/`, timeout);
    const info = data ? parseSamsungInfo(data) : null;
    if (info) return info;
  }
  throw new Error(`No Samsung TV answered at ${host}`);
}

export function samsungSoap(action, args = '') {
  return Buffer.from(
    '<?xml version="1.0" encoding="utf-8"?>'
    + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
    + `<s:Body><u:${action} xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1">`
    + `<InstanceID>0</InstanceID>${args}</u:${action}></s:Body></s:Envelope>`,
    'utf8',
  );
}

async function connectSamsung(host, token, waitMs = 10000) {
  let failure = new Error('The Samsung TV did not answer');
  for (const url of samsungSocketURLs(host, token)) {
    let socket;
    try {
      socket = await openTVWebSocket(url, 4000);
    } catch (err) {
      failure = err;
      continue;
    }
    const started = Date.now();
    const timer = setTimeout(() => socket.close(), waitMs);
    timer.unref?.();
    try {
      while (true) {
        const text = await socket.receive();
        const message = safeJson(text);
        if (!message) continue;
        const ev = parseSamsungEvent(message);
        if (ev.type === 'connected') {
          clearTimeout(timer);
          return { socket, token: ev.token };
        }
        if (ev.type === 'refused') {
          clearTimeout(timer);
          socket.close();
          const err = new Error('The TV did not allow House Control. Allow it under Settings › General › External Device Manager › Device Connection Manager, then pair again.');
          err.fatal = true;
          throw err;
        }
        if (ev.type === 'timedOut') {
          clearTimeout(timer);
          socket.close();
          const err = new Error('Nobody allowed House Control on the TV in time');
          err.fatal = true;
          throw err;
        }
      }
    } catch (err) {
      clearTimeout(timer);
      socket.close();
      if (err.fatal) throw err;
      if (Date.now() - started >= waitMs - 500) {
        throw new Error('Nobody allowed House Control on the TV in time');
      }
      failure = err;
    }
  }
  throw failure;
}

export async function pairSamsung(record) {
  const out = { ...record, maker: 'Samsung', secrets: { ...(record.secrets || {}) } };
  try {
    const info = await fetchSamsungInfo(record.host, 4000);
    if (!out.name || out.name === kindTitle('samsung')) {
      if (info.name) out.name = info.name;
    }
    out.model = info.model || out.model || null;
    out.mac = info.mac || out.mac || null;
  } catch { /* ignore */ }
  const { socket, token } = await connectSamsung(record.host, null, 30000);
  socket.close();
  if (token) out.secrets.token = token;
  return out;
}

export function createSamsungDriver(record, save = () => {}) {
  let socket = null;
  let upnpWorks = false;
  let paused = false;
  let closed = false;

  async function drain(ws) {
    try {
      while (!closed && ws.isOpen) {
        await ws.receive();
      }
    } catch {
      if (socket === ws) socket = null;
    }
  }

  async function open() {
    if (socket?.isOpen) return socket;
    socket?.close();
    socket = null;
    const res = await connectSamsung(record.host, record.secrets?.token || null, 10000);
    if (res.token && res.token !== record.secrets?.token) {
      record.secrets = { ...(record.secrets || {}), token: res.token };
      save(record);
    }
    socket = res.socket;
    drain(socket);
    return socket;
  }

  async function post(text) {
    const reused = Boolean(socket?.isOpen);
    try {
      const ws = await open();
      await ws.send(text);
    } catch (err) {
      socket?.close();
      socket = null;
      if (!reused || closed) throw err;
      const ws = await open();
      await ws.send(text);
    }
  }

  async function press(code) {
    await post(samsungKeyMessage(code));
  }

  async function upnp(action, args) {
    const { data, status } = await tvFetch(
      `${baseUrl(record.host, 9197)}/upnp/control/RenderingControl1`,
      {
        method: 'POST',
        body: samsungSoap(action, args),
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          SOAPACTION: `"urn:schemas-upnp-org:service:RenderingControl:1#${action}"`,
        },
        timeout: 2000,
      },
    );
    if (status !== 200) throw new Error(`The TV's UPnP turned ${action} down (${status})`);
    return parseXmlValues(data);
  }

  return {
    onChange: null,

    async read() {
      const info = await fetchSamsungInfo(record.host, 3000);
      const on = info.power === null || info.power === 'on';
      const tv = { on };
      if (on) {
        try {
          const answer = await upnp('GetVolume', '<Channel>Master</Channel>');
          const vol = answer.CurrentVolume !== undefined ? Number.parseInt(answer.CurrentVolume, 10) : Number.NaN;
          if (Number.isFinite(vol)) {
            upnpWorks = true;
            tv.volume = Math.max(0, Math.min(100, vol));
            try {
              const mute = await upnp('GetMute', '<Channel>Master</Channel>');
              if (mute.CurrentMute !== undefined) {
                tv.muted = mute.CurrentMute === '1' || mute.CurrentMute.toLowerCase() === 'true';
              }
            } catch { /* ignore */ }
          } else {
            upnpWorks = false;
          }
        } catch {
          upnpWorks = false;
        }
      }
      const keys = TVVocabulary.keys.filter((k) => SAMSUNG_KEYS[k] !== undefined);
      const features = {
        power: Boolean(record.mac),
        volume: upnpWorks ? 'level' : 'steps',
        mute: true,
        keys,
        apps: SAMSUNG_APPS,
        text: true,
      };
      return { tv, tvFeatures: features };
    },

    async send(patch) {
      if (typeof patch.on === 'boolean') {
        let info = null;
        try { info = await fetchSamsungInfo(record.host, 2000); } catch { /* ignore */ }
        if (patch.on) {
          if (info?.power === 'standby') await press('KEY_POWER');
        } else if (info && (info.power === null || info.power === 'on')) {
          await press('KEY_POWER');
        }
      }
      const level = asNumber(patch.volume);
      if (level !== null) {
        const volume = Math.round(Math.max(0, Math.min(100, level)));
        try {
          await upnp('SetVolume', `<Channel>Master</Channel><DesiredVolume>${volume}</DesiredVolume>`);
        } catch {
          throw new Error('This TV takes volume up and down only');
        }
      }
      if (typeof patch.muted === 'boolean') {
        try {
          await upnp('SetMute', `<Channel>Master</Channel><DesiredMute>${patch.muted ? 1 : 0}</DesiredMute>`);
        } catch {
          await press('KEY_MUTE');
        }
      }
      if (typeof patch.key === 'string') {
        let code = SAMSUNG_KEYS[patch.key];
        if (!code) throw new Error(`A Samsung TV has no ${patch.key} key`);
        if (patch.key === 'playpause') code = paused ? 'KEY_PLAY' : 'KEY_PAUSE';
        await press(code);
        if (code === 'KEY_PLAY') paused = false;
        if (code === 'KEY_PAUSE') paused = true;
      }
      if (typeof patch.app === 'string' && patch.app) {
        const path = `/api/v2/applications/${encodeURIComponent(patch.app)}`;
        let ok = false;
        try {
          const res = await tvFetch(`${baseUrl(record.host, 8001)}${path}`, {
            method: 'POST',
            body: Buffer.alloc(0),
            timeout: 3000,
          });
          ok = res.status >= 200 && res.status < 300;
        } catch { /* fallback to WS launch */ }
        if (!ok) await post(samsungLaunchMessage(patch.app));
      }
      if (typeof patch.text === 'string' && patch.text) {
        await post(samsungTextMessage(patch.text));
      }
    },

    watch() {},

    close() {
      closed = true;
      socket?.close();
      socket = null;
    },
  };
}
