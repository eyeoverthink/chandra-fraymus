// Two honest outcomes through the real fleet loop with a stand-in model (2026-12-07):
//  - a routed crystallized skill that refuses (an integer past 2^53, ok:false) hands the run to the model, which answers
//    it; the route is settled 'skill_limit', not struck, so a capability limit never retires the route;
//  - a run whose tool failed and was never recovered is not 'done' just because the model then wrote a reply.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-honest-outcome-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/concierge.md', import.meta.url), join(root, 'agents', 'concierge.md'));
process.env.CHANDRA_DATA_DIR = join(root, 'data');

const calls = []; // { user, system }
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/api/tags')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] })); }
    if (req.url.startsWith('/api/ps')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [] })); }
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    const msgs = b.messages || [], last = msgs[msgs.length - 1] || {};
    const user = [...msgs].reverse().find(m => m.role === 'user')?.content || '';
    const turn = msgs.slice(msgs.map(m => m.role).lastIndexOf('user'));
    const toolMsgs = turn.filter(m => m.role === 'tool');
    if (b.stream) calls.push({ user, tools: (b.tools || []).map(t => t.function.name) });
    const call = (name, args = {}) => ({ role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] });
    let message;
    if (turn.some(m => m.role === 'system' && /\[harness\] Chandra's skill/.test(m.content || ''))) message = { role: 'assistant', content: 'MODEL ANSWER: 121932631112635269' };
    else if (/use broken/.test(user)) message = toolMsgs.length ? { role: 'assistant', content: 'I could not get it, the service failed.' } : call('test.broken');
    else if (/use flaky/.test(user)) message = (!toolMsgs.length || (toolMsgs.length < 2 && /"error"/.test(toolMsgs.at(-1).content))) ? call('test.flaky') : { role: 'assistant', content: 'got it on the second try' };
    else if (last.role !== 'tool' && /echo (.+)$/i.test(user)) message = call('test.echo', { text: user.match(/echo (.+)$/i)[1] });
    else message = { role: 'assistant', content: 'done' };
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
fleet.initFleet({ broadcast: () => {} });
let flakyCalls = 0, skillMode = 'limit';
fleet.addFleetTools([
  { name: 'test.echo', description: 'echo text back', parameters: { type: 'object', properties: { text: { type: 'string' } } }, risk: 'safe', readOnly: true, execute: async ({ args }) => ({ echoed: args.text }) },
  { name: 'test.broken', group: 'output', description: 'always fails', parameters: { type: 'object', properties: {} }, risk: 'safe', readOnly: true, execute: async () => ({ error: 'boom: upstream 503' }) },
  { name: 'test.flaky', group: 'output', description: 'fails once, then works', parameters: { type: 'object', properties: {} }, risk: 'safe', readOnly: true, execute: async () => (++flakyCalls === 1 ? { error: 'timeout, try again' } : { ok: true, value: 42 }) },
]);
const decision = runId => db.prepare("SELECT decision, kind, outcome FROM route_decisions WHERE run_id = ?").get(runId);

test('a routed skill that refuses an unsafe integer hands the run to the model; the route is not struck', async () => {
  routes.relearn();
  for (const words of ['alpha beta', 'gamma']) assert.equal((await fleet.runAgentAndWait('local', 'concierge', `please echo ${words}`, null, 30_000)).status, 'done');
  // a crystallized skill with invokeSkill's real failure shape for a result past 2^53 (skill-forge.js)
  fleet.addFleetTools([{ name: 'skill.echo_mul', group: 'skill', forAllAgents: true, description: 'multiply', parameters: { type: 'object', properties: { text: { type: 'string' } } }, risk: 'safe', readOnly: true,
    execute: async () => skillMode === 'limit'
      ? { skill: 'skill.echo_mul', error: 'result holds an integer beyond 2^53 (121932631112635260) as a JSON number, so it is not exact; return big integers as strings', limit: 'unsafe_integer', exitCode: 0, timedOut: false, stderr: '', ms: 3 }
      : { skill: 'skill.echo_mul', error: 'TypeError: cannot read x', exitCode: 1, timedOut: false, stderr: 'TypeError', ms: 3 } }]);
  const key = routes.__frames().find(x => x.tool === 'test.echo').key;
  db.prepare("INSERT INTO route_crystallizations (frame_key, frame, status, skill, tier, created_at) VALUES (?, 'please echo {x}', 'adopted', 'skill.echo_mul', 'T4', ?)").run(key, Date.now());
  routes.relearn();

  for (const words of ['123456789 times 987654321', 'omega', 'psi']) {
    const before = calls.length;
    const r = await fleet.runAgentAndWait('local', 'concierge', `please echo ${words}`, null, 30_000);
    assert.equal(r.status, 'done', `the model answered (${words})`);
    assert.match(r.lastReply, /^MODEL ANSWER/);
    assert.equal(calls.length - before, 1, 'one model call');
    assert.ok(!calls.at(-1).tools.includes('skill.echo_mul'), 'the failed skill is not offered again');
    const d = decision(r.runId);
    assert.equal(d.decision, 'routed'); assert.equal(d.kind, 'skill');
    assert.equal(d.outcome, 'skill_limit', 'a capability limit, not a strike');
    assert.equal(db.prepare('SELECT error FROM runs WHERE id = ?').get(r.runId).error, null);
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM route_retired').get().n, 0, 'three limit refusals did not retire the route');

  // any other skill failure is still the route's fault
  skillMode = 'crash';
  const r = await fleet.runAgentAndWait('local', 'concierge', 'please echo chi', null, 30_000);
  assert.equal(r.status, 'done');
  assert.equal(decision(r.runId).outcome, 'tool_error');
});

test('a reply after a tool error that was never recovered ends incomplete, with the error noted', async () => {
  const r = await fleet.runAgentAndWait('local', 'concierge', 'please use broken service', null, 30_000);
  assert.equal(r.status, 'incomplete');
  assert.match(r.lastReply, /could not get it/, 'the reply is still handed back');
  const row = db.prepare('SELECT status, error FROM runs WHERE id = ?').get(r.runId);
  assert.match(row.error, /^tool error not recovered: test\.broken: boom: upstream 503/);
  const receipt = db.prepare("SELECT decision FROM tool_receipts WHERE run_id = ? AND kind = 'run'").get(r.runId);
  assert.equal(receipt?.decision, 'incomplete');
});

test('a tool error that a later call of the same tool recovered from leaves the run done', async () => {
  const r = await fleet.runAgentAndWait('local', 'concierge', 'please use flaky service', null, 30_000);
  assert.equal(flakyCalls, 2);
  assert.equal(r.status, 'done');
  assert.match(r.lastReply, /second try/);
});

test('toolErrorOf reads errors, crashes and timeouts; refusals and empty results are not tool errors', () => {
  assert.equal(fleet.toolErrorOf(JSON.stringify({ result: { error: 'x failed' }, evidence: { executed: true } })), 'x failed');
  assert.match(fleet.toolErrorOf(JSON.stringify({ result: null, evidence: { executed: false, refused: 'tool crash: boom' } })), /tool crash/);
  assert.equal(fleet.toolErrorOf(JSON.stringify({ result: null, evidence: { executed: false, refused: 'writ denied: no' } })), null);
  assert.equal(fleet.toolErrorOf(JSON.stringify({ result: { rejected: true, reason: 'A person declined' }, evidence: { executed: false } })), null);
  assert.equal(fleet.toolErrorOf(JSON.stringify({ result: { found: false }, evidence: { executed: true } })), null);
  assert.equal(fleet.toolErrorOf('[big] 9000 chars -> head\n{"result":{"error":"cut"'), 'tool error');
});

test.after(() => { fleet.stopManifestWatch?.(); server.close(); server.closeAllConnections(); });
