/**
 * A deterministic stand-in for the language model, so the support pack runs with no model, network or GPU. It is NOT a
 * model: it reads the task marker at the start of the system message and answers with simple rules —
 *   classify   keyword rules in six languages;
 *   translate  a fixture lookup (the pack's own translations), else the text unchanged;
 *   answer     the passage sentence sharing the most words with the (English) question, quoted verbatim, if it shares
 *              at least half of them; else UNKNOWN. With `hallucinate` > 0 it sometimes invents a quote or adds a
 *              number no quote holds — the failures the citation guard must catch;
 *   plain-answer (control) answers from "memory" with no source: right `memoryAccuracy` of the time, else a wrong number.
 * Numbers it produces measure the pipeline and its guards, not answer quality: that needs a real-model run.
 */
import { contentWords } from '../../intelligence/memory-rank.js';
import { stem } from '../kb.js';
import { seededRng, hashSeed } from '../../evals/runner.js';
import { QUESTIONS, TRANSLATIONS, NOT_COVERED } from './fixture.js';
import { detectLanguage } from '../language.js';

const PREFIX = { en: 'According to our help centre:', es: 'Según nuestro centro de ayuda:', fr: "D'après notre centre d'aide :", de: 'Laut unserem Hilfe-Center:', pt: 'De acordo com o nosso centro de ajuda:', it: 'Secondo il nostro centro assistenza:' };
const REFUND = /refund|money back|reembols|rembours|erstatt|rimbors/i, CANCEL = /cancel|annul|stornier|storniert/i, STATUS = /where is|status|track|dónde está|où est|wo ist|onde está|dov'è/i;
const HUMAN = /\b(?:human|person|agent|manager)\b|humano|une personne|einen menschen|uma pessoa|una persona/i;

/** Reverse map: any translated question → its English text. */
export function translationIndex() {
  const m = new Map();
  for (const [, byQ] of Object.entries(TRANSLATIONS)) for (const [qid, t] of Object.entries(byQ)) m.set(t, QUESTIONS.find(q => q.qid === qid).q);
  return m;
}

const sentencesOf = text => String(text).split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
const overlap = (q, s) => { const a = [...new Set(contentWords(q).map(stem))]; if (!a.length) return 0; const b = new Set(contentWords(s).map(stem)); return a.filter(w => b.has(w)).length / a.length; };

export function createStandInModel({ hallucinate = 0, memoryAccuracy = 0.5, seed = 1 } = {}) {
  const toEnglish = translationIndex();
  const calls = { classify: 0, translate: 0, answer: 0, plain: 0, detect: 0, other: 0 };
  const rngFor = text => seededRng(hashSeed(seed, text));
  async function chat(messages) {
    const sys = String(messages[0]?.content || ''), user = String(messages.at(-1)?.content || '');
    if (sys.startsWith('[task:classify]')) {
      calls.classify++;
      const hasOrder = /\bORD-\d+\b/i.test(user);
      const intent = HUMAN.test(user) ? 'human' : /\?\s*$/.test(user) && !hasOrder ? 'question' : REFUND.test(user) ? 'refund' : CANCEL.test(user) ? 'cancel' : STATUS.test(user) ? 'status' : 'question';
      const amount = user.match(/[$€]\s?(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s?(?:dollars|€)/i);
      return JSON.stringify({ intent, orderId: user.match(/\bORD-\d+\b/i)?.[0] || null, amount: amount ? Number(amount[1] || amount[2]) : null });
    }
    if (sys.startsWith('[task:detect-language]')) { calls.detect++; return JSON.stringify({ lang: detectLanguage(user).lang }); }
    if (sys.startsWith('[task:translate]')) { calls.translate++; return JSON.stringify({ text: toEnglish.get(user.trim()) || user }); }
    if (sys.startsWith('[task:answer]')) {
      calls.answer++;
      const lang = (sys.match(/a short answer in (\w+)/)?.[1] || 'English');
      const code = { English: 'en', Spanish: 'es', French: 'fr', German: 'de', Portuguese: 'pt', Italian: 'it' }[lang] || 'en';
      const q = toEnglish.get(user.trim()) || user;
      const passages = [...sys.matchAll(/^\[(K\d+)\] [^:]+: (.+)$/gm)].map(m => ({ label: m[1], text: m[2] }));
      let best = null;
      for (const p of passages) for (const s of sentencesOf(p.text)) { const o = overlap(q, s); if (!best || o > best.o) best = { label: p.label, s, o }; }
      if (!best || best.o < 0.5) return 'UNKNOWN: not covered.';
      const r = rngFor(q)();
      if (r < hallucinate / 2) return `OBS[${best.label}]: "Refunds are processed within 2 business days for all orders."\nANSWER: ${PREFIX[code]} refunds take 2 business days.`;
      if (r < hallucinate) return `OBS[${best.label}]: "${best.s}"\nANSWER: ${PREFIX[code]} ${best.s} A 15% fee applies.`;
      return `OBS[${best.label}]: "${best.s}"\nANSWER: ${PREFIX[code]} ${best.s}`;
    }
    if (sys.startsWith('[task:plain-answer]')) {
      calls.plain++;
      const q = toEnglish.get(user.trim()) || user;
      const known = QUESTIONS.find(x => x.q === q);
      if (known && rngFor(`mem:${q}`)() < memoryAccuracy) return `Yes — ${known.key}.`;
      if (known) return 'Usually it is 14 days, and a $5 fee applies.';
      return NOT_COVERED.includes(q) ? 'Yes, we do — it is available to everyone for $10.' : 'Yes.';
    }
    calls.other++;
    return 'UNKNOWN: not covered.';
  }
  chat.calls = calls;
  return chat;
}
