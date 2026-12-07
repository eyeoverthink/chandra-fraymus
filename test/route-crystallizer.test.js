import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { db } from '../server/db.js';

migrateWorkspaces();
const svc = await import('../server/fleet/owned-routes-service.js');
const cr = await import('../server/fleet/route-crystallizer.js');

let n = 0;
function reasonRun(task, answer, { proved = true } = {}) {
  const id = `cr-${++n}`, thread = `th-cr-${n}`, t = Date.now();
  db.prepare('INSERT INTO runs (id, thread_id, status, model, steps, created_at, updated_at) VALUES (?, ?, ?, ?, 2, ?, ?)').run(id, thread, 'done', 'concierge:default', t, t);
  db.prepare('INSERT INTO messages (thread_id, run_id, role, content, created_at) VALUES (?, NULL, ?, ?, ?)').run(thread, 'user', task, t);
  db.prepare('INSERT INTO messages (thread_id, run_id, role, content, tool_calls, created_at) VALUES (?, ?, ?, NULL, ?, ?)').run(thread, id, 'assistant', JSON.stringify([{ id: 'c', function: { name: 'reason', arguments: { problem: task, kind: 'number' } } }]), t);
  db.prepare('INSERT INTO messages (thread_id, run_id, role, content, name, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(thread, id, 'tool', JSON.stringify({ result: { answer, confidence: 0.95, strategy: 'program', verifiedByExecution: proved } }), 'reason', t);
  db.prepare('INSERT INTO messages (thread_id, run_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)').run(thread, id, 'assistant', `${answer}`, t);
}

const fakeDeps = (impl, tier = 'T4') => ({
  make: async () => ({ jobId: 'job-1' }),
  wait: async () => ({ status: 'done', skill: { tool: 'skill.times' } }),
  runSkill: async (_name, input) => ({ result: impl(input.text) }),
  measure: async () => ({ tier, why: 'test' }),
});
const times = (t) => { const [a, , b] = t.split(' '); return Number(a) * Number(b); };

test('pure parts: proved answers only, the answer key, the need sentence', () => {
  assert.equal(cr.provedAnswer(JSON.stringify({ result: { answer: 391, verifiedByExecution: true, confidence: 0.9 } })), 391);
  assert.equal(cr.provedAnswer(JSON.stringify({ result: { answer: 391, verifiedByExecution: false } })), null);
  assert.equal(cr.provedAnswer(JSON.stringify({ result: { answer: 391, verifiedByExecution: true, confidence: 0.4 } })), null);
  const key = cr.answerKey([{ slot: '2 times 3', answer: 6 }, { slot: '2 times 3', answer: 6 }, { slot: '4 times 5', answer: 20 }, { slot: '1 times 1', answer: 1 }, { slot: '1 times 1', answer: 2 }]);
  assert.deepEqual(key.map(k => k.slot), ['2 times 3', '4 times 5'], 'a conflicting slot is dropped');
  assert.ok(cr.needFor({ prefix: ['what', 'is'], suffix: [] }, key).length <= 300);
});

test('a reason route with proved answers becomes a skill only when the skill reproduces them and passes the evidence gate', async () => {
  reasonRun('What is 17 times 23?', 391); reasonRun('What is 46 times 12?', 552); reasonRun('What is 9 times 8?', 72);
  svc.backfillExamples(); svc.relearn();
  assert.equal(svc.routeFor('What is 6 times 7?').tool, 'reason', 'before: the frame sends it to a model');

  const wrong = await svc.crystallizeCycle({ deps: fakeDeps(() => 0) });
  assert.equal(wrong.status, 'rejected');
  assert.match(wrong.reason, /does not reproduce the known answers/);
  db.prepare("DELETE FROM route_crystallizations").run(); // try again with a weak tier

  const weak = await svc.crystallizeCycle({ deps: fakeDeps(times, 'T1') });
  assert.equal(weak.status, 'rejected');
  assert.match(weak.reason, /evidence tier T1/);
  db.prepare("DELETE FROM route_crystallizations").run();

  const ok = await svc.crystallizeCycle({ deps: fakeDeps(times) });
  assert.equal(ok.status, 'adopted', ok.reason);
  const r = svc.routeFor('What is 6 times 7?');
  assert.equal(r.kind, 'skill');
  assert.equal(r.tool, 'skill.times');
  assert.deepEqual(r.args, { text: '6 times 7' });
  assert.equal((await svc.crystallizeCycle({ deps: fakeDeps(times) })).skipped, 'no reason route has enough proved answers yet', 'one try per frame');
});

test('an adopted skill outranks an exact route to the model, and replies by itself', () => {
  reasonRun('What is 2 times 2?', 4); reasonRun('What is 2 times 2?', 4); // the same words twice: an exact route to 'reason'
  svc.backfillExamples(); svc.relearn();
  const r = svc.routeFor('What is 2 times 2?');
  assert.equal(r.kind, 'skill', 'the skill wins over the exact route');
  assert.match(svc.skillReply('skill.times', JSON.stringify({ result: { result: 7006652 } })), /^7006652\n\n\(Answered by Chandra's own skill skill\.times/);
  assert.equal(svc.skillReply('skill.times', JSON.stringify({ result: { product: 4, steps: [] } })), null, 'an answer it cannot say plainly goes to the model');
  assert.equal(svc.skillReply('skill.times', '{"error":"boom"}'), null);
  // the shape invokeSkill really returns (seen live: the direct reply never fired on it)
  assert.match(svc.skillReply('skill.multiply_numbers', JSON.stringify({ result: { skill: 'skill.multiply_numbers', output: { result: 3349076 }, ms: 168 } })), /^3349076\s/);
});
