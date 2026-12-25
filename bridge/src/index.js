import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { networkInterfaces } from 'node:os';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createAuth, canAccessHome, filterHomes } from './auth.js';
import { decryptWithPassphrase, encryptWithPassphrase } from './crypto.js';
import { createStorage } from './storage.js';
import { createHub } from './hub.js';
import { isRtspUrl } from './services/rtsp.js';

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

function sendError(res, err) {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  sendJson(res, status, { error: err?.message || 'Internal error' });
}

function sanitizeServicesInfo(info) {
  const out = {};
  for (const [k, v] of Object.entries(info || {})) {
    out[k] = { connected: Boolean(v?.connected) };
  }
  return out;
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Request body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    const err = new Error('Invalid JSON body');
    err.status = 400;
    throw err;
  }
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

// Partial updates arrive per service; merge them into the cached snapshot so
// a fast service never wipes the last known state of a slower one.
function mergeRemoteUpdate(previous, update) {
  if (!previous) return update;
  const merged = { ...previous };
  for (const [category, entries] of Object.entries(update || {})) {
    merged[category] = { ...(previous[category] || {}) };
    for (const [id, patch] of Object.entries(entries || {})) {
      merged[category][id] = { ...(merged[category][id] || {}), ...patch };
    }
  }
  return merged;
}

export async function createServer({
  port = Number(process.env.PORT) || 8099,
  host = process.env.HOST || '0.0.0.0',
  dataDir,
  staticDir,
  masterKey,
  masterKeyFile,
  adminUser,
  adminPassword,
  password,
  token,
  pollIntervalMs = 30_000,
  services,
} = {}) {
  const deviceInterface = process.env.TV_DISCOVERY_INTERFACE;
  if (deviceInterface) {
    const webInterface = Object.entries(networkInterfaces()).find(([, addresses]) =>
      addresses.some((entry) => entry.family === 'IPv4' && !entry.internal && entry.address === host)
    )?.[0];
    if (!webInterface || webInterface === deviceInterface) {
      throw Error('LAN mode requires an explicit private web listener on a separate interface');
    }
  }
  const startedAt = Date.now();
  const storage = createStorage({ dataDir, staticDir, masterKey, masterKeyFile });
  await storage.ensureDirs();

  const clients = new Set();
  const wsAuth = new WeakMap();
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

  function broadcastServices(info) {
    const full = JSON.stringify({ event: 'servicesChanged', data: info });
    const sanitized = JSON.stringify({ event: 'servicesChanged', data: sanitizeServicesInfo(info) });
    for (const ws of clients) {
      if (ws.readyState !== 1) continue;
      const p = wsAuth.get(ws);
      try { ws.send(p?.permissions?.servicesManage ? full : sanitized); } catch { /* ignore */ }
    }
  }

  function revokeSockets({ userId, sessionId, tokenId, all = false }) {
    for (const ws of clients) {
      const p = wsAuth.get(ws);
      if (!p) continue;
      const match = all
        ? true
        : sessionId
          ? p.sessionId === sessionId
          : tokenId
            ? p.tokenId === tokenId
            : userId
              ? p.user.id === userId
              : false;
      if (match) {
        try { ws.close(4001, 'Session revoked'); } catch { /* ignore */ }
      }
    }
  }

  const auth = createAuth({
    storage,
    adminUser,
    adminPassword,
    legacyPassword: password,
    legacyToken: token,
    onRevoke: revokeSockets,
  });
  await auth.init();

  const hub = createHub({
    storage,
    services,
    pollIntervalMs,
    hasClients: () => clients.size > 0,
    onRemoteUpdate(update) {
      lastRemoteUpdate = mergeRemoteUpdate(lastRemoteUpdate, update);
      broadcast({ event: 'applyRemote', data: update });
    },
    onServicesChanged(info) {
      broadcastServices(info);
    },
  });

  await hub.init();

  function registerHttpOrigin(appId, rawUrl) {
    if (!appId || typeof rawUrl !== 'string') return;
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        cameraOrigins.set(appId, u.origin);
      }
    } catch { /* ignore */ }
  }

  async function syncPlanLinks(planId) {
    const loaded = await storage.loadPlan(planId);
    hub.setLinks(loaded.config);
    cameraOrigins.clear();
    for (const cam of loaded.config?.cameras || []) {
      if (cam?.id && typeof cam.stream?.url === 'string') {
        registerHttpOrigin(cam.id, cam.stream.url);
      }
    }
    return loaded;
  }

  await syncPlanLinks();

  // Per-user home access. NOTE: the active home is still global (one for
  // the whole bridge, shared by every client); these checks only gate who
  // may see, open, export or manage each home, they do not give each user
  // their own active home. Demo plans are open to everyone.
  const DEMO_PLANS = new Set(['home', 'studio', 'house']);
  function requireHomeAccess(principal, homeId) {
    if (DEMO_PLANS.has(homeId)) return;
    if (!canAccessHome(principal, homeId)) {
      const err = new Error('Forbidden: no access to this home');
      err.status = 403;
      throw err;
    }
  }

  function requirePerm(principal, perm, message = 'Forbidden') {
    if (!principal?.permissions?.[perm]) {
      const err = new Error(message);
      err.status = 403;
      throw err;
    }
  }

  async function handleRpcCall(ws, principal, id, type, payload = {}) {
    switch (type) {
      case 'command':
        requirePerm(principal, 'devicesControl', 'Forbidden: read-only role');
        return hub.command({ id: payload.id, kind: payload.kind, patch: payload.patch, state: payload.state });
      case 'services.info':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.servicesInfo();
      case 'devices.all':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.allDevices();
      case 'services.discover':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return { found: await hub.discover(payload.service) };
      case 'homeassistant.connect':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.connectHomeAssistant({ url: payload.url, token: payload.token });
      case 'hue.pair':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.pairHue({ host: payload.host, bridgeId: payload.bridgeId, name: payload.name });
      case 'ikea.pair':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.pairIkea({ host: payload.host, name: payload.name });
      case 'homebridge.connect':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.connectHomebridge({
          url: payload.url,
          username: payload.username,
          password: payload.password,
          code: payload.code,
        });
      case 'roborock.requestCode':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.requestRoborockCode({ email: payload.email });
      case 'roborock.connect':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.connectRoborock({ email: payload.email, code: payload.code });
      case 'aqara.requestCode':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.requestAqaraCode({
          region: payload.region,
          appId: payload.appId,
          keyId: payload.keyId,
          appKey: payload.appKey,
          account: payload.account,
        });
      case 'aqara.authorizeUrl':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return {
          url: hub.aqaraAuthorizeUrl({
            region: payload.region,
            appId: payload.appId,
            redirectUri: payload.redirectUri,
            state: payload.state,
          }),
        };
      case 'aqara.connect':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.connectAqara({
          region: payload.region,
          appId: payload.appId,
          keyId: payload.keyId,
          appKey: payload.appKey,
          account: payload.account,
          authCode: payload.authCode,
          mode: payload.mode,
          code: payload.code,
          redirectUri: payload.redirectUri,
          accessToken: payload.accessToken,
          refreshToken: payload.refreshToken,
        });
      case 'go2rtc.connect':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.connectGo2rtc({
          url: payload.url,
          username: payload.username,
          password: payload.password,
        });
      case 'go2rtc.addStream':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.addGo2rtcStream({
          name: payload.name,
          src: payload.src,
        });
      case 'go2rtc.homekitExports':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return { exports: await hub.go2rtcHomekitExports() };
      case 'go2rtc.setHomekitExport':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.setGo2rtcHomekitExport({
          stream: payload.stream,
          enabled: payload.enabled,
          pin: payload.pin,
          name: payload.name,
        });
      case 'tv.pair':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.pairTV({
          kind: payload.kind,
          host: payload.host,
          port: payload.port,
          name: payload.name,
          model: payload.model,
          maker: payload.maker,
          castHost: payload.castHost,
          companionPort: payload.companionPort,
        });
      case 'tv.code':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.tvCode({ code: payload.code });
      case 'tv.skip':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.tvSkip();
      case 'tv.cancel':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.tvCancel();
      case 'tv.remove':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.removeTV(payload.id);
      case 'music.info':
        requirePerm(principal, 'devicesControl', 'Forbidden: read-only role');
        return hub.musicInfo();
      case 'music.connect':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.connectMusic(payload.provider, payload.fields || {});
      case 'music.disconnect':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.disconnectMusic(payload.provider);
      case 'music.authorizeUrl':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.musicAuthorizeUrl(payload.clientId, payload.redirectUri);
      case 'music.search':
        requirePerm(principal, 'devicesControl', 'Forbidden: read-only role');
        return hub.musicSearch(payload.provider, payload.query);
      case 'music.play':
        requirePerm(principal, 'devicesControl', 'Forbidden: read-only role');
        return hub.musicPlay(payload.id, {
          provider: payload.provider, track: payload.track, speakerName: payload.speakerName,
        });
      case 'service.disconnect':
        requirePerm(principal, 'servicesManage', 'Forbidden: admin role required');
        return hub.disconnect(payload.service);
      case 'savePlan': {
        requirePerm(principal, 'planWrite', 'Forbidden: admin role required');
        // The editor edits the active home; a demo plan being viewed saves
        // as the first home, as before.
        const active = await storage.getActivePlanId();
        const homes = await storage.listHomes();
        const target = homes.some((h) => h.id === active) ? active : 'custom';
        requireHomeAccess(principal, target);
        const res = target === 'custom'
          ? await storage.saveCustomPlan(payload.config)
          : await storage.saveHomePlan(target, payload.config);
        if (payload.config?.name) await storage.renameHome(target, payload.config.name).catch(() => {});
        await storage.setActivePlanId(target);
        await syncPlanLinks(target);
        lastRemoteUpdate = null;
        broadcast({ event: 'planChanged', data: { plan: target, hasCustomPlan: true } }, ws);
        hub.scheduleRefresh();
        return res;
      }
      case 'homes.create': {
        requirePerm(principal, 'planWrite', 'Forbidden: admin role required');
        const template = await storage.loadPlan('studio');
        const home = await storage.createHome(payload.name, template.config);
        await storage.setActivePlanId(home.id);
        await syncPlanLinks(home.id);
        lastRemoteUpdate = null;
        broadcast({ event: 'planChanged', data: { plan: home.id, hasCustomPlan: true } });
        hub.scheduleRefresh();
        return home;
      }
      case 'homes.rename': {
        requirePerm(principal, 'planWrite', 'Forbidden: admin role required');
        requireHomeAccess(principal, payload.id);
        const home = await storage.renameHome(payload.id, payload.name);
        broadcast({ event: 'planChanged', data: { plan: await storage.getActivePlanId(), hasCustomPlan: true } });
        return home;
      }
      case 'homes.delete': {
        requirePerm(principal, 'planWrite', 'Forbidden: admin role required');
        requireHomeAccess(principal, payload.id);
        const homes = await storage.deleteHome(payload.id);
        const active = await storage.getActivePlanId();
        await syncPlanLinks(active);
        lastRemoteUpdate = null;
        broadcast({ event: 'planChanged', data: { plan: active, hasCustomPlan: homes.length > 0 } });
        hub.scheduleRefresh();
        return homes;
      }
      case 'camera.snapshot': {
        requirePerm(principal, 'camerasView', 'Forbidden: camera access disabled');
        const jpeg = await hub.cameraSnapshot(payload.id);
        return { image: `data:image/jpeg;base64,${jpeg.toString('base64')}` };
      }
      case 'camera.stream': {
        requirePerm(principal, 'camerasView', 'Forbidden: camera access disabled');
        const stream = await hub.cameraStream(payload.id);
        if (!stream) return {};
        if (stream.rawUrl) registerHttpOrigin(payload.id, stream.rawUrl);
        if (stream.rawHlsUrl) registerHttpOrigin(payload.id, stream.rawHlsUrl);
        return {
          kind: stream.kind,
          url: stream.url,
          ...(stream.hlsUrl ? { hlsUrl: stream.hlsUrl } : {}),
          ...(stream.snapshotUrl ? { snapshotUrl: stream.snapshotUrl } : {}),
        };
      }
      default:
        throw new Error(`Unsupported bridge call: ${type}`);
    }
  }

  async function handlePost(ws, principal, type, payload = {}) {
    switch (type) {
      case 'ready': {
        // Show the cached snapshot at once, then refresh immediately in the
        // background instead of waiting for the next interval poll. Partial
        // updates are broadcast as each service answers.
        if (lastRemoteUpdate && ws.readyState === 1) {
          ws.send(JSON.stringify({ event: 'applyRemote', data: lastRemoteUpdate }));
        }
        hub.poll((update) => {
          lastRemoteUpdate = mergeRemoteUpdate(lastRemoteUpdate, update);
          broadcast({ event: 'applyRemote', data: update });
        }).catch(() => {});
        break;
      }
      case 'state': {
        if (!principal?.permissions?.devicesControl) break;
        const copy = { ...payload };
        delete copy.type;
        broadcast({ event: 'adopt', data: copy }, ws);
        break;
      }
      case 'selectPlan': {
        if (payload.plan && principal?.permissions?.planWrite
          && (DEMO_PLANS.has(payload.plan) || canAccessHome(principal, payload.plan))) {
          try {
            // Throws on an invalid plan: the previous home stays active.
            await storage.setActivePlanId(payload.plan);
          } catch (err) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({
                event: 'planError',
                data: { plan: payload.plan, error: String(err?.message || err) },
              }));
            }
            break;
          }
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
        setupRequired: auth.isSetupRequired(),
        services: sanitizeServicesInfo(hub.servicesInfo()),
      });
      return;
    }

    if (pathname === '/api/auth/status' && req.method === 'GET') {
      const principal = auth.authenticate(req);
      sendJson(res, 200, {
        setupRequired: auth.isSetupRequired(),
        authenticated: Boolean(principal),
        user: principal?.user || null,
        permissions: principal?.permissions || null,
        vault: principal?.permissions?.usersManage
          ? { encrypted: true, algorithm: 'AES-256-GCM', keySource: storage.keySource() }
          : undefined,
      });
      return;
    }

    if (pathname === '/api/auth/setup' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 16384);
        const result = await auth.setupFirstAdmin(body, req);
        sendJson(
          res,
          201,
          { ok: true, user: result.user, permissions: result.permissions },
          { 'Set-Cookie': result.sessionCookie },
        );
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 16384);
        const result = await auth.login(body, req);
        sendJson(
          res,
          200,
          { ok: true, user: result.user, permissions: result.permissions },
          { 'Set-Cookie': result.sessionCookie },
        );
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      const clearCookie = await auth.logout(req);
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
      return;
    }

    // Authenticated account endpoints
    if (pathname.startsWith('/api/account/')) {
      const principal = auth.authenticate(req);
      if (!principal) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      try {
        if (pathname === '/api/account/me' && req.method === 'GET') {
          sendJson(res, 200, {
            user: principal.user,
            role: principal.role,
            permissions: principal.permissions,
            sessions: auth.listSessions(principal.user.id, principal.sessionId),
            tokens: auth.listTokens(principal),
            vault: principal.permissions.usersManage
              ? { encrypted: true, algorithm: 'AES-256-GCM', keySource: storage.keySource() }
              : undefined,
          });
          return;
        }
        if (pathname === '/api/account/password' && req.method === 'POST') {
          const body = await readJsonBody(req, 16384);
          const out = await auth.changePassword(principal.user.id, {
            currentPassword: body.currentPassword,
            newPassword: body.newPassword,
            revokeOtherSessions: body.revokeOtherSessions !== false,
            currentSessionId: principal.sessionId || null,
          });
          sendJson(res, 200, out);
          return;
        }
        if (pathname.startsWith('/api/account/sessions/') && req.method === 'DELETE') {
          const sessionId = pathname.slice('/api/account/sessions/'.length);
          const out = await auth.revokeSession(principal, sessionId);
          sendJson(res, 200, out);
          return;
        }
        if (pathname === '/api/account/tokens' && req.method === 'GET') {
          sendJson(res, 200, { tokens: auth.listTokens(principal) });
          return;
        }
        if (pathname === '/api/account/tokens' && req.method === 'POST') {
          const body = await readJsonBody(req, 16384);
          const out = await auth.createToken(principal, body);
          sendJson(res, 201, out);
          return;
        }
        if (pathname.startsWith('/api/account/tokens/') && req.method === 'DELETE') {
          const tokenId = pathname.slice('/api/account/tokens/'.length);
          const out = await auth.revokeToken(principal, tokenId);
          sendJson(res, 200, out);
          return;
        }
        sendJson(res, 404, { error: 'Not found' });
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    if (pathname === '/api/homes' && req.method === 'GET') {
      const principal = auth.authenticate(req);
      if (!principal) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      sendJson(res, 200, { homes: filterHomes(principal, await storage.listHomes()) });
      return;
    }

    // Authenticated floor plan export / import endpoints
    if (pathname === '/api/plan') {
      const principal = auth.authenticate(req);
      if (!principal) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      try {
        if (req.method === 'GET') {
          const requestedPlan = reqUrl.searchParams.get('plan') || undefined;
          if (requestedPlan) requireHomeAccess(principal, requestedPlan);
          const loaded = await storage.loadPlan(requestedPlan);
          requireHomeAccess(principal, loaded.id);
          const extra = {};
          if (reqUrl.searchParams.get('download') === '1') {
            const slug = String(loaded.config?.name || 'home').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'home';
            extra['Content-Disposition'] = `attachment; filename="${slug}.json"`;
          }
          sendJson(res, 200, loaded.config, extra);
          return;
        }
        if (req.method === 'PUT') {
          if (!principal.permissions.planWrite) {
            sendJson(res, 403, { error: 'Forbidden: admin role required' });
            return;
          }
          const body = await readJsonBody(req, 5 * 1024 * 1024);
          const config = body?.config && typeof body.config === 'object' ? body.config : body;
          if (reqUrl.searchParams.get('as') === 'new') {
            const home = await storage.createHome(config?.name || 'Imported home', config);
            await storage.setActivePlanId(home.id);
            await syncPlanLinks(home.id);
            lastRemoteUpdate = null;
            broadcast({ event: 'planChanged', data: { plan: home.id, hasCustomPlan: true } });
            hub.scheduleRefresh();
            sendJson(res, 200, { ok: true, id: home.id, name: home.name });
            return;
          }
          const active = await storage.getActivePlanId();
          const homes = await storage.listHomes();
          const target = homes.some((h) => h.id === active) ? active : 'custom';
          requireHomeAccess(principal, target);
          const saved = target === 'custom'
            ? await storage.saveCustomPlan(config)
            : await storage.saveHomePlan(target, config);
          await storage.setActivePlanId(target);
          await syncPlanLinks(target);
          lastRemoteUpdate = null;
          broadcast({ event: 'planChanged', data: { plan: target, hasCustomPlan: true } });
          hub.scheduleRefresh();
          sendJson(res, 200, { ok: true, id: saved.id });
          return;
        }
        sendJson(res, 405, { error: 'Method not allowed' });
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    // Admin user management & encrypted backup endpoints
    if (pathname.startsWith('/api/admin/')) {
      const principal = auth.authenticate(req);
      if (!principal) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (!principal.permissions.usersManage) {
        sendJson(res, 403, { error: 'Forbidden: admin role required' });
        return;
      }
      try {
        if (pathname === '/api/admin/backup/export' && req.method === 'POST') {
          const body = await readJsonBody(req, 16384);
          const passphrase = String(body.passphrase ?? '');
          const data = await storage.exportBackupData({
            includePlan: body.includePlan !== false,
            includeSecrets: body.includeSecrets !== false,
            includeUsers: body.includeUsers !== false,
          });
          const backup = await encryptWithPassphrase(passphrase, data);
          const day = new Date().toISOString().slice(0, 10);
          sendJson(res, 200, {
            filename: `house-control-backup-${day}.hcbackup.json`,
            backup,
          });
          return;
        }
        if (pathname === '/api/admin/backup/restore' && req.method === 'POST') {
          const body = await readJsonBody(req, 5 * 1024 * 1024);
          const bundle = await decryptWithPassphrase(body.passphrase, body.backup);
          const restored = await storage.restoreBackupData(bundle, {
            restorePlan: body.restorePlan !== false,
            restoreSecrets: body.restoreSecrets !== false,
            restoreUsers: body.restoreUsers === true,
          });
          if (restored.plan || restored.secrets.length) {
            const loaded = await syncPlanLinks();
            lastRemoteUpdate = null;
            await hub.reload(loaded.config);
            if (restored.plan) {
              broadcast({ event: 'planChanged', data: { plan: loaded.id, hasCustomPlan: loaded.hasCustomPlan } });
            }
          }
          if (restored.users) {
            await auth.reload();
          }
          sendJson(res, 200, { ok: true, restored });
          return;
        }
        if (pathname === '/api/admin/users' && req.method === 'GET') {
          sendJson(res, 200, { users: auth.listUsers() });
          return;
        }
        if (pathname === '/api/admin/users' && req.method === 'POST') {
          const body = await readJsonBody(req, 16384);
          const user = await auth.createUser(body);
          sendJson(res, 201, { user });
          return;
        }
        if (pathname.startsWith('/api/admin/users/')) {
          const userId = pathname.slice('/api/admin/users/'.length);
          if (req.method === 'PATCH') {
            const body = await readJsonBody(req, 16384);
            const user = await auth.updateUser(userId, body);
            sendJson(res, 200, { user });
            return;
          }
          if (req.method === 'DELETE') {
            const out = await auth.deleteUser(userId);
            sendJson(res, 200, out);
            return;
          }
        }
        sendJson(res, 404, { error: 'Not found' });
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    if (pathname.startsWith('/api/camera/proxy/') && req.method === 'GET') {
      const principal = auth.authenticate(req);
      if (!principal) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (!principal.permissions.camerasView) {
        sendJson(res, 403, { error: 'Forbidden: camera access disabled' });
        return;
      }
      const appId = pathname.slice('/api/camera/proxy/'.length);
      const directUrl = hub.directCameraUrl(appId);
      if (directUrl) {
        if (isRtspUrl(directUrl)) {
          await hub.streamRtsp(appId, res);
          return;
        }
        await proxyHttpStream(directUrl, {}, res);
        return;
      }
      const link = hub.cameraLink(appId);
      if (link && link.service === 'go2rtc') {
        const g2 = hub.getService('go2rtc');
        if (!g2?.isConnected()) {
          sendJson(res, 503, { error: 'go2rtc not connected' });
          return;
        }
        try {
          const stream = await g2.cameraStream(link.id);
          if (stream?.url) {
            await proxyHttpStream(stream.url, g2.authHeaders(), res);
            return;
          }
          const jpeg = await g2.cameraSnapshot(link.id);
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': jpeg.length });
          res.end(jpeg);
          return;
        } catch (err) {
          sendJson(res, 502, { error: err.message });
          return;
        }
      }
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

    if (pathname.startsWith('/api/camera/snapshot/') && req.method === 'GET') {
      const principal = auth.authenticate(req);
      if (!principal) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (!principal.permissions.camerasView) {
        sendJson(res, 403, { error: 'Forbidden: camera access disabled' });
        return;
      }
      const appId = pathname.slice('/api/camera/snapshot/'.length);
      try {
        const jpeg = await hub.cameraSnapshot(appId);
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'no-store',
          'Content-Length': jpeg.length,
        });
        res.end(jpeg);
      } catch (err) {
        const status = /not found|not linked/i.test(err.message) ? 404 : /ffmpeg/i.test(err.message) ? 503 : 502;
        sendJson(res, status, { error: err.message });
      }
      return;
    }

    if (pathname.startsWith('/api/camera/hls/') && req.method === 'GET') {
      const principal = auth.authenticate(req);
      if (!principal) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (!principal.permissions.camerasView) {
        sendJson(res, 403, { error: 'Forbidden: camera access disabled' });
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
      if (link && link.service === 'go2rtc') {
        const g2 = hub.getService('go2rtc');
        if (!g2?.isConnected()) {
          sendJson(res, 503, { error: 'go2rtc not connected' });
          return;
        }
        headers = g2.authHeaders();
        if (!allowedOrigin) {
          const info = g2.info();
          try { allowedOrigin = new URL(info.url).origin; } catch { /* ignore */ }
        }
      } else if (link && link.service === 'homeassistant') {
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
      const setupRequired = auth.isSetupRequired();
      const principal = setupRequired ? null : auth.authenticate(req);
      let boot;
      if (setupRequired) {
        boot = { bridge: true, setupRequired: true, authRequired: true, authEnabled: true };
      } else if (!principal) {
        boot = { bridge: true, setupRequired: false, authRequired: true, authEnabled: true };
      } else {
        if (reqUrl.searchParams.get('mode') === 'editor' && !principal.permissions.planWrite) {
          res.writeHead(302, { Location: './' });
          res.end();
          return;
        }
        const requestedPlan = reqUrl.searchParams.get('plan') || undefined;
        let loaded = await storage.loadPlan(requestedPlan);
        const allowedHomes = filterHomes(principal, loaded.homes || []);
        if (!DEMO_PLANS.has(loaded.id) && !canAccessHome(principal, loaded.id)) {
          // The global active home is not theirs: open their first allowed
          // home instead (or a demo) rather than leaking its plan.
          loaded = await storage.loadPlan(allowedHomes[0]?.id || 'home');
        }
        const servicesInfo = hub.servicesInfo();
        boot = {
          bridge: true,
          setupRequired: false,
          authEnabled: true,
          authRequired: false,
          user: principal.user,
          permissions: principal.permissions,
          plan: loaded.id,
          hasCustomPlan: loaded.hasCustomPlan,
          homes: allowedHomes,
          ...(loaded.invalidPlan && canAccessHome(principal, loaded.invalidPlan.id)
            ? { invalidPlan: loaded.invalidPlan }
            : {}),
          config: loaded.config,
          services: principal.permissions.servicesManage ? servicesInfo : sanitizeServicesInfo(servicesInfo),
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
      if (!res.headersSent) sendError(res, err);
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
    const principal = auth.authenticate(req);
    if (!principal) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsAuth.set(ws, principal);
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    clients.add(ws);
    const principal = wsAuth.get(ws);
    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.callId != null) {
        try {
          const result = await handleRpcCall(ws, principal, msg.callId, msg.type, msg);
          if (ws.readyState === 1) ws.send(JSON.stringify({ reply: msg.callId, result }));
        } catch (err) {
          if (ws.readyState === 1) ws.send(JSON.stringify({ reply: msg.callId, result: { error: err.message } }));
        }
      } else if (msg.type) {
        handlePost(ws, principal, msg.type, msg).catch(() => {});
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
    auth.dispose();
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
    .then(({ server, port, auth, storage, close }) => {
      const setupHint = auth.isSetupRequired() ? ' (initial setup required)' : '';
      console.log(`House Control bridge listening on http://${server.address().address}:${port}${setupHint} · vault: AES-256-GCM (${storage.keySource()})`);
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
