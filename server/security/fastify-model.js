// Fastify routes in the entry-point inventory (round 30, ruling 2: unusual JavaScript frameworks are modelled, not
// left "unmodelled").
//
// Fastify is not Express: an app (`Fastify()`, `require('fastify')()`) holds routes and hooks; `app.register(plugin,
// { prefix })` runs the plugin with a CHILD instance (its first parameter), whose routes sit under the prefix and
// inherit every hook of its parents, while hooks the plugin adds stay inside it (encapsulation). fastify-plugin
// (`fp(fn)`) turns encapsulation off: its hooks apply to the parent. A route is gated when an onRequest / preParsing /
// preValidation / preHandler hook of its own scope or a parent scope, or one in its route options, refuses a caller
// without a verified credential. A hook such as `inst.authenticate` is read through `decorate('authenticate', fn)`,
// wherever it was decorated; `request.jwtVerify()` inside try with a 401 in catch verifies (auth-model.js).
// Hooks of a scope count wherever they are added in it (Fastify builds the routes when the app is ready).
// A plugin whose routes are written but which nothing in the scanned files registers is "unknown": whatever its
// parent adds is not visible. Pure text analysis; nothing in the target runs.
import { prepare, matching, splitArgs } from './lexer.js';

const ID = '[A-Za-z_$][\\w$]*';
const esc = (s) => s.replace(/[$.]/g, (c) => `\\${c}`);
const FN_LIT = /^(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/;
const HOOK = /^(?:onRequest|preParsing|preValidation|preHandler)$/;
const ROUTE_M = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']);
const normPath = (p) => (`/${String(p || '')}`).replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
const joinPath = (a, b) => normPath(`${a || ''}/${b || ''}`);
const lit = (t) => { const m = String(t || '').trim().match(/^(['"`])([^'"`]*)\1$/); return m && !(m[1] === '`' && m[2].includes('${')) ? m[2] : null; };
const firstParam = (params) => (String(params || '').split(',')[0] || '').replace(/[:=].*$/s, '').replace(/[{}[\]\s]/g, '').trim();

/**
 * The Fastify model of a repository, or null when no file uses Fastify. `defs`, `resolveName`, `resolveModule` and
 * `gateOf` come from the auth model (auth-model.js).
 */
export function buildFastifyModel({ texts, defs, files, packages, resolveName, resolveMember, resolveModule, gateOf }) {
  if (![...texts.values()].some(t => /(?:require\s*\(\s*|\bfrom\s+)['"]fastify['"]/.test(t))) return null;
  const preps = new Map();
  const prep = (f) => { if (!preps.has(f)) preps.set(f, prepare(texts.get(f) || '')); return preps.get(f); };
  const scopes = [];
  const byFile = new Map();
  const decorations = new Map();        // name -> [{ file, text }]
  const unmodelled = new Map();         // file -> [{ pos, why }]
  const noteUnmodelled = (file, pos, why) => { if (!unmodelled.has(file)) unmodelled.set(file, []); unmodelled.get(file).push({ pos, why }); };
  const add = (s) => {
    if (scopes.length > 2000) return null;
    const key = `${s.file}#${s.start}#${s.prefix}`;
    if (scopes.some(x => x.key === key)) return null;
    const sc = { ...s, key, id: scopes.length, hooks: [] };
    scopes.push(sc);
    if (!byFile.has(s.file)) byFile.set(s.file, []);
    byFile.get(s.file).push(sc);
    return sc;
  };
  /** The innermost scope of `file` named `name` that contains `pos`. */
  const scopeAt = (file, name, pos) => {
    let best = null;
    for (const s of byFile.get(file) || []) if (s.name === name && pos >= s.start && pos < s.end && (!best || s.end - s.start < best.end - best.start)) best = s;
    return best;
  };
  // ── 1. apps ──
  for (const [file, text] of texts) {
    if (text.length > 400_000 || !/['"]fastify['"]/.test(text)) continue;
    const { code, mask } = prep(file);
    const names = new Set();
    for (const m of code.matchAll(new RegExp(`\\bimport\\s+(${ID})\\s*(?:,\\s*\\{[^}]*\\})?\\s*from\\s*['"]fastify['"]`, 'g'))) names.add(m[1]);
    for (const m of code.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*['"]fastify['"]/g)) for (const part of m[1].split(',')) { const pm = part.trim().match(/^(?:default|fastify|Fastify)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/); if (pm) names.add(pm[1] || part.trim()); }
    for (const m of code.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*=\\s*require\\s*\\(\\s*['"]fastify['"]\\s*\\)\\s*(?:\\.\\s*(?:default|fastify)\\s*)?(?=[;\\n,)])`, 'g'))) names.add(m[1]);
    const callee = [...[...names].map(esc), `require\\s*\\(\\s*['"]fastify['"]\\s*\\)`].join('|');
    for (const m of code.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*(?::[^=;\\n]+)?=\\s*(?:await\\s+)?(?:${callee})\\s*\\(`, 'g'))) {
      if (mask[m.index]) continue;
      add({ file, name: m[1], start: 0, end: text.length, prefix: '', parent: null, encapsulated: true, label: `the Fastify app ${m[1]} (${file})` });
    }
  }
  if (!scopes.length) return null;
  // ── 2. plugins: register(), breadth first; hooks and decorations of every scope ──
  const callsOn = (s, verbs) => {
    const { flat } = prep(s.file);
    const re = new RegExp(`(?<![\\w$.])(${esc(s.name)})\\s*\\.\\s*(${verbs})\\s*\\(`, 'g');
    re.lastIndex = s.start;
    const out = [];
    let m;
    while ((m = re.exec(flat)) && m.index < s.end) {
      if (scopeAt(s.file, s.name, m.index) !== s) continue;
      const open = m.index + m[0].length - 1; const close = matching(flat, open);
      if (close < 0) continue;
      out.push({ pos: m.index, verb: m[2], open, close, args: splitArgs(flat, open + 1, close) });
    }
    return out;
  };
  const scopeOfFn = (file, at, end, flat) => {
    // a function literal at [at, end): its first parameter and its body range
    const t = flat.slice(at, end);
    const head = t.match(/^\s*(?:async\s+)?(?:function\b\s*[\w$]*\s*)?\(([^)]*)\)\s*(?:=>)?\s*/) || t.match(/^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>\s*/);
    if (!head) return null;
    const bodyAt = at + head[0].length;
    const bodyEnd = flat[bodyAt] === '{' ? matching(flat, bodyAt) + 1 : end;
    return { name: firstParam(head[1]), start: bodyAt, end: bodyEnd > bodyAt ? bodyEnd : end };
  };
  for (let qi = 0; qi < scopes.length && qi < 2000; qi++) {
    const s = scopes[qi];
    const { flat, code } = prep(s.file);
    for (const c of callsOn(s, 'register|addHook|decorate')) {
      const a = c.args.map(x => ({ ...x, text: code.slice(x.start, x.end).trim() }));
      if (c.verb === 'addHook') {
        const kind = lit(a[0]?.text);
        if (kind && HOOK.test(kind) && a[1]) { const h = { kind, text: a[1].text, file: s.file }; s.hooks.push(h); if (s.encapsulated === false && s.parent) s.parent.hooks.push(h); }
        continue;
      }
      if (c.verb === 'decorate') {
        const nm = lit(a[0]?.text);
        if (nm && a[1]) { if (!decorations.has(nm)) decorations.set(nm, []); decorations.get(nm).push({ file: s.file, text: a[1].text }); }
        continue;
      }
      // register(plugin, { prefix })
      if (!a[0]) continue;
      const prefix = joinPath(s.prefix, (a[1]?.text.match(/\bprefix\s*:\s*(['"`])([^'"`]*)\1/) || [])[2] || '');
      let t = a[0].text, start = a[0].start + (code.slice(a[0].start, a[0].end).length - code.slice(a[0].start, a[0].end).trimStart().length), encapsulated = true;
      const fp = t.match(/^(?:fp|fastifyPlugin|fastifyPlugin\.default)\s*\(\s*([\s\S]*?)\s*(?:,[^()]*)?\)$/);
      if (fp) { encapsulated = false; start += t.indexOf(fp[1]); t = fp[1]; }
      if (FN_LIT.test(t)) {
        const f = scopeOfFn(s.file, start, start + t.length, flat);
        if (f && f.name) add({ file: s.file, name: f.name, start: f.start, end: f.end, prefix, parent: s, encapsulated, label: `an inline plugin registered at ${s.file}` });
        continue;
      }
      let d = null;
      const req = t.match(/^(?:await\s+)?(?:require|import)\s*\(\s*(['"])(\.[^'"]+)\1\s*\)(?:\s*\.\s*default)?$/);
      if (req) {
        const target = resolveModule(s.file, req[2], files, packages);
        if (target) d = (defs.get('<default>') || []).find(x => x.file === target && x.body != null) || null;
      } else if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(t)) {
        d = t.includes('.') ? resolveMember?.(t, s.file) : resolveName(t, s.file);
      }
      if (d && d.call && d.body == null && /^(?:fp|fastifyPlugin)$/.test(d.call)) {
        // module.exports = fp(async function (fastify) { ... }): the function inside the call, not encapsulated
        const ft = texts.get(d.file) || ''; const pf = prep(d.file);
        const at = ft.indexOf(d.text || '\u0000');
        const open = at >= 0 ? pf.flat.indexOf('(', at) : -1; const close = open >= 0 ? matching(pf.flat, open) : -1;
        const inner = close > open ? splitArgs(pf.flat, open + 1, close)[0] : null;
        if (inner) {
          const lead = pf.code.slice(inner.start, inner.end).length - pf.code.slice(inner.start, inner.end).trimStart().length;
          const f = scopeOfFn(d.file, inner.start + lead, inner.end, pf.flat);
          if (f && f.name) add({ file: d.file, name: f.name, start: f.start, end: f.end, prefix, parent: s, encapsulated: false, label: `the plugin ${t.slice(0, 40)} (${d.file})` });
        }
        continue;
      }
      if (d && !d.pkg && d.body != null && d.file && Number.isFinite(d.start)) {
        const name = firstParam(d.params);
        if (name) add({ file: d.file, name, start: d.start, end: d.start + d.body.length, prefix, parent: s, encapsulated, label: `the plugin ${t.slice(0, 40)} (${d.file})` });
      }
      // a package plugin (@fastify/jwt, @fastify/static ...) adds no routes this model needs
    }
  }
  // ── 3. plugins nothing registers: their routes are unknown ──
  const seen = new Set(scopes.map(s => `${s.file}#${s.start}`));
  for (const list of defs.values()) for (const d of list) {
    if (!d || d.body == null || !d.file || !Number.isFinite(d.start) || seen.has(`${d.file}#${d.start}`)) continue;
    const name = firstParam(d.params);
    if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
    if (!new RegExp(`(?<![\\w$.])${esc(name)}\\s*\\.\\s*(?:get|post|put|patch|delete|route)\\s*\\(\\s*(?:['"\`{])`).test(d.body)) continue;
    const fastifyish = /^(?:fastify|instance|inst|f|fy|plugin|scope)$/i.test(name) || /\breply\b|\.addHook\s*\(|\.decorate\w*\s*\(|\.register\s*\(/.test(d.body);
    if (!fastifyish || /\bres\s*\.\s*(?:json|send|status|end)\s*\(/.test(d.body)) continue;
    if (scopes.some(s => s.file === d.file && d.start >= s.start && d.start < s.end && s.name === name)) continue;
    seen.add(`${d.file}#${d.start}`);
    add({ file: d.file, name, start: d.start, end: d.start + d.body.length, prefix: '', parent: null, encapsulated: true, orphan: true, label: `a Fastify plugin in ${d.file} that nothing in the scanned files registers` });
  }

  // ── 4. gates ──
  const scopeNames = (s) => { const out = new Set(); for (let c = s; c; c = c.parent) out.add(c.name); return out; };
  function judgeHook(text, s, depth = 0) {
    const t = String(text || '').trim();
    if (depth > 4 || !t) return { gate: false, known: true, why: 'an empty hook' };
    if (t.startsWith('[') && t.endsWith(']')) {
      const { flat } = prepare(t);
      const parts = splitArgs(flat, 1, t.length - 1).map(p => t.slice(p.start, p.end).trim()).filter(Boolean);
      const js = parts.map(p => ({ p, j: judgeHook(p, s, depth + 1) }));
      const g = js.find(x => x.j.gate && !x.j.unresolved) || js.find(x => x.j.gate);
      return g ? g.j : { gate: false, known: true, why: js.map(x => x.j.why).join('; ') || 'an empty hook list' };
    }
    const au = t.match(/^([A-Za-z_$][\w$]*)\s*\.\s*auth\s*\(\s*\[([\s\S]*)\]\s*(?:,\s*\{([\s\S]*)\})?\s*\)$/);
    if (au && scopeNames(s).has(au[1])) {
      const { flat } = prepare(au[2]);
      const parts = splitArgs(flat, 0, au[2].length).map(p => au[2].slice(p.start, p.end).trim()).filter(Boolean);
      const js = parts.map(p => judgeHook(p, s, depth + 1));
      const and = /relation\s*:\s*['"]and['"]/.test(au[3] || '');
      const ok = and ? js.some(j => j.gate) : js.length > 0 && js.every(j => j.gate);
      return ok ? { gate: true, known: js.every(j => j.known), why: `${au[1]}.auth([...]) (@fastify/auth, ${and ? 'and' : 'or'}): ${js.map(j => j.why).join('; ').slice(0, 200)}` }
        : { gate: false, known: true, why: `${au[1]}.auth([...]) lets a caller through when ${and ? 'none' : 'any one'} of its checks passes, and ${and ? 'none refuses' : 'not every check refuses'}: ${js.map(j => j.why).join('; ').slice(0, 200)}` };
    }
    const mem = t.match(/^(this|[A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)$/);
    if (mem && (mem[1] === 'this' || scopeNames(s).has(mem[1]))) {
      const ds = decorations.get(mem[2]) || [];
      if (!ds.length) return { gate: true, known: false, unresolved: `${t} is a decorator nothing in the scanned files defines (decorate('${mem[2]}', ...)): an unresolved gate, so this entry is not counted as gated`, why: `${t} is not defined in the scanned files` };
      const js = ds.map(d => ({ d, j: gateOf(d.text, d.file) }));
      const g = js.find(x => x.j.gate);
      return g ? { ...g.j, why: `${t} (decorate('${mem[2]}', ...) in ${g.d.file}): ${g.j.why}` } : { gate: false, known: true, why: `${t} (decorate('${mem[2]}', ...) in ${ds[0].file}) never refuses a caller without a verified credential` };
    }
    const j = gateOf(t, s.file);
    return { ...j, why: j.why || `${t.slice(0, 40)} never refuses a caller without a verified credential` };
  }
  const chainGate = (s) => {
    const decoys = [];
    for (let c = s; c; c = c.parent) for (const h of c.hooks) {
      const j = judgeHook(h.text, c);
      if (j.gate) return { j, where: `the ${h.kind} hook ${h.text.slice(0, 50)} of ${c === s ? 'its own scope' : 'a parent scope'} (${c.label})` };
      decoys.push(`the ${h.kind} hook ${h.text.slice(0, 40)} is no gate: ${j.why}`);
    }
    return { j: null, decoys };
  };
  const orphanOf = (s) => { for (let c = s; c; c = c.parent) if (c.orphan) return c; return null; };

  // ── 5. routes ──
  const routeCache = new Map();
  function routesIn(file) {
    if (routeCache.has(file)) return routeCache.get(file);
    const out = [];
    const { code } = prep(file);
    for (const s of byFile.get(file) || []) {
      for (const c of callsOn(s, 'get|post|put|patch|delete|head|options|all|route')) {
        const a = c.args;
        const txt = (x) => code.slice(x.start, x.end).trim();
        let methods, path, handler = null, opts = null;
        if (c.verb === 'route') {
          if (!a[0] || !txt(a[0]).startsWith('{')) { noteUnmodelled(file, c.pos, `${s.name}.route(${txt(a[0] || { start: 0, end: 0 }).slice(0, 30)}) takes options the scanner could not read`); continue; }
          opts = a[0];
          const props = propsOf(code, opts);
          methods = props.method ? [...String(txt(props.method)).matchAll(/(['"`])([A-Za-z]+)\1/g)].map(x => x[2].toLowerCase()) : [];
          path = lit(props.url ? txt(props.url) : props.path ? txt(props.path) : '');
          handler = props.handler || null;
        } else {
          methods = [c.verb];
          path = a[0] ? lit(txt(a[0])) : null;
          if (a.length >= 3 && txt(a[1]).startsWith('{')) { opts = a[1]; handler = a[a.length - 1]; }
          else if (a.length === 2 && txt(a[1]).startsWith('{')) { opts = a[1]; handler = propsOf(code, a[1]).handler || null; }
          else handler = a[a.length - 1];
        }
        if (path == null || !methods.length || !handler) { noteUnmodelled(file, c.pos, `${s.name}.${c.verb}(${a[0] ? txt(a[0]).slice(0, 30) : ''}, ...) has a path or handler the scanner could not resolve`); continue; }
        const full = joinPath(s.prefix, path);
        const optGates = opts ? Object.entries(propsOf(code, opts)).filter(([k]) => HOOK.test(k)).map(([k, v]) => ({ kind: k, text: txt(v) })) : [];
        let st;
        const orphan = orphanOf(s);
        const og = optGates.map(h => ({ h, j: judgeHook(h.text, s) })).find(x => x.j.gate);
        const cg = og ? null : chainGate(s);
        if (og) st = { state: 'gated', full, why: `its ${og.h.kind} route option ${og.h.text.slice(0, 50)}: ${og.j.why}`, ...(og.j.unresolved ? { unresolved: og.j.unresolved } : {}) };
        else if (cg.j) st = { state: 'gated', full, why: `${cg.where}: ${cg.j.why}`, ...(cg.j.unresolved ? { unresolved: cg.j.unresolved } : {}) };
        else if (orphan) st = { state: 'unknown', full, why: `${orphan.label}: what its parent adds (hooks, a prefix) cannot be seen, so whether a gate sits above this route cannot be told` };
        else st = { state: 'ungated', full, why: `no onRequest / preHandler hook that refuses the caller is in its route options, its own scope or a parent scope (${s.label})${cg.decoys.length ? `; ${cg.decoys.join('; ').slice(0, 300)}` : ''}`, mount: `registered in ${s.label}` };
        for (const m of methods) out.push({ obj: s.name, method: m === 'all' ? 'post' : m, pos: c.pos, close: c.close, routePath: path, full, handler, st, fz: true });
      }
    }
    routeCache.set(file, out);
    return out;
  }
  return {
    apps: scopes.filter(s => !s.parent && !s.orphan).length,
    files: new Set(scopes.map(s => s.file)),
    objsIn: (file) => new Set((byFile.get(file) || []).map(s => s.name)),
    routesIn,
    unmodelledIn: (file) => { routesIn(file); return unmodelled.get(file) || []; },
  };
}

/** The properties of an object literal argument: { key: {start,end} of its value }. */
function propsOf(code, arg) {
  const out = {};
  const { flat } = prepare(code.slice(arg.start, arg.end));
  const t = code.slice(arg.start, arg.end);
  const open = flat.indexOf('{'); const close = open >= 0 ? matching(flat, open) : -1;
  if (open < 0 || close < 0) return out;
  for (const p of splitArgs(flat, open + 1, close)) {
    const s = t.slice(p.start, p.end);
    const m = s.match(/^\s*(?:(['"])([A-Za-z_$][\w$]*)\1|([A-Za-z_$][\w$]*))\s*:\s*/);
    if (m) out[m[2] || m[3]] = { start: arg.start + p.start + m[0].length, end: arg.start + p.end };
    else { const sh = s.trim().match(/^([A-Za-z_$][\w$]*)$/); if (sh) out[sh[1]] = { start: arg.start + p.start + s.indexOf(sh[1]), end: arg.start + p.start + s.indexOf(sh[1]) + sh[1].length }; }
  }
  return out;
}
