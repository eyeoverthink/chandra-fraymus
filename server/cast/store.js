// The Cast: entity-component store. An entity is a person; components hold what is known about them.
import { mkdirSync, copyFileSync, existsSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname, resolve, sep, isAbsolute, basename } from 'node:path';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';
import { shelfFile } from '../media/looks/convert.js';

export const STATUSES = ['proposed', 'named', 'building', 'ready', 'merged', 'left_out'];
export const COMPONENTS = ['identity', 'look', 'body', 'voice', 'mind', 'merge'];

db.exec(`
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, agent_id TEXT,
  status TEXT NOT NULL DEFAULT 'proposed', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS entity_components (
  entity_id TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL, PRIMARY KEY (entity_id, name));
CREATE TABLE IF NOT EXISTS entity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL, component TEXT, action TEXT NOT NULL,
  detail TEXT, job TEXT, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_entity_log_entity ON entity_log(entity_id, id);
`);

const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'unnamed';

export function logEntity(id, { component = null, action, detail = null, job = null } = {}) {
  db.prepare('INSERT INTO entity_log (entity_id, component, action, detail, job, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, component, action, detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)), job, Date.now());
}

export function createEntity({ kind = 'person', name, agentId = null } = {}) {
  if (!name || !String(name).trim()) throw new Error('an entity needs a name');
  const base = `${kind}--${slug(name)}`;
  let id = base, n = 1;
  const exists = db.prepare('SELECT 1 FROM entities WHERE id = ?');
  while (exists.get(id)) { n += 1; id = `${base}-${n}`; }
  const now = Date.now();
  db.prepare('INSERT INTO entities (id, kind, name, agent_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, kind, String(name).trim(), agentId, 'proposed', now, now);
  logEntity(id, { action: 'created', detail: { name: String(name).trim(), agentId } });
  return { id };
}

export function getEntity(id) {
  const r = db.prepare('SELECT * FROM entities WHERE id = ?').get(id);
  if (!r) return null;
  const components = {};
  for (const c of db.prepare('SELECT name, data FROM entity_components WHERE entity_id = ?').all(id)) {
    try { components[c.name] = JSON.parse(c.data); }
    catch (e) { console.error(`cast store: bad JSON in ${id}/${c.name}: ${e.message}`); components[c.name] = null; }
  }
  return { id: r.id, kind: r.kind, name: r.name, agentId: r.agent_id, status: r.status, components, createdAt: r.created_at, updatedAt: r.updated_at };
}

export function listEntities({ status, kind } = {}) {
  const where = [], args = [];
  if (status) { where.push('status = ?'); args.push(status); }
  if (kind) { where.push('kind = ?'); args.push(kind); }
  const rows = db.prepare(`SELECT id FROM entities ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at, id`).all(...args);
  return rows.map(r => getEntity(r.id));
}

export function setStatus(id, status) {
  if (!STATUSES.includes(status)) throw new Error(`unknown status ${status}`);
  const before = db.prepare('SELECT status FROM entities WHERE id = ?').get(id);
  if (!before) throw new Error(`no entity ${id}`);
  db.prepare('UPDATE entities SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id);
  logEntity(id, { action: 'status', detail: { from: before.status, to: status } });
}

export function setComponent(id, name, data) {
  if (!COMPONENTS.includes(name)) throw new Error(`unknown component ${name}`);
  if (!db.prepare('SELECT 1 FROM entities WHERE id = ?').get(id)) throw new Error(`no entity ${id}`);
  const now = Date.now();
  const prev = db.prepare('SELECT version FROM entity_components WHERE entity_id = ? AND name = ?').get(id, name);
  const version = (prev?.version || 0) + 1;
  db.prepare(`INSERT INTO entity_components (entity_id, name, data, version, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(entity_id, name) DO UPDATE SET data = excluded.data, version = excluded.version, updated_at = excluded.updated_at`)
    .run(id, name, JSON.stringify(data), version, now);
  db.prepare('UPDATE entities SET updated_at = ? WHERE id = ?').run(now, id);
  logEntity(id, { component: name, action: 'component_set', detail: { version } });
  return version;
}

export function getComponent(id, name) {
  const r = db.prepare('SELECT data FROM entity_components WHERE entity_id = ? AND name = ?').get(id, name);
  if (!r) return null;
  try { return JSON.parse(r.data); }
  catch (e) { console.error(`cast store: bad JSON in ${id}/${name}: ${e.message}`); return null; }
}

export function entityLog(id, { limit = 100 } = {}) {
  const n = Math.min(1000, Math.max(1, parseInt(limit) || 100));
  return db.prepare('SELECT id, entity_id AS entityId, component, action, detail, job, at FROM entity_log WHERE entity_id = ? ORDER BY id DESC LIMIT ?').all(id, n);
}

// ---- export / import ----
function* strings(v) {
  if (typeof v === 'string') yield v;
  else if (Array.isArray(v)) for (const x of v) yield* strings(x);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) yield* strings(x);
}

// A string refers to a file when it is a shelf name, or a path under data/ that exists.
function fileRef(s) {
  try { return { kind: 'shelf', path: shelfFile(s) }; } catch { /* not a shelf name */ }
  if (s.includes('/') && !s.includes('..') && !isAbsolute(s) && s.length < 300) {
    const p = resolve(DATA_DIR, s);
    if (p.startsWith(resolve(DATA_DIR) + sep) && existsSync(p) && statSync(p).isFile()) return { kind: 'path', path: p };
  }
  return null;
}

export function exportEntity(id, dir) {
  const e = getEntity(id);
  if (!e) throw new Error(`no entity ${id}`);
  mkdirSync(join(dir, 'files'), { recursive: true });
  const files = [], seen = new Set();
  for (const comp of Object.values(e.components)) {
    for (const s of strings(comp)) {
      if (seen.has(s)) continue;
      const ref = fileRef(s);
      if (!ref) continue;
      seen.add(s);
      const dest = join(dir, 'files', ref.kind === 'shelf' ? s : s.replace(/\//g, '__'));
      copyFileSync(ref.path, dest);
      files.push({ ref: s, kind: ref.kind, stored: basename(dest) });
    }
  }
  const json = join(dir, 'entity.json');
  writeFileSync(json, JSON.stringify({ format: 'cast-entity/1', kind: e.kind, name: e.name, agentId: e.agentId, status: e.status, components: e.components, files,
    log: db.prepare('SELECT component, action, detail, job, at FROM entity_log WHERE entity_id = ? ORDER BY id').all(id) }, null, 2));
  return { json, files };
}

export function importEntity(dir) {
  const doc = JSON.parse(readFileSync(join(dir, 'entity.json'), 'utf8'));
  if (doc.format !== 'cast-entity/1') throw new Error('not a cast entity export');
  for (const f of doc.files || []) {
    const src = join(dir, 'files', f.stored);
    if (!existsSync(src)) throw new Error(`export is missing ${f.stored}`);
    if (f.kind === 'shelf') {
      if (!/^[\w.-]{1,160}$/.test(f.ref)) throw new Error(`bad file name ${f.ref}`);
      const folder = /\.(mp4|webm|mov|mkv)$/i.test(f.ref) ? 'video' : 'media';
      mkdirSync(join(DATA_DIR, folder), { recursive: true });
      const dest = join(DATA_DIR, folder, f.ref);
      if (!existsSync(dest)) copyFileSync(src, dest);
    } else {
      if (f.ref.includes('..') || isAbsolute(f.ref)) throw new Error(`bad path ${f.ref}`);
      const dest = resolve(DATA_DIR, f.ref);
      if (!dest.startsWith(resolve(DATA_DIR) + sep)) throw new Error(`bad path ${f.ref}`);
      mkdirSync(dirname(dest), { recursive: true });
      if (!existsSync(dest)) copyFileSync(src, dest);
    }
  }
  const { id } = createEntity({ kind: doc.kind, name: doc.name, agentId: doc.agentId });
  for (const [name, data] of Object.entries(doc.components || {})) setComponent(id, name, data);
  if (STATUSES.includes(doc.status) && doc.status !== 'proposed') setStatus(id, doc.status);
  // replace the rows the rebuild just wrote with the original log (original action and time), then note the import
  if (Array.isArray(doc.log) && doc.log.length) db.prepare('DELETE FROM entity_log WHERE entity_id = ?').run(id);
  const ins = db.prepare('INSERT INTO entity_log (entity_id, component, action, detail, job, at) VALUES (?, ?, ?, ?, ?, ?)');
  for (const r of doc.log || []) ins.run(id, r.component ?? null, r.action, r.detail ?? null, r.job ?? null, Number(r.at) || Date.now());
  logEntity(id, { action: 'imported', detail: { files: (doc.files || []).length } });
  return { id };
}
