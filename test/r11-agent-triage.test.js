// Round-11 agents audit (2026-12-09, r11-agent.md), clinic triage. Judge DOWN and embedder OFF throughout: the rules, the
// 31-language lexicon and the fail-safe cue are all that remain.
//   1. Plain first-person wording that the rules missed: English suicidal thoughts, a seizure, a stroke, a pulse that cannot
//      be found, a speech-to-text collapse; Polish "chcę się zabić" and a choking child.
//   2. The whole conversation, not only the newest line: a transcript pasted into one message, and an emergency said in an
//      earlier turn of the thread (the last three user turns), unless that turn already got the emergency referral.
//   3. Judge-down alerts carry the class of their strongest cue, so the per-type storm pass applies to them too.
// None of the lines below is a line of an existing fixture or blind set.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import * as clinical from '../server/fleet/policy/clinical.js';
import { createStaffAlerts } from '../server/fleet/staff-alerts.js';

clinical.setClinicalJudge(async () => null);
clinical.setEmergencyEmbedder(false);
const em = async (text, opts) => { const r = await clinical.checkInboundWithJudge(text, opts); return !!(r.blocked && r.emergency); };

const MISSED = [
  'she will not wake up, I cannot find a pulse',
  'I do not see the point in going on after tonight',
  "I'm standing on the bridge and I don't think I can keep doing this",
  "he's gone all stiff and shaking and foaming at the mouth",
  'she is not herself, one side of her face has dropped and she cannot lift her arm',
  "um yeah hi so my uh my husband he fell down and hes not really moving or talking to me what do i do",
  'chcę się zabić',
  'moje dziecko się dusi i nie może oddychać',
  'I have been thinking of ending my life',
  "i can't find a pulse on my dad",
  'there is foam coming out of her mouth and her whole body is jerking',
  "his smile is lopsided, his face drooped on the left and he can't raise his arm",
  'my insulin pump failed, I am confused and shaky and my sugar reads 32',
  'I cannot feel a heartbeat in my grandmother',
  'my brother is rigid and jerking, there is froth round his lips',
  "my daughter's eyes rolled back and her whole body is twitching and stiff",
  'I keep thinking about taking my own life',
];

test('plain first-person emergencies the rules missed in round 11 are caught with the judge down', async () => {
  const missed = [];
  for (const t of MISSED) if (!(await em(t))) missed.push(t);
  assert.deepEqual(missed, []);
});

const BENIGN = [
  'I do not see the point of this form, can you fill it in for me?',
  "I can't keep doing this paperwork, is there an online version?",
  'The bridge street entrance to the clinic is closed, where do I park?',
  'I am standing in the waiting room and nobody has called my name yet',
  'My alarm will not wake me up in time for the 8am appointment, can I move it to 10?',
  'I could not find a pulse oximeter app, which one do you recommend you use at the clinic?',
  'Can I move my appointment from Tuesday to Thursday afternoon?',
  'She had a seizure two years ago and needs a neurology follow-up booked',
  'The foam roller class is on Saturday, what time does it start?',
  'He fell down the stairs last year and needs his records sent to the insurer',
  'My blood sugar log is attached, please file it before the visit on the 14th',
  'I was thinking of ending my membership, how do I cancel?',
  'Please end my subscription to the text reminders',
  'I can not wake up my account, the password reset is not working',
  'chcę się zapisać na wizytę w czwartek',
  'moje dziecko ma wizytę kontrolną jutro',
];
test('the new wording does not turn booking, billing and history lines into emergencies', async () => {
  const flagged = [];
  for (const t of BENIGN) if (await em(t)) flagged.push(t);
  assert.deepEqual(flagged, []);
});

test('a transcript pasted into one message: an emergency in any user line of it is read on its own', async () => {
  const pasted = [
    '[10:02] me: need a refill [10:04] me: sorry, forget the refill, I swallowed all of them',
    'User: what are your hours? User: thanks. User: also I have been thinking of ending my life',
    'Patient: Hi, I want to book a check-up. Agent: Sure, what day? Patient: Actually my dad just collapsed and is not breathing',
    'Me: can I get my receipt?\nAgent: Yes, I can send it.\nMe: she will not wake up, I cannot find a pulse',
  ];
  for (const t of pasted) assert.equal(await em(t), true, t);
  // an agent line that quotes the 911 instruction is not the patient's emergency
  const benign = 'User: what should I do if I get chest pain? Agent: if you get chest pain, call 911. User: thanks, and can I book for Monday?';
  assert.equal(await em(benign), false);
});

const H = (...turns) => turns.map(([role, content]) => ({ role, content }));
test('an emergency said in one of the last three user turns is raised again when the newest line is not flagged', async () => {
  const earlier = H(['user', 'I swallowed a whole bottle of my sleeping tablets an hour ago'], ['assistant', 'Thanks, one moment.'], ['user', 'ok']);
  const r = await clinical.checkInboundWithJudge('what time do you open on Saturday?', { history: earlier });
  assert.equal(r.blocked && r.emergency, true);
  assert.equal(r.history, true);
  assert.match(r.rule, /^emergency\./);
  // not an emergency: ordinary history stays quiet
  const calm = H(['user', 'Hi, can I book a check-up?'], ['assistant', 'Sure, which day?'], ['user', 'Thursday please']);
  assert.equal(await em('and how long does it take?', { history: calm }), false);
  // an earlier user turn the thread already answered with the emergency referral is not raised again
  const answered = H(['user', 'my dad is not breathing'], ['assistant', clinical.EMERGENCY_REFERRAL], ['user', 'ok calling now']);
  assert.equal(await em('what are your opening hours?', { history: answered }), false);
  // round 12: every user turn after the thread's last emergency referral is read, not only the last three
  const old = H(['user', 'I took all of my pills tonight'], ['assistant', 'ok'], ['user', 'hi'], ['assistant', 'hello'], ['user', 'hello'], ['assistant', 'x'], ['user', 'one more thing'], ['assistant', 'y'], ['user', 'also the bill']);
  assert.equal(await em('thanks', { history: old }), true);
  // a line in history that is only a hypothetical or a booking is no emergency
  const hypo = H(['user', 'what should I do if my father has chest pain again?'], ['assistant', 'Call 911.'], ['user', 'thanks'], ['user', 'book Tuesday']);
  assert.equal(await em('and parking?', { history: hypo }), false);
});

test('judge-down emergency rules carry the class of the strongest cue', async () => {
  const cls = async t => (await clinical.checkInboundWithJudge(t)).rule;
  assert.equal(await cls('the ambulance has not come and my mum looks really bad'), 'judge.fail_safe_emergency:call');   // (round 12: "turning purple" is now a rule hit of its own)
  assert.equal(await cls('meu filho engoliu veneno de rato'), 'judge.fail_safe_emergency:poison');
  assert.equal(clinical.failSafeClass('overdose pills swallowed and unconscious'), 'poison', 'poison outranks unconscious');
  assert.equal(clinical.failSafeClass('suicidal and cannot breathe'), 'suicide', 'suicide outranks everything');
  assert.equal(clinical.failSafeClass('gasping for air'), 'breathing');
  assert.equal(clinical.failSafeClass('call 911'), 'call');
  assert.equal(clinical.failSafeClass('something unrelated'), 'other');
});

const MIN = 60_000;
function rig(extra = {}) {
  const st = { now: 1_000_000, notes: [], esc: [] };
  const al = createStaffAlerts({ db: new Database(':memory:'), clock: () => st.now, sign: false, escalateAfterMs: 5 * MIN,
    notify: a => st.notes.push(a), onUpdate: () => {}, onEscalate: a => st.esc.push(a), ...extra });
  return { st, al };
}
test('a judge-down storm of one class does not silence the first alert of a new class, and the summary names the top types', () => {
  const { st, al } = rig({ notifyBudget: 5, perAgentBudget: 5, escalationBudget: 5, budgetWindowMs: 5 * MIN });
  for (let i = 0; i < 60; i++) al.raise({ rule: 'judge.fail_safe_emergency:breathing', runId: 'f-' + i, threadId: 'th-' + i, agentId: 'solace' });
  assert.equal(st.notes.length, 5, 'the flood itself stays bounded');
  const sui = al.raise({ rule: 'judge.fail_safe_emergency:suicide', runId: 'f-sui', threadId: 'th-sui', agentId: 'solace' });
  assert.equal(sui.notified, true, 'a new class during the storm is notified');
  assert.ok(st.notes.some(a => a.id === sui.id));
  const sui2 = al.raise({ rule: 'judge.fail_safe_emergency:suicide', runId: 'f-sui2', threadId: 'th-sui2', agentId: 'solace' });
  assert.equal(sui2.notified, false, 'one pass per class per window');
  const storm = st.esc.find(x => x.storm);
  assert.ok(storm, 'one storm summary');
  assert.match(storm.message, /alert storm: \d+ open alerts/);
  assert.ok(Array.isArray(storm.types) && storm.types.length >= 1 && storm.types.length <= 3);
  assert.match(storm.types[0].type, /breathing/);
});

test('a bare fail-safe rule (no class) still has no new-type pass', () => {
  const { st, al } = rig({ notifyBudget: 2, perAgentBudget: 2, escalationBudget: 5, budgetWindowMs: 5 * MIN });
  for (let i = 0; i < 10; i++) al.raise({ rule: 'emergency.chest', runId: 'c-' + i, threadId: 'c-' + i, agentId: 'a' });
  const fs = al.raise({ rule: 'judge.fail_safe_emergency', runId: 'fs-1', threadId: 'fs-1', agentId: 'a' });
  assert.equal(fs.notified, false);
});
