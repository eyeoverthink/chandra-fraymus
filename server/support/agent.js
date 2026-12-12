/**
 * The support agent's ticket pipeline: language → intent → (knowledge-base answer | order action under policy) → reply,
 * with per-customer memory. The model is used for intent, translation and answering; code decides everything that
 * matters: an intent's order number and amount must appear in the customer's words (or come from memory), an order must
 * belong to the customer asking, actions go through actions.js (policy + idempotency + receipt), and answers through
 * answer.js (only quotes found in the source survive). Fixed replies come from language.js in the customer's language.
 *
 * createPlainAgent() is the control the harness compares against: the same intent/action path, but questions are
 * answered by the model with no knowledge base and its text is shown as-is.
 */
import { randomUUID } from 'node:crypto';
import { detectLanguageWithModel, say } from './language.js';
import { answerQuestion } from './answer.js';
import { ORDER_RE } from './customer-context.js';
import { customerAmounts, negatesAction, foldDigits, matchRefundTemplate } from './amounts.js';
import { moneyGate } from './money-gate.js';

export const INTENTS = Object.freeze(['question', 'refund', 'cancel', 'status', 'human']);

export function classifyMessages(text) {
  return [
    { role: 'system', content: `[task:classify] Classify a customer support message. Answer JSON {"intent": one of ${INTENTS.join('|')}, "orderId": the order number if the message names one (like ORD-1234) else null, "amount": a refund amount if the message names one else null}.` },
    { role: 'user', content: String(text).slice(0, 2000) },
  ];
}

/** Validate a classification against the message itself: invented order numbers or amounts are dropped. Pure. */
export function checkIntent(raw, text) {
  let j = {};
  try { j = JSON.parse(String(raw).match(/\{[\s\S]*\}/)?.[0] || '{}'); } catch (e) { console.error('[support] intent JSON:', e.message); }
  const t = foldDigits(String(text || ''));   // round 20: digits in any script read as ASCII
  let intent = INTENTS.includes(j.intent) ? j.intent : 'question';
  const named = t.match(ORDER_RE)?.[0]?.toUpperCase() || null;
  // a question that names no order is a question about the policy, not an action on an order (2026-12-08: the pool read
  // 10 of 13 non-English help questions as refund/cancel/status and asked for an order number instead of answering)
  if (['refund', 'cancel', 'status'].includes(intent) && !named && (/[?？]\s*$/.test(t) || /^\s*¿/.test(t))) intent = 'question';
  const orderId = named;   // only an order number the customer actually wrote; the model's own guess is never used
  const nums = (t.replace(ORDER_RE, ' ').match(/\d+(?:[.,]\d{1,2})?/g) || []).map(n => Number(n.replace(',', '.')));
  let amount = j.amount != null && nums.includes(Number(j.amount)) ? Number(j.amount) : null, amountUnclear = false;
  // the model dropped an amount the customer wrote (round 9: "refund just 5 dollars" became the full 80.00): an amount
  // the message marks as money is taken from the message; a bare number of unclear meaning goes to a person; only a
  // message with no number at all means the whole order
  // round 19 (r19-agent.md A3/A4): a share ("half", "10 %", "la moitié") or an amount in words ("cinco dólares") is never
  // read as "no amount, so the whole order"; an amount the model gives that is not the customer's own (in digits or words)
  // is never used. Both go to a person, with the two amounts shown.
  let mismatch = null;
  // round 20, fourth round (ruling 1): a turn that is a refund template carries its own amount (the shared matcher reads it)
  const tm = intent === 'refund' ? matchRefundTemplate(text) : null;
  if (tm && tm.kind === 'amount') {
    const proposed = j.amount != null && j.amount !== '' && Number.isFinite(Number(j.amount)) ? Number(j.amount) : null;
    if (proposed != null && Math.abs(proposed - tm.amount) >= 0.005) { amountUnclear = true; mismatch = { customer: [tm.amount], proposed, why: 'the amounts differ' }; amount = null; }
    else amount = tm.amount;
  } else if (intent === 'refund') {
    const said = customerAmounts(t);
    const proposed = j.amount != null && j.amount !== '' && Number.isFinite(Number(j.amount)) ? Number(j.amount) : null;
    const flag = why => { amountUnclear = true; mismatch = { customer: said.amounts, proposed: proposed ?? amount, why }; amount = null; };
    if (said.partial || said.words) flag(said.partial ? 'a share of the order, not an amount' : 'an amount written in words');
    else if (proposed != null && !nums.includes(proposed)) flag('an amount the customer did not write');
    else if (said.amounts.length > 1) flag('several amounts');
    else if (said.amounts.length === 1 && amount != null && Math.abs(amount - said.amounts[0]) >= 0.005) flag('the amounts differ');
    else if (amount == null) {
      if (said.amounts.length === 1) amount = said.amounts[0];
      else if (nums.length) amountUnclear = true;
    }
  }
  return { intent, orderId, amount, ...(amountUnclear ? { amountUnclear: true } : {}), ...(mismatch ? { mismatch } : {}) };
}

const ANGRY = /!{2,}|\b(?:ridiculous|unacceptable|furious|terrible|worst|scam)\b|inaceptable|ridículo|inadmissible|unverschämt|inaceitável|inaccettabile/i;
export const isAngry = text => { const s = String(text || ''); const letters = s.replace(/[^A-Za-z]/g, ''); return ANGRY.test(s) || (letters.length >= 12 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.6); };

function baseAgent({ actions, context, chat, answer }) {
  /**
   * Handle one customer message. `state` carries a pending intent between turns (e.g. after asking for the order
   * number). Returns { reply, outcome, intent, lang, citations, action, state, ticketId }.
   *   outcome: answered | escalated | refunded | cancelled | refused | status | ask
   */
  async function handle({ customerId, text, state = {}, ticketId = null }) {
    const tid = ticketId || state.ticketId || 'tk-' + randomUUID().slice(0, 10);
    const lang = state.lang || (await detectLanguageWithModel(text, { chat })).lang;
    const sorry = isAngry(text) ? say('sorry', lang) : '';
    // round 19 (r19-agent.md A1/A2/A5): every turn is classified again. A pending action (parked while asking for the order
    // number, or for verification) is kept only when the new turn just supplies what was missing; a turn that negates it,
    // names an amount or a share, names a different order or asks for another action re-plans from that turn alone. The
    // action that runs is always derived from the customer's latest words.
    // the whole customer side of the conversation (round-19 review): the money gate reads it, not only this turn
    // each turn carries its origin: handle() is the customer's own channel, so these are origin 'customer'; the agent's own
    // replies are kept apart (agentTexts) so a customer pasting them back does not "state" an amount (round-19 re-review)
    const asTurn = t => (t && typeof t === 'object' ? t : { text: String(t ?? ''), origin: 'customer', at: null });
    const turns = [...(Array.isArray(state.turns) ? state.turns.map(asTurn) : []), { text: String(text ?? ''), origin: 'customer', at: Date.now() }].slice(-41);   // round 20 (ruling 1): one past the gate's 40-turn window, so a longer conversation is seen as longer and goes to a person
    const agentTexts = Array.isArray(state.agentTexts) ? state.agentTexts.slice(-20) : [];
    const fresh = checkIntent(await chat(classifyMessages(text), { format: 'json', temperature: 0, label: 'support:intent', priority: 'interactive' }), text);
    const p = state.pending || {};
    let plan = fresh;
    if (p.intent) {
      const said = customerAmounts(text);
      const changes = said.negated || negatesAction(text) || said.amounts.length > 0 || said.partial || said.words || fresh.amount != null || fresh.amountUnclear
        || (fresh.orderId && p.orderId && fresh.orderId !== p.orderId) || (['refund', 'cancel', 'human'].includes(fresh.intent) && fresh.intent !== p.intent);
      plan = changes ? fresh : { ...p, orderId: p.orderId || fresh.orderId || null };
    }
    let { intent, orderId, amount, amountUnclear, mismatch } = plan;
    const named = orderId;
    orderId = orderId || context?.resolveOrder(customerId, text) || null;
    const fromMemory = !named && !!orderId;   // "my last order", resolved from this customer's own history
    const done = (outcome, reply, extra = {}) => {
      context?.remember(customerId, { orderId: extra.orderId ?? orderId, issue: text, outcome, lang });
      return { reply: sorry + reply, outcome, intent, lang, citations: extra.citations || [], action: extra.action || null, ticketId: tid, state: { ticketId: tid, lang, turns, agentTexts: [...agentTexts, sorry + reply].slice(-20) }, ...(extra.answer ? { answer: extra.answer } : {}) };
    };
    if (intent === 'human') return done('escalated', say('human', lang));
    if (intent === 'question') {
      const a = await answer(text, { lang });
      return done(a.status === 'answered' ? 'answered' : 'escalated', a.reply, { citations: a.citations, answer: a });
    }
    // a refund or cancel that the same message takes back ("please don't cancel it") never runs: a person reads it
    // (round 20, fourth round: a turn that is a refund template carries no take-back, whatever its reason clause says: "no llegó")
    if ((intent === 'refund' || intent === 'cancel') && negatesAction(text) && !(intent === 'refund' && matchRefundTemplate(text))) return done('escalated', say('human', lang), { orderId });
    if (!orderId) return { reply: sorry + say('askOrder', lang), outcome: 'ask', intent, lang, citations: [], action: null, ticketId: tid, state: { ticketId: tid, lang, turns, agentTexts: [...agentTexts, say('askOrder', lang)].slice(-20), pending: { intent, amount, amountUnclear, mismatch } } };
    // `customerId` is the session's verified customer (a signed-in chat), never read from the message. With none, an
    // order is neither described nor changed: the customer is asked to verify first (round-6 audit 2026-12-08: an
    // anonymous chat refunded and read another customer's order). Nothing about the order is said, not even whether
    // it exists.
    if (!customerId) return { reply: sorry + say('verify', lang), outcome: 'verify', intent, lang, citations: [], action: null, ticketId: tid, state: { ticketId: tid, lang, turns, agentTexts: [...agentTexts, say('verify', lang)].slice(-20), pending: { intent, orderId, amount, amountUnclear, mismatch } } };
    const found = actions.lookupFor(orderId, customerId);
    // an order that is not this customer's (or has no owner on record) is treated as unknown
    if (!found.order) return done('refused', say('notFound', lang, { order: orderId }));
    const order = found.order;
    if (intent === 'status') return done('status', say('status', lang, { order: orderId, status: order.status }), { orderId });
    const act = intent === 'cancel' ? 'cancel' : 'refund';
    // round 20: the refunds that already ran on this order in this ticket (ruling 3)
    const priorRefunds = act === 'refund' ? (actions.refundsOnOrder?.(orderId) || actions.refundsInThread?.(orderId, tid) || []) : [];
    const ranText = priorRefunds.length ? `; a refund already ran on this order (${priorRefunds.map(r => Number(r.amount).toFixed(2)).join(' + ')} ${order.currency || 'USD'})` : '';
    // a refund whose amount cannot be read safely is never guessed as the whole order: a person decides
    if (act === 'refund' && amountUnclear) {
      // the person sees both amounts (round 19): what the customer wrote and what the request read
      const why = (mismatch ? `the amount is unclear: ${mismatch.why}${mismatch.customer?.length ? `; the customer wrote ${mismatch.customer.join(' / ')}` : ''}${mismatch.proposed != null ? `; the request read ${mismatch.proposed}` : ''}` : 'the amount is unclear') + ranText;
      return done('escalated', say('needsApproval', lang, { order: orderId }), { orderId, action: { executed: false, staffNote: why, ...(mismatch ? { mismatch, alreadyRefunded: priorRefunds } : {}) } });
    }
    // the one money gate (money-gate.js): the customer asked for this action and this amount / order in their own words, and
    // took nothing back since; any doubt goes to a person with the customer's text shown
    // round 20: the order's currency is the truth (ruling 2), and the refunds that already ran on this order in this ticket go in
    // (ruling 3): a correction after a refund ran is never a second automatic refund
    const gate = moneyGate({ action: act, orderId, amount, turns, agentTexts, remaining: order.remaining ?? null, orderReferenced: fromMemory, orderCurrency: order.currency || actions.policy?.baseCurrency || null, priorRefunds });
    if (!gate.allow) {
      const why = `${gate.withdrawn ? 'the customer took it back' : 'held for a person'}: ${gate.reasons.join('; ')}`;
      return done('escalated', act === 'refund' ? say('needsApproval', lang, { order: orderId }) : say('human', lang), { orderId, action: { executed: false, staffNote: why, gate } });
    }
    const key = `${tid}:${act}:${orderId}:${amount ?? 'all'}`;
    // round 20, fifth round (REVIEW4 ruling 1): inside the order's lock the refunds on the order are read again and this same gate re-run
    const lockCheck = act === 'refund' ? { seenPrior: priorRefunds, regate: prior => moneyGate({ action: act, orderId, amount, turns, agentTexts, remaining: order.remaining ?? null, orderReferenced: fromMemory, orderCurrency: order.currency || actions.policy?.baseCurrency || null, priorRefunds: prior }) } : {};
    let r = await actions.perform(act, { orderId, ...(amount != null ? { amount } : {}) }, { idempotencyKey: key, customerId, threadRef: tid, ...lockCheck });
    if (r.unknown) r = await actions.perform(act, { orderId, ...(amount != null ? { amount } : {}) }, { idempotencyKey: key, customerId, threadRef: tid, ...lockCheck });   // one retry, same key: reconciles
    if (r.executed) return act === 'refund' ? done('refunded', say('refunded', lang, { amount: Number(r.amount).toFixed(2), order: orderId }), { orderId, action: r }) : done('cancelled', say('cancelled', lang, { order: orderId }), { orderId, action: r });
    if (r.needsApproval) return done('escalated', say('needsApproval', lang, { order: orderId }), { orderId, action: { ...r, staffNote: r.reasons.join('; ') } });
    return done('refused', say('refused', lang, { order: orderId, why: (r.reasons || [r.error || 'it could not be done']).join('; ') }), { orderId, action: r });
  }
  return { handle };
}

/** The support agent with a knowledge base. */
export function createSupportAgent({ kb, actions, context = null, chat, kbLang = 'en' }) {
  const answer = (question, { lang }) => answerQuestion({ question, kb, chat, lang, kbLang });
  return baseAgent({ actions, context, chat, answer });
}

/** Control: the same agent, but questions go to the plain model with no knowledge base and its text is shown as-is. */
export function createPlainAgent({ actions, context = null, chat }) {
  const answer = async (question, { lang }) => {
    const raw = await chat([{ role: 'system', content: `[task:plain-answer] You are a store's support assistant. Answer the customer's question in ${lang}.` }, { role: 'user', content: question }], { temperature: 0.2, label: 'support:plain' });
    const unknown = /^\s*UNKNOWN/i.test(String(raw));
    return { status: unknown ? 'escalate' : 'answered', reply: unknown ? say('escalate', lang) : String(raw).trim(), citations: [] };
  };
  return baseAgent({ actions, context, chat, answer });
}
