// Round 23 (2026-12-12): town names in more than one language, and the names people still type for them.
//
// The R23 audit searched the Bangladesh and Egypt finders for ঢাকা, চট্টগ্রাম, القاهرة and الإسكندرية and found nothing,
// on the bn and ar pages too; "chittagong" (the old spelling of Chattogram) found nothing either. A clinic or hotel now
// takes its city (and district) once per site language plus other names (brief: city: { bn: 'ঢাকা', en: 'Dhaka' },
// aliases: ['Dacca']; the Site CMS editor has the same fields). On top of what the owner gives, the finder also matches
// the well-known names below: each row lists names of one town (native script, English and other exonyms, old names).
// A row is only a search aid: the page always shows the name the owner gave, never one from this table.
//
// Matching is on searchNorm (digits.js): case, accents and other combining marks, and digits are folded, so "Ìbàdàn",
// "ibadan" and "IBADAN" are one name. Keep a row to names that mean only that town (no "Alessandria" for Alexandria).
import { searchNorm } from './digits.js';

const ROWS = [
  // Bangladesh
  ['Dhaka', 'ঢাকা', 'Dacca'], ['Chattogram', 'চট্টগ্রাম', 'Chittagong'], ['Sylhet', 'সিলেট'], ['Khulna', 'খুলনা'], ['Rajshahi', 'রাজশাহী'],
  // Egypt and the Levant
  ['Cairo', 'القاهرة', 'Kairo', 'Le Caire', 'El Cairo'], ['Giza', 'الجيزة', 'Gizeh'], ['Alexandria', 'الإسكندرية', 'Alexandrie', 'Alejandría'],
  ['Luxor', 'الأقصر'], ['Aswan', 'أسوان', 'Assuan'], ['Beirut', 'بيروت', 'Beyrouth'], ['Amman', 'عمّان'],
  ['Jerusalem', 'ירושלים', 'القدس', 'Jérusalem'], ['Tel Aviv', 'תל אביב', 'تل أبيب'],
  // Iran
  ['Tehran', 'تهران', 'Teheran', 'Téhéran'], ['Isfahan', 'اصفهان', 'Esfahan'],
  // South Asia
  ['Mumbai', 'मुंबई', 'Bombay'], ['Kolkata', 'কলকাতা', 'कोलकाता', 'Calcutta'], ['Chennai', 'சென்னை', 'Madras'], ['Bengaluru', 'ಬೆಂಗಳೂರು', 'Bangalore'],
  ['Delhi', 'दिल्ली'], ['Colombo', 'කොළඹ', 'கொழும்பு'], ['Kandy', 'මහනුවර'],
  // Caucasus and Eastern Europe
  ['Yerevan', 'Երևան', 'Ереван', 'Erevan', 'Eriwan'], ['Gyumri', 'Գյումրի', 'Гюмри', 'Leninakan'], ['Dilijan', 'Դիլիջան', 'Дилижан'], ['Goris', 'Գորիս', 'Горис'],
  ['Tbilisi', 'თბილისი', 'Тбилиси', 'Tiflis'], ['Moscow', 'Москва', 'Moskva', 'Moskau', 'Moscou'], ['Saint Petersburg', 'Санкт-Петербург', 'St Petersburg', 'Leningrad'],
  ['Kyiv', 'Київ', 'Киев', 'Kiev'], ['Lviv', 'Львів', 'Lwów', 'Lemberg'], ['Warsaw', 'Warszawa', 'Varsovie'], ['Prague', 'Praha', 'Prag'],
  // East and South-East Asia
  ['Beijing', '北京', 'Peking'], ['Tokyo', '東京', '东京'], ['Seoul', '서울'], ['Bangkok', 'กรุงเทพมหานคร', 'กรุงเทพฯ'], ['Yangon', 'ရန်ကုန်', 'Rangoon'],
  ['Ho Chi Minh City', 'Thành phố Hồ Chí Minh', 'Saigon', 'Sài Gòn'], ['Hanoi', 'Hà Nội'],
  // Greece, the Balkans, the Adriatic
  ['Athens', 'Αθήνα', 'Athènes', 'Atene'], ['Thessaloniki', 'Θεσσαλονίκη', 'Salonica'], ['Split', 'Spalato'], ['Rovinj', 'Rovigno'], ['Rijeka', 'Fiume'],
  ['Tirana', 'Tiranë'], ['Durrës', 'Durazzo'], ['Belgrade', 'Beograd', 'Београд'],
  // Western Europe
  ['The Hague', 'Den Haag', "'s-Gravenhage"], ['Munich', 'München', 'Monaco di Baviera'], ['Cologne', 'Köln'], ['Vienna', 'Wien', 'Vienne'], ['Lisbon', 'Lisboa', 'Lisbonne'],
  ['Florence', 'Firenze'], ['Venice', 'Venezia', 'Venise'], ['Rome', 'Roma'], ['Milan', 'Milano'], ['Naples', 'Napoli'], ['Turin', 'Torino'], ['Geneva', 'Genève', 'Genf', 'Ginevra'],
  ['Brussels', 'Bruxelles', 'Brussel'], ['Antwerp', 'Antwerpen', 'Anvers'], ['Copenhagen', 'København'], ['Gothenburg', 'Göteborg'],
  // West Africa (Yoruba names)
  ['Lagos', 'Èkó'],
];

const INDEX = new Map();
for (const row of ROWS) for (const n of row) { const k = searchNorm(n); if (k) INDEX.set(k, row); }

/** Other names of the town called by any of `names` (from the table), excluding the given names themselves. */
export function knownTownNames(names) {
  const given = new Set(names.map(searchNorm).filter(Boolean));
  const out = new Set();
  for (const k of given) for (const n of INDEX.get(k) || []) if (!given.has(searchNorm(n))) out.add(n);
  return [...out];
}

export const PLACE_KEY = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
export const PLACE_NAME_MAX = 80, ALIASES_MAX = 20;

/**
 * Problems with a city or district as a brief or the CMS gives it: a name, or { <language>: name }. Returns a list of
 * short reasons (empty when fine).
 */
export function placeNameProblems(v, { required = false } = {}) {
  if (v == null || v === '') return required ? ['missing'] : [];
  if (typeof v === 'string') return v.trim().length > PLACE_NAME_MAX ? ['tooLong'] : !v.trim() && required ? ['missing'] : [];
  if (typeof v !== 'object' || Array.isArray(v)) return ['type'];
  const e = Object.entries(v);
  if (!e.length) return ['empty'];
  const out = [];
  for (const [k, x] of e) {
    if (!PLACE_KEY.test(k)) out.push('key');
    else if (typeof x !== 'string') out.push('type');
    else if (!x.trim()) out.push('empty');
    else if (x.trim().length > PLACE_NAME_MAX) out.push('tooLong');
  }
  return [...new Set(out)];
}

/** Problems with other names (aliases): a list of up to ALIASES_MAX names. */
export function aliasProblems(v) {
  if (v == null) return [];
  if (!Array.isArray(v)) return ['aliasType'];
  if (v.length > ALIASES_MAX) return ['aliasCount'];
  const out = [];
  for (const x of v) {
    if (typeof x !== 'string') out.push('aliasType');
    else if (x.trim().length > PLACE_NAME_MAX) out.push('aliasLong');
  }
  return [...new Set(out)];
}

/**
 * A city or district per site language: { text, names, extra }. text is the name in the default language (for
 * sentences the starter writes), names is { <code>: name } for every site code when the names differ (else null), and
 * extra lists names given for languages the site does not have (kept as other names, searchable).
 */
export function placeNames(v, codes, def) {
  if (v == null || typeof v === 'string') return { text: typeof v === 'string' ? v.trim() : v, names: null, extra: [] };
  const given = Object.fromEntries(Object.entries(v).map(([k, x]) => [k.toLowerCase(), String(x).trim()]));
  const base = l => String(l).toLowerCase().split('-')[0];
  const pick = l => given[String(l).toLowerCase()] ?? given[base(l)];
  const text = pick(def) ?? codes.map(pick).find(Boolean) ?? Object.values(given)[0];
  const names = Object.fromEntries(codes.map(l => [l, pick(l) || text]));
  const used = new Set(codes.flatMap(l => [String(l).toLowerCase(), base(l)]));
  const extra = Object.entries(given).filter(([k]) => !used.has(k) && !used.has(base(k))).map(([, x]) => x);
  return { text, names: new Set(Object.values(names)).size > 1 ? names : null, extra };
}

/** Every name a place value holds (a string, or { <code>: name }). */
export const namesOf = v => (v == null ? [] : typeof v === 'string' ? [v] : typeof v === 'object' ? Object.values(v).map(x => (typeof x === 'string' ? x : x && typeof x.text === 'string' ? x.text : '')).filter(Boolean) : []);
