// Affect Phase E end to end through driveRun with a stub model: a tool that decides per call whether a person is needed
// (callGated, its approvalWhen says no) runs straight through for a calm agent and with affect off, but a frightened
// agent (risk_budget < 0.35) stops and asks a person first. Affect only ever adds that ask.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-affect-approval-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/concierge.md', import.meta.url), join(root, 'agents', 'concierge.md'));
process.env.CHANDRA_DATA_DIR = join(root, 'data');
delete process.env.CHANDRA_AFFECT;

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/api/tags')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] })); }
    if (req.url.startsWith('/api/ps')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [] })); }
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    const msgs = b.messages || [];
    const turn = msgs.slice(msgs.map(m => m.role).lastIndexOf('user'));
    const user = [...msgs].reverse().find(m => m.role === 'user')?.content || '';
    const message = /press the gated button/.test(user) && !turn.some(m => m.role === 'tool')
      ? { role: 'assistant', content: '', tool_calls: [{ function: { name: 'test.gated', arguments: { target: 'ok' } } }] }
      : { role: 'assistant', content: 'pressed' };
    res.setHeader('content-type', 'application/x-ndjson');
    if (b.stream) { res.write(JSON.stringify({ message }) + '\n'); res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n'); }
    else res.end(JSON.stringify({ message, done: true }));
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.MODEL_HOSTS = '';
process.env.FRAYMUS_DEFAULT_MODEL = 'stub:latest';

const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const { db } = await import('../server/db.js');
const fleet = await import('../server/fleet/runtime.js');
const { applyAffect } = await import('../server/affect/store.js');
const { affectDials } = await import('../server/affect/hooks.js');
const { runOutcomeEvent } = await import('../server/affect/appraiser.js');
fleet.initFleet({ broadcast: () => {} });
let presses = 0;
fleet.addFleetTools([{ name: 'test.gated', group: 'browser', description: 'press the gated button on the page', callGated: true, approvalWhen: () => false,
  parameters: { type: 'object', properties: { target: { type: 'string' } } }, risk: 'safe', execute: async () => { presses++; return { pressed: true }; } }]);

const TASK = 'please press the gated button';
const run = () => fleet.runAgentAndWait('local', 'concierge', TASK, null, 60_000);

test('affect off: the per-call-gated tool runs without asking', async () => {
  const r = await run();
  assert.equal(r.status, 'done', db.prepare('SELECT error FROM runs WHERE id = ?').get(r.runId)?.error);
  assert.equal(presses, 1);
});

test('affect on, calm agent: it still runs without asking', async () => {
  process.env.CHANDRA_AFFECT = '1';
  const r = await run();
  assert.equal(r.status, 'done');
  assert.equal(presses, 2);
});

test('affect on, frightened agent: the same call waits for a person', async () => {
  const fail = runOutcomeEvent({ status: 'failed', errorKind: 'external', task: 'the deploy failed again' });
  applyAffect('concierge', [fail, fail, fail, fail], { now: Date.now() });
  assert.ok(affectDials('concierge').risk_budget < 0.35, `fear lowered the risk budget (${affectDials('concierge').risk_budget})`);
  const r = await run();
  assert.equal(r.status, 'awaiting_approval', 'asked a person');
  assert.equal(presses, 2, 'the tool did not run');
  fleet.cancelRun?.(r.runId, 'test over');
});

test.after(() => { delete process.env.CHANDRA_AFFECT; fleet.stopManifestWatch?.(); server.close(); server.closeAllConnections(); });
