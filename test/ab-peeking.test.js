import test from 'node:test';
import assert from 'node:assert/strict';
import {
  plannedSampleSize, minimumDetectableEffect, msprtPValue, fixedPValue, decide, normalQuantile, liftInterval, resolvePlan,
} from '../server/ab-testing/sequential.js';

// seeded PRNG so every run sees the same experiments
function mulberry32(seed) {
  return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

test('normal quantile and the textbook sample size', () => {
  assert.ok(Math.abs(normalQuantile(0.975) - 1.959964) < 1e-4);
  assert.ok(Math.abs(normalQuantile(0.8) - 0.841621) < 1e-4);
  // 10% baseline, +2 points absolute, alpha 0.05 two-sided, power 0.8: about 3,840 per arm
  const n = plannedSampleSize({ baselineRate: 0.10, mde: 0.02, alpha: 0.05, power: 0.8 });
  assert.ok(n >= 3700 && n <= 4000, `got ${n}`);
  // relative MDE: 20% of 10% = 2 points, same answer
  assert.equal(plannedSampleSize({ baselineRate: 0.10, mde: 0.2, relative: true }), n);
  // the MDE at that sample size is the MDE that was planned
  const mde = minimumDetectableEffect({ baselineRate: 0.10, nPerArm: n, alpha: 0.05, power: 0.8 });
  assert.ok(Math.abs(mde.absolute - 0.02) < 0.001, JSON.stringify(mde));
  assert.ok(Math.abs(mde.relative - 0.2) < 0.01);
});

test('a resolved plan resolves to itself', () => {
  const p = resolvePlan({ baselineRate: 0.1, mde: 0.3, relative: true });
  assert.deepEqual(resolvePlan(p), p);
  assert.equal(decide({ nA: 100, cA: 10, nB: 100, cB: 10, plan: p }).plannedPerArm, plannedSampleSize(p));
});

test('the lift interval matches a hand calculation', () => {
  // A: 100/1000 = 10%, B: 130/1000 = 13% → diff 3 points, se = sqrt(.1*.9/1000 + .13*.87/1000) = 0.01428
  const ci = liftInterval({ nA: 1000, cA: 100, nB: 1000, cB: 130, alpha: 0.05 });
  assert.ok(Math.abs(ci.diff - 0.03) < 1e-12);
  assert.ok(Math.abs(ci.low - (0.03 - 1.959964 * 0.014283)) < 1e-4, JSON.stringify(ci));
  assert.ok(Math.abs(ci.high - (0.03 + 1.959964 * 0.014283)) < 1e-4);
  assert.ok(Math.abs(ci.relative - 0.3) < 1e-9);
});

test('always-valid p-value: 1 with no data, small with a big difference, never below the fixed p by construction of the test', () => {
  assert.equal(msprtPValue({ nA: 0, cA: 0, nB: 0, cB: 0, tau: 0.02 }), 1);
  assert.equal(msprtPValue({ nA: 100, cA: 0, nB: 100, cB: 0, tau: 0.02 }), 1);
  assert.ok(msprtPValue({ nA: 5000, cA: 500, nB: 5000, cB: 700, tau: 0.02 }) < 1e-4);
  const p = msprtPValue({ nA: 1000, cA: 100, nB: 1000, cB: 125, tau: 0.02 });
  const f = fixedPValue({ nA: 1000, cA: 100, nB: 1000, cB: 125 });
  assert.ok(p > f, `the sequential p (${p}) pays for peeking: it is larger than the fixed-horizon p (${f})`);
});

test('no winner before the planned sample size, even on a big early difference', () => {
  const plan = { baselineRate: 0.10, mde: 0.02, alpha: 0.05, power: 0.8 };
  const d = decide({ nA: 400, cA: 30, nB: 400, cB: 70, plan });
  assert.equal(d.winner, null);
  assert.equal(d.reason, 'below_planned_sample');
  assert.ok(d.naiveWouldCall, 'a naive z-test would already have called this');
  assert.ok(d.minimumDetectableEffect.absolute > 0.02, 'with 400 per arm only effects bigger than planned are detectable');
  // early stopping may be switched on, and then only sequential evidence counts
  const e = decide({ nA: 400, cA: 30, nB: 400, cB: 70, plan, allowEarlyStop: true });
  assert.equal(e.winner, 'b');
  assert.equal(e.reason, 'sequential_evidence');
});

test('A/A with peeking: a naive test calls a winner far too often, the guard stays near alpha', () => {
  const rand = mulberry32(20261207);
  const plan = { baselineRate: 0.10, mde: 0.25, relative: true, alpha: 0.05, power: 0.8 };
  const planned = plannedSampleSize(plan);                  // ≈ 2,300 per arm
  const horizon = planned * 2;                               // people keep looking after the planned size
  const lookEvery = 100;
  const sims = 300;
  let naiveFalse = 0, guardedFalse = 0, earlyFalse = 0, looksTotal = 0;
  for (let s = 0; s < sims; s++) {
    let nA = 0, cA = 0, nB = 0, cB = 0, naive = false, guarded = false, early = false;
    while (nA < horizon) {
      for (let k = 0; k < lookEvery; k++) { nA++; nB++; if (rand() < 0.10) cA++; if (rand() < 0.10) cB++; }
      looksTotal++;
      if (!naive && fixedPValue({ nA, cA, nB, cB }) < 0.05) naive = true;
      if (!guarded && decide({ nA, cA, nB, cB, plan }).winner) guarded = true;
      if (!early && decide({ nA, cA, nB, cB, plan, allowEarlyStop: true }).winner) early = true;
    }
    naiveFalse += naive; guardedFalse += guarded; earlyFalse += early;
  }
  const naiveRate = naiveFalse / sims, guardedRate = guardedFalse / sims, earlyRate = earlyFalse / sims;
  console.log(`A/A, ${sims} experiments, ${looksTotal / sims} looks each: naive ${naiveRate}, guarded ${guardedRate}, guarded+early-stop ${earlyRate}`);
  assert.ok(naiveRate > 0.15, `peeking at a naive z-test should inflate false winners (got ${naiveRate})`);
  assert.ok(guardedRate <= 0.075, `guarded false-positive rate ${guardedRate} should stay near alpha 0.05`);
  assert.ok(earlyRate <= 0.075, `with early stopping ${earlyRate} should stay near alpha 0.05`);
});

test('a real difference is still found', () => {
  const rand = mulberry32(7);
  const plan = { baselineRate: 0.10, mde: 0.25, relative: true, alpha: 0.05, power: 0.8 };
  const horizon = plannedSampleSize(plan) * 2;
  let found = 0, rightSide = 0; const sims = 100;
  for (let s = 0; s < sims; s++) {
    let nA = 0, cA = 0, nB = 0, cB = 0, d = null;
    while (nA < horizon && !d) {
      for (let k = 0; k < 100; k++) { nA++; nB++; if (rand() < 0.10) cA++; if (rand() < 0.13) cB++; }
      const r = decide({ nA, cA, nB, cB, plan });
      if (r.winner) d = r;
    }
    if (d) { found++; if (d.winner === 'b') rightSide++; }
  }
  assert.ok(found / sims >= 0.6, `a 30% relative lift should usually be found by twice the planned size (found ${found}/${sims})`);
  assert.equal(rightSide, found, 'every winner found is the better arm');
});
