// Gauntlet r11 D6: scan findings a non-engineer can triage. Findings from security.scan are stored by a stable
// fingerprint (rule + file + code, not line), carry a plain-language explanation, and move between open / accepted
// risk / fixed / false positive. Every status change records who made it; over HTTP it is an admin write, so it needs
// the admin scope or Chandra's paired page, and it leaves a chained signed admin_audit receipt.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { LOCAL_ORIGINS } from '../server/config.js';
migrateWorkspaces(db);
import { createToken, requireScopedApiAuth } from '../server/mcp/auth.js';
import { uiCookieValue, UI_COOKIE, UI_HEADER, uiHeaderToken } from '../server/local-operator.js';
import { listReceipts, getReceipt, verifyChain } from '../server/fleet/receipts.js';
import { RULES } from '../server/security/rules.js';
import { scanRepo } from '../server/security/scan.js';
import * as F from '../server/security/findings.js';
import { installSecurityRoutes } from '../server/security/routes.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-findings-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function seedRepo(name, files) {
  const root = join(SCRATCH, name);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}
const VULN = {
  'app.js': [
    "const express = require('express'); const app = express();",
    "app.get('/user', auth, (req, res) => { db.query(`SELECT * FROM users WHERE id = ${req.query.id}`); });",
    "app.get('/go', auth, (req, res) => { res.redirect(req.query.next); });",
    '',
  ].join('\n'),
};

// ── over HTTP, through the real /api auth gate ───────────────────────────────────────────────────────────────────
const TOKEN_NAME = 'sec-findings-test';
after(() => db.prepare('DELETE FROM access_tokens WHERE name = ?').run(TOKEN_NAME));
const admin = createToken('f-admin', TOKEN_NAME, ['admin']);
const runner = createToken('f-runner', TOKEN_NAME, ['read', 'run']);
const app = express();
app.use('/api', requireScopedApiAuth());
app.use(express.json());
installSecurityRoutes(app);
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
after(() => { server.closeAllConnections?.(); server.close(); });
const base = `http://127.0.0.1:${server.address().port}`;
LOCAL_ORIGINS.add(base);
after(() => LOCAL_ORIGINS.delete(base));
const call = (method, path, { headers = {}, body, token } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token.token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const page = () => ({ 'sec-fetch-site': 'same-origin', origin: [...LOCAL_ORIGINS][0], cookie: `${UI_COOKIE}=${uiCookieValue()}`, [UI_HEADER]: uiHeaderToken() });
async function newestAudit(afterId) {
  for (let i = 0; i < 50; i++) {
    const [top] = listReceipts({ kind: 'admin_audit', limit: 1 });
    if (top && top.id !== afterId) return getReceipt(top.id);
    await new Promise(r => setTimeout(r, 20));
  }
  return null;
}

test('every scanner rule has a plain-language explanation: what it means, what could happen, what to do', () => {
  for (const r of RULES) {
    const p = F.PLAIN[r.id];
    assert.ok(p, `${r.id} has no plain explanation`);
    for (const k of ['what', 'risk', 'fix']) assert.ok(typeof p[k] === 'string' && p[k].length >= 25, `${r.id}.${k}`);
    assert.ok(!/\bCWE\b|taint|sink/i.test(p.what + p.risk), `${r.id}: plain text avoids scanner jargon`);
  }
});

test('a scan is stored by fingerprint; triage survives a rescan; a "fixed" finding seen again reopens; a gone one is marked', () => {
  const root = seedRepo('store', VULN);
  const r1 = F.recordScan(root, scanRepo(root, { deps: false }), { by: 'tester', via: 'test' });
  assert.equal(r1.findings, 2);
  let list = F.listScanFindings({ root });
  assert.equal(list.length, 2);
  const sql = list.find(f => f.ruleId === 'js/sql-injection');
  assert.equal(sql.status, 'open');
  assert.equal(sql.file, 'app.js');
  assert.equal(sql.line, 2);
  assert.ok(sql.plain.what && sql.plain.fix, 'carries the plain explanation');
  assert.equal(sql.present, true);

  assert.throws(() => F.setFindingStatus(sql.fingerprint, { status: 'nope' }, { by: 'v' }), /status must be one of/);
  assert.throws(() => F.setFindingStatus(sql.fingerprint, { status: 'false_positive' }, { by: 'v' }), /reason/);
  const fixed = F.setFindingStatus(sql.fingerprint, { status: 'fixed', note: 'parameterised the query' }, { by: 'vaughn', via: 'token' });
  assert.equal(fixed.status, 'fixed');
  assert.equal(fixed.statusBy, 'vaughn');
  const redirect = list.find(f => f.ruleId === 'js/open-redirect');
  F.setFindingStatus(redirect.fingerprint, { status: 'accepted_risk', note: 'internal tool, links come from our own menu' }, { by: 'vaughn', via: 'token' });

  // rescan with the SQL line moved down one line (same code): same fingerprint, the "fixed" claim is contradicted
  writeFileSync(join(root, 'app.js'), '// moved\n' + VULN['app.js']);
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'tester' });
  list = F.listScanFindings({ root });
  assert.equal(list.length, 2, 'no duplicates after the line moved');
  const sql2 = F.getScanFinding(sql.fingerprint);
  assert.equal(sql2.line, 3);
  assert.equal(sql2.status, 'open', 'a finding marked fixed but still present is reopened');
  assert.deepEqual(sql2.events.map(e => [e.from, e.to, e.by]), [[null, 'open', 'scanner'], ['open', 'fixed', 'vaughn'], ['fixed', 'open', 'scanner']]);
  assert.equal(F.getScanFinding(redirect.fingerprint).status, 'accepted_risk', 'an accepted risk stays accepted');

  // fix the redirect for real: it is no longer present
  writeFileSync(join(root, 'app.js'), VULN['app.js'].replace("res.redirect(req.query.next)", "res.redirect('/home')"));
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'tester' });
  assert.equal(F.getScanFinding(redirect.fingerprint).present, false);
  const s = F.findingsSummary({ root });
  assert.equal(s.byStatus.open, 1);
  assert.equal(s.byStatus.accepted_risk, 1);
  assert.ok(s.lastRun && s.lastRun.findings === 1);
});

test('HTTP: scanning is an admin write; a run-scope token is refused, an admin token scans and the findings list', async () => {
  const root = seedRepo('http', VULN);
  const refused = await call('POST', '/api/security/findings/scan', { token: runner, body: { path: root } });
  assert.equal(refused.status, 403);
  const ok = await call('POST', '/api/security/findings/scan', { token: admin, body: { path: root } });
  assert.equal(ok.status, 201, await ok.clone().text());
  const run = await ok.json();
  assert.equal(run.findings, 2);
  const list = await (await call('GET', `/api/security/findings?root=${encodeURIComponent(root)}`, { token: runner })).json();
  assert.equal(list.findings.length, 2);
  assert.deepEqual(list.statuses.map(s => s.id), ['open', 'accepted_risk', 'fixed', 'false_positive']);
  assert.ok(list.findings.every(f => f.plain?.what));
  const bad = await call('POST', '/api/security/findings/scan', { token: admin, body: { path: join(SCRATCH, 'missing') } });
  assert.equal(bad.status, 400);
});

test('HTTP: a status change needs admin, records who made it, and leaves a chained signed admin_audit receipt', async () => {
  const root = seedRepo('http2', VULN);
  await call('POST', '/api/security/findings/scan', { token: admin, body: { path: root } });
  const { findings } = await (await call('GET', `/api/security/findings?root=${encodeURIComponent(root)}`, { token: runner })).json();
  const fp = findings.find(f => f.ruleId === 'js/sql-injection').fingerprint;

  assert.equal((await call('POST', `/api/security/findings/${fp}/status`, { token: runner, body: { status: 'fixed', note: 'x' } })).status, 403);
  assert.equal((await call('POST', `/api/security/findings/${fp}/status`, { body: { status: 'fixed', note: 'bare loopback' } })).status, 403, 'a bare local process is not the operator');
  assert.equal((await call('POST', `/api/security/findings/${fp}/status`, { token: admin, body: { status: 'wontfix' } })).status, 400);

  const prev = listReceipts({ kind: 'admin_audit', limit: 1 })[0]?.id ?? null;
  const res = await call('POST', `/api/security/findings/${fp}/status`, { token: admin, body: { status: 'false_positive', note: 'the id is cast to a number upstream' } });
  assert.equal(res.status, 200, await res.clone().text());
  const after1 = await res.json();
  assert.equal(after1.status, 'false_positive');
  assert.equal(after1.statusBy, 'f-admin');
  const rc = await newestAudit(prev);
  assert.ok(rc, 'an admin_audit receipt was written');
  const text = JSON.stringify(rc.receipt) + String(rc.deliverable);
  assert.match(text, /"principal":"f-admin"/);
  assert.match(text, new RegExp(`"route":"/api/security/findings/${fp}/status"`));
  assert.match(text, /"from":"open"/);
  assert.match(text, /"to":"false_positive"/);
  assert.equal(verifyChain().ok, true);

  // Chandra's own page (cookie + page token + same-origin) may triage; it is credited to the local operator
  const viaPage = await call('POST', `/api/security/findings/${fp}/status`, { headers: page(), body: { status: 'open', note: 'reopening to look again' } });
  assert.equal(viaPage.status, 200, await viaPage.clone().text());
  const got = await (await call('GET', `/api/security/findings/${fp}`, { token: runner })).json();
  assert.equal(got.statusBy, 'local-operator');
  assert.match(got.statusVia, /^browser-page/);
  assert.equal(got.events.length, 3);
});

test('HTTP: the HIPAA map is served for the dashboard', async () => {
  const h = await (await call('GET', '/api/security/hipaa', { token: runner })).json();
  assert.equal(h.safeguards.length, 5);
  assert.match(h.spec, /164\.312/);
});

// ── review 2026-12-11 ────────────────────────────────────────────────────────────────────────────────────────────
test('second review: a finding the precision pass judges likely safe is stored OPEN, in the default list, last, with its reason', () => {
  const root = seedRepo('likely', { 'a.js': "function puzzle() { const a = Math.floor(Math.random() * 9); return eval(a.toString() + '+1'); }\nfunction run(x) { return eval(x); }\n" });
  const run = F.recordScan(root, scanRepo(root, { deps: false }), { by: 'tester' });
  assert.equal(run.findings, 2);
  assert.equal(run.likelySafe, 1);
  const open = F.listScanFindings({ root, status: 'open' });
  assert.equal(open.length, 2, 'both are in the default (open) list');
  assert.equal(open[1].tier, 'likely-safe', 'the likely-safe one sorts last');
  assert.equal(open[1].line, 1);
  assert.match(open[1].likelySafeBecause, /constant/);
  assert.equal(open[1].severity, 'low');
  assert.ok(open[1].originalSeverity);
  assert.equal(open[0].tier, 'primary');
  const s = F.findingsSummary({ root });
  assert.equal(s.byStatus.open, 2);
  assert.equal(s.openLikelySafe, 1);
  assert.throws(() => F.setFindingStatus(open[1].fingerprint, { status: 'suppressed', note: 'hide it please' }, { by: 'v' }), /status must be one of/);
});

test('rows stored as "suppressed" by the first review round are put back in the default list on load', () => {
  db.prepare("INSERT OR REPLACE INTO scan_findings (fingerprint, root, rule_id, severity, file, line, message, snippet, first_seen, last_seen, present, status, status_note) VALUES ('legacy-suppressed-1', 'x', 'js/unsafe-eval', 'medium', 'a.js', 1, 'm', 's', 1, 1, 1, 'suppressed', 'old reason')").run();
  db.exec("UPDATE scan_findings SET tier = 'likely-safe', tier_reason = COALESCE(tier_reason, status_note), status = 'open' WHERE status = 'suppressed'");
  const f = F.getScanFinding('legacy-suppressed-1');
  assert.equal(f.status, 'open');
  assert.equal(f.likelySafeBecause, 'old reason');
});

test('identical code on two lines is two findings with their own decisions, not one', () => {
  const line = "app.get('/go', auth, (req, res) => { res.redirect(req.query.next); });";
  const root = seedRepo('dupes', { 'app.js': `${line}\n${line}\n` });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'tester' });
  const list = F.listScanFindings({ root });
  assert.equal(list.length, 2);
  assert.notEqual(list[0].fingerprint, list[1].fingerprint);
  F.setFindingStatus(list[0].fingerprint, { status: 'accepted_risk', note: 'internal link list only' }, { by: 'v' });
  assert.equal(F.getScanFinding(list[1].fingerprint).status, 'open');
});

test('a reason longer than the cap is refused; a file left out of a scan is not marked gone', () => {
  const root = seedRepo('cap', { ...VULN, 'b.js': "app.get('/b', auth, (req, res) => { res.redirect(req.query.to); });\n" });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'tester' });
  const fp = F.listScanFindings({ root }).find(f => f.file === 'b.js').fingerprint;
  assert.throws(() => F.setFindingStatus(fp, { status: 'accepted_risk', note: 'x'.repeat(F.MAX_NOTE + 1) }, { by: 'v' }), /too long/);
  F.recordScan(root, scanRepo(root, { deps: false, exclude: ['b.js'] }), { by: 'tester' });
  assert.equal(F.getScanFinding(fp).present, true, 'excluded, not fixed');
});

test('secret snippets are masked when stored and served', () => {
  const root = seedRepo('secret', { 'cfg.js': "const token = jwt.sign(payload, 'hunter2-super-secret-value-123');\nconst stripe = 'sk_live_' + '51HabcdefghijklmnopqrstuvWXYZ0123456789';\n" });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'tester' });
  const secrets = F.listScanFindings({ root }).filter(f => /secret|credential/.test(f.ruleId));
  assert.ok(secrets.length >= 1);
  for (const f of secrets) assert.doesNotMatch(f.snippet, /hunter2-super|abcdefghijklmnop/, f.snippet);
  const row = db.prepare('SELECT snippet FROM scan_findings WHERE fingerprint = ?').get(secrets[0].fingerprint);
  assert.doesNotMatch(row.snippet, /hunter2-super/, 'the stored row is masked too');
  assert.equal(F.safeSnippet('js/hardcoded-secret', "password = 'abcdefgh'"), "password = '***'", 'a short secret is masked whole');
  assert.equal(F.safeSnippet('js/hardcoded-secret', "k = 'abcdefghijkl'"), "k = 'ab***'");
});

test('HTTP: findings and the HIPAA map are not served to a tokenless loopback caller; a token, or Chandra\'s page, may read', async () => {
  for (const path of ['/api/security/findings', '/api/security/findings/abc', '/api/security/hipaa']) {
    const bare = await call('GET', path);
    assert.equal(bare.status, 403, `${path}: ${await bare.clone().text()}`);
  }
  assert.equal((await call('GET', '/api/security/findings', { headers: { cookie: page().cookie } })).status, 403, 'the cookie alone is not the page');
  assert.equal((await call('GET', '/api/security/findings', { token: runner })).status, 200);
  assert.equal((await call('GET', '/api/security/findings', { headers: page() })).status, 200);
  const h = await (await call('GET', '/api/security/hipaa', { headers: page() })).json();
  assert.ok(h.cachedAt, 'the HIPAA read is cached (verifyChain walks the whole chain)');
});
