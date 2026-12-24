// Pure weather/daylight mapping, shared by the stage and the tests.
// WMO weather codes as Open-Meteo reports them.
export function weatherKind(code) {
  const c = Number(code);
  if (c === 0) return 'clear';
  if ([1, 2].includes(c)) return 'partly';
  if (c === 3) return 'cloudy';
  if ([45, 48].includes(c)) return 'fog';
  if ([51, 53, 55, 56, 57].includes(c)) return 'drizzle';
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(c)) return 'rain';
  if ([71, 73, 75, 77, 85, 86].includes(c)) return 'snow';
  if ([95, 96, 99].includes(c)) return 'storm';
  return 'cloudy';
}

export const WEATHER_LABELS = {
  clear: 'Clear', partly: 'Partly cloudy', cloudy: 'Cloudy', fog: 'Fog',
  drizzle: 'Drizzle', rain: 'Rain', snow: 'Snow', storm: 'Thunderstorm',
};

// Daylight keyframes by local hour: sky, hemisphere, sun colour/intensity,
// sun elevation (deg) and azimuth sweep factor. Interpolated smoothly.
const KEYS = [
  { h: 0, sky: '#05070f', hemi: '#33406e', hemiI: 0.32, sun: '#a9c0ff', sunI: 0.5, el: 38 },
  { h: 5, sky: '#070a16', hemi: '#3a4670', hemiI: 0.34, sun: '#a9c0ff', sunI: 0.5, el: 34 },
  { h: 6.5, sky: '#2b3350', hemi: '#7a7fa8', hemiI: 0.5, sun: '#ffb37a', sunI: 0.9, el: 8 },
  { h: 8, sky: '#7fa8c9', hemi: '#bcd6ee', hemiI: 0.85, sun: '#ffd9a8', sunI: 1.7, el: 24 },
  { h: 12, sky: '#9fd0ee', hemi: '#d8ecfa', hemiI: 1.05, sun: '#fff3e0', sunI: 2.3, el: 58 },
  { h: 17, sky: '#8fb6d4', hemi: '#c4dcee', hemiI: 0.9, sun: '#ffe3b8', sunI: 1.9, el: 34 },
  { h: 19.5, sky: '#4a4a6e', hemi: '#8a84a8', hemiI: 0.55, sun: '#ff9a5c', sunI: 1.1, el: 7 },
  { h: 21, sky: '#0a0e1e', hemi: '#3d4a78', hemiI: 0.36, sun: '#a9c0ff', sunI: 0.55, el: 30 },
  { h: 24, sky: '#05070f', hemi: '#33406e', hemiI: 0.32, sun: '#a9c0ff', sunI: 0.5, el: 38 },
];

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const mix = (a, b, t) => `#${rgb(a).map((v, i) => Math.round(v + (rgb(b)[i] - v) * t).toString(16).padStart(2, '0')).join('')}`;

export function daylightAt(hour) {
  const h = ((hour % 24) + 24) % 24;
  let i = 0;
  while (i < KEYS.length - 2 && KEYS[i + 1].h <= h) i += 1;
  const a = KEYS[i]; const b = KEYS[i + 1];
  const t = (h - a.h) / (b.h - a.h);
  const lerp = (x, y) => x + (y - x) * t;
  return {
    sky: mix(a.sky, b.sky, t), hemi: mix(a.hemi, b.hemi, t), hemiI: lerp(a.hemiI, b.hemiI),
    sun: mix(a.sun, b.sun, t), sunI: lerp(a.sunI, b.sunI), el: lerp(a.el, b.el),
    // Sun sweeps east to west across the day; moon roughly opposite.
    az: -70 + (h / 24) * 220,
    isDay: h > 6.8 && h < 20.2,
  };
}

// How weather modifies daylight: dimming factor + sky tint + fog density.
export function weatherMood(kind) {
  return {
    clear: { dim: 1, fog: 0 },
    partly: { dim: 0.88, fog: 0 },
    cloudy: { dim: 0.68, fog: 0.004 },
    fog: { dim: 0.6, fog: 0.045 },
    drizzle: { dim: 0.62, fog: 0.012 },
    rain: { dim: 0.52, fog: 0.016 },
    snow: { dim: 0.75, fog: 0.02 },
    storm: { dim: 0.38, fog: 0.02 },
  }[kind] || { dim: 0.8, fog: 0 };
}
