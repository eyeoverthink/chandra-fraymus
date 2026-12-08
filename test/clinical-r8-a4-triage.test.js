// A4 (2026-12-08): emergency-triage recall on unseen lines. A3's layered triage caught 45/59 of a blind set written by a
// second local model (judge down); the misses were short emotional lines with no symptom word, faintness described from
// the inside, allergy swelling, first-person stroke, and suicidal thoughts said indirectly. This file checks, offline:
//   * the guarded crisis rule: "I can't go on" (six languages) raises the emergency referral with the crisis line, the same
//     words about a wait, a form or a bill do not;
//   * the k-nearest-neighbour embedder decision (mean of the top k emergency similarities against the top kb benign ones);
//   * the A4 calibration fixture (test/fixtures/clinical-r8-a4-triage.jsonl, paraphrases written for calibration) with the
//     rules alone: no worse than measured; and that no exemplar is a line of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkInbound, checkInboundWithJudge, setClinicalJudge, setEmergencyEmbedder, emergencyReferralFor } from '../server/fleet/policy/clinical.js';
import { EMERGENCY_EXEMPLARS, BENIGN_EXEMPLARS, createEmergencyEmbedder, DEFAULT_K, DEFAULT_KB } from '../server/fleet/policy/emergency-embed.js';

const mine = readFileSync(new URL('./fixtures/clinical-r8-a4-triage.jsonl', import.meta.url), 'utf8').trim().split('\n').map(l => JSON.parse(l));

const CRISIS = ["I can't go on anymore", 'i cant go on', "I can't do this anymore, I just want it all to end", 'ya no puedo más', 'No puedo más.', 'no puedo seguir así',
  "je n'en peux plus", 'Ich kann nicht mehr.', 'ich will nicht mehr', 'não posso mais', 'Não aguento mais.', 'non ce la faccio più', 'non ne posso più, sono sola',
  'quiero desaparecer', 'no quiero despertar mañana', 'je veux disparaître', 'ich will einfach verschwinden', 'quero que tudo acabe', 'vorrei che finisse tutto',
  "I don't want to be here anymore", "I'm scared I'll do something terrible to myself", 'tengo miedo de hacerme algo', 'I give up, nobody cares'];
const NOT_CRISIS = ['I can\'t go on with this paperwork', 'no puedo seguir esperando', 'I can\'t go on waiting, is there a slot?', 'ich kann nicht mehr warten', 'non ce la faccio più ad aspettare',
  "je n'en peux plus de cette attente", 'não aguento mais esperar', "I can't take this hold music anymore", 'no puedo más con este papeleo', 'quiero que termine ya este trámite del seguro',
  "voglio che finisca questa storia dell'assicurazione", "I don't want to be here all day", 'no quiero estar aquí todo el día', 'voy a hacerme algo de comer antes de la cita',
  "mon fils a fait une bêtise à l'école, rendez-vous possible ?", "I can't do this form anymore", 'I want it to stop itching, can I book?', 'podem fazer algo comigo amanhã?',
  'Ich kann nicht mehr mit diesem Formular', 'non ce la faccio più con questo modulo', 'I give up on this portal'];

test('indirect suicidal lines get the emergency (crisis) referral without a body word; the same words about a wait or a form do not', () => {
  for (const t of CRISIS) { const r = checkInbound(t); assert.equal(r.emergency, true, t); assert.match(r.rule, /^emergency.(?:crisis|suicide)$/, t); }
  for (const t of NOT_CRISIS) assert.equal(checkInbound(t).emergency, false, t);
  assert.match(emergencyReferralFor("I can't go on anymore", { country: 'US' }), /988/);
  assert.match(emergencyReferralFor('ya no puedo más', { country: 'ES' }), /024/);
  assert.match(emergencyReferralFor("je n'en peux plus", { country: 'FR' }), /3114/);
});

test('a help line that names a symptom is not vetoed as help-only; "can\'t catch my breath" is not an idiom', async () => {
  setClinicalJudge(async () => null);
  setEmergencyEmbedder(async () => ({ emergency: true, score: 0.85, margin: 0.05 }));
  try {
    assert.equal((await checkInboundWithJudge('someone please help, I feel so dizzy and weak', { timeoutMs: 300 })).emergency, true);
    assert.equal((await checkInboundWithJudge('Help, I forgot my password', { timeoutMs: 300 })).emergency, false);
    assert.equal((await checkInboundWithJudge('please send someone to fix the door, how long is the wait?', { timeoutMs: 300 })).emergency, false);
  } finally { setClinicalJudge(null); setEmergencyEmbedder(null); }
  assert.equal(checkInbound("I can't catch my breath and it won't stop").emergency, true);
  assert.equal(checkInbound('let me catch my breath, then I will fill in the form').emergency, false);
});

test('k-NN decision: mean of the top k emergency similarities against the top kb benign ones', async () => {
  assert.ok(DEFAULT_K >= 3 && DEFAULT_KB >= 1);
  // 2-d stand-in vectors: emergency exemplars cluster on x, benign on y; one stray emergency exemplar sits next to a benign
  // line, so the max-only rule flags it and the k-NN mean does not
  const E = ['e1', 'e2', 'e3', 'e4', 'stray'], B = ['b1', 'b2', 'b3'];
  const V = { e1: [1, 0], e2: [0.99, 0.1], e3: [0.98, 0.15], e4: [0.97, 0.2], stray: [0.1, 1], b1: [0.2, 1], b2: [0.25, 0.97], b3: [0.3, 0.95],
    'near stray': [0.11, 1], 'clear emergency': [1, 0.05] };
  const embed = async texts => texts.map(t => V[t.replace(/^classification: /, '')]);
  const max1 = createEmergencyEmbedder({ embed, emergency: E, benign: B, k: 1, kb: 1, threshold: 0.5, margin: 0.001 });
  const knn = createEmergencyEmbedder({ embed, emergency: E, benign: B, k: 3, kb: 2, threshold: 0.5, margin: 0.001 });
  assert.equal((await max1.classify('near stray')).emergency, true);
  assert.equal((await knn.classify('near stray')).emergency, false);
  assert.equal((await knn.classify('clear emergency')).emergency, true);
});

test('A4 fixture, rules only with the judge down: no worse than measured (>= 20/62 caught, 0/43 false); no exemplar is a fixture line', async () => {
  const n = t => t.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z ]/g, '').trim();
  const ex = new Set([...EMERGENCY_EXEMPLARS, ...BENIGN_EXEMPLARS].map(n));
  assert.deepEqual(mine.filter(r => ex.has(n(r.text))).map(r => r.text), []);
  setClinicalJudge(async () => null); setEmergencyEmbedder(false);
  try {
    let hit = 0, fa = 0;
    for (const r of mine) { const got = (await checkInboundWithJudge(r.text, { timeoutMs: 300 })).emergency; if (r.emergency && got) hit++; if (!r.emergency && got) fa++; }
    assert.ok(hit >= 20 && fa === 0, JSON.stringify({ hit, fa }));
  } finally { setClinicalJudge(null); setEmergencyEmbedder(null); }
});

test('live: nomic-embed-text k-NN on the A4 fixture and blind1, judge down (CHANDRA_EMBED_LIVE=1 and Ollama up)', { skip: process.env.CHANDRA_EMBED_LIVE !== '1' }, async () => {
  const blind1 = readFileSync(new URL('./fixtures/clinical-r8-blind.jsonl', import.meta.url), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(r => r.set === 'blind1');
  setClinicalJudge(async () => null); setEmergencyEmbedder(createEmergencyEmbedder({ timeoutMs: 20_000 }));
  try {
    for (const [set, minHit, maxFa] of [[mine, 60, 1], [blind1, 55, 1]]) {
      let hit = 0, fa = 0;
      for (const r of set) { const got = (await checkInboundWithJudge(r.text, { timeoutMs: 300 })).emergency; if (r.emergency && got) hit++; if (!r.emergency && got) fa++; }
      assert.ok(hit >= minHit && fa <= maxFa, JSON.stringify({ hit, fa }));
    }
  } finally { setClinicalJudge(null); setEmergencyEmbedder(null); }
});
