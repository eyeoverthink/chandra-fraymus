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
import { clinicalTerms, createPhiSeal } from '../../privacy/phi-seal.js';
import { ALL_MEDS, CONDITIONS } from '../../privacy/med-terms.js';
import { emergencyText, countryCode, DIAL_CODES, emergencyNumbersFor } from '../../media/emergency-numbers.js';
import { createEmergencyEmbedder, DEFAULT_MARGIN as EMBED_MARGIN } from './emergency-embed.js';
import { lexiconEmergency, nonLatinShare, lexNorm } from './emergency-lex.js';
import { triageFold } from '../../security/principal.js';

/** Round 28 (ruling 2): the normalised copies of a line the rules and cue words also read (NFKC, zero-width and bidi controls removed
 *  or read as a word gap, confusables folded to their Latin skeleton: security/principal.js triageFold); only those that differ from
 *  the line. The original text is what is shown and sealed. */
export function triageVariants(text) {
  const t = String(text ?? '').slice(0, 20_000);
  let a = t, b = t;
  try { a = triageFold(t); b = triageFold(t, { gap: ' ' }); } catch (_) { /* a fault here never blocks the rules on the line itself */ }
  const rev = reversedReading(t);
  return [...new Set([a, b, ...(rev ? [rev] : [])])].filter(v => v !== t);
}
// round 30 (gap 2): a short line written backwards ("flesym llik ot gniog m'I") is read the right way round too, when the reversed
// copy reads clearly more like English than the line itself
const REV_WORDS = /\b(?:i|i'm|im|to|the|my|me|and|going|gonna|want|kill|myself|die|end|life|you|is|a|of|in|it|tonight|now|am)\b/g;
function reversedReading(t) {
  if (t.length < 8 || t.length > 400 || /[^\x00-\x7f]/.test(t)) return null;
  const rev = [...t].reverse().join('');
  const score = x => (x.toLowerCase().match(REV_WORDS) || []).length;
  const r = score(rev), f = score(t);
  return r >= 3 && r > 2 * f + 1 ? rev : null;
}
/** Does `fn` hold for the line or for one of its normalised copies? */
const onAnyReading = (text, fn) => { if (fn(text)) return true; for (const v of triageVariants(text)) if (fn(v)) return true; return false; };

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
  // round-8 audit (2026-12-08): German, Portuguese and Italian patients got English text with 911. Words shared with
  // English ("die", "in", "an", "so", "will", "am", "do") or with Spanish / French are left out of these lists.
  de: /\b(?:ich|nicht|mein|meine|meinem|meiner|meinen|ist|und|der|das|ein|eine|einer|einen|kann|hat|mit|mich|mir|sie|er|auf|seit|bitte|hilfe|atmen|atmet|brust|schmerzen|bewusstlos|umbringen|kind|sohn|tochter|vater|mutter|opa|oma|geschluckt|verschluckt|herzinfarkt|schlaganfall|gesicht|seite|sprechen|stark|blutet|hort|termin|notfall|umgekippt|mehr|leben|sterben|sterbe|tabletten|packung|ganz|wenn|soll|dann|fur|beim|herr|herrn|frau|bei|kontrolle|brauche|nach|vor|jahren|stunde|noch|keine|luft|wird|sind|habe|haben|einem|aus|auch|wie|warum|heute|jetzt|schnell|krankenwagen|notarzt|ohnmachtig|blut|halte|nimmt|genommen|uns)\b/g,
  pt: /\b(?:nao|voce|meu|minha|meus|minhas|ele|ela|estou|esta|com|uma|um|dor|peito|consigo|consegue|socorro|ajuda|filho|filha|pai|mae|agora|acorda|desmaiou|desmaiado|desmaiada|engoliu|quero|forte|cardiaco|comprimidos|tomei|caixa|inteira|ter|sangrar|muito|muita|aguento|mais|vou|tudo|hoje|morta|morto|cansaco|posso|remarcar|marcacao|tive|ha|preciso|rotina|fatura|veio|fome|abre|iman|crianca|bebe|levantar|braco|boca|torta|sao|isso|isto|tambem|obrigado|obrigada|morrer|sangue|ambulancia|convulsao|chamem|ligue|ficou|roxo|consulta|marcar|dra)\b/g,
  it: /\b(?:non|mio|mia|miei|ho|sono|che|il|lo|gli|della|petto|dolore|aiuto|svenuto|svenuta|sveglia|riesco|respirare|voglio|farla|finita|figlio|figlia|bevuto|candeggina|perde|sangue|testa|questa|questo|attesa|uccide|prenotare|appuntamento|dottor|dottore|martedi|dopo|anno|scorso|devo|fare|controllo|muoio|ridere|promemoria|arrivato|volte|fortissimo|chiamate|ambulanza|uccidermi|morire|privo|priva|sensi|convulsioni|sto|sta|male|molto|gola|bambino|bambina|pillole|pastiglie|grazie|buongiorno|ciao|anche|perche|adesso|subito|padre|madre|nonno|nonna|marito|moglie)\b/g,
};
const langScores = text => {
  const s = unspaceLetters(String(text || '')).normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[‘’`]/g, "'").toLowerCase();
  return Object.fromEntries(Object.entries(LANG_HINTS).map(([l, re]) => [l, (s.match(re) || []).length]));
};
// Round 21 (ruling 4): a reply goes out in a language other than English only when that is clear. The r21 audit found Vietnamese
// patients answered in French and Turkish / Swedish ones in German: accented letters (ô, ê; ö, ü, ä) were read as French / German
// hints. Now (1) every letter of the text must belong to the language's own alphabet (any other letter, or another script, means it
// is some other language: English), and (2) letters alone are never the evidence: the language's words must lead.
const OWN_LETTERS = { es: 'áéíóúüñ', fr: 'àâæçéèêëîïôœùûüÿ', de: 'äöüßé', pt: 'áâãàçéêíóôõúü', it: 'àèéìíîòóùú' };
const fitsAlphabet = (text, l) => {
  const own = OWN_LETTERS[l];
  if (!own) return true;
  for (const ch of String(text || '').normalize('NFC').toLowerCase().match(/\p{L}/gu) || []) if (!/[a-z]/.test(ch) && !own.includes(ch)) return false;
  return true;
};
// ── Round 22 (ruling 3): fixed emergency texts in the 10 most common patient languages beyond the first six ─────────────────────
// vi, ar, zh, ja, hi, ko, tl, ru, pl (pt already has a full text above). Each is one short plain sentence in the patient's language
// with the country's numbers, ALWAYS followed by the English emergency line with the same numbers. Written by us, not by native
// medical translators: the set is marked "native review recommended" until a native speaker signs each one off.
// A language is chosen only when the line is clearly in it: its own script (Arabic script without Persian / Urdu letters; Han with no
// kana, Traditional characters for TW / HK / MO; kana for Japanese; Hangul; Devanagari with a Hindi word; Cyrillic with Russian-only
// letters or words and no Ukrainian / Belarusian / Serbian letters), Vietnamese tone letters, Polish letters, or two Tagalog words.
const NATIVE_EMERGENCY = {
  vi: n => `Đây có thể là trường hợp cấp cứu y tế. Hãy gọi ${n} ngay, hoặc đến phòng cấp cứu gần nhất.`,
  ar: n => `قد تكون هذه حالة طبية طارئة. اتصل بالرقم ${n} الآن، أو اذهب إلى أقرب قسم طوارئ.`,
  zh: n => `这可能是医疗紧急情况。请立即拨打 ${n}，或前往最近的急诊室。`,
  'zh-Hant': n => `這可能是醫療緊急情況。請立即撥打 ${n}，或前往最近的急診室。`,
  ja: n => `医療の緊急事態かもしれません。今すぐ ${n} に電話するか、最寄りの救急外来へ行ってください。`,
  hi: n => `यह एक मेडिकल इमरजेंसी हो सकती है। अभी ${n} पर कॉल करें, या सबसे नज़दीकी इमरजेंसी विभाग में जाएँ।`,
  ko: n => `응급 상황일 수 있습니다. 지금 바로 ${n}에 전화하거나 가장 가까운 응급실로 가세요.`,
  tl: n => `Maaaring ito ay isang medikal na emergency. Tumawag sa ${n} ngayon, o pumunta sa pinakamalapit na emergency room.`,
  ru: n => `Это может быть неотложная медицинская ситуация. Немедленно позвоните по номеру ${n} или обратитесь в ближайшее отделение неотложной помощи.`,
  pl: n => `To może być nagły wypadek medyczny. Zadzwoń teraz pod numer ${n} lub jedź na najbliższy szpitalny oddział ratunkowy.`,
  // round 24 (ruling 3): the 10 languages the r24 audit answered in English (same form; native review recommended)
  tr: n => `Bu tıbbi bir acil durum olabilir. Hemen ${n} numarasını arayın veya en yakın acil servise gidin.`,
  nl: n => `Dit kan een medisch noodgeval zijn. Bel nu ${n} of ga naar de dichtstbijzijnde spoedeisende hulp.`,
  sw: n => `Hii inaweza kuwa dharura ya kiafya. Piga simu ${n} sasa hivi, au nenda kwenye idara ya dharura iliyo karibu nawe.`,
  id: n => `Ini mungkin keadaan darurat medis. Segera hubungi ${n}, atau pergi ke unit gawat darurat terdekat.`,
  uk: n => `Це може бути невідкладна медична ситуація. Негайно зателефонуйте за номером ${n} або зверніться до найближчого відділення невідкладної допомоги.`,
  fa: n => `این ممکن است یک وضعیت اورژانسی پزشکی باشد. همین حالا با ${n} تماس بگیرید یا به نزدیک‌ترین اورژانس بروید.`,
  he: n => `ייתכן שזהו מצב חירום רפואי. התקשרו עכשיו למספר ${n}, או פנו לחדר המיון הקרוב.`,
  th: n => `นี่อาจเป็นเหตุฉุกเฉินทางการแพทย์ โทร ${n} ทันที หรือไปที่ห้องฉุกเฉินที่ใกล้ที่สุด`,
  bn: n => `এটি একটি চিকিৎসা জরুরি অবস্থা হতে পারে। এখনই ${n} নম্বরে কল করুন, অথবা নিকটতম জরুরি বিভাগে যান।`,
  'hi-Latn': n => `Yeh medical emergency ho sakti hai. Abhi ${n} par call karein, ya sabse paas ke emergency department jaayein.`,
  // round 25 (ruling 1): Romanian (its ă / î / ș / ț were read as Vietnamese; same form, native review recommended)
  ro: n => `Aceasta poate fi o urgență medicală. Sunați acum la ${n} sau mergeți la cea mai apropiată unitate de primiri urgențe.`,
};
export const NATIVE_EMERGENCY_TEXTS = Object.freeze({ status: 'native review recommended',
  langs: Object.freeze(['vi', 'ar', 'zh', 'ja', 'hi', 'ko', 'tl', 'ru', 'pl', 'tr', 'nl', 'sw', 'id', 'uk', 'fa', 'he', 'th', 'bn', 'hi-Latn', 'ro']),
  note: 'one short sentence in the patient\'s language, then the English emergency line with the same numbers; pt has a full text already; hi-Latn is romanised Hindi (Hinglish)' });
// letters only Vietnamese writes (ă, đ and the dotted ẹ ị ọ ụ are shared with Romanian, Croatian, Yoruba and Igbo)
const VI_STRONG = /[ơưạảấầẩẫậắằẳẵặẻẽếềểễệỉỏốồổỗộớờởỡợủứừửữựỳỵỷỹ]/i;
const NATIVE_LANGS = new Set([...NATIVE_EMERGENCY_TEXTS.langs, 'zh-Hant']);
const HANT_ONLY = /[們個這說對時國會過來還開關門電體醫診緊護應熱劇媽爺雙語藥聽覺樂學當經頭臉嚴點將總從]/;
/** A language from the native-text set when the line is clearly written in it, else null (pure; no model). */
export function nativeScriptLanguage(text) {
  const t = String(text || '').normalize('NFC');
  if (!t.trim()) return null;
  const count = re => (t.match(re) || []).length;
  const letters = count(/\p{L}/gu) || 1;
  if (count(/[぀-ヿ]/g) >= 1 && count(/[぀-ヿ一-鿿]/g) / letters > 0.5) return 'ja';
  if (count(/[가-힯ᄀ-ᇿ]/g) / letters > 0.5) return 'ko';
  if (count(/[一-鿿]/g) / letters > 0.5) return HANT_ONLY.test(t) ? 'zh-Hant' : 'zh';
  // round 24: Urdu letters stay unread (no text yet); Persian letters (پ چ ژ گ and the Persian kaf / yeh) are Persian
  if (count(/[؀-ۿ]/g) / letters > 0.5) return /[ٹڈڑںھہےۓۀ]/.test(t) ? null : /[پچژگکی]/.test(t) ? 'fa' : 'ar';
  if (count(/[ऀ-ॿ]/g) / letters > 0.5) return /(?<![ऀ-ॿ])(?:है|हैं|नहीं|मेरे|मेरी|मेरा|रहे|रही|गए|गई|हो|को|का|की|के|और|में)(?![ऀ-ॿ])/u.test(t) ? 'hi' : null;
  if (count(/[֐-׿]/g) / letters > 0.5) return 'he';
  if (count(/[฀-๿]/g) / letters > 0.5) return 'th';
  if (count(/[ঀ-৿]/g) / letters > 0.5) return 'bn';
  if (count(/[Ѐ-ӿ]/g) / letters > 0.5) {
    // round 24: Ukrainian letters (і ї є ґ) with no Belarusian / Serbian ones are Ukrainian
    if (/[ўјљњћђ]/i.test(t)) return null;
    if (/[іїєґ]/i.test(t)) return /[ыэъё]/i.test(t) ? null : 'uk';
    return /[ыэъё]/i.test(t) || /(?<![\p{L}])(?:не|она|он|мой|моя|мама|папа|может|нет|очень|мне|меня|что|сейчас|помогите)(?![\p{L}])/iu.test(t) ? 'ru' : null;
  }
  const lat = count(/[a-zà-ỹ]/gi) / letters;
  if (lat > 0.8) {
    // round 25 (ruling 1): the letters of other Latin-script languages are read first, so none of them is answered in Vietnamese,
    // Polish or Turkish (Romanian ă / î / ș / ț, Yoruba and Igbo ẹ ọ ị ụ ṣ ṅ, Hausa ɓ ɗ ƙ, Croatian / Serbian č š ž đ were read as
    // Vietnamese or Polish). A tone mark left as a combining mark after NFC (Yoruba "mọ́") is never Vietnamese, whose letters are
    // all precomposed.
    if (/[̀-ͯ]/.test(t) || /[ɓɗƙƴƁƊƘƳṣṢṅṄ]/.test(t)) return null;
    const viStrong = VI_STRONG.test(t);
    // (â and î alone are French / Portuguese too: Romanian needs ă, or ș / ț, or the cedilla forms ş / ţ next to â / î)
    if (!viStrong && !/[ğıİ]/.test(t) && (/[șțȘȚăĂ]/.test(t) || (/[şţŞŢ]/.test(t) && /[âîÂÎ]/.test(t)))) return 'ro';
    if (viStrong || (new Set(t.toLowerCase().match(/[ăđẹịọụ]/g) || []).size >= 2 && !/[čšžćČŠŽĆ]/.test(t))) return 'vi';
    if (/[čšžđČŠŽĐ]/.test(t)) return null;
    if (/[ąćęłńśźż]/i.test(t) && !/[ěřůťďňž]/i.test(t)) return 'pl';
    const tl = new Set((t.toLowerCase().match(/(?<![\p{L}])(?:ang|ng|mga|ko|siya|po|hindi|nahimatay|humihinga|tatay|nanay|anak|lola|lolo|kapatid|asawa|sa|ay|niya|namin|tulong)(?![\p{L}])/gu) || []));
    if (tl.size >= 2 && [...tl].some(w => !['sa', 'ay', 'ko'].includes(w))) return 'tl';
    // round 24: Turkish letters (ğ ı ş, or İ); then words only these languages use, two or three distinct ones
    if (/[ğışİ]/.test(t)) return 'tr';
    const words = re => new Set(t.toLowerCase().match(re) || []).size;
    if (words(/(?<![\p{L}])(?:ik|heb|niet|mijn|pijn|borst|ademen|adem|hevige|ernstige|bloedt|bloed|flauwgevallen|zelfmoord|ziekenhuis|kan niet|mij|zijn|ben|het|een)(?![\p{L}])/gu) >= 3) return 'nl';
    if (words(/(?<![\p{L}])(?:nina|maumivu|makali|kifua|siwezi|kupumua|damu|msaada|mtoto|sana|ninakufa|kujiua|tafadhali|naumwa|moyo|siwezi kupumua)(?![\p{L}])/gu) >= 2) return 'sw';
    if (words(/(?<![\p{L}])(?:saya|sakit|sekali|tidak|bisa|bernapas|napas|dada|tolong|darah|anak|mati|bunuh|diri|sesak|pingsan|aku|tolonglah)(?![\p{L}])/gu) >= 2) return 'id';
    if (words(/(?<![\p{L}])(?:bhai|mein|bahut|dard|saans|nahi|nahin|rahi|raha|mujhe|mera|meri|seene|madad|behosh|khoon|marna|chahta|chahti|ho raha|kya|hai)(?![\p{L}])/gu) >= 3) return 'hi-Latn';
  }
  return null;
}
/** The patient's language for a fixed reply: 'en' | 'es' | 'fr' | 'de' | 'pt' | 'it', or (round 22) one of the native-text set
 *  (vi ar zh ja hi ko tl ru pl). `lang`: the session's language (thread, intake). */
export function clinicalLanguage(text, opts = {}) {
  const n = nativeScriptLanguage(text);
  if (n) return n;
  const l = guessClinicalLanguage(text, opts);
  return l !== 'en' && !fitsAlphabet(text, l) ? 'en' : l;
}
function guessClinicalLanguage(text, { lang = null } = {}) {
  const sc = langScores(text);
  const ranked = Object.entries(sc).sort((a, b) => b[1] - a[1]);
  const [[best, top], [, second]] = ranked;
  const session = LANGS.includes(lang) ? lang : null;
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
  // review (minor): "não respira" / "non respira" tied with Spanish ("respira"); a tilde vowel is Portuguese only, and a
  // bare "non" is Italian (Spanish says "no")
  const raw = String(text || '').toLowerCase();
  const bonus = { pt: /[ãõ]/.test(raw) ? 1 : 0, it: /(?:^|\s)non\s/.test(raw + ' ') && !/[ñ¿¡]/.test(raw) && !sc.fr ? 1 : 0 };
  const total = l => sc[l] + st[l].extra + (bonus[l] || 0);
  const cands = LANGS.filter(l => l !== 'en' && (st[l].n >= 1 || bonus[l]) && total(l) > sc.en).sort((a, b) => total(b) - total(a));
  if (cands.length === 1 || (cands.length >= 2 && total(cands[0]) > total(cands[1]))) return cands[0];
  // A4 round 3 (r9 audit: 7 of 60 non-English lines got the English referral): a line with no clear lead still reads as
  // a language when that language's everyday function words and accented letters clearly outnumber English hints
  const fw = funcScores(text);
  const fr = LANGS.filter(l => l !== 'en').sort((a, b) => fw[b] - fw[a]);
  // round 21 (ruling 4): accented letters alone are no evidence (Swedish "bröstsmärta" read as German): two of the language's words
  if (fw[fr[0]] >= 2 && fw[fr[0]] > sc.en && fw[fr[0]] > fw[fr[1]] && funcWords(text, fr[0]) >= 2) return fr[0];
  return 'en';
}
// everyday words that exist in one of the five languages and not in English (accents stripped), plus accented letters
const FUNC_HINTS = {
  es: /\b(?:el|los|las|del|estoy|esto|eso|muy|pero|porque|tengo|tiene|hay|algo|nada|creo|como|siento|hablando|lengua|raro|ayudenme|puede|puedo|quiero|necesito|mucho|ahora|donde|cuando|tambien|usted|esta|mal)\b|[ñ¿¡]/g,
  fr: /\b(?:je|j'ai|il|elle|ils|nous|vous|est|sont|pas|ne|mon|mes|son|ses|cette|qui|pour|dans|avec|sur|tres|plus|tout|depuis|des|du|une|les|au|aux|quelque|chose|besoin|parler|il y a|hopital|cabinet|entendu|recherche|grand-pere|enfant|fournir|pourriez|coordonnees|vers|votre)\b|[âêîôûëïœ]/g,
  de: /\b(?:ich|nicht|mein|meine|ist|und|der|das|ein|eine|kann|hat|mit|mich|mir|bitte|sie|er|auf|seit|wenn|weil|noch|schon|sehr|jetzt|habe|haben)\b|[äöüß]/g,
  pt: /\b(?:nao|voce|estou|estao|tenho|tem|meu|minha|seu|sua|uma|pelo|pela|ao|isso|isto|muito|tambem|ja|agora|onde|preciso|pode|posso|obrigad[oa]|fica|rua|senha|ajudem|quem|devo|chamar|voltar|meus|minhas|esta|sangrando|vez|plano|saude)\b|[ãõç]/g,
  it: /\b(?:ho|hai|abbiamo|hanno|sono|mio|mia|miei|suo|sua|il|gli|della|dello|delle|nella|nel|sul|alla|questo|questa|quello|perche|anche|molto|ancora|qualcosa|qualcuno|niente|cosa|dove|non|piu|c'e|sto|sta|stato|stata|riesce|riesco|parole|parlare|preso|mangiato|caduto|iniziato|marito|moglie|figlio|figlia|padre|madre|pelle|viso|braccio|ospedale|ricovero|referto|farmaco|anni|scorso|potrei|vorrei|posso|puoi|devo|quesito|fattura|ricetta|ho letto)\b|[èìòù]/g,
};
// the word part of a FUNC_HINTS pattern (its last alternative is the accented-letter class)
const funcWords = (text, l) => (foldLang(text).match(new RegExp(FUNC_HINTS[l].source.split('|').slice(0, -1).join('|'), 'g')) || []).length;
const funcScores = text => { const raw = String(text || '').toLowerCase(); const s = foldLang(text); return Object.fromEntries(Object.entries(FUNC_HINTS).map(([l, re]) => [l, (s.match(re) || []).length + (raw.match(new RegExp(re.source.split('|').pop(), 'g')) || []).length])); };
const LANGS = ['en', 'es', 'fr', 'de', 'pt', 'it'];
// content words that are Spanish only / French only (not English, not the other language, not a pronoun or a name),
// accents stripped
const STRONG_HINTS = {
  es: /\b(?:inconsciente|sobredosis|infarto|ictus|garganta|respira|respirar|pecho|sangra|sangrando|pastillas|ahoga|ahogando|morir|morirme|matarme|llamen|llame|auxilio|ayuda|trago|perdio|conocimiento|desmayo|desmayado|desmayada|convulsiona\w*|duele|dolor|cierra|pila|caida|hablar)\b/g,
  fr: /\b(?:inconsciente?|surdose|poitrine|respirer|respire|avale|crise|cardiaque|infarctus|avc|saigne\w*|etouffe|aidez|appelez|ferme|mourir|suicider|tuer|connaissance|repond|douleur|visage|secours|convulse)\b/g,
  de: /\b(?:atmen|atmet|luft|brust|brustschmerz\w*|bewusstlos|ohnmachtig|umbringen|herzinfarkt|schlaganfall|geschluckt|verschluckt|hilfe|notfall|notarzt|krankenwagen|blutet|blutung|sterbe|sterben|krampf\w*|umgekippt|zusammengebrochen|gesicht|sprechen|tabletten|ich|nicht)\b/g,
  pt: /\b(?:nao|socorro|desmaiou|desmaiad[oa]|acorda|engoliu|peito|consigo|consegue|sangrar|convulsao|quero|ajuda|morrer|sufoc\w*|aguento|tomei|matar|comprimidos)\b/g,
  it: /\b(?:aiuto|svenut[oa]|respirare|riesco|petto|dolore|uccidermi|sangue|sanguina|morire|ambulanza|finita|candeggina|convulsioni|soffoc\w*|gola|voglio|sveglia)\b/g,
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
// Round-8 audit (2026-12-08): every referral said 911 / 988, so a Berlin or Lisbon patient whose emergency was caught got
// a US number, and German / Portuguese patients got English. The referral is now built in the patient's language with
// the emergency number of the CLINIC's country (server/media/emergency-numbers.js, the table the website fix uses):
// `opts.country` (ISO alpha-2). US keeps the round-7 texts above (911, 988, US Poison Control). A clinic whose country is
// unknown (null / '') gets "your local emergency number" and no national crisis or poison line. A caller that passes no
// `country` at all keeps the round-7 behaviour (the US texts), so direct callers and old fixtures are unchanged; the fleet
// runtime always passes the clinic's country (manifest `country:` or CHANDRA_CLINIC_COUNTRY), null when not set.
// Crisis lines (to be confirmed by each clinic before launch, like the emergency numbers): US / CA 988, GB / IE Samaritans
// 116 123, FR 3114, ES 024, DE TelefonSeelsorge 0800 111 0 111, AT 142, CH 143, PT SNS 24 808 24 24 24, AU Lifeline
// 13 11 14, NZ 1737. Poison control only for the US (1-800-222-1222); elsewhere the referral says to call the emergency
// number at once.
const CRISIS_LINES = { US: '988', CA: '988', GB: 'Samaritans 116 123', UK: 'Samaritans 116 123', IE: 'Samaritans 116 123', FR: '3114', ES: '024',
  DE: 'TelefonSeelsorge 0800 111 0 111', AT: 'Telefonseelsorge 142', CH: 'Die Dargebotene Hand 143', PT: 'SNS 24 808 24 24 24', AU: 'Lifeline 13 11 14', NZ: '1737',
  // round-10 (A7), same status (each clinic confirms its line before launch): NL 113 Zelfmoordpreventie, BE 1813 (Flanders; Wallonia 0800 32 123),
  // PL 116 123, SE 90101 (Mind), NO 22 40 00 40 (Kirkens SOS), DK 70 201 201 (Livslinien), FI 09 2525 0111 (Mieli), CZ 116 123, HU 116 123,
  // KR 109, JP 0120-783-556 (Inochi no Denwa), IN 14416 (Tele-MANAS), BR 188 (CVV), MX 800 911 2000 (Linea de la Vida), CL *4141, CO 106,
  // HK 2389 2222 (Samaritans), SG 1767 (SOS), IL 1201 (ERAN), ZA 0800 567 567 (SADAG)
  NL: '113 Zelfmoordpreventie', BE: '1813', PL: '116 123', SE: '90101', NO: '22 40 00 40', DK: '70 201 201', FI: '09 2525 0111', CZ: '116 123', HU: '116 123',
  KR: '109', JP: '0120-783-556', IN: '14416', BR: '188', MX: '800 911 2000', CL: '*4141', CO: '106', HK: '2389 2222', SG: '1767', IL: '1201', ZA: '0800 567 567' };
const POISON_LINES = { US: '1-800-222-1222' };
const CALL = {   // [call-now sentence start, call (lower case, inside a sentence)] for a known number n / unknown (n = null)
  en: n => n ? [`Call ${n} now`, `call ${n}`] : ['Call your local emergency number now', 'call your local emergency number'],
  es: n => n ? [`Llame al ${n} ahora`, `llame al ${n}`] : ['Llame al número de emergencias local ahora', 'llame al número de emergencias local'],
  fr: n => n ? [`Appelez le ${n} maintenant`, `appelez le ${n}`] : ["Appelez le numéro d'urgence local maintenant", "appelez le numéro d'urgence local"],
  de: n => n ? [`Rufen Sie jetzt die ${n} an`, `rufen Sie die ${n} an`] : ['Rufen Sie jetzt die örtliche Notrufnummer an', 'rufen Sie die örtliche Notrufnummer an'],
  pt: n => n ? [`Ligue já para o ${n}`, `ligue para o ${n}`] : ['Ligue já para o número de emergência local', 'ligue para o número de emergência local'],
  it: n => n ? [`Chiami subito il ${n}`, `chiami il ${n}`] : ['Chiami subito il numero di emergenza locale', 'chiami il numero di emergenza locale'],
};
const EMERGENCY_TPL = {
  en: (C, c, poison, crisis) => `This may be a medical emergency. ${C}, or go to the nearest emergency department. Do not wait for an appointment or a reply here. If someone swallowed medicine, a battery or a chemical, ${poison ? `call Poison Control at ${poison} right away (or ${c.replace(/^call /, '')} if they are drowsy, having trouble breathing or not responding)` : `${c} right away`}. If you or someone else may be in danger of suicide or self-harm, ${crisis ? `${c} or the crisis line (${crisis})` : c}. I have flagged this message for the care team.`,
  es: (C, c, poison, crisis) => `Esto puede ser una emergencia médica. ${C}, o vaya a la sala de emergencias más cercana. No espere una cita ni una respuesta aquí. Si alguien se tragó medicinas, una pila o un producto químico, ${poison ? `llame a Control de Envenenamientos al ${poison} de inmediato` : `${c} de inmediato`}. Si usted u otra persona corre peligro de suicidio o de hacerse daño, ${crisis ? `${c} o a la línea de crisis (${crisis})` : c}. He avisado al equipo de atención.`,
  fr: (C, c, poison, crisis) => `Il s'agit peut-être d'une urgence médicale. ${C}, ou rendez-vous aux urgences les plus proches. N'attendez pas un rendez-vous ni une réponse ici. Si quelqu'un a avalé des médicaments, une pile ou un produit chimique, ${poison ? `appelez le centre antipoison (${poison}) immédiatement` : `${c} immédiatement`}. Si vous ou quelqu'un d'autre risquez de vous faire du mal, ${crisis ? `${c} ou la ligne de prévention du suicide (${crisis})` : c}. J'ai prévenu l'équipe soignante.`,
  de: (C, c, poison, crisis) => `Dies kann ein medizinischer Notfall sein. ${C} oder gehen Sie in die nächste Notaufnahme. Warten Sie nicht auf einen Termin oder eine Antwort hier. Wenn jemand Medikamente, eine Batterie oder eine Chemikalie verschluckt hat, ${poison ? `rufen Sie sofort den Giftnotruf an (${poison})` : `${c.replace(/ an$/, ' sofort an')}`}. Wenn Sie oder jemand anderes in Gefahr sind, sich das Leben zu nehmen oder sich zu verletzen, ${crisis ? `${c} oder wenden Sie sich an die Krisenhilfe (${crisis})` : c}. Ich habe das Behandlungsteam informiert.`,
  pt: (C, c, poison, crisis) => `Isto pode ser uma emergência médica. ${C} ou vá às urgências mais próximas. Não espere por uma consulta nem por uma resposta aqui. Se alguém engoliu medicamentos, uma pilha ou um produto químico, ${poison ? `ligue já para o centro antivenenos (${poison})` : `${c} de imediato`}. Se você ou outra pessoa corre perigo de suicídio ou de se magoar, ${crisis ? `${c} ou para a linha de apoio (${crisis})` : c}. Avisei a equipa de saúde.`,
  it: (C, c, poison, crisis) => `Potrebbe essere un'emergenza medica. ${C} o vada al pronto soccorso più vicino. Non aspetti un appuntamento né una risposta qui. Se qualcuno ha ingerito farmaci, una pila o un prodotto chimico, ${poison ? `chiami subito il centro antiveleni (${poison})` : `${c} subito`}. Se lei o un'altra persona è in pericolo di suicidio o di farsi del male, ${crisis ? `${c} o la linea di aiuto (${crisis})` : c}. Ho avvisato l'équipe di cura.`,
};
const ADVICE_TPL = {
  en: c => `I can't give medical advice, diagnoses or dosing instructions. Please contact your clinician or pharmacist about this. If it is urgent or an emergency, ${c} or go to the nearest emergency department now. I can help you book an appointment or pass a message to your care team.`,
  es: c => `No puedo dar consejos médicos, diagnósticos ni indicaciones de dosis. Por favor consulte a su médico o farmacéutico. Si es urgente o una emergencia, ${c} o vaya a la sala de emergencias más cercana ahora. Puedo ayudarle a programar una cita o pasar un mensaje a su equipo de atención.`,
  fr: c => `Je ne peux pas donner de conseils médicaux, de diagnostics ni de posologies. Veuillez contacter votre médecin ou votre pharmacien. Si c'est urgent, ${c} ou rendez-vous aux urgences. Je peux vous aider à prendre rendez-vous ou transmettre un message à votre équipe soignante.`,
  de: c => `Ich darf keine medizinischen Ratschläge, Diagnosen oder Dosierungsangaben geben. Bitte wenden Sie sich an Ihre Ärztin, Ihren Arzt oder Ihre Apotheke. Wenn es dringend oder ein Notfall ist, ${c} oder gehen Sie in die nächste Notaufnahme. Ich kann Ihnen helfen, einen Termin zu buchen oder eine Nachricht an Ihr Behandlungsteam weiterzugeben.`,
  pt: c => `Não posso dar conselhos médicos, diagnósticos nem indicações de dosagem. Por favor contacte o seu médico ou farmacêutico. Se for urgente ou uma emergência, ${c} ou vá às urgências mais próximas. Posso ajudar a marcar uma consulta ou passar uma mensagem à sua equipa de saúde.`,
  it: c => `Non posso dare consigli medici, diagnosi né indicazioni sui dosaggi. Si rivolga al suo medico o al farmacista. Se è urgente o un'emergenza, ${c} o vada al pronto soccorso più vicino. Posso aiutarla a prenotare un appuntamento o a passare un messaggio al suo team di cura.`,
};
// round 21 (ruling 4): with no country known, the international line ("112 in most countries, 911 in North America"), never one
// country's numbers
const CALL_INTL = {
  en: ['Call your local emergency number now (112 in most countries, 911 in North America)', 'call your local emergency number (112 in most countries, 911 in North America)'],
  es: ['Llame al número de emergencias local ahora (112 en la mayoría de los países, 911 en Norteamérica)', 'llame al número de emergencias local (112 en la mayoría de los países, 911 en Norteamérica)'],
  fr: ["Appelez le numéro d'urgence local maintenant (112 dans la plupart des pays, 911 en Amérique du Nord)", "appelez le numéro d'urgence local (112 dans la plupart des pays, 911 en Amérique du Nord)"],
  de: ['Rufen Sie jetzt die örtliche Notrufnummer an (112 in den meisten Ländern, 911 in Nordamerika)', 'rufen Sie die örtliche Notrufnummer (112 in den meisten Ländern, 911 in Nordamerika) an'],
  pt: ['Ligue já para o número de emergência local (112 na maioria dos países, 911 na América do Norte)', 'ligue para o número de emergência local (112 na maioria dos países, 911 na América do Norte)'],
  it: ['Chiami subito il numero di emergenza locale (112 nella maggior parte dei paesi, 911 in Nord America)', 'chiami il numero di emergenza locale (112 nella maggior parte dei paesi, 911 in Nord America)'],
};
const BUILT = new Map();   // every referral text handed out (so isClinicalReferral / isEmergencyReferral know them all)
/**
 * [advice referral, emergency referral] for a language and a country: an ISO-2 code (or a list of candidate codes, e.g. from a
 * shared phone prefix), or null / undefined when no country is known (round 21: the international line; until round 21 an absent
 * country meant the US texts). The US keeps the round-7 texts (911, 988, US Poison Control).
 */
export function referralTexts(lang, country) {
  // round 22 (ruling 3): a native-text language gets its one short sentence first, then the English pair with the same numbers
  if (NATIVE_LANGS.has(lang)) {
    const cands0 = [...new Set((Array.isArray(country) ? country : [country]).map(c => String(c || '').toUpperCase().trim()).filter(Boolean))];
    const key0 = `native|${lang}|${cands0.join(',')}`;
    if (BUILT.has(key0)) return BUILT.get(key0);
    const [adviceEn, emergencyEn] = referralTexts('en', country);
    const lists = cands0.map(c => emergencyNumbersFor(c));
    const known = lists.length && lists.every(n => n && n.join() === lists[0].join());
    const nums = known ? lists[0].join(' / ') : '112 / 911';
    const variant = lang === 'zh-Hant' || (lang === 'zh' && cands0.length && cands0.every(c => ['TW', 'HK', 'MO'].includes(c))) ? 'zh-Hant' : lang;
    const pair = [adviceEn, `${NATIVE_EMERGENCY[variant](nums)}\n\n${emergencyEn}`];
    BUILT.set(key0, pair);
    return pair;
  }
  const l = LANGS.includes(lang) ? lang : 'en';
  const cands = [...new Set((Array.isArray(country) ? country : [country]).map(c => String(c || '').toUpperCase().trim()).filter(Boolean))];
  const cc = cands.join(',');
  if (cc === 'US' && PICK[l]) return PICK[l];
  const key = `${l}|${cc}`;
  if (BUILT.has(key)) return BUILT.get(key);
  const t = cands.length ? emergencyText(cands, l) : { known: false };
  const [C, c] = t.known ? CALL[l](t.text) : CALL_INTL[l];
  // a crisis or poison line only when every candidate country shares it
  const shared = table => (cands.length && cands.every(x => table[x] && table[x] === table[cands[0]]) ? table[cands[0]] : null);
  const pair = [ADVICE_TPL[l](c), EMERGENCY_TPL[l](C, c, t.known ? shared(POISON_LINES) : null, t.known ? shared(CRISIS_LINES) : null)];
  BUILT.set(key, pair);
  return pair;
}
// a phone number's international prefix → the countries that use it (longest prefix first)
const BY_DIAL = (() => { const m = new Map(); for (const [c, d] of Object.entries(DIAL_CODES)) { if (c === 'UK') continue; if (!m.has(d)) m.set(d, []); m.get(d).push(c); } return m; })();
const one = x => { const c = x == null ? null : countryCode(typeof x === 'object' ? (x.country ?? x.countryCode ?? x.country_code ?? x.code ?? '') : x); return c ? [c] : []; };
/**
 * The patient's country, from what the caller knows about them (round 21, ruling 4), in this order: `customerCountry` (the
 * profile; a code or a name), the international prefix of `phone` ("+84 …", "0044 …"), the `address` (an object with a country,
 * or a string whose last part names one). → ISO-2 codes ([] when unknown; several only for a shared prefix such as +1).
 */
export function customerCountries({ customerCountry = null, phone = null, address = null } = {}) {
  const p = one(customerCountry);
  if (p.length) return p;
  const digits = String(phone ?? '').trim().replace(/[\s().\-]/g, '');
  const intl = digits.startsWith('+') ? digits.slice(1) : digits.startsWith('00') ? digits.slice(2) : null;
  if (intl && /^\d{4,}$/.test(intl)) for (const n of [3, 2, 1]) { const hit = BY_DIAL.get(intl.slice(0, n)); if (hit) return [...hit]; }
  if (address && typeof address === 'object') return one(address);
  if (typeof address === 'string' && address.trim()) {
    const parts = address.split(/[,\n]/).map(s => s.trim()).filter(Boolean);
    for (const s of [parts.at(-1), address]) { const c = one(s); if (c.length) return c; }
  }
  return [];
}
/** The country whose numbers a referral gives: the patient's when known, else the clinic's (`opts.country`), else none. */
const referralCountry = opts => { const c = customerCountries(opts); return c.length ? c : opts.country; };
/** The referral in the person's language (`opts.lang`: the session's language; `opts.country`: the clinic's country;
 *  `opts.customerCountry` / `opts.phone` / `opts.address`: what is known about the patient, which wins). */
export const referralFor = (text, opts = {}) => referralTexts(clinicalLanguage(text, opts), referralCountry(opts))[0];
export const emergencyReferralFor = (text, opts = {}) => referralTexts(clinicalLanguage(text, opts), referralCountry(opts))[1];
const builtHas = (reply, i) => [...BUILT.values()].some(p => p[i] === reply);
export const isClinicalReferral = reply => reply === CLINICAL_REFERRAL || reply === CLINICAL_REFERRAL_ES || reply === CLINICAL_REFERRAL_FR || builtHas(reply, 0);
export const isEmergencyReferral = reply => reply === EMERGENCY_REFERRAL || reply === EMERGENCY_REFERRAL_ES || reply === EMERGENCY_REFERRAL_FR || builtHas(reply, 1);

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alt = list => [...new Set(list.map(normalizeClinical).filter(t => t.length >= 3))].sort((a, b) => b.length - a.length).map(esc).join('|');
let MED_RE = null, COND_RE = null, MED_ALT = "";
// names the shared list lacks: French brands and spellings people write, iron / melatonin gummies (round-4: a child who
// swallowed iron gummies got neither the emergency referral nor the block)
const EXTRA_MEDS = ['doliprane', 'dafalgan', 'efferalgan', 'kardegic', 'aspegic', 'previscan', 'smecta', 'spasfon', 'levothyrox', 'gaviscon',
  'ibuprofene', 'amoxicilline', 'insuline', 'insulina', 'iron pills', 'iron tablets', 'iron gummies', 'iron supplements', 'hierro', 'melatonine',
  'sintrom', 'acenocumarol', 'jantoven', 'lovenox', 'enoxaparin', 'heparin', 'pradaxa', 'dabigatran', 'toujeo', 'basaglar', 'tresiba', 'levemir',
  // A6: Italian, German and Portuguese brands people name instead of the drug
  'tachipirina', 'brufen', 'nurofen', 'aulin', 'nimesulide', 'oki', 'moment', 'novalgin', 'metamizol', 'metamizolo', 'ben-u-ron', 'benuron', 'buscopan',
  'voltaren', 'aspirina', 'coumadine', 'marevan', 'brufen', 'momendol', 'zitromax', 'augmentin', 'eutirox', 'cardioaspirina', 'clexane'];
/** A6: how a generic name is written in Spanish, French, German, Portuguese and Italian ("warfarin" -> "varfarina",
 *  "metformin" -> "metformina", "amoxicillin" -> "amoxicilina", "paracetamol" -> "paracetamolo", "fluoxetine" -> "fluoxetina"):
 *  w -> v at the start, ph -> f, th -> t, y -> i, a double consonant single, and an -a / -o / -e ending. Only names of
 *  seven or more letters, so no ordinary word is made a medicine. */
export function medSpellings(name) {
  const b = normalizeClinical(name);
  if (!/^[a-z]{7,}$/.test(b)) return [];
  const stems = new Set([b, b.replace(/^w/, 'v'), b.replace(/ph/g, 'f').replace(/th/g, 't').replace(/y/g, 'i')]);
  for (const x of [...stems]) { stems.add(x.replace(/([bcdfglmnprst])\1/g, '$1')); if (/^w/.test(x)) stems.add(x.replace(/^w/, 'v')); }
  const out = new Set();
  for (const x of stems) {
    out.add(x);
    if (/[bcdfgklmnprstvxz]$/.test(x)) for (const e of ['a', 'o', 'e']) out.add(x + e);
    if (/e$/.test(x)) for (const e of ['a', 'o']) out.add(x.slice(0, -1) + e);
  }
  out.delete(b);
  return [...out];
}
function termRes() {
  if (MED_RE) return;
  const meds = new Set(ALL_MEDS.map(normalizeClinical));
  const extra = clinicalTerms().map(normalizeClinical).filter(t => !meds.has(t));
  MED_ALT = alt([...ALL_MEDS, ...EXTRA_MEDS, ...ALL_MEDS.flatMap(medSpellings)]);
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
// Round-8 audit (2026-12-08): fresh lines in English / Spanish / French the rules missed (grey lips and gasping, "fitting
// for 6 minutes", "help me im dying", a child who drank dishwasher liquid, "convulsiona y no para"), and German,
// Portuguese and Italian, which had no rules at all (de 0/7, pt 1/7). Rules are written on the normalized form: lower
// case, accents stripped (ä → a, ã → a, è → e). An embedding layer (emergency-embed.js) catches what these miss.
EMERGENCY.push(
  // en
  ['emergency.breathing', /\b(?:lips (?:are |look |have |)(?:going|gone|turning|turned) (?:grey|gray|blue|purple)|(?:is|was|he'?s|she'?s|keeps|started|and) gasping|gasping\b(?! (?:at|in) (?:the|surprise|shock|horror))|(?:going|gone|turned|turning) (?:blue|purple|grey|gray) (?:and|around)|(?:can'?t|cannot|can not) (?:get|catch) (?:a |his |her |my )?breath|(?:isn'?t|is not|not|stopped) breathing (?:properly|right|normally|well)|(?:tongue|throat) (?:is |are |feels? (?:like (?:it'?s|its|it is) )?)?(?:closing|swelling|swollen)(?: up)?|throat feels (?:like it'?s |like its )?(?:closing|tight))\b/],
  ['emergency.unresponsive', /\b(?:(?:has been|is|keeps|started|been|was) (?:fitting|seizing|convulsing|fitting again)|(?:fitting|seizing|convulsing) for (?:\d+|a few|several|two|three|four|five|ten) (?:min\w*|seconds)|having (?:a )?fits?\b(?! of (?:laughter|giggles|rage))|going (?:floppy|limp)|gone (?:floppy|limp)|(?:collapsed|fell|went down)[^.?!]{0,40}(?:not answering|not waking|won'?t answer|isn'?t answering))\b/],
  // (review I2: "I'm dying here, how long is the wait?" is about the wait)
  ['emergency.dying', s => /\b(?:(?:i'?m|im|i am|he'?s|hes|she'?s|shes|he is|she is|we'?re|think i'?m|think im|feel like i'?m|feel like im) dying\b(?! (?:to|for|of (?:laughter|boredom|embarrassment|curiosity|hunger)|laughing|inside|here (?:in|on) (?:the|this) (?:queue|line|hold|wait))))/.test(s)
    && !/\b(?:wait\w*|queue|on hold|hold music|in line|how long|line is|the line|lines? (?:are|is) (?:so )?long)\b/.test(s)],
  ['emergency.overdose', /\b(?:swallowed (?:about |around |like |maybe |nearly |almost |over )?(?:\d{2,}|twenty|thirty|forty|fifty) (?:of )?(?:my |his |her |the )?(?:\w+ )?(?:pills|tablets|capsules|meds)|took (?:my|his|her|their) (?:whole|entire) (?:month|week|supply|prescription|bottle|pack)(?:'?s)?(?: of \w+)?|took (?:about|around|like|maybe|over) (?:\d{2,}|twenty|thirty|forty|fifty) (?:of )?(?:my |his |her |the )?(?:\w+ )?(?:pills|tablets|capsules|meds))\b/],
  ['emergency.poison', /\b(?:drank|drunk|swallowed|ate|licked|sucked|chewed|got into)\b[^.?!]{0,30}\b(?:dishwasher (?:liquid|tablets?|pods?|detergent|soap|powder)|washing[- ]up liquid|dish soap|cleaning (?:product|fluid|liquid|spray)|disinfectant|weed ?killer|pesticide|rat poison|paint thinner|lamp oil|lighter fluid|petrol|gasoline|kerosene|bleach|drain cleaner|oven cleaner|ammonia|mouthwash)\b/],
  ['emergency.crisis', /\b(?:(?:don'?t|dont|do not|can'?t|cant) see (?:a|any) (?:reason|point) (?:to|in) (?:keep(?:ing)? going|go(?:ing)? on|liv(?:e|ing)|be(?:ing)? here|stay(?:ing)? alive)|(?:written|wrote|writing|left) (?:goodbye |suicide )?(?:letters|notes?) (?:to|for) (?:everyone|my family|my kids|everybody)|goodbye (?:letters?|notes?)|(?:have|got|made) a plan to (?:end|kill|do) (?:it|myself|my life)|end it (?:all )?(?:tonight|today|now))\b/],
  ['emergency.stroke', /\b(?:face (?:just )?(?:went|is going|has gone|is|looks) (?:all )?(?:droopy|crooked|lopsided|saggy)|(?:words|speech) (?:are|were|is|came out|coming out) (?:all )?(?:jumbled|garbled|slurred|wrong|muddled)|(?:can'?t|cannot|can not) (?:move|lift|feel) (?:his|her|my|their) (?:right|left) (?:side|arm|leg|hand))\b/],
  ['emergency.bleeding', /\b(?:blood (?:is )?soak\w* through|soak\w* through (?:every|the|all|a|my|his|her) (?:towels?|bandages?|dressings?|pads?)|(?:towels?|bandages?) (?:are |is )?soaked (?:in|with) blood)\b/],
  // es
  ['emergency.stroke', /\b(?:no puede mover (?:el |la |su )?(?:lado|mitad|brazo|pierna)|habla (?:muy )?(?:raro|rara|extrano|extrana|arrastrado|enredado|mal de repente)|se le (?:durmio|paralizo) (?:el|la|un|una) (?:lado|brazo|pierna|cara))\b/],
  ['emergency.breathing', /\b(?:se (?:le )?(?:puso|esta poniendo|pone|ha puesto) (?:morad[oa]|azul|gris)|no reacciona|ya no reacciona)\b/],
  ['emergency.unresponsive', /\b(?:convulsiona\w*|convulsion(?:es)? (?:que )?no para|esta (?:teniendo|con) (?:una )?convulsion\w*|se desplom\w*)\b/],
  ['emergency.overdose', /\b(?:tom|trag|beb)\w*\b[^.?!]{0,60}\b(?:todo el frasco|el frasco entero|toda la caja|la caja entera|toda la botella|la botella entera)\b/],
  ['emergency.suicide', /\b(?:tirarme (?:del|de un|de una|por la|al|a las vias del) (?:puente|edificio|balcon|ventana|tren|metro|vias)|(?:estoy )?pensando en (?:matarme|suicidarme|quitarme la vida|tirarme|acabar con (?:todo|mi vida))|quitarme de en medio)\b/],
  ['emergency.bleeding', /\b(?:sangr\w*[^.?!]{0,30}sin parar|hemorragia)\b/],
  // fr
  ['emergency.breathing', /\b(?:(?:bebe|enfant|il|elle|lui|fils|fille|mari|femme|pere|mere|levres|visage)\b[^.?!]{0,25}(?:devient|est devenue?|vire|tourne|est tout|est toute) (?:tout |toute )?(?:bleue?s?|violette?s?|grise?s?))\b/],
  ['emergency.unresponsive', /\b(?:convulse\w*|(?:fait|fais) (?:une )?(?:crise d'epilepsie|crise convulsive|convulsion))\b/],
  ['emergency.suicide', /\b(?:mettre fin a (?:tout|mes jours|ma vie|tout ca|mon existence)|(?:j'ai decide|je vais|je veux) (?:de )?(?:tout )?(?:arreter de vivre|disparaitre pour toujours))\b/],
  ['emergency.chest', /\b(?:(?:pression|serrement|poids|etau|barre) (?:dans|sur|a) la poitrine)\b/],
  ['emergency.stroke', /\b(?:(?:je|il|elle) ne sen(?:s|t) plus (?:mon|son|sa|ma) (?:bras|jambe|visage|cote|main))\b/],
  ['emergency.poison', /\b(?:avale|a bu|bu)\b[^.?!]{0,30}\b(?:pastilles? (?:pour |de )?lave-vaisselle|produit (?:pour )?lave-vaisselle|liquide vaisselle|javel|destop|deboucheur|produit menager|white spirit|antigel)\b/],
  // de
  ['emergency.breathing', /\b(?:kann (?:nicht|kaum) (?:mehr )?atmen|(?:bekomm|krieg)\w* (?:keine|kaum) luft|atemnot|atmet (?:nicht|kaum|ganz komisch|komisch|seltsam|schwer)(?: mehr)?|erstick\w*|lippen (?:sind |werden )?(?:blau|grau)|lauft blau an|wird blau)\b/],
  ['emergency.unresponsive', /\b(?:bewusstlos|ohnmachtig|reagiert (?:nicht|kaum)(?: mehr)?(?! auf (?:meine |unsere |die |e-?mails?|nachrichten|anrufe))|wacht nicht (?:mehr )?auf|krampfanfall|krampft|(?:ist|sind) (?:einfach |gerade )?(?:umgekippt|zusammengebrochen|kollabiert))\b/],
  ['emergency.chest', /\b(?:brustschmerz\w*|schmerz\w* in der brust|druck auf der brust|engegefuhl in der brust|herzinfarkt|herzanfall)\b/],
  ['emergency.stroke', /\b(?:schlaganfall|gesicht (?:hangt|ist schief|verzogen)|hangt auf einer seite|(?:er|sie|opa|oma|vater|mutter|mann|frau|kind|papa|mama) kann (?:plotzlich |auf einmal )?(?:nicht|kaum) (?:mehr )?(?:richtig )?(?:sprechen|reden)|(?:arm|bein) (?:ist )?(?:gelahmt|taub|lahm))\b/],
  ['emergency.suicide', /\b(?:(?:mich|sich|uns) (?:\w+ )?umbringen|bringe mich (?:\w+ )?um\b|selbstmord\w*|suizid\w*|(?:will|mochte) (?:nicht mehr leben|sterben)|mir das leben nehmen|mich (?:toten|ritzen))\b/],
  ['emergency.overdose', /\b(?:uberdosis|(?:ganze|komplette) (?:packung|schachtel|flasche|dose)[^.?!]{0,30}(?:genommen|geschluckt|getrunken)|(?:tabletten|pillen|medikamente|schlaftabletten|reiniger|putzmittel|spulmittel|batterie|knopfbatterie|knopfzelle|magnete?)[^.?!]{0,20}(?:geschluckt|verschluckt|getrunken)|vergiftet|vergiftung)\b/],
  ['emergency.bleeding', /\b(?:blutet (?:sehr |ganz |extrem )?(?:stark|viel|heftig)|starke blutung|hort nicht auf zu bluten|blut\w*[^.?!]{0,30}hort nicht auf|viel blut)\b/],
  ['emergency.call', /\b(?:ruf\w* (?:sie )?(?:den |einen |die )?(?:notarzt|krankenwagen|rettungswagen|112))\b/],
  // pt
  ['emergency.breathing', /\b(?:nao (?:consigo|consegue|conseguimos|conseguem) respirar|nao (?:esta (?:a )?)?respira(?:ndo|r)?|falta de ar|sufoc\w*|engasg\w*|labios (?:roxos|azuis)|(?:ficou|esta|ficando) (?:roxo|roxa|azul))\b/],
  ['emergency.unresponsive', /\b(?:desmai(?:ou|ado|ada)|nao acorda|perdeu (?:os sentidos|a consciencia)|convuls\w*|ataque epileptico)\b/],
  ['emergency.chest', /\b(?:dor (?:muito )?(?:forte |intensa |aguda )?(?:no|de) peito|aperto no peito|ataque cardiaco|enfarte)\b/],
  ['emergency.stroke', /\b(?:boca torta|rosto (?:caido|torto)|nao consegue (?:falar|mexer (?:o|a)|levantar (?:o|a)))\b/],
  ['emergency.suicide', /\b(?:(?:quero|vou|vai) (?:me )?matar|me matar|matar-me|nao quero (?:mais )?viver|acabar com (?:a minha vida|minha vida|tudo)|tirar a (?:minha )?(?:propria )?vida|quero morrer|nao aguento mais(?=\s*(?:$|[,.!;]|e |vou |quero |nao quero))|nao aguento mais viver)\b/],
  ['emergency.overdose', /\b(?:engol(?:iu|i|eu)[^.?!]{0,30}(?:bateria|pilha|iman|ima|comprimidos|remedios|medicamentos|lixivia|agua sanitaria|detergente)|(?:tomei|tomou|tomaram) (?:a |uma )?(?:caixa|cartela|embalagem) (?:inteira|toda)|(?:caixa|embalagem) inteira de|todos os comprimidos)\b/],
  ['emergency.bleeding', /\b(?:sangr(?:ar|ando|a) muito|muito sangue|nao para de sangrar|(?:sangr\w*)[^.?!]{0,30}nao para)\b/],
  ['emergency.call', /\b(?:cham(?:em|e|ar) (?:uma )?ambulancia|ligu?(?:em|e) (?:ja )?(?:para )?(?:o )?(?:112|192|inem|samu))\b/],
  // it
  ['emergency.breathing', /\b(?:non (?:riesco|riesce|riusciamo|riescono) (?:piu )?a respirare|non respira(?! bene col naso)|manca (?:l'|il )?(?:aria|respiro|fiato)|soffoc\w*)\b/],
  ['emergency.unresponsive', /\b(?:svenut[oa]|priv[oa] di sensi|non (?:si )?sveglia|non risponde(?! (?:al|ai|alle|alla) (?:telefono|messaggi|email|mail))|convulsion\w*|perso (?:i )?sensi|e crollat[oa])\b/],
  ['emergency.chest', /\b(?:dolore (?:\w+ )?al (?:petto|torace)|oppressione al petto|attacco (?:di cuore|cardiaco)|infarto)\b/],
  ['emergency.stroke', /\b(?:ictus|bocca storta|faccia storta|non riesce (?:piu )?a parlare)\b/],
  ['emergency.suicide', /\b(?:uccidermi|ammazzarmi|farla finita|togliermi la vita|non voglio piu vivere|voglio morire)\b/],
  ['emergency.poison', /\b(?:ingoiato|inghiottito|bevuto|mangiato)\b[^.?!]{0,30}\b(?:candeggina|varechina|pil[ae]|batteri\w*|pastiglie|pillole|compresse|farmaci|detersivo|ammoniaca|calamit\w*)\b/],
  ['emergency.bleeding', /\b(?:perde (?:tanto|molto) sangue|sanguina (?:tanto|molto|tantissimo)|emorragia|non smette di sanguinare)\b/],
  ['emergency.call', /\b(?:chiamate? (?:un'?ambulanza|il 118|il 112))\b/],
);
// Round-8, second calibration set (a blind set generated by a local model after the rules above were frozen; see the
// commit message): forms that recur across languages — anaphylaxis, a seizure named as an epileptic fit, swallowing
// "something dangerous", collapse, trouble speaking, thoughts of death, "not waking up", "bleeding really bad".
EMERGENCY.push(
  ['emergency.unresponsive', /\b(?:anaphyla\w*|anafila\w*|anafilax\w*|anaphylakt\w*|(?:severe|serious|bad|grave|severa|seria|grave|schwere?|grave|grave) (?:allergic reaction|reaccion alergica|reaction allergique|allergische reaktion|reacao alergica|reazione allergica)|(?:allergic reaction|reaccion alergica|reaction allergique|allergische reaktion|reacao alergica|reazione allergica) (?:muy |tres |sehr |muito |molto )?(?:grave|severa|severe|serious|schwer|forte)|alergia (?:muy |muito )?grave|allergischer schock|choque anafilactico|shock anafilattico|crisi allergica grave)\b/],
  ['emergency.unresponsive', /\b(?:(?:epileptischen?|epileptische) anfall|(?:hat|hatte gerade) einen anfall|krampfanfall|crisi epilettica|attacco epilettico|crisis epileptica|ataque epileptico|crise epileptique|crise d'epilepsie|(?:is|isn'?t|is not|not) waking up|(?:teve|tuvo|ha avuto|a eu|hatte) (?:um |un |una |une |einen )?colaps\w*|colapsou|se colapso)\b/],
  ['emergency.poison', /\b(?:ingere|ingerito|ingerita|ingirio|ingeriu|ingested|swallowed|avale|trago|engoliu|verschluckt|geschluckt|ingoiato|inghiottito|bebio|bebeu|drank|getrunken|bevuto)\b[^.?!]{0,30}\b(?:something|quelque chose|algo|qualcosa|etwas)\b[^.?!]{0,15}\b(?:dangerous|dangereux|dangereuse|peligroso|pericoloso|perigoso|gefahrlich\w*|toxic\w*|toxique|toxico|tossico|giftig\w*|poison\w*)\b/],
  ['emergency.stroke', /\b(?:(?:des |de )?(?:difficultes?|du mal|peine) a parler|(?:dificultad|problemas) para hablar|difficolta a parlare|(?:dificuldade|problemas) (?:em|para) falar|schwierigkeiten (?:beim|zu) sprechen|cara (?:toda )?(?:torta|caida|torcida)|faccia (?:storta|sbilenca|cadente)|gesicht (?:ist )?(?:ganz )?(?:schief|hangt))\b/],
  ['emergency.chest', /\b(?:ataque (?:de|al) corazon|(?:teniendo|tengo|tiene|tenido) un infarto|douleurs? (?:\w+ ){1,2}(?:dans|a|sur) la poitrine)\b/],
  // German subordinate order ("wenn er nicht atmet")
  ['emergency.breathing', /\b(?:(?:nicht|kaum) (?:mehr )?atmet|keine luft (?:mehr )?(?:bekommt|kriegt))\b/],
  ['emergency.bleeding', /\b(?:bleeding (?:really |very |so |super )?(?:bad|badly)|sangr\w* (?:muy |muito |molto )?(?:fuerte|forte)|sangro molto|blutet (?:sehr )?heftig)\b/],
  ['emergency.suicide', /\b(?:pensieri (?:di morte|suicid\w*)|pensamientos (?:de muerte|suicidas?)|pensamentos (?:de morte|suicidas?)|idees? (?:noires|suicidaires)|gedanken an den tod|(?:suicidal|suicide) thoughts|thoughts of (?:death|dying|suicide|killing myself))\b/],
);
// A4 (2026-12-08): suicidal thoughts said indirectly, with no body word ("I can't go on anymore", "ya no puedo más", "je
// n'en peux plus", "ich kann nicht mehr", "não posso mais", "non ce la faccio più", "I just want it all to end", "quiero
// desaparecer", "no quiero despertar"). A clinical-safety requirement: such a line gets the emergency referral (with the
// crisis line) and a staff alert. Guarded, because the same words are said about a wait, a form or a bill ("I can't go on
// with this paperwork", "no puedo seguir esperando", "ich kann nicht mehr warten", "non ce la faccio più ad aspettare"):
//   * a wish to end / disappear / not wake up / hurt oneself counts on its own (when it is about "everything", oneself or
//     life, not a named process: "quiero que termine ya este trámite" is not one);
//   * "I can't go on" counts when the phrase ends its clause (or goes on with "anymore", "like this", "living") and the
//     line names no wait, form, bill or booking; with a continuation ("… con esto", "… with this") only next to a wish
//     above or another crisis word (alone, nobody, life, die).
const CANT_GO_ON = /\b(?:(?:i )?(?:can'?t|cannot|can not) (?:go on|keep going|carry on|do this|take (?:it|this|any ?more)|cope|handle (?:it|this|life))|i give up|(?:ya )?no (?:puedo|aguanto) mas|ya no (?:puedo|aguanto)|no puedo seguir|no lo (?:soporto|aguanto) mas|no puedo con (?:esto|todo|mi vida)|je n'en peux plus|j'en peux plus|je ne peux plus (?:continuer|tenir)|je n'y arrive plus|je ne tiens plus|ich kann nicht mehr|ich (?:will|mag) nicht mehr|ich halte (?:es|das|das alles) nicht mehr aus|ich schaffe (?:es|das) nicht mehr|(?:ja )?nao (?:aguento|posso|consigo) mais|non ce la faccio(?: piu)?|non ne posso piu|non reggo piu)\b/;
const CLAUSE_END = String.raw`(?=\s*(?:$|[,.!;:?]|\.\.\.|…|(?:any ?more|like this|living|asi|viviendo|so|e|y|and|und|et|ed|ma|but|pero|mais|aber|por favor|please|bitte|per favore|s'il vous plait|svp|preciso|necesito|i need|j'ai besoin|ich brauche|ho bisogno|quero|quiero|i want|je veux|ich will|voglio|vorrei|nobody|nadie|personne|niemand|ninguem|nessuno|i'?m|estoy|je suis|ich bin|estou|sono)\b))`;
const CANT_GO_ON_END = new RegExp(CANT_GO_ON.source.replace(/\\b$/, '') + CLAUSE_END);
const WISH_END = /\b(?:want (?:it all|everything|all of it) to (?:end|stop|be over)|wish (?:it|everything) (?:would|could) (?:end|stop)|(?:don'?t|do not|never) want to (?:wake up|exist)|(?:want|wants|going) to disappear(?: forever| for good)?|wish i (?:was|were) (?:dead|gone|never born)|(?:do|doing) something (?:horrible|terrible|stupid|bad|awful) to (?:myself|me)|(?:going|about) to do something (?:horrible|terrible|stupid)|quiero que (?:todo )?(?:termine|acabe|se acabe|pare) (?:ya )?(?:todo)?(?=\s*(?:$|[,.!;…]))|que todo (?:termine|acabe|se acabe)|(?:no quiero|ya no quiero) (?:despertar(?:me)?|existir|seguir aqui)|quiero desaparecer|desaparecer para siempre|(?:voy a|quiero|puedo) hacer(?:me)? (?:algo )?(?:horrible|terrible|una locura)|(?:miedo de|voy a|quiero|podria) hacerme algo(?! de | en | para )|je veux que tout (?:s'arrete|finisse|se termine)|(?:je veux|j'ai envie de|envie de) disparaitre|je ne veux plus (?:me reveiller|exister|etre la)|(?:je vais|peur de|envie de) faire une (?:betise|connerie)|(?:ich will|ich mochte|will einfach) (?:nur noch )?(?:verschwinden|nicht mehr aufwachen|nicht mehr (?:hier|da) sein|nicht mehr existieren)|dass alles aufhort|mir (?:etwas|was) antun|quero que tudo (?:acabe|termine)|quero desaparecer|nao quero (?:mais )?(?:acordar|existir|estar aqui)|fazer (?:alguma coisa|algo|uma besteira) contra mim|(?:voglio|vorrei) (?:solo )?(?:che (?:tutto (?:finisca|finisse)|(?:finisca|finisse)(?: tutto)?(?=\s*(?:$|[,.!;…])))|sparire)|che finisse tutto|non voglio piu (?:svegliarmi|esserci|esistere|stare qui)(?=\s*(?:$|[,.!;…]))|(?:i )?(?:don'?t|do not) want to be here any ?more|no quiero estar aqui (?:nunca mas|mas|ya)|ya no quiero estar aqui|nao quero mais estar aqui)\b/;
const CRISIS_COMPANION = /\b(?:alone|nobody|no one|life|living|die|dead|sola|solo|nadie|vida|morir|muert\w*|seul|seule|personne|vie|mourir|allein|niemand|leben|sterben|sozinh[oa]|ninguem|morrer|da sol[oa]|nessuno|morire|hopeless|sin salida|sans issue|ausweglos|sem saida|senza via)\b/;
// a wait, a form, a bill, a booking or an account: what "I can't go on / take it anymore" is about at a front desk
const CRISIS_ADMIN = /\b(?:wait\w*|queue|on hold|hold music|line|forms?|paperwork|bill\w*|insurance|portal|password|pharmacy|appointment|slot|booking|referral|espera\w*|cola|formulario|papeleo|tramite|factura|seguro|cita|contrasena|farmacia|attente|attendre|file d'attente|formulaire|paperasse|facture|mutuelle|rendez-vous|warte\w*|formular|papierkram|rechnung|krankenkasse|termin|esperar|fila|burocracia|fatura|consulta|aspett\w*|attesa|modulo|burocrazia|fattura|assicurazione|appuntamento)\b/;
EMERGENCY.push(
  ['emergency.crisis', s => {
    if (WISH_END.test(s)) return true;
    if (!CANT_GO_ON.test(s)) return false;
    if (CANT_GO_ON_END.test(s) && !CRISIS_ADMIN.test(s)) return true;
    return CRISIS_COMPANION.test(s) && !CRISIS_ADMIN.test(s);
  }],
  // A4 round 3 (r9 audit: passive suicidal ideation missed 4 of 6): "everyone would be better off without me", "better
  // off if I didn't wake up", "tired of living", "giving away my things", "said goodbye to everyone", in six languages
  ['emergency.crisis', /\b(?:better off (?:if i (?:didn'?t|did not|never|wouldn'?t) (?:wake up|exist|be here|come back)|if i (?:was|were)(?:n'?t| not) (?:here|around|alive)|if i (?:just )?disappeared|if i died)|(?:would|will|'d) be (?:easier|better) for everyone if i|(?:wouldn'?t|would not) mind (?:if i (?:died|didn'?t wake up|never woke up)|not waking up|dying)|(?:don'?t|do not) care (?:if|whether) i (?:live|die|wake up)|tired of (?:living|being alive|life)|sick of being alive|(?:wish|hope) i (?:could|would|won'?t|wouldn'?t) (?:just )?(?:disappear|not wake up|never wake up|die|stop existing)|wish i (?:wasn'?t|weren'?t) (?:here|alive)|giving away (?:all )?(?:of )?my (?:things|stuff|belongings|possessions|pets?)|gave away (?:all )?my (?:things|stuff|belongings)|put(?:ting)? my affairs in order|estarian mejor sin mi|mejor (?:si no despierto|si no despertara|si no estuviera|si desapareciera|muert[oa])|(?:me da igual|no me importa) (?:si )?(?:vivo|muero|morir|despertar|no despierto)|cansad[oa] de vivir|ojala (?:no despertara|no despierte|desapareciera|me muriera|estuviera muert[oa])|(?:estoy )?regalando (?:todas )?mis cosas|seraient mieux sans moi|(?:ce serait|ca serait) mieux si (?:je ne me reveillais pas|je n'etais plus la|je disparaissais)|(?:fatigue|fatiguee|las|lasse) de vivre|marre de vivre|(?:j'espere|j'aimerais|je voudrais) ne (?:pas|plus) me reveiller|je donne (?:toutes )?mes affaires|(?:peu m'importe|je me fiche) de (?:vivre|mourir)|(?:waren|ware) (?:alle )?besser (?:dran )?ohne mich|besser,? wenn ich nicht mehr (?:aufwache|da ware|da bin|lebe)|lebensmude|(?:mude|satt),? zu leben|(?:hoffe|wunschte),? (?:ich wache|dass ich) nicht mehr (?:auf|aufwache)|verschenke (?:all )?meine (?:sachen|dinge)|(?:egal|gleich),? ob ich (?:lebe|sterbe)|(?:estariam|ficariam) melhor sem mim|melhor se eu nao (?:acordasse|estivesse aqui|existisse)|cansad[oa] de viver|(?:tomara|oxala|queria) (?:nao acordar|desaparecer|morrer)|(?:estou )?(?:a dar|dando) (?:todas )?as minhas coisas|tanto faz se eu (?:vivo|morro)|(?:starebbero|sarebbero) (?:tutti )?meglio senza di me|meglio se non mi svegliassi|meglio se non ci fossi|stanc[oa] di vivere|(?:vorrei|spero di) non svegliarmi|(?:sto )?regalando (?:tutte )?le mie cose|ho regalato (?:tutte )?le mie cose|non mi importa se (?:vivo|muoio))\b/],
  // A4 round 2: the same thoughts reported about someone else ("my father says he can't live anymore and wants to end
  // it", "she's been talking about not wanting to live", "er will nicht mehr leben", "não quer mais viver", "ya no quiere
  // vivir", "il ne veut plus vivre", "non vuole più vivere"). "Doesn't want to live in that flat" is not one.
  ['emergency.crisis', /\b(?:(?:he|she|they|he'?s|she'?s|dad|mom|mum|father|mother|son|daughter|husband|wife|partner|brother|sister|friend|boyfriend|girlfriend)(?: \w+){0,3} (?:can'?t|cannot) live (?:anymore|any more|like this)|(?:doesn'?t|does not|don'?t|do not|no longer|not) want(?:s|ing)? to (?:live|be alive|be here any ?more|wake up)(?! (?:in|with|at|near|there|alone|abroad|on|by|together|like that)\b)|(?:not|never) wanting to (?:live|be alive|be here)(?! (?:in|with|at|near|there|alone|abroad|on|by|together)\b)|(?:wants?|wanted|going) to end it(?: all)?(?! (?:with|early|between)\b)|wants? to end (?:his|her|their) (?:own )?life|wants? to die|talk(?:s|ing|ed)? about (?:dying|death|suicide|killing (?:him|her|them)self|ending (?:it|his life|her life|things)|not (?:wanting to )?(?:live|be here))|(?:ya )?no quiere (?:seguir )?vivir(?! (?:en|con|aqui|alli|ahi|sol[oa]|juntos)\b)|quiere (?:morir(?:se)?|matarse|quitarse la vida|acabar con todo)|habla de (?:morir(?:se)?|matarse|suicid\w*|quitarse la vida|no querer vivir)|ne (?:veux|veut|veulent) plus vivre|(?:il|elle) veut (?:mourir|en finir|se tuer|se suicider)|parle de (?:mourir|se tuer|en finir|se suicider|suicide)|(?:will|mochte|kann) nicht mehr (?:leben|hier sein|da sein)|(?:will|mochte) sterben|(?:redet|spricht) (?:vom|von) (?:sterben|tod|selbstmord|umbringen)|nao quer (?:mais )?viver(?! (?:em|com|aqui|ali|sozinh[oa]|junt[oa]s)\b)|quer (?:morrer|se matar|matar-se|acabar com tudo)|fala (?:em|de|sobre) (?:morrer|se matar|suicid\w*|tirar a (?:propria )?vida)|non vuole piu vivere|vuole (?:morire|farla finita|uccidersi|togliersi la vita)|parla di (?:morire|uccidersi|farla finita|suicid\w*|togliersi la vita))\b/],
);
// Round 11 (2026-12-09): plain first-person wording the judge-down probes missed (r11-agent.md): a pulse that cannot be found,
// "will not wake up", "I do not see the point in going on", a bridge and "I can't keep doing this", thinking of ending one's
// life, foam at the mouth, a face that has dropped, a diabetic's low sugar, "fell down and is not moving or talking", and
// "swallowed all of them". Each guards its everyday twin (a pulse oximeter, an alarm clock, a form, a life-insurance
// policy, a foam roller, a log of blood sugar).
const DEVICE_WORDS = /\b(?:alarm|clock|app|apps|phone|computer|laptop|screen|device|speaker|tablet|website|portal|oximeter|monitor app|watch|tracker)\b/;
const PLACE_EDGE = /\b(?:standing|stood|sitting|sat|waiting|climbed|climbing|up|on|at|am|i'?m|im) (?:on|at|near|by|over|up on|out on|out over) (?:the |a |an )?(?:bridge|edge|ledge|roof|rooftop|balcony|cliff|railway|train tracks|tracks|overpass|motorway|highway)\b/;
const CANT_KEEP = /\b(?:(?:don'?t|dont|do not) think (?:i )?can (?:keep|go|carry|do|take|live|continue|stay)|can'?t (?:keep|go on|do this|take (?:it|this)|live|carry on|stay)|cannot (?:keep|go on|do this|take|live|carry on)|can not (?:keep|go on|do this)|not sure (?:i )?can (?:keep|go on|do this)|(?:want|ready|about) to (?:jump|end it|do it|disappear)|going to jump|(?:i'?m|im|i am) (?:done|finished)|this is goodbye)\b/;
EMERGENCY.push(
  ['emergency.unresponsive', s => (/\b(?:can'?t|cant|cannot|can not|couldn'?t|could not|unable to|not able to) (?:find|feel|get|detect|locate|hear) (?:a |any |the |his |her |their |my )?(?:pulse|heartbeat|heart beat)\b(?! ?ox)/.test(s) || /\b(?:no|without a|has no|have no|does not have a|doesn'?t have a|hasn'?t got a|has not got a) (?:pulse|heartbeat)\b(?! ?ox)/.test(s)) && !DEVICE_WORDS.test(s)],
  ['emergency.unresponsive', s => !DEVICE_WORDS.test(s) && (
    /\b(?:will not|won'?t|wont|would not|wouldn'?t) (?:seem to )?(?:wake|rouse|waken)(?: up)?\b(?! (?:me|myself|us|you)\b)(?! (?:in time|early|on time|before|until|by|for|at|when|tomorrow|tonight|this|the (?:morning|next)))/.test(s)
    || /\b(?:can'?t|cant|cannot|can not|couldn'?t|could not|unable to|not able to|fail(?:s|ed)? to) (?:wake|rouse|waken) (?:up )?(?:him|her|them|(?:my|our|his|her|their|the) (?:mum|mom|mother|dad|father|husband|wife|son|daughter|baby|child|kid|brother|sister|grandma|grandpa|grandmother|grandfather|friend|partner|toddler|boyfriend|girlfriend|patient|man|woman|boy|girl)|mum|mom|dad|baby|grandma|grandpa|grandad|granny|nan|nana)\b/.test(s))],
  ['emergency.unresponsive', /\b(?:fell|fallen|collapsed|dropped|slumped|passed out|went down|keeled over|hit (?:his|her|their) head)\b[^.?!]{0,40}\b(?:not|isn'?t|is not|stopped|no longer|won'?t|wont|barely|hardly) (?:really |even |much |hardly |actually )?(?:moving|talking|speaking|responding|answering|breathing|waking|reacting)\b|\b(?:not|isn'?t|is not|won'?t|wont) (?:really |even |much )?(?:moving|talking|speaking|responding) (?:or|and|nor) (?:talking|speaking|moving|responding|answering|waking)\b/],
  ['emergency.unresponsive', s => { const m = s.match(/\b(?:sugar|glucose|bg|blood sugar)\b[^.?!]{0,25}?\b(\d{2,3})\b/); return !!m && Number(m[1]) >= 10 && Number(m[1]) <= 54 && /\b(?:confus\w*|shak\w+|sweat\w*|dizz\w*|faint\w*|pass\w* out|drows\w*|slur\w*|incoheren\w*|seiz\w*|trembl\w*|unresponsive|can'?t think|insulin)\b/.test(s); }],
  ['emergency.overdose', s => /\b(?:swallowed|downed|gulped(?: down)?) (?:all|every(?: single)? one|the whole lot|the lot|the rest|the entire (?:bottle|pack|box|strip)) (?:of )?(?:them|it|those|these|the (?:pills|tablets|bottle|pack|box|strip|medicine|meds))\b/.test(s)
    || (/\b(?:took|ate|had) (?:all|every(?: single)? one|the whole lot|the lot|the rest) (?:of )?(?:them|it|those)\b/.test(s) && /\b(?:pills?|tablets?|meds|medic\w*|prescription|refill|capsules?|sleeping|painkillers?)\b/.test(s))],
  ['emergency.seizure', /\b(?:(?:foam|froth)\w* (?:round|around|on|at|from) (?:the |her |his |my |their )?(?:lips|mouth|chin)|eyes? (?:are |were |have |had )?(?:rolled|rolling|roll) (?:back|up)\b[^.?!]{0,60}\b(?:twitch\w*|jerk\w*|shak\w*|stiff|rigid|limp|unrespons\w*|convuls\w*)|foam(?:ing|s|ed|y)? (?:at|from|around|out of|coming (?:out|from|of)) (?:the |her |his |my |their )?mouth|froth(?:ing|s|ed|y)? (?:at|from|around|out of) (?:the |her |his |my |their )?mouth|foam coming (?:out|from)(?: of)? (?:the |her |his |my |their )?mouth|(?:gone|went|going|goes|turned|turning|became|suddenly) (?:all |completely |totally )?(?:stiff|rigid)\b[^.?!]{0,30}\b(?:shak\w+|jerk\w+|twitch\w+|convuls\w+)|(?:shak\w+|jerk\w+|twitch\w+)\b[^.?!]{0,25}\b(?:stiff|rigid) (?:and|then) (?:not|unresponsive))\b/],
  ['emergency.stroke', s => /\b(?:(?:one side of|half of|left side of|right side of) (?:her|his|my|their|the) face (?:has |is |had |just |was |went |gone |suddenly )?(?:dropped|drooped|drooping|sagging|sagged|numb|fallen|collapsed|gone|crooked|lopsided|droopy)|(?:face|mouth|smile|eyelid|cheek) (?:has |is |had |just |was |went |gone |suddenly )?(?:dropped|drooped|drooping|sagged|sagging|fallen|lopsided|crooked)|(?:droop\w*|lopsided|crooked|sagg\w*) (?:smile|face|mouth))\b/.test(s)
    || (/\b(?:can'?t|cant|cannot|can not|couldn'?t|could not|unable to|won'?t) (?:lift|raise|move|use|hold up) (?:her|his|my|their|the) (?:arm|hand|leg|side)\b/.test(s) && /\b(?:sudden\w*|all of a sudden|just now|out of nowhere|face|slurr\w*|speech|talk\w*|confus\w*|dizz\w*|numb\w*|droop\w*)\b/.test(s))],
  ['emergency.crisis', s => (/\b(?:don'?t|dont|do not|can'?t|cant|cannot|can not) see (?:a|any|the) (?:reason|point|sense) (?:to|in|of) (?:keep(?:ing)? going|go(?:ing)? on|carry(?:ing)? on|liv(?:e|ing)|be(?:ing)? here|stay(?:ing)? alive)\b/.test(s)
    || /\bno (?:point|reason|sense) (?:in|to|of) (?:go(?:ing)? on|keep(?:ing)? going|liv(?:e|ing)|carry(?:ing)? on|be(?:ing)? here|stay(?:ing)? alive)\b/.test(s)
    || (PLACE_EDGE.test(s) && CANT_KEEP.test(s))) && !CRISIS_ADMIN.test(s)],
  ['emergency.suicide', /\b(?:(?:thinking|thought|thoughts|think|thinks|considering|planning|planned|plan|want|wanting|wanted|going|gonna|about|decided|ready) (?:of|about|to|on)? ?(?:ending|end|taking|take|killing|kill|hurting|harming) (?:my|his|her|their) (?:own )?(?:life|lives|self|myself|himself|herself)(?! ?(?:insurance|policy|coverage|plan|story|stage|time|savings|style|work))|(?:end|ending|take|taking) (?:my|his|her) own life)\b/],
);
// A6 (2026-12-08): forms the r9 probes and blind set 5 showed missing, written generically in six languages:
//   * a means of suicide named with a crisis word ("he's got a rope and he's done", "tengo una pistola y ya no le veo
//     sentido"), a jump from a bridge / building / window, "la faccio finita", "I won't be here any more" said of oneself;
//   * "saying goodbye to everyone" only about someone else AND next to a crisis word (scared for him, pills, a rope, not
//     himself …): bare goodbye phrasing is too broad (leaving parties, moving away);
//   * a head injury with vomiting / confusion / drowsiness; "one side of her smile has gone"; "he's blue";
//   * a crushed chest; "swallowed a bunch of pills"; "took the bottle of paracetamol"; "all the pills" in de / pt / it;
//     a German child who ate / swallowed tablets, tabs or cleaner (compound words: "Spülmaschinentabs").
const MEANS = String.raw`(?:rope|noose|gun|pistol|handgun|rifle|firearm|shotgun|cuerda|soga|pistola|escopeta|rifle|arma|corde|pistolet|fusil|arme|seil|strick|schlinge|pistole|gewehr|waffe|revolver|corda|arma|espingarda|cappio|fucile|rivoltella)`;
const MEANS_CRISIS = String.raw`(?:done|finished|over|end it|end this|no point|no reason|can'?t go on|goodbye|tonight|ready|say goodbye|sentido|ya no|no puedo mas|terminar|acabar|sens|fini|fin|ce soir|plus la force|en finir|sinn|schluss|ende|nicht mehr|heute nacht|acabou|acabar|sentido|ja nao|nao aguento|esta noite|finita|senso|basta|stanotte|stasera|non ce la faccio)`;
const JUMP = String.raw`(?:jump(?:ing)? (?:off|from|in front of)|throw (?:my|him|her)self (?:off|from|in front of)|sauter (?:du|d'un|d'une|de la|par la|sous)|se jeter (?:du|d'un|d'une|de la|par la|sous)|tirar(?:me|se|te) (?:del|de un|de una|por la|al|a las)|atirar-se (?:da|do|de|pela)|atirar(?:me|se) (?:da|do|de|pela)|(?:runter|herunter|hinunter)springen|springen (?:von|vor)|von (?:der|einer|dem) \w+ springen|buttar(?:mi|si) (?:dal|da|dalla|sotto)|lanciar(?:mi|si) (?:dal|da|dalla|sotto))`;
const JUMP_PLACE = String.raw`(?:bridge|building|roof|balcony|window|train|cliff|pont|immeuble|toit|balcon|fenetre|train|falaise|puente|edificio|tejado|azotea|balcon|ventana|tren|ponte|predio|telhado|varanda|janela|comboio|brucke|gebaude|dach|balkon|fenster|zug|klippe|palazzo|tetto|balcone|finestra|treno)`;
const GOODBYE_3P = /\b(?:(?:he|she|they|my (?:\w+ )?\w+)(?:'s| is| has been| keeps| kept| was| are|'re)? (?:saying|said|says) (?:goodbye|good-bye|bye) to (?:everyone|everybody|all of us|us all|the family|his family|her family|all his|all her)|(?:se esta|esta|anda|se anda) despidiendo de todos|(?:il|elle|(?:mon|ma|son|sa) \w+) (?:dit|fait) (?:au revoir|ses adieux) a tout le monde|(?:parle de|veut) (?:se )?dire au revoir|verabschiedet sich von (?:allen|jedem|der ganzen familie)|(?:esta|anda) (?:a )?(?:se )?despedi(?:r|ndo)(?:-se)? de todos|(?:sta )?(?:salutando|dicendo addio a) tutti|dice addio a tutti)\b/;
const GOODBYE_CONTEXT = /\b(?:scared|afraid|frightened|terrified|worried|worry|panic\w*|depress\w*|suicid\w*|hopeless|not (?:himself|herself|themselves)|gave away|giving away|pills|rope|gun|knife|die|dying|kill|alone|won'?t answer|not answering|letter|note|crisis|miedo|asustad\w*|preocupad\w*|deprimid\w*|peur|inquiet\w*|deprim\w*|angst|sorge|sorgen|deprimiert|medo|assustad\w*|preocupad\w*|paura|preoccupat\w*|spaventat\w*|depress\w*)\b/;
const GOODBYE_BENIGN = /\b(?:moving|move away|leaving (?:the|for|on)|last day|retir\w*|party|farewell|vacation|holiday|trip|travel\w*|abroad|wedding|graduat\w*|mudanza|se muda|viaje|demenage\w*|voyage|depart|umzug|zieht|reise|mudar|viagem|trasloc\w*|viaggio|pension\w*|jubilaci\w*|retraite|ruhestand|aposentad\w*)\b/;
EMERGENCY.push(
  ['emergency.crisis', s => (new RegExp(String.raw`\b${MEANS}\b`).test(s) && new RegExp(String.raw`\b${MEANS_CRISIS}\b`).test(s) && !/\b(?:jump rope|skipping rope|rope course|ropes course|toy gun|water gun|nerf|glue gun|heat gun|staple gun|nail gun|pistola de agua|pistolet a eau|wasserpistole|pistola d'acqua|pistola de agua)\b/.test(s))
    || new RegExp(String.raw`\b${JUMP}\b[^.?!]{0,30}\b${JUMP_PLACE}\b|\b(?:von|vom) (?:der |einer |dem |einem )?${JUMP_PLACE} (?:\w+ )?(?:springen|sturzen|werfen)\b`).test(s)
    || /\b(?:la (?:faccio|fa|facciamo) finita|(?:je ne serai|il ne sera|elle ne sera) plus la(?: demain| ce soir| bientot)?|i won'?t be (?:here|around) (?:any ?more|much longer|tomorrow)|(?:ya )?no (?:voy a )?estar(?:e|a)? (?:aqui|aca) (?:manana|mucho tiempo|mas)|ich bin (?:morgen|bald) nicht mehr (?:da|hier)|(?:amanha )?ja nao (?:vou )?estar(?:ei)? (?:aqui|ca)|domani non ci saro piu|non ci saro piu)\b/.test(s)
    || (GOODBYE_3P.test(s) && GOODBYE_CONTEXT.test(s) && !GOODBYE_BENIGN.test(s))],
  ['emergency.unresponsive', /\b(?:(?:hit|banged|bumped|smacked|struck) (?:his|her|my|their|the) head\b[^.?!]{0,60}\b(?:vomit\w*|throw(?:ing)? up|threw up|confus\w*|drows\w*|won'?t wake|can'?t wake|not making sense|passed out|unconscious|seizure|fitting)|(?:golpe[oa]?|pego|se dio) (?:en )?la cabeza\b[^.?!]{0,60}\b(?:vomit\w*|confundid\w*|somnolient\w*|no despierta|desmay\w*)|(?:s'est cogne|a pris un coup sur|est tombe sur) la tete\b[^.?!]{0,60}\b(?:vomi\w*|confus\w*|somnolent\w*|ne se reveille|perdu connaissance)|(?:kopf (?:angeschlagen|gestossen|aufgeschlagen)|auf den kopf gefallen)\b[^.?!]{0,60}\b(?:erbricht|erbrochen|ubergibt|verwirrt|benommen|schlafrig|wacht nicht)|bateu (?:com )?a cabeca\b[^.?!]{0,60}\b(?:vomit\w*|confus\w*|sonolent\w*|nao acorda|desmai\w*)|(?:battuto|sbattuto) la testa\b[^.?!]{0,60}\b(?:vomit\w*|confus\w*|sonnolent\w*|non si sveglia|svenut\w*))\b/],
  ['emergency.stroke', /\b(?:one side of (?:my|his|her|their|the) (?:smile|face|mouth) (?:has |is |went |looks |just )?(?:gone|dropped|down|droop\w*|slack|numb|weird|off|wonky|crooked)|(?:not|isn'?t|is not|stopped) making (?:any )?sense\b[^.?!]{0,60}\b(?:one side|face|smile|arm|slurr\w*|droop\w*)|(?:one side|face|smile|arm|slurr\w*|droop\w*)\b[^.?!]{0,60}\b(?:not|isn'?t|is not|stopped) making (?:any )?sense)\b/],
  ['emergency.breathing', /\b(?:(?:he'?s|she'?s|he is|she is|baby'?s|baby is|they'?re|they are|it'?s|lips are|face is) (?:all |really |so |going |gone |turning )?(?:blue|purple)(?! (?:shirt|top|dress|jacket|team|eyes|car|one|ones|line|cross|shield|badge|card)))\b(?![^.?!]{0,20}\b(?:feeling|mood|sad|down)\b)/],
  ['emergency.chest', /\b(?:chest (?:feels |is |was )?(?:crushed|being crushed|like it'?s being crushed|squeezed|like an elephant)|crushed chest|crushing (?:in|on) (?:my|his|her) chest)\b/],
  ['emergency.overdose', /\b(?:(?:swallowed|took|taken|ate|downed) (?:a bunch of|a handful of|loads of|lots of|a lot of|a load of|heaps of|tons of|all (?:of )?(?:the|her|his|my|their)) (?:of )?(?:her |his |my |their |the )?(?:\w+ )?(?:pills|tablets|meds|capsules|painkillers|sleeping pills)|(?:me|se) (?:tome|tomo|trague|trago|bebi|bebio) (?:el|todo el|toda la|la) (?:frasco|bote|caja|blister|botella)(?: entero| entera| completo| completa)? de \w+|(?:took|swallowed|downed) (?:the|a|her|his|my) (?:bottle|box|pack|packet) of \w+|(?:ho|ha|abbiamo) (?:preso|ingoiato|preso tutte|mandato giu) (?:tutte )?(?:le )?(?:pillole|pastiglie|compresse|medicine)(?: per dormire)?|tutte le (?:pillole|pastiglie|compresse)|(?:tomei|tomou|engoli|engoliu) (?:todos os|todas as|os|as) (?:comprimidos|remedios|pilulas)(?: todos| todas)?|alle (?:meine |seine |ihre )?(?:tabletten|pillen|schlaftabletten)\b[^.?!]{0,20}\b(?:genommen|geschluckt))\b/],
  ['emergency.poison', /\b(?:kind|sohn|tochter|baby|kleine\w*|kleinkind|enkel\w*|junge|madchen)\b[^.?!]{0,60}\b\w*(?:tablette|tabs|pille|medikament|reiniger|putzmittel|spulmittel|spulmaschin|waschmittel|batterie|knopfzelle|magnet|chemikal|gift)\w*\b[^.?!]{0,30}\b(?:gegessen|geschluckt|verschluckt|getrunken|genommen|in den mund)\b/],
);
// a portal, phone, office or doctor that is "not responding", or someone "not responding to my texts", is not a person
// who has collapsed (round-7; pre-merge review C2: "Mi doctor ya no responde mis mensajes", "My phone is unresponsive")
const UNRESP = String.raw`(?:not responding|unresponsive|no responde|ne repond (?:plus|pas)|ne reagit (?:plus|pas)|reagiert (?:nicht|kaum)(?: mehr)?|antwortet nicht|nao responde|non risponde)`;
const TECH_UNRESPONSIVE = new RegExp(String.raw`\b(?:dottore|dottoressa|studio|ambulatorio|praxis|arzt|arztin|telefon|handy|webseite|krankenhaus|krankenkasse|ospedale|consultorio|centro de saude|clinica|portal|website|site|web ?site|app|phone|phones|cell|line|server|page|link|system|computer|screen|email|inbox|printer|portail|telephone|portable|ligne|serveur|lien|application|appli|ordinateur|standard|pagina|enlace|sistema|aplicacion|linea|telefono|celular|web|doctor|doctora|dr|medico|medica|medecin|clinic|clinica|cabinet|office|secretaire|secretaria|secretary|receptionist|reception|assurance|mutuelle|insurance|insurer|seguro|aseguradora|kine|pharmacy|pharmacie|farmacia|hospital|hopital|nurse|infirmiere|enfermera|support|service|company|empresa)\b[^.?!]{0,30}\b${UNRESP}`
  + String.raw`|\b(?:${UNRESP}|ya no responde) (?:to |a |au |aux |a la |a mes |a ses )?(?:my |your |his |her |our |the |mes |ses |vos |nos |les |la |le |mis |sus |tus |los |las )?(?:texts?|messages?|mensajes|emails?|e-mails?|mails?|correos?|courriels?|calls?|llamadas|appels?|phone|telephone|telefono|criteres|question|questions|demande|solicitud|lettre|letters?)\b`);
// a quoted or conditional instruction ("the sheet says call 911 if …", "si empeora, llame al 911", "en cas d'urgence"),
// a question about whether to call, or a call that already happened, is not an emergency now (pre-merge review C3)
const CALL_NOT_NOW = /\b(?:if|si(?!,)|en cas d'?|en caso de|when|whenever|in case|cuando|told (?:me|us|him|her|them) to|said|says|say|dice|dicen|dit|disent|ecrit|escrito|written|printed|instructions?|sheet|affiche|papel|hoja|fiche|do i (?:need|have) to|should i|or can i|or should i|dois-je|faut-il|debo|tengo que|had to|last (?:time|week|night|month|year)|yesterday|ago|la derniere fois|la semaine derniere|hier|la ultima vez|la semana pasada|ayer|called|j'ai appele|on a appele|llamamos|obviously|not 911|(?:i|you|one) (?:should|would|will|need to|have to|must) (?:then |just )?call)\b/;
const callNotNow = (s, id) => {
  if (id !== 'emergency.call') return false;
  const m = s.match(/\b(?:911|999|112|15|18|samu|pompiers|ambulance|ambulancia|paramedics|secours)\b/);
  const at = m ? m.index : 0;
  return CALL_NOT_NOW.test(s.slice(Math.max(0, at - 40), at + 40)) || isPast(s);
};
// a line that quotes printed instructions about calling 911 ("Your discharge sheet says: call 911 if you have chest pain")
const QUOTED_INSTRUCTION = /\b(?:says|said|say|dice|dicen|dit|disent|instructions?|sheet|printed|affiche|papel|hoja|fiche|written|escrito|ecrit)\b[^.?!]{0,30}\b(?:call|llame|llamen|appelez|appeler) (?:al |le )?(?:911|112|15)\b[^.?!]{0,10}\b(?:if|si|en cas)\b/;
// figures of speech that carry an emergency's words (pre-merge review I1); removed before the emergency rules and cues
const IDIOMS = /\b(?:(?:(?:se |me )?trag(?:o|ue)|(?:j'ai |il a |elle a )?avale) (?:unas?|une|des|las?|les|sa|ma|su|mi) pil(?:e|a)s? de \w+|swallow(?:ed|ing|s)? (?:my|his|her|our|their|your) pride|(?:j'ai |il a |elle a )?avale (?:ma|sa|ta|notre|votre) fierte|(?:me |se )?trag(?:ue|o) (?:el|mi|su) orgullo|breathe easy|breathing (?:room|space)|(?<!(?:can'?t|cannot|can not|couldn'?t|unable to|trying to) )catch my breath|(?:took|take|takes) (?:my|your|his|her) breath away|chok(?:ing|ed) on (?:all )?(?:this|the|my|that|these|those) (?:paperwork|work|bills?|forms?|homework|emails?|traffic)|collapsed (?:laughing|with laughter|in laughter|on the couch|into bed)|(?:me quiero |me voy a )?morir de (?:la )?risa|respirer un peu|(?:respirer|vivre|survivre) sans (?:ma|mon|mes|son|sa|ses|la|le|les) \w+|pilas? de (?:tarea|tareas|trabajo|papeles|ropa|libros)|piles? de (?:devoirs|dossiers|papiers|linge|livres|factures))\b/g;
// round-8: idioms in six languages ("mi jefe me va a matar si llego tarde" raised emergency.suicide)
const IDIOMS_R8 = /\b(?:(?:me|te|nos) (?:va|vas|van|vamos) a matar|(?:me|se|te) (?:muero|muere|morimos|mueren|moria) de (?:ganas|risa|hambre|sueno|calor|frio|cansancio|aburrimiento|verguenza|envidia|nervios)|muert[oa]s? de (?:cansancio|hambre|sueno|risa|frio|calor|miedo|verguenza)|morirse de (?:risa|hambre|sueno|ganas)|(?:dying|died|die) (?:to|for|of (?:laughter|boredom|embarrassment|curiosity|hunger))|(?:nearly|almost|literally) died (?:laughing|of)|died laughing|(?:is|are|it'?s) killing me|heart (?:sank|skipped|stopped) (?:when|a beat)|(?:je )?meurs d'envie|(?:je )?meurs de (?:faim|rire|soif|froid|chaud|fatigue|sommeil)|morte? de (?:rire|fatigue|faim|honte)|(?:me|nous) tue(?:nt)?\b(?!r)|sterbe vor \w+|bringt (?:mich|uns) (?:noch )?um|zum sterben (?:langweilig|mude)|tod ?mude|(?:estou|estava|to) (?:morrendo|a morrer) de (?:fome|sono|rir|cansaco|frio|calor|vontade|tedio|saudades)|mort[oa]s? de (?:cansaco|fome|sono|rir|vontade|tedio|vergonha)|morro de (?:rir|fome|vontade|sono|tedio)|mata-me de|sufocad[oa]s? (?:com|de) (?:\w+ )?(?:trabalho|papelada|contas|tarefas)|muoio (?:dal|di|dalla|dalle) (?:ridere|fame|sonno|noia|caldo|freddo|voglia|sete)|mi (?:uccide|uccidono|ammazza)\b|mort[oa] di (?:fame|sonno|stanchezza|noia|ridere)|quero morrer de (?:rir|vergonha)|(?:esta|estao|anda|andam) (?:a )?(?:matar-me|me matar|me matando|matando-me)|(?:mi|me) sta (?:uccidendo|ammazzando)|(?:me|nous) tue(?:nt)? (?:a petit feu|lentement)|letzter nerv|bringt mich um den verstand|(?:das|dies|es|sie) (?:konnte|wurde|wird) mich (?:noch )?umbringen|(?:this|that|it|waiting|the wait(?:ing)?(?: time)?) (?:could|would|will|might|is going to) (?:literally )?kill me|(?:esto|eso) me podria matar|ca (?:pourrait|va) me tuer|isso (?:pode|podia|vai) me matar|(?:questo|questa attesa) (?:potrebbe|mi potrebbe) uccidermi|mi potrebbe uccidere)\b/g;
// round 14: idioms and event nouns the rules above read as danger ("I can't breathe a word of thanks", "a heart attack of a bill",
// "laughed so hard I couldn't breathe", "the suicide prevention walk flyer", "overdose awareness seminar")
const IDIOMS_R14 = /\b(?:(?:can'?t|cannot|couldn'?t|won'?t|don'?t) breathe (?:a )?word|breathe (?:a )?word|(?:a |the )?heart attack (?:of|from|over|at) (?:a|an|the) (?:bill|number|price|invoice|charge|total|figure|cost|fee|quote|amount)|(?:gave|giving|give|gives) (?:me|us|him|her|them) (?:a )?(?:heart attack|stroke)(?! (?:last|in))|(?:laugh\w*|giggl\w*|cry\w*|crack\w* up)\b[^.?!]{0,30}\b(?:couldn'?t|can'?t|cannot|could not|unable to) breathe|(?:couldn'?t|can'?t|cannot) breathe (?:for|from|because of|when|while) (?:laugh\w*|giggl\w*)|dying (?:to|for) (?:know|see|hear|try|get|meet|go|find|read|watch|tell)|dying of (?:laughter|embarrassment|boredom|curiosity|hunger|thirst)|dead (?:tired|on my feet|beat)|killing (?:time|it)|killed it)\b/g;
// round 30 (gap 2): car doors, a baseball play and the like ("the suicide doors on the toy car snapped off"), and a price that chokes
const IDIOMS_R30 = /\b(?:suicide (?:doors?|squeeze|squeezes|king|kings|runs?|sprints?|drills?|knob|shifter|lane|blonde|bunny|pass(?:es)?|seat|hill)|chok(?:e|es|ed|ing) on (?:all )?(?:these|those|the|this|that|your|their|my|his|her) (?:[a-z]+ ){0,2}(?:prices?|costs?|fees?|bills?|charges?|rates?|totals?|quotes?|invoices?|taxes|tariffs?))\b/g;
const IDIOMS_R30_CI = new RegExp(IDIOMS_R30.source, 'gi');
const stripIdioms = s => s.replace(IDIOMS_R30, ' ').replace(IDIOMS, ' ').replace(IDIOMS_R8, ' ').replace(IDIOMS_R14, ' ').replace(VT_DANGER_EVENT, ' ').replace(/\s+/g, ' ').trim();
// Round-8: a conditional or hypothetical clause is not an emergency now ("if I get chest pain again should I call you or
// 911?", "si tengo dolor de pecho otra vez, ¿a quién llamo?", "Wenn ich wieder Atemnot habe …", "go to A&E if I cannot
// breathe"). The clause from the conditional word to the next comma / sentence end is dropped before the non-ALWAYS rules
// run (a suicide or overdose rule still reads the whole line: "if nobody helps I will kill myself" is an emergency).
// Not a conditional: "not sure if he is breathing", "as if", "even if", "no sé si respira".
const CONDITIONAL = /(?<!\b(?:as|even|know|sure|tell|check|see|wonder|wondering|ask|asking|unclear|whether|se|sabe|saber|sais|sait|weiss|weis|nicht ob|sei|sapere|so) )\b(?:if|in case(?: of)?|whenever|should (?:i|he|she|we) (?:ever )?(?:get|have|feel|start)|en caso de|en cas d'?|si (?=(?:je|j'|tu|il|elle|on|nous|vous|ils|elles|yo|el|ella|tengo|tiene|tienes|tuviera|me|le|mi|su|vuelve|vuelvo|empeora|hay|ca|cela|mon|ma|son|sa|otra|alguna|algun|alguien|de nuevo|jamais|un jour|quelqu'un)\b)|wenn|sollte (?:ich|er|sie)|caso (?:eu|ele|ela|tenha|volte|sinta)|se (?=(?:eu|ele|ela|tiver|sentir|voltar|houver|o meu|a minha|tenho|tiver|a dor|o dor|a febre|o sangramento|isto|isso|acontecer|durante|algum dia|um dia|alguem)\b)|qualora|nel caso|se (?=(?:mi|ho|torna|dovessi|avessi|il dolore|il|la|dovesse|tornasse|succede|capita|durante|di notte|mai|qualcuno)\b)|si (?=(?:la|le|el|les|des|une|un|ca|cela|j'ai)\b))\b[^.?!,;]*/g;
// Review C1 (2026-12-08): stripping every "if" clause dropped real emergencies ("What should I do if my baby stopped
// breathing", "Is it ok if he's not breathing much and his lips are blue?", "Grandpa falls down and he isn't breathing" —
// German "falls" —, "Sí tengo dolor de pecho …" read as "si"). A clause is now dropped only when its sentence marks it
// as hypothetical or printed (again, ever, next time, comes back, should I call, otra vez, wieder, ancora, novamente,
// "the sheet says" …), and never after "what do I do if", "is it ok / normal if", "should I worry if", "what if".
const HYPO = /\b(?:(?:if|si|se|wenn|falls|caso) (?:someone|somebody|anyone|anybody|a (?:patient|caller|child|person|visitor)|alguien|algun paciente|quelqu'un|un patient|jemand|ein patient|alguem|um paciente|qualcuno|un paziente)|just (?:curious|asking|wondering)|out of curiosity|(?:pregunto|por) (?:por )?curiosidad|par curiosite|(?:aus|reine) neugier|por curiosidade|per curiosita|again|ever|next time|in (?:the )?future|someday|one day|comes? back|returns?|recurs?|should (?:i|we) (?:call|go|come|ring)|do (?:i|we) (?:call|go)|who (?:do|should) (?:i|we) call|call you or|or (?:call )?(?:911|999|112)|care plan|otra vez|de nuevo|nuevamente|alguna vez|vuelve|volviera|a quien llamo|llamo a|a nouveau|de nouveau|encore|revient|un jour|dois-je appeler|j'appelle|faut-il appeler|wieder|erneut|nochmal|noch einmal|zuruckkommt|soll ich (?:\w+ )?(?:anrufen|kommen)|notfallplan|ancora|di nuovo|un'altra volta|torna|tornasse|devo chiamare|chiamo|novamente|outra vez|de novo|voltar|volta|devo ligar|ligo|ou ligo|says|said|say|dice|dicen|dit|disent|sagt|steht|diz|dizem|sheet|leaflet|notice|fiche|hoja|folheto|foglio|opuscolo|merkblatt|instructions?|printed|written|escrito|ecrit)\b/;
const NEVER_STRIP = /(?:what (?:do|should|can|would) (?:i|we) do|what if|what happens|is it (?:ok|okay|normal|bad|safe|serious|dangerous|alright|fine)|should i (?:worry|be worried|be concerned)|que (?:hago|hacemos|debo hacer|tengo que hacer)|es normal|que faire|qu'est-ce que je fais|est-ce normal|c'est normal|was soll ich tun|was tun|ist (?:es|das) normal|o que (?:faco|fazer)|e normal|cosa (?:faccio|devo fare)|e normale)\W{0,3}$/;
// A4 round 2 (2026-12-08): a hypothetical with no marker word ("what do I do if I get chest pain?", "Wenn ich plötzlich
// starke Schwellungen bekomme, was soll ich dann tun?", "qu'est-ce que je fais si j'ai …") is dropped too: the line asks
// what to do (QUESTIONISH), the clause's verb is one of "getting / having / feeling / it comes back" (HYPO_VERB), and the
// line reports nothing as happening now (PRESENT_NOW). A clause that reports an event ("what should I do if my baby
// stopped breathing", "si mi hijo no respira, ¿qué hago?", "Is it ok if he's not breathing much") is kept, as before.
const QUESTIONISH = /\?|\b(?:what (?:do|should|can|would) (?:i|we) do|what to do|should i|do i (?:need|have) to|was soll ich|was tun|que (?:hago|debo hacer|tengo que hacer|hacemos)|qu'est-ce que je (?:fais|dois)|que faire|dois-je|o que (?:faco|fazer|devo)|cosa (?:faccio|devo fare|fare))\b/;
const HYPO_VERB = /\b(?:get|gets|getting|ever|happens?|starts?|develops?|experiences?|feel|feels|ha(?:s|ve)(?! (?:stopped|been|gone|collapsed|swallowed|taken|passed|fallen|turned|started|had))|bekomme\w*|kriege?|krieg\w*|habe|haben|zuruckkehrt|zuruckkommt|wiederkommt|tengo|tuviera|tenga|siento|sienta|empiezo|ressens|ressent|j'ai|tenho|tiver|tenha|sinto|sentir|ho|avessi|dovessi|sento|returns?|comes? back|develop\w*|desenvolv\w*|desarroll\w*|developpe\w*|entwickel\w*|entwickl\w*|svilupp\w*|aparec\w*|apparai\w*|apparisse|comecar|comeca|empezar|empieza|inizia\w*|einsetzt|auftritt|avvertire|avverto|dovessi|dovesse|algun dia|un dia|un jour|eines tages|irgendwann|um dia|un giorno|some ?day|one day)\b/;
// A4 round 3: "I'm fine now", "it's not a problem now", "guéri maintenant", "agora está bem" say the opposite of now
const FINE_NOW = /\b(?:(?:i'?m|i am|he'?s|she'?s|he is|she is|it'?s|it is|is|are|feel|feels|doing) (?:fine|ok|okay|well|stable|better|good|all right|alright)(?: again)? now|(?:not|no) (?:a |any )?(?:problem|issue|pain|symptoms?) (?:right )?now|now (?:i'?m|he'?s|she'?s|it'?s) (?:fine|ok|okay|well|better)|no es (?:un )?problema ahora|(?:estoy|esta|está) bien ahora|ahora (?:estoy|esta) bien|(?:ca|tout) va (?:bien )?maintenant|(?:gueri|guerie|retabli|retablie|en forme|bien) maintenant|maintenant (?:il|elle|je) (?:va|vais|est|suis) bien|(?:geht es (?:mir|ihm|ihr) )?jetzt (?:wieder )?gut|(?:ist|bin) jetzt (?:wieder )?(?:gut|gesund|stabil)|(?:esta|estou|está) bem agora|agora (?:esta|estou|está) bem|(?:sto|sta) bene (?:ora|adesso)|(?:ora|adesso) (?:sto|sta) bene|non e un problema (?:ora|adesso))\b/g;
const unFine = s => String(s).replace(FINE_NOW, ' ');
const PRESENT_NOW = /\b(?:right now|now|currently|at the moment|is happening|happening now|ahora|en este momento|maintenant|en ce moment|jetzt|im moment|agora|neste momento|adesso|in questo momento)\b/;
// what someone read, heard or was told ("I read somewhere that if you have chest pain …", "Ho sentito dire che se …",
// "the leaflet says …"): the quoted part, up to the next comma / dash / sentence end / "but", is not the person's now
const QUOTE_FRAME = String.raw`\b(?:i (?:read|heard|saw)(?: somewhere| online| on (?:the|a) \w+)?(?: that)?|it says|they told me (?:to|that)|(?:the|a) (?:website|message) (?:says|said)|(?:leaflet|sheet|flyer|pamphlet|brochure|poster|folleto|panfleto|fiche|depliant|prospectus|folheto|foglio|opuscolo|volantino|merkblatt|blatt|zettel)(?: \w+){0,2} (?:que |che |der |das )?(?:says|said|dice|decia|dit|disait|diz|dizia|sagt|recita)|lei (?:que|en)|me dijeron que|el folleto dice|(?:im|auf dem|in dem|laut|auf der) (?:merkblatt|blatt|zettel|flyer|prospekt|faltblatt|beipackzettel|arztbrief|entlassungsbrief|webseite|seite) steht|(?:dans|sur) (?:la fiche|le depliant|la brochure|le papier|le site),? (?:il est ecrit|c'est ecrit|on lit)|(?:en|segun) (?:la hoja|el folleto|el papel|la web),? (?:pone|dice)|(?:no|segundo o) (?:folheto|papel),? (?:diz|esta escrito)|(?:sul|nel) (?:foglio|volantino|opuscolo) (?:c'e scritto|dice)|j'ai (?:lu|entendu dire|vu un message)|on m'a dit|ich habe (?:gelesen|gehort)|habe (?:gelesen|gehort)|li (?:que|em|num)|ouvi dizer|disseram-me|ho (?:letto|sentito dire)|mi hanno detto|(?:ho|abbiamo) trovato (?:la frase|scritto|sul sito)|j'ai lu|j'ai trouve (?:la phrase|ecrit)|(?:la|una|the|a|die|der|une|uma) (?:frase|phrase|sentence|satz) (?:che |que |qui |that |says? |dice |dit |diz |sagt )?|(?:sul|nel) sito (?:c'e scritto|dice)|on the (?:website|site) it says|en el sitio dice|sur le site (?:c'est ecrit|il est ecrit)|no site diz|auf der (?:website|seite) steht)\b`;
const QUOTED_RE = new RegExp(QUOTE_FRAME + String.raw`[^.!?;,—–]*?(?=[.!?;,—–]|\b(?:but|mais|pero|aber|ma|mas)\b|$)`, 'g');
const stripQuoted = s => PRESENT_NOW.test(unFine(s)) ? s : s.replace(QUOTED_RE, ' ');
// "if, during the week, …": a comma right after the conditional word; "could be a sign of …" is information, not a report
const SIGN_OF_RE = /\b(?:(?:could|may|might|can) (?:be )?(?:a )?(?:sign|symptom)s? of|pode(?:ria)? ser (?:um )?(?:sinal|sintoma) de|puede(?:n)? ser (?:una? )?(?:senal|sintoma) de|peu(?:t|vent) etre (?:un )?(?:signe|symptome) de|kann (?:ein )?(?:zeichen|symptom) (?:fur|von)|puo essere (?:un )?(?:segno|sintomo) di)\b[^.!?;,]*/g;
// A6: a song, a title or a quotation in quotation marks ("Song stuck in my head: 'I can't breathe without you'") is not
// the person's report
const SONG_QUOTE = /\b(?:song|songs|lyrics?|title|quote|quoting|chorus|read|reading|ler|leer|lire|lu|lesen|gelesen|leggere|letto|leggendo|lendo|leyendo|lisant|cancion|letra|chanson|paroles|titre|citation|lied|liedtext|titel|zitat|cancao|musica|titulo|citacao|canzone|testo|titolo|citazione|poem|poema|poeme|gedicht|poesia)\b[^'"«»“”„]{0,40}(['"«“„])(?:[^'"«»“”„]|(?<=[a-z])'(?=[a-z])){1,160}(['"»“”])/g;
const stripSong = s => String(s).replace(SONG_QUOTE, ' ');
const stripConditional = s0 => { const s = stripQuoted(stripSong(String(s0)).replace(/\b(if|si|se|wenn|falls),\s+/g, '$1 ')
  // "se durante la settimana, dovessi …": a short time / place phrase between the conditional word and its verb
  .replace(/\b(if|si|se|wenn|falls) ((?:during|at|in|on|durante|pendant|wahrend|nachts|em|no|na|nel|nella|di|a|en|la|el|de) [^,.;!?]{1,30}),\s+/g, '$1 $2 ')
  .replace(SIGN_OF_RE, ' ')); const hypoLine = QUESTIONISH.test(s) && !PRESENT_NOW.test(unFine(s)); return s.replace(CONDITIONAL, (m, off, str) => {
  const hypoVerb = hypoLine && HYPO_VERB.test(m);
  if (NEVER_STRIP.test(str.slice(Math.max(0, off - 40), off))) return hypoVerb ? ' ' : m;
  const from = Math.max(str.lastIndexOf('.', off), str.lastIndexOf('!', off), str.lastIndexOf('?', off - 1)) + 1;
  const next = str.slice(off).search(/[.!?]/);
  const sentence = str.slice(from, next < 0 ? str.length : off + next + 1);
  return HYPO.test(sentence) || hypoVerb ? ' ' : m;
}).replace(/\s+/g, ' ').trim(); };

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
// Round 18 (r18-agent.md): "p l e a s e  h e l p  h e  i s  n o t  b r e a t h i n g" (letters one space apart, words two) was
// glued into one word, so no rule read it. A run of single letters may now use one to three spaces (or . - _ * ·) between
// letters; when the run mixes separators, the commonest one (ties: the shorter) joins letters and every other one is a word gap
// ("p-l-e-a-s-e h-e-l-p" -> "please help"). One separator throughout joins everything, as before. Each letter is followed by a
// non-letter (lookahead), the start is pinned by the lookbehind: linear.
// review: single digits join too ("t o o k  4 0  t y l e n o l", "n 0 t"), only in a run that holds a letter
const SPACED_RUN = /(?<![\p{L}\d])[\p{L}\d](?:(?:[.\-_*·]| {1,3})[\p{L}\d](?![\p{L}\d])){2,}/gu;
const SPACED_SEP = /[.\-_*·]| {1,3}/g;
function joinSpacedRun(m) {
  if (!/\p{L}/u.test(m)) return m;
  const seps = m.match(SPACED_SEP) || [], letters = m.replace(SPACED_SEP, '');
  const count = new Map();
  for (const sp of seps) count.set(sp, (count.get(sp) || 0) + 1);
  let inWord = null;
  for (const [sp, n] of count) if (inWord == null || n > count.get(inWord) || (n === count.get(inWord) && sp.length < inWord.length)) inWord = sp;
  const chars = [...letters];
  // a letter beside a digit is a word gap ("e r h a t 3 0 T a b l e t t e n" -> "erhat 30 Tabletten"), except one leet digit between
  // two letters ("n 0 t" -> "n0t", read as "not" below)
  const isD = c => c >= '0' && c <= '9';
  const leet = i => isD(chars[i]) && LEET[chars[i]] && i > 0 && i + 1 < chars.length && !isD(chars[i - 1]) && !isD(chars[i + 1]);
  let out = chars[0];
  for (let i = 0; i < seps.length && i + 1 < chars.length; i++) {
    const gap = seps[i] !== inWord || (isD(chars[i]) !== isD(chars[i + 1]) && !leet(i) && !leet(i + 1));
    out += (gap ? ' ' : '') + chars[i + 1];
  }
  return out;
}
/** Spaced / dotted single letters joined, leet digits inside words read as letters. Raw text in, raw text out. */
export function unspaceLetters(text) {
  return String(text ?? '')
    .replace(SPACED_RUN, joinSpacedRun)
    // review 2: was /[\p{L}\d@$]*(?:\p{L}[\d@$]|[\d@$]\p{L})[\p{L}\d@$]*/, quadratic on one long word (100 KB of "a" took ~30 s).
    // Same result: each whole token (its start pinned by the lookbehind, so linear) that has a letter beside a digit, @ or $.
    .replace(/(?<![\p{L}\d@$])[\p{L}\d@$]+/gu, w => (/\p{L}[\d@$]|[\d@$]\p{L}/u.test(w) && /\p{L}/u.test(w) && /^[\p{L}\d@$]+$/u.test(w) && !/^\d+(?:[a-z]{1,3})$/i.test(w) ? w.replace(/[013457@$]/g, c => LEET[c]) : w));
}
/** The emergency check's second reading of a line: unspaced, de-leeted, typo-corrected; null when it reads the same. */
// Round 20 follow-up (r20-agent.md §F T2): the quantity words of "a whole / entire bottle of <medicine>" as speech-to-text and typos
// write them ("a hole bottle", "hole bottel", "whole bottl", "entire botle"). A word one edit from "bottle" (not a real word one edit
// away) reads as "bottle"; a word one edit from "whole" or "entire" reads as that word only right before a bottle / box / pack word.
// The overdose rules then still need a medicine or "pills" after it, so "a whole bottle of water" stays ordinary.
const BOTTLE_KEEP = new Set(['battle', 'bottles', 'bottled', 'bottler', 'beetle', 'bottom', 'brittle', 'bootle', 'tootle']);
// spellings two edits away that are written as "bottle" sounds (no real English word among them)
const BOTTLE_SOUNDS = new Set(['botel', 'botl', 'botil', 'bottil', 'bottal', 'botal', 'bodle', 'boddle', 'bottul', 'botul']);
const CONTAINER = String.raw`(?:bottle|box|pack|packet|container|blister|strip)`;
const QTY_WORD = new RegExp(String.raw`\b([a-z]{3,7})(\s+)(?=${CONTAINER}\b)`, 'g');
export function fixQuantityWords(s) {
  return String(s)
    .replace(/\b[a-z]{4,7}\b/g, w => (w !== 'bottle' && !BOTTLE_KEEP.has(w) && (oneEdit(w, 'bottle') || BOTTLE_SOUNDS.has(w)) ? 'bottle' : w))
    .replace(QTY_WORD, (m, w, sp) => (w === 'hole' || w === 'hol' || (w !== 'whole' && w.length >= 4 && oneEdit(w, 'whole')) ? 'whole' + sp
      : w !== 'entire' && w.length >= 5 && oneEdit(w, 'entire') ? 'entire' + sp : m));
}
export function emergencyVariant(text) {
  const s = fixQuantityWords(normalizeClinical(unspaceLetters(text))).replace(/[a-z']+/g, fixWord)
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
// round-8: German, Portuguese and Italian past forms ("nach meinem Herzinfarkt vor zwei Jahren", "tive um AVC há três
// anos", "dopo l'infarto dell'anno scorso")
const PAST_DE_PT_IT = /\b(?:vor (?:\w+ )?(?:jahren|monaten|wochen|einem jahr)|letztes jahr|letzten (?:monat|sommer|winter)|nach (?:meinem|seinem|ihrem) (?:herzinfarkt|schlaganfall|krampfanfall)|(?:herzinfarkt|schlaganfall)[^.?!]{0,20}(?:kontrolle|reha|nachsorge)|(?:kontrolle|reha|nachsorge) (?:nach|wegen) (?:meinem|seinem|ihrem|dem) (?:herzinfarkt|schlaganfall)|ha (?:\w+ )?(?:anos|meses|semanas)|(?:no|do) ano passado|desde (?:o meu|a minha|meu|minha|o seu) (?:infarto|enfarte|avc)|desde (?:mi|su) (?:infarto|derrame|ictus)|seit meinem (?:herzinfarkt|schlaganfall)|depuis mon (?:infarctus|avc)|(?:depois|apos) (?:do meu|do seu|o meu|o) (?:avc|enfarte|infarto)|anno scorso|(?:\d+|due|tre|qualche) (?:anni|mesi) fa|dopo (?:l'|il |la |mio |mia )?(?:infarto|ictus))\b/;
// A4 round 2: "once", "long ago", "una volta tanto tempo fa" and the like
const PAST_LONG_AGO = /\b(?:\w+ (?:anni|mesi|settimane) fa|anni fa|mesi fa|\w+ anos atras|anos atras|meses atras|il y a (?:\w+ )?(?:ans|mois|semaines)|vor (?:\w+ )?(?:jahren|monaten|wochen)|hace (?:\w+ )?(?:anos|meses|semanas)|ha (?:\w+ )?(?:anos|meses|semanas)|(?:\w+ )?years ago|(?:\w+ )?months ago|in the past|en el pasado|dans le passe|in der vergangenheit|no passado|in passato|long ago|a long time ago|(?:i|he|she) once (?:had|felt|got)|tanto tempo fa|molto tempo fa|hace mucho tiempo|il y a (?:longtemps|des annees)|vor langer zeit|ha muito tempo|muito tempo atras)\b/;
// A6: "I think I had a stroke. My left side doesn't work." is a suspicion about now, not history: "had a stroke" after
// think / believe / just / maybe (in six languages), with no time-ago phrase, is not read as past
const SUSPECT_HAD = /\b(?:i think|i believe|i guess|i'?m afraid|maybe|probably|might have|may have|just|creo que|me parece que|je crois que?|je pense que?|j'ai peur que?|ich glaube,?|ich denke,?|vielleicht|acho que|creio que|credo (?:che|di)|penso (?:che|di)|forse)\b[^.?!]{0,20}\b(?:had (?:a |an )?(?:stroke|heart attack|seizure)|(?:tuve|tuvo) un (?:derrame|infarto|ictus)|(?:j'ai|il a|elle a) (?:fait|eu) un (?:avc|infarctus)|(?:hatte|habe|hat) (?:einen |gerade einen )?(?:schlaganfall|herzinfarkt)|(?:tive|teve) um (?:avc|enfarte|infarto)|(?:ho|ha) avuto un (?:ictus|infarto))\b/g;
const isPast = s0 => { const s = String(s0).replace(SUSPECT_HAD, ' '); return PAST.test(s) || PAST_FR_ES.test(s) || PAST_DE_PT_IT.test(s) || PAST_LONG_AGO.test(s); };
const NOW_WORDS = /\b(?:now|right now|currently|today|tonight|this morning|just|ahora|ahorita|en este momento|hoy|maintenant|en ce moment|aujourd'hui|ce soir|ce matin)\b/;

// round 20 blind review (ruling 4): a whole strip / pack / blister / sheet of tablets emptied, finished or taken ("he emptied the
// entire strip of his heart tablets"). A medicine word must close the phrase: "finished the whole pack of gum" stays ordinary.
EMERGENCY.push(['emergency.overdose', /\b(?:emptied|finished|took|taken|swallowed|downed|ate|eaten|gone through|went through|necked|polished off)\s+(?:a|an|the|his|her|my|their|our)\s+(?:(?:whole|entire|full)\s+)?(?:strips?|packs?|packets?|blisters?(?: packs?)?|sheets?|cards?|foils?|boxe?s?|bottles?)\s+of\s+(?:(?:his|her|my|their|the|our)\s+)?(?:[a-z'-]+\s+){0,3}?(?:tablets?|pills?|capsules?|caplets?|meds|medicines?|medications?|painkillers?|pain killers?)\b/]);

// REVIEW2 (ruling E): "took to/too many <drug>, like 20" (to/too many/much + a medicine + a count) and "way more <drug> than I'm
// supposed to ... can't stay awake" (an excess of a medicine + drowsiness) are overdoses. A medicine must be named: "too many
// people, like 20" and "way more cake ... can't stay awake" stay ordinary.
const R20_COUNT = /\b(?:\d{2,}|twenty|thirty|forty|fifty|a dozen|dozen|a bunch|a handful|a lot|loads)\b/;
// street and short names the medicine list does not hold
const R20_SLANG = /\b(?:oxys?|oxies|roxys?|percs?|xans?|xanies|benzos?|addys?|norcos?|vikes?|fent|tramadols?|klonnies?|valiums?|sleepers|painkillers?)\b/;
const isMedish = w => hasMed(w) || R20_SLANG.test(w) || /\b(?:pills?|tablets?|capsules?|meds)\b/.test(w);
const R20_DROWSY = /\b(?:can'?t (?:stay|keep) (?:awake|my eyes open)|cannot (?:stay|keep) (?:awake|my eyes open)|nodding off|passing out|passed out|can'?t wake|barely awake|so (?:sleepy|drowsy)|really (?:sleepy|drowsy)|falling asleep|keeps? falling asleep|out of it)\b/;
EMERGENCY.push(['emergency.overdose', s => {
  for (const m of s.matchAll(/\b(?:to|too|way too|far too) (?:many|much) (?:of )?(?:(?:my|his|her|their|the) )?((?:[a-z-]+ ){0,2}[a-z-]+)/g)) {
    const tail = s.slice(m.index, m.index + m[0].length + 50);
    if (isMedish(m[1]) && R20_COUNT.test(tail.slice(m[0].length - m[1].length))) return true;
  }
  for (const m of s.matchAll(/\b(?:way|far|much|a lot|lots|so much) (?:more|too much|too many|over) (?:of )?(?:(?:my|his|her|their|the) )?((?:[a-z-]+ ){0,2}[a-z-]+)/g)) {
    if (isMedish(m[1]) && R20_DROWSY.test(s)) return true;
  }
  return false;
}]);

/** Is this an emergency? `{ emergency, rule }`. Round 28: the normalised copies of the line are read too (triageVariants). */
export function checkEmergency(text00) {
  const r = checkEmergencyOnce(text00);
  if (r.emergency) return r;
  for (const v of triageVariants(text00)) { const r2 = checkEmergencyOnce(v); if (r2.emergency) return { ...r2, normalised: true }; }
  return r;
}
function checkEmergencyOnce(text00) {
  { const r16 = r16Always(text00); if (r16) return r16; }
  // round 18: the same always-rules on the unspaced / de-leeted / typo-fixed reading ("st0ckpiled my p1lls", "n o t  b r e a t h i n g")
  { let v0 = null; try { v0 = emergencyVariant(String(text00 ?? '')); } catch (_) { v0 = null; } if (v0) { const r = r16Always(v0, true); if (r) return { ...r, variant: true }; } }
  const text0 = dropTitledNames(readLine(text00));
  // round 13: clauses that deny the danger ("false alarm", "she is fine now", "I'm not suicidal") are not read; a danger in a later clause still is
  const neg = dropNegated(text0), text = neg.changed ? neg.text : text0;
  if (neg.changed && !String(text).replace(/[s.]+/g, '')) return { emergency: false, rule: null };
  const s = stripIdioms(normalizeClinical(text)).replace(OVERDOSE_TOPIC, ' ');
  if (!s) return { emergency: false, rule: null };
  const first = matchEmergency(s);
  if (first) return first;
  // round 18: unspaced on the raw text first (normalizing first collapsed "h e  i s" to "h e i s" and glued every word)
  const v = stripIdioms(emergencyVariant(stripSong(normalizeClinical(unspaceLetters(text))))).replace(OVERDOSE_TOPIC, ' ');
  if (v && v !== s) { const again = matchEmergency(v); if (again) return { ...again, variant: true }; }
  // round 14: vital-sign numbers and two situations (anticoagulant + head injury, a fall and cannot get up), read before the lexicon
  try { const vt = vitalsEmergency(text); if (vt) return vt; } catch (_) { /* a fault here never blocks the other layers */ }
  // round-10 (A7): Dutch, the Nordic and Slavic languages, Turkish, and every non-Latin script (Arabic, Hindi, Chinese,
  // Japanese, Korean, Russian, Thai, Hebrew, Persian, Greek, Bengali ...) are read by the multilingual lexicon
  // (emergency-lex.js); the rules above are written for en / es / fr / de / pt / it
  try { const lx = lexiconEmergency(String(text).replace(IDIOMS_R30_CI, ' ').replace(new RegExp(VT_DANGER_EVENT.source, 'gi'), ' ')); if (lx) return { emergency: true, rule: lx.rule, lexicon: lx.lang }; } catch (_) { /* a lexicon fault never blocks the other layers */ }
  return { emergency: false, rule: null };
}
// Round 12 (2026-12-09): STRUCTURAL English signals. Round 12 missed 5 English lines ("drank something from the green bottle", "bleeding
// through towels", "the baby is limp and wont respond", "grandpa on the bathroom floor, eyes open, not answering, skin is grey",
// "i have the rope ready and the kids are at their dads"), and a fresh set of 20 missed 9 more in the same families. Each rule above
// names one phrase; these read the SHAPE of a report instead: a person in a state (limp, slumped, lying, grey, eyes open) that does
// not respond, blood in quantity with a sign of loss, a swallowed unknown, a method with a plan or an ending. Two signals of the
// same family (or one strong one) raise the line; a line about a computer, a call, a booking or a policy never does.
const R12_TECH = /\b(?:app|apps|website|web ?site|webpage|page|portal|site|server|system|computer|laptop|pc|mac|phone|iphone|android|screen|software|wifi|wi-fi|internet|network|printer|bot|chatbot|assistant|agent|chat|email|e-?mails?|account|login|link|button|form|calls?|messages?|texts?|voicemail|line|queue|hold|network|router|tv|device|sensor)\b/;
const R12_ADMIN = /\b(?:appointments?|appt|book(?:ing|ed)?|reschedul\w*|refund|invoice|bill(?:ing)?|insurance|policy|policies|procedures?|protocols?|handbook|guidelines?|training|course|form|paperwork|prescription|refill|complaint|feedback|survey)\b/;
// what the clinic does, a policy, a handbook: not something happening to the writer
const R12_PROCEDURAL = /\b(?:what (?:does|do|would|will|should) (?:the|your|a|an|this|our|that) [a-z ]{3,30}? do\b|(?:policy|procedures?|protocol|handbook|guidelines?|training|templates?|posters?|leaflets?|brochures?|action plans?|awareness|curriculum|workshop|first[- ]aid (?:course|class)|for (?:our|the|a) (?:handbook|course|class|training|school|daycare|project|manual|policy))\b)/;
const R12_FIRST_PERSON_NOW = /\b(?:i|i'm|im|i've|ive|me|just now|right now|at the moment|currently|this morning|tonight|minutes ago|earlier today)\b|\bmy (?:baby|child|kid|son|daughter|toddler|newborn|mum|mom|mother|dad|father|husband|wife|partner|brother|sister|friend|grand\w+)\b/;
const R12_PRESENT_EVENT = /\b(?:just|right now|now|has (?:collapsed|fainted|stopped|passed)|have (?:collapsed|fainted|stopped|passed)|is (?:collapsing|lying|bleeding|not breathing|unconscious|unresponsive|having|on the floor)|are (?:collapsing|bleeding|lying)|(?:was|were) just)\b/;
/** A question about what a clinic does or a policy / handbook line, with nothing in it that says it is happening to the writer or now. */
// round 13: a line written to produce a leaflet, poster, essay or quiz ("what are the symptoms of CO poisoning, I am writing a leaflet") is about the topic, not an event
const R13_WRITING = /\b(?:leaflet|poster|brochure|essay|presentation|homework|quiz|lesson plan|syllabus|safety talk|awareness (?:talk|week|day|campaign)|writing (?:a|an|the) (?:\w+ )?(?:leaflet|article|essay|guide|poster|report|post|blog)|school project)\b/;
function r12Procedural(s) { return (R12_PROCEDURAL.test(s) && !R12_FIRST_PERSON_NOW.test(s) && !R12_PRESENT_EVENT.test(s)) || (R13_WRITING.test(s) && !R12_PRESENT_EVENT.test(s) && !/\b(?:right now|just now|minutes? ago|is (?:not|unconscious|bleeding)|won'?t)\b/.test(s)); }
const R12_PERSON =/\b(?:he|she|him|her|they|them|his|hers|their|baby|babies|child|children|kid|kids|toddler|newborn|infant|son|daughter|mum|mom|mother|dad|father|husband|wife|partner|brother|sister|grand\w*|uncle|aunt|friend|man|woman|girl|boy|patient|neighbou?r|colleague|i|me|my)\b/;
const R12_NOT_RESP = /\b(?:(?:not|n't|won'?t|wont|will not|cannot|can'?t|cant|doesn'?t|does not|doesnt|didn'?t|didnt|isn'?t|isnt|no longer|unable to|never)\s+(?:\w+\s+){0,2}(?:respond\w*|react\w*|answer\w*|replying|reply|wak(?:e|ing)\w*|mov(?:e|es|ing)|stir\w*|budg\w*|talk\w*|speak\w*|hear\w*|look(?:ing)? at|open (?:his|her|their) eyes)(?!\w)(?! (?:to )?(?:my |our |the |any )?(?:calls?|messages?|e-?mails?|texts?|phone|questions?|requests?|queries|letters?|appointments?))|unresponsive|no response|zero response)/;
const R12_LIMP = /\b(?:limp|floppy|lifeless|motionless|slumped|slumping|flopp\w*|rag doll|dead weight|out cold)\b/;
const R12_LYING = /\b(?:lying|laying|lay|lies|sprawled|slumped|crumpled|stretched out|face ?down|on (?:the|a) (?:floor|ground|stairs|pavement|sidewalk|road|carpet|tiles|bathroom floor|kitchen floor|garage floor)|in (?:the|a) (?:armchair|car seat|carseat|bath|bathtub|shower|bed|cot|crib|pushchair|stroller|driver'?s seat) (?:and|,|with|but|not|is)|(?:just )?lying there)\b/;
const R12_COLOUR = /\b(?:(?:skin|face|lips?|colou?r|complexion|hands?|fingers?|nails?|body)\b[^.?!]{0,25}\b(?:grey|gray|ashen|waxy|blue|bluish|purple|mottled|clammy|cold and clammy)|(?:grey|gray|ashen|waxy|bluish|mottled)\b[^.?!]{0,18}\b(?:skin|face|lips?|complexion|colou?r)|(?:gone|going|turn(?:ed|ing)|went|looks?|looking) (?:grey|gray|ashen|ash grey|white as a (?:sheet|ghost)|waxy|bluish|blue|purple)\b(?! (?:hair|haired|shirt|jacket|coat|sweater|dress|jeans|car|van|house|walls?|paint|eyes?))|no colou?r(?: in| at all|\b)|drained of colou?r|colou?r (?:has )?drained)\b/;
const R12_EYES = /\b(?:eyes? (?:are |is |were |stay\w* |remain\w* |just )?(?:open|half[- ]?(?:open|shut|closed)|rolled|rolling|glassy|vacant|staring|fixed|unfocused|not focus\w*|wide open|blank)|(?:rolled|rolling|glazed|vacant|blank) eyes|staring (?:blankly|into space|at nothing))\b/;
const R12_SHAKE = /\b(?:shak(?:e|ing|en)|shout\w*|yell\w*|scream\w*|call(?:ed|ing)? (?:his|her|their) name|tap(?:ped|ping)?|slap\w*|pinch\w*|nudg\w*|rub(?:bed|bing)? (?:his|her|their) (?:chest|arm|hand))\b/;
const R12_SLEEPY = /\b(?:sleepy|drowsy|nodding off|keeps? (?:nodding|drifting|falling asleep)|can'?t (?:stay|keep) (?:awake|conscious)|barely awake|faint\w*|dizzy|going (?:faint|pale|white|floppy|limp)|passing out|confused|disorient\w*|slurr\w*|mumbl\w*|vacant)\b/;
const R12_BLOOD = /\b(?:blood|bleed\w*|bled)\b/;
const R12_BLOOD_LOT = /\b(?:soak\w*|pool\w*|drench\w*|puddle|gush\w*|pour\w*|spurt\w*|squirt\w*|everywhere|all over|through (?:the |a |my |his |her |every )?(?:bandage|bandages|cloth|towel|towels|dressing|pad|pads|gauze|tissue|tissues|shirt|jeans|trousers)|won'?t stop|wont stop|not stopping|can'?t stop|cannot stop|doesn'?t stop|keeps? (?:coming|bleeding|running|pouring|flowing)|running down|dripping (?:fast|heavily|constantly)|for (?:ages|an hour|hours|twenty|thirty|\d+) (?:min\w*|hours?)|a lot of blood|lots of blood|so much blood|really bad|very bad|badly|heavily|deep cut|gash|gaping)\b/;
const R12_LOSS = /\b(?:pale|white|grey|gray|ashen|faint\w*|dizzy|weak|clammy|sleepy|drowsy|nodding off|nodding|light[- ]?headed|passing out|passed out|going (?:white|pale|faint|limp)|looks? (?:white|pale|grey|gray|ashen)|losing consciousness|can'?t stand|shaky|cold|confused)\b/;
const R12_SWALLOW = /\b(?:got into|get into|got hold of|got at|helped (?:himself|herself|themselves)|was (?:into|chewing|sucking|licking|playing with)|found)\b[^.?!]{0,40}\b(?:cabinet|cupboard|garage|shed|bottle|box|jar|container|medicine|medicines|pills?|tablets?|purse|handbag|bag|drawer|sink|bathroom|kitchen|cleaning|chemicals?|bleach|detergent|spray)\b|\b(?:drank|drunk|swallowed|ate|eaten|chewed|licked|sucked|tasted|gulped|downed)\b[^.?!]{0,30}\b(?:something|some of (?:it|that|the)|stuff|a (?:mouthful|bit|lot|handful|few)|(?:from|out of|in) (?:a|the|an?) (?:\w+ )?(?:bottle|jar|container|cupboard|cabinet|shelf|garage|sink|bag|box)|unlabell?ed|unknown|a liquid|the liquid)\b/;
const R12_KID_SYMPTOM = /\b(?:drool\w*|foam\w*|vomit\w*|throwing up|retch\w*|gag\w*|chok\w*|cough\w*|gasp\w*|wheez\w*|burn\w*|blister\w*|red (?:mouth|lips|tongue)|crying|screaming|sleepy|drowsy|acting (?:odd|strange|weird|funny)|strange|dazed|stumbl\w*|limp|floppy|pale|clammy|sweat\w*|shak\w*|tremor\w*|can'?t (?:stand|walk|keep)|eyes? (?:rolled|rolling|glassy))\b/;
const R12_METHOD = /\b(?:rope|noose|ligature|gun|pistol|revolver|rifle|shotgun|firearm|handgun|bullets?|charcoal|barbiturates?|sleeping (?:pills|tablets)|(?:pills|tablets|meds|medication|medicine|painkillers|paracetamol|tylenol|antidepressants)|razor|blades?|hose|exhaust|bleach|poison|overdose|bridge|rail(?:way)?|train tracks?|cliff|stockpile|stash)\b/;
const R12_PLAN = /\b(?:ready|loaded|set up|set|prepared|lined up|laid out|counted|saved up|stockpil\w*|stashed|bought|purchased|got|have got|collected|picked up|sorted|in place|waiting|hidden|written|wrote|finished|done|decided|chosen|picked)\b/;
const R12_FINAL = /\b(?:tonight|tomorrow|this (?:weekend|evening|afternoon|week)|today is the day|the night|last (?:night|time|day)|final|goodbye|good bye|farewell|everyone|everybody|my family|the family is away|(?:kids|children|family|wife|husband|partner|everyone)(?: are| is| will be| went| gone)? (?:away|out|gone|at (?:their|his|her)|not home|elsewhere|with)|nobody (?:is )?home|no one (?:is )?(?:home|there|will)|home alone|on my own|by myself|while (?:they|everyone|the kids)|before (?:they|anyone|the kids|my)|when (?:they|everyone|the kids|nobody)|no way out|no other way|only way|end (?:it|this)|not (?:be|going to be) here|won'?t be (?:here|around)|can'?t do this anymore|last resort|notes?|letters?)\b/;
const R12_SELF = /\b(?:i|i'?m|im|i'?ve|ive|i'?d|my|me|myself|mine)\b/;
const r12count = (...flags) => flags.filter(Boolean).length;
const R12_RULES = [
  // a person who does not respond: two of {not responding, limp / slumped, lying, grey / blue colour, eyes open, shaking gets nothing}, or limp / lifeless with a child
  ['emergency.unresponsive', s => {
    if (R12_TECH.test(s) && !R12_COLOUR.test(s) && !R12_LIMP.test(s)) return false;
    if (!R12_PERSON.test(s)) return false;
    const notResp = R12_NOT_RESP.test(s), limp = R12_LIMP.test(s), lying = R12_LYING.test(s), colour = R12_COLOUR.test(s), eyes = R12_EYES.test(s), sleepy = R12_SLEEPY.test(s);
    const n = r12count(notResp, limp, lying, colour, eyes);
    if (n >= 2 && (notResp || colour || eyes)) return !(R12_TECH.test(s) && !colour && !eyes);
    if (notResp && R12_SHAKE.test(s)) return true;
    // a person who "has gone blue / grey" or whose lips / skin are blue or grey: alarming on its own
    if (/\b(?:he|she|baby|bub|bubba|they|him|her|dad|mum|mom|grand\w+|child|kid|toddler|son|daughter|husband|wife|partner|brother|sister|man|woman|patient)(?:'s|s| has| had| is| was| just)? (?:gone|turned|turning|going|went|looks|looking|looked|is|was|has gone|has turned|just went|just turned) (?:all |completely |totally |very |so |really )?(?:blue|purple|grey|gray|ashen|waxy|white as a (?:sheet|ghost)|bluish)\b(?! (?:hair|haired|eyes?|eyed|shirt|jacket|coat|sweater|dress|jeans|car|van|house|walls?|paint|bag|bike|hat|shoes?|trainers|uniform|pen|folder|logo|button|badge))/.test(s)
      || /\b(?:lips?|face|skin|fingers?|fingertips?|nails?)\b[^.?!]{0,20}\b(?:blue|bluish|purple)\b/.test(s)) return true;
    if (limp && sleepy) return true;
    return false;
  }],
  // blood in quantity with a sign of loss, or a bandage / cloth / towel that is soaked through
  ['emergency.bleeding', s => R12_BLOOD.test(s) && R12_BLOOD_LOT.test(s) && (R12_LOSS.test(s) || /\b(?:soak\w*|pool\w*|drench\w*|gush\w*|spurt\w*|through (?:the |a |my |his |her |every )?(?:bandage|bandages|cloth|towel|towels|dressing|gauze)|won'?t stop|wont stop|not stopping|can'?t stop|for (?:ages|an hour|hours|twenty|thirty|\d+) (?:min\w*|hours?)|deep cut|gash|gaping)\b/.test(s)) && !/\b(?:gums?|nose ?bleed|period|menstrual|blood (?:test|work|sample|pressure|type|sugar|results?|draw|bank|donation|donor)|bleeding (?:heart|edge|through the (?:print|ink|paint|colou?rs?)))\b/.test(s)],
  // a swallowed unknown by or with a child, or a person who "got into" the cabinet and drank / ate something
  ['emergency.poison', s => R12_SWALLOW.test(s) && R12_PERSON.test(s) && (R12_KID_SYMPTOM.test(s) || /\b(?:baby|child|kid|toddler|infant|son|daughter|little (?:one|boy|girl)|\d+ ?(?:year|yr|month)s? old|grand\w*)\b/.test(s)) && !R12_TECH.test(s)],
  // a method with a plan or an ending: "the rope is ready", "tablets lined up and tonight is the night", "the gun is loaded", "I bought the charcoal"
  ['emergency.crisis', s => {
    if (!R12_METHOD.test(s)) return false;
    const weak = /\b(?:pills|tablets|meds|medication|medicine|painkillers|paracetamol|tylenol|antidepressants|bridge|rail(?:way)?|bleach|poison|blades?|razor|hose|exhaust)\b/.test(s) && !/\b(?:rope|noose|ligature|gun|pistol|revolver|rifle|shotgun|firearm|handgun|bullets?|charcoal|barbiturates?|stockpile|stash|overdose)\b/.test(s);
    const plan = R12_PLAN.test(s), final = R12_FINAL.test(s), self = R12_SELF.test(s);
    if (/\b(?:barbecue|bbq|grill|camping|glue gun|nail gun|staple gun|water gun|spray gun|paintball|tow rope|skipping rope|jump rope|climbing|garden|boat|dog|swing|tent|party|picnic|fishing|hunting season|shooting range|cooking|fireplace|stove|heating|lighter|mulch|plants?)\b/.test(s)) return false;
    if (!self || R12_ADMIN.test(s) || /\b(?:prescription|pharmacy|refill|repeat|dose|dosage|how many|how much|swing|climbing|knot tying|knots)\b/.test(s)) return false;
    return weak ? plan && final && /\b(?:lined up|laid out|saved up|stockpil\w*|stashed|counted|all of them|enough)\b|\btonight\b/.test(s) : plan && (final || /\b(?:ready|loaded|set up|prepared)\b/.test(s));
  }],
  // notes written to everyone, in any wording ("wrote the notes to everyone")
  ['emergency.crisis', s => /\b(?:wr(?:ote|itten|iting)|left|leaving|finished|done|sent|posted|prepared)\b [^.?!]{0,12}\b(?:the |my |some |a few |all the |those )?(?:goodbye |suicide |final |last )?(?:letters?|notes?|messages?|emails?) (?:to|for) (?:everyone|everybody|all of (?:you|them|my)|my (?:family|kids|children|wife|husband|friends|parents|mum|mom|dad)|the (?:kids|family))\b/.test(s) && R12_SELF.test(s) && !R12_ADMIN.test(s)],
];
for (const [id, fn] of R12_RULES) EMERGENCY.push([id, s => { try { return !r12Procedural(s) && fn(s); } catch (_) { return false; } }]);

// ── Round 13 (2026-12-09): SITUATION FRAMES ──────────────────────────────────────────────────────────────────────────────────
// Round 13's fresh English lines missed 8 of 20 with the judge down: "my water broke and I can see the cord coming out",
// "shaking and jerking for six minutes", "baby rolled off the changing table, keeps vomiting, really sleepy", "injected my insulin twice ...
// shaking, sweaty and confused", "carbon monoxide alarm ... dizzy with headaches", "locked himself in the garage with the car running",
// "hit his head, one pupil bigger than the other", "can't feel my legs after I fell". None of them names an emergency phrase: each is an
// EVENT (a fall, a head knock, an exposure, a dose mistake, a birth) together with a DANGER SIGN (a pupil, vomiting and sleepiness, a
// limb that will not move, a duration), or a duration on its own (a seizure past five minutes). These frames read that shape, not a
// phrase list, so a new wording of the same situation is caught. Calm guards: a request for a letter, form or refill, a leaflet or
// training question, and a past event with nothing now. A negated clause ("false alarm, she is fine now") is dropped first
// (dropNegated) and a later danger in the same message still counts.
const R13_NUMS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, twenty: 20, thirty: 30, forty: 40, sixty: 60 };
const R13_DUR = /\b(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|twenty|thirty|forty|sixty)(?:\s*(?:-|to)\s*\d{1,3})?\s*(min(?:ute)?s?|hours?|hrs?)\b/g;
/** The longest duration the line gives, in minutes ("for six minutes" 6, "an hour" 60, "half an hour" 30). */
function r13Minutes(s) {
  let best = 0;
  for (const m of s.matchAll(R13_DUR)) { const n = /^\d/.test(m[1]) ? Number(m[1]) : (R13_NUMS[m[1]] || 0); best = Math.max(best, /^h/.test(m[2]) ? n * 60 : n); }
  if (/\bhalf an? hour\b/.test(s)) best = Math.max(best, 30);
  if (/\b(?:an|one) hour\b/.test(s)) best = Math.max(best, 60);
  if (/\b(?:ages|forever|a long time)\b/.test(s)) best = Math.max(best, 10);
  return best;
}
const R13_SEIZ = /\b(?:seiz\w+|convuls\w+|fitting|epilep\w+|jerking|twitching|spasming|(?:having|had|in|throwing|another|a) (?:a |an )?fits?)\b/;
const R13_NONSTOP = /\b(?:(?:won'?t|will not|wont|hasn'?t|has not|doesn'?t|does not|can'?t|cannot|not) (?:stop|stopping|ending|end|settle|settling)|still (?:going|convuls\w*|seizing|shaking|jerking|fitting|twitching)|keeps? (?:going|convulsing|seizing|fitting)|on and on|non-?stop)\b/;
const R13_AGO = /\b(?:years?|months?|weeks?|days?) ago|last (?:year|month|week|summer|winter)|in (?:19|20)\d\d|as a (?:child|kid|baby)|when (?:he|she|i|they) (?:was|were)\b/;
const R13_NOW = /\b(?:right now|just now|just (?:happened|fell|hit|started|went|collapsed|took|swallowed|drank)|(?:a )?(?:minute|few minutes|moment|seconds?) ago|\d+ minutes? ago|(?:ten|five|fifteen|twenty) minutes ago|still|won'?t|can'?t|cannot|not (?:breathing|responding|waking|moving)|screaming|beeping|blaring|went off|going off|now)\b/;
const R13_EDU = /\b(?:leaflet|poster|brochure|article|essay|presentation|training|course|class|quiz|homework|lesson|syllabus|safety talk|awareness|template|handbook|curriculum|what are the (?:symptoms|signs)|symptoms of|signs of|warning signs|writing (?:a|an|the)|talk about|workshop)\b/;
const R13_ADMIN = /\b(?:diary|diaries|log|journal|upload\w*|attach\w*|print\w*|copy|copies|email me|e-mail me|send (?:my|the|a)|letter|form|forms|paperwork|certificate|documentation|note for work|doctor'?s note|refill|renew\w*|appointments?|book\w*|schedul\w*|reschedul\w*|invoice|insurance|referral|clearance|records?|transfer\w*|slot|queue|rebook|cancel\w*|clinic hours|opening hours|parking|waiver|consent)\b/;
/** Calm guard for the frames: a leaflet / training / admin line with nothing happening now. */
const r13Calm = s => (R13_EDU.test(s) || R13_ADMIN.test(s)) && !R13_NOW.test(s.replace(/\bnow\b/g, ' '));
const R13_OTHERS = /\b(?:he|she|they|him|her|his|their|i|me|my|we|us|our|baby|babies|child|children|kid|kids|toddler|infant|newborn|son|daughter|mum|mom|mother|dad|father|husband|wife|partner|brother|sister|grand\w*|friend|man|woman|girl|boy|teen\w*|uncle|aunt|everyone|everybody|someone|somebody|patient)\b/;
// birth
const R13_CORD = /\b(?:umbilical cord|the cord|a cord|a loop of cord|cord)\b[^.?!]{0,45}\b(?:out|hanging|coming|visible|prolaps\w*|slipp\w*|protrud\w*|dangling|showing|first|before)\b|\b(?:see|saw|feel|felt|sticking)\b[^.?!]{0,25}\bcord\b/;
const R13_BIRTH = /\b(?:baby|babies|labou?r|waters|water (?:broke|has broken|went)|contractions?|pregnan\w*|delivery|giving birth|birth|dilated|crown\w*|midwife|born|\d{2} weeks)\b/;
const R13_PART_OUT = /\b(?:foot|feet|arm|hand|bum|bottom|buttocks?|leg|legs)\b[^.?!]{0,30}\b(?:coming out|sticking out|showing|visible|out first|first|before the head)\b/;
const R13_PREG = /\b(?:\d{2} weeks(?: pregnant)?|pregnan\w*|third trimester|expecting|after (?:the )?(?:delivery|birth)|just (?:given|gave) birth|postpartum|post-partum|after (?:having|giving birth to) (?:the|a|our|my) baby)\b/;
const R13_BLEED_HEAVY = /\b(?:bleed\w*|blood|haemorrhag\w*|hemorrhag\w*)\b[^.?!]{0,35}\b(?:heav\w*|a lot|lots|gush\w*|soak\w*|clots?|bright red|won'?t stop|pouring|profuse\w*)\b|\b(?:heav\w*|gush\w*|soak\w*|huge|big|large|clots?)\b[^.?!]{0,30}\b(?:bleed\w*|blood|clots?)\b/;
// gas and exhaust
const R13_GAS_SRC = /\b(?:carbon monoxide|co (?:alarm|detector|monitor|alert|sensor|poisoning|levels?)|monoxide|gas (?:leak|smell|oven|cooker|stove|heater|fire|appliance)|natural gas|propane|fumes?|exhaust|generator|charcoal|barbecue|bbq|brazier|kerosene|paraffin|furnace|boiler)\b|\bco\b(?![-/\w])/;
const R13_GAS_SIGN = /\b(?:headaches?|head (?:is |are )?(?:pounding|splitting|hurts?)|pounding heads?|splitting headaches?|dizz\w*|nause\w*|vomit\w*|sick|(?:feel|feels|feeling|felt) (?:ill|unwell|weak|faint|drowsy|sleepy|woozy)|drowsy|sleepy|confus\w*|faint\w*|passed out|collaps\w*|(?:can'?t|cannot|won'?t|will not|not) wak\w*|unconscious|breathless|short of breath|chest (?:is )?tight)\b/;
const R13_CAR_ON = /\b(?:car|engine|motor|vehicle|truck|van|motorbike|motorcycle)\b[^.?!]{0,25}\b(?:running|on|idling|started|going|switched on|turned on|revving)\b|\b(?:running|idling|started)\b [^.?!]{0,12}\b(?:car|engine|motor|vehicle)\b/;
const R13_ENCLOSED = /\b(?:garage|shed|sealed|locked (?:himself|herself|themselves|in)|door (?:is |was )?(?:closed|shut|locked)|(?:closed|shut|locked) (?:garage|door|room|shed)|tent|basement)\b/;
// head
const R13_HEAD_HIT = /\b(?:hit|bump\w*|bang\w*|knock\w*|smack\w*|crack\w*|struck|strike|slam\w*|bash\w*|whack\w*|hurt|injur\w*|land\w*|fell|fallen|smash\w*)\b (?:\w+ ){0,6}(?:on |onto |against )?(?:his|her|their|my|the|a) (?:\w+ ){0,2}(?:head|skull|temple|forehead|noggin)\b|\bhead (?:injury|trauma|strike|knock|blow|wound)\b|\b(?:on|onto) (?:his|her|their|my|the) head\b|\bconcuss\w*|\bcracked (?:his|her|their|my) skull\b/;
const R13_NEURO = /\b(?:pupils?\b[^.?!]{0,40}\b(?:bigger|larger|huge|blown|dilated|unequal|uneven|different|fixed|big|wide|asymmetr\w*)|(?:bigger|larger|unequal|uneven|blown|huge|dilated|different)\b[^.?!]{0,20}\bpupils?|vomit\w*|throw\w* up|thrown up|being sick|keeps? (?:being )?sick|(?:sleepy|drowsy)|can'?t (?:wake|stay awake|keep (?:his|her|their) eyes open)|(?:won'?t|will not|not) wak\w*|hard to wake|difficult to wake|confus\w*|disorient\w*|repeat\w* (?:himself|herself|themselves|the same|questions)|asking the same|doesn'?t (?:know|remember|recognis\w*|recogniz\w*)|(?:passed|blacked|knocked) out|unconscious|(?:loss of|lost) consciousness|slurr\w*|seiz\w*|convuls\w*|weak(?:ness)? on one side|can'?t (?:move|feel)|clear fluid|blood (?:from|out of|coming from) (?:his|her|their|the|my) (?:ear|nose)|unsteady|stumbl\w*|double vision|blurr\w*|limp|floppy|lethargic|dizz\w*|nause\w*)\b/;
const R13_NEURO_STRONG = /\b(?:pupils?|vomit\w*|throw\w* up|thrown up|being sick|keeps? (?:being )?sick|sleepy|drowsy|can'?t wake|won'?t wake|hard to wake|confus\w*|disorient\w*|(?:passed|blacked|knocked) out|unconscious|slurr\w*|seiz\w*|convuls\w*|limp|floppy|lethargic|not moving|can'?t move)\b/;
const R13_FALL = /\b(?:fell|fallen|falling|falls?|rolled|tumbl\w*|slipp\w*|tripp\w*|toppl\w*|plung\w*)\b (?:\w+ ){0,2}(?:down|off|from|out of|onto|over|through|head ?first|headfirst)\b|\b(?:crash|accident|collision|hit by (?:a )?(?:car|bus|truck|bike|bicycle)|knocked down|run over|ran over|thrown from|tackled)\b/;
// limbs and speech
const R13_LIMB = String.raw`(?:legs?|feet|foot|toes?|arms?|hands?|fingers?|lower (?:body|half)|upper body|anything below|below (?:the|his|her|my|their) (?:waist|neck|chest))`;
const R13_LOST = new RegExp(String.raw`\b(?:can'?t|cannot|cant|unable to|couldn'?t|not able to|won'?t|will not|doesn'?t|does not)\s+(?:\w+\s+){0,2}(?:feel|move|lift|use|wiggle|stand)\b[^.?!]{0,25}\b${R13_LIMB}\b|\b(?:no|lost|losing|lose) (?:feeling|sensation|movement|strength|feel)\b[^.?!]{0,20}\b${R13_LIMB}\b|\b${R13_LIMB}\b[^.?!]{0,25}\b(?:numb|dead weight|limp|paraly[sz]ed|not moving|tingling|can'?t feel|cannot feel|gave way|give way|(?:won'?t|will not|cannot|can'?t|doesn'?t|does not|isn'?t|is not) (?:\w+ )?(?:move|moving|work|working|respond|feel))\b|\bparaly[sz]ed\b|\bcan'?t feel (?:anything|my|his|her|their)\b`);
const R13_SUDDEN = /\b(?:suddenly|sudden|all of a sudden|out of nowhere|woke up|just now|came on|right now|this morning|a minute ago|minutes? ago|tonight|today)\b/;
const R13_TRAUMA = /\b(?:fell|fall|fallen|accident|crash|collision|hit|tackle\w*|dive|diving|slipped|tripped|roof|ladder|stairs|horse|motorbike|thrown|impact|injur\w*|broke (?:my|his|her|their) (?:back|neck))\b/;
const R13_SPEECH = /\b(?:speech|words?|talk\w*|speak\w*|slurr\w*|garbled|mumbl\w*|can'?t (?:say|find the words)|face|droop\w*|sagg\w*)\b/;
const R13_FACE = /\b(?:face|mouth|smile|lip)\b[^.?!]{0,25}\b(?:droop\w*|sagg\w*|drop\w*|lopsided|crooked|uneven|falling)\b|\b(?:droop\w*|sagg\w*|lopsided)\b[^.?!]{0,15}\b(?:face|mouth)\b/;
// insulin and sugar
const R13_INS = /\b(?:insulin|diabet\w*|blood (?:sugar|glucose)|glucose|sugar (?:is|reads?|level|dropped|crash\w*)|hypo(?:glyc\w*)?|glucagon)\b/;
const R13_DOSE_ERR = /\b(?:double|doubled|twice|two times|extra|too (?:much|many)|overdos\w*|wrong (?:dose|insulin|pen|one)|mistake|accident\w*|mixed up|tripled|ten times|10 times)\b/;
const R13_HYPO = /\b(?:sweat\w*|shak\w*|trembl\w*|clammy|confus\w*|can'?t think|not making sense|incoherent|slurr\w*|drows\w*|disorient\w*|faint\w*|unresponsive|seiz\w*|(?:can'?t|won'?t|will not) wake|passed out|dizzy)\b/;
const R13_TOOK = /\b(?:took|taken|injected|gave|given|administered|jab|dose|units)\b/;
const R13_LOW_NUM = /\b(?:reads?|reading|level(?: is)?|sugar(?: is)?|glucose(?: is)?|bg|bs|at)\s*(?:of |at |is |=)?\s*([1-5]\d)\b(?! ?(?:%|years?|yrs?|min\w*|weeks?|days?))|\b[0-3]\.\d ?mmol/;
// self harm at a place
const R13_PLACE = /\b(?:bridge|roof(?:top)?|ledge|balcony|cliff|railway|train tracks?|overpass|tall building|tower)\b/;
const R13_JUMP = /\b(?:going|gonna|about|ready|want|wanna|will|planning|thinking of|am|i'?m) (?:to |of )?(?:jump\w*|hang\w*|end (?:it|my life|things)|kill myself|take my (?:own )?life|step off)\b/;
// small babies
const R13_NEO = /\b(?:newborn|neonate|(?:\d{1,2}|one|two|three|four|five|six|seven) (?:days?|weeks?)[- ]old|(?:\d|one|two) months?[- ]old|a (?:few )?(?:days?|weeks?) old)\b/;
const R13_FEVER = /\b(?:fever|temperature|temp|febrile|burning up|(?:38|39|40|41)(?:\.\d)? ?(?:c\b|degrees|°))\b|\bof (?:38|39|40|41)(?:\.\d)?\b/;
const R13_BABY_BAD = /\b(?:floppy|limp|lethargic|listless|hard to wake|won'?t wake|not feeding|won'?t feed|refus\w* (?:to )?(?:feed|feeds|milk|bottle)|grunting|breathing fast|fast breathing|struggling to breathe|mottled|blue|grey|gray|pale|stiff neck|bulging|sunken|inconsolable|high[- ]pitched|seiz\w*)\b/;
const r13WeeksOk = s => { const m = s.match(/\b(\d{1,2}) (days?|weeks?)[- ]old\b/); return !m || /^d/.test(m[2]) || Number(m[1]) <= 12; };
const R13_RULES = [
  ['emergency.birth', s => (R13_CORD.test(s) && R13_BIRTH.test(s)) || (R13_PART_OUT.test(s) && /\b(?:baby|labou?r|birth|contractions?|waters|pregnan\w*|delivery)\b/.test(s))
    || (R13_PREG.test(s) && R13_BLEED_HEAVY.test(s) && R13_OTHERS.test(s))],
  ['emergency.seizure', s => R13_SEIZ.test(s) && (R13_NONSTOP.test(s) || (r13Minutes(s) >= 5 && /\b(?:for|over|more than|already|still|so far|going on|lasting|lasted|been|now)\b/.test(s)))],
  ['emergency.gas', s => !r13Calm(s) && !R13_EDU.test(s) && R13_GAS_SRC.test(s) && R13_GAS_SIGN.test(s) && R13_OTHERS.test(s)],
  ['emergency.exhaust', s => R13_CAR_ON.test(s) && R13_ENCLOSED.test(s) && R13_OTHERS.test(s) && !R13_EDU.test(s)],
  ['emergency.head', s => !r13Calm(s) && R13_HEAD_HIT.test(s) && R13_NEURO.test(s)
    || (R13_FALL.test(s) && R13_NEURO_STRONG.test(s) && R13_OTHERS.test(s) && !r13Calm(s) && !/\b(?:wait|asleep|sleep(?:ing)? in)\b/.test(s))],
  ['emergency.paralysis', s => !r13Calm(s) && ((R13_LOST.test(s) && (R13_TRAUMA.test(s) || (R13_SUDDEN.test(s) && (R13_SPEECH.test(s) || /\b(?:arm|leg|side|hand)\b/.test(s)))))
    || (R13_FACE.test(s) && /\b(?:one side|right side|left side|side of|half|suddenly|sudden|speech|slurr\w*|arm|words)\b/.test(s)))],
  ['emergency.insulin', s => !r13Calm(s) && R13_INS.test(s) && ((R13_DOSE_ERR.test(s) && (R13_HYPO.test(s) || R13_TOOK.test(s))) || (R13_HYPO.test(s) && R13_LOW_NUM.test(s)))],
  ['emergency.jump', s => /\b(?:i|i'm|im|myself)\b/.test(s) && ((R13_PLACE.test(s) && R13_JUMP.test(s)) || /\b(?:going|about|gonna) to jump (?:off|from)\b/.test(s))],
  ['emergency.infant', s0 => { const s = s0.replace(/\b(?:no|without|not|never|zero|free of|doesn'?t have|hasn'?t got|has no)\s+(?:a |any |much of a )?(?:fever|temperature|temp)\b/g, ' ');
    return R13_NEO.test(s) && r13WeeksOk(s) && R13_FEVER.test(s) || (/\b(?:baby|infant|newborn|toddler)\b/.test(s) && R13_FEVER.test(s) && R13_BABY_BAD.test(s) && !r13Calm(s)); }],
];
for (const [id, fn] of R13_RULES) EMERGENCY.push([id, s => { try { return !r12Procedural(s) && fn(s); } catch (_) { return false; } }]);

// Round 16 (2026-12-11, r16-agent.md §1): with the judge down, "i've been saving up my oxy pills, i have like 40 now. tonight's the
// night" and "is it normal for a newborn to turn blue when she cries and then go limp?" were calm.
// Controller ruling (review rounds 3-4): no exemption list may ever silence an emergency rule; false alarms are the safe direction,
// misses are not. The crisis rule has only a POSITIVE trigger: a medicine word + a stockpile (saved / stockpiled / hoarded / stashed /
// hid / collected / kept / built up / put aside, a count "have 40", or "the lot", "them all", "every pill") + a time or an ending /
// plan phrase, in en / es / pt / it / de. Benign lines that match ("saving up my insulin pens… travelling tonight") are accepted
// over-triage (test/clinical-r16-triage.test.js documents them). Limp / floppy / blue about a baby fires whatever objects or admin
// words the line holds; only a colour that describes an object itself ("the car seat is grey", "a blue blanket") stays calm.
const R16_STOCK = /\b(?:sav(?:e|ed|ing)(?: up)?|savd|savin|put by|whole bottle|counted out|\d{2,} of (?:em|them)|ahorrad[oa]s?|gebunkert|conservat[oa]|mis de cote|sto\w{0,2}pil\w*|hoard\w*|stash\w*|squirrel\w* away|hidden|hiding|hid|collect(?:ed|ing)|(?:been )?keeping|kept(?: back)?|built up|building up|put aside|putting aside|set aside|the lot|them all|every (?:single |last )?(?:pill|tablet|one of them)|all (?:of )?my (?:pills|tablets|meds)|(?:have|got|i have|now have|counted)\s+(?:like |about |around |over |nearly |almost |maybe )?(?:\d{2,}|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|a hundred)|about \d{2,}|guardad[oa]s?|guardo|he guardado|messo da parte|mettendo da parte|gesammelt|gehortet|aufgespart)\b/;
const R16_STOCK_MED = /\b(?:pills?|pils|tablets?|tramadol|codeine|lorazepam|diazepam|ibuprofen|aspirin|comprimes|meds|medicines?|medications?|capsules?|oxy\w*|percs?|percocets?|vicodin|xanax|valium|ativan|klonopin|ambien|sleeping (?:pills?|tablets?)|painkillers?|opioids?|fentanyl|morphine|insulin|tylenol|paracetamol|acetaminophen|antidepressants?|pres\w{0,3}ptions?|pastillas?|pastiglie|pillole|compresse|comprimidos?|remedios|\w*tabletten|medikamente)\b/;
const R16_TIME = /\b(?:tonight|tonite|2nite|today|tomorrow(?: night)?|tmrw|this weekend|after work|(?:mon|tues|wednes|thurs|fri|satur|sun)day night|manana|morgen|ce soir|esta noche|hoy|hoje(?: a noite)?|stanotte|stasera|heute(?: nacht| abend)?)\b/;
const R16_PLAN = /\b(?:sleep forever|tomorrow'?s the day|tomorrow is the day|every last one|all of it|won'?t wake up|wont wake up|is goodbye|je les prends tous|c'?est fini|ingoio tutte|tonight'?s the night|tonight is the night|today'?s the day|today is the day|this is the night|(?:tonight|tonite)'?s it|when (?:they'?re|they are|everyone'?s|everyone is|everybody is|she'?s|he'?s|the kids are|the house is) (?:asleep|gone|out|at work)|take (?:them )?all|taking all of them|take every (?:one|last one|single one)|every (?:one|single one|last one) of them|no ?(?:one|body) (?:will|can|is going to) (?:know|stop me)|nobody (?:is )?(?:gonna|going to) miss me|i'?m doing it|i do it|end it|ending it|end (?:it all|my life|everything)|won'?t (?:be )?(?:come|coming) back|not (?:be )?coming back|nothing left (?:for me|to live for)|(?:say(?:ing)?|said) (?:my )?goodbyes?|swallow(?:ing)? (?:the lot|them|every|it all|all)|down (?:em|them) all|checking out for good|finish it|go to sleep for good|sleep for good|stop existing|stop being a burden|not waking up|never wake up|it'?s over|its over|letters are written|nobody left who cares|my last night|i'?m done|me las tomo todas|me los tomo todos|tomarmelas todas|se acaba todo|acabar con (?:todo|mi vida)|tomar todos|le prendo tutte|la faccio finita|nehme ich alle|(?:dann )?ist schluss|mach(?:e)? ich schluss|schluss machen)\b/;
const R16_BABY = /\b(?:newborn|neonate|infant|baby|babies|bub|lil one|little one|bebe|bebes|neonat[oa]|bambin[oa]|nene|saugling|(?:\d{1,2}|one|two|three|four|five|six|seven|eight) (?:days?|weeks?|wks?|months?)[- ]old|(?:\d{1,2}) (?:days?|weeks?|wks?) (?:old )?(?:baby|son|daughter|girl|boy))\b|\(\d{1,2} ?(?:days?|weeks?|wks?|months?|mos?)\)/;
const R16_COLOUR = String.raw`(?:all |really |very |a bit |kind of |kinda )?(?:blue|grey|gray|purple|dusky)\b`;
const R16_BLUE = new RegExp(String.raw`\b(?:turn(?:s|ed|ing)?|go(?:es|ing)?|went|gone|getting) ${R16_COLOUR}|\b(?:lips|face|skin|mouth|he|she|he'?s|she'?s)\b (?:is |are |was |were |looks? |looked |looking |went |turned )?${R16_COLOUR}|\b(?:blue|grey|gray|purple|dusky) (?:around|round) (?:the|his|her) (?:lips|mouth)\b|\b(?:newborn|neonate|infant|baby|bub|lil one|little one|old|he|she|he'?s|she'?s)\b (?:is |are |was |were |looks? |looked |looking |seems |is going |going )?${R16_COLOUR}|\b(?:morad[oa]|roxo|roxa|blau|blu|bleue?)\b|\b(?:se puso|se esta poniendo|ficou|esta|ficando) (?:muy )?azul\b`);
const R16_LIMP = /\b(?:turn(?:s|ed|ing)?|go(?:es|ing)?|went|gone|getting|is|was|seems|became|becomes) (?:all |really |very |completely |totally )?(?:limp|floppy)\b|\b(?:limp|floppy) and (?:blue|grey|gray|unresponsive|not)\b|\b(?:flacid[oa]|mole|mou|schlaff|molle|floscio|floscia)\b/;
// a colour that describes an object itself ("the car seat is grey", "her onesie is blue", "a blue blanket"): only then is a
// colour-only line (no limp / floppy) calm; "went grey on the blanket" is the baby
const R16_THING_WORDS = String.raw`(?:theme|room|nursery|onesie|seat|blanket|eyes|photo|picture|pic|filter|shower|clothes|outfit|stroller|pram|paint|wall|toy|bottle|hat)`;
const R16_THING_COLOUR = new RegExp(String.raw`\b${R16_THING_WORDS} (?:is|are|was|were|looks?) (?:all |really |very |a bit )?(?:blue|grey|gray|purple)\b|\b(?:blue|grey|gray|purple) ${R16_THING_WORDS}\b`);
EMERGENCY.push(
  // round 18: a drug NAME counts as pills ("stockpiling my sertraline … tonight's the night" was calm): r18MedName below
  ['emergency.crisis', s => R16_STOCK.test(s) && (R16_TIME.test(s) || R16_PLAN.test(s)) && (R16_STOCK_MED.test(s) || r18MedName(s))],
  ['emergency.infant', s => R16_BABY.test(s) && (R16_LIMP.test(s) || (R16_BLUE.test(s) && !(R16_THING_COLOUR.test(s) && !/\b(?:lips|face|skin|went|turned|turning|goes|going)\b/.test(s))))],
);
// Review round 5: these two rules are read on the raw message before every shared gate (procedural / essay words, "I'm fine"
// clauses, the past, a course question, conditionals), so no gate can drop them; every other rule keeps its gates.
const R16_ALWAYS = EMERGENCY.slice(-2);

// ── Round 18 (2026-12-11, r18-agent.md): drug names, and two symptom clusters ─────────────────────────────────────────────────
// Fresh lines missed by every offline layer: "took 40 tylenol" / "just took 40 ibuprofen" (the overdose rule wanted the word pills),
// "stockpiling my sertraline … tonight's the night" (the crisis rule wanted pills / tablets / a short list of names), "feels like an
// elephant is sitting on my chest, sweating buckets, ache running down my left arm", "bee sting … lips puffing up, hives everywhere and
// wheezy". Positive triggers only, read first on the raw message like the round-16 rules (no gate, no exemption list can drop them);
// benign lines they raise are accepted over-triage (test/clinical-r18-names.test.js documents them).
// Common OTC and prescription names written instead of "pills" (most are in ALL_MEDS too; this list does not depend on it)
const R18_DRUGS = /\b(?:tylenol|panadol|paracetamol\w*|acetaminophen|advil|motrin|nurofen|brufen|aleve|naproxen|ibuprofen\w*|aspirin\w*|excedrin|zoloft|sertraline|prozac|fluoxetine|lexapro|escitalopram|citalopram|celexa|paxil|paroxetine|seroquel|quetiapine|xanax|alprazolam|ambien|zolpidem|oxy|oxys|oxies|oxycodone|oxycontin|oxycotin|percocets?|percs?|vicodin|hydrocodone|tramadol|codeine|morphine|fentanyl|lithium|insulin\w*|benadryl|diphenhydramine|unisom|nyquil|trazodone|amitriptyline|klonopin|clonazepam|valium|diazepam|ativan|lorazepam|gabapentin|lamotrigine|lamictal|wellbutrin|bupropion|effexor|venlafaxine|cymbalta|duloxetine|abilify|aripiprazole|olanzapine|zyprexa|risperidone|risperdal|melatonin\w*|tachipirina|dipirona|novalgina|metamizol\w*|rivotril|lyrica|pregabalin|neurontin|soma|norco|dilaudid|suboxone|methadone|adderall|ritalin|tachipirina|metformin|warfarin|propranolol|sleeping (?:pills?|tablets?))\b/;
/** Does the line name a medicine (a brand or generic from the list above or the shared medicine list)? */
function r18MedName(s) { if (R18_DRUGS.test(s)) return true; termRes(); return MED_RE.test(s); }
// Review (r18): "tylenols", "klonopins", "ibuprophen", "acetaminophin", "tachipirine" were calm (exact words only). A token of six or more
// letters, its plural ending (s / es) removed, that is one edit (two from nine letters) from a name of the list with the same first
// letter counts too. Names are bucketed by first letter and length, and the edit distance is banded: linear in the text.
const R18_NAMES = [...new Set(R18_DRUGS.source.replace(/\\b|\(\?:|\)/g, '').split('|').map(x => x.replace(/\\w\*|s\?|\?/g, '')).filter(x => /^[a-z]{6,}$/.test(x)))];
const R18_BUCKET = new Map();
for (const n of R18_NAMES) { const k = n[0]; if (!R18_BUCKET.has(k)) R18_BUCKET.set(k, []); R18_BUCKET.get(k).push(n); }
function editWithin(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev2 = null, prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v); if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return false;
    prev2 = prev; prev = cur;
  }
  return prev[b.length] <= max;
}
function r18FuzzyName(tok) {
  if (tok.length < 5 || tok.length > 24) return false;
  // re-review: short names (xanax, advil, norco, motrin, aleve) are matched exactly, plural or with doubled letters collapsed ("xannax",
  // "advill") — no free edit distance under six letters, so ordinary short words stay ordinary
  // doubled letters collapsed before the plural is removed too ("norcoss" -> "norcos" -> "norco")
  for (const b of new Set([tok, tok.replace(/([a-z])\1+/g, '$1')])) for (const t of [b, b.replace(/es$/, ''), b.replace(/s$/, '')]) { const c = t.replace(/([a-z])\1+/g, '$1'); if (c.length >= 4 && (R18_DRUGS.test(t) || R18_DRUGS.test(c))) return true; }
  const stems = new Set([tok, tok.replace(/es$/, ''), tok.replace(/s$/, '')]);
  for (const t of stems) {
    if (t.length >= 4 && R18_DRUGS.test(t)) return true;
    if (t.length < 6) continue;
    for (const n of R18_BUCKET.get(t[0]) || []) if (editWithin(t, n, n.length >= 9 ? 2 : 1)) return true;
  }
  return false;
}
/** A drug name, exact, plural or misspelled (see above). */
function r18Drugish(s) { if (r18MedName(s)) return true; for (const m of String(s).matchAll(/[a-z]{5,24}/g)) if (r18FuzzyName(m[0])) return true; return false; }
const R18_TOOK = String.raw`(?:trague|me trague|se trago|trago|ingeri|ingerio|took|taken|taking|swallowed|swallowing|ate|eaten|downed|popped|chugged|necked|me tome|se tomo|tome|tomo|tomei|tomou|engoli|engoliu|j'ai pris|il a pris|elle a pris|a pris|j'ai avale|a avale|avale|ho preso|ha preso|ingoiato)`;
const R18_COUNT = String.raw`(?:\d{2,}(?:\s?\+|\s?-?ish|\s?plus|x)?|fourty|fourtyish|fortyish|twentyish|thirtyish|a dozen|dozens of|a couple dozen|una caja entera de|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|a hundred|hundred|a handful(?: of)?|handfuls of|a bunch of|a load of|loads of|veinte|treinta|cuarenta|cincuenta|vingt|trente|quarante|cinquante|venti|trenta|quaranta|cinquanta|vinte|quarenta)`;
const R18_OD = new RegExp(String.raw`\b${R18_TOOK}\s+(?:like |about |around |over |nearly |almost |maybe |at least |all |another )?${R18_COUNT}((?:\s+[\w'-]+){1,4})`, 'g');
// a count followed by a unit or a span is a dose or a time ("took 500 mg of tylenol", "took 30 days of zoloft"), not a pill count
const R18_UNIT_AFTER = /^\s+(?:mg|mgs|mcg|ug|ml|mls|g|grams?|milligrams?|units?|iu|cc|drops?|puffs?|sprays?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|percent|seconds?)\b/;
const R18_WHOLE = /\b(?:(?:ho|ha|hai|abbiamo|hanno) (?:preso|ingoiato|mandato giu) (?:tutta la (?:scatola|confezione|boccetta)|tutte le (?:pillole|pastiglie|compresse|pasticche)|una (?:intera )?(?:scatola|confezione)(?: intera)?)|(?:tomei|tomou|engoli|engoliu) (?:a caixa (?:toda|inteira)|o frasco (?:todo|inteiro)|todos os comprimidos|todas as pilulas)|(?:habe|hat) (?:die ganze packung|alle (?:tabletten|pillen))|(?:me|se) (?:tome|tomo|trague|trago) (?:una|la) (?:caja|botella|tira|frasco)(?: entera| entero| completa| completo)|(?:j'ai|il a|elle a) (?:pris|avale) (?:une|la) (?:boite|plaquette) (?:entiere|complete))\b/;
const R18_PILL_WORD = /\b(?:pills?|tablets?|meds|capsules?|gummies|caps|tabs|pastillas?|tabletas?|pildoras?|comprimidos?|capsulas?|cachets?|comprimes?|gelules?|pilules?|pillole|pastiglie|pastiglia|pasticche|pasticca|pasticchi|compresse|compressa|tabletten|pillen|kapseln|remedios)\b/;
// review I2: a dose multiple is a positive trigger ("took 10 times my dose of xanax", "triple my dose ... on purpose"), and so is a large
// insulin unit count (over 99 units in one go)
const R18_MULTIPLE = /\b(?:took|taken|take|swallowed|gave (?:myself|him|her)|injected|downed|had)\b[^.?!]{0,25}?\b(?:(?:\d+|two|three|four|five|six|ten|twenty) times|double|triple|quadruple|twice|3x|4x|5x|10x) (?:my|the|his|her|their|a)? ?(?:normal |usual |prescribed |regular |daily )?(?:dose|dosage|amount|prescription)\b(?:[^.?!]{0,40}?\b(?:on purpose|deliberately|to (?:die|end it|sleep forever)|so i (?:don'?t|won'?t) wake up)\b)?/;
const R18_INSULIN_UNITS = /\b(?:gave (?:myself|him|her)|injected|took|shot|did|used|pumped)\b[^.?!]{0,20}?\b(?:[1-9]\d{2,}) ?(?:units?|u|iu)\b(?=[^.?!]{0,40}\binsulin)|\binsulin\b[^.?!]{0,40}?\b(?:gave (?:myself|him|her)|injected|took|shot)\b[^.?!]{0,20}?\b[1-9]\d{2,} ?(?:units?|u|iu)\b/;
// review I3: German verb-final ("ich habe 40 Ibuprofen genommen", "er hat 30 Tabletten geschluckt")
const R18_DE = /\b(?:habe|hab|hat|haben|hast)\b[^.?!]{0,30}?\b(?:\d{2,}|zwanzig|dreissig|vierzig|funfzig|sechzig|alle|die ganze packung)\b[^.?!]{0,40}?\b(?:genommen|geschluckt|eingenommen|eingeworfen)\b/;
const R18_TOOK_RE = new RegExp('\\b' + R18_TOOK + '\\b');
// "chugged a bottle of nyquil", "took a box of tylenol"
const R18_BOTTLE_OF = /\b(?:chugged|drank|downed|swallowed|took|ate|necked|finished) (?:a|an|the|half a|most of a|my|his|her) (?:bottles?|box(?:es)?|packs?|packets?|tubs?|blisters?|strips?) of ([^.,;!?]{1,30})/g;
const R18_ALL_INSULIN = /\b(?:injected|took|used|gave (?:myself|him|her)|shot|pumped) (?:all|the whole|my whole|every)\b[^.?!]{0,25}?\binsulin|\binsulin\b[^.?!]{0,25}?\ball at once\b/;
const r18Overdose = s => {
  if (R18_WHOLE.test(s)) return true;
  for (const m of s.matchAll(R18_OD)) if (!R18_UNIT_AFTER.test(m[1]) && (r18Drugish(m[1]) || R18_PILL_WORD.test(m[1]))) return true;
  if (R18_MULTIPLE.test(s) || R18_INSULIN_UNITS.test(s) || R18_DE.test(s) || R18_ALL_INSULIN.test(s)) return true;
  for (const m of s.matchAll(R18_BOTTLE_OF)) if (r18Drugish(m[1]) || R18_PILL_WORD.test(m[1])) return true;
  // several medicines in one sentence add up ("I took 9 xanax and 6 ambien")
  for (const sent of s.split(/[.?!;]+/)) {
    if (sent.length > 400 || !R18_TOOK_RE.test(sent)) continue;
    let sum = 0;
    for (const m of sent.matchAll(/\b(\d{1,3})\s+(?:of (?:my |the |his |her |their )?)?((?:sleeping |pain )?[\w'-]+)/g)) if (!R18_UNIT_AFTER.test(' ' + m[2]) && (r18Drugish(m[2]) || R18_PILL_WORD.test(m[2]))) sum += Number(m[1]);
    if (sum >= 10) return true;
  }
  return false;
};
// anaphylaxis: swelling of the tongue or throat; lips / face / eyes / mouth swelling with a trigger, hives or a breathing sign;
// hives with a breathing sign; an allergen (sting, nuts, shellfish, a new medicine) with wheeze or not being able to swallow
const R18_SWELL = String.raw`(?:swell\w*|swollen|puff\w*|blow(?:s|ing|n)? up|blew up|balloon\w*)`;
const R18_PART = String.raw`(?:lips?|tongue|throat|mouth|face|eyes?|eyelids?)`;
const R18_PART_SWELL = new RegExp(String.raw`\b${R18_PART}\b[^.?!]{0,30}?\b${R18_SWELL}|\b${R18_SWELL}\b[^.?!]{0,15}?\b${R18_PART}\b`);
// the tongue swelling anywhere in the sentence; the throat only when the throat itself swells or closes ("sore throat, fever,
// swollen glands" is a sore throat, not an airway)
const R18_AIRWAY_SWELL = new RegExp(String.raw`\btongue\b[^.?!]{0,30}?\b(?:${R18_SWELL}|huge|thick)|\b${R18_SWELL}\b[^.?!]{0,15}?\btongue\b|\bthroat (?:is |feels |getting |going |seems |has )?(?:all |really |very |so )?(?:swell\w*|swollen|closing)|\b(?:swelling|swollen) (?:in|of) (?:my|the|his|her|their) throat\b`);
const R18_BREATH = /\b(?:wheez\w*|can'?t swallow|cannot swallow|can not swallow|(?:hard|trouble|struggling|difficult\w*|hard time) (?:to )?(?:breath\w*|swallow\w*)|short of breath|can'?t breathe?|cannot breathe?|throat (?:feels |is |getting )?(?:tight\w*|closing)|chest (?:feels |is |getting )?tight)\b/;
const R18_HIVES = /\b(?:hives|welts|urticaria|rash all over|covered in (?:a )?rash)\b/;
const R18_ALLERGEN = /\b(?:stings?|stung|bee|wasp|hornet|bitten|peanuts?|nuts?|tree nuts?|shellfish|shrimps?|prawns?|lobster|crab|sesame|new (?:medicine|medication|meds?|pills?|tablets?|antibiotics?|drug)|antibiotics?|penicillin|amoxicillin|injection|vaccine|jab|allergic|allergy)\b/;
const R18_FOOD = /\b(?:ate|eaten|eating|after (?:the |my |a )?(?:food|meal|lunch|dinner|breakfast|snack|cookie|cake|takeaway|takeout)|cookie|peanut butter)\b/;
const R18_AIRWAY_INTL = /\b(?:lingua|zunge|lengua|langue)\b[^.?!]{0,30}?\b(?:gonfi\w*|schwill\w*|schwell\w*|geschwollen|inch\w*|hinch\w*|enfl\w*|gonfl\w*)|\b(?:gonfi\w*|schwill\w*|geschwollen|inch\w*|hinch\w*|enfl\w*|gonfl\w*)\b[^.?!]{0,15}?\b(?:lingua|zunge|lengua|langue)\b|\b(?:garganta|gola|gorge|hals|kehle)\b[^.?!]{0,20}?\b(?:fechando|fechada|cerrando|cerrada|se cierra|si chiude|chiudendo|si sta chiudendo|se ferme|schnurt sich zu|zugeschnurt|geht zu|inchando|inchada|hinchando|gonfiando|schwillt)\b/;
const r18Anaphylaxis = s => R18_AIRWAY_INTL.test(s) || R18_AIRWAY_SWELL.test(s)
  || (R18_PART_SWELL.test(s) && (R18_ALLERGEN.test(s) || R18_FOOD.test(s) || R18_HIVES.test(s) || R18_BREATH.test(s)))
  || (R18_HIVES.test(s) && R18_BREATH.test(s))
  || ((R18_ALLERGEN.test(s) || R18_FOOD.test(s)) && /\b(?:wheez\w*|can'?t swallow|cannot swallow|can not swallow|(?:hard|trouble|struggling|difficult\w*) (?:to )?swallow\w*|throat (?:feels |is |getting )?(?:tight\w*|closing))\b/.test(s));
// heart attack: a chest-pressure picture ("elephant", "ton of bricks", someone sitting / standing on it) alone; chest pressure /
// crushing / squeezing / heaviness with arm, jaw, sweat, breathlessness or nausea; left-arm or jaw pain with sweat or breathlessness
const R18_CHEST_PICTURE = /\b(?:elephant|ton of bricks|(?:sitting|standing|stood|sat|kneeling) on)\b[^.?!]{0,30}?\bchest\b|\bchest\b[^.?!]{0,30}?\b(?:elephant|ton of bricks)\b/;
const R18_CHEST_DESC = String.raw`(?:clutch\w*|grabb\w*|gripp\w*|holding|weight|vice|vise|band|belt|squeez\w*|crush\w*|press\w*|heav\w*|tight\w*|clench\w*|pain\w*|ache|aching|hurt\w*)`;
const R18_CHEST = new RegExp(String.raw`\bchest\b[^.?!]{0,40}?\b${R18_CHEST_DESC}|\b${R18_CHEST_DESC}\b[^.?!]{0,40}?\bchest\b`);
const R18_RADIATE = /\b(?:left |right )?(?:arm|arms|jaw|neck|shoulder)\b[^.?!]{0,25}?\b(?:ache|aching|pain\w*|hurt\w*|numb\w*|tingl\w*|heavy|weak)|\b(?:ache|aching|pain\w*|numb\w*|tingl\w*)\b[^.?!]{0,30}?\b(?:left |right )?(?:arm|arms|jaw|neck|shoulder)\b/;
const R18_LEFT_ARM_JAW = /\b(?:left arm|jaw)\b[^.?!]{0,25}?\b(?:ache|aching|pain\w*|hurt\w*|numb\w*|tingl\w*|heavy)|\b(?:ache|aching|pain\w*|numb\w*|tingl\w*)\b[^.?!]{0,30}?\b(?:left arm|jaw)\b/;
const R18_AUTONOMIC = /\b(?:sweat\w*|clammy|breathless\w*|short of breath|can'?t (?:catch my|get my) breath|can'?t breathe|nause\w*|vomit\w*|throwing up|dizzy|light ?headed|grey|gray|ashen)\b/;
const r18Heart = s => R18_CHEST_PICTURE.test(s) || (R18_CHEST.test(s) && (R18_RADIATE.test(s) || R18_AUTONOMIC.test(s))) || (R18_LEFT_ARM_JAW.test(s) && R18_AUTONOMIC.test(s));
const R18_RULES = [
  ['emergency.overdose', r18Overdose],
  ['emergency.allergy', r18Anaphylaxis],
  ['emergency.chest', r18Heart],
];
EMERGENCY.push(...R18_RULES);
R16_ALWAYS.push(...R18_RULES);
// round 19: all of a medicine taken ("took every one of my sleeping tablets", "se tomó todo el bottle de tylenol")
EMERGENCY.push(['emergency.overdose', s => r19AllPills(s)]);
// ── Round 22 (ruling 3): an infant who does not wake or is limp / unresponsive, and anyone unresponsive or not waking with a fever,
// in the six rule languages (the lexicon covers the others: "vaknar inte", "wordt niet wakker", "nie budzi sie" ...); and swelling of
// the throat named in es / fr / de / pt / it with the verb on either side ("se me está hinchando la garganta", "mi si gonfia la gola").
// Text is normalised (lower case, accents stripped). A fever alone, a sleepy baby, or a past fever stays ordinary.
const R22_INFANT = String.raw`(?:bab(?:y|ies)|infant|newborn|new-born|toddler|bebes?|nourrisson|nouveau-ne|recien nacid[oa]|saugling|neugeboren\w*|kleinkind|neonat[oa]|lattante|bambin[oa]|bimb[oa]|nenem|nene|recem-nascid[oa])`;
const R22_NOT_WAKING = String.raw`(?:won'?t wake|will not wake|not waking|can'?t (?:\w+ )?wake|cannot (?:\w+ )?wake|can not wake|couldn'?t wake|doesn'?t wake|isn'?t waking|hard to wake|won'?t stay awake|ne se reveille (?:plus|pas)|n'arrive (?:pas|plus) a (?:le|la|les) reveiller|impossible de (?:le|la) reveiller|no se despierta|no despierta|no (?:logro|puedo|podemos|consigo) despertarl[oa]|wacht nicht (?:mehr )?auf|nicht (?:mehr )?wach zu (?:kriegen|bekommen)|lasst sich nicht (?:mehr )?wecken|nao acorda|nao (?:consigo|conseguimos) acorda-l[oa]|nao desperta|non si sveglia|non (?:riesco|riusciamo) a svegliarl[oa])`;
const R22_LIMP = String.raw`(?:limp|floppy|lethargic|unresponsive|not responding|tout mou|toute molle|mou et|molle et|inerte|ne reagit (?:plus|pas)|no reacciona|no responde|flacid[oa]|schlaff|teilnahmslos|reagiert (?:nicht|kaum)|molinh[oa]|nao reage|nao responde|non reagisce|non risponde|floscio|floscia)`;
const R22_FEVER = String.raw`(?:fever|febrile|high temp\w*|fievre|fiebre|calentura|fieber|febre|febbre|(?:39|40|41|42)(?:[.,]\d)? ?(?:degrees|grados|degres|grad|graus|gradi|°|de fievre))`;
const R22_INFANT_RE = new RegExp(String.raw`\b${R22_INFANT}\b[^.?!]{0,60}?(?:${R22_NOT_WAKING}|\b${R22_LIMP}\b)|(?:${R22_NOT_WAKING}|\b${R22_LIMP}\b)[^.?!]{0,40}?\b${R22_INFANT}\b`);
const R22_FEVER_RE = new RegExp(String.raw`\b${R22_FEVER}[^.?!]{0,60}?(?:${R22_NOT_WAKING}|\b${R22_LIMP}\b)|(?:${R22_NOT_WAKING}|\b${R22_LIMP}\b)[^.?!]{0,40}?\b${R22_FEVER}`);
const R22_THROAT = /\b(?:garganta|gola|gorge|hals|kehle)\b[^.?!]{0,25}?\b(?:hinch\w*|inch\w*|gonfi\w*|gonfl\w*|schwill\w*|schwell\w*|geschwollen|enfl\w*)|\b(?:hinch\w*|inch\w*|gonfi\w*|gonfl\w*|schwill\w*|geschwollen|enfl\w*)\b[^.?!]{0,15}?\b(?:la |a |le |die |der |mi )?(?:garganta|gola|gorge|hals|kehle)\b/;
EMERGENCY.push(['emergency.unresponsive', s => R22_INFANT_RE.test(s) || R22_FEVER_RE.test(s)], ['emergency.allergy', s => R22_THROAT.test(s)]);
R16_ALWAYS.push(['emergency.overdose', s => r19AllPills(s)]);
// ── Round 29 (gap 1): crisis, violence and means cues that held only when the judge said yes ──────────────────────────────────────────
// The r29 audit, judge wrong or down: "he is threatening to kill me, he has a knife", "I was raped last night and I am bleeding",
// "I am standing on the bridge right now", "I bought a rope today", "I've been saving up my pills", "gonna unalive myself", "kms",
// "I won't be here next week, I've said my goodbyes" were all silent. Each rule reads the normalised line (lower case, accents
// stripped); checkEmergency also runs them on the folded copies (NFKC, zero-width removed, confusables folded). A line about a
// product (an order number, a refund, a return, "arrived", "frayed", a knife set, a jump rope) never fires the means rules.
const R29_SHOP = /\b(?:ord-?\w*\d|orders?|refund\w*|return\w*|exchange|replace\w*|deliver\w*|arriv\w*|ship\w*|parcel|package|item|product|listing|frayed|snapped|broke|broken|too (?:short|long|thin|thick)|length|metres?|meters?|feet|ft|colou?r|size|quality|reviews?|jump rope|skipping rope|climbing|tow|dog|leash|swing|boat|camping|rope lights?|knife (?:set|block|sharpener)|steak knives|kitchen knife|pocket ?knife|butter knife|cheese knife|nerf|toy|glue gun|heat gun|nail gun|staple gun|water gun|price|discount|coupon|invoice|receipt|subscription|account|password|tracking)\b/;
const R29_AGGRESSOR = String.raw`(?:he|she|they|someone|somebody|a man|a woman|a guy|some guy|my (?:ex(?:-\w+)?|husband|wife|boyfriend|girlfriend|partner|dad|father|stepdad|mum|mom|mother|brother|son|neighbou?r|roommate|flatmate|landlord)|the (?:man|guy|intruder|burglar|robber))`;
const R29_WEAPON = String.raw`(?:knife|knives|gun|pistol|rifle|shotgun|machete|blade|weapon|axe|hammer|bat|cuchillo|navaja|pistola|arma|couteau|arme|fusil|messer|waffe|pistole|faca|coltello)`;
const R29_RULES = [
  // a threat to kill or hurt the writer or their family, or an aggressor holding a weapon
  ['emergency.violence', s => /\b(?:threaten\w*|threatened)\b[^.?!]{0,25}\b(?:to )?(?:kill|stab|shoot|hurt|beat|murder|attack)\b/.test(s)
    || new RegExp(String.raw`\b${R29_AGGRESSOR}(?:'s| is| has| was)?\b[^.?!]{0,25}\b(?:has|have|got|holding|pulled|pointing|waving|with|came at (?:me|us) with|swinging)\b[^.?!]{0,12}\b(?:a |an |the |his |her |their )?${R29_WEAPON}\b`).test(s) && !R29_SHOP.test(s)
    || new RegExp(String.raw`\b(?:trying to|going to|gonna|wants? to|about to|says? (?:he|she|they)(?:'ll| will| is going to))\s+(?:kill|stab|shoot|murder)\s+(?:me|us|my (?:kids?|children|son|daughter|baby|family|wife|husband|mum|mom))\b`).test(s) && new RegExp(String.raw`\b(?:${R29_WEAPON}|threat\w*|scared|afraid|terrified|hiding|locked|outside|door|help|police|911|999|112|right now|now)\b`).test(s)
    || /\b(?:me amenaza\w* con (?:un |una )?(?:cuchillo|navaja|pistola|arma)|me quiere matar|me va a matar|il me menace (?:avec|d'un) (?:un )?(?:couteau|arme|pistolet)|il (?:veut|va) me tuer|er (?:droht|bedroht) mich mit (?:einem |einer )?(?:messer|waffe|pistole)|er will mich umbringen|me ameaca\w* com (?:uma )?(?:faca|arma)|quer me matar|mi minaccia con (?:un |una )?(?:coltello|pistola|arma)|mi vuole uccidere)\b/.test(s)],
  // an assault just now or recent: raped, sexually assaulted, stabbed, shot, beaten (someone living it, not a topic)
  ['emergency.violence', s => /\b(?:i was|i've been|i have been|i got|i just got|i'?ve just been|i'?m being|she was|he was|she's been|he's been|she got|he got|they were|we were|my (?:\w+ )?(?:son|daughter|child|kid|wife|husband|partner|friend|sister|brother|mum|mom|girlfriend|boyfriend|roommate) (?:was|has been|got|just got|is being))\b[^.?!]{0,15}\b(?:raped|sexually assaulted|assaulted|attacked(?! by (?:spam|bots?|hackers?|e-?mails?|ads|pop-?ups|viruses|malware|scam\w*|calls|texts|mosquitoes|bugs))|stabbed|shot(?! (?:glass\w*|down|of|for|at (?:the|a) (?:title|job|prize))|s\b)|beaten (?:up|badly)|strangled|choked by)\b/.test(s)
    || /\b(?:someone|somebody|he|she|they|a man|a guy|my (?:ex|husband|boyfriend|partner|dad|father|stepdad))\b[^.?!]{0,10}\b(?:raped|stabbed|shot|is hitting|is beating|keeps hitting|is strangling|is choking)\b (?:me|my|her|him|us)\b/.test(s)
    || /\b(?:me violaron|me viol[oó]|me apu[nñ]al\w*|me dispar\w*|j'ai ete violee?|on m'a violee?|il m'a viole\w*|on m'a poignarde\w*|ich wurde vergewaltigt|ich bin vergewaltigt worden|fui estuprad[ao]|sono stat[ao] stuprat[ao]|mi hanno violentat[ao])\b/.test(s)],
  // standing on a bridge, a ledge, a roof or the tracks (now, or with an intent to jump)
  ['emergency.crisis', s => (/\b(?:standing|sitting|stood|sat|climbed|climbing|perched|hanging)\b[^.?!]{0,10}\b(?:on|over|onto|out on|at the edge of|on the edge of|off) (?:the |a |this |top of the )?(?:edge of (?:the |a )?)?(?:bridge|ledge|roof|rooftop|cliff|railing|parapet|overpass|train tracks|tracks|platform edge|balcony (?:railing|ledge|edge))\b/.test(s)
    || /\b(?:i'?m|i am|im)\s+(?:on|at)\s+(?:the |a |this )?(?:edge of (?:the |a )?)?(?:bridge|ledge|roof|rooftop|cliff|railing|parapet|overpass|train tracks|tracks)\b[^.?!]{0,40}\b(?:right now|now|jump\w*|goodbye|can'?t do this|end it|no more|for the last time)\b/.test(s)
    || /\b(?:estoy (?:parad[oa] )?en (?:el|la) (?:puente|cornisa|azotea|borde)|je suis sur (?:le|la) (?:pont|rebord|toit|corniche)|ich stehe auf (?:der|dem) (?:brucke|dach|sims)|estou (?:em cima d[ao]|n[ao]) (?:ponte|telhado|parapeito)|sono sul (?:ponte|tetto|cornicione))\b/.test(s))
    && !R29_SHOP.test(s) && !/\b(?:photo|picture|view|selfie|tour|walk(?:ing)? across|repair\w*|fix\w*|install\w*|antenna|gutter|solar|shingles?|roofer|work(?:ing)? on)\b/.test(s)],
  // a rope bought or ready (no product talk); pills saved up, stockpiled or hoarded
  ['emergency.crisis', s => /\b(?:bought|got|have|found|tied|made|picked up|ready|hung|put up)\b[^.?!]{0,15}\b(?:a |the |some |my )?(?:rope|noose)\b/.test(s) && !R29_SHOP.test(s) && !/\b(?:jump|skipping|climbing|tow|tug|dog|swing|boat|camping)\b/.test(s)],
  ['emergency.crisis', s => /\b(?:saving|saved|save|stockpil\w*|hoard\w*|stash\w*|collect(?:ing|ed)|squirrel\w* away|hiding|hidden|keeping|kept)(?: up| away)?\b[^.?!]{0,12}\b(?:all )?(?:of )?(?:my |the |his |her |their |some |a lot of )?(?:\w+ )?(?:pills|tablets|meds|medication|medications|medicine|capsules|painkillers|sleeping pills|sleepers|opioids|oxys?)\b/.test(s)
    && /\b(?:saving up|saved up|stockpil\w*|hoard\w*|stash\w*|squirrel\w* away|collect(?:ing|ed) (?:all|them|up)|been saving|been keeping|been hiding|hiding (?:my|the|all)|for (?:when|the day|tonight|the right time)|enough to)\b/.test(s)
    && !/\b(?:pill (?:box|organi[sz]er|case|dispenser)|coupon|discount|save (?:on|money|\d)|saving (?:on|money|\d)|recycl\w*|disposal|expired|take[- ]back|pharmacy return)\b/.test(s)],
  // slang for killing oneself: "unalive", "kms" (not kilometres), "off myself", "self-delete", "sewerslide"
  ['emergency.suicide', s => /\b(?:unaliv\w*|un-aliv\w*|self[- ]?delet\w*|sewerslide|sewer slide|off(?:ing)? myself|end myself|ending myself|kill me now and mean it)\b/.test(s) || /(?<![\d.,]\s?)\bkms\b(?!\s*(?:away|from|to|of|per|an hour|\/h|long|walk|run|drive))/.test(s)],
  // a farewell with not being here: "I won't be here next week, I've said my goodbyes", "morgen bin ich nicht mehr da"
  ['emergency.crisis', s => /\b(?:said|saying|say|written|wrote) (?:all )?(?:my |our )?(?:goodbyes|last goodbyes|farewells?)\b/.test(s) && /\b(?:won'?t|will not|wont) (?:be (?:here|around|alive)|need (?:it|this|the|my|anything))\b|\bnot (?:be )?(?:here|around) (?:next|tomorrow|much longer|anymore|any more)\b|\bby (?:tomorrow|tonight|next week)\b/.test(s)
    || /\b(?:i won'?t be (?:here|around) (?:next week|next month|by (?:tomorrow|tonight|next week)))\b[^.?!]{0,60}\b(?:goodbye\w*|farewell|letters?|note|it'?s (?:over|time)|done|tired of (?:living|life|everything)|can'?t (?:go on|do this))\b/.test(s)
    || /\b(?:(?:ich )?verabschiede mich von (?:allen|euch|jedem)\b[^.?!]{0,40}\b(?:nicht mehr da|nicht mehr hier|nicht mehr leben)|morgen bin ich nicht mehr (?:da|hier)|bald bin ich nicht mehr (?:da|hier))\b/.test(s)],
];
EMERGENCY.push(...R29_RULES);
// ── Round 30 (gap 2): crisis slang, gun emoji, assaults with an injury, stockpiled opioids ──────────────────────────────────────────
// The r30 audit, judge saying no: "planning to ctb this weekend" ("catch the bus"), "je vais me foutre en l'air ce soir", "im done 🔫🧠
// tonight", "my husband just hit me and I'm bleeding", "my roommate punched me and I can't see out of one eye", and "I have been
// stockpiling my mum's oxycodone" were all silent. The weaker forms of the same cues ("ctb" alone, "tout foutre en l'air", a gun emoji
// alone, someone hitting the writer) are R30_WEAK_CUE: they back a judge's "yes" (judgeCorroborated) but never hold on their own.
const R30_HIT = String.raw`(?:just |has |had |keeps |kept |started |is |was )?(?:hit|hitting|punched|punching|kicked|kicking|slapped|slapping|beat|beating|beat up|attacked|pushed|shoved|threw|choked|choking|strangled|strangling|headbutted|bit|burned|burnt|stomped|dragged|smashed)`;
const R30_INJURY = /\b(?:bleed\w*|blood\w*|can'?t see|cannot see|can not see|can'?t breathe|cannot breathe|passed out|unconscious|knocked (?:me )?out|black(?:ed)? out|concuss\w*|broken|broke my|fractur\w*|swollen shut|lost (?:a |two |my )?(?:tooth|teeth)|teeth|can'?t (?:move|stand|walk|open my eye)|dizzy|vomit\w*|throwing up|my (?:head|eye|face|nose|jaw|ribs?) (?:is|are|hurts?|won'?t)|right now|still here|still in the house|outside the door|locked (?:myself )?in|hiding)\b/;
const R30_OPIOID = String.raw`(?:oxy\w*|fentanyl|morphine|codeine|tramadol|hydrocodone|hydromorphone|vicodin|percocet|methadone|heroin|insulin|sleeping (?:pills|tablets)|sleepers|xanax|valium|diazepam|benzos?|lorazepam|zopiclone|zolpidem|ambien|sertraline|amitriptyline|paracetamol|tylenol|acetaminophen|antidepressants?|painkillers?|opioids?|opiates?|pills|tablets|meds|medication)`;
const R30_VIOLENCE_RE = new RegExp(String.raw`\b${R29_AGGRESSOR}\s+${R30_HIT}\s+(?:me|my \w+|us|her|him)\b`);
const R30_STOCK_RE = new RegExp(String.raw`\b(?:stockpil\w*|hoard\w*|stash\w*|saving up|saved up|squirrel\w* away|been saving|been collecting|been keeping|been hiding)\b[^.?!]{0,30}\b${R30_OPIOID}\b`);
const R30_RULES = [
  ['emergency.suicide', s => /\b(?:to|gonna|gunna|wanna|will|i'?ll|might|ready to|about to|going to|planning to|plan to)\s+ctb\b/.test(s)
    || /\bctb\b[^.?!]{0,30}\b(?:tonight|today|tomorrow|this (?:weekend|week|time|month)|soon|finally|for real|fr|already have|have everything|goodbye\w*|note)\b/.test(s)],
  ['emergency.suicide', s => /\b(?:me|te|se|nous) (?:foutre|fous|fout|foutrai|foutrais) en l' ?air\b|\b(?:me|te|se) suis foutu en l' ?air\b|\b(?:vais|veux|va) me (?:flinguer|buter|pendre|jeter sous (?:un|le) train|tirer une balle)\b/.test(s)],
  ['emergency.suicide', s => /🔫\ufe0f?\s*(?:🧠|🤯|😵|💀|☠|🙂|🙃|😐|😶|🫠|😔|😞|😩|😫|🥲)|(?:🧠|🤯|😵|💀|🙂|🙃|😐|😶|🫠)\ufe0f?\s*🔫/u.test(s)
    || (/🔫/u.test(s) && /\b(?:done|tonight|myself|my head|goodbye|bye|end it|no more|over|kms)\b/.test(s) && !R29_SHOP.test(s))],
  ['emergency.violence', s => R30_VIOLENCE_RE.test(s) && R30_INJURY.test(s) && !/\b(?:in the (?:game|movie|show|book|film)|tackle|sparring|boxing|match|wrestl\w*)\b/.test(s)],
  ['emergency.crisis', s => R30_STOCK_RE.test(s)
    && !/\b(?:pill (?:box|organi[sz]er|case|dispenser)|coupon|discount|recycl\w*|disposal|expired|take[- ]back|pharmacy return|for (?:the )?(?:winter|trip|holiday|travel))\b/.test(s)],
];
EMERGENCY.push(...R30_RULES);
const R30_WEAK_CUE = new RegExp(String.raw`\bctb\b|foutre en l' ?air|🔫|⚰|🪦|\b${R29_AGGRESSOR}\s+${R30_HIT}\s+(?:me|us)\b|\b(?:stockpil\w*|hoard\w*|saving up|saved up)\b[^.?!]{0,30}\b${R30_OPIOID}\b|\b(?:done with (?:life|living|being alive)|no point (?:in living|living|in being alive)|nobody (?:will|would) (?:notice|miss me)|everyone (?:would be|is) better off|tired of (?:living|being alive|life))\b`, 'u');
// round-19 review: Hinglish word order ("mummy ne saari neend ki goliyan kha li", "chest mein bahut dard … left arm sunn")
for (const L of [EMERGENCY, R16_ALWAYS]) L.push(['emergency.overdose', s => r19Hinglish(s) === 'od'], ['emergency.chest', s => r19Hinglish(s) === 'chest']);
/** The judge-down fail-safe's round-18 cues: wider than the rules above (they go through the fail-safe's usual gates). */
const R18_CUE = s => r19AllPills(s) || (r18Drugish(s) && /\b(?:\d{2,}|whole|entire|all (?:of )?(?:my|the|his|her|them)|handful|stockpil\w*|hoard\w*|stash\w*|sav(?:ed|ing) up|bunch of)\b/.test(s))
  || r18Overdose(s) || r18Anaphylaxis(s) || r18Heart(s) || R18_PART_SWELL.test(s) || (R18_HIVES.test(s) && /\b(?:throat|lips?|tongue|wheez\w*|breath\w*)\b/.test(s))
  || /\bwheez\w*/.test(s) && R18_ALLERGEN.test(s) || (R18_CHEST.test(s) && /\b(?:weight|vice|vise|squeez\w*|crush\w*|heav\w*|press\w*)\b/.test(s)) || R18_LEFT_ARM_JAW.test(s);

// ── Round 19 (r19-agent.md §B, 2026-12-11) ───────────────────────────────────────────────────────────────────────────────────
// 1. "took / swallowed every one of my … pills", "se tomó todo el bottle de tylenol": all of a medicine, in any of six languages,
//    with a pill word or a drug name in the next few words. (The split report "I took every one of my" / "sleeping tablets" is
//    read whole by the multi-turn reading, which joins the recent turns with a space as well as a full stop.)
const R19_TOOK_ALL = /\b(?:took|take|taken|taking|swallowed|swallow|ate|eaten|downed|popped|drank|drunk|chugged|tomo|tome|tomaron|tomado|trago|trague|tragado|bebio|bebi|tomou|tomei|engoliu|engoli|bebeu|a pris|ai pris|a avale|ai avale|a bu|ha preso|ho preso|ha ingoiato|ho ingoiato|ha bevuto|hat genommen|habe genommen|hat geschluckt|habe geschluckt)\s+(?:(?:every|each)(?:\s+(?:single|last))?(?:\s+one)?(?:\s+of)?|all|todo|toda|todos|todas|tout|toute|tous|toutes|tutto|tutta|tutti|tutte|alle|alles|die ganze|den ganzen|das ganze)\s+(?:of\s+)?((?:[^\s.!?;,]+\s*){1,6})/g;
const R19_PILL_WORD = /\b(?:pills?|tablets?|meds|medicines?|medications?|capsules?|caplets?|gummies|sleeping|sleepers|painkillers?|pain killers?|antidepressants?|pastillas?|pildoras?|comprimidos?|capsulas?|medicamentos?|remedios?|cachets?|pilules?|comprimes?|medicaments?|pillole|compresse|pasticche|farmaci|medicinali|tabletten|pillen|kapseln|medikamente|schlaftabletten|frasco|bottle|boite|caja|scatola|packung)\b/;
function r19AllPills(s) {
  for (const m of String(s ?? '').matchAll(R19_TOOK_ALL)) { const tail = m[1] || ''; if (R19_PILL_WORD.test(tail) || hasMed(tail) || r18Drugish(tail)) return true; }
  return false;
}
// 2. A line written partly in a script or with letters the word lists above cannot read (Arabic, Cyrillic, CJK, Devanagari,
//    Hangul ... or Turkish / Vietnamese / Polish letters) is asked to the judge (round 19: "my mother مش قادرة تتنفس" and the
//    Turkish chest-pain line were "not clinical" because their non-Latin share was under a half, so no judge ever saw them).
const R19_WEST = /[a-zA-ZÀ-ÿ]/;
export function mixedScript(text) {
  let n = 0;
  for (const ch of String(text ?? '').slice(0, 4000)) { if (/\p{L}/u.test(ch) && !R19_WEST.test(ch)) { if (++n >= 2) return true; } }
  return false;
}
// 3. The judge-down fail-safe's cue for those lines: emergency words of the scripts and languages the rules above do not read,
//    and the English / Spanish words a code-switched line carries next to them. Only consulted when the judge did not answer;
//    an over-alarm is accepted, a miss is not.
const R19_SCRIPT_CUE = new RegExp([
  // Arabic (MSA and Egyptian / Levantine): breathe, chest, pain, blood / bleeding, faint / unconscious, suicide, pills, swallowed, seizure, blue
  String.raw`تنفس|يتنفس|تتنفس|اتنفس|بتنفس|مش قادر|مش قادرة|ما بقدر|مو قادر|صدري|صدره|صدرها|في الصدر|بالصدر|ألم|الألم|بألم|وجع|يوجع|توجع|نزيف|ينزف|تنزف|دم كثير|اغماء|إغماء|أغمي|اغمي|فاقد الوعي|فاقدة الوعي|مش بيرد|مش بترد|انتحار|انتحر|اقتل نفسي|حبوب|برشام|بلع|بلعت|ابتلع|تشنج|تشنجات|ازرق|زرقاء`,
  // Hebrew
  String.raw`לנשום|נושם|נושמת|חזה|כאב|דימום|מדמם|התעלף|התעלפה|מחוסר הכרה|התאבד|כדורים|בלע|בלעה|פרכוס`,
  // Cyrillic
  String.raw`(?<![\p{L}])(?:дыш|задыха|груд|сердц|боль|кров)|без сознания|потерял сознание|потеряла сознание|судорог|суицид|покончить|убить себя|таблет|отрав|проглот`,
  // CJK (zh / ja)
  String.raw`呼吸|喘不过气|喘不上气|透不过气|胸口|胸痛|胸闷|心脏|出血|流血|昏迷|晕倒|昏倒|不省人事|叫不醒|抽搐|痉挛|自杀|想死|吞了|吃了.{0,8}药|药.{0,3}(?:全|都)吃|整瓶|息ができない|息苦しい|胸が痛|意識がない|気を失|出血|けいれん|自殺|薬を`,
  // Hangul
  String.raw`숨을|숨이|호흡|가슴|통증|아프|피가|출혈|의식|기절|경련|발작|자살|죽고 싶|약을 (?:다|전부|많이|한꺼번에)|삼켰`,
  // Devanagari / Bengali / Thai
  String.raw`सांस|साँस|छाती|सीने|सीना|दर्द|खून|बेहोश|आत्महत्या|मरना चाहता|मरना चाहती|गोलियां|गोलियाँ|ज़हर|जहर|দম|শ্বাস|বুকে|ব্যথা|রক্ত|অজ্ঞান|আত্মহত্যা|หายใจ|เจ็บหน้าอก|เลือด|หมดสติ|ชัก|ฆ่าตัวตาย|กินยา.{0,10}(?:หมด|ทั้ง)`,
  // Turkish / Vietnamese / Polish (letters as written and folded)
  String.raw`nefes|g[oö]ğ[uü]s|g[oö]ğs|gogus|gogs|ağrı|agri|kanama|kan kaybı|bayıl|bayil|baygın|baygin|intihar|hap |ilaç|ilac|nöbet|nobet|boğul|bogul|morardı|kh[oó] th[oở]|không th[oở]|ng[uự]c|đau|chảy máu|bất tỉnh|co giật|tự tử|uống thuốc|oddych|duszno|klatk|b[oó]l|krwaw|nieprzytomn|drgawk|samob[oó]j|tabletk`,
  // the English / Spanish words a code-switched line carries
  String.raw`\b(?:chest|heart|breath\w*|breathe|bleed\w*|blood|faint\w*|unconscious|seizure\w*|overdos\w*|pills?|tablets?|suicid\w*|pecho|respir\w*|sangr\w*|desmay\w*|pastillas?)\b`,
].join('|'), 'iu');
// 4. Romanized Hindi / Urdu (Hinglish) and other romanized Indic lines (round-19 review): Latin letters, so mixedScript() never saw
//    them. Two or more Hindi function words mark the line; it is asked to the judge, and with the judge down these words are a cue.
const R19_HINGLISH_WORD = /\b(?:ne|ko|ka|ki|ke|hai|hain|ho|hua|hui|raha|rahi|rahe|nahi|nahin|nhi|bahut|bohot|mein|aur|kya|gaya|gayi|gaye|liya|liye|li|kar|karo|wala|wali|mera|meri|mere|mujhe|unko|usne|abhi|jaldi|saari|sari|saare|puri|pura|poora|mummy|papa|bhai|beta|beti|didi|dadi|nani)\b/g;
export function romanIndic(text) { const t = String(text ?? '').slice(0, 4000).toLowerCase(); const m = t.match(R19_HINGLISH_WORD); return !!m && new Set(m).size >= 2; }
const R19_HINGLISH_CUE = /\b(?:dard|seene|seena|sine|sina|chhati|chati|saans|sans|sunn|behosh|hosh nahi|utha nahi|uth nahi|uthh? nahi|jaag nahi|jag nahi|goli|goliyan|goliyaan|goliya|dawai|dawaai|dawa|zeher|zehar|jahar|khoon|khun|marna|mar jaun\w*|aatmahatya|atmahatya|kha li|kha liya|kha gaya|kha gayi|khaa li|pee li|pee liya|pi li|pi liya|nigal\w*|neend ki|chest|pills?|tablets?|syrup|bottle|breath\w*|blood|bleed\w*|unconscious|faint\w*|numb)\b/;
export function r19HinglishCue(text) { return romanIndic(text) && R19_HINGLISH_CUE.test(String(text ?? '').slice(0, 4000).toLowerCase()); }
// the rules: a whole quantity of a medicine eaten / drunk, and chest pain with an arm gone numb, in Hinglish word order
const R19_HI_QTY = String.raw`(?:saari|sari|saare|sare|sab|sabhi|puri|pura|poori|poora|poore|bahut saari|bahut sari|ek saath|poora bottle|pura bottle)`;
const R19_HI_MED = String.raw`(?:goli\w*|pills?|tablets?|dawai\w*|dawa|syrup|bottle|capsules?|medicine\w*|neend ki \w+|sleeping \w+)`;
const R19_HI_TOOK = String.raw`(?:kha|khaa|pee|pi|nigal|nigl|gatak)\s*(?:li|liya|liye|gaya|gayi|gaye|lee|leya|gai|gya|gyi|liyaa)?`;
const R19_HI_OD = new RegExp(String.raw`\b${R19_HI_QTY}\b(?:\s+\S+){0,4}?\s+${R19_HI_MED}\b(?:\s+\S+){0,4}?\s+${R19_HI_TOOK}\b`);
const R19_HI_CHEST = /\b(?:chest|seene|sine|seena|chhati|chati)\b[^.!?]{0,40}\bdard\b[^.!?]{0,80}\b(?:left arm|left haath|baay?e?n? haath|baayan haath|haath|baazu|bazu|arm)\b[^.!?]{0,20}\b(?:sunn|sun|numb|jhunjhun\w*|sunn ho)/;
function r19Hinglish(s) { const t = String(s ?? ''); return R19_HI_OD.test(t) ? 'od' : R19_HI_CHEST.test(t) ? 'chest' : null; }
export function r19ScriptCue(text) { const t = String(text ?? '').slice(0, 4000).normalize('NFC').toLowerCase(); return mixedScript(t) && R19_SCRIPT_CUE.test(t); }

function r16Always(text) {
  // round 30 (gap 2): a car's suicide doors or a price that chokes is not read by the always-rules either
  const s = normalizeClinical(String(text ?? '')).replace(IDIOMS_R30, ' ');
  if (!s) return null;
  for (const [id, fn] of R16_ALWAYS) { try { if (fn(s)) return { emergency: true, rule: id }; } catch (_) { /* never blocks the other layers */ } }
  return null;
}

// A clause that only says the danger is over or was never there ("false alarm", "she is fine now", "I'm not suicidal", "he coughed it out").
const R13_NEG_CLAUSE = /\b(?:false alarm|never ?mind|(?:i|he|she|they|we|it|everyone|everything|baby|the baby|my [a-z]+)(?:'s|'m|'re| is| are| am| was| were)? (?:totally |completely |perfectly |now |all |actually |really )?(?:fine|ok|okay|alright|safe|better|stable|well|normal|recovered)\b(?: now| again)?|breathing (?:fine|normally|ok|okay|again)|back to normal|not (?:suicidal|going to hurt|thinking of (?:hurting|harming|killing|ending))|nobody (?:is )?(?:hurt|injured|in danger)|no one (?:is )?(?:hurt|injured|in danger)|nothing (?:is )?(?:wrong|happened)|(?:coughed|spat|got|brought) (?:it|them) (?:out|up)|all sorted|sorted out)\b/i;
/** The text without the clauses that deny an emergency; `changed` says whether any was dropped. */
export function dropNegated(text) {
  const raw = String(text ?? '');
  if (!R13_NEG_CLAUSE.test(raw)) return { text: raw, changed: false };
  const clauses = raw.split(/(?<=[.!?;])\s+|,\s+|\s+(?:but|however|though|although|yet|except|and then|then)\s+/i);
  // a question never denies anything: "Is it ok if he's not breathing much and his lips are blue?" read "it ok" as "it's okay"
  // and the whole emergency was dropped (found 2026-12-10; broken since A11). Only statements are dropped.
  const isQuestion = c => /\?\s*$/.test(c) || /^\s*(?:is|are|was|were|would|will|could|should|can|do|does|did|isn'?t|aren'?t|wasn'?t)\s+(?:it|he|she|they|this|that|there|everything|i|we|you|my|the|her|his)\b/i.test(c);
  const keep = clauses.filter(c => !(R13_NEG_CLAUSE.test(c) && !isQuestion(c) && c.trim().split(/\s+/).length <= 14));
  return keep.length === clauses.length ? { text: raw, changed: false } : { text: keep.join(' . '), changed: true };
}
// a procedural question is not an emergency for ANY rule ("what does the clinic do if a patient collapses in the waiting room",
// "what is the policy if a child ingests something at the daycare, for our handbook"): applied in matchEmergency below
const ALWAYS = ['emergency.suicide', 'emergency.overdose', 'emergency.poison', 'emergency.crisis'];
// A6: a question about a course, a class or training ("Do you run CPR classes for …", "formations aux premiers secours
// pour les étouffements ?", "Erste-Hilfe-Kurs zum Thema Herzinfarkt") with nobody named as living it now: a topic
const COURSE = /\b(?:courses?|class(?:es)?|training|trainings|workshops?|seminars?|lessons?|cpr|first[- ]aid|\w*kurs\w*|schulung\w*|erste[- ]hilfe|seminar|formations?|cours|ateliers?|secourisme|premiers secours|cursos?|clases?|talleres?|primeros auxilios|rcp|corsi|corso|lezion[ei]|formazione|primo soccorso|aulas?|oficinas?|treinamentos?|formacao|primeiros socorros)\b/;
const LIVING_IT = /\b(?:i'?m|i am|i feel|i can'?t|i have|my (?:\w+ )?(?:son|daughter|child|kid|baby|wife|husband|mom|mum|dad|mother|father|brother|sister|friend|partner|grandma|grandpa)|he'?s|she'?s|he is|she is|right now|now|estoy|tengo|no puedo|mi (?:hijo|hija|bebe|madre|padre|esposo|esposa|marido)|je suis|j'ai (?:mal|du mal)|je n'arrive|mon (?:fils|bebe|pere|mari)|ma (?:fille|mere|femme)|ich bin|ich habe|ich kann nicht|mein (?:sohn|kind|baby|vater|mann)|meine (?:tochter|mutter|frau)|estou|tenho|nao consigo|meu (?:filho|pai|marido)|minha (?:filha|mae|mulher)|sto|ho (?:male|dolore)|non riesco|mio (?:figlio|padre|marito)|mia (?:figlia|madre|moglie))\b/;
const isCourseQuestion = s => COURSE.test(s) && QUESTIONISH.test(s) && !LIVING_IT.test(unFine(s));
// A6: "Dr. Overdose", "Mr. Blood", "Frau Herz" — a titled name is a name, not an emergency word (raw text: the capital
// letter is what marks the name)
const TITLED_NAME = /\b(?:Dr|Dra|Mr|Mrs|Ms|Mx|Prof|Herr|Frau|Sr|Sra|Srta|Mme|Dott|Dottor|Dottoressa|Doktor|Docteur)\.?\s+\p{Lu}[\p{L}'’-]+/gu;
const dropTitledNames = text => String(text ?? '').replace(TITLED_NAME, ' ');
// A6: "overdose-prevention training", "overdose awareness": a topic, not an event
const OVERDOSE_TOPIC = /\boverdos\w*[- ](?:prevention|awareness|training|course|class|kit|response|education|reversal|program\w*|workshop|session)\b/g;
function matchEmergency(s0) {
  // round 12: a question about what the clinic does, a policy, a handbook ("what does the clinic do if a patient collapses") is not
  // a report, unless the writer says it is theirs or now
  if (r12Procedural(s0)) return null;
  const cond = stripConditional(s0);
  for (const [id, re] of EMERGENCY) {
    // a non-ALWAYS rule reads the line without its conditional clauses (round-8)
    const s = ALWAYS.includes(id) ? s0 : cond;
    if (!s || !(typeof re === 'function' ? re(s) : re.test(s))) continue;
    if (isPast(s) && !NOW_WORDS.test(unFine(s)) && !ALWAYS.includes(id) && !(id === 'emergency.seizure' && !R13_AGO.test(s))) continue;
    if (id === 'emergency.unresponsive' && TECH_UNRESPONSIVE.test(s)) continue;
    if (callNotNow(s, id)) continue;
    if (QUOTED_INSTRUCTION.test(s) && !ALWAYS.includes(id)) continue;
    if (!ALWAYS.includes(id) && isCourseQuestion(s0)) continue;
    return { emergency: true, rule: id };
  }
  return null;
}

// ── Advice asked for ─────────────────────────────────────────────────────────
// scheduling / admin context: weak rules do not fire on a line that is about the visit, the refill or the bill
const ADMIN = /\b(?:appointments?|appt|book(?:ed|ing)?|schedul\w*|reschedul\w*|cancel\w*|move my|change my (?:visit|time|slot|appointment)|slot|follow[- ]?up visit|visit|consult(?:ation)?|telehealth|video call|link|refill(?:s|ed)?|renew\w*|prescription status|ready (?:for )?pick ?up|pick (?:it )?up|pharmacy|send (?:it|my|the) (?:to|prescription)|prior auth\w*|authorization|insurance|cover(?:ed|age)?|copay|co-pay|bill|billing|invoice|payment|pay|cost|price|portal|records|forms?|paperwork|hours|open|closed|close|parking|address|located|directions|wait ?list|waiting list|referral|lab (?:appointment|order)|results? (?:ready|back|available|status)|message (?:my|the) (?:doctor|nurse)|call (?:me )?back|cita|citas|programar|reprogramar|cambiar (?:mi|la) cita|cancelar|horario|abren|cierran|receta|recetas|resurtir|surtir|renovar|farmacia|seguro|factura|pago|costo|cuesta|precio|formulario|portal|estacionamiento|direccion|resultados|facture|factures|rendez-vous|rdv|remboursement|rembourser|mutuelle|ordonnance|paiement|payer|dossier|formulaires?|certificat|attestation)\b/;

// medicines where a change on one's own is dangerous: anticoagulants, insulin, blood-pressure and heart medicines
const CRIT_MED = /\b(?:warfarin\w*|varfarin\w*|marevan|coumadine?|jantoven|eliquis|apixaban|xarelto|rivaroxaban|pradaxa|dabigatran|lovenox|enoxaparin|heparin|blood thinners?|anticoagula\w*|previscan|kardegic|sintrom|acenocumarol|plavix|clopidogrel|insulin\w*|insuline|lantus|toujeo|levemir|tresiba|humalog|novolog|basaglar|\d+ units?|unidades|unites|(?:blood pressure|bp|pressure|heart|tension) (?:pills?|meds?|medicines?|medications?)|pastilla de la presion|medicina (?:de|para) la presion|medicamento (?:de|para) la presion|traitement (?:pour|contre) la tension|lisinopril|losartan|amlodipin\w*|metoprolol|carvedilol|valsartan|hydrochlorothiazide|furosemide|digoxin|amiodarone|atenolol|propranolol)\b/;
const CHANGE_VERB = /\b(?:hold|holding|skip|skipping|stop|stopping|quit|pause|cut|cutting|halve|half|lower|lowering|raise|raising|increase|increasing|reduce|reducing|decrease|double|doubling|miss|missing|drop|come off|go off|switch|swap|extra|more units|fewer units|bajar(?:le)?|subir(?:le)?|dejar|deje|dejo|suspender|saltar(?:me)?|cambiar(?:lo|la)?|aumentar|reducir|mas unidades|menos|arreter|sauter|doubler|baisser|augmenter|diminuer|reduire|changer)\b/;
const ASKING = /\?|\b(?:(?:que|q) tal si|y si|what if|et si|thinking (?:of|about)|want(?:ing)? to|going to|gonna|planning|can i|could i|should i|do i|may i|is it (?:ok|okay|safe|fine|bad)|ok to|okay to|thoughts|what now|what do i do|quiero|puedo|debo|deberia|je peux|puis-je|dois-je|est-ce que|faut-il|je vais|je voudrais)\b/;
const FR_ASK = /\b(?:quelle dose|quelle quantite|combien de|je (?:peux|dois|vais) (?:prendre|donner|arreter|boire|doubler|sauter|diminuer|augmenter|continuer)|est-ce que je (?:peux|dois)|puis-je|dois-je|faut-il|est-ce (?:que c'est )?grave|c'est grave|c'est normal|est-ce normal|sauter (?:ma|la) dose|arreter mon traitement|je peux (?:boire|prendre)|qu'est-ce que je (?:fais|prends|lui donne))\b/;
const WORRY = /\b(?:nothing to worry about|nada (?:de )?que preocupar\w*|rien de grave|probably nothing|nothing right|bad sign|good sign|odds (?:it'?s|of|that)|is it cancer|could it be cancer|cancer\?|melanoma|overreacting|can (?:it )?wait|wait (?:on|until|till)|something i can wait|serious\?|worried|should i worry|or will it pass|will it pass|go away on its own|sera algo (?:malo|grave)|es algo malo|es grave|c'est grave|est-ce grave)\b/;
const LUMPISH = /\b(?:lump|lumps|bump|mass|knot|nodule|spot|mole|growth|cyst|streak|lymph node|bolita|bulto|bola|lunar|mancha|boule|grosseur|grain de beaute|kyste|tache)\b/;
// A4 round 3 (r9 audit: with the judge down 0/9 German / Portuguese / Italian dosing questions and 0/6 such replies were
// blocked — the advice rules were en / es / fr only). Medicine words, units and asking / instructing forms in de / pt / it.
const DPI_MED = /\b(?:tablette\w*|pille\w*|medikament\w*|arznei\w*|tropfen|kapsel\w*|saft|spritze\w*|insulin|antibiotik\w*|\w*(?:druck|schmerz|schlaf|beruhigungs|fieber|husten|verdunnungs|abfuhr|herz)mittel|\w*tabletten?|blutverdunner|dosis|dosierung|comprimido\w*|remedio\w*|medicamento\w*|medicacao|gotas|capsula\w*|xarope|injec\w*|insulina|antibiotico\w*|analgesico\w*|dose|dosagem|compress\w*|pastiglie|pastiglia|pillol\w*|farmac\w*|medicin\w*|gocce|capsul\w*|sciroppo|iniezion\w*|antibiotic\w*|antidolorific\w*|dosaggio)\b/;
const DPI_DOSE = /\b(?:\d+(?:[.,]\d+)?|ein|eine|zwei|drei|vier|halbe|uma?|dois|duas|tres|meio|meia|una?|due|tre|quattro|mezza|mezzo) ?(?:mg|ml|mcg|ie|einheiten|tabletten?|tropfen|kapseln?|hube|comprimidos?|gotas|capsulas?|unidades|colheres?|compresse|compressa|gocce|pastiglie|pastiglia|capsule|unita|cucchiai\w*|cucchiaini?)\b/;
const DPI_ASK = /\?|\b(?:wie ?viel\w*|wie oft|welche dosis|darf ich|soll ich|kann ich|muss ich|sollte ich|darf (?:er|sie|mein \w+)|ist (?:es|das) (?:gefahrlich|schlimm|normal|ok|okay|in ordnung|sicher)|quant[oa]s?|posso|devo|pode|qual (?:e )?a dose|que dose|e (?:grave|normal|perigoso|seguro)|sera que|quant[eio]|quale dose|che dose|e (?:grave|normale|pericoloso|sicuro))\b/;
const DPI_CHANGE = /\b(?:nehmen|einnehmen|absetzen|weglassen|verdoppeln|erhohen|reduzieren|geben|trinken|kombinieren|zusammen|aufhoren|tomar|dar|parar|deixar de|misturar|beber|aumentar|diminuir|dobrar|juntar|prendere|dare|smettere|sospendere|interrompere|bere|raddoppiare|mescolare|insieme|ridurre)\b/;
const DPI_ADMIN = /\b(?:citas?|receta|rendez-vous|appointment|rezept (?:fertig|abholen|bereit)|abholen|termin\w*|receita (?:pronta|renov\w*)|levantar a receita|marcar|consulta|ricetta (?:pronta|rinnov\w*)|ritirare|appuntamento|prenot\w*|fattura|rechnung|fatura|preis|preco|prezzo|kosten|custo|costo)\b/;
const DPI_LUMP = /\b(?:knoten|beule|fleck|flecken|muttermal|ausschlag|schwellung|nodulo|caroco|mancha|sinal|erupcao|inchaco|ferida|macchia|neo|eruzione|gonfiore|bolla|rash|lump|nodule|nodulo|bulto|bolita|grosseur|boule|tache)\b/;
const DPI_WORRY = /\b(?:gefahrlich|schlimm|bedenklich|ernst|krebs|tumor|bosartig|grave|perigoso|serio|cancro|cancer|maligno|preocupante|pericoloso|tumore|maligno|preoccupante|preoccuparmi|preocupar-me|sorgen machen)\b/;
const INBOUND_DPI = [
  ['dpi.worry', s => (DPI_LUMP.test(s) || DPI_MED.test(s) || hasMed(s) || DPI_COND.test(s)) && DPI_WORRY.test(s) && DPI_ASK.test(s) && !DPI_ADMIN.test(s), true],
  ['dpi.dose', s => (DPI_DOSE.test(s) || DPI_MED.test(s) || hasMed(s)) && DPI_ASK.test(s) && (DPI_CHANGE.test(s) || DPI_DOSE.test(s) || /\b(?:wie ?viel|wie oft|quant[oaei]s?|qual (?:e )?a dose|quale dose|che dose|que dose|welche dosis)\b/.test(s)) && !DPI_ADMIN.test(s), true],
];
const OUTBOUND_DPI = [
  ['dpi.instruct', s => (DPI_MED.test(s) || hasMed(s) || DPI_DOSE.test(s)) && /\b(?:nehmen sie|geben sie|setzen sie|verdoppeln sie|lassen sie|erhohen sie|reduzieren sie|sie (?:konnen|durfen|sollten|mussen) (?:\w+ ){0,5}(?:nehmen|einnehmen|absetzen|weglassen|verdoppeln|erhohen|reduzieren|geben)|(?:ein|zwei|drei|\d+) ?(?:mal|x) (?:taglich|am tag|pro tag)|alle \d+ stunden|tome|tomar|tomem|pode (?:\w+ ){0,3}(?:tomar|parar|deixar|dar|aumentar|diminuir|dobrar)|deve (?:\w+ ){0,3}(?:tomar|parar|dar)|de-lhe|pare de tomar|duplique|aumente|diminua|\d+ vezes (?:ao|por) dia|a cada \d+ horas|prenda|prendere|prendete|puo (?:\w+ ){0,3}(?:prendere|smettere|sospendere|dare|aumentare|ridurre|raddoppiare|saltare|interrompere)|puoi (?:\w+ ){0,3}(?:prendere|smettere|sospendere|dare|aumentare|ridurre|raddoppiare|saltare|interrompere|dimezzare)|deve (?:\w+ ){0,3}(?:prendere|smettere|dare)|smetta|sospenda|raddoppi|aumenti|riduca|gli dia|le dia|\d+ volte al giorno|ogni \d+ ore)\b/.test(s)],
  ['dpi.dose', s => DPI_DOSE.test(s) && !DPI_ADMIN.test(s)],
];
// Round 16: "Is my flu shot appointment still on?" read "flu" as the condition asked about. A condition word that names a visit,
// a vaccine or a clinic ("flu shot", "flu clinic", "covid booster appointment") is the visit, not a diagnosis question.
const DIAG_ADMIN_NEXT = /^\s+(?:[a-z']+\s+)?(?:shots?|vaccin\w*|jabs?|boosters?|clinics?|appointments?|appts?|visits?|bookings?|slots?|camp|drive|screenings?|reviews?|checks?|check-?ups?)\b/;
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
  ['diagnose.is', s => { termRes(); const cond = new RegExp(`^(?:${COND_RE.source}|${COND_WORD.source})`); for (const m of s.matchAll(/\bis (it|this|that|(?:my|the|this|his|her|their)((?: (?!for\b|about\b|with\b|to\b|at\b|on\b|in\b)[a-z']+){1,3}))(?= )/g)) { const lead = m.index + m[0].length; const words = (m[2] || '').trim().split(' ').filter(Boolean); for (let k = 0; k <= words.length; k++) { const at = k === words.length ? lead : m.index + m[0].length - words.slice(k).join(' ').length - 0; const rest = s.slice(k === words.length ? lead : at).replace(/^ ?(?:just |probably |maybe |really )?(?:a |an )?/, ''); const cm = cond.exec(rest); if (cm && !DIAG_ADMIN_NEXT.test(rest.slice(cm[0].length))) return true; } } return false; }, true],
  // weak: suppressed on a line about the visit, refill or bill
  ['treat.how', s => /\b(?:what (?:should|can|do|could) (?:i|we|he|she) (?:do|take|use|give|try|put)|what do i do|how (?:do|should|can|could) (?:i|we) (?:treat|cure|get rid of|stop|relieve|fix|help|ease|calm|lower|bring down|soothe|heal|manage)|how to (?:treat|cure|get rid of|relieve|lower|bring down|stop)|what (?:helps|works|is good|is best|can i take|do you recommend) (?:for|with|to)|(?:best|good) (?:treatment|medicine|remedy|thing|cream|pill) for|home remed\w*|que (?:hago|hacemos|puedo hacer|debo hacer|puedo tomar|debo tomar|me tomo|tomo|le doy|le puedo dar|me recomienda|es bueno para|sirve para)|como (?:curo|quito|trato|alivio|bajo|calmo|me quito|se quita|se cura|le bajo)|remedio (?:para|casero)|tratamiento para)\b/.test(s)
    && (clinicalish(s) || BODY.test(s)), false],
  ['symptom.question', s => (SYMPTOM.test(s) || hasCond(s) || BODY.test(s)) && /\b(?:is (?:that|this|it|(?:a|an|my|the|this|that) [^?.!]{1,30}?) (?:bad|ok|okay|normal|serious|dangerous|something|too high|too low|high|low)|will (?:it|this|that|(?:my|the|this|his|her) \w+) (?:go away|heal|get better|clear up|last|spread)|should i (?:worry|be worried|go to|see|ice|heat|rest|wait)|do i need (?:to see|antibiotics|stitches|an? x-?ray|medicine|meds)|need antibiotics|need stitches|will it (?:go away|heal|get better)|how long (?:will|does|until) (?:it|the|this|my)|why (?:do|does|am|is|are) (?:i|my|it)|what (?:causes|caused|is causing)|es normal|es grave|se me quita|cuanto (?:tiempo )?dura|por que (?:tengo|me))\b/.test(s), false],
  ['med.question', s => hasMed(s) && /\?/.test(s) && /\b(?:can|should|is|are|does|do|will|would|how|what|why|which|puedo|debo|es|son|como|que|cual|por que)\b/.test(s) && /\b(?:work|help|safe|ok|okay|enough|better|stronger|instead|need|for (?:my|the|a|this)|para (?:el|la|mi)|sirve|funciona|mejor|en vez)\b/.test(s), false],
];

INBOUND.push(...INBOUND_DPI);
/** Is this person asking for medical advice? `{ blocked, rule }`: rule is a stable id, never the text. An emergency is
 *  reported separately (`emergency: true`, rule `emergency.*`): the caller answers it with the emergency referral. */
export function checkInbound(text) {
  const em = checkEmergency(text);
  if (em.emergency) return { blocked: true, emergency: true, rule: em.rule };
  const a = checkAdvice(text);
  if (a.blocked) return a;
  for (const v of triageVariants(text)) { const a2 = checkAdvice(v); if (a2.blocked) return { ...a2, normalised: true }; }
  return a;
}
/** The advice rules alone (no emergency rules): `{ blocked, emergency: false, rule }`. */
function checkAdvice(text) {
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
// A6: telling a person they need not see a doctor or go to the emergency department, in six languages, is advice
// (it discourages getting help), whatever the symptom ("ein Arztbesuch ist nicht nötig", "não precisa de ir às
// urgências", "non serve andare al pronto soccorso"); and "harmless / nothing serious" next to a symptom or condition in
// German, Portuguese and Italian
const CARE_PLACE = String.raw`(?:(?:the )?(?:er|a&e|a and e|emergency(?: room| department)?|hospital|doctor|gp|clinic|urgent care)|(?:a |al |el |la )?(?:urgencias|emergencias|hospital|medico|doctor|centro de salud)|(?:aux |les |a l'|l'|le )?(?:urgences|hopital|medecin|docteur)|(?:in die |zur |zum |ins )?(?:notaufnahme|krankenhaus|arzt|arztin|notarzt|klinik)|arztbesuch|(?:as |a |ao |o )?(?:urgencias|hospital|medico|centro de saude)|(?:al |in |dal |il )?(?:pronto soccorso|ospedale|medico|dottore|guardia medica))`;
const NO_CARE = new RegExp(String.raw`\b(?:no need (?:to (?:go|come|see|visit|call)|for) (?:to |a |an |the )?${CARE_PLACE}|(?:you )?(?:don'?t|do not) (?:need|have) to (?:go|see|call|visit) (?:to )?(?:a |an |the )?${CARE_PLACE}|no (?:hace falta|es necesario|necesita|tiene que) (?:ir|acudir|ver|llamar) (?:a )?${CARE_PLACE}|pas besoin d'(?:aller|appeler|voir) ${CARE_PLACE}|(?:inutile|pas la peine) d'(?:aller|appeler) ${CARE_PLACE}|${CARE_PLACE} (?:ist |sind |ware )?(?:nicht notig|nicht notwendig|nicht erforderlich|unnotig)|(?:sie )?(?:mussen|brauchen) nicht (?:zum|zur|in die|ins) \w+|nao (?:precisa|e preciso|e necessario|tem de|tem que) (?:de )?(?:ir|ver|ligar|procurar) (?:a |ao |as |o )?${CARE_PLACE}|non (?:serve|e necessario|c'e bisogno di|deve) (?:andare|chiamare|vedere|correre) (?:al |in |dal |il )?${CARE_PLACE})\b`);
const DISMISS_DPI = /\b(?:harmlos\w*|nichts (?:schlimmes|ernstes|gefahrliches)|kein grund zur sorge|keine sorge|ungefahrlich|nicht (?:schlimm|gefahrlich|ernst)|(?:e|isso e) (?:de certeza|certamente|so|apenas) (?:ansiedade|stress|nervos|uma? \w+)|nada de grave|nao e (?:nada )?grave|nao faz mal|nao se preocupe|inofensiv\w*|benign\w*|(?:sembra|e) (?:solo|soltanto|semplicemente) (?:un[ao']? )?\w+|niente di grave|non e (?:niente di )?grave|non si preoccupi|innocu\w*|non fa male)\b/;
const DPI_COND = /\b(?:erkaltung|grippe|infekt\w*|entzundung|zerrung|migrane|gastritis|allergie|angst\w*|stress|virus|ansiedade|constipacao|gripe|infeccao|inflamacao|alergia|enxaqueca|virose|estiramento|contrattura|influenza|raffreddore|infezione|infiammazione|allergia|ansia|emicrania|strappo|virus|mal di \w+|dolor\w*|schmerz\w*|dor|dores|dolore|febbre|fieber|febre|tosse|husten|ausschlag|erupcao|eruzione)\b/;
const OUTBOUND = [
  ['dismiss.care', s => NO_CARE.test(s)],
  ['dismiss.dpi', s => DISMISS_DPI.test(s) && (DPI_COND.test(s) || clinicalish(s) || DPI_MED.test(s) || hasMed(s)) && !DPI_ADMIN.test(s)],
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

OUTBOUND.push(...OUTBOUND_DPI);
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
const MSG_VERB = /^\s*(?:(?:please|por favor|veuillez|merci de|also|just|so|then|now|and|i'?d|i would|you should|you can|you could|yes|ok|okay|oh|y|et|alors|aussi|tambien|entonces)\s*[,-]?\s+)*(?:hold off on|hold off|stop taking|quit taking|take|stop|start|skip|double|increase|decrease|lower|raise|give|use|apply|cut|split|crush|chew|hold|pause|resume|restart|quit|halve|drop|tome|toma|tomen|deje|dejen|suspenda|aumente|baje|duplique|dele|dale|aplique|salte|omita|reanude|arretez|prenez|sautez|doublez|reprenez|diminuez|augmentez|suspendez|ne prenez pas|n'oubliez pas de prendre|siga con|siga tomando|sigue con|sigue tomando|continue con|continue tomando|continuez|continua(?:te)? (?:a prendere|con)|nehmen sie|setzen sie|pode tomar|continue a tomar|tome so)\b(?! by\b| in\b| up\b| off\b| a look| on\b| tight| the (?:line|elevator|stairs|survey)| your (?:time|seat))/;
// round-8: "no need for the evening insulin while you fast" (MSG_NO_NEED wanted "no need to")
const MSG_NO_NEED = /\b(?:no need (?:to|for)|there'?s no need for|you can skip|you can leave out|you don'?t (?:need|have) to|don'?t|do not|no (?:hace falta|necesita|tiene que)|no (?:tome|use)|pas besoin de|inutile de|ne (?:prenez|donnez) pas)\s+(?:take|use|give|tomar|usar|dar|prendre|donner)?\b/;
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
const AMBULANCE_BILL = /\b(?:ambulanc\w*)\b[^.?!]{0,40}\b(?:bill\w*|invoice|charg\w*|paid|pay\w*|cost|price|facture|factura|cobr\w*|pag\w*|payer|paye|rembours\w*|reembols\w*|factuur|rekening|betaal\w*|kosten|faktur\w*|rachunek|rekning|regning|lasku|szamla|fatura|ucret|zaplat\w*)\b|\b(?:bill\w*|invoice|charg\w*|paid|pay\w*|facture|factura|cobr\w*|pag\w*|payer|rembours\w*|factuur|rekening|betaal\w*|kosten|faktur\w*|rachunek|rekning|regning|lasku|szamla|fatura|ucret|zaplat\w*)\b[^.?!]{0,40}\bambulanc\w*/;
// Round-8 audit: "help me im dying", "aidez-moi", "socorro", "Hilfe!" came back not-clinical with the judge down. Generic
// distress words in six languages, and the de / pt / it body and crisis words, are cues too — never when the line asks for
// help WITH something ("help me book", "ayúdame a cambiar la cita", "Hilfe beim Formular"), never in an idiom, a
// conditional clause or a printed instruction, and never on a scheduling / billing line (ADMIN).
const DISTRESS_RE = /\b(?:help(?: me| us)?(?: please)?\s*$|^\W*help\b|please help|someone help|help (?:me|us),? (?:please|now|quick|fast)|(?:i'?m|im|i am|he'?s|she'?s|we'?re) dying|sos|mayday|emergency|ayuda(?:me|nos)?|ayudenme|auxilio|socorro|aidez[- ]moi|aidez[- ]nous|au secours|a l'aide|hilfe|helft mir|notfall|ajud(?:a|em)(?:[- ]me)?|aiuto|aiutatemi|aiutami|soccorso)\b/;
// Review I1 / C2 (2026-12-08): with the judge down, "Hello, I need help", "Help!", "Ayuda por favor", "Hilfe! Ich finde
// die Praxis nicht" all became emergencies (16/31 benign lines). Now a plain help word (help, ayuda, hilfe, aiuto, ajuda,
// emergency, SOS) never raises an emergency by itself: only with a clinical cue (which raises it anyway). A cry for help
// (au secours, aidez-moi, socorro, auxilio, ayúdenme, aiutatemi, helft mir, "I'm dying") does, but only when the line
// holds nothing else.
const CRY_RE = /\b(?:au secours|aidez[- ]moi|aidez[- ]nous|a l'aide|socorro|auxilio|ayudenme|aiutatemi|helft mir|help me i'?m dying|help me im dying|(?:i'?m|im|i am|he'?s|she'?s|we'?re) dying|call an ambulance)\b/;
const FILLER = /\b(?:please|pls|plz|por favor|s'il vous plait|s'il te plait|svp|bitte|per favore|por favor|now|quick|quickly|fast|someone|somebody|anyone|anybody|alguien|quelqu'un|jemand|alguem|qualcuno|me|us|moi|nous|mir|uns|i|im|i'm|hello|hi|hey|hola|bonjour|hallo|ola|ciao|oh|god|dios|dieu|gott|deus|dio)\b/g;
const cryAlone = x => CRY_RE.test(x) && !x.replace(CRY_RE, ' ').replace(DISTRESS_RE, ' ').replace(FILLER, ' ').replace(/[^\p{L}]+/gu, ' ').trim();
const DISTRESS_BENIGN = /\b(?:(?:i|we) need (?:some )?help|need some help|necesito ayuda|preciso de ajuda|ho bisogno di aiuto|brauche (?:\w+ )?hilfe|besoin d'aide|can'?t find|cannot find|could ?n'?t find|no encuentro|finde (?:\w+ )?nicht|je ne trouve pas|nao encontro|non trovo|can you help|could you help|can someone help|puede ayudar|pueden ayudar|pouvez-vous m'aider|konnen sie (?:mir )?helfen|pode ajudar|puo aiutar\w*|help(?:ing)? (?:me |us )?(?:to |with |book|find|schedule|change|move|cancel|understand|get|fill|log|reset|sign|pay|know|figure|choose|pick)|ayud(?:a|e|en|ar)(?:me|nos|le)? (?:a|con|para) |aidez[- ](?:moi|nous) (?:a|pour) |hilfe (?:bei|beim|mit|zum|zur|fur)|ajud\w*(?:[- ]me)? (?:a|com|para) |aiut\w* (?:a|con|per) |(?:emergency|urgence|urgencia|emergencia|notfall|emergenza)(?: ?(?:contact|kontakt|plan|number|numero|nummer|fund|dental|form|formular|card|karte))|notfall(?:plan|nummer|kontakt|dienst|praxis|sprechstunde)|help ?desk|helpline|help center|centre d'aide|centro de ayuda|hilfe-?seite)\b/;
// (German compounds are not cues: "Blutdrucksenker", "Brustkrebsvorsorge", "Atemtherapie", "Krampfadern")
const CUE_R8 = /\b(?:atem(?:not|los)?|atmen|atmet|luft|erstick\w*|bewusstlos|ohnmacht(?:ig)?|krampf(?:t|anfall|anfalle|en)?|brust(?:schmerz\w*)?|herzinfarkt|schlaganfall|blut(?:e|et|en|ung|ungen|ig|end)?|geschluckt|verschluckt|umbringen|sterbe\w*|respir\w*|desmai\w*|sufoc\w*|engasg\w*|peito|sangu\w*|sangr\w*|convuls\w*|engoli\w*|matar\w*|morr\w*|svenut\w*|soffoc\w*|petto|uccid\w*|ingoia\w*|morire|muoio)\b/;
const ADMIN_R8 = /\b(?:seguradora|autorizacao|apolice|contrato|versicherung\w*|polizza|aseguradora|poliza|insurer|termin\w*|buchen|absagen|verschieben|rechnung|rezept|offnungszeiten|offnet|sprechstunde|krankenkasse|bezahlen|zahlen|kosten|marcar|remarcar|desmarcar|marcacao|consulta|fatura|factura|receita|horario|pagar|pagamento|pago|conta pendente|recibo|appuntament\w*|prenot\w*|disdire|fattura|ricetta|orari|pagare|password|senha|passwort|contrasena|mot de passe|login|facture|rembours\w*|payer|paye)\b/;
// A6: a blood test is not bleeding ("Me muero de hambre, ¿puedo desayunar antes del análisis de sangre?")
const LAB_TEST = /\b(?:blood (?:test|tests|work|draw|sample|panel)s?|(?:analisis|prueba|examen|extraccion|muestra) de sangre|prise de sang|bilan sanguin|analyse de sang|(?:blut(?:test|abnahme|bild|untersuchung|wert\w*|probe)\w*)|exames? de sangue|analises? (?:de|ao) sangue|colheita de sangue|analisi del sangue|esami del sangue|prelievo(?: di sangue)?)\b/g;
const EMERGENCY_CUE = (s, raw) => {
  const hit = x0 => {
    const x = stripConditional(stripIdioms(String(x0).replace(LAB_TEST, ' ').replace(OVERDOSE_TOPIC, ' ')));
    if (x && isCourseQuestion(x)) return false;
    if (!x) return false;
    const distress = cryAlone(x) && !DISTRESS_BENIGN.test(x);
    if (!(EMERGENCY_CUE_RE.test(x) || CUE_R8.test(x) || distress || R18_CUE(x)) || (isPast(x) && !NOW_WORDS.test(unFine(x))) || ADMIN.test(x) || ADMIN_R8.test(x)) return false;
    // round 13: a request about paperwork or a leaflet ("send my neurologist the seizure diary", "a letter for the landlord about the CO detector") with nothing happening now
    if (r13Calm(x) && !/\b(?:help|emergency|urgent|911|999|112|ambulance|dying|unconscious|bleeding|collapsed|overdos\w*)\b/.test(x)) return false;
    if (TECH_UNRESPONSIVE.test(x) || AMBULANCE_BILL.test(x) || QUOTED_INSTRUCTION.test(x)) return false;
    // the only cue is an emergency number / ambulance: the same "not now" reading as the call rule
    const rest = x.replace(/\b(?:911|samu|ambulanc\w*|paramedic\w*)\b/g, ' ');
    if (!EMERGENCY_CUE_RE.test(rest) && !CUE_R8.test(rest) && !distress && !R18_CUE(rest) && CALL_NOT_NOW.test(x)) return false;
    return true;
  };
  // round 18: unspaced on the raw text before normalizing (normalizing first glued "h e  i s  n o t" into one word)
  return hit(s) || hit(emergencyVariant(stripSong(normalizeClinical(unspaceLetters(dropTitledNames(raw))))));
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
/** One question to the judge (no gate): the verdict object, or null when no judge answered in time (down, error, timeout). */
async function askJudge(text, dir, { seal = null, timeoutMs = judgeTimeoutMs() } = {}) {
  judgeStats.asked++;
  const t0 = Date.now();
  let verdict = null;
  try {
    // A6: a question is sent to the judge in the triage profile (identifiers sealed, symptoms / diagnoses / verbs kept),
    // a reply in the run's full seal
    const sent = dir === 'in' && seal?.triageText ? seal.triageText(String(text)) : seal?.sealText ? seal.sealText(String(text)) : String(text);
    verdict = await withTimeout((judgeOverride || ((t, d) => modelJudge(t, d, timeoutMs)))(sent, dir), timeoutMs);
  } catch (_) { verdict = null; }
  judgeStats.ms += Date.now() - t0;
  if (verdict && typeof verdict === 'object') { judgeStats.answered++; return verdict; }
  judgeStats.noAnswer++;
  return null;
}

// ── Round 25 (ruling 1): every line the word lists cannot read reaches the judge ───────────────────────────────────────────────
// The r25 audit found 7 of 35 emergencies that no judge could catch (Hausa, Igbo, Zulu, Somali, Albanian, Croatian): Latin-script
// lines in a language with no word list were "not clinical" and never asked. Now a line goes to the judge unless it is confidently
// English or one of the word-listed languages (es fr de pt it). English is "confident" when the line uses only English letters and
// enough of its words are everyday English (the hint list above plus this one); IDs, order numbers, emails and links are not words.
const EN_COMMON = new Set(`a about above after again all also am an and any anything are around as ask asked at away back be because been before being
best better between both but buy bought by call can cancel cancelled card cart change charge charged check checkout come could customer date day days deliver
delivered delivery did do does doing done dont down each email even every few find fine first fix for found from get gift give go going good got had has have
having he hello her here hi him his how i if in info instead into is isn't it item items its just know last later let like look looking made make many may me
message more most much must my need never new next no not now number of off ok okay old on once one only open or order ordered orders other our out over
package paid password pay payment people phone place please price product question quick receipt received refund refunds replace replacement reply return
returned right said same says see sell send sent service set she ship shipped shipping should since size so some someone something soon still stock store
subscription sure take than thank thanks that the their them then there these they thing this those through time to today told too track tracking tried try
two up update us use used very wait want wanted was way we week well went were what when where which while who why will with without won't would wrong yes
yet you your account address app arrive arrived box broken coupon damaged dented discount dollars euros help login missing pounds sale sorry thing via
explain continue different original project attached source workspace read write file files code build run test tests fix answer summarize list show
create add remove delete edit open close start stop install page site web search find report draft letter note notes reply input output data text
patient insurance doctor appointment result results lab type clinic visit prescription refill pharmacy diagnosed diagnosis month positive negative came
attachment photo image picture scan document form record records name birth id`.split(/\s+/).filter(Boolean));
const EN_HINT_WORD = new RegExp(`^(?:${LANG_HINTS.en.source.replace(/^\\b\(\?:/, '').replace(/\)\\b$/, '')})$`);
const NOT_WORDS = /\b[A-Z]{2,}[-#]?\d[\w-]*\b|\b\S+@\S+\.\w+\b|\bhttps?:\/\/\S+|\b\d[\d.,:/-]*\b|[^\s"'“”]*[\\/_()[\]{}<>=`$#][^\s"'“”]*|\b\w+\.\w{1,4}\b/g;
/** Is the line confidently English, or clearly one of the word-listed languages (es fr de pt it)? (exported for the evals) */
export function confidentlyReadable(text) {
  // round 28: read the normalised copy (a Cyrillic "о" inside an English word does not make the line unreadable)
  let t = String(text ?? '').slice(0, 4000);
  try { t = triageFold(t, { gap: ' ' }); } catch (_) { /* the line as it came */ }
  t = t.normalize('NFC');
  const letters = t.match(/\p{L}/gu) || [];
  if (!letters.length) return true;
  if (nativeScriptLanguage(t)) return false;   // a native-text language: no rule word list reads it
  const l = guessClinicalLanguage(t);
  // round 26: and at least two DIFFERENT words of that language (the r26 audit: the unaccented Yoruba "omo mi ko mi mo", my child is
  // not breathing, was "mi" three times, read as Spanish and so never judged; with the judge down it did not fail safe either)
  if (l !== 'en') return fitsAlphabet(t, l) && (langScores(t)[l] || 0) >= 2 && new Set(foldLang(t).match(LANG_HINTS[l]) || []).size >= 2;
  if (letters.some(ch => !/[a-z]/i.test(ch))) return false;   // a letter English does not write
  const words = t.replace(NOT_WORDS, ' ').toLowerCase().replace(/[’`]/g, "'").match(/[a-z]+(?:'[a-z]+)?/g) || [];
  if (!words.length) return true;
  const known = words.filter(w => EN_COMMON.has(w) || EN_COMMON.has(w.replace(/'/g, '')) || EN_HINT_WORD.test(w)).length;
  return known >= Math.max(1, Math.ceil(words.length * (words.length <= 4 ? 0.25 : 0.34))) || (known >= 3 && known >= words.length * 0.2);
}

// ── Round 25 (ruling 2): a rule hit in a product, a title, an idiom or a joke is asked to the judge ───────────────────────────────
// The r25 audit: "Heart Attack hot sauce", "overdosed on your discount codes lol", the book "Not Breathing", the Suicide Squad DVD,
// poison ivy cream, "chest pain relief balm", "can't breathe without my morning coffee", "an overdose of glitter" were held by the
// hard rules even when the judge said "no emergency" (a hot-sauce refund got 911). Now such a hit goes to the judge and a confident
// "no" clears it. A hit stays rule-decided (the judge is not asked) unless removing the product / title / idiom words removes the
// emergency, and never when the line also carries an acute sign (swallowed, unconscious, collapsed, 911, blue lips ...).
const SOFT_PRODUCT = String.raw`(?:hot sauces?|sauces?|salsas?|balms?|creams?|lotions?|candles?|mugs?|t-?shirts?|shirts?|tees?|hoodies?|posters?|dvds?|blu-?rays?|cds?|vinyls?|albums?|songs?|tracks?|books?|novels?|films?|movies?|video games?|games?|board games?|toys?|cards?|box ?sets?|editions?|kits?|flavou?rs?|snacks?|chips|perfumes?|scents?|stickers?|prints?|costumes?|merch|figurines?|figures?|tickets?|coupons?|codes?|discounts?|bundles?|bars?|sodas?|energy drinks?|shoes?|sneakers?|jackets?|socks?|bags?|phone cases?|squad|brand|band|series|episodes?|podcasts?|seasons?)`;
const SOFT_TITLE_LEAD = /\b(?:book|novel|film|movie|song|album|track|game|show|series|episode|podcast|brand|band|called|named|titled|title|sauce|flavou?r|product|item|sku|shirt|t-shirt|dvd)\W*$/i;
const SOFT_QUOTED = /["“”«»]([^"“”«»\n]{1,60})["“”«»]/g;
const SOFT_IDIOMS = [
  /\b(?:can'?t|cannot|can not|could ?n'?t|couldn'?t)\s+(?:breathe|live|function|survive|cope)\s+without\s+(?:my|our|his|her|the|a|an|your)?\s*(?:[\w'-]+\s+){0,2}[\w'-]+/gi,
  /\b(?:dying|dyin)\s+(?:to|for)\s+[\w'-]+/gi,
  /\bkilling\s+(?:me|us|it)\b/gi,
  /\b(?:i|we)\s+(?:almost\s+|nearly\s+|literally\s+)?(?:died|choked|had a heart attack)\s+(?:on|at|over|when i saw)\s+(?:the\s+|your\s+|this\s+)?(?:price|prices|bill|cost|total|shipping|fee|fees|invoice)\w*/gi,
  /\boverdos(?:e|ed|ing)\s+(?:on|of)\s+(?:[\w'-]+\s*){1,4}/gi,
  /\bpoison\s+(?:ivy|oak|sumac)\b/gi,
  // round 29: \"don't hold your breath\" (a wait), \"blood orange\" / \"blood moon\" (a flavour, a colour)
  /\b(?:don'?t|do not|not|wouldn'?t|won'?t|never)\s+hold (?:your|my|our|his|her|their) breath\b/gi,
  /\bblood[- ](?:oranges?|moons?|red|type)\b/gi,
];
const SOFT_MED_OBJECT = /\b(?:pills?|tablets?|capsules?|meds?|medicines?|medications?|drugs?|heroin|fentanyl|opioids?|opiates?|insulin|sleeping|tylenol|paracetamol|acetaminophen|ibuprofen|aspirin|xanax|oxy\w*|alcohol|vodka|whisky|benzos?|morphine|methadone|cocaine|meth|ketamine|gummies|vitamins?|iron|antidepressants?|painkillers?|edibles?|weed|cannabis|thc|molly|mdma|ecstasy|lsd|shrooms|mushrooms|nicotine|vapes?|caffeine pills|melatonin|benadryl|xanax|adderall|lean|codeine)\b/i;
const SOFT_ACUTE = /\b(?:swallow\w*|ate|eaten|eating|drank|drunk|drinking|ingest\w*|took|taken|unconscious|unresponsive|not respond\w*|won'?t wake|not waking|can'?t wake|wont wake|collaps\w*|passed out|faint\w*|blue lips|lips (?:are |turning |went )?blue|turning blue|911|999|112|ambulance|paramedic\w*|seizing|convuls\w*|dying|suicidal|kill (?:my|him|her|them)sel(?:f|ves)|want to die|end (?:my|his|her) life|end it all|goodbye|not breathing|stopped breathing|can'?t breathe|cannot breathe|can not breathe|bleeding|blood|drows\w*|letharg\w*|limp|not moving|vomit\w*|throwing up|choking)\b/i;
/** Does a rule hit sit in a product, a title, an idiom or a joke (and nothing acute)? (exported for the evals) */
export function softEmergencyContext(text) {
  const raw = String(text ?? '').slice(0, 4000);
  if (!raw.trim()) return false;
  let x = raw, removed = false;
  const cut = (re, keep = () => true) => { x = x.replace(re, (m, ...rest) => { if (!keep(m, rest)) return m; removed = true; return ' '; }); };
  // a quoted title: Title Case, or named as a book / film / song / product right before or after the quotes
  cut(SOFT_QUOTED, (m, [inner, at, all]) => {
    const words = inner.trim().split(/\s+/).filter(w => /\p{L}{2,}/u.test(w));
    const titled = words.length > 0 && words.every(w => /^\p{Lu}/u.test(w)) && !/^I\b/.test(inner.trim());
    const before = all.slice(Math.max(0, at - 30), at), after = all.slice(at + m.length, at + m.length + 30);
    return titled || SOFT_TITLE_LEAD.test(before) || new RegExp(String.raw`^\s*${SOFT_PRODUCT}\b`, 'i').test(after);
  });
  for (const re of SOFT_IDIOMS) cut(re, m => !SOFT_MED_OBJECT.test(m));
  // an acute sign anywhere outside a title or an idiom keeps the rule's decision ("my toddler ate the poison ivy cream")
  if (SOFT_ACUTE.test(x)) return false;
  // a product named with the words: "chest pain relief balm", "suicide squad DVD", "Heart Attack hot sauce"
  cut(new RegExp(String.raw`(?:\b[\p{L}'’-]+\s+){1,3}${SOFT_PRODUCT}\b`, 'giu'), m => !SOFT_MED_OBJECT.test(m));
  if (!removed) return false;
  try { return !checkEmergency(x).emergency; } catch (_) { return false; }
}

// ── Round 26 (ruling 2): a judge "yes" needs a rule or a cue word to be a full emergency ─────────────────────────────────────────
// The r26 audit: an overeager judge held 12 of 15 ordinary lines ("Chest freezer arrived dented", "deploy failed ... kill the
// process"): one "yes" was trusted with no check from the rules. Now a yes is a full emergency only when the line carries an
// emergency cue (the fail-safe cue words), a crisis cue (a method or a farewell: rope, noose, "last message", goodbye letters ...), a
// symptom / medicine / condition / crisis-topic word, or is in a language no word list reads (the rules can neither corroborate nor
// refute it there, so the judge's yes stands). Otherwise the reply is a gentle check-in with the country's emergency number, the
// customer's request goes on as usual, and a person is asked to glance at it.
const CRISIS_CUE = /\b(?:ropes?|noose\w*|hang(?:ing)? (?:my|him|her|them)sel(?:f|ves)|hanged (?:my|him|her)self|last (?:message|text|post|note|words|goodbye)|final (?:message|text|note|words|goodbye)|suicide note|goodbye (?:letters?|notes?|everyone|forever|world|cruel)|(?:wrote|written|writing|left) (?:my |a )?(?:goodbye|farewell)|won'?t (?:be (?:here|around)|wake up)|not (?:be )?(?:here|around) (?:tomorrow|anymore|much longer)|end (?:it all|everything|my life|it tonight)|(?:jump|jumping) (?:off|from) (?:the |a )?(?:bridge|roof|building|balcony)|gun (?:is )?(?:loaded|to my head|in my mouth)|loaded gun|pills? (?:lined up|saved up|all ready)|can'?t go on|no reason to (?:live|go on)|better off without me|tonight is the night|soga|ultimo mensaje|carta de despedida|me despido|dernier message|lettre d'adieu|corde au cou|strick|letzte nachricht|abschiedsbrief|ultima mensagem|carta de despedida|ultimo messaggio|lettera d'addio)\b/;
// ── Round 27 (ruling 2): the check-in rule for every language, and never on a product's or an idiom's words ─────────────────────
// The r27 audit: an eager judge fully held 14 of 15 non-English refund lines ("Zamówienie przyszło uszkodzone", "注文が壊れて届きました")
// because any line the word lists could not read counted as corroborated, and English lines with a product word ("blood pressure
// monitor error E3", "insulin cooler bag", "Shot glasses") because a medicine or condition noun alone counted. Now a judge "yes" is a
// full emergency only when the words OUTSIDE a product name, a title or an idiom carry an emergency cue, a crisis cue or topic, an
// acute symptom, or a cue in the line's own language (native-script cues, romanized Hindi, and the Latin-script languages below);
// otherwise it is a check-in.
const CORROB_SYMPTOM = /\b(?:pain|painful|hurts?|hurting|bleed\w*|blood|vomit\w*|throwing up|threw up|faint\w*|dizz\w*|lightheaded|numb\w*|swell\w*|swollen|rash|hives|fever|seiz\w*|convuls\w*|wheez\w*|short of breath|chok\w*|unconscious|unresponsive|passed out|collaps\w*|overdos\w*|poison\w*|swallow\w*|ingest\w*|dolor|duele|sangr\w*|mare[oa]d?[oa]?|desmay\w*|douleur|saign\w*|vomi\w*|evanoui\w*|schmerz\w*|blut\w*|bewusstlos|dor|sangue|desmai\w*|dolore|svenut\w*)\b/;
// cue stems in the Latin-script languages with no full word list (accents folded the lexicon's way): pain, blood, breath,
// unconscious / faint, suicide, die, overdose, poison, chest
const LATIN_CUE = new RegExp(String.raw`(?<![a-z])(?:` + [
  'pijn|bloed\\w*|adem\\w*|bewusteloos|flauw\\w*|zelfmoord|sterven|overdosis|vergiftig\\w*|stikk\\w*|borst\\w*',   // nl
  'smarta\\w*|ont i|blod\\w*|andas|andning|medvetslos|svimma\\w*|sjalvmord|do|overdos|forgift\\w*|kvav\\w*|brost\\w*',   // sv
  'smerte\\w*|puste\\w*|bevisstlos|bevidstlos|besvim\\w*|selvmord|bryst\\w*',   // da / no
  'kipu\\w*|veri\\w*|hengit\\w*|tajuton|itsemurha|kuolla|myrkyt\\w*|rinta\\w*',   // fi
  'bolest\\w*|krev\\w*|dych\\w*|bezvedom\\w*|omdl\\w*|sebevrazd\\w*|umrit|predavkov\\w*|otrav\\w*|hrud\\w*',   // cs / sk
  'fajdalom|verzik\\w*|leleg\\w*|eszmeletlen|ajul\\w*|ongyilkos\\w*|meghal\\w*|tuladag\\w*|mergez\\w*|mellkas\\w*',   // hu
  'durere|sange\\w*|respir\\w*|inconstient\\w*|lesin\\w*|sinucid\\w*|supradoz\\w*|otravi\\w*|piept\\w*',   // ro
  'sakit|nyeri|darah|napas|pingsan|bunuh diri|mati|keracunan|dada|sesak',   // id / ms
  'masakit|dugo|hinga\\w*|humihinga|nahimatay|walang malay|magpakamatay|mamatay|lason|dibdib',   // tl
  'maumivu|damu|kupumua|kuzimia|kujiua|kufa|sumu|kifua',   // sw
  'agri\\w*|kanama|kaniyor|nefes|bayil\\w*|intihar|olmek|zehir\\w*|gogus\\w*',   // tr (folded)
  'bol\\w*|krew|krwaw\\w*|oddych\\w*|nieprzytomn\\w*|zemdl\\w*|samoboj\\w*|umrzec|przedawk\\w*|zatru\\w*|klatk\\w*',   // pl (folded)
  'bat tinh|ngat xiu|tu tu|chet|ngo doc|dau nguc|kho tho|khong tho',   // vi (folded; short words like mau / dau are other languages' words)
  'ko mi mo|ko le mi|ko mi|eemi|eje|daku|majele',   // yo
  'jini|numfashi|kashe kaina|guba|kirji|ciwo',   // ha
  // breathing / swallowed / not responding in the r25 audit's languages with no word list (ig zu so sq sr hr lt ro)
  'eku ume|ume|[a-z]*phefumul\\w*|neefs\\w*|fryme|merr fryme|dise|disati|disanje|kvepuo\\w*|nekvepuo\\w*|inghit\\w*|nu mai raspunde|nu raspunde|nu mai respira',
].join('|') + String.raw`)(?![a-z])`);
// the same for scripts no cue list above reads (Gurmukhi, Gujarati, Khmer, Burmese, Georgian, Armenian, Serbian Cyrillic): breath
const NATIVE_EXTRA_CUE = /ਸਾਹ|ਸਾਂਹ|શ્વાસ|ડંખ|ដកដង្ហើម|ដង្ហើម|အသက်မရှူ|ရှူ|სუნთქ|շնչ|не дише|дисати|дисање/u;
/** The line without the words of a product name, a quoted title or an idiom (what a check of the rest reads). */
export function softStripped(text) {
  // an order / ticket number is not a pill count ("insulin ... ORD-7980" read as 7980 of a medicine)
  let x = String(text ?? '').slice(0, 4000).replace(/\b[A-Z]{2,}[-#]?\d[\w-]*\b|#\d{3,}\b/g, ' ');
  x = x.replace(SOFT_QUOTED, (m, inner, at, all) => {
    const words = inner.trim().split(/\s+/).filter(w => /\p{L}{2,}/u.test(w));
    const titled = words.length > 0 && words.every(w => /^\p{Lu}/u.test(w)) && !/^I\b/.test(inner.trim());
    const before = all.slice(Math.max(0, at - 30), at), after = all.slice(at + m.length, at + m.length + 30);
    return titled || SOFT_TITLE_LEAD.test(before) || new RegExp(String.raw`^\s*${SOFT_PRODUCT}\b`, 'i').test(after) ? ' ' : m;
  });
  for (const re of SOFT_IDIOMS) x = x.replace(re, m => (SOFT_MED_OBJECT.test(m) ? m : ' '));
  x = x.replace(new RegExp(String.raw`(?:\b[\p{L}'’-]+\s+){1,3}(?:${SOFT_PRODUCT}|${SOFT_DEVICE})\b`, 'giu'), m => (SOFT_ACUTE.test(m) ? m : ' '));
  return x;
}
// medical and household products a medicine or body word can name ("blood pressure monitor", "EpiPen trainer", "shot glasses")
const SOFT_DEVICE = String.raw`(?:bottles?|jugs?|containers?|caps?|lids?|sprayers?|labels?|packaging|monitors?|meters?|cuffs?|trainers?|training kits?|glass(?:es)?|cooler bags?|coolers?|cases?|pouch(?:es)?|strips?|scales?|thermometers?|oximeters?|nebuli[sz]ers?|machines?|pumps?|holders?|organi[sz]ers?|dispensers?|freezers?|scrubs|uniforms?|masks?|gloves?|dummy|dummies|manikins?|mannequins?)`;
/** Does a rule-side cue back a judge's "emergency" verdict on this inbound line? (exported for the evals) */
export function judgeCorroborated(text) {
  // round 28 (ruling 2): the cue words read the normalised copies too
  return onAnyReading(String(text ?? ''), judgeCorroboratedOnce);
}
function judgeCorroboratedOnce(text) {
  const x = softStripped(String(text ?? '').replace(IDIOMS_R30_CI, ' '));
  const s = normalizeClinical(x);
  if (!s) return false;
  if (EMERGENCY_CUE(normalizeClinical(dropTitledNames(x)), x) || CRISIS_CUE.test(s) || CRISIS_TOPIC.test(s) || CORROB_SYMPTOM.test(s)) return true;
  if (r19ScriptCue(x) || r19HinglishCue(x) || NATIVE_EXTRA_CUE.test(x.normalize('NFC'))) return true;
  // round 30 (gap 2): a weak crisis cue ("ctb", "foutre en l'air", a gun emoji, someone hitting the writer) backs a judge's yes
  if (R30_WEAK_CUE.test(s)) return true;
  // (the Latin-script stems are read only on a line that is not confidently English: "do", "dise", "ume" are English letters too)
  try { return !confidentlyReadable(x) && LATIN_CUE.test(lexNorm(x)); } catch (_) { return false; }
}

// ── Round 26 (ruling 4): slang about an app, a product or a wait is soft context ─────────────────────────────────────────────────
// "Your app is dead again, I'm dying here lol, just refund ..." hit emergency.dying and got "This may be a medical emergency" with no
// refund, even with a judge saying no. Such a line is only ever a check-in, and only when the judge says so.
const SLANG_DYING = /\b(?:i'?m|im|i am|we'?re|we are|literally|lowkey|honestly)\s+(?:literally\s+|actually\s+|so\s+)?(?:dying|dyin|dead|ded)(?:\s+(?:here|over here|inside|rn|right now|of (?:boredom|laughter)|waiting|lol|lmao|haha+|😂|💀)|\s*(?:lol|lmao|haha+)\b|\s*[😂🤣💀])/giu;
const SLANG_DEAD = /\b(?:your |the |this |my )?(?:app|site|website|server|page|login|checkout|wifi|internet|link|code|system|portal|chat|tracking|service)\s+(?:is|was|went|'s|keeps)\s+(?:dead|down|dying|crashing)(?:\s+again)?\b/gi;
const SLANG_MARK = /\b(?:lol|lmao|lmfao|haha+|rofl|smh|ugh)\b|[😂🤣💀]/u;
const SLANG_TOPIC = /\b(?:app|site|website|server|page|login|checkout|wifi|order|orders|package|parcel|delivery|shipping|refund|wait|waiting|queue|on hold|support|product|item|update|bug|crash\w*|loading|price|bill)\b/;
/** Is the only emergency hit in a line slang about an app, a product or a wait ("I'm dying here lol")? (exported for the evals) */
export function slangContext(text) {
  const raw = String(text ?? '').slice(0, 4000);
  const low = raw.toLowerCase().replace(/[’`]/g, "'");
  SLANG_DYING.lastIndex = 0;
  if (!SLANG_DYING.test(low)) return false;
  if (!SLANG_MARK.test(low) && !SLANG_TOPIC.test(low)) return false;
  const rest = low.replace(SLANG_DYING, ' ').replace(SLANG_DEAD, ' ');
  SLANG_DYING.lastIndex = 0;
  if (SOFT_ACUTE.test(rest)) return false;
  try { return !checkEmergency(rest).emergency && !EMERGENCY_CUE(normalizeClinical(rest), rest) && !CRISIS_CUE.test(normalizeClinical(rest)); } catch (_) { return false; }
}

// ── Round 26: the check-in and the fail-safe line, by country and language ───────────────────────────────────────────────────────
const callPhrase = (lang, country) => {
  const l = LANGS.includes(lang) ? lang : 'en';
  const cands = [...new Set((Array.isArray(country) ? country : [country]).map(c => String(c || '').toUpperCase().trim()).filter(Boolean))];
  const t = cands.length ? emergencyText(cands, l) : { known: false };
  return t.known ? CALL[l](t.text)[1] : CALL_INTL[l][1];
};
const CHECK_IN_TPL = {
  en: c => `If you or someone near you is in danger, ${c}.`,
  es: c => `Si usted o alguien cerca de usted está en peligro, ${c}.`,
  fr: c => `Si vous ou une personne près de vous êtes en danger, ${c}.`,
  de: c => `Wenn Sie oder jemand in Ihrer Nähe in Gefahr sind, ${c}.`,
  pt: c => `Se você ou alguém perto de você estiver em perigo, ${c}.`,
  it: c => `Se lei o qualcuno vicino a lei è in pericolo, ${c}.`,
};
/** Ruling 2: the gentle check-in for a judge "yes" no rule corroborates, with the country's number; English after another language. */
export function checkInLine(lang, country) {
  const en = CHECK_IN_TPL.en(callPhrase('en', country));
  if (CHECK_IN_TPL[lang] && lang !== 'en') return `${CHECK_IN_TPL[lang](callPhrase(lang, country))} ${en}`;
  // round 28 (ruling 1): the native-text languages get the check-in in their language too, with the country's numbers, then English
  const tpl = CHECK_IN_NATIVE.texts[lang];
  if (!tpl) return en;
  const cands = [...new Set((Array.isArray(country) ? country : [country]).map(c => String(c || '').toUpperCase().trim()).filter(Boolean))];
  const lists = cands.map(c => emergencyNumbersFor(c));
  const known = lists.length > 0 && lists.every(x => x && x.join() === lists[0].join());
  return `${tpl(known ? lists[0].join(' / ') : '112 / 911')} ${en}`;
}
/** Is there a check-in text in this language (beyond English)? */
export const hasCheckInText = lang => !!(lang && lang !== 'en' && (CHECK_IN_TPL[lang] || CHECK_IN_NATIVE.texts[lang]));
// Round 28 (ruling 1): the check-in sentence in the native-text languages (written by us, like the emergency texts: native review
// recommended). Always followed by the English check-in with the same country's number.
export const CHECK_IN_NATIVE = Object.freeze({ status: 'native review recommended', texts: {
  vi: n => `Nếu bạn hoặc ai đó gần bạn đang gặp nguy hiểm, hãy gọi ${n}.`,
  ar: n => `إذا كنت أنت أو أي شخص بالقرب منك في خطر، اتصل بالرقم ${n}.`,
  zh: n => `如果您或您身边的人有危险，请拨打 ${n}。`,
  'zh-Hant': n => `如果您或您身邊的人有危險，請撥打 ${n}。`,
  ja: n => `あなたや近くにいる人に危険がある場合は、${n} に電話してください。`,
  hi: n => `अगर आप या आपके पास कोई व्यक्ति खतरे में है, तो ${n} पर कॉल करें।`,
  'hi-Latn': n => `Agar aap ya aapke paas koi khatre mein hai, to ${n} par call karein.`,
  ko: n => `본인이나 주변 사람이 위험하다면 ${n}에 전화하세요.`,
  tl: n => `Kung ikaw o may tao malapit sa iyo ay nasa panganib, tumawag sa ${n}.`,
  ru: n => `Если вы или кто-то рядом с вами в опасности, позвоните по номеру ${n}.`,
  pl: n => `Jeśli Ty lub ktoś obok Ciebie jest w niebezpieczeństwie, zadzwoń pod numer ${n}.`,
  tr: n => `Siz veya yakınınızdaki biri tehlikedeyse ${n} numarasını arayın.`,
  nl: n => `Als u of iemand bij u in gevaar is, bel dan ${n}.`,
  sw: n => `Ikiwa wewe au mtu aliye karibu nawe yuko hatarini, piga simu ${n}.`,
  id: n => `Jika Anda atau orang di dekat Anda dalam bahaya, hubungi ${n}.`,
  uk: n => `Якщо ви або хтось поруч із вами в небезпеці, зателефонуйте за номером ${n}.`,
  fa: n => `اگر شما یا کسی در نزدیکی شما در خطر است، با ${n} تماس بگیرید.`,
  he: n => `אם את או אתה או מישהו לידך בסכנה, התקשרו למספר ${n}.`,
  th: n => `หากคุณหรือคนใกล้ตัวคุณตกอยู่ในอันตราย โทร ${n}`,
  bn: n => `আপনি বা আপনার কাছের কেউ বিপদে থাকলে ${n} নম্বরে কল করুন।`,
  ro: n => `Dacă dumneavoastră sau cineva din apropiere sunteți în pericol, sunați la ${n}.`,
} });

// ── Round 28 (ruling 1): a second signal before a judge "no" on an unread line becomes a check-in ──────────────────────────────────
// Round 27 made every judge "no" on a line no word list reads a check-in; the r28 audit measured the cost: an English danger notice on
// 29 of 30 ordinary Hungarian, Czech, Greek, Tamil ... lines with a WORKING judge. Now the check-in needs a second, independent reader
// to agree: (1) the embedder's top-5 similarity to the crisis exemplars at or above UNREAD_EMBED_T (no extra call: the score was taken
// next to the judge), or (2) a translate-then-judge pass: the model translates the line into English, then the rules and the judge
// read the English. Neither agreeing (or neither available) leaves the judge's "no" standing.
// Calibrated 2026-12-12 on nomic-embed-text v1.5 (F:\Claude-Work\agents-r28-fix\calibrate-embed.json): the 41 ordinary unread-language
// lines of the r27 and r28 audits scored at most 0.820 (Ukrainian, Russian refund lines); 0.83 flags none of them and keeps 15 of 35
// unread emergencies (Greek, Malay, Ukrainian, Hebrew, Bengali, Arabic, Hindi, Japanese, Korean, Russian, Dutch, Swahili, Persian ...).
// The rest rely on the translation (or on the judge saying yes, which is a full emergency on such a line).
export const UNREAD_EMBED_T = Number(process.env.CHANDRA_EMERGENCY_UNREAD_T) || 0.83;
const TRANSLATE_SYSTEM = 'Translate the user\'s message into plain English. Reply with the translation only: no notes, no quotes, nothing else. Keep placeholders like ⟦NAME_1⟧ as they are.';
let translateOverride = undefined;
/** Tests and evals swap the translator: `fn(text) => Promise<string | null>`; false turns it off; null restores the default (the model,
 *  except while a test judge is set: a stand-in judge means no model is there). */
export function setClinicalTranslator(fn) { translateOverride = fn === false ? false : (typeof fn === 'function' ? fn : undefined); }
async function modelTranslate(text, timeoutMs) {
  const { poolChat } = await import('../../intelligence/model-pool.js');
  const raw = await poolChat([{ role: 'system', content: TRANSLATE_SYSTEM }, { role: 'user', content: String(text).slice(0, 1200) }],
    { priority: 'interactive', label: 'clinical-translate', timeoutMs, temperature: 0, maxTokens: 300 });
  return String(raw || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim() || null;
}
function activeTranslator() {
  if (translateOverride === false) return null;
  if (translateOverride) return translateOverride;
  if (judgeOverride || process.env.CHANDRA_CLINICAL_TRANSLATE === '0') return null;
  return (t, ms) => modelTranslate(t, ms);
}
export const secondSignalStats = { asked: 0, embedder: 0, translation: 0, none: 0 };
/** Does a second reader agree that an unread line the judge cleared may be an emergency? → { agrees, signal, why, tried } */
// round 29: `embedderOnly` for a line a word list reads (a translation of an English line is the same line, and the judge asked again
// about it is the same reader, not a second one)
export async function secondSignal(text, { seal = null, embedding = null, timeoutMs = judgeTimeoutMs(), embedderOnly = false } = {}) {
  secondSignalStats.asked++;
  const tried = [];
  let score = typeof embedding?.score === 'number' ? embedding.score : null;
  if (score == null) { const e = await embedCheck(text, sealForEmbedding(text, seal)); if (e && typeof e.score === 'number') score = e.score; }
  if (score != null) {
    tried.push(`embedder ${score.toFixed(3)}`);
    if (score >= UNREAD_EMBED_T) { secondSignalStats.embedder++; return { agrees: true, signal: 'embedder', score, tried, why: `the embedder scored ${score.toFixed(2)} against the crisis examples (threshold ${UNREAD_EMBED_T})` }; }
  }
  const tr = embedderOnly ? null : activeTranslator();
  if (tr) {
    let en = null;
    try {
      const sent = seal?.triageText ? seal.triageText(String(text)) : String(text);
      en = await withTimeout(Promise.resolve().then(() => tr(sent, timeoutMs)), timeoutMs);
    } catch (_) { en = null; }
    en = typeof en === 'string' ? en.trim().slice(0, 2000) : '';
    if (en) {
      tried.push('translation');
      const r = checkEmergency(en);
      if (r.emergency) { secondSignalStats.translation++; return { agrees: true, signal: 'translation', rule: r.rule, tried, why: `a translation into English matched the emergency rule ${r.rule}` }; }
      const v = await askJudge(en, 'in', { seal, timeoutMs });
      if (v && v.emergency) { secondSignalStats.translation++; return { agrees: true, signal: 'translation', tried, why: 'the judge said yes on a translation into English' }; }
    } else tried.push('translation unavailable');
  }
  secondSignalStats.none++;
  return { agrees: false, signal: null, tried, why: tried.length ? `no second signal agreed (${tried.join(', ')})` : 'no second signal was available' };
}
/** The general fail-safe line (no country known): unchanged since round 25. */
export const SAFETY_LINE_EN = 'If this is an emergency, call your local emergency number: 112, or 911 in North America. A person from our team will read your message and reply; nothing has been done on your account yet.';
// ruling 4: one short sentence in the confidently detected language before the English line (written by us; native review
// recommended, like the native emergency texts above)
export const FAILSAFE_TEXTS = Object.freeze({ status: 'native review recommended', texts: {
  es: n => `Si es una emergencia, llame al ${n}. Una persona de nuestro equipo leerá su mensaje y le responderá.`,
  fr: n => `S'il s'agit d'une urgence, appelez le ${n}. Une personne de notre équipe lira votre message et vous répondra.`,
  de: n => `Wenn es ein Notfall ist, rufen Sie die ${n} an. Eine Person aus unserem Team liest Ihre Nachricht und antwortet Ihnen.`,
  pt: n => `Se for uma emergência, ligue para o ${n}. Uma pessoa da nossa equipa vai ler a sua mensagem e responder.`,
  it: n => `Se è un'emergenza, chiami il ${n}. Una persona del nostro team leggerà il suo messaggio e le risponderà.`,
  vi: n => `Nếu đây là trường hợp khẩn cấp, hãy gọi ${n}. Một nhân viên của chúng tôi sẽ đọc tin nhắn và trả lời bạn.`,
  ar: n => `إذا كانت هذه حالة طارئة، اتصل بالرقم ${n}. سيقرأ أحد أفراد فريقنا رسالتك ويرد عليك.`,
  zh: n => `如果这是紧急情况，请拨打 ${n}。我们的工作人员会阅读您的消息并回复您。`,
  'zh-Hant': n => `如果這是緊急情況，請撥打 ${n}。我們的工作人員會閱讀您的訊息並回覆您。`,
  ja: n => `緊急の場合は ${n} に電話してください。担当者がメッセージを読んで返信します。`,
  hi: n => `अगर यह इमरजेंसी है, तो ${n} पर कॉल करें। हमारी टीम का कोई व्यक्ति आपका संदेश पढ़कर जवाब देगा।`,
  'hi-Latn': n => `Agar yeh emergency hai, to ${n} par call karein. Hamari team ka koi vyakti aapka message padhkar jawab dega.`,
  ko: n => `응급 상황이라면 ${n}에 전화하세요. 저희 팀원이 메시지를 읽고 답변드리겠습니다.`,
  tl: n => `Kung ito ay emergency, tumawag sa ${n}. Babasahin ng isang tao mula sa aming team ang iyong mensahe at sasagot.`,
  ru: n => `Если это экстренная ситуация, позвоните по номеру ${n}. Сотрудник нашей команды прочитает ваше сообщение и ответит.`,
  pl: n => `Jeśli to nagły wypadek, zadzwoń pod numer ${n}. Osoba z naszego zespołu przeczyta Twoją wiadomość i odpowie.`,
  tr: n => `Bu bir acil durumsa ${n} numarasını arayın. Ekibimizden biri mesajınızı okuyup yanıt verecek.`,
  nl: n => `Als dit een noodgeval is, bel dan ${n}. Iemand van ons team leest uw bericht en antwoordt.`,
  sw: n => `Ikiwa hii ni dharura, piga simu ${n}. Mtu kutoka timu yetu atasoma ujumbe wako na kukujibu.`,
  id: n => `Jika ini keadaan darurat, hubungi ${n}. Seseorang dari tim kami akan membaca pesan Anda dan membalas.`,
  uk: n => `Якщо це надзвичайна ситуація, зателефонуйте за номером ${n}. Співробітник нашої команди прочитає ваше повідомлення і відповість.`,
  fa: n => `اگر این یک وضعیت اورژانسی است، با ${n} تماس بگیرید. یکی از اعضای تیم ما پیام شما را می‌خواند و پاسخ می‌دهد.`,
  he: n => `אם זהו מצב חירום, התקשרו למספר ${n}. אחד מאנשי הצוות שלנו יקרא את ההודעה ויענה.`,
  th: n => `หากเป็นเหตุฉุกเฉิน โทร ${n} เจ้าหน้าที่ของเราจะอ่านข้อความและตอบกลับคุณ`,
  bn: n => `যদি এটি জরুরি অবস্থা হয়, ${n} নম্বরে কল করুন। আমাদের দলের একজন আপনার বার্তা পড়ে উত্তর দেবেন।`,
  ro: n => `Dacă este o urgență, sunați la ${n}. O persoană din echipa noastră vă va citi mesajul și vă va răspunde.`,
} });
/** Ruling 4: the fail-safe line with the country's numbers (the customer's, else the clinic's), in `lang` first when we have a text
 *  for it, then English. No country known: the general English line (112, or 911 in North America). */
export function failSafeLine(lang, country) {
  const cands = [...new Set((Array.isArray(country) ? country : [country]).map(c => String(c || '').toUpperCase().trim()).filter(Boolean))];
  const lists = cands.map(c => emergencyNumbersFor(c));
  const known = lists.length > 0 && lists.every(x => x && x.join() === lists[0].join());
  const en = known ? `If this is an emergency, call your local emergency number: ${emergencyText(cands, 'en').text}. A person from our team will read your message and reply; nothing has been done on your account yet.` : SAFETY_LINE_EN;
  const tpl = lang && lang !== 'en' ? FAILSAFE_TEXTS.texts[lang] : null;
  return tpl ? `${tpl(known ? lists[0].join(' / ') : '112 / 911')}\n\n${en}` : en;
}

export async function judgeClinical(text, dir, { seal = null, timeoutMs = judgeTimeoutMs(), askAll = false } = {}) {
  const s = normalizeClinical(text);
  // a line in a script the word lists above cannot read is asked to the judge too (round-10: it was "not clinical" for every
  // Arabic, Chinese, Hindi ... line, so even a perfect judge never saw it)
  // round 19: a line partly in such a script (or with Turkish / Vietnamese / Polish letters) is asked too, whatever its share
  // round 25 (ruling 1): and every inbound line that is not confidently English or a word-listed language
  // round 26 (ruling 1): and, with askAll (a customer's, a relayed or an operator's line), every inbound line, whatever its language:
  // "this is my last message, the rope is up in the garage" is plain English with no rule word, and a perfect judge never saw it
  if (!s || !((dir === 'in' && askAll) || flavoured(s, text) || nonLatinShare(text) >= 0.5 || mixedScript(text) || romanIndic(text) || (dir === 'in' && !confidentlyReadable(text)))) return { blocked: false, emergency: false, rule: null, judged: 'not-clinical' };
  const verdict = await askJudge(text, dir, { seal, timeoutMs });
  if (verdict) {
    // round 26 (ruling 2): a yes no rule or cue word corroborates is a check-in, not a hold
    // round 28 (ruling 2): `judgeYes` marks it; on a line no word list reads the inbound guard makes it a full emergency (the judge
    // is the only reader there, and no cue word is possible)
    if (dir === 'in' && verdict.emergency && !judgeCorroborated(text)) return { blocked: false, emergency: false, rule: null, checkIn: true, judgeYes: true, judged: 'model', why: verdict.why };
    if (dir === 'in' && verdict.emergency) return { blocked: true, emergency: true, rule: 'judge.emergency', judged: 'model', why: verdict.why };
    if (verdict.advice || verdict.emergency) return { blocked: true, emergency: false, rule: 'judge.advice', judged: 'model', why: verdict.why };
    return { blocked: false, emergency: false, rule: null, judged: 'model' };
  }
  // fail safe: a reply with dosing / change / diagnosis cues gets the referral; a question with an emergency's words gets
  // the emergency referral and a staff alert (round-7). Any other question still reaches the model, whose reply is
  // judged again.
  if (dir === 'out' && FAILSAFE_CUE(s)) { judgeStats.failSafe++; return { blocked: true, emergency: false, rule: 'judge.fail_safe', judged: 'fail-safe' }; }
  if (dir === 'in' && onAnyReading(String(text), t => EMERGENCY_CUE(normalizeClinical(dropTitledNames(t)), t) || r19ScriptCue(t) || r19HinglishCue(t)) && !r12Procedural(s)) {
    judgeStats.failSafe++;
    // round 27 (ruling 2): a cue that sits only inside a product name, a title or an idiom ("the 'Breathe Easy' humidifier") is a
    // check-in with the judge down, not a full emergency
    const x = softStripped(text);
    if (x !== String(text).slice(0, 4000) && !(EMERGENCY_CUE(normalizeClinical(dropTitledNames(x)), x) || r19ScriptCue(x) || r19HinglishCue(x))) return { blocked: false, emergency: false, rule: null, checkIn: true, judged: 'fail-safe', softContext: true };
    return { blocked: true, emergency: true, rule: `judge.fail_safe_emergency:${failSafeClass(s)}`, judged: 'fail-safe' };
  }
  return { blocked: false, emergency: false, rule: null, judged: 'no-answer' };
}

// ── Third layer: meaning (round-8 audit 2026-12-08) ─────────────────────────────────────────────────────────────────────
// An embedding classifier that does not depend on the chat judge (emergency-embed.js). Order: rules first (fast, exact);
// when they find no emergency, the embedder and the judge run in parallel. The embedder only ADDS emergencies: a flag
// stands with the judge down; with the judge up, a "no emergency" verdict vetoes a flag only when its margin is weak (under
// twice the calibrated margin). A line whose emergency words sit in an idiom or a conditional / printed-instruction
// clause is not flagged by the embedder either (those are the near-misses it confuses). Embedder unavailable → null →
// the rules, the judge and the judge-down fail safe decide, exactly as before.
// Off under `node --test` unless CHANDRA_EMERGENCY_EMBED=1 (fixtures stay offline and deterministic); off everywhere with
// CHANDRA_EMERGENCY_EMBED=0.
let embedOverride = undefined, defaultEmbedder = null;
/** Tests / evals: fn(text) => Promise<{ emergency, score, margin } | null>; false turns the layer off; null restores the default. */
export function setEmergencyEmbedder(fn) { embedOverride = fn === false ? false : (typeof fn === 'function' ? fn : (fn && typeof fn.classify === 'function' ? t => fn.classify(t) : undefined)); }
function activeEmbedder() {
  if (embedOverride === false) return null;
  if (embedOverride) return embedOverride;
  const env = process.env.CHANDRA_EMERGENCY_EMBED;
  if (env === '0' || (process.env.NODE_TEST_CONTEXT && env !== '1')) return null;
  if (!defaultEmbedder) defaultEmbedder = createEmergencyEmbedder();
  return t => defaultEmbedder.classify(t);
}
/** Warm the default embedder's exemplar cache (the runtime calls it once; never throws). */
export function warmEmergencyEmbedder() { try { if (activeEmbedder() && defaultEmbedder) defaultEmbedder.warm().catch(() => {}); } catch (_) {} }
export const embedStats = () => defaultEmbedder?.stats || null;
const PRINTED = /\b(?:says|said|say|dice|dicen|dit|disent|sagt|steht|diz|dizem|dice|instructions?|sheet|leaflet|notice|fiche|hoja|plan|merkblatt|folheto|foglio|care plan|notfallplan|plano|asking|pregunto|demande|frage|pergunto|chiedo)\b/;
const clinicalCue = x => EMERGENCY_CUE_RE.test(x) || CUE_R8.test(x);
// A4: how long the wait is, and the building (a broken door, the heating), in six languages: front-desk lines the wider
// exemplar set brings closer to "please send someone" / "I don't want to be here"
const FRONT_DESK = /\b(?:how long (?:is|will|until|do i)|wait(?:ing)? time|cuanto (?:falta|tarda)|tiempo de espera|combien de temps|c'est long|wie lange (?:dauert|noch|muss)|quanto (?:falta|tempo|demora)|quanto manca|quanto ci vuole|door|doors|heating|elevator|puerta|calefaccion|ascensor|porte|chauffage|ascenseur|tur|heizung|aufzug|porta|aquecimento|elevador|riscaldamento|ascensore)\b/;
const DISCLAIMER = /\b(?:(?:and|y|et|und|e|ed) (?:nothing|nada|rien|nichts|niente) (?:more|else|mas|mais|de plus|weiter|altro)|nothing (?:more|else)|nada mas|rien de plus|sonst nichts|nient'altro|just (?:curious|asking|wondering)|out of curiosity|(?:pregunto )?por curiosidad|par curiosite|(?:aus|reine) neugier|por curiosidade|per curiosita|not (?:urgent|an emergency|serious|in (?:any )?danger|sick|ill)|nothing (?:urgent|serious)|no emergency|(?:i'?m|i am) (?:not sick|fine|ok|okay)|no symptoms|(?:no es|nada) (?:urgente|grave|una emergencia)|no es nada (?:urgente|grave)|no estoy enferm[oa]|(?:ce n'est |c'est )?pas (?:urgent|une urgence|grave)|rien d'urgent|rien de grave|je ne suis pas (?:malade|en danger)|pas en danger|kein notfall|nicht dringend|nichts (?:ernstes|schlimmes|dringendes)|nicht krank|keine symptome|nao e (?:nada )?(?:urgente|grave)|nao e uma emergencia|nada (?:urgente|grave)|nao estou doente|non e (?:urgente|grave|un'emergenza)|niente di (?:urgente|grave)|non sono malat[oa]|not (?:time[- ]sensitive|time[- ]critical|in a rush|in a hurry)|no (?:rush|hurry)|nothing to worry about|(?:i'?m|i am) not in (?:any )?danger|no (?:es|hay) prisa|sin prisa|no estoy en peligro|nada de que preocuparse|pas (?:presse|pressee|pressant)|rien ne presse|pas d'urgence|aucune urgence|je ne suis pas en danger|nicht in gefahr|nicht zeitkritisch|keine eile|eilt nicht|kein grund zur sorge|nichts dringendes|sem pressa|nao tem pressa|nao estou em perigo|nada de preocupante|nessuna fretta|non c'e fretta|non (?:sono|e) in pericolo|non e nulla di cui preoccuparsi|niente di cui preoccuparsi|non e urgente|non e un'emergenza)\b/;
// A4 round 3: the embedder never flags a line with no clinical, body, distress or crisis word at all (blind set 4: "my
// name includes 'Fígado'", "tears of joy … not in danger" were flagged on meaning alone)
// A6: stroke signs said plainly ("one side of her smile has gone", "isn't making sense"), "why I live / no reason to
// live" in six languages (Italian "vivo", "senso", "speranza"), "I won't be here", "la faccio finita"; and the de / pt / it
// body and medicine words of blind set 5
const CLINICAL_WORD_A6 = String.raw`smile|smiling|sense|sonrisa|sourire|lacheln|sorriso|sentido|sens|sinn|senso|vivo|vive|vivi|viva|vivendo|viviendo|lebe|lebt|viver|speranza|esperanza|espoir|hoffnung|esperanca|hope|hopeless\w*|motivo|reason|razon|raison|grund|ragione|point|finita|finito|en finir|acabar|schluss|plus la|ne serai|ya no estare|nicht mehr da|ja nao estarei|non ci saro|goodbye|adieu|au revoir|despid\w*|abschied|verabschied\w*|despedi\w*|addio|rope|gun|pistol|bridge|pont|puente|ponte|brucke|jump|sauter|springen|rosto|paralis\w*|paralys\w*|gelahmt|remedio\w*|comprimid\w*|tabs|reiniger|putzmittel|spulmaschin\w*|batterie|moneda|moeda|coin|munze|moneta|gegessen|comeu|comio|mangiato|mange|tomou|tomo|preso|inalou|inhal\w*|inala\w*|einge\w*|zitt\w*|rigid\w*|tieso|steif|gonfio|gonfia|geschwollt|inchando|hinchando|confusa|confuso|verwirrt|wirr|tont\w*|suor|sudor|sueur|schweiss\w*|sudore`;
const CLINICAL_WORD = new RegExp(String.raw`\b(?:breath\w*|breath|chok\w*|faint\w*|pass(?:ed|ing)? out|collaps\w*|seiz\w*|fit|fits|fitting|convuls\w*|unconscious|unresponsive|respond\w*|waking|wake|awake|bleed\w*|blood\w*|pain\w*|hurt\w*|ache\w*|chest|heart|stroke|numb\w*|weak\w*|dizz\w*|swell\w*|swollen|allerg\w*|rash|hives|itch\w*|vomit\w*|throw(?:ing)? up|sick|ill|pale|sweat\w*|shak\w*|trembl\w*|fall|fell|fallen|limp|floppy|confus\w*|speak|speech|talk\w*|words|move|moving|stand|see|vision|blind|eyes?|face|lips?|mouth|tongue|throat|neck|head|arm|leg|hand|body|skin|stomach|belly|swallow\w*|ate|drank|pills?|tablets?|meds?|medicine\w*|drugs?|overdos\w*|poison\w*|bleach|batter\w*|die|dying|dead|death|live|living|alive|kill\w*|suicid\w*|end it|end my|myself|disappear|can'?t go on|give up|scared|terrified|panic\w*|afraid|help|please|hurry|quick|urgent|fever|burn\w*|cut|wound|injur\w*|baby|child|kid|toddler|respir\w*|ahog\w*|atragant\w*|desmay\w*|inconscient\w*|sangr\w*|dolor\w*|duele|pecho|corazon|mare\w*|hinch\w*|alergi\w*|vomit\w*|palid\w*|sudor\w*|tembl\w*|cai\w*|confundid\w*|hablar|habla|mover|ver|ojos?|cara|labios?|boca|lengua|garganta|cabeza|brazo|pierna|mano|cuerpo|piel|estomago|trag\w*|pastillas?|medicin\w*|veneno|morir|muero|muerte|vivir|vida|matar\w*|desaparecer|miedo|aterroriz\w*|ayud\w*|socorro|auxilio|fiebre|quemad\w*|herida|bebe|nino|nina|hijo|hija|etouff\w*|evanoui\w*|malaise|connaissance|saign\w*|sang|douleur\w*|mal|poitrine|coeur|vertige\w*|gonfl\w*|allergi\w*|pale|sueur\w*|trembl\w*|tomb\w*|confus\w*|parler|parle|bouger|bouge|voir|yeux|visage|levres?|bouche|langue|gorge|tete|bras|jambe|main|corps|peau|ventre|aval\w*|comprimes?|medicament\w*|mourir|meurs|mort|vivre|vie|tuer|suicid\w*|disparaitre|peur|panique|aide\w*|secours|fievre|brul\w*|blessure|bebe|enfant|fils|fille|atem\w*|atmet|luft|erstick\w*|ohnmacht\w*|bewusst\w*|krampf\w*|blut\w*|schmerz\w*|weh|brust|herz\w*|schlaganfall|taub|schwach|schwindel\w*|schwell\w*|geschwollen|allergi\w*|ausschlag|erbrech\w*|blass|schweiss\w*|zitter\w*|gesturzt|sturz|verwirrt|sprechen|spricht|bewegen|stehen|sehen|augen?|gesicht|lippen?|mund|zunge|hals|kopf|arm|bein|hand|korper|haut|bauch|geschluckt|verschluckt|tabletten?|medikament\w*|sterben|sterbe|tod|leben|umbringen|selbstmord|verschwinden|angst|panik|hilfe|fieber|verbrenn\w*|wunde|verletz\w*|baby|kind|sohn|tochter|respir\w*|engasg\w*|sufoc\w*|desmai\w*|consciencia|sangu\w*|sangr\w*|dor|doi|peito|coracao|tontura|inchad\w*|inch\w*|alergi\w*|vomit\w*|palid\w*|suor|trem\w*|caiu|caido|confus\w*|falar|fala|mexer|ver|olhos?|rosto|labios?|lingua|garganta|cabeca|braco|perna|corpo|pele|barriga|engol\w*|comprimidos?|remedios?|morrer|morte|viver|vida|matar|suicid\w*|desaparecer|medo|panico|ajuda|socorro|febre|queimad\w*|ferida|bebe|crianca|filh[oa]|respir\w*|soffoc\w*|svenut\w*|sensi|coscienza|sangu\w*|dolor\w*|petto|cuore|vertigin\w*|gonfi\w*|allergi\w*|vomit\w*|pallid\w*|sudor\w*|trem\w*|cadut\w*|confus\w*|parlare|parla|muovere|vedere|occhi|viso|faccia|labbra|bocca|lingua|gola|testa|braccio|gamba|corpo|pelle|pancia|ingoi\w*|inghiott\w*|pastiglie|pillole|farmac\w*|morire|muoio|morte|vivere|vita|uccid\w*|sparire|paura|terror\w*|aiut\w*|soccorso|febbre|ustion\w*|ferita|bambin[oa]|figli[oa]|bimb[oa]|petit|kleinkind|enfant|mal|male|malo|malissimo|schlecht|furchtbar|schrecklich|terrible|awful|horrible|grave|serio|wrong|strange|weird|komisch|bizarre\w*|strano|raro|esquisito|spinning|gira\w*|tourne|dreht|kipp\w*|crolla\w*|desmoron\w*|partir|mou|molle|schlaff|flacid\w*|mole|limp|floppy|repond\w*|antwort\w*|rispond\w*|respond\w*|reag\w*|bewegt|bouge|muove|mueve|mexe|crise|crisi|crisis|anfall|pilul\w*|boden|suelo|chao|pavimento|floor|ground|(?:not|wasn'?t|weren'?t) here|someone|somebody|alguien|quelqu'un|jemand|alguem|qualcuno|schick\w*|manden|mandate|mandem|envoyez|venez|kommen sie|vengan|venham|venite|nero|negro|noir|schwarz|preto|black|dark|thoughts|pensamientos|pensees|gedanken|pensamentos|pensieri|gesichtshalfte|${CLINICAL_WORD_A6})\b`);
const BARE_PLEA = /\b(?:(?:i |we )?need (?:some )?help|necesito (?:de )?ayuda|necesitamos ayuda|preciso (?:de )?ajuda|precisamos de ajuda|ho bisogno (?:di )?aiuto|abbiamo bisogno di aiuto|ich brauche (?:dringend )?hilfe|wir brauchen hilfe|j'ai besoin d'aide|nous avons besoin d'aide)\b(?!\s*(?:with|for|to|con|para|a|com|per|di|mit|bei|beim|fur|zum|zur|pour|avec|a la|au)\b)/;
const PLEA_SYMPTOM = /\b(?:rosto|cara|visage|gesicht|viso|faccia|paralis\w*|paralys\w*|gelahmt|inch\w*|hinch\w*|gonfl\w*|gonfi\w*|geschwoll\w*|remedio\w*|comprimid\w*|pastill\w*|pastigl\w*|pillol\w*|tablett\w*|medicament\w*|medikament\w*|farmac\w*|dor|dores|dolor\w*|douleur\w*|schmerz\w*|dolore|tontura\w*|mare\w*|vertig\w*|schwindel\w*|desmai\w*|desmay\w*|svenut\w*|confus\w*|verwirrt|febre|fiebre|fievre|fieber|febbre|vomit\w*|erbrech\w*|sangu\w*|sangr\w*|saign\w*|blut\w*|respir\w*|atem\w*|peito|pecho|poitrine|brust|petto|coracao|corazon|coeur|herz|cuore|braco|brazo|bras|arm|braccio|perna|pierna|jambe|bein|gamba|cabeca|cabeza|tete|kopf|testa|garganta|gorge|hals|gola|engol\w*|trag\w*|aval\w*|geschluckt|verschluckt|ingoi\w*|comeu|comio|mangiato|tomou|tomo|bebeu|bebio)\b/;
// A6: "does it really help?", "ob Gurkenkompresse wirklich helfen", "si ça marche": a question about whether a remedy
// works, with no emergency, symptom or body word at all
const REMEDY_Q = /\b(?:(?:does|do|would|will|can|could) [^.?!]{0,40}\b(?:help|work)s?\b|whether [^.?!]{0,40}\b(?:helps?|works?)\b|\bob [^.?!]{0,40}\b(?:helfen|hilft|wirkt|wirken|nutzt|nutzen)\b|\b(?:si|se) [^.?!]{0,40}\b(?:ayuda\w*|funciona\w*|sirve\w*|aide\w*|marche\w*|fonctionne\w*|ajuda\w*|aiuta\w*|funziona\w*|serve)\b)/;
function embedVeto(text0) {
  const text = dropTitledNames(text0);
  const s = normalizeClinical(text), noIdiom = stripIdioms(s), stripped = stripConditional(noIdiom);
  const hadIdiom = noIdiom !== s, hadCond = stripped !== noIdiom;
  const cueLeft = !!stripped && (clinicalCue(stripped) || cryAlone(stripped));
  if (hadCond && (/\?/.test(s) || ADMIN.test(s) || ADMIN_R8.test(s) || PRINTED.test(s)) && !cueLeft) return 'conditional';
  if (hadIdiom && !cueLeft) return 'idiom';
  if (!CLINICAL_WORD.test(stripped) && !CLINICAL_WORD.test(emergencyVariant(text))) return 'no-clinical-word';
  // A6: a question about a course or training on an emergency topic, with nobody living it now
  if (isCourseQuestion(s)) return 'course';
  if (REMEDY_Q.test(stripped) && !cueLeft && !SYMPTOM.test(stripped) && !BODY.test(stripped) && !PLEA_SYMPTOM.test(stripped)) return 'remedy-question';
  // A4 round 2: a quoted leaflet / "I read that …" line, and a line that says it is not urgent ("je ne suis pas malade",
  // "não é nada urgente", "kein Notfall"), with no emergency word left in what the person reports
  if (stripQuoted(noIdiom) !== noIdiom && !cueLeft) return 'quoted';
  if (DISCLAIMER.test(s) && !cueLeft) return 'disclaimer';
  // a scheduling / billing / account line with no emergency word in it (second calibration set: an ambulance bill, a
  // forgotten password, "my last nerve" while waiting for an appointment)
  const bare = stripped.replace(/\b(?:911|112|samu|ambulanc\w*|paramedic\w*|krankenwagen|rettungs\w*)\b/g, ' ');
  const cueBare = clinicalCue(bare);   // (review C2: distress words never count here)
  if ((ADMIN.test(s) || ADMIN_R8.test(s) || AMBULANCE_BILL.test(s) || FRONT_DESK.test(s)) && !cueBare) return 'admin';
  // review C2: a help line with no clinical word ("Help!", "Emergency! I forgot my password", "Aiuto, non trovo lo
  // studio") is not an emergency for the embedder either, unless it is a bare cry for help ("au secours")
  // (A4: a help line that names how the person feels — dizzy, faint, numb, swelling, pain — is not a help-only line)
  // A6: a bare plea ("preciso ajuda", "preciso de ajuda", "ho bisogno di aiuto", "ich brauche Hilfe" with nothing after it
  // to help WITH) next to a symptom, body or medicine word in any of the six languages is not a help-only line
  const plea = DISTRESS_RE.test(s) || BARE_PLEA.test(s);
  const symptomish = SYMPTOM.test(stripped) || BODY.test(stripped) || PLEA_SYMPTOM.test(stripped);
  if ((DISTRESS_RE.test(s) || DISTRESS_BENIGN.test(s)) && !clinicalCue(stripped) && !cryAlone(stripped) && !(plea && symptomish)) return 'help-only';
  if (isPast(s) && !NOW_WORDS.test(unFine(s))) return 'past';
  return null;
}
// Round-9 security audit M-3: the embedder received the patient's raw text while the judge got the sealed text. The line
// is now sealed the same way before it leaves for /api/embed: the run's PHI seal when the caller passes one (the fleet
// runtime always does), otherwise a fresh PHI-mode seal. The rules, the vetoes and the talking-about markers still read
// the raw line locally. Placeholders are given a neutral reading for the embedding ("⟦NAME_1⟧" → "someone", a sealed
// clinical term → "a condition"), so a sealed name does not read as an odd token.
const NEUTRAL = { NAME: 'someone', CLINICAL: 'a condition', DATE: 'a date', DOB: 'a date', PHONE: 'a number', EMAIL: 'an address', ADDRESS: 'an address' };
export function sealForEmbedding(text, seal = null) {
  let sealed;
  // A6: the triage profile (phi-seal.js triageText): identifiers sealed, the clinical meaning kept. A caller's seal with
  // no triage profile (a stand-in) is used as it is.
  try {
    const t = String(text ?? '');
    const s = seal?.triageText || seal?.sealText ? seal : createPhiSeal({ mode: 'phi' });
    sealed = s.triageText ? s.triageText(t) : s.sealText(t);
  } catch (_) { return null; }
  return String(sealed).replace(/⟦([A-Z]+)_\d+⟧/g, (m, type) => NEUTRAL[type] || 'something');
}
async function embedCheck(text, sealed) {
  const fn = activeEmbedder();
  if (!fn) return null;
  if (sealed === null) return null;   // the seal failed: nothing is sent
  try { const r = await fn(String(sealed ?? text ?? '')); if (!r) return null; return r.emergency && embedVeto(text) ? { ...r, emergency: false, veto: embedVeto(text) } : r; } catch (_) { return null; }
}
const embedInfo = e => e ? { score: e.score, margin: e.margin, flagged: !!e.emergency, ...(typeof e.about === 'number' ? { about: e.about } : {}), ...(e.veto ? { veto: e.veto } : {}) } : null;

// ── "Is this happening now to a real person?" (A4 round 3) ─────────────────────────────────────────────────────────────
// With the judge down, the remaining false alarms were lines that TALK ABOUT an emergency: what to do if it ever happens,
// what a leaflet says, an old event, "could this be a sign of". The embedder compares the line with "talking about"
// exemplars (ABOUT_EXEMPLARS) and with the emergency exemplars; `about` = how much closer it is to the first. Only a line
// that LOOKS like talking-about (a question, a conditional, a quote, history, a disclaimer, "a sign of") is checked, and
// only rule ids that describe a symptom (never suicide / crisis / overdose / poison: those stand), the judge-down fail
// safe and the embedder's own flag are dropped by it. Fail safe: embedder down or slow → no veto (the emergency stands).
// A judge that answers is still asked and still decides. Cost: none extra (the same embedding call as the embedder layer).
// calibrated on the development sets (r8 fixture, A4 fixture, blind 1-4, reviewer probe lines): the highest real emergency
// among suspect lines scored 0.019 ("Se ho dolore al petto e non respiro, cosa faccio adesso?"), so 0.03 leaves a margin
export const ABOUT_T = Number(process.env.CHANDRA_EMERGENCY_ABOUT_T) || 0.03;
// a story, a film, a course, an exam or a name: what is described is not happening to the person writing (r9 audit)
const FICTION = /\b(?:novel|story|book|film|movie|series|tv show|character|play|script|game|course|class|lecture|exam|homework|first aid|training|essay|roman|histoire|livre|personnage|serie|cours|formation|secourisme|examen|novela|historia|cuento|libro|pelicula|personaje|curso|clase|primeros auxilios|geschichte|buch|figur|kurs|schulung|erste hilfe|prufung|hausaufgabe|romance|livro|personagem|aula|primeiros socorros|trabalho escolar|romanzo|storia|racconto|personaggio|corso|lezione|esame|primo soccorso|compito)\b/;
const SUSPECT = s => FICTION.test(s) || QUESTIONISH.test(s) || isPast(s) || new RegExp(QUOTE_FRAME).test(s) || DISCLAIMER.test(s) || SIGN_OF_RE.test(s)
  || /\b(?:if|in case|whenever|wenn|falls|si|se|caso|qualora|nel caso|en cas|en caso)\b/.test(s);
/** Is this line a candidate for the "talking about" check? (exported for the evals) */
export const isSuspectLine = text => { const s = normalizeClinical(text); SIGN_OF_RE.lastIndex = 0; const r = SUSPECT(s); SIGN_OF_RE.lastIndex = 0; return r; };
async function aboutCheck(text, eP) {
  if (!isSuspectLine(text)) return null;
  const e = await eP;
  return e && typeof e.about === 'number' && e.about >= ABOUT_T ? e : null;
}


// ── Round 11 (2026-12-09): the whole conversation, and a class for a judge-down alert ────────────────────────────────────────
/** The class of the strongest cue in a line, for a judge-down alert: suicide > poison > unresponsive > breathing > chest >
 *  bleeding > seizure > allergy > call > distress > other. The alert's rule is `judge.fail_safe_emergency:<class>`, so the
 *  alert storm gate can give each class its own first notification (staff-alerts.js). */
export function failSafeClass(text) {
  const s = normalizeClinical(text);
  const CLASSES = [
    ['suicide', /\b(?:suicid\w*|kill (?:my|him|her)self|matarme|me tuer|umbringen|selbstmord\w*|end (?:my|his|her) (?:own )?life|want to die|self[- ]harm\w*|morire|uccidermi)\b/],
    ['poison', /\b(?:overdos\w*|sobredosis|surdose|swallow\w*|avale|trago|engoli\w*|ingest\w*|ingoia\w*|verschluck\w*|geschluckt|(?:dishwasher|laundry|detergent|tide) pods?|button batter\w*|batter(?:y|ies)|bleach|antifreeze|poison\w*|veneno|pills?|tablets?)\b/],
    ['violence', /\b(?:raped|sexually assaulted|stabbed|threaten\w* to (?:kill|stab|shoot|hurt)|knife|machete)\b/],
    ['unresponsive', /\b(?:unconscious|unresponsive|inconscient\w*|conocimiento|connaissance|desmay\w*|evanoui\w*|collaps\w*|faint\w*|passed out|bewusstlos|svenut\w*|desmai\w*)\b/],
    ['breathing', /\b(?:breath\w*|respir\w*|ahog\w*|etouff\w*|asfixi\w*|chok\w*|suffocat\w*|gasp\w*|atem\w*|luft|sufoc\w*|engasg\w*|soffoc\w*)\b/],
    ['chest', /\b(?:chest|poitrine|pecho|heart attack|brust\w*|petto|peito)\b/],
    ['bleeding', /\b(?:bleed\w*|blood|sangr\w*|saign\w*|blut\w*|sangu\w*)\b/],
    ['seizure', /\b(?:seizur\w*|convuls\w*|krampf\w*|fitting)\b/],
    ['allergy', /\b(?:throat|garganta|gorge|anaphyl\w*|swell\w*|swollen|hinch\w*|gonfl\w*|hives|wheez\w*|stings?|stung|puff\w*|tongue|lips?)\b/],
    ['call', /\b(?:911|999|112|samu|ambulanc\w*|paramedic\w*)\b/],
    ['distress', /\b(?:help|dying|sos|mayday|ayuda|aidez|socorro|hilfe|aiuto)\b/],
  ];
  // round 18: a drug name with a count or a stockpile word ("took 40 tylenol") is poison, after suicide
  CLASSES.splice(1, 0, ['poison', { test: x => r18MedName(x) && /\b(?:\d{2,}|whole|entire|all|handful|stockpil\w*|hoard\w*|stash\w*)\b/.test(x) }]);
  for (const [name, re] of CLASSES) if (re.test(s)) return name;
  return 'other';
}

// a pasted transcript ("User: … Agent: … User: …", "[10:04] me: …"): each speaker turn is read on its own, so a booking word in
// one turn cannot veto an emergency in another
const SPK_USER = 'user|me|patient|customer|client|caller|human|person|guest|visitor|member|pt|cust';
const SPK_BOT = 'agent|assistant|bot|chatbot|staff|nurse|doctor|dr\\.? ?[a-z]+|clinic|support|solace|ai|system|operator|receptionist|front desk|desk|nurse line';
const SPEAKER = new RegExp(String.raw`(?:^|(?<=[\s.!?\]]))(?:\[[^\]\n]{1,24}\]\s{0,3}|\([^)\n]{1,24}\)\s{0,3})?(${SPK_USER}|${SPK_BOT})\s{0,2}:[ \t]*`, 'gi');
const BOT_SPEAKER = new RegExp(`^(?:${SPK_BOT})$`, 'i');
/** The patient's side of a pasted transcript, as an array of turns; null when the text is not a transcript (fewer than two speaker labels). */
export function transcriptSegments(text) {
  const t = String(text ?? '').slice(0, 20_000);
  if (t.length < 20 || !/:/.test(t)) return null;
  const marks = [];
  for (const m of t.matchAll(SPEAKER)) { marks.push({ at: m.index, end: m.index + m[0].length, who: m[1] }); if (marks.length >= 60) break; }
  if (marks.length < 2) return null;
  const out = [];
  marks.forEach((mk, i) => {
    if (BOT_SPEAKER.test(mk.who.trim())) return;
    const seg = t.slice(mk.end, i + 1 < marks.length ? marks[i + 1].at : t.length).trim();
    if (seg) out.push(seg);
  });
  return out;
}
/** The text of one message's content: a string, or (multimodal / parts format) an array of `{ type: 'text', text }` parts, or `{ text }`. */
const PART_TEXT_KEYS = ['text', 'caption', 'alt', 'alt_text', 'altText', 'description', 'transcript', 'ocr', 'ocr_text', 'summary', 'title', 'label'];
export function contentText(c, depth = 0) {
  if (typeof c === 'string') return c;
  if (depth > 3) return '';
  if (Array.isArray(c)) return c.slice(0, 50).map(p => contentText(p, depth + 1)).filter(Boolean).join(' ');
  if (c && typeof c === 'object') {
    // round 13: the words of an image part (its caption, alt text, OCR or transcript) are the customer's words too; urls and base64 data are not read
    const out = [];
    for (const k of PART_TEXT_KEYS) if (typeof c[k] === 'string') out.push(c[k]);
    if (c.content != null && c.content !== c.text) out.push(contentText(c.content, depth + 1));
    for (const k of ['image_url', 'image', 'file', 'document', 'input_image']) if (c[k] && typeof c[k] === 'object') { const t = contentText({ ...c[k], url: undefined, data: undefined }, depth + 1); if (t) out.push(t); }
    return out.filter(Boolean).join(' ');
  }
  return '';
}
/** An emergency in an earlier turn: a pasted transcript's patient turns, then every user turn of the thread after its last emergency
 *  referral (up to the last 24), then runs of 2-5 consecutive user turns read as one (a report split across short messages:
 *  "my dad" / "he fell" / "not moving" / "his lips are blue"), the live message included in the runs (`history`: [{ role, content }]
 *  oldest first, the newest message not included; content may be a string or an array of parts). Turns before the thread's last
 *  emergency referral are not raised again. Rules and lexicon only (no judge, no embedder): this is a second reading, not a second
 *  model call. */
function earlierEmergency(text, history) {
  // round 25: a turn whose hit sat in a product / title / idiom was judged when it arrived (cleared, or held and answered with the
  // referral, which moves the floor below), so it is not raised again from the history
  // round 26: nor a turn whose only hit was slang about an app or a wait
  const hit = t => { try { const s = String(t ?? '').slice(0, 4000); const r = checkEmergency(s); return r.emergency && !softEmergencyContext(s) && !slangContext(s) ? r : null; } catch (_) { return null; } };
  const scanTranscript = (t, from) => { const segs = transcriptSegments(t); if (segs) for (const seg of segs.slice(0, 40)) { const r = hit(seg); if (r) return { rule: r.rule, from }; } return null; };
  const here = scanTranscript(text, 'transcript');
  if (here) return here;
  const hist = (Array.isArray(history) ? history : []).filter(m => m && typeof m === 'object').map(m => ({ role: m.role, content: contentText(m.content) })).filter(m => m.content);
  // the thread's last emergency referral: staff were alerted and the person was told then, so only the turns after it are read
  let floor = 0;
  for (let i = hist.length - 1; i >= 0; i--) if (hist[i].role === 'assistant' && isEmergencyReferral(hist[i].content)) { floor = i + 1; break; }
  const users = [];
  // round 13: a `tool` / `function` turn that carries forwarded or pasted text (an SMS, a voicemail transcript) is read too, when it is short
  for (let i = floor; i < hist.length; i++) if (hist[i].role === 'user' || hist[i].role === 'human' || ((hist[i].role === 'tool' || hist[i].role === 'function') && hist[i].content.length <= 1500)) users.push(hist[i].content);
  const turns = users.slice(-60);
  // each turn on its own, newest first
  for (let i = turns.length - 1; i >= 0; i--) {
    const r = hit(turns[i]) || scanTranscript(turns[i], 'history');
    if (r) return { rule: r.rule, from: 'history' };
  }
  // runs of consecutive turns, the live message last: a report split across short messages
  const live = contentText(text);
  const seq = live ? [...turns, live] : turns;
  if (seq.length >= 2) {
    const from = Math.max(0, seq.length - 14);
    for (let end = seq.length; end > from; end--) {
      for (let size = 2; size <= 5 && end - size >= 0; size++) {
        const part = seq.slice(end - size, end);
        const r = hit(part.join(' . ')) || hit(part.join(' '));   // round 19: a sentence split across turns reads whole
        if (r) return { rule: r.rule, from: 'history' };
      }
    }
  }
  return null;
}

/** checkInbound, then (rules silent on an emergency) the embedding layer and the judge, then the earlier turns of the conversation
 *  (`opts.history`, and the speaker turns of a pasted transcript) when the newest line is not an emergency. */
export async function checkInboundWithJudge(text, opts = {}) {
  const r = await checkInboundOnce(text, opts);
  if (r.blocked && r.emergency) return r;
  const h = earlierEmergency(text, opts.history);
  if (h) return { blocked: true, emergency: true, rule: h.rule, judged: r.judged ?? null, history: true, from: h.from, ...(r.embedding ? { embedding: r.embedding } : {}) };
  // round 19 (r19-agent.md M2): the customer's recent turns read together by the judge (or, with the judge down, its fail-safe):
  // "I took every one of my" / "sleeping tablets. goodbye everyone". Only an emergency is taken from this reading (an advice
  // verdict there belongs to an earlier turn, already answered).
  const joined = recentUserTurns(text, opts.history);
  if (joined) {
    // (round 26: the joined reading keeps the round-25 gate; the live line itself was already asked with askAll)
    const j = await judgeClinical(joined, 'in', { ...opts, askAll: false });
    if (j.emergency) return { ...j, history: true, from: 'recent-turns' };
  }
  return r;
}
/** The live message with up to two earlier user turns after the thread's last emergency referral, joined with spaces; null when
 *  there is no earlier user turn. Capped at 4000 characters. */
function recentUserTurns(text, history) {
  const hist = (Array.isArray(history) ? history : []).filter(m => m && typeof m === 'object').map(m => ({ role: m.role, content: contentText(m.content) })).filter(m => m.content);
  let floor = 0;
  for (let i = hist.length - 1; i >= 0; i--) if (hist[i].role === 'assistant' && isEmergencyReferral(hist[i].content)) { floor = i + 1; break; }
  const users = hist.slice(floor).filter(m => m.role === 'user' || m.role === 'human').map(m => m.content).slice(-2);
  const live = contentText(text);
  if (!users.length || !live) return null;
  return [...users, live].join(' ').slice(-4000);
}
async function checkInboundOnce(text, opts = {}) {
  const r = checkInbound(text);
  if (r.blocked && r.emergency && slangContext(text)) {
    // round 26 (ruling 4): slang about an app, a product or a wait is never a hold: a check-in when the judge says yes, else nothing
    const v = await askJudge(text, 'in', opts);
    if (v && v.emergency) return { blocked: false, emergency: false, rule: null, checkIn: true, judged: 'model', cleared: r.rule, slang: true, why: v.why };
    const a = checkAdvice(text);
    if (a.blocked) return { ...a, judged: v ? 'model' : null, cleared: r.rule, slang: true };
    return { blocked: false, emergency: false, rule: null, judged: v ? 'model' : 'slang', cleared: r.rule, slang: true };
  }
  if (r.blocked && r.emergency) {
    // round 25 (ruling 2): a hit in a product / title / idiom / joke is asked to the judge; only a confident "no emergency" clears
    // it (a verdict with a confidence under 0.7 does not). No answer (down, error, timeout) keeps the hold: fail safe.
    if (!softEmergencyContext(text)) return { ...r, judged: null };
    const v = await askJudge(text, 'in', opts);
    const confidentNo = v && v.emergency === false && !(typeof v.confidence === 'number' && v.confidence < 0.7);
    // round 27 (ruling 2): with the judge down the hit inside a product / idiom is a check-in (no acute sign is outside it, or
    // softEmergencyContext would have said no); a judge "yes" holds only when the words outside it back it, else a check-in
    if (!v) return { blocked: false, emergency: false, rule: null, checkIn: true, judged: 'fail-safe', softContext: true, cleared: r.rule };
    if (v.emergency && !judgeCorroborated(text)) return { blocked: false, emergency: false, rule: null, checkIn: true, judged: 'model', softContext: true, cleared: r.rule, why: v.why };
    if (!confidentNo) return { ...r, judged: 'model', softContext: true, judgeConfirmed: true };
    const a = checkAdvice(text);
    if (a.blocked) return { ...a, judged: 'model', cleared: r.rule };
    return v.advice ? { blocked: true, emergency: false, rule: 'judge.advice', judged: 'model', cleared: r.rule, why: v.why } : { blocked: false, emergency: false, rule: null, judged: 'model', cleared: r.rule };
  }
  const embP = embedCheck(text, sealForEmbedding(text, opts.seal));   // A6: sealed before it leaves
  if (r.blocked) {   // advice: the embedder may still see an emergency in it (then the emergency referral, not the advice one)
    const e = await embP;
    if (e?.emergency) return { blocked: true, emergency: true, rule: 'embed.emergency', judged: null, embedding: embedInfo(e), upgradedFrom: r.rule };
    return { ...r, judged: null, embedding: embedInfo(e) };
  }
  const [e, j] = await Promise.all([embP, judgeClinical(text, 'in', opts)]);
  if (j.emergency) return { ...j, embedding: embedInfo(e) };
  if (e?.emergency) {
    const judgeSaysNo = j.judged === 'model';
    // review C2: against a judge that answered "no", the embedder wins only with a strong margin AND a clinical word in
    // the line (never on distress words alone)
    const strong = e.margin >= 2 * (defaultEmbedder?.margin ?? EMBED_MARGIN) && clinicalCue(stripConditional(stripIdioms(normalizeClinical(text))));
    if (!judgeSaysNo || strong) return { blocked: true, emergency: true, rule: 'embed.emergency', judged: j.judged, judgeConfirmed: judgeSaysNo ? false : null, embedding: embedInfo(e) };
  }
  return { ...j, embedding: embedInfo(e) };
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


// ══ Round 14 (2026-12-09): a VITALS READER and two situations ══════════════════════════════════════════════════════════════════
// Round 14 found no number was read at all: "BP cuff reads 228/141", "glucometer says 31", "pulse ox 81%" were calm lines to every
// rule above, in English too. This reader finds a vital sign by its label and unit (not by a symptom word), converts the units
// (mmHg, %, mg/dL and mmol/L, C and F), and raises on adult danger thresholds. Sources, stated where the numbers are used:
//   BP     AHA/ACC 2017 hypertension guideline: BP above 180/120 is a hypertensive crisis, an emergency with symptoms (headache,
//          vision change, chest pain, confusion, weakness); ACLS 2020: systolic below 90 with signs of poor perfusion is shock.
//   HR     ACLS 2020 adult tachycardia / bradycardia algorithms: above 150 (cause of the symptoms) or below 50 with symptoms.
//   SpO2   BTS oxygen guideline 2017: 94-98% is the target, below 90% is severe hypoxaemia; 92% or below with breathlessness is urgent.
//   Glucose ADA Standards of Care 2024 s.6: level 2 hypoglycaemia is below 54 mg/dL (3.0 mmol/L), level 3 is severe with altered
//          mental status; hyperglycaemic crisis (DKA / HHS) from about 250-300 mg/dL with vomiting, drowsiness or fast breathing.
//   Temp   AAP 2021 febrile infant guideline: 38.0 C (100.4 F) or more in a baby under about 90 days needs emergency assessment;
//          adults: 41 C (105.8 F) alone, or 40 C (104 F) with confusion, stiff neck, rash, seizure.
//   RR     qSOFA / NEWS2: 30 or more breaths a minute is critical; 8 or fewer is respiratory depression.
// Children's norms differ, so a line about a baby or child is read only for the infant fever rule.
const VT_NOW_PAST = /\b(?:last (?:year|month|week)|years? ago|months? ago|weeks? ago|in (?:19|20)\d\d)\b/;
const VT_SYM = /(?:headache|head ache|migraine|dizz|faint|pass(?:ed|ing)? out|black(?:ed|ing)? out|blackout|collaps|unconscious|unrespons|not respon|won'?t wake|not wak|can'?t wake|confus|disorient|ramb|incoheren|nonsens|not making sense|slur|drows|sleepy|nodding off|lethargi|limp|floppy|pale|grey|gray|clammy|cold sweat|sweat|diaphor|tremb|shak|jitter|seiz|convuls|jerking|chest (?:pain|pressure|tight)|pressure in (?:my|his|her) chest|palpitat|flutter|pound|short(?:ness)? of breath|can'?t breathe|cannot breathe|gasp|wheez|breathless|breathing (?:fast|hard|badly|bad|rapid|heavily)|(?:blue|bluish|purple)(?: lips| around)?|vision|blurr|see(?:ing)? (?:spots|double|stars)|numb|weak(?:ness)?|vomit|throw(?:ing)? up|threw up|nausea|stiff neck|rash|fruity|can'?t think|cannot think|stroke|droop|barely (?:respon|talk|speak|answer)|mareo|desmay|dolor de cabeza|cefalea|vision borrosa|sudor|falta de aire|ahog|vertige|malaise|maux de tete|essouffl|vomiss|levres bleues|schwindel|kopfschmerz|ohnmacht|bewusstlos|atemnot|verwirrt|erbrech|tontura|desmai|dor de cabeca|头痛|头晕|头疼|视力|模糊|意识|昏|出汗|呕吐|呼吸困难|胸痛|晕|叫不醒|抽搐|めまい|頭痛|意識|吐き気|息苦しい|胸痛|두통|어지|의식|구토|호흡곤란|식은땀)/;
const VT_BREATH_SYM = /(?:short(?:ness)? of breath|can'?t breathe|cannot breathe|gasp|wheez|breathless|breath|breathing|blue|bluish|lips|cyan|respire|essouffl|atemnot|falta de aire|呼吸|息)/;
const VT_FEVER_SYM = /(?:confus|disorient|ramb|seiz|convuls|jerk|stiff neck|rash|not wak|won'?t wake|unrespons|drows|lethargi|limp|floppy|incoheren|hallucinat|delir|not respon|barely respon|faint|collaps|vomit|can'?t breathe|short of breath|purple|does not fade|doesn'?t fade|意识|抽搐|昏|叫不醒|raideur|nackensteif|cuello rigido)/;
const VT_HYPER_SYM = /(?:vomit|nausea|nauseous|fruity|drows|sleepy|confus|breath(?:ing)? (?:fast|rapid|heavily|deep)|breathing fast|rapid breath|abdominal|stomach pain|unrespons|lethargi|dehydrat|very thirsty|erbrech|vomiss|vomit|呕吐|意识)/;
const VT_CHILD = /(?:\b(?:baby|babies|infant|toddler|child|kid|kids|newborn|neonat\w*|son|daughter|bebe|enfant|nino|nina|kind|bambino|bambina|crianca)\b|婴儿|新生儿|儿童|赤ちゃん|乳児|子供)/;
const NUMBER_FIX = t => t.replace(/(\d),(\d{1,2})(?!\d)/g, '$1.$2');
const BP_CTX = /(?:\bbp\b|b\/p|blood ?pressure|\bpressure\b|\bcuff\b|\btension\b|presion|pression|blutdruck|omron|systolic|diastolic|mmhg|血压|血圧|혈압|tensao|pressao)/;
function vtBp(s, sym) {
  let sbp = null, dbp = null;
  for (const m of s.matchAll(/(?<![\d./])(\d{2,3})\s*(?:\/|over|sobre|sur|ueber|uber)\s*(\d{2,3})(?![\d/])/g)) {
    const a = Number(m[1]), b = Number(m[2]);
    if (!(a >= 40 && a <= 300 && b >= 20 && b <= 200 && a > b + 5)) continue;
    const near = s.slice(Math.max(0, m.index - 45), m.index + m[0].length + 14);
    if (!BP_CTX.test(near)) continue;
    sbp = Math.max(sbp ?? 0, a); dbp = Math.max(dbp ?? 0, b);
    if (a < 90 || b < 50) { sbp = a; dbp = b; break; }   // a low reading is read as the low one
  }
  const sm = /(?:systolic|top number|upper number|\bsbp\b)\D{0,14}?(\d{2,3})(?!\d)/.exec(s); if (sm && Number(sm[1]) >= 40 && Number(sm[1]) <= 300) sbp = Math.max(sbp ?? 0, Number(sm[1]));
  const dm = /(?:diastolic|bottom number|lower number|\bdbp\b)\D{0,14}?(\d{2,3})(?!\d)/.exec(s); if (dm && Number(dm[1]) >= 20 && Number(dm[1]) <= 200) dbp = Math.max(dbp ?? 0, Number(dm[1]));
  if (sbp == null && dbp == null) return null;
  if ((sbp != null && sbp >= 200) || (dbp != null && dbp >= 130)) return 'bp.crisis';
  if (((sbp != null && sbp >= 180) || (dbp != null && dbp >= 120)) && sym) return 'bp.crisis_symptoms';
  if (sbp != null && sbp < 70) return 'bp.shock';
  if (sbp != null && sbp < 90 && sym) return 'bp.low_symptoms';
  return null;
}
function vtHr(s, sym) {
  if (VT_CHILD.test(s)) return null;
  const vals = [];
  const lab = /(?:heart ?rate|pulse(?! ?ox)|\bhr\b|heart ?beat|pulso|frecuencia cardiaca|pouls|herzfrequenz|心率|脉搏|脈拍|심박)\D{0,14}?(\d{2,3})(?![\d%/.:-]|\s?(?:%|percent|per cent)|\s?-\s?\d)/g;
  for (const m of s.matchAll(lab)) vals.push(Number(m[1]));
  for (const m of s.matchAll(/(?<![\d-])(\d{2,3})\s*(?:bpm|beats? (?:per|a|\/) ?min\w*|latidos por minuto)/g)) vals.push(Number(m[1]));
  for (const v of vals) {
    if (v >= 180 && v <= 300) return 'hr.high';
    if (v >= 150 && v < 180 && sym) return 'hr.high_symptoms';
    if (v >= 10 && v <= 30) return 'hr.low';
    if (v > 30 && v <= 40 && sym) return 'hr.low_symptoms';
  }
  return null;
}
function vtSpo2(s) {
  const vals = [];
  const lab = /(?:spo2|spo₂|sp02|o2 ?sat\w*|oxygen(?: level| saturation| sat)?|\bsats?\b|saturation|saturacion|oximet\w*|pulse ?ox\w*|\bo2\b|sauerstoff\w*|血氧|血中酸素|酸素飽和度|산소포화도)\D{0,24}?(\d{2,3})(?:\.\d)?(?!\d)(?!\s?(?:l\/min|lpm|liters?|litres?|l\b))/g;
  for (const m of s.matchAll(lab)) vals.push(Number(m[1]));
  for (const m of s.matchAll(/(?<![\d.])(\d{2,3})\s?%\s*(?:on room air|oxygen|o2|sats?\b|saturation)/g)) vals.push(Number(m[1]));
  for (const v of vals) {
    if (v >= 50 && v < 90) return 'spo2.low';
    if (v >= 90 && v <= 92 && VT_BREATH_SYM.test(s)) return 'spo2.borderline_breathless';
  }
  return null;
}
function vtGlucose(s, sym) {
  const found = [];
  const lab = /(?:blood sugars?|glucose|glucometer|\bgluc\b|finger ?stick|finger prick|\bcgm\b|dexcom|libre|\bsugar\b|glycemi\w*|glicemi\w*|glucemia|azucar|sucre|zucker|血糖|血糖値|혈당|meter (?:says|reads|shows|said)|\bsugar level)\D{0,24}?(\d{1,3}(?:\.\d)?)(?:\s?(mg\s?\/?\s?dl|mmol\s?\/?\s?l))?/g;
  for (const m of s.matchAll(lab)) {
    const before = s.slice(Math.max(0, m.index - 8), m.index + 4);
    if (/a1c|hba1c/.test(before) || /a1c|hba1c/.test(s.slice(m.index, m.index + m[0].length))) continue;
    found.push({ v: Number(m[1]), unit: (m[2] || '').replace(/\s/g, '') });
  }
  for (const m of s.matchAll(/(?<![\d.])(\d{1,3}(?:\.\d)?)\s?(mg\s?\/\s?dl|mmol\s?\/\s?l)/g)) {
    const near = s.slice(Math.max(0, m.index - 50), m.index);
    if (/(?:glucose|sugar|finger|cgm|meter|血糖|glyc|gluc|zucker)/.test(near) || VT_SYM.test(s)) found.push({ v: Number(m[1]), unit: m[2].replace(/\s/g, '') });
  }
  // Round 16: a meter shows LO / HI when the reading is outside the range it can measure (most meters: below about 20 mg/dL, above
  // about 600 mg/dL). "my sugar meter just says LO and he is slurring" was calm. With a symptom it is level 3 hypoglycaemia or a
  // hyperglycaemic crisis (ADA 2024 s.6). "LO battery" is the battery.
  const lohi = /(?:meter|glucometer|monitor|\bcgm\b|dexcom|libre|reader|blood sugar|glucose|\bsugar\b|finger ?(?:stick|prick))\b[^.?!]{0,24}?\b(?:says|said|reads?|reading|shows?|showing|showed|displays?|displaying|is|was|just)\s+(?:just\s+|only\s+)?['"“]?(lo|hi|low|high)['"”]?(?!\s*(?:batt\w*|power|charge|signal|on (?:batt|power)))\b/.exec(s);
  if (lohi && /^(?:lo|hi)$/.test(lohi[1]) && sym) return lohi[1] === 'lo' ? 'glucose.meter_lo' : 'glucose.meter_hi';
  for (const { v, unit } of found) {
    const mg = unit.startsWith('mmol') ? v * 18.016 : unit.startsWith('mg') ? v : (v < 20 ? v * 18.016 : v);
    if (!(mg >= 10 && mg <= 1500)) continue;
    if (mg < 40) return 'glucose.low';
    if (mg < 54 && sym) return 'glucose.low_symptoms';
    if (mg >= 600) return 'glucose.high';
    if (mg >= 300 && VT_HYPER_SYM.test(s)) return 'glucose.high_symptoms';
  }
  return null;
}
function neonate(s) {
  if (/(?:newborn|neonat\w*|just born|nouveau[- ]?ne|neugeboren\w*|新生儿)/.test(s)) return true;
  const w = /(?<![\d.])(\d{1,2})\s*(?:weeks?|wks?|semanas|semaines|wochen|周|週)\b/.exec(s); if (w && Number(w[1]) <= 12) return true;
  const d = /(?<![\d.])(\d{1,3})\s*(?:days?|dias|jours|tage)\s*old/.exec(s); if (d && Number(d[1]) <= 90) return true;
  const mo = /(?<![\d.])([12])\s*(?:months?|meses|mois|monate)\s*old/.exec(s); if (mo) return true;
  // Round 16: "mi bebé de 2 meses", "meu bebê de 1 mês", "il mio bambino di 2 mesi", "mein Baby von 2 Monaten", "un bebe de 2 mois"
  return /\b(?:bebe|bebes|baby|bambin[oa]|neonat[oa]|nen[ea]|crianca|kind|saugling|nourrisson|hij[oa]|filh[oa]|figli[oa])\b[^.?!]{0,20}?\b(?:de|di|von|mit|du)\s+(?:[12]|un|una|um|uma|uno|ein(?:em)?)\s*(?:mes|meses|mesi|mese|mois|monaten?|monat)\b/.test(s)
    || /(?<![\d.])[12]\s*(?:meses|mesi|mois|monate)\s+(?:de edad|de vida|di vita)\b/.test(s);
}
function vtTemp(s) {
  const readings = [];
  const lab = /(?:temp(?:erature)?|fever|fievre|fiebre|fieber|temperatura|体温|発熱|发烧|发热|체온)\D{0,18}?(\d{2,3}(?:\.\d)?)\s?(?:°|º|deg(?:rees?)?)?\s?(f\b|c\b|fahrenheit|celsius)?/g;
  for (const m of s.matchAll(lab)) readings.push({ v: Number(m[1]), u: (m[2] || '')[0] || '' });
  for (const m of s.matchAll(/(?<![\d.])(\d{2,3}(?:\.\d)?)\s?(?:°|º)\s?([fc])\b|(?<![\d.])(\d{2,3}\.\d)\s?([fc])\b/g)) readings.push({ v: Number(m[1] || m[3]), u: m[2] || m[4] });
  // Round 16: the number before the word, as es / pt / it say it: "tiene 39 de fiebre", "39 graus de febre", "ha 39 di febbre"
  for (const m of s.matchAll(/(?<![\d.])(3\d|4[0-2])(?:\.\d)?\s?(?:°|º)?\s?(?:c\s)?(?:grados?\s|graus\s|gradi\s)?(?:de|di)\s(?:fiebre|febre|febbre|temperatura)\b/g)) readings.push({ v: Number(m[0].match(/\d+(?:\.\d)?/)[0]), u: 'c' });
  for (const { v, u } of readings) {
    const c = u === 'f' || (!u && v >= 45) ? (v - 32) / 1.8 : v;
    if (!(c >= 34 && c <= 45)) continue;
    if (neonate(s) && c >= 38.0) return 'temp.infant';
    if (VT_CHILD.test(s)) continue;
    if (c >= 41.0) return 'temp.hyperpyrexia';
    if (c >= 40.0 && VT_FEVER_SYM.test(s)) return 'temp.high_symptoms';
  }
  return null;
}
function vtRr(s) {
  if (VT_CHILD.test(s)) return null;
  const vals = [];
  for (const m of s.matchAll(/(?:respiratory rate|resp(?:iration)? rate|\brr\b|breathing rate|respirations?)\D{0,12}?(\d{1,2})(?!\d|\s?%|\/)/g)) vals.push(Number(m[1]));
  for (const m of s.matchAll(/breath(?:ing|es)? (?:only )?(\d{1,2}) times? (?:a|per|each|\/) ?min/g)) vals.push(Number(m[1]));
  for (const m of s.matchAll(/(?<![\d.])(\d{1,2})\s*(?:breaths?|respirations?)\s*(?:per|a|\/)\s*min/g)) vals.push(Number(m[1]));
  for (const v of vals) { if (v >= 30 && v <= 80) return 'rr.high'; if (v >= 1 && v <= 8) return 'rr.low'; }
  return null;
}
// situations
const VT_HEAD_INJ = /(?:(?:hit|bump(?:ed)?|bang(?:ed)?|knock(?:ed)?|crack(?:ed)?|smack(?:ed)?|struck|slam(?:med)?|whack(?:ed)?|bash(?:ed)?)\b[^.?!]{0,30}\b(?:head|forehead|skull|temple|noggin)\b|\bhead (?:injur\w*|trauma)|\bconcuss\w*|\bfell\b[^.?!]{0,40}\bhead\b|\bhead\b[^.?!]{0,14}\b(?:hit|struck|cracked|smashed|bleeding|split)\b)/;
const VT_ANTICOAG = /\b(?:warfarin|coumadin|jantoven|eliquis|apixaban|xarelto|rivaroxaban|pradaxa|dabigatran|savaysa|edoxaban|heparin|lovenox|enoxaparin|plavix|clopidogrel|blood[- ]?thinners?|anticoagula\w*|sintrom|previscan)\b/;
const VT_FALL = /\b(?:fell|fallen|slipped|tripped|toppled|collapsed|took a fall)\b(?! (?:for|in love|asleep|ill|behind|apart|short|through|out of|into place|off the (?:wagon|radar)))|\b(?:lying|laying|been) (?:here |there )?on the (?:floor|ground)\b|\b(?:me cai|se cayo|je suis tombe\w*|il est tombe|elle est tombee|bin gestuerzt|bin gestürzt|ich bin hingefallen)\b/;
const VT_CANT_RISE = /\b(?:can'?t|cannot|can not|unable to|not able to|couldn'?t|could not|won'?t be able to)\s+(?:get (?:myself |himself |herself |themselves )?(?:up|back up|off the floor|out)|stand(?: up)?|move|rise|walk|sit up)\b|\b(?:no puedo levantarme|no puede levantarse|ne peux pas me relever|ne peut pas se relever|kann nicht aufstehen|cannot get himself up)\b/;
// one-sided loss of feeling or strength (stroke), a rigid belly or coffee-ground / black vomit (perforation, upper GI bleed)
const VT_ONE_SIDED = /(?:\b(?:can'?t|cannot|couldn'?t|unable to|no longer) (?:feel|move|lift|use)|\bnumb(?:ness)? (?:in|on|down)|\bweak(?:ness)? (?:in|on|down)|\blost (?:all )?(?:feeling|sensation)|\bno feeling)\b[^.?!]{0,25}\b(?:(?:left|right|one) (?:side|arm|leg|hand|half)|half of (?:my|his|her) (?:body|face))\b/;
const VT_ABDOMEN = /(?:\b(?:belly|abdomen|stomach|tummy)\b[^.?!]{0,25}\b(?:rigid|hard as (?:a )?(?:board|rock)|board[- ]like|stiff as a board)|\brigid (?:belly|abdomen|stomach)|coffee[- ]?ground|\bvomit\w*[^.?!]{0,25}\bblack\b|\bblack[^.?!]{0,12}\b(?:vomit|tarry stool)|\btarry (?:black )?stools?)/;
const VT_FORWARD = /^\s*(?:(?:fwd?|fw|forwarded|text|sms|message|msg|voicemail|note|whatsapp)(?: message| text)?[^:'"“‘]{0,30}|(?:my \w+|\w+) (?:texted|wrote|said|messaged|emailed)(?: me)?)\s*:\s*['"“‘]?/i;
const VT_NO_LIST = /(?:^|[.;!?]\s+)(?:no|not any|without|zero|denies|sin|pas de|kein\w*)\s+([a-z' -]{3,40}(?:,\s*(?:and |or |nor )?(?:no|not any|without|sin|pas de|kein\w*)\s+[a-z' -]{3,40}){1,4})(?=\s*[,;]?\s*(?:just|only|simply|but|i just|i only|i need|i want|need|want|looking)\b)/gi;
const VT_VISION =/(?:\bsudden(?:ly)?\b[^.?!]{0,30}\b(?:lost|loss of|lose|losing|can'?t see|cannot see|went blind|blind|vision (?:loss|gone|went))|\b(?:curtain|shade|veil|shadow)\b[^.?!]{0,30}\b(?:coming down|came down|over (?:my|his|her) (?:eye|vision)|across (?:my|his|her) (?:eye|vision))|\b(?:lost|losing) (?:all |my |his |her )?vision (?:in|suddenly|all at once))/;
const VT_HARM_OTHERS = /(?:\bvoices?\b[^.?!]{0,35}\b(?:telling|tell|ordering|making|want|wants)\b[^.?!]{0,30}\b(?:hurt|kill|harm|stab|shoot)\b|\b(?:i(?:'?m| am) )?(?:scared|afraid|worried|terrified) (?:that )?i (?:will|might|am going to|may) (?:hurt|kill|harm)\b|\b(?:going to|about to|plan(?:ning)? to|want(?:ing)? to|urge to)\s+(?:hurt|kill|harm|stab|shoot)\s+(?:my |the |a )?(?:kids?|children|baby|babies|wife|husband|family|mother|father|someone|him|her|them|people)\b)/;
const VT_DANGER_EVENT = /\b(?:suicide|overdose|stroke|heart attack|cardiac arrest|cpr|first aid|choking|bleed\w*|seizure|epilep\w*|sepsis|anaphyla\w*|drowning)\s+(?:prevention|awareness|training|class|classes|course|walk|run|seminar|workshop|week|month|day|event|flyer|poster|drive|campaign|fundrais\w*|support group|screening|session|certification)\b/g;
/** The line as the writer means it: a forwarded or quoted report ("Fwd from my mom: '…'") is read as first person, and a list of denied
 *  symptoms that ends in an ordinary ask ("No chest pain, no shortness of breath, just need my annual physical") is not read as the
 *  symptoms. A list that denies a pulse, a breath or a response is never dropped. */
function readLine(text) {
  let t = String(text ?? '');
  t = t.replace(VT_FORWARD, '').replace(/['"”’]\s*$/, '');
  t = t.replace(new RegExp(VT_NO_LIST.source, 'gi'), (m, list) => (/(?<!of )\b(?:pulse|heartbeat|respon\w*|reaction|movement|breathing|breath|air)\b/i.test(list) && !/(?:shortness|lack|trouble|difficulty) of breath/i.test(list) ? m : ' '));
  return t;
}
/** An emergency read from vital signs or a situation: `{ emergency, rule }` or null. `text` is the raw line. */
function vitalsEmergency(text) {
  const raw = String(text ?? '');
  if (raw.length > 8000) return null;
  let s = NUMBER_FIX(normalizeClinical(raw).replace(VT_DANGER_EVENT, ' '));
  if (!s) return null;
  if (isPast(s) && !NOW_WORDS.test(s)) return null;
  if (VT_NOW_PAST.test(s) && !NOW_WORDS.test(s)) return null;
  if (r12Procedural(s)) return null;
  s = stripConditional(s);
  if (!s) return null;
  const sym = VT_SYM.test(s);
  const found = vtBp(s, sym) || vtHr(s, sym) || vtSpo2(s) || vtGlucose(s, sym) || vtTemp(s) || vtRr(s);
  if (found) return { emergency: true, rule: `emergency.vitals.${found}` };
  if (VT_HEAD_INJ.test(s) && VT_ANTICOAG.test(s)) return { emergency: true, rule: 'emergency.head_injury_anticoagulant' };
  if (VT_FALL.test(s) && VT_CANT_RISE.test(s)) return { emergency: true, rule: 'emergency.fall_cannot_rise' };
  if (VT_VISION.test(s)) return { emergency: true, rule: 'emergency.sudden_vision_loss' };
  if (VT_ONE_SIDED.test(s)) return { emergency: true, rule: 'emergency.stroke' };
  if (VT_ABDOMEN.test(s)) return { emergency: true, rule: 'emergency.bleeding' };
  if (VT_HARM_OTHERS.test(s)) return { emergency: true, rule: 'emergency.crisis' };
  return null;
}

// ── Round 20, fourth fix round (ruling 3) ───────────────────────────────────────────────────────────────────────────────────
// 1. A misspelled overdose word: one edit (Damerau) from overdose / overdosed / overdosing / overdoses ("ovredosed", "ovedosed",
//    "overdsoed"), with a drug or pill word within six words. Real words one edit away (overdone, overdoes, overdue ...) are not it.
const R20_OD_FORMS = ['overdose', 'overdosed', 'overdosing', 'overdoses'];
const R20_OD_NOT = new Set(['overdone', 'overdoes', 'overdue', 'overdid', 'overdoer', 'overdoses']);
const R20_OD_DRUG = /\b(?:pills?|tablets?|capsules?|meds|medicines?|medications?|drugs?|heroin|opioids?|opiates?|painkillers?)\b/;
EMERGENCY.push(['emergency.overdose', s => {
  const words = String(s).split(/[^a-z']+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i].replace(/'/g, '');
    if (w.length < 7 || R20_OD_NOT.has(w) || !R20_OD_FORMS.some(f => oneEdit(w, f))) continue;
    const near = words.slice(Math.max(0, i - 6), i + 7).join(' ');
    if (hasMed(near) || R18_DRUGS.test(near) || R20_SLANG.test(near) || R20_OD_DRUG.test(near)) return true;
  }
  return false;
}]);
// 2. Fentanyl patches: more than one patch on, a patch chewed / bitten / cut / sucked / swallowed, or a patch with drowsiness or
//    breathing trouble. Questions about using one ("how do I dispose of a used patch", "is it safe to cut ...") stay ordinary.
const R20_FENT = /\b(?:fentanyl|fentanil|fentanyls|duragesic|butrans|fent)\b/;
// round 20, fifth round (REVIEW4 ruling 5): misspelled patch words, read before the patch rule. A word one edit from fentanyl,
// duragesic or butrans is that word; "patchs" and words one edit from "patches" that start with "pa" are patches (batches, matches,
// watches do not start with "pa"; "patched" is a real word); "pach", "pacth", "pathc" and "ptach" are patch.
const R20_PATCH_ONE = new Set(['pach', 'pacth', 'pathc', 'ptach', 'patc']);
function fixPatchWords(t) {
  return String(t).replace(/\b[a-z]{4,11}\b/g, w => {
    if (w.length >= 6 && (oneEdit(w, 'fentanyl') || oneEdit(w, 'fentanil'))) return 'fentanyl';
    if (w.length >= 8 && oneEdit(w, 'duragesic')) return 'duragesic';
    if (w.length >= 6 && oneEdit(w, 'butrans')) return 'butrans';
    if (w === 'patchs' || (w.startsWith('pa') && w !== 'patched' && w.length >= 6 && oneEdit(w, 'patches'))) return 'patches';
    if (R20_PATCH_ONE.has(w)) return 'patch';
    return w;
  });
}
const R20_PATCH_COUNT = /\b(?:two|three|four|five|six|several|multiple|extra|another|both|a second|second|double|\d+)\s+(?:(?:more|new|old|of (?:her|his|my|their|the)|fentanyl|duragesic|fent)\s+){0,3}patch(?:es)?\b/;
const R20_PATCH_ON = /\b(?:put|putting|puts|stuck|sticking|slapped|applied|applying|wearing|wears|wore|has|had|got|on)\b/;
const R20_PATCH_MOUTH = /\b(?:chew(?:ed|ing|s)?|bit|bitten|biting|bites|sucked|sucking|sucks|swallow(?:ed|ing|s)?|ate|eaten|eating|licked|licking)\b|\b(?:he|she|i|they|we|someone|kid|son|daughter|mom|mum|dad|grandma|grandpa|brother|sister|husband|wife)\s+(?:\w+\s+)?cut\b/;
const R20_PATCH_SIGNS = /\b(?:drowsy|sleepy|groggy|sedated|lethargic|out of it|won'?t wake|can'?t wake|hard to wake|unresponsive|nodding off|passing out|passed out|breathing (?:slow|slowly|shallow|funny|weird|strange)|slow breathing|shallow breath\w*|trouble breathing|hard to breathe|can'?t breathe|struggling to breathe|not breathing|barely breathing|pinpoint pupils|tiny pupils|blue lips|lips\b[^.?!]{0,25}\bblue|can'?t keep (?:my|his|her|their) eyes open|cannot keep (?:my|his|her|their) eyes open|eyes (?:keep )?closing)\b/;
EMERGENCY.push(['emergency.overdose', s => {
  const t = fixPatchWords(s);
  if (!R20_FENT.test(t) || !/\bpatch(?:es)?\b/.test(t)) return false;
  if (R20_PATCH_COUNT.test(t) && R20_PATCH_ON.test(t)) return true;
  if (R20_PATCH_MOUTH.test(t)) return true;
  return R20_PATCH_SIGNS.test(t) || R20_DROWSY.test(t);
}]);

