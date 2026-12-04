// The traffic lab must keep agreeing with Webster (1958) before any prediction from it counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IDM, idmAccel, signalPlan, lightAt, websterCycle, websterDelay, simulateJunction,
  fitSaturation, validateDemand, GATE, DEMANDS,
} from '../server/media/traffic-lab.js';

test('driver model: speeds up on an empty road, brakes hard for a stopped car close ahead', () => {
  assert.ok(idmAccel(0, Infinity, 0) > 0.99);
  assert.ok(Math.abs(idmAccel(IDM.v0, Infinity, 0)) < 1e-9);
  assert.ok(idmAccel(10, 5, 10) < -IDM.b);
});

test('signal plan: phases add up to the cycle, and the two directions never see green together', () => {
  const sig = signalPlan({ cycle: 60, split: 0.6 });
  assert.equal(+sig.plan.reduce((s, p) => s + p.dur, 0).toFixed(9), 60);
  for (let t = 0; t < 120; t += 0.25) {
    assert.ok(!(lightAt(sig, 0, t) === 'green' && lightAt(sig, 1, t) === 'green'), `t=${t}`);
  }
});

test("Webster's formulas give their textbook values", () => {
  assert.equal(websterCycle(16, 0.5), 58);
  assert.equal(websterCycle(10, 1), Infinity);
  // Delay grows as the cycle stretches well past optimum, and is infinite at capacity.
  const q = 500 / 3600, s = 1800 / 3600;
  assert.ok(websterDelay({ c: 120, g: 50, q, s }) > websterDelay({ c: 60, g: 25, q, s }));
  assert.equal(websterDelay({ c: 60, g: 10, q, s }), Infinity);
});

test('runs are deterministic for a seed and change with the seed', () => {
  const opts = { flows: { N: 400, S: 300, E: 250, W: 200 }, cycle: 60, split: 0.6, duration: 900, warmup: 120 };
  const a = simulateJunction({ ...opts, seed: 5 }), b = simulateJunction({ ...opts, seed: 5 }), c = simulateJunction({ ...opts, seed: 6 });
  assert.equal(a.meanDelay, b.meanDelay);
  assert.notEqual(a.meanDelay, c.meanDelay);
});

test('saturation flow emerges in the real single-lane band and fits a straight line', () => {
  const f = fitSaturation();
  assert.ok(f.saturationFlowVph >= GATE.satFlowVph[0] && f.saturationFlowVph <= GATE.satFlowVph[1], `s=${f.saturationFlowVph}`);
  assert.ok(f.residual < 1, `residual ${f.residual} cars`);
  assert.ok(f.lostPerPhase > 0 && f.lostPerPhase < 12);
});

test("the gate: best cycle and delay agree with Webster for moderate demand", () => {
  const sat = fitSaturation();
  const moderate = DEMANDS.find(d => d.name === 'moderate');
  const r = validateDemand({ flows: moderate.flows, sat, seeds: 3, duration: 1800, warmup: 300, cycles: [45, 50, 55, 60, 65, 70, 75, 80] });
  assert.ok(Math.abs(r.cycleError) <= GATE.cycleTolerance, `cycle error ${r.cycleError}`);
  assert.ok(Math.abs(r.delayError) <= GATE.delayTolerance, `delay error ${r.delayError}`);
});
