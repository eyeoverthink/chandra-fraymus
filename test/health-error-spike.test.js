// error_spike alerts resolve themselves once agent errors fall back under the threshold.
// Runs on the test runner's throwaway database (no CHANDRA_DATA_DIR → scratch folder).
import test from 'node:test';
import assert from 'node:assert/strict';

const { db } = await import('../server/db.js');
const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const { resolveClearedErrorSpikes, ERROR_SPIKE_THRESHOLD, healthStats } = await import('../server/health/monitor.js');

function addAlert(rule) {
  db.prepare(`INSERT INTO health_alerts (rule, severity, message, resolved, created_at) VALUES (?, 'warning', 'x', 0, ?)`)
    .run(rule, Date.now());
}
const open = rule => db.prepare(`SELECT COUNT(*) c FROM health_alerts WHERE rule = ? AND resolved = 0`).get(rule).c;

test('the test is not on the real database', () => {
  const name = db.name.split(String.fromCharCode(92)).join('/');
  assert.ok(!/chandra-fraymus\/data\/chandra\.db$/i.test(name), `scratch db expected, got ${name}`);
});

test('a spike still above the threshold stays open', () => {
  db.prepare(`DELETE FROM health_alerts`).run();
  addAlert('error_spike'); addAlert('error_spike');
  assert.equal(resolveClearedErrorSpikes(ERROR_SPIKE_THRESHOLD + 1), 0);
  assert.equal(open('error_spike'), 2);
});

test('errors back at or under the threshold resolve every open error_spike, and only those', () => {
  db.prepare(`DELETE FROM health_alerts`).run();
  addAlert('error_spike'); addAlert('error_spike'); addAlert('error_spike'); addAlert('needle_backlog');
  assert.equal(resolveClearedErrorSpikes(ERROR_SPIKE_THRESHOLD), 3);
  assert.equal(open('error_spike'), 0);
  assert.equal(open('needle_backlog'), 1, 'other rules untouched');
  assert.equal(healthStats().activeAlerts, 1);
  assert.equal(resolveClearedErrorSpikes(0), 0, 'nothing left to resolve');
});

test('a missing or bad count resolves nothing', () => {
  db.prepare(`DELETE FROM health_alerts`).run();
  addAlert('error_spike');
  assert.equal(resolveClearedErrorSpikes(undefined), 0);
  assert.equal(resolveClearedErrorSpikes('lots'), 0);
  assert.equal(open('error_spike'), 1);
});
