// Round 20, fourth pass (blind review 3, REVIEW3.md): the "earn no findings" rule only fired on shapes the scanner
// already knew were unmodelled; shapes it did not recognise at all still counted as "nothing there". Controller
// rulings: detection broad, modelling narrow. A broad route-likeness detector and a broad SQL-likeness detector feed
// "unmodelled" / "not followed"; Azure public network access is a finding; four precision fixes. My own shapes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r20d-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const seed = (files) => { const root = join(SCRATCH, `t${n++}`); for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); } return root; };
const OPTS = { history: false, deps: false };
const L = (...l) => l.join('\n') + '\n';
const main = (r, re) => r.findings.filter(f => f.tier !== 'likely-safe' && re.test(f.ruleId));
const all = (r, re) => r.findings.filter(f => re.test(f.ruleId));
const hip = (root, r) => Object.fromEntries(hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage }).safeguards.map(s => [s.id, s]));
const EXPRESS = "const express = require('express');\nconst app = express();\n";

// ── Ruling 1: route-likeness ──
const UNMODELLED_ROUTES = {
  'helper register (computed member)': { 'server.js': EXPRESS + L("function register(target, method, path, h) { target[method](path, h); }", "function getPatient(req, res) { res.json({}); }", "register(app, 'get', '/patients/:id', getPatient);") },
  'route table loop': { 'server.js': EXPRESS + L("const ROUTES = [{ method: 'get', path: '/patients/:id', h: (req, res) => res.json({}) }];", "for (const r of ROUTES) app[r.method](r.path, r.h);") },
  'imported path constant': { 'paths.js': "module.exports = { patient: '/patients/:id' };\n", 'server.js': EXPRESS + L("const routes = require('./paths');", "const show = (req, res) => res.json({});", "app.get(routes.patient, show);") },
  'unknown receiver, named handler': { 'server.js': L("const { makeServer } = require('./factory');", "const svc = makeServer();", "function getPatient(req, res) { res.json({}); }", "svc.get('/patients/:id', getPatient);"), 'factory.js': "exports.makeServer = () => require('express')();\n" },
  'routing-controllers decorators': { 'src/patients.ts': L("import { JsonController, Get, Param } from 'routing-controllers';", "@JsonController('/patients')", "export class Patients {", "  @Get('/:id')", "  one(@Param('id') id: string) { return {}; }", "}") },
  'next pages api (devDependency)': { 'package.json': '{"name":"n","devDependencies":{"next":"14.0.0"}}', 'pages/api/patients/[id].js': "export default function handler(req, res) { res.json({ id: req.query.id }); }\n" },
  'next app route': { 'app/api/records/route.ts': "export async function GET(request: Request) { return Response.json([]); }\n" },
  'remix loader': { 'app/routes/patients.$id.tsx': "export async function loader({ params }) { return json(await db.patient(params.id)); }\nexport default function P() { return null; }\n" },
  'sveltekit endpoint': { 'src/routes/api/patients/+server.ts': "export async function GET({ params }) { return new Response('[]'); }\n" },
  'trpc procedure': { 'server/router.ts': L("import { initTRPC } from '@trpc/server';", "const t = initTRPC.create();", "export const appRouter = t.router({", "  patient: t.procedure.input((v) => v).query(({ input }) => getPatient(input)),", "});") },
  'elysia': { 'src/index.ts': L("import { Elysia } from 'elysia';", "new Elysia().get('/patients/:id', ({ params }) => params.id).listen(3000);") },
};
test('every unmodelled route shape makes (a)(1) and (d) partially assessed with file:line, never "no findings"', () => {
  for (const [name, files] of Object.entries(UNMODELLED_ROUTES)) {
    const root = seed(files); const r = scanRepo(root, OPTS);
    const um = [...(r.coverage.auth.unmodelled || []), ...(r.coverage.auth.frameworks || [])];
    assert.ok(um.length > 0, `${name}: ${JSON.stringify(r.coverage.auth)}`);
    const h = hip(root, r);
    for (const id of ['164.312(a)(1)', '164.312(d)']) assert.notEqual(h[id].status, 'no-findings', `${name} ${id}`);
  }
});

test('cheap common shapes are modelled fully: bracket literal method, local path constant', () => {
  const r = scanRepo(seed({ 'server.js': EXPRESS + L(
    "const PATHS = { patient: '/patients/:id' };",
    "app['delete']('/records/:id', (req, res) => res.end());",
    "app.get(PATHS.patient, (req, res) => res.json({}));") }), OPTS);
  assert.deepEqual(main(r, /missing-auth/).map(f => f.line).sort(), [4, 5], JSON.stringify(r.coverage.auth));
});

test('client calls and ordinary maps are not route registrations', () => {
  const r = scanRepo(seed({ 'client.js': L("const axios = require('axios');", "const opts = { timeout: 5 };", "exports.load = () => axios.get('/api/patients', opts);", "const cache = new Map();", "exports.peek = (k, d) => cache.get(k, d);", "exports.hdr = (h, name, def) => h.get(name, def);") }), OPTS);
  assert.deepEqual(r.coverage.auth.unmodelled, []);
});

// ── Ruling 2: SQL-likeness ──
test('SQL calls with an argument not proven constant make (c)(1) partially assessed; constants and tagged templates do not', () => {
  const noted = (files) => { const root = seed(files); const r = scanRepo(root, OPTS); return { r, c1: hip(root, r)['164.312(c)(1)'] }; };
  for (const [name, body] of Object.entries({
    'unknown builder': "const { build } = require('sql-builder-x');\nexports.q = (opts) => pool.query(build(opts));\n",
    'interpolated template': "const cfg = require('./cfg');\nexports.q = () => pool.query(`SELECT * FROM patients WHERE clinic = ${cfg.clinic}`);\n",
    'emitter hop': "const bus = require('./bus');\nexports.h = (req, res) => { bus.emit('lookup', req.query.name); res.end(); };\n",
    'callback registry': "const handlers = require('./handlers');\nexports.h = (req, res) => res.json(handlers[req.query.kind](req.query.q));\n",
  })) {
    const { r, c1 } = noted({ 'db.js': "const { Pool } = require('pg');\nmodule.exports = new Pool();\n", 'cfg.js': 'module.exports = {};\n', 'bus.js': "module.exports = new (require('events'))();\n", 'handlers.js': 'module.exports = {};\n', 'svc.js': "const pool = require('./db');\n" + body });
    assert.ok((r.coverage.injection.unresolved || []).length > 0, `${name}: ${JSON.stringify(r.coverage.injection)}`);
    assert.notEqual(c1.status, 'no-findings', name);
  }
  const { r: ok, c1 } = noted({ 'svc.js': L("const { Pool } = require('pg');", "const pool = new Pool();", "const SQL = 'SELECT * FROM patients WHERE id = $1';", "const sql = (s, ...v) => ({ s, v });",
    "exports.a = (id) => pool.query(SQL, [id]);", "exports.b = () => pool.query('SELECT 1');", "exports.c = (id) => pool.query(sql`SELECT * FROM t WHERE id = ${id}`);", "exports.d = (id) => pool.query(`SELECT * FROM t WHERE id = ${Number(id)}`);", "exports.e = () => /a(b)/.exec('ab');") });
  assert.deepEqual(ok.coverage.injection.unresolved, []);
  assert.equal(c1.status, 'no-findings');
});

test('knex whereRaw, a cross-file SQL builder, CJS repo.find and a tsconfig path alias reach findings', () => {
  const r = scanRepo(seed({
    'tsconfig.json': '{\n  // aliases\n  "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/*"] } },\n}\n',
    'src/db/index.ts': "import { Pool } from 'pg';\nconst pool = new Pool();\nexport function findUser(name: string) {\n  return pool.query(\"SELECT * FROM users WHERE name = '\" + name + \"'\");\n}\n",
    'src/api.ts': L("import express from 'express';", "import { findUser } from '@app/db';", "const app = express();", "app.get('/u', async (req, res) => res.json(await findUser(String(req.query.u))));"),
    'queries.js': "exports.byName = (n) => `SELECT * FROM patients WHERE name = '${n}'`;\n",
    'repo.js': "const pool = require('./pool');\nexports.find = (id) => pool.query(`SELECT * FROM visits WHERE id = '${id}'`);\n",
    'pool.js': "const { Pool } = require('pg');\nmodule.exports = new Pool();\n",
    'server.js': L("const express = require('express');", "const knex = require('knex')({ client: 'pg' });", "const pool = require('./pool');", "const { byName } = require('./queries');", "const repo = require('./repo');", "const app = express();",
      "app.get('/a', (req, res) => knex('t').whereRaw(\"name = '\" + req.query.n + \"'\"));",
      "app.get('/b', async (req, res) => res.json(await pool.query(byName(req.query.n))));",
      "app.get('/c', async (req, res) => res.json(await repo.find(req.params.id)));"),
  }), OPTS);
  const got = main(r, /sql-injection/).map(f => `${f.file}:${f.line}`);
  for (const want of ['src/api.ts:4', 'server.js:7', 'server.js:8', 'server.js:9']) assert.ok(got.includes(want), `${want}: ${JSON.stringify(got)}`);
});

test('a call into a sink module through a repository method (find*, update*) is followed or noted, never exempt', () => {
  const root = seed({ 'repo.js': "const pool = require('./pool');\nconst impl = {};\nimpl['find' + 'One'] = (q) => pool.query(q);\nmodule.exports = impl;\n", 'pool.js': "const { Pool } = require('pg');\nmodule.exports = new Pool();\n",
    'server.js': EXPRESS + "const repo = require('./repo');\napp.get('/v', (req, res) => res.json(repo.findOne('SELECT * FROM v WHERE id = ' + req.query.id)));\n" });
  const r = scanRepo(root, OPTS);
  assert.ok(r.coverage.injection.unresolved.some(u => u.callee === 'repo.findOne'), JSON.stringify(r.coverage.injection));
});

// ── Ruling 3: Azure public network access ──
test('public network access on Azure Postgres / SQL / storage is a finding mapped to (a)(1) and (e)(1)', () => {
  const r = scanRepo(seed({
    'azure.tf': L('resource "azurerm_postgresql_flexible_server" "pg" {', '  public_network_access_enabled = true', '}', 'resource "azurerm_storage_account" "sa" {', '  public_network_access_enabled = true', '}', 'resource "azurerm_mssql_server" "s" {', '  public_network_access_enabled = false', '}'),
    'pg.bicep': L("resource pg 'Microsoft.DBforPostgreSQL/flexibleServers@2023-03-01-preview' = {", "  name: 'pg'", "  properties: {", "    network: { publicNetworkAccess: 'Enabled' }", "  }", "}", "resource web 'Microsoft.Web/sites@2022-03-01' = {", "  properties: { publicNetworkAccess: 'Enabled' }", "}"),
  }), OPTS);
  const m = main(r, /^iac\//).map(f => `${f.file}:${f.line}:${f.ruleId}`);
  assert.ok(m.some(x => x.startsWith('azure.tf:2:')), JSON.stringify(m));
  assert.ok(m.some(x => x.startsWith('azure.tf:5:')));
  assert.ok(!m.some(x => x.startsWith('azure.tf:8:')));
  assert.ok(m.some(x => x.startsWith('pg.bicep:4:')));
  assert.ok(!m.some(x => x.startsWith('pg.bicep:8:')), 'a web app with public access is not a data store');
  const { hipaaOfRule } = awaitImport;
  for (const f of main(r, /^iac\//).filter(f => /azure\.tf|pg\.bicep/.test(f.file))) { const ids = hipaaOfRule(f.ruleId).map(x => x[0]); assert.ok(ids.includes('164.312(a)(1)') && ids.includes('164.312(e)(1)'), f.ruleId); }
});
import * as awaitImport from '../server/security/hipaa.js';

test('YAML flow mappings: hostPath { path: / } and a flow-style LoadBalancer Service on 5432 are found', () => {
  const r = scanRepo(seed({ 'k8s/pod.yaml': L('apiVersion: v1', 'kind: Pod', 'metadata: { name: p }', 'spec:', '  securityContext: { runAsNonRoot: true, runAsUser: 10001 }', '  containers: [{ name: c, image: "c:1.0.0" }]', '  volumes: [{ name: h, hostPath: { path: / } }]'),
    'k8s/svc.yaml': L('apiVersion: v1', 'kind: Service', 'metadata: { name: postgres }', 'spec: { type: LoadBalancer, ports: [{ port: 5432 }] }') }), OPTS);
  const m = all(r, /^iac\//).map(f => `${f.file}:${f.line}:${f.ruleId}`);
  assert.ok(m.some(x => x.startsWith('k8s/pod.yaml:7:iac/host-path-mount')), JSON.stringify(m));
  assert.ok(m.some(x => x.startsWith('k8s/svc.yaml:4:iac/exposed-service')));
  assert.ok(!m.some(x => /root-container/.test(x)), 'pod-level runAsNonRoot: true (flow style) means no root finding');
});

// ── Ruling 4: precision ──
test('precision: allow-list ternaries, driver escape calls and inline numeric casts are clean (not even likely-safe)', () => {
  const r = scanRepo(seed({ 'server.js': EXPRESS + L(
    "const mysql = require('mysql2');", "const my = mysql.createPool({});", "const COLS = new Set(['name', 'dob']);", "const ALLOWED = ['asc', 'desc'];",
    "app.get('/a', (req, res) => my.query('SELECT * FROM p ORDER BY ' + (COLS.has(req.query.c) ? req.query.c : 'name')));",
    "app.get('/b', (req, res) => my.query('SELECT * FROM p ORDER BY name ' + (ALLOWED.includes(req.query.d) ? req.query.d : 'asc')));",
    "app.get('/c', (req, res) => my.query('SELECT * FROM p WHERE name = ' + my.escape(req.query.n)));",
    "app.get('/d', (req, res) => my.query(mysql.format('SELECT * FROM p WHERE name = ?', [req.query.n])));",
    "app.get('/e', (req, res) => my.query('SELECT * FROM p WHERE id = ' + Number(req.query.id)));",
    "app.get('/f', (req, res) => my.query('SELECT * FROM p WHERE id = ' + parseInt(req.query.id, 10)));",
    "app.get('/g', (req, res) => my.query('SELECT * FROM p WHERE id = ' + (COLS.has(req.query.c) ? req.query.c : req.query.d)));") }), OPTS);
  const sq = all(r, /sql-injection/).map(f => `${f.line}:${f.tier || 'main'}`);
  // allow-lists and driver escapes are sanitizers (out of the main list; still shown with their reason, round-19 rule);
  // an inline numeric cast leaves a number at the sink: nothing is listed at all
  assert.deepEqual(sq.filter(x => x.endsWith(':main')), ['13:main'], JSON.stringify(sq));
  assert.ok(!sq.some(x => /^1[12]:/.test(x)), JSON.stringify(sq));
});

// ── coordinator ruling: structural sanitizers stay visible but do not lower the HIPAA status ──
test('a clean app with one allow-list and one driver escape reads "no findings" with 2 likely-safe shown; a home-made escape stays partial', () => {
  const app = (extra) => EXPRESS + L(
    "const mysql = require('mysql2');", "const my = mysql.createPool({});", "const COLS = new Set(['name', 'dob']);",
    "function requireAuth(req, res, next) { if (!req.user) return res.status(401).end(); next(); }",
    "app.get('/a', requireAuth, (req, res) => my.query('SELECT name FROM p ORDER BY ' + (COLS.has(req.query.c) ? req.query.c : 'name')));",
    "app.get('/b', requireAuth, (req, res) => my.query('SELECT name FROM p WHERE name = ' + my.escape(req.query.n)));", ...extra);
  const root = seed({ 'server.js': app([]) });
  const r = scanRepo(root, OPTS);
  const ls = r.findings.filter(f => f.tier === 'likely-safe' && /sql-injection/.test(f.ruleId));
  assert.equal(ls.length, 2, JSON.stringify(r.findings.map(f => [f.line, f.ruleId, f.tier, f.likelySafeBecause])));
  const c1 = hip(root, r)['164.312(c)(1)'];
  assert.equal(c1.status, 'no-findings', c1.summary);
  assert.match(c1.summary, /2 likely-safe shown/);
  assert.equal(c1.findings.length, 2, 'both stay visible with their reasons');
  // a home-made escape is not structural: the control drops to partial
  const weak = seed({ 'server.js': app(["function sqlEscape(s) { return String(s).replace(/'/g, \"''\"); }", "app.get('/c', requireAuth, (req, res) => my.query(\"SELECT name FROM p WHERE n = '\" + sqlEscape(req.query.n) + \"'\"));"]) });
  const r2 = scanRepo(weak, OPTS);
  assert.notEqual(hip(weak, r2)['164.312(c)(1)'].status, 'no-findings');
});
