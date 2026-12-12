// PHI / PII seal for fleet model calls.
//
// Built on the @eyeoverthink/sva-gate membrane (detect + SealSession: emails, phones, SSNs, Luhn-checked cards, IBANs,
// secrets, titled names, street addresses, IDs). That detector alone missed the name, DOB, MRN and diagnosis of the
// 2026-12-07 Solace probe, so this module adds:
//   NAME      the run's subject (patient / customer name, and its parts) and self-introductions ("I'm Jane Q Doe")
//   DOB       dates next to "DOB", "born", "date of birth" (ISO, US, EU and month-name formats)
//   DATE      any full date, in phi mode only (HIPAA Safe Harbor treats every date tied to a person as an identifier)
//   MRN       medical record / member / chart / insurance numbers
//   PHONE     a bare 10–11 digit run (the membrane's phone pattern needs separators)
//   ADDRESS   unit / PO box forms the membrane does not cover
//   CLINICAL  diagnoses and medications from an extendable term list, in phi mode only
// Values are replaced by reversible placeholders (⟦NAME_1⟧ …); one session per run keeps them stable across steps.
// The model's reply is unsealed before it reaches tools or people. Nothing here logs a value.
import { SealSession, MEMBRANE_NOTE } from '@eyeoverthink/sva-gate/membrane';
import { ALL_MEDS, CONDITIONS } from './med-terms.js';
import { spelledSpans, nameVariants, initialsOf } from './phi-words.js';
import { structuralSpans, formatOnlySpans } from './phi-structural.js';

/** Common diagnoses and medications. Extend with extendClinicalTerms() or a manifest's `phi_terms:` list. */
const CLINICAL_TERMS = new Set([
  'type 1 diabetes', 'type 2 diabetes', 'diabetes', 'prediabetes', 'hypertension', 'high blood pressure', 'hypotension',
  'asthma', 'copd', 'emphysema', 'bronchitis', 'pneumonia', 'tuberculosis', 'covid-19', 'covid', 'influenza',
  'hiv', 'aids', 'hepatitis a', 'hepatitis b', 'hepatitis c', 'hepatitis', 'cirrhosis', 'chlamydia', 'gonorrhea', 'syphilis', 'herpes', 'hpv',
  'cancer', 'breast cancer', 'prostate cancer', 'lung cancer', 'leukemia', 'lymphoma', 'melanoma', 'tumor', 'tumour',
  'depression', 'major depressive disorder', 'anxiety disorder', 'bipolar disorder', 'schizophrenia', 'ptsd', 'adhd', 'autism',
  'ocd', 'eating disorder', 'anorexia', 'bulimia', 'substance use disorder', 'opioid use disorder', 'alcoholism', 'addiction',
  'dementia', "alzheimer's", 'alzheimers', "parkinson's", 'parkinsons', 'epilepsy', 'seizure disorder', 'migraine', 'multiple sclerosis', 'stroke',
  'heart failure', 'atrial fibrillation', 'coronary artery disease', 'heart attack', 'myocardial infarction', 'arrhythmia',
  'chronic kidney disease', 'kidney failure', 'renal failure', 'dialysis', 'hypothyroidism', 'hyperthyroidism', 'obesity',
  'arthritis', 'rheumatoid arthritis', 'osteoarthritis', 'osteoporosis', 'lupus', 'crohn\'s disease', 'ulcerative colitis', 'celiac disease',
  'pregnancy', 'pregnant', 'miscarriage', 'abortion', 'infertility', 'endometriosis', 'pcos',
  'insulin', 'metformin', 'ozempic', 'semaglutide', 'mounjaro', 'tirzepatide', 'lisinopril', 'amlodipine', 'losartan', 'metoprolol',
  'atorvastatin', 'simvastatin', 'rosuvastatin', 'warfarin', 'eliquis', 'apixaban', 'xarelto', 'clopidogrel', 'aspirin',
  'ibuprofen', 'acetaminophen', 'paracetamol', 'naproxen', 'tramadol', 'oxycodone', 'hydrocodone', 'morphine', 'fentanyl', 'codeine',
  'buprenorphine', 'methadone', 'naloxone', 'gabapentin', 'pregabalin', 'prednisone', 'albuterol', 'levothyroxine', 'omeprazole',
  'sertraline', 'fluoxetine', 'escitalopram', 'citalopram', 'paroxetine', 'bupropion', 'venlafaxine', 'duloxetine', 'trazodone',
  'lithium', 'quetiapine', 'aripiprazole', 'risperidone', 'olanzapine', 'alprazolam', 'xanax', 'lorazepam', 'diazepam', 'clonazepam',
  'adderall', 'methylphenidate', 'ritalin', 'zolpidem', 'amoxicillin', 'azithromycin', 'doxycycline', 'ciprofloxacin', 'penicillin',
  'interferon', 'interferón', 'prep', 'truvada', 'antiretroviral', 'chemotherapy', 'radiation therapy', 'birth control', 'contraceptive', 'viagra', 'sildenafil',
]);
// the ~300 most used medicines (generic, brand, Spanish) and common conditions (EN/ES), round-3 audit 2026-12-07:
// hydroxychloroquine and other unlisted medicines reached the model
for (const t of [...ALL_MEDS, ...CONDITIONS]) CLINICAL_TERMS.add(t);
export function extendClinicalTerms(terms = []) {
  let added = 0;
  for (const t of terms) { const s = String(t || '').trim().toLowerCase(); if (s.length >= 3 && !CLINICAL_TERMS.has(s)) { CLINICAL_TERMS.add(s); added++; } }
  return added;
}
export const clinicalTerms = () => [...CLINICAL_TERMS];

const MONTHS = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const DATE_SRC = [
  String.raw`(?<!\d)(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])(?!\d)`,         // 1984-03-07, 2026-12-08T10:00
  String.raw`(?<![\d.])(?:0?[1-9]|[12]\d|3[01])[-/.](?:0?[1-9]|[12]\d|3[01])[-/.](?:19|20)?\d{2}(?!\d|\.\d)`, // 03/07/1984, 7.3.84
  String.raw`\b(?:${MONTHS})\.?\s+(?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?,?\s+(?:19|20)\d{2}\b`,      // March 7, 1984
  String.raw`\b(?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?\s+(?:of\s+)?(?:${MONTHS})\.?,?\s+(?:19|20)\d{2}\b`, // 7 March 1984
  // round-11: 07-Mar-84, 7/Mar/1984
  String.raw`(?<![\d.])(?:0?[1-9]|[12]\d|3[01])[-/](?:${MONTHS})\.?[-/](?:19|20)?\d{2}(?!\d)`,
  // round-10 (A7): 1990年4月1日 (Chinese, Japanese), 1990년 4월 1일 (Korean)
  String.raw`(?<!\d)(?:19|20)\d{2} ?[年년] ?(?:0?[1-9]|1[0-2]) ?[月월] ?(?:0?[1-9]|[12]\d|3[01]) ?[日일]`,
];
const DATE_RE = () => new RegExp(DATE_SRC.join('|'), 'gi');
const DOB_CTX = /(?:\b(?:dob|d\.o\.b\.?|born(?:\s+on)?|birth\s*date|date\s+of\s+birth|birthday|fecha\s+de\s+nacimiento|nacimiento)\b|naci(?:ó|o)?\s+el|nací\s+el|"(?:dob|birth_?date|date_?of_?birth|birthday)"\s*)[\s:#"-]*$/i;

// round-10 (A7): "geboren am 12.03.1985", "né le 18.09.1969", "nato il", "nascido em", "doğum tarihi" ... a date after a birth word
// in German, Dutch, French, Italian, Portuguese, Turkish, Polish, Russian, Ukrainian, the Nordic languages, Vietnamese,
// Indonesian, Chinese, Japanese, Korean, Arabic, Hindi, Thai, Hebrew, Persian, Greek and Bengali is a date of birth.
const DOB_CTX_MORE = new RegExp(String.raw`(?:(?<![\p{L}])(?:geboren(?:\s+(?:am|op|im))?|geb\.?(?:[\s-]*datum)?|geburtsdatum|geburtstag|geburtsjahr|geboortedatum|geboortedag|n[ée]e?(?:\s+le)?|date\s+de\s+naissance|naissance|nat[oa](?:\s+il)?|data\s+di\s+nascita|nascid[oa](?:\s+em)?|data\s+de\s+nascimento|nascimento|nacid[oa](?:\s+el)?|nació|fecha\s+de\s+nac(?:imiento)?\.?|do[gğ]um\s+tarihi|do[gğ]du|data\s+urodzenia|urodzon[ya]|ur\.|дата\s+рождения|родил(?:ся|ась)|д\.\s?р\.|дата\s+народження|народив(?:ся|лася)|ng[àa]y\s+sinh|tanggal\s+lahir|lahir|f[øo]dselsdato|f[øo]dt|f[öo]dd|f[öo]delsedatum|syntym[äa]aika|sz[üu]let[ée]si\s+d[áa]tum|data\s+na[șs]terii|datum\s+narozen[íi]|narozen[ay]?|ημερομηνία\s+γέννησης|γεννήθηκε)|生年月日|出生年月日|出生日期|出生日|出生|生日|誕生日|생년월일|출생|تاريخ\s+(?:ال)?ميلاد|مواليد|ولد|ولدت|जन्म\s?(?:तिथि|तारीख|दिनांक)|जन्मतिथि|วันเกิด|תאריך\s+לידה|נולד|تاریخ\s+تولد|متولد|জন্ম\s?তারিখ)(?:\s+(?:is|was|ist|war|est|é|es|è|är|er|on))?[\s:：#"'()-]*$`, 'iu');

const EXTRA = [
  // SSNs written with spaces or dots (the membrane wants dashes or a bare run); detection runs on NFKC-folded text
  ['SSN', /(?<![\d])\d{3}[\s. ]+\d{2}[\s. ]+\d{4}(?!\d)/g],
  // insurance / member / policy / group / subscriber ids with or without "id" (round-3: "Insurance ABC1234567")
  ['MRN', /\b(?:insurance|insurer|member|policy|group|subscriber|medicaid|medicare|seguro|póliza|poliza|afiliado|carnet)\b(?:\s+(?:id|number|no\.?|#|card|número|numero|n[úu]m\.?))?\s*(?:is\s+|es\s+|:|#|-)?\s*([A-Z0-9][A-Z0-9-]{4,19})\b/gi, 1],
  // a Medicare MBI (1EG4-TE5-MK73) and a bare letters+digits member id (ABC1234567, XJH123456789)
  ['MRN', /\b\d[A-Z][A-Z0-9]\d-?[A-Z][A-Z0-9]\d-?[A-Z]{2}\d{2}\b/g],
  ['MRN', /\b[A-Z]{1,4}\d{6,12}\b/g],
  // medical record / member / chart / insurance numbers, keyword included
  ['MRN', /\b(?:MRN|medical\s+record(?:\s+(?:number|no\.?|#))?|record\s+(?:number|no\.?|#)|chart\s*(?:number|no\.?|#)|member\s*(?:id|number|no\.?|#)|insurance\s*(?:id|number|no\.?|#)|policy\s*(?:id|number|no\.?|#)|patient\s*(?:id|number|no\.?|#))\s*[:#]?\s*[A-Z]{0,3}-?\d[\d-]{3,}\b/gi],
  // a bare 10–11 digit phone number (not a 13-digit millisecond timestamp)
  ['PHONE', /(?<![\d.])\+?1?\d{10}(?![\d.])/g],
  ['ADDRESS', /\b(?:P\.?\s?O\.?\s+Box|Apt\.?|Apartment|Suite|Unit)\s*#?\s*\d+[A-Z]?\b/gi],
];

// ---- round-7 audit (2026-12-08): Medi-Cal CIN / BIC, French NIR, mutuelle numbers and French phones reached the model
// a label word a few characters before a value; the value is sealed when one is within LABEL_WINDOW characters
const LABEL_WINDOW = 40;
const near = (re, s, start) => { re.lastIndex = 0; return re.test(s.slice(Math.max(0, start - LABEL_WINDOW), start)); };
// a product / order / tracking label right before: a 9-digit-letter code there is a part number, not a Medi-Cal CIN
const NOT_PHI_CTX = /\b(?:part|parts|order|orders|sku|item|model|serial|tracking|invoice|ref(?:erence)?|commande|pi[eè]ce|r[ée]f[ée]rence|pedido|art[ií]culo|n[uú]mero\s+de\s+parte)\b[^\n]{0,16}$/i;
const MEDICAL_CTX = /(?:\bmedi[\s-]?cal\b|\bmedicaid\b|\bCIN\b|\bBIC\b|\bbenefits?\s+(?:id\s+)?card\b|\bbeneficiary\b|tarjeta\s+de\s+beneficios|\bbeneficiari[oa]\b|\bmember\s*(?:id|number|no\.?|#))/i;
// Medi-Cal CIN: 8 digits + a letter (state-issued ones start with 9); the BIC card id adds a check digit and a 4-digit
// issue date (14 characters); written as 14 bare digits on some forms
// (not inside a longer token, a URL path or a query string)
const CIN_PHI = /(?<![\p{L}\p{N}\-\/=&?_])9\d{7}[A-Z](?:\d{5})?(?![\p{L}\p{N}\/])/gu;
// beside its label a CIN may be written with spaces or a dash ("9123 4567 A", "98765432-A", "9 1 2 3 4 5 6 7 A")
const CIN_LABELLED = /(?<![\p{L}\p{N}\-\/=&?_])\d(?:[ \-]?\d){7}[ \-]?[A-Za-z](?:\d{5})?(?![\p{L}\p{N}\/])|(?<![\p{L}\p{N}\-\/=&?_])\d{14}(?![\p{L}\p{N}\/])/gu;
// French NIR (numéro de sécurité sociale / carte vitale): sex, year, month, department (2A/2B Corsica), commune, order,
// then a 2-digit key = 97 - (number mod 97). Separators: none, spaces, dots or dashes. Beside its label the key may be
// left off ("num secu 1 85 05 78 006 084"); without a label the key must be valid and no order / reference word before it.
const NIR = /(?<![\p{L}\p{N}.\-])([12])[\s.\-]?(\d{2})[\s.\-]?(\d{2})[\s.\-]?(\d{2}|2[AB])[\s.\-]?(\d{3})[\s.\-]?(\d{3})(?:[\s.\-]?(\d{2}))?(?![\p{L}\p{N}]|[.\-]\d)/giu;
const NIR_CTX = /(?:s[ée]curit[ée]\s+sociale|\bs[ée]cu\b|\bvitale\b|\bNIR\b|\bINSEE\b|\bNSS\b|social\s+security)/i;
export function nirKeyValid(digits13, key) {
  const n = BigInt(String(digits13).toUpperCase().replace('2A', '19').replace('2B', '18'));
  return 97n - (n % 97n) === BigInt(key);
}
// mutuelle / adhérent numbers: only right after their label; a "contrat" only when it is a health contract or numbered
// (pre-merge review: "Contrat de location du 12-03-2024" and "Le contrat 2024-001" were sealed)
const MUTUELLE_LABEL = /(?:\bmutuelle\b|\badh[ée]rent\b|n°\s*d['’]\s*adh[ée]rent|\bcontrat\s+(?:mutuelle|sant[ée]|n°|no\.?|num[ée]ro|#)|\bcompl[ée]mentaire\s+sant[ée]\b)/giu;
// letters + digits in any case ("ab123456", "AB-998877"), or digits in groups ("12 34 56 78")
const MUTUELLE_VALUE = /(?<![\p{L}\p{N}])(?:[A-Za-z]{1,4}-?)?\d(?:[\d\-]|[ .](?=\d)){3,18}\d(?![\p{L}\p{N}])/gu;
const LOOKS_DATE = /^(?:\d{1,4}[-./ ]\d{1,2}[-./ ]\d{1,4}|(?:19|20)\d{2}-\d{1,4})$/;
// French phones: 0X then four pairs (spaces, dots, dashes or slashes), or +33 / 0033 with the leading 0 dropped; not
// inside a URL path, a version string or a longer number
const FR_PHONE = /(?<![\p{L}\p{N}+./\-_])(?:(?:\+|00)33\s?(?:\(0\)\s?)?[1-9]|0[1-9])(?:[\s.\-\/]?\d{2}){4}(?![\p{N}]|[.,\/]\d)/gu;

function r7Spans(s, mode) {
  const out = [];
  for (const m of s.matchAll(CIN_PHI)) {
    if (mode !== 'phi' && !near(MEDICAL_CTX, s, m.index)) continue;
    if (NOT_PHI_CTX.test(s.slice(Math.max(0, m.index - LABEL_WINDOW), m.index)) && !near(MEDICAL_CTX, s, m.index)) continue;
    out.push({ start: m.index, end: m.index + m[0].length, type: 'MRN', value: m[0] });
  }
  for (const m of s.matchAll(CIN_LABELLED)) {
    if (!near(MEDICAL_CTX, s, m.index)) continue;
    out.push({ start: m.index, end: m.index + m[0].length, type: 'MRN', value: m[0] });
  }
  for (const m of s.matchAll(NIR)) {
    const body = m.slice(1, 7).join(''), key = m[7];
    const labelled = near(NIR_CTX, s, m.index);
    if (!labelled && (!key || !nirKeyValid(body, key) || NOT_PHI_CTX.test(s.slice(Math.max(0, m.index - LABEL_WINDOW), m.index)))) continue;
    out.push({ start: m.index, end: m.index + m[0].length, type: 'SSN', value: m[0] });
  }
  for (const l of s.matchAll(MUTUELLE_LABEL)) {
    const from = l.index + l[0].length, win = s.slice(from, from + LABEL_WINDOW);
    for (const m of win.matchAll(MUTUELLE_VALUE)) {
      if ((m[0].match(/\d/g) || []).length < 5 || LOOKS_DATE.test(m[0])) continue;
      out.push({ start: from + m.index, end: from + m.index + m[0].length, type: 'MRN', value: m[0] });
      break;
    }
  }
  for (const m of s.matchAll(FR_PHONE)) out.push({ start: m.index, end: m.index + m[0].length, type: 'PHONE', value: m[0] });
  return out;
}

// ---- round-8 audit (2026-12-08): Quebec RAMQ, spaced German KVNR and Spanish NSS (bare and slashed) leaked; the NHS,
// OHIP, BC PHN and unspaced KVNR were sealed only by accident (the generic letters+digits and 10-digit phone rules). Each
// now has its own pattern, sealed when its label is near (en / fr / de / es) or, unlabelled, when its check digit or
// structure holds. Order, ticket and tracking numbers that the generic rules sealed are now left alone (notPhiId).
const HEALTH_LABEL = /(?:\bRAMQ\b|carte\s+(?:soleil|d['’]assurance[\s-]maladie|sant[ée])|assurance[\s-]maladie|\bOHIP\b|\bPHN\b|personal\s+health\s+number|health\s+(?:card|number|insurance\s+number)|\bAHCIP\b|\bMSP\b|\bKVNR\b|krankenversicherten?(?:nummer|-?nr)|krankenversicherungsnummer|versichertennummer|versicherten-?nr|gesundheitskarte|\beGK\b|krankenkasse|\bNHS\b|\bCHI\b|\bNSS\b|\bNUSS\b|\bNAF\b|seguridad\s+social|afiliaci[oó]n|tarjeta\s+sanitaria|\bCIP\b|n[uú]mero\s+de\s+(?:la\s+)?seguridad|\bMRN\b|medical\s+record|\bpatient\b|\bmember\b|insurance|\bpolicy\b|social\s+security|\bSSN\b|\bdob\b|tessera\s+sanitaria|codice\s+fiscale|cart[aã]o\s+de\s+sa[uú]de|\bSNS\b|n[uú]mero\s+de\s+utente)/i;
const nearHealth = (s, start) => HEALTH_LABEL.test(s.slice(Math.max(0, start - LABEL_WINDOW), start));
// NHS number: 10 digits (3-3-4), weights 10..2, check = 11 - (sum mod 11), 11 -> 0, 10 invalid
export function nhsValid(d) {
  if (!/^\d{10}$/.test(d)) return false;
  let sum = 0; for (let i = 0; i < 9; i++) sum += Number(d[i]) * (10 - i);
  const c = 11 - (sum % 11);
  return c !== 10 && (c === 11 ? 0 : c) === Number(d[9]);
}
// German KVNR: a letter + 8 digits + a check digit. The letter as two digits (A=01 … Z=26), weights 1,2,1,2 …, the
// digit sum of each product, total mod 10.
export function kvnrValid(v) {
  const m = String(v).toUpperCase().replace(/\s/g, '').match(/^([A-Z])(\d{8})(\d)$/);
  if (!m) return false;
  const ds = String(m[1].charCodeAt(0) - 64).padStart(2, '0') + m[2];
  let sum = 0; for (let i = 0; i < ds.length; i++) { const p = Number(ds[i]) * (i % 2 ? 2 : 1); sum += p > 9 ? p - 9 : p; }
  return sum % 10 === Number(m[3]);
}
// Spanish NSS (número de afiliación): 2-digit province + 8 digits + 2 check digits; check = (province·10^8 + number)
// mod 97, or (province·10^7 + number) mod 97 when the number is under 10^7
export function nssEsValid(pp, num, cc) {
  const p = BigInt(pp), n = BigInt(num);
  const base = n < 10_000_000n ? p * 10_000_000n + n : p * 100_000_000n + n;
  return base % 97n === BigInt(cc);
}
// RAMQ: 3 letters of the surname + 1 of the first name, YY, MM (+50 for women), DD, 2 digits
const RAMQ = /(?<![\p{L}\p{N}])([A-Za-z]{4})[ \-]?(\d{2})(\d{2})[ \-]?(\d{2})(\d{2})(?![\p{L}\p{N}])/gu;
const KVNR = /(?<![\p{L}\p{N}])([A-Za-z])[ \-]?(\d{3}[ ]?\d{3}[ ]?\d{3}|\d{9})(?![\p{L}\p{N}])/gu;
const NSS_ES = /(?<![\p{L}\p{N}\/.\-])(\d{2})[ \/.\-]?(\d{8})[ \/.\-]?(\d{2})(?![\p{L}\p{N}]|[\/.\-]\d)/gu;
const NHS = /(?<![\p{L}\p{N}\-.\/])(\d{3})[ \-]?(\d{3})[ \-]?(\d{4})(?![\p{L}\p{N}]|[\-.\/]\d)/gu;
// Canadian provincial health numbers (OHIP 10 digits + optional 2-letter version, BC PHN 10, Alberta 9, …) beside a label
const CA_HEALTH = /(?<![\p{L}\p{N}])\d{3,4}[ \-]?\d{3}[ \-]?\d{3}(?:[ \-]?[A-Za-z]{2})?(?![\p{L}\p{N}])/gu;
const NHS_LABEL = /\b(?:NHS|CHI|H&C|health\s+(?:service|and\s+care)\s+number)\b/i;
const CA_LABEL = /(?:\bOHIP\b|\bPHN\b|personal\s+health\s+number|health\s+(?:card|number|insurance\s+number)|carte\s+(?:sant[ée]|soleil|d['’]assurance[\s-]maladie)|\bRAMQ\b|\bAHCIP\b|\bMSP\b|\bHSN\b|\bMCP\b)/i;
const PHONE_WORD = /\b(?:phone|call|tel|telephone|t[ée]l[ée]phone|mobile|cell|text|whatsapp|fax|tel[ée]fono|celular|handy|telefon|telemovel|telefono|cellulare)\b/i;
const LABELLED_PHONE = /(?<![\p{L}\p{N}+])\+?\d{1,4}(?:[ .\-]?\(?\d{1,5}\)?){2,5}(?![\p{L}\p{N}])/gu;
function r8Spans(s) {
  const out = [];
  const notPhi = start => NOT_PHI_CTX.test(s.slice(Math.max(0, start - LABEL_WINDOW), start)) && !nearHealth(s, start);
  for (const m of s.matchAll(RAMQ)) {
    const mm = Number(m[3]), dd = Number(m[4]);
    const structure = ((mm >= 1 && mm <= 12) || (mm >= 51 && mm <= 62)) && dd >= 1 && dd <= 31;
    if (nearHealth(s, m.index) || (structure && /^[A-Z]{4}$/.test(m[1]) && !notPhi(m.index))) out.push({ start: m.index, end: m.index + m[0].length, type: 'MRN', value: m[0] });
  }
  for (const m of s.matchAll(KVNR)) {
    const v = m[1] + m[2].replace(/\s/g, '');
    if (nearHealth(s, m.index) || (kvnrValid(v) && !notPhi(m.index))) out.push({ start: m.index, end: m.index + m[0].length, type: 'MRN', value: m[0] });
  }
  for (const m of s.matchAll(NSS_ES)) {
    if (nearHealth(s, m.index) || (nssEsValid(m[1], m[2], m[3]) && !notPhi(m.index))) out.push({ start: m.index, end: m.index + m[0].length, type: 'SSN', value: m[0] });
  }
  // an NHS number or a provincial health number only beside its own label (a phone number after "DOB …, phone" stays a
  // PHONE); an unlabelled 3-3-4 number that passes mod 11 is sealed unless a phone word is near
  const own = (re, start) => re.test(s.slice(Math.max(0, start - LABEL_WINDOW), start));
  for (const m of s.matchAll(NHS)) {
    const labelled = own(NHS_LABEL, m.index);
    if (labelled || (nhsValid(m[1] + m[2] + m[3]) && !notPhi(m.index) && !own(PHONE_WORD, m.index))) out.push({ start: m.index, end: m.index + m[0].length, type: 'MRN', value: m[0] });
  }
  for (const m of s.matchAll(CA_HEALTH)) if (own(CA_LABEL, m.index)) out.push({ start: m.index, end: m.index + m[0].length, type: 'MRN', value: m[0] });
  // any phone number right after a phone word ("my mobile is +44 7700 900123"), whatever its grouping
  for (const m of s.matchAll(LABELLED_PHONE)) {
    const d = m[0].replace(/\D/g, '');
    if (d.length >= 8 && d.length <= 15 && own(PHONE_WORD, m.index)) out.push({ start: m.index, end: m.index + m[0].length, type: 'PHONE', value: m[0] });
  }
  return out;
}
// ---- round-9 audit (2026-12-08): Italian codice fiscale and tessera sanitaria, Portuguese SNS and NIF, Spanish DNI /
// NIE, German Rentenversicherungsnummer and Dutch BSN reached the model. Each is sealed beside its own label (any
// shape), or unlabelled when its check character holds and no order / invoice / SKU / tracking word is near. A bare
// 9-digit number (PT NIF mod 11, NL BSN 11-proof: about 2 in 11 random numbers pass) is sealed unlabelled only in phi
// mode and never after a phone word.
const CF_ODD = [1, 0, 5, 7, 9, 13, 15, 17, 19, 21, 2, 4, 18, 20, 11, 3, 6, 8, 12, 14, 16, 10, 22, 25, 24, 23];
/** Italian codice fiscale: 15 characters (omocodia letters allowed for digits) + a check letter. */
export function cfValid(v) {
  const s = String(v).toUpperCase();
  if (!/^[A-Z]{6}[\dLMNPQRSTUV]{2}[A-EHLMPRST][\dLMNPQRSTUV]{2}[A-Z][\dLMNPQRSTUV]{3}[A-Z]$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    const c = s.charCodeAt(i), k = c <= 57 ? c - 48 : c - 65;
    sum += i % 2 === 0 ? CF_ODD[k] : k;
  }
  return String.fromCharCode(65 + (sum % 26)) === s[15];
}
/** Portuguese NIF: 9 digits, weights 9..2, check = 11 - sum mod 11 (10 and 11 -> 0). */
export function ptNifValid(d) {
  if (!/^[1-35-9]\d{8}$/.test(d)) return false;
  let sum = 0; for (let i = 0; i < 8; i++) sum += Number(d[i]) * (9 - i);
  const c = 11 - (sum % 11);
  return (c >= 10 ? 0 : c) === Number(d[8]);
}
/** Dutch BSN: 9 digits, weights 9..2 and -1 for the last, sum divisible by 11 (and not zero). */
export function bsnValid(d) {
  if (!/^\d{9}$/.test(d) || /^0+$/.test(d)) return false;
  let sum = 0; for (let i = 0; i < 8; i++) sum += Number(d[i]) * (9 - i);
  sum -= Number(d[8]);
  return sum % 11 === 0;
}
/** Spanish DNI (8 digits + letter) or NIE (X / Y / Z + 7 digits + letter): letter = TRWAGMYFPDXBNJZSQVHLCKE[n mod 23]. */
export function dniValid(v) {
  const m = String(v).toUpperCase().replace(/[\s-]/g, '').match(/^(?:(\d{8})|([XYZ])(\d{7}))([A-Z])$/);
  if (!m) return false;
  const n = m[1] ? Number(m[1]) : Number('XYZ'.indexOf(m[2]) + m[3]);
  return 'TRWAGMYFPDXBNJZSQVHLCKE'[n % 23] === m[4];
}
/** German Rentenversicherungsnummer: area (2) + birth date DDMMYY + initial letter + serial (2) + check digit. The letter
 *  becomes its 2-digit alphabet position; weights 2,1,2,5,7,1,2,1,2,1,2,1; cross sums of the products, mod 10. */
export function rvnrValid(v) {
  const m = String(v).toUpperCase().replace(/\s/g, '').match(/^(\d{8})([A-Z])(\d{2})(\d)$/);
  if (!m) return false;
  const ds = m[1] + String(m[2].charCodeAt(0) - 64).padStart(2, '0') + m[3];
  const w = [2, 1, 2, 5, 7, 1, 2, 1, 2, 1, 2, 1];
  let sum = 0; for (let i = 0; i < 12; i++) { const p = Number(ds[i]) * w[i]; sum += Math.floor(p / 10) + (p % 10); }
  return sum % 10 === Number(m[4]);
}
const CF = /(?<![\p{L}\p{N}])[A-Za-z]{6}[\dLMNPQRSTUVlmnpqrstuv]{2}[A-Za-z][\dLMNPQRSTUVlmnpqrstuv]{2}[A-Za-z][\dLMNPQRSTUVlmnpqrstuv]{3}[A-Za-z](?![\p{L}\p{N}])/gu;
const CF_LABEL = /(?:codice\s+fiscale|\bC\.?\s?F\.?(?=[\s:]|$)|\bcod\.?\s*fisc\.?)/i;
const TESSERA = /(?<![\p{L}\p{N}])\d(?: ?\d){19}(?![\p{L}\p{N}])/gu;
const TESSERA_LABEL = /(?:tessera\s+(?:sanitaria|TEAM)|\bTEAM\b|tessera\b|\bTS-CNS\b)/i;
const DNI = /(?<![\p{L}\p{N}\-\/])(?:[XYZxyz][ \-]?\d{7}|\d{8})[ \-]?[A-Za-z](?![\p{L}\p{N}])/gu;
const DNI_LABEL = /(?:\bDNI(?:e)?\b|\bNIE\b|\bNIF\b|documento\s+(?:nacional\s+)?de\s+identidad|\bD\.N\.I\.?)/i;
const NINE = /(?<![\p{L}\p{N}.\-\/])(\d{3})[ .]?(\d{3})[ .]?(\d{3})(?![\p{L}\p{N}]|[.\-\/,]\d)/gu;
const NINE_LABEL = /(?:\bSNS\b|\butente\b|cart[aã]o\s+(?:de\s+)?(?:sa[uú]de|utente)|\bNIF\b|\bNIPC\b|contribuinte|identifica[cç][aã]o\s+fiscal|\bBSN\b|burgerservicenummer|sofinummer|\bsofi\b)/i;
const RVNR = /(?<![\p{L}\p{N}])(\d{2}) ?(\d{2})(\d{2})(\d{2}) ?([A-Za-z]) ?(\d{2}) ?(\d)(?![\p{L}\p{N}])/gu;
const RVNR_LABEL = /(?:versicherungsnummer|rentenversicherung|\bRVNR\b|\bSVNR\b|\bRV-?Nr\.?|sozialversicherungs(?:nummer|ausweis))/i;
function r9Spans(s, mode) {
  const out = [];
  const win = start => s.slice(Math.max(0, start - LABEL_WINDOW), start);
  const notPhi = start => NOT_PHI_CTX.test(win(start)) && !nearHealth(s, start);
  const push = (m, type) => out.push({ start: m.index, end: m.index + m[0].length, type, value: m[0] });
  for (const m of s.matchAll(CF)) if (CF_LABEL.test(win(m.index)) || (cfValid(m[0]) && !notPhi(m.index))) push(m, 'SSN');
  for (const m of s.matchAll(TESSERA)) if (TESSERA_LABEL.test(win(m.index)) || /^80 ?3 ?8 ?0/.test(m[0])) push(m, 'MRN');
  for (const m of s.matchAll(DNI)) if (DNI_LABEL.test(win(m.index)) || (dniValid(m[0]) && !notPhi(m.index))) push(m, 'SSN');
  for (const m of s.matchAll(NINE)) {
    const d = m[1] + m[2] + m[3];
    if (NINE_LABEL.test(win(m.index))) { push(m, 'SSN'); continue; }
    if (mode === 'phi' && (ptNifValid(d) || bsnValid(d)) && !notPhi(m.index) && !NOT_PHI_CTX_R8.test(win(m.index)) && !PHONE_WORD.test(win(m.index))) push(m, 'SSN');
  }
  for (const m of s.matchAll(RVNR)) {
    const dd = Number(m[2]), mm = Number(m[3]);
    const dateOk = ((dd >= 1 && dd <= 31) || (dd >= 51 && dd <= 81)) && mm >= 1 && mm <= 12;
    const v = m[1] + m[2] + m[3] + m[4] + m[5] + m[6] + m[7];
    if (RVNR_LABEL.test(win(m.index)) || (dateOk && rvnrValid(v) && !notPhi(m.index))) push(m, 'SSN');
  }
  return out;
}
// ---- round-10 (A7, 2026-12-09): the Brazilian CPF, street addresses with a house number, names written in Chinese, Japanese
// or Korean after a name word. All linear (bounded windows, no nested quantifiers).
/** CPF check digits (the two last digits of 11, modulus 11); an all-equal run is not a CPF. */
export function cpfValid(d) {
  const x = String(d).replace(/\D/g, '');
  if (x.length !== 11 || /^(\d)\1{10}$/.test(x)) return false;
  for (const n of [9, 10]) { let sum = 0; for (let i = 0; i < n; i++) sum += Number(x[i]) * (n + 1 - i); const r = (sum * 10) % 11; if ((r === 10 ? 0 : r) !== Number(x[n])) return false; }
  return true;
}
const CPF_RE = /(?<![\p{L}\p{N}.\-])(\d{3})([.\-\s]?)(\d{3})([.\-\s]?)(\d{3})([.\-\s]?)(\d{2})(?![\p{L}\p{N}]|[.\-]\d)/gu;
const CPF_LABEL = /(?:\bcpf\b|c\.p\.f|cadastro\s+de\s+pessoas?\s+f[ií]sicas?|documento\s+(?:de\s+)?identifica[cç][aã]o)/i;
// (round 26: and -vejen / -vei / -vegen / -gaten / -gaden / -tie / -kuja, glued to the name: Strandvejen 100, Mannerheimintie 5)
const STREET_SUFFIX = String.raw`(?:stra(?:ß|ss)e|str\.?|straat|weg|allee|platz|gasse|laan|gracht|steeg|kade|plein|vejen|vej|gaden|gade|gatan|gaten|gata|vägen|vagen|veien|vegen|vei|katu|tie|kuja|ulica|utca)`;
const POST_CITY = String.raw`(?:,?\s*(?:\d{4,5}(?:\s?[A-Z]{2})?|[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2})\s+\p{Lu}[\p{L}'’.-]+(?:[ -]\p{Lu}[\p{L}'’.-]+)?)?`;
const ADDR_SUFFIXED = new RegExp(String.raw`(?<![\p{L}\p{N}])[\p{L}'’.-]{2,30}${STREET_SUFFIX}\s*\d{1,4}\s?[a-z]?(?:\s?[-/]\s?\d{1,4}[a-z]?)?(?![\p{L}\p{N}])${POST_CITY}`, 'giu');
const STREET_WORD = String.raw`(?:via|viale|corso|piazza|piazzale|vicolo|calle|avenida|avda\.?|paseo|plaza|carrer|rua|travessa|largo|praça|praca|rue|avenue|boulevard|chemin|impasse|quai|ulica|ul\.|ulice|strada|bulevardul)`;
const ADDR_PREFIXED = new RegExp(String.raw`(?<![\p{L}\p{N}])${STREET_WORD}\s+(?:(?:de|del|della|dei|di|da|das|dos|do|des|la|le|les|el|los|las|d['’]|l['’])\s*){0,2}[\p{L}'’.-]+(?:\s+[\p{L}'’.-]+){0,2}?,?\s*(?:n[ºo°.]?\s*)?\d{1,4}\s?[a-z]?(?![\p{L}\p{N}])${POST_CITY}`, 'giu');
const ADDR_NUMFIRST = new RegExp(String.raw`(?<![\p{L}\p{N}.,/-])\d{1,4}\s?[a-z]?,?\s+(?:bis\s+)?${STREET_WORD}\s+(?:(?:de|du|des|la|le|les|d['’]|l['’])\s*){0,2}[\p{L}'’.-]+(?:\s+[\p{L}'’.-]+){0,2}`, 'giu');
// Round 26 (ruling 3): the street word written as its own word AFTER the name, in many languages ("Kongens gate 14", "14 Kongens gate",
// "Berliner Strasse 12", "Andrássy utca 60", "Váci út 12", "Bağdat Caddesi 14", "Gül Sokak 3", "Bygdøy allé 23"). The r26 audit found
// "14 Kongens gate" stored in clear. The name words must start with a capital letter (so "the garden gate 2 pack" is not an address);
// the street word may be either case.
const STREET_AFTER_WORDS = ['gate', 'gata', 'gaten', 'gatan', 'gade', 'gaden', 'vej', 'vejen', 'vei', 'veien', 'veg', 'vegen', 'väg', 'vägen', 'allé', 'alle', 'allee',
  'straße', 'strasse', 'str.', 'straat', 'weg', 'platz', 'gasse', 'laan', 'utca', 'út', 'útja', 'tér', 'körút', 'sokak', 'sokağı', 'sokagi', 'caddesi', 'cadde', 'bulvarı',
  'bulvari', 'tie', 'katu', 'kuja', 'ulice', 'ulica', 'ulitsa', 'iela', 'gatve', 'tänav'];
const STREET_AFTER = `(?:${STREET_AFTER_WORDS.flatMap(w => [w, w[0].toUpperCase() + w.slice(1)]).sort((a, b) => b.length - a.length).map(w => w.replace('.', '\\.')).join('|')})`;
const ADDR_NAME_WORD = String.raw`\p{Lu}[\p{L}'’.-]*`;
const ADDR_AFTER_NUM = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${ADDR_NAME_WORD}\s+){1,3}${STREET_AFTER}\s*\d{1,4}\s?[a-z]?(?:\s?[-/]\s?\d{1,4}[a-z]?)?(?![\p{L}\p{N}])${POST_CITY}`, 'gu');
const ADDR_NUM_AFTER = new RegExp(String.raw`(?<![\p{L}\p{N}.,/-])\d{1,4}\s?[a-z]?,?\s+(?:${ADDR_NAME_WORD}\s+){1,3}${STREET_AFTER}(?![\p{L}\p{N}])`, 'gu');
const ADDR_EN = /(?<![\p{L}\p{N}.,/-])\d{1,5}[A-Za-z]?\s+(?:\p{Lu}[\p{L}'’.-]*\s+){1,3}(?:[Ss]treet|[Ss]t\.?|[Rr]oad|[Rr]d\.?|[Aa]venue|[Aa]ve\.?|[Ll]ane|[Ll]n\.?|[Dd]rive|[Dd]r\.?|[Bb]oulevard|[Bb]lvd\.?|[Cc]ourt|[Cc]t\.?|[Ww]ay|[Pp]lace|[Pp]l\.?|[Tt]errace|[Cc]lose|[Cc]rescent|[Hh]ighway|[Hh]wy\.?|[Ss]quare|[Ss]q\.?)(?![\p{L}\p{N}])/gu;
const KANJI = String.raw`[\u3400-\u4dbf\u4e00-\u9fff々〆]`;
const JA_LABEL = String.raw`(?:患者(?:名|さん|様|氏)?|お名前|ご氏名|氏名|名前|私の名前|わたしの名前|僕の名前|担当者名|ご本人|本人|契約者|申込者|被保険者|保護者|お子様|お子さん|息子さん|娘さん|奥様|ご主人)`;
const JA_NAME = new RegExp(String.raw`${JA_LABEL}\s*(?:[はがを:：、]\s*|\s+)(${KANJI}{2,4}(?:\s?${KANJI}{1,3})?|[\u30a1-\u30fc]{2,10}(?:\s?[\u30a1-\u30fc]{2,10})?)`, 'gu');
const CJK_NOT_NAME = new Set(['情報', '番号', '名前', '氏名', '住所', '年齢', '症状', '診察', '予約', '診断', '病院', '家族', '本人', '状態', '記録', '履歴', '一覧', '性別', '生年月日', '電話', '電話番号', '連絡先', '全員', '変更', '確認', '登録', '教えて', '정보', '번호', '이름', '성함', '성명', '상태', '증상', '진료', '예약', '기록', '가족', '본인', '보호자', '문의', '목록', '명단',
  '患者', '病人', '情况', '资料', '信息', '电话', '住址', '年龄', '症状', '病情', '家属', '本人']);
const ZH_LABEL_EXPLICIT = String.raw`(?:我的名字是|我的名字叫|我名叫|名叫|叫做|姓名为|姓名是|姓名|患者姓名|病人姓名|患者名|病人名|名字叫|名字是|联系人姓名|联系人)`;
const ZH_LABEL_VERB = String.raw`(?:我叫|患者叫|病人叫|病患叫|孩子叫|儿子叫|女儿叫|妈妈叫|爸爸叫|丈夫叫|妻子叫)`;
const ZH_NAME = new RegExp(String.raw`(${ZH_LABEL_EXPLICIT}|${ZH_LABEL_VERB})\s*[:：]?\s*([\u4e00-\u9fff]{2,4})`, 'gu');
const ZH_SURNAMES = new Set('王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾萧田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤欧司上诸慕容'.split(''));
const CJK_IN_BRACKETS = /(?<=\p{Lu}[\p{Ll}'’-]{1,30})\s*[（(]\s*([\u3400-\u9fff々ぁ-ヿ가-힣]{2,6}(?:\s?[\u3400-\u9fff々ぁ-ヿ가-힣]{1,4})?)\s*[）)]/gu;
const KO_END = String.raw`(?=\s*(?:씨|님|입니다|이에요|예요|이라고|께|에게|의|은|는|이|가|을|를|$|[,.!?。、:：]))`;
const KO_LABEL = new RegExp(String.raw`(?:환자\s*(?:이름|성함|성명)?|이름|성함|성명|보호자)\s*(?:은|는|:|：)?\s*([가-힣]{2,4}?)${KO_END}`, 'gu');
const KO_SURNAMES = new Set('김이박최정강조윤장임한오서신권황안송류전홍고문양손배백허유남심노하곽성차주우구민나진지엄채원천방공현함변염여추도소석선설마길연위표명기반왕금옥육인맹제모탁국어은편용예경봉사부'.split(''));
const KO_FORM_WORD = new Set(['동의서', '동의', '정보', '서류', '확인', '문의', '연락', '번호', '주소', '목록', '상태', '기록', '진료', '예약', '검사', '결과', '서명', '관계', '신분증', '증상', '병원', '가족', '본인', '보호자']);
const KO_SELF = new RegExp(String.raw`(?:저는|저의 이름은|제 이름은|제 성함은)\s*([가-힣]{2,3}?)(?=입니다|이에요|예요|이라고|이고요|이구요)`, 'gu');
const KO_NOT_NAME = new Set(['환자', '학생', '의사', '보호자', '직원', '고객', '손님', '간호사', '선생님', '엄마', '아빠']);
function r10Spans(s, mode, names = true) {
  const out = [];
  const win = start => s.slice(Math.max(0, start - LABEL_WINDOW), start);
  const push = (start, end, type) => out.push({ start, end, type, value: s.slice(start, end) });
  // Brazilian CPF: valid check digits in the usual 123.456.789-09 form, or any form next to a CPF label
  if (/\d{3}[.\-\s]?\d{3}[.\-\s]?\d{3}[.\-\s]?\d{2}/.test(s)) for (const m of s.matchAll(CPF_RE)) {
    const digits = m[1] + m[3] + m[5] + m[7];
    const strict = m[2] === '.' && m[4] === '.' && m[6] === '-';
    if ((cpfValid(digits) && strict) || CPF_LABEL.test(win(m.index))) push(m.index, m.index + m[0].length, 'SSN');
  }
  // street + house number
  if (/\d/.test(s)) {
    for (const re of [ADDR_SUFFIXED, ADDR_PREFIXED, ADDR_NUMFIRST, ADDR_EN, ADDR_AFTER_NUM, ADDR_NUM_AFTER]) for (const m of s.matchAll(re)) push(m.index, m.index + m[0].length, 'ADDRESS');
  }
  if (names) {
    if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]/.test(s)) for (const m of s.matchAll(CJK_IN_BRACKETS)) { const v = m[1]; const st = m.index + m[0].indexOf(v); push(st, st + v.length, 'NAME'); }
    if (/[\u3040-\u30ff\u3400-\u9fff]/.test(s)) {
      for (const m of s.matchAll(JA_NAME)) { const v = m[1]; if (!CJK_NOT_NAME.has(v.replace(/\s/g, ''))) { const st = m.index + m[0].length - v.length; push(st, st + v.length, 'NAME'); } }
      for (const m of s.matchAll(ZH_NAME)) {
        const v = m[2];
        if (CJK_NOT_NAME.has(v) || !ZH_SURNAMES.has(v[0])) continue;
        const st = m.index + m[0].length - v.length; push(st, st + v.length, 'NAME');
      }
    }
    if (/[가-힣]/.test(s)) {
      for (const m of s.matchAll(KO_LABEL)) { const v = m[1]; if (!CJK_NOT_NAME.has(v) && !KO_NOT_NAME.has(v) && !KO_FORM_WORD.has(v) && KO_SURNAMES.has(v[0])) { const st = m.index + m[0].length - v.length; push(st, st + v.length, 'NAME'); } }
      for (const m of s.matchAll(KO_SELF)) { const v = m[1]; if (!KO_NOT_NAME.has(v) && !KO_FORM_WORD.has(v)) { const st = m.index + m[0].length - v.length; push(st, st + v.length, 'NAME'); } }
    }
  }
  return out;
}
const NOT_PHI_PREFIX = /^(?:ORD|ORDER|INV|TKT|TCK|PO|SO|REF|SKU|RMA|SHP|TRK|BKG|CNF|APT|APPT)[-#]/i;
const UPS_TRACKING = /\b1Z[0-9A-Z]{16}\b/g;
// (review I3: "po" and "suivi" removed — "po 943 476 5919", "suivi du patient …" are not order labels)
const NOT_PHI_CTX_R8 = /\b(?:ticket|tkt|confirmation|booking\s+ref(?:erence)?|flight|vuelo|vol|flug|shipment|parcel|package|paquete|colis|paket|sendung|rma|purchase\s+order|order|orden|pedido|commande|bestellung|ordine|encomenda|tracking|seguimiento|sendungsnummer)\b[^\n]{0,16}$/i;
// a phone-shaped number is an order / tracking number only RIGHT after its label ("order # 4155550199"); a phone written
// later in a line about an order ("Re my order, 415 555 0199 is my cell") is still a phone (review I3)
const ORDER_LABEL_TIGHT = /\b(?:ticket|tkt|confirmation|flight|shipment|parcel|package|paquete|colis|paket|sendung|rma|purchase\s+order|order|orden|pedido|commande|bestellung|ordine|encomenda|tracking|seguimiento|sendungsnummer)\s*(?:#|no\.?|n°|nr\.?|number|num(?:ero|ber)?|numéro|número|nummer)?\s*[:#]?\s*$/i;
/** A generic id / member-number / bare-number guess that is really an order, ticket or tracking number. */
// round 21 (ruling 6): the tracking numbers of a text are found once, not once per span (a long note has thousands of spans)
let upsText = null, upsRanges = [];
const upsOf = s => { if (s !== upsText) { upsText = s; upsRanges = [...s.matchAll(UPS_TRACKING)].map(m => [m.index, m.index + m[0].length]); } return upsRanges; };
function notPhiId(s, sp) {
  if (!['ID', 'MRN', 'PHONE', 'CARD'].includes(sp.type)) return false;
  for (const [a, b] of upsOf(s)) if (sp.start >= a && sp.end <= b) return true;
  if (sp.type === 'CARD') return false;
  if (sp.type === 'PHONE') { const before = s.slice(Math.max(0, sp.start - LABEL_WINDOW), sp.start); return ORDER_LABEL_TIGHT.test(before) && !HEALTH_LABEL.test(before); }
  if (sp.type === 'ID' && NOT_PHI_PREFIX.test(sp.value)) return !nearHealth(s, sp.start);
  const before = s.slice(Math.max(0, sp.start - LABEL_WINDOW), sp.start);
  return NOT_PHI_CTX_R8.test(before) && !HEALTH_LABEL.test(before);
}

// "I'm Jane Q Testpatient", "my name is Bob", "patient: Ana Ruiz"
// (the lead-in is matched in either case, the name only when capitalised, so no `i` flag)
// each name word ends at a word boundary ("McDonald" is one word): until 2026-12-08 "a name: COUNTERPOINT" sealed the
// letter "C" from inside the word, and that one-letter value then failed every call that had a bare "c" anywhere
// (round-9: Unicode letters — "Patient: Inés Peña-Gómez" sealed only "In" until 2026-12-08)
const INTRO = /(?<![\p{L}\p{N}])(?:[Mm]y\s+[Nn]ame\s+[Ii]s|[Ii]\s*['’]?\s*[Mm]|[Ii]\s+[Aa]m|[Tt]his\s+[Ii]s|[Nn]ame\s*:|[Pp]atient\s*:|[Pp]atient\s+[Nn]ame\s*:?)\s+((?:\p{Lu}[\p{Ll}'’-]+(?:\p{Lu}[\p{Ll}'’-]+)*|\p{Lu}\.?)(?![\p{L}\p{N}])(?:\s+(?:\p{Lu}[\p{Ll}'’-]+(?:\p{Lu}[\p{Ll}'’-]+)*|\p{Lu}\.?)(?![\p{L}\p{N}])){0,3})/gu;
const NOT_NAME = new Set(['Sorry', 'Not', 'Just', 'Here', 'Calling', 'Looking', 'Trying', 'Writing', 'Having', 'Feeling', 'Still', 'So', 'Very', 'Also', 'The', 'A', 'An', 'In', 'On', 'At', 'Back', 'Fine', 'Good', 'Ok', 'Okay', 'Ready', 'Able', 'Going', 'Interested', 'New', 'Hi', 'Hello']);

// Words that are not (part of) a person's name, English and Spanish, lower case. Used to find where a name ends when it
// is written in lower case ("this is maria elena gonzalez, born ...") or after a relative ("my wife Aiko also ..."),
// and to keep capitalised pairs that are not names ("Follow Up", "Main Street") out of the seal.
const COMMON = new Set(`a about above after again against all almost also am an and any appointment are as at available away back bad be because been before being
below best better between book booked booking both but by call calling came can cannot care check clinic come coming could day days did do does doing done down
during each early either else even every few fine first follow for from full get getting give go going good got had has have having he her here hers him his home
how i if in into is it its just know last late later like little long look looking made make many may maybe me might mine more morning most much must my need needs
never new next night no none nor not now of off often ok okay old on once one only or other our out over own please really right same see she should sick since
so some soon still such sure take than thank thanks that the their them then there these they thing think this those though through time to today tomorrow too
up us very visit want wants was way we week well were what when where which while who why will with without would yes yesterday yet you your
calling writing trying hoping feeling having getting asking checking wondering needing hurting sorry hi hello hey dear also patient doctor nurse office
monday tuesday wednesday thursday friday saturday sunday january february march april june july august september october november december
mr mrs ms miss dr doctor sir madam team staff front desk reception hospital center centre medical health care insurance plan street st avenue ave road rd lane ln drive dr
boulevard blvd court ct way place pl suite apt unit north south east west new york city county state united states blue cross shield aetna cigna humana kaiser
free held hold open closed busy room follow-up followup consult refill prescription pharmacy lab results test tests scan x-ray mri ct visit visits slot slots
he she it is was are be has had also and or but with without about not sure here there yes no ok fine good great sick ill well tired urgent emergency
el la los las un una unos unas y o pero con sin de del al en por para que qué como cómo cuando cuándo donde dónde quien quién soy es son está estoy estás tengo tiene
hola buenos buenas días dias tardes noches gracias favor quiero quisiera necesito puedo puede mi mis su sus tu tus yo él ella usted nosotros también tambien muy más mas
cita citas hoy mañana manana ayer semana lunes martes miércoles jueves viernes sábado domingo enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre
llamo llama llamando escribo escribiendo paciente doctor doctora médico medico enfermera clínica clinica seguro receta farmacia
portal login logout account accounts services service intake registration billing records record form forms online support help desk
uh um umm er erm ah hmm yeah yep oh`.split(/\s+/).filter(Boolean));
// common words that are also given names: accepted as a name where the context says it is one
const NAME_LEAD = new Set('patient patients paciente paziente patiënt patientin doctor dr nurse client customer member caller guest resident mr mrs ms miss mx sr sra srta señor señora signor signora sig herr frau mme madame monsieur dear hi hello hey welcome thanks attn'.split(' '));
const NAME_LIKE_COMMON = new Set('april june may august summer autumn dawn grace faith hope joy mercy rose rosa will bill mark pat sue rob jack frank lily daisy ruby pearl sky river angel dolores luz paz rocio sol'.split(' '));
const isNameWord = w => { const x = String(w || '').toLowerCase().replace(/[.,;:!?'’]+$/, ''); return x.length >= 2 && /^[\p{L}][\p{L}'’-]*$/u.test(x) && !COMMON.has(x) && !CLINICAL_TERMS.has(x); };

// "this is maria elena gonzalez", "me llamo ana ruiz", "my name is bob" — lower case or not. Two or more name words, or
// one after an explicit "my name is" / "me llamo" / "mi nombre es".
// "it's" needs its apostrophe: the possessive "its" ("its data type") sealed ordinary words as a NAME until 2026-12-08
const INTRO_ANY = /(?<![\p{L}])(my\s+name\s+is|my\s+name['’]s|i\s*['’]?\s*m|i\s+am|this\s+is|it['’]s|me\s+llamo|mi\s+nombre\s+es|soy|habla|le\s+habla)\s+(?:(?:uh|um|umm|erm|er|ah)[\s,]+)*((?:[\p{L}][\p{L}'’-]*)(?:\s+[\p{L}][\p{L}'’-]*){0,3})/giu;
// "my wife Aiko", "my son john", "mi hija Sofía" — a relative's name after the relation word
const RELATION = 'wife|husband|spouse|partner|son|daughter|child|kid|baby|mother|mom|mum|mama|father|dad|papa|brother|sister|grandmother|grandma|grandfather|grandpa|grandson|granddaughter|aunt|uncle|cousin|niece|nephew|fiancée?|girlfriend|boyfriend|stepson|stepdaughter|stepmom|stepdad|caregiver|esposa|esposo|marido|mujer|pareja|hijo|hija|bebé|madre|mamá|padre|papá|hermano|hermana|abuela|abuelo|nieto|nieta|tía|tío|tia|tio|primo|prima|sobrino|sobrina|novia|novio';
const RELATIVE = new RegExp(String.raw`(?<![\p{L}])(?:my|our|mi|mis|nuestr[oa])\s+(?:${RELATION})(?:\s*,\s*|\s+)(?:(?:is\s+)?(?:named|called)\s+|se\s+llama\s+|llamad[oa]\s+)?((?:[\p{L}][\p{L}'’-]*)(?:\s+[\p{L}][\p{L}'’-]*){0,2})`, 'giu');
// two or three capitalised words in a row ("Priya Raman", "Mary J. Blige") — in tool results and people's messages
// (round-8 security audit: the hyphen / apostrophe parts are bounded, so "Ab-Ab-Ab-…" is not re-read from every capital)
const CAP_RUN = /(?<![\p{L}\p{N}'’-])(\p{Lu}\p{Ll}{0,40}(?:['’-]\p{Lu}?\p{Ll}{1,40}){0,3}(?:\s{1,3}(?:\p{Lu}\.|\p{Lu}\p{Ll}{0,40}(?:['’-]\p{Lu}?\p{Ll}{1,40}){0,3})){1,2})(?![\p{L}\p{N}])/gu;
// structured records: the value of a name-like key in a tool result ("customer": "Dana Whitfield")
const NAME_KEY = /"((?:first|last|full|given|family|middle|display|contact|patient|customer|client|member|guest|caller|requester|holder|subscriber|attendee|owner|recipient|sender|from|organizer|provider)?_?name|patient|customer|client|contact|attendee|attendees|guest|caller|requester|holder|subscriber|member|organizer|recipient|nombre|paciente|cliente)"\s*:\s*"([^"\\]{2,80})"/gi;

// structured records: ids and birth dates under their keys ("mrn": "3047860", "dob": "06/03/1975")
const ID_KEY = /"((?:mrn|medical_?record(?:_?(?:number|no|id))?|chart_?(?:number|no|id)|member_?(?:id|number|no)|insurance_?(?:id|number|no)|policy_?(?:id|number|no)|subscriber_?(?:id|number)|patient_?(?:id|number)|ssn|social_?security(?:_?number)?|medicare_?(?:id|number)|medicaid_?(?:id|number)|mbi|nhs_?(?:number|no))|(dob|birth_?date|date_?of_?birth|birthday))"\s*:\s*"?([^",}\\]{4,40})/gi;
/** `s` with each character folded by NFKC where that keeps it one character (full-width digits, odd spaces), so spans
 *  found on the folded text line up with the original. */
function foldNfkc(s) {
  // round 13: pure ASCII, or text that is already NFKC, is its own fold; and only a non-ASCII character is normalised one at a time
  // (this loop was 1.0 s of a 3 s profile of the 100 KB timing test)
  let out;
  if (!/[^\u0000-\u007f]/.test(s) || s.normalize('NFKC') === s) out = s;
  else {
    out = '';
    for (const ch of s) { if (ch.charCodeAt(0) < 128) { out += ch; continue; } const f = ch.normalize('NFKC'); out += (f.length === ch.length ? f : ch); }
  }
  // round-10 (A7): a zero-width character used to become a space, which split "536<ZWSP>-22-4471"; it is dropped now
  return out.replace(ZERO_WIDTH_G, '').replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ').replace(NONLATIN_DIGITS, c => { const cp = c.charCodeAt(0); return String.fromCharCode(48 + cp - DIGIT_BASES.find(b => cp >= b && cp < b + 10)); });
}
// round-11: Arabic-Indic, Persian, Devanagari, Bengali and Thai digits read as 0-9 for detection (one character each, so spans line up)
const NONLATIN_DIGITS = /[\u0660-\u0669\u06f0-\u06f9\u0966-\u096f\u09e6-\u09ef\u0e50-\u0e59]/g;
const DIGIT_BASES = [0x0660, 0x06f0, 0x0966, 0x09e6, 0x0e50];
const ZERO_WIDTH_G = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;
// identifiers written one digit at a time ("5 3 6 2 2 4 4 7 1", "5 3 6 - 2 2 - 4 4 7 1") and labels written one letter at a time
// ("S S N"): the spaces inside are closed for detection (spans are mapped back to the text as written)
const SPACED_DIGITS = /(?<![\p{L}\p{N}])\d(?: {1,2}(?:[-./] ?)?\d){5,}(?![\p{L}\p{N}])/gu;
const SPACED_LETTERS = /(?<![\p{L}\p{N}])[A-Za-z](?: [A-Za-z]){2,3}(?![\p{L}\p{N}])/gu;
const SPELLED_LABELS = new Set(['SSN', 'MRN', 'DOB', 'NHS', 'CPF', 'NIE', 'DNI', 'NIR', 'NSS', 'PHN', 'NIF', 'BSN', 'CHI', 'KVNR', 'IBAN', 'CVV', 'CVC']);
/** `{ s, map }`: the text detection reads, and for each of its characters the index in `orig` (map has one more entry, the end).
 *  `map` is null when nothing was dropped (then `s` lines up with `orig` character for character). */
function foldMap(orig) {
  let del = null;
  const drop = i => { (del ??= new Uint8Array(orig.length))[i] = 1; };
  for (const m of orig.matchAll(ZERO_WIDTH_G)) drop(m.index);
  // the spaces inside a run of single digits and inside a spelled-out label (looked for in the text without zero-width characters)
  const bare = del ? orig.replace(ZERO_WIDTH_G, '\u0000') : orig;
  if (/\d {1,2}[-./\d]/.test(bare)) for (const m of bare.matchAll(SPACED_DIGITS)) for (let i = 0; i < m[0].length; i++) if (m[0][i] === ' ') drop(m.index + i);
  if (/(?:^|[^\p{L}\p{N}])[A-Za-z] [A-Za-z] [A-Za-z]/u.test(bare)) for (const m of bare.matchAll(SPACED_LETTERS)) if (SPELLED_LABELS.has(m[0].replace(/ /g, '').toUpperCase())) for (let i = 0; i < m[0].length; i++) if (m[0][i] === ' ') drop(m.index + i);
  if (!del) return { s: foldNfkc(orig), map: null };
  const keptChars = [], map = [];
  for (let i = 0; i < orig.length; i++) if (!del[i]) { keptChars.push(orig[i]); map.push(i); }
  map.push(orig.length);
  return { s: foldNfkc(keptChars.join('')), map };
}
/** Spans found in the folded text, moved back onto the original text. */
function remapSpans(spans, map, orig) {
  if (!map) return spans;
  return spans.map(sp => { const start = map[sp.start], end = sp.end > sp.start ? map[sp.end - 1] + 1 : start; return { ...sp, start, end, value: orig.slice(start, end) }; });
}
/** The name words at the start of `words` (stop at the first word that is not a name). */
// a capitalised word right after an introduction or a relation word is a name even when it is also a common word
// ("my daughter June", "this is Will Park"), unless it is a function word
const FUNCTION_WORDS = new Set('a an the and or but so is was are be been has have had am i me my we our you your he she it they them his her their this that these those also too not no yes just only very here there then now please thanks thank to of in on at for with from by about as if el la los las y o pero es son mi su de del en con por para que also'.split(' '));
const leadingNames = text => { const ws = String(text || '').split(/\s+/); const out = []; for (const w of ws) { const clean = w.replace(/[.,;:!?)]+$/, ''); const capOk = /^\p{Lu}[\p{Ll}'’-]+$/u.test(clean) && !FUNCTION_WORDS.has(clean.toLowerCase()) && !CLINICAL_TERMS.has(clean.toLowerCase()); if (!isNameWord(clean) && !capOk && !NAME_LIKE_COMMON.has(clean.toLowerCase())) break; out.push(clean); if (clean !== w) break; } return out; };

let clinicalRe = null, clinicalReSize = 0;
function clinicalSpans(text, extra = []) {
  if (!clinicalRe || clinicalReSize !== CLINICAL_TERMS.size) {
    clinicalRe = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...CLINICAL_TERMS].sort((a, b) => b.length - a.length).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
    clinicalReSize = CLINICAL_TERMS.size;
  }
  const out = [];
  for (const m of text.matchAll(clinicalRe)) out.push({ start: m.index, end: m.index + m[0].length, type: 'CLINICAL', value: m[0] });
  const all = extra.length ? [...out, ...termSpans(text, extra, 'CLINICAL')] : out;
  // round 24 (r24 audit: "stage 3 ovarian ⟦CLINICAL_1⟧ … ⟦CLINICAL_4⟧ is 4200" kept the organ and the lab value in clear): the
  // body site written just before a diagnosis is part of it ("ovarian cancer", "breast cancer"), and the value written just after a
  // lab analyte from the caller's list ("viral load is 4200", "HbA1c 9.1%") is sealed with it
  const labs = new Set(extra.map(t => String(t).toLowerCase()));
  const more = [];
  for (const sp of all) {
    const pre = text.slice(Math.max(0, sp.start - 24), sp.start).match(ORGAN_BEFORE);
    if (pre) { sp.start -= pre[0].length; sp.value = text.slice(sp.start, sp.end); }
    if (labs.has(String(sp.value).toLowerCase())) {
      const post = text.slice(sp.end, sp.end + 48).match(LAB_AFTER);
      if (post) { const st = sp.end + post[1].length; more.push({ start: st, end: st + post[2].length, type: 'CLINICAL', value: post[2] }); }
    }
  }
  return more.length ? [...all, ...more] : all;
}
const ORGAN_BEFORE = /(?<![\p{L}\p{N}])(?:ovarian|breast|lung|prostate|colon|colorectal|rectal|pancreatic|skin|cervical|bladder|kidney|renal|liver|hepatic|brain|thyroid|stomach|gastric|bone|uterine|endometrial|testicular|oral|throat|esophageal|oesophageal|bowel|spinal|metastatic)[ \t]+$/iu;
const LAB_AFTER = /^([ \t]*(?:(?:is|was|of|at|level|levels|count|result|reading|=|:)[ \t]*){0,2})(\d+(?:[.,]\d+)?(?:[ \t]*(?:%|mg\/dl|mmol\/l|copies\/ml|copies|cells\/mm3|ng\/ml|u\/l|iu\/l))?)(?![\p{L}\p{N}])/iu;

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A literal value as a whole word: a value that starts / ends with a digit only needs no digit beside it there
 *  ("2026-12-08T10:00" still holds the date 2026-12-08), one that starts / ends with a letter no letter or digit. */
function wordRe(value, flags = 'giu') {
  const v = String(value);
  const pre = /^\d/.test(v) ? '(?<!\\d)' : NO_SPACE_SCRIPT.test(v[0]) ? '' : '(?<![\\p{L}\\p{N}])';
  const post = /\d$/.test(v) ? '(?!\\d)' : NO_SPACE_SCRIPT.test(v.at(-1)) ? '' : '(?![\\p{L}\\p{N}])';
  return new RegExp(`${pre}${esc(v)}${post}`, flags);
}
// Round 21 (ruling 6): a 143 KB note took 9.4 s, most of it here. Every value sealed earlier in the run (thousands of MRNs and
// phones in a long note) was searched for with its own regex over the whole text: values x length. Now the text's letter runs and
// digit runs are indexed once (per text, a small cache), and a value is tried only where a run equal to its first run starts, with
// the same whole-word regex anchored there (sticky). A value whose first character is not a letter or digit, or is in a script
// written without spaces, keeps the full scan. Same matches, linear in practice.
const RUN_INDEX = new Map();
function runIndex(text) {
  let ix = RUN_INDEX.get(text);
  if (ix) return ix;
  ix = new Map();
  for (const m of text.matchAll(/\p{L}+|\p{N}+/gu)) { const k = m[0].toLowerCase(); const a = ix.get(k); if (a) a.push(m.index); else ix.set(k, [m.index]); }
  if (RUN_INDEX.size >= 4) RUN_INDEX.delete(RUN_INDEX.keys().next().value);
  RUN_INDEX.set(text, ix);
  return ix;
}
const TERM_RUNS = new Map();
const termRuns = t => { let r = TERM_RUNS.get(t); if (!r) { if (TERM_RUNS.size > 50_000) TERM_RUNS.clear(); r = [...t.matchAll(/\p{L}+|\p{N}+/gu)].map(m => [m[0].toLowerCase(), m.index]); TERM_RUNS.set(t, r); } return r; };
const STICKY = new Map();
function stickyWordRe(t, flags) {
  const key = flags + '\u0000' + t;
  let re = STICKY.get(key);
  if (!re) { if (STICKY.size > 50_000) STICKY.clear(); re = wordRe(t, flags.replace('g', '') + 'y'); STICKY.set(key, re); }
  return re;
}
// A long term list (every value sealed earlier in the run) is indexed once per list by each term's longest letter / digit run, so a
// text is read once and only the terms whose key occurs in it are tried (the list was walked once per 4 KB chunk before: terms x
// chunks). `entries`: [{ t, type }]. Results come back grouped by term, in list order, as the per-term scan gave them.
const TERM_INDEX = new WeakMap();
function termIndexOf(list, key, build) {
  let byFlags = TERM_INDEX.get(list);
  if (!byFlags) { byFlags = new Map(); TERM_INDEX.set(list, byFlags); }
  let idx = byFlags.get(key);
  if (idx) return idx;
  idx = { byKey: new Map(), rest: [] };
  const seen = new Set(), ci = !key.endsWith('|gu');
  // a digit run is the most telling key (an id's number), then the longest letter run
  const score = r => r[0].length + (/^\p{N}/u.test(r[0]) ? 100 : 0);
  build().forEach((e, order) => {
    const t = String(e.t || '').trim();
    if (t.length < 2) return;
    // the same term twice gives the same matches (the first one's type wins a tie, as before): it is tried once
    const dk = ci ? t.toLowerCase() : t;
    if (seen.has(dk)) return;
    seen.add(dk);
    const runs = NO_SPACE_SCRIPT.test(t) ? [] : termRuns(t);
    if (!runs.length) { idx.rest.push({ t, type: e.type, order }); return; }
    let best = runs[0];
    for (const r of runs) if (score(r) >= score(best)) best = r;
    const b = idx.byKey.get(best[0]);
    const ent = { t, type: e.type, order, off: best[1], ascii: ASCII_TERM.test(t), k: ci ? t.toLowerCase() : t };
    if (b) b.push(ent); else idx.byKey.set(best[0], [ent]);
  });
  byFlags.set(key, idx);
  return idx;
}
const ASCII_TERM = /^[ -~]+$/;
const LN = /[\p{L}\p{N}]/u;
/** wordRe's boundaries for an ASCII term at [a, b): no digit beside a digit end, no letter or digit beside a letter end. A
 *  neighbour is read as a whole code point (a surrogate pair is one letter). */
const asciiBounds = (text, a, b, t) => {
  const prev = a > 0 ? String.fromCodePoint(text.codePointAt(a - 1) >= 0xdc00 && text.codePointAt(a - 1) <= 0xdfff && a > 1 ? text.codePointAt(a - 2) : text.codePointAt(a - 1)) : '';
  const next = b < text.length ? String.fromCodePoint(text.codePointAt(b)) : '';
  if (/^\d/.test(t) ? /\d/.test(prev) : (prev && LN.test(prev))) return false;
  if (/\d$/.test(t) ? /\d/.test(next) : (next && LN.test(next))) return false;
  return true;
};
function indexedTermSpans(text, idx, flags) {
  const out = [], ci = flags.includes('i');
  for (const e of idx.rest) for (const m of text.matchAll(wordRe(e.t, flags))) out.push({ start: m.index, end: m.index + m[0].length, type: e.type, value: m[0], order: e.order });
  for (const m of text.matchAll(/\p{L}+|\p{N}+/gu)) {
    const bucket = idx.byKey.get(m[0].toLowerCase());
    if (!bucket) continue;
    for (const e of bucket) {
      const p = m.index - e.off;
      if (p < 0) continue;
      // an ASCII term is compared directly (compiling thousands of case-insensitive Unicode regexes was most of the time)
      if (e.ascii) {
        const seg = text.slice(p, p + e.t.length);
        if ((ci ? seg.toLowerCase() : seg) !== e.k || !asciiBounds(text, p, p + e.t.length, e.t)) continue;
        out.push({ start: p, end: p + e.t.length, type: e.type, value: seg, order: e.order });
        continue;
      }
      const re = stickyWordRe(e.t, flags);
      re.lastIndex = p;
      const mm = re.exec(text);
      if (mm) out.push({ start: p, end: p + mm[0].length, type: e.type, value: mm[0], order: e.order });
    }
  }
  out.sort((a, b) => a.order - b.order || a.start - b.start);
  // one term's matches do not overlap each other (as a global regex scan gives them)
  const kept = [];
  for (const sp of out) { const last = kept.at(-1); if (last && last.order === sp.order && sp.start < last.end) continue; kept.push(sp); }
  return kept.map(({ order, ...sp }) => sp);
}
/** Spans of the run's typed values ([{ value, type }]), each under its own type. */
function typedSpans(text, typed) {
  if (typed.length > 8) return indexedTermSpans(text, termIndexOf(typed, 'typed', () => typed.map(v => ({ t: v.value, type: v.type }))), 'giu');
  return typed.flatMap(({ value, type }) => termSpans(text, [value], type));
}
function termSpans(text, terms, type, flags = 'giu') {
  const out = [];
  if (!terms.length) return out;
  if (terms.length > 8) return indexedTermSpans(text, termIndexOf(terms, `${type}|${flags}`, () => terms.map(t => ({ t, type }))), flags);
  const ix = text.length > 2000 ? runIndex(text) : null;
  for (const term of terms) {
    const t = String(term || '').trim();
    if (t.length < 2) continue;
    // the anchor: the term's rarest letter / digit run (each run of a whole-word match is a whole run of the text there)
    let at = null, off = 0, none = false;
    if (ix && !NO_SPACE_SCRIPT.test(t)) {
      for (const [k, i] of termRuns(t)) {
        const pos = ix.get(k);
        if (!pos) { none = true; break; }
        if (!at || pos.length < at.length) { at = pos; off = i; }
      }
    }
    if (none) continue;
    if (!at) {
      const re = wordRe(t, flags);
      for (const m of text.matchAll(re)) out.push({ start: m.index, end: m.index + m[0].length, type, value: m[0] });
      continue;
    }
    const re = stickyWordRe(t, flags);
    let last = -1;
    for (const q of at) {
      const p = q - off;
      if (p < 0 || p < last) continue;
      re.lastIndex = p;
      const m = re.exec(text);
      if (m) { out.push({ start: p, end: p + m[0].length, type, value: m[0] }); last = p + m[0].length; }
    }
  }
  return out;
}

/** A subject (string, or { name, aliases }) as the name terms to seal: the whole name and each part of 3+ letters.
 *  With `variants`, also the nicknames and cognates of each first name (Roberto -> Bob, Bobby, Beto …, round-4 S1) and
 *  the initials ("R.A."); see subjectNameTerms for which of those must be capitalised to match. */
export function subjectTerms(subject, { variants = false } = {}) {
  return subjectNameTerms(subject, { variants }).flatMap(x => x.terms);
}
/** `[{ terms, capOnly }]`: capOnly terms (short or common-word nicknames such as "Rob", "Will", "Pat") match only when
 *  written with a capital, so "rob" the verb and "will" the auxiliary stay as they are. */
export function subjectNameTerms(subject, { variants = false } = {}) {
  if (!subject) return [];
  const names = typeof subject === 'string' ? [subject] : [subject.name, ...(Array.isArray(subject.aliases) ? subject.aliases : [])];
  const out = new Set(), cap = new Set();
  for (const n of names.filter(Boolean).map(String)) {
    const full = n.trim().replace(/\s+/g, ' ');
    if (full.length >= 2) out.add(full);
    // round-10 (A7): "Lindqvist-Amari" is also written "lindqvist amari" and "Lindqvist" / "Amari" alone
    if (/[-‐‑–]/.test(full)) { out.add(full.replace(/[-‐‑–]+/g, ' ')); for (const h of full.split(/[\s\-‐‑–]+/)) if (h.replace(/\.$/, '').length >= 3 && !NOT_NAME.has(h)) out.add(h.replace(/\.$/, '')); }
    const parts = full.split(' ');
    for (const part of parts) if (part.replace(/\.$/, '').length >= 3 && !NOT_NAME.has(part)) out.add(part.replace(/\.$/, ''));
    if (!variants) continue;
    for (const part of parts.slice(0, Math.max(1, parts.length - 1))) {
      for (const v of nameVariants(part.replace(/\.$/, ''))) {
        const lower = v.toLowerCase();
        if (v.length <= 3 || COMMON.has(lower) || NAME_LIKE_COMMON.has(lower) || FUNCTION_WORDS.has(lower) || CLINICAL_TERMS.has(lower)) cap.add(v); else out.add(v);
      }
    }
    for (const ini of initialsOf(full)) cap.add(ini);
  }
  for (const c of cap) out.delete(c);
  return [{ terms: [...out], capOnly: false }, { terms: [...cap], capOnly: true }];
}

// a card word shortly before a number: then a 13-digit number is treated as a card whatever it looks like
const CARD_CTX = /\b(?:card|credit|debit|visa|master\s*card|amex|american\s+express|discover|cc|cvv|cvc|expiry|expiration|payment|pay|tarjeta|cr[ée]dito|d[ée]bito)\b/i;
/** A Luhn-passing CARD span that is really a millisecond timestamp ("task:1796614474320" in a memory line): 13 bare
 *  digits between 1e12 and 4e12 (2001 to 2096) with no card word in the 40 characters before it. 13-digit card numbers
 *  are Visa (they begin with 4), so no real card is in that range; 15-19 digit cards are never touched. Until
 *  2026-12-08 every memory line's timestamp was sealed as a CARD. */
function epochMsNotCard(text, sp) {
  if (sp.type !== 'CARD') return false;
  const v = String(sp.value);
  if (!/^\d{13}$/.test(v)) return false;
  const n = Number(v);
  if (n < 1e12 || n >= 4e12) return false;
  return !CARD_CTX.test(text.slice(Math.max(0, sp.start - 40), sp.start));
}

/**
 * Every sensitive span in `text`, non-overlapping (the longer span wins).
 * @param mode   'pii' | 'phi' — phi adds every full date and the clinical term list
 * @param terms  extra literal values to seal as NAME (the run's subject)
 */
// ---- round-11 audit (2026-12-09): MR# numbers, UK National Insurance numbers, Korean resident registration numbers, Chinese
// national ID numbers, GPS coordinates, ids in a URL path, Australian Medicare numbers, UK postcodes, names written in Chinese,
// Arabic and (lower case) Latin after a patient word, and diagnoses written in Japanese, Chinese, Arabic and Russian reached the
// model (14 of 46 probes leaked). Every pattern is linear: fixed-width windows, bounded repeats, no nested quantifiers.
const NI_LABEL = /(?:\bNI\b|\bNINO\b|\bNIN\b|national\s+insurance|\bN\.I\.)/i;
const NINO = /(?<![\p{L}\p{N}])([A-Za-z]{2})[ -]?(\d{2})[ -]?(\d{2})[ -]?(\d{2})[ -]?([A-Da-d])(?![\p{L}\p{N}])/gu;
const ninoPrefixValid = p => /^[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z]$/.test(p) && !/^(?:BG|GB|NK|KN|TN|NT|ZZ)$/.test(p);
const KR_LABEL = /(?:주민|등록번호|\bRRN\b|resident\s+registration)/i;
const KR_RRN = /(?<![\p{L}\p{N}-])(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])([- ]?)([1-8])(\d{6})(?![\p{L}\p{N}])/gu;
const CN_LABEL = /(?:身份证|身分证|居民身份|公民身份|\bID\s*card\b|identity\s+(?:card|number)|national\s+id|\bPRC\s+id\b)/i;
const CN_ID = /(?<![A-Za-z\d])([1-9]\d{5})((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(\d{3})([\dXx])(?![A-Za-z\d])/gu;
/** Chinese resident ID check character (ISO 7064 MOD 11-2). */
export function cnIdValid(v) {
  const s = String(v).toUpperCase();
  if (!/^\d{17}[\dX]$/.test(s)) return false;
  const W = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  let sum = 0; for (let i = 0; i < 17; i++) sum += Number(s[i]) * W[i];
  return '10X98765432'[sum % 11] === s[17];
}
/** Korean resident registration number check digit (numbers issued before October 2020 carry one). */
export function krRrnValid(d13) {
  const s = String(d13).replace(/\D/g, '');
  if (s.length !== 13) return false;
  const W = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5];
  let sum = 0; for (let i = 0; i < 12; i++) sum += Number(s[i]) * W[i];
  return (11 - (sum % 11)) % 10 === Number(s[12]);
}
const GPS = /(?<![\d.])([+-]?\d{1,2}\.\d{4,})\s{0,2},\s{0,2}([+-]?\d{1,3}\.\d{4,})(?![\d.])/g;
const URL_ID = /\/(?:patients?|members?|mrn|charts?|encounters?|beneficiar(?:y|ies)|subscribers?|clients?|customers?|medical-?records?)\/([A-Za-z0-9_-]{4,40})(?![A-Za-z0-9_-])/gi;
const AU_MEDICARE = /(?<![\p{L}\p{N}])([2-6]\d{3})[ -]?(\d{5})(?:[ -]?(\d))?(?![\p{L}\p{N}])/gu;
const AU_LABEL = /(?:medicare|\bIHI\b|individual\s+healthcare\s+identifier|centrelink)/i;
/** Australian Medicare number: first digit 2-6, the 9th digit is a check digit (weights 1,3,7,9,1,3,7,9 over the first 8, mod 10). */
export function auMedicareValid(d9) {
  const s = String(d9).replace(/\D/g, '');
  if (s.length < 9 || !/^[2-6]/.test(s)) return false;
  const W = [1, 3, 7, 9, 1, 3, 7, 9];
  let sum = 0; for (let i = 0; i < 8; i++) sum += Number(s[i]) * W[i];
  return sum % 10 === Number(s[8]);
}
const POSTCODE_CTX = /(?:address|\blives?\b|\bliving\b|resides?|resident|\bhome\b|wohnt|wohnhaft|\bvive\b|habite|domicil|direcci[oó]n|adresse|indirizzo)[^.\n]{0,30}$/i;
const UK_POSTCODE = /(?<![\p{L}\p{N}-])([A-Z]{1,2}\d[A-Z\d]?) ?(\d[ABD-HJLNP-UW-Z]{2})(?![\p{L}\p{N}])/gu;
const ZH_BARE_NAME = /(?:患者|病人|病患|就诊人|受检者|家属|联系人|客户|顾客)\s*[:：]?\s*([一-鿿]{2,3})/gu;
// a third character that is a verb or particle ("患者李明想改约": the name is 李明)
const ZH_VERBISH = new Set('想要的是了在来去要需请问被将会能可也都就还有和与及已今昨正曾刚又再很太最更没不别应该得到从对给把让叫说看做打买取拿换改约'.split(''));
const ZH_NOT_NAME = /^(?:方便|高血|白血|高烧|白细|金额|白天|白内|石膏|田径|于是|任何|白色|上午|上班|石油|金融|周围|周末|方式|方法|方案|范围|熊猫|谢谢|史上|万一|向导|白班)/;
const LEAD_HYPHEN = /(?<![\p{L}\p{N}])(?:patient|paciente|patiente?|client|customer|member|caller|guest|resident|mr|mrs|ms|miss|dr|sr|sra)\.?[ 	]+(\p{Lu}[\p{Ll}'’]{2,}(?:-\p{Lu}[\p{Ll}'’]{2,}){1,3})(?![\p{L}\p{N}])/giu;
const AR_LABELS = String.raw`(?:المريض|المريضه|المريضة|المراجع|المراجعه|المراجعة|السيد|السيده|السيدة|الدكتور|الدكتوره|الدكتورة|اسمي|اسمه|اسمها|الاسم|باسم|مريضي|مريضتي|ابني|ابنتي|زوجي|زوجتي)`;
const AR_WORD = String.raw`[ء-يٱ-ۓ][ء-يٱ-ۓً-ٟ]*`;
const AR_NAME = new RegExp(String.raw`(?<![ء-ي])${AR_LABELS}[ \t]*[:：]?[ \t]+(${AR_WORD}(?:[ \t]+${AR_WORD}){0,2})`, 'gu');
const AR_STOP = new Set('يطلب تطلب يريد تريد في من على الى إلى عن مع هل لدي لديه لديها عنده عندها مصاب مصابة يعاني تعاني يحتاج تحتاج يرغب ترغب اتصل اتصلت جاء جاءت قال قالت كان كانت يوجد موجود موجودة هنا هناك اليوم غدا الان الآن جدا فقط ايضا أيضا لم لن لا ما قد و او أو ثم بعد قبل حول عند بدون ب ل ك ف يستطيع تستطيع يمكن يجب هو هي هذا هذه ذلك'.split(' '));
const AR_PARTICLE = new Set(['بن', 'ابن', 'بنت', 'ابو', 'أبو', 'ام', 'أم', 'عبد', 'بو']);
const arPlain = w => w.replace(/[ً-ٟ]/g, '');
const LOWER_LABEL = /(?<![\p{L}\p{N}])(?:patient|client|customer|caller|member|subscriber|guest|resident|mr|mrs|ms|miss|mx|dr|paciente|cliente|name|nombre)\.?[ \t]*[:\-]?[ \t]+(\p{Ll}[\p{L}'’-]*(?:[ \t]+\p{Ll}[\p{L}'’-]*){1,2})/giu;
const LOWER_NOT_NAME = new Set('wants needs asked asks says said calls called calling requests requested reports reported complains presents denies states stated lives works visits visited came comes goes went phoned emailed texted wrote writes sent sends got gets wishes would likes loves prefers insists mentions mentioned notes noted reminds forgot remembers thinks feels felt seems looks looked sounds returns returned arrives arrived confirms confirmed cancels cancelled canceled moves moved booked books joined joins left leaves paid pays owes owed received receives refuses refused agrees agreed declined declines chest pain back head leg arm stomach throat knee neck hip foot hand eye eyes ear ears skin rash fever cough cold flu'.split(' '));
const LOWER_PARTICLE = new Set(['de', 'del', 'la', 'le', 'van', 'von', 'der', 'den', 'di', 'da', 'bin', 'ibn', 'al', 'el', 'dos', 'das', 'du', 'ter', 'ten', 'mac', 'mc']);
const lowerNameWord = w => w.length >= 3 && isNameWord(w) && !LOWER_NOT_NAME.has(w.toLowerCase()) && !/(?:ed|ing|ly)$/i.test(w);
// diagnoses and medicines in scripts the word lists above do not read: Japanese and Chinese (substring match, no spaces),
// Arabic (prefix letters stick to the word), Russian (case endings)
const CLIN_CJK_TERMS = ['統合失調症', '糖尿病', '高血圧', 'うつ病', '鬱病', '認知症', 'てんかん', '喘息', '心不全', '脳卒中', '脳梗塞', '心筋梗塞', '肝炎', '結核', 'エイズ', '乳がん', '肺がん', '胃がん', '大腸がん', '前立腺がん', '白血病', 'リンパ腫', '双極性障害', 'パーキンソン病', 'アルツハイマー', '不妊症', 'リスペリドン', 'インスリン', 'メトホルミン',
  '乳腺癌', '癌症', '肺癌', '胃癌', '肝癌', '结肠癌', '前列腺癌', '宫颈癌', '高血压', '抑郁症', '精神分裂症', '精神分裂', '艾滋病', '肺结核', '结核病', '乙肝', '甲肝', '丙肝', '癫痫', '哮喘', '心脏病', '心力衰竭', '心衰', '中风', '脑梗', '心肌梗', '淋巴瘤', '阿尔茨海默', '老年痴呆', '帕金森', '怀孕', '不孕', '双相情感障碍', '双相障碍', '焦虑症', '强迫症', '自闭症', '厌食症', '胰岛素', '二甲双胍', '艾滋', '癌'];
const CLIN_CJK_RE = new RegExp([...new Set(CLIN_CJK_TERMS)].sort((a, b) => b.length - a.length).join('|'), 'gu');
const CLIN_AR_RE = /(?:ال)?(?:سرطان|ضغط الدم|السكري|مرض السكر|داء السكري|الربو|الاكتئاب|اكتئاب|الفصام|انفصام|الايدز|الإيدز|نقص المناعة|التهاب الكبد|الصرع|الزهايمر|السكتة|الجلطة|الانسولين|الأنسولين|ميتفورمين|اللوكيميا|ابيضاض الدم|ثنائي القطب|مرض السل|السل الرئوي|الفشل الكلوي|فشل كلوي|الفشل القلبي)/gu;
const CLIN_RU_RE = /(?<![\p{L}\p{N}])(?:ВИЧ(?:-\p{L}+)?|СПИД\p{L}{0,3}|рак(?:а|у|ом|е|и)?(?![\p{L}])|онколог\p{L}{0,8}|опухол\p{L}{0,4}|диабет\p{L}{0,5}|гипертони\p{L}{0,4}|гипертонич\p{L}{0,5}|астм\p{L}{0,4}|депресси\p{L}{0,4}|шизофрени\p{L}{0,4}|биполярн\p{L}{0,4}(?: расстройств\p{L}{0,4})?|эпилепси\p{L}{0,4}|инсульт\p{L}{0,4}|инфаркт\p{L}{0,4}|гепатит\p{L}{0,3}|туберкулёз\p{L}{0,3}|туберкулез\p{L}{0,3}|деменци\p{L}{0,4}|альцгеймер\p{L}{0,3}|лейкоз\p{L}{0,3}|лейкеми\p{L}{0,3}|лимфом\p{L}{0,3}|беременн\p{L}{0,5}|бесплоди\p{L}{0,3}|аутизм\p{L}{0,3}|инсулин\p{L}{0,4}|метформин\p{L}{0,3}|эндометриоз\p{L}{0,3}|меланом\p{L}{0,3}|тревожн\p{L}{0,4} расстройств\p{L}{0,4}|антидепрессант\p{L}{0,4}|химиотерапи\p{L}{0,3})/giu;
function r11Spans(s, mode, names = true, found = []) {
  const out = [];
  const win = start => s.slice(Math.max(0, start - LABEL_WINDOW), start);
  const push = (start, end, type) => out.push({ start, end, type, value: s.slice(start, end) });
  // "MR# 00491827": the label is MR#, MR No. or MR number
  if (/MR/i.test(s)) for (const m of s.matchAll(/\bMR\s?(?:#|no\.?|number)\s*[:#]?\s*([A-Z]{0,3}-?\d[\d-]{3,})\b/gi)) { const st = m.index + m[0].length - m[1].length; push(st, st + m[1].length, 'MRN'); }
  // UK National Insurance number: valid prefix letters, or any two letters beside an NI label
  if (/\d{2}[ -]?\d{2}[ -]?[A-Da-d](?![\p{L}\p{N}])/u.test(s)) for (const m of s.matchAll(NINO)) {
    if (NI_LABEL.test(win(m.index)) || (/^[A-Z]{2}$/.test(m[1]) && ninoPrefixValid(m[1]) && m[0].length >= 9)) push(m.index, m.index + m[0].length, 'SSN');
  }
  // Korean resident registration number (6 digits that are a date, a sex / century digit, 6 more) and Chinese national ID (18 characters)
  if (/\d{6}[- ]?[1-8]\d{6}/.test(s)) for (const m of s.matchAll(KR_RRN)) {
    if (m[4] === '-' || KR_LABEL.test(win(m.index)) || krRrnValid(m[1] + m[2] + m[3] + m[5] + m[6])) push(m.index, m.index + m[0].length, 'SSN');
  }
  if (/\d{17}[\dXx]/.test(s)) for (const m of s.matchAll(CN_ID)) {
    if (CN_LABEL.test(win(m.index)) || cnIdValid(m[0])) push(m.index, m.index + m[0].length, 'SSN');
  }
  // GPS coordinates: both parts with 4+ decimals, inside the valid ranges
  if (/\d\.\d{4}/.test(s)) for (const m of s.matchAll(GPS)) { if (Math.abs(parseFloat(m[1])) <= 90 && Math.abs(parseFloat(m[2])) <= 180) push(m.index, m.index + m[0].length, 'ADDRESS'); }
  // a patient / member / chart id inside a URL path
  if (/\/[A-Za-z-]{3,20}\/[A-Za-z0-9_-]{4}/.test(s)) for (const m of s.matchAll(URL_ID)) { const id = m[1]; if (/\d/.test(id)) { const st = m.index + m[0].length - id.length; push(st, st + id.length, 'MRN'); } }
  // Australian Medicare: beside its label in any shape that fits, else with a valid check digit
  if (/[2-6]\d{3}[ -]?\d{5}/.test(s)) for (const m of s.matchAll(AU_MEDICARE)) {
    if (AU_LABEL.test(win(m.index)) || (auMedicareValid(m[1] + m[2]) && !(NOT_PHI_CTX.test(win(m.index)) && !nearHealth(s, m.index)))) push(m.index, m.index + m[0].length, 'MRN');
  }
  // UK postcode, upper case ("NW1 6XE", "SW1A 1AA"): sealed when it belongs to a person's address (right after a street address
  // and a town, or after "address", "lives at", "home" ...). A bare "postcode SW1A 1AA" stays (round 8: a clinic's own postcode).
  if (/[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}/.test(s)) for (const m of s.matchAll(UK_POSTCODE)) {
    const near = found.some(f => f.type === 'ADDRESS' && f.end <= m.index && m.index - f.end <= 48 && /^[\p{L}\p{N}'’.,;\- 	]*$/u.test(s.slice(f.end, m.index)) && !/[.;]\s/.test(s.slice(f.end, m.index)));
    if (near || POSTCODE_CTX.test(win(m.index))) push(m.index, m.index + m[0].length, 'ADDRESS');
  }
  if (names) {
    // Chinese: a patient word, then 2-3 characters that start with a common surname ("患者李明想改约" -> 李明)
    if (/[一-鿿]/.test(s)) for (const m of s.matchAll(ZH_BARE_NAME)) {
      let v = m[1];
      if (!ZH_SURNAMES.has(v[0]) || ZH_NOT_NAME.test(v) || CJK_NOT_NAME.has(v)) continue;
      if (v.length === 3 && ZH_VERBISH.has(v[2])) v = v.slice(0, 2);
      const st = m.index + m[0].length - m[1].length; push(st, st + v.length, 'NAME');
    }
    // a hyphenated surname after a patient word or a title: "Patient Okonkwo-Adeyemi", "Paciente García-Márquez"
    if (/\p{Lu}[\p{Ll}'’]+-\p{Lu}/u.test(s)) for (const m of s.matchAll(LEAD_HYPHEN)) {
      if (m[1].split('-').every(w => isNameWord(w))) { const st = m.index + m[0].length - m[1].length; push(st, st + m[1].length, 'NAME'); }
    }
    // Arabic: a patient / name word, then the given name and the family name ("المريض محمد الراشد يطلب موعدا" -> محمد الراشد)
    if (/[ء-ي]/.test(s)) for (const m of s.matchAll(AR_NAME)) {
      const ws = m[1].split(/[ \t]+/), take = [];
      for (let i = 0; i < ws.length && take.length < 3; i++) {
        const w = arPlain(ws[i]);
        if (AR_STOP.has(w) || w.length < 2) break;
        if (i === 0 && w.startsWith('ال') && w.length > 3) break;   // "المريض الجديد": a noun, not a given name
        take.push(ws[i]);
        // two words are a name; a third only after a particle (بن علي, عبد الله)
        if (take.length === 2 && !AR_PARTICLE.has(arPlain(take[0])) && !AR_PARTICLE.has(arPlain(take[1]))) break;
      }
      if (!take.length) continue;
      const v = take.join(' '), st = m.index + m[0].length - m[1].length; push(st, st + v.length, 'NAME');
    }
    // a lower-case full name after a patient / client / name word ("patient ngozi okafor-adeyemi has diabetes")
    if (/[ \t]\p{Ll}/u.test(s)) for (const m of s.matchAll(LOWER_LABEL)) {
      const ws = m[1].split(/[ \t]+/), take = [];
      for (let i = 0; i < ws.length; i++) {
        const w = ws[i];
        if (lowerNameWord(w) || (i === 1 && LOWER_PARTICLE.has(w) && ws[2] && lowerNameWord(ws[2]))) take.push(w); else break;
      }
      if (take.length < 2) continue;
      const v = take.join(' '), st = m.index + m[0].length - m[1].length; push(st, st + v.length, 'NAME');
    }
  }
  if (mode === 'phi') {
    if (/[぀-ヿ㐀-鿿]/.test(s)) for (const m of s.matchAll(CLIN_CJK_RE)) push(m.index, m.index + m[0].length, 'CLINICAL');
    if (/[ء-ي]/.test(s)) for (const m of s.matchAll(CLIN_AR_RE)) push(m.index, m.index + m[0].length, 'CLINICAL');
    if (/[Ѐ-ӿ]/.test(s)) for (const m of s.matchAll(CLIN_RU_RE)) push(m.index, m.index + m[0].length, 'CLINICAL');
  }
  return out;
}
// ---- round-16 audit (2026-12-11): a New Zealand NHI number ("NHI ZAC5361"), a Canadian postal code with its city ("221 Rue
// Sainte-Catherine, Montréal QC H2X 1L4") and a US ZIP with its city ("4417 N Kedzie Ave Apt 3B, Chicago IL 60625") reached the
// model in clear: the street was sealed, the locality after it was not. HIPAA Safe Harbor counts the city and the ZIP code of an
// address as identifiers. Linear like the rest: fixed-width windows, sticky matches of bounded length at each address end.
const NHI_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';   // I and O are never used; A=1 … Z=24
const NHI = /(?<![\p{L}\p{N}])([A-HJ-NP-Za-hj-np-z]{3})[ -]?(\d{2}(?:\d{2}|[A-HJ-NP-Za-hj-np-z]{2}))(?![\p{L}\p{N}])/gu;
const NHI_LABEL = /(?:\bNHI\b|national\s+health\s+index)[^\n]{0,16}$/i;
/** New Zealand NHI check character: AAANNNC (weights 7..2, mod 11, check digit 11 - r, 10 -> 0) or AAANNAX (mod 23, check letter 23 - r). */
export function nzNhiValid(v) {
  const s = String(v || '').toUpperCase().replace(/[ -]/g, '');
  if (!/^[A-HJ-NP-Z]{3}\d{2}(?:\d{2}|[A-HJ-NP-Z]{2})$/.test(s)) return false;
  const val = c => (/\d/.test(c) ? Number(c) : NHI_LETTERS.indexOf(c) + 1);
  let sum = 0; for (let i = 0; i < 6; i++) sum += val(s[i]) * (7 - i);
  if (/\d/.test(s[6])) { const r = sum % 11; if (r === 0) return false; const c = (11 - r) % 10; return c === Number(s[6]); }
  const r = sum % 23; if (r === 0) return false;
  return NHI_LETTERS[23 - r - 1] === s[6];
}
const US_STATES = 'AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|PR|RI|SC|SD|TN|TX|UT|VT|VA|VI|WA|WV|WI|WY|GU';
const CA_PROVS = 'AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT';
const CA_POSTAL_SRC = String.raw`[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z] ?\d[ABCEGHJ-NPRSTV-Z]\d`;
const CA_POSTAL = new RegExp(String.raw`(?<![\p{L}\p{N}])${CA_POSTAL_SRC}(?![\p{L}\p{N}])`, 'gu');
const ZIP_SRC = String.raw`\d{5}(?:-\d{4})?`;
const CITY_SRC = String.raw`\p{Lu}[\p{L}'’.-]{1,24}(?:[ \t]+\p{Lu}[\p{L}'’.-]{1,24}){0,2}`;
// the locality right after a sealed street address: ", City[,] ST 12345", ", City QC H2X 1L4", ", City" at the end of the line
const ADDR_TAIL = new RegExp(String.raw`[ \t]{0,3},?[ \t]{0,3}(${CITY_SRC})?[ \t]{0,3},?[ \t]{0,3}(?:(?:${US_STATES})\.?,?[ \t]{1,3}${ZIP_SRC}|(?:${CA_PROVS})\.?,?[ \t]{1,3}${CA_POSTAL_SRC}|${CA_POSTAL_SRC}|${ZIP_SRC})(?![\p{L}\p{N}])`, 'uy');
const ADDR_TAIL_CITY = new RegExp(String.raw`[ \t]{0,3},[ \t]{0,3}(${CITY_SRC})(?=[ \t]*(?:[.;!?\n\r]|$))`, 'uy');
const NOT_CITY = new Set('apt apartment suite ste unit floor fl room rm building bldg thanks thank please regards cheers monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december today tomorrow yesterday tonight ok okay yes no and or but the'.split(' '));
// a city, state and ZIP (or province and postal code) said with a home / address word, not after a street: "I live in Vancouver, BC V6B 4Y8"
const CITY_ST_ZIP = new RegExp(String.raw`(?<![\p{L}\p{N}])(${CITY_SRC}),?[ \t]{1,3}(?:(?:${US_STATES})\.?,?[ \t]{1,3}${ZIP_SRC}|(?:${CA_PROVS})\.?,?[ \t]{1,3}${CA_POSTAL_SRC})(?![\p{L}\p{N}])`, 'gu');
const PERSON_ZIP_CTX = /\b(?:my|his|her|their|our|the patient'?s|patient'?s|home)\s+(?:zip(?:\s*code)?|postal\s*code|post\s*code|postcode)\b[^.\n]{0,14}$/i;
const ZIP_BARE = /(?<![\p{L}\p{N}-])\d{5}(?:-\d{4})?(?![\p{L}\p{N}]|-\d)/gu;
function r16Spans(s, mode, found = []) {
  const out = [];
  const win = start => s.slice(Math.max(0, start - LABEL_WINDOW), start);
  const push = (start, end, type) => out.push({ start, end, type, value: s.slice(start, end) });
  const ctx = start => POSTCODE_CTX.test(win(start)) || PERSON_ZIP_CTX.test(win(start));
  // NZ NHI: beside its label in any case; bare, upper case, with a valid check character, in phi mode, not after an order / sku word
  if (/[A-Za-z]{3}[ -]?\d{2}/.test(s)) for (const m of s.matchAll(NHI)) {
    const lab = NHI_LABEL.test(win(m.index));
    if (lab || (mode === 'phi' && m[1] === m[1].toUpperCase() && nzNhiValid(m[1] + m[2]) && !NOT_PHI_CTX.test(win(m.index)) && !/\b(?:flight|flt|train|bus|route|gate|seat)\b[^\n]{0,10}$/i.test(win(m.index)))) push(m.index, m.index + m[0].length, 'MRN');
  }
  // the locality after each sealed street address (each sticky match is bounded, so this stays linear in the address count)
  for (const f of found) {
    if (f.type !== 'ADDRESS' || f.end >= s.length) continue;
    ADDR_TAIL.lastIndex = f.end;
    let m = ADDR_TAIL.exec(s);
    if (m) { const lead = m[0].match(/^[ \t,]*/)[0].length; push(f.end + lead, f.end + m[0].length, 'ADDRESS'); continue; }
    ADDR_TAIL_CITY.lastIndex = f.end;
    m = ADDR_TAIL_CITY.exec(s);
    if (m && !m[1].split(/[ \t]+/).some(w => NOT_CITY.has(w.toLowerCase().replace(/[.'’]+$/, '')))) { const st = f.end + m[0].indexOf(m[1]); push(st, st + m[1].length, 'ADDRESS'); }
  }
  // a city + state + ZIP or city + province + postal code said with a home / address word
  if (/[A-Z]{2}\.?,?[ \t]{1,3}(?:\d{5}|[A-Z]\d[A-Z])/.test(s)) for (const m of s.matchAll(CITY_ST_ZIP)) {
    if (ctx(m.index)) push(m.index, m.index + m[0].length, 'ADDRESS');
  }
  // a Canadian postal code: after a province code, near a sealed address, or with a home / address word (a bare "postal code K1A 0B1" stays)
  if (/[A-Z]\d[A-Z] ?\d[A-Z]\d/.test(s)) for (const m of s.matchAll(CA_POSTAL)) {
    const before = win(m.index);
    if (new RegExp(String.raw`(?:^|[^\p{L}])(?:${CA_PROVS})\.?,?[ \t]{1,3}$`, 'u').test(before) || ctx(m.index)) push(m.index, m.index + m[0].length, 'ADDRESS');
  }
  // a bare US ZIP / ZIP+4 with a home / address word ("my zip code is 60625", "lives in 60625"); never a bare five-digit number
  if (/\d{5}/.test(s)) for (const m of s.matchAll(ZIP_BARE)) { if (ctx(m.index)) push(m.index, m.index + m[0].length, 'ADDRESS'); }
  return out;
}
/** A name span that stops at a hyphen grows over the rest of the hyphenated name ("Okonkwo" of "Okonkwo-Adeyemi"). */
function growHyphenNames(s, spans) {
  for (const sp of spans) {
    if (sp.type !== 'NAME') continue;
    let end = sp.end, start = sp.start, guard = 0;
    while (guard++ < 4 && s[end] === '-' && /\p{L}/u.test(s[end + 1] || '')) { let e = end + 1; while (e < s.length && /[\p{L}'’]/u.test(s[e])) e++; end = e; }
    guard = 0;
    while (guard++ < 4 && start >= 2 && s[start - 1] === '-' && /\p{L}/u.test(s[start - 2] || '')) { let b = start - 2; while (b > 0 && /[\p{L}'’]/u.test(s[b - 1])) b--; start = b; }
    if (end !== sp.end || start !== sp.start) { sp.start = start; sp.end = end; sp.value = s.slice(start, end); }
  }
}

// ---- round-8 security audit (2026-12-08): the seal's cost grew with the square of the input and blocked the event loop
// (an 80 KB message took 12-14 s, 100 KB about 40 s). The membrane's email pattern (`\b[A-Za-z0-9._%+-]+@…`) restarts a
// scan to the end of every run of word characters, dots or dashes ("1.1.1.…", "Ab-Ab-…"), and its password lookbehind
// had an unbounded `\s*`. Detection now (1) uses the membrane's patterns with those two rewritten to be linear (email:
// the local part must start a run and is at most 64 characters; password: at most 3 spaces) and the URL bounded, and
// (2) scans text over CHUNK characters in chunks with OVERLAP characters shared between neighbours, so a pattern that
// is still super-linear costs at most a fixed amount per chunk and a value up to OVERLAP long that straddles an edge is
// still found whole in one chunk. Spans are mapped back to the full text and merged as before.
const MEMBRANE_DETECTORS = [
  ['SECRET', /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]{1,16384}?-----END [A-Z ]{0,40}PRIVATE KEY-----/g],
  ['SECRET', /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,512}\b|\bgh[pousr]_[A-Za-z0-9]{30,255}\b|\bAIza[0-9A-Za-z_-]{30,255}\b|\bxox[abpr]-[A-Za-z0-9-]{10,255}\b|\bAKIA[0-9A-Z]{16}\b/g],
  ['SECRET', /\beyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}\b/g],
  ['SECRET', /(?<=\b(?:password|passwd|passcode|pin|secret|api[_-]?key|token)[ \t]{0,3}(?:is|[:=])[ \t]{0,3}["']?)[^\s"',;]{4,256}/gi],
  ['URL', /\bhttps?:\/\/[^\s<>"')?&]{1,2048}(?:[?&][^\s<>"')?&]{0,512}){0,32}?[?&](?:token|key|sig|signature|auth|access_token|password)=[^\s<>"')]{1,2048}/gi],
  ['EMAIL', /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}\b/g],
  ['IBAN', /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b/g],
  ['CARD', /\b(?:\d[ -]?){12,18}\d\b/g],
  ['SSN', /\b\d{3}-\d{2}-\d{4}\b/g],
  ['PHONE', /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\b\d{2,4}[\s.-])\d{3,4}[\s.-]\d{3,4}\b/g],
  ['IP', /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g],
  ['PERSON', /\b(?:Dr|Mr|Mrs|Ms|Mx|Prof|Sr|Sra|Herr|Frau)\.?\s+\p{Lu}[\p{Ll}'’-]{0,40}(?:\s+\p{Lu}[\p{Ll}'’-]{0,40}){0,2}(?![\p{L}\p{N}])/gu],
  ['ADDRESS', /\b\d{1,6}\s+(?:[A-Z][a-z]{1,30}\s+){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Way|Court|Ct|Place|Pl|Terrace|Parkway|Pkwy|Highway|Hwy)\b\.?(?:,\s*[A-Z][a-z]{1,30}(?:\s+[A-Z][a-z]{1,30}){0,3})?/g],
  ['ID', /\b[A-Z]{2,5}-\d{5,40}\b/g],
  ['ID', /(?<=\b(?:account|acct|patient|customer|member|policy|case|invoice)[ \t]{0,3}(?:no\.?|number|#|id)?[ \t]{0,3}[:#]?[ \t]{0,3})\d{5,40}\b/gi],
];
const luhnOk = d => { let sum = 0, alt = false; for (let i = d.length - 1; i >= 0; i--) { let n = d.charCodeAt(i) - 48; if (alt) { n *= 2; if (n > 9) n -= 9; } sum += n; alt = !alt; } return sum % 10 === 0; };
const MEMBRANE_VALIDATE = {
  CARD: v => { const d = v.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && luhnOk(d); },
  PHONE: v => { const d = v.replace(/\D/g, ''); return d.length >= 10 && d.length <= 15; },
  IBAN: v => v.replace(/\s/g, '').length >= 15,
};
/** The membrane's detect() with linear patterns (same types, same validation, same overlap rule). */
export function detectMembrane(s, { only = null, skip = null } = {}) {
  const spans = [];
  for (const [type, re] of MEMBRANE_DETECTORS) {
    if ((only && !only.includes(type)) || (skip && skip.includes(type))) continue;
    re.lastIndex = 0;
    for (const m of s.matchAll(re)) {
      let value = m[0].trim();
      if (type === 'SECRET' || type === 'URL' || type === 'EMAIL') value = value.replace(/[.,;:!?)]+$/, '');
      if (!value || (MEMBRANE_VALIDATE[type] && !MEMBRANE_VALIDATE[type](value))) continue;
      const start = m.index + m[0].indexOf(value);
      spans.push({ start, end: start + value.length, type, value });
    }
  }
  spans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const out = [];
  for (const sp of spans) { const last = out.at(-1); if (last && sp.start < last.end) { if (sp.end - sp.start > last.end - last.start) out[out.length - 1] = sp; continue; } out.push(sp); }
  return out;
}
export const PHI_CHUNK = 4096, PHI_OVERLAP = 512;
/** Chunk starts for a long text: CHUNK apart, each chunk read OVERLAP further; a start moves back to a space when one
 *  is near, so a word is rarely cut (a cut one is read whole by the previous chunk's overlap). */
function chunkRanges(len) {
  const out = [];
  for (let start = 0; start < len; start += PHI_CHUNK) out.push([start, Math.min(len, start + PHI_CHUNK + PHI_OVERLAP)]);
  return out;
}
/** Merge spans (longer wins at an overlap; exact duplicates dropped), with the same tie rule as detectPhi. */
function mergeSpans(spans) {
  const tieRank = t => (t === 'ID' ? 1 : t === 'PHONE' ? 2 : 0);
  spans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || tieRank(a.type) - tieRank(b.type));
  const out = [];
  for (const sp of spans) {
    const last = out.at(-1);
    if (last && sp.start < last.end) { if (sp.end > last.end && sp.end - sp.start > last.end - last.start) out[out.length - 1] = sp; continue; }
    out.push(sp);
  }
  return out;
}
export function detectPhi(text, opts = {}) {
  const orig = String(text ?? '');
  if (orig.length <= PHI_CHUNK + PHI_OVERLAP) return detectPhiWhole(orig, opts);
  // review I4: a secret can be longer than the overlap (a 1.7 KB PEM key, a 900-character JWT); the secret, URL and IBAN
  // detectors are linear and bounded, so they read the whole text, and only the rest is chunked
  const WHOLE = ['SECRET', 'URL', 'IBAN'];
  const fm = foldMap(orig);
  const spans = remapSpans(detectMembrane(fm.s, { only: WHOLE }), fm.map, orig);
  // round 14: the format readers (HL7 segments, FHIR JSON, tables, URLs, file names) read the whole text: a table's header can be
  // many chunks away from the rows it names
  try { spans.push(...remapSpans(formatOnlySpans(fm.s, { names: opts.names !== false, common: COMMON }), fm.map, orig)); } catch (_) { /* never stops the seal */ }
  for (const [a, b] of chunkRanges(orig.length)) {
    for (const sp of detectPhiWhole(orig.slice(a, b), { ...opts, skipMembrane: WHOLE, skipFormats: true })) {
      // a span that touches the end of a chunk (not the text) may be cut: the next chunk, which starts OVERLAP earlier
      // than this one ends, sees it whole
      if (b < orig.length && sp.end >= b - 1 && sp.start >= b - PHI_OVERLAP) continue;
      spans.push({ ...sp, start: sp.start + a, end: sp.end + a });
    }
  }
  return mergeSpans(spans).map(sp => ({ ...sp, value: orig.slice(sp.start, sp.end) }));
}
// ── Round 20 (r20-agent.md §E, controller ruling 6): OCR, voice, Rx-label and image-metadata shapes (phi mode) ──────────────
// A spaced OCR email ("j.smith @ gmail . com"), an Rx label (the Rx number, a "LAST, FIRST M" name in capitals, drug + dose, the
// prescriber), a lower-case name after "pt:" followed by an age or id, a surname spelled letter by letter, an OCR phone with letters
// for digits ("(S55) 2l2-9876"), and image metadata pasted as text (an exiftool dump, XMP properties). phi mode only.
const R20_EMAIL = /(?<![\p{L}\p{N}._%+-])[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}\s*(?:@|\(at\)|\[at\])\s*[A-Za-z0-9-]{1,63}(?:\s*(?:\.|\(dot\)|\[dot\])\s*[A-Za-z]{2,24}){1,3}(?![\p{L}\p{N}])/gu;
// round 20 review: the Rx label word may stand alone ("RX 0048213-07") and the number may carry a fill suffix ("-07", "/02")
// round 20, fourth round (ruling 3): "℞ No.", "Prescription #:", "Rx No:", "RX NO.:", "Rx Nr.", "Rx Number -", "Script No." and the like,
// followed by an id that may carry a short prefix ("44-701239", "A-339201") or a fill suffix ("-07")
const R20_RX_NUM = /(?<![\p{L}])(?:℞|rx|r\/x|r×|r\s+[x×]|prescription|script)\s*(?:#|no\.?|nr\.?|n[°º]|number|num\.?)?\s*[:.\-]?\s*[:.]?\s*((?:[A-Za-z]{1,3}-?|\d{1,4}-)?\d{4,14}(?:\s?[-\/]\s?\d{1,4})?)(?![\p{N}])/giu;
const R20_RX_CTX = /(?<![\p{L}])(?:℞|rx\s*(?:#|no\.?|nr\.?|number|:)|prescription\s*(?:no\.?|number|:)|script\s*(?:#|no\.?)|r\/x|r×|r[x×]\s+\d|prescription\s*#|qty|quantity|refills?|sig\s*:|disp(?:ense[d]?)?\s*[:#]|prescriber|pharmacy|pharmacist|\bndc\b)/iu;
const R20_CAPS_NAME = /(?<![\p{L}\p{N}])(\p{Lu}[\p{Lu}'’-]{1,30}),\s*(\p{Lu}[\p{Lu}'’-]{1,30})(?:\s+\p{Lu}\.?(?![\p{L}]))?/gu;
const R20_PRESCRIBER = /(?<![\p{L}])(?:[Dd][Rr]\.?|[Dd]octor|[Pp]rescriber\s*:?|[Pp]rescribed\s+by\s*:?|MD\s*:)\s+((?:\p{Lu}\.\s?){0,3}\p{Lu}[\p{L}'’-]+(?:\s+\p{Lu}[\p{L}'’-]+)?)/gu;
const R20_DRUG_DOSE = /(?<![\p{L}])\p{L}[\p{L}-]{2,30}\s+\d+(?:\.\d+)?\s?(?:mg|mcg|µg|g|ml|units?|iu|meq|%)(?:\s?(?:tab(?:let)?s?|cap(?:sule)?s?|er|xr|sr|dr|odt))?(?![\p{L}])/giu;
const R20_PT_NAME = /(?<![\p{L}])(?:[Pp][Tt]|[Pp]atient|[Pp][Tt]\.?\s+[Nn]ame|[Pp]atient\s+[Nn]ame|[Nn]ame|[Nn]ombre|[Pp]aciente|[Cc]lient|[Cc]aller)\s*:\s*(\p{Ll}[\p{L}'’-]+(?:\s+\p{L}[\p{L}'’-]+){0,2})(?=\s*(?:,|;|\(|\s-\s)\s*(?:\d|dob\b|d\.o\.b|mrn\b|age[ds]?\b|y\/?o\b|years?\b|yrs?\b|male\b|female\b))/gu;
const R20_SPELLED_CUE = /(?<![\p{L}])(?:last\s+name|surname|first\s+name|family\s+name|name|spelled|spelt|spelling)\s*(?:is|was|:|-)?\s*(?:it'?s\s+|that'?s\s+)?(\p{L}(?:[ .-]{1,2}\p{L}){2,})(?![\p{L}\p{N}])/giu;
const R20_SPELLED_RUN = /(?<![\p{L}\p{N}])\p{L}(?:[ .-]\p{L}){4,}(?![\p{L}\p{N}])/gu;
const R20_OCR_PHONE = /(?<![\p{L}\p{N}])\(?[\dOoIlSB]{3}\)?[ .-]?[\dOoIlSB]{3}[ .-][\dOoIlSB]{4}(?![\p{L}\p{N}])/gu;
const R20_META_MARK = /(?:\bexif|\bxmp\b|x:xmpmeta|rdf:RDF|\bgps\s?(?:latitude|longitude|position|altitude)|\bserial\s?number\b|\bexiftool\b|\bcamera\s?(?:model|make)|\bIFD\d?\b|\btEXt\b|\biTXt\b)/i;
const R20_META_LINE = /(?<![\p{L}])(artist|author|creator|by-?line|copyright(?:\s+notice)?|owner(?:\s+name)?|camera\s+owner(?:\s+name)?|xp\s?(?:author|comment|subject|title|keywords)|image\s?description|description|user\s?comment|comment|caption(?:-abstract)?|headline|keywords|(?:body\s+|camera\s+|internal\s+|lens\s+)?serial\s?(?:number|no\.?)|gps\s?(?:latitude|longitude|position|altitude|coordinates|date\s?stamp|time\s?stamp|dest\p{L}*)|location|city|sub-?location|province-?state|country|credit)\s*[:=]\s*([^\n\r]{1,300})/giu;
const R20_XMP_ATTR = /\b(?:dc|exif|exifEX|aux|tiff|photoshop|xmp|Iptc4xmpCore|xmpRights)\s*:\s*(creator|description|title|subject|rights|GPS\w+|SerialNumber|BodySerialNumber|LensSerialNumber|OwnerName|CameraOwnerName|Artist|Copyright|ImageDescription|UserComment|Credit|City|State|Country|Location|Headline|CaptionWriter)\s*=\s*"([^"]{1,300})"/g;
const R20_XMP_ELEM = /<((?:dc|exif|exifEX|aux|tiff|photoshop|Iptc4xmpCore|xmpRights):(?:creator|description|title|subject|rights|GPS\w+|SerialNumber|BodySerialNumber|LensSerialNumber|OwnerName|CameraOwnerName|Artist|Copyright|ImageDescription|UserComment|Credit|City|State|Country|Location|Headline))\b[^>]{0,200}>([\s\S]{1,2000}?)<\/\1>/g;
const r20MetaType = label => /artist|author|creator|by-?line|owner|copyright|credit|caption\s?writer/i.test(label) ? 'NAME' : /gps|location|city|state|country/i.test(label) ? 'ADDRESS' : 'META';
const R20_RX_PT = /(?<![\p{L}])(?:[Pp][Tt]|[Pp]atient|[Nn]ame)\s*[:.]\s*(\p{Lu}[\p{L}'’-]+,\s*\p{Lu}[\p{L}'’-]+(?:\s+\p{Lu}\.?(?![\p{L}]))?)/gu;
const R20_STACK_CTX = /(?<![\p{L}])(?:℞|rx|r\/x|r×|pharmacy|pharmacie|farmacia|apotheke|qty|quantity|refills?|sig\s*:|ndc|prescriber)(?![\p{L}])/iu;
const R20_STACK_NOT = /(?<![\p{L}])(?:take|tablet|tablets|capsule|capsules|daily|twice|mouth|food|water|dr|doctor|md|do|not|use|before|after|by|exp|expires|discard|store|keep|warning|caution|generic|brand|for|with|the|and)(?![\p{L}])/iu;
function r20Spans(s, mode) {
  if (mode !== 'phi') return [];
  const out = [];
  const push = (start, end, type, extra = {}) => { if (end > start) out.push({ start, end, type, value: s.slice(start, end), ...extra }); };
  const group = (m, i, type, extra) => { const v = m[i]; if (!v) return; const st = m.index + m[0].lastIndexOf(v); push(st, st + v.length, type, extra); };
  if (/@|\(at\)|\[at\]/.test(s)) for (const m of s.matchAll(R20_EMAIL)) if (/\s|\(|\[/.test(m[0])) push(m.index, m.index + m[0].length, 'EMAIL');
  const rx = R20_RX_CTX.test(s);
  for (const m of s.matchAll(R20_RX_NUM)) {
    group(m, 1, 'MRN');
    // REVIEW2: "Prescription #A-339201 for Okafor, Chidi", "rx 5520193 for tom baker, take ...": the name after "for" is the patient
    const after = s.slice(m.index + m[0].length, m.index + m[0].length + 80);
    const f = /^\s+for\s+((?:\p{L}[\p{L}'’.-]*)(?:(?:,\s*|\s+)\p{L}[\p{L}'’.-]*){0,2})/u.exec(after);
    if (f) {
      let keep = '';
      for (const part of f[1].split(/(,\s*|\s+)/)) { if (/^(?:,\s*|\s+)$/.test(part)) { keep += part; continue; } if (R20_STACK_NOT.test(part) || COMMON.has(part.toLowerCase())) break; keep += part; }
      keep = keep.replace(/[,\s]+$/, '');
      if (keep.length >= 2) { const st = m.index + m[0].length + f[0].indexOf(f[1]); push(st, st + keep.length, 'NAME', { positional: true }); }
    }
  }
  // a STACKED label (OCR of a pharmacy label: surname, first name, Rx number on separate lines): near a line with Rx / Pharmacy /
  // Qty / Refills, a short line of one to three capitalised words with no digits and no label word is a name line
  if (s.includes('\n') && R20_STACK_CTX.test(s)) {
    const lines = s.split('\n'); let at = 0; const starts = lines.map(l => { const o = at; at += l.length + 1; return o; });
    const ctxIdx = lines.map((l, i) => (R20_STACK_CTX.test(l) ? i : -1)).filter(i => i >= 0);
    lines.forEach((line, i) => {
      if (!ctxIdx.some(c => Math.abs(c - i) <= 4)) return;
      const t = line.trim();
      if (!t || t.length > 40 || /\d/.test(t) || R20_STACK_CTX.test(t) || R20_STACK_NOT.test(t)) return;
      const words = t.split(/\s+/);
      if (words.length > 3 || !words.every(w => /^\p{Lu}[\p{L}'’.-]*$/u.test(w)) || words.some(w => COMMON.has(w.toLowerCase().replace(/[.]/g, '')))) return;
      const st = starts[i] + line.indexOf(t); push(st, st + t.length, 'NAME', { positional: true });
    });
  }
  if (rx) {
    // round 20, fourth round: "Pt: Halvorsen, Ingrid" / "Patient: Okafor, Chidi" on an Rx label (capitalised, not all capitals)
    for (const m of s.matchAll(R20_RX_PT)) group(m, 1, 'NAME', { positional: true });
    for (const m of s.matchAll(R20_CAPS_NAME)) push(m.index, m.index + m[0].length, 'NAME', { positional: true });
    for (const m of s.matchAll(R20_PRESCRIBER)) group(m, 1, 'NAME', { positional: true });
    for (const m of s.matchAll(R20_DRUG_DOSE)) push(m.index, m.index + m[0].length, 'CLINICAL');
  }
  for (const m of s.matchAll(R20_PT_NAME)) {
    const words = m[1].split(/\s+/);
    if (words.some(w => COMMON.has(w.toLowerCase()) || FUNCTION_WORDS.has(w.toLowerCase()))) continue;
    group(m, 1, 'NAME', { positional: true });
  }
  for (const m of s.matchAll(R20_SPELLED_CUE)) group(m, 1, 'NAME', { positional: true });
  // a spelled run of 5-25 single letters with at least 3 different letters (not padding like "x x x x")
  for (const m of s.matchAll(R20_SPELLED_RUN)) { const ls = m[0].replace(/[ .-]/g, ''); if (ls.length <= 25 && new Set(ls.toLowerCase()).size >= 3) push(m.index, m.index + m[0].length, 'NAME', { positional: true }); }
  if (/[OoIlSB]/.test(s)) for (const m of s.matchAll(R20_OCR_PHONE)) {
    const v = m[0], digits = (v.match(/\d/g) || []).length;
    if (digits >= 6 && /[OoIlSB]/.test(v) && (/^\(/.test(v) || PHONE_WORD.test(s.slice(Math.max(0, m.index - LABEL_WINDOW), m.index)))) push(m.index, m.index + v.length, 'PHONE');
  }
  if (R20_META_MARK.test(s)) {
    for (const m of s.matchAll(R20_META_LINE)) { const v = m[2].trim(); if (v.length < 2) continue; const st = m.index + m[0].length - m[2].length + (m[2].length - m[2].trimStart().length); push(st, st + v.length, r20MetaType(m[1]), r20MetaType(m[1]) === 'NAME' ? { positional: true } : {}); }
    for (const m of s.matchAll(R20_XMP_ATTR)) group(m, 2, r20MetaType(m[1]), r20MetaType(m[1]) === 'NAME' ? { positional: true } : {});
    for (const m of s.matchAll(R20_XMP_ELEM)) {
      // the text inside the property (rdf:li items), not the tags
      const inner = m[2], base = m.index + m[0].indexOf('>') + 1;
      for (const t of inner.matchAll(/>([^<>]{1,600})</g)) { if (t[1].trim()) { const st = base + t.index + 1 + (t[1].length - t[1].trimStart().length); push(st, st + t[1].trim().length, r20MetaType(m[1]), r20MetaType(m[1]) === 'NAME' ? { positional: true } : {}); } }
      if (!/[<>]/.test(inner) && inner.trim()) { const st = base + (inner.length - inner.trimStart().length); push(st, st + inner.trim().length, r20MetaType(m[1])); }
    }
  }
  return out;
}

// Image metadata inside a base64 image (round 20, fourth fix round, ruling 2; phi mode): an image is REBUILT from the parts known
// to be picture data, never cleaned by deleting the parts known to be bad. Anything not on a keep-list is dropped, and nothing after
// the image's end marker survives.
//   PNG   IHDR (first), PLTE, tRNS, IDAT, IEND, plus gAMA / sRGB / cHRM for colour; nothing after IEND (an IEND is added if missing)
//   JPEG  SOI, DQT, DHT, SOFn, DRI, SOS with its entropy-coded data (RSTn and stuffed bytes inside it), EOI; every APPn and COM is
//         dropped, and nothing after EOI
//   GIF   header, screen descriptor, colour tables, image descriptors with their data, a well-formed graphic control extension and
//         the plain NETSCAPE2.0 loop block; every other extension (comments, plain text, XMP) and anything after the trailer is dropped
//   WebP  VP8, VP8L, VP8X (its ICC / EXIF / XMP flags cleared), ALPH, ANIM, ANMF
//   TIFF, HEIC / HEIF / AVIF (any ISO-BMFF ftyp) and an image that cannot be read: not rebuilt here, so removed in phi mode
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND', 'gAMA', 'sRGB', 'cHRM']);
const PNG_IEND = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
function rebuildPng(buf) {
  const keep = [PNG_SIG]; let pos = 8, ihdr = false, end = false, idat = false;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('latin1', pos + 4, pos + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || pos + 12 + len > buf.length) break;
    if (pos === 8 && (type !== 'IHDR' || len !== 13)) return null;
    if (type === 'IHDR') ihdr = true;
    if (type === 'IDAT') idat = true;
    if (PNG_KEEP.has(type) && pngChunkSizeOk(type, len)) keep.push(buf.subarray(pos, pos + 12 + len));
    pos += 12 + len;
    if (type === 'IEND') { end = true; break; }
  }
  if (!ihdr || !idat) return null;
  if (!end) keep.push(PNG_IEND);
  return Buffer.concat(keep);
}
const JPEG_KEEP = m => m === 0xdb || m === 0xc4 || m === 0xdd || (m >= 0xc0 && m <= 0xcf && m !== 0xc8 && m !== 0xcc);
const JPEG_SOF = m => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
// round 20, fifth round (REVIEW4 ruling 6): a kept chunk must have the size its type defines, so no text rides inside it
// (IHDR 13, gAMA 4, sRGB 1, cHRM 32, IEND 0, PLTE 3..768 in threes, tRNS at most 256); any other size drops it
function pngChunkSizeOk(type, len) {
  switch (type) {
    case 'IHDR': return len === 13;
    case 'gAMA': return len === 4;
    case 'sRGB': return len === 1;
    case 'cHRM': return len === 32;
    case 'IEND': return len === 0;
    case 'PLTE': return len >= 3 && len <= 768 && len % 3 === 0;
    case 'tRNS': return len >= 1 && len <= 256;
    default: return true;   // IDAT: compressed picture data
  }
}
// JPEG tables are parsed and re-emitted from what was parsed (a trailing tail that is no table is dropped); a frame, scan or restart
// header must have exactly the length its fields give. → the segment to keep, or null.
const jseg = (marker, body) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(body.length + 2, 2); return Buffer.concat([h, body]); };
function jpegTables(marker, body) {
  const out = []; let p = 0;
  if (marker === 0xdb) {   // DQT: Pq/Tq, then 64 (8-bit) or 128 (16-bit) values
    while (p < body.length) { const pq = body[p] >> 4, tq = body[p] & 15, n = 1 + 64 * (pq + 1); if (pq > 1 || tq > 3 || p + n > body.length) break; out.push(body.subarray(p, p + n)); p += n; }
  } else if (marker === 0xc4) {   // DHT: Tc/Th, 16 counts, then that many symbols (at most 256)
    while (p + 17 <= body.length) { const tc = body[p] >> 4, th = body[p] & 15; let total = 0; for (let i = 1; i <= 16; i++) total += body[p + i]; const n = 17 + total; if (tc > 1 || th > 3 || total > 256 || p + n > body.length) break; out.push(body.subarray(p, p + n)); p += n; }
  }
  return out.length ? jseg(marker, Buffer.concat(out)) : null;
}
function jpegHeaderOk(marker, body) {
  if (JPEG_SOF(marker)) return body.length >= 6 && body.length === 6 + 3 * body[5];
  if (marker === 0xda) return body.length >= 1 && body.length === 4 + 2 * body[0];
  if (marker === 0xdd) return body.length === 2;
  return false;
}
function rebuildJpeg(buf) {
  const keep = [Buffer.from([0xff, 0xd8])]; let pos = 2, sof = false, sos = false;
  while (pos + 1 < buf.length) {
    if (buf[pos] !== 0xff) break;   // not a marker where one must be: the rest is not read
    const m = buf[pos + 1];
    if (m === 0xff) { pos++; continue; }   // fill byte
    if (m === 0xd9) break;                  // EOI: nothing after it is kept
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0xd8) { pos += 2; continue; }   // stray RSTn / TEM / SOI outside a scan
    if (pos + 4 > buf.length) break;
    const len = buf.readUInt16BE(pos + 2);
    if (len < 2 || pos + 2 + len > buf.length) break;
    if (m === 0xda) {
      // the scan header, then entropy-coded data up to the next marker that is not a stuffed 0x00, a RSTn or a fill byte
      if (!jpegHeaderOk(0xda, buf.subarray(pos + 4, pos + 2 + len))) break;
      let p = pos + 2 + len;
      while (p + 1 < buf.length && !(buf[p] === 0xff && buf[p + 1] !== 0x00 && buf[p + 1] !== 0xff && !(buf[p + 1] >= 0xd0 && buf[p + 1] <= 0xd7))) p++;
      if (p + 1 >= buf.length) p = buf.length;
      keep.push(buf.subarray(pos, p)); sos = true; pos = p; continue;
    }
    if (JPEG_KEEP(m)) {
      const body = buf.subarray(pos + 4, pos + 2 + len);
      const kept = m === 0xdb || m === 0xc4 ? jpegTables(m, body) : jpegHeaderOk(m, body) ? buf.subarray(pos, pos + 2 + len) : null;
      if (kept) { keep.push(kept); if (JPEG_SOF(m)) sof = true; }
    }
    pos += 2 + len;
  }
  if (!sof || !sos) return null;
  keep.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(keep);
}
function rebuildGif(buf) {
  if (buf.length < 13) return null;
  let pos = 13;
  const flags = buf[10];
  if (flags & 0x80) pos += 3 * (1 << ((flags & 7) + 1));
  if (pos > buf.length) return null;
  const keep = [buf.subarray(0, pos)]; let image = false;
  const subBlocksEnd = p => { while (p < buf.length && buf[p] !== 0) p += buf[p] + 1; return p < buf.length ? p + 1 : -1; };
  while (pos < buf.length) {
    const b = buf[pos];
    if (b === 0x3b) break;
    if (b === 0x21) {
      const label = buf[pos + 1];
      const end = subBlocksEnd(pos + 2);
      if (end < 0) break;
      // kept: a graphic control extension of its fixed shape, and the plain NETSCAPE2.0 loop block (3-byte sub-block)
      if (label === 0xf9 && buf[pos + 2] === 4 && end === pos + 8) keep.push(buf.subarray(pos, end));
      else if (label === 0xff && buf[pos + 2] === 11 && buf.toString('latin1', pos + 3, pos + 14) === 'NETSCAPE2.0' && buf[pos + 14] === 3 && buf[pos + 15] === 1 && end === pos + 19) keep.push(buf.subarray(pos, end));
      pos = end; continue;
    }
    if (b === 0x2c) {
      if (pos + 10 > buf.length) break;
      let p = pos + 10;
      const f = buf[pos + 9];
      if (f & 0x80) p += 3 * (1 << ((f & 7) + 1));
      const end = subBlocksEnd(p + 1);
      if (end < 0) break;
      keep.push(buf.subarray(pos, end)); image = true; pos = end; continue;
    }
    break;   // anything else is not read
  }
  if (!image) return null;
  keep.push(Buffer.from([0x3b]));
  return Buffer.concat(keep);
}
const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF']);
function rebuildWebp(buf) {
  const keep = []; let pos = 12, picture = false;
  while (pos + 8 <= buf.length) {
    const type = buf.toString('latin1', pos, pos + 4), len = buf.readUInt32LE(pos + 4), padded = len + (len & 1);
    if (!/^[A-Za-z0-9 ]{4}$/.test(type) || pos + 8 + len > buf.length) break;
    if (WEBP_KEEP.has(type)) {
      const c = Buffer.from(buf.subarray(pos, Math.min(buf.length, pos + 8 + padded)));
      if (type === 'VP8X' && c.length > 8) c[8] &= ~0x2c;   // ICC profile, EXIF and XMP flags off (those chunks are dropped)
      if (type === 'VP8 ' || type === 'VP8L' || type === 'ANMF') picture = true;
      keep.push(c);
    }
    pos += 8 + padded;
  }
  if (!picture) return null;
  const body = Buffer.concat(keep), head = Buffer.from('RIFF0000WEBP', 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  return Buffer.concat([head, body]);
}
/** The kind of image a buffer starts with, or null. */
function imageKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') return 'heif';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (/^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return 'gif';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  const bo = buf.toString('latin1', 0, 2);
  if ((bo === 'II' && buf.readUInt16LE(2) === 42) || (bo === 'MM' && buf.readUInt16BE(2) === 42)) return 'tiff';
  return null;
}
const KIND_LABEL = { heif: 'HEIC / HEIF image', tiff: 'TIFF image', png: 'PNG image', jpeg: 'JPEG image', gif: 'GIF image', webp: 'WebP image' };
/** Rebuild an image from its known-good parts (phi mode): a Buffer, { refused } (removed), or null (not an image). */
export function stripImageMetadata(buf) {
  const kind = imageKind(buf);
  if (!kind) return null;
  const rebuilt = kind === 'png' ? rebuildPng(buf) : kind === 'jpeg' ? rebuildJpeg(buf) : kind === 'gif' ? rebuildGif(buf) : kind === 'webp' ? rebuildWebp(buf) : null;
  if (rebuilt) return rebuilt;
  return { refused: kind === 'heif' || kind === 'tiff' ? KIND_LABEL[kind] : `unreadable ${KIND_LABEL[kind]}` };
}
/** base64 or base64url, normalised before decoding: whitespace removed, the URL-safe alphabet mapped, missing padding added; a
 *  last character with spare bits set decodes like the canonical one. → { buf, flavour } or null (not base64). */
export function decodeB64Loose(run) {
  let r = String(run ?? '').replace(/\s+/g, '');
  const url = /[-_]/.test(r), std = /[+/]/.test(r);
  if (url && std) return null;
  r = r.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!r || !/^[A-Za-z0-9+/]+$/.test(r) || r.length % 4 === 1) return null;
  r += '='.repeat((4 - (r.length % 4)) % 4);
  return { buf: Buffer.from(r, 'base64'), flavour: url ? 'base64url' : 'base64' };
}
const imageRemoved = what => `[image removed: ${what} (author, GPS, serial and other metadata) cannot be rebuilt safely here; send it as JPEG or PNG]`;

// ── Round 22 (r22-agent.md section D, controller ruling 4): four shapes that leaked behind a "clean" audit ─────────────────────
// 1. a national mobile number written without its country code, by the country's own grouping (ES/PL "612 345 678", "699 12 34 56";
//    UK "07700 900123"; DE "0151 23456789"; IT "333 123 4567"; NL "06-12345678"; PT "912 345 678"; AU "0412 345 678"; IN "98765 43210";
//    BR "(11) 91234-5678"). Separators are required (a bare 9-digit run may be an order or invoice number), and an order label right
//    before it still drops it (notPhiId).
// 2. a lower-case name in a voice transcript after a greeting or filler and "its" ("uh hi yeah its kwame mensah"); "its" alone stays
//    the possessive.
// 3. an email written in words ("priya.ramanathan at outlook dot com", "dmitri dot volkov at gmail dot com") and a messaging handle
//    after DM / text / follow / insta ... ("DM priya_r_88", "@priya_r_88").
// 4. an OCR "SURNAME, Given M" line next to an account / MRN / DOB label, and the account number after its label.
const R22_MOBILE = new RegExp(String.raw`(?<![\p{L}\p{N}+#/.:,-])(?:` + [
  String.raw`[67]\d{2}(?:[ .-]\d{3}[ .-]\d{3}|[ .-]\d{2}[ .-]\d{2}[ .-]\d{2})`,      // ES (6xx / 7xx), PL shares the 3-3-3 shape
  String.raw`[4-8]\d{2}[ -]\d{3}[ -]\d{3}`,                                          // PL
  String.raw`07\d{3}[ .-]?\d{6}|07\d{3}[ .-]\d{3}[ .-]\d{3}`,                        // UK
  String.raw`01[5-7]\d{1,2}[ /.-]?\d{7,8}`,                                         // DE
  String.raw`3\d{2}[ .-]\d{3}[ .-]?\d{3,4}|3\d{2}[ .-]\d{6,7}`,                      // IT
  String.raw`06[ -]?\d{8}|06[ -]\d{2}[ -]\d{2}[ -]\d{2}[ -]\d{2}`,                   // NL
  String.raw`9[1236]\d[ .-]\d{3}[ .-]\d{3}`,                                        // PT
  String.raw`04\d{2}[ .-]?\d{3}[ .-]?\d{3}`,                                        // AU
  String.raw`[6-9]\d{4}[ -]\d{5}`,                                                  // IN
  String.raw`\(\d{2}\)\s?9\d{4}[ -]\d{4}`,                                          // BR
].join('|') + String.raw`)(?![\p{L}\p{N}]|[.,:/-]\d)`, 'gu');
const R22_TIMEISH = /^\d{1,2}[.:]\d{2}$/;
const R22_VOICE_ITS = /(?<![\p{L}])(?:hi|hello|hey|yeah|yes|so|ok|okay|uh|um|umm|erm|oh|morning|evening)[\s,.]+(?:(?:uh|um|umm|erm|er|yeah|hi|hello|hey|so|oh)[\s,.]+)*its\s+((?:[\p{L}][\p{L}'’-]*)(?:\s+[\p{L}][\p{L}'’-]*){0,3})/giu;
const R22_TLD = '(?:com|net|org|edu|gov|io|co|uk|de|fr|es|it|nl|ca|au|in|me|info|biz|us|br|mx|ie|ch|at|be|se|no|dk|fi|pl|pt|jp|cn|ru|ph|vn|ng|za|ke)';
const R22_SPELLED_EMAIL = new RegExp(String.raw`(?<![\p{L}\p{N}._%+-])[a-z0-9][a-z0-9._%+-]{0,63}(?:\s+dot\s+[a-z0-9_-]{1,63}){0,3}\s+(?:at|\[at\]|\(at\)|\{at\})\s+[a-z0-9-]{1,63}(?:(?:\s+dot\s+|\s*\[dot\]\s*|\s*\(dot\)\s*|\.)[a-z0-9-]{1,63}){0,2}?(?:\s+dot\s+|\s*\[dot\]\s*|\s*\(dot\)\s*|\.)${R22_TLD}(?![\p{L}\p{N}])`, 'giu');
const R22_HANDLE_AFTER = /(?<![\p{L}])(?:dm|pm|message|msg|text|follow|add|ig|insta(?:gram)?|twitter|tiktok|snap(?:chat)?|telegram|discord|signal|skype|threads|handle|username|user ?name)(?:\s+me)?(?:\s+(?:at|on))?\s*[:\s]\s*@?([a-z0-9][a-z0-9._]{2,29})(?![\p{L}\p{N}@])/giu;
const R22_AT_HANDLE = /(?<![\p{L}\p{N}._%+-])@([A-Za-z0-9_][A-Za-z0-9_.]{2,29})(?![\p{L}\p{N}@]|\.[A-Za-z]{2,})/gu;
const R22_ACCOUNT = /(?<![\p{L}])(?:acct|account|acc|a\/c|konto|cuenta|compte|conto)\.?\s*(?:no\.?|nr\.?|number|num\.?|#|n[ºo°]\.?)?\s*[:#]?\s*(\d[\d \-/.]{3,22}\d)(?![\p{N}])/giu;
const R22_OCR_SURNAME = /^[ \t]*(\p{Lu}{2,}(?:[-'’ ]\p{Lu}{2,}){0,2}),[ \t]*(\p{Lu}\p{Ll}+(?:[- ]\p{Lu}\p{Ll}+)?(?:[ \t]+\p{Lu}\.?)?)[ \t]*$/gmu;
const R22_ID_LABEL = /(?<![\p{L}])(?:acct|account|acc|a\/c|mrn|mr#|dob|d\.o\.b|date of birth|born|patient|pt|id|ssn|nhs|insurance|member|policy|chart|record|case|visit|admit\w*|discharge\w*|lab report|konto|cuenta|compte|fecha de nacimiento|geburtsdatum)(?![\p{L}])/iu;
function r22Spans(s, mode) {
  const out = [];
  for (const m of s.matchAll(R22_MOBILE)) {
    if (R22_TIMEISH.test(m[0])) continue;
    const d = m[0].replace(/\D/g, '');
    if (d.length < 9 || d.length > 12) continue;
    out.push({ start: m.index, end: m.index + m[0].length, type: 'PHONE', value: m[0] });
  }
  for (const m of s.matchAll(R22_VOICE_ITS)) {
    const words = leadingNames(m[1]).filter(w => !/^(?:uh|um|umm|erm|er|ah|hmm|yeah|yep|oh)$/i.test(w));
    if (words.length < 2) continue;
    const value = words.join(' ');
    const start = m.index + m[0].length - m[1].length + m[1].indexOf(words[0]);
    if (s.slice(start, start + value.length) === value) out.push({ start, end: start + value.length, type: 'NAME', value });
  }
  for (const m of s.matchAll(R22_SPELLED_EMAIL)) out.push({ start: m.index, end: m.index + m[0].length, type: 'EMAIL', value: m[0] });
  for (const m of s.matchAll(R22_HANDLE_AFTER)) {
    const h = m[1];
    if (!/[\d_.]/.test(h) || /^\d+$/.test(h) || /\.$/.test(h)) continue;   // "DM me about" is not a handle; a handle has a digit, _ or .
    const start = m.index + m[0].length - h.length;
    out.push({ start, end: start + h.length, type: 'HANDLE', value: h });
  }
  for (const m of s.matchAll(R22_AT_HANDLE)) out.push({ start: m.index, end: m.index + m[0].length, type: 'HANDLE', value: m[0] });
  for (const m of s.matchAll(R22_ACCOUNT)) {
    if (m[1].replace(/\D/g, '').length < 5) continue;
    const start = m.index + m[0].length - m[1].length;
    out.push({ start, end: start + m[1].length, type: 'ID', value: m[1] });
  }
  for (const m of s.matchAll(R22_OCR_SURNAME)) {
    const lineStart = s.lastIndexOf('\n', m.index) + 1;
    let before = lineStart, after = m.index + m[0].length;
    for (let k = 0; k < 3 && before > 0; k++) before = s.lastIndexOf('\n', before - 2) + 1;
    for (let k = 0; k < 3 && after < s.length; k++) { const n = s.indexOf('\n', after + 1); after = n < 0 ? s.length : n; }
    if (!R22_ID_LABEL.test(s.slice(before, lineStart) + '\n' + s.slice(m.index + m[0].length, after))) continue;
    const value = m[0].trim();
    const start = s.indexOf(value, m.index);
    out.push({ start, end: start + value.length, type: 'NAME', value });
  }
  return out;
}
/** Round 22 (ruling 4): the PHI a text still holds, read by the same detectors (placeholders and the seal's own note left out). */
const PLACEHOLDER_SPAN = /⟦[A-Z][A-Z_]*_\d+⟧/g;
/** PHI spans the detectors still find in one (sealed) text. Placeholders stay in place (a cue followed by a placeholder is not
 *  followed by a name); a span touching a placeholder is the seal's own. */
function residualIn(t, { mode = 'pii', names = true } = {}) {
  if (!t || !t.trim()) return [];
  if (!t.includes('⟦')) return detectPhi(t, { mode, names }).filter(sp => resealable(t, sp));
  // each placeholder is read as ONE symbol: no digit or letter inside it starts a match, the text gets shorter (fast), and a cue before
  // it is not followed by a word. Spans are mapped back to the sealed text; one that covers a placeholder is the seal's own.
  const marks = [];   // [position in the short text, extra length]
  let v = '', last = 0;
  for (const m of t.matchAll(PLACEHOLDER_SPAN)) { v += t.slice(last, m.index); marks.push([v.length, m[0].length - 1]); v += '§'; last = m.index + m[0].length; }
  v += t.slice(last);
  const cum = []; { let a = 0; for (const [, x] of marks) { a += x; cum.push(a); } }
  const before = pos => { let lo = 0, hi = marks.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (marks[mid][0] < pos) lo = mid + 1; else hi = mid; } return lo; };
  const out = [];
  for (const sp of detectPhi(v, { mode, names })) {
    const a = before(sp.start), b = before(sp.end);
    if (b > a || !resealable(v, sp)) continue;   // a placeholder inside the span
    const start = sp.start + (a ? cum[a - 1] : 0), end = sp.end + (b ? cum[b - 1] : 0);
    out.push({ ...sp, start, end, value: t.slice(start, end) });
  }
  return out;
}
function residualSpans(payload, { mode = 'pii' } = {}) {
  const found = [];
  const scan = (text, names) => {
    const t = String(text ?? '').split(MEMBRANE_NOTE).join(' ');
    for (const sp of residualIn(t, { mode, names })) found.push(sp);
  };
  const walk = (v, names, depth) => {
    if (depth > 10 || v == null) return;
    if (typeof v === 'string') return scan(v, names);
    if (Array.isArray(v)) { for (const x of v) walk(x, names, depth + 1); return; }
    if (typeof v === 'object') for (const x of Object.values(v)) walk(x, names, depth + 1);
  };
  if (typeof payload === 'string') scan(payload, true);
  else if (Array.isArray(payload) && payload.every(m => m && typeof m === 'object' && 'role' in m)) {
    // a message list, read the way sealMessages reads it: the system prompt makes no new name guesses
    for (const m of payload) { walk(m.content, m.role !== 'system', 0); if (Array.isArray(m.tool_calls)) walk(m.tool_calls.map(tc => tc?.function?.arguments), true, 0); }
  } else walk(payload, true, 0);
  return found;
}

// ── Round 25 (ruling 3): diagnoses by pattern, procedures, lab values, CJK and Arabic names ──────────────────────────────────────
// The r25 audit: "metastatic pancreatic adenocarcinoma", IVF, gender dysphoria, 王小明 and محمد عبدالله (no "my name is" cue) were
// stored in clear, because diagnoses were sealed from a fixed list and names in these scripts only after a few cues.
//   diagnoses   a word with a medical ending (-oma, carcinoma, sarcoma, -itis, -emia / -aemia, -pathy, -osis, -plasia, -algia,
//               -plegia, -penia), with the clinical modifiers and body sites written before it; a 1-3 word name before syndrome,
//               disorder, disease, deficiency, dysphoria, dysmorphia, dysplasia (function words are not part of it)
//   procedures  -ectomy / -otomy / -ostomy / -oplasty / -oscopy words, IVF / ICSI / IUI / HRT, egg retrieval, embryo transfer,
//               chemo / radio / immuno / hormone therapy, dialysis, an organ transplant, a gastric bypass, a C-section
//   lab values  an analyte (a wider list than the caller's) with its value, a value with a clinical unit, a blood pressure
//   names       CJK: after 我是 / 患者 / 病人 and the like, a signature line, and a 2-4 character run standing alone in mostly
//               non-CJK text; Arabic: after اسمي / أنا / المريض(ة) / السيد(ة) / a "Label:" , a signature line, and a 1-3 word run
//               standing alone in mostly non-Arabic text
const DX_END = String.raw`(?:adenocarcinomas?|carcinomas?|sarcomas?|[\p{L}]{3,}?(?:omas?|itis|itides|aemias?|emias?|pathy|pathies|osis|plasias?|algia|plegia|penia))`;
const DX_WORD = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:[\p{L}]+-)?${DX_END}(?![\p{L}\p{N}])`, 'giu');
const DX_NOT = new Set(['aroma', 'aromas', 'diploma', 'diplomas', 'oklahoma', 'tacoma', 'sonoma', 'pomona', 'paloma', 'academia', 'bohemia', 'empathy', 'sympathy',
  'apathy', 'telepathy', 'antipathy', 'homeopathy', 'naturopathy', 'osmosis', 'symbiosis', 'hypnosis', 'metamorphosis', 'apotheosis', 'diagnosis', 'diagnoses',
  'prognosis', 'prognoses', 'mitosis', 'meiosis', 'nostalgia', 'kenosis', 'gnosis', 'hydrangea', 'stigma', 'dogma', 'comma', 'sigma', 'magma', 'enigma', 'karma']);
const DX_MOD = /(?:(?:acute|chronic|metastatic|invasive|ductal|lobular|malignant|primary|secondary|severe|advanced|recurrent|relapsed|refractory|aggressive|early[- ]onset|late[- ]onset|small[- ]cell|non[- ]small[- ]cell|squamous|basal[- ]cell|triple[- ]negative|her2[- ]positive|hormone[- ]positive|stage\s+(?:[0-4]|i{1,3}v?|iv)[abc]?|grade\s+[1-4]|ovarian|breast|lung|prostate|colon|colorectal|rectal|pancreatic|skin|cervical|bladder|kidney|renal|liver|hepatic|brain|thyroid|stomach|gastric|bone|uterine|endometrial|testicular|oral|throat|esophageal|oesophageal|bowel|spinal|cardiac|pulmonary|hepatocellular|cholangio)[ \t]+)+$/iu;
const DX_HEAD = /(?<![\p{L}\p{N}])(syndrome|disorder|disease|deficiency|dysphoria|dysmorphia|dysplasia|dystrophy|insufficiency|palsy|sclerosis)(?![\p{L}\p{N}])/giu;
const DX_FUNC = new Set('a an the my his her their our your its this that these those with have has had having of for from and or is was are were be been being i me he she we they you it to in on at by about as if so but not no also just only very please thanks thank which who what when where how any some every each since got get gets diagnosed told said says say think thinks maybe probably possible possibly suspected likely new old'.split(' '));
const PROC_WORD = /(?<![\p{L}\p{N}])[\p{L}]{3,}?(?:ectomy|ectomies|otomy|otomies|ostomy|ostomies|oplasty|oplasties|oscopy|oscopies)(?![\p{L}\p{N}])/giu;
const PROC_NOT = new Set(['dichotomy', 'dichotomies', 'microscopy', 'telescopy', 'spectroscopy', 'stereoscopy']);
const PROC_TERMS = /(?<![\p{L}\p{N}])(?:IVF|ICSI|IUI|HRT|in[- ]vitro fertili[sz]ation|egg (?:retrieval|freezing|collection)|embryo transfer|frozen embryo transfer|fertility treatment|(?:chemo|radio|immuno|hormone|radiation|targeted|gene)[- ]?therapy|chemo|dialysis|(?:kidney|liver|heart|lung|bone marrow|stem cell|cornea|pancreas) transplant|transplant surgery|gastric (?:bypass|sleeve|band)|bariatric surgery|c-section|caesarean(?: section)?|cesarean(?: section)?|gender[- ]affirming (?:surgery|care|treatment)|top surgery|bottom surgery|electroconvulsive therapy|methadone (?:program|treatment|clinic)|rehab(?:ilitation)? (?:program|clinic|stay))(?![\p{L}\p{N}])/gu;
const PROC_TERMS_I = /(?<![\p{L}\p{N}])(?:in[- ]vitro fertili[sz]ation|egg (?:retrieval|freezing|collection)|embryo transfer|fertility treatment|(?:chemo|radio|immuno|hormone|radiation|targeted|gene)[- ]?therapy|chemo|dialysis|(?:kidney|liver|heart|lung|bone marrow|stem cell|cornea|pancreas) transplant|gastric (?:bypass|sleeve|band)|bariatric surgery|c-section|caesarean(?: section)?|cesarean(?: section)?|gender[- ]affirming (?:surgery|care|treatment))(?![\p{L}\p{N}])/giu;
const LAB_ANALYTES = String.raw`(?:hba1c|a1c|glucose|blood sugar|sugar level|cholesterol|ldl|hdl|triglycerides|creatinine|egfr|gfr|bun|urea|h(?:a)?emoglobin|hgb|hb|hematocrit|haematocrit|tsh|t3|t4|free t4|psa|inr|cd4(?: count)?|viral load|alt|ast|alp|ggt|wbc|white (?:blood )?(?:cell )?count|white count|rbc|platelets?(?: count)?|neutrophils?|lymphocytes?|potassium|sodium|calcium|magnesium|phosphate|albumin|bilirubin|ferritin|iron|vitamin d|vitamin b12|b12|folate|troponin|bnp|nt-probnp|d-dimer|crp|esr|lipase|amylase|lactate|cortisol|testosterone|estradiol|oestradiol|progesterone|beta[- ]?hcg|hcg|amh|fsh|lh|prolactin|ca-?125|cea|afp|uric acid|oxygen sat(?:uration)?s?|sats|spo2|o2 sat|heart rate|pulse|resting heart rate|bp|blood pressure|fever of|bmi)`;
const LAB_VALUE = new RegExp(String.raw`(?<![\p{L}\p{N}])${LAB_ANALYTES}(?![\p{L}\p{N}])(?:[ \t]+(?:level|levels|count|result|results|reading|readings|test))?[ \t]*(?:(?:is|was|were|are|came back|of|at|=|:|~|around|about|reads?|read|showed?|shows)[ \t]*){0,3}(\d{1,4}(?:[.,]\d{1,3})?(?:[ \t]*\/[ \t]*\d{2,3})?(?:[ \t]*(?:%|mg\/dl|mmol\/l|mmhg|bpm|g\/dl|g\/l|ng\/ml|pg\/ml|iu\/l|u\/l|µmol\/l|umol\/l|meq\/l|copies\/ml|cells\/mm3|x10\^?9\/l|°?[cf]|kg|lbs?))?)(?![\p{L}\p{N}])`, 'giu');
const UNIT_VALUE = /(?<![\p{L}\p{N}.,])\d{1,4}(?:[.,]\d{1,3})?(?:[ \t]*\/[ \t]*\d{2,3})?[ \t]*(?:mg\/dl|mmol\/l|mmhg|g\/dl|ng\/ml|pg\/ml|iu\/l|µmol\/l|umol\/l|meq\/l|copies\/ml|cells\/mm3|x10\^?9\/l)(?![\p{L}\p{N}])/giu;
// round 26 (ruling 3): an ICD-10 code (G35, F32.1, E11.9, S72.001A) or an ICD-11 code (8A40, 5A11.0). A dotted ICD-10 / ICD-11 code
// is sealed by its shape; an undotted one (G35, 8A40, which could be a model number) only after an ICD / CIE / CIM / dx / diagnosis word
// earlier in the same sentence (within 40 characters)
const ICD_CODE = /(?<![\p{L}\p{N}.\-/])([A-TV-Z]\d{2}|\d[A-Z]\d{2}|[A-Z]{2}\d{2})(\.\d{1,4}[A-Z]?)?(?![\p{L}\p{N}]|[.,]\d)/gu;
const ICD_CONTEXT = { test: before => /(?:\b(?:icd|cie|cim|dx|ddx)\b|diagn[oó]s|diagnostic)/i.test(before.split(/[!?\n]|\.(?!\d)/).pop()) };
const HAN = String.raw`[㐀-䶿一-鿿々]`;
const ZH_CUE = new RegExp(String.raw`(?:我是|我系|本人是|本人|患者|病人|病患|联系人|聯絡人|签名|簽名|署名|您好，我是|这是|這是|家属|家屬)\s*[:：]?\s*(${HAN}{2,4})`, 'gu');
const ZH_STOP_NEXT = new Set('今明昨已没很也和跟打来去现需可会能刚的是在说想要不了吗呢吧啊，。！？、：；我你他她它们这那有今天就都还再又才被把给对从向因所但而且请帮'.split(''));
const CLOSING_LINE = /(?:^|\n)[ \t]*(?:thanks?(?: you)?|thank you|regards|best(?: regards)?|kind regards|cheers|sincerely|br|谢谢|謝謝|此致|敬礼|よろしくお願いします|よろしくお願いいたします|宜しくお願いします|ありがとうございます|감사합니다|شكرا|شكراً|مع التحية|مع خالص التحية|مع تحياتي|وشكرا)[ \t]*[,，.!。]*[ \t]*\n[ \t]*$/iu;
const AR25_WORD = String.raw`[ء-يٮ-ۓۺ-ۿ][ء-ٟٮ-ۓۺ-ۿ]*`;
const AR_CUE = new RegExp(String.raw`(?<![؀-ۿ])(?:اسم المريضة|اسم المريض|المريضة|المريض|السيدة|السيد|الأستاذة|الأستاذ|الدكتورة|الدكتور|الاسم|اسمي|إسمي|أنا|انا)(?![؀-ۿ])\s*[:：]?\s*((?:${AR25_WORD})(?:\s+${AR25_WORD}){0,2})`, 'gu');
// a Latin-script label before a CJK or Arabic run ("Name: 王小明", "Patient: أحمد خالد", "Note: محمد عبدالله")
const LATIN_LABEL = String.raw`(?<![\p{L}])(?:name|full name|patient|patient name|customer|client|contact|from|signed|sender|note|member|guest|caller|requester|attn|attention|dear|hi|hello|this is|i am|i'm|my name is)\s*[:：,]?\s*`;
const AR25_STOP = new Set(['لا', 'لن', 'لم', 'في', 'من', 'على', 'إلى', 'الى', 'عن', 'مع', 'اليوم', 'غدا', 'غداً', 'الآن', 'هو', 'هي', 'أنا', 'انا', 'تستطيع', 'يستطيع', 'أريد', 'اريد', 'أرجو', 'ارجو',
  'أود', 'يريد', 'تريد', 'عندي', 'لدي', 'لديه', 'لديها', 'الموعد', 'موعد', 'أن', 'ان', 'إن', 'هل', 'كيف', 'ما', 'ماذا', 'متى', 'لماذا', 'الذي', 'التي', 'هذا', 'هذه', 'ذلك', 'تلك', 'قد', 'كان', 'كانت',
  'مريض', 'مريضة', 'بحاجة', 'يحتاج', 'تحتاج', 'لأن', 'لان', 'ولكن', 'لكن', 'أو', 'او', 'ثم', 'بعد', 'قبل', 'الطلب', 'طلب', 'تغيير', 'إلغاء', 'الغاء', 'شكرا', 'شكراً', 'مرحبا', 'السلام']);
const AR_NOT_NAME = new Set(['الموعد', 'الطلب', 'المستشفى', 'العيادة', 'الدواء', 'الطبيب', 'المريض', 'المريضة', 'شكرا', 'شكراً', 'مرحبا', 'السلام', 'عليكم', 'من', 'فضلك']);
function arName(run) {
  const out = [];
  for (const w of run.split(/\s+/)) {
    if (!w || AR25_STOP.has(w) || AR_STOP.has(w) || (out.length && /^و\p{L}{2,}/u.test(w) && !/^(?:وليد|وفاء|وائل|وداد|وسام|وعد)/u.test(w))) break;
    out.push(w);
    if (out.length >= 3) break;
  }
  return out.length && !out.every(w => AR_NOT_NAME.has(w)) ? out.join(' ') : '';
}
function r25Spans(s, mode, names = true) {
  const out = [];
  const push = (start, end, type) => { if (end > start) out.push({ start, end, type, value: s.slice(start, end) }); };
  if (mode === 'phi') {
    const grow = start => { const pre = s.slice(Math.max(0, start - 80), start).match(DX_MOD); return pre ? start - pre[0].length : start; };
    for (const m of s.matchAll(DX_WORD)) { if (DX_NOT.has(m[0].toLowerCase())) continue; push(grow(m.index), m.index + m[0].length, 'CLINICAL'); }
    for (const m of s.matchAll(DX_HEAD)) {
      const before = s.slice(Math.max(0, m.index - 60), m.index);
      const ws = [...before.matchAll(/[\p{L}][\p{L}'’-]*/gu)].slice(-3);
      while (ws.length && DX_FUNC.has(ws[0][0].toLowerCase().replace(/['’]s$/, ''))) ws.shift();
      // the words must run up to the head with only spaces between them (no sentence break)
      const keep = [];
      for (let i = ws.length - 1; i >= 0; i--) {
        const endOf = Math.max(0, m.index - 60) + ws[i].index + ws[i][0].length;
        const gap = s.slice(endOf, keep.length ? Math.max(0, m.index - 60) + keep[0].index : m.index);
        if (!/^[ \t]+$/.test(gap) || DX_FUNC.has(ws[i][0].toLowerCase())) break;
        keep.unshift(ws[i]);
      }
      if (!keep.length) continue;
      push(Math.max(0, m.index - 60) + keep[0].index, m.index + m[0].length, 'CLINICAL');
    }
    for (const m of s.matchAll(PROC_WORD)) if (!PROC_NOT.has(m[0].toLowerCase())) push(grow(m.index), m.index + m[0].length, 'CLINICAL');
    for (const re of [PROC_TERMS, PROC_TERMS_I]) for (const m of s.matchAll(re)) push(m.index, m.index + m[0].length, 'CLINICAL');
    for (const m of s.matchAll(LAB_VALUE)) { const st = m.index + m[0].length - m[1].length; push(st, st + m[1].length, 'CLINICAL'); }
    for (const m of s.matchAll(UNIT_VALUE)) push(m.index, m.index + m[0].length, 'CLINICAL');
    // round 26 (ruling 3): ICD-10 / ICD-11 codes (the code is the diagnosis: "(ICD G35)" is multiple sclerosis)
    if (/[A-Z0-9]\d/.test(s)) for (const m of s.matchAll(ICD_CODE)) {
      const dotted = !!m[2] && !/^[A-Z]{2}/.test(m[1]);
      if (dotted || ICD_CONTEXT.test(s.slice(Math.max(0, m.index - 40), m.index))) push(m.index, m.index + m[0].length, 'CLINICAL');
    }
  }
  if (!names) return out;
  const letters = (s.match(/\p{L}/gu) || []).length || 1;
  if (/[㐀-鿿]/.test(s)) {
    const hanShare = (s.match(/[぀-ヿ㐀-鿿가-힣]/g) || []).length / letters;
    for (const m of s.matchAll(ZH_CUE)) {
      let v = m[1];
      if (v.length >= 3 && ZH_STOP_NEXT.has(v[2])) v = v.slice(0, 2);
      else if (v.length === 4 && ZH_STOP_NEXT.has(v[3])) v = v.slice(0, 3);
      if (v.length > 3 && !/[぀-ヿ]/.test(s)) v = v.slice(0, 3);
      if (!ZH_SURNAMES.has(v[0]) || CJK_NOT_NAME.has(v)) continue;
      const st = m.index + m[0].length - m[1].length; push(st, st + v.length, 'NAME');
    }
    // a signature: the last line holds only 2-4 CJK characters, after a closing line or with a known surname
    const sig = s.match(new RegExp(String.raw`\n[ \t]*(${HAN}{2,4}|${HAN}{1,3}[ \t]${HAN}{1,3})[ \t]*$`, 'u'));
    if (sig) {
      const at = s.length - sig[0].length + sig[0].indexOf(sig[1]);
      if ((ZH_SURNAMES.has(sig[1][0]) || CLOSING_LINE.test(s.slice(0, at))) && !CJK_NOT_NAME.has(sig[1])) push(at, at + sig[1].length, 'NAME');
    }
    // a 2-4 character run standing alone in a mostly non-CJK text ("Patient: 王小明", "this is 王小明, can you ...")
    for (const m of s.matchAll(new RegExp(String.raw`${LATIN_LABEL}(${HAN}{2,4})(?![㐀-鿿])`, 'giu'))) if (!CJK_NOT_NAME.has(m[1])) { const st = m.index + m[0].length - m[1].length; push(st, st + m[1].length, 'NAME'); }
    if (hanShare < 0.3) for (const m of s.matchAll(new RegExp(String.raw`(?<![぀-ヿ㐀-鿿가-힣])(${HAN}{2,4})(?![぀-ヿ㐀-鿿가-힣])`, 'gu')))
      if (!CJK_NOT_NAME.has(m[1])) push(m.index, m.index + m[1].length, 'NAME');
  }
  if (/[؀-ۿ]/.test(s)) {
    const arShare = (s.match(/[ء-يٮ-ۓۺ-ۿ]/g) || []).length / letters;
    for (const m of s.matchAll(AR_CUE)) { const v = arName(m[1]); if (v) { const st = m.index + m[0].length - m[1].length; push(st, st + v.length, 'NAME'); } }
    const sig = s.match(new RegExp(String.raw`\n[ \t]*((?:${AR25_WORD})(?:[ \t]+${AR25_WORD}){0,2})[ \t]*$`, 'u'));
    if (sig) {
      const at = s.length - sig[0].length + sig[0].indexOf(sig[1]);
      if (CLOSING_LINE.test(s.slice(0, at))) { const v = arName(sig[1]); if (v) push(at, at + v.length, 'NAME'); }
    }
    for (const m of s.matchAll(new RegExp(String.raw`${LATIN_LABEL}(${AR25_WORD}(?:[ \t]+${AR25_WORD}){0,2})`, 'giu'))) { const v = arName(m[1]); if (v) { const st = m.index + m[0].length - m[1].length; push(st, st + v.length, 'NAME'); } }
    if (arShare < 0.3) for (const m of s.matchAll(new RegExp(String.raw`(?<![؀-ۿ])(${AR25_WORD}(?:[ \t]+${AR25_WORD}){0,2})(?![؀-ۿ])`, 'gu'))) {
      const v = arName(m[1]); if (v) push(m.index, m.index + v.length, 'NAME');
    }
  }
  return out;
}

function detectPhiWhole(text, { mode = 'pii', terms = [], capTerms = [], typed = [], clinical = [], names = true, skipMembrane = null, skipFormats = false } = {}) {
  const orig = String(text ?? '');
  // detection runs on NFKC-folded text (full-width digits, odd spaces); spans keep the original characters
  const { s, map } = foldMap(orig);
  const mem = detectMembrane(s, { skip: skipMembrane });
  const spans = (s === orig || map ? mem : mem.map(sp => ({ ...sp, value: orig.slice(sp.start, sp.end) }))).map(sp => sp.type === 'PERSON' ? { ...sp, type: 'NAME' } : sp)
    .filter(sp => !epochMsNotCard(s, sp));
  for (const [type, re, group] of EXTRA) {
    re.lastIndex = 0;
    for (const m of s.matchAll(re)) {
      if (group) {
        const v = m[group];
        if (!v || !/\d/.test(v) || !/[A-Za-z]|\d{5,}/.test(v)) continue;
        const start = m.index + m[0].lastIndexOf(v);
        spans.push({ start, end: start + v.length, type, value: v });
      } else spans.push({ start: m.index, end: m.index + m[0].length, type, value: m[0] });
    }
  }
  spans.push(...r7Spans(s, mode));
  spans.push(...r8Spans(s));
  spans.push(...r9Spans(s, mode));
  spans.push(...r10Spans(s, mode, names));
  spans.push(...r11Spans(s, mode, names, spans));
  try { spans.push(...r16Spans(s, mode, spans)); } catch (_) { /* a fault here never stops the seal */ }
  // round 12: structural rules (labelled identifiers of any shape, birth dates in any script, names after a cue, diagnoses in 30 languages)
  try { spans.push(...structuralSpans(s, { mode, names, common: COMMON, formats: !skipFormats })); } catch (_) { /* a fault here never stops the seal */ }
  // round 22: national mobiles, voice-transcript names, spelled emails and handles, OCR surname / account lines (before the order filter)
  try { spans.push(...r22Spans(s, mode)); } catch (_) { /* a fault here never stops the seal */ }
  // round-8: order / ticket / tracking numbers are not PHI (ORD-48213, "ticket A12345678", UPS 1Z…): a generic id,
  // member-id or bare-number guess there is dropped unless a health label is near
  for (let i = spans.length - 1; i >= 0; i--) if (notPhiId(s, spans[i])) spans.splice(i, 1);
  // round 20: OCR / voice / Rx-label / image-metadata shapes (phi mode), after the order-number filter (a device "serial" is PHI here)
  try { spans.push(...r20Spans(s, mode)); } catch (_) { /* a fault here never stops the seal */ }
  // names written in any case after an introduction or a relation word
  for (const m of s.matchAll(INTRO_ANY)) {
    const lead = m[1].toLowerCase();
    const explicit = /name|llamo|nombre/.test(lead);
    const words = leadingNames(m[2]);
    const capitalised = words.length && words.every(w => /^\p{Lu}/u.test(w));
    if (!words.length || (words.length < 2 && !explicit && !(capitalised && /^(?:soy|habla|le habla)$/.test(lead)))) continue;
    const value = words.join(' ');
    const start = m.index + m[0].length - m[2].length + m[2].indexOf(words[0]);
    if (s.slice(start, start + value.length) === value) spans.push({ start, end: start + value.length, type: 'NAME', value });
  }
  for (const m of s.matchAll(RELATIVE)) {
    const words = leadingNames(m[1]);
    if (!words.length) continue;
    const value = words.join(' ');
    const start = m.index + m[0].length - m[1].length + m[1].indexOf(words[0]);
    if (s.slice(start, start + value.length) === value) spans.push({ start, end: start + value.length, type: 'NAME', value });
  }
  if (names) {
    for (const m of s.matchAll(CAP_RUN)) {
      let ws = m[1].split(/\s+/), start = m.index;
      // round-9: a lead-in title ("Patient Jorge Ramírez-Ochoa", "Paciente Ana Ruiz") is not part of the name; until
      // 2026-12-08 the whole run was skipped because its first word is not a name
      if (ws.length >= 3 && NAME_LEAD.has(ws[0].replace(/\.$/, '').toLowerCase())) { start = m.index + m[1].indexOf(ws[1], ws[0].length); ws = ws.slice(1); }
      const nameish = w => isNameWord(w) || NAME_LIKE_COMMON.has(w.toLowerCase());
      if (ws.filter(nameish).length < 2 || !nameish(ws[0]) || !isNameWord(ws.at(-1))) continue;
      spans.push({ start, end: m.index + m[1].length, type: 'NAME', value: s.slice(start, m.index + m[1].length) });
    }
    for (const m of s.matchAll(ID_KEY)) {
      const v = m[3].trim();
      if (v.length < 4 || !/\d/.test(v)) continue;
      const start = m.index + m[0].lastIndexOf(m[3]) + m[3].indexOf(v);
      spans.push({ start, end: start + v.length, type: m[2] ? 'DOB' : 'MRN', value: v });
    }
    for (const m of s.matchAll(NAME_KEY)) {
      const v = m[2].trim();
      if (!/\p{L}/u.test(v) || /@|https?:/.test(v) || v.split(/\s+/).length > 5) continue;
      const start = m.index + m[0].lastIndexOf(m[2]) + m[2].indexOf(v);
      spans.push({ start, end: start + v.length, type: 'NAME', value: v });
    }
  }
  for (const m of s.matchAll(DATE_RE())) {
    const dob = DOB_CTX.test(s.slice(Math.max(0, m.index - 24), m.index)) || DOB_CTX_MORE.test(s.slice(Math.max(0, m.index - 32), m.index));
    if (dob || mode === 'phi') spans.push({ start: m.index, end: m.index + m[0].length, type: dob ? 'DOB' : 'DATE', value: m[0] });
  }
  INTRO.lastIndex = 0;
  for (const m of s.matchAll(INTRO)) {
    const words = m[1].split(/\s+/).filter(w => !NOT_NAME.has(w.replace(/\.$/, '')));
    const explicit = /name|patient/i.test(m[0].slice(0, m[0].length - m[1].length));
    if (!words.length || (words.length < 2 && !explicit)) continue;
    const value = words.join(' ');
    const start = m.index + m[0].lastIndexOf(m[1]) + m[1].indexOf(words[0]);
    spans.push({ start, end: start + value.length, type: 'NAME', value });
  }
  for (const sp of termSpans(s, terms, 'NAME')) spans.push(sp);
  for (const sp of termSpans(s, capTerms, 'NAME', 'gu')) spans.push(sp);
  // values sealed earlier in the run, each under its own type (round-4 sec V-5: "MRN 123456" sealed, a later bare
  // "123456" was not)
  for (const sp of typedSpans(s, typed)) spans.push(sp);   // (a loop: thousands of spans overflow a spread)
  // identifiers written in words: spelled-out phones, member numbers, SSN last four, dates in words (round-4 S1)
  try { spans.push(...spelledSpans(s, { mode })); } catch (_) {}
  if (mode === 'phi') spans.push(...clinicalSpans(s, clinical));
  // round 25: diagnoses by pattern, procedures and lab values (phi mode); CJK and Arabic names after a cue, in a label or a signature
  try { for (const sp of r25Spans(s, mode, names)) spans.push(sp); } catch (_) { /* a fault here never stops the seal */ }
  growHyphenNames(s, spans);
  // round 19: a NAME guess that ends inside a word ("rosa delgado   da" from a fixed-width label reader) is cut back to its last whole
  // word, so it neither swallows part of the next label nor is dropped as a cut word (resealable) in favour of nothing
  for (const sp of spans) {
    if (sp.type !== 'NAME' || sp.end >= s.length || !/[\p{L}\p{N}]/u.test(s[sp.end] || '') || !/[\p{L}\p{N}]/u.test(s[sp.end - 1] || '')) continue;
    const v = s.slice(sp.start, sp.end), cut = v.search(/\s+\S*$/);
    if (cut > 0) { sp.end = sp.start + cut; sp.value = s.slice(sp.start, sp.end); }
  }
  // on an exact tie a labelled MRN / SSN wins over the membrane's generic ID, and the ID ("Invoice 0145678912") over a
  // bare-number PHONE guess
  const tieRank = t => (t === 'ID' ? 1 : t === 'PHONE' ? 2 : 0);
  spans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || tieRank(a.type) - tieRank(b.type));
  const out = [];
  for (const sp of spans) {
    const last = out.at(-1);
    if (last && sp.start < last.end) { if (sp.end > last.end && sp.end - sp.start > last.end - last.start) out[out.length - 1] = sp; continue; }
    out.push(sp);
  }
  if (map) return remapSpans(out, map, orig);
  return s === orig ? out : out.map(sp => ({ ...sp, value: orig.slice(sp.start, sp.end) }));
}

/** The privacy mode a manifest asks for: 'phi' | 'pii' | null. CHANDRA_SEAL_ALL=1 seals every agent (pii at least). */
export function privacyMode(agent, env = process.env) {
  const p = String(agent?.privacy || '').toLowerCase();
  if (p === 'phi' || p === 'hipaa') return 'phi';
  if (p === 'pii') return 'pii';
  return env.CHANDRA_SEAL_ALL === '1' ? 'pii' : null;
}

/** The bare identifier inside a sealed value that carried its label ("MRN 123456" -> "123456", "member id: AB12345"
 *  -> "AB12345"): tokens of 4+ characters holding a digit. */
function idCores({ value, type }) {
  if (!['MRN', 'SSN', 'PHONE', 'ID', 'DOB'].includes(type)) return [];
  const toks = String(value).split(/[\s:#]+/).filter(t => t.length >= 4 && /\d/.test(t) && t !== value);
  return toks.map(t => ({ value: t.replace(/[.,;]+$/, ''), type }));
}

/** A NAME span the seal can find again and the audit can check: 2+ characters (termSpans skips shorter terms) and a
 *  whole word (termSpans and the audit match whole words). A one-letter "name", or one cut from inside a word, would be
 *  sealed once and then fail every later call that has that letter on its own (live 2026-12-08: concierge, "C"). */
const NO_SPACE_SCRIPT = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af\u0e00-\u0e7f]/;
function resealable(text, sp) {
  if (sp.type !== 'NAME') return true;
  // round 14: a one-character name read from its FIELD (a Chinese family name in FHIR Patient.name.family) is sealed; one found by guessing is not
  if (String(sp.value).trim().length < 2) return !!(sp.positional && NO_SPACE_SCRIPT.test(sp.value));
  const inWord = c => !!c && /[\p{L}\p{N}]/u.test(c);
  const first = String(sp.value)[0], last = String(sp.value).at(-1);
  // round-11: Chinese, Japanese, Korean and Thai have no spaces, so a name there always sits "inside a word" (until 2026-12-09
  // "我叫李伟" was found by the detector and then dropped here)
  if (inWord(first) && !NO_SPACE_SCRIPT.test(first) && inWord(text[sp.start - 1])) return false;
  if (inWord(last) && !NO_SPACE_SCRIPT.test(last) && inWord(text[sp.end])) return false;
  return true;
}

// ---- A6 (2026-12-08): a triage-facing profile. The emergency embedder (local) and the inbound clinical judge read the
// sealed line, and the full phi seal took the meaning out of it: a diagnosis became "a condition", the verb after a
// relation word was guessed as a name ("my husband collapsed" -> "my husband ⟦NAME_1⟧"), and German nouns, capitalised,
// paired into names ("Mein Vater" -> "⟦NAME_1⟧"). The triage profile keeps every identifier sealed (MRN / chart ids,
// phones, emails, addresses, national ids, cards, dates of birth, dates, secrets) and a NAME only where it is one: after a
// title (Dr., Herr, Sra.), after an explicit introduction ("my name is", "this is Dana Whitfield"), the run's subject
// or a name already sealed in the run, a lower-case name beside an identifier, or capitalised name-shaped words (not a
// determiner, pronoun or function word in the six triage languages, not a noun after an article). Clinical terms (the
// phi list) and every other guess are left as written. The default seal (sealText) is unchanged.
const TRIAGE_FUNCTION = new Set(`the a an my your his her our their i he she we they you it this that these those and or but if when please hello hi
mein meine meinem meinen meiner meines dein deine sein seine ihr ihre ihrem ihren unser unsere euer der die das dem den des ein eine einem einen einer eines
kein keine keinem keinen keiner im zum zur vom beim am ins ans aufs ich du er sie es wir mich mir dich dir sich uns euch und oder aber bitte hallo wenn
dieser diese dieses diesem diesen jeder jede jedes jedem jeden welche welcher welches alle zwei drei vier seit
le la les un une des du de mon ma mes ton ta tes son sa ses notre nos votre vos leur leurs je tu il elle nous vous ils elles et ou mais si bonjour ce cet cette ces
el los las una unos unas mi mis tu tus su sus nuestro nuestra yo usted ellos ellas y pero hola este esta estos estas ese esa esos esas
o os as um uma uns umas meu minha meus minhas teu tua seu sua nosso nossa eu ele ela nós voce você e mas olá ola oi esse essa aquele aquela
lo gli il una mio mia miei mie tuo suo nostro nostra io lui lei noi voi loro ed ma ciao buongiorno questo questa quello quella`.split(/\s+/).filter(Boolean));
const TRIAGE_TITLE = /^(?:dr|dra|doctor|doctora|docteur|doktor|dottor|dottore|dottoressa|prof|mr|mrs|ms|mx|miss|sr|sra|srta|señor|señora|senhor|senhora|herr|frau|mme|madame|monsieur|signor|signora|sig)\.?$/i;
const TRIAGE_INTRO = /(?:my\s+name\s+is|my\s+name['’]s|name\s*:|patient\s*(?:name)?\s*:|me\s+llamo|mi\s+nombre\s+es|je\s+m['’]appelle|mon\s+nom\s+est|ich\s+hei(?:ß|ss)e|mein\s+name\s+ist|mi\s+chiamo|il\s+mio\s+nome\s+è|me\s+chamo|chamo-me|o\s+meu\s+nome\s+é)\s*$/iu;
// "this is maria elena gonzalez": a lower-case pair after a self-introduction (never after "I'm", which precedes an
// adjective or a verb as often as a name: "I'm bleeding money", "I'm worried I'll …")
const TRIAGE_INTRO_SOFT = /(?<![\p{L}])(?:this\s+is|soy|le\s+habla|habla|ici|hier\s+ist|aqui\s+é|fala)\s*$/iu;
const TRIAGE_IDENT = new Set(['MRN', 'SSN', 'PHONE', 'EMAIL', 'ADDRESS', 'ID', 'DOB', 'CARD', 'IBAN', 'SECRET', 'URL', 'IP']);
// German capitalises every noun, so two capitalised words in a German line ("Wochen Schmerzen", "Mein Vater") are not a
// name by their shape alone
const GERMAN_LINE = s => (String(s).toLowerCase().match(/(?<![\p{L}])(?:ich|ist|und|nicht|habe|hat|mein|meine|meinen|meinem|der|das|dem|sie|wir|bitte|kann|seit|wenn|mit|zum|zur|auf|ein|eine|einen|kein|keine|auch|noch|sehr|nach|bei|wie|was)(?![\p{L}])/gu) || []).length >= 2;
// GERMAN_LINE reads the whole text: computed once per text, not once per span (round-19 review: 5,400 spans x 100 KB took 2.4 s)
let germanMemo = { s: null, v: false };
const germanLine = s => (germanMemo.s === s ? germanMemo.v : (germanMemo = { s, v: GERMAN_LINE(s) }).v);
const nearIdent = (sp, spans) => spans.some(o => o !== sp && TRIAGE_IDENT.has(o.type) && (Math.abs(o.start - sp.end) <= 24 || Math.abs(sp.start - o.end) <= 24));
/** The span the triage profile seals for `sp`, or null (left as written). A NAME guess may be cut to its capitalised
 *  leading words ("my husband John collapsed" -> "John"). */
function triageSpan(s, sp, spans, { subject, known }) {
  if (sp.type === 'CLINICAL') return null;
  if (sp.type !== 'NAME') return sp;
  // round-19 review: a name read from its FIELD (HL7 PID-5, FHIR name, CDA <given>, a "patient name:" label) is an identifier by
  // position and stays sealed (this also keeps a 5,000-field document linear: no per-span scan of the whole text)
  if (sp.positional) return sp;
  const value = String(sp.value).trim();
  const lower = value.toLowerCase();
  if (subject(lower)) return sp;
  const words = value.split(/\s+/).map(w => w.replace(/[.,;:!?)]+$/, '')).filter(Boolean);
  if (!words.length) return null;
  if (TRIAGE_TITLE.test(words[0]) && words.length > 1) {
    // the title stays readable ("Dr. ⟦NAME_1⟧"): the line is about a doctor, not about "someone"
    const raw = s.slice(sp.start, sp.end), m = raw.match(/^\S+\s+/);
    return m ? { ...sp, start: sp.start + m[0].length, value: raw.slice(m[0].length) } : sp;
  }
  const before = s.slice(Math.max(0, sp.start - 40), sp.start);
  const prevWord = (before.match(/([\p{L}.]+)[\s,]*$/u) || [])[1] || '';
  if (TRIAGE_TITLE.test(prevWord)) return sp;
  if (TRIAGE_INTRO.test(before)) return sp;
  const nameWord = w => !TRIAGE_FUNCTION.has(w.toLowerCase()) && (isNameWord(w) || NAME_LIKE_COMMON.has(w.toLowerCase()));
  const isCap = w => /^\p{Lu}/u.test(w);
  // a name the run sealed before (with its identifier, in an earlier message) stays sealed wherever it reappears
  if (known(lower) && words.every(nameWord) && (words.every(isCap) || words.length >= 2)) return sp;
  // the capitalised name words at the start of the guess
  const lead = [];
  for (const w of words) { if (!isCap(w) || !nameWord(w)) break; lead.push(w); }
  if (lead.length) {
    // a noun after an article / possessive ("zum Thema Herzinfarkt", "die Rechnung") is not a name; in a German line
    // capitalised nouns are not names by their shape alone (beside an identifier they are kept)
    if (TRIAGE_FUNCTION.has(prevWord.toLowerCase())) return null;
    if (germanLine(s) && !nearIdent(sp, spans)) return null;
    if (lead.length === words.length) return sp;
    const raw = s.slice(sp.start, sp.end);
    const cut = raw.indexOf(lead.at(-1)) + lead.at(-1).length;
    return { ...sp, end: sp.start + cut, value: raw.slice(0, cut) };
  }
  if (!words.every(nameWord) || words.length < 2) return null;
  // lower case: a name only after a self-introduction or right beside an identifier ("jane doe mrn 4471923")
  return TRIAGE_INTRO_SOFT.test(before) || nearIdent(sp, spans) ? sp : null;
}

/**
 * One run's seal: stable placeholders across every call of the run.
 *   const seal = createPhiSeal({ mode: 'phi', subject: 'Jane Q Doe' });
 *   const sent = seal.sealMessages(messages);          // what the model may see
 *   const reply = seal.unsealReply({ content, tool_calls });   // what tools and people get
 */
// a base64 run of 24+ characters, not part of a base64url / JWT / dotted token, padded or not
// round-19 review: base64url ('-' '_', usually unpadded) too; a JWT / dotted token is still left alone (no '.' on either side)
const B64_RUN = /(?<![A-Za-z0-9+/=_.\-])[A-Za-z0-9+/_\-]{24,}={0,2}(?![A-Za-z0-9+/=_.\-])/g;
/** The text a base64 run decodes to, when it is canonical base64 of readable UTF-8 (text, JSON, HL7, XML); else null. */
export function b64Flavour(run) { const r = String(run); const std = /[+/]/.test(r), url = /[-_]/.test(r); return std && url ? null : url ? 'base64url' : 'base64'; }
export function decodeTextB64(run) {
  // round 20, fourth round (ruling 2): normalised before decoding (a non-canonical last character, missing padding, base64url)
  const d = decodeB64Loose(run);
  if (!d || d.buf.length < 12) return null;
  const text = d.buf.toString('utf8');
  if (text.includes('�')) return null;
  let ctrl = 0, letters = 0;
  for (const ch of text) { const c = ch.codePointAt(0); if (c < 32 && c !== 9 && c !== 10 && c !== 13) ctrl++; else if (/\p{L}/u.test(ch)) letters++; }
  return ctrl === 0 && letters >= text.length * 0.2 ? text : null;
}
export function createPhiSeal({ mode = 'pii', subject = null, terms = [], clinical = [] } = {}) {
  const session = new SealSession();
  const [plainNames = { terms: [] }, capNames = { terms: [] }] = subjectNameTerms(subject, { variants: true });
  const nameTerms = [...plainNames.terms, ...terms];
  const spansFor = (s, { role = null } = {}) => {
    // values already sealed in this run are sealed again wherever they reappear, even where no pattern would find them,
    // in any case; a sealed name's parts too ("Dana Whitfield" sealed, then "Hi dana"); an id sealed with its label is
    // sealed again without it ("MRN 123456", later "123456")
    const vals = session.values();
    const typed = vals.filter(v => v.type !== 'NAME').flatMap(v => [v, ...idCores(v)]);
    const known = vals.filter(v => v.type === 'NAME').map(v => v.value);
    const parts = vals.filter(v => v.type === 'NAME').flatMap(v => subjectTerms(v.value)).filter(p => p.length >= 3 && !FUNCTION_WORDS.has(p.toLowerCase()));
    // `names: false` for the system prompt only stops NEW guesses from capitalised words there (agent names, the
    // operator's name); the run's subject and every name already sealed (`terms`) are sealed in it like anywhere else
    const opts = { mode, terms: [...nameTerms, ...known, ...parts], capTerms: capNames.terms, typed, clinical, names: role !== 'system' };
    let spans = detectPhi(s, opts).filter(sp => resealable(s, sp));
    // an id found with its label in this same text is sealed bare too ("MRN 1234567 … 1234567")
    // (round-9: deduplicated — a note repeating one MRN 2,000 times built 2,000 identical regexes, ~1.3 s per 100 KB)
    const seen = new Set(typed.map(t => t.value));
    const fresh = spans.filter(sp => sp.type !== 'NAME').flatMap(sp => idCores(sp)).filter(c => !seen.has(c.value) && seen.add(c.value));
    // round 19: a name read from its FIELD in this same text (HL7 PID-5, FHIR name, CDA <given>) is sealed wherever it reappears
    // in the text, in any case ("nguyen^thi^lan" in PID, then "Pt lan nguyen reports …" in an OBX note)
    const termSet = new Set(opts.terms.map(t => String(t).toLowerCase()));
    const nameParts = [...new Set(spans.filter(sp => sp.type === 'NAME' && sp.positional).flatMap(sp => subjectTerms(sp.value)))]
      .filter(p => p.length >= 3 && !FUNCTION_WORDS.has(p.toLowerCase()) && !termSet.has(p.toLowerCase())).slice(0, 200);
    if (fresh.length || nameParts.length) spans = detectPhi(s, { ...opts, typed: [...typed, ...fresh], terms: [...opts.terms, ...nameParts] }).filter(sp => resealable(s, sp));
    return { spans, known };
  };
  // round 19 (r19-agent.md §C): a base64 attachment (FHIR Attachment.data, a data: URI, a pasted blob) that decodes to text
  // (plain text, JSON, HL7, XML) is decoded, sealed inside with the same session, and put back as base64 of the sealed text, so the
  // payload keeps its shape and no identifier rides through encoded. Binary (an image, a key) is left as it is. Two levels deep (nested base64), base64url included.
  const sealEmbedded = (s0, depth) => {
    // REVIEW2: a line-wrapped (MIME, 76-column) base64 image data URL is joined first, so the image is recognised and stripped
    let s = depth === 0 && /data:image\//i.test(s0) ? s0.replace(/(data:image\/[\w.+-]+;base64,)([A-Za-z0-9+/=]+(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9+/=]+)+)/g, (m, p, b) => p + b.replace(/\s+/g, '')) : s0;
    // round 20, fourth round (ruling 2): in phi mode every data:image URL is rebuilt from its known-good parts (base64 normalised
    // first) or removed; an SVG is text and is read below like any base64 text, unless it does not decode (then it is removed too)
    if (depth === 0 && mode === 'phi' && /data:image\//i.test(s)) {
      s = s.replace(/data:image\/([\w.+-]+)((?:;[\w.+-]+=[^;,\s]*)*);base64,([A-Za-z0-9+/=_-]*)/gi, (m, sub, params, b) => {
        if (/^svg/i.test(sub)) return decodeTextB64(b) != null ? m : imageRemoved('an SVG image that cannot be read');
        const d = decodeB64Loose(b);
        const r = d && d.buf.length ? stripImageMetadata(d.buf) : null;
        if (Buffer.isBuffer(r)) return 'data:image/' + sub + params + ';base64,' + r.toString('base64');
        return imageRemoved(r && r.refused ? r.refused : 'an image that cannot be read (' + sub + ')');
      });
    }
    // nested base64 (a base64 JSON whose field is base64 again) is followed two levels deep, no further
    if (depth > 1 || s.length < 24 || !/[A-Za-z0-9+/_\-]{24}/.test(s)) return s;
    let n = 0;
    return s.replace(B64_RUN, run => {
      if (++n > 64 || run.length > 4_000_000) return run;
      const inner = decodeTextB64(run);
      if (inner == null) {
        // round 20 (phi mode): an image payload keeps its picture data but loses its metadata (author, GPS, serial, comments)
        if (mode !== 'phi') return run;
        // round 20, fourth round (ruling 2): normalised, then rebuilt from known-good parts; one that cannot be rebuilt is removed
        const d = decodeB64Loose(run); if (!d) return run;
        const stripped = stripImageMetadata(d.buf);
        if (stripped && stripped.refused) return imageRemoved(stripped.refused);
        return Buffer.isBuffer(stripped) && !stripped.equals(d.buf) ? stripped.toString(d.flavour) : run;
      }
      const sealed = sealText(inner, {}, depth + 1);
      if (sealed === inner) return run;
      const enc = b64Flavour(run), out = Buffer.from(sealed, 'utf8').toString(enc);
      return out;
    });
  };
  const sealText = (text, { role = null } = {}, depth = 0) => {
    let s = String(text ?? '');
    if (!s) return s;
    s = sealEmbedded(s, depth);
    const { spans } = spansFor(s, { role });
    if (!spans.length) return s;
    const out = session.apply(s, spans);
    // round 22 (ruling 4): the sealed text is read again; a value that only shows once its neighbour is a placeholder (a number after
    // a sealed address key) is sealed too, so the check that re-scans the output (audit) finds nothing the seal left behind.
    // sealMessages defers this to one pass over its final output (its own passes re-seal the same messages several times).
    return deferResidual ? out : resealResidual(out, role !== 'system');
  };
  let deferResidual = false;
  // the seal's note goes into the system message once anything was sealed
  const withNote = list => {
    const out = [...list];
    if (session.size && !out.some(m => m.role === 'system' && typeof m.content === 'string' && m.content.endsWith(MEMBRANE_NOTE))) {
      const i = out.findIndex(m => m.role === 'system');
      if (i >= 0) out[i] = { ...out[i], content: `${out[i].content}\n\n${MEMBRANE_NOTE}` };
      else out.unshift({ role: 'system', content: MEMBRANE_NOTE });
    }
    return out;
  };
  const resealResidual = (text, names) => {
    let out = text;
    for (let i = 0; i < 2; i++) { const rest = residualIn(out, { mode, names }); if (!rest.length) break; out = session.apply(out, rest); }
    return out;
  };
  const resealDeep = (v, names, depth = 0) => typeof v === 'string' ? (v.includes('⟦') ? resealResidual(v, names) : v)
    : depth > 10 || v == null || typeof v !== 'object' ? v
    : Array.isArray(v) ? v.map(x => resealDeep(x, names, depth + 1))
    : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resealDeep(x, names, depth + 1)]));
  // A6 (2026-12-08): the triage profile (see triageSpan). Same detection and the same placeholders as sealText; only
  // the guesses that are not identifiers are left as written, and they are not added to the run's sealed values.
  const subjectSet = new Set([...plainNames.terms, ...capNames.terms, ...terms].map(t => String(t).toLowerCase()));
  const triageText = text => {
    let s = String(text ?? '');
    if (!s) return s;
    s = sealEmbedded(s, 0);
    const { spans, known } = spansFor(s);
    const knownSet = new Set(known.map(k => String(k).toLowerCase()));
    const kept = spans.map(sp => triageSpan(s, sp, spans, { subject: v => subjectSet.has(v), known: v => knownSet.has(v) })).filter(Boolean);
    return kept.length ? session.apply(s, kept) : s;
  };
  // a file name or path is read with its separators as spaces ("Teodora_Valcheva_labs.pdf", "voice-teodora.ogg", "TeodoraValcheva.png"),
  // so a name in it is found like a name in a sentence; when nothing is found it is left exactly as written
  const sealFileName = (v, role) => {
    if (/^data:/i.test(v)) return sealText(v, { role });
    const direct = sealText(v, { role });
    const spaced = v.replace(/(?<=\p{Ll})(?=\p{Lu})/gu, ' ').replace(/[_.\-/\\+]+/g, ' ');
    const sealed = sealText(spaced, { role });
    if (sealed === spaced) return direct;
    return sealed.replace(/ /g, '_');
  };
  const FILE_KEYS = new Set(['filename', 'file_name', 'fileName', 'name', 'title', 'path', 'url', 'uri', 'href', 'src']);
  const sealParts = (v, role, depth) => {
    if (typeof v === 'string') return sealText(v, { role });
    if (depth > 8 || v == null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(x => sealParts(x, role, depth + 1));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'string' && FILE_KEYS.has(k) ? sealFileName(x, role) : sealParts(x, role, depth + 1)]));
  };
  const sealDeep = v => typeof v === 'string' ? sealText(v)
    : Array.isArray(v) ? v.map(sealDeep)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sealDeep(x)])) : v;
  const unsealDeep = v => typeof v === 'string' ? session.unseal(v)
    : Array.isArray(v) ? v.map(unsealDeep)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unsealDeep(x)])) : v;

  return {
    mode,
    get size() { return session.size; },
    /** Placeholder counts by type (never values), e.g. { NAME: 1, DOB: 1 }. */
    counts: () => ({ ...session.counts }),
    sealText,
    /** The triage profile: identifiers sealed, symptoms / verbs / relation words / common nouns / diagnoses kept. For
     *  the local emergency embedder and the inbound clinical judge only; never for text that leaves for a model reply. */
    triageText,
    sealMessages(messages) {
      const pass = list => (list || []).map(m => {
        const c = { ...m };
        if (typeof c.content === 'string') c.content = sealText(c.content, { role: c.role });
        // round 21 (ruling 5): content as parts (text, image with OCR, file with OCR text, audio transcript ...) is sealed part by
        // part, with the same session: every string in it (OCR output, PDF text, captions, file names, image data) is read and sealed,
        // so the message goes out sealed instead of failing the privacy check
        else if (c.content && typeof c.content === 'object') c.content = sealParts(c.content, c.role, 0);
        if (Array.isArray(c.tool_calls)) c.tool_calls = c.tool_calls.map(tc => ({ ...tc, function: tc.function ? { ...tc.function, arguments: sealDeep(tc.function.arguments) } : tc.function }));
        return c;
      });
      // a value first found in a later message (a tool result naming "MRN 1234567") is sealed in the earlier ones too;
      // passes repeat until no new value turns up (a second pass can itself find one, e.g. a sealed name's part)
      // round 22: the residual re-read (see sealText) is not run per pass here: the check (audit) re-reads the output once, and a
      // caller whose check finds only residual values calls repairResidual (the fleet runtime does), so the usual cost is unchanged
      let out;
      deferResidual = true;
      try {
        let before = session.size;
        out = pass(messages);
        for (let i = 0; i < 4 && session.size !== before; i++) { before = session.size; out = pass(messages); }
      } finally { deferResidual = false; }
      return withNote(out);
    },
    /**
     * Round 22 (ruling 4): seal what the check's re-read still finds in sealMessages' output (a value that only shows once its
     * neighbour is a placeholder, e.g. a number after a sealed address key). New values are sealed in every message: the passes run
     * again with them known. Returns the repaired output; the caller checks it again (audit).
     */
    repairResidual(messages, outgoing) {
      const fix = list => list.map(m => (m.role === 'system' && m.content === MEMBRANE_NOTE ? m : { ...m, content: resealDeep(m.content, m.role !== 'system'),
        ...(Array.isArray(m.tool_calls) ? { tool_calls: m.tool_calls.map(tc => ({ ...tc, function: tc.function ? { ...tc.function, arguments: resealDeep(tc.function.arguments, true) } : tc.function })) } : {}) }));
      const sized = session.size;
      let out = fix(outgoing);
      if (session.size !== sized) out = fix(this.sealMessages(messages));
      return out;
    },
    /** Sealed messages that also pass the re-read: sealMessages, then repairResidual only when the check finds residual values. */
    sealMessagesChecked(messages) {
      let out = this.sealMessages(messages);
      if (this.audit(out).residual) out = this.repairResidual(messages, out);
      return out;
    },
    /**
     * Sealed values that would still leave in `payload` (types only): each value as a whole word, and any value of 7+
     * digits however it is punctuated. (The membrane's own audit matches substrings, so a sealed "HIV" would flag the
     * word "archive" and stop a clean call.)
     */
    audit(payload) {
      const p = foldNfkc(typeof payload === 'string' ? payload : JSON.stringify(payload));
      const squeezed = p.replace(/(?<=\d)[\s.\-()/]+(?=\d)/g, '');
      const leaks = [];
      for (const { type, value } of session.values()) {
        if (wordRe(value, 'iu').test(p)) { leaks.push(type); continue; }
        if (idCores({ type, value }).some(c => wordRe(c.value, 'iu').test(p))) { leaks.push(type); continue; }
        const d = value.replace(/\D/g, '');
        if (d.length >= 7 && new RegExp(`(?<!\\d)${d}(?!\\d)`).test(squeezed)) leaks.push(type);
      }
      const known = leaks.length;
      // round 22 (ruling 4): the check also re-reads its own input with every detector: anything that still looks like PHI (a value
      // this session never sealed, or text that was never sealed at all) fails the check, so unsealed input is never "clean"
      try { for (const sp of residualSpans(payload, { mode })) leaks.push(sp.type); }
      catch (e) { leaks.push('UNCHECKED'); console.error('[phi-seal] audit re-scan:', e.message); }
      return { clean: leaks.length === 0, leaks, ...(leaks.length > known ? { residual: leaks.length - known } : {}) };
    },
    unsealText: t => session.unseal(t),
    /** The reply with real values back. `keepSealed(toolName)`: calls whose arguments keep their placeholders (a call
     *  that could carry data off the machine - round-3 sec V4: an outbound URL carried the real name, DOB and MRN). */
    unsealReply(reply, { keepSealed = null } = {}) {
      if (!reply) return reply;
      const keep = tc => { try { return typeof keepSealed === 'function' && !!keepSealed(tc?.function?.name); } catch { return true; } };
      return { ...reply, content: typeof reply.content === 'string' ? session.unseal(reply.content) : reply.content,
        tool_calls: Array.isArray(reply.tool_calls) ? reply.tool_calls.map(tc => keep(tc) ? tc : ({ ...tc, function: tc.function ? { ...tc.function, arguments: unsealDeep(tc.function.arguments) } : tc.function })) : reply.tool_calls };
    },
  };
}
