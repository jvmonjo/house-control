import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createServer } from '../src/index.js';
import { createStorage } from '../src/storage.js';
import { createTVService, sameTVDevice } from '../src/services/tv.js';
import {
  ProtoBuilder,
  parseProto,
  unframeProto,
  wolBroadcast,
  wolPacket,
} from '../src/services/tv/common.js';
import {
  airPlayKind,
  mergeFoundTVs,
  parseSSDP,
  probeAndroidTVLan,
  scanTVs,
  validLanPrefix,
} from '../src/services/tv/discovery.js';
import {
  parseRokuActiveApp,
  parseRokuApps,
  parseRokuDeviceInfo,
  parseRokuPlaying,
  rokuName,
  rokuPathPart,
} from '../src/services/tv/roku.js';
import {
  parseSamsungEvent,
  parseSamsungInfo,
  samsungKeyMessage,
  samsungLaunchMessage,
  samsungSoap,
  samsungSocketURLs,
  samsungTextMessage,
} from '../src/services/tv/samsung.js';
import {
  isLGPowerOn,
  lgButtonMessage,
  lgRegistrationPayload,
  parseLGInputs,
  parseLGLaunchPoints,
  parseLGMacAddress,
  parseLGPayload,
  parseLGVolume,
} from '../src/services/tv/lg.js';
import {
  decodeCastMessage,
  encodeCastMessage,
  frameCastMessage,
  parseCastEureka,
  parseCastMediaState,
  parseCastReceiverState,
  unframeCastMessage,
} from '../src/services/tv/cast.js';
import {
  generateAndroidTVIdentity,
  rsaNumbersFromCertDER,
} from '../src/services/tv/androidtv.js';
import {
  BinaryPlist,
  HAPChaChaCipher,
  HAPSRP,
  HAPSession,
  HAPTLV8,
  OPACK,
  credentialsFromSecrets,
  encodeBplistValue,
  generateEd25519,
  generateX25519,
  opackArray,
  opackAsDouble,
  opackAsInt,
  opackAsString,
  opackBool,
  opackData,
  opackDict,
  opackDouble,
  opackGet,
  opackInt,
  opackNull,
  opackString,
  opackUint,
  opackUuid,
  writeCredentialsToSecrets,
} from '../src/services/tv/appletv-hap.js';
import { powerFromSystemStatus } from '../src/services/tv/appletv-companion.js';
import {
  AirPlayDataStreamChannel,
  AirPlayHTTP,
  MRPCodec,
  MRPState,
  MRPWire,
  appleTVModelName,
  isAppleTVModel,
  parseAppleTVInfo,
} from '../src/services/tv/appletv.js';

// MARK: - Apple TV HAP / SRP-6a / OPACK / BinaryPlist

test('Apple TV SRP-6a matches golden RFC 5054 3072-bit vector', () => {
  const pin = '0427';
  const salt = Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex');
  const a = Buffer.alloc(32, 0x11);
  const b = Buffer.alloc(32, 0x22);
  const aBig = HAPSRP.bigIntFromBytes(a);
  const bBig = HAPSRP.bigIntFromBytes(b);

  // Compute server public B = (k*v + g^b) mod N
  const inner = HAPSRP.sha512(Buffer.from(`Pair-Setup:${pin}`, 'utf8'));
  const x = HAPSRP.bigIntFromBytes(HAPSRP.sha512(salt, inner));
  const modPow = (base, exp, mod) => {
    let r = 1n;
    let cur = base % mod;
    let e = exp;
    while (e > 0n) {
      if (e & 1n) r = (r * cur) % mod;
      e >>= 1n;
      cur = (cur * cur) % mod;
    }
    return r;
  };
  const padded = (v) => {
    const hex = v.toString(16).padStart(HAPSRP.primeBytes * 2, '0');
    return Buffer.from(hex, 'hex');
  };
  const k = HAPSRP.bigIntFromBytes(HAPSRP.sha512(HAPSRP.bigIntToBytes(HAPSRP.prime), padded(HAPSRP.generator)));
  const v = modPow(HAPSRP.generator, x, HAPSRP.prime);
  const B = (k * v + modPow(HAPSRP.generator, bBig, HAPSRP.prime)) % HAPSRP.prime;

  const { M1, M2, K } = HAPSRP.process({
    pin,
    salt,
    serverPublic: HAPSRP.bigIntToBytes(B),
    clientPrivate: aBig,
  });

  assert.equal(
    K.toString('hex'),
    'dc0c9abb12eeb25ab424fb001af4461d9967c30e6ae5fc8e13f682448ad79740e82f80e34c8e53b784fd93760d072d99d59ad32a0fe4dccf957a70a894d6fb64',
  );
  assert.equal(
    M1.toString('hex'),
    '225eb573147b1286fa3241c2ded6e92304ee57601d5aa978f03ae223381bffc990f07ab7fb4347d78cc5340942ba964c68ecf7ba46dd62ce2290de2db9f941bd',
  );
  assert.equal(
    M2.toString('hex'),
    '2fa697785312df678132e24813eb3582efe761fd9afa772bb9b6a1f2aab32e78f8a4b5d47898b7af3f30f74be4d8dbcc5ff6dcc426cd0210d8e69d3827703df0',
  );
});

test('Apple TV Pair-Setup M5/M6 and Pair-Verify M1..M4 round-trip', () => {
  const signingKey = generateEd25519();
  const pairingId = Buffer.from('CLIENT-1234', 'utf8');
  const atvSigning = generateEd25519();
  const atvId = Buffer.from('ATV-5678', 'utf8');
  const sessionKeyK = crypto.randomBytes(64);

  const { encrypted: m5, encryptKey } = HAPSRP.step3({
    pairingId,
    signingKey,
    sessionKeyK,
    name: 'House Control',
  });
  const dec5 = new HAPChaChaCipher(encryptKey, encryptKey, 8).decrypt(m5, { nonce: Buffer.from('PS-Msg05') });
  const tlv5 = HAPTLV8.decode(dec5);
  assert.deepEqual(tlv5.get(HAPTLV8.identifier), pairingId);
  assert.deepEqual(tlv5.get(HAPTLV8.publicKey), signingKey.rawPublic);
  assert.ok(tlv5.get(HAPTLV8.name)?.length > 0);

  const m6Plain = HAPTLV8.encode([
    [HAPTLV8.identifier, atvId],
    [HAPTLV8.publicKey, atvSigning.rawPublic],
  ]);
  const m6 = new HAPChaChaCipher(encryptKey, encryptKey, 8).encrypt(m6Plain, { nonce: Buffer.from('PS-Msg06') });
  const creds = HAPSRP.step4({ encrypted: m6, encryptKey, signingKey, pairingId });
  const secrets = {};
  writeCredentialsToSecrets(creds, secrets, 'airplay');
  assert.deepEqual(credentialsFromSecrets(secrets, 'airplay'), creds);

  // Pair-Verify M1..M4
  const clientEph = generateX25519();
  const serverEph = generateX25519();
  const shared = crypto.diffieHellman({ privateKey: serverEph.privateKey, publicKey: clientEph.publicKey });
  const verifyKey = HAPSRP.hkdf('Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', shared);
  const serverSig = crypto.sign(
    null,
    Buffer.concat([serverEph.rawPublic, atvId, clientEph.rawPublic]),
    atvSigning.privateKey,
  );
  const m2Plain = HAPTLV8.encode([
    [HAPTLV8.identifier, atvId],
    [HAPTLV8.signature, serverSig],
  ]);
  const m2Enc = new HAPChaChaCipher(verifyKey, verifyKey, 8).encrypt(m2Plain, { nonce: Buffer.from('PV-Msg02') });
  const { encryptedM3, sharedSecret } = HAPSRP.verify1({
    credentials: creds,
    ephemeral: clientEph,
    serverPublic: serverEph.rawPublic,
    encrypted: m2Enc,
  });
  assert.deepEqual(sharedSecret, shared);
  const dec3 = new HAPChaChaCipher(verifyKey, verifyKey, 8).decrypt(encryptedM3, { nonce: Buffer.from('PV-Msg03') });
  const tlv3 = HAPTLV8.decode(dec3);
  assert.deepEqual(tlv3.get(HAPTLV8.identifier), pairingId);
  assert.ok(crypto.verify(
    null,
    Buffer.concat([clientEph.rawPublic, pairingId, serverEph.rawPublic]),
    signingKey.publicKey,
    tlv3.get(HAPTLV8.signature),
  ));
});

test('HAP TLV8 fragments >255 bytes and HAPSession/ChaCha nonces work', () => {
  const big = crypto.randomBytes(600);
  const enc = HAPTLV8.encode([[HAPTLV8.publicKey, big], [HAPTLV8.seqNo, Buffer.from([3])]]);
  const dec = HAPTLV8.decode(enc);
  assert.deepEqual(dec.get(HAPTLV8.publicKey), big);
  assert.deepEqual(dec.get(HAPTLV8.seqNo), Buffer.from([3]));

  const kOut = crypto.randomBytes(32);
  const kIn = crypto.randomBytes(32);
  const tx = new HAPSession();
  const rx = new HAPSession();
  tx.enable(kOut, kIn);
  rx.enable(kIn, kOut);
  const payload = crypto.randomBytes(2500);
  const wire = tx.encrypt(payload);
  // Feed in odd chunks
  const p1 = rx.decrypt(wire.subarray(0, 777));
  const p2 = rx.decrypt(wire.subarray(777, 1500));
  const p3 = rx.decrypt(wire.subarray(1500));
  assert.deepEqual(Buffer.concat([p1, p2, p3]), payload);

  // 12-byte Companion nonce
  const cTx = new HAPChaChaCipher(kOut, kIn, 12);
  const cRx = new HAPChaChaCipher(kIn, kOut, 12);
  const aad = Buffer.from([0x08, 0x00, 0x00, 0x10]);
  const msg = Buffer.from('companion payload');
  assert.deepEqual(cRx.decrypt(cTx.encrypt(msg, { aad }), { aad }), msg);
});

test('OPACK pack/unpack round-trips nested types and backrefs', () => {
  const uuid = crypto.randomBytes(16);
  const node = opackDict([
    ['null', opackNull()],
    ['yes', opackBool(true)],
    ['no', opackBool(false)],
    ['small', opackInt(5)],
    ['u16', opackUint(1000)],
    ['neg', opackInt(-42)],
    ['dbl', opackDouble(3.5)],
    ['str', opackString('House Control')],
    ['dup', opackString('House Control')],
    ['bin', opackData(Buffer.from([1, 2, 3, 4]))],
    ['id', opackUuid(uuid)],
    ['arr', opackArray([opackString('a'), opackString('House Control'), opackInt(0)])],
  ]);
  const packed = OPACK.pack(node);
  const unpacked = OPACK.unpack(packed);
  assert.equal(opackGet(unpacked, 'null').t, 'null');
  assert.equal(opackGet(unpacked, 'yes').v, true);
  assert.equal(opackGet(unpacked, 'no').v, false);
  assert.equal(opackAsInt(opackGet(unpacked, 'small')), 5);
  assert.equal(opackAsInt(opackGet(unpacked, 'u16')), 1000);
  assert.equal(opackAsDouble(opackGet(unpacked, 'dbl')), 3.5);
  assert.equal(opackAsString(opackGet(unpacked, 'str')), 'House Control');
  assert.equal(opackAsString(opackGet(unpacked, 'dup')), 'House Control');
  assert.deepEqual(opackGet(unpacked, 'bin').v, Buffer.from([1, 2, 3, 4]));
  assert.deepEqual(opackGet(unpacked, 'id').v, uuid);
  assert.equal(opackGet(unpacked, 'arr').v.length, 3);
  assert.equal(powerFromSystemStatus(1), false);
  assert.equal(powerFromSystemStatus(3), true);
  assert.equal(powerFromSystemStatus(99), null);
});

test('BinaryPlist round-trips JS objects, XML info, and RTI sessionUUID', () => {
  const bplist = encodeBplistValue({
    isRemoteControlOnly: true,
    name: 'House Control',
    count: 42,
    nested: { data: Buffer.from([0xde, 0xad, 0xbe, 0xef]) },
    items: ['one', 'two'],
  });
  const decoded = BinaryPlist.decode(bplist);
  assert.equal(decoded.isRemoteControlOnly, true);
  assert.equal(decoded.name, 'House Control');
  assert.equal(decoded.count, 42);
  assert.deepEqual(decoded.nested.data, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
  assert.deepEqual(decoded.items, ['one', 'two']);

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <plist version="1.0"><dict>
    <key>model</key><string>AppleTV14,1</string>
    <key>name</key><string>Living Room</string>
    <key>macAddress</key><string>AA:BB:CC:DD:EE:FF</string>
  </dict></plist>`;
  const info = parseAppleTVInfo(Buffer.from(xml));
  assert.equal(info.model, 'Apple TV 4K (3rd gen)');
  assert.equal(info.name, 'Living Room');
  assert.equal(info.mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(isAppleTVModel('AppleTV14,1'), true);
  assert.equal(appleTVModelName('AppleTV6,2'), 'Apple TV 4K');

  // RTI input text payload round-trip
  const uuid = crypto.randomBytes(16);
  const rti = BinaryPlist.rtiInputTextPayload(uuid, 'hola món');
  const rtiDecoded = BinaryPlist.decode(rti);
  assert.equal(rtiDecoded.$archiver, 'RTIKeyedArchiver');
  assert.equal(rtiDecoded.$objects[3], 'hola món');
  assert.deepEqual(rtiDecoded.$objects[5]['NS.uuidbytes'], uuid);

  // AirPlay HTTP & DataStream framing
  const rawReq = AirPlayHTTP.formatRequest({ method: 'POST', uri: '/pair-setup', body: Buffer.from('abc') });
  assert.ok(rawReq.toString('utf8').includes('Content-Length: 3'));
  const { response } = AirPlayHTTP.parseResponse(Buffer.from('RTSP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nhi'));
  assert.equal(response.status, 200);
  assert.equal(response.body.toString('utf8'), 'hi');

  const dsFrame = AirPlayDataStreamChannel.encodeFrame({
    type: 'sync',
    command: 'comm',
    seqno: 123456n,
    payload: Buffer.from('xyz'),
  });
  const { frame } = AirPlayDataStreamChannel.decodeFrame(dsFrame);
  assert.equal(frame.type, 'sync');
  assert.equal(frame.command, 'comm');
  assert.equal(frame.seqno, 123456n);
  assert.equal(frame.payload.toString('utf8'), 'xyz');

  const mrpMsg = Buffer.from([0x10, 0x20, 0x30]);
  assert.deepEqual(AirPlayDataStreamChannel.decodeMRPData(AirPlayDataStreamChannel.encodeMRPData([mrpMsg])), [mrpMsg]);
});

test('MRPState preserves tvOS 27.2 app-detection fixes', () => {
  const state = new MRPState();

  // tvOS 27.2 sends SetNowPlayingPlayer without SetNowPlayingClient
  const msgPlayer = (bundle, display, pid) => MRPWire.parse(
    MRPCodec.envelope(MRPCodec.msgSetNowPlayingPlayer, {
      extField: MRPCodec.extSetNowPlayingPlayer,
      buildExt: (m) => m.message(1, (p) => p
        .message(2, (c) => c.string(2, bundle).string(7, display))
        .message(3, (pl) => pl.string(1, pid))),
    }),
  );
  const msgClientProps = (bundle, display, ts) => MRPWire.parse(
    MRPCodec.envelope(MRPCodec.msgPlayerClientProperties, {
      extField: MRPCodec.extPlayerClientProperties,
      buildExt: (m) => m
        .message(1, (p) => p.message(2, (c) => c.string(2, bundle).string(7, display)))
        .double(2, ts),
    }),
  );

  // Set player for Netflix first (no SetNowPlayingClient)
  assert.equal(state.apply(msgPlayer('com.netflix.Netflix', 'Netflix', 'p1')), true);
  assert.equal(state.appId, 'com.netflix.Netflix');
  assert.equal(state.appName, 'Netflix');

  // Record lastPlayingTimestamp for Netflix
  state.apply(msgClientProps('com.netflix.Netflix', 'Netflix', 1000.0));
  // Idle system client SetNowPlayingPlayer must NOT overwrite Netflix
  state.apply(msgPlayer('com.apple.HeadBoard', 'Home', 'hb'));
  assert.equal(state.appId, 'com.netflix.Netflix');

  // A newer lastPlayingTimestamp from YouTube SHOULD switch active client when idle
  state.apply(msgClientProps('com.google.ios.youtube', 'YouTube', 2000.0));
  assert.equal(state.appId, 'com.google.ios.youtube');

  // SetState starts playing Netflix -> takes over active client
  const setStatePlaying = MRPWire.parse(
    MRPCodec.envelope(MRPCodec.msgSetState, {
      extField: MRPCodec.extSetState,
      buildExt: (s) => s
        .int(6, 1) // playing
        .message(9, (p) => p
          .message(2, (c) => c.string(2, 'com.netflix.Netflix').string(7, 'Netflix'))
          .message(3, (pl) => pl.string(1, 'p1')))
        .message(3, (q) => q.int(1, 0).message(2, (it) => it
          .string(1, 'ep1')
          .message(2, (meta) => meta.string(1, 'Pilot').string(63, 'Severance')))),
    }),
  );
  assert.equal(state.apply(setStatePlaying), true);
  assert.equal(state.appId, 'com.netflix.Netflix');
  assert.equal(state.playing, 'playing');
  assert.equal(state.title, 'Severance · Pilot');
  // While playing, clearIdleActiveClient does nothing
  assert.equal(state.clearIdleActiveClient(), false);

  // Stop playback -> idle -> clearIdleActiveClient clears activeClientId
  const setStateStopped = MRPWire.parse(
    MRPCodec.envelope(MRPCodec.msgSetState, {
      extField: MRPCodec.extSetState,
      buildExt: (s) => s
        .int(6, 3) // stopped
        .message(9, (p) => p
          .message(2, (c) => c.string(2, 'com.netflix.Netflix').string(7, 'Netflix'))
          .message(3, (pl) => pl.string(1, 'p1'))),
    }),
  );
  state.apply(setStateStopped);
  assert.equal(state.playing, 'idle');
  assert.equal(state.clearIdleActiveClient(), true);
  assert.equal(state.appId, null);
});

// MARK: - Cast / Roku / Samsung / LG / Android TV / WoL / Discovery

test('CastMessage matches exact protobuf bytes and unframes chunked streams', () => {
  const encoded = encodeCastMessage({ source: 'a', destination: 'b', namespace: 'c', payload: '{}' });
  assert.deepEqual(
    encoded,
    Buffer.from([0x08, 0x00, 0x12, 0x01, 0x61, 0x1a, 0x01, 0x62, 0x22, 0x01, 0x63, 0x28, 0x00, 0x32, 0x02, 0x7b, 0x7d]),
  );
  const decoded = decodeCastMessage(encoded);
  assert.equal(decoded.source, 'a');
  assert.equal(decoded.destination, 'b');
  assert.equal(decoded.namespace, 'c');
  assert.equal(decoded.payload, '{}');

  const framed = frameCastMessage({ source: 's', destination: 'd', namespace: 'ns', payload: '{"ok":true}' });
  const r1 = unframeCastMessage(framed.subarray(0, 6));
  assert.equal(r1.message, null);
  const r2 = unframeCastMessage(Buffer.concat([r1.rest, framed.subarray(6)]));
  assert.equal(r2.message.payload, '{"ok":true}');
  assert.equal(r2.rest.length, 0);

  const rx = parseCastReceiverState({
    status: {
      isStandBy: false,
      volume: { level: 0.42, muted: false },
      applications: [{
        appId: '233637DE',
        displayName: 'YouTube',
        transportId: 't-1',
        namespaces: [{ name: 'urn:x-cast:com.google.cast.media' }],
        isIdleScreen: false,
      }],
    },
  });
  assert.equal(rx.tv.volume, 42);
  assert.equal(rx.tv.app, 'YouTube');
  assert.equal(rx.app.hasMedia, true);

  const media = parseCastMediaState({
    status: [{ mediaSessionId: 7, playerState: 'PLAYING', media: { metadata: { title: 'Demo' } } }],
  });
  assert.deepEqual(media, { playing: 'playing', title: 'Demo', sessionId: 7 });

  const eureka = parseCastEureka(Buffer.from(JSON.stringify({
    name: 'Bedroom',
    device_info: { model_name: 'Chromecast', manufacturer: 'Google' },
  })));
  assert.deepEqual(eureka, { name: 'Bedroom', model: 'Chromecast', maker: 'Google' });
});

test('Roku, Samsung, LG, Android TV, Wake-on-LAN, and Discovery helpers', () => {
  // Roku
  const rokuInfo = parseRokuDeviceInfo(Buffer.from(
    '<device-info><user-device-name>Lounge Roku</user-device-name><model-name>Roku Ultra</model-name><is-tv>true</is-tv></device-info>',
  ));
  assert.equal(rokuName(rokuInfo), 'Lounge Roku');
  assert.deepEqual(parseRokuActiveApp('<active-app><app id="12" type="appl">Netflix</app></active-app>'), { id: '12', name: 'Netflix' });
  assert.equal(parseRokuApps('<apps><app id="12" type="appl">Netflix</app><app id="tvinput.hdmi1" type="tvin">HDMI 1</app></apps>').length, 2);
  assert.equal(parseRokuPlaying('<player state="play"/>'), 'playing');
  assert.equal(rokuPathPart('a b!'), 'a%20b%21');

  // Samsung
  const urls = samsungSocketURLs('192.168.1.10', 'tok123');
  assert.ok(urls[0].includes('name=SG91c2UgQ29udHJvbA=='));
  assert.ok(urls[0].includes('&token=tok123'));
  assert.equal(JSON.parse(samsungKeyMessage('KEY_HOME')).params.DataOfCmd, 'KEY_HOME');
  assert.equal(JSON.parse(samsungTextMessage('hi')).params.Cmd, Buffer.from('hi').toString('base64'));
  assert.equal(JSON.parse(samsungLaunchMessage('123')).params.data.appId, '123');
  assert.deepEqual(parseSamsungEvent({ event: 'ms.channel.connect', data: { token: 99 } }), { type: 'connected', token: '99' });
  const samInfo = parseSamsungInfo(JSON.stringify({
    device: { type: 'Samsung SmartTV', name: '[TV] Living Room', modelName: 'QN90C', wifiMac: 'AA:BB:CC:DD:EE:FF', PowerState: 'on' },
  }));
  assert.equal(samInfo.name, 'Living Room');
  assert.equal(samInfo.power, 'on');
  assert.ok(samsungSoap('GetVolume', '<Channel>Master</Channel>').toString('utf8').includes('<u:GetVolume'));

  // LG
  assert.equal(lgButtonMessage('UP'), 'type:button\nname:UP\n\n');
  assert.deepEqual(parseLGVolume({ volumeStatus: { volume: 25, muteStatus: true } }), { volume: 25, muted: true });
  assert.deepEqual(parseLGVolume({ volume: 10, muted: false }), { volume: 10, muted: false });
  assert.equal(isLGPowerOn('Power Off'), false);
  assert.equal(isLGPowerOn('Active'), true);
  assert.equal(parseLGMacAddress({ wiredInfo: { state: 'disconnected', macAddress: '11:22:33:44:55:66' }, wifiInfo: { state: 'connected', macAddress: 'AA:BB:CC:DD:EE:FF' } }), 'AA:BB:CC:DD:EE:FF');
  assert.equal(parseLGLaunchPoints({ launchPoints: [{ id: 'netflix', title: 'Netflix' }] }).length, 1);
  assert.equal(parseLGInputs({ devices: [{ id: 'HDMI_1', label: 'HDMI 1', appId: 'com.webos.app.hdmi1' }] }).length, 1);
  assert.ok(lgRegistrationPayload('abc', true).manifest.signed);
  assert.ok(!lgRegistrationPayload('abc', false).manifest.signed);
  assert.throws(() => parseLGPayload({ type: 'error', error: '401' }));

  // Android TV identity + RSA numbers + Protobuf
  const ident = generateAndroidTVIdentity('atvremote');
  const rsa = rsaNumbersFromCertDER(ident.certDER);
  assert.ok(rsa && rsa.modulus.length === 256 && rsa.exponent.length > 0);
  const pb = new ProtoBuilder().int(1, 2).message(10, (m) => m.string(1, 'atvremote')).framed();
  const { messages } = unframeProto(pb);
  assert.equal(messages.length, 1);
  assert.equal(parseProto(messages[0]).message(10).string(1), 'atvremote');

  // Wake-on-LAN
  const magic = wolPacket('AA:BB:CC:DD:EE:FF');
  assert.equal(magic.length, 102);
  assert.equal(magic.subarray(0, 6).toString('hex'), 'ffffffffffff');
  assert.equal(magic.subarray(6, 12).toString('hex'), 'aabbccddeeff');
  assert.equal(wolBroadcast('192.168.1.42'), '192.168.1.255');

  // Discovery
  assert.equal(airPlayKind({ model: 'AppleTV14,1' }), 'appletv');
  assert.equal(airPlayKind({ manufacturer: 'Samsung Electronics' }), 'samsung');
  const ssdp = parseSSDP('HTTP/1.1 200 OK\r\nST: roku:ecp\r\nLOCATION: http://192.168.1.50:8060/\r\n\r\n');
  assert.deepEqual({ kind: ssdp.kind, host: ssdp.host, port: ssdp.port }, { kind: 'roku', host: '192.168.1.50', port: 8060 });
  const merged = mergeFoundTVs([
    { kind: 'androidtv', name: 'Sony TV', host: '192.168.1.20', port: 6466 },
    { kind: 'cast', name: 'Sony TV', host: '192.168.1.20', port: 8009, model: 'BRAVIA' },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].castHost, '192.168.1.20');
  assert.equal(merged[0].model, 'BRAVIA');

  // Already linked as Cast, later discovered as Android TV at the same
  // address: one device, not offered again for pairing (and vice versa).
  const linkedCast = { kind: 'cast', name: 'Google TV blanc', host: '192.168.1.51' };
  assert.equal(sameTVDevice(linkedCast,
    { kind: 'androidtv', name: 'Google TV blanc', host: '192.168.1.51' }), true);
  assert.equal(sameTVDevice(
    { kind: 'androidtv', name: 'Google TV blanc', host: '192.168.1.51', castHost: '192.168.1.51' },
    { kind: 'cast', name: 'Google TV blanc', host: '192.168.1.51' }), true);
  // Address changed: same name across the Cast/Android TV pair still matches.
  assert.equal(sameTVDevice(linkedCast,
    { kind: 'androidtv', name: 'google tv blanc', host: '192.168.1.60' }), true);
  // Different devices stay different.
  assert.equal(sameTVDevice(linkedCast,
    { kind: 'cast', name: 'Altaveu aseo', host: '192.168.1.52' }), false);
  assert.equal(sameTVDevice(linkedCast,
    { kind: 'appletv', name: 'Sala d’estar', host: '192.168.1.51' }), false);
});

test('Android TV discovery falls back to probing 6466 on the declared /24', async () => {
  assert.equal(validLanPrefix('192.168.1'), true);
  assert.equal(validLanPrefix('192.168.1.0'), false);
  assert.equal(validLanPrefix('192.168.999'), false);
  assert.equal(validLanPrefix(''), false);
  assert.deepEqual(await probeAndroidTVLan({ prefix: 'nope', portOpenFn: async () => true }), []);

  // Bounded concurrency, own address excluded, only 6466 answers kept.
  let inFlight = 0;
  let maxInFlight = 0;
  const probed = [];
  const found = await probeAndroidTVLan({
    prefix: '192.168.1',
    excludeHosts: ['192.168.1.48'],
    concurrency: 8,
    portOpenFn: async (host, port) => {
      assert.equal(port, 6466);
      probed.push(host);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return host === '192.168.1.51';
    },
  });
  assert.equal(probed.length, 253);
  assert.ok(!probed.includes('192.168.1.48'));
  assert.ok(maxInFlight <= 8);
  assert.deepEqual(found, [{ kind: 'androidtv', name: 'Android TV', host: '192.168.1.51', port: 6466 }]);

  const browseEmpty = async () => [];
  const ssdpEmpty = async () => [];
  let probeCalls = 0;
  const probeLanFn = async () => {
    probeCalls += 1;
    return [{ kind: 'androidtv', name: 'Android TV', host: '192.168.1.51', port: 6466 }];
  };

  // mDNS silent + declared prefix: fallback result is merged in.
  const withFallback = await scanTVs(0.1, {
    browseFn: browseEmpty, ssdpFn: ssdpEmpty, prefix: '192.168.1', probeLanFn,
  });
  assert.equal(probeCalls, 1);
  assert.deepEqual(withFallback.map((tv) => [tv.kind, tv.host]), [['androidtv', '192.168.1.51']]);

  // No declared prefix: never scan a subnet.
  const noPrefix = await scanTVs(0.1, {
    browseFn: browseEmpty, ssdpFn: ssdpEmpty, prefix: '', probeLanFn,
  });
  assert.equal(probeCalls, 1);
  assert.deepEqual(noPrefix, []);

  // mDNS already found an Android TV: no fallback scan.
  const browseAndroid = async (service) => (service.startsWith('_androidtvremote2')
    ? [{ name: 'Google TV blanc', host: '192.168.1.51', port: 6466, txt: {} }]
    : []);
  const viaMdns = await scanTVs(0.1, {
    browseFn: browseAndroid, ssdpFn: ssdpEmpty, prefix: '192.168.1', probeLanFn,
  });
  assert.equal(probeCalls, 1);
  assert.equal(viaMdns[0].name, 'Google TV blanc');

  // A Cast answer at the same host names the generic fallback entry.
  const browseCastOnly = async (service) => (service.startsWith('_googlecast')
    ? [{ name: 'Google TV blanc', host: '192.168.1.51', port: 8009, txt: { fn: 'Google TV blanc', md: 'Chromecast' } }]
    : []);
  const castNamed = await scanTVs(0.1, {
    browseFn: browseCastOnly, ssdpFn: ssdpEmpty, prefix: '192.168.1', probeLanFn,
  });
  assert.equal(castNamed.length, 1);
  assert.equal(castNamed[0].kind, 'androidtv');
  assert.equal(castNamed[0].name, 'Google TV blanc');
  assert.equal(castNamed[0].castHost, '192.168.1.51');
});

// MARK: - Bridge integration, encryption at rest, backup & RBAC

test('TVService encrypts secrets, survives backup/restore, and WS RPC enforces RBAC', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hc-tv-test-'));
  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'hc-tv-restore-'));
  try {
    const storage = createStorage({ dataDir: dir });
    await storage.ensureDirs();
    const tvSvc = createTVService({
      storage,
      scanFn: async () => [{ kind: 'appletv', name: 'Saló', host: '192.168.1.30', port: 7000 }],
      createDriverFn: () => ({
        onChange: null,
        read: async () => ({ tv: { on: true, app: 'Netflix' }, tvFeatures: { power: true, keys: ['home'] } }),
        send: async () => {},
        watch() {},
        close() {},
      }),
    });
    await tvSvc.init();
    await storage.writeSecret('tv', [{
      id: 'appletv-abc12345',
      name: 'Saló',
      kind: 'appletv',
      host: '192.168.1.30',
      port: 7000,
      secrets: { airplayLtpk: 'AAAA', airplayLtsk: 'BBBB', airplayAtvId: 'CCCC', airplayClientId: 'DDDD' },
    }]);
    await tvSvc.init();
    assert.equal(tvSvc.isConnected(), true);
    assert.equal(tvSvc.info().tvs.length, 1);
    assert.equal(tvSvc.info().tvs[0].secrets, undefined);

    // Ensure on-disk secret is encrypted (not plaintext)
    const rawEnc = await fs.readFile(path.join(dir, 'secrets', 'tv.enc'), 'utf8');
    assert.ok(!rawEnc.includes('airplayLtsk'));

    // Backup/restore round-trip into another storage with a different master key
    const backup = await storage.exportBackupData({ includePlan: false, includeSecrets: true, includeUsers: false });
    const storage2 = createStorage({ dataDir: dir2 });
    await storage2.ensureDirs();
    const restored = await storage2.restoreBackupData(backup, { restorePlan: false, restoreSecrets: true, restoreUsers: false });
    assert.ok(restored.secrets.includes('tv'));
    const restoredTV = await storage2.readSecret('tv');
    assert.equal(restoredTV[0].secrets.airplayLtsk, 'BBBB');

    // Start bridge server and test /api/health + WS RPC RBAC
    const bridge = await createServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(dir, 'srv'),
      masterKey: '4'.repeat(64),
      adminUser: 'admin',
      adminPassword: 'Password123!',
      pollIntervalMs: 0,
      services: { tv: tvSvc },
    });
    try {
      const base = `http://127.0.0.1:${bridge.port}`;

      const health = await fetch(`${base}/api/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.ok('roborock' in health.services);
      assert.equal(health.services.tv.connected, true);

      // Login as admin
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'Password123!' }),
      });
      const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];

      // Create guest user and login
      await fetch(`${base}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ username: 'guest1', password: 'GuestPassword1!', role: 'guest' }),
      });
      const guestLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'guest1', password: 'GuestPassword1!' }),
      });
      const guestCookie = guestLogin.headers.get('set-cookie').split(';')[0];

      const wsRpc = (cookie, msg) => new Promise((res, rej) => {
        const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`, { headers: { Cookie: cookie } });
        ws.on('open', () => ws.send(JSON.stringify({ callId: 1, ...msg })));
        ws.on('message', (data) => {
          const parsed = JSON.parse(String(data));
          if (parsed.reply === 1) {
            ws.close();
            res(parsed.result);
          }
        });
        ws.on('error', rej);
      });

      // Guest denied for tv.pair / tv.code / tv.remove
      const guestPair = await wsRpc(guestCookie, { type: 'tv.pair', kind: 'roku', host: '127.0.0.1' });
      assert.match(guestPair.error || '', /Forbidden/i);
      const guestCode = await wsRpc(guestCookie, { type: 'tv.code', code: '1234' });
      assert.match(guestCode.error || '', /Forbidden/i);
      const guestRemove = await wsRpc(guestCookie, { type: 'tv.remove', id: 'appletv-abc12345' });
      assert.match(guestRemove.error || '', /Forbidden/i);

      // Admin allowed for services.discover('tv') and tv.remove
      const found = await wsRpc(adminCookie, { type: 'services.discover', service: 'tv' });
      assert.equal(found.found.length, 1);
      assert.equal(found.found[0].paired, true);

      const removed = await wsRpc(adminCookie, { type: 'tv.remove', id: 'appletv-abc12345' });
      assert.equal(removed.tv.connected, false);
      assert.equal(removed.tv.tvs.length, 0);
    } finally {
      await bridge.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(dir2, { recursive: true, force: true });
  }
});
