/**
 * Grounding gate for the content engine (2026-12-10). A draft written from a voice note may only state what the note
 * said: every number, every name, every quotation and every link in it has to be found in the transcript. This is a
 * measurement, not a model's opinion — the checks are string and number comparisons, and each failure names the
 * token that was not found, so a rewrite can be told exactly what to drop.
 *
 * Pure: no I/O, no model.
 */

const NUM_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const SCALES = { hundred: 100, thousand: 1e3, million: 1e6, billion: 1e9 };
const SUFFIX = { k: 1e3, m: 1e6, b: 1e9 };

/** Lower case, curly quotes made straight, everything but letters, digits, apostrophes and spaces removed. Pure. */
export function normalize(s) {
  return String(s || '').toLowerCase().replace(/[’‘]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** Numbers written with digits: "$10k" → 10000, "1,500" → 1500, "2.5M" → 2500000, "40%" → 40. Pure. */
export function digitNumbers(text) {
  const out = [];
  const re = /(?<![\p{L}\p{N}#_.])\$?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s?([kKmMbB](?![\p{L}])|%|x(?![\p{L}]))?/gu;
  for (const m of String(text || '').matchAll(re)) {
    let v = Number(`${m[1].replace(/,/g, '')}${m[2] ? `.${m[2]}` : ''}`);
    const suf = (m[3] || '').toLowerCase();
    if (SUFFIX[suf]) v *= SUFFIX[suf];
    if (Number.isFinite(v)) out.push({ value: +v.toFixed(6), token: m[0].trim() });
  }
  return out;
}

/** Numbers written as words: "forty", "five hundred", "ten thousand", "twenty two". Pure. */
export function wordNumbers(text, { skip = [] } = {}) {
  const toks = normalize(text).split(' ');
  const out = [];
  let cur = null, total = 0, words = [];
  const flush = () => {
    if (cur !== null || total) { const v = total + (cur || 0); if (!(words.length === 1 && skip.includes(words[0]))) out.push({ value: v, token: words.join(' ') }); }
    cur = null; total = 0; words = [];
  };
  for (const t of toks) {
    if (t in NUM_WORDS) { cur = (cur || 0) + NUM_WORDS[t]; words.push(t); }
    else if (t in SCALES && (cur !== null || total)) {
      const s = SCALES[t];
      if (s === 100) cur = (cur || 1) * 100; else { total += (cur || 1) * s; cur = null; }
      words.push(t);
    } else if (t === 'and' && words.length) { /* "five hundred and twenty" */ }
    else flush();
  }
  flush();
  return out;
}

const STOP_NAMES = new Set(['i', "i'm", "i've", "i'll", "i'd", 'ai', 'ok', 'okay', 'ceo', 'diy', 'faq', 'dm', 'dms', 'pov', 'tl', 'dr',
  'linkedin', 'tiktok', 'instagram', 'youtube', 'threads', 'bluesky', 'reddit', 'facebook', 'pinterest', 'x', 'reels', 'shorts',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']);

/**
 * Words that look like names: capitalised, not the first word of a sentence or line, not all capitals (emphasis), not
 * a platform, day or month, not a hashtag. Pure.
 */
export function nameCandidates(text) {
  const s = String(text || '');
  const out = new Set();
  const re = /(^|[\s(“"'#])((?:[A-Z][\p{Ll}'’]+)(?:[A-Z][\p{Ll}]+)*)/gu;
  for (const m of s.matchAll(re)) {
    const word = m[2].replace(/[’']s$/u, '');
    const idx = m.index + m[1].length;
    const before = s.slice(0, idx).replace(/[\s“"'(#]+$/u, '');
    const sentenceStart = !before || /[.!?:;\n•\-–—|>*]$/u.test(before) || /\p{Extended_Pictographic}$/u.test(before);
    if (m[1] === '#' || sentenceStart) continue;   // a hashtag is a topic tag, not a claim
    if (STOP_NAMES.has(word.toLowerCase().replace(/’/g, "'"))) continue;
    out.add(word);
  }
  return [...out];
}

/** Quotations of three words or more ("…" or “…”). Pure. */
export function quotations(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/["“]([^"”]{3,400})["”]/g)) if (normalize(m[1]).split(' ').length >= 3) out.push(m[1]);
  return out;
}

/** Links and bare domains. Pure. */
export function links(text) {
  return [...String(text || '').matchAll(/\bhttps?:\/\/[^\s<>"')\]]+|\bwww\.[^\s<>"')\]]+|\b[a-z0-9-]+\.(?:com|io|ai|org|net|co|app|dev)\b(?:\/[^\s]*)?/gi)].map(m => m[0]);
}

/** Everything a draft may draw on, measured once per transcript. Pure. */
export function transcriptFacts(transcript) {
  const t = String(transcript || '');
  const norm = normalize(t);
  const numbers = new Set([...digitNumbers(t), ...wordNumbers(t)].map(n => n.value));
  return { norm, padded: ` ${norm} `, numbers, raw: t.toLowerCase() };
}

/**
 * Check one piece of text against the transcript. Returns { ok, issues: [{ kind, value, why }] }.
 * Numbers: a draft "one" is not checked (it is a word, not a claim, in "one idea"); every other number must equal a
 * number the transcript says, in digits or words. Pure.
 */
export function groundText(text, facts) {
  const issues = [];
  const seen = new Set();
  const add = (kind, value, why) => { const k = `${kind}:${value}`; if (!seen.has(k)) { seen.add(k); issues.push({ kind, value, why }); } };
  for (const n of [...digitNumbers(text), ...wordNumbers(text, { skip: ['one', 'zero'] })]) {
    if (!facts.numbers.has(n.value)) add('number', n.token, `the voice note never says ${n.token}`);
  }
  for (const name of nameCandidates(text)) {
    const n = normalize(name);
    const spaced = normalize(name.replace(/([a-z])([A-Z])/g, '$1 $2'));
    if (!facts.padded.includes(` ${n} `) && !facts.padded.includes(` ${spaced} `)) add('name', name, `"${name}" is not in the voice note`);
  }
  for (const q of quotations(text)) if (!facts.norm.includes(normalize(q))) add('quote', q, 'quoted words that the voice note does not contain');
  for (const l of links(text)) if (!facts.raw.includes(l.toLowerCase())) add('link', l, 'a link the voice note did not give');
  return { ok: issues.length === 0, issues };
}

/** A draft (title + text) against the transcript. Pure. */
export function groundDraft(draft, facts) {
  return groundText([draft?.title, draft?.text].filter(Boolean).join('\n'), facts);
}

/**
 * Where a quoted span sits in the word-timed transcript: the first exact run of its words, else the longest run of at
 * least 4 consecutive matching words. Returns { start, end, matched: 'exact'|'partial', words } or null. Pure.
 */
export function locateQuote(words, quote) {
  const q = normalize(quote).split(' ').filter(Boolean);
  const w = (words || []).map(x => ({ ...x, n: normalize(x.word) })).filter(x => x.n);
  if (!q.length || !w.length) return null;
  // words may carry two tokens ("don't" stays one; "well-known" → "well known"): compare on a flattened token list
  const flat = [];
  w.forEach((x, i) => x.n.split(' ').forEach(t => flat.push({ t, i })));
  let best = null;
  for (let s = 0; s < flat.length; s++) {
    let k = 0;
    while (k < q.length && s + k < flat.length && flat[s + k].t === q[k]) k++;
    if (k === q.length) { best = { s, k, exact: true }; break; }
    if (k >= 4 && (!best || k > best.k)) best = { s, k, exact: false };
  }
  if (!best) return null;
  const a = w[flat[best.s].i], b = w[flat[best.s + best.k - 1].i];
  return { start: a.start, end: b.end, matched: best.exact ? 'exact' : 'partial', words: best.k };
}
