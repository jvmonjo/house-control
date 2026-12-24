import { loadRawConfig, normalize, isLinked } from './config.js';
import { createStore } from './store.js';
import { createWorld } from './three/world.js';
import { createPanel } from './ui/panel.js';
import { createAgent } from './agent/tools.js';
import { h, openMenu } from './ui/dom.js';
import { phoneLayout, bridgeDesktopLayout, sameLayout } from './ui/layout.js';
import { icon } from './ui/icons.js';
import { isNativeShell, isBridge, bridgePermissions, isPhone, isPad, post, call, incoming, haptic } from './bridge.js';
import { publishWidgets, runWidgetAction } from './widgets.js';
import { t } from './i18n.js';
import { weatherKind, WEATHER_LABELS } from './weather.js';

const DEMO_PLANS = [
  { id: 'home', name: t('Demo · Apartment') },
  { id: 'studio', name: t('Demo · Studio') },
  { id: 'house', name: t('Demo · House on two floors') },
];
const STAGE_INSETS = [62, 50]; // header above, panel overlap below

const app = document.getElementById('app');
if (isNativeShell) document.documentElement.classList.add('native');
if (isBridge) document.documentElement.classList.add('bridge');
if (isPhone) document.documentElement.classList.add('ios');
if (isPad) document.documentElement.classList.add('ipad');
if (isBridge && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// ?safeTop=62&safeBottom=34 stands in for a phone's safe areas when its layout is looked at in a browser.
for (const edge of ['top', 'bottom']) {
  const px = Number(new URLSearchParams(location.search).get(edge === 'top' ? 'safeTop' : 'safeBottom'));
  if (isPhone && px) document.documentElement.style.setProperty(`--safe-${edge}-preview`, `${px}px`);
}

// Height of the status bar / Dynamic Island on a phone; 0 everywhere else.
function safeAreaTop() {
  const probe = document.body.appendChild(h('div', { style: { position: 'fixed', paddingTop: 'var(--safe-top-preview, env(safe-area-inset-top, 0px))' } }));
  const top = parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return top;
}

function fatal(title, error) {
  console.error(error);
  // Never a dead end: offer every other home (and the demos) right here,
  // plus deleting the broken one, so a bad plan cannot lock the app.
  const boot = window.__HOUSE_BOOT__;
  const homes = boot?.homes || [];
  const current = boot?.plan;
  const actions = [];
  for (const home of homes.filter((home) => home.id !== current)) {
    actions.push(h('button.fatal-btn', {
      onclick: () => post('selectPlan', { plan: home.id }),
    }, home.name));
  }
  for (const demo of DEMO_PLANS) {
    actions.push(h('button.fatal-btn', {
      onclick: () => {
        if (isNativeShell || isBridge) post('selectPlan', { plan: demo.id });
        else location.search = `?plan=${demo.id}`;
      },
    }, demo.name));
  }
  const broken = homes.find((home) => home.id === current);
  if (isBridge && bridgePermissions?.planWrite && broken && homes.length > 1) {
    actions.push(h('button.fatal-btn.danger', {
      onclick: async () => {
        if (!window.confirm(t('Delete “{name}” and its floor plan?', { name: broken.name }))) return;
        await call('homes.delete', { id: broken.id }).catch(() => {});
        location.reload();
      },
    }, t('Delete home…')));
  }
  app.replaceChildren(h('div.fatal', h('h1', title),
    t('The floor plan could not be loaded. Fix the file and reload, or pick another plan from the menu bar icon.'),
    h('code', String(error?.message || error)),
    actions.length ? h('div.fatal-actions', actions) : null));
  post('ready', { error: String(error?.message || error) });
}

async function boot() {
  let config;
  let raw;
  try {
    raw = await loadRawConfig();
    config = normalize(structuredClone(raw));
  } catch (error) {
    fatal(t('Could not open this home'), error);
    return;
  }

  const store = createStore(config);
  const linked = [...config.lights, ...config.acs, ...config.vacuums, ...config.tvs].some(isLinked);
  // Never invent a starting state for real hardware: it reports its own.
  if (!store.restored && !linked) {
    // First launch: start with something worth looking at.
    const first = config.scenes.find((s) => s.id === 'cozy') || config.scenes[1] || config.scenes[0];
    if (first) store.applyScene(first.id);
    if (config.acs[0]) store.setAC(config.acs[0].id, { on: true, target: 23 });
  }

  let world;
  const panel = createPanel(app, config, store, {
    onFocus: (target) => world?.focus(target),
    onControlsToggle: () => applyInsets(),
    onMenu: (anchor, reason) => {
      if (reason === 'escape') post('close');
      else if (reason === 'agent') post('openAgent');
      else if (isPhone && isNativeShell) post('openSettings'); // plans, sync and sign-in are native screens there
      else planMenu(anchor);
    },
  });

  try {
    world = createWorld(panel.canvas, config, store, {
      level: savedLevel(config),
      onLevel(id) {
        panel.levelShown(id);
        try { localStorage.setItem(levelKey(config), id); } catch { /* private mode */ }
      },
      onHover: panel.showTooltip,
      onView: panel.viewMoved,
      onLongPick(target) {
        if (target?.kind === 'light') { haptic('medium'); panel.openSheet(target); }
      },
      onPick(target) {
        if (!target) return;
        if (target.kind === 'light') { haptic('light'); store.toggleLight(target.id); }
        else if (['ac', 'camera', 'vacuum', 'tv', 'opening', 'appliance', 'speaker'].includes(target.kind)) panel.openSheet(target);
        else if (target.kind === 'room') panel.selectRoom(target.id);
      },
    });
  } catch (error) {
    fatal(t('3D view failed to start'), error);
    return;
  }


  // Daylight by the hour + real weather (Open-Meteo, no key), two
  // independent toggles in the house menu, kept per home.
  // Testing overrides (undocumented): ?hour=12&weather=rain|storm|snow|fog|clear|cloudy&wind=40
  const atmoKey = `house.atmosphere:${config.name}`;
  const atmoPrefs = (() => {
    try { return JSON.parse(localStorage.getItem(atmoKey) || '{}'); } catch { return {}; }
  })();
  const params = new URLSearchParams(location.search);
  const hourOverride = params.has('hour') ? Number(params.get('hour')) : null;
  const weatherOverride = params.get('weather');
  let weatherNow = weatherOverride
    ? { kind: weatherOverride, wind: Number(params.get('wind') || 0), temp: null }
    : null;
  const weatherChip = h('div.weather-chip');
  weatherChip.hidden = true;
  app.append(weatherChip);
  function applyAtmosphere() {
    world?.setAtmosphere({
      daylight: Boolean(atmoPrefs.daylight),
      weather: atmoPrefs.weather ? weatherNow : null,
      hour: hourOverride,
    });
    const show = Boolean(atmoPrefs.weather && weatherNow);
    weatherChip.hidden = !show;
    if (show) {
      weatherChip.textContent = t(WEATHER_LABELS[weatherNow.kind] || 'Cloudy')
        + (weatherNow.temp != null ? ` · ${Math.round(weatherNow.temp)}°` : '')
        + ((weatherNow.wind || 0) >= 18 ? ` · ${t('Wind')} ${Math.round(weatherNow.wind)} km/h` : '');
    }
  }
  function saveAtmo() {
    try { localStorage.setItem(atmoKey, JSON.stringify(atmoPrefs)); } catch { /* private mode */ }
    applyAtmosphere();
    if (atmoPrefs.weather && !weatherOverride) fetchWeather();
  }
  let weatherTimer = 0;
  async function fetchWeather() {
    const coords = await new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve([pos.coords.latitude, pos.coords.longitude]),
        () => resolve(null), { timeout: 4000, maximumAge: 3600000 });
    });
    const [lat, lon] = coords || [39.47, -0.38]; // València fallback
    try {
      const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code,wind_speed_10m,is_day`);
      const data = await res.json();
      const cur = data?.current;
      if (cur) {
        weatherNow = { kind: weatherKind(cur.weather_code), wind: cur.wind_speed_10m, temp: cur.temperature_2m };
        applyAtmosphere();
      }
    } catch { /* keep last/none, silently */ }
    clearTimeout(weatherTimer);
    if (atmoPrefs.weather && !weatherOverride) weatherTimer = setTimeout(fetchWeather, 15 * 60000);
  }
  setInterval(() => world?.refreshAtmosphere(), 60000);

  panel.attach(world);
  applyAtmosphere();
  if (atmoPrefs.weather && !weatherOverride) fetchWeather();

  // A phone stacks the stage over the controls; a wide or folded one (iPhone Duo) may put
  // them side by side or break them at the fold (ui/layout.js). The native app reports
  // the fold whenever the hinge moves.
  const root = document.documentElement;
  // ?fold=455,0,40,669 stands in for a half-folded iPhone Duo's fold (x,y,width,height) in a browser.
  const [fx, fy, fw, fh] = (new URLSearchParams(location.search).get('fold') || '').split(',').map(Number);
  let fold = window.__HOUSE_BOOT__?.fold || (fh ? { x: fx, y: fy, width: fw, height: fh } : null);
  let layout = null;
  let wasWide = innerWidth >= 600;
  function applyLayout() {
    if (!isPhone && !isBridge) return;
    const next = isPhone
      ? phoneLayout(innerWidth, innerHeight, fold, { pad: isPad })
      : bridgeDesktopLayout(innerWidth, innerHeight);
    if (isPhone) {
      const wide = innerWidth >= 600;
      // Opening a Duo replays the sweep the panel plays when it appears.
      if (layout && wide && !wasWide) world.intro();
      wasWide = wide;
    }
    if (sameLayout(layout, next)) return;
    const moved = layout && layout.kind !== next.kind;
    layout = next;
    root.classList.toggle('split', next.kind === 'split');
    root.classList.toggle('table', next.kind === 'table');
    for (const [name, px] of [['--split-start', next.start], ['--split-end', next.end]]) {
      if (px == null) root.style.removeProperty(name);
      else root.style.setProperty(name, `${Math.round(px)}px`);
    }
    if (moved) { panel.relayout(); applyInsets(); } else panel.refit();
  }
  incoming.setFold = (rect) => { fold = rect || null; applyLayout(); };
  window.addEventListener('resize', applyLayout);
  applyLayout();

  // On a phone the header sits lower (status bar) but is closer to the model; with the
  // stage to itself (beside the controls, or above the fold) nothing covers its foot.
  // The floor buttons of a home on several floors sit under the model: it moves up clear of them.
  const floorsInset = config.levels.length > 1 ? 44 : 0;
  function applyInsets() {
    if (!world) return;
    // With the controls hidden the plan owns the whole screen: nothing
    // covers its foot but the floor buttons of a multi-floor home.
    const hidden = panel.controlsHidden;
    if (isPhone) world.setInsets(50 + safeAreaTop(), (layout?.kind === 'stack' && !hidden ? 36 : 0) + floorsInset);
    else if (isBridge && layout?.kind === 'split') world.setInsets(72 + safeAreaTop(), 20 + floorsInset);
    else if (isBridge) world.setInsets(STAGE_INSETS[0] + safeAreaTop(), (hidden ? 20 : STAGE_INSETS[1]) + floorsInset);
    else world.setInsets(STAGE_INSETS[0], (hidden ? 20 : STAGE_INSETS[1]) + floorsInset);
  }
  applyInsets();
  new ResizeObserver(() => (isPhone || isBridge ? applyInsets() : world.resize())).observe(panel.canvas);

  const show = () => { world.setRunning(true); world.intro(); };
  const hide = () => { world.setRunning(false); };
  incoming.shown = show;
  incoming.hidden = () => { hide(); panel.closeSheet(); if (panel.room !== 'all') panel.selectRoom('all'); };
  incoming.setNotch = (x) => panel.setNotch(x);
  if (isPhone) {
    // Swiping in from the left edge goes back from a device sheet, as it does everywhere on iOS
    // (beside the 3D stage, from the sheet's own left edge).
    let edge = null;
    window.addEventListener('pointerdown', (ev) => {
      const left = layout?.kind === 'split' ? layout.end : 0;
      edge = ev.clientX >= left && ev.clientX - left < 28 ? { x: ev.clientX, y: ev.clientY } : null;
    }, true);
    window.addEventListener('pointerup', (ev) => {
      const swiped = edge && ev.clientX - edge.x > 56 && Math.abs(ev.clientY - edge.y) < 80;
      edge = null;
      if (swiped && panel.closeSheet()) haptic('light');
    }, true);
    window.addEventListener('pointercancel', () => { edge = null; }, true);
  }
  incoming.applyRemote = (update) => store.applyRemote(update);
  incoming.adopt = (state) => store.adopt(state);
  incoming.share = () => store.share();
  // Widgets and controls: what they changed while the app was away is run here, where it
  // reaches the devices; a widget's tap on a lamp or a scene opens that in the panel.
  incoming.widget = (actions) => {
    store.source = 'Widget';
    try {
      for (const action of [].concat(actions)) runWidgetAction(store, config, action);
    } finally {
      store.source = null;
    }
  };
  incoming.openDevice = (id) => {
    if (store.acCfg.has(id)) panel.openSheet({ kind: 'ac', id });
    else if (store.cameraCfg.has(id)) panel.openSheet({ kind: 'camera', id });
    else if (store.vacuumCfg.has(id)) panel.openSheet({ kind: 'vacuum', id });
    else if (store.tvCfg.has(id)) panel.openSheet({ kind: 'tv', id });
    else if (store.lightCfg.has(id)) panel.openSheet({ kind: 'light', id });
    else if (config.rooms.some((r) => r.id === id)) { panel.closeSheet(); panel.selectRoom(id); }
  };
  // AI Access: an AI assistant's requests are run here, where the state of every device lives.
  const agent = createAgent({
    store, config, raw,
    render: (room) => renderShot(config, store, room),
    onAction: ({ client, summary }) => { if (summary) panel.toast(summary, client || t('AI')); },
  });
  incoming.agent = async (request) => {
    store.source = request.client || 'AI'; // the other views say who made the change
    try {
      return JSON.stringify(await agent.handle(request));
    } finally {
      store.source = null;
    }
  };
  incoming.agentLive = (live) => panel.setAgentLive(Boolean(live));
  panel.setAgentLive(Boolean(window.__HOUSE_BOOT__?.agentLive));
  // 'on', 'off' or 'needsApproval' (switched on, waiting to be allowed in System Settings).
  let openAtLogin = window.__HOUSE_BOOT__?.openAtLogin || 'off';
  incoming.openAtLogin = (state) => { openAtLogin = state; };

  store.onTimerFired = (id) => {
    const name = store.acCfg.get(id)?.name || id;
    panel.toast(t('{name} switched off: the timer ran out', { name }));
  };
  store.onDeviceError = (id, message) => {
    const name = store.lightCfg.get(id)?.name || store.acCfg.get(id)?.name || store.vacuumCfg.get(id)?.name || store.tvCfg.get(id)?.name || id;
    panel.toast(t('{name}: {message}', { name, message }));
    haptic('error');
  };
  // The loop pauses whenever the page is hidden; any sign of life resumes it.
  const resume = () => { if (!document.hidden) world.setRunning(true); };
  document.addEventListener('visibilitychange', () => (document.hidden ? hide() : resume()));
  for (const type of ['focus', 'pageshow', 'pointermove', 'pointerdown']) window.addEventListener(type, resume, { passive: true });

  let bridgeToastShown = false;
  if (isBridge) {
    window.addEventListener('house:bridge-status', (ev) => {
      if (ev.detail?.status === 'reconnecting' && !bridgeToastShown) {
        bridgeToastShown = true;
        panel.toast(t('Reconnecting…'));
      } else if (ev.detail?.status === 'connected' && bridgeToastShown) {
        bridgeToastShown = false;
      }
    });
    incoming.planChanged = () => {
      panel.toast(t('Floor plan updated'));
      setTimeout(() => location.reload(), 600);
    };
    incoming.planError = (data) => {
      panel.toast(t('“{name}” could not be opened: {error}', {
        name: (window.__HOUSE_BOOT__?.homes || []).find((home) => home.id === data?.plan)?.name || data?.plan || '',
        error: data?.error || '',
      }));
    };
    const invalid = window.__HOUSE_BOOT__?.invalidPlan;
    if (invalid) {
      panel.toast(t('“{name}” could not be opened: {error}', { name: invalid.name, error: invalid.error }));
    }
  }

  function planMenu(anchor) {
    const current = window.__HOUSE_BOOT__?.plan ?? (new URLSearchParams(location.search).get('plan') || 'home');
    const items = DEMO_PLANS.map((p) => ({
      label: p.name,
      selected: p.id === current,
      icon: p.id === current ? icon('check', 16, 2.4) : null,
      action: () => {
        if (isNativeShell || isBridge) post('selectPlan', { plan: p.id });
        else location.search = `?plan=${p.id}`;
      },
    }));
    const homes = window.__HOUSE_BOOT__?.homes || [];
    for (const home of [...homes].reverse()) {
      items.unshift({
        label: home.name,
        selected: current === home.id,
        icon: current === home.id ? icon('check', 16, 2.4) : null,
        action: () => post('selectPlan', { plan: home.id }),
      });
    }
    if (isBridge && bridgePermissions?.planWrite) {
      const currentHome = homes.find((h) => h.id === current);
      items.push('-', {
        label: t('New home…'),
        action: async () => {
          const name = window.prompt(t('Name of the new home'));
          if (name?.trim()) await call('homes.create', { name: name.trim() }).catch((e) => panel.toast(e.message));
        },
      });
      if (currentHome) {
        items.push({
          label: t('Rename home…'),
          action: async () => {
            const name = window.prompt(t('Name of the home'), currentHome.name);
            if (name?.trim() && name.trim() !== currentHome.name) {
              await call('homes.rename', { id: currentHome.id, name: name.trim() }).catch((e) => panel.toast(e.message));
            }
          },
        });
        if (homes.length > 1) {
          items.push({
            label: t('Delete home…'),
            action: async () => {
              if (window.confirm(t('Delete “{name}” and its floor plan?', { name: currentHome.name }))) {
                await call('homes.delete', { id: currentHome.id }).catch((e) => panel.toast(e.message));
              }
            },
          });
        }
      }
    }
    items.push('-',
      {
        label: t('Daylight by time of day'),
        icon: atmoPrefs.daylight ? icon('check', 16, 2.4) : null,
        action: () => { atmoPrefs.daylight = !atmoPrefs.daylight; saveAtmo(); },
      },
      {
        label: t('Real weather'),
        icon: atmoPrefs.weather ? icon('check', 16, 2.4) : null,
        action: () => { atmoPrefs.weather = !atmoPrefs.weather; saveAtmo(); },
      });
    if (isNativeShell) {
      items.push('-',
        { label: t('Edit home…'), action: () => post('openEditor') },
        { label: t('AI access…'), action: () => post('openAgent') },
        { label: t('Load floor plan…'), action: () => post('loadPlan') },
        { label: t('Reveal plan file'), action: () => post('revealPlan') },
        '-',
        {
          label: openAtLogin === 'needsApproval' ? t('Open at login — allow in Settings…') : t('Open at login'),
          icon: openAtLogin === 'on' ? icon('check', 16, 2.4) : null,
          action: () => post('setOpenAtLogin', { on: openAtLogin !== 'on' }),
        },
        { label: t('Settings…'), action: () => post('openSettings') },
        { label: t('Quit House Control'), action: () => post('quit') });
    } else if (isBridge) {
      const bridgeItems = [];
      if (bridgePermissions?.servicesManage) bridgeItems.push({ label: t('Connections'), action: () => post('openEditor', { section: 'connections' }) });
      if (bridgePermissions?.planWrite) bridgeItems.push({ label: t('Link devices…'), action: () => post('openEditor', { section: 'devices' }) });
      if (bridgePermissions?.planWrite) bridgeItems.push({ label: t('Edit home…'), action: () => post('openEditor') });
      bridgeItems.push({
        label: bridgePermissions?.usersManage ? t('Users & security…') : t('Account…'),
        action: () => post('openAccount'),
      });
      items.push('-', ...bridgeItems);
      if (window.__HOUSE_BOOT__?.authEnabled) {
        items.push('-', {
          label: t('Sign out'),
          action: async () => {
            await fetch('./api/auth/logout', { method: 'POST' }).catch(() => {});
            location.reload();
          },
        });
      }
    }
    openMenu(panel.anchorMenu, anchor, items);
  }

  // ⌘, opens the Mac's Settings window, as in every Mac app (the panel has no menu bar of its own).
  if (isNativeShell && !isPhone) {
    window.addEventListener('keydown', (ev) => {
      if (ev.metaKey && ev.key === ',') { ev.preventDefault(); post('openSettings'); }
    });
  }

  const opened = window.__HOUSE_BOOT__?.openDevice || new URLSearchParams(location.search).get('device');
  if (store.acCfg.has(opened)) panel.openSheet({ kind: 'ac', id: opened });
  else if (store.cameraCfg.has(opened)) panel.openSheet({ kind: 'camera', id: opened });
  else if (store.vacuumCfg.has(opened)) panel.openSheet({ kind: 'vacuum', id: opened });
  else if (store.tvCfg.has(opened)) panel.openSheet({ kind: 'tv', id: opened });
  else if (store.lightCfg.has(opened)) panel.openSheet({ kind: 'light', id: opened });

  store.watching = true;
  if (!isNativeShell) show();
  post('ready', { summary: store.summary() });
  post('timers', { timers: store.timers() });
  if (isNativeShell) publishWidgets(config, store);
  window.__house = { store, world, panel, config }; // handy in the dev console
}

function makePasswordField({ id, name, autocomplete, enterkeyhint = 'done', minLength }) {
  const input = h('input', {
    id,
    name,
    type: 'password',
    autocomplete,
    enterkeyhint,
    required: true,
    ...(minLength ? { minlength: String(minLength) } : {}),
    'aria-invalid': 'false',
  });
  const toggleBtn = h('button.pw-toggle', {
    type: 'button',
    'aria-label': t('Show password'),
    'aria-pressed': 'false',
  }, t('Show'));
  toggleBtn.addEventListener('click', () => {
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    toggleBtn.textContent = showing ? t('Show') : t('Hide');
    toggleBtn.setAttribute('aria-pressed', String(!showing));
    toggleBtn.setAttribute('aria-label', showing ? t('Show password') : t('Hide password'));
    input.focus();
  });
  return { input, el: h('div.pw-row', input, toggleBtn) };
}

function bindAccessibleValidation(form) {
  const sync = (el) => {
    if (!el?.matches?.('input, select, textarea')) return;
    el.setAttribute('aria-invalid', el.matches(':user-invalid') ? 'true' : 'false');
  };
  form.querySelectorAll('input, select, textarea').forEach((el) => el.setAttribute('aria-invalid', 'false'));
  form.addEventListener('blur', (e) => sync(e.target), true);
  form.addEventListener('input', (e) => {
    if (e.target.hasAttribute?.('aria-invalid')) sync(e.target);
  });
  form.addEventListener('invalid', (e) => sync(e.target), true);
}

function renderSetupGate() {
  document.documentElement.classList.add('mode-auth');
  const userInput = h('input', {
    id: 'setup-username',
    name: 'username',
    type: 'text',
    autocomplete: 'username',
    spellcheck: 'false',
    autocorrect: 'off',
    autocapitalize: 'none',
    enterkeyhint: 'next',
    minlength: '2',
    required: true,
  });
  const nameInput = h('input', {
    id: 'setup-display-name',
    name: 'display-name',
    type: 'text',
    autocomplete: 'name',
    enterkeyhint: 'next',
  });
  const pw = makePasswordField({
    id: 'setup-password',
    name: 'new-password',
    autocomplete: 'new-password',
    minLength: 8,
  });
  const errorEl = h('p.auth-error', { id: 'setup-error', role: 'alert', 'aria-live': 'polite', hidden: true });
  const submitBtn = h('button.btn.primary.auth-submit', { type: 'submit' }, t('Create admin account'));

  const form = h('form.auth-card',
    h('img.auth-icon', { src: './icons/icon-192.png', alt: 'House Control', width: 64, height: 64 }),
    h('h1', t('Set up House Control')),
    h('p.auth-sub', t('Create the first administrator account. Credentials are encrypted with AES-256-GCM.')),
    h('div.auth-field', h('label', { for: 'setup-username' }, t('Username')), userInput),
    h('div.auth-field', h('label', { for: 'setup-display-name' }, t('Display name')), nameInput),
    h('div.auth-field', h('label', { for: 'setup-password' }, t('Password (at least 8 characters)')), pw.el),
    errorEl,
    submitBtn,
  );
  bindAccessibleValidation(form);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    submitBtn.disabled = true;
    errorEl.hidden = true;
    try {
      const res = await fetch('./api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: userInput.value.trim(),
          displayName: nameInput.value.trim(),
          password: pw.input.value,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        errorEl.textContent = data.error || t('Could not create account');
        errorEl.hidden = false;
        submitBtn.disabled = false;
        return;
      }
      location.reload();
    } catch {
      errorEl.textContent = t('Could not connect');
      errorEl.hidden = false;
      submitBtn.disabled = false;
    }
  });
  app.replaceChildren(h('div.auth-gate', form));
  setTimeout(() => userInput.focus(), 50);
}

function renderAuthGate() {
  document.documentElement.classList.add('mode-auth');
  const userInput = h('input', {
    id: 'login-username',
    name: 'username',
    type: 'text',
    autocomplete: 'username',
    spellcheck: 'false',
    autocorrect: 'off',
    autocapitalize: 'none',
    enterkeyhint: 'next',
    required: true,
  });
  const pw = makePasswordField({
    id: 'login-password',
    name: 'password',
    autocomplete: 'current-password',
  });
  const errorEl = h('p.auth-error', { id: 'login-error', role: 'alert', 'aria-live': 'polite', hidden: true });
  const submitBtn = h('button.btn.primary.auth-submit', { type: 'submit' }, t('Sign in'));
  const form = h('form.auth-card',
    h('img.auth-icon', { src: './icons/icon-192.png', alt: 'House Control', width: 64, height: 64 }),
    h('h1', 'House Control'),
    h('div.auth-field', h('label', { for: 'login-username' }, t('Username')), userInput),
    h('div.auth-field', h('label', { for: 'login-password' }, t('Password')), pw.el),
    errorEl,
    submitBtn,
  );
  bindAccessibleValidation(form);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    submitBtn.disabled = true;
    errorEl.hidden = true;
    try {
      const res = await fetch('./api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: userInput.value.trim(), password: pw.input.value }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        errorEl.textContent = data.error || t('Sign in again');
        errorEl.hidden = false;
        submitBtn.disabled = false;
        pw.input.focus();
        return;
      }
      location.reload();
    } catch {
      errorEl.textContent = t('Could not connect');
      errorEl.hidden = false;
      submitBtn.disabled = false;
    }
  });
  app.replaceChildren(h('div.auth-gate', form));
  setTimeout(() => userInput.focus(), 50);
}

// The floor a home on several floors was last looked at, kept per home.
const levelKey = (config) => `house.level:${config.name}`;
function savedLevel(config) {
  try { return localStorage.getItem(levelKey(config)); } catch { return null; }
}

// A still of the 3D model for an AI checking its own edit: a second, off-screen world
// rendered once and thrown away, so the panel's own view is left as it is.
async function renderShot(config, store, room) {
  const canvas = h('canvas', { style: { width: '100%', height: '100%', display: 'block' } });
  const holder = h('div', { style: { position: 'fixed', left: '-4000px', top: '0', width: '880px', height: '660px', pointerEvents: 'none' } }, canvas);
  document.body.append(holder);
  let shot;
  try {
    shot = createWorld(canvas, config, store, { onHover() {}, onPick() {} });
    shot.setInsets(0, 0);
    if (room) shot.focus({ kind: 'room', id: room });
    shot.settle(8);
    return canvas.toDataURL('image/jpeg', 0.86);
  } finally {
    shot?.dispose();
    holder.remove();
  }
}

const mode = window.__HOUSE_BOOT__?.mode || new URLSearchParams(location.search).get('mode') || 'panel';
if (window.__HOUSE_BOOT__?.setupRequired) {
  renderSetupGate();
} else if (window.__HOUSE_BOOT__?.authRequired) {
  renderAuthGate();
} else if (mode === 'account' && isBridge) {
  document.documentElement.classList.add('mode-account');
  import('./bridge-account.js').then((m) => m.bootAccount(app)).catch((e) => fatal(t('Account failed to start'), e));
} else if (mode === 'editor') {
  document.documentElement.classList.add('mode-editor');
  import('./editor/editor.js').then((m) => m.bootEditor(app)).catch((e) => fatal(t('Editor failed to start'), e));
} else if (mode === 'agent') {
  import('./agent/console.js').then((m) => m.bootConsole(app)).catch((e) => fatal(t('AI Access failed to start'), e));
} else if (mode === 'island') {
  document.documentElement.classList.add('mode-island');
  import('./island/island.js').then((m) => m.bootIsland(app)).catch((e) => console.error(e));
} else {
  boot();
}
