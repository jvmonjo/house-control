import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createAuth } from './auth.js';
import { createStorage } from './storage.js';
import { createHub } from './hub.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function escapeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function proxyHttpStream(targetUrl, headers, clientRes, { rewriteM3u8 = false, appId = '' } = {}) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      sendJson(clientRes, 400, { error: 'Invalid camera URL' });
      resolve();
      return;
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    const upstreamReq = mod.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers,
        timeout: 15_000,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 502;
        const contentType = String(upstreamRes.headers['content-type'] || 'application/octet-stream');
        if (rewriteM3u8 && status >= 200 && status < 300 && (contentType.includes('mpegurl') || parsed.pathname.endsWith('.m3u8'))) {
          const chunks = [];
          upstreamRes.on('data', (c) => chunks.push(c));
          upstreamRes.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const rewritten = text
              .split('\n')
              .map((line) => {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith('#')) return line;
                try {
                  const abs = new URL(trimmed, targetUrl).toString();
                  return `/api/camera/hls/${encodeURIComponent(appId)}?url=${encodeURIComponent(abs)}`;
                } catch {
                  return line;
                }
              })
              .join('\n');
            clientRes.writeHead(200, {
              'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            clientRes.end(rewritten);
            resolve();
          });
          upstreamRes.on('error', () => {
            if (!clientRes.headersSent) sendJson(clientRes, 502, { error: 'Upstream stream error' });
            resolve();
          });
          return;
        }

        const outHeaders = {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
        };
        if (upstreamRes.headers['content-length']) {
          outHeaders['Content-Length'] = upstreamRes.headers['content-length'];
        }
        clientRes.writeHead(status, outHeaders);
        upstreamRes.pipe(clientRes);
        upstreamRes.on('end', resolve);
        upstreamRes.on('error', () => {
          try { clientRes.end(); } catch { /* ignore */ }
          resolve();
        });
      },
    );
    upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Camera request timed out')));
    upstreamReq.on('error', (err) => {
      if (!clientRes.headersSent) sendJson(clientRes, 502, { error: `Camera unreachable: ${err.message}` });
      resolve();
    });
    clientRes.on('close', () => upstreamReq.destroy());
    upstreamReq.end();
  });
}

export async function createServer({
  port = Number(process.env.PORT) || 8099,
  host = process.env.HOST || '0.0.0.0',
  dataDir,
  staticDir,
  password,
  token,
  pollIntervalMs = 30_000,
  services,
} = {}) {
  const startedAt = Date.now();
  const auth = createAuth({ password, token });
  const storage = createStorage({ dataDir, staticDir });
  await storage.ensureDirs();

  const clients = new Set();
  // Allowed origins for HLS proxy per camera id (prevents SSRF).
  const cameraOrigins = new Map();
  let lastRemoteUpdate = null;

  function broadcast(payload, exclude = null) {
    const text = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws === exclude || ws.readyState !== 1) continue;
      try { ws.send(text); } catch { /* ignore */ }
    }
  }

  const hub = createHub({
    storage,
    services,
    pollIntervalMs,
    hasClients: () => clients.size > 0,
    onRemoteUpdate(update) {
      lastRemoteUpdate = update;
      broadcast({ event: 'applyRemote', data: update });
    },
    onServicesChanged(info) {
      broadcast({ event: 'servicesChanged', data: info });
    },
  });

  await hub.init();

  async function syncPlanLinks(planId) {
    const loaded = await storage.loadPlan(planId);
    hub.setLinks(loaded.config);
    cameraOrigins.clear();
    for (const cam of loaded.config?.cameras || []) {
      if (cam?.id && typeof cam.stream?.url === 'string') {
        try { cameraOrigins.set(cam.id, new URL(cam.stream.url.trim()).origin); } catch { /* ignore */ }
      }
    }
    return loaded;
  }

  await syncPlanLinks();

  async function handleRpcCall(ws, id, type, payload = {}) {
    switch (type) {
      case 'command':
        return hub.command({ id: payload.id, kind: payload.kind, patch: payload.patch, state: payload.state });
      case 'services.info':
        return hub.servicesInfo();
      case 'devices.all':
        return hub.allDevices();
      case 'services.discover':
        return { found: await hub.discover(payload.service) };
      case 'homeassistant.connect':
        return hub.connectHomeAssistant({ url: payload.url, token: payload.token });
      case 'hue.pair':
        return hub.pairHue({ host: payload.host, bridgeId: payload.bridgeId, name: payload.name });
      case 'homebridge.connect':
        return hub.connectHomebridge({
          url: payload.url,
          username: payload.username,
          password: payload.password,
          code: payload.code,
        });
      case 'service.disconnect':
        return hub.disconnect(payload.service);
      case 'savePlan': {
        const res = await storage.saveCustomPlan(payload.config);
        await syncPlanLinks('custom');
        lastRemoteUpdate = null;
        broadcast({ event: 'planChanged', data: { plan: 'custom', hasCustomPlan: true } }, ws);
        hub.scheduleRefresh();
        return res;
      }
      case 'camera.snapshot': {
        const jpeg = await hub.cameraSnapshot(payload.id);
        return { image: `data:image/jpeg;base64,${jpeg.toString('base64')}` };
      }
      case 'camera.stream': {
        const stream = await hub.cameraStream(payload.id);
        if (!stream) return {};
        if (stream.rawUrl) {
          try { cameraOrigins.set(payload.id, new URL(stream.rawUrl).origin); } catch { /* ignore */ }
        }
        return { kind: stream.kind, url: stream.url };
      }
      default:
        throw new Error(`Unsupported bridge call: ${type}`);
    }
  }

  async function handlePost(ws, type, payload = {}) {
    switch (type) {
      case 'ready': {
        const update = lastRemoteUpdate || (await hub.poll());
        if (update && ws.readyState === 1) {
          lastRemoteUpdate = update;
          ws.send(JSON.stringify({ event: 'applyRemote', data: update }));
        }
        break;
      }
      case 'state': {
        const copy = { ...payload };
        delete copy.type;
        broadcast({ event: 'adopt', data: copy }, ws);
        break;
      }
      case 'selectPlan': {
        if (payload.plan) {
          await storage.setActivePlanId(payload.plan);
          await syncPlanLinks(payload.plan);
          lastRemoteUpdate = null;
          broadcast({ event: 'planChanged', data: { plan: payload.plan, hasCustomPlan: await storage.hasCustomPlan() } }, ws);
          hub.scheduleRefresh();
        }
        break;
      }
      case 'summary':
      case 'timers':
      case 'close':
        break;
      default:
        break;
    }
  }

  async function handleHttpRequest(req, res) {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(reqUrl.pathname);

    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        uptime: Math.floor((Date.now() - startedAt) / 1000),
        services: hub.servicesInfo(),
      });
      return;
    }

    if (pathname === '/api/auth/status' && req.method === 'GET') {
      sendJson(res, 200, {
        enabled: auth.isEnabled(),
        authenticated: auth.isAuthenticated(req),
      });
      return;
    }

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      if (!auth.isEnabled()) {
        sendJson(res, 200, { ok: true, authenticated: true });
        return;
      }
      try {
        const body = await readJsonBody(req, 8192);
        const secret = body.password ?? body.token ?? '';
        if (!auth.verifyCredential(secret)) {
          sendJson(res, 401, { error: 'Wrong password or token' });
          return;
        }
        sendJson(res, 200, { ok: true, authenticated: true }, { 'Set-Cookie': auth.createSessionCookie(req) });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.clearSessionCookie() });
      return;
    }

    if (pathname.startsWith('/api/camera/proxy/') && req.method === 'GET') {
      if (!auth.isAuthenticated(req)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      const appId = pathname.slice('/api/camera/proxy/'.length);
      const directUrl = hub.directCameraUrl(appId);
      if (directUrl) {
        await proxyHttpStream(directUrl, {}, res);
        return;
      }
      const link = hub.cameraLink(appId);
      if (link && link.service === 'homeassistant') {
        const ha = hub.getService('homeassistant');
        if (!ha?.isConnected()) {
          sendJson(res, 503, { error: 'Home Assistant not connected' });
          return;
        }
        try {
          const stream = await ha.cameraStream(link.id);
          if (stream?.url && stream.kind === 'mjpeg') {
            await proxyHttpStream(stream.url, ha.authHeaders(), res);
            return;
          }
          const jpeg = await ha.cameraSnapshot(link.id);
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': jpeg.length });
          res.end(jpeg);
          return;
        } catch (err) {
          sendJson(res, 502, { error: err.message });
          return;
        }
      }
      sendJson(res, 404, { error: 'Camera not found' });
      return;
    }

    if (pathname.startsWith('/api/camera/hls/') && req.method === 'GET') {
      if (!auth.isAuthenticated(req)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      const appId = pathname.slice('/api/camera/hls/'.length);
      const targetUrl = reqUrl.searchParams.get('url') || '';
      if (!targetUrl) {
        sendJson(res, 400, { error: 'Missing url parameter' });
        return;
      }
      let targetOrigin;
      try {
        const u = new URL(targetUrl);
        if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Bad protocol');
        targetOrigin = u.origin;
      } catch {
        sendJson(res, 400, { error: 'Invalid camera stream URL' });
        return;
      }
      let allowedOrigin = cameraOrigins.get(appId);
      let headers = {};
      const link = hub.cameraLink(appId);
      if (link && link.service === 'homeassistant') {
        const ha = hub.getService('homeassistant');
        if (!ha?.isConnected()) {
          sendJson(res, 503, { error: 'Home Assistant not connected' });
          return;
        }
        headers = ha.authHeaders();
        if (!allowedOrigin) {
          const info = ha.info();
          try { allowedOrigin = new URL(info.url).origin; } catch { /* ignore */ }
        }
      }
      if (!allowedOrigin || targetOrigin !== allowedOrigin) {
        sendJson(res, 403, { error: 'Stream origin not allowed for this camera' });
        return;
      }
      await proxyHttpStream(targetUrl, headers, res, { rewriteM3u8: true, appId });
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      const indexFile = path.join(storage.staticDir, 'index.html');
      let html;
      try {
        html = await fs.readFile(indexFile, 'utf8');
      } catch {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('House Control web UI not built. Run "npm run build" in web/.');
        return;
      }
      const authEnabled = auth.isEnabled();
      const authenticated = auth.isAuthenticated(req);
      let boot;
      if (authEnabled && !authenticated) {
        boot = { bridge: true, authEnabled: true, authRequired: true };
      } else {
        const requestedPlan = reqUrl.searchParams.get('plan') || undefined;
        const loaded = await storage.loadPlan(requestedPlan);
        boot = {
          bridge: true,
          authEnabled,
          authRequired: false,
          plan: loaded.id,
          hasCustomPlan: loaded.hasCustomPlan,
          config: loaded.config,
          services: hub.servicesInfo(),
        };
      }
      const script = `<script>window.__HOUSE_BOOT__=${escapeJsonForScript(boot)};</script>`;
      const injected = html.includes('</head>') ? html.replace('</head>', `${script}</head>`) : `${script}${html}`;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(injected);
      return;
    }

    // Static assets
    const normalized = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
    const filePath = path.join(storage.staticDir, normalized);
    if (!filePath.startsWith(storage.staticDir + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) throw new Error('Not a file');
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const baseName = path.basename(filePath);
      const isImmutable = normalized.startsWith(`${path.sep}assets${path.sep}`) || normalized.startsWith('assets/');
      const cacheControl = (baseName === 'sw.js' || baseName === 'manifest.webmanifest' || ext === '.html')
        ? 'no-cache'
        : isImmutable
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=3600';
      const data = await fs.readFile(filePath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        'Content-Length': data.length,
      });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    }
  }

  const server = http.createServer((req, res) => {
    handleHttpRequest(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
    });
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url || '/', 'http://localhost').pathname; } catch { /* ignore */ }
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    if (!auth.isAuthenticated(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.callId != null) {
        try {
          const result = await handleRpcCall(ws, msg.callId, msg.type, msg);
          if (ws.readyState === 1) ws.send(JSON.stringify({ reply: msg.callId, result }));
        } catch (err) {
          if (ws.readyState === 1) ws.send(JSON.stringify({ reply: msg.callId, result: { error: err.message } }));
        }
      } else if (msg.type) {
        handlePost(ws, msg.type, msg).catch(() => {});
      }
    });
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => clients.delete(ws));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  async function close() {
    hub.dispose();
    for (const ws of clients) {
      try { ws.close(); } catch { /* ignore */ }
    }
    clients.clear();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, wss, hub, storage, auth, port: actualPort, close };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  createServer()
    .then(({ port, close }) => {
      console.log(`House Control bridge listening on http://0.0.0.0:${port}`);
      const shutdown = async () => {
        await close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start House Control bridge:', err);
      process.exit(1);
    });
}
