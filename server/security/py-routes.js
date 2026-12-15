// Python web routes in the entry-point inventory (round 27, ruling 2: nothing invisible; round 28, ruling 2: Python
// access checks are modelled).
//
// Every route a Python web framework registers in a scanned file is an entry. Round 28: its gates are judged under the
// same "the result must gate" rule as JavaScript gates (py-model.js bodyGates):
//  - FastAPI: a Depends(...) / Security(...) dependency in the signature, in the decorator's dependencies=[...], on the
//    APIRouter / FastAPI object or on include_router(...) gates when the dependency (read across files) verifies the
//    credential and refuses when it does not: a decode or verify call inside try with a raise in except, or a refusal
//    conditioned on the credential, directly or through a dependency of its own. OAuth2PasswordBearer, HTTPBearer and
//    APIKeyHeader on their own only read the credential (no gate); jwt.decode with verify_signature False is no gate;
//    a dependency that never raises is no gate.
//  - Flask: login_required (flask_login), jwt_required (flask_jwt_extended), flask_security / flask_praetorian gates
//    and flask_httpauth's auth.login_required gate by contract; a decorator defined in the repository gates only when
//    its body refuses; a before_request hook that refuses on the caller's credential gates the routes it covers (an
//    app's hook covers every route, a blueprint's its own; routes a hook exempts by endpoint or path are not covered).
//  - Django: login_required / permission_required / user_passes_test / staff_member_required, the LoginRequired /
//    PermissionRequired / UserPassesTest mixins, method_decorator(login_required), DRF permission_classes other than
//    AllowAny, and a LoginRequiredMiddleware in MIDDLEWARE. A view the scanner cannot find stays "unmodelled".
//  - A gate that names an auth-looking function the scanner cannot read is an "unresolved gate" (high).
//  - An ungated route whose view (or a helper it calls) reads or changes a data store is a gap with a py/missing-auth
//    finding (HIGH); one that touches no data and calls only code the scanner can read is public; anything else is
//    unknown.
//  - Round 29 (ruling 2), the JavaScript authz-unknown rule ported: a GATED route whose view loads, changes or deletes a
//    record by an id from its path (FastAPI {id}, Flask <int:id>, Django <int:pk> / (?P<pk>...)) is authz-unknown (high),
//    not gated, unless something ties the row to the caller: a data call or an if/assert in the view that names the
//    caller (current_user, request.user, g.user, get_jwt_identity(), the FastAPI dependency's own parameter, a
//    session[...] value), or a role gate (permission_required, staff_member_required, user_passes_test, a roles
//    decorator, PermissionRequiredMixin / UserPassesTestMixin, DRF IsAdminUser) or a role check in the body. A Django
//    detail / update / delete class view with a model or queryset and no get_queryset that names request.user is
//    authz-unknown too.
//  - Round 30 (ruling 1): only an AUTH dependency names the caller: a Depends / Security whose provider gates (it
//    verifies a token, session or user and refuses) or returns a user or principal. db=Depends(get_db) and other
//    resource dependencies do not, so `db.query(Appointment).filter(Appointment.id == aid)` is not caller-scoped just
//    because `db` came from Depends. db.get(Model, id), session.get / Session.get, query(...).get(id) and
//    filter_by(id=...) are lookups by id. An ownership helper called with the caller counts only when it refuses
//    (raises / aborts): `user_can_see(user, lab)` whose bool result is ignored is no check.
// Pure text analysis: no target code runs.
import { createHash } from 'node:crypto';
import { buildPyIndex, bodyGates, isKnownGate, AUTHISH, blockEnd, REFUSES } from './py-model.js';

const FLASK = /^\s*(?:from\s+flask\b|import\s+flask\b)/m;
const FASTAPI = /^\s*(?:from\s+fastapi\b|import\s+fastapi\b)/m;
const DJANGO = /^\s*(?:from\s+django\.(?:urls|conf\.urls)\b|import\s+django\.urls\b)/m;
const DECOR = /^([ \t]*)@([A-Za-z_][\w.]*)\s*\.\s*(route|get|post|put|patch|delete|head|options|api_route)\s*\(\s*(?:(?:rule|path)\s*=\s*)?[rbuRBU]*(['"])(.*?)\4([^\n]*)$/;
export const DATA = /\b(?:db|session|sess|db_session|dbsession|Session)\s*\.\s*get\s*\(\s*[A-Z]\w*\s*,|\.(?:execute|executemany|executescript|fetchall|fetchone|fetchmany|query|filter_by|filter|get_or_404|first_or_404|find|find_one|insert_one|insert_many|update_one|update_many|delete_one|delete_many|add|add_all|commit|delete|save|scalars?|bulk_create|bulk_update|aggregate|values_list|raw)\s*\(|\.objects\b|\bcursor\s*\(|\bsession\s*\.\s*(?:query|execute|get|add|delete|scalars?)\b|\b(?:SELECT|INSERT|UPDATE|DELETE)\b\s|\bopen\s*\(|\bread_sql\w*\s*\(/;
const SAFE_CALLS = new Set(['jsonify', 'JSONResponse', 'HTMLResponse', 'PlainTextResponse', 'Response', 'RedirectResponse', 'make_response', 'render_template', 'render', 'HttpResponse', 'JsonResponse', 'redirect', 'url_for', 'reverse', 'abort', 'HTTPException', 'Http404',
  'str', 'int', 'float', 'bool', 'dict', 'list', 'tuple', 'set', 'len', 'min', 'max', 'sum', 'sorted', 'round', 'range', 'enumerate', 'zip', 'isinstance', 'print', 'format', 'repr', 'getattr', 'hasattr']);
const SAFE_OBJ = /^(?:logging|logger|log|time|datetime|json|math|uuid|re|os\.path|platform|sys|request\.(?:args|form|json|headers|values|get_json)|jsonify)\b/;
const IGNORE_DECOR = /^@(?:[\w.]+\.(?:route|get|post|put|patch|delete|head|options|api_route|websocket)\b|wraps\b|functools\.wraps\b|staticmethod\b|classmethod\b|property\b|[\w.]*csrf\.exempt\b|[\w.]*(?:cache|cached|limiter|limit|swag_from|doc|expose|cross_origin|require_http_methods|require_GET|require_POST|require_safe|csrf_exempt|never_cache|vary_on\w*|api_view)\b)/;
const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

// ── round 29 (ruling 2): authorization of a gated route that names a record by id ──────────────────────────────────
/** The parameters of a route path: FastAPI {id} / {id:int}, Flask and Django <id> / <int:id>, Django regex (?P<id>...). */
export function pathParams(path) {
  const p = String(path || ''), out = new Set();
  for (const m of p.matchAll(/\{\s*([A-Za-z_]\w*)\s*(?::[^}]*)?\}/g)) out.add(m[1]);
  for (const m of p.matchAll(/<\s*(?:[A-Za-z_]\w*\s*:\s*)?([A-Za-z_]\w*)\s*>/g)) out.add(m[1]);
  for (const m of p.matchAll(/\(\?P<([A-Za-z_]\w*)>/g)) out.add(m[1]);
  return [...out];
}
const ROLE_GATE = /\b(?:require_(?:staff|admin|superuser)|(?:staff|admin)_only|permission_required|staff_member_required|user_passes_test|roles?_(?:required|accepted)|admin_required|superuser_required|requires?_roles?|has_role|PermissionRequiredMixin|UserPassesTestMixin|StaffuserRequiredMixin|SuperuserRequiredMixin|GroupRequiredMixin|IsAdminUser)\b/;
const ROLE_CHECK = /^\s*(?:if|elif|assert)\b[^\n]*\b(?:is_staff|is_superuser|is_admin|has_perms?|has_role|roles?|groups)\b/m;
const ID_DATA = /\.query\.(?:get|filter|filter_by|get_or_404)\b|\bget_(?:object|list)_or_404\s*\(|\b[A-Za-z_]\w*\s*\.\s*get\s*\(\s*[A-Z]\w*\s*,|\.\s*query\s*\([^)]*\)\s*\.\s*get\s*\(/;
// round 30 (ruling 1): a dependency named like a resource (a database session, a client, settings) is not the caller
const RESOURCE_DEP = /(?:^|_|\.)(?:db|database|session|sess|conn\w*|engine|repo\w*|client|settings|config|cfg|cache|redis|storage|store|uow|tx|bus|queue|logger)(?:$|_)|^get_(?:db|session|conn\w*|engine|settings|config)$/i;
const CALLERISH_DEP = /(?:user|principal|identity|claims|caller|account|member|auth|token|jwt|current|me$|owner|tenant|clinic)/i;
const CALLER_FIXED = ['current_user', 'request\\.user', 'self\\.request\\.user', 'g\\.user', 'g\\.current_user', 'get_jwt_identity', 'get_current_user', 'request\\.auth', 'current_identity'];
/** The view's statements, a call that spans lines joined into one. */
function statements(body) {
  const out = []; let cur = '', depth = 0;
  for (const line of String(body || '').split('\n')) {
    cur = cur ? `${cur} ${line.trim()}` : line;
    for (const ch of line.replace(/(['"])(?:\\.|(?!\1).)*\1/g, '')) { if ('([{'.includes(ch)) depth++; else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1); }
    if (depth === 0) { out.push(cur); cur = ''; }
  }
  if (cur) out.push(cur);
  return out;
}
/**
 * Does a gated view load or change a record by a path id with nothing that ties it to the caller? Returns
 * { param, call } or null. `sig` is the view's signature (FastAPI dependency parameters name the caller), `gates` the
 * decorator and class texts (a role gate means a role decides, as in JavaScript).
 */
export function idorOf({ body, sig = '', params = [], gates = [], isAuthDep = null, refusingHelper = null }) {
  if (!params.length || !body) return null;
  if (gates.some(g => ROLE_GATE.test(String(g))) || ROLE_CHECK.test(body)) return null;
  // round 30 (ruling 1): only an auth dependency is the caller; a resource dependency (db=Depends(get_db)) is not
  const authDep = isAuthDep || ((provider, param) => !RESOURCE_DEP.test(provider || '') && !RESOURCE_DEP.test(param) && (!provider || CALLERISH_DEP.test(provider) || CALLERISH_DEP.test(param)));
  const deps = [...String(sig).matchAll(/([A-Za-z_]\w*)\s*(?::[^=,()]+)?=\s*(?:Depends|Security)\s*\(\s*(?:dependency\s*=\s*)?([A-Za-z_][\w.]*)?/g)]
    .filter(m => !params.includes(m[1]) && authDep(m[2] || '', m[1])).map(m => m[1]);
  const caller = new RegExp(`(?<![\\w.])(?:${[...CALLER_FIXED, ...deps].join('|')})\\b|(?<![\\w.])session\\s*\\[|(?<![\\w.])session\\.get\\s*\\(\\s*['"]`);
  const st = statements(body);
  const isData = (x) => DATA.test(x) || ID_DATA.test(x);
  if (st.some(x => caller.test(x) && (isData(x) || /^\s*(?:if|elif|assert|where|filter)\b/.test(x.trim()) || /\b(?:owner|tenant|clinic|user|patient)(?:_id)?\s*=/.test(x)))) return null;
  // round 30 (ruling 1): an ownership helper handed the caller counts only when it refuses (raises / aborts)
  if (refusingHelper && st.some(x => { const m = x.trim().match(/^(?:[A-Za-z_][\w, ]*=\s*)?(?:await\s+)?([A-Za-z_][\w.]*)\s*\(([\s\S]*)\)\s*$/); return !!m && caller.test(m[2]) && refusingHelper(m[1]); })) return null;
  for (const x of st) {
    if (!isData(x)) continue;
    const param = params.find(pm => new RegExp(`(?<![\\w.'"])${pm}(?![\\w'"])`).test(x));
    if (param) return { param, call: (x.trim().match(/[\w.]*\b(?:execute|filter_by|filter|get_or_404|get_object_or_404|get|delete|update|find_one|query|raw)\s*\(/) || [x.trim().slice(0, 40)])[0].replace(/\s*\($/, '(...)') };
  }
  return null;
}
const authzWhy = (az, gateWhy) => `it loads or changes a record by an id from its path (${az.param} in ${az.call}) and the lookup is not scoped to the caller: no where-term ties the row to the caller's id or tenant (current_user, request.user or the dependency's user), and no ownership or role check refuses first, so whether one signed-in caller can reach another's records cannot be told (it is behind a gate: ${String(gateWhy).slice(0, 120)})`;
const bindOf = (...parts) => createHash('sha256').update(['chandra-py-route-bind/1', ...parts].join('\u0000')).digest('hex').slice(0, 24);
/** The body of the `def` at line index i (its indented lines): { name, sig, body, end } or null. */
function defAt(lines, i) {
  const m = /^([ \t]*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(lines[i] || '');
  if (!m) return null;
  const end = blockEnd(lines, i);
  const headEnd = lines.slice(i, end).findIndex(x => /\)\s*(?:->[^:]*)?:\s*(?:#.*)?$/.test(x));
  const h = i + Math.max(1, headEnd + 1);
  return { name: m[2], sig: lines.slice(i, h).join('\n'), body: lines.slice(h, end).join('\n'), end };
}
const decoName = (d) => (String(d).match(/^@\s*([A-Za-z_][\w.]*)/) || [])[1] || null;
const depNames = (text) => [...String(text || '').matchAll(/(?:Depends|Security)\s*\(\s*(?:dependency\s*=\s*)?([A-Za-z_][\w.]*)/g)].map(m => m[1]);

const indexCache = new WeakMap();
/** Repo-level facts the routes of every file share (cached per index). */
function repoFacts(index) {
  if (indexCache.has(index)) return indexCache.get(index);
  const facts = { appHooks: [], loginMiddleware: false, drfDefault: false };
  for (const mod of index.mods.values()) {
    if (/['"]django\.contrib\.auth\.middleware\.LoginRequiredMiddleware['"]/.test(mod.text)) facts.loginMiddleware = true;
    if (/DEFAULT_PERMISSION_CLASSES['"]?\s*:\s*[[(][^\])]*(?:IsAuthenticated|IsAdminUser|DjangoModelPermissions)/.test(mod.text)) facts.drfDefault = true;
  }
  indexCache.set(index, facts);
  return facts;
}

/**
 * Entries (pushed into `authEntries` / `authUnmodelled`) and findings for the Python web routes of one file.
 * `existing` holds the findings analyzePoly already made for this file; `index` is the repository's Python index
 * (py-model.js buildPyIndex). The returned array has a non-enumerable `clearLines`: lines whose earlier
 * py/missing-auth finding this model shows to be gated.
 */
export function pythonRoutes(rel, text, { authEntries = null, authUnmodelled = null, existing = [], index = null } = {}) {
  const t = String(text || '');
  const flask = FLASK.test(t), fastapi = FASTAPI.test(t), django = DJANGO.test(t);
  const out = [];
  const clearLines = new Set();
  Object.defineProperty(out, 'clearLines', { value: clearLines, enumerable: false });
  if (!flask && !fastapi && !django) return out;
  const idx = index && index.get(rel) ? index : buildPyIndex([[rel, t]]);
  const mod = idx.get(rel);
  const facts = repoFacts(idx);
  const lines = t.split('\n');
  const flagged = new Set(existing.filter(f => /\/missing-auth$/.test(f.ruleId)).map(f => f.line));
  const push = (e) => {
    if (authEntries) authEntries.push({ file: rel, kind: 'route', ...e });
    if (e.state === 'unmodelled' && authUnmodelled) authUnmodelled.push({ file: rel, line: e.line, why: e.why });
  };

  // a callable used as a gate (dependency or decorator), read across files: { gate: true|false|'unresolved', why } or null (not about auth)
  const memo = new Map();
  function judgeCallable(fromRel, name, depth = 0) {
    const key = `${fromRel}|${name}`;
    if (memo.has(key)) return memo.get(key);
    memo.set(key, null);
    let res = null;
    const r = idx.resolve(fromRel, name);
    if (!r) res = AUTHISH.test(name) ? { gate: 'unresolved', why: `${name} could not be found in the scanned files, so whether it refuses a caller cannot be told` } : null;
    else if (r.kind === 'pkg') res = isKnownGate(r.pkg, r.name || name) ? { gate: true, why: `${name} comes from ${r.pkg}, an auth package whose ${String(r.name || name).split('.').pop()} refuses callers who are not signed in` } : AUTHISH.test(name) ? { gate: 'unresolved', why: `${name} comes from the package ${r.pkg}, which the scanner cannot read` } : null;
    else if (r.kind === 'def') {
      const g = depth > 3 ? { gate: false, why: 'its dependency chain is too deep to follow' } : bodyGates(r.item.body, { sig: r.item.sig, nested: (n) => judgeCallable(r.mod.rel, n, depth + 1) });
      // a def that is a decorator factory or wrapper keeps its whole text (the inner wrapper refuses)
      res = g.gate ? { gate: true, why: `${name}() (${r.mod.rel}:${r.item.line}) ${g.why}` } : (AUTHISH.test(name) || /\b(?:Depends|Security)\s*\(/.test(r.item.sig) || /token|credential|jwt|session/i.test(r.item.body)) ? { gate: false, why: `${name}() (${r.mod.rel}:${r.item.line}) is no gate: ${g.why}` } : null;
    } else if (r.kind === 'assign') {
      const v = r.item.value;
      if (/\b(?:OAuth2PasswordBearer|OAuth2AuthorizationCodeBearer|HTTPBearer|HTTPBasic|HTTPDigest|APIKey(?:Header|Query|Cookie)|OpenIdConnect)\s*\(/.test(v)) res = { gate: false, why: `${name} (${v.match(/\b\w+(?=\s*\()/)?.[0]}) only reads the credential from the request: nothing verifies it` };
      else if (/\b(?:HTTPBasicAuth|HTTPTokenAuth|HTTPDigestAuth|MultiAuth)\s*\(/.test(v)) res = /@\s*[\w.]+\.verify_(?:password|token)\b|\.verify_(?:password|token)\s*\(/.test(r.mod.text) ? { gate: true, why: `${name} is a flask_httpauth ${v.match(/\b\w+(?=\s*\()/)?.[0]} with a verify callback` } : { gate: false, why: `${name} is a flask_httpauth object with no verify_password / verify_token callback, so every caller fails open` };
      else res = AUTHISH.test(name) ? { gate: 'unresolved', why: `${name} is ${v.trim().slice(0, 50)}, which the scanner cannot read as a gate` } : null;
    } else if (r.kind === 'class') {
      const call = /def\s+__call__\s*\(([^)]*)\)[^\n]*:\n((?:[ \t]+[^\n]*\n?|\s*\n)*)/.exec(r.item.body);
      const g = call ? bodyGates(call[2], { sig: call[1] }) : { gate: false, why: 'it has no __call__' };
      res = g.gate ? { gate: true, why: `${name}.__call__ ${g.why}` } : AUTHISH.test(name) ? { gate: false, why: `${name} is no gate: ${g.why}` } : null;
    } else if (r.kind === 'module') res = null;
    memo.set(key, res);
    return res;
  }
  /** Data touched by a body or by a helper it calls (one level, across files). */
  function touches(body) {
    if (DATA.test(body)) return { data: true, via: null };
    let unknown = null;
    for (const cm of String(body).matchAll(/(?<![\w.'"])([A-Za-z_][\w.]*)\s*\(/g)) {
      const nm = cm[1];
      if (SAFE_CALLS.has(nm) || SAFE_OBJ.test(nm) || /^(?:if|for|while|return|not|and|or|in|lambda|await|yield|print|super|self\.\w+)$/.test(nm)) continue;
      const r = idx.resolve(rel, nm);
      if (r?.kind === 'def') { if (DATA.test(r.item.body)) return { data: true, via: `${nm}() in ${r.mod.rel}` }; continue; }
      if (r?.kind === 'class') continue;
      if (r?.kind === 'pkg' && /^(?:flask|fastapi|starlette|django\.(?:http|shortcuts|urls)|json|datetime|time|logging|math|uuid|pydantic|typing)\b/.test(r.pkg)) continue;
      unknown = unknown || nm;
    }
    return { data: false, unknown };
  }
  // round 29 (ruling 2): a gated route is authz-unknown when it names a record by a path id and nothing ties it to the caller
  // round 30 (ruling 1): which dependencies name the caller, and which helpers refuse
  const RETURNS_PRINCIPAL = /\breturn\s+[^\n]*\b(?:user|principal|claims|identity|account|payload|member|caller|current_user|me)\b/i;
  const isAuthDep = (provider, param) => {
    if (!provider) return !RESOURCE_DEP.test(param);
    const j = judgeCallable(rel, provider);
    if (j?.gate === true) return true;
    const r = idx.resolve(rel, provider);
    if (r?.kind === 'def') return RETURNS_PRINCIPAL.test(r.item.body) && !RESOURCE_DEP.test(provider);
    if (r?.kind === 'class' || r?.kind === 'assign') return false;
    return CALLERISH_DEP.test(provider) && !RESOURCE_DEP.test(provider);
  };
  const refusingHelper = (name) => { const r = idx.resolve(rel, name); return r?.kind === 'def' && REFUSES.test(r.item.body); };
  const roleDeps = (names) => names.some(nm => { const r = idx.resolve(rel, nm); return r?.kind === 'def' && ROLE_CHECK.test(r.item.body); });
  const gatedOrAuthz = (e, where, gateWhy, def, gates = [], depNamesUsed = []) => {
    const az = def ? idorOf({ body: def.body, sig: def.sig, params: pathParams(e.path), gates: roleDeps(depNamesUsed) ? [...gates, '@roles_required'] : gates, isAuthDep, refusingHelper }) : null;
    if (az) return push({ ...e, state: 'authz-unknown', why: `${where}: ${authzWhy(az, gateWhy)}` });
    push({ ...e, state: 'gated', why: `${where}: ${gateWhy}` });
  };
  const ungated = (line, method, path, where, def, bind, span, fakeWhy) => {
    if (!def) return push({ line, method, path, state: 'unmodelled', why: `${where}: its view function could not be found in this file, so access control was not assessed`, bind, span });
    const tch = touches(def.body);
    const fake = fakeWhy ? ` (${fakeWhy})` : '';
    if (tch.data) {
      push({ line, method, path, state: 'gap', why: `${where}: no gate that refuses the caller${fake}, and its view ${def.name}() ${tch.via ? `calls ${tch.via}, which reads or changes a data store` : 'reads or changes a data store'}`, bind, span });
      if (!flagged.has(line)) out.push({ ruleId: 'py/missing-auth', severity: 'high', line, col: 1, snippet: (lines[line - 1] || '').trim().slice(0, 200),
        message: `Python route ${method} ${path} (${def.name}()) reads or changes data and no gate refuses the caller${fake}: any caller reaches it.` });
      return;
    }
    if (tch.unknown) return push({ line, method, path, state: 'unknown', why: `${where}: no gate${fake}; its view calls ${tch.unknown}(), which the scanner cannot read, so whether it touches protected data cannot be told`, bind, span });
    push({ line, method, path, state: 'public', why: `${where}: no gate${fake}, and its view ${def.name}() reads no data store and calls only code the scanner can read`, bind, span });
  };

  // ── Flask / FastAPI ──
  if (flask || fastapi) {
    // FastAPI router / app objects with dependencies=[...] (in this file), and include_router(..., dependencies=[...])
    const objDeps = new Map();
    for (const [name, a] of mod.assigns) if (/\b(?:FastAPI|APIRouter)\s*\(/.test(a.value)) { const d = depNames((a.value.match(/dependencies\s*=\s*\[([\s\S]*?)\]/) || [])[1]); if (d.length) objDeps.set(name, d); }
    for (const m of t.matchAll(/\.include_router\s*\(\s*([A-Za-z_][\w.]*)([\s\S]*?)\)\s*$/gm)) { const d = depNames((m[2].match(/dependencies\s*=\s*\[([\s\S]*?)\]/) || [])[1]); if (d.length) objDeps.set(m[1].split('.').pop(), [...(objDeps.get(m[1].split('.').pop()) || []), ...d]); }
    // Flask before_request hooks: here, and app-wide hooks in any module
    const flaskApps = new Set([...mod.assigns].filter(([, a]) => /\bFlask\s*\(/.test(a.value)).map(([n]) => n));
    const hooks = [];
    for (const [, d] of mod.defs) for (const deco of d.decorators) { const m = deco.match(/^@\s*([A-Za-z_]\w*)\.(before_request|before_app_request)\b/); if (m) hooks.push({ obj: m[1], app: m[2] === 'before_app_request' || flaskApps.has(m[1]), def: d }); }
    for (const m of t.matchAll(/\b([A-Za-z_]\w*)\.(before_request|before_app_request)\s*\(\s*([A-Za-z_]\w*)\s*\)/g)) { const d = mod.defs.get(m[3]); if (d) hooks.push({ obj: m[1], app: m[2] === 'before_app_request' || flaskApps.has(m[1]), def: d }); }
    if (flask) for (const other of idx.mods.values()) if (other.rel !== rel && /^\s*(?:from\s+flask\b|import\s+flask\b)/m.test(other.text)) {
      const apps = new Set([...other.assigns].filter(([, a]) => /\bFlask\s*\(/.test(a.value)).map(([n]) => n));
      for (const [, d] of other.defs) for (const deco of d.decorators) { const m = deco.match(/^@\s*([A-Za-z_]\w*)\.(before_request|before_app_request)\b/); if (m && (m[2] === 'before_app_request' || apps.has(m[1]))) hooks.push({ obj: m[1], app: true, def: d, file: other.rel }); }
    }
    const hookJudged = hooks.map(h => {
      const g = bodyGates(h.def.body);
      const exempt = new Set([...h.def.body.split('\n').filter(l => /request\.(?:endpoint|path|url_rule|blueprint)/.test(l)).join('\n').matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1]));
      return { ...h, ...g, exempt };
    });
    const judge = (line, method, path, def, decorators, obj, how, span) => {
      const where = `${method} ${path} (${how})`;
      const bind = bindOf(method, path, decorators.join('\n'), def ? def.sig + '\n' + def.body : '');
      const reasons = [];
      // decorators (Flask gates, custom decorators) and FastAPI dependencies
      const cands = [];
      for (const d of decorators) { if (IGNORE_DECOR.test(d)) continue; const nm = decoName(d); if (nm) cands.push({ nm, kind: 'decorator' }); for (const dn of depNames((d.match(/dependencies\s*=\s*\[([\s\S]*?)\]/) || [])[1])) cands.push({ nm: dn, kind: 'dependency' }); }
      if (def) for (const dn of depNames(def.sig)) cands.push({ nm: dn, kind: 'dependency' });
      for (const dn of objDeps.get(obj) || []) cands.push({ nm: dn, kind: `dependency of ${obj}` });
      let unresolved = null;
      for (const c of cands) {
        const j = judgeCallable(rel, c.nm);
        if (!j) continue;
        if (j.gate === true) { clearLines.add(line); return gatedOrAuthz({ line, method, path, bind, span }, where, `${c.kind} ${j.why}`, def, decorators, cands.map(x => x.nm)); }
        if (j.gate === 'unresolved') unresolved = unresolved || j.why; else reasons.push(j.why);
      }
      const name = def?.name;
      for (const h of hookJudged) {
        if (!(h.app || h.obj === obj)) continue;
        if (h.exempt.has(path) || (name && (h.exempt.has(name) || [...h.exempt].some(x => x.endsWith(`.${name}`))))) { reasons.push(`the before_request hook ${h.def.name}() exempts it`); continue; }
        if (h.gate) { clearLines.add(line); return gatedOrAuthz({ line, method, path, bind, span }, where, `the before_request hook ${h.def.name}()${h.file ? ` (${h.file})` : ''} ${h.why}`, def, decorators); }
        reasons.push(`the before_request hook ${h.def.name}() is no gate: ${h.why}`);
      }
      if (unresolved) return push({ line, method, path, state: 'unresolved-gate', why: `${where}: ${unresolved}`, bind, span });
      ungated(line, method, path, where, def, bind, span, reasons.join('; ') || null);
    };
    for (let i = 0; i < lines.length; i++) {
      const m = DECOR.exec(lines[i]);
      if (!m) continue;
      const verb = m[3], path = m[5], rest = m[6] || '';
      const decorators = [];
      let k = i; while (k > 0 && /^\s*@/.test(lines[k - 1])) { k--; decorators.push(lines[k].trim()); }
      let j = i + 1; while (j < lines.length && (/^\s*@/.test(lines[j]) || lines[j].trim() === '')) { if (/^\s*@/.test(lines[j])) decorators.push(lines[j].trim()); j++; }
      decorators.push(lines[i].trim());
      const def = defAt(lines, j);
      let methods = [verb.toUpperCase()];
      if (verb === 'route' || verb === 'api_route') {
        const ms = rest.match(/methods\s*=\s*[[(]([^\])]*)[\])]/);
        methods = ms ? [...ms[1].matchAll(/['"](\w+)['"]/g)].map(x => x[1].toUpperCase()) : ['GET'];
        if (!methods.length) methods = ['GET'];
      }
      const span = [k + 1, def ? def.end : j + 1];
      for (const method of methods) judge(i + 1, method, path, def, decorators, m[2].split('.').pop(), `${m[2]}.${verb} in ${rel}`, span);
    }
    // app.add_url_rule('/path', view_func=fn, methods=[...])
    for (const m of t.matchAll(/\b([A-Za-z_][\w.]*)\s*\.\s*add_url_rule\s*\(\s*[rbu]*(['"])(.*?)\2([^)]*)\)/g)) {
      const line = lineOf(t, m.index);
      const wrapped = m[4].match(/view_func\s*=\s*([A-Za-z_][\w.]*)\s*\(\s*([A-Za-z_][\w.]*)\s*\)/);
      const fn = wrapped ? wrapped[2] : (m[4].match(/view_func\s*=\s*([A-Za-z_][\w.]*)/) || m[4].match(/,\s*[^,=]*,\s*([A-Za-z_][\w]*)/) || [])[1];
      const di = fn ? lines.findIndex(l => new RegExp(`^\\s*(?:async\\s+)?def\\s+${fn.split('.').pop()}\\s*\\(`).test(l)) : -1;
      const def = di >= 0 ? defAt(lines, di) : null;
      const decorators = []; if (di > 0) for (let k = di - 1; k >= 0 && /^\s*@/.test(lines[k]); k--) decorators.push(lines[k].trim());
      if (wrapped) decorators.push(`@${wrapped[1]}`);
      const ms = m[4].match(/methods\s*=\s*[[(]([^\])]*)[\])]/);
      const methods = ms ? [...ms[1].matchAll(/['"](\w+)['"]/g)].map(x => x[1].toUpperCase()) : ['GET'];
      for (const method of methods.length ? methods : ['GET']) judge(line, method, m[3], def, decorators, m[1].split('.').pop(), `${m[1]}.add_url_rule in ${rel}`, [line, line]);
    }
  }

  // ── Django ──
  if (django) {
    const DJ_MIXIN = /\b(?:LoginRequiredMixin|PermissionRequiredMixin|UserPassesTestMixin|StaffuserRequiredMixin|SuperuserRequiredMixin|GroupRequiredMixin)\b/;
    const viewGate = (vr, depth = 0) => {
      if (!vr || depth > 3) return null;
      if (vr.kind === 'def') {
        if (vr.item.decorators.some(d => /login_not_required/.test(d))) return { gate: false, why: 'it is marked login_not_required' };
        for (const d of vr.item.decorators) {
          const nm = decoName(d); if (!nm || IGNORE_DECOR.test(d)) continue;
          if (/permission_classes/.test(nm)) { if (!/AllowAny/.test(d)) return { gate: true, why: `${d.slice(0, 60)}` }; continue; }
          const j = judgeCallable(vr.mod.rel, nm); if (j?.gate === true) return { gate: true, why: `${d.slice(0, 60)}: ${j.why}` };
          if (j?.gate === 'unresolved') return { gate: 'unresolved', why: j.why };
        }
        if (facts.drfDefault && vr.item.decorators.some(d => /^@\s*api_view\b/.test(d))) return { gate: true, why: 'a DRF view under DEFAULT_PERMISSION_CLASSES that require a signed-in caller' };
        return null;
      }
      if (vr.kind === 'class') {
        const c = vr.item;
        if (c.bases.some(b => DJ_MIXIN.test(b))) return { gate: true, why: `${c.name} uses ${c.bases.find(b => DJ_MIXIN.test(b))}` };
        if (c.decorators.some(d => /method_decorator\s*\(\s*(?:login_required|permission_required|user_passes_test|staff_member_required)/.test(d))) return { gate: true, why: `${c.name} is wrapped with ${c.decorators.find(d => /method_decorator/.test(d)).slice(0, 60)}` };
        const pc = c.body.match(/^\s*permission_classes\s*=\s*([^\n]+)/m);
        if (pc) return /AllowAny/.test(pc[1]) && !/IsAuthenticated|IsAdminUser|Permission/.test(pc[1].replace('AllowAny', '')) ? { gate: false, why: 'its permission_classes allow anyone' } : { gate: true, why: `permission_classes = ${pc[1].trim().slice(0, 60)}` };
        if (facts.drfDefault && c.bases.some(b => /APIView|ViewSet|GenericAPIView|ListAPIView|RetrieveAPIView/.test(b))) return { gate: true, why: 'a DRF view under DEFAULT_PERMISSION_CLASSES that require a signed-in caller' };
        for (const b of c.bases) { const br = idx.resolve(vr.mod.rel, b); if (br?.kind === 'class') { const g = viewGate(br, depth + 1); if (g?.gate === true) return { gate: true, why: `${c.name} inherits from ${b}: ${g.why}` }; } }
        return null;
      }
      return null;
    };
    // round 29 (ruling 2): a gated Django view that names a record by a path id with nothing tying it to the caller
    const djGated = (e, where, gateWhy, vr) => {
      const params = pathParams(e.path);
      let az = null;
      if (vr.kind === 'def') az = idorOf({ body: vr.item.body, sig: vr.item.sig, params, gates: [...vr.item.decorators, gateWhy], refusingHelper: (nm) => { const r = idx.resolve(vr.mod.rel, nm); return r?.kind === 'def' && REFUSES.test(r.item.body); } });
      else if (vr.kind === 'class' && params.length) {
        const c = vr.item;
        const detail = c.bases.some(b => /(?:Detail|Update|Delete|Edit)View\b|Retrieve\w*APIView|Destroy\w*APIView|Update\w*APIView|ModelViewSet\b|GenericViewSet\b/.test(b));
        const model = (c.body.match(/^\s*(model|queryset)\s*=\s*([^\n]+)/m) || []);
        const scoped = /def\s+get_(?:queryset|object)\s*\([\s\S]*?(?:request\.user|self\.request\.user|current_user)/.test(c.body) || /request\.user/.test(model[2] || '');
        const role = [...c.bases, ...c.decorators, c.body.match(/^\s*permission_classes\s*=\s*([^\n]+)/m)?.[1] || '', gateWhy].some(x => ROLE_GATE.test(String(x)));
        if (detail && model[1] && !scoped && !role) az = { param: params[0], call: `${c.name} (${model[1]} = ${model[2].trim().slice(0, 40)})` };
      }
      if (az) return push({ ...e, state: 'authz-unknown', why: `${where}: ${authzWhy(az, gateWhy)}` });
      push({ ...e, state: 'gated', why: `${where}: ${gateWhy}` });
    };
    for (const m of t.matchAll(/(?<![\w.])(path|re_path|url)\s*\(\s*[rbu]*(['"])(.*?)\2\s*,\s*([^\n]+)/g)) {
      const line = lineOf(t, m.index);
      let view = m[4].trim().replace(/,\s*name\s*=.*$/, '').replace(/,\s*(?:kwargs\s*=)?\{.*$/, '').replace(/\),?\s*$/, ')').replace(/,\s*$/, '');
      if (/^include\s*\(/.test(view)) continue;   // the included urls.py lists its own routes
      // balance: path('x/', views.f) leaves "views.f)" — drop the call's own closing bracket
      let depth = 0; let cut = view.length; for (let i = 0; i < view.length; i++) { const c = view[i]; if (c === '(') depth++; else if (c === ')') { if (depth === 0) { cut = i; break; } depth--; } } view = view.slice(0, cut).trim();
      const bind = bindOf('ALL', m[3], view);
      const where = `Django ${m[1]}('${m[3]}', ${view.slice(0, 60)}) in ${rel}`;
      let wrapGate = null;
      const wm = view.match(/^([A-Za-z_][\w.]*)\s*\((?:[^()]|\([^()]*\))*?\)?\s*\(?\s*([A-Za-z_][\w.]*(?:\.as_view\s*\([^)]*\))?)\s*\)$/);
      let target = view;
      if (wm && !/\.as_view$/.test(wm[1])) { const j = judgeCallable(rel, wm[1]); if (j?.gate === true) wrapGate = `${wm[1]}(...) ${j.why}`; target = wm[2]; }
      const name = target.replace(/\.as_view\s*\([^)]*\)$/, '');
      const vr = idx.resolve(rel, name);
      const span = [line, line];
      if (wrapGate) { push({ line, method: 'ALL', path: m[3], state: 'gated', why: `${where}: ${wrapGate}`, bind, span }); continue; }
      if (!vr || (vr.kind !== 'def' && vr.kind !== 'class')) {
        if (facts.loginMiddleware) { push({ line, method: 'ALL', path: m[3], state: 'gated', why: `${where}: MIDDLEWARE has django.contrib.auth.middleware.LoginRequiredMiddleware, which refuses callers who are not signed in`, bind, span }); continue; }
        push({ line, method: 'ALL', path: m[3], state: 'unmodelled', why: `${where}: the view ${name} could not be found in the scanned files, so access control was not assessed`, bind, span });
        continue;
      }
      const vbind = bindOf('ALL', m[3], view, vr.item.text || vr.item.body || '');
      const g = viewGate(vr);
      if (g?.gate === true) { djGated({ line, method: 'ALL', path: m[3], bind: vbind, span }, where, g.why, vr); continue; }
      if (g?.gate === 'unresolved') { push({ line, method: 'ALL', path: m[3], state: 'unresolved-gate', why: `${where}: ${g.why}`, bind: vbind, span }); continue; }
      if (facts.loginMiddleware && !(g && g.gate === false)) { djGated({ line, method: 'ALL', path: m[3], bind: vbind, span }, where, 'MIDDLEWARE has django.contrib.auth.middleware.LoginRequiredMiddleware', vr); continue; }
      const body = vr.kind === 'def' ? vr.item.body : vr.item.body;
      const data = DATA.test(body) || (vr.kind === 'class' && /^\s*(?:model|queryset)\s*=/m.test(body));
      if (data) {
        push({ line, method: 'ALL', path: m[3], state: 'gap', why: `${where}: the view ${name} (${vr.mod.rel}) has no login decorator, mixin or permission class, and it reads or changes a data store`, bind: vbind, span });
        out.push({ ruleId: 'py/missing-auth', severity: 'high', line, col: 1, snippet: (lines[line - 1] || '').trim().slice(0, 200), message: `Django route '${m[3]}' (${name}) reads or changes data and no login decorator, mixin or permission class refuses the caller: any caller reaches it.` });
      } else push({ line, method: 'ALL', path: m[3], state: 'unknown', why: `${where}: the view ${name} has no gate and reads no data store the scanner recognises`, bind: vbind, span });
    }
  }
  return out;
}
