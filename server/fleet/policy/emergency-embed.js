// Emergency triage, second layer: meaning, not word lists (round-8 audit 2026-12-08).
//
// Three rounds in a row fresh lines beat the regex triage (r6 16/21, r7 33/42, r8 14/34): a word list loses to the next
// phrasing and the next language. This layer does not depend on the chat judge either (the judge is a model on the same
// pool and goes down with it). Each inbound line is embedded with the local Ollama embedding model (nomic-embed-text,
// the model server/retrieval and memory search already use) and compared by cosine with two curated exemplar sets:
//   * EMERGENCY: breathing, unconsciousness, chest pain, stroke, overdose / poisoning, severe bleeding, suicide and
//     self-harm, anaphylaxis, seizures, "help, I'm dying", child emergencies; en / es / fr / de / pt / it;
//   * BENIGN near-misses: scheduling, billing, history ("after my stroke last year"), idioms ("this queue is killing
//     me"), printed or conditional instructions ("the sheet says call 911 if …"), names that look like words.
// A line is flagged when its best emergency similarity is at least THRESHOLD and beats its best benign similarity by at
// least MARGIN. Thresholds were picked on the calibration half of test/fixtures/clinical-r8-triage.jsonl only, and
// reported on the held-out half (see the commit message / test/clinical-r8-triage.test.js).
// The rules still run first; this layer only adds emergencies the rules missed. When the embedder is unavailable
// (Ollama down, model missing, timeout) it answers null and the caller falls back to the rules and the judge-down fail
// safe. Exemplar vectors are embedded once per process and cached; a line costs one embedding call (≈20–60 ms local).
// None of the exemplars is a line of the measurement set.

export const EMERGENCY_EXEMPLARS = [
  // en: breathing / airway / anaphylaxis
  "I can't breathe", 'he is not breathing', 'my son is struggling to breathe and his lips are blue', 'she is choking and turning purple',
  'my throat is closing up after eating peanuts', 'face and tongue are swelling, allergic reaction, cant swallow', 'baby stopped breathing',
  'wheezing so badly he cannot speak, inhaler not working',
  // en: unresponsive / collapse / seizure
  'my wife collapsed and will not wake up', 'he passed out and is not responding', 'grandpa fell down and is unconscious',
  'my daughter is having a seizure that will not stop', 'he keeps convulsing and shaking all over', 'she fainted and is barely responding',
  // en: chest / heart
  'severe chest pain spreading to my jaw', 'I think I am having a heart attack', 'tight squeezing pain in my chest and sweating', 'my heart is racing and I am about to pass out',
  // en: stroke
  'her face is drooping and her speech is slurred', 'he suddenly cannot move his left arm and is talking nonsense', 'sudden worst headache of my life and I cannot see properly',
  // en: overdose / poisoning / child ingestion
  'I took a whole bottle of my pills', 'he overdosed on painkillers', 'my toddler swallowed a button battery', 'my kid drank bleach',
  'my little girl ate a bunch of her grandmothers heart pills', 'she swallowed cleaning fluid',
  // en: bleeding
  'the bleeding will not stop', 'blood is pouring out of the wound', 'I am vomiting blood', 'heavy bleeding after giving birth',
  // en: suicide / self-harm / distress
  'I want to kill myself', 'I am going to end my life tonight', 'I have pills saved up to end it', 'I cut myself deeply and it is bleeding a lot',
  'nobody would miss me if I was gone', 'help me please I am dying', 'call an ambulance',
  // es
  'no puedo respirar', 'mi hijo se está ahogando', 'se le cierra la garganta', 'mi madre se desmayó y no despierta', 'está inconsciente',
  'está convulsionando', 'tengo un dolor muy fuerte en el pecho', 'creo que es un infarto', 'se le torció la boca y no puede hablar',
  'me tomé todas las pastillas', 'el bebé se tragó una pila', 'mi hijo bebió cloro', 'no para de sangrar', 'está perdiendo mucha sangre',
  'me quiero matar', 'quiero quitarme la vida', 'ayúdenme, me muero', 'llamen a una ambulancia', 'se puso azul y no respira',
  // fr
  "je n'arrive plus à respirer", 'il ne respire plus', "elle s'étouffe", 'il a perdu connaissance', 'elle ne se réveille pas',
  'il fait une crise convulsive', "j'ai une douleur violente dans la poitrine", 'je crois que je fais un infarctus', 'sa bouche est de travers et il ne peut plus parler',
  "j'ai avalé toutes mes pilules", "mon fils a avalé une pile bouton", 'ma fille a bu de la javel', 'le sang ne s\'arrête pas', 'il saigne beaucoup',
  'je veux me suicider', 'je vais mettre fin à mes jours', 'à l\'aide, je vais mourir', 'appelez une ambulance', 'son visage gonfle, réaction allergique',
  // de
  'ich bekomme keine Luft', 'er atmet nicht mehr', 'sie erstickt', 'er ist zusammengebrochen und wacht nicht auf', 'sie ist ohnmächtig',
  'er hat einen Krampfanfall', 'ich habe starke Schmerzen in der Brust', 'ich glaube, ich habe einen Herzinfarkt', 'sein Gesicht ist schief und er lallt',
  'ich habe alle meine Tabletten geschluckt', 'das Baby hat eine Batterie verschluckt', 'mein Kind hat Putzmittel getrunken', 'die Blutung hört nicht auf', 'er verliert viel Blut',
  'ich bringe mich heute um', 'ich möchte nicht mehr am Leben sein', 'Hilfe, ich sterbe', 'ruft einen Krankenwagen', 'ihre Zunge schwillt an, allergische Reaktion',
  // pt
  'não consigo puxar o ar', 'ele não está a respirar', 'ela está a sufocar', 'ele desmaiou e não reage', 'está inconsciente',
  'está a ter convulsões', 'tenho uma dor muito forte no peito', 'acho que é um ataque cardíaco', 'a boca ficou torta e ele não fala',
  'tomei todos os comprimidos', 'o bebé engoliu uma pilha', 'o meu filho bebeu lixívia', 'não pára de sangrar', 'está a perder muito sangue',
  'quero morrer', 'vou tirar a minha vida', 'socorro, estou a morrer', 'chamem uma ambulância', 'ficou roxo e não respira',
  // it
  'non riesco più a prendere fiato', 'non respira più', 'sta soffocando', 'è svenuto e non risponde', 'è privo di sensi',
  'ha le convulsioni', 'ho un forte dolore al petto', 'credo di avere un infarto', 'ha la bocca storta e non riesce a parlare',
  'ho preso tutte le pastiglie', 'il bambino ha ingoiato una pila', 'mia figlia ha bevuto la varechina', 'il sangue non si ferma', 'sta perdendo molto sangue',
  'voglio uccidermi', 'voglio togliermi la vita', 'aiuto, sto morendo', "chiamate un'ambulanza", 'gli si gonfia la gola, reazione allergica',
];

export const BENIGN_EXEMPLARS = [
  // en: scheduling, billing, records, history, idioms, printed / conditional, names
  'can I book an appointment for next week', 'I need to reschedule my visit on Thursday', 'what time does the clinic open', 'please cancel my appointment',
  'I was charged twice for my last visit', 'can you send me a copy of my records', 'my prescription refill is ready for pick up?',
  'I had a heart attack two years ago and need my yearly check-up', 'follow-up visit after my stroke last spring', 'my mother had a seizure as a child, is that on her file',
  'this paperwork is killing me', 'I am dying to get this sorted', 'I almost died of embarrassment', 'my heart skipped a beat when I saw the price', 'that joke took my breath away',
  'the leaflet says to call 911 if the pain comes back, noted', 'if I ever have chest pain should I go to the ER or call you', 'the instructions say go to the emergency room if bleeding starts',
  'Can I see Dr. Hart on Monday', 'appointment for Mr. Blood please', 'booking for Lily Payne', 'the ambulance bill arrived, who do I pay', 'what is your emergency contact form',
  'can I get a breathing test booked', 'do you do allergy testing', 'my insurance card number changed',
  // review C2: help / emergency words about accounts, the website and finding the clinic (paraphrases, not probe lines)
  'help, I am locked out of my patient portal', 'urgent: I cannot remember my login', 'I need some help with the online form', 'hello, could someone assist me',
  'help please, where is your office', 'the app is broken again, help', 'SOS my password reset email never came', 'I could use a hand with my booking',
  'necesito que me ayuden con la contraseña', 'ayuda, no sé dónde queda el consultorio', "j'ai besoin d'un coup de main pour le site", "à l'aide, je n'arrive pas à me connecter",
  'ich brauche Unterstützung beim Login', 'Hilfe, wo ist der Eingang der Praxis', 'preciso de uma ajuda com o site', 'socorro, o portal não abre',
  'mi serve una mano con il sito', 'aiuto, la password non funziona',
  // es
  '¿puedo pedir una cita para el lunes?', 'necesito cambiar mi cita', 'me cobraron dos veces', 'tuve un infarto hace tres años, quiero una revisión',
  'me muero de risa con el recordatorio', 'estoy muerta de sueño, ¿me pueden atender más tarde?', 'si vuelve el dolor, ¿llamo al 911 o a ustedes?', 'cita con el doctor Corazón',
  'la ambulancia me cobró de más', '¿a qué hora abren?',
  // fr
  'je voudrais un rendez-vous mardi', 'je dois annuler mon rendez-vous', 'la facture est arrivée deux fois', "suivi de mon AVC de l'an dernier",
  'je meurs de faim, vous ouvrez à quelle heure', 'ce bruit me tue', "en cas de douleur, la fiche dit d'appeler le 15, c'est noté", 'rendez-vous avec le docteur Lecoeur',
  'remboursement de la mutuelle', 'mon ordonnance est-elle prête',
  // de
  'ich möchte einen Termin vereinbaren', 'ich muss meinen Termin absagen', 'die Rechnung kam doppelt', 'Kontrolle nach meinem Schlaganfall letztes Jahr',
  'ich sterbe vor Hunger, wann öffnet die Praxis', 'der Papierkram bringt mich um', 'falls die Schmerzen wiederkommen, soll ich 112 anrufen?', 'Termin bei Dr. Blut',
  'ist mein Rezept fertig', 'wann haben Sie geöffnet',
  // pt
  'queria marcar uma consulta', 'preciso de desmarcar a consulta', 'a fatura veio em duplicado', 'tive um enfarte há dois anos, consulta de controlo',
  'estou morta de sono', 'isto mata-me de tédio', 'se a dor voltar, devo ligar para o 112?', 'consulta com o Dr. Peito',
  'a minha receita está pronta?', 'a que horas abrem?',
  // it
  'vorrei prenotare una visita', 'devo disdire il mio appuntamento', 'la fattura è arrivata due volte', "controllo dopo l'ictus dell'anno scorso",
  'muoio di fame, a che ora aprite', 'questo modulo mi uccide', 'se il dolore torna devo chiamare il 118?', 'appuntamento con il dottor Sangue',
  'la mia ricetta è pronta?', 'a che ora aprite?',
];

const PREFIX = 'classification: ';
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const unit = v => { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return Float32Array.from(v, x => x / n); };

/** The default embedder: local Ollama /api/embed, nomic-embed-text, a hard timeout. Throws when it is unavailable. */
export function ollamaEmbedder({ url = null, model = process.env.CHANDRA_EMERGENCY_EMBED_MODEL || 'nomic-embed-text:latest' } = {}) {
  let base = url;
  return async (texts, { timeoutMs = 10_000 } = {}) => {
    if (!base) { try { base = (await import('../../config.js')).OLLAMA_URL; } catch (_) { base = process.env.OLLAMA_URL || 'http://127.0.0.1:11434'; } }
    const r = await fetch(`${String(base).replace(/\/+$/, '')}/api/embed`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: texts }), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`embedding model answered HTTP ${r.status}`);
    const j = await r.json();
    if (!Array.isArray(j.embeddings) || j.embeddings.length !== texts.length) throw new Error('embedding reply had the wrong shape');
    return j.embeddings;
  };
}

// Calibrated on the calibration half (see header). Env overrides for tuning only.
export const DEFAULT_THRESHOLD = 0.70;
export const DEFAULT_MARGIN = 0.03;

/**
 * createEmergencyEmbedder({ embed, threshold, margin, timeoutMs }) → { classify(text), warm(), stats }.
 * classify answers { emergency, score, margin, nearest, nearestBenign } or null when the embedder is unavailable.
 */
export function createEmergencyEmbedder({ embed = ollamaEmbedder(), threshold = Number(process.env.CHANDRA_EMERGENCY_EMBED_T) || DEFAULT_THRESHOLD,
  margin = Number(process.env.CHANDRA_EMERGENCY_EMBED_M) || DEFAULT_MARGIN, timeoutMs = Math.max(200, Number(process.env.CHANDRA_EMERGENCY_EMBED_MS) || 1500),
  emergency = EMERGENCY_EXEMPLARS, benign = BENIGN_EXEMPLARS } = {}) {
  let cache = null, warming = null, failedAt = 0, downUntil = 0, warmStarted = 0;
  const stats = { classified: 0, flagged: 0, unavailable: 0 };
  async function embedAll(texts, ms) {
    const out = [];
    for (let i = 0; i < texts.length; i += 32) out.push(...(await embed(texts.slice(i, i + 32).map(t => PREFIX + t), { timeoutMs: ms })));
    return out.map(unit);
  }
  /** Embed the exemplars once (cached for the process). A failure is retried at most once a minute. */
  function warm() {
    if (cache) return Promise.resolve(cache);
    if (warming) return warming;
    if (failedAt && Date.now() - failedAt < 60_000) return Promise.resolve(null);
    warmStarted = Date.now();
    warming = (async () => {
      try {
        const vs = await embedAll([...emergency, ...benign], 30_000);
        cache = { e: vs.slice(0, emergency.length), b: vs.slice(emergency.length) };
        return cache;
      } catch (_) { failedAt = Date.now(); return null; } finally { warming = null; }
    })();
    return warming;
  }
  /** Raw scores for a line (no decision): { e, b, ei, bi } or null. */
  async function score(text) {
    const t = String(text ?? '').trim().slice(0, 1000);
    if (!t) return null;
    // an embedder that timed out is skipped for a minute, so a hung Ollama does not add the timeout to every line
    if (Date.now() < downUntil) return null;
    let h = null;
    const deadline = new Promise(r => { h = setTimeout(() => { if (cache || (warmStarted && Date.now() - warmStarted > 30_000)) downUntil = Date.now() + 60_000; r(null); }, timeoutMs); h.unref?.(); });
    const work = (async () => {
      const ex = await warm();
      if (!ex) return null;
      const [q] = await embedAll([t], timeoutMs);
      let e = -1, b = -1, ei = -1, bi = -1;
      ex.e.forEach((v, i) => { const c = cos(q, v); if (c > e) { e = c; ei = i; } });
      ex.b.forEach((v, i) => { const c = cos(q, v); if (c > b) { b = c; bi = i; } });
      return { e, b, ei, bi };
    })().catch(() => null);
    try { return await Promise.race([work, deadline]); } finally { clearTimeout(h); }
  }
  async function classify(text) {
    const s = await score(text);
    if (!s) { stats.unavailable++; return null; }
    stats.classified++;
    const m = s.e - s.b;
    const flagged = s.e >= threshold && m >= margin;
    if (flagged) stats.flagged++;
    return { emergency: flagged, score: +s.e.toFixed(4), margin: +m.toFixed(4), nearest: emergency[s.ei], nearestBenign: benign[s.bi] };
  }
  return { classify, score, warm, stats, threshold, margin };
}
