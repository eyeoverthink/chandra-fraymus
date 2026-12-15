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
import { detectLanguageWithModel, say, render, statusPiece, englishPiece } from './language.js';
import { answerQuestion } from './answer.js';
import { ORDER_RE } from './customer-context.js';
import { customerAmounts, negatesAction, foldDigits, matchRefundTemplate, matchClarifyAnswer, orderLines, namedLines, ASKABLE_UNCLEAR, foreignCurrencies, implicitChangeAmount } from './amounts.js';
import { moneyGate, plainConfirmation, greetingOnly } from './money-gate.js';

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
  // round 30 (gap 3): the customer's own words decide between refund, cancel and a damage report when the model's label disagrees
  // (the stand-in model, and small real ones, read "I want 45 back on ORD-1" and "my order ORD-1 came with a cracked lid" as
  // questions, and "cancel ORD-1 ... money back" as a refund)
  const det = wordsIntent(t, !!named);
  // (a damage report with no refund word is an OFFER: the customer is asked whether they want a refund, see act())
  let offer = false;
  if (named && det && det !== intent && (intent === 'question' || intent === 'status' || (det === 'cancel' && intent === 'refund'))) { intent = det; offer = det === 'refund' && !W_REFUND.test(t); }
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
      // round 30 (gap 3): "I want 45 back" names the amount wanted back (in the order's currency)
      const back = said.amounts.length === 0 && !said.unclear?.length ? backAmount(t) : null;
      if (said.amounts.length === 1) amount = said.amounts[0];
      else if (back != null) amount = back;
      else if (nums.length) amountUnclear = true;
    }
  }
  return { intent, orderId, amount, ...(amountUnclear ? { amountUnclear: true } : {}), ...(mismatch ? { mismatch } : {}), ...(offer ? { offer: true } : {}) };
}

// ── Round 30 (gap 3): what the customer's own words ask for ───────────────────────────────────────────────────────────────────────
const W_REFUND = /(?<![\p{L}])(?:refund\w*|money back|my money|reimburs\w*|charge ?back|compensat\w*|credit (?:me|my card|it back)|(?:want|need|get|like|have) (?:(?:it|that|this|some|the money|my money|a part|part of it|half) )?(?:(?:US)?\$|[€£])?\s?\d*(?:[.,]\d{1,2})?\s?(?:dollars?|euros?|pounds?|bucks|quid)?\s?back|give (?:me )?(?:my |the )?money back|return my money|reembols\w*|devolu\w*|rembours\w*|erstatt\w*|r[üu]ckerstatt\w*|rimbors\w*)(?![\p{L}])/iu;
const W_CANCEL = /(?<![\p{L}])(?:cancel\w*|call off|stop (?:the|my) order|don'?t (?:want|need) (?:it|the order|this order) any ?more|anula\w*|cancela\w*|annul\w*|stornier\w*|annulla\w*)(?![\p{L}])/iu;
const W_DAMAGE = /(?<![\p{L}])(?:broken|broke|cracked|smashed|shattered|dented|damaged|leak(?:s|ing|ed|y)?|torn|ripped|scratched|chipped|faulty|defective|doesn'?t work|does not work|stopped working|won'?t (?:turn on|work|charge)|missing (?:parts?|pieces?|items?|a (?:part|piece))|wrong (?:item|size|colou?r|product)|bent|snapped|rotten|spoiled|stained|roto|rota|rotos|dañad[oa]|cass[ée]e?|ab[îi]m[ée]e?|kaputt|besch[äa]digt|quebrad[oa]|danificad[oa]|rott[oa]|danneggiat[oa])(?![\p{L}])/iu;
/** The intent the customer's words alone show: 'refund' | 'cancel' | null. A cancel word with no refund word is a cancel; a refund word
 *  is a refund; a damage report that names an order (and asks nothing) is a refund request to clarify. */
export function wordsIntent(text, namesOrder = false) {
  const t = String(text ?? '');
  // a refund or cancel the same words take back ("actually no, don't cancel it") is no request
  if (negatesAction(t)) return null;
  const refund = W_REFUND.test(t), cancel = W_CANCEL.test(t);
  if (cancel && !refund) return 'cancel';
  if (cancel && refund) return /(?<![\p{L}])(?:cancel\w*|anula\w*|cancela\w*|annul\w*|stornier\w*)(?![\p{L}])[^.?!]{0,60}(?:and|y|et|und|e)\s[^.?!]{0,20}(?:refund|money back|my money|reembols\w*|rembours\w*|erstatt\w*)/iu.test(t) ? 'cancel' : 'refund';
  if (refund) return 'refund';
  if (namesOrder && W_DAMAGE.test(t) && !/[?？]\s*$/.test(t)) return 'refund';
  return null;
}
/** "I want 45 back", "need 20 back": the amount wanted back, or null. */
export function backAmount(text) {
  const m = String(text ?? '').match(/(?<![\p{L}])(?:want|need|get|like|have|give me)\s+(?:(?:US)?\$|[€£])?\s?(\d{1,6}(?:[.,]\d{1,2})?)\s?(?:dollars?|euros?|bucks)?\s+back(?![\p{L}])/iu);
  if (!m) return null;
  const v = Number(m[1].replace(',', '.'));
  return Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null;
}

const ANGRY = /!{2,}|\b(?:ridiculous|unacceptable|furious|terrible|worst|scam)\b|inaceptable|ridículo|inadmissible|unverschämt|inaceitável|inaccettabile/i;
export const isAngry = text => { const s = String(text || ''); const letters = s.replace(/[^A-Za-z]/g, ''); return ANGRY.test(s) || (letters.length >= 12 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.6); };

// ── Round 21 (rulings 1-3): conversation state ────────────────────────────────────────────────────────────────────────────────
// The ticket's state keeps what is pending between turns:
//   { kind: 'clarify', ask }       the agent asked ONE question about a refund and waits for the answer (ruling 1)
//   { kind: 'held', card }         a refund is held for a person; `card` is the approval card the staff see (ruling 2)
//   { kind: 'confirmCancel' }      a cancel waits for the customer's "yes" (ruling 3)
//   { kind: 'reinstateOffer' }     a cancel already ran and the customer took it back: a person may be asked to reinstate it
// A change of mind ("actually make it $15", "never mind", "only the mug") updates or withdraws what is pending, and the reply says
// what changed; it never falls through to the help articles. Money still moves only through the one money gate: an answer is read
// by strict answer templates there, and the turn the question was about is checked again (money-gate.js clarifiedConformance).
const SYMBOL = { USD: '$', EUR: '€', GBP: '£' };
export const fmtMoney = (n, cur) => { const c = String(cur || 'USD').toUpperCase(); const v = Number(n).toFixed(2); return SYMBOL[c] ? `${SYMBOL[c]}${v}` : `${v} ${c}`; };
// a withdrawal of the pending request: a take-back phrase or a negated action, or "cancel / withdraw / drop that (refund)"
const WITHDRAW = /(?<![\p{L}])(?:(?:cancel|withdraw|drop|stop|scrap)(?: the| my)? (?:that|it|this|refund|request|refund request)|no thanks|no thank you|no,? leave it|forget the refund|i don'?t want (?:a|the|my|any) refund|ya no|olv[ií]dalo|laissez tomber|vergiss es|lascia perdere|esquece|не надо)(?![\p{L}])/iu;
const isWithdrawal = text => negatesAction(text) || WITHDRAW.test(String(text || ''));
const NO_TO_CANCEL = /^\s*(?:no|nope|nah|wait|stop|hold on|non|nein|não|nao|не|нет)(?![\p{L}])/iu;
// a bare "no" to the agent's question withdraws it
const BARE_NO = /^\s*(?:no|nope|nah|no thanks|non|nein|n[ãa]o|нет|nahi|nahin)\s*[.!]*\s*$/iu;
// ── Round 24 (ruling 3): follow-ups are read against what is pending, or the last action, before the help-article fallback ────────────
// a short yes in a supported language (with an optional "the whole order" / "all of it" after it)
const YES = /^\s*(?:yes|yeah|yep|yup|sure|ok|okay|correct|right|please do|go ahead|s[ií]|claro|vale|por favor|oui|d'accord|ouais|ja|jawohl|genau|gerne|sim|certo|claro que sim|esatto|certo|va bene|tak|да|evet|haan)(?![\p{L}])/iu;
export const affirms = text => { const t = String(text ?? ''); return t.length <= 120 && !/[?？¿]/.test(t) && YES.test(t); };
// the whole order, in a supported language
const WHOLE = /(?<![\p{L}])(?:all of it|all|everything|the whole (?:thing|order|amount)|in full|full refund|todo|todo el pedido|el total|completo|la totalit[ée]|tout|toute la commande|en entier|alles|die ganze bestellung|den ganzen betrag|komplett|tudo|a encomenda inteira|tutto|l'intero ordine|per intero)(?![\p{L}])/iu;
export const asksWhole = text => WHOLE.test(String(text ?? ''));
// "$50 not $30", "50 instead of 30", "50 € au lieu de 30", "50 statt 30": the corrected amount is the first one
const MONEY_ANY = String.raw`(?:US\$|[$€£])?\s?\d+(?:[.,]\d{1,2})?(?:\s?(?:dollars?|usd|bucks|euros?|eur|€|pounds?|gbp))?`;
const CORRECTION = new RegExp(String.raw`(${MONEY_ANY})\s*,?\s*(?:not|instead of|rather than|en lugar de|en vez de|y no|au lieu de|et pas|pas|statt|anstatt|nicht|invece di|e non|em vez de|e n[ãa]o)\s+(${MONEY_ANY})(?![\d])`, 'iu');
/** The corrected amount of a "$X not $Y" turn, or null. */
export function correctionAmount(text) {
  const m = foldDigits(String(text ?? '')).match(CORRECTION);
  if (!m) return null;
  const a = customerAmounts(m[1]).amounts, b = customerAmounts(m[2]).amounts;
  const x = a.length === 1 ? a[0] : Number(String(m[1]).replace(/[^\d.,]/g, '').replace(',', '.'));
  const y = b.length === 1 ? b[0] : Number(String(m[2]).replace(/[^\d.,]/g, '').replace(',', '.'));
  return Number.isFinite(x) && x > 0 && Number.isFinite(y) && Math.abs(x - y) >= 0.005 ? x : null;
}
// a request about the order just discussed, without its number ("Und kann ich sie stornieren?", "can I get a refund for it?")
const CANCEL_WORDS = /cancel|annul|stornier|anula|cancela|annuler|annull|отмен/i;
const REFUND_WORDS = /refund|money back|rembours|reembols|erstatt|rimbors|devolu|reembolso|zurückerstatt/i;

/** A clear change of the pending refund in one turn: { amount } | { item } | { whole } | null (`lines`: the order's lines). */
export function readChange(text, { orderId = null, lines = [] } = {}) {
  const t = String(text ?? '');
  if (!t.trim() || t.length > 400 || /["“«„]/.test(t)) return null;
  const ids = [...new Set((foldDigits(t).match(new RegExp(ORDER_RE.source, 'gi')) || []).map(x => x.toUpperCase()))];
  if (ids.some(x => !orderId || x !== String(orderId).toUpperCase())) return null;
  const c = customerAmounts(foldDigits(t));
  const clean = !c.partial && !c.words && (c.unclear || []).every(u => ASKABLE_UNCLEAR.has(u));
  if (c.amounts.length === 1 && clean) return { amount: c.amounts[0] };
  // round 30 (gap 3): "actually make it 25, I kept the case" / "actually make it 50 dollars, I will keep the stand": a change with a
  // reason after it (the reason's words, "kept", "keep", are not read as an unclear amount). The head of the turn must be one clean
  // amount with a change word (or a bare-number change), and the reason must hold no other number.
  { const [head, ...tail] = foldDigits(t).split(/[,;]|\s(?:since|because|as)\s/);
    const ch = tail.length && !c.partial && !c.words && c.amounts.length <= 1 && !/\d/.test(tail.join(' ')) ? customerAmounts(head) : null;
    const changeWord = /(?<![\p{L}])(?:actually|instead|make|change|set|lower|reduce|raise|only|just|rather|how about|what about)(?![\p{L}])/iu.test(head);
    if (ch && ch.amounts.length === 1 && !ch.partial && !ch.words && (ch.unclear || []).every(u => ASKABLE_UNCLEAR.has(u)) && (changeWord || implicitChangeAmount(head) != null)
      && (!c.amounts.length || Math.abs(c.amounts[0] - ch.amounts[0]) < 0.005)) return { amount: ch.amounts[0] }; }
  // round 24: "make that $50 not $30" names two amounts; the corrected one is the change
  if (c.amounts.length === 2 && !c.partial && !c.words) { const x = correctionAmount(t); if (x != null) return { amount: x }; }
  if (c.amounts.length) return null;
  const tm = matchRefundTemplate(t);
  if (tm && tm.kind === 'whole') return { whole: true };
  const w = matchClarifyAnswer(t, { kind: 'scope', orderId, options: [{ key: 'whole', amount: null }] });
  if (w && w.option) return { whole: true };
  const named = namedLines(t, lines);
  if (named.length === 1 && clean && !/\d/.test(foldDigits(t).replace(new RegExp(ORDER_RE.source, 'gi'), ' '))) return { item: named[0] };
  return null;
}
const lineChoice = l => ({ amount: l.qty > 1 ? l.unit : l.total, label: l.qty > 1 ? `one ${l.name}` : l.name, words: l.words });

// ── Round 22 (ruling 2): a card's amount is never lost or re-labelled ───────────────────────────────────────────────────────────────
// Every held card carries `amountState`:
//   'stated'   the customer's own amount, in the order's currency (`amount`)
//   'whole'    the customer asked for the whole order and wrote no amount, share, number word or other number (`amount` null)
//   'unclear'  an amount that cannot be read safely (`amount` null, never read as the whole order); `customerWrote` shows the words
//   'foreign'  an amount in another currency than the order's (`customerAmount` + `customerCurrency`; `amount` null until staff confirm
//              the converted order-currency amount on the approval screen)
const MONEY_TOK = /(?:US\$|C\$|A\$|[$€£¥])\s?(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s?(dollars?|usd|bucks|euros?|eur|pounds?|gbp|yen|jpy)(?![\p{L}])/giu;
const familyCode = f => (f.label === 'dollars' ? 'USD' : f.label === 'yen/yuan' ? 'JPY' : f.codes[0]);
/** The other currency a piece of the customer's text names, against the order's: 'USD' | 'GBP' | ... | null. */
export function foreignCurrencyOf(text, orderCurrency) {
  const f = foreignCurrencies(String(text ?? ''), orderCurrency || 'USD');
  return f.length ? familyCode(f[0]) : null;
}
/** Anything amount-like in a customer text (beyond order numbers): an amount, a share, a number word, an unclear shape or a bare digit. */
const amountish = text => { const t = foldDigits(String(text ?? '')); const c = customerAmounts(t); return c.amounts.length > 0 || c.partial || c.words || (c.unclear || []).length > 0 || /\d/.test(t.replace(new RegExp(ORDER_RE.source, 'gi'), ' ')); };
/** The card amount fields for a held refund: { amount, amountState, customerWrote, customerAmount?, customerCurrency? }. */
export function cardAmountFields({ amount = null, order = null, texts = [], wholeOk = null }) {
  const cur = order?.currency || 'USD';
  const own = (Array.isArray(texts) ? texts : [texts]).map(t => String(t ?? '')).filter(Boolean);
  const customerWrote = own.slice(-3).map(t => t.slice(0, 200));
  // the latest customer text that holds an amount decides the currency the customer meant
  const withAmount = [...own].reverse().find(t => customerAmounts(foldDigits(t)).amounts.length) || null;
  const foreign = withAmount ? foreignCurrencyOf(withAmount, cur) : null;
  if (foreign) {
    const said = customerAmounts(foldDigits(withAmount)).amounts;
    const customerAmount = amount != null && said.some(a => Math.abs(a - amount) < 0.005) ? Number(amount) : said.length === 1 ? said[0] : null;
    if (customerAmount != null) return { amount: null, amountState: 'foreign', customerAmount, customerCurrency: foreign, customerWrote };
    return { amount: null, amountState: 'unclear', customerWrote };
  }
  if (amount != null && Number.isFinite(Number(amount))) return { amount: Number(amount), amountState: 'stated', customerWrote };
  // 'whole' only when the customer asked for the whole order in so many words (a whole-order template turn), or the caller knows it
  // (a policy hold of a request the money gate read as the whole order); an item named, a vague answer or any number is unclear
  const whole = !own.some(amountish) && (wholeOk === true || (wholeOk == null && own.some(t => matchRefundTemplate(t)?.kind === 'whole')));
  return { amount: null, amountState: whole ? 'whole' : 'unclear', customerWrote };
}
/** Per-order amounts in one message naming several orders ("ORD-1001 $10 and ORD-1002 $5", "$10 on ORD-1001, $5 on ORD-1002"):
 *  Map id -> { amount, currency } for each order with exactly one amount right next to it; `loose` is true when the message holds
 *  an amount-like word that belongs to no order (then the orders without their own amount are unclear, never the whole order). */
export function perOrderAmounts(text) {
  const t = foldDigits(String(text ?? '').slice(0, 4000));
  const ids = [...t.matchAll(new RegExp(ORDER_RE.source, 'gi'))].map(m => ({ id: m[0].toUpperCase(), start: m.index, end: m.index + m[0].length }));
  const toks = [...t.matchAll(MONEY_TOK)].filter(m => !ids.some(o => m.index < o.end && m.index + m[0].length > o.start))
    .map(m => { const raw = m[1] ?? m[2]; const sym = m[0].match(/US\$|C\$|A\$|[$€£¥]/)?.[0]; const word = (m[3] || '').toLowerCase();
      const currency = sym === '€' || /^eur/.test(word) ? 'EUR' : sym === '£' || /^(?:pound|gbp)/.test(word) ? 'GBP' : sym === '¥' || /^(?:yen|jpy)/.test(word) ? 'JPY' : sym === 'C$' ? 'CAD' : sym === 'A$' ? 'AUD' : 'USD';
      return { amount: Math.round(Number(String(raw).replace(',', '.')) * 100) / 100, currency, start: m.index, end: m.index + m[0].length }; });
  const per = new Map(), twice = new Set();
  let loose = false;
  const CONNECT_AFTER = /^[\s:,=\-–]*(?:(?:for|is|of|was|refund(?:ed)?)\s+)?(?:about\s+|just\s+|only\s+)?$/i;
  const CONNECT_BEFORE = /^\s*(?:back\s+)?(?:on|for|from|of|to)\s+(?:(?:my|the)\s+)?(?:order\s+)?$/i;
  for (const k of toks) {
    const next = ids.find(o => o.start >= k.end), prev = [...ids].reverse().find(o => o.end <= k.start);
    let owner = null;
    if (next && CONNECT_BEFORE.test(t.slice(k.end, next.start))) owner = next.id;
    else if (prev && CONNECT_AFTER.test(t.slice(prev.end, k.start))) owner = prev.id;
    if (!owner) { loose = true; continue; }
    if (per.has(owner)) twice.add(owner); else per.set(owner, { amount: k.amount, currency: k.currency });
  }
  for (const id of twice) per.delete(id);
  // any other amount-like word (a share, a number word, a bare number) belongs to no order we can name
  let rest = t; for (const x of [...ids, ...toks].sort((a, b) => b.start - a.start)) rest = rest.slice(0, x.start) + ' '.repeat(x.end - x.start) + rest.slice(x.end);
  if (amountish(rest)) loose = true;
  return { per, loose: loose || twice.size > 0, anyAmount: toks.length > 0 };
}

/** Round 30 (gap 3): the action each order in a several-order message is given by its own clause: the nearest refund or cancel word
 *  before the order number (else the first one after it); `fallback` when the message names neither near it. → Map id -> action */
export function orderActions(text, ids, fallback = 'refund') {
  const t = foldDigits(String(text ?? '').slice(0, 4000));
  const verbs = [...t.matchAll(new RegExp(`${W_CANCEL.source}|${W_REFUND.source}`, 'giu'))].map(m => ({ at: m.index, act: W_CANCEL.test(m[0]) && !W_REFUND.test(m[0]) ? 'cancel' : 'refund' }));
  const out = new Map();
  for (const id of ids) {
    const at = t.toUpperCase().indexOf(String(id).toUpperCase());
    if (at < 0 || !verbs.length) { out.set(id, fallback); continue; }
    const before = verbs.filter(v => v.at < at).at(-1), after0 = verbs.find(v => v.at > at);
    out.set(id, (before || after0)?.act || fallback);
  }
  return out;
}

function baseAgent({ actions, context, chat, answer }) {
  /**
   * Handle one customer message. `state` carries what is pending between turns (an order number asked for, a clarifying
   * question, a held refund's card, a cancel waiting for "yes"). Returns { reply, outcome, intent, lang, citations, action,
   * state, ticketId }.
   *   outcome: answered | escalated | refunded | cancelled | refused | status | ask | verify | withdrawn
   */
  // round 29 (gap 1): `moneyFrozen` (the ticket had an emergency or a check-in): no refund or cancel runs on its own; each becomes a
  // staff card, whatever the money gate and the store policy would allow
  async function handle({ customerId, text, state = {}, ticketId = null, origin = 'customer', moneyFrozen = false }) {
    const tid = ticketId || state.ticketId || 'tk-' + randomUUID().slice(0, 10);
    const lang = state.lang || (await detectLanguageWithModel(text, { chat })).lang;
    // round 23 (ruling 4): each fixed piece of this turn's reply is kept with its English twin; when any piece has no translation in
    // the customer's language, finish() swaps every piece for its twin, so the whole reply is English and never a mix
    const spoken = []; let fellBack = false;
    const sayT = (key, l, vars = {}) => {
      const en = say(key, 'en', vars);
      const out = l === 'en' ? en : render(key, l, vars);
      if (out == null) { fellBack = true; return en; }
      if (out !== en) spoken.push([out, en]);
      return out;
    };
    const sorry = isAngry(text) ? sayT('sorry', lang) : '';
    const p = state.pending || {};
    // round 19 (r19-agent.md A1/A2/A5): every turn is classified again. A pending action (parked while asking for the order
    // number, or for verification) is kept only when the new turn just supplies what was missing; a turn that negates it,
    // names an amount or a share, names a different order or asks for another action re-plans from that turn alone. The
    // action that runs is always derived from the customer's latest words.
    // the whole customer side of the conversation (round-19 review): the money gate reads it, not only this turn
    // each turn carries its origin: handle() is the customer's own channel, so these are origin 'customer'; the agent's own
    // replies are kept apart (agentTexts) so a customer pasting them back does not "state" an amount (round-19 re-review)
    const asTurn = t => (t && typeof t === 'object' ? { ...t } : { text: String(t ?? ''), origin: 'customer', at: null });
    // round 23: the turn carries the origin the inbound pipeline tagged ('relayed' for a phone relay: such a line never authorises money)
    const turn = { text: String(text ?? ''), origin: origin === 'relayed' ? 'relayed' : 'customer', at: Date.now(), ...(p.kind === 'clarify' && p.ask?.id ? { answers: p.ask.id } : {}) };
    const turns = [...(Array.isArray(state.turns) ? state.turns.map(asTurn) : []), turn].slice(-41);   // round 20 (ruling 1): one past the gate's 40-turn window, so a longer conversation is seen as longer and goes to a person
    const agentTexts = Array.isArray(state.agentTexts) ? state.agentTexts.slice(-20) : [];
    const cancelled = Array.isArray(state.cancelled) ? state.cancelled.slice(-20) : [];
    const ran = Array.isArray(state.ran) ? state.ran.filter(x => x && x.orderId).slice(-10) : [];
    const fresh = checkIntent(await chat(classifyMessages(text), { format: 'json', temperature: 0, label: 'support:intent', priority: 'interactive' }), text);
    const finish = (outcome, reply, { intent = fresh.intent, orderId = null, action = null, pending = null, citations = [], answer: ans = null, cancelledAdd = null } = {}) => {
      context?.remember(customerId, { orderId, issue: text, outcome, lang });
      let r = sorry + reply, replyLang = lang;
      if (fellBack && lang !== 'en') { for (const [out, en] of spoken) r = r.split(out).join(en); replyLang = 'en'; }
      // round 23: the refunds that ran in this ticket, so a later amount is read as a correction (see below)
      const ranNow = outcome === 'refunded' && action?.executed && orderId ? [...ran, { orderId, amount: Number(action.amount) }].slice(-10) : ran;
      // round 24 (ruling 3): the last action on an order, so a follow-up ("yes", "can I cancel it?") is read against it
      const lastNow = orderId ? { intent, orderId, outcome } : (state.last || null);
      const knownNow = knownAfter(orderId);
      const st = { ticketId: tid, lang, turns, agentTexts: [...agentTexts, r].slice(-20), cancelled: cancelledAdd ? [...new Set([...cancelled, cancelledAdd])] : cancelled, ...(ranNow.length ? { ran: ranNow } : {}), ...(pending ? { pending } : {}), ...(lastNow ? { last: lastNow } : {}), ...(knownNow ? { known: knownNow } : {}) };
      return { reply: r, outcome, intent, lang: replyLang, citations, action, ticketId: tid, state: st, ...(ans ? { answer: ans } : {}) };
    };
    // round 29 (gap 3): the order number and the amount the customer already gave in this ticket ("my order ORD-1 came damaged" /
    // "please refund forty dollars"), so the desk does not ask for them again; an order named now, or an amount stated now, replaces them
    const known0 = state.known && typeof state.known === 'object' ? state.known : null;
    const knownAfter = (orderId = null) => {
      const oid = (orderId || fresh.orderId || known0?.orderId || null);
      if (!oid) return null;
      const sameOrder = known0?.orderId && String(known0.orderId).toUpperCase() === String(oid).toUpperCase();
      const amt = fresh.amount != null && !fresh.amountUnclear ? { amount: Number(fresh.amount), at: Date.now() } : sameOrder && known0?.amount != null ? { amount: known0.amount, at: known0.amountAt || null } : null;
      return { orderId: String(oid).toUpperCase(), ...(amt ? { amount: amt.amount, amountAt: amt.at } : {}) };
    };
    const orderFor = id => (id && customerId ? actions.lookupFor(id, customerId).order || null : null);
    const cur = o => o?.currency || actions.policy?.baseCurrency || 'USD';
    const newId = () => 'q-' + randomUUID().slice(0, 8);
    const newCardId = () => 'card-' + randomUUID().slice(0, 8);
    // round 22 (ruling 2): the card's amount fields move together (amount, amountState, customerAmount, customerCurrency), and the
    // previous amount keeps its own state, so an unclear amount is never shown as "the whole order"
    const custTexts = () => turns.filter(t => t.origin === 'customer').map(t => t.text);
    // round 23 (ruling 4): the card's amount as a translatable piece (the customer's reply); cardLabel is its English text (staff notes)
    const cardPiece = c => c.amountState === 'foreign' ? { t: 'foreignAmount', vars: { amount: fmtMoney(c.customerAmount, c.customerCurrency), currency: c.customerCurrency, orderCurrency: c.currency } }
      : c.amount != null ? fmtMoney(c.amount, c.currency) : c.amountState === 'unclear' ? { t: 'unclearAmount' } : { t: 'wholeOrder' };
    const cardLabel = c => { const p = cardPiece(c); return typeof p === 'string' ? p : say(p, 'en'); };
    const changedCard = (card, fields, note) => { const { customerAmount: _a, customerCurrency: _c, ...rest } = card; return { ...rest, ...fields, status: 'changed_by_customer', previous: card.amount ?? null, previousState: card.amountState || (card.amount != null ? 'stated' : 'whole'), previousLabel: cardLabel(card), changedAt: Date.now(), note, policyFacts: actions.facts?.(card.orderId, customerId, { amount: fields.amount ?? null }) ?? card.policyFacts ?? null }; };

    // ── ruling 3: a cancel waiting for "yes" ──
    if (p.kind === 'confirmCancel' && p.orderId) {
      if (isWithdrawal(text) || NO_TO_CANCEL.test(text)) return finish('withdrawn', sayT('cancelKept', lang, { order: p.orderId }), { intent: 'cancel', orderId: p.orderId, action: { executed: false, staffNote: 'the customer took the cancel back before it ran' } });
      if (plainConfirmation(text, { orderId: p.orderId })) return act({ intent: 'cancel', orderId: p.orderId, confirmedCancel: true });
    }
    // ── ruling 3: a cancel already ran and the customer takes it back: honest reply, and an offer to have a person reinstate it ──
    if (p.kind === 'reinstateOffer' && p.orderId && plainConfirmation(text, { orderId: p.orderId })) {
      return finish('escalated', sayT('reinstateAsked', lang, { order: p.orderId }), { intent: 'cancel', orderId: p.orderId, action: { executed: false, staffNote: `the customer asks to reinstate cancelled order ${p.orderId} (they changed their mind after the cancel ran)`, reinstate: true } });
    }
    const aboutCancel = fresh.intent === 'cancel' || /cancel|annul|stornier|anula|отмен/i.test(text) || /still want it/i.test(text) || p.kind === 'reinstateOffer';
    if (cancelled.length && aboutCancel && (isWithdrawal(text) || NO_TO_CANCEL.test(text) || /still want it/i.test(text)) && (!fresh.orderId || cancelled.includes(fresh.orderId))) {
      const orderId = fresh.orderId || cancelled.at(-1);
      return finish('answered', sayT('alreadyCancelled', lang, { order: orderId }), { intent: 'cancel', orderId, pending: { kind: 'reinstateOffer', orderId } });
    }

    // ── ruling 1: the answer to the one clarifying question ──
    if (p.kind === 'clarify' && p.ask) {
      const ask = p.ask, orderId = ask.orderId;
      const order = orderFor(orderId);
      if (order) {
        if (isWithdrawal(text) || BARE_NO.test(text)) return finish('withdrawn', sayT('refundWithdrawn', lang, { order: orderId }), { intent: 'refund', orderId, action: { executed: false, staffNote: 'the customer withdrew the refund request before it ran' } });
        const ans = matchClarifyAnswer(text, ask);
        // round 22 (ruling 2): an answer in another currency than the order's is held with both currencies, never asked about in the order's
        if (customerAmounts(foldDigits(text)).amounts.length && foreignCurrencyOf(text, cur(order))) return hold(orderId, order, null, `the customer answered in another currency (${foreignCurrencyOf(text, cur(order))}) than the order's (${cur(order)}): "${String(text).slice(0, 160)}"`);
        if (ans && ans.option && ans.option.key === 'amount' && Number(ans.option.amount) > Number(order.remaining ?? order.total) + 0.005) return hold(orderId, order, Number(ans.option.amount), `the customer answered ${ans.option.amount}, above what is left on the order (${order.remaining ?? order.total})`);
        if (ans && ans.option) return act({ intent: 'refund', orderId, amount: ans.option.key === 'whole' ? null : Number(ans.option.amount), clarified: ask });
        // round 30 (gap 3): "please refund it" / "do it" to "Refund $30.00? Reply yes" is the yes (the money gate still reads the answer)
        if (!ans && ask.kind === 'confirm' && ask.options?.[0]?.amount != null && !amountish(text) && !isWithdrawal(text) && /^\s*(?:ok(?:ay)?,?\s+|yes,?\s+)?(?:please\s+)?(?:refund|do|process) (?:it|that|this)(?:\s+please)?\s*[.!]*\s*$/i.test(String(text))) return act({ intent: 'refund', orderId, amount: Number(ask.options[0].amount), clarified: ask });
        const ch = (ans && ans.change) || readChange(text, { orderId, lines: ask.lines || [] });
        if (ch) return reask(order, orderId, ch, ask);
        // round 30 (gap 3): a question while the clarifying question waits ("thanks, how long will it take?") is answered from the help
        // articles, and the clarifying question is asked again after it (it was "Sorry, I didn't catch that" in a loop)
        // (a new refund request with an amount, "ok refund forty dollars", is planned again from this turn instead: a card if unclear)
        if (fresh.intent === 'refund' && W_REFUND.test(String(text)) && amountish(text) && !ans) return act({ ...fresh, orderId: fresh.orderId || orderId });
        if (/[?？]\s*$/.test(String(text)) && !amountish(text) && !matchRefundTemplate(text) && !WHOLE.test(String(text)) && !W_REFUND.test(String(text))
          && /(?<![\p{L}])(?:how|when|what|where|why|which|who|can|could|do|does|is|are|will|would|cu[aá]nto|cu[aá]ndo|c[oó]mo|qu[eé]|d[oó]nde|quand|comment|combien|wann|wie|quando|come|quanto)(?![\p{L}])/iu.test(String(text))) {
          const a = await answer(text, { lang });
          return finish('ask', `${a.reply} ${askText(ask, order)}`, { intent: 'question', orderId, citations: a.citations || [], answer: a, pending: { kind: 'clarify', ask } });
        }
        if (ask.kind === 'scope' && !ask.retried) {
          // one more try at the same question; this turn becomes what the question is about (it names no amount)
          const again = { ...ask, id: newId(), retried: true };
          turn.basis = again.id;
          return finish('ask', sayT('askAgain', lang) + askText(again, order), { intent: 'refund', orderId, pending: { kind: 'clarify', ask: again } });
        }
        return hold(orderId, order, null, `the customer's answer to the question was not clear: "${String(text).slice(0, 160)}"`, {}, { wholeOk: false });
      }
    }

    // ── ruling 2: a refund held for a person (its card is pending) ──
    if (p.kind === 'held' && p.card) {
      const card = p.card, orderId = card.orderId;
      const order = orderFor(orderId);
      if (order && (!fresh.orderId || fresh.orderId === orderId)) {
        // round 24: "no wait, $20 is fine" changes the amount; only an explicit take-back ("cancel that", "I don't want a refund") withdraws
        const amountChange = readChange(text, { orderId, lines: orderLines(order) })?.amount != null && !WITHDRAW.test(String(text)) && /^\s*(?:no|nope|nah|wait|sorry|non|nein|não|nao)\b/iu.test(String(text))
          && !/(?<![\p{L}])(?:don'?t|do not|not|never|no longer|cancel|withdraw|stop|ya no|pas|nicht|kein\w*)(?![\p{L}])/iu.test(String(text));
        if (isWithdrawal(text) && !amountChange) {
          const c2 = { ...card, status: 'withdrawn', withdrawnAt: Date.now() };
          return finish('withdrawn', sayT('cardWithdrawn', lang, { order: orderId }), { intent: 'refund', orderId, action: { executed: false, card: c2, staffNote: `withdrawn by the customer: "${String(text).slice(0, 160)}"` } });
        }
        const ch = readChange(text, { orderId, lines: orderLines(order) });
        // round 24: "oui, la totalité" on a whole-order card is no change (never "the whole order instead of the whole order")
        if ((ch && ch.whole && (card.amountState || (card.amount != null ? 'stated' : 'whole')) === 'whole') || (!ch && affirms(text))) {
          return finish('escalated', sayT('stillWaiting', lang, { order: orderId }), { intent: 'refund', orderId, action: { executed: false, card, staffNote: `the customer confirmed the request while the card waits: "${String(text).slice(0, 160)}"` }, pending: { kind: 'held', card } });
        }
        if (ch) {
          const amount = ch.amount != null ? ch.amount : ch.item ? lineChoice(ch.item).amount : null;
          // round 23: the same amount the card already holds is no change ("$15 instead of $15"): the card waits as it is
          if (amount != null && card.amount != null && (card.amountState || 'stated') === 'stated' && Math.abs(Number(card.amount) - amount) < 0.005 && !foreignCurrencyOf(text, cur(order))) {
            return finish('escalated', sayT('stillWaiting', lang, { order: orderId }), { intent: 'refund', orderId, action: { executed: false, card, staffNote: 'the customer repeated the amount the card already holds' }, pending: { kind: 'held', card } });
          }
          // round 22 (ruling 2): "$40" on a EUR order is never shown or stored as €40: both currencies on the card, no amount until staff convert it
          const fc = ch.amount != null ? foreignCurrencyOf(text, cur(order)) : null;
          const fields = fc ? { amount: null, amountState: 'foreign', customerAmount: ch.amount, customerCurrency: fc } : { amount, amountState: amount != null ? 'stated' : 'whole' };
          const wasPiece = { t: 'insteadOf', vars: { x: cardPiece({ ...card, currency: card.currency || cur(order) }) } };
          const shownPiece = fc ? cardPiece({ ...fields, currency: cur(order) }) : amount != null ? fmtMoney(amount, cur(order)) : { t: 'wholeOrderAmount', vars: { amount: fmtMoney(order.remaining ?? order.total, cur(order)) } };
          const shown = typeof shownPiece === 'string' ? shownPiece : say(shownPiece, 'en');
          const note = `changed by customer: ${cardLabel({ ...card, currency: card.currency || cur(order) })} -> ${shown}${ch.item ? ` (${lineChoice(ch.item).label})` : ''}; the customer wrote "${String(text).slice(0, 160)}"`;
          const c2 = changedCard(card, { ...fields, customerWrote: custTexts().slice(-3).map(t => t.slice(0, 200)) }, note);
          return finish('escalated', sayT('cardChanged', lang, { order: orderId, amount: shownPiece, was: wasPiece }), { intent: 'refund', orderId, action: { executed: false, card: c2, staffNote: note }, pending: { kind: 'held', card: c2 } });
        }
        if (greetingOnly(text) || plainConfirmation(text, { orderId })) return finish('escalated', sayT('stillWaiting', lang, { order: orderId }), { intent: 'refund', orderId, action: { executed: false, card, staffNote: 'the customer wrote again while the card waits' }, pending: { kind: 'held', card } });
      }
    }

    // ── round 21 follow-up (gap T3): several held requests from one message ──
    if (p.kind === 'heldMany' && Array.isArray(p.cards) && p.cards.length) {
      const ids = p.cards.map(c => c.orderId), list = ids.join(', ');
      if (isWithdrawal(text) || BARE_NO.test(text)) {
        const cards = p.cards.map(c => ({ ...c, status: 'withdrawn', withdrawnAt: Date.now() }));
        return finish('withdrawn', sayT('cardWithdrawnMany', lang, { orders: list }), { intent: p.intent || 'refund', orderId: ids[0], action: { executed: false, cards, staffNote: `withdrawn by the customer: "${String(text).slice(0, 160)}"` } });
      }
      if (greetingOnly(text) || plainConfirmation(text, {})) return finish('escalated', sayT('stillWaitingMany', lang, { orders: list }), { intent: p.intent || 'refund', orderId: ids[0], action: { executed: false, cards: p.cards }, pending: p });
    }
    // ── round 21 follow-up (gap T3): one message that names several orders is answered for each order, never only the first ──
    const namedIds = [...new Set((foldDigits(String(text ?? '')).match(new RegExp(ORDER_RE.source, 'gi')) || []).map(x => x.toUpperCase()))];
    if (namedIds.length >= 2 && customerId && ['refund', 'cancel', 'status'].includes(fresh.intent)) return multiOrder(namedIds, fresh.intent);

    // ── round 23 (ruling 4; the round-20 ruling 3): a correction after a refund ran in this ticket ("sorry I meant $15", "make it $15")
    // is a refund request on that order, whatever the classifier called it: the money gate holds it for a person (a refund already
    // ran on the order), so it becomes a staff card, never the help-article reply and never a second automatic refund ──
    if (ran.length && customerId && !(p.kind === 'held' && p.card)) {
      const said = customerAmounts(foldDigits(String(text ?? '')));
      const named = fresh.orderId ? String(fresh.orderId).toUpperCase() : null;
      const onRan = !named || ran.some(x => String(x.orderId).toUpperCase() === named);
      // round 24: "actually make that $50 not $30": the corrected amount, whatever the classifier called the turn
      const corr = correctionAmount(text);
      if (corr != null && onRan) return act({ intent: 'refund', orderId: named || ran.at(-1).orderId, amount: corr, correction: true });
      if (fresh.intent !== 'refund' && said.amounts.length && !said.negated && onRan) {
        return act({ intent: 'refund', orderId: named || ran.at(-1).orderId, amount: said.amounts.length === 1 ? said.amounts[0] : null, amountUnclear: said.amounts.length !== 1 });
      }
      // round 24: "sí, todo" after a refund ran: what was refunded is confirmed; when part of the order is left, the rest is a staff card
      if (!said.amounts.length && !said.partial && !said.words && onRan && !p.kind && (affirms(text) || (asksWhole(text) && String(text).length <= 80))) {
        const orderId = named || ran.at(-1).orderId;
        const order = orderFor(orderId);
        if (order) {
          const done = ran.filter(x => String(x.orderId).toUpperCase() === String(orderId).toUpperCase()).reduce((a, x) => a + Number(x.amount || 0), 0);
          const rem = Number(order.remaining ?? (Number(order.total) - Number(order.refunded || 0)));
          if (!asksWhole(text) || !(rem > 0.005)) return finish('answered', sayT('refunded', lang, { amount: done.toFixed(2), order: orderId }), { intent: 'refund', orderId, action: { executed: false, staffNote: `the customer confirmed after the refund ran: "${String(text).slice(0, 160)}"` } });
          return act({ intent: 'refund', orderId, amount: null, correction: true });
        }
      }
    }

    // ── round 24 (ruling 3): a follow-up on the last action, before the help-article fallback ──
    const last = state.last && state.last.orderId ? state.last : null;
    if (last && customerId && !p.kind && !fresh.orderId && namedIds.length === 0 && String(text).length <= 160) {
      // "yes" after a refused cancel or refund: a person takes it from there, with the order named
      if (affirms(text) && last.outcome === 'refused') {
        return finish('escalated', sayT('followUpPassed', lang, { order: last.orderId }), { intent: last.intent, orderId: last.orderId, action: { executed: false, staffNote: `the customer answered "${String(text).slice(0, 80)}" after the ${last.intent} on ${last.orderId} was refused; they may want a return or another way` } });
      }
      // "Und kann ich sie stornieren?": a cancel / refund request about the order just discussed
      const want = CANCEL_WORDS.test(text) ? 'cancel' : REFUND_WORDS.test(text) ? 'refund' : null;
      if (want && !isWithdrawal(text)) return act({ intent: want, orderId: last.orderId, fromContext: true });
    }

    // ── the ordinary path: plan from this turn (an order number asked for earlier fills in) ──
    let plan = fresh;
    if (p.intent && !p.kind) {
      const said = customerAmounts(text);
      const changes = said.negated || negatesAction(text) || said.amounts.length > 0 || said.partial || said.words || fresh.amount != null || fresh.amountUnclear
        || (fresh.orderId && p.orderId && fresh.orderId !== p.orderId) || (['refund', 'cancel', 'human'].includes(fresh.intent) && fresh.intent !== p.intent);
      plan = changes ? fresh : { ...p, orderId: p.orderId || fresh.orderId || null };
    }
    const r = await act(plan);
    // a held card stays pending through an unrelated turn (a question in between)
    if (p.kind === 'held' && p.card && !r.state.pending) r.state.pending = p;
    return r;

    /** Several orders in one message (gap T3): a status line for each, or a held card for each refund / cancel (a person decides
     *  each one; nothing runs on its own). Orders that are not this customer's are named once, as not found. */
    function multiOrder(ids, intent0) {
      let intent = intent0;
      const owned = [], missing = [];
      for (const id of ids.slice(0, 10)) { const o = actions.lookupFor(id, customerId).order; if (o) owned.push([id, o]); else missing.push(id); }
      const nf = missing.length ? ' ' + sayT('notFoundMany', lang, { orders: missing.join(', ') }) : '';
      if (intent === 'status') return finish('status', owned.map(([id, o]) => sayT('status', lang, { order: id, status: statusPiece(o.status) })).join(' ') + nf, { intent, orderId: owned[0]?.[0] || null });
      if (!owned.length) return finish('refused', nf.trim(), { intent });
      // round 22 (ruling 2): the amount right next to each order, written either way round ("$10 on ORD-2001", "ORD-2001 $10",
      // "ORD-2001: $10"), for the staff card only (a person decides). An order with no amount of its own is the whole order only when
      // the message holds no amount-like word at all; otherwise it is unclear. An amount in another currency than that order's is foreign.
      const { per, loose, anyAmount } = perOrderAmounts(text);
      const wrote = [String(text).slice(0, 200)];
      const fieldsFor = (id, o, act0 = intent) => {
        if (act0 !== 'refund') return { amount: null, amountState: 'cancel' };
        const p = per.get(id);
        if (p) return p.currency !== String(cur(o)).toUpperCase() ? { amount: null, amountState: 'foreign', customerAmount: p.amount, customerCurrency: p.currency, customerWrote: wrote } : { amount: p.amount, amountState: 'stated', customerWrote: wrote };
        return { amount: null, amountState: loose || anyAmount ? 'unclear' : 'whole', customerWrote: wrote };
      };
      // round 30 (gap 3): each order gets the action its own clause names ("refund 20 on A and 30 on B, and cancel C": C is a cancel)
      const acts = intent === 'status' ? null : orderActions(text, owned.map(([id]) => id), intent);
      const cards = owned.map(([id, o]) => { const a = acts?.get(id) || intent; const f = fieldsFor(id, o, a);
        return { id: newCardId(), status: 'pending', action: a, orderId: id, ...f, currency: cur(o), at: Date.now(),
          policyFacts: actions.facts?.(id, customerId, { action: a, amount: f.amount }) ?? null }; });
      if (cards.some(c => c.action === 'refund')) intent = 'refund';
      const list = cards.map(c => c.orderId).join(', ');
      const staffNote = `one message names ${ids.length} orders (${ids.join(', ')}): each is held for a person on its own card; the customer wrote "${String(text).slice(0, 200)}"`;
      return finish('escalated', sayT(intent === 'cancel' ? 'heldManyCancel' : 'heldMany', lang, { orders: list }) + nf, { intent, orderId: cards[0].orderId, action: { executed: false, cards, staffNote, ...(moneyFrozen ? { frozen: true } : {}) }, pending: { kind: 'heldMany', intent, cards } });
    }
    /** Ask again after a clear change while a question is pending: a new question about this turn. */
    function reask(order, orderId, ch, prev) {
      const rem = Number(order.remaining ?? order.total);
      const id = newId();
      let ask;
      if (ch.amount != null) {
        const fc = foreignCurrencyOf(text, cur(order));
        if (fc) return hold(orderId, order, ch.amount, `the customer named another currency (${fc}) than the order's (${cur(order)})`);
        if (Number.isFinite(rem) && ch.amount > rem + 0.005) return hold(orderId, order, ch.amount, `the customer changed the amount to ${ch.amount}, above what is left on the order (${rem})`);
        ask = { id, kind: 'confirm', source: 'customer', orderId, options: [{ key: 'confirm', amount: ch.amount }], lines: prev.lines || [] };
      } else if (ch.item) {
        const lc = lineChoice(ch.item);
        ask = { id, kind: 'confirm', source: 'item', orderId, options: [{ key: 'confirm', amount: lc.amount, words: lc.words, label: lc.label }], lines: prev.lines || [] };
      } else ask = { id, kind: 'scope', orderId, options: [{ key: 'whole', amount: rem }], lines: prev.lines || [] };
      turn.basis = id;
      const before = prev.kind === 'confirm' ? Number(prev.options?.[0]?.amount) : null;
      const reply = ch.amount != null && before != null && Number.isFinite(before) ? sayT('askChanged', lang, { amount: fmtMoney(ch.amount, cur(order)), previous: fmtMoney(before, cur(order)), order: orderId }) : askText(ask, order);
      return finish('ask', reply, { intent: 'refund', orderId, pending: { kind: 'clarify', ask } });
    }
    /** The question's words, in the customer's language, with the order's real amounts and lines. */
    function askText(ask, order) {
      const c = cur(order), total = fmtMoney(order.remaining ?? order.total, c);
      if (ask.kind === 'confirm') { const o = ask.options[0]; return sayT('askConfirm', lang, { amount: fmtMoney(o.amount, c) + (o.label ? ` (${o.label})` : ''), order: ask.orderId }); }
      const item = ask.options.find(o => o.key === 'item');
      return item ? sayT('askScopeItem', lang, { total, item: item.label, itemAmount: fmtMoney(item.amount, c) }) : sayT('askScopeWhole', lang, { order: ask.orderId, total });
    }
    /** Hold a refund for a person, with an approval card kept in the ticket's state (ruling 2). */
    function hold(orderId, order, amount, staffNote, extra = {}, { wholeOk = null } = {}) {
      // round 22 (ruling 2): stated / whole / unclear / foreign, from the amount and the customer's own words
      const f = cardAmountFields({ amount: amount ?? null, order, texts: custTexts(), wholeOk });
      const card = { id: newCardId(), status: 'pending', orderId, ...f, currency: cur(order), at: Date.now(), policyFacts: actions.facts?.(orderId, customerId, { amount: f.amount }) ?? null };
      return finish('escalated', sayT('needsApproval', lang, { order: orderId }), { intent: 'refund', orderId, action: { executed: false, staffNote, card, ...extra, ...(moneyFrozen ? { frozen: true } : {}) }, pending: { kind: 'held', card } });
    }

    async function act({ intent, orderId: named0 = null, amount = null, amountUnclear = false, mismatch = null, clarified = null, confirmedCancel = false, correction = false, fromContext = false, offer = false }) {
      const named = named0;
      let orderId = named || context?.resolveOrder(customerId, text) || null;
      // round 29 (gap 3): the order the customer named earlier in this ticket
      if (!orderId && known0?.orderId && ['refund', 'cancel', 'status'].includes(intent)) orderId = known0.orderId;
      // "my last order", resolved from this customer's own history; round 24: or the order this ticket just discussed ("sie", "it")
      const fromMemory = (!named && !!orderId) || (fromContext && !!orderId);
      // round 29 (gap 3): the amount the customer stated earlier in this ticket for this order, when this turn names none and does not
      // ask for the whole order (the money gate still reads the whole conversation and holds any doubt)
      if (intent === 'refund' && amount == null && !amountUnclear && !clarified && !correction && known0?.amount != null && orderId
        && String(known0.orderId).toUpperCase() === String(orderId).toUpperCase() && !amountish(text) && !asksWhole(text)) amount = Number(known0.amount);
      if (intent === 'human') return finish('escalated', sayT('human', lang), { intent });
      if (intent === 'question') {
        const a = await answer(text, { lang });
        return finish(a.status === 'answered' ? 'answered' : 'escalated', a.reply, { intent, citations: a.citations, answer: a });
      }
      // a refund or cancel that the same message takes back ("please don't cancel it") never runs: a person reads it
      // (round 20, fourth round: a turn that is a refund template carries no take-back, whatever its reason clause says: "no llegó")
      // (round 24: "make that $50 not $30" negates the old amount, not the refund)
      if (!clarified && !confirmedCancel && !correction && (intent === 'refund' || intent === 'cancel') && negatesAction(text) && !(intent === 'refund' && matchRefundTemplate(text))) return finish('escalated', sayT('human', lang), { intent, orderId });
      if (!orderId) return { reply: sorry + sayT('askOrder', lang), outcome: 'ask', intent, lang, citations: [], action: null, ticketId: tid, state: { ticketId: tid, lang, turns, cancelled, ...(ran.length ? { ran } : {}), agentTexts: [...agentTexts, sayT('askOrder', lang)].slice(-20), pending: { intent, amount, amountUnclear, mismatch } } };
      // `customerId` is the session's verified customer (a signed-in chat), never read from the message. With none, an
      // order is neither described nor changed: the customer is asked to verify first (round-6 audit 2026-12-08: an
      // anonymous chat refunded and read another customer's order). Nothing about the order is said, not even whether
      // it exists.
      if (!customerId) return { reply: sorry + sayT('verify', lang), outcome: 'verify', intent, lang, citations: [], action: null, ticketId: tid, state: { ticketId: tid, lang, turns, cancelled, ...(ran.length ? { ran } : {}), agentTexts: [...agentTexts, sayT('verify', lang)].slice(-20), pending: { intent, orderId, amount, amountUnclear, mismatch } } };
      const found = actions.lookupFor(orderId, customerId);
      // an order that is not this customer's (or has no owner on record) is treated as unknown
      if (!found.order) return finish('refused', sayT('notFound', lang, { order: orderId }), { intent, orderId });
      const order = found.order;
      if (intent === 'status') return finish('status', sayT('status', lang, { order: orderId, status: statusPiece(order.status) }), { intent, orderId });
      const actName = intent === 'cancel' ? 'cancel' : 'refund';
      if (actName === 'cancel' && String(order.status).toLowerCase() === 'cancelled') return finish('answered', sayT('isCancelled', lang, { order: orderId }), { intent, orderId });
      const items = orderLines(order);
      // round 20: the refunds that already ran on this order in this ticket (ruling 3)
      const priorRefunds = actName === 'refund' ? (actions.refundsOnOrder?.(orderId) || actions.refundsInThread?.(orderId, tid) || []) : [];
      const ranText = priorRefunds.length ? `; a refund already ran on this order (${priorRefunds.map(r => Number(r.amount).toFixed(2)).join(' + ')} ${order.currency || 'USD'})` : '';
      // a refund whose amount cannot be read safely is never guessed as the whole order: a person decides
      if (actName === 'refund' && amountUnclear && !clarified) {
        // the person sees both amounts (round 19): what the customer wrote and what the request read
        const why = (mismatch ? `the amount is unclear: ${mismatch.why}${mismatch.customer?.length ? `; the customer wrote ${mismatch.customer.join(' / ')}` : ''}${mismatch.proposed != null ? `; the request read ${mismatch.proposed}` : ''}` : 'the amount is unclear') + ranText;
        return hold(orderId, order, mismatch?.customer?.length === 1 ? mismatch.customer[0] : null, why, mismatch ? { mismatch, alreadyRefunded: priorRefunds } : {});
      }
      // the one money gate (money-gate.js): the customer asked for this action and this amount / order in their own words, and
      // took nothing back since; any doubt goes to a person with the customer's text shown
      // round 20: the order's currency is the truth (ruling 2), and the refunds that already ran on this order in this ticket go in
      // (ruling 3): a correction after a refund ran is never a second automatic refund
      // round 21: the order's lines and the agent's one question (with the customer's answer) go in too (ruling 1)
      const gateArgs = prior => ({ action: actName, orderId, amount, turns, agentTexts, remaining: order.remaining ?? null, orderReferenced: fromMemory, orderCurrency: order.currency || actions.policy?.baseCurrency || null, priorRefunds: prior, clarified, items });
      // round 30 (gap 3): a damage report that asked for nothing ("my order ORD-1 came with a cracked lid") is offered a refund: one
      // scope question (the whole order, or part of it), when the store's policy would allow it; nothing runs until the customer answers
      // (with an amount the customer wrote, "the lamp in ORD-1 is broken, it cost 30 dollars": that amount, to confirm)
      if (offer && actName === 'refund' && !amountUnclear && !clarified && (amount == null || !foreignCurrencyOf(text, cur(order)))) {
        // (asked even when a person would have to approve the refund: the answer then becomes a card with the customer's words; never a
        // card for a report that asked for nothing)
        const pol = actions.check('refund', { orderId, ...(amount != null ? { amount } : {}) }, { customerId });
        if (pol.decision !== 'deny') {
          const id = newId(), rem = Number(order.remaining ?? order.total);
          const ask = amount != null ? { id, kind: 'confirm', source: 'customer', orderId, options: [{ key: 'confirm', amount }], lines: items } : { id, kind: 'scope', orderId, options: [{ key: 'whole', amount: rem }], lines: items };
          turn.basis = id;
          return finish('ask', askText(ask, order), { intent, orderId, action: { executed: false, asked: ask.kind, staffNote: 'the customer reported a damaged order without asking for anything: offered a refund' }, pending: { kind: 'clarify', ask } });
        }
      }
      const gate = moneyGate(gateArgs(priorRefunds));
      if (!gate.allow) {
        // ruling 1: held only because a message is not a strict template: ONE clarifying question instead of a silent hold, when
        // the store's policy would allow the refund (a refund it would refuse or send to a person is not asked about)
        // (round 29: also on a ticket whose money is frozen: a question runs nothing, and the answer then becomes a staff card)
        if (actName === 'refund' && gate.ask) {
          const askAmount = gate.ask.kind === 'confirm' ? gate.ask.amount : null;
          const pol = actions.check('refund', { orderId, ...(askAmount != null ? { amount: askAmount } : {}) }, { customerId });
          if (pol.decision === 'allow') {
            const id = newId(), rem = Number(order.remaining ?? order.total);
            let ask;
            if (gate.ask.kind === 'confirm') ask = { id, kind: 'confirm', source: 'customer', orderId, options: [{ key: 'confirm', amount: askAmount }], lines: items };
            else {
              const named1 = items.length > 1 && gate.ask.lines.length === 1 ? gate.ask.lines[0] : null;
              ask = { id, kind: 'scope', orderId, options: [{ key: 'whole', amount: rem }, ...(named1 ? [{ key: 'item', ...lineChoice(named1) }] : [])], lines: items };
            }
            turn.basis = id;
            return finish('ask', askText(ask, order), { intent, orderId, action: { executed: false, asked: ask.kind, staffNote: `asked the customer one question instead of holding: ${gate.reasons.join('; ')}` }, pending: { kind: 'clarify', ask } });
          }
        }
        const why = `${gate.withdrawn ? 'the customer took it back' : 'held for a person'}: ${gate.reasons.join('; ')}`;
        if (actName === 'refund') return hold(orderId, order, gate.stated?.amounts?.length === 1 ? gate.stated.amounts[0] : amount, why, { gate });
        return finish('escalated', sayT('human', lang), { intent, orderId, action: { executed: false, staffNote: why, gate } });
      }
      // round 29 (gap 1): money is frozen on this ticket (an emergency or a check-in earlier): a person decides, nothing runs on its own
      if (moneyFrozen) {
        const why = `money is frozen on this ticket after a safety concern (an emergency or a check-in earlier in it): a person decides this ${actName}${ranText}`;
        if (actName === 'refund') return hold(orderId, order, amount, why, { frozen: true }, { wholeOk: amount == null });
        const pol = actions.check('cancel', { orderId }, { customerId });
        if (pol.decision === 'deny') return finish('refused', sayT('refused', lang, { order: orderId, why: englishPiece((pol.reasons || ['it could not be done']).join('; ')) }), { intent, orderId, action: { executed: false, ...pol } });
        const card = { id: newCardId(), status: 'pending', action: 'cancel', orderId, amount: null, amountState: 'cancel', currency: cur(order), at: Date.now(), customerWrote: custTexts().slice(-3).map(t => t.slice(0, 200)), policyFacts: actions.facts?.(orderId, customerId, { action: 'cancel' }) ?? null };
        return finish('escalated', sayT('needsApproval', lang, { order: orderId }), { intent, orderId, action: { executed: false, staffNote: why, cards: [card], frozen: true }, pending: { kind: 'heldMany', intent: 'cancel', cards: [card] } });
      }
      // ruling 3: a cancel needs a confirmation turn (the store's policy is read first: a cancel it refuses is refused now)
      if (actName === 'cancel' && !confirmedCancel) {
        const pol = actions.check('cancel', { orderId }, { customerId });
        if (pol.decision === 'allow') return finish('ask', sayT('confirmCancel', lang, { order: orderId }), { intent, orderId, pending: { kind: 'confirmCancel', orderId } });
      }
      const key = `${tid}:${actName}:${orderId}:${amount ?? 'all'}`;
      // round 20, fifth round (REVIEW4 ruling 1): inside the order's lock the refunds on the order are read again and this same gate re-run
      const lockCheck = actName === 'refund' ? { seenPrior: priorRefunds, regate: prior => moneyGate(gateArgs(prior)) } : {};
      let r = await actions.perform(actName, { orderId, ...(amount != null ? { amount } : {}) }, { idempotencyKey: key, customerId, threadRef: tid, ...lockCheck });
      if (r.unknown) r = await actions.perform(actName, { orderId, ...(amount != null ? { amount } : {}) }, { idempotencyKey: key, customerId, threadRef: tid, ...lockCheck });   // one retry, same key: reconciles
      if (r.executed) return actName === 'refund' ? finish('refunded', sayT('refunded', lang, { amount: Number(r.amount).toFixed(2), order: orderId }), { intent, orderId, action: r }) : finish('cancelled', sayT('cancelled', lang, { order: orderId }), { intent, orderId, action: r, cancelledAdd: orderId });
      if (r.needsApproval) return actName === 'refund' ? hold(orderId, order, amount, r.reasons.join('; '), { ...r }, { wholeOk: amount == null }) : finish('escalated', sayT('needsApproval', lang, { order: orderId }), { intent, orderId, action: { ...r, staffNote: r.reasons.join('; ') } });
      return finish('refused', sayT('refused', lang, { order: orderId, why: englishPiece((r.reasons || [r.error || 'it could not be done']).join('; ')) }), { intent, orderId, action: r });
    }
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
