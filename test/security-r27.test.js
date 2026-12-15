// Round 27 (after gauntlet r27-sec). Controller rulings:
//  1. no impersonation: a token for an EXISTING named person is never finished by an admin alone (a signed, single-use,
//     24 h redeem link the person redeems; the redemption is in admin_audit). A brand-new person may be created by an
//     admin, recorded as created by that admin. Every token records who minted it; a second sign-off is 409 when the
//     second person's token was minted by the first (either way round, through the chain), or when the two names have
//     one skeleton. Names use the UTS #39 confusables skeleton plus trailing punctuation and whitespace stripped;
//  2. nothing invisible, nothing wrongly trusted: Flask / FastAPI / Django routes are in the inventory; a gate imported
//     from a missing file or an unreadable package is an "unresolved gate", counted at high by --fail-on;
//  3. CI uses dashboard approvals: a signed approvals export, and `--approvals <file>` in the CLI that applies only
//     entries whose code hash still matches;
//  4. CSRF: a cookie-parser session gate on a write with no CSRF check and no SameSite=strict is express/csrf.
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
import { verifyBearer, requireScopedApiAuth, installAccessRoutes } from '../server/mcp/auth.js';
import { listReceipts, getReceipt } from '../server/fleet/receipts.js';
import { scanRepo } from '../server/security/scan.js';
import { nameSkeleton } from '../server/security/principal.js';
import * as F from '../server/security/findings.js';
import { installSecurityRoutes } from '../server/security/routes.js';
import * as M from '../client/src/panels/securityFindings.js';
// round 29 (ruling 1): a Google sign-off counts only for an account the owner bound to a named person
const prevSigners29 = process.env.GOOGLE_OIDC_SIGNERS;
process.env.GOOGLE_OIDC_SIGNERS = 'g-gail=Bound Person g-gail;g-gail5=Bound Person g-gail5';
after(() => { if (prevSigners29 === undefined) delete process.env.GOOGLE_OIDC_SIGNERS; else process.env.GOOGLE_OIDC_SIGNERS = prevSigners29; });

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r27-'));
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
const dump = (r) => JSON.stringify(inv(r).map(e => `${e.state} ${e.method || ''} ${e.path || ''} ${e.file}:${e.line} ${String(e.why).slice(0, 90)}`));
const main = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const CLI = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'scripts', 'security-scan.mjs');
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env } });
const NOTE = 'compared every entry point with the router files and the deploy manifest';
const REASON = 'read the handler: it answers 202 whatever the email and stores only a hash of a random token';
const REASON2 = 'checked the route against the design: no account data is returned, rate limited at the proxy';
const RISK = 'expression input is limited upstream by the gateway to digits and operators only';

// ── HTTP setup ──────────────────────────────────────────────────────────────────────────────────────────────────────
const BOOT = ['r27', 'boot', 'admin', 'token', 'only', 'for', 'this', 'test', 'file'].join('-');
const prevEnv = { token: process.env.MCP_ADMIN_TOKEN, user: process.env.MCP_ADMIN_USER };
process.env.MCP_ADMIN_TOKEN = BOOT; delete process.env.MCP_ADMIN_USER;
after(() => { if (prevEnv.token === undefined) delete process.env.MCP_ADMIN_TOKEN; else process.env.MCP_ADMIN_TOKEN = prevEnv.token; if (prevEnv.user !== undefined) process.env.MCP_ADMIN_USER = prevEnv.user; });
const TOKEN_NAME = 'sec-r27-test';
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
const call = (method, path, { body, token, anon = false } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(anon ? {} : { authorization: `Bearer ${token || BOOT}` }) }, body: body === undefined ? undefined : JSON.stringify(body) });
const mint = (person, token, scopes = ['admin']) => call('POST', '/api/access/tokens', { token, body: { name: TOKEN_NAME, scopes, ...(person === undefined ? {} : { person }) } });
const mintOk = async (person, token) => { const r = await mint(person, token); assert.equal(r.status, 200, await r.clone().text()); return (await r.json()).token; };
const linkFor = async (person, token, scopes = ['admin']) => { const r = await call('POST', '/api/access/redeem-links', { token, body: { person, name: TOKEN_NAME, scopes } }); assert.equal(r.status, 201, await r.clone().text()); return r.json(); };
const redeem = (code, token) => call('POST', '/api/access/redeem', { body: { code }, ...(token ? { token } : { anon: true }) });
const scanHttp = async (root, token) => { const r = await call('POST', '/api/security/findings/scan', { token, body: { path: root } }); assert.equal(r.status, 201, await r.clone().text()); return r.json(); };
const pageAs = async (token, root, page, pageSize) => { const res = await call('GET', `/api/security/findings/inventory?root=${encodeURIComponent(root)}&page=${page}&pageSize=${pageSize}`, { token }); assert.equal(res.status, 200, await res.clone().text()); return res.json(); };
const loadAs = (token, root, pageSize = 4) => M.loadInventory((page, size) => pageAs(token, root, page, size), { pageSize });
const approveAs = (token, body) => call('POST', '/api/security/findings/public-entries/approve', { token, body });
const latestAudit = async (prev, re) => { for (let i = 0; i < 50; i++) { const list = listReceipts({ kind: 'admin_audit', limit: 5 }); const hit = list.filter(x => x.id !== prev).map(x => getReceipt(x.id)).find(x => re.test(JSON.stringify(x))); if (hit) return hit; await new Promise(r => setTimeout(r, 20)); } return null; };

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
  'module.exports = { requireAuth };');
const RESET_SVC = L("const crypto = require('crypto');", "const db = require('../db');",
  'function requestReset(email) {',
  "  const u = db.prepare('SELECT id FROM staff WHERE email = ?').get(String(email || ''));",
  "  if (u) db.prepare('INSERT INTO resets (staff_id, token_hash) VALUES (?, ?)').run(u.id, crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex'));",
  '  return { ok: true };',
  '}',
  'module.exports = { requestReset };');
const RESET_SVC_LEAK = RESET_SVC.replace('return { ok: true };', "return { ok: true, staff: db.prepare('SELECT * FROM staff').all() };");
const APP = L("const express = require('express');", "const db = require('./db');", "const { requireAuth } = require('./auth');", "const reset = require('./services/reset');",
  'const app = express();', 'app.use(express.json());',
  "app.post('/api/password-reset/request', (req, res) => res.status(202).json(reset.requestReset(req.body.email)));",
  "app.get('/api/patients', requireAuth, (req, res) => res.json(db.prepare('SELECT id, name FROM patients WHERE clinic_id = ?').all(req.user.clinicId)));",
  "app.listen(3000, '127.0.0.1');");
const DECL = JSON.stringify({ publicEntries: [{ method: 'POST', path: '/api/password-reset/request', reason: 'Password reset request form: anyone may ask, the reply never says whether the account exists.' }] });
const clinic = () => seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': AUTH, 'services/reset.js': RESET_SVC, 'app.js': APP, '.chandra-security.json': DECL });
const VULN_APP = L("const express = require('express');", "const { requireAuth } = require('./auth');", 'const app = express();', 'app.use(express.json());',
  "app.post('/api/calc', requireAuth, (req, res) => res.json({ v: new Function('return ' + req.body.expr)() }));",
  "app.listen(3000, '127.0.0.1');");

// ── Ruling 1: no impersonation ──────────────────────────────────────────────────────────────────────────────────────
test('the UTS #39 skeleton folds Armenian, Cherokee and Coptic look-alikes and trailing punctuation onto the Latin name', () => {
  for (const [look, real] of [['Dana Օrtiz', 'Dana Ortiz'], ['Ꮪam Patel', 'Sam Patel'], ['Sam Ⲣatel', 'Sam Patel'], ['Sam Patel.', 'Sam Patel'], ['Sam Patel !', 'Sam Patel'], ['  Sam Patel　', 'Sam Patel'], ['Sаm Patel', 'Sam Patel'], ['Sam Pate1', 'Sam Patel']]) {
    assert.equal(nameSkeleton(look), nameSkeleton(real), `${JSON.stringify(look)} reads as ${real}`);
  }
  assert.notEqual(nameSkeleton('Sam Patil'), nameSkeleton('Sam Patel'));
  assert.notEqual(nameSkeleton('Dana Orton'), nameSkeleton('Dana Ortiz'));
});

test('A1: an admin cannot mint a token for an existing person (409); look-alikes are 409; a new person is recorded as created by the admin', async () => {
  const dana = await mintOk('Dana Ortiz');
  await mintOk('Sam Patel');
  for (const look of ['Dana Օrtiz', 'Ꮪam Patel', 'Sam Ⲣatel', 'Sam Patel.', 'Sаm Patel']) {
    const r = await mint(look, dana);
    assert.equal(r.status, 409, `${JSON.stringify(look)}: ${await r.text()}`);
  }
  const a1 = await mint('Sam Patel', dana);
  assert.equal(a1.status, 409, await a1.clone().text());
  assert.match((await a1.json()).error, /redeem/i, 'the refusal points at the redeem link');
  // the shared boot token cannot finish it either
  assert.equal((await mint('Sam Patel')).status, 409);
  // a brand-new person: allowed, and the token says who created it
  const lee = await mintOk('Lee Wong', dana);
  assert.equal(verifyBearer(`Bearer ${lee}`)?.mintedBy, 'Dana Ortiz');
  const list = await (await call('GET', '/api/access')).json();
  const row = list.tokens.find(t => t.person === 'Lee Wong');
  assert.equal(row?.mintedBy, 'Dana Ortiz', JSON.stringify(row));
});

test('a redeem link is signed, single use and expires in 24 h; redeeming it gives the person a token and leaves an admin_audit receipt', async () => {
  const dana = await mintOk('Dana Ortiz 2');
  await mintOk('Pat Morgan');
  const link = await linkFor('Pat Morgan', dana);
  assert.ok(link.code && link.expiresAt, JSON.stringify(link));
  assert.ok(Math.abs(Date.parse(link.expiresAt) - Date.now() - 24 * 3600_000) < 60_000, 'expires in 24 h');
  assert.ok(!('token' in link), 'the admin never sees the token');
  // a tampered code is refused
  const bad = link.code.slice(0, -2) + (link.code.endsWith('A') ? 'BB' : 'AA');
  assert.equal((await redeem(bad)).status, 403);
  const prev = listReceipts({ kind: 'admin_audit', limit: 1 })[0]?.id ?? null;
  const r = await redeem(link.code);
  assert.equal(r.status, 200, await r.clone().text());
  const got = await r.json();
  assert.equal(verifyBearer(`Bearer ${got.token}`)?.userId, 'Pat Morgan');
  assert.ok(await latestAudit(prev, /token\.redeem/), 'the redemption is in admin_audit');
  assert.equal((await redeem(link.code)).status, 409, 'single use');
  // expired
  const old = await linkFor('Pat Morgan', dana);
  db.prepare('UPDATE access_redeem_links SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, old.id);
  assert.equal((await redeem(old.code)).status, 410);
  // a link for someone who is not yet a person is refused: new people are created directly
  const nobody = await call('POST', '/api/access/redeem-links', { token: dana, body: { person: 'Nobody Yet', scopes: ['admin'] } });
  assert.equal(nobody.status, 400);
});

test('a second sign-off is 409 when the second token was minted by the first person (either way round, through the chain); the real second person counts', async () => {
  const dana = await mintOk('Dana Ortiz 3');
  const sam = await mintOk('Sam Patel 3');
  // Dana redeems her own link for Sam: the token is still minted by Dana
  const samByDana = (await (await redeem((await linkFor('Sam Patel 3', dana)).code)).json()).token;
  assert.equal(verifyBearer(`Bearer ${samByDana}`)?.mintedBy, 'Dana Ortiz 3');
  // Sam redeems a link while signed in with his own token: his own provenance
  const samOwn = (await (await redeem((await linkFor('Sam Patel 3', dana)).code, sam)).json()).token;
  assert.equal(verifyBearer(`Bearer ${samOwn}`)?.mintedBy, 'Sam Patel 3');
  const bob = await mintOk('Bob Reyes', dana);              // created by Dana
  const carl = await mintOk('Carl Inoue', bob);             // created by Bob, whose token Dana made
  const root = clinic();
  await scanHttp(root, dana);
  const id = (await loadAs(dana, root)).entries.find(e => e.declared)?.declared.id;
  assert.ok(id);
  assert.equal((await approveAs(dana, { root, id, note: REASON })).status, 201);
  for (const [who, tok] of [['the Sam token Dana redeemed', samByDana], ['a person Dana created', bob], ['a person created by a person Dana created', carl]]) {
    const r = await approveAs(tok, { root, id, note: REASON2 });
    assert.equal(r.status, 409, `${who}: ${await r.text()}`);
  }
  assert.equal((await approveAs(samOwn, { root, id, note: REASON2 })).status, 201, 'the real second person');
  // the other way round: the person Dana created approves first, Dana second
  const root2 = clinic();
  await scanHttp(root2, dana);
  const id2 = (await loadAs(dana, root2)).entries.find(e => e.declared)?.declared.id;
  assert.equal((await approveAs(bob, { root: root2, id: id2, note: REASON })).status, 201);
  assert.equal((await approveAs(dana, { root: root2, id: id2, note: REASON2 })).status, 409);
  // confirming an accepted risk on a critical
  const v = seed({ 'package.json': PKG, 'auth.js': AUTH, 'app.js': VULN_APP });
  await scanHttp(v, dana);
  const crit = (await (await call('GET', `/api/security/findings?root=${encodeURIComponent(v)}`, { token: dana })).json()).findings.find(f => f.severity === 'critical');
  assert.ok(crit, 'a critical finding');
  assert.equal((await call('POST', `/api/security/findings/${crit.fingerprint}/status`, { token: dana, body: { status: 'accepted_risk', note: RISK } })).status, 200);
  const c1 = await call('POST', `/api/security/findings/${crit.fingerprint}/status`, { token: samByDana, body: { status: 'accepted_risk', note: RISK + ' agreed' } });
  assert.equal(c1.status, 409, await c1.text());
  const c2 = await call('POST', `/api/security/findings/${crit.fingerprint}/status`, { token: sam, body: { status: 'accepted_risk', note: RISK + ' agreed' } });
  assert.equal(c2.status, 200, await c2.clone().text());
  assert.equal((await c2.json()).confirmedBy, 'Sam Patel 3');
});

// ── Ruling 2: nothing invisible, nothing wrongly trusted ────────────────────────────────────────────────────────────
const PATIENTS = "(req, res) => res.json(db.prepare('SELECT name, dob, diagnosis FROM patients').all())";
const nameonly = () => seed({ 'package.json': PKG, 'db.js': DB, 'app.js': L("const express = require('express');", "const db = require('./db');", 'const app = express();', "const { requireAuth } = require('./lib/auth-missing');", `app.get('/api/patients', requireAuth, ${PATIENTS});`, 'app.listen(3000);') });
const extpkg = () => seed({ 'package.json': PKG.replace('"express"', '"@acme/auth-kit":"2.0.0","express"'), 'db.js': DB, 'app.js': L("const express = require('express');", "const db = require('./db');", 'const app = express();', "const { requireAuth } = require('@acme/auth-kit');", `app.get('/api/patients', requireAuth, ${PATIENTS});`, 'app.listen(3000);') });
const FLASK = L('import sqlite3', 'from flask import Flask, jsonify, Blueprint', 'app = Flask(__name__)', "bp = Blueprint('admin', __name__)",
  "@app.route('/api/patients')", 'def patients():', "    return jsonify(sqlite3.connect('c.db').execute('SELECT name, dob, diagnosis FROM patients').fetchall())",
  "@app.route('/api/patients/<pid>', methods=['DELETE'])", 'def delete(pid):', "    sqlite3.connect('c.db').execute('DELETE FROM patients WHERE id = ?', (pid,))", "    return ''",
  "@bp.get('/staff')", '@login_required', 'def staff():', "    return jsonify(sqlite3.connect('c.db').execute('SELECT name FROM staff').fetchall())",
  'def export():', "    return jsonify(sqlite3.connect('c.db').execute('SELECT ssn FROM patients').fetchall())",
  "app.add_url_rule('/export', view_func=export)");

test('a gate imported from a missing file or an unreadable package is an unresolved gate, never gated, and fails --fail-on high', () => {
  for (const [label, root] of [['missing file', nameonly()], ['unknown package', extpkg()]]) {
    const r = scanRepo(root, OPTS);
    const e = inv(r).find(x => x.path === '/api/patients');
    assert.equal(e?.state, 'unresolved-gate', `${label}: ${dump(r)}`);
    assert.match(e.why, /requireAuth/);
    assert.ok((r.entryCounts?.high || 0) >= 1, JSON.stringify(r.entryCounts));
    const p = cli(root, '--no-deps', '--fail-on', 'high');
    assert.equal(p.status, 1, `${label}: exit ${p.status} ${p.stdout} ${p.stderr}`);
  }
});

test('a known auth package (passport, express-jwt) still gates by its contract: no new finding', () => {
  const root = seed({ 'package.json': PKG.replace('"express"', '"passport":"0.7.0","express-jwt":"8.4.1","express"'), 'db.js': DB, 'app.js': L("const express = require('express');", "const passport = require('passport');", "const { expressjwt } = require('express-jwt');", "const db = require('./db');", 'const app = express();',
    `app.get('/api/patients', passport.authenticate('jwt', { session: false }), ${PATIENTS});`,
    `app.get('/api/visits', expressjwt({ secret: process.env.CLINIC_KEY, algorithms: ['HS256'] }), (req, res) => res.json(db.prepare('SELECT * FROM visits WHERE clinic_id = ?').all(req.auth.clinicId)));`,
    'app.listen(3000);') });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(inv(r).filter(e => e.kind === 'route').map(e => e.state), ['gated', 'gated'], dump(r));
  assert.equal(main(r).filter(f => f.severity === 'high' || f.severity === 'critical').length, 0, JSON.stringify(main(r)));
});

test('Flask routes (decorators, Blueprints, add_url_rule) are in the inventory; an unauthenticated PHI read fails --fail-on high', () => {
  const root = seed({ 'app.py': FLASK, 'requirements.txt': 'flask==3.1.0\n' });
  const r = scanRepo(root, OPTS);
  const at = (m, p) => inv(r).find(e => e.method === m && e.path === p);
  assert.ok(at('GET', '/api/patients'), dump(r));
  assert.ok(at('DELETE', '/api/patients/<pid>'), dump(r));
  assert.ok(at('GET', '/staff'), dump(r));
  assert.ok(at('ALL', '/export') || at('GET', '/export'), dump(r));
  assert.equal(at('GET', '/api/patients').state, 'gap', dump(r));
  assert.notEqual(at('GET', '/staff').state, 'gated', 'a Python gate decorator is not modelled: never read as gated');
  assert.ok(main(r).some(f => f.ruleId === 'py/missing-auth' && f.severity === 'high'), JSON.stringify(main(r)));
  const p = cli(root, '--no-deps', '--fail-on', 'high');
  assert.equal(p.status, 1, `exit ${p.status} ${p.stdout} ${p.stderr}`);
});

test('FastAPI and Django routes appear in the inventory, at least as unmodelled', () => {
  const root = seed({
    'api/main.py': L('from fastapi import FastAPI, APIRouter', 'app = FastAPI()', 'router = APIRouter()', "@app.get('/items/{item_id}')", 'def item(item_id: int):', '    return {"id": item_id}', "@router.post('/notes')", 'def note():', '    return {}'),
    'site/urls.py': L('from django.urls import path, re_path', 'from . import views', 'urlpatterns = [', "    path('patients/', views.patients),", "    re_path(r'^staff/$', views.staff),", ']'),
  });
  const r = scanRepo(root, OPTS);
  const paths = inv(r).map(e => `${e.method} ${e.path}`);
  for (const want of ['GET /items/{item_id}', 'POST /notes', 'ALL patients/', 'ALL ^staff/$']) assert.ok(paths.includes(want), `${want}: ${dump(r)}`);
  for (const e of inv(r).filter(x => x.file.endsWith('.py'))) assert.notEqual(e.state, 'gated', dump(r));
});

// ── Ruling 3: CI can use dashboard approvals ────────────────────────────────────────────────────────────────────────
test('the signed approvals export lets the CLI pass the clean app; a change to services/reset.js makes it fail again; a forged file is refused', async () => {
  const dana = await mintOk('Dana Ortiz 4');
  const sam = await mintOk('Sam Patel 4');
  const root = clinic();
  assert.equal(cli(root, '--no-deps', '--fail-on', 'high').status, 1, 'without approvals the declared reset route fails CI');
  await scanHttp(root, dana);
  const id = (await loadAs(dana, root)).entries.find(e => e.declared)?.declared.id;
  assert.equal((await approveAs(dana, { root, id, note: REASON })).status, 201);
  // round 28: Dana and Sam are one administrator lineage; the second, independent approver signs in with Google
  assert.equal((await approveAs(sam, { root, id, note: REASON2 })).status, 201);
  F.approvePublicEntry(root, { id, note: REASON2 }, { by: 'Gail Reviewer (gail@clinic.example)', via: 'google', google: { sub: 'g-gail', email: 'gail@clinic.example' }, googleNonce: F.issueSignoffNonce(F.publicEntryBinding(root, id)).nonce });
  const ex = await call('POST', '/api/security/findings/approvals/export', { token: dana, body: { root } });
  assert.equal(ex.status, 201, await ex.clone().text());
  const doc = await ex.json();
  assert.ok(doc.signature && doc.publicKeyHex && doc.body?.entries?.length, JSON.stringify(doc).slice(0, 300));
  const pe = doc.body.entries.find(e => e.kind === 'public-entry');
  assert.ok(pe?.codeHash && pe.signers?.length === 3 && pe.independent === true, JSON.stringify(pe));
  const file = join(SCRATCH, `approvals-${n}.json`);
  writeFileSync(file, JSON.stringify(doc));
  const key = doc.publicKeyHex;
  const ok = cli(root, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', key);
  assert.equal(ok.status, 0, `exit ${ok.status} ${ok.stdout} ${ok.stderr}`);
  assert.match(ok.stdout, /approvals applied: 1/i);
  // a forged export (an extra signer added after signing) is refused outright
  const forged = JSON.parse(JSON.stringify(doc)); forged.body.entries[0].signers.push('Mallory');
  const ff = join(SCRATCH, `forged-${n}.json`); writeFileSync(ff, JSON.stringify(forged));
  assert.equal(cli(root, '--no-deps', '--fail-on', 'high', '--approvals', ff, '--approvals-key', key).status, 2);
  // a key that is not Chandra's is refused
  assert.equal(cli(root, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', 'ab'.repeat(32)).status, 2);
  // the service the approved route calls now returns every staff row: the entry counts again
  writeFileSync(join(root, 'services', 'reset.js'), RESET_SVC_LEAK);
  const bad = cli(root, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', key);
  assert.equal(bad.status, 1, `exit ${bad.status} ${bad.stdout}`);
  assert.match(bad.stdout, /code changed/i);
});

test('accepted risks confirmed by two people are in the export and clear their finding in CI only while its code is unchanged', async () => {
  const dana = await mintOk('Dana Ortiz 5');
  const sam = await mintOk('Sam Patel 5');
  const v = seed({ 'package.json': PKG, 'auth.js': AUTH, 'app.js': VULN_APP });
  await scanHttp(v, dana);
  const crit = (await (await call('GET', `/api/security/findings?root=${encodeURIComponent(v)}`, { token: dana })).json()).findings.find(f => f.severity === 'critical');
  await call('POST', `/api/security/findings/${crit.fingerprint}/status`, { token: dana, body: { status: 'accepted_risk', note: RISK } });
  // round 28: Sam is the same administrator lineage as Dana; the independent second person signs in with Google
  const sameLineage = await call('POST', `/api/security/findings/${crit.fingerprint}/status`, { token: sam, body: { status: 'accepted_risk', note: RISK + ' agreed' } });
  assert.equal((await sameLineage.json()).reviewState, 'one-lineage');
  assert.equal(F.setFindingStatus(crit.fingerprint, { status: 'accepted_risk', note: RISK + ' agreed' }, { by: 'Gail Reviewer (gail@clinic.example)', via: 'google', google: { sub: 'g-gail5', email: 'gail@clinic.example' }, googleNonce: F.issueSignoffNonce(F.statusBinding(crit.fingerprint, 'accepted_risk')).nonce }).reviewState, 'confirmed');
  const doc = await (await call('POST', '/api/security/findings/approvals/export', { token: dana, body: { root: v } })).json();
  const ar = doc.body.entries.find(e => e.kind === 'accepted-risk');
  assert.deepEqual(ar?.signers, ['Dana Ortiz 5', 'Gail Reviewer (gail@clinic.example)'], JSON.stringify(doc.body.entries));
  const file = join(SCRATCH, `approvals-${n}.json`); writeFileSync(file, JSON.stringify(doc));
  const before = cli(v, '--no-deps', '--fail-on', 'critical');
  assert.equal(before.status, 1);
  assert.equal(cli(v, '--no-deps', '--fail-on', 'critical', '--approvals', file, '--approvals-key', doc.publicKeyHex).status, 0);
  writeFileSync(join(v, 'app.js'), VULN_APP.replace("'return ' + req.body.expr", "'return (' + req.body.expr + ')'"));
  assert.equal(cli(v, '--no-deps', '--fail-on', 'critical', '--approvals', file, '--approvals-key', doc.publicKeyHex).status, 1);
});

// ── Ruling 4: CSRF with cookie-parser ───────────────────────────────────────────────────────────────────────────────
test('a cookie-parser session gate on a state change with no CSRF check is express/csrf; SameSite=strict or a CSRF check clears it', () => {
  const app = (extra = '') => L("const express = require('express');", "const cookieParser = require('cookie-parser');", "const db = require('./db');", 'const app = express();', 'app.use(express.json());', 'app.use(cookieParser());', extra,
    "function cookieAuth(req, res, next) { const s = db.prepare('SELECT staff_id FROM sessions WHERE sid = ?').get(String(req.cookies.sid || '')); if (!s) return res.status(401).end(); req.user = { sub: s.staff_id }; next(); }",
    "app.post('/api/profile/email', cookieAuth, (req, res) => { db.prepare('UPDATE staff SET email = ? WHERE id = ?').run(String(req.body.email), req.user.sub); res.json({ ok: true }); });",
    'app.listen(3000);');
  const pkg = PKG.replace('"express"', '"cookie-parser":"1.4.7","express"');
  const r = scanRepo(seed({ 'package.json': pkg, 'db.js': DB, 'app.js': app() }), OPTS);
  assert.ok(r.findings.some(f => f.ruleId === 'express/csrf'), JSON.stringify(r.findings.map(f => f.ruleId)));
  const strict = scanRepo(seed({ 'package.json': pkg, 'db.js': DB, 'app.js': app("app.post('/api/login', (req, res) => { res.cookie('sid', 'x', { httpOnly: true, sameSite: 'strict' }); res.json({}); });") }), OPTS);
  assert.ok(!strict.findings.some(f => f.ruleId === 'express/csrf' && f.line > 8), JSON.stringify(strict.findings.map(f => `${f.ruleId}:${f.line}`)));
  const guarded = scanRepo(seed({ 'package.json': pkg, 'db.js': DB, 'app.js': app("const { doubleCsrf } = require('csrf-csrf');\nconst { doubleCsrfProtection } = doubleCsrf({ getSecret: () => process.env.CSRF_SECRET });\napp.use(doubleCsrfProtection);") }), OPTS);
  assert.ok(!guarded.findings.some(f => f.ruleId === 'express/csrf'), JSON.stringify(guarded.findings.map(f => f.ruleId)));
});
