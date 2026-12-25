import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHub } from '../src/hub.js';
import {
  createMusicService,
  subsonicParams,
  mapNavidromeSong,
  mapSpotifyTrack,
  mapYoutubeItem,
  mapAppleSong,
  spotifyDeviceFor,
  spotifyAuthorizeUrl,
} from '../src/services/music.js';
import { buildHomeAssistantCalls } from '../src/services/homeassistant.js';

const jsonRes = (body, ok = true, status = 200) => ({
  ok,
  status,
  text: async () => JSON.stringify(body),
  arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(body)).buffer,
});

function fakeStorage(initial = null) {
  let secret = initial;
  return {
    readSecret: async () => secret,
    writeSecret: async (name, data) => { secret = data; },
    dump: () => secret,
  };
}

test('subsonic auth is a salted md5 token, never the password', () => {
  const params = subsonicParams('josep', 'secret-pw', 'abc123');
  assert.equal(params.get('u'), 'josep');
  assert.equal(params.get('s'), 'abc123');
  assert.match(params.get('t'), /^[0-9a-f]{32}$/);
  assert.ok(!params.toString().includes('secret-pw'));
});

test('search results map to one shape per provider', () => {
  assert.deepEqual(
    mapNavidromeSong({ id: 's1', title: 'Back In Black', artist: 'AC/DC', album: 'Back In Black', duration: 255, coverArt: 'al-1' }),
    { id: 's1', title: 'Back In Black', artist: 'AC/DC', album: 'Back In Black', duration: 255, coverId: 'al-1', art: null },
  );
  const spot = mapSpotifyTrack({
    id: 't1', uri: 'spotify:track:t1', name: 'Song', duration_ms: 201000,
    artists: [{ name: 'A' }, { name: 'B' }],
    album: { name: 'Album', images: [{ url: 'big' }, { url: 'small' }] },
  });
  assert.equal(spot.artist, 'A, B');
  assert.equal(spot.duration, 201);
  assert.equal(spot.art, 'small');
  assert.equal(mapYoutubeItem({ id: { videoId: 'v1' }, snippet: { title: 'Clip', channelTitle: 'Chan', thumbnails: { medium: { url: 'thumb' } } } }).art, 'thumb');
  assert.equal(mapYoutubeItem({ id: {} }), null);
  const apple = mapAppleSong({ id: 'a1', attributes: { name: 'Song', artistName: 'A', albumName: 'Al', durationInMillis: 180000, artwork: { url: 'https://x/{w}x{h}.jpg' } } });
  assert.equal(apple.art, 'https://x/200x200.jpg');
  assert.equal(apple.duration, 180);
});

test('spotify connect device matches the speaker by name', () => {
  const devices = [{ id: '1', name: 'Altaveu aseo' }, { id: '2', name: 'Dormitorio' }];
  assert.equal(spotifyDeviceFor(devices, 'dormitorio').id, '2');
  assert.equal(spotifyDeviceFor(devices, 'Altaveu').id, '1');
  assert.equal(spotifyDeviceFor(devices, 'Cuina'), null);
  assert.match(spotifyAuthorizeUrl('cid', 'http://127.0.0.1:8888/callback'), /accounts\.spotify\.com\/authorize\?client_id=cid/);
});

test('navidrome connect, search and stream URL; info leaks no password', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url).includes('/rest/ping')) return jsonRes({ 'subsonic-response': { status: 'ok' } });
    if (String(url).includes('/rest/search3')) {
      return jsonRes({ 'subsonic-response': { status: 'ok', searchResult3: { song: [{ id: 's1', title: 'Song', artist: 'A', album: 'Al', duration: 10 }] } } });
    }
    throw new Error(`unexpected ${url}`);
  };
  const storage = fakeStorage();
  const music = createMusicService({ storage, fetchImpl });
  await music.init();
  const info = await music.connect('navidrome', { url: 'http://navidrome:4533/', username: 'josep', password: 'pw', streamUrl: 'https://navidrome.example.com/' });
  assert.equal(info.providers.navidrome.configured, true);
  assert.equal(info.providers.navidrome.url, 'http://navidrome:4533/');
  assert.equal(info.providers.navidrome.streamUrl, 'https://navidrome.example.com/');
  assert.ok(!JSON.stringify(info).includes('pw'));
  const { results } = await music.search('navidrome', 'song');
  assert.equal(results[0].title, 'Song');
  const target = music.playUrl('navidrome', 's1');
  assert.match(target.url, /^https:\/\/navidrome\.example\.com\/rest\/stream\?/);
  assert.equal(target.contentType, 'url');
  assert.ok(seen.every((u) => !u.includes('pw')));
});

test('spotify search and play go through the refresh token and Connect', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(`${opts.method || 'GET'} ${url}`);
    if (String(url).includes('accounts.spotify.com')) return jsonRes({ access_token: 'at', expires_in: 3600 });
    if (String(url).includes('/search')) {
      return jsonRes({ tracks: { items: [{ id: 't1', uri: 'spotify:track:t1', name: 'Song', artists: [{ name: 'A' }], album: { name: 'Al', images: [] } }] } });
    }
    if (String(url).includes('/me/player/devices')) return jsonRes({ devices: [{ id: 'd1', name: 'Dormitorio' }] });
    if (String(url).includes('/me/player/play')) return jsonRes(null);
    if (String(url).endsWith('/me')) return jsonRes({ id: 'josep' });
    throw new Error(`unexpected ${url}`);
  };
  const music = createMusicService({ storage: fakeStorage(), fetchImpl });
  await music.init();
  await music.connect('spotify', { clientId: 'cid', clientSecret: 'cs', refreshToken: 'rt' });
  const { results } = await music.search('spotify', 'song');
  assert.equal(results[0].uri, 'spotify:track:t1');
  const out = await music.spotifyPlay('dormitorio', results[0].uri);
  assert.equal(out.device, 'Dormitorio');
  assert.ok(calls.some((c) => c.startsWith('PUT') && c.includes('device_id=d1')));
  await assert.rejects(() => music.spotifyPlay('Cuina', results[0].uri), /does not see a device/);
});

test('hub plays navidrome on the linked speaker via HA play_media', async () => {
  const sent = [];
  const homeassistant = {
    id: 'homeassistant', title: 'Home Assistant',
    init: async () => {}, isConnected: () => true, info: () => ({ connected: true }),
    watch: () => {}, devices: async () => [], read: async () => ({}),
    send: async (kind, id, patch) => { sent.push({ kind, id, patch }); },
  };
  const music = {
    id: 'music', title: 'Music',
    init: async () => {}, info: () => ({ connected: true, providers: {} }),
    playUrl: () => ({ url: 'http://nuc/rest/stream?id=s1', contentType: 'url' }),
    spotifyPlay: async () => ({ ok: true }),
  };
  const hub = createHub({ storage: fakeStorage(), services: { homeassistant, music }, pollIntervalMs: 0 });
  hub.setLinks({
    furniture: [{ id: 'nestMini', type: 'nestMini', pos: [1, 1], link: { service: 'homeassistant', id: 'media_player.dormitorio' } }],
  });
  const out = await hub.musicPlay('nestMini', { provider: 'navidrome', track: 's1', speakerName: 'dormitorio' });
  assert.equal(out.ok, true);
  assert.deepEqual(sent, [{
    kind: 'speaker', id: 'media_player.dormitorio',
    patch: { playMedia: { url: 'http://nuc/rest/stream?id=s1', contentType: 'url' } },
  }]);
  await assert.rejects(
    () => hub.musicPlay('nestMini', { provider: 'apple', track: 'a1' }),
    /not played on a speaker/,
  );
  hub.dispose();
});

test('HA playMedia patch becomes a play_media service call', () => {
  const calls = buildHomeAssistantCalls('media_player.dormitorio',
    { playMedia: { url: 'http://nuc/stream', contentType: 'url' } }, {}, { kind: 'speaker' });
  assert.deepEqual(calls, [{
    domain: 'media_player', service: 'play_media',
    data: { entity_id: 'media_player.dormitorio', media_content_type: 'url', media_content_id: 'http://nuc/stream' },
  }]);
});
