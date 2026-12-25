// Music search & play: Navidrome (Subsonic), Spotify (Web API + Connect),
// YouTube (Data API search, played as a URL on the speaker) and Apple Music
// (catalog search with a developer token; playback on a speaker is not
// possible from here — MusicKit plays in the browser, not on the device).
//
// Credentials live in the encrypted 'music' secret, like every other
// service. Nothing secret is ever returned to the web UI or logged: info()
// only says which providers are configured (plus Navidrome's URL/username,
// which are not secret).
import { createHash, randomBytes } from 'node:crypto';
import { artDataUri } from './homeassistant.js';

export const MUSIC_PROVIDERS = ['navidrome', 'spotify', 'youtube', 'apple'];

/* ---------- pure mapping helpers (unit-tested) ---------- */

export function subsonicParams(username, password, salt = randomBytes(6).toString('hex')) {
  const token = createHash('md5').update(`${password}${salt}`).digest('hex');
  return new URLSearchParams({
    u: username, t: token, s: salt, v: '1.16.1', c: 'house-control', f: 'json',
  });
}

export function mapNavidromeSong(song) {
  if (!song?.id) return null;
  return {
    id: String(song.id),
    title: String(song.title || '—'),
    artist: String(song.artist || ''),
    album: String(song.album || ''),
    duration: Number.isFinite(song.duration) ? song.duration : null,
    coverId: song.coverArt ? String(song.coverArt) : null,
    art: null,
  };
}

export function mapSpotifyTrack(track) {
  if (!track?.id) return null;
  const images = track.album?.images || [];
  return {
    id: String(track.id),
    uri: String(track.uri || `spotify:track:${track.id}`),
    title: String(track.name || '—'),
    artist: (track.artists || []).map((a) => a.name).filter(Boolean).join(', '),
    album: String(track.album?.name || ''),
    duration: Number.isFinite(track.duration_ms) ? Math.round(track.duration_ms / 1000) : null,
    art: images[images.length - 1]?.url || images[0]?.url || null,
  };
}

export function mapYoutubeItem(item) {
  const videoId = item?.id?.videoId;
  if (!videoId) return null;
  const snip = item.snippet || {};
  return {
    id: String(videoId),
    title: String(snip.title || '—'),
    artist: String(snip.channelTitle || ''),
    album: '',
    duration: null,
    art: snip.thumbnails?.medium?.url || snip.thumbnails?.default?.url || null,
  };
}

export function mapAppleSong(song) {
  if (!song?.id) return null;
  const attrs = song.attributes || {};
  const art = attrs.artwork?.url
    ? attrs.artwork.url.replace('{w}', '200').replace('{h}', '200')
    : null;
  return {
    id: String(song.id),
    title: String(attrs.name || '—'),
    artist: String(attrs.artistName || ''),
    album: String(attrs.albumName || ''),
    duration: Number.isFinite(attrs.durationInMillis) ? Math.round(attrs.durationInMillis / 1000) : null,
    art,
  };
}

const normName = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/** The Spotify Connect device that is this speaker, matched by name. */
export function spotifyDeviceFor(devices, speakerName) {
  const want = normName(speakerName);
  if (!want) return null;
  const list = (devices || []).filter((d) => d?.id);
  return list.find((d) => normName(d.name) === want)
    || list.find((d) => normName(d.name).includes(want) || want.includes(normName(d.name)))
    || null;
}

export function spotifyAuthorizeUrl(clientId, redirectUri) {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: 'user-read-playback-state user-modify-playback-state',
  });
  return `https://accounts.spotify.com/authorize?${params}`;
}

/* ---------- service ---------- */

export function createMusicService({ storage, fetchImpl = fetch } = {}) {
  let config = {}; // provider -> credentials
  let spotifyToken = null; // { value, until }
  const artCache = new Map();

  async function init() {
    config = (await storage.readSecret('music')) || {};
  }

  const configured = (provider) => {
    const c = config[provider];
    if (!c) return false;
    if (provider === 'navidrome') return Boolean(c.url && c.username && c.password);
    if (provider === 'spotify') return Boolean(c.clientId && c.clientSecret && c.refreshToken);
    if (provider === 'youtube') return Boolean(c.apiKey);
    if (provider === 'apple') return Boolean(c.developerToken);
    return false;
  };

  function info() {
    const providers = {};
    for (const provider of MUSIC_PROVIDERS) {
      providers[provider] = { configured: configured(provider) };
    }
    if (config.navidrome?.url) {
      providers.navidrome.url = config.navidrome.url;
      providers.navidrome.username = config.navidrome.username || '';
      providers.navidrome.streamUrl = config.navidrome.streamUrl || '';
    }
    return { connected: MUSIC_PROVIDERS.some(configured), providers };
  }

  async function save() {
    await storage.writeSecret('music', Object.keys(config).length ? config : null);
  }

  async function fetchJson(url, opts = {}, what = 'The music service') {
    let res;
    try {
      res = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(12_000) });
    } catch (err) {
      throw new Error(`${what} did not answer: ${err.message}`);
    }
    const text = await res.text().catch(() => '');
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* not json */ }
    if (!res.ok) {
      const detail = body?.error?.message || body?.error_description || text.slice(0, 140);
      throw new Error(`${what} answered ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    return body;
  }

  /* ----- Navidrome / Subsonic ----- */

  const navidromeBase = (c) => String(c.url || '').trim().replace(/\/+$/, '');

  async function subsonic(c, method, extra = {}) {
    const params = subsonicParams(c.username, c.password);
    for (const [k, v] of Object.entries(extra)) params.set(k, String(v));
    const body = await fetchJson(`${navidromeBase(c)}/rest/${method}?${params}`, {}, 'Navidrome');
    const resp = body?.['subsonic-response'];
    if (!resp || resp.status !== 'ok') {
      throw new Error(`Navidrome: ${resp?.error?.message || 'unexpected answer'}`);
    }
    return resp;
  }

  async function navidromeArt(c, coverId) {
    if (!coverId) return null;
    if (artCache.has(coverId)) return artCache.get(coverId);
    let uri = null;
    try {
      const params = subsonicParams(c.username, c.password);
      params.set('id', coverId);
      params.set('size', '200');
      const res = await fetchImpl(`${navidromeBase(c)}/rest/getCoverArt?${params}`,
        { signal: AbortSignal.timeout(8000) });
      if (res.ok) uri = artDataUri(Buffer.from(await res.arrayBuffer()));
    } catch { uri = null; }
    if (artCache.size > 40) artCache.clear();
    artCache.set(coverId, uri);
    return uri;
  }

  /* ----- Spotify ----- */

  async function spotifyAccessToken(c = config.spotify) {
    if (spotifyToken && Date.now() < spotifyToken.until) return spotifyToken.value;
    const body = await fetchJson('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: c.refreshToken }),
    }, 'Spotify');
    if (!body?.access_token) throw new Error('Spotify did not return an access token');
    spotifyToken = { value: body.access_token, until: Date.now() + Math.max(60, (body.expires_in || 3600) - 120) * 1000 };
    // Spotify may rotate the refresh token; keep the newest.
    if (body.refresh_token && body.refresh_token !== c.refreshToken) {
      config.spotify = { ...c, refreshToken: body.refresh_token };
      await save();
    }
    return spotifyToken.value;
  }

  async function spotifyApi(pathname, opts = {}) {
    const token = await spotifyAccessToken();
    return fetchJson(`https://api.spotify.com/v1${pathname}`, {
      ...opts,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
    }, 'Spotify');
  }

  /* ----- connect / disconnect ----- */

  async function connect(provider, fields = {}) {
    if (!MUSIC_PROVIDERS.includes(provider)) throw new Error(`Unknown music provider: ${provider}`);
    const clean = (v) => String(v || '').trim();

    if (provider === 'navidrome') {
      const candidate = { url: clean(fields.url), username: clean(fields.username), password: String(fields.password || ''), streamUrl: clean(fields.streamUrl) };
      if (!candidate.url || !candidate.username || !candidate.password) {
        throw new Error('Navidrome needs its address, username and password.');
      }
      if (!/^https?:\/\//i.test(candidate.url)) candidate.url = `http://${candidate.url}`;
      if (candidate.streamUrl && !/^https?:\/\//i.test(candidate.streamUrl)) candidate.streamUrl = `https://${candidate.streamUrl}`;
      await subsonic(candidate, 'ping');
      config.navidrome = candidate;
    } else if (provider === 'spotify') {
      const candidate = {
        clientId: clean(fields.clientId),
        clientSecret: clean(fields.clientSecret),
        refreshToken: clean(fields.refreshToken),
      };
      if (!candidate.clientId || !candidate.clientSecret) {
        throw new Error('Spotify needs the client ID and secret of your app at developer.spotify.com.');
      }
      if (!candidate.refreshToken && fields.code && fields.redirectUri) {
        const body = await fetchJson('https://accounts.spotify.com/api/token', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${candidate.clientId}:${candidate.clientSecret}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code', code: clean(fields.code), redirect_uri: clean(fields.redirectUri),
          }),
        }, 'Spotify');
        if (!body?.refresh_token) throw new Error('Spotify did not return a refresh token for that code.');
        candidate.refreshToken = body.refresh_token;
      }
      if (!candidate.refreshToken) {
        throw new Error('Authorize the app (button below) and paste the code, or paste a refresh token.');
      }
      spotifyToken = null;
      config.spotify = candidate;
      try {
        await spotifyAccessToken(candidate);
        await spotifyApi('/me');
      } catch (err) {
        delete config.spotify;
        throw err;
      }
    } else if (provider === 'youtube') {
      const candidate = { apiKey: clean(fields.apiKey) };
      if (!candidate.apiKey) throw new Error('YouTube needs a Data API v3 key from Google Cloud Console.');
      await youtubeSearch(candidate, 'music', 1); // proves the key works
      config.youtube = candidate;
    } else if (provider === 'apple') {
      const candidate = { developerToken: clean(fields.developerToken), storefront: clean(fields.storefront) || 'es' };
      if (!candidate.developerToken) throw new Error('Apple Music needs a MusicKit developer token.');
      await appleSearch(candidate, 'music', 1); // proves the token works
      config.apple = candidate;
    }

    await save();
    return info();
  }

  async function disconnect(provider) {
    if (provider && MUSIC_PROVIDERS.includes(provider)) {
      delete config[provider];
      if (provider === 'spotify') spotifyToken = null;
    } else {
      config = {};
      spotifyToken = null;
    }
    await save();
    return info();
  }

  /* ----- search ----- */

  async function youtubeSearch(c, query, limit = 20) {
    const params = new URLSearchParams({
      part: 'snippet', type: 'video', videoCategoryId: '10',
      maxResults: String(limit), q: query, key: c.apiKey,
    });
    const body = await fetchJson(`https://www.googleapis.com/youtube/v3/search?${params}`, {}, 'YouTube');
    return (body?.items || []).map(mapYoutubeItem).filter(Boolean);
  }

  async function appleSearch(c, query, limit = 20) {
    const params = new URLSearchParams({ term: query, types: 'songs', limit: String(limit) });
    const body = await fetchJson(
      `https://api.music.apple.com/v1/catalog/${encodeURIComponent(c.storefront || 'es')}/search?${params}`,
      { headers: { Authorization: `Bearer ${c.developerToken}` } }, 'Apple Music');
    return (body?.results?.songs?.data || []).map(mapAppleSong).filter(Boolean);
  }

  async function search(provider, query) {
    const q = String(query || '').trim();
    if (!q) return { provider, results: [] };
    if (!configured(provider)) throw new Error(`${provider} is not connected. Connect it in Connections → Music.`);

    if (provider === 'navidrome') {
      const resp = await subsonic(config.navidrome, 'search3', {
        query: q, songCount: 20, albumCount: 0, artistCount: 0,
      });
      const songs = (resp.searchResult3?.song || []).map(mapNavidromeSong).filter(Boolean);
      await Promise.all(songs.map(async (s) => { s.art = await navidromeArt(config.navidrome, s.coverId); delete s.coverId; }));
      return { provider, results: songs };
    }
    if (provider === 'spotify') {
      const params = new URLSearchParams({ type: 'track', limit: '20', q });
      const body = await spotifyApi(`/search?${params}`);
      return { provider, results: (body?.tracks?.items || []).map(mapSpotifyTrack).filter(Boolean) };
    }
    if (provider === 'youtube') return { provider, results: await youtubeSearch(config.youtube, q) };
    if (provider === 'apple') return { provider, results: await appleSearch(config.apple, q) };
    throw new Error(`Unknown music provider: ${provider}`);
  }

  /* ----- play ----- */

  // For Navidrome/YouTube the speaker itself fetches a URL (HA play_media).
  // The Navidrome stream URL carries Subsonic token auth, so it is built
  // here and only ever sent to the speaker, never to the web UI.
  function playUrl(provider, trackId) {
    if (provider === 'navidrome') {
      const c = config.navidrome;
      const params = subsonicParams(c.username, c.password);
      params.set('id', String(trackId));
      params.set('format', 'mp3');
      // The speaker fetches this itself, so it needs an address it can
      // resolve: the optional stream address (e.g. the public one) when
      // the search address is a Docker-internal name. 'url' is the type
      // Music Assistant accepts for a direct stream; 'music' is rejected.
      const streamBase = String(c.streamUrl || '').trim().replace(/\/+$/, '') || navidromeBase(c);
      return { url: `${streamBase}/rest/stream?${params}`, contentType: 'url' };
    }
    if (provider === 'youtube') {
      return { url: `https://www.youtube.com/watch?v=${encodeURIComponent(trackId)}`, contentType: 'url' };
    }
    return null;
  }

  async function spotifyPlay(speakerName, trackUri) {
    if (!configured('spotify')) throw new Error('Spotify is not connected. Connect it in Connections → Music.');
    const body = await spotifyApi('/me/player/devices');
    const devices = body?.devices || [];
    const device = spotifyDeviceFor(devices, speakerName);
    if (!device) {
      const names = devices.map((d) => d.name).filter(Boolean).join(', ');
      throw new Error(names
        ? `Spotify does not see a device called “${speakerName}”. It sees: ${names}. Rename the speaker or pick it in the Spotify app once.`
        : 'Spotify sees no Connect devices. Open the Spotify app on the speaker (or cast to it once) and try again. Spotify Premium is required.');
    }
    await spotifyApi(`/me/player/play?device_id=${encodeURIComponent(device.id)}`, {
      method: 'PUT',
      body: JSON.stringify({ uris: [trackUri] }),
    });
    return { ok: true, device: device.name };
  }

  return {
    id: 'music',
    title: 'Music',
    init,
    info,
    isConnected: () => MUSIC_PROVIDERS.some(configured),
    connect,
    disconnect,
    search,
    playUrl,
    spotifyPlay,
    authorizeUrl: (clientId, redirectUri) => spotifyAuthorizeUrl(clientId, redirectUri),
  };
}
