// Review of round 18 (8d37435..19415b5), written before the fixes. The reviewer's held-out target was not opened;
// these tests follow the review's descriptions.
//  - CRITICAL: every PAT is minted as user 'local' and the page acts as 'local-operator', so one person could ask for
//    a false positive on the page and "confirm" it with any token. Shared identities are ONE principal; identities are
//    normalised (trim, case-fold, NFKC); the confirmer must be a distinct NAMED principal.
//  - "fixed" on a critical/high leaves the count only when a rescan that covered the file no longer sees it.
//  - Reasons count real characters (no padding). The auth model obeys the time budget. Every unhandled file type is
//    named. UTF-16 sources are decoded. A missing HIPAA fact never counts as met; a root never scanned is "not scanned".
//  - Routers under any name; recall (cross-file helpers, awaited returns, prototype pollution, Hapi, Mongo code
//    operators); precision (URL allow-lists, normalize(join()) guards, redirect lookup maps); JWT pin = medium.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanRepo, listFiles, semgrepConfigs } from '../server/security/scan.js';
import { analyzeSource } from '../server/security/analyze.js';
import * as F from '../server/security/findings.js';
import * as H from '../server/security/hipaa.js';
import { saveCheck } from '../client/src/panels/securityFindings.js';
// round 29 (ruling 1): a Google sign-off counts only for an account the owner bound to a named person
const prevSigners29 = process.env.GOOGLE_OIDC_SIGNERS;
process.env.GOOGLE_OIDC_SIGNERS = 'g-bob=Bound Person g-bob;g-bob2=Bound Person g-bob2';
after(() => { if (prevSigners29 === undefined) delete process.env.GOOGLE_OIDC_SIGNERS; else process.env.GOOGLE_OIDC_SIGNERS = prevSigners29; });

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r18-review2-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function seed(name, files) {
  const root = join(SCRATCH, name);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}
const REASON = 'the template comes from our own fixed list of report names';
// round 28: a second person counts only when independent of the first's administrator lineage (a Google sign-in)
const viaGoogle = (fp, status, sub) => ({ google: { sub, email: `${sub}@clinic.example` }, googleNonce: F.issueSignoffNonce(F.statusBinding(fp, status)).nonce });
const CRIT = "app.post('/r', auth, (req, res) => { require('child_process').exec('wkhtmltopdf ' + req.body.template); });\n";
const primary = (list) => list.filter(f => f.tier !== 'likely-safe');
const rules = (src, file = 'a.js') => primary(analyzeSource(file, src)).map(f => f.ruleId);

function critical(name, extra = {}) {
  const root = seed(name, { 'app.js': CRIT, ...extra });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  const f = F.listScanFindings({ root }).find(x => x.ruleId === 'js/command-injection');
  assert.ok(f);
  return { root, fp: f.fingerprint };
}

// ── CRITICAL: one person cannot bury a critical ───────────────────────────────────────────────────────────────────
test('review: the page (local-operator), default PATs (local) and unnamed callers are ONE principal and never confirm each other', () => {
  for (const [first, second] of [['local-operator', 'local'], ['local', 'local-operator'], ['local-operator', ' Local '], ['local', 'unknown'], ['local-operator', 'LOCAL-OPERATOR']]) {
    const { root, fp } = critical(`shared-${first}-${second}`.replace(/\W+/g, '_'));
    F.setFindingStatus(fp, { status: 'false_positive', note: REASON }, { by: first, via: 'browser-page' });
    assert.throws(() => F.setFindingStatus(fp, { status: 'false_positive', note: 'confirming with my default token here' }, { by: second, via: 'pat' }), /named|different/i, `${first} then ${second}`);
    assert.equal(F.getScanFinding(fp).reviewState, 'pending');
    assert.equal(F.findingsSummary({ root }).openBySeverity.critical, 1, 'still counted');
  }
});
test('review: identities are normalised (trim, case, NFKC); a shared identity can never be the confirmer; a distinct named admin can', () => {
  let c = critical('norm1');
  F.setFindingStatus(c.fp, { status: 'false_positive', note: REASON }, { by: 'Alice ' });
  assert.throws(() => F.setFindingStatus(c.fp, { status: 'false_positive', note: REASON }, { by: 'alice' }), /different|named/i);
  assert.throws(() => F.setFindingStatus(c.fp, { status: 'false_positive', note: REASON }, { by: '\uFF41\uFF4C\uFF49\uFF43\uFF45' }), /different|named/i, 'fullwidth alice is alice');
  assert.throws(() => F.setFindingStatus(c.fp, { status: 'false_positive', note: REASON }, { by: 'local' }), /named/i, 'a shared identity cannot confirm a named request');
  const ok = F.setFindingStatus(c.fp, { status: 'false_positive', note: 'checked the router: only REPORTS names reach it' }, { by: 'bob', ...viaGoogle(c.fp, 'false_positive', 'g-bob') });
  // round 28: a local second admin is the same administrator lineage: recorded, still counted
  { const c2 = critical('norm1b'); F.setFindingStatus(c2.fp, { status: 'false_positive', note: REASON }, { by: 'alice' }); assert.equal(F.setFindingStatus(c2.fp, { status: 'false_positive', note: REASON }, { by: 'bob' }).reviewState, 'one-lineage'); assert.equal(F.findingsSummary({ root: c2.root }).openBySeverity.critical, 1); }
  assert.equal(ok.reviewState, 'confirmed');
  assert.equal(F.findingsSummary({ root: c.root }).openBySeverity.critical, 0);
  // the page asks, a named admin confirms
  c = critical('norm2');
  F.setFindingStatus(c.fp, { status: 'false_positive', note: REASON }, { by: 'local-operator' });
  assert.equal(F.setFindingStatus(c.fp, { status: 'false_positive', note: REASON }, { by: 'bob', ...viaGoogle(c.fp, 'false_positive', 'g-bob2') }).reviewState, 'confirmed');
});

// ── "fixed" needs evidence ───────────────────────────────────────────────────────────────────────────────────────
test('review: a critical marked fixed stays counted until a rescan that covered its file no longer sees it', () => {
  const { root, fp } = critical('fixed1', { 'other.js': "const a = 1;\n" });
  assert.throws(() => F.setFindingStatus(fp, { status: 'fixed' }, { by: 'alice' }), /reason/i, 'a reason is required');
  const f = F.setFindingStatus(fp, { status: 'fixed', note: 'replaced exec with execFile and an argument list' }, { by: 'alice' });
  assert.equal(f.status, 'fixed');
  assert.equal(F.findingsSummary({ root }).openBySeverity.critical, 1, 'one admin saying "fixed" does not remove it');
  // a rescan that excluded the file proves nothing
  F.recordScan(root, scanRepo(root, { deps: false, exclude: ['app.js'] }), { by: 'scanner-test' });
  assert.equal(F.findingsSummary({ root }).openBySeverity.critical, 1);
  // a rescan that covered the file and no longer sees it: gone
  writeFileSync(join(root, 'app.js'), "app.post('/r', auth, (req, res) => { res.json({ ok: true }); });\n");
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  assert.equal(F.findingsSummary({ root }).openBySeverity.critical, 0);
});

// ── reasons ──────────────────────────────────────────────────────────────────────────────────────────────────────
test('review: reason length counts real characters: padding, 20 dots or one repeated letter are refused', () => {
  const root = seed('pad', { 'app.js': "app.get('/go', auth, (req, res) => { res.redirect(req.query.next); });\n" });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  const fp = F.listScanFindings({ root })[0].fingerprint;
  for (const bad of ['.'.repeat(20), 'a'.repeat(40), 'ok ok                         ', 'x x x x x x x x x x x x x x x x x x x x x']) {
    assert.throws(() => F.setFindingStatus(fp, { status: 'false_positive', note: bad }, { by: 'alice' }), /reason/i, JSON.stringify(bad));
    assert.equal(saveCheck({ current: 'open', next: 'false_positive', note: bad }).ok, false, JSON.stringify(bad));
  }
});

// ── time budget ──────────────────────────────────────────────────────────────────────────────────────────────────
test('review: the auth model and analysis obey the time budget; an overrun names the file instead of losing the scan', () => {
  // a 3,000-line handler that reads the header and branches on every line, used by 300 routes without a gate:
  // every missing-auth finding asks whether the handler checks the caller itself
  const lines = ['const app = require("express")();', 'function bigHandler(req, res) {'];
  for (let i = 0; i < 3000; i++) lines.push(`  if (req.headers.authorization && req.headers.authorization.length > ${i}) { if (x${i}) { y(${i}); } }`);
  lines.push('  res.json({});', '}');
  for (let i = 0; i < 300; i++) lines.push(`app.post('/w${i}', bigHandler);`);
  for (let i = 0; i < 300; i++) lines.push(`app.post('/v${i}', (req, res) => { if (req.headers.authorization) { if (a) { b(); } } res.json({}); });`);
  const root = seed('budget', { 'big.js': lines.join('\n') + '\n', 'small.js': "app.get('/x', auth, (req, res) => { res.send('<b>' + req.query.q + '</b>'); });\n" });
  const t0 = Date.now();
  const r = scanRepo(root, { deps: false, timeBudgetMs: 1000 });
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms on a 1 s budget`);
  for (const file of ['big.js', 'small.js']) assert.ok(r.scannedFiles.includes(file) || r.skipped.some(s => s.file === file && /time budget/i.test(s.reason)), `${file} neither analysed nor named`);
});

// ── every file type is named; UTF-16 is decoded ───────────────────────────────────────────────────────────────────
test('review: .ejs, .astro and .json files are named in skipped and SARIF; a UTF-16 .js is decoded and scanned; garbage is named', () => {
  const sql = "app.get('/u', auth, (req, res) => { db.query('SELECT * FROM t WHERE a = ' + req.query.a); });\n";
  const root = seed('types', { 'views/page.ejs': '<%= user.name %>\n', 'src/Page.astro': '---\nconst a = 1;\n---\n<p>{a}</p>\n', 'data/config.json': '{"a":1}\n' });
  writeFileSync(join(root, 'u16.js'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sql, 'utf16le')]));
  writeFileSync(join(root, 'junk.js'), Buffer.from(Array.from({ length: 400 }, (_, i) => (i * 37) % 256)));
  const r = scanRepo(root, { deps: false });
  const notif = r.sarif.runs[0].invocations[0].toolExecutionNotifications;
  // round 19: .ejs templates and .json config are analysed now; .astro is still named as not analysed
  for (const f of ['views/page.ejs', 'data/config.json']) assert.ok(r.scannedFiles.includes(f), `${f} analysed`);
  for (const f of ['src/Page.astro']) {
    assert.ok(r.skipped.some(s => s.file === f), `${f} not named`);
    assert.ok(notif.some(n => n.locations?.[0]?.physicalLocation?.artifactLocation?.uri === f), `${f} not in SARIF`);
  }
  assert.ok(r.findings.some(f => f.file === 'u16.js' && f.ruleId === 'js/sql-injection'), 'UTF-16 source scanned');
  assert.ok(r.skipped.some(s => s.file === 'junk.js' && /decod|binary/i.test(s.reason)), 'undecodable named');
  assert.ok(!r.scannedFiles.includes('junk.js'));
});

test('review: when the file limit is reached, each file not walked is named', () => {
  const root = seed('limit', { 'a.js': '1;\n', 'b.js': '2;\n', 'c.js': '3;\n', 'd.js': '4;\n' });
  const { files, skipped } = listFiles(root, { maxFiles: 2 });
  assert.equal(files.length, 2);
  const limited = skipped.filter(s => /file limit/i.test(s.reason)).map(s => s.file).sort();
  assert.deepEqual(limited, ['c.js', 'd.js']);
});

// ── HIPAA: a missing fact is never met; an unscanned root is not scanned ──────────────────────────────────────────
test('review: {requireApiAuth:false} with no loopbackTrust fact is not "met" for unique ID or credentials', () => {
  const m = H.hipaaMapping({ requireApiAuth: false });
  const ac = m.find(g => g.id === '164.312(a)(1)').checks.find(c => /Unique user/.test(c.spec));
  const d = m.find(g => g.id === '164.312(d)').checks.find(c => /credential/i.test(c.spec));
  assert.notEqual(ac.state, 'met');
  assert.notEqual(d.state, 'met');
  for (const g of H.hipaaMapping({})) assert.notEqual(g.status, 'met', `${g.id} met with no facts`);
});
test('review: hipaaForScan on a root that was never scanned says "not scanned", not "no findings"', () => {
  const never = H.hipaaForScan({ root: 'C:/never/scanned', findings: [], scanned: false });
  for (const g of never.safeguards) assert.equal(g.status, 'not-scanned', g.id);
  const implicit = H.hipaaForScan({ root: 'C:/never/scanned', findings: [] });
  for (const g of implicit.safeguards) assert.equal(g.status, 'not-scanned', g.id);
  // round 19: "no findings" also needs the scan's coverage (here every code file was analysed); without it, never "no findings"
  assert.ok(!H.hipaaForScan({ root: 'C:/clean', findings: [], scanned: true }).safeguards.some(g => g.status === 'no-findings'));
  const clean = H.hipaaForScan({ root: 'C:/clean', findings: [], scanned: true, coverage: { byLanguage: { javascript: { lang: 'javascript', analysed: 3, skipped: 0, supported: true, code: true } }, codeAnalysed: 3, codeTotal: 3, ratio: 1 } });
  assert.ok(clean.safeguards.some(g => g.status === 'no-findings'));
});

// ── routers under any name ───────────────────────────────────────────────────────────────────────────────────────
test('review: routers under any variable name get missing-auth checks', () => {
  for (const decl of ['const r = express.Router();', 'const r = Router();', 'const r = new Router();', 'let r = require("express").Router();']) {
    const src = `${decl}\nr.post('/save', (req, res) => res.json(save(req.body)));\nmodule.exports = r;\n`;
    assert.ok(rules(src).includes('express/missing-auth'), decl);
  }
});

// ── recall ───────────────────────────────────────────────────────────────────────────────────────────────────────
test('review: taint through a helper in another file and through async/await returns; SSRF from awaited values', () => {
  const root = seed('helpers', {
    'util.js': "exports.pick = (r) => r.query.name;\nexports.target = async (r) => { const u = r.query.url; return u; };\n",
    'app.js': [
      "const { pick, target } = require('./util');",
      "async function load(r) { const v = r.body.id; return v; }",
      "app.get('/a', auth, async (req, res) => { const n = await pick(req); res.json(await db.query('SELECT * FROM t WHERE n = ' + n)); });",
      "app.get('/b', auth, async (req, res) => { const id = await load(req); res.json(await db.query(`SELECT * FROM t WHERE id = ${id}`)); });",
      "app.get('/c', auth, async (req, res) => { const u = await target(req); res.json((await axios.get(u)).data); });",
      "app.post('/d', auth, async (req, res) => { const body = await req.json(); res.json(await (await fetch(body.url)).json()); });",
      ''].join('\n'),
  });
  const p = primary(scanRepo(root, { deps: false }).findings).filter(f => f.file === 'app.js').map(f => `${f.line}:${f.ruleId}`);
  for (const want of ['3:js/sql-injection', '4:js/sql-injection', '5:js/ssrf', '6:js/ssrf']) assert.ok(p.includes(want), `${want} in ${p}`);
});
test('review: prototype pollution through a user-controlled key or a deep merge of req.body; a guarded merge ranks likely-safe', () => {
  assert.ok(rules("app.post('/p', auth, (req, res) => { const cfg = {}; cfg[req.body.section][req.body.key] = req.body.value; res.end(); });").includes('js/prototype-pollution'));
  assert.ok(rules("app.post('/m', auth, (req, res) => { _.merge(settings, req.body); res.end(); });").includes('js/prototype-pollution'));
  const merge = (guard) => `function merge(t, s) { for (const k in s) { ${guard} if (typeof s[k] === 'object') { t[k] = t[k] || {}; merge(t[k], s[k]); } else t[k] = s[k]; } return t; }\napp.post('/x', auth, (req, res) => { merge(prefs, req.body); res.end(); });`;
  assert.ok(rules(merge('')).includes('js/prototype-pollution'), 'unguarded recursive merge');
  const guarded = analyzeSource('g.js', merge("if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;")).filter(f => f.ruleId === 'js/prototype-pollution');
  assert.ok(guarded.length && guarded.every(f => f.tier === 'likely-safe'), 'guarded merge listed, likely safe');
});
test('review: Hapi handlers (request.query / request.payload, h.response(string), returned markup)', () => {
  const src = [
    "server.route({ method: 'GET', path: '/h', handler: (request, h) => h.response('<p>' + request.query.n + '</p>') });",
    "server.route({ method: 'POST', path: '/p', handler: (request, h) => { return '<b>' + request.payload.x + '</b>'; } });",
    "server.route({ method: 'GET', path: '/j', handler: (request, h) => h.response({ n: request.query.n }) });"].join('\n');
  const f = primary(analyzeSource('hapi.js', src)).filter(x => x.ruleId === 'js/reflected-xss').map(x => x.line);
  assert.deepEqual(f.sort(), [1, 2]);
});
test('review: Mongo $where / $function / mapReduce with user input', () => {
  const src = [
    "app.post('/a', auth, async (req, res) => res.json(await db.c.find({ $where: req.body.code }).toArray()));",
    "app.post('/b', auth, async (req, res) => res.json(await db.c.aggregate([{ $addFields: { x: { $function: { body: req.body.fn, args: [], lang: 'js' } } } }]).toArray()));",
    "app.post('/c', auth, async (req, res) => res.json(await coll.mapReduce(req.body.map, reduceFn, { out: { inline: 1 } })));"].join('\n');
  const f = primary(analyzeSource('m.js', src)).filter(x => x.ruleId === 'js/nosql-injection').map(x => x.line);
  assert.deepEqual([...new Set(f)].sort(), [1, 2, 3]);
});

// ── precision ────────────────────────────────────────────────────────────────────────────────────────────────────
test('review: a URL allow-list, a normalize(join()) + startsWith(base + sep) guard and a fixed redirect map rank likely-safe', () => {
  const ssrf = "const ALLOWED_HOSTS = ['api.example.com'];\napp.get('/f', auth, async (req, res) => { const u = new URL(String(req.query.url)); if (!ALLOWED_HOSTS.includes(u.hostname)) return res.status(400).end(); res.json(await (await fetch(u)).json()); });";
  assert.ok(!rules(ssrf).includes('js/ssrf'), 'allow-listed host');
  assert.ok(analyzeSource('s.js', ssrf).some(f => f.ruleId === 'js/ssrf' && f.tier === 'likely-safe'), 'still listed');
  const path = "const BASE = path.join(__dirname, 'files');\napp.get('/d/:f', auth, (req, res) => { const p = path.normalize(path.join(BASE, req.params.f)); if (!p.startsWith(BASE + path.sep)) return res.sendStatus(403); res.sendFile(p); });";
  assert.ok(!rules(path).includes('js/path-traversal'), JSON.stringify(primary(analyzeSource('p.js', path))));
  const redirect = "const DEST = { home: '/', docs: '/docs' };\napp.get('/go', auth, (req, res) => res.redirect(DEST[req.query.to] || '/'));";
  assert.ok(!rules(redirect).includes('js/open-redirect'));
});
test('review: jwt.verify without an algorithms list is at least medium', () => {
  const f = analyzeSource('j.js', 'function v(t) { return jwt.verify(t, key); }').find(x => x.ruleId === 'jwt/no-algorithm-pin');
  assert.ok(f && ['medium', 'high', 'critical'].includes(f.severity || 'medium'), f?.severity);
});
test('review: the semgrep wrapper never defaults to registry packs; only local rule files are passed', () => {
  assert.deepEqual(semgrepConfigs({}), []);
  const local = join(SCRATCH, 'rules.yml'); writeFileSync(local, 'rules: []\n');
  assert.deepEqual(semgrepConfigs({ semgrepConfigs: ['p/javascript', 'r/x', 'https://semgrep.dev/c/p/x', local] }), [local]);
});
