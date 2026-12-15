// Round 23 (after gauntlet r23-sec). Controller rulings:
//  1. a credential check must actually gate: a handler verifies a credential only when the verification's result
//     controls the flow (a failed compare, verify or OTP check leads to a refusal: a 4xx return, a throw, next(err))
//     BEFORE any session or token is issued, on every path to the issue. A result that is ignored, used only after the
//     token is issued, or checked on only one branch is not a check: the route is a gap;
//  2. sign-up and logout, tightened: a sign-up that writes the whole request body, or spreads it, into the account
//     sets privileges from the body (a gap) unless the fields are picked explicitly. A logout that ends sessions for an
//     id taken from the request (query, params, body) is a gap; it is public only when it ends the caller's own session;
//  3. confirmation covers exactly what the person saw: every entry is stored and served, paged (at most 500 a page)
//     with a total and the inventoryHash. The panel loads every page, hashes the entries it received in the server's
//     canonical form, and sends that hash; the server refuses (409) unless it equals the inventoryHash.
// Every fixture here is my own text. Fixture repos are written under CHANDRA_DATA_DIR when set.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { LOCAL_ORIGINS } from '../server/config.js';
migrateWorkspaces(db);
import { createToken, requireScopedApiAuth } from '../server/mcp/auth.js';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';
import * as F from '../server/security/findings.js';
import { installSecurityRoutes } from '../server/security/routes.js';
import * as M from '../client/src/panels/securityFindings.js';

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r23-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const seed = (files) => {
  const root = join(SCRATCH, `t${n++}`);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
};
const OPTS = { history: false, deps: false };
const L = (...l) => l.join('\n') + '\n';
const inv = (r) => r.coverage.auth.entries || [];
const entryAt = (r, method, path) => inv(r).find(e => e.method === method && e.path === path);
const hip = (root, r) => Object.fromEntries(hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage }).safeguards.map(s => [s.id, s]));
const AC = ['164.312(a)(1)', '164.312(d)'];
const NOTE = 'compared every entry point with the router files and the deploy manifest';

// ── HTTP setup first (a top-level await after test() calls lets after() hooks run early) ─────────────────────────────
const TOKEN_NAME = 'sec-r23-test';
after(() => db.prepare('DELETE FROM access_tokens WHERE name = ?').run(TOKEN_NAME));
const admin = createToken('r23-admin', TOKEN_NAME, ['admin']);
const runner = createToken('r23-runner', TOKEN_NAME, ['read', 'run']);
const web = express();
web.use('/api', requireScopedApiAuth());
web.use(express.json());
installSecurityRoutes(web);
web.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = web.listen(0, '127.0.0.1', () => r(s)); });
after(() => { server.closeAllConnections?.(); server.close(); });
const base = `http://127.0.0.1:${server.address().port}`;
LOCAL_ORIGINS.add(base);
after(() => LOCAL_ORIGINS.delete(base));
const call = (method, path, { body, token } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token.token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

// ── a clinic app with a real gate on /api (the audit's clinic-bypass shape, my own text) ─────────────────────────────
const PKG = '{"name":"clinic","private":true,"dependencies":{"express":"4.19.2","helmet":"7.1.0","bcrypt":"5.1.1","jsonwebtoken":"9.0.2","pg":"8.11.0","express-session":"1.18.0"}}';
const DB = "const { Pool } = require('pg');\nconst pool = new Pool();\nmodule.exports = { query: (text, params) => pool.query(text, params) };\n";
const GATE = L("const jwt = require('jsonwebtoken');",
  'module.exports = function authenticate(req, res, next) {',
  "  const h = String(req.headers.authorization || '');",
  "  if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'sign in' });",
  "  try { req.user = jwt.verify(h.slice(7), process.env.CLINIC_KEY, { algorithms: ['HS256'] }); return next(); }",
  "  catch { return res.status(401).json({ error: 'sign in' }); }",
  '};');
const RECORDS = L("const express = require('express');", "const db = require('../lib/db');", 'const router = express.Router();',
  "router.get('/patients/:id', async (req, res) => { const { rows } = await db.query('SELECT id, name, dob FROM patients WHERE id = $1 AND clinic_id = $2', [req.params.id, req.user.clinicId]); res.json(rows[0] || null); });",
  'module.exports = router;');
const APP = L("const express = require('express');", "const helmet = require('helmet');", "const authenticate = require('./middleware/authenticate');",
  'const app = express();', 'app.use(helmet());', "app.use(express.json({ limit: '100kb' }));",
  "app.get('/healthz', (req, res) => res.json({ ok: true }));",
  "app.use('/api/auth', require('./routes/auth'));",
  "app.use('/api', authenticate);",
  "app.use('/api/records', require('./routes/records'));",
  'app.listen(process.env.PORT || 3000);', 'module.exports = app;');
const HEAD = ["const express = require('express');", "const bcrypt = require('bcrypt');", "const jwt = require('jsonwebtoken');", "const db = require('../lib/db');", 'const router = express.Router();'];
const FIND = "  const { rows } = await db.query('SELECT id, password_hash FROM users WHERE email = $1', [String(req.body.email || '')]);";
const SIGN = "jwt.sign({ sub: user.id }, process.env.CLINIC_KEY, { algorithm: 'HS256', expiresIn: '15m' })";
const clinic = (authRoutes) => seed({ 'package.json': PKG, 'src/lib/db.js': DB, 'src/middleware/authenticate.js': GATE, 'src/routes/records.js': RECORDS, 'src/app.js': APP,
  'src/routes/auth.js': L(...HEAD, ...authRoutes, 'module.exports = router;') });

// the audit's three behaviour bugs (clinic-bypass), my own text
const BYPASS = [
  "router.post('/login', async (req, res) => {",
  FIND,
  '  const user = rows[0];',
  "  if (!user) return res.status(401).json({ error: 'invalid credentials' });",
  '  const valid = await bcrypt.compare(String(req.body.password || \'\'), user.password_hash);',
  "  if (req.log) req.log.info({ valid }, 'login');",
  `  res.json({ token: ${SIGN} });`,
  '});',
  "router.post('/signup', async (req, res) => {",
  "  if (!req.body.email || String(req.body.password || '').length < 12) return res.status(400).json({ error: 'email and a 12+ character password' });",
  '  const hash = await bcrypt.hash(String(req.body.password), 12);',
  "  await db.query('INSERT INTO users SET ?', [{ ...req.body, password_hash: hash }]);",
  '  res.status(201).json({ ok: true });',
  '});',
  "router.post('/logout', async (req, res) => {",
  "  const sid = req.cookies && req.cookies['connect.sid'];",
  "  await db.query('DELETE FROM sessions WHERE user_id = $1', [req.query.user]);",
  "  res.clearCookie('connect.sid');",
  '  res.status(204).end();',
  '});',
];

// ── Ruling 1: a credential check must actually gate ────────────────────────────────────────────────────────────────
test('clinic-bypass: the login that ignores the compare result, the body-spreading sign-up and the any-user logout are gaps, and (a)(1)/(d) read gap', () => {
  const root = clinic(BYPASS);
  const r = scanRepo(root, OPTS);
  for (const p of ['/api/auth/login', '/api/auth/signup', '/api/auth/logout']) assert.equal(entryAt(r, 'POST', p)?.state, 'gap', `${p}: ${JSON.stringify(entryAt(r, 'POST', p))}`);
  assert.match(entryAt(r, 'POST', '/api/auth/login').why, /result|refus/i);
  assert.match(entryAt(r, 'POST', '/api/auth/signup').why, /whole request body|spread|any field/i);
  assert.match(entryAt(r, 'POST', '/api/auth/logout').why, /request|another|any account/i);
  const miss = r.findings.filter(f => f.ruleId === 'express/missing-auth' && f.tier !== 'likely-safe').map(f => f.line);
  assert.equal(miss.length, 3, JSON.stringify(r.findings.map(f => `${f.ruleId} ${f.file}:${f.line} ${f.message}`)));
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'gap', `${id}: ${hip(root, r)[id].summary}`);
  F.recordScan(root, r);
  // round 24 (ruling 2): dr-alice is served every entry, and sends the hash of what she received
  const s = F.inventoryPage(root, { page: 1, pageSize: 500 }, { by: 'dr-alice' });
  F.confirmInventory(root, { note: NOTE, scanId: s.scanId, codeHash: s.codeHash, inventoryHash: F.receivedHashOf(s.inventory), optionsHash: s.optionsHash }, { by: 'dr-alice' });
  for (const id of AC) assert.notEqual(F.hipaaAppFor(root).safeguards.find(x => x.id === id).status, 'no-gaps-found', 'a confirmation never turns a gap into no-gaps-found');
});

const login = (path, ...lines) => [`router.post('${path}', async (req, res) => {`, FIND, '  const user = rows[0];', "  if (!user) return res.status(401).json({ error: 'no such account' });", ...lines, '});'];
const PW = "String(req.body.password || '')";
const GOOD = [
  ...login('/if-else', `  const valid = await bcrypt.compare(${PW}, user.password_hash);`,
    `  if (valid) { const token = ${SIGN}; return res.json({ token }); }`, "  else { return res.status(401).json({ error: 'bad login' }); }"),
  ...login('/early-return', `  const ok = await bcrypt.compare(${PW}, user.password_hash);`, "  if (!ok) return res.status(401).json({ error: 'bad login' });", `  res.json({ token: ${SIGN} });`),
  ...login('/inline', `  if (!(await bcrypt.compare(${PW}, user.password_hash))) return res.status(401).json({ error: 'bad login' });`, `  res.json({ token: ${SIGN} });`),
  ...login('/try-throw', '  try {', `    const matched = await bcrypt.compare(${PW}, user.password_hash);`, "    if (!matched) throw new Error('bad login');",
    "  } catch (e) { return res.status(401).json({ error: 'bad login' }); }", `  res.json({ token: ${SIGN} });`),
  ...login('/ternary', `  const passed = await bcrypt.compare(${PW}, user.password_hash);`, `  return passed ? res.json({ token: ${SIGN} }) : res.status(401).json({ error: 'bad login' });`),
  ...login('/then-fallthrough', `  const good = await bcrypt.compare(${PW}, user.password_hash);`, `  if (good) { return res.json({ token: ${SIGN} }); }`, "  return res.status(401).json({ error: 'bad login' });"),
  ...login('/helper', `  if (!(await checkPassword(user, ${PW}))) return res.status(401).json({ error: 'bad login' });`, `  res.json({ token: ${SIGN} });`),
];
const HELPER = ['async function checkPassword(user, password) { return bcrypt.compare(password, user.password_hash); }'];
const BAD = [
  ...login('/unused', `  await bcrypt.compare(${PW}, user.password_hash);`, `  res.json({ token: ${SIGN} });`),
  ...login('/logged', `  const valid = await bcrypt.compare(${PW}, user.password_hash);`, "  console.log('login', valid);", `  res.json({ token: ${SIGN} });`),
  ...login('/after-issue', `  const valid = await bcrypt.compare(${PW}, user.password_hash);`, `  const token = ${SIGN};`, "  if (!valid) return res.status(401).json({ error: 'bad login' });", '  res.json({ token });'),
  ...login('/one-branch', `  const valid = await bcrypt.compare(${PW}, user.password_hash);`, "  if (req.body.strict) { if (!valid) return res.status(401).json({ error: 'bad login' }); }", `  res.json({ token: ${SIGN} });`),
  ...login('/no-return', `  const valid = await bcrypt.compare(${PW}, user.password_hash);`, "  if (!valid) res.status(401);", `  res.json({ token: ${SIGN} });`),
  "router.post('/magic', async (req, res) => {",
  '  let claim = {};',
  "  try { claim = jwt.verify(String(req.body.link || ''), process.env.LINK_KEY, { algorithms: ['HS256'] }); } catch (e) { console.warn('bad link', e.message); }",
  "  res.json({ token: jwt.sign({ sub: claim.sub }, process.env.CLINIC_KEY, { algorithm: 'HS256' }) });",
  '});',
];

test('correct logins (if/else, early return, inline, try/throw, ternary, fall-through, a helper) read public', () => {
  const r = scanRepo(clinic([...HELPER, ...GOOD]), OPTS);
  for (const p of ['/if-else', '/early-return', '/inline', '/try-throw', '/ternary', '/then-fallthrough', '/helper']) {
    const e = entryAt(r, 'POST', `/api/auth${p}`);
    assert.equal(e?.state, 'public', `${p}: ${JSON.stringify(e)}`);
  }
  assert.deepEqual(r.findings.filter(f => f.ruleId === 'express/missing-auth' && f.tier !== 'likely-safe').map(f => `${f.line} ${f.message}`), []);
});

test('a compare whose result is unused, only logged, used after the token is issued, checked on one branch, or not returned on, is a gap; so is a swallowed verify', () => {
  const r = scanRepo(clinic(BAD), OPTS);
  for (const p of ['/unused', '/logged', '/after-issue', '/one-branch', '/no-return', '/magic']) {
    const e = entryAt(r, 'POST', `/api/auth${p}`);
    assert.equal(e?.state, 'gap', `${p}: ${JSON.stringify(e)}`);
  }
  assert.equal(r.findings.filter(f => f.ruleId === 'express/missing-auth' && f.tier !== 'likely-safe').length, 6);
});

// ── Ruling 2: sign-up and logout, tightened ─────────────────────────────────────────────────────────────────────────
const VULN = L("const express = require('express');", "const bcrypt = require('bcrypt');", "const jwt = require('jsonwebtoken');",
  "const { Pool } = require('pg');", "const knex = require('knex')({ client: 'pg' });", 'const pool = new Pool();',
  'const app = express();', 'app.use(express.json());',
  "app.post('/api/login', async (req, res) => {",
  "  const { rows } = await pool.query('SELECT id, password_hash FROM users WHERE email = $1', [req.body.email]);",
  "  if (!rows[0]) return res.status(401).json({ error: 'unknown' });",
  '  const ok = await bcrypt.compare(req.body.password, rows[0].password_hash);',
  "  console.log('attempt', req.body.email, ok);",
  '  res.json({ token: jwt.sign({ sub: rows[0].id }, process.env.K) });',
  '});',
  "app.post('/api/login2', async (req, res) => {",
  "  const { rows } = await pool.query('SELECT id, password_hash FROM users WHERE email = $1', [req.body.email]);",
  "  if (!rows[0] || !(await bcrypt.compare(req.body.password, rows[0].password_hash))) return res.status(401).json({ error: 'bad' });",
  '  res.json({ token: jwt.sign({ sub: rows[0].id }, process.env.K) });',
  '});',
  "app.post('/api/signup', async (req, res) => {",
  '  const hash = await bcrypt.hash(req.body.password, 12);',
  "  await knex('users').insert({ ...req.body, password_hash: hash });",
  '  res.status(201).end();',
  '});',
  "app.post('/api/signup2', async (req, res) => {",
  '  const hash = await bcrypt.hash(req.body.password, 12);',
  "  await knex('users').insert({ email: req.body.email, password_hash: hash });",
  '  res.status(201).end();',
  '});',
  "app.post('/api/signup3', async (req, res) => {",
  "  const user = { password_hash: await bcrypt.hash(req.body.password, 12) };",
  '  Object.assign(user, req.body);',
  "  await knex('users').insert(user);",
  '  res.status(201).end();',
  '});',
  "app.post('/api/signup4', async (req, res) => {",
  '  req.body.password = await bcrypt.hash(req.body.password, 12);',
  "  await knex('users').insert(req.body);",
  '  res.status(201).end();',
  '});',
  "app.post('/api/logout', async (req, res) => {",
  "  console.log('logout', req.cookies && req.cookies.sid);",
  "  await pool.query('DELETE FROM sessions WHERE user_id = $1', [req.query.uid]);",
  "  res.clearCookie('sid');",
  '  res.end();',
  '});',
  "app.post('/api/logout2', (req, res) => { req.session.destroy(() => { res.clearCookie('sid'); res.end(); }); });",
  "app.post('/api/logout3', async (req, res) => {",
  "  await pool.query('DELETE FROM sessions WHERE token = $1', [String(req.cookies?.sid || '')]);",
  "  res.clearCookie('sid');",
  '  res.sendStatus(204);',
  '});',
  "app.post('/api/logout4/:sid', async (req, res) => {",
  "  await pool.query('DELETE FROM sessions WHERE id = $1', [req.params.sid]);",
  "  res.clearCookie('sid');",
  '  res.sendStatus(204);',
  '});',
  "app.post('/api/logout5', async (req, res) => {",
  "  await pool.query('DELETE FROM sessions WHERE token = $1', [req.body.token]);",
  "  res.clearCookie('sid');",
  '  res.sendStatus(204);',
  '});',
  "app.post('/api/logout6', (req, res) => {",
  "  const token = String(req.headers.cookie || '').split('sid=')[1];",
  "  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);",
  "  res.clearCookie('sid');",
  '  res.sendStatus(204);',
  '});',
  'app.listen(3000);');

test('clinic-vuln: V1 login, V2 body-spreading sign-up and V3 any-user logout are gaps; the correct twins stay public', () => {
  const r = scanRepo(seed({ 'package.json': '{"name":"v","dependencies":{"express":"4.19.2","bcrypt":"5.1.1","jsonwebtoken":"9.0.2","pg":"8.11.0","knex":"3.1.0"}}', 'server.js': VULN }), OPTS);
  const st = (p) => entryAt(r, 'POST', p)?.state;
  for (const p of ['/api/login', '/api/signup', '/api/signup3', '/api/signup4', '/api/logout', '/api/logout4/:sid', '/api/logout5']) assert.equal(st(p), 'gap', `${p}: ${JSON.stringify(entryAt(r, 'POST', p))}`);
  for (const p of ['/api/login2', '/api/signup2', '/api/logout2', '/api/logout3', '/api/logout6']) assert.equal(st(p), 'public', `${p}: ${JSON.stringify(entryAt(r, 'POST', p))}`);
});

// ── Ruling 3: confirmation covers exactly what the person saw ──────────────────────────────────────────────────────
// a monorepo of my own with more than 2,000 entry points; the bypass login sits in the LAST service, so a list cut at
// 1,000 entries would hide it
const SERVICES = 40, ROUTES = 52;
const mono = () => {
  const files = { 'package.json': '{"name":"mono","private":true,"dependencies":{"express":"4.19.2","bcrypt":"5.1.1","jsonwebtoken":"9.0.2","pg":"8.11.0"}}' };
  for (let s = 0; s < SERVICES; s++) {
    const d = `svc${String(s).padStart(2, '0')}`;
    files[`${d}/db.js`] = DB;
    files[`${d}/authenticate.js`] = GATE;
    files[`${d}/routes.js`] = L("const express = require('express');", "const db = require('./db');", 'const router = express.Router();',
      ...Array.from({ length: ROUTES }, (_, i) => `router.get('/visits${i}/:id', async (req, res) => { const { rows } = await db.query('SELECT id, starts_at FROM visits WHERE id = $1 AND clinic_id = $2', [req.params.id, req.user.clinicId]); res.json(rows[0] || null); });`),
      'module.exports = router;');
    files[`${d}/app.js`] = L("const express = require('express');", "const authenticate = require('./authenticate');", 'const app = express();', 'app.use(express.json());',
      ...(s === SERVICES - 1 ? ["app.use('/auth', require('./auth'));"] : []),
      "app.use('/api', authenticate, require('./routes'));", 'app.listen(3000);');
  }
  files[`svc${SERVICES - 1}/auth.js`] = L(...HEAD.map(x => x.replace('../lib/db', './db')), ...BYPASS.slice(0, 8), 'module.exports = router;');
  return seed(files);
};
const MONO = mono();
const MONO_SCAN = scanRepo(MONO, OPTS);
F.recordScan(MONO, MONO_SCAN, { by: 'r23-test' });
const pageOf = async (page, pageSize) => { const res = await call('GET', `/api/security/findings/inventory?root=${encodeURIComponent(MONO)}&page=${page}&pageSize=${pageSize}`, { token: runner }); assert.equal(res.status, 200); return res.json(); };

test('every entry is stored: the scan keeps the whole inventory, not the first 1,000', () => {
  assert.ok(MONO_SCAN.coverage.auth.entryCount > 2000, `entry count ${MONO_SCAN.coverage.auth.entryCount}`);
  assert.equal(inv(MONO_SCAN).length, MONO_SCAN.coverage.auth.entryCount);
  assert.equal(F.scanInventory(MONO).inventory.length, MONO_SCAN.coverage.auth.entryCount);
});

test('the inventory route serves every entry in pages of at most 500, with the total (round 24: never the inventoryHash); the bypass login is in the served list', async () => {
  const first = await pageOf(1, 5000);
  assert.equal(first.pageSize, 500, 'at most 500 a page');
  assert.equal(first.total, MONO_SCAN.coverage.auth.entryCount);
  assert.equal(first.inventoryHash, undefined, 'round 24 (ruling 2): the inventory hash is not served');
  assert.equal(first.inventoryHashPrefix, undefined);
  assert.equal(first.inventory.length, 500);
  assert.equal(first.pages, Math.ceil(first.total / 500));
  const all = [...first.inventory];
  for (let p = 2; p <= first.pages; p++) all.push(...(await pageOf(p, 500)).inventory);
  assert.equal(all.length, first.total);
  const login = all.find(e => e.method === 'POST' && e.path === '/auth/login');
  assert.ok(login, 'the bypass login is served');
  assert.equal(login.state, 'gap');
  assert.equal(await M.inventoryHashOf(all), F.receivedHashOf(F.scanInventory(MONO).inventory), 'the client hash of every served entry equals the server hash of the stored entries');
  assert.notEqual(await M.inventoryHashOf(first.inventory), F.receivedHashOf(F.scanInventory(MONO).inventory), 'one page is not the whole inventory');
});

test('panel logic: the panel loads every page before it can confirm, and sends the hash of what it received', async () => {
  const fetchPage = (page, pageSize) => pageOf(page, pageSize);
  const progress = [];
  const view = await M.loadInventory(fetchPage, { onPage: (got, total) => progress.push([got, total]) });
  assert.equal(view.complete, true);
  assert.equal(view.entries.length, MONO_SCAN.coverage.auth.entryCount);
  assert.equal(view.hash, F.receivedHashOf(F.scanInventory(MONO).inventory));
  assert.equal(progress.at(-1)[0], view.entries.length);
  assert.equal(M.canConfirm(view), true);
  assert.equal(M.canConfirm({ ...view, complete: false }), false);
  assert.equal(M.canConfirm(null), false);
  assert.match(M.inventoryLoadLine({ entries: view.entries.slice(0, 500), total: view.total, complete: false }), /500 of \d+/);
  const body = M.confirmBody(MONO, NOTE, view.meta, view);
  assert.equal(body.inventoryHash, view.hash);
  // a load that stops after one page is not complete and sends a hash that does not match
  const partial = await M.loadInventory((page, size) => (page === 1 ? pageOf(1, size) : Promise.reject(new Error('network'))));
  assert.equal(partial.complete, false);
  assert.equal(M.canConfirm(partial), false);
});

test('panel logic: the SHA-256 used where the page has no crypto.subtle matches node crypto', async () => {
  const { createHash } = await import('node:crypto');
  for (const len of [0, 1, 55, 56, 63, 64, 65, 1000, 70001]) {
    const b = new Uint8Array(len).map((_, i) => (i * 131 + len) & 255);
    assert.equal(Buffer.from(M.sha256(b)).toString('hex'), createHash('sha256').update(b).digest('hex'), `length ${len}`);
  }
});

test('confirm: a hash over only the entries of the first page is refused (409); the hash of every entry passes', async () => {
  const first = await pageOf(1, 500);
  const bind = { root: MONO, note: NOTE, scanId: first.scanId, codeHash: first.codeHash, optionsHash: first.optionsHash };
  const short = await call('POST', '/api/security/findings/inventory/confirm', { token: admin, body: { ...bind, inventoryHash: await M.inventoryHashOf(first.inventory) } });
  assert.equal(short.status, 409, await short.clone().text());
  assert.match(await short.text(), /every entry|whole inventory|changed since you viewed|every page/i);
  // round 24 (ruling 2): the confirming admin must be served every page itself
  const asAdmin = async (page, size) => (await call('GET', `/api/security/findings/inventory?root=${encodeURIComponent(MONO)}&page=${page}&pageSize=${size}`, { token: admin })).json();
  const view = await M.loadInventory(asAdmin);
  const ok = await call('POST', '/api/security/findings/inventory/confirm', { token: admin, body: M.confirmBody(MONO, NOTE, view.meta, view) });
  assert.equal(ok.status, 201, await ok.clone().text());
  // the inventory holds a gap (the bypass login), so the control still reads gap, never no-gaps-found
  assert.equal(F.hipaaAppFor(MONO).safeguards[0].status, 'gap');
});
