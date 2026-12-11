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
import { prepare, matching, splitArgs, statementEnd } from './lexer.js';
import { posix } from 'node:path';

const IDENT = /^[A-Za-z_$][\w$]*$/;
export const CRED_READ = /(?:cookies\??\.(?:token|session|sid|jwt|auth\w*)|cookies\[['"](?:token|session|sid|jwt|auth\w*)['"]\]|headers\??\.authorization\b|headers\[['"]authorization['"]\]|headers\[['"]x-api-key['"]\]|\.get\s*\(\s*['"](?:authorization|x-api-key)['"]\s*\)|\.header\s*\(\s*['"](?:authorization|x-api-key)['"]\s*\)|req\.(?:user|principal)\b|req\.session\??\.user\b|ctx\.state\.user\b|request\.user\b)/i;
const VERIFIED_DIRECT = /req\.(?:user|principal)\b|req\.session\??\.user\b|ctx\.state\.user\b|request\.user\b/;
export const REJECTS_GATE = /(?:status\s*\(\s*40[13]\s*\)|sendStatus\s*\(\s*40[13]\s*\)|writeHead\s*\(\s*40[13]\b|\.code\s*\(\s*40[13]\s*\)|next\s*\(\s*new\s+\w*Error|next\s*\(\s*(?:createError|httpError|createHttpError|boom\.\w+)\s*\(\s*40[13]|throw\s+new\s+\w*Error|ctx\.throw\s*\(\s*40[13]|ctx\.status\s*=\s*40[13]|redirect\s*\(\s*(?:30\d\s*,\s*)?['"`][^'"`]*\b(?:login|signin|sign-in|auth)\b)/;
const REJECTS_CATCH = new RegExp(`${REJECTS_GATE.source}|next\\s*\\(\\s*[A-Za-z_$][\\w$]*\\s*\\)|throw\\b`);
const VERIFY_CALL = /(?:verify\w*|authenticate\w*|validate\w*(?:Token|Session|Key|User|Jwt)|introspect\w*|decodeAndVerify|checkToken|getSession|sessions?\.get|tokens?\.get|findSession\w*|lookupToken|jwtVerify)\s*\(/i;

/**
 * Review 2026-12-11 (held-out V7): reading req.user somewhere and rejecting something else somewhere is not a gate.
 * The rejecting `if` must test the credential itself (or a variable assigned from it): `if (!user) reject`,
 * `if (user == null) reject`, or `if (user) { ... } else { reject }`. Returns the test it found, or null.
 */
export function credentialGate(body) {
  const { flat } = prepare(body);
  // second review (heldout2 V7): `const token = req.headers.authorization; if (!token) 401` checks that SOME header was
  // sent, not who sent it. A holder counts only when the credential went through a call (verifyJwt(...),
  // sessions.get(...)); a direct test counts only for values an upstream auth step sets (req.user, req.principal).
  const holders = [];
  for (const m of body.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*([^;\n]+)/g)) if (CRED_READ.test(m[2]) && /[\w$\])]\s*\(/.test(m[2])) holders.push(m[1]);
  const credSrc = `(?:${VERIFIED_DIRECT.source}${holders.map(h => `|(?<![\\w$.])${h.replace(/\$/g, '\\$')}(?![\\w$])`).join('')})`;
  const NEG = new RegExp(`!\\s*\\(?\\s*${credSrc}|${credSrc}[\\w$.?]*\\s*===?\\s*(?:null|undefined)\\b`);
  const POS = new RegExp(`^\\s*${credSrc}[\\w$.?]*\\s*$`);
  const branch = (from) => {
    let s = from; while (/\s/.test(flat[s] || '')) s++;
    const e = flat[s] === '{' ? matching(flat, s) : statementEnd(flat, s);
    return { text: body.slice(s, e + 1), end: e < 0 ? body.length : e + 1 };
  };
  for (const m of flat.matchAll(/\bif\s*\(/g)) {
    const open = m.index + m[0].length - 1; const close = matching(flat, open);
    if (close < 0) continue;
    if (insideConditional(flat, m.index)) continue;
    const cond = body.slice(open + 1, close);
    const then = branch(close + 1);
    if (NEG.test(cond) && !/&&/.test(cond) && REJECTS_GATE.test(then.text)) return `if (${cond.trim().slice(0, 60)}) rejects`;
    if (POS.test(cond)) {
      const el = flat.slice(then.end).match(/^\s*else\b/);
      if (el && REJECTS_GATE.test(branch(then.end + el[0].length).text)) return `if (${cond.trim().slice(0, 60)}) { ... } else rejects`;
    }
  }
  // `req.user ? next() : res.sendStatus(401)`
  const tern = new RegExp(`${credSrc}[\\w$.?]*\\s*\\?\\s*next\\s*\\(\\s*\\)\\s*:\\s*([^;\\n]+)`).exec(body);
  if (tern && REJECTS_GATE.test(tern[1])) return 'a ternary on the verified caller calls next() or rejects';
  return null;
}

// heldout2 V8: a gate inside `if (req.headers.authorization) { ... }` is skipped when the header is absent
function enclosingOpen(flat, i) { let d = 0; for (let k = i - 1; k >= 0; k--) { if (flat[k] === '}') d++; else if (flat[k] === '{') { if (d === 0) return k; d--; } } return -1; }
function conditionalBrace(flat, brace) {
  let k = brace - 1; while (k >= 0 && /\s/.test(flat[k])) k--;
  if (/\belse$/.test(flat.slice(Math.max(0, k - 4), k + 1))) return true;
  if (flat[k] !== ')') return false;
  let d = 0; for (; k >= 0; k--) { if (flat[k] === ')') d++; else if (flat[k] === '(' && --d === 0) break; }
  return /\b(?:if|for|while|switch|catch)\s*$/.test(flat.slice(Math.max(0, k - 12), k));
}
function insideConditional(flat, i) { for (let b = enclosingOpen(flat, i); b > 0; b = enclosingOpen(flat, b)) if (conditionalBrace(flat, b)) return true; return false; }

/** Why this function body is an authentication gate, judged by what it does; null when it is not one. */
export function gateBehaviour(body) {
  const direct = credentialGate(body);
  if (direct) return direct;
  const { flat } = prepare(body);
  // try { ...verify(credential)...; next() } catch { reject }
  for (const m of flat.matchAll(/\btry\s*\{/g)) {
    const open = m.index + m[0].length - 1; const close = matching(flat, open);
    if (close < 0 || insideConditional(flat, m.index)) continue;
    const tryText = body.slice(open, close + 1);
    const c = flat.slice(close + 1).match(/^\s*catch\s*(?:\([^)]*\))?\s*\{/);
    if (!c) continue;
    const cOpen = close + 1 + c[0].length - 1; const cClose = matching(flat, cOpen);
    if (cClose < 0) continue;
    const catchText = body.slice(cOpen, cClose + 1);
    const verifies = VERIFY_CALL.test(tryText) && (CRED_READ.test(tryText) || /\b(?:token|bearer|jwt|session|cookie|apiKey|authorization)\b/i.test(tryText) || CRED_READ.test(body));
    if (verifies && REJECTS_CATCH.test(catchText)) return 'verifies the caller\'s credential inside try and rejects in catch';
  }
  // verify(token, key, (err, user) => { if (err) reject; ... })
  const cb = /(?:verify\w*|authenticate\w*)\s*\([^]*?\(\s*(err\w*|e|error)\b[^)]*\)\s*(?:=>)?\s*\{/i.exec(flat);
  if (cb) {
    const open = cb.index + cb[0].length - 1; const close = matching(flat, open);
    const inner = close > 0 ? body.slice(open, close + 1) : '';
    const iff = new RegExp(`if\\s*\\(\\s*${cb[1]}\\s*\\)\\s*(\\{[^}]*\\}|[^;\\n]+)`).exec(inner);
    if (iff && REJECTS_CATCH.test(iff[1]) && !insideConditional(flat, cb.index)) return 'the verify callback rejects when verification fails';
  }
  return null;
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
      return call ? { call: call[1], text: text.slice(i, statementEnd(flat, i)) } : null;
    }
    params = id[0]; }
  let k = after; while (/\s/.test(flat[k] || '')) k++;
  const ret = flat.slice(k).match(/^:\s*[^={;]+?(?==>|\{)/); if (ret) k += ret[0].length;
  while (/\s/.test(flat[k] || '')) k++;
  if (flat.slice(k, k + 2) === '=>') { k += 2; while (/\s/.test(flat[k] || '')) k++; }
  else if (!fnM) return null;
  if (flat[k] === '{') { const c = matching(flat, k); return { params, body: text.slice(k, c < 0 ? Math.min(text.length, k + 20000) : c + 1), start: k }; }
  const e = statementEnd(flat, k);
  return { params, body: text.slice(k, e), start: k };
}

/** name -> [{ file, params, body } | { file, call }]; plus each file's default export under '<default>'. */
export function definitionIndex(texts) {
  const defs = new Map();
  const put = (name, d) => { if (!defs.has(name)) defs.set(name, []); defs.get(name).push(d); };
  const re = /(?:^|[\s;(])(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|(?:^|[\s;])(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=(?![=>])|(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=(?![=>])|(?:^|[\s;])(module\.exports|export\s+default)\s*=?\s*(?=(?:async\b|function\b|\(|[A-Za-z_$][\w$]*\s*=>))/g;
  for (const [file, text] of texts) {
    if (text.length > 400_000) continue;
    const { flat } = prepare(text);
    let m; re.lastIndex = 0;
    while ((m = re.exec(flat))) {
      if (m[1]) { // function declaration
        const start = m.index + m[0].lastIndexOf('function');
        const f = functionAt(text, flat, start); if (f) { put(m[1], { file, ...f, at: m.index }); if (/export\s+default/.test(m[0])) put('<default>', { file, ...f, at: m.index }); }
        continue;
      }
      const name = m[2] || m[3] || '<default>';
      const f = functionAt(text, flat, m.index + m[0].length); if (f) put(name, { file, ...f, at: m.index });
    }
  }
  return defs;
}

const EXTS = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '/index.js', '/index.ts', '/index.mjs'];
function resolveModule(fromFile, spec, files) {
  if (!/^\.{1,2}\//.test(spec)) return null;
  const base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  for (const e of EXTS) if (files.has(base + e)) return base + e;
  const noExt = base.replace(/\.[cm]?[jt]sx?$/, '');
  for (const e of EXTS) if (files.has(noExt + e)) return noExt + e;
  return null;
}

/** local name -> { file|null, pkg|null, name: exported name | 'default' | '*' } for one file. */
function importsOf(file, text, files) {
  const out = new Map();
  const add = (local, spec, name) => { const f = resolveModule(file, spec, files); out.set(local, { file: f, pkg: f ? null : spec, name }); };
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
  return out;
}

// names that say "auth" — used ONLY for code the scanner cannot see (a package), and the result says so
export const AUTH_NAME = /(?:auth|jwt|passport|session|isAuthorized|isAuthenticated|authenticate|verifyToken|requireApiAuth|requireScope|requireLocal|requireOperator|guard|protect|permission|isAdmin|denyAll|checkToken|ensureLoggedIn|bearer|apiKey|login)/i;
export const STRICT_NAME = /(?:(?<![A-Za-z])(?:require|ensure|verify|check|must|is)[A-Za-z]*(?:Auth|Login|Token|Scope|Operator|Admin|User)[A-Za-z]*|authenticate\b|passport|authorize\b|expressJwt|jwt\s*\(|bearer|denyAll|isAuthorized|requireApiAuth|requireScopedApiAuth)/;
const FN_LITERAL = /^(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/;

/**
 * Build the model from the scanned texts (rel path -> text). Cheap enough for 700+ files: one regex pass per file.
 */
export function buildAuthModel(texts) {
  const files = new Set(texts.keys());
  const defs = definitionIndex(texts);
  const imports = new Map();
  for (const [file, text] of texts) if (text.length <= 400_000) imports.set(file, importsOf(file, text, files));
  const cache = new Map();

  const defIn = (name, file) => (defs.get(name) || []).filter(d => d.file === file);
  /** The definition a name refers to from `fromFile`, or null. */
  function resolveName(name, fromFile, depth = 0) {
    if (depth > 4) return null;
    const local = defIn(name, fromFile);
    if (local.length) return local[local.length - 1];
    const imp = imports.get(fromFile)?.get(name);
    if (imp) {
      if (!imp.file) return { pkg: imp.pkg };
      if (imp.name === 'default') return defIn('<default>', imp.file)[0] || null;
      if (imp.name === '*') return null;
      const there = defIn(imp.name, imp.file);
      if (there.length) return there[there.length - 1];
      return resolveName(imp.name, imp.file, depth + 1);
    }
    const all = defs.get(name) || [];
    return all.length === 1 ? all[0] : null;
  }
  /** A body that hands the request to another middleware: `return gate(...)(req, res, next)` or `gate(req, res, next)`. */
  function delegated(body, fromFile, depth) {
    if (depth > 3) return null;
    const { flat } = prepare(body);
    const re = /\(\s*req\w*\s*,\s*res\w*\s*,\s*next\w*\s*\)/g;
    let m;
    while ((m = re.exec(flat))) {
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
      if (j?.known && j.gate) return { known: true, gate: true, why: `hands the request to ${expr}, which ${j.why}`, file: j.file };
      if (!d || (j && !j.known)) { if (STRICT_NAME.test(expr) || AUTH_NAME.test(expr)) return { known: false, gate: true, strictName: STRICT_NAME.test(expr), why: `hands the request to ${expr}, judged by its name only (its code is not in the scanned folder)` }; }
    }
    return null;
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
    if (!why) { const del = delegated(d.body, d.file, depth); if (del) return del.known ? { ...del, file: del.file || d.file } : del; }
    return { known: true, gate: !!why, why, file: d.file };
  }
  function resolveMember(expr, fromFile) {
    const parts = expr.split('.');
    const imp = imports.get(fromFile)?.get(parts[0]);
    if (!imp) return null;
    if (!imp.file) return { pkg: imp.pkg };
    const there = defIn(parts[parts.length - 1], imp.file);
    return there.length ? there[there.length - 1] : null;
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
    if (FN_LITERAL.test(t)) {
      const why = gateBehaviour(t);
      const del = why ? null : delegated(t, fromFile, 0);
      res = del ? { ...del, why: `the inline middleware ${del.why}` } : { gate: !!why, known: true, why: why ? `the inline middleware ${why}` : 'the inline middleware never rejects a caller without a credential' };
    } else {
      const call = t.match(/^((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*(\()?/);
      const expr = call ? call[1] : t;
      const d = expr.includes('.') ? resolveMember(expr, fromFile) : resolveName(expr, fromFile);
      const j = judgeDef(d);
      if (j && j.known) {
        const where = j.file && j.file !== fromFile ? ` (${j.file})` : '';
        res = { gate: j.gate, known: true, why: j.gate ? `${expr}${where} ${j.why}` : `${expr}${where} never rejects a caller who has no verified credential` };
      } else {
        const named = AUTH_NAME.test(t) || STRICT_NAME.test(t);
        res = { gate: named, known: false, strictName: STRICT_NAME.test(t), why: named ? `${expr} is judged by its name only: its code is not in the scanned folder${j?.pkg ? ` (package ${j.pkg})` : ''}` : null };
      }
    }
    cache.set(k, res);
    return res;
  }

  // ── mounts: app.use(prefix?, ...mw, router) ──
  const mountsByFile = new Map(); // router file -> [{ from, line, prefix, gated, why, byName, pos }]
  const globalGates = new Map();  // file -> [{ pos, why, byName, prefix }]
  for (const [file, text] of texts) {
    if (text.length > 400_000 || !/\.use\s*\(/.test(text)) continue;
    const { flat, code, mask } = prepare(text);
    const imp = imports.get(file) || new Map();
    const re = /(?<![\w$])(\w+)\.use\s*\(/g; let m;
    while ((m = re.exec(flat))) {
      if (mask[m.index]) continue;
      const open = m.index + m[0].length - 1; const close = matching(flat, open);
      if (close < 0) continue;
      const args = splitArgs(flat, open + 1, close);
      if (!args.length) continue;
      const t0 = code.slice(args[0].start, args[0].end).trim();
      const lit = t0.match(/^(['"`])([^'"`]*)\1$/);
      const prefix = lit ? lit[2] : '';
      const rest = (lit ? args.slice(1) : args).map(a => code.slice(a.start, a.end).trim());
      const routers = [], mws = [];
      for (const a of rest) {
        const req = a.match(/^require\s*\(\s*['"]([^'"]+)['"]\s*\)$/);
        const target = req ? resolveModule(file, req[1], files) : (IDENT.test(a) && imp.get(a)?.file && (imp.get(a).name === 'default' || imp.get(a).name === '*') ? imp.get(a).file : null);
        if (target) routers.push(target); else mws.push(a);
      }
      const judged = mws.map(a => ({ a, ...gateOf(a, file) }));
      const g = judged.find(j => j.gate && j.known) || judged.find(j => j.gate);
      const line = text.slice(0, m.index).split('\n').length;
      if (!routers.length) {
        if (g) { if (!globalGates.has(file)) globalGates.set(file, []); globalGates.get(file).push({ pos: m.index, prefix, why: g.why, byName: !g.known, strictName: g.strictName }); }
        continue;
      }
      for (const r of routers) {
        if (!mountsByFile.has(r)) mountsByFile.set(r, []);
        mountsByFile.get(r).push({ from: file, line, pos: m.index, prefix, gated: !!g, byName: g ? !g.known : false, why: g ? g.why : (judged.length ? judged.map(j => j.why).filter(Boolean).join('; ') : null) });
      }
    }
  }
  /** A gate registered in `file` before `pos` that covers `path` (path-less, or a prefix of it). */
  function priorGate(file, pos, path = '') {
    const list = globalGates.get(file) || [];
    const norm = p => String(p || '').replace(/\/$/, '');
    return list.find(g => g.pos < pos && (!g.prefix || g.prefix === '/' || norm(path) === norm(g.prefix) || norm(path).startsWith(norm(g.prefix) + '/'))) || null;
  }
  /**
   * How a router file is reached: { state: 'gated' | 'ungated' | 'unknown', why, byName, prefixes }.
   * 'gated' only when EVERY mount found is behind a gate (in the mount, earlier in the mounting file, or upstream).
   */
  function coverage(file, seen = new Set()) {
    if (seen.has(file)) return { state: 'unknown', why: 'mount cycle', prefixes: [] };
    seen.add(file);
    const ms = mountsByFile.get(file) || [];
    if (!ms.length) return { state: 'unknown', why: null, prefixes: [] };
    const parts = []; let byName = false; const prefixes = [];
    for (const mt of ms) {
      const up = mountsByFile.has(mt.from) ? coverage(mt.from, new Set(seen)) : null;
      const prior = priorGate(mt.from, mt.pos, mt.prefix);
      const upPrefix = up?.prefixes?.length ? up.prefixes : [''];
      for (const p of upPrefix) prefixes.push(`${p}${mt.prefix}`.replace(/\/{2,}/g, '/'));
      if (mt.gated) { parts.push({ ok: true, why: `mounted at ${mt.prefix || '/'} in ${mt.from}:${mt.line} behind ${mt.why}` }); byName ||= mt.byName; continue; }
      if (prior) { parts.push({ ok: true, why: `mounted at ${mt.prefix || '/'} in ${mt.from}:${mt.line} after a gate registered earlier there: ${prior.why}` }); byName ||= prior.byName; continue; }
      if (up?.state === 'gated') { parts.push({ ok: true, why: `mounted at ${mt.prefix || '/'} in ${mt.from}:${mt.line}, which is itself ${up.why}` }); byName ||= up.byName; continue; }
      parts.push({ ok: false, why: `mounted at ${mt.prefix || '/'} in ${mt.from}:${mt.line} with no gate in front${mt.why ? ` (${mt.why})` : ''}` });
    }
    const bad = parts.filter(p => !p.ok);
    if (bad.length) return { state: 'ungated', why: bad.map(p => p.why).join('; '), prefixes };
    return { state: 'gated', why: parts.map(p => p.why).join('; '), byName, prefixes };
  }
  const anyGlobalGate = () => { for (const [file, list] of globalGates) for (const g of list) if (!g.prefix || g.prefix === '/') return { file, ...g }; return null; };
  const prefixGates = () => { const out = []; for (const [file, list] of globalGates) for (const g of list) if (g.prefix && g.prefix !== '/') out.push({ file, ...g }); return out; };

  return { defs, imports, resolveName, gateOf, coverage, priorGate, anyGlobalGate, prefixGates, mountsByFile, globalGates };
}
