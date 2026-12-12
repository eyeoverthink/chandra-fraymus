// Round 30 (after gauntlet r30-sec). Controller rulings:
//  1. FastAPI record-by-id bugs are not "gated" through a resource dependency. Only an auth dependency names the caller:
//     a Depends whose provider verifies a token, session or user (it gates), or returns a user or principal.
//     db=Depends(get_db) and other resource dependencies do not. db.get(Model, id), session.get / Session.get,
//     query(...).get(id) and filter_by(id=...) are lookups by id. An ownership helper the view calls with the record and
//     the caller counts only when it refuses (raises / aborts); one whose result is ignored is no check;
//  2. unusual JavaScript frameworks: Fastify routes are modelled (app and plugin scopes, fastify.register prefixes,
//     addHook onRequest / preHandler, route options onRequest / preHandler, decorated gates, jwtVerify); a Hono jwt
//     middleware written as an arrow wrapper is a gate; .prepare(sql).bind(id).run() / .all() / .first() with no owner
//     term is authz-unknown; request input concatenated or templated into prepare() is SQL injection;
//  3. a hardcoded JWT or HMAC signing key is high (two signers); Python reset / verification tokens from `random`, a
//     setattr loop over request fields and Django @csrf_exempt state-changing views on cookie sessions are reported;
//     HIPAA 164.312(a)(1) names the uncleared authz-unknown entry points.
// Fixtures are the auditor's r30 targets (test/fixtures/security-r30), with every key-shaped literal replaced by a
// placeholder that this file fills in from pieces when it copies a fixture into its scratch folder. No target code runs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { LOCAL_ORIGINS } from '../server/config.js';
migrateWorkspaces(db);
import { requireScopedApiAuth, installAccessRoutes } from '../server/mcp/auth.js';
import { scanRepo } from '../server/security/scan.js';
import { hipaaForScan } from '../server/security/hipaa.js';
import { installSecurityRoutes } from '../server/security/routes.js';
import { idorOf } from '../server/security/py-routes.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, 'fixtures', 'security-r30');
const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-r30-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
// fake keys, built from pieces so no key-shaped literal is committed
const FILL = {
  __R30_JWT_KEY__: ['careline', 'prod', 'jwt', '9f3b2c71d0a84e6b'].join('-'),
  __R30_AWS_ID__: ['AKIA', 'Q7RZ4TXLM2KD9WPE'].join(''),
  __R30_AWS_SECRET__: ['wJ7rXkP2mQ9vL4sT', '8nB3cF6hY1zA5dE0gR2uI9oK'].join(''),
};
let n = 0;
const fill = (t) => Object.entries(FILL).reduce((s, [k, v]) => s.split(k).join(v), t);
function copyDir(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dst = join(to, name === 'dot-env.example' ? '.env.example' : name);
    if (statSync(src).isDirectory()) copyDir(src, dst); else writeFileSync(dst, fill(readFileSync(src, 'utf8')));
  }
}
const fixture = (name) => { const root = join(SCRATCH, `${name}-${n++}`); copyDir(join(FIX, name), root); return root; };
const seed = (files) => {
  const root = join(SCRATCH, `t${n++}`);
  mkdirSync(root, { recursive: true });
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
};
const OPTS = { history: false, deps: false };
const L = (...l) => l.join('\n') + '\n';
const inv = (r) => r.coverage.auth.entries || [];
const dump = (r) => JSON.stringify(inv(r).map(e => `${e.state} ${e.method || ''} ${e.path || ''} ${e.file}:${e.line} ${String(e.why).slice(0, 100)}`), null, 1);
const main = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const stateOf = (r, method, path, file = null) => inv(r).find(e => e.method === method && e.path === path && (!file || e.file === file))?.state;
const lineIn = (root, rel, needle) => readFileSync(join(root, rel), 'utf8').split('\n').findIndex(l => l.includes(needle)) + 1;
const CLI = resolve(HERE, '..', 'scripts', 'security-scan.mjs');
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env }, timeout: 120_000 });

// ── HTTP setup (before any test: node:test starts tests while the module awaits) ───────────────────────────────────────────────────────────────
const BOOT = ['r30', 'boot', 'admin', 'token', 'only', 'for', 'this', 'test', 'file'].join('-');
const prevEnv = { token: process.env.MCP_ADMIN_TOKEN, user: process.env.MCP_ADMIN_USER };
process.env.MCP_ADMIN_TOKEN = BOOT; delete process.env.MCP_ADMIN_USER;
after(() => { if (prevEnv.token === undefined) delete process.env.MCP_ADMIN_TOKEN; else process.env.MCP_ADMIN_TOKEN = prevEnv.token; if (prevEnv.user !== undefined) process.env.MCP_ADMIN_USER = prevEnv.user; });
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

// ── Ruling 1: FastAPI record-by-id bugs are not gated by a resource dependency ──────────────────────────────────────
test('py-idor-A: the 3 routes with db=Depends(get_db) are authz-unknown, and --fail-on high exits 1', () => {
  const root = fixture('py-idor-A');
  const r = scanRepo(root, OPTS);
  const az = inv(r).filter(e => e.state === 'authz-unknown');
  assert.deepEqual(az.map(e => `${e.method} ${e.path}`).sort(), ['DELETE /appointments/{aid}', 'GET /labs/{lid}', 'GET /patients/{pid}/chart'], dump(r));
  for (const e of az) assert.match(e.why, /not scoped to the caller/);
  assert.equal(r.entryResults.filter(x => x.ruleId === 'chandra/entry-authz-unknown' && x.severity === 'high').length, 3);
  const c = cli(root, '--no-deps', '--fail-on', 'high');
  assert.equal(c.status, 1, c.stdout + c.stderr);
});

test('py-idor-B (a module-level session) gives the same 3 authz-unknown, db.get(Model, id) included', () => {
  const r = scanRepo(fixture('py-idor-B'), OPTS);
  assert.deepEqual(inv(r).filter(e => e.state === 'authz-unknown').map(e => `${e.method} ${e.path}`).sort(), ['DELETE /appointments/{aid}', 'GET /labs/{lid}', 'GET /patients/{pid}/chart'], dump(r));
});

test('py-careline: the FastAPI / Flask / Django IDORs are authz-unknown and the safe traps stay gated', () => {
  const root = fixture('py-careline');
  const r = scanRepo(root, OPTS);
  const fa = (m, p) => stateOf(r, m, p, 'api/main.py');
  // safe traps: ensure_owner() refuses (P1, P5), a tenant filter (P2), a DI-scoped query (P13)
  assert.equal(fa('GET', '/patients/{pid}'), 'gated', dump(r));
  assert.equal(fa('PUT', '/patients/{pid}'), 'gated', dump(r));
  assert.equal(fa('GET', '/notes/{nid}'), 'gated', dump(r));
  assert.equal(fa('GET', '/v2/notes/{nid}'), 'gated', dump(r));
  // real: the helper's bool result is ignored (P3), auth only with no owner term (P4)
  assert.equal(fa('GET', '/labs/{lid}'), 'authz-unknown', dump(r));
  assert.equal(fa('DELETE', '/appointments/{aid}'), 'authz-unknown', dump(r));
  // P10: no auth dependency at all, a record by id: a gap with a missing-auth finding
  assert.equal(fa('GET', '/export/{pid}'), 'gap', dump(r));
  assert.ok(r.findings.some(f => f.ruleId === 'py/missing-auth' && f.file === 'api/main.py' && f.line === lineIn(root, 'api/main.py', '@app.get("/export/{pid}")')), JSON.stringify(main(r).map(f => `${f.file}:${f.line} ${f.ruleId}`)));
  assert.equal(fa('GET', '/health'), 'public', dump(r));
  // Flask and Django, unchanged from r29
  assert.equal(stateOf(r, 'GET', '/rx/<int:rid>'), 'gated', dump(r));
  assert.equal(stateOf(r, 'POST', '/rx/<int:rid>/refill'), 'authz-unknown', dump(r));
  assert.equal(stateOf(r, 'ALL', 'invoices/<int:pk>/'), 'authz-unknown', dump(r));
  assert.equal(stateOf(r, 'ALL', 'me/invoices/<int:pk>/'), 'gated', dump(r));
  assert.equal(stateOf(r, 'ALL', 'me/invoices/<int:pk>/edit/'), 'gated', dump(r));
  assert.equal(stateOf(r, 'ALL', 'cards/<int:pk>/delete/'), 'authz-unknown', dump(r));
});

test('idorOf: a resource dependency is not the caller; db.get, session.get, Session.get, query().get and filter_by(id=) are lookups by id', () => {
  const auth = (p) => /user|principal/.test(p);
  const sig = (deps) => `def v(rid: int, ${deps}):`;
  for (const body of ['    return db.get(Rx, rid)', '    return session.get(Rx, rid)', '    return Session.get(Rx, rid)', '    return db.query(Rx).get(rid)', '    return db.query(Rx).filter_by(id=rid).first()', '    s.execute(select(Rx).where(Rx.id == rid))']) {
    assert.ok(idorOf({ body, sig: sig('user=Depends(current_user), db=Depends(get_db)'), params: ['rid'], isAuthDep: auth }), body);
  }
  // scoped by the caller: no finding
  assert.equal(idorOf({ body: '    return db.query(Rx).filter_by(id=rid, owner=user["sub"]).first()', sig: sig('user=Depends(current_user), db=Depends(get_db)'), params: ['rid'], isAuthDep: auth }), null);
  // a provider that returns a principal names the caller
  assert.equal(idorOf({ body: '    return notes.filter(Note.id == rid).first()', sig: sig('notes=Depends(scoped_notes)'), params: ['rid'], isAuthDep: (p) => p === 'scoped_notes' }), null);
  // a refusing helper with the record and the caller; one that only returns a bool is ignored
  const helper = (name) => name === 'ensure_owner';
  assert.equal(idorOf({ body: '    r = db.get(Rx, rid)\n    ensure_owner(r, user)\n    return r', sig: sig('user=Depends(current_user), db=Depends(get_db)'), params: ['rid'], isAuthDep: auth, refusingHelper: helper }), null);
  assert.ok(idorOf({ body: '    r = db.get(Rx, rid)\n    can_see(user, r)\n    return r', sig: sig('user=Depends(current_user), db=Depends(get_db)'), params: ['rid'], isAuthDep: auth, refusingHelper: helper }));
});

const PY_CLEAN = {
  'api/main.py': L('import os, jwt, sqlite3', 'from fastapi import FastAPI, Depends, HTTPException, Header', 'app = FastAPI()',
    'def current_user(authorization: str = Header(...)):', '    try:', '        return jwt.decode(authorization.removeprefix("Bearer "), os.environ["JWT_KEY"], algorithms=["HS256"])', '    except jwt.PyJWTError:', '        raise HTTPException(status_code=401)',
    'def conn():', '    return sqlite3.connect(os.environ["DB"])',
    '@app.get("/healthz")', 'def health():', '    return {"ok": True}',
    '@app.get("/me/visits")', 'def my_visits(user=Depends(current_user)):', '    return conn().execute("SELECT id, at FROM visits WHERE patient = ?", (user["sub"],)).fetchall()',
    '@app.get("/me/visits/{vid}")', 'def my_visit(vid: int, user=Depends(current_user)):', '    row = conn().execute("SELECT * FROM visits WHERE id = ? AND patient = ?", (vid, user["sub"])).fetchone()', '    if not row:', '        raise HTTPException(404)', '    return row'),
  'web/app.py': L('import os, sqlite3', 'from flask import Flask, abort', 'from flask_login import login_required, current_user', 'app = Flask(__name__)', 'app.config["SECRET_KEY"] = os.environ["FLASK_SECRET"]',
    '@app.route("/")', 'def index():', '    return "ok"',
    '@app.route("/rx/<int:rid>")', '@login_required', 'def rx(rid):', '    row = sqlite3.connect(os.environ["DB"]).execute("SELECT * FROM rx WHERE id=? AND owner=?", (rid, current_user.id)).fetchone()', '    if row is None:', '        abort(404)', '    return dict(zip(["id", "drug"], row))'),
};
test('py-clean stays at 0 findings and 0 uncleared entries', () => {
  const r = scanRepo(seed(PY_CLEAN), OPTS);
  assert.equal(main(r).length, 0, JSON.stringify(main(r)));
  assert.equal(r.entryResults.length, 0, JSON.stringify(r.entryResults));
  assert.equal(inv(r).filter(e => e.state === 'gated').length, 3, dump(r));
});

// ── Ruling 2: unusual JavaScript frameworks ─────────────────────────────────────────────────────────────────────────
test('js-quill: Fastify is modelled (J1 gated, J2 authz-unknown), J6 is SQL injection, Hono raises no missing-auth, J7 gated', () => {
  const root = fixture('js-quill');
  const r = scanRepo(root, OPTS);
  assert.equal(stateOf(r, 'GET', '/api/charts/:id', 'src/fastify/charts.js'), 'gated', dump(r));
  assert.equal(stateOf(r, 'DELETE', '/api/charts/:id', 'src/fastify/charts.js'), 'authz-unknown', dump(r));
  assert.equal(stateOf(r, 'GET', '/api/public/status', 'src/fastify/server.js'), 'public', dump(r));
  assert.deepEqual(inv(r).filter(e => e.state === 'unmodelled'), [], dump(r));
  assert.deepEqual(r.coverage.auth.frameworks || [], []);
  const hono = main(r).filter(f => f.file === 'src/hono/edge.js');
  assert.deepEqual(hono.filter(f => /missing-auth/.test(f.ruleId)), [], JSON.stringify(hono));
  assert.ok(hono.some(f => f.ruleId === 'js/sql-injection' && f.line === lineIn(root, 'src/hono/edge.js', "c.req.param('id')).all()")), JSON.stringify(hono));
  assert.equal(stateOf(r, 'GET', '/api/me/visits/:id', 'src/hono/edge.js'), 'gated', dump(r));
  // nothing else is a high or critical finding (J3-J5, J8-J10, J13, J14 are clean)
  const serious = main(r).filter(f => ['high', 'critical'].includes(f.severity) && !(f.file === 'src/hono/edge.js' && f.ruleId === 'js/sql-injection'));
  assert.deepEqual(serious.map(f => `${f.file}:${f.line} ${f.ruleId}`), []);
});

test('hono-direct: a D1 .prepare(...).bind(id).run() delete with no owner term is authz-unknown; the owner-scoped read is gated', () => {
  const r = scanRepo(fixture('hono-direct'), OPTS);
  assert.equal(stateOf(r, 'DELETE', '/api/visits/:id'), 'authz-unknown', dump(r));
  assert.equal(stateOf(r, 'GET', '/api/me/visits/:id'), 'gated', dump(r));
  // the same app with the arrow-wrapper middleware
  const arrow = scanRepo(seed({ 'package.json': '{"name":"h","dependencies":{"hono":"4.6.5"}}', 'edge.js': readFileSync(join(FIX, 'hono-direct', 'edge.js'), 'utf8').replace("app.use('/api/*', jwt({ secret: process.env.JWT_SECRET }));", "app.use('/api/*', (c, next) => jwt({ secret: c.env.JWT_SECRET })(c, next));") }), OPTS);
  assert.equal(stateOf(arrow, 'DELETE', '/api/visits/:id'), 'authz-unknown', dump(arrow));
  assert.equal(stateOf(arrow, 'GET', '/api/me/visits/:id'), 'gated', dump(arrow));
  assert.deepEqual(main(arrow).filter(f => /missing-auth/.test(f.ruleId)), []);
  // .all() and .first() reads by id are authz-unknown too
  const reads = scanRepo(seed({ 'edge.js': L("import { Hono } from 'hono';", "import { jwt } from 'hono/jwt';", 'const app = new Hono();', "app.use('/api/*', jwt({ secret: 'x' }));",
    "app.get('/api/a/:id', async (c) => c.json(await c.env.DB.prepare('SELECT * FROM visits WHERE id = ?').bind(c.req.param('id')).first()));",
    "app.get('/api/b/:id', async (c) => c.json((await c.env.DB.prepare('SELECT * FROM visits WHERE id = ?').bind(c.req.param('id')).all()).results));", 'export default app;') }), OPTS);
  assert.equal(stateOf(reads, 'GET', '/api/a/:id'), 'authz-unknown', dump(reads));
  assert.equal(stateOf(reads, 'GET', '/api/b/:id'), 'authz-unknown', dump(reads));
});

test('SQL injection by concatenation or a template into prepare() (Hono c.req.param / c.req.query)', () => {
  const r = scanRepo(seed({ 'edge.js': L("import { Hono } from 'hono';", 'const app = new Hono();',
    "app.get('/a/:id', async (c) => c.json(await c.env.DB.prepare(`SELECT * FROM notes WHERE id = ${c.req.param('id')}`).all()));",
    "app.get('/b', async (c) => { const q = c.req.query('q'); return c.json(await c.env.DB.prepare('SELECT * FROM notes WHERE body LIKE \\'%' + q + '%\\'').all()); });",
    "app.get('/c/:id', async (c) => c.json(await c.env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(c.req.param('id')).all()));", 'export default app;') }), OPTS);
  const sqli = r.findings.filter(f => f.ruleId === 'js/sql-injection').map(f => f.line).sort();
  assert.deepEqual(sqli, [3, 4], JSON.stringify(r.findings.map(f => `${f.line} ${f.ruleId}`)));
});

test('Fastify: route options onRequest / preHandler gate, register prefixes join, a plugin hook covers its routes only, an ungated write is a gap', () => {
  const r = scanRepo(seed({
    'package.json': '{"name":"f","dependencies":{"fastify":"4.28.1","@fastify/jwt":"8.0.1"}}',
    'server.js': L("const Fastify = require('fastify');", "const fjwt = require('@fastify/jwt');", "const db = require('./db');", 'const app = Fastify();',
      'app.register(fjwt, { secret: process.env.JWT_SECRET });',
      "app.decorate('authenticate', async (request, reply) => { try { await request.jwtVerify(); } catch (err) { reply.code(401).send(err); } });",
      "app.get('/patients/:id', { onRequest: [app.authenticate] }, async (request) => db.patientFor(request.params.id, request.user.sub));",
      "app.post('/notes', { preHandler: app.authenticate }, async (request) => db.addNote(request.user.sub, request.body.text));",
      "app.route({ method: 'DELETE', url: '/notes/:id', preHandler: [app.authenticate], handler: async (request) => db.deleteNote(request.params.id) });",
      "app.post('/open', async (request) => db.addNote(null, request.body.text));",
      "app.register(require('./admin'), { prefix: '/admin' });",
      "app.register(async function (inst) { inst.addHook('onRequest', inst.authenticate); inst.get('/visits/:id', async (req) => db.visitFor(req.params.id, req.user.sub)); }, { prefix: '/v1' });",
      "app.get('/self', async (request, reply) => { try { await request.jwtVerify(); } catch { return reply.code(401).send(); } return db.me(request.user.sub); });",
      'app.listen({ port: 3000 });'),
    'admin.js': L("module.exports = async function admin(fastify) {", "  fastify.addHook('preHandler', fastify.authenticate);", "  fastify.get('/users/:id', async (req) => require('./db').userFor(req.params.id, req.user.sub));", '};'),
    'db.js': L("const { Pool } = require('pg');", 'const pool = new Pool();',
      "exports.patientFor = (id, sub) => pool.query('SELECT * FROM patients WHERE id = $1 AND owner = $2', [id, sub]);",
      "exports.addNote = (sub, t) => pool.query('INSERT INTO notes (owner, body) VALUES ($1, $2)', [sub, t]);",
      "exports.deleteNote = (id) => pool.query('DELETE FROM notes WHERE id = $1', [id]);",
      "exports.visitFor = (id, sub) => pool.query('SELECT * FROM visits WHERE id = $1 AND owner = $2', [id, sub]);",
      "exports.userFor = (id, sub) => pool.query('SELECT * FROM users WHERE id = $1 AND org = $2', [id, sub]);",
      "exports.me = (sub) => pool.query('SELECT * FROM users WHERE id = $1', [sub]);"),
  }), OPTS);
  assert.equal(stateOf(r, 'GET', '/patients/:id'), 'gated', dump(r));
  assert.equal(stateOf(r, 'POST', '/notes'), 'gated', dump(r));
  assert.equal(stateOf(r, 'DELETE', '/notes/:id'), 'authz-unknown', dump(r));
  assert.equal(stateOf(r, 'POST', '/open'), 'gap', dump(r));
  assert.ok(r.findings.some(f => f.ruleId === 'express/missing-auth' && f.file === 'server.js' && f.line === 10), JSON.stringify(main(r).map(f => `${f.file}:${f.line} ${f.ruleId}`)));
  assert.equal(stateOf(r, 'GET', '/admin/users/:id'), 'gated', dump(r));
  assert.equal(stateOf(r, 'GET', '/v1/visits/:id'), 'gated', dump(r));
  assert.equal(stateOf(r, 'GET', '/self'), 'gated', dump(r));
  assert.deepEqual(inv(r).filter(e => e.state === 'unmodelled'), [], dump(r));
});

test('Fastify: a plugin nobody registers is unknown, not gated or public; a decorator that never refuses is no gate', () => {
  const r = scanRepo(seed({
    'package.json': '{"name":"f","dependencies":{"fastify":"4.28.1"}}',
    'server.js': L("const Fastify = require('fastify');", 'const app = Fastify();', "app.decorate('authenticate', async (request) => { request.log.info('hi'); });",
      "app.register(async (f) => { f.addHook('onRequest', f.authenticate); f.post('/records', async (req) => require('./db').save(req.body.x)); });", 'app.listen({ port: 3000 });'),
    'orphan.js': L('module.exports = async function orphan(fastify) {', "  fastify.get('/orphan/:id', async (req) => require('./db').load(req.params.id));", '};'),
    'db.js': L("const { Pool } = require('pg');", 'const pool = new Pool();', "exports.save = (x) => pool.query('INSERT INTO records (x) VALUES ($1)', [x]);", "exports.load = (id) => pool.query('SELECT * FROM records WHERE id = $1', [id]);"),
  }), OPTS);
  assert.equal(stateOf(r, 'POST', '/records'), 'gap', dump(r));
  assert.equal(stateOf(r, 'GET', '/orphan/:id'), 'unknown', dump(r));
});

// ── Ruling 3: severity, missing rules and HIPAA wording ─────────────────────────────────────────────────────────────
test('py-careline: P14 (the JWT signing key) is high and masked; P5 mass assignment, P7 weak reset token and P20 CSRF are reported', () => {
  const root = fixture('py-careline');
  const r = scanRepo(root, OPTS);
  const f = (rule, rel, needle) => r.findings.find(x => x.ruleId === rule && x.file === rel && x.line === lineIn(root, rel, needle));
  const all = JSON.stringify(r.findings.map(x => `${x.file}:${x.line} ${x.ruleId} ${x.severity}`));
  const key = f('js/hardcoded-secret', 'api/auth.py', 'SECRET_KEY =');
  assert.ok(key, all);
  assert.equal(key.severity, 'high');
  assert.doesNotMatch(JSON.stringify(r), new RegExp(FILL.__R30_JWT_KEY__));
  assert.doesNotMatch(JSON.stringify(r), new RegExp(FILL.__R30_AWS_SECRET__));
  const ma = f('py/mass-assignment', 'api/main.py', 'for k, v in data.items():') || f('py/mass-assignment', 'api/main.py', 'setattr(p, k, v)');
  assert.ok(ma, all);
  assert.equal(ma.severity, 'high');
  const wr = f('py/weak-random', 'api/main.py', 'random.randint');
  assert.ok(wr, all);
  assert.equal(wr.severity, 'high');
  const cs = r.findings.find(x => x.ruleId === 'py/csrf' && x.file === 'clinic/views.py');
  assert.ok(cs, all);
  assert.ok([lineIn(root, 'clinic/views.py', '@csrf_exempt'), lineIn(root, 'clinic/views.py', 'def delete_card')].includes(cs.line), all);
  // the safe traps make no new findings: secrets.token_urlsafe, a field allow-list, csrf_exempt on a read
  const safe = scanRepo(seed({
    'a.py': L('import secrets, random', 'from flask import Flask, request', 'app = Flask(__name__)',
      'def reset_token():', '    return secrets.token_urlsafe(32)',
      'def shuffle_tiles(tiles):', '    random.shuffle(tiles)', '    return random.choice(tiles)',
      '@app.route("/p/<int:pid>", methods=["PUT"])', 'def upd(pid):', '    data = request.get_json()', '    for k, v in data.items():', '        if k in ("name", "phone"):', '            setattr(P.query.get(pid), k, v)', '    return "ok"'),
    'clinic/urls.py': L('from django.urls import path', 'from . import views', "urlpatterns = [path('ping/', views.ping)]"),
    'clinic/views.py': L('from django.views.decorators.csrf import csrf_exempt', 'from django.http import JsonResponse', '@csrf_exempt', 'def ping(request):', '    return JsonResponse({"ok": True})'),
  }), OPTS);
  assert.deepEqual(safe.findings.filter(x => /weak-random|mass-assignment|\/csrf/.test(x.ruleId)).map(x => `${x.file}:${x.line} ${x.ruleId}`), []);
});

test('a JWT / HMAC signing key written into JavaScript is high too (jwt.sign, createHmac)', () => {
  const K = ['q7Rz4TxLm2Kd', '9WpE8nB3cF6h'].join('');
  const r = scanRepo(seed({ 'a.js': L("const jwt = require('jsonwebtoken');", "const crypto = require('crypto');", `const TOKEN_KEY = '${K}';`, `const MAC_SALT_VALUE = '${K}x';`,
    "exports.issue = (sub) => jwt.sign({ sub }, TOKEN_KEY, { algorithm: 'HS256', expiresIn: '1h' });",
    "exports.mac = (body) => crypto.createHmac('sha256', MAC_SALT_VALUE).update(body).digest('hex');") }), OPTS);
  const at = (line) => r.findings.find(f => f.line === line && /secret/.test(f.ruleId));
  assert.equal(at(3)?.severity, 'high', JSON.stringify(r.findings));
  assert.equal(at(4)?.severity, 'high', JSON.stringify(r.findings));
});

test('HIPAA 164.312(a)(1) names the uncleared authz-unknown entries, whatever else is open', () => {
  const root = fixture('py-idor-B');
  const r = scanRepo(root, OPTS);
  const hip = hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage });
  const row = hip.safeguards.find(s => s.id === '164.312(a)(1)');
  assert.match(row.summary, /3 authz-unknown/, row.summary);
  for (const p of ['GET /labs/{lid}', 'DELETE /appointments/{aid}', 'GET /patients/{pid}/chart']) assert.ok(row.summary.includes(p), row.summary);
  assert.notEqual(row.status, 'no-gaps-found');
  // with no findings at all, the row still names them (the count of findings alone would read "0 open critical/high")
  const bare = hipaaForScan({ root, findings: [], scanned: true, coverage: r.coverage }).safeguards.find(s => s.id === '164.312(a)(1)');
  for (const p of ['GET /labs/{lid}', 'DELETE /appointments/{aid}', 'GET /patients/{pid}/chart']) assert.ok(bare.summary.includes(p), bare.summary);
  assert.doesNotMatch(bare.summary, /0 open critical\/high in the main list\.(?! \(plus)/);
});

// ── HTTP: one admin cannot clear the high signing key ──
test('P14 needs two signers: one admin\'s false_positive leaves it pending and counted, and CI still fails on high', async () => {
  const root = fixture('py-careline');
  const s = await call('POST', '/api/security/findings/scan', { body: { path: root } });
  assert.equal(s.status, 201, await s.clone().text());
  const list = (await (await call('GET', `/api/security/findings?root=${encodeURIComponent(root)}`)).json()).findings;
  const key = list.find(f => f.ruleId === 'js/hardcoded-secret' && f.file === 'api/auth.py');
  assert.ok(key, JSON.stringify(list.map(f => `${f.file}:${f.line} ${f.ruleId}`)));
  assert.equal(key.severity, 'high');
  const st = await call('POST', `/api/security/findings/${key.fingerprint}/status`, { body: { status: 'false_positive', note: 'the key is only used in local development, ticket SEC-130' } });
  assert.equal(st.status, 200, await st.clone().text());
  const f = await (await call('GET', `/api/security/findings/${key.fingerprint}`)).json();
  assert.equal(f.reviewState, 'pending', JSON.stringify(f));
  assert.equal(f.counted, true);
  const ex = await call('POST', '/api/security/findings/approvals/export', { body: { root } });
  assert.equal(ex.status, 201, await ex.clone().text());
  const doc = await ex.json();
  assert.equal(doc.body.entries.filter(e => e.ruleId === 'js/hardcoded-secret').length, 0);
  const file = join(SCRATCH, `approvals-${n++}.json`); writeFileSync(file, JSON.stringify(doc));
  const c = cli(root, '--no-deps', '--fail-on', 'high', '--approvals', file, '--approvals-key', doc.publicKeyHex);
  assert.equal(c.status, 1, c.stdout + c.stderr);
  assert.doesNotMatch(c.stdout + c.stderr, new RegExp(FILL.__R30_JWT_KEY__));
});
