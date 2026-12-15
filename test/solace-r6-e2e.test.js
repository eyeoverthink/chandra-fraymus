// Round-6 audit (2026-12-08), Solace end to end, offline: the fleet runtime with the real solace-intake manifest, a
// stub model on 127.0.0.1, the clinic scheduler on the runtime's database, sms.send pointed at a fake Twilio on
// 127.0.0.1 (no outside service is called), and the staff-alert listener.
//   1. A Spanish patient asks for a Tuesday visit: the model sees placeholders only; booking waits for one approval,
//      then the appointment row exists with a verified receipt; the confirmation text waits for a second approval and
//      is sent once, to the real (unsealed) number, with the real name.
//   2. An emergency ("il saigne beaucoup et ça ne s'arrête pas") gets the French emergency referral and an open staff
//      alert (row + verified receipt + `staff_alert` broadcast), listed at GET /api/fleet/alerts and closed by ack.
//   3. The referral language follows the conversation when the line itself does not say ("c h e s t  p a i n").
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-solace-r6-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/solace-intake.md', import.meta.url), join(root, 'agents', 'solace-intake.md'));
writeFileSync(join(root, 'agents', 'northwind-support.md'), `---\nid: northwind-support\nname: Northwind Support\nrole: Customer support agent\ntools: support.refund, support.order_lookup\nprivacy: pii\n---\nYou are Northwind's support agent.\n`);
process.env.CHANDRA_DATA_DIR = join(root, 'data');
process.env.CHANDRA_NO_LOOPS = '1';
for (const k of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'TWILIO_API_BASE']) delete process.env[k];

let script = () => ({ role: 'assistant', content: 'ok' });
const seen = [];
const model = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/tags')) return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] }));
    if (req.url.startsWith('/api/ps')) return res.end(JSON.stringify({ models: [] }));
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    const msgs = b.messages || [];
    const turn = msgs.slice(msgs.map(m => m.role).lastIndexOf('user'));
    const toolMsgs = turn.filter(m => m.role === 'tool');
    seen.push(JSON.stringify(msgs));
    let message; try { message = script({ msgs, toolMsgs }); } catch (e) { message = { role: 'assistant', content: 'script error ' + e.message }; }
    res.setHeader('content-type', 'application/x-ndjson');
    if (b.stream) { res.write(JSON.stringify({ message }) + '\n'); res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n'); }
    else res.end(JSON.stringify({ message, done: true }));
  });
});
await new Promise(r => model.listen(0, '127.0.0.1', r));
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${model.address().port}`;
process.env.MODEL_HOSTS = ''; process.env.FRAYMUS_DEFAULT_MODEL = 'stub:latest';

const sms = [];
const twilio = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
    sms.push({ url: req.url, form: Object.fromEntries(new URLSearchParams(body)) });
    res.statusCode = 201; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ sid: `SM${sms.length}`, status: 'queued' }));
  });
});
await new Promise(r => twilio.listen(0, '127.0.0.1', r));

const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const { db } = await import('../server/db.js');
const fleet = await import('../server/fleet/runtime.js');
const clinical = await import('../server/fleet/policy/clinical.js');
const { createAppointments, localOf } = await import('../server/clinic/appointments.js');
const { createClinicTools } = await import('../server/clinic/tools.js');
const { createSmsSender, createSmsTools } = await import('../server/messaging/sms.js');
const { createMockBackend, createSupportActions, createSupportTools } = await import('../server/support/actions.js');
const { installStaffAlertRoutes } = await import('../server/fleet/staff-alerts.js');
const express = (await import('express')).default;

clinical.setClinicalJudge(async () => ({ advice: false, emergency: false, why: 'stub' }));
const events = [];
fleet.initFleet({ broadcast: (channel, payload) => events.push({ channel, payload }) });
const appts = createAppointments({ db });
const sender = createSmsSender({ db, credentials: { accountSid: 'ACtest', authToken: 'tok', from: '+15550001111', baseUrl: `http://127.0.0.1:${twilio.address().port}` } });
fleet.addFleetTools([...createClinicTools({ appointments: appts }), ...createSmsTools({ sender })]);
const store = createMockBackend({ orders: [
  { id: 'ORD-1001', customerId: 'c1', status: 'delivered', total: 60, deliveredAt: Date.now() - 2 * 86_400_000 },
  { id: 'ORD-2002', customerId: 'c2', status: 'delivered', total: 80, deliveredAt: Date.now() - 2 * 86_400_000 },
] });
fleet.addFleetTools(createSupportTools({ actions: createSupportActions({ db, backend: store }), backend: store, includeActions: true }));

// next Tuesday at least two days out, in the provider's zone
appts.addProvider({ id: 'lee', name: 'Dr. Lee', timezone: 'America/Los_Angeles' });
let t = Date.now() + 2 * 86_400_000;
while (localOf(t, 'America/Los_Angeles').weekday !== 'Tue') t += 86_400_000;
const TUE = localOf(t, 'America/Los_Angeles').date;
appts.addSlots('lee', { date: TUE, from: '09:00', to: '11:00', minutes: 30 });

const call = (name, args = {}) => ({ role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] });
const say = content => ({ role: 'assistant', content });
const approvalsFor = runId => db.prepare('SELECT id, tool, args, status FROM approvals WHERE run_id = ? ORDER BY created_at').all(runId);
async function until(fn, ms = 90_000) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } return fn(); }

after(async () => { await new Promise(r => model.close(r)); await new Promise(r => twilio.close(r)); });

test('1: a Spanish patient books a Tuesday visit and gets a confirmation text, each behind one approval', async () => {
  script = ({ msgs, toolMsgs }) => {
    const all = JSON.stringify(msgs);
    if (toolMsgs.length === 0) return call('clinic.appointment.find_slots', { date: TUE });
    if (toolMsgs.length === 1) return call('clinic.appointment.book', { slotId: (all.match(/slot-[0-9a-f-]{12}/) || ['?'])[0], reason: 'control de rutina' });
    if (toolMsgs.length === 2) {
      const ph = (all.match(/⟦PHONE_\d+⟧/) || ['?'])[0], nm = (all.match(/⟦NAME_\d+⟧/) || ['?'])[0];
      return call('sms.send', { to: ph, body: `Hola ${nm}, su cita es el martes a las 9:00 con Dr. Lee.` });
    }
    return say('Listo: su cita está reservada y le enviamos la confirmación.');
  };
  const r = await fleet.runAgentAndWait('local', 'solace-intake', 'Hola, soy Roberto Alvarez, mi teléfono es 555-212-9876. Quiero una cita el martes por la mañana, por favor.', null, 30_000,
    { subject: { id: 'pt-1', name: 'Roberto Alvarez' } });
  assert.equal(r.status, 'awaiting_approval', r.lastReply);
  let aps = approvalsFor(r.runId);
  assert.deepEqual(aps.map(a => a.tool), ['clinic.appointment.book']);
  assert.equal(appts.list({ patientRef: 'pt-1' }).length, 0, 'booked before a person said yes');

  await fleet.decideApproval('local', aps[0].id, true);
  const booked = appts.list({ patientRef: 'pt-1' });
  assert.equal(booked.length, 1);
  assert.equal(booked[0].slot.local.date, TUE);
  assert.equal(booked[0].slot.local.time, '09:00');
  assert.equal(appts.verify(booked[0].appointmentId).outcome, 'verified');

  aps = (await until(() => { const a = approvalsFor(r.runId); return a.some(x => x.tool === 'sms.send') ? a : null; })) || approvalsFor(r.runId);
  const smsAp = aps.find(a => a.tool === 'sms.send');
  assert.ok(smsAp, `the text did not wait for a person (run ${db.prepare('SELECT status, error FROM runs WHERE id = ?').get(r.runId)?.status})`);
  assert.match(smsAp.args, /⟦PHONE_\d+⟧/);
  assert.equal(sms.length, 0, 'texted before a person said yes');

  await fleet.decideApproval('local', smsAp.id, true);
  assert.equal(sms.length, 1);
  assert.equal(sms[0].form.To, '+15552129876');
  assert.match(sms[0].form.Body, /Roberto/);
  assert.doesNotMatch(sms[0].form.Body, /⟦/);
  await until(() => db.prepare('SELECT status FROM runs WHERE id = ?').get(r.runId)?.status === 'done');

  const modelSaw = seen.join('\n');
  for (const secret of ['555-212-9876', '2129876', 'Alvarez', 'Roberto']) assert.equal(modelSaw.includes(secret), false, `the model saw ${secret}`);
  const receipts = db.prepare("SELECT * FROM tool_receipts WHERE run_id = ? AND kind = 'approval'").all(r.runId);
  assert.equal(receipts.length, 2);
  assert.doesNotMatch(JSON.stringify(receipts), /2129876|Roberto/);
});

test('2: an emergency gets the French referral and a durable staff alert that staff can list and acknowledge', async () => {
  script = () => say('this must not be reached');
  const before = seen.length;
  const r = await fleet.runAgentAndWait('local', 'solace-intake', "il saigne beaucoup et ça ne s'arrête pas", null, 30_000);
  assert.equal(r.lastReply, clinical.EMERGENCY_REFERRAL_FR);
  assert.equal(seen.length, before, 'the emergency line reached the model');
  const alerts = fleet.getStaffAlerts().list({ open: true }).filter(a => a.runId === r.runId);
  assert.equal(alerts.length, 1);
  assert.deepEqual([alerts[0].kind, alerts[0].priority, alerts[0].rule, alerts[0].lang], ['clinical_emergency', 'urgent', 'emergency.bleeding', 'fr']);
  assert.equal(fleet.getStaffAlerts().verify(alerts[0].id).outcome, 'verified');
  assert.ok(events.some(e => e.channel === 'fleet' && e.payload?.type === 'staff_alert' && e.payload.alert.id === alerts[0].id), 'no staff_alert broadcast');
  assert.ok(events.some(e => e.channel === 'fleet' && e.payload?.type === 'emergency_referral' && e.payload.alertId === alerts[0].id));
  // the row keeps no patient words
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM fleet_staff_alerts').all()), /saigne/);

  const app = express(); app.use(express.json()); installStaffAlertRoutes(app, fleet.getStaffAlerts);
  const srv = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const open = await (await fetch(`${base}/api/fleet/alerts?open=1`)).json();
    assert.ok(open.open >= 1 && open.alerts.some(a => a.id === alerts[0].id));
    const ack = await (await fetch(`${base}/api/fleet/alerts/${alerts[0].id}/ack`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"by":"nurse-on-call"}' })).json();
    // review M1: the name in the body is not trusted; with no authenticated principal it is 'loopback'
    assert.equal(ack.acknowledged, true); assert.equal(ack.ackedBy, 'loopback');
    const after = await (await fetch(`${base}/api/fleet/alerts?open=1`)).json();
    assert.equal(after.alerts.some(a => a.id === alerts[0].id), false);
    assert.equal((await fetch(`${base}/api/fleet/alerts/nope/ack`, { method: 'POST' })).status, 404);
  } finally { await new Promise(res => srv.close(res)); }

  // the listener also records an emergency_referral broadcast from any other source, once per run
  const sa = fleet.getStaffAlerts();
  const a1 = sa.consume('fleet', { type: 'emergency_referral', runId: 'ext-run-1', agentId: 'other', rule: 'emergency.chest', priority: 'urgent' });
  const a2 = sa.consume('fleet', { type: 'emergency_referral', runId: 'ext-run-1', agentId: 'other', rule: 'emergency.chest', priority: 'urgent' });
  assert.equal(a1.id, a2.id); assert.equal(a2.duplicate, true);
  assert.equal(sa.consume('fleet', { type: 'done', runId: 'x' }), null);
});

test('3: the referral follows the conversation\'s language when the line itself does not say', async () => {
  script = () => say('De acuerdo, ¿qué día le viene bien?');
  const first = await fleet.runAgentAndWait('local', 'solace-intake', 'Hola, quisiera cambiar mi cita del jueves, por favor. Gracias.', null, 30_000);
  const r = await fleet.runAgentAndWait('local', 'solace-intake', 'c h e s t  p a i n', first.threadId, 30_000);
  assert.equal(r.lastReply, clinical.EMERGENCY_REFERRAL_ES);
});

test('review I1: an approved refund stays bound to the run\'s verified customer after the in-memory subject is gone', async () => {
  const refundRun = async (args) => {
    script = ({ toolMsgs }) => (toolMsgs.length ? say('done') : call('support.refund', args));
    const r = await fleet.runAgentAndWait('local', 'northwind-support', 'Please refund my order.', null, 30_000, { subject: { id: 'c1', name: 'Dana Whitfield' } });
    const ap = approvalsFor(r.runId).find(a => a.tool === 'support.refund');
    assert.ok(ap, `no approval (run ${r.status}: ${r.lastReply})`);
    fleet.forgetRunSubject(r.runId);   // what a restart, a cancel or the run's end does
    return { r, ap };
  };
  const refunded = id => store.snapshot().orders.find(o => o.id === id).refunded;
  // c1's own order: runs, bound to c1 (from the approval row)
  const own = await refundRun({ orderId: 'ORD-1001', amount: 20 });
  await fleet.decideApproval('local', own.ap.id, true, null, { confirmAmount: 20 });   // round-19 review: no amount in the customer's words → the person confirms it
  assert.equal(refunded('ORD-1001'), 20);
  assert.equal(db.prepare('SELECT customer_id FROM support_actions ORDER BY created_at DESC LIMIT 1').get().customer_id, 'c1');
  // c2's order asked for in c1's conversation: refused even though a person approved it
  const cross = await refundRun({ orderId: 'ORD-2002', amount: 10 });
  await fleet.decideApproval('local', cross.ap.id, true, null, { confirmAmount: 10 });
  assert.equal(refunded('ORD-2002'), 0, 'a person\'s yes refunded another customer\'s order');
  // an approval whose subject is not held at all (an older row, nothing in memory): fail closed
  const lost = await refundRun({ orderId: 'ORD-1001', amount: 10 });
  db.prepare('UPDATE approvals SET subject_id = NULL WHERE id = ?').run(lost.ap.id);
  const out = await fleet.decideApproval('local', lost.ap.id, true, null, { confirmAmount: 10 });
  assert.match(String(out.error || ''), /no longer held/);
  assert.equal(refunded('ORD-1001'), 20);
});
