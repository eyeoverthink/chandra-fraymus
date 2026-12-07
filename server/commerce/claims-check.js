/**
 * Grounded-claims checker for site copy and ad scripts (R1-10).
 *
 * Given marketing copy (or a script) and the source facts it may say (product sheet text), every sentence that makes
 * a factual claim — a number, a superlative, a comparison, a health or efficacy claim — is checked against the
 * sources, and every regulated word ("cures", "clinically proven", "#1", "FDA approved"…) is flagged unless a source
 * line says it about the same thing. No model is called: grounding is word overlap in the manner of
 * server/media/fact-check.js (its topic-word discount is reused), and numbers must trace to a source line with the
 * same unit ("30 ml" is not "30 days").
 *
 * What a verdict means:
 *   supported   — one source line holds most of the claim's words, every number (with its unit), and any
 *                 superlative, comparison or regulated word the claim uses. Not proof the claim is true: only that it
 *                 stays within the sources.
 *   unsupported — the sources do not carry it (the reason names what is missing).
 *   regulated   — unsupported AND it uses a regulated word. A drug claim on a cosmetic can be illegal even when true;
 *                 a sourced drug claim is still listed under `regulated` with a warning.
 *   not_a_claim — no number, superlative, comparison, efficacy or regulated word ("Shop now.").
 * The rule lists are a skincare/wellness starting point written by hand, not a regulator's list.
 */
import { contentWords } from '../media/citation-shot.js';
import { topicStems } from '../media/fact-check.js';

const MATCH_MIN = 0.5;
const MAX_COPY = 50_000;
const MAX_SOURCES = 200_000;

const DISEASE = String.raw`(?:acne|eczema|psoriasis|rosacea|dermatitis|infections?|inflammation|scars?|scarring|melasma|hyperpigmentation|wounds?|sunburns?|burns|cancer|insomnia|hair loss|hair growth|bald\w*|cold sores?|cellulite|blemish\w*|breakouts?|wrinkles|arthritis|pain|anxiety|depression|diabetes|blood pressure|itch\w*|warts?|fungus|fungal|bacteria)`;
const NEAR = String.raw`\s+(?:[\w'-]+\s+){0,3}?`;

/** Regulated words. `category`: drug (disease / structure-function), endorsement, absolute. */
export const REGULATED_RULES = [
  { term: 'cure', category: 'drug', re: /\bcur(?:e|es|ed|ing)\b/i },
  { term: 'heal', category: 'drug', re: /\bheal(?:s|ed|ing)?\b/i },
  { term: 'treat', category: 'drug', re: new RegExp(String.raw`\btreat(?:s|ed|ing|ments?)?(?:${NEAR}${DISEASE}\b|\s+for\b)`, 'i') },
  { term: 'prevent', category: 'drug', re: new RegExp(String.raw`\bprevent(?:s|ed|ing|ion)?${NEAR}${DISEASE}\b`, 'i') },
  { term: 'disease verb', category: 'drug',
    re: new RegExp(String.raw`\b(?:eliminat|remov|eras|reduc|dissolv|stop|clear|fight|kill|reliev|lower|restor|get rid of|banish)\w*(?!\s+(?:the\s+)?(?:look|appearance)\b)${NEAR}${DISEASE}\b`, 'i') },
  { term: 'anti-inflammatory / antimicrobial', category: 'drug', re: /\b(?:anti-?inflammatory|anti-?bacterial|anti-?microbial|antiseptic|disinfect\w*|antifungal)\b/i },
  { term: 'collagen production', category: 'drug', re: /\b(?:boost|stimulat|increas|rebuild)\w*\s+(?:[\w-]+\s+){0,2}?collagen\b/i },
  { term: 'cell regeneration', category: 'drug', re: /\b(?:regenerat\w*|cell(?:ular)?\s+(?:regeneration|renewal|level)|repair\w*\s+(?:damaged\s+)?(?:dna|cells?))\b/i },
  { term: 'reverses aging', category: 'drug', re: /\brevers\w*\s+(?:[\w-]+\s+){0,2}?(?:aging|ageing|damage)\b/i },
  { term: 'FDA approved', category: 'drug', re: /\bFDA[- ](?:approved|cleared)\b/i },
  { term: 'medical grade', category: 'drug', re: /\b(?:medical|pharmaceutical)[- ]grade\b|\bprescription[- ]strength\b/i },
  { term: 'burns fat', category: 'drug', re: /\bburns?\s+fat\b|\bfat[- ]burning\b/i },
  { term: 'clinically proven', category: 'endorsement', re: /\b(?:clinically|scientifically)\s+(?:proven|tested|shown)\b/i },
  { term: 'dermatologist tested', category: 'endorsement', re: /\b(?:dermatologist|doctor|physician)[- ](?:recommended|approved|tested)\b/i },
  { term: '#1', category: 'absolute', re: /(?:#\s?1\b|\bnumber one\b|\bno\.\s?1\b)/i },
  { term: 'guaranteed', category: 'absolute', re: /\bguarantee[ds]?\b/i },
  { term: 'miracle', category: 'absolute', re: /\bmiracle\b/i },
  { term: '100%', category: 'absolute', re: /\b100\s?%\s*(?:natural|organic|safe|effective|pure)\b/i },
  { term: 'free-from', category: 'absolute', re: /\b(?:chemical|toxin)[- ]free\b|\bnon[- ]toxic\b|\bhypoallergenic\b|\brisk[- ]free\b/i },
  { term: 'permanent', category: 'absolute', re: /\bpermanent(?:ly)?\b/i },
];

const SUPERLATIVE = /(?:#\s?1\b|\b(?:best|number one|leading|top[- ]rated|fastest|strongest|most (?:effective|powerful|advanced|popular|trusted)|unbeatable|ultimate|world'?s (?:first|best|only)|first[- ]ever|unmatched|unrivall?ed|revolutionary)\b)/i;
const COMPARISON = /\b(?:than|versus|vs\.?|compared (?:to|with)|outperforms?|beats|twice as|three times|\d+\s?x|\d+ times|unlike other|better|faster|stronger|longer[- ]lasting)\b/i;
const EFFICACY = /\b(?:reduc\w*|improv\w*|firm\w*|hydrat\w*|brighten\w*|smooth\w*|clear\w*|fad(?:e|es|ed|ing)|boost\w*|protect\w*|repair\w*|restor\w*|results?|visibl\w*|works?|lift\w*|tighten\w*|plump\w*|sooth\w*|nourish\w*|moisturi[sz]\w*|lasts?|effective)\b/i;

// first 6 letters, plural s dropped (fact-check.js); hyphenated words split ("8-week" → "week")
const stem = w => w.replace(/'s$/, '').replace(/(?<=..[^s])s$/, '').slice(0, 6);
const stems = s => [...new Set(contentWords(String(s).replace(/-/g, ' ')).map(stem))].filter(w => !/^\d/.test(w));

const stripHtml = s => String(s || '').replace(/<\/(p|li|h\d|div|br)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
/** Sentences and lines of a text; short source lines ("Volume: 30 ml.") are kept, unlike citation-shot's sentences(). */
export function splitLines(text, min = 3) {
  return stripHtml(text).split(/\n+/).flatMap(l => l.split(/(?<=[.!?])\s+(?=\S)/)).map(s => s.replace(/\s+/g, ' ').trim()).filter(s => s.length >= min);
}

/** Numbers with the unit after them: "30 ml" → {value:'30', unit:'ml'}, "87%" → {value:'87', unit:'%'}, "8-week" → week. */
export function numbersWithUnits(s) {
  const out = [];
  for (const m of String(s).matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    const value = m[0].replace(/,/g, '');
    const after = String(s).slice(m.index + m[0].length);
    const pct = /^\s?(?:%|percent\b)/i.test(after);
    const word = (after.match(/^[\s-]*([a-z]+)/i) || [])[1];
    out.push({ value, unit: pct ? '%' : word ? stem(word.toLowerCase()) : '' });
  }
  return out;
}

/** Regulated words in a line (one entry per rule). */
export function findRegulated(text) {
  const out = [];
  for (const r of REGULATED_RULES) {
    const m = String(text).match(r.re);
    if (m) out.push({ term: r.term, category: r.category, match: m[0].trim() });
  }
  return out;
}

function claimTypes(text) {
  const t = [];
  if (/\d/.test(text)) t.push('number');
  if (SUPERLATIVE.test(text)) t.push('superlative');
  if (COMPARISON.test(text)) t.push('comparison');
  if (EFFICACY.test(text)) t.push('efficacy');
  return t;
}

function traceNumber(n, lines) {
  for (const l of lines) {
    const hit = numbersWithUnits(l).find(x => x.value === n.value && (!n.unit || !x.unit || x.unit === n.unit));
    if (hit) return l;
  }
  return null;
}

function bestLine(lines, topic, text) {
  const q = stems(text).filter(w => !topic.has(w));
  let best = null;
  for (const l of lines) {
    const have = new Set(stems(l));
    const hits = q.filter(w => have.has(w)).length;
    const score = q.length ? hits / q.length : 0;
    if (!best || score > best.score) best = { line: l, score: +score.toFixed(3), hits };
  }
  return { q, best };
}

function judge(text, n, lines, topic, { regulatedOnly }) {
  const regulated = findRegulated(text);
  const types = claimTypes(text);
  if (regulated.length && !types.includes('health')) types.push('health');
  if (!types.length) return { n, text, verdict: 'not_a_claim', types, regulated, numbers: [] };
  const numbers = numbersWithUnits(text).map(x => ({ ...x, sourceLine: lines.length ? traceNumber(x, lines) : null }));
  if (regulatedOnly) {
    return { n, text, types, regulated, numbers, verdict: regulated.length ? 'regulated' : 'not_checked',
      why: regulated.length ? `uses ${regulated.map(r => `"${r.match}"`).join(', ')} and no product sheet was given to source it` : 'no product sheet given: only regulated words were checked' };
  }
  const missing = numbers.filter(x => !x.sourceLine).map(x => x.value + (x.unit && x.unit !== '%' ? ' ' + x.unit : x.unit));
  const numberOnly = types.length === 1 && types[0] === 'number';
  const { q, best } = bestLine(lines, topic, text);
  const reasons = [];
  if (missing.length) reasons.push(`says ${missing.join(', ')}, which no source line holds`);
  let line = null;
  if (numberOnly) {
    line = numbers[0]?.sourceLine || null;
  } else if (!best || q.length < 1) {
    reasons.push('too little beyond the product name to ground');
  } else {
    line = best.line;
    const need = Math.min(2, q.length);
    if (best.score < MATCH_MIN || best.hits < need) reasons.push(`the closest source line shares ${best.hits} of its ${q.length} words`);
    const inLine = numbers.filter(x => !numbersWithUnits(best.line).some(y => y.value === x.value));
    if (!missing.length && inLine.length) reasons.push(`${inLine.map(x => x.value).join(', ')} is in the sources but not in the line that carries the claim`);
    const sup = text.match(SUPERLATIVE), cmp = text.match(COMPARISON);
    if (sup && !new RegExp(sup[0].replace(/[.*+?^${}()|[\]\\#]/g, '\\$&'), 'i').test(best.line)) reasons.push(`the superlative "${sup[0]}" is not in the sources`);
    if (cmp && !new RegExp(`\\b${cmp[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(best.line)) reasons.push(`the comparison "${cmp[0]}" is not in the sources`);
    for (const r of regulated) {
      const rule = REGULATED_RULES.find(x => x.term === r.term);
      if (!rule.re.test(best.line)) reasons.push(`"${r.match}" is a regulated ${r.category} claim the sources do not make`);
    }
  }
  const supported = !reasons.length && !!line;
  const out = { n, text, types, regulated, numbers, sourceLine: line, score: best?.score ?? null,
    verdict: supported ? 'supported' : regulated.length ? 'regulated' : 'unsupported' };
  if (!supported) out.why = reasons.join('; ') || 'no source line carries it';
  const drug = regulated.filter(r => r.category === 'drug');
  if (supported && drug.length) out.warning = `drug claim (${drug.map(r => r.match).join(', ')}): sourced, but on a cosmetic it may still need regulatory review`;
  return out;
}

/**
 * Check copy against sources. With no sources (empty text) only regulated words are judged (`mode: 'regulated_only'`).
 * Never throws for odd input; throws a 400-shaped error only for missing copy.
 */
export function checkClaims(copy, sources = '') {
  const text = typeof copy === 'string' ? copy : JSON.stringify(copy ?? '');
  if (!text.trim()) throw Object.assign(new Error('copy is required'), { status: 400 });
  const src = typeof sources === 'string' ? sources : Array.isArray(sources) ? sources.join('\n') : JSON.stringify(sources ?? '');
  const lines = splitLines(src.slice(0, MAX_SOURCES));
  const regulatedOnly = !lines.length;
  const topic = lines.length >= 3 ? topicStems(lines) : new Set();
  const claims = splitLines(text.slice(0, MAX_COPY), 2).map((s, i) => judge(s, i + 1, lines, topic, { regulatedOnly }));
  const count = v => claims.filter(c => c.verdict === v).length;
  const summary = { claims: claims.filter(c => c.verdict !== 'not_a_claim').length, supported: count('supported'),
    unsupported: count('unsupported'), regulated: count('regulated'), notChecked: count('not_checked') };
  summary.flagged = summary.unsupported + summary.regulated;
  return { mode: regulatedOnly ? 'regulated_only' : 'grounded', sourceLines: lines.length, topic: [...topic], claims, summary,
    meaning: 'supported = a source line holds the claim\'s words, numbers (with units) and any superlative, comparison or regulated word; it is not proof the claim is true' };
}

/** Text of pipeline content ({product:{…}, blog:{…}}) that a shopper reads. */
function contentText(content) {
  if (!content || typeof content !== 'object') return String(content || '');
  const parts = [];
  for (const k of ['product', 'blog']) {
    const c = content[k];
    if (!c) continue;
    for (const f of ['title', 'description', 'body', 'excerpt', 'seo_title', 'seo_description']) if (c[f]) parts.push(String(c[f]));
  }
  return parts.join('\n') || (content.raw_response ? String(content.raw_response) : '');
}

/**
 * Review-stage hook: run the checker on the reviewed content and add its findings to the review's issues. A drug
 * claim the sources do not make holds the content back (`approved: false`), since an approved run may auto-publish.
 */
export function reviewClaims(review, content, productSheet = '') {
  const text = contentText(content);
  const base = { ...(review || {}), issues: [...(review?.issues || [])] };
  if (!text.trim()) return { ...base, claimsCheck: null };
  const check = checkClaims(text, productSheet || '');
  for (const c of check.claims) {
    if (c.verdict === 'regulated') base.issues.push(`claims: "${c.text}" — ${c.why}`);
    else if (c.verdict === 'unsupported') base.issues.push(`claims: unsupported "${c.text}" — ${c.why}`);
  }
  const drug = check.claims.some(c => c.verdict === 'regulated' && c.regulated.some(r => r.category === 'drug'));
  if (drug) base.approved = false;
  return { ...base, claimsCheck: check };
}

export function claimsToolDefinition() {
  return {
    name: 'commerce.check_claims',
    group: 'commerce',
    risk: 'safe',
    description: 'Check marketing copy, a product page or an ad script for claims the product sheet does not support: numbers, "best"/"#1", comparisons, health claims like "cures" or "clinically proven". Give the copy and the source facts; every flagged line says why. No model is used.',
    parameters: {
      type: 'object',
      properties: {
        copy: { type: 'string', maxLength: MAX_COPY, description: 'The copy or script to check' },
        sources: { type: 'string', maxLength: MAX_SOURCES, description: 'Product sheet / source facts the copy may say (leave empty to check regulated words only)' },
      },
      required: ['copy'],
    },
    execute: async ({ args } = {}) => {
      try { return checkClaims(args?.copy, args?.sources || ''); }
      catch (e) { return { error: e.message }; }
    },
  };
}

export function installClaimsRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  app.get('/api/commerce/claims-check/rules', route((_req, res) => {
    res.json({ regulated: REGULATED_RULES.map(r => ({ term: r.term, category: r.category, pattern: r.re.source })),
      superlative: SUPERLATIVE.source, comparison: COMPARISON.source, efficacy: EFFICACY.source });
  }));
  app.post('/api/commerce/claims-check', route((req, res) => {
    const { copy, sources } = req.body || {};
    if (typeof copy !== 'string' || !copy.trim()) return res.status(400).json({ error: 'copy (string) required' });
    if (sources != null && typeof sources !== 'string') return res.status(400).json({ error: 'sources must be a string' });
    res.json(checkClaims(copy, sources || ''));
  }));
}
