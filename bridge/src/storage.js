import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decryptJson, encryptJson, resolveMasterKey } from './crypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_PLANS = new Set(['home', 'studio', 'house']);

function defaultDataDir() {
  if (process.env.DATA_DIR) return path.resolve(process.env.DATA_DIR);
  if (existsSync('/data')) return '/data';
  return path.resolve(__dirname, '..', 'data');
}

function defaultStaticDir() {
  if (process.env.STATIC_DIR) return path.resolve(process.env.STATIC_DIR);
  const bundled = path.resolve(__dirname, '..', '..', 'web', 'dist');
  if (existsSync(bundled)) return bundled;
  return path.resolve(__dirname, '..', 'public');
}

export function createStorage({
  dataDir = defaultDataDir(),
  staticDir = defaultStaticDir(),
  masterKey,
  masterKeyFile,
} = {}) {
  const planPath = path.join(dataDir, 'plan.json');
  const settingsPath = path.join(dataDir, 'settings.json');
  const secretsDir = path.join(dataDir, 'secrets');
  const authDir = path.join(dataDir, 'auth');

  const demoFallbackDir = path.resolve(__dirname, '..', '..', 'web', 'public', 'plans');

  let cachedKey = null;
  let cachedKeySource = null;

  async function ensureDirs() {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(secretsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
    if (!cachedKey) {
      const resolved = await resolveMasterKey({ dataDir, masterKey, masterKeyFile });
      cachedKey = resolved.key;
      cachedKeySource = resolved.source;
    }
  }

  async function getKey() {
    if (!cachedKey) await ensureDirs();
    return cachedKey;
  }

  function keySource() {
    return cachedKeySource || 'unknown';
  }

  async function readJson(filePath) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return JSON.parse(raw);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async function writeJsonAtomic(filePath, data, mode) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    const content = JSON.stringify(data, null, 2);
    await fs.writeFile(tmp, content, mode ? { mode } : undefined);
    if (mode) await fs.chmod(tmp, mode);
    await fs.rename(tmp, filePath);
  }

  function safeStoreName(name) {
    if (!/^[a-z0-9_-]+$/i.test(String(name || ''))) {
      throw new Error(`Invalid store name: ${name}`);
    }
    return name;
  }

  async function hasCustomPlan() {
    try {
      await fs.access(planPath);
      return true;
    } catch {
      return false;
    }
  }

  async function getSettings() {
    const settings = await readJson(settingsPath);
    return settings && typeof settings === 'object' ? settings : {};
  }

  async function getActivePlanId() {
    const settings = await getSettings();
    const hasCustom = await hasCustomPlan();
    if (settings.plan === 'custom' && hasCustom) return 'custom';
    if (settings.plan && DEMO_PLANS.has(settings.plan)) return settings.plan;
    return hasCustom ? 'custom' : 'home';
  }

  async function setActivePlanId(id) {
    if (id !== 'custom' && !DEMO_PLANS.has(id)) {
      throw new Error(`Unknown plan "${id}"`);
    }
    if (id === 'custom' && !(await hasCustomPlan())) {
      throw new Error('No custom plan has been saved yet');
    }
    await ensureDirs();
    const settings = await getSettings();
    settings.plan = id;
    await writeJsonAtomic(settingsPath, settings);
    return id;
  }

  async function loadDemoPlan(id) {
    const candidates = [
      path.join(staticDir, 'plans', `${id}.json`),
      path.join(demoFallbackDir, `${id}.json`),
    ];
    for (const candidate of candidates) {
      const json = await readJson(candidate);
      if (json) return json;
    }
    throw new Error(`Demo plan "${id}" not found`);
  }

  async function loadPlan(requestedId) {
    const hasCustom = await hasCustomPlan();
    let planId = requestedId || (await getActivePlanId());
    if (planId === 'custom' && !hasCustom) planId = 'home';
    if (planId === 'custom') {
      const custom = await readJson(planPath);
      if (custom) return { id: 'custom', config: custom, hasCustomPlan: true };
      planId = 'home';
    }
    if (!DEMO_PLANS.has(planId)) planId = hasCustom ? 'custom' : 'home';
    if (planId === 'custom') {
      const custom = await readJson(planPath);
      return { id: 'custom', config: custom, hasCustomPlan: true };
    }
    const config = await loadDemoPlan(planId);
    return { id: planId, config, hasCustomPlan: hasCustom };
  }

  async function saveCustomPlan(config) {
    if (!config || typeof config !== 'object' || !Array.isArray(config.rooms) || config.rooms.length === 0) {
      throw new Error('Plan must be a JSON object with at least one room');
    }
    await ensureDirs();
    await writeJsonAtomic(planPath, config);
    const settings = await getSettings();
    settings.plan = 'custom';
    await writeJsonAtomic(settingsPath, settings);
    return { ok: true, id: 'custom', path: planPath };
  }

  async function readEncrypted(dir, name, aadPrefix) {
    const safe = safeStoreName(name);
    const encFile = path.join(dir, `${safe}.enc`);
    const envelope = await readJson(encFile);
    if (!envelope) return null;
    const key = await getKey();
    return decryptJson(key, envelope, `${aadPrefix}:${safe}`);
  }

  async function writeEncrypted(dir, name, aadPrefix, data) {
    const safe = safeStoreName(name);
    const encFile = path.join(dir, `${safe}.enc`);
    if (data == null) {
      await fs.rm(encFile, { force: true });
      return;
    }
    const key = await getKey();
    const envelope = encryptJson(key, data, `${aadPrefix}:${safe}`);
    await writeJsonAtomic(encFile, envelope, 0o600);
  }

  async function readSecret(name) {
    const safe = safeStoreName(name);
    const enc = await readEncrypted(secretsDir, safe, 'secret');
    if (enc != null) return enc;

    // Seamless migration from legacy plaintext secrets/<name>.json
    const legacyFile = path.join(secretsDir, `${safe}.json`);
    const legacy = await readJson(legacyFile);
    if (legacy != null) {
      await writeSecret(safe, legacy);
      return legacy;
    }
    return null;
  }

  async function writeSecret(name, data) {
    const safe = safeStoreName(name);
    const legacyFile = path.join(secretsDir, `${safe}.json`);
    await writeEncrypted(secretsDir, safe, 'secret', data);
    await fs.rm(legacyFile, { force: true });
  }

  async function readAuthStore(name) {
    return readEncrypted(authDir, name, 'auth');
  }

  async function writeAuthStore(name, data) {
    await writeEncrypted(authDir, name, 'auth', data);
  }

  const SERVICE_SECRET_NAMES = ['homeassistant', 'hue', 'homebridge', 'roborock', 'tv', 'aqara', 'go2rtc'];

  async function exportBackupData({ includePlan = true, includeSecrets = true, includeUsers = true } = {}) {
    await ensureDirs();
    const bundle = {
      version: 1,
      exportedAt: new Date().toISOString(),
      plan: null,
      settings: null,
      secrets: null,
      users: null,
      tokens: null,
    };
    if (includePlan) {
      bundle.plan = await readJson(planPath);
      bundle.settings = await getSettings();
    }
    if (includeSecrets) {
      bundle.secrets = {};
      for (const name of SERVICE_SECRET_NAMES) {
        bundle.secrets[name] = await readSecret(name);
      }
    }
    if (includeUsers) {
      bundle.users = (await readAuthStore('users')) || [];
      bundle.tokens = (await readAuthStore('tokens')) || [];
    }
    return bundle;
  }

  async function restoreBackupData(bundle, { restorePlan = true, restoreSecrets = true, restoreUsers = false } = {}) {
    if (!bundle || typeof bundle !== 'object' || bundle.version !== 1) {
      const err = new Error('Unsupported backup bundle format');
      err.status = 400;
      throw err;
    }
    await ensureDirs();
    const restored = { plan: false, secrets: [], users: false };

    if (restorePlan && bundle.plan && typeof bundle.plan === 'object' && Array.isArray(bundle.plan.rooms) && bundle.plan.rooms.length > 0) {
      await saveCustomPlan(bundle.plan);
      if (bundle.settings?.plan && (bundle.settings.plan === 'custom' || DEMO_PLANS.has(bundle.settings.plan))) {
        await setActivePlanId(bundle.settings.plan).catch(() => {});
      }
      restored.plan = true;
    }

    if (restoreSecrets && bundle.secrets && typeof bundle.secrets === 'object') {
      for (const name of SERVICE_SECRET_NAMES) {
        if (Object.prototype.hasOwnProperty.call(bundle.secrets, name)) {
          await writeSecret(name, bundle.secrets[name] || null);
          restored.secrets.push(name);
        }
      }
    }

    if (restoreUsers && Array.isArray(bundle.users)) {
      const hasAdmin = bundle.users.some((u) => u && u.role === 'admin' && !u.disabled && u.passwordHash && u.username);
      if (!hasAdmin) {
        const err = new Error('Backup must contain at least one enabled admin user');
        err.status = 400;
        throw err;
      }
      await writeAuthStore('users', bundle.users);
      await writeAuthStore('tokens', Array.isArray(bundle.tokens) ? bundle.tokens : []);
      await writeAuthStore('sessions', []);
      restored.users = true;
    }

    return restored;
  }

  return {
    dataDir,
    staticDir,
    ensureDirs,
    keySource,
    hasCustomPlan,
    getActivePlanId,
    setActivePlanId,
    loadPlan,
    saveCustomPlan,
    readSecret,
    writeSecret,
    readAuthStore,
    writeAuthStore,
    exportBackupData,
    restoreBackupData,
  };
}
