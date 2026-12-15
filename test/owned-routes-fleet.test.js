// End to end through the real fleet run loop with a stand-in model: two runs teach a route, the third uses it and the
// model is asked only for the closing reply.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// the fleet reads agent manifests from <data>/../agents: give this test its own data folder with the concierge
const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-owned-routes-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/concierge.md', import.meta.url), join(root, 'agents', 'concierge.md'));
process.env.CHANDRA_DATA_DIR = join(root, 'data');

const calls = []; // streamed agent chat calls: { user, hadToolResult }
let failReplies = false;
let nonStream = 0; // non-streamed model calls (the perspective framing call is one)
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/api/tags')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] })); }
    if (req.url.startsWith('/api/ps')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [] })); }
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    const msgs = b.messages || [], last = msgs[msgs.length - 1] || {};
    const user = [...msgs].reverse().find(m => m.role === 'user')?.content || '';
    let message;
    if (b.stream && last.role !== 'tool' && /echo (.+)$/i.test(user)) {
      message = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'test.echo', arguments: { text: user.match(/echo (.+)$/i)[1] } } }] };
    } else message = { role: 'assistant', content: 'done' };
    if (b.stream) calls.push({ user, hadToolResult: last.role === 'tool' });
    if (!b.stream && req.url.startsWith('/api/chat')) nonStream++;
    if (b.stream && failReplies && last.role === 'tool') { res.statusCode = 500; return res.end('{"error":"model busy"}'); }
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
const fleet = await import('../server/fleet/runtime.js');
const routes = await import('../server/fleet/owned-routes-service.js');
const echoed = [];
fleet.initFleet({ broadcast: () => {} });
fleet.addFleetTools([{ name: 'test.echo', description: 'echo text back', parameters: { type: 'object', properties: { text: { type: 'string' } } }, risk: 'safe', readOnly: true, execute: async ({ args }) => { echoed.push(args.text); return { echoed: args.text }; } }]);

test('two runs teach a route; the third is answered by it with one model call instead of two', async () => {
  routes.relearn(); // empty store → loaded
  for (const words of ['alpha beta', 'gamma']) {
    const r = await fleet.runAgentAndWait('local', 'concierge', `please echo ${words}`, null, 30_000);
    assert.equal(r.status, 'done');
  }
  assert.deepEqual(echoed, ['alpha beta', 'gamma']);
  const before = calls.length;
  const r3 = await fleet.runAgentAndWait('local', 'concierge', 'please echo delta epsilon', null, 30_000);
  assert.equal(r3.status, 'done');
  assert.equal(echoed.at(-1), 'delta epsilon', 'the owned call ran with the value from the task');
  const used = calls.slice(before);
  assert.equal(used.length, 1, 'only the closing reply asked the model');
  assert.equal(used[0].hadToolResult, true);
  const st = routes.routesStatus();
  const d = st.recent.find(x => x.run_id === r3.runId);
  assert.equal(d.decision, 'routed');
  assert.equal(d.outcome, 'ok');
  assert.match(d.why, /please echo \{x\}/);

  // no machine free to word the reply: the routed run answers from the tool's own result instead of failing
  failReplies = true;
  const r4 = await fleet.runAgentAndWait('local', 'concierge', 'please echo zeta', null, 30_000);
  failReplies = false;
  assert.equal(r4.status, 'done');
  assert.match(r4.lastReply, /Answered by Chandra's owned route \(test\.echo\)/);
  assert.match(r4.lastReply, /zeta/);

  // a crystallized skill answers with no model call at all
  fleet.addFleetTools([{ name: 'skill.echo_skill', group: 'skill', forAllAgents: true, description: 'echo', parameters: { type: 'object', properties: { text: { type: 'string' } } }, risk: 'safe', readOnly: true, execute: async ({ args }) => ({ skill: 'skill.echo_skill', output: { result: `ECHO ${args.text}` }, ms: 1 }) }]); // invokeSkill's real shape
  const { db } = await import('../server/db.js');
  const f = routes.routesStatus().owned.frames.find(x => x.frame === 'please echo {x}');
  const key = routes.__frames().find(x => x.tool === 'test.echo').key;
  db.prepare("INSERT INTO route_crystallizations (frame_key, frame, status, skill, tier, created_at) VALUES (?, ?, 'adopted', 'skill.echo_skill', 'T4', ?)").run(key, f.frame, Date.now());
  routes.relearn();
  const before5 = calls.length;
  const nonStreamBefore5 = nonStream;
  const r5 = await fleet.runAgentAndWait('local', 'concierge', 'please echo omega', null, 30_000);
  assert.equal(r5.status, 'done');
  assert.equal(calls.length - before5, 0, 'no model call at all');
  assert.equal(nonStream - nonStreamBefore5, 0, 'not even the perspective framing call: a routed run asks no model');
  assert.match(r5.lastReply, /^ECHO omega/);
  server.close(); server.closeAllConnections();
  // the folder (chandra-test-data-*) is swept by scripts/run-tests.mjs: deleting it here, with the database still open, blocks on Windows
});
