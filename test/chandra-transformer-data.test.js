import test from 'node:test';
import assert from 'node:assert/strict';
import { STRATEGIES, splitOf, countBaselines, createBagOfWords, auc, logLoss } from '../server/intelligence/chandra-transformer/data.js';

test('strategy order matches the reasoner', async () => {
  const r = await import('../server/intelligence/reasoner.js');
  assert.deepEqual(STRATEGIES, r.STRATEGIES);
});

test('split is deterministic and about one in five is held out', () => {
  assert.equal(splitOf('logic', 42, 1), splitOf('logic', 42, 1));
  let held = 0; for (let s = 0; s < 4000; s++) if (splitOf('algebra', s, 1) === 'held') held++;
  assert.ok(held > 680 && held < 920, `held ${held}`);
});

test('count baselines are Laplace-smoothed rates', () => {
  const b = countBaselines([{ family: 'a', s: 0, y: 1 }, { family: 'a', s: 0, y: 1 }, { family: 'b', s: 0, y: 0 }]);
  assert.equal(b.global(0), 3 / 5);
  assert.equal(b.familyStrategy('a', 0), 3 / 4);
  assert.equal(b.familyStrategy('z', 3), 0.5);
});

test('bag of words separates a toy set; auc and log-loss behave', () => {
  const rows = [];
  for (let i = 0; i < 200; i++) rows.push({ text: `${i % 2 ? 'jugs water' : 'string rule'} item ${i}`, s: 1, y: i % 2 });
  const bow = createBagOfWords({ epochs: 10 }).fit(rows);
  const ps = rows.map(r => bow.predict(r.text, 1)), ys = rows.map(r => r.y);
  assert.ok(auc(ps, ys) > 0.9);
  assert.equal(auc([0.1, 0.2, 0.8, 0.9], [0, 0, 1, 1]), 1);
  assert.equal(auc([0.9, 0.8, 0.2, 0.1], [0, 0, 1, 1]), 0);
  assert.equal(auc([0.5, 0.5], [1, 1]), null);
  assert.ok(Math.abs(logLoss([0.5], [1]) - Math.log(2)) < 1e-12);
});
