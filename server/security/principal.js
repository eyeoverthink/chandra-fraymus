// Who is a person (gauntlet r18/r19/r25/r26): the confusable skeleton of a name and the shared local identity.
// Pure (no imports), so the token mint in server/mcp/auth.js and the findings store share one rule.
/**
 * Review r18 (CRITICAL): every PAT is minted as user 'local' and the page acts as 'local-operator', so "a different
 * admin" compared raw strings and one person could ask on the page and confirm with any token. Identities are now
 * normalised (Unicode NFKC, trimmed, case-folded, inner spaces collapsed): 'Alice ' is 'alice'. Every shared or unnamed
 * identity — the local operator (page, operator secret, loopback with or without pairing), default PATs ('local'),
 * the env admin token without MCP_ADMIN_USER, 'unknown', 'anonymous' — is ONE principal, 'shared:local'. A second
 * confirmation must come from a NAMED principal different from the one who asked. Where no second named admin exists
 * (a one-person install where every token is 'local'), a critical/high stays pending and counted: that is intended.
 */
export const SHARED_IDS = new Set(['', 'local', 'local-operator', 'local operator', 'operator', 'unknown', 'anonymous', 'scanner', 'token', 'admin', 'pat', 'default', 'loopback', 'browser-page', 'browser-page-unpaired']);
// Round 19 (F5): a confusable skeleton in the spirit of Unicode UTS #39, so 'аlice' (Cyrillic а), 'alicе' (Cyrillic е),
// 'αlice' (Greek alpha) and 'al\u200Bice' (zero-width space) are all 'alice'. Default-ignorable characters are removed,
// then the string is NFKC-normalised, case-folded, and Cyrillic / Greek / Latin look-alikes are folded to one Latin letter.
export const IGNORABLE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]/gu;
const CONFUSABLE = new Map(Object.entries({
  // Cyrillic (lower case; upper case is folded first)
  'а': 'a', 'в': 'b', 'с': 'c', 'ԁ': 'd', 'е': 'e', 'ё': 'e', 'һ': 'h', 'і': 'i', 'ї': 'i', 'ј': 'j', 'к': 'k', 'ӏ': 'l', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'ԛ': 'q', 'г': 'r', 'ѕ': 's', 'т': 't', 'ц': 'u', 'ѵ': 'v', 'ԝ': 'w', 'х': 'x', 'у': 'y', 'ү': 'y', 'з': '3', 'ь': 'b', 'п': 'n', 'л': 'n', 'и': 'u', 'ɡ': 'g',
  // Greek
  'α': 'a', 'β': 'b', 'ϲ': 'c', 'δ': 'd', 'ε': 'e', 'η': 'n', 'ι': 'i', 'ί': 'i', 'ϳ': 'j', 'κ': 'k', 'μ': 'u', 'ν': 'v', 'ο': 'o', 'ό': 'o', 'ρ': 'p', 'ς': 's', 'σ': 'o', 'τ': 't', 'υ': 'u', 'ύ': 'u', 'χ': 'x', 'γ': 'y', 'ω': 'w', 'ϱ': 'p', 'ϵ': 'e',
  // Latin and symbols that read as Latin letters
  'ı': 'i', 'ɩ': 'i', 'ſ': 'f', 'ℓ': 'l', 'ǀ': 'l', '|': 'l', '1': 'l', '0': 'o', 'ø': 'o', 'ð': 'd', 'ɑ': 'a', 'ɛ': 'e', 'ʋ': 'u', 'ʏ': 'y', 'ɢ': 'g', 'ʜ': 'h', 'ʟ': 'l', 'ɴ': 'n', 'ʀ': 'r', 'ᴀ': 'a', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ᴋ': 'k', 'ᴍ': 'm', 'ᴏ': 'o', 'ᴘ': 'p', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w', 'ᴢ': 'z',
}));
/** The confusable skeleton of a name: what two different-looking-alike strings have in common. */
// Round 26 (ruling 1): a capital I and a lower-case l look the same in most fonts ('dr.Iee' passed for a second person
// next to 'dr.lee' because lower-casing first made the I an i). Capital I (and its Greek and Cyrillic twins) folds to l
// before the case fold, and i to l after it; 0/O, 1/l and rn/m fold below.
export function nameSkeleton(by) {
  let s = String(by ?? '').replace(IGNORABLE, '').normalize('NFKC').replace(IGNORABLE, '').replace(/[IΙІӀ]/g, 'l').toLowerCase();
  s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');                         // accents: 'alicé' reads as 'alice'
  s = [...s].map(ch => CONFUSABLE.get(ch) ?? ch).join('');
  // round 26: i, I and l are one letter here, so 'ALICE', 'alice' and 'aIice' agree (folding only capital I to l
  // would split 'ALICE' from 'alice')
  s = s.replace(/i/g, 'l');
  return s.replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/cl/g, 'd').trim().replace(/[\s_-]+/g, ' ');
}
const SHARED_SKELETONS = new Set([...SHARED_IDS].map(nameSkeleton));
export function canonicalPrincipal(by) {
  const s = nameSkeleton(by);
  return SHARED_SKELETONS.has(s) ? 'shared:local' : s;
}
export const isNamedPrincipal = (by) => !canonicalPrincipal(by).startsWith('shared:');
