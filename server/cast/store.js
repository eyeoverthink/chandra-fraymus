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

/** Strip leading/trailing '-' in linear time (CodeQL js/polynomial-redos: /^-+|-+$/ is quadratic on long dash runs). */
const trimDashes = s => { let a = 0, b = s.length; while (a < b && s[a] === '-') a++; while (b > a && s[b - 1] === '-') b--; return s.slice(a, b); };
const slug = s => trimDashes(String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')).slice(0, 60) || 'unnamed';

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

// A string refers to a file when it is a shelf name, or a path under data/cast/ that exists.
// (Only data/cast/ — that is the only path an import accepts back.)
const CAST_PATH = /^cast\/[\w.-]{1,160}(\/[\w.-]{1,160}){0,4}$/;
const SAFE_NAME = /^[\w.-]{1,160}$/;
function fileRef(s) {
  try { return { kind: 'shelf', path: shelfFile(s) }; } catch { /* not a shelf name */ }
  if (CAST_PATH.test(s) && !s.split('/').includes('..') && !s.split('/').includes('.')) {
    const p = resolve(DATA_DIR, s);
    if (p.startsWith(resolve(DATA_DIR, 'cast') + sep) && existsSync(p) && statSync(p).isFile()) return { kind: 'path', path: p };
  }
  return null;
}

const httpError = (status, message) => Object.assign(new Error(message), { status });
const tableExists = name => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
function seriesCastRow(castId) {
  if (!castId || !tableExists('series_cast')) return null;
  return db.prepare('SELECT * FROM series_cast WHERE id = ?').get(String(castId)) || null;
}

/** Write the person to `dir`: entity.json, their files, their series cast entry and its LoRA. */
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
  // the series cast entry (look answers, views, LoRA record, face references) and the trained LoRA file
  const castRow = seriesCastRow(e.components?.look?.cast);
  if (castRow) {
    let lora = null;
    try { lora = castRow.lora ? JSON.parse(castRow.lora) : null; } catch (err) { console.error(`cast export: bad lora JSON on ${castRow.id}: ${err.message}`); }
    const loraFile = lora?.token ? `${lora.token}.safetensors` : null;
    if (loraFile && SAFE_NAME.test(loraFile) && existsSync(join(DATA_DIR, 'loras', loraFile))) {
      const stored = `lora__${loraFile}`;
      copyFileSync(join(DATA_DIR, 'loras', loraFile), join(dir, 'files', stored));
      files.push({ ref: loraFile, kind: 'lora', stored });
    }
  }
  const v = e.components?.voice;
  // VoiceStudio keeps the profile itself; recreating it on import is not done yet, so the export says what it would need
  const voiceProfile = v?.name ? { name: v.name, seed: v.seed ?? null, sample: v.sample || null, needsRecreate: true } : null;
  const json = join(dir, 'entity.json');
  writeFileSync(json, JSON.stringify({ format: 'cast-entity/1', kind: e.kind, name: e.name, agentId: e.agentId, status: e.status, components: e.components, files,
    seriesCast: castRow, voiceProfile,
    log: db.prepare('SELECT component, action, detail, job, at FROM entity_log WHERE entity_id = ? ORDER BY id').all(id) }, null, 2));
  return { dir, json, files, seriesCast: castRow ? castRow.id : null, voiceProfile };
}

/** Where an export's file goes back to, or an error naming what is wrong. Nothing is touched. */
function importTarget(dir, f) {
  if (!f || typeof f !== 'object') throw httpError(400, 'a file entry is not an object');
  const { stored, ref, kind } = f;
  if (typeof stored !== 'string' || stored !== basename(stored) || !SAFE_NAME.test(stored) || stored === '.' || stored === '..') throw httpError(400, `bad stored file name ${String(stored)}`);
  if (typeof ref !== 'string') throw httpError(400, `bad file reference for ${stored}`);
  const src = join(dir, 'files', stored);
  if (!existsSync(src)) throw httpError(400, `export is missing ${stored}`);
  if (kind === 'shelf') {
    if (!SAFE_NAME.test(ref) || ref === '.' || ref === '..') throw httpError(400, `bad file name ${ref}`);
    const folder = /\.(mp4|webm|mov|mkv)$/i.test(ref) ? 'video' : 'media';
    return { src, dest: join(DATA_DIR, folder, ref) };
  }
  if (kind === 'lora') {
    if (!SAFE_NAME.test(ref) || !/\.safetensors$/i.test(ref)) throw httpError(400, `bad LoRA name ${ref}`);
    return { src, dest: join(DATA_DIR, 'loras', ref) };
  }
  if (kind === 'path') {
    const parts = ref.split('/');
    if (!CAST_PATH.test(ref) || parts.includes('..') || parts.includes('.') || isAbsolute(ref)) throw httpError(400, `bad path ${ref}; only files under cast/ come back`);
    const dest = resolve(DATA_DIR, ref);
    if (!dest.startsWith(resolve(DATA_DIR, 'cast') + sep)) throw httpError(400, `bad path ${ref}`);
    return { src, dest };
  }
  throw httpError(400, `unknown file kind ${String(kind)}`);
}

/**
 * Bring an exported person back. Everything is checked before any file is copied or any row written; the rows go in
 * one transaction. The series cast entry comes back under its own id (409 if that id is taken).
 */
export function importEntity(dir) {
  let doc;
  try { doc = JSON.parse(readFileSync(join(dir, 'entity.json'), 'utf8')); }
  catch (err) { throw httpError(400, `cannot read the export: ${err.message}`); }
  if (doc.format !== 'cast-entity/1') throw httpError(400, 'not a cast entity export');
  if (!doc.name || !String(doc.name).trim()) throw httpError(400, 'the export has no name');
  const comps = doc.components || {};
  if (typeof comps !== 'object' || Array.isArray(comps)) throw httpError(400, 'components must be an object');
  for (const name of Object.keys(comps)) if (!COMPONENTS.includes(name)) throw httpError(400, `unknown component ${name}`);
  if (doc.status != null && !STATUSES.includes(doc.status)) throw httpError(400, `unknown status ${doc.status}`);
  if (!Array.isArray(doc.files || [])) throw httpError(400, 'files must be a list');
  const targets = (doc.files || []).map(f => importTarget(dir, f));
  const sc = doc.seriesCast;
  if (sc != null) {
    if (typeof sc !== 'object' || typeof sc.id !== 'string' || !sc.id) throw httpError(400, 'bad series cast entry');
    if (!tableExists('series_cast')) throw httpError(400, 'this install has no series cast table to put the entry back into');
    if (seriesCastRow(sc.id)) throw httpError(409, `series cast entry ${sc.id} already exists`);
  }
  // all checked: copy files (never over an existing one), then write the rows together
  for (const t of targets) {
    mkdirSync(dirname(t.dest), { recursive: true });
    if (!existsSync(t.dest)) copyFileSync(t.src, t.dest);
  }
  return db.transaction(() => {
    const { id } = createEntity({ kind: doc.kind || 'person', name: doc.name, agentId: doc.agentId ?? null });
    for (const [name, data] of Object.entries(comps)) setComponent(id, name, data);
    if (doc.status && doc.status !== 'proposed') setStatus(id, doc.status);
    // replace the rows the rebuild just wrote with the original log (original action and time), then note the import
    if (Array.isArray(doc.log) && doc.log.length) db.prepare('DELETE FROM entity_log WHERE entity_id = ?').run(id);
    const ins = db.prepare('INSERT INTO entity_log (entity_id, component, action, detail, job, at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const r of Array.isArray(doc.log) ? doc.log : []) ins.run(id, r.component ?? null, String(r.action || 'unknown'), r.detail ?? null, r.job ?? null, Number(r.at) || Date.now());
    if (sc) {
      const cols = db.prepare('PRAGMA table_info(series_cast)').all().map(c => c.name).filter(c => Object.prototype.hasOwnProperty.call(sc, c));
      db.prepare(`INSERT INTO series_cast (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => sc[c]));
    }
    logEntity(id, { action: 'imported', detail: { files: targets.length, seriesCast: sc ? sc.id : null, voiceProfile: doc.voiceProfile || null } });
    return { id, seriesCast: sc ? sc.id : null, voiceProfile: doc.voiceProfile || null };
  })();
}
