// Pure weather mapping, shared by the stage and the tests.
// WMO weather codes as Open-Meteo reports them. Weather only adds
// particle/overlay effects; it never changes scene brightness
// (Josep, 2026-12-25: dimming hurts visibility and usability).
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

// Subtle fog density per kind; kept very light so the home stays readable.
export function weatherFog(kind) {
  return { fog: 0.008, drizzle: 0.003, rain: 0.004, snow: 0.005, storm: 0.005 }[kind] || 0;
}
