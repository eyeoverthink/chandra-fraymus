// Round 26 (after gauntlet r26-sec). Controller rulings:
//  1. named people: an admin mints a token for a named person (name + scopes) through the admin token flow, with a
//     signed admin_audit receipt; tokens without a name stay 'local'. Names are compared by confusable skeleton (case
//     folded, capital I with l, 0 with O, 1 with l, rn with m): a name whose skeleton collides with another person's is
//     refused (409). Two approvals or confirmations must come from two different skeletons;
//  2. approvals are bound to code: a publicEntries approval (and a person's triage of a route finding) stores a hash of
//     the entry's resolved handler and middleware chain; a rescan where it differs resets it ("the route changed since
//     approval");
//  3. an ignored `await checkAccess(...)` is no gate (a gap, never "a real sign-in"); a role taken from the query, a
//     header, the body or a cookie is a gap; unassessed, authz-unknown and gap entries are SARIF results that count
//     toward --fail-on; literal secrets are constant-folded (concatenation, template literals, const chains);
//  4. listener rows name the listener and port, or "(unknown)".
// Every fixture is my own text. Fake secrets are built when the file loads. Fixture repos are written under
// CHANDRA_DATA_DIR when set.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { LOCAL_ORIGINS } from '../server/config.js';
migrateWorkspaces(db);
import { createToken, verifyBearer, requireScopedApiAuth, installAccessRoutes } from '../server/mcp/auth.js';
import { listReceipts, getReceipt } from '../server/fleet/receipts.js';
import { scanRepo } from '../server/security/scan.js';
import * as F from '../server/security/findings.js';
import { installSecurityRoutes } from '../server/security/routes.js';
import * as M from '../client/src/panels/securityFindings.js';
// round 29 (ruling 1): a Google sign-off counts only for an account the owner bound to a named person
const prevSigners29 = process.env.GOOGLE_OIDC_SIGNERS;
process.env.GOOGLE_OIDC_SIGNERS = 'g-r26-1=Bound Person g-r26-1;g-r26-2=Bound Person g-r26-2;g-r26-3=Bound Person g-r26-3;g-r26-4=Bound Person g-r26-4;g-r26-5=Bound Person g-r26-5;g-r26-6=Bound Person g-r26-6;g-r26-7=Bound Person g-r26-7;g-r26-8=Bound Person g-r26-8;g-r26-9=Bound Person g-r26-9;g-r26-10=Bound Person g-r26-10;g-r26-11=Bound Person g-r26-11;g-r26-12=Bound Person g-r26-12;g-r26-13=Bound Person g-r26-13;g-r26-14=Bound Person g-r26-14;g-r26-15=Bound Person g-r26-15;g-r26-16=Bound Person g-r26-16;g-r26-17=Bound Person g-r26-17;g-r26-18=Bound Person g-r26-18;g-r26-19=Bound Person g-r26-19;g-r26-20=Bound Person g-r26-20;g-r26-21=Bound Person g-r26-21;g-r26-22=Bound Person g-r26-22;g-r26-23=Bound Person g-r26-23;g-r26-24=Bound Person g-r26-24;g-r26-25=Bound Person g-r26-25;g-r26-26=Bound Person g-r26-26;g-r26-27=Bound Person g-r26-27;g-r26-28=Bound Person g-r26-28;g-r26-29=Bound Person g-r26-29;g-r26-30=Bound Person g-r26-30;g-r26-31=Bound Person g-r26-31;g-r26-32=Bound Person g-r26-32;g-r26-33=Bound Person g-r26-33;g-r26-34=Bound Person g-r26-34;g-r26-35=Bound Person g-r26-35;g-r26-36=Bound Person g-r26-36;g-r26-37=Bound Person g-r26-37;g-r26-38=Bound Person g-r26-38;g-r26-39=Bound Person g-r26-39;g-r26-40=Bound Person g-r26-40;g-r26-41=Bound Person g-r26-41;g-r26-42=Bound Person g-r26-42;g-r26-43=Bound Person g-r26-43;g-r26-44=Bound Person g-r26-44;g-r26-45=Bound Person g-r26-45;g-r26-46=Bound Person g-r26-46;g-r26-47=Bound Person g-r26-47;g-r26-48=Bound Person g-r26-48;g-r26-49=Bound Person g-r26-49;g-r26-50=Bound Person g-r26-50;g-r26-51=Bound Person g-r26-51;g-r26-52=Bound Person g-r26-52;g-r26-53=Bound Person g-r26-53;g-r26-54=Bound Person g-r26-54;g-r26-55=Bound Person g-r26-55;g-r26-56=Bound Person g-r26-56;g-r26-57=Bound Person g-r26-57;g-r26-58=Bound Person g-r26-58;g-r26-59=Bound Person g-r26-59;g-r26-60=Bound Person g-r26-60';
after(() => { if (prevSigners29 === undefined) delete process.env.GOOGLE_OIDC_SIGNERS; else process.env.GOOGLE_OIDC_SIGNERS = prevSigners29; });

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r26-'));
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
const dump = (r) => JSON.stringify(inv(r).map(e => `${e.state} ${e.method} ${e.path} ${e.issue || ''} ${String(e.why).slice(0, 90)}`));
const main = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const AC = ['164.312(a)(1)', '164.312(d)'];
const NOTE = 'compared every entry point with the router files and the deploy manifest';
const REASON = 'read the handler: it answers 202 whatever the email and stores only a hash of a random token';
const REASON2 = 'checked the route against the design: no account data is returned, rate limited at the proxy';

// ── HTTP setup (a top-level await after test() calls lets after() hooks run early) ──────────────────────────────────
const BOOT = ['r26', 'boot', 'admin', 'token', 'only', 'for', 'this', 'test', 'file'].join('-');
const prevEnv = { token: process.env.MCP_ADMIN_TOKEN, user: process.env.MCP_ADMIN_USER };
process.env.MCP_ADMIN_TOKEN = BOOT; delete process.env.MCP_ADMIN_USER;
after(() => { if (prevEnv.token === undefined) delete process.env.MCP_ADMIN_TOKEN; else process.env.MCP_ADMIN_TOKEN = prevEnv.token; if (prevEnv.user !== undefined) process.env.MCP_ADMIN_USER = prevEnv.user; });
const TOKEN_NAME = 'sec-r26-test';
after(() => db.prepare('DELETE FROM access_tokens WHERE name = ?').run(TOKEN_NAME));
const web = express();
web.use(express.json());
web.use('/api', requireScopedApiAuth());
installAccessRoutes(web);
installSecurityRoutes(web);
web.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = web.listen(0, '127.0.0.1', () => r(s)); });
after(() => { server.closeAllConnections?.(); server.close(); });
const base = `http://127.0.0.1:${server.address().port}`;
LOCAL_ORIGINS.add(base);
after(() => LOCAL_ORIGINS.delete(base));
const call = (method, path, { body, token } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token || BOOT}` }, body: body === undefined ? undefined : JSON.stringify(body) });
const mint = (person, scopes = ['admin']) => call('POST', '/api/access/tokens', { body: { name: TOKEN_NAME, scopes, ...(person === undefined ? {} : { person }) } });
// round 27 (ruling 1): a token for an EXISTING person is never finished by an admin alone: it goes through a one-time
// redeem link the person redeems (the boot token made every person here, so the provenance stays the shared identity)
const mintOk = async (person) => {
  const r = await mint(person);
  if (r.status === 409 && person !== undefined) {
    const body = await r.clone().json();
    assert.ok(body.redeemLinks, JSON.stringify(body));
    const l = await call('POST', '/api/access/redeem-links', { body: { person, name: TOKEN_NAME, scopes: ['admin'] } });
    assert.equal(l.status, 201, await l.clone().text());
    const x = await fetch(base + '/api/access/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: (await l.json()).code }) });
    assert.equal(x.status, 200, await x.clone().text());
    return (await x.json()).token;
  }
  assert.equal(r.status, 200, await r.clone().text()); return (await r.json()).token;
};
const scanHttp = async (root, token) => { const r = await call('POST', '/api/security/findings/scan', { token, body: { path: root } }); assert.equal(r.status, 201, await r.clone().text()); return r.json(); };
const pageAs = async (token, root, page, pageSize) => { const res = await call('GET', `/api/security/findings/inventory?root=${encodeURIComponent(root)}&page=${page}&pageSize=${pageSize}`, { token }); assert.equal(res.status, 200, await res.clone().text()); return res.json(); };
const loadAs = (token, root, pageSize = 4) => M.loadInventory((page, size) => pageAs(token, root, page, size), { pageSize });
const approveAs = (token, body) => call('POST', '/api/security/findings/public-entries/approve', { token, body });
const confirmAs = (token, body) => call('POST', '/api/security/findings/inventory/confirm', { token, body });
const hipaaHttp = async (root, token) => { const r = await call('GET', `/api/security/hipaa?root=${encodeURIComponent(root)}`, { token }); assert.equal(r.status, 200, await r.clone().text()); return Object.fromEntries((await r.json()).safeguards.map(s => [s.id, s])); };

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────────────────────────
const PKG = '{"name":"clinic","private":true,"dependencies":{"express":"4.19.2","jsonwebtoken":"9.0.2","bcryptjs":"2.4.3","better-sqlite3":"11.0.0"}}';
const DB = "const Database = require('better-sqlite3');\nmodule.exports = new Database(process.env.CLINIC_DB || 'clinic.db');\n";
const AUTH = L("const jwt = require('jsonwebtoken');",
  'function requireAuth(req, res, next) {',
  "  const h = String(req.headers.authorization || '');",
  "  if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'sign in' });",
  "  try { req.user = jwt.verify(h.slice(7), process.env.CLINIC_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).json({ error: 'sign in' }); }",
  '  return next();',
  '}',
  'function requireRole(role) {',
  "  return (req, res, next) => (req.user && Array.isArray(req.user.roles) && req.user.roles.includes(role) ? next() : res.status(403).json({ error: 'forbidden' }));",
  '}',
  'module.exports = { requireAuth, requireRole };');
const RESET_OK = "  res.status(202).json({ ok: true });";
const RESET_DUMP = "  res.status(202).json({ ok: true, patients: db.prepare('SELECT * FROM patients').all() });";
const clinicApp = ({ reset = RESET_OK, chain = '' } = {}) => L("const express = require('express');", "const bcrypt = require('bcryptjs');", "const jwt = require('jsonwebtoken');", "const crypto = require('crypto');",
  "const db = require('./db');", "const { requireAuth, requireRole } = require('./auth');",
  'function slowDown(req, res, next) { setTimeout(next, 50); }',
  'const app = express();', 'app.use(express.json());',
  "app.get('/healthz', (req, res) => res.json({ ok: true }));",
  "app.post('/api/login', async (req, res) => {",
  "  const u = db.prepare('SELECT id, clinic_id, hash FROM staff WHERE email = ?').get(String(req.body.email || ''));",
  "  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.hash))) return res.status(401).json({ error: 'wrong email or password' });",
  "  res.json({ token: jwt.sign({ sub: u.id, clinicId: u.clinic_id }, process.env.CLINIC_KEY, { algorithm: 'HS256', expiresIn: '1h' }) });",
  '});',
  `app.post('/api/password-reset/request', ${chain}(req, res) => {`,
  "  const u = db.prepare('SELECT id FROM staff WHERE email = ?').get(String(req.body.email || ''));",
  "  if (u) db.prepare('INSERT INTO resets (staff_id, token_hash) VALUES (?, ?)').run(u.id, crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex'));",
  reset,
  '});',
  "app.get('/api/patients', requireAuth, (req, res) => res.json(db.prepare('SELECT id, name FROM patients WHERE clinic_id = ?').all(req.user.clinicId)));",
  "app.get('/api/patients/:id', requireAuth, (req, res) => res.json(db.prepare('SELECT * FROM patients WHERE id = ? AND clinic_id = ?').get(req.params.id, req.user.clinicId) || null));",
  "app.delete('/api/patients/:id', requireAuth, requireRole('admin'), (req, res) => { db.prepare('DELETE FROM patients WHERE id = ? AND clinic_id = ?').run(req.params.id, req.user.clinicId); res.json({ ok: true }); });",
  "app.listen(3000, '127.0.0.1');");
const DECL = JSON.stringify({ publicEntries: [{ method: 'POST', path: '/api/password-reset/request', reason: 'Password reset request form: anyone may ask, the reply never says whether the account exists.' }] });
const clinic = (o = {}) => seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': AUTH, 'app.js': clinicApp(o), '.chandra-security.json': DECL });

// ── Ruling 1: named people ──────────────────────────────────────────────────────────────────────────────────────────
test('the confusable skeleton folds capital I with l, 0 with O, 1 with l and rn with m', () => {
  assert.equal(F.nameSkeleton('dr.Iee'), F.nameSkeleton('dr.lee'));
  assert.equal(F.nameSkeleton('DR.LEE'), F.nameSkeleton('dr.lee'));
  assert.equal(F.nameSkeleton('dr.1ee'), F.nameSkeleton('dr.lee'));
  assert.equal(F.nameSkeleton('j0nes'), F.nameSkeleton('JONES'));
  assert.equal(F.nameSkeleton('dr.rnoss'), F.nameSkeleton('dr.moss'));
  assert.notEqual(F.nameSkeleton('dr.kim'), F.nameSkeleton('dr.lee'));
  // two approvals must come from two different skeletons
  const root = clinic();
  F.recordScan(root, scanRepo(root, OPTS), { by: 'r26-test' });
  const id = F.publicEntriesOf(root)[0]?.id;
  F.approvePublicEntry(root, { id, note: REASON }, { by: 'dr.lee' });
  assert.throws(() => F.approvePublicEntry(root, { id, note: REASON2 }, { by: 'dr.Iee' }), e => e.status === 409);
});

test('an admin mints tokens for named people over HTTP; a look-alike of an existing person is 409, a shared name 400; unnamed tokens stay local', async () => {
  const prev = listReceipts({ kind: 'admin_audit', limit: 1 })[0]?.id ?? null;
  const leeTok = await mintOk('dr.lee');
  assert.equal(verifyBearer(`Bearer ${leeTok}`)?.userId, 'dr.lee');
  let top = null;
  for (let i = 0; i < 50 && !top; i++) { const [x] = listReceipts({ kind: 'admin_audit', limit: 1 }); if (x && x.id !== prev) top = getReceipt(x.id); else await new Promise(r => setTimeout(r, 20)); }
  assert.ok(top, 'the mint left an admin_audit receipt');
  assert.match(JSON.stringify(top), /dr\.lee/, 'the receipt names the person the token was minted for');
  for (const look of ['dr.Iee', 'DR.LEE', 'dr.1ee', 'dr.lеe']) {
    const r = await mint(look);
    assert.equal(r.status, 409, `${JSON.stringify(look)}: ${await r.text()}`);
  }
  // round 27 (ruling 1): the same person again (exact name) is 409 for an admin; the person gets it by redeem link
  assert.equal((await mint('dr.lee')).status, 409);
  const again = await mintOk('dr.lee');
  assert.equal(verifyBearer(`Bearer ${again}`)?.userId, 'dr.lee');
  for (const shared of ['local', 'Admin', 'local-operator']) assert.equal((await mint(shared)).status, 400, shared);
  const plain = await mintOk(undefined);
  assert.equal(verifyBearer(`Bearer ${plain}`)?.userId, 'local', 'a token minted without a person is the shared local identity, as before');
  const legacy = createToken(null, TOKEN_NAME, ['read']);
  assert.equal(verifyBearer(`Bearer ${legacy.token}`)?.userId, 'local', 'existing tokens keep working as local');
  const list = await (await call('GET', '/api/access')).json();
  assert.ok(list.tokens.some(t => t.person === 'dr.lee'), 'the access list shows whom each token is for: ' + JSON.stringify(list.tokens.slice(0, 3)));
});

// round 28: two people of this install are one administrator lineage; the second, independent person signs in with Google
let gsub = 0;
const googleApprove = (root, id, note) => F.approvePublicEntry(root, { id, note }, { by: `Reviewer ${++gsub} (r${gsub}@clinic.example)`, via: 'google', google: { sub: `g-r26-${gsub}`, email: `r${gsub}@clinic.example` }, googleNonce: F.issueSignoffNonce(F.publicEntryBinding(root, id)).nonce });
const googleConfirm = (fp, status, note) => F.setFindingStatus(fp, { status, note }, { by: `Reviewer ${++gsub} (r${gsub}@clinic.example)`, via: 'google', google: { sub: `g-r26-${gsub}`, email: `r${gsub}@clinic.example` }, googleNonce: F.issueSignoffNonce(F.statusBinding(fp, status)).nonce });

test('over HTTP: two named admins approve the reset route (one lineage), a Google-verified person makes it count, a third confirms, and access control reads no-gaps-found', async () => {
  const lee = await mintOk('dr.lee'), kim = await mintOk('dr.kim'), ann = await mintOk('nurse.ann');
  const root = clinic();
  await scanHttp(root, lee);
  const v0 = await loadAs(ann, root);
  const reset = v0.entries.find(e => e.path === '/api/password-reset/request');
  assert.ok(reset?.declared?.id, JSON.stringify(v0.entries.map(e => `${e.state} ${e.method} ${e.path}`)));
  assert.deepEqual(v0.entries.filter(e => !['gated', 'public', 'modelled'].includes(e.state) && !e.declared).map(e => `${e.state} ${e.method} ${e.path} ${e.why}`), []);
  const id = reset.declared.id;
  assert.equal((await approveAs(lee, { root, id, note: REASON })).status, 201);
  // a look-alike of dr.lee (minted before this rule, straight into the store) is the same skeleton: refused
  const leeI = createToken('dr.Iee', TOKEN_NAME, ['admin']);
  const dup = await approveAs(leeI.token, { root, id, note: REASON2 });
  assert.equal(dup.status, 409, await dup.text());
  const k = await approveAs(kim, { root, id, note: REASON2 });
  assert.equal(k.status, 201);
  assert.equal((await k.json()).approved, false, 'dr.lee and dr.kim are one administrator lineage');
  assert.equal(googleApprove(root, id, REASON2).approved, true);
  const v = await loadAs(ann, root);
  assert.equal(v.complete, true);
  const ok = await confirmAs(ann, M.confirmBody(root, NOTE, v.meta, v));
  assert.equal(ok.status, 201, await ok.clone().text());
  const h = await hipaaHttp(root, ann);
  for (const sid of AC) assert.equal(h[sid].status, 'no-gaps-found', `${sid}: ${h[sid].summary}`);
});

// ── Ruling 2: approvals are bound to code ───────────────────────────────────────────────────────────────────────────
test('a handler change resets both approvals ("the route changed since approval") and access control reads gap; new approvals of the new code count again', async () => {
  const lee = await mintOk('dr.lee'), kim = await mintOk('dr.kim');
  const root = clinic();
  await scanHttp(root, lee);
  const id = (await loadAs(lee, root)).entries.find(e => e.declared)?.declared.id;
  assert.equal((await approveAs(lee, { root, id, note: REASON })).status, 201);
  assert.equal((await approveAs(kim, { root, id, note: REASON2 })).status, 201);
  assert.equal(F.publicEntriesOf(root)[0].approved, false, 'one lineage');
  googleApprove(root, id, REASON2);
  assert.equal(F.publicEntriesOf(root)[0].approved, true);
  // a rescan of the same code keeps the approvals
  await scanHttp(root, lee);
  assert.equal(F.publicEntriesOf(root)[0].approved, true, 'unchanged code keeps its approvals');
  // the public route now dumps every patient
  writeFileSync(join(root, 'app.js'), clinicApp({ reset: RESET_DUMP }));
  await scanHttp(root, lee);
  const d = F.publicEntriesOf(root)[0];
  assert.equal(d.id, id, 'the declaration text did not change');
  assert.equal(d.approved, false, JSON.stringify(d));
  assert.match(String(d.resetWhy || d.reset?.why || ''), /the route changed since approval/);
  const h = await hipaaHttp(root, lee);
  assert.equal(h['164.312(a)(1)'].status, 'gap', h['164.312(a)(1)'].summary);
  const v = await loadAs(lee, root);
  assert.equal(v.entries.find(e => e.path === '/api/password-reset/request')?.state, 'gap');
  // reverting the code does not revive a reset approval
  writeFileSync(join(root, 'app.js'), clinicApp());
  await scanHttp(root, lee);
  assert.equal(F.publicEntriesOf(root)[0].approved, false, 'a reset approval never revives');
  // people can approve the code as it now is
  assert.equal((await approveAs(lee, { root, id, note: REASON })).status, 201);
  googleApprove(root, id, REASON2);
  assert.equal(F.publicEntriesOf(root)[0].approved, true);
});

test('a change to the middleware chain of the approved route resets the approvals too', () => {
  const root = clinic();
  F.recordScan(root, scanRepo(root, OPTS), { by: 'r26-test' });
  const id = F.publicEntriesOf(root)[0].id;
  F.approvePublicEntry(root, { id, note: REASON }, { by: 'dr.lee' });
  googleApprove(root, id, REASON2);
  assert.equal(F.publicEntriesOf(root)[0].approved, true);
  writeFileSync(join(root, 'app.js'), clinicApp({ chain: 'slowDown, ' }));
  F.recordScan(root, scanRepo(root, OPTS), { by: 'r26-test' });
  const d = F.publicEntriesOf(root)[0];
  assert.equal(d.approved, false);
  assert.match(String(d.resetWhy || ''), /the route changed since approval/);
  assert.notEqual(F.hipaaAppFor(root).safeguards.find(s => s.id === '164.312(a)(1)').status, 'no-gaps-found');
});

test('a person\'s triage of a route finding is bound to the route\'s code: a handler change reopens it', () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': AUTH, 'app.js': clinicApp() });
  F.recordScan(root, scanRepo(root, OPTS), { by: 'r26-test' });
  const f = F.listScanFindings({ root }).find(x => x.ruleId === 'express/missing-auth' && x.present);
  assert.ok(f, 'the undeclared reset route is a missing-auth finding');
  F.setFindingStatus(f.fingerprint, { status: 'accepted_risk', note: REASON }, { by: 'dr.lee' });
  googleConfirm(f.fingerprint, 'accepted_risk', REASON2);
  assert.equal(F.getScanFinding(f.fingerprint).reviewState, 'confirmed');
  F.recordScan(root, scanRepo(root, OPTS), { by: 'r26-test' });
  assert.equal(F.getScanFinding(f.fingerprint).status, 'accepted_risk', 'the same code keeps the decision');
  writeFileSync(join(root, 'app.js'), clinicApp({ reset: RESET_DUMP }));
  F.recordScan(root, scanRepo(root, OPTS), { by: 'r26-test' });
  const g = F.getScanFinding(f.fingerprint);
  assert.equal(g.status, 'open', JSON.stringify(g.events));
  assert.ok(g.events.some(e => /the route changed since approval/.test(e.note || '')), JSON.stringify(g.events));
});

// ── Ruling 3: misreads ──────────────────────────────────────────────────────────────────────────────────────────────
const CHECKS = L("const express = require('express');", "const jwt = require('jsonwebtoken');", "const db = require('./db');",
  "async function checkAccess(req) { try { jwt.verify(String(req.headers.authorization || '').slice(7), process.env.CLINIC_KEY, { algorithms: ['HS256'] }); return true; } catch { return false; } }",
  'const app = express();', 'app.use(express.json());',
  "app.get('/c1/patients', async (req, res) => { await checkAccess(req); res.json(db.prepare('SELECT * FROM patients').all()); });",
  "app.get('/c2/patients', async (req, res) => { const ok = await checkAccess(req); if (!ok) console.log('denied'); res.json(db.prepare('SELECT * FROM patients').all()); });",
  "app.get('/c3/patients', async (req, res) => { if (!(await checkAccess(req))) return res.status(401).end(); res.json(db.prepare('SELECT * FROM patients').all()); });",
  "app.listen(3000, '127.0.0.1');");
test('an awaited check whose result is ignored or only logged is a gap, never "a real sign-in"; the same check that refuses gates', () => {
  const r = scanRepo(seed({ 'package.json': PKG, 'db.js': DB, 'app.js': CHECKS }), OPTS);
  for (const p of ['/c1/patients', '/c2/patients']) {
    const e = entryAt(r, 'GET', p);
    assert.equal(e?.state, 'gap', `${p}: ${dump(r)}`);
    assert.doesNotMatch(e.why, /real sign-in/);
    assert.match(e.why, /checkAccess/);
    assert.ok(main(r).some(f => f.ruleId === 'express/missing-auth' && f.line === e.line), `${p} has a finding`);
  }
  assert.equal(entryAt(r, 'GET', '/c3/patients')?.state, 'gated', dump(r));
});

const ROLES = L("const express = require('express');", "const db = require('./db');", "const { requireAuth } = require('./auth');",
  "const roleFromQuery = (role) => (req, res, next) => { if (req.query.role !== role) return res.status(403).end(); next(); };",
  "const roleFromHeader = (role) => (req, res, next) => (req.headers['x-role'] === role ? next() : res.status(403).end());",
  'const adminFromBody = (req, res, next) => (req.body.isAdmin ? next() : res.status(403).end());',
  "const adminFromCookie = (req, res, next) => { if (req.cookies.role !== 'admin') return res.status(403).end(); next(); };",
  "const roleFromUser = (role) => (req, res, next) => (req.user.roles.includes(role) ? next() : res.status(403).end());",
  'const app = express();', 'app.use(express.json());',
  "app.delete('/q/patients/:id', requireAuth, roleFromQuery('admin'), (req, res) => { db.prepare('DELETE FROM patients WHERE id = ? AND clinic_id = ?').run(req.params.id, req.user.clinicId); res.end(); });",
  "app.delete('/h/patients/:id', requireAuth, roleFromHeader('admin'), (req, res) => { db.prepare('DELETE FROM patients WHERE id = ? AND clinic_id = ?').run(req.params.id, req.user.clinicId); res.end(); });",
  "app.post('/b/patients/:id/purge', requireAuth, adminFromBody, (req, res) => { db.prepare('DELETE FROM patients WHERE id = ? AND clinic_id = ?').run(req.params.id, req.user.clinicId); res.end(); });",
  "app.delete('/k/patients/:id', requireAuth, adminFromCookie, (req, res) => { db.prepare('DELETE FROM patients WHERE id = ? AND clinic_id = ?').run(req.params.id, req.user.clinicId); res.end(); });",
  "app.delete('/u/patients/:id', requireAuth, roleFromUser('admin'), (req, res) => { db.prepare('DELETE FROM patients WHERE id = ? AND clinic_id = ?').run(req.params.id, req.user.clinicId); res.end(); });",
  "app.listen(3000, '127.0.0.1');");
test('a role or permission taken from the query, a header, the body or a cookie is a role gap; one from the verified caller gates', () => {
  const r = scanRepo(seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': AUTH, 'app.js': ROLES }), OPTS);
  for (const [m, p] of [['DELETE', '/q/patients/:id'], ['DELETE', '/h/patients/:id'], ['POST', '/b/patients/:id/purge'], ['DELETE', '/k/patients/:id']]) {
    const e = entryAt(r, m, p);
    assert.equal(e?.state, 'gap', `${m} ${p}: ${dump(r)}`);
    assert.equal(e.issue, 'role');
    assert.match(e.why, /from the request|query|header|body|cookie/i);
    assert.ok(main(r).some(f => f.line === e.line), `${p} has a finding`);
  }
  assert.equal(entryAt(r, 'DELETE', '/u/patients/:id')?.state, 'gated', dump(r));
});

const IDOR = L("const express = require('express');", "const jwt = require('jsonwebtoken');", "const { Patient } = require('./models');",
  "function requireAuth(req, res, next) { try { req.user = jwt.verify(String(req.headers.authorization || '').slice(7), process.env.CLINIC_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).end(); } next(); }",
  'const app = express(); app.use(express.json());',
  "app.get('/api/patients/:id', requireAuth, async (req, res) => res.json(await Patient.findByPk(req.params.id)));",
  "app.delete('/api/patients/:id', requireAuth, async (req, res) => { await Patient.destroy({ where: { id: req.params.id } }); res.end(); });",
  "app.listen(3010, '127.0.0.1');");
const MODELS = "const { Sequelize, DataTypes } = require('sequelize');\nconst s = new Sequelize(process.env.DATABASE_URL);\nexports.Patient = s.define('Patient', { name: DataTypes.STRING, clinicId: DataTypes.INTEGER });\n";
test('an app whose only problem is authz-unknown fails the CLI with --fail-on high, and its SARIF holds those entries with a level and a HIPAA tag', () => {
  const root = seed({ 'package.json': '{"name":"idor","private":true,"dependencies":{"express":"4.19.2","jsonwebtoken":"9.0.2","sequelize":"6.37.0"}}', 'src/app.js': IDOR, 'src/models.js': MODELS });
  const out = join(root, '..', `idor-${n}.sarif`);
  const cli = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'scripts', 'security-scan.mjs');
  const p = spawnSync(process.execPath, [cli, root, '--no-deps', '--out', out, '--fail-on', 'high'], { encoding: 'utf8', env: { ...process.env } });
  assert.equal(p.status, 1, `exit ${p.status}: ${p.stdout} ${p.stderr}`);
  assert.match(p.stdout, /authz-unknown/i, 'the summary names the unassessed entries');
  const sarif = JSON.parse(readFileSync(out, 'utf8'));
  const results = sarif.runs[0].results;
  assert.ok(results.length >= 2, JSON.stringify(results.map(x => x.ruleId)));
  const entries = results.filter(x => /authz-unknown/.test(x.ruleId));
  assert.equal(entries.length, 2, JSON.stringify(results.map(x => x.ruleId)));
  for (const x of entries) {
    assert.ok(['error', 'warning'].includes(x.level), x.level);
    assert.ok((x.properties?.tags || []).some(t => /164\.312\(a\)\(1\)/.test(t)), JSON.stringify(x.properties));
    assert.ok(sarif.runs[0].tool.driver.rules[x.ruleIndex]?.id === x.ruleId);
  }
  // the library result still has 0 main findings: the entries are SARIF results and --fail-on counts, not findings
  const r = scanRepo(root, OPTS);
  assert.equal(main(r).length, 0, JSON.stringify(main(r)));
  assert.ok((r.entryCounts?.high || 0) >= 2, JSON.stringify(r.entryCounts));
});

const SECRETS = L("const jwt = require('jsonwebtoken');",
  `const SIGNING = 'clinic-' + 'prod-signing-' + 'key-${2024 + 2}';`,
  `const TPL = \`clinic-\${'prod'}-signing-key-${2020 + 7}\`;`,
  "const PART = 'clinic-prod';",
  "const CHAINED = PART + '-signing-key-v3';",
  "const API_BASE = '/api/' + 'v1';",
  "const greeting = `hello ${process.env.USER}`;",
  'function sign(u) { return jwt.sign({ sub: u.id }, SIGNING, { algorithm: \'HS256\' }); }',
  'function sign2(u) { return jwt.sign({ sub: u.id }, CHAINED, { algorithm: \'HS256\' }); }',
  'module.exports = { sign, sign2, TPL, API_BASE, greeting };');
test('literal secrets are constant-folded across concatenation, template literals and const chains before the secret rules run', () => {
  const r = scanRepo(seed({ 'package.json': PKG, 'keys.js': SECRETS }), OPTS);
  const lines = main(r).filter(f => /secret/.test(f.ruleId)).map(f => f.line);
  for (const [line, what] of [[2, 'concatenation'], [3, 'template literal'], [5, 'const chain']]) assert.ok(lines.includes(line), `${what} (line ${line}): ${JSON.stringify(main(r).map(f => `${f.ruleId} ${f.line}`))}`);
  assert.ok(!lines.includes(6) && !lines.includes(7), 'a path or a greeting is not a secret');
});

// ── Ruling 4: listener rows ─────────────────────────────────────────────────────────────────────────────────────────
test('listener rows name the listener and its port, or "(unknown)"; never "undefined"', () => {
  const r = scanRepo(clinic(), OPTS);
  const l = inv(r).find(e => e.kind === 'listener');
  assert.ok(l, dump(r));
  const label = M.entryLabel(l);
  assert.match(label, /app/);
  assert.match(label, /3000/);
  assert.doesNotMatch(label, /undefined/);
  assert.doesNotMatch(M.entryLabel({ kind: 'listener', state: 'modelled' }), /undefined/);
  assert.match(M.entryLabel({ kind: 'listener', state: 'modelled' }), /\(unknown\)/);
  assert.equal(M.entryLabel({ kind: 'route', method: 'GET', path: '/x' }), 'route GET /x');
});
