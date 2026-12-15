// Round 20, fifth pass (blind review 4, REVIEW4.md): route syntax lists keep missing shapes. Controller rulings: an
// inventory of the network surface (every place the code can receive a request is modelled or unmodelled); (a)(1)/(d)
// never read a bare "no findings" (best: "no gaps found in N modelled entry points (0 unmodelled)"); ungated routes
// that touch no protected data are "public by design"; structural sanitizers through a local variable; Helm values.
// My own fixtures, one per entry-point kind, plus clean apps that must reach the best status.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r20e-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const seed = (files) => { const root = join(SCRATCH, `t${n++}`); for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); } return root; };
const OPTS = { history: false, deps: false };
const L = (...l) => l.join('\n') + '\n';
const main = (r, re) => r.findings.filter(f => f.tier !== 'likely-safe' && re.test(f.ruleId));
const hip = (root, r) => Object.fromEntries(hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage }).safeguards.map(s => [s.id, s]));
const AUTH = "const jwt = require('jsonwebtoken');\nmodule.exports = function requireAuth(req, res, next) {\n  try { req.user = jwt.verify(String(req.headers.authorization).slice(7), process.env.PUB, { algorithms: ['RS256'] }); return next(); }\n  catch { return res.status(401).end(); }\n};\n";
const PKG = '{"name":"clinic","private":true,"dependencies":{"express":"4.19.2","jsonwebtoken":"9.0.2","mysql2":"3.9.0"}}';

// ── Ruling 1: one fixture per entry-point kind ──
const ENTRY_KINDS = {
  'lambda handler (ESM)': { 'src/handler.mjs': "export const handler = async (event) => ({ statusCode: 200, body: JSON.stringify(await getPatient(event.pathParameters.id)) });\n" },
  'lambda handler (CJS)': { 'index.js': "exports.handler = async function (event) { return { statusCode: 200, body: '[]' }; };\n" },
  'fetch default export': { 'worker.js': "export default { async fetch(request) { return new Response('[]'); } };\n" },
  'Bun.serve': { 'server.ts': "Bun.serve({ port: 3000, fetch(req) { return new Response('ok'); } });\n" },
  'Deno.serve': { 'main.ts': "Deno.serve((req) => new Response('ok'));\n" },
  'raw http.createServer': { 'server.js': "const http = require('http');\nhttp.createServer((req, res) => { res.end('[]'); }).listen(8080);\n" },
  'WebSocket message handler': { 'ws.js': "const { WebSocketServer } = require('ws');\nconst wss = new WebSocketServer({ port: 8081 });\nwss.on('connection', (ws) => { ws.on('message', (m) => ws.send(String(m))); });\n" },
  'socket.io': { 'io.js': "const { Server } = require('socket.io');\nconst io = new Server(3001);\nio.on('connection', (socket) => socket.on('chart', (id) => socket.emit('chart', id)));\n" },
  'Apollo standalone': { 'gql.js': "const { ApolloServer } = require('@apollo/server');\nconst { startStandaloneServer } = require('@apollo/server/standalone');\nconst server = new ApolloServer({ typeDefs, resolvers: { Query: { patient: (_, { id }) => db.patient(id) } } });\nstartStandaloneServer(server, { listen: { port: 4000 } });\n" },
  'graphql-http mounted with no gate': { 'app.js': "const express = require('express');\nconst { createHandler } = require('graphql-http/lib/use/express');\nconst app = express();\napp.use('/graphql', createHandler({ schema }));\napp.listen(3000);\n" },
};
test('every entry-point kind is in the inventory; an unmodelled one makes (a)(1) and (d) partially assessed', () => {
  for (const [name, files] of Object.entries(ENTRY_KINDS)) {
    const root = seed(files); const r = scanRepo(root, OPTS);
    const inv = r.coverage.auth.entries || [];
    assert.ok(inv.some(e => e.state === 'unmodelled'), `${name}: ${JSON.stringify(inv)}`);
    const h = hip(root, r);
    for (const id of ['164.312(a)(1)', '164.312(d)']) assert.equal(h[id].status, 'partially-assessed', `${name} ${id}: ${h[id].summary}`);
  }
});

test('a GraphQL handler mounted behind a gate is a modelled, gated entry point', () => {
  const root = seed({ 'package.json': PKG, 'auth.js': AUTH, 'app.js': L("const express = require('express');", "const requireAuth = require('./auth');", "const { createHandler } = require('graphql-http/lib/use/express');", "const app = express();", "app.use('/graphql', requireAuth, createHandler({ schema }));", "app.listen(3000);") });
  const r = scanRepo(root, OPTS);
  assert.ok(r.coverage.auth.entries.some(e => e.kind === 'graphql' && e.state === 'gated'), JSON.stringify(r.coverage.auth.entries));
  assert.ok(!r.coverage.auth.entries.some(e => e.state === 'unmodelled'));
});

test('static serving: a patient-data folder with no gate is a finding; marketing assets are public; a gated folder is gated', () => {
  const root = seed({ 'package.json': PKG, 'auth.js': AUTH, 'app.js': L("const express = require('express');", "const path = require('path');", "const requireAuth = require('./auth');", "const app = express();",
    "app.use('/exports', express.static(path.join(__dirname, 'phi-exports')));",
    "app.use(express.static('public'));",
    "app.use('/scans', requireAuth, express.static('uploads/medical'));",
    "app.listen(3000);") });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(main(r, /missing-auth/).map(f => f.line), [5], JSON.stringify(r.findings.map(f => [f.line, f.ruleId])));
  const inv = r.coverage.auth.entries.filter(e => e.kind === 'static');
  assert.deepEqual(inv.map(e => `${e.line}:${e.state}`).sort(), ['5:gap', '6:public', '7:gated']);
});

// ── Rulings 2 and 3: wording, public by design, clean apps reach the best status ──
const CLEAN_API = {
  'package.json': PKG, 'auth.js': AUTH,
  'app.js': L("const express = require('express');", "const bcrypt = require('bcrypt');", "const requireAuth = require('./auth');", "const db = require('./db');", "const app = express();", "app.use(express.json());",
    "app.get('/healthz', (req, res) => res.json({ ok: true }));",
    "app.post('/auth/login', async (req, res) => { const u = await db.userByEmail(String(req.body.email)); res.json({ ok: !!u && await bcrypt.compare(String(req.body.password), u.hash) }); });",
    "app.get('/', (req, res) => res.send('Clinic portal'));",
    "app.use('/api', requireAuth, require('./routes'));",
    "app.listen(3000);"),
  'routes.js': L("const { Router } = require('express');", "const db = require('./db');", "const r = Router();", "r.get('/patients/:id', async (req, res) => res.json(await db.patient(Number(req.params.id), req.user.clinicId)));", "r.post('/patients/:id/notes', async (req, res) => res.json(await db.addNote(Number(req.params.id), String(req.body.text), req.user.clinicId)));", "module.exports = r;"),
  'db.js': L("const mysql = require('mysql2/promise');", "const pool = mysql.createPool({});", "exports.patient = (id) => pool.query('SELECT * FROM patients WHERE id = ?', [id]);", "exports.addNote = (id, t) => pool.query('INSERT INTO notes (pid, t) VALUES (?, ?)', [id, t]);", "exports.userByEmail = (e) => pool.query('SELECT * FROM users WHERE email = ?', [e]);"),
};
test('a well-built Express API with /auth/login and /healthz reaches "no gaps found in N modelled entry points (0 unmodelled)"', () => {
  const root = seed(CLEAN_API); const r = scanRepo(root, OPTS);
  assert.deepEqual(main(r, /./).map(f => `${f.file}:${f.line}:${f.ruleId}`), []);
  const inv = r.coverage.auth.entries;
  assert.ok(inv.some(e => e.state === 'public' && /login/.test(e.path || '')), JSON.stringify(inv));
  assert.ok(!inv.some(e => e.state === 'unmodelled' || e.state === 'unknown'));
  const h = hip(root, r);
  for (const id of ['164.312(a)(1)', '164.312(d)']) {
    // round 21 (ruling 1): the best AUTOMATIC status; "no gaps found" needs an admin's confirmation of the inventory
    assert.equal(h[id].status, 'inventory-needs-confirmation', `${id}: ${h[id].summary}`);
    assert.match(h[id].summary, /no gaps found in the \d+ entry points? this scan found/i);
    assert.match(h[id].summary, /confirm/);
    assert.ok(Array.isArray(h[id].inventory) && h[id].inventory.length === inv.length, 'the inventory is one click away');
    assert.equal(h[id].findings.length, 0);
  }
  assert.equal(h['164.312(c)(1)'].status, 'no-findings', 'other controls keep their wording');
});

test('an ungated route that changes or reads protected data is still a gap; a public-looking name does not hide one that touches patients', () => {
  const root = seed({ 'package.json': PKG, 'app.js': L("const express = require('express');", "const db = require('./db');", "const app = express();",
    "app.post('/status', async (req, res) => res.json(await db.query('DELETE FROM patients WHERE id = ?', [Number(req.body.id)])));",
    "app.listen(3000);"), 'db.js': "module.exports = { query: async () => [] };\n" });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(main(r, /missing-auth/).map(f => f.line), [4]);
});

// ── Ruling 4: structural sanitizers through a local variable ──
test('an allow-list map with a constant fallback and a driver format result in a variable are structural', () => {
  const root = seed({ 'package.json': PKG, 'auth.js': AUTH, 'app.js': L("const express = require('express');", "const mysql = require('mysql2');", "const requireAuth = require('./auth');", "const pool = mysql.createPool({});", "const app = express();",
    "const SORTS = { name: 'name', dob: 'dob' };",
    "app.get('/a', requireAuth, (req, res) => { const col = SORTS[req.query.sort] ?? 'name'; pool.query('SELECT name FROM p ORDER BY ' + col); res.end(); });",
    "app.get('/b', requireAuth, (req, res) => { const col = SORTS[req.query.sort] || 'name'; pool.query('SELECT name FROM p ORDER BY ' + col); res.end(); });",
    "app.get('/c', requireAuth, (req, res) => { const sql = mysql.format('SELECT name FROM p WHERE name = ?', [req.query.n]); pool.query(sql); res.end(); });",
    "app.listen(3000);") });
  const r = scanRepo(root, OPTS);
  assert.deepEqual(r.coverage.injection.unresolved, [], JSON.stringify(r.coverage.injection));
  assert.deepEqual(main(r, /sql-injection/), []);
  const c1 = hip(root, r)['164.312(c)(1)'];
  assert.equal(c1.status, 'no-findings', c1.summary);
});

// ── Ruling 5: Helm ──
test('Helm: .Values are resolved from values.yaml (with defaults); an unresolvable exposure field marks the control partial', () => {
  const chart = (values, svcType) => ({
    'chart/Chart.yaml': 'apiVersion: v2\nname: clinic\nversion: 0.1.0\n',
    'chart/values.yaml': values,
    'chart/templates/svc.yaml': L('apiVersion: v1', 'kind: Service', 'metadata:', '  name: postgres', 'spec:', `  type: ${svcType}`, '  ports:', '    - port: 5432'),
    'chart/templates/deploy.yaml': L('apiVersion: apps/v1', 'kind: Deployment', 'metadata:', '  name: db', 'spec:', '  template:', '    spec:', '      securityContext:', '        runAsNonRoot: true', '        runAsUser: 999', '      containers:', '        - name: db', '          image: "postgres:16.2"', '          securityContext:', '            privileged: {{ .Values.db.privileged | default false }}'),
  });
  const r1 = scanRepo(seed(chart('service:\n  type: LoadBalancer\ndb:\n  privileged: false\n', '{{ .Values.service.type }}')), OPTS);
  assert.ok(main(r1, /exposed-service/).some(f => f.file === 'chart/templates/svc.yaml' && f.line === 6), JSON.stringify(r1.findings.map(f => [f.file, f.line, f.ruleId])));
  assert.ok(!main(r1, /privileged/).length);
  const r2 = scanRepo(seed(chart('service:\n  port: 5432\n', '{{ default "ClusterIP" .Values.service.type }}')), OPTS);
  assert.ok(!main(r2, /exposed-service/).length, 'the default ClusterIP applies');
  const root3 = seed(chart('db:\n  privileged: false\n', '{{ .Values.global.serviceType }}'));
  const r3 = scanRepo(root3, OPTS);
  assert.ok((r3.coverage.iacUnresolved || []).some(u => u.file === 'chart/templates/svc.yaml' && u.line === 6), JSON.stringify(r3.coverage.iacUnresolved));
  const h3 = hip(root3, r3);
  assert.notEqual(h3['164.312(e)(1)'].status, 'no-findings');
  assert.notEqual(h3['164.312(a)(1)'].status, 'no-gaps-found');
});

// ── precision: an undeclared npm import is not a path alias ──
test('jwt.verify from an undeclared npm package is not an unresolved database-sink call', () => {
  const root = seed({ 'package.json': '{"name":"x","dependencies":{"express":"4.19.2"}}', 'app.js': L("const express = require('express');", "const jwt = require('jsonwebtoken');", "const app = express();", "app.get('/me', (req, res) => res.json(jwt.verify(String(req.query.t), process.env.K, { algorithms: ['HS256'] })));") });
  assert.deepEqual(scanRepo(root, OPTS).coverage.injection.unresolved, []);
});
