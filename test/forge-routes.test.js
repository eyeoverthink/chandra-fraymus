// Model Forge routes: minting a forge receipt is an admin write; timing, runs and entities are reads; model_forge tool.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { createToken, requireScopedApiAuth, apiScopeFor } from '../server/mcp/auth.js';
const { installForgeRoutes, createForgeTools } = await import('../server/forge/routes.js');
const { createModelEntity, setForgeComponent } = await import('../server/forge/store.js');

process.env.CHANDRA_REQUIRE_API_AUTH = '1';

const app = express();
app.use(express.json());
app.use('/api', requireScopedApiAuth());
installForgeRoutes(app);
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const NAME = 'forge-routes-test';
const read = createToken('forge-user', NAME, ['read']);
const run = createToken('forge-user', NAME, ['run']);
const admin = createToken('forge-user', NAME, ['admin']);

after(() => {
  db.prepare('DELETE FROM access_tokens WHERE name = ?').run(NAME);
  delete process.env.CHANDRA_REQUIRE_API_AUTH;
  server.closeAllConnections?.();
  server.close();
});

const call = (method, path, token, body) => fetch(base + path, {
  method,
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token.token}` } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

const body = (extra = {}) => ({ step: 'seal', subject: 'routes-v1', artifactSha256: 'cd'.repeat(32),
  timing: { host: 'fraymus-home', hardware: 'rtx', wallSeconds: 3, tokensIn: 0, tokensOut: 0 }, ...extra });

const tool = () => createForgeTools().find(t => t.name === 'model_forge');

test('requiredScope says admin for forge receipts', () => {
  assert.equal(apiScopeFor('POST', '/api/forge/receipts'), 'admin');
  assert.equal(apiScopeFor('POST', '/API/Forge/Receipts/'), 'admin');
  assert.equal(apiScopeFor('POST', '/api//forge//receipts'), 'admin');
  assert.equal(apiScopeFor('GET', '/api/forge/receipts'), 'read');
  assert.equal(apiScopeFor('GET', '/api/forge/timing'), 'read');
});

test('a run-scoped token cannot mint a forge receipt', async () => {
  const before = db.prepare("SELECT COUNT(*) n FROM tool_receipts WHERE kind = 'forge'").get().n;
  assert.equal((await call('POST', '/api/forge/receipts', run, body())).status, 403);
  assert.equal((await call('POST', '/api/forge/receipts', read, body())).status, 403);
  assert.equal((await call('POST', '/api/forge/receipts', null, body())).status, 401);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tool_receipts WHERE kind = 'forge'").get().n, before);
});

test('admin mints, then timing shows it', async () => {
  const r = await call('POST', '/api/forge/receipts', admin, body());
  assert.equal(r.status, 201);
  const out = await r.json();
  assert.match(out.id, /\S/);
  assert.match(out.runId, /^forge_seal_/);
  const t = await (await call('GET', '/api/forge/timing', read)).json();
  const row = t.summary.find(s => s.step === 'seal' && s.host === 'fraymus-home');
  assert.ok(row && row.runs >= 1);
  const runs = await (await call('GET', '/api/forge/runs?step=seal&host=fraymus-home', read)).json();
  assert.equal(runs.runs[0].receiptId, out.id);
});

test('entityId is recorded on the run row, and the entity lists its receipts with a check', async () => {
  const e = createModelEntity({ name: 'routes entity' });
  const r = await call('POST', '/api/forge/receipts', admin, body({ step: 'evaluate', entityId: e.id }));
  assert.equal(r.status, 201);
  const { id } = await r.json();
  const runs = await (await call('GET', '/api/forge/runs?step=evaluate', read)).json();
  assert.equal(runs.runs.find(x => x.receiptId === id).entityId, e.id);
  setForgeComponent(e.id, 'eval', [{ suite: 'abc', receipt: id }]);
  setForgeComponent(e.id, 'adapter', { data: { receipt: 'rc-no-such' } });
  const got = await (await call('GET', `/api/forge/entities/${e.id}`, read)).json();
  assert.equal(got.id, e.id);
  assert.deepEqual(got.receipts.map(x => x.id).sort(), [id, 'rc-no-such'].sort());
  assert.equal(got.receipts.find(x => x.id === id).check.ok, true);
  assert.equal(got.receipts.find(x => x.id === 'rc-no-such').check.ok, false);
  const list = await (await call('GET', '/api/forge/entities', read)).json();
  assert.ok(list.entities.some(x => x.id === e.id));
  assert.equal((await call('GET', '/api/forge/entities/model--nope-nope', read)).status, 404);
  assert.equal((await call('POST', '/api/forge/receipts', admin, body({ entityId: 'model--nope-nope' }))).status, 400);
});

test('bad artifact hash is 400', async () => {
  const before = db.prepare("SELECT COUNT(*) n FROM tool_receipts WHERE kind = 'forge'").get().n;
  const r = await call('POST', '/api/forge/receipts', admin, body({ artifactSha256: 'xyz' }));
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /artifactSha256/);
  assert.equal((await call('POST', '/api/forge/receipts', admin, body({ step: 'nope' }))).status, 400);
  assert.equal((await call('POST', '/api/forge/receipts', admin, body({ timing: { host: 'evil.com', wallSeconds: 1 } }))).status, 400);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tool_receipts WHERE kind = 'forge'").get().n, before);
});

test('model_forge status and timing', async () => {
  const t = tool();
  assert.equal(t.group, 'skill');
  assert.equal(t.risk, 'safe');
  const s = await t.execute({ args: { action: 'status' } });
  assert.ok(s.entities && typeof s.entities === 'object');
  assert.ok(Array.isArray(s.newestRuns) && s.newestRuns.length <= 5);
  const tm = await t.execute({ args: { action: 'timing' } });
  assert.ok(Array.isArray(tm.summary));
});

test('model_forge verify reports a tampered receipt', async () => {
  const r = await call('POST', '/api/forge/receipts', admin, body({ subject: 'tamper-me' }));
  const { id } = await r.json();
  const t = tool();
  assert.equal((await t.execute({ args: { action: 'verify', id } })).ok, true);
  const row = db.prepare('SELECT receipt FROM tool_receipts WHERE id = ?').get(id);
  const rec = JSON.parse(row.receipt);
  rec.statement = { ...(rec.statement || {}), tampered: true };
  db.prepare('UPDATE tool_receipts SET receipt = ? WHERE id = ?').run(JSON.stringify(rec), id);
  const v = await t.execute({ args: { action: 'verify', id } });
  assert.equal(v.ok, false);
  const all = await t.execute({ args: { action: 'verify' } });
  assert.equal(all.ok, false);
  assert.ok(all.problems.some(p => p.includes(id)));
  // put it back so other tests in this scratch DB keep a valid chain
  db.prepare('UPDATE tool_receipts SET receipt = ? WHERE id = ?').run(row.receipt, id);
});
