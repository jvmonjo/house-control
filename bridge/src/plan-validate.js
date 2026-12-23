// Server-side mirror of the fatal checks in web/src/config.js normalize().
// The bridge must never store or activate a plan the web app cannot open:
// an invalid active home used to leave every client on an error screen with
// no way back. Keep these checks in step with normalize().
const LIGHT_TYPES = ['ceiling', 'pendant', 'spots', 'floor', 'table', 'strip'];
const WALLS = ['north', 'south', 'east', 'west'];

const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const isRect = (r) => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) && r[2] > 0 && r[3] > 0;

export class PlanError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

function need(cond, message) {
  if (!cond) throw new PlanError(message);
}

export function validatePlan(raw) {
  need(raw && typeof raw === 'object' && !Array.isArray(raw), 'Plan must be a JSON object');
  need(Array.isArray(raw.rooms) && raw.rooms.length > 0, 'Plan needs at least one room in "rooms"');

  const ids = new Set();
  const unique = (id, missing) => {
    need(typeof id === 'string' && id, missing);
    need(!ids.has(id), `Duplicate id "${id}"`);
    ids.add(id);
  };

  const levelIds = new Set();
  const levels = (Array.isArray(raw.levels)
    ? raw.levels.filter((l) => l && typeof l.id === 'string' && l.id)
    : []);
  if (!levels.length) levels.push({ id: 'main' });
  for (const l of levels) {
    need(!levelIds.has(l.id), `Duplicate floor id "${l.id}"`);
    levelIds.add(l.id);
  }
  const levelOf = (item, what) => {
    if (item?.level == null) return;
    need(levelIds.has(item.level), `${what} is on unknown floor "${item.level}"`);
  };

  const roomIds = new Set();
  for (const r of raw.rooms) {
    need(r && typeof r === 'object', 'A room must be an object');
    unique(r.id, 'A room is missing an "id"');
    roomIds.add(r.id);
    if (Array.isArray(r.rects) && r.rects.length > 0) {
      for (const sr of r.rects) {
        need(isRect(sr), `Room "${r.id}" needs "rect": [x, z, width, depth]`);
      }
    } else {
      need(isRect(r.rect), `Room "${r.id}" needs "rect": [x, z, width, depth]`);
    }
    levelOf(r, `Room "${r.id}"`);
  }

  const list = (key) => {
    if (raw[key] == null) return [];
    need(Array.isArray(raw[key]), `"${key}" must be an array`);
    return raw[key];
  };

  list('openings').forEach((o, i) => {
    need(o && typeof o === 'object' && isPoint(o.from) && isPoint(o.to),
      `Opening #${i + 1} needs "from" and "to" points`);
    need(o.from[0] === o.to[0] || o.from[1] === o.to[1],
      `Opening #${i + 1} must be axis-aligned`);
    levelOf(o, `Opening #${i + 1}`);
  });

  const device = (key, label, check) => {
    for (const item of list(key)) {
      need(item && typeof item === 'object', `A ${label} must be an object`);
      unique(item.id, `A ${label} is missing an "id"`);
      need(roomIds.has(item.room), `${label} "${item.id}" refers to unknown room "${item.room}"`);
      need(isPoint(item.pos), `${label} "${item.id}" needs "pos": [x, z]`);
      check?.(item);
    }
  };

  device('lights', 'light', (l) => {
    need(LIGHT_TYPES.includes(l.type),
      `Light "${l.id}" has unknown type "${l.type}" (use ${LIGHT_TYPES.join(', ')})`);
  });
  device('acs', 'AC', (a) => {
    need(WALLS.includes(a.wall), `AC "${a.id}" needs "wall": one of ${WALLS.join(', ')}`);
  });
  device('cameras', 'camera', (c) => {
    need(WALLS.includes(c.wall), `Camera "${c.id}" needs "wall": one of ${WALLS.join(', ')}`);
  });
  device('vacuums', 'vacuum');
  device('tvs', 'TV');

  for (const s of list('scenes')) {
    need(s && typeof s.id === 'string' && s.id, 'A scene is missing an "id"');
  }
  list('furniture').forEach((f, i) => levelOf(f, `Furniture #${i + 1}`));

  return raw;
}

export function planError(raw) {
  try {
    validatePlan(raw);
    return null;
  } catch (err) {
    return err;
  }
}
