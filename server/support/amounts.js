/**
 * What the customer's own words say about money (round 19, 2026-12-11). Shared by the chat agent (agent.js) and the fleet
 * refund tool (actions.js), so both hold the same rule: the amount that runs is never above the amount the customer wrote,
 * in any number form, and a turn that negates, narrows or changes a pending action re-plans it.
 *
 *   customerAmounts(text) → { amounts, partial, words, negated }
 *     amounts  money amounts the customer wrote: "$5", "5 dollars", "€12,50", "five dollars", "cinco dólares"
 *     partial  a fraction or share instead of an amount: half, a third, 10 %, part of, la mitad, la moitié, die Hälfte ...
 *     words    an amount written in words (its value is in `amounts` when it could be read)
 *     negated  the message says not to, or takes something back: don't, do not, no, not, never mind, actually no, nicht ...
 *
 * Pure and linear: a handful of bounded regexes over at most 4000 characters.
 */
import { ORDER_RE } from './customer-context.js';

const CUR_WORD = String.raw`(?:dollars?|bucks|euros?|pounds?|quid|usd|eur|gbp|cad|aud|nzd|chf|kwd|yen|jpy|dólares|dolares|dolar|dólar|pesos?|libras?|francs?|francos?|reais|real|dollari|sterline|sterlina|euro|kronor|kroner|złotych|zloty)`;
// a number as people write money: 5, 5.50, 5,50, 1,000, 1.000,00, 1 000; with a k suffix 5k = 5000 (round-19 review)
const NUM = String.raw`\d{1,3}(?:[,.  ]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
const DIGIT_MONEY = new RegExp(String.raw`(?:[$€£¥]\s?(${NUM})(\s?k\b)?)|(?:(${NUM})(\s?k)?\s?${CUR_WORD}\b)|(?:\b(?:usd|eur|gbp|cad|aud|chf)\s?(${NUM})(\s?k\b)?)|(?:(?<![\w.,$€£¥])(\d+(?:[.,]\d{1,2})?)\s?k\b)|(?:(?<![\w.,])(${NUM})\s?[€£¥$](?!\d))`, 'gi');
const CENTS_AFTER = /^\s*(?:and\s+|y\s+|et\s+|und\s+|e\s+)?(\d{1,2})\s*(?:cents?|c\b|centavos?|c[ée]ntimos?|centimes?|centesimi|cent)\b/i;
/** "1,000" → 1000, "1.000,00" → 1000, "5,50" → 5.5, "1 000" → 1000. */
export function moneyNumber(raw) {
  let t = String(raw).replace(/[  ]/g, ' ').trim();
  const dec = /[.,](\d{1,2})$/.exec(t);
  let frac = '';
  if (dec && !/[.,]\d{3}$/.test(t)) { frac = dec[1]; t = t.slice(0, dec.index); }
  const whole = t.replace(/[.,\s]/g, '');
  return Number(whole + (frac ? '.' + frac : ''));
}

// number words, six languages (the ones the agent replies in); compound forms ("twenty five", "veinticinco") read as one value
const UNITS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, thousand: 1000,
  cero: 0, uno: 1, una: 1, un: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, quince: 15, veinte: 20, veinticinco: 25, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90, cien: 100, ciento: 100, mil: 1000,
  une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, sept: 7, huit: 8, neuf: 9, dix: 10, onze: 11, douze: 12, quinze: 15, vingt: 20, trente: 30, quarante: 40, cinquante: 50, soixante: 60, cent: 100, mille: 1000,
  eins: 1, ein: 1, eine: 1, zwei: 2, drei: 3, vier: 4, fünf: 5, funf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10, zwanzig: 20, dreißig: 30, dreissig: 30, fünfzig: 50, funfzig: 50, hundert: 100, tausend: 1000,
  due: 2, tre: 3, quattro: 4, sei: 6, sette: 7, otto: 8, nove: 9, dieci: 10, venti: 20, trenta: 30, cinquanta: 50, cento: 100,
  um: 1, uma: 1, duas: 2, quatro_pt: 4, seis_pt: 6, sete: 7, oito: 8, dez: 10, vinte: 20, cem: 100,
};
const NUM_WORD = Object.keys(UNITS).filter(w => !w.includes('_')).sort((a, b) => b.length - a.length).join('|');
const WORD_MONEY = new RegExp(String.raw`(?<![\p{L}])((?:(?:${NUM_WORD})(?:[\s-]+(?:y|e|et|und|and)?[\s-]*)?){1,4})\s*${CUR_WORD}(?![\p{L}])`, 'giu');
const PARTIAL = /(?<![\p{L}])(?:half|halves|a third|one third|two thirds|a quarter|quarter of|part of|partial(?:ly)?|some of (?:it|the)|percent|per cent|mitad|medio reembolso|parte del?|parcial(?:mente)?|moiti[ée]|partie|partiel(?:le|lement)?|h[äa]lfte|halb(?:e|en)?|teilweise|teil(?:betrag|erstattung)|met[àa]|parziale|parzialmente|metade)(?![\p{L}])|\d+\s?%|\b\d+\s?\/\s?\d+\b/iu;
// a negation or a take-back, in the six reply languages
const NEGATION = /(?<![\p{L}])(?:don'?t|do not|doesn'?t|does not|didn'?t|not|no|never|nope|never ?mind|forget (?:it|that|about it)|changed my mind|change of mind|actually no|hold off|stop|no longer|ya no|no quiero|olv[ií]dalo|mejor no|ne\s+\p{L}+\s+pas|n['’]\p{L}+\s+pas|pas de|laissez tomber|nicht|kein(?:e|en)?|doch nicht|vergiss es|non|lascia (?:stare|perdere)|n[ãa]o|deixa pra l[áa]|esque[çc]a)(?![\p{L}])/iu;

function wordValue(phrase) {
  const ws = phrase.toLowerCase().split(/[\s-]+/).filter(w => w && !/^(?:y|e|et|und|and)$/.test(w));
  let total = 0, cur = 0;
  for (const w of ws) {
    const v = UNITS[w];
    if (v == null) return null;
    if (v === 100) cur = (cur || 1) * 100;
    else if (v === 1000) { total += (cur || 1) * 1000; cur = 0; }
    else cur += v;
  }
  return total + cur;
}

/** See the module comment. */
export function customerAmounts(text) {
  const t = String(text ?? '').slice(0, 4000).replace(new RegExp(ORDER_RE.source, 'gi'), ' ');
  const amounts = [];
  for (const m of t.matchAll(DIGIT_MONEY)) {
    const raw = m[1] ?? m[3] ?? m[5] ?? m[7] ?? m[8];
    const k = !!(m[2] || m[4] || m[6] || m[7]);
    let v = moneyNumber(raw) * (k ? 1000 : 1);
    const cents = CENTS_AFTER.exec(t.slice(m.index + m[0].length, m.index + m[0].length + 30));
    if (cents && !k && Number.isInteger(v)) v = v + Number(cents[1]) / 100;
    if (Number.isFinite(v)) amounts.push(Math.round(v * 100) / 100);
  }
  let words = false;
  for (const m of t.matchAll(WORD_MONEY)) {
    words = true;
    const v = wordValue(m[1].trim());
    if (v != null && v > 0) amounts.push(v);
  }
  return { amounts: [...new Set(amounts)], partial: PARTIAL.test(t), words, negated: NEGATION.test(t) };
}

/** Does this message take back or negate an order action? A take-back phrase, or a negation that governs a money / cancel
 *  verb (up to three words before it: "don't cancel it", "please do NOT refund", "no quiero cancelar", "ne pas annuler",
 *  "bitte nicht stornieren"). "It does not work, refund it" is not a negation of the refund. */
const ACTION_VERB = String.raw`(?:refund\w*|cancel\w*|money back|charge ?back|reembols\w*|devol\w*|cancela\w*|anula\w*|rembours\w*|annul\w*|erstatt\w*|r[üu]ckerstatt\w*|stornier\w*|rimbors\w*|annulla\w*|reembolso)`;
const NEG_WORD = String.raw`(?:don'?t|do not|doesn'?t|does not|didn'?t|did not|not|no|never|nope|stop|no quiero|ya no|pas|nicht|kein(?:e|en)?|non|n[ãa]o)`;
const NEG_GOVERNS = new RegExp(String.raw`(?<![\p{L}])${NEG_WORD}(?:\s+[\p{L}'’]+){0,3}?\s+${ACTION_VERB}(?![\p{L}])`, 'iu');
const TAKE_BACK = /(?<![\p{L}])(?:never ?mind|forget (?:it|that|about it)|changed my mind|actually,? no|no,? (?:wait|thanks|thank you)|olv[ií]dalo|mejor no|laissez tomber|vergiss es|doch nicht|lascia (?:stare|perdere)|deixa pra l[áa])(?![\p{L}])/iu;
export function negatesAction(text) {
  const t = String(text ?? '').slice(0, 4000);
  return TAKE_BACK.test(t) || NEG_GOVERNS.test(t);
}

/**
 * Compare an amount the model proposed (null = the whole order) with the customer's own words. → { mismatch, customer,
 * proposed, why } — `mismatch` when the customer wrote an amount and the proposal is not that amount, or asked for a share
 * (half, 10 %) that no amount pins down. With nothing written, no mismatch (the order policy decides).
 */
export function amountMismatch(proposed, text) {
  const c = customerAmounts(text);
  const p = proposed == null || proposed === '' ? null : Number(proposed);
  const customer = c.amounts;
  if (customer.length) {
    if (p == null) return { mismatch: true, customer, proposed: null, partial: c.partial, why: `the customer asked for ${customer.join(' / ')}, the request is for the whole order` };
    if (!customer.some(a => Math.abs(a - p) < 0.005)) return { mismatch: true, customer, proposed: p, partial: c.partial, why: `the customer asked for ${customer.join(' / ')}, the request is for ${p}` };
    if (customer.length > 1) return { mismatch: true, customer, proposed: p, partial: c.partial, why: `the customer wrote several amounts (${customer.join(' / ')})` };
    return { mismatch: false, customer, proposed: p, partial: c.partial, why: null };
  }
  if (c.partial || c.words) return { mismatch: true, customer: [], proposed: p, partial: c.partial, why: c.partial ? 'the customer asked for a part of the order (a share, not an amount)' : 'the customer wrote the amount in words' };
  return { mismatch: false, customer: [], proposed: p, partial: false, why: null };
}
