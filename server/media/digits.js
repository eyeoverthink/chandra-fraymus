// Round 22: digits in any script, read as ASCII digits (R22: an owner typed the Iranian emergency number "۱۱۵" and was
// told it did not match 115). Every decimal digit in Unicode (general category Nd) belongs to a run of ten that starts
// with its zero, so a digit's value is its distance from the start of its run, modulo ten: Persian and Arabic-Indic,
// Devanagari, Bengali, Thai, fullwidth, mathematical digits and the rest, with no table to keep up to date.
const ND = /\p{Nd}/u;
const isNd = cp => cp >= 0 && ND.test(String.fromCodePoint(cp));

/** The ASCII value of one decimal digit character (any script), or null. */
export function digitValue(ch) {
  const cp = ch.codePointAt(0);
  if (!isNd(cp)) return null;
  let start = cp;
  while (cp - start < 100 && isNd(start - 1)) start--;   // runs of ten can sit side by side (mathematical digits)
  return (cp - start) % 10;
}

/** s with every decimal digit (any script) written as an ASCII digit; everything else unchanged. */
export function foldDigits(s) {
  if (typeof s !== 'string') return s;
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(s)) return s;
  return s.replace(/\p{Nd}/gu, ch => { const v = digitValue(ch); return v == null ? ch : String(v); });
}

/**
 * Text for search: lower case, accents and other combining marks dropped, digits as ASCII, Arabic yeh/kaf as the
 * Persian letters, zero-width joiners dropped, anything that is not a letter or digit as one space. The finder's page
 * script does the same to what a visitor types (site-builder.js, data-finder-search).
 */
export function searchNorm(s) {
  return foldDigits(String(s ?? '').normalize('NFKD')).replace(/\p{M}+/gu, '').toLowerCase()
    .replace(/ي/g, 'ی').replace(/ى/g, 'ی').replace(/ك/g, 'ک').replace(/[‌‍]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
