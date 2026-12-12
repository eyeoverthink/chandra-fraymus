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

const CUR_WORD = String.raw`(?:dollars?|bucks|euros?|pounds?|quid|usd|eur|gbp|cad|aud|nzd|chf|kwd|yen|jpy|dólares|dolares|dolar|dólar|pesos?|libras?|francs?|francos?|reais|real|dollari|sterline|sterlina|euro|kronor|kroner|złotych|zloty|rupees?|yuan|rmb|cny|inr|mxn|riyals?|dinars?|dirhams?|shekels?|baht|lira|rubles?)`;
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
export function stripReasons(text) { return String(text ?? '').replace(/[’]/g, "'").replace(REASON_RE, ' '); }

// Currencies a customer can name (signs, ISO codes, words). Each family lists the order currencies it can mean ("$" and
// "dollars" are any dollar; "¥" is yen or yuan). The order's currency is the truth: a family that cannot mean it holds.
const CUR_FAMILIES = [
  ['USD', ['USD'], /(?<![\p{L}])(?:usd|us\$|us dollars?)(?![\p{L}])/iu],
  ['dollars', ['USD', 'CAD', 'AUD', 'NZD', 'SGD', 'HKD'], /(?<![\p{L}$])\$|(?<![\p{L}])(?:dollars?|bucks|d[óo]lar(?:es)?|dollari)(?![\p{L}])/iu],
  ['CAD', ['CAD'], /(?<![\p{L}])(?:cad|c\$)(?![\p{L}])/iu],
  ['AUD', ['AUD'], /(?<![\p{L}])(?:aud|a\$)(?![\p{L}])/iu],
  ['NZD', ['NZD'], /(?<![\p{L}])nzd(?![\p{L}])/iu],
  ['EUR', ['EUR'], /€|(?<![\p{L}])(?:eur|euros?)(?![\p{L}])/iu],
  ['GBP', ['GBP'], /£|(?<![\p{L}])(?:gbp|pounds?|quid|libras?|sterlin[ag]|sterline)(?![\p{L}])/iu],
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
  ['a per-item or repeated amount', /(?<![\p{L}])(?:per\s+(?!(?:your|the|our|my|policy|cent|week|month)(?![\p{L}]))\p{L}+|each|apiece|a piece|twice|thrice|two times|three times|\d+\s?times|double(?!-?\s?check)|x\s?\d|\d\s?x)(?![\p{L}])/iu],
  ['an amount or count written in words', NUMBER_WORD_ANY],
  ['a fraction of the order', FRACTION_ANY],
  ['an amount in cents', /(?<![\p{L}])(?:cents?|centavos?|c[ée]ntimos?|centimes?|centesimi|pennies|penny|paise|kopeks?|kopecks?)(?![\p{L}])|¢/iu],
  ['a thousands separator that could be a decimal point', /\d[.,]\d{3}(?!\d)/u],
];
// ── Round 20 blind review, ruling 1 (structural): the WHOLE-ORDER ALLOW-LIST ──────────────────────────────────────────────
// A request with no amount runs as the whole order ONLY when every word of it is on this list: refund verbs, whole-order phrases,
// reason phrases, polite and filler words (in the reply languages, Hindi and Russian). Any other content word (an item, a fee, a
// fraction, "the remainder", a number word) is left over and makes the request unclear: a person decides.
const WHOLE_PARTS = [
  // refund verbs and phrases
  String.raw`get (?:my |our )?money back|(?:my |our |the )?money back|pay (?:me |us )?back|charge ?back|refund\p{L}*|reimburs\p{L}*|reembols\p{L}*|devu[eé]lv\p{L}*(?: (?:mi|el) dinero)?|devolver (?:el|mi) dinero|devoluci[oó]n(?: del dinero)?|rembours\p{L}*|r[üu]ckerstatt\p{L}*|erstatt\p{L}*|geld zur[üu]ck|rimbors\p{L}*|devolu[cç][aã]o(?: do dinheiro)?|paise? wapas(?: karo| kar do| chahiye)?|верн\p{L}* (?:мне |нам )?деньги|возврат\p{L}*`,
  // the whole order
  String.raw`(?:my |the |our )?(?:last|latest|previous|most recent|recent|other) (?:order|purchase)|(?:a |the )?(?:full|complete|total|whole|entire) (?:refund|order|purchase|amount|payment)|in full|everything|all of it|it all|the (?:whole|entire|full) thing|todo el pedido|el pedido (?:entero|completo)|completo|total|toute la commande|la commande (?:enti[èe]re|compl[èe]te)|int[ée]gral(?:e|ement)?|complet|die ganze bestellung|die gesamte bestellung|ganze|gesamte|vollst[äa]ndig\p{L}*|komplett|l'ordine (?:intero|completo)|completa|inteir[oa]|poora|pura|полн\p{L}*|весь заказ|целиком`,
  // reasons
  String.raw`(?:(?:it|they|this|the (?:item|items|order|package|parcel|box|product|delivery|shipment)|my (?:item|items|order|package|parcel|delivery))\s+)?(?:(?:has|have|had|was|were|is|are|came|arrived|got here)\s+)*(?:damaged|broken|defective|faulty|cracked|smashed|crushed|torn|ripped|late|too late|delayed|lost|stolen|the wrong (?:item|size|colou?r|product|one)|wrong (?:item|size|colou?r|product|one)|wrong|incorrect|not as described|not what i ordered|in (?:bad|poor) condition)`,
  String.raw`(?:nunca )?lleg[oó](?: (?:da[ñn]ado|roto|tarde))?|da[ñn]ad[oa]|rot[oa]|defectuos[oa]|tarde|equivocad[oa]|(?:jamais )?arriv[ée]e?s?(?: (?:endommag[ée]e?s?|cass[ée]e?s?|en retard))?|endommag[ée]e?s?|cass[ée]e?s?|en retard|d[ée]fectueu(?:x|se)|(?:nie )?angekommen|kam besch[äa]digt an|besch[äa]digt|kaputt|defekt|zu sp[äa]t|versp[äa]tet|falsch\p{L}*|mai arrivat[oa]|danneggiat[oa]|rott[oa]|in ritardo|sbagliat[oa]|nunca chegou|danificad[oa]|quebrad[oa]|atrasad[oa]|errad[oa]|nahi aaya|kharab|toota|tuta|galat|сломан\p{L}*|поврежд\p{L}*|бракован\p{L}*|не (?:пришел|пришёл|пришла|пришло|доставлен\p{L}*)`,
];
const WHOLE_PHRASES = new RegExp('(?<![\\p{L}])(?:' + WHOLE_PARTS.map(x => '(?:' + x + ')').join('|') + ')(?![\\p{L}])', 'giu');
const WHOLE_FILLER = new Set((
  "please pls plz kindly thanks thank thx ty hi hello hey dear team support sir madam ok okay so and also just now asap soon today urgently "
  + "can could would will you i im i'm i'd id i've ive like want wanted need needs get got give issue process request requesting requested "
  + "a an the my me mine our we us your for on of to with in at from about it its it's this that these those order orders purchase number because since as "
  + "was were is are be been am has have had do did does there here what which who but or if then"
  + " hola por favor gracias quiero quisiera necesito me mi mis del de el la los las un una pedido orden para puede pueden podria solicitar solicito que es esta este y "
  + " bonjour merci svp s'il s il vous plait je j'aimerais voudrais veux voulez le les du des d' ma mon mes commande pour pouvez pourriez est et une "
  + " hallo bitte danke ich möchte moechte meine mein meiner die der das von für fuer sie bestellung können koennen ist und eine einen "
  + " ciao grazie per vorrei voglio il mio ordine potete è e "
  + " olá ola obrigado obrigada quero gostaria meu minha encomenda podem é "
  + " namaste ji mera meri mujhe ka ki ko kar karo karna dijiye hai hain chahiye "
  + " здравствуйте пожалуйста спасибо мне мой мою моего заказ заказа за по на и я хочу прошу"
  // feelings are not a part of the order (an angry customer still asks for the whole order)
  + " ridiculous unacceptable terrible awful horrible worst scam furious angry upset disappointed frustrated annoyed seriously really very totally absolutely again"
  + " inaceptable ridículo ridiculo terrible inadmissible scandaleux unverschämt unverschaemt inaceitável inaccettabile ridicolo"
).split(/\s+/).filter(Boolean));
const noAccent = w => w.normalize('NFD').replace(/[̀-ͯ]/g, '');
const FILLER_PLAIN = new Set([...WHOLE_FILLER].map(noAccent));
/** The words of a request that are NOT on the whole-order allow-list ([] = a plain whole-order request). */
export function wholeOrderLeftover(text) {
  let t = foldDigits(String(text ?? '').slice(0, 4000)).toLowerCase().replace(/[’‘`´]/g, "'").replace(new RegExp(ORDER_RE.source, 'gi'), ' ').replace(/#\s?\d+/g, ' ');
  // with a reason given ("the parcel never showed up", "my package arrived damaged"), the thing the reason is about is not a part
  const stripped = stripReasons(t);
  const reasoned = stripped !== t.replace(/[’]/g, "'") || new RegExp(WHOLE_PARTS[2] + '|' + WHOLE_PARTS[3], 'iu').test(t);
  t = stripped.replace(WHOLE_PHRASES, ' ');
  if (reasoned) t = t.replace(/(?<![\p{L}])(?:(?:the|my|this|our|it|its|el|la|mi|le|ma|mon|die|der|mein|meine|il|mio|o|meu|a|minha)\s+)?(?:item|items|package|parcel|box|product|delivery|shipment|stuff|thing|things|paquete|producto|art[ií]culo|colis|produit|article|paket|lieferung|artikel|pacco|prodotto|pacote|produto|parcel|saman|посылка|товар)(?![\p{L}])/giu, ' ');
  const words = t.split(/[^\p{L}\p{N}']+/u).map(w => w.replace(/^'+|'+$/g, '')).filter(Boolean);
  return words.filter(w => !WHOLE_FILLER.has(w) && !FILLER_PLAIN.has(noAccent(w)));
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
