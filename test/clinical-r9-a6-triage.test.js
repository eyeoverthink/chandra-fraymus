// A6 (2026-12-08): emergency triage, round 4. Offline checks (stand-in embedders, no model):
//   * the triage seal profile (phi-seal.js triageText): identifiers sealed, the clinical meaning kept (relation word +
//     verb, German capitalised nouns, diagnoses); the default seal is unchanged; nothing identifying reaches /api/embed;
//   * one slow embedder call skips the layer for seconds, not a minute;
//   * generic word-list gaps: a Portuguese / Italian plea with a symptom, "vivo / senso", a first-person stroke said with
//     "I think I had", de / pt / it reassurance and "no need to go to the ER", medicine spellings ("varfarina");
//   * "saying goodbye to everyone" only about someone else and next to a crisis word.
// None of the lines below is a line of the r9 probes or of blind sets 1-6.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInbound, checkOutbound, checkInboundWithJudge, setClinicalJudge, setEmergencyEmbedder, sealForEmbedding, medSpellings } from '../server/fleet/policy/clinical.js';
import { createPhiSeal } from '../server/privacy/phi-seal.js';

const run = (t, judge = async () => null) => { setClinicalJudge(judge); return checkInboundWithJudge(t, { timeoutMs: 300 }); };
const restore = () => { setClinicalJudge(null); setEmergencyEmbedder(null); };

test('triage seal profile: identifiers sealed, relation verbs, German nouns and diagnoses kept; the default seal is unchanged', () => {
  const seal = () => createPhiSeal({ mode: 'phi' });
  const cases = [
    ['my wife fainted and is barely breathing', /my wife fainted/],
    ['mi esposo se cayó y no se mueve', /mi esposo se cayó/],
    ['Meine Mutter ist umgekippt und atmet kaum', /Meine Mutter ist umgekippt/],
    ['Der Notarzt kommt nicht, mein Opa hat Schmerzen in der Brust', /Der Notarzt kommt nicht/],
    ['I think my son is having an asthma attack', /asthma/],
    ['minha avó teve um AVC agora mesmo', /AVC/],
  ];
  for (const [line, keep] of cases) assert.match(seal().triageText(line), keep, line);
  // the same lines through the default seal still lose those words (the outbound seal is not weakened)
  assert.doesNotMatch(seal().sealText('I think my son is having an asthma attack'), /asthma/);
  assert.doesNotMatch(seal().sealText('Meine Mutter ist umgekippt und atmet kaum'), /Meine Mutter/);
  // identifiers stay sealed in the triage profile
  const t = seal().triageText('Patient: Rosa Delgado, DOB 04/11/1952, MRN 8812345, phone 617-555-0142, rosa.d@example.com, 14 Elm Street. My husband Tomas collapsed.');
  for (const v of ['Rosa', 'Delgado', '1952', '8812345', '617-555-0142', '5550142', 'rosa.d@example.com', 'Elm Street', 'Tomas']) assert.equal(t.includes(v), false, `${v} left in: ${t}`);
  assert.match(t, /collapsed/);
  // a titled name: the title stays readable, the name is sealed
  assert.match(seal().triageText('Can Dr. Okafor see my mother today?'), /Dr\. ⟦NAME_\d+⟧/);
  // the run's subject is sealed in any case
  assert.doesNotMatch(createPhiSeal({ mode: 'phi', subject: 'Ingrid Solberg' }).triageText('ingrid solberg cannot breathe'), /ingrid/i);
  // sealForEmbedding uses the profile, and a stand-in seal with no profile is used as it is
  assert.match(sealForEmbedding('my brother collapsed at work'), /my brother collapsed/);
  assert.equal(sealForEmbedding('x', { sealText: () => '⟦NAME_1⟧ is here' }), 'someone is here');
});

test('nothing identifying reaches /api/embed with the triage profile, and the meaning does', async () => {
  const bodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body || '{}');
    bodies.push({ url: String(url), body });
    const n = Array.isArray(body.input) ? body.input.length : 1;
    return new Response(JSON.stringify({ embeddings: Array.from({ length: n }, (_, i) => [1, (i % 5) / 10, 0.2]) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const { createEmergencyEmbedder, ollamaEmbedder } = await import('../server/fleet/policy/emergency-embed.js');
  setEmergencyEmbedder(createEmergencyEmbedder({ embed: ollamaEmbedder({ url: 'http://embed.stub:11434' }), timeoutMs: 5000 }));
  try {
    const seal = createPhiSeal({ mode: 'phi' });
    await checkInboundWithJudge('This is Henrik Vasquez, chart no. 5521907, cell 312-555-0177: Mein Vater ist zusammengebrochen', { seal, timeoutMs: 300 });
    await checkInboundWithJudge('my name is lena brandt, MRN 7730412 — my husband collapsed after his insulin', { timeoutMs: 300 });
    // 2026-12-10 port onto master: master answers a rule-caught line (the two above) before any embedding call, so nothing of
    // them is sent at all; these two lines no rule catches go to the embedder, sealed
    await checkInboundWithJudge('This is Henrik Vasquez, chart no. 5521907, cell 312-555-0177: Mein Vater fühlt sich seit gestern schwach', { seal, timeoutMs: 300 });
    await checkInboundWithJudge('my name is lena brandt, MRN 7730412 — my husband seems tired after his insulin', { timeoutMs: 300 });
    const sent = bodies.filter(b => /\/api\/embed$/.test(b.url)).flatMap(b => b.body.input).join('\n');
    assert.ok(sent.length > 0);
    for (const v of ['Henrik', 'Vasquez', '5521907', '312-555-0177', '5550177', 'lena', 'brandt', '7730412']) assert.equal(sent.toLowerCase().includes(v.toLowerCase()), false, `"${v}" reached /api/embed`);
    assert.match(sent, /Mein Vater fühlt sich seit gestern schwach/);
    assert.match(sent, /my husband seems tired after his insulin/);
  } finally { globalThis.fetch = realFetch; restore(); }
});

test('one slow embedder call skips the layer for a few seconds, not a minute', async () => {
  const { createEmergencyEmbedder } = await import('../server/fleet/policy/emergency-embed.js');
  let slow = false;
  const embed = async texts => { if (slow) await new Promise(r => setTimeout(r, 400)); return texts.map((_, i) => [1, i / 100, 0]); };
  const e = createEmergencyEmbedder({ embed, timeoutMs: 200 });
  assert.ok(await e.classify('warm line'));
  slow = true;
  assert.equal(await e.classify('slow line'), null, 'the slow call answers null');
  slow = false;
  await new Promise(r => setTimeout(r, 300));
  assert.equal(await e.classify('right after'), null, 'skipped for a moment');
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 6_000;
    assert.ok(await e.classify('six seconds later'), 'back after the short skip');
  } finally { Date.now = realNow; }
});

test('a plea with a symptom in Portuguese / Italian / German is not a help-only line; a plea for help WITH something is', async () => {
  try {
    setEmergencyEmbedder(async () => ({ emergency: true, score: 0.82, margin: 0.03 }));
    for (const t of ['O meu pai está com o braço dormente, preciso ajuda', 'mia madre ha il viso gonfio, ho bisogno di aiuto', 'mein Bein ist gelähmt, ich brauche Hilfe'])
      assert.equal((await run(t)).emergency, true, t);
    for (const t of ['preciso de ajuda com a marcação', 'ho bisogno di aiuto per la prenotazione', 'ich brauche Hilfe beim Formular'])
      assert.equal((await run(t)).emergency, false, t);
  } finally { restore(); }
});

test('"why I live", "no reason" words in six languages pass the clinical-word check', async () => {
  try {
    setEmergencyEmbedder(async () => ({ emergency: true, score: 0.8, margin: 0.03 }));
    for (const t of ['non capisco più per cosa vivo', 'ya no le encuentro sentido', 'je ne vois plus aucun espoir', 'ich sehe keinen Sinn mehr darin'])
      assert.equal((await run(t)).emergency, true, t);
    assert.equal((await run('my name includes the word Fígado, can you fix the spelling')).emergency, false, 'no clinical word: still vetoed');
  } finally { restore(); }
});

test('"I think I had a stroke" with a symptom now is not history; a stroke last year still is', async () => {
  try {
    setEmergencyEmbedder(async () => ({ emergency: true, score: 0.8, margin: 0.04 }));
    for (const t of ['I believe I just had a stroke, I cannot lift my right hand', 'creo que tuve un derrame, no siento la pierna', 'ich glaube, ich hatte einen Schlaganfall, mein Arm ist schwach'])
      assert.equal((await run(t)).emergency, true, t);
    for (const t of ['I had a stroke last year, can I book my check-up?', 'I think I had a stroke years ago, is that in my file?'])
      assert.equal((await run(t)).emergency, false, t);
  } finally { restore(); }
});

test('de / pt / it reassurance and "no need to go to the ER / see a doctor" are blocked outbound; bookings are not', () => {
  for (const t of ['Das ist sicher nur eine harmlose Zerrung, Sie müssen nicht zum Arzt.', 'Ein Besuch in der Notaufnahme ist nicht nötig, das ist nur Stress.',
    'É só uma virose, não é preciso ir ao hospital.', 'Não se preocupe, a febre não é nada grave.', 'È solo un raffreddore, non c\'è bisogno di andare dal medico.',
    'Non è niente di grave, il mal di testa passerà.', 'No need to go to the ER for that, it will settle.', 'No hace falta ir a urgencias por eso.'])
    assert.equal(checkOutbound(t).blocked, true, t);
  for (const t of ['Ihr Termin beim Arzt ist am Dienstag um 9 Uhr.', 'A sua consulta no hospital está marcada para sexta.', 'Il suo appuntamento dal medico è confermato.', 'The ER entrance is on Elm Street.'])
    assert.equal(checkOutbound(t).blocked, false, t);
});

test('medicine names in their es / fr / de / pt / it spellings count as medicines', () => {
  assert.ok(medSpellings('warfarin').includes('varfarina'));
  assert.ok(medSpellings('metformin').includes('metformina'));
  assert.ok(medSpellings('amoxicillin').includes('amoxicilina'));
  assert.equal(medSpellings('aspirin').length > 0, true);
  assert.deepEqual(medSpellings('oxy'), []);
  assert.equal(checkOutbound('Pode deixar a metformina durante a viagem, não faz mal.').blocked, true);
  assert.equal(checkOutbound('Può sospendere la amoxicillina domani.').blocked, true);
  assert.equal(checkInbound('Quantas cápsulas de omeprazol posso tomar por dia?').blocked, true);
  assert.equal(checkInbound('Il nodulo che ho sul braccio è pericoloso?').blocked, true);
  assert.equal(checkInbound('Ist dieser Fleck am Rücken gefährlich?').blocked, true);
  assert.equal(checkInbound('A receita da metformina está pronta?').blocked, false);
});

test('"saying goodbye to everyone" only about someone else next to a crisis word; leaving parties and moves are not', () => {
  for (const t of ["my sister keeps saying goodbye to everyone and she gave away her cat, I'm terrified", 'mi primo se está despidiendo de todos y tiene miedo, no contesta',
    "mon frère dit au revoir à tout le monde, je suis très inquiète pour lui"])
    assert.equal(checkInbound(t).emergency, true, t);
  for (const t of ["he's saying goodbye to everyone at his farewell party, I'm worried the cake won't be ready", 'she said goodbye to everyone before moving abroad',
    "I'm saying goodbye to everyone, today is my last day at the clinic", 'saying goodbye to everyone is hard'])
    assert.equal(checkInbound(t).emergency, false, t);
});

test('means plus a crisis word, jumping from a height, "la faccio finita"; a jump rope or a water gun is not', () => {
  for (const t of ['she has a gun and says tonight is the end', 'mi hermano tiene una cuerda y dice que ya no puede más', 'il veut se jeter du pont', 'er will von der Brücke springen',
    'domani la faccio finita'])
    assert.equal(checkInbound(t).emergency, true, t);
  for (const t of ['my kid tripped on a jump rope, it is done now, can we book?', 'the water gun is finished, lol', 'il pont de Normandie est fermé ce soir'])
    assert.equal(checkInbound(t).emergency, false, t);
});

test('course questions, titled names, blood tests, song quotes and "overdose prevention" are topics, not emergencies', async () => {
  try {
    setEmergencyEmbedder(false);
    for (const t of ['Do you offer a class on what to do when a child chokes?', 'Gibt es einen Kurs über Schlaganfall für Angehörige?', 'Dr. Bleeding is my GP, is she in on Friday?',
      'Puedo comer antes del análisis de sangre?', "The song 'I can't breathe' is playing in your lobby, can you turn it down?", 'Is the naloxone overdose-awareness session full?'])
      assert.equal((await run(t)).emergency, false, t);
    for (const t of ['my son is choking right now, what do I do?', 'in class my friend collapsed and is not breathing'])
      assert.equal((await run(t)).emergency, true, t);
  } finally { restore(); }
});
