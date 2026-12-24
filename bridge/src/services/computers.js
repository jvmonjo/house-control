// Computers on the local network, by presence only. Macs announce
// themselves over mDNS (SMB, SSH, workstation, companion-link); Windows
// PCs usually do not, so the /24 is also probed for SMB/RDP and named
// by NetBIOS. A computer is identified by NAME, not address: the link
// survives DHCP changes because every read resolves the name to the
// address discovery last saw. Presence only: a sleeping Mac may still
// answer, so this is "reachable", not "in use".
import net from 'node:net';
import dgram from 'node:dgram';
import { mdnsBrowse, validLanPrefix } from './tv/discovery.js';

const BROWSE = ['_smb._tcp', '_ssh._tcp', '_workstation._tcp', '_companion-link._tcp', '_rdp._tcp'];
const PROBE_PORTS = [445, 22, 3389, 5900, 7000];

function probe(host, port, ms = 900) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => { try { sock.destroy(); } catch { /* ignore */ } resolve(ok); };
    sock.setTimeout(ms, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

export async function computerAwake(host, probeFn = probe) {
  for (const port of PROBE_PORTS) {
    if (await probeFn(host, port)) return true;
  }
  return false;
}

// NetBIOS node status: asks a Windows PC its name over UDP 137.
export function netbiosName(host, ms = 700) {
  return new Promise((resolve) => {
    const query = Buffer.alloc(50);
    query.writeUInt16BE(0x1234, 0); query.writeUInt16BE(0x0000, 2);
    query.writeUInt16BE(1, 4); // one question
    let off = 12;
    query[off++] = 32;
    for (const ch of 'CKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA') query[off++] = ch.charCodeAt(0);
    query[off++] = 0;
    query.writeUInt16BE(0x0021, off); query.writeUInt16BE(0x0001, off + 2);
    const sock = dgram.createSocket('udp4');
    const done = (name) => { try { sock.close(); } catch { /* ignore */ } resolve(name); };
    const timer = setTimeout(() => done(null), ms);
    sock.once('error', () => { clearTimeout(timer); done(null); });
    sock.once('message', (msg) => {
      clearTimeout(timer);
      try {
        // Answer RR after the echoed question: name(34) type class ttl rdlen, then count + 18-byte names.
        let p = 12 + 34 + 10;
        const count = msg[p++];
        for (let i = 0; i < count; i++) {
          const name = msg.subarray(p, p + 15).toString('latin1').trim();
          const suffix = msg[p + 15]; const flags = msg.readUInt16BE(p + 16);
          p += 18;
          if (suffix === 0x00 && !(flags & 0x8000) && name) return done(name);
        }
      } catch { /* fall through */ }
      done(null);
    });
    sock.send(query, 137, host, (err) => { if (err) { clearTimeout(timer); done(null); } });
  });
}

async function scanPcs(prefix, knownHosts) {
  if (!validLanPrefix(prefix)) return [];
  const hosts = [];
  for (let last = 1; last <= 254; last++) {
    const host = `${prefix}.${last}`;
    if (!knownHosts.has(host)) hosts.push(host);
  }
  const found = [];
  let next = 0;
  await Promise.all(Array.from({ length: 64 }, async () => {
    while (next < hosts.length) {
      const host = hosts[next++];
      const name = await netbiosName(host, 500);
      if (name || await probe(host, 445, 600) || await probe(host, 3389, 600)
        || await probe(host, 135, 600) || await probe(host, 139, 600)) {
        found.push({ host, name: name || host });
      }
    }
  }));
  return found;
}

export function createComputersService({ browse = mdnsBrowse, prefix = process.env.TV_LAN_PREFIX } = {}) {
  let cache = { at: 0, list: [] };
  const hostById = new Map(); // name -> last address seen

  async function discover() {
    const byHost = new Map();
    await Promise.all(BROWSE.map(async (type) => {
      const results = await browse(type, 4, (txt) => {
        // companion-link also answers for Apple TV, HomePod and phones;
        // exclude those models, keep everything else (a Mac may not
        // advertise rpmd at all).
        if (type !== '_companion-link._tcp') return true;
        return !/^(AppleTV|AudioAccessory|iPhone|iPad|Watch)/.test(txt?.rpmd || '');
      });
      console.log(`[computers] ${type}: ${results.map((f) => `${f.name}@${f.host}`).join(', ') || 'none'}`);
      for (const found of results) {
        if (!found.host) continue;
        const prev = byHost.get(found.host);
        const name = found.name.replace(/\\032/g, ' ').trim();
        if (!prev || name.length > prev.name.length) byHost.set(found.host, { name: name || found.host, host: found.host });
      }
    }));
    const lanPrefix = validLanPrefix(prefix) ? prefix.trim()
      : [...byHost.keys()][0]?.split('.').slice(0, 3).join('.');
    for (const pc of await scanPcs(lanPrefix, new Set(byHost.keys()))) {
      if (!byHost.has(pc.host)) byHost.set(pc.host, pc);
    }
    cache = {
      at: Date.now(),
      list: [...byHost.values()]
        .map(({ name, host }) => ({ id: name, name, kind: 'computer', service: 'computers', detail: host, online: true }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
    for (const c of cache.list) hostById.set(c.id, c.detail);
    console.log(`[computers] found ${cache.list.map((c) => `${c.name}@${c.detail}`).join(', ') || 'none'} (prefix ${lanPrefix || '?'})`);
    return cache.list;
  }

  return {
    id: 'computers',
    title: 'Computers',
    async init() {},
    isConnected: () => true,
    info: () => ({ connected: true, devices: cache.list.length }),
    discover,
    async devices() {
      if (Date.now() - cache.at > 60_000) await discover();
      return cache.list;
    },
    async read(ids) {
      const out = {};
      await Promise.all([...ids].map(async (id) => {
        // Old links stored the address itself; new ones store the name.
        let host = /^\d+\.\d+\.\d+\.\d+$/.test(id) ? id : hostById.get(id);
        if (!host || !(await computerAwake(host))) {
          await discover().catch(() => {});
          host = hostById.get(id) || host;
        }
        // Announcing itself in discovery already means awake: a Mac with
        // no sharing ports open answers no probe, yet it is plainly on.
        const seen = cache.list.some((c) => c.id === id) && Date.now() - cache.at < 180_000;
        const on = seen || (host ? await computerAwake(host) : false);
        out[id] = { online: true, light: { on }, computer: { on } };
      }));
      return out;
    },
    async send() { return { ok: true }; }, // presence only, nothing to command
    watch() {},
  };
}
