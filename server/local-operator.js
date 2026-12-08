// The local operator secret and the sandboxed-run window (red-team r5 R5-1, 2026-12-07).
//
// Before: a loopback request with no token, no Origin and no proxy headers was the operator, with the admin scope. The
// app builder runs model-written tests under `node --permission --allow-net` (Node's --allow-net is all-or-nothing and
// the apps' own tests listen on a port), so such a test could POST http://127.0.0.1:8787/api/mcp/import and spawn any
// command on the host.
//
// Now an unauthenticated loopback ADMIN write passes only when
//   - it comes from Chandra's own page in a browser (Sec-Fetch-Site: same-origin, no opaque origin, one of our Origins,
//     AND the HttpOnly SameSite=Strict page cookie below — gauntlet r6 H-2: the header alone is forgeable), or
//   - it carries this boot's operator secret in the X-Chandra-Operator header (local CLI tooling).
// The secret is random per boot, held in memory and written owner-only to data/keys/operator-secret.txt (the keys
// folder: denied to every agent file tool and outside the --allow-fs-read of a sandboxed test). Read and run scope
// stay open on loopback as before — except while a sandboxed child runs.
//
// While a sandboxed child runs (beginSandboxedRun … end), the browser path is suspended for admin writes, and (r6 H-1)
// EVERY tokenless loopback request must carry the operator secret, the server's own X-Chandra-Internal self-call
// header, or the page cookie with Sec-Fetch-Site: same-origin; no cookie is handed out in the window. Since r6 the child
// has no network at all (app-builder runs it without --allow-net), so this is the second, independent layer. The window
// lasts as long as the child (it is killed at its timeout).
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const OPERATOR_HEADER = 'x-chandra-operator';
export const OPERATOR_SECRET_FILE = 'operator-secret.txt';
export const OPERATOR_ENV = 'CHANDRA_OPERATOR_SECRET';
/** Env marker set on every child the app builder starts; such a child is never given the operator secret. */
export const SANDBOX_ENV_MARKER = 'CHANDRA_SANDBOXED_CHILD';

let secret = null;
const sha = s => createHash('sha256').update(String(s)).digest();

/** This boot's operator secret (made on first use; in memory only until writeOperatorSecretFile). */
export function operatorSecret() {
  if (!secret) secret = randomBytes(32).toString('base64url');
  return secret;
}

/** Write the secret to data/keys/operator-secret.txt (owner-only ACL, via key-store). Called once at boot. */
export async function writeOperatorSecretFile() {
  const { writeSecretFile } = await import('./key-store.js');
  return writeSecretFile(OPERATOR_SECRET_FILE, `${operatorSecret()}\n`);
}

/** Constant-time check of a presented secret against this boot's (false when none was made yet). */
export function operatorSecretMatches(given) {
  if (!secret || typeof given !== 'string' || !given.trim()) return false;
  return timingSafeEqual(sha(given.trim()), sha(secret));
}

/**
 * For local CLI tooling: the secret from CHANDRA_OPERATOR_SECRET, else from <dataDir>/keys/operator-secret.txt.
 * Returns null when neither is there (the server has not booted, or this user cannot read the keys folder).
 */
export function readOperatorSecret({ dataDir = null, env = process.env } = {}) {
  if (env[OPERATOR_ENV]) return String(env[OPERATOR_ENV]).trim();
  const dir = dataDir || env.CHANDRA_DATA_DIR || join(process.cwd(), 'data');
  const file = join(dir, 'keys', OPERATOR_SECRET_FILE);
  try { return existsSync(file) ? readFileSync(file, 'utf8').trim() || null : null; } catch { return null; }
}

/** Headers a local CLI script adds to its admin writes ({} when no secret is readable). */
export function operatorHeaders(opts) {
  const s = readOperatorSecret(opts);
  return s ? { 'X-Chandra-Operator': s } : {};
}

let sandboxed = 0;
/** Mark a sandboxed child as running; call the returned function (once) when it has exited. */
export function beginSandboxedRun() {
  sandboxed++;
  let done = false;
  return () => { if (!done) { done = true; sandboxed = Math.max(0, sandboxed - 1); } };
}
export const sandboxedRunsActive = () => sandboxed;

// ── Chandra's own page: an HttpOnly cookie (gauntlet r6 security H-2, 2026-12-08) ──────────────────────────────────
// Sec-Fetch-Site is a header any local process can set, so `Sec-Fetch-Site: same-origin` alone made any local process
// (any local ACCOUNT on a shared host) the admin operator. Tokenless admin writes from the browser now also need this
// cookie: HttpOnly (page scripts cannot read it), SameSite=Strict (no other site's page makes the browser send it),
// derived from this boot's operator secret. Chandra's page gets it when it is loaded (static.js) or when the client asks
// /api/ui/session (Vite dev). A local process can ask too — the page is public on loopback — unless pairing is on:
// with CHANDRA_UI_PAIRING=1 the cookie is issued only to a request that presents the operator secret (the link from
// `node scripts/ui-pair-url.mjs`, readable only by the owner), which is what a shared or multi-user host should use.
// No cookie is ever issued while a sandboxed child runs, so a child cannot collect one.
export const UI_COOKIE = 'chandra_ui';
export const UI_PAIR_PARAM = 'pair';
// Gauntlet r7 M-2 (2026-12-08): pairing is ON by default when NODE_ENV=production (CHANDRA_UI_PAIRING=0 turns it off
// explicitly); in development it stays opt-in (CHANDRA_UI_PAIRING=1), so `npm run dev` behaves as before.
export const uiPairingRequired = (env = process.env) => {
  const flag = env.CHANDRA_UI_PAIRING;
  if (flag === '1') return true;
  if (flag === '0') return false;
  return env.NODE_ENV === 'production';
};

/** This boot's cookie value (HMAC of the operator secret, so the secret itself never reaches the browser). */
export function uiCookieValue() {
  return createHmac('sha256', operatorSecret()).update('chandra-ui-cookie/v1').digest('base64url');
}
function readCookie(req, name) {
  const raw = String(req?.headers?.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
/** Constant-time: does the request carry this boot's UI cookie? */
export function uiCookieMatches(req) {
  const given = readCookie(req, UI_COOKIE);
  if (!given) return false;
  return timingSafeEqual(sha(given), sha(uiCookieValue()));
}
/**
 * Why this request may not be handed the UI cookie, or null when it may. Never during a sandboxed run; with pairing
 * on, only with the operator secret in X-Chandra-Operator or a one-time pairing code in ?pair= (r8 L-1); otherwise to
 * any loopback request for the page.
 */
export function uiCookieIssueProblem(req) {
  if (sandboxed > 0) return 'a sandboxed app test is running';
  if (!uiPairingRequired()) return null;
  const refused = 'pairing is on (CHANDRA_UI_PAIRING=1, or NODE_ENV=production unless CHANDRA_UI_PAIRING=0): open the pairing link (node scripts/ui-pair-url.mjs)';
  const header = req?.headers?.[OPERATOR_HEADER];
  if (header != null) return operatorSecretMatches(String(header)) ? null : refused;
  // r8 L-1: the URL carries only a one-time, short-lived pairing code, never the operator secret itself
  if (req && typeof req === 'object' && pairedRequests.has(req)) return null;   // this request already spent its code
  let pair = null;
  try { pair = new URL(String(req?.originalUrl || req?.url || '/'), 'http://x').searchParams.get(UI_PAIR_PARAM); } catch { /* bad URL */ }
  if (pair == null || !consumePairingCode(String(pair))) return refused;
  if (req && typeof req === 'object') pairedRequests.add(req);
  return null;
}

// ── one-time pairing codes (gauntlet r8 L-1, 2026-12-08) ─────────────────────────────────────────────────────────────
// The pairing link used to be ?pair=<operator secret>: the whole per-boot secret (which grants admin through
// X-Chandra-Operator) landed in browser history and in any proxy log behind PUBLIC_URL. Now the link carries
//   p1.<expiry ms>.<nonce>.<HMAC-SHA256(operator secret, "chandra-ui-pair|expiry|nonce")>
// minted by whoever can read the secret (scripts/ui-pair-url.mjs), valid for PAIR_CODE_TTL_MS and accepted ONCE: the
// server remembers spent nonces until they expire. A logged or bookmarked link is useless after first use or 5 minutes,
// and the secret cannot be recovered from it.
export const PAIR_CODE_TTL_MS = 5 * 60_000;
const spentPairNonces = new Map();   // nonce -> expiry
const pairedRequests = new WeakSet();
const pairMac = (secret, exp, nonce) => createHmac('sha256', String(secret)).update(`chandra-ui-pair|${exp}|${nonce}`).digest('base64url');
/** Mint a one-time pairing code from the operator secret. */
export function mintPairingCode(secret, { now = Date.now(), ttlMs = PAIR_CODE_TTL_MS } = {}) {
  const exp = now + Math.min(Math.max(1000, ttlMs), PAIR_CODE_TTL_MS), nonce = randomBytes(16).toString('base64url');
  return `p1.${exp}.${nonce}.${pairMac(secret, exp, nonce)}`;
}
/** True (and the code is spent) when this is a valid, unexpired, unused pairing code for this boot's secret. */
export function consumePairingCode(code, { now = Date.now() } = {}) {
  for (const [n, e] of spentPairNonces) if (e < now) spentPairNonces.delete(n);
  const m = /^p1\.(\d{13,16})\.([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{43})$/.exec(String(code || ''));
  if (!m) return false;
  const exp = Number(m[1]), nonce = m[2];
  if (!(exp >= now) || exp - now > PAIR_CODE_TTL_MS || spentPairNonces.has(nonce)) return false;
  if (!secret) return false;   // no secret made this boot: no code can be valid
  const want = Buffer.from(pairMac(secret, exp, nonce)), got = Buffer.from(m[3]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
  if (spentPairNonces.size >= 10_000) return false;   // flood guard: valid codes need the secret anyway
  spentPairNonces.set(nonce, exp);
  return true;
}
/** The Set-Cookie header value for Chandra's page (session cookie, whole site, HttpOnly, SameSite=Strict). */
export function uiCookieHeader() {
  return `${UI_COOKIE}=${uiCookieValue()}; Path=/; HttpOnly; SameSite=Strict`;
}
// r6 review I-3: cookies are not port-scoped, so any server on 127.0.0.1:<other port> the browser visits receives
// chandra_ui. Tokenless browser admin writes therefore also need X-Chandra-UI: a second HMAC that only Chandra's page
// holds — handed out in the JSON body of /api/ui/session (readable only by same-origin script) or, with pairing on, in
// the URL fragment of the pairing redirect (never sent to any server) — and kept in origin-scoped storage.
export const UI_HEADER = 'x-chandra-ui';
/** This boot's page header token (distinct from the cookie). */
export function uiHeaderToken() {
  return createHmac('sha256', operatorSecret()).update('chandra-ui-header/v1').digest('base64url');
}
/** Constant-time: does the request carry this boot's X-Chandra-UI token? */
export function uiHeaderMatches(req) {
  const given = req?.headers?.[UI_HEADER];
  if (typeof given !== 'string' || !given) return false;
  return timingSafeEqual(sha(given.trim()), sha(uiHeaderToken()));
}
/** Set the UI cookie on res when this request may have it; returns whether it was set. */
export function issueUiCookie(req, res) {
  if (uiCookieIssueProblem(req)) return false;
  res.append('Set-Cookie', uiCookieHeader());
  return true;
}

// ── Chandra's own self-calls during a sandboxed run (gauntlet r6 H-1) ───────────────────────────────────────────────
// Several server modules call their own API over loopback with no credentials (command-router, fleet tools, workflow
// nodes). While a sandboxed child runs, a tokenless loopback request must prove it is not that child, so the server's
// own fetch to its own port carries X-Chandra-Internal: a second per-boot secret that is never written to disk, never
// given to a child, and grants nothing but "this is the server itself" (not the admin scope).
export const INTERNAL_HEADER = 'x-chandra-internal';
let internal = null;
const internalSecret = () => (internal ||= randomBytes(32).toString('base64url'));
/** Constant-time check of an X-Chandra-Internal value. */
export function internalSecretMatches(given) {
  if (!internal || typeof given !== 'string' || !given) return false;
  return timingSafeEqual(sha(given), sha(internal));
}
/** Headers for a server-side self-call. */
export const internalHeaders = () => ({ 'X-Chandra-Internal': internalSecret() });
/** Is `url` this server's own loopback port? */
export function isSelfUrl(url, port) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && Number(u.port || 80) === Number(port);
  } catch { return false; }
}
let selfFetchInstalled = false;
/**
 * Wrap this process's global fetch so a request to http://127.0.0.1:<port> (this server) carries X-Chandra-Internal.
 * Other URLs are untouched. Idempotent.
 */
export function installSelfFetchCredentials(port) {
  if (selfFetchInstalled || typeof globalThis.fetch !== 'function') return;
  selfFetchInstalled = true;
  const base = globalThis.fetch;
  globalThis.fetch = function selfCredentialFetch(input, init) {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
    if (!isSelfUrl(url, port)) return base(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has(INTERNAL_HEADER)) headers.set(INTERNAL_HEADER, internalSecret());
    // r6 review M-a: never follow a redirect with the secret attached (fetch keeps custom headers across origins)
    return base(input, { ...init, headers, redirect: 'manual' });
  };
}

// ── path-scoped job keys (r6 review I-1) ──────────────────────────────────────────────────────────────────────────
// A child Chandra starts that must call back one route of its own (the Make studio's Python TTS child POSTs each line
// to /api/studio/create/voice/<job>) gets a random key valid for that one path prefix, for a limited time, presented as
// `Authorization: Bearer <key>` (the studio's STUDIO_TTS_TOKEN). It only passes the sandbox-window rule for writes on
// that path; it is not an API token (verifyBearer never accepts it) and grants no scope.
const pathKeys = new Map();   // sha256(key) hex -> { prefix, expires }
const keyId = k => sha(k).toString('hex');
/** Mint a key for one path prefix; call the returned revoke() when the child is done. */
export function mintPathKey(prefix, ttlMs = 30 * 60_000) {
  const key = `cpk_${randomBytes(24).toString('base64url')}`;
  const id = keyId(key);
  pathKeys.set(id, { prefix: String(prefix), expires: Date.now() + Math.max(1_000, Number(ttlMs) || 0) });
  return { key, revoke: () => { pathKeys.delete(id); } };
}
/** Does this request carry a live path key for its own path? */
export function pathKeyMatches(req) {
  const m = /^Bearer\s+(cpk_[A-Za-z0-9_-]{20,})\s*$/.exec(String(req?.headers?.authorization || ''));
  if (!m) return false;
  const k = pathKeys.get(keyId(m[1]));
  if (!k) return false;
  if (k.expires < Date.now()) { pathKeys.delete(keyId(m[1])); return false; }
  const p = String((req.baseUrl || '') + (req.path || '') || req.originalUrl || req.url || '').split('?')[0];
  return p === k.prefix || p.startsWith(k.prefix.endsWith('/') ? k.prefix : `${k.prefix}/`);
}

/** Env for a sandboxed child: the marker on, and no operator secret or API token even if the caller passed one. */
export function sandboxChildEnv(env = {}) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!/^(CHANDRA_OPERATOR_SECRET|CHANDRA_API_TOKEN|MCP_ADMIN_TOKEN|CHANDRA_EXTENSION_KEY)$/i.test(k)) out[k] = v;
  return { ...out, [SANDBOX_ENV_MARKER]: '1' };
}
