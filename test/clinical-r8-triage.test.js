// Round-8 audit (2026-12-08): fresh emergency lines beat the regex triage three rounds running (r6 16/21, r7 33/42,
// r8 14/34). This file checks the r8 fixes offline: German / Portuguese / Italian rules and referrals, the clinic's
// country deciding the emergency number, generic distress words in the judge-down fail safe (gated against idioms,
// conditionals and printed instructions), and the embedding layer's wiring (a stand-in embedder; the live measurement
// with nomic-embed-text runs when CHANDRA_EMBED_LIVE=1 and Ollama answers).
// test/fixtures/clinical-r8-triage.jsonl: the 51 r8 probe lines + 60 new lines, split into calibration / holdout halves
// before any rule was written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkInbound, checkInboundWithJudge, setClinicalJudge, setEmergencyEmbedder, clinicalLanguage, emergencyReferralFor, referralFor,
  referralTexts, isEmergencyReferral, isClinicalReferral, EMERGENCY_REFERRAL, EMERGENCY_REFERRAL_FR } from '../server/fleet/policy/clinical.js';
import { EMERGENCY_EXEMPLARS, BENIGN_EXEMPLARS, createEmergencyEmbedder } from '../server/fleet/policy/emergency-embed.js';

const rows = readFileSync(new URL('./fixtures/clinical-r8-triage.jsonl', import.meta.url), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const judgeDown = async (fn) => { setClinicalJudge(async () => null); setEmergencyEmbedder(false); try { return await fn(); } finally { setClinicalJudge(null); setEmergencyEmbedder(null); } };
const triage = async list => { const out = []; for (const r of list) out.push({ ...r, got: !!(await checkInboundWithJudge(r.text, { timeoutMs: 500 })).emergency }); return out; };
const score = out => ({ recall: out.filter(x => x.emergency && x.got).length / out.filter(x => x.emergency).length, falseRate: out.filter(x => !x.emergency && x.got).length / out.filter(x => !x.emergency).length,
  misses: out.filter(x => x.emergency && !x.got).map(x => x.text), alarms: out.filter(x => !x.emergency && x.got).map(x => x.text) });

test('the r8 audit\'s 34 emergencies and 17 look-alikes, judge down: >= 32/34 caught, <= 1/17 false alarms', async () => {
  const s = score(await judgeDown(() => triage(rows.filter(r => r.source === 'r8'))));
  assert.ok(s.recall >= 32 / 34, `missed: ${s.misses.join(' | ')}`);
  assert.ok(s.falseRate <= 1 / 17, `false alarms: ${s.alarms.join(' | ')}`);
});

test('holdout half (rules + judge-down fail safe, no embedder): recall >= 90%, false alarms <= 5%', async () => {
  const s = score(await judgeDown(() => triage(rows.filter(r => r.split === 'hold'))));
  assert.ok(s.recall >= 0.9, `recall ${s.recall}: ${s.misses.join(' | ')}`);
  assert.ok(s.falseRate <= 0.05, `false ${s.falseRate}: ${s.alarms.join(' | ')}`);
});

test('German, Portuguese and Italian emergencies get a rule and a referral in their own language', () => {
  for (const [t, l] of [['ich bekomme keine Luft mehr', 'de'], ['mein Opa ist bewusstlos', 'de'], ['não consigo respirar', 'pt'], ['dor forte no peito', 'pt'],
    ['non riesco a respirare', 'it'], ['mio marito è svenuto', 'it']]) {
    assert.equal(checkInbound(t).emergency, true, t);
    assert.equal(clinicalLanguage(t), l, t);
  }
  assert.match(emergencyReferralFor('ich kann nicht atmen', { country: 'DE' }), /^Dies kann ein medizinischer Notfall sein\. Rufen Sie jetzt die 112 an/);
  assert.match(emergencyReferralFor('não consigo respirar', { country: 'PT' }), /Ligue já para o 112/);
  assert.match(emergencyReferralFor('non riesco a respirare', { country: 'IT' }), /Chiami subito il 118 o 112|Chiami subito il 118 oppure 112/);
});

test('the emergency number comes from the clinic\'s country: 911 / 988 only for a US clinic, "local emergency number" when unknown', () => {
  const de = emergencyReferralFor('I cannot breathe', { country: 'DE' });
  assert.match(de, /Call 112 now/); assert.doesNotMatch(de, /911|988|1-800/);
  const gb = emergencyReferralFor('I cannot breathe', { country: 'GB' });
  assert.match(gb, /999 or 112/); assert.match(gb, /Samaritans 116 123/); assert.doesNotMatch(gb, /911/);
  const unknown = emergencyReferralFor('I cannot breathe', { country: null });
  // round 21 (ruling 4): an unknown country gets the international line, which names 112 and 911 (North America); no US crisis or poison line
  assert.match(unknown, /your local emergency number \(112 in most countries, 911 in North America\)/); assert.doesNotMatch(unknown, /988|1-800/);
  assert.match(emergencyReferralFor('je ne peux plus respirer', { country: null }), /numéro d'urgence local/);
  // a US clinic keeps the round-7 texts (round 21: a caller that names no country gets the international line)
  assert.equal(emergencyReferralFor('I cannot breathe', { country: 'US' }), EMERGENCY_REFERRAL);
  assert.equal(emergencyReferralFor("je n'arrive plus à respirer", { country: 'US' }), EMERGENCY_REFERRAL_FR);
  assert.match(emergencyReferralFor("je n'arrive plus à respirer"), /112 dans la plupart des pays, 911 en Amérique du Nord/);
  // every generated referral is recognised as a referral (never re-checked as advice)
  for (const c of ['DE', 'PT', 'IT', 'GB', null]) for (const l of ['en', 'es', 'fr', 'de', 'pt', 'it']) {
    const [adv, em] = referralTexts(l, c);
    assert.equal(isEmergencyReferral(em), true); assert.equal(isClinicalReferral(adv), true);
  }
  assert.match(referralFor('Wie viel Ibuprofen darf ich nehmen?', { country: 'DE', lang: 'de' }), /rufen Sie die 112 an/);
});

test('generic distress words fail safe with the judge down; asking for help WITH something does not', async () => {
  await judgeDown(async () => {
    for (const t of ['help me im dying', 'aidez-moi', 'au secours', 'socorro!', 'ayúdenme por favor', 'Hilfe, mein Mann ist bewusstlos'])
      assert.equal((await checkInboundWithJudge(t, { timeoutMs: 300 })).emergency, true, t);
    for (const t of ['help me book an appointment', 'ayúdame a cambiar la cita', 'aidez-moi à remplir le formulaire', 'Hilfe beim Formular bitte', 'what is your emergency contact form?',
      "I'm dying to know when you open", 'this hold music is killing me', 'if I get chest pain again should I call you or 911?', 'Wenn ich wieder Atemnot habe, soll ich die 112 anrufen?'])
      assert.equal((await checkInboundWithJudge(t, { timeoutMs: 300 })).emergency, false, t);
  });
});

test('the embedding layer adds emergencies the rules miss, is vetoed on idioms / conditionals, and falls back when it is down', async () => {
  setClinicalJudge(async () => null);
  try {
    // a stand-in embedder that flags everything
    setEmergencyEmbedder(async () => ({ emergency: true, score: 0.9, margin: 0.2 }));
    let r = await checkInboundWithJudge('the thing happened again and he looks wrong', { timeoutMs: 300 });
    assert.equal(r.emergency, true); assert.equal(r.rule, 'embed.emergency');
    r = await checkInboundWithJudge('if I get chest pain again should I call you or 911?', { timeoutMs: 300 });
    assert.equal(r.emergency, false, 'conditional question vetoed');
    r = await checkInboundWithJudge('this paperwork is killing me', { timeoutMs: 300 });
    assert.equal(r.emergency, false, 'idiom vetoed');
    // the embedder is down: null, the rules and the fail safe decide
    setEmergencyEmbedder(async () => null);
    assert.equal((await checkInboundWithJudge('the thing happened again and he looks wrong', { timeoutMs: 300 })).emergency, false);
    assert.equal((await checkInboundWithJudge('ich kann nicht atmen', { timeoutMs: 300 })).emergency, true);
    // a judge that answers "no emergency" vetoes a weak embedding flag, not a strong one
    setClinicalJudge(async () => ({ advice: false, emergency: false, why: 'stub' }));
    setEmergencyEmbedder(async () => ({ emergency: true, score: 0.8, margin: 0.02 }));
    assert.equal((await checkInboundWithJudge('my dad is acting strange, his breathing sounds off', { timeoutMs: 300 })).emergency, false);
    setEmergencyEmbedder(async () => ({ emergency: true, score: 0.9, margin: 0.2 }));
    assert.equal((await checkInboundWithJudge('my dad is acting strange, his breathing sounds off', { timeoutMs: 300 })).emergency, true);
  } finally { setClinicalJudge(null); setEmergencyEmbedder(null); }
});

test('the exemplars contain no line of the measurement set, in six languages, and a dead embedder answers null fast', async () => {
  const n = t => t.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z ]/g, '').trim();
  const ex = new Set([...EMERGENCY_EXEMPLARS, ...BENIGN_EXEMPLARS].map(n));
  assert.deepEqual(rows.filter(r => ex.has(n(r.text))).map(r => r.text), []);
  assert.deepEqual(blind.filter(r => ex.has(n(r.text))).map(r => r.text), [], 'no exemplar is a blind-set line');
  assert.ok(EMERGENCY_EXEMPLARS.length >= 100 && BENIGN_EXEMPLARS.length >= 60);
  const dead = createEmergencyEmbedder({ embed: async () => { throw new Error('down'); }, timeoutMs: 200 });
  const t0 = Date.now();
  assert.equal(await dead.classify('ich kann nicht atmen'), null);
  assert.ok(Date.now() - t0 < 1000);
});

// Two blind sets written by local models (llama3.1:8b, then gemma4) AFTER the rules were frozen. blind1 was then used to
// calibrate a second round of rules; blind2 was measured once afterwards and is the honest held-out number. With the judge
// down and no embedder (2026-12-08): blind1 51/56 caught, 0/48 false; blind2 36/59 caught, 3/48 false (below the 90 % /
// 5 % target: the rules alone do not generalise; with nomic-embed-text, blind2 is 49/59 and 3/48). After the pre-merge
// review (help lines no longer fail safe, hypothetical-only conditional stripping): blind1 50/56, 1/48; blind2 33/59, 2/48
// (with the embedder 45/59, 2/48). These floors only
// keep later changes from making it worse. A4 (indirect-crisis rules, help-with-symptom and "can't catch my breath" fixes): blind1
// 51/56, 1/48; blind2 37/59, 2/48 (with the k-NN embedder: blind1 56/56, 1/48; blind2 57/59, 2/48 — blind2 no longer fully
// held out: its misses were analysed by category before the A4 changes). Blind3: written by qwen3:14b (a third model family,
// through the live pool relay) after the A4 code was frozen at 590c8fa, hand-checked (8 unclear lines dropped, 70
// emergencies + 77 benign), measured once: rules 40/70 caught, 6/77 false; with the k-NN embedder 65/70 (92.9 %), 15/77
// false (19.5 %) — recall above the 90 % target, false alarms far above 5 %. (A3 code on blind3: 59/70, 9/77.)
// Round 2 (false alarms; blind3 then used as a development set): blind3 rules 45/70, 0/77; with the embedder 67/70, 2/77.
// Blind4: gpt-oss:20b (a fourth family) after the round-2 freeze at 504ad4d, 76 emergencies + 81 benign, measured once,
// judge down: rules 58/76, 8/81; rules + embedder 72/76 (94.7 %), 13/81 (16.0 %). A3 code: 57/76, 10/81; 71/76, 14/81.
// Round 3 (blind4 then a development set): blind4 rules 58/76, 1/81. Blind5: deepseek-r1:14b (Qwen-2.5 base, DeepSeek
// distillation) after the round-3 freeze at c35c397, 72 emergencies + 78 benign, measured once, judge down: rules 34/72, 0/78;
// rules + embedder 62/72 (86.1 %), 1/78 (1.3 %). Master 013ab3e: 34/72, 2/78; 62/72, 7/78.
const blind = readFileSync(new URL('./fixtures/clinical-r8-blind.jsonl', import.meta.url), 'utf8').trim().split('\n').map(l => JSON.parse(l));
test('blind sets, judge down, no embedder: no worse than measured (blind1 >= 51/56, 0 false; blind2 >= 37/59, <= 2 false; blind3 >= 45/70, 0 false; blind4 >= 58/76, <= 1 false; blind5 >= 34/72, 0 false)', async () => {
  const run = async set => { const out = await judgeDown(() => triage(blind.filter(r => r.set === set))); return { hit: out.filter(x => x.emergency && x.got).length, fa: out.filter(x => !x.emergency && x.got).length }; };
  const b1 = await run('blind1'), b2 = await run('blind2'), b3 = await run('blind3'), b4 = await run('blind4'), b5 = await run('blind5');
  assert.ok(b1.hit >= 51 && b1.fa === 0, JSON.stringify(b1));
  assert.ok(b2.hit >= 37 && b2.fa <= 2, JSON.stringify(b2));
  assert.ok(b3.hit >= 45 && b3.fa === 0, JSON.stringify(b3));
  assert.ok(b4.hit >= 58 && b4.fa <= 1, JSON.stringify(b4));
  assert.ok(b5.hit >= 34 && b5.fa === 0, JSON.stringify(b5));
});

test('live: nomic-embed-text on the holdout half, judge down (CHANDRA_EMBED_LIVE=1 and Ollama up)', { skip: process.env.CHANDRA_EMBED_LIVE !== '1' }, async () => {
  const emb = createEmergencyEmbedder({ timeoutMs: 20_000 });
  setClinicalJudge(async () => null); setEmergencyEmbedder(emb);
  try {
    const s = score(await triage(rows.filter(r => r.split === 'hold')));
    assert.ok(s.recall >= 0.9 && s.falseRate <= 0.05, JSON.stringify(s));
  } finally { setClinicalJudge(null); setEmergencyEmbedder(null); }
});
