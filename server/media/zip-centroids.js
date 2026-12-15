// Small offline postal-code centroid tables for the clinic finder's "sort by distance" (no external geocoding).
//
// Each table is the approximate centre (latitude, longitude, 3 decimals ≈ 100 m) of every ZIP code in one demo region.
// They are approximations for ordering clinics by straight-line distance, not addresses or routes, and the page says
// so. Add a region by adding a table; a site picks one with clinicFinder.nearby = { table: '<id>' } (or nearby: true,
// which picks the table holding most of the clinics' postal codes).
//
// Coverage (2026-12-07): only the Phoenix demo table ships; no US-wide centroid data was on disk to build one from.
// With nearby: true (the brief default) and no table covering every clinic, the build turns distance sort off and says
// so in its warnings; it never fails for that. An explicit nearby: { table } that does not cover a clinic still fails.
// To add US coverage: take the Census Bureau ZCTA Gazetteer file (2020_Gaz_zcta_national.txt: GEOID, INTPTLAT,
// INTPTLONG; public domain), round to 3 decimals and add one table per state or metro here, keyed by 5-digit ZIP:
//   'us-or': { label: 'Oregon (approximate ZIP centroids)', unit: 'mi', zips: { 97204: [45.518, -122.676], … } }
// A national table is about 33,000 entries (~400 KB gzip); load it lazily if it is added. Or give clinics geo { lat, lng }.
//
// Round 6 (2026-12-08): every US and Canadian city is covered at ZIP3 / FSA-district level by postal-centroids.js (see
// its header for the source, licence and the Census / StatCan upgrade path). nearby: true picks a metro table here when
// it covers every clinic, else that area table; a clinic outside the US and Canada still turns distance sort off with
// a warning (never a failure).
import { areaOf, areasNear, foldDigits, NATIONAL_POSTAL, nationalLookup } from './postal-centroids.js';
export const ZIP_TABLES = {
  'us-az-phoenix': {
    label: 'Phoenix metro, Arizona (approximate ZIP centroids)', unit: 'mi',
    zips: {
      85003: [33.451, -112.078], 85004: [33.452, -112.069], 85006: [33.466, -112.047], 85007: [33.448, -112.090],
      85008: [33.465, -111.996], 85009: [33.456, -112.128], 85012: [33.508, -112.070], 85013: [33.509, -112.084],
      85014: [33.510, -112.056], 85015: [33.508, -112.101], 85016: [33.505, -112.030], 85017: [33.515, -112.122],
      85018: [33.497, -111.987], 85019: [33.512, -112.142], 85020: [33.567, -112.055], 85021: [33.560, -112.093],
      85022: [33.630, -112.052], 85023: [33.632, -112.112], 85024: [33.680, -112.035], 85027: [33.686, -112.100],
      85028: [33.585, -112.008], 85029: [33.597, -112.110], 85031: [33.494, -112.169], 85032: [33.625, -112.003],
      85033: [33.494, -112.213], 85034: [33.432, -112.030], 85035: [33.471, -112.192], 85037: [33.491, -112.257],
      85040: [33.392, -112.030], 85041: [33.389, -112.095], 85042: [33.371, -112.033], 85043: [33.435, -112.199],
      85044: [33.333, -111.996], 85048: [33.310, -112.060], 85050: [33.687, -111.957], 85051: [33.559, -112.133],
      85053: [33.629, -112.131], 85054: [33.678, -111.946],
      // Tempe, Mesa, Scottsdale, Glendale, Chandler
      85201: [33.433, -111.846], 85203: [33.437, -111.806], 85210: [33.388, -111.843], 85224: [33.330, -111.864],
      85225: [33.318, -111.832], 85251: [33.494, -111.920], 85257: [33.465, -111.917], 85281: [33.427, -111.928],
      85282: [33.394, -111.930], 85283: [33.366, -111.931], 85301: [33.531, -112.177], 85302: [33.567, -112.176],
    },
  },
};

/** Normalised lookup key for a postal code: upper case, no spaces; US ZIP+4 → the 5-digit ZIP. */
export const postalKey = s => { const k = foldDigits(s).toUpperCase().replace(/\s+/g, ''); return /^\d{5}-?\d{4}$/.test(k) ? k.slice(0, 5) : k; };

/** One country's national table in the shape the finder uses (null when none is bundled). */
export function nationalTable(country) {
  const cc = String(country || '').toUpperCase().trim(), t = NATIONAL_POSTAL[cc];
  if (!t) return null;
  return { id: `${cc.toLowerCase()}-postal`, label: t.label, unit: t.unit, cc: cc.toLowerCase(), pattern: t.pattern, ...(t.full ? { full: t.full } : {}), ...(t.lo ? { lo: t.lo, hi: t.hi } : {}), ...(t.veh ? { veh: t.veh } : {}), zips: t.prefixes, national: true, ...(t.alpha ? { alpha: true } : {}) };
}
/** The table a clinic finder uses: explicit id, or (nearby: true) the table holding most of the clinics' codes. */
export function pickZipTable(nearby, postalCodes = [], { geos = [], countries = [] } = {}) {
  if (!nearby) return null;
  if (typeof nearby === 'object' && nearby.table) return ZIP_TABLES[nearby.table] ? { id: nearby.table, ...ZIP_TABLES[nearby.table] } : null;
  // round 7: a postcode is read only in its clinic's country. Every clinic in one country with a national table (DE,
  // PT) → that table, in km; a clinic in any other country outside the US and Canada → no table (the build turns
  // sorting off with a warning). A German 13597 is never looked up as US ZIP3 "135" again.
  const cs = [...new Set(countries.map(c => String(c || '').toUpperCase().trim()).filter(Boolean))];
  if (cs.some(c => c !== 'US' && c !== 'CA')) {
    if (cs.length !== 1 || !NATIONAL_POSTAL[cs[0]]) return null;
    const t = NATIONAL_POSTAL[cs[0]];
    return nationalTable(cs[0]);
  }
  let best = null, hits = 0;
  for (const [id, t] of Object.entries(ZIP_TABLES)) {
    const n = postalCodes.filter(c => t.zips[postalKey(c)]).length;
    if (n > hits) { best = { id, ...t }; hits = n; }
  }
  // round 6: a metro table that covers every clinic wins (finer); otherwise the US ZIP3 / Canadian FSA area table
  // (postal-centroids.js) covers any US or Canadian city. The page embeds only the areas within 450 km of a clinic.
  const codes = postalCodes.filter(c => c != null && String(c).trim());
  if (best && hits === codes.length) return { ...best, zips: { ...areasNear(codes.map(c => best.zips[postalKey(c)]).filter(Boolean), 450, ['us']), ...best.zips }, areas: true };
  const areas = codes.map(areaOf);
  if (!codes.length || areas.some(a => !a)) return best;
  const us = areas.filter(a => a.country === 'us').length;
  // round 21: only the clinic countries' areas ship (R21: a Canadian site embedded US ZIP3 prefixes near the border),
  // and a table with Canadian codes (letters) is marked alpha, so the postcode box opens a full keyboard on phones
  const inCountries = [...new Set(areas.map(a => a.country))];
  const label = inCountries.length === 2 ? 'United States ZIP3 and Canadian FSA areas (approximate)' : inCountries[0] === 'ca' ? 'Canadian FSA areas (approximate)' : 'United States ZIP3 areas (approximate)';
  return { id: inCountries.length === 2 ? 'us-ca-postal-areas' : `${inCountries[0]}-postal-areas`, label, unit: us * 2 >= areas.length ? 'mi' : 'km', areas: true, zips: areasNear([...areas.map(a => a.ll), ...geos], 450, inCountries), ...(inCountries.includes('ca') ? { alpha: true } : {}) };
}
/** A clinic's (or visitor's) coordinates from a table: the exact code, else (area tables) its ZIP3 / FSA area. */
export function zipLookup(tbl, code) {
  if (!tbl) return null;
  if (tbl.national) return nationalLookup(tbl.cc, code);
  return tbl.zips[postalKey(code)] || (tbl.areas ? areaOf(code)?.ll || null : null);
}
