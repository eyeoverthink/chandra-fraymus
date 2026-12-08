// Skin runtime: beats in order, rule-before-model gates, fork takes, chained keyframes, capability refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateWorkspaces } from '../server/db-migrate.js';

migrateWorkspaces();
const { registerCapability, capabilityNames } = await import('../server/skins/capabilities.js');
const { runSkin, evalWhen } = await import('../server/skins/runtime.js');
const { verifyChain, getReceipt } = await import('../server/fleet/receipts.js');

const mk = beats => ({
  skin: '1', id: 'test.skin', name: 'T', version: '1.0.0',
  tracks: [{ id: 't', runtime: 'chandra' }],
  beats: beats.map(b => ({ track: 't', ...b })),
  keyframes: { receipt: 'sva-er/1', on: ['judge.pass', 'post.done'] },
});

test('beats run in order and prev carries the last output', async () => {
  const seen = [];
  registerCapability('t.a', async ctx => { seen.push(['a', ctx.prev]); return { n: 1 }; });
  registerCapability('t.b', async ctx => { seen.push(['b', ctx.prev, ctx.take]); return { n: ctx.prev.n + 1 }; });
  const r = await runSkin(mk([{ id: 'a', step: { use: 't.a' } }, { id: 'b', step: { use: 't.b' } }]), {});
  assert.equal(r.status, 'done');
  assert.deepEqual(seen, [['a', undefined], ['b', { n: 1 }, 1]]);
  assert.deepEqual(r.items[0].output, { n: 2 });
});

test('a failing rule gate skips the model gate, forks from the named beat with reasons, stops at maxTakes as draft', async () => {
  const calls = { make: [], model: 0 };
  registerCapability('t.make', async ctx => { calls.make.push({ take: ctx.take, reasons: ctx.reasons }); return { take: ctx.take }; });
  registerCapability('t.rule.bad', async () => ({ pass: false, reasons: ['not corroborated'] }));
  registerCapability('model.rubric', async () => { calls.model++; return { pass: true, score: 1, reasons: [] }; });
  const skin = mk([
    { id: 'make', step: { use: 't.make' } },
    { id: 'judge', gates: [{ id: 'm', kind: 'model', rubric: 'x', min: 0.8 }, { id: 'r', kind: 'rule', use: 't.rule.bad' }],
      onFail: { action: 'fork_take', from: 'make', maxTakes: 2, inject: 'gate.reasons' } },
  ]);
  const r = await runSkin(skin, {});
  assert.equal(r.status, 'draft');
  assert.equal(r.takes, 3, 'maxTakes 2 means 2 re-takes');
  assert.equal(calls.model, 0, 'model gate never runs after a failed rule gate');
  assert.deepEqual(calls.make.map(c => c.take), [1, 2, 3]);
  assert.deepEqual(calls.make[2].reasons, ['not corroborated']);
  assert.deepEqual(calls.make[1].reasons, ['not corroborated']);
  assert.deepEqual(r.items[0].reasons, ['not corroborated']);
  assert.equal(r.keyframes.length, 0);
});

test('a model gate listed first still runs after the rule gates and never overrides a failure', async () => {
  const order = [];
  registerCapability('t.ok', async () => ({ ok: 1 }));
  registerCapability('t.r1', async () => { order.push('r1'); return { pass: true, reasons: [] }; });
  registerCapability('t.r2', async () => { order.push('r2'); return { pass: true, reasons: [] }; });
  registerCapability('model.rubric', async ctx => { order.push('model:' + ctx.rubric); return { pass: true, score: 0.9, reasons: [] }; });
  const skin = mk([
    { id: 'make', step: { use: 't.ok' } },
    { id: 'judge', gates: [{ id: 'm', kind: 'model', rubric: 'voice {{inputs.voice}}', min: 0.8 }, { id: 'r1', kind: 'rule', use: 't.r1' }, { id: 'r2', kind: 'rule', use: 't.r2' }] },
  ]);
  const r = await runSkin(skin, { voice: 'calm' });
  assert.equal(r.status, 'done');
  assert.deepEqual(order, ['r1', 'r2', 'model:voice calm']);
});

test('a notRun model gate never counts as a pass', async () => {
  registerCapability('t.ok', async () => ({ ok: 1 }));
  registerCapability('model.rubric', async () => ({ pass: true, notRun: true, reasons: ['no model'] }));
  const skin = mk([
    { id: 'make', step: { use: 't.ok' } },
    { id: 'judge', gates: [{ id: 'm', kind: 'model', rubric: 'x' }], onFail: { action: 'draft' } },
  ]);
  const r = await runSkin(skin, {});
  assert.equal(r.status, 'draft');
  assert.equal(r.keyframes.length, 0);
  assert.ok(r.items[0].reasons.includes('no model'));
});

test('each passed judge mints one signed keyframe and the chain still verifies', async () => {
  registerCapability('t.ok', async () => ({ ok: 1, score: 90 }));
  registerCapability('t.rule.ok', async () => ({ pass: true, reasons: [] }));
  registerCapability('publish.post', async () => ({ posted: true }));
  const got = [];
  const skin = mk([
    { id: 'make', step: { use: 't.ok' } },
    { id: 'judge', gates: [{ id: 'r', kind: 'rule', use: 't.rule.ok' }] },
    { id: 'post', when: 'score >= inputs.threshold && all_gates_passed && !category_blocked', else: 'draft', step: { use: 'publish.post' } },
  ]);
  const r = await runSkin(skin, { threshold: 80 }, { onKeyframe: id => got.push(id) });
  assert.equal(r.status, 'done');
  assert.equal(r.keyframes.length, 2, 'judge.pass and post.done');
  assert.deepEqual(got, r.keyframes);
  const rc = getReceipt(r.keyframes[0]);
  assert.equal(rc.kind, 'skin.keyframe');
  assert.equal(verifyChain().ok, true);
  // below threshold: post becomes a draft, no post.done keyframe
  const low = await runSkin(skin, { threshold: 95 });
  assert.equal(low.status, 'draft');
  assert.equal(low.keyframes.length, 1);
  assert.equal(verifyChain().ok, true);
});

test('an unknown capability refuses before any beat runs', async () => {
  let ran = false;
  registerCapability('t.first', async () => { ran = true; return 1; });
  const skin = mk([{ id: 'a', step: { use: 't.first' } }, { id: 'b', step: { use: 'nope.missing' } }]);
  await assert.rejects(() => runSkin(skin, {}), /unknown capability: nope\.missing/);
  assert.equal(ran, false);
  assert.ok(capabilityNames().has('t.first'));
});

test('the when evaluator is a whitelist parser, not eval', () => {
  const env = { score: 85, inputs: { threshold: 80 }, all_gates_passed: true, category_blocked: false };
  assert.equal(evalWhen('score >= inputs.threshold && all_gates_passed && !category_blocked', env), true);
  assert.equal(evalWhen('score < inputs.threshold || category_blocked', env), false);
  assert.throws(() => evalWhen('process.exit(1)', env));
  assert.throws(() => evalWhen('constructor.constructor("return 1")()', env));
  assert.throws(() => evalWhen('inputs.__proto__', env));
  assert.throws(() => evalWhen('unknownVar > 1', env));
});

test('a fork restores prev and score: a stale score from take 1 cannot satisfy a later when', async () => {
  let post = 0; const prevs = [];
  registerCapability('t.scored', async ctx => { prevs.push(ctx.prev); return ctx.take === 1 ? { score: 95 } : { noScore: true }; });
  registerCapability('t.flaky', async ctx => ({ pass: ctx.take === 2, reasons: ['retry'] }));
  registerCapability('publish.post', async () => { post++; return { posted: true }; });
  const skin = mk([
    { id: 'make', step: { use: 't.scored' } },
    { id: 'judge', gates: [{ id: 'r', kind: 'rule', use: 't.flaky' }], onFail: { action: 'fork_take', from: 'make', maxTakes: 2 } },
    { id: 'post', when: 'score >= inputs.threshold && all_gates_passed', else: 'draft', step: { use: 'publish.post' } },
  ]);
  const r = await runSkin(skin, { threshold: 80 });
  assert.equal(post, 0, 'take 2 returned no score, so nothing posts');
  assert.equal(r.status, 'draft');
  assert.equal(r.takes, 2);
  assert.deepEqual(prevs, [undefined, undefined], 'prev at the fork beat is restored');
});

test('a fork target after the failing beat is refused before any beat runs', async () => {
  let ran = 0;
  registerCapability('t.fwd.make', async () => { ran++; return {}; });
  registerCapability('t.fwd.bad', async () => { ran++; return { pass: false, reasons: ['no'] }; });
  registerCapability('t.fwd.post', async () => { ran++; return {}; });
  const skin = mk([
    { id: 'make', step: { use: 't.fwd.make' } },
    { id: 'judge', gates: [{ id: 'r', kind: 'rule', use: 't.fwd.bad' }], onFail: { action: 'fork_take', from: 'post' } },
    { id: 'post', step: { use: 't.fwd.post' } },
  ]);
  await assert.rejects(runSkin(skin, {}), /onFail\.from must name this or an earlier beat/);
  assert.equal(ran, 0);
});

test('a fork to the same beat re-runs its gates; a target not yet reached (skin changed mid-run) ends as a draft, not a TypeError', async () => {
  let tries = 0;
  registerCapability('t.same.make', async () => ({ ok: 1 }));
  registerCapability('t.same.flaky', async () => { tries++; return { pass: tries >= 2, reasons: ['flaky'] }; });
  const same = await runSkin(mk([
    { id: 'make', step: { use: 't.same.make' } },
    { id: 'judge', gates: [{ id: 'r', kind: 'rule', use: 't.same.flaky' }], onFail: { action: 'fork_take', from: 'judge', maxTakes: 2 } },
  ]), {});
  assert.equal(same.status, 'done');
  assert.equal(same.takes, 2);
  assert.equal(tries, 2);

  // the skin is validated before the run; a capability that rewrites it afterwards must not crash the runtime
  const skin = mk([
    { id: 'make', step: { use: 't.mut.make' } },
    { id: 'judge', gates: [{ id: 'r', kind: 'rule', use: 't.mut.bad' }], onFail: { action: 'fork_take', from: 'make', maxTakes: 2 } },
    { id: 'post', step: { use: 't.mut.post' } },
  ]);
  registerCapability('t.mut.make', async () => { skin.beats[1].onFail.from = 'post'; return {}; });
  registerCapability('t.mut.bad', async () => ({ pass: false, reasons: ['bad take'] }));
  registerCapability('t.mut.post', async () => ({}));
  const r = await runSkin(skin, {});
  assert.equal(r.status, 'draft');
  assert.equal(r.items[0].status, 'draft');
  assert.deepEqual(r.items[0].reasons, ['bad take', 'fork target post not reached']);
});
