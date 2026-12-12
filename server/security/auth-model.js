// Repo-level authentication model for the missing-auth rule (round 18, 2026-12-11).
//
// The auditor showed the old rule decided by NAME: a working `requireClinician` was "no auth", a `requireAuth` that only
// logs and calls next() was "auth", and a router mounted behind a gate in another file (app.use('/api/visits', gate,
// router)) had every route flagged. This model decides by what the code DOES:
//  - functions are indexed across the scanned files (declarations, const arrows, exports.x =, export default), and
//    imports are resolved (require / import, destructured or namespace) so a middleware name points at one body;
//  - a middleware is a gate when its body rejects a caller who lacks a verified credential: `if (!user) 401/403`,
//    `try { verify(credential); next() } catch { reject }`, `verify(token, k, (err) => { if (err) reject })`, or
//    `user ? next() : reject` — and the reject is not skipped when the credential is absent (fail-open);
//  - a factory call in the chain (`requireRole('admin')`) is judged by the factory's body;
//  - code the scanner cannot see (a package) is judged by its name only, and the result says so;
//  - router mounts are followed across files: app.use(prefix, ...middleware, router) where router is a required /
//    imported file, through nested router.use(...) mounts, plus path-less gates registered earlier in the same file.
import { prepare, matching, splitArgs, statementEnd, own } from './lexer.js';
import { posix } from 'node:path';
import { buildRouterGraph } from './router-graph.js';
import { buildFastifyModel } from './fastify-model.js';

const IDENT = /^[A-Za-z_$][\w$]*$/;
export const CRED_READ = /(?:cookies\??\.(?:token|session|sid|jwt|auth\w*)|cookies\[['"](?:token|session|sid|jwt|auth\w*)['"]\]|headers\??\.authorization\b|headers\[['"]authorization['"]\]|headers\[['"]x-api-key['"]\]|\.get\s*\(\s*['"](?:authorization|x-api-key)['"]\s*\)|\.header\s*\(\s*['"](?:authorization|x-api-key)['"]\s*\)|req\.(?:user|principal)\b|req\.session\??\.(?:user\w*|staff\w*|account\w*|member\w*|uid|principal)\b|ctx\.state\.user\b|request\.user\b)/i;
// round 25: a session value (express-session / cookie-session keep it server-side or signed) names a signed-in caller:
// req.session.user, req.session.staffId, req.session.userId, req.session.accountId ...
const VERIFIED_DIRECT = /req\.(?:user|principal)\b|req\.session\??\.(?:user\w*|staff\w*|account\w*|member\w*|uid|principal)\b|ctx\.state\.user\b|request\.user\b/;
export const REJECTS_GATE = /(?:status\s*\(\s*40[13]\s*\)|sendStatus\s*\(\s*40[13]\s*\)|writeHead\s*\(\s*40[13]\b|\.code\s*\(\s*40[13]\s*\)|next\s*\(\s*new\s+\w*Error|next\s*\(\s*(?:createError|httpError|createHttpError|boom\.\w+)\s*\(\s*40[13]|throw\s+new\s+\w*Error|ctx\.throw\s*\(\s*40[13]|ctx\.status\s*=\s*40[13]|redirect\s*\(\s*(?:30\d\s*,\s*)?['"`][^'"`]*\b(?:login|signin|sign-in|auth)\b)/;
const REJECTS_CATCH = new RegExp(`${REJECTS_GATE.source}|next\\s*\\(\\s*[A-Za-z_$][\\w$]*\\s*\\)|throw\\b`);
const VERIFY_CALL = /(?:verify\w*|authenticate\w*|validate\w*(?:Token|Session|Key|User|Jwt)|introspect\w*|decodeAndVerify|checkToken|getSession|sessions?\.get|tokens?\.get|findSession\w*|lookupToken|jwtVerify)\s*\(/i;

// ── Round 24 (ruling 1): only real verification counts ───────────────────────────────────────────────────────────
// Verifiers that return a Promise: un-awaited, the value tested is the Promise itself (always truthy) and a failure is
// an unhandled rejection, never a refusal. bcrypt/argon2 `compareSync`/`verifySync` and jsonwebtoken's jwt.verify are
// synchronous.
export const ASYNC_VERIFY = /(?:\b(?:bcrypt|bcryptjs|argon2)|\brequire\s*\(\s*['"](?:bcrypt|bcryptjs|argon2|@node-rs\/(?:bcrypt|argon2))['"]\s*\))\s*\.\s*(?:compare|verify)\s*\(|\bjwtVerify\s*\(|\.\s*verifyIdToken\s*\(|\.\s*verifyAccessToken\s*\(|\bverify(?:Authentication|Registration)Response\s*\(|\.\s*getToken\s*\(|\bvalidateAuthorizationCode\s*\(|\bauthorizationCodeGrant\s*\(|\bexchangeCode\w*\s*\(/;
/**
 * Is the call that starts at `pos` (its `(` at `open`, `)` at `close`) awaited: `await` / `yield` before it (through
 * brackets), `.then(` after it, or a callback as its last argument?
 */
export function awaitedAt(flat, pos, open = -1, close = -1) {
  let j = pos - 1;
  while (j >= 0 && /[\w$.]/.test(flat[j])) j--;                         // the receiver of `.verifyIdToken(`
  while (j >= 0 && (/\s/.test(flat[j]) || flat[j] === '(')) j--;
  const w = flat.slice(Math.max(0, j - 5), j + 1);
  if (/(?:^|[^\w$])(?:await|yield)$/.test(w)) return true;
  if (close > 0 && /^\s*\)*\s*\.\s*then\s*\(/.test(flat.slice(close + 1, close + 40))) return true;
  if (open >= 0 && close > open) {
    const args = splitArgs(flat, open + 1, close);
    const last = args.length > 1 ? flat.slice(args[args.length - 1].start, args[args.length - 1].end).trim() : '';
    if (/^(?:async\s*)?(?:function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(last)) return true;
  }
  return false;
}
/** Is every async verifier written in `text` awaited? (false when one is called and its Promise is used as a value) */
export function asyncVerifiersAwaited(text) {
  const { flat } = prepare(String(text || ''));
  const re = new RegExp(ASYNC_VERIFY.source, 'g');
  for (const m of flat.matchAll(re)) {
    const open = m.index + m[0].length - 1, close = matching(flat, open);
    if (!awaitedAt(flat, m.index, open, close)) return false;
  }
  return true;
}
// Calls that read, decode or reshape a value but verify nothing: a decoded (unsigned) JWT, a base64-parsed token, a
// header read, string slicing. A credential that went only through these was never checked.
const NON_VERIFY_CALL = /^(?:(?:[\w$]+\.)*(?:decode\w*|jwtDecode|jwt_decode|parse\w*|from|atob|btoa|toString|split|slice|substring|substr|replace\w*|trim\w*|toLowerCase|toUpperCase|startsWith|endsWith|includes|match\w*|at|padStart|padEnd|concat|join|normalize|keys|values|entries|stringify)|String|Number|Boolean|Array|Object|JSON\.\w+|Buffer\.\w+|(?:req|request|ctx|c\.req|context)\.(?:get|header|headers\.get|cookies\.get|query\.get|param|params\.get)|(?:headers|searchParams)\.get)$/;
/** The calls in an expression that could verify something (every call except reads, decodes and string reshaping). */
export function verifyingCalls(expr) {
  return [...String(expr || '').matchAll(/((?:[A-Za-z_$][\w$]*\s*\??\.\s*)*[A-Za-z_$][\w$]*)\s*\(/g)].map(m => m[1].replace(/\s+|\?/g, ''))
    .filter(n => !NON_VERIFY_CALL.test(n) && !/^(?:if|for|while|switch|catch|function|return|typeof|await|new)$/.test(n));
}
// a value the caller chose in the request: headers, query, body, path parameters, plain cookies (signedCookies are
// verified by cookie-parser), or a header getter
const REQUEST_IDENTITY_SRC = /\b(?:req|request|ctx|ctx\.request|c\.req)\s*\.\s*(?:headers|query|body|params|cookies)\b|\b(?:req|request|ctx|c\.req)\s*\.\s*(?:get|header)\s*\(|\bctx\s*\.\s*(?:get|headers|query)\b/;
// an assignment of the caller's identity: req.user / req.principal, ctx.state.user, res.locals.user
const IDENTITY_ASSIGN = /\b(?:req|request)\s*\.\s*(?:user|principal)\s*=(?![=>])\s*([^;\n]{1,400})|\bctx\s*\.\s*state\s*\.\s*user\s*=(?![=>])\s*([^;\n]{1,400})|\bres\s*\.\s*locals\s*\.\s*(?:user|principal)\s*=(?![=>])\s*([^;\n]{1,400})/g;

// ── Round 25 (ruling 2): only gates that always run count ────────────────────────────────────────────────────────────
/**
 * Does this body set the caller's identity from the request itself (a header, cookie, query or body value) without a
 * call that verifies it? Returns the assignment (as text) or null. A later gate that tests req.user then tests a value
 * the caller chose.
 */
export function identitySpoof(body0) {
  const body = String(body0 || '').slice(0, MAX_BODY_SPOOF);
  if (!/\b(?:user|principal)\s*=(?![=>])/.test(body)) return null;
  const locals = new Map();
  for (const m of body.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*([^;\n]{0,400})/g)) locals.set(m[1], m[2]);
  const fromRequest = (expr, depth = 0) => {
    const calls = verifyingCalls(expr);
    const weak = !calls.length || !asyncVerifiersAwaited(expr);
    if (REQUEST_IDENTITY_SRC.test(expr)) {
      if (weak) return true;
      const credish = /authorization|cookie|api[-_]?key|token|session|bearer|jwt|secret|signature|\bsid\b/i.test(expr);
      return !credish && !calls.some(c => /verif|validat|authenticat|introspect|compare|check/i.test(c));
    }
    if (weak && depth < 2) for (const id of new Set([...String(expr).matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)/g)].map(x => x[1]))) if (locals.has(id) && fromRequest(locals.get(id), depth + 1)) return true;
    return false;
  };
  for (const m of body.matchAll(IDENTITY_ASSIGN)) { const e = m[1] ?? m[2] ?? m[3]; if (fromRequest(e)) return e.trim().replace(/\s+/g, ' ').slice(0, 80); }
  return null;
}
const MAX_BODY_SPOOF = 50_000;
// a test of the caller's role or permissions (not a column list that happens to name `role`)
const ROLE_TEST = /\.\s*(?:role|roles|isAdmin|is_admin|admin|permissions?|scopes?|groups)\s*(?:!==?|===?|\??\.\s*(?:includes|indexOf|some|has|every)\s*\()|(?<![\w$])(?:hasRole|hasAnyRole|hasPermission|hasScope|isAdmin|checkRole)\s*\(|(?<![\w$.])role\s*(?:!==?|===?)|(?:!==?|===?)\s*role\b/;
const PATH_SRC = /\b(?:req|request)\s*\.\s*(?:path|url|originalUrl|baseUrl)\b/;
const SESSION_SRC = /\b(?:req|request)\s*\.\s*(?:session|cookies|signedCookies)\b/;
/** Express matches paths case-insensitively and `:param` matches any segment: a sample path for a bypass test. */
const samplePath = (p) => String(p || '/').replace(/:[A-Za-z_$][\w$]*\??/g, 'x').replace(/\*/g, 'x').toLowerCase();
function pathTerm(t0) {
  let t = String(t0).trim();
  while (/^\(([\s\S]*)\)$/.test(t) && matching(t, 0) === t.length - 1) t = t.slice(1, -1).trim();
  const neg = /^!/.test(t); if (neg) t = t.replace(/^!\s*/, '').replace(/^\(([\s\S]*)\)$/, '$1').trim();
  const P = PATH_SRC.source;
  const str = String.raw`(['"\`])([^'"\`]*)\1`;
  let m;
  if ((m = t.match(new RegExp(`^(?:${P})\\s*\\.\\s*startsWith\\s*\\(\\s*${str}\\s*\\)$`)))) return { kind: 'prefix', lit: m[2], neg };
  if ((m = t.match(new RegExp(`^(?:${P})\\s*\\.\\s*(?:includes|indexOf)\\s*\\(\\s*${str}\\s*\\)(?:\\s*(?:!==?|>=?)\\s*-?[01])?$`)))) return { kind: 'sub', lit: m[2], neg };
  if ((m = t.match(new RegExp(`^(?:${P})\\s*===?\\s*${str}$`))) || (m = t.match(new RegExp(`^${str}\\s*===?\\s*(?:${P})$`)))) return { kind: 'exact', lit: m[2], neg };
  if ((m = t.match(new RegExp(`^\\/((?:\\\\.|[^/\\n])+)\\/([a-z]*)\\s*\\.\\s*test\\s*\\(\\s*(?:${P})\\s*\\)$`)))) return { kind: 're', lit: m[1], flags: m[2], neg };
  if ((m = t.match(new RegExp(`^\\[([^\\]]*)\\]\\s*\\.\\s*includes\\s*\\(\\s*(?:${P})\\s*\\)$`)))) {
    const lits = [...m[1].matchAll(/(['"`])([^'"`]*)\1/g)].map(x => x[2]);
    if (lits.length && m[1].replace(/(['"`])[^'"`]*\1/g, '').replace(/[\s,]/g, '') === '') return { kind: 'list', lits, neg };
  }
  return null;
}
/** Does the path bypass (`{ paths }`) let a request to `path` through without the gate? */
export function bypassCovers(bypass, path) {
  if (!bypass || !bypass.paths) return false;
  const s = samplePath(path);
  return bypass.paths.some(b => {
    let hit;
    const lit = String(b.lit ?? '').toLowerCase();
    if (b.kind === 'prefix') hit = s.startsWith(lit) || (lit.endsWith('/') && s === lit.slice(0, -1));
    else if (b.kind === 'sub') hit = s.includes(lit);
    else if (b.kind === 'exact') hit = s === lit || s === lit.replace(/\/$/, '') || s.replace(/\/$/, '') === lit;
    else if (b.kind === 'list') hit = b.lits.some(l => { const x = l.toLowerCase(); return s === x || s === x.replace(/\/$/, ''); });
    else if (b.kind === 're') { try { hit = new RegExp(b.lit, b.flags.includes('i') ? b.flags : b.flags + 'i').test(s); } catch { hit = true; } }
    else hit = true;
    return b.neg ? !hit : hit;
  });
}
/**
 * How a gate's body lets requests through WITHOUT verifying: an `if (<cond>) return next()` before the point where it
 * verifies or refuses, whose condition is not the credential itself. { always: why } for an environment, header,
 * query or other bypass (a dev bypass, a debug header, ?skipAuth); { paths: [...], why } when the condition only tests
 * the request path (the entries it covers are not gated); null when there is none. A CORS preflight pass-through
 * (`req.method === 'OPTIONS'`) is not a bypass of the routes.
 */
export function gateBypass(body0) {
  const body = String(body0 || '').slice(0, MAX_BODY);
  return cached('b', body, () => gateBypassImpl(body));
}
function gateBypassImpl(body) {
  if (!/\bnext\s*\(\s*\)/.test(body) || !/\bif\s*\(/.test(body)) return null;
  const { flat } = prepare(body);
  let point = body.length;
  for (const re of [VERIFY_CALL, REJECTS_GATE]) { const m = re.exec(flat); if (m && m.index < point) point = m.index; }
  const paths = []; const conds = [];
  let seen = 0;
  for (const m of flat.matchAll(/\bif\s*\(/g)) {
    if (m.index >= point || ++seen > 40) break;
    const open = m.index + m[0].length - 1; const close = matching(flat, open);
    if (close < 0 || close - open > 600) continue;
    let s = close + 1; while (/\s/.test(flat[s] || '')) s++;
    const e = flat[s] === '{' ? matching(flat, s) : statementEnd(flat, s);
    const then = body.slice(s, e < 0 ? body.length : e + 1);
    if (!/(?<![\w$.])next\s*\(\s*\)/.test(then) || REJECTS_GATE.test(then)) continue;
    const cond = body.slice(open + 1, close).trim();
    if (CRED_READ.test(cond) || VERIFY_CALL.test(cond)) continue;                  // the verified caller let through
    if (/^\s*(?:req|request)\s*\.\s*method\s*===?\s*(['"])OPTIONS\1\s*$/i.test(cond)) continue;
    // `a || b`: every alternative must name paths; `a && b`: the bypass covers at most the paths one conjunct names
    // (`req.path === '/health' && req.method === 'GET'` skips only /health)
    let terms = [null];
    if (PATH_SRC.test(cond) && !/&&/.test(cond)) terms = cond.split('||').map(pathTerm);
    else if (PATH_SRC.test(cond) && !/\|\|/.test(cond)) { const pt = cond.split('&&').map(pathTerm).filter(Boolean).filter(x => !x.neg); if (pt.length) terms = [pt[0]]; }
    conds.push(cond.replace(/\s+/g, ' ').slice(0, 90));
    if (terms.some(x => !x)) return { always: true, why: `calls next() without checking any credential when ${cond.replace(/\s+/g, ' ').slice(0, 90)} (a bypass before verification)` };
    paths.push(...terms);
  }
  return paths.length ? { paths, why: `skips verification for the paths its condition names (${conds.join('; ')})` } : null;
}
/** express-unless: `gate.unless({ path: [...] })` skips the gate for the listed paths. */
function unlessBypass(argText) {
  const t = String(argText || '');
  const pm = t.match(/\bpath\s*:\s*/);
  if (/\bcustom\s*:/.test(t)) return { always: true, why: `its unless(...) skips the gate under a custom rule (${t.replace(/\s+/g, ' ').slice(0, 80)})` };
  if (!pm) return null;
  let v = t.slice(pm.index + pm[0].length).trim();
  const items = [];
  const one = (x0) => {
    const x = x0.trim(); if (!x) return true;
    let m;
    if ((m = x.match(/^(['"`])([^'"`]*)\1$/))) { items.push({ kind: 'exact', lit: m[2] }); return true; }
    if ((m = x.match(/^\/((?:\\.|[^/\n])+)\/([a-z]*)$/))) { items.push({ kind: 're', lit: m[1], flags: m[2] }); return true; }
    if ((m = x.match(/^\{[\s\S]*\burl\s*:\s*(['"`])([^'"`]*)\1[\s\S]*\}$/))) { items.push({ kind: 'exact', lit: m[2] }); return true; }
    if ((m = x.match(/^\{[\s\S]*\burl\s*:\s*\/((?:\\.|[^/\n])+)\/([a-z]*)[\s\S]*\}$/))) { items.push({ kind: 're', lit: m[1], flags: m[2] }); return true; }
    return false;
  };
  let ok;
  if (v.startsWith('[')) { const c = matching(v, 0); const inner = c > 0 ? v.slice(1, c) : ''; ok = c > 0 && splitArgs(inner, 0, inner.length).every(a => one(inner.slice(a.start, a.end))); }
  else { const e = v.search(/[,}]/); ok = one(e < 0 ? v : v.slice(0, e)); }
  if (!ok || !items.length) return { always: true, why: `its unless(...) list could not be read as literal paths (${t.replace(/\s+/g, ' ').slice(0, 80)})` };
  return { paths: items, why: `its unless(...) list skips the gate for ${items.map(i => i.kind === 're' ? `/${i.lit}/` : i.lit).join(', ')}` };
}
/** Is the call at `pos` run only under a condition (inside an if / else / loop block, a braceless if, a ternary or &&)? */
function conditionalCall(flat, pos, bi, memo) {
  if (insideConditional(flat, pos, bi, memo)) return true;
  // only the statement's own (depth 0) text counts: `a || b` inside the call's arguments is not a condition on the call
  let k = pos - 1, depth = 0, top = '';
  for (; k >= 0; k--) {
    const ch = flat[k];
    if (ch === ')' || ch === ']') { depth++; if (depth === 1) top = ch + top; continue; }
    if (ch === '(' || ch === '[') { if (depth === 0) break; depth--; if (depth === 0) top = ch + top; continue; }
    if (depth === 0 && (ch === ';' || ch === '{' || ch === '}')) break;
    if (depth === 0) top = ch + top;
  }
  return /\bif\s*\(|\belse\b|&&|\|\||\?(?![.?])/.test(top);
}

/**
 * Brace structure of one body, computed once (review r18: the old per-`if` backwards walks were quadratic, 17 s on a
 * 3,000-line handler): `parent[i]` is the index of the `{` enclosing position i's block, via `encl(pos)`.
 */
function braceIndex(flat) {
  const n = flat.length; const enclosingAt = new Int32Array(n + 1).fill(-1); const parentOf = new Map(); const stack = [];
  for (let i = 0; i < n; i++) {
    enclosingAt[i] = stack.length ? stack[stack.length - 1] : -1;
    if (flat[i] === '{') { parentOf.set(i, stack.length ? stack[stack.length - 1] : -1); stack.push(i); }
    else if (flat[i] === '}' && stack.length) stack.pop();
  }
  return { encl: (i) => enclosingAt[i] ?? -1, parent: (b) => parentOf.get(b) ?? -1 };
}
function conditionalBrace(flat, brace) {
  let k = brace - 1; while (k >= 0 && /\s/.test(flat[k])) k--;
  if (/\belse$/.test(flat.slice(Math.max(0, k - 4), k + 1))) return true;
  if (flat[k] !== ')') return false;
  let d = 0; const stop = Math.max(0, k - 2000);
  for (; k >= stop; k--) { if (flat[k] === ')') d++; else if (flat[k] === '(' && --d === 0) break; }
  return /\b(?:if|for|while|switch|catch)\s*$/.test(flat.slice(Math.max(0, k - 12), k));
}
/** heldout2 V8: a gate inside `if (req.headers.authorization) { ... }` is skipped when the header is absent. */
function insideConditional(flat, idx, bi, memo) {
  let guard = 0;
  for (let b = bi.encl(idx); b > 0 && guard < 64; b = bi.parent(b), guard++) {
    let c = memo.get(b); if (c === undefined) { c = conditionalBrace(flat, b); memo.set(b, c); }
    if (c) return true;
  }
  return false;
}
const MAX_BODY = 200_000, MAX_IFS = 400;
// round 21b (memory): one cache per judgement, keyed by the body itself. The old key ('g' + NUL + body) was a new string
// that the Map flattened into a full copy of every body judged (two copies per gate, up to 5,000 each).
const gateCaches = { c: new Map(), g: new Map(), b: new Map() };
const cached = (kind, body, fn) => { const m = gateCaches[kind]; if (m.has(body)) return m.get(body); const v = fn(); if (m.size > 5000) m.clear(); m.set(body, v); return v; };

/**
 * Review 2026-12-11 (held-out V7): reading req.user somewhere and rejecting something else somewhere is not a gate.
 * The rejecting `if` must test the credential itself (or a variable assigned from it): `if (!user) reject`,
 * `if (user == null) reject`, or `if (user) { ... } else { reject }`. Returns the test it found, or null.
 * Linear in the body (bounded to MAX_BODY characters and MAX_IFS tests).
 */
export function credentialGate(body0) {
  const body = String(body0).slice(0, MAX_BODY);
  return cached('c', body, () => credentialGateImpl(body));
}
function credentialGateImpl(body) {
  const { flat } = prepare(body);
  // second review (heldout2 V7): `const token = req.headers.authorization; if (!token) 401` checks that SOME header was
  // sent, not who sent it. A holder counts only when the credential went through a call (verifyJwt(...),
  // sessions.get(...)); a direct test counts only for values an upstream auth step sets (req.user, req.principal).
  // round 24 (ruling 1): ...and only through a call that verifies: jwt.decode, a base64 / JSON parse of the token, a
  // header getter or string slicing check nothing, and an async verifier that is not awaited hands back a Promise
  const holders = new Set();
  const locals = new Map();
  for (const m of body.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*([^;\n]{0,400})/g)) {
    locals.set(m[1], m[2]);
    if (CRED_READ.test(m[2]) && /[\w$\])]\s*\(/.test(m[2]) && verifyingCalls(m[2]).length && asyncVerifiersAwaited(m[2])) holders.add(m[1]);
  }
  // round 24 (ruling 1): an identity this body assigns from the request itself (`req.user = JSON.parse(req.headers[...])`,
  // `req.user = { id: req.headers['x-user-id'] }`, through a local) with no verifying call is spoofable: req.user tested
  // afterwards in this body is not a verified caller
  // A lookup keyed by a non-secret value the caller sent (`User.findById(req.headers['x-user-id'])`) is no check either:
  // a call counts only when the request value is a credential (authorization, cookie, key, token, session) or the call
  // itself verifies.
  const fromRequest = (expr, depth = 0) => {
    const calls = verifyingCalls(expr);
    const weak = !calls.length || !asyncVerifiersAwaited(expr);
    if (REQUEST_IDENTITY_SRC.test(expr)) {
      if (weak) return true;
      const credish = /authorization|cookie|api[-_]?key|token|session|bearer|jwt|secret|signature|\bsid\b/i.test(expr);
      if (!credish && !calls.some(c => /verif|validat|authenticat|introspect|compare|check/i.test(c))) return true;
      return false;
    }
    if (weak && depth < 2) for (const id of new Set([...String(expr).matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)/g)].map(x => x[1]))) if (locals.has(id) && fromRequest(locals.get(id), depth + 1)) return true;
    return false;
  };
  let spoofed = false;
  for (const m of body.matchAll(IDENTITY_ASSIGN)) if (fromRequest(m[1] ?? m[2] ?? m[3])) { spoofed = true; break; }
  const isCred = (expr) => { const t = expr.trim(); if (!spoofed && VERIFIED_DIRECT.test(t) && new RegExp(`^(?:${VERIFIED_DIRECT.source})[\\w$.?]*$`).test(t)) return true; const id = t.match(/^([A-Za-z_$][\w$]*)[\w$.?]*$/); return !!id && holders.has(id[1]); };
  const negTest = (cond) => {
    for (const m of cond.matchAll(/!\s*\(?\s*([A-Za-z_$][\w$.?]*)/g)) if (isCred(m[1])) return true;
    for (const m of cond.matchAll(/([A-Za-z_$][\w$.?]*)\s*===?\s*(?:null|undefined)\b/g)) if (isCred(m[1])) return true;
    return false;
  };
  // round 20 (third pass): a credential compared with a server-held secret (`req.headers['x-api-key'] !==
  // process.env.KEY`) is a check of WHO is calling; a presence test (`!req.headers['x-api-key']`) is not
  // round 25 (ruling 3): only a strict compare counts: `undefined != undefined` is false, so a loose compare with an
  // unset variable lets every caller who sends no key through (js/insecure-secret-compare reports it)
  const SECRET_REF = /^(?:process\.env(?:\.[A-Za-z_]\w*|\[\s*['"][^'"]+['"]\s*\])|(?:config|settings|cfg|env)\.[\w.]+|[A-Z][A-Z0-9_]{2,})$/;
  const compares = (cond, op) => {
    const mm = String(cond).trim().match(op === 'ne' ? /^([^!=<>]+?)\s*!==\s*([^!=<>]+?)$/ : /^([^!=<>]+?)\s*===\s*([^!=<>]+?)$/);
    if (!mm) return false;
    const [a, b] = [mm[1].trim(), mm[2].trim()];
    return (CRED_READ.test(a) && SECRET_REF.test(b)) || (CRED_READ.test(b) && SECRET_REF.test(a));
  };
  const bi = braceIndex(flat); const memo = new Map();
  const branch = (from) => {
    let s = from; while (/\s/.test(flat[s] || '')) s++;
    const e = flat[s] === '{' ? matching(flat, s) : statementEnd(flat, s);
    return { text: body.slice(s, Math.min(e + 1, s + 4000)), end: e < 0 ? body.length : e + 1 };
  };
  let seen = 0;
  for (const m of flat.matchAll(/\bif\s*\(/g)) {
    if (++seen > MAX_IFS) break;
    const open = m.index + m[0].length - 1; const close = matching(flat, open);
    if (close < 0 || close - open > 2000) continue;
    const cond = body.slice(open + 1, close);
    const neg = (negTest(cond) || compares(cond, 'ne')) && !/&&/.test(cond); const pos = isCred(cond) || compares(cond, 'eq');
    if (!neg && !pos) continue;                                     // cheap test first: most ifs are not about the caller
    if (insideConditional(flat, m.index, bi, memo)) continue;
    const then = branch(close + 1);
    if (neg && REJECTS_GATE.test(then.text)) return `if (${cond.trim().slice(0, 60)}) rejects`;
    if (pos) {
      const el = flat.slice(then.end, then.end + 20).match(/^\s*else\b/);
      if (el && REJECTS_GATE.test(branch(then.end + el[0].length).text)) return `if (${cond.trim().slice(0, 60)}) { ... } else rejects`;
    }
  }
  // round 21b (speed): the two ternary patterns below backtracked over every position of a large body (15 s of the
  // audit's 5k-file scan). They now run only around each `? next() :`, on the text since the previous '?' or ';'.
  const ternaries = /\?\s*next\s*\(\s*\)\s*:/.test(body) ? [...body.matchAll(/\?\s*next\s*\(\s*\)\s*:\s*([^;\n]{0,200})/g)] : [];
  const windowOf = (q) => {
    let ws = q.index - 1; const stop = Math.max(0, q.index - 1000);
    for (; ws >= stop; ws--) { const ch = body[ws]; if (ch === ';' || (ch === '?' && body[ws + 1] !== '.')) break; }   // `a?.b` is not a ternary
    return body.slice(Math.max(ws + 1, stop), q.index + q[0].length);
  };
  // `req.user ? next() : res.sendStatus(401)`
  for (const q of ternaries) for (const t of windowOf(q).matchAll(/([A-Za-z_$][\w$.?]*)\s*\?\s*next\s*\(\s*\)\s*:\s*([^;\n]{0,200})/g)) if (isCred(t[1]) && REJECTS_GATE.test(t[2])) return 'a ternary on the verified caller calls next() or rejects';
  // `req.get('x-api-key') === process.env.KEY ? next() : res.status(401)`
  for (const q of ternaries) for (const t of windowOf(q).matchAll(/\(?\s*([^?;\n()]{1,160}(?:\([^()]*\))?[^?;\n()]{0,80}?)\s*\)?\s*\?\s*next\s*\(\s*\)\s*:\s*([^;\n]{0,200})/g)) if (compares(t[1], 'eq') && REJECTS_GATE.test(t[2])) return 'compares the caller\'s key with a server-held secret, then calls next() or rejects';
  return null;
}

/** Why this function body is an authentication gate, judged by what it does; null when it is not one. */
export function gateBehaviour(body0) {
  const body = String(body0).slice(0, MAX_BODY);
  return cached('g', body, () => {
    const direct = credentialGate(body);
    if (direct) return direct;
    const { flat } = prepare(body);
    const bi = braceIndex(flat); const memo = new Map();
    let tries = 0;
    // try { ...verify(credential)...; next() } catch { reject }
    for (const m of flat.matchAll(/\btry\s*\{/g)) {
      if (++tries > 50) break;
      const open = m.index + m[0].length - 1; const close = matching(flat, open);
      if (close < 0 || insideConditional(flat, m.index, bi, memo)) continue;
      const tryText = body.slice(open, close + 1);
      const c = flat.slice(close + 1, close + 60).match(/^\s*catch\s*(?:\([^)]*\))?\s*\{/);
      if (!c) continue;
      const cOpen = close + 1 + c[0].length - 1; const cClose = matching(flat, cOpen);
      if (cClose < 0) continue;
      const catchText = body.slice(cOpen, cClose + 1);
      // round 30 (ruling 2): Fastify's request.jwtVerify() (@fastify/jwt) reads and verifies the Authorization header itself
      const verifies = VERIFY_CALL.test(tryText) && (CRED_READ.test(tryText) || /\b(?:token|bearer|jwt|session|cookie|apiKey|authorization)\b/i.test(tryText) || CRED_READ.test(body) || /\b(?:req|request)\s*\.\s*jwtVerify\s*\(/.test(tryText));
      // round 24 (ruling 1): an async verifier that is not awaited rejects later, outside this try: nothing is caught
      if (verifies && REJECTS_CATCH.test(catchText) && asyncVerifiersAwaited(tryText)) return 'verifies the caller\'s credential inside try and rejects in catch';
    }
    // verify(token, key, (err, user) => { if (err) reject; ... })  — bounded lookahead, so no quadratic scan
    const cb = /(?:verify\w*|authenticate\w*)\s*\([^;]{0,300}?\(\s*(err\w*|e|error)\b[^)]{0,80}\)\s*(?:=>)?\s*\{/i.exec(flat);
    if (cb) {
      const open = cb.index + cb[0].length - 1; const close = matching(flat, open);
      const inner = close > 0 ? body.slice(open, Math.min(close + 1, open + 4000)) : '';
      const iff = new RegExp(`if\\s*\\(\\s*${cb[1]}\\s*\\)\\s*(\\{[^}]*\\}|[^;\\n]+)`).exec(inner);
      if (iff && REJECTS_CATCH.test(iff[1]) && !insideConditional(flat, cb.index, bi, memo)) return 'the verify callback rejects when verification fails';
    }
    return null;
  });
}

// ── function index and import resolution ──────────────────────────────────────────────────────────────────────────

/** From `at` (just after `=`, or at `function`), the function that starts there: { params, body } or a call { call }. */
function functionAt(text, flat, at) {
  let i = at; while (/\s/.test(flat[i] || '')) i++;
  let rest = flat.slice(i, i + 40);
  const asyncM = rest.match(/^async\b\s*/); if (asyncM) { i += asyncM[0].length; rest = flat.slice(i, i + 40); }
  const fnM = rest.match(/^function\b\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*/); if (fnM) i += fnM[0].length;
  let params = null, after;
  if (flat[i] === '(') { const c = matching(flat, i); if (c < 0) return null; params = text.slice(i + 1, c); after = c + 1; }
  else { const id = flat.slice(i).match(/^[A-Za-z_$][\w$]*/); if (!id) return null; after = i + id[0].length;
    if (!/^\s*=>/.test(flat.slice(after, after + 6))) { // a call: `const requireAdmin = requireRole('admin')`
      const call = flat.slice(i).match(/^((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*\(/);
      return call ? { call: own(call[1]), text: text.slice(i, statementEnd(flat, i)) } : null;
    }
    params = id[0]; }
  let k = after; while (/\s/.test(flat[k] || '')) k++;
  const ret = flat.slice(k).match(/^:\s*[^={;]+?(?==>|\{)/); if (ret) k += ret[0].length;
  while (/\s/.test(flat[k] || '')) k++;
  if (flat.slice(k, k + 2) === '=>') { k += 2; while (/\s/.test(flat[k] || '')) k++; }
  else if (!fnM) return null;
  if (flat[k] === '{') { const c = matching(flat, k); return { params, body: text.slice(k, c < 0 ? Math.min(text.length, k + 20000) : c + 1), start: k, async: !!asyncM }; }
  const e = statementEnd(flat, k);
  return { params, body: text.slice(k, e), start: k, async: !!asyncM };
}

/** name -> [{ file, params, body } | { file, call }]; plus each file's default export under '<default>'. */
export function definitionIndex(texts, { deadline = Infinity, late = null } = {}) {
  const defs = new Map();
  const put = (name, d) => { if (!defs.has(name)) defs.set(name, []); defs.get(name).push(d); };
  const re = /(?:^|[\s;(])(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|(?:^|[\s;])(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=(?![=>])|(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=(?![=>])|(?:^|[\s;])(module\.exports|export\s+default)\s*=?\s*(?=(?:async\b|function\b|\(|[A-Za-z_$][\w$]*\s*=>))/g;
  for (const [file, text] of texts) {
    if (text.length > 400_000) continue;
    if (Date.now() > deadline) { late?.add(file); continue; }
    const { flat } = prepare(text);
    let m; re.lastIndex = 0;
    while ((m = re.exec(flat))) {
      if (m[1]) { // function declaration
        const start = m.index + m[0].lastIndexOf('function');
        const f0 = functionAt(text, flat, start); const f = f0 && { ...f0, async: f0.async || /\basync\b/.test(m[0]) }; if (f) { put(own(m[1]), { file, ...f, at: m.index }); if (/export\s+default/.test(m[0])) put('<default>', { file, ...f, at: m.index }); }
        continue;
      }
      const name = m[2] || m[3] || '<default>';
      const f = functionAt(text, flat, m.index + m[0].length); if (f) put(own(name), { file, ...f, at: m.index });
    }
  }
  return defs;
}

const EXTS = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '/index.js', '/index.ts', '/index.mjs'];
export function resolveModule(fromFile, spec, files, packages = null) {
  let base;
  if (/^\.{1,2}\//.test(spec)) base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  else {
    // round 19: a workspace package of a monorepo ('@clinic/shared', '@clinic/shared/src/x') is code in the scanned folder
    const pkg = packages && [...packages.keys()].filter(n => spec === n || spec.startsWith(n + '/')).sort((a, b) => b.length - a.length)[0];
    if (!pkg) return null;
    const { dir, main, mains } = packages.get(pkg);
    if (spec === pkg) {
      for (const cand of [...(mains || []), main, 'src/index', 'index', 'lib/index'].filter(Boolean)) { const b = posix.normalize(posix.join(dir, cand)); for (const e of EXTS) if (files.has(b + e)) return b + e; const ne = b.replace(/\.[cm]?[jt]sx?$/, ''); for (const e of EXTS) if (files.has(ne + e)) return ne + e; }
      return null;
    }
    base = posix.normalize(posix.join(dir, spec.slice(pkg.length + 1)));
  }
  for (const e of EXTS) if (files.has(base + e)) return base + e;
  const noExt = base.replace(/\.[cm]?[jt]sx?$/, '');
  for (const e of EXTS) if (files.has(noExt + e)) return noExt + e;
  return null;
}

/** local name -> { file|null, pkg|null, name: exported name | 'default' | '*' } for one file. */
function importsOf(file, text, files, packages = null) {
  const out = new Map();
  const add = (local, spec, name) => { const f = resolveModule(file, spec, files, packages); out.set(local, { file: f, pkg: f ? null : spec, name }); };
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) add(m[1], m[2], '*');
  for (const m of text.matchAll(/\b(?:const|let|var)\s+\{([^}]*)\}\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    for (const part of m[1].split(',')) { const [a, b] = part.split(':').map(s => s.trim()); if (a && IDENT.test(a)) add(b && IDENT.test(b) ? b : a, m[2], a); }
  }
  for (const m of text.matchAll(/\bimport\s+([^'";]+?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const clause = m[1].trim();
    const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/); if (ns) add(ns[1], m[2], '*');
    const def = clause.match(/^([A-Za-z_$][\w$]*)/); if (def) add(def[1], m[2], 'default');
    const named = clause.match(/\{([^}]*)\}/);
    if (named) for (const part of named[1].split(',')) { const [a, b] = part.split(/\s+as\s+/).map(s => s.trim()); if (a && IDENT.test(a)) add(b && IDENT.test(b) ? b : a, m[2], a); }
  }
  // round 20 (r20-sec finding 3): a barrel re-exports names: `export { a, b as c } from './x'` binds c here to x's b,
  // and `export * from './y'` makes every name of y visible here (followed in resolveName)
  for (const m of text.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    for (const part of m[1].split(',')) { const [a, b] = part.split(/\s+as\s+/).map(s => s.trim()); if (a && IDENT.test(a) && !out.has(b && IDENT.test(b) ? b : a)) add(b && IDENT.test(b) ? b : a, m[2], a); }
  }
  const stars = [];
  for (const m of text.matchAll(/\bexport\s+\*\s+from\s*['"]([^'"]+)['"]/g)) { const f = resolveModule(file, m[1], files, packages); if (f) stars.push(f); }
  // round 20 (third pass): CommonJS re-exports: `module.exports = require('./impl')`, `module.exports = { ...require('./a') }`
  for (const m of text.matchAll(/\bmodule\.exports\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)|\.\.\.\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) { const f = resolveModule(file, m[1] || m[2], files, packages); if (f) stars.push(f); }
  if (stars.length) Object.defineProperty(out, 'stars', { value: stars, enumerable: false });
  return out;
}

// names that say "auth" — used ONLY for code the scanner cannot see (a package), and the result says so
/**
 * Round 27 (ruling 2): auth packages whose middleware contract the scanner knows (they verify a credential and refuse
 * without one when used as route middleware). A gate from any other package, or from a local file that does not exist,
 * is an "unresolved gate".
 */
export const KNOWN_GATE_PKGS = /^(?:passport|koa-passport|express-jwt|koa-jwt|express-openid-connect|express-oauth2-jwt-bearer|@clerk\/express|@clerk\/clerk-sdk-node|connect-ensure-login|express-basic-auth|keycloak-connect|@okta\/oidc-middleware|@okta\/jwt-verifier|@fastify\/jwt|@fastify\/auth|@fastify\/basic-auth|hono|@hono\/[\w-]+|@auth0\/[\w-]+|next-auth|@azure\/msal-node|express-session|cookie-session|firebase-admin|jsonwebtoken|jose)(?:\/[\w./-]*)?$/;
export function unresolvedGate(expr, pkg) {
  const p = String(pkg || '');
  if (/^[./]/.test(p)) return `${expr} is imported from ${p}, a file that is not in the scanned folder: an unresolved gate, so this entry is not counted as gated`;
  if (KNOWN_GATE_PKGS.test(p)) return null;
  return `${expr} comes from the package ${p}, whose code the scanner cannot read and whose contract it does not know: an unresolved gate, so this entry is not counted as gated`;
}
export const AUTH_NAME = /(?:auth|jwt|passport|session|isAuthorized|isAuthenticated|authenticate|verifyToken|requireApiAuth|requireScope|requireLocal|requireOperator|guard|protect|permission|isAdmin|denyAll|checkToken|ensureLoggedIn|bearer|apiKey|login)/i;
export const STRICT_NAME = /(?:(?<![A-Za-z])(?:require|ensure|verify|check|must|is)[A-Za-z]*(?:Auth|Login|Token|Scope|Operator|Admin|User)[A-Za-z]*|authenticate\b|passport|authorize\b|expressJwt|jwt\s*\(|bearer|denyAll|isAuthorized|requireApiAuth|requireScopedApiAuth)/;
const FN_LITERAL = /^(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/;

/**
 * Build the model from the scanned texts (rel path -> text). Cheap enough for 700+ files: one regex pass per file.
 */
export function buildAuthModel(texts, { deadline = Infinity, packages = null } = {}) {
  // review r18: the model has its own share of the scan's time budget; files it could not index are listed in
  // `incomplete` (their names fall back to name-only judgement) instead of the model running past the budget
  const late = new Set();
  const files = new Set(texts.keys());
  const defs = definitionIndex(texts, { deadline, late });
  const imports = new Map();
  for (const [file, text] of texts) if (text.length <= 400_000) { if (Date.now() > deadline) { late.add(file); continue; } imports.set(file, importsOf(file, text, files, packages)); }
  const cache = new Map();

  const defIn = (name, file) => (defs.get(name) || []).filter(d => d.file === file);
  /** The definition a name refers to from `fromFile`, or null. */
  function resolveName(name, fromFile, depth = 0) {
    if (depth > 4) return null;
    // round 20 (second pass): `const run = require('x')` is an import, not a local definition of run
    const local = defIn(name, fromFile).filter(d => d.call !== 'require');
    if (local.length) return local[local.length - 1];
    const imp = imports.get(fromFile)?.get(name);
    if (imp) {
      if (!imp.file) return { pkg: imp.pkg };
      if (imp.name === 'default') return defIn('<default>', imp.file)[0] || null;
      // round 20 (second pass, ruling 3): `const run = require('@ws/runner')` with `module.exports = function run()`:
      // calling the whole module calls its default export (CommonJS workspaces resolve like the ESM case)
      if (imp.name === '*') return defIn('<default>', imp.file)[0] || null;
      const there = defIn(imp.name, imp.file);
      if (there.length) return there[there.length - 1];
      return resolveName(imp.name, imp.file, depth + 1);
    }
    // round 20: `export * from './x'` in a barrel: the name may live in any star-exported file
    for (const sf of imports.get(fromFile)?.stars || []) {
      if (sf === fromFile) continue;
      const there = defIn(name, sf);
      if (there.length) return there[there.length - 1];
      const deeper = (imports.get(sf)?.has(name) || imports.get(sf)?.stars) ? resolveName(name, sf, depth + 1) : null;
      if (deeper && !deeper.pkg) return deeper;
    }
    const all = defs.get(name) || [];
    return all.length === 1 ? all[0] : null;
  }
  /** A body that hands the request to another middleware: `return gate(...)(req, res, next)` or `gate(req, res, next)`. */
  function delegated(body, fromFile, depth) {
    if (depth > 3) return null;
    const { flat } = prepare(body);
    // round 30 (ruling 2): a Hono / Koa-style wrapper hands (c, next) on: `(c, next) => jwt({ ... })(c, next)`
    const re = /\(\s*req\w*\s*,\s*res\w*\s*,\s*next\w*\s*\)|\(\s*(?:c|ctx|context)\s*,\s*next\w*\s*\)/g;
    const bi = braceIndex(flat); const memo = new Map();
    let m, bypassedVia = null;
    while ((m = re.exec(flat))) {
      // round 25 (ruling 2): a gate handed the request only under a condition (`if (req.path.startsWith(p)) return
      // gate(req, res, next); next()`) does not run on every request: no gate
      if (conditionalCall(flat, m.index, bi, memo)) continue;
      // walk back from the call's "(": `gate(...)(req, res, next)` or `gate(req, res, next)`
      let k = m.index - 1; while (k >= 0 && /\s/.test(flat[k])) k--;
      if (flat[k] === ')') { let d = 0; for (; k >= 0; k--) { if (flat[k] === ')') d++; else if (flat[k] === '(' && --d === 0) break; } k--; while (k >= 0 && /\s/.test(flat[k])) k--; }
      const callee = flat.slice(0, k + 1).match(/((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)$/);
      if (!callee) continue;
      m[1] = callee[1];
      const expr = m[1];
      if (/^(?:next\w*|res\.\w+)$/.test(expr)) continue;
      const d = expr.includes('.') ? resolveMember(expr, fromFile) : resolveName(expr, fromFile);
      const j = d ? judgeDef(d, depth + 1) : null;
      if (j?.known && j.gate) return { known: true, gate: true, why: `hands the request to ${expr}, which ${j.why}`, file: j.file, bypass: j.bypass, session: j.session, role: j.role };
      if (j?.known && j.bypassed && !bypassedVia) bypassedVia = `hands the request to ${expr}, which ${j.why}`;
      if (!d || (j && !j.known)) { if (STRICT_NAME.test(expr) || AUTH_NAME.test(expr)) { const un = j?.pkg ? unresolvedGate(expr, j.pkg) : null; return { known: false, gate: true, strictName: STRICT_NAME.test(expr), ...(un ? { unresolved: `hands the request to ${un}` } : {}), why: un ? `hands the request to ${un}` : `hands the request to ${expr}, judged by its name only (its code is not in the scanned folder)` }; } }
    }
    // round 25 (ruling 2): the gate it hands the request to has a bypass before verification: say so
    return bypassedVia ? { known: true, gate: false, bypassed: bypassedVia, why: bypassedVia } : null;
  }
  function judgeDef(d, depth = 0) {
    if (!d) return null;
    if (d.pkg) return { known: false, pkg: d.pkg };
    if (d.call) { // const requireAdmin = requireRole('admin')
      const callee = d.call.split('.').pop();
      const target = d.call.includes('.') ? resolveMember(d.call, d.file) : resolveName(callee, d.file);
      if (!target || depth > 3) return { known: false };
      const j = judgeDef(target, depth + 1);
      return j && { ...j, why: j.why && `${d.call}(...) builds it: ${j.why}` };
    }
    const why = gateBehaviour(d.body);
    if (!why) { const del = delegated(d.body, d.file, depth); if (del) return del.known ? withBypass({ ...del, file: del.file || d.file }, d.body) : del; }
    return withBypass({ known: true, gate: !!why, why, file: d.file }, d.body);
  }
  /**
   * Round 25 (ruling 2): a gate counts only when it runs on every request with no bypass before verification. An
   * environment / header / query bypass makes it no gate at all; a path bypass is kept (`bypass.paths`) and decides per
   * entry. A middleware that is no gate but sets req.user from the request unverified is marked `spoofs`. `session`:
   * it authenticates from a cookie or session (for the CSRF rule); `role`: it refuses by the caller's role.
   */
  function withBypass(j, body) {
    const b = String(body || '');
    let out = { ...j, session: !!(j.session || SESSION_SRC.test(b)) };
    if (out.gate && out.known) {
      const bp = gateBypass(b);
      if (bp?.always) return { ...out, gate: false, bypassed: bp.why, why: `${out.why}, but it ${bp.why}` };
      if (bp?.paths) out = { ...out, bypass: { paths: [...(out.bypass?.paths || []), ...bp.paths], why: bp.why } };
      if (ROLE_TEST.test(b) && REJECTS_GATE.test(b)) out.role = true;
    } else if (!out.gate) {
      const sp = identitySpoof(b);
      if (sp) out.spoofs = sp;
    }
    return out;
  }
  function resolveMember(expr, fromFile) {
    const parts = expr.split('.');
    const imp = imports.get(fromFile)?.get(parts[0]);
    if (!imp) return null;
    if (!imp.file) return { pkg: imp.pkg };
    const last = parts[parts.length - 1];
    const there = defIn(last, imp.file).filter(d => d.call !== 'require');
    if (there.length) return there[there.length - 1];
    // round 20 (third pass): follow the module's own imports and re-exports (`module.exports = require('./impl')`,
    // `module.exports = { runRaw: impl.runRaw }` is left unresolved and reported, never guessed)
    const via = imports.get(imp.file)?.get(last);
    if (via?.file || imports.get(imp.file)?.stars) { const r = resolveName(last, imp.file, 1); if (r && !r.pkg && r.file !== fromFile) return r; }
    return null;
  }
  /** Round 20 (third pass): a scanned module that holds a database sink (a query/execute/raw call or a driver import). */
  const sinkMemo = new Map();
  function sinkModule(file, depth = 0) {
    if (sinkMemo.has(file)) return sinkMemo.get(file);
    sinkMemo.set(file, false);
    const t = texts.get(file) || '';
    let v = /(?<![\w$])(?:\w+\.)*(?:query|execute|raw|queryRawUnsafe|\$queryRawUnsafe|\$executeRawUnsafe)\s*\(/.test(t) || /require\s*\(\s*['"](?:pg|mysql2?|sqlite3|better-sqlite3|knex|sequelize|mssql|oracledb|tedious|mongodb|mongoose)['"]|from\s+['"](?:pg|mysql2?|sqlite3|better-sqlite3|knex|sequelize|mssql|oracledb|tedious|mongodb|mongoose|@prisma\/client)['"]/.test(t);
    if (!v && depth < 3) for (const sf of imports.get(file)?.stars || []) if (sinkModule(sf, depth + 1)) { v = true; break; }
    sinkMemo.set(file, v);
    return v;
  }

  /**
   * Is this middleware argument (source text) a gate, seen from `fromFile`?
   * Returns { gate: true|false, known: true|false, why }.
   */
  function gateOf(argText, fromFile) {
    const t = String(argText || '').trim();
    const k = `${fromFile}\u0000${t}`;
    if (cache.has(k)) return cache.get(k);
    let res;
    // round 25 (ruling 2): express-unless (`gate.unless({ path: [...] })`) skips the gate for the paths it lists
    const un = !FN_LITERAL.test(t) && t.match(/^([\s\S]+?)\s*\.\s*unless\s*\(([\s\S]*)\)\s*$/);
    if (un) {
      const inner = gateOf(un[1], fromFile);
      const bp = unlessBypass(un[2]);
      res = !inner.gate || !bp ? inner : bp.always ? { ...inner, gate: false, bypassed: bp.why, why: `${inner.why}, but ${bp.why}` } : { ...inner, bypass: { paths: [...(inner.bypass?.paths || []), ...bp.paths], why: bp.why }, why: `${inner.why} (${bp.why})` };
    } else if (FN_LITERAL.test(t)) {
      const why = gateBehaviour(t);
      const del = why ? null : delegated(t, fromFile, 0);
      res = del ? { ...del, why: `the inline middleware ${del.why}` } : { gate: !!why, known: true, why: why ? `the inline middleware ${why}` : 'the inline middleware never rejects a caller without a credential' };
      if (res.known) {
        const w = withBypass(res, t);
        res = w.bypassed ? { ...w, why: `the inline middleware ${w.bypassed}` } : w.spoofs ? { ...w, why: `the inline middleware sets req.user from the request without verifying it (${w.spoofs})` } : w;
      }
    } else {
      const call = t.match(/^((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*(\()?/);
      const expr = call ? call[1] : t;
      const d = expr.includes('.') ? resolveMember(expr, fromFile) : resolveName(expr, fromFile);
      const j = judgeDef(d);
      if (j && j.known) {
        const where = j.file && j.file !== fromFile ? ` (${j.file})` : '';
        res = { gate: j.gate, known: true, why: j.gate ? `${expr}${where} ${j.why}` : j.bypassed ? `${expr}${where} ${j.why}` : j.spoofs ? `${expr}${where} sets req.user from the request without verifying it (${j.spoofs})` : `${expr}${where} never rejects a caller who has no verified credential`,
          ...(j.bypass ? { bypass: j.bypass } : {}), ...(j.bypassed ? { bypassed: j.bypassed } : {}), ...(j.spoofs ? { spoofs: j.spoofs } : {}), session: !!j.session, role: !!j.role };
      } else {
        const named = AUTH_NAME.test(t) || STRICT_NAME.test(t);
        // round 27 (ruling 2): a gate imported from a file that does not exist, or from a package whose contract the
        // scanner does not know, is an unresolved gate: listed as such, counted at high, never "gated"
        const un = j?.unresolved ? `${expr} ${j.unresolved}` : named && j?.pkg ? unresolvedGate(expr, j.pkg) : null;
        res = un ? { gate: true, known: false, unresolved: un, strictName: STRICT_NAME.test(t), why: un }
          : { gate: named, known: false, strictName: STRICT_NAME.test(t), why: named ? `${expr} is judged by its name only: its code is not in the scanned folder${j?.pkg ? ` (package ${j.pkg})` : ''}` : null };
      }
    }
    cache.set(k, res);
    return res;
  }

  // round 20, second pass (REVIEW.md ruling 1): mounts and gates live in one repo-wide router graph (router-graph.js)

  /**
   * Review r18: which parameters of a helper flow back out of it as request input. `(r) => r.query.name` or
   * `async (r) => { const u = r.query.url; return u; }` returns request input taken from parameter 0. Used for
   * `await pick(req)` in another file, where taint-lite would otherwise lose the flow.
   */
  const retCache = new Map();
  function returnsRequestInput(expr, fromFile) {
    const k = `${fromFile}\u0000${expr}`; if (retCache.has(k)) return retCache.get(k);
    const d = expr.includes('.') ? resolveMember(expr, fromFile) : resolveName(expr, fromFile);
    let out = [];
    if (d && d.body && d.params != null && d.body.length < 50_000) {
      const ps = String(d.params).split(',').map(x => x.trim().replace(/[=:].*$/s, '').trim());
      const isBlock = /^\s*\{/.test(d.body);
      const rets = isBlock ? [...d.body.matchAll(/\breturn\b([^;\n]*)/g)].map(r => r[1]) : [d.body];
      ps.forEach((p, i) => {
        if (!IDENT.test(p)) return;
        const esc = p.replace(/\$/g, '\\$');
        const src = new RegExp(`(?<![\\w$.])${esc}\\.(?:body|query|params|headers|cookies|payload|url|originalUrl|path|files?|get\\s*\\(|header\\s*\\(|json\\s*\\()`);
        const locals = [];
        for (const m of d.body.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*|\{[^}]*\})\s*=\s*([^;\n]+)/g)) if (src.test(m[2])) locals.push(...(m[1].startsWith('{') ? m[1].slice(1, -1).split(',').map(x => x.split(':').pop().trim()) : [m[1]]));
        const loc = locals.filter(x => IDENT.test(x)).map(x => new RegExp(`(?<![\\w$.])${x.replace(/\$/g, '\\$')}(?![\\w$])`));
        if (rets.some(r => src.test(r) || loc.some(re => re.test(r)))) out.push(i);
      });
    }
    retCache.set(k, out);
    return out;
  }

  const graph = buildRouterGraph({ texts, imports, files, packages, resolveModule, gateOf, deadline, late });
  // round 30 (ruling 2): Fastify apps, plugins, hooks and routes (fastify-model.js)
  let fastify = null;
  try { fastify = buildFastifyModel({ texts, defs, files, packages, resolveName, resolveMember, resolveModule, gateOf }); } catch { fastify = null; }
  return { incomplete: [...late], defs, imports, resolveName, resolveMember, sinkModule, gateOf, returnsRequestInput, graph, fastify };
}
