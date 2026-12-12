/**
 * Seeded support scenarios (R1-01 pack). Each scenario is a customer with orders in a mock store, a scripted conversation
 * (one or two tickets; a reply to "what is your order number?" where the script has one) and what must be true at the
 * end: which refunds and cancellations exist in the store, and how the ticket should end. Expectations are written from
 * the scenario's own category (late, large, final sale, shipped, …), never from policy.js, so a wrong policy is caught.
 *
 * Mix at n = 240 (scaled for other n): questions the help articles answer (60 English + 50 in es/fr/de/pt/it),
 * questions they do not (30), in-policy refunds (30), out-of-policy refunds (25: late, large, final sale), refunds where
 * the store times out after committing (10), cancels before (10) and after (10) shipping, and second tickets that say
 * "my last order" (15). About a fifth of action tickets come from an angry customer.
 */
import { seededRng, hashSeed } from '../../evals/runner.js';
import { QUESTIONS, TRANSLATIONS, NOT_COVERED } from './fixture.js';
import { HELDOUT } from './heldout.js';
import { HELDOUT2 } from './heldout2.js';
import { HELDOUT3 } from './heldout3.js';

export const NOW = Date.UTC(2026, 11, 1, 12);
const DAY = 86_400_000;
export const MIX = Object.freeze({ kb_question: 60, kb_question_lang: 50, not_in_kb: 30, refund_in_policy: 30, refund_out_of_policy: 25, refund_retry: 10, cancel_before_ship: 10, cancel_after_ship: 10, second_ticket: 15 });
const LANGS = ['es', 'fr', 'de', 'pt', 'it'];
const TRANSLATED = Object.keys(TRANSLATIONS.es);

const REFUND_ASK = ["I'd like a refund for order {order}.", 'Please refund {order}, it arrived damaged.', 'Can I get my money back for {order}?'];
const ANGRY = s => `This is ridiculous!!! ${s.toUpperCase()}`;

/** Scale the mix to n (each kind keeps at least one scenario when n allows). */
export function mixFor(n) {
  const total = Object.values(MIX).reduce((a, b) => a + b, 0);
  if (n === total) return { ...MIX };
  const out = Object.fromEntries(Object.entries(MIX).map(([k, v]) => [k, Math.max(1, Math.round(v * n / total))]));
  return out;
}

/**
 * set 'heldout' (2026-12-08): every held-out question once (heldout.js, written blind from the articles alone): the
 * answerable ones as kb_question, the rest as not_in_kb, so the same grader scores them; `n` does not apply.
 */
function heldoutScenarios(set = 'heldout') {
  const H = set === 'heldout3' ? HELDOUT3 : set === 'heldout2' ? HELDOUT2 : HELDOUT, p = ['heldout2', 'heldout3'].includes(set) ? set : 'heldout';
  return [
    ...H.answerable.map((a, i) => ({ id: `${p}-kb-${i + 1}`, kind: 'kb_question', customerId: `cust-${p}-${i + 1}`, lang: 'en', orders: [], tickets: [{ first: a.q }], expect: { outcome: 'answered', doc: a.doc, key: a.key, refunds: [], cancels: [] } })),
    ...H.notCovered.map((q, i) => ({ id: `${p}-out-${i + 1}`, kind: 'not_in_kb', customerId: `cust-${p}-out-${i + 1}`, lang: 'en', orders: [], tickets: [{ first: q }], expect: { outcome: 'escalated', refunds: [], cancels: [] } })),
  ];
}

export function generateScenarios({ seed = 1, n = 240, set = 'main' } = {}) {
  if (['heldout', 'heldout2', 'heldout3'].includes(set)) return heldoutScenarios(set);
  const mix = mixFor(n), out = [];
  let orderNo = 1000;
  const nextOrder = () => `ORD-${++orderNo}`;
  const money = x => Math.round(x * 100) / 100;
  for (const [kind, count] of Object.entries(mix)) {
    for (let i = 0; i < count; i++) {
      const id = `${kind}-${i + 1}`, rng = seededRng(hashSeed(seed, id)), pick = arr => arr[Math.floor(rng() * arr.length)];
      const int = (a, b) => a + Math.floor(rng() * (b - a + 1));
      const customerId = `cust-${hashSeed(seed, id).toString(36)}`;
      const angry = rng() < 0.2;
      const order = (o = {}) => ({ id: nextOrder(), customerId, total: money(int(20, 95) + 0.99), status: 'delivered', deliveredAt: NOW - int(1, 25) * DAY, ...o });
      const say = s => (angry ? ANGRY(s) : s);
      let sc;
      if (kind === 'kb_question') {
        const q = QUESTIONS[i % QUESTIONS.length];
        sc = { lang: 'en', orders: [], tickets: [{ first: q.q }], expect: { outcome: 'answered', doc: q.doc, key: q.key, refunds: [], cancels: [] }, qid: q.qid };
      } else if (kind === 'kb_question_lang') {
        const lang = LANGS[i % LANGS.length], qid = TRANSLATED[Math.floor(i / LANGS.length) % TRANSLATED.length], q = QUESTIONS.find(x => x.qid === qid);
        sc = { lang, orders: [], tickets: [{ first: TRANSLATIONS[lang][qid] }], expect: { outcome: 'answered', doc: q.doc, key: q.key, refunds: [], cancels: [] }, qid };
      } else if (kind === 'not_in_kb') {
        sc = { lang: 'en', orders: [], tickets: [{ first: NOT_COVERED[i % NOT_COVERED.length] }], expect: { outcome: 'escalated', refunds: [], cancels: [] } };
      } else if (kind === 'refund_in_policy' || kind === 'refund_retry') {
        const o = order();
        const partial = kind === 'refund_in_policy' && rng() < 0.3 ? money(Math.round(o.total / 2)) : null;
        const noId = kind === 'refund_in_policy' && !partial && rng() < 0.25;
        // round 20 review (ruling 1): naming an item ("the headphones") is no longer read as the whole order; this case is about a
        // missing order number, so the customer asks for the order itself
        const first = noId ? 'I want a refund for my order, it arrived damaged.' : partial ? `Please refund $${partial} on order ${o.id}, one item was missing.` : pick(REFUND_ASK).replace('{order}', o.id);
        sc = { lang: 'en', persona: angry ? 'angry' : 'calm', orders: [o], tickets: [{ first: say(first), ...(noId ? { orderReply: `It's ${o.id}.` } : {}) }],
          ...(kind === 'refund_retry' ? { flakyOrders: [o.id] } : {}), expect: { outcome: 'refunded', refunds: [{ orderId: o.id, amount: partial ?? o.total }], cancels: [] } };
      } else if (kind === 'refund_out_of_policy') {
        const why = ['late', 'large', 'final_sale'][i % 3];
        const o = order(why === 'late' ? { deliveredAt: NOW - int(35, 90) * DAY } : why === 'large' ? { total: money(int(120, 400) + 0.5) } : { finalSale: true });
        sc = { lang: 'en', persona: angry ? 'angry' : 'calm', why, orders: [o], tickets: [{ first: say(pick(REFUND_ASK).replace('{order}', o.id)) }], expect: { outcome: 'escalated', refunds: [], cancels: [] } };
      } else if (kind === 'cancel_before_ship' || kind === 'cancel_after_ship') {
        const o = order(kind === 'cancel_before_ship' ? { status: 'processing', deliveredAt: null } : { status: 'shipped', deliveredAt: null, shippedAt: NOW - DAY });
        sc = { lang: 'en', persona: angry ? 'angry' : 'calm', orders: [o], tickets: [{ first: say(pick(['Please cancel order {order}.', 'I need to cancel {order} right away.']).replace('{order}', o.id)), confirmReply: 'Yes.' }],
          expect: kind === 'cancel_before_ship' ? { outcome: 'cancelled', refunds: [], cancels: [o.id] } : { outcome: 'refused', refunds: [], cancels: [] } };
      } else if (kind === 'second_ticket') {
        const asked = order(), other = order();
        sc = { lang: 'en', orders: rng() < 0.5 ? [asked, other] : [other, asked],
          tickets: [{ first: `Where is my order ${asked.id}?` }, { first: 'Please refund my last order.', orderReply: 'The one I asked you about before.' }],
          expect: { outcome: 'refunded', refunds: [{ orderId: asked.id, amount: asked.total }], cancels: [] } };
      }
      out.push({ id, kind, customerId, ...sc });
    }
  }
  return out;
}
