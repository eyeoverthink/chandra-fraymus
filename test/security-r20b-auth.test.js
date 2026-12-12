// Round 20, second pass (blind review of sec-r20-fix, REVIEW.md): missing auth was found only for a router exported
// from its own file and mounted directly. Same-file routers, nested router.use('/a', child) mounts, a router mounted
// before the gate, and Koa routers were missed, and the HIPAA map then read "no findings" for 164.312(a)(1).
// Controller ruling 1: one router mount graph. An endpoint is gated only if a gate sits on its own path from the app
// root; a mount the scanner cannot resolve makes the endpoint "auth unknown", and (a)(1) is then never "no findings".
// These are my own variants (the review's targets were not opened).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r20b-auth-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
function seed(files) {
  const root = join(SCRATCH, `t${n++}`);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}
const OPTS = { history: false, deps: false };
const AUTH = { 'auth.js': "module.exports = function requireAuth(req, res, next) {\n  if (!req.user) return res.status(401).end();\n  next();\n};\n" };
const scan = (files) => { const root = seed({ ...AUTH, ...files }); const r = scanRepo(root, OPTS); return { root, r, ma: r.findings.filter(f => f.ruleId === 'express/missing-auth' && f.tier !== 'likely-safe') }; };
const flagged = (ma, file, line) => ma.some(f => f.file === file && f.line === line);
const L = (...lines) => lines.join('\n') + '\n';

test('same file: sibling routers; only the router that mounts the gate is covered', () => {
  const { ma } = scan({ 'app.js': L(
    "const express = require('express');",
    "const requireAuth = require('./auth');",
    "const app = express();",
    "const mine = express.Router();",
    "const all = express.Router();",
    "mine.use(requireAuth);",
    "mine.get('/:id', (req, res) => res.json(db.appointment(req.params.id)));",
    "all.get('/all', (req, res) => res.json(db.query('SELECT * FROM appointments')));",
    "app.use('/appointments/mine', mine);",
    "app.use('/appointments', all);",
    "module.exports = app;") });
  assert.ok(flagged(ma, 'app.js', 8), JSON.stringify(ma.map(f => f.line)));
  assert.ok(!flagged(ma, 'app.js', 7));
});

test('nested three levels, same file: ungated leaf is flagged with its full path; a gate at the parent mount covers it', () => {
  const body = (gate) => L(
    "const express = require('express');",
    "const requireAuth = require('./auth');",
    "const app = express();",
    "const api = express.Router();",
    "const clinic = express.Router();",
    "const patients = express.Router();",
    "patients.get('/:id', (req, res) => res.json({}));",
    "patients.post('/:id/notes', (req, res) => res.end());",
    "clinic.use('/patients', patients);",
    `api.use('/clinic', ${gate ? 'requireAuth, ' : ''}clinic);`,
    "app.use('/api', api);",
    "module.exports = app;");
  const open = scan({ 'app.js': body(false) }).ma;
  assert.ok(flagged(open, 'app.js', 7) && flagged(open, 'app.js', 8), JSON.stringify(open.map(f => f.line)));
  assert.match(open.find(f => f.line === 7).message, /\/api\/clinic\/patients\/:id/);
  assert.deepEqual(scan({ 'app.js': body(true) }).ma, []);
});

test('a gate on only one child covers that child; its sibling under the same parent is flagged', () => {
  const { ma } = scan({ 'app.js': L(
    "const express = require('express');",
    "const requireAuth = require('./auth');",
    "const app = express();",
    "const v1 = express.Router();",
    "const labs = express.Router();",
    "const records = express.Router();",
    "labs.use(requireAuth);",
    "labs.post('/orders', (req, res) => res.end());",
    "records.post('/', (req, res) => res.end());",
    "v1.use('/labs', labs);",
    "v1.use('/records', records);",
    "app.use('/v1', v1);") });
  assert.ok(flagged(ma, 'app.js', 9));
  assert.ok(!flagged(ma, 'app.js', 8));
});

test('order matters: a child mounted before router.use(gate) is not covered; routes after the gate are', () => {
  const { ma } = scan({
    'routes/admin.js': L(
      "const express = require('express');",
      "const requireAuth = require('../auth');",
      "const router = express.Router();",
      "const records = express.Router();",
      "records.get('/:id', (req, res) => res.json({}));",
      "router.use('/records', records);",
      "router.use(requireAuth);",
      "router.post('/users', (req, res) => res.end());",
      "module.exports = router;"),
    'app.js': L("const express = require('express');", "const app = express();", "app.use('/admin', require('./routes/admin'));"),
  });
  assert.ok(flagged(ma, 'routes/admin.js', 5), JSON.stringify(ma.map(f => `${f.file}:${f.line}`)));
  assert.ok(!flagged(ma, 'routes/admin.js', 8));
});

test('across files, nested: a gate on the app mount covers every router below it; without it they are flagged', () => {
  const files = (gate) => ({
    'routes/patients.js': L("const { Router } = require('express');", "const r = Router();", "r.get('/:id', (req, res) => res.json({}));", "module.exports = r;"),
    'routes/index.js': L("const { Router } = require('express');", "const router = Router();", "router.use('/patients', require('./patients'));", "module.exports = router;"),
    'app.js': L("const express = require('express');", "const requireAuth = require('./auth');", "const app = express();", `app.use('/api', ${gate ? 'requireAuth, ' : ''}require('./routes'));`),
  });
  assert.deepEqual(scan(files(true)).ma, []);
  assert.ok(flagged(scan(files(false)).ma, 'routes/patients.js', 3));
});

test('a router built by a factory and mounted with require(...)(db) is followed', () => {
  const files = (gate) => ({
    'routes/charts.js': L("const express = require('express');", "module.exports = (db) => {", "  const r = express.Router();", "  r.get('/patients/:id/chart', (req, res) => res.json(db.chart(req.params.id)));", "  return r;", "};"),
    'app.js': L("const express = require('express');", "const requireAuth = require('./auth');", "const app = express();", `app.use('/api', ${gate ? 'requireAuth, ' : ''}require('./routes/charts')(db));`),
  });
  assert.deepEqual(scan(files(true)).ma, []);
  assert.ok(flagged(scan(files(false)).ma, 'routes/charts.js', 4));
});

test('routes registered on an app handed to a function: a gate registered on the app before the call covers them', () => {
  const files = (gateFirst) => ({
    'routes.js': L("module.exports = function register(app) {", "  app.post('/records', (req, res) => res.end());", "};"),
    'app.js': L("const express = require('express');", "const requireAuth = require('./auth');", "const app = express();",
      ...(gateFirst ? ["app.use(requireAuth);", "require('./routes')(app);"] : ["require('./routes')(app);", "app.use(requireAuth);"])),
  });
  assert.deepEqual(scan(files(true)).ma, []);
  assert.ok(flagged(scan(files(false)).ma, 'routes.js', 2));
});

test('Koa: an ungated router next to a gated one is flagged; the gated one is not', () => {
  const { ma } = scan({ 'koa-app.js': L(
    "const Koa = require('koa');",
    "const Router = require('@koa/router');",
    "const app = new Koa();",
    "async function requireUser(ctx, next) { if (!ctx.state.user) ctx.throw(401); await next(); }",
    "const secure = new Router({ prefix: '/patients' });",
    "const open = new Router({ prefix: '/visits' });",
    "secure.use(requireUser);",
    "secure.get('/:id', async (ctx) => { ctx.body = await db.patient(ctx.params.id); });",
    "open.get('/:id', async (ctx) => { ctx.body = await db.visit(ctx.params.id); });",
    "app.use(secure.routes());",
    "app.use(open.routes());") });
  assert.ok(flagged(ma, 'koa-app.js', 9), JSON.stringify(ma.map(f => f.line)));
  assert.ok(!flagged(ma, 'koa-app.js', 8));
});

test('an unresolvable mount makes its endpoints "auth unknown": no finding, and HIPAA (a)(1) is never "no findings"', () => {
  const cases = [
    // dynamic require of a computed path: any router file may be mounted there
    { 'routes/patients.js': L("const express = require('express');", "const r = express.Router();", "r.get('/patients/:id', (req, res) => res.json({}));", "module.exports = r;"),
      'app.js': L("const express = require('express');", "const fs = require('fs');", "const app = express();", "for (const f of fs.readdirSync(__dirname + '/routes')) app.use('/api', require('./routes/' + f));") },
    // a router passed through a function the scanner cannot see
    { 'app.js': L("const express = require('express');", "const wrap = require('some-wrapper');", "const app = express();", "const r = express.Router();", "r.get('/patients/:id', (req, res) => res.json({}));", "app.use('/api', wrap(r));") },
  ];
  for (const files of cases) {
    const { root, r, ma } = scan(files);
    assert.deepEqual(ma.map(f => `${f.file}:${f.line}`), [], 'not claimed as a gap');
    assert.ok(r.coverage.auth && r.coverage.auth.unknown.length >= 1, JSON.stringify(r.coverage.auth));
    assert.ok(r.notes.some(x => /auth unknown/.test(x)));
    const h = hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage });
    const a1 = h.safeguards.find(s => s.id === '164.312(a)(1)');
    assert.notEqual(a1.status, 'no-findings');
    assert.match(a1.summary, /auth|authentication/i);
  }
});

test('a fully resolved, fully gated app can still read "no scanner findings" for (a)(1)', () => {
  const { root, r, ma } = scan({ 'app.js': L("const express = require('express');", "const requireAuth = require('./auth');", "const app = express();", "const r = express.Router();", "r.get('/patients/:id', (req, res) => res.json({}));", "app.use('/api', requireAuth, r);") });
  assert.deepEqual(ma, []);
  assert.equal(r.coverage.auth.unknown.length, 0);
  assert.equal(hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage }).safeguards.find(s => s.id === '164.312(a)(1)').status, 'inventory-needs-confirmation'); // round 21 ruling 1: the best automatic status; a person confirms the inventory
});
