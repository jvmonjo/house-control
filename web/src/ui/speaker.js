// A smart speaker in the panel: its tile (what is playing) and its sheet —
// cover art, title, artist, album, progress and the transport controls.
import { h, createSlider } from './dom.js';
import { icon } from './icons.js';
import { t, formatNumber } from '../i18n.js';
import { haptic } from '../bridge.js';
import { tvBrand } from '../tv-brands.js';

export const SPEAKER_COLOR = '#38bdf8';

export function speakerStatus(s) {
  if (!s || s.online === false) return t('Offline');
  if (s.known === false) return t('Unknown');
  if (s.playing === 'playing') return s.title || t('Playing');
  if (s.playing === 'paused') return s.title ? `${t('Paused')} · ${s.title}` : t('Paused');
  return t('Idle');
}

export function speakerTile({ store, cfg, open, roomLabel }) {
  const sub = h('div.tile-sub');
  const bubble = h('div.bubble', icon('music', 19));
  const el = h('div.tile.speaker', { role: 'button', tabindex: 0, 'aria-label': cfg.name, onclick: open },
    bubble,
    h('div.tile-text', h('div.tile-name', cfg.name), sub));
  el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') open(); });
  return {
    el, cfg, kind: 'speaker',
    update() {
      const s = store.state.speakers[cfg.id] || {};
      el.classList.toggle('on', s.playing === 'playing');
      el.classList.toggle('offline', s.online === false);
      el.style.setProperty('--c', SPEAKER_COLOR);
      const where = roomLabel();
      sub.textContent = where ? `${speakerStatus(s)} · ${where}` : speakerStatus(s);
    },
  };
}

const fmtTime = (sec) => {
  if (!Number.isFinite(sec)) return '';
  const m = Math.floor(sec / 60);
  return `${m}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
};

/** The sheet of speaker `id`. `head` builds the sheet's header (panel.js). */
export function speakerSheet({ store, id, head, roomName }) {
  const cfg = store.speakerCfg.get(id) || { name: id, room: null };
  const s = () => store.state.speakers[id] || {};
  const press = (key) => { haptic('light'); store.speaker(id, { key }); };

  const sub = h('div.sheet-sub');
  const art = h('img.speaker-art', { alt: '' });
  let artFailedFor = null;
  art.addEventListener('error', () => { artFailedFor = art.getAttribute('src'); art.hidden = true; badge.hidden = false; });
  const badge = h('span.tv-badge.speaker-badge');
  const artBox = h('div.speaker-artbox', art, badge);
  const title = h('div.speaker-title');
  const artist = h('div.speaker-artist');
  const album = h('div.speaker-album');
  const appRow = h('div.speaker-app');
  const progressFill = h('div.speaker-progress-fill');
  const progress = h('div.speaker-progress', progressFill);
  const times = h('div.speaker-times', h('span'), h('span'));

  const prev = h('button.round.tv-key', { 'aria-label': t('Previous'), onclick: () => press('previous') }, icon('previous', 20, 2));
  const playBtn = h('button.round.speaker-play', { 'aria-label': t('Play or pause'), onclick: () => press('playpause') }, icon('play', 24, 2));
  const next = h('button.round.tv-key', { 'aria-label': t('Next'), onclick: () => press('next') }, icon('skip', 20, 2));
  const controls = h('div.speaker-controls', prev, playBtn, next);

  const mute = h('button.tv-mute', { 'aria-label': t('Mute'), onclick: () => { haptic('light'); store.speaker(id, { muted: !s().muted }); } }, icon('volume', 18));
  const slider = createSlider({
    min: 0, max: 100, value: Math.round((s().volume ?? 0) * 100),
    gradient: 'linear-gradient(90deg, #2a3550, #38bdf8)', detent: 5,
    onInput: (v) => store.speaker(id, { volume: v / 100 }),
  });
  const volumeValue = h('span');
  const volumeLabel = h('div.field-label.tv-volume-label', h('span', t('Volume')), h('span.tv-volume-side', volumeValue, mute));
  const levelRow = h('div.slider-row.tv-volume',
    h('button.round', { 'aria-label': t('Quieter'), onclick: () => store.speaker(id, { volume: Math.max(0, (s().volume ?? 0) - 0.05) }) }, icon('minus', 18)),
    slider.el,
    h('button.round', { 'aria-label': t('Louder'), onclick: () => store.speaker(id, { volume: Math.min(1, (s().volume ?? 0) + 0.05) }) }, icon('plus', 18)));

  const nodes = [
    head(cfg.name, sub),
    h('div.speaker-now', artBox, h('div.speaker-meta', title, artist, album, appRow)),
    progress, times,
    controls,
    volumeLabel, levelRow,
  ];

  return {
    nodes,
    update() {
      const v = s();
      sub.textContent = [roomName, speakerStatus(v)].filter(Boolean).join(' · ');
      const brand = tvBrand(v.app || cfg.name);
      artBox.style.setProperty('--a', brand.color);
      const showArt = Boolean(v.art && v.art !== artFailedFor && (v.playing === 'playing' || v.playing === 'paused'));
      art.hidden = !showArt;
      badge.hidden = showArt;
      if (showArt && art.getAttribute('src') !== v.art) art.src = v.art;
      badge.textContent = brand.mark;
      badge.style.background = brand.color;
      title.textContent = v.title || (v.playing === 'playing' ? t('Playing') : v.playing === 'paused' ? t('Paused') : t('Nothing playing'));
      artist.textContent = v.artist || '';
      artist.hidden = !v.artist;
      album.textContent = v.album || '';
      album.hidden = !v.album;
      appRow.textContent = v.app || '';
      appRow.hidden = !v.app;
      const hasProgress = Number.isFinite(v.position) && Number.isFinite(v.duration) && v.duration > 0;
      progress.hidden = times.hidden = !hasProgress;
      if (hasProgress) {
        progressFill.style.width = `${Math.min(100, (v.position / v.duration) * 100)}%`;
        times.children[0].textContent = fmtTime(v.position);
        times.children[1].textContent = fmtTime(v.duration);
      }
      playBtn.replaceChildren(icon(v.playing === 'playing' ? 'pause' : 'play', 24, 2));
      playBtn.classList.toggle('on', v.playing === 'playing');
      if (Number.isFinite(v.volume)) slider.set(Math.round(v.volume * 100));
      mute.replaceChildren(icon(v.muted ? 'mute' : (v.volume ?? 0.5) < 0.35 ? 'volumeLow' : 'volume', 15, 2));
      mute.classList.toggle('on', Boolean(v.muted));
      volumeValue.textContent = v.muted ? t('Muted')
        : Number.isFinite(v.volume) ? t('{percent}%', { percent: formatNumber(Math.round(v.volume * 100)) }) : '';
    },
  };
}
