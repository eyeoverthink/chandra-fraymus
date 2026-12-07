// Red-team R3 (2026-12-07, F:\Claude-Work\chandra-gauntlet\r2-client-7-redteam\poc-5-run-scope-to-code.mjs and
// poc-8): a 'run'-scope token reached POST /api/tts/speak (PowerShell, R1) and POST /api/hermes/execute (vps_command
// ssh, db_query over chandra.db). Writes that run host commands or read secrets now need 'admin'.
// Also R11: fraymus.openclaw.execute refuses instead of being one rename away from ssh-anything.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { createToken, requireScopedApiAuth, apiScopeFor } from '../server/mcp/auth.js';

const ADMIN_NOW = [
  ['POST', '/api/hermes/execute'], ['POST', '/api/fraymus/motor/execute'], ['POST', '/api/fraymus/motor/dispatch'],
  ['POST', '/api/tts/speak'], ['POST', '/api/voice/listen'], ['POST', '/api/extension/abc/eval'], ['POST', '/api/desktop/sessions'],
  ['POST', '/api/db-optimize/explain'], ['POST', '/api/db-optimize/vacuum'], ['POST', '/api/integrity/plasmid/restore'],
  ['POST', '/api/perspective/plasmid/restore'], ['POST', '/api/resilience/backups'], ['POST', '/api/fraymus-os/skills/x/enable'],
  ['POST', '/api/cast/colab/import'], ['POST', '/API/Hermes/Execute/'], ['POST', '/api//tts//speak'],
];
const STILL_RUN = [['POST', '/api/fleet/runs'], ['POST', '/api/stt/transcribe'], ['POST', '/api/hermes/run/hermes.calc'], ['POST', '/api/tools/x/run']];

test('R3: command-running and secret-reading writes need the admin scope', () => {
  for (const [m, p] of ADMIN_NOW) assert.equal(apiScopeFor(m, p), 'admin', p);
  for (const [m, p] of STILL_RUN) assert.equal(apiScopeFor(m, p), 'run', p);
  assert.equal(apiScopeFor('GET', '/api/tts/voices'), 'read');
});

const NAME = 'redteam-r3-test';
const saved = process.env.CHANDRA_REQUIRE_API_AUTH;
let server, base, run, admin;
before(async () => {
  process.env.CHANDRA_REQUIRE_API_AUTH = '1';
  run = createToken('r3-runner', NAME, ['run']).token;
  admin = createToken('r3-admin', NAME, ['admin']).token;
  const app = express();
  app.use('/api', requireScopedApiAuth());
  app.use((req, res) => res.json({ reached: req.path }));   // stub: nothing runs
  server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  db.prepare('DELETE FROM access_tokens WHERE name = ?').run(NAME);
  if (saved === undefined) delete process.env.CHANDRA_REQUIRE_API_AUTH; else process.env.CHANDRA_REQUIRE_API_AUTH = saved;
  server.closeAllConnections?.(); server.close();
});

const post = (path, token) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: '{}' });

test('R3: a run-scope token gets 403 on the new admin routes; admin gets through; no token 401', async () => {
  for (const [, p] of ADMIN_NOW.slice(0, 14)) {
    assert.equal((await post(p, run)).status, 403, p);
    assert.equal((await post(p, admin)).status, 200, p);
  }
  assert.equal((await post('/api/tts/speak')).status, 401);
  assert.equal((await post('/api/fleet/runs', run)).status, 200, 'run scope still runs agents');
});

test('R11: fraymus.openclaw.execute refuses and never reaches the gateway', async () => {
  const { createFraymusTools } = await import('../server/fraymus-tools.js');
  const oc = createFraymusTools().find(t => t.name === 'fraymus.openclaw.execute');
  assert.ok(oc);
  await assert.rejects(oc.execute({ args: { action: 'execute_native_skill', payload: { skill: 'db_query', sql: 'SELECT 1' } } }, {}), /disabled for agents/);
});
