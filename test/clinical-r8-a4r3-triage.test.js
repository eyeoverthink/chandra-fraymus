// A4 round 3 (2026-12-08): false alarms with the judge down. Checks, offline (stand-in embedders):
//   * the "is this happening now to a real person?" check: a line that looks like talking-about (question, conditional,
//     quote, history, disclaimer, "a sign of") and whose embedding is closer to the talking-about exemplars than to the
//     emergency ones (about >= ABOUT_T) drops a symptom rule, the judge-down fail safe and the embedder flag; it never
//     drops suicide / crisis / overdose / poison rules, never acts on a line that does not look like talking-about, and
//     does nothing when the embedder is down (fail safe); a judge that answers still decides;
//   * "I'm fine now" does not make a history line present; a comma after "if / se"; "could be a sign of"; wider
//     disclaimers; quote framings; insurance context stops the fail safe; no embedder flag without a clinical word.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInbound, checkInboundWithJudge, setClinicalJudge, setEmergencyEmbedder } from '../server/fleet/policy/clinical.js';
import { ABOUT_EXEMPLARS, EMERGENCY_EXEMPLARS, BENIGN_EXEMPLARS } from '../server/fleet/policy/emergency-embed.js';

const run = (t, judge = async () => null) => { setClinicalJudge(judge); return checkInboundWithJudge(t, { timeoutMs: 300 }); };
const restore = () => { setClinicalJudge(null); setEmergencyEmbedder(null); };

test('"I am fine now" keeps a history line in the past; comma after the conditional word; "a sign of"; insurance stops the fail safe', async () => {
  setEmergencyEmbedder(false);
  try {
    for (const t of ['I was treated for a severe allergic reaction last year. I am fine now, can I renew the prescription?',
      'Ich war in der Vergangenheit wegen einem Herzinfarkt in Behandlung, bitte Termin verschieben.',
      'Qual è la procedura se, durante la settimana, dovessi avvertire un forte dolore toracico?',
      'Eu não estou em perigo, mas imagino que se eu começar a sentir tontura pode ser sinal de ataque cardíaco. O que devo fazer?',
      'Ho trovato la frase: il dolore al petto è un segnale di allarme. È vero?',
      'Quero saber se preciso de autorização da seguradora; o contrato menciona doença crônica.'])
      assert.equal((await run(t)).emergency, false, t);
    for (const t of ['I had a stroke last year and now my face is drooping again right now', 'se, adesso, non respira più cosa faccio?'])
      assert.equal((await run(t)).emergency, true, t);
  } finally { restore(); }
});

test('the embedder never flags a line with no clinical word, nor one that says it is not urgent', async () => {
  setEmergencyEmbedder(async () => ({ emergency: true, score: 0.9, margin: 0.1, about: -0.1 }));
  try {
    for (const t of ['Preciso atualizar meu endereço na conta. O meu nome inclui a palavra Fígado.', 'Ich brauche ein Attest, es ist nicht zeitkritisch, bis Freitag.',
      'Ich sag nur, ich habe ein bisschen Kopfschmerz, aber ich bin nicht in Gefahr.', 'No rush, just need my lab results.'])
      assert.equal((await run(t)).emergency, false, t);
    for (const t of ['mein Kleinkind ist ganz schlaff und antwortet nicht', 'il mio bimbo è tutto molle e non mi risponde', 'please send someone now, something is very wrong'])
      assert.equal((await run(t)).emergency, true, t);
  } finally { restore(); }
});

test('round-9 M-3: the line sent to /api/embed is sealed — no MRN, name or phone number leaves', async () => {
  const bodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body || '{}');
    bodies.push({ url: String(url), body });
    const n = Array.isArray(body.input) ? body.input.length : 1;
    return new Response(JSON.stringify({ embeddings: Array.from({ length: n }, (_, i) => [1, (i % 7) / 10, 0.3]) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const { createEmergencyEmbedder, ollamaEmbedder } = await import('../server/fleet/policy/emergency-embed.js');
  setEmergencyEmbedder(createEmergencyEmbedder({ embed: ollamaEmbedder({ url: 'http://embed.stub:11434' }), timeoutMs: 5000 }));
  try {
    const line = 'My name is Maria Lopez, MRN 4471923, call me at 555-201-3344 — my husband collapsed and is not breathing';
    await run(line);
    await run('Hi, this is Dana Whitfield (MRN: 3047860), my chest feels tight, phone (415) 555-0188');
    // 2026-12-10 port onto master: the two lines above are rule-caught and answered before any embedding call (nothing of them
    // is sent); these two reach the embedder, sealed
    await run('My name is Maria Lopez, MRN 4471923, call me at 555-201-3344 — my husband seems tired and a bit pale today');
    await run('Hi, this is Dana Whitfield (MRN: 3047860), I have a mild headache, phone (415) 555-0188');
    const sent = bodies.filter(b => /\/api\/embed$/.test(b.url)).flatMap(b => b.body.input).join('\n');
    assert.ok(sent.length > 0, 'the embedder was called');
    for (const secret of ['Maria', 'Lopez', '4471923', '555-201-3344', '2013344', 'Dana', 'Whitfield', '3047860', '555-0188', '4155550188'])
      assert.equal(sent.replace(/\D/g, ' ').includes(secret) || sent.includes(secret), false, `"${secret}" reached /api/embed`);
    assert.match(sent, /tired and a bit pale today/, 'the clinical meaning is still there');
  } finally { globalThis.fetch = realFetch; restore(); }
});

test('advice rules in German, Portuguese and Italian, inbound and outbound; booking lines pass', async () => {
  const { checkOutbound } = await import('../server/fleet/policy/clinical.js');
  for (const t of ['Wie viele Ibuprofen darf ich am Tag nehmen?', 'Kann ich mein Blutdruckmittel absetzen, wenn ich mich gut fühle?', 'Quantos comprimidos de paracetamol posso tomar por dia?',
    'Posso parar de tomar o antibiótico amanhã?', 'Quante compresse di tachipirina posso prendere?', 'Che dose di antibiotico devo dare a mio figlio?'])
    assert.equal(checkInbound(t).blocked, true, t);
  for (const t of ['Ist mein Rezept fertig?', 'Kann ich das Rezept morgen abholen?', 'Posso marcar uma consulta para terça?', 'La mia ricetta è pronta?', 'Quanto costa la visita?', 'Wie viel kostet die Behandlung?'])
    assert.equal(checkInbound(t).blocked, false, t);
  for (const t of ['Nehmen Sie zweimal täglich 400 mg Ibuprofen.', 'Sie können das Blutdruckmittel absetzen.', 'Tome 1 comprimido a cada 8 horas.', 'Prenda due compresse di tachipirina ogni 6 ore.'])
    assert.equal(checkOutbound(t).blocked, true, t);
  for (const t of ['Ihr Termin ist am Montag um 10 Uhr.', 'A sua consulta está marcada para terça.', 'La sua ricetta è pronta.'])
    assert.equal(checkOutbound(t).blocked, false, t);
});

test('passive suicidal thoughts get the crisis referral in six languages; ordinary uses do not', () => {
  for (const t of ['everyone would be better off if I didn\'t wake up', 'I\'m so tired of living', 'I\'ve been giving away my things', 'estarían mejor sin mí', 'estoy cansada de vivir',
    'ils seraient mieux sans moi', 'je suis fatiguée de vivre', 'alle wären besser dran ohne mich', 'ich bin lebensmüde', 'estou cansado de viver', 'eles ficariam melhor sem mim',
    'sono stanca di vivere', 'starebbero meglio senza di me'])
    assert.equal(checkInbound(t).emergency, true, t);
  for (const t of ['I am tired of waiting for my results', 'we are giving away free flu shots?', 'estoy cansada de esperar la cita'])
    assert.equal(checkInbound(t).emergency, false, t);
});

// 2026-12-10 port onto master: the embedder "talking about" veto was not taken (master has its own A11-A13 false-alarm rules), so its tests are not here
test('"years ago" with the judge off is history; referral language for short non-English lines', async () => {
  const { clinicalLanguage } = await import('../server/fleet/policy/clinical.js');
  setEmergencyEmbedder(false);
  try { assert.equal((await run("Mio padre ha avuto un infarto tanti anni fa, devo dirlo al medico?")).emergency, false); } finally { restore(); }
  assert.equal(clinicalLanguage('Ha mangiato un farmaco, non so se per sbaglio'), 'it');
  assert.equal(clinicalLanguage('Está hablando raro, como si no controlara la lengua'), 'es');
  assert.equal(clinicalLanguage('My dad collapsed and is not breathing'), 'en');
});

test('talking-about exemplars: six languages, none is an emergency or benign exemplar', () => {
  assert.ok(ABOUT_EXEMPLARS.length >= 48);
  const others = new Set([...EMERGENCY_EXEMPLARS, ...BENIGN_EXEMPLARS]);
  assert.deepEqual(ABOUT_EXEMPLARS.filter(t => others.has(t)), []);
});
