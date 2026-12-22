import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { kindTitle, portOpen } from './common.js';
import { fetchRokuDeviceInfo, rokuName } from './roku.js';
import { fetchSamsungInfo } from './samsung.js';
import { appleTVModelName, fetchAppleTVInfo, isAppleTVModel } from './appletv.js';

export { kindTitle };

// TV discovery on the local network: mDNS multicast (224.0.0.251:5353) for Android TV,
// Google Cast, AirPlay, and Apple TV Companion Link; SSDP M-SEARCH (239.255.255.250:1900)
// for Samsung, LG, and Roku; plus direct TCP port probing when pairing by IP address.

export const SSDP_TARGETS = [
  ['urn:samsung.com:device:RemoteControlReceiver:1', 'samsung'],
  ['urn:lge-com:service:webos-second-screen:1', 'lg'],
  ['roku:ecp', 'roku'],
];

export function normalizeTXT(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw || {})) {
    out[String(k).toLowerCase()] = String(v);
  }
  return out;
}

export function airPlayKind(input) {
  if (input && typeof input === 'object') {
    const txt = normalizeTXT(input);
    if (isAppleTVModel(txt.model)) return 'appletv';
    return airPlayKind(txt.manufacturer || '');
  }
  const m = String(input || '').toLowerCase();
  if (m.includes('samsung')) return 'samsung';
  if (m === 'lg' || m.startsWith('lg ') || m.includes('lg electronics')) return 'lg';
  if (m.includes('roku')) return 'roku';
  return null;
}

export function ssdpRequest(st) {
  return `M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ${st}\r\n\r\n`;
}

export function parseSSDP(text) {
  const lines = String(text || '').split(/\r?\n/);
  if (!lines.length) return null;
  const status = lines[0].toUpperCase();
  if (!status.startsWith('HTTP/') || !status.includes('200')) return null;
  const headers = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    headers[name] = line.slice(colon + 1).trim();
  }
  const st = headers.st;
  const loc = headers.location;
  if (!st || !loc) return null;
  const target = SSDP_TARGETS.find(([t]) => t.toLowerCase() === st.toLowerCase());
  if (!target) return null;
  let parsed;
  try {
    parsed = new URL(loc);
  } catch {
    return null;
  }
  const host = parsed.hostname;
  if (!host) return null;
  const kind = target[1];
  const port = kind === 'roku' && parsed.port ? Number(parsed.port) : null;
  return { kind, host, port, headers };
}

export function mergeFoundTVs(found) {
  const out = [];
  for (const tv of found || []) {
    const existing = out.find((x) => x.host === tv.host && x.kind === tv.kind);
    if (existing) {
      existing.port = existing.port ?? tv.port ?? null;
      existing.model = existing.model ?? tv.model ?? null;
      existing.maker = existing.maker ?? tv.maker ?? null;
      existing.companionPort = existing.companionPort ?? tv.companionPort ?? null;
      if (existing.name === kindTitle(tv.kind) || (existing.name.endsWith(' TV') && !tv.name.endsWith(' TV'))) {
        existing.name = tv.name;
      }
    } else {
      out.push({
        kind: tv.kind,
        name: tv.name,
        host: tv.host,
        port: tv.port ?? null,
        model: tv.model ?? null,
        maker: tv.maker ?? null,
        castHost: tv.castHost ?? null,
        companionPort: tv.companionPort ?? null,
      });
    }
  }

  const remaining = [];
  const casts = [];
  for (const tv of out) {
    if (tv.kind === 'cast') casts.push(tv);
    else remaining.push(tv);
  }
  const leftoverCasts = [];
  for (const cast of casts) {
    const sameName = cast.name.toLowerCase();
    const twin = remaining.find((x) => x.host === cast.host)
      || remaining.find((x) => x.kind === 'androidtv' && x.name.toLowerCase() === sameName);
    if (twin) {
      twin.castHost = cast.host;
      twin.model = twin.model ?? cast.model;
      // A fallback Android TV has only the generic name; keep the Cast name.
      if (twin.name === kindTitle(twin.kind) && cast.name !== kindTitle('cast')) twin.name = cast.name;
    } else {
      leftoverCasts.push(cast);
    }
  }

  const all = [...remaining, ...leftoverCasts];
  all.sort((a, b) => {
    const na = a.name.toLowerCase();
    const nb = b.name.toLowerCase();
    if (na !== nb) return na < nb ? -1 : 1;
    return a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0;
  });
  return all;
}

// Read per scan so lease acquisition, release and change do not restart the web app.
// An explicitly configured device NIC without a lease never falls back to the proxy NIC.
export function discoveryAddress(name = process.env.TV_DISCOVERY_INTERFACE, interfaces = networkInterfaces()) {
  if (!name) return undefined;
  return interfaces[name]?.find((entry) => entry.family === 'IPv4' && !entry.internal)?.address || null;
}

// MARK: - SSDP search

export function ssdpSearch(seconds = 2) {
  const address = discoveryAddress();
  if (address === null) return Promise.resolve([]);
  return new Promise((resolve) => {
    let socket;
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      resolve([]);
      return;
    }
    const answers = [];
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      resolve(answers);
    };
    const timer = setTimeout(finish, Math.max(100, seconds * 1000));
    timer.unref?.();

    socket.on('error', finish);
    socket.on('message', (msg) => {
      const parsed = parseSSDP(msg.toString('utf8'));
      if (parsed && !answers.some((a) => a.host === parsed.host && a.kind === parsed.kind)) {
        answers.push(parsed);
      }
    });
    socket.bind(0, address || '0.0.0.0', () => {
      try {
        if (address) socket.setMulticastInterface(address);
        socket.setMulticastTTL(2);
      } catch { if (address) return finish(); }
      for (let i = 0; i < 2; i++) {
        for (const [st] of SSDP_TARGETS) {
          const buf = Buffer.from(ssdpRequest(st), 'utf8');
          try { socket.send(buf, 1900, '239.255.255.250'); } catch { /* ignore */ }
        }
      }
    });
  });
}

// MARK: - Minimal mDNS PTR/SRV/TXT/A browser

function encodeDnsName(name) {
  const parts = String(name).replace(/\.$/, '').split('.');
  const chunks = [];
  for (const p of parts) {
    const b = Buffer.from(p, 'utf8');
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function readDnsName(buf, startOffset) {
  const labels = [];
  let offset = startOffset;
  let jumped = false;
  let endOffset = offset;
  const seen = new Set();

  while (offset < buf.length) {
    if (seen.has(offset)) return null;
    seen.add(offset);
    const len = buf[offset];
    if (len === 0) {
      if (!jumped) endOffset = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (!jumped) endOffset = offset + 2;
      jumped = true;
      offset = ptr;
      continue;
    }
    offset += 1;
    if (offset + len > buf.length) return null;
    labels.push(buf.subarray(offset, offset + len).toString('utf8'));
    offset += len;
    if (!jumped) endOffset = offset;
  }
  return { name: labels.join('.'), nextOffset: endOffset };
}

function parseDnsPacket(buf) {
  if (buf.length < 12) return [];
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);
  let offset = 12;

  for (let i = 0; i < qdCount; i++) {
    const name = readDnsName(buf, offset);
    if (!name) return [];
    offset = name.nextOffset + 4;
    if (offset > buf.length) return [];
  }

  const total = anCount + nsCount + arCount;
  const records = [];
  for (let i = 0; i < total; i++) {
    const nameRes = readDnsName(buf, offset);
    if (!nameRes) break;
    offset = nameRes.nextOffset;
    if (offset + 10 > buf.length) break;
    const type = buf.readUInt16BE(offset);
    const rdLength = buf.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdLength > buf.length) break;
    const rdataStart = offset;
    const rdata = buf.subarray(offset, offset + rdLength);
    offset += rdLength;

    if (type === 12) { // PTR
      const target = readDnsName(buf, rdataStart);
      if (target) records.push({ type: 'PTR', name: nameRes.name.toLowerCase(), target: target.name });
    } else if (type === 33 && rdLength >= 6) { // SRV
      const port = rdata.readUInt16BE(4);
      const target = readDnsName(buf, rdataStart + 6);
      if (target) records.push({ type: 'SRV', name: nameRes.name.toLowerCase(), port, host: target.name.toLowerCase() });
    } else if (type === 16) { // TXT
      const txt = {};
      let p = 0;
      while (p < rdata.length) {
        const l = rdata[p++];
        if (p + l > rdata.length) break;
        const entry = rdata.subarray(p, p + l).toString('utf8');
        p += l;
        const eq = entry.indexOf('=');
        if (eq > 0) txt[entry.slice(0, eq).toLowerCase()] = entry.slice(eq + 1);
      }
      records.push({ type: 'TXT', name: nameRes.name.toLowerCase(), txt });
    } else if (type === 1 && rdLength === 4) { // A
      const ip = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
      records.push({ type: 'A', name: nameRes.name.toLowerCase(), ip });
    }
  }
  return records;
}

function buildPtrQuery(serviceType) {
  const full = serviceType.endsWith('.local') ? serviceType : `${serviceType}.local`;
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  const qname = encodeDnsName(full);
  const tail = Buffer.from([0x00, 0x0c, 0x00, 0x01]); // QTYPE=PTR, QCLASS=IN
  return Buffer.concat([header, qname, tail]);
}

export function mdnsBrowse(serviceType, seconds = 2, keep = () => true) {
  const address = discoveryAddress();
  if (address === null) return Promise.resolve([]);
  const target = (serviceType.endsWith('.local') ? serviceType : `${serviceType}.local`).toLowerCase();
  const suffix = `.${target}`;

  return new Promise((resolve) => {
    let socket;
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      resolve([]);
      return;
    }

    const instances = new Set();
    const srvs = new Map(); // instanceNameLower -> { port, host }
    const txts = new Map(); // instanceNameLower -> txtObj
    const addrs = new Map(); // hostLower -> ip

    let closed = false;
    let repeatTimer = null;
    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (repeatTimer) clearInterval(repeatTimer);
      try { socket.close(); } catch { /* ignore */ }
      const out = [];
      for (const inst of instances) {
        const lower = inst.toLowerCase();
        const srv = srvs.get(lower);
        const ip = srv ? addrs.get(srv.host) : null;
        if (!srv || !ip) continue;
        const txt = txts.get(lower) || {};
        if (!keep(txt)) continue;
        const name = inst.toLowerCase().endsWith(suffix) ? inst.slice(0, -suffix.length) : inst.split('.')[0];
        out.push({ name, host: ip, port: srv.port, txt });
      }
      out.sort((a, b) => a.name.localeCompare(b.name));
      resolve(out);
    };

    const timer = setTimeout(finish, Math.max(100, seconds * 1000));
    timer.unref?.();

    socket.on('error', finish);
    socket.on('message', (msg) => {
      for (const rec of parseDnsPacket(msg)) {
        if (rec.type === 'PTR' && rec.name === target) instances.add(rec.target);
        else if (rec.type === 'SRV') srvs.set(rec.name, { port: rec.port, host: rec.host });
        else if (rec.type === 'TXT') txts.set(rec.name, { ...(txts.get(rec.name) || {}), ...rec.txt });
        else if (rec.type === 'A') addrs.set(rec.name, rec.ip);
      }
    });

    socket.bind(0, address || '0.0.0.0', () => {
      try {
        if (address) {
          socket.setMulticastInterface(address);
          socket.setMulticastTTL(255);
        }
        socket.addMembership('224.0.0.251', address || undefined);
      } catch { if (address) return finish(); }
      const query = buildPtrQuery(serviceType);
      const sendQuery = () => {
        if (closed) return;
        try { socket.send(query, 5353, '224.0.0.251'); } catch { /* ignore */ }
      };
      sendQuery();
      // Sleeping devices miss a single multicast query; repeat while listening.
      repeatTimer = setInterval(sendQuery, 700);
      repeatTimer.unref?.();
    });
  });
}

// MARK: - High-level discovery & probing

async function describeSSDP(answer) {
  if (answer.kind === 'samsung') {
    const tv = { kind: 'samsung', name: 'Samsung TV', host: answer.host, maker: 'Samsung' };
    try {
      const info = await fetchSamsungInfo(answer.host, 1200);
      if (info.name) tv.name = info.name;
      if (info.model) tv.model = info.model;
    } catch { /* ignore */ }
    return tv;
  }
  if (answer.kind === 'roku') {
    const port = answer.port || 8060;
    const tv = { kind: 'roku', name: 'Roku', host: answer.host, port, maker: 'Roku' };
    try {
      const info = await fetchRokuDeviceInfo(answer.host, port, 1200);
      tv.name = rokuName(info) || tv.name;
      tv.model = info['model-name'] || null;
      tv.maker = info['vendor-name'] || tv.maker;
    } catch { /* ignore */ }
    return tv;
  }
  let name = 'LG TV';
  const rawName = answer.headers['dlnadevicename.lge.com'];
  if (rawName) {
    try { name = decodeURIComponent(rawName); } catch { name = rawName; }
  }
  return { kind: 'lg', name, host: answer.host, maker: 'LG' };
}

// A Chromecast with Google TV in standby stops answering mDNS (and its Cast
// receiver is off), yet Android TV Remote still accepts TCP on 6466. When the
// deployment declares its household /24 (TV_LAN_PREFIX, the same prefix the
// managed TV NIC is checked against) and mDNS found no Android TV, probe that
// one port across the /24 with bounded concurrency instead of giving up.
export function validLanPrefix(prefix) {
  const octets = String(prefix || '').trim().split('.');
  return octets.length === 3
    && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

export async function probeAndroidTVLan({
  prefix = process.env.TV_LAN_PREFIX,
  excludeHosts = [],
  portOpenFn = portOpen,
  concurrency = 64,
  timeoutMs = 500,
} = {}) {
  if (!validLanPrefix(prefix)) return [];
  const clean = String(prefix).trim();
  const excluded = new Set(excludeHosts.filter(Boolean));
  const hosts = [];
  for (let last = 1; last <= 254; last++) {
    const host = `${clean}.${last}`;
    if (!excluded.has(host)) hosts.push(host);
  }
  const found = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), hosts.length) }, async () => {
    while (next < hosts.length) {
      const host = hosts[next++];
      if (await portOpenFn(host, 6466, timeoutMs)) {
        found.push({ kind: 'androidtv', name: kindTitle('androidtv'), host, port: 6466 });
      }
    }
  });
  await Promise.all(workers);
  found.sort((a, b) => a.host.localeCompare(b.host, undefined, { numeric: true }));
  return found;
}

export async function scanTVs(listenSeconds = 3, {
  browseFn = mdnsBrowse,
  ssdpFn = ssdpSearch,
  prefix = process.env.TV_LAN_PREFIX,
  probeLanFn = probeAndroidTVLan,
} = {}) {
  const [androidTVs, casts, airplays, companions, ssdp] = await Promise.all([
    browseFn('_androidtvremote2._tcp', listenSeconds),
    browseFn('_googlecast._tcp', listenSeconds),
    browseFn('_airplay._tcp', listenSeconds, (txt) => airPlayKind(txt) != null),
    browseFn('_companion-link._tcp', listenSeconds, (txt) => isAppleTVModel(txt.rpmd)),
    ssdpFn(listenSeconds),
  ]);

  const found = [];
  for (const tv of androidTVs) {
    found.push({ kind: 'androidtv', name: tv.name, host: tv.host, port: tv.port });
  }
  if (!androidTVs.length && validLanPrefix(prefix)) {
    const own = discoveryAddress();
    // null: a managed TV NIC is configured but has no lease; never probe via another NIC.
    if (own !== null) {
      found.push(...await probeLanFn({ prefix, excludeHosts: own ? [own] : [] }));
    }
  }
  for (const cast of casts) {
    const name = cast.txt.fn || cast.name;
    found.push({ kind: 'cast', name, host: cast.host, port: cast.port, model: cast.txt.md || null });
  }
  for (const tv of airplays) {
    const kind = airPlayKind(tv.txt);
    if (!kind) continue;
    if (kind === 'appletv') {
      found.push({
        kind: 'appletv',
        name: tv.name,
        host: tv.host,
        port: tv.port,
        model: tv.txt.model ? appleTVModelName(tv.txt.model) : null,
        maker: 'Apple',
      });
    } else {
      found.push({
        kind,
        name: tv.name,
        host: tv.host,
        model: tv.txt.model || null,
        maker: tv.txt.manufacturer || null,
      });
    }
  }
  for (const tv of companions) {
    found.push({
      kind: 'appletv',
      name: tv.name,
      host: tv.host,
      model: tv.txt.rpmd ? appleTVModelName(tv.txt.rpmd) : null,
      maker: 'Apple',
      companionPort: tv.port,
    });
  }

  const described = await Promise.all(ssdp.map((a) => describeSSDP(a)));
  found.push(...described);
  return mergeFoundTVs(found);
}

export async function probeTV(host) {
  const ports = [6466, 7000, 8060, 8002, 8001, 3001, 3000, 8009];
  const open = new Set();
  await Promise.all(ports.map(async (p) => {
    if (await portOpen(host, p, 1500)) open.add(p);
  }));
  if (open.has(6466)) return 'androidtv';
  if (open.has(7000)) {
    const info = await fetchAppleTVInfo(host, 7000, 2000);
    if (info) return 'appletv';
  }
  if (open.has(8060)) {
    try {
      await fetchRokuDeviceInfo(host, 8060, 2000);
      return 'roku';
    } catch { /* continue */ }
  }
  if (open.has(8001) || open.has(8002)) {
    try {
      await fetchSamsungInfo(host, 2000);
      return 'samsung';
    } catch { /* continue */ }
  }
  if (open.has(3000) || open.has(3001)) return 'lg';
  if (open.has(8009)) return 'cast';
  throw new Error(`No TV answered at ${host}`);
}

export async function castHostNear(host) {
  return (await portOpen(host, 8009, 1500)) ? host : null;
}

export async function companionPortNear(host, seconds = 1.5) {
  const found = await mdnsBrowse('_companion-link._tcp', seconds, (txt) => isAppleTVModel(txt.rpmd));
  return found.find((f) => f.host === host)?.port ?? null;
}
