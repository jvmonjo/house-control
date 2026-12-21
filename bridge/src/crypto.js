import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const MASTER_KEY_SALT = 'house-control-vault-v1';
const DEFAULT_SECRET_FILE = '/run/secrets/house_master_key';

function deriveKeyFromMaterial(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw new Error('Master key material is empty');
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  if (trimmed.startsWith('base64:')) {
    const decoded = Buffer.from(trimmed.slice(7).trim(), 'base64');
    if (decoded.length === 32) return decoded;
  }
  return crypto.scryptSync(trimmed, MASTER_KEY_SALT, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
}

async function writeFileAtomic(filePath, content, mode = 0o600) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, content, { mode });
  await fs.chmod(tmp, mode);
  await fs.rename(tmp, filePath);
}

/**
 * Resolves the 32-byte AES-256-GCM master key:
 * 1. Explicit masterKeyFile / HOUSE_MASTER_KEY_FILE / /run/secrets/house_master_key
 * 2. Explicit masterKey / HOUSE_MASTER_KEY
 * 3. Persistent auto-generated <dataDir>/.master.key (mode 0600)
 */
export async function resolveMasterKey({ dataDir, masterKey, masterKeyFile } = {}) {
  const explicitFile = masterKeyFile || process.env.HOUSE_MASTER_KEY_FILE || '';
  if (explicitFile) {
    const content = await fs.readFile(explicitFile, 'utf8');
    return { key: deriveKeyFromMaterial(content), source: 'file' };
  }
  if (existsSync(DEFAULT_SECRET_FILE)) {
    const content = await fs.readFile(DEFAULT_SECRET_FILE, 'utf8');
    return { key: deriveKeyFromMaterial(content), source: 'file' };
  }

  const envKey = masterKey ?? process.env.HOUSE_MASTER_KEY ?? '';
  if (String(envKey).trim()) {
    return { key: deriveKeyFromMaterial(envKey), source: 'env' };
  }

  if (!dataDir) throw new Error('dataDir is required when no master key is provided');
  const keyPath = path.join(dataDir, '.master.key');
  try {
    const existing = await fs.readFile(keyPath, 'utf8');
    return { key: deriveKeyFromMaterial(existing), source: 'generated' };
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const generated = crypto.randomBytes(32).toString('hex');
  await writeFileAtomic(keyPath, `${generated}\n`, 0o600);
  return { key: Buffer.from(generated, 'hex'), source: 'generated' };
}

export function encryptJson(key, data, aad = '') {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error('Encryption key must be a 32-byte Buffer');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  };
}

export function decryptJson(key, envelope, aad = '') {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error('Decryption key must be a 32-byte Buffer');
  }
  if (!envelope || typeof envelope !== 'object' || envelope.v !== 1 || envelope.alg !== 'aes-256-gcm') {
    throw new Error('Unsupported encrypted envelope format');
  }
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ct = Buffer.from(envelope.ct, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
  const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8'));
}

function scryptAsync(password, salt, keylen, opts) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, opts, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(String(password), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || typeof password !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return false;
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  if (!salt.length || !expected.length) return false;
  const derived = await scryptAsync(password, salt, expected.length, { N, r, p });
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw || ''), 'utf8').digest('hex');
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const BACKUP_AAD = 'house-control-backup-v1';

export async function encryptWithPassphrase(passphrase, data, aad = BACKUP_AAD) {
  const pw = String(passphrase ?? '');
  if (pw.length < 8) {
    const err = new Error('Backup passphrase must be at least 8 characters');
    err.status = 400;
    throw err;
  }
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(pw, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  const payload = encryptJson(key, data, aad);
  return {
    v: 1,
    kind: 'house-control-backup',
    kdf: 'scrypt',
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    salt: salt.toString('base64'),
    payload,
  };
}

export async function decryptWithPassphrase(passphrase, backup, aad = BACKUP_AAD) {
  const pw = String(passphrase ?? '');
  if (!pw) {
    const err = new Error('Backup passphrase is required');
    err.status = 400;
    throw err;
  }
  if (!backup || typeof backup !== 'object' || backup.v !== 1 || backup.kind !== 'house-control-backup' || backup.kdf !== 'scrypt') {
    const err = new Error('Unsupported or corrupted backup file');
    err.status = 400;
    throw err;
  }
  const N = Number(backup.N);
  const r = Number(backup.r);
  const p = Number(backup.p);
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || N < 1024 || N > 1048576) {
    const err = new Error('Invalid backup KDF parameters');
    err.status = 400;
    throw err;
  }
  try {
    const salt = Buffer.from(String(backup.salt || ''), 'base64');
    if (salt.length < 8) throw new Error('Invalid salt');
    const key = await scryptAsync(pw, salt, 32, { N, r, p });
    return decryptJson(key, backup.payload, aad);
  } catch {
    const err = new Error('Invalid backup passphrase or corrupted backup file');
    err.status = 400;
    throw err;
  }
}
