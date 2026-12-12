// One router mount graph for the whole scanned repo (round 20, second pass; blind review REVIEW.md, ruling 1).
//
// Nodes are router objects: apps (express(), new Koa(), Hono, fastify ...), routers (express.Router(), Router(),
// new Router() from koa-router / @koa/router), and "implicit" routers: an app or router handed to an exported
// function (`module.exports = (app) => { app.post(...) }` called as `require('./routes')(app)`).
// Edges are mounts: `parent.use(path?, ...mw, child)`, `parent.use(child.routes())`, nested to any depth, in the same
// file or across files (require / import, default or named exports, router factories `require('./r')(db)`).
// Every `x.use(gate)` is recorded on its own object with its position, so order counts: a child mounted before the
// gate is not behind it.
//
// An endpoint is gated only when a gate sits on its own path from the app root: on the route, on its router before
// it, on the mount, or on a parent before the mount. A mount the scanner cannot resolve (a dynamic require, a router
// passed through a function it cannot see, a required file that is not in the scanned folder, a computed mount path
// under a path-scoped gate) makes the endpoint "auth unknown": it is not claimed as a gap and not claimed as safe.
// Read-only text analysis; nothing in the target is run.
import { prepare, matching, splitArgs, own } from './lexer.js';
import { bypassCovers } from './auth-model.js';

const ID = '[A-Za-z_$][\\w$]*';
const IDENT = new RegExp(`^${ID}$`);
const APP_CALLEE = /^(?:express|require\s*\(\s*['"]express['"]\s*\)|new\s+Koa|Koa|new\s+Hono|Hono|polka|connect|new\s+Express)$/;
const ROUTER_CALLEE = /^(?:(?:new\s+)?(?:express\s*\.\s*)?Router|require\s*\(\s*['"]express['"]\s*\)\s*\.\s*Router|require\s*\(\s*['"](?:@koa\/router|koa-router)['"]\s*\)|new\s+(?:KoaRouter|Router|[A-Z]\w*Router)|express\s*\.\s*Router)$/;
// objects that are routers by name when they are not defined in the file (a parameter, a global)
export const ROUTE_OBJ_NAME = /^(?:app|router|server|api|\w*Router|\w+App|route|routes|v\d)$/i;
const USE_OR_ROUTE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*(use|get|post|put|patch|delete|del|all|head|options)\s*\(/g;

const normPath = (p) => (`/${String(p || '')}`).replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
const joinPath = (a, b) => normPath(`${a || ''}/${b || ''}`);
// round 20 (third pass): Hono / Express wildcard prefixes (`/api/*`, `/api*`) cover everything under the prefix
const covers = (prefix0, path) => { const prefix = String(prefix0 || '').replace(/\/?\*+$/, ''); if (!prefix || prefix === '/') return true; const p = normPath(prefix); const q = normPath(path); return q === p || q.startsWith(p + '/'); };
const lit = (t) => { const m = String(t).trim().match(/^(['"`])([^'"`]*)\1$/); return m && !(m[1] === '`' && m[2].includes('${')) ? m[2] : null; };

/** The condition the statement at `pos` runs under, as source text, or null. */
function conditionAt(pf, pos) {
  const { flat, code } = pf;
  // the same statement: `cond && app.use(...)`, `cond ? app.use(...) : ...`, a braceless `if (cond) app.use(...)`
  let k = pos - 1, depth = 0;
  for (; k >= 0; k--) { const ch = flat[k]; if (ch === ')') depth++; else if (ch === '(') { if (depth === 0) break; depth--; } else if (depth === 0 && (ch === ';' || ch === '{' || ch === '}')) break; }
  const pre = code.slice(k + 1, pos).trim();
  if (/(?:&&|\|\||\?|:)\s*$/.test(pre) && !/^(?:case\b|default\b)/.test(pre)) return pre.replace(/\s*(?:&&|\|\||\?|:)\s*$/, '').slice(-120);
  if (/^(?:else\s+)?if\s*\(/.test(pre) || /^else$/.test(pre)) return pre.slice(0, 120);
  // enclosing blocks: an if / else / switch body
  if (!pf.braces) { const parent = new Int32Array(flat.length + 1).fill(-1); const st = []; for (let i = 0; i < flat.length; i++) { parent[i] = st.length ? st[st.length - 1] : -1; if (flat[i] === '{') st.push(i); else if (flat[i] === '}') st.pop(); } pf.braces = parent; }
  for (let b = pf.braces[pos], guard = 0; b >= 0 && guard < 32; b = pf.braces[b], guard++) {
    let j = b - 1; while (j >= 0 && /\s/.test(flat[j])) j--;
    if (/\belse$/.test(flat.slice(Math.max(0, j - 4), j + 1))) return 'else branch';
    if (flat[j] !== ')') continue;
    let d = 0, o = j; for (; o >= 0; o--) { if (flat[o] === ')') d++; else if (flat[o] === '(' && --d === 0) break; }
    const kw = flat.slice(Math.max(0, o - 10), o).match(/\b(if|switch)\s*$/);
    if (kw) return code.slice(o - kw[0].length, j + 1).replace(/\s+/g, ' ').slice(0, 120);
  }
  return null;
}
export function buildRouterGraph({ texts, imports, files, packages, resolveModule, gateOf, deadline = Infinity, late = null }) {
  const nodes = new Map();          // key "file#name" -> { key, file, name, kind: app|router|implicit, prefix, gates: [], pos }
  const edgesByChild = new Map();   // key -> [{ parent, child, pos, line, file, prefix, pathKnown, gate, unknown }]
  const unresolved = [];            // [{ file, line, why }] mount sites that may mount any router
  const perFile = new Map();        // file -> { flat, code, mask, text, names: Map(name -> key) }
  const exportsCache = new Map();
  // round 21b (memory): the prepared text of every router file (code, flat, mask and a brace index: about 7 bytes per
  // character) was held for the whole build, the peak of a 5,000-file scan. Each file keeps only its text; its prepared
  // form is rebuilt on demand and the most recent ones are kept (the phases read files one after another).
  const prepCache = new Map();
  const prepOf = (file, text) => {
    let p = prepCache.get(file);
    if (p) { prepCache.delete(file); prepCache.set(file, p); return p; }
    p = { ...prepare(text), braces: null };
    prepCache.set(file, p);
    if (prepCache.size > 64) prepCache.delete(prepCache.keys().next().value);
    return p;
  };
  const mkPf = (file, text, names) => ({ text, names,
    get flat() { return prepOf(file, this.text).flat; }, get code() { return prepOf(file, this.text).code; }, get mask() { return prepOf(file, this.text).mask; },
    get braces() { return prepOf(file, this.text).braces; }, set braces(v) { prepOf(file, this.text).braces = v; } });
  const lineOf = (text, pos) => { let n = 1; for (let i = text.indexOf('\n'); i >= 0 && i < pos; i = text.indexOf('\n', i + 1)) n++; return n; };
  const addEdge = (e) => { if (!edgesByChild.has(e.child)) edgesByChild.set(e.child, []); edgesByChild.get(e.child).push(e); };
  const implicitNode = (file, name) => { const key = `${file}#${name}`; if (!nodes.has(key)) nodes.set(key, { key, file, name, kind: 'implicit', prefix: '', gates: [], condGates: [], spoofers: [], pos: -1 }); return nodes.get(key); };

  /** `cond ? gate : noop` as a use() argument: the gate it may pick, or null. */
  const ternaryGate = (t, file) => {
    if (!/\?[\s\S]*:/.test(t) || /^(?:async\b|function\b|\()/.test(t.trim())) return null;
    for (const id of new Set(t.match(/[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*(?:\s*\([^()]*\))?/g) || [])) { const j = gateOf(id.trim(), file); if (j.gate) return j; }
    return null;
  };
  // ── 1. nodes ──
  for (const [file, text] of texts) {
    if (text.length > 400_000 || !/Router|express|Koa|Hono|fastify|polka|connect/.test(text)) continue;
    if (Date.now() > deadline) { late?.add(file); continue; }
    const p = prepOf(file, text);
    const names = new Map();
    const re = new RegExp(`(?:^|[^\\w$.])(?:const|let|var)\\s+(${ID})\\s*(?::[^=;\\n]+)?=\\s*(?:module\\.exports\\s*=\\s*)?(require\\s*\\(\\s*['"](?:express|koa|@koa\\/router|koa-router)['"]\\s*\\)(?:\\s*\\.\\s*Router)?|(?:new\\s+)?(?:${ID}\\s*\\.\\s*)?${ID})\\s*\\(`, 'g');
    let m;
    while ((m = re.exec(p.code))) {
      if (p.mask[m.index + 1]) continue;
      const callee = m[2].replace(/\s+/g, ' ').trim();
      const kind = APP_CALLEE.test(callee) ? 'app' : ROUTER_CALLEE.test(callee) ? 'router' : null;
      if (!kind) continue;
      const open = m.index + m[0].length - 1; const close = matching(p.flat, open);
      const opts = close > open ? p.code.slice(open + 1, close) : '';
      const prefix = (opts.match(/\bprefix\s*:\s*(['"`])([^'"`]*)\1/) || [])[2] || '';
      const key = `${file}#${m[1]}`;
      const nm = own(m[1]);
      if (!nodes.has(key)) nodes.set(key, { key, file, name: nm, kind, prefix, gates: [], condGates: [], spoofers: [], pos: m.index });
      names.set(nm, key);
      if (/module\.exports\s*=/.test(m[0])) exportsCache.set(file, null); // recomputed below with this default
    }
    perFile.set(file, mkPf(file, text, names));
  }
  for (const [file, text] of texts) if (!perFile.has(file) && /\.\s*use\s*\(|\b(?:get|post|put|patch|delete)\s*\(/.test(text) && text.length <= 400_000) {
    if (Date.now() > deadline) { late?.add(file); continue; }
    perFile.set(file, mkPf(file, text, new Map()));
  }
  const nodeIn = (file, name) => perFile.get(file)?.names.get(name) || null;
  const hasNodes = (file) => (perFile.get(file)?.names.size || 0) > 0;

  // ── 2. exports of a file: default router, factory, register function (param 0), named routers ──
  function exportsOf(file) {
    if (exportsCache.get(file)) return exportsCache.get(file);
    const pf = perFile.get(file); const text = pf?.code ?? texts.get(file) ?? '';
    const out = { def: null, factory: null, param0: null, named: new Map(), namedParam0: new Map() };
    const nodeName = (n) => nodeIn(file, n);
    const fnInfo = (src) => { // function text -> { param0, returns }
      const pm = src.match(new RegExp(`^(?:async\\s+)?(?:function\\b\\s*${ID}?\\s*)?\\(\\s*(${ID})?|^(?:async\\s+)?(${ID})\\s*=>`));
      const rets = [...src.matchAll(new RegExp(`\\breturn\\s+(${ID})\\s*[;}\\n]`, 'g'))].map(r => r[1]).filter(nodeName);
      return { param0: pm ? (pm[1] || pm[2] || null) : null, ret: rets.length ? nodeName(rets[rets.length - 1]) : null };
    };
    const funcByName = (n) => { const d = text.match(new RegExp(`\\bfunction\\s+${n.replace(/\$/g, '\\$')}\\s*\\(`)); if (d) return text.slice(d.index + d[0].indexOf('function')); const c = text.match(new RegExp(`\\b(?:const|let|var)\\s+${n.replace(/\$/g, '\\$')}\\s*=\\s*((?:async\\s+)?(?:function\\b|\\(|${ID}\\s*=>)[\\s\\S]*)`)); return c ? c[1] : null; };
    // default
    let dm = text.match(new RegExp(`\\bmodule\\.exports\\s*=\\s*(${ID})\\s*(?:;|\\n|$)`)) || text.match(new RegExp(`\\bexport\\s+default\\s+(${ID})\\s*(?:;|\\n|$)`));
    if (dm && !/^(?:function|async|class)$/.test(dm[1])) {
      if (nodeName(dm[1])) out.def = nodeName(dm[1]);
      else { const f = funcByName(dm[1]); if (f) { const fi = fnInfo(f); out.factory = fi.ret; out.param0 = fi.param0; } }
    } else {
      const fm = text.match(/\b(?:module\.exports\s*=|export\s+default)\s*((?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)[\s\S]*)/);
      if (fm) { const fi = fnInfo(fm[1]); out.factory = fi.ret; out.param0 = fi.param0; }
    }
    for (const [n, key] of pf?.names || []) if (new RegExp(`\\bconst\\s+${n.replace(/\$/g, '\\$')}\\s*=\\s*module\\.exports\\s*=`).test(text)) out.def = key;
    // named
    const obj = text.match(/\bmodule\.exports\s*=\s*\{([^}]*)\}/);
    if (obj) for (const part of obj[1].split(',')) { const [a, b] = part.split(':').map(s => s.trim()); if (a && IDENT.test(a)) { const local = b && IDENT.test(b) ? b : a; if (nodeName(local)) out.named.set(a, nodeName(local)); else { const f = funcByName(local); if (f) out.namedParam0.set(a, fnInfo(f).param0); } } }
    for (const m of text.matchAll(new RegExp(`\\b(?:module\\.)?exports\\.(${ID})\\s*=\\s*(${ID})\\s*(?:;|\\n|$)`, 'g'))) if (nodeName(m[2])) out.named.set(m[1], nodeName(m[2]));
    for (const m of text.matchAll(new RegExp(`\\b(?:module\\.)?exports\\.(${ID})\\s*=\\s*((?:async\\s+)?(?:function\\b|\\(|${ID}\\s*=>)[\\s\\S]{0,400})`, 'g'))) { const fi = fnInfo(m[2]); if (fi.param0) out.namedParam0.set(m[1], fi.param0); }
    for (const m of text.matchAll(new RegExp(`\\bexport\\s+(?:const|let|var)\\s+(${ID})`, 'g'))) if (nodeName(m[1])) out.named.set(m[1], nodeName(m[1]));
    for (const m of text.matchAll(new RegExp(`\\bexport\\s+(?:async\\s+)?function\\s+(${ID})\\s*\\(\\s*(${ID})?`, 'g'))) if (m[2]) out.namedParam0.set(m[1], m[2]);
    for (const m of text.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from)/g)) for (const part of m[1].split(',')) { const [a, b] = part.split(/\s+as\s+/).map(s => s.trim()); if (a && nodeName(a)) out.named.set(b || a, nodeName(a)); }
    exportsCache.set(file, out);
    return out;
  }
  /** The router a module export names: { key } | { unknown, why } | null (not a router). */
  function exportNode(target, name, called) {
    const ex = exportsOf(target);
    if (name === 'default' || name === '*') {
      if (called) return ex.factory ? { key: ex.factory } : (hasNodes(target) ? { unknown: true, why: `the router factory exported by ${target} could not be followed` } : null);
      if (ex.def) return { key: ex.def };
    } else if (ex.named.has(name)) return { key: ex.named.get(name) };
    return hasNodes(target) && !(name !== 'default' && name !== '*' && ex.namedParam0.has(name)) ? { unknown: true, why: `which router ${target} exports as ${name} could not be told` } : null;
  }
  /** What a use() argument mounts, seen from `file`: { key } | { unknown, why, key? } | null (not a router). */
  function refNode(file, t0, depth = 0) {
    const t = String(t0).trim();
    if (depth > 3 || !t) return null;
    const imp = imports.get(file);
    if (IDENT.test(t)) {
      const local = nodeIn(file, t); if (local) return { key: local };
      const im = imp?.get(t);
      if (im?.file) return exportNode(im.file, im.name, false);
      return null;
    }
    let m = t.match(new RegExp(`^(${ID}(?:\\s*\\.\\s*${ID})*)\\s*\\.\\s*(?:routes|middleware)\\s*\\(\\s*\\)$`));
    if (m) return refNode(file, m[1], depth + 1);
    m = t.match(new RegExp(`^(${ID})\\s*\\.\\s*(${ID})$`));
    if (m) { const im = imp?.get(m[1]); if (im?.file && im.name === '*') return exportNode(im.file, m[2], false); const local = nodeIn(file, m[1]); return local ? null : null; }
    m = t.match(/^require\s*\(\s*(['"])([^'"]+)\1\s*\)\s*(?:\.\s*([A-Za-z_$][\w$]*))?\s*(\([\s\S]*\))?$/);
    if (m) {
      const target = resolveModule(file, m[2], files, packages);
      if (!target) return /^\.{1,2}\//.test(m[2]) ? { unknown: true, why: `require('${m[2]}') names a file that is not in the scanned folder` } : null;
      return exportNode(target, m[3] || 'default', !!m[4]);
    }
    if (/^require\s*\(/.test(t) || /^(?:await\s+)?import\s*\(/.test(t)) return { unknown: true, why: `a dynamic ${/import/.test(t) ? 'import()' : 'require()'} (${t.slice(0, 60)})` };
    m = t.match(new RegExp(`^(${ID})\\s*\\(([\\s\\S]*)\\)$`));
    if (m) {
      const im = imp?.get(m[1]);
      if (im?.file && (im.name === 'default' || im.name === '*')) { const ex = exportsOf(im.file); if (ex.factory) return { key: ex.factory }; }
      // a router passed through a function the scanner cannot follow
      for (const a of String(m[2]).split(',')) { const r = refNode(file, a, depth + 1); if (r) return { unknown: true, key: r.key, why: `the router is passed through ${m[1]}(), which the scanner cannot follow` }; }
      if (/\brequire\s*\(/.test(m[2])) return { unknown: true, why: `a router may be passed through ${m[1]}()` };
      return null;
    }
    return null;
  }

  // ── 3. uses, mounts, gates, aliases ──
  const repoGates = [];
  for (const [file, pf] of perFile) {
    if (Date.now() > deadline) { late?.add(file); continue; }
    const { flat, code, mask, text } = pf;
    let m; USE_OR_ROUTE.lastIndex = 0;
    while ((m = USE_OR_ROUTE.exec(flat))) {
      if (mask[m.index]) continue;
      const obj = m[1]; const method = m[2];
      const open = m.index + m[0].length - 1; const close = matching(flat, open); if (close < 0) continue;
      let key = nodeIn(file, obj);
      const args = splitArgs(flat, open + 1, close);
      if (!key) {
        if (!ROUTE_OBJ_NAME.test(obj)) continue;
        if (method !== 'use' && !(args[0] && lit(code.slice(args[0].start, args[0].end)) !== null)) continue;
        key = implicitNode(file, obj).key; pf.names.set(own(obj), key);
      }
      if (method !== 'use') { const g = args.slice(1, -1).some(a => gateOf(code.slice(a.start, a.end).trim(), file).gate); if (g) nodes.get(key).gatesSome = true; continue; }
      if (!args.length) continue;
      const first = code.slice(args[0].start, args[0].end).trim();
      let prefix = lit(first); let pathKnown = true; let rest = args;
      if (prefix !== null) rest = args.slice(1);
      else if (args.length > 1 && !/\)\s*$/.test(first) && !/^(?:async\b|function\b|\(|\[)/.test(first) && !refNode(file, first) && !gateOf(first, file).gate) { prefix = ''; pathKnown = false; rest = args.slice(1); }
      else prefix = '';
      const items = [];
      for (const a of rest) {
        const t = code.slice(a.start, a.end).trim();
        if (t.startsWith('[') && t.endsWith(']')) { const fo = a.start + code.slice(a.start).indexOf('['); const fc = matching(flat, fo); if (fc > 0) { for (const e of splitArgs(flat, fo + 1, fc)) items.push(code.slice(e.start, e.end).trim()); continue; } }
        items.push(t);
      }
      const line = lineOf(text, m.index);
      const gatesSoFar = []; const spoofsSoFar = []; const bypassedSoFar = []; let mounted = false;
      const judged = [];
      // round 20 (third pass, ruling 2): a gate registered under a condition (if / else / switch, `cond && x.use()`,
      // `cond ? gate : noop`) is not a gate: the routes behind it are "auth unknown", and the reason names the condition
      const cond = conditionAt(pf, m.index);
      let condGate = null;
      for (const t of items) {
        const tern = ternaryGate(t, file);
        if (tern) { condGate = { why: tern.why, cond: t.slice(0, 120) }; judged.push({ gate: false }); continue; }
        const r = refNode(file, t);
        if (r && r.key && !r.unknown) { addEdge({ parent: key, child: r.key, pos: m.index, line, file, prefix, pathKnown, gate: gatesSoFar.find(g => g.known) || gatesSoFar[0] || null, gates: gatesSoFar.slice(), spoofs: spoofsSoFar[0] || null, condGate: condGate || (cond && gatesSoFar.length ? { why: gatesSoFar[0].why, cond } : null) }); mounted = true; continue; }
        if (r && r.unknown) { if (r.key) addEdge({ parent: key, child: r.key, pos: m.index, line, file, prefix, pathKnown, unknown: `${r.why} (${file}:${line})` }); else unresolved.push({ file, line, why: r.why }); mounted = true; continue; }
        const j = gateOf(t, file);
        judged.push(j);
        if (j.gate) gatesSoFar.push(j);
        else if (j.spoofs) spoofsSoFar.push(j.why);
        else if (j.bypassed) bypassedSoFar.push(j.why);
      }
      if (!mounted && (prefix || pathKnown)) {
        const g = judged.find(j => j.gate && j.known) || judged.find(j => j.gate);
        if (!cond && bypassedSoFar.length) (nodes.get(key).bypassed ||= []).push({ pos: m.index, prefix: pathKnown ? prefix : null, why: bypassedSoFar[0], file, line });
        if (!cond && spoofsSoFar.length) nodes.get(key).spoofers.push({ pos: m.index, prefix: pathKnown ? prefix : null, why: spoofsSoFar[0], file, line });
        if (g && (prefix || g.known || g.strictName)) { const gate = { pos: m.index, prefix: pathKnown ? prefix : null, why: g.why, byName: !g.known, unresolved: g.unresolved || null, file, line, bypass: g.bypass || null, role: !!g.role, session: !!g.session }; if (cond) nodes.get(key).condGates.push({ ...gate, cond }); else { nodes.get(key).gates.push(gate); repoGates.push({ key, ...gate }); } }
        else if (condGate) nodes.get(key).condGates.push({ pos: m.index, prefix: pathKnown ? prefix : null, why: condGate.why, cond: condGate.cond, file, line });
      }
    }
    // aliases: an app / router handed to a register function: require('./routes')(app), register(app)
    const re = new RegExp(`(require\\s*\\(\\s*(['"])([^'"]+)\\2\\s*\\)(?:\\s*\\.\\s*(${ID}))?|(${ID})(?:\\s*\\.\\s*(${ID}))?)\\s*\\(\\s*(${ID})\\s*[,)]`, 'g');
    while ((m = re.exec(code))) {
      if (mask[m.index]) continue;
      const parentKey = nodeIn(file, m[7]); if (!parentKey) continue;
      let target = null, name = 'default';
      if (m[3]) { target = resolveModule(file, m[3], files, packages); name = m[4] || 'default'; }
      else { const im = imports.get(file)?.get(m[5]); if (!im?.file) continue; target = im.file; name = m[6] ? m[6] : im.name; if (m[6] && im.name !== '*') continue; }
      if (!target) continue;
      const ex = exportsOf(target);
      const param = name === 'default' || name === '*' ? ex.param0 : ex.namedParam0.get(name);
      if (!param || (name === 'default' && ex.factory)) continue;
      const child = implicitNode(target, param).key;
      addEdge({ parent: parentKey, child, pos: m.index, line: lineOf(pf.text, m.index), file, prefix: '', pathKnown: true, gate: null, alias: true });
    }
  }

  // ── 4. queries ──
  /** Round 24 follow-up: the path from the app root, through the first mount of known path above `key` (a gate found
   *  on the way decides the state, never the path: the person confirming must see the real path). */
  function fullOf(key, path, seen = new Set()) {
    if (seen.has(key)) return path;
    seen = new Set(seen); seen.add(key);
    const e = (edgesByChild.get(key) || []).find(x => x.pathKnown && !x.unknown);
    return e ? fullOf(e.parent, joinPath(e.prefix, path), seen) : path;
  }
  /** How the endpoint at `pos` on router `key` with path `path` (relative to that router) is reached. */
  function status(key, path, pos, seen = new Set()) {
    if (seen.has(key)) return { state: 'unknown', why: 'the mounts form a cycle', full: path };
    seen = new Set(seen); seen.add(key);
    const node = nodes.get(key);
    if (!node) return { state: 'orphan', why: null, full: path };
    const within = (g) => g.prefix === null ? false : covers(g.prefix, path);
    const rel = (g) => { const p = normPath(String(g.prefix || '').replace(/\/?\*+$/, '')); return p === '/' ? path : (normPath(path).slice(p.length) || '/'); };
    const own = node.gates.find(g => g.pos < pos && within(g) && !bypassCovers(g.bypass, rel(g)));
    if (own) return { state: 'gated', why: `${node.name}.use(${own.why}) at ${own.file}:${own.line}`, byName: own.byName, unresolved: own.unresolved || null, full: fullOf(key, path), session: !!own.session, role: !!own.role };
    // round 25: a gate with a bypass before verification is not a gate; the reason names it
    const skipped = node.gates.find(g => g.pos < pos && within(g)) || (node.bypassed || []).find(g => g.pos < pos && (g.prefix === null || covers(g.prefix, path)));
    if (node.gates.some(g => g.pos < pos && g.prefix === null)) return { state: 'unknown', why: `${node.name} has a gate under a computed path`, full: path };
    const cg = (node.condGates || []).find(g => g.pos < pos && (g.prefix === null || covers(g.prefix, path)));
    if (cg) return { state: 'unknown', why: `the gate ${cg.why} is applied only under a condition (${cg.cond}) at ${cg.file}:${cg.line}`, full: path };
    const ins = edgesByChild.get(key) || [];
    const skipNote = skipped ? `; the gate ${skipped.why} at ${skipped.file}:${skipped.line} ${skipped.bypass?.why ? skipped.bypass.why : skipped.bypass === undefined ? '' : 'skips this path'}`.trimEnd() : '';
    if (!ins.length) return node.kind === 'app' ? { state: 'ungated', why: `reached from the app ${node.name} (${node.file}) with no gate on its path${skipNote}`, ...(skipNote ? { mount: `reached with no gate that runs on this path${skipNote}` } : {}), full: path } : { state: 'orphan', why: null, full: path };
    const res = ins.map(e => {
      if (e.unknown) return { state: 'unknown', why: e.unknown, full: path };
      if (e.condGate) return { state: 'unknown', why: `the gate ${e.condGate.why} on the mount at ${e.file}:${e.line} is applied only under a condition (${e.condGate.cond})`, full: path };
      const eg = e.gates ? e.gates.find(g => !bypassCovers(g.bypass, path)) : e.gate;
      if (eg) return { state: 'gated', why: `mounted at ${e.prefix || '/'} in ${e.file}:${e.line} behind ${eg.why}`, byName: !eg.known, unresolved: eg.unresolved || null, full: fullOf(e.parent, joinPath(e.prefix, path)), session: !!eg.session, role: !!eg.role };
      const pn = nodes.get(e.parent);
      if (!e.pathKnown) {
        if (pn && pn.gates.some(g => g.pos < e.pos && g.prefix && g.prefix !== '/')) return { state: 'unknown', why: `mounted under a computed path at ${e.file}:${e.line}, below a path-scoped gate`, full: path };
        const up = status(e.parent, '/', e.pos, seen); return { ...up, full: `(computed)${path}` };
      }
      const up = status(e.parent, joinPath(e.prefix, path), e.pos, seen);
      return up.state === 'ungated' && !up.mount ? { ...up, mount: `mounted at ${e.prefix || '/'} in ${e.file}:${e.line} with no gate in front` } : up;
    });
    const pick = (s) => res.find(r => r.state === s);
    if (pick('ungated')) return pick('ungated');
    if (pick('unknown')) return pick('unknown');
    if (pick('orphan')) return pick('orphan');
    return { state: 'gated', why: res.map(r => r.why).join('; '), byName: res.some(r => r.byName), unresolved: res.find(r => r.unresolved)?.unresolved || null, full: res[0].full, session: res.some(r => r.session), role: res.every(r => r.role) };
  }
  /** Route on `obj` in `file` at `pos` with `path`: { state: gated|ungated|unknown|orphan, why, full, byName }. */
  function routeStatus(file, obj, path, pos) {
    const key = nodeIn(file, obj) || (nodes.has(`${file}#${obj}`) ? `${file}#${obj}` : null);
    if (!key) return { state: 'orphan', why: null, full: path };
    const node = nodes.get(key);
    const r = status(key, joinPath(node.prefix, path), pos);
    return { ...r, full: r.full ? normPath(r.full) : path, node };
  }
  /**
   * Round 25 (ruling 2 / ruling 1): what else runs on the endpoint's path from the app root: a middleware that sets
   * req.user from the request unverified (`spoofs`, its why) and whether a gate that refuses by role covers it (`role`).
   */
  function pathFacts(file, obj, path0, pos) {
    const key0 = nodeIn(file, obj) || (nodes.has(`${file}#${obj}`) ? `${file}#${obj}` : null);
    const out = { spoofs: null, role: false };
    if (!key0) return out;
    const walk = (key, path, at, seen) => {
      if (seen.has(key) || seen.size > 32) return;
      seen.add(key);
      const node = nodes.get(key); if (!node) return;
      const sp = (node.spoofers || []).find(s => s.pos < at && (s.prefix === null || covers(s.prefix, path)));
      if (sp && !out.spoofs) out.spoofs = `${sp.why} (${node.name}.use at ${sp.file}:${sp.line})`;
      if (node.gates.some(g => g.pos < at && g.role && g.prefix !== null && covers(g.prefix, path))) out.role = true;
      for (const e of edgesByChild.get(key) || []) {
        if (e.unknown) continue;
        if (e.spoofs && !out.spoofs) out.spoofs = `${e.spoofs} (on the mount at ${e.file}:${e.line})`;
        if ((e.gates || []).some(g => g.role)) out.role = true;
        walk(e.parent, e.pathKnown ? joinPath(e.prefix, path) : '/', e.pos, new Set(seen));
      }
    };
    walk(key0, joinPath(nodes.get(key0).prefix, path0), pos, new Set());
    return out;
  }
  const isNode = (file, obj) => !!nodeIn(file, obj) || nodes.has(`${file}#${obj}`);
  /** Siblings: another router in this file, or another child of the same parent, gates some of its routes. */
  function siblingGated(file, obj) {
    const key = nodeIn(file, obj) || `${file}#${obj}`;
    const gatedNode = (k) => { const n = nodes.get(k); return !!n && (n.gates.length > 0 || n.gatesSome || (edgesByChild.get(k) || []).some(e => e.gate)); };
    for (const k of perFile.get(file)?.names.values() || []) if (k !== key && gatedNode(k)) return true;
    for (const e of edgesByChild.get(key) || []) for (const sib of childrenOf().get(e.parent) || []) if (sib !== key && gatedNode(sib)) return true;
    return gatedNode(key);
  }
  let childMemo = null;
  const childrenOf = () => { if (!childMemo) { childMemo = new Map(); for (const [child, es] of edgesByChild) for (const e of es) { if (!childMemo.has(e.parent)) childMemo.set(e.parent, new Set()); childMemo.get(e.parent).add(child); } } return childMemo; };
  // the lexer output of every file is dropped once the graph is built (memory on a 16k-file monorepo)
  prepCache.clear();
  for (const pf of perFile.values()) pf.text = null;
  const appGate = repoGates.find(g => nodes.get(g.key)?.kind === 'app' && (!g.prefix || g.prefix === '/')) || null;
  return { nodes, edgesByChild, unresolved, routeStatus, pathFacts, isNode, siblingGated, appGate: appGate ? { file: appGate.file, why: appGate.why, byName: appGate.byName } : null };
}
