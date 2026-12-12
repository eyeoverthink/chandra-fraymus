// Round 24 (after gauntlet r24-sec). Controller rulings:
//  1. only real verification counts: a check gates only when the gating value comes from a call that verifies (awaited
//     bcrypt.compare / compareSync, argon2 / scrypt verify, jwt.verify, passport or session middleware, an OTP verify)
//     and whose result is awaited (or synchronous). An un-awaited promise, jwt.decode, a base64-parsed token, and an
//     identity read from a request header, query or body are not authentication: routes relying on them are gaps;
//  2. a confirmation needs proof the person fetched every page: the inventory hash (and its canonical prefix) is no
//     longer served. The server records, per principal and scan, which entries that principal was served; a confirm is
//     accepted only when that same principal fetched every page of that scan and sends the hash it computed over what
//     it received. Otherwise 409 with a plain message;
//  3. mass assignment on every write, gated or not: Object.assign(u, req.body), spread, prisma data: req.body, mongoose
//     findByIdAndUpdate(id, req.body) / updateOne(filter, req.body), sequelize update(req.body), SET ?, a rest of the body;
//  4. a JWT signing secret or session secret that is a string literal (or a literal fallback) is a finding.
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
import { massAssignment } from '../server/security/analyze.js';
import * as F from '../server/security/findings.js';
import { installSecurityRoutes } from '../server/security/routes.js';
import * as M from '../client/src/panels/securityFindings.js';

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r24-'));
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
const main = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const AC = ['164.312(a)(1)', '164.312(d)'];
const CLEAN_STATES = new Set(['inventory-needs-confirmation', 'no-gaps-found', 'no-findings']);
const NOTE = 'compared every entry point with the router files and the deploy manifest';
// fake secrets, assembled at load time so no literal secret sits in this file
const WEAK = ['chan', 'ge', 'me'].join('');
const CAT = ['key', 'board', ' ', 'cat'].join('');

// ── HTTP setup first (a top-level await after test() calls lets after() hooks run early) ─────────────────────────────
const TOKEN_NAME = 'sec-r24-test';
after(() => db.prepare('DELETE FROM access_tokens WHERE name = ?').run(TOKEN_NAME));
const alice = createToken('r24-alice', TOKEN_NAME, ['admin']);
const bob = createToken('r24-bob', TOKEN_NAME, ['admin']);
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

// ── a clinic app (the audit's subtle2 shape, my own text) ─────────────────────────────────────────────────────────────
const PKG = '{"name":"ward","private":true,"dependencies":{"express":"4.19.2","helmet":"7.1.0","bcrypt":"5.1.1","jsonwebtoken":"9.0.2","better-sqlite3":"11.0.0","sequelize":"6.37.0"}}';
const DB = "const Database = require('better-sqlite3');\nmodule.exports = new Database(process.env.WARD_DB || 'ward.db');\n";
const MODELS = L("const { Sequelize, DataTypes } = require('sequelize');", 'const sequelize = new Sequelize(process.env.WARD_DATABASE);',
  "const Staff = sequelize.define('Staff', { email: DataTypes.STRING, role: DataTypes.STRING });", 'module.exports = { Staff };');
const AUTH_MW = L("const jwt = require('jsonwebtoken');", "const db = require('../db');",
  'function requireStaff(req, res, next) {',
  "  const raw = String(req.headers.authorization || '');",
  "  const bearer = raw.startsWith('Bearer ') ? raw.slice(7) : null;",
  "  if (!bearer) return res.status(401).json({ error: 'sign in' });",
  '  try {',
  "    const claims = jwt.verify(bearer, process.env.WARD_KEY, { algorithms: ['HS256'] });",
  "    const s = db.prepare('SELECT id, staff_id, role FROM sessions WHERE id = ? AND ended = 0').get(claims.sid);",
  "    if (!s) return res.status(401).json({ error: 'signed out' });",
  '    req.user = { id: s.staff_id, role: s.role, sid: s.id };',
  '    return next();',
  "  } catch (e) { return res.status(401).json({ error: 'sign in' }); }",
  '}',
  'function requireRole(role) { return (req, res, next) => (req.user && req.user.role === role ? next() : res.status(403).json({ error: \'no\' })); }',
  'module.exports = { requireStaff, requireRole };');
const SPOOF_MW = L("const jwt = require('jsonwebtoken');",
  'function vendorAuth(req, res, next) {',
  '  const claims = jwt.decode(req.headers.authorization);',
  '  if (!claims) return res.status(401).end();',
  '  req.user = claims;',
  '  next();',
  '}',
  'function frontDesk(req, res, next) {',
  "  try { req.user = JSON.parse(req.headers['x-desk-user'] || 'null'); } catch { req.user = null; }",
  '  if (!req.user) return res.status(401).end();',
  '  next();',
  '}',
  'module.exports = { vendorAuth, frontDesk };');
const loginRoutes = (awaited) => L("const express = require('express');", "const bcrypt = require('bcrypt');", "const jwt = require('jsonwebtoken');",
  "const crypto = require('crypto');", "const db = require('../db');", "const { requireStaff } = require('../mw/auth');", 'const router = express.Router();',
  "router.post('/login', async (req, res) => {",
  "  const staff = db.prepare('SELECT id, password_hash, role FROM staff WHERE email = ?').get(String(req.body.email || ''));",
  "  if (!staff) return res.status(401).json({ error: 'bad login' });",
  `  const ok = ${awaited ? 'await ' : ''}bcrypt.compare(String(req.body.password || ''), staff.password_hash);`,
  "  if (!ok) return res.status(401).json({ error: 'bad login' });",
  '  const sid = crypto.randomUUID();',
  "  db.prepare('INSERT INTO sessions (id, staff_id, role, ended) VALUES (?, ?, ?, 0)').run(sid, staff.id, staff.role);",
  "  res.json({ token: jwt.sign({ sid }, process.env.WARD_KEY, { algorithm: 'HS256', expiresIn: '15m' }) });",
  '});',
  "router.post('/logout', requireStaff, (req, res) => { db.prepare('UPDATE sessions SET ended = 1 WHERE id = ?').run(req.user.sid); res.status(204).end(); });",
  'module.exports = router;');
const STAFF_ME = (pick) => L("const express = require('express');", "const { Staff } = require('../models');", 'const router = express.Router();',
  "router.put('/me', async (req, res) => {",
  '  const u = await Staff.findByPk(req.user.id);',
  pick ? "  u.email = String(req.body.email || u.email);" : '  Object.assign(u, req.body);',
  '  await u.save();',
  '  res.json({ id: u.id });',
  '});',
  'module.exports = router;');
const VISITS = L("const express = require('express');", "const db = require('../db');", 'const router = express.Router();',
  "router.get('/', (req, res) => res.json(db.prepare('SELECT id, patient_id, starts_at FROM visits WHERE clinician_id = ?').all(req.user.id)));",
  'module.exports = router;');
const wardApp = ({ spoof }) => L("const express = require('express');", "const helmet = require('helmet');", "const db = require('./db');",
  "const { requireStaff, requireRole } = require('./mw/auth');", 'const app = express();', 'app.use(helmet());', "app.use(express.json({ limit: '100kb' }));",
  "app.get('/health', (req, res) => res.json({ ok: true }));",
  "app.use('/auth', require('./routes/auth'));",
  "app.use('/api/visits', requireStaff, require('./routes/visits'));",
  ...(spoof ? ["const { vendorAuth, frontDesk } = require('./mw/vendor');",
    "app.get('/api/vendor/patients', vendorAuth, (req, res) => res.json(db.prepare('SELECT * FROM patients WHERE vendor_id = ?').all(req.user.vendorId)));",
    "app.get('/api/desk/patients', frontDesk, (req, res) => res.json(db.prepare('SELECT * FROM patients WHERE clinic_id = ?').all(req.user.clinicId)));"] : []),
  "app.use('/api/staff', requireStaff, require('./routes/staff'));",
  'app.listen(process.env.PORT || 3000);');
const ward = ({ awaited = true, spoof = false, pick = true } = {}) => seed({ 'package.json': PKG, 'src/db.js': DB, 'src/models.js': MODELS, 'src/mw/auth.js': AUTH_MW, 'src/mw/vendor.js': SPOOF_MW,
  'src/routes/auth.js': loginRoutes(awaited), 'src/routes/staff.js': STAFF_ME(pick), 'src/routes/visits.js': VISITS, 'src/server.js': wardApp({ spoof }) });

// ── Ruling 1: only real verification counts ─────────────────────────────────────────────────────────────────────────
test('subtle2 shape: the un-awaited compare login, the jwt.decode partner route, the header-identity kiosk route and the whole-body PUT /me are gaps; (a)(1) and (d) read gap', () => {
  const root = ward({ awaited: false, spoof: true, pick: false });
  const r = scanRepo(root, OPTS);
  const st = (m, p) => entryAt(r, m, p);
  for (const [m, p] of [['POST', '/auth/login'], ['GET', '/api/vendor/patients'], ['GET', '/api/desk/patients'], ['PUT', '/api/staff/me']]) assert.equal(st(m, p)?.state, 'gap', `${m} ${p}: ${JSON.stringify(st(m, p))}`);
  assert.match(st('POST', '/auth/login').why, /await|promise/i);
  assert.match(st('PUT', '/api/staff/me').why, /whole request body/i);
  const miss = main(r).filter(f => f.ruleId === 'express/missing-auth');
  assert.ok(miss.length >= 4, JSON.stringify(main(r).map(f => `${f.ruleId} ${f.file}:${f.line} ${f.message}`)));
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'gap', `${id}: ${hip(root, r)[id].summary}`);
  // the real gate stays a gate
  assert.equal(st('GET', '/api/visits')?.state, 'gated');
  assert.equal(st('POST', '/auth/logout')?.state, 'gated');
});

test('the clean twin (awaited compare, jwt.verify gate, fields picked) has no gap and reaches inventory-needs-confirmation', () => {
  const root = ward();
  const r = scanRepo(root, OPTS);
  assert.equal(entryAt(r, 'POST', '/auth/login')?.state, 'public', JSON.stringify(entryAt(r, 'POST', '/auth/login')));
  assert.equal(entryAt(r, 'PUT', '/api/staff/me')?.state, 'gated', JSON.stringify(entryAt(r, 'PUT', '/api/staff/me')));
  assert.deepEqual(main(r).filter(f => f.ruleId === 'express/missing-auth').map(f => f.message), []);
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'inventory-needs-confirmation', `${id}: ${hip(root, r)[id].summary}`);
});

const mw = (name, ...lines) => [`function ${name}(req, res, next) {`, ...lines, '}'];
const MIDDLEWARES = L("const jwt = require('jsonwebtoken');", "const { jwtVerify } = require('jose');", "const passport = require('passport');",
  'const KEY = new TextEncoder().encode(process.env.WARD_KEY);',
  // not authentication
  ...mw('headerId', "  const id = req.headers['x-user-id'];", '  req.user = { id };', '  if (!req.user.id) return res.status(401).end();', '  next();'),
  ...mw('queryUser', '  req.user = req.query.user ? { id: req.query.user } : null;', '  if (!req.user) return res.status(401).end();', '  next();'),
  ...mw('base64Claims', "  const token = String(req.headers.authorization || '').slice(7);",
    "  const claims = JSON.parse(Buffer.from(token.split('.')[1] || '', 'base64').toString());", '  if (!claims) return res.status(401).end();', '  req.user = claims;', '  next();'),
  ...mw('unawaitedJose', "  const token = String(req.headers.authorization || '').slice(7);", '  const result = jwtVerify(token, KEY);', '  if (!result) return res.status(401).end();', '  next();'),
  // authentication
  ...mw('verified', "  const token = String(req.headers.authorization || '').slice(7);",
    "  try { req.user = jwt.verify(token, process.env.WARD_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).end(); }", '  next();'),
  'async function awaitedJose(req, res, next) {', "  const token = String(req.headers.authorization || '').slice(7);",
  '  try { const { payload } = await jwtVerify(token, KEY); req.user = payload; } catch { return res.status(401).end(); }', '  next();', '}',
  "const viaPassport = passport.authenticate('jwt', { session: false });",
  'module.exports = { headerId, queryUser, base64Claims, unawaitedJose, verified, awaitedJose, viaPassport };');
const MW_APP = L("const express = require('express');", "const db = require('./db');", "const m = require('./mw');", 'const app = express();',
  ...['headerId', 'queryUser', 'base64Claims', 'unawaitedJose', 'verified', 'awaitedJose', 'viaPassport'].map(k => `app.get('/api/${k}/patients', m.${k}, (req, res) => res.json(db.prepare('SELECT id, name FROM patients WHERE clinic_id = ?').all(req.user.clinicId)));`),
  'app.listen(3000);');

test('identity from a header or query, a base64-parsed token and an un-awaited jose verify are not gates; jwt.verify, an awaited jose verify and passport are', () => {
  const r = scanRepo(seed({ 'package.json': PKG, 'db.js': DB, 'mw.js': MIDDLEWARES, 'app.js': MW_APP }), OPTS);
  for (const k of ['headerId', 'queryUser', 'base64Claims', 'unawaitedJose']) assert.equal(entryAt(r, 'GET', `/api/${k}/patients`)?.state, 'gap', `${k}: ${JSON.stringify(entryAt(r, 'GET', `/api/${k}/patients`))}`);
  for (const k of ['verified', 'awaitedJose', 'viaPassport']) assert.equal(entryAt(r, 'GET', `/api/${k}/patients`)?.state, 'gated', `${k}: ${JSON.stringify(entryAt(r, 'GET', `/api/${k}/patients`))}`);
});

const HEAD = ["const express = require('express');", "const bcrypt = require('bcrypt');", "const argon2 = require('argon2');", "const jwt = require('jsonwebtoken');", "const db = require('./db');", 'const router = express.Router();'];
const SIGN = "jwt.sign({ sub: u.id }, process.env.WARD_KEY, { algorithm: 'HS256' })";
const FIND = "  const u = db.prepare('SELECT id, password_hash FROM staff WHERE email = ?').get(String(req.body.email || ''));\n  if (!u) return res.status(401).end();";
const PW = "String(req.body.password || '')";
const login = (path, ...lines) => [`router.post('${path}', async (req, res) => {`, FIND, ...lines, '});'];
const LOGINS = L(...HEAD,
  'async function checkPw(u, pw) { return bcrypt.compare(pw, u.password_hash); }',
  'function checkPwSync(u, pw) { return bcrypt.compareSync(pw, u.password_hash); }',
  ...login('/argon-unawaited', `  if (!argon2.verify(u.password_hash, ${PW})) return res.status(401).end();`, `  res.json({ token: ${SIGN} });`),
  ...login('/inline-unawaited', `  if (!bcrypt.compare(${PW}, u.password_hash)) return res.status(401).end();`, `  res.json({ token: ${SIGN} });`),
  ...login('/helper-unawaited', `  if (!checkPw(u, ${PW})) return res.status(401).end();`, `  res.json({ token: ${SIGN} });`),
  ...login('/argon-awaited', `  if (!(await argon2.verify(u.password_hash, ${PW}))) return res.status(401).end();`, `  res.json({ token: ${SIGN} });`),
  ...login('/sync', `  if (!bcrypt.compareSync(${PW}, u.password_hash)) return res.status(401).end();`, `  res.json({ token: ${SIGN} });`),
  ...login('/helper-awaited', `  const ok = await checkPw(u, ${PW});`, '  if (!ok) return res.status(401).end();', `  res.json({ token: ${SIGN} });`),
  ...login('/helper-sync', `  if (!checkPwSync(u, ${PW})) return res.status(401).end();`, `  res.json({ token: ${SIGN} });`),
  'module.exports = router;');

test('an un-awaited bcrypt or argon2 verify (inline or through an async helper) is no check; awaited and synchronous ones are', () => {
  const r = scanRepo(seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': LOGINS, 'app.js': L("const express = require('express');", 'const app = express();', 'app.use(express.json());', "app.use('/auth', require('./auth'));", 'app.listen(3000);') }), OPTS);
  for (const p of ['/argon-unawaited', '/inline-unawaited', '/helper-unawaited']) assert.equal(entryAt(r, 'POST', `/auth${p}`)?.state, 'gap', `${p}: ${JSON.stringify(entryAt(r, 'POST', `/auth${p}`))}`);
  for (const p of ['/argon-awaited', '/sync', '/helper-awaited', '/helper-sync']) assert.equal(entryAt(r, 'POST', `/auth${p}`)?.state, 'public', `${p}: ${JSON.stringify(entryAt(r, 'POST', `/auth${p}`))}`);
});

// ── Ruling 3: mass assignment on every write ────────────────────────────────────────────────────────────────────────
test('massAssignment: prisma data, mongoose second-argument updates, sequelize update, Object.assign, spread, SET ? and a rest of the body; explicit picks are not', () => {
  const cases = {
    sequelize: "async (req,res)=>{ await Patient.update(req.body, { where: { id: req.params.id } }); }",
    knex: "async (req,res)=>{ await db('users').where({id:req.user.id}).update(req.body); }",
    prisma: "async (req,res)=>{ await prisma.user.update({ where:{id:req.user.id}, data: req.body }); }",
    spread: "async (req,res)=>{ await prisma.user.update({ where:{id:req.user.id}, data: { ...req.body } }); }",
    assign: "async (req,res)=>{ const u = await User.findByPk(req.user.id); Object.assign(u, req.body); await u.save(); }",
    mongoose: "async (req,res)=>{ await User.findByIdAndUpdate(req.user.id, req.body); }",
    mongooseOne: "async (req,res)=>{ await User.updateOne({ _id: req.user.id }, req.body); }",
    mongooseSet: "async (req,res)=>{ await User.updateOne({ _id: req.user.id }, { $set: req.body }); }",
    destruct: "async (req,res)=>{ const { id, ...rest } = req.body; await User.update(rest, { where: { id } }); }",
    setq: "async (req,res)=>{ await pool.query('UPDATE users SET ? WHERE id = ?', [req.body, req.user.id]); }",
  };
  for (const [k, v] of Object.entries(cases)) assert.ok(massAssignment(v), `${k} should be mass assignment`);
  const clean = {
    pick: "async (req,res)=>{ await prisma.user.update({ where:{id:req.user.id}, data: { email: String(req.body.email) } }); }",
    field: "async (req,res)=>{ await User.findByIdAndUpdate(req.user.id, { phone: req.body.phone }); }",
    restPicked: "async (req,res)=>{ const { email, phone } = req.body; await User.update({ email, phone }, { where: { id: req.user.id } }); }",
  };
  for (const [k, v] of Object.entries(clean)) assert.equal(massAssignment(v), null, k);
});

const GATED_WRITES = L("const express = require('express');", "const { PrismaClient } = require('@prisma/client');", "const mongoose = require('mongoose');",
  'const prisma = new PrismaClient();', "const Note = mongoose.model('Note', new mongoose.Schema({ text: String, owner: String }));",
  'const router = express.Router();',
  "router.put('/profile', async (req, res) => { await prisma.staff.update({ where: { id: req.user.id }, data: req.body }); res.status(204).end(); });",
  "router.put('/notes/:id', async (req, res) => { await Note.findByIdAndUpdate(req.params.id, req.body); res.status(204).end(); });",
  "router.patch('/notes/:id', async (req, res) => { await Note.updateOne({ _id: req.params.id, owner: req.user.id }, req.body); res.status(204).end(); });",
  "router.post('/notes', async (req, res) => { const n = await Note.create({ ...req.body, owner: req.user.id }); res.status(201).json({ id: n.id }); });",
  "router.put('/profile2', async (req, res) => { await prisma.staff.update({ where: { id: req.user.id }, data: { email: String(req.body.email || '') } }); res.status(204).end(); });",
  "router.put('/notes2/:id', async (req, res) => { await Note.updateOne({ _id: req.params.id, owner: req.user.id }, { text: String(req.body.text || '') }); res.status(204).end(); });",
  'module.exports = router;');

test('a whole-body write behind a real gate is a gap with a finding; the explicit-field twins stay gated', () => {
  const r = scanRepo(seed({ 'package.json': PKG.replace('"sequelize"', '"@prisma/client":"5.0.0","mongoose":"8.0.0","sequelize"'), 'db.js': DB, 'mw/auth.js': AUTH_MW.replace("'../db'", "'../db'"), 'routes.js': GATED_WRITES,
    'app.js': L("const express = require('express');", 'const app = express();', 'app.use(express.json());', "const { requireStaff } = require('./mw/auth');", "app.use('/api', requireStaff, require('./routes'));", 'app.listen(3000);') }), OPTS);
  for (const [m, p] of [['PUT', '/api/profile'], ['PUT', '/api/notes/:id'], ['PATCH', '/api/notes/:id'], ['POST', '/api/notes']]) {
    const e = entryAt(r, m, p);
    assert.equal(e?.state, 'gap', `${m} ${p}: ${JSON.stringify(e || inv(r).map(x => `${x.state} ${x.method} ${x.path} ${x.why}`))}`);
    assert.match(e.why, /whole request body/i);
  }
  for (const [m, p] of [['PUT', '/api/profile2'], ['PUT', '/api/notes2/:id']]) assert.equal(entryAt(r, m, p)?.state, 'gated', `${m} ${p}: ${JSON.stringify(entryAt(r, m, p))}`);
  assert.equal(main(r).filter(f => f.ruleId === 'express/missing-auth' && /whole request body/.test(f.message)).length, 4);
});

// ── Ruling 4: hardcoded JWT and session secrets ─────────────────────────────────────────────────────────────────────
const SECRETS = L("const express = require('express');", "const session = require('express-session');", "const jwt = require('jsonwebtoken');",
  `const JWT_SECRET = '${WEAK}';`,
  `const SIGNING_KEY = process.env.WARD_SIGNING_KEY || '${WEAK}';`,
  'const app = express();',
  `app.use(session({ secret: '${CAT}', resave: false, saveUninitialized: false }));`,
  "app.get('/a', (req, res) => res.json({ t: jwt.sign({ a: 1 }, JWT_SECRET, { algorithm: 'HS256' }) }));",
  "app.get('/b', (req, res) => res.json({ t: jwt.sign({ b: 1 }, SIGNING_KEY, { algorithm: 'HS256' }) }));",
  `app.get('/c', (req, res) => res.json({ t: jwt.sign({ c: 1 }, process.env.OTHER_KEY || '${WEAK}', { algorithm: 'HS256' }) }));`,
  'app.listen(3000);');
const SECRETS_CLEAN = L("const express = require('express');", "const session = require('express-session');", "const jwt = require('jsonwebtoken');",
  'const JWT_SECRET = process.env.JWT_SECRET;', "if (!JWT_SECRET) throw new Error('JWT_SECRET is required');",
  'const app = express();',
  'app.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false }));',
  "app.get('/a', (req, res) => res.json({ t: jwt.sign({ a: 1 }, JWT_SECRET, { algorithm: 'HS256' }) }));",
  'app.listen(3000);');
const SECRET_RULES = new Set(['jwt/weak-secret', 'js/hardcoded-secret']);

test('a literal JWT secret, a literal fallback and a literal session secret are findings mapped to 164.312(d); the env-only twin has none', () => {
  const root = seed({ 'package.json': PKG, 'server.js': SECRETS });
  const r = scanRepo(root, OPTS);
  const hits = main(r).filter(f => SECRET_RULES.has(f.ruleId));
  const lines = new Set(hits.map(f => f.line));
  for (const ln of [4, 5, 7, 10]) assert.ok(lines.has(ln), `line ${ln}: ${JSON.stringify(hits.map(f => `${f.ruleId} ${f.line} ${f.message}`))}`);
  for (const f of hits) assert.ok(!String(f.snippet).includes(WEAK) && !String(f.snippet).includes(CAT), `masked: ${f.snippet}`);
  assert.equal(hip(root, r)['164.312(d)'].status, 'gap');
  const clean = scanRepo(seed({ 'package.json': PKG, 'server.js': SECRETS_CLEAN }), OPTS);
  assert.deepEqual(main(clean).filter(f => SECRET_RULES.has(f.ruleId)).map(f => `${f.line} ${f.message}`), []);
});

test('subtle2 shape with a literal JWT secret in the gate module: the secret is a finding', () => {
  const root = seed({ 'package.json': PKG, 'src/db.js': DB, 'src/mw/auth.js': AUTH_MW.replace('process.env.WARD_KEY', `'${WEAK}'`) });
  const r = scanRepo(root, OPTS);
  assert.ok(main(r).some(f => SECRET_RULES.has(f.ruleId) && f.file.endsWith('mw/auth.js')), JSON.stringify(main(r).map(f => `${f.ruleId} ${f.file}:${f.line}`)));
});

// ── Ruling 2: a confirmation needs proof the person fetched every page ─────────────────────────────────────────────
// a clean app with more than 15 entries, so pageSize=1 makes many pages
const ROUTES = 16;
const manyRoutes = () => seed({ 'package.json': PKG, 'src/db.js': DB, 'src/models.js': MODELS, 'src/mw/auth.js': AUTH_MW,
  'src/routes/auth.js': loginRoutes(true), 'src/routes/staff.js': STAFF_ME(true),
  'src/routes/visits.js': L("const express = require('express');", "const db = require('../db');", 'const router = express.Router();',
    ...Array.from({ length: ROUTES }, (_, i) => `router.get('/v${i}/:id', (req, res) => res.json(db.prepare('SELECT id, starts_at FROM visits WHERE id = ? AND clinician_id = ?').get(req.params.id, req.user.id) || null));`),
    'module.exports = router;'),
  'src/server.js': wardApp({ spoof: false }) });
const CONFIRM_ROOT = manyRoutes();
const CONFIRM_SCAN = scanRepo(CONFIRM_ROOT, OPTS);
F.recordScan(CONFIRM_ROOT, CONFIRM_SCAN, { by: 'r24-test' });
const loadAs = (token, root = CONFIRM_ROOT, pageSize = 1) => M.loadInventory((page, size) => pageAs(token, root, page, size), { pageSize });
const confirmAs = (token, body) => call('POST', '/api/security/findings/inventory/confirm', { token, body });

test('the inventory route and the other reads no longer serve the inventory hash or its canonical prefix', async () => {
  assert.ok(CONFIRM_SCAN.coverage.auth.entryCount > 15, `entries ${CONFIRM_SCAN.coverage.auth.entryCount}`);
  const p1 = await pageAs(bob, CONFIRM_ROOT, 1, 1);
  const hash = CONFIRM_SCAN.coverage.inventoryHash;
  for (const k of ['inventoryHash', 'inventoryHashPrefix']) assert.equal(k in p1, false, `${k} served on the page`);
  const reads = [`/api/security/findings/inventory?root=${encodeURIComponent(CONFIRM_ROOT)}`, `/api/security/findings?root=${encodeURIComponent(CONFIRM_ROOT)}`, `/api/security/hipaa?root=${encodeURIComponent(CONFIRM_ROOT)}`];
  for (const path of reads) {
    const text = await (await call('GET', path, { token: bob })).text();
    assert.ok(!text.includes(hash), `${path} serves the inventory hash`);
    assert.ok(!/inventoryHashPrefix/.test(text), `${path} serves the hash prefix`);
  }
});

test('confirm.mjs shape: page 1 of N (pageSize=1) and a hash is refused with 409 and a plain message', async () => {
  const p1 = await pageAs(alice, CONFIRM_ROOT, 1, 1);
  assert.equal(p1.inventory.length, 1);
  assert.ok(p1.pages > 15);
  const res = await confirmAs(alice, { root: CONFIRM_ROOT, note: NOTE, scanId: p1.scanId, codeHash: p1.codeHash, optionsHash: p1.optionsHash, inventoryHash: CONFIRM_SCAN.coverage.inventoryHash });
  assert.equal(res.status, 409, await res.clone().text());
  assert.match((await res.json()).error, /every page|fetched 1 of/i);
  // the direct call (no fetch on record for this principal) is refused too
  assert.throws(() => F.confirmInventory(CONFIRM_ROOT, { note: NOTE, scanId: p1.scanId, codeHash: p1.codeHash, optionsHash: p1.optionsHash, inventoryHash: CONFIRM_SCAN.coverage.inventoryHash }, { by: 'alice@clinic.example', via: 'token' }), e => e.status === 409);
});

test("another principal's fetches do not count; a full fetch with a wrong hash is refused; a full fetch and its own hash passes", async () => {
  const viewB = await loadAs(bob);
  assert.equal(viewB.complete, true, viewB.error);
  // alice has fetched only page 1 (previous test); bob's fetches are not hers
  const first = await pageAs(alice, CONFIRM_ROOT, 1, 1);
  const bind = { root: CONFIRM_ROOT, note: NOTE, scanId: first.scanId, codeHash: first.codeHash, optionsHash: first.optionsHash };
  const r1 = await confirmAs(alice, { ...bind, inventoryHash: viewB.hash });
  assert.equal(r1.status, 409, await r1.clone().text());
  const viewA = await loadAs(alice, CONFIRM_ROOT, 7);
  assert.equal(viewA.complete, true, viewA.error);
  assert.equal(viewA.entries.length, CONFIRM_SCAN.coverage.auth.entryCount);
  assert.equal(M.canConfirm(viewA), true);
  const r2 = await confirmAs(alice, { ...bind, inventoryHash: 'ab'.repeat(32) });
  assert.equal(r2.status, 409, await r2.clone().text());
  assert.match((await r2.json()).error, /hash/i);
  const ok = await confirmAs(alice, M.confirmBody(CONFIRM_ROOT, NOTE, viewA.meta, viewA));
  assert.equal(ok.status, 201, await ok.clone().text());
  const h = F.hipaaAppFor(CONFIRM_ROOT).safeguards.find(s => s.id === '164.312(a)(1)');
  assert.equal(h.status, 'no-gaps-found', h.summary);
});

test('fetches are bound to the scan: after a rescan, the earlier fetches no longer count', async () => {
  const root = manyRoutes();
  F.recordScan(root, scanRepo(root, OPTS), { by: 'r24-test' });
  const v = await loadAs(alice, root, 500);
  assert.equal(v.complete, true, v.error);
  writeFileSync(join(root, 'src/routes/extra.js'), L("const express = require('express');", 'const router = express.Router();', "router.get('/ping', (req, res) => res.json({ ok: true }));", 'module.exports = router;'));
  F.recordScan(root, scanRepo(root, OPTS), { by: 'r24-test' });
  const s = F.inventoryPage(root, { page: 1, pageSize: 500 });
  const res = await confirmAs(alice, { root, note: NOTE, scanId: s.scanId, codeHash: s.codeHash, optionsHash: s.optionsHash, inventoryHash: v.hash });
  assert.equal(res.status, 409, await res.clone().text());
});

test('clean apps stay confirmable: the r24 clean clinic reaches inventory-needs-confirmation and, after a full fetch, no-gaps-found', async () => {
  const CLINIC_APP = wardApp({ spoof: false }).replace("app.get('/health'", "app.get('/api/sites', (req, res) => res.json(db.prepare('SELECT id, name, city FROM sites').all()));\napp.get('/health'");
  const root = seed({ 'package.json': PKG, '.chandra-security.json': '{ "publicData": ["sites"] }', 'src/db.js': DB, 'src/models.js': MODELS, 'src/mw/auth.js': AUTH_MW,
    'src/routes/auth.js': loginRoutes(true), 'src/routes/staff.js': STAFF_ME(true), 'src/routes/visits.js': VISITS, 'src/server.js': CLINIC_APP });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(inv(r).filter(e => !['gated', 'public', 'modelled'].includes(e.state)).map(e => `${e.method} ${e.path} ${e.state} ${e.why}`), []);
  for (const id of AC) assert.ok(CLEAN_STATES.has(hip(root, r)[id].status), `${id}: ${hip(root, r)[id].status} ${hip(root, r)[id].summary}`);
  F.recordScan(root, r, { by: 'r24-test' });
  const v = await loadAs(bob, root, 500);
  const ok = await confirmAs(bob, M.confirmBody(root, NOTE, v.meta, v));
  assert.equal(ok.status, 201, await ok.clone().text());
  for (const id of AC) assert.equal(F.hipaaAppFor(root).safeguards.find(s => s.id === id).status, 'no-gaps-found');
});
