import {
  TVVocabulary,
  asNumber,
  baseUrl,
  kindTitle,
  openTVWebSocket,
  safeJson,
  wolPacket,
} from './common.js';

// LG webOS TVs over SSAP (WebSocket on 3001 TLS or 3000 WS) + pointer input socket.

export const LG_BUTTONS = {
  up: 'UP',
  down: 'DOWN',
  left: 'LEFT',
  right: 'RIGHT',
  ok: 'ENTER',
  back: 'BACK',
  home: 'HOME',
  menu: 'MENU',
  info: 'INFO',
  guide: 'GUIDE',
  settings: 'QMENU',
  mute: 'MUTE',
  0: '0',
  1: '1',
  2: '2',
  3: '3',
  4: '4',
  5: '5',
  6: '6',
  7: '7',
  8: '8',
  9: '9',
};

export const LG_REQUESTS = {
  play: 'ssap://media.controls/play',
  pause: 'ssap://media.controls/pause',
  stop: 'ssap://media.controls/stop',
  rewind: 'ssap://media.controls/rewind',
  forward: 'ssap://media.controls/fastForward',
  channelUp: 'ssap://tv/channelUp',
  channelDown: 'ssap://tv/channelDown',
  volumeUp: 'ssap://audio/volumeUp',
  volumeDown: 'ssap://audio/volumeDown',
};

export const LG_KEYS = TVVocabulary.keys.filter(
  (k) => LG_BUTTONS[k] !== undefined || LG_REQUESTS[k] !== undefined || k === 'playpause' || k === 'power',
);

export function lgButtonMessage(name) {
  return `type:button\nname:${name}\n\n`;
}

export function parseLGVolume(payload) {
  if (!payload || typeof payload !== 'object') return { volume: null, muted: null };
  const status = payload.volumeStatus && typeof payload.volumeStatus === 'object' ? payload.volumeStatus : payload;
  const num = asNumber(status.volume);
  const volume = num !== null ? Math.round(Math.max(0, Math.min(100, num))) : null;
  let muted = null;
  if (typeof status.muteStatus === 'boolean') muted = status.muteStatus;
  else if (typeof status.muted === 'boolean') muted = status.muted;
  else if (typeof status.mute === 'boolean') muted = status.mute;
  return { volume, muted };
}

export function isLGPowerOn(state) {
  return !['Power Off', 'Suspend', 'Active Standby'].includes(state);
}

export function parseLGMacAddress(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const ordered = [payload.wiredInfo, payload.wifiInfo].filter((i) => i && typeof i === 'object');
  const connected = ordered.find((i) => i.state === 'connected');
  const list = connected ? [connected, ...ordered] : ordered;
  for (const iface of list) {
    const mac = iface.macAddress;
    if (typeof mac === 'string' && wolPacket(mac) && mac !== '00:00:00:00:00:00') return mac;
  }
  return null;
}

export function parseLGLaunchPoints(payload) {
  const list = Array.isArray(payload?.launchPoints) ? payload.launchPoints : [];
  const out = [];
  for (const point of list) {
    if (typeof point?.id === 'string') {
      out.push({ id: point.id, name: typeof point.title === 'string' ? point.title : TVVocabulary.appName(point.id) });
    }
  }
  return out;
}

export function parseLGInputs(payload) {
  const list = Array.isArray(payload?.devices) ? payload.devices : [];
  const out = [];
  for (const device of list) {
    if (typeof device?.id === 'string') {
      out.push({
        id: device.id,
        name: typeof device.label === 'string' ? device.label : device.id,
        appId: typeof device.appId === 'string' ? device.appId : null,
      });
    }
  }
  return out;
}

export function lgRegistrationPayload(clientKey = null, signed = true) {
  const signature = 'eyJhbGdvcml0aG0iOiJSU0EtU0hBMjU2Iiwia2V5SWQiOiJ0ZXN0LXNpZ25pbmctY2VydCIsInNpZ25hdHVyZVZlcnNpb24iOjF9'
    + '.hrVRgjCwXVvE2OOSpDZ58hR+59aFNwYDyjQgKk3auukd7pcegmE2CzPCa0bJ0ZsRAcKkCTJrWo5iDzNhMBWRyaMOv5zWSrthlf7G128q'
    + 'vIlpMT0YNY+n/FaOHE73uLrS/g7swl3/qH/BGFG2Hu4RlL48eb3lLKqTt2xKHdCs6Cd4RMfJPYnzgvI4BNrFUKsjkcu+WD4OO2A27Pq1n'
    + '50cMchmcaXadJhGrOqH5YmHdOCj5NSHzJYrsW0HPlpuAx/ECMeIZYDh6RMqaFM2DXzdKX9NmmyqzJ3o/0lkk/N97gfVRLW5hA29yeAwaCV'
    + 'iZNCP8iC9aO0q9fQojoa7NQnAtw==';
  const permissions = [
    'LAUNCH', 'LAUNCH_WEBAPP', 'APP_TO_APP', 'CLOSE', 'TEST_OPEN', 'TEST_PROTECTED', 'CONTROL_AUDIO',
    'CONTROL_DISPLAY', 'CONTROL_INPUT_JOYSTICK', 'CONTROL_INPUT_MEDIA_RECORDING', 'CONTROL_INPUT_MEDIA_PLAYBACK',
    'CONTROL_INPUT_TV', 'CONTROL_POWER', 'CONTROL_TV_SCREEN', 'READ_APP_STATUS', 'READ_CURRENT_CHANNEL',
    'READ_INPUT_DEVICE_LIST', 'READ_NETWORK_STATE', 'READ_RUNNING_APPS', 'READ_TV_CHANNEL_LIST',
    'WRITE_NOTIFICATION_TOAST', 'READ_POWER_STATE', 'READ_COUNTRY_INFO', 'CONTROL_INPUT_TEXT',
    'CONTROL_MOUSE_AND_KEYBOARD', 'READ_INSTALLED_APPS', 'READ_SETTINGS',
  ];
  const signedPermissions = [
    'TEST_SECURE', 'CONTROL_INPUT_TEXT', 'CONTROL_MOUSE_AND_KEYBOARD', 'READ_INSTALLED_APPS', 'READ_LGE_SDX',
    'READ_NOTIFICATIONS', 'SEARCH', 'WRITE_SETTINGS', 'WRITE_NOTIFICATION_ALERT', 'CONTROL_POWER',
    'READ_CURRENT_CHANNEL', 'READ_RUNNING_APPS', 'READ_UPDATE_INFO', 'UPDATE_FROM_REMOTE_APP',
    'READ_LGE_TV_INPUT_EVENTS', 'READ_TV_CURRENT_TIME',
  ];
  const manifest = { appVersion: '1.1', manifestVersion: 1 };
  if (signed) {
    manifest.permissions = permissions;
    manifest.signatures = [{ signature, signatureVersion: 1 }];
    manifest.signed = {
      appId: 'com.lge.test',
      created: '20140509',
      localizedAppNames: { '': 'LG Remote App', 'ko-KR': '리모컨 앱', 'zxx-XX': 'ЛГ Rэмotэ AПП' },
      localizedVendorNames: { '': 'LG Electronics' },
      permissions: signedPermissions,
      serial: '2f930e2d2cfe083771f68e4fe7bb07',
      vendorId: 'com.lge',
    };
  } else {
    manifest.permissions = [...new Set([...permissions, ...signedPermissions])].sort();
  }
  const payload = { forcePairing: false, pairingType: 'PROMPT', manifest };
  if (clientKey) payload['client-key'] = clientKey;
  return payload;
}

export function parseLGPayload(answer) {
  const payload = answer?.payload && typeof answer.payload === 'object' ? answer.payload : {};
  if (answer?.type === 'error') {
    throw new Error(`The LG TV said: ${answer.error || 'error'}`);
  }
  if (payload.returnValue === false) {
    throw new Error(`The LG TV said: ${payload.errorText || 'it could not'}`);
  }
  return payload;
}

class LGConnection {
  constructor(socket) {
    this.socket = socket;
    this.waiters = new Map();
    this.early = new Map();
    this.listeners = new Map();
    this.nextId = 1;
    this.isOpen = true;
    this.onClose = null;
    this._read();
  }

  static async open(host) {
    let failure = new Error('The LG TV did not answer');
    for (const url of [baseUrl(host, 3001, 'wss'), baseUrl(host, 3000, 'ws')]) {
      try {
        const socket = await openTVWebSocket(url, 4000);
        return new LGConnection(socket);
      } catch (err) {
        failure = err;
      }
    }
    throw failure;
  }

  async _read() {
    try {
      while (this.isOpen) {
        const text = await this.socket.receive();
        const message = safeJson(text);
        if (message) this._handle(message);
      }
    } catch {
      this._lost();
    }
  }

  _handle(message) {
    const id = message.id !== undefined && message.id !== null ? String(message.id) : null;
    if (!id) return;
    const listener = this.listeners.get(id);
    if (listener) {
      listener(message.payload && typeof message.payload === 'object' ? message.payload : {});
      return;
    }
    const waiter = this.waiters.get(id);
    if (waiter) {
      this.waiters.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    if (this.early.size > 16) this.early.clear();
    this.early.set(id, message);
  }

  _lost() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this._failWaiters();
    this.onClose?.();
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.socket.close();
    this._failWaiters();
  }

  _failWaiters() {
    const err = new Error('The connection to the LG TV closed');
    for (const [, w] of this.waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.waiters.clear();
  }

  _makeId(prefix) {
    const id = `${prefix}_${this.nextId}`;
    this.nextId += 1;
    return id;
  }

  _next(id, message, timeoutMs) {
    if (!this.isOpen) return Promise.reject(new Error('The connection to the LG TV closed'));
    if (message === null && this.early.has(id)) {
      const ready = this.early.get(id);
      this.early.delete(id);
      return Promise.resolve(ready);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.waiters.has(id)) return;
        this.waiters.delete(id);
        reject(new Error('The LG TV did not answer'));
      }, timeoutMs);
      timer.unref?.();
      this.waiters.set(id, { resolve, reject, timer });
      if (message !== null) {
        this.socket.send(JSON.stringify(message)).catch((err) => {
          const w = this.waiters.get(id);
          if (w) {
            this.waiters.delete(id);
            clearTimeout(w.timer);
            w.reject(err);
          }
        });
      }
    });
  }

  async request(uri, payload = {}, timeoutMs = 4000) {
    const id = this._makeId('request');
    const answer = await this._next(id, { type: 'request', id, uri, payload }, timeoutMs);
    return parseLGPayload(answer);
  }

  async subscribe(uri, id, handler) {
    this.listeners.set(id, handler);
    await this.socket.send(JSON.stringify({ type: 'subscribe', id, uri, payload: {} }));
  }

  unsubscribe(uri, id) {
    if (!this.listeners.delete(id) || !this.isOpen) return;
    this.socket.send(JSON.stringify({ type: 'unsubscribe', id, uri })).catch(() => {});
  }

  async register(clientKey, promptTimeoutMs) {
    try { await this.request('ssap://system/getSystemInfo', {}, 2000); } catch { /* ignore */ }
    let failure = 'The LG TV turned House Control down';
    for (const signed of [true, false]) {
      const id = this._makeId('register');
      let answer = await this._next(
        id,
        { type: 'register', id, payload: lgRegistrationPayload(clientKey, signed) },
        6000,
      );
      if (answer.type === 'response' && answer.payload?.pairingType === 'PROMPT') {
        try {
          answer = await this._next(id, null, promptTimeoutMs);
        } catch {
          throw new Error(
            clientKey ? 'The LG TV no longer knows House Control: pair it again'
              : 'Nobody allowed House Control on the TV in time',
          );
        }
      }
      if (answer.type === 'registered') {
        const key = (typeof answer.payload?.['client-key'] === 'string' && answer.payload['client-key']) || clientKey;
        if (!key) throw new Error('The LG TV gave no key');
        return key;
      }
      if (answer.type === 'error') {
        failure = `The LG TV said: ${answer.error || 'no'}`;
        continue;
      }
      failure = 'The LG TV answered something unexpected';
    }
    throw new Error(failure);
  }
}

export async function pairLG(record) {
  const out = { ...record, maker: 'LG', secrets: { ...(record.secrets || {}) } };
  const conn = await LGConnection.open(record.host);
  try {
    out.secrets.clientKey = await conn.register(null, 60000);
    try {
      const info = await conn.request('ssap://com.webos.service.connectionmanager/getinfo');
      out.mac = parseLGMacAddress(info) || out.mac || null;
    } catch { /* ignore */ }
    try {
      const system = await conn.request('ssap://system/getSystemInfo');
      if (typeof system.modelName === 'string' && system.modelName) out.model = system.modelName;
    } catch {
      try {
        const sw = await conn.request('ssap://com.webos.service.update/getCurrentSWInformation');
        const model = sw.product_name || sw.model_name;
        if (typeof model === 'string' && model) out.model = model;
      } catch { /* ignore */ }
    }
    if (!out.name || out.name === kindTitle('lg')) {
      out.name = out.model ? `LG ${out.model}` : 'LG TV';
    }
    return out;
  } finally {
    conn.close();
  }
}

export function createLGDriver(record, save = () => {}) {
  let connection = null;
  let pointer = null;
  let launchPoints = null;
  let inputs = null;
  let watching = false;
  let closed = false;
  let reconnectTimer = null;
  let loadingLists = false;
  let paused = false;

  const driver = { onChange: null };

  function features() {
    const out = { power: Boolean(record.mac), volume: 'level', mute: true, keys: LG_KEYS, text: true };
    if (launchPoints) out.apps = launchPoints;
    if (inputs && inputs.length) out.sources = inputs.map((i) => ({ id: i.id, name: i.name }));
    return out;
  }

  function dropPointer() {
    pointer?.close();
    pointer = null;
  }

  function reconnectLater() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (closed || !watching) return;
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (closed || !watching || connection) return;
      try { await open(); } catch { reconnectLater(); }
    }, 10000);
    reconnectTimer.unref?.();
  }

  async function subscribe(conn) {
    const heard = new Set();
    for (const [uri, id] of [
      ['ssap://audio/getVolume', 'watch_volume'],
      ['ssap://com.webos.applicationManager/getForegroundAppInfo', 'watch_app'],
    ]) {
      try {
        await conn.subscribe(uri, id, () => {
          if (!heard.has(id)) { heard.add(id); return; }
          driver.onChange?.();
        });
      } catch { /* ignore */ }
    }
  }

  async function open() {
    if (connection?.isOpen) return connection;
    connection?.close();
    connection = null;
    const key = record.secrets?.clientKey;
    if (!key) throw new Error('Pair this LG TV again');
    const fresh = await LGConnection.open(record.host);
    try {
      const kept = await fresh.register(key, 8000);
      if (kept !== key) {
        record.secrets = { ...(record.secrets || {}), clientKey: kept };
        save(record);
      }
    } catch (err) {
      fresh.close();
      throw err;
    }
    fresh.onClose = () => {
      if (connection !== fresh) return;
      connection = null;
      dropPointer();
      if (watching && !closed) reconnectLater();
    };
    connection = fresh;
    if (watching) await subscribe(fresh);
    return fresh;
  }

  async function withConnection(work) {
    const reused = Boolean(connection?.isOpen);
    try {
      return await work(await open());
    } catch (err) {
      if (!reused || closed || connection?.isOpen) throw err;
      return await work(await open());
    }
  }

  function loadLists(conn) {
    if ((launchPoints !== null && inputs !== null) || loadingLists) return;
    loadingLists = true;
    (async () => {
      try {
        const lp = await conn.request('ssap://com.webos.applicationManager/listLaunchPoints', {}, 8000);
        launchPoints = parseLGLaunchPoints(lp);
      } catch { /* ignore */ }
      try {
        const inp = await conn.request('ssap://tv/getExternalInputList');
        inputs = parseLGInputs(inp);
      } catch { /* ignore */ }
      loadingLists = false;
      if (launchPoints !== null && !closed) driver.onChange?.();
    })();
  }

  async function drainPointer(ws) {
    try {
      while (!closed && ws.isOpen) await ws.receive();
    } catch {
      if (pointer === ws) pointer = null;
    }
  }

  async function pointerSocket() {
    if (pointer?.isOpen) return pointer;
    dropPointer();
    const answer = await withConnection((c) => c.request('ssap://com.webos.service.networkinput/getPointerInputSocket'));
    if (typeof answer.socketPath !== 'string' || !answer.socketPath) {
      throw new Error('The LG TV gave no remote-control socket');
    }
    const ws = await openTVWebSocket(answer.socketPath, 4000);
    pointer = ws;
    drainPointer(ws);
    return ws;
  }

  async function button(name) {
    const reused = Boolean(pointer?.isOpen);
    try {
      const ws = await pointerSocket();
      await ws.send(lgButtonMessage(name));
    } catch (err) {
      dropPointer();
      if (!reused || closed) throw err;
      const ws = await pointerSocket();
      await ws.send(lgButtonMessage(name));
    }
  }

  async function press(key) {
    if (key === 'power') {
      await withConnection((c) => c.request('ssap://system/turnOff'));
    } else if (key === 'playpause') {
      await press(paused ? 'play' : 'pause');
    } else if (LG_REQUESTS[key]) {
      await withConnection((c) => c.request(LG_REQUESTS[key]));
      if (key === 'play') paused = false;
      if (key === 'pause') paused = true;
    } else if (LG_BUTTONS[key]) {
      await button(LG_BUTTONS[key]);
    } else {
      throw new Error(`An LG TV has no ${key} key`);
    }
  }

  driver.read = async () => withConnection(async (conn) => {
    const tv = { on: true };
    try {
      const power = await conn.request('ssap://com.webos.service.tvpower/power/getPowerState', {}, 2000);
      if (typeof power.state === 'string') tv.on = isLGPowerOn(power.state);
    } catch { /* assume on */ }
    if (!tv.on) return { tv, tvFeatures: features() };
    try {
      const answer = await conn.request('ssap://audio/getVolume');
      const { volume, muted } = parseLGVolume(answer);
      if (volume !== null) tv.volume = volume;
      if (muted !== null) tv.muted = muted;
    } catch { /* ignore */ }
    loadLists(conn);
    try {
      const answer = await conn.request('ssap://com.webos.applicationManager/getForegroundAppInfo');
      const appId = answer.appId;
      if (typeof appId === 'string' && appId) {
        tv.appId = appId;
        tv.app = launchPoints?.find((p) => p.id === appId)?.name
          || inputs?.find((i) => i.appId === appId)?.name
          || TVVocabulary.appName(appId);
        const input = inputs?.find((i) => i.appId === appId);
        if (input) tv.source = input.id;
      }
    } catch { /* ignore */ }
    return { tv, tvFeatures: features() };
  });

  driver.send = async (patch) => {
    if (typeof patch.on === 'boolean') {
      if (patch.on) {
        try {
          const power = await withConnection((c) => c.request('ssap://com.webos.service.tvpower/power/getPowerState', {}, 2000));
          if (power.state === 'Screen Off') {
            await withConnection((c) => c.request('ssap://com.webos.service.tvpower/power/turnOnScreen'));
          }
        } catch { /* ignore */ }
      } else {
        await withConnection((c) => c.request('ssap://system/turnOff'));
      }
    }
    const level = asNumber(patch.volume);
    if (level !== null) {
      const volume = Math.round(Math.max(0, Math.min(100, level)));
      await withConnection((c) => c.request('ssap://audio/setVolume', { volume }));
    }
    if (typeof patch.muted === 'boolean') {
      await withConnection((c) => c.request('ssap://audio/setMute', { mute: patch.muted }));
    }
    if (typeof patch.key === 'string') {
      await press(patch.key);
    }
    if (typeof patch.app === 'string' && patch.app) {
      await withConnection((c) => c.request('ssap://system.launcher/launch', { id: patch.app }));
    }
    if (typeof patch.source === 'string' && patch.source) {
      await withConnection((c) => c.request('ssap://tv/switchInput', { inputId: patch.source }));
    }
    if (typeof patch.text === 'string' && patch.text) {
      await withConnection((c) => c.request('ssap://com.webos.service.ime/insertText', { text: patch.text, replace: 0 }));
    }
  };

  driver.watch = (on) => {
    if (on === watching) return;
    watching = on;
    if (on) {
      if (connection?.isOpen) subscribe(connection);
      else open().catch(() => reconnectLater());
    } else {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      connection?.unsubscribe('ssap://audio/getVolume', 'watch_volume');
      connection?.unsubscribe('ssap://com.webos.applicationManager/getForegroundAppInfo', 'watch_app');
    }
  };

  driver.close = () => {
    closed = true;
    watching = false;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    dropPointer();
    connection?.close();
    connection = null;
  };

  return driver;
}
