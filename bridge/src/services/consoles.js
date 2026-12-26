// Game consoles on the local network, by presence and, where the console
// itself says so, by power state.
//
// PlayStation 4/5 answer the second-screen discovery protocol on UDP 987:
// a "SRCH" datagram gets an HTTP-like reply whose status line is
// "200 OK" when on and "620 Server Standby" in rest mode, with host-name
// and host-type headers. That distinguishes on from rest mode honestly.
//
// Nintendo Switch announces nothing and opens no useful port, so it is
// presence only, by manual address: a UDP datagram makes the kernel ARP
// for the host, and a resolved ARP entry means something answered on the
// LAN. A sleeping Switch usually drops Wi-Fi, so presence ≈ awake, but
// this is never claimed as more than presence.
import dgram from 'node:dgram';
import fs from 'node:fs';
import { validLanPrefix } from './tv/discovery.js';

export const PS_DISCOVERY_PORT = 987;
const SRCH = 'SRCH * HTTP/1.1\ndevice-discovery-protocol-version:00020020\n';

export function parsePlayStationReply(text, host) {
  const lines = String(text || '').split(/\r?\n/);
  const status = Number((lines[0] || '').match(/HTTP\/1\.1\s+(\d+)/)?.[1]);
  if (!status) return null;
  const headers = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  const name = headers['host-name'] || host;
  const type = /PS5/i.test(headers['host-type'] || '') ? 'ps5' : 'ps4';
  return {
    id: name, name, host, type,
    on: status === 200,
    standby: status === 620,
    status,
  };
}

function psProbe(host, ms = 1200) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const done = (v) => { try { sock.close(); } catch { /* ignore */ } resolve(v); };
    const timer = setTimeout(() => done(null), ms);
    sock.once('error', () => { clearTimeout(timer); done(null); });
    sock.once('message', (msg, rinfo) => {
      clearTimeout(timer);
      done(parsePlayStationReply(msg.toString('utf8'), rinfo.address));
    });
    sock.send(SRCH, PS_DISCOVERY_PORT, host, (err) => {
      if (err) { clearTimeout(timer); done(null); }
    });
  });
}

function psBroadcast(prefix, ms = 1800) {
  return new Promise((resolve) => {
    if (!validLanPrefix(prefix)) return resolve([]);
    const found = new Map();
    const sock = dgram.createSocket('udp4');
    const done = () => { try { sock.close(); } catch { /* ignore */ } resolve([...found.values()]); };
    const timer = setTimeout(done, ms);
    sock.once('error', () => { clearTimeout(timer); done(); });
    sock.on('message', (msg, rinfo) => {
      const parsed = parsePlayStationReply(msg.toString('utf8'), rinfo.address);
      if (parsed) found.set(parsed.host, parsed);
    });
    sock.bind(() => {
      try { sock.setBroadcast(true); } catch { /* ignore */ }
      sock.send(SRCH, PS_DISCOVERY_PORT, `${prefix.trim()}.255`, () => {});
    });
  });
}

// Presence by ARP: nudge the host with a UDP datagram, then see whether
// the kernel resolved its MAC. Only works on the same LAN segment, which
// is exactly where the bridge's macvlan interface sits.
export function arpPresent(host, { readArp = () => fs.readFileSync('/proc/net/arp', 'utf8'), ms = 900 } = {}) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const check = () => {
      try {
        for (const line of readArp().split('\n').slice(1)) {
          const [ip, , flags, mac] = line.trim().split(/\s+/);
          if (ip === host && flags === '0x2' && mac && mac !== '00:00:00:00:00:00') return true;
        }
      } catch { /* no arp table (not Linux): presence unknown */ }
      return false;
    };
    sock.send('house-control', 9, host, () => {});
    setTimeout(() => { try { sock.close(); } catch { /* ignore */ } resolve(check()); }, ms);
  });
}

export function createConsolesService({
  prefix = process.env.TV_LAN_PREFIX,
  broadcast = psBroadcast,
  probe = psProbe,
  presence = arpPresent,
} = {}) {
  let cache = { at: 0, list: [] };
  const hostById = new Map(); // name -> last address seen

  async function discover() {
    const found = await broadcast(prefix).catch(() => []);
    cache = {
      at: Date.now(),
      list: found.map((c) => ({
        id: c.name, name: c.name, kind: 'console', service: 'consoles',
        detail: `${c.type === 'ps5' ? 'PlayStation 5' : 'PlayStation 4'} · ${c.host}`,
        online: true, on: c.on, standby: c.standby, host: c.host, consoleType: c.type,
      })).sort((a, b) => a.name.localeCompare(b.name)),
    };
    for (const c of cache.list) hostById.set(c.id, c.host);
    return cache.list;
  }

  return {
    id: 'consoles',
    title: 'Game consoles',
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
        // A manual address link stores the IP itself (Switch, or a
        // PlayStation that broadcast discovery cannot reach); a
        // discovered link stores the console name and resolves by it.
        let host = /^\d+\.\d+\.\d+\.\d+$/.test(id) ? id : hostById.get(id);
        let ps = host ? await probe(host).catch(() => null) : null;
        if (!ps && !/^\d+\.\d+\.\d+\.\d+$/.test(id)) {
          await discover().catch(() => {});
          host = hostById.get(id) || host;
          if (host) ps = await probe(host).catch(() => null);
        }
        if (ps) {
          hostById.set(ps.name, ps.host);
          out[id] = {
            online: true,
            light: { on: ps.on },
            console: { on: ps.on, standby: ps.standby, presence: true },
          };
          return;
        }
        // No PlayStation answer: presence only (Switch, or a console
        // fully off / unreachable — ARP silence reads as off).
        const present = host ? await presence(host).catch(() => false) : false;
        out[id] = {
          online: true,
          light: { on: present },
          console: { on: present, standby: false, presence: present },
        };
      }));
      return out;
    },
    async send() { return { ok: true }; }, // presence only, nothing to command
    watch() {},
  };
}
