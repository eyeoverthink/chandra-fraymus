// Model Forge store: model entities (a master model plus components such as adapters) and the timing of each step per host.
// Own tables (forge_*); the Cast's entity tables are never written.
import { db } from '../db.js';

export const FORGE_COMPONENTS = ['master', 'adapter', 'prompt', 'sampler', 'merge', 'ladder', 'stage', 'eval'];
export const FORGE_STATUSES = ['candidate', 'adopted', 'retired'];
export const FORGE_STEPS = ['seal', 'bakeoff', 'teacher', 'train', 'import', 'evaluate', 'spike'];
const HOST = /^(this-pc|fraymus-home|colab-[a-z0-9-]{1,24}|hostinger-[a-z0-9-]{1,24})$/;
export const isForgeHost = h => typeof h === 'string' && HOST.test(h);

db.exec(`
CREATE TABLE IF NOT EXISTS forge_entities (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'candidate',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS forge_components (
  entity_id TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL, PRIMARY KEY (entity_id, name));
CREATE TABLE IF NOT EXISTS forge_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL, component TEXT, action TEXT NOT NULL,
  detail TEXT, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_forge_log_entity ON forge_log(entity_id, id);
CREATE TABLE IF NOT EXISTS forge_runs (
  id TEXT PRIMARY KEY, step TEXT NOT NULL, host TEXT NOT NULL, hardware TEXT, wall_seconds REAL,
  tokens_in INTEGER, tokens_out INTEGER, tokens_per_second REAL, entity_id TEXT, receipt_id TEXT, detail TEXT,
  at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_forge_runs_step ON forge_runs(step, host, at);
`);

const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'unnamed';

function logForge(id, { component = null, action, detail = null }) {
  db.prepare('INSERT INTO forge_log (entity_id, component, action, detail, at) VALUES (?, ?, ?, ?, ?)')
    .run(id, component, action, detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)), Date.now());
}

export function createModelEntity({ name } = {}) {
  if (!name || !String(name).trim()) throw new Error('a model entity needs a name');
  const base = `model--${slug(name)}`;
  let id = base, n = 1;
  const exists = db.prepare('SELECT 1 FROM forge_entities WHERE id = ?');
  while (exists.get(id)) { n += 1; id = `${base}-${n}`; }
  const now = Date.now();
  db.prepare('INSERT INTO forge_entities (id, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, String(name).trim(), 'candidate', now, now);
  logForge(id, { action: 'created', detail: { name: String(name).trim() } });
  return { id, name: String(name).trim(), status: 'candidate' };
}

export function setForgeComponent(entityId, name, data) {
  if (!FORGE_COMPONENTS.includes(name)) throw new Error(`unknown forge component ${name}`);
  if (!db.prepare('SELECT 1 FROM forge_entities WHERE id = ?').get(entityId)) throw new Error(`no model entity ${entityId}`);
  const now = Date.now();
  return db.transaction(() => {
    const prev = db.prepare('SELECT version FROM forge_components WHERE entity_id = ? AND name = ?').get(entityId, name);
    const version = (prev?.version || 0) + 1;
    db.prepare(`INSERT INTO forge_components (entity_id, name, data, version, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(entity_id, name) DO UPDATE SET data = excluded.data, version = excluded.version, updated_at = excluded.updated_at`)
      .run(entityId, name, JSON.stringify(data), version, now);
    db.prepare('UPDATE forge_entities SET updated_at = ? WHERE id = ?').run(now, entityId);
    logForge(entityId, { component: name, action: 'component.set', detail: { version } });
    return { version };
  })();
}

export function getModelEntity(id) {
  const r = db.prepare('SELECT * FROM forge_entities WHERE id = ?').get(id);
  if (!r) return null;
  const components = {};
  for (const c of db.prepare('SELECT name, data, version FROM forge_components WHERE entity_id = ?').all(id)) {
    let data = null;
    try { data = JSON.parse(c.data); } catch (e) { console.error(`forge store: bad JSON in ${id}/${c.name}: ${e.message}`); }
    components[c.name] = { data, version: c.version };
  }
  return { id: r.id, name: r.name, status: r.status, components, createdAt: r.created_at, updatedAt: r.updated_at };
}

export function listModelEntities({ status } = {}) {
  const rows = status
    ? db.prepare('SELECT id FROM forge_entities WHERE status = ? ORDER BY created_at, id').all(status)
    : db.prepare('SELECT id FROM forge_entities ORDER BY created_at, id').all();
  return rows.map(r => getModelEntity(r.id));
}

export function setModelStatus(id, status) {
  if (!FORGE_STATUSES.includes(status)) throw new Error(`unknown status ${status}`);
  const before = db.prepare('SELECT status FROM forge_entities WHERE id = ?').get(id);
  if (!before) throw new Error(`no model entity ${id}`);
  db.prepare('UPDATE forge_entities SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id);
  logForge(id, { action: 'status', detail: { from: before.status, to: status } });
}

export function recordRun({ step, host, hardware = null, wallSeconds, tokensIn = null, tokensOut = null, entityId = null, receiptId = null, detail = null } = {}) {
  if (!FORGE_STEPS.includes(step)) throw new Error(`unknown step ${step}`);
  if (typeof host !== 'string' || !HOST.test(host)) throw new Error(`bad host ${String(host)}`);
  const wall = Number(wallSeconds);
  if (!Number.isFinite(wall) || wall < 0) throw new Error('wallSeconds must be a number of seconds');
  const out = tokensOut == null ? null : Number(tokensOut);
  const tps = out > 0 && wall > 0 ? out / wall : null;
  const id = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  db.prepare(`INSERT INTO forge_runs (id, step, host, hardware, wall_seconds, tokens_in, tokens_out, tokens_per_second, entity_id, receipt_id, detail, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, step, host, hardware, wall, tokensIn == null ? null : Number(tokensIn), out, tps, entityId, receiptId,
      detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)), Date.now());
  return id;
}

export function listRuns({ step, host, limit = 50 } = {}) {
  const where = [], args = [];
  if (step) { where.push('step = ?'); args.push(step); }
  if (host) { where.push('host = ?'); args.push(host); }
  const n = Math.min(1000, Math.max(1, parseInt(limit) || 50));
  return db.prepare(`SELECT id, step, host, hardware, wall_seconds AS wallSeconds, tokens_in AS tokensIn, tokens_out AS tokensOut,
    tokens_per_second AS tokensPerSecond, entity_id AS entityId, receipt_id AS receiptId, detail, at
    FROM forge_runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY at DESC, rowid DESC LIMIT ?`).all(...args, n);
}

export function timingSummary() {
  return db.prepare(`SELECT step, host, COUNT(*) AS runs, AVG(wall_seconds) AS meanWallSeconds, AVG(tokens_per_second) AS meanTokensPerSecond
    FROM forge_runs GROUP BY step, host ORDER BY step, host`).all();
}
