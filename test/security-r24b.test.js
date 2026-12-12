// Round 24 follow-up (controller, after the r24 merge):
//  1. V11: an authorization / role check counts as a gate only under the same rule as a credential check: its failing
//     branch refuses (4xx, throw, next(err)) before the protected action, on every path. A role check that only logs,
//     or whose result is unused, is a gap with a finding;
//  2. a router that applies its own router.use(gate) keeps its mount prefix in inventory paths (so do routers mounted
//     behind a gate under a parent router), so the person confirming sees the real path.
// Every fixture here is my own text. Fixture repos are written under CHANDRA_DATA_DIR when set.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r24b-'));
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
const dump = (r) => JSON.stringify(inv(r).map(e => `${e.state} ${e.method} ${e.path} ${String(e.why).slice(0, 80)}`));
const main = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const hip = (root, r) => Object.fromEntries(hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage }).safeguards.map(s => [s.id, s]));

const PKG = '{"name":"ward","private":true,"dependencies":{"express":"4.19.2","jsonwebtoken":"9.0.2","better-sqlite3":"11.0.0"}}';
const DB = "const Database = require('better-sqlite3');\nmodule.exports = new Database(process.env.WARD_DB || 'ward.db');\n";
const AUTH = L("const jwt = require('jsonwebtoken');",
  'function requireStaff(req, res, next) {',
  "  const raw = String(req.headers.authorization || '');",
  "  if (!raw.startsWith('Bearer ')) return res.status(401).json({ error: 'sign in' });",
  "  try { req.user = jwt.verify(raw.slice(7), process.env.WARD_KEY, { algorithms: ['HS256'] }); return next(); }",
  "  catch (e) { return res.status(401).json({ error: 'sign in' }); }",
  '}',
  // real role gates
  "function requireRole(role) { return (req, res, next) => (req.user && req.user.role === role ? next() : res.status(403).json({ error: 'no' })); }",
  "function adminOnly(req, res, next) { if (req.user.role !== 'admin') return res.status(403).end(); next(); }",
  // role "gates" that never refuse
  "function adminLogged(req, res, next) { if (req.user.role !== 'admin') console.warn('non-admin', req.user.id); next(); }",
  "function checkRole(role) { return (req, res, next) => { const ok = req.user.roles.includes(role); req.log && req.log.info({ ok }); next(); }; }",
  'module.exports = { requireStaff, requireRole, adminOnly, adminLogged, checkRole };');

// ── 1. V11: a role check must refuse ───────────────────────────────────────────────────────────────────────────────
const ADMIN = L("const express = require('express');", "const db = require('./db');", "const { requireStaff, requireRole, adminOnly, adminLogged, checkRole } = require('./auth');",
  'const app = express();', 'app.use(express.json());',
  // handler-level checks
  "app.post('/api/admin/wipe', requireStaff, (req, res) => {",
  "  if (req.user.role !== 'admin') console.warn('non-admin wipe', req.user.id);",
  "  db.prepare('DELETE FROM patients').run();",
  '  res.json({ wiped: true });',
  '});',
  "app.post('/api/admin/purge', requireStaff, (req, res) => {",
  "  const isAdmin = req.user.role === 'admin';",
  "  db.prepare('DELETE FROM visits').run();",
  '  res.json({ purged: true, isAdmin });',
  '});',
  "app.post('/api/admin/reset', requireStaff, (req, res) => {",
  "  if (req.user.role !== 'admin') return res.status(403).json({ error: 'admins only' });",
  "  db.prepare('DELETE FROM drafts').run();",
  '  res.json({ ok: true });',
  '});',
  "app.post('/api/admin/archive', requireStaff, (req, res) => {",
  "  const isAdmin = req.user.role === 'admin';",
  "  if (!isAdmin) return res.status(403).end();",
  "  db.prepare('UPDATE visits SET archived = 1').run();",
  '  res.json({ ok: true });',
  '});',
  // middleware-level checks
  "app.post('/api/admin/a', requireStaff, requireRole('admin'), (req, res) => { db.prepare('DELETE FROM a_rows').run(); res.json({}); });",
  "app.post('/api/admin/b', requireStaff, adminOnly, (req, res) => { db.prepare('DELETE FROM b_rows').run(); res.json({}); });",
  "app.post('/api/admin/c', requireStaff, adminLogged, (req, res) => { db.prepare('DELETE FROM c_rows').run(); res.json({}); });",
  "app.post('/api/admin/d', requireStaff, checkRole('admin'), (req, res) => { db.prepare('DELETE FROM d_rows').run(); res.json({}); });",
  // a role read only to send it back is no check at all
  "app.get('/api/me', requireStaff, (req, res) => res.json({ id: req.user.id, role: req.user.role }));",
  'app.listen(3000);');

test('V11: a role check that only logs, or whose result is unused, is a gap with a finding; checks that refuse stay gated', () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': AUTH, 'app.js': ADMIN });
  const r = scanRepo(root, OPTS);
  for (const p of ['/api/admin/wipe', '/api/admin/purge', '/api/admin/c', '/api/admin/d']) {
    const e = entryAt(r, 'POST', p);
    assert.equal(e?.state, 'gap', `${p}: ${dump(r)}`);
    assert.match(e.why, /role|admin|permission/i);
  }
  for (const p of ['/api/admin/reset', '/api/admin/archive', '/api/admin/a', '/api/admin/b']) assert.equal(entryAt(r, 'POST', p)?.state, 'gated', `${p}: ${dump(r)}`);
  assert.equal(entryAt(r, 'GET', '/api/me')?.state, 'gated', dump(r));
  const hits = main(r).filter(f => f.ruleId === 'express/missing-auth' && /role|admin|permission/i.test(f.message));
  assert.equal(hits.length, 4, JSON.stringify(main(r).map(f => `${f.line} ${f.message}`)));
  assert.equal(hip(root, r)['164.312(a)(1)'].status, 'gap');
});

// ── 2. a router with its own gate keeps its mount prefix ───────────────────────────────────────────────────────────
const ROUTER_OWN = L("const express = require('express');", "const db = require('./db');", "const { requireStaff } = require('./auth');", 'const router = express.Router();',
  'router.use(requireStaff);',
  "router.get('/visits', (req, res) => res.json(db.prepare('SELECT id FROM visits WHERE clinician_id = ?').all(req.user.id)));",
  "router.put('/profile', (req, res) => { db.prepare('UPDATE staff SET phone = ? WHERE id = ?').run(String(req.body.phone || ''), req.user.id); res.status(204).end(); });",
  'module.exports = router;');
const NOTES = L("const express = require('express');", "const db = require('./db');", 'const router = express.Router();',
  "router.get('/:id', (req, res) => res.json(db.prepare('SELECT id, text FROM notes WHERE id = ? AND owner = ?').get(req.params.id, req.user.id) || null));",
  'module.exports = router;');
const V1 = L("const express = require('express');", "const { requireStaff } = require('./auth');", 'const v1 = express.Router();',
  "v1.use('/staff', require('./staff2'));",
  "v1.use('/notes', requireStaff, require('./notes'));",
  'module.exports = v1;');
const PREFIX_APP = L("const express = require('express');", 'const app = express();', 'app.use(express.json());',
  "app.use('/api', require('./staff'));",
  "app.use('/api/v1', require('./v1'));",
  'app.listen(3000);');

test("a router's own router.use(gate) keeps the mount prefix, at one level and nested; a gated mount under a parent keeps the parent's prefix", () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': AUTH, 'staff.js': ROUTER_OWN, 'staff2.js': ROUTER_OWN, 'notes.js': NOTES, 'v1.js': V1, 'app.js': PREFIX_APP });
  const r = scanRepo(root, OPTS);
  for (const [m, p] of [['GET', '/api/visits'], ['PUT', '/api/profile'], ['GET', '/api/v1/staff/visits'], ['PUT', '/api/v1/staff/profile'], ['GET', '/api/v1/notes/:id']]) {
    assert.equal(entryAt(r, m, p)?.state, 'gated', `${m} ${p}: ${dump(r)}`);
  }
  assert.ok(!inv(r).some(e => e.path === '/visits' || e.path === '/profile' || e.path === '/notes/:id'), dump(r));
  for (const id of ['164.312(a)(1)', '164.312(d)']) assert.equal(hip(root, r)[id].status, 'inventory-needs-confirmation', hip(root, r)[id].summary);
});
