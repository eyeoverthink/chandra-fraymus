import { db } from '../db.js';

export const BACKOFF_BASE_MS = 60_000;
export const BACKOFF_CAP_MS = 60 * 60_000;

export function ensureViralTables() {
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
);`);
}

const keyOf = text => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).join(' ');

export function saveSignals(signals) {
  ensureViralTables();
  const ins = db.prepare('INSERT INTO radar_signals (source, topic_key, title, url, metrics, seen_at) VALUES (?, ?, ?, ?, ?, ?)');
  db.transaction(list => { for (const s of list) ins.run(s.source, keyOf(s.topicText), s.title ?? null, s.url ?? null, JSON.stringify(s.metrics || {}), s.seenAt ?? Date.now()); })(signals || []);
  return (signals || []).length;
}

export function signalsSince(ms) {
  ensureViralTables();
  return db.prepare('SELECT * FROM radar_signals WHERE seen_at >= ? ORDER BY seen_at').all(ms)
    .map(r => ({ source: r.source, topicKey: r.topic_key, title: r.title, url: r.url, metrics: JSON.parse(r.metrics || '{}'), seenAt: r.seen_at }));
}

// Failures double the backoff (1m, 2m, 4m ... capped at 60m); a success clears it.
export function markSource(source, { ok, error, now = Date.now() } = {}) {
  ensureViralTables();
  const row = db.prepare('SELECT fails FROM radar_sources WHERE source = ?').get(source);
  if (ok) {
    db.prepare(`INSERT INTO radar_sources (source, status, last_ok, last_error, backoff_until, fails) VALUES (?, 'ok', ?, NULL, 0, 0)
      ON CONFLICT(source) DO UPDATE SET status='ok', last_ok=excluded.last_ok, last_error=NULL, backoff_until=0, fails=0`).run(source, now);
    return { backoffUntil: 0, fails: 0 };
  }
  const fails = (row?.fails || 0) + 1;
  const backoffUntil = now + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (fails - 1));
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
