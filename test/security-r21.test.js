// Round 21 (redesign after blind review 5). A static scanner cannot prove its inventory of entry points is complete, so
// it stops claiming that. Controller rulings:
//  1. a person confirms the inventory: the best AUTOMATIC status of (a)(1) and (d) is "inventory needs confirmation";
//     an admin's confirmation (signed admin_audit receipt with the scan's code hash) turns it into "no gaps found in the
//     confirmed inventory (N entry points)"; a new scan with a different code hash resets it; any gap, unknown or
//     unmodelled entry overrides it; the trail names who confirmed and when;
//  2. an empty or unrecognised surface never looks clean (0 entry points with server signals is "partial");
//  3. "public by design" is decided from the RESOLVED handler body, and an unresolvable handler is "unknown";
//  4. the missing inventory shapes (array and regex paths, app.use(fn), Hono app.on, static middleware under any name,
//     api/ default exports, new http.Server / createServer with an inline router);
//  5. advisories never lower a status; two structural-sanitizer tagging misses; Terraform variables are resolved.
// Every fixture here is my own (none copied from a review). Fixture repos are written under CHANDRA_DATA_DIR when set.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { LOCAL_ORIGINS } from '../server/config.js';
migrateWorkspaces(db);
import { createToken, requireScopedApiAuth } from '../server/mcp/auth.js';
import { listReceipts, getReceipt } from '../server/fleet/receipts.js';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';
import * as F from '../server/security/findings.js';
import { installSecurityRoutes } from '../server/security/routes.js';

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r21-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const seed = (files) => { const root = join(SCRATCH, `t${n++}`); for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); } return root; };
const OPTS = { history: false, deps: false };
const L = (...l) => l.join('\n') + '\n';
const main = (r, re) => r.findings.filter(f => f.tier !== 'likely-safe' && re.test(f.ruleId));
const hip = (root, r, confirmation = null) => Object.fromEntries(hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage, confirmation }).safeguards.map(s => [s.id, s]));
const inv = (r) => r.coverage.auth.entries || [];
const AC = ['164.312(a)(1)', '164.312(d)'];
// round 24 (ruling 2): a confirmation needs the confirmer to have been served every page of the inventory; the hash is
// the one computed over what was received (the scan's own inventory hash is no longer served)
const bound = (root, by) => { const first = F.inventoryPage(root, { page: 1, pageSize: 500 }, { by }); const got = [...(first.inventory || [])]; for (let p = 2; p <= first.pages; p++) got.push(...F.inventoryPage(root, { page: p, pageSize: 500 }, { by }).inventory); return { scanId: first.scanId, codeHash: first.codeHash, inventoryHash: F.receivedHashOf(got), optionsHash: first.optionsHash }; };
const PKG = '{"name":"clinic","private":true,"dependencies":{"express":"4.19.2","jsonwebtoken":"9.0.2","mysql2":"3.9.0"}}';
const DB = "module.exports = { query: async () => [] };\n";
const AUTH = "const jwt = require('jsonwebtoken');\nmodule.exports = function requireAuth(req, res, next) {\n  try { req.user = jwt.verify(String(req.headers.authorization).slice(7), process.env.PUB, { algorithms: ['RS256'] }); return next(); }\n  catch { return res.status(401).end(); }\n};\n";
const app = (...lines) => L("const express = require('express');", "const db = require('./db');", 'const app = express();', ...lines, 'app.listen(3000);');

// ── HTTP setup first: a top-level await placed after test() calls lets the runner run after() hooks early ─────────────────────────────────────────────────────────
const TOKEN_NAME = 'sec-r21-test';
after(() => db.prepare('DELETE FROM access_tokens WHERE name = ?').run(TOKEN_NAME));
const admin = createToken('r21-admin', TOKEN_NAME, ['admin']);
const runner = createToken('r21-runner', TOKEN_NAME, ['read', 'run']);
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
const call = (method, path, { body, token } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token.token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
async function newestAudit(afterId) {
  for (let i = 0; i < 50; i++) { const [top] = listReceipts({ kind: 'admin_audit', limit: 1 }); if (top && top.id !== afterId) return getReceipt(top.id); await new Promise(r => setTimeout(r, 20)); }
  return null;
}
// ── Ruling 4: one fixture per missing inventory shape ──────────────────────────────────────────────────────────────
test('array paths: every path of app.get([...], h) is an entry, and a patient read with no gate is a gap', () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'app.js': app("app.get(['/export', '/export/all'], async (req, res) => res.json(await db.query('SELECT * FROM patients')));") });
  const r = scanRepo(root, OPTS);
  const e = inv(r).filter(x => x.kind === 'route');
  assert.deepEqual(e.map(x => `${x.path}:${x.state}`).sort(), ['/export/all:gap', '/export:gap'], JSON.stringify(inv(r)));
  assert.deepEqual(main(r, /missing-auth/).map(f => f.line), [4]);
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'gap');
});

test('regex paths are entries: a patient-chart regex with no gate is a gap; a regex page with no patient data is public', () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'app.js': app(
    "app.get(/^\\/charts\\/(\\d+)$/, async (req, res) => res.json(await db.query('SELECT * FROM charts WHERE id = ?', [Number(req.params[0])])));",
    "app.get(/^\\/about$/, (req, res) => res.send('Clinic'));") });
  const r = scanRepo(root, OPTS);
  const e = inv(r).filter(x => x.kind === 'route');
  assert.deepEqual(e.map(x => `${x.line}:${x.state}`), ['4:gap', '5:public'], JSON.stringify(e));
  assert.deepEqual(main(r, /missing-auth/).map(f => f.line), [4]);
});

test('app.use with an inline handler is a catch-all entry, judged like a route', () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'app.js': app(
    "app.use('/visit-export', async (req, res) => res.json(await db.query('SELECT * FROM visits')));",
    "app.use((req, res) => res.status(404).send('not found'));") });
  const r = scanRepo(root, OPTS);
  const e = inv(r).filter(x => x.kind === 'route');
  assert.deepEqual(e.map(x => `${x.line}:${x.method}:${x.state}`), ['4:ALL:gap', '5:ALL:public'], JSON.stringify(inv(r)));
  assert.deepEqual(main(r, /missing-auth/).map(f => f.line), [4]);
});

test('Hono app.on(methods, path, h) is a route for each method', () => {
  const root = seed({ 'package.json': '{"name":"h","type":"module","dependencies":{"hono":"4.4.0"}}', 'db.js': 'export const db = { query: async () => [] };\n', 'app.js': L(
    "import { Hono } from 'hono';", "import { db } from './db.js';", 'const app = new Hono();',
    "app.on(['GET', 'POST'], '/export/patients', async (c) => c.json(await db.query('SELECT * FROM patients')));",
    "app.on('GET', '/version', (c) => c.text('1.0'));",
    'export default app;') });
  const r = scanRepo(root, OPTS);
  const e = inv(r).filter(x => x.kind === 'route');
  assert.deepEqual(e.map(x => `${x.method} ${x.path}:${x.state}`).sort(), ['GET /export/patients:gap', 'GET /version:public', 'POST /export/patients:gap'], JSON.stringify(inv(r)));
  assert.ok(main(r, /missing-auth/).some(f => f.line === 4));
});

test('static middleware under any import name: koa-static, sirv, serve-static, @fastify/static', () => {
  const koa = seed({ 'package.json': '{"name":"k","dependencies":{"koa":"2.15.0","koa-static":"5.0.0"}}', 'app.js': L("const Koa = require('koa');", "const serve = require('koa-static');", 'const app = new Koa();', "app.use(serve('patient-files'));", 'app.listen(3000);') });
  const rk = scanRepo(koa, OPTS);
  assert.ok(inv(rk).some(e => e.kind === 'static' && e.state === 'gap' && e.line === 4), JSON.stringify(inv(rk)));
  assert.deepEqual(main(rk, /missing-auth/).map(f => f.line), [4]);
  const pol = seed({ 'package.json': '{"name":"p","type":"module","dependencies":{"polka":"0.5.2","sirv":"2.0.4"}}', 'app.js': L("import polka from 'polka';", "import sirv from 'sirv';", 'const app = polka();', "app.use('/files', sirv('records'));", "app.use(sirv('public'));", 'app.listen(3000);') });
  const rp = scanRepo(pol, OPTS);
  assert.deepEqual(inv(rp).filter(e => e.kind === 'static').map(e => `${e.line}:${e.state}`), ['4:gap', '5:public'], JSON.stringify(inv(rp)));
  const ss = seed({ 'package.json': PKG, 'app.js': L("const express = require('express');", "const files = require('serve-static');", 'const app = express();', "app.use(files('public'));", "app.use('/x', files('uploads/charts'));", 'app.listen(3000);') });
  const rs = scanRepo(ss, OPTS);
  assert.deepEqual(inv(rs).filter(e => e.kind === 'static').map(e => `${e.line}:${e.state}`), ['4:public', '5:gap'], JSON.stringify(inv(rs)));
  const fz = seed({ 'package.json': '{"name":"f","dependencies":{"fastify":"4.26.0","@fastify/static":"7.0.0"}}', 'app.js': L("const fastify = require('fastify')();", "const fastifyStatic = require('@fastify/static');", "const path = require('path');", "fastify.register(fastifyStatic, { root: path.join(__dirname, 'patient-scans') });", 'fastify.listen({ port: 3000 });') });
  const rf = scanRepo(fz, OPTS);
  assert.ok(inv(rf).some(e => e.kind === 'static' && e.state === 'gap' && e.line === 4), JSON.stringify(inv(rf)));
});

test('a Vercel / Next export default handler in api/ is an entry: patient data with no gate is a gap; anything else is unmodelled', () => {
  const root = seed({ 'package.json': '{"name":"v","type":"module","dependencies":{"@vercel/postgres":"0.8.0"}}',
    'api/charts.js': L("import { sql } from '@vercel/postgres';", 'export default async function handler(req, res) {', '  const { rows } = await sql`SELECT * FROM charts`;', '  res.status(200).json(rows);', '}'),
    'api/ping.js': 'export default function handler(req, res) { res.json({ ok: true }); }\n',
    'netlify/functions/visits.js': "module.exports = async function (req, res) { res.end(JSON.stringify(await db.query('SELECT * FROM visits'))); };\n" });
  const r = scanRepo(root, OPTS);
  const e = inv(r);
  assert.ok(e.some(x => x.file === 'api/charts.js' && x.state === 'gap' && x.path === '/api/charts'), JSON.stringify(e));
  assert.ok(e.some(x => x.file === 'api/ping.js' && x.state === 'unmodelled'), JSON.stringify(e));
  assert.ok(e.some(x => x.file === 'netlify/functions/visits.js' && x.state === 'gap'), JSON.stringify(e));
  assert.deepEqual(main(r, /missing-auth/).map(f => `${f.file}:${f.line}`).sort(), ['api/charts.js:2', 'netlify/functions/visits.js:1']);
  for (const id of AC) assert.equal(hip(root, r)[id].status, 'gap');
});

test('new http.Server(handler) and http.createServer(named handler) with an inline router: a patient read with no gate is a gap', () => {
  const a = seed({ 'db.js': DB, 'server.js': L("const http = require('http');", "const db = require('./db');", 'const server = new http.Server(async (req, res) => {',
    "  if (req.url === '/patients') { res.end(JSON.stringify(await db.query('SELECT * FROM patients'))); return; }", '  res.statusCode = 404; res.end();', '});', 'server.listen(8080);') });
  const ra = scanRepo(a, OPTS);
  assert.ok(inv(ra).some(e => e.kind === 'listener' && e.state === 'gap' && e.line === 3), JSON.stringify(inv(ra)));
  assert.deepEqual(main(ra, /missing-auth/).map(f => f.line), [3]);
  const b = seed({ 'db.js': DB, 'server.js': L("const http = require('node:http');", "const db = require('./db');",
    "async function handler(req, res) { const u = new URL(req.url, 'http://x'); if (u.pathname === '/records') return res.end(JSON.stringify(await db.query('SELECT * FROM records'))); res.end('ok'); }",
    'http.createServer(handler).listen(8080);') });
  const rb = scanRepo(b, OPTS);
  assert.ok(inv(rb).some(e => e.kind === 'listener' && e.state === 'gap' && e.line === 4), JSON.stringify(inv(rb)));
  for (const id of AC) assert.equal(hip(b, rb)[id].status, 'gap');
});

// ── Ruling 3: public by design is decided from the resolved handler ─────────────────────────────────────────────────
test('/health reading patient_profiles (name, dob) is a gap, not public by design', () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB, 'app.js': app("app.get('/health', async (req, res) => res.json(await db.query('SELECT name, dob, last_visit FROM patient_profiles LIMIT 1')));") });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(inv(r).filter(e => e.kind === 'route').map(e => `${e.path}:${e.state}`), ['/health:gap'], JSON.stringify(inv(r)));
  assert.deepEqual(main(r, /missing-auth/).map(f => f.line), [4]);
});

test('GET /auth/login returning knex(\'patients\') rows is a gap; a query-builder read of a patient table touches patient data', () => {
  const root = seed({ 'package.json': PKG, 'db.js': "module.exports = require('knex')({ client: 'pg' });\n", 'app.js': L("const express = require('express');", "const knex = require('./db');", 'const app = express();',
    "app.get('/auth/login', async (req, res) => res.json(await knex('patients').where('email', String(req.query.email)).first()));", 'app.listen(3000);') });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(inv(r).filter(e => e.kind === 'route').map(e => `${e.path}:${e.state}`), ['/auth/login:gap'], JSON.stringify(inv(r)));
  assert.deepEqual(main(r, /missing-auth/).map(f => f.line), [4]);
});

test('a named handler imported from another file is resolved and its body decides: returning all patients is a gap', () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB,
    'handlers.js': L("const db = require('./db');", "exports.exportAll = async (req, res) => { res.json(await db.query('SELECT * FROM patients')); };", "exports.about = (req, res) => res.send('Clinic');"),
    'app.js': L("const express = require('express');", "const { exportAll, about } = require('./handlers');", 'const app = express();', "app.get('/api/v1/export', exportAll);", "app.get('/about', about);", 'app.listen(3000);') });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(inv(r).filter(e => e.kind === 'route').map(e => `${e.path}:${e.state}`), ['/api/v1/export:gap', '/about:public'], JSON.stringify(inv(r)));
  assert.deepEqual(main(r, /missing-auth/).map(f => f.line), [4]);
});

test('a handler two calls deep is followed: a route whose handler calls a helper that reads visits is a gap', () => {
  const root = seed({ 'package.json': PKG, 'db.js': DB,
    'svc.js': L("const db = require('./db');", "exports.recent = () => db.query('SELECT * FROM visits ORDER BY at DESC');"),
    'app.js': app("const svc = require('./svc');", "app.get('/summary', async (req, res) => res.json(await svc.recent()));") });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(inv(r).filter(e => e.kind === 'route').map(e => `${e.path}:${e.state}`), ['/summary:gap'], JSON.stringify(inv(r)));
});

test('a handler the scanner cannot resolve is "unknown", never public', () => {
  const root = seed({ 'package.json': '{"name":"c","dependencies":{"express":"4.19.2","status-kit":"1.0.0"}}', 'app.js': L("const express = require('express');", "const { statusPage } = require('status-kit');", 'const app = express();',
    "app.get('/status', statusPage);", "app.get('/healthz', renderHealth);", 'app.listen(3000);') });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(inv(r).filter(e => e.kind === 'route').map(e => `${e.path}:${e.state}`), ['/status:unknown', '/healthz:unknown'], JSON.stringify(inv(r)));
  for (const id of AC) assert.notEqual(hip(root, r)[id].status, 'inventory-needs-confirmation');
});

// ── Ruling 2: empty or unrecognised surfaces never look clean ───────────────────────────────────────────────────────
const LIB = 'exports.add = (a, b) => a + b;\n';
const EMPTY_WITH_SIGNALS = {
  'express dependency': [{ 'package.json': '{"name":"e","dependencies":{"express":"4.19.2"}}', 'lib.js': LIB }, /express/],
  '@vercel/node dependency': [{ 'package.json': '{"name":"e","dependencies":{"@vercel/node":"3.0.0"}}', 'lib.js': LIB }, /@vercel\/node/],
  'node:http import': [{ 'agent.mjs': "import http from 'node:http';\nexport const agent = new http.Agent({ keepAlive: true });\n" }, /http/],
  'net import': [{ 'tcp.js': "const net = require('net');\nmodule.exports = () => net.connect(5432);\n" }, /net/],
  'listen( on an unrecognised object': [{ 'start.js': "const make = require('./make');\nmake().listen(3000);\n", 'make.js': 'module.exports = () => ({ listen() {} });\n' }, /listen/],
  'vercel.json': [{ 'vercel.json': '{"version":2}\n', 'lib.js': LIB }, /vercel\.json/],
  'netlify.toml': [{ 'netlify.toml': '[build]\ncommand = "npm run build"\n', 'lib.js': LIB }, /netlify\.toml/],
  'serverless.yml': [{ 'serverless.yml': 'service: clinic\nprovider:\n  name: aws\n', 'lib.js': LIB }, /serverless\.yml/],
  'Dockerfile EXPOSE': [{ Dockerfile: 'FROM node:20.11-alpine\nUSER node\nEXPOSE 3000\n', 'lib.js': LIB }, /EXPOSE/],
};
test('zero entry points while the repo has server signals: (a)(1) and (d) are partial, with the reason', () => {
  for (const [name, [files, why]] of Object.entries(EMPTY_WITH_SIGNALS)) {
    const root = seed(files); const r = scanRepo(root, OPTS);
    assert.equal(r.coverage.auth.entryCount, 0, `${name}: ${JSON.stringify(inv(r))}`);
    assert.ok((r.coverage.surface?.signals || []).length, `${name}: no server signal recorded`);
    const h = hip(root, r);
    for (const id of AC) { assert.equal(h[id].status, 'partial', `${name} ${id}: ${h[id].summary}`); assert.match(h[id].summary, /0 entry points/); assert.match(h[id].summary, why, `${name}: ${h[id].summary}`); }
  }
});

test('zero entry points and no server signal is still never good news', () => {
  const root = seed({ 'package.json': '{"name":"lib","version":"1.0.0"}', 'lib/math.js': LIB });
  const r = scanRepo(root, OPTS);
  const h = hip(root, r);
  for (const id of AC) {
    assert.ok(!['no-gaps-found', 'no-findings', 'inventory-needs-confirmation'].includes(h[id].status), `${id}: ${h[id].status}`);
    assert.match(h[id].summary, /0 entry points/);
  }
});

// ── Ruling 1: a person confirms the inventory ───────────────────────────────────────────────────────────────────────
const CLEAN = {
  'package.json': PKG, 'auth.js': AUTH,
  'app.js': L("const express = require('express');", "const requireAuth = require('./auth');", 'const app = express();', 'app.use(express.json());',
    "app.get('/healthz', (req, res) => res.json({ ok: true }));", "app.get('/', (req, res) => res.send('Clinic portal'));",
    "app.use('/api', requireAuth, require('./routes'));", 'app.listen(3000);'),
  'routes.js': L("const { Router } = require('express');", "const db = require('./db');", 'const r = Router();', "r.get('/patients/:id', async (req, res) => res.json(await db.patient(Number(req.params.id), req.user.clinicId)));", 'module.exports = r;'),
  'db.js': L("const mysql = require('mysql2/promise');", 'const pool = mysql.createPool({});', "exports.patient = (id) => pool.query('SELECT * FROM patients WHERE id = ?', [id]);"),
};
test('a clean app reads "inventory needs confirmation" (never a bare "no gaps found"), with the inventory attached', () => {
  const root = seed(CLEAN); const r = scanRepo(root, OPTS);
  assert.deepEqual(main(r, /./), []);
  assert.match(r.coverage.codeHash || '', /^[0-9a-f]{64}$/);
  const h = hip(root, r);
  for (const id of AC) {
    assert.equal(h[id].status, 'inventory-needs-confirmation', `${id}: ${h[id].summary}`);
    assert.match(h[id].summary, /\d+ entry points?/);
    assert.match(h[id].summary, /confirm/i);
    assert.equal(h[id].inventory.length, r.coverage.auth.entryCount);
  }
});

test('the code hash is stable across scans of the same code and changes when any analysed file changes', () => {
  const root = seed(CLEAN);
  const a = scanRepo(root, OPTS).coverage.codeHash, b = scanRepo(root, OPTS).coverage.codeHash;
  assert.equal(a, b);
  appendFileSync(join(root, 'db.js'), '// note\n');
  assert.notEqual(scanRepo(root, OPTS).coverage.codeHash, a);
});

test('confirmation: confirm, then the control reads "no gaps found in the confirmed inventory"; a code change resets it', () => {
  const root = seed(CLEAN);
  const r1 = scanRepo(root, OPTS); F.recordScan(root, r1);
  assert.throws(() => F.confirmInventory(root, { note: 'ok' }, { by: 'dr-ops' }), /reason/);
  // r21b (ruling 2): a confirmation names the scan and code hash the person viewed
  const c = F.confirmInventory(root, { note: 'I compared every route with the deployed gateway config', ...bound(root, 'dr-ops') }, { by: 'dr-ops', via: 'test' });
  assert.equal(c.codeHash, r1.coverage.codeHash);
  assert.equal(c.entryCount, r1.coverage.auth.entryCount);
  let h = Object.fromEntries(F.hipaaAppFor(root).safeguards.map(s => [s.id, s]));
  for (const id of AC) {
    assert.equal(h[id].status, 'no-gaps-found', `${id}: ${h[id].summary}`);
    assert.match(h[id].summary, new RegExp(`No gaps found in the confirmed inventory \\(${r1.coverage.auth.entryCount} entry points?\\)`));
    assert.match(h[id].summary, /dr-ops/);
    assert.equal(h[id].confirmation.by, 'dr-ops');
    assert.ok(h[id].confirmation.at > 0);
  }
  // the same code scanned again keeps the confirmation
  F.recordScan(root, scanRepo(root, OPTS));
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'no-gaps-found');
  // a code change: the next scan has a different hash and resets the confirmation
  appendFileSync(join(root, 'routes.js'), "// a comment is a code change too\n");
  const r2 = scanRepo(root, OPTS); F.recordScan(root, r2);
  assert.notEqual(r2.coverage.codeHash, r1.coverage.codeHash);
  const conf = F.inventoryConfirmation(root);
  assert.ok(conf.reset, 'the confirmation is marked reset');
  h = Object.fromEntries(F.hipaaAppFor(root).safeguards.map(s => [s.id, s]));
  for (const id of AC) { assert.equal(h[id].status, 'inventory-needs-confirmation', h[id].summary); assert.match(h[id].summary, /reset/i); assert.match(h[id].summary, /dr-ops/); }
  // putting the old code back does not revive a reset confirmation
  writeFileSync(join(root, 'routes.js'), CLEAN['routes.js']);
  const r3 = scanRepo(root, OPTS); F.recordScan(root, r3);
  assert.equal(r3.coverage.codeHash, r1.coverage.codeHash);
  assert.equal(F.hipaaAppFor(root).safeguards[0].status, 'inventory-needs-confirmation');
});

test('a gap, an unknown or an unmodelled entry overrides a confirmation', () => {
  const variants = [
    ['gap', "app.post('/patients', async (req, res) => res.json(await db.query('INSERT INTO patients (n) VALUES (?)', [String(req.body.n)])));", 'gap'],
    ['unknown', "app.get('/status', renderStatus);", 'partially-assessed'],
    ['unmodelled', "app.get(PATHS[0], (req, res) => res.end());", 'partially-assessed'],
  ];
  for (const [name, line, want] of variants) {
    const root = seed({ ...CLEAN, 'db2.js': DB, 'extra.js': L("const express = require('express');", "const db = require('./db2');", 'const app = express();', line, 'app.listen(3001);') });
    const r = scanRepo(root, OPTS); F.recordScan(root, r);
    F.confirmInventory(root, { note: 'every route was reviewed by the platform team', ...bound(root, 'dr-ops') }, { by: 'dr-ops' });
    const h = Object.fromEntries(F.hipaaAppFor(root).safeguards.map(s => [s.id, s]));
    assert.equal(h['164.312(a)(1)'].status, want, `${name}: ${h['164.312(a)(1)'].summary}`);
  }
});

test('the "N entry points" count comes from entryCount, not the 1,000-entry slice', () => {
  const entries = Array.from({ length: 1000 }, (_, i) => ({ file: 'a.js', line: i + 1, kind: 'route', state: 'gated', method: 'GET', path: `/r${i}` }));
  const coverage = { byLanguage: { javascript: { lang: 'javascript', analysed: 10, skipped: 0, supported: true, code: true } }, codeAnalysed: 10, codeTotal: 10, ratio: 1, codeHash: 'a'.repeat(64), inventoryHash: 'b'.repeat(64), optionsHash: 'c'.repeat(64),
    auth: { entries, entryCount: 3224, unknownCount: 0, unmodelledCount: 0, frameworks: [] }, surface: { signals: [] } };
  const h = hipaaForScan({ root: '/x', findings: [], scanned: true, coverage });
  assert.match(h.safeguards[0].summary, /3224 entry points/);
  const c = hipaaForScan({ root: '/x', findings: [], scanned: true, coverage, confirmation: { codeHash: 'a'.repeat(64), inventoryHash: 'b'.repeat(64), optionsHash: 'c'.repeat(64), by: 'dr-ops', at: 1, entryCount: 3224, reset: null } });
  assert.match(c.safeguards[0].summary, /confirmed inventory \(3224 entry points\)/);
});

test('HTTP: confirming an inventory is an admin write with a signed admin_audit receipt naming who and the code hash', async () => {
  const root = seed(CLEAN); const r = scanRepo(root, OPTS); F.recordScan(root, r);
  const note = 'checked the route list against the reverse proxy config';
  assert.equal((await call('POST', '/api/security/findings/inventory/confirm', { token: runner, body: { root, note } })).status, 403);
  const inv0 = await (await call('GET', `/api/security/findings/inventory?root=${encodeURIComponent(root)}`, { token: admin })).json();
  assert.equal(inv0.entryCount, r.coverage.auth.entryCount, JSON.stringify(inv0).slice(0, 400));
  assert.equal(inv0.codeHash, r.coverage.codeHash);
  assert.equal(inv0.confirmation, null);
  const prev = listReceipts({ kind: 'admin_audit', limit: 1 })[0]?.id ?? null;
  const res = await call('POST', '/api/security/findings/inventory/confirm', { token: admin, body: { root, note, scanId: inv0.scanId, codeHash: inv0.codeHash, inventoryHash: F.receivedHashOf(inv0.inventory), optionsHash: inv0.optionsHash } });
  assert.equal(res.status, 201, await res.clone().text());
  const rc = await newestAudit(prev);
  assert.ok(rc, 'an admin_audit receipt was written');
  const text = JSON.stringify(rc.receipt) + String(rc.deliverable);
  assert.match(text, /"principal":"r21-admin"/);
  assert.match(text, /"action":"inventory\.confirm"/);
  assert.ok(text.includes(r.coverage.codeHash), 'the receipt carries the scan code hash');
  const h = await (await call('GET', `/api/security/hipaa?root=${encodeURIComponent(root)}`, { token: runner })).json();
  const a1 = h.safeguards.find(s => s.id === '164.312(a)(1)');
  assert.equal(a1.status, 'no-gaps-found', a1.summary);
  assert.equal(a1.confirmation.by, 'r21-admin');
  // an empty inventory cannot be confirmed
  const empty = seed({ 'lib.js': LIB }); F.recordScan(empty, scanRepo(empty, OPTS));
  assert.equal((await call('POST', '/api/security/findings/inventory/confirm', { token: admin, body: { root: empty, note } })).status, 409);
});

// ── Ruling 5: noise and precision ───────────────────────────────────────────────────────────────────────────────────
test('a JWT advisory and an unpinned image are information only: listed, but they never lower a status', () => {
  const root = seed({ ...CLEAN, 'auth.js': "const jwt = require('jsonwebtoken');\nmodule.exports = function requireAuth(req, res, next) {\n  try { req.user = jwt.verify(String(req.headers.authorization).slice(7), process.env.JWT_SECRET); return next(); }\n  catch { return res.status(401).end(); }\n};\n",
    Dockerfile: 'FROM node\nUSER node\nCMD ["node", "app.js"]\n' });
  const r = scanRepo(root, OPTS);
  assert.ok(r.findings.some(f => f.ruleId === 'jwt/no-algorithm-pin'), 'the advisory is still listed');
  assert.ok(r.findings.some(f => f.ruleId === 'iac/unpinned-image'));
  const h = hip(root, r);
  for (const id of AC) assert.equal(h[id].status, 'inventory-needs-confirmation', `${id}: ${h[id].summary}`);
  assert.equal(h['164.312(c)(1)'].status, 'no-findings', h['164.312(c)(1)'].summary);
  assert.ok(h['164.312(d)'].findings.some(f => f.ruleId === 'jwt/no-algorithm-pin' && f.advisory), 'shown, marked advisory');
});

test('structural sanitizers: an inline allow-list with a constant fallback and mysql.format / format() inline are tagged structural', () => {
  const variants = {
    'inline map lookup with a literal fallback': "pool.query('SELECT name FROM p ORDER BY ' + (SORTS[req.query.sort] || 'name'));",
    'includes ternary with a constant identifier fallback': "const col = ALLOWED.includes(req.query.sort) ? req.query.sort : DEFAULT_SORT; pool.query('SELECT name FROM p ORDER BY ' + col);",
    'mysql.format inline in the query call': "pool.query(mysql.format('SELECT name FROM p WHERE name = ?', [req.query.n]));",
    'destructured format() from mysql2': "pool.query(format('SELECT name FROM p WHERE name = ?', [req.query.n]));",
  };
  for (const [name, stmt] of Object.entries(variants)) {
    const root = seed({ 'package.json': PKG, 'auth.js': AUTH, 'app.js': L("const express = require('express');", "const mysql = require('mysql2');", "const { format } = require('mysql2');", "const requireAuth = require('./auth');",
      'const pool = mysql.createPool({});', 'const app = express();', "const SORTS = { name: 'name', dob: 'dob' };", "const ALLOWED = ['name', 'dob'];", "const DEFAULT_SORT = 'name';",
      `app.get('/a', requireAuth, (req, res) => { ${stmt} res.end(); });`, 'app.listen(3000);') });
    const r = scanRepo(root, OPTS);
    assert.deepEqual(main(r, /sql-injection/).map(f => f.line), [], `${name}: ${JSON.stringify(r.findings.map(f => [f.line, f.ruleId, f.tier, f.likelySafeBecause]))}`);
    for (const f of r.findings.filter(x => x.ruleId === 'js/sql-injection')) assert.match(f.likelySafeBecause || '', /\[structural sanitizer/, `${name}: ${f.likelySafeBecause}`);
    const h = hip(root, r);
    assert.equal(h['164.312(c)(1)'].status, 'no-findings', `${name}: ${h['164.312(c)(1)'].summary}`);
    assert.equal(h['164.312(a)(1)'].status, 'inventory-needs-confirmation', `${name}: ${h['164.312(a)(1)'].summary}`);
  }
});

test('Terraform: an exposure field set from a variable is reported with its resolved value, or listed as unresolved', () => {
  const rds = (val) => L('resource "aws_db_instance" "clinic" {', '  engine              = "postgres"', '  storage_encrypted   = true', `  publicly_accessible = ${val}`, '}');
  const a = scanRepo(seed({ 'main.tf': rds('var.db_public'), 'variables.tf': L('variable "db_public" {', '  type    = bool', '  default = true', '}') }), OPTS);
  const fa = main(a, /public-database/);
  assert.deepEqual(fa.map(f => `${f.file}:${f.line}`), ['main.tf:4'], JSON.stringify(a.findings));
  assert.match(fa[0].message, /var\.db_public/);
  assert.match(fa[0].message, /resolves to true/);
  const b = scanRepo(seed({ 'main.tf': rds('var.db_public'), 'variables.tf': L('variable "db_public" {', '  default = true', '}'), 'prod.tfvars': 'db_public = false\n' }), OPTS);
  assert.deepEqual(main(b, /public-database/), [], 'a .tfvars value overrides the default');
  const c = scanRepo(seed({ 'main.tf': rds('var.db_public'), 'variables.tf': L('variable "db_public" {', '  type = bool', '}') }), OPTS);
  assert.deepEqual(main(c, /public-database/), []);
  assert.ok((c.coverage.iacUnresolved || []).some(u => u.file === 'main.tf' && u.line === 4 && /unresolved/.test(u.why)), JSON.stringify(c.coverage.iacUnresolved));
  const d = scanRepo(seed({ 'main.tf': rds('local.expose'), 'locals.tf': L('locals {', '  expose = false', '}') }), OPTS);
  assert.deepEqual(main(d, /public-database/), []);
  assert.deepEqual(d.coverage.iacUnresolved, []);
});

// ── the panel's pure screen logic (client/src/panels/securityFindings.js) ───────────────────────────────────────────
test('panel logic: inventory grouped by state (problems first), the confirmation line, and the new status labels', async () => {
  const M = await import('../client/src/panels/securityFindings.js');
  const groups = M.inventoryGroups([{ state: 'public' }, { state: 'gated' }, { state: 'gap' }, { state: 'unknown' }, { state: 'gated' }]);
  assert.deepEqual(groups.map(g => `${g.id}:${g.entries.length}`), ['gap:1', 'unknown:1', 'gated:2', 'public:1']);
  assert.match(M.confirmationLine(null), /Nobody has confirmed/);
  const now = Date.now();
  assert.match(M.confirmationLine({ by: 'dr-ops', at: now, entryCount: 4, codeHash: 'ab'.repeat(32), valid: true }, now), /Confirmed complete by dr-ops just now \(4 entry points/);
  assert.match(M.confirmationLine({ by: 'dr-ops', at: now, reset: { at: now, why: 'scan x saw different code' } }, now), /then reset just now: scan x saw different code/);
  assert.equal(M.hipaaStatusMeta('inventory-needs-confirmation').label, 'Inventory needs confirmation');
  assert.equal(M.hipaaStatusMeta('no-gaps-found').label, 'No gaps found (confirmed inventory)');
});
