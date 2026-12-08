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
CREATE TABLE IF NOT EXISTS radar_topics (
  topic_key TEXT PRIMARY KEY,
  label TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  max_score REAL,
  first_flag_at INTEGER,
  peak_uploads INTEGER,
  first_upload_at INTEGER,
  uploads_checked_at INTEGER,
  saturated INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_radar_topics_first_seen ON radar_topics(first_seen_at);
CREATE INDEX IF NOT EXISTS idx_radar_topics_last_seen ON radar_topics(last_seen_at);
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

// The pack videos radar drafts created since `since` point at (pack retention never deletes those). Through
// idx_distrun_created; at most `limit` rows. null when the drafts cannot be read (then the sweep deletes nothing).
export function recentDraftVideos(since, limit = 5000) {
  try {
    return db.prepare("SELECT optimized_content FROM distribution_runs WHERE created_at >= ? AND mode = 'auto' ORDER BY created_at DESC LIMIT ?")
      .all(since, limit).map(r => { try { return JSON.parse(r.optimized_content)?.video || null; } catch { return null; } }).filter(v => typeof v === 'string' && v);
  } catch { return null; }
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

// ── per-topic history (radar_topics) ─────────────────────────────────────────────────────────────────────────────
// One row per topic key, kept 7 days after it was last seen. first_seen_at never changes; max_score only rises;
// first_flag_at is the first cycle the score reached the threshold (whether or not the pack queue took the topic).
// Upload facts come from the radar's own 30-min YouTube turn (recordUploads).
export const TOPIC_KEEP_MS = 7 * 86_400_000;

/** Upsert scored topics and apply upload records, all in one transaction. */
export function saveTopicCycle(topics, { now, threshold, uploads = [] } = {}) {
  ensureViralTables();
  const up = db.prepare(`INSERT INTO radar_topics (topic_key, label, first_seen_at, last_seen_at, max_score, first_flag_at, saturated)
    VALUES (@key, @label, @firstSeen, @now, @score, @flag, 0)
    ON CONFLICT(topic_key) DO UPDATE SET last_seen_at = MAX(last_seen_at, excluded.last_seen_at),
      max_score = MAX(COALESCE(max_score, excluded.max_score), excluded.max_score),
      first_flag_at = COALESCE(first_flag_at, excluded.first_flag_at)`);
  const rec = db.prepare(`UPDATE radar_topics SET
      peak_uploads = CASE WHEN @mode = 'walkback' THEN COALESCE(peak_uploads, 0) + @count ELSE MAX(COALESCE(peak_uploads, 0), @count) END,
      first_upload_at = CASE WHEN @earliest IS NULL THEN first_upload_at WHEN first_upload_at IS NULL OR @earliest < first_upload_at THEN @earliest ELSE first_upload_at END,
      uploads_checked_at = @now, saturated = @saturated
    WHERE topic_key = ?`);
  db.transaction(() => {
    for (const t of topics) {
      if (!t?.key) continue;
      const score = Number(t.score);
      up.run({ key: String(t.key), label: String(t.label ?? '').slice(0, 500), firstSeen: Number.isFinite(t.firstSeen) ? Math.min(t.firstSeen, now) : now, now,
        score: Number.isFinite(score) ? score : null, flag: Number.isFinite(score) && score >= threshold ? now : null });
    }
    for (const u of uploads) rec.run({ mode: u.mode, count: u.count, earliest: Number.isFinite(u.earliest) ? u.earliest : null, now, saturated: u.saturated ? 1 : 0 }, String(u.key));
  })();
}

export function getTopics(keys) {
  ensureViralTables();
  const one = db.prepare('SELECT * FROM radar_topics WHERE topic_key = ?');
  return new Map(keys.map(k => [k, one.get(String(k))]).filter(([, r]) => r));
}

/** Bounded: at most `limit` topics last seen before `before`, oldest first, through idx_radar_topics_last_seen. */
export function pruneTopics(before, limit = PRUNE_LIMIT) {
  ensureViralTables();
  return db.prepare('DELETE FROM radar_topics WHERE rowid IN (SELECT rowid FROM radar_topics WHERE last_seen_at < ? ORDER BY last_seen_at LIMIT ?)')
    .run(before, Math.max(1, Math.min(PRUNE_LIMIT, Number(limit) || PRUNE_LIMIT))).changes;
}
