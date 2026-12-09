// Round-9 audit (2026-12-08, r9-agent.md section G): 300 threads made 300 open alerts, and after 12 minutes 644 critical
// escalation broadcasts had gone out; nothing limited the rate across threads. Now every alert is still recorded and
// listed, but the notifications and escalation broadcasts share a global budget per window (and new-alert
// notifications a per-agent one); past it, one "alert storm: K open alerts" summary goes out per window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createStaffAlerts } from '../server/fleet/staff-alerts.js';

const MIN = 60_000;
function rig(extra = {}) {
  const st = { now: 1_000_000, notes: [], updates: [], esc: [] };
  const al = createStaffAlerts({ db: new Database(':memory:'), clock: () => st.now, sign: false, escalateAfterMs: 5 * MIN,
    notify: a => st.notes.push(a), onUpdate: a => st.updates.push(a), onEscalate: a => st.esc.push(a), ...extra });
  return { st, al };
}

test('320 threads in 30 s, escalations checked every 30 s for 12 min: budgeted broadcasts + one storm summary per window', () => {
  const { st, al } = rig({ notifyBudget: 20, perAgentBudget: 8, escalationBudget: 10, budgetWindowMs: 5 * MIN });
  for (let i = 0; i < 320; i++) { st.now += 90; al.raise({ rule: 'emergency.breathing', runId: 'r-' + i, threadId: 'th-' + i, agentId: 'agent-' + (i % 40) }); }
  // every alert is recorded and listed
  assert.equal(al.openCount(), 320);
  assert.equal(al.list({ open: true, limit: 500 }).length, 320);
  for (let t = 0; t < 24; t++) { st.now += 30_000; al.checkEscalations(); }
  const storms = st.esc.filter(a => a.storm);
  const criticals = st.esc.filter(a => !a.storm);
  // at most three 5-minute windows in ~12.5 minutes: escalation broadcasts <= 10 per window
  assert.ok(criticals.length <= 30, `criticals ${criticals.length}`);
  assert.ok(st.notes.length <= 20, `notifications ${st.notes.length}`);
  assert.ok(storms.length >= 1 && storms.length <= 3, `storms ${storms.length}`);
  assert.match(storms[0].message, /alert storm: \d+ open alerts/);
  assert.equal(storms[0].priority, 'critical');
  // the escalations themselves are still recorded on every row
  assert.ok(al.list({ open: true, limit: 500 }).every(a => a.escalationLevel === 2 && a.priority === 'critical'));
  assert.ok(st.notes.length + st.esc.length < 80, `total ${st.notes.length + st.esc.length} (was 644 escalations)`);
});

test('a single genuine emergency in a quiet period notifies immediately; the budget re-arms after the window', () => {
  const { st, al } = rig({ notifyBudget: 5, perAgentBudget: 3, escalationBudget: 5, budgetWindowMs: 5 * MIN });
  const a = al.raise({ rule: 'emergency.chest', runId: 'q-1', threadId: 'quiet-1', agentId: 'solace' });
  assert.equal(st.notes.length, 1); assert.equal(st.notes[0].id, a.id); assert.equal(a.notified, true);
  // a flood exhausts the budget: later alerts are recorded but batched
  for (let i = 0; i < 30; i++) al.raise({ rule: 'emergency.chest', runId: 'f-' + i, threadId: 'flood-' + i, agentId: 'solace' });
  assert.equal(st.notes.length, 3);
  assert.equal(al.openCount(), 31);
  assert.equal(st.esc.filter(x => x.storm).length, 1);
  // after the window, a new emergency on a new thread notifies at once
  st.now += 6 * MIN; al.checkEscalations(); st.notes.length = 0;
  const b = al.raise({ rule: 'emergency.suicide', runId: 'q-2', threadId: 'quiet-2', agentId: 'solace' });
  assert.equal(b.notified, true); assert.equal(st.notes.length, 1); assert.equal(st.notes[0].id, b.id);
  assert.equal(al.list({ open: true, limit: 100 })[0].id, b.id);
});

test('per-agent rate limit: one agent flooding does not spend the budget of another agent', () => {
  const { st, al } = rig({ notifyBudget: 20, perAgentBudget: 4, escalationBudget: 10, budgetWindowMs: 5 * MIN });
  for (let i = 0; i < 50; i++) al.raise({ rule: 'emergency.breathing', runId: 'n-' + i, threadId: 'nw-' + i, agentId: 'northwind-bot' });
  assert.equal(st.notes.filter(a => a.agentId === 'northwind-bot').length, 4);
  const real = al.raise({ rule: 'emergency.breathing', runId: 's-1', threadId: 'sol-1', agentId: 'solace' });
  assert.equal(real.notified, true);
  assert.ok(st.notes.some(a => a.id === real.id));
  assert.equal(al.openCount(), 51);
});

test('folded updates on one thread are budgeted too (300 raises with no run id)', () => {
  const { st, al } = rig({ notifyBudget: 20, perAgentBudget: 8, escalationBudget: 10, budgetWindowMs: 5 * MIN });
  for (let i = 0; i < 300; i++) al.raise({ rule: 'emergency.chest', runId: null, agentId: 'sms' });
  assert.equal(al.openCount(), 1); assert.equal(al.list({ open: true })[0].count, 300);
  assert.ok(st.notes.length + st.updates.length <= 8, `${st.notes.length} + ${st.updates.length}`);
});
