// R1-07: an engagement record — scope, window, and who authorised it (the authenticated identity, never a body field) —
// and a guard that refuses an out-of-scope or out-of-window target before any packet leaves.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const S = await import('../server/security/scope.js');
const { installSecurityRoutes } = await import('../server/security/routes.js');
const { verifyReceipt } = await import('../server/fleet/receipts.js');

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 7, 12);
const operator = { userId: 'vaughn', scopes: ['admin'], via: 'pat-test', tokenId: 'tok-1' };

function eng(over = {}) {
  return S.createEngagement({ client: 'Acme', title: 'Acme web test', targets: ['app.acme.test', '*.staging.acme.test', '10.20.0.0/16', 'https://portal.acme.test/api/'],
    exclude: ['admin.staging.acme.test'], startsAt: T0 - HOUR, endsAt: T0 + 24 * HOUR, ...over }, { principal: operator, now: T0 });
}

test('scope rules: exact host, wildcard subdomains (not the apex), CIDR, URL path prefix, exclusions win', () => {
  const e = eng();
  const ok = t => S.checkTarget(e.id, t, { now: T0 }).allowed;
  assert.equal(ok('app.acme.test'), true);
  assert.equal(ok('https://APP.acme.test./login'), true, 'case and trailing dot are normalised');
  assert.equal(ok('www.staging.acme.test'), true);
  assert.equal(ok('staging.acme.test'), false, 'a wildcard does not cover its apex');
  assert.equal(ok('admin.staging.acme.test'), false, 'an exclusion wins over a wildcard');
  assert.equal(ok('app.acme.test.evil.example'), false, 'a look-alike suffix is not in scope');
  assert.equal(ok('evilapp.acme.test'), false);
  assert.equal(ok('10.20.255.7'), true);
  assert.equal(ok('10.21.0.1'), false);
  assert.equal(ok('https://portal.acme.test/api/users'), true);
  assert.equal(ok('https://portal.acme.test/apix'), false, 'path prefixes end at a segment boundary');
  assert.equal(ok('http://portal.acme.test/api/users'), false, 'another scheme is another target');
  assert.equal(ok('portal.acme.test'), false, 'a URL rule does not authorise the whole host');
  assert.equal(ok(''), false);
});

test('an engagement needs a client, targets and a window; the window is enforced at check time', () => {
  assert.throws(() => S.createEngagement({ client: 'A', targets: [], startsAt: T0, endsAt: T0 + HOUR }, { principal: operator, now: T0 }), /target/);
  assert.throws(() => S.createEngagement({ client: 'A', targets: ['a.test'] }, { principal: operator, now: T0 }), /window/);
  assert.throws(() => S.createEngagement({ client: 'A', targets: ['a.test'], startsAt: T0, endsAt: T0 - 1 }, { principal: operator, now: T0 }), /window/);
  assert.throws(() => S.createEngagement({ client: 'A', targets: ['0.0.0.0/0'], startsAt: T0, endsAt: T0 + HOUR }, { principal: operator, now: T0 }), /too wide/);
  const e = eng();
  assert.equal(S.checkTarget(e.id, 'app.acme.test', { now: T0 + 25 * HOUR }).allowed, false);
  assert.match(S.checkTarget(e.id, 'app.acme.test', { now: T0 + 25 * HOUR }).reason, /expired/);
  assert.match(S.checkTarget(e.id, 'app.acme.test', { now: T0 - 2 * HOUR }).reason, /not started/);
  S.revokeEngagement(e.id, { principal: operator, now: T0 });
  assert.match(S.checkTarget(e.id, 'app.acme.test', { now: T0 }).reason, /revoked/);
  assert.match(S.checkTarget('no-such', 'app.acme.test', { now: T0 }).reason, /no such engagement/);
});

test('guardedRequest: an out-of-scope or expired target is refused before any packet is sent', async () => {
  const e = eng();
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return new Response('hi', { status: 200 }); };
  await assert.rejects(S.guardedRequest(e.id, 'https://other.example/', { fetchImpl, now: T0 }), /out of scope/);
  await assert.rejects(S.guardedRequest(e.id, 'https://app.acme.test/', { fetchImpl, now: T0 + 48 * HOUR }), /expired/);
  assert.equal(calls.length, 0, 'no request was made for a refused target');
  const r = await S.guardedRequest(e.id, 'https://app.acme.test/', { fetchImpl, now: T0 });
  assert.equal(r.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.redirect, 'manual', 'redirects are not followed out of scope');
  assert.ok(calls[0].opts.signal, 'every request has a timeout');
  const log = S.scopeEvents(e.id);
  assert.equal(log.filter(x => !x.allowed).length, 2);
  assert.equal(log.filter(x => x.allowed).length, 1);
});

test('the authoriser is the authenticated identity, the authorisation is signed, and only admin may authorise', async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { const h = req.headers['x-test-principal']; if (h) req.principal = JSON.parse(h); next(); });
  installSecurityRoutes(app);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  after(() => { server.closeAllConnections?.(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, principal) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(principal ? { 'x-test-principal': JSON.stringify(principal) } : {}) }, body: JSON.stringify(body) });
  const body = { client: 'Acme', title: 't', targets: ['app.acme.test'], startsAt: Date.now() - HOUR, endsAt: Date.now() + HOUR, authorisedBy: 'mallory', clientContact: 'ciso@acme.test' };

  const runOnly = await post('/api/security/engagements', body, { userId: 'bot', scopes: ['run'], via: 'pat' });
  assert.equal(runOnly.status, 403);

  const res = await post('/api/security/engagements', body, operator);
  assert.equal(res.status, 201);
  const e = await res.json();
  assert.equal(e.authorisedBy, 'vaughn', 'body.authorisedBy is ignored when a token decided');
  assert.equal(e.authenticated, true);
  assert.equal(e.via, 'pat-test');
  assert.equal(e.clientContact.value, 'ciso@acme.test');
  assert.equal(e.clientContact.verified, false);
  const auth = S.getEngagement(e.id, { full: true }).authorisation;
  assert.equal(verifyReceipt(auth.receipt, auth.deliverable).outcome, 'verified');
  assert.equal(auth.body.authorisedBy, 'vaughn');
  assert.equal(auth.receipt.entries.find(x => x.kind === 'engagement.authorised').data.authorisedBy, 'vaughn', 'the authoriser is a signed entry');

  const local = await (await post('/api/security/engagements', body, null)).json();
  assert.equal(local.authenticated, false, 'an unauthenticated loopback operator is recorded as such');
  assert.equal(local.authorisedBy, 'local-operator');

  const chk = await (await post(`/api/security/engagements/${e.id}/check`, { target: 'other.example' })).json();
  assert.equal(chk.allowed, false);
  const list = await (await fetch(base + '/api/security/engagements')).json();
  assert.ok(list.engagements.some(x => x.id === e.id));
});

test('fleet tools: schemas pass the runtime check, agents cannot authorise, a finding from a run links that run', async () => {
  const { createSecurityTools } = await import('../server/security/routes.js');
  const { checkSchema } = await import('../server/agent/schema.js');
  const tools = createSecurityTools();
  for (const t of tools) { checkSchema(t.parameters); assert.equal(t.risk, 'safe', t.name); }
  assert.ok(!tools.some(t => /create|authori[sz]e/.test(t.name)), 'no tool creates an engagement');
  const by = Object.fromEntries(tools.map(t => [t.name, t]));
  const e = S.createEngagement({ client: 'Acme', targets: ['app.acme.test'], startsAt: Date.now() - HOUR, endsAt: Date.now() + HOUR }, { principal: operator });
  const out = await by['security.engagement'].execute({ args: { mode: 'check', id: e.id, target: 'other.example' } });
  assert.equal(out.allowed, false);
  const refused = await by['security.finding'].execute({ args: { id: e.id, title: 't', severity: 'low', target: 'other.example' } }, { runId: 'r-x', agentId: 'tycho' });
  assert.match(refused.error, /out of scope/);
  const f = await by['security.finding'].execute({ args: { id: e.id, title: 'Open admin login', severity: 'high', target: 'app.acme.test', category: 'authentication' } }, { runId: 'r-tool-1', agentId: 'tycho' });
  assert.equal(f.runId, 'r-tool-1');
  assert.equal(f.recordedBy, 'tycho');
  const pack = await by['security.evidence_pack'].execute({ args: { id: e.id } });
  assert.equal(pack.verified, true);
});
