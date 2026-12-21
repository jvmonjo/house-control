import crypto from 'node:crypto';

const COOKIE_NAME = 'house_session';
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60; // 30 days

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

export function createAuth({ password = process.env.HOUSE_PASSWORD, token = process.env.HOUSE_TOKEN } = {}) {
  const cleanPassword = (password || '').trim();
  const cleanToken = (token || '').trim();
  const enabled = Boolean(cleanPassword || cleanToken);
  const secrets = [cleanPassword, cleanToken].filter(Boolean);
  const signingKey = crypto.createHash('sha256')
    .update(`house-control-bridge:${cleanPassword}:${cleanToken}`)
    .digest();

  function signSession(exp) {
    const payload = `v1.${exp}`;
    const sig = crypto.createHmac('sha256', signingKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifySessionCookie(value) {
    if (!value || typeof value !== 'string') return false;
    const parts = value.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return false;
    const exp = Number(parts[1]);
    if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
    const expected = signSession(exp);
    return safeEqual(value, expected);
  }

  function verifyCredential(secret) {
    if (!enabled) return true;
    if (typeof secret !== 'string' || !secret) return false;
    return secrets.some((candidate) => safeEqual(secret, candidate));
  }

  function isAuthenticated(req) {
    if (!enabled) return true;

    const authHeader = req.headers?.authorization || '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      const bearer = authHeader.slice(7).trim();
      if (verifyCredential(bearer)) return true;
    }

    try {
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const queryToken = reqUrl.searchParams.get('token');
      if (queryToken && verifyCredential(queryToken)) return true;
    } catch { /* ignore malformed URL */ }

    const cookies = parseCookies(req.headers?.cookie);
    const sessionCookie = cookies[COOKIE_NAME];
    if (sessionCookie && verifySessionCookie(sessionCookie)) return true;

    return false;
  }

  function isSecureRequest(req) {
    if (req.socket?.encrypted) return true;
    const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return proto === 'https';
  }

  function createSessionCookie(req) {
    const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SEC;
    const value = signSession(exp);
    const attrs = [
      `${COOKIE_NAME}=${encodeURIComponent(value)}`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/',
      `Max-Age=${SESSION_MAX_AGE_SEC}`,
    ];
    if (req && isSecureRequest(req)) attrs.push('Secure');
    return attrs.join('; ');
  }

  function clearSessionCookie() {
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }

  return {
    isEnabled: () => enabled,
    verifyCredential,
    isAuthenticated,
    createSessionCookie,
    clearSessionCookie,
  };
}
