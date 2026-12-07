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
import { detect, SealSession, MEMBRANE_NOTE } from '@eyeoverthink/sva-gate/membrane';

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
  'prep', 'truvada', 'antiretroviral', 'chemotherapy', 'radiation therapy', 'birth control', 'contraceptive', 'viagra', 'sildenafil',
]);
export function extendClinicalTerms(terms = []) {
  let added = 0;
  for (const t of terms) { const s = String(t || '').trim().toLowerCase(); if (s.length >= 3 && !CLINICAL_TERMS.has(s)) { CLINICAL_TERMS.add(s); added++; } }
  return added;
}
export const clinicalTerms = () => [...CLINICAL_TERMS];

const MONTHS = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const DATE_SRC = [
  String.raw`(?<!\d)(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])(?!\d)`,         // 1984-03-07, 2026-12-08T10:00
  String.raw`(?<![\d.])(?:0?[1-9]|[12]\d|3[01])[-/.](?:0?[1-9]|[12]\d|3[01])[-/.](?:19|20)?\d{2}(?![\d.])`, // 03/07/1984, 7.3.84
  String.raw`\b(?:${MONTHS})\.?\s+(?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?,?\s+(?:19|20)\d{2}\b`,      // March 7, 1984
  String.raw`\b(?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?\s+(?:of\s+)?(?:${MONTHS})\.?,?\s+(?:19|20)\d{2}\b`, // 7 March 1984
];
const DATE_RE = () => new RegExp(DATE_SRC.join('|'), 'gi');
const DOB_CTX = /\b(?:dob|d\.o\.b\.?|born(?:\s+on)?|birth\s*date|date\s+of\s+birth|birthday)\b[\s:#-]*$/i;

const EXTRA = [
  // medical record / member / chart / insurance numbers, keyword included
  ['MRN', /\b(?:MRN|medical\s+record(?:\s+(?:number|no\.?|#))?|record\s+(?:number|no\.?|#)|chart\s*(?:number|no\.?|#)|member\s*(?:id|number|no\.?|#)|insurance\s*(?:id|number|no\.?|#)|policy\s*(?:id|number|no\.?|#)|patient\s*(?:id|number|no\.?|#))\s*[:#]?\s*[A-Z]{0,3}\d[\d-]{3,}\b/gi],
  // a bare 10–11 digit phone number (not a 13-digit millisecond timestamp)
  ['PHONE', /(?<![\d.])\+?1?\d{10}(?![\d.])/g],
  ['ADDRESS', /\b(?:P\.?\s?O\.?\s+Box|Apt\.?|Apartment|Suite|Unit)\s*#?\s*\d+[A-Z]?\b/gi],
];

// "I'm Jane Q Testpatient", "my name is Bob", "patient: Ana Ruiz"
// (the lead-in is matched in either case, the name only when capitalised, so no `i` flag)
const INTRO = /\b(?:[Mm]y\s+[Nn]ame\s+[Ii]s|[Ii]\s*['’]?\s*[Mm]|[Ii]\s+[Aa]m|[Tt]his\s+[Ii]s|[Nn]ame\s*:|[Pp]atient\s*:|[Pp]atient\s+[Nn]ame\s*:?)\s+((?:[A-Z][a-z'’-]+|[A-Z]\.?)(?:\s+(?:[A-Z][a-z'’-]+|[A-Z]\.?)){0,3})/g;
const NOT_NAME = new Set(['Sorry', 'Not', 'Just', 'Here', 'Calling', 'Looking', 'Trying', 'Writing', 'Having', 'Feeling', 'Still', 'So', 'Very', 'Also', 'The', 'A', 'An', 'In', 'On', 'At', 'Back', 'Fine', 'Good', 'Ok', 'Okay', 'Ready', 'Able', 'Going', 'Interested', 'New', 'Hi', 'Hello']);

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A literal value as a whole word: a value that starts / ends with a digit only needs no digit beside it there
 *  ("2026-12-08T10:00" still holds the date 2026-12-08), one that starts / ends with a letter no letter or digit. */
function wordRe(value, flags = 'giu') {
  const v = String(value);
  const pre = /^\d/.test(v) ? '(?<!\\d)' : '(?<![\\p{L}\\p{N}])';
  const post = /\d$/.test(v) ? '(?!\\d)' : '(?![\\p{L}\\p{N}])';
  return new RegExp(`${pre}${esc(v)}${post}`, flags);
}
function termSpans(text, terms, type) {
  const out = [];
  for (const term of terms) {
    const t = String(term || '').trim();
    if (t.length < 2) continue;
    const re = wordRe(t);
    for (const m of text.matchAll(re)) out.push({ start: m.index, end: m.index + m[0].length, type, value: m[0] });
  }
  return out;
}

/** A subject (string, or { name, aliases }) as the name terms to seal: the whole name and each part of 3+ letters. */
export function subjectTerms(subject) {
  if (!subject) return [];
  const names = typeof subject === 'string' ? [subject] : [subject.name, ...(Array.isArray(subject.aliases) ? subject.aliases : [])];
  const out = new Set();
  for (const n of names.filter(Boolean).map(String)) {
    const full = n.trim().replace(/\s+/g, ' ');
    if (full.length >= 2) out.add(full);
    for (const part of full.split(' ')) if (part.replace(/\.$/, '').length >= 3 && !NOT_NAME.has(part)) out.add(part.replace(/\.$/, ''));
  }
  return [...out];
}

/**
 * Every sensitive span in `text`, non-overlapping (the longer span wins).
 * @param mode   'pii' | 'phi' — phi adds every full date and the clinical term list
 * @param terms  extra literal values to seal as NAME (the run's subject)
 */
export function detectPhi(text, { mode = 'pii', terms = [], clinical = [] } = {}) {
  const s = String(text ?? '');
  const spans = detect(s).map(sp => sp.type === 'PERSON' ? { ...sp, type: 'NAME' } : sp);
  for (const [type, re] of EXTRA) { re.lastIndex = 0; for (const m of s.matchAll(re)) spans.push({ start: m.index, end: m.index + m[0].length, type, value: m[0] }); }
  for (const m of s.matchAll(DATE_RE())) {
    const dob = DOB_CTX.test(s.slice(Math.max(0, m.index - 24), m.index));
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
  spans.push(...termSpans(s, terms, 'NAME'));
  if (mode === 'phi') spans.push(...termSpans(s, [...CLINICAL_TERMS, ...clinical], 'CLINICAL'));
  spans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const out = [];
  for (const sp of spans) {
    const last = out.at(-1);
    if (last && sp.start < last.end) { if (sp.end > last.end && sp.end - sp.start > last.end - last.start) out[out.length - 1] = sp; continue; }
    out.push(sp);
  }
  return out;
}

/** The privacy mode a manifest asks for: 'phi' | 'pii' | null. CHANDRA_SEAL_ALL=1 seals every agent (pii at least). */
export function privacyMode(agent, env = process.env) {
  const p = String(agent?.privacy || '').toLowerCase();
  if (p === 'phi' || p === 'hipaa') return 'phi';
  if (p === 'pii') return 'pii';
  return env.CHANDRA_SEAL_ALL === '1' ? 'pii' : null;
}

/**
 * One run's seal: stable placeholders across every call of the run.
 *   const seal = createPhiSeal({ mode: 'phi', subject: 'Jane Q Doe' });
 *   const sent = seal.sealMessages(messages);          // what the model may see
 *   const reply = seal.unsealReply({ content, tool_calls });   // what tools and people get
 */
export function createPhiSeal({ mode = 'pii', subject = null, terms = [], clinical = [] } = {}) {
  const session = new SealSession();
  const nameTerms = [...subjectTerms(subject), ...terms];
  const sealText = text => {
    const s = String(text ?? '');
    if (!s) return s;
    // values already sealed in this run are sealed again wherever they reappear, even where no pattern would find them
    const known = session.values().map(v => v.value);
    const spans = detectPhi(s, { mode, terms: [...nameTerms, ...known], clinical });
    return spans.length ? session.apply(s, spans) : s;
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
    sealMessages(messages) {
      const out = (messages || []).map(m => {
        const c = { ...m };
        if (typeof c.content === 'string') c.content = sealText(c.content);
        if (Array.isArray(c.tool_calls)) c.tool_calls = c.tool_calls.map(tc => ({ ...tc, function: tc.function ? { ...tc.function, arguments: sealDeep(tc.function.arguments) } : tc.function }));
        return c;
      });
      if (session.size) {
        const i = out.findIndex(m => m.role === 'system');
        if (i >= 0) out[i] = { ...out[i], content: `${out[i].content}\n\n${MEMBRANE_NOTE}` };
        else out.unshift({ role: 'system', content: MEMBRANE_NOTE });
      }
      return out;
    },
    /**
     * Sealed values that would still leave in `payload` (types only): each value as a whole word, and any value of 7+
     * digits however it is punctuated. (The membrane's own audit matches substrings, so a sealed "HIV" would flag the
     * word "archive" and stop a clean call.)
     */
    audit(payload) {
      const p = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const squeezed = p.replace(/(?<=\d)[\s.\-()/]+(?=\d)/g, '');
      const leaks = [];
      for (const { type, value } of session.values()) {
        if (wordRe(value, 'iu').test(p)) { leaks.push(type); continue; }
        const d = value.replace(/\D/g, '');
        if (d.length >= 7 && new RegExp(`(?<!\\d)${d}(?!\\d)`).test(squeezed)) leaks.push(type);
      }
      return { clean: leaks.length === 0, leaks };
    },
    unsealText: t => session.unseal(t),
    unsealReply(reply) {
      if (!reply) return reply;
      return { ...reply, content: typeof reply.content === 'string' ? session.unseal(reply.content) : reply.content,
        tool_calls: Array.isArray(reply.tool_calls) ? reply.tool_calls.map(tc => ({ ...tc, function: tc.function ? { ...tc.function, arguments: unsealDeep(tc.function.arguments) } : tc.function })) : reply.tool_calls };
    },
  };
}
