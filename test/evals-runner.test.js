// The shared eval harness core (server/evals): seeded, deterministic, intervals on every rate, a regression gate
// against the previous run of the same suite/system/seed, and a frozen gold file that refuses drifted scenarios.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { seededRng, wilson, meanCi, summarizeItems, regressionGate, pairedCompare, runSuite, createEvalStore } from '../server/evals/runner.js';
import { goldDigest, freezeGold, checkGold } from '../server/evals/gold.js';

test('seededRng is deterministic and seed-dependent', () => {
  const a = seededRng(7), b = seededRng(7), c = seededRng(8);
  const xa = Array.from({ length: 5 }, a), xb = Array.from({ length: 5 }, b), xc = Array.from({ length: 5 }, c);
  assert.deepEqual(xa, xb);
  assert.notDeepEqual(xa, xc);
  assert.ok(xa.every(x => x >= 0 && x < 1));
});

test('wilson interval brackets the rate and handles 0 and n', () => {
  const w = wilson(45, 50);
  assert.equal(w.rate, 0.9);
  assert.ok(w.lo < 0.9 && w.hi > 0.9 && w.lo > 0.7 && w.hi < 1);
  assert.equal(wilson(0, 0).rate, null);
  const z = wilson(0, 40);
  assert.equal(z.lo, 0); assert.ok(z.hi > 0 && z.hi < 0.12);
  const m = meanCi([1, 2, 3, 4]);
  assert.equal(m.mean, 2.5); assert.ok(m.lo < 2.5 && m.hi > 2.5);
});

test('summarizeItems: null values leave the denominator; means get an interval', () => {
  const items = [{ r: 1, s: 0.5 }, { r: 0, s: 1.5 }, { r: null, s: 1 }, { r: 1, s: 1 }];
  const m = summarizeItems(items, [{ name: 'res', value: i => i.r }, { name: 'sec', type: 'mean', value: i => i.s }]);
  assert.equal(m.res.n, 3); assert.equal(m.res.k, 2); assert.equal(m.res.rate, +(2 / 3).toFixed(4));
  assert.equal(m.sec.mean, 1);
});

test('runSuite is reproducible from the seed; the store keeps runs and the gate finds lost items', async () => {
  const scenarios = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, kind: i % 2 ? 'a' : 'b' }));
  const metrics = [{ name: 'pass', value: i => i.pass }];
  const sys = flip => async (s, { rng }) => ({ pass: (rng() < 0.7) !== (flip && s.id === 's3') ? 1 : 0 });
  const r1 = await runSuite({ suite: 't', system: 'x', seed: 5, scenarios, runOne: sys(false), metrics });
  const r2 = await runSuite({ suite: 't', system: 'x', seed: 5, scenarios, runOne: sys(false), metrics });
  assert.deepEqual(r1.items, r2.items);
  assert.deepEqual(r1.metrics, r2.metrics);

  const db = new Database(':memory:');
  const store = createEvalStore({ db });
  const saved1 = store.save(r1);
  assert.equal(saved1.gate.previous, null);
  const r3 = await runSuite({ suite: 't', system: 'x', seed: 5, scenarios, runOne: sys(true), metrics });
  const saved3 = store.save(r3);
  const s3pass1 = r1.items.find(i => i.id === 's3').pass;
  if (s3pass1 === 1) { assert.deepEqual(saved3.gate.lost, ['s3']); assert.equal(saved3.gate.pass, false); }
  else assert.deepEqual(saved3.gate.gained, ['s3']);
  assert.equal(store.list({ suite: 't' }).length, 2);
  assert.equal(store.get(saved3.id).items.length, 30);
});

test('regressionGate: a metric falling beyond tolerance fails, a rise passes', () => {
  const prev = { items: [{ id: 'a', pass: 1 }], metrics: { pass: { rate: 0.9 } } };
  const cur = { items: [{ id: 'a', pass: 1 }], metrics: { pass: { rate: 0.8 } } };
  const g = regressionGate(cur, prev, { tolerance: 0.02, higherIsBetter: { pass: true }, key: 'pass' });
  assert.equal(g.pass, false); assert.equal(g.drops[0].metric, 'pass');
  assert.equal(regressionGate(prev, cur, { tolerance: 0.02, higherIsBetter: { pass: true }, key: 'pass' }).pass, true);
  // lower-is-better metrics fail when they rise
  const g2 = regressionGate({ items: [], metrics: { bad: { rate: 0.1 } } }, { items: [], metrics: { bad: { rate: 0.01 } } }, { higherIsBetter: { bad: false } });
  assert.equal(g2.pass, false);
});

test('pairedCompare reports wins/losses and a sign-flip p', () => {
  const a = Array.from({ length: 40 }, (_, i) => ({ id: `q${i}`, r: 1 }));
  const b = Array.from({ length: 40 }, (_, i) => ({ id: `q${i}`, r: i < 10 ? 1 : 0 }));
  const c = pairedCompare(a, b, i => i.r);
  assert.equal(c.wins, 30); assert.equal(c.losses, 0); assert.ok(c.p < 0.05);
  assert.equal(pairedCompare(a, a, i => i.r).p, 1);
});

test('gold: frozen once, a drifted scenario set is refused', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chandra-gold-'));
  try {
    const sc = [{ id: 'a', x: 1 }, { id: 'b', x: 2 }];
    assert.equal(goldDigest(sc), goldDigest(JSON.parse(JSON.stringify(sc))));
    const f = freezeGold({ dir, suite: 'support', seed: 1, scenarios: sc });
    assert.equal(f.frozen, true);
    assert.equal(freezeGold({ dir, suite: 'support', seed: 1, scenarios: sc }).frozen, false);
    assert.equal(checkGold({ dir, suite: 'support', seed: 1, scenarios: sc }).ok, true);
    const drift = checkGold({ dir, suite: 'support', seed: 1, scenarios: [{ id: 'a', x: 1 }, { id: 'b', x: 3 }] });
    assert.equal(drift.ok, false); assert.match(drift.reason, /drift/);
    assert.equal(checkGold({ dir, suite: 'support', seed: 2, scenarios: sc }).ok, null);
    // a hand-edited gold file is caught too
    const file = f.path, j = JSON.parse(readFileSync(file, 'utf8')); j.scenarios[0].x = 9; writeFileSync(file, JSON.stringify(j));
    assert.equal(checkGold({ dir, suite: 'support', seed: 1, scenarios: sc }).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
