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

const CUR_WORD = String.raw`(?:dollars?|bucks|euros?|pounds?|pfund|quid|usd|eur|gbp|cad|aud|nzd|chf|kwd|yen|jpy|dólares|dolares|dolar|dólar|pesos?|libras?|francs?|francos?|reais|real|dollari|sterline|sterlina|euro|kronor|kroner|złotych|zloty|rupees?|yuan|rmb|cny|inr|mxn|riyals?|dinars?|dirhams?|shekels?|baht|lira|rubles?)`;
// a number as people write money: 5, 5.50, 5,50, 1,000, 1.000,00, 1 000; with a k suffix 5k = 5000 (round-19 review)
const NUM = String.raw`\d{1,3}(?:[,.  ]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
// round 20: the rupee, peso, won, rouble, lira, shekel and baht signs read as money too (a currency check then decides)
const SIGN = '[$€£¥₹₱₩₽₺₪฿]';
const DIGIT_MONEY = new RegExp(String.raw`(?:${SIGN}\s?(${NUM})(\s?k\b)?)|(?:(${NUM})(\s?k)?\s?${CUR_WORD}\b)|(?:\b(?:usd|eur|gbp|cad|aud|chf|inr|jpy|cny|mxn)\s?(${NUM})(\s?k\b)?)|(?:(?<![\w.,$€£¥₹₱₩₽₺₪฿])(\d+(?:[.,]\d{1,2})?)\s?k\b)|(?:(?<![\w.,])(${NUM})\s?${SIGN}(?!\d))`, 'gi');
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

// ── Round 20 (r20-agent.md §A, controller rulings 1 and 2) ────────────────────────────────────────────────────────────
// Digits in any script (Arabic-Indic ٥٠, fullwidth ５０, Devanagari ५०, Bengali, Thai, math digits ...) and the fullwidth
// currency signs and separators are folded to ASCII before an amount is read: "refund ٥٠ dollars" asked for 50, not the
// whole order. Only digits, signs and separators are folded; letters keep their form (a fullwidth "ｙｅｓ" is still not a yes).
const FOLD_CHARS = /[\p{Nd}＄￥￡￠，．％٪٫٬]/gu;
const ND = /^\p{Nd}$/u;
export function foldDigits(text) {
  return String(text ?? '').replace(FOLD_CHARS, ch => {
    if (ch >= '0' && ch <= '9' && ch.length === 1) return ch;
    if (ch === '٫') return '.';
    if (ch === '٬') return ',';
    if (ch === '٪') return '%';
    const k = ch.normalize('NFKC');
    if (k !== ch && k.length === 1 && /[0-9$¥£¢,.%]/.test(k)) return k;
    // a decimal digit's value is its place in its run of ten (Unicode keeps every script's 0-9 contiguous)
    const cp = ch.codePointAt(0); let n = 0;
    while (n < 60 && ND.test(String.fromCodePoint(cp - 1 - n))) n++;
    return String(n % 10);
  });
}

// Refund REASONS that carry a negation word are not hesitation ("it never arrived", "didn't come", "hasn't shown up"):
// they are taken out before any negation / withdrawal check (ruling 1; M29 was a false hold on the commonest refund reason).
const REASON_VERB = String.raw`(?:want(?:ed)? (?:it|them|this|that)|need(?:ed)? (?:it|them)|arrived?|arriving|came|come|coming|shown up|showed up|show up|turned up|turn up|got here|gotten here|get here|delivered|received?|reached (?:me|us)|shipped|worked|work|working|fit|fits|got (?:it|them|my \p{L}+|the \p{L}+|anything)|get (?:it|them|my \p{L}+|the \p{L}+|anything)|gotten (?:it|them|my \p{L}+|the \p{L}+|anything))`;
const REASON_RE = new RegExp(String.raw`(?<![\p{L}])(?:never|has never|have never|hasn'?t|has not|haven'?t|have not|didn'?t|did not|doesn'?t|does not|not yet|still not|still hasn'?t|still haven'?t|still didn'?t)\s+(?:even\s+|yet\s+|been\s+)?${REASON_VERB}(?![\p{L}])`, 'giu');
// round 20, fifth round (REVIEW4 ruling 3): the same for the reasons of the other languages ("abhi tak nahi aaya", "no llegó",
// "n'est jamais arrivée", "ist nicht angekommen", "non è mai arrivato", "não chegou", "не пришла"): a negation inside a reason is
// never a take-back, so a held request stays approvable by a person
const REASON_ML = new RegExp(String.raw`(?<![\p{L}])(?:(?:abhi tak |ab tak |kabhi )?(?:nahi|nahin) (?:aaya|aya|aayi|ayi|aaye|mila|mili|pahuncha|pahunchi|pohcha)|kaam nahi kar(?:ta|ti|raha|rahi)|(?:nunca|no|todav[ií]a no) (?:me )?(?:ha )?(?:lleg[oó]|llegado|vino)|no funciona|n'?est (?:jamais |pas |toujours pas )?arriv[ée]e?s?|(?:je )?ne l'?ai jamais re[çc]ue?|ne fonctionne pas|(?:ist |sind )?(?:nie|nicht|noch nicht|niemals) angekommen(?: ist| sind)?|funktioniert nicht|non (?:è|e) (?:mai |ancora )?arrivat[oa]|non funziona|(?:nunca|n[ãa]o|ainda n[ãa]o) chegou|n[ãa]o funciona|не (?:пришёл|пришел|пришла|пришло|дошёл|дошел|дошла|дошло|работает))(?![\p{L}])`, 'giu');
export function stripReasons(text) { return String(text ?? '').replace(/[’]/g, "'").replace(REASON_RE, ' ').replace(REASON_ML, ' '); }
/** Round 20, fifth round (REVIEW4 ruling 2): a number whose digits come from more than one script ("$5٠", "$1٥", "$4०", "$5０")
 *  reads differently to a person than to the folder ("$5٠" looks like "$5."), so it is never read as an amount. One script is fine. */
export function mixedDigits(text) {
  const zero = ch => { if (ch >= '0' && ch <= '9') return 0x30; const cp = ch.codePointAt(0); let n = 0; while (n < 60 && ND.test(String.fromCodePoint(cp - 1 - n))) n++; return cp - (n % 10); };
  for (const m of String(text ?? '').matchAll(/\p{Nd}(?:[.,٫٬'’  ]?\p{Nd})*/gu)) {
    const z = new Set([...m[0]].filter(c => ND.test(c)).map(zero));
    if (z.size > 1) return true;
  }
  return false;
}

// Currencies a customer can name (signs, ISO codes, words). Each family lists the order currencies it can mean ("$" and
// "dollars" are any dollar; "¥" is yen or yuan). The order's currency is the truth: a family that cannot mean it holds.
const CUR_FAMILIES = [
  ['USD', ['USD'], /(?<![\p{L}])(?:usd|us\$|us dollars?)(?![\p{L}])/iu],
  ['dollars', ['USD', 'CAD', 'AUD', 'NZD', 'SGD', 'HKD'], /(?<![\p{L}$])\$|(?<![\p{L}])(?:dollars?|bucks|d[óo]lar(?:es)?|dollari|доллар\p{L}*)(?![\p{L}])/iu],
  ['CAD', ['CAD'], /(?<![\p{L}])(?:cad|c\$)(?![\p{L}])/iu],
  ['AUD', ['AUD'], /(?<![\p{L}])(?:aud|a\$)(?![\p{L}])/iu],
  ['NZD', ['NZD'], /(?<![\p{L}])nzd(?![\p{L}])/iu],
  ['EUR', ['EUR'], /€|(?<![\p{L}])(?:eur|euros?|евро)(?![\p{L}])/iu],
  ['GBP', ['GBP'], /£|(?<![\p{L}])(?:gbp|pounds?|pfund|quid|libras?|sterlin[ag]|sterline|livres? sterling)(?![\p{L}])/iu],   // round 30: "30 Pfund\"
  ['JPY', ['JPY'], /円|(?<![\p{L}])(?:jpy|yen)(?![\p{L}])/iu],
  ['yen/yuan', ['JPY', 'CNY'], /¥/u],
  ['CNY', ['CNY'], /元|(?<![\p{L}])(?:cny|rmb|yuan|renminbi)(?![\p{L}])/iu],
  ['INR', ['INR', 'PKR', 'NPR', 'LKR'], /₹|(?<![\p{L}])(?:inr|rupees?|rupaye|rupiya|rs\.?(?=\s?\d))(?![\p{L}])/iu],
  ['pesos', ['MXN', 'ARS', 'CLP', 'COP', 'PHP', 'UYU', 'DOP', 'CUP'], /₱|(?<![\p{L}])(?:mxn|ars|clp|cop|pesos?)(?![\p{L}])/iu],
  ['CHF', ['CHF', 'XOF', 'XAF'], /(?<![\p{L}])(?:chf|francs?|francos?|franken)(?![\p{L}])/iu],
  ['kronor', ['SEK', 'NOK', 'DKK', 'ISK'], /(?<![\p{L}])(?:sek|nok|dkk|kronor|kroner|kronur|krona|krone)(?![\p{L}])/iu],
  ['PLN', ['PLN'], /(?<![\p{L}])(?:pln|złotych|zlotych|zloty|złoty|zł)(?![\p{L}])/iu],
  ['BRL', ['BRL'], /(?<![\p{L}])(?:brl|reais|r\$)/iu],
  ['KRW', ['KRW'], /₩|(?<![\p{L}])krw(?![\p{L}])/iu],
  ['RUB', ['RUB'], /₽|(?<![\p{L}])(?:rub|rubles?|roubles?|рубл\p{L}*)(?![\p{L}])/iu],
  ['TRY', ['TRY'], /₺|(?<![\p{L}])(?:lira|liras|lire)(?![\p{L}])/iu],
  ['ILS', ['ILS'], /₪|(?<![\p{L}])(?:ils|shekels?|sheqels?)(?![\p{L}])/iu],
  ['THB', ['THB'], /฿|(?<![\p{L}])(?:thb|baht)(?![\p{L}])/iu],
  ['dinars', ['KWD', 'BHD', 'JOD', 'IQD', 'RSD', 'DZD', 'TND', 'LYD'], /(?<![\p{L}])(?:kwd|bhd|jod|dinars?)(?![\p{L}])/iu],
  ['dirhams', ['AED', 'MAD'], /(?<![\p{L}])(?:aed|dirhams?|dhs?)(?![\p{L}])/iu],
  ['riyals', ['SAR', 'QAR', 'OMR', 'IRR', 'YER'], /(?<![\p{L}])(?:sar|qar|riyals?|rials?)(?![\p{L}])/iu],
];
/** The currencies a text names: [{ label, codes }] (signs, codes and words; digits folded first). */
export function statedCurrencies(text) {
  const t = foldDigits(String(text ?? '').slice(0, 4000)).replace(new RegExp(ORDER_RE.source, 'gi'), ' ');
  return CUR_FAMILIES.filter(([, , re]) => re.test(t)).map(([label, codes]) => ({ label, codes }));
}
/** Families in `text` that cannot mean `orderCurrency` (unknown order currency: anything but a dollar). */
export function foreignCurrencies(text, orderCurrency = null) {
  const oc = orderCurrency ? String(orderCurrency).toUpperCase() : 'USD';
  return statedCurrencies(text).filter(f => !f.codes.includes(oc));
}

const PART_LABEL = 'a part of the order (an item or a fee), not the order';
// round 21 (ruling 1): unclear shapes that name a part or count things in words ('one of the two lamps') do not stop the agent from
// ASKING one clarifying question (asking moves no money; the answer is read by the strict templates)
export const ASKABLE_UNCLEAR = new Set([PART_LABEL, 'an amount or count written in words']);
// Anything other than one plain amount, or the whole order with no qualifier, is UNCLEAR (ruling 1): it goes to a person.
// round 20 review: number words (no currency needed) and fractions in the reply languages, Hindi and Russian. Articles that are
// also "one" (a, un, una, ein, um ...) and English look-alikes (once, due, do, teen, das, sei, cent, real) are left out.
const NUMBER_WORDS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'fifteen', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand',
  'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'veinte', 'treinta', 'cuarenta', 'cincuenta', 'cien', 'ciento',
  'deux', 'trois', 'quatre', 'cinq', 'sept', 'huit', 'neuf', 'dix', 'vingt', 'trente', 'quarante', 'cinquante', 'soixante', 'mille',
  'zwei', 'drei', 'vier', 'fünf', 'funf', 'sechs', 'sieben', 'acht', 'neun', 'zehn', 'zwanzig', 'dreißig', 'fünfzig', 'hundert', 'tausend',
  'quattro', 'cinque', 'sette', 'otto', 'nove', 'dieci', 'venti', 'trenta', 'cinquanta', 'cento', 'duas', 'sete', 'oito', 'dez', 'vinte', 'cem',
  'chaar', 'paanch', 'panch', 'chhe', 'saat', 'aath', 'bees', 'pachaas', 'pachas', 'sau', 'hazaar', 'hazar',
  'два', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять', 'двадцать', 'тридцать', 'пятьдесят', 'сто', 'тысяча', 'тысячу'];
const NUMBER_WORD_ANY = new RegExp('(?<![\\p{L}])(?:' + NUMBER_WORDS.join('|') + ')(?![\\p{L}])', 'iu');
const FRACTION_ANY = /(?<![\p{L}])(?:fifty[\s-]?fifty|50\s?\/\s?50|two[\s-]thirds?|three[\s-]quarters?|(?:a|one)[\s-](?:third|quarter|fifth|tenth|hundredth)|thirds?|quarters?|fifths?|tenths?|hundredths?|the (?:rest|remainder|balance)|remainder|what(?:'s| is) left|tercio|tercera parte|cuarto|quinto|d[ée]cimo|un quart|quart|tiers|cinqui[èe]me|dixi[èe]me|drittel|viertel|f[üu]nftel|zehntel|terzo|quarto|ter[çc]o|aadha|aadhi|aadhe|adha|adhi|tihai|chauthai|половин\p{L}*|треть|трети|четверть|четверти)(?![\p{L}])/iu;
const UNCLEAR = [
  ['a vague amount', /(?<![\p{L}])(?:a few|a couple(?: of)?|couple of|a fiver|fiver|a tenner|tenner|a grand|a portion|something back|some (?:money|cash|dollars|bucks|euros|of (?:it|the|my|this|that|them))|some back|refund\p{L}*\s+(?:me\s+|us\s+)?some)(?![\p{L}])/iu],
  [PART_LABEL, /(?<![\p{L}])(?:one of (?:the|my|them|these|those|your)|(?:only|just) (?:one|1)|(?:one|single|a single) (?:item|piece|unit)|(?:only|just) the (?!(?:order|whole|full|entire|refund|money)(?![\p{L}]))\p{L}+|(?:the|for|my|of) (?:shipping|postage|delivery|handling|restocking)(?: (?:fee|cost|charge)s?)?|(?:shipping|postage|delivery|handling|restocking) (?:fee|cost|charge)s?|tax(?:es)?|the (?:item|items|product|products) (?:that|which))(?![\p{L}])/iu],
  ['an exclusion (all but, except, less)', /(?<![\p{L}])(?:all but|except(?:ing)?|excluding|exclude|minus|less|other than|apart from|aside from|without the|but not the|deduct\p{L}*|subtract\p{L}*)(?![\p{L}])/iu],
  ['a per-item or repeated amount', /(?<![\p{L}])(?:per\s+(?!(?:your|the|our|my|policy|cent|week|month|l|il|lo|la|i|gli|le|un|una|favore)(?![\p{L}]))\p{L}+|each|apiece|a piece|twice|thrice|two times|three times|\d+\s?times|double(?!-?\s?check)|x\s?\d|\d\s?x)(?![\p{L}])/iu],
  ['an amount or count written in words', NUMBER_WORD_ANY],
  ['a fraction of the order', FRACTION_ANY],
  // REVIEW2 (ruling A, also with one stated amount): conditions, repeats, additions and "what is left to pay" change the amount
  ['a condition (if, unless, when, in case)', /(?<![\p{L}])(?:if|unless|when|whenever|in case|as long as|provided(?: that)?|only after|once it|sauf si|a condition que|wenn|falls|sofern|solo se|a meno che|если|agar|jab)(?![\p{L}])/iu],
  ['a repeat or an addition (again, also, plus, keep)', /(?<![\p{L}])(?:again|also|as well|plus|on top|additionally|extra|keep(?:ing)?|kept|another|de nuevo|otra vez|tambi[ée]n|encore|aussi|noch ?mal|nochmal|wieder|auch|ancora|di nuovo|anche|de novo|tamb[ée]m|снова|ещё|еще|тоже|также|phir se|dobara)(?![\p{L}])/iu],
  ['what the customer wants to pay, not the refund (down to, so I only pay)', /(?<![\p{L}])(?:down to|bring it (?:down )?to|so (?:that )?i (?:only )?pay|i (?:only )?(?:want to )?pay|only pay|leave me (?:with|paying)|net of|reduce(?:d)? to)(?![\p{L}])/iu],
  ['a per-item amount in another language (each)', /(?<![\p{L}])(?:cada (?:uno|una|um|uma)|cada|chacun(?:e)?|pi[èe]ce|jeweils|pro st[üu]ck|ciascuno|ciascuna|l'?uno|каждый|каждую|каждое|за штуку|har ek|pratyek)(?![\p{L}])/iu],
  ['an amount in cents', /(?<![\p{L}])(?:cents?|centavos?|c[ée]ntimos?|centimes?|centesimi|pennies|penny|paise|kopeks?|kopecks?)(?![\p{L}])|¢/iu],
  ['a thousands separator that could be a decimal point', /\d[.,]\d{3}(?!\d)/u],
];
// ── Round 20, fourth fix round (ruling 1): ONE SHARED REFUND TEMPLATE MATCHER ─────────────────────────────────────────────────
// A refund request is read only through complete sentence templates of its language (en, es, fr, de, it, pt, ru, Hindi), start to
// end, after the order id (-> "ord"), greetings and polite words are removed. Two kinds, one matcher (matchRefundTemplate):
//   AMOUNT       "refund <amount> [currency] (on|for|from) ORD" and its equivalents, with at most one closed-list reason clause;
//   WHOLE-ORDER  "refund ORD", "I want a full refund for ORD" ... with at most one closed-list reason clause.
// There is no modifier word list: anything that does not fit a template in full (an item, a condition, a repeat, "each", "minus",
// a second amount, any digit, symbol or emoji left over) is not a template, and the money gate sends it to a person. A reason clause
// never removes another word: "refund the broken item" is not a template.
const tpl = (core, reason) => new RegExp(`^(?:(?:${reason}) )?(?:${core})(?: (?:${reason}))?$`, 'u');
const A = 'zamountz';   // the amount slot (the customer's amount token is replaced by it; a turn already holding it is no template)
// cap ruling 1: the subject of a whole-order reason is the order (it, the order, the package), never items ("they", "the item")
const EN_SUBJ = String.raw`(?:(?:it|ord|the order|my order|this order|the package|my package|the parcel|my parcel|the delivery) )`;
// the order as English names it: "ord", "my order", "the whole order ord", "my last order" (resolved from the customer's history)
const EN_ORDER = String.raw`(?:(?:my|the|this) )?(?:(?:whole|entire|last|latest|previous|most recent) )?(?:(?:order|purchase)(?: ord)?|ord)`;
const EN_AMT_ORDER = String.raw`(?:on|for|from) (?:(?:my|the|this) )?(?:order )?ord`;
const REASONS = {
  en: String.raw`(?:(?:because|as|since|cause) )?${EN_SUBJ}?(?:never (?:arrived|came|showed up|turned up|got here)|(?:has|have)nt (?:arrived|come|shown up)|(?:has|have) not arrived|(?:didnt|did not) (?:arrive|come|work|fit)|(?:doesnt|does not) (?:work|fit)|(?:arrived|came) (?:damaged|broken|late)|(?:was|is|were|are) (?:damaged|broken|late|faulty|defective)|(?:was|is) the wrong order|i (?:didnt|did not|dont|do not) want it|i never (?:got|received) it)`,
  es: String.raw`(?:(?:porque|ya que|pues) )?(?:(?:el pedido|mi pedido|el paquete) )?(?:nunca (?:me )?(?:llego|ha llegado)|no (?:me )?(?:llego|ha llegado)|todavia no (?:me )?ha llegado|(?:llego|vino) (?:danado|danada|roto|rota|tarde)|esta (?:danado|danada|roto|rota)|no funciona|(?:era|es) el pedido equivocado)`,
  fr: String.raw`(?:(?:car|parce que|parce quelle|parce quil) )?(?:(?:elle|il|la commande|le colis) )?(?:nest jamais arrivee?|jamais arrivee?|nest pas arrivee?|est arrivee? (?:endommagee?|cassee?|en retard)|arrivee? (?:endommagee?|cassee?|en retard)|ne fonctionne pas|je ne lai jamais recue?)`,
  de: String.raw`(?:(?:(?:weil|da) )?(?:(?:sie|die bestellung|das paket|es) )?(?:kam (?:beschadigt|kaputt|zu spat) an|ist (?:nie|nicht) angekommen|nie angekommen|ist (?:beschadigt|kaputt|defekt)(?: angekommen)?|funktioniert nicht|beschadigt|kaputt)|(?:weil|da) (?:sie|die bestellung|das paket|es) (?:nie|nicht|beschadigt|kaputt|zu spat) angekommen ist|(?:weil|da) (?:sie|die bestellung|das paket|es) (?:kaputt|beschadigt|defekt) ist|(?:weil|da) (?:sie|die bestellung|das paket|es) nicht funktioniert)`,
  it: String.raw`(?:(?:perche|poiche) )?(?:(?:e|lordine e|il pacco e|lordine|il pacco) )?(?:arrivat[oa] (?:danneggiat[oa]|rott[oa]|in ritardo)|non e mai arrivat[oa]|mai arrivat[oa]|non e arrivat[oa]|non funziona)`,
  pt: String.raw`(?:(?:porque|pois) )?(?:(?:o pedido|a encomenda) )?(?:chegou (?:danificad[oa]|quebrad[oa]|atrasad[oa])|nunca chegou|nao chegou|ainda nao chegou|nao funciona)`,
  ru: String.raw`(?:(?:потому что|так как) )?(?:(?:он|она|оно|заказ|посылка) )?(?:сломан|сломана|повреждён|поврежден|повреждена|(?:так и )?не (?:пришёл|пришел|пришла|пришло|дошёл|дошел|дошла|дошло)|пришёл сломанным|пришел сломанным|не работает)`,
  hi: String.raw`(?:kyunki )?(?:(?:order|parcel) )?(?:(?:abhi tak |kabhi )?nahi (?:aaya|aya|mila)|kharab (?:aaya|aya|hai|nikla)|toota (?:hua )?(?:aaya|aya|hai)|late (?:aaya|aya)|kaam nahi karta)`,
};
const WHOLE_CORES = {
  en: [String.raw`(?:(?:can|could|would|will) you |(?:i would like|id like|i want|i need)(?: you)? to |(?:i )?(?:want|need) you to )?(?:issue |process )?refund(?: me)?(?: (?:it all|all of it|everything))?(?: (?:for|on))?(?: ${EN_ORDER})?(?: in full)?`,
    String.raw`(?:(?:can|could|would|will) you )?refund (?:it|this|that)`,
    String.raw`(?:i would like|id like|i want|i need|can i (?:get|have)|could i (?:get|have)|may i (?:get|have)|please give me|give me) (?:a |my )?(?:full )?refund(?: (?:for|on|of) ${EN_ORDER})?`,
    String.raw`(?:(?:i would like|id like|i want|i need|can i (?:get|have)|could i (?:get|have)) )?(?:my )?money back(?: (?:for|on) ${EN_ORDER})?`,
    String.raw`(?:a )?full refund(?: (?:for|on) ${EN_ORDER})?`,
    String.raw`ord (?:full )?refund`],
  es: [String.raw`(?:(?:quiero|quisiera|necesito|me gustaria|solicito) )?(?:un |el |mi )?reembolso(?: (?:completo|total))?(?: (?:del|de mi|de el|de la|para el|para mi|de|por el|por mi) (?:pedido|orden|compra))?(?: ord)?`,
    String.raw`(?:(?:pueden|puede|podrian|podria) )?(?:me )?(?:reembolsa|reembolse|reembolsen|reembolsar|reembolsarme|reembolsame|reembolsenme|reembolseme|devuelvanme el dinero|devuelveme el dinero|devolverme el dinero)(?: (?:el|mi|la) (?:pedido|orden|compra))?(?: (?:completo|entero))?(?: ord)?`],
  fr: [String.raw`(?:je (?:voudrais|veux|souhaite|souhaiterais|demande) )?(?:etre rembourse(?:e)?|(?:un |le )?remboursement(?: (?:complet|integral|total))?)(?: (?:pour|de) (?:la |ma )?commande)?(?: ord)?`,
    String.raw`(?:(?:pouvez vous|pourriez vous) )?(?:remboursez|rembourser|remboursez moi|me rembourser)(?: (?:la|ma) commande)?(?: ord)?`],
  de: [String.raw`(?:(?:ich (?:mochte|hatte gerne|will)|ich bitte um|bitte um) )?(?:eine |die )?(?:(?:volle|vollstandige) )?(?:ruckerstattung|erstattung)(?: (?:fur|der|von) (?:die |meine |der |meiner )?(?:ganze |gesamte )?bestellung)?(?: (?:fur|der|von))?(?: ord)?`,
    String.raw`(?:konnen sie )?(?:erstatten sie|erstatte)(?: mir)?(?: (?:die|meine) (?:ganze |gesamte )?bestellung)?(?: ord)?(?: zuruck)?`,
    String.raw`(?:ich (?:mochte|will) )?(?:mein )?geld zuruck(?: fur (?:die )?bestellung)?(?: ord)?`],
  it: [String.raw`(?:(?:vorrei|voglio|chiedo) )?(?:il |un )?rimborso(?: (?:completo|totale))?(?: (?:dellordine|del mio ordine|per lordine|per il mio ordine|dellacquisto))?(?: ord)?`,
    String.raw`(?:(?:potete|puoi) )?(?:rimborsatemi|rimborsami|rimborsate|rimborsare|rimborsarmi)(?: (?:lordine|il mio ordine))?(?: ord)?`],
  pt: [String.raw`(?:(?:quero|gostaria de|preciso de|peco) )?(?:o |um )?reembolso(?: (?:total|completo))?(?: (?:do pedido|da encomenda|do meu pedido|da minha encomenda|da compra))?(?: ord)?`,
    String.raw`(?:(?:podem|pode) )?(?:reembolsem|reembolse|reembolsar)(?: me)?(?: (?:o pedido|a encomenda|o meu pedido))?(?: ord)?`],
  ru: [String.raw`(?:(?:прошу|хочу) )?(?:верните|вернуть|верни)(?: мне)? (?:деньги|оплату)(?: (?:за|по) (?:заказ|заказу|покупку))?(?: ord)?`,
    String.raw`(?:(?:прошу|хочу|оформите) )?(?:полный )?возврат(?: денег| средств)?(?: (?:за|по) (?:заказ|заказу|покупку))?(?: ord)?`],
  hi: [String.raw`ord (?:ka |ki )?(?:pura |poora )?refund (?:kar do|karo|kar dijiye|chahiye|kijiye)`,
    String.raw`(?:mujhe |mera )?(?:pura |poora )?refund (?:chahiye|kar do|karo)(?: ord)?`,
    String.raw`ord (?:ke )?(?:paise|paisa) wapas (?:karo|kar do|chahiye|kijiye)`],
};
const AMOUNT_CORES = {
  en: [String.raw`(?:(?:can|could|would|will) you |(?:i would like|id like|i want|i need)(?: you)? to |(?:i )?(?:want|need) you to )?(?:issue |process )?refund(?: me)? ${A} ${EN_AMT_ORDER}`,
    String.raw`(?:i would like|id like|i want|i need|can i (?:get|have)|could i (?:get|have)|please give me|give me) (?:a refund of ${A}|${A} back) ${EN_AMT_ORDER}`,
    String.raw`ord refund ${A}`],
  es: [String.raw`(?:(?:pueden|puede|podrian|podria) )?(?:me )?(?:reembolsa|reembolse|reembolsen|reembolsar|reembolsarme|reembolsame|reembolsenme|reembolseme|devuelvanme|devuelveme|devolverme) ${A} (?:del|de|en|por|para|sobre) (?:(?:el|la|mi) )?(?:(?:pedido|orden|compra) )?ord`,
    String.raw`(?:quiero|quisiera|necesito|solicito) (?:un )?reembolso de ${A} (?:del|de|en|por|para) (?:(?:el|la|mi) )?(?:(?:pedido|orden|compra) )?ord`],
  fr: [String.raw`(?:(?:pouvez vous|pourriez vous) )?(?:me )?(?:remboursez(?: moi)?|rembourser) ${A} (?:sur|pour|de) (?:(?:la|ma) )?(?:commande )?ord`,
    String.raw`je (?:voudrais|veux|souhaite|demande) (?:un remboursement de|etre remboursee? de) ${A} (?:sur|pour|de) (?:(?:la|ma) )?(?:commande )?ord`],
  de: [String.raw`(?:konnen sie )?(?:erstatten sie|erstatte)(?: mir)? ${A} (?:fur|von|auf) (?:(?:die|meine|der|meiner) )?(?:bestellung )?ord(?: zuruck)?`,
    String.raw`ich (?:mochte|will|hatte gerne) ${A} (?:fur|von) (?:(?:die|meine|der|meiner) )?(?:bestellung )?ord (?:zuruck|erstattet|zuruckerstattet)`],
  it: [String.raw`(?:(?:potete|puoi) )?(?:rimborsatemi|rimborsami|rimborsate|rimborsare|rimborsarmi) ${A} (?:(?:per|su|sul|del|di)(?: il)?(?: mio)? (?:ordine )?|(?:sull|dell|per l)ordine )ord`,
    String.raw`(?:vorrei|voglio|chiedo) (?:un |il )?rimborso di ${A} (?:(?:per|su|sul|del|di)(?: il)?(?: mio)? (?:ordine )?|(?:sull|dell|per l)ordine )ord`],
  pt: [String.raw`(?:(?:podem|pode) )?(?:reembolsem|reembolse|reembolsar)(?: me)? ${A} (?:do|da|no|na|pelo|pela|de|para o|para a) (?:(?:meu|minha) )?(?:(?:pedido|encomenda|compra) )?ord`,
    String.raw`(?:quero|gostaria de|preciso de) (?:um |o )?reembolso de ${A} (?:do|da|no|na|pelo|pela|de) (?:(?:meu|minha) )?(?:(?:pedido|encomenda|compra) )?ord`],
  ru: [String.raw`(?:(?:прошу|хочу) )?(?:верните|вернуть|верни)(?: мне)? ${A} (?:за|по) (?:(?:заказ|заказу|покупку) )?ord`,
    String.raw`(?:(?:прошу|хочу|оформите) )?возврат ${A} (?:за|по) (?:(?:заказ|заказу|покупку) )?ord`],
  hi: [String.raw`ord (?:ka |ki |ke |par |pe )?${A} (?:ka )?refund (?:karo|kar do|kar dijiye|kijiye|chahiye)`,
    String.raw`(?:mujhe )?ord (?:ka|ke|par|pe) ${A} (?:ka )?refund chahiye`,
    String.raw`ord (?:ke |ka )?${A} wapas (?:karo|kar do|kijiye|chahiye)`],
};
// ── Round 20, fifth fix round (REVIEW4 ruling 4): common natural phrasings ────────────────────────────────────────────────────
// More complete sentences per language ("can I get a refund", "I'd like my money back for", "please process a refund", "me
// pueden hacer el reembolso", "kann ich ... eine Rückerstattung bekommen", "posso avere il rimborso", "можно вернуть деньги" ...),
// a reason whose subject names the order ("el pedido ORD nunca llegó, quiero un reembolso"), and the same closed reason list. Every
// sentence is still matched start to end; nothing here is a word list.
const ES_ORD = String.raw` (?:(?:del|de la|de mi|de el|de|para el|para mi|por el|por mi|en el) (?:(?:pedido|orden|compra) )?ord|(?:del|de la|de mi|de) (?:pedido|orden|compra)|ord)`;
const FR_ORD = String.raw` (?:(?:pour|de|sur) (?:(?:la|ma) )?(?:commande )?ord|(?:pour|de) (?:la|ma) commande|ord)`;
const DE_ORD = String.raw`(?:fur|von) (?:(?:die|meine|der|meiner) )?(?:bestellung )?ord`;
const IT_ORD = String.raw` (?:(?:per|del|di|dell)(?: il)?(?: mio)? (?:ordine )?ord|(?:dellordine|per lordine|sullordine|del mio ordine|per il mio ordine)(?: ord)?|ord)`;
const IT_AMT_ORD = String.raw`(?:(?:per|su|sul|del|di)(?: il)?(?: mio)? (?:ordine )?|(?:sull|dell|per l)ordine )ord`;
const PT_ORD = String.raw` (?:(?:do|da|de) (?:(?:meu|minha) )?(?:(?:pedido|encomenda|compra) )?ord|(?:do|da) (?:meu |minha )?(?:pedido|encomenda|compra)|ord)`;
const RU_ORD = String.raw` (?:(?:за|по) (?:(?:заказ|заказу|покупку) )?ord|ord)`;
// a reason may open with the order as its subject: "my order ORD", "el pedido ORD", "die Bestellung ORD", "мой заказ ORD"
const SUBJ_ORD = {
  en: String.raw`(?:(?:my|the|this) )?(?:order|package|parcel) ord|ord`,
  es: String.raw`(?:(?:el|mi) )?(?:pedido|paquete|compra|orden) ord|ord`,
  fr: String.raw`(?:(?:la|ma) )?commande ord|(?:(?:le|mon) )?colis ord|ord`,
  de: String.raw`(?:(?:die|meine) )?bestellung ord|(?:(?:das|mein) )?paket ord|ord`,
  it: String.raw`(?:lordine|il mio ordine|il pacco|ordine) ord(?: e)?|ord(?: e)?`,
  pt: String.raw`(?:(?:o|meu|o meu) )?pedido ord|(?:(?:a|minha|a minha) )?encomenda ord|ord`,
  ru: String.raw`(?:(?:мой|моя) )?(?:заказ|посылка) ord|ord`,
  hi: String.raw`(?:(?:mera|meri) )?(?:(?:order|parcel) )?ord`,
};
const REASON_EXTRA = {
  en: String.raw`still (?:hasnt|has not|havent|have not) (?:arrived|come)|(?:hasnt|has not|havent|have not) (?:arrived|come) yet|(?:came|arrived) (?:late|damaged|broken)`,
  hi: String.raw`(?:kharab|toota hua|toota) (?:aaya|aya) hai`,
};
// ── Round 21 (ruling 1): question forms ("can I get a refund", "could I have a refund", "is a refund possible") in all 8 languages,
// as complete sentences (the "?" is punctuation and is removed like the rest). A question names no amount and no part: "can I get
// a refund for half of ORD" or "for the lamp in ORD" is still no template.
const QUESTION_EXTRA = {
  en: [String.raw`is (?:a |my )?(?:full )?refund possible(?: (?:for|on) ${EN_ORDER})?`,
    String.raw`is it possible (?:to )?(?:get|have|receive) (?:a |my )?(?:full )?refund(?: (?:for|on|of) ${EN_ORDER})?`,
    String.raw`(?:can|could|may) i be refunded(?: (?:for|on) ${EN_ORDER})?`,
    String.raw`(?:i would like|id like|i want|i need) to return ${EN_ORDER} for a (?:full )?refund`],
  es: [String.raw`(?:puedo|podria|podre) (?:obtener|tener|recibir|pedir|solicitar) (?:un |el |mi )?reembolso(?: (?:completo|total))?(?:${ES_ORD})?`,
    String.raw`(?:es|seria) posible (?:obtener |tener |recibir )?(?:un |el )?reembolso(?: (?:completo|total))?(?:${ES_ORD})?`],
  fr: [String.raw`est ce quun remboursement est possible(?:${FR_ORD})?`,
    String.raw`un remboursement est il possible(?:${FR_ORD})?`,
    String.raw`est il possible (?:davoir un remboursement|dobtenir un remboursement|detre remboursee?)(?:${FR_ORD})?`],
  de: [String.raw`ist (?:eine |die )?(?:ruckerstattung|erstattung)(?: ${DE_ORD})? moglich`,
    String.raw`ist es moglich (?:eine |die )?(?:ruckerstattung|erstattung)(?: ${DE_ORD})? zu (?:bekommen|erhalten|haben)`],
  it: [String.raw`e possibile (?:avere |ricevere |ottenere )?(?:un |il )?rimborso(?: (?:completo|totale))?(?:${IT_ORD})?`],
  pt: [String.raw`e possivel (?:receber |ter |obter )?(?:um |o )?reembolso(?: (?:total|completo))?(?:${PT_ORD})?`],
  ru: [String.raw`возмож(?:ен|но) ли (?:получить )?возврат(?: денег| средств)?(?:${RU_ORD})?`,
    String.raw`можно ли (?:мне )?(?:получить|оформить|вернуть) (?:деньги|оплату|возврат)(?:${RU_ORD})?`],
  hi: [String.raw`kya (?:mujhe )?(?:ord (?:ka|ki|ke) )?(?:pura |poora )?refund (?:mil sakta hai|ho sakta hai|milega)(?: ord ka)?`],
};
const WHOLE_EXTRA = {
  en: [String.raw`(?:(?:can|could|would) you )?(?:issue|process) (?:a |my )?(?:full )?refund(?: (?:for|on) ${EN_ORDER})?`,
    String.raw`(?:i would like to|id like to|i want to|i need to) (?:request|get|claim) (?:a |my )?(?:full )?refund(?: (?:for|on) ${EN_ORDER})?`],
  es: [String.raw`(?:(?:me )?(?:pueden|puede|podrian|podria) )?(?:hacer(?:me)? |dar(?:me)? |tramitar(?:me)? |procesar(?:me)? )?(?:el |un |mi )?reembolso(?: (?:completo|total))?(?:${ES_ORD})?`,
    String.raw`(?:(?:quiero|necesito) que me |(?:me )?(?:pueden|puede|podrian|podria) )?(?:devuelvan|devuelva|devolver|devolverme|devuelvanme|devuelveme) (?:el|mi) dinero(?:${ES_ORD})?`,
    String.raw`(?:(?:quiero|necesito) que me )?(?:reembolsen|reembolse|reembolsenlo|reembolselo)(?: (?:el|mi) (?:pedido|orden|compra))?(?: ord)?`],
  fr: [String.raw`(?:est ce que )?(?:je peux|puis je|pourrais je|je pourrais) (?:etre remboursee?|avoir un remboursement|obtenir un remboursement)(?:${FR_ORD})?`,
    String.raw`(?:je (?:veux|voudrais|souhaite|souhaiterais) )?(?:recuperer|recevoir|ravoir|retrouver) mon argent(?:${FR_ORD})?`,
    String.raw`(?:de )?me rembourser(?: (?:la|ma) commande)?(?: ord)?`,
    String.raw`je (?:demande|voudrais|veux|souhaite) (?:un |le )?remboursement(?:${FR_ORD})?`],
  de: [String.raw`(?:kann|konnte|darf) ich (?:${DE_ORD} )?(?:eine |die |mein )?(?:ruckerstattung|erstattung|geld zuruck)(?: ${DE_ORD})? (?:bekommen|haben|erhalten)`,
    String.raw`(?:erstatten sie|erstatte)(?: mir)? (?:den betrag|das geld|den kaufpreis) ${DE_ORD}`,
    String.raw`(?:konnen|konnten) sie (?:mir )?(?:das geld |den betrag |die bestellung |meine bestellung )?(?:${DE_ORD} )?(?:ord )?(?:zuruckerstatten|erstatten)`,
    String.raw`(?:ich bitte )?um (?:eine )?(?:ruckerstattung|erstattung)(?: ${DE_ORD})?`],
  it: [String.raw`(?:posso|potrei) (?:avere|ricevere|ottenere) (?:il |un )?rimborso(?:${IT_ORD})?`,
    String.raw`(?:vorrei|voglio|rivoglio) (?:indietro )?i (?:miei )?soldi(?: indietro)?(?:${IT_ORD})?`,
    String.raw`(?:potete |potreste |puoi |mi )?(?:rimborsatemi|rimborsami|rimborsate|rimborsare|rimborsarmi)(?: (?:lordine|il mio ordine))?(?: ord)?`],
  pt: [String.raw`(?:posso|poderia|podia) (?:receber|ter|obter) (?:o |um )?reembolso(?: (?:total|completo))?(?:${PT_ORD})?`,
    String.raw`(?:(?:quero|gostaria de|preciso de) )?(?:o )?(?:meu )?dinheiro de volta(?:${PT_ORD})?`,
    String.raw`(?:(?:voces|voce) )?(?:podem|pode|poderiam) (?:me )?devolver o (?:meu )?dinheiro(?:${PT_ORD})?`,
    String.raw`gostaria do reembolso(?:${PT_ORD})?`,
    String.raw`(?:me )?reembolsem(?: (?:o pedido|a encomenda))?(?: ord)?`],
  ru: [String.raw`(?:можно|могу ли я|могли бы вы|можете) (?:мне )?(?:вернуть|получить) (?:деньги|оплату|возврат)(?:${RU_ORD})?`,
    String.raw`(?:(?:прошу|хочу) )?(?:верните|вернуть|верни)(?: мне)? (?:деньги|оплату)${RU_ORD}`],
  hi: [String.raw`(?:mujhe )?ord (?:ka |ki |ke )?(?:pura |poora )?refund (?:kar do|karo|kar dijiye|chahiye|kijiye)`,
    String.raw`(?:mujhe |mera )?(?:pura |poora )?refund (?:chahiye|kar do|karo|kar dijiye|kijiye)(?: ord)?`,
    String.raw`(?:mujhe )?(?:ord (?:ka|ke) )?(?:mere )?(?:paise|paisa) wapas (?:karo|kar do|chahiye|kijiye|kar dijiye)(?: ord)?`],
};
const AMOUNT_EXTRA = {
  en: [String.raw`(?:(?:can|could|would) you )?(?:issue|process) a refund of ${A} ${EN_AMT_ORDER}`,
    String.raw`(?:i would like to|id like to|i want to) request a refund of ${A} ${EN_AMT_ORDER}`],
  es: [String.raw`(?:(?:me )?(?:pueden|puede|podrian|podria) )?(?:devolver|reembolsar|devolverme|reembolsarme) ${A} (?:del|de|en|por|para) (?:(?:el|la|mi) )?(?:(?:pedido|orden|compra) )?ord`],
  fr: [String.raw`(?:de )?me rembourser ${A} (?:sur|pour|de) (?:(?:la|ma) )?(?:commande )?ord`],
  de: [String.raw`(?:konnen sie )?(?:mir )?${A} ${DE_ORD} (?:erstatten|zuruckerstatten)`],
  it: [String.raw`(?:mi |potete |potreste )?(?:rimborsatemi|rimborsami|rimborsate|rimborsare|rimborsarmi) ${A} ${IT_AMT_ORD}`],
  pt: [String.raw`(?:me )?reembolsem ${A} (?:do|da|no|na|de) (?:(?:meu|minha) )?(?:(?:pedido|encomenda|compra) )?ord`],
  ru: [], hi: [String.raw`(?:mujhe )?ord (?:ka|ke) ${A} (?:ka )?refund (?:chahiye|kar do|karo|kar dijiye)`],
};
for (const l of Object.keys(REASONS)) {
  REASONS[l] = String.raw`(?:(?:${SUBJ_ORD[l]}) )?(?:${REASONS[l]}${REASON_EXTRA[l] ? '|' + REASON_EXTRA[l] : ''})`;
  WHOLE_CORES[l].push(...(WHOLE_EXTRA[l] || []), ...(QUESTION_EXTRA[l] || []));
  AMOUNT_CORES[l].push(...(AMOUNT_EXTRA[l] || []));
}
const TEMPLATES = Object.fromEntries(Object.keys(REASONS).map(l => [l, tpl(WHOLE_CORES[l].join('|'), REASONS[l])]));
// reasons that name a part of the order ("one item was missing") explain a stated AMOUNT; they are never a whole-order reason
const AMOUNT_REASONS = {
  en: String.raw`(?:(?:because|as|since|cause) )?(?:(?:one|an|a) (?:item|part|piece) (?:was|is) missing|(?:something|part of it|part of the order) (?:was|is) missing|(?:one|an|a) (?:item|part|piece) (?:was|is|arrived|came) (?:damaged|broken)|(?:the|my|one of the) [a-z]+ (?:was|is|were|are|arrived|came) (?:faulty|broken|damaged|missing|defective|cracked))`,
  es: String.raw`(?:(?:porque|ya que) )?(?:falta(?:ba)? un (?:articulo|producto)|(?:llego|vino) un (?:articulo|producto) (?:danado|roto))`,
  fr: String.raw`(?:(?:car|parce que|parce quil) )?(?:il manqu(?:e|ait) un article|un article (?:manque|manquait|est arrive casse))`,
  de: String.raw`(?:(?:weil|da) )?(?:ein artikel (?:fehlt|fehlte|kam kaputt an))`,
  it: String.raw`(?:(?:perche|poiche) )?(?:manca(?:va)? un articolo|un articolo (?:e arrivato rotto|mancava|manca))`,
  pt: String.raw`(?:(?:porque|pois) )?(?:falt(?:ou|a|ava) um (?:item|produto)|um (?:item|produto) chegou (?:quebrado|danificado))`,
  ru: String.raw`(?:(?:потому что|так как) )?(?:не хватает (?:одного )?товара|один товар (?:сломан|не пришёл|не пришел))`,
  hi: String.raw`(?:kyunki )?(?:ek item (?:nahi aaya|kharab (?:aaya|hai)|missing (?:hai|tha)))`,
};
// "just" / "only" right before the amount restates it ("refund just $5 on ord"); it changes nothing, so the slot allows it
const ONLY = String.raw`(?:(?:just|only|solo|solamente|seulement|nur|apenas|so|только|sirf) )?`;
const AMOUNT_TEMPLATES = Object.fromEntries(Object.keys(REASONS).map(l => [l, tpl(AMOUNT_CORES[l].join('|').split(A).join(ONLY + A), `${REASONS[l]}|${AMOUNT_REASONS[l]}`)]));
// greetings, polite words and ONE closed complaint opener, removed before matching (whole tokens only)
const POLITE_RE = new RegExp(String.raw`(?<![\p{L}])(?:please|pls|plz|kindly|asap|as soon as possible|thanks|thank you|thx|hi|hello|hey|dear team|good (?:morning|afternoon|evening)|this is (?:ridiculous|unacceptable|outrageous|terrible)|por favor|gracias|hola|buenos dias|buenas tardes|esto es inaceptable|sil vous plait|s il vous plait|svp|merci|bonjour|cest inadmissible|bitte|danke|hallo|guten tag|das ist unverschamt|per favore|grazie|ciao|buongiorno|obrigad[oa]|ola|bom dia|пожалуйста|спасибо|здравствуйте|namaste|ji)(?![\p{L}])`, 'giu');
// the amount token: a sign, an ISO code or a currency word with a plain number (no thousands separator: "1.500" is never read).
// Russian, Hindi and the other languages' currency words count. A bare number is not an amount (round 9: its meaning is unclear).
const T_NUM = String.raw`\d{1,7}(?:[.,]\d{2})?(?![.,]?\d)`;
const T_CUR = String.raw`(?:dollars?|bucks|usd|eur|euros?|gbp|pounds?|cad|aud|jpy|yen|inr|rupees?|rupaye|d[óo]lares|d[óo]lar|reais|доллар(?:ов|а|ы)?|евро|рубл(?:ей|я|ь))`;
const T_MONEY = new RegExp(String.raw`(?<![\p{L}\p{N}.,])(?:([$€£¥₹₽])\s?(${T_NUM})|(${T_NUM})\s?([$€£¥₹₽])|(${T_NUM})\s?(${T_CUR})(?![\p{L}])|(usd|eur|gbp|cad|aud|inr|jpy)\s?(${T_NUM}))`, 'giu');
/**
 * The one refund template a customer turn matches, or null (round 20, fourth fix round, ruling 1). Shared by the amount and the
 * whole-order paths, the chat agent and the money gate.
 *   → { lang, kind: 'amount' | 'whole', amount (a number, or null for the whole order), money (the amount as written, or null),
 *       orderId (the order the turn names, upper case, or null) }
 * A turn over 400 characters is never read (null): it is not cut and then decided.
 */
export function matchRefundTemplate(text) {
  const raw = String(text ?? '');
  if (!raw.trim() || raw.length > 400 || mixedDigits(raw)) return null;
  let t = foldDigits(raw).toLowerCase();
  if (t.includes(A)) return null;
  const ids = [...new Set((t.match(new RegExp(ORDER_RE.source, 'gi')) || []).map(x => x.toUpperCase()))];
  if (ids.length > 1) return null;
  t = t.replace(new RegExp(ORDER_RE.source, 'gi'), ' ord ');
  const money = [...t.matchAll(T_MONEY)];
  let amount = null, written = null;
  if (money.length > 1) return null;
  if (money.length === 1) {
    const m = money[0]; written = m[0];
    amount = moneyNumber(m[2] ?? m[3] ?? m[5] ?? m[8]);
    t = t.slice(0, m.index) + ` ${A} ` + t.slice(m.index + m[0].length);
  }
  // a bare number with no sign or currency word ("refund 99 on ORD") is not an amount here: the digit stays and fails every template
  if (amount != null && !(Number.isFinite(amount) && amount > 0)) return null;
  t = t.normalize('NFD').replace(/(?<=[a-z])[̀-ͯ]+/g, '').normalize('NFC').replace(/[’‘'`´]/g, '');
  // a digit, symbol or emoji left anywhere is never part of a template (only letters, spaces and . , ! ? ; : - ¿ ¡ may be there)
  if (/\d/.test(t) || /[^\p{L}\s.,!?;:\-¿¡]/u.test(t)) return null;
  t = t.replace(/[.,!?;:\-¿¡]+/g, ' ').replace(POLITE_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const set = amount != null ? AMOUNT_TEMPLATES : TEMPLATES;
  for (const [lang, re] of Object.entries(set)) {
    if (re.test(t)) return { lang, kind: amount != null ? 'amount' : 'whole', amount: amount != null ? Math.round(amount * 100) / 100 : null, money: written, orderId: ids[0] || null };
  }
  return null;
}
// ── Round 21 (ruling 1): the order's lines, and the customer's answer to ONE clarifying question ─────────────────────────────────
const LINE_KEYS = ['items', 'lines', 'lineItems', 'line_items'];
const num = v => { if (v && typeof v === 'object') v = v.amount ?? v.value; const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(v) ? Number(v) : NaN; return Number.isFinite(n) ? n : NaN; };
const ITEM_STOP = new Set(['the', 'and', 'with', 'for', 'set', 'pack', 'of', 'new', 'size', 'one', 'pair', 'item', 'items', 'order', 'product']);
const fold = s => String(s ?? '').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
/** The words an item is known by: its name's words of 3+ letters ("Ceramic mug" → ceramic, mug). */
export function itemWords(name) { return [...new Set((fold(name).match(/\p{L}{3,}/gu) || []).filter(w => !ITEM_STOP.has(w)))]; }
/** The order's lines as [{ name, unit, qty, total, words }] (lines with no name or no clean price are left out). */
export function orderLines(order) {
  const out = [];
  for (const k of LINE_KEYS) {
    const list = order && Array.isArray(order[k]) ? order[k] : null;
    if (!list) continue;
    for (const it of list.slice(0, 100)) {
      if (!it || typeof it !== 'object') continue;
      const name = String(it.name ?? it.title ?? it.product ?? it.description ?? '').trim().slice(0, 80);
      const qty = Number.isFinite(num(it.qty ?? it.quantity)) && num(it.qty ?? it.quantity) > 0 ? num(it.qty ?? it.quantity) : 1;
      let unit = NaN;
      for (const p of ['price', 'unitPrice', 'unit_price', 'amount']) if (Number.isFinite(num(it[p]))) { unit = num(it[p]); break; }
      let total = NaN;
      for (const p of ['lineTotal', 'line_total', 'total']) if (Number.isFinite(num(it[p]))) { total = num(it[p]); break; }
      if (!Number.isFinite(unit) && Number.isFinite(total)) unit = total / qty;
      if (!Number.isFinite(total) && Number.isFinite(unit)) total = unit * qty;
      const words = itemWords(name);
      if (name && words.length && Number.isFinite(unit) && unit > 0) out.push({ name, unit: Math.round(unit * 100) / 100, qty, total: Math.round(total * 100) / 100, words });
    }
    break;
  }
  return out;
}
const wordsOf = text => new Set((fold(text).match(/\p{L}+/gu) || []).flatMap(w => [w, w.replace(/(?:es|s)$/, '')]));
/** The lines a text names (any of a line's words, singular or plural). */
export function namedLines(text, lines) {
  const ws = wordsOf(text);
  return (lines || []).filter(l => l.words.some(w => ws.has(w) || ws.has(w.replace(/(?:es|s)$/, ''))));
}
// answers to the question: the whole order, one named line, an amount, or (to a yes / no question) a plain yes
const WHOLE_ANSWER = new RegExp('^(?:' + [
  String.raw`(?:refund )?(?:the |my )?(?:whole|entire|full|complete) (?:order|thing|amount|refund|purchase)(?: ord)?`, String.raw`(?:all of it|everything|all|the lot|in full|a full refund|full refund|the order)`,
  String.raw`(?:el |mi )?(?:pedido|orden|reembolso) (?:completo|entero|total)|todo(?: el pedido)?|la orden completa`,
  String.raw`(?:toute la|la) commande(?: entiere| complete)?|tout|le remboursement (?:complet|total)|toute la commande`,
  String.raw`(?:die )?(?:ganze|gesamte|komplette|volle) (?:bestellung|erstattung|ruckerstattung)|alles`,
  String.raw`(?:l ?)?ordine (?:intero|completo)|tutto(?: l ?ordine)?|il rimborso (?:completo|totale)`,
  String.raw`(?:o |a )?(?:pedido|encomenda|reembolso) (?:inteir[oa]|complet[oa]|total)|tudo`,
  String.raw`весь заказ|(?:всё|все)|полностью|полный возврат`,
  String.raw`(?:pura|poora) (?:order|refund)|pura|poora|sab`,
].join('|') + ')$', 'u');
const LEAD_YES = /^(?:yes|yeah|yep|ok|okay|sure|si|oui|ja|sim|da|да|haan|ha|ji) /u;
const ONLY_RE = /^(?:(?:just|only|solo|solamente|seulement|nur|apenas|so|só|только|sirf) )?/u;
const ARTICLE_RE = /^(?:(?:the|my|a|one|el|la|los|las|le|les|der|die|das|den|il|lo|l|o|a|um|uma|un|une|ein|eine) )*/u;
/**
 * The customer's answer to the agent's ONE question (round 21, ruling 1), read by strict templates. `ask`: { kind: 'scope' |
 * 'confirm', orderId, options: [{ key: 'whole' | 'item' | 'confirm', amount, words? }], basisText }.
 *   → { option } (a clear choice), { change: { amount } | { whole: true } | { item } } (a different clear request: the agent asks
 *     again), or null (not a clear answer: no money moves).
 * Anything with a "?", quotes, another order, a second amount, a digit or symbol left over, or a word outside the answer forms is null.
 */
export function matchClarifyAnswer(text, ask) {
  const raw = String(text ?? '');
  if (!ask || !raw.trim() || raw.length > 200 || mixedDigits(raw) || /[?？¿؟"“”«»„]/.test(raw)) return null;
  const opts = Array.isArray(ask.options) ? ask.options : [];
  const oid = ask.orderId ? String(ask.orderId).toUpperCase() : null;
  // a yes / no question (confirm, or the whole-order question with no lines): a plain confirmation is the yes
  // only a confirm question ("Refund $30.00 on ORD? Reply yes") takes a bare yes. A scope question is a choice (the whole order, the
  // named line, or an amount): a yes meant for "the lamp" or "the shipping fee" never refunds the whole order
  const yesOpt = ask.kind === 'confirm' ? opts.find(o => o.key === 'confirm') : null;
  let t = foldDigits(raw).toLowerCase();
  if (t.includes(A)) return null;
  const ids = [...new Set((t.match(new RegExp(ORDER_RE.source, 'gi')) || []).map(x => x.toUpperCase()))];
  if (ids.some(x => x !== oid)) return null;
  t = t.replace(new RegExp(ORDER_RE.source, 'gi'), ' ');
  const money = [...t.matchAll(T_MONEY)];
  if (money.length > 1) return null;
  let amount = null;
  if (money.length === 1) { const m = money[0]; amount = moneyNumber(m[2] ?? m[3] ?? m[5] ?? m[8]); if (!(Number.isFinite(amount) && amount > 0)) return null; amount = Math.round(amount * 100) / 100; t = t.slice(0, m.index) + ` ${A} ` + t.slice(m.index + m[0].length); }
  t = t.normalize('NFD').replace(/(?<=[a-z])[̀-ͯ]+/g, '').normalize('NFC').replace(/[’‘'`´]/g, ' ');
  if (/\d/.test(t) || /[^\p{L}\s.,!;:\-¡]/u.test(t)) return null;
  t = t.replace(/[.,!;:\-¡]+/g, ' ').replace(POLITE_RE, ' ').replace(/\s+/g, ' ').trim();
  if (yesOpt && amount == null) {
    // the confirm question's yes (plainConfirmation-like: confirmation words and polite words only) is read by the money gate's
    // plainConfirmation too; here only the closed set of yes words
    if (/^(?:yes|yeah|yep|yup|ok|okay|sure|confirm|confirmed|correct|go ahead|do it|si|sí|vale|claro|oui|d accord|ja|genau|sì|certo|sim|pode|da|да|haan|ha|ji|theek hai)(?: (?:yes|ok|okay|sure|confirm|go ahead|do it))?$/u.test(t)) return { option: yesOpt };
  }
  if (amount != null) {
    const rest = t.replace(LEAD_YES, '').replace(ONLY_RE, '').replace(/^(?:refund (?:me )?)?/, '').trim();
    if (rest !== A) return null;
    const same = opts.find(o => o.amount != null && Math.abs(Number(o.amount) - amount) < 0.005 && (o.key !== 'whole' || ask.kind === 'scope'));
    if (same) return { option: same };
    // a scope question says "or tell me the amount": the customer's own amount, alone, is a choice; to a confirm question it is a change
    return ask.kind === 'scope' ? { option: { key: 'amount', amount } } : { change: { amount } };
  }
  let s = t.replace(LEAD_YES, '').trim();
  if (WHOLE_ANSWER.test(s)) { const w = opts.find(o => o.key === 'whole'); return w ? { option: w } : { change: { whole: true } }; }
  s = s.replace(ONLY_RE, '').replace(ARTICLE_RE, '').trim();
  if (!s) return null;
  const ws = s.split(' ');
  for (const o of opts.filter(x => x.key === 'item' || (x.key === 'confirm' && x.words))) {
    const known = new Set((o.words || []).flatMap(w => [w, w + 's', w + 'es']));
    if (ws.every(w => known.has(w))) return { option: o };
  }
  if (Array.isArray(ask.lines)) {
    const hit = ask.lines.filter(l => { const known = new Set(l.words.flatMap(w => [w, w + 's', w + 'es'])); return ws.every(w => known.has(w)); });
    if (hit.length === 1) return { change: { item: hit[0] } };
  }
  return null;
}
/** The whole-order template a request matches: { lang } or null (round 20, REVIEW2 ruling A; now the shared matcher). */
export function wholeOrderTemplate(text) {
  const m = matchRefundTemplate(text);
  return m && m.kind === 'whole' ? { lang: m.lang } : null;
}

const BARE = String.raw`(\d{1,6}(?:[.,]\d{1,2})?)`;
const END = String.raw`\s*(?:please|pls|then|thanks|thank you)?\s*[.!?]*\s*$`;
const IMPLICIT_CHANGE = [
  new RegExp(String.raw`(?:^|[\s,.!])(?:make|change|set|put|lower|raise|drop|bump) (?:it|that|this|the refund|the amount)(?: to| down to| up to)?\s+${BARE}${END}`, 'i'),
  new RegExp(String.raw`(?:^|[\s,.!])(?:actually|instead|rather|how about|what about|can you do|could you do|let'?s (?:do|say)|just do|only)\s+${BARE}${END}`, 'i'),
  new RegExp(String.raw`(?:^|[\s,.!])${BARE}\s+(?:instead|is fine|would be fine|is ok(?:ay)?|works|is enough|will do)${END}`, 'i'),
];
/** The amount of a short amount-change turn written with a bare number ("actually make it 150"), or null. One number only. */
export function implicitChangeAmount(text) {
  const t = String(text ?? '').trim();
  if (!t || t.length > 100 || (t.match(/\d+(?:[.,]\d+)?/g) || []).length !== 1) return null;
  for (const re of IMPLICIT_CHANGE) { const m = t.match(re); if (m) { const v = Number(m[1].replace(',', '.')); return Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null; } }
  return null;
}
/** See the module comment. `unclear`: the labels of every unclear shape in the text (round 20). */
export function customerAmounts(text) {
  const t = foldDigits(String(text ?? '').slice(0, 4000)).replace(new RegExp(ORDER_RE.source, 'gi'), ' ');
  const unclear = UNCLEAR.filter(([, re]) => re.test(t)).map(([label]) => label);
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
  // an item or a fee named next to one plain amount is the reason for that amount ("$5, one item was missing"); with no amount
  // it is a request for part of the order
  // round 27 (ruling 3): an amount change written with a bare number ("actually make it 150", "150 instead", "sorry, 90 is fine") is
  // that amount: the agent and the money gate read the same words the same way (until then the card stayed at the old amount and the
  // customer got a help-article miss)
  if (!amounts.length && !words) { const v = implicitChangeAmount(t); if (v != null) amounts.push(v); }
  const uniq = [...new Set(amounts)];
  const unclearOut = uniq.length ? unclear.filter(u => u !== PART_LABEL) : unclear;
  return { amounts: uniq, partial: PARTIAL.test(t), words, negated: NEGATION.test(stripReasons(t)), unclear: unclearOut };
}

/** Does this message take back or negate an order action? A take-back phrase, or a negation that governs a money / cancel
 *  verb (up to three words before it: "don't cancel it", "please do NOT refund", "no quiero cancelar", "ne pas annuler",
 *  "bitte nicht stornieren"). "It does not work, refund it" is not a negation of the refund. */
const ACTION_VERB = String.raw`(?:refund\w*|cancel\w*|money back|charge ?back|reembols\w*|devol\w*|cancela\w*|anula\w*|rembours\w*|annul\w*|erstatt\w*|r[üu]ckerstatt\w*|stornier\w*|rimbors\w*|annulla\w*|reembolso)`;
const NEG_WORD = String.raw`(?:don'?t|do not|doesn'?t|does not|didn'?t|did not|not|no|never|nope|stop|no quiero|ya no|pas|nicht|kein(?:e|en)?|non|n[ãa]o)`;
const NEG_GOVERNS = new RegExp(String.raw`(?<![\p{L}])${NEG_WORD}(?:\s+[\p{L}'’]+){0,3}?\s+${ACTION_VERB}(?![\p{L}])`, 'iu');
const TAKE_BACK = /(?<![\p{L}])(?:never ?mind|forget (?:it|that|about it)|changed my mind|actually,? no|no,? (?:wait|thanks|thank you)|olv[ií]dalo|mejor no|laissez tomber|vergiss es|doch nicht|lascia (?:stare|perdere)|deixa pra l[áa])(?![\p{L}])/iu;
export function negatesAction(text) {
  const t = stripReasons(String(text ?? '').slice(0, 4000));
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
