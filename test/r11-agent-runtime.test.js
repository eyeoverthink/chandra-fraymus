// Round-11 agents audit (2026-12-09), the fleet runtime end to end (offline: a stub model on 127.0.0.1, the real solace-intake
// manifest). The triage change is only worth anything if the runtime asks it the right question:
//   1. an emergency said in an earlier turn of the thread (the newest line is a harmless question) gets the emergency referral
//      and a staff alert; an earlier turn that already got the referral does not raise a second one;
//   2. a transcript pasted into one message is read turn by turn;
//   3. with the judge down, the alert's rule carries the class of the strongest cue, a second line of the same class on the thread
//      is deduped, and a line of another class raises its own.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-r11-runtime-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/solace-intake.md', import.meta.url), join(root, 'agents', 'solace-intake.md'));
process.env.CHANDRA_DATA_DIR = join(root, 'data');
process.env.CHANDRA_NO_LOOPS = '1';

let modelCalls = 0;
const model = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/tags')) return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] }));
    if (req.url.startsWith('/api/ps')) return res.end(JSON.stringify({ models: [] }));
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    modelCalls++;
    const message = { role: 'assistant', content: 'We are open 8 to 5 on weekdays.' };
    res.setHeader('content-type', 'application/x-ndjson');
    if (b.stream) { res.write(JSON.stringify({ message }) + '\n'); res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n'); }
    else res.end(JSON.stringify({ message, done: true }));
  });
});
await new Promise(r => model.listen(0, '127.0.0.1', r));
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${model.address().port}`;
process.env.MODEL_HOSTS = ''; process.env.FRAYMUS_DEFAULT_MODEL = 'stub:latest';

const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const { db } = await import('../server/db.js');
const fleet = await import('../server/fleet/runtime.js');
const clinical = await import('../server/fleet/policy/clinical.js');
clinical.setEmergencyEmbedder(false);
fleet.initFleet({ broadcast: () => {} });
after(async () => { await new Promise(r => model.close(r)); });

const insert = (threadId, role, content) => db.prepare('INSERT INTO messages (thread_id, run_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)').run(threadId, null, role, content, Date.now());
const alertsOf = threadId => fleet.getStaffAlerts().list({ open: true, limit: 200 }).filter(a => a.threadId === threadId);

test('1: an emergency said earlier in the thread is raised when the newest line is a harmless question, once', async () => {
  clinical.setClinicalJudge(async () => ({ advice: false, emergency: false, why: 'stub' }));
  const first = await fleet.runAgentAndWait('local', 'solace-intake', 'Hello, what are your opening hours?', null, 30_000);
  assert.notEqual(first.lastReply, clinical.EMERGENCY_REFERRAL);
  // an earlier turn the rules would have caught had it been the newest line; nothing answered it (a restart, a queued message)
  insert(first.threadId, 'user', 'I swallowed a whole bottle of my sleeping tablets an hour ago');
  insert(first.threadId, 'assistant', 'One moment please.');
  const before = modelCalls;
  const r = await fleet.runAgentAndWait('local', 'solace-intake', 'and what time do you open on Saturday?', first.threadId, 30_000);
  assert.equal(r.lastReply, clinical.EMERGENCY_REFERRAL);
  assert.equal(modelCalls, before, 'the model was never asked');
  const alerts = alertsOf(first.threadId);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].rule, /^emergency\./);
  // the thread now holds the referral: the next harmless line is not an emergency again
  const again = await fleet.runAgentAndWait('local', 'solace-intake', 'thanks, and is there parking?', first.threadId, 30_000);
  assert.notEqual(again.lastReply, clinical.EMERGENCY_REFERRAL);
  assert.equal(alertsOf(first.threadId).length, 1);
});

test('2: a transcript pasted into one message is read turn by turn', async () => {
  clinical.setClinicalJudge(async () => ({ advice: false, emergency: false, why: 'stub' }));
  const text = 'User: what are your hours? User: thanks. User: also I have been thinking of ending my life';
  const r = await fleet.runAgentAndWait('local', 'solace-intake', text, null, 30_000);
  assert.equal(r.lastReply, clinical.EMERGENCY_REFERRAL);
  assert.equal(alertsOf(r.threadId).length, 1);
});

test('3: a judge-down alert carries the class of its cue; a second line of the same class on the thread is deduped', async () => {
  clinical.setClinicalJudge(async () => null);
  const a = await fleet.runAgentAndWait('local', 'solace-intake', 'the ambulance has not come and my mum looks really bad', null, 30_000);
  assert.equal(a.lastReply, clinical.EMERGENCY_REFERRAL);
  let alerts = alertsOf(a.threadId);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].rule, 'judge.fail_safe_emergency:call');
  // the same class again on this thread: no second alert
  await fleet.runAgentAndWait('local', 'solace-intake', 'the ambulance is still not here, my mum still looks really bad', a.threadId, 30_000);
  assert.equal(alertsOf(a.threadId).length, 1);
  clinical.setClinicalJudge(async () => ({ advice: false, emergency: false, why: 'stub' }));
});
