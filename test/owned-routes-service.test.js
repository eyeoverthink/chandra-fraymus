import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { db } from '../server/db.js';

migrateWorkspaces();
const svc = await import('../server/fleet/owned-routes-service.js');

let n = 0;
/** A finished top-level run: user task, one tool call, one tool result. */
function fakeRun(task, tool, args, { status = 'done', result = '{"result":{"ok":true}}' } = {}) {
  const id = `run-${++n}`, thread = `th-${n}`, t = Date.now();
  db.prepare('INSERT INTO runs (id, thread_id, status, model, steps, created_at, updated_at) VALUES (?, ?, ?, ?, 2, ?, ?)').run(id, thread, status, 'concierge:default', t, t);
  db.prepare('INSERT INTO messages (thread_id, run_id, role, content, created_at) VALUES (?, NULL, ?, ?, ?)').run(thread, 'user', task, t);
  db.prepare('INSERT INTO messages (thread_id, run_id, role, content, tool_calls, created_at) VALUES (?, ?, ?, NULL, ?, ?)').run(thread, id, 'assistant', JSON.stringify([{ id: 'c1', function: { name: tool, arguments: args } }]), t);
  db.prepare('INSERT INTO messages (thread_id, run_id, role, content, name, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(thread, id, 'tool', result, tool, t);
  db.prepare('INSERT INTO messages (thread_id, run_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)').run(thread, id, 'assistant', 'done', t);
  return id;
}

test('history becomes examples; exact wording and frames route; values come from the task', () => {
  fakeRun('build a 3d map of downtown Seattle', 'world.create', { request: 'a 3d map of downtown Seattle' });
  fakeRun('build a 3d map of Union Square, San Francisco', 'world.create', { request: 'a 3d map of Union Square, San Francisco' });
  fakeRun('How much paracetamol can an adult safely take in a day?', 'nomad.library_search', { query: 'paracetamol' });
  fakeRun('How much paracetamol can an adult safely take in a day?', 'nomad.library_search', { query: 'paracetamol' });
  fakeRun('tell me about cats', 'perspective_shift', { to: 'human' }); // a habit tool never becomes a route
  fakeRun('tell me about cats', 'perspective_shift', { to: 'human' });
  fakeRun('a failing request', 'web_search', { q: 'x' }, { result: '{"error":"boom"}' }); // errored result is not an example
  assert.equal(svc.backfillExamples(), 4);
  assert.equal(svc.backfillExamples(), 0, 'idempotent');
  const r = svc.relearn();
  assert.equal(r.exact, 1);
  assert.ok(r.frames >= 1);

  const map = svc.routeFor('Build a 3D map of Pike Place Market in Seattle');
  assert.equal(map.tool, 'world.create');
  assert.deepEqual(map.args, { request: 'a 3d map of Pike Place Market in Seattle' });
  assert.match(map.why, /slot = "Pike Place Market in Seattle"/);
  const med = svc.routeFor('how much paracetamol can an adult safely take in a day');
  assert.equal(med.kind, 'exact');
  assert.equal(svc.routeFor('tell me about cats'), null);
  assert.equal(svc.routeFor('build a 3d model of a teapot'), null);
  assert.equal(svc.routeFor('Build a 3D map of Oakland', { permitted: new Set(['map.find_place']) }), null, 'only tools the agent may use');
});

test('a routed run that fails, or is asked again, gets a strike; two strikes retire the route', () => {
  const task = 'how much paracetamol can an adult safely take in a day';
  const route = svc.routeFor(task);
  const a = fakeRun(task, route.tool, route.args, { result: '{"error":"library down"}' });
  svc.recordDecision({ runId: a, agentId: 'concierge', task, decision: 'routed', route });
  svc.settleRun(a, { status: 'done' });
  assert.ok(svc.routeFor(task), 'one strike keeps it');

  const b = fakeRun(task, route.tool, route.args);
  svc.recordDecision({ runId: b, agentId: 'concierge', threadId: 'conv-1', task, decision: 'routed', route });
  svc.settleRun(b, { status: 'done' });
  // the same words again within minutes: the last answer did not satisfy
  svc.recordDecision({ runId: 'run-y', agentId: 'concierge', threadId: 'another-conversation', task, decision: 'no_route', route: null, why: 'test' });
  assert.ok(svc.routeFor(task), 'the same words in another conversation are not a complaint');
  svc.recordDecision({ runId: 'run-x', agentId: 'concierge', threadId: 'conv-1', task, decision: 'no_route', route: null, why: 'test' });
  assert.equal(svc.routeFor(task), null, 'retired after two strikes');
  const st = svc.routesStatus();
  assert.equal(st.retired.length, 1);
  assert.equal(st.retired[0].reason, 'asked_again');
  assert.ok(st.recent.some(d => d.outcome === 'tool_error'));
});

test('a new decisive run teaches a frame without a full relearn', () => {
  fakeRun('where exactly is 100 Grand Ave, Oakland', 'map.find_place', { name: '100 Grand Ave, Oakland' });
  svc.settleRun(`run-${n}`, { status: 'done' });
  fakeRun('where exactly is 1 Broadway, Oakland', 'map.find_place', { name: '1 Broadway, Oakland' });
  svc.settleRun(`run-${n}`, { status: 'done' });
  const r = svc.routeFor('Where exactly is 500 Market Street, Oakland?');
  assert.equal(r?.tool, 'map.find_place');
  assert.deepEqual(r.args, { name: '500 Market Street, Oakland' });
});

test('the history pass only looks at messages newer than the last pass', () => {
  const before = svc.backfillExamples();
  assert.equal(before, 0, 'nothing new since the last pass');
  fakeRun('where exactly is 9 Main St, Oakland', 'map.find_place', { name: '9 Main St, Oakland' });
  assert.equal(svc.backfillExamples(), 1, 'a run after the watermark is picked up');
  assert.equal(svc.backfillExamples(), 0);
});

test('found-nothing results are failures: never examples, a strike on exact routes, none on frames or a lost reply', () => {
  assert.equal(svc.resultFailed('{"result":{"found":false,"name":"Emu War"}}'), 'empty');
  assert.equal(svc.resultFailed('{"result":{"results":[]}}'), 'empty');
  assert.equal(svc.resultFailed('{"error":"boom"}'), 'tool_error');
  assert.equal(svc.resultFailed('{"result":{"found":true,"lat":1}}'), null);
  // the agent's own call that found nothing is not learned (the trial's "Emu War" misroute)
  fakeRun('where exactly did the emu war happen and why', 'map.find_place', { name: 'Emu War' }, { result: '{"result":{"found":false}}' });
  fakeRun('where exactly did the emu war happen and why', 'map.find_place', { name: 'Emu War' }, { result: '{"result":{"found":false}}' });
  svc.backfillExamples(); svc.relearn();
  assert.equal(svc.routeFor('Where exactly did the Emu War happen, and why?'), null);

  // a frame that found nothing for one value is not struck; nor is a run whose reply could not be written
  const frameTask = 'Where exactly is 9 Nowhere Street, Oakland?'; // the learned shape: an Oakland address with one number
  const fr = svc.routeFor(frameTask);
  assert.equal(fr.kind, 'frame');
  for (let i = 0; i < 2; i++) {
    const id = fakeRun(frameTask, fr.tool, fr.args, { result: '{"result":{"found":false}}' });
    svc.recordDecision({ runId: id, task: `${frameTask} ${i}`, decision: 'routed', route: fr });
    svc.settleRun(id, { status: 'done' });
  }
  const lost = fakeRun(frameTask, fr.tool, fr.args, { status: 'error' });
  svc.recordDecision({ runId: lost, task: `${frameTask} x`, decision: 'routed', route: fr });
  svc.settleRun(lost, { status: 'error' });
  assert.ok(svc.routeFor(frameTask), 'still owned');
  const outcomes = svc.routesStatus({ limit: 10 }).recent.map(d => d.outcome);
  assert.ok(outcomes.includes('empty_value') && outcomes.includes('reply_failed'));
});
