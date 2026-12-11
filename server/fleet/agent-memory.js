import { db } from '../db.js';
import { relevantMemories } from '../intelligence/memory-search-service.js';
import { isTaskEcho } from '../intelligence/memory-rank.js';
import { createHash } from 'node:crypto';

const now = () => Date.now();

// Memories are scoped by subject (the patient, customer or tenant a run is about) since 2026-12-07: before, every memory
// was keyed by agent only, and a new thread for patient B was shown patient A's name, DOB and diagnosis. The column holds
// a hash of the subject, never the name. Added in place (ALTER TABLE ADD COLUMN only changes the schema in SQLite: no
// table rewrite on the 2 GB live database), with an index for the scoped lookups.
let subjectReady = false;
export function ensureSubjectColumn() {
  if (subjectReady) return true;
  try {
    const cols = db.prepare('PRAGMA table_info(agent_memories)').all();
    if (!cols.length) return false;   // table not created yet (db-migrate runs first in the server)
    if (!cols.some(c => c.name === 'subject')) db.exec('ALTER TABLE agent_memories ADD COLUMN subject TEXT');
    // partial: only rows that have a subject are indexed, so building it on the live table writes next to nothing
    // (subject-less lookups keep using idx_agentmem_agent)
    db.exec('CREATE INDEX IF NOT EXISTS idx_agentmem_subject ON agent_memories(agent_id, subject, updated_at DESC) WHERE subject IS NOT NULL');
    subjectReady = true;
  } catch (e) { console.error('[agent-memory] subject column:', e.message); }
  return subjectReady;
}

/** The stored form of a subject: a short hash of the normalised name / id (null for none). */
export function subjectKey(subject) {
  if (subject == null || subject === '') return null;
  const raw = typeof subject === 'object' ? (subject.id ?? subject.name ?? '') : subject;
  const norm = String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
  if (!norm) return null;
  if (/^subj_[0-9a-f]{24}$/.test(norm)) return norm;   // already a key
  return 'subj_' + createHash('sha256').update(norm).digest('hex').slice(0, 24);
}

export function storeMemory(agentId, category, key, value, { confidence = 1.0, source = 'agent', subject = null } = {}) {
  const subj = subjectKey(subject);
  if (subj) ensureSubjectColumn();
  const existing = db.prepare(
    `SELECT id FROM agent_memories WHERE agent_id = ? AND key = ?`
  ).get(agentId, key);

  if (existing) {
    db.prepare(
      `UPDATE agent_memories SET value = ?, category = ?, confidence = ?, source = ?, access_count = access_count + 1, updated_at = ? WHERE id = ?`
    ).run(typeof value === 'string' ? value : JSON.stringify(value), category, confidence, source, now(), existing.id);
    return { stored: true, updated: true, id: existing.id };
  }

  const v = typeof value === 'string' ? value : JSON.stringify(value);
  const info = subj
    ? db.prepare(`INSERT INTO agent_memories (agent_id, category, key, value, confidence, source, access_count, verified_at, created_at, updated_at, subject)
       VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`).run(agentId, category, key, v, confidence, source, now(), now(), subj)
    : db.prepare(`INSERT INTO agent_memories (agent_id, category, key, value, confidence, source, access_count, verified_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`).run(agentId, category, key, v, confidence, source, now(), now());
  return { stored: true, updated: false, id: info.lastInsertRowid };
}

/** `touch: false` reads without counting an access: a person looking at an agent's memory (GET /api/fleet/memory/:id)
 *  is not the agent using it, and a GET must not write (audit 2026-12-07). */
export function recallMemories(agentId, { category, limit = 20, query, touch = true } = {}) {
  let sql = `SELECT * FROM agent_memories WHERE agent_id = ?`;
  const params = [agentId];

  if (category) {
    sql += ` AND category = ?`;
    params.push(category);
  }

  if (query) {
    sql += ` AND (key LIKE ? OR value LIKE ?)`;
    const q = `%${query}%`;
    params.push(q, q);
  }

  sql += ` ORDER BY updated_at DESC LIMIT ?`;
  params.push(Math.min(100, Math.max(1, limit)));

  const rows = db.prepare(sql).all(...params);
  // one statement for the whole batch, as buildPromptContext does (it was one UPDATE per row)
  if (touch && rows.length) db.prepare(`UPDATE agent_memories SET access_count = access_count + 1 WHERE id IN (${rows.map(() => '?').join(',')})`).run(...rows.map(r => r.id));
  return rows;
}

export function verifyMemory(id) {
  db.prepare(`UPDATE agent_memories SET verified_at = ? WHERE id = ?`).run(now(), id);
  return { verified: true, id };
}

export function forgetMemory(id) {
  const info = db.prepare(`DELETE FROM agent_memories WHERE id = ?`).run(id);
  return { forgotten: info.changes > 0 };
}

export function agentMemoryStats(agentId) {
  if (agentId) {
    const total = db.prepare(`SELECT COUNT(*) as count FROM agent_memories WHERE agent_id = ?`).get(agentId).count;
    const verified = db.prepare(`SELECT COUNT(*) as count FROM agent_memories WHERE agent_id = ? AND verified_at IS NOT NULL`).get(agentId).count;
    const categories = db.prepare(
      `SELECT category, COUNT(*) as count FROM agent_memories WHERE agent_id = ? GROUP BY category`
    ).all(agentId);
    const recent = db.prepare(
      `SELECT * FROM agent_memories WHERE agent_id = ? ORDER BY updated_at DESC LIMIT 5`
    ).all(agentId);
    return { agentId, total, verified, unverified: total - verified, categories, recent };
  }

  const total = db.prepare(`SELECT COUNT(*) as count FROM agent_memories`).get().count;
  const agents = db.prepare(
    `SELECT agent_id, COUNT(*) as count, MAX(updated_at) as lastActive FROM agent_memories GROUP BY agent_id ORDER BY lastActive DESC`
  ).all();
  return { total, agents };
}

/**
 * The memories an agent carries into a run. With the task in hand, up to six are the ones that are ABOUT the task
 * (keyword search over everything the agent ever stored, synchronous — a prompt never waits on a model) and the rest
 * are the newest. Without a task it is the ten newest, as before. The task's own echo (the line auto-stored when the
 * run began) is not counted as a memory of it.
 */
/**
 * An operator's or an experiment's override of the memory block for one agent: `mode` 'recent' is the block as it
 * was before task-relevant recall (the ten newest), 'relevant' the block as it is now; `maxId` hides memories stored
 * after a point, so two runs being compared read the same store. `null` removes the override.
 */
const contextOverride = new Map();
export function setMemoryContextMode(agentId, mode, { maxId = null } = {}) {
  if (!mode) { contextOverride.delete(agentId); return { agentId, mode: null }; }
  contextOverride.set(agentId, { mode: mode === 'recent' ? 'recent' : 'relevant', maxId: Number.isFinite(maxId) ? maxId : null });
  return { agentId, ...contextOverride.get(agentId) };
}

/**
 * Which memories a run may see. With a subject: that subject's memories, plus subject-less ones when `allowGeneral`.
 * Without one: subject-less memories only, so one patient's memories never reach a run that is not about them.
 * Before the column exists every memory is subject-less, which is what it was.
 */
function scopeOf({ subject = null, allowGeneral = true } = {}) {
  const key = subjectKey(subject);
  if (!ensureSubjectColumn()) return { sql: '', args: [], ok: () => true };
  if (!key) return { sql: ' AND subject IS NULL', args: [], ok: m => m.subject == null };
  return allowGeneral
    ? { sql: ' AND (subject = ? OR subject IS NULL)', args: [key], ok: m => m.subject == null || m.subject === key }
    : { sql: ' AND subject = ?', args: [key], ok: m => m.subject === key };
}

/** Categories that are an agent's inner state, not knowledge (server/affect/: feelings, somatic markers, bonds): kept
 *  in agent_memories but never written into the prompt's memory block. The affect prompt part says it in words. */
export const PROMPT_HIDDEN_CATEGORIES = ['affect', 'somatic'];
const HIDDEN_SQL = ` AND category NOT IN (${PROMPT_HIDDEN_CATEGORIES.map(c => `'${c}'`).join(', ')})`;
/** Categories kept out of the "most recent" part of the block only (still shown when relevant to the task): a burst of
 *  phone saves (server/phone/process.js pointers) must not push an agent's real memories out of its ten newest. */
export const RECENT_HIDDEN_CATEGORIES = ['phone_save'];
const RECENT_HIDDEN_SQL = ` AND category NOT IN (${RECENT_HIDDEN_CATEGORIES.map(c => `'${c}'`).join(', ')})`;

function pickContext(agentId, taskText, override = contextOverride.get(agentId), scope = {}) {
  const task = String(taskText || '').trim(), mode = override?.mode || 'relevant', maxId = override?.maxId ?? null;
  const sc = scopeOf(scope);
  const visible = m => (maxId == null || m.id <= maxId) && sc.ok(m) && !PROMPT_HIDDEN_CATEGORIES.includes(m.category);
  // how many task-relevant memories: 6, or what the run asks for (2..8; an agent's curiosity moves it, server/affect/dials.js)
  const want = Number.isInteger(scope.relevant) ? Math.max(2, Math.min(8, scope.relevant)) : 6;
  const relevant = task && mode === 'relevant' ? relevantMemories(agentId, task, { limit: 14 }).filter(m => visible(m) && !isTaskEcho(m, task)).slice(0, want) : [];
  const seen = new Set(relevant.map(m => m.id));
  const newest = db.prepare(`SELECT * FROM agent_memories WHERE agent_id = ?${sc.sql}${HIDDEN_SQL}${RECENT_HIDDEN_SQL}${maxId == null ? '' : ' AND id <= ?'} ORDER BY updated_at DESC LIMIT 10`).all(agentId, ...sc.args, ...(maxId == null ? [] : [maxId]));
  const recent = newest.filter(m => !seen.has(m.id)).slice(0, 10 - relevant.length);
  return { relevant, recent, mode };
}

/** What the block would hold, without touching anything: for experiments and for looking. */
export function memoryContextPreview(agentId, taskText, mode = null, { maxId = null } = {}) {
  const c = pickContext(agentId, taskText, mode ? { mode, maxId } : undefined);
  return { mode: c.mode, aboutTask: c.relevant.length, shown: c.relevant.length + c.recent.length, ids: [...c.relevant, ...c.recent].map(m => m.id) };
}

/** `scope`: the run's { subject, allowGeneral } (see scopeOf). */
export function buildPromptContext(agentId, taskText, scope = {}) {
  const { relevant, recent } = pickContext(agentId, taskText, undefined, scope);
  const memories = [...relevant, ...recent];
  // One statement, not one per memory: each separate write is its own disk flush (synchronous=FULL, ~49 ms here)
  // plus the FTS triggers, and ten of them held the main thread ~0.8 s on every agent prompt (profiled 2026-12-06).
  if (memories.length) db.prepare(`UPDATE agent_memories SET access_count = access_count + 1 WHERE id IN (${memories.map(() => '?').join(',')})`).run(...memories.map(m => m.id));
  if (memories.length === 0) return '';

  const line = m => `- [${m.category}] ${m.key}: ${String(m.value).slice(0, 300)}${m.verified_at ? ' [verified]' : ' [unverified]'}`;
  const body = relevant.length
    ? `About this task (${relevant.length}):\n${relevant.map(line).join('\n')}${recent.length ? `\nMost recent (${recent.length}):\n${recent.map(line).join('\n')}` : ''}`
    : memories.map(line).join('\n');
  return `\n--- Agent Memory (${memories.length} entries) ---\n${body}\n--- End Memory ---\n`;
}

/**
 * Remember a finished run's task and reply, under the run's subject. `storeResult: false` keeps the reply out (it was
 * built from untrusted tool output: mail, the web). The caller skips this entirely for `memory: off` agents.
 */
export function autoStoreFromCompletion(agentId, task, result, { subject = null, storeResult = true, detail = 'normal' } = {}) {
  if (!result || !task) return 0;
  let stored = 0;
  // `detail: 'more'` (an agent that wants to save, server/affect/dials.js): twice the excerpt; storeResult still decides
  const more = detail === 'more';

  const taskSlice = String(task).slice(0, more ? 400 : 200);
  storeMemory(agentId, 'interaction', `task:${Date.now()}`, taskSlice, { confidence: 1.0, source: 'auto', subject });
  stored++;

  const resultSlice = String(result).slice(0, more ? 1000 : 500);
  if (storeResult && resultSlice.length > 20) {
    storeMemory(agentId, 'outcome', `result:${Date.now()}`, resultSlice, { confidence: 0.8, source: 'auto', subject });
    stored++;
  }

  return stored;
}

export function installAgentMemoryRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  app.get('/api/fleet/memory/stats', route((req, res) => {
    res.json(agentMemoryStats(req.query.agentId || null));
  }));

  app.get('/api/fleet/memory/:agentId', route((req, res) => {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const memories = recallMemories(req.params.agentId, {
      category: req.query.category || undefined,
      query: req.query.q || undefined,
      limit,
      touch: false,
    });
    res.json({ memories, count: memories.length });
  }));

  app.post('/api/fleet/memory/:agentId', route((req, res) => {
    const { category, key, value, confidence } = req.body;
    if (!category || !key || value === undefined) return res.status(400).json({ error: 'category, key, and value required' });
    res.status(201).json(storeMemory(req.params.agentId, category, key, value, { confidence: confidence || 1.0, source: 'manual' }));
  }));

  app.post('/api/fleet/memory/verify/:id', route((req, res) => {
    res.json(verifyMemory(parseInt(req.params.id)));
  }));

  app.delete('/api/fleet/memory/:id', route((req, res) => {
    res.json(forgetMemory(parseInt(req.params.id)));
  }));
}
