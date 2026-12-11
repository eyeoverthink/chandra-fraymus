// Affect Phase D, end to end through driveRun with a stub model (no LLM): with affect off a run leaves no trace of it
// in the prompt, the agent's memory or the receipt; with CHANDRA_AFFECT=1 the run's end is felt, remembered as a
// somatic marker and noted on the run's receipt (no task text), and the next run on the same task carries the feeling
// into the prompt exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-affect-run-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/concierge.md', import.meta.url), join(root, 'agents', 'concierge.md'));
process.env.CHANDRA_DATA_DIR = join(root, 'data');
delete process.env.CHANDRA_AFFECT;

const systems = []; // the system message of every streamed model call, in order
const stub = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/api/tags')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] })); }
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    if (!b.stream) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ message: { role: 'assistant', content: '{}' }, done: true })); }
    systems.push(String((b.messages || []).find(m => m.role === 'system')?.content || ''));
    res.setHeader('content-type', 'application/x-ndjson');
    res.write(JSON.stringify({ message: { role: 'assistant', content: 'Here is the summary of the notes.' } }) + '\n');
    res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n');
  });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const dead = http.createServer(); await new Promise(r => dead.listen(0, '127.0.0.1', r)); const deadPort = dead.address().port; await new Promise(r => dead.close(r));
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${deadPort}`;
process.env.MODEL_HOSTS = `stubhost=stub:latest@http://127.0.0.1:${stub.address().port}|slots=1|ctx=65536`;
process.env.FRAYMUS_DEFAULT_MODEL = 'stub:latest';

const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const fleet = await import('../server/fleet/runtime.js');
const { db } = await import('../server/db.js');
fleet.initFleet({ broadcast: () => {} });

const TASK = 'summarise the quarterly planning notes for the garden club';
const HEADER = "Your own state right now (not the user's)";
const receiptText = runId => db.prepare('SELECT receipt FROM tool_receipts WHERE run_id = ?').all(runId).map(r => r.receipt || '').join('\n');
const affectRows = () => db.prepare("SELECT key, value FROM agent_memories WHERE agent_id = 'concierge' AND category IN ('affect', 'somatic')").all();
const callsOf = async fn => { const from = systems.length; const r = await fn(); return { r, prompts: systems.slice(from) }; };

test('affect off (the default): no affect text in the prompt, nothing stored, nothing on the receipt', async () => {
  const { r, prompts } = await callsOf(() => fleet.runAgentAndWait('local', 'concierge', TASK, null, 60_000));
  assert.equal(r.status, 'done', db.prepare('SELECT error FROM runs WHERE id = ?').get(r.runId)?.error);
  assert.ok(prompts.length >= 1, 'the stub model was asked');
  for (const p of prompts) assert.ok(!p.includes(HEADER) && !p.includes('You have only ever been this person'), 'no affect or persona part');
  assert.deepEqual(affectRows(), []);
  assert.doesNotMatch(receiptText(r.runId), /"affect"/);
});

test('affect on: the run end is felt, remembered with the task, and noted on the receipt without the task text', async () => {
  process.env.CHANDRA_AFFECT = '1';
  const { r } = await callsOf(() => fleet.runAgentAndWait('local', 'concierge', TASK, null, 60_000));
  assert.equal(r.status, 'done');
  const rows = affectRows();
  const state = rows.find(x => x.key === 'affect:state');
  assert.ok(state, 'state saved');
  const dom = JSON.parse(state.value).state.emotions;
  assert.ok(dom.joy || dom.pride, `good work felt as joy or pride: ${Object.keys(dom).join(', ')}`);
  const marker = rows.find(x => x.key.startsWith('somatic:'));
  assert.ok(marker, 'a somatic marker for the task');
  assert.equal(JSON.parse(marker.value).context, TASK);
  const rec = receiptText(r.runId);
  assert.match(rec, /"affect"/, 'one affect event on the receipt');
  assert.equal(rec.split('"kind":"affect"').length - 1, 1, 'exactly one');
  assert.ok(!rec.includes('garden club'), 'no task text on the receipt');
});

test('affect on, same task again: the remembered feeling is in the prompt, once', async () => {
  const { r, prompts } = await callsOf(() => fleet.runAgentAndWait('local', 'concierge', TASK, null, 60_000));
  assert.equal(r.status, 'done', db.prepare('SELECT error FROM runs WHERE id = ?').get(r.runId)?.error);
  assert.ok(prompts.length >= 1);
  const p = prompts[0];
  assert.equal(p.split(HEADER).length - 1, 1, `the affect part appears exactly once:\n${p.slice(-600)}`);
  assert.match(p, /(?:joy|pride) \(\d+%\)/);
  assert.ok(!p.includes('affect:state') && !p.includes('somatic:'), 'the raw affect rows stay out of the memory block');
});

test.after(() => { delete process.env.CHANDRA_AFFECT; fleet.stopManifestWatch?.(); stub.close(); stub.closeAllConnections(); });
