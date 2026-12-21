import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

export function createStorage({ dataDir = defaultDataDir(), staticDir = defaultStaticDir() } = {}) {
  const planPath = path.join(dataDir, 'plan.json');
  const settingsPath = path.join(dataDir, 'settings.json');
  const secretsDir = path.join(dataDir, 'secrets');

  const demoFallbackDir = path.resolve(__dirname, '..', '..', 'web', 'public', 'plans');

  async function ensureDirs() {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(secretsDir, { recursive: true, mode: 0o700 });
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
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const content = JSON.stringify(data, null, 2);
    await fs.writeFile(tmp, content, mode ? { mode } : undefined);
    if (mode) await fs.chmod(tmp, mode);
    await fs.rename(tmp, filePath);
  }

  function safeSecretName(name) {
    if (!/^[a-z0-9_-]+$/i.test(String(name || ''))) {
      throw new Error(`Invalid secret name: ${name}`);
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

  async function readSecret(name) {
    const file = path.join(secretsDir, `${safeSecretName(name)}.json`);
    return readJson(file);
  }

  async function writeSecret(name, data) {
    const file = path.join(secretsDir, `${safeSecretName(name)}.json`);
    if (data == null) {
      await fs.rm(file, { force: true });
      return;
    }
    await ensureDirs();
    await writeJsonAtomic(file, data, 0o600);
  }

  return {
    dataDir,
    staticDir,
    ensureDirs,
    hasCustomPlan,
    getActivePlanId,
    setActivePlanId,
    loadPlan,
    saveCustomPlan,
    readSecret,
    writeSecret,
  };
}
