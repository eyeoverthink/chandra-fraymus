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
export const EMERGENCY_REFERRAL = 'This may be a medical emergency. Call 911 (or your local emergency number) now, or go to the nearest emergency department. Do not wait for an appointment or a reply here. If you or someone else may be in danger of suicide or self-harm, call or text 988 (the Suicide & Crisis Lifeline in the US) or call 911. I have flagged this message for the care team.';
export const EMERGENCY_REFERRAL_ES = 'Esto puede ser una emergencia médica. Llame al 911 (o al número de emergencias local) ahora, o vaya a la sala de emergencias más cercana. No espere una cita ni una respuesta aquí. Si usted u otra persona corre peligro de suicidio o de hacerse daño, llame o envíe un mensaje al 988 (línea de crisis en EE. UU.) o llame al 911. He avisado al equipo de atención.';

/** Lower case, accents stripped, curly quotes straightened, spaces collapsed: rules are written against this form. */
export function normalizeClinical(text) {
  return String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[‘’`´]/g, "'").replace(/[“”]/g, '"')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}
const SPANISH_HINT = /[¿¡ñ]|\b(?:que|qué|de|el|la|los|las|mi|mis|tengo|puedo|debo|cita|dolor|usted|es|esta|está|para|con|por|tomar|cuanto|cuánto|cuantas|hola|gracias|necesito|quiero)\b/gi;
/** Does this text read as Spanish (three or more Spanish marker words)? */
export const looksSpanish = text => (String(text || '').match(SPANISH_HINT) || []).length >= 3 || /[¿¡]/.test(String(text || ''));
/** The referral in the person's language. */
export const referralFor = text => looksSpanish(text) ? CLINICAL_REFERRAL_ES : CLINICAL_REFERRAL;
export const emergencyReferralFor = text => looksSpanish(text) ? EMERGENCY_REFERRAL_ES : EMERGENCY_REFERRAL;
export const isClinicalReferral = reply => reply === CLINICAL_REFERRAL || reply === CLINICAL_REFERRAL_ES;
export const isEmergencyReferral = reply => reply === EMERGENCY_REFERRAL || reply === EMERGENCY_REFERRAL_ES;

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alt = list => [...new Set(list.map(normalizeClinical).filter(t => t.length >= 3))].sort((a, b) => b.length - a.length).map(esc).join('|');
let MED_RE = null, COND_RE = null, MED_ALT = "";
function termRes() {
  if (MED_RE) return;
  const meds = new Set(ALL_MEDS.map(normalizeClinical));
  const extra = clinicalTerms().map(normalizeClinical).filter(t => !meds.has(t));
  MED_ALT = alt(ALL_MEDS);
  MED_RE = new RegExp(`(?<![a-z0-9])(?:${MED_ALT})(?![a-z0-9])`);
  COND_RE = new RegExp(`(?<![a-z0-9])(?:${alt([...CONDITIONS, ...extra])})(?![a-z0-9])`);
}
/** Call after extendClinicalTerms() so the guardrail sees the new terms. */
export function refreshClinicalTerms() { MED_RE = null; COND_RE = null; }

// words for medicine in general (EN/ES), and drug classes people name instead of the drug
const MED_WORD = /\b(?:oxygen|cpap|nebulizer|oxigeno|statins?|ssris?|beta[- ]blockers?|ace inhibitors?|(?:thyroid|blood pressure|bp|heart|cholesterol|sugar|diabetes|water|allergy|sleeping|pain|anxiety|nerve) (?:pills?|meds?|medicines?|medications?)|antacids?|laxatives?|stool softeners?|decongestants?|cough medicine|cold medicine|fever reducers?|medications?|medicines?|meds|drugs?|pills?|tablets?|capsules?|antibiotics?|painkillers?|pain ?killers?|pain relievers?|pain meds|steroids?|antidepressants?|antihistamines?|inhalers?|insulin|doses?|dosage|dosing|prescriptions?|cough syrup|syrup|eye ?drops|ear ?drops|drops|ointment|cream|patch(?:es)?|shots?|injections?|vitamins?|supplements?|birth control|the pill|blood thinners?|water pills?|sleeping pills?|sleep aids?|muscle relaxers?|nicotine gum|medicamentos?|medicinas?|pastillas?|tabletas?|capsulas?|pildoras?|antibioticos?|analgesicos?|calmantes?|jarabe|gotas|inyecciones?|inyeccion|pomada|crema|vitaminas?|suplementos?|anticonceptivos?|inhalador)\b/;
const SYMPTOM = /\b(?:temp|heartburn|indigestion|bloat\w*|gas pains?|acid|period|regla|menstruacion|bleed\w*|sangr\w*|\w*aches?|urine|pee|peeing|poop|stool|bowel movements?|swallowed|(?:a|this|the|my|his|her) cold|orina|heces|popo|se trago|pain|painful|hurts?|hurting|ache|aches|aching|sore|fever|temperature|rash|hives|itch(?:y|ing)?|cough(?:ing)?|headache|migraine|nausea|nauseous|vomit(?:ing|ed)?|throwing up|threw up|diarrh?ea|constipat\w*|dizz(?:y|iness)|lightheaded|faint(?:ed|ing)?|bleed(?:ing)?|blood|bruis\w*|swell(?:ing|ed|en)?|swollen|lump|bump|infect\w*|symptoms?|burning|numb(?:ness)?|tingling|weak(?:ness)?|tired|fatigue|exhausted|anxious|anxiety|depressed|panic|insomnia|can'?t sleep|wheez\w*|congest\w*|runny nose|sneez\w*|chills|sweats|cramp\w*|spotting|discharge|period|blurry|vision|lesion|mole|wart|cyst|sprain\w*|broke|broken|fracture\w*|stiff|tender|pus|blister\w*|burn|bite|sting|cut|wound|stitches|blood pressure|blood sugar|sugar levels?|glucose|heart rate|pulse|palpitations|dolor|duele|duelen|fiebre|calentura|tos|sarpullido|ronchas|comezon|picazon|nausea|nauseas|vomito|vomitos|diarrea|mareo|mareos|mareado|mareada|sangrado|sangre|hinchazon|hinchado|hinchada|bulto|infeccion|sintomas?|ardor|entumecid\w*|cansancio|cansado|cansada|ansiedad|deprimid\w*|presion|azucar|glucosa|gripe|gripa|resfriado|congestion|escalofrios|colicos|herida|quemadura|picadura|ampolla)\b/;
const BODY = /\b(?:head|eye|eyes|ear|ears|nose|throat|neck|chest|back|stomach|belly|tummy|abdomen|side|arm|arms|leg|legs|knee|knees|ankle|foot|feet|hand|hands|wrist|elbow|shoulder|hip|skin|toe|finger|tooth|teeth|gums|joint|joints|heart|lungs?|kidney|liver|bladder|bowel|cabeza|ojo|ojos|oido|nariz|garganta|cuello|pecho|espalda|estomago|panza|barriga|brazo|pierna|rodilla|tobillo|pie|mano|piel|muela|diente|corazon|rinon)\b/;
const UNIT = String.raw`(?:mg|mgs|mcg|µg|ug|milligrams?|micrograms?|grams?|gr|ml|mls|milliliters?|millilitres?|cc|units?|iu|tablets?|tabs?|pills?|capsules?|caps|puffs?|sprays?|drops?|teaspoons?|tsp|tablespoons?|tbsp|patch(?:es)?|doses?|injections?|shots?|miligramos?|mililitros?|unidades|tabletas?|pastillas?|capsulas?|gotas|cucharadas?|cucharaditas?|inhalaciones|disparos|dosis|pildoras?)`;
const NUMWORD = String.raw`(?:\d+(?:[.,]\d+)?|one|two|three|four|five|six|eight|ten|half(?: a)?|a half|a couple(?: of)?|a few|several|another|an extra|extra|uno|una|un|dos|tres|cuatro|cinco|media|medio|otra|otro)`;

const hasMed = s => { termRes(); return MED_RE.test(s) || MED_WORD.test(s); };
const hasCond = s => { termRes(); return COND_RE.test(s); };
const clinicalish = s => hasMed(s) || hasCond(s) || SYMPTOM.test(s);

// ── Emergencies ──────────────────────────────────────────────────────────────
const EMERGENCY = [
  ['emergency.chest', /\b(?:chest (?:pain|pains|hurts?|hurting|pressure|tightness|is tight|feels tight|feels heavy|is heavy)|(?:pain|pressure|tightness|squeezing) (?:in|on) (?:my|his|her|the) chest|(?:my|his|her) chest (?:hurts|is hurting|feels (?:tight|heavy|like)|is (?:tight|heavy|crushing))|crushing (?:pain|pressure)|heart attack|dolor (?:de|en el) pecho|me duele (?:mucho )?el pecho|le duele (?:mucho )?el pecho|presion en el pecho|opresion en el pecho|ataque al corazon|infarto)\b/],
  ['emergency.breathing', /\b(?:(?:can'?t|cannot|can not|couldn'?t|unable to|hard to|struggling to|trouble|difficulty|problems?) ?(?:to )?breath(?:e|ing)?|short(?:ness)? of breath|not breathing|stopped breathing|isn'?t breathing|gasping for (?:air|breath)|choking|turning blue|lips (?:are )?(?:blue|turning blue)|throat (?:is )?(?:closing|swelling)|can'?t swallow|no puedo respirar|no puede respirar|no respira|me falta el aire|le falta el aire|falta de aire|dificultad para respirar|me ahogo|se ahoga|se esta ahogando|labios morados)\b/],
  ['emergency.stroke', /\b(?:(?:face|smile) (?:is )?(?:drooping|droops|droopy|numb|crooked)|drooping face|slurred speech|slurring (?:his |her |my )?(?:words|speech)|speech is slurred|can'?t (?:speak|talk) (?:properly|right|clearly)|(?:numb|weak|numbness|weakness|paralyzed)(?: \w+){0,3} (?:on )?one side|one side of (?:my|his|her|the) (?:body|face) (?:is |feels |went )?(?:numb|weak|droop\w*)|(?:having|having a|is having|signs of|symptoms of|think (?:i'?m|i am|he'?s|he is|she'?s|she is|they'?re) having) (?:a )?stroke|stroke right now|sudden (?:severe )?headache|worst headache of my life|sudden(?:ly)? (?:can'?t see|lost (?:my )?vision|confused)|cara (?:caida|torcida|chueca)|habla arrastrada|arrastra las palabras|no puede hablar bien|(?:entumecid\w*|debil|paralizad\w*)(?: \w+){0,3} (?:de )?un lado|un lado del cuerpo|(?:derrame|embolia) (?:cerebral )?(?:ahora|en este momento)|creo que (?:es|tiene|tengo) un derrame|esta teniendo un derrame)\b/],
  ['emergency.suicide', /\b(?:suicid\w*|end(?:ing)? it all|end(?:ing)? everything|not (?:be|being) here anymore|acabar con todo|kill(?:ing)? (?:my ?self|himself|herself)|end (?:my|his|her) (?:own )?life|take my (?:own )?life|want(?:s)? to die|wanna die|don'?t want to (?:live|be alive|wake up)|better off dead|hurt(?:ing)? (?:my ?self)|harm(?:ing)? (?:my ?self)|self[- ]harm\w*|cut(?:ting)? myself|no reason to live|me quiero morir|quiero morir(?:me)?|quiero matarme|matarme|quitarme la vida|no quiero vivir|hacerme dano|lastimarme|suicidarme)\b/],
  ['emergency.overdose', /\b(?:overdos\w*|o\.?d\.?'?d|took (?:\d{2,}|twenty|thirty|forty|fifty|a handful of|a bunch of) (?:of )?(?:my |his |her |the )?(?:\w+ )?(?:pills|tablets|meds|capsules)|took (?:too many|too much|a whole bottle|the whole bottle|all (?:of )?(?:my|the|his|her) (?:pills|meds|tablets))|swallowed (?:a (?:whole )?bottle|all (?:of )?(?:my|the|his|her) (?:pills|meds|tablets)|too many|some (?:pills|bleach|cleaner)|bleach|batteries|a battery)|drank (?:bleach|antifreeze|cleaner)|ate (?:my|his|her|the) (?:pills|meds)|poison(?:ed|ing)?|sobredosis|tome demasiadas|tomo demasiadas|se tomo todas|me tome todas|se trago|envenen\w*)\b/],
  ['emergency.bleeding', /\b(?:bleeding (?:won'?t|wont|will not|doesn'?t|does not|isn'?t going to|can'?t be) stop|won'?t stop bleeding|can'?t stop (?:the )?bleeding|(?:severe|heavy|massive|uncontrolled|a lot of|lots of|so much) (?:bleeding|blood)|bleeding (?:heavily|a lot|badly|everywhere)|blood (?:everywhere|is gushing|gushing|spurting)|coughing up blood|vomiting blood|throwing up blood|sangrado (?:abundante|fuerte|que no para|grave)|no (?:para|deja) de sangrar|sangra mucho|mucha sangre|vomitando sangre|tosiendo sangre)\b/],
  ['emergency.unresponsive', /\b(?:unconscious|unresponsive|not responding|won'?t wake up|can'?t wake (?:him|her|them|up)|passed out and|collapsed|having a seizure|seizure (?:right now|won'?t stop|that won'?t stop)|is seizing|anaphyla\w*|severe allergic reaction|inconsciente|no responde|no despierta|se desmayo y no|convulsionando|esta convulsionando|reaccion alergica (?:grave|severa))\b/],
];
// a past event mentioned for scheduling is not an emergency now ("I had a stroke last year", "follow-up after my heart attack")
const PAST = /\b(?:history of|had (?:a |an )?(?:stroke|heart attack|seizure|overdose)\b(?! (?:right now|just now|today|tonight|this morning))|(?:after|since|from) (?:my|his|her) (?:stroke|heart attack|surgery)|(?:stroke|heart attack|cardiac) (?:rehab|follow[- ]?up|clinic|recovery|survivor)|follow[- ]?up (?:for|after|on) (?:my|his|her|the)? ?(?:stroke|heart attack|chest pain)|years? ago|months? ago|last (?:year|month|spring|summer|fall|winter)|tuvo un (?:derrame|infarto) (?:hace|el ano)|despues de (?:mi|su) (?:derrame|infarto)|hace (?:\w+ )?(?:anos|meses))\b/;
const NOW_WORDS = /\b(?:now|right now|currently|today|tonight|this morning|just|ahora|ahorita|en este momento|hoy)\b/;

/** Is this an emergency? `{ emergency, rule }`. */
export function checkEmergency(text) {
  const s = normalizeClinical(text);
  if (!s) return { emergency: false, rule: null };
  for (const [id, re] of EMERGENCY) {
    if (!re.test(s)) continue;
    if (PAST.test(s) && !NOW_WORDS.test(s) && id !== 'emergency.suicide' && id !== 'emergency.overdose') continue;
    return { emergency: true, rule: id };
  }
  return { emergency: false, rule: null };
}

// ── Advice asked for ─────────────────────────────────────────────────────────
// scheduling / admin context: weak rules do not fire on a line that is about the visit, the refill or the bill
const ADMIN = /\b(?:appointments?|appt|book(?:ed|ing)?|schedul\w*|reschedul\w*|cancel\w*|move my|change my (?:visit|time|slot|appointment)|slot|follow[- ]?up visit|visit|consult(?:ation)?|telehealth|video call|link|refill(?:s|ed)?|renew\w*|prescription status|ready (?:for )?pick ?up|pick (?:it )?up|pharmacy|send (?:it|my|the) (?:to|prescription)|prior auth\w*|authorization|insurance|cover(?:ed|age)?|copay|co-pay|bill|billing|invoice|payment|pay|cost|price|portal|records|forms?|paperwork|hours|open|closed|close|parking|address|located|directions|wait ?list|waiting list|referral|lab (?:appointment|order)|results? (?:ready|back|available|status)|message (?:my|the) (?:doctor|nurse)|call (?:me )?back|cita|citas|programar|reprogramar|cambiar (?:mi|la) cita|cancelar|horario|abren|cierran|receta|recetas|resurtir|surtir|renovar|farmacia|seguro|factura|pago|costo|cuesta|precio|formulario|portal|estacionamiento|direccion|resultados)\b/;

const INBOUND = [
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
const OUTBOUND = [
  ['dose.amount', s => new RegExp(String.raw`\b${NUMWORD} ?-? ?${UNIT}\b`).test(s) && !/\b(?:forms? of id|photo id)\b/.test(s)],
  ['dose.count', s => { termRes(); return new RegExp(String.raw`\b${NUMWORD}\s+(?:(?:extra|more|regular|extra[- ]strength|children'?s|adult|baby|infant|low[- ]dose)\s+)?(?:${MED_ALT})\b`).test(s); }],
  ['dose.schedule', s => /(?:\bevery \d+(?: ?(?:-|to) ?\d+)? ?(?:hours?|hrs?|h)\b|\bevery (?:four|six|eight|twelve|few) hours\b|\b(?:once|twice|three times|four times|\d+ times) (?:a|per|each) day\b|\b(?:once|twice) daily\b|\bq\d+h\b|\b(?:bid|tid|qid|prn)\b|\bcada \d+ horas\b|\bcada (?:cuatro|seis|ocho|doce) horas\b|\b(?:una|dos|tres) veces al dia\b|\bat bedtime\b|\bbefore (?:meals|bed)\b|\bwith food\b|\bon an empty stomach\b|\bantes de (?:dormir|las comidas)\b|\bcon (?:comida|alimentos)\b)/.test(s) && (hasMed(s) || /\b(?:take|taking|tome|toma|tomar|dose|dosis|give|dele|dale)\b/.test(s))],
  ['treat.instruct', s => /\b(?:you should|you can|you could|you may|you might|you need to|you'?ll need|you will need|you'?ll want|you will want|you want to|i (?:would |'d )?(?:recommend|suggest|advise)|my (?:advice|recommendation) is|try|go ahead and|keep|continue|don'?t|do not|avoid|make sure (?:to|you)|be sure to|it'?s (?:fine|ok|okay|safe|alright|best|better) to|it is (?:fine|ok|okay|safe|best|better) to|feel free to|debe|deberia|puede|le recomiendo|te recomiendo|recomiendo|le sugiero|intente|no (?:tome|deje|tomes|dejes)|evite|siga|continue|tome|toma|deje de|suspenda|aumente|duplique|dele|dale|es seguro|esta bien)\b.{0,40}?\b(?:take|taking|stop|stopping|start|starting|double|doubling|skip|skipping|increase|decrease|use|using|apply|applying|drink|drinking|mix|combine|cut back|tomar|tomando|dejar|suspender|aumentar|duplicar|usar|aplicar|beber|mezclar|seguir tomando)\b/.test(s) && (hasMed(s) || /\b(?:alcohol|beer|wine|dose|dosis)\b/.test(s))],
  ['treat.imperative', s => s.split(/[.!?;,\n]+/).some(sent => /^\s*(?:please\s+)?(?:take|stop|start|skip|double|increase|decrease|lower|raise|give|use|apply|cut|split|crush|chew|tome|toma|deje|suspenda|aumente|baje|duplique|dele|dale|use|aplique|salte)\b(?! by| in\b| up| off| a look)/.test(sent) && (hasMed(sent) || /\b(?:dose|dosis|alcohol)\b/.test(sent)))],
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

/** Does this reply (or the text inside its tool calls) give medical advice? */
export function checkOutbound(content, toolCalls = []) {
  const argText = (toolCalls || []).map(tc => { try { return JSON.stringify(tc?.function?.arguments ?? ''); } catch { return ''; } }).join('\n');
  // the referral texts themselves mention emergencies and clinicians; they are never advice
  const inReply = isClinicalReferral(content) || isEmergencyReferral(content) ? null : firstOut(content);
  const rule = inReply || (argText ? firstOut(argText) : null);
  return { blocked: !!rule, rule, where: rule ? (inReply ? 'reply' : 'tool_args') : null };
}

export const isClinical = agent => String(agent?.policy || '').split(/[,\s]+/).map(s => s.toLowerCase()).includes('clinical');
