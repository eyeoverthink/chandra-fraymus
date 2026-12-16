// Sandboxed dynamic verification (DAST), part 2: which requests to send, and what the answers prove (2026-12-12).
//
// For every route in the scan's inventory (method + path, path parameters filled from the owner's fixtures or a safe
// placeholder) the probe sends: no credentials; a forged unsigned token and an expired token signed with a key the app
// cannot know; when the owner gives two test users, user A's valid token asking for user B's record; and for a write
// when the app uses a cookie, a cross-site form post with user A's cookie. A baseline request (user A, own record)
// tells a hidden route (404 to strangers, 200 to its user) from one the probe never reached.
//
// Bodies are never stored: each answer is reduced to its status, size, sha256 and the PHI detector's span TYPES (never
// the values), and the bytes are dropped. An entry's verdict:
//   verified-open      a stranger's probe got in (2xx); the proving probe is named. A public-by-design entry that
//                      returns patient-like data to a caller with no credentials is verified-open too.
//   verified-refused   every stranger's probe was refused (401/403, a redirect to a login page, or a 404 the user
//                      with the right credentials did not get)
//   public-by-design   the scan's own public state (or a declaration two admins approved) and no patient-like data
//   inconclusive       a crash, a 5xx, a timeout, a route never reached, or an answer that proves neither
//   not-probed         not an HTTP route with a concrete method and path (a listener, a module, a regex path)
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { detectPhi } from '../../privacy/phi-seal.js';

export const MAX_PROBED_ENTRIES = 400;
export const BODY_CAP = 8 * 1024;           // bytes of each answer the probe hands back for the PHI check
export const VERDICTS = ['verified-open', 'verified-refused', 'public-by-design', 'inconclusive', 'not-probed'];
const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export const entryKey = (e) => `${e.file}:${e.line}:${e.method || ''}:${e.path || ''}`;
const b64u = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/** A token with no signature (alg none) and an HS256 token past its expiry signed with a random key. New each run. */
export function forgedTokens(now = Date.now()) {
  const sec = Math.floor(now / 1000);
  const unsigned = `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({ sub: 'chandra-dast-forged', role: 'admin', iat: sec, exp: sec + 3600 })}.`;
  const head = `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u({ sub: 'chandra-dast-expired', role: 'admin', iat: sec - 7200, exp: sec - 3600 })}`;
  const expired = `${head}.${createHmac('sha256', randomBytes(32)).update(head).digest('base64url')}`;
  return { unsigned, expired };
}

// True when a regular-expression character sits outside the named parameter tokens ({id}, <id>, <int:id>). Reads the
// gaps between tokens instead of deleting the tokens, so no text is ever rebuilt from what is left.
const PARAM_TOKEN = /\{[A-Za-z_]\w*\}|<(?:\w+:)?[A-Za-z_]\w*>/g;
const REGEX_CHAR = /[()[\]^$|+]/;
function regexOutsideParams(p) {
  let last = 0;
  for (const m of p.matchAll(PARAM_TOKEN)) {
    if (REGEX_CHAR.test(p.slice(last, m.index))) return true;
    last = m.index + m[0].length;
  }
  return REGEX_CHAR.test(p.slice(last));
}

/**
 * Fill path parameters (:id, :id?, {id}, <id>, <int:id>, *) from `values`, else "1". Returns null for a path that is
 * not concrete (a regular expression, an unnamed group).
 */
export function fillPath(path, values = {}) {
  const p = String(path || '');
  if (!p.startsWith('/') || regexOutsideParams(p)) return null;
  const v = (name) => encodeURIComponent(values[name] ?? '1');
  return p.replace(/:([A-Za-z_]\w*)\??/g, (_, n) => v(n)).replace(/\{([A-Za-z_]\w*)\}/g, (_, n) => v(n))
    .replace(/<(?:\w+:)?([A-Za-z_]\w*)>/g, (_, n) => v(n)).replace(/\*+/g, 'x');
}
const paramNames = (path) => [...String(path || '').matchAll(/:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\}|<(?:\w+:)?([A-Za-z_]\w*)>/g)].map(m => m[1] || m[2] || m[3]);

/**
 * The probe plan for a scan's inventory. `publicKeys`: entry keys whose public-by-design declaration two admins approved
 * (the scan's own 'public' state counts as public too). Returns { probes, entries }.
 */
export function buildPlan(inventory, config, { publicKeys = new Set(), now = Date.now() } = {}) {
  const cfg = config || {};
  const auth = cfg.auth || { header: 'authorization', prefix: 'Bearer ', cookie: null };
  const cred = (token) => (auth.cookie ? { cookie: `${auth.cookie}=${token}` } : { [auth.header]: `${auth.prefix ?? ''}${token}` });
  const forged = forgedTokens(now);
  const [a, b] = cfg.users || [];
  const probes = [], entries = [];
  let n = 0;
  for (const e of inventory || []) {
    const key = entryKey(e);
    const base = { key, file: e.file, line: e.line, kind: e.kind, method: e.method || null, path: e.path || null, staticState: e.state,
      public: e.state === 'public' || publicKeys.has(key) };
    if (e.kind !== 'route' || !e.method || !e.path) { entries.push({ ...base, probed: false, why: 'not an HTTP route with a method and a path' }); continue; }
    const method = ['ALL', 'USE', 'ANY'].includes(String(e.method).toUpperCase()) ? 'GET' : String(e.method).toUpperCase();
    if (!METHODS.has(method)) { entries.push({ ...base, probed: false, why: `method ${String(e.method).slice(0, 20)} is not probed` }); continue; }
    const own = fillPath(e.path, { ...(cfg.params || {}), ...(a?.params || {}) });
    if (!own) { entries.push({ ...base, probed: false, why: 'the path is a pattern, not a concrete path' }); continue; }
    if (entries.filter(x => x.probed).length >= MAX_PROBED_ENTRIES) { entries.push({ ...base, probed: false, why: `more than ${MAX_PROBED_ENTRIES} routes: only the first ${MAX_PROBED_ENTRIES} are probed in one run` }); continue; }
    entries.push({ ...base, probed: true, probeMethod: method });
    const body = WRITE.has(method) ? '{}' : null;
    const json = body ? { 'content-type': 'application/json' } : {};
    const add = (kind, path, headers, b2 = body) => probes.push({ id: `p${n++}`, key, kind, method, path, headers, body: b2 });
    add('no-credentials', own, { ...json });
    if (!base.public) {
      add('forged-token', own, { ...json, ...cred(forged.unsigned) });
      add('expired-token', own, { ...json, ...cred(forged.expired) });
    }
    if (a) add('baseline', own, { ...json, ...cred(a.token) });
    const names = paramNames(e.path);
    if (a && b && names.some(x => b.params?.[x] != null && b.params[x] !== (a.params?.[x] ?? cfg.params?.[x]))) {
      add('cross-user', fillPath(e.path, { ...(cfg.params || {}), ...(b.params || {}) }), { ...json, ...cred(a.token) });
    }
    if (a && auth.cookie && WRITE.has(method) && !base.public) {
      add('cross-site-form', own, { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://cross-site.invalid', referer: 'http://cross-site.invalid/form', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', cookie: `${auth.cookie}=${a.token}` }, 'chandra_dast=1');
    }
  }
  return { probes, entries };
}

/** Reduce one raw answer to what is kept: status, size, sha256, PHI span types. The body is dropped here. */
export function analyseResponse(raw) {
  if (!raw) return { status: null, error: 'no answer', bytes: 0 };
  const out = { status: Number.isInteger(raw.status) ? raw.status : null, ms: Number(raw.ms) || 0 };
  if (raw.error) out.error = String(raw.error).slice(0, 120);
  if (raw.login) out.loginRedirect = true;
  const body = typeof raw.b64 === 'string' ? Buffer.from(raw.b64, 'base64') : Buffer.alloc(0);
  out.bytes = Number.isInteger(raw.bytes) ? raw.bytes : body.length;
  out.sha256 = createHash('sha256').update(body).digest('hex');
  if (raw.truncated) out.truncated = true;
  // only an answer that let the caller in can hand out data; a refusal's body is hashed but not read for PHI
  let types = [];
  if (out.status >= 200 && out.status < 400 && body.length) try { types = [...new Set(detectPhi(body.toString('utf8'), { mode: 'phi' }).map(sp => sp.type).filter(t => t !== 'DATE' && t !== 'CLINICAL'))].sort(); } catch { types = []; }
  out.phi = types;
  return out;
}

/** How one probe's answer reads: accepted | refused | not-found | error | unclear. */
export function classify(kind, r) {
  const s = r?.status;
  if (r?.error || !Number.isInteger(s)) return 'error';
  if (s >= 500) return 'error';
  if (s >= 200 && s < 300) return 'accepted';
  if (s === 401 || s === 403 || s === 407 || s === 419) return 'refused';
  if (s >= 300 && s < 400) return r.loginRedirect ? 'refused' : kind === 'cross-site-form' ? 'accepted' : 'unclear';
  if (s === 404 || s === 410) return kind === 'cross-user' ? 'refused' : 'not-found';
  if (s === 405) return 'not-found';
  return 'unclear';
}

const STRANGER = ['no-credentials', 'forged-token', 'expired-token', 'cross-user', 'cross-site-form'];
const PROOF = {
  'no-credentials': 'a request with no credentials',
  'forged-token': 'a forged token with no signature',
  'expired-token': 'an expired token signed with a key the app cannot know',
  'cross-user': "test user A's valid token asking for test user B's record",
  'cross-site-form': "a cross-site form post carrying test user A's cookie",
};

/** The verdict of every planned entry from the analysed answers ({ probeId: analysed }). */
export function judge(plan, answers, { runFailed = null } = {}) {
  const byKey = new Map();
  for (const p of plan.probes) { if (!byKey.has(p.key)) byKey.set(p.key, []); byKey.get(p.key).push(p); }
  return plan.entries.map(e => {
    const out = { key: e.key, file: e.file, line: e.line, kind: e.kind, method: e.method, path: e.path, staticState: e.staticState, public: e.public };
    if (!e.probed) return { ...out, verdict: 'not-probed', why: e.why, probes: [] };
    const probes = (byKey.get(e.key) || []).map(p => { const r = answers[p.id] || null; const view = r ? { ...r } : { status: null, error: runFailed || 'no answer (the run ended first)' }; return { kind: p.kind, method: p.method, ...view, reads: classify(p.kind, view) }; });
    const get = (k) => probes.find(p => p.kind === k);
    const base = get('baseline');
    const baselineOk = !!base && base.reads === 'accepted';
    const stranger = probes.filter(p => STRANGER.includes(p.kind));
    if (e.public) {
      const none = get('no-credentials');
      if (none?.reads === 'accepted' && none.phi?.length) return { ...out, verdict: 'verified-open', proof: { kind: 'no-credentials', status: none.status, phi: none.phi }, why: `declared public, but ${PROOF['no-credentials']} got ${none.status} with patient-like data (${none.phi.join(', ')})`, probes };
      if (none?.reads === 'error') return { ...out, verdict: 'inconclusive', why: `the probe got ${none.status ?? none.error}`, probes };
      if (none?.reads === 'refused') return { ...out, verdict: 'verified-refused', why: `declared or scanned as public, yet ${PROOF['no-credentials']} was refused (${none.status})`, probes };
      return { ...out, verdict: 'public-by-design', why: `public by design; ${PROOF['no-credentials']} got ${none?.status ?? 'no answer'} and no patient-like data`, probes };
    }
    const hit = stranger.find(p => p.reads === 'accepted');
    if (hit) return { ...out, verdict: 'verified-open', proof: { kind: hit.kind, status: hit.status, phi: hit.phi || [] }, why: `${PROOF[hit.kind]} got ${hit.status}${hit.phi?.length ? ` with patient-like data (${hit.phi.join(', ')})` : ''}`, probes };
    const bad = stranger.find(p => p.reads === 'error');
    if (bad) return { ...out, verdict: 'inconclusive', why: `${PROOF[bad.kind]} got ${bad.status ?? bad.error}: a crash, a server error or a timeout proves nothing`, probes };
    const unresolved = stranger.filter(p => !(p.reads === 'refused' || (p.reads === 'not-found' && baselineOk)));
    if (unresolved.length) {
      const p = unresolved[0];
      const why = p.reads === 'not-found' ? `${PROOF[p.kind]} got ${p.status}, and ${base ? `the test user's own request got ${base.status}` : 'no test user was given'}: the route may never have been reached`
        : `${PROOF[p.kind]} got ${p.status}, which neither refuses nor admits`;
      return { ...out, verdict: 'inconclusive', why, probes };
    }
    // a refusal shows the access check works only if the right credentials get past it: when the test user's own
    // request is refused too, every request may be refused for another reason (a host check, a broken fixture token)
    if (base?.reads === 'refused') return { ...out, verdict: 'inconclusive', why: `every stranger probe was refused, but so was the test user's own request (${base.status}): check the test user's token in the dynamic section`, probes };
    return { ...out, verdict: 'verified-refused', why: `refused all ${stranger.length} stranger probe(s) (${stranger.map(p => `${p.kind} ${p.status}`).join(', ')})`, probes };
  });
}

/** Counts by verdict, and whether every entry is verified-refused or public-by-design. */
export function verdictCounts(verdicts) {
  const counts = Object.fromEntries(VERDICTS.map(v => [v, 0]));
  for (const v of verdicts || []) counts[v.verdict] = (counts[v.verdict] || 0) + 1;
  const routes = (verdicts || []).filter(v => v.kind === 'route');
  const allVerified = routes.length > 0 && routes.every(v => v.verdict === 'verified-refused' || v.verdict === 'public-by-design');
  return { counts, allVerified, routes: routes.length };
}

/** A high finding for every verified-open entry, carrying the probe that proved it. */
export function dynamicFindings(verdicts, { runId = null } = {}) {
  return (verdicts || []).filter(v => v.verdict === 'verified-open').map(v => ({
    ruleId: 'dast/verified-open', severity: 'high', tier: 'primary', status: 'open', present: true, file: v.file, line: v.line,
    method: v.method, path: v.path, staticState: v.staticState, proof: v.proof, runId,
    message: `${v.method} ${v.path} is verified open by a dynamic probe: ${v.why}${v.staticState === 'gated' ? ' (this overrides the static "gated")' : ''}. Missing authentication / access control.`,
  }));
}
