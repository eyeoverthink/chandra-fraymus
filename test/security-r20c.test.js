// Round 20, third pass (blind review 2, REVIEW2.md): false assurance. Whatever the scanner did not recognise it treated
// as "nothing there": app.route() chains, Fastify, CommonJS member calls into another package, a gate behind an env
// check. Controller rulings: "no findings" is earned per HIPAA control (every route registration modelled and
// resolved for (a)(1)/(d); every call into a sink module followed for (c)(1)); conditional gates are not gates;
// inline numeric casts are sanitizers; Bicep @description text is never a finding; Hono wildcard gates and inline
// API-key gates are gates; Azure Postgres flexible server open to the internet. My own shapes, not the review's.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r20c-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const seed = (files) => { const root = join(SCRATCH, `t${n++}`); for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); } return root; };
const OPTS = { history: false, deps: false };
const L = (...l) => l.join('\n') + '\n';
const main = (r, re) => r.findings.filter(f => f.tier !== 'likely-safe' && re.test(f.ruleId));
const status = (root, r, id) => hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage }).safeguards.find(s => s.id === id);
const AUTH = "const jwt = require('jsonwebtoken');\nmodule.exports = function requireAuth(req, res, next) {\n  try { req.user = jwt.verify(String(req.headers.authorization).slice(7), process.env.PUB, { algorithms: ['RS256'] }); return next(); }\n  catch { return res.status(401).end(); }\n};\n";

// ── app.route() chains are Express core: modelled ──
test('app.route(path).get().delete() chains are endpoints: ungated ones are flagged, gated ones are not', () => {
  const root = seed({ 'auth.js': AUTH, 'server.js': L(
    "const express = require('express');", "const requireAuth = require('./auth');", "const app = express();",
    "app.route('/patients/:id')",
    "  .get((req, res) => res.json(db.patient(req.params.id)))",
    "  .delete((req, res) => res.end());",
    "app.route('/notes/:id').get(requireAuth, (req, res) => res.json({})).put(requireAuth, (req, res) => res.end());",
    "const r = express.Router();", "r.use(requireAuth);", "r.route('/charts/:id').post((req, res) => res.end());", "app.use('/v1', r);") });
  const r = scanRepo(root, OPTS);
  const lines = main(r, /missing-auth/).map(f => f.line).sort((a, b) => a - b);
  assert.deepEqual(lines, [5, 6], JSON.stringify(main(r, /missing-auth/).map(f => f.message)));
  assert.equal(status(root, r, '164.312(a)(1)').status, 'gap');
});

// ── unmodelled frameworks and route registrations: never "no findings" for (a)(1)/(d) ──
// round 30 (ruling 2): Fastify is modelled now (fastify-model.js); its two cases moved to the test below
test('NestJS and unknown route receivers are "unmodelled": (a)(1) and (d) read partially assessed, naming file:line', () => {
  const cases = [
    { 'src/patients.controller.ts': L("import { Controller, Get, Param } from '@nestjs/common';", "@Controller('patients')", "export class PatientsController {", "  @Get(':id')", "  find(@Param('id') id: string) { return this.svc.find(id); }", "}") },
    { 'server.js': L("const svc = require('./my-framework').create();", "svc.get('/patients/:id', (req, res) => res.json({}));") },
  ];
  for (const files of cases) {
    const root = seed(files);
    const r = scanRepo(root, OPTS);
    assert.ok(r.coverage.auth.unmodelled.length > 0, JSON.stringify(r.coverage.auth));
    assert.match(r.coverage.auth.unmodelled[0].file + ':' + r.coverage.auth.unmodelled[0].line, /:\d+$/);
    for (const id of ['164.312(a)(1)', '164.312(d)']) {
      const s = status(root, r, id);
      assert.notEqual(s.status, 'no-findings', `${id} ${JSON.stringify(files).slice(0, 80)}`);
      assert.match(s.summary, /not modelled|unmodelled|framework/i);
    }
    assert.deepEqual(main(r, /missing-auth/), [], 'not claimed as a gap either');
  }
});

test('round 30: the r20c Fastify cases are modelled by Fastify rules (hooks, not Express middleware): an ungated patient read is a gap, a preHandler hook gates', () => {
  const ungated = scanRepo(seed({ 'package.json': '{"name":"f","dependencies":{"fastify":"4.0.0"}}', 'server.js': L("const fastify = require('fastify')({ logger: true });", "fastify.get('/patients/:id', async (request) => db.patient(request.params.id));", "fastify.listen({ port: 3000 });") }), OPTS);
  assert.deepEqual(ungated.coverage.auth.unmodelled, [], JSON.stringify(ungated.coverage.auth));
  assert.deepEqual(ungated.coverage.auth.frameworks, []);
  assert.equal(ungated.coverage.auth.entries.find(e => e.path === '/patients/:id')?.state, 'gap', JSON.stringify(ungated.coverage.auth.entries));
  assert.equal(main(ungated, /missing-auth/).length, 1);
  const hooked = scanRepo(seed({ 'server.js': L("const Fastify = require('fastify');", "const app = Fastify();", "app.addHook('preHandler', async (req, reply) => { if (!req.user) reply.code(401).send(); });", "app.get('/records', async (req) => listRecords(req.user.id));") }), OPTS);
  assert.deepEqual(hooked.coverage.auth.unmodelled, [], JSON.stringify(hooked.coverage.auth));
  const e = hooked.coverage.auth.entries.find(x => x.path === '/records');
  assert.equal(e?.state, 'gated', JSON.stringify(hooked.coverage.auth.entries));
  assert.match(e.why, /preHandler hook/);
});

test('ordinary client calls (axios.get with a config object) are not route registrations', () => {
  const root = seed({ 'client.js': L("const axios = require('axios');", "async function load() { return axios.get('/api/patients', { params: { q: 1 } }); }", "module.exports = load;") });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(r.coverage.auth.unmodelled, []);
});

// ── conditional gates ──
test('a gate applied under a condition is not a gate: its routes are auth unknown and the reason names the condition', () => {
  const shapes = [
    "if (process.env.ENABLE_AUTH) app.use(requireAuth);",
    "if (process.env.NODE_ENV === 'production') {\n  app.use(requireAuth);\n}",
    "process.env.AUTH && app.use(requireAuth);",
    "app.use(process.env.AUTH ? requireAuth : (req, res, next) => next());",
  ];
  for (const g of shapes) {
    const root = seed({ 'auth.js': AUTH, 'server.js': L("const express = require('express');", "const requireAuth = require('./auth');", "const app = express();", g, "app.post('/records', (req, res) => res.end());") });
    const r = scanRepo(root, OPTS);
    const u = r.coverage.auth.unknown.find(x => x.file === 'server.js');
    assert.ok(u, `${g}: ${JSON.stringify(r.coverage.auth)}`);
    assert.match(u.why, /condition|process\.env/i);
    assert.notEqual(status(root, r, '164.312(a)(1)').status, 'no-findings');
  }
  // an unconditional gate inside a setup function still counts
  const ok = seed({ 'auth.js': AUTH, 'server.js': L("const express = require('express');", "const requireAuth = require('./auth');", "const app = express();", "function setup(a) { a.use(requireAuth); }", "setup(app);", "app.use(requireAuth);", "app.post('/records', (req, res) => res.end());") });
  const r2 = scanRepo(ok, OPTS);
  assert.deepEqual(main(r2, /missing-auth/), []);
  assert.equal(r2.coverage.auth.unknownCount, 0);
});

// ── Hono wildcard gate, inline API-key gates ──
test('Hono app.use("/api/*", auth) covers /api routes; an inline API-key check is a gate', () => {
  const hono = seed({ 'src/index.js': L("import { Hono } from 'hono';", "import { jwt } from 'hono/jwt';", "const app = new Hono();", "app.use('/api/*', jwt({ secret: process.env.SECRET }));", "app.post('/api/patients', async (c) => c.json(await save(await c.req.json())));", "app.post('/admin/records', async (c) => c.json({}));", "export default app;") });
  const r = scanRepo(hono, OPTS);
  assert.deepEqual(main(r, /missing-auth/).map(f => f.line), [6]);
  assert.deepEqual(main(r, /jwt\//).map(f => f.line), [], 'hono/jwt pins HS256 itself');
  for (const g of [
    "function apiKey(req, res, next) { if (req.headers['x-api-key'] !== process.env.API_KEY) return res.status(401).end(); next(); }",
    "const apiKey = (req, res, next) => (req.get('x-api-key') === process.env.API_KEY ? next() : res.status(401).end());",
  ]) {
    const root = seed({ 'server.js': L("const express = require('express');", "const app = express();", g, "app.use(apiKey);", "app.post('/records', (req, res) => res.end());") });
    assert.deepEqual(main(scanRepo(root, OPTS), /missing-auth/), [], g);
  }
  // a presence-only check is still not a gate
  const weak = seed({ 'server.js': L("const express = require('express');", "const app = express();", "function apiKey(req, res, next) { if (!req.headers['x-api-key']) return res.status(401).end(); next(); }", "app.use(apiKey);", "app.post('/records', (req, res) => res.end());") });
  assert.equal(main(scanRepo(weak, OPTS), /missing-auth/).length, 1);
});

// ── (c)(1): calls into sink modules must be followed ──
const WS = (pkgs) => ({ 'package.json': '{"name":"m","private":true,"workspaces":["packages/*"]}', ...pkgs });
test('CommonJS member calls and three-package chains into a SQL sink are followed', () => {
  const variants = {
    member: WS({
      'packages/db/package.json': '{"name":"@m/db","main":"index.js"}',
      'packages/db/index.js': "const { Pool } = require('pg');\nconst pool = new Pool();\nfunction runRaw(sql) { return pool.query(sql); }\nmodule.exports = { runRaw };\n",
      'packages/web/package.json': '{"name":"@m/web","main":"index.js"}',
      'packages/web/index.js': L("const express = require('express');", "const db = require('@m/db');", "const app = express();", "app.get('/v', (req, res) => res.json(db.runRaw(\"SELECT * FROM visits WHERE mrn = '\" + req.query.mrn + \"'\")));"),
    }),
    threeHop: WS({
      'packages/db/package.json': '{"name":"@m/db","main":"index.js"}',
      'packages/db/index.js': "const pool = require('./pool');\nexports.runRaw = function runRaw(sql) { return pool.query(sql); };\n",
      'packages/db/pool.js': "const { Pool } = require('pg');\nmodule.exports = new Pool();\n",
      'packages/repo/package.json': '{"name":"@m/repo","main":"index.js"}',
      'packages/repo/index.js': "const db = require('@m/db');\nfunction findByMrn(mrn) {\n  return db.runRaw(\"SELECT * FROM patients WHERE mrn = '\" + mrn + \"'\");\n}\nmodule.exports = { findByMrn };\n",
      'packages/web/package.json': '{"name":"@m/web","main":"index.js"}',
      'packages/web/index.js': L("const express = require('express');", "const repo = require('@m/repo');", "const app = express();", "app.get('/p', (req, res) => res.json(repo.findByMrn(req.query.mrn)));"),
    }),
    reexport: WS({
      'packages/db/package.json': '{"name":"@m/db","main":"index.js"}',
      'packages/db/index.js': "module.exports = require('./impl');\n",
      'packages/db/impl.js': "const { Pool } = require('pg');\nconst pool = new Pool();\nexports.runRaw = (sql) => pool.query(sql);\n",
      'packages/web/package.json': '{"name":"@m/web","main":"index.js"}',
      'packages/web/index.js': L("const express = require('express');", "const db = require('@m/db');", "const app = express();", "app.get('/v', (req, res) => res.json(db.runRaw(`SELECT * FROM visits WHERE mrn = '${req.query.mrn}'`)));"),
    }),
  };
  for (const [k, files] of Object.entries(variants)) {
    const r = scanRepo(seed(files), OPTS);
    assert.ok(main(r, /sql-injection/).some(f => f.file === 'packages/web/index.js' && f.line === 4), `${k}: ${JSON.stringify(main(r, /sql/))} ${JSON.stringify(r.coverage.injection)}`);
  }
});

test('a call into a sink package the scanner cannot follow makes (c)(1) partially assessed, naming the call', () => {
  const root = seed(WS({
    'packages/db/package.json': '{"name":"@m/db","main":"index.js"}',
    'packages/db/index.js': "const { Pool } = require('pg');\nconst pool = new Pool();\nconst ops = {};\nops['run' + 'Raw'] = (sql) => pool.query(sql);\nmodule.exports = ops;\n",
    'packages/web/package.json': '{"name":"@m/web","main":"index.js"}',
    'packages/web/index.js': L("const express = require('express');", "const db = require('@m/db');", "const app = express();", "app.get('/v', require('./auth'), (req, res) => res.json(db.runRaw('SELECT * FROM visits WHERE mrn = ' + req.query.mrn)));"),
    'packages/web/auth.js': AUTH,
  }));
  const r = scanRepo(root, OPTS);
  assert.ok(r.coverage.injection.unresolved.some(u => u.file === 'packages/web/index.js' && u.line === 4), JSON.stringify(r.coverage.injection));
  const c1 = status(root, r, '164.312(c)(1)');
  assert.notEqual(c1.status, 'no-findings');
  assert.match(c1.summary, /could not be followed|not followed/);
});

// ── inline numeric casts ──
test('inline numeric casts in the query are sanitizers; look-alikes stay tainted', () => {
  const root = seed({ 'db.js': "module.exports = { query: (s) => s };\n", 'server.js': L(
    "const express = require('express');", "const db = require('./db');", "const app = express();",
    "app.get('/a', (req, res) => db.query('SELECT * FROM t WHERE id = ' + Number(req.query.id)));",
    "app.get('/b', (req, res) => db.query('SELECT * FROM t WHERE id = ' + parseInt(req.query.id, 10)));",
    "app.get('/c', (req, res) => db.query(`SELECT * FROM t WHERE id = ${parseFloat(req.query.id)}`));",
    "app.get('/d', (req, res) => db.query('SELECT * FROM t WHERE id = ' + +req.query.id));",
    "app.get('/e', (req, res) => db.query('SELECT * FROM t WHERE id = ' + Math.trunc(req.query.id)));",
    "app.get('/f', (req, res) => db.query('SELECT * FROM t WHERE id = ' + (parseInt(req.query.id) || req.query.id)));",
    "app.get('/g', (req, res) => db.query('SELECT * FROM t WHERE id = ' + (Number(req.query.id) ? req.query.id : 0)));",
    "app.get('/h', (req, res) => { const id = req.query.id; if (isNaN(id)) console.warn('nan'); db.query('SELECT * FROM t WHERE id = ' + id); });") });
  const lines = main(scanRepo(root, OPTS), /sql-injection/).map(f => f.line).sort((a, b) => a - b);
  assert.deepEqual(lines, [9, 10, 11]);
});

// ── IaC precision and the Postgres flexible server rule ──
test('a Bicep @description string is never a finding; Postgres flexible server public access with an open firewall rule is', () => {
  const r = scanRepo(seed({ 'main.bicep': L(
    "@description('Set allowBlobPublicAccess: true only for public assets; minimumTlsVersion: TLS1_0 is refused')",
    "param publicAssets bool = false",
    "resource pg 'Microsoft.DBforPostgreSQL/flexibleServers@2023-03-01-preview' = {",
    "  name: 'clinic-pg'",
    "  properties: {",
    "    network: {",
    "      publicNetworkAccess: 'Enabled'",
    "    }",
    "  }",
    "}",
    "resource fw 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2023-03-01-preview' = {",
    "  parent: pg",
    "  name: 'all'",
    "  properties: {",
    "    startIpAddress: '0.0.0.0'",
    "    endIpAddress: '255.255.255.255'",
    "  }",
    "}") }), OPTS);
  const m = main(r, /^(?:iac|tls)\//);
  assert.ok(!m.some(f => f.line === 1), JSON.stringify(m.map(f => `${f.line}:${f.ruleId}`)));
  assert.ok(m.some(f => f.line === 7 && f.ruleId === 'iac/public-database'));
  const tf = scanRepo(seed({ 'azure.tf': L(
    'resource "azurerm_postgresql_flexible_server" "pg" {',
    '  name = "clinic-pg"',
    '  public_network_access_enabled = true',
    '}',
    'resource "azurerm_postgresql_flexible_server_firewall_rule" "all" {',
    '  server_id = azurerm_postgresql_flexible_server.pg.id',
    '  start_ip_address = "0.0.0.0"',
    '  end_ip_address = "255.255.255.255"',
    '}',
    'resource "azurerm_postgresql_flexible_server" "private" {',
    '  public_network_access_enabled = true',
    '}') }), OPTS);
  const t = main(tf, /^iac\//);
  assert.ok(t.some(f => f.line === 3 && f.ruleId === 'iac/public-database'), JSON.stringify(t.map(f => `${f.line}:${f.ruleId}`)));
  // REVIEW3 ruling 3 (fourth pass): public network access on a database server is a finding on its own
  assert.ok(t.some(f => f.line === 11 && f.ruleId === 'iac/public-database'), 'public network access alone is a finding');
});

// ── the invariant over every r20/r20b/r20c fixture ──
test('invariant: no control reads "no findings" while the scan reported an unmodelled route, framework or unresolved sink call for it', () => {
  const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
  const roots = [];
  for (const set of ['security-r20', 'security-r20c']) { let ds = []; try { ds = readdirSync(join(FIX, set)); } catch { /* none */ } for (const d of ds) if (statSync(join(FIX, set, d)).isDirectory()) roots.push(join(FIX, set, d)); }
  assert.ok(roots.length >= 6, `fixtures found: ${roots.length}`);
  let guarded = 0;
  for (const root of roots) {
    const r = scanRepo(root, OPTS);
    const h = hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage });
    const authOpen = (r.coverage.auth?.unmodelled?.length || 0) + (r.coverage.auth?.frameworks?.length || 0) + (r.coverage.auth?.unknownCount || 0);
    const sinkOpen = r.coverage.injection?.unresolved?.length || 0;
    for (const s of h.safeguards) {
      if ((s.id === '164.312(a)(1)' || s.id === '164.312(d)') && authOpen) { guarded++; assert.notEqual(s.status, 'no-findings', `${root} ${s.id}`); }
      if (s.id === '164.312(c)(1)' && sinkOpen) { guarded++; assert.notEqual(s.status, 'no-findings', `${root} ${s.id}`); }
    }
  }
  assert.ok(guarded >= 4, `the invariant was exercised (${guarded})`);
});
