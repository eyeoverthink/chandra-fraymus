// Round 20 (2026-12-11): bidirectional control characters in names and titles.
//
// The R20 audit put U+202E (RIGHT-TO-LEFT OVERRIDE) into a brand name: it landed raw 19 times on every page, <title>
// included, reversing the text after it ("Meridian skinilk" read as "Meridian klinieks"), and nothing flagged it. The
// embedding, override and isolate controls (U+202A–U+202E, U+2066–U+2069) are never needed in a name or title the
// builder lays out itself (it isolates mixed-direction runs on its own), and they can disguise what a name says. The
// direction marks U+200E / U+200F / U+061C are refused only in text with no right-to-left letters, where they cannot be
// needed; inside Hebrew or Arabic text a mark can be how the writer kept a number or a Latin word in place.

const CONTROLS = /[‪-‮⁦-⁩]/u;
const MARKS = /[‎‏؜]/u;
const RTL_LETTER = /[֐-ࣿיִ-﷿ﹰ-﻿]/u;
/** The keys whose text is a name or title (brief, spec and CMS items alike). */
export const NAME_KEYS = new Set(['name', 'title', 'navLabel', 'tagline', 'names']);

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
export const withoutBidi = text => String(text ?? '').replace(/[‪-‮⁦-⁩‎‏؜]/gu, '');

/**
 * Every name or title in a brief, spec or CMS item that carries an unneeded bidi control:
 * [{ path, key, text (cleaned), ch ("U+202E") }]. A name is a string or a { locale: text } object.
 */
export function bidiFields(root, base = '') {
  const out = [];
  const seen = new Set();
  const walk = (node, path, key) => {
    if (node == null) return;
    if (typeof node === 'string') {
      if (key && NAME_KEYS.has(key)) { const ch = bidiControlIn(node); if (ch) out.push({ path, key, text: withoutBidi(node).trim(), ch: codePointOf(ch) }); }
      return;
    }
    if (typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`, key));
    for (const [k, v] of Object.entries(node)) {
      // a localized name ({ en: …, he: … }) keeps the name key for its cells
      const cellOfName = key && NAME_KEYS.has(key) && typeof v === 'string';
      walk(v, path ? `${path}.${k}` : k, cellOfName ? key : k);
    }
  };
  walk(root, base, null);
  return out;
}
/** The owner's sentence for one such field (plain words; the code point in brackets for whoever fixes it). */
export function bidiMessage(f, what = null) {
  const label = what || (f.key === 'title' || f.key === 'navLabel' ? 'title' : f.key === 'tagline' ? 'tagline' : 'name');
  return `The ${label} "${f.text}" contains a hidden character (${f.ch}) that changes the direction of the text, so it could read differently from what you typed. Type it again without that character.`;
}
