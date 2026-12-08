/**
 * Owned routes — live store, decisions and strikes. The pure learning lives in owned-routes.js.
 *
 * Every finished top-level run whose whole job was one tool call that worked becomes an example. Examples give
 * exact routes (same wording, same tool, twice) and frames (two wordings that differ in one stretch). At the start of
 * a run the fleet asks routeFor(task): a hit replaces the model's FIRST reply with the owned tool call, which then
 * runs through the normal path (approvals, receipts, deadlines). Every decision is a row saying why. A routed run
 * that fails — the tool errors, the run errors, or the same words are asked again within minutes — is a strike;
 * two strikes retire the route.
 * Design: docs/superpowers/specs/2026-12-06-owned-routes-design.md
 */
import { Worker } from 'node:worker_threads';
import { db } from '../db.js';
import { publish } from './bus.js';
import { adoptedSkills, candidates as crystalCandidates, crystallizeOne, liveDeps, crystallizationStatus } from './route-crystallizer.js';
import { learnExact, learnFrames, induce, frameKey, frameText, bestMatch, taskKey, grounded, match, slotShape } from './owned-routes.js';
import { mergeCreativeSeeds } from './creative-route-seeds.js';

export const ASKED_AGAIN_MS = 10 * 60_000;
export const STRIKES_TO_RETIRE = 2;
export const NEVER_ROUTE = new Set(['tools.search', 'tools.load', 'perspective_shift', 'agent_remember', 'agent_recall', 'memory_search', 'cognition_process', 'intelligence_cycle', 'delegate_to_agent', 'swarm_initiate', 'arena_challenge']);

const now = () => Date.now();
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const state = { exact: new Map(), frames: [], skills: new Map(), loadedAt: 0, examples: 0, enabled: process.env.OWNED_ROUTES !== '0', crystallizing: null };
const loadSkills = () => { try { state.skills = adoptedSkills(); } catch (e) { console.error('[owned-routes] adopted skills:', e.message); } };

function ensureTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS route_examples (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT UNIQUE, task TEXT NOT NULL, task_key TEXT NOT NULL,
      tool TEXT NOT NULL, args TEXT, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_route_examples_tool ON route_examples(tool);
    CREATE INDEX IF NOT EXISTS idx_route_examples_key ON route_examples(task_key);
    CREATE TABLE IF NOT EXISTS route_decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT, task TEXT, task_key TEXT,
      decision TEXT NOT NULL, kind TEXT, route_key TEXT, tool TEXT, args TEXT, why TEXT, outcome TEXT, created_at INTEGER NOT NULL, settled_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_route_decisions_created ON route_decisions(created_at);
    CREATE INDEX IF NOT EXISTS idx_route_decisions_run ON route_decisions(run_id);
    CREATE TABLE IF NOT EXISTS route_retired (route_key TEXT PRIMARY KEY, reason TEXT, strikes INTEGER, retired_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS route_state (key TEXT PRIMARY KEY, value INTEGER);
  `);
}
try { ensureTables(); } catch (e) { console.error('[owned-routes] table setup failed:', e.message); }
try { if (!db.prepare('PRAGMA table_info(route_decisions)').all().some(c => c.name === 'thread_id')) db.exec('ALTER TABLE route_decisions ADD COLUMN thread_id TEXT'); }
catch (e) { console.error('[owned-routes] thread column:', e.message); }

/** Every per-run lookup here is by messages.run_id, which had no index: one full scan of messages per run. */
export function ensureRunIndex(database = db) {
  try { database.exec('CREATE INDEX IF NOT EXISTS idx_msg_run ON messages(run_id, role)'); return true; }
  catch (e) { console.error('[owned-routes] run index:', e.message); return false; }
}

/** A tool result that did not do the job: an error, or it found nothing (found:false, ok:false, an empty result list). */
export function resultFailed(content) {
  const text = String(content || '');
  if (/"error"\s*:/.test(text.slice(0, 400))) return 'tool_error';
  const r = parse(text, null);
  const v = r && typeof r === 'object' && 'result' in r ? r.result : r;
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    if (v.found === false || v.ok === false) return 'empty';
    for (const k of ['results', 'matches', 'items', 'hits']) if (Array.isArray(v[k]) && v[k].length === 0) return 'empty';
  }
  if (Array.isArray(v) && v.length === 0) return 'empty';
  return null;
}

/** The reply a crystallized skill gives by itself: its answer, said plainly, with where it came from. Null if unusable. */
export function skillReply(toolName, content) {
  if (resultFailed(content)) return null;
  const r = parse(content, null);
  let v = r && typeof r === 'object' && 'result' in r ? r.result : r;
  if (v && typeof v === 'object' && v.output && typeof v.output === 'object') v = v.output; // invokeSkill: {skill, output, ms}
  const answer = v && typeof v === 'object' && 'result' in v ? v.result : v;
  if (answer == null || (typeof answer === 'object' && !Array.isArray(answer))) return null;
  return `${Array.isArray(answer) ? answer.join(', ') : answer}

(Answered by Chandra's own skill ${toolName}, proved against past answers; no model was used.)`;
}

const emit = (data) => { try { publish('system.routes', 'owned-routes', data); } catch (e) { console.error('[owned-routes] bus:', e.message); } };
const retired = () => new Set(db.prepare('SELECT route_key FROM route_retired').all().map(r => r.route_key));
const exampleRows = () => db.prepare('SELECT run_id AS run, task, tool, args FROM route_examples ORDER BY id').all().map(r => ({ ...r, args: parse(r.args, {}) }));

/**
 * Copy decisive runs from history into route_examples (once; the UNIQUE run_id makes it idempotent).
 * Decisive = top-level run, done, exactly one tool call in the whole run, its result not an error.
 */
export function backfillExamples(database = db) {
  ensureRunIndex(database);
  // one pass over messages, grouped (a per-run COUNT subquery scanned the whole table once per run and froze the server)
  // watermark: each boot looks only at messages newer than the last pass (re-scanning the whole live store took 3.9 s
  // on the main thread even when nothing was new). recordExample re-counts a run's tool messages through the index.
  const since = database.prepare("SELECT value FROM route_state WHERE key = 'backfill_msg_id'").get()?.value
    // a store filled before the watermark existed starts from its newest example (an indexed lookup), not from zero
    ?? database.prepare('SELECT MAX(m.id) m FROM route_examples e JOIN messages m ON m.run_id = e.run_id').get()?.m ?? 0;
  const top = database.prepare('SELECT MAX(id) m FROM messages').get()?.m || 0;
  const have = new Set(database.prepare('SELECT run_id FROM route_examples').all().map(r => r.run_id));
  const rows = database.prepare(`
    SELECT DISTINCT m.run_id AS id FROM messages m JOIN runs r ON r.id = m.run_id
      WHERE m.id > ? AND m.id <= ? AND m.role = 'tool' AND r.status = 'done'`).all(since, top).filter(r => !have.has(r.id));
  let added = 0;
  const tx = database.transaction(() => {
    for (const r of rows) if (recordExample(r.id, { database })) added++;
    database.prepare("INSERT INTO route_state (key, value) VALUES ('backfill_msg_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(top);
  });
  tx();
  return added;
}

/** If this finished run was decisive, store it as an example. Returns true when stored. */
export function recordExample(runId, { database = db, fanout = false } = {}) {
  if (fanout) return false;
  try {
    const run = database.prepare('SELECT id, thread_id, status FROM runs WHERE id = ?').get(runId);
    if (!run || run.status !== 'done') return false;
    const tools = database.prepare("SELECT content, name FROM messages WHERE run_id = ? AND role = 'tool'").all(runId);
    if (tools.length !== 1 || resultFailed(tools[0].content)) return false; // found nothing is not something to own
    const call = database.prepare("SELECT id, tool_calls FROM messages WHERE run_id = ? AND role = 'assistant' AND tool_calls IS NOT NULL ORDER BY id LIMIT 1").get(runId);
    const calls = parse(call?.tool_calls, []);
    if (calls.length !== 1) return false;
    const task = database.prepare("SELECT content FROM messages WHERE thread_id = ? AND role = 'user' AND id < ? ORDER BY id DESC LIMIT 1").get(run.thread_id, call.id)?.content;
    if (!task || typeof task !== 'string') return false;
    let args = calls[0].function?.arguments; if (typeof args === 'string') args = parse(args, {});
    const tool = calls[0].function?.name;
    if (!tool || NEVER_ROUTE.has(tool) || !args || typeof args !== 'object') return false;
    const info = database.prepare('INSERT OR IGNORE INTO route_examples (run_id, task, task_key, tool, args, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(runId, task.slice(0, 4000), taskKey(task), tool, JSON.stringify(args), now());
    if (info.changes && database === db) learnIncrementally({ run: runId, task, tool, args });
    return info.changes > 0;
  } catch (e) { console.error('[owned-routes] recordExample:', e.message); return false; }
}

/** Rebuild every exact route and frame from the stored examples. */
export function relearn() {
  const examples = exampleRows();
  const gone = retired();
  state.exact = new Map(learnExact(examples).filter(e => !NEVER_ROUTE.has(e.tool)).map(e => [e.key, { ...e, routeKey: `exact|${e.tool}|${e.key}` }]).filter(([, e]) => !gone.has(e.routeKey)));
  const learned = learnFrames(examples).filter(f => !NEVER_ROUTE.has(f.tool) && !gone.has(`frame|${f.key}`)).map(f => ({ ...f, routeKey: `frame|${f.key}` }));
  // unit-proved creative frames (world map / map.find_place) fill gaps until live examples exist — never fake crystallizations
  const { frames, added } = mergeCreativeSeeds(learned.filter(f => !gone.has(f.routeKey)));
  state.frames = frames.filter(f => !gone.has(f.routeKey));
  state.loadedAt = now(); state.examples = examples.length; loadSkills();
  return { exact: state.exact.size, frames: state.frames.length, examples: examples.length, creativeSeeds: added.length };
}

/** relearn() off the main thread: the pairwise frame search takes seconds on the real store. Single-flight. */
let relearning = null;
export function relearnAsync() {
  if (relearning) return relearning;
  const examples = exampleRows(), gone = [...retired()];
  relearning = new Promise((resolve, reject) => {
    const w = new Worker(new URL('./owned-routes-worker.js', import.meta.url), { workerData: { examples } });
    w.once('message', (m) => {
      if (m.error) return reject(new Error(m.error));
      const g = new Set(gone);
      state.exact = new Map(m.exact.filter(e => !NEVER_ROUTE.has(e.tool)).map(e => [e.key, { ...e, routeKey: `exact|${e.tool}|${e.key}` }]).filter(([, e]) => !g.has(e.routeKey)));
      const learned = m.frames.filter(f => !NEVER_ROUTE.has(f.tool) && !g.has(`frame|${f.key}`)).map(f => ({ ...f, routeKey: `frame|${f.key}` }));
      const { frames, added } = mergeCreativeSeeds(learned.filter(f => !g.has(f.routeKey)));
      state.frames = frames.filter(f => !g.has(f.routeKey));
      state.loadedAt = now(); state.examples = examples.length; loadSkills();
      resolve({ exact: state.exact.size, frames: state.frames.length, examples: examples.length, creativeSeeds: added.length, ms: m.ms });
    });
    w.once('error', reject);
    w.once('exit', (code) => { if (code) reject(new Error(`route worker exited ${code}`)); });
  }).finally(() => { relearning = null; });
  return relearning;
}

function learnIncrementally(e) {
  if (!state.loadedAt) return;
  const k = taskKey(e.task);
  const same = db.prepare('SELECT run_id AS run, task, tool, args FROM route_examples WHERE task_key = ? ORDER BY id').all(k).map(r => ({ ...r, args: parse(r.args, {}) }));
  const [ex] = learnExact(same);
  const gone = retired();
  if (ex && !NEVER_ROUTE.has(ex.tool) && !gone.has(`exact|${ex.tool}|${ex.key}`)) state.exact.set(ex.key, { ...ex, routeKey: `exact|${ex.tool}|${ex.key}` });
  const peers = db.prepare('SELECT run_id AS run, task, tool, args FROM route_examples WHERE tool = ? ORDER BY id DESC LIMIT 200').all(e.tool).map(r => ({ ...r, args: parse(r.args, {}) }));
  const have = new Map(state.frames.map(f => [f.key, f]));
  for (const p of peers) {
    const f = induce(p, e); if (!f) continue;
    const key = frameKey(f);
    if (gone.has(`frame|${key}`)) continue;
    const slots = [match(f, p.task)?.slot, match(f, e.task)?.slot].filter(Boolean);
    const existing = have.get(key);
    if (existing?.seeded) {
      // live examples supersede unit-proved seed provenance for the same frame key
      const slotSet = new Set([...(existing.slots || []), ...slots].map(s => String(s).toLowerCase()));
      existing.support = Math.max(existing.support || 0, slotSet.size);
      existing.slots = [...new Set([...(existing.slots || []), ...slots])].slice(0, 20);
      existing.shape = slotShape(existing.slots);
      existing.runs = [...new Set([...(existing.runs || []).filter(r => !String(r).startsWith('seed:')), p.run, e.run].filter(Boolean))];
      existing.seeded = false;
      existing.evidence = 'learned';
      delete existing.seedId;
      delete existing.seedNote;
      emit({ action: 'frame_promoted', tool: f.tool, frame: frameText(f), from: 'unit_proved' });
      continue;
    }
    if (have.has(key)) continue;
    const row = { ...f, key, support: 2, slots, shape: slotShape(slots), runs: [p.run, e.run], routeKey: `frame|${key}`, evidence: 'learned' };
    have.set(key, row);
    state.frames.push(row);
    emit({ action: 'frame_learned', tool: f.tool, frame: frameText(f) });
  }
}

/**
 * The owned call for a task, or null. Never throws. `permitted` (tool names) limits it to tools this agent may use.
 * Returns { kind, routeKey, tool, args, why }.
 */
export function routeFor(task, { permitted } = {}) {
  if (!state.enabled || typeof task !== 'string' || !task.trim()) return null;
  try {
    if (!state.loadedAt) return null; // still loading (startOwnedRoutes): never learn on a run's path
    const allowed = (tool) => !permitted || permitted.has(tool);
    // a frame whose calculation was crystallized into a skill goes to the skill first — it outranks an exact route that
    // still points at the model (measured: "What is 17 times 23?" kept going to 'reason' after the skill was adopted)
    const sm = bestMatch(state.frames.filter(f => state.skills.has(f.key)), task);
    if (sm) {
      const sk = state.skills.get(sm.frame.key);
      const routeKey = `skill|${sm.frame.key}`;
      if (allowed(sk.skill) && !retired().has(routeKey)) return { kind: 'skill', routeKey, tool: sk.skill, args: { text: sm.slot }, why: `fits "${frameText(sm.frame)}"; crystallized into ${sk.skill} (evidence ${sk.tier}); slot = "${sm.slot}"` };
    }
    const ex = state.exact.get(taskKey(task));
    if (ex && allowed(ex.tool)) return { kind: 'exact', routeKey: ex.routeKey, tool: ex.tool, args: ex.args, why: `the same words were answered by ${ex.tool} ${ex.support} times` };
    const m = bestMatch(state.frames.filter(f => allowed(f.tool)), task);
    if (m && grounded(m.args, task)) {
      const evidence = m.frame.seeded || m.frame.evidence === 'unit_proved'
        ? `unit-proved seed (${m.frame.seedId || 'creative'}); not live-learned`
        : `learned from ${m.frame.support} different values`;
      return { kind: 'frame', routeKey: m.frame.routeKey, tool: m.tool, args: m.args, why: `fits "${frameText(m.frame)}" (${evidence}); slot = "${m.slot}"` };
    }
    return null;
  } catch (e) { console.error('[owned-routes] routeFor:', e.message); return null; }
}

/** Record a decision; when the same words were routed minutes ago and are asked again, strike that route. */
export function recordDecision({ runId, agentId, threadId = null, task, decision, route, why }) {
  try {
    const key = taskKey(task || '');
    // a person asking the same words again in the same conversation soon after a routed answer was not satisfied.
    // Only the same thread counts: the swarm trial asked its list every round in new threads and retired two good routes.
    const recent = threadId && db.prepare(`SELECT id, route_key FROM route_decisions WHERE task_key = ? AND thread_id = ? AND decision = 'routed' AND outcome = 'ok' AND created_at > ? ORDER BY id DESC LIMIT 1`).get(key, threadId, now() - ASKED_AGAIN_MS);
    if (recent) strike(recent.id, recent.route_key, 'asked_again');
    db.prepare(`INSERT INTO route_decisions (run_id, agent_id, thread_id, task, task_key, decision, kind, route_key, tool, args, why, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(runId, agentId || null, threadId, String(task || '').slice(0, 1000), key, decision, route?.kind || null, route?.routeKey || null, route?.tool || null, route ? JSON.stringify(route.args) : null, why || route?.why || null, now());
    if (decision === 'routed') emit({ action: 'routed', runId, tool: route.tool, kind: route.kind, why: route.why });
  } catch (e) { console.error('[owned-routes] recordDecision:', e.message); }
}

function strike(decisionId, routeKey, outcome) {
  db.prepare('UPDATE route_decisions SET outcome = ?, settled_at = ? WHERE id = ?').run(outcome, now(), decisionId);
  const strikes = db.prepare(`SELECT COUNT(*) c FROM route_decisions WHERE route_key = ? AND outcome IN ('tool_error', 'run_error', 'asked_again', 'empty')`).get(routeKey).c;
  emit({ action: 'route_strike', routeKey, outcome, strikes });
  if (strikes >= STRIKES_TO_RETIRE) {
    db.prepare('INSERT OR IGNORE INTO route_retired (route_key, reason, strikes, retired_at) VALUES (?, ?, ?, ?)').run(routeKey, outcome, strikes, now());
    for (const [k, e] of state.exact) if (e.routeKey === routeKey) state.exact.delete(k);
    state.frames = state.frames.filter(f => f.routeKey !== routeKey);
    emit({ action: 'route_retired', routeKey, reason: outcome, strikes });
  }
}

/** A crystallized skill that refused for a capability limit (skill-forge: an integer past 2^53 is not exact), not a fault. */
export const skillLimit = content => /"limit"\s*:\s*"unsafe_integer"/.test(String(content || '')) || /integer beyond 2\^53/.test(String(content || ''));

/** Called when a run ends: settles a routed decision (ok or a strike) and learns from decisive runs. */
export function settleRun(runId, { status, fanout = false } = {}) {
  try {
    const d = db.prepare(`SELECT id, route_key, kind FROM route_decisions WHERE run_id = ? AND decision = 'routed' AND outcome IS NULL`).get(runId);
    if (d) {
      const res = db.prepare("SELECT content FROM messages WHERE run_id = ? AND role = 'tool' ORDER BY id LIMIT 1").get(runId)?.content;
      const failed = res == null ? null : resultFailed(res);
      // what counts against a route is what the route did: its tool call. A run that died afterwards (no machine free
      // to write the reply) is not the route's fault. A frame that found nothing is right about the words, short of data.
      // A skill that refused a result it could not give exactly (an integer past 2^53) hit a limit of what it can do; the
      // model answered that run instead (runtime.js). Not a strike: two such questions would otherwise retire a route
      // that is right for every smaller number (multiplication, 2026-12-07).
      const outcome = res == null ? 'run_error' : (d.kind === 'skill' && failed && skillLimit(res)) ? 'skill_limit' : failed === 'tool_error' ? 'tool_error' : failed === 'empty' ? (d.kind === 'exact' ? 'empty' : 'empty_value') : status !== 'done' ? 'reply_failed' : 'ok';
      if (['ok', 'empty_value', 'reply_failed', 'skill_limit'].includes(outcome)) db.prepare('UPDATE route_decisions SET outcome = ?, settled_at = ? WHERE id = ?').run(outcome, now(), d.id);
      else strike(d.id, d.route_key, outcome);
    }
    if (status === 'done') recordExample(runId, { fanout });
  } catch (e) { console.error('[owned-routes] settleRun:', e.message); }
}

export function routesStatus({ limit = 30 } = {}) {
  const q = (sql, ...a) => db.prepare(sql).all(...a);
  const since = now() - 24 * 3600_000;
  return {
    enabled: state.enabled,
    loaded: !!state.loadedAt,
    examples: state.examples,
    owned: {
      exact: [...state.exact.values()].map(e => ({ tool: e.tool, words: e.key.slice(0, 120), support: e.support })),
      frames: state.frames.map(f => ({
        tool: f.tool, frame: frameText(f), support: f.support,
        seeded: !!f.seeded, evidence: f.evidence || (f.seeded ? 'unit_proved' : 'learned'),
      })),
    },
    last24h: q(`SELECT decision, outcome, COUNT(*) n FROM route_decisions WHERE created_at > ? GROUP BY decision, outcome`, since),
    skills: [...state.skills.entries()].map(([k, v]) => ({ frame: state.frames.find(f => f.key === k) ? frameText(state.frames.find(f => f.key === k)) : k, ...v })),
    crystallizations: crystallizationStatus(),
    retired: q('SELECT route_key, reason, strikes, retired_at FROM route_retired ORDER BY retired_at DESC LIMIT 20'),
    recent: q('SELECT run_id, agent_id, decision, kind, tool, args, why, outcome, substr(task, 1, 160) AS task, created_at FROM route_decisions ORDER BY id DESC LIMIT ?', limit)
      .map(r => ({ ...r, args: parse(r.args, null) })),
  };
}

/**
 * Turn one `reason` route with enough proved answers into a skill (route-crystallizer.js). Single-flight; at most one
 * candidate per call. deps for tests.
 */
export async function crystallizeCycle({ deps } = {}) {
  if (!state.loadedAt) return { skipped: 'routes not loaded' };
  if (state.crystallizing) return { skipped: 'already crystallizing' };
  const c = crystalCandidates(state.frames)[0];
  if (!c) return { skipped: 'no reason route has enough proved answers yet' };
  state.crystallizing = crystallizeOne(c, deps || await liveDeps());
  try { const r = await state.crystallizing; loadSkills(); return r; } finally { state.crystallizing = null; }
}

/** Load the store a minute after start (from history once), so boot is not slowed. */
export function startOwnedRoutes() {
  if (!state.enabled) return { on: false, why: 'OWNED_ROUTES=0' };
  const t = setTimeout(async () => {
    try {
      const t0 = now(); const added = backfillExamples(); const backfillMs = now() - t0;
      const r = await relearnAsync();
      const iv = setInterval(() => { crystallizeCycle().then(r => { if (!r.skipped) console.log(`route crystallizer: ${r.status} ${r.frame} ${r.skill || ''} ${r.reason || ''}`); }).catch(e => console.error('[owned-routes] crystallize:', e.message)); }, 30 * 60_000);
      iv.unref?.();
      console.log(`owned routes: ${r.exact} exact, ${r.frames} frames from ${r.examples} examples (${added} added from history in ${backfillMs} ms; learned in a worker in ${r.ms} ms)`);
    } catch (e) { console.error('[owned-routes] start:', e.message); }
  }, 60_000);
  t.unref?.();
  return { on: true };
}

export function createRoutesTools() {
  return [{
    name: 'routes.status',
    group: 'skill',
    risk: 'safe',
    description: 'What Chandra owns and how it decided: requests it can answer by a learned tool call with no model, every routing decision with its reason, and routes retired after failing. Use it to see why a request was or was not routed.',
    parameters: { type: 'object', properties: { limit: { type: 'number', description: 'recent decisions to list (default 20)' } } },
    execute: async ({ args } = {}) => routesStatus({ limit: Math.min(100, Math.max(1, Number(args?.limit) || 20)) }),
  }];
}

export function installRoutesRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  app.get('/api/routes', route((req, res) => res.json(routesStatus({ limit: Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 30)) }))));
  app.post('/api/routes/relearn', route(async (req, res) => res.json(await relearnAsync())));
  app.post('/api/routes/crystallize', route(async (req, res) => res.json(await crystallizeCycle())));
  app.post('/api/routes/test', route((req, res) => {
    const task = String(req.body?.task || '');
    if (!task) return res.status(400).json({ error: 'task (string) is required' });
    res.json({ task, route: routeFor(task) });
  }));
}

export { match };
/** For tests: the live frames. */
export const __frames = () => state.frames;
