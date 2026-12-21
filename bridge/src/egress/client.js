import { request } from 'node:http';
import { connect as tlsConnect } from 'node:tls';
import { Agent, fetch } from 'undici';
import { allowedDestination } from './policy.js';

async function tunnel(socketPath, service, hostname, port) {
  if (!allowedDestination(service, hostname, port)) throw new Error('Cloud destination is not allowed');
  return new Promise((resolve, reject) => {
    const authority = `${hostname}:${port}`;
    const req = request({ socketPath, method: 'CONNECT', path: authority, agent: false,
      headers: { Host: authority, 'X-House-Integration': service },
    });
    const timer = setTimeout(() => req.destroy(new Error('Cloud gateway timed out')), 6_000);
    timer.unref();
    req.once('error', (error) => { clearTimeout(timer); reject(error); });
    req.once('connect', (res, socket, head) => {
      clearTimeout(timer);
      if (res.statusCode !== 200 || head.length) {
        socket.destroy();
        reject(new Error('Cloud gateway could not open the approved destination'));
      } else resolve(socket);
    });
    req.end();
  });
}

export function createEgressClient(socketPath, service) {
  async function connectTls(hostname, port, alpn) {
    const underlying = await tunnel(socketPath, service, hostname, port);
    return new Promise((resolve, reject) => {
      const socket = tlsConnect({ socket: underlying, servername: hostname, rejectUnauthorized: true,
        ...(alpn ? { ALPNProtocols: alpn } : {}),
      });
      const timer = setTimeout(() => socket.destroy(new Error('Cloud TLS handshake timed out')), 4_000);
      timer.unref();
      socket.once('secureConnect', () => { clearTimeout(timer); resolve(socket); });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
      socket.once('close', () => { clearTimeout(timer); reject(new Error('Cloud TLS connection closed')); });
    });
  }

  const dispatcher = new Agent({ connect: (options, callback) => {
    connectTls(options.hostname, Number(options.port) || 443, ['http/1.1']).then(
      (socket) => callback(null, socket), (err) => callback(err),
    );
  } });
  return {
    fetch: async (raw, options) => {
      const url = new URL(raw);
      if (url.protocol !== 'https:' || url.username || url.password ||
          !allowedDestination(service, url.hostname, 443) || url.port) {
        throw new Error('Cloud HTTPS destination is not allowed');
      }
      return fetch(url, { ...options, redirect: 'error', dispatcher });
    },
    connectTls,
    close: () => dispatcher.destroy(),
  };
}
