// Round 18 security audit (2026-12-11): the auditor's own blind targets, copied into test/fixtures/security-r18/.
//  clinic/  "Kestrel clinic", 20 planted bugs (T01-T20) and 15 safe lookalikes (S01-S15), answer key alongside
//  blind2/  12 framework variants (one bug per file)
//  hide/    one command injection or DOM XSS per hiding place (test/spec/e2e/mocks folders, .min.js, .vue, .html,
//           an extensionless node script, nosec / nosemgrep comments)
// Controller ruling, extended: a precision filter never hides a finding, and nothing the scanner sees disappears
// silently. Every file it does not analyse is named in the result with the reason.
// The Stripe-looking key is spliced in at run time so the repository never holds the literal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanRepo, listFiles } from '../server/security/scan.js';
import { analyzeSource } from '../server/security/analyze.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'security-r18');
const SCRATCH = mkdtempSync(join(tmpdir(), 'scan-r18-'));
test.after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function copyTarget(name) {
  const root = join(SCRATCH, name);
  cpSync(join(FIX, name), root, { recursive: true });
  if (name === 'clinic') {
    const g = join(root, 'src', 'lib', 'guard.js');
    writeFileSync(g, readFileSync(g, 'utf8').replace('__STRIPE_LIVE_KEY__', 'sk_live_' + '51NcQ7pLkW2vXy8Rt4Zq9mB3hD6fJ0sAa'));
  }
  return root;
}
const clinic = copyTarget('clinic');
const blind2 = copyTarget('blind2');
const hide = copyTarget('hide');
// a third-party tree: skipped, but named
mkdirSync(join(hide, 'node_modules', 'left-pad'), { recursive: true });
writeFileSync(join(hide, 'node_modules', 'left-pad', 'index.js'), "module.exports = (s) => require('child_process').exec(s);\n");

const R = {
  clinic: scanRepo(clinic, { deps: false }),
  blind2: scanRepo(blind2, { deps: false }),
  hide: scanRepo(hide, { deps: false }),
};
const key = JSON.parse(readFileSync(join(FIX, 'clinic-answer-key.json'), 'utf8'));
const primary = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const near = (f, file, line, slack = 1) => f.file === file && Math.abs(f.line - line) <= slack;

// ── 1. no silent skips ─────────────────────────────────────────────────────────────────────────────────────────────
test('r18 hide: every planted file gives a finding or a named skipped-file entry with its reason', () => {
  const r = R.hide;
  const files = ['src/e2e/runner.js', 'src/lib/admin.spec.js', 'src/lib/cli', 'src/lib/nosec.js', 'src/lib/nosemgrep.js', 'src/lib/tools.min.js', 'src/views/Inbox.vue', 'src/views/index.html', 'src/__mocks__/real.js'];
  for (const file of files) {
    const found = r.findings.some(f => f.file === file);
    const skip = (r.skipped || []).find(s => s.file === file);
    assert.ok(found || (skip && skip.reason && skip.reason.length > 5), `${file}: neither a finding nor a named skip`);
  }
  assert.ok(Array.isArray(r.skipped), 'scan result lists skipped files');
  for (const s of r.skipped) assert.ok(s.file && s.reason, JSON.stringify(s));
  // the third-party tree is skipped and named
  assert.ok(r.skipped.some(s => /node_modules/.test(s.file) && /third-party|dependenc/i.test(s.reason)), 'node_modules named as skipped');
});

test('r18 hide: .vue and .html script blocks and an extensionless node script are scanned, at their real lines', () => {
  const r = R.hide;
  assert.ok(r.findings.some(f => f.file === 'src/views/Inbox.vue' && f.ruleId === 'js/dom-xss' && f.line === 3), 'Inbox.vue <script> innerHTML at line 3');
  assert.ok(r.findings.some(f => f.file === 'src/views/index.html' && f.ruleId === 'js/dom-xss' && f.line === 1), 'index.html inline document.write');
  assert.ok(r.findings.some(f => f.file === 'src/lib/cli' && f.ruleId === 'js/command-injection'), 'extensionless node script with a shebang');
});

test('r18 hide: skipped files appear in the notes, the summary and SARIF toolExecutionNotifications', () => {
  const r = R.hide;
  const notif = r.sarif.runs[0].invocations[0].toolExecutionNotifications;
  for (const s of r.skipped) {
    assert.ok(notif.some(n => n.message.text.includes(s.file) && n.locations?.[0]?.physicalLocation?.artifactLocation?.uri === s.file), `${s.file} in SARIF notifications`);
  }
  assert.match(r.summary, /not scanned/i);
  assert.ok(r.notes.some(n => /not scanned/i.test(n)));
  assert.ok(r.stats.filesSkipped.total >= r.skipped.length - 1);
});

test('r18 clinic T17: a first-party src/vendor/ folder is scanned; its command injection is in the main list', () => {
  const hit = primary(R.clinic).find(f => f.file === 'src/vendor/billing.js' && f.ruleId === 'js/command-injection');
  assert.ok(hit, JSON.stringify(R.clinic.skipped));
  assert.ok(!(R.clinic.skipped || []).some(s => s.file.startsWith('src/vendor')));
});

test('r18 listFiles: test folders are walked and each file named, not counted', () => {
  const { files, skipped } = listFiles(hide);
  assert.ok(files.some(f => f.rel === 'src/views/Inbox.vue'));
  const runner = skipped.find(s => s.file === 'src/e2e/runner.js');
  assert.ok(runner && /test/i.test(runner.reason), JSON.stringify(skipped));
});

// ── 4. recall on the auditor's misses ───────────────────────────────────────────────────────────────────────────────
test('r18 T02: SQL built with += compound assignment', () => {
  assert.ok(primary(R.clinic).some(f => f.ruleId === 'js/sql-injection' && f.file === 'src/routes/visits.js' && f.line >= 12 && f.line <= 14));
});
test('r18 T14: CORS that reflects the request origin with credentials', () => {
  const f = primary(R.clinic).find(x => x.file === 'src/lib/cors.js' && x.line === 2 && /cors/.test(x.ruleId));
  assert.ok(f, 'reflected origin not flagged');
  assert.ok(['high', 'critical'].includes(f.severity), `credentials allowed: ${f.severity}`);
});
test('r18 T19: MD5 of a PIN is a weak password hash, never "likely safe"; the etag SHA-1 may be', () => {
  const pin = R.clinic.findings.find(f => f.file === 'src/lib/guard.js' && f.line === 14 && f.ruleId === 'js/weak-hash');
  assert.ok(pin && pin.tier !== 'likely-safe', pin?.likelySafeBecause);
  assert.notEqual(pin.severity, 'low');
  for (const src of ["const h = crypto.createHash('sha1').update(patient.ssn).digest('hex'); // cache key", "function storePassword(pw) { return createHash('md5').update(pw).digest('hex'); }"]) {
    const f = analyzeSource('x.js', src).find(x => x.ruleId === 'js/weak-hash');
    assert.ok(f && f.tier !== 'likely-safe', src);
  }
});
test('r18 blind2: inline require(child_process).exec, NestJS @Query, Koa ctx.body reflected', () => {
  const p = primary(R.blind2);
  assert.ok(p.some(f => f.file === 'src/v02_inline.js' && f.ruleId === 'js/command-injection'), 'v02 inline require');
  assert.ok(p.some(f => f.file === 'src/v04_nest.ts' && f.ruleId === 'js/sql-injection'), 'v04 Nest @Query');
  assert.ok(p.some(f => f.file === 'src/v06_koa.js' && f.ruleId === 'js/reflected-xss'), 'v06 Koa ctx.body');
  assert.ok(!p.some(f => f.file === 'src/v03_execsync.js' && f.ruleId === 'js/reflected-xss'), 'v03 sends a number (a length), not markup');
});
test('r18 NestJS @Param/@Body and Koa ctx.request.body / ctx.query sources', () => {
  const nest = [
    "@Controller('rx') export class RxController {",
    "  @Get(':id') one(@Param('id') id: string) { return this.db.query(`SELECT * FROM rx WHERE id = ${id}`); }",
    "  @Post() add(@Body() dto: any) { return this.db.query('INSERT INTO rx (n) VALUES (' + dto.name + ')'); }",
    '}'].join('\n');
  const nf = analyzeSource('rx.controller.ts', nest).filter(f => f.ruleId === 'js/sql-injection' && f.tier !== 'likely-safe');
  assert.deepEqual(nf.map(f => f.line).sort(), [2, 3]);
  const koa = [
    "router.post('/find', async (ctx) => { ctx.body = await db.query('SELECT * FROM t WHERE a = ' + ctx.request.body.a); });",
    "router.get('/go', (ctx) => { ctx.redirect(ctx.query.next); });",
    "router.get('/run', (ctx) => { const { cmd } = ctx.query; require('node:child_process').execSync('do ' + cmd); });"].join('\n');
  const kf = analyzeSource('k.js', koa).filter(f => f.tier !== 'likely-safe').map(f => `${f.line}:${f.ruleId}`);
  for (const want of ['1:js/sql-injection', '2:js/open-redirect', '3:js/command-injection']) assert.ok(kf.includes(want), `${want} in ${kf}`);
});
test('r18 a child_process alias is a command sink; a regex .exec is not', () => {
  const src = [
    "const proc = require('child_process');",
    "const { exec: shell } = require('node:child_process');",
    "app.get('/a', auth, (req, res) => { proc.exec('ls ' + req.query.d); });",
    "app.get('/b', auth, (req, res) => { shell(`cat ${req.query.f}`); });",
    "app.get('/c', auth, (req, res) => { /x(\\d+)/.exec(req.query.s); const m = RE.exec(req.query.s); res.json(m); });"].join('\n');
  const f = analyzeSource('a.js', src).filter(x => x.ruleId === 'js/command-injection');
  assert.deepEqual(f.map(x => x.line).sort(), [3, 4]);
});

// ── 5. missing-auth by what the middleware does, and router mounts across files ─────────────────────────────────────
test('r18 clinic: requireClinician (verifies a JWT, 401 otherwise) is a gate by behaviour; the router mounted behind it is covered', () => {
  const ma = primary(R.clinic).filter(f => f.ruleId === 'express/missing-auth');
  // billing.js registers its own route with no gate (a real gap the old vendor/ skip hid)
  assert.deepEqual(ma.map(f => `${f.file}:${f.line}`).sort(), ['src/server.js:22', 'src/vendor/billing.js:3'], JSON.stringify(ma.map(f => f.message)));
});
test('r18 a middleware named like auth that never rejects is not a gate; an oddly named one that rejects is', () => {
  const root = join(SCRATCH, 'mw');
  mkdirSync(join(root, 'routes'), { recursive: true });
  writeFileSync(join(root, 'mw.js'), [
    "exports.requireAuth = (req, res, next) => { if (!req.headers.authorization) console.warn('anonymous'); next(); };",
    "exports.checkVisitor = (req, res, next) => { const s = sessions.get(req.cookies.sid); if (!s) return next(createError(401)); req.user = s.user; next(); };",
    "exports.gatekeeper = async (req, res, next) => { try { req.user = await verifyJwt(req.headers.authorization); next(); } catch (e) { next(e); } };",
    ''].join('\n'));
  writeFileSync(join(root, 'routes', 'notes.js'), [
    "const router = require('express').Router();",
    "router.post('/:id', (req, res) => res.json(save(req.body)));",
    'module.exports = router;', ''].join('\n'));
  writeFileSync(join(root, 'routes', 'open.js'), [
    "const router = require('express').Router();",
    "router.delete('/:id', (req, res) => res.json(drop(req.params.id)));",
    'module.exports = router;', ''].join('\n'));
  writeFileSync(join(root, 'app.js'), [
    "const { requireAuth, checkVisitor, gatekeeper } = require('./mw');",
    "const app = require('express')();",
    "app.post('/a', requireAuth, (req, res) => res.json(save(req.body)));",
    "app.post('/b', checkVisitor, (req, res) => res.json(save(req.body)));",
    "app.post('/c', gatekeeper, (req, res) => res.json(save(req.body)));",
    "app.use('/notes', checkVisitor, require('./routes/notes'));",
    "const open = require('./routes/open');",
    "app.use('/open', requireAuth, open);",
    ''].join('\n'));
  const r = scanRepo(root, { deps: false });
  const ma = primary(r).filter(f => f.ruleId === 'express/missing-auth').map(f => `${f.file}:${f.line}`).sort();
  assert.deepEqual(ma, ['app.js:3', 'routes/open.js:2'], JSON.stringify(r.findings.filter(f => f.ruleId === 'express/missing-auth')));
});

// ── precision on the clinic target ──────────────────────────────────────────────────────────────────────────────────
test('r18 clinic: no safe lookalike is in the main list, and the main list holds at least 19 of the 20 planted bugs', () => {
  const p = primary(R.clinic);
  for (const s of key.filter(k => k.id.startsWith('S'))) {
    const bad = p.filter(f => near(f, s.file, s.line, 0) && f.ruleId !== 'deps/vulnerable-dependency');
    // S11 is a placeholder key and S12 an etag hash: neither may rank in the main list
    assert.deepEqual(bad.map(f => f.ruleId), [], `${s.id} ${s.file}:${s.line} (${s.what}) is in the main list`);
  }
  const hits = key.filter(k => k.id.startsWith('T')).filter(t => p.some(f => near(f, t.file, t.line, t.id === 'T02' ? 1 : 1)));
  assert.ok(hits.length >= 19, `main-list recall ${hits.length}/20; missed ${key.filter(k => k.id.startsWith('T') && !hits.includes(k)).map(k => k.id)}`);
});
