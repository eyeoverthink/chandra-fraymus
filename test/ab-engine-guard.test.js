import test from 'node:test';
import assert from 'node:assert/strict';
// the test runner gives this process a scratch data folder (config.js TEST_SCRATCH_DATA); never the real one
import { db } from '../server/db.js';
import {
  initAbTestingTables, createExperiment, getResults, concludeExperiment, getExperiment,
} from '../server/ab-testing/ab-engine.js';

initAbTestingTables();

function addEvents(id, variant, impressions, conversions) {
  const ins = db.prepare(`INSERT INTO ab_events (id, experiment_id, variant, event_type, value, created_at) VALUES (?, ?, ?, ?, 1, ?)`);
  db.transaction(() => {
    for (let i = 0; i < impressions; i++) ins.run(`i-${id}-${variant}-${i}`, id, variant, 'impression', Date.now());
    for (let i = 0; i < conversions; i++) ins.run(`c-${id}-${variant}-${i}`, id, variant, 'conversion', Date.now());
  })();
}

test('an experiment carries its plan, and results report planned size and MDE', () => {
  const exp = createExperiment({ name: 'hooks', variantA: 'a', variantB: 'b', baselineRate: 0.1, mde: 0.02 });
  assert.ok(exp.plannedPerArm > 3700 && exp.plannedPerArm < 4000, JSON.stringify(exp));
  const row = getExperiment(exp.id);
  assert.equal(row.baseline_rate, 0.1);
  addEvents(exp.id, 'a', 500, 40); addEvents(exp.id, 'b', 500, 75);
  const r = getResults(exp.id);
  assert.equal(r.guard.reason, 'below_planned_sample');
  assert.equal(r.guard.winner, null);
  assert.ok(r.guard.naiveWouldCall, 'the old rule would have called this');
  assert.ok(r.guard.minimumDetectableEffect.absolute > 0.02);
  assert.match(r.recommendation, /planned/);
  assert.equal(r.statistics.significant, false, 'significant now means the guard allows a winner');
  assert.equal(r.guard.looks, 1);
  getResults(exp.id);
  assert.equal(getResults(exp.id).guard.looks, 3, 'every check is counted');
});

test('conclude refuses an early winner unless forced, and a forced stop is inconclusive', () => {
  const exp = createExperiment({ name: 'early', variantA: 'a', variantB: 'b', baselineRate: 0.1, mde: 0.02 });
  addEvents(exp.id, 'a', 500, 40); addEvents(exp.id, 'b', 500, 75);
  const refused = concludeExperiment(exp.id);
  assert.equal(refused.concluded, false);
  assert.equal(refused.reason, 'below_planned_sample');
  assert.equal(getExperiment(exp.id).status, 'running');
  const forced = concludeExperiment(exp.id, { force: true });
  assert.equal(forced.concluded, true);
  assert.equal(forced.winner, 'inconclusive');
  assert.equal(getExperiment(exp.id).status, 'concluded');
});

test('past the planned size with a clear difference, a winner is concluded', () => {
  const exp = createExperiment({ name: 'big', variantA: 'a', variantB: 'b', baselineRate: 0.1, mde: 0.3, relative: true });
  const n = exp.plannedPerArm + 50;
  addEvents(exp.id, 'a', n, Math.round(n * 0.10)); addEvents(exp.id, 'b', n, Math.round(n * 0.16));
  const done = concludeExperiment(exp.id);
  assert.equal(done.concluded, true);
  assert.equal(done.winner, 'b');
  assert.equal(done.guard.reason, 'planned_sample_reached');
  assert.ok(getExperiment(exp.id).confidence > 0.95);
});

test('an experiment made before the guard (no plan columns filled) gets the default plan', () => {
  const id = 'abx_legacy';
  db.prepare(`INSERT INTO ab_experiments (id, name, dimension, variant_a, variant_b, status, created_at) VALUES (?, 'old', 'topic', 'a', 'b', 'running', ?)`).run(id, Date.now());
  addEvents(id, 'a', 60, 3); addEvents(id, 'b', 60, 9);
  const r = getResults(id);
  assert.equal(r.guard.winner, null);
  assert.ok(r.guard.plannedPerArm > 1000);
});

test('the agent tool refuses an early conclusion and passes the plan through', async () => {
  const { createAbTestingTools } = await import('../server/ab-testing/tools.js');
  const tools = Object.fromEntries(createAbTestingTools({}).map(t => [t.name, t]));
  const made = await tools['ab.create_experiment'].handler({ name: 'tool', variantA: 'a', variantB: 'b', baselineRate: 0.2, mde: 0.1, relative: true });
  assert.ok(made.plannedPerArm > 1000);
  addEvents(made.id, 'a', 200, 30); addEvents(made.id, 'b', 200, 70);
  const r = await tools['ab.conclude'].handler({ experimentId: made.id });
  assert.equal(r.concluded, false);
  assert.equal(tools['ab.conclude'].safety, 'approval_required');
});
