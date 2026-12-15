// Identifiers written in words, for the PHI seal (phi-seal.js). Round-4 audit 2026-12-07 (S1): a spelled-out phone
// ("five five five, two one two, nine eight seven six"), date of birth ("the seventh of March, nineteen fifty-two"),
// member number ("M B R seven seven four one two"), "SSN ends in 6-6-0-1" and the nicknames Bobby / Beto all reached
// the model. This module finds such spans in the original text (so placeholders line up) and gives:
//   spelledSpans(text, { mode })   PHONE / MRN / SSN / DOB / DATE spans for number words, letters and dates in words
//   nameVariants(name)             nicknames and cognates of a first name (Robert -> Bob, Bobby, Rob, Roberto, Beto …)
//   initialsOf(fullName)           "R.A.", "R. A." for a two-part name
// English and Spanish number words, the French ones people use for digits, "oh" / "o" for zero inside a run.

const UNITS = { zero: 0, oh: 0, o: 0, nought: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  cero: 0, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
  'zéro': 0, zero_fr: 0, un: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, sept: 7, huit: 8, neuf: 9 };
const TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, 'dieciséis': 16, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90 };
const BIG = { hundred: 100, thousand: 1000, cien: 100, ciento: 100, mil: 1000 };
const ES_HUNDREDS = { doscientos: 200, trescientos: 300, cuatrocientos: 400, quinientos: 500, seiscientos: 600, setecientos: 700, ochocientos: 800, novecientos: 900 };
const MULT = { double: 2, triple: 3 };
const NUM_WORDS = [...Object.keys(UNITS), ...Object.keys(TEENS), ...Object.keys(TENS), ...Object.keys(BIG), ...Object.keys(ES_HUNDREDS), ...Object.keys(MULT)]
  .filter(w => !w.includes('_'));
// "veintidós", "twenty-one", "cincuenta y dos" are taken apart by the tokenizer
const ES_VEINTI = /^veinti(uno|una|dos|dós|tres|trés|cuatro|cinco|seis|séis|siete|ocho|nueve)$/;

const ORD = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12,
  thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20, thirtieth: 30,
  primero: 1, primer: 1, premier: 1, 'première': 1 };
const MONTHS_EN = 'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec';
const MONTHS_ES = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre';
const MONTHS_FR = 'janvier|février|fevrier|mars|avril|mai|juin|juillet|août|aout|septembre|octobre|novembre|décembre|decembre';
const MONTHS = `${MONTHS_EN}|${MONTHS_ES}|${MONTHS_FR}`;

const NUMW = `(?:${[...NUM_WORDS].sort((a, b) => b.length - a.length).join('|')}|veinti\\p{L}+)`;
const ORDW = `(?:${Object.keys(ORD).join('|')}|(?:twenty|thirty)[- ](?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)|\\d{1,2}(?:st|nd|rd|th|º|°|er|re)?)`;
// a day written as a number word or ordinal: "seventh", "twenty-first", "4th", "siete", "sept"
const DAYW = `(?:${ORDW}|${NUMW}(?:[- ]${NUMW})?)`;
// a year: digits, or words ("nineteen fifty-two", "two thousand and five", "mil novecientos cincuenta y dos")
const YEARW = `(?:(?:19|20)\\d{2}|(?:nineteen|twenty)(?:[\\s-]+(?:oh|o|hundred))?(?:[\\s-]+${NUMW}){1,2}|two thousand(?:\\s+and)?(?:[\\s-]+${NUMW}){0,2}|mil(?:\\s+novecientos|\\s+\\p{L}+cientos)?(?:\\s+(?:y\\s+)?${NUMW}){0,3}|dos mil(?:\\s+(?:y\\s+)?${NUMW}){0,2}|mille neuf cent(?:\\s+${NUMW}){0,3}|deux mille(?:\\s+${NUMW}){0,2})`;

const DATE_WORD_RES = [
  // March fourth, March the 4th, March 4th 1952, March seventh, nineteen fifty-two
  new RegExp(`(?<![\\p{L}])(?:${MONTHS})\\.?\\s+(?:the\\s+)?${DAYW}(?:,?\\s+(?:of\\s+)?${YEARW})?(?![\\p{L}])`, 'giu'),
  // the seventh of March (nineteen fifty-two); 7 de marzo de 1952; le sept mars 1952
  new RegExp(`(?<![\\p{L}\\d])(?:the\\s+|el\\s+|le\\s+)?${DAYW}\\s+(?:of\\s+|de\\s+)?(?:${MONTHS})(?:,?\\s+(?:of\\s+|de\\s+|del\\s+)?${YEARW})?(?![\\p{L}])`, 'giu'),
];
// round 13: a cheap test before the date-in-words patterns (both need a month name; the second starts with a day word, which no scan can anchor on)
const HAS_MONTH = new RegExp(`(?<![\\p{L}])(?:${MONTHS})`, 'iu');
const HAS_BIRTHWORD = /born|birth|naci|n[ée]e?\s+en/i;
// a year in words alone after a birth word ("born nineteen eighty-four")
const BIRTH_YEAR = new RegExp(`\\b(?:born(?:\\s+in)?|birth\\s*year|year\\s+of\\s+birth|naci(?:ó|o|)\\s+en|née?\\s+en)\\s+(${YEARW})(?![\\p{L}])`, 'giu');

const DOB_BEFORE = /(?:\b(?:dob|d\.o\.b\.?|born(?:\s+on)?|birth\s*(?:date|day)|birthday|date\s+of\s+birth|fecha\s+de\s+nacimiento|nacimiento|naci(?:ó|o)?|cumpleaños|née?\s+le|date\s+de\s+naissance|anniversaire)\b)[\s:,-]*(?:is\s+|es\s+|was\s+|el\s+|le\s+|on\s+)?(?:the\s+)?$/i;

/** One run of number words / digits / single letters: its digits (null if it holds no number). */
function runDigits(tokens) {
  let out = '', i = 0, pendingMult = 1;
  const isUnit = t => t in UNITS && t !== 'zero_fr';
  while (i < tokens.length) {
    const t = tokens[i].toLowerCase();
    if (/^\d+$/.test(t)) { out += t.repeat(pendingMult); pendingMult = 1; i++; continue; }
    if (t in MULT) { pendingMult = MULT[t]; i++; continue; }
    const vm = t.match(ES_VEINTI);
    if (vm) { const u = UNITS[vm[1].normalize('NFD').replace(/[̀-ͯ]/g, '')] ?? 0; out += String(20 + u); i++; continue; }
    if (t in ES_HUNDREDS) { out += String(ES_HUNDREDS[t]).slice(0, 1); i++; const nx = tokens[i]?.toLowerCase(); if (!(nx in TENS || nx in TEENS || nx in UNITS)) out += '00'; else if (nx in UNITS) out += '0'; continue; }
    if (t in TENS) {
      const nxt = tokens[i + 1]?.toLowerCase(), nxt2 = tokens[i + 2]?.toLowerCase();
      if (nxt === 'y' && isUnit(nxt2)) { out += String(TENS[t] + UNITS[nxt2]); i += 3; continue; }
      if (isUnit(nxt) && UNITS[nxt] > 0) { out += String(TENS[t] + UNITS[nxt]); i += 2; continue; }
      out += String(TENS[t]); i++; continue;
    }
    if (t in TEENS) {
      // "nineteen fifty-two" is a year: 19 + 52; "nineteen hundred" handled by hundred
      out += String(TEENS[t]); i++; continue;
    }
    if (isUnit(t)) {
      const nx = tokens[i + 1]?.toLowerCase();
      if (nx === 'hundred' || nx === 'cien' || nx === 'ciento') { out += String(UNITS[t]); const after = tokens[i + 2]?.toLowerCase(); if (!(after in TENS || after in TEENS || isUnit(after))) out += '00'; else if (isUnit(after) && !(after in TENS)) out += '0'; i += 2; continue; }
      if (nx === 'thousand' || nx === 'mil') { out += String(UNITS[t]); const after = tokens[i + 2]?.toLowerCase(); if (!(after in TENS || after in TEENS || isUnit(after) || after in ES_HUNDREDS)) out += '000'; else out += '0'; i += 2; continue; }
      out += String(UNITS[t]).repeat(pendingMult); pendingMult = 1; i++; continue;
    }
    if (t === 'mil') { out += '1'; i++; continue; }
    if (t === 'hundred' || t === 'thousand' || t === 'cien' || t === 'ciento') { out += t === 'thousand' ? '000' : '00'; i++; continue; }
    i++;   // a letter of an id ("M B R"), or "y"
  }
  return out || null;
}

// A run: number words, digit groups and single letters, joined by spaces, commas, dots, dashes or slashes. "oh"/"o" and
// single letters only count inside a run that has at least two real number tokens.
const TOKEN = new RegExp(`(?:${NUMW}|\\d+|[A-Za-z])(?![\\p{L}\\d])`, 'iuy');
const SEP = /[\s,.\-/()]+|\s+(?:y|and|et)\s+/y;
function findRuns(s) {
  const runs = [];
  const re = new RegExp(`(?<![\\p{L}\\d])(?:${NUMW}|\\d+|[A-Za-z])(?![\\p{L}\\d])`, 'giu');
  let m;
  while ((m = re.exec(s))) {
    const start = m.index; let end = start + m[0].length; const toks = [m[0]], seps = [''], ends = [end];
    let pos = end;
    for (;;) {
      SEP.lastIndex = pos; const sep = SEP.exec(s);
      if (!sep || sep.index !== pos) break;
      TOKEN.lastIndex = pos + sep[0].length; const tk = TOKEN.exec(s);
      if (!tk || tk.index !== pos + sep[0].length) break;
      const prev = s[pos + sep[0].length - 1];
      if (/[\p{L}\d]/u.test(prev) && tk.index === pos) break;
      toks.push(tk[0]); seps.push(sep[0]); end = tk.index + tk[0].length; ends.push(end); pos = end;
      if (toks.length > 40) break;
    }
    const fullEnd = end;
    // a run does not end on a lone letter after a full stop or comma ("… six six oh one. I will"), nor on "y"/"and"
    while (toks.length > 1 && ((/^[A-Za-z]$/.test(toks.at(-1)) && /[.,;]/.test(seps.at(-1))) || /^(?:y|and|et|o|oh)$/i.test(toks.at(-1)) && /[.,;]/.test(seps.at(-1)))) { toks.pop(); seps.pop(); ends.pop(); end = ends.at(-1); }
    re.lastIndex = end;
    // trim weak tokens (lone letters, "oh"/"o", "un"/"una", "y") at either end
    const weak = t => /^[A-Za-z]$/.test(t) && !/^o$/i.test(t) ? 'letter' : /^(?:oh|o|un|una|uno|y)$/i.test(t) ? 'weak' : null;
    const strong = toks.filter(t => !weak(t) && !/^[A-Za-z]$/.test(t));
    // round-8 security audit: a run of lone letters ("a. a. a. …") was trimmed back to its first token and re-read from
    // the next one, 40 tokens at a time (100 KB took ~0.8 s). A run with no number token at all cannot hold a shorter
    // run that has one, so reading resumes after it.
    if (!strong.length) re.lastIndex = fullEnd;
    if (strong.length < 2 && !(strong.length === 1 && /^\d{3,}$/.test(strong[0]))) continue;
    runs.push({ start, end, toks, text: s.slice(start, end) });
  }
  return runs;
}

const SSN_CTX = /\b(?:ssn|ss#|s\.s\.n\.?|social(?:\s+security)?(?:\s+(?:number|no\.?|#))?|seguro\s+social|num[eé]ro\s+de\s+s[eé]curit[eé]\s+sociale)\b[^.?!\n]{0,40}$/i;
const LAST4_CTX = /\b(?:last\s+(?:four|4)(?:\s+digits)?|ends?\s+(?:in|with)|ending\s+(?:in|with)|termina\s+en|[uú]ltimos\s+(?:cuatro|4)|se\s+termine\s+par)\b[^.?!\n]{0,30}$/i;
const ID_CTX = /\b(?:member|membership|policy|group|subscriber|insurance|insurer|medicaid|medicare|mrn|medical\s+record|record|chart|patient|account|acct|id|ident(?:ifier|ification)|card|plan|claim|rx|prescription|license|licencia|n[uú]mero\s+de\s+(?:afiliado|socio|p[oó]liza|seguro|expediente)|afiliado|p[oó]liza|expediente|carnet|num[eé]ro\s+d['e]\s*(?:adh[eé]rent|s[eé]curit[eé]\s+sociale|dossier))\b[^.?!\n]{0,40}$/i;
const PHONE_CTX = /\b(?:call|text|phone|cell|mobile|number|tel|teléfono|telefono|celular|llámame|llamame|appelez|portable|t[eé]l[eé]phone|reach me|contact)\b[^.?!\n]{0,40}$/i;

/**
 * PHONE / MRN / SSN / DOB / DATE spans for identifiers written (partly) in words.
 * @param mode 'pii' | 'phi' (phi seals every date in words, as it does digit dates)
 */
export function spelledSpans(text, { mode = 'pii' } = {}) {
  const s = String(text ?? '');
  const out = [];
  // dates in words
  for (const re of (HAS_MONTH.test(s) ? DATE_WORD_RES : [])) {
    re.lastIndex = 0;
    for (const m of s.matchAll(re)) {
      const v = m[0].replace(/^(?:the|el|le)\s+/i, '');
      const start = m.index + m[0].indexOf(v);
      // a bare "may 4" is a date; "may" alone or "march on" is not (the day is required by the pattern)
      const before = s.slice(Math.max(0, start - 40), start);
      const dob = DOB_BEFORE.test(before);
      const hasYear = /(?:19|20)\d{2}|nineteen|twenty|thousand|mil\b|mille/i.test(v);
      if (dob || mode === 'phi' || hasYear) out.push({ start, end: start + v.length, type: dob ? 'DOB' : 'DATE', value: v });
    }
  }
  BIRTH_YEAR.lastIndex = 0;
  if (HAS_BIRTHWORD.test(s)) for (const m of s.matchAll(BIRTH_YEAR)) { const v = m[1]; const start = m.index + m[0].lastIndexOf(v); out.push({ start, end: start + v.length, type: 'DOB', value: v }); }
  // number runs
  for (const r of findRuns(s)) {
    const digits = runDigits(r.toks.map(t => t.toLowerCase()));
    const words = r.toks.filter(t => !/^\d+$/.test(t) && !/^[A-Za-z]$/.test(t)).length;
    const letters = r.toks.filter(t => /^[A-Za-z]$/.test(t) && !/^o$/i.test(t)).length;
    if (!digits) continue;
    const before = s.slice(Math.max(0, r.start - 60), r.start);
    // a run of plain digits with no word or separator inside is left to the digit patterns (phi-seal EXTRA / membrane)
    const plain = words === 0 && letters === 0 && /^\d+$/.test(r.text);
    let type = null;
    if ((SSN_CTX.test(before) || LAST4_CTX.test(before) && /\b(?:ssn|social|seguro social|s[eé]curit[eé] sociale)\b/i.test(s.slice(Math.max(0, r.start - 80), r.start + 40))) && digits.length >= 4) type = 'SSN';
    else if (ID_CTX.test(before) && (digits.length >= 4 || letters >= 2) && (words >= 1 || letters >= 2)) type = 'MRN';
    else if (digits.length >= 7 && words >= 1) type = digits.length === 9 && SSN_CTX.test(before) ? 'SSN' : 'PHONE';
    else if (PHONE_CTX.test(before) && digits.length >= 7 && words >= 1) type = 'PHONE';
    else if (LAST4_CTX.test(before) && digits.length === 4 && (words || !plain)) type = 'SSN';
    if (!type || (plain && type !== 'SSN')) continue;
    // keep the letters of an id ("M B R seven seven …") but not a leading article
    let { start, end } = r;
    const lead = s.slice(start, end).match(/^(?:(?:a|an|o|y)\s+)(?=\S)/i);
    if (lead && type !== 'MRN') start += lead[0].length;
    out.push({ start, end, type, value: s.slice(start, end) });
  }
  // "SSN ends in 6601", "last four of my social: 6601" — a bare four digits after SSN-last-four context
  const L4 = /\b(?:ssn|social(?:\s+security)?(?:\s+number)?|seguro\s+social)\b[^.?!\n\d]{0,30}?(?:last\s+(?:four|4)|ends?\s+(?:in|with)|ending\s+(?:in|with)|termina\s+en|[uú]ltimos\s+(?:cuatro|4))[^.?!\n\d]{0,12}(\d{4})(?!\d)|(?:last\s+(?:four|4)|[uú]ltimos\s+(?:cuatro|4))(?:\s+digits)?\s+(?:of\s+(?:my|his|her|the)\s+|de\s+(?:mi|su)\s+)?(?:ssn|social(?:\s+security)?|seguro\s+social)[^.?!\n\d]{0,12}(\d{4})(?!\d)/gi;
  for (const m of s.matchAll(L4)) { const v = m[1] || m[2]; const start = m.index + m[0].lastIndexOf(v); out.push({ start, end: start + v.length, type: 'SSN', value: v }); }
  return out;
}

// ── Names: nicknames and cognates ─────────────────────────────────────────────────────────────────────────────────────
// Each line is one group of names that stand for each other (English, Spanish, a few French). Groups may share a name.
const NICK_GROUPS = `robert roberto bob bobby bobbie rob robbie robby bert beto rober robertito
alberto albert al bert beto
elizabeth elisabeth liz lizzie lizzy beth betty betsy eliza libby elisa isabel isabella bella elise lisa
william will willy willie bill billy liam guillermo memo
richard rick ricky rich richie dick ricardo
james jim jimmy jamie jaime
john johnny jack jon juan juanito
joseph joe joey jose josé pepe pepito
michael mike mikey mick miguel
thomas tom tommy tomas tomás
charles charlie chuck chaz carlos carlitos
margaret maggie meg peggy marge margie margarita greta
katherine catherine kathryn kathy cathy kate katie kat cat kitty catalina
jennifer jen jenny jenn
patricia pat patty patsy trish tricia
patrick pat paddy patricio
susan suzanne sue susie suzy susana
deborah debra debbie deb
rebecca becky becca
christopher chris topher cristobal cristóbal
christina christine kristin tina chris cristina
daniel dan danny dani
anthony tony antonio toño tonio
nicholas nick nicky nicolas nicolás
alexander alex alec sasha alejandro alejo
alexandra alex lexi sandra alejandra
francisco frank pancho paco francis cisco
frances fran francie francisca paquita
manuel manny manolo manu
jesus jesús chuy chucho
guadalupe lupe lupita
dolores lola lolita
ignacio nacho
eduardo edward ed eddie ted teddy lalo
victoria vicky tori viki
samuel sam sammy
benjamin ben benny benji
matthew matt matty mateo
andrew andy drew andres andrés
steven stephen steve stevie esteban
david dave davey davide
jonathan jon jonny
gregory greg
timothy tim timmy
kenneth ken kenny
ronald ron ronnie
donald don donny
raymond ray ramon ramón
henry hank harry enrique kike
harold harry hal
lawrence larry laurence lorenzo
gerald jerry gerardo gerry
jeffrey jeff geoffrey
abigail abby abbie
amanda mandy
cynthia cindy
dorothy dot dottie
helen helena elena ellen nell lena
eleanor ellie nora leonor
josephine josie jo josefina pepa
kimberly kim
madeline madeleine maddie maddy
megan meg
pamela pam
sandra sandy
teresa theresa terry tess tessa tere
valerie val
virginia ginny
maria mary marie mari molly polly maría
ana ann anna annie anita
luis louis lou lucho
fernando fer nando
rafael rafa
gabriel gabe gabi
gabriela gabriella gabby gabi
guillermina mina
mercedes meche
rosario chayo charo
consuelo chelo
concepcion concepción concha conchita
jose-maria chema
salvador chava
roberta bobbie robbie berta
nathaniel nate nathan nat
zachary zach zack
joshua josh
benedict ben
leonard leo len lenny
cristian christian chris
isabel isabelle chabela isa belle`.split('\n').map(l => l.trim().split(/\s+/).filter(Boolean));
const NICK_INDEX = new Map();
for (const g of NICK_GROUPS) for (const n of g) { const k = fold(n); if (!NICK_INDEX.has(k)) NICK_INDEX.set(k, new Set()); for (const x of g) NICK_INDEX.get(k).add(x); }
function fold(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); }

/** Nicknames and cognates of one first name, capitalised (the name itself excluded). */
export function nameVariants(name) {
  const k = fold(name);
  const set = NICK_INDEX.get(k);
  if (!set) return [];
  return [...set].filter(x => fold(x) !== k).map(x => x.charAt(0).toUpperCase() + x.slice(1));
}
/** Initials of a two- or three-part name in the forms people write: "R.A.", "R. A.", "R.A". */
export function initialsOf(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(p => /^\p{L}/u.test(p));
  if (parts.length < 2) return [];
  const ini = parts.map(p => p[0].toUpperCase());
  return [ini.join('.') + '.', ini.join('. ') + '.', ini.join('.')];
}
