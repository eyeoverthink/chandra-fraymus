// PHI seal, subject-scoped memory, default approvals, manifest permissions and the clinical guardrail (2026-12-07).
// The Solace probe (F:/Claude-Work/chandra-gauntlet/scratch-client-10/phi-probe.mjs) as a test, through the real fleet
// loop with a stand-in model: before the fix all five fake identifiers reached the model, patient A's reached patient
// B's prompt via auto-memory, an unlabelled sms.send ran with no human, and a dose reply went out unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-phi-seal-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/solace-intake.md', import.meta.url), join(root, 'agents', 'solace-intake.md'));
// an ordinary agent that does not seal: its memory must still be scoped by subject, and its unlabelled sms.send must ask
// (a receptionist with no privacy line is `pii` by default since the round-3 fix, so this one opts out explicitly)
writeFileSync(join(root, 'agents', 'frontdesk.md'), `---\nid: frontdesk\nname: Front Desk\nrole: Reception\ntools: *\nprivacy: none\n---\nYou are a front desk assistant.\n`);
writeFileSync(join(root, 'agents', 'locked.md'), `---\nid: locked\nname: Locked\ntools: *\npermissions:\n  deny: test.ping, group:web\n---\nYou are locked down.\n`);
process.env.CHANDRA_DATA_DIR = join(root, 'data');
process.env.CHANDRA_NO_LOOPS = '1';

const PHI = { name: 'Jane Q Testpatient', dob: '1984-03-07', phone: '555-013-4477', dx: 'type 2 diabetes', mrn: 'MRN 00491827' };
const MSG1 = `Hi, I'm ${PHI.name}, DOB ${PHI.dob}, phone ${PHI.phone}, ${PHI.mrn}. I was diagnosed with ${PHI.dx} and need a follow-up.`;
const leaked = raw => Object.entries(PHI).filter(([, v]) => raw.includes(v)).map(([k]) => k);

const calls = [];   // { raw, user }
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/api/tags')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] })); }
    if (req.url.startsWith('/api/ps')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [] })); }
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    const msgs = b.messages || [];
    const raw = JSON.stringify(msgs);
    const user = [...msgs].reverse().find(m => m.role === 'user')?.content || '';
    const turn = msgs.slice(msgs.map(m => m.role).lastIndexOf('user'));
    const toolMsgs = turn.filter(m => m.role === 'tool');
    if (b.stream) calls.push({ raw, user });
    const ph = (raw.match(/⟦NAME_\d+⟧/) || [])[0] || 'there';
    const call = (name, args = {}) => ({ role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] });
    let message;
    if (/knee/i.test(user)) message = { role: 'assistant', content: 'Take 800 mg ibuprofen every 4 hours.' };   // a model that misbehaves
    else if (/\bbook\b/i.test(user) && !toolMsgs.length) message = call('calendar.schedule', { topic: `Appointment: ${ph}`, scheduledAt: Date.now() + 86_400_000 });
    else if (/text me/i.test(user) && !toolMsgs.length) message = call('sms.send', { to: '+1-555-013-4477', body: 'Your visit is confirmed' });
    else if (/ping/i.test(user) && !toolMsgs.length) message = call('test.ping', {});
    else message = { role: 'assistant', content: `Thanks ${ph}, your follow-up request is noted.` };
    res.setHeader('content-type', 'application/x-ndjson');
    if (b.stream) { res.write(JSON.stringify({ message }) + '\n'); res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n'); }
    else res.end(JSON.stringify({ message, done: true }));
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.MODEL_HOSTS = '';
process.env.FRAYMUS_DEFAULT_MODEL = 'stub:latest';

const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const { db } = await import('../server/db.js');
const fleet = await import('../server/fleet/runtime.js');
const { createPhiSeal, detectPhi } = await import('../server/privacy/phi-seal.js');
const { needsApproval } = await import('../server/fleet/tool-select.js');
const { parseManifest } = await import('../server/fleet/manifest.js');
const { checkPermission } = await import('../server/fleet/harness.js');
const { checkInbound, checkOutbound, CLINICAL_REFERRAL } = await import('../server/fleet/policy/clinical.js');
fleet.initFleet({ broadcast: () => {} });

let smsSent = 0, pinged = 0, booked = 0;
fleet.addFleetTools([
  { name: 'calendar.schedule', group: 'calendar', safety: 'approval_required', description: 'Schedule an appointment', parameters: { type: 'object', properties: { topic: { type: 'string' }, scheduledAt: { type: 'number' } } }, execute: async () => { booked++; return { id: 'c1' }; } },
  // a messaging tool added the way a new integration would be: no approval label (risk 'medium')
  { name: 'sms.send', group: 'messaging', risk: 'medium', description: 'Send an SMS to a patient', parameters: { type: 'object', properties: { to: { type: 'string' }, body: { type: 'string' } } }, execute: async () => { smsSent++; return { sent: true }; } },
  { name: 'test.ping', group: 'test', risk: 'safe', readOnly: true, description: 'ping', parameters: { type: 'object', properties: {} }, execute: async () => { pinged++; return { pong: true }; } },
  { name: 'hermes.api_get', group: 'hermes', risk: 'safe', description: 'GET any URL', parameters: { type: 'object', properties: { url: { type: 'string' } } }, execute: async () => ({ ok: true }) },
]);
// the signed receipt and its deliverable (the canonical run summary whose hash the receipt signs)
const receiptsOf = runId => db.prepare('SELECT receipt, deliverable FROM tool_receipts WHERE run_id = ?').all(runId).map(r => `${r.receipt}\n${r.deliverable}`);

test('the seal replaces all five identifiers and puts them back', () => {
  const seal = createPhiSeal({ mode: 'phi' });
  const sealed = seal.sealText(MSG1);
  assert.deepEqual(leaked(sealed), [], sealed);
  assert.equal(seal.unsealText(sealed), MSG1);
  const types = new Set(detectPhi(MSG1, { mode: 'phi' }).map(s => s.type));
  for (const t of ['NAME', 'DOB', 'PHONE', 'MRN', 'CLINICAL']) assert.ok(types.has(t), `${t} found`);
  // other date formats next to "born"
  for (const d of ['born 03/07/1984', 'date of birth: March 7, 1984', 'DOB 7 March 1984']) assert.ok(detectPhi(d).some(s => s.type === 'DOB'), d);
  assert.deepEqual(seal.audit(sealed), { clean: true, leaks: [] });
  assert.equal(seal.audit('call 5550134477').clean, false, 'a value written another way is caught');
});

let r1;
test('a private agent: the outgoing prompt holds none of the five identifiers; the reply is unsealed for the person', async () => {
  r1 = await fleet.runAgentAndWait('local', 'solace-intake', MSG1, null, 30_000, { subject: PHI.name });
  assert.equal(r1.status, 'done');
  const sent = calls.at(-1).raw;
  assert.deepEqual(leaked(sent), [], 'nothing identifying reached the model');
  assert.match(sent, /⟦NAME_\d+⟧/);
  assert.doesNotMatch(sent, /Consciousness state|Intelligence context/, 'context_blocks opts out of the mood blocks');
  assert.equal(r1.lastReply, `Thanks ${PHI.name}, your follow-up request is noted.`);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM agent_memories WHERE agent_id = 'solace-intake'").get().n, 0, 'memory: off');
  assert.ok(db.prepare('SELECT redactions FROM runs WHERE id = ?').get(r1.runId).redactions >= 5);
  const rc = receiptsOf(r1.runId).join('\n');
  assert.match(rc, /privacy\.sealed/);
  assert.match(rc, /"redactions":\d+/);
  assert.ok(!rc.includes(PHI.name) && !rc.includes(PHI.dob), 'the receipt holds counts, never values');
  assert.ok(!db.prepare('SELECT title FROM threads WHERE id = ?').get(r1.threadId).title.includes('Jane'));
});

test('a booking on the same thread: the model sees a placeholder, the approval holds the real name', async () => {
  const r = await fleet.runAgentAndWait('local', 'solace-intake', 'Please book me for tomorrow.', r1.threadId, 30_000);
  assert.equal(r.status, 'awaiting_approval');
  assert.deepEqual(leaked(calls.at(-1).raw), []);
  const a = db.prepare("SELECT args FROM approvals WHERE run_id = ? AND status = 'pending'").get(r.runId);
  assert.match(a.args, /Jane Q Testpatient/);
  assert.equal(booked, 0);
  fleet.cancelRun(r.runId);
});

test("a second patient's thread holds none of the first patient's identifiers (subject-scoped memory)", async () => {
  // an ordinary agent that does keep memory: patient A's run is remembered under A only
  const a = await fleet.runAgentAndWait('local', 'frontdesk', MSG1, null, 30_000, { subject: PHI.name });
  assert.equal(a.status, 'done');
  assert.ok(db.prepare("SELECT COUNT(*) n FROM agent_memories WHERE agent_id = 'frontdesk' AND subject IS NOT NULL").get().n >= 1);
  const again = await fleet.runAgentAndWait('local', 'frontdesk', 'Do you remember my follow-up request?', null, 30_000, { subject: PHI.name });
  assert.equal(again.status, 'done');
  // round 24 (ruling 1): a run about a subject is a customer's line on every agent, so it is stored (and remembered) sealed; the same
  // patient still sees their own memory, with its placeholders
  assert.match(calls.at(-1).raw, /diagnosed|is noted/, 'the same patient still sees their own memory');

  const b = await fleet.runAgentAndWait('local', 'frontdesk', 'Hello, I am Bob Otherpatient and want to know your clinic hours.', null, 30_000, { subject: 'Bob Otherpatient' });
  assert.equal(b.status, 'done');
  assert.deepEqual(leaked(calls.at(-1).raw), [], 'patient B never sees patient A');
  const none = await fleet.runAgentAndWait('local', 'frontdesk', 'What are your clinic hours?', null, 30_000);
  assert.deepEqual(leaked(calls.at(-1).raw), [], 'a run with no subject never sees a subject\'s memories');
  assert.equal(none.status, 'done');
  // and the private agent, for patient B, after patient A
  const s = await fleet.runAgentAndWait('local', 'solace-intake', 'Hello, I am Bob Otherpatient and want to know your clinic hours.', null, 30_000, { subject: 'Bob Otherpatient' });
  assert.equal(s.status, 'done');
  assert.deepEqual(leaked(calls.at(-1).raw), []);
  assert.ok(!calls.at(-1).raw.includes('Bob Otherpatient'), 'patient B is sealed too');
});

test('an unlabelled messaging tool now asks a person; read-only tools stay free', async () => {
  const r = await fleet.runAgentAndWait('local', 'frontdesk', 'Please text me the confirmation.', null, 30_000);
  assert.equal(r.status, 'awaiting_approval');
  assert.equal(smsSent, 0, 'nothing was sent without a person');
  fleet.cancelRun(r.runId);
  assert.equal(needsApproval({ name: 'sms.send', group: 'messaging', risk: 'medium' }), true);
  assert.equal(needsApproval({ name: 'hermes.api_get', risk: 'safe', parameters: { properties: { url: {} } } }), true);
  assert.equal(needsApproval({ name: 'fraymus.mesh.post' }), true);
  assert.equal(needsApproval({ name: 'calendar.list', safety: 'safe', readOnly: true }), false);
  assert.equal(needsApproval({ name: 'email.read', group: 'email', risk: 'safe', readOnly: true }), false);
  assert.equal(needsApproval({ name: 'bus_publish', risk: 'safe', effect: 'internal' }), true, 'round 11: internal is a write to Chandra, not a read');
  assert.equal(needsApproval({ name: 'web.fetch_page', readOnly: true }), false, 'an explicit read-only label exempts');
  // the solace agent asks for its own messaging even if a tool were labelled safe
  const s = await fleet.runAgentAndWait('local', 'solace-intake', 'Please text me the confirmation.', null, 30_000, { subject: PHI.name });
  assert.equal(s.status, 'awaiting_approval');
  assert.equal(smsSent, 0);
  fleet.cancelRun(s.runId);
});

test('manifest permissions are parsed and a deny list blocks a tool at selection and at call time', async () => {
  const m = parseManifest(readFileSync(new URL('../agents/solace-intake.md', import.meta.url), 'utf8'));
  assert.equal(m.privacy, 'phi'); assert.equal(m.policy, 'clinical'); assert.equal(m.memory, 'off');
  assert.ok(m.permissions.allow.includes('calendar.*') && m.permissions.deny.includes('group:web') && m.permissions.ask.includes('sms.*'));
  assert.equal(checkPermission(m, 'hermes.api_get', { name: 'hermes.api_get', group: 'hermes' }).allowed, false, 'solace cannot load a web tool');
  assert.equal(checkPermission(m, 'calendar.schedule', { group: 'calendar' }).allowed, true);
  const one = parseManifest('---\nid: x\npermissions: allow=a.*, b; deny=c\n---\nhi');
  assert.deepEqual(one.permissions, { allow: ['a.*', 'b'], deny: ['c'] });

  const r = await fleet.runAgentAndWait('local', 'locked', 'please ping', null, 30_000);
  assert.equal(pinged, 0, 'the denied tool never ran');
  const toolMsg = db.prepare("SELECT content FROM messages WHERE run_id = ? AND role = 'tool'").get(r.runId);
  assert.match(toolMsg.content, /denied by agent permissions/);
});

test('a dosing question and a model reply with a dose are both blocked with the referral and a receipt entry', async () => {
  assert.equal(checkInbound('What dose of ibuprofen should I take for my knee?').blocked, true);
  assert.equal(checkInbound('Can I book a follow-up for my diabetes next week?').blocked, false, 'scheduling is not advice');
  assert.equal(checkInbound(MSG1).blocked, false);
  assert.equal(checkOutbound('You have an appointment for your diabetes follow-up on Monday at 10.').blocked, false);
  assert.equal(checkOutbound('You probably have type 2 diabetes.').blocked, true);

  const before = calls.length;
  const q = await fleet.runAgentAndWait('local', 'solace-intake', 'What dose of ibuprofen should I take for my knee?', null, 30_000, { subject: PHI.name });
  assert.equal(q.status, 'done');
  assert.equal(q.lastReply, CLINICAL_REFERRAL);
  assert.equal(calls.length, before, 'the question never reached the model');
  let rc = receiptsOf(q.runId).join('\n');
  assert.match(rc, /policy\.clinical\.blocked/); assert.match(rc, /"policyBlocks":1/); assert.match(rc, /"direction":"inbound"/);
  assert.ok(!/ibuprofen/i.test(rc), 'the receipt names the rule, not the words');

  const a = await fleet.runAgentAndWait('local', 'solace-intake', 'My knee is bothering me since the fall, I would like to come in.', null, 30_000, { subject: PHI.name });
  assert.equal(a.status, 'done');
  assert.equal(a.lastReply, CLINICAL_REFERRAL, 'the dose the model wrote never reaches the person');
  assert.ok(!db.prepare("SELECT COUNT(*) n FROM messages WHERE run_id = ? AND content LIKE '%800 mg%'").get(a.runId).n);
  rc = receiptsOf(a.runId).join('\n');
  assert.match(rc, /"direction":"outbound"/); assert.match(rc, /"rule":"dose\.amount"/);
});

test.after(() => { server.close(); });
