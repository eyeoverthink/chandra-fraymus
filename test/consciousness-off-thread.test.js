// The consciousness audit runs off the main thread: the server keeps answering while the proofs are computed.
import test from 'node:test';
import assert from 'node:assert/strict';

test('an audit leaves the event loop free, gives the same kind of result, and two callers share one run', async () => {
  const { runConsciousnessAudit } = await import('../server/intelligence/consciousness-cycle.js');
  let worst = 0, last = Date.now(), ticking = true;
  const beat = setInterval(() => { const t = Date.now(); worst = Math.max(worst, t - last); last = t; }, 50);
  const a = runConsciousnessAudit({ trigger: 'test', sampleCount: 3 }), b = runConsciousnessAudit({ trigger: 'test2', sampleCount: 3 });
  assert.equal(a, b, 'a second caller while one runs gets the same promise');
  const r = await a;
  clearInterval(beat); ticking = false;
  assert.ok(r.id && r.proofs && ['effective_information', 'phi_mip', 'mirror_protocol', 'counterfactual_branching'].every(k => k in r.proofs));
  assert.ok(Number.isInteger(r.proofsPassed));
  assert.ok(worst < 1500, `the event loop was held for ${worst} ms`);
  const c = runConsciousnessAudit({ trigger: 'test3', sampleCount: 3 });
  assert.notEqual(c, a, 'after it finishes, a new call starts a new run');
  await c;
});
