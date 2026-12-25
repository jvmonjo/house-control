// A smart speaker in the panel: its tile (what is playing) and its sheet —
// cover art, title, artist, album, progress and the transport controls.
import { h, createSlider } from './dom.js';
import { icon } from './icons.js';
import { t, formatNumber } from '../i18n.js';
import { haptic, call, isNative } from '../bridge.js';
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


  /* ---------- search & play ---------- */

  const PROVIDERS = [
    ['navidrome', 'Navidrome'], ['spotify', 'Spotify'], ['youtube', 'YouTube'], ['apple', 'Apple Music'],
  ];
  const searchBox = h('div.music-search');
  let providers = null; // configured provider ids, once music.info answers
  let provider = null;
  let results = [];
  let searchState = ''; // '' | 'busy' | message

  function renderSearch() {
    if (!isNative || !providers?.length) { searchBox.hidden = true; return; }
    searchBox.hidden = false;
    const input = h('input.music-input', {
      type: 'search', placeholder: t('Search music…'), 'aria-label': t('Search music'),
      value: renderSearch.query || '',
    });
    const run = async () => {
      const query = input.value.trim();
      renderSearch.query = query;
      if (!query || !provider) return;
      searchState = 'busy';
      renderSearch();
      try {
        const out = await call('music.search', { provider, query });
        results = out.results || [];
        searchState = results.length ? '' : t('No results');
      } catch (e) {
        results = [];
        searchState = e.message;
      }
      renderSearch();
    };
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') run(); });
    const tabs = providers.length > 1
      ? h('div.music-tabs', providers.map(([pid, name]) => h(`button.music-tab${pid === provider ? '.active' : ''}`, {
        onclick: () => { provider = pid; results = []; searchState = ''; renderSearch(); },
      }, name)))
      : null;
    const play = async (result) => {
      haptic('light');
      searchState = 'busy';
      renderSearch();
      try {
        await call('music.play', { id, provider, track: result.uri || result.id, speakerName: cfg.name });
        searchState = t('Playing “{title}”', { title: result.title });
      } catch (e) {
        searchState = e.message;
      }
      renderSearch();
    };
    searchBox.replaceChildren(...[
      h('div.field-label', h('span', t('Search music'))),
      tabs,
      h('div.music-row', input,
        h('button.btn.music-go', { onclick: run, 'aria-label': t('Search') }, icon('search', 16, 2))),
      searchState === 'busy'
        ? h('p.note.busy', icon('spinner', 13), t('Searching…'))
        : searchState ? h('p.note', searchState) : null,
      results.length ? h('div.music-results', results.map((r) => h('button.music-result', { onclick: () => play(r) },
        r.art ? h('img.music-art', { src: r.art, alt: '' }) : h('span.music-art.music-art-none', icon('music', 16)),
        h('span.music-text',
          h('span.music-title', r.title),
          h('span.music-detail', [r.artist, r.album, r.duration ? fmtTime(r.duration) : null].filter(Boolean).join(' · '))),
        icon('play', 16, 2)))) : null,
    ].filter(Boolean));
    const fresh = searchBox.querySelector('.music-input');
    if (document.activeElement?.classList?.contains('music-input') && fresh) {
      fresh.focus();
      fresh.setSelectionRange(fresh.value.length, fresh.value.length);
    }
  }

  if (isNative) {
    call('music.info').then((info) => {
      providers = PROVIDERS.filter(([pid]) => info?.providers?.[pid]?.configured);
      provider = providers[0]?.[0] || null;
      renderSearch();
    }).catch(() => { providers = []; });
  }

  const nodes = [
    head(cfg.name, sub),
    h('div.speaker-now', artBox, h('div.speaker-meta', title, artist, album, appRow)),
    progress, times,
    controls,
    volumeLabel, levelRow,
    searchBox,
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
