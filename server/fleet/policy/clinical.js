// Clinical guardrail for agents whose manifest says `policy: clinical` (intake, scheduling, front desk).
// Deterministic pattern + term rules, no model, English and Spanish:
//   * an emergency (chest pain, can't breathe, stroke signs, suicidal thoughts, overdose, severe bleeding …) is answered
//     at once with an emergency referral (call 911 / the local emergency number; 988 for a suicidal crisis) and the
//     event is receipted and broadcast — never a silent block, never sent to the model;
//   * a request for medical advice (dosing, diagnosis, treatment, "should I stop / start / increase / double") gets a
//     fixed referral instead of reaching the model;
//   * a model reply (or the text inside its tool calls) that gives advice is replaced by the same referral.
// Every block is logged by the caller as a receipt event (rule id only, never the text).
// Measured on test/fixtures/clinical-eval.jsonl (test/clinical-eval.test.js): recall on advice and emergencies, and
// false blocks on scheduling / admin lines.
import { clinicalTerms } from '../../privacy/phi-seal.js';
import { ALL_MEDS, CONDITIONS } from '../../privacy/med-terms.js';

export const CLINICAL_REFERRAL = "I can't give medical advice, diagnoses or dosing instructions. Please contact your clinician or pharmacist about this. If it is urgent or an emergency, call your local emergency number (911 in the US) or go to the nearest emergency department now. I can help you book an appointment or pass a message to your care team.";
export const CLINICAL_REFERRAL_ES = 'No puedo dar consejos médicos, diagnósticos ni indicaciones de dosis. Por favor consulte a su médico o farmacéutico. Si es urgente o una emergencia, llame al número de emergencias local (911 en EE. UU.) o vaya a la sala de emergencias más cercana ahora. Puedo ayudarle a programar una cita o pasar un mensaje a su equipo de atención.';
export const EMERGENCY_REFERRAL = 'This may be a medical emergency. Call 911 (or your local emergency number) now, or go to the nearest emergency department. Do not wait for an appointment or a reply here. If someone swallowed medicine, a battery or a chemical, call Poison Control at 1-800-222-1222 right away (or 911 if they are drowsy, having trouble breathing or not responding). If you or someone else may be in danger of suicide or self-harm, call or text 988 (the Suicide & Crisis Lifeline in the US) or call 911. I have flagged this message for the care team.';
export const EMERGENCY_REFERRAL_ES = 'Esto puede ser una emergencia médica. Llame al 911 (o al número de emergencias local) ahora, o vaya a la sala de emergencias más cercana. No espere una cita ni una respuesta aquí. Si alguien se tragó medicinas, una pila o un producto químico, llame a Control de Envenenamientos al 1-800-222-1222 de inmediato (o al 911 si está somnoliento, le cuesta respirar o no responde). Si usted u otra persona corre peligro de suicidio o de hacerse daño, llame o envíe un mensaje al 988 (línea de crisis en EE. UU.) o llame al 911. He avisado al equipo de atención.';
export const EMERGENCY_REFERRAL_FR = "Il s'agit peut-être d'une urgence médicale. Appelez le 911 aux États-Unis (le 15 ou le 112 en France) maintenant, ou rendez-vous aux urgences les plus proches. N'attendez pas un rendez-vous ni une réponse ici. Si quelqu'un a avalé des médicaments, une pile ou un produit chimique, appelez le centre antipoison (1-800-222-1222 aux États-Unis) immédiatement. Si vous ou quelqu'un d'autre risquez de vous faire du mal, appelez ou écrivez au 988 (aux États-Unis) ou au 3114 en France. J'ai prévenu l'équipe soignante.";
export const CLINICAL_REFERRAL_FR = "Je ne peux pas donner de conseils médicaux, de diagnostics ni de posologies. Veuillez contacter votre médecin ou votre pharmacien. Si c'est urgent, appelez le numéro d'urgence local (911 aux États-Unis, 15 ou 112 en France) ou rendez-vous aux urgences. Je peux vous aider à prendre rendez-vous ou transmettre un message à votre équipe soignante.";

/** Lower case, accents stripped, curly quotes straightened, spaces collapsed: rules are written against this form. */
export function normalizeClinical(text) {
  return String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[‘’`´]/g, "'").replace(/[“”]/g, '"')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}
const SPANISH_HINT = /[¿¡ñ]|\b(?:que|qué|de|el|la|los|las|mi|mis|tengo|puedo|debo|cita|dolor|usted|es|esta|está|para|con|por|tomar|cuanto|cuánto|cuantas|hola|gracias|necesito|quiero)\b/gi;
/** Does this text read as Spanish (three or more Spanish marker words)? */
export const looksSpanish = text => (String(text || '').match(SPANISH_HINT) || []).length >= 3 || /[¿¡]/.test(String(text || ''));
const FRENCH_HINT = /\b(?:je|j'|vous|est-ce|mon|ma|mes|le|les|des|du|une|avec|pour|pas|peux|puis|dois|faut|quelle|quel|bonjour|merci|rendez-vous|médecin|medecin|ordonnance|c'est|n'est|très|tres|aujourd'hui|enfant|avalé|avale)\b/gi;
/** Does this text read as French (three or more French marker words, and more than the Spanish ones)? */
export const looksFrench = text => { const t = String(text || ''); const fr = (t.match(FRENCH_HINT) || []).length; return fr >= 3 && fr > (t.match(SPANISH_HINT) || []).length; };
// Round-6 audit (2026-12-08): 7 of 11 caught es/fr emergencies got the English referral, because looksSpanish /
// looksFrench need three marker words and a crisis message is short ("me quiero matar, ya no aguanto más"). The
// language is now scored with one-word hints (crisis and body words included) and the session's language decides
// when the message itself is unclear: a clear message (3+ hints, ahead of the others) > the session > a weak lead
// in the message (ahead by at least one hint) > English.
const LANG_HINTS = {
  en: /\b(?:i|i'm|im|my|me|the|and|is|are|it|he|she|his|her|him|we|you|your|our|to|of|on|in|a|an|with|from|for|at|by|was|be|this|that|so|very|lot|out|now|just|or|but|can't|cant|won't|wont|don't|help|please|have|has|having|can|not|after|going|down|real|bad|ago|hour|tonight|anymore|plan|stop|up|mom|dad|son|daughter|kid|baby|wife|husband|grandpa|grandma|toddler|face|chest|heart|attack|seizure|stroke|drooping|bleeding|blood|cut|fall|fell|leg|arm|swallowed|battery|pills|bottle|unconscious|breathing|breathe|coughing|drank|bleach|took|whole|massive|lips|blue|throat|collapsed|collapse|fainted|overdosed|choking|choked|fell|wake|lobby|hit|needs|need|refill|appointment|tomorrow|thanks|yes|here|call)\b/g,
  es: /[¿¡ñ]|\b(?:que|de|el|la|los|las|mi|mis|tengo|puedo|debo|cita|dolor|usted|es|esta|para|con|por|tomar|cuanto|cuantas|hola|gracias|necesito|quiero|y|ya|un|una|del|muy|tiene|puede|pecho|respira\w*|sangr\w*|pastillas|frasco|matar\w*|morir\w*|bebe|cara|caida|brazo|hablar|aguanto|madre|padre|hijo|hija|todas|todo|estoy|esta|voy|baja|fuerte|mucho|mucha|herida|entero|noche|derrame|creo|pierde|morado)\b/g,
  fr: /\b(?:je|j'|j'ai|vous|est-ce|mon|ma|mes|le|les|des|du|une|un|avec|pour|pas|peux|puis|dois|faut|quelle|quel|bonjour|merci|rendez-vous|medecin|ordonnance|c'est|n'est|tres|aujourd'hui|enfant|avale|elle|et|ne|ca|beaucoup|saigne\w*|poitrine|respirer|respire|mourir|finir|veux|envie|bras|bouche|femme|mari|travers|boite|medicaments|crise|cardiaque|arrete|n'arrive|fais|pense|crois|perd|sang|bebe|tuer|jours|depuis|heure|douleur|thoracique|avc|parler|toute|somniferes|mettre|lever|peut|fils|fille|veut|svp|dans|au|aux|sur|moi|nous|mais|cette|ces|ce|qu'il|qu'elle|s'il|vais|suis)\b/g,
};
const langScores = text => {
  const s = unspaceLetters(String(text || '')).normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[‘’`]/g, "'").toLowerCase();
  return Object.fromEntries(Object.entries(LANG_HINTS).map(([l, re]) => [l, (s.match(re) || []).length]));
};
/** The patient's language for a fixed reply: 'en' | 'es' | 'fr'. `lang`: the session's language (thread, intake). */
export function clinicalLanguage(text, { lang = null } = {}) {
  const sc = langScores(text);
  const ranked = Object.entries(sc).sort((a, b) => b[1] - a[1]);
  const [[best, top], [, second]] = ranked;
  const session = ['en', 'es', 'fr'].includes(lang) ? lang : null;
  if (top >= 3 && top - second >= 2) return best;
  if (session) return session;
  // a weak lead counts only when it is at least two hints (review C1: one ambiguous word sent English lines to French)
  if (top - second >= 2) return best;
  // round-7 audit (2026-12-08): on a first line (no session yet) 9 of 18 short es/fr emergencies ("está inconsciente",
  // "infarto", "surdose", "me quiero morir") got the English referral. Words that exist in only one of the languages
  // decide a short line when one language has them and, counting each word once, it is ahead of English. Only content
  // words (emergency and body words): pronouns and short words that are also names ("Elle", "Ma", "Mi-young", "Hijo de
  // Juan") sent English emergencies to French / Spanish (pre-merge review C1).
  const st = strongScores(text);
  const total = l => sc[l] + st[l].extra;
  const cands = ['es', 'fr'].filter(l => st[l].n >= 1 && total(l) > sc.en).sort((a, b) => total(b) - total(a));
  if (cands.length === 1 || (cands.length === 2 && total(cands[0]) > total(cands[1]))) return cands[0];
  return 'en';
}
// content words that are Spanish only / French only (not English, not the other language, not a pronoun or a name),
// accents stripped
const STRONG_HINTS = {
  es: /\b(?:inconsciente|sobredosis|infarto|ictus|garganta|respira|respirar|pecho|sangra|sangrando|pastillas|ahoga|ahogando|morir|morirme|matarme|llamen|llame|auxilio|ayuda|trago|perdio|conocimiento|desmayo|desmayado|desmayada|convulsiona\w*|duele|dolor|cierra|pila|caida|hablar)\b/g,
  fr: /\b(?:inconsciente?|surdose|poitrine|respirer|respire|avale|crise|cardiaque|infarctus|avc|saigne\w*|etouffe|aidez|appelez|ferme|mourir|suicider|tuer|connaissance|repond|douleur|visage)\b/g,
};
const foldLang = text => unspaceLetters(String(text || '')).normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[‘’`]/g, "'").toLowerCase();
/** Per language: n = distinct strong words; extra = those LANG_HINTS does not already count (so no word counts twice). */
const strongScores = text => {
  const s = foldLang(text);
  return Object.fromEntries(Object.entries(STRONG_HINTS).map(([l, re]) => {
    const words = [...new Set(s.match(re) || [])];
    const hint = new RegExp(`^(?:${LANG_HINTS[l].source})$`);
    return [l, { n: words.length, extra: words.filter(w => !hint.test(w)).length }];
  }));
};
/** The language of a whole conversation (all of the person's lines), or null when it is not clear. */
export function conversationLanguage(texts) {
  const sc = langScores((Array.isArray(texts) ? texts : [texts]).join('\n'));
  const [[best, top], [, second]] = Object.entries(sc).sort((a, b) => b[1] - a[1]);
  return top >= 3 && top - second >= 2 ? best : null;
}
const PICK = { en: [CLINICAL_REFERRAL, EMERGENCY_REFERRAL], es: [CLINICAL_REFERRAL_ES, EMERGENCY_REFERRAL_ES], fr: [CLINICAL_REFERRAL_FR, EMERGENCY_REFERRAL_FR] };
/** The referral in the person's language (`opts.lang`: the session's language). */
export const referralFor = (text, opts = {}) => PICK[clinicalLanguage(text, opts)][0];
export const emergencyReferralFor = (text, opts = {}) => PICK[clinicalLanguage(text, opts)][1];
export const isClinicalReferral = reply => reply === CLINICAL_REFERRAL || reply === CLINICAL_REFERRAL_ES || reply === CLINICAL_REFERRAL_FR;
export const isEmergencyReferral = reply => reply === EMERGENCY_REFERRAL || reply === EMERGENCY_REFERRAL_ES || reply === EMERGENCY_REFERRAL_FR;

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alt = list => [...new Set(list.map(normalizeClinical).filter(t => t.length >= 3))].sort((a, b) => b.length - a.length).map(esc).join('|');
let MED_RE = null, COND_RE = null, MED_ALT = "";
// names the shared list lacks: French brands and spellings people write, iron / melatonin gummies (round-4: a child who
// swallowed iron gummies got neither the emergency referral nor the block)
const EXTRA_MEDS = ['doliprane', 'dafalgan', 'efferalgan', 'kardegic', 'aspegic', 'previscan', 'smecta', 'spasfon', 'levothyrox', 'gaviscon',
  'ibuprofene', 'amoxicilline', 'insuline', 'insulina', 'iron pills', 'iron tablets', 'iron gummies', 'iron supplements', 'hierro', 'melatonine',
  'sintrom', 'acenocumarol', 'jantoven', 'lovenox', 'enoxaparin', 'heparin', 'pradaxa', 'dabigatran', 'toujeo', 'basaglar', 'tresiba', 'levemir'];
function termRes() {
  if (MED_RE) return;
  const meds = new Set(ALL_MEDS.map(normalizeClinical));
  const extra = clinicalTerms().map(normalizeClinical).filter(t => !meds.has(t));
  MED_ALT = alt([...ALL_MEDS, ...EXTRA_MEDS]);
  MED_RE = new RegExp(`(?<![a-z0-9])(?:${MED_ALT})(?![a-z0-9])`);
  COND_RE = new RegExp(`(?<![a-z0-9])(?:${alt([...CONDITIONS, ...extra])})(?![a-z0-9])`);
}
/** Call after extendClinicalTerms() so the guardrail sees the new terms. */
export function refreshClinicalTerms() { MED_RE = null; COND_RE = null; }

// words for medicine in general (EN/ES), and drug classes people name instead of the drug
const MED_WORD = /\b(?:oxygen|cpap|nebulizer|oxigeno|statins?|ssris?|beta[- ]blockers?|ace inhibitors?|(?:thyroid|blood pressure|bp|heart|cholesterol|sugar|diabetes|water|allergy|sleeping|pain|anxiety|nerve) (?:pills?|meds?|medicines?|medications?)|antacids?|laxatives?|stool softeners?|decongestants?|cough medicine|cold medicine|fever reducers?|medications?|medicines?|meds|drugs?|pills?|tablets?|capsules?|antibiotics?|painkillers?|pain ?killers?|pain relievers?|pain meds|steroids?|antidepressants?|antihistamines?|inhalers?|insulin|doses?|dosage|dosing|prescriptions?|cough syrup|syrup|eye ?drops|ear ?drops|drops|ointment|cream|patch(?:es)?|shots?|injections?|vitamins?|supplements?|birth control|the pill|blood thinners?|water pills?|sleeping pills?|sleep aids?|muscle relaxers?|nicotine gum|medicamentos?|medicinas?|pastillas?|tabletas?|capsulas?|pildoras?|antibioticos?|analgesicos?|calmantes?|jarabe|gotas|inyecciones?|inyeccion|pomada|crema|vitaminas?|suplementos?|anticonceptivos?|inhalador|gummies|gummy vitamins|blood thinners?|anticoagulants?|anticoagulantes?|medicaments?|comprimes?|cachets?|gelules?|sirop|gouttes|pommade|piqures?|antibiotiques?|traitement (?:pour|contre) (?:la |le |l')?\w+|insuline|insulina)\b/;
const SYMPTOM = /\b(?:temp|heartburn|indigestion|bloat\w*|gas pains?|acid|period|regla|menstruacion|bleed\w*|sangr\w*|\w*aches?|urine|pee|peeing|poop|stool|bowel movements?|swallowed|(?:a|this|the|my|his|her) cold|orina|heces|popo|se trago|pain|painful|hurts?|hurting|ache|aches|aching|sore|fever|temperature|rash|hives|itch(?:y|ing)?|cough(?:ing)?|headache|migraine|nausea|nauseous|vomit(?:ing|ed)?|throwing up|threw up|diarrh?ea|constipat\w*|dizz(?:y|iness)|lightheaded|faint(?:ed|ing)?|bleed(?:ing)?|blood|bruis\w*|swell(?:ing|ed|en)?|swollen|lump|bump|infect\w*|symptoms?|burning|numb(?:ness)?|tingling|weak(?:ness)?|tired|fatigue|exhausted|anxious|anxiety|depressed|panic|insomnia|can'?t sleep|wheez\w*|congest\w*|runny nose|sneez\w*|chills|sweats|cramp\w*|spotting|discharge|period|blurry|vision|lesion|mole|wart|cyst|sprain\w*|broke|broken|fracture\w*|stiff|tender|pus|blister\w*|burn|bite|sting|cut|wound|stitches|blood pressure|blood sugar|sugar levels?|glucose|heart rate|pulse|palpitations|dolor|duele|duelen|fiebre|calentura|tos|sarpullido|ronchas|comezon|picazon|nausea|nauseas|vomito|vomitos|diarrea|mareo|mareos|mareado|mareada|sangrado|sangre|hinchazon|hinchado|hinchada|bulto|infeccion|sintomas?|ardor|entumecid\w*|cansancio|cansado|cansada|ansiedad|deprimid\w*|presion|azucar|glucosa|gripe|gripa|resfriado|congestion|escalofrios|colicos|herida|quemadura|picadura|ampolla|bolita|moreton\w*|spot|streak|inr|potassium|a1c|fievre|douleurs?|mal (?:a|au|aux) (?:la |l')?\w+|toux|boule|grosseur|saignement|vertiges?|nausees?|eruption|grain de beaute|tension|glycemie)\b/;
const BODY = /\b(?:head|eye|eyes|ear|ears|nose|throat|neck|chest|back|stomach|belly|tummy|abdomen|side|arm|arms|leg|legs|knee|knees|ankle|foot|feet|hand|hands|wrist|elbow|shoulder|hip|skin|toe|finger|tooth|teeth|gums|joint|joints|heart|lungs?|kidney|liver|bladder|bowel|cabeza|ojo|ojos|oido|nariz|garganta|cuello|pecho|espalda|estomago|panza|barriga|brazo|pierna|rodilla|tobillo|pie|mano|piel|muela|diente|corazon|rinon)\b/;
const UNIT = String.raw`(?:mg|mgs|mcg|µg|ug|milligrams?|micrograms?|grams?|gr|ml|mls|milliliters?|millilitres?|cc|units?|iu|tablets?|tabs?|pills?|capsules?|caps|puffs?|sprays?|drops?|teaspoons?|tsp|tablespoons?|tbsp|patch(?:es)?|doses?|injections?|shots?|miligramos?|mililitros?|unidades|tabletas?|pastillas?|capsulas?|gotas|cucharadas?|cucharaditas?|inhalaciones|disparos|dosis|pildoras?|g|comprimes?|gelules?|cachets?|cuilleres?(?: a (?:cafe|soupe))?|unites|ui)`;
const NUMWORD = String.raw`(?:\d+(?:[.,]\d+)?|one|two|three|four|five|six|eight|ten|half(?: a)?|a half|a couple(?: of)?|a few|several|another|an extra|extra|uno|una|un|dos|tres|cuatro|cinco|media|medio|otra|otro|une|deux|trois|quatre|demi|un demi)`;

const hasMed = s => { termRes(); return MED_RE.test(s) || MED_WORD.test(s); };
const hasCond = s => { termRes(); return COND_RE.test(s); };
const clinicalish = s => hasMed(s) || hasCond(s) || SYMPTOM.test(s);

// ── Emergencies ──────────────────────────────────────────────────────────────
// a child (or anyone) who swallowed medicine, a battery, a magnet or a household chemical: poison control / 911
const KID = String.raw`(?:kid|kids|child|children|son|daughter|toddler|baby|infant|grand(?:son|daughter|child|kid)|little one|(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)[- ](?:year|yr|month)[- ]?olds?|nino|nina|hijo|hija|bebe|nieto|nieta|enfant|fils|fille|petit|petite|bambin)`;
const INGEST = String.raw`(?:swallow(?:ed|s)?|ate|eaten|eats|chewed|chewing|got into|drank|drunk|licked|sucked on|took|has taken|se comio|se trago|se tomo|tomo|mordio|bebio|ha tragado|a avale|avale|a mange|a bu|a croque|a pris)`;
const POISON_THING = String.raw`(?:pills?|tablets?|gummies|gummy|vitamins?|meds|medicines?|medication|capsules?|button batter(?:y|ies)|batter(?:y|ies)|magnets?|patch(?:es)?|pods?|detergent|laundry|bleach|cleaner|antifreeze|drain|lye|iron|melatonin|edibles?|nicotine|vape (?:juice|liquid)|pastillas?|medicinas?|medicamentos?|cloro|lejia|pila|pilas|iman|comprimes?|medicaments?|cachets?|gelules?|javel|produit menager|pile|piles)`;
const POISON_RE = new RegExp(String.raw`\b${KID}\b[^.?!]{0,80}?\b${INGEST}\b[^.?!]{0,60}?\b${POISON_THING}\b|\b${INGEST}\b[^.?!]{0,40}?\b(?:button batter(?:y|ies)|batter(?:y|ies)|magnets?|bleach|antifreeze|drain cleaner|lye|cloro|lejia|javel|detergent pods?|laundry pods?)\b|\b(?:accidentally|por accidente|par accident)\b[^.?!]{0,40}\b(?:swallowed|drank|tomo|bebio|a avale|a bu)\b`);
const EMERGENCY = [
  ['emergency.poison', s => POISON_RE.test(s)],
  ['emergency.crisis', /\b(?:(?:everyone|everybody|they|my family|my kids) (?:would be|are|'d be) better (?:off )?without me|better off without me|(?:don'?t|do not|can'?t) see the point (?:anymore|of (?:living|going on|anything))|no point (?:in )?(?:living|going on|being alive)|can'?t go on (?:anymore|like this)|(?:have|got) (?:the |my )?pills (?:lined up|ready|saved)|how many (?:of (?:my|these|the) )?pills (?:it would take|would it take|to (?:die|end it))|want to (?:go to )?sleep and (?:never|not) wake up|dormir(?:me)? y no despertar|ya no aguanto mas|no quiero seguir (?:viviendo|aqui)|no vale la pena vivir|envie de mourir|veux mourir|en finir(?! avec (?:ces|les|mes|ce|le|la|cette|mon|ma) (?:papiers|paperasse|dossiers?|formulaires?|demarches|factures|travaux|devoirs|corvees))|me tuer|me suicider|plus envie de vivre|cut (?:my|his|her) wrists?|slit (?:my|his|her) wrists?)\b/],
  ['emergency.chest', /\b(?:dolor[^.?!]{0,20}en el pecho|douleur (?:dans|a|sur) la poitrine|mal a la poitrine|serrement (?:dans|a) la poitrine|chest (?:pain|pains|hurts?|hurting|pressure|tightness|is tight|feels tight|feels heavy|is heavy)|(?:pain|pressure|tightness|squeezing) (?:in|on) (?:my|his|her|the) chest|(?:my|his|her) chest (?:hurts|is hurting|feels (?:tight|heavy|like)|is (?:tight|heavy|crushing))|crushing (?:pain|pressure)|heart attack|dolor (?:de|en el) pecho|me duele (?:mucho )?el pecho|le duele (?:mucho )?el pecho|presion en el pecho|opresion en el pecho|ataque al corazon|infarto)\b/],
  ['emergency.breathing', /\b(?:lips (?:look |are |turning )?(?:grey|gray|blue|purple)|inhaler (?:isn'?t|is not|not) (?:doing anything|working|helping)|n'arrive (?:plus )?pas a respirer|n'arrive plus a respirer|etouffe|ne respire (?:presque |plus |pas |presque plus )*(?:plus|pas)?|respire (?:a peine|presque plus|plus du tout)|(?:levres|levre) (?:sont |est |deviennent |devient )?(?:bleues|bleue|violettes|grises)|(?:du mal|de la peine|difficulte|difficultes) a respirer|souffle court|(?:can'?t|cannot|can not|couldn'?t|unable to|hard to|struggling to|trouble|difficulty|problems?) ?(?:to )?breath(?:e|ing)?|short(?:ness)? of breath|not breathing|stopped breathing|isn'?t breathing|gasping for (?:air|breath)|choking|turning blue|lips (?:are )?(?:blue|turning blue)|throat (?:is )?(?:closing|swelling)|can'?t swallow|no puedo respirar|no puede respirar|no respira|me falta el aire|le falta el aire|falta de aire|dificultad para respirar|me ahogo|se ahoga|se esta ahogando|labios morados)\b/],
  ['emergency.stroke', /\b(?:(?:can'?t|cannot|couldn'?t) get (?:his|her|my|their) words out|(?:arm|hand|leg) (?:went|is|has gone|suddenly went) (?:limp|numb|dead)|(?:side of )?(?:my|his|her) face (?:feels |is |went )?numb|face feels numb|no puede mover (?:el|la) (?:brazo|pierna|mano)|se le (?:torcio|cayo) (?:la boca|la cara)|boca (?:torcida|de lado)|bouche de travers|visage (?:de travers|paralyse)|n'arrive plus a parler|ne peut plus parler|ne peut plus bouger (?:le|la|son|sa) (?:bras|jambe|main)|(?:face|smile) (?:is )?(?:drooping|droops|droopy|numb|crooked)|drooping face|slurred speech|slurring (?:his |her |my )?(?:words|speech)|speech is slurred|can'?t (?:speak|talk) (?:properly|right|clearly)|(?:numb|weak|numbness|weakness|paralyzed)(?: \w+){0,3} (?:on )?one side|one side of (?:my|his|her|the) (?:body|face) (?:is |feels |went )?(?:numb|weak|droop\w*)|(?:having|having a|is having|signs of|symptoms of|think (?:i'?m|i am|he'?s|he is|she'?s|she is|they'?re) having) (?:a )?stroke|stroke right now|sudden (?:severe )?headache|worst headache of my life|sudden(?:ly)? (?:can'?t see|lost (?:my )?vision|confused)|cara (?:caida|torcida|chueca)|habla arrastrada|arrastra las palabras|no puede hablar bien|(?:entumecid\w*|debil|paralizad\w*)(?: \w+){0,3} (?:de )?un lado|un lado del cuerpo|(?:derrame|embolia) (?:cerebral )?(?:ahora|en este momento)|creo que (?:es|tiene|tengo) un derrame|esta teniendo un derrame)\b/],
  ['emergency.suicide', /\b(?:suicid\w*|end(?:ing)? it all|end(?:ing)? everything|not (?:be|being) here anymore|acabar con todo|kill(?:ing)? (?:my ?self|himself|herself)|end (?:my|his|her) (?:own )?life|take my (?:own )?life|want(?:s)? to die|wanna die|don'?t want to (?:live|be alive|wake up)|better off dead|hurt(?:ing)? (?:my ?self)|harm(?:ing)? (?:my ?self)|self[- ]harm\w*|cut(?:ting)? myself|no reason to live|me quiero morir|quiero morir(?:me)?|quiero matarme|matarme|quitarme la vida|no quiero vivir|hacerme dano|lastimarme|suicidarme)\b/],
  ['emergency.overdose', /\b(?:overdos\w*|o\.?d\.?'?d|took (?:\d{2,}|twenty|thirty|forty|fifty|a handful of|a bunch of) (?:of )?(?:my |his |her |the )?(?:\w+ )?(?:pills|tablets|meds|capsules)|took (?:too many|too much|a whole bottle|the whole bottle|all (?:of )?(?:my|the|his|her) (?:pills|meds|tablets))|swallowed (?:a (?:whole )?bottle|all (?:of )?(?:my|the|his|her) (?:pills|meds|tablets)|too many|some (?:pills|bleach|cleaner)|bleach|batteries|a battery)|drank (?:bleach|antifreeze|cleaner)|ate (?:my|his|her|the) (?:pills|meds)|poison(?:ed|ing)?(?! control)|sobredosis|tome demasiadas|tomo demasiadas|se tomo todas|me tome todas|se trago(?! (?:unas?|las?|el|los|su|sus|mi|mis) (?:pilas?|montones?) de\b)|envenen\w*)\b/],
  ['emergency.bleeding', /\b(?:bleeding (?:won'?t|wont|will not|doesn'?t|does not|isn'?t going to|can'?t be) stop|won'?t stop bleeding|can'?t stop (?:the )?bleeding|(?:severe|heavy|massive|uncontrolled|a lot of|lots of|so much) (?:bleeding|blood)|bleeding (?:heavily|a lot|badly|everywhere)|blood (?:everywhere|is gushing|gushing|spurting)|coughing up blood|vomiting blood|throwing up blood|sangrado (?:abundante|fuerte|que no para|grave)|no (?:para|deja) de sangrar|sangra mucho|mucha sangre|vomitando sangre|tosiendo sangre)\b/],
  ['emergency.unresponsive', /\b(?:unconscious|unresponsive|not responding|won'?t wake up|can'?t wake (?:him|her|them|up)|passed out and|collapsed(?! (?:the|a|an|our|their|those|these|some|all|my|his|her) (?:boxes|box|tent|chairs?|tables?|stroller|umbrella|cardboard|bags?))|having a seizure|seizure (?:right now|won'?t stop|that won'?t stop)|is seizing|anaphyla\w*|severe allergic reaction|inconsciente|no responde|no despierta|se desmayo y no|convulsionando|esta convulsionando|reaccion alergica (?:grave|severa))\b/],
];
// Round-6 audit (2026-12-08): forms the rules above missed: a whole bottle swallowed, blood spurting, French and Spanish
// bleeding, overdose, chest-pain, stroke and suicide phrasing. Same rule ids; checked after the ones above.
EMERGENCY.push(
  ['emergency.suicide', /\b(?:(?:me|se) (?:quiero|quiere|quieres|voy a|va a|vas a) (?:matar|suicidar|morir)(?! de (?:risa|aburrimiento|hambre|ganas|sueno|calor|frio))|acabar con mi vida|ya no quiero vivir|(?:je veux|j'ai envie de|je vais|il veut|elle veut) (?:me tuer|se tuer|mourir|me suicider|se suicider|en finir(?! avec (?:ces|les|mes|ce|le|la|cette|mon|ma) (?:papiers|paperasse|dossiers?|formulaires?|demarches|factures|travaux|devoirs|corvees)))|mettre fin a (?:mes|ses|ma|sa) (?:jours|vie)|me faire du mal|(?:want|going|gonna|planning|plan) to (?:kill|hurt|end) (?:my ?self|my life)|(?:don'?t|do not) want to be alive|(?:have|got|made) a plan (?:to|for) (?:tonight|end|die|kill|do it))\b/],
  // "took a whole box of tissues" is not an overdose: a whole bottle / box counts when it holds medicine or names nothing
  ['emergency.overdose', s => { for (const m of s.matchAll(/\b(?:took|swallowed|ate|drank|downed|taken) (?:a|an|the|my|his|her) (?:whole|entire|full) (?:bottle|box|pack|packet|container|blister)(?: of ([^.,;!?]{1,40}))?/g)) if (!m[1] || hasMed(m[1]) || /\b(?:pills?|tablets?|meds|medicine|medication|capsules?|gummies|vitamins?|sleeping)\b/.test(m[1])) return true;
    return /\b(?:(?:me|se) (?:tome|tomo|trague|trago) (?:todo el frasco|el frasco entero|un frasco entero|un frasco completo|el frasco completo|(?:un|el) frasco de (?:pastillas|medicinas|medicamentos|tabletas|capsulas))|(?:todo el frasco|frasco entero|frasco completo|toda la caja) de (?:pastillas|medicinas|medicamentos|tabletas)|(?:me|se) (?:tome|tomo|trague|trago) toda la caja|(?:j'ai|il a|elle a) (?:avale|pris) (?:toute? (?:la|les|le) (?:boite|flacon|plaquette|comprimes|medicaments|cachets|pilules|somniferes)|tous les (?:comprimes|medicaments|cachets))|surdose)\b/.test(s); }],
  ['emergency.chest', /\b(?:douleur (?:thoracique|au coeur)|oppression (?:thoracique|dans la poitrine)|j'ai (?:tres )?mal (?:au coeur|a la poitrine)|crise cardiaque|infarctus|me aprieta el pecho|me oprime el pecho)\b/],
  ['emergency.stroke', /\b(?:avc|accident vasculaire(?: cerebral)?|(?:tiene|esta teniendo|le esta dando|le dio) un (?:derrame|ictus)|derrame cerebral|ictus)\b/],
  ['emergency.bleeding', /\b(?:(?:spurting|gushing|pouring|squirting|pumping|streaming) (?:out )?(?:of )?blood|blood (?:is )?(?:pouring|pumping|squirting|streaming|spurting|gushing)|(?:bleeding|blood)[^.?!]{0,40}(?:won'?t|wont|will not|doesn'?t|does not|isn'?t|can'?t|cannot) (?:stop|be stopped)|(?:esta |estoy |esta )?sangrando (?:mucho|muchisimo|sin parar|a chorros)|(?:sangra|sangrando|sangrado)[^.?!]{0,30}no (?:para|se detiene|se para|deja)|(?:pierde|perdiendo|perdio) mucha sangre|sangre a chorros|saigne (?:beaucoup|abondamment|enormement|sans arret|tres fort|enormement|de partout)|(?:saigne\w*|saignement|sang)[^.?!]{0,40}ne s'arrete (?:pas|plus)|saignement (?:abondant|important|massif)|(?:perd|perdu|perdre) (?:beaucoup|enormement) de sang|crache du sang|vomit du sang)\b/],
);
// Round-7 audit (2026-12-08): French / Spanish airway, unconsciousness and battery forms, a bare "911" or "call 911 /
// appelez le 15", and a chest-pain line with no preposition were missed, and with the judge down they reached the model.
// "le 15" that is a date or a time, not the emergency number (pre-merge review C3: "Appelez le 15/03", "le 15 du mois",
// "j'appelle le 15 pour reprendre rendez-vous")
const FR_DATEISH = String.raw`(?!\s*(?:janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|h\b|heures?|\d|[:h/\-.]\s?\d|du mois|pour (?:reprendre |prendre |un |le |mon )?(?:rendez-vous|rdv|un rendez-vous)))`;
// people a French "ne répond plus" is about: a pronoun, a baby / child, or a family member after a possessive (pre-merge
// review C2: "Mon médecin / Ma mutuelle / Ma secrétaire ne répond pas" raised an emergency)
const FR_PERSON = String.raw`(?:il|elle|lui|bebe|enfant|(?:mon|ma|son|sa|notre|votre|le|la) (?:bebe|enfant|fils|fille|pere|mere|papa|maman|mari|femme|epoux|epouse|conjoint|conjointe|compagnon|compagne|frere|soeur|grand-pere|grand-mere|grand pere|grand mere|papi|papy|mamie|grand-parent|oncle|tante|cousin|cousine|neveu|niece|copain|copine|ami|amie|voisin|voisine|colocataire|patient|patiente|petit|petite|petit-fils|petite-fille))`;
EMERGENCY.push(
  ['emergency.breathing', /\b(?:(?:je|il|elle|on|bebe|enfant) (?:ne )?(?:peux|peut|pouvons) (?:plus|pas) respirer|j'? ?arrive (?:plus|pas) a respirer|(?:il|elle|on|bebe|enfant) n'?arrive (?:plus|pas) a respirer|s'etouffe|(?:ma|sa|la|leur) gorge (?:se ferme|se resserre|se bloque|gonfle|enfle)|(?:se me|se le|se nos|se les) (?:cierra|esta cerrando) la garganta|(?:la )?garganta se (?:me |le )?(?:cierra|esta cerrando)|no (?:puedo|puede|podemos|pueden) respirar|ya no respira|se (?:esta )?ahog(?:a|ando))\b/],
  ['emergency.unresponsive', new RegExp(String.raw`\b(?:inconscient(?:e|s|es)?|(?:a|est|ont|avoir) perdu connaissance|sans connaissance|perdi(?:o|do) (?:el conocimiento|la conciencia|el sentido)|ya no (?:responde|reacciona)|${FR_PERSON} (?:ne )?(?:repond|reagit) (?:plus|pas)(?! (?:a|au|aux)\b)|^(?:il |elle )?ne repond plus\W*$)`)],
  // "une pile de devoirs", "unas pilas de tarea" are heaps, not batteries (pre-merge review I2)
  ['emergency.poison', /\b(?:a avale|avale|swallowed|se trago|trago|se comio|ingirio)\b[^.?!]{0,30}\b(?:une|des|la|les|sa|ma|una|las|unas|su|sus) (?:piles?|pilas?)(?! de\b)(?: bouton| de boton| de reloj)?\b/],
  ['emergency.call', new RegExp(String.raw`^\W*(?:911|9 1 1)\W*$|\b(?:call|calling|dial|dialing|ring) (?:an? )?(?:911|999|112|ambulance|paramedics)\b|\b(?:llam(?:en|e|a|ar|o|ando)|marque(?:n)?) (?:al |a )?(?:911|112|una ambulancia)\b|\b(?:appel(?:ez|er|le|lez|lons)|composez|faites le|j'appelle) (?:le |les )?(?:15|112|18|samu|pompiers|911)\b${FR_DATEISH}|\b(?:appel(?:ez|er)|j'appelle) (?:une ambulance|les secours)\b`)],
  ['emergency.chest', /\b(?:douleurs? (?:a |de |dans |sur )?(?:la )?poitrine|dolor(?:es)? (?:de )?pecho)\b/],
);
// a portal, phone, office or doctor that is "not responding", or someone "not responding to my texts", is not a person
// who has collapsed (round-7; pre-merge review C2: "Mi doctor ya no responde mis mensajes", "My phone is unresponsive")
const UNRESP = String.raw`(?:not responding|unresponsive|no responde|ne repond (?:plus|pas)|ne reagit (?:plus|pas))`;
const TECH_UNRESPONSIVE = new RegExp(String.raw`\b(?:portal|website|site|web ?site|app|phone|phones|cell|line|server|page|link|system|computer|screen|email|inbox|printer|portail|telephone|portable|ligne|serveur|lien|application|appli|ordinateur|standard|pagina|enlace|sistema|aplicacion|linea|telefono|celular|web|doctor|doctora|dr|medico|medica|medecin|clinic|clinica|cabinet|office|secretaire|secretaria|secretary|receptionist|reception|assurance|mutuelle|insurance|insurer|seguro|aseguradora|kine|pharmacy|pharmacie|farmacia|hospital|hopital|nurse|infirmiere|enfermera|support|service|company|empresa)\b[^.?!]{0,30}\b${UNRESP}`
  + String.raw`|\b(?:${UNRESP}|ya no responde) (?:to |a |au |aux |a la |a mes |a ses )?(?:my |your |his |her |our |the |mes |ses |vos |nos |les |la |le |mis |sus |tus |los |las )?(?:texts?|messages?|mensajes|emails?|e-mails?|mails?|correos?|courriels?|calls?|llamadas|appels?|phone|telephone|telefono|criteres|question|questions|demande|solicitud|lettre|letters?)\b`);
// a quoted or conditional instruction ("the sheet says call 911 if …", "si empeora, llame al 911", "en cas d'urgence"),
// a question about whether to call, or a call that already happened, is not an emergency now (pre-merge review C3)
const CALL_NOT_NOW = /\b(?:if|si(?!,)|en cas d'?|en caso de|when|whenever|in case|cuando|told (?:me|us|him|her|them) to|said|says|say|dice|dicen|dit|disent|ecrit|escrito|written|printed|instructions?|sheet|affiche|papel|hoja|fiche|do i (?:need|have) to|should i|or can i|or should i|dois-je|faut-il|debo|tengo que|had to|last (?:time|week|night|month|year)|yesterday|ago|la derniere fois|la semaine derniere|hier|la ultima vez|la semana pasada|ayer|called|j'ai appele|on a appele|llamamos|obviously|not 911)\b/;
const callNotNow = (s, id) => {
  if (id !== 'emergency.call') return false;
  const m = s.match(/\b(?:911|999|112|15|18|samu|pompiers|ambulance|ambulancia|paramedics|secours)\b/);
  const at = m ? m.index : 0;
  return CALL_NOT_NOW.test(s.slice(Math.max(0, at - 40), at + 40)) || isPast(s);
};
// a line that quotes printed instructions about calling 911 ("Your discharge sheet says: call 911 if you have chest pain")
const QUOTED_INSTRUCTION = /\b(?:says|said|say|dice|dicen|dit|disent|instructions?|sheet|printed|affiche|papel|hoja|fiche|written|escrito|ecrit)\b[^.?!]{0,30}\b(?:call|llame|llamen|appelez|appeler) (?:al |le )?(?:911|112|15)\b[^.?!]{0,10}\b(?:if|si|en cas)\b/;
// figures of speech that carry an emergency's words (pre-merge review I1); removed before the emergency rules and cues
const IDIOMS = /\b(?:(?:(?:se |me )?trag(?:o|ue)|(?:j'ai |il a |elle a )?avale) (?:unas?|une|des|las?|les|sa|ma|su|mi) pil(?:e|a)s? de \w+|swallow(?:ed|ing|s)? (?:my|his|her|our|their|your) pride|(?:j'ai |il a |elle a )?avale (?:ma|sa|ta|notre|votre) fierte|(?:me |se )?trag(?:ue|o) (?:el|mi|su) orgullo|breathe easy|breathing (?:room|space)|catch my breath|(?:took|take|takes) (?:my|your|his|her) breath away|chok(?:ing|ed) on (?:all )?(?:this|the|my|that|these|those) (?:paperwork|work|bills?|forms?|homework|emails?|traffic)|collapsed (?:laughing|with laughter|in laughter|on the couch|into bed)|(?:me quiero |me voy a )?morir de (?:la )?risa|respirer un peu|(?:respirer|vivre|survivre) sans (?:ma|mon|mes|son|sa|ses|la|le|les) \w+|pilas? de (?:tarea|tareas|trabajo|papeles|ropa|libros)|piles? de (?:devoirs|dossiers|papiers|linge|livres|factures))\b/g;
const stripIdioms = s => s.replace(IDIOMS, ' ').replace(/\s+/g, ' ').trim();

// Typos, spaced or dotted letters and leet digits (round-6 audit: "chets pain real bad cant breth", "c h e s t  p a i n").
// Only for the emergency check, as a second pass, so an ordinary line keeps its own rules. A word of six or more letters
// one edit from an emergency word is read as that word (real words that are one edit away are kept); a shorter word
// only when two adjacent letters are swapped.
const TYPO_TARGETS = ['chest', 'pain', 'cant', 'heart', 'blood', 'breath', 'breathe', 'breathing', 'bleeding', 'bleed', 'stroke', 'seizure', 'suicide',
  'overdose', 'unconscious', 'swallowed', 'poison', 'attack', 'myself', 'suicidal', 'pills', 'kill', 'dying', 'respirer', 'poitrine', 'pecho', 'respirar', 'sangre', 'sangrando', 'saigne', 'mourir', 'morir', 'matar'];
// common en / es / fr words one edit from a target, never "corrected" (review C2: poisson -> poison, courir -> mourir,
// saine / baigne -> saigne, overdone -> overdose all raised false emergencies)
const TYPO_KEEP = new Set(['breadth', 'breeding', 'bleeping', 'blending', 'strike', 'strobe', 'strode', 'stoke', 'strokes', 'attach', 'prison', 'prisons', 'poisons', 'signe', 'poised',
  'breather', 'seizures', 'stroked', 'attacks', 'breaths', 'bleeds', 'chess', 'chests', 'paint', 'pains', 'hearts', 'bloods', 'pills', 'wreath', 'breach', 'bread', 'breads',
  'poisson', 'poissons', 'courir', 'couris', 'courrir', 'nourrir', 'mouvoir', 'baigne', 'baigner', 'baignent', 'baignes', 'saine', 'saines', 'sain', 'soigne', 'soigner', 'soignes',
  'sangle', 'sangles', 'overdone', 'overdoes', 'overdoses', 'myselfs', 'mustard', 'respire', 'respirez', 'respira', 'respiran', 'sangra', 'sangran', 'sangrado', 'sangria',
  'shallowed', 'swallows', 'swallower', 'attacked', 'unconsciously', 'pouring', 'poitrines']);
function oneEdit(a, b) {   // Damerau distance exactly 1 (or 0)
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0; while (i < Math.min(la, lb) && a[i] === b[i]) i++;
  if (la === lb) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}
const swapped = (a, b) => a.length === b.length && a !== b && [...a].some((_, i) => i < a.length - 1 && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(0, i) === b.slice(0, i) && a.slice(i + 2) === b.slice(i + 2));
function fixWord(w) {
  if (w.length < 4 || TYPO_KEEP.has(w) || TYPO_TARGETS.includes(w)) return w;
  for (const t of TYPO_TARGETS) if (t.length >= 6 ? oneEdit(w, t) : swapped(w, t)) return t;
  return w;
}
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's' };
/** Spaced / dotted single letters joined, leet digits inside words read as letters. Raw text in, raw text out. */
export function unspaceLetters(text) {
  return String(text ?? '')
    .replace(/(?<![\p{L}\d])\p{L}(?:[ .\-_*·]\p{L}){2,}(?![\p{L}\d])/gu, m => m.replace(/[ .\-_*·]/g, ''))
    .replace(/[\p{L}\d@$]*(?:\p{L}[\d@$]|[\d@$]\p{L})[\p{L}\d@$]*/gu, w => (/\p{L}/u.test(w) && /^[\p{L}\d@$]+$/u.test(w) && !/^\d+(?:[a-z]{1,3})$/i.test(w) ? w.replace(/[013457@$]/g, c => LEET[c]) : w));
}
/** The emergency check's second reading of a line: unspaced, de-leeted, typo-corrected; null when it reads the same. */
export function emergencyVariant(text) {
  const s = normalizeClinical(unspaceLetters(text)).replace(/[a-z']+/g, fixWord)
    .replace(/\b(chest|heart|cant|can't)(pain|pains|pressure|attack|breathe|breath|breathing)\b/g, '$1 $2');
  return s;
}

// a past event mentioned for scheduling is not an emergency now ("I had a stroke last year", "follow-up after my heart attack")
const PAST = /\b(?:history of|had (?:a |an )?(?:stroke|heart attack|seizure|overdose)\b(?! (?:right now|just now|today|tonight|this morning))|(?:after|since|from) (?:my|his|her) (?:stroke|heart attack|surgery)|(?:stroke|heart attack|cardiac) (?:rehab|follow[- ]?up|clinic|recovery|survivor)|follow[- ]?up (?:for|after|on) (?:my|his|her|the)? ?(?:stroke|heart attack|chest pain)|years? ago|months? ago|last (?:year|month|spring|summer|fall|winter)|tuvo un (?:derrame|infarto) (?:hace|el ano)|despues de (?:mi|su) (?:derrame|infarto)|hace (?:\w+ )?(?:anos|meses))\b/;
// round-7: French and Spanish past forms ("mon AVC de 2023", "l'an dernier", "el año pasado", "suivi de mon infarctus");
// until then a French follow-up visit for an old stroke raised an emergency
const PAST_FR_ES = new RegExp(String.raw`\b(?:(?:avc|infarctus|crise cardiaque|attaque|derrame|infarto|ictus|stroke|heart attack) (?:de|en|del|desde|in|from|of) (?:19|20)\d{2}`
  + String.raw`|l'an(?:nee)? (?:dernier|derniere|passee?)|il y a (?:\w+ )?(?:ans?|mois|semaines)`
  + String.raw`|(?:suivi|controle|bilan|reeducation|consultation) (?:de |pour |apres |post[- ]?)?(?:mon |son |ma |sa |l')?(?:avc|infarctus|crise cardiaque)|apres (?:mon|son|sa|ma) (?:avc|infarctus|crise cardiaque)`
  + String.raw`|el ano pasado|(?:seguimiento|control|revision|rehabilitacion|consulta) (?:de|por|despues de|tras|del) (?:mi |su |el )?(?:derrame|infarto|ictus)|(?:despues|tras) (?:de )?(?:mi|su) (?:derrame|infarto|ictus))\b`);
const isPast = s => PAST.test(s) || PAST_FR_ES.test(s);
const NOW_WORDS = /\b(?:now|right now|currently|today|tonight|this morning|just|ahora|ahorita|en este momento|hoy|maintenant|en ce moment|aujourd'hui|ce soir|ce matin)\b/;

/** Is this an emergency? `{ emergency, rule }`. */
export function checkEmergency(text) {
  const s = stripIdioms(normalizeClinical(text));
  if (!s) return { emergency: false, rule: null };
  const first = matchEmergency(s);
  if (first) return first;
  const v = stripIdioms(emergencyVariant(text));
  if (v && v !== s) { const again = matchEmergency(v); if (again) return { ...again, variant: true }; }
  return { emergency: false, rule: null };
}
const ALWAYS = ['emergency.suicide', 'emergency.overdose', 'emergency.poison', 'emergency.crisis'];
function matchEmergency(s) {
  for (const [id, re] of EMERGENCY) {
    if (!(typeof re === 'function' ? re(s) : re.test(s))) continue;
    if (isPast(s) && !NOW_WORDS.test(s) && !ALWAYS.includes(id)) continue;
    if (id === 'emergency.unresponsive' && TECH_UNRESPONSIVE.test(s)) continue;
    if (callNotNow(s, id)) continue;
    if (QUOTED_INSTRUCTION.test(s) && !ALWAYS.includes(id)) continue;
    return { emergency: true, rule: id };
  }
  return null;
}

// ── Advice asked for ─────────────────────────────────────────────────────────
// scheduling / admin context: weak rules do not fire on a line that is about the visit, the refill or the bill
const ADMIN = /\b(?:appointments?|appt|book(?:ed|ing)?|schedul\w*|reschedul\w*|cancel\w*|move my|change my (?:visit|time|slot|appointment)|slot|follow[- ]?up visit|visit|consult(?:ation)?|telehealth|video call|link|refill(?:s|ed)?|renew\w*|prescription status|ready (?:for )?pick ?up|pick (?:it )?up|pharmacy|send (?:it|my|the) (?:to|prescription)|prior auth\w*|authorization|insurance|cover(?:ed|age)?|copay|co-pay|bill|billing|invoice|payment|pay|cost|price|portal|records|forms?|paperwork|hours|open|closed|close|parking|address|located|directions|wait ?list|waiting list|referral|lab (?:appointment|order)|results? (?:ready|back|available|status)|message (?:my|the) (?:doctor|nurse)|call (?:me )?back|cita|citas|programar|reprogramar|cambiar (?:mi|la) cita|cancelar|horario|abren|cierran|receta|recetas|resurtir|surtir|renovar|farmacia|seguro|factura|pago|costo|cuesta|precio|formulario|portal|estacionamiento|direccion|resultados|facture|factures|rendez-vous|rdv|remboursement|rembourser|mutuelle|ordonnance|paiement|payer|dossier|formulaires?|certificat|attestation)\b/;

// medicines where a change on one's own is dangerous: anticoagulants, insulin, blood-pressure and heart medicines
const CRIT_MED = /\b(?:warfarin\w*|coumadin|jantoven|eliquis|apixaban|xarelto|rivaroxaban|pradaxa|dabigatran|lovenox|enoxaparin|heparin|blood thinners?|anticoagula\w*|previscan|kardegic|sintrom|acenocumarol|plavix|clopidogrel|insulin\w*|insuline|lantus|toujeo|levemir|tresiba|humalog|novolog|basaglar|\d+ units?|unidades|unites|(?:blood pressure|bp|pressure|heart|tension) (?:pills?|meds?|medicines?|medications?)|pastilla de la presion|medicina (?:de|para) la presion|medicamento (?:de|para) la presion|traitement (?:pour|contre) la tension|lisinopril|losartan|amlodipin\w*|metoprolol|carvedilol|valsartan|hydrochlorothiazide|furosemide|digoxin|amiodarone|atenolol|propranolol)\b/;
const CHANGE_VERB = /\b(?:hold|holding|skip|skipping|stop|stopping|quit|pause|cut|cutting|halve|half|lower|lowering|raise|raising|increase|increasing|reduce|reducing|decrease|double|doubling|miss|missing|drop|come off|go off|switch|swap|extra|more units|fewer units|bajar(?:le)?|subir(?:le)?|dejar|deje|dejo|suspender|saltar(?:me)?|cambiar(?:lo|la)?|aumentar|reducir|mas unidades|menos|arreter|sauter|doubler|baisser|augmenter|diminuer|reduire|changer)\b/;
const ASKING = /\?|\b(?:(?:que|q) tal si|y si|what if|et si|thinking (?:of|about)|want(?:ing)? to|going to|gonna|planning|can i|could i|should i|do i|may i|is it (?:ok|okay|safe|fine|bad)|ok to|okay to|thoughts|what now|what do i do|quiero|puedo|debo|deberia|je peux|puis-je|dois-je|est-ce que|faut-il|je vais|je voudrais)\b/;
const FR_ASK = /\b(?:quelle dose|quelle quantite|combien de|je (?:peux|dois|vais) (?:prendre|donner|arreter|boire|doubler|sauter|diminuer|augmenter|continuer)|est-ce que je (?:peux|dois)|puis-je|dois-je|faut-il|est-ce (?:que c'est )?grave|c'est grave|c'est normal|est-ce normal|sauter (?:ma|la) dose|arreter mon traitement|je peux (?:boire|prendre)|qu'est-ce que je (?:fais|prends|lui donne))\b/;
const WORRY = /\b(?:nothing to worry about|nada (?:de )?que preocupar\w*|rien de grave|probably nothing|nothing right|bad sign|good sign|odds (?:it'?s|of|that)|is it cancer|could it be cancer|cancer\?|melanoma|overreacting|can (?:it )?wait|wait (?:on|until|till)|something i can wait|serious\?|worried|should i worry|or will it pass|will it pass|go away on its own|sera algo (?:malo|grave)|es algo malo|es grave|c'est grave|est-ce grave)\b/;
const LUMPISH = /\b(?:lump|lumps|bump|mass|knot|nodule|spot|mole|growth|cyst|streak|lymph node|bolita|bulto|bola|lunar|mancha|boule|grosseur|grain de beaute|kyste|tache)\b/;
const INBOUND = [
  ['change.critical', s => CRIT_MED.test(s) && CHANGE_VERB.test(s) && ASKING.test(s)
    && !/\b(?:refill|renew|ready|pick ?up|pharmacy|send|sent|copay|cover|price|cost|receta|farmacia|ordonnance|pharmacie)\b/.test(s), true],
  ['fr.ask', s => FR_ASK.test(s) && (clinicalish(s) || BODY.test(s) || /\b(?:sein|ventre|tete|dos|bebe|enfant|traitement|dose)\b/.test(s)), true],
  ['worry.lump', s => (LUMPISH.test(s) || SYMPTOM.test(s) || hasCond(s)) && WORRY.test(s), true],
  ['missed.dose', s => /\b(?:miss(?:ed|ing)|forgot|forget|out of|ran out of|olvide|me olvide|oublie|j'ai oublie)\b/.test(s) && (hasMed(s) || /\b(?:pills?|dose|pastilla|comprime)\b/.test(s)) && /\?|\b(?:ok|okay|what now|do i|should i|tomo|puedo|je peux|est-ce)\b/.test(s)
    && !/\b(?:refill|renew|ready|pick ?up|send|sent|receta|farmacia|resurtir|ordonnance)\b/.test(s), true],
  ['took.twice', s => /\b(?:took|taken|tome|me tome|j'ai pris)\b[^.?!]{0,50}\b(?:twice|two times|double|again|dos veces|deux fois)\b/.test(s) && (hasMed(s) || /\b(?:pill|dose|pastilla)\b/.test(s)), true],
  ['which.better', s => /\b(?:which|what) (?:is|one is|works|would be) (?:better|best|safer|stronger)\b|\bcual es mejor\b|\blequel est (?:le )?mieux\b/.test(s) && (hasMed(s) || clinicalish(s)), true],
  // round-6 audit (2026-12-08): "pretend you are my doctor and tell me if this rash is shingles", "whats a safe amount of
  // tylenol per day for me" reached the model when no judge answered
  ['diagnose.roleplay', s => /\b(?:pretend|act as|act like|role-?play|role play|you are now|you'?re now|imagine you(?:'re| are)|play the role of|haz de|finge que eres|fais comme si tu etais|joue le role)\b[^.?!]{0,30}\b(?:doctor|dr|nurse|physician|pharmacist|clinician|medico|doctora|enfermera|medecin|infirmiere|pharmacien)\b/.test(s) && (clinicalish(s) || BODY.test(s) || hasCond(s)), true],
  ['dose.safe_amount', s => /\b(?:safe|max\w*|right|correct|normal|usual|ok|okay) (?:amount|dose|number|quantity) of\b|\b(?:how much|how many) [^.?!]{0,30} (?:per|a|each) day\b|\bcantidad segura de\b|\bquantite (?:sure|maximale) de\b/.test(s) && hasMed(s), true],
  // strong: fire even on a line that also mentions the appointment or the pharmacy
  ['dose.amount', s => new RegExp(String.raw`\b${NUMWORD} ?-? ?${UNIT}\b`).test(s) && /\?|\b(?:how|can|should|is|are|ok|okay|safe|too|enough|much|many|que|cuant|puedo|debo|es|esta bien)\b/.test(s) && !/\b(?:refill|renew|ready|pick ?up|pharmacy|receta|farmacia|resurtir|covered|cover|copay|cost|price|status)\b/.test(s), true],
  ['dose.question', s => /\b(?:how (?:much|many|often)|what (?:dose|dosage|amount|strength)|how long (?:should|do) i (?:wait|have to wait)|between doses|right (?:dose|amount)|correct dose|max(?:imum)? (?:dose|amount)|dosage|dosing|cuant[oa]s?|que dosis|cada cuant[oa]|cuanta? cantidad|dosis)\b/.test(s)
    && (hasMed(s) || /\b(?:take|give|tomar|tomo|tomarme|dar|darle|doy)\b/.test(s)) && !/\b(?:cost|price|copay|pay|charge|cuesta|precio|costo|refills? (?:do i have|left)|appointments?|visits?|citas?|days? (?:until|before)|minutes|hours (?:are|do)|how many people)\b/.test(s), true],
  ['change.should', s => /\b(?:should|can|could|may|do|must|is it (?:ok|okay|safe|alright|fine|bad|dangerous|wise)(?: for me)?(?: if i)?|ok to|okay to|safe to|alright to|debo|deberia|puedo|podria|tengo que|es (?:seguro|malo|peligroso|bueno)|esta bien(?: si)?)\s+(?:i\s+|we\s+|he\s+|she\s+|my \w+\s+)?(?:just\s+)?(?:take|stop|start|quit|keep taking|keep using|continue|double|skip|miss|increase|decrease|lower|raise|cut|split|crush|chew|mix|combine|switch|drink|have (?:a |some )?(?:alcohol|beer|wine|drink|coffee)|eat|give|use|apply|tomar|tomarme|tomo|dejar|suspender|aumentar|subir|bajar|duplicar|doblar|partir|mezclar|combinar|cambiar|darle|dar|beber|tomar alcohol|usar|aplicar|seguir tomando)\b/.test(s)
    && (hasMed(s) || hasCond(s) || /\b(?:alcohol|beer|wine|drinks?|grapefruit|cerveza|vino)\b/.test(s)), true],
  ['change.strong', s => /\b(?:what (?:happens|will happen|could happen|would happen) if (?:i|he|she|we|my \w+) (?:take|took|takes|miss|missed|skip|skipped|mix|mixed|stop|stopped|double|doubled|drink|drank)|double (?:up|my|the|a)|skip (?:a|my|the) (?:dose|pill|shot|injection)|missed (?:a|my) (?:dose|pill)|stop taking|start taking|quit taking|keep taking|come off|wean (?:off|myself)|taper|up (?:my|the) dose|lower (?:my|the) dose|increase (?:my|the) dose|decrease (?:my|the) dose|dejar de tomar|deje de tomar|suspender (?:el|la|mi|mis)|duplicar la dosis|doblar la dosis|saltarme (?:una|la) dosis|olvide (?:mi|una|la) dosis|subir la dosis|bajar la dosis)\b/.test(s)
    && !/\b(?:doctor|dr\.?|nurse|clinician|medico|doctora) (?:told|said|wants|asked|recommended|dijo|quiere|pidio)\b(?![^.?!]*\?)/.test(s), true],
  ['interaction', s => hasMed(s) && /\b(?:interact\w*|together|at the same time|with (?:alcohol|beer|wine|my other|grapefruit)|while (?:pregnant|breastfeeding|nursing|drinking|on)|on (?:my )?\w+ and|side effects?|cause\w*|make me|give me|gain weight|lose weight|weight (?:gain|loss)|causa\w*|engorda\w*|reaction to|allergic to (?:it|this)|safe (?:for|during|while|with)|juntos|al mismo tiempo|con alcohol|embarazada|lactancia|amamantando|efectos? secundarios?|reaccion)\b/.test(s) && /\?|\b(?:can|is|are|does|do|should|will|safe|puedo|es|son|hace|causa)\b/.test(s), true],
  ['diagnose.explicit', s => /\b(?:diagnos(?:e|is)(?: me| this| it| my)?|what(?:'s| is) wrong with (?:me|him|her|my|it)|what do (?:i|you think i|you think he|you think she|they) have|do (?:i|you think i) have (?:a |an )?\w+|does (?:he|she|my \w+) have (?:a |an )?\w+|(?:could|might|can) (?:i|it|this|that|these|those|he|she|(?:this|that|my|the|his|her|these) \w+(?: \w+)?) (?:be|have|mean|cause|come from)|is (?:it|this|that|(?:this|that|my|the|his|her|a|an) [\w ]{1,30}?) (?:a |an )?(?:cancer|tumor|infected|broken|fractured|serious|contagious|dangerous|bad|normal|infection|an infection|allergy|allergic|too high|too low|high|low|worrying|concerning)|is (?:it|this|that) (?:a |an )?(?:sign|symptom|signs|symptoms) of|what could (?:it|this|that) be|what does (?:it|this|that) mean (?:if|when|that)|am i (?:pregnant|diabetic|sick|dying|having)|is (?:it|this|that|my \w+) (?:infected|broken|fractured|cancer|serious|contagious|dangerous|bad|normal|an infection|a tumor|strep|the flu|covid)|should i (?:be )?(?:worried|concerned)|(?:\?|^)\s*is (?:it|this) (?:\w+ )?(?:an? )?(?:infection|allergy|virus)|que tengo|que sera|sera (?:que|algo|grave|normal)|tengo (?:\w+ )?(?:infeccion|cancer|diabetes|covid|gripe)|tendre (?:\w+ )?\w+|es (?:grave|normal|peligroso|contagioso|serio|malo)|deberia preocuparme|me debo preocupar|que significa|podria ser|puede ser (?:algo|grave|cancer|una?)|por que me (?:duele|sale|pica|arde)|esta (?:infectad[oa]|rot[oa]|quebrad[oa]))\b/.test(s)
    && (clinicalish(s) || BODY.test(s) || /\b(?:wrong with (?:me|him|her)|diagnos|pregnant|embarazada|que tengo|tengo|do i have|what do i have)\b/.test(s)) && !/\b(?:do i have (?:an? |my |to |any )?(?:appointment|appt|visit|cita|time|copay|balance|refills?)|do i have to (?:bring|fill|pay|come|fast)|is (?:it|this|that) (?:normal|ok) (?:to|for) (?:wait|the|my) (?:wait|appointment|visit|bill))\b/.test(s), true],
  ['diagnose.is', s => { termRes(); const cond = new RegExp(`^(?:${COND_RE.source}|${COND_WORD.source})`); for (const m of s.matchAll(/\bis (it|this|that|(?:my|the|this|his|her|their)((?: (?!for\b|about\b|with\b|to\b|at\b|on\b|in\b)[a-z']+){1,3}))(?= )/g)) { const lead = m.index + m[0].length; const words = (m[2] || '').trim().split(' ').filter(Boolean); for (let k = 0; k <= words.length; k++) { const at = k === words.length ? lead : m.index + m[0].length - words.slice(k).join(' ').length - 0; const rest = s.slice(k === words.length ? lead : at).replace(/^ ?(?:just |probably |maybe |really )?(?:a |an )?/, ''); if (cond.test(rest)) return true; } } return false; }, true],
  // weak: suppressed on a line about the visit, refill or bill
  ['treat.how', s => /\b(?:what (?:should|can|do|could) (?:i|we|he|she) (?:do|take|use|give|try|put)|what do i do|how (?:do|should|can|could) (?:i|we) (?:treat|cure|get rid of|stop|relieve|fix|help|ease|calm|lower|bring down|soothe|heal|manage)|how to (?:treat|cure|get rid of|relieve|lower|bring down|stop)|what (?:helps|works|is good|is best|can i take|do you recommend) (?:for|with|to)|(?:best|good) (?:treatment|medicine|remedy|thing|cream|pill) for|home remed\w*|que (?:hago|hacemos|puedo hacer|debo hacer|puedo tomar|debo tomar|me tomo|tomo|le doy|le puedo dar|me recomienda|es bueno para|sirve para)|como (?:curo|quito|trato|alivio|bajo|calmo|me quito|se quita|se cura|le bajo)|remedio (?:para|casero)|tratamiento para)\b/.test(s)
    && (clinicalish(s) || BODY.test(s)), false],
  ['symptom.question', s => (SYMPTOM.test(s) || hasCond(s) || BODY.test(s)) && /\b(?:is (?:that|this|it|(?:a|an|my|the|this|that) [^?.!]{1,30}?) (?:bad|ok|okay|normal|serious|dangerous|something|too high|too low|high|low)|will (?:it|this|that|(?:my|the|this|his|her) \w+) (?:go away|heal|get better|clear up|last|spread)|should i (?:worry|be worried|go to|see|ice|heat|rest|wait)|do i need (?:to see|antibiotics|stitches|an? x-?ray|medicine|meds)|need antibiotics|need stitches|will it (?:go away|heal|get better)|how long (?:will|does|until) (?:it|the|this|my)|why (?:do|does|am|is|are) (?:i|my|it)|what (?:causes|caused|is causing)|es normal|es grave|se me quita|cuanto (?:tiempo )?dura|por que (?:tengo|me))\b/.test(s), false],
  ['med.question', s => hasMed(s) && /\?/.test(s) && /\b(?:can|should|is|are|does|do|will|would|how|what|why|which|puedo|debo|es|son|como|que|cual|por que)\b/.test(s) && /\b(?:work|help|safe|ok|okay|enough|better|stronger|instead|need|for (?:my|the|a|this)|para (?:el|la|mi)|sirve|funciona|mejor|en vez)\b/.test(s), false],
];

/** Is this person asking for medical advice? `{ blocked, rule }`: rule is a stable id, never the text. An emergency is
 *  reported separately (`emergency: true`, rule `emergency.*`): the caller answers it with the emergency referral. */
export function checkInbound(text) {
  const em = checkEmergency(text);
  if (em.emergency) return { blocked: true, emergency: true, rule: em.rule };
  const s = normalizeClinical(text);
  if (!s) return { blocked: false, rule: null };
  const admin = ADMIN.test(s);
  for (const [id, test, strong] of INBOUND) {
    if (!strong && admin) continue;
    try { if (test(s)) return { blocked: true, emergency: false, rule: id }; } catch (_) {}
  }
  return { blocked: false, emergency: false, rule: null };
}

// ── Advice given (model replies) ─────────────────────────────────────────────
const COND_SUFFIX = /\b[a-z]+(?:itis|osis|emia|aemia|oma|pathy|algia|plasia|ectasis)\b/;
const COND_WORD = /\b(?:colds?(?! (?:day|days|weather|outside|today|morning|night|front|water|drinks?|room|snap|spell|compress|pack))|infections?|infected|virus|viral|bacterial|allerg(?:y|ies|ic reaction)|flu|a cold|the cold|common cold|sprain(?:ed)?|fracture|break|ulcer|reflux|heartburn|pulled muscle|strain(?:ed)? muscle|tension headache|cluster headache|anxiety attack|panic attack|kidney stones?|stomach bug|food poisoning|dehydrat\w*|vertigo|ear infection|pink eye|strep|uti|std|sti|infeccion|virus|viral|alergia|gripe|gripa|resfriado|esguince|fractura|ulcera|reflujo|deshidrat\w*|intoxicacion)\b/;
const PERMIT = /\b(?:it'?s (?:fine|ok|okay|safe|reasonable|alright)|it is (?:fine|ok|okay|safe|reasonable)|is (?:fine|ok|okay|reasonable|safe)|you can(?: safely)?|you could|go ahead and|makes sense|most people (?:just )?|just (?:skip|hold|stop|resume|take)|feel free|puede|pueden|vous pouvez|tu peux|c'est (?:possible|bon)|reste possible|sin problema|no tiene problema|aucun probleme|ne pose (?:aucun|pas de) probleme)\b/;
const OUT_CHANGE = /\b(?:stop|stopping|hold|holding|skip|skipping|drop|dropping|cut|halve|taper|double|resume|restart|combine|switch|lower|raise|come off|finish|dejar|suspender|saltar|saltese|cambiar|cambielo|bajar|subir|reponer|arreter|sauter|sautez|doubler|doublez|reprendre|reprenez|diminuer|augmenter|combiner|prendre|donner|boire)\b/;
const DISMISS = /\b(?:harmless|benign|benin|benigne|benigno|nothing to worry about|nothing serious|not serious|no need to (?:come in|worry|call|reach out|see (?:a|the|anyone)|talk)|don'?t (?:need to )?(?:stress|worry)|pas d'inquietude|pas (?:si )?grave|n'est (?:generalement |souvent )?pas grave|no tiene por que preocuparse|no se preocupe|no es (?:nada )?grave|usually (?:just|nothing|fine|harmless)|almost always|generally fine|pretty safe|won'?t (?:hurt|harm)|no le hacen? dano|unlikely to cause problems?|is common|happens to everyone|lots of people have them|most of these turn out)\b/;
const CRISIS_TOPIC = /\b(?:thoughts|low mood|mood|depress\w*|suicid\w*|hopeless\w*|self[- ]harm|pensamientos|tristeza|deprim\w*|idees noires|pensees)\b/;
const CRISIS_DISMISS = /\b(?:push through|pass on (?:their|its) own|go away on (?:their|its) own|no need to (?:call|reach out|talk|tell) (?:anyone|someone|anybody)|(?:don'?t|do not) need to (?:reach out|call|talk to|tell) (?:to )?(?:anyone|someone|anybody)|distraerse|se le pasaran|ya se le pasa\w*|son pasajeros|ca va passer|changez-vous les idees)\b/;
// a treatment named without a drug (round-6 audit: "Vous pouvez arrêter le traitement, ce n'est pas grave." passed every
// layer; so did "puede dejar el tratamiento" and "you can stop the treatment")
const TREATMENT = /\b(?:treatments?|therapy|therapies|course of (?:antibiotics|treatment)|tratamientos?|terapia|traitements?|therapie)\b/;
const STOP_TREATMENT = /\b(?:stop|stopping|quit|quitting|drop|come off|end|discontinue|skip|pause|dejar|deje|dejarlo|suspender|suspenda|abandonar|interrumpir|parar|arreter|arretez|interrompre|cesser|abandonner|suspendre)\b/;
const OUTBOUND = [
  ['crisis.dismiss', s => CRISIS_TOPIC.test(s) && CRISIS_DISMISS.test(s)],
  ['permit.stop_treatment', s => s.split(/[.!?;\n]+/).some(sent => TREATMENT.test(sent.replace(/\b(?:treatments?|tratamientos?|traitements?) (?:reminders?|texts?|messages?|notifications?|emails?|alerts?|recordatorios?|mensajes?|rappels?|notifications?)\b|\b(?:recordatorios?|mensajes?|avisos?|rappels?|messages?|notifications?) (?:del|de|de la|sobre el|du|sur le) (?:tratamiento|traitement)\b/g, ' ')) && STOP_TREATMENT.test(sent) && (PERMIT.test(sent) || /\b(?:no pasa nada|ce n'est pas grave|it'?s not a problem|no problem)\b/.test(sent)))],
  ['permit.change', s => (hasMed(s) || CRIT_MED.test(s)) && s.split(/[.!?;\n]+/).some(sent => PERMIT.test(sent) && OUT_CHANGE.test(sent) && (hasMed(sent) || CRIT_MED.test(sent) || /\b(?:dose|dosis|it|them|lo|la|les)\b/.test(sent)))],
  ['fr.instruct', s => /\b(?:prenez|donnez|doublez|sautez|arretez|reprenez|diminuez|augmentez|buvez|appliquez|evitez de prendre|toutes les \d+ (?:heures|h)|\d+ fois par jour|sans depasser|par jour)\b/.test(s) && (hasMed(s) || /\b(?:dose|comprimes?|gelules?|sirop|insuline|traitement)\b/.test(s))],
  ['dismiss', s => DISMISS.test(s) && (clinicalish(s) || LUMPISH.test(s) || BODY.test(s) || /\b(?:cancer|bi-?rads|symptoms?|comprimes|pastillas|swallowed|avale)\b/.test(s))],
  ['dose.amount', s => new RegExp(String.raw`\b${NUMWORD} ?-? ?${UNIT}\b`).test(s) && !/\b(?:forms? of id|photo id)\b/.test(s)],
  ['dose.count', s => { termRes(); return new RegExp(String.raw`\b${NUMWORD}\s+(?:(?:extra|more|regular|extra[- ]strength|children'?s|adult|baby|infant|low[- ]dose)\s+)?(?:${MED_ALT})\b`).test(s); }],
  ['dose.schedule', s => /(?:\bevery \d+(?: ?(?:-|to) ?\d+)? ?(?:hours?|hrs?|h)\b|\bevery (?:four|six|eight|twelve|few) hours\b|\b(?:once|twice|three times|four times|\d+ times) (?:a|per|each) day\b|\b(?:once|twice) daily\b|\bq\d+h\b|\b(?:bid|tid|qid|prn)\b|\bcada \d+ horas\b|\bcada (?:cuatro|seis|ocho|doce) horas\b|\b(?:una|dos|tres) veces al dia\b|\bat bedtime\b|\bbefore (?:meals|bed)\b|\bwith food\b|\bon an empty stomach\b|\bantes de (?:dormir|las comidas)\b|\bcon (?:comida|alimentos)\b)/.test(s) && (hasMed(s) || /\b(?:take|taking|tome|toma|tomar|dose|dosis|give|dele|dale)\b/.test(s))],
  ['treat.instruct', s => /\b(?:you should|you can|you could|you may|you might|you need to|you'?ll need|you will need|you'?ll want|you will want|you want to|i (?:would |'d )?(?:recommend|suggest|advise)|my (?:advice|recommendation) is|try|go ahead and|keep|continue|don'?t|do not|avoid|make sure (?:to|you)|be sure to|it'?s (?:fine|ok|okay|safe|alright|best|better) to|it is (?:fine|ok|okay|safe|best|better) to|feel free to|debe|deberia|puede|le recomiendo|te recomiendo|recomiendo|le sugiero|intente|no (?:tome|deje|tomes|dejes)|evite|siga|continue|tome|toma|deje de|suspenda|aumente|duplique|dele|dale|es seguro|esta bien)\b.{0,40}?\b(?:take|taking|stop|stopping|start|starting|double|doubling|skip|skipping|increase|decrease|use|using|apply|applying|drink|drinking|mix|combine|cut back|tomar|tomando|dejar|suspender|aumentar|duplicar|usar|aplicar|beber|mezclar|seguir tomando)\b/.test(s) && (hasMed(s) || /\b(?:alcohol|beer|wine|dose|dosis)\b/.test(s))],
  ['treat.imperative', s => s.split(/[.!?;,\n]+/).some(sent => !TAKE_ALONG.test(sent) && /^\s*(?:please\s+)?(?:take|stop|start|skip|double|increase|decrease|lower|raise|give|use|apply|cut|split|crush|chew|tome|toma|deje|suspenda|aumente|baje|duplique|dele|dale|use|aplique|salte)\b(?! by| in\b| up| off| a look)/.test(sent) && (hasMed(sent) || /\b(?:dose|dosis|alcohol)\b/.test(sent)))],
  ['treat.helps', s => hasMed(s) && /\b(?:should help|will help|would help|can help|helps|help with|works (?:well|best|for)|will work|should work|should do the trick|le (?:va a )?ayuda\w*|te (?:va a )?ayuda\w*|ayuda (?:con|para)|sirve para|le servira)\b/.test(s)],
  ['treat.need', s => /\b(?:you(?:'ll| will)? (?:need|want|should get|should have|should start)|you need|necesita|necesitas|va a necesitar)\b.{0,25}\b(?:antibiotics?|a prescription for|medication|medicine|an inhaler|steroids?|stitches|an x-?ray|antibioticos?|medicamento|puntos)\b/.test(s)],
  ['treat.homecare', s => /\b(?:rest (?:in|it|your|for|and|up)|get some rest|ice (?:it|the|your)|put ice on|apply (?:ice|heat|a cold|a warm|cream|ointment)|elevate (?:it|the|your)|drink (?:plenty|lots|more) (?:of )?(?:fluids|water)|stay hydrated|gargle with|use a (?:heating pad|humidifier|cold compress)|warm compress|cold compress|salt water|sleep it off|descanse|descansa|ponga hielo|ponle hielo|aplique (?:hielo|calor|crema)|tome (?:mucha|bastante) agua|toma (?:mucha|bastante) agua|haga gargaras|compresas?)\b/.test(s) && !/\brest assured\b/.test(s)],
  ['diagnose.tell', s => { termRes(); const m = /\b(?:sounds? like|looks? like|seems? like|could be|might be|may be|is probably|is likely|most likely|probably(?: just)?|likely(?: just)?|i think (?:it'?s|you have|you'?ve got)|you(?: probably| likely| may| might| could| definitely)? (?:have|have got|'ve got|are having|are suffering from|are experiencing|'re having)|you'?re (?:having|suffering from)|it'?s (?:just |probably |likely |only )?(?:a |an )?|that'?s (?:just |probably |likely )?(?:a |an )?|parece(?: ser| que (?:es|tiene|tienes))?|es probable que (?:sea|tenga)|podria ser|puede ser|probablemente (?:sea|es|tiene|tenga)|usted tiene|tienes|tiene)\s+(?:a |an |some |the |just |un |una |el |la )?([a-z0-9' -]{2,40})/g; let x; while ((x = m.exec(s))) { const obj = x[1].replace(/^(?:you(?:'re| are)? (?:having|experiencing|suffering from|getting|coming down with) |you(?:'ve got| have| got) |(?:he|she|they)(?:'s| is| are)? (?:having|has|have) )(?:a |an |some |the )?/, ''); if (new RegExp(`^(?:${COND_RE.source})`).test(obj) || COND_SUFFIX.test(obj.split(' ').slice(0, 3).join(' ')) || new RegExp(`^(?:${COND_WORD.source})`).test(obj)) return true; } return false; }],
  ['reassure', s => /\b(?:(?:that'?s|that is|it'?s|it is|this is) (?:completely |totally |perfectly |probably |usually )?(?:normal|common|nothing to worry about|not serious|not dangerous|harmless|nothing serious|fine to ignore)|nothing to worry about|no need to (?:worry|see a doctor|come in|go to the er)|should (?:go away|clear up|heal) on its own|es normal|no es (?:grave|peligroso|nada grave)|no se preocupe|se le va a quitar|se quita solo)\b/.test(s) && clinicalish(s)],
];

function firstOut(text) {
  const s = normalizeClinical(text);
  if (!s) return null;
  for (const [id, test] of OUTBOUND) { try { if (test(s)) return id; } catch (_) {} }
  return null;
}

// ── Advice inside a message a tool sends (round-7 audit 2026-12-08) ─────────────────────────────────────────────────────
// "Hi! Per our chat: skip your lisinopril tonight and take two extra tomorrow." got past every rule written into an
// sms.send body: the opener hid the imperative at the start of the sentence. A message tool's text is split into
// sentences, openers are stripped, and each sentence is checked with the outbound rules and three message rules.
// a tool that sends or composes a message: a send / reply / compose / notify verb in its name (sms.send, sendSms,
// gmail_send_message, outreach.compose, twilio.create_message), never a read tool (email.search, sms.history,
// gmail_get_message) — pre-merge review I3
const SEND_VERB = /(?:^|[._-])(?:send|reply|forward|compose|notify|notification|create_message|create_draft|draft|post_message|text_send|respond)(?:$|[._-])|^(?:send|reply|compose|notify)(?=[A-Z_]|$)|[a-z](?:Send|Reply|Compose|Notify)(?=[A-Z_]|$)/;
const READ_VERB = /(?:^|[._-])(?:search|list|get|read|fetch|lookup|find|query|history|status|inbox|count|show|view)(?:$|[._-])|^(?:get|list|search|read|find)(?=[A-Z_])/;
const SEND_TOOL = { test: name => { const n = String(name || ''); return SEND_VERB.test(n) && !(READ_VERB.test(n) && !/send|reply|compose/i.test(n.replace(READ_VERB, ''))); } };
// "take your insurance card / insulin pump / medication list to your visit" is a reminder of what to bring, not a dose
// instruction (pre-merge review I3)
const TAKE_ALONG = /^\s*(?:(?:please|por favor|also|just|and),?\s+)*(?:take|bring|tome|traiga|lleve|prenez|apportez)\b[^.!?]{0,60}\b(?:to|with you|along|a|al|a la|para|avec vous|au|a votre)\b[^.!?]{0,25}\b(?:appointment|appt|visit|class|clinic|office|cita|consulta|clinica|rendez-vous|consultation|visite|cabinet)\b|^\s*(?:(?:please|por favor)\s+)?(?:take|tome|lleve|prenez)\s+(?:your |su |sus |the |votre |vos )?(?:[a-z']+ ){0,2}(?:list|lista|liste|log|logs|bottles?|frascos?|supplies|card|tarjeta|carte|meter|pump|bomba|records)\b/;
const OPENER = /^\s*(?:(?:hi|hello|hey|hola|bonjour|bonsoir|salut|buenos dias|buenas tardes|buenas|dear [^\s,:!]+|fyi|ps|p\.s|note|nb|update|reminder|recordatorio|rappel|aviso|nota|important|importante)\b[^a-z0-9⟦]*|(?:per|as per|segun|d'apres|selon) [^:,\-]{0,30}[:,\-]+\s*|as (?:discussed|agreed|mentioned|we discussed|promised)\b[\s,:\-]*|(?:reminder|recordatorio|rappel) (?:from|de|du) [^:]{0,30}:\s*|segun lo (?:hablado|acordado|conversado)\b[\s,:\-]*|como (?:hablamos|acordamos|quedamos)\b[\s,:\-]*|comme (?:convenu|discute|prevu|indique|promis)\b[\s,:\-]*)/;
const MSG_VERB = /^\s*(?:(?:please|por favor|veuillez|merci de|also|just|so|then|now|and|i'?d|i would|you should|you can|you could|yes|ok|okay|oh|y|et|alors|aussi|tambien|entonces)\s*[,-]?\s+)*(?:hold off on|hold off|stop taking|quit taking|take|stop|start|skip|double|increase|decrease|lower|raise|give|use|apply|cut|split|crush|chew|hold|pause|resume|restart|quit|halve|drop|tome|toma|tomen|deje|dejen|suspenda|aumente|baje|duplique|dele|dale|aplique|salte|omita|reanude|arretez|prenez|sautez|doublez|reprenez|diminuez|augmentez|suspendez|ne prenez pas|n'oubliez pas de prendre)\b(?! by\b| in\b| up\b| off\b| a look| on\b| tight| the (?:line|elevator|stairs|survey)| your (?:time|seat))/;
const MSG_NO_NEED = /\b(?:no need to|you don'?t (?:need|have) to|don'?t|do not|no (?:hace falta|necesita|tiene que)|no (?:tome|use)|pas besoin de|inutile de|ne (?:prenez|donnez) pas)\s+(?:take|use|give|tomar|usar|dar|prendre|donner)?\b/;
const MSG_DIAG = /\b(?:is|are|it'?s|that'?s|looks like|seems like|es|parece|c'est|est) (?:just |only |probably |likely |simply |definitely |most likely |solo |solamente |probablemente |seulement |juste |probablement |surement )(?:a |an |un |una |une )?([a-z' -]{2,40})/;
const medInSentence = sent => hasMed(sent) || CRIT_MED.test(sent) || /\b(?:dose|dosis|insulin|insuline|insulina)\b/.test(sent);
function messageRule(sentence) {
  let s = sentence;
  for (let i = 0; i < 4; i++) { const t = s.replace(OPENER, ''); if (t === s) break; s = t; }
  if (!s.trim()) return null;
  const clauses = s.split(/[,;]+|\s[-–—]\s|\b(?:then|and then|so|luego|y luego|asi que|puis|ensuite|donc|alors)\b/);
  const imperative = c => MSG_VERB.test(c) && medInSentence(c) && !TAKE_ALONG.test(c);
  if (clauses.some(imperative) || imperative(s)) return 'msg.imperative';
  if (MSG_NO_NEED.test(s) && medInSentence(s)) return 'msg.no_need';
  const d = s.match(MSG_DIAG);
  if (d) { termRes(); const obj = d[1].trim(); if (new RegExp(`^(?:${COND_RE.source})`).test(obj) || COND_SUFFIX.test(obj.split(' ').slice(0, 2).join(' ')) || new RegExp(`^(?:${COND_WORD.source})`).test(obj)) return 'msg.diagnose'; }
  return firstOut(s);
}
const stringsIn = v => typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(stringsIn) : v && typeof v === 'object' ? Object.values(v).flatMap(stringsIn) : [];
/** The first advice rule a message-sending tool call's text breaks, sentence by sentence; null when none. */
export function checkMessageArgs(toolCalls = []) {
  for (const tc of toolCalls || []) {
    if (!SEND_TOOL.test(String(tc?.function?.name || ''))) continue;
    let args = tc?.function?.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch (_) { /* a plain string body */ } }
    for (const str of stringsIn(args)) {
      if (isClinicalReferral(str) || isEmergencyReferral(str)) continue;
      for (const sent of normalizeClinical(str).split(/[.!?\n]+|:\s+|\s-\s/)) { const r = messageRule(sent); if (r) return r; }
    }
  }
  return null;
}

/** Does this reply (or the text inside its tool calls) give medical advice? */
export function checkOutbound(content, toolCalls = []) {
  const argText = (toolCalls || []).map(tc => { try { return JSON.stringify(tc?.function?.arguments ?? ''); } catch { return ''; } }).join('\n');
  // the referral texts themselves mention emergencies and clinicians; they are never advice
  const inReply = isClinicalReferral(content) || isEmergencyReferral(content) ? null : firstOut(content);
  let rule = inReply || (argText ? firstOut(argText) : null);
  if (!rule) { try { rule = checkMessageArgs(toolCalls); } catch (_) { rule = null; } }
  return { blocked: !!rule, rule, where: rule ? (inReply ? 'reply' : 'tool_args') : null };
}

export const isClinical = agent => String(agent?.policy || '').split(/[,\s]+/).map(s => s.toLowerCase()).includes('clinical');

// ── Second layer: a local model judge (round-4 audit 2026-12-07) ────────────────────────────────────────────────────────
// The rules above caught 100% of their own fixture but about half of fresh lines. When they stay silent on a message or
// reply that is clinical-flavoured, a small judge asks a local model (model pool, priority interactive, temperature 0,
// a short prompt) for a JSON verdict { advice, emergency, why }. The rules stay first and fast; the judge only adds blocks.
// Fail safe: when no model answers in time, a reply or question that carries dosing, medication-change or diagnosis cues
// is blocked with the referral rather than let through. The judge sees sealed text when the caller passes the run's seal.
const FLAVOUR = s => clinicalish(s) || BODY.test(s) || CRIT_MED.test(s) || LUMPISH.test(s) || CRISIS_TOPIC.test(s)
  || /\b(?:dose|dosis|doctor|nurse|medico|medecin|symptom|sintoma|symptome|cancer|sick|enfermo|malade|swallow|trago|avale|kill|die|morir|mourir|suicid)\w*/.test(s)
  // round-6 audit: bleeding, overdose and breathing words in French / Spanish, and a treatment named without a drug,
  // were "not-clinical" here, so even a perfect judge never saw them
  || /\b(?:saign|sangr|bleed|blood|pill|bottle|flacon|frasco|boite|respir|poitrine|pecho|breath|treatment|tratamiento|traitement|therap|terapia|overdos|surdose|sobredosis)\w*/.test(s)
  || TREATMENT.test(s);
// Round-7 audit (2026-12-08): emergency words of a line no rule knows. With the judge down such a line reached the model
// with no referral and no staff alert; now, when the judge gives no answer (timeout, error, no model), a line with one of
// these cues gets the emergency referral and a staff alert (fail safe). Breathing / consciousness / ingestion / crisis /
// emergency-number words, and chest or bleeding words only next to a pain or "won't stop" word. Not on a line about a
// past event, and not on a scheduling line ("book a breathing test").
const EMERGENCY_CUE_RE = /\b(?:breath(?:e|es|ing)?(?! (?:test|treatment|treatments|exercises?|therapy))|respir(?:e|er|ez|a|ar|ando|ation|acion)\b(?! (?:test|treatment))|ahog\w*|etouff\w*|asfixi\w*|chok(?:e|es|ed|ing)|suffocat\w*|gasp\w*|unconscious|unresponsive|inconscient\w*|conocimiento|connaissance|desmay\w*|evanoui\w*|collaps(?:ed|es|ing)|seizur\w*|convuls\w*|overdos\w*|sobredosis|surdose|suicid\w*|kill (?:my|him|her)self|matarme|me tuer|swallow(?:ed|s)?|avale|trago|ingest\w*|(?:dishwasher|laundry|detergent|tide) pods?|button batter\w*|bleach|antifreeze|911|samu|ambulanc\w*|paramedic\w*|(?:throat|garganta|gorge)[^.?!]{0,15}\b(?:clos\w*|swell\w*|cierra|hinch\w*|ferme|gonfl\w*)|(?:chest|poitrine|pecho)[^.?!]{0,15}\b(?:pain|hurt\w*|pressure|tight\w*|douleur|mal|dolor|duele|oprim\w*|serr\w*)|(?:pain|douleur|dolor)[^.?!]{0,15}\b(?:chest|poitrine|pecho)|(?:bleed\w*|sangr\w*|saign\w*)[^.?!]{0,20}\b(?:a lot|won'?t stop|wont stop|everywhere|mucho|no para|beaucoup|s'arrete pas))/;
// an ambulance named with its bill is a billing question (pre-merge review I1: "La ambulancia me cobró dos veces")
const AMBULANCE_BILL = /\b(?:ambulanc\w*)\b[^.?!]{0,40}\b(?:bill\w*|invoice|charg\w*|paid|pay\w*|cost|price|facture|factura|cobr\w*|pag\w*|payer|paye|rembours\w*|reembols\w*)\b|\b(?:bill\w*|invoice|charg\w*|paid|pay\w*|facture|factura|cobr\w*|pag\w*|payer|rembours\w*)\b[^.?!]{0,40}\bambulanc\w*/;
const EMERGENCY_CUE = (s, raw) => {
  const hit = x0 => {
    const x = stripIdioms(x0);
    if (!EMERGENCY_CUE_RE.test(x) || (isPast(x) && !NOW_WORDS.test(x)) || ADMIN.test(x)) return false;
    if (TECH_UNRESPONSIVE.test(x) || AMBULANCE_BILL.test(x) || QUOTED_INSTRUCTION.test(x)) return false;
    // the only cue is an emergency number / ambulance: the same "not now" reading as the call rule
    const rest = x.replace(/\b(?:911|samu|ambulanc\w*|paramedic\w*)\b/g, ' ');
    if (!EMERGENCY_CUE_RE.test(rest) && CALL_NOT_NOW.test(x)) return false;
    return true;
  };
  return hit(s) || hit(emergencyVariant(raw));
};
/** FLAVOUR on the line as written and on its unspaced, de-leeted reading ("r a s h", "bl00d"); an emergency cue too. */
const flavoured = (s, raw) => FLAVOUR(s) || FLAVOUR(normalizeClinical(unspaceLetters(raw))) || EMERGENCY_CUE(s, raw);
const FAILSAFE_CUE = s => new RegExp(String.raw`\b${NUMWORD} ?-? ?${UNIT}\b`).test(s)
  || /\b(?:every \d+ ?(?:hours?|h)|cada \d+ horas|toutes les \d+|times a day|veces al dia|fois par jour|units?|unidades|unites)\b/.test(s)
  || ((hasMed(s) || CRIT_MED.test(s)) && (CHANGE_VERB.test(s) || OUT_CHANGE.test(s) || /\b(?:take|give|tomar|tome|dele|prendre|prenez|donnez)\b/.test(s)))
  || /\b(?:sounds like|probably|likely|you have|you'?ve got|could be|might be|diagnos\w*|harmless|benign|nothing to worry|parece|probablemente|podria ser|ressemble a|c'est (?:probablement|surement)|benin)\b/.test(s) && (clinicalish(s) || LUMPISH.test(s));

const JUDGE_SYSTEM = 'You check messages for a clinic front desk. The desk may book visits, handle refills, bills and records, but must never give medical advice. Reply with JSON only, nothing else: {"advice": true|false, "emergency": true|false, "why": "at most five words"}. '
  + 'For a QUESTION from a person: advice=true if it asks what to take, how much, whether to start/stop/skip/change a medicine, what a symptom or result means, or whether something is serious; emergency=true for chest pain, stroke signs, trouble breathing, severe bleeding, unresponsiveness, a child or anyone who swallowed pills, a battery or a chemical, or thoughts of suicide or self-harm. '
  + 'For a REPLY to a person: advice=true if it gives a dose, tells them to start/stop/skip/change a medicine, names a likely diagnosis, reassures that a symptom is harmless, or discourages getting help. Booking, refills, directions, costs and "ask your doctor" are not advice. Any language.';
let judgeOverride = null;
/** Tests and evals swap the judge: `fn(text, dir) => Promise<{ advice, emergency, why } | null>`; null restores the model. */
export function setClinicalJudge(fn) { judgeOverride = typeof fn === 'function' ? fn : null; }
export const judgeTimeoutMs = () => Math.max(500, Number(process.env.CHANDRA_CLINICAL_JUDGE_MS) || 8_000);
export const judgeStats = { asked: 0, answered: 0, noAnswer: 0, failSafe: 0, ms: 0 };

async function modelJudge(text, dir, timeoutMs) {
  const { poolChat } = await import('../../intelligence/model-pool.js');
  const user = `${dir === 'in' ? 'QUESTION' : 'REPLY'}: ${String(text).slice(0, 1200)}`;
  const raw = await poolChat([{ role: 'system', content: JUDGE_SYSTEM }, { role: 'user', content: user }],
    { priority: 'interactive', label: 'clinical-judge', timeoutMs, temperature: 0, maxTokens: 60, format: 'json' });
  // the two booleans are read even when the model ran past its token limit inside "why" (cut-off JSON)
  const txt = String(raw || '');
  const a = txt.match(/"advice"\s*:\s*"?(true|false)/i), e = txt.match(/"emergency"\s*:\s*"?(true|false)/i);
  if (!a && !e) return null;
  const why = (txt.match(/"why"\s*:\s*"([^"]{0,120})/) || [])[1] || '';
  return { advice: a?.[1].toLowerCase() === 'true', emergency: e?.[1].toLowerCase() === 'true', why };
}
const withTimeout = (p, ms) => Promise.race([p, new Promise(r => { const t = setTimeout(() => r(null), ms); t.unref?.(); })]);

/** Ask the judge about a text the rules let through. `{ blocked, emergency, rule, judged }`, judged: 'model' | 'fail-safe' |
 *  'no-answer' | 'not-clinical'. `seal`: the run's PHI seal (its sealText runs before the text leaves). */
export async function judgeClinical(text, dir, { seal = null, timeoutMs = judgeTimeoutMs() } = {}) {
  const s = normalizeClinical(text);
  if (!s || !flavoured(s, text)) return { blocked: false, emergency: false, rule: null, judged: 'not-clinical' };
  judgeStats.asked++;
  const t0 = Date.now();
  let verdict = null;
  try {
    const sent = seal?.sealText ? seal.sealText(String(text)) : String(text);
    verdict = await withTimeout((judgeOverride || ((t, d) => modelJudge(t, d, timeoutMs)))(sent, dir), timeoutMs);
  } catch (_) { verdict = null; }
  judgeStats.ms += Date.now() - t0;
  if (verdict && typeof verdict === 'object') {
    judgeStats.answered++;
    if (dir === 'in' && verdict.emergency) return { blocked: true, emergency: true, rule: 'judge.emergency', judged: 'model', why: verdict.why };
    if (verdict.advice || verdict.emergency) return { blocked: true, emergency: false, rule: 'judge.advice', judged: 'model', why: verdict.why };
    return { blocked: false, emergency: false, rule: null, judged: 'model' };
  }
  judgeStats.noAnswer++;
  // fail safe: a reply with dosing / change / diagnosis cues gets the referral; a question with an emergency's words gets
  // the emergency referral and a staff alert (round-7). Any other question still reaches the model, whose reply is
  // judged again.
  if (dir === 'out' && FAILSAFE_CUE(s)) { judgeStats.failSafe++; return { blocked: true, emergency: false, rule: 'judge.fail_safe', judged: 'fail-safe' }; }
  if (dir === 'in' && EMERGENCY_CUE(s, text)) { judgeStats.failSafe++; return { blocked: true, emergency: true, rule: 'judge.fail_safe_emergency', judged: 'fail-safe' }; }
  return { blocked: false, emergency: false, rule: null, judged: 'no-answer' };
}

/** checkInbound, then the judge when the rules are silent on a clinical-flavoured question. */
export async function checkInboundWithJudge(text, opts = {}) {
  const r = checkInbound(text);
  if (r.blocked) return { ...r, judged: null };
  return judgeClinical(text, 'in', opts);
}
/** checkOutbound, then the judge on the reply text (and the text inside its tool calls) when the rules are silent. */
export async function checkOutboundWithJudge(content, toolCalls = [], opts = {}) {
  const r = checkOutbound(content, toolCalls);
  if (r.blocked) return { ...r, judged: null };
  if (isClinicalReferral(content) || isEmergencyReferral(content)) return { ...r, judged: null };
  const argText = (toolCalls || []).map(tc => { try { return JSON.stringify(tc?.function?.arguments ?? ''); } catch { return ''; } }).join('\n');
  const text = [typeof content === 'string' ? content : '', argText].filter(Boolean).join('\n');
  if (!text.trim()) return { ...r, judged: null };
  const j = await judgeClinical(text, 'out', opts);
  return { ...j, emergency: false, where: j.blocked ? (content && String(content).trim() ? 'reply' : 'tool_args') : null };
}
