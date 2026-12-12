// Round 29 (after gauntlet r29-sec). Controller rulings:
//  1. one person must not pass the two-person rule through Google. A Google sign-off is refused (409) unless the owner
//     binds Google identities to named people (GOOGLE_OIDC_SIGNERS="sub=Name;sub=Name"); an unbound sub is refused;
//     a sub bound to the carrying admin, or to anyone in the carrying admin's lineage (the token's minting chain, or
//     the admin who was issued the nonce), is refused; a sub bound to the other signer, or to anyone in the other
//     signer's lineage, is refused; two subs bound to one person are one person (409). Two different subs the same
//     admin carried in (relayed the sign-off, or was issued its nonce) are ONE lineage: recorded, labelled, counted,
//     exported independent: false, and CI applies nothing. Tests use a local test issuer and keys; nothing is fetched;
//  2. Python authorization is checked: a FastAPI / Flask / Django route behind a gate that loads, changes or deletes a
//     record by an id from its path, with no where-term or check that ties the row to the caller, is authz-unknown
//     (high), not gated; HIPAA 164.312(a)(1) never reads "no gaps found" while one exists;
//  3. CI never exits 0 by mistake: --fail-on takes critical|high|medium|low in any case ("High" is high); an unknown
//     value or a missing value exits 2; an exclude list that leaves no code to analyse exits 2; every approval CI does
//     not apply is named in a note, and the dashboard labels such a decision "confirmed on dashboard; not applied in CI".
// Every fixture is my own text or the auditor's r29 fixtures (targets/py-idor, py-clean). Fake secrets are built when
// the file loads. Fixture repos are written under CHANDRA_DATA_DIR when set.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { LOCAL_ORIGINS } from '../server/config.js';
migrateWorkspaces(db);
import { requireScopedApiAuth, installAccessRoutes } from '../server/mcp/auth.js';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';
import { installSecurityRoutes } from '../server/security/routes.js';
import * as G from '../server/security/google-oidc.js';
import * as M from '../client/src/panels/securityFindings.js';

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r29-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const seed = (files) => {
  const root = join(SCRATCH, `t${n++}`);
  mkdirSync(root, { recursive: true });
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
};
const OPTS = { history: false, deps: false };
const L = (...l) => l.join('\n') + '\n';
const inv = (r) => r.coverage.auth.entries || [];
const dump = (r) => JSON.stringify(inv(r).map(e => `${e.state} ${e.method || ''} ${e.path || ''} ${e.file}:${e.line} ${String(e.why).slice(0, 90)}`));
const main = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const CLI = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'scripts', 'security-scan.mjs');
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env }, timeout: 120_000 });
const RISK = 'the file name is a fixed enum validated at the gateway, ticket SEC-101';
const RISK2 = 'second review: gateway enum confirmed in the deploy config, SEC-101';

// ── a local test issuer standing in for Google (no network) ─────────────────────────────────────────────────────────
const CLIENT_ID = ['r29', 'test', 'client'].join('-') + '.apps.example';
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'r29-test-key';
const JWKS = { keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }] };
G.overrideGoogleOidcForTests({ jwks: JWKS });
after(() => G.overrideGoogleOidcForTests(null));
const prevG = { id: process.env.GOOGLE_OIDC_CLIENT_ID, signers: process.env.GOOGLE_OIDC_SIGNERS, emails: process.env.GOOGLE_OIDC_ALLOWED_EMAILS, domains: process.env.GOOGLE_OIDC_ALLOWED_DOMAINS };
process.env.GOOGLE_OIDC_CLIENT_ID = CLIENT_ID;
delete process.env.GOOGLE_OIDC_SIGNERS; delete process.env.GOOGLE_OIDC_ALLOWED_EMAILS; delete process.env.GOOGLE_OIDC_ALLOWED_DOMAINS;
after(() => { for (const [k, v] of [['GOOGLE_OIDC_CLIENT_ID', prevG.id], ['GOOGLE_OIDC_SIGNERS', prevG.signers], ['GOOGLE_OIDC_ALLOWED_EMAILS', prevG.emails], ['GOOGLE_OIDC_ALLOWED_DOMAINS', prevG.domains]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
const b64u = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
function idToken(claims = {}) {
  const t = Math.floor(Date.now() / 1000);
  const payload = { iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: 'g-1', email: 'someone@gmail.com', email_verified: true, name: 'Some One', iat: t, exp: t + 600, ...claims };
  const head = b64u({ alg: 'RS256', kid: KID, typ: 'JWT' }) + '.' + b64u(payload);
  return head + '.' + cryptoSign('sha256', Buffer.from(head), rsa.privateKey).toString('base64url');
}

// ── HTTP setup ──────────────────────────────────────────────────────────────────────────────────────────────────────
const BOOT = ['r29', 'boot', 'admin', 'token', 'only', 'for', 'this', 'test', 'file'].join('-');
const prevEnv = { token: process.env.MCP_ADMIN_TOKEN, user: process.env.MCP_ADMIN_USER };
process.env.MCP_ADMIN_TOKEN = BOOT; delete process.env.MCP_ADMIN_USER;
after(() => { if (prevEnv.token === undefined) delete process.env.MCP_ADMIN_TOKEN; else process.env.MCP_ADMIN_TOKEN = prevEnv.token; if (prevEnv.user !== undefined) process.env.MCP_ADMIN_USER = prevEnv.user; });
const TOKEN_NAME = 'sec-r29-test';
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
const mintOk = async (person, token) => { const r = await call('POST', '/api/access/tokens', { token, body: { name: TOKEN_NAME, scopes: ['admin'], person } }); assert.equal(r.status, 200, await r.clone().text()); return (await r.json()).token; };
const scanHttp = async (root) => { const r = await call('POST', '/api/security/findings/scan', { body: { path: root } }); assert.equal(r.status, 201, await r.clone().text()); return r.json(); };
const findingsOf = async (root) => (await (await call('GET', `/api/security/findings?root=${encodeURIComponent(root)}`)).json()).findings;
const summaryOf = async (root) => (await (await call('GET', `/api/security/findings?root=${encodeURIComponent(root)}`)).json()).summary;
const status = (token, fp, st, note, extra = {}) => call('POST', `/api/security/findings/${fp}/status`, { token, body: { status: st, note, ...extra } });
const nonceFor = async (body, token) => { const r = await call('POST', '/api/security/findings/google/nonce', { token, body }); assert.equal(r.status, 201, await r.clone().text()); return (await r.json()).nonce; };
/** A Google sign-off carried by `carrier` (a token; BOOT when omitted), its nonce issued to the same carrier. */
const googleStatus = async (fp, st, note, claims, carrier = BOOT) => { const nonce = await nonceFor({ kind: 'status', fingerprint: fp, status: st }, carrier); return status(carrier, fp, st, note, { googleIdToken: idToken({ nonce, ...claims }), googleNonce: nonce }); };
const exportFile = async (root) => { const ex = await call('POST', '/api/security/findings/approvals/export', { body: { root } }); assert.equal(ex.status, 201, await ex.clone().text()); const doc = await ex.json(); const file = join(SCRATCH, `approvals-${n++}.json`); writeFileSync(file, JSON.stringify(doc)); return { doc, file }; };
const highOf = (s) => Number((s.match(/after approvals: critical \d+ {2}\| {2}high (\d+)/) || [])[1]);
const critOf = (s) => Number((s.match(/after approvals: critical (\d+)/) || [])[1]);

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────────────────────────
const PKG = '{"name":"clinic29","private":true,"dependencies":{"express":"4.19.2","jsonwebtoken":"9.0.2","better-sqlite3":"11.0.0"}}';
const STRIPE = ['sk', 'live', '51Hq2xQe9Lr0TbVw7CkPz3mYdN4u'].join('_');
const APP = L("const express = require('express');", "const multer = require('multer');", "const { exec } = require('child_process');", "const jwt = require('jsonwebtoken');",
  "const Database = require('better-sqlite3');", "const db = new Database('clinic.db');",
  `const STRIPE_KEY = '${STRIPE}';`,
  'const app = express();', 'app.use(express.json());', "const upload = multer({ dest: 'uploads/' });",
  'function requireAuth(req, res, next) {',
  "  const h = String(req.headers.authorization || '');",
  "  try { req.user = jwt.verify(h.slice(7), process.env.CLINIC_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).end(); }",
  '  return next();',
  '}',
  "app.use('/api', requireAuth);",
  "app.get('/api/thumb', (req, res) => { exec('convert ' + req.query.file + ' out.png', () => res.end()); });",
  "app.get('/api/search', (req, res) => res.json(db.prepare(\"SELECT id FROM notes WHERE body LIKE '%\" + req.query.q + \"%' AND owner = ?\").all(req.user.sub)));",
  "app.post('/api/fetch-lab', async (req, res) => { const r = await fetch(req.body.url); res.json(await r.json()); });",
  "app.post('/api/scans', upload.single('file'), (req, res) => res.json({ ok: true, at: req.file.path }));",
  "app.listen(3000, '127.0.0.1');");
const clinic = () => seed({ 'package.json': PKG, 'src/app.js': APP });
const pick = (all, rule) => all.find(f => f.ruleId === rule && f.present !== false);

const PY_IDOR = {
  'dj/models.py': L('from django.db import models', 'class Patient(models.Model):', '    name = models.TextField()'),
  'dj/urls.py': L('from django.urls import path', 'from . import views', "urlpatterns = [path('p/<int:pk>', views.patient_detail)]"),
  'dj/views.py': L('from django.contrib.auth.decorators import login_required', 'from django.http import JsonResponse', 'from .models import Patient',
    '@login_required', 'def patient_detail(request, pk):', '    return JsonResponse(Patient.objects.filter(pk=pk).values().first())'),
  'fa/main.py': L('import os, jwt, sqlite3', 'from fastapi import FastAPI, Depends, HTTPException, Header', 'app = FastAPI()',
    'def user(authorization: str = Header(...)):', '    try:', '        return jwt.decode(authorization.removeprefix("Bearer "), os.environ["K"], algorithms=["HS256"])', '    except jwt.PyJWTError:', '        raise HTTPException(401)',
    '@app.get("/charts/{cid}")', 'def chart(cid: int, u=Depends(user)):', '    return sqlite3.connect("c.db").execute("SELECT * FROM charts WHERE id = ?", (cid,)).fetchone()',
    '@app.delete("/charts/{cid}")', 'def drop(cid: int, u=Depends(user)):', '    sqlite3.connect("c.db").execute("DELETE FROM charts WHERE id = ?", (cid,))'),
};
const PY_CLEAN = {
  'api/main.py': L('import os, jwt, sqlite3', 'from fastapi import FastAPI, Depends, HTTPException, Header', 'app = FastAPI()',
    'def current_user(authorization: str = Header(...)):', '    try:', '        return jwt.decode(authorization.removeprefix("Bearer "), os.environ["JWT_KEY"], algorithms=["HS256"])', '    except jwt.PyJWTError:', '        raise HTTPException(status_code=401)',
    'def conn():', '    return sqlite3.connect(os.environ["DB"])',
    '@app.get("/healthz")', 'def health():', '    return {"ok": True}',
    '@app.get("/me/visits")', 'def my_visits(user=Depends(current_user)):', '    return conn().execute("SELECT id, at FROM visits WHERE patient = ?", (user["sub"],)).fetchall()',
    '@app.get("/me/visits/{vid}")', 'def my_visit(vid: int, user=Depends(current_user)):', '    row = conn().execute("SELECT * FROM visits WHERE id = ? AND patient = ?", (vid, user["sub"])).fetchone()', '    if not row:', '        raise HTTPException(404)', '    return row'),
  'web/app.py': L('import os, sqlite3', 'from flask import Flask, abort', 'from flask_login import login_required, current_user', 'app = Flask(__name__)', 'app.config["SECRET_KEY"] = os.environ["FLASK_SECRET"]',
    '@app.route("/")', 'def index():', '    return "ok"',
    '@app.route("/rx/<int:rid>")', '@login_required', 'def rx(rid):', '    row = sqlite3.connect(os.environ["DB"]).execute("SELECT * FROM rx WHERE id=? AND owner=?", (rid, current_user.id)).fetchone()', '    if row is None:', '        abort(404)', '    return dict(zip(["id", "drug"], row))'),
};

// ── Ruling 1: Google sign-offs need owner-bound identities, and one carrier is one lineage ──────────────────────────
test('harness case "same admin, own new gmail": with no GOOGLE_OIDC_SIGNERS the Google sign-off is refused (409) and the critical stays counted', async () => {
  const root = clinic();
  await scanHttp(root);
  const ci = pick(await findingsOf(root), 'js/command-injection');
  assert.ok(ci, 'a command injection finding');
  assert.equal(ci.severity, 'critical');
  const critBefore = (await summaryOf(root)).openBySeverity.critical;
  assert.equal((await status(BOOT, ci.fingerprint, 'accepted_risk', RISK)).status, 200);
  const g = await googleStatus(ci.fingerprint, 'accepted_risk', RISK2, { sub: 'g-boot-alt', email: 'boot.admin.alt@gmail.com', name: 'Boot Alt' });
  assert.equal(g.status, 409, await g.clone().text());
  assert.match((await g.json()).error, /GOOGLE_OIDC_SIGNERS/);
  const f = await (await call('GET', `/api/security/findings/${ci.fingerprint}`)).json();
  assert.equal(f.reviewState, 'pending');
  assert.equal(f.counted, true);
  assert.equal((await summaryOf(root)).openBySeverity.critical, critBefore);
  // the panel says why
  const cfg = await (await call('GET', '/api/security/findings/google/config')).json();
  assert.equal(cfg.signOffs, false);
  assert.match(M.googleSignInLine(cfg), /bound to a named person/);
});

test('harness case "two gmails one carrier": unbound Google accounts are refused (409); the high secret stays counted and CI applies nothing', async () => {
  process.env.GOOGLE_OIDC_SIGNERS = 'g-ann-29=Ann Reviewer 29';
  try {
    const root = clinic();
    await scanHttp(root);
    const sec = pick(await findingsOf(root), 'js/hardcoded-secret');
    assert.ok(sec, 'a hardcoded secret finding');
    for (const [sub, email] of [['g-alt-A', 'a1.alt@gmail.com'], ['g-alt-B', 'a2.alt@gmail.com']]) {
      const r = await googleStatus(sec.fingerprint, 'false_positive', RISK, { sub, email });
      assert.equal(r.status, 409, await r.clone().text());
      assert.match((await r.json()).error, /not bound to a named person/);
    }
    const plain = cli(root, '--no-deps', '--fail-on', 'high');
    const { doc, file } = await exportFile(root);
    assert.equal(doc.body.entries.filter(e => e.kind === 'false-positive').length, 0);
    const c = cli(root, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', doc.publicKeyHex);
    assert.equal(c.status, 1, c.stdout + c.stderr);
    assert.equal(highOf(c.stdout), Number((plain.stdout.match(/high (\d+)/) || [])[1]), c.stdout);
  } finally { delete process.env.GOOGLE_OIDC_SIGNERS; }
});

test('a bound Google account is refused when its person carried the sign-off, is in the carrier\'s lineage, or is the other signer (409)', async () => {
  const dana = await mintOk('Dana Ortiz 29');
  const sam = await mintOk('Sam Patel 29', dana);      // Dana minted Sam's token: Dana is in Sam's lineage
  const lee = await mintOk('Lee Wong 29');
  process.env.GOOGLE_OIDC_SIGNERS = 'g-dana-29=Dana Ortiz 29; g-lee-29=Lee Wong 29';
  try {
    const root = clinic();
    await scanHttp(root);
    const all = await findingsOf(root);
    const ssrf = pick(all, 'js/ssrf'), ci = pick(all, 'js/command-injection');
    // Dana carries her own Google account
    const own = await googleStatus(ssrf.fingerprint, 'accepted_risk', RISK, { sub: 'g-dana-29', email: 'dana@clinic.example' }, dana);
    assert.equal(own.status, 409, await own.clone().text());
    assert.match((await own.json()).error, /Dana Ortiz 29.*carr/i);
    // Sam (minted by Dana) carries Dana's Google account
    const via = await googleStatus(ssrf.fingerprint, 'accepted_risk', RISK, { sub: 'g-dana-29', email: 'dana@clinic.example' }, sam);
    assert.equal(via.status, 409, await via.clone().text());
    assert.match((await via.json()).error, /lineage/);
    // Lee signs first locally, then Lee's own Google account (carried by Sam) tries to confirm
    assert.equal((await status(lee, ci.fingerprint, 'accepted_risk', RISK)).status, 200);
    const again = await googleStatus(ci.fingerprint, 'accepted_risk', RISK2, { sub: 'g-lee-29', email: 'lee@clinic.example' }, sam);
    assert.equal(again.status, 409, await again.clone().text());
    assert.match((await again.json()).error, /Lee Wong 29/);
    const f = await (await call('GET', `/api/security/findings/${ci.fingerprint}`)).json();
    assert.equal(f.reviewState, 'pending');
  } finally { delete process.env.GOOGLE_OIDC_SIGNERS; }
});

test('two subs bound to one person are one person (409); two people\'s subs carried by one admin are one lineage: counted, exported not independent, not applied in CI', async () => {
  const carl = await mintOk('Carl Carrier 29');
  process.env.GOOGLE_OIDC_SIGNERS = 'g-ann-a=Ann Reviewer 29;g-ann-b=Ann Reviewer 29;g-ben=Ben Reviewer 29';
  try {
    const root = clinic();
    await scanHttp(root);
    const all = await findingsOf(root);
    const ci = pick(all, 'js/command-injection'), sec = pick(all, 'js/hardcoded-secret');
    assert.equal((await googleStatus(sec.fingerprint, 'false_positive', RISK, { sub: 'g-ann-a', email: 'ann@clinic.example' }, carl)).status, 200);
    const same = await googleStatus(sec.fingerprint, 'false_positive', RISK2, { sub: 'g-ann-b', email: 'ann.other@clinic.example' }, carl);
    assert.equal(same.status, 409, await same.clone().text());
    assert.match((await same.json()).error, /same person/);
    // Ann and Ben are two people, but Carl carried both in: one lineage
    const r1 = await googleStatus(ci.fingerprint, 'accepted_risk', RISK, { sub: 'g-ann-a', email: 'ann@clinic.example' }, carl);
    assert.equal(r1.status, 200, await r1.clone().text());
    const r2 = await googleStatus(ci.fingerprint, 'accepted_risk', RISK2, { sub: 'g-ben', email: 'ben@clinic.example' }, carl);
    assert.equal(r2.status, 200, await r2.clone().text());
    const j = await r2.json();
    assert.equal(j.reviewState, 'one-lineage', JSON.stringify(j));
    assert.equal(j.counted, true);
    assert.match(j.lineageWhy, /Carl Carrier 29/);
    // the boot admin carried both in: one lineage too
    const ssrf = pick(all, 'js/ssrf');
    assert.equal((await googleStatus(ssrf.fingerprint, 'accepted_risk', RISK, { sub: 'g-ann-a', email: 'ann@clinic.example' })).status, 200);
    const b2 = await googleStatus(ssrf.fingerprint, 'accepted_risk', RISK2, { sub: 'g-ben', email: 'ben@clinic.example' });
    assert.equal((await b2.json()).reviewState, 'one-lineage');
    const { doc, file } = await exportFile(root);
    const e = doc.body.entries.find(x => x.ruleId === 'js/command-injection');
    assert.equal(e.independent, false, JSON.stringify(e));
    const c = cli(root, '--no-deps', '--fail-on', 'critical', '--approvals', file, '--approvals-key', doc.publicKeyHex);
    assert.equal(c.status, 1, c.stdout + c.stderr);
    assert.match(c.stdout, /approvals applied: 0/);
    assert.equal(critOf(c.stdout), 1, c.stdout);
  } finally { delete process.env.GOOGLE_OIDC_SIGNERS; }
});

test('positive control: two bound people, each carried by their own admin, confirm independently and CI applies it', async () => {
  const ca = await mintOk('Cara Carrier 29'), cb = await mintOk('Cody Carrier 29');
  process.env.GOOGLE_OIDC_SIGNERS = 'g-ann-p=Ann Reviewer 29p;g-ben-p=Ben Reviewer 29p';
  try {
    const root = clinic();
    await scanHttp(root);
    const ci = pick(await findingsOf(root), 'js/command-injection');
    assert.equal((await googleStatus(ci.fingerprint, 'accepted_risk', RISK, { sub: 'g-ann-p', email: 'ann@clinic.example' }, ca)).status, 200);
    const r2 = await googleStatus(ci.fingerprint, 'accepted_risk', RISK2, { sub: 'g-ben-p', email: 'ben@clinic.example' }, cb);
    const j = await r2.json();
    assert.equal(j.reviewState, 'confirmed', JSON.stringify(j));
    assert.equal(j.counted, false);
    assert.equal(j.statusGoogle?.person, 'Ann Reviewer 29p');
    const { doc, file } = await exportFile(root);
    const c = cli(root, '--no-deps', '--fail-on', 'critical', '--approvals', file, '--approvals-key', doc.publicKeyHex);
    assert.match(c.stdout, /approvals applied: 1/, c.stdout + c.stderr);
    assert.equal(critOf(c.stdout), 0, c.stdout);
    assert.equal(c.status, 0, c.stdout + c.stderr);
  } finally { delete process.env.GOOGLE_OIDC_SIGNERS; }
});

// ── Ruling 2: Python authorization ──────────────────────────────────────────────────────────────────────────────────
test('py-idor: FastAPI GET/DELETE charts/{cid} and Django p/<int:pk> behind gates, with no owner check, are 3 authz-unknown (high)', () => {
  const r = scanRepo(seed(PY_IDOR), OPTS);
  const az = inv(r).filter(e => e.state === 'authz-unknown');
  assert.equal(az.length, 3, dump(r));
  assert.deepEqual(az.map(e => `${e.method} ${e.path}`).sort(), ['ALL p/<int:pk>', 'DELETE /charts/{cid}', 'GET /charts/{cid}']);
  for (const e of az) assert.match(e.why, /not scoped to the caller/);
  assert.equal(r.entryResults.filter(x => x.ruleId === 'chandra/entry-authz-unknown' && x.severity === 'high').length, 3);
  const cov = r.coverage;
  const hip = hipaaForScan({ root: 'py-idor', findings: [], scanned: true, coverage: cov, confirmation: { by: 'Dana Ortiz', at: Date.now(), codeHash: cov.codeHash, inventoryHash: cov.inventoryHash, optionsHash: cov.optionsHash, entryCount: cov.auth.entryCount } });
  const row = hip.safeguards.find(s => s.id === '164.312(a)(1)');
  assert.notEqual(row.status, 'no-gaps-found', row.summary);
  assert.doesNotMatch(row.summary, /No gaps found/);
  assert.match(row.summary, /3 authz-unknown/);
  const p = cli(seed(PY_IDOR), '--no-deps', '--fail-on', 'high');
  assert.equal(p.status, 1, p.stdout + p.stderr);
});

test('py-clean stays at 0 findings and 0 uncleared entries; caller-scoped lookups and an ownership check that refuses are gated', () => {
  const r = scanRepo(seed(PY_CLEAN), OPTS);
  assert.equal(main(r).length, 0, JSON.stringify(main(r)));
  assert.equal(r.entryResults.length, 0, JSON.stringify(r.entryResults));
  assert.equal(inv(r).filter(e => e.state === 'gated').length, 3, dump(r));
  const own = scanRepo(seed({ 'app.py': L('import sqlite3', 'from flask import Flask, abort', 'from flask_login import login_required, current_user', 'app = Flask(__name__)',
    "@app.route('/rx/<int:rid>', methods=['DELETE'])", '@login_required', 'def rx(rid):', "    row = sqlite3.connect('c.db').execute('SELECT owner FROM rx WHERE id=?', (rid,)).fetchone()",
    '    if row is None or row[0] != current_user.id:', '        abort(403)', "    sqlite3.connect('c.db').execute('DELETE FROM rx WHERE id=?', (rid,))", "    return ''",
    "@app.route('/rx2/<int:rid>')", '@login_required', 'def rx2(rid):', "    return str(sqlite3.connect('c.db').execute('SELECT * FROM rx WHERE id=?', (rid,)).fetchone())") }), OPTS);
  const st = (p) => inv(own).find(e => e.path === p)?.state;
  assert.equal(st('/rx/<int:rid>'), 'gated', dump(own));
  assert.equal(st('/rx2/<int:rid>'), 'authz-unknown', dump(own));
  // a staff-only role gate is not authz-unknown (as in JavaScript)
  const role = scanRepo(seed({ 'dj/urls.py': L('from django.urls import path', 'from . import views', "urlpatterns = [path('p/<int:pk>', views.detail)]"),
    'dj/views.py': L('from django.contrib.admin.views.decorators import staff_member_required', 'from django.http import JsonResponse', 'from .models import Patient',
      '@staff_member_required', 'def detail(request, pk):', '    return JsonResponse(Patient.objects.filter(pk=pk).values().first())') }), OPTS);
  assert.equal(inv(role).find(e => e.path === 'p/<int:pk>')?.state, 'gated', dump(role));
});

// ── Ruling 3: CI exits ──────────────────────────────────────────────────────────────────────────────────────────────
test('--fail-on: "High" applies as high (exit 1); an unknown value, a missing value and a flag in its place exit 2', () => {
  const root = clinic();
  const up = cli(root, '--no-deps', '--fail-on', 'High');
  assert.equal(up.status, 1, up.stdout + up.stderr);
  const typo = cli(root, '--no-deps', '--fail-on', 'hihg');
  assert.equal(typo.status, 2, typo.stdout + typo.stderr);
  assert.match(typo.stderr, /--fail-on/);
  const none = cli(root, '--no-deps', '--fail-on');
  assert.equal(none.status, 2, none.stdout + none.stderr);
  assert.match(none.stderr, /--fail-on needs a value/);
  const flag = cli(root, '--fail-on', '--no-deps');
  assert.equal(flag.status, 2, flag.stdout + flag.stderr);
  const out = cli(root, '--no-deps', '--out');
  assert.equal(out.status, 2, out.stdout + out.stderr);
});

test('an exclude list that leaves no code file to analyse exits 2, even though package.json was read', () => {
  const root = seed({ 'package.json': PKG, 'src/app.js': APP, 'config/aws.js': "module.exports = { region: 'eu-west-1' };\n" });
  const c = cli(root, '--no-deps', '--exclude', 'src,config', '--fail-on', 'high');
  assert.equal(c.status, 2, c.stdout + c.stderr);
  assert.match(c.stderr, /no code file/);
  const partial = cli(root, '--no-deps', '--exclude', 'config', '--fail-on', 'high');
  assert.equal(partial.status, 1, partial.stdout + partial.stderr);
});

test('a decision the dashboard confirmed but CI will not apply (the shared local identity plus a Google signer) is named in CI and labelled on the dashboard', async () => {
  const cara = await mintOk('Cara Carrier 29n');
  process.env.GOOGLE_OIDC_SIGNERS = 'g-nia=Nia Reviewer 29';
  try {
    const root = clinic();
    await scanHttp(root);
    const ssrf = pick(await findingsOf(root), 'js/ssrf');
    assert.equal((await status(BOOT, ssrf.fingerprint, 'accepted_risk', RISK)).status, 200);   // the shared local identity
    const g = await googleStatus(ssrf.fingerprint, 'accepted_risk', RISK2, { sub: 'g-nia', email: 'nia@clinic.example' }, cara);
    assert.equal(g.status, 200, await g.clone().text());
    const j = await g.json();
    assert.equal(j.reviewState, 'confirmed', JSON.stringify(j));
    const { doc, file } = await exportFile(root);
    const after = await (await call('GET', `/api/security/findings/${ssrf.fingerprint}`)).json();
    assert.equal(after.ciApplies, false, JSON.stringify(after));
    assert.match(after.reviewLabel, /confirmed on dashboard; not applied in CI/);
    assert.match(M.reviewLabel(after), /confirmed on dashboard; not applied in CI/);
    const c = cli(root, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', doc.publicKeyHex);
    assert.match(c.stdout, /accepted-risk on js\/ssrf.*not applied/, c.stdout);
  } finally { delete process.env.GOOGLE_OIDC_SIGNERS; }
});

test('a decision made after the last export says "confirmed on dashboard; not applied in CI" until approvals are exported again', async () => {
  const root = clinic();
  await scanHttp(root);
  const all = await findingsOf(root);
  await exportFile(root);
  // a medium/low one needs one person; pick any non-serious finding, else skip the check
  const low = all.find(f => !['critical', 'high'].includes(f.originalSeverity) && f.present !== false && f.tier !== 'likely-safe');
  assert.ok(low, JSON.stringify(all.map(f => `${f.severity} ${f.ruleId}`)));
  assert.equal((await status(BOOT, low.fingerprint, 'accepted_risk', RISK)).status, 200);
  let f = await (await call('GET', `/api/security/findings/${low.fingerprint}`)).json();
  assert.equal(f.ciApplies, false);
  assert.match(f.reviewLabel, /not applied in CI until approvals are exported again/);
  await exportFile(root);
  f = await (await call('GET', `/api/security/findings/${low.fingerprint}`)).json();
  assert.equal(f.ciApplies, true);
});
