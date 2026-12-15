// Round 21b (after gauntlet r21-sec). Controller rulings:
//  1. skipped files never hide code: a file that shipped code requires or imports is analysed whatever its name or
//     folder (*.min.js, *.spec.js, an excluded folder ...); one that cannot be analysed is an "unknown" entry and the
//     controls it could affect read partially-assessed; the code hash covers every file in the scan root that is not
//     git-ignored or a dependency tree; the HIPAA rows say what was excluded or skipped, and why;
//  2. a confirmation is bound to the scan the person saw ({scanId, codeHash}, else 409 "the inventory changed since you
//     viewed it"), and only a named principal can confirm (the shared local identity only on a single-operator install,
//     which the record then says);
//  3. a handler defined in its own file and used by a known route is part of that route, never a separate unmodelled
//     entry, and its body decides gated, public or gap;
//  4. speed and memory (measured on the audit's 5,124-file repo; see the report).
// Every fixture here is my own. Fixture repos are written under CHANDRA_DATA_DIR when set.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { LOCAL_ORIGINS } from '../server/config.js';
migrateWorkspaces(db);
import { createToken, requireScopedApiAuth } from '../server/mcp/auth.js';
import { listReceipts, getReceipt } from '../server/fleet/receipts.js';
import { OPERATOR_HEADER, operatorSecret } from '../server/local-operator.js';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';
import * as F from '../server/security/findings.js';
import { installSecurityRoutes } from '../server/security/routes.js';
import { prepare } from '../server/security/lexer.js';
import { identSet } from '../server/security/analyze.js';

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r21b-'));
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
const PKG = '{"name":"ward","private":true,"dependencies":{"express":"4.19.2","jsonwebtoken":"9.0.2","pg":"8.11.0"}}';
const DB = "const { Pool } = require('pg');\nmodule.exports = new Pool();\n";
const GATE = L("const jwt = require('jsonwebtoken');",
  'function requireStaff(req, res, next) {',
  "  const h = String(req.headers.authorization || '');",
  "  if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'sign in' });",
  "  try { req.user = jwt.verify(h.slice(7), process.env.WARD_KEY, { algorithms: ['HS256'] }); return next(); }",
  "  catch { return res.status(401).json({ error: 'sign in' }); }",
  '}',
  'module.exports = { requireStaff };');
const CHARTS = L("const express = require('express');", "const db = require('../db');", 'const charts = express.Router();',
  "charts.get('/charts/:id', async (req, res) => { const q = await db.query('SELECT id, note FROM charts WHERE id = $1 AND clinic_id = $2', [req.params.id, req.user.clinicId]); res.json(q.rows); });",
  'module.exports = charts;');
// an app whose own routes are all gated or public by design; `extra` lines add the hidden part
const wardApp = (...extra) => L("const express = require('express');", "const { requireStaff } = require('./gate');", "const charts = require('./routes/charts');",
  'const app = express();', 'app.use(express.json());',
  "app.get('/healthz', (req, res) => res.json({ ok: true }));",
  // round 22 (ruling 1): a sign-in is public only when it verifies a credential before it signs (was: any req.body.user)
  "app.post('/signin', async (req, res) => { const q = await require('./db').query('SELECT id, hash FROM staff WHERE email = $1', [String(req.body.email || '')]); if (!q.rows[0] || !(await require('bcrypt').compare(String(req.body.password || ''), q.rows[0].hash))) return res.status(401).end(); res.json({ token: require('jsonwebtoken').sign({ sub: q.rows[0].id }, process.env.WARD_KEY, { algorithm: 'HS256', expiresIn: '10m' }) }); });",
  "app.use('/api', requireStaff, charts);", ...extra, 'app.listen(8080);');
const BASE = { 'package.json': PKG, 'db.js': DB, 'gate.js': GATE, 'routes/charts.js': CHARTS };
const dumpRoute = (obj, path, table) => `${obj}.get('${path}', async (req, res) => { const q = await require('../db').query('SELECT * FROM ${table}'); res.json(q.rows); });`;

// ── HTTP setup first (a top-level await after test() calls lets after() hooks run early) ───────────────────────────
const TOKEN_NAME = 'sec-r21b-test';
after(() => db.prepare('DELETE FROM access_tokens WHERE name = ?').run(TOKEN_NAME));
const admin = createToken('ward-lead', TOKEN_NAME, ['admin']);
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
const call = (method, path, { body, token, headers = {} } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token.token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
async function newestAudit(afterId) {
  for (let i = 0; i < 50; i++) { const [top] = listReceipts({ kind: 'admin_audit', limit: 1 }); if (top && top.id !== afterId) return getReceipt(top.id); await new Promise(r => setTimeout(r, 20)); }
  return null;
}
const GOOD_NOTE = 'compared every entry point with the ingress rules and the deploy manifest';
// round 22 (ruling 2): a confirmation binds to the inventory and options hashes too
// round 24 (ruling 2): a confirmation needs the confirmer to have been served every page of the inventory; the hash is
// the one computed over what was received (the scan's own inventory hash is no longer served)
const bound = (root, by) => { const first = F.inventoryPage(root, { page: 1, pageSize: 500 }, { by }); const got = [...(first.inventory || [])]; for (let p = 2; p <= first.pages; p++) got.push(...F.inventoryPage(root, { page: p, pageSize: 500 }, { by }).inventory); return { scanId: first.scanId, codeHash: first.codeHash, inventoryHash: F.receivedHashOf(got), optionsHash: first.optionsHash }; };

// ── Ruling 1: skipped files never hide code ──────────────────────────────────────────────────────────────────────
test('a .min.js that shipped code requires is analysed: its unauthenticated patient dump is in the inventory and the controls are not clean', () => {
  const root = seed({ ...BASE, 'app.js': wardApp("require('./vendor/report.min.js')(app);"),
    'vendor/report.min.js': `module.exports = function (app) { ${dumpRoute('app', '/reports/all', 'patients')} };\n` });
  const r = scanRepo(root, OPTS);
  assert.ok(r.scannedFiles.includes('vendor/report.min.js'), `the required .min.js is analysed: ${JSON.stringify(r.skipped.filter(s => /min/.test(s.file)))}`);
  const e = inv(r).filter(x => x.file === 'vendor/report.min.js');
  assert.ok(e.length && e.every(x => x.state === 'gap' || x.state === 'unknown'), JSON.stringify(inv(r)));
  const h = hip(root, r);
  for (const id of AC) assert.ok(!CLEAN_STATES.has(h[id].status), `${id}: ${h[id].status} ${h[id].summary}`);
  assert.ok(r.notes.some(x => /report\.min\.js/.test(x) && /requires/.test(x)), r.notes.join('\n'));
});

test('a *.spec.js router mounted by shipped code is analysed, not skipped as a test file', () => {
  const root = seed({ ...BASE, 'app.js': wardApp("app.use('/admin', require('./routes/admin.spec.js'));"),
    'routes/admin.spec.js': L("const express = require('express');", "const db = require('../db');", 'const r = express.Router();',
      "r.delete('/visits/:id', async (req, res) => { await db.query('DELETE FROM visits WHERE id = $1', [req.params.id]); res.end(); });", 'module.exports = r;') });
  const r = scanRepo(root, OPTS);
  assert.ok(r.scannedFiles.includes('routes/admin.spec.js'));
  assert.ok(inv(r).some(x => x.file === 'routes/admin.spec.js' && x.state === 'gap'), JSON.stringify(inv(r)));
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'gap');
});

test('a file in an excluded folder that shipped code requires is analysed anyway, and the HIPAA rows name the exclusion', () => {
  const root = seed({ ...BASE, 'app.js': wardApp("require('./old/billing')(app);"),
    'old/billing.js': `module.exports = (app) => { ${dumpRoute('app', '/billing/patients', 'patients')} };\n`,
    'old/unused.js': 'module.exports = 1;\n' });
  const r = scanRepo(root, { ...OPTS, exclude: ['old'] });
  assert.ok(r.scannedFiles.includes('old/billing.js'), 'the required file is analysed despite the exclude list');
  assert.ok(!r.scannedFiles.includes('old/unused.js'), 'an excluded file nobody requires stays excluded');
  const h = hip(root, r);
  for (const id of AC) {
    assert.ok(!CLEAN_STATES.has(h[id].status), `${id}: ${h[id].status}`);
    const text = JSON.stringify(h[id]);
    assert.match(text, /exclu/i, `${id} names the exclusion`);
    assert.match(text, /old\/unused\.js|old\//, `${id} names what was excluded`);
  }
});

test('a required file that cannot be analysed (binary, or too large) is an unknown entry and the code controls read partially-assessed', () => {
  for (const [name, content] of [['blob', Buffer.concat([Buffer.from('module.exports = '), Buffer.alloc(64, 0), Buffer.from(';\n')])],
    ['huge', '// filler line to pass the size limit of the scanner\n'.repeat(32_000) + 'module.exports = (app) => {};\n']]) {
    const root = seed({ ...BASE, 'app.js': wardApp(`require('./lib/${name}.js')(app);`), [`lib/${name}.js`]: content });
    const r = scanRepo(root, OPTS);
    const u = inv(r).filter(x => x.file === `lib/${name}.js`);
    assert.equal(u.length, 1, `${name}: ${JSON.stringify(inv(r))}`);
    assert.equal(u[0].state, 'unknown');
    assert.match(u[0].why, /could not be analysed|not analysed/);
    const h = hip(root, r);
    for (const id of [...AC, '164.312(c)(1)']) assert.equal(h[id].status, 'partially-assessed', `${name} ${id}: ${h[id].status} ${h[id].summary}`);
    assert.ok(r.coverage.codeTotal > r.coverage.codeAnalysed, `${name}: the file counts against coverage`);
  }
});

test('the code hash covers skipped, excluded and test files, but not dependency trees or git-ignored files', () => {
  const root = seed({ ...BASE, 'app.js': wardApp(), 'assets/widget.min.js': 'window.w=1;\n', 'test/app.test.js': "require('assert');\n",
    'old/legacy.js': 'module.exports = 2;\n', 'notes.md': '# ward\n', 'routes/charts.spec.js': '// spec\n', 'node_modules/left/index.js': 'module.exports = 3;\n',
    'local.js': 'module.exports = 4;\n', '.gitignore': 'local.js\nnode_modules/\n' });
  const git = spawnSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  const hash = () => scanRepo(root, { ...OPTS, exclude: ['old'] }).coverage.codeHash;
  const h0 = hash();
  assert.match(h0, /^[0-9a-f]{64}$/);
  assert.equal(hash(), h0, 'stable');
  for (const rel of ['assets/widget.min.js', 'test/app.test.js', 'old/legacy.js', 'notes.md', 'routes/charts.spec.js']) {
    const before = hash();
    appendFileSync(join(root, rel), '// edit\n');
    assert.notEqual(hash(), before, `editing ${rel} changes the code hash`);
  }
  const h1 = hash();
  appendFileSync(join(root, 'node_modules/left/index.js'), '// edit\n');
  assert.equal(hash(), h1, 'a dependency tree is not in the hash');
  if (git.status === 0) { appendFileSync(join(root, 'local.js'), '// edit\n'); assert.equal(hash(), h1, 'a git-ignored file is not in the hash'); }
});

test('editing a skipped .min.js after a confirmation resets it', () => {
  const root = seed({ ...BASE, 'app.js': wardApp(), 'public/chart.min.js': 'var a=1;\n' });
  F.recordScan(root, scanRepo(root, OPTS));
  F.confirmInventory(root, { note: GOOD_NOTE, ...bound(root, 'dr-ward') }, { by: 'dr-ward' });
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'no-gaps-found');
  appendFileSync(join(root, 'public/chart.min.js'), "fetch('/x');\n");
  F.recordScan(root, scanRepo(root, OPTS));
  assert.ok(F.inventoryConfirmation(root).reset, 'reset');
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'inventory-needs-confirmation');
});

test('the HIPAA rows list what was skipped by policy, with the reason', () => {
  const root = seed({ ...BASE, 'app.js': wardApp(), 'public/chart.min.js': 'var a=1;\n', 'test/app.test.js': '// t\n' });
  const r = scanRepo(root, OPTS);
  const h = hip(root, r);
  for (const id of AC) {
    const s = h[id];
    assert.ok(Array.isArray(s.notAnalysed) && s.notAnalysed.length, `${id}: ${JSON.stringify(s).slice(0, 300)}`);
    const t = JSON.stringify(s.notAnalysed);
    assert.match(t, /chart\.min\.js/); assert.match(t, /minified/);
    assert.match(t, /test/);
    assert.match(s.summary, /not analysed/i);
  }
});

// ── Ruling 2: a confirmation is bound to the scan the person saw ───────────────────────────────────────────────────
test('confirming needs the scanId and codeHash of the latest scan; a stale or missing one is refused with 409', () => {
  const root = seed({ ...BASE, 'app.js': wardApp() });
  F.recordScan(root, scanRepo(root, OPTS));
  const seen = bound(root, 'dr-ward');
  assert.throws(() => F.confirmInventory(root, { note: GOOD_NOTE }, { by: 'dr-ward' }), e => e.status === 409 && /changed since you viewed it/.test(e.message));
  // the code changes and a new scan lands before the confirmation arrives
  appendFileSync(join(root, 'routes/charts.js'), "charts.get('/charts/:id/notes', async (req, res) => res.json((await require('../db').query('SELECT note FROM notes WHERE chart = $1 AND clinic_id = $2', [req.params.id, req.user.clinicId])).rows));\n");
  F.recordScan(root, scanRepo(root, OPTS));
  assert.throws(() => F.confirmInventory(root, { note: GOOD_NOTE, ...seen }, { by: 'dr-ward' }), e => e.status === 409 && /changed since you viewed it/.test(e.message));
  assert.throws(() => F.confirmInventory(root, { note: GOOD_NOTE, scanId: bound(root, 'dr-ward').scanId, codeHash: seen.codeHash }, { by: 'dr-ward' }), e => e.status === 409);
  const c = F.confirmInventory(root, { note: GOOD_NOTE, ...bound(root, 'dr-ward') }, { by: 'dr-ward' });
  assert.equal(c.scanId, bound(root).scanId);
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'no-gaps-found');
});

test('the shared local identity cannot confirm, unless the install is single-operator, which the record and status then say', () => {
  const root = seed({ ...BASE, 'app.js': wardApp() });
  F.recordScan(root, scanRepo(root, OPTS));
  for (const by of ['local-operator', 'local', 'browser-page-unpaired']) {
    assert.throws(() => F.confirmInventory(root, { note: GOOD_NOTE, ...bound(root, by) }, { by, via: 'browser-page-unpaired' }), e => e.status === 403 && /named/i.test(e.message), by);
  }
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'inventory-needs-confirmation');
  const prev = process.env.CHANDRA_SINGLE_OPERATOR;
  process.env.CHANDRA_SINGLE_OPERATOR = '1';
  try {
    const c = F.confirmInventory(root, { note: GOOD_NOTE, ...bound(root, 'local-operator') }, { by: 'local-operator', via: 'operator-secret' });
    assert.equal(c.singleOperator, true);
    const a1 = F.hipaaAppFor(root).safeguards[0];
    assert.equal(a1.status, 'no-gaps-found');
    assert.match(a1.summary, /single-operator install/);
  } finally { if (prev === undefined) delete process.env.CHANDRA_SINGLE_OPERATOR; else process.env.CHANDRA_SINGLE_OPERATOR = prev; }
});

// round 24 (ruling 2): the admin fetches every page over HTTP and sends the hash of what it received
const httpReceived = async (root) => { const p = await (await call('GET', `/api/security/findings/inventory?root=${encodeURIComponent(root)}&pageSize=500`, { token: admin })).json(); return F.receivedHashOf(p.inventory); };
test('HTTP: the confirm POST needs {scanId, codeHash}; the page identity is refused; a bound named confirmation passes with a receipt', async () => {
  const root = seed({ ...BASE, 'app.js': wardApp() });
  F.recordScan(root, scanRepo(root, OPTS));
  const hipaa = await (await call('GET', `/api/security/hipaa?root=${encodeURIComponent(root)}`, { token: admin })).json();
  const row = hipaa.safeguards.find(s => s.id === '164.312(a)(1)');
  assert.equal(row.scanId, bound(root).scanId, 'the HIPAA row carries the scan id the panel shows');
  assert.equal(row.codeHash, bound(root).codeHash);
  const noBind = await call('POST', '/api/security/findings/inventory/confirm', { token: admin, body: { root, note: GOOD_NOTE } });
  assert.equal(noBind.status, 409);
  assert.match((await noBind.json()).error, /changed since you viewed it/);
  const op = await call('POST', '/api/security/findings/inventory/confirm', { headers: { [OPERATOR_HEADER]: operatorSecret() }, body: { root, note: GOOD_NOTE, scanId: row.scanId, codeHash: row.codeHash } });
  assert.equal(op.status, 403, await op.clone().text());
  const prev = listReceipts({ kind: 'admin_audit', limit: 1 })[0]?.id ?? null;
  const ok = await call('POST', '/api/security/findings/inventory/confirm', { token: admin, body: { root, note: GOOD_NOTE, scanId: row.scanId, codeHash: row.codeHash, inventoryHash: await httpReceived(root), optionsHash: row.optionsHash } });
  assert.equal(ok.status, 201, await ok.clone().text());
  const rc = await newestAudit(prev);
  const text = JSON.stringify(rc.receipt) + String(rc.deliverable);
  assert.ok(text.includes(row.scanId) && text.includes(row.codeHash), 'the receipt names the scan and hash the person saw');
});

test('panel logic: the confirm request carries the scanId and codeHash the panel displayed', async () => {
  const M = await import('../client/src/panels/securityFindings.js');
  assert.deepEqual(M.confirmBody('/srv/ward', 'checked it all against the gateway', { scanId: 'scan-1', codeHash: 'ab'.repeat(32) }),
    { root: '/srv/ward', note: 'checked it all against the gateway', scanId: 'scan-1', codeHash: 'ab'.repeat(32), inventoryHash: null, optionsHash: null });
});

// ── Ruling 3: a handler in its own file is part of its route ────────────────────────────────────────────────────────
test('module.exports = function signin(req, res) used by app.post(\'/signin\', signin) is the route handler, not an unmodelled entry', () => {
  const root = seed({ ...BASE, 'app.js': wardApp().replace(/app\.post\('\/signin'[^\n]*\n/, "app.post('/signin', signin);\n").replace("const app = express();", "const signin = require('./signin');\nconst app = express();"),
    'signin.js': L("const jwt = require('jsonwebtoken');", "const db = require('./db');",
      'module.exports = async function signin(req, res) {',
      "  const q = await db.query('SELECT id, hash FROM staff WHERE email = $1', [String(req.body.email || '')]);",
      "  if (!q.rows[0] || !(await require('bcrypt').compare(String(req.body.password || ''), q.rows[0].hash))) return res.status(401).end();",
      "  res.json({ token: jwt.sign({ sub: q.rows[0].id }, process.env.WARD_KEY, { algorithm: 'HS256', expiresIn: '10m' }) });",
      '};') });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(inv(r).filter(x => x.state === 'unmodelled'), [], JSON.stringify(inv(r)));
  assert.ok(inv(r).some(x => x.path === '/signin' && x.state === 'public'), JSON.stringify(inv(r)));
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'inventory-needs-confirmation', hip(root, r)[id].summary);
});

test('handlers in their own files decide their routes: a self-checking one is gated, a patient dump is a gap, exports.handler too', () => {
  const root = seed({ ...BASE, 'app.js': wardApp("const exportAll = require('./handlers/export');", "const { handler: roster } = require('./handlers/roster');",
    "app.get('/export', exportAll);", "app.get('/roster', roster);"),
    'handlers/export.js': L("const db = require('../db');", 'module.exports = async function exportAll(req, res) {', "  const q = await db.query('SELECT * FROM patients');", '  res.json(q.rows);', '};'),
    'handlers/roster.js': L("const jwt = require('jsonwebtoken');", "const db = require('../db');",
      'exports.handler = async (req, res) => {',
      "  const h = String(req.headers.authorization || '');",
      "  try { req.user = jwt.verify(h.slice(7), process.env.WARD_KEY, { algorithms: ['HS256'] }); } catch { return res.status(401).end(); }",
      "  const q = await db.query('SELECT name FROM patients WHERE ward = $1', [req.user.ward]);",
      '  res.json(q.rows);', '};') });
  const r = scanRepo(root, OPTS);
  const at = (p) => inv(r).find(x => x.path === p);
  assert.equal(at('/export')?.state, 'gap', JSON.stringify(inv(r)));
  assert.equal(at('/roster')?.state, 'gated', JSON.stringify(inv(r)));
  assert.deepEqual(inv(r).filter(x => x.state === 'unmodelled' || (x.kind === 'serverless')), [], JSON.stringify(inv(r)));
});

// ── Ruling 4: speed without changing results ───────────────────────────────────────────────────────────────────────
// [input, code, flat, mask] recorded from the pre-21b prepare(), which built the strings one character at a time
const PREPARE_CASES = [["","","",""],["/","/","/","0"],["`","`","_","1"],["`${","`${","_${","100"],["\"abc","\"abc","____","1111"],["'a\\","'a\\","___","111"],["/* x","    ","    ","0000"],["// y","    ","    ","0000"],["a = /x\\","a = /x\\","a = /x\\","0000000"],["a = /x\\\ny/","a = /x\\\ny/","a = ___\n__","0000111111"],["return /a/g.test(b)","return /a/g.test(b)","return ____.test(b)","0000000111100000000"],["x = `a${b}c${`d${e}`}`","x = `a${b}c${`d${e}`}`","x = __${b}_${__${e}_}_","0000110000100110000101"],["if (a) /re/.test(x)","if (a) /re/.test(x)","if (a) /re/.test(x)","0000000000000000000"],["a / b / c","a / b / c","a / b / c","000000000"],["`\\`","`\\`","___","111"],["\"\\\n\"","\"\\\n\"","__\n_","1111"],["typeof/x/","typeof/x/","typeof___","000000111"],["é = /é/","é = /é/","é = ___","0000111"],["return`x`/y/","return`x`/y/","return______","000000111111"],["0/a/","0/a/","0/a/","0000"],["{ /a/ }","{ /a/ }","{ ___ }","0011100"],["x = 1 /* c */ / 2 / 3","x = 1         / 2 / 3","x = 1         / 2 / 3","000000000000000000000"],["const s = 'it''s'; // done\nf(/[/]/)","const s = 'it''s';        \nf(/[/]/)","const s = _______;        \nf(_____)","00000000001111111000000000000111110"],["a?.b ? next() : res.status(401)","a?.b ? next() : res.status(401)","a?.b ? next() : res.status(401)","0000000000000000000000000000000"],["x = \"a\" + `b${ {c: 1}.c }` + /d/i.source","x = \"a\" + `b${ {c: 1}.c }` + /d/i.source","x = ___ + __${ {c: 1}.c }_ + ____.source","0000111000110000000000000100011110000000"]];
test('prepare() gives exactly what the old per-character version gave', () => {
  for (const [input, code, flat, mask] of PREPARE_CASES) {
    const r = prepare(input);
    assert.equal(r.code, code, JSON.stringify(input));
    assert.equal(r.flat, flat, JSON.stringify(input));
    assert.equal([...r.mask].join(''), mask, JSON.stringify(input));
  }
});

test('identSet(s).has(n) is the old per-name regex test', () => {
  const samples = ['a.b + c', 'x1 = y$ - _z', 'obj.id ? id : 0', '$$ + a$b', '1abc + abc', 'fn(req.query.q, q2)', 'a .b', '{ id: id }'];
  const names = ['a', 'b', 'c', 'x1', 'y$', '_z', 'id', 'obj', '$$', 'a$b', 'abc', 'q', 'q2', 'req', 'query', 'fn'];
  for (const s of samples) for (const n of names) {
    const old = new RegExp(`(?<![\\w$.])${n.replace(/\$/g, '\\$')}(?![\\w$])`).test(s);
    assert.equal(identSet(s).has(n), old, `${n} in ${s}`);
  }
});

test('the dashboard worker (capped heap) gives the same result as a direct scan', async () => {
  const root = seed({ ...BASE, 'app.js': wardApp("require('./vendor/report.min.js')(app);"), 'vendor/report.min.js': `module.exports = function (app) { ${dumpRoute('app', '/reports/all', 'patients')} };\n` });
  const direct = scanRepo(root, OPTS);
  const viaWorker = await F.scanInWorker(root, OPTS);
  const key = (r) => JSON.stringify({ f: r.findings.map(x => [x.ruleId, x.file, x.line, x.tier || null]), e: r.coverage.auth.entries, h: r.coverage.codeHash, c: [r.coverage.codeAnalysed, r.coverage.codeTotal] });
  assert.equal(key(viaWorker), key(direct));
});
