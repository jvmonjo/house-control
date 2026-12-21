import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';

const UP = 0x1;
const REJECT = 0x200;
const ZERO_V6 = '0'.repeat(32);

// The NUC profile provides exactly one on-link DHCP /24 and no default route.
// Other deployments have no managed NIC and retain their normal TV behavior.
export function createTvLanCheck({
  name = process.env.TV_DISCOVERY_INTERFACE,
  prefix = process.env.TV_LAN_PREFIX,
  interfaces = networkInterfaces,
  readText = (path) => readFileSync(path, 'utf8'),
} = {}) {
  if (!name) return null;
  return () => {
    try {
      const octets = String(prefix || '').split('.');
      if (octets.length !== 3 || octets.some((octet) => !/^\d{1,3}$/.test(octet) || Number(octet) > 255)) {
        return 'invalid-configuration';
      }
      const v4 = readText('/proc/net/route').trim().split('\n').slice(1).map((line) => line.trim().split(/\s+/));
      const v6 = readText('/proc/net/ipv6_route').trim().split('\n').filter(Boolean).map((line) => line.trim().split(/\s+/));
      if (v4.some((r) => r.length < 11) || v6.some((r) => r.length < 10)) return 'route-state-unavailable';
      if (v4.some((r) => r[1] === '00000000' && r[7] === '00000000' && (parseInt(r[3], 16) & UP)) ||
          v6.some((r) => r[0] === ZERO_V6 && r[1] === '00' && (parseInt(r[8], 16) & UP) && !(parseInt(r[8], 16) & REJECT))) {
        return 'unexpected-default-route';
      }
      const addresses = (interfaces()[name] || []).filter((entry) => entry.family === 'IPv4' && !entry.internal);
      if (addresses.length !== 1 || addresses[0].netmask !== '255.255.255.0' ||
          !addresses[0].address.startsWith(`${prefix}.`)) return 'waiting-for-lan-lease';
      const dest = Buffer.from([...octets.map(Number), 0]).reverse().toString('hex').toUpperCase();
      const onLink = v4.some((r) => r[0] === name && r[1].toUpperCase() === dest && r[2] === '00000000' &&
        r[7].toUpperCase() === '00FFFFFF' && (parseInt(r[3], 16) & UP) && !(parseInt(r[3], 16) & REJECT));
      return onLink ? null : 'missing-lan-route';
    } catch {
      return 'route-state-unavailable';
    }
  };
}
