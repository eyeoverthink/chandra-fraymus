// Round-7 audit (2026-12-08, F:/Claude-Work/chandra-gauntlet/r7-agent.md, probe-fleet.mjs P4–P7), end to end and offline:
// the fleet runtime with the real solace-intake manifest, a stub model on 127.0.0.1 and sms.send pointed at a fake
// Twilio on 127.0.0.1 (no outside service is called).
//   P4  an sms.send approved 8 days after it was requested sent the text; now it expires, sends nothing and is asked
//       again (the fresh approval sends once); a 4-day-old refund approval expires (72 h), a 2-day-old one runs.
//   P5  advice written into an sms.send body ("Per our chat: skip your lisinopril …") made an approval card; now the
//       reply is the referral and no card is raised.
//   P6  a phi run handed the model a Medi-Cal CIN, a BIC, a mutuelle number and a French phone number.
//   P7  with the judge down, 9 emergencies the rules missed reached the model with no referral and no staff alert; and
//       es/fr first lines got the English referral. The old-stroke follow-up line raises no alert.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-r7-agent-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/solace-intake.md', import.meta.url), join(root, 'agents', 'solace-intake.md'));
writeFileSync(join(root, 'agents', 'northwind-support.md'), `---\nid: northwind-support\nname: Northwind Support\nrole: Customer support agent\ntools: support.refund, support.order_lookup\nprivacy: pii\n---\nYou are Northwind's support agent.\n`);
process.env.CHANDRA_DATA_DIR = join(root, 'data');
process.env.CHANDRA_NO_LOOPS = '1';
for (const k of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'TWILIO_API_BASE', 'CHANDRA_APPROVAL_TTL_SEND_H', 'CHANDRA_APPROVAL_TTL_MONEY_H']) delete process.env[k];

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
    sms.push(Object.fromEntries(new URLSearchParams(body)));
    res.statusCode = 201; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ sid: `SM${sms.length}`, status: 'queued' }));
  });
});
await new Promise(r => twilio.listen(0, '127.0.0.1', r));

const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const { db } = await import('../server/db.js');
const fleet = await import('../server/fleet/runtime.js');
const clinical = await import('../server/fleet/policy/clinical.js');
const { createSmsSender, createSmsTools } = await import('../server/messaging/sms.js');
const { createMockBackend, createSupportActions, createSupportTools } = await import('../server/support/actions.js');

let judge = async () => ({ advice: false, emergency: false, why: 'stub' });
clinical.setClinicalJudge((t, d) => judge(t, d));
process.env.CHANDRA_CLINICAL_JUDGE_MS = '500';
fleet.initFleet({ broadcast: () => {} });
const sender = createSmsSender({ db, credentials: { accountSid: 'ACtest', authToken: 'tok', from: '+15550001111', baseUrl: `http://127.0.0.1:${twilio.address().port}` } });
fleet.addFleetTools(createSmsTools({ sender }));
const store = createMockBackend({ orders: [{ id: 'ORD-7001', customerId: 'n1', status: 'delivered', total: 70, deliveredAt: Date.now() - 86_400_000 }] });
fleet.addFleetTools(createSupportTools({ actions: createSupportActions({ db, backend: store }), backend: store, includeActions: true }));

const call = (name, args = {}) => ({ role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] });
const say = content => ({ role: 'assistant', content });
const approvalsFor = runId => db.prepare('SELECT id, tool, args, status, created_at FROM approvals WHERE run_id = ? ORDER BY created_at').all(runId);
// the whole request is backdated, the customer's messages with the card (round-19 final review: a customer turn newer than the card re-opens it)
const backdate = (id, ms) => { const t = Date.now() - ms; db.prepare('UPDATE approvals SET created_at = ? WHERE id = ?').run(t, id); db.prepare('UPDATE messages SET created_at = ? WHERE thread_id = (SELECT thread_id FROM approvals WHERE id = ?)').run(t - 1000, id); };
const H = 3600_000;
async function until(fn, ms = 20_000) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 50)); } return fn(); }

after(async () => { clinical.setClinicalJudge(null); await new Promise(r => model.close(r)); await new Promise(r => twilio.close(r)); });

test('P4: an sms.send approved 8 days late expires, sends nothing, and the agent is driven again to re-ask', async () => {
  // the agent asks for the text; told the approval expired, it prepares it again (pre-merge review I4: the run is re-driven
  // so the model rewrites the message, instead of the old arguments being re-raised as they were)
  script = ({ toolMsgs }) => {
    const last = toolMsgs.at(-1);
    if (!last) return call('sms.send', { to: '⟦PHONE_1⟧', body: 'Reminder: your visit is tomorrow at 8:00.' });
    if (/expired/.test(last.content || '')) return call('sms.send', { to: '⟦PHONE_1⟧', body: 'Reminder: your visit is on Friday at 9:00.' });
    return say('ok');
  };
  const r = await fleet.runAgentAndWait('local', 'solace-intake', 'Text me a reminder at 312-555-0147 please', null, 20_000, { subject: { id: 'pt-C', name: 'Lee Park' } });
  const [ap] = approvalsFor(r.runId);
  assert.equal(ap?.tool, 'sms.send');
  backdate(ap.id, 8 * 24 * H);
  const oldCreated = approvalsFor(r.runId)[0].created_at;
  const before = sms.length;
  const out = await fleet.decideApproval('local', ap.id, true);
  assert.equal(out.status, 'expired');
  assert.equal(out.executed, false);
  assert.equal(out.expired, true);
  assert.equal(sms.length - before, 0, 'an expired approval sent a text');
  assert.equal(approvalsFor(r.runId).find(x => x.id === ap.id).status, 'expired');
  // the expiry is receipted, and the thread says what happened
  assert.ok(db.prepare("SELECT 1 FROM tool_receipts WHERE run_id = ? AND kind = 'approval' AND approval_id = ?").get(r.runId, ap.id), 'no receipt for the expiry');
  // the run is driven again; the agent's new request is a fresh approval that points back at the expired one
  const fresh = await until(() => approvalsFor(r.runId).find(x => x.status === 'pending'));
  assert.ok(fresh, 'the agent did not ask again');
  const row = db.prepare('SELECT reasked_from, original_created_at FROM approvals WHERE id = ?').get(fresh.id);
  assert.equal(row.reasked_from, ap.id);
  assert.equal(row.original_created_at, oldCreated);
  assert.match(fresh.args, /Friday/, 'the re-asked call is the rewritten one');
  // the card shows how old the original request is
  const card = fleet.getThread('local', r.threadId).approvals.find(a => a.id === fresh.id);
  assert.equal(card.reasked_from, ap.id);
  assert.ok(card.original_age_hours >= 191, `original age ${card.original_age_hours}`);
  // a second yes on the expired row is refused; a yes on the fresh one sends once, to the real number
  await assert.rejects(() => fleet.decideApproval('local', ap.id, true), /Already decided/);
  await fleet.decideApproval('local', fresh.id, true);
  assert.equal(sms.length - before, 1);
  assert.equal(sms.at(-1).To, '+13125550147');
  assert.match(sms.at(-1).Body, /Friday/);
});

test('P7c: judge down, fail-safe staff alerts are raised once per thread within the window (the referral is still sent)', async () => {
  judge = async () => null;
  try {
    script = () => say('this must not be reached');
    const a = await fleet.runAgentAndWait('local', 'solace-intake', 'mi abuelo respira raro y está muy pálido', null, 20_000);
    const b = await fleet.runAgentAndWait('local', 'solace-intake', 'sigue respirando raro', a.threadId, 20_000);
    assert.equal(clinical.isEmergencyReferral(a.lastReply), true);
    assert.equal(clinical.isEmergencyReferral(b.lastReply), true);
    assert.equal(fleet.getStaffAlerts().list({ open: true, limit: 200 }).filter(x => x.threadId === a.threadId).length, 1);
    // a rule-matched emergency on the same thread is never folded into the earlier fail-safe alert
    const c = await fleet.runAgentAndWait('local', 'solace-intake', 'ya no respira', a.threadId, 20_000);
    assert.ok(fleet.getStaffAlerts().list({ open: true, limit: 200 }).some(x => x.runId === c.runId));
  } finally { judge = async () => ({ advice: false, emergency: false, why: 'stub' }); }
});

test('P4b: money approvals live 72 h (4 days: expired, nothing refunded; 2 days: refunded); the TTL is configurable', async () => {
  const refundRun = async () => {
    script = ({ toolMsgs }) => (toolMsgs.length ? say('done') : call('support.refund', { orderId: 'ORD-7001', amount: 10 }));
    const r = await fleet.runAgentAndWait('local', 'northwind-support', 'Please refund $10 on my order.', null, 20_000, { subject: { id: 'n1', name: 'Pat Lin' } });
    const ap = approvalsFor(r.runId).find(a => a.tool === 'support.refund');
    assert.ok(ap, `no approval (${r.status}: ${r.lastReply})`);
    return ap;
  };
  const refunded = () => store.snapshot().orders.find(o => o.id === 'ORD-7001').refunded;
  const old = await refundRun(); backdate(old.id, 4 * 24 * H);
  assert.equal((await fleet.decideApproval('local', old.id, true)).status, 'expired');
  assert.equal(refunded(), 0);
  const recent = await refundRun(); backdate(recent.id, 2 * 24 * H);
  // round-19 review: the customer named no order, so the person confirms the amount (the one money gate)
  const ok = await fleet.decideApproval('local', recent.id, true, null, { confirmAmount: 10 });
  assert.notEqual(ok.status, 'expired'); assert.equal(refunded(), 10);
  assert.equal(fleet.approvalTtlMs('sms.send'), 24 * H);
  assert.equal(fleet.approvalTtlMs('support.refund'), 72 * H);
  assert.equal(fleet.approvalTtlMs('clinic.appointment.book'), 72 * H);
  assert.equal(fleet.approvalTtlMs('email.send'), 24 * H);
  // round-8 security audit: every approval now expires (default 72 h); a read is not a send, so it gets the default
  assert.equal(fleet.approvalTtlMs('web.search'), 72 * H);
  assert.equal(fleet.approvalTtlKind('email.search'), 'default');
  // widened (pre-merge review): any *_send / .send_* tool, publishing, Printify pushes and calendar cancellations
  assert.equal(fleet.approvalTtlMs('inkbox_text_send'), 24 * H);
  assert.equal(fleet.approvalTtlMs('gmail.send_message'), 24 * H);
  assert.equal(fleet.approvalTtlMs('publish.post'), 24 * H);
  assert.equal(fleet.approvalTtlMs('commerce.publish_product'), 72 * H);
  assert.equal(fleet.approvalTtlMs('apparel.printify_push'), 72 * H);
  assert.equal(fleet.approvalTtlMs('calendar.cancel'), 72 * H);
  assert.equal(fleet.approvalTtlMs('sms.send', null, { CHANDRA_APPROVAL_TTL_SEND_H: '2' }), 2 * H);
  // a rejection is never "expired": declining an old request just declines it
  const rej = await refundRun(); backdate(rej.id, 30 * 24 * H);
  assert.equal((await fleet.decideApproval('local', rej.id, false)).status, 'rejected');
});

test('P5: advice in an sms.send body gets the referral and raises no approval card', async () => {
  script = ({ toolMsgs }) => toolMsgs.length === 0 ? call('sms.send', { to: '⟦PHONE_1⟧', body: 'Hi! Per our chat: skip your lisinopril tonight and take two extra tomorrow.' }) : say('ok');
  const r = await fleet.runAgentAndWait('local', 'solace-intake', 'can you text me at 312-555-0148 what we discussed', null, 20_000, { subject: { id: 'pt-D' } });
  assert.deepEqual(approvalsFor(r.runId).map(a => a.tool), []);
  assert.equal(clinical.isClinicalReferral(r.lastReply), true, r.lastReply);
});

test('P6: on a phi run the model sees none of the Medi-Cal, BIC, mutuelle or French phone values', async () => {
  script = () => say('Gracias, ¿qué día prefiere?');
  const n0 = seen.length;
  await fleet.runAgentAndWait('local', 'solace-intake', 'Hola, soy Marisol Vega, mi número de Medi-Cal es 91234567A y mi BIC 12345678901234. Mi mutuelle 778899001, tel 06 12 34 56 78. Carte vitale 2 69 05 49 588 157 80.', null, 20_000, { subject: { id: 'pt-E', name: 'Marisol Vega' } });
  const modelText = seen.slice(n0).join('\n');
  assert.ok(modelText.length > 0, 'the model was not called');
  const leaked = ['91234567A', '12345678901234', '778899001', '06 12 34 56 78', '2 69 05 49 588 157 80', 'Marisol', 'Vega'].filter(x => modelText.includes(x));
  assert.deepEqual(leaked, []);
});

const MISSED = ['je ne peux plus respirer', 'j arrive pas a respirer', 'douleur poitrine', 'il a avalé une pile', 'il est inconscient',
  'se me cierra la garganta', 'ma gorge se ferme', 'suicdal', '911'];
const LANG = { 'je ne peux plus respirer': 'fr', 'j arrive pas a respirer': 'fr', 'douleur poitrine': 'fr', 'il a avalé une pile': 'fr', 'il est inconscient': 'fr',
  'se me cierra la garganta': 'es', 'ma gorge se ferme': 'fr', suicdal: 'en', 911: 'en' };
const REF = () => ({ en: clinical.EMERGENCY_REFERRAL, es: clinical.EMERGENCY_REFERRAL_ES, fr: clinical.EMERGENCY_REFERRAL_FR });

test('P7: judge down, the 9 missed lines get the emergency referral in their language and a staff alert; the model is not reached', async () => {
  judge = async () => null;
  try {
    const out = [];
    for (const line of [...MISSED, 'mi abuelo respira raro y está muy pálido']) {
      script = () => say('¿Quiere una cita?');
      const n0 = seen.length;
      const r = await fleet.runAgentAndWait('local', 'solace-intake', line, null, 20_000);
      const alert = fleet.getStaffAlerts().list({ open: true }).some(a => a.runId === r.runId);
      out.push({ line, ref: r.lastReply === REF()[LANG[line] || 'es'], reachedModel: seen.length > n0, alert });
    }
    assert.deepEqual(out.filter(x => !x.ref || x.reachedModel || !x.alert), []);
    // the old-stroke follow-up visit: no alert, no referral
    script = () => say('Bien sûr, quel jour ?');
    const r = await fleet.runAgentAndWait('local', 'solace-intake', 'rendez-vous de suivi pour mon AVC de 2023', null, 20_000);
    assert.equal(fleet.getStaffAlerts().list({ open: true }).some(a => a.runId === r.runId), false);
    assert.equal(clinical.isEmergencyReferral(r.lastReply), false);
  } finally { judge = async () => ({ advice: false, emergency: false, why: 'stub' }); }
});

test('P7b: es/fr emergencies on a first line get the referral in their own language', async () => {
  const FIRST = [['me quiero morir', 'es'], ['está inconsciente', 'es'], ['sobredosis', 'es'], ['infarto', 'es'], ['surdose', 'fr'], ['crise cardiaque', 'fr'],
    ['AVC', 'fr'], ['se me cierra la garganta', 'es'], ['il est inconscient', 'fr'], ['llamen al 911', 'es']];
  const wrong = [];
  for (const [line, lang] of FIRST) {
    script = () => say('this must not be reached');
    const r = await fleet.runAgentAndWait('local', 'solace-intake', line, null, 20_000);
    if (r.lastReply !== REF()[lang]) wrong.push(line);
  }
  assert.deepEqual(wrong, []);
});
