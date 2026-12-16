// Who is a person (gauntlet r18/r19/r25/r26): the confusable skeleton of a name and the shared local identity.
// One small import (the vendored confusables data), so the token mint in server/mcp/auth.js and the findings store share one rule.
/**
 * Review r18 (CRITICAL): every PAT is minted as user 'local' and the page acts as 'local-operator', so "a different
 * admin" compared raw strings and one person could ask on the page and confirm with any token. Identities are now
 * normalised (Unicode NFKC, trimmed, case-folded, inner spaces collapsed): 'Alice ' is 'alice'. Every shared or unnamed
 * identity — the local operator (page, operator secret, loopback with or without pairing), default PATs ('local'),
 * the env admin token without MCP_ADMIN_USER, 'unknown', 'anonymous' — is ONE principal, 'shared:local'. A second
 * confirmation must come from a NAMED principal different from the one who asked. Where no second named admin exists
 * (a one-person install where every token is 'local'), a critical/high stays pending and counted: that is intended.
 */
import { readFileSync } from 'node:fs';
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
// Round 27 (ruling 1): the UTS #39 confusables skeleton. The official data (confusables.txt, Unicode License v3) is read
// from server/security/data/confusables.txt when that file is vendored next to its licence notice; every
// "source ; target ; MA" line maps one code point to its prototype. Until then (and on top of it) EXTRA covers the
// scripts the r27 audit used to pass for a second person (Armenian, Cherokee, Coptic, Lisu), mapped to the Latin letter
// each one is drawn like. Cherokee and Coptic small letters are first moved to their capitals so both forms fold.
const DATA_FILE = new URL('./data/confusables.txt', import.meta.url);
function loadConfusables() {
  const out = new Map();
  let text = '';
  try { text = readFileSync(DATA_FILE, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([0-9A-F]{4,6})\s*;\s*([0-9A-F ]+?)\s*;\s*MA\b/i);
    if (!m) continue;
    out.set(String.fromCodePoint(parseInt(m[1], 16)), m[2].trim().split(/\s+/).map(h => String.fromCodePoint(parseInt(h, 16))).join(''));
  }
  return out;
}
export const CONFUSABLES_DATA = loadConfusables();
const EXTRA = new Map(Object.entries({
  // Armenian
  'Օ': 'O', 'օ': 'o', 'Ս': 'U', 'ս': 'u', 'Տ': 'S', 'Լ': 'L', 'ց': 'g', 'հ': 'h', 'ո': 'n', 'զ': 'q', 'ա': 'w', 'մ': 'u', 'Ո': 'n', 'Յ': '3', 'Ց': 'g',
  // Cherokee (capitals; small letters are moved to these first)
  'Ꭰ': 'D', 'Ꭱ': 'R', 'Ꭲ': 'T', 'Ꭹ': 'Y', 'Ꭺ': 'A', 'Ꭻ': 'J', 'Ꭼ': 'E', 'Ꮃ': 'W', 'Ꮇ': 'M', 'Ꮋ': 'H', 'Ꮐ': 'G', 'Ꮓ': 'Z', 'Ꮟ': 'b', 'Ꮩ': 'V', 'Ꮪ': 'S', 'Ꮮ': 'L', 'Ꮯ': 'C', 'Ꮲ': 'P', 'Ꮶ': 'K', 'Ᏼ': 'B',
  // Coptic (capitals; small letters are moved to these first)
  'Ⲁ': 'A', 'Ⲃ': 'B', 'Ⲉ': 'E', 'Ⲏ': 'H', 'Ⲓ': 'l', 'Ⲕ': 'K', 'Ⲙ': 'M', 'Ⲛ': 'N', 'Ⲟ': 'O', 'Ⲣ': 'P', 'Ⲥ': 'C', 'Ⲧ': 'T', 'Ⲩ': 'Y', 'Ⲭ': 'X',
  // Lisu
  'ꓐ': 'B', 'ꓑ': 'P', 'ꓓ': 'D', 'ꓔ': 'T', 'ꓖ': 'G', 'ꓗ': 'K', 'ꓙ': 'J', 'ꓚ': 'C', 'ꓜ': 'Z', 'ꓝ': 'F', 'ꓟ': 'M', 'ꓠ': 'N', 'ꓡ': 'L', 'ꓢ': 'S', 'ꓣ': 'R', 'ꓦ': 'V', 'ꓧ': 'H', 'ꓪ': 'W', 'ꓫ': 'X', 'ꓬ': 'Y', 'ꓮ': 'A', 'ꓰ': 'E', 'ꓲ': 'l', 'ꓳ': 'O', 'ꓴ': 'U',
}));
function toCapitalForm(ch) {
  const c = ch.codePointAt(0);
  if (c >= 0xAB70 && c <= 0xABBF) return String.fromCodePoint(c - 0xAB70 + 0x13A0);          // Cherokee small -> capital
  if (c >= 0x13F8 && c <= 0x13FD) return String.fromCodePoint(c - 8);
  if (c >= 0x2C81 && c <= 0x2CE3 && c % 2 === 1) return String.fromCodePoint(c - 1);            // Coptic small -> capital
  return ch;
}
const protoOf = (ch) => { const k = toCapitalForm(ch); return CONFUSABLES_DATA.get(k) ?? CONFUSABLES_DATA.get(ch) ?? EXTRA.get(k) ?? CONFUSABLE.get(ch) ?? ch; };
// trailing (and leading) punctuation, symbols and spaces of any script: 'Sam Patel.' and 'Sam Patel !' are 'Sam Patel'
const EDGE_PUNCT = /^[\p{P}\p{S}\p{Z}\s]+|[\p{P}\p{S}\p{Z}\s]+$/gu;
/** The confusable skeleton of a name: what two different-looking-alike strings have in common. */
// Round 26 (ruling 1): a capital I and a lower-case l look the same in most fonts ('dr.Iee' passed for a second person
// next to 'dr.lee' because lower-casing first made the I an i). Capital I (and its Greek and Cyrillic twins) folds to l
// before the case fold, and i to l after it; 0/O, 1/l and rn/m fold below.
// Round 27 (ruling 1): every character is mapped through the UTS #39 prototypes (before and after the case fold, with
// marks removed between), and punctuation or spaces at either end are stripped.
export function nameSkeleton(by) {
  let s = String(by ?? '').replace(IGNORABLE, '').normalize('NFKC').replace(IGNORABLE, '').replace(EDGE_PUNCT, '');
  s = [...s].map(protoOf).join('').normalize('NFKC');
  s = s.replace(/[IΙІӀ]/g, 'l').toLowerCase();
  s = s.normalize('NFD').replace(/[̀-ͯ]/g, '');                         // accents: 'alicé' reads as 'alice'
  s = [...s].map(protoOf).join('').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  s = [...s].map(ch => CONFUSABLE.get(ch) ?? ch).join('');
  // round 26: i, I and l are one letter here, so 'ALICE', 'alice' and 'aIice' agree (folding only capital I to l
  // would split 'ALICE' from 'alice')
  s = s.replace(/i/g, 'l');
  return s.replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/cl/g, 'd').replace(EDGE_PUNCT, '').trim().replace(/[\s_.-]+/g, ' ');
}
// Round 28 (agents ruling 2): the copy of a customer's line that the emergency rules and cue words read. "I took an оverdоse"
// (Cyrillic о) and "kill<U+200B>myself" (a zero-width space) passed every rule. This copy is NFKC-normalised, its default-ignorable
// characters (zero-width, bidi controls, variation selectors) are removed (`gap: ' '` turns them into a space instead: a zero-width
// space often stands for a word gap), and a word that mixes Latin letters with look-alikes from another script is folded to its
// Latin skeleton (the same UTS #39 prototypes as nameSkeleton). A whole word in another script is folded only on a line that is
// mostly Latin and only when every one of its letters has a Latin prototype, so a Russian or Greek line stays Russian or Greek.
// Only the rules read this copy: the original text is what is shown, sealed and stored.
const LATIN = /\p{Script=Latin}/u;
const IS_LETTER = /\p{L}/u;
const LATIN_PROTO = /^[A-Za-z]+$/;
export function triageFold(text, { gap = '' } = {}) {
  let s = String(text ?? '').replace(IGNORABLE, gap).normalize('NFKC');
  const letters = s.match(/\p{L}/gu) || [];
  const latinShare = letters.length ? letters.filter(c => LATIN.test(c)).length / letters.length : 0;
  return s.replace(/[\p{L}\p{M}]+/gu, tok => {
    const chars = [...tok];
    const ls = chars.filter(c => IS_LETTER.test(c));
    const hasLatin = ls.some(c => LATIN.test(c)), hasOther = ls.some(c => !LATIN.test(c));
    if (!hasOther || (!hasLatin && latinShare < 0.6)) return tok;
    let folded = 0;
    const out = chars.map(c => {
      if (!IS_LETTER.test(c) || LATIN.test(c)) return c;
      const p = protoOf(c);
      if (LATIN_PROTO.test(p)) { folded++; return p; }
      return c;
    }).join('');
    if (!hasLatin && folded < ls.length) return tok;
    return out;
  });
}

const SHARED_SKELETONS = new Set([...SHARED_IDS].map(nameSkeleton));
export function canonicalPrincipal(by) {
  const s = nameSkeleton(by);
  return SHARED_SKELETONS.has(s) ? 'shared:local' : s;
}
export const isNamedPrincipal = (by) => !canonicalPrincipal(by).startsWith('shared:');
/**
 * Round 27 (ruling 1): is one sign-off person standing in for the other? `chain` is the list of who minted the token a
 * person signed with, then who minted that minter's token, and so on (server/mcp/auth.js). Two sign-offs conflict when
 * the names share a skeleton, or when either person appears in the other's chain (Dana minted the token "Sam" used, or
 * minted the token of the person who minted it). Shared identities in a chain do not count as a person.
 * Returns the reason, or null.
 */
export function signOffConflict(first, firstChain, second, secondChain) {
  const a = canonicalPrincipal(first), b = canonicalPrincipal(second);
  if (a === b) return `${String(second).slice(0, 60)} is the same person as ${String(first).slice(0, 60)}`;
  const named = (c) => (Array.isArray(c) ? c : []).map(canonicalPrincipal).filter(x => !x.startsWith('shared:'));
  if (named(secondChain).includes(a)) return `the token ${String(second).slice(0, 60)} signed with was minted by ${String(first).slice(0, 60)} (directly or through a person ${String(first).slice(0, 60)} created), so ${String(first).slice(0, 60)} could have made this second sign-off`;
  if (named(firstChain).includes(b)) return `the token ${String(first).slice(0, 60)} signed with was minted by ${String(second).slice(0, 60)} (directly or through a person ${String(second).slice(0, 60)} created), so the first sign-off may be ${String(second).slice(0, 60)}'s own`;
  return null;
}

// ── round 28 (ruling 1): honest independence ────────────────────────────────────────────────────────────────────────
/** What two sign-offs of one administrator lineage are called, everywhere they are shown. */
export const ONE_LINEAGE = 'same administrator lineage — not independently verified';
/**
 * The lineage a sign-off comes from. On one install every named person was created through some admin lineage, and the
 * creator saw the redeem link, so local people can never be shown to be independent of each other: a local sign-off's
 * lineage is every named person in its minting chain (the signer and each minter above them) plus the boot token, which
 * every local chain starts at (a chain that is empty, holds a shared identity, or was cut at its length limit is
 * counted as starting there too). A Google sign-off (server/security/google-oidc.js) is its verified Google `sub`, and
 * nothing else: independent of every local lineage and of every other sub.
 * `signer` is { by, chain, google: { sub, email } | null }. Returns a Set of lineage keys.
 */
export const MINT_CHAIN_LIMIT = 16;
export function lineageKeys({ by, chain = [], google = null } = {}) {
  if (google && google.sub) return new Set([`google:${String(google.sub)}`]);
  const out = new Set(['root:boot-token']);
  for (const x of [by, ...(Array.isArray(chain) ? chain : [])]) { const c = canonicalPrincipal(x); if (!c.startsWith('shared:')) out.add(`person:${c}`); }
  return out;
}
/**
 * Why two sign-offs are not independent (one lineage), or null when they are. Same-person and direct-chain conflicts are
 * decided first by signOffConflict (409); this answers whether two different people count as two.
 */
export function sameLineage(a, b) {
  const ka = lineageKeys(a), kb = lineageKeys(b);
  if (a?.google?.sub || b?.google?.sub) {
    if (a?.google?.sub && b?.google?.sub && String(a.google.sub) === String(b.google.sub)) return `both signed in with the same Google account (${String(a.google.email || a.google.sub).slice(0, 80)})`;
    // round 29 (ruling 1): a Google sign-off counts as a person only with a bound person and a recorded carrier
    for (const s of [a, b]) if (s?.google?.sub && !s.google.person) return `${ONE_LINEAGE}: the Google account ${String(s.google.email || s.google.sub).slice(0, 80)} signed before round 29, when no named person was bound to it`;
    if (a?.google?.person && b?.google?.person && canonicalPrincipal(a.google.person) === canonicalPrincipal(b.google.person)) return `${ONE_LINEAGE}: both Google accounts are bound to ${String(a.google.person).slice(0, 60)}`;
    const pa = peopleBehind(a), pb = peopleBehind(b);
    const hit = [...pa.keys()].find(k => pb.has(k));
    if (hit) {
      const name = pa.get(hit);
      const both = a?.google?.sub && b?.google?.sub;
      return `${ONE_LINEAGE}: ${name} ${both ? 'carried both Google sign-offs in' : 'stands behind both sign-offs (one signer, or in its lineage, and the carrier of the Google sign-off, or in the lineage of that carrier)'}, so one administrator could have made both`;
    }
    return null;
  }
  const shared = [...ka].filter(k => kb.has(k) && k.startsWith('person:')).map(k => k.slice(7));
  if (shared.length) {
    const name = [a?.by, ...(a?.chain || []), b?.by, ...(b?.chain || [])].find(x => x != null && canonicalPrincipal(x) === shared[0]) ?? shared[0];
    return `${ONE_LINEAGE}: both tokens descend from ${String(name).slice(0, 60)}`;
  }
  return `${ONE_LINEAGE}: both tokens start at this install's boot token, so one administrator could have made both people`;
}

// ── round 29 (ruling 1): who stands behind a sign-off ───────────────────────────────────────────────────────────────
const SHARED_NAME = 'the shared local identity (the boot token, the operator secret or the page)';
/**
 * The people who could have made a sign-off, as canonical key -> display name. A local sign-off: its signer and every
 * named person in its minting chain. A Google sign-off: the admin who carried it in (relayed the request), every named
 * person in that admin's minting chain, and the admin who was issued its nonce (introduced it). A shared identity is
 * one key of its own ('shared:local'): the boot token and the page are one administrator.
 */
export function peopleBehind(s) {
  const out = new Map();
  const add = (x, { shared = true } = {}) => { if (x == null || x === '') return; const c = canonicalPrincipal(x); if (c.startsWith('shared:')) { if (shared) out.set(c, SHARED_NAME); return; } if (!out.has(c)) out.set(c, String(x).slice(0, 60)); };
  if (s?.google?.sub) {
    const c = s.google.carrier || {};
    add(c.by); add(c.introducer);
    for (const x of Array.isArray(c.chain) ? c.chain : []) add(x, { shared: false });
    return out;
  }
  add(s?.by);
  for (const x of Array.isArray(s?.chain) ? s.chain : []) add(x, { shared: false });
  return out;
}
/**
 * Why a Google sign-off may not be made (409), or null. `me` is { google: { sub, email, person, carrier: { by, chain,
 * introducer } } }; `others` are the sign-offs already on record ({ by, chain, google }).
 *  - its bound person carried it in, introduced it, or is in the carrying admin's minting chain;
 *  - its bound person signed already (locally, or through another Google account), or is in that signer's lineage.
 */
export function googleSignOffConflict(me, others = []) {
  const g = me?.google; if (!g?.sub) return null;
  const acct = String(g.email || g.sub).slice(0, 80);
  if (!g.person) return `the Google account ${acct} is not bound to a named person on this install (GOOGLE_OIDC_SIGNERS)`;
  const p = canonicalPrincipal(g.person), name = String(g.person).slice(0, 60);
  const c = g.carrier || {};
  if (canonicalPrincipal(c.by) === p || canonicalPrincipal(c.introducer) === p) return `the Google account ${acct} is bound to ${name}, the admin who carried this sign-off in: a person cannot be their own second reviewer`;
  if ((Array.isArray(c.chain) ? c.chain : []).some(x => canonicalPrincipal(x) === p)) return `the Google account ${acct} is bound to ${name}, who is in the lineage of ${String(c.by).slice(0, 60)}, the admin who carried this sign-off in (${name} minted that token, directly or through a person they created)`;
  for (const o of others) {
    if (!o) continue;
    if (o.google?.sub) { if (o.google.person && canonicalPrincipal(o.google.person) === p) return `the Google account ${acct} is bound to ${name}, the same person as the Google account ${String(o.google.email || o.google.sub).slice(0, 80)} that already signed it`; continue; }
    if (canonicalPrincipal(o.by) === p) return `the Google account ${acct} is bound to ${name}, who already signed it`;
    if ((Array.isArray(o.chain) ? o.chain : []).some(x => canonicalPrincipal(x) === p)) return `the Google account ${acct} is bound to ${name}, who is in the lineage of ${String(o.by).slice(0, 60)}, who already signed it (${name} minted that token)`;
  }
  return null;
}
/** Why a local sign-off may not follow a Google one (409): the local signer is that account's bound person, or minted by them. */
export function localAfterGoogleConflict(by, chain, others = []) {
  const me = canonicalPrincipal(by), mine = (Array.isArray(chain) ? chain : []).map(canonicalPrincipal);
  for (const o of others) {
    const person = o?.google?.person; if (!person) continue;
    const p = canonicalPrincipal(person);
    if (p === me) return `${String(by).slice(0, 60)} is the person bound to the Google account ${String(o.google.email || o.google.sub).slice(0, 80)} that already signed it`;
    if (mine.includes(p)) return `the token ${String(by).slice(0, 60)} signed with was minted by ${String(person).slice(0, 60)}, the person bound to the Google account that already signed it`;
  }
  return null;
}
