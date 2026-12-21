import { promises as dns } from 'node:dns';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { pathToFileURL } from 'node:url';
import { allowedDestination, publicIPv4 } from './policy.js';

function closeHttp(socket, status) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

const resolver = new dns.Resolver({ timeout: 1500, tries: 2 });

export function createEgressServer({ resolve4 = resolver.resolve4.bind(resolver), dial = connect } = {}) {
  const server = createServer({ maxHeaderSize: 2048, headersTimeout: 5_000, requestTimeout: 5_000 },
    (_req, res) => res.writeHead(405, { Connection: 'close' }).end());
  server.maxConnections = 24;
  server.on('connection', (client) => {
    client.on('error', () => client.destroy());
    client.setTimeout(5_000, () => client.destroy());
  });
  server.on('connect', async (req, client, head) => {
    const match = /^([a-z0-9.-]+):(443|8883)$/.exec(req.url);
    const service = req.headers['x-house-integration'];
    if (!match || !allowedDestination(service, match[1], Number(match[2]))) {
      closeHttp(client, '403 Forbidden');
      return;
    }
    const [, hostname, rawPort] = match;
    client.pause();
    let remote;
    try {
      const addresses = [...new Set(await resolve4(hostname))];
      // No second hostname lookup by net.connect: the exact checked address is dialled.
      if (!addresses.length || !addresses.every(publicIPv4)) throw new Error('Not a public IPv4 destination');
      if (client.destroyed) return;
      remote = dial({ host: addresses[0], port: Number(rawPort), family: 4 });
      client.once('close', () => remote.destroy());
      let ready = false;
      remote.once('close', () => { if (ready) client.destroy(); });
      remote.on('error', () => {
        if (ready) client.destroy();
        else closeHttp(client, '502 Bad Gateway');
        remote.destroy();
      });
      remote.once('connect', () => {
        if (client.destroyed) { remote.destroy(); return; }
        ready = true;
        client.setTimeout(180_000);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) remote.write(head);
        remote.pipe(client);
        client.pipe(remote);
      });
    } catch {
      remote?.destroy();
      closeHttp(client, '502 Bad Gateway');
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const socketPath = process.env.CLOUD_EGRESS_SOCKET;
  if (!socketPath) throw new Error('CLOUD_EGRESS_SOCKET is required');
  try {
    if (!lstatSync(socketPath).isSocket()) throw new Error('Refusing to replace a non-socket');
    unlinkSync(socketPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  process.umask(0o077);
  const server = createEgressServer();
  server.listen(socketPath, () => {
    chmodSync(socketPath, 0o600);
    console.info('Cloud egress is listening on its private socket');
  });
}
