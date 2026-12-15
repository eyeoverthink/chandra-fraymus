// A run that spends its whole step budget on tool calls is recorded as incomplete, not done (audit 2026-12-07: max-steps
// runs ended 'done' with success:true, so the "done" rate overstated success), and it never becomes an owned-route example.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-step-cap-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/concierge.md', import.meta.url), join(root, 'agents', 'concierge.md'));
process.env.CHANDRA_DATA_DIR = join(root, 'data');

// a stand-in model that never stops calling a tool while it is offered one, and answers when it is offered none
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/api/tags')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] })); }
    if (req.url.startsWith('/api/ps')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [] })); }
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    const message = (b.tools || []).length
      ? { role: 'assistant', content: '', tool_calls: [{ function: { name: 'test.loop', arguments: { n: Math.random() } } }] }
      : { role: 'assistant', content: 'partial: I looked but did not finish' };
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
const routes = await import('../server/fleet/owned-routes-service.js');
let calls = 0;
fleet.initFleet({ broadcast: () => {} });
fleet.addFleetTools([{ name: 'test.loop', group: 'output', description: 'loop step', parameters: { type: 'object', properties: { n: { type: 'number' } } }, risk: 'safe', readOnly: true, execute: async () => { calls++; return { ok: true, n: calls }; } }]);

test('a run that hits the step cap ends incomplete, keeps its reply, and is not learned as a route example', async () => {
  routes.relearn();
  const r = await fleet.runAgentAndWait('local', 'concierge', 'please loop until told to stop', null, 60_000);
  assert.equal(r.status, 'incomplete');
  assert.match(r.lastReply, /partial/, 'the closing reply is still handed back');
  assert.ok(calls >= 2, 'the run really spent its steps on tool calls');
  const row = db.prepare('SELECT status, error FROM runs WHERE id = ?').get(r.runId);
  assert.equal(row.status, 'incomplete');
  assert.match(row.error, /out of steps/);
  const receipt = db.prepare("SELECT decision FROM tool_receipts WHERE run_id = ? AND kind = 'run'").get(r.runId);
  assert.equal(receipt?.decision, 'incomplete', 'the signed run receipt says incomplete');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM route_examples WHERE run_id = ?').get(r.runId).n, 0);
});

test('settleRun learns a one-call run only when it is done, never when it is incomplete', () => {
  const mk = (status) => {
    const id = `cap-${status}-${Date.now()}`, thread = `th-${id}`, t = Date.now();
    db.prepare('INSERT INTO runs (id, thread_id, status, model, steps, created_at, updated_at) VALUES (?, ?, ?, ?, 2, ?, ?)').run(id, thread, status, 'concierge:default', t, t);
    db.prepare('INSERT INTO messages (thread_id, run_id, role, content, created_at) VALUES (?, NULL, ?, ?, ?)').run(thread, 'user', `look up the tide table for harbour ${status}`, t);
    db.prepare('INSERT INTO messages (thread_id, run_id, role, content, tool_calls, created_at) VALUES (?, ?, ?, NULL, ?, ?)').run(thread, id, 'assistant', JSON.stringify([{ id: 'c1', function: { name: 'tide.lookup', arguments: { harbour: status } } }]), t);
    db.prepare('INSERT INTO messages (thread_id, run_id, role, content, name, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(thread, id, 'tool', '{"result":{"ok":true}}', 'tide.lookup', t);
    return id;
  };
  const incomplete = mk('incomplete'), done = mk('done');
  routes.settleRun(incomplete, { status: 'incomplete' });
  routes.settleRun(done, { status: 'done' });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM route_examples WHERE run_id = ?').get(incomplete).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM route_examples WHERE run_id = ?').get(done).n, 1, 'the same run, done, is learned');
});

test.after(() => { fleet.stopManifestWatch?.(); server.close(); });
