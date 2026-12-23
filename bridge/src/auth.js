import crypto from 'node:crypto';
import { hashPassword, hashToken, randomToken, verifyPassword } from './crypto.js';

const COOKIE_NAME = 'house_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_LOGIN_FAILURES = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const TOUCH_THROTTLE_MS = 60 * 1000; // Persist lastSeenAt/lastUsedAt at most once/min

export const ROLES = ['guest', 'member', 'admin'];
export const ROLE_RANK = { guest: 1, member: 2, admin: 3 };

export function permissionsFor(role, allowCameras = false) {
  if (role === 'admin') {
    return {
      planRead: true,
      planWrite: true,
      devicesRead: true,
      devicesControl: true,
      camerasView: true,
      servicesManage: true,
      usersManage: true,
      tokensOwn: true,
      tokensAll: true,
    };
  }
  if (role === 'member') {
    return {
      planRead: true,
      planWrite: false,
      devicesRead: true,
      devicesControl: true,
      camerasView: true,
      servicesManage: false,
      usersManage: false,
      tokensOwn: true,
      tokensAll: false,
    };
  }
  return {
    planRead: true,
    planWrite: false,
    devicesRead: true,
    devicesControl: false,
    camerasView: Boolean(allowCameras),
    servicesManage: false,
    usersManage: false,
    tokensOwn: true,
    tokensAll: false,
  };
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try { out[key] = decodeURIComponent(val); } catch { out[key] = val; }
    }
  }
  return out;
}

function clientIp(req) {
  const forwarded = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req?.socket?.remoteAddress || 'unknown';
}

function isSecureRequest(req) {
  if (req?.socket?.encrypted) return true;
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function normalizeUsername(raw) {
  const username = String(raw || '').trim();
  if (username.length < 2 || username.length > 64) {
    throw httpError(400, 'Username must be between 2 and 64 characters');
  }
  if (/[\s\u0000-\u001f\u007f]/.test(username)) {
    throw httpError(400, 'Username cannot contain spaces or control characters');
  }
  return username;
}

function validatePassword(raw, { minLength = 8 } = {}) {
  const pw = String(raw ?? '');
  if (pw.length < minLength) {
    throw httpError(400, `Password must be at least ${minLength} characters`);
  }
  if (pw.length > 256) {
    throw httpError(400, 'Password must be at most 256 characters');
  }
  return pw;
}

// Per-user home access: user.homes is null/absent for "every home", or an
// array of home ids the user may open. Admins always reach every home,
// whatever the stored list says.
export function normalizeHomes(raw) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw httpError(400, 'homes must be an array of home ids or null');
  if (raw.length > 100) throw httpError(400, 'Too many homes');
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || item.length > 128) {
      throw httpError(400, 'homes must be an array of home ids or null');
    }
    const id = item.trim();
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function canAccessHome(principal, homeId) {
  if (!principal) return false;
  if (principal.role === 'admin') return true;
  const homes = principal.user?.homes;
  if (!Array.isArray(homes)) return true;
  return homes.includes(homeId);
}

export function filterHomes(principal, homes) {
  return (homes || []).filter((h) => canAccessHome(principal, h.id));
}

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName || u.username,
    role: u.role,
    allowCameras: u.role === 'guest' ? Boolean(u.allowCameras) : true,
    homes: u.role === 'admin' ? null : (Array.isArray(u.homes) ? [...u.homes] : null),
    disabled: Boolean(u.disabled),
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    lastLoginAt: u.lastLoginAt || null,
  };
}

function publicToken(t, ownerUsername = null) {
  const out = {
    id: t.id,
    userId: t.userId,
    name: t.name,
    role: t.role,
    prefix: t.prefix,
    createdAt: t.createdAt,
    lastUsedAt: t.lastUsedAt || null,
    expiresAt: t.expiresAt || null,
  };
  if (ownerUsername) out.username = ownerUsername;
  return out;
}

export function createAuth({
  storage,
  adminUser,
  adminPassword,
  legacyPassword,
  legacyToken,
  onRevoke = () => {},
} = {}) {
  let users = [];
  let sessions = [];
  let tokens = [];
  let setupInProgress = false;
  let dummyHash = null;
  const loginFailures = new Map(); // key -> { count, resetAt }

  let pendingPersist = { users: false, sessions: false, tokens: false };
  let flushTimer = null;

  async function persist(storeName) {
    if (storeName === 'users') await storage.writeAuthStore('users', users);
    else if (storeName === 'sessions') await storage.writeAuthStore('sessions', sessions);
    else if (storeName === 'tokens') await storage.writeAuthStore('tokens', tokens);
  }

  function schedulePersist(storeName) {
    pendingPersist[storeName] = true;
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      for (const name of ['users', 'sessions', 'tokens']) {
        if (pendingPersist[name]) {
          pendingPersist[name] = false;
          persist(name).catch(() => {});
        }
      }
    }, 5000);
    flushTimer.unref?.();
  }

  function pruneExpired() {
    const now = Date.now();
    const prevS = sessions.length;
    const prevT = tokens.length;
    sessions = sessions.filter((s) => s.expiresAt > now);
    tokens = tokens.filter((t) => !t.expiresAt || t.expiresAt > now);
    return { sessionsChanged: sessions.length !== prevS, tokensChanged: tokens.length !== prevT };
  }

  function countEnabledAdmins() {
    return users.filter((u) => u.role === 'admin' && !u.disabled).length;
  }

  async function init() {
    dummyHash = await hashPassword(randomToken(24));
    const loadedUsers = await storage.readAuthStore('users');
    const loadedSessions = await storage.readAuthStore('sessions');
    const loadedTokens = await storage.readAuthStore('tokens');
    users = Array.isArray(loadedUsers) ? loadedUsers : [];
    sessions = Array.isArray(loadedSessions) ? loadedSessions : [];
    tokens = Array.isArray(loadedTokens) ? loadedTokens : [];

    const pruned = pruneExpired();
    if (pruned.sessionsChanged) await persist('sessions');
    if (pruned.tokensChanged) await persist('tokens');

    // Optional headless bootstrap when no users exist yet
    if (users.length === 0) {
      const envAdminUser = String(adminUser ?? process.env.HOUSE_ADMIN_USER ?? '').trim();
      const envAdminPass = String(adminPassword ?? process.env.HOUSE_ADMIN_PASSWORD ?? '');
      const envLegacyPass = String(legacyPassword ?? process.env.HOUSE_PASSWORD ?? '');
      const envLegacyToken = String(legacyToken ?? process.env.HOUSE_TOKEN ?? '').trim();

      if (envAdminUser && envAdminPass) {
        const username = normalizeUsername(envAdminUser);
        const pw = validatePassword(envAdminPass, { minLength: 1 });
        const now = new Date().toISOString();
        users.push({
          id: crypto.randomUUID(),
          username,
          displayName: username,
          role: 'admin',
          allowCameras: true,
          disabled: false,
          passwordHash: await hashPassword(pw),
          createdAt: now,
          updatedAt: now,
          lastLoginAt: null,
        });
        await persist('users');
      } else if (envLegacyPass) {
        const now = new Date().toISOString();
        users.push({
          id: crypto.randomUUID(),
          username: 'admin',
          displayName: 'Admin',
          role: 'admin',
          allowCameras: true,
          disabled: false,
          passwordHash: await hashPassword(envLegacyPass),
          createdAt: now,
          updatedAt: now,
          lastLoginAt: null,
        });
        await persist('users');
      }

      if (envLegacyToken && users.length > 0 && tokens.length === 0) {
        const now = new Date().toISOString();
        tokens.push({
          id: crypto.randomUUID(),
          userId: users[0].id,
          name: 'HOUSE_TOKEN (env)',
          role: 'admin',
          prefix: `${envLegacyToken.slice(0, 6)}…`,
          tokenHash: hashToken(envLegacyToken),
          createdAt: now,
          lastUsedAt: null,
          expiresAt: null,
        });
        await persist('tokens');
      }
    }
  }

  function isSetupRequired() {
    return users.length === 0;
  }

  function formatSessionCookie(rawToken, req) {
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    const attrs = [
      `${COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/',
      `Max-Age=${maxAgeSec}`,
    ];
    if (req && isSecureRequest(req)) attrs.push('Secure');
    return attrs.join('; ');
  }

  function clearSessionCookie() {
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }

  async function issueSession(userId, req) {
    const rawToken = randomToken(32);
    const now = Date.now();
    const session = {
      id: crypto.randomUUID(),
      userId,
      tokenHash: hashToken(rawToken),
      createdAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      expiresAt: now + SESSION_TTL_MS,
      userAgent: String(req?.headers?.['user-agent'] || '').slice(0, 200),
      ip: clientIp(req),
    };
    sessions.push(session);
    pruneExpired();
    await persist('sessions');
    return { session, sessionCookie: formatSessionCookie(rawToken, req) };
  }

  async function setupFirstAdmin({ username: rawUsername, displayName, password: rawPassword }, req) {
    if (setupInProgress || users.length > 0) {
      throw httpError(409, 'Initial setup has already been completed');
    }
    setupInProgress = true;
    try {
      const username = normalizeUsername(rawUsername);
      const password = validatePassword(rawPassword, { minLength: 8 });
      const now = new Date().toISOString();
      const user = {
        id: crypto.randomUUID(),
        username,
        displayName: String(displayName || username).trim().slice(0, 80) || username,
        role: 'admin',
        allowCameras: true,
        disabled: false,
        passwordHash: await hashPassword(password),
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now,
      };
      users.push(user);
      await persist('users');
      const { sessionCookie } = await issueSession(user.id, req);
      return { user: publicUser(user), permissions: permissionsFor(user.role, true), sessionCookie };
    } finally {
      setupInProgress = false;
    }
  }

  function checkRateLimit(key) {
    const now = Date.now();
    const entry = loginFailures.get(key);
    if (!entry) return;
    if (entry.resetAt <= now) {
      loginFailures.delete(key);
      return;
    }
    if (entry.count >= MAX_LOGIN_FAILURES) {
      throw httpError(429, 'Too many failed sign-in attempts. Wait a few minutes and try again.');
    }
  }

  function recordFailure(key) {
    const now = Date.now();
    const entry = loginFailures.get(key);
    if (!entry || entry.resetAt <= now) {
      loginFailures.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    } else {
      entry.count += 1;
    }
  }

  async function login({ username: rawUsername, password: rawPassword }, req) {
    if (isSetupRequired()) {
      throw httpError(409, 'Complete initial setup first');
    }
    const username = String(rawUsername || '').trim();
    const password = String(rawPassword ?? '');
    const ip = clientIp(req);
    const rateKey = `${ip}|${username.toLowerCase()}`;
    checkRateLimit(rateKey);

    const user = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    if (!user) {
      await verifyPassword(password, dummyHash);
      recordFailure(rateKey);
      throw httpError(401, 'Wrong username or password');
    }

    const ok = await verifyPassword(password, user.passwordHash);
    if (!ok || user.disabled) {
      recordFailure(rateKey);
      throw httpError(401, user.disabled ? 'This account is disabled' : 'Wrong username or password');
    }

    loginFailures.delete(rateKey);
    user.lastLoginAt = new Date().toISOString();
    await persist('users');
    const { sessionCookie } = await issueSession(user.id, req);
    return {
      user: publicUser(user),
      permissions: permissionsFor(user.role, user.allowCameras),
      sessionCookie,
    };
  }

  async function logout(req) {
    const principal = authenticate(req);
    if (principal?.authType === 'session' && principal.sessionId) {
      const before = sessions.length;
      sessions = sessions.filter((s) => s.id !== principal.sessionId);
      if (sessions.length !== before) {
        await persist('sessions');
        onRevoke({ userId: principal.user.id, sessionId: principal.sessionId });
      }
    }
    return clearSessionCookie();
  }

  function extractBearerOrQueryToken(req) {
    const authHeader = String(req?.headers?.authorization || '');
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      const bearer = authHeader.slice(7).trim();
      if (bearer) return bearer;
    }
    try {
      const u = new URL(req?.url || '/', 'http://localhost');
      const qt = u.searchParams.get('token');
      if (qt) return qt;
    } catch { /* ignore */ }
    return null;
  }

  function authenticate(req) {
    if (isSetupRequired()) return null;
    const now = Date.now();

    // 1. Bearer / query API token
    const rawApiToken = extractBearerOrQueryToken(req);
    if (rawApiToken) {
      const hashed = hashToken(rawApiToken);
      const token = tokens.find((t) => t.tokenHash === hashed && (!t.expiresAt || t.expiresAt > now));
      if (token) {
        const user = users.find((u) => u.id === token.userId && !u.disabled);
        if (user) {
          const effectiveRole = ROLE_RANK[token.role] < ROLE_RANK[user.role] ? token.role : user.role;
          const lastUsedMs = token.lastUsedAt ? Date.parse(token.lastUsedAt) : 0;
          if (!lastUsedMs || now - lastUsedMs > TOUCH_THROTTLE_MS) {
            token.lastUsedAt = new Date(now).toISOString();
            schedulePersist('tokens');
          }
          return {
            user: publicUser(user),
            role: effectiveRole,
            permissions: permissionsFor(effectiveRole, user.allowCameras),
            authType: 'token',
            tokenId: token.id,
          };
        }
      }
      return null;
    }

    // 2. Session cookie
    const cookies = parseCookies(req?.headers?.cookie);
    const rawSession = cookies[COOKIE_NAME];
    if (!rawSession) return null;
    const hashed = hashToken(rawSession);
    const session = sessions.find((s) => s.tokenHash === hashed && s.expiresAt > now);
    if (!session) return null;
    const user = users.find((u) => u.id === session.userId && !u.disabled);
    if (!user) return null;

    const lastSeenMs = session.lastSeenAt ? Date.parse(session.lastSeenAt) : 0;
    if (!lastSeenMs || now - lastSeenMs > TOUCH_THROTTLE_MS) {
      session.lastSeenAt = new Date(now).toISOString();
      schedulePersist('sessions');
    }
    return {
      user: publicUser(user),
      role: user.role,
      permissions: permissionsFor(user.role, user.allowCameras),
      authType: 'session',
      sessionId: session.id,
    };
  }

  async function changePassword(userId, { currentPassword, newPassword, revokeOtherSessions = true, currentSessionId = null }) {
    const user = users.find((u) => u.id === userId);
    if (!user) throw httpError(404, 'User not found');
    const ok = await verifyPassword(String(currentPassword ?? ''), user.passwordHash);
    if (!ok) throw httpError(401, 'Current password is incorrect');
    const nextPw = validatePassword(newPassword, { minLength: 8 });
    user.passwordHash = await hashPassword(nextPw);
    user.updatedAt = new Date().toISOString();
    await persist('users');

    if (revokeOtherSessions) {
      const removed = sessions.filter((s) => s.userId === userId && s.id !== currentSessionId);
      if (removed.length) {
        sessions = sessions.filter((s) => !(s.userId === userId && s.id !== currentSessionId));
        await persist('sessions');
        for (const s of removed) onRevoke({ userId, sessionId: s.id });
      }
    }
    return { ok: true };
  }

  function listSessions(userId, currentSessionId = null) {
    pruneExpired();
    return sessions
      .filter((s) => s.userId === userId)
      .map((s) => ({
        id: s.id,
        current: s.id === currentSessionId,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        expiresAt: new Date(s.expiresAt).toISOString(),
        userAgent: s.userAgent || '',
        ip: s.ip || '',
      }))
      .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
  }

  async function revokeSession(actor, sessionId) {
    const session = sessions.find((s) => s.id === sessionId);
    if (!session) throw httpError(404, 'Session not found');
    if (session.userId !== actor.user.id && !actor.permissions.usersManage) {
      throw httpError(403, 'Forbidden');
    }
    sessions = sessions.filter((s) => s.id !== sessionId);
    await persist('sessions');
    onRevoke({ userId: session.userId, sessionId });
    return { ok: true };
  }

  function listTokens(actor) {
    pruneExpired();
    const userNames = new Map(users.map((u) => [u.id, u.username]));
    const visible = actor.permissions.tokensAll
      ? tokens
      : tokens.filter((t) => t.userId === actor.user.id);
    return visible.map((t) => publicToken(t, actor.permissions.tokensAll ? userNames.get(t.userId) : null));
  }

  async function createToken(actor, { name, role, expiresInDays }) {
    const cleanName = String(name || '').trim().slice(0, 64);
    if (!cleanName) throw httpError(400, 'Token name is required');
    const requestedRole = role || actor.role;
    if (!ROLES.includes(requestedRole)) throw httpError(400, 'Invalid role');
    if (ROLE_RANK[requestedRole] > ROLE_RANK[actor.role]) {
      throw httpError(403, 'Cannot create a token with higher privileges than your account');
    }
    let expiresAt = null;
    if (expiresInDays != null && expiresInDays !== '' && Number(expiresInDays) > 0) {
      const days = Math.min(3650, Math.max(1, Math.round(Number(expiresInDays))));
      expiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
    }
    const raw = `hc_${randomToken(32)}`;
    const record = {
      id: crypto.randomUUID(),
      userId: actor.user.id,
      name: cleanName,
      role: requestedRole,
      prefix: `${raw.slice(0, 9)}…`,
      tokenHash: hashToken(raw),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      expiresAt,
    };
    tokens.push(record);
    await persist('tokens');
    return { token: raw, info: publicToken(record, actor.user.username) };
  }

  async function revokeToken(actor, tokenId) {
    const record = tokens.find((t) => t.id === tokenId);
    if (!record) throw httpError(404, 'Token not found');
    if (record.userId !== actor.user.id && !actor.permissions.tokensAll) {
      throw httpError(403, 'Forbidden');
    }
    tokens = tokens.filter((t) => t.id !== tokenId);
    await persist('tokens');
    onRevoke({ userId: record.userId, tokenId });
    return { ok: true };
  }

  function listUsers() {
    return users.map(publicUser);
  }

  async function createUser({ username: rawUsername, displayName, password: rawPassword, role = 'member', allowCameras = false, homes }) {
    const username = normalizeUsername(rawUsername);
    if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      throw httpError(409, `User "${username}" already exists`);
    }
    if (!ROLES.includes(role)) throw httpError(400, 'Invalid role');
    const cleanHomes = normalizeHomes(homes);
    const password = validatePassword(rawPassword, { minLength: 8 });
    const now = new Date().toISOString();
    const user = {
      id: crypto.randomUUID(),
      username,
      displayName: String(displayName || username).trim().slice(0, 80) || username,
      role,
      allowCameras: role === 'guest' ? Boolean(allowCameras) : true,
      homes: cleanHomes,
      disabled: false,
      passwordHash: await hashPassword(password),
      createdAt: now,
      updatedAt: now,
      lastLoginAt: null,
    };
    users.push(user);
    await persist('users');
    return publicUser(user);
  }

  async function updateUser(id, patch = {}) {
    const user = users.find((u) => u.id === id);
    if (!user) throw httpError(404, 'User not found');

    const nextRole = patch.role !== undefined ? patch.role : user.role;
    if (!ROLES.includes(nextRole)) throw httpError(400, 'Invalid role');
    const nextDisabled = patch.disabled !== undefined ? Boolean(patch.disabled) : Boolean(user.disabled);

    const wasEnabledAdmin = user.role === 'admin' && !user.disabled;
    const willBeEnabledAdmin = nextRole === 'admin' && !nextDisabled;
    if (wasEnabledAdmin && !willBeEnabledAdmin && countEnabledAdmins() <= 1) {
      throw httpError(400, 'Cannot disable or demote the last active admin');
    }

    if (patch.displayName !== undefined) {
      user.displayName = String(patch.displayName || user.username).trim().slice(0, 80) || user.username;
    }
    user.role = nextRole;
    if (patch.allowCameras !== undefined) {
      user.allowCameras = nextRole === 'guest' ? Boolean(patch.allowCameras) : true;
    } else if (nextRole !== 'guest') {
      user.allowCameras = true;
    }
    user.disabled = nextDisabled;
    if (patch.homes !== undefined) {
      user.homes = normalizeHomes(patch.homes);
    }

    let revokeAll = false;
    if (typeof patch.password === 'string' && patch.password.length > 0) {
      user.passwordHash = await hashPassword(validatePassword(patch.password, { minLength: 8 }));
      revokeAll = true;
    }
    user.updatedAt = new Date().toISOString();
    await persist('users');

    if (nextDisabled || revokeAll) {
      sessions = sessions.filter((s) => s.userId !== id);
      await persist('sessions');
      onRevoke({ userId: id });
    }
    return publicUser(user);
  }

  async function deleteUser(id) {
    const user = users.find((u) => u.id === id);
    if (!user) throw httpError(404, 'User not found');
    if (user.role === 'admin' && !user.disabled && countEnabledAdmins() <= 1) {
      throw httpError(400, 'Cannot delete the last active admin');
    }
    users = users.filter((u) => u.id !== id);
    sessions = sessions.filter((s) => s.userId !== id);
    tokens = tokens.filter((t) => t.userId !== id);
    await Promise.all([persist('users'), persist('sessions'), persist('tokens')]);
    onRevoke({ userId: id });
    return { ok: true };
  }

  async function reload() {
    const loadedUsers = await storage.readAuthStore('users');
    const loadedSessions = await storage.readAuthStore('sessions');
    const loadedTokens = await storage.readAuthStore('tokens');
    users = Array.isArray(loadedUsers) ? loadedUsers : [];
    sessions = Array.isArray(loadedSessions) ? loadedSessions : [];
    tokens = Array.isArray(loadedTokens) ? loadedTokens : [];
    pruneExpired();
    if (sessions.length === 0) onRevoke({ all: true });
  }

  function dispose() {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  return {
    init,
    reload,
    isSetupRequired,
    setupFirstAdmin,
    login,
    logout,
    authenticate,
    changePassword,
    listSessions,
    revokeSession,
    listTokens,
    createToken,
    revokeToken,
    listUsers,
    createUser,
    updateUser,
    deleteUser,
    clearSessionCookie,
    dispose,
  };
}
