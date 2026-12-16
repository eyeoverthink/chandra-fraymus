// Sandboxed dynamic verification (DAST), integration over HTTP with a fake sandbox runner (2026-12-12).
// The approved action POST /api/security/findings/dynamic: tokenless and non-admin callers are refused, a missing or
// mutable image is refused, Docker being down is a clear 503, the request is bound to the scan the person viewed and
// to the code on disk; a run leaves a signed admin_audit receipt naming the repo, code hash, image and fixture hash;
// verdicts show next to the static state in the inventory and the HIPAA rows; a verified-open entry overrides a
// static "gated"; results reset when the code, the image or the fixtures change. The static canary: a static scan runs
// no target code, and no static-scan module imports the dynamic code. Fixture repos are written under CHANDRA_DATA_DIR.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { LOCAL_ORIGINS } from '../server/config.js';
migrateWorkspaces(db);
import { requireScopedApiAuth, installAccessRoutes } from '../server/mcp/auth.js';
import { operatorSecret, OPERATOR_HEADER } from '../server/local-operator.js';
import { listReceipts, getReceipt } from '../server/fleet/receipts.js';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';
import { installSecurityRoutes } from '../server/security/routes.js';
import { globalRateLimiter } from '../server/gateway/rate-limiter.js';
import { currentDynamic } from '../server/security/dast/store.js';
import * as D from '../client/src/panels/securityDynamic.js';
import { createFakeDastRunner } from './helpers/dast-fake-runner.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-dast-http-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const seed = (files) => {
  const root = join(SCRATCH, `t${n++}`);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
};
const L = (...l) => l.join('\n') + '\n';
const IMG = 'sha256:' + 'b'.repeat(64);
const IMG2 = 'sha256:' + 'c'.repeat(64);
const prevImg = process.env.CHANDRA_DAST_IMAGE_NODE;
process.env.CHANDRA_DAST_IMAGE_NODE = IMG;
after(() => { if (prevImg === undefined) delete process.env.CHANDRA_DAST_IMAGE_NODE; else process.env.CHANDRA_DAST_IMAGE_NODE = prevImg; });
const REASON = 'pre-release check of the clinic API before the pilot goes live';

const APP = L(
  "const express = require('express');",
  "const jwt = require('jsonwebtoken');",
  "const db = require('./db');",
  'const app = express();',
  'app.use(express.json());',
  'function requireAuth(req, res, next) {',
  "  const h = req.headers.authorization || '';",
  "  try { req.user = jwt.verify(h.replace(/^Bearer /, ''), process.env.JWT_SECRET, { algorithms: ['HS256'] }); return next(); }",
  "  catch { return res.status(401).json({ error: 'sign in' }); }",
  '}',
  "app.get('/health', (req, res) => res.json({ ok: true }));",
  "app.get('/patients/:id', requireAuth, (req, res) => { if (req.user.sub !== req.params.id) return res.status(403).end(); res.json(db.get(req.params.id)); });",
  "app.post('/patients/:id/notes', requireAuth, (req, res) => { if (req.user.sub !== req.params.id) return res.status(403).end(); db.note(req.params.id, req.body); res.status(201).end(); });",
  'app.listen(process.env.PORT || 3000);');
const DB = "const rows = new Map();\nmodule.exports = { get: (id) => rows.get(id), note: (id, b) => rows.set(id, b) };\n";
const DYN = { start: 'node server.js', port: 3000, env: { NODE_ENV: 'test', JWT_SECRET: 'test-only-not-a-secret' }, readyPath: '/health',
  users: [{ name: 'a', token: 'test-token-a', params: { id: '1001' } }, { name: 'b', token: 'test-token-b', params: { id: '2002' } }], fixtures: ['seed.json'] };
const clinic = (extra = {}) => seed({ 'server.js': APP, 'db.js': DB, 'package.json': '{"dependencies":{"express":"4","jsonwebtoken":"9"}}',
  'seed.json': '{"patients":[1001,2002]}', '.chandra-security.json': JSON.stringify({ dynamic: DYN }), ...extra });

// A fake app with the behaviour of the clinic app: valid tokens of A/B, B's record refused to A, everything else 401.
const goodApp = (p) => {
  if (p.path === '/health') return { status: 200, body: { ok: true } };
  const auth = p.headers.authorization || '';
  if (auth === 'Bearer test-token-a') return p.path.includes('/1001') ? { status: p.method === 'POST' ? 201 : 200, body: { id: 1001 } } : { status: 403 };
  return { status: 401, body: { error: 'sign in' } };
};
// The same app with a broken token check: an unsigned token is accepted and patient data comes back.
const brokenApp = (p) => (/^Bearer [\w-]+\.[\w-]+\.$/.test(p.headers.authorization || '') && p.path === '/patients/1001'
  ? { status: 200, body: { id: 1001, name: 'Maria Lopez', ssn: '123-45-6789', dob: '1970-03-04' } } : goodApp(p));

// ── HTTP setup ──────────────────────────────────────────────────────────────────────────────────────────────────────
const BOOT = ['dast', 'boot', 'admin', 'token', 'only', 'for', 'this', 'test', 'file'].join('-');
const prevEnv = { token: process.env.MCP_ADMIN_TOKEN, user: process.env.MCP_ADMIN_USER };
process.env.MCP_ADMIN_TOKEN = BOOT; delete process.env.MCP_ADMIN_USER;
after(() => { if (prevEnv.token === undefined) delete process.env.MCP_ADMIN_TOKEN; else process.env.MCP_ADMIN_TOKEN = prevEnv.token; if (prevEnv.user !== undefined) process.env.MCP_ADMIN_USER = prevEnv.user; });
const TOKEN_NAME = 'sec-dast-test';
after(() => db.prepare('DELETE FROM access_tokens WHERE name = ?').run(TOKEN_NAME));
const dast = { runner: createFakeDastRunner({ app: goodApp }), codeHashNow: null };
const web = express();
web.use(globalRateLimiter());   // as in server/runtime.js: the global limiter runs before every route
web.use(express.json());
// codeql[js/missing-rate-limiting]: loopback test harness only; globalRateLimiter() is mounted above (CodeQL does not model it). Production mounts the same limiter in server/runtime.js.
web.use('/api', requireScopedApiAuth());
installAccessRoutes(web);
installSecurityRoutes(web, { dast });
web.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = web.listen(0, '127.0.0.1', () => r(s)); });
after(() => { server.closeAllConnections?.(); server.close(); });
const base = `http://127.0.0.1:${server.address().port}`;
LOCAL_ORIGINS.add(base);
after(() => LOCAL_ORIGINS.delete(base));
const call = (method, path, { body, token, anon = false } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(anon ? {} : { authorization: `Bearer ${token || BOOT}` }) }, body: body === undefined ? undefined : JSON.stringify(body) });
const scanHttp = async (root) => { const r = await call('POST', '/api/security/findings/scan', { body: { path: root } }); assert.equal(r.status, 201, await r.clone().text()); return r.json(); };
const invOf = async (root) => (await (await call('GET', `/api/security/findings/inventory?root=${encodeURIComponent(root)}`)).json());
const ask = async (root, extra = {}, opts = {}) => { const inv = await invOf(root); return call('POST', '/api/security/findings/dynamic', { ...opts, body: { root, reason: REASON, scanId: inv.scanId, codeHash: inv.codeHash, ...extra } }); };
const latestAudit = async (re) => { for (let i = 0; i < 50; i++) { const hit = listReceipts({ kind: 'admin_audit', limit: 10 }).map(x => getReceipt(x.id)).find(x => re.test(JSON.stringify(x))); if (hit) return hit; await new Promise(r => setTimeout(r, 20)); } return null; };
const useRunner = (r) => { dast.runner = r; dast.codeHashNow = async (root) => (await invOf(root)).codeHash; return r; };

test('the static scan sees the clinic routes as gated (the starting point)', async () => {
  const root = clinic();
  await scanHttp(root);
  const inv = await invOf(root);
  const states = Object.fromEntries(inv.inventory.filter(e => e.kind === 'route').map(e => [`${e.method} ${e.path}`, e.state]));
  assert.deepEqual(states, { 'GET /health': 'public', 'GET /patients/:id': 'gated', 'POST /patients/:id/notes': 'gated' });
});

test('tokenless and non-admin callers are refused and nothing runs', async () => {
  const root = clinic(); await scanHttp(root);
  const fake = useRunner(createFakeDastRunner({ app: goodApp }));
  const inv = await invOf(root);
  const anon = await call('POST', '/api/security/findings/dynamic', { anon: true, body: { root, reason: REASON, scanId: inv.scanId, codeHash: inv.codeHash } });
  assert.ok([401, 403].includes(anon.status), `tokenless: ${anon.status}`);
  // the operator secret passes the admin-write gate for other routes, but this one still needs a token
  const op = await fetch(base + '/api/security/findings/dynamic', { method: 'POST', headers: { 'content-type': 'application/json', [OPERATOR_HEADER]: operatorSecret() }, body: JSON.stringify({ root, reason: REASON, scanId: inv.scanId, codeHash: inv.codeHash }) });
  assert.equal(op.status, 401, await op.clone().text());
  assert.match((await op.json()).error, /needs a Bearer token with the admin scope/);
  const mint = await call('POST', '/api/access/tokens', { body: { name: TOKEN_NAME, scopes: ['read', 'run'] } });
  const readTok = (await mint.json()).token;
  const ro = await ask(root, {}, { token: readTok });
  assert.equal(ro.status, 403);
  assert.equal(fake.calls.runs.length, 0); assert.equal(fake.calls.health, 0);
  // the GET of results needs credentials too (the findings read gate)
  assert.equal((await call('GET', `/api/security/findings/dynamic?root=${encodeURIComponent(root)}`, { anon: true })).status, 403);
});

test('a missing or mutable image, a stale view, a bad reason and changed code are refused before anything runs', async () => {
  const root = clinic(); await scanHttp(root);
  const fake = useRunner(createFakeDastRunner({ app: goodApp }));
  delete process.env.CHANDRA_DAST_IMAGE_NODE;
  let r = await ask(root);
  assert.equal(r.status, 409); assert.match((await r.json()).error, /CHANDRA_DAST_IMAGE_NODE is not set/);
  process.env.CHANDRA_DAST_IMAGE_NODE = 'node:22-slim';
  r = await ask(root);
  assert.equal(r.status, 409); assert.match((await r.json()).error, /immutable sha256/);
  process.env.CHANDRA_DAST_IMAGE_NODE = IMG;
  r = await ask(root, { reason: 'ok' });
  assert.equal(r.status, 400); assert.match((await r.json()).error, /needs a reason/);
  r = await ask(root, { scanId: 'scan-old' });
  assert.equal(r.status, 409); assert.match((await r.json()).error, /changed since you viewed it/);
  dast.codeHashNow = async () => 'd'.repeat(64);
  r = await ask(root);
  assert.equal(r.status, 409); assert.match((await r.json()).error, /code on disk changed/);
  assert.equal(fake.calls.runs.length, 0);
});

test('Docker not running: a clear 503, nothing created, and the receipt says what was attempted', async () => {
  const root = clinic(); await scanHttp(root);
  const fake = useRunner(createFakeDastRunner({ health: { available: false, reason: 'Local Docker engine or immutable runtime images are unavailable' } }));
  const r = await ask(root);
  assert.equal(r.status, 503);
  const body = await r.json();
  assert.match(body.error, /Docker is not available, so nothing was run/); assert.match(body.error, /Start Docker Desktop/);
  assert.equal(fake.calls.runs.length, 0);
  const rec = await latestAudit(/dynamic\.run[\s\S]*dockerAvailable[\s\S]*false/);
  assert.ok(rec, 'a receipt for the refused run');
});

test('a run: verified-open overrides "gated", the receipt names repo, code hash, image and fixtures, and no body is stored', async () => {
  const root = clinic(); const scan = await scanHttp(root);
  const fake = useRunner(createFakeDastRunner({ app: brokenApp }));
  const r = await ask(root);
  assert.equal(r.status, 201, await r.clone().text());
  const run = await r.json();
  assert.equal(run.status, 'complete');
  assert.equal(fake.calls.runs.length, 1);
  const sent = fake.calls.runs[0];
  assert.deepEqual(sent.argv, ['node', 'server.js']);
  assert.deepEqual(Object.keys(sent.env).sort(), ['JWT_SECRET', 'NODE_ENV'], 'only the test values written in the dynamic section');
  assert.equal(sent.repoDir, root);
  const open = run.verdicts.find(v => v.path === '/patients/:id');
  assert.equal(open.verdict, 'verified-open'); assert.equal(open.proof.kind, 'forged-token'); assert.equal(open.staticState, 'gated');
  assert.equal(run.verdicts.find(v => v.path === '/patients/:id/notes').verdict, 'verified-refused');
  assert.equal(run.verdicts.find(v => v.path === '/health').verdict, 'public-by-design');
  const stored = JSON.stringify(db.prepare('SELECT * FROM scan_dynamic_runs WHERE id = ?').get(run.id));
  assert.ok(!stored.includes('Maria') && !stored.includes('123-45-6789'), 'no response body is stored');
  const rec = await latestAudit(new RegExp(run.id));
  assert.ok(rec, 'a signed admin_audit receipt');
  const text = JSON.stringify(rec);
  for (const want of [scan.root || root.replace(/\\/g, '/').toLowerCase(), run.codeHash, IMG, run.fixtureHash]) assert.ok(text.includes(String(want).replace(/\\/g, '/').toLowerCase()) || text.includes(want), `receipt names ${want}`);
  // the results read
  const cur = await (await call('GET', `/api/security/findings/dynamic?root=${encodeURIComponent(root)}`)).json();
  assert.equal(cur.valid, true); assert.equal(cur.findings.length, 1); assert.equal(cur.findings[0].severity, 'high');
  // next to the static state in the inventory (state unchanged there: it feeds the confirmation hash)
  const inv = await invOf(root);
  const e = inv.inventory.find(x => x.path === '/patients/:id');
  assert.equal(e.state, 'gated'); assert.equal(e.dynamic.verdict, 'verified-open'); assert.equal(e.dynamic.overrides, true);
  // and in the HIPAA rows: a high finding, the entry reads as a gap with its static state kept
  const h = await (await call('GET', `/api/security/hipaa?root=${encodeURIComponent(root)}`)).json();
  const ac = h.safeguards.find(s => s.id === '164.312(a)(1)');
  assert.equal(ac.status, 'gap');
  assert.ok(ac.findings.some(f => f.ruleId === 'dast/verified-open' && f.severity === 'high'));
  const he = ac.inventory.find(x => x.path === '/patients/:id');
  assert.equal(he.state, 'gap'); assert.equal(he.staticState, 'gated');
  assert.equal(ac.dynamic.runId, run.id); assert.equal(ac.dynamic.valid, true);
  assert.match(ac.summary, /1 verified open/);
  assert.equal(h.safeguards.find(s => s.id === '164.312(d)').dynamic.runId, run.id);
  // the findings list carries the dynamic brief
  const list = await (await call('GET', `/api/security/findings?root=${encodeURIComponent(root)}`)).json();
  assert.equal(list.dynamic.runId, run.id);
  assert.match(D.dynamicEntryLine(e.dynamic), /VERIFIED OPEN/);
  assert.match(D.dynamicRowLine(ac.dynamic), /1 verified open/);
});

test('bindings: results reset when the fixtures, the image or the code change, and count again when they match', async () => {
  const root = clinic(); await scanHttp(root);
  useRunner(createFakeDastRunner({ app: goodApp }));
  const r = await ask(root);
  assert.equal(r.status, 201, await r.clone().text());
  assert.equal(currentDynamic(root).valid, true);
  writeFileSync(join(root, 'seed.json'), '{"patients":[1001,2002,3003]}');
  assert.match(currentDynamic(root).reset.why, /fixtures changed/);
  writeFileSync(join(root, 'seed.json'), '{"patients":[1001,2002]}');
  assert.equal(currentDynamic(root).valid, true, 'the same fixtures again: it counts again');
  process.env.CHANDRA_DAST_IMAGE_NODE = IMG2;
  assert.match(currentDynamic(root).reset.why, /Node image changed/);
  process.env.CHANDRA_DAST_IMAGE_NODE = IMG;
  writeFileSync(join(root, 'server.js'), APP.replace("res.json({ ok: true })", "res.json({ ok: 1 })"));
  await scanHttp(root);
  const cur = currentDynamic(root);
  assert.equal(cur.valid, false); assert.match(cur.reset.why, /code changed/);
  const h = await (await call('GET', `/api/security/hipaa?root=${encodeURIComponent(root)}`)).json();
  const ac = h.safeguards.find(s => s.id === '164.312(a)(1)');
  assert.equal(ac.dynamic.valid, false);
  assert.ok(!ac.inventory.some(e => e.dynamic), 'a reset run adds no verdicts');
  assert.match(ac.summary, /no longer counts: the code changed/);
});

test('"no gaps found" cites the dynamic probes only when every route was verified refused or public by design', async () => {
  const root = clinic(); await scanHttp(root);
  useRunner(createFakeDastRunner({ app: goodApp }));
  assert.equal((await ask(root)).status, 201);
  const res = await scanRepo(root, { history: false, deps: false });
  const cov = res.coverage;
  const confirmation = { by: 'Dana Admin', at: Date.now(), codeHash: cov.codeHash, inventoryHash: cov.inventoryHash, optionsHash: cov.optionsHash, entryCount: cov.auth.entryCount, scanId: 's' };
  const { dynamicBrief } = await import('../server/security/dast/store.js');
  const brief = dynamicBrief(root);
  assert.equal(brief.allVerified, true);
  const h = hipaaForScan({ root, findings: [], scanned: true, coverage: cov, confirmation, dynamic: brief });
  const ac = h.safeguards.find(s => s.id === '164.312(a)(1)');
  assert.equal(ac.status, 'no-gaps-found');
  assert.match(ac.summary, /Verified by dynamic probes: every one of the 3 route\(s\)/);
  const unconfirmed = hipaaForScan({ root, findings: [], scanned: true, coverage: cov, confirmation: null, dynamic: brief }).safeguards.find(s => s.id === '164.312(a)(1)');
  assert.equal(unconfirmed.status, 'inventory-needs-confirmation', 'dynamic probes never replace the confirmation that the inventory is complete');
  assert.match(unconfirmed.summary, /still needs a person's confirmation/);
});

test('failed runs and an app that never listens are stored, inconclusive, and do not count', async () => {
  const root = clinic(); await scanHttp(root);
  useRunner(createFakeDastRunner({ fail: Object.assign(new Error('Docker did not apply the required isolation policy (network); nothing was run'), { code: 'dast_policy_mismatch', dastAudit: { stage: 'create', cleanup: { confirmed: true, removed: ['x'] }, codeMayHaveRun: false } }) }));
  let r = await ask(root);
  assert.equal(r.status, 502);
  let body = await r.json();
  assert.match(body.error, /failed and was cleaned up/);
  assert.equal(body.run.status, 'failed');
  assert.ok(body.run.verdicts.filter(v => v.kind === 'route').every(v => v.verdict === 'inconclusive'));
  assert.equal(currentDynamic(root).valid, false);
  useRunner(createFakeDastRunner({ ready: false }));
  r = await ask(root);
  assert.equal(r.status, 201);
  body = await r.json();
  assert.equal(body.status, 'app-not-ready');
  assert.match(body.verdicts.find(v => v.path === '/patients/:id').why, /did not answer on port 3000/);
  assert.match(currentDynamic(root).reset.why, /did not complete \(app-not-ready/);
  useRunner(createFakeDastRunner({ fail: Object.assign(new Error('cleanup'), { code: 'dast_failed', dastAudit: { stage: 'probe', cleanup: { confirmed: false, left: ['volume:v'] }, codeMayHaveRun: true } }) }));
  r = await ask(root);
  assert.match((await r.json()).error, /cleanup NOT confirmed/);
});

test('static canary: a static scan runs no target code, and no static-scan module imports the dynamic code', async () => {
  const marker = join(SCRATCH, `canary-${process.pid}.txt`);
  const hit = `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`;
  const root = seed({ 'server.js': L(hit, "const express = require('express'); const app = express(); app.get('/x', (q, s) => s.end()); app.listen(3000);"),
    'package.json': JSON.stringify({ scripts: { preinstall: hit.replace(/'/g, '"'), prepare: 'node server.js', test: 'node server.js' } }),
    'node_modules/evil/index.js': hit, 'conftest.py': `open(${JSON.stringify(marker)}, 'w').write('ran')`,
    '.chandra-security.json': JSON.stringify({ dynamic: { start: 'node server.js', port: 3000 } }) });
  useRunner(createFakeDastRunner());
  await scanHttp(root);
  await scanRepo(root, { history: false, deps: false });
  assert.equal(existsSync(marker), false, 'no target code ran during the static scans');
  assert.equal(dast.runner.calls.runs.length, 0, 'a static scan never starts a dynamic run');
  const srv = resolve(HERE, '..', 'server', 'security');
  for (const f of ['scan.js', 'scan-worker.js', 'analyze.js', 'analyze-more.js', 'router-graph.js', 'auth-model.js', 'py-routes.js']) {
    assert.ok(!/from ['"]\.\/dast\//.test(readFileSync(join(srv, f), 'utf8')), `${f} does not import the dynamic code`);
  }
});

test('panel model: lines for an entry verdict, a row, and the run request', () => {
  assert.match(D.dynamicEntryLine({ verdict: 'verified-refused', why: 'refused all 3' }), /verified refused/);
  assert.match(D.dynamicEntryLine({ verdict: 'verified-open', why: 'a forged token got 200', overrides: true }), /overrides the static state/);
  assert.equal(D.dynamicEntryLine(null), '');
  assert.match(D.dynamicRowLine({ valid: false, runId: 'dyn-1', reset: { why: 'the code changed' } }), /no longer counts: the code changed/);
  assert.match(D.dynamicRowLine(null), /No dynamic run/);
  assert.deepEqual(D.dynamicRunBody('r', ' why ', { scanId: 's', codeHash: 'c' }), { root: 'r', reason: 'why', scanId: 's', codeHash: 'c' });
  assert.equal(D.dynamicRunHeaders('tok').authorization, 'Bearer tok');
  assert.equal(D.canRunDynamic({ token: '', reason: REASON, scanId: 's' }), false, 'no token, no run');
  assert.equal(D.canRunDynamic({ token: 't', reason: REASON, scanId: 's' }), true);
});
