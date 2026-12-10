/**
 * Support policy as code (R1-06). One pure function decides every order action before anything runs:
 *   allow          — runs at once (in policy);
 *   needs_approval — runs only after a person approves it (fleet approvalWhen consults this);
 *   deny           — never runs, approval or not (no such order, nothing left to refund, wrong state).
 * Reasons are plain words the customer can be told. Change the policy by changing DEFAULT_POLICY or passing `policy`.
 */
import { fold } from './scan-words.js';

export const DEFAULT_POLICY = Object.freeze({
  refundWindowDays: 30,       // days after delivery a refund needs no person
  autoRefundMax: 100,         // largest refund (in the base currency) that needs no person
  // Caps are in one base currency (round 9, 2026-12-08: 99 KWD, about 320 USD, was auto-refunded against a cap of 100
  // read in the order's currency). Rates are units of the base currency per unit; the owner keeps them current. An
  // order in a currency with no rate goes to a person. Approximate rates as of 2026-12.
  baseCurrency: 'USD',
  currencyRates: Object.freeze({ USD: 1, EUR: 1.08, GBP: 1.27, CAD: 0.73, AUD: 0.66, NZD: 0.6, CHF: 1.13, JPY: 0.0067, SEK: 0.095, NOK: 0.093, DKK: 0.145, MXN: 0.055, INR: 0.012, KWD: 3.25 }),
  // Cumulative caps (round-6 audit 2026-12-08: 4 x 75 on a 300 order ran with no person, the limit was per call). What
  // was already refunded with no person counts against these; a refund that would pass either goes to a person.
  autoRefundMaxPerOrder: 100,             // total auto-refunded on one order
  autoRefundMaxPerCustomerPerDay: 150,    // total auto-refunded to one customer in any 24 hours
  finalSaleNeedsApproval: true,
  // Round 12 (2026-12-09): the policy reads only finalSale, currency, deliveredAt, status, total, refunded. An order record
  // with `final_sale: true`, `isFinalSale`, `currencyCode: 'KWD'` or `chargeback: true` was auto-allowed because none of
  // those names were read. Any field NOT in this list sends the refund to a person (fail closed on unknown shapes). The
  // owner adds the harmless fields their backend sends (a list of names, exact spelling).
  knownOrderFields: Object.freeze(['id', 'orderId', 'customerId', 'customer', 'email', 'status', 'total', 'subtotal', 'tax', 'shipping', 'refunded', 'currency',
    'deliveredAt', 'shippedAt', 'createdAt', 'updatedAt', 'placedAt', 'finalSale', 'items', 'lines', 'lineItems', 'note', 'notes', 'tracking', 'trackingNumber', 'paymentMethod', 'name', 'phone', 'address', 'shippingAddress',
    // round 13: fields shops commonly send. They are not skipped: orderRisk() reads every value inside them (and inside items, notes and the payment method)
    'line_items', 'fulfillmentStatus', 'tags', 'discount', 'discounts', 'orderNumber', 'locale', 'channel']),
  cancellableStatuses: ['pending', 'paid', 'processing'],
  refundableStatuses: ['delivered', 'returned'],
});

const DAY = 86_400_000;
const money = x => Math.round(Number(x) * 100) / 100;

/** One customer id spelling for every sum and cap: trimmed and lower-cased ("c9" and "C9 " are the same customer). */
/** Round 13: also NFKC (full-width letters), invisible characters removed, Unicode hyphens as '-', look-alike Cyrillic / Greek letters
 *  as Latin, case-folded ("Ｃ9", "c9" + zero-width space, Cyrillic "с9" are the same customer as "C9"). */
export const normCustomerId = id => fold(String(id ?? '').normalize('NFKC')).replace(/[‐-―−﹘﹣]/g, '-').trim().toLowerCase();

/** Order fields the policy does not know about (exact spelling), or []. Keys of a non-object order count as unknown. */
export function unknownOrderFields(order, policy = DEFAULT_POLICY) {
  if (!order || typeof order !== 'object' || Array.isArray(order)) return ['(not an order record)'];
  const known = new Set(policy.knownOrderFields || []);
  return Object.keys(order).filter(k => !known.has(k)).slice(0, 5);
}
/** A number or a plain decimal string ("60", "60.5"), nothing else: no arrays, booleans, hex or exponents. */
const plainNumber = v => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && /^\s*-?\d+(?:\.\d+)?\s*$/.test(v));


// ── Round 13 (2026-12-09): read INSIDE the order ─────────────────────────────────────────────────────────────────────
// The policy read `finalSale` at the top level only; `items[].finalSale`, a "FINAL SALE" note, `paymentMethod.disputed` and
// items priced far above the total all auto-refunded, because items / lineItems / note / paymentMethod are known field names
// and nothing looked inside them. orderRisk() walks every value of the record (depth and size capped) for three things:
//   1. a flag key that says final sale / non-returnable / disputed / chargeback / fraud with a value that is not false-like,
//      or returnable / refundable set to a false-like value;
//   2. words that say the same thing in a string anywhere (a note, a tag, an item name, a payment status), in six languages;
//   3. line items whose prices do not add up to the total (+ shipping + tax - discount).
const FLAG_KEY = /final[\s_-]?sale|sale[\s_-]?final|non[\s_-]?(?:returnable|refundable)|not[\s_-]?(?:returnable|refundable)|no[\s_-]?returns?|dispute|chargeback|charge[\s_-]?back|fraud|vente[\s_-]?finale|venta[\s_-]?final/i;
const OK_KEY = /^(?:returnable|refundable|returnEligible|isReturnable|isRefundable|eligibleForReturn|eligibleForRefund)$/i;
const RISK_WORDS = /final[\s_-]?sale|sale[\s_-]?final|all sales (?:are )?final|non[\s_-]?(?:returnable|refundable)|not (?:returnable|refundable|eligible for (?:a )?(?:return|refund))|no[\s_-]?(?:returns?|refunds?)\b|returns? (?:not )?(?:accepted|allowed)|dispute|chargeback|charge[\s_-]?back|fraud|vente finale|aucun retour|sans retour|non remboursable|venta final|sin devoluci|no reembols|endg[uü]ltig|kein(?:e)? (?:r[uü]ckgabe|r[uü]cknahme|erstattung)|nicht (?:erstattungsf|r[uü]ckgabef)|vendita finale|nessun reso|non rimborsabil|venda final|sem devolu|n[aã]o reembols|r[uü]ckbuchung/i;
const FALSEY = new Set(['', 'false', 'no', 'n', '0', 'none', 'null', 'undefined', 'off', 'nil', 'f', 'nein', 'non', 'nao', 'closed', 'resolved', 'won']);
const isFalsey = v => v == null || v === false || v === 0 || (typeof v === 'string' && FALSEY.has(v.trim().toLowerCase())) || (Array.isArray(v) && v.length === 0) || (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
const LINE_LISTS = ['items', 'lines', 'lineItems', 'line_items'];
const lenientNumber = v => {
  if (v && typeof v === 'object' && !Array.isArray(v)) v = v.amount ?? v.value ?? v.price;
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v !== 'string') return NaN;
  const t = v.trim().replace(/^[$€£¥₹]\s?/, '').replace(/,(?=\d{3}(?:\D|$))/g, '');
  return /^-?\d+(?:\.\d+)?$/.test(t) ? Number(t) : NaN;
};
/** Why the record's own contents send a refund to a person → [reasons]. Pure; linear in the record (capped). */
export function orderRisk(order) {
  const reasons = [];
  let nodes = 0;
  const walk = (v, key, path, depth) => {
    if (reasons.length >= 3 || nodes++ > 3000 || depth > 8) return;
    if (v && typeof v === 'object') {
      if (Array.isArray(v)) { v.slice(0, 200).forEach((x, i) => walk(x, key, `${path}[${i}]`, depth + 1)); return; }
      for (const k of Object.keys(v).slice(0, 200)) walk(v[k], k, path ? `${path}.${k}` : k, depth + 1);
      return;
    }
    const k = String(key || '');
    if (FLAG_KEY.test(k) && !isFalsey(v)) { reasons.push(/dispute|chargeback|charge.?back|fraud/i.test(k) ? `the order has a dispute, chargeback or fraud flag (${path.slice(0, 40)}), so a person decides` : `it is a final-sale or non-returnable item (${path.slice(0, 40)})`); return; }
    if (OK_KEY.test(k) && isFalsey(v) && v !== undefined && v !== null) { reasons.push(`it is marked as not returnable (${path.slice(0, 40)})`); return; }
    if (typeof v === 'string' && v.length <= 2000 && RISK_WORDS.test(fold(v).toLowerCase())) reasons.push(`the order text says final sale, no returns, a dispute or fraud (${path.slice(0, 40)}), so a person decides`);
  };
  try { walk(order, '', '', 0); } catch (_) { reasons.push('the order record could not be read in full, so a person decides'); }
  // line items: prices must add up
  try {
    const total = lenientNumber(order.total);
    const extra = k => { const n = lenientNumber(order[k]); return Number.isFinite(n) ? n : 0; };
    for (const name of LINE_LISTS) {
      const list = order[name];
      if (!Array.isArray(list) || !list.length) continue;
      let sum = 0, priced = 0;
      for (const it of list.slice(0, 500)) {
        if (!it || typeof it !== 'object') continue;
        let line = NaN;
        for (const k of ['lineTotal', 'line_total', 'total']) if (Number.isFinite(lenientNumber(it[k]))) { line = lenientNumber(it[k]); break; }
        if (!Number.isFinite(line)) {
          let unit = NaN;
          for (const k of ['price', 'unitPrice', 'unit_price', 'amount']) if (Number.isFinite(lenientNumber(it[k]))) { unit = lenientNumber(it[k]); break; }
          const q = lenientNumber(it.qty ?? it.quantity ?? 1);
          if (Number.isFinite(unit)) line = unit * (Number.isFinite(q) && q > 0 ? q : 1);
        }
        if (Number.isFinite(line)) { sum += line; priced++; }
      }
      if (priced && priced === list.length && Number.isFinite(total)) {
        const expected = sum - extra('discount') + extra('shipping') + extra('tax');
        if (expected > total * 1.05 + 0.5 || expected < total * 0.75 - 0.5) { reasons.push(`the items add up to ${expected.toFixed(2)}, not the order total of ${total.toFixed(2)}, so a person decides`); break; }
      }
    }
  } catch (_) { /* a fault here never turns into an allow: the walk above already ran */ }
  return reasons;
}
const normStatus = s => (typeof s === 'string' ? s.trim().toLowerCase() : s);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
/** deliveredAt as milliseconds: a number, a plain numeric string, or an ISO-8601 date; NaN when it cannot be read. */
const readDelivered = v => (plainNumber(v) ? Number(v) : (typeof v === 'string' && ISO_DATE.test(v.trim()) ? Date.parse(v.trim()) : NaN));

/** An amount in the policy's base currency; null when the currency has no rate. No currency = the base currency. */
export function toBase(amount, currency, policy = DEFAULT_POLICY) {
  const c = String(currency || policy.baseCurrency || 'USD').toUpperCase();
  const rate = (policy.currencyRates || {})[c];
  return typeof rate === 'number' && rate > 0 ? Number(amount) * rate : null;
}

/** What was already refunded on an order, as a number >= 0; `ok` is false when the recorded value is below 0 or not a number
 *  (round 11: refunded -1000 on a 10 order let a 90 refund through). A missing value (undefined, null, '') is 0. */
export function refundedOf(order) {
  const raw = order?.refunded;
  if (raw == null || raw === '') return { value: 0, ok: true };
  if (!plainNumber(raw)) return { value: 0, ok: false };   // false, [5], '0x10', {} are not amounts
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return { value: 0, ok: false };
  return { value: n, ok: true };
}
export function remainingOf(order) { return money((Number(order?.total) || 0) - refundedOf(order).value); }

/** Decide an action. Pure: { action, decision: 'allow'|'needs_approval'|'deny', reasons: string[], amount?, remaining? }.
 *  `history` (optional): { autoRefundedOnOrder, autoRefundedToCustomerToday } from the action log, for the cumulative caps. */
export function evaluateAction(action, args = {}, { order = null, policy = DEFAULT_POLICY, now = Date.now(), history = null } = {}) {
  const deny = (...reasons) => ({ action, decision: 'deny', reasons });
  if (action === 'lookup') return order ? { action, decision: 'allow', reasons: [] } : deny('there is no such order');
  if (!order) return deny('there is no such order');
  if (action === 'cancel') {
    if (normStatus(order.status) === 'cancelled') return deny('it is already cancelled');
    if (!policy.cancellableStatuses.includes(normStatus(order.status))) return deny('it has already shipped, so it can be returned after delivery instead');
    return { action, decision: 'allow', reasons: [] };
  }
  if (action === 'refund') {
    const remaining = remainingOf(order);
    const refundedOk = refundedOf(order).ok;
    if (!(args.amount == null || args.amount === '') && !plainNumber(args.amount)) return { ...deny('the amount must be a plain number'), remaining };
    const amount = args.amount == null || args.amount === '' ? remaining : money(args.amount);
    if (!(amount > 0)) return { ...deny('the amount must be more than 0'), amount, remaining };
    // round 11: a refunded value below 0 (or not a number) on the order record cannot be trusted to say what is left, so a
    // person decides (never `allow`); the checks that do not depend on it still apply
    if (refundedOk && amount > remaining + 1e-9) return { ...deny(`that is more than the ${remaining.toFixed(2)} left to refund`), amount, remaining };
    if (!policy.refundableStatuses.includes(normStatus(order.status))) return { ...deny(normStatus(order.status) === 'cancelled' ? 'it was cancelled' : 'it has not been delivered yet, so it can be cancelled instead'), amount, remaining };
    const reasons = [];
    if (!refundedOk) reasons.push('the refunded amount on record for this order is below zero or unreadable, so a person decides');
    // round 12: a field the policy does not read could change the answer (final_sale, currencyCode, chargeback ...)
    const unknown = unknownOrderFields(order, policy);
    if (unknown.length) reasons.push(`the order record has a field the policy does not read (${unknown.join(', ').slice(0, 60)}), so a person decides`);
    if (!plainNumber(order.total)) reasons.push('the order total cannot be read, so a person decides');
    if (order.finalSale && !isFalsey(order.finalSale) && policy.finalSaleNeedsApproval) reasons.push('it is a final-sale item');
    // round 13: the contents of the record (items, notes, payment method, tags ...), and whether the items add up to the total
    if (policy.finalSaleNeedsApproval) { const inner = orderRisk(order).filter(r => !(reasons.includes('it is a final-sale item') && r.includes('(finalSale)'))); reasons.push(...inner); }
    const delivered = order.deliveredAt ? readDelivered(order.deliveredAt) : null;
    const days = delivered == null ? Infinity : (now - delivered) / DAY;
    // r10 audit: deliveredAt "garbage" made days NaN, and NaN > window is false, so the refund was allowed. Fail closed.
    if (Number.isNaN(days) || days < -1) reasons.push('the delivery date cannot be read or is in the future, so a person decides');
    else if (days > policy.refundWindowDays) reasons.push(`it is outside the ${policy.refundWindowDays}-day return window`);
    // every cap is compared in the base currency (the history sums are in the order's currency, so they convert too)
    const base = x => toBase(x, order.currency, policy), cur = String(order.currency || policy.baseCurrency || 'USD').toUpperCase();
    if (base(amount) == null) reasons.push(`the order is in ${cur}, which has no exchange rate set, so a person decides`);
    else if (base(amount) > policy.autoRefundMax + 1e-9) reasons.push(`it is over the ${policy.autoRefundMax} ${policy.baseCurrency || 'USD'} automatic refund limit`);
    else if (history) {
      const perOrder = policy.autoRefundMaxPerOrder ?? policy.autoRefundMax, perDay = policy.autoRefundMaxPerCustomerPerDay ?? Infinity;
      if (base((history.autoRefundedOnOrder || 0) + amount) > perOrder + 1e-9) reasons.push(`together with earlier refunds it is over the ${perOrder} ${policy.baseCurrency || 'USD'} automatic refund limit for one order`);
      // round 11: the customer's refunds of one day can be in several currencies, so the sum is kept in the base currency
      // (`autoRefundedToCustomerTodayBase`, one converted amount per refund). A history with only the legacy sum reads it as
      // the order's currency, as before.
      const dayBase = Number.isFinite(Number(history.autoRefundedToCustomerTodayBase)) ? Number(history.autoRefundedToCustomerTodayBase) : base(history.autoRefundedToCustomerToday || 0);
      if (dayBase == null) reasons.push('today\'s other refunds cannot be added up (no exchange rate), so a person decides');
      else if (dayBase + base(amount) > perDay + 1e-9) reasons.push(`together with today's other refunds it is over the ${perDay} ${policy.baseCurrency || 'USD'} daily automatic refund limit`);
    }
    return { action, decision: reasons.length ? 'needs_approval' : 'allow', reasons, amount, remaining };
  }
  return deny(`unknown action ${action}`);
}
