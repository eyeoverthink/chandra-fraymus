// Round 20 (2026-12-11): bidirectional control characters in names and titles.
//
// The R20 audit put U+202E (RIGHT-TO-LEFT OVERRIDE) into a brand name: it landed raw 19 times on every page, <title>
// included, reversing the text after it ("Meridian skinilk" read as "Meridian klinieks"), and nothing flagged it. The
// embedding, override and isolate controls (U+202A–U+202E, U+2066–U+2069) are never needed in a name or title the
// builder lays out itself (it isolates mixed-direction runs on its own), and they can disguise what a name says. The
// direction marks U+200E / U+200F / U+061C are refused only in text with no right-to-left letters, where they cannot be
// needed; inside Hebrew or Arabic text a mark can be how the writer kept a number or a Latin word in place.

const CONTROLS = /[\u202A-\u202E\u2066-\u2069]/u;
const MARKS = /[\u200E\u200F\u061C]/u;
const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;

/** The first bidirectional control character that is not needed in this text, or null. */
export function bidiControlIn(text) {
  const t = String(text ?? '');
  const c = CONTROLS.exec(t);
  if (c) return c[0];
  if (!RTL_LETTER.test(t)) { const m = MARKS.exec(t); if (m) return m[0]; }
  return null;
}
/** "U+202E". */
export const codePointOf = ch => `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
/** The text with every bidirectional control and mark removed (to show the owner what the name says). */
export const withoutBidi = text => String(text ?? '').replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/gu, '');

/**
 * Round 20 review: EVERY owner-entered text field, not only names and titles (R20 review: a street, a city and a
 * description with U+202E built and saved): one walk over all strings of a brief, spec or CMS item. Returns
 * [{ path, key, text (cleaned), ch ("U+202E") }]; key is the field the string belongs to (a localized { en, he } cell
 * keeps its field's key).
 */
const LOCALE_KEY = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
export function bidiFields(root, base = '') {
  const out = [];
  const seen = new Set();
  const walk = (node, path, key) => {
    if (node == null) return;
    if (typeof node === 'string') { const ch = bidiControlIn(node); if (ch) out.push({ path, key: key || 'text', text: withoutBidi(node).trim(), ch: codePointOf(ch) }); return; }
    if (typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`, key));
    for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k, typeof v === 'string' && key && LOCALE_KEY.test(k) ? key : k);
  };
  walk(root, base, null);
  return out;
}
// the owner's word for a field
const FIELD_WORDS = { name: 'name', names: 'name', title: 'title', navLabel: 'menu label', tagline: 'tagline', street: 'street address', city: 'city', region: 'region', postalCode: 'postcode', description: 'description', text: 'text', body: 'text', hours: 'opening hours', hoursText: 'opening hours', bio: 'biography', credentials: 'qualifications', specialty: 'specialty', specialties: 'specialty', alt: 'picture description', label: 'label', q: 'question', a: 'answer', note: 'note', notice: 'notice', type: 'name', phone: 'telephone number', email: 'email address' };
/** The owner's sentence for one such field (plain words; the code point in brackets for whoever fixes it). */
export function bidiMessage(f, what = null) {
  const label = what || FIELD_WORDS[f.key] || 'text';
  return `The ${label} "${f.text.length > 80 ? `${f.text.slice(0, 77)}…` : f.text}" contains a hidden character (${f.ch}) that changes the direction of the text, so it could read differently from what you typed. Type it again without that character.`;
}
