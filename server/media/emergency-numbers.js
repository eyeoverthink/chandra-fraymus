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
};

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
