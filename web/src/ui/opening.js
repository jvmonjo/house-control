// A door or window in the panel: its tile (state at a glance) and its sheet.
// The state is read-only — a contact sensor reports it, or it is simulated for
// an unlinked opening — and only a window's blind is driven from here.
import { h, createSlider } from './dom.js';
import { icon } from './icons.js';
import { t, formatNumber } from '../i18n.js';
import { haptic } from '../bridge.js';

export const openingName = (cfg) => cfg.name || (cfg.type === 'door' ? t('Door') : t('Window'));
export const OPENING_COLOR = '#ffb46b';

const blindWord = (pos, known) => {
  const pct = Math.round(pos * 100);
  return !known ? t('unknown')
    : pct === 0 ? t('up') : pct === 100 ? t('down')
      : t('{percent}% down', { percent: formatNumber(pct) });
};

/** "Open", "Closed", "Unknown", plus the blind position(s) when there are any. */
const sashWord = (open, known, online) => (online === false ? t('offline')
  : !known ? t('unknown') : open ? t('open') : t('closed'));

export function openingStatus(cfg, s) {
  const base = cfg.panes === 2
    ? t('Left {left} · Right {right}', {
      left: sashWord(s.open, s.known, s.online),
      right: sashWord(s.open2, s.known2, s.online2),
    })
    : s.online === false ? t('Offline') : !s.known ? t('Unknown') : s.open ? t('Open') : t('Closed');
  if (!cfg.blinds) return base;
  if (cfg.blinds === 1) return `${base} · ${t('Blind {state}', { state: blindWord(s.blind, s.blindKnown) })}`;
  return `${base} · ${t('Blinds {left} / {right}', {
    left: blindWord(s.blind, s.blindKnown), right: blindWord(s.blind2, s.blindKnown2),
  })}`;
}

export function openingTile({ store, cfg, open, roomLabel }) {
  const sub = h('div.tile-sub');
  const el = h('div.tile.opening', { role: 'button', tabindex: 0, 'aria-label': openingName(cfg), onclick: open },
    h('div.bubble', icon(cfg.type === 'door' ? 'opening' : 'window', 19)),
    h('div.tile-text', h('div.tile-name', openingName(cfg)), sub));
  el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') open(); });
  return {
    el, cfg, kind: 'opening',
    update() {
      const s = store.state.openings[cfg.id];
      el.classList.toggle('on', (s.known && s.open) || (s.known2 && s.open2));
      el.classList.toggle('offline', s.online === false || !s.known || (cfg.panes === 2 && !s.known2));
      el.style.setProperty('--c', OPENING_COLOR);
      const where = roomLabel();
      sub.textContent = where ? `${openingStatus(cfg, s)} · ${where}` : openingStatus(cfg, s);
    },
  };
}

/** The sheet of opening `id`. `head` builds the sheet's header (panel.js). */
export function openingSheet({ store, id, head }) {
  const cfg = store.openingCfg.get(id);
  const s = () => store.state.openings[id];
  const sub = h('div.sheet-sub');
  const stateLine = h('div.opening-state');
  const note = h('p.opening-note');

  const nodes = [head(openingName(cfg), sub, null), stateLine];

  // An unlinked opening is simulated: this switch is the sensor that is not there.
  // A linked one's state belongs to its sensor alone, so there is no switch.
  // One simulated switch per unlinked sash (left/right on a double window).
  const simBtns = [];
  const simSection = (index, label) => {
    const key = index === 1 ? 'open2' : 'open';
    const btn = h('button.toggle-chip', {
      onclick: () => { haptic('light'); store.simulateOpening(id, !s()[key], index); },
    }, icon(cfg.type === 'door' ? 'door' : 'window', 17), label, h('span.switch'));
    simBtns.push({ btn, key });
    return btn;
  };
  if (cfg.panes === 2) {
    const row = [];
    if (!cfg.link) row.push(simSection(0, t('Left simulated open')));
    if (!cfg.link2) row.push(simSection(1, t('Right simulated open')));
    if (row.length) nodes.push(h('div.opening-actions', ...row));
  } else if (!cfg.link) {
    nodes.push(h('div.opening-actions', simSection(0, t('Simulated open'))));
  }

  // One control set per blind (left/right on a two-blind window), plus a
  // joint one when there are two.
  const blindControls = [];
  const blindSection = (index, label) => {
    const key = index === 1 ? 'blind2' : 'blind';
    const knownKey = index === 1 ? 'blindKnown2' : 'blindKnown';
    const moveKey = index === 1 ? 'moving2' : 'moving';
    const stateEl = h('div.opening-blind-state');
    const slider = createSlider({
      min: 0, max: 100, step: 5, value: Math.round(s()[key] * 100),
      gradient: 'linear-gradient(90deg, #2a3550, #ffb46b)',
      labels: [t('Up'), t('Down')],
      onInput: (v) => store.setBlind(id, v / 100, index),
    });
    const act = (action, text, glyph) => h('button.toggle-chip', {
      onclick: () => { haptic('light'); store.blindAction(id, action, index); },
    }, icon(glyph, 16), text);
    blindControls.push({
      update(cur) {
        slider.set(Math.round(cur[key] * 100));
        const pct = Math.round(cur[key] * 100);
        stateEl.textContent = !cur[knownKey] ? t('Unknown')
          : cur[moveKey] ? t('Moving · {percent}% down', { percent: formatNumber(pct) })
            : pct === 0 ? t('Up') : pct === 100 ? t('Down') : t('{percent}% down', { percent: formatNumber(pct) });
      },
    });
    return [
      h('div.opening-blind-head', icon('blind', 17), label, stateEl),
      h('div.slider-row', slider.el),
      h('div.opening-actions', act('up', t('Up'), 'up'), act('stop', t('Stop'), 'stop'), act('down', t('Down'), 'down')),
    ];
  };
  if (cfg.blinds === 1) nodes.push(...blindSection(0, t('Blind')));
  if (cfg.blinds === 2) {
    nodes.push(...blindSection(0, t('Left blind')), ...blindSection(1, t('Right blind')));
    const act = (action, text, glyph) => h('button.toggle-chip', {
      onclick: () => { haptic('light'); store.blindAction(id, action, -1); },
    }, icon(glyph, 16), text);
    nodes.push(
      h('div.opening-blind-head', icon('blind', 17), t('Both blinds')),
      h('div.opening-actions', act('up', t('Up'), 'up'), act('stop', t('Stop'), 'stop'), act('down', t('Down'), 'down')),
    );
  }
  nodes.push(note);

  return {
    nodes,
    update() {
      const cur = s();
      sub.textContent = openingStatus(cfg, cur);
      stateLine.textContent = cfg.panes === 2
        ? t('Left {left} · Right {right}', {
          left: sashWord(cur.open, cur.known, cur.online),
          right: sashWord(cur.open2, cur.known2, cur.online2),
        })
        : cur.online === false ? t('Sensor offline')
          : !cur.known ? t('Waiting for the sensor…')
            : cur.open ? t('Open') : t('Closed');
      stateLine.classList.toggle('open', (cur.known && cur.open) || (cur.known2 && cur.open2));
      for (const { btn, key } of simBtns) btn.classList.toggle('on', cur[key]);
      for (const c of blindControls) c.update(cur);
      note.textContent = cfg.link || cfg.link2
        ? t('State from its contact sensor. Doors and windows are only shown, never opened from here.')
        : t('Simulated. Link a contact sensor in the editor to show the real state.');
    },
  };
}
