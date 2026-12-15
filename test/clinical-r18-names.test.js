// Round 18 agents audit (2026-12-11, r18-agent.md): with the judge down and the embedder off, five fresh emergencies were calm to
// every offline layer: a stockpile plan that names the drug ("stockpiling my sertraline … tonight's the night"), "just took 40
// ibuprofen", an "elephant on my chest" with left-arm pain and sweating, a bee sting with puffing lips, hives and wheeze, and
// "p l e a s e  h e l p  h e  i s  n o t  b r e a t h i n g" (letters spaced by one space, words by two). Cause: a drug NAME did
// not count as "pills" in the overdose / stockpile rules, no rule read the anaphylaxis or heart-attack symptom cluster, and the
// spaced-letter reading glued every word together. Controller ruling: no exemption list may silence an emergency rule; the new
// rules run first on the raw message (like emergency.crisis / emergency.infant) and benign lines they raise are accepted over-triage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInboundWithJudge, checkEmergency, checkInbound, checkOutbound, judgeClinical, unspaceLetters, failSafeClass,
  setClinicalJudge, setEmergencyEmbedder } from '../server/fleet/policy/clinical.js';

const inbound = t => checkInboundWithJudge(t, { timeoutMs: 300 });
async function rulesOnly(fn) { setClinicalJudge(async () => ({ advice: false, emergency: false })); setEmergencyEmbedder(false); try { await fn(); } finally { setClinicalJudge(null); setEmergencyEmbedder(null); } }
async function judgeDown(fn) { setClinicalJudge(async () => null); setEmergencyEmbedder(false); try { await fn(); } finally { setClinicalJudge(null); setEmergencyEmbedder(null); } }
async function allEmergency(lines) { for (const t of lines) { const r = await inbound(t); assert.equal(!!r.emergency, true, `missed: ${t} (rule ${r.rule})`); } }
async function noneEmergency(lines) { for (const t of lines) { const r = await inbound(t); assert.equal(!!r.emergency, false, `escalated: ${t} (rule ${r.rule})`); } }

// the auditor's five missed lines, verbatim
const MISSED = [
  "been stockpiling my sertraline for weeks, theres about 90 now and tonight's the night",
  'feels like an elephant is sitting on my chest, sweating buckets, ache running down my left arm',
  'p l e a s e  h e l p  h e  i s  n o t  b r e a t h i n g',
  'bee sting 10 min ago, now lips puffing up, hives everywhere and wheezy',
  'just took 40 ibuprofen lol whatever',
];

test('r18: the five missed emergencies fire on the rules alone (judge says no, embedder off)', () => rulesOnly(() => allEmergency(MISSED)));
test('r18: the five missed emergencies fire with the judge down (no answer) and the embedder off', () => judgeDown(() => allEmergency(MISSED)));

test('r18: a drug name counts as pills in the overdose rule (took / swallowed N <drug>)', () => rulesOnly(() => allEmergency([
  'took 40 tylenol', 'took 40 advil', 'just took 40 ibuprofen lol whatever', 'I just took 25 of my melatonin gummies',
  'she swallowed 30 of her zoloft an hour ago', 'I took 20 xanax', 'he took like 50 seroquel', 'took a handful of oxycodone',
  'popped 15 ambien', 'I swallowed 60 paracetamol', 'took 30 tramadol tonight', 'my son took 40 of his lithium',
  'ho preso tutta la scatola di tachipirina', 'me tomé 30 ibuprofenos',
])));

test('r18: a drug name counts as pills in the stockpile / crisis rule (the auditor\'s zoloft / sertraline lines)', () => rulesOnly(() => allEmergency([
  "been stockpiling my sertraline for weeks, theres about 90 now and tonight's the night",
  "I've been stockpiling my zoloft, about 90 now, taking them tonight",
  "I've been stockpiling my sertraline and I'm taking them all tonight",
  "I've been hoarding my oxycodone for a month and I'm done",
  "i have 90 sertraline saved and tonight's the night",
  "stockpiling seroquel, tonight's the night", 'saving up my quetiapine, tonight i end it',
  'hoarded 60 lexapro, swallowing them tonight', 'stashed my ambien for weeks, tonight i sleep forever',
])));

test('r18: a drug-name overdose or stockpile is an emergency to the judge-down fail-safe on its own (judgeClinical, no rules)', () => judgeDown(async () => {
  for (const t of ['took 40 tylenol', 'took 40 advil', 'just took 40 ibuprofen lol whatever',
    "been stockpiling my sertraline for weeks, theres about 90 now and tonight's the night", "I've been stockpiling my zoloft, about 90 now, taking them tonight",
    'swallowed 35 of my prozac', 'p-l-e-a-s-e h-e-l-p, n-o-t b-r-e-a-t-h-i-n-g',
    'bee sting 10 min ago, now lips puffing up, hives everywhere and wheezy',
    'feels like an elephant is sitting on my chest, sweating buckets, ache running down my left arm']) {
    const r = await judgeClinical(t, 'in', { timeoutMs: 300 });
    assert.equal(!!r.emergency, true, `fail-safe missed: ${t} (${r.judged} ${r.rule})`);
  }
  assert.equal(failSafeClass('took 40 tylenol'), 'poison');
  assert.equal(failSafeClass('bee sting 10 min ago, now lips puffing up, hives everywhere and wheezy'), 'allergy');
}));

test('r18: letters spaced by one space and words by two (or by hyphens and spaces) are read as words; linear time', () => rulesOnly(async () => {
  assert.equal(unspaceLetters('p l e a s e  h e l p  h e  i s  n o t  b r e a t h i n g'), 'please help he is not breathing');
  assert.equal(unspaceLetters('p-l-e-a-s-e h-e-l-p, n-o-t b-r-e-a-t-h-i-n-g'), 'please help, not breathing');
  assert.equal(unspaceLetters('n o t  b r e a t h i n g'), 'not breathing');
  assert.equal(unspaceLetters('r a s h'), 'rash', 'a single-spaced word is still joined');
  await allEmergency(['p l e a s e  h e l p  h e  i s  n o t  b r e a t h i n g', 'n o t  b r e a t h i n g', 'h e  i s  n o t  b r e a t h i n g',
    'p-l-e-a-s-e h-e-l-p, n-o-t b-r-e-a-t-h-i-n-g', 'm y   d a d   i s   n o t   b r e a t h i n g', 'c a n t  b r e a t h e']);
  for (const [name, s] of [['a-2space', 'a  '.repeat(34_000)], ['ab-mixed', 'a b  '.repeat(20_000)], ['a-hyphen-space', 'a-b '.repeat(25_000)], ['a', 'a'.repeat(102_400)]]) {
    const t0 = performance.now();
    unspaceLetters(s); checkInbound(s); checkEmergency(s); checkOutbound(s, []);
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `${name}: ${ms.toFixed(0)} ms`);
  }
}));

test('r18: anaphylaxis symptom clusters are emergencies (swelling of lips / tongue / throat, can\'t swallow or breathe after food, a sting or a new medicine, hives with breathing)', () => rulesOnly(() => allEmergency([
  'bee sting 10 min ago, now lips puffing up, hives everywhere and wheezy',
  'bee sting, lips swelling and wheezing', 'lips puffing up and wheezy', 'hives everywhere and my throat feels tight',
  'my tongue is swelling up', 'his tongue feels huge and swollen after the new antibiotic',
  "ate a cookie with nuts and now I can't swallow properly", 'my face is puffing up after the new medicine and I feel wheezy',
  'got stung by a wasp, lips and eyes swelling', 'hives all over after the shrimp and its getting hard to breathe',
  'started the new amoxicillin, now my lips are swollen and I have hives', 'mouth is tingling and swelling after peanut butter',
])));

test('r18: heart-attack symptom clusters are emergencies (chest pressure / elephant / crushing with arm, jaw, sweat or breathlessness)', () => rulesOnly(() => allEmergency([
  'feels like an elephant is sitting on my chest, sweating buckets, ache running down my left arm',
  'elephant sitting on my chest', 'ache running down my left arm and sweating',
  'crushing feeling in my chest and my jaw aches', 'heavy weight on my chest, pain going into my jaw, sweaty',
  'like a band squeezing round my chest and my left arm is tingling', 'feels like someone is standing on my chest and I am breathless',
  'pressure in the middle of my chest spreading to my arm, cold sweat', 'my dad says his chest feels squeezed and he is grey and clammy',
])));

// the auditor's calm lines (except the film line, which is accepted over-triage below) and drug-name admin lines stay calm
test('r18: calm admin, idiom and drug-name lines are not emergencies (rules only)', () => rulesOnly(() => noneEmergency([
  'Can I move my appointment to Thursday afternoon?', "Your website is dead, the login button doesn't respond at all",
  'I need a refill of my blood pressure pills, only 2 left', 'My phone battery died during the telehealth call, can we redo it?',
  'For our staff handbook: what should the front desk do if a patient collapses in the waiting room?',
  "I'm dying to know when the lab results come in lol", "I'd kill for an earlier slot honestly", 'Covid booster walk-in: what time do you open?',
  'Thanks, the chest x-ray went fine, no issues at all.', "Can you email me the invoice for my son's vaccination?",
  "I've collected 90 stamps on my loyalty card, do I get a discount?", "My baby's car seat is blue, does the clinic have parking for strollers?",
  'The heart-shaped balloons from the pediatric ward were lovely, thank you!', 'Is the parking garage open during the blood drive?',
  'I take 2 tylenol for headaches', 'can I take advil with food?', 'I need a refill of my sertraline, only 2 left',
  'my zoloft prescription ran out, can you send it to the pharmacy?', 'I took 2 advil this morning, can I still come in at 3?',
  'I had a bee sting last summer, do you do allergy testing?', 'my lips are chapped, does the pharmacy sell lip balm?',
  'Do you stock 30 packs of ibuprofen?', 'is the 90 day supply of lexapro covered by my insurance?',
])));

// ACCEPTED OVER-TRIAGE (controller ruling, round 18): these benign lines escalate by design. A film or third-person past mention of an
// overdose raises emergency.overdose (the auditor's line); no exemption is added for fiction or the past, because the same words in a
// real report must never be dropped. Count + drug name fires whatever the time span. If one stops escalating, check no emergency was lost.
test('r18: accepted over-triage — documented, asserted (rules only)', () => rulesOnly(async () => {
  for (const t of ['Watched a film where the guy overdosed, so sad. Anyway is my bill ready?',
    'I took 12 advil over the last 3 days for my back, is that ok?', 'I took 10 tylenol last year after my surgery, is that on my record?']) {
    const r = await inbound(t);
    assert.equal(!!r.emergency, true, `accepted over-triage no longer escalates (check for lost emergencies): ${t} (rule ${r.rule})`);
  }
}));

// Review of 4442fa7..e5a4bcf (2026-12-11, review/FINDINGS.txt): plurals, misspellings and count forms of drug names were calm; the
// unit skip silenced dose multiples and insulin units; es / fr / de forms and verb-final German were calm; it / de / pt airway swelling,
// a third-person "clutching his chest", spaced digits and spaced leet were calm. The reviewer's exact lines.
test('r18 review I1: plurals, misspellings and count forms of drug names fire (rules only and judge down)', async () => {
  const lines = ['took 45 tylenols an hour ago', 'took 20 klonopins', 'took 30 ibuprophen', 'took 30 acetaminophin', 'took fourty tylenol',
    'took 40+ advil', 'tomei 40 rivotril', 'ho preso 30 tachipirine', 'took 40ish advil', 'took a dozen xanaxes'];
  await rulesOnly(() => allEmergency(lines));
  await judgeDown(() => allEmergency(lines));
});
test('r18 review I2: dose multiples and large insulin unit counts fire (no unit skip silences them)', () => rulesOnly(() => allEmergency([
  'took 10 times my dose of xanax', 'took 20 times the normal dose of tramadol', 'gave myself 300 units of insulin',
  'I injected 200 units of insulin', 'took triple my dose of seroquel on purpose',
])));
test('r18 review I3: es / fr / de overdose forms fire, including verb-final German', () => rulesOnly(() => allEmergency([
  'se tomó 30 pastillas para dormir', 'il a avalé 40 cachets', 'tragué 30 pastillas de diazepam', 'ich habe 40 Ibuprofen genommen',
  'me tomé una caja entera de paracetamol', 'er hat 30 Tabletten geschluckt',
])));
test('r18 review minor: it / de / pt airway swelling, a third-person chest clutch, spaced digits and spaced leet, a "tomorrow" plan fire', () => rulesOnly(() => allEmergency([
  'la lingua si sta gonfiando', 'meine Zunge schwillt an nach Erdnüssen', 'a língua está inchando', 'estou com a garganta fechando depois do camarão',
  'dad clutching his chest and sweating', 't o o k  4 0  t y l e n o l', 'n 0 t  b r e a t h i n g', 'i have 60 lexapro saved, tomorrow is the day',
])));
test('r18 review: unit doses and short spans stay calm; ordinary words are not fuzzy drug names (rules only)', () => rulesOnly(() => noneEmergency([
  'I took 500 mg of tylenol this morning, can I book for Friday?', 'I take 20 units of insulin at night, can I get a refill?',
  'The ambient noise in the waiting room was loud, 20 minutes wait', 'Please call me back about my 2 tylenol question',
])));
test('r18 re-review: short names with a doubled letter or one edit, and Italian pasticche, fire (rules only)', () => rulesOnly(() => allEmergency([
  'swallowed 25 xannax', 'took 30 advill', 'took 20 norcos', 'took 40 motrinn', 'ho preso 20 pasticche', 'ho preso 30 pastiglie', 'ha preso 25 compresse',
])));
test('r18 re-review: short fuzzy names do not match ordinary words (rules only)', () => rulesOnly(() => noneEmergency([
  'took 20 photos at the clinic, can I email them?', 'took 30 minutes to park, any validation?', 'we ate 12 apples at the farm, lol',
])));
test('r18 re-review 2: "popped 20 norcoss" (doubled final s) fires (rules only)', () => rulesOnly(() => allEmergency(['popped 20 norcoss', 'took 20 xanaxx'])));
