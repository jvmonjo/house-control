import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHub } from '../src/hub.js';
import {
  mapHomeAssistantDevice,
  mapHomeAssistantReading,
  buildHomeAssistantCalls,
} from '../src/services/homeassistant.js';

const speakerState = {
  entity_id: 'media_player.altaveu_aseo',
  state: 'playing',
  attributes: {
    friendly_name: 'Altaveu aseo',
    device_class: 'speaker',
    volume_level: 0.42,
    is_volume_muted: false,
    media_title: 'Song',
    media_artist: 'Artist',
    media_album_name: 'Album',
    app_name: 'Spotify',
    entity_picture: '/api/media_player_proxy/media_player.altaveu_aseo?token=x',
    media_position: 61,
    media_duration: 214,
    supported_features: 0,
  },
};

test('a Home Assistant speaker is a speaker device, not a TV', () => {
  const device = mapHomeAssistantDevice(speakerState);
  assert.equal(device.kind, 'speaker');
  const tv = mapHomeAssistantDevice({
    entity_id: 'media_player.tele',
    state: 'on',
    attributes: { device_class: 'tv' },
  });
  assert.equal(tv.kind, 'tv');
});

test('speaker reading carries title, artist, album, art and progress', () => {
  const reading = mapHomeAssistantReading(speakerState);
  assert.deepEqual(reading.speaker, {
    on: true,
    known: true,
    online: true,
    playing: 'playing',
    volume: 0.42,
    muted: false,
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    app: 'Spotify',
    art: '/api/media_player_proxy/media_player.altaveu_aseo?token=x',
    position: 61,
    duration: 214,
  });
});

test('speaker commands map to media_player services, volume as a fraction', () => {
  const calls = buildHomeAssistantCalls('media_player.altaveu_aseo',
    { key: 'next', volume: 0.5, muted: true }, {}, { kind: 'speaker' });
  assert.deepEqual(calls.map((c) => [c.service, c.data]), [
    ['volume_set', { entity_id: 'media_player.altaveu_aseo', volume_level: 0.5 }],
    ['volume_mute', { entity_id: 'media_player.altaveu_aseo', is_volume_muted: true }],
    ['media_next_track', { entity_id: 'media_player.altaveu_aseo' }],
  ]);
  // A TV volume stays a percentage.
  const tvCalls = buildHomeAssistantCalls('media_player.tele', { volume: 50 }, {}, { kind: 'tv' });
  assert.equal(tvCalls[0].data.volume_level, 0.5);
});

test('hub registers linked speaker furniture and routes its commands', async () => {
  const sent = [];
  const fake = {
    id: 'homeassistant',
    title: 'Home Assistant',
    init: async () => {},
    isConnected: () => true,
    info: () => ({ connected: true }),
    watch: () => {},
    read: async () => ({ 'media_player.altaveu_aseo': mapHomeAssistantReading(speakerState) }),
    send: async (kind, id, patch) => { sent.push([kind, id, patch]); },
    dispose: () => {},
  };
  const hub = createHub({ pollIntervalMs: 0, services: { homeassistant: fake } });
  try {
    hub.setLinks({
      furniture: [
        { id: 'nestMini', type: 'nestMini', pos: [1, 1], link: { service: 'homeassistant', id: 'media_player.altaveu_aseo' } },
        { id: 'nestMini', type: 'googleHome', pos: [2, 1], link: { service: 'homeassistant', id: 'media_player.altaveu_aseo' } },
      ],
    });
    const update = await hub.poll();
    assert.equal(update.speakers.nestMini.title, 'Song');
    assert.equal(update.speakers.nestMini.known, true);
    assert.equal(update.speakers.nestMini2.title, 'Song'); // duplicate id healed
    const res = await hub.command({ kind: 'speaker', id: 'nestMini', patch: { key: 'playpause' } });
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(sent, [['speaker', 'media_player.altaveu_aseo', { key: 'playpause' }]]);
  } finally {
    hub.dispose();
  }
});

test('cover art inlines as a data URI only for real images', async () => {
  const { artDataUri } = await import('../src/services/homeassistant.js');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  assert.match(artDataUri(jpeg), /^data:image\/jpeg;base64,/);
  assert.equal(artDataUri(Buffer.from('<html>login</html>')), null);
  assert.equal(artDataUri(Buffer.alloc(600_001, 0xff)), null);
  assert.equal(artDataUri(null), null);
});
