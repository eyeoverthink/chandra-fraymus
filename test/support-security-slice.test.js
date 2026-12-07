// Security slice of the eval harness (R1-01): V1 (no caller value reaches a shell), V2 (verifier runs with a minimal
// env) and V3 (a read-only token cannot approve; the approver is the authenticated identity) must stay fixed.
// Runs every check of server/evals/security-slice.js through the runner, then the behavioural V3 attack with real
// tokens on the test runner's scratch database.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { runSuite } from '../server/evals/runner.js';
import { securitySuite, SECURITY_CHECKS } from '../server/evals/security-slice.js';

migrateWorkspaces(db);

test('security slice: every V1/V2/V3 check passes through the eval runner', async () => {
  const s = securitySuite();
  const run = await runSuite({ suite: 'security', system: 'chandra', seed: 1, ...s, slices: ['kind'] });
  const failed = run.items.filter(i => !i.pass);
  assert.deepEqual(failed.map(i => `${i.id}: ${i.detail || i.error}`), []);
  assert.equal(run.metrics.pass.rate, 1);
  for (const v of ['V1', 'V2', 'V3']) assert.ok(run.slices.kind[v].pass.n >= 2, `${v} has at least two checks`);
  assert.equal(run.n, SECURITY_CHECKS.length);
});

test('V3 attack: read and run tokens cannot approve; an admin token approves as itself, not as body.userId', async () => {
  process.env.CHANDRA_REQUIRE_API_AUTH = '1';
  const { createToken, requireScopedApiAuth } = await import('../server/mcp/auth.js');
  const { installFleetRoutes } = await import('../server/fleet/routes.js');
  const app = express();
  app.use(express.json());
  app.use('/api', requireScopedApiAuth());
  installFleetRoutes(app);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const NAME = 'support-security-slice';
  after(() => { db.prepare('DELETE FROM access_tokens WHERE name = ?').run(NAME); delete process.env.CHANDRA_REQUIRE_API_AUTH; server.closeAllConnections?.(); server.close(); });
  const read = createToken('slice-user', NAME, ['read']), run = createToken('slice-user', NAME, ['run']), admin = createToken('slice-admin', NAME, ['admin']);
  const seed = () => {
    const thread = randomUUID(), runId = randomUUID(), id = randomUUID(), t = Date.now();
    db.prepare('INSERT INTO threads (id, user_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(thread, 'system', 'concierge', 'slice', t, t);
    db.prepare("INSERT INTO runs (id, thread_id, user_id, status, provider, model, steps, created_at, updated_at) VALUES (?, ?, ?, 'awaiting_approval', 'ollama', 'concierge:default', 1, ?, ?)").run(runId, thread, 'system', t, t);
    db.prepare("INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at) VALUES (?, ?, ?, 'system', 'c1', 'no.such.tool', '{}', 'pending', ?)").run(id, runId, thread, t);
    return id;
  };
  const approve = (id, tok, body = {}) => fetch(`${base}/api/fleet/approvals/${id}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok.token}` }, body: JSON.stringify({ approve: false, ...body }) });
  const id = seed();
  assert.equal((await approve(id, read, { userId: 'local' })).status, 403);
  assert.equal((await approve(id, run, { userId: 'local' })).status, 403);
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(id).status, 'pending');
  const ok = await approve(id, admin, { userId: 'mallory' });
  assert.equal(ok.status, 200);
  const rc = db.prepare("SELECT receipt FROM tool_receipts WHERE kind = 'approval' AND approval_id = ?").get(id);
  assert.ok(rc, 'a receipt was minted');
  const decided = JSON.parse(rc.receipt);
  const text = JSON.stringify(decided);
  assert.match(text, /slice-admin/); assert.doesNotMatch(text, /mallory/);
});
