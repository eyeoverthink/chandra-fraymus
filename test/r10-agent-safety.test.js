// Round-10 agents audit (2026-12-09, r10-agent.md): two fail-open safety bugs.
//  1. During a storm of one emergency type, a NEW emergency type (a real overdose) was recorded and NOT notified.
//  2. A refund on an order whose deliveredAt was "garbage" auto-executed (NaN > window is false).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createStaffAlerts } from '../server/fleet/staff-alerts.js';
import { evaluateAction, DEFAULT_POLICY } from '../server/support/policy.js';

const MIN = 60_000, DAY = 86_400_000;
function rig(extra = {}) {
  const st = { now: 1_000_000, notes: [], esc: [] };
  const al = createStaffAlerts({ db: new Database(':memory:'), clock: () => st.now, sign: false, escalateAfterMs: 5 * MIN,
    notify: a => st.notes.push(a), onUpdate: () => {}, onEscalate: a => st.esc.push(a), ...extra });
  return { st, al };
}

test('a new emergency type during a storm of another type is notified at once', () => {
  const { st, al } = rig({ notifyBudget: 5, perAgentBudget: 3, escalationBudget: 5, budgetWindowMs: 5 * MIN });
  for (let i = 0; i < 40; i++) al.raise({ rule: 'emergency.breathing', runId: 'f-' + i, threadId: 'flood-' + i, agentId: 'solace' });
  assert.equal(st.notes.length, 3, 'the flood itself stays bounded');
  const od = al.raise({ kind: 'clinical_emergency', rule: 'emergency.overdose', runId: 'od-1', threadId: 'od-thread', agentId: 'solace' });
  assert.equal(od.notified, true);
  assert.ok(st.notes.some(a => a.id === od.id));
  // a second overdose in the same window rides the storm summary like the rest (one pass per type per window)
  const od2 = al.raise({ kind: 'clinical_emergency', rule: 'emergency.overdose', runId: 'od-2', threadId: 'od-thread-2', agentId: 'solace' });
  assert.equal(od2.notified, false);
});

// round 11 (2026-12-09): this test used to say "fail-safe alerts get no new-type pass". Every judge-down alert shared one rule id, so a
// flood of them silenced the next; the runtime now classes each one by its strongest cue (judge.fail_safe_emergency:<class>) and a
// classed fail-safe alert gets the same one pass per type per window as a confirmed one. A fail-safe alert with no class still gets none
// (test/r11-agent-triage.test.js has the storm case).
test('fail-safe alerts (judge down, words only): a classed one gets the new-type pass once, an unclassed one never', () => {
  const { st, al } = rig({ notifyBudget: 2, perAgentBudget: 2, escalationBudget: 5, budgetWindowMs: 5 * MIN });
  for (let i = 0; i < 10; i++) al.raise({ rule: 'emergency.chest', runId: 'c-' + i, threadId: 'c-' + i, agentId: 'a' });
  const typed = al.raise({ rule: 'judge.fail_safe_emergency:poison', runId: 'fs-1', threadId: 'fs-1', agentId: 'a' });
  assert.equal(typed.notified, true);
  const again = al.raise({ rule: 'judge.fail_safe_emergency:poison', runId: 'fs-2', threadId: 'fs-2', agentId: 'a' });
  assert.equal(again.notified, false);
  const bare = al.raise({ rule: 'judge.fail_safe_emergency', runId: 'fs-3', threadId: 'fs-3', agentId: 'a' });
  assert.equal(bare.notified, false);
});

test('the new-type pass is capped per window', () => {
  const { st, al } = rig({ notifyBudget: 1, perAgentBudget: 1, escalationBudget: 5, budgetWindowMs: 5 * MIN });
  al.raise({ rule: 'emergency.x0', runId: 'z', threadId: 'z', agentId: 'a' });
  for (let i = 1; i <= 60; i++) al.raise({ rule: `emergency.invented${i}`, runId: 'i-' + i, threadId: 't-' + i, agentId: 'a' });
  assert.ok(st.notes.length <= 1 + 25, `notifications ${st.notes.length}`);
});

test('a refund with an unreadable or future delivery date goes to a person, never auto-executes', () => {
  const now = Date.UTC(2026, 11, 9);
  const base = { id: 'o1', customerId: 'c1', total: 20, status: 'delivered', currency: 'USD' };
  for (const deliveredAt of ['garbage', 'NaN', now + 10 * DAY]) {
    const r = evaluateAction('refund', { amount: 10 }, { order: { ...base, deliveredAt }, policy: DEFAULT_POLICY, now });
    assert.equal(r.decision, 'needs_approval', `deliveredAt=${deliveredAt}`);
    assert.ok(r.reasons.some(x => /cannot be read|future/.test(x)));
  }
  const ok = evaluateAction('refund', { amount: 10 }, { order: { ...base, deliveredAt: now - 3 * DAY }, policy: DEFAULT_POLICY, now });
  assert.equal(ok.decision, 'allow');
});
