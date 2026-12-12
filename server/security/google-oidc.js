// Google sign-in for independent sign-offs (round 28, ruling 1; the owner chose Google as the trusted outside provider).
//
// On one install every named person descends from some admin lineage, so two local people can never be shown to be
// independent (principal.js lineageKeys). The extension point for real independence is an identity the install does
// not make: a Google account. A sign-off may carry a Google ID token; it counts as that Google account's when:
//  - the token is a JWS signed with RS256 by a key in Google's published key set (https://www.googleapis.com/oauth2/v3/certs,
//    fetched at run time and cached as its Cache-Control allows; never fetched in tests, which inject keys);
//  - iss is https://accounts.google.com or accounts.google.com; aud is GOOGLE_OIDC_CLIENT_ID (with several audiences,
//    azp must be it too); exp is in the future and iat not in the future, each with a small leeway;
//  - email_verified is true; the nonce claim is the nonce the panel was issued for this exact sign-off (single use,
//    checked and spent in findings.js), and sub is present;
//  - when GOOGLE_OIDC_ALLOWED_EMAILS or GOOGLE_OIDC_ALLOWED_DOMAINS (the `hd` claim) is set, the account is on it.
// Without GOOGLE_OIDC_CLIENT_ID, Google sign-offs are unavailable and say so. Two Google sign-offs are independent only
// with two different `sub`s; a Google sign-off is independent of every local lineage.
//
// Round 29 (ruling 1): a verified Google account is not yet a second person: anyone can make a free Gmail account. A
// Google sign-off counts only for an account the owner bound to a named person in GOOGLE_OIDC_SIGNERS
// ("<sub>=<Name>;<sub>=<Name>", one entry per account, `;` or a new line between entries). Without that list every
// Google sign-off is refused (409), and so is an account that is not on it. The list is environment only, never an
// admin setting: the admin who carries a sign-off must not be able to bind a fresh account of their own to someone else.
// findings.js then refuses a sign-off whose bound person carried it in or is in the carrier's lineage.
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { isNamedPrincipal } from './principal.js';

export const GOOGLE_ISSUERS = Object.freeze(['https://accounts.google.com', 'accounts.google.com']);
export const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const LEEWAY_SEC = 60;
const list = (v) => String(v || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

export const SIGNERS_ENV = 'GOOGLE_OIDC_SIGNERS';
export const NO_SIGNERS_WHY = `Google sign-offs are refused on this install: no Google account is bound to a named person (${SIGNERS_ENV}="<google sub>=<Name>;..." is not set), and an unbound Google account proves nothing about who signed (anyone can make one)`;
/**
 * Round 29 (ruling 1): GOOGLE_OIDC_SIGNERS parsed into sub -> person. An entry without a sub, or bound to a shared
 * identity (local, admin, operator...), is skipped and named in `rejected`; a sub listed twice keeps its first person.
 */
export function parseGoogleSigners(v) {
  const signers = new Map(), rejected = [];
  for (const raw of String(v || '').split(/[;\n]/)) {
    const item = raw.trim(); if (!item) continue;
    const eq = item.indexOf('=');
    const sub = eq > 0 ? item.slice(0, eq).trim() : '', person = eq > 0 ? item.slice(eq + 1).trim().normalize('NFKC').slice(0, 80) : '';
    if (!sub || sub.length > 255 || !person) { rejected.push(`${item.slice(0, 40)}: not "<sub>=<Name>"`); continue; }
    if (!isNamedPrincipal(person)) { rejected.push(`${sub}: "${person}" is a shared identity, not a named person`); continue; }
    if (!signers.has(sub)) signers.set(sub, person);
  }
  return { signers, rejected };
}
/** The install's Google sign-in settings: { available, signOffs, clientId, allowedDomains, allowedEmails, signers, why }. */
export function googleOidcConfig(env = process.env) {
  const clientId = String(env.GOOGLE_OIDC_CLIENT_ID || '').trim();
  const allowedDomains = list(env.GOOGLE_OIDC_ALLOWED_DOMAINS), allowedEmails = list(env.GOOGLE_OIDC_ALLOWED_EMAILS);
  const { signers, rejected } = parseGoogleSigners(env[SIGNERS_ENV]);
  if (!clientId) return { available: false, signOffs: false, clientId: null, allowedDomains, allowedEmails, signers, rejectedSigners: rejected, why: 'Google sign-in is not set up on this install (GOOGLE_OIDC_CLIENT_ID is not set), so no sign-off can be independently verified: two local people are always one administrator lineage' };
  return { available: true, signOffs: signers.size > 0, clientId, allowedDomains, allowedEmails, signers, rejectedSigners: rejected, issuers: [...GOOGLE_ISSUERS], why: signers.size ? null : NO_SIGNERS_WHY };
}
/** The named person the owner bound to a Google sub, or null. */
export function googlePersonOf(sub, env = process.env) {
  const p = parseGoogleSigners(env[SIGNERS_ENV]).signers.get(String(sub ?? ''));
  return p && isNamedPrincipal(p) ? p : null;
}

// tests inject a key set here (and so never fetch); nothing reaches this over HTTP
let testOverride = null;
export function overrideGoogleOidcForTests(o) { testOverride = o && typeof o === 'object' ? { ...o } : null; }

/** max-age (seconds) of a Cache-Control header value, or null. */
export function maxAgeOf(cc) {
  const s = String(cc || '');
  if (/\bno-(?:store|cache)\b/i.test(s)) return 0;
  const m = s.match(/\bmax-age\s*=\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}
/**
 * A cached key set: fetched when missing or stale, kept for its Cache-Control max-age (at most a day; a response without
 * one is kept 5 minutes). A failed refresh keeps serving the last good set for up to a day past its expiry.
 */
export function makeJwksCache({ fetchImpl = (...a) => globalThis.fetch(...a), url = GOOGLE_CERTS_URL, maxTtlMs = 86_400_000, defaultTtlMs = 300_000 } = {}) {
  let keys = null, expires = 0, inflight = null;
  async function refresh(now) {
    const r = await fetchImpl(url, { headers: { accept: 'application/json' } });
    if (!r || !r.ok) throw new Error(`the key set at ${url} answered ${r?.status ?? 'nothing'}`);
    const j = await r.json();
    if (!j || !Array.isArray(j.keys)) throw new Error(`the key set at ${url} is not a JWKS`);
    const age = maxAgeOf(r.headers?.get?.('cache-control'));
    keys = j; expires = now + Math.min(maxTtlMs, age == null ? defaultTtlMs : age * 1000);
    return keys;
  }
  return {
    async get(now = Date.now()) {
      if (keys && now < expires) return keys;
      if (!inflight) inflight = refresh(now).finally(() => { inflight = null; });
      try { return await inflight; }
      catch (e) { if (keys && now < expires + maxTtlMs) return keys; throw e; }
    },
  };
}
const googleCache = makeJwksCache();
/** Google's current signing keys (the test override when set; never fetched under the test runner without one). */
export async function googleJwks() {
  if (testOverride?.jwks) return testOverride.jwks;
  if (process.env.NODE_TEST_CONTEXT) throw new Error('Google keys are never fetched under the test runner: inject a key set');
  return googleCache.get();
}

const part = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64url').toString('utf8')); } catch { return null; } };
const fail = (why) => ({ ok: false, why });
/**
 * Verify a Google ID token. Returns { ok: true, claims: { sub, email, name, hd, iss } } or { ok: false, why }.
 * Synchronous: the caller passes the key set (googleJwks()).
 */
export function verifyGoogleIdToken(token, { clientId, nonce, jwks, issuers = GOOGLE_ISSUERS, now = Date.now(), leewaySec = LEEWAY_SEC, allowedDomains = [], allowedEmails = [] } = {}) {
  if (!clientId) return fail('Google sign-in is not set up on this install');
  const t = String(token || '');
  if (t.length > 8192) return fail('the ID token is too long');
  const parts = t.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return fail('not a signed ID token (header.payload.signature)');
  const head = part(parts[0]), body = part(parts[1]);
  if (!head || !body || typeof body !== 'object') return fail('the ID token cannot be read');
  if (head.alg !== 'RS256') return fail(`the ID token is signed with ${JSON.stringify(head.alg)}; only RS256 is accepted`);
  const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
  const jwk = head.kid ? keys.find(k => k.kid === head.kid) : null;
  if (!jwk) return fail(`no Google key with id ${JSON.stringify(head.kid ?? null)}`);
  if (jwk.kty !== 'RSA' || (jwk.alg && jwk.alg !== 'RS256') || (jwk.use && jwk.use !== 'sig')) return fail('the matching key is not an RS256 signing key');
  let ok = false;
  try { ok = cryptoVerify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: 'jwk' }), Buffer.from(parts[2], 'base64url')); } catch { ok = false; }
  if (!ok) return fail('the ID token signature does not match Google\'s key');
  if (!issuers.includes(body.iss)) return fail(`the ID token was issued by ${JSON.stringify(body.iss)}, not Google`);
  const aud = Array.isArray(body.aud) ? body.aud : [body.aud];
  if (!aud.includes(clientId)) return fail('the ID token was issued for another application (aud)');
  if (aud.length > 1 && body.azp !== clientId) return fail('the ID token names several audiences and its azp is not this application');
  const sec = Math.floor(now / 1000);
  if (!Number.isFinite(body.exp) || body.exp + leewaySec < sec) return fail('the ID token has expired');
  if (!Number.isFinite(body.iat) || body.iat - leewaySec > sec) return fail('the ID token was issued in the future');
  if (!(body.email_verified === true || body.email_verified === 'true')) return fail('the Google account\'s email is not verified');
  if (typeof body.sub !== 'string' || !body.sub || body.sub.length > 255) return fail('the ID token names no subject (sub)');
  if (!nonce || body.nonce !== nonce) return fail('the ID token was not made for this sign-off (its nonce does not match the one the panel was issued)');
  const email = String(body.email || '').toLowerCase(), hd = String(body.hd || '').toLowerCase();
  if (allowedEmails.length || allowedDomains.length) {
    const okEmail = allowedEmails.includes(email), okDomain = !!hd && allowedDomains.includes(hd);
    if (!okEmail && !okDomain) return fail(`the Google account ${email || body.sub} is not on this install's allowed list (GOOGLE_OIDC_ALLOWED_EMAILS / GOOGLE_OIDC_ALLOWED_DOMAINS)`);
  }
  return { ok: true, claims: { sub: body.sub, email: email || null, name: typeof body.name === 'string' ? body.name.slice(0, 80) : null, hd: hd || null, iss: body.iss } };
}

/** A sign-off's display name for a verified Google account: "Person via Google (email)" once bound, else "Name (email)". */
export const googleSignerName = (c) => (c.person ? `${c.person} via Google (${c.email || c.sub})` : c.name && c.email ? `${c.name} (${c.email})` : c.email || `google:${c.sub}`).slice(0, 120);
