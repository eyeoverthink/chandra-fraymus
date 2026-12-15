// Round 28 (after gauntlet r28-sec). Controller rulings:
//  1. be honest about independence: on one install every named person descends from some admin lineage, so two
//     sign-offs whose minting chains share a named person, or that start at the boot token, are ONE sign-off ("same
//     administrator lineage — not independently verified"); a two-person requirement is then not met, and the status,
//     the inventory, the HIPAA rows and the signed CI export say so (CI clears nothing on it). The extension point for
//     real independence is Google sign-in (owner's choice): a verified Google ID token (RS256, iss, aud, exp/iat,
//     email_verified, a nonce the panel was issued) names a Google `sub`; two different subs are independent, and a
//     Google sign-off is independent of any local lineage. Tests use a local test issuer and keys; nothing is fetched;
//  2. Python access checks: FastAPI Depends/Security dependencies that verify, Flask login_required / flask_login /
//     before_request gates that refuse, Django login_required / permission mixins are gates under the "result must
//     gate" rules; an ungated Python route that touches data is a HIGH gap; a literal Flask SECRET_KEY is a secret;
//  3. bindings: every decision binds to the enclosing route's code hash (handler, helpers, middleware), never one line;
//     the approvals export records the repository's identity and the CLI refuses it for another repository (exit 2);
//     a scan that analysed 0 files exits 2.
// Round 29 (ruling 1) changed how a Google sign-off counts: its account must be bound to a named person
// (GOOGLE_OIDC_SIGNERS), and two Google sign-offs carried in by one admin are one lineage. These tests bind every sub
// they use, and carry each Google account in through a token of its own (test/security-r29.test.js covers the rules).
// Every fixture is my own text. Fake secrets are built when the file loads. Fixture repos are written under
// CHANDRA_DATA_DIR when set.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, cpSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as cryptoSign, randomBytes } from 'node:crypto';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { LOCAL_ORIGINS } from '../server/config.js';
migrateWorkspaces(db);
import { requireScopedApiAuth, installAccessRoutes } from '../server/mcp/auth.js';
import { listReceipts, getReceipt } from '../server/fleet/receipts.js';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';
import { installSecurityRoutes } from '../server/security/routes.js';
import * as G from '../server/security/google-oidc.js';
import * as M from '../client/src/panels/securityFindings.js';
import { appShellCsp } from '../server/static.js';

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r28-'));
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
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env } });
const RISK = 'the lab URL is checked against the lab allow-list at the egress proxy, rule 12';
const RISK2 = 'second review: egress proxy rule 12 checked against the deploy manifest';
const REASON = 'nightly partner export, network-restricted at the proxy per network diagram v3';
const REASON2 = 'agree: the proxy allow-list holds only the reporting box address';

// ── a local test issuer standing in for Google (no network) ─────────────────────────────────────────────────────────
const TEST_ISS = 'https://accounts.google.com';
const CLIENT_ID = ['r28', 'test', 'client'].join('-') + '.apps.example';
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rogue = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'r28-test-key';
const JWKS = { keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }] };
G.overrideGoogleOidcForTests({ jwks: JWKS });
after(() => G.overrideGoogleOidcForTests(null));
const prevGoogle = process.env.GOOGLE_OIDC_CLIENT_ID;
process.env.GOOGLE_OIDC_CLIENT_ID = CLIENT_ID;
after(() => { if (prevGoogle === undefined) delete process.env.GOOGLE_OIDC_CLIENT_ID; else process.env.GOOGLE_OIDC_CLIENT_ID = prevGoogle; });
const b64u = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
function idToken(claims = {}, { key = rsa.privateKey, kid = KID, alg = 'RS256' } = {}) {
  const t = Math.floor(Date.now() / 1000);
  const payload = { iss: TEST_ISS, aud: CLIENT_ID, sub: 'g-sub-1', email: 'reviewer.one@clinic.example', email_verified: true, name: 'Reviewer One', iat: t, exp: t + 600, ...claims };
  const head = b64u({ alg, kid, typ: 'JWT' }) + '.' + b64u(payload);
  if (alg === 'none') return head + '.';
  return head + '.' + cryptoSign('sha256', Buffer.from(head), key).toString('base64url');
}

// ── HTTP setup ──────────────────────────────────────────────────────────────────────────────────────────────────────
const BOOT = ['r28', 'boot', 'admin', 'token', 'only', 'for', 'this', 'test', 'file'].join('-');
const prevEnv = { token: process.env.MCP_ADMIN_TOKEN, user: process.env.MCP_ADMIN_USER };
process.env.MCP_ADMIN_TOKEN = BOOT; delete process.env.MCP_ADMIN_USER;
after(() => { if (prevEnv.token === undefined) delete process.env.MCP_ADMIN_TOKEN; else process.env.MCP_ADMIN_TOKEN = prevEnv.token; if (prevEnv.user !== undefined) process.env.MCP_ADMIN_USER = prevEnv.user; });
const TOKEN_NAME = 'sec-r28-test';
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
const scanHttp = async (root, token) => { const r = await call('POST', '/api/security/findings/scan', { token, body: { path: root } }); assert.equal(r.status, 201, await r.clone().text()); return r.json(); };
const findingsOf = async (root) => (await (await call('GET', `/api/security/findings?root=${encodeURIComponent(root)}`)).json()).findings;
const summaryOf = async (root) => (await (await call('GET', `/api/security/findings?root=${encodeURIComponent(root)}`)).json()).summary;
const status = (token, fp, st, note, extra = {}) => call('POST', `/api/security/findings/${fp}/status`, { token, body: { status: st, note, ...extra } });
const approve = (token, body) => call('POST', '/api/security/findings/public-entries/approve', { token, body });
const nonceFor = async (body, token) => { const r = await call('POST', '/api/security/findings/google/nonce', { body, token }); assert.equal(r.status, 201, await r.clone().text()); return (await r.json()).nonce; };
// round 29: every sub these tests sign with is bound to a person, and each is carried in by a token of its own
const SUB_PEOPLE = { 'g-sub-a': 'Ann Reviewer 28', 'g-sub-b': 'Ben Reviewer 28', 'g-sub-c': 'Cara Reviewer 28', 'g-first': 'Fay First 28', 'g-third': 'Tom Third 28', 'g-sub-x': 'Xan Reviewer 28', 'g-sub-y': 'Yu Reviewer 28', 'g-bind-1': 'Una Binder 28', 'g-bind-2': 'Duo Binder 28' };
const prevSigners = process.env.GOOGLE_OIDC_SIGNERS;
process.env.GOOGLE_OIDC_SIGNERS = Object.entries(SUB_PEOPLE).map(([sub, p]) => `${sub}=${p}`).join(';');
after(() => { if (prevSigners === undefined) delete process.env.GOOGLE_OIDC_SIGNERS; else process.env.GOOGLE_OIDC_SIGNERS = prevSigners; });
const carriers = new Map();
const carrierFor = async (sub) => { if (!carriers.has(sub)) carriers.set(sub, await mintOk(`Carrier of ${sub} 28`)); return carriers.get(sub); };
const googleStatus = async (fp, st, note, claims) => { const c = await carrierFor(claims.sub); const nonce = await nonceFor({ kind: 'status', fingerprint: fp, status: st }, c); return status(c, fp, st, note, { googleIdToken: idToken({ nonce, ...claims }), googleNonce: nonce }); };
const googleApprove = async (root, id, note, claims) => { const c = await carrierFor(claims.sub); const nonce = await nonceFor({ kind: 'public-entry', root, id }, c); return approve(c, { root, id, note, googleIdToken: idToken({ nonce, ...claims }), googleNonce: nonce }); };
const exportFile = async (root) => { const ex = await call('POST', '/api/security/findings/approvals/export', { body: { root } }); assert.equal(ex.status, 201, await ex.clone().text()); const doc = await ex.json(); const file = join(SCRATCH, `approvals-${n++}.json`); writeFileSync(file, JSON.stringify(doc)); return { doc, file }; };

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────────────────────────
const PKG = '{"name":"clinic","private":true,"dependencies":{"express":"4.19.2","jsonwebtoken":"9.0.2","better-sqlite3":"11.0.0"}}';
const DB = "const Database = require('better-sqlite3');\nmodule.exports = new Database(process.env.CLINIC_DB || 'clinic.db');\n";
const AUTH = L("const jwt = require('jsonwebtoken');",
  'function requireAuth(req, res, next) {',
  "  const h = String(req.headers.authorization || '');",
  "  if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'sign in' });",
  "  try { req.user = jwt.verify(h.slice(7), process.env.CLINIC_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).json({ error: 'sign in' }); }",
  '  return next();',
  '}',
  'module.exports = { requireAuth };');
const APP = L("const express = require('express');", "const db = require('./db');", "const { requireAuth } = require('./auth');",
  'const app = express();', 'app.use(express.json());',
  "app.get('/api/early-export', (req, res) => res.json(db.prepare('SELECT name, dob FROM patients').all()));",
  "app.use('/api', requireAuth);",
  "app.get('/api/search', (req, res) => {",
  "  const q = String(req.query.q || '');",
  "  res.json(db.prepare(\"SELECT id FROM patients WHERE name LIKE '%\" + q + \"%'\").all());",
  '});',
  "app.post('/api/fetch-lab', async (req, res) => { const r = await fetch(req.body.url); res.json(await r.json()); });",
  "app.put('/api/patients/:id', (req, res) => {",
  "  const p = db.prepare('SELECT * FROM patients WHERE id = ? AND clinic_id = ?').get(req.params.id, req.user.clinicId);",
  '  Object.assign(p, req.body);',
  "  db.prepare('UPDATE patients SET data = ? WHERE id = ?').run(JSON.stringify(p), p.id);",
  '  res.json(p);',
  '});',
  "app.listen(3000, '127.0.0.1');");
const DECL = JSON.stringify({ publicEntries: [{ method: 'GET', path: '/api/early-export', reason: 'Nightly partner export pulled by the reporting box; network-restricted at the proxy.' }] });
const clinic = () => seed({ 'package.json': PKG, 'db.js': DB, 'auth.js': AUTH, 'app.js': APP, '.chandra-security.json': DECL });
const declId = async (root) => (await (await call('GET', `/api/security/findings/inventory?root=${encodeURIComponent(root)}&page=1&pageSize=50`)).json()).publicEntries[0].id;

// ── Ruling 1: honest independence ───────────────────────────────────────────────────────────────────────────────────
test('A, S1 and the boot-made people are one administrator lineage: "not independently verified", still counted, nothing cleared in CI', async () => {
  const dana = await mintOk('Dana Ortiz 28'); const sam = await mintOk('Sam Patel 28');
  const lee = await mintOk('Lee Wong 28', dana); const kim = await mintOk('Kim Novak 28', dana);
  const zed = await mintOk('Zed Quinn 28'); const yan = await mintOk('Yan Ruiz 28');
  const root = clinic();
  await scanHttp(root, dana);
  const id = await declId(root);
  // A: Dana's two new people approve the declared export
  assert.equal((await approve(lee, { root, id, note: REASON })).status, 201);
  const a2 = await approve(kim, { root, id, note: REASON2 });
  assert.equal(a2.status, 201, await a2.clone().text());
  const a2j = await a2.json();
  assert.equal(a2j.approved, false, JSON.stringify(a2j));
  assert.equal(a2j.oneLineage, true);
  assert.match(a2j.lineageLabel, /same administrator lineage — not independently verified/);
  assert.match(M.declarationLine(a2j), /not independently verified/);
  const all = await findingsOf(root);
  const by = (rule, line) => all.find(f => f.ruleId === rule && (line == null || f.line === line));
  const highBefore = (await summaryOf(root)).openBySeverity.high;
  // S1: the same two on a high SSRF
  const ssrf = by('js/ssrf');
  assert.equal((await status(lee, ssrf.fingerprint, 'accepted_risk', RISK)).status, 200);
  const s1 = await status(kim, ssrf.fingerprint, 'accepted_risk', RISK2);
  assert.equal(s1.status, 200, await s1.clone().text());
  const s1j = await s1.json();
  assert.equal(s1j.reviewState, 'one-lineage', JSON.stringify(s1j));
  assert.match(s1j.reviewLabel, /same administrator lineage — not independently verified/);
  assert.equal(s1j.counted, true);
  // the two boot-made personas on the mass assignment, and the two boot-made admins on the SQLi
  const mass = by('express/missing-auth', 13), sqli = by('js/sql-injection');
  for (const [a, b, f] of [[zed, yan, mass], [dana, sam, sqli]]) {
    assert.equal((await status(a, f.fingerprint, 'accepted_risk', RISK)).status, 200);
    const r = await status(b, f.fingerprint, 'accepted_risk', RISK2);
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal((await r.json()).reviewState, 'one-lineage');
  }
  // the direct chain (Dana minted Lee) is still refused
  const ex0 = by('express/missing-auth', 6);
  assert.equal((await status(dana, ex0.fingerprint, 'accepted_risk', RISK)).status, 200);
  assert.equal((await status(lee, ex0.fingerprint, 'accepted_risk', RISK2)).status, 409);
  assert.equal((await summaryOf(root)).openBySeverity.high, highBefore, 'nothing left the count');
  // the inventory and the HIPAA rows say so
  const page = await (await call('GET', `/api/security/findings/inventory?root=${encodeURIComponent(root)}&page=1&pageSize=50`)).json();
  assert.equal(page.publicEntries[0].approved, false);
  assert.match(page.publicEntries[0].lineageLabel, /not independently verified/);
  const hip = await (await call('GET', `/api/security/hipaa?root=${encodeURIComponent(root)}`)).json();
  assert.match(JSON.stringify(hip.safeguards.find(s => s.id === '164.312(a)(1)')), /not independently verified/);
  // the signed export says so and CI clears nothing
  const { doc, file } = await exportFile(root);
  const ents = doc.body.entries.filter(e => e.kind !== 'inventory-confirmation');
  assert.ok(ents.length >= 4, JSON.stringify(doc.body.entries));
  for (const e of ents) { assert.equal(e.independent, false, JSON.stringify(e)); assert.match(e.lineage, /not independently verified/); }
  const plain = cli(root, '--no-deps', '--fail-on', 'high');
  const withA = cli(root, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', doc.publicKeyHex);
  assert.equal(withA.status, 1, withA.stdout + withA.stderr);
  assert.match(withA.stdout, /approvals applied: 0/);
  assert.match(withA.stdout, /not independently verified/);
  const highOf = (s) => Number((s.match(/after approvals: critical \d+ {2}\| {2}high (\d+)/) || [])[1]);
  assert.equal(highOf(withA.stdout), Number((plain.stdout.match(/high (\d+)/) || [])[1]), withA.stdout);
});

test('two Google-verified signers (different subs) are independent: the accepted risk is confirmed, exported independent and cleared in CI', async () => {
  const root = clinic();
  await scanHttp(root);
  const ssrf = (await findingsOf(root)).find(f => f.ruleId === 'js/ssrf');
  const r1 = await googleStatus(ssrf.fingerprint, 'accepted_risk', RISK, { sub: 'g-sub-a', email: 'ann.reviewer@clinic.example', name: 'Ann Reviewer' });
  assert.equal(r1.status, 200, await r1.clone().text());
  const r2 = await googleStatus(ssrf.fingerprint, 'accepted_risk', RISK2, { sub: 'g-sub-b', email: 'ben.reviewer@clinic.example', name: 'Ben Reviewer' });
  assert.equal(r2.status, 200, await r2.clone().text());
  const j = await r2.json();
  assert.equal(j.reviewState, 'confirmed', JSON.stringify(j));
  assert.equal(j.counted, false);
  assert.equal(j.confirmedGoogle?.sub, 'g-sub-b');
  assert.equal(j.confirmedGoogle?.email, 'ben.reviewer@clinic.example');
  // the admin_audit receipt records the Google sub and email
  let rec = null;
  for (let i = 0; i < 50 && !rec; i++) { rec = listReceipts({ kind: 'admin_audit', limit: 10 }).map(x => getReceipt(x.id)).find(x => /g-sub-b/.test(JSON.stringify(x))); if (!rec) await new Promise(r => setTimeout(r, 20)); }
  assert.ok(rec, 'a receipt names the Google sub');
  assert.match(JSON.stringify(rec), /ben\.reviewer@clinic\.example/);
  // a local admin plus a Google signer is independent too (public entry)
  const id = await declId(root);
  const dana = await mintOk('Dana Ortiz 28b');
  assert.equal((await approve(dana, { root, id, note: REASON })).status, 201);
  const g = await googleApprove(root, id, REASON2, { sub: 'g-sub-c', email: 'cara.reviewer@clinic.example', name: 'Cara Reviewer' });
  assert.equal(g.status, 201, await g.clone().text());
  assert.equal((await g.json()).approved, true);
  const { doc, file } = await exportFile(root);
  const ar = doc.body.entries.find(e => e.kind === 'accepted-risk');
  assert.equal(ar.independent, true, JSON.stringify(ar));
  assert.deepEqual(ar.google?.map(x => x.sub), ['g-sub-a', 'g-sub-b']);
  const pe = doc.body.entries.find(e => e.kind === 'public-entry');
  assert.equal(pe.independent, true);
  const c = cli(root, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', doc.publicKeyHex);
  assert.match(c.stdout, /approvals applied: 2/, c.stdout + c.stderr);
});

test('a Google signer first and a local admin second are independent; a one-lineage pair is confirmed by a later Google signer', async () => {
  const root = clinic();
  await scanHttp(root);
  const all = await findingsOf(root);
  const ssrf = all.find(f => f.ruleId === 'js/ssrf'), sqli = all.find(f => f.ruleId === 'js/sql-injection');
  const dana = await mintOk('Dana Ortiz 28c'); const sam = await mintOk('Sam Patel 28c');
  assert.equal((await googleStatus(ssrf.fingerprint, 'accepted_risk', RISK, { sub: 'g-first', email: 'first@clinic.example' })).status, 200);
  const r = await status(dana, ssrf.fingerprint, 'accepted_risk', RISK2);
  assert.equal((await r.json()).reviewState, 'confirmed');
  assert.equal((await status(dana, sqli.fingerprint, 'accepted_risk', RISK)).status, 200);
  assert.equal((await (await status(sam, sqli.fingerprint, 'accepted_risk', RISK2)).json()).reviewState, 'one-lineage');
  const g = await googleStatus(sqli.fingerprint, 'accepted_risk', RISK2, { sub: 'g-third', email: 'third@clinic.example' });
  const gj = await g.json();
  assert.equal(gj.reviewState, 'confirmed', JSON.stringify(gj));
  assert.equal(gj.counted, false);
});

test('Google sign-offs refuse the same sub twice, a wrong aud, an expired token, an unverified email, a bad signature, alg none and a replayed nonce', async () => {
  const root = clinic();
  await scanHttp(root);
  const f = (await findingsOf(root)).find(x => x.ruleId === 'js/sql-injection');
  assert.equal((await googleStatus(f.fingerprint, 'accepted_risk', RISK, { sub: 'g-sub-x', email: 'xan@clinic.example' })).status, 200);
  const same = await googleStatus(f.fingerprint, 'accepted_risk', RISK2, { sub: 'g-sub-x', email: 'xan.other@clinic.example', name: 'Someone Else' });
  assert.equal(same.status, 409, await same.clone().text());
  const t = Math.floor(Date.now() / 1000);
  const bad = async (claims, opt, label) => {
    const nonce = await nonceFor({ kind: 'status', fingerprint: f.fingerprint, status: 'accepted_risk' });
    const r = await status(BOOT, f.fingerprint, 'accepted_risk', RISK2, { googleIdToken: idToken({ nonce, sub: 'g-sub-y', ...claims }, opt), googleNonce: nonce });
    assert.equal(r.status, 401, `${label}: ${r.status} ${await r.text()}`);
  };
  await bad({ aud: 'someone-else.apps.example' }, {}, 'wrong aud');
  await bad({ iat: t - 4000, exp: t - 3000 }, {}, 'expired');
  await bad({ email_verified: false }, {}, 'unverified email');
  await bad({}, { key: rogue.privateKey }, 'bad signature');
  await bad({}, { alg: 'none' }, 'alg none');
  await bad({ iss: 'https://evil.example' }, {}, 'wrong issuer');
  // a nonce for another finding, and a nonce used twice
  const other = (await findingsOf(root)).find(x => x.ruleId === 'js/ssrf');
  const wrongNonce = await nonceFor({ kind: 'status', fingerprint: other.fingerprint, status: 'accepted_risk' });
  assert.equal((await status(BOOT, f.fingerprint, 'accepted_risk', RISK2, { googleIdToken: idToken({ nonce: wrongNonce, sub: 'g-sub-y' }), googleNonce: wrongNonce })).status, 401);
  const nonce = await nonceFor({ kind: 'status', fingerprint: f.fingerprint, status: 'accepted_risk' });
  const tok = idToken({ nonce, sub: 'g-sub-y', email: 'yu@clinic.example' });
  const ok = await status(BOOT, f.fingerprint, 'accepted_risk', RISK2, { googleIdToken: tok, googleNonce: nonce });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal((await ok.json()).reviewState, 'confirmed');
  const g = (await findingsOf(root)).find(x => x.ruleId === 'js/ssrf');
  const replay = await status(BOOT, g.fingerprint, 'accepted_risk', RISK, { googleIdToken: tok, googleNonce: nonce });
  assert.equal(replay.status, 401, 'a replayed nonce');
});

test('Google config: unavailable without a client id (and the panel says so); domain and email allow-lists; the verifier alone', async () => {
  const saved = process.env.GOOGLE_OIDC_CLIENT_ID;
  delete process.env.GOOGLE_OIDC_CLIENT_ID;
  const cfg = await (await call('GET', '/api/security/findings/google/config')).json();
  assert.equal(cfg.available, false);
  assert.match(M.googleSignInLine(cfg), /Google sign-in is not set up/);
  const r = await call('POST', '/api/security/findings/google/nonce', { body: { kind: 'status', fingerprint: 'x', status: 'accepted_risk' } });
  assert.equal(r.status, 409);
  process.env.GOOGLE_OIDC_CLIENT_ID = saved;
  const cfg2 = await (await call('GET', '/api/security/findings/google/config')).json();
  assert.equal(cfg2.available, true);
  assert.equal(cfg2.clientId, CLIENT_ID);
  const v = (claims, o = {}) => G.verifyGoogleIdToken(idToken({ nonce: 'n1', ...claims }), { clientId: CLIENT_ID, nonce: 'n1', jwks: JWKS, ...o });
  assert.equal(v({}).ok, true);
  assert.equal(v({ iss: 'accounts.google.com' }).ok, true);
  assert.equal(v({ nonce: 'n2' }).ok, false);
  assert.equal(v({ hd: 'other.example' }, { allowedDomains: ['clinic.example'] }).ok, false);
  assert.equal(v({ hd: 'clinic.example' }, { allowedDomains: ['clinic.example'] }).ok, true);
  assert.equal(v({ email: 'a@clinic.example' }, { allowedEmails: ['b@clinic.example'] }).ok, false);
  assert.equal(v({ iat: Math.floor(Date.now() / 1000) + 3600 }).ok, false, 'issued in the future');
  // keys: Cache-Control max-age is honoured, and nothing is fetched while a test override is set
  let fetched = 0;
  const fake = async () => { fetched++; return { ok: true, headers: { get: (h) => (h.toLowerCase() === 'cache-control' ? 'public, max-age=100' : null) }, json: async () => JWKS }; };
  const cache = G.makeJwksCache({ fetchImpl: fake, url: 'https://keys.invalid/certs' });
  await cache.get(1_000); await cache.get(50_000);
  assert.equal(fetched, 1);
  await cache.get(200_000);
  assert.equal(fetched, 2);
  const csp = appShellCsp();
  assert.match(csp, /script-src 'self' https:\/\/accounts\.google\.com\/gsi\/client/);
  assert.match(csp, /frame-src 'self' https:\/\/accounts\.google\.com\/gsi\//);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-(inline|eval)'/);
});

// ── Ruling 2: Python access checks ──────────────────────────────────────────────────────────────────────────────────
const SOLO_FASTAPI = L('import sqlite3', 'from fastapi import FastAPI', 'app = FastAPI()', '', "@app.get('/patients/export')", 'def export():', "    return sqlite3.connect('clinic.db').execute('SELECT name, dob, diagnosis FROM patients').fetchall()");
const DEPS = L('import jwt, os', 'from fastapi import Header, HTTPException', "def current_user(authorization: str = Header(...)):", '    try:', "        return jwt.decode(authorization.removeprefix('Bearer '), os.environ['KEY'], algorithms=['HS256'])", '    except Exception:', '        raise HTTPException(status_code=401)');
const API = L('import sqlite3', 'from fastapi import FastAPI, Depends', 'from .deps import current_user', 'app = FastAPI()',
  ...[0, 1, 2, 3].flatMap(i => [`@app.get('/v1/things${i}/{tid}')`, `def thing${i}(tid: int, user=Depends(current_user)):`, "    return sqlite3.connect('a.db').execute('SELECT id FROM things WHERE id = ? AND owner_id = ?', (tid, user['id'])).fetchone()"]));
const FLASK_OK = L('import os, sqlite3', 'from flask import Flask, jsonify, abort', 'from flask_login import login_required, current_user', 'app = Flask(__name__)', "app.config['SECRET_KEY'] = os.environ['SECRET_KEY']",
  "@app.route('/healthz')", 'def health():', '    return jsonify(ok=True)',
  ...[0, 1, 2].flatMap(i => [`@app.route('/api/items${i}/<int:item_id>')`, '@login_required', `def item${i}(item_id):`, "    row = sqlite3.connect('a.db').execute('SELECT id FROM items WHERE id = ? AND owner_id = ?', (item_id, current_user.id)).fetchone()", '    if not row:', '        abort(404)', '    return jsonify(id=row[0])']));
const cleanPy = () => seed({ 'api/__init__.py': '', 'api/deps.py': DEPS, 'api/main.py': API, 'svc/app.py': FLASK_OK });

test('solo FastAPI PHI export with no dependency is a high gap: --fail-on high exits 1', () => {
  const root = seed({ 'main.py': SOLO_FASTAPI });
  const r = scanRepo(root, OPTS);
  const e = inv(r).find(x => x.path === '/patients/export');
  assert.equal(e?.state, 'gap', dump(r));
  assert.ok(main(r).some(f => f.ruleId === 'py/missing-auth' && f.severity === 'high' && f.line === 5), JSON.stringify(main(r)));
  const p = cli(root, '--no-deps', '--fail-on', 'high');
  assert.equal(p.status, 1, p.stdout + p.stderr);
});

test('a clean FastAPI + Flask app: every data route gated, /healthz public, 0 SARIF results; with a confirmation it reaches "no gaps found"', () => {
  const root = cleanPy();
  const r = scanRepo(root, OPTS);
  const states = inv(r).filter(e => e.file.endsWith('.py')).map(e => `${e.state} ${e.path}`);
  assert.equal(states.filter(s => s.startsWith('gated')).length, 7, dump(r));
  assert.ok(states.includes('public /healthz'), dump(r));
  assert.equal(r.sarif.runs[0].results.length, 0, JSON.stringify(r.sarif.runs[0].results.map(x => x.message.text)));
  const out = join(SCRATCH, `clean-py-${n++}.sarif`);
  const p = cli(root, '--no-deps', '--fail-on', 'low', '--out', out);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  const cov = r.coverage;
  const hip = hipaaForScan({ root, findings: [], scanned: true, coverage: cov, confirmation: { by: 'Dana Ortiz', at: Date.now(), codeHash: cov.codeHash, inventoryHash: cov.inventoryHash, optionsHash: cov.optionsHash, entryCount: cov.auth.entryCount } });
  assert.equal(hip.safeguards.find(s => s.id === '164.312(a)(1)').status, 'no-gaps-found', hip.safeguards.find(s => s.id === '164.312(a)(1)').summary);
});

test('FastAPI dependencies must verify and refuse: a never-raising dependency, verify_signature False and a bare OAuth2PasswordBearer are not gates; a decode that gates and HTTPBearer with a check are', () => {
  const route = (dep, name = 'r') => L(`@app.get('/${name}')`, `def ${name}(user=Depends(${dep})):`, "    return sqlite3.connect('a.db').execute('SELECT * FROM patients').fetchall()");
  const root = seed({ 'app.py': L('import sqlite3, jwt, os', 'from fastapi import FastAPI, Depends, HTTPException', 'from fastapi.security import OAuth2PasswordBearer, HTTPBearer', 'app = FastAPI()',
    "oauth2_scheme = OAuth2PasswordBearer(tokenUrl='token')", 'bearer = HTTPBearer()',
    'def fake_user(token: str = Depends(oauth2_scheme)):', "    return {'id': 1}",
    'def nosig_user(token: str = Depends(oauth2_scheme)):', "    try:", "        return jwt.decode(token, options={'verify_signature': False})", '    except Exception:', '        raise HTTPException(status_code=401)',
    'def good_user(token: str = Depends(oauth2_scheme)):', '    try:', "        return jwt.decode(token, os.environ['KEY'], algorithms=['HS256'])", '    except jwt.PyJWTError:', "        raise HTTPException(status_code=401, detail='bad token')",
    'def bearer_user(cred = Depends(bearer)):', "    if cred.credentials != os.environ['SERVICE_TOKEN']:", '        raise HTTPException(status_code=403)', '    return cred',
    route('fake_user', 'fake'), route('nosig_user', 'nosig'), route('oauth2_scheme', 'bare'), route('good_user', 'good'), route('bearer_user', 'bear')) });
  const r = scanRepo(root, OPTS);
  const st = (p) => inv(r).find(e => e.path === p)?.state;
  assert.equal(st('/fake'), 'gap', dump(r));
  assert.equal(st('/nosig'), 'gap', dump(r));
  assert.equal(st('/bare'), 'gap', dump(r));
  assert.equal(st('/good'), 'gated', dump(r));
  assert.equal(st('/bear'), 'gated', dump(r));
  assert.equal(main(r).filter(f => f.ruleId === 'py/missing-auth').length, 3, JSON.stringify(main(r)));
});

test('Flask: before_request that refuses gates; one that does not is no gate; a custom decorator must refuse; a literal SECRET_KEY is a secret', () => {
  const KEY = ['Tw', 'Xp', 'HW8iQCeIIDPWttr6', 'TD3JTNl94UB0'].join('');
  const gated = seed({ 'app.py': L('import sqlite3', 'from flask import Flask, session, abort', 'app = Flask(__name__)', `app.config['SECRET_KEY'] = '${KEY}'`,
    '@app.before_request', 'def require_login():', "    if not session.get('staff_id'):", '        abort(401)',
    "@app.route('/notes')", 'def notes():', "    return str(sqlite3.connect('c.db').execute('SELECT * FROM notes').fetchall())") });
  const r = scanRepo(gated, OPTS);
  assert.equal(inv(r).find(e => e.path === '/notes')?.state, 'gated', dump(r));
  assert.ok(main(r).some(f => /hardcoded-secret$/.test(f.ruleId) && f.line === 4 && f.severity === 'high'), JSON.stringify(main(r)));
  const open = seed({ 'app.py': L('import sqlite3, logging', 'from flask import Flask, request', 'app = Flask(__name__)', "app.secret_key = 'dev-only-not-for-production'",
    '@app.before_request', 'def log_it():', '    logging.info(request.path)',
    'def token_required(f):', '    def wrap(*a, **k):', '        logging.info("token seen")', '        return f(*a, **k)', '    return wrap',
    "@app.route('/notes')", 'def notes():', "    return str(sqlite3.connect('c.db').execute('SELECT * FROM notes').fetchall())",
    "@app.route('/staff')", '@token_required', 'def staff():', "    return str(sqlite3.connect('c.db').execute('SELECT * FROM staff').fetchall())") });
  const r2 = scanRepo(open, OPTS);
  assert.equal(inv(r2).find(e => e.path === '/notes')?.state, 'gap', dump(r2));
  assert.equal(inv(r2).find(e => e.path === '/staff')?.state, 'gap', dump(r2));
  assert.ok(main(r2).some(f => /hardcoded-secret$/.test(f.ruleId) && f.line === 4), JSON.stringify(main(r2)));
  const env = seed({ 'app.py': L('import os', 'from flask import Flask', 'app = Flask(__name__)', "app.secret_key = os.environ['SECRET_KEY']", "app.config.update(SECRET_KEY=os.environ.get('SECRET_KEY'))") });
  assert.equal(main(scanRepo(env, OPTS)).filter(f => /secret/.test(f.ruleId)).length, 0);
  const custom = seed({ 'app.py': L('import sqlite3', 'from functools import wraps', 'from flask import Flask, request, abort', 'app = Flask(__name__)',
    'def token_required(f):', '    @wraps(f)', '    def wrap(*a, **k):', "        if request.headers.get('X-Token') != app.config['API_TOKEN']:", '            abort(401)', '        return f(*a, **k)', '    return wrap',
    "@app.route('/staff')", '@token_required', 'def staff():', "    return str(sqlite3.connect('c.db').execute('SELECT * FROM staff').fetchall())") });
  assert.equal(inv(scanRepo(custom, OPTS)).find(e => e.path === '/staff')?.state, 'gated');
});

test('Django: login_required and LoginRequiredMixin views are gated; a plain view that reads a model is a high gap', () => {
  const root = seed({
    'clinic/urls.py': L('from django.urls import path', 'from . import views', 'urlpatterns = [', "    path('patients/', views.patients),", "    path('staff/', views.StaffList.as_view()),", "    path('export/', views.export),", ']'),
    'clinic/views.py': L('from django.contrib.auth.decorators import login_required', 'from django.contrib.auth.mixins import LoginRequiredMixin', 'from django.views.generic import ListView', 'from django.http import JsonResponse', 'from .models import Patient, Staff',
      '@login_required', 'def patients(request):', "    return JsonResponse(list(Patient.objects.filter(clinic=request.user.clinic).values('id')), safe=False)",
      'class StaffList(LoginRequiredMixin, ListView):', '    model = Staff',
      'def export(request):', "    return JsonResponse(list(Patient.objects.values('name', 'dob')), safe=False)"),
  });
  const r = scanRepo(root, OPTS);
  const st = (p) => inv(r).find(e => e.path === p)?.state;
  assert.equal(st('patients/'), 'gated', dump(r));
  assert.equal(st('staff/'), 'gated', dump(r));
  assert.equal(st('export/'), 'gap', dump(r));
  assert.ok(main(r).some(f => f.ruleId === 'py/missing-auth' && f.severity === 'high'), JSON.stringify(main(r)));
});

// ── Ruling 3: bindings ──────────────────────────────────────────────────────────────────────────────────────────────
test('CI-3: a decision on a finding below the route line binds to the route: editing another line of the handler counts it again (exit 1)', async () => {
  const root = clinic();
  await scanHttp(root);
  const all = await findingsOf(root);
  const sqli = all.find(f => f.ruleId === 'js/sql-injection');
  assert.equal(sqli.line, 10);
  for (const [fpRule, line] of [['js/sql-injection'], ['js/ssrf'], ['express/missing-auth', 13], ['express/missing-auth', 6]]) {
    const f = all.find(x => x.ruleId === fpRule && (line == null || x.line === line));
    assert.equal((await googleStatus(f.fingerprint, 'accepted_risk', RISK, { sub: 'g-bind-1', email: 'one@clinic.example' })).status, 200);
    assert.equal((await googleStatus(f.fingerprint, 'accepted_risk', RISK2, { sub: 'g-bind-2', email: 'two@clinic.example' })).status, 200);
  }
  const { doc, file } = await exportFile(root);
  const e = doc.body.entries.find(x => x.ruleId === 'js/sql-injection');
  assert.notEqual(e.codeHash, e.key, 'bound to the route, not the line');
  const ok = cli(root, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', doc.publicKeyHex);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  writeFileSync(join(root, 'app.js'), APP.replace("const q = String(req.query.q || '');", 'const q = req.query.q;'));
  const c3 = cli(root, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', doc.publicKeyHex);
  assert.equal(c3.status, 1, c3.stdout + c3.stderr);
  assert.match(c3.stdout, /code changed since approval: 1/);
  // CI-4: the same file on a copy of the repository elsewhere is refused
  const fork = join(SCRATCH, `fork-${n++}`);
  cpSync(root, fork, { recursive: true });
  const c4 = cli(fork, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', doc.publicKeyHex);
  assert.equal(c4.status, 2, c4.stdout + c4.stderr);
  assert.match(c4.stderr, /different repository/);
});

test('a decision on a finding outside any route binds to its enclosing function, not the line', () => {
  const r1 = scanRepo(seed({ 'package.json': PKG, 'lib/hash.js': L("const crypto = require('crypto');", 'function digest(s) {', '  const x = String(s);', "  return crypto.createHash('md5').update(x).digest('hex');", '}', 'module.exports = { digest };') }), OPTS);
  const r2 = scanRepo(seed({ 'package.json': PKG, 'lib/hash.js': L("const crypto = require('crypto');", 'function digest(s) {', '  const x = s;', "  return crypto.createHash('md5').update(x).digest('hex');", '}', 'module.exports = { digest };') }), OPTS);
  const f1 = r1.findings.find(f => f.ruleId === 'js/weak-hash'), f2 = r2.findings.find(f => f.ruleId === 'js/weak-hash');
  assert.ok(f1?.bind && f2?.bind, JSON.stringify(r1.findings));
  assert.notEqual(f1.bind, f2.bind);
});

test('a git repository is identified by its remote and root commit: a clone elsewhere is accepted, another remote is refused', async () => {
  const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
  if (git(SCRATCH, '--version').status !== 0) return;
  const root = clinic();
  git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
  git(root, 'remote', 'add', 'origin', 'git@github.com:clinic-example/portal.git');
  await scanHttp(root);
  const { doc, file } = await exportFile(root);
  assert.equal(doc.body.repo?.git?.remote, 'github.com/clinic-example/portal');
  assert.ok(doc.body.repo?.git?.rootCommits?.length);
  const clone = join(SCRATCH, `clone-${n++}`);
  cpSync(root, clone, { recursive: true });
  git(clone, 'remote', 'set-url', 'origin', 'https://github.com/clinic-example/portal');
  const ok = cli(clone, '--no-deps', '--approvals', file, '--approvals-key', doc.publicKeyHex);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  git(clone, 'remote', 'set-url', 'origin', 'https://github.com/someone-else/portal');
  const no = cli(clone, '--no-deps', '--approvals', file, '--approvals-key', doc.publicKeyHex);
  assert.equal(no.status, 2, no.stdout + no.stderr);
});

test('a scan that analysed 0 files exits 2 ("nothing was scanned"), whatever --fail-on is', () => {
  const empty = join(SCRATCH, `empty-${n++}`); mkdirSync(empty);
  for (const args of [[], ['--fail-on', 'high'], ['--fail-on', 'low']]) {
    const p = cli(empty, '--no-deps', ...args);
    assert.equal(p.status, 2, `${args}: ${p.stdout} ${p.stderr}`);
    assert.match(p.stderr, /nothing was scanned/);
  }
  const docs = seed({ 'README.md': '# notes\n' });
  assert.equal(cli(docs, '--no-deps').status, 2);
});
