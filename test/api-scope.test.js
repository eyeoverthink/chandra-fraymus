// /api scopes by method and route (2026-12-07): before this any valid token — a read-only PAT included — could
// approve a waiting tool call, and the approver named in the signed receipt came from req.body.userId.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { createToken, requireScopedApiAuth, apiScopeFor } from '../server/mcp/auth.js';
import { operatorSecret } from '../server/local-operator.js';
const { installFleetRoutes } = await import('../server/fleet/routes.js');
const R = await import('../server/fleet/receipts.js');

process.env.CHANDRA_REQUIRE_API_AUTH = '1';

const app = express();
app.use(express.json());
app.use('/api', requireScopedApiAuth());
installFleetRoutes(app);
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const NAME = 'api-scope-test';
const read = createToken('scope-user', NAME, ['read']);
const run = createToken('scope-user', NAME, ['run']);
const admin = createToken('scope-user', NAME, ['admin']);

after(() => {
  db.prepare('DELETE FROM access_tokens WHERE name = ?').run(NAME);
  delete process.env.CHANDRA_REQUIRE_API_AUTH;
  server.closeAllConnections?.();
  server.close();
});

const call = (method, path, token, body) => fetch(base + path, {
  method,
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token.token}` } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

function seedApproval() {
  const thread = randomUUID(), runId = randomUUID(), id = randomUUID(), t = Date.now();
  db.prepare('INSERT INTO threads (id, user_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(thread, 'system', 'concierge', 'scope test', t, t);
  db.prepare("INSERT INTO runs (id, thread_id, user_id, status, provider, model, steps, created_at, updated_at) VALUES (?, ?, ?, 'awaiting_approval', 'ollama', 'concierge:default', 1, ?, ?)").run(runId, thread, 'system', t, t);
  db.prepare("INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at) VALUES (?, ?, ?, 'system', 'c1', 'no.such.tool', '{}', 'pending', ?)").run(id, runId, thread, t);
  return id;
}

test('apiScopeFor: safe methods read, listed writes admin, other writes run; case and trailing slash do not dodge it', () => {
  assert.equal(apiScopeFor('GET', '/api/fleet/approvals/x'), 'read');
  assert.equal(apiScopeFor('HEAD', '/api/settings'), 'read');
  assert.equal(apiScopeFor('OPTIONS', '/api/mcp/import'), 'read');
  assert.equal(apiScopeFor('POST', '/api/fleet/runs'), 'run');
  assert.equal(apiScopeFor('POST', '/api/fleet/approvals/abc'), 'admin');
  assert.equal(apiScopeFor('POST', '/API/Fleet/Approvals/abc/'), 'admin');
  assert.equal(apiScopeFor('POST', '/api//fleet//approvals/abc'), 'admin');
  assert.equal(apiScopeFor('PUT', '/api/fleet/agents/a1'), 'admin');
  assert.equal(apiScopeFor('DELETE', '/api/fleet/agents/a1/override'), 'admin');
  assert.equal(apiScopeFor('PATCH', '/api/agents/a1'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/access/tokens'), 'admin');
  assert.equal(apiScopeFor('PUT', '/api/settings'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/config-mgr/store'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/mcp/import'), 'admin');
  assert.equal(apiScopeFor('DELETE', '/api/mcp/servers/x'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/agent/runs/r1/approve'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/agent/runs/r1/cancel'), 'run');
  assert.equal(apiScopeFor('POST', '/api/fraymus-os/approvals/x'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/automations'), 'admin');
});

test('no token: 401', async () => {
  assert.equal((await call('GET', '/api/fleet/tools')).status, 401);
  assert.equal((await call('POST', '/api/fleet/approvals/x', null, { approve: false })).status, 401);
});

test('read token: GET ok, run 403, approval 403', async () => {
  assert.equal((await call('GET', '/api/fleet/tools', read)).status, 200);
  assert.equal((await call('POST', '/api/fleet/runs/nope/cancel', read, {})).status, 403);
  const id = seedApproval();
  assert.equal((await call('POST', `/api/fleet/approvals/${id}`, read, { approve: false })).status, 403);
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(id).status, 'pending');
});

test('run token: run allowed, approval and agent edits 403', async () => {
  assert.equal((await call('POST', '/api/fleet/runs/nope/cancel', run, {})).status, 200);
  assert.equal((await call('POST', '/api/fleet/runs', run, {})).status, 400, 'past auth, stopped by validation');
  const id = seedApproval();
  assert.equal((await call('POST', `/api/fleet/approvals/${id}`, run, { approve: false })).status, 403);
  assert.equal((await call('POST', `/API/FLEET/APPROVALS/${id}/`, run, { approve: false })).status, 403);
  assert.equal((await call('PUT', '/api/fleet/agents/x', run, { name: 'x' })).status, 403);
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(id).status, 'pending');
});

test("admin token: approval decided, and the receipt names the token's user, not body.userId", async () => {
  const id = seedApproval();
  const res = await call('POST', `/api/fleet/approvals/${id}`, admin, { approve: false, userId: 'mallory' });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json()).status, 'rejected');
  const row = R.listReceipts({ kind: 'approval', limit: 200 }).find(x => x.approvalId === id);
  assert.ok(row, 'receipted');
  const full = R.getReceipt(row.id);
  const decided = full.receipt.entries.find(e => e.kind === 'approval.decided');
  assert.equal(decided.actor, 'scope-user');
  assert.equal(decided.data.tokenId, admin.id);
  assert.ok(!JSON.stringify(full.receipt).includes('mallory'));
  assert.equal(R.verifyReceipt(full.receipt, full.deliverable).outcome, 'verified');
});

test('unauthenticated loopback (auth not required): reads open; an admin write needs the operator secret (r5 R5-1), approver local', async () => {
  delete process.env.CHANDRA_REQUIRE_API_AUTH;
  try {
    assert.equal((await call('GET', '/api/fleet/tools')).status, 200);
    const id = seedApproval();
    assert.equal((await call('POST', `/api/fleet/approvals/${id}`, null, { approve: false })).status, 403, 'a bare loopback request is not the admin operator');
    const res = await fetch(`${base}/api/fleet/approvals/${id}`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Chandra-Operator': operatorSecret() }, body: JSON.stringify({ approve: false }) });
    assert.equal(res.status, 200);
    const row = R.listReceipts({ kind: 'approval', limit: 200 }).find(x => x.approvalId === id);
    const decided = R.getReceipt(row.id).receipt.entries.find(e => e.kind === 'approval.decided');
    assert.equal(decided.actor, 'local');
  } finally { process.env.CHANDRA_REQUIRE_API_AUTH = '1'; }
});

test('approving or cancelling an app build needs admin; creating one needs run', async () => {
  const { apiScopeFor } = await import('../server/mcp/auth.js');
  assert.equal(apiScopeFor('POST', '/api/agent/apps/abc123/approve'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/agent/apps/abc123/cancel/'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/agent/apps'), 'run');
});

// red-team r3 V5 (PoC 4a, F:\Claude-Work\chandra-gauntlet\r3-sec\poc4-scope-phi-host.mjs): these writes act outside
// Chandra (mail, store, public endpoints, chain actions) or read a caller-named file; they needed only 'run'.
test('r3 V5: send, publish, deploy, chain execute and carbon restore need admin', async () => {
  for (const p of ['/api/email/drafts/x/send', '/api/commerce/publish', '/api/distribution/publish', '/api/workflows/x/deploy',
    '/api/workflows/x/undeploy', '/api/chain/runs/x/execute', '/api/carbon/restore', '/API/Email/Drafts/x/Send/', '/api//carbon//restore'])
    assert.equal(apiScopeFor('POST', p), 'admin', p);
  // neighbours that stay 'run'
  for (const p of ['/api/email/drafts', '/api/email/drafts/x', '/api/chain/run', '/api/chain/runs/x/review', '/api/distribution/drafts'])
    assert.equal(apiScopeFor('POST', p), 'run', p);
  // over HTTP with a run token: refused before any handler
  assert.equal((await call('POST', '/api/email/drafts/x/send', run, {})).status, 403);
  assert.equal((await call('POST', '/api/carbon/restore', run, { path: 'C:/Windows/win.ini' })).status, 403);
});

test('r3: new PATs expire in 90 days by default; a non-numeric ttlDays is refused', async () => {
  const { patTtlSeconds, DEFAULT_PAT_TTL_DAYS, installAccessRoutes } = await import('../server/mcp/auth.js');
  assert.equal(DEFAULT_PAT_TTL_DAYS, 90);
  assert.equal(patTtlSeconds(undefined), 90 * 86400);
  assert.equal(patTtlSeconds(''), 90 * 86400);
  assert.equal(patTtlSeconds(7), 7 * 86400);
  assert.equal(patTtlSeconds('30'), 30 * 86400);
  for (const bad of ['abc', '7d', NaN, Infinity, -1, 0, 366, '1e3', {}, [], true]) assert.throws(() => patTtlSeconds(bad), /ttlDays/, String(bad));
  const a2 = express(); a2.use(express.json()); installAccessRoutes(a2);
  const s2 = await new Promise(r => { const s = a2.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const post = body => fetch(`http://127.0.0.1:${s2.address().port}/api/access/tokens`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${admin.token}` }, body: JSON.stringify({ name: NAME, scopes: ['read'], ...body }) });
    const bad = await post({ ttlDays: 'abc' });
    assert.equal(bad.status, 400); assert.match((await bad.json()).error, /ttlDays/);
    const t0 = Date.now();
    const ok = await (await post({})).json();
    const row = db.prepare('SELECT expires_at FROM access_tokens WHERE id = ?').get(ok.id);
    assert.ok(row.expires_at >= t0 + 90 * 86400_000 - 5000 && row.expires_at <= Date.now() + 90 * 86400_000, 'expires in ~90 days');
  } finally { s2.closeAllConnections?.(); s2.close(); }
});
