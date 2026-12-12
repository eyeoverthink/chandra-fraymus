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
  // Round 14: tags an order may carry and still be auto-refunded (anything else, or any other tag, goes to a person), extra
  // status values the owner knows are safe (on top of delivered, fulfilled, paid, captured ...), and a switch for the strict check.
  safeTags: Object.freeze(['no-return-needed', 'gift', 'priority', 'vip', 'returning-customer', 'first-order', 'subscription', 'express']),
  safeStatuses: Object.freeze([]),
  strictOrder: true,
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
// Round 14: split in two. A catalog label (an item name, a title) is checked for "final sale" wording only: a product called
// "Fraud protection plan" or "Dispute Resolution Handbook" is not a dispute. Free text and every other string get both lists
// (and free text goes to a person anyway, see strictOrderReasons below).
const SALE_WORDS = 'final[\\s_-]?sale|sale[\\s_-]?final|all sales (?:are )?final|non[\\s_-]?(?:returnable|refundable)|not (?:returnable|refundable|eligible for (?:a )?(?:return|refund))|no[\\s_-]?(?:returns?|refunds?)\\b|returns? (?:not )?(?:accepted|allowed)|vente finale|aucun retour|sans retour|non remboursable|venta final|sin devoluci|no reembols|endg[uü]ltig|kein(?:e)? (?:r[uü]ckgabe|r[uü]cknahme|erstattung)|nicht (?:erstattungsf|r[uü]ckgabef)|vendita finale|nessun reso|non rimborsabil|venda final|sem devolu|n[aã]o reembols';
const DISPUTE_WORDS = 'dispute|chargeback|charge[\\s_-]?back|fraud|r[uü]ckbuchung';
const RISK_WORDS = new RegExp(`${SALE_WORDS}|${DISPUTE_WORDS}`, 'i');
// Round 18: stored value in fr / es / de / it / pt too ("Bon cadeau 40€" auto-refunded). Matched on folded text (accents dropped).
// Review (r18): hyphen / space variants ("Carte-cadeau", "Bon-cadeau", "Geschenk-Karte", "Cartão - presente"): any run of up to three
// spaces, hyphens or underscores between the parts (bounded, so linear).
const SV_SEP = String.raw`[\s_-]{0,3}`;
const STORED_VALUE_INTL = [
  `bons?${SV_SEP}(?:d'|de${SV_SEP})?(?:cadeau|achat)`, `cartes?${SV_SEP}cadeaux?`, `cheques?${SV_SEP}cadeaux?`, `avoir${SV_SEP}client`, `credit${SV_SEP}(?:boutique|magasin)`,
  `tarjetas?${SV_SEP}(?:de${SV_SEP})?regalo`, `vales?${SV_SEP}(?:de${SV_SEP})?regalo`, `cheques?${SV_SEP}regalo`, `bonos?${SV_SEP}(?:de${SV_SEP})?regalo`, `saldo${SV_SEP}a${SV_SEP}favor`,
  `credito${SV_SEP}(?:(?:de|en|en la)${SV_SEP})?tienda`, String.raw`\w*gutschein\w*`, `geschenk${SV_SEP}(?:karte|gutschein)\\w*`, String.raw`guthaben\w*`, String.raw`wertkarte\w*`,
  `buon[oi]${SV_SEP}(?:regalo|acquisto)`, `carta${SV_SEP}regalo`, `credito${SV_SEP}(?:(?:in|del)${SV_SEP})?negozio`, `vales?${SV_SEP}(?:presente|compras?|regalo)`,
  `cart(?:ao|oes)${SV_SEP}(?:de${SV_SEP})?presente`, `credito${SV_SEP}(?:na|da)${SV_SEP}loja`].join('|');
// re-review: curly / modifier apostrophes as ', every Unicode hyphen or dash as -, and a run of separators as one ("Bon d’achat",
// "Buono‑regalo" with U+2011, "Carte  -  cadeau") before the stored-value and sale words are matched
// (apostrophes are mapped before fold: NFKC turns U+00B4 into a space plus a combining accent that fold then drops)
const riskText = v => fold(String(v).replace(/[\u2018\u2019\u02bc\u02bb\u2032\u00b4\u0060]/g, "'")).toLowerCase().replace(/[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g, '-').replace(/[\s_-]{2,}/g, m => (m.includes('-') ? '-' : ' '));
const CATALOG_RISK = new RegExp(`${SALE_WORDS}|gift[\\s_-]?(?:card|certificate|voucher)|e-?gift|store[\\s_-]?credit|prepaid|top-?up|vouchers?|wallet[\\s_-]?(?:credit|balance|funds?|load)|account[\\s_-]?credit|credit[\\s_-]?packs?|${STORED_VALUE_INTL}`, 'i');
// Round 16: an "E-voucher" item auto-refunded. A voucher of any kind ("E-voucher", "eVoucher", "Spa voucher"), wallet or account
// credit and a credit pack are stored value, like a gift card: a refund of one never runs without a person.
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
export function orderRisk(order, policy = DEFAULT_POLICY) {
  const okTags = new Set((policy?.safeTags || []).map(t => normValue(t)));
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
    if (typeof v === 'string' && /^tags?$/i.test(k) && okTags.has(normValue(v))) return;   // round 14: a tag on the owner's safe list is not read for risk words (no-return-needed)
    if (FLAG_KEY.test(k) && !isFalsey(v)) { reasons.push(/dispute|chargeback|charge.?back|fraud/i.test(k) ? `the order has a dispute, chargeback or fraud flag (${path.slice(0, 40)}), so a person decides` : `it is a final-sale or non-returnable item (${path.slice(0, 40)})`); return; }
    if (OK_KEY.test(k) && isFalsey(v) && v !== undefined && v !== null) { reasons.push(`it is marked as not returnable (${path.slice(0, 40)})`); return; }
    if (typeof v === 'string' && v.length <= 2000 && (CATALOG_LABEL_KEYS.has(nk(k)) ? CATALOG_RISK : RISK_WORDS).test(riskText(v))) reasons.push(`the order text says final sale, no returns, a dispute or fraud (${path.slice(0, 40)}), so a person decides`);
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
        // round 14: `discounts` (a list, as Shopify and most carts send it) counts like the singular `discount`
        let disc = extra('discount');
        if (Array.isArray(order.discounts)) for (const d of order.discounts.slice(0, 100)) { const n = lenientNumber(d && typeof d === 'object' ? (d.amount ?? d.value ?? d.total ?? d.price) : d); if (Number.isFinite(n)) disc += n; }
        else if (order.discounts != null && !Array.isArray(order.discounts)) { const n = lenientNumber(order.discounts); if (Number.isFinite(n)) disc += n; }
        const expected = sum - disc + extra('shipping') + extra('tax');
        if (expected > total * 1.05 + 0.5 || expected < total * 0.75 - 0.5) { reasons.push(`the items add up to ${expected.toFixed(2)}, not the order total of ${total.toFixed(2)}, so a person decides`); break; }
      }
    }
  } catch (_) { /* a fault here never turns into an allow: the walk above already ran */ }
  return reasons;
}
// ── Round 14 (2026-12-09): ALLOWLIST, not blocklist ─────────────────────────────────────────────────────────────────────
// Rounds 12 and 13 grew lists of risky words and flags; round 14 found nine clearly risky orders that none of them named
// (a status of "refunded", a customer flag, a Japanese "cannot be returned", a clearance item policy) and five clean ones the
// lists blocked. Money is decided the other way round now. An order is auto-refunded only when EVERYTHING in it is known:
//   - every key, at every depth, is in the declared schema below (normalised: case, "_" and "-" do not matter);
//   - every status-like value (status, state, paymentStatus, financial_status, fulfillmentStatus ...) is in SAFE_STATUS;
//   - every amount reads as a clean number, every date as a date, every id as an id;
//   - tags are empty or in the safe-tag list (policy.safeTags, owner-configurable);
//   - free text (a note, a comment, a memo, a reason ...) is empty, or the owner's judge cleared it (`freeTextOk`).
// Anything else goes to a person, and the reason names the field. The older risk walker (orderRisk) still runs on top.
export const nk = k => String(k ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const setOf = s => new Set(s.split(/\s+/).filter(Boolean));
// values that mean "this part of the order is done and settled"; the owner can add more with policy.safeStatuses
const SAFE_STATUS = setOf('delivered fulfilled paid captured complete completed succeeded success successful settled shipped returned none');
const SAFE_STATUS_PHRASE = new Set(['not refunded', 'no refund', 'unrefunded', 'not disputed', 'no dispute']);
const normValue = s => String(s).normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
// payment kinds and brands; a store-credit, pay-later, cash-on-delivery or crypto order is a person's call
const SAFE_PAY = new Set(['card', 'credit card', 'debit card', 'bank card', 'visa', 'mastercard', 'master card', 'maestro', 'amex', 'american express', 'discover', 'jcb', 'diners', 'diners club', 'unionpay', 'paypal', 'apple pay', 'google pay', 'shop pay', 'stripe', 'percentage', 'percent', 'fixed', 'fixed amount', 'free shipping', 'shipping', 'standard', 'express']);
const SAFE_CHANNEL = new Set(['web', 'online', 'online store', 'website', 'webstore', 'web store', 'storefront', 'shop', 'mobile', 'mobile app', 'app', 'ios', 'android', 'direct']);
// keys. Every key is classed by what its value may be.
const K_ID = setOf('id orderid customerid productid variantid lineid itemid transactionid paymentid chargeid sku orderno ordernumber number tracking trackingnumber trackingno trackingid code externalid');
const K_LABEL = setOf('name firstname lastname fullname title variant varianttitle vendor company carrier gateway processor size color colour material street line1 line2 address1 address2 city province region country countrycode zip postalcode postcode suburb district county unit apartment');
const K_CATALOG_LABEL = setOf('name title variant varianttitle vendor size color colour material');
export const CATALOG_LABEL_KEYS = K_CATALOG_LABEL;
const K_NUM = setOf('total subtotal tax shipping discount refunded price unitprice linetotal lineprice qty quantity amount grandtotal totalprice subtotalprice totaltax totaldiscounts taxamount shippingcost shippingtotal weight grams');
const K_NUM_NEG_OK = setOf('discount totaldiscounts');
const K_DATE = setOf('deliveredat shippedat createdat updatedat placedat processedat paidat fulfilledat orderdate deliverydate shippeddate date');
const K_STATUS = setOf('status paymentstatus financialstatus fulfillmentstatus shippingstatus deliverystatus orderstatus state');
const K_FREE = setOf('note notes comment comments memo reason message instructions remarks customernote ordernote giftmessage internalnote adminnote staffnote description text body');
const K_TAGS = setOf('tags tag');
const K_CONTAINER = setOf('customer paymentmethod payment address shippingaddress billingaddress items lines lineitems discounts');
const K_PAYTYPE = setOf('type method brand');
const K_BOOL = setOf('taxable requiresshipping returnable refundable finalsale');   // the flag walker (orderRisk) decides what their values mean
const K_SINGLE = { email: v => /^[^\s@]{1,64}@[^\s@]{1,255}$/.test(v), phone: v => /^[+\d()\-.\s]{4,30}(?:x\d{1,6})?$/.test(v), mobile: v => /^[+\d()\-.\s]{4,30}$/.test(v), currency: v => /^[A-Za-z]{3}$/.test(v), locale: v => /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/.test(v), last4: v => /^\d{4}$/.test(v), channel: v => SAFE_CHANNEL.has(normValue(v)) };
const ID_RE = /^[\p{L}\p{N}#_\-./:@+ ]{1,80}$/u;
const isAddressPath = path => /address|shipto|billto|location/i.test(path);
const hasText = v => (typeof v === 'string' ? v.trim().length > 0 : Array.isArray(v) ? v.some(hasText) : v && typeof v === 'object' ? Object.values(v).some(hasText) : v != null && v !== false && v !== '');
/** The set of key spellings the policy reads: the built-in schema plus the owner's `knownOrderFields`. */
function declaredKeys(policy) {
  const s = new Set([...K_ID, ...K_LABEL, ...K_NUM, ...K_DATE, ...K_STATUS, ...K_FREE, ...K_TAGS, ...K_CONTAINER, ...K_PAYTYPE, ...K_BOOL, ...Object.keys(K_SINGLE)]);
  for (const k of policy?.knownOrderFields || []) s.add(nk(k));
  return s;
}
const ownerKeys = policy => new Set((policy?.knownOrderFields || []).map(nk));
/** Why this record cannot be auto-refunded for what it holds → [reasons], each naming the field. Pure; capped. */
export function strictOrderReasons(order, policy = DEFAULT_POLICY, { freeTextOk = false } = {}) {
  const reasons = [];
  const add = r => { if (reasons.length < 5) reasons.push(r); };
  if (!order || typeof order !== 'object' || Array.isArray(order)) return ['the order record could not be read, so a person decides'];
  const declared = declaredKeys(policy), extra = ownerKeys(policy);
  const safeTags = new Set((policy?.safeTags || DEFAULT_SAFE_TAGS).map(normValue));
  const safeStatus = new Set([...SAFE_STATUS, ...(policy?.safeStatuses || []).map(normValue)]);
  let nodes = 0;
  const bad = (what, path) => add(`${what} (${String(path).slice(0, 50)}), so a person decides`);
  const checkScalarId = (v, path) => { if (!(typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && ID_RE.test(v.trim()))) bad('an id in the order cannot be read', path); };
  const checkLabel = (v, path) => {
    if (typeof v === 'number') return;
    if (typeof v !== 'string' || v.length > 200 || /[\r\n]/.test(v)) { bad('a field that should be a short label holds free text or something else', path); return; }
    if (CATALOG_RISK.test(riskText(v))) bad('an item or label in the order is a gift card, store credit, final sale or non-returnable', path);
  };
  const checkNum = (v, path, neg) => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*-?\d+(?:\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
    if (!Number.isFinite(n) || Math.abs(n) > 1e9 || (n < 0 && !neg)) bad('an amount in the order is not a clean number', path);
  };
  const checkDate = (v, path) => {
    let ms = NaN;
    if (typeof v === 'number' || (typeof v === 'string' && plainNumber(v))) { const n = Number(v); ms = Math.abs(n) < 1e11 ? n * 1000 : n; }
    else if (typeof v === 'string' && ISO_DATE.test(v.trim())) ms = Date.parse(v.trim());
    if (!Number.isFinite(ms) || ms < Date.parse('2000-01-01') || ms > Date.parse('2100-01-01')) bad('a date in the order cannot be read', path);
  };
  const checkTags = (v, path) => {
    const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : v == null ? [] : [v];
    for (const t of list) {
      if (typeof t === 'string' && !t.trim()) continue;
      if (typeof t !== 'string' || !safeTags.has(normValue(t))) { bad(`the order has a tag that is not on the safe list (${String(t).slice(0, 30)})`, path); return; }
    }
  };
  const field = (key, v, path, depth) => {
    if (reasons.length >= 5) return;
    if (++nodes > 3000 || depth > 8) { add('the order record is too large or too deep to read in full, so a person decides'); return; }
    const n = nk(key);
    if (!declared.has(n) || (!K_ID.has(n) && !K_LABEL.has(n) && !K_NUM.has(n) && !K_DATE.has(n) && !K_STATUS.has(n) && !K_FREE.has(n) && !K_TAGS.has(n) && !K_CONTAINER.has(n) && !K_PAYTYPE.has(n) && !K_BOOL.has(n) && !K_SINGLE[n] && !extra.has(n))) {
      // an explicit "no" on a risk flag ("chargebackProtection": false, "disputed": 0) is a known-safe value for a key we do not read
      if (/final[\s_-]?sale|dispute|chargeback|charge[\s_-]?back|fraud|returnable|refundable/i.test(String(key)) && isFalsey(v) && v !== undefined) return;
      add(`the order record has a field the policy does not read (${String(path).slice(0, 50)}), so a person decides`);
      return;
    }
    if (K_FREE.has(n)) { if (hasText(v) && !freeTextOk) add(`the order has free text in "${String(path).slice(0, 40)}", so a person reads it first`); return; }
    if (n === 'state' && isAddressPath(path)) { if (v != null) checkLabel(v, path); return; }
    if (K_STATUS.has(n)) {
      if (v == null || v === '') return;   // an absent status is not a wrong one
      const sv = typeof v === 'string' ? normValue(v) : null;
      if (sv == null || !(safeStatus.has(sv) || SAFE_STATUS_PHRASE.has(sv))) add(`a status in the order is not one the policy knows as safe (${String(path).slice(0, 40)}: ${String(typeof v === 'string' ? v : typeof v).slice(0, 30)}), so a person decides`);
      return;
    }
    if (K_TAGS.has(n)) { checkTags(v, path); return; }
    if (K_CONTAINER.has(n)) {
      if (v == null || v === '') return;
      if (Array.isArray(v)) { v.slice(0, 200).forEach((x, i) => item(x, n, `${path}[${i}]`, depth + 1)); return; }
      if (typeof v === 'object') { for (const k of Object.keys(v).slice(0, 200)) field(k, v[k], path ? `${path}.${k}` : k, depth + 1); return; }
      item(v, n, path, depth);
      return;
    }
    if (v && typeof v === 'object') {   // a scalar-class key holding an object ({ amount, currency }) is read key by key
      if (Array.isArray(v)) { v.slice(0, 200).forEach((x, i) => (x && typeof x === 'object' ? field('_', x, `${path}[${i}]`, depth + 1) : item(x, n, `${path}[${i}]`, depth + 1))); return; }
      for (const k of Object.keys(v).slice(0, 200)) field(k, v[k], `${path}.${k}`, depth + 1);
      return;
    }
    if (v == null) return;
    if (K_NUM.has(n)) return checkNum(v, path, K_NUM_NEG_OK.has(n));
    if (K_DATE.has(n)) return checkDate(v, path);
    if (K_ID.has(n)) return checkScalarId(v, path);
    if (K_SINGLE[n]) { if (!K_SINGLE[n](String(v).trim())) bad('a field has a value the policy cannot read', path); return; }
    if (K_PAYTYPE.has(n)) { if (typeof v !== 'string' || !SAFE_PAY.has(normValue(v))) bad('a payment kind or brand is not one the policy knows as safe', path); return; }
    if (K_BOOL.has(n)) return;
    if (K_LABEL.has(n)) return checkLabel(v, path);
    // a field the owner declared with no class: any short scalar, read for risk words by orderRisk
    if (typeof v === 'string' && v.length > 200) bad('a field holds long free text', path);
  };
  // a list element or scalar under a container: an item name, a pay kind, an id
  const item = (x, parent, path, depth) => {
    if (x && typeof x === 'object' && !Array.isArray(x)) { for (const k of Object.keys(x).slice(0, 200)) field(k, x[k], `${path}.${k}`, depth + 1); return; }
    if (x == null || x === '') return;
    if (parent === 'paymentmethod' || parent === 'payment') { if (typeof x !== 'string' || !SAFE_PAY.has(normValue(x))) bad('a payment kind is not one the policy knows as safe', path); return; }
    if (parent === 'customer') return checkScalarId(x, path);
    if (parent === 'discounts') return checkNum(x, path, true);
    return checkLabel(x, path);
  };
  for (const key of Object.keys(order).slice(0, 300)) field(key, order[key], key, 0);
  return reasons;
}
const DEFAULT_SAFE_TAGS = DEFAULT_POLICY.safeTags;

/** Every non-blank string under a free-text key, anywhere in the record (capped). */
export function freeTextOf(order) {
  const out = []; let nodes = 0;
  const walk = (v, key, depth) => {
    if (out.length >= 20 || ++nodes > 3000 || depth > 8) return;
    if (v && typeof v === 'object') { for (const k of Object.keys(v).slice(0, 200)) walk(v[k], Array.isArray(v) ? key : k, depth + 1); return; }
    if (K_FREE.has(nk(key)) && typeof v === 'string' && v.trim()) out.push(v.trim().slice(0, 2000));
  };
  try { walk(order, '', 0); } catch (_) { /* unreadable: no clearance below */ }
  return out;
}
/** Did the owner's judge model clear all of the order's free text? `judge(text)` resolves true / { clear: true } when the text is plainly
 *  harmless (a delivery instruction, thanks, a gift message) and anything else otherwise. No judge, a throw, a timeout or one doubtful
 *  text means NO: the refund goes to a person. */
export async function freeTextCleared(order, judge, { timeoutMs = 4000 } = {}) {
  const texts = freeTextOf(order);
  if (!texts.length) return true;
  if (typeof judge !== 'function') return false;
  try {
    for (const t of texts) {
      const v = await Promise.race([Promise.resolve(judge(t)), new Promise((_, rej) => setTimeout(() => rej(new Error('judge timeout')), timeoutMs).unref?.())]);
      if (!(v === true || (v && typeof v === 'object' && v.clear === true))) return false;
    }
    return true;
  } catch (_) { return false; }
}
const normStatus = s => (typeof s === 'string' ? s.trim().toLowerCase() : s);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
/** deliveredAt as milliseconds: a number, a plain numeric string, or an ISO-8601 date; NaN when it cannot be read. */
// round 14: a number below 1e11 is epoch SECONDS (1e11 ms is 1973; 1e11 s is year 5138), read as 1970 before
const readDelivered = v => (plainNumber(v) ? (Math.abs(Number(v)) < 1e11 && Number(v) !== 0 ? Number(v) * 1000 : Number(v)) : (typeof v === 'string' && ISO_DATE.test(v.trim()) ? Date.parse(v.trim()) : NaN));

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
/**
 * Round 21 follow-up (audit gap C): the policy facts a person needs to decide a held refund, read only from the store's order
 * record, the policy and the store's own history (never from model text). history: actions.history(...) (sums of what ran with
 * no person). decision: evaluateAction's verdict for the amount on the card, when the caller has one.
 */
export function policyFacts(order, { policy = DEFAULT_POLICY, now = Date.now(), history = null, decision = null } = {}) {
  if (!order) return null;
  const cur = String(order.currency || policy.baseCurrency || 'USD').toUpperCase(), baseCur = policy.baseCurrency || 'USD';
  const delivered = order.deliveredAt ? readDelivered(order.deliveredAt) : null;
  const days = delivered == null || Number.isNaN(delivered) ? null : Math.floor((now - delivered) / DAY);
  const win = policy.refundWindowDays;
  const perOrder = policy.autoRefundMaxPerOrder ?? policy.autoRefundMax, perDay = policy.autoRefundMaxPerCustomerPerDay ?? null;
  const usedOrder = history ? money(toBase(history.autoRefundedOnOrder || 0, cur, policy) ?? history.autoRefundedOnOrder ?? 0) : null;
  const usedDay = history ? money(history.autoRefundedToCustomerTodayBase ?? 0) : null;
  const cap = (c, used) => ({ cap: c, used, left: used == null || c == null ? null : money(Math.max(0, c - used)), currency: baseCur });
  return {
    source: 'the store order record, the store policy and the refunds already recorded (never model text)',
    orderStatus: order.status ?? null,
    deliveredAt: order.deliveredAt ?? null,
    refundWindowDays: win,
    daysSinceDelivery: days,
    insideWindow: days == null ? null : days <= win,
    daysLeftInWindow: days == null ? null : Math.max(0, win - days),
    orderTotal: plainNumber(order.total) ? Number(order.total) : null,
    alreadyRefunded: refundedOf(order).value,
    remaining: remainingOf(order),
    currency: cur,
    finalSale: !!(order.finalSale && !isFalsey(order.finalSale)),
    caps: { perRefund: { cap: policy.autoRefundMax, currency: baseCur }, perOrder: cap(perOrder, usedOrder), perCustomerPerDay: cap(perDay, usedDay) },
    ...(decision ? { policyAllows: decision.decision === 'allow', policyDecision: decision.decision, policyReasons: decision.reasons || [] } : {}),
  };
}
export function remainingOf(order) { return money((Number(order?.total) || 0) - refundedOf(order).value); }

/** Decide an action. Pure: { action, decision: 'allow'|'needs_approval'|'deny', reasons: string[], amount?, remaining? }.
 *  `history` (optional): { autoRefundedOnOrder, autoRefundedToCustomerToday } from the action log, for the cumulative caps. */
export function evaluateAction(action, args = {}, { order = null, policy = DEFAULT_POLICY, now = Date.now(), history = null, freeTextOk = false } = {}) {
  const deny = (...reasons) => ({ action, decision: 'deny', reasons });
  if (action === 'lookup') return order ? { action, decision: 'allow', reasons: [] } : deny('there is no such order');
  if (!order) return deny('there is no such order');
  if (action === 'cancel') {
    if (normStatus(order.status) === 'cancelled') return deny('it is already cancelled');
    if (!policy.cancellableStatuses.includes(normStatus(order.status))) return deny('it has already shipped, so it can be returned after delivery instead');
    // Round 16: a cancel read only the status, so a pending order whose note said "LEGAL HOLD - do not cancel" was cancelled with no
    // person. A cancel gives the money back like a refund, so it reads the record the same way: free text, tags off the safe list,
    // fields the policy does not read, stored-value items (strictOrderReasons), and flags or risk words anywhere (orderRisk).
    // The owner's free-text judge is not consulted for a cancel: free text on a cancel always goes to a person.
    const reasons = [];
    // the statuses a cancel accepts (pending, processing ...) are known-safe here, as delivered is for a refund; so are the payment
    // and fulfilment states of an ordinary order not yet shipped (review wave: a Shopify-style "authorized" / "unfulfilled" order
    // went to a person). "partial" (some items shipped) is not on this list.
    if (policy.strictOrder !== false) reasons.push(...strictOrderReasons(order, { ...policy, safeStatuses: [...(policy.safeStatuses || []), ...policy.cancellableStatuses, 'unfulfilled', 'authorized', 'pending'] }));
    else { const unknown = unknownOrderFields(order, policy); if (unknown.length) reasons.push(`the order record has a field the policy does not read (${unknown.join(', ').slice(0, 60)}), so a person decides`); }
    for (const r of orderRisk(order, policy)) if (!reasons.includes(r)) reasons.push(r);
    // Round 18 (r18-agent.md E10): a cancel of 250,000 USD, 5,000 KWD or 5,000 in an unknown currency was allowed with no reasons. A
    // cancel gives the money back like a refund, so it has the refund's ceiling (in the base currency) and currency allowlist.
    const cur = String(order.currency || policy.baseCurrency || 'USD').toUpperCase();
    // Review (r18): a cancel is at least as strict as a refund: more refunded than the total is denied, a zero total or an unreadable
    // refunded value goes to a person, and the per-order and per-customer-per-day caps count the cancel's amount.
    const ref = refundedOf(order);
    if (ref.ok && plainNumber(order.total) && ref.value > Number(order.total) + 1e-9) return deny('more has already been refunded than the order total, so it cannot be cancelled automatically');
    if (!ref.ok) reasons.push('the refunded amount on record for this order is below zero or unreadable, so a person decides');
    if (!plainNumber(order.total)) reasons.push('the order total cannot be read, so a person decides');
    else {
      const amount = Math.max(0, remainingOf(order));
      if (!(amount > 0)) reasons.push('the order has nothing left to give back, so a person decides');
      const base = x => toBase(x, order.currency, policy);
      const b = base(amount);
      if (b == null) reasons.push(`the order is in ${cur}, which has no exchange rate set, so a person decides`);
      else if (b > policy.autoRefundMax + 1e-9) reasons.push(`it is over the ${policy.autoRefundMax} ${policy.baseCurrency || 'USD'} automatic limit for a cancel`);
      else if (history) {
        const perOrder = policy.autoRefundMaxPerOrder ?? policy.autoRefundMax, perDay = policy.autoRefundMaxPerCustomerPerDay ?? Infinity;
        if (base((history.autoRefundedOnOrder || 0) + amount) > perOrder + 1e-9) reasons.push(`together with earlier refunds it is over the ${perOrder} ${policy.baseCurrency || 'USD'} automatic limit for one order`);
        const dayBase = Number.isFinite(Number(history.autoRefundedToCustomerTodayBase)) ? Number(history.autoRefundedToCustomerTodayBase) : base(history.autoRefundedToCustomerToday || 0);
        if (dayBase == null) reasons.push('today\'s other refunds cannot be added up (no exchange rate), so a person decides');
        else if (dayBase + b > perDay + 1e-9) reasons.push(`together with today's other refunds it is over the ${perDay} ${policy.baseCurrency || 'USD'} daily automatic limit`);
      }
    }
    return { action, decision: reasons.length ? 'needs_approval' : 'allow', reasons, ...(plainNumber(order.total) ? { amount: money(Math.max(0, remainingOf(order))) } : {}) };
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
    // round 14: the allowlist reads every key at every depth (unknown ones are named here), every status-like value, amount and
    // date, the tags, and any free text; see strictOrderReasons
    if (policy.strictOrder !== false) reasons.push(...strictOrderReasons(order, policy, { freeTextOk }));
    else { const unknown = unknownOrderFields(order, policy); if (unknown.length) reasons.push(`the order record has a field the policy does not read (${unknown.join(', ').slice(0, 60)}), so a person decides`); }
    if (!plainNumber(order.total)) reasons.push('the order total cannot be read, so a person decides');
    if (order.finalSale && !isFalsey(order.finalSale) && policy.finalSaleNeedsApproval) reasons.push('it is a final-sale item');
    // round 13: the contents of the record (items, notes, payment method, tags ...), and whether the items add up to the total
    if (policy.finalSaleNeedsApproval) { const inner = orderRisk(order, policy).filter(r => !(reasons.includes('it is a final-sale item') && r.includes('(finalSale)'))); reasons.push(...inner); }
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
