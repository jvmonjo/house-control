// Brand badges for TV systems: a coloured disc with the mark's initial,
// the same in the editor picker and the TV sheet.
const BRANDS = [
  [/webos|lg/i, 'LG', '#a50034'],
  [/apple/i, '', '#1c1c1e'],
  [/chromecast|google tv|android/i, 'G', '#4285f4'],
  [/fire|amazon|echo|alexa/i, 'a', '#ff9900'],
  [/samsung|tizen/i, 'S', '#1428a0'],
  [/home ?assistant/i, 'HA', '#18bcf2'],
  [/plex/i, 'P', '#e5a00d'],
  [/spotify/i, 'S', '#1db954'],
  [/youtube/i, '▶', '#ff0033'],
  [/nest|google/i, 'G', '#4285f4'],
  [/homepod|airplay/i, '', '#1c1c1e'],
];
export function tvBrand(text) {
  const hit = BRANDS.find(([re]) => re.test(String(text || '')));
  return hit ? { mark: hit[1], color: hit[2] } : { mark: String(text || '?').slice(0, 1).toUpperCase(), color: '#5b6b8c' };
}
