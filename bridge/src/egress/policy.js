import { BlockList, isIP } from 'node:net';

// A new cloud integration needs a named policy. User-configured LAN URLs never use this gateway.
const roborockHttps = /^(?:(?:us|eu|cn|ru)iot|api-(?:us|eu|cn|ru)(?:-[0-9]{1,3})?)\.roborock\.com$/;
const roborockMqtt = /^mqtt-(?:us|eu|cn|ru)(?:-[0-9]{1,3})?\.roborock\.com$/;
const aqaraHttps = /^open-(?:ger|usa|cn|sg|kr|ru)\.aqara\.com$/;

export function allowedDestination(service, hostname, port) {
  if (typeof hostname !== 'string' || /[^a-z0-9.-]/.test(hostname)) return false;
  if (service === 'roborock') {
    return (port === 443 && roborockHttps.test(hostname)) ||
      (port === 8883 && roborockMqtt.test(hostname));
  }
  if (service === 'aqara') {
    return port === 443 && aqaraHttps.test(hostname);
  }
  return false;
}

// This deployment uses IPv4. Fail closed for all special-use ranges, even those
// marked globally reachable by IANA. In particular, never dial a private DNS answer.
const nonPublic = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['192.175.48.0', 24], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) nonPublic.addSubnet(network, bits);

export function publicIPv4(address) {
  return isIP(address) === 4 && !nonPublic.check(address);
}
