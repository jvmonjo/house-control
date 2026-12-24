// Computers on the local network, by presence only: mDNS discovery
// (SMB, SSH, workstation, companion-link) finds Macs and PCs, and a
// TCP probe of their usual ports says whether one is awake. No pairing
// and no account: linking a MacBook/PC model to a found computer shows
// it on or off in the panel. A sleeping Mac may still answer, so this
// is "reachable", not "in use".
import net from 'node:net';
import { mdnsBrowse } from './tv/discovery.js';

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

export function createComputersService({ browse = mdnsBrowse } = {}) {
  let cache = { at: 0, list: [] };

  async function discover() {
    const byHost = new Map();
    await Promise.all(BROWSE.map(async (type) => {
      for (const found of await browse(type, 2.5, (txt) => {
        // companion-link also answers for Apple TV and HomePod; only a
        // Mac model (rpmd like MacBookPro18,3 / iMac21,1 / Macmini9,1) counts.
        if (type !== '_companion-link._tcp') return true;
        return /^(Mac|iMac)/.test(txt?.rpmd || '');
      }))) {
        if (!found.host) continue;
        const prev = byHost.get(found.host);
        const name = found.name.replace(/\\032/g, ' ').trim();
        if (!prev || name.length > prev.name.length) {
          byHost.set(found.host, { id: found.host, name: name || found.host, kind: 'computer', service: 'computers', detail: found.host, online: true });
        }
      }
    }));
    cache = { at: Date.now(), list: [...byHost.values()].sort((a, b) => a.name.localeCompare(b.name)) };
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
      await Promise.all([...ids].map(async (host) => {
        const on = await computerAwake(host);
        out[host] = { online: true, light: { on }, computer: { on } };
      }));
      return out;
    },
    async send() { return { ok: true }; }, // presence only, nothing to command
    watch() {},
  };
}
