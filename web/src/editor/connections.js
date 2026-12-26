// The editor's "Connections": the smart home platforms House Control can link the plan's
// lamps, ACs and robot vacuums to (Smart Life, Home Assistant, Philips Hue, Homebridge, Roborock,
// Apple Home), the screens that connect each one, and the pickers that link a plan item to one of
// their devices.
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { isNative, call } from '../bridge.js';
import { SERVICES, linkOf, streamOf } from '../config.js';
import { t, tn, lang, locale } from '../i18n.js';
import { tvBrand } from '../tv-brands.js';

const ORDER = ['smartlife', 'homeassistant', 'hue', 'ikea', 'homebridge', 'aqara', 'go2rtc', 'roborock', 'tv', 'music', 'computers', 'consoles', 'homekit'];
const LOOK = {
  smartlife: { icon: 'plug', tint: '#ff7a3d', blurb: t('Tuya, Smart Life and the many brands built on them') },
  homeassistant: { icon: 'homeassistant', tint: '#18bcf2', blurb: t('Everything it runs: Zigbee, Matter, Nest, Xiaomi, Sonoff…') },
  hue: { icon: 'bulb', tint: '#c38bff', blurb: t('A Hue Bridge on this network. No account needed') },
  ikea: { icon: 'bulb', tint: '#ffdb00', blurb: t('IKEA lights, blinds and sensors through a DIRIGERA hub, no Home Assistant needed') },
  homebridge: { icon: 'homebridge', tint: '#8f6bff', blurb: t('Every accessory its plugins bring: Govee, Xiaomi, Nest, Sonoff…') },
  aqara: { icon: 'bridge', tint: '#2dd4bf', blurb: t('Aqara lights, switches, thermostats, sensors and cameras via Aqara Open Cloud') },
  go2rtc: { icon: 'cctv', tint: '#f59e0b', blurb: t('RTSP, ONVIF and HomeKit cameras (Aqara G2H, G3, E1, G4, G5 Pro…) via go2rtc') },
  roborock: { icon: 'vacuum', tint: '#3ec7a0', blurb: t('Roborock robot vacuums, through your Roborock app account') },
  tv: { icon: 'tv', tint: '#ff5a7a', blurb: t('Android TV, Apple TV, Samsung, LG, Roku and Chromecast, straight over your Wi-Fi') },
  computers: { icon: 'tv', tint: '#7dd3fc', blurb: t('Macs and PCs found on this network, by presence only') },
  consoles: { icon: 'gamepad', tint: '#a78bfa', blurb: t('PlayStation found on this network; Switch by manual address, presence only') },
  music: { icon: 'music', tint: '#1db954', blurb: t('Search and play on your speakers: Navidrome, Spotify, YouTube, Apple Music') },
  homekit: { icon: 'home', tint: '#ffb340', blurb: t('HomeKit and Matter accessories, through your iPhone') },
};
const KIND_TITLES = {
  light: t('Lights and plugs'), ac: t('Air conditioners'), camera: t('Cameras'), vacuum: t('Robot vacuums'), tv: t('TVs'), sensor: t('Temperature sensors'), contact: t('Door and window sensors'), blind: t('Blinds and covers'), computer: t('Computers'), speaker: t('Speakers'), console: t('Game consoles'),
};
// What a lamp can do, as the note after linking one names it.
const CAPABILITY_LABEL = { brightness: t('brightness'), temp: t('white temperature'), color: t('colour') };

export function createConnections({ rerender, toast, usedBy, onOpen }) {
  const boot = window.__HOUSE_BOOT__ || {};
  const state = {
    info: boot.services || {},
    devices: null,
    errors: {},
    loading: false,
    found: {},       // service -> discovered servers / bridges
    scanning: {},
    pairing: null,   // { host, until } while waiting for the Hue button
  };

  // The platforms this app offers: the native side lists them (the iPhone's App Store
  // edition has no Smart Life). A plain browser shows them all.
  const offered = () => (isNative && boot.services ? ORDER.filter((id) => id in state.info) : ORDER);
  const connected = (id) => Boolean(state.info[id]?.connected);
  const anyConnected = () => offered().some(connected);
  const devicesOf = (id) => (state.devices || []).filter((d) => d.service === id);

  async function refreshInfo() {
    if (!isNative) return;
    try { state.info = await call('services.info'); } catch { /* keep what we had */ }
  }

  async function load({ quiet = false } = {}) {
    if (!isNative || !anyConnected()) { state.devices = null; rerender(); return; }
    state.loading = true;
    if (!quiet) rerender();
    try {
      const r = await call('devices.all');
      state.devices = r.devices;
      state.errors = r.errors || {};
    } catch (e) {
      state.errors = { all: e.message };
    }
    state.loading = false;
    rerender();
  }

  // The Mac pushes this when the paired iPhone sent its Apple Home devices.
  window.house = window.house || {};
  window.house.servicesChanged = (info) => { state.info = info; load({ quiet: true }); };

  /* ---------- sidebar ---------- */

  function sidebarRow(active, select) {
    const n = offered().filter(connected).length;
    return h(`button.row.tuya-row${active ? '.active' : ''}`, { onclick: select },
      icon('link', 15), h('span.row-name', t('Connections')),
      h(`span.pill${n ? '.on' : ''}`, n ? tn(n, '{n} connected', '{n} connected') : t('Demo mode')));
  }

  /* ---------- overview ---------- */

  function tile(id, size = 34) {
    return h('span.svc-tile', { vars: { '--tint': LOOK[id].tint, '--size': `${size}px` } }, icon(LOOK[id].icon, Math.round(size * 0.52), 2));
  }

  function statusText(id) {
    const info = state.info[id] || {};
    if (id === 'homekit' && info.remote) {
      if (!info.connected) return t('Set up on your iPhone');
      return info.from ? tn(info.count, '{n} device from {device}', '{n} devices from {device}', { device: info.from })
        : tn(info.count, '{n} device from your iPhone', '{n} devices from your iPhone');
    }
    if (!info.connected) return t('Not connected');
    if ((id === 'homebridge' && info.expired) || (id === 'roborock' && info.needsSignIn) || (id === 'aqara' && info.needsSignIn)) return t('Sign in again');
    const count = devicesOf(id).length;
    if (id === 'tv') return tn(info.tvs?.length || 0, '{n} TV paired', '{n} TVs paired');
    if (id === 'music') {
      const names = { navidrome: 'Navidrome', spotify: 'Spotify', youtube: 'YouTube', apple: 'Apple Music' };
      const on = Object.entries(info.providers || {}).filter(([, v]) => v.configured).map(([k]) => names[k]);
      return on.length ? on.join(' · ') : t('Not connected');
    }
    if (id === 'go2rtc') {
      return [info.url, state.devices ? tn(count, '{n} camera', '{n} cameras') : null].filter(Boolean).join(' · ') || t('Connected');
    }
    const name = ['homeassistant', 'hue', 'ikea', 'homebridge'].includes(id) ? info.name : id === 'smartlife' ? info.account
      : id === 'roborock' ? info.nickname || info.email
        : id === 'aqara' ? (info.account || info.region?.toUpperCase() || 'Aqara') : '';
    return [name, state.devices ? tn(count, '{n} device', '{n} devices') : null].filter(Boolean).join(' · ') || t('Connected');
  }

  function overview() {
    if (anyConnected() && !state.devices && !state.loading) setTimeout(() => load(), 0);
    return [
      h('div.svc-cards', offered().map((id) => h('button.svc-card', { onclick: () => onOpen(id) },
        tile(id),
        h('div.svc-text', h('b', SERVICES[id].name), h('span', LOOK[id].blurb)),
        h(`span.svc-status${connected(id) ? '.on' : ''}`, connected(id) ? icon('ok', 13, 2.4) : null, statusText(id)),
        icon('next', 16)))),
      h('p.note', t('Lamps and ACs stay simulated until you link them: pick one on the plan, then choose its device under “Real device”. One home can mix them all.')),
      isNative ? null : h('p.note.bad', t('Connecting works inside the House Control app (this is the browser preview).')),
    ];
  }

  /* ---------- shared pieces ---------- */

  const section = (title, ...nodes) => h('section.block', h('h3', title), nodes);

  function deviceList(id) {
    if (state.loading) return h('p.note.busy', icon('spinner', 13), t('Asking for the devices…'));
    if (state.errors[id]) return h('p.note.bad', state.errors[id]);
    const list = devicesOf(id);
    if (!state.devices) return null;
    if (!list.length) {
      return h('p.note', id === 'roborock' ? t('Connected, but no robot vacuums were found in this account.')
        : t('Connected, but no lamps, air conditioners or temperature sensors were found.'));
    }
    const used = usedBy();
    const groups = ['light', 'ac', 'camera', 'vacuum', 'tv', 'sensor', 'contact', 'blind'].map((kind) => [kind, list.filter((d) => d.kind === kind)]).filter(([, l]) => l.length);
    return h('div.devices-list', groups.map(([kind, items]) => [
      h('h3', `${KIND_TITLES[kind]} · ${items.length}`),
      items.map((d) => h('div.device',
        h(`span.dot${d.online ? '.on' : ''}`, { title: d.online ? t('Online') : t('Offline') }),
        h('div', h('b', d.name), h('span', [d.room, d.detail].filter(Boolean).join(' · ') || d.id)),
        used.get(`${d.service}|${d.id}`) ? h('span.pill.on', used.get(`${d.service}|${d.id}`)) : null)),
    ]));
  }

  function connectedHeader(id, title, name, line) {
    return section(title,
      h('div.device', h('span.dot.on'), h('div', h('b', name), h('span', line))),
      h('div.fields',
        h('button.btn', { onclick: () => load() }, t('Refresh devices')),
        h('button.btn', { onclick: () => disconnect(id) }, t('Disconnect'))));
  }

  async function disconnect(id) {
    try {
      state.info = await call('service.disconnect', { service: id });
      state.devices = state.devices?.filter((d) => d.service !== id) ?? null;
      if (id === 'go2rtc') g2.hkExports = null;
      toast(t('{service} disconnected', { service: SERVICES[id].name }));
    } catch (e) { toast(e.message, true); }
    rerender();
  }

  async function scan(id) {
    if (!isNative || state.scanning[id]) return;
    state.scanning[id] = true;
    rerender();
    try {
      state.found[id] = (await call('services.discover', { service: id })).found;
    } catch { state.found[id] = []; }
    state.scanning[id] = false;
    rerender();
  }

  /* ---------- Home Assistant ---------- */

  const ha = { url: '', token: '', error: null, busy: false };

  function homeAssistant() {
    const info = state.info.homeassistant || {};
    if (info.connected) {
      if (!state.devices && !state.loading) setTimeout(() => load(), 0);
      return [connectedHeader('homeassistant', t('Server'), info.name, [info.url, info.version && t('version {version}', { version: info.version })].filter(Boolean).join(' · ')),
        deviceList('homeassistant')];
    }
    if (!state.found.homeassistant && !state.scanning.homeassistant) setTimeout(() => scan('homeassistant'), 0);
    const url = h('input', { type: 'url', spellcheck: 'false', placeholder: 'http://homeassistant.local:8123', value: ha.url });
    const token = h('input', { type: 'password', autocomplete: 'off', placeholder: t('Long-lived access token'), value: ha.token });
    const ready = () => isNative && !ha.busy && ha.url.trim() && ha.token.trim();
    url.addEventListener('input', () => { ha.url = url.value; button.disabled = !ready(); });
    token.addEventListener('input', () => { ha.token = token.value; button.disabled = !ready(); });
    const connect = async () => {
      ha.busy = true; ha.error = null; rerender();
      try {
        state.info = await call('homeassistant.connect', { url: ha.url, token: ha.token });
        ha.token = '';
        toast(t('Connected to {name}', { name: state.info.homeassistant?.name || 'Home Assistant' }));
        await load();
      } catch (e) { ha.error = e.message; }
      ha.busy = false;
      rerender();
    };
    const button = h('button.btn.primary.wide', { onclick: connect, disabled: !ready() }, ha.busy ? t('Connecting…') : t('Connect'));
    const found = state.found.homeassistant || [];
    return [
      section(t('On your network'),
        state.scanning.homeassistant ? h('p.note.busy', icon('spinner', 13), t('Looking for Home Assistant…'))
          : found.length ? found.map((s) => h('div.device',
            h('span.dot.on'), h('div', h('b', s.name), h('span', [s.url, s.version && t('version {version}', { version: s.version })].filter(Boolean).join(' · '))),
            h('button.btn', { onclick: () => { ha.url = s.url; rerender(); } }, ha.url === s.url ? t('Selected') : t('Use'))))
            : h('p.note', t('None found by itself. Type its address below.')),
        state.scanning.homeassistant ? null : h('button.btn.link', { onclick: () => scan('homeassistant') }, icon('radar', 13), t('Look again'))),
      section(t('Connect'),
        h('label.field', h('span', t('Address')), url),
        h('label.field', h('span', t('Access token')), token),
        h('ol.steps',
          h('li', t('In Home Assistant, open your profile (your name at the bottom left) → Security.')),
          h('li', t('Under “Long-lived access tokens” press Create token, name it “House Control”, copy it here.'))),
        button,
        ha.error ? h('p.note.bad', ha.error) : null,
        h('p.note', t('The token stays on this Mac (and goes to the iPhones you paired, over their encrypted link). Lights, switches, climate devices and temperature sensors appear here.'))),
    ];
  }

  /* ---------- Philips Hue ---------- */

  let pairTimer = 0;
  function stopPairing() { clearInterval(pairTimer); pairTimer = 0; state.pairing = null; }

  function pairHue(bridge) {
    stopPairing();
    state.pairing = { ...bridge, until: Date.now() + 60_000, error: null };
    const attempt = async () => {
      if (!state.pairing) return;
      if (Date.now() > state.pairing.until) {
        state.pairing.error = t('Nobody pressed the button in time. Try again.');
        clearInterval(pairTimer);
        rerender();
        return;
      }
      try {
        const r = await call('hue.pair', { host: bridge.host, bridgeId: bridge.bridgeId, name: bridge.name });
        if (r.waiting) { rerender(); return; }
        stopPairing();
        state.info = r;
        toast(state.info.hue?.name ? t('Paired with {name}', { name: state.info.hue.name }) : t('Paired with the Hue Bridge'));
        await load();
      } catch (e) {
        if (state.pairing) state.pairing.error = e.message;
        clearInterval(pairTimer);
      }
      rerender();
    };
    attempt();
    pairTimer = setInterval(attempt, 2000);
    rerender();
  }

  const hueManual = { host: '' };

  function hue() {
    const info = state.info.hue || {};
    if (info.connected) {
      if (!state.devices && !state.loading) setTimeout(() => load(), 0);
      return [connectedHeader('hue', t('Bridge'), info.name, [info.host, info.bridgeId].filter(Boolean).join(' · ')),
        deviceList('hue')];
    }
    if (state.pairing) {
      const left = Math.max(0, Math.ceil((state.pairing.until - Date.now()) / 1000));
      return [section(t('Pairing'),
        h('div.press',
          h('div.press-button', h('span')),
          h('div', h('b', t('Press the round button on the bridge')),
            h('span', state.pairing.error || `${state.pairing.name || state.pairing.host} · ${t('waiting {seconds} s', { seconds: left })}`))),
        h('div.fields',
          state.pairing.error ? h('button.btn', { onclick: () => pairHue(state.pairing) }, t('Try again')) : null,
          h('button.btn', { onclick: () => { stopPairing(); rerender(); } }, t('Cancel'))),
        h('p.note', t('The big button on top of the Hue Bridge lets one app in for 30 seconds. House Control keeps the key it gets, on this Mac.')))];
    }
    if (!state.found.hue && !state.scanning.hue) setTimeout(() => scan('hue'), 0);
    const found = state.found.hue || [];
    const host = h('input', { type: 'text', spellcheck: 'false', placeholder: t('e.g. {example}', { example: '192.168.1.20' }), value: hueManual.host });
    const pairButton = h('button.btn.wide', { onclick: () => pairHue({ host: hueManual.host.trim(), name: 'Hue Bridge' }), disabled: !isNative || !hueManual.host.trim() }, t('Pair'));
    host.addEventListener('input', () => { hueManual.host = host.value; pairButton.disabled = !isNative || !host.value.trim(); });
    return [
      section(t('On your network'),
        state.scanning.hue ? h('p.note.busy', icon('spinner', 13), t('Looking for Hue Bridges…'))
          : found.length ? found.map((b) => h('div.device',
            h('span.dot.on'), h('div', h('b', b.name), h('span', [b.host, b.bridgeId].filter(Boolean).join(' · '))),
            h('button.btn.primary', { onclick: () => pairHue(b), disabled: !isNative }, t('Pair'))))
            : h('p.note', t('No bridge found by itself. Type its address below (the Hue app shows it under Settings → My Hue system).')),
        state.scanning.hue ? null : h('button.btn.link', { onclick: () => scan('hue') }, icon('radar', 13), t('Look again'))),
      section(t('Or by address'),
        h('label.field', h('span', t('Bridge address')), host),
        pairButton),
    ];
  }


  /* ---------- IKEA DIRIGERA ---------- */

  let ikeaPairTimer = 0;
  const ikeaManual = { host: '' };

  function stopIkeaPairing() { clearInterval(ikeaPairTimer); ikeaPairTimer = 0; state.ikeaPairing = null; }

  function pairIkea(hub) {
    stopIkeaPairing();
    state.ikeaPairing = { ...hub, until: Date.now() + 90_000, error: null };
    const attempt = async () => {
      if (!state.ikeaPairing) return;
      if (Date.now() > state.ikeaPairing.until) {
        state.ikeaPairing.error = t('Nobody pressed the button in time. Try again.');
        clearInterval(ikeaPairTimer);
        rerender();
        return;
      }
      try {
        const r = await call('ikea.pair', { host: hub.host, name: hub.name });
        if (r.waiting) { rerender(); return; }
        stopIkeaPairing();
        state.info = r;
        toast(t('Paired with the DIRIGERA hub'));
        await load();
      } catch (e) {
        if (state.ikeaPairing) state.ikeaPairing.error = e.message;
        clearInterval(ikeaPairTimer);
      }
      rerender();
    };
    attempt();
    ikeaPairTimer = setInterval(attempt, 3000);
    rerender();
  }

  function ikea() {
    const info = state.info.ikea || {};
    if (info.connected) {
      if (!state.devices && !state.loading) setTimeout(() => load(), 0);
      return [connectedHeader('ikea', t('Hub'), info.name, info.host), deviceList('ikea')];
    }
    if (state.ikeaPairing) {
      const left = Math.max(0, Math.ceil((state.ikeaPairing.until - Date.now()) / 1000));
      return [section(t('Pairing'),
        h('div.press',
          h('div.press-button', h('span')),
          h('div', h('b', t('Press the button on the DIRIGERA hub')),
            h('span', state.ikeaPairing.error || `${state.ikeaPairing.host} · ${t('waiting {seconds} s', { seconds: left })}`))),
        h('div.fields',
          state.ikeaPairing.error ? h('button.btn', { onclick: () => pairIkea(state.ikeaPairing) }, t('Try again')) : null,
          h('button.btn', { onclick: () => { stopIkeaPairing(); rerender(); } }, t('Cancel'))),
        h('p.note', t('The button on the DIRIGERA hub lets one app in for a short while. House Control keeps the token it gets, on this Mac, and talks to the hub directly — no Home Assistant in between.')))];
    }
    if (!state.found.ikea && !state.scanning.ikea) setTimeout(() => scan('ikea'), 0);
    const found = state.found.ikea || [];
    const host = h('input', { type: 'text', spellcheck: 'false', placeholder: t('e.g. {example}', { example: '192.168.1.30' }), value: ikeaManual.host });
    const pairButton = h('button.btn.wide', { onclick: () => pairIkea({ host: ikeaManual.host.trim(), name: 'DIRIGERA' }), disabled: !isNative || !ikeaManual.host.trim() }, t('Pair'));
    host.addEventListener('input', () => { ikeaManual.host = host.value; pairButton.disabled = !isNative || !host.value.trim(); });
    return [
      section(t('On your network'),
        state.scanning.ikea ? h('p.note.busy', icon('spinner', 13), t('Looking for DIRIGERA hubs…'))
          : found.length ? found.map((b) => h('div.device',
            h('span.dot.on'), h('div', h('b', b.name), h('span', b.host)),
            h('button.btn.primary', { onclick: () => pairIkea(b), disabled: !isNative }, t('Pair'))))
            : h('p.note', t('No hub found by itself. Type its address below (your router or the IKEA Home smart app shows it).')),
        state.scanning.ikea ? null : h('button.btn.link', { onclick: () => scan('ikea') }, icon('radar', 13), t('Look again'))),
      section(t('Or by address'),
        h('label.field', h('span', t('Hub address')), host),
        pairButton,
        h('ol.steps',
          h('li', t('Press Pair, then press the button on the DIRIGERA hub when asked.')),
          h('li', t('Lights, blinds and sensors appear here; link them from the plan like any other device.')))),
    ];
  }

  /* ---------- Homebridge ---------- */

  const hb = { url: '', username: '', password: '', code: '', needsCode: false, signIn: true, error: null, busy: false };

  function homebridge() {
    const info = state.info.homebridge || {};
    if (info.connected && !info.expired) {
      if (!state.devices && !state.loading) setTimeout(() => load(), 0);
      return [connectedHeader('homebridge', t('Server'), info.name,
        [info.url, info.version && t('version {version}', { version: info.version }), info.user && t('signed in as {user}', { user: info.user })].filter(Boolean).join(' · ')),
      deviceList('homebridge')];
    }
    if (info.expired && !hb.url) { hb.url = info.url || ''; hb.username = info.user || ''; }
    if (!state.found.homebridge && !state.scanning.homebridge) setTimeout(() => scan('homebridge'), 0);
    const field = (attrs, key) => {
      const input = h('input', { ...attrs, value: hb[key] });
      input.addEventListener('input', () => { hb[key] = input.value; button.disabled = !ready(); });
      return input;
    };
    const url = field({ type: 'url', spellcheck: 'false', placeholder: 'http://homebridge.local:8581' }, 'url');
    const user = field({ type: 'text', spellcheck: 'false', autocomplete: 'username', placeholder: 'admin' }, 'username');
    const password = field({ type: 'password', autocomplete: 'current-password' }, 'password');
    const code = field({ type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, placeholder: '123456' }, 'code');
    const ready = () => isNative && !hb.busy && hb.url.trim()
      && (!hb.signIn || (hb.username.trim() && hb.password)) && (!hb.needsCode || hb.code.trim().length >= 6);
    const connect = async () => {
      hb.busy = true; hb.error = null; rerender();
      try {
        const r = await call('homebridge.connect', { url: hb.url, username: hb.username, password: hb.password, code: hb.needsCode ? hb.code : '' });
        if (r.needsCode) {
          hb.needsCode = true;
          hb.error = hb.code ? t('That code did not work. Enter the current one.') : null;
          hb.code = '';
        } else {
          state.info = r;
          Object.assign(hb, { password: '', code: '', needsCode: false });
          toast(t('Connected to {name}', { name: state.info.homebridge?.name || 'Homebridge' }));
          await load();
        }
      } catch (e) { hb.error = e.message; }
      hb.busy = false;
      rerender();
    };
    const button = h('button.btn.primary.wide', { onclick: connect, disabled: !ready() }, hb.busy ? t('Connecting…') : t('Connect'));
    const found = state.found.homebridge || [];
    const pick = (s) => { hb.url = s.url; hb.signIn = s.signIn !== false; rerender(); };
    return [
      info.expired ? h('p.note.bad', t('Homebridge ended the session and asks for a two-factor code. Sign in again to keep controlling its devices.')) : null,
      section(t('On your network'),
        state.scanning.homebridge ? h('p.note.busy', icon('spinner', 13), t('Looking for Homebridge…'))
          : found.length ? found.map((s) => h('div.device',
            h('span.dot.on'), h('div', h('b', s.name), h('span', [s.url, s.version && t('version {version}', { version: s.version })].filter(Boolean).join(' · '))),
            h('button.btn', { onclick: () => pick(s) }, hb.url === s.url ? t('Selected') : t('Use'))))
            : h('p.note', t('None found by itself. Type its address below.')),
        state.scanning.homebridge ? null : h('button.btn.link', { onclick: () => scan('homebridge') }, icon('radar', 13), t('Look again'))),
      section(t('Connect'),
        h('label.field', h('span', t('Address')), url),
        hb.signIn ? [
          h('label.field', h('span', t('User name')), user),
          h('label.field', h('span', t('Password')), password),
        ] : h('p.note', t('This Homebridge has no sign-in: nothing else to enter.')),
        hb.needsCode ? h('label.field', h('span', t('Two-factor code')), code) : null,
        button,
        hb.error ? h('p.note.bad', hb.error) : null,
        h('ol.steps',
          h('li', t('Use the address and the sign-in of Homebridge’s web page (port 8581 unless you changed it).')),
          h('li', t('Turn on accessory control if it is off: Settings → Startup & Environment → “Enable UI Accessory Control (-I)”, then restart Homebridge.'))),
        h('p.note', t('The sign-in stays on this Mac (and goes to the iPhones you paired, over their encrypted link), so House Control can sign in again when Homebridge’s session runs out. Lamps, plugs, switches, air conditioners, thermostats and thermometers appear here.'))),
    ];
  }

  /* ---------- Roborock ---------- */

  // Sign-in by email: Roborock emails a code, which signs in. `sent` is the email the code went to.
  const rr = { email: '', code: '', sent: '', error: null, busy: false };

  function roborock() {
    const info = state.info.roborock || {};
    if (info.connected && !info.needsSignIn) {
      if (!state.devices && !state.loading) setTimeout(() => load(), 0);
      return [connectedHeader('roborock', t('Account'), info.nickname || info.email || 'Roborock',
        [info.nickname && info.email, info.region && t('region {region}', { region: info.region })].filter(Boolean).join(' · ')),
      info.error ? h('p.note.bad', info.error) : null,
      deviceList('roborock')];
    }
    if (info.needsSignIn && !rr.email) rr.email = info.email || '';
    const email = h('input', { type: 'email', spellcheck: 'false', autocomplete: 'username', autocapitalize: 'off', placeholder: 'you@example.com', value: rr.email });
    const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, placeholder: '123456', value: rr.code });
    const canSend = () => isNative && !rr.busy && rr.email.trim().includes('@');
    const canConnect = () => canSend() && rr.sent === rr.email.trim() && rr.code.trim().length >= 6;
    email.addEventListener('input', () => { rr.email = email.value; send.disabled = !canSend(); connectButton.disabled = !canConnect(); });
    code.addEventListener('input', () => { rr.code = code.value; connectButton.disabled = !canConnect(); });
    const sendCode = async () => {
      rr.busy = true; rr.error = null; rerender();
      try {
        await call('roborock.requestCode', { email: rr.email.trim() });
        rr.sent = rr.email.trim();
        rr.code = '';
      } catch (e) { rr.error = e.message; }
      rr.busy = false;
      rerender();
    };
    const connect = async () => {
      rr.busy = true; rr.error = null; rerender();
      try {
        state.info = await call('roborock.connect', { email: rr.email.trim(), code: rr.code.trim() });
        Object.assign(rr, { code: '', sent: '' });
        const account = state.info.roborock || {};
        toast(t('Connected to {name}', { name: account.nickname || account.email || 'Roborock' }));
        await load();
      } catch (e) { rr.error = e.message; }
      rr.busy = false;
      rerender();
    };
    const waiting = rr.sent && rr.sent === rr.email.trim();
    const send = h(`button.btn.wide${waiting ? '' : '.primary'}`, { onclick: sendCode, disabled: !canSend() },
      rr.busy && !waiting ? t('Sending…') : waiting ? t('Send a new code') : t('Send code'));
    const connectButton = h('button.btn.primary.wide', { onclick: connect, disabled: !canConnect() }, rr.busy && waiting ? t('Connecting…') : t('Connect'));
    return [
      info.needsSignIn ? h('p.note.bad', t('Roborock ended the session. Sign in again to keep controlling your robots.')) : null,
      section(t('Sign in'),
        h('label.field', h('span', t('Email')), email),
        send,
        waiting ? [
          h('p.note', t('Roborock emailed a code to {email}. It can take a minute; look in the spam folder too.', { email: rr.sent })),
          h('label.field', h('span', t('Code')), code),
          connectButton,
        ] : null,
        rr.error ? h('p.note.bad', rr.error) : null,
        info.needsSignIn ? h('div.fields', h('button.btn', { onclick: () => disconnect('roborock') }, t('Disconnect'))) : null,
        h('ol.steps',
          h('li', t('Type the email of the account you use in the Roborock app. Roborock emails you a code: no password needed.')),
          h('li', t('Type the code here and press Connect.'))),
        h('p.note', t('Accounts made in Mi Home or Xiaomi Home cannot sign in here.')),
        h('p.note', t('The session stays on this Mac (and goes to the iPhones you paired, over their encrypted link). Robot vacuums of the S, Q and Qrevo lines appear here; newer models (Q10, the new Q7, Dyad, Zeo) are listed but cannot be controlled yet.'))),
    ];
  }

  /* ---------- Aqara ---------- */

  const aq = {
    region: 'eu',
    appId: '',
    keyId: '',
    appKey: '',
    mode: 'code',
    account: '',
    authCode: '',
    sent: '',
    redirectUri: 'http://localhost:8765/callback',
    oauthCode: '',
    accessToken: '',
    refreshToken: '',
    error: null,
    busy: false,
  };

  function aqara() {
    const info = state.info.aqara || {};
    if (info.connected && !info.needsSignIn) {
      if (!state.devices && !state.loading) setTimeout(() => load(), 0);
      return [
        connectedHeader('aqara', t('Account'), info.account || 'Aqara',
          [info.region && t('region {region}', { region: info.region.toUpperCase() }), info.openId && `ID ${info.openId.slice(0, 8)}…`].filter(Boolean).join(' · ')),
        info.error ? h('p.note.bad', info.error) : null,
        h('p.note', t('Aqara Open Cloud controls lights, switches, plugs, thermostats, sensors and camera settings (privacy, LED, night vision, PTZ). For live video, enter the camera’s local rtsp:// address in the camera inspector (G5 Pro, G410, G100, G350, G400) or use go2rtc for HomeKit-only models (G2H, G3, E1, G4).')),
        deviceList('aqara'),
      ];
    }
    if (info.appId && !aq.appId) aq.appId = info.appId;
    if (info.keyId && !aq.keyId) aq.keyId = info.keyId;
    if (info.region && aq.region === 'eu') aq.region = info.region;
    if (info.account && !aq.account) aq.account = info.account;

    const region = h('select',
      h('option', { value: 'eu' }, t('Europe (EU)')),
      h('option', { value: 'us' }, t('United States (US)')),
      h('option', { value: 'cn' }, t('China (CN)')),
      h('option', { value: 'sg' }, t('Singapore (SG)')),
      h('option', { value: 'kr' }, t('Korea (KR)')),
      h('option', { value: 'ru' }, t('Russia (RU)')));
    region.value = aq.region;
    region.addEventListener('change', () => { aq.region = region.value; });

    const mode = h('select',
      h('option', { value: 'code' }, t('Email or phone verification code')),
      h('option', { value: 'oauth' }, t('OAuth 2.0 authorization code')),
      h('option', { value: 'token' }, t('Direct access token')));
    mode.value = aq.mode;
    mode.addEventListener('change', () => { aq.mode = mode.value; aq.error = null; rerender(); });

    const appId = h('input', { type: 'text', spellcheck: 'false', autocapitalize: 'off', placeholder: 'AppId', value: aq.appId });
    const keyId = h('input', { type: 'text', spellcheck: 'false', autocapitalize: 'off', placeholder: 'KeyId', value: aq.keyId });
    const appKey = h('input', { type: 'password', spellcheck: 'false', autocomplete: 'off', placeholder: 'AppKey', value: aq.appKey });
    appId.addEventListener('input', () => { aq.appId = appId.value; updateButtons(); });
    keyId.addEventListener('input', () => { aq.keyId = keyId.value; updateButtons(); });
    appKey.addEventListener('input', () => { aq.appKey = appKey.value; updateButtons(); });

    const hasCreds = () => Boolean(aq.appId.trim() && aq.keyId.trim() && aq.appKey.trim());
    const canSendCode = () => isNative && !aq.busy && hasCreds() && Boolean(aq.account.trim());
    const canConnect = () => {
      if (!isNative || aq.busy || !hasCreds()) return false;
      if (aq.mode === 'oauth') return Boolean(aq.redirectUri.trim() && aq.oauthCode.trim());
      if (aq.mode === 'token') return Boolean(aq.accessToken.trim());
      return Boolean(aq.account.trim() && aq.authCode.trim());
    };

    const sendCodeBtn = h('button.btn.wide', { onclick: sendCode, disabled: true },
      aq.busy && aq.sent !== aq.account.trim() ? t('Sending…') : aq.sent ? t('Send a new code') : t('Send code'));
    const connectBtn = h('button.btn.primary.wide', { onclick: connect, disabled: true },
      aq.busy ? t('Connecting…') : t('Connect'));

    const updateButtons = () => {
      sendCodeBtn.disabled = !canSendCode();
      connectBtn.disabled = !canConnect();
    };

    async function sendCode() {
      aq.busy = true; aq.error = null; rerender();
      try {
        await call('aqara.requestCode', {
          region: aq.region,
          appId: aq.appId.trim(),
          keyId: aq.keyId.trim(),
          appKey: aq.appKey.trim(),
          account: aq.account.trim(),
        });
        aq.sent = aq.account.trim();
        aq.authCode = '';
      } catch (e) { aq.error = e.message; }
      aq.busy = false;
      rerender();
    }

    async function openOAuth() {
      if (!hasCreds() || !aq.redirectUri.trim()) {
        aq.error = t('Enter AppId, KeyId, AppKey and Redirect URI first');
        rerender();
        return;
      }
      aq.error = null;
      try {
        const r = await call('aqara.authorizeUrl', {
          region: aq.region,
          appId: aq.appId.trim(),
          redirectUri: aq.redirectUri.trim(),
        });
        if (r?.url) window.open(r.url, '_blank', 'noopener,noreferrer');
      } catch (e) { aq.error = e.message; rerender(); }
    }

    async function connect() {
      aq.busy = true; aq.error = null; rerender();
      try {
        state.info = await call('aqara.connect', {
          region: aq.region,
          appId: aq.appId.trim(),
          keyId: aq.keyId.trim(),
          appKey: aq.appKey.trim(),
          mode: aq.mode,
          account: aq.account.trim(),
          authCode: aq.authCode.trim(),
          redirectUri: aq.redirectUri.trim(),
          code: aq.oauthCode.trim(),
          accessToken: aq.accessToken.trim(),
          refreshToken: aq.refreshToken.trim(),
        });
        aq.appKey = ''; aq.authCode = ''; aq.oauthCode = ''; aq.accessToken = ''; aq.refreshToken = ''; aq.sent = '';
        toast(t('Connected to {name}', { name: 'Aqara' }));
        await load();
      } catch (e) { aq.error = e.message; }
      aq.busy = false;
      rerender();
    }

    const modeFields = [];
    if (aq.mode === 'code') {
      const account = h('input', { type: 'text', spellcheck: 'false', autocapitalize: 'off', placeholder: 'you@example.com', value: aq.account });
      const authCode = h('input', { type: 'text', spellcheck: 'false', autocapitalize: 'off', placeholder: t('Verification code'), value: aq.authCode });
      account.addEventListener('input', () => { aq.account = account.value; updateButtons(); });
      authCode.addEventListener('input', () => { aq.authCode = authCode.value; updateButtons(); });
      modeFields.push(
        h('label.field', h('span', t('Account')), account),
        sendCodeBtn,
        aq.sent ? h('p.note', t('Aqara sent a verification code to {account}. Check your email or spam folder.', { account: aq.sent })) : null,
        h('label.field', h('span', t('Code')), authCode),
      );
    } else if (aq.mode === 'oauth') {
      const redirectUri = h('input', { type: 'url', spellcheck: 'false', autocapitalize: 'off', placeholder: 'http://localhost:8765/callback', value: aq.redirectUri });
      const oauthCode = h('input', { type: 'text', spellcheck: 'false', autocapitalize: 'off', placeholder: t('Authorization code'), value: aq.oauthCode });
      redirectUri.addEventListener('input', () => { aq.redirectUri = redirectUri.value; updateButtons(); });
      oauthCode.addEventListener('input', () => { aq.oauthCode = oauthCode.value; updateButtons(); });
      modeFields.push(
        h('label.field', h('span', t('Redirect URI')), redirectUri),
        h('button.btn.wide', { onclick: openOAuth, disabled: !isNative || aq.busy }, icon('external', 14), t('Open Aqara sign-in')),
        h('label.field', h('span', t('Code')), oauthCode),
        h('p.note', t('After authorizing in the browser, copy the “code” parameter from the redirected URL and paste it above.')),
      );
    } else {
      const accessToken = h('input', { type: 'password', spellcheck: 'false', autocomplete: 'off', placeholder: 'accessToken', value: aq.accessToken });
      const refreshToken = h('input', { type: 'password', spellcheck: 'false', autocomplete: 'off', placeholder: t('refreshToken (optional)'), value: aq.refreshToken });
      accessToken.addEventListener('input', () => { aq.accessToken = accessToken.value; updateButtons(); });
      refreshToken.addEventListener('input', () => { aq.refreshToken = refreshToken.value; updateButtons(); });
      modeFields.push(
        h('label.field', h('span', t('Access token')), accessToken),
        h('label.field', h('span', t('Refresh token')), refreshToken),
      );
    }
    updateButtons();

    return [
      info.needsSignIn ? h('p.note.bad', t('Aqara ended the session. Sign in again to keep controlling your devices.')) : null,
      section(t('Aqara Open Cloud'),
        h('label.field', h('span', t('Region')), region),
        h('label.field', h('span', 'AppId'), appId),
        h('label.field', h('span', 'KeyId'), keyId),
        h('label.field', h('span', 'AppKey'), appKey),
        h('label.field', h('span', t('Sign-in method')), mode),
        ...modeFields,
        connectBtn,
        aq.error ? h('p.note.bad', aq.error) : null,
        info.needsSignIn ? h('div.fields', h('button.btn', { onclick: () => disconnect('aqara') }, t('Disconnect'))) : null,
        h('p.note', t('Credentials come from a project created at developer.aqara.com and are stored encrypted on this server.'))),
    ];
  }

  /* ---------- go2rtc ---------- */

  const g2 = {
    url: '',
    username: '',
    password: '',
    streamName: '',
    streamSrc: '',
    hkExports: null,
    hkLoading: false,
    hkStream: '',
    hkName: '',
    hkPin: '195-50-224',
    hkBusy: false,
    hkError: null,
    error: null,
    streamError: null,
    busy: false,
    adding: false,
  };

  async function loadGo2rtcHomekit() {
    if (!isNative || g2.hkLoading) return;
    g2.hkLoading = true;
    g2.hkError = null;
    try {
      const r = await call('go2rtc.homekitExports');
      g2.hkExports = r?.exports || {};
    } catch (e) {
      g2.hkExports = {};
      g2.hkError = e.message;
    }
    g2.hkLoading = false;
    rerender();
  }

  function go2rtc() {
    const info = state.info.go2rtc || {};
    if (info.connected) {
      if (!state.devices && !state.loading) setTimeout(() => load(), 0);
      if (isNative && g2.hkExports === null && !g2.hkLoading) setTimeout(() => loadGo2rtcHomekit(), 0);

      const streamName = h('input', { type: 'text', spellcheck: 'false', autocapitalize: 'off', placeholder: 'aqara_g5_pro', value: g2.streamName });
      const streamSrc = h('input', { type: 'text', spellcheck: 'false', autocapitalize: 'off', placeholder: 'rtsp://user:pass@192.168.1.20:8554/stream', value: g2.streamSrc });
      const canAdd = () => isNative && !g2.adding && Boolean(g2.streamName.trim() && g2.streamSrc.trim());
      const addBtn = h('button.btn.primary.wide', { onclick: addStream, disabled: !canAdd() }, g2.adding ? t('Adding…') : t('Add stream'));
      streamName.addEventListener('input', () => { g2.streamName = streamName.value; addBtn.disabled = !canAdd(); });
      streamSrc.addEventListener('input', () => { g2.streamSrc = streamSrc.value; addBtn.disabled = !canAdd(); });
      async function addStream() {
        g2.adding = true; g2.streamError = null; rerender();
        try {
          await call('go2rtc.addStream', { name: g2.streamName.trim(), src: g2.streamSrc.trim() });
          toast(t('Stream added to go2rtc'));
          g2.streamName = ''; g2.streamSrc = '';
          await load();
        } catch (e) { g2.streamError = e.message; }
        g2.adding = false;
        rerender();
      }

      const streamList = devicesOf('go2rtc');
      if (!g2.hkStream && streamList.length) g2.hkStream = streamList[0].id;
      const hkSelect = h('select',
        streamList.length
          ? streamList.map((d) => h('option', { value: d.id }, `${d.name} (${d.id})`))
          : h('option', { value: '' }, t('No streams configured yet')));
      hkSelect.value = g2.hkStream || '';
      hkSelect.addEventListener('change', () => { g2.hkStream = hkSelect.value; hkExportBtn.disabled = !canExport(); });

      const hkName = h('input', { type: 'text', spellcheck: 'false', placeholder: t('Optional display name in Apple Home'), value: g2.hkName });
      const hkPin = h('input', { type: 'text', inputmode: 'numeric', spellcheck: 'false', placeholder: '195-50-224', value: g2.hkPin });
      const canExport = () => isNative && !g2.hkBusy && Boolean(g2.hkStream && hkPin.value.trim());
      const hkExportBtn = h('button.btn.primary.wide', { onclick: exportHomekit, disabled: !canExport() },
        g2.hkBusy ? t('Saving…') : t('Export to Apple Home'));
      hkName.addEventListener('input', () => { g2.hkName = hkName.value; });
      hkPin.addEventListener('input', () => { g2.hkPin = hkPin.value; hkExportBtn.disabled = !canExport(); });

      async function exportHomekit() {
        g2.hkBusy = true; g2.hkError = null; rerender();
        try {
          const r = await call('go2rtc.setHomekitExport', {
            stream: g2.hkStream,
            enabled: true,
            pin: g2.hkPin.trim(),
            name: g2.hkName.trim(),
          });
          g2.hkName = '';
          toast(t('Exported to Apple Home (PIN: {pin})', { pin: r.pinDisplay || g2.hkPin.trim() }));
          await loadGo2rtcHomekit();
        } catch (e) { g2.hkError = e.message; }
        g2.hkBusy = false;
        rerender();
      }

      async function removeHomekit(streamId) {
        g2.hkBusy = true; g2.hkError = null; rerender();
        try {
          await call('go2rtc.setHomekitExport', { stream: streamId, enabled: false });
          toast(t('Removed {stream} from Apple Home export', { stream: streamId }));
          await loadGo2rtcHomekit();
        } catch (e) { g2.hkError = e.message; }
        g2.hkBusy = false;
        rerender();
      }

      const exportedEntries = Object.entries(g2.hkExports || {});
      const addUrl = `${info.url}/add.html`;
      return [
        connectedHeader('go2rtc', t('Server'), 'go2rtc',
          [info.url, info.version && t('version {version}', { version: info.version })].filter(Boolean).join(' · ')),
        section(t('Add stream'),
          h('label.field', h('span', t('Stream name')), streamName),
          h('label.field', h('span', t('Source URL')), streamSrc),
          addBtn,
          g2.streamError ? h('p.note.bad', g2.streamError) : null,
          h('p.note', t('For Apple HomeKit-only Aqara cameras (G2H, G3, E1, G4), remove them from Apple Home first and pair them from the go2rtc web interface: {url}', { url: addUrl }))),
        section(t('Apple Home / HomeKit Server'),
          g2.hkLoading ? h('p.note.busy', icon('spinner', 13), t('Loading HomeKit exports…')) : null,
          exportedEntries.length ? h('div.devices-list', exportedEntries.map(([streamId, entry]) =>
            h('div.device',
              h(`span.dot${entry.paired ? '.on' : ''}`),
              h('div',
                h('b', entry.name || prettifyLocal(streamId)),
                h('span', `${streamId} · PIN ${entry.pinDisplay}`)),
              h(`span.pill${entry.paired ? '.on' : ''}`, entry.paired ? t('Paired') : t('Ready to pair')),
              h('button.btn.link', { onclick: () => removeHomekit(streamId), disabled: g2.hkBusy }, t('Remove')))))
            : null,
          h('label.field', h('span', t('Stream')), hkSelect),
          h('label.field', h('span', t('Name')), hkName),
          h('label.field', h('span', 'PIN'), hkPin),
          hkExportBtn,
          g2.hkError ? h('p.note.bad', g2.hkError) : null,
          h('ol.steps',
            h('li', t('Unpair the HomeKit-only Aqara camera (G2H, G2H Pro, G3, E1, G4) from Apple Home first (HomeKit allows only one controller at a time).')),
            h('li', t('Pair it with go2rtc as a client at {url} → Apple HomeKit (requires network_mode: host on Linux for mDNS).', { url: addUrl })),
            h('li', t('Export the stream above to activate go2rtc’s HomeKit Server module, then add it back in Apple Home → Add Accessory → More options using the 8-digit PIN.'))),
          h('p.note', t('HomeKit Secure Video (HKSV): RTSP models (G5 Pro, G410, G100, G350, G400) keep native HKSV directly in Apple Home with no unpairing needed — just add their local rtsp:// stream. For HomeKit-only models (G2H, G3, E1, G4), go2rtc HomeKit Server restores live view and snapshots in Apple Home; full iCloud+ HKSV recording requires bridging go2rtc’s RTSP output (rtsp://<host>:8554/<stream>) through Scrypted.'))),
        deviceList('go2rtc'),
      ];
    }

    if (!state.found.go2rtc && !state.scanning.go2rtc) setTimeout(() => scan('go2rtc'), 0);
    const url = h('input', { type: 'url', spellcheck: 'false', autocapitalize: 'off', placeholder: 'http://go2rtc:1984', value: g2.url });
    const username = h('input', { type: 'text', spellcheck: 'false', autocapitalize: 'off', placeholder: t('Optional'), value: g2.username });
    const password = h('input', { type: 'password', spellcheck: 'false', autocomplete: 'off', placeholder: t('Optional'), value: g2.password });
    const connectBtn = h('button.btn.primary.wide', { onclick: connect, disabled: !isNative || g2.busy || !g2.url.trim() }, g2.busy ? t('Connecting…') : t('Connect'));
    url.addEventListener('input', () => { g2.url = url.value; connectBtn.disabled = !isNative || g2.busy || !g2.url.trim(); });
    username.addEventListener('input', () => { g2.username = username.value; });
    password.addEventListener('input', () => { g2.password = password.value; });

    async function connect() {
      g2.busy = true; g2.error = null; rerender();
      try {
        state.info = await call('go2rtc.connect', { url: g2.url.trim(), username: username.value.trim(), password: password.value });
        g2.password = '';
        g2.hkExports = null;
        toast(t('Connected to {name}', { name: 'go2rtc' }));
        await load();
      } catch (e) { g2.error = e.message; }
      g2.busy = false;
      rerender();
    }

    const found = state.found.go2rtc || [];
    return [
      section(t('On this network'),
        state.scanning.go2rtc ? h('p.note.busy', icon('spinner', 13), t('Looking for go2rtc…'))
          : !found.length ? h('p.note', t('No go2rtc server answered yet. Type its address below, usually http://go2rtc:1984 or http://127.0.0.1:1984.'))
            : found.map((s) => h('button.device.pick', { onclick: () => { g2.url = s.url; g2.error = null; rerender(); } },
              h('span.dot.on'), h('div', h('b', s.name || 'go2rtc'), h('span', [s.url, s.version].filter(Boolean).join(' · '))), icon('next', 14))),
        state.scanning.go2rtc ? null : h('button.btn.link', { onclick: () => scan('go2rtc') }, icon('radar', 13), t('Look again'))),
      section(t('Connect'),
        h('label.field', h('span', t('Address')), url),
        h('label.field', h('span', t('User name')), username),
        h('label.field', h('span', t('Password')), password),
        connectBtn,
        g2.error ? h('p.note.bad', g2.error) : null,
        h('p.note', t('Streams RTSP, ONVIF and Apple HomeKit cameras (Aqara G2H, G3, E1, G4, G5 Pro…) to the browser with low latency.'))),
    ];
  }

  function prettifyLocal(raw) {
    const s = String(raw || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : raw;
  }

  /* ---------- TVs ---------- */

  // Pairing: a TV found on the network (or typed in) is paired with one tap. Android TV and
  // Apple TV then show a code to type here; Samsung and LG ask on their screen to allow House Control.
  const tvp = { host: '', kind: '', code: '', busy: false, error: null, asking: null };
  const TV_KINDS = { androidtv: 'Android TV', appletv: 'Apple TV', cast: 'Google Cast', samsung: 'Samsung', lg: 'LG webOS', roku: 'Roku' };

  async function tvCall(name, args, { quiet = false } = {}) {
    tvp.busy = true;
    tvp.error = null;
    if (!quiet) rerender();
    try {
      state.info = await call(name, args);
      return true;
    } catch (e) {
      tvp.error = e.message;
      return false;
    } finally {
      tvp.busy = false;
      rerender();
    }
  }

  async function pairTV(found) {
    tvp.pairingHost = found.host;
    tvp.asking = found.kind === 'samsung' || found.kind === 'lg' ? found : null;
    const ok = await tvCall('tv.pair', {
      kind: found.kind || '', host: found.host, port: found.port ?? null, name: found.name || '', model: found.model || '',
      maker: found.maker || '', castHost: found.castHost || '', companionPort: found.companionPort ?? null,
    });
    tvp.asking = null;
    if (ok && !state.info.tv?.pairing) {
      toast(t('{name} is paired', { name: found.name || found.host }));
      await load();
      scan('tv');
    }
  }

  async function finishTV() {
    const ok = await tvCall('tv.code', { code: tvp.code.trim() });
    if (ok) {
      tvp.code = '';
      if (!state.info.tv?.pairing) {
        toast(t('TV paired'));
        await load();
        scan('tv');
      }
    }
  }

  async function skipTV() {
    const ok = await tvCall('tv.skip', {});
    if (ok) {
      tvp.code = '';
      toast(t('TV paired'));
      await load();
      scan('tv');
    }
  }

  function tvs() {
    const info = state.info.tv || {};
    const paired = info.tvs || [];
    if (!state.found.tv && !state.scanning.tv) setTimeout(() => scan('tv'), 0);
    if (paired.length && !state.devices && !state.loading) setTimeout(() => load(), 0);
    const nodes = [];
    if (info.pairing) {
      const len = info.pairing.codeLength || 6;
      const numeric = Boolean(info.pairing.codeNumeric);
      const filter = numeric ? /[^0-9]/g : /[^0-9A-F]/g;
      const code = h('input.tv-code', {
        type: 'text', inputmode: numeric ? 'numeric' : 'text', autocomplete: 'one-time-code',
        autocapitalize: 'characters', spellcheck: 'false', maxlength: len, placeholder: numeric ? '1234' : 'A1B2C3', value: tvp.code,
      });
      const go = h('button.btn.primary.wide', { onclick: finishTV, disabled: tvp.busy || tvp.code.trim().length !== len }, tvp.busy ? t('Pairing…') : t('Pair'));
      code.addEventListener('input', () => { tvp.code = code.value.toUpperCase().replace(filter, '').slice(0, len); code.value = tvp.code; go.disabled = tvp.busy || tvp.code.length !== len; });
      code.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && tvp.code.length === len) finishTV(); });
      setTimeout(() => code.focus(), 0);
      const hint = !numeric ? t('The TV shows six letters and digits. Type them here.')
        : info.pairing.steps === 2 && info.pairing.step === 1 ? t('Step 1 of 2 (remote and now playing): type the four-digit code on the TV.')
        : info.pairing.steps === 2 && info.pairing.step === 2 ? t('Step 2 of 2 (apps and typing): type the second four-digit code on the TV.')
        : t('The TV shows a four-digit code. Type it here.');
      const buttons = [h('button.btn', { onclick: () => { tvp.code = ''; tvCall('tv.cancel', {}); } }, t('Cancel'))];
      if (info.pairing.skippable) buttons.push(h('button.btn', { onclick: skipTV, disabled: tvp.busy }, t('Skip')));
      nodes.push(section(t('Type the code on {name}', { name: info.pairing.name || t('the TV') }),
        h('p.note', hint),
        h('label.field', h('span', t('Code')), code), go,
        tvp.error ? h('p.note.bad', tvp.error) : null,
        h('div.fields', ...buttons)));
      return nodes;
    }
    if (paired.length) {
      nodes.push(section(t('Paired TVs'), paired.map((tv) => h('div.device',
        h(`span.dot${tv.error ? '' : '.on'}`, { title: tv.error || t('Online') }),
        h('div', h('b', tv.name), h('span', [TV_KINDS[tv.kind] || tv.kind, [tv.maker, tv.model].filter(Boolean).join(' '), tv.host, tv.error].filter(Boolean).join(' · '))),
        usedBy().get(`tv|${tv.id}`) ? h('span.pill.on', usedBy().get(`tv|${tv.id}`)) : null,
        h('button.btn', { onclick: () => tvCall('tv.remove', { id: tv.id }).then(() => load()), title: t('Forget this TV') }, t('Forget'))))));
    }
    const found = (state.found.tv || []).filter((f) => !f.paired);
    nodes.push(section(t('On this network'),
      state.scanning.tv ? h('p.note.busy', icon('spinner', 13), t('Looking for TVs…'))
        : found.length ? found.map((f) => h('div.device',
          h('span.dot.on'),
          h('div', h('b', f.name || f.host), h('span', [TV_KINDS[f.kind] || f.kind, [f.maker, f.model].filter(Boolean).join(' '), f.host].filter(Boolean).join(' · '))),
          h('button.btn.primary', { onclick: () => pairTV(f), disabled: tvp.busy || !isNative }, tvp.busy && tvp.pairingHost === f.host ? t('Pairing…') : t('Pair'))))
          : h('p.note', paired.length ? t('No other TVs found.') : t('No TVs found. Switch the TV on, check it is on this Wi-Fi, or type its address below.')),
      state.scanning.tv ? null : h('button.btn.link', { onclick: () => scan('tv') }, icon('radar', 13), t('Look again')),
      tvp.asking ? h('p.note.busy', icon('spinner', 13), t('Allow House Control on the TV’s screen with its remote.')) : null,
      tvp.error ? h('p.note.bad', tvp.error) : null));
    const host = h('input', { type: 'text', placeholder: '192.168.1.40', value: tvp.host, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' });
    const kind = h('select', h('option', { value: '' }, t('Find out by itself')), Object.entries(TV_KINDS).map(([id, name]) => h('option', { value: id }, name)));
    kind.value = tvp.kind;
    const add = h('button.btn.wide', { onclick: () => { tvp.host = host.value.trim(); tvp.kind = kind.value; pairTV({ host: tvp.host, kind: tvp.kind }); }, disabled: tvp.busy || !isNative }, t('Pair by address'));
    host.addEventListener('input', () => { tvp.host = host.value; });
    nodes.push(section(t('By its address'),
      h('label.field', h('span', t('Address')), host),
      h('label.field', h('span', t('Kind')), kind),
      add,
      h('ol.steps',
        h('li', t('Android TV and Google TV (TCL, Xiaomi, Sony, Philips, Hisense, Chromecast with Google TV): the TV shows a code to type here.')),
        h('li', t('Apple TV (HD and 4K): the TV shows a four-digit code (two codes to also open apps and type). Allow Access under Settings › AirPlay and HomeKit must be Anyone on the Same Network.')),
        h('li', t('Samsung and LG: the TV asks to allow House Control. Say yes with its remote.')),
        h('li', t('Roku and Google Cast need nothing more. Cast shows what plays and sets the volume, but has no arrow keys.'))),
      h('p.note', t('What pairing gives stays on this device and goes to the devices you paired with it, over their encrypted link. TVs from Home Assistant and Homebridge are listed under those connections.'))));
    if (paired.length) nodes.push(deviceList('tv'));
    return nodes;
  }

  /* ---------- Apple Home ---------- */

  function homeKit() {
    const info = state.info.homekit || {};
    const nodes = [];
    if (info.connected) {
      if (!state.devices && !state.loading) setTimeout(() => load(), 0);
      const when = info.updated ? new Date(info.updated * 1000).toLocaleString(lang === 'en' ? [] : locale, { dateStyle: 'medium', timeStyle: 'short' }) : '';
      nodes.push(section(t('From your iPhone'),
        h('div.device', h('span.dot.on'), h('div', h('b', info.from || 'iPhone'),
          h('span', `${tn(info.count, '{n} device', '{n} devices')} · ${t('sent {time}', { time: when })}`))),
        h('div.fields', h('button.btn', { onclick: () => disconnect('homekit') }, t('Forget this list')))),
      deviceList('homekit'));
    }
    nodes.push(section(info.connected ? t('How it works') : t('Set it up on your iPhone'),
      h('ol.steps',
        h('li', t('Pair your iPhone with this Mac: right-click the menu bar icon → Pair Phone….')),
        h('li', t('On the iPhone: House Control → Settings → Apple Home → Connect, and allow access to your Home data.')),
        h('li', t('Its lamps, air conditioners and thermometers appear here. Link them like any other device.'))),
      h('p.note', t('Apple lets only iPhone, iPad and App Store apps use HomeKit, so the iPhone app switches these devices. On the Mac they show what you set, but stay simulated.'))));
    return nodes;
  }

  /* ---------- computers ---------- */

  function computers() {
    if (!state.devices && !state.loading) setTimeout(() => load(), 0);
    const found = devicesOf('computers');
    return [
      section(t('On this network'),
        state.loading ? h('p.note.busy', icon('spinner', 13), t('Looking for computers…'))
          : found.length ? found.map((d) => h('div.device',
            h('span.dot.on'),
            h('div', h('b', d.name), h('span', d.detail || d.id)),
            usedBy().get(`computers|${d.id}`) ? h('span.pill.on', usedBy().get(`computers|${d.id}`)) : null))
            : h('p.note', t('No computers found. They announce themselves when file sharing, remote login or screen sharing is on.')),
        h('button.btn.link', { onclick: () => load() }, icon('radar', 13), t('Look again'))),
      section(t('How it works'),
        h('p.note', t('Nothing to pair: pick a MacBook or PC model on the plan and link it to one of these computers. Its card then shows whether it is awake. A sleeping Mac may still answer, so this is presence, not use.'))),
    ];
  }


  /* ---------- game consoles ---------- */

  function consoles() {
    if (!state.devices && !state.loading) setTimeout(() => load(), 0);
    const found = devicesOf('consoles');
    return [
      section(t('On this network'),
        state.loading ? h('p.note.busy', icon('spinner', 13), t('Looking for consoles…'))
          : found.length ? found.map((d) => h('div.device',
            h('span.dot.on'),
            h('div', h('b', d.name), h('span', d.detail || d.id)),
            usedBy().get(`consoles|${d.id}`) ? h('span.pill.on', usedBy().get(`consoles|${d.id}`)) : null))
            : h('p.note', t('No PlayStation found. It answers discovery when on or in rest mode with network features enabled.')),
        h('button.btn.link', { onclick: () => load() }, icon('radar', 13), t('Look again'))),
      section(t('How it works'),
        h('p.note', t('Nothing to pair: pick a PlayStation or Switch model on the plan and link it. A PlayStation reports whether it is on or in rest mode. A Switch announces nothing, so give its model a manual address in the editor; it is then detected by presence on the network only.'))),
    ];
  }

  /* ---------- music ---------- */

  const mus = {
    navidrome: { url: '', username: '', password: '', streamUrl: '' },
    spotify: { clientId: '', clientSecret: '', redirectUri: 'http://127.0.0.1:8888/callback', code: '', refreshToken: '' },
    youtube: { apiKey: '' },
    apple: { developerToken: '', storefront: 'es' },
    busy: null, error: {},
  };

  function musicField(provider, key, label, { type = 'text', placeholder = '' } = {}) {
    const input = h('input', { type, spellcheck: 'false', autocomplete: 'off', placeholder, value: mus[provider][key] });
    input.addEventListener('input', () => { mus[provider][key] = input.value; });
    return h('label.field', h('span', label), input);
  }

  function musicProvider(provider, title, blurb, fields, steps) {
    const info = state.info.music?.providers?.[provider] || {};
    const connect = async () => {
      mus.busy = provider; mus.error[provider] = null; rerender();
      try {
        state.info = await call('music.connect', { provider, fields: { ...mus[provider] } });
        for (const key of ['password', 'clientSecret', 'code', 'refreshToken', 'apiKey', 'developerToken']) {
          if (mus[provider][key] !== undefined) mus[provider][key] = '';
        }
        toast(t('{service} connected', { service: title }));
      } catch (e) { mus.error[provider] = e.message; }
      mus.busy = null;
      rerender();
    };
    const disconnectProvider = async () => {
      try {
        state.info = await call('music.disconnect', { provider });
        toast(t('{service} disconnected', { service: title }));
      } catch (e) { toast(e.message, true); }
      rerender();
    };
    return section(title,
      h('p.note', blurb),
      info.configured
        ? h('div.device', h('span.dot.on'), h('div', h('b', t('Connected')),
          h('span', provider === 'navidrome' ? [info.url, info.username].filter(Boolean).join(' · ') : '')),
          h('button.btn', { onclick: disconnectProvider }, t('Disconnect')))
        : null,
      fields,
      steps ? h('ol.steps', steps.map((step) => h('li', step))) : null,
      h('button.btn.primary.wide', { onclick: connect, disabled: !isNative || mus.busy === provider },
        mus.busy === provider ? t('Connecting…') : info.configured ? t('Reconnect') : t('Connect')),
      mus.error[provider] ? h('p.note.bad', mus.error[provider]) : null);
  }

  function music() {
    const authorizeSpotify = async () => {
      try {
        const { url } = await call('music.authorizeUrl', {
          clientId: mus.spotify.clientId.trim(), redirectUri: mus.spotify.redirectUri.trim(),
        });
        window.open(url, '_blank');
      } catch (e) { toast(e.message, true); }
    };
    return [
      h('p.note', t('Search from a speaker’s card and play there. Credentials stay in the bridge, encrypted; they are never sent back to this screen.')),
      musicProvider('navidrome', 'Navidrome',
        t('Your own library, through the Subsonic API. Search works at once; the speaker streams from your server.'),
        [
          musicField('navidrome', 'url', t('Address'), { type: 'url', placeholder: 'http://nuc.local:4533' }),
          musicField('navidrome', 'username', t('Username')),
          musicField('navidrome', 'password', t('Password'), { type: 'password' }),
          musicField('navidrome', 'streamUrl', t('Stream address (optional)'), { type: 'url', placeholder: 'https://navidrome.example.com' }),
        ],
        [t('Use the same username and password as in Navidrome. The address must be reachable from the bridge; if the speaker cannot reach it (for example a Docker-internal name), set the stream address to one the speaker can open, such as the public address.')]),
      musicProvider('spotify', 'Spotify',
        t('Search the catalogue and play through Spotify Connect on the speaker with the same name. Premium is required to play.'),
        [
          musicField('spotify', 'clientId', 'Client ID'),
          musicField('spotify', 'clientSecret', 'Client Secret', { type: 'password' }),
          musicField('spotify', 'redirectUri', t('Redirect URI'), { type: 'url' }),
          h('button.btn.wide', { onclick: authorizeSpotify, disabled: !isNative }, t('Open Spotify authorization')),
          musicField('spotify', 'code', t('Authorization code')),
          musicField('spotify', 'refreshToken', t('…or a refresh token'), { type: 'password' }),
        ],
        [
          t('At developer.spotify.com create an app and add the redirect URI above to its settings.'),
          t('Paste its Client ID and Secret here, open the authorization, accept, and copy the code from the address you land on (after ?code=).'),
          t('Paste the code here and press Connect. The speaker must appear in Spotify Connect with the same name as its card.'),
        ]),
      musicProvider('youtube', 'YouTube',
        t('Search YouTube music videos and play them on the speaker as a URL. Cast speakers handle this best; others may refuse.'),
        [musicField('youtube', 'apiKey', t('YouTube Data API v3 key'), { type: 'password' })],
        [t('In Google Cloud Console create a project, enable “YouTube Data API v3” and create an API key. There is no official YouTube Music API; this searches YouTube’s music category.')]),
      musicProvider('apple', 'Apple Music',
        t('Catalogue search with a MusicKit developer token. Playing on a speaker is not possible from here: MusicKit only plays in the browser, so use AirPlay from the Music app.'),
        [
          musicField('apple', 'developerToken', t('MusicKit developer token'), { type: 'password' }),
          musicField('apple', 'storefront', t('Storefront'), { placeholder: 'es' }),
        ],
        [t('The token needs an Apple Developer account (MusicKit key, signed as a JWT). Without one, leave this unconnected.')]),
    ];
  }

  /* ---------- detail screen ---------- */

  function detail(id, smartLifePanel) {
    if (id === 'smartlife') return smartLifePanel();
    if (id === 'homeassistant') return homeAssistant();
    if (id === 'hue') return hue();
    if (id === 'ikea') return ikea();
    if (id === 'homebridge') return homebridge();
    if (id === 'aqara') return aqara();
    if (id === 'go2rtc') return go2rtc();
    if (id === 'roborock') return roborock();
    if (id === 'tv') return tvs();
    if (id === 'computers') return computers();
    if (id === 'consoles') return consoles();
    if (id === 'music') return music();
    return homeKit();
  }

  /* ---------- linking a lamp or an AC ---------- */

  function optionLabel(d) {
    const name = d.room ? `${d.name} — ${d.room}` : d.name;
    return d.online ? name : t('{device} (offline)', { device: name });
  }

  function picker(kind, current, include = () => true) {
    const select = h('select');
    select.append(h('option', { value: '' }, kind === 'sensor' ? t('None — estimated') : kind === 'camera' ? t('Not linked — demo camera') : kind === 'tv' ? t('Not linked — demo TV') : kind === 'contact' ? t('Not linked — simulated state') : kind === 'blind' ? t('Not linked — simulated blind') : t('Not linked — simulated')));
    let found = false;
    for (const id of offered()) {
      const list = devicesOf(id).filter((d) => (d.kind === kind || d.also?.includes(kind)) && include(d));
      if (!list.length) continue;
      select.append(h('optgroup', { label: SERVICES[id].name }, list.map((d) => {
        const value = `${d.service}|${d.id}`;
        if (value === current) found = true;
        return h('option', { value }, optionLabel(d));
      })));
    }
    if (current && !found) {
      const [service, id] = current.split('|');
      const label = kind === 'camera' && service === 'homekit' && state.info.homekit?.remote
        ? t('Apple Home camera (iPhone or iPad)')
        : t('{service}: {id} (not found now)', { service: SERVICES[service]?.short || service, id });
      select.append(h('option', { value: current }, label));
    }
    select.value = current;
    return select;
  }

  const find = (value) => (state.devices || []).find((d) => `${d.service}|${d.id}` === value);

  function bindDeviceSelect(item, kind, select, { snapshot, changed }) {
    select.addEventListener('change', () => {
      snapshot();
      const value = select.value;
      const [nextService] = value ? value.split('|') : [];
      delete item.link;
      if (value && !(kind === 'camera' && nextService === 'aqara')) delete item.stream;
      if (item.tuya) {
        for (const key of ['deviceId', 'sceneSwitch', 'keys', 'homeId']) delete item.tuya[key];
        if (!Object.keys(item.tuya).length) delete item.tuya;
      }
      const device = find(value);
      if (value) {
        const [service, id] = value.split('|');
        if (service === 'smartlife') item.tuya = { ...(item.tuya || {}), deviceId: id };
        else item.link = { service, id };
        // Smart Life sensors only work beside a Smart Life AC.
        if (service !== 'smartlife' && item.tuya) delete item.tuya;
      }
      let note = null;
      if (device && kind === 'light' && device.capabilities) {
        item.capabilities = [...device.capabilities];
        note = device.capabilities.length
          ? t('Matched what it can do: {capabilities}', { capabilities: device.capabilities.map((c) => CAPABILITY_LABEL[c] || c).join(', ') })
          : t('Matched: an on/off switch');
      }
      if (device && kind === 'ac' && device.min != null) { item.min = Math.round(device.min); item.max = Math.round(device.max); }
      changed(note);
    });
  }

  function inlinePicker(item, kind, hooks) {
    if (anyConnected() && !state.devices && !state.loading) setTimeout(() => load({ quiet: true }), 0);
    const link = linkOf(item);
    const current = link ? `${link.service}|${link.id}` : '';
    const select = picker(kind, current);
    bindDeviceSelect(item, kind, select, hooks);
    return select;
  }

  /** The "Real device" section of a lamp, an AC, a camera or a robot vacuum. `changed(note)` reports the change. */
  function deviceSection(item, kind, { snapshot, changed }) {
    const link = linkOf(item);
    const current = link ? `${link.service}|${link.id}` : '';
    if (!anyConnected()) {
      return section(t('Real device'),
        h('p.note', kind === 'tv' ? t('A demo TV. Pair your TV under Connections → TVs, or connect Smart Life (for an IR remote), Home Assistant or Homebridge to control the real one.')
          : kind === 'vacuum' ? t('Simulated. Connect Roborock, Home Assistant or Smart Life to control the real robot.')
          : t('Simulated. Connect Smart Life, Home Assistant, Philips Hue, Homebridge or Apple Home to control the real one.')),
        h('button.btn.wide', { onclick: () => onOpen(null) }, icon('link', 14), t('Open Connections')));
    }
    if (!state.devices && !state.loading) setTimeout(() => load({ quiet: true }), 0);
    const select = picker(kind, current);
    bindDeviceSelect(item, kind, select, { snapshot, changed });
    const device = find(current);
    const info = device ? [SERVICES[device.service].name, device.detail, device.room].filter(Boolean).join(' · ')
      : current && state.devices
        ? (kind === 'camera' && link?.service === 'homekit' && state.info.homekit?.remote
          ? t('Apple Home camera · watch live on iPhone or iPad')
          : t('This device was not found in its platform right now.'))
        : state.loading ? t('Loading your devices…') : '';
    const offline = device && !device.online;
    return section(t('Real device'),
      h('label.field', h('span', t('Device')), select),
      info ? h(`p.note${offline ? '.bad' : ''}`, offline ? `${info} · ${t('offline')}` : info) : null,
      item.tuya?.sceneSwitch ? h('p.note', t('On/off sends the linked Smart Life Tap-to-Run IR commands. Power state is estimated.')) : null,
      device?.service === 'homekit' && state.info.homekit?.remote ? h('p.note', t('Switched from your iPhone; simulated on this Mac.')) : null,
      Object.keys(state.errors).length ? h('p.note.bad', Object.entries(state.errors).map(([s, e]) => `${SERVICES[s]?.name || s}: ${e}`).join(' · ')) : null);
  }

  // The keys an IR TV remote can have, in the order its section lists them.
  const IR_KEYS = [
    ['power', t('Power')], ['powerOn', t('Turn on')], ['powerOff', t('Turn off')],
    ['volumeUp', t('Louder')], ['volumeDown', t('Quieter')], ['mute', t('Mute')],
    ['channelUp', t('Channel up')], ['channelDown', t('Channel down')],
    ['up', t('Up')], ['down', t('Down')], ['left', t('Left')], ['right', t('Right')], ['ok', t('OK')],
    ['back', t('Back')], ['home', t('Home screen')], ['menu', t('Menu')], ['input', t('Input')],
    ['playpause', t('Play or pause')], ['info', t('Info')], ['settings', t('Settings')],
  ];
  const sceneState = { list: null, loading: false, error: null };

  async function loadScenes() {
    if (sceneState.loading || !isNative) return;
    sceneState.loading = true;
    try {
      sceneState.list = (await call('smartlife.scenes')).scenes || [];
      sceneState.error = null;
    } catch (e) {
      sceneState.error = e.message;
    }
    sceneState.loading = false;
    rerender();
  }

  /**
   * An IR TV's keys learned by the blaster: each one is a Smart Life Tap-to-Run that sends it.
   * Needed for a learned (DIY) remote; for a remote from the library it adds keys it lacks.
   */
  function irKeysSection(item, { snapshot, changed }) {
    const deviceId = item.tuya?.deviceId;
    if (!deviceId) return null;
    const device = find(`smartlife|${deviceId}`);
    const learned = device ? device.category === 'infrared_diy' : Boolean(item.tuya.keys);
    if (!device?.infrared && !item.tuya.keys) return null;
    if (!sceneState.list && !sceneState.error && !sceneState.loading) setTimeout(loadScenes, 0);
    const keys = item.tuya.keys || {};
    // The scenes that drive this remote first, then the rest of the account's.
    const scenes = [...(sceneState.list || [])].sort((a, b) =>
      Number((b.devices || []).includes(deviceId)) - Number((a.devices || []).includes(deviceId)) || a.name.localeCompare(b.name, locale));
    const own = scenes.filter((sc) => (sc.devices || []).includes(deviceId));
    const others = scenes.filter((sc) => !(sc.devices || []).includes(deviceId));
    const sceneSelect = (key) => {
      const select = h('select');
      select.append(h('option', { value: '' }, learned ? t('Not linked') : t('From the remote')));
      const option = (sc) => h('option', { value: sc.id }, sc.name);
      if (own.length) select.append(h('optgroup', { label: t('Sends with this remote') }, own.map(option)));
      if (others.length) select.append(h('optgroup', { label: own.length ? t('Other Tap-to-Run') : t('Tap-to-Run') }, others.map(option)));
      if (keys[key] && !scenes.some((sc) => sc.id === keys[key])) select.append(h('option', { value: keys[key] }, t('{id} (not found now)', { id: keys[key] })));
      select.value = keys[key] || '';
      select.addEventListener('change', () => {
        snapshot();
        const next = { ...(item.tuya.keys || {}) };
        const scene = scenes.find((sc) => sc.id === select.value);
        if (select.value) next[key] = select.value; else delete next[key];
        if (Object.keys(next).length) item.tuya.keys = next; else delete item.tuya.keys;
        if (scene) item.tuya.homeId = scene.homeId;
        if (!item.tuya.keys) delete item.tuya.homeId;
        changed();
      });
      return select;
    };
    const linked = Object.keys(keys).length;
    const rows = IR_KEYS.map(([key, label]) => h('label.field', h('span', label), sceneSelect(key)));
    const intro = learned
      ? t('A remote whose keys the IR blaster learned. In Smart Life, make a Tap-to-Run for each key that sends it, then pick them here.')
      : t('A remote from Smart Life’s library: its keys work as they are. A key it lacks can be learned and sent by a Tap-to-Run.');
    const body = [h('p.note', intro)];
    if (sceneState.error) body.push(h('p.note.bad', sceneState.error), h('button.btn.wide', { onclick: () => { sceneState.error = null; loadScenes(); } }, t('Try again')));
    else if (!sceneState.list) body.push(h('p.note', t('Loading your Tap-to-Run scenes…')));
    else if (!scenes.length) body.push(h('p.note', t('No Tap-to-Run scenes in Smart Life yet.')));
    if (sceneState.list && scenes.length) {
      // A library remote keeps the list folded: it rarely needs any.
      body.push(learned || linked ? h('div.fields', rows)
        : h('details.advanced.ir-keys', h('summary', t('Learned keys')), h('div.fields', rows)));
    }
    body.push(h('p.note', t('IR goes one way: the TV never says whether it is on, so the panel shows its best guess.')));
    return section(learned ? t('Learned keys') : t('Infrared remote'), ...body);
  }

  /** A camera's "Real camera" section: a camera of a connected platform, or its own stream address. */
  function cameraSection(item, hooks) {
    const own = streamOf(item) || item.stream?.url || '';
    const url = h('input', { type: 'text', inputmode: 'url', placeholder: 'rtsp://user:pass@192.168.1.20:8554/stream', value: own, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' });
    const kind = h('select',
      h('option', { value: '' }, t('Recognise by the address')),
      h('option', { value: 'rtsp' }, t('RTSP stream (ffmpeg)')),
      h('option', { value: 'hls' }, t('HLS video (.m3u8)')),
      h('option', { value: 'mjpeg' }, t('MJPEG stream')),
      h('option', { value: 'jpeg' }, t('Still picture, refreshed')));
    kind.value = item.stream?.kind || '';
    const apply = () => {
      hooks.snapshot();
      const value = url.value.trim();
      if (!value) delete item.stream;
      else {
        item.stream = { url: value, ...(kind.value ? { kind: kind.value } : {}) };
        if (item.link?.service !== 'aqara') delete item.link;
        if (item.tuya) delete item.tuya;
      }
      hooks.changed(value && !/^(https?|rtsps?):\/\//i.test(value) ? t('A stream address starts with http://, https://, rtsp:// or rtsps://') : null);
    };
    url.addEventListener('change', apply);
    kind.addEventListener('change', apply);
    const platform = anyConnected() ? deviceSection(item, 'camera', hooks) : section(t('Real camera'),
      h('p.note', t('A demo camera: it films the 3D model. Connect Home Assistant, go2rtc, Aqara or Smart Life, or Apple Home on iPhone or iPad, or enter its stream address below.')),
      h('button.btn.wide', { onclick: () => onOpen(null) }, icon('link', 14), t('Open Connections')));
    return [platform, section(t('Stream address'),
      h('label.field', h('span', t('Address')), url),
      h('label.field', h('span', t('Kind')), kind),
      h('p.note', t('For a camera on your network that serves its own picture: an RTSP stream (Aqara G5 Pro, G410, G100, G350, G400…), an HLS playlist, an MJPEG stream or a JPEG snapshot. You can also combine an Aqara Cloud camera link (for privacy/PTZ controls) with its local rtsp:// address.')))];
  }

  /** An AC's thermometer: any platform's sensor (a Smart Life one only beside a Smart Life AC). */
  function sensorSection(item, { snapshot, changed }) {
    const link = linkOf(item);
    const current = item.sensor?.id ? `${item.sensor.service}|${item.sensor.id}`
      : item.tuya?.sensorId ? `smartlife|${item.tuya.sensorId}` : '';
    const select = picker('sensor', current, (d) => d.service !== 'smartlife' || link?.service === 'smartlife');
    select.addEventListener('change', () => {
      snapshot();
      delete item.sensor;
      if (item.tuya) delete item.tuya.sensorId;
      const [service, id] = select.value ? select.value.split('|') : [];
      if (service === 'smartlife') item.tuya = { ...(item.tuya || {}), sensorId: id };
      else if (service) item.sensor = { service, id };
      changed();
    });
    return section(t('Room temperature'),
      h('label.field', h('span', t('Thermometer')), select),
      h('p.note', t('A temperature sensor in the same room. Without one, the AC’s own reading is used, or the temperature is estimated.')));
  }

  /** A door/window's real devices: a contact sensor for its state (read-only)
   *  and, for a window with a blind, the cover that drives it. */
  function openingSection(item, { snapshot, changed }) {
    if (!anyConnected()) {
      return section(t('Real devices'),
        h('p.note', t('Simulated. Connect Home Assistant to show the real state from a contact sensor and drive a real blind.')),
        h('button.btn.wide', { onclick: () => onOpen(null) }, icon('link', 14), t('Open Connections')));
    }
    if (!state.devices && !state.loading) setTimeout(() => load({ quiet: true }), 0);
    const bindLink = (field, kind) => {
      const current = item[field]?.id ? `${item[field].service}|${item[field].id}` : '';
      const select = picker(kind, current);
      select.addEventListener('change', () => {
        snapshot();
        const [service, id] = select.value ? select.value.split('|') : [];
        if (service) item[field] = { service, id };
        else delete item[field];
        changed();
      });
      return select;
    };
    const nodes = (item.type === 'window' || item.type === 'door') && item.panes === 2
      ? [
        h('label.field', h('span', t('Left contact sensor')), bindLink('link', 'contact')),
        h('label.field', h('span', t('Right contact sensor')), bindLink('link2', 'contact')),
        h('p.note', item.type === 'door' ? t('Each leaf reports open or closed. The door itself is only shown, never opened from the panel.') : t('Each sash reports open or closed. The window itself is only shown, never opened from the panel.')),
      ]
      : [
        h('label.field', h('span', t('Contact sensor')), bindLink('link', 'contact')),
        h('p.note', t('Reports open or closed. The door or window itself is only shown, never opened from the panel.')),
      ];
    const blindCount = !(item.type === 'window' || (item.type === 'door' && item.glass === true)) ? 0
      : item.blinds === 2 ? 2 : item.blinds === 1 || item.blind === true ? 1 : 0;
    if (blindCount === 1) {
      nodes.push(
        h('label.field', h('span', t('Blind cover')), bindLink('blindLink', 'blind')),
        h('p.note', t('The motorised blind or shutter on this opening, driven by position from the panel.')));
    } else if (blindCount === 2) {
      nodes.push(
        h('label.field', h('span', t('Left blind cover')), bindLink('blindLink', 'blind')),
        h('label.field', h('span', t('Right blind cover')), bindLink('blindLink2', 'blind')),
        h('p.note', t('The motorised blinds on this opening, driven by position from the panel.')));
    }
    if (Object.keys(state.errors).length) {
      nodes.push(h('p.note.bad', Object.entries(state.errors).map(([sv, e]) => `${SERVICES[sv]?.name || sv}: ${e}`).join(' · ')));
    }
    return section(t('Real devices'), ...nodes);
  }

  /** "id → plan item name" for every device the plan links, to mark them in the lists. */
  function usedMap(doc) {
    const out = new Map();
    for (const d of [...doc.lights, ...doc.acs, ...(doc.cameras || []), ...(doc.vacuums || []), ...(doc.tvs || []), ...(doc.openings || [])]) {
      const l = linkOf(d);
      if (l) out.set(`${l.service}|${l.id}`, d.name || d.id);
      if (d.sensor?.id) out.set(`${d.sensor.service}|${d.sensor.id}`, t('{name} · room', { name: d.name || d.id }));
      if (d.tuya?.sensorId) out.set(`smartlife|${d.tuya.sensorId}`, t('{name} · room', { name: d.name || d.id }));
      if (d.link2?.id) out.set(`${d.link2.service}|${d.link2.id}`, d.name || d.id);
      if (d.blindLink?.id) out.set(`${d.blindLink.service}|${d.blindLink.id}`, t('{name} · blind', { name: d.name || d.id }));
      if (d.blindLink2?.id) out.set(`${d.blindLink2.service}|${d.blindLink2.id}`, t('{name} · blind', { name: d.name || d.id }));
    }
    return out;
  }

  /** A TV's real systems: one set can host several (webOS + Chromecast +
   *  Apple TV), so every linked system is a checkbox, not a single choice. */
  function tvSection(item, { snapshot, changed }) {
    if (!anyConnected()) return deviceSection(item, 'tv', { snapshot, changed });
    if (!state.devices && !state.loading) setTimeout(() => load({ quiet: true }), 0);
    const current = new Set((item.links?.length ? item.links : item.link ? [item.link] : [])
      .map((l) => `${l.service}|${l.id}`));
    const rows = [];
    for (const id of offered()) {
      for (const d of devicesOf(id).filter((x) => x.kind === 'tv' || x.also?.includes('tv'))) {
        const value = `${d.service}|${d.id}`;
        const box = h('input', { type: 'checkbox' });
        box.checked = current.has(value);
        box.addEventListener('change', () => {
          snapshot();
          if (box.checked) current.add(value); else current.delete(value);
          const links = [...current].map((v) => { const [service, did] = v.split('|'); return { service, id: did }; });
          if (links.length) { item.links = links; item.link = links[0]; }
          else { delete item.links; delete item.link; }
          changed();
        });
        const brand = tvBrand(`${d.name || ''} ${d.detail || ''} ${SERVICES[id].name}`);
        rows.push(h('label.tv-system-row', box,
          h('span.tv-system-badge', { vars: { '--a': brand.color } }, brand.mark),
          h('span.tv-system-text',
            h('span.tv-system-name', optionLabel(d)),
            h('span.tv-system-detail', SERVICES[id].name))));
      }
    }
    return section(t('Real devices'),
      rows.length ? rows : h('p.note', state.loading ? t('Loading your devices…') : t('Not linked — demo TV')),
      h('p.note', t('One TV can host several systems (webOS, Chromecast, Apple TV…). Link them all: the one playing is the one shown and controlled.')));
  }

  return {
    state, load, refreshInfo, sidebarRow, overview, detail, tile, deviceSection, tvSection, inlinePicker, irKeysSection, sensorSection, cameraSection, openingSection, usedMap,
    connected, anyConnected, stopPairing,
    title: (id) => SERVICES[id]?.name,
    blurb: (id) => LOOK[id]?.blurb,
  };
}
