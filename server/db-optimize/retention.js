import { db } from '../db.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('retention');

try {
  db.exec(`CREATE TABLE IF NOT EXISTS retention_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tables_cleaned INTEGER NOT NULL,
    rows_deleted INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    detail TEXT,
    created_at INTEGER NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_retention_created ON retention_runs(created_at)');
} catch (e) { log.error('retention migration failed', { err: e.message }); }

const DEFAULT_POLICIES = {
  request_profiles:       { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  slow_queries:           { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  memory_snapshots:       { column: 'created_at', maxAgeDays: 3,  format: 'epoch' },
  cache_stats:            { column: 'recorded_at', maxAgeDays: 3, format: 'epoch' },
  health_metrics:         { column: 'created_at', maxAgeDays: 2,  format: 'epoch' },
  health_alerts:          { column: 'created_at', maxAgeDays: 14, format: 'epoch' },
  ctrnn_snapshots:        { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  bus_messages:           { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  consciousness_audits:   { column: 'created_at', maxAgeDays: 14, format: 'text' },
  sensory_bridge_events:  { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  emotional_feedback_events: { column: 'created_at', maxAgeDays: 7, format: 'epoch' },
  motor_output_events:    { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  attention_gate_events:  { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  habituation_events:     { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  working_memory_events:  { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  metacognitive_events:   { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  adaptive_strategy_events: { column: 'created_at', maxAgeDays: 7, format: 'epoch' },
  self_model_snapshots:   { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  resource_envelope_events: { column: 'created_at', maxAgeDays: 7, format: 'epoch' },
  predictive_processing_events: { column: 'created_at', maxAgeDays: 7, format: 'epoch' },
  active_inference_events: { column: 'created_at', maxAgeDays: 7, format: 'epoch' },
  state_fossils:          { column: 'created_at', maxAgeDays: 30, format: 'epoch' },
  daemon_cycles:          { column: 'created_at', maxAgeDays: 14, format: 'epoch' },
  reflections:            { column: 'created_at', maxAgeDays: 30, format: 'epoch' },
  verification_loops:     { column: 'created_at', maxAgeDays: 14, format: 'epoch' },
  verification_steps:     { column: 'created_at', maxAgeDays: 14, format: 'epoch' },
  neurogenesis_events:    { column: 'created_at', maxAgeDays: 14, format: 'epoch' },
  opeg_proposals:         { column: 'created_at', maxAgeDays: 30, format: 'epoch' },
  consciousness_transitions: { column: 'created_at', maxAgeDays: 14, format: 'epoch' },
  wal_operations:         { column: 'created_at', maxAgeDays: 14, format: 'epoch' },
  index_analysis:         { column: 'created_at', maxAgeDays: 30, format: 'epoch' },
  retention_runs:         { column: 'created_at', maxAgeDays: 30, format: 'epoch' },
  circuit_breaker_events: { column: 'created_at', maxAgeDays: 7,  format: 'epoch' },
  recovery_events:        { column: 'created_at', maxAgeDays: 14, format: 'epoch' },
  // 3.57 M rows on 2026-12-01 and in no policy, though deploy-api/gateway.js declares a 30-day retention
  gateway_requests:       { column: 'created_at', maxAgeDays: 30, format: 'epoch' },
  // fraymus_os_requests is deliberately NOT here: its rows are the home screen's all-time privacy totals
};
// Rows per DELETE, sized to time: the data lives on a spinning disk (F:, 2 GB), where one 5,000-row DELETE on a
// 4-million-row table with indexes held the main thread 30-38 s per statement on the catch-up run of 2026-12-07
// (profiled). Each chunk now aims for CHUNK_BUDGET_MS: halve after a slow one, double after a fast one.
export const CHUNK_MAX = 5_000, CHUNK_MIN = 20, CHUNK_START = 200, CHUNK_BUDGET_MS = 150;
export function nextChunk(size, ms) {
  if (ms > CHUNK_BUDGET_MS) return Math.max(CHUNK_MIN, Math.floor(size / 2));
  if (ms < CHUNK_BUDGET_MS / 4) return Math.min(CHUNK_MAX, size * 2);
  return size;
}
const CATCH_UP_DELAY_MS = 120_000;
const STALE_AFTER_MS = 20 * 3600_000;

let customOverrides = {};
let retentionTimer = null;

function tableExists(name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

export function getRetentionPolicies() {
  const merged = { ...DEFAULT_POLICIES };
  for (const [table, override] of Object.entries(customOverrides)) {
    if (merged[table]) {
      merged[table] = { ...merged[table], ...override };
    }
  }
  return merged;
}

export function setRetentionOverride(table, maxAgeDays) {
  if (!DEFAULT_POLICIES[table]) return { error: `Unknown table: ${table}` };
  if (maxAgeDays < 1 || maxAgeDays > 365) return { error: 'maxAgeDays must be 1-365' };
  customOverrides[table] = { maxAgeDays };
  return { table, maxAgeDays };
}

export function removeRetentionOverride(table) {
  delete customOverrides[table];
  return { table, reset: true };
}

// Async and chunked (2026-12-01): one DELETE of ~500 k overdue rows at synchronous=FULL would freeze the event loop
// for seconds — the same failure as the per-request INSERTs fixed that day. Each chunk is its own small statement,
// and the loop yields to waiting requests between chunks.
let running = false;
export async function runRetention() {
  if (running) return { skipped: true, reason: 'retention already running' };
  running = true;
  try { return await runRetentionChunked(); } finally { running = false; }
}
async function runRetentionChunked() {
  const start = Date.now();
  const policies = getRetentionPolicies();
  let totalDeleted = 0;
  let tablesCleaned = 0;
  const details = [];

  for (const [table, policy] of Object.entries(policies)) {
    if (!tableExists(table)) continue;

    const cutoffMs = Date.now() - (policy.maxAgeDays * 86400_000);
    let cutoffValue;

    if (policy.format === 'text') {
      cutoffValue = new Date(cutoffMs).toISOString();
    } else {
      cutoffValue = cutoffMs;
    }

    try {
      const del = db.prepare(`DELETE FROM "${table}" WHERE rowid IN (SELECT rowid FROM "${table}" WHERE "${policy.column}" < ? LIMIT ?)`);
      let deleted = 0, n, size = CHUNK_START;
      for (;;) {
        const asked = size, t0 = Date.now();
        n = del.run(cutoffValue, asked).changes;
        deleted += n;
        size = nextChunk(asked, Date.now() - t0);
        if (n < asked) break;                       // fewer than asked: nothing overdue is left
        await new Promise(r => setImmediate(r));
      }
      if (deleted > 0) {
        totalDeleted += deleted;
        tablesCleaned++;
        details.push({ table, deleted, maxAgeDays: policy.maxAgeDays });
        log.info('retention cleanup', { table, deleted });
      }
    } catch (e) {
      details.push({ table, error: e.message });
    }
  }

  const ms = Date.now() - start;
  try {
    db.prepare('INSERT INTO retention_runs (tables_cleaned, rows_deleted, duration_ms, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(tablesCleaned, totalDeleted, ms, JSON.stringify(details), Date.now());
  } catch (_) {}

  log.info('retention run complete', { tablesCleaned, totalDeleted, durationMs: ms });
  return { tablesCleaned, totalDeleted, durationMs: ms, details };
}

// The daily timer alone never fired on a server restarted more than once a day (8 restarts on 2026-12-01; last run
// 2026-11-25). So: a catch-up run 2 min after start when the last recorded run is older than 20 h, then daily.
let catchUpTimer = null;
export function lastRetentionRunAt() {
  try { return db.prepare('SELECT MAX(created_at) t FROM retention_runs').get()?.t || 0; } catch (_) { return 0; }
}
export function startScheduledRetention(intervalMs = 86400_000, { catchUpDelayMs = CATCH_UP_DELAY_MS } = {}) {
  if (retentionTimer) return;
  const run = () => runRetention().catch(e => log.error('retention run failed', { err: e.message }));
  retentionTimer = setInterval(run, intervalMs);
  retentionTimer.unref();
  const overdue = Date.now() - lastRetentionRunAt() > STALE_AFTER_MS;
  if (overdue) { catchUpTimer = setTimeout(run, catchUpDelayMs); catchUpTimer.unref(); }
  log.info('scheduled retention started', { intervalH: intervalMs / 3600_000, catchUp: overdue ? `in ${Math.round(catchUpDelayMs / 1000)} s` : 'not needed' });
}

export function stopScheduledRetention() {
  if (retentionTimer) { clearInterval(retentionTimer); retentionTimer = null; }
  if (catchUpTimer) { clearTimeout(catchUpTimer); catchUpTimer = null; }
}

export function getRetentionHistory(limit = 20) {
  return db.prepare('SELECT * FROM retention_runs ORDER BY created_at DESC LIMIT ?').all(limit);
}

export function getRetentionPreview() {
  const policies = getRetentionPolicies();
  const preview = [];

  for (const [table, policy] of Object.entries(policies)) {
    if (!tableExists(table)) continue;

    const cutoffMs = Date.now() - (policy.maxAgeDays * 86400_000);
    let cutoffValue;
    if (policy.format === 'text') {
      cutoffValue = new Date(cutoffMs).toISOString();
    } else {
      cutoffValue = cutoffMs;
    }

    try {
      const count = db.prepare(
        `SELECT COUNT(*) as c FROM "${table}" WHERE "${policy.column}" < ?`
      ).get(cutoffValue)?.c || 0;

      const total = db.prepare(`SELECT COUNT(*) as c FROM "${table}"`).get()?.c || 0;

      if (count > 0) {
        preview.push({ table, wouldDelete: count, total, maxAgeDays: policy.maxAgeDays });
      }
    } catch (_) {}
  }

  return preview;
}

export function installRetentionRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  app.get('/api/db-optimize/retention', route((_req, res) => {
    res.json({
      policies: getRetentionPolicies(),
      overrides: customOverrides,
      scheduled: !!retentionTimer,
    });
  }));

  app.get('/api/db-optimize/retention/history', route((req, res) => {
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
    res.json({ history: getRetentionHistory(limit) });
  }));

  app.get('/api/db-optimize/retention/preview', route((_req, res) => {
    res.json({ preview: getRetentionPreview() });
  }));

  app.post('/api/db-optimize/retention/run', route(async (_req, res) => {
    res.json(await runRetention());
  }));

  app.post('/api/db-optimize/retention/override', route((req, res) => {
    const { table, maxAgeDays } = req.body || {};
    if (!table || !maxAgeDays) return res.status(400).json({ error: 'table and maxAgeDays required' });
    res.json(setRetentionOverride(table, parseInt(maxAgeDays)));
  }));

  app.delete('/api/db-optimize/retention/override/:table', route((req, res) => {
    res.json(removeRetentionOverride(req.params.table));
  }));

  app.post('/api/db-optimize/retention/start', route((_req, res) => {
    startScheduledRetention();
    res.json({ status: 'started' });
  }));

  app.post('/api/db-optimize/retention/stop', route((_req, res) => {
    stopScheduledRetention();
    res.json({ status: 'stopped' });
  }));
}
