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

/**
 * Answer one question. `chat(messages, opts)` is the model (the pool in production, a stand-in in tests).
 * @returns {{ status: 'answered'|'escalate', reply, answer, citations, dropped, unsupportedNumbers, passages, query, lang }}
 */
export async function answerQuestion({ question, kb, chat, lang = 'en', kbLang = 'en', limit = 4 }) {
  const q = String(question || '').trim();
  const tr = lang !== kbLang ? await translateQuery(q, lang, kbLang, { chat }) : { text: q, translated: false };
  const passages = kb.search(tr.text, { limit }).map((p, i) => ({ ...p, label: `K${i + 1}` }));
  const base = { query: tr.text, translated: tr.translated, lang, passages: passages.map(({ label, docId, title, score, coverage }) => ({ label, docId, title, score, coverage })) };
  if (!passages.length) return { status: 'escalate', reply: say('escalate', lang), answer: null, citations: [], dropped: [], unsupportedNumbers: [], why: 'no passage in the knowledge base matches', ...base };
  let raw = '';
  try { raw = await chat(answerMessages({ question: q, passages, lang }), { temperature: 0.1, label: 'support:answer', priority: 'interactive' }); }
  catch (e) { return { status: 'escalate', reply: say('escalate', lang), answer: null, citations: [], dropped: [], unsupportedNumbers: [], why: `model error: ${e.message}`, ...base }; }
  const c = checkAnswer(raw, passages);
  if (!c.grounded) return { status: 'escalate', reply: say('escalate', lang), answer: null, citations: [], dropped: c.dropped, unsupportedNumbers: c.unsupportedNumbers,
    why: c.unknown ? 'the passages do not answer it' : c.unsupportedNumbers.length ? 'the answer states a number no quote supports' : 'no quote could be found in its source', ...base };
  const sources = c.citations.map(x => `${say('source', lang)}: ${x.title} — “${x.quote}”`).join('\n');
  return { status: 'answered', reply: `${c.answer}\n\n${sources}`, answer: c.answer, citations: c.citations, dropped: c.dropped, unsupportedNumbers: [], ...base };
}
