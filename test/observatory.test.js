import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import observatoryRouter from '../server/observatory.js';

function call(days = 7) {
  let out;
  observatoryRouter({ query: { days: String(days) } }, { json: (o) => { out = o; } });
  return out;
}

test('verifier success counts passed loops; model block reads card_ledger; scorecard is present', () => {
  db.exec(`CREATE TABLE IF NOT EXISTS verification_loops (id TEXT PRIMARY KEY, status TEXT, iterations_used INTEGER, created_at INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS self_audit_findings (id TEXT PRIMARY KEY, check_name TEXT, subject TEXT, severity TEXT, summary TEXT, first_seen INTEGER, last_seen INTEGER, resolved_at INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS research_items (id TEXT PRIMARY KEY, source TEXT, status TEXT)`);
  const now = Date.now();
  const ins = db.prepare('INSERT INTO verification_loops (id, status, iterations_used, created_at) VALUES (?, ?, 1, ?)');
  ins.run('v1', 'passed', now); ins.run('v2', 'error', now); ins.run('v3', 'passed', now); ins.run('v4', 'max_iterations', now);
  db.prepare("INSERT INTO self_audit_findings (id, check_name, subject, severity, summary, first_seen, last_seen) VALUES ('f1', 'c', 's', 'REAL', 'x', ?, ?)").run(now, now);
  db.prepare("INSERT INTO research_items (id, source, status) VALUES ('dream:1', 'dream', 'dream_new')").run();
  const r = call();
  assert.equal(r.verifier.successRate, 50);
  assert.ok(Array.isArray(r.modelRouting.byMachine));
  assert.equal(r.modelRouting.source, 'card_ledger (kind=model)');
  assert.equal(r.scorecard.dreamsWaiting, 1);
  assert.deepEqual(r.scorecard.findings, [{ severity: 'REAL', c: 1 }]);
  assert.equal(r.chains.n, r.chains.runs.length);
});
