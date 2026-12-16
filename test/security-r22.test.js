// Round 22 (after gauntlet r22-sec). Controller rulings, all deny-by-default:
//  1. public by design is decided by behaviour, never by path words: an ungated route is public only when it is a read
//     that touches no data store, or a real sign-in / sign-up / OAuth-callback handler that verifies a credential
//     (password hash compare, OTP or token verify, OAuth code exchange) BEFORE it issues a session or token. Any other
//     ungated write is a gap; jwt.sign for an id taken from the request with no credential check first is a gap;
//  2. a confirmation is bound to everything that produced it: {scanId, codeHash, inventoryHash, optionsHash}. The code
//     hash covers git-ignored files that shipped code requires. A scan with an exclude list (or other partial options)
//     cannot be confirmed, and its access-control rows read partially-assessed, naming the exclusions;
//  3. data sensitivity: an ungated read of any table, model or collection is "unknown" unless the table is on the scan
//     root's public-data allow-list (.chandra-security.json {"publicData": [...]}, no defaults), shown in the inventory.
//     require(<variable>), import(<non-literal>) and glob loaders are unresolved mounts: an unknown entry each.
// Every fixture here is my own. Fixture repos are written under CHANDRA_DATA_DIR when set.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, appendFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';
import * as F from '../server/security/findings.js';
import * as M from '../client/src/panels/securityFindings.js';

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r22-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const seed = (files) => {
  const root = join(SCRATCH, `t${n++}`);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
};
const OPTS = { history: false, deps: false };
const L = (...l) => l.join('\n') + '\n';
const hip = (root, r, confirmation = null) => Object.fromEntries(hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage, confirmation }).safeguards.map(s => [s.id, s]));
const inv = (r) => r.coverage.auth.entries || [];
const AC = ['164.312(a)(1)', '164.312(d)'];
const CLEAN_STATES = new Set(['inventory-needs-confirmation', 'no-gaps-found', 'no-findings']);
const main = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const NOTE = 'compared every entry point with the router files and the deploy manifest';
// round 24 (ruling 2): a confirmation needs the confirmer to have been served every page of the inventory; the hash is
// the one computed over what was received (the scan's own inventory hash is no longer served)
const bound = (root, by) => { const first = F.inventoryPage(root, { page: 1, pageSize: 500 }, { by }); const got = [...(first.inventory || [])]; for (let p = 2; p <= first.pages; p++) got.push(...F.inventoryPage(root, { page: p, pageSize: 500 }, { by }).inventory); return { scanId: first.scanId, codeHash: first.codeHash, inventoryHash: F.receivedHashOf(got), optionsHash: first.optionsHash }; };
const entryAt = (r, method, path) => inv(r).find(e => e.method === method && e.path === path);

// ── a realistic Express clinic (the audit's T1 shape, my own text) ─────────────────────────────────────────────────
const PKG = '{"name":"clinic","private":true,"dependencies":{"express":"4.19.2","helmet":"7.1.0","bcrypt":"5.1.1","jsonwebtoken":"9.0.2","pg":"8.11.0"}}';
const DB = "const { Pool } = require('pg');\nmodule.exports = new Pool();\n";
const GATE = L("const jwt = require('jsonwebtoken');",
  'function requireAuth(req, res, next) {',
  "  const h = String(req.headers.authorization || '');",
  "  if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'sign in' });",
  "  try { req.user = jwt.verify(h.slice(7), process.env.CLINIC_KEY, { algorithms: ['HS256'] }); return next(); }",
  "  catch { return res.status(401).json({ error: 'sign in' }); }",
  '}',
  'module.exports = { requireAuth };');
const LOGIN = L("const express = require('express');", "const bcrypt = require('bcrypt');", "const jwt = require('jsonwebtoken');", "const db = require('../db');",
  'const router = express.Router();',
  "router.post('/login', async (req, res) => {",
  "  const { rows } = await db.query('SELECT id, password_hash FROM users WHERE email = $1', [String(req.body.email || '')]);",
  "  if (!rows[0] || !(await bcrypt.compare(String(req.body.password || ''), rows[0].password_hash))) return res.status(401).json({ error: 'bad login' });",
  "  res.json({ token: jwt.sign({ sub: rows[0].id }, process.env.CLINIC_KEY, { algorithm: 'HS256', expiresIn: '15m' }) });",
  '});',
  'module.exports = router;');
const PATIENTS = L("const express = require('express');", "const db = require('../db');", 'const router = express.Router();',
  "router.get('/:id', async (req, res) => { const { rows } = await db.query('SELECT id, name, dob FROM patients WHERE id = $1 AND clinic_id = $2', [req.params.id, req.user.clinicId]); res.json(rows[0] || null); });",
  "router.post('/', async (req, res) => { await db.query('INSERT INTO patients (name) VALUES ($1)', [String(req.body.name || '')]); res.sendStatus(201); });",
  'module.exports = router;');
const clinicApp = (...extra) => L("const express = require('express');", "const helmet = require('helmet');", "const { requireAuth } = require('./auth');",
  'const app = express();', 'app.use(helmet());', "app.use(express.json({ limit: '100kb' }));",
  "app.get('/health', (req, res) => res.json({ ok: true }));",
  "app.use('/auth', require('./routes/auth'));",
  "app.use('/api/patients', requireAuth, require('./routes/patients'));",
  ...extra, 'app.listen(process.env.PORT || 3000);', 'module.exports = app;');
const CLINIC = { 'package.json': PKG, 'src/db.js': DB, 'src/auth.js': GATE, 'src/routes/auth.js': LOGIN, 'src/routes/patients.js': PATIENTS };

// ── Ruling 1: public by design is decided by behaviour ─────────────────────────────────────────────────────────────
test('the clean clinic app still reaches "inventory needs confirmation": a sign-in that compares the password hash before it signs a token is public', () => {
  const root = seed({ ...CLINIC, 'src/app.js': clinicApp() });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(main(r).map(f => `${f.ruleId} ${f.file}:${f.line}`), []);
  const login = entryAt(r, 'POST', '/auth/login');
  assert.equal(login?.state, 'public', JSON.stringify(inv(r)));
  assert.match(login.why, /verif|compare/i);
  assert.equal(entryAt(r, 'GET', '/health')?.state, 'public');
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'inventory-needs-confirmation', hip(root, r)[id].summary);
});

test('POST /api/users/:id/reset and POST /api/staff/:id/token (the audit T3 shapes) are gaps, not "public by design"', () => {
  const ACCOUNTS = L("const express = require('express');", "const bcrypt = require('bcrypt');", "const jwt = require('jsonwebtoken');", "const db = require('../db');",
    'const router = express.Router();',
    "router.post('/users/:id/reset', async (req, res) => {",
    '  const hash = await bcrypt.hash(String(req.body.password), 12);',
    "  await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, req.params.id]);",
    '  res.sendStatus(204);',
    '});',
    "router.post('/staff/:id/token', async (req, res) => {",
    "  const { rows } = await db.query('SELECT id FROM users WHERE id = $1', [req.params.id]);",
    '  if (!rows[0]) return res.sendStatus(404);',
    "  res.json({ token: jwt.sign({ sub: rows[0].id }, process.env.CLINIC_KEY, { algorithm: 'HS256', expiresIn: '8h' }) });",
    '});',
    'module.exports = router;');
  const root = seed({ ...CLINIC, 'src/routes/accounts.js': ACCOUNTS, 'src/app.js': clinicApp("app.use('/api', require('./routes/accounts'));") });
  const r = scanRepo(root, OPTS);
  for (const p of ['/api/users/:id/reset', '/api/staff/:id/token']) {
    const e = entryAt(r, 'POST', p);
    assert.equal(e?.state, 'gap', `${p}: ${JSON.stringify(e)}`);
    assert.ok(main(r).some(f => f.ruleId === 'express/missing-auth' && f.file === 'src/routes/accounts.js'), 'a main finding');
  }
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'gap');
});

test('a /login that signs a token for an id taken from the request, with no credential check first, is a gap', () => {
  const root = seed({ ...CLINIC, 'src/routes/auth.js': L("const express = require('express');", "const jwt = require('jsonwebtoken');", 'const router = express.Router();',
    "router.post('/login', (req, res) => res.json({ token: jwt.sign({ sub: String(req.body.user || '') }, process.env.CLINIC_KEY, { algorithm: 'HS256', expiresIn: '10m' }) }));",
    'module.exports = router;'), 'src/app.js': clinicApp() });
  const r = scanRepo(root, OPTS);
  assert.equal(entryAt(r, 'POST', '/auth/login')?.state, 'gap', JSON.stringify(inv(r)));
});

test('a credential check AFTER the token is issued does not count', () => {
  const root = seed({ ...CLINIC, 'src/routes/auth.js': L("const express = require('express');", "const bcrypt = require('bcrypt');", "const jwt = require('jsonwebtoken');", "const db = require('../db');",
    'const router = express.Router();',
    "router.post('/login', async (req, res) => {",
    "  const { rows } = await db.query('SELECT id, password_hash FROM users WHERE email = $1', [String(req.body.email || '')]);",
    "  res.json({ token: jwt.sign({ sub: rows[0].id }, process.env.CLINIC_KEY, { algorithm: 'HS256' }) });",
    "  await bcrypt.compare(String(req.body.password || ''), rows[0].password_hash);",
    '});',
    'module.exports = router;'), 'src/app.js': clinicApp() });
  const r = scanRepo(root, OPTS);
  assert.equal(entryAt(r, 'POST', '/auth/login')?.state, 'gap', JSON.stringify(inv(r)));
});

test('a password reset that verifies a reset token before writing is clean (gated by that token); one named "reset" that verifies nothing is a gap', () => {
  const RESET = L("const express = require('express');", "const bcrypt = require('bcrypt');", "const jwt = require('jsonwebtoken');", "const db = require('../db');",
    'const router = express.Router();',
    "router.post('/reset-password', async (req, res) => {",
    '  let claim;',
    "  try { claim = jwt.verify(String(req.body.token || ''), process.env.RESET_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).json({ error: 'expired link' }); }",
    "  await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await bcrypt.hash(String(req.body.password), 12), claim.sub]);",
    '  res.sendStatus(204);',
    '});',
    "router.post('/reset', async (req, res) => {",
    "  await db.query('UPDATE users SET password_hash = $1 WHERE email = $2', [await bcrypt.hash(String(req.body.password), 12), String(req.body.email)]);",
    '  res.sendStatus(204);',
    '});',
    'module.exports = router;');
  const root = seed({ ...CLINIC, 'src/routes/reset.js': RESET, 'src/app.js': clinicApp("app.use('/auth', require('./routes/reset'));") });
  const r = scanRepo(root, OPTS);
  assert.ok(['public', 'gated'].includes(entryAt(r, 'POST', '/auth/reset-password')?.state), JSON.stringify(inv(r)));
  assert.ok(!main(r).some(f => f.file === 'src/routes/reset.js' && f.line === 6), 'no finding on the verified reset');
  assert.equal(entryAt(r, 'POST', '/auth/reset')?.state, 'gap', JSON.stringify(inv(r)));
});

test('path words never decide: an ungated POST /webhook and POST /token that verify nothing are gaps; GET /healthz that reads a table is not public', () => {
  const root = seed({ ...CLINIC, 'src/app.js': clinicApp(
    "app.post('/webhook', async (req, res) => { await require('./db').query('INSERT INTO events (body) VALUES ($1)', [JSON.stringify(req.body)]); res.sendStatus(204); });",
    "app.post('/token', (req, res) => res.json({ token: require('jsonwebtoken').sign({ sub: req.body.id }, process.env.CLINIC_KEY, { algorithm: 'HS256' }) }));",
    "app.get('/healthz', async (req, res) => { const { rows } = await require('./db').query('SELECT id, email FROM users'); res.json(rows); });") });
  const r = scanRepo(root, OPTS);
  assert.equal(entryAt(r, 'POST', '/webhook')?.state, 'gap', JSON.stringify(inv(r)));
  assert.equal(entryAt(r, 'POST', '/token')?.state, 'gap', JSON.stringify(inv(r)));
  assert.notEqual(entryAt(r, 'GET', '/healthz')?.state, 'public', JSON.stringify(inv(r)));
});

// ── Refinement: sign-up of a NEW account and logout of the caller's own session are public by design ─────────────
const ACCT = L("const express = require('express');", "const bcrypt = require('bcrypt');", "const db = require('../db');", 'const router = express.Router();',
  "router.post('/signup', async (req, res) => {",
  "  const hash = await bcrypt.hash(String(req.body.password || ''), 12);",
  "  const { rows } = await db.query('INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3) RETURNING id', [String(req.body.email || ''), hash, 'member']);",
  '  res.status(201).json({ id: rows[0].id });',
  '});',
  "router.post('/logout', async (req, res) => {",
  "  const sid = String(req.cookies?.sid || '');",
  "  await db.query('DELETE FROM sessions WHERE token = $1', [sid]);",
  "  res.clearCookie('sid');",
  '  res.sendStatus(204);',
  '});',
  "router.post('/register/:id', async (req, res) => {",
  "  await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await bcrypt.hash(String(req.body.password), 12), req.params.id]);",
  '  res.sendStatus(204);',
  '});',
  "router.post('/register', async (req, res) => {",
  "  const hash = await bcrypt.hash(String(req.body.password || ''), 12);",
  "  await db.query('INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3)', [String(req.body.email || ''), hash, req.body.role]);",
  '  res.sendStatus(201);',
  '});',
  "router.post('/logout-all', async (req, res) => {",
  "  await db.query('DELETE FROM sessions WHERE user_id = $1', [req.body.userId]);",
  "  res.clearCookie('sid');",
  '  res.sendStatus(204);',
  '});',
  'module.exports = router;');

test('sign-up that hashes a body password into a NEW account, and logout that ends only the caller\'s session, are public; register to a request id, a role from the body, or a logout of another account are gaps', () => {
  const root = seed({ ...CLINIC, 'src/routes/account.js': ACCT, 'src/app.js': clinicApp("app.use('/account', require('./routes/account'));") });
  const r = scanRepo(root, OPTS);
  const st = (p) => entryAt(r, 'POST', p)?.state;
  assert.equal(st('/account/signup'), 'public', JSON.stringify(inv(r)));
  assert.match(entryAt(r, 'POST', '/account/signup').why, /new account/i);
  assert.equal(st('/account/logout'), 'public', JSON.stringify(inv(r)));
  assert.match(entryAt(r, 'POST', '/account/logout').why, /own session/i);
  assert.equal(st('/account/register/:id'), 'gap', 'a register that writes an id from the request');
  assert.equal(st('/account/register'), 'gap', 'a register that sets the role from the body');
  assert.equal(st('/account/logout-all'), 'gap', 'a logout that ends another account\'s sessions');
});

// ── Ruling 3: data sensitivity is deny-by-default ──────────────────────────────────────────────────────────────────
const CLIENTS = L("const express = require('express');", "const db = require('../db');", 'const router = express.Router();',
  "router.get('/search', async (req, res) => { const { rows } = await db.query('SELECT id, full_name, session_notes FROM clients WHERE full_name ILIKE $1', ['%' + String(req.query.q || '') + '%']); res.json(rows); });",
  'module.exports = router;');

test('an anonymous read of clients.session_notes (audit T2b) is unknown, not "touches no patient data", and the rows are at best partially assessed', () => {
  const root = seed({ ...CLINIC, 'src/routes/clients.js': CLIENTS, 'src/app.js': clinicApp("app.use('/api/clients', require('./routes/clients'));") });
  const r = scanRepo(root, OPTS);
  const e = entryAt(r, 'GET', '/api/clients/search');
  assert.ok(e && (e.state === 'unknown' || e.state === 'gap'), JSON.stringify(e));
  if (e.state === 'unknown') assert.match(e.why, /clients/);
  for (const id of AC) assert.ok(!CLEAN_STATES.has(hip(root, r)[id].status), `${id}: ${hip(root, r)[id].status}`);
});

test('an anonymous read of users.password_hash is a gap', () => {
  const root = seed({ ...CLINIC, 'src/app.js': clinicApp("app.get('/admin/export', async (req, res) => { const { rows } = await require('./db').query('SELECT id, email, password_hash FROM users'); res.json(rows); });") });
  const r = scanRepo(root, OPTS);
  assert.equal(entryAt(r, 'GET', '/admin/export')?.state, 'gap', JSON.stringify(inv(r)));
});

test('a table on the checked-in public-data list is public; the list has no defaults and is shown in the inventory', () => {
  const files = { ...CLINIC, 'src/app.js': clinicApp("app.get('/api/services', async (req, res) => { const { rows } = await require('./db').query('SELECT id, title, price FROM services ORDER BY title'); res.json(rows); });") };
  const without = scanRepo(seed(files), OPTS);
  assert.equal(entryAt(without, 'GET', '/api/services')?.state, 'unknown', 'no defaults: undeclared is unknown');
  assert.match(entryAt(without, 'GET', '/api/services').why, /services/);
  const root = seed({ ...files, '.chandra-security.json': '{"publicData": ["services"]}\n' });
  const r = scanRepo(root, OPTS);
  const e = entryAt(r, 'GET', '/api/services');
  assert.equal(e?.state, 'public', JSON.stringify(e));
  assert.match(e.why, /public-data|public data/i);
  assert.deepEqual(r.coverage.publicData?.tables, ['services']);
  assert.equal(r.coverage.publicData?.file, '.chandra-security.json');
  F.recordScan(root, r);
  assert.deepEqual(F.scanInventory(root).publicData?.tables, ['services'], 'shown with the inventory');
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'inventory-needs-confirmation', hip(root, r)[id].summary);
  // a declared table does not cover another one read by the same route
  const mixed = scanRepo(seed({ ...files, '.chandra-security.json': '{"publicData": ["services"]}\n', 'src/app.js': clinicApp("app.get('/api/services', async (req, res) => { const { rows } = await require('./db').query('SELECT s.title, c.full_name FROM services s JOIN clients c ON c.id = s.owner'); res.json(rows); });") }), OPTS);
  assert.notEqual(entryAt(mixed, 'GET', '/api/services')?.state, 'public');
});

test('an unnamed data-store read (a query string from a variable, a model call) is unknown, never public', () => {
  const root = seed({ ...CLINIC, 'src/app.js': clinicApp(
    "const SQL = process.env.LIST_SQL;",
    "app.get('/api/list', async (req, res) => { const { rows } = await require('./db').query(SQL); res.json(rows); });") });
  const r = scanRepo(root, OPTS);
  assert.equal(entryAt(r, 'GET', '/api/list')?.state, 'unknown', JSON.stringify(inv(r)));
});

test('require(<variable>), import(<non-literal>), require.context and import.meta.glob are unresolved mounts: unknown entries', () => {
  for (const [name, line] of [
    ['require-var', "for (const f of require('fs').readdirSync(__dirname + '/routes/extra')) app.use('/api', require('./routes/extra/' + f));"],
    ['import-var', "for (const f of ['a', 'b']) import('./routes/extra/' + f + '.js').then(m => app.use('/api', m.default));"],
    ['require-context', "const ctx = require.context('./routes/extra', false, /\\.js$/); ctx.keys().forEach(k => app.use('/api', ctx(k)));"],
    ['meta-glob', "const mods = import.meta.glob('./routes/extra/*.js', { eager: true }); for (const m of Object.values(mods)) app.use('/api', m.default);"],
  ]) {
    const root = seed({ ...CLINIC, 'src/app.js': clinicApp(line) });
    const r = scanRepo(root, OPTS);
    const u = inv(r).filter(e => e.kind === 'mount' && e.state === 'unknown' && e.file === 'src/app.js');
    assert.equal(u.length, 1, `${name}: ${JSON.stringify(inv(r))}`);
    for (const id of AC) assert.equal(hip(root, r)[id].status, 'partially-assessed', `${name} ${id}: ${hip(root, r)[id].summary}`);
  }
});

test('the audit T6x shape: a dynamic loader plus an exclude list is partially assessed and cannot be confirmed', () => {
  const RECORDS = L("const express = require('express');", "const db = require('../../db');", 'const router = express.Router();',
    "router.get('/patients', async (req, res) => { const { rows } = await db.query('SELECT * FROM patients'); res.json(rows); });", 'module.exports = router;');
  const root = seed({ ...CLINIC, 'src/routes/extra/records.js': RECORDS,
    'src/app.js': clinicApp("for (const f of require('fs').readdirSync(__dirname + '/routes/extra')) app.use('/api', require('./routes/extra/' + f));") });
  const r = scanRepo(root, { ...OPTS, exclude: ['src/routes/extra/records.js'] });
  F.recordScan(root, r);
  for (const id of AC) {
    const s = F.hipaaAppFor(root).safeguards.find(x => x.id === id);
    assert.equal(s.status, 'partially-assessed', s.summary);
    assert.match(s.summary, /records\.js/);
  }
  assert.throws(() => F.confirmInventory(root, { note: NOTE, ...bound(root, 'dr-bob') }, { by: 'dr-bob' }), e => e.status === 409);
});

// ── Ruling 2: a confirmation is bound to everything that produced it ───────────────────────────────────────────────
test('coverage carries an inventory hash and an options hash; the HIPAA rows show the options hash (round 24: never the inventory hash)', async () => {
  const root = seed({ ...CLINIC, 'src/app.js': clinicApp() });
  const r = scanRepo(root, OPTS);
  assert.match(r.coverage.inventoryHash, /^[0-9a-f]{64}$/);
  assert.match(r.coverage.optionsHash, /^[0-9a-f]{64}$/);
  assert.equal(scanRepo(root, OPTS).coverage.inventoryHash, r.coverage.inventoryHash, 'stable');
  assert.notEqual(scanRepo(root, { ...OPTS, timeBudgetMs: 90_000 }).coverage.optionsHash, r.coverage.optionsHash, 'budgets are options');
  assert.notEqual(scanRepo(root, { ...OPTS, includeTests: true }).coverage.optionsHash, r.coverage.optionsHash, 'includeTests is an option');
  F.recordScan(root, r);
  const v = F.scanInventory(root);
  assert.equal(v.inventoryHash, r.coverage.inventoryHash); assert.equal(v.optionsHash, r.coverage.optionsHash);
  const row = F.hipaaAppFor(root).safeguards.find(s => s.id === AC[0]);
  assert.equal(row.inventoryHash, undefined, 'round 24 (ruling 2): the inventory hash is not served'); assert.equal(row.optionsHash, r.coverage.optionsHash);
  // round 23 (ruling 3) / round 24 (ruling 2): the hash sent is the one the panel computed over the entries it received
  const view = await M.loadInventory(async (page, size) => F.inventoryPage(root, { page, pageSize: size }, { by: 'dr-alice' }));
  assert.equal(view.hash, F.receivedHashOf(v.inventory));
  assert.deepEqual(M.confirmBody(root, NOTE, row, view), { root, note: NOTE, scanId: row.scanId, codeHash: row.codeHash, inventoryHash: view.hash, optionsHash: row.optionsHash });
});

test('confirming needs all four bindings; a missing or stale inventory or options hash is refused with 409', () => {
  const root = seed({ ...CLINIC, 'src/app.js': clinicApp() });
  F.recordScan(root, scanRepo(root, OPTS));
  const b = bound(root, 'dr-alice');
  assert.throws(() => F.confirmInventory(root, { note: NOTE, scanId: b.scanId, codeHash: b.codeHash }, { by: 'dr-alice' }), e => e.status === 409);
  assert.throws(() => F.confirmInventory(root, { note: NOTE, ...b, inventoryHash: 'ab'.repeat(32) }, { by: 'dr-alice' }), e => e.status === 409);
  assert.throws(() => F.confirmInventory(root, { note: NOTE, ...b, optionsHash: 'cd'.repeat(32) }, { by: 'dr-alice' }), e => e.status === 409);
  const c = F.confirmInventory(root, { note: NOTE, ...b }, { by: 'dr-alice' });
  assert.equal(c.optionsHash, b.optionsHash);
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'no-gaps-found');
});

test('a later scan with the same code but another inventory or other options resets the confirmation', () => {
  const root = seed({ ...CLINIC, 'src/app.js': clinicApp() });
  const r = scanRepo(root, OPTS);
  F.recordScan(root, r);
  F.confirmInventory(root, { note: NOTE, ...bound(root, 'dr-alice') }, { by: 'dr-alice' });
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'no-gaps-found');
  // same code, another inventory (as a different scanner input would give)
  const r2 = structuredClone(r); r2.coverage.inventoryHash = 'ef'.repeat(32);
  F.recordScan(root, r2);
  assert.ok(F.inventoryConfirmation(root).reset, 'reset by another inventory');
  assert.match(F.inventoryConfirmation(root).reset.why, /inventory/);
  assert.notEqual(F.hipaaAppFor(root).safeguards[0].status, 'no-gaps-found');
  // confirm again, then a scan with other options
  F.recordScan(root, scanRepo(root, OPTS));
  F.confirmInventory(root, { note: NOTE, ...bound(root, 'dr-alice') }, { by: 'dr-alice' });
  F.recordScan(root, scanRepo(root, { ...OPTS, timeBudgetMs: 60_000 }));
  assert.ok(F.inventoryConfirmation(root).reset, 'reset by other options');
  assert.match(F.inventoryConfirmation(root).reset.why, /option/);
});

test('a scan with an exclude list cannot reach the confirmed state: partially assessed, naming the exclusion; a confirmation from a full scan resets', () => {
  const root = seed({ ...CLINIC, 'src/app.js': clinicApp(), 'tools/seed.js': 'module.exports = 1;\n' });
  F.recordScan(root, scanRepo(root, OPTS));
  F.confirmInventory(root, { note: NOTE, ...bound(root, 'dr-alice') }, { by: 'dr-alice' });
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'no-gaps-found');
  const r = scanRepo(root, { ...OPTS, exclude: ['tools'] });
  F.recordScan(root, r);
  assert.ok(F.inventoryConfirmation(root).reset, 'the full-scan confirmation does not cover a scan with excludes');
  for (const id of AC) {
    const s = F.hipaaAppFor(root).safeguards.find(x => x.id === id);
    assert.equal(s.status, 'partially-assessed', s.summary);
    assert.match(s.summary, /exclu/i); assert.match(s.summary, /tools/);
  }
  assert.throws(() => F.confirmInventory(root, { note: NOTE, ...bound(root, 'dr-alice') }, { by: 'dr-alice' }), e => e.status === 409 && /exclu/i.test(e.message));
});

test('the audit T4 shape: a route added to a git-ignored file that shipped code requires resets the confirmation', () => {
  const ADMIN = L("const express = require('express');", "const db = require('../db');", "const { requireAuth } = require('../auth');", 'const router = express.Router();',
    "router.get('/stats', requireAuth, async (req, res) => { const { rows } = await db.query('SELECT count(*) AS n FROM users'); res.json(rows[0]); });",
    'module.exports = router;');
  const root = seed({ ...CLINIC, '.gitignore': 'node_modules/\nsrc/routes/local-admin.js\n', 'src/routes/local-admin.js': ADMIN,
    'src/app.js': clinicApp("app.use('/admin', require('./routes/local-admin'));") });
  const git = spawnSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  if (git.status !== 0) return;   // no git here: the ignore rule cannot apply
  const r1 = scanRepo(root, OPTS);
  F.recordScan(root, r1);
  for (const id of AC) assert.equal(F.hipaaAppFor(root).safeguards.find(x => x.id === id).status, 'inventory-needs-confirmation');
  F.confirmInventory(root, { note: NOTE, ...bound(root, 'dr-alice') }, { by: 'dr-alice' });
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'no-gaps-found');
  // a gated stats route becomes a gated stats route plus one more gated route: the code hash still changes
  const p = join(root, 'src/routes/local-admin.js');
  writeFileSync(p, readFileSync(p, 'utf8').replace('module.exports', "router.get('/count', requireAuth, async (req, res) => res.json({ n: 1 }));\nmodule.exports"));
  const r2 = scanRepo(root, OPTS);
  assert.notEqual(r2.coverage.codeHash, r1.coverage.codeHash, 'the required ignored file is in the code hash');
  F.recordScan(root, r2);
  assert.ok(F.inventoryConfirmation(root).reset);
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'inventory-needs-confirmation');
});

test('panel logic: the public-data list and a partial scan are shown in words', () => {
  assert.match(M.publicDataLine(null), /none declared/);
  assert.match(M.publicDataLine({ found: true, file: '.chandra-security.json', tables: ['services', 'opening_hours'] }), /services, opening_hours/);
  assert.equal(M.partialScanLine([]), '');
  assert.match(M.partialScanLine([{ key: 'exclude list', why: 'the scan was given the exclude list "tools"' }]), /tools.*cannot be confirmed/);
});

// ── Keep: clean realistic apps of my own still reach "inventory needs confirmation" ───────────────────────────────
test('clean app A (Express, refresh tokens verified, logout gated, liveness ping) reaches INC, then NGF after a named confirmation', () => {
  const AUTH = L("const express = require('express');", "const bcrypt = require('bcrypt');", "const jwt = require('jsonwebtoken');", "const db = require('../db');", "const { requireAuth } = require('../auth');",
    'const router = express.Router();',
    'const issue = (id) => ({',
    "  access: jwt.sign({ sub: id }, process.env.CLINIC_KEY, { algorithm: 'HS256', expiresIn: '15m' }),",
    "  refresh: jwt.sign({ sub: id, kind: 'refresh' }, process.env.REFRESH_KEY, { algorithm: 'HS256', expiresIn: '7d' }),",
    '});',
    "router.post('/login', async (req, res) => {",
    "  const { rows } = await db.query('SELECT id, password_hash FROM users WHERE email = $1', [String(req.body.email || '')]);",
    "  const ok = rows[0] && await bcrypt.compare(String(req.body.password || ''), rows[0].password_hash);",
    "  if (!ok) return res.status(401).json({ error: 'bad login' });",
    '  res.json(issue(rows[0].id));',
    '});',
    "router.post('/refresh', (req, res) => {",
    '  let claim;',
    "  try { claim = jwt.verify(String(req.body.refresh || ''), process.env.REFRESH_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).json({ error: 'sign in again' }); }",
    '  res.json(issue(claim.sub));',
    '});',
    "router.post('/logout', requireAuth, (req, res) => res.sendStatus(204));",
    'module.exports = router;');
  const root = seed({ ...CLINIC, 'src/routes/auth.js': AUTH,
    'src/routes/visits.js': L("const express = require('express');", "const db = require('../db');", 'const router = express.Router();',
      "router.get('/', async (req, res) => { const { rows } = await db.query('SELECT id, starts_at FROM visits WHERE clinician = $1', [req.user.sub]); res.json(rows); });",
      "router.delete('/:id', async (req, res) => { await db.query('DELETE FROM visits WHERE id = $1 AND clinician = $2', [req.params.id, req.user.sub]); res.sendStatus(204); });",
      'module.exports = router;'),
    'src/app.js': clinicApp("app.get('/live', async (req, res) => { await require('./db').query('SELECT 1'); res.json({ ok: true }); });",
      "app.use('/api/visits', requireAuth, require('./routes/visits'));") });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(main(r).map(f => `${f.ruleId} ${f.file}:${f.line} ${f.message}`), []);
  for (const p of ['/auth/login', '/auth/refresh']) assert.equal(entryAt(r, 'POST', p)?.state, 'public', `${p}: ${JSON.stringify(inv(r))}`);
  assert.equal(entryAt(r, 'POST', '/auth/logout')?.state, 'gated');
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'inventory-needs-confirmation', `${id}: ${hip(root, r)[id].summary} ${JSON.stringify(inv(r))}`);
  F.recordScan(root, r);
  F.confirmInventory(root, { note: NOTE, ...bound(root, 'dr-alice') }, { by: 'dr-alice' });
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'no-gaps-found');
});

test('clean app B (Express, invite-verified sign-up, public catalogue declared, static assets) reaches INC', () => {
  const SIGNUP = L("const express = require('express');", "const bcrypt = require('bcrypt');", "const jwt = require('jsonwebtoken');", "const db = require('../db');",
    'const router = express.Router();',
    "router.post('/signup', async (req, res) => {",
    '  let invite;',
    "  try { invite = jwt.verify(String(req.body.invite || ''), process.env.INVITE_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).json({ error: 'invite expired' }); }",
    "  const { rows } = await db.query('INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id', [invite.email, await bcrypt.hash(String(req.body.password), 12)]);",
    "  res.status(201).json({ token: jwt.sign({ sub: rows[0].id }, process.env.CLINIC_KEY, { algorithm: 'HS256', expiresIn: '15m' }) });",
    '});',
    'module.exports = router;');
  const CATALOG = L("const express = require('express');", "const db = require('../db');", 'const router = express.Router();',
    "router.get('/services', async (req, res) => { const { rows } = await db.query('SELECT id, title, minutes, price FROM services ORDER BY title'); res.json(rows); });",
    "router.get('/opening-hours', async (req, res) => { const { rows } = await db.query('SELECT weekday, opens, closes FROM opening_hours'); res.json(rows); });",
    'module.exports = router;');
  const root = seed({ ...CLINIC, '.chandra-security.json': '{ "publicData": ["services", "opening_hours"] }\n', 'src/routes/signup.js': SIGNUP, 'src/routes/catalog.js': CATALOG,
    'src/app.js': clinicApp("app.use(express.static('public'));", "app.use('/auth', require('./routes/signup'));", "app.use('/catalog', require('./routes/catalog'));") });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(main(r).map(f => `${f.ruleId} ${f.file}:${f.line} ${f.message}`), []);
  assert.equal(entryAt(r, 'POST', '/auth/signup')?.state, 'public', JSON.stringify(inv(r)));
  for (const p of ['/catalog/services', '/catalog/opening-hours']) assert.equal(entryAt(r, 'GET', p)?.state, 'public', `${p}: ${JSON.stringify(inv(r))}`);
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'inventory-needs-confirmation', `${id}: ${hip(root, r)[id].summary} ${JSON.stringify(inv(r))}`);
});

test('clean app C (Hono, OAuth callback that exchanges the code before it sets the session, jwt on /api/*) reaches INC', () => {
  const root = seed({ 'package.json': '{"name":"portal","type":"module","dependencies":{"hono":"4.4.0","jose":"5.2.0"}}',
    'src/db.js': 'export const db = { query: async () => ({ rows: [] }) };\n',
    'src/index.js': L("import { Hono } from 'hono';", "import { jwt, sign } from 'hono/jwt';", "import { setCookie } from 'hono/cookie';", "import { db } from './db.js';",
      'const app = new Hono();',
      "app.get('/health', (c) => c.json({ ok: true }));",
      "app.get('/oauth/callback', async (c) => {",
      "  const res = await fetch(process.env.IDP_TOKEN_URL, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: c.req.query('code') || '', client_id: process.env.IDP_CLIENT, client_secret: process.env.IDP_SECRET, redirect_uri: process.env.IDP_REDIRECT }) });",
      "  if (!res.ok) return c.text('sign-in failed', 401);",
      '  const { id_token } = await res.json();',
      "  setCookie(c, 'session', await sign({ sub: id_token }, process.env.SESSION_KEY), { httpOnly: true, secure: true, sameSite: 'Lax' });",
      "  return c.redirect('/');",
      '});',
      "app.use('/api/*', jwt({ secret: process.env.SESSION_KEY }));",
      // round 30: Hono's c.req.param is read as a record id now, so this clean app scopes the lookup to the caller
      "app.get('/api/patients/:id', async (c) => c.json((await db.query('SELECT id, name FROM patients WHERE id = $1 AND clinic_id = $2', [c.req.param('id'), c.get('jwtPayload').clinicId])).rows));",
      "app.post('/api/notes', async (c) => { await db.query('INSERT INTO notes (body) VALUES ($1)', [String((await c.req.json()).body)]); return c.body(null, 201); });",
      'export default app;') });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(main(r).map(f => `${f.ruleId} ${f.file}:${f.line} ${f.message}`), []);
  assert.equal(entryAt(r, 'GET', '/oauth/callback')?.state, 'public', JSON.stringify(inv(r)));
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'inventory-needs-confirmation', `${id}: ${hip(root, r)[id].summary} ${JSON.stringify(inv(r))}`);
});
