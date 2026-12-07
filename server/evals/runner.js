/**
 * Shared eval harness core (R1-01). A suite is a list of scenarios plus a `runOne(scenario, { rng, seed })` that
 * returns that scenario's grade (plain numbers / 0-1 flags / null when the measure does not apply). Everything is
 * seeded: each scenario gets its own generator derived from (seed, scenario id), so a result reproduces from the seed
 * whatever order the scenarios run in. Rates carry 95% Wilson intervals, means a normal-approximation interval.
 *
 * Runs are kept in `eval_runs` (createEvalStore); each saved run is gated against the previous finished run of the same
 * suite, system and seed (the memory_bench_runs pattern): `lost` = items that passed before and fail now, `drops` =
 * metrics that moved the wrong way by more than the tolerance. Paired system comparisons use signFlipP.
 */
import { createHash, randomUUID } from 'node:crypto';
import { signFlipP } from '../intelligence/memory-rank.js';

/** xorshift-style 32-bit generator (mulberry32); returns floats in [0, 1). */
export function seededRng(seed) {
  let a = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A stable 32-bit number from any strings/numbers (FNV-1a over their joined text). */
export function hashSeed(...parts) {
  let h = 0x811c9dc5;
  for (const ch of parts.map(String).join('|')) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

const r4 = x => (x == null || Number.isNaN(x) ? null : +x.toFixed(4));

/** Wilson score interval for k successes in n trials (z = 1.96 → 95%). rate is null when n = 0. */
export function wilson(k, n, z = 1.96) {
  if (!n) return { k: 0, n: 0, rate: null, lo: null, hi: null };
  const p = k / n, z2 = z * z, den = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / den, half = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / den;
  return { k, n, rate: r4(p), lo: r4(Math.max(0, centre - half)), hi: r4(Math.min(1, centre + half)) };
}

/** Mean with a 95% normal-approximation interval. */
export function meanCi(values, z = 1.96) {
  const v = values.filter(x => typeof x === 'number' && Number.isFinite(x));
  if (!v.length) return { n: 0, mean: null, lo: null, hi: null };
  const mean = v.reduce((s, x) => s + x, 0) / v.length;
  const sd = v.length > 1 ? Math.sqrt(v.reduce((s, x) => s + (x - mean) ** 2, 0) / (v.length - 1)) : 0;
  const half = z * sd / Math.sqrt(v.length);
  return { n: v.length, mean: r4(mean), lo: r4(mean - half), hi: r4(mean + half) };
}

/**
 * metrics: [{ name, value: item => 0|1|null }] (a rate; null = not counted) or { name, type: 'mean', value: item => number|null }.
 */
export function summarizeItems(items, metrics) {
  const out = {};
  for (const m of metrics) {
    const vals = items.map(i => { try { return m.value(i); } catch { return null; } }).filter(v => v != null && !Number.isNaN(v));
    if (m.type === 'mean') out[m.name] = meanCi(vals);
    else out[m.name] = wilson(vals.filter(v => Number(v) > 0).length, vals.length);
  }
  return out;
}

/**
 * Run a suite. `runOne` errors are recorded on the item (error: message), never thrown. Returns the whole run object
 * (no timestamps inside items or metrics, so two runs with one seed compare equal).
 */
export async function runSuite({ suite, system, seed = 1, scenarios, runOne, metrics, slices = ['kind'], key = null, higherIsBetter = {}, concurrency = 1 }) {
  const t0 = Date.now();
  const items = new Array(scenarios.length);
  let next = 0;
  const worker = async () => {
    while (next < scenarios.length) {
      const idx = next++, s = scenarios[idx];
      const rng = seededRng(hashSeed(seed, s.id));
      let grade;
      try { grade = await runOne(s, { rng, seed }); } catch (e) { grade = { error: String(e?.message || e).slice(0, 300) }; }
      items[idx] = { id: s.id, kind: s.kind ?? null, ...(s.lang ? { lang: s.lang } : {}), ...grade };
      // let the event loop breathe between scenarios: a stand-in model resolves on microtasks only, and a run inside
      // the server must not hold every request until it ends
      await new Promise(r => setImmediate(r));
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(8, concurrency)) }, worker));
  const bySlice = {};
  for (const sl of slices) {
    const groups = {};
    for (const it of items) { const g = it[sl] ?? '(none)'; (groups[g] ||= []).push(it); }
    bySlice[sl] = Object.fromEntries(Object.entries(groups).map(([g, its]) => [g, summarizeItems(its, metrics)]));
  }
  return {
    suite, system, seed, n: items.length, digest: createHash('sha256').update(JSON.stringify(scenarios)).digest('hex').slice(0, 16),
    items, metrics: summarizeItems(items, metrics), slices: bySlice, errors: items.filter(i => i.error).length,
    gateConfig: { key: key ?? metrics[0]?.name ?? null, higherIsBetter }, durationMs: Date.now() - t0,
  };
}

const valueOf = m => (m == null ? null : m.rate ?? m.mean ?? null);

/** Compare a run with the previous one: items lost on `key`, metrics moved the wrong way beyond `tolerance`. */
export function regressionGate(cur, prev, { tolerance = 0.02, higherIsBetter = {}, key = null } = {}) {
  if (!prev) return { pass: true, previous: null, lost: [], gained: [], drops: [] };
  const before = new Map((prev.items || []).map(i => [i.id, i]));
  const lost = [], gained = [];
  if (key) for (const it of cur.items || []) {
    const b = before.get(it.id); if (!b) continue;
    if (Number(b[key]) > 0 && !(Number(it[key]) > 0)) lost.push(it.id);
    if (!(Number(b[key]) > 0) && Number(it[key]) > 0) gained.push(it.id);
  }
  const drops = [];
  for (const [name, m] of Object.entries(cur.metrics || {})) {
    const a = valueOf(m), b = valueOf(prev.metrics?.[name]);
    if (a == null || b == null) continue;
    const up = higherIsBetter[name] ?? true;
    if (up ? a < b - tolerance : a > b + tolerance) drops.push({ metric: name, before: b, after: a });
  }
  return { pass: !lost.length && !drops.length, previous: prev.id ?? null, lost, gained, drops };
}

/** Paired comparison of two runs over the same scenarios on one measure (default: item => item.resolved). */
export function pairedCompare(itemsA, itemsB, value = i => i.resolved, { seed = 42 } = {}) {
  const b = new Map(itemsB.map(i => [i.id, i]));
  const xs = [], ys = [];
  for (const it of itemsA) { const o = b.get(it.id); if (!o) continue; const x = Number(value(it)), y = Number(value(o)); if (Number.isFinite(x) && Number.isFinite(y)) { xs.push(x); ys.push(y); } }
  const wins = xs.filter((x, i) => x > ys[i]).length, losses = xs.filter((x, i) => x < ys[i]).length;
  const mean = a => (a.length ? r4(a.reduce((s, x) => s + x, 0) / a.length) : null);
  return { n: xs.length, meanA: mean(xs), meanB: mean(ys), wins, losses, ties: xs.length - wins - losses, p: signFlipP(xs, ys, { seed }) };
}

/** Results table + regression gate (one row per run). */
export function createEvalStore({ db }) {
  db.exec(`CREATE TABLE IF NOT EXISTS eval_runs (id TEXT PRIMARY KEY, suite TEXT NOT NULL, system TEXT NOT NULL, seed INTEGER NOT NULL, n INTEGER,
    digest TEXT, status TEXT NOT NULL DEFAULT 'done', metrics TEXT, slices TEXT, items TEXT, gate TEXT, note TEXT, error TEXT, created_at INTEGER NOT NULL, finished_at INTEGER)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_eval_runs_key ON eval_runs(suite, system, seed, created_at)`);
  const parse = s => { try { return s ? JSON.parse(s) : null; } catch (e) { console.error('[evals] unreadable row:', e.message); return null; } };
  const shape = (r, full = false) => r && { id: r.id, suite: r.suite, system: r.system, seed: r.seed, n: r.n, digest: r.digest, status: r.status,
    metrics: parse(r.metrics), gate: parse(r.gate), note: r.note, error: r.error, createdAt: r.created_at, finishedAt: r.finished_at,
    ...(full ? { slices: parse(r.slices), items: parse(r.items) || [] } : {}) };
  const previous = (suite, system, seed, exceptId = null) => {
    const r = db.prepare(`SELECT * FROM eval_runs WHERE suite = ? AND system = ? AND seed = ? AND status = 'done' AND id != ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(suite, system, seed, exceptId || '');
    return r ? shape(r, true) : null;
  };
  /** Mark a run as started (status running) and return its id. */
  function start({ suite, system, seed, note = null }) {
    const id = 'ev-' + randomUUID().slice(0, 12);
    db.prepare(`INSERT INTO eval_runs (id, suite, system, seed, status, note, created_at) VALUES (?, ?, ?, ?, 'running', ?, ?)`).run(id, suite, system, seed, note, Date.now());
    return id;
  }
  /** Save a finished run (new row, or finish one started with start()). Returns { id, gate }. */
  function save(run, { id = null, tolerance = 0.02 } = {}) {
    const rid = id || 'ev-' + randomUUID().slice(0, 12);
    const prev = previous(run.suite, run.system, run.seed, rid);
    const gate = regressionGate(run, prev, { tolerance, ...(run.gateConfig || {}) });
    const t = Date.now();
    if (id) db.prepare(`UPDATE eval_runs SET n = ?, digest = ?, status = 'done', metrics = ?, slices = ?, items = ?, gate = ?, finished_at = ? WHERE id = ?`)
      .run(run.n, run.digest, JSON.stringify(run.metrics), JSON.stringify(run.slices || {}), JSON.stringify(run.items), JSON.stringify(gate), t, id);
    else db.prepare(`INSERT INTO eval_runs (id, suite, system, seed, n, digest, status, metrics, slices, items, gate, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?, ?, ?)`)
      .run(rid, run.suite, run.system, run.seed, run.n, run.digest, JSON.stringify(run.metrics), JSON.stringify(run.slices || {}), JSON.stringify(run.items), JSON.stringify(gate), t, t);
    return { id: rid, gate };
  }
  function fail(id, message) { db.prepare(`UPDATE eval_runs SET status = 'error', error = ?, finished_at = ? WHERE id = ?`).run(String(message).slice(0, 500), Date.now(), id); }
  const get = id => shape(db.prepare('SELECT * FROM eval_runs WHERE id = ?').get(String(id)), true);
  function list({ suite = null, limit = 20 } = {}) {
    const n = Math.min(200, Math.max(1, parseInt(limit, 10) || 20));
    const rows = suite ? db.prepare('SELECT * FROM eval_runs WHERE suite = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(String(suite), n)
      : db.prepare('SELECT * FROM eval_runs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(n);
    return rows.map(r => shape(r));
  }
  /** Close runs a dead process left 'running'. */
  function closeOrphans(reason = 'interrupted by restart') { return db.prepare(`UPDATE eval_runs SET status = 'error', error = ?, finished_at = ? WHERE status = 'running'`).run(reason, Date.now()).changes; }
  return { start, save, fail, get, list, previous, closeOrphans };
}
