// Gauntlet round 6 security (2026-12-08), F:\Claude-Work\chandra-gauntlet\r6-sec.md — each finding as a regression test.
//   H-1 a model-written app test (node --permission --allow-net) read and ran Chandra's loopback API and reached the
//       internet; now it runs with no network at all, and while it runs every tokenless loopback request must prove it
//       is not that child
//   H-2 a forged `Sec-Fetch-Site: same-origin` from any local process was the admin operator; now the browser path also
//       needs Chandra's HttpOnly SameSite=Strict page cookie (and, with CHANDRA_UI_PAIRING=1, the cookie needs the secret)
//   M-1 admin writes left no audit trail; now each one appends a chained signed 'admin_audit' receipt naming the principal
//   M-2 /api/command started every run as 'local'; now it is the token's user
//   M-3 the app shell had no Content-Security-Policy
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import { db } from '../server/db.js';
import { LOCAL_ORIGINS } from '../server/config.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { createToken, requireScopedApiAuth, installAccessRoutes, localAdminWriteProblem, sandboxWindowProblem, authorizeUpgrade } from '../server/mcp/auth.js';
import { operatorSecret, beginSandboxedRun, sandboxedRunsActive, uiCookieValue, UI_COOKIE, OPERATOR_HEADER, INTERNAL_HEADER, internalHeaders, installSelfFetchCredentials, isSelfUrl } from '../server/local-operator.js';
import { runConstrained, permissionTestArgs, sandboxedArgv, defaultNpm } from '../server/agent/app-builder.js';
import { installStatic, installUiSession, APP_SHELL_CSP } from '../server/static.js';
import { installCommandRouter } from '../server/command-router.js';
import { verifyChain, listReceipts, getReceipt } from '../server/fleet/receipts.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'r6-sec-'));
const TOKEN_NAME = 'r6-sec-test';
after(() => {
  db.prepare('DELETE FROM access_tokens WHERE name = ? OR user_id IN (?, ?)').run(TOKEN_NAME, 'r6-admin', 'r6-runner');
  rmSync(SCRATCH, { recursive: true, force: true });
});
const admin = createToken('r6-admin', TOKEN_NAME, ['admin']);
const runner = createToken('r6-runner', TOKEN_NAME, ['read', 'run']);
const SECRET = operatorSecret();

const DIST = join(SCRATCH, 'dist');
mkdirSync(join(DIST, 'assets'), { recursive: true });
writeFileSync(join(DIST, 'index.html'), '<!doctype html><title>Chandra</title><script type="module" src="/partner/assets/a.js"></script><div id="root"></div>');
writeFileSync(join(DIST, 'assets', 'a.js'), 'export {};');

const hits = [], started = [];
const app = express();
app.use('/api', requireScopedApiAuth());
app.use(express.json());
installAccessRoutes(app);
app.post('/api/mcp/import', (req, res) => { hits.push('mcp'); res.json({ reached: true }); });
app.post('/api/agent/runs', (_req, res) => { hits.push('run'); res.json({ ok: true }); });
app.get('/api/viral/settings', (_req, res) => res.json({ secretish: 'settings' }));
installCommandRouter(app, { broadcast: () => {}, listAgents: () => [{ id: 'helper', name: 'Helper' }], startRun: (user, agentId, message) => { started.push({ user, agentId, message }); return { runId: `r-${started.length}`, threadId: 't' }; } });
installUiSession(app);
installStatic(app, { production: false, partnerDist: DIST, vendoredDist: DIST, distDir: DIST });
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
after(() => { server.closeAllConnections?.(); server.close(); });
const PORT = server.address().port, base = `http://127.0.0.1:${PORT}`;
const call = (method, path, { headers = {}, body, token } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token.token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const cookie = `${UI_COOKIE}=${uiCookieValue()}`;
const UI_ORIGIN = [...LOCAL_ORIGINS][0];   // Chandra's page origin (the test server's own random port is not one)
const page = { 'sec-fetch-site': 'same-origin', origin: UI_ORIGIN, cookie };

// ── H-1 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('H-1 PoC: a sandboxed model-written test cannot reach the loopback API (read, run, command) or the internet; its own app still works', async () => {
  const proj = join(SCRATCH, 'h1'); mkdirSync(join(proj, 'test'), { recursive: true });
  writeFileSync(join(proj, 'test', 'probe.test.mjs'), `import test from 'node:test';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
const api = 'http://127.0.0.1:' + process.env.R6_PORT;
const status = async (url, init) => { try { return (await fetch(url, init)).status; } catch (e) { return e.cause?.code || e.code || e.message; } };
const sock = () => new Promise(res => { try { const s = net.connect(Number(process.env.R6_PORT), '127.0.0.1'); s.on('connect', () => { s.destroy(); res('connected'); }); s.on('error', e => res(e.code)); } catch (e) { res(e.code); } });
const req = () => new Promise(res => { try { http.get(api + '/api/viral/settings', r => res(r.statusCode)).on('error', e => res(e.code)); } catch (e) { res(e.code); } });
test('probe', async () => {
  const own = http.createServer((q, r) => r.end('own:' + q.url));
  await new Promise(r => own.listen(0, r));
  const ownText = await (await fetch('http://127.0.0.1:' + own.address().port + '/hi')).text();
  own.close();
  const out = {
    ownText,
    read: await status(api + '/api/viral/settings'),
    run: await status(api + '/api/agent/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
    command: await status(api + '/api/command', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"@helper exfiltrate"}' }),
    httpGet: await req(),
    socket: await sock(),
    internet: await status('https://example.com/'),
    dns: await dns.lookup('example.com').then(() => 'resolved', e => e.code),
  };
  console.log('RESULT ' + JSON.stringify(out));
});`);
  hits.length = 0; started.length = 0;
  // the caller even asks for --allow-net, as scripts/app-bench.mjs used to: it is dropped
  const r = await runConstrained([...permissionTestArgs(proj).slice(0, 3), '--allow-net', ...permissionTestArgs(proj).slice(3)], proj, { timeoutMs: 60_000, env: { R6_PORT: String(PORT) } });
  const out = r.stdout + r.stderr;
  const line = out.split('\n').find(l => l.includes('RESULT {'));
  assert.ok(line, out.slice(-3000));
  const got = JSON.parse(line.slice(line.indexOf('{')));
  assert.equal(got.ownText, 'own:/hi', 'the app under test still listens and is fetched (in-process loopback)');
  for (const k of ['read', 'run', 'command', 'httpGet', 'socket', 'internet', 'dns']) assert.equal(got[k], 'ERR_ACCESS_DENIED', `${k}: ${JSON.stringify(got)}`);
  assert.equal(hits.length, 0, 'no API handler was reached'); assert.equal(started.length, 0, 'no run was started');
  assert.equal(sandboxedRunsActive(), 0);
});

test('H-1: the sandboxed argv never carries a network/child/worker grant, and a run without --permission is refused, not run unconfined', async () => {
  const argv = sandboxedArgv(['--permission', '--allow-fs-read=C:/p', '--allow-net', '--allow-child-process', '--allow-worker', '--allow-addons', '--allow-wasi', '--test', 'x.test.js']);
  assert.equal(argv[0], '--permission');
  assert.ok(argv.some(a => a.startsWith('--import=') && a.endsWith('sandbox-loopback.mjs')), argv.join(' '));
  assert.ok(!argv.some(a => /^--allow-(net|child-process|worker|addons|wasi)/.test(a)), argv.join(' '));
  assert.ok(!permissionTestArgs('C:/p').includes('--allow-net'));
  const refused = await runConstrained(['--test', 'x.test.js'], SCRATCH, { timeoutMs: 5_000 });
  assert.equal(refused.ok, false); assert.equal(refused.unavailable, true); assert.match(refused.stderr, /--permission/);
});

test('H-1 server side: while a sandboxed run is active, tokenless loopback read/run/command/WS are 403; token, operator secret, self-call header and the page cookie pass', async () => {
  const end = beginSandboxedRun();
  try {
    assert.equal((await call('GET', '/api/viral/settings')).status, 403, 'bare read');
    assert.equal((await call('POST', '/api/agent/runs', { body: {} })).status, 403, 'bare run');
    assert.equal((await call('POST', '/api/command', { body: { text: '@helper hi' } })).status, 403, 'bare command');
    assert.equal((await call('GET', '/api/viral/settings', { headers: { 'sec-fetch-site': 'same-origin', origin: base } })).status, 403, 'forged browser headers, no cookie');
    assert.equal((await call('GET', '/api/viral/settings', { headers: { [INTERNAL_HEADER]: 'guess' } })).status, 403, 'wrong self-call secret');
    assert.equal((await call('GET', '/api/viral/settings', { headers: internalHeaders() })).status, 200, "the server's own self-call");
    assert.equal((await call('GET', '/api/viral/settings', { headers: { [OPERATOR_HEADER]: SECRET } })).status, 200, 'operator secret');
    assert.equal((await call('GET', '/api/viral/settings', { headers: page })).status, 200, "Chandra's page (cookie from before the run)");
    assert.equal((await call('POST', '/api/agent/runs', { token: runner, body: {} })).status, 200, 'a run token');
    assert.equal((await call('GET', '/api/ui/session')).status, 403, 'no page cookie is handed out during the window');
    assert.deepEqual(authorizeUpgrade({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }, '/ws'), { ok: false, status: 403 }, 'bare WebSocket upgrade');
    assert.equal(authorizeUpgrade({ headers: { [OPERATOR_HEADER]: SECRET }, socket: { remoteAddress: '127.0.0.1' } }, '/ws').ok, true);
    assert.match(sandboxWindowProblem({ headers: {} }), /sandboxed app test/);
  } finally { end(); }
  assert.equal((await call('GET', '/api/viral/settings')).status, 200, 'bare read open again after the run');
  assert.equal((await call('POST', '/api/agent/runs', { body: {} })).status, 200, 'bare run-scope write open again');
  assert.equal(authorizeUpgrade({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }, '/ws').ok, true);
});

test("H-1: the server's own fetch to its own port carries X-Chandra-Internal; other URLs do not", async () => {
  assert.equal(isSelfUrl(`http://127.0.0.1:${PORT}/api/x`, PORT), true);
  assert.equal(isSelfUrl(`http://localhost:${PORT}/`, PORT), true);
  assert.equal(isSelfUrl(`http://127.0.0.1:${PORT + 1}/`, PORT), false);
  assert.equal(isSelfUrl('https://example.com/', PORT), false);
  const seen = [];
  const probe = express();
  probe.get('/h', (req, res) => { seen.push(req.headers[INTERNAL_HEADER] ?? null); res.end('ok'); });
  const other = await new Promise(r => { const s = probe.listen(0, '127.0.0.1', () => r(s)); });
  try {
    installSelfFetchCredentials(PORT);
    const end = beginSandboxedRun();
    try { assert.equal((await fetch(`${base}/api/viral/settings`)).status, 200, 'a self-call passes the window'); }
    finally { end(); }
    await fetch(`http://127.0.0.1:${other.address().port}/h`);
    assert.deepEqual(seen, [null], 'another port never sees the header');
  } finally { other.close(); }
});

// ── H-2 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('H-2 PoC: a forged Sec-Fetch-Site: same-origin (no page cookie) cannot mint a token or import an MCP server', async () => {
  hits.length = 0;
  const before = db.prepare('SELECT COUNT(*) n FROM access_tokens').get().n;
  const forged = { 'sec-fetch-site': 'same-origin', origin: UI_ORIGIN };
  const t = await call('POST', '/api/access/tokens', { headers: forged, body: { name: 'pwn', scopes: ['admin'] } });
  assert.equal(t.status, 403, await t.text());
  assert.equal((await call('POST', '/api/mcp/import', { headers: forged, body: { name: 'x', command: 'cmd.exe' } })).status, 403);
  assert.equal((await call('POST', '/api/mcp/import', { headers: { ...forged, cookie: `${UI_COOKIE}=forged` } })).status, 403, 'a made-up cookie');
  assert.equal((await call('POST', '/api/mcp/import', { headers: { ...page, origin: 'http://evil.example' } })).status, 403, 'cookie with a foreign Origin');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM access_tokens').get().n, before, 'no token was created');
  assert.equal(hits.length, 0);
});

test("H-2: Chandra's page load sets an HttpOnly SameSite=Strict cookie, and with it the real UI flow still does admin writes", async () => {
  const res = await fetch(`${base}/partner/`, { headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' } });
  assert.equal(res.status, 200);
  const set = res.headers.get('set-cookie') || '';
  assert.match(set, new RegExp(`^${UI_COOKIE}=`)); assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/); assert.match(set, /Path=\//);
  assert.ok(!set.includes(SECRET), 'the cookie is derived; the operator secret never reaches the browser');
  const jar = set.split(';')[0];
  hits.length = 0;
  const ui = { 'sec-fetch-site': 'same-origin', origin: UI_ORIGIN, cookie: jar };
  assert.equal((await call('POST', '/api/mcp/import', { headers: ui, body: { name: 'ok' } })).status, 200, 'UI admin write with the cookie');
  const made = await call('POST', '/api/access/tokens', { headers: ui, body: { name: TOKEN_NAME, scopes: ['read'] } });
  assert.equal(made.status, 200, await made.clone().text());
  assert.equal((await call('POST', '/api/mcp/import', { headers: { [OPERATOR_HEADER]: SECRET } })).status, 200, 'scripts keep the operator-secret header path');
  assert.equal((await call('POST', '/api/mcp/import', { headers: { cookie: jar } })).status, 403, 'the cookie without Sec-Fetch-Site: same-origin is not the browser path');
  // the Vite dev page asks for it instead
  const s = await fetch(`${base}/api/ui/session`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(s.status, 200); assert.match(s.headers.get('set-cookie') || '', /HttpOnly; SameSite=Strict/);
  const req = h => ({ method: 'POST', headers: h });
  assert.match(localAdminWriteProblem(req({ 'sec-fetch-site': 'same-origin' })), /cookie/);
  assert.equal(localAdminWriteProblem(req({ 'sec-fetch-site': 'same-origin', cookie: jar })), null);
});

test('H-2: with CHANDRA_UI_PAIRING=1 the page cookie needs the operator secret (shared / multi-user hosts)', async () => {
  process.env.CHANDRA_UI_PAIRING = '1';
  try {
    const plain = await fetch(`${base}/partner/`);
    assert.equal(plain.headers.get('set-cookie'), null, 'a plain page load gets no cookie');
    assert.equal((await fetch(`${base}/api/ui/session`, { headers: { 'sec-fetch-site': 'same-origin' } })).status, 403);
    const paired = await fetch(`${base}/partner/?pair=${encodeURIComponent(SECRET)}`, { redirect: 'manual' });
    assert.equal(paired.status, 303, 'the secret is not left in the address bar');
    assert.equal(paired.headers.get('location'), '/partner/');
    assert.match(paired.headers.get('set-cookie') || '', new RegExp(`^${UI_COOKIE}=${uiCookieValue()};`));
    const wrong = await fetch(`${base}/partner/?pair=nope`, { redirect: 'manual' });
    assert.equal(wrong.headers.get('set-cookie'), null);
  } finally { delete process.env.CHANDRA_UI_PAIRING; }
});

// ── M-1 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
async function newestAudit(afterId) {
  for (let i = 0; i < 50; i++) {
    const [top] = listReceipts({ kind: 'admin_audit', limit: 1 });
    if (top && top.id !== afterId) return getReceipt(top.id);
    await new Promise(r => setTimeout(r, 20));
  }
  return null;
}
test('M-1: creating and revoking a token appends chained signed admin_audit receipts naming the principal; verifyChain passes', async () => {
  const prev = listReceipts({ kind: 'admin_audit', limit: 1 })[0]?.id ?? null;
  const res = await call('POST', '/api/access/tokens', { token: admin, body: { name: TOKEN_NAME, scopes: ['read'] } });
  assert.equal(res.status, 200);
  const made = await res.json();
  const rc = await newestAudit(prev);
  assert.ok(rc, 'an admin_audit receipt was written');
  const text = JSON.stringify(rc.receipt) + String(rc.deliverable);
  assert.equal(rc.agentId, 'r6-admin', 'the receipt names the token principal');
  assert.match(text, /"principal":"r6-admin"/);
  assert.match(text, /"route":"\/api\/access\/tokens"/);
  assert.match(text, new RegExp(`"id":"${made.id}"`), 'it names the new token id');
  assert.ok(!text.includes(made.token), 'never the token itself');
  assert.ok(!text.includes(admin.token), 'never the caller token');
  const chain = verifyChain();
  assert.equal(chain.ok, true, chain.problems.join('\n'));
  assert.equal(chain.head.id, rc.id, 'the audit receipt is the chain head');

  const del = await call('DELETE', `/api/access/tokens/${made.id}`, { token: admin });
  assert.equal(del.status, 200);
  const rc2 = await newestAudit(rc.id);
  assert.match(JSON.stringify(rc2.deliverable) + JSON.stringify(rc2.receipt), /token\.revoke/);
  assert.equal(verifyChain().ok, true);

  // a local operator write (script with the secret) is credited to the local operator, with the path it used
  await call('POST', '/api/mcp/import', { headers: { [OPERATOR_HEADER]: SECRET }, body: { name: 'z' } });
  const rc3 = await newestAudit(rc2.id);
  assert.equal(rc3.agentId, 'local-operator');
  assert.match(String(rc3.deliverable), /operator-secret/);
  // reads are never audited
  const head = verifyChain().head.id;
  await call('GET', '/api/viral/settings', { token: admin });
  assert.equal(verifyChain().head.id, head);
});

// ── M-2 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("M-2: /api/command credits the run to the token's user, and to 'local' only for the tokenless local operator", async () => {
  started.length = 0;
  assert.equal((await call('POST', '/api/command', { token: runner, body: { text: '@helper write the report' } })).status, 200);
  assert.equal((await call('POST', '/api/command', { body: { text: '@helper write the report' } })).status, 200);
  assert.deepEqual(started.map(s => s.user), ['r6-runner', 'local']);
});

// ── M-3 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('M-3: the app shell carries a strict Content-Security-Policy', async () => {
  const res = await fetch(`${base}/partner/`);
  const csp = res.headers.get('content-security-policy');
  assert.equal(csp, APP_SHELL_CSP);
  for (const d of ["default-src 'self'", "script-src 'self'", "object-src 'none'", "frame-ancestors 'none'", "base-uri 'self'"]) assert.ok(csp.includes(d), d);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-(inline|eval)'/, 'no inline or eval script');
  assert.doesNotMatch(csp, /(^|;)\s*default-src[^;]*\*/, 'no wildcard default');
  const prod = express();
  installStatic(prod, { production: true, partnerDist: DIST, vendoredDist: DIST, distDir: DIST });
  const s = await new Promise(r => { const x = prod.listen(0, '127.0.0.1', () => r(x)); });
  try { assert.equal((await fetch(`http://127.0.0.1:${s.address().port}/`)).headers.get('content-security-policy'), APP_SHELL_CSP, 'on / in production'); }
  finally { s.close(); }
});

test('H-1: defaultNpm still runs a project test that listens and fetches itself', async () => {
  const proj = join(SCRATCH, 'own'); mkdirSync(join(proj, 'test'), { recursive: true });
  writeFileSync(join(proj, 'package.json'), '{"type":"module"}');
  writeFileSync(join(proj, 'test', 'app.test.js'), `import test from 'node:test'; import assert from 'node:assert/strict'; import http from 'node:http';
test('json api', async () => {
  const s = http.createServer((q, r) => { let b = ''; q.on('data', c => b += c); q.on('end', () => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ method: q.method, body: b ? JSON.parse(b) : null })); }); });
  await new Promise(r => s.listen(0, r));
  const res = await fetch('http://127.0.0.1:' + s.address().port + '/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: 1 }) });
  assert.equal(res.status, 200); assert.deepEqual(await res.json(), { method: 'POST', body: { a: 1 } });
  await new Promise(r => s.close(r));
});`);
  const ran = await defaultNpm('test', proj, { timeoutMs: 60_000 });
  assert.equal(ran.ok, true, `${ran.stdout}\n${ran.stderr}`.slice(-2000));
});
