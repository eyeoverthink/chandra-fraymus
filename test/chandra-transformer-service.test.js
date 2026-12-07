import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateTransfer, splitValid } from '../server/intelligence/chandra-transformer/train.js';
import { splitOf } from '../server/intelligence/chandra-transformer/data.js';

// Synthetic gauge rows: strategy 3 ('program') succeeds when the prompt says "compute", strategy 1 ('cot')
// when it says "deduce". Families are labels only, so the text carries the signal.
function synth(n = 360) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const family = ['alpha', 'beta', 'gamma'][i % 3], kind = i % 2 ? 'compute' : 'deduce', s = (i >> 1) % 2 ? 3 : 1;
    const y = (kind === 'compute') === (s === 3) ? 1 : 0;
    rows.push({ text: `Please ${kind} the value for case ${i % 17}. Answer only.`, family, seed: i, level: 1, s, strategy: s === 3 ? 'program' : 'cot', y, allowed: [0, 1, 2, 3], split: splitOf(family, i, 1) });
  }
  return rows;
}

test('validation slice is a hash slice, not the first rows', () => {
  const { fit, valid } = splitValid(synth(1000));
  assert.ok(valid.length > 60 && valid.length < 140);
  assert.ok(valid.some(r => r.seed > 500));
  assert.equal(fit.length + valid.length, 1000);
});

test('leave-one-family-out transfers a text signal the global rate cannot see', () => {
  const r = evaluateTransfer(synth(), { d: 16, layers: 1, heads: 2, foldEpochs: 6, lr: 3e-3 });
  assert.equal(r.folds.length, 3);
  for (const f of r.folds) assert.ok(f.transformer.logLoss < f.global.logLoss, `${f.family}: ${f.transformer.logLoss} vs ${f.global.logLoss}`);
  assert.equal(r.passed, false); // 3 folds cannot reach the 5-of-8 bar
});

test('service trains in a worker, refuses thin data, and the router keeps to allowed strategies', async () => {
  const svc = await import('../server/intelligence/chandra-transformer/service.js');
  const router = await import('../server/intelligence/chandra-transformer/router.js');
  assert.equal(router.chooseLearned({ prompt: 'x' }, ['direct', 'cot'], { latest: true }), null, 'no model yet → null');

  const thin = await svc.trainTransformer({ rows: synth(60) });
  assert.equal(thin.reason, 'too_little_data');

  const first = svc.trainTransformer({ rows: synth(), transfer: false, epochs: 6, d: 16, layers: 1, heads: 2, lr: 3e-3, wait: true });
  const again = await svc.trainTransformer({ rows: synth() });
  assert.equal(again.running, true);
  const run = await first;
  assert.equal(run.status, 'completed', run.error);
  assert.ok(run.metrics.g2.transformer.logLoss < run.metrics.g2.global.logLoss);

  const pick = router.chooseLearned({ prompt: 'Please compute the value for case 3. Answer only.' }, ['direct', 'cot', 'vote', 'program'], { latest: true });
  assert.equal(pick.strategy, 'program');
  const limited = router.chooseLearned({ prompt: 'Please compute the value for case 3. Answer only.' }, ['direct', 'cot'], { latest: true });
  assert.ok(['direct', 'cot'].includes(limited.strategy));
  assert.equal(router.chooseLearned({ prompt: 'x' }, ['cot'], {}), null, 'not adopted → auto stays on the bandit');
  assert.equal(svc.adoptRun(run.id).ok, true);
  assert.equal(router.chooseLearned({ prompt: 'x' }, ['cot'], {}).strategy, 'cot');
});

test('paired verdict counts only items graded in both runs', async () => {
  const { pairedVerdict } = await import('../server/intelligence/chandra-transformer/service.js');
  const a = [{ family: 'f', seed: 1, level: 1, correct: 0 }, { family: 'f', seed: 2, level: 1, correct: 1 }, { family: 'f', seed: 3, level: 1, skipped: 1 }];
  const b = [{ family: 'f', seed: 1, level: 1, correct: 1 }, { family: 'f', seed: 2, level: 1, correct: 1 }, { family: 'f', seed: 3, level: 1, correct: 1 }];
  const v = pairedVerdict(a, b);
  assert.deepEqual({ pairs: v.pairs, wins: v.wins, losses: v.losses }, { pairs: 2, wins: 1, losses: 0 });
});
