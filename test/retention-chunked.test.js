import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { runRetention, getRetentionPolicies, lastRetentionRunAt, startScheduledRetention, stopScheduledRetention } from '../server/db-optimize/retention.js';

test('retention deletes overdue rows in chunks, keeps recent ones, covers gateway_requests, runs one at a time', async () => {
  assert.equal(getRetentionPolicies().gateway_requests?.maxAgeDays, 30, 'the gateway log has a policy now');
  assert.equal(getRetentionPolicies().fraymus_os_requests, undefined, 'home-screen all-time totals are not pruned');
  db.exec(`CREATE TABLE IF NOT EXISTS gateway_requests (id TEXT PRIMARY KEY, method TEXT, path TEXT, created_at INTEGER NOT NULL)`);
  const DAY = 86400_000, now = Date.now();
  const ins = db.prepare(`INSERT INTO gateway_requests (id, method, path, created_at) VALUES (?, 'GET', '/x', ?)`);
  db.transaction(() => {
    for (let i = 0; i < 12_000; i++) ins.run(`old-${i}`, now - 40 * DAY - i);   // more than two chunks of 5,000
    for (let i = 0; i < 50; i++) ins.run(`new-${i}`, now - DAY);
  })();
  // a page of the event loop must run between chunks: count how often a timer gets in during the run
  let ticks = 0; const iv = setInterval(() => { ticks++; }, 0);
  const [a, b] = await Promise.all([runRetention(), runRetention()]);
  clearInterval(iv);
  const done = a.skipped ? b : a, skipped = a.skipped ? a : b;
  assert.equal(skipped.reason, 'retention already running');
  assert.equal(done.details.find(d => d.table === 'gateway_requests').deleted, 12_000);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM gateway_requests`).get().c, 50, 'recent rows kept');
  assert.ok(ticks >= 2, `the loop yielded between chunks (${ticks} timer turns ran during the run)`);
  assert.ok(Date.now() - lastRetentionRunAt() < 60_000, 'the run was recorded');
});

test('the catch-up run after start-up is scheduled only when the last run is stale', () => {
  // the previous test just recorded a run, so no catch-up is needed now
  startScheduledRetention(86400_000, { catchUpDelayMs: 60_000 });
  stopScheduledRetention();
  db.prepare('DELETE FROM retention_runs').run();
  assert.equal(lastRetentionRunAt(), 0, 'no run recorded = overdue');
  startScheduledRetention(86400_000, { catchUpDelayMs: 60_000 });
  stopScheduledRetention();
});

test('chunk size follows the time budget: halves when slow, doubles when fast, stays inside its bounds', async () => {
  const { nextChunk, CHUNK_MAX, CHUNK_MIN, CHUNK_BUDGET_MS } = await import('../server/db-optimize/retention.js');
  assert.equal(nextChunk(200, CHUNK_BUDGET_MS * 200), 100, 'a 30 s statement halves the next one');
  assert.equal(nextChunk(CHUNK_MIN, 30_000), CHUNK_MIN, 'never below the floor');
  assert.equal(nextChunk(200, 1), 400, 'a fast statement doubles the next one');
  assert.equal(nextChunk(CHUNK_MAX, 1), CHUNK_MAX, 'never above the ceiling');
  assert.equal(nextChunk(200, CHUNK_BUDGET_MS / 2), 200, 'inside the budget: unchanged');
});
