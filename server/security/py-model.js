// A small text model of a repository's Python modules (round 28, ruling 2): top-level functions and classes with their
// decorators and bodies, imports, and module-level assignments, plus resolution of a name used in one module to the
// definition it imports. py-routes.js uses it to judge FastAPI dependencies, Flask decorators and before_request hooks,
// and Django views under the same "the result must gate" rule as JavaScript gates. Pure text: no target code runs.
import { posix } from 'node:path';

const ind = (l) => l.match(/^[ \t]*/)[0].length;
/** The end (exclusive line index) of the block that starts with the header at line i (indented deeper than it). */
export function blockEnd(lines, i) {
  const base = ind(lines[i] || '');
  let j = i + 1;
  // a header can span lines (open brackets): skip to the line that ends with ':'
  let depth = 0;
  for (let k = i; k < lines.length; k++) {
    for (const c of lines[k].replace(/(['"]).*?\1/g, '')) { if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--; }
    if (depth <= 0) { j = k + 1; break; }
  }
  while (j < lines.length && (lines[j].trim() === '' || ind(lines[j]) > base)) j++;
  while (j > i + 1 && lines[j - 1].trim() === '') j--;
  return j;
}

/** Parse one module: { rel, lines, defs, classes, imports, assigns }. */
export function pyParse(rel, text) {
  const lines = String(text || '').split('\n');
  const defs = new Map(), classes = new Map(), imports = new Map(), assigns = new Map();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (ind(l) !== 0) continue;
    let m;
    if ((m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(l))) {
      const end = blockEnd(lines, i);
      const decorators = []; for (let k = i - 1; k >= 0 && /^\s*@/.test(lines[k]); k--) decorators.unshift(lines[k].trim());
      const headEnd = lines.slice(i, end).findIndex(x => /\)\s*(?:->[^:]*)?:\s*(?:#.*)?$/.test(x));
      const sig = lines.slice(i, i + Math.max(1, headEnd + 1)).join('\n');
      defs.set(m[1], { name: m[1], line: i + 1, decorators, sig, body: lines.slice(i + Math.max(1, headEnd + 1), end).join('\n'), text: lines.slice(i, end).join('\n') });
      i = end - 1; continue;
    }
    if ((m = /^class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/.exec(l))) {
      const end = blockEnd(lines, i);
      const decorators = []; for (let k = i - 1; k >= 0 && /^\s*@/.test(lines[k]); k--) decorators.unshift(lines[k].trim());
      classes.set(m[1], { name: m[1], line: i + 1, decorators, bases: String(m[2] || '').split(',').map(s => s.trim()).filter(Boolean), body: lines.slice(i + 1, end).join('\n') });
      i = end - 1; continue;
    }
    if ((m = /^from\s+(\.*[\w.]*)\s+import\s+\(?\s*([^#]+)/.exec(l))) {
      let names = m[2];
      if (/\(\s*$/.test(l) || (l.includes('(') && !l.includes(')'))) { let k = i + 1; while (k < lines.length && !lines[k].includes(')')) names += ',' + lines[k++]; if (k < lines.length) names += ',' + lines[k]; }
      for (const part of names.replace(/[()]/g, '').split(',')) {
        const pm = part.trim().match(/^([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
        if (pm) imports.set(pm[2] || pm[1], { from: m[1], name: pm[1] });
      }
      continue;
    }
    if ((m = /^import\s+(.+)$/.exec(l))) {
      for (const part of m[1].split(',')) { const pm = part.trim().match(/^([\w.]+)(?:\s+as\s+([A-Za-z_]\w*))?$/); if (pm) imports.set(pm[2] || pm[1].split('.')[0], { from: pm[2] ? pm[1] : pm[1].split('.')[0], name: null }); }
      continue;
    }
    if ((m = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)\s*(.+)$/.exec(l))) {
      let val = m[2]; let k = i;
      let depth = 0; for (const c of val) { if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--; }
      while (depth > 0 && k + 1 < lines.length) { k++; val += '\n' + lines[k]; for (const c of lines[k]) { if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--; } }
      assigns.set(m[1], { name: m[1], line: i + 1, value: val });
    }
  }
  return { rel, lines, defs, classes, imports, assigns, text: String(text || '') };
}

/** A repository-wide index of Python modules with name resolution across imports. */
export function buildPyIndex(entries) {
  const mods = new Map();
  for (const [rel, text] of entries) { try { mods.set(rel, pyParse(rel, text)); } catch { /* unreadable: left out */ } }
  const rels = [...mods.keys()];
  const modFile = (fromRel, spec) => {
    const dots = (spec.match(/^\.*/) || [''])[0].length;
    const rest = spec.slice(dots).split('.').filter(Boolean).join('/');
    const cands = [];
    if (dots) {
      let dir = posix.dirname(fromRel); for (let k = 1; k < dots; k++) dir = posix.dirname(dir);
      const b = dir === '.' ? rest : (rest ? `${dir}/${rest}` : dir);
      cands.push(`${b}.py`, `${b}/__init__.py`);
    } else if (rest) {
      cands.push(`${rest}.py`, `${rest}/__init__.py`);
      for (const r of rels) if (r.endsWith(`/${rest}.py`) || r.endsWith(`/${rest}/__init__.py`)) cands.push(r);
    }
    return cands.map(c => c.replace(/^\.\//, '')).find(c => mods.has(c)) || null;
  };
  /**
   * What `name` (a bare or dotted name) used in module `rel` refers to: { kind: 'def'|'class'|'assign', mod, item },
   * { kind: 'module', mod }, { kind: 'pkg', pkg, name } for a package outside the repository, or null.
   */
  function resolve(rel, name, depth = 0) {
    const m = mods.get(rel);
    if (!m || depth > 4 || !name) return null;
    const [head, ...tail] = String(name).split('.');
    if (!tail.length) {
      if (m.defs.has(head)) return { kind: 'def', mod: m, item: m.defs.get(head) };
      if (m.classes.has(head)) return { kind: 'class', mod: m, item: m.classes.get(head) };
    }
    const imp = m.imports.get(head);
    if (imp) {
      if (imp.name) {           // from X import head
        const f = modFile(rel, imp.from);
        if (!f) {
          const sub = modFile(rel, `${imp.from}.${imp.name}`.replace(/^(\.+)\./, '$1'));   // from . import views
          if (sub) return tail.length ? resolve(sub, tail.join('.'), depth + 1) : { kind: 'module', mod: mods.get(sub) };
          return { kind: 'pkg', pkg: imp.from, name: [imp.name, ...tail].join('.') };
        }
        if (mods.get(f).defs.has(imp.name) || mods.get(f).classes.has(imp.name) || mods.get(f).imports.has(imp.name) || mods.get(f).assigns.has(imp.name)) return resolve(f, [imp.name, ...tail].join('.'), depth + 1);
        const sub = modFile(rel, `${imp.from}${imp.from.endsWith('.') ? '' : '.'}${imp.name}`);
        if (sub) return tail.length ? resolve(sub, tail.join('.'), depth + 1) : { kind: 'module', mod: mods.get(sub) };
        return null;
      }
      const f = modFile(rel, imp.from);   // import X as head
      if (!f) return { kind: 'pkg', pkg: imp.from, name: tail.join('.') };
      return tail.length ? resolve(f, tail.join('.'), depth + 1) : { kind: 'module', mod: mods.get(f) };
    }
    if (!tail.length && m.assigns.has(head)) return { kind: 'assign', mod: m, item: m.assigns.get(head) };
    return null;
  }
  return { mods, resolve, get: (rel) => mods.get(rel) || null };
}

// ── what a gate is ──────────────────────────────────────────────────────────────────────────────────────────────────
/** A line or block that refuses the request. */
export const REFUSES = /\braise\b|\babort\s*\(|\breturn\b[^\n]*\b(?:40[13])\b|\bredirect\s*\(\s*url_for\s*\(\s*['"][\w.]*log_?in|\.unauthorized\s*\(|\bPermissionDenied\b|\bHttpResponseForbidden\b|\bredirect_to_login\s*\(|\bHTTP_40[13]\w*/;
/** Words that make a condition about who the caller is. */
const CRED = /\b(?:token|cred\w*|user|current_user|session|auth\w*|password|passwd|api_?key|key|secret|bearer|jwt|claims|payload|principal|identity|is_authenticated|is_active|is_staff|is_superuser|has_perm\w*|role\w*|scopes?|headers)\b/i;
/** A call that verifies a credential (a signature, a password, a constant-time compare). */
const VERIFY = /\bjwt\.decode\s*\(|\bjose\.jwt\.decode\s*\(|\.decode_token\s*\(|\bdecode_\w*token\s*\(|\bverify\w*\s*\(|\.verify\s*\(|\bcheck_password(?:_hash)?\s*\(|\bauthenticate\w*\s*\(|\bcompare_digest\s*\(|\bvalidate_\w*token\s*\(|\bverify_id_token\s*\(|\bload_user\w*\s*\(|\bget_user\w*\s*\(/;
/** jwt.decode that does not check the signature. */
const NO_VERIFY = /verify_signature['"]?\s*[:=]\s*False|verify\s*=\s*False|algorithms\s*=\s*\[\s*['"]none['"]/i;

/**
 * Does this function body refuse a caller whose credential does not verify? `nested(name)` answers the same for a
 * dependency the body itself depends on (a FastAPI dependency chain). Returns { gate: true, why } or { gate: false, why }.
 */
export function bodyGates(body, { sig = '', nested = () => null } = {}) {
  const b = String(body || '');
  // a dependency of this dependency that gates makes this one gate too (get_current_active_user -> get_current_user)
  for (const dm of String(sig).matchAll(/(?:Depends|Security)\s*\(\s*([A-Za-z_][\w.]*)/g)) { const r = nested(dm[1]); if (r?.gate) return { gate: true, why: `it depends on ${dm[1]}(), which ${r.why}` }; }
  if (!REFUSES.test(b)) return { gate: false, why: 'it never refuses a caller (no raise, abort or 401/403 answer)' };
  if (NO_VERIFY.test(b)) return { gate: false, why: 'it decodes the token without checking its signature (verify_signature False), so a forged token passes' };
  const lines = b.split('\n');
  // try: <verify> ... except ...: <refuse>
  const tryVerified = /\btry\s*:[\s\S]*?(?:jwt\.decode|decode_\w*token|verify\w*\s*\(|\.verify\s*\(|authenticate\w*\s*\(|validate_\w*token|verify_id_token)[\s\S]*?\bexcept\b[^\n]*:\s*(?:\n[ \t]+[^\n]*)*?\n?[ \t]*(?:raise|abort\s*\(|return\b[^\n]*40[13])/.test(b);
  if (tryVerified) return { gate: true, why: 'it verifies the credential inside try and refuses in except' };
  // if <condition about the caller>: <refuse>
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:if|elif)\s+(.+?):\s*(.*)$/.exec(lines[i]);
    if (!m || !CRED.test(m[1])) continue;
    const then = m[2].trim() ? m[2] : lines.slice(i + 1, blockEnd(lines, i)).join('\n');
    if (REFUSES.test(then)) {
      if (/\bnot\b|!=|\bis\s+None\b|==\s*None|\bnot\s+in\b|<|>/.test(m[1]) || VERIFY.test(m[1])) return { gate: true, why: `it refuses when ${m[1].trim().slice(0, 80)}` };
    }
  }
  if (VERIFY.test(b) && /\braise\b/.test(b) && !/\bexcept\b[^\n]*:\s*\n\s*(?:pass|return\s+None)\b/.test(b)) return { gate: true, why: 'it verifies the credential and raises when it does not verify' };
  return { gate: false, why: 'it refuses only for reasons unrelated to who the caller is' };
}

/** Packages whose decorators and dependencies gate by their documented contract. */
export const KNOWN_GATE = [
  { pkg: /^flask_login$/, names: /^(?:login_required|fresh_login_required)$/ },
  { pkg: /^flask_jwt_extended$/, names: /^(?:jwt_required|fresh_jwt_required|jwt_refresh_token_required|verify_jwt_in_request)$/ },
  { pkg: /^flask_security(?:_too)?(?:\.\w+)?$/, names: /^(?:login_required|auth_required|roles_required|roles_accepted|permissions_required|permissions_accepted|auth_token_required|http_auth_required)$/ },
  { pkg: /^flask_praetorian$/, names: /^(?:auth_required|roles_required|roles_accepted)$/ },
  { pkg: /^django\.contrib\.auth\.decorators$/, names: /^(?:login_required|permission_required|user_passes_test)$/ },
  { pkg: /^django\.contrib\.admin\.views\.decorators$/, names: /^staff_member_required$/ },
  { pkg: /^fastapi_users$|^fastapi_users\./, names: /.*/ },
  { pkg: /^fastapi_jwt_auth$|^fastapi_jwt$|^fastapi_auth0$|^fastapi_azure_auth$/, names: /.*/ },
];
export const isKnownGate = (pkg, name) => KNOWN_GATE.some(k => k.pkg.test(String(pkg || '')) && k.names.test(String(name || '').split('.').pop()));
/** A name that reads like an auth dependency or decorator (used to tell an unreadable gate from a plain helper). */
export const AUTHISH = /(?:auth|login|logged|user|token|jwt|session|permission|role|admin|staff|verify|principal|credential|protect|secur|guard|require)/i;
