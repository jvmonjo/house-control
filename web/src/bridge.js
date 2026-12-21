// Thin bridge to the native shell (macOS menu bar app or iPhone app) or the Docker WebSocket
// bridge (PWA). In a plain browser preview every call is a no-op, so the same bundle runs under
// `vite dev` too.

const nativeHandler = window.webkit?.messageHandlers?.house;

export const isNativeShell = Boolean(nativeHandler);
export const isBridge = !isNativeShell && window.__HOUSE_BOOT__?.bridge === true;
export const isNative = isNativeShell || isBridge;
export const bridgeUser = isBridge ? window.__HOUSE_BOOT__?.user || null : null;
export const bridgePermissions = isBridge ? window.__HOUSE_BOOT__?.permissions || null : null;

function detectBridgePlatform() {
  if (typeof matchMedia === 'function' && matchMedia('(max-width: 768px), (pointer: coarse)').matches) {
    return 'ios';
  }
  return 'web';
}

// 'ios' inside the iPhone app (or with ?platform=ios in a browser, or on mobile/touch PWA).
export const platform = window.__HOUSE_BOOT__?.platform
  || new URLSearchParams(location.search).get('platform')
  || (isNativeShell ? 'macos' : isBridge ? detectBridgePlatform() : 'web');
export const isPhone = platform === 'ios';
export const hasAppleHomeCameraLiveView = isNativeShell && isPhone && window.__HOUSE_BOOT__?.appleHomeCameraLiveView === true;
// 'pad' on an iPad (or ?idiom=pad in a browser, or a tablet-sized touch PWA).
const explicitIdiom = window.__HOUSE_BOOT__?.device || new URLSearchParams(location.search).get('idiom');
export const isPad = isPhone && (
  explicitIdiom === 'pad'
  || (!explicitIdiom && isBridge && Math.min(window.innerWidth, window.innerHeight) >= 600)
);

// Native / bridge -> JS entry points are attached here by main.js.
export const incoming = (window.house = window.house || {});

// Request/response on top of the one-way message channel.
let nextId = 1;
const pending = new Map();

// WebSocket transport when running against the Docker bridge.
let ws = null;
let wsRetryDelay = 1000;
let wsRetryTimer = 0;
const wsQueue = [];

function emitBridgeStatus(status) {
  window.dispatchEvent(new CustomEvent('house:bridge-status', { detail: { status } }));
}

function sendWsMessage(msg) {
  const text = JSON.stringify(msg);
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(text);
  } else {
    wsQueue.push(text);
  }
}

function connectWs() {
  if (!isBridge || window.__HOUSE_BOOT__?.authRequired) return;
  clearTimeout(wsRetryTimer);
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/ws`;
  const socket = new WebSocket(url);
  ws = socket;

  socket.addEventListener('open', () => {
    if (ws !== socket) return;
    wsRetryDelay = 1000;
    while (wsQueue.length) socket.send(wsQueue.shift());
    emitBridgeStatus('connected');
  });

  socket.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(String(event.data)); } catch { return; }
    if (msg.reply != null) {
      incoming.reply(msg.reply, msg.result);
    } else if (msg.event && typeof incoming[msg.event] === 'function') {
      incoming[msg.event](msg.data);
    }
  });

  socket.addEventListener('close', (ev) => {
    if (ws !== socket) return;
    ws = null;
    if (ev.code === 4001) {
      location.reload();
      return;
    }
    emitBridgeStatus('reconnecting');
    wsRetryTimer = setTimeout(connectWs, wsRetryDelay);
    wsRetryDelay = Math.min(wsRetryDelay * 1.6, 15_000);
  });

  socket.addEventListener('error', () => {
    // close handler performs reconnection
  });
}

if (isBridge && !window.__HOUSE_BOOT__?.authRequired) {
  connectWs();
}

export function post(type, payload = {}) {
  if (isNativeShell) {
    nativeHandler.postMessage({ type, ...payload });
    return;
  }
  if (!isBridge) return;
  if (type === 'openEditor') {
    const qs = new URLSearchParams({ mode: 'editor' });
    if (payload.section) qs.set('section', payload.section);
    location.href = `./?${qs.toString()}`;
    return;
  }
  if (type === 'openAccount') {
    location.href = './?mode=account';
    return;
  }
  if (type === 'selectPlan' && payload.plan) {
    if (bridgePermissions?.planWrite) sendWsMessage({ type, ...payload });
    const url = new URL(location.href);
    url.searchParams.delete('mode');
    url.searchParams.delete('section');
    url.searchParams.set('plan', payload.plan);
    setTimeout(() => { location.href = url.toString(); }, 80);
    return;
  }
  if (type === 'close') {
    const mode = new URLSearchParams(location.search).get('mode');
    if (mode === 'editor' || mode === 'account') {
      location.href = './';
    }
    return;
  }
  sendWsMessage({ type, ...payload });
}

// A tap you can feel, on the iPhone only: 'tick' for a step of a slider, 'light' /
// 'medium' for a switch or a scene, 'error' when a device refuses a change.
export function haptic(kind = 'light') {
  if (isPhone && isNativeShell) post('haptic', { kind });
}

export function call(type, payload = {}) {
  if (isNativeShell) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      nativeHandler.postMessage({ type, callId: id, ...payload });
    });
  }
  if (isBridge) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      sendWsMessage({ type, callId: id, ...payload });
    });
  }
  return Promise.reject(new Error('Only available inside the app'));
}

incoming.reply = (id, result) => {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  if (result && result.error) p.reject(Object.assign(new Error(result.error), { detail: result }));
  else p.resolve(result);
};
