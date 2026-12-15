// Affect dials -> runtime (server/affect/dials.js), pure: when an agent asks a person sooner, how much it saves and
// recalls, and the safety property that affect only ever adds an approval, never removes one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { asksSooner, approvalWith, recallCount, saveDetail, ASK_SOONER_BELOW, RECALL_BASE } from '../server/affect/dials.js';
import { createAffect, DIAL_NAMES } from '../server/affect/engine.js';
import { runOutcomeEvent } from '../server/affect/appraiser.js';

const gated = { name: 'browser.click', callGated: true }, plain = { name: 'notes.read', readOnly: true };

test('a frightened agent asks before a per-call-gated tool; a calm one does not; plain tools are never touched', () => {
  const a = createAffect();
  for (let i = 0; i < 4; i++) a.event(runOutcomeEvent({ status: 'failed', errorKind: 'external', task: 'deploy' }));
  const d = a.dials();
  assert.ok(d.risk_budget < ASK_SOONER_BELOW, `fear lowers the risk budget (${d.risk_budget})`);
  assert.equal(asksSooner(d, gated), true);
  assert.equal(asksSooner(createAffect().dials(), gated), false, 'calm');
  assert.equal(asksSooner(d, plain), false, 'only per-call-gated tools');
  assert.equal(asksSooner(null, gated), false, 'affect off: no dials');
  assert.equal(asksSooner({ risk_budget: NaN }, gated), false);
});

test('safety property: over 5,000 random dials and tools, affect never turns a needed approval into none', () => {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 5000; i++) {
    const dials = Object.fromEntries(DIAL_NAMES.map(n => [n, rnd()]));
    const tool = { name: 't', callGated: rnd() < 0.5, readOnly: rnd() < 0.5, risk: rnd() < 0.3 ? 'approval' : 'safe' };
    const base = rnd() < 0.5;
    const out = approvalWith(base, dials, tool);
    if (base) assert.equal(out, true, JSON.stringify({ dials, tool }));
    if (!tool.callGated) assert.equal(out, base, 'nothing but per-call-gated tools changes');
  }
});

test('recall moves ±2 with curiosity (exploration), never below 2; default without dials', () => {
  assert.equal(recallCount(null), RECALL_BASE);
  assert.equal(recallCount({ exploration_rate: 0.9 }), RECALL_BASE + 2);
  assert.equal(recallCount({ exploration_rate: 0.1 }), RECALL_BASE - 2);
  assert.equal(recallCount({ exploration_rate: 0.5 }), RECALL_BASE);
  assert.equal(recallCount({ exploration_rate: 0.1 }, 3), 2);
});

test('saving more needs save_frequency above 0.6 (sadness raises it)', () => {
  assert.equal(saveDetail(null), 'normal');
  assert.equal(saveDetail({ save_frequency: 0.61 }), 'more');
  assert.equal(saveDetail({ save_frequency: 0.6 }), 'normal');
  const a = createAffect();
  for (let i = 0; i < 4; i++) a.event(runOutcomeEvent({ status: 'done', quality: 0.1, task: 'write' }));
  assert.equal(saveDetail(a.dials()), 'more', `a disappointed agent keeps more notes (${a.dials().save_frequency})`);
});
