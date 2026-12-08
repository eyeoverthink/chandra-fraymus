// Loopback trust (2026-12-07): a loopback socket used to mean "the local operator, no token", which also let every
// remote user behind a same-host reverse proxy or tunnel in as admin. Now a request with proxy headers is not trusted,
// CHANDRA_LOOPBACK_TRUST=0 turns loopback trust off, and a loopback request that sends a valid token is that token's user.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { createToken, requireScopedApiAuth, loopbackTrusted, authRequired } from '../server/mcp/auth.js';
import { operatorSecret, UI_COOKIE, uiCookieValue, UI_HEADER, uiHeaderToken } from '../server/local-operator.js';
import { LOCAL_ORIGINS } from '../server/config.js';
const { installFleetRoutes } = await import('../server/fleet/routes.js');
const R = await import('../server/fleet/receipts.js');

const ENV = ['CHANDRA_REQUIRE_API_AUTH', 'CHANDRA_LOOPBACK_TRUST'];
const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
beforeEach(() => { for (const k of ENV) delete process.env[k]; });

const app = express();
app.use(express.json());
app.use('/api', requireScopedApiAuth());
app.get('/api/whoami', (req, res) => res.json({ principal: req.principal?.userId || null }));
installFleetRoutes(app);
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const NAME = 'loopback-trust-test';
const admin = createToken('loop-admin', NAME, ['admin']);
const read = createToken('loop-reader', NAME, ['read']);

after(() => {
  db.prepare('DELETE FROM access_tokens WHERE name = ?').run(NAME);
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  server.closeAllConnections?.();
  server.close();
});

const call = (method, path, { token, headers = {}, body } = {}) => fetch(base + path, {
  method,
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token.token}` } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined,
});

function seedApproval() {
  const thread = randomUUID(), runId = randomUUID(), id = randomUUID(), t = Date.now();
  db.prepare('INSERT INTO threads (id, user_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(thread, 'system', 'concierge', 'loopback test', t, t);
  db.prepare("INSERT INTO runs (id, thread_id, user_id, status, provider, model, steps, created_at, updated_at) VALUES (?, ?, ?, 'awaiting_approval', 'ollama', 'concierge:default', 1, ?, ?)").run(runId, thread, 'system', t, t);
  db.prepare("INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at) VALUES (?, ?, ?, 'system', 'c1', 'no.such.tool', '{}', 'pending', ?)").run(id, runId, thread, t);
  return id;
}
const decidedActor = id => {
  const row = R.listReceipts({ kind: 'approval', limit: 200 }).find(x => x.approvalId === id);
  return R.getReceipt(row.id).receipt.entries.find(e => e.kind === 'approval.decided').actor;
};

test('loopbackTrusted / authRequired unit rules', () => {
  const req = (addr, headers = {}) => ({ socket: { remoteAddress: addr }, headers });
  assert.equal(loopbackTrusted(req('127.0.0.1')), true);
  assert.equal(loopbackTrusted(req('::1')), true);
  assert.equal(loopbackTrusted(req('10.0.0.5')), false);
  assert.equal(loopbackTrusted(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4' })), false);
  assert.equal(loopbackTrusted(req('127.0.0.1', { forwarded: 'for=1.2.3.4' })), false);
  assert.equal(loopbackTrusted(req('127.0.0.1', { 'x-real-ip': '1.2.3.4' })), false);
  assert.equal(loopbackTrusted(req('127.0.0.1', { 'x-forwarded-for': '' })), false, 'an empty header still marks a proxy');
  assert.equal(authRequired(req('127.0.0.1')), false);
  process.env.CHANDRA_LOOPBACK_TRUST = '0';
  assert.equal(loopbackTrusted(req('127.0.0.1')), false);
  assert.equal(authRequired(req('127.0.0.1')), true);
  process.env.CHANDRA_LOOPBACK_TRUST = '1';
  assert.equal(authRequired(req('127.0.0.1')), false);
});

test('plain loopback, no env, no token: reads work; admin writes need the home screen or the operator secret (r5 R5-1)', async () => {
  const who = await call('GET', '/api/whoami');
  assert.equal(who.status, 200);
  assert.equal((await who.json()).principal, null);
  const id = seedApproval();
  assert.equal((await call('POST', `/api/fleet/approvals/${id}`, { body: { approve: false } })).status, 403, 'bare: not the admin operator');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(id).status, 'pending');
  assert.equal((await call('POST', `/api/fleet/approvals/${id}`, { headers: { 'sec-fetch-site': 'same-origin', origin: base }, body: { approve: false } })).status, 403, 'r6 H-2: a forged same-origin header without the page cookie');
  const res = await call('POST', `/api/fleet/approvals/${id}`, { headers: { 'sec-fetch-site': 'same-origin', origin: [...LOCAL_ORIGINS][0], cookie: `${UI_COOKIE}=${uiCookieValue()}`, [UI_HEADER]: uiHeaderToken() }, body: { approve: false } });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(decidedActor(id), 'local');
  const id2 = seedApproval();
  const cli = await call('POST', `/api/fleet/approvals/${id2}`, { headers: { 'X-Chandra-Operator': operatorSecret() }, body: { approve: false } });
  assert.equal(cli.status, 200, await cli.clone().text());
  assert.equal(decidedActor(id2), 'local');
});

test('X-Forwarded-For / Forwarded / X-Real-IP on loopback: 401 without a token, ok with one', async () => {
  for (const h of [{ 'x-forwarded-for': '203.0.113.9' }, { forwarded: 'for=203.0.113.9' }, { 'x-real-ip': '203.0.113.9' }]) {
    const res = await call('GET', '/api/whoami', { headers: h });
    assert.equal(res.status, 401, JSON.stringify(h));
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    const id = seedApproval();
    assert.equal((await call('POST', `/api/fleet/approvals/${id}`, { headers: h, body: { approve: true } })).status, 401);
    assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(id).status, 'pending', 'a proxied caller decides nothing');
    assert.equal((await call('GET', '/api/whoami', { headers: h, token: read })).status, 200);
    assert.equal((await call('POST', `/api/fleet/approvals/${id}`, { headers: h, token: read, body: { approve: false } })).status, 403, 'scopes still apply');
  }
});

test('CHANDRA_LOOPBACK_TRUST=0: loopback needs a token', async () => {
  process.env.CHANDRA_LOOPBACK_TRUST = '0';
  assert.equal((await call('GET', '/api/whoami')).status, 401);
  const ok = await call('GET', '/api/whoami', { token: read });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).principal, 'loop-reader');
});

test("loopback with a valid token: req.principal is the token's user and the approver is that user, not body.userId", async () => {
  const who = await call('GET', '/api/whoami', { token: admin });
  assert.equal((await who.json()).principal, 'loop-admin');
  const id = seedApproval();
  const res = await call('POST', `/api/fleet/approvals/${id}`, { token: admin, body: { approve: false, userId: 'mallory' } });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(decidedActor(id), 'loop-admin');
});

test('loopback with a bad or under-scoped token, auth not required: passes as the local operator (no principal)', async () => {
  const bad = await call('GET', '/api/whoami', { headers: { authorization: 'Bearer cf_nope' } });
  assert.equal(bad.status, 200);
  assert.equal((await bad.json()).principal, null);
  const id = seedApproval();
  assert.equal((await call('POST', `/api/fleet/approvals/${id}`, { token: read, body: { approve: false } })).status, 403, 'an under-scoped token is not the operator either (r5 R5-1)');
  const res = await call('POST', `/api/fleet/approvals/${id}`, { token: read, headers: { 'X-Chandra-Operator': operatorSecret() }, body: { approve: false } });
  assert.equal(res.status, 200, 'a read token does not become the approver of an admin route; the local operator does');
  assert.equal(decidedActor(id), 'local');
});
