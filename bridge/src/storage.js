import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decryptJson, encryptJson, resolveMasterKey } from './crypto.js';
import { validatePlan, planError } from './plan-validate.js';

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
  const plansDir = path.join(dataDir, 'plans');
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

  // Several homes, shared connections: each home is its own plan file.
  // The first home keeps the historical id 'custom' and file plan.json, so
  // existing installs migrate by simply appearing in the list; further
  // homes live in plans/<id>.json. The registry (id + name) is in settings.
  const homePlanPath = (id) => (id === 'custom' ? planPath : path.join(plansDir, `${safeStoreName(id)}.json`));

  async function listHomes() {
    const settings = await getSettings();
    const homes = Array.isArray(settings.homes) ? settings.homes.filter((h) => h && h.id) : [];
    if (!homes.some((h) => h.id === 'custom') && (await hasCustomPlan())) {
      const custom = await readJson(planPath).catch(() => null);
      homes.unshift({ id: 'custom', name: custom?.name || 'My home' });
    }
    const out = [];
    for (const h of homes) {
      try { await fs.access(homePlanPath(h.id)); out.push({ id: h.id, name: h.name || h.id }); } catch { /* file gone */ }
    }
    return out;
  }

  async function saveHomes(homes) {
    await ensureDirs();
    const settings = await getSettings();
    settings.homes = homes;
    await writeJsonAtomic(settingsPath, settings);
  }

  async function createHome(name, config) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Home name required');
    validatePlan(config);
    await ensureDirs();
    const homes = await listHomes();
    let id = clean.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'home';
    if (DEMO_PLANS.has(id) || id === 'custom') id = `${id}-home`;
    let unique = id, n = 2;
    while (homes.some((h) => h.id === unique)) unique = `${id}-${n++}`;
    await writeJsonAtomic(homePlanPath(unique), { ...config, name: clean });
    homes.push({ id: unique, name: clean });
    await saveHomes(homes);
    return { id: unique, name: clean };
  }

  async function renameHome(id, name) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Home name required');
    const homes = await listHomes();
    const home = homes.find((h) => h.id === id);
    if (!home) throw new Error(`Unknown home "${id}"`);
    home.name = clean;
    await saveHomes(homes);
    const config = await readJson(homePlanPath(id)).catch(() => null);
    if (config) await writeJsonAtomic(homePlanPath(id), { ...config, name: clean });
    return home;
  }

  async function deleteHome(id) {
    const homes = await listHomes();
    if (!homes.some((h) => h.id === id)) throw new Error(`Unknown home "${id}"`);
    if (homes.length <= 1) throw new Error('Cannot delete the only home');
    await fs.rm(homePlanPath(id), { force: true });
    const rest = homes.filter((h) => h.id !== id);
    await saveHomes(rest);
    const settings = await getSettings();
    if (settings.plan === id) await setActivePlanId(rest[0].id);
    return rest;
  }

  async function getSettings() {
    const settings = await readJson(settingsPath);
    return settings && typeof settings === 'object' ? settings : {};
  }

  async function getActivePlanId() {
    const settings = await getSettings();
    const homes = await listHomes();
    if (settings.plan && homes.some((h) => h.id === settings.plan)) return settings.plan;
    if (settings.plan && DEMO_PLANS.has(settings.plan)) return settings.plan;
    return homes[0]?.id || 'home';
  }

  async function setActivePlanId(id) {
    const homes = await listHomes();
    if (!DEMO_PLANS.has(id) && !homes.some((h) => h.id === id)) {
      throw new Error(`Unknown plan "${id}"`);
    }
    // Never activate a plan the app cannot open: it would lock every
    // client onto the error screen. The previous home stays active.
    if (!DEMO_PLANS.has(id)) validatePlan(await readJson(homePlanPath(id)));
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
    const homes = await listHomes();
    const activeId = await getActivePlanId();
    const wanted = requestedId || activeId;
    // Try the wanted home first, then the previously active one, then the
    // rest: an invalid plan (bad import, hand-edited file) must never lock
    // the app onto an error screen when another home opens fine.
    const candidates = [...new Set([wanted, activeId, ...homes.map((h) => h.id)])]
      .filter((id) => DEMO_PLANS.has(id) || homes.some((h) => h.id === id));
    let invalidPlan = null;
    for (const planId of candidates) {
      try {
        const config = DEMO_PLANS.has(planId)
          ? await loadDemoPlan(planId)
          : await readJson(homePlanPath(planId));
        validatePlan(config);
        const fellBack = planId !== wanted;
        if (fellBack && activeId === wanted && !DEMO_PLANS.has(planId)) {
          // The active home is broken: make the fallback the active one so
          // the next boot is clean. The broken home stays listed, to fix
          // or delete from the menu.
          await setActivePlanId(planId).catch(() => {});
        }
        return {
          id: planId,
          config,
          hasCustomPlan: homes.length > 0,
          homes,
          ...(invalidPlan ? { invalidPlan } : {}),
        };
      } catch (err) {
        if (!invalidPlan) {
          invalidPlan = {
            id: planId,
            name: homes.find((h) => h.id === planId)?.name || planId,
            error: String(err?.message || err),
          };
        }
      }
    }
    const config = await loadDemoPlan('home');
    return { id: 'home', config, hasCustomPlan: homes.length > 0, homes, invalidPlan };
  }

  async function saveHomePlan(id, config) {
    validatePlan(config);
    const homes = await listHomes();
    if (!homes.some((h) => h.id === id)) throw new Error(`Unknown home "${id}"`);
    await ensureDirs();
    await writeJsonAtomic(homePlanPath(id), config);
    return { ok: true, id, path: homePlanPath(id) };
  }

  async function saveCustomPlan(config) {
    validatePlan(config);
    await ensureDirs();
    await writeJsonAtomic(planPath, config);
    const homes = await listHomes();
    if (!homes.some((h) => h.id === 'custom')) homes.unshift({ id: 'custom', name: config.name || 'My home' });
    const settings = await getSettings();
    settings.homes = homes;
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

  const SERVICE_SECRET_NAMES = ['homeassistant', 'hue', 'ikea', 'homebridge', 'roborock', 'tv', 'aqara', 'go2rtc', 'music'];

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
      bundle.homes = [];
      for (const h of await listHomes()) {
        bundle.homes.push({ id: h.id, name: h.name, config: await readJson(homePlanPath(h.id)) });
      }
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

    if (restorePlan && Array.isArray(bundle.homes) && bundle.homes.length) {
      const homes = [];
      for (const h of bundle.homes) {
        if (!h?.id || planError(h.config)) continue;
        await writeJsonAtomic(homePlanPath(h.id), h.config);
        homes.push({ id: h.id, name: h.name || h.config.name || h.id });
      }
      if (homes.length) {
        await saveHomes(homes);
        if (bundle.settings?.plan) await setActivePlanId(bundle.settings.plan).catch(() => {});
        restored.plan = true;
      }
    } else if (restorePlan && bundle.plan && !planError(bundle.plan)) {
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
    listHomes,
    createHome,
    renameHome,
    deleteHome,
    saveHomePlan,
    readSecret,
    writeSecret,
    readAuthStore,
    writeAuthStore,
    exportBackupData,
    restoreBackupData,
  };
}
