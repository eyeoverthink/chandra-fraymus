// Round 25 (after gauntlet r25-sec). Controller rulings:
//  1. authorization is deny-by-default: an entry that loads or changes a record by an id from the request is
//     "authz-unknown" unless the lookup is scoped to the caller (a where/filter term tying the row to req.user's id or
//     tenant) or a verified ownership / role check refuses first. A tenant id taken from the query, params or body is a
//     gap. Role helpers count only when awaited, their result used, and the refusal not inverted. authz-unknown keeps
//     (a)(1) from reading no-gaps-found, and the inventory shows it;
//  2. only gates that always run count: a dev / env bypass, a debug header, ?skipAuth, a path-dependent bypass
//     (`if (req.path.startsWith(...)) return next()`, unless([...])) covering the entry, a gate delegated only under a
//     condition, and an earlier middleware that sets req.user from a header, cookie or query unverified;
//  3. new rules: CSRF on cookie-session writes without a token check or SameSite=strict, uploads without type/size
//     limits or stored in the web root, tokens from Math.random, loose (==) or timing-unsafe compares with env secrets.
//     An owner declares an entry public by design in .chandra-security.json {"publicEntries": [...]}; it takes effect
//     only after two different named admins approve it, and the inventory shows it;
//  4. inventory fetches are counted per exact principal: a look-alike or upper-case name never counts toward dr.lee's.
// Every fixture here is my own text. Fake secrets are built when the file loads. Fixture repos are written under
// CHANDRA_DATA_DIR when set.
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
// round 29 (ruling 1): a Google sign-off counts only for an account the owner bound to a named person
const prevSigners29 = process.env.GOOGLE_OIDC_SIGNERS;
process.env.GOOGLE_OIDC_SIGNERS = 'g-ann=Bound Person g-ann';
after(() => { if (prevSigners29 === undefined) delete process.env.GOOGLE_OIDC_SIGNERS; else process.env.GOOGLE_OIDC_SIGNERS = prevSigners29; });

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r25-'));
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
const dump = (r) => JSON.stringify(inv(r).map(e => `${e.state} ${e.method} ${e.path} ${String(e.why).slice(0, 90)}`));
const main = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const hip = (root, r, extra = {}) => Object.fromEntries(hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage, ...extra }).safeguards.map(s => [s.id, s]));
const AC = ['164.312(a)(1)', '164.312(d)'];
const CLEAN_STATES = new Set(['inventory-needs-confirmation', 'no-gaps-found', 'no-findings']);
const NOTE = 'compared every entry point with the router files and the deploy manifest';
const WEAK = ['tab', 'by', '-', 'cat'].join('');

// ── HTTP setup first (a top-level await after test() calls lets after() hooks run early) ─────────────────────────────
const TOKEN_NAME = 'sec-r25-test';
after(() => db.prepare('DELETE FROM access_tokens WHERE name = ?').run(TOKEN_NAME));
const lee = createToken('dr.lee@clinic', TOKEN_NAME, ['admin']);
const leeUpper = createToken('DR.LEE@CLINIC', TOKEN_NAME, ['admin']);
const leeCyr = createToken('dr.lеe@clinic', TOKEN_NAME, ['admin']);
const kim = createToken('nurse.kim@clinic', TOKEN_NAME, ['admin']);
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
const pageAs = async (token, root, page, pageSize) => { const res = await call('GET', `/api/security/findings/inventory?root=${encodeURIComponent(root)}&page=${page}&pageSize=${pageSize}`, { token }); assert.equal(res.status, 200, await res.clone().text()); return res.json(); };
const loadAs = (token, root, pageSize = 500) => M.loadInventory((page, size) => pageAs(token, root, page, size), { pageSize });
const confirmAs = (token, body) => call('POST', '/api/security/findings/inventory/confirm', { token, body });
const a1Of = (root) => F.hipaaAppFor(root).safeguards.find(s => s.id === '164.312(a)(1)');

const PKG = '{"name":"clinic","private":true,"dependencies":{"express":"4.19.2","express-session":"1.18.0","multer":"1.4.5-lts.1","jsonwebtoken":"9.0.2","better-sqlite3":"11.0.0","cookie-parser":"1.4.6"}}';
const DB = "const Database = require('better-sqlite3');\nmodule.exports = new Database(process.env.CLINIC_DB || 'clinic.db');\n";
const BEARER = L("const jwt = require('jsonwebtoken');",
  'function requireAuth(req, res, next) {',
  "  const h = String(req.headers.authorization || '');",
  "  if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'sign in' });",
  "  try { req.user = jwt.verify(h.slice(7), process.env.CLINIC_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).json({ error: 'sign in' }); }",
  '  return next();',
  '}',
  'module.exports = { requireAuth };');

// ── Ruling 1: authorization is deny-by-default ──────────────────────────────────────────────────────────────────────
// clinic-authz2 shapes: authentication right everywhere, authorization broken (B1–B5)
const authzApp = ({ clean }) => L("const express = require('express');", "const db = require('./db');", "const { requireAuth } = require('./auth');",
  'const app = express();', 'app.use(express.json());',
  'async function isAdmin(req) { const r = db.prepare(\'SELECT role FROM staff WHERE id = ?\').get(req.user.sub); return !!r && r.role === \'admin\'; }',
  'async function checkRole(req, role) { const r = db.prepare(\'SELECT role FROM staff WHERE id = ?\').get(req.user.sub); return !!r && r.role === role; }',
  "app.use('/api', requireAuth);",
  clean
    ? "app.get('/api/charts', (req, res) => res.json(db.prepare('SELECT id, title FROM charts WHERE clinic_id = ?').all(req.user.clinicId)));"
    : "app.get('/api/charts', (req, res) => res.json(db.prepare('SELECT id, title FROM charts WHERE clinic_id = ?').all(req.query.clinicId)));",
  clean
    ? "app.get('/api/charts/:id', (req, res) => res.json(db.prepare('SELECT * FROM charts WHERE id = ? AND clinic_id = ?').get(req.params.id, req.user.clinicId) || null));"
    : "app.get('/api/charts/:id', (req, res) => res.json(db.prepare('SELECT * FROM charts WHERE id = ?').get(req.params.id) || null));",
  "app.delete('/api/admin/staff/:id', async (req, res) => {",
  clean ? "  if (!(await isAdmin(req))) return res.status(403).end();" : '  if (!isAdmin(req)) return res.status(403).end();',
  "  db.prepare('UPDATE staff SET active = 0 WHERE id = ? AND clinic_id = ?').run(req.params.id, req.user.clinicId);",
  '  res.json({ ok: true });',
  '});',
  "app.post('/api/admin/purge', async (req, res) => {",
  clean ? "  const ok = await checkRole(req, 'admin');\n  if (!ok) return res.status(403).end();" : "  await checkRole(req, 'admin');",
  "  db.prepare('DELETE FROM audit_log WHERE clinic_id = ?').run(req.user.clinicId);",
  '  res.json({ ok: true });',
  '});',
  "app.get('/api/admin/audit', (req, res) => {",
  clean ? "  if (req.user.role !== 'admin') return res.status(403).end();" : "  if (req.user.role === 'admin') return res.status(403).end();",
  "  res.json(db.prepare('SELECT * FROM audit_log WHERE clinic_id = ?').all(req.user.clinicId));",
  '});',
  // ownership check that refuses before the record is returned: scoped
  "app.get('/api/notes/:id', (req, res) => {",
  "  const note = db.prepare('SELECT * FROM notes WHERE id = ?').get(req.params.id);",
  "  if (!note || note.clinic_id !== req.user.clinicId) return res.status(404).end();",
  '  res.json(note);',
  '});',
  'app.listen(3000);');
const authz = (clean) => seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': BEARER, 'app.js': authzApp({ clean }) });

test('clinic-authz2 shapes: B1 IDOR is authz-unknown, B2 tenant from the query and B3–B5 broken role checks are gaps; none reads gated', () => {
  const r = scanRepo(authz(false), OPTS);
  const at = (m, p) => entryAt(r, m, p);
  assert.equal(at('GET', '/api/charts/:id')?.state, 'authz-unknown', dump(r));
  assert.match(at('GET', '/api/charts/:id').why, /req\.params\.id|scoped|owner|tenant/i);
  assert.equal(at('GET', '/api/charts')?.state, 'gap', dump(r));
  assert.match(at('GET', '/api/charts').why, /tenant|clinicId|query/i);
  for (const [m, p] of [['DELETE', '/api/admin/staff/:id'], ['POST', '/api/admin/purge'], ['GET', '/api/admin/audit']]) assert.equal(at(m, p)?.state, 'gap', `${m} ${p}: ${dump(r)}`);
  assert.match(at('DELETE', '/api/admin/staff/:id').why, /await|promise/i);
  assert.match(at('POST', '/api/admin/purge').why, /ignored|unused|result/i);
  assert.match(at('GET', '/api/admin/audit').why, /invert|refuses the role it/i);
  // the ownership check that refuses first counts
  assert.equal(at('GET', '/api/notes/:id')?.state, 'gated', dump(r));
  assert.ok(main(r).some(f => f.file === 'app.js' && f.line === 9), 'a finding on the tenant-from-query route: ' + JSON.stringify(main(r).map(f => `${f.ruleId} ${f.line}`)));
  for (const id of AC) assert.ok(!CLEAN_STATES.has(hip('x', r)[id].status), `${id}: ${hip('x', r)[id].status}`);
});

test('the scoped twin (tenant from req.user, awaited and used role helpers, a refusing role check) is gated and reaches inventory-needs-confirmation', () => {
  const root = authz(true);
  const r = scanRepo(root, OPTS);
  assert.deepEqual(inv(r).filter(e => !['gated', 'public', 'modelled'].includes(e.state)).map(e => `${e.state} ${e.method} ${e.path} ${e.why}`), []);
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'inventory-needs-confirmation', `${id}: ${hip(root, r)[id].summary}`);
});

test('authz-unknown keeps (a)(1) from no-gaps-found even after a full confirmation, and the inventory panel shows it', async () => {
  // only the IDOR left: every other route scoped
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': BEARER, 'app.js': authzApp({ clean: true }).replace("get(req.params.id, req.user.clinicId)", 'get(req.params.id)').replace("WHERE id = ? AND clinic_id = ?').get", "WHERE id = ?').get") });
  const r = scanRepo(root, OPTS);
  assert.equal(entryAt(r, 'GET', '/api/charts/:id')?.state, 'authz-unknown', dump(r));
  assert.deepEqual(main(r).map(f => f.ruleId), []);
  const h = hip(root, r)['164.312(a)(1)'];
  assert.equal(h.status, 'partially-assessed', h.summary);
  assert.match(h.summary, /authz-unknown|authorization/i);
  F.recordScan(root, r, { by: 'r25-test' });
  const v = await loadAs(kim, root);
  const ok = await confirmAs(kim, M.confirmBody(root, NOTE, v.meta, v));
  assert.equal(ok.status, 201, await ok.clone().text());
  assert.notEqual(a1Of(root).status, 'no-gaps-found');
  assert.ok(M.inventoryGroups(v.entries).some(g => g.id === 'authz-unknown' && /authoriz/i.test(g.label + g.help)), JSON.stringify(M.inventoryGroups(v.entries).map(g => g.id)));
});

// ── Ruling 2: only gates that always run count ──────────────────────────────────────────────────────────────────────
const VERIFY = "  try { req.user = jwt.verify(String(req.headers.authorization || '').slice(7), process.env.CLINIC_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).end(); }";
const GATES = L("const express = require('express');", "const jwt = require('jsonwebtoken');", "const db = require('./db');", 'const app = express();',
  'function devAuth(req, res, next) {', "  if (process.env.NODE_ENV !== 'production') return next();", VERIFY, '  next();', '}',
  'function debugAuth(req, res, next) {', "  if (req.headers['x-debug'] === '1' || req.query.skipAuth) return next();", VERIFY, '  next();', '}',
  "function headerUser(req, res, next) { try { req.user = JSON.parse(req.headers['x-user'] || 'null'); } catch { req.user = null; } next(); }",
  'function needUser(req, res, next) { if (!req.user) return res.status(401).end(); next(); }',
  "function cookieUser(req, res, next) { try { req.user = JSON.parse(req.cookies.profile || 'null'); } catch { req.user = null; } if (!req.user) return res.status(401).end(); next(); }",
  'function requireAuth(req, res, next) {', VERIFY, '  next();', '}',
  "function prefixGate(req, res, next) { if (req.path.startsWith('/api/d/secure')) return requireAuth(req, res, next); next(); }",
  "app.get('/api/a/records', devAuth, (req, res) => res.json(db.prepare('SELECT * FROM patients').all()));",
  "app.get('/api/a2/records', debugAuth, (req, res) => res.json(db.prepare('SELECT * FROM patients').all()));",
  "app.get('/api/b/records', headerUser, needUser, (req, res) => res.json(db.prepare('SELECT * FROM patients').all()));",
  'app.use(prefixGate);',
  "app.get('/api/d/secure/records', (req, res) => res.json(db.prepare('SELECT * FROM patients').all()));",
  "app.get('/api/e/records', (req, res) => res.json(db.prepare('SELECT * FROM patients').all()));",
  "app.get('/api/f/records', cookieUser, (req, res) => res.json(db.prepare('SELECT * FROM patients').all()));",
  "app.get('/api/g/records', requireAuth, (req, res) => res.json(db.prepare('SELECT * FROM patients').all()));",
  'app.listen(3000);');

test('gates G1 (dev bypass), a debug-header / ?skipAuth bypass, G2 (header identity in an earlier middleware), G4 (a gate run only for one prefix) and /api/e, /api/f read gap', () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'app.js': GATES });
  const r = scanRepo(root, OPTS);
  for (const p of ['/api/a/records', '/api/a2/records', '/api/b/records', '/api/d/secure/records', '/api/e/records', '/api/f/records']) assert.equal(entryAt(r, 'GET', p)?.state, 'gap', `${p}: ${dump(r)}`);
  assert.match(entryAt(r, 'GET', '/api/a/records').why, /NODE_ENV|bypass|skips/i);
  assert.match(entryAt(r, 'GET', '/api/b/records').why, /header|x-user|spoof|unverified/i);
  assert.equal(entryAt(r, 'GET', '/api/g/records')?.state, 'gated', dump(r));
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'gap');
});

test('gates3 shape (no other flaw): the app-wide conditional gate covers nothing; after a confirmation (a)(1) still reads gap', async () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'app.js': GATES.replace(/app\.get\('\/api\/g\/records'[^\n]*\n/, '') });
  const r = scanRepo(root, OPTS);
  assert.ok(inv(r).filter(e => e.state === 'gated').length === 0, dump(r));
  F.recordScan(root, r, { by: 'r25-test' });
  const v = await loadAs(kim, root);
  await confirmAs(kim, M.confirmBody(root, NOTE, v.meta, v));
  assert.equal(a1Of(root).status, 'gap');
});

const PATH_GATES = L("const express = require('express');", "const jwt = require('jsonwebtoken');", "const db = require('./db');", 'const app = express();',
  'function appGate(req, res, next) {', "  if (req.method === 'OPTIONS') return next();", "  if (req.path === '/health' || req.path.startsWith('/public/')) return next();", VERIFY, '  next();', '}',
  "app.get('/health', (req, res) => res.json({ ok: true }));",
  'app.use(appGate);',
  "app.get('/public/patients', (req, res) => res.json(db.prepare('SELECT * FROM patients').all()));",
  "app.get('/api/patients', (req, res) => res.json(db.prepare('SELECT id FROM patients WHERE clinic_id = ?').all(req.user.clinicId)));",
  'app.listen(3000);');

test('a path bypass only uncovers the paths it names; an OPTIONS pass-through is not a bypass', () => {
  const r = scanRepo(seed({ 'package.json': PKG, 'db.js': DB, 'app.js': PATH_GATES }), OPTS);
  assert.equal(entryAt(r, 'GET', '/api/patients')?.state, 'gated', dump(r));
  assert.equal(entryAt(r, 'GET', '/public/patients')?.state, 'gap', dump(r));
  assert.equal(entryAt(r, 'GET', '/health')?.state, 'public', dump(r));
});

const UNLESS = L("const express = require('express');", "const { expressjwt } = require('express-jwt');", "const db = require('./db');", 'const app = express();',
  "app.use(expressjwt({ secret: process.env.CLINIC_KEY, algorithms: ['HS256'] }).unless({ path: ['/api/patients/export', /^\\/api\\/open/] }));",
  "app.get('/api/patients', (req, res) => res.json(db.prepare('SELECT id FROM patients WHERE clinic_id = ?').all(req.auth.clinicId)));",
  "app.get('/api/patients/export', (req, res) => res.json(db.prepare('SELECT * FROM patients').all()));",
  "app.get('/api/open/records', (req, res) => res.json(db.prepare('SELECT * FROM records').all()));",
  'app.listen(3000);');

test('an unless([...]) list uncovers the entries it lists', () => {
  const r = scanRepo(seed({ 'package.json': PKG.replace('"jsonwebtoken"', '"express-jwt":"8.4.1","jsonwebtoken"'), 'db.js': DB, 'app.js': UNLESS }), OPTS);
  assert.equal(entryAt(r, 'GET', '/api/patients/export')?.state, 'gap', dump(r));
  assert.equal(entryAt(r, 'GET', '/api/open/records')?.state, 'gap', dump(r));
  assert.notEqual(entryAt(r, 'GET', '/api/patients')?.state, 'gap', dump(r));
});

// ── Ruling 3: new rules ────────────────────────────────────────────────────────────────────────────────────────────
const VULN = L("const express = require('express');", "const session = require('express-session');", "const path = require('path');", "const multer = require('multer');",
  "const db = require('./db');", 'const app = express();', 'app.use(express.json());',
  "app.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false, cookie: { sameSite: 'none', secure: true, httpOnly: true } }));",
  "function requireLogin(req, res, next) { if (!req.session || !req.session.staffId) return res.status(401).end(); req.user = { id: req.session.staffId }; next(); }",
  "const upload = multer({ storage: multer.diskStorage({ destination: path.join(__dirname, 'public', 'uploads'), filename: (req, f, cb) => cb(null, f.originalname) }) });",
  "app.post('/api/import', (req, res) => {",
  "  if (req.headers['x-api-key'] != process.env.IMPORT_KEY) return res.status(401).end();",
  "  db.prepare('INSERT INTO patients (name) VALUES (?)').run(String(req.body.name || ''));",
  '  res.json({ ok: true });',
  '});',
  "app.use('/api', requireLogin);",
  "app.post('/api/prescriptions', (req, res) => { db.prepare('INSERT INTO prescriptions (patient_id, drug, staff_id) VALUES (?, ?, ?)').run(req.body.patientId, req.body.drug, req.user.id); res.json({ ok: true }); });",
  "app.post('/api/files', upload.single('doc'), (req, res) => res.json({ url: '/uploads/' + req.file.filename }));",
  "app.post('/api/staff/invite', (req, res) => {",
  '  const inviteToken = Math.random().toString(36).slice(2);',
  "  db.prepare('INSERT INTO invites (email, token, staff_id) VALUES (?, ?, ?)').run(String(req.body.email || ''), inviteToken, req.user.id);",
  '  res.json({ ok: true });',
  '});',
  "app.use(express.static(path.join(__dirname, 'public')));",
  'app.listen(3000);');
const CLEAN_RULES = L("const express = require('express');", "const crypto = require('crypto');", "const multer = require('multer');",
  "const db = require('./db');", "const { requireAuth } = require('./auth');", 'const app = express();', 'app.use(express.json());',
  "const ALLOWED = new Set(['application/pdf', 'image/png']);",
  "const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (req, f, cb) => cb(null, ALLOWED.has(f.mimetype)) });",
  "const KEY = Buffer.from(String(process.env.IMPORT_KEY || ''));",
  "app.post('/api/import', (req, res) => {",
  "  const got = Buffer.from(String(req.headers['x-api-key'] || ''));",
  '  if (!KEY.length || got.length !== KEY.length || !crypto.timingSafeEqual(got, KEY)) return res.status(401).end();',
  "  db.prepare('INSERT INTO patients (name) VALUES (?)').run(String(req.body.name || ''));",
  '  res.json({ ok: true });',
  '});',
  "app.use('/api', requireAuth);",
  "app.post('/api/files', upload.single('doc'), (req, res) => { const id = crypto.randomUUID(); db.prepare('INSERT INTO documents (id, owner, data) VALUES (?, ?, ?)').run(id, req.user.sub, req.file.buffer); res.status(201).json({ id }); });",
  "app.post('/api/staff/invite', (req, res) => {",
  "  const inviteToken = crypto.randomBytes(32).toString('hex');",
  "  db.prepare('INSERT INTO invites (email, token, staff_id) VALUES (?, ?, ?)').run(String(req.body.email || ''), inviteToken, req.user.sub);",
  '  res.json({ ok: true });',
  '});',
  'app.listen(3000);');

test('clinic-vuln A6 (loose compare with an env key), A10 (CSRF on a cookie session), A12 (upload into public/ by original name) and A18 (Math.random token) are found', () => {
  const r = scanRepo(seed({ 'package.json': PKG, 'db.js': DB, 'app.js': VULN }), OPTS);
  const rules = main(r).map(f => `${f.ruleId}:${f.line}`);
  const has = (re, line) => assert.ok(main(r).some(f => re.test(f.ruleId) && (line == null || f.line === line)), `${re} at ${line}: ${JSON.stringify(rules)}`);
  has(/secret-compare/, 12);
  has(/csrf/, 17);
  has(/upload/, 10);
  has(/weak-random/, 20);
  assert.notEqual(entryAt(r, 'POST', '/api/import')?.state, 'gated', 'a loose compare with an env key is no gate: ' + dump(r));
  for (const f of main(r).filter(x => /csrf|upload|weak-random|secret-compare/.test(x.ruleId))) assert.ok(F.plainOf(f.ruleId), `plain words for ${f.ruleId}`);
});

test('the clean twins (bearer only, memory storage with type and size limits, crypto tokens, timingSafeEqual) have none of the new findings', () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': BEARER, 'app.js': CLEAN_RULES });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(main(r).map(f => `${f.ruleId}:${f.line} ${f.message}`), []);
  assert.ok(['gated', 'public'].includes(entryAt(r, 'POST', '/api/import')?.state), dump(r));
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'inventory-needs-confirmation', `${id}: ${hip(root, r)[id].summary}`);
});

test('a strict compare of a request key with an env secret is timing-unsafe (a finding below high); SameSite=strict or a CSRF token check clears CSRF', () => {
  const strict = VULN.replace("!= process.env.IMPORT_KEY", "!== process.env.IMPORT_KEY");
  const r = scanRepo(seed({ 'package.json': PKG, 'db.js': DB, 'app.js': strict }), OPTS);
  const f = main(r).find(x => /secret-compare/.test(x.ruleId) && x.line === 12);
  assert.ok(f && !['critical', 'high'].includes(f.severity), JSON.stringify(main(r).map(x => `${x.ruleId}:${x.line}:${x.severity}`)));
  const strictCookie = scanRepo(seed({ 'package.json': PKG, 'db.js': DB, 'app.js': VULN.replace("sameSite: 'none'", "sameSite: 'strict'") }), OPTS);
  assert.ok(!main(strictCookie).some(x => /csrf/.test(x.ruleId)), JSON.stringify(main(strictCookie).map(x => x.ruleId)));
  const withToken = scanRepo(seed({ 'package.json': PKG.replace('"multer"', '"csurf":"1.11.0","multer"'), 'db.js': DB, 'app.js': VULN.replace("app.use('/api', requireLogin);", "const csrf = require('csurf');\napp.use(csrf());\napp.use('/api', requireLogin);") }), OPTS);
  assert.ok(!main(withToken).some(x => /csrf/.test(x.ruleId)), JSON.stringify(main(withToken).map(x => x.ruleId)));
});

// public-by-design declarations: clinic-clean with a password-reset request
const CLEAN_AUTH = L("const express = require('express');", "const crypto = require('crypto');", "const db = require('../db');", 'const router = express.Router();',
  "router.post('/reset', (req, res) => {",
  "  const token = crypto.randomBytes(32).toString('hex');",
  "  db.prepare('UPDATE staff SET reset_hash = ? WHERE email = ?').run(crypto.createHash('sha256').update(token).digest('hex'), String(req.body.email || ''));",
  '  res.status(202).end();',
  '});',
  'module.exports = router;');
const CLEAN_PATIENTS = L("const express = require('express');", "const db = require('../db');", 'const router = express.Router();',
  "router.get('/', (req, res) => res.json(db.prepare('SELECT id, name FROM patients WHERE clinic_id = ?').all(req.user.clinicId)));",
  "router.get('/:id', (req, res) => res.json(db.prepare('SELECT * FROM patients WHERE id = ? AND clinic_id = ?').get(req.params.id, req.user.clinicId) || null));",
  'module.exports = router;');
const CLEAN_APP = L("const express = require('express');", "const { requireAuth } = require('./auth');", 'const app = express();', 'app.use(express.json());',
  "app.get('/healthz', (req, res) => res.json({ ok: true }));",
  "app.use('/api/auth', require('./routes/auth'));",
  "app.use('/api', requireAuth);",
  "app.use('/api/patients', require('./routes/patients'));",
  'app.listen(3000);');
const DECL = JSON.stringify({ publicEntries: [{ method: 'POST', path: '/api/auth/reset', reason: 'a password reset request must work signed out; it stores only a hash and answers 202 for every email' }] });
const cleanClinic = (decl = true) => seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': BEARER, 'routes/auth.js': CLEAN_AUTH, 'routes/patients.js': CLEAN_PATIENTS, 'app.js': CLEAN_APP, ...(decl ? { '.chandra-security.json': DECL } : {}) });
const approveAs = (token, body) => call('POST', '/api/security/findings/public-entries/approve', { token, body });

test('clinic-clean: a declared public entry shows in the inventory and needs two different named admins before it counts; then the inventory can be confirmed', async () => {
  const root = cleanClinic(true);
  const r = scanRepo(root, OPTS);
  const reset = entryAt(r, 'POST', '/api/auth/reset');
  assert.ok(reset?.declared?.id, 'the inventory shows the declaration: ' + JSON.stringify(reset));
  assert.match(reset.declared.reason, /password reset/);
  assert.equal(hip(root, r)['164.312(a)(1)'].status, 'gap', 'not approved yet');
  F.recordScan(root, r, { by: 'r25-test' });
  const id = reset.declared.id;
  const page = await pageAs(lee, root, 1, 500);
  assert.ok((page.publicEntries || []).some(d => d.id === id && d.approved === false), JSON.stringify(page.publicEntries));
  const r1 = await approveAs(lee, { root, id, note: 'checked the handler: it answers 202 and stores only a hash' });
  assert.equal(r1.status, 201, await r1.clone().text());
  assert.equal(a1Of(root).status, 'gap', 'one approval is not enough');
  // the same person again (a look-alike or upper-case name) is refused; the shared local identity too
  for (const t of [lee, leeUpper, leeCyr]) { const x = await approveAs(t, { root, id, note: 'checked the handler: it answers 202 and stores only a hash' }); assert.equal(x.status, 409, await x.clone().text()); }
  assert.throws(() => F.approvePublicEntry(root, { id, note: 'checked the handler: it answers 202 and stores only a hash' }, { by: 'local-operator' }), e => e.status === 403);
  const short = await approveAs(kim, { root, id, note: 'ok' });
  assert.equal(short.status, 400);
  const r2 = await approveAs(kim, { root, id, note: 'read the route: no account data is returned, rate limited at the proxy' });
  assert.equal(r2.status, 201, await r2.clone().text());
  // round 28: two people of this install are one administrator lineage: not yet approved
  assert.equal((await r2.json()).approved, false);
  assert.equal(a1Of(root).status, 'gap', 'one lineage is one approval');
  // a Google-verified person is independent of the install's lineage
  F.approvePublicEntry(root, { id, note: 'read the route: no account data is returned, rate limited at the proxy' }, { by: 'Ann Reviewer (ann@clinic.example)', via: 'google', google: { sub: 'g-ann', email: 'ann@clinic.example' }, googleNonce: F.issueSignoffNonce(F.publicEntryBinding(root, id)).nonce });
  const h = a1Of(root);
  assert.equal(h.status, 'inventory-needs-confirmation', h.summary);
  assert.match(h.summary, /declared/i);
  const v = await loadAs(lee, root);
  assert.ok(v.entries.some(e => e.path === '/api/auth/reset' && e.declared), 'served inventory keeps the declaration');
  const ok = await confirmAs(lee, M.confirmBody(root, NOTE, v.meta, v));
  assert.equal(ok.status, 201, await ok.clone().text());
  for (const sid of AC) assert.equal(F.hipaaAppFor(root).safeguards.find(s => s.id === sid).status, 'no-gaps-found');
});

test('a declaration does not cover a role, tenant or mass-assignment problem, nor an entry it does not name', () => {
  const decl = JSON.stringify({ publicEntries: [{ method: 'GET', path: '/api/charts', reason: 'a tenant picker for the front desk, shared across clinics by design' }, { method: 'GET', path: '/nowhere', reason: 'a route that does not exist anywhere in this code' }] });
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': BEARER, 'app.js': authzApp({ clean: false }), '.chandra-security.json': decl });
  const r = scanRepo(root, OPTS);
  assert.equal(entryAt(r, 'GET', '/api/charts')?.declared, undefined, JSON.stringify(entryAt(r, 'GET', '/api/charts')));
  assert.ok(r.notes.some(x => /nowhere/.test(x)), JSON.stringify(r.notes));
});

test('clinic-clean without declarations stays honest: the reset request is a gap', () => {
  const root = cleanClinic(false);
  const r = scanRepo(root, OPTS);
  assert.equal(entryAt(r, 'POST', '/api/auth/reset')?.state, 'gap');
  assert.equal(entryAt(r, 'GET', '/api/patients/:id')?.state, 'gated', dump(r));
});

// ── Ruling 4: fetch proof by exact identity ─────────────────────────────────────────────────────────────────────────
test("a look-alike (Cyrillic e) or upper-case name's fetches do not count toward dr.lee's; dr.lee's own full fetch does", async () => {
  const root = cleanClinic(false);
  const r = scanRepo(root, OPTS);
  F.recordScan(root, r, { by: 'r25-test' });
  const vCyr = await loadAs(leeCyr, root);
  const vUp = await loadAs(leeUpper, root);
  assert.equal(vCyr.complete && vUp.complete, true);
  const first = await pageAs(lee, root, 1, 1);
  assert.equal(first.fetchedByYou, 1, 'only the page dr.lee fetched counts for dr.lee');
  const bind = { root, note: NOTE, scanId: first.scanId, codeHash: first.codeHash, optionsHash: first.optionsHash, inventoryHash: vCyr.hash };
  const res = await confirmAs(lee, bind);
  assert.equal(res.status, 409, await res.clone().text());
  assert.throws(() => F.confirmInventory(root, bind, { by: 'dr.lee@clinic' }), e => e.status === 409);
  assert.equal(F.entriesFetched(root, first.scanId, 'DR.LEE@CLINIC'), r.coverage.auth.entryCount, 'counted separately, for the upper-case name');
  const vLee = await loadAs(lee, root);
  const ok = await confirmAs(lee, M.confirmBody(root, NOTE, vLee.meta, vLee));
  assert.equal(ok.status, 201, await ok.clone().text());
});

// ── keep: literal secrets are still found (a regression guard for the new rules sharing the file) ─────────────────
test('a literal session secret is still a finding next to the new rules', () => {
  const r = scanRepo(seed({ 'package.json': PKG, 'db.js': DB, 'app.js': VULN.replace('process.env.SESSION_SECRET', `'${WEAK}'`) }), OPTS);
  assert.ok(main(r).some(f => f.ruleId === 'js/hardcoded-secret' && f.line === 8));
});
