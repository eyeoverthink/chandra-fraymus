// Round-8 agent and security audits (2026-12-08): approval expiry for MCP-imported tools and for every other approval,
// staff-alert grouping per thread and escalation, and the fleet message cap.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import Database from 'better-sqlite3';
const fleet = await import('../server/fleet/runtime.js');
const { createStaffAlerts } = await import('../server/fleet/staff-alerts.js');
const { installFleetRoutes, FLEET_MESSAGE_MAX } = await import('../server/fleet/routes.js');
const { parseManifest } = await import('../server/fleet/manifest.js');
const H = 3600_000;

test('MCP-imported send / money tools (server__tool) expire like built-in ones', () => {
  for (const t of ['twilio__create_message', 'gmail__send_email', 'whatsapp__send_message', 'zendesk__create_ticket_comment', 'slack__post_message', 'hubspot__send_email', 'outlook__createDraft'])
    assert.equal(fleet.approvalTtlMs(t), 24 * H, t);
  for (const t of ['stripe__create_refund', 'shopify__refundCreate', 'paypal__issue_refund', 'square__payments_create', 'stripe__create_charge', 'braintree__transaction_sale'])
    assert.equal(fleet.approvalTtlMs(t), 72 * H, t);
  // reads stay reads (default TTL, not the 24 h send class)
  assert.equal(fleet.approvalTtlKind('gmail__get_message'), 'default');
  assert.equal(fleet.approvalTtlKind('twilio__list_messages'), 'default');
});

test('every approval expires: tools outside the send / money lists get the default TTL; an opt-out is explicit and recorded', () => {
  for (const t of ['run_workflow', 'hermes.api_request', 'browser.fill', 'browser.click', 'social.post', 'push_files', 'github__push_files', 'sites.deploy', 'netlify.deploy', 'calendar__create_event'])
    assert.ok(fleet.approvalTtlMs(t) > 0, t);
  assert.equal(fleet.approvalTtlMs('run_workflow', null, { CHANDRA_APPROVAL_TTL_DEFAULT_H: '6' }), 6 * H);
  assert.equal(fleet.approvalTtlMs('run_workflow', null, { CHANDRA_APPROVAL_TTL_OPTOUT: 'run_workflow' }), null);
  for (const t of fleet.listSharedTools().filter(t => t.approval !== 'no')) assert.ok(fleet.approvalTtlMs(t.name) > 0, t.name);
  const m = parseManifest('---\nid: x\napproval_ttl_hours: 5\napproval_ttl_optout: a.b, c.d\ncountry: de\n---\nbody');
  assert.equal(m.approval_ttl_hours, 5); assert.deepEqual(m.approval_ttl_optout, ['a.b', 'c.d']); assert.equal(m.country, 'DE');
  assert.equal(fleet.clinicCountry({ country: 'PT' }), 'PT'); assert.equal(fleet.clinicCountry({}, {}), null);
});

test('300 alerts on one thread -> one open alert with a count, one notification; unacknowledged -> escalated', () => {
  let now = 1_000_000; const notes = [], esc = [];
  const db = new Database(':memory:');
  const al = createStaffAlerts({ db, clock: () => now, notify: a => notes.push(a), onEscalate: a => esc.push(a), sign: false, escalateAfterMs: 5 * 60_000 });
  for (let i = 0; i < 300; i++) al.raise({ rule: 'emergency.breathing', runId: 'run-' + i, threadId: 'th-1', agentId: 'solace' });
  assert.equal(al.openCount(), 1); assert.equal(notes.length, 1);
  assert.equal(al.list({ open: true })[0].count, 300);
  // the runtime raises, then its broadcast is consumed: the same run is never counted twice
  al.consume('fleet', { type: 'emergency_referral', runId: 'run-7', threadId: 'th-1', agentId: 'solace', rule: 'emergency.breathing' });
  assert.equal(al.list({ open: true })[0].count, 300);
  // no run id at all: still one alert
  for (let i = 0; i < 300; i++) al.raise({ rule: 'emergency.chest', runId: null });
  assert.equal(al.openCount(), 2);
  // a confirmed emergency is never folded into a thread's fail-safe alert
  al.raise({ rule: 'judge.fail_safe_emergency', runId: 'fs-1', threadId: 'th-2' });
  al.raise({ rule: 'emergency.chest', runId: 'c-1', threadId: 'th-2' });
  assert.equal(al.list({ open: true }).filter(a => a.threadId === 'th-2').length, 2);
  // escalation: nothing before the window, one level after it, a second after twice it, none once acknowledged
  now += 4 * 60_000; assert.deepEqual(al.checkEscalations(), []);
  now += 2 * 60_000; const e1 = al.checkEscalations();
  assert.equal(e1.length, 4); assert.ok(e1.every(a => a.priority === 'critical' && a.escalationLevel === 1)); assert.equal(esc.filter(a => !a.storm).length, 4);
  // round-9: the 300-raise flood above also sent one "alert storm" summary on the critical tier
  assert.equal(esc.filter(a => a.storm).length, 1);
  al.ack(e1[0].id, 'nurse');
  now += 5 * 60_000; const e2 = al.checkEscalations();
  assert.equal(e2.length, 3); assert.ok(e2.every(a => a.escalationLevel === 2));
  now += 60 * 60_000; assert.deepEqual(al.checkEscalations(), []);
  // after an ack a new alert on the thread opens again
  al.raise({ rule: 'emergency.breathing', runId: 'run-new', threadId: e1[0].threadId || 'th-1' });
  assert.ok(al.openCount() >= 4);
});

const app = express(); app.use(express.json({ limit: '1mb' })); installFleetRoutes(app);
app.use((err, _q, res, _n) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
after(() => new Promise(r => server.close(r)));
test('a fleet message over 50,000 characters gets 400 before any seal or rule runs', async () => {
  assert.equal(FLEET_MESSAGE_MAX, 50_000);
  const post = message => fetch(`http://127.0.0.1:${server.address().port}/api/fleet/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'solace-intake', message }) });
  const t0 = Date.now();
  const r = await post('1.'.repeat(30_000));
  assert.equal(r.status, 400); assert.ok(Date.now() - t0 < 2000);
  assert.match((await r.json()).error, /50000/);
});
