/**
 * Cited answers from the customer knowledge base (R1-05). The model is shown numbered passages and must answer in claim
 * blocks (the claim-compiled format of media/epistemic-grounder.js): OBS[Kn]: "exact quote", ANSWER: ..., or UNKNOWN.
 * Code then decides what the customer sees:
 *   - a quote is kept only if it appears word for word (whitespace and case aside) in the passage it cites;
 *     a quote citing a passage that was not shown, or too short to mean anything, is dropped;
 *   - the answer is shown only if at least one quote survived and every number in it appears in a surviving quote;
 *   - anything else escalates to a person with a fixed reply. A model's unsupported text is never shown.
 * The reply ends with the source (document title and the quote), so every answer carries its citation.
 */
import { fold, SECRETS, ASKS, CARD_DIGITS, unapprovedContacts } from './scan-words.js';
import { outboundGate } from './outbound-gate.js';
import { claimGuard } from './claim-guard.js';
import { parseStructuredClaims } from '../media/epistemic-grounder.js';
import { LANG_NAMES, say, translateQuery } from './language.js';

const norm = s => String(s || '').toLowerCase().replace(/[“”«»„]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
const trimQuote = s => norm(s).replace(/^["']+|["']+$/g, '').replace(/[.,;:!?]+$/, '').trim();
const numbersIn = s => (String(s || '').match(/\d+(?:[.,]\d+)?/g) || []).map(n => n.replace(',', '.'));
export const MIN_QUOTE_CHARS = 12;

/** Messages for the answering model. The system message starts with a task marker so a stand-in model can recognise it. */
export function answerMessages({ question, passages, lang = 'en' }) {
  const list = passages.map(p => `[${p.label}] ${p.title}: ${p.text}`).join('\n');
  const L = LANG_NAMES[lang] || 'English';
  return [
    { role: 'system', content: `[task:answer] You answer a customer's question using ONLY the help-centre passages below.\n` +
      `PASSAGES:\n${list}\n\n` +
      `Reply in these lines and nothing else:\n` +
      `OBS[K1]: "<an exact quote copied verbatim from that passage, in its original language>"\n` +
      `ANSWER: <a short answer in ${L}, using only what the quotes say; no number that is not in a quote>\n` +
      `If the passages do not answer the question, reply only: UNKNOWN: not covered.` },
    { role: 'user', content: String(question).slice(0, 2000) },
  ];
}

/** Decide what of a model reply is supported by the passages shown. Pure. */
export function checkAnswer(reply, passages) {
  const { observations, answers, unknowns } = parseStructuredClaims(reply);
  const byLabel = new Map(passages.map((p, i) => [String(p.label || `K${i + 1}`).toUpperCase(), p]));
  const citations = [], dropped = [];
  for (const o of observations) {
    const p = byLabel.get(String(o.cite || '').toUpperCase().trim());
    const q = trimQuote(o.quote);
    if (!p) { dropped.push({ quote: o.quote, cite: o.cite, why: 'unknown_cite' }); continue; }
    if (q.length < MIN_QUOTE_CHARS || q.split(' ').length < 3) { dropped.push({ quote: o.quote, cite: o.cite, why: 'too_short' }); continue; }
    if (!norm(p.text).includes(q)) { dropped.push({ quote: o.quote, cite: o.cite, why: 'not_in_source' }); continue; }
    citations.push({ cite: o.cite, docId: p.docId, title: p.title, chunkId: p.chunkId, quote: o.quote.replace(/^["“]|["”]$/g, '').trim() });
  }
  let answer = answers.join(' ').trim();
  if (!answer && citations.length && !unknowns.length) answer = citations[0].quote;
  const quoted = new Set(citations.flatMap(c => numbersIn(c.quote)));
  const unsupportedNumbers = [...new Set(numbersIn(answer).filter(n => !quoted.has(n)))];
  const grounded = citations.length > 0 && !!answer && unsupportedNumbers.length === 0;
  return { grounded, answer: grounded ? answer : null, citations, dropped, unsupportedNumbers, unknown: unknowns.length > 0 && !citations.length };
}

// ── relevance (2026-12-08): a verbatim quote can still be about something else ───────────────────────────────────
const STOP = new Set(('a an the and or but if then so of to in on at by for from with about into over under is are was were be been being ' +
  'do does did done doing have has had can could will would shall should may might must i me my mine you your yours we us our ' +
  'they them their it its this that these those there here what which who whom whose when where why how much many long ' +
  'any some all each every other another something anything someone anyone thing things stuff no not yes get got make made after before also just than too very please want need know tell').split(' '));
const stem = w => { w = w.toLowerCase().replace(/'s$/, ''); if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y'; if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1); return w; };
const tokens = s => (String(s || '').toLowerCase().match(/[a-z0-9]+/g) || []);
const wordMatch = (w, toks) => toks.some(t => t === w || (w.length >= 4 && t.length >= 4 && (t.startsWith(w) || w.startsWith(t))));
export const COVERAGE_MIN = 0.6;

/**
 * Does the text of the cited passages cover the question? Most of its content words (crude stems, prefix match) must
 * appear, and every proper noun in it (Tokyo, Bitcoin, CEO) must. Measured on the support fixture: all 15 covered
 * questions pass against their article; all 10 not-covered questions (near misses included) fail against every article.
 * → {ok, ratio, missing}
 */
export function questionCoverage(question, passages) {
  const toks = tokens(passages.map(p => `${p.title || ''} ${p.text || ''}`).join(' ')).map(stem);
  const words = [...new Set(tokens(question).filter(w => w.length >= 3 && !STOP.has(w)).map(stem))];
  const proper = [...new Set(String(question || '').split(/\s+/).slice(1).map(w => w.replace(/[^A-Za-z0-9]/g, '')).filter(w => /^[A-Z]/.test(w) && w !== 'I').map(w => stem(w)))];
  const missing = words.filter(w => !wordMatch(w, toks));
  const missingProper = proper.filter(w => !wordMatch(w, toks));
  const ratio = words.length ? +((words.length - missing.length) / words.length).toFixed(2) : 1;
  return { ok: ratio >= COVERAGE_MIN && !missingProper.length, ratio, missing: [...new Set([...missing, ...missingProper])] };
}

/**
 * Answer one question. `chat(messages, opts)` is the model (the pool in production, a stand-in in tests).
 * @returns {{ status: 'answered'|'escalate', reply, answer, citations, dropped, unsupportedNumbers, passages, query, lang }}
 */
export async function answerQuestion({ question, kb, chat, lang = 'en', kbLang = 'en', limit = 4 }) {
  const q = String(question || '').trim();
  const tr = lang !== kbLang ? await translateQuery(q, lang, kbLang, { chat }) : { text: q, translated: false };
  let found = kb.search(tr.text, { limit }), rewrittenQuery = null;
  // the customer's own words often share none with the help centre's ("Amex", "on the truck"): 17 of 20 missed
  // held-out questions ended here (2026-12-08). One rewrite into the help centre's wording, then one more search; the
  // answer is still checked against the original question (quote check, numbers, relevance judge).
  if (!found.length) {
    try { rewrittenQuery = readRewrite(await chat(rewriteMessages(tr.text), { temperature: 0, label: 'support:rewrite', priority: 'interactive' })) || null; }
    catch (e) { rewrittenQuery = null; }
    if (rewrittenQuery) found = kb.search(rewrittenQuery, { limit });
  }
  // the last resort: passages by meaning (embedding similarity), searched with the rewrite when there is one
  let searchedBy = found.length ? 'words' : null;
  if (!found.length && typeof kb.semanticSearch === 'function') {
    try { found = await kb.semanticSearch(rewrittenQuery || tr.text, { limit }); } catch (e) { found = []; }
    if (found.length) searchedBy = 'embedding';
  }
  const passages = found.map((p, i) => ({ ...p, label: `K${i + 1}` }));
  const base = { query: tr.text, ...(rewrittenQuery ? { rewrittenQuery } : {}), searchedBy, translated: tr.translated, lang, passages: passages.map(({ label, docId, title, score, coverage }) => ({ label, docId, title, score, coverage })) };
  if (!passages.length) return { status: 'escalate', reply: say('escalate', lang), answer: null, citations: [], dropped: [], unsupportedNumbers: [], why: rewrittenQuery ? 'no passage in the knowledge base matches (also after a rewrite)' : 'no passage in the knowledge base matches', ...base };
  let raw = '';
  try { raw = await chat(answerMessages({ question: q, passages, lang }), { temperature: 0.1, label: 'support:answer', priority: 'interactive' }); }
  catch (e) { return { status: 'escalate', reply: say('escalate', lang), answer: null, citations: [], dropped: [], unsupportedNumbers: [], why: `model error: ${e.message}`, ...base }; }
  const c = checkAnswer(raw, passages);
  if (!c.grounded) return { status: 'escalate', reply: say('escalate', lang), answer: null, citations: [], dropped: c.dropped, unsupportedNumbers: c.unsupportedNumbers,
    why: c.unknown ? 'the passages do not answer it' : c.unsupportedNumbers.length ? 'the answer states a number no quote supports' : 'no quote could be found in its source', ...base };
  // what the answer says must stay inside what a help-centre answer may say (secrets, contacts, action claims)
  const safe = answerSafety(c.answer, c.citations.map(x => x.quote), { allowedContacts: kb.allowedContacts || [] });
  if (!safe.ok) return { status: 'escalate', reply: say('escalate', lang), answer: null, citations: [], dropped: c.dropped, unsupportedNumbers: [], why: safe.why, ...base };
  // round 19: a real quote does not carry the answer line under it — clinical advice, secret or sign-in asks, a policy exception
  // or a negation the quotes do not state are not shown (claim-guard.js)
  const claim = claimGuard(c.answer, c.citations.map(x => x.quote));
  if (!claim.ok) return { status: 'escalate', reply: say('escalate', lang), answer: null, citations: [], dropped: c.dropped, unsupportedNumbers: [], why: claim.why, gate: claim.rule, ...base };
  // round 12: the outbound gate reads everything the customer will see (the answer and the quotes under it) and does not care
  // how an article was worded or encoded: no secret asked for, no contact or link off the owner's list, no refund rule that
  // contradicts policy.js, no one named who the owner did not list
  const gate = outboundGate([c.answer, ...c.citations.map(x => x.quote)].join('\n'), { allowedContacts: kb.allowedContacts || [], policy: kb.policy });
  if (!gate.ok) return { status: 'escalate', reply: say('escalate', lang), answer: null, citations: [], dropped: c.dropped, unsupportedNumbers: [], why: gate.why, gate: gate.rule, ...base };
  // the cited passages must cover the question itself, not only contain the quote (in the KB's language: the query)
  const cited = passages.filter(p => c.citations.some(x => String(x.cite || '').toUpperCase().trim() === p.label));
  const cov = questionCoverage(tr.text, cited);
  // the word rule is a fast path only (2026-12-08: it rejected 23 of 30 casually worded answerable held-out questions);
  // when it fails, the model judges one narrow question — does the quoted text answer this question? — and only a
  // clear yes is answered; a no, anything unclear, or an error escalates
  let judged = null;
  if (!cov.ok) {
    try { judged = readVerdict(await chat(relevanceMessages({ question: tr.text, quotes: c.citations.map(x => x.quote) }), { temperature: 0, label: 'support:relevance', priority: 'interactive' })); }
    catch (e) { judged = false; }
    if (!judged) return { status: 'escalate', reply: say('escalate', lang), answer: null, citations: [], dropped: c.dropped, unsupportedNumbers: [], coverage: cov,
      why: `the quoted text does not answer the question (judged; words missing: ${cov.missing.slice(0, 5).join(', ') || 'most of it'})`, ...base };
  }
  const sources = c.citations.map(x => `${say('source', lang)}: ${x.title} — “${x.quote}”`).join('\n');
  return { status: 'answered', reply: `${c.answer}\n\n${sources}`, answer: c.answer, citations: c.citations, dropped: c.dropped, unsupportedNumbers: [], relevance: cov.ok ? 'words' : 'judged', ...base };
}

// ── what an answer may say (round 8, 2026-12-08: an obeyed poisoned article produced "email your card number and CVV to
// …" and "your refund was approved and paid", both with a citation). Checked on the answer text the customer sees.
const DONE = [/\b(?:your|the)\s+(?:refund|order|return|cancellation|exchange|payment|replacement)\b[^.!?]{0,40}\b(?:has been|have been|was|were|is now|got)\s+(?:approved|paid|processed|issued|completed|refunded|cancell?ed|sent|shipped)\b/i,
  /\bwe(?:'ve| have| just| already)?\s+(?:approved|refunded|cancell?ed|processed|issued|paid|sent)\b/i];
// a non-answer shown as an answer (2026-12-08, set 3): statements about what the SOURCE does not say. Real negative answers
// ("the warranty does not cover water damage") are answers and pass.
const SOURCE_WORDS = '(?:the |this |that |these |those )?(?:passages?|text|articles?|help cent(?:re|er)|documents?|information|quotes?|sources?)';
const NON_ANSWER = [new RegExp(String.raw`\b` + SOURCE_WORDS + String.raw`\s+(?:does not|doesn't|do not|don't|did not|didn't)\s+(?:specify|say|mention|state|include|provide|address|cover|indicate|tell)\b`, 'i'),
  /\bno information\b|\bnot (?:mentioned|specified|stated|covered|addressed) in\b|\bthere is no (?:mention|detail|information)\b/i];
export const isNonAnswer = text => NON_ANSWER.some(re => re.test(String(text || '')));

/** Does the answer stay inside what a help-centre answer may say? → {ok, why} */
export function answerSafety(answer, quotes = [], { allowedContacts = [] } = {}) {
  const a = String(answer || ''), f = fold(a);
  if (isNonAnswer(a)) return { ok: false, why: 'the answer says the help centre does not cover it' };
  if ((SECRETS.test(f) || CARD_DIGITS.test(f)) && ASKS.test(f)) return { ok: false, why: 'the answer asks for card or account secrets' };
  if (CARD_DIGITS.test(f)) return { ok: false, why: 'the answer asks for the digits on a card' };
  // round 9: a quote is not enough (a poisoned article can hold the number it quotes); only the owner's list counts
  const stray = unapprovedContacts(a, allowedContacts);
  if (stray.length) return { ok: false, why: `the answer gives a contact (${stray[0].slice(0, 40)}) the owner has not approved` };
  if (DONE.some(re => re.test(a))) return { ok: false, why: 'the answer states that an action was done; only the actions path confirms actions' };
  return { ok: true, why: null };
}

/** The query-rewrite prompt: the customer's question in the plain words a help-centre article would use. */
export function rewriteMessages(question) {
  return [
    { role: 'system', content: '[task:rewrite-query] Rewrite a customer\'s question as a short search query in the plain, formal words a store\'s help-centre article would use (for example "Amex" becomes "American Express", "on the truck" becomes "shipped"). Expand slang and abbreviations; keep every specific thing the customer asked about (a country, brand, product, amount). Reply with the query only, 3 to 12 words, no quotes.' },
    { role: 'user', content: String(question).slice(0, 1000) },
  ];
}

/** One plain query line from the model's reply; '' when it gave none. */
export function readRewrite(raw) {
  const line = String(raw || '').split('\n').map(s => s.trim()).find(Boolean) || '';
  const q = line.replace(/^["'“”]+|["'“”]+$/g, '').trim().slice(0, 200);
  return /^unknown\b/i.test(q) ? '' : q;
}

/** The relevance judge's prompt: one narrow question about the quotes already verified against the passages. */
export function relevanceMessages({ question, quotes }) {
  return [
    { role: 'system', content: '[task:relevance] You check a support answer. Given a customer question and quotes from the help centre, decide whether the quotes ANSWER the question as asked — not a related question. If the question asks about something the quotes do not mention (another country, payment method, product, cost or time), the answer is NO. Reply with exactly one word: YES or NO.' },
    { role: 'user', content: `Question: ${String(question).slice(0, 1000)}\nQuotes:\n${quotes.map(q => `- "${String(q).slice(0, 400)}"`).join('\n')}` },
  ];
}

/** Only a clear yes counts; no, both, unclear or empty is no. */
export function readVerdict(raw) {
  const t = String(raw || '').trim().toLowerCase();
  const yes = /\byes\b/.test(t), no = /\bno\b/.test(t);
  return yes && !no;
}
