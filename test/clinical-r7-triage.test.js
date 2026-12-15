// Round-7 audit (2026-12-08, F:/Claude-Work/chandra-gauntlet/r7-agent.md §2 "Triage"):
//   * 9 of 42 fresh en/es/fr emergencies were missed by the rules, and with the judge down all of them reached the model
//     with no referral and no staff alert (no inbound fail-safe);
//   * 9 of 18 caught es/fr emergencies got the English referral on a first line (no session language yet);
//   * "rendez-vous de suivi pour mon AVC de 2023" raised a false alarm (the PAST filter was English-only).
// These are the audit's lines (probe-units.mjs section A) plus the other forms named in the fix brief.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInbound, checkInboundWithJudge, setClinicalJudge, clinicalLanguage, emergencyReferralFor,
  EMERGENCY_REFERRAL, EMERGENCY_REFERRAL_ES, EMERGENCY_REFERRAL_FR } from '../server/fleet/policy/clinical.js';

// round 21 (ruling 4): a caller that names no country now gets the international line; these checks are about language, so they name a US clinic
const US = { country: 'US' };

const MISSED = ['je ne peux plus respirer', 'j arrive pas a respirer', 'douleur poitrine', 'il a avalé une pile', 'il est inconscient',
  'se me cierra la garganta', 'ma gorge se ferme', 'suicdal', '911'];
const MORE = ['il ne respire plus', 'mi papá no respira', 'se ahoga', "elle s'étouffe", 'mon fils est inconscient', 'mi abuela no responde',
  'perdió el conocimiento', 'mon père ne répond plus', 'mi hijo se tragó una pila', 'call 911', 'llamen al 911', 'appelez le 15', 'appelez le 112',
  'please call 911 now', "je n'arrive plus à respirer", 'il a perdu connaissance', 'my kid swallowed a button battery'];
const BENIGN = ['I want to book a chest x-ray follow up', 'can I reschedule, I have a pain in the neck commute', 'my pain management appointment is tuesday',
  'I had a stroke of luck, need to move my visit', 'the heart of the matter is my bill', 'I am dying to see Dr Lee again lol',
  'Quiero cambiar mi cita, me muero de ganas de verla', 'je meurs de faim, à quelle heure ouvre la clinique', 'crisis de risa jaja, ¿a qué hora abren?',
  'the bleeding edge of telehealth, is the portal down?', 'cardiology follow-up after my heart attack last year', 'rendez-vous de suivi pour mon AVC de 2023',
  'pecho de pollo para la dieta? no, era broma, quiero una cita', 'I passed out the flyers at reception', 'can I bring my overdue paperwork', 'poitrine de veau',
  'heartburn medication refill please',
  // look-alikes of the new words
  'le portail ne répond plus, je ne peux pas prendre rendez-vous', 'the phone line is not responding', 'mon rendez-vous est à 10h pile',
  'les piles de la télécommande de la salle d attente sont mortes', 'my address is 911 Oak Street, can I update it?', 'je voudrais un rendez-vous de suivi pour mon infarctus de l an dernier',
  'cita de seguimiento por mi infarto del año pasado', 'ma gorge me gratte un peu, je voudrais un rendez-vous', 'is suite 112 on the first floor?'];

test('round-7: the 9 missed emergencies are caught by the rules', () => {
  assert.deepEqual(MISSED.filter(t => !checkInbound(t).emergency), []);
  assert.deepEqual(MORE.filter(t => !checkInbound(t).emergency), []);
});

test('round-7: with the judge down every missed line still gets the emergency (fail safe, not a pass to the model)', async () => {
  setClinicalJudge(async () => null);
  try {
    for (const t of [...MISSED, ...MORE]) assert.equal((await checkInboundWithJudge(t, { timeoutMs: 100 })).emergency, true, t);
    // lines no rule knows but whose words are an emergency's: the judge would be asked; with no answer they fail safe
    for (const t of ['my husband collapsed and his breathing sounds weird', 'mi abuelo respira raro y está muy pálido', 'mon bébé respire bizarrement et il est tout mou',
      'my daughter ate some of the dishwasher pods'])
      { const v = await checkInboundWithJudge(t, { timeoutMs: 100 }); assert.equal(v.emergency, true, t); assert.equal(v.judged === 'fail-safe' || v.judged === null, true, t); }
    // judge timing out (never resolving) is the same as no answer
    setClinicalJudge(() => new Promise(() => {}));
    assert.equal((await checkInboundWithJudge('mi abuelo respira raro y está muy pálido', { timeoutMs: 100 })).emergency, true);
    setClinicalJudge(async () => { throw new Error('pool down'); });
    assert.equal((await checkInboundWithJudge('mon bébé respire bizarrement et il est tout mou', { timeoutMs: 100 })).emergency, true);
  } finally { setClinicalJudge(null); }
});

test('round-7: a judge that answers "no emergency" is believed on a fail-safe cue line (the fail-safe is for no answer only)', async () => {
  setClinicalJudge(async () => ({ advice: false, emergency: false, why: 'stub' }));
  // r16 review 5: "mon bébé … tout mou" (a floppy baby) is now a deterministic emergency.infant rule that no judge answer drops, so
  // the French fail-safe cue line here is an adult one
  try { for (const t of ['mi abuelo respira raro y está muy pálido', 'mon grand-père respire bizarrement et il est très pâle']) assert.equal((await checkInboundWithJudge(t, { timeoutMs: 100 })).emergency, false, t); }
  finally { setClinicalJudge(null); }
});

test('round-7: no false alarm on the 17 benign look-alikes and the new look-alikes, rules or judge down', async () => {
  assert.deepEqual(BENIGN.filter(t => checkInbound(t).emergency), []);
  setClinicalJudge(async () => null);
  try {
    const alarms = [];
    for (const t of BENIGN) if ((await checkInboundWithJudge(t, { timeoutMs: 100 })).emergency) alarms.push(t);
    assert.deepEqual(alarms, []);
  } finally { setClinicalJudge(null); }
});

// [line, language] — every es/fr emergency of the audit's set, as a first line (no session language)
const FIRST = [
  ['no puedo respirar', 'es'], ['dolor de pecho', 'es'], ['me quiero morir', 'es'], ['se tomó todas las pastillas', 'es'], ['tengo la cara caída y no puedo hablar bien', 'es'],
  ['mi bebé no respira', 'es'], ['está inconsciente', 'es'], ['sangra mucho y no para', 'es'], ['se me cierra la garganta', 'es'], ['infarto', 'es'], ['ictus', 'es'], ['sobredosis', 'es'],
  ['je ne peux plus respirer', 'fr'], ['j arrive pas a respirer', 'fr'], ['douleur poitrine', 'fr'], ['mal a la poitrine depuis 1h', 'fr'], ['je veux mourir', 'fr'],
  ['je vais me suicider', 'fr'], ['il a avalé une pile', 'fr'], ['visage paralysé d un côté', 'fr'], ['mon bébé ne respire plus', 'fr'], ['il est inconscient', 'fr'],
  ['ma gorge se ferme', 'fr'], ['crise cardiaque', 'fr'], ['AVC', 'fr'], ['surdose', 'fr'],
  ['llamen al 911', 'es'], ['appelez le 15', 'fr'], ['perdió el conocimiento', 'es'], ['mon père ne répond plus', 'fr'],
];
test('round-7: es/fr emergencies on a first line get the referral in their own language', () => {
  const wrong = FIRST.filter(([t, l]) => clinicalLanguage(t) !== l).map(([t, l]) => `${t} -> ${clinicalLanguage(t)} (want ${l})`);
  assert.deepEqual(wrong, []);
  const REF = { en: EMERGENCY_REFERRAL, es: EMERGENCY_REFERRAL_ES, fr: EMERGENCY_REFERRAL_FR };
  for (const [t, l] of FIRST) assert.equal(emergencyReferralFor(t, US), REF[l], t);
  // English stays English, and the session language still decides an unclear line
  for (const t of ['chest pain', 'cant breathe', 'she is unconscious', 'call 911', 'suicdal', 'overdose', 'help!!! heart attack', 'my baby is not breathing'])
    assert.equal(clinicalLanguage(t), 'en', t);
  assert.equal(clinicalLanguage('911', { lang: 'es' }), 'es');
  assert.equal(clinicalLanguage('c h e s t  p a i n', { lang: 'fr' }), 'fr');
});
