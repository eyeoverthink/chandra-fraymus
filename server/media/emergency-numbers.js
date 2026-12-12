// Emergency telephone numbers by country (round 7, 2026-12-08), for the clinic starter's "If this is an emergency,
// call …" lines (footer and appointment form). The R7 audit found "call 911" on every page of a Lisbon and a Berlin
// clinic site: 911 was hard-coded. The number now comes from each clinic's country; a group spanning countries names
// each country's number; a country not listed here gets "your local emergency number". Whatever the starter writes,
// the line is marked as a sample fact (placeholder), so publishing waits until a person has confirmed it for the
// business, exactly like opening hours. A brief that gives emergencyNumber itself is taken as given.
//
// Each entry lists the number(s) a patient should call for a medical emergency (ambulance), most specific first, then
// the general number where both reach an ambulance. Police-only numbers are not listed.
//
// SOURCES (compiled by hand on 2026-12-08 from what these regulators and services publish; written from those
// publications as known to the author, not re-fetched online for this table, and no dataset copied):
//   - EU / EEA: 112 is the single European emergency number in every member state (Directive (EU) 2018/1972, art. 109;
//     European Commission "112" pages). National medical numbers that remain standard alongside it: FR 15 (SAMU),
//     IT 118, ES 112 (061 regional, not listed), AT 144, BE 112, GR 166, PL 999, CZ 155, HU 104, RO 112, NO 113 (EEA).
//   - CH: 144 ambulance (Swiss Interassociation for Rescue), 112 also routes.
//   - GB: 999, and 112 also works (Ofcom). IE: 112 and 999 (ComReg).
//   - US, CA: 911 (FCC; CRTC). MX: 911 (national since 2017).
//   - JP: 119 fire and ambulance (Fire and Disaster Management Agency); 110 is police only (not listed).
//   - KR: 119. CN: 120 ambulance. HK: 999. TW: 119. SG: 995 ambulance (SCDF).
//   - AU: 000; 112 also works from mobiles (Triple Zero Australia). NZ: 111 (NZ Police / Hato Hone St John).
//   - KE: 999 and 112 (Communications Authority of Kenya). TZ: 112 (Tanzania national emergency number, 2021 roll-out).
//   - ZA: 10177 ambulance; 112 from mobiles. NG: 112. GH: 112 (national emergency number, 2018).
//   - MA: 15 (Protection civile: ambulance and fire); 112 from mobiles. TN: 190 SAMU. EG: 123 ambulance.
//   - AE: 998 ambulance. SA: 997 ambulance. IL: 101 (Magen David Adom). TR: 112 (single number since 2021).
//   - IN: 112 (national), 108 ambulance in most states. BR: 192 SAMU. AR: 107 ambulance. CL: 131. CO: 123. PE: 106 SAMU.
//   - Round 10 (A7, 2026-12-09), added for the languages the clinic triage now reads: RU 103 ambulance (112 from mobiles),
//     UA 103 (112), BY 103, KZ 103 (112), TH 1669 (National Institute for Emergency Medicine), VN 115, ID 119 (112 also routes),
//     MY 999 (112 from mobiles), PH 911 (national), PK 1122 (Rescue 1122, where operating), BD 999, LK 1990 (Suwa Seriya),
//     NP 102, IR 115, IQ 122, JO 193, LB 140 (Red Cross), QA 999, KW 112, DZ 14, UG 999 (112), ET 907, EC 911, VE 171, UY 911,
//     CR 911, PA 911, DO 911, GT 128, BO 118, GE 112, AM 103, AL 127, RS 194, BA 124, ME 124, MK 194.
// UNCERTAIN (read again before a client launch in these countries): TZ (112 roll-out still incomplete in rural
// regions; 114/115 also published), EG, TN, CO, and the round-10 additions PK, IQ, DZ, ET, VE, BO, GT, AL, BA, ME, MK
// (regional or recently changed services). They are still only samples: each line is confirmed by a person.
import { pickLocale } from './site-ui-strings.js';

/** country (ISO 3166-1 alpha-2) → numbers for a medical emergency, most specific first. */
export const EMERGENCY_NUMBERS = {
  // European Union / EEA (112 everywhere; national ambulance number first where it is the standard one)
  AT: ['144', '112'], BE: ['112'], BG: ['112'], HR: ['112'], CY: ['112'], CZ: ['155', '112'], DK: ['112'], EE: ['112'],
  FI: ['112'], FR: ['15', '112'], DE: ['112'], GR: ['166', '112'], HU: ['104', '112'], IE: ['112', '999'], IT: ['118', '112'],
  LV: ['112'], LT: ['112'], LU: ['112'], MT: ['112'], NL: ['112'], PL: ['999', '112'], PT: ['112'], RO: ['112'],
  SK: ['155', '112'], SI: ['112'], ES: ['112'], SE: ['112'], IS: ['112'], LI: ['144', '112'], NO: ['113', '112'],
  CH: ['144', '112'], GB: ['999', '112'], UK: ['999', '112'], TR: ['112'],
  // the Americas
  US: ['911'], CA: ['911'], MX: ['911'], BR: ['192'], AR: ['107'], CL: ['131'], CO: ['123'], PE: ['106'],
  // Asia and Oceania
  JP: ['119'], KR: ['119'], CN: ['120'], HK: ['999'], TW: ['119'], SG: ['995'], IN: ['112', '108'], AU: ['000', '112'], NZ: ['111'],
  // Africa and the Middle East
  KE: ['999', '112'], TZ: ['112'], ZA: ['10177', '112'], NG: ['112'], GH: ['112'], MA: ['15', '112'], TN: ['190'], EG: ['123'],
  AE: ['998'], SA: ['997'], IL: ['101'],
  // round 10 (A7): Eastern Europe, Central / South / South-East Asia, the Middle East, Latin America, the Balkans
  RU: ['103', '112'], UA: ['103', '112'], BY: ['103'], KZ: ['103', '112'], GE: ['112'], AM: ['103'], AL: ['127'], RS: ['194', '112'], BA: ['124'], ME: ['124', '112'], MK: ['194', '112'],
  TH: ['1669'], VN: ['115'], ID: ['119', '112'], MY: ['999', '112'], PH: ['911'], PK: ['1122'], BD: ['999'], LK: ['1990'], NP: ['102'],
  IR: ['115'], IQ: ['122'], JO: ['193'], LB: ['140'], QA: ['999'], KW: ['112'], DZ: ['14'], UG: ['999', '112'], ET: ['907'],
  EC: ['911'], VE: ['171'], UY: ['911'], CR: ['911'], PA: ['911'], DO: ['911'], GT: ['128'], BO: ['118'],
  // round 21: Mongolia, 103 ambulance (101 fire, 102 police); UNCERTAIN, read again before a client launch there
  MN: ['103'],
};

// Round 20 review: numbers a brief may give that the starter does not print. ZA 10111 is the national emergency (SAPS)
// line, which also dispatches help; the starter keeps printing the ambulance numbers 10177 and 112.
export const ALSO_ACCEPTED = { ZA: ['10111'] };
// Round 20 review: international calling codes (ITU-T E.164) for every country in the table, so "+27 10111" is read as
// 10111 dialled in South Africa and "+44 999" on a South African site is refused (another country's code).
export const DIAL_CODES = {
  AT: '43', BE: '32', BG: '359', HR: '385', CY: '357', CZ: '420', DK: '45', EE: '372', FI: '358', FR: '33', DE: '49', GR: '30', HU: '36', IE: '353', IT: '39',
  LV: '371', LT: '370', LU: '352', MT: '356', NL: '31', PL: '48', PT: '351', RO: '40', SK: '421', SI: '386', ES: '34', SE: '46', IS: '354', LI: '423', NO: '47',
  CH: '41', GB: '44', UK: '44', TR: '90', US: '1', CA: '1', MX: '52', BR: '55', AR: '54', CL: '56', CO: '57', PE: '51', JP: '81', KR: '82', CN: '86', HK: '852',
  TW: '886', SG: '65', IN: '91', AU: '61', NZ: '64', KE: '254', TZ: '255', ZA: '27', NG: '234', GH: '233', MA: '212', TN: '216', EG: '20', AE: '971', SA: '966',
  IL: '972', RU: '7', UA: '380', BY: '375', KZ: '7', GE: '995', AM: '374', AL: '355', RS: '381', BA: '387', ME: '382', MK: '389', TH: '66', VN: '84', ID: '62',
  MY: '60', PH: '63', PK: '92', BD: '880', LK: '94', NP: '977', IR: '98', IQ: '964', JO: '962', LB: '961', QA: '974', KW: '965', DZ: '213', UG: '256', ET: '251',
  EC: '593', VE: '58', UY: '598', CR: '506', PA: '507', DO: '1', GT: '502', BO: '591', MN: '976',
};

// Round 21 review: how sure the table is, as data (it was only the UNCERTAIN note in the header). Every entry is
// 'confirmed' except these, whose source could not be confirmed (regional, recently changed, or a roll-out still under
// way). A site whose emergency number comes from one of them cannot publish until the owner confirms it in the CMS.
export const UNCERTAIN_EMERGENCY = new Set(['TZ', 'EG', 'TN', 'CO', 'PK', 'IQ', 'DZ', 'ET', 'VE', 'BO', 'GT', 'AL', 'BA', 'ME', 'MK', 'MN']);
/** 'confirmed' | 'uncertain' for a country in the table, null for one it does not know. */
export function emergencyConfidence(country) {
  const c = String(country || '').toUpperCase().trim();
  if (!EMERGENCY_NUMBERS[c]) return null;
  return UNCERTAIN_EMERGENCY.has(c) ? 'uncertain' : 'confirmed';
}

/** The numbers for one country, or null when the table does not know it. */
export function emergencyNumbersFor(country) {
  const c = String(country || '').toUpperCase().trim();
  return EMERGENCY_NUMBERS[c] || null;
}

const UNKNOWN = {
  en: 'your local emergency number', fr: 'le numéro d’urgence local', es: 'el número de emergencias local', de: 'die örtliche Notrufnummer',
  pt: 'o número de emergência local', it: 'il numero di emergenza locale', nl: 'het lokale alarmnummer', ja: '地域の緊急通報番号', sw: 'nambari ya dharura ya eneo lako', tr: 'yerel acil durum numarasını',
  // round 9
  zh: '当地的急救电话', 'zh-Hant': '當地的緊急電話', ms: 'nombor kecemasan tempatan', id: 'nomor darurat setempat', is: 'neyðarnúmerið á þínu svæði', ko: '지역 응급 번호', ar: 'رقم الطوارئ المحلي', el: 'τον τοπικό αριθμό έκτακτης ανάγκης', da: 'det lokale alarmnummer', af: 'die plaaslike noodnommer', ht: 'nimewo ijans lokal la', vi: 'số khẩn cấp tại địa phương',
};
// round 20 (written by the builder; native review recommended)
Object.assign(UNKNOWN, { he: 'מספר החירום המקומי', ta: 'உள்ளூர் அவசர எண்', zu: 'inombolo yezimo eziphuthumayo yendawo yakini', af: 'jou plaaslike noodnommer' });
const regionName = (code, lang) => { try { return new Intl.DisplayNames([lang], { type: 'region' }).of(String(code).toUpperCase()) || code; } catch { return code; } };
const orList = (items, lang) => { try { return new Intl.ListFormat(lang, { style: 'long', type: 'disjunction' }).format(items); } catch { return items.join(' / '); } };

/**
 * The emergency number(s) to print for these countries, in one locale: "112", "15 or 112", "112 (Germany); 999 or 112
 * (United Kingdom)", or the locale's "your local emergency number" when a country is unknown. given (the brief's own
 * emergencyNumber) wins. Returns { text, known } (known: every country was in the table, or the brief gave it).
 */
export function emergencyText(countries, lang = 'en', { given = null } = {}) {
  if (given) return { text: String(given), known: true };
  const cs = [...new Set((countries || []).map(c => String(c || '').toUpperCase().trim()).filter(Boolean))];
  const nums = cs.map(c => [c, emergencyNumbersFor(c)]);
  if (!cs.length || nums.some(([, n]) => !n)) return { text: pickLocale(UNKNOWN, lang) || UNKNOWN.en, known: false };
  const same = nums.every(([, n]) => n.join() === nums[0][1].join());
  if (same) return { text: orList(nums[0][1], lang), known: true };
  return { text: nums.map(([c, n]) => `${orList(n, lang)} (${regionName(c, lang)})`).join('; '), known: true };
}

// ── round 18 review: a country as written in a brief or the CMS → ISO 3166-1 alpha-2 ─────────────────────────────────
// The emergency check used to compare only exact ISO-2 codes, so "Philippines" or "PHL" skipped it (117 published).
// Alpha-3 codes for every country in the table, written by hand; names in English and in the languages the site builder
// writes (Intl.DisplayNames), accent- and case-folded; plus common English aliases.
const ALPHA3 = { AUT: 'AT', BEL: 'BE', BGR: 'BG', HRV: 'HR', CYP: 'CY', CZE: 'CZ', DNK: 'DK', EST: 'EE', FIN: 'FI', FRA: 'FR', DEU: 'DE', GRC: 'GR', HUN: 'HU', IRL: 'IE', ITA: 'IT', LVA: 'LV', LTU: 'LT', LUX: 'LU', MLT: 'MT', NLD: 'NL', POL: 'PL', PRT: 'PT', ROU: 'RO', SVK: 'SK', SVN: 'SI', ESP: 'ES', SWE: 'SE', ISL: 'IS', LIE: 'LI', NOR: 'NO', CHE: 'CH', GBR: 'GB', TUR: 'TR', USA: 'US', CAN: 'CA', MEX: 'MX', BRA: 'BR', ARG: 'AR', CHL: 'CL', COL: 'CO', PER: 'PE', JPN: 'JP', KOR: 'KR', CHN: 'CN', HKG: 'HK', TWN: 'TW', SGP: 'SG', IND: 'IN', AUS: 'AU', NZL: 'NZ', KEN: 'KE', TZA: 'TZ', ZAF: 'ZA', NGA: 'NG', GHA: 'GH', MAR: 'MA', TUN: 'TN', EGY: 'EG', ARE: 'AE', SAU: 'SA', ISR: 'IL', RUS: 'RU', UKR: 'UA', BLR: 'BY', KAZ: 'KZ', GEO: 'GE', ARM: 'AM', ALB: 'AL', SRB: 'RS', BIH: 'BA', MNE: 'ME', MKD: 'MK', THA: 'TH', VNM: 'VN', IDN: 'ID', MYS: 'MY', PHL: 'PH', PAK: 'PK', BGD: 'BD', LKA: 'LK', NPL: 'NP', IRN: 'IR', IRQ: 'IQ', JOR: 'JO', LBN: 'LB', QAT: 'QA', KWT: 'KW', DZA: 'DZ', UGA: 'UG', ETH: 'ET', ECU: 'EC', VEN: 'VE', URY: 'UY', CRI: 'CR', PAN: 'PA', DOM: 'DO', GTM: 'GT', BOL: 'BO' };
const ALIASES = { uk: 'GB', 'great britain': 'GB', britain: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', 'northern ireland': 'GB', usa: 'US', 'u.s.': 'US', 'u.s.a.': 'US', america: 'US', 'united states of america': 'US', holland: 'NL', turkey: 'TR', turkiye: 'TR', korea: 'KR', 'south korea': 'KR', 'republic of korea': 'KR', czechia: 'CZ', 'czech republic': 'CZ', 'hong kong': 'HK', uae: 'AE', emirates: 'AE', russia: 'RU', vietnam: 'VN', 'viet nam': 'VN', persia: 'IR', macedonia: 'MK', 'north macedonia': 'MK', bosnia: 'BA', 'bosnia and herzegovina': 'BA',
  // round 21: the country's own name as people write it in an address, where Intl gives only the short form
  'монгол улс': 'MN', 'mongol uls': 'MN', 'ityoophiyaa': 'ET', 'itoophiyaa': 'ET', 'ityopya': 'ET', 'ityopʼya': 'ET', 'hayastan': 'AM', 'հայաստանի հանրապետություն': 'AM', 'ኢትዮጵያ ፌዴራላዊ ዲሞክራሲያዊ ሪፐብሊክ': 'ET' };
// round 21: om (Afaan Oromo) and mn (Mongolian) added; am and hy were there. R21: "Монгол Улс", "Ityoophiyaa" and
// "Монгол" did not resolve, because names were read only for countries in the emergency table and not in om or mn.
const NAME_LOCALES = ['om', 'mn', 'en', 'fr', 'es', 'de', 'it', 'pt', 'nl', 'da', 'sv', 'nb', 'fi', 'is', 'pl', 'cs', 'sk', 'hu', 'ro', 'bg', 'hr', 'sr', 'sl', 'el', 'tr', 'ru', 'uk', 'be', 'kk', 'ka', 'hy', 'sq', 'mk', 'ar', 'he', 'fa', 'ur', 'hi', 'bn', 'ne', 'si', 'th', 'vi', 'id', 'ms', 'fil', 'ja', 'ko', 'zh', 'zh-Hant', 'sw', 'am', 'af', 'zu', 'et', 'lv', 'lt', 'mt', 'ga'];
const foldName = s => String(s ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’'`]/g, '').replace(/[.,()]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^the /, '');
let NAMES = null;
// round 21: every ISO 3166-1 region Intl names (not only the countries in the emergency table), so a clinic in a country
// without an emergency entry is named as such ("we have no emergency number on file for X") instead of "not a country"
const NOT_COUNTRIES = new Set(['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ', 'UK']);
let REGIONS = null;
export function allRegions() {
  if (REGIONS) return REGIONS;
  const en = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
  REGIONS = [];
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const c = String.fromCharCode(a, b);
    if (NOT_COUNTRIES.has(c)) continue;
    let n = null; try { n = en.of(c); } catch { n = null; }
    if (n && n !== c) REGIONS.push(c);
  }
  return REGIONS;
}
const names = () => {
  if (NAMES) return NAMES;
  NAMES = new Map();
  const regions = allRegions();
  for (const l of NAME_LOCALES) {
    let long, short; try { long = new Intl.DisplayNames([l], { type: 'region', fallback: 'none' }); short = new Intl.DisplayNames([l], { type: 'region', fallback: 'none', style: 'short' }); } catch { continue; }
    // countries in the emergency table first, so a name two regions share resolves to the one we can check
    for (const c of [...Object.keys(EMERGENCY_NUMBERS).filter(k => k !== 'UK'), ...regions]) {
      for (const dn of [long, short]) {
        let n; try { n = dn.of(c); } catch { n = null; }
        if (n && n !== c && !NAMES.has(foldName(n))) NAMES.set(foldName(n), c);
      }
    }
  }
  for (const [k, v] of Object.entries(ALIASES)) if (v) NAMES.set(foldName(k), v);
  return NAMES;
};
const isIso2 = c => { if (!/^[A-Z]{2}$/.test(c)) return false; if (EMERGENCY_NUMBERS[c]) return true; try { return !!new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(c); } catch { return false; } };
/** A country as written ("PH", "phl", "Philippines", "Pilipinas", "UK") → ISO-2 ("PH", "GB"), or null when unknown. */
export function countryCode(x) {
  const raw = String(x ?? '').trim();
  if (!raw) return null;
  const up = raw.toUpperCase();
  if (up === 'UK') return 'GB';
  if (isIso2(up)) return up;
  if (/^[A-Z]{3}$/.test(up) && ALPHA3[up]) return ALPHA3[up];
  return names().get(foldName(raw)) || null;
}

/**
 * Round 18: the brief's own emergencyNumber against the country table. R18: a Manila brief gave 117 (the Philippines use
 * 911), unflagged. Review: a country written as a name or alpha-3 skipped the check. Every clinic country is normalised
 * (countryCode); a number the table contradicts, a country that cannot be resolved (missing or unknown) and a country
 * the table has no entry for all block publishing (publishProblems) unless the owner overrides (emergencyNumberOverride:
 * true in the brief). Returns null when no number was given.
 */
export function checkEmergencyNumber(given, countries, { override = false } = {}) {
  const text = given == null ? '' : String(given).trim();
  if (!text) return null;
  // round 20: the number is printed as the one to call, so each number must be plain ASCII digits with an optional
  // leading + (R20: "*101" passed as 101 and the page said "call *101"). Words between numbers ("or", a country name in
  // brackets) are fine; a number with *, #, a dash, a letter or another script's digits is refused, and an owner
  // override does not lift it (it is never a diallable emergency number as written)
  const raws = (countries || []).length ? countries : [null];
  const unresolved = [], unknown = [], codes = [];
  for (const r of raws) {
    const c = countryCode(r);
    if (!c) { const label = r == null || !String(r).trim() ? '(no country)' : String(r).trim(); if (!unresolved.includes(label)) unresolved.push(label); continue; }
    if (!emergencyNumbersFor(c)) { if (!unknown.includes(c)) unknown.push(c); continue; }
    if (!codes.includes(c)) codes.push(c);
  }
  // round 20 review: "+<country code> <number>" is read as the number dialled in that country when the code is a clinic
  // country's ("+27 10111" → 10111 for ZA); any other country code is refused (wrongCountryCode). Lists ("X or Y",
  // "X / Y", "X, Y") are read number by number.
  const dials = [...new Set(codes.map(c => DIAL_CODES[c]).filter(Boolean))].sort((a, b) => b.length - a.length);
  const wrongCountryCode = [];
  const local = text.replace(/\+\s*(\d[\d\s-]*\d|\d)/g, (m, digits) => {
    const d = digits.replace(/[\s-]/g, '');
    const dc = dials.find(x => d.startsWith(x) && d.length > x.length);
    if (dc) return ` ${d.slice(dc.length)} `;
    const shown = `+${digits.trim().split(/[\s-]+/)[0]}`;
    if (!wrongCountryCode.includes(shown)) wrongCountryCode.push(shown);
    return ' ';
  });
  const parts = local.replace(/\([^()\d]*\)/g, ' ').split(/[\s,;/]+/).filter(Boolean);
  const badFormat = /[*#]/.test(text) || parts.some(x => /[\p{N}+]/u.test(x) && !/^[0-9]+\.?$/.test(x));
  const tokens = [...new Set(local.match(/\d{2,6}/g) || [])];
  const expected = Object.fromEntries(codes.map(c => [c, emergencyNumbersFor(c)]));
  const accepted = c => [...expected[c], ...(ALSO_ACCEPTED[c] || [])];
  const listed = new Set(codes.flatMap(accepted));
  const wrongFor = codes.filter(c => !tokens.some(t => accepted(c).includes(t)));
  const unlisted = codes.length ? tokens.filter(t => !listed.has(t)) : [];
  const mismatch = wrongFor.length > 0 || unlisted.length > 0;
  // round 21 review: a number the table gives for a country whose entry is uncertain waits for the owner's word too
  const uncertain = codes.filter(c => UNCERTAIN_EMERGENCY.has(c) && tokens.some(t => accepted(c).includes(t)));
  return { given: text, expected, mismatch, wrongFor, unlisted, unresolved, unknown, uncertain, badFormat, wrongCountryCode, dialCodes: Object.fromEntries(codes.map(c => [c, DIAL_CODES[c]]).filter(([, d]) => d)), override: override === true, blocked: badFormat || wrongCountryCode.length > 0 || (override !== true && (mismatch || unresolved.length > 0 || unknown.length > 0 || uncertain.length > 0)) };
}
