import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createTelemetry } from '../server/fraymus-os/telemetry.js';

// The old summary(): every row loaded and folded in JavaScript. Kept here as the reference the new totals must match.
function oldSummary(db) {
  const rows = db.prepare(`SELECT route_class, bytes_sent, tokens_in, tokens_out, eval_duration_ns, duration_ms, error FROM fraymus_os_requests`).all();
  const bytesSent = { local: 0, private: 0, public: 0, other: 0 }, calls = { local: 0, private: 0, public: 0, other: 0 };
  let blocked = 0, tin = 0, tout = 0, saw = false, secs = 0, weight = 0;
  for (const r of rows) {
    if (r.error === 'public_cloud_disabled') { blocked++; continue; }
    const b = ['local', 'private', 'public'].includes(r.route_class) ? r.route_class : 'other';
    calls[b]++; bytesSent[b] += r.bytes_sent || 0;
    if (r.tokens_in != null || r.tokens_out != null) { saw = true; tin += r.tokens_in || 0; tout += r.tokens_out || 0; }
    if (r.tokens_out != null) { if (r.eval_duration_ns > 0) { secs += r.eval_duration_ns / 1e9; weight += r.tokens_out; } else if (r.duration_ms > 0) { secs += r.duration_ms / 1000; weight += r.tokens_out; } }
  }
  return { localCalls: calls.local, privateCalls: calls.private, publicCalls: calls.public, blockedPublicAttempts: blocked, otherCalls: calls.other, bytesSent,
    dataSentBytes: bytesSent.local + bytesSent.private + bytesSent.public + bytesSent.other, tokensIn: saw ? tin : null, tokensOut: saw ? tout : null,
    tokensPerSec: secs > 0 ? Math.round((weight / secs) * 100) / 100 : null, tokensMeasured: saw, requestCount: rows.length, measured: true };
}

test('running telemetry totals equal the old full-table summary, live and after a restart', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE fraymus_os_requests (id TEXT PRIMARY KEY, kind TEXT, endpoint TEXT, route_class TEXT, model TEXT, bytes_sent INTEGER, bytes_received INTEGER,
    tokens_in INTEGER, tokens_out INTEGER, eval_duration_ns INTEGER, duration_ms REAL, ok INTEGER, error TEXT, created_at INTEGER)`);
  const t = createTelemetry(db);
  assert.equal(t.summary().requestCount, 0);
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = a => a[Math.floor(rnd() * a.length)];
  for (let i = 0; i < 500; i++) {
    t.record({
      routeClass: pick(['local', 'private', 'public', 'invalid', undefined]),
      bytesSent: pick([0, 120, 4096, NaN]),
      tokensIn: pick([undefined, 0, 11, 300]),
      tokensOut: pick([undefined, 0, 5, 80]),
      evalDurationNs: pick([undefined, 0, 2e9]),
      durationMs: pick([0, 1500, undefined]),
      ok: rnd() > 0.2,
      error: pick([null, null, null, 'public_cloud_disabled', 'timeout']),
    });
  }
  const live = t.summary();
  assert.equal(db.prepare('SELECT COUNT(*) c FROM fraymus_os_requests').get().c < 500, true, 'rows are queued, not written one by one');
  assert.equal(t.list(5).length, 5, 'list() flushes first');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM fraymus_os_requests').get().c, 500);
  const reference = oldSummary(db);
  assert.deepEqual(live, reference, 'live totals = the old row-by-row summary');
  assert.deepEqual(createTelemetry(db).summary(), reference, 'totals read back by SQL aggregate after a restart = the same');
});
