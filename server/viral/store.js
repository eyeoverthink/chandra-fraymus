import { db } from '../db.js';

export const BACKOFF_BASE_MS = 60_000;
export const BACKOFF_CAP_MS = 60 * 60_000;

// Schema work runs once per process per database handle (Chandra's store is a 2 GB SQLite file on a spinning disk:
// a full-table scan on every save stalled the live server). The duplicate DELETE is a one-time repair that runs only
// while the (source, url) unique index does not exist yet; once it is built, duplicates cannot be inserted.
const ready = new WeakSet();
/** Test hook: forget which handles are set up, so the next ensureViralTables() call does its checks again. */
export function _resetViralTablesForTest() { ready.delete(db); }

export function ensureViralTables() {
  if (ready.has(db)) return;
  db.exec(`
CREATE TABLE IF NOT EXISTS radar_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  title TEXT,
  url TEXT,
  metrics TEXT,
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_radar_signals_seen ON radar_signals(seen_at DESC);
CREATE TABLE IF NOT EXISTS radar_sources (
  source TEXT PRIMARY KEY,
  status TEXT,
  last_ok INTEGER,
  last_error TEXT,
  backoff_until INTEGER DEFAULT 0,
  fails INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS radar_quota (
  source TEXT NOT NULL,
  day INTEGER NOT NULL,
  units INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source, day)
);
CREATE TABLE IF NOT EXISTS viral_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);`);
  const unique = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_radar_signals_item'").get();
  if (!unique) {
    db.transaction(() => {
      db.exec(`DELETE FROM radar_signals WHERE url IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM radar_signals WHERE url IS NOT NULL GROUP BY source, url);
CREATE UNIQUE INDEX IF NOT EXISTS idx_radar_signals_item ON radar_signals(source, url);`);
    })();
  }
  ready.add(db);
}

const keyOf = text => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).join(' ');

// One row per (source, url): the first seen_at is kept, metrics are replaced by the latest poll (so repeat polls do not
// inflate counts and velocity can still be read from fresh metrics). An item whose published time is unknown (null) is
// stamped with its first seen_at and keeps that stamp on later polls.
export function saveSignals(signals) {
  ensureViralTables();
  const find = db.prepare('SELECT id, metrics FROM radar_signals WHERE source = ? AND url = ?');
  const ins = db.prepare('INSERT INTO radar_signals (source, topic_key, title, url, metrics, seen_at) VALUES (?, ?, ?, ?, ?, ?)');
  const upd = db.prepare('UPDATE radar_signals SET metrics = ?, title = ? WHERE id = ?');
  db.transaction(list => {
    for (const s of list) {
      const seenAt = s.seenAt ?? Date.now();
      const m = { ...(s.metrics || {}) };
      const old = s.url != null ? find.get(s.source, s.url) : null;
      if (old) {
        if (m.published == null) m.published = JSON.parse(old.metrics || '{}').published;
        upd.run(JSON.stringify(m), s.title ?? null, old.id);
      } else {
        if (m.published == null) m.published = seenAt;
        ins.run(s.source, keyOf(s.topicText), s.title ?? null, s.url ?? null, JSON.stringify(m), seenAt);
      }
    }
  })(signals || []);
  return (signals || []).length;
}

export function signalsSince(ms) {
  ensureViralTables();
  return db.prepare('SELECT * FROM radar_signals WHERE seen_at >= ? ORDER BY seen_at').all(ms)
    .map(r => ({ source: r.source, topicKey: r.topic_key, title: r.title, url: r.url, metrics: JSON.parse(r.metrics || '{}'), seenAt: r.seen_at }));
}

// Failures double the backoff (1m, 2m, 4m ... capped at 60m); a success clears it. A Retry-After (e.retryAfterMs) is
// honoured when longer than the doubling, still capped at 60m.
export function markSource(source, { ok, error, now = Date.now() } = {}) {
  ensureViralTables();
  const row = db.prepare('SELECT fails FROM radar_sources WHERE source = ?').get(source);
  if (ok) {
    db.prepare(`INSERT INTO radar_sources (source, status, last_ok, last_error, backoff_until, fails) VALUES (?, 'ok', ?, NULL, 0, 0)
      ON CONFLICT(source) DO UPDATE SET status='ok', last_ok=excluded.last_ok, last_error=NULL, backoff_until=0, fails=0`).run(source, now);
    return { backoffUntil: 0, fails: 0 };
  }
  const fails = (row?.fails || 0) + 1;
  const retryAfter = Number(error?.retryAfterMs);
  const backoffUntil = now + Math.min(BACKOFF_CAP_MS, Math.max(BACKOFF_BASE_MS * 2 ** (fails - 1), Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 0));
  const msg = String(error?.message ?? error ?? 'error').slice(0, 300);
  db.prepare(`INSERT INTO radar_sources (source, status, last_error, backoff_until, fails) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET status=excluded.status, last_error=excluded.last_error, backoff_until=excluded.backoff_until, fails=excluded.fails`)
    .run(source, error?.rateLimited ? 'rate_limited' : 'error', msg, backoffUntil, fails);
  return { backoffUntil, fails };
}

export function sourceStatus(source) {
  ensureViralTables();
  return db.prepare('SELECT * FROM radar_sources WHERE source = ?').get(source) || null;
}

// Viral Engine settings: one row, JSON. Callers validate before saving (routes.js).
export function getViralSettings() {
  ensureViralTables();
  const r = db.prepare('SELECT json FROM viral_settings WHERE id = 1').get();
  try { return r ? JSON.parse(r.json) : null; } catch { return null; }
}
export function saveViralSettings(settings, now = Date.now()) {
  ensureViralTables();
  db.prepare(`INSERT INTO viral_settings (id, json, updated_at) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`).run(JSON.stringify(settings), now);
  return settings;
}

// Bounded prune: at most `limit` of the oldest rows seen before `before`, found through idx_radar_signals_seen, so a
// backlog is cleared a slice per cycle instead of in one long DELETE on the spinning disk.
export const PRUNE_LIMIT = 5000;
export function pruneSignals(before, limit = PRUNE_LIMIT) {
  ensureViralTables();
  return db.prepare('DELETE FROM radar_signals WHERE id IN (SELECT id FROM radar_signals WHERE seen_at < ? ORDER BY seen_at LIMIT ?)')
    .run(before, Math.max(1, Math.min(PRUNE_LIMIT, Number(limit) || PRUNE_LIMIT))).changes;
}

// Daily API unit use per source (YouTube Data API quota), keyed by UTC day number. Kept in the database so a restart
// does not hand out a second day's budget.
export const utcDay = t => Math.floor(t / 86_400_000);
export function quotaUsed(source, day) {
  ensureViralTables();
  return db.prepare('SELECT units FROM radar_quota WHERE source = ? AND day = ?').get(source, day)?.units || 0;
}
export function addQuotaUsed(source, day, units) {
  ensureViralTables();
  db.prepare(`INSERT INTO radar_quota (source, day, units) VALUES (?, ?, ?)
    ON CONFLICT(source, day) DO UPDATE SET units = units + excluded.units`).run(source, day, units);
  db.prepare('DELETE FROM radar_quota WHERE source = ? AND day < ?').run(source, day - 7);
}
