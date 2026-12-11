// Per-file analysis for `security.scan`: a taint-ish pattern engine over JavaScript and TypeScript text.
//
// How taint works here (and where it stops):
//  - sources: req/request/ctx members (body, query, params, headers, cookies, file(s), url...), destructured Request
//    parameters, browser location/queryParams, and archive entry paths;
//  - propagation: assignments and destructuring inside the enclosing block, plus arguments passed to a function declared
//    in the same file (its parameters become tainted in its body);
//  - sanitizers: Number()/parseInt()/encodeURIComponent()/basename()/whitelist .replace() remove taint from their span;
//  - not tracked: values that cross files, stored data read back from a database, object property flow, aliasing of
//    `req` itself. Findings are leads for a person, not proof.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepare, lineIndex, matching, splitArgs, statementEnd, enclosingBlockEnds, shannonEntropy } from './lexer.js';
import { likelySafe, maskSecrets, SECRET_RULE_IDS } from './tier.js';
export { SECRET_RULE_IDS };

// Sink names live in data (sinks.json), not in this file's source text.
const SINKS = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'sinks.json'), 'utf8'));
const SSRF_SINK_RE = new RegExp(`(?<![\\w$.])(?:${SINKS.ssrf.join('|')})\\s*\\(`, 'g');

const IDENT = '[A-Za-z_$][\\w$]*';
const SOURCE_RE = new RegExp([
  '(?<![\\w$])(?:req|request)\\.(?:body|query|params|headers|cookies|signedCookies|files?|rawBody|url|originalUrl|baseUrl|hostname|path)(?![\\w$])',
  '(?<![\\w$])(?:req|request)\\.(?:get|header)\\s*\\(',
  '(?<![\\w$])ctx\\.(?:request\\.)?(?:body|query|params|headers|cookies|url|path)(?![\\w$])',
  '(?<![\\w$])event\\.(?:queryStringParameters|pathParameters|body|headers)(?![\\w$])',
  '(?<![\\w$])(?:window\\.|document\\.)?location\\.(?:search|hash|href|pathname)(?![\\w$])',
  '(?<![\\w$])document\\.(?:URL|referrer|cookie|documentURI)(?![\\w$])',
  '(?<![\\w$])window\\.name(?![\\w$])',
  '(?<![\\w$.])(?:snapshot\\.)?queryParams(?:Map)?(?![\\w$])',
  '(?<![\\w$])entry\\.(?:path|fileName|entryName)(?![\\w$])',
].join('|'));
const REQUEST_PARAM_RE = /\(\s*(?:async\s+)?\{([^}]*)\}\s*:\s*(?:express\.)?Request\b/g;
const SAFE_CALLS = /(?<![\w$.])(?:Number|parseInt|parseFloat|Boolean|BigInt|encodeURIComponent|encodeURI|escape(?:Html|HTML)?|sanitize\w*|DOMPurify\.sanitize|path\.basename|basename|\w+\.escape|escapeId)\s*\(/g;

function stripSafe(flat, from, to) {
  let s = flat.slice(from, to);
  for (let guard = 0; guard < 20; guard++) {
    SAFE_CALLS.lastIndex = 0;
    const m = SAFE_CALLS.exec(s);
    if (!m) break;
    const open = m.index + m[0].length - 1;
    const close = matching(s, open);
    if (close < 0) break;
    s = s.slice(0, m.index) + ' '.repeat(close + 1 - m.index) + s.slice(close + 1);
  }
  return s;
}

// ---------- reachability refinements (r11 precision pass) ----------
// The refined taint state also treats these as breaking the flow from the request:
//  - a lookup on an untainted store keyed by request input (`sessions.get(req.cookies.token)`, `User.findByPk(id)`):
//    the attacker picks the key, the server holds the value;
//  - an allow-list ternary `['a','b'].includes(x) ? x : 'a'`: the result is a listed constant or the fallback;
//  - content sniffers (`fileType.fromBuffer`): they return a type from the library's fixed table.
// A finding that only the basic state reaches is not dropped silently: it goes to `suppressed` with this reason.

export const CLEARED_REASON = 'the value at this sink comes from a server-side lookup, an allow-list or a content-type check, not straight from the request';
const LOOKUP_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)((?:\??\.[A-Za-z_$][\w$]*)*)\??\.(?:get|getItem|findByPk|findById|findOne|findUnique|findFirst)\s*\(/g;
const SOURCEISH_ROOT = /^(?:req|request|ctx|event|location|document|window|URLSearchParams|params|query|body|headers|cookies|searchParams|formData|url|res|response)$/;
const SOURCEISH_CHAIN = /\.(?:headers|query|params|body|cookies|signedCookies|searchParams|request)\b/;
const SNIFFER_RE = /(?<![\w$.])(?:fileType\.fromBuffer|fileType\.fromFile|fileType\.fromStream|FileType\.fromBuffer|fileTypeFromBuffer|fileTypeFromFile|fileTypeFromStream)\s*\(/g;
const STR_LIT = /^(['"`])[^'"`$]*\1$/;

/** A module-level `const NAME = new Map([...]) | new Set([...]) | { k: 'v' }` holding only literals. */
function constTable(code, flat, name) {
  const d = new RegExp(`\\bconst\\s+${name.replace(/\$/g, '\\$')}\\s*=\\s*`).exec(flat);
  if (!d) return false;
  const s = d.index + d[0].length; let rhs = code.slice(s, statementEnd(flat, s));
  if (!/^\s*(?:Object\.freeze\s*\(\s*)?(?:new\s+(?:Map|Set)\s*\(|\{|\[)/.test(rhs)) return false;
  rhs = rhs.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, ' ').replace(/-?\d+(?:\.\d+)?/g, ' ').replace(/new\s+(?:Map|Set)|Object\.freeze/g, ' ').replace(/[A-Za-z_$][\w$]*\s*:/g, ' ');
  return /^[\s[\](){},:;]*$/.test(rhs);
}

function blank(s, from, to) { return s.slice(0, from) + ' '.repeat(Math.max(0, to - from)) + s.slice(to); }

/** Blank allow-list ternaries in `e` (flat text) using the matching `c` (same span of code text, strings intact). */
function stripAllowList(e, c) {
  const re = /\[\s*(?:(['"`])[^'"`]*\1\s*,?\s*)+\]\s*\.includes\s*\(/g; let m;
  while ((m = re.exec(c))) {
    const open = m.index + m[0].length - 1; const close = matching(e, open);
    if (close < 0) continue;
    const q = c.slice(close + 1).match(/^\s*\?/); if (!q) continue;
    const after = close + 1 + q[0].length; let depth = 0, colon = -1;
    for (let i = after; i < e.length; i++) {
      const ch = e[i];
      if ('([{'.includes(ch)) depth++; else if (')]}'.includes(ch)) { if (depth === 0) break; depth--; }
      else if (ch === ':' && depth === 0) { colon = i; break; }
    }
    if (colon < 0) continue;
    const norm = x => x.replace(/\s+/g, '');
    const arg = c.slice(open + 1, close), cons = c.slice(after, colon);
    let altEnd = colon + 1; depth = 0;
    for (; altEnd < e.length; altEnd++) { const ch = e[altEnd]; if ('([{'.includes(ch)) depth++; else if (')]}'.includes(ch)) { if (depth === 0) break; depth--; } else if ((ch === ',' || ch === ';') && depth === 0) break; }
    const alt = c.slice(colon + 1, altEnd).trim();
    if (norm(cons) === norm(arg) && STR_LIT.test(alt)) e = blank(e, m.index, altEnd);
  }
  return e;
}

// ---------- taint state for one file ----------

// `lookups`: 'all' clears any lookup on an untainted store (used only at path sinks, where the value picks a file the
// server names); 'const' clears only lookups on module-level constant tables (`const COLS = new Map([['a','b']])`).
// A value read back from a database or repository is data someone wrote: second-order SQL injection and stored XSS
// (second review, heldout2 V12/V13), so it is not cleared at any other sink.
function buildTaint(file, refined = false, { lookups = 'all' } = {}) {
  const { flat, code, mask } = file;
  const entries = []; // { name, re, start, end }
  const seen = new Set();
  const add = (name, start, end) => {
    const k = `${name}@${start}`;
    if (seen.has(k)) return false;
    seen.add(k);
    entries.push({ name, start, end, re: new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g') });
    return true;
  };
  const rootTainted = (root, pos) => entries.some(t => t.name === root && pos >= t.start && pos <= t.end);
  const stripReach = (e, exprStart, pos) => {
    for (let guard = 0; lookups && guard < 30; guard++) {
      LOOKUP_RE.lastIndex = 0; let m, hit = false;
      while ((m = LOOKUP_RE.exec(e))) {
        if (SOURCEISH_ROOT.test(m[1]) || SOURCEISH_CHAIN.test(m[2] || '') || rootTainted(m[1], pos)) continue;
        if (lookups === 'const' && (m[2] || !constTable(code, flat, m[1]))) continue;
        const close = matching(e, m.index + m[0].length - 1);
        if (close < 0) continue;
        e = blank(e, m.index, close + 1); hit = true; break;
      }
      if (!hit) break;
    }
    for (let guard = 0; guard < 10; guard++) {
      SNIFFER_RE.lastIndex = 0; const m = SNIFFER_RE.exec(e); if (!m) break;
      const close = matching(e, m.index + m[0].length - 1); if (close < 0) break;
      e = blank(e, m.index, close + 1);
    }
    return stripAllowList(e, code.slice(exprStart, exprStart + e.length));
  };
  const taintedAt = (exprStart, exprEnd, pos) => {
    let e = stripSafe(flat, exprStart, exprEnd);
    if (refined) e = stripReach(e, exprStart, pos);
    if (SOURCE_RE.test(e)) return true;
    for (const t of entries) {
      if (pos < t.start || pos > t.end) continue;
      t.re.lastIndex = 0;
      let m;
      while ((m = t.re.exec(e))) {
        // `{ id: 5 }` is an object key, not a use
        const after = e.slice(m.index + t.name.length).match(/^\s*:(?!:)/);
        const before = e.slice(0, m.index).match(/[{,]\s*$/);
        if (after && before) continue;
        return true;
      }
    }
    return false;
  };

  // candidate assignments
  const assigns = [];
  const declRe = new RegExp(`\\b(?:const|let|var)\\s+(${IDENT})\\s*(?::\\s*[^=;\\n(]+?)?\\s*=(?![=>])`, 'g');
  const destrRe = /\b(?:const|let|var)\s+\{([^}]*)\}\s*(?::\s*[^=;\n]+)?=(?![=>])/g;
  const plainRe = new RegExp(`(?<![\\w$.])(${IDENT})\\s*(?:\\+|\\|\\||\\?\\?)?=(?![=>])`, 'g');
  const exprOf = (idx) => { const end = statementEnd(flat, idx); return [idx, end]; };
  let m;
  while ((m = declRe.exec(flat))) { if (mask[m.index]) continue; const [s, e] = exprOf(m.index + m[0].length); assigns.push({ names: [m[1]], pos: m.index, s, e }); }
  while ((m = destrRe.exec(flat))) {
    if (mask[m.index]) continue;
    const [s, e] = exprOf(m.index + m[0].length);
    const names = m[1].split(',').map(x => x.trim()).filter(Boolean).map(x => { const parts = x.replace(/=.*$/, '').split(':'); return parts[parts.length - 1].trim().replace(/^\.\.\./, ''); }).filter(x => new RegExp(`^${IDENT}$`).test(x));
    assigns.push({ names, pos: m.index, s, e, destructure: true });
  }
  while ((m = plainRe.exec(flat))) {
    if (mask[m.index]) continue;
    const before = flat.slice(Math.max(0, m.index - 8), m.index);
    if (/\b(?:const|let|var)\s+$/.test(before)) continue; // handled by declRe
    if (/^(?:if|for|while|return|typeof|in|of|new|else)$/.test(m[1])) continue;
    const [s, e] = exprOf(m.index + m[0].length);
    assigns.push({ names: [m[1]], pos: m.index, s, e });
  }
  const ends = enclosingBlockEnds(flat, assigns.map(a => a.pos));
  for (const a of assigns) a.end = ends.get(a.pos) ?? flat.length;

  // destructured Request params: ({ body, params }: Request, res) => { ... }
  REQUEST_PARAM_RE.lastIndex = 0;
  const reqScopes = [];
  while ((m = REQUEST_PARAM_RE.exec(flat))) {
    const open = flat.indexOf('(', m.index);
    const close = matching(flat, open);
    if (close < 0) continue;
    let k = close + 1;
    // skip a return type annotation and the arrow
    const bodyOpen = flat.indexOf('{', k);
    const arrowOrBody = flat.slice(k, bodyOpen < 0 ? k : bodyOpen);
    let end = flat.length;
    if (bodyOpen >= 0 && !/[;]/.test(arrowOrBody)) { const bc = matching(flat, bodyOpen); end = bc < 0 ? flat.length : bc; }
    const names = m[1].split(',').map(x => x.trim()).filter(Boolean).map(x => { const parts = x.replace(/=.*$/, '').split(':'); return parts[parts.length - 1].trim(); });
    for (const nme of names) if (new RegExp(`^${IDENT}$`).test(nme)) reqScopes.push({ name: nme, start: m.index, end });
  }
  for (const r of reqScopes) add(r.name, r.start, r.end);

  // local functions, for argument -> parameter propagation
  const funcs = [];
  const fnRe1 = new RegExp(`\\bfunction\\s*\\*?\\s*(${IDENT})\\s*\\(`, 'g');
  const fnRe2 = new RegExp(`\\b(?:const|let|var)\\s+(${IDENT})\\s*(?::[^=]+)?=\\s*(?:async\\s*)?\\(`, 'g');
  for (const re of [fnRe1, fnRe2]) {
    while ((m = re.exec(flat))) {
      if (mask[m.index]) continue;
      const open = flat.indexOf('(', m.index + m[0].length - 1);
      const close = matching(flat, open);
      if (close < 0) continue;
      const after = flat.slice(close + 1, close + 40);
      if (re === fnRe2 && !/^\s*(?::[^=\n{]+)?=>/.test(after)) continue;
      const bodyOpen = flat.indexOf('{', close);
      let bodyEnd = bodyOpen < 0 ? flat.length : matching(flat, bodyOpen);
      if (bodyEnd < 0) bodyEnd = flat.length;
      const params = splitArgs(flat, open + 1, close).map(r => flat.slice(r.start, r.end).trim().replace(/^\.\.\./, '').replace(/[:=?].*$/s, '').trim());
      funcs.push({ name: m[1], params, bodyStart: bodyOpen < 0 ? close : bodyOpen, bodyEnd });
    }
  }

  // fixpoint
  for (let round = 0; round < 6; round++) {
    let changed = false;
    for (const a of assigns) {
      if (!taintedAt(a.s, a.e, a.pos)) continue;
      for (const nme of a.names) if (add(nme, a.pos, a.end)) changed = true;
    }
    for (const f of funcs) {
      const callRe = new RegExp(`(?<![\\w$.])${f.name.replace(/\$/g, '\\$')}\\s*\\(`, 'g');
      while ((m = callRe.exec(flat))) {
        if (mask[m.index] || m.index >= f.bodyStart - 0 && m.index <= f.bodyEnd && false) continue;
        const open = m.index + m[0].length - 1;
        const close = matching(flat, open);
        if (close < 0) continue;
        const args = splitArgs(flat, open + 1, close);
        args.forEach((ar, i) => {
          if (f.params[i] && new RegExp(`^${IDENT}$`).test(f.params[i]) && taintedAt(ar.start, ar.end, m.index)) {
            if (add(f.params[i], f.bodyStart, f.bodyEnd)) changed = true;
          }
        });
      }
    }
    if (!changed) break;
  }
  return { taintedAt, entries };
}

// ---------- sink rules ----------

const SQL_KW = /\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|DROP|CREATE|ALTER|PRAGMA|UNION|WHERE)\b/i;

/** Analyse one JS/TS file. Returns findings [{ruleId,line,col,message,snippet}]. */
export function analyzeSource(relPath, text, opts = {}) {
  const findings = [];
  const file = prepare(text);
  const { flat, code, mask } = file;
  const li = lineIndex(text);
  const suppressed = [];
  const taint = buildTaint(file, true, { lookups: 'const' });
  let pathTaintState = null;
  const pathTaint = () => (pathTaintState ||= buildTaint(file, true, { lookups: 'all' }));
  let basic = null;
  const basicTaint = () => (basic ||= buildTaint(file, false));
  const make = (ruleId, pos, message, extra) => {
    const line = li.lineOf(pos);
    const lineText = text.slice(li.starts[line - 1], li.starts[line] ?? text.length).replace(/\r?\n$/, '');
    // secret rules never carry the raw literal: the snippet is stored and served by the findings dashboard
    return { ruleId, line, col: li.colOf(pos), message, snippet: SECRET_RULE_IDS.has(ruleId) ? redact(lineText.trim()) : lineText.trim().slice(0, 200), ...extra };
  };
  const push = (ruleId, pos, message, extra = {}) => { findings.push(make(ruleId, pos, message, extra)); };
  /** A finding the precision pass drops: kept in `suppressed` with the reason, so a person can still look. */
  const suppress = (ruleId, pos, message, reason, extra = {}) => { suppressed.push({ ...make(ruleId, pos, message, extra), suppressedBecause: reason }); };
  const callArgs = (matchEnd) => { // matchEnd = index just past '('
    const open = matchEnd - 1;
    const close = matching(flat, open);
    if (close < 0) return null;
    return { open, close, args: splitArgs(flat, open + 1, close) };
  };
  const tainted = (a, pos) => taint.taintedAt(a.start, a.end, pos);
  const anyTainted = (c, pos) => c.args.some(a => tainted(a, pos));
  const cleared = (a, pos) => !tainted(a, pos) && basicTaint().taintedAt(a.start, a.end, pos);
  const anyCleared = (c, pos) => !anyTainted(c, pos) && c.args.some(a => basicTaint().taintedAt(a.start, a.end, pos));
  // path sinks: a lookup result (a user id, a stored name) picks a file under a folder the server names
  const pTainted = (a, pos) => pathTaint().taintedAt(a.start, a.end, pos);
  const pCleared = (a, pos) => !pTainted(a, pos) && basicTaint().taintedAt(a.start, a.end, pos);
  const pAnyTainted = (c, pos) => c.args.some(a => pTainted(a, pos));
  const pAnyCleared = (c, pos) => !pAnyTainted(c, pos) && c.args.some(a => basicTaint().taintedAt(a.start, a.end, pos));
  /** Report a taint sink: tainted -> finding; reached only without the refinements -> suppressed with the reason. */
  // `unless` returns a reason string (suppress), { downgrade } (keep the finding at low severity, with why) or null.
  const sink = (isTainted, isCleared, ruleId, pos, message, extra = {}) => {
    if (isTainted) {
      const why = extra.unless?.();
      if (typeof why === 'string') suppress(ruleId, pos, message, why, extra.props || {});
      else if (why?.downgrade) push(ruleId, pos, `${message} ${why.downgrade}`, { ...(extra.props || {}), severity: 'low', downgradedBecause: why.downgrade });
      else push(ruleId, pos, message, extra.props || {});
      return true;
    }
    if (isCleared) suppress(ruleId, pos, message, CLEARED_REASON, extra.props || {});
    return false;
  };
  // Path containment (review 2026-12-11, held-out V2-V4): suppressed only when
  //  - the checked variable holds a resolved path (declared from path.resolve / join / normalize, not raw input);
  //  - the check runs BEFORE the sink: before the fs call, or, for the join itself, as the first use of the result;
  //  - it rejects: `if (!p.startsWith(B) ...) return|throw|4xx` (no `&&`), or the sink sits inside `if (p.startsWith(B)) {}`;
  //  - B ends in a separator (`BASE + path.sep`, `'/srv/x/'`, a constant that ends in one), or a path.relative check.
  // A check that passes the first three but compares against a bare prefix keeps the finding at low severity:
  // '/srv/public-secret' starts with '/srv/public'.
  // a literal must name a folder before its trailing separator: startsWith('/') is passed by every absolute path (heldout2 V1)
  const SEP_END = /(?:\+\s*(?:path\.sep|sep|(['"`])[\\/]+\1)\s*$)|(?:[^'"`\\/\s][\\/]{1,2}(['"`])\s*$)/;
  const constEndsInSep = (id) => { const d = code.match(new RegExp(`\\b(?:const|let|var)\\s+${id.replace(/\$/g, '\\$')}\\s*=\\s*(['"\`])([^'"\`$]*)\\1`)); return !!d && /[\\/]$/.test(d[2]); };
  const containedPath = (pos, a) => {
    let name = (flat.slice(Math.max(0, pos - 160), pos).match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*(?:await\s+)?$/) || [])[1];
    if (!name && a) { const t = code.slice(a.start, a.end).trim(); if (/^[A-Za-z_$][\w$]*$/.test(t)) name = t; }
    if (!name) return null;
    const esc = name.replace(/\$/g, '\\$');
    const declRe = new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*(?::[^=;\\n]+)?=\\s*`, 'g'); let d, decl = null;
    while ((d = declRe.exec(flat)) && d.index <= pos) decl = d;
    if (!decl || !/^(?:await\s+)?path\.(?:resolve|join|normalize)\s*\(/.test(flat.slice(decl.index + decl[0].length, decl.index + decl[0].length + 40))) return null;
    const declEnd = statementEnd(flat, decl.index + decl[0].length);
    const joinMode = a === null;
    const limit = joinMode ? (enclosingBlockEnds(flat, [pos]).get(pos) ?? flat.length) : pos;
    // any later assignment (`p = decodeURIComponent(p)`) makes the checked value not the used one (heldout2 V2)
    const reassigned = new RegExp(`(?<![\\w$.])${esc}\\s*(?:[-+*/%]?=)(?![=>])`, 'g'); reassigned.lastIndex = declEnd;
    const ra = reassigned.exec(flat); if (ra && ra.index < limit) return null;
    const sinkBlockEnd = enclosingBlockEnds(flat, [pos]).get(pos);
    if (joinMode) { // the check must be the first use of the joined path
      const first = new RegExp(`(?<![\\w$.])${esc}(?![\\w$])`, 'g'); first.lastIndex = declEnd;
      const u = first.exec(flat); if (!u || !/^\s*\.startsWith\s*\(/.test(flat.slice(u.index + name.length, u.index + name.length + 20))) return null;
    }
    const re = new RegExp(`(!\\s*)?(?<![\\w$.])${esc}\\.startsWith\\s*\\(`, 'g'); re.lastIndex = declEnd; let m, weak = null;
    while ((m = re.exec(flat)) && m.index < limit) {
      const open = m.index + m[0].length - 1; const close = matching(flat, open);
      if (close < 0) continue;
      const ifm = flat.slice(Math.max(0, m.index - 200), m.index).match(/\bif\s*\(([^;{}]*)$/);
      if (!ifm) continue;
      const ifOpen = m.index - ifm[0].length + ifm[0].indexOf('('); const ifClose = matching(flat, ifOpen);
      if (ifClose < close) continue;
      // the check must run on every path to the sink: not inside another `if` the caller can skip (heldout2 V3, Koa)
      if (enclosingBlockEnds(flat, [ifOpen]).get(ifOpen) !== sinkBlockEnd) continue;
      const cond = flat.slice(ifOpen + 1, ifClose);
      let bs = ifClose + 1; while (/\s/.test(flat[bs] || '')) bs++;
      const be = flat[bs] === '{' ? matching(flat, bs) : statementEnd(flat, bs);
      const body = flat.slice(bs, be + 1);
      const structured = m[1]
        ? !/&&/.test(cond) && /\b(?:return|throw)\b|status\s*\(\s*4\d\d|sendStatus\s*\(\s*4\d\d|next\s*\(/.test(body) && (joinMode || be < pos)
        : !/\|\|/.test(cond) && flat[bs] === '{' && bs < pos && pos < be;
      if (!structured) continue;
      const arg = code.slice(open + 1, close).trim();
      if (SEP_END.test(arg) || (/^[A-Za-z_$][\w$]*$/.test(arg) && constEndsInSep(arg))) return `the path "${name}" is resolved and checked against its base directory plus a separator, with a rejecting branch, before use`;
      weak = { downgrade: `(Kept at low severity: "${name}" is checked with startsWith(${arg.slice(0, 60)}) before use, but the base has no trailing separator, so a sibling folder with the same prefix still passes.)` };
    }
    return weak;
  };
  // eval text built only from literals, numbers, Math.* and constant tables declared in this file
  const constExpr = (src, pos, depth = 0) => {
    if (depth > 4 || /\$\{/.test(src)) return false;
    let t = src.replace(/(['"`])(?:\\.|(?!\1)[^\\\n])*\1/g, ' 0 ');
    t = t.replace(/\bMath\.(?:floor|ceil|round|random|abs|min|max|trunc|pow|sign)\b/g, ' ').replace(/\.(?:toString|toFixed|join|length|trim)\b/g, ' ').replace(/(?<![\w$.])(?:String|Number|parseInt|parseFloat)\b/g, ' ');
    if (/[^\w$\s+\-*/%().,[\]?:<>=!&|]/.test(t)) return false;
    const names = new Set([...t.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)/g)].map(x => x[1]).filter(x => !/^(?:true|false|null|undefined)$/.test(x)));
    for (const id of names) {
      const esc = id.replace(/\$/g, '\\$');
      const re = new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*(?::[^=;\\n]+)?=(?![=>])`, 'g'); let m, decl = null;
      while ((m = re.exec(flat)) && m.index < pos) decl = m;
      if (!decl) return false;
      const writes = [...flat.matchAll(new RegExp(`(?<![\\w$.])${esc}\\s*(?:[-+*/%]?=)(?![=>])`, 'g'))];
      if (writes.some(w => !/\b(?:const|let|var)\s+$/.test(flat.slice(Math.max(0, w.index - 8), w.index)))) return false;
      const s = decl.index + decl[0].length; const rhs = code.slice(s, statementEnd(flat, s)).replace(/;\s*$/, '');
      if (/^\s*\[/.test(rhs)) { if (!/^\s*\[\s*(?:(?:(['"`])[^'"`$]*\1|-?\d+(?:\.\d+)?)\s*,?\s*)*\]\s*$/.test(rhs)) return false; continue; }
      if (!constExpr(rhs, decl.index, depth + 1)) return false;
    }
    return true;
  };
  const stringBuilt = (a) => { // template with ${} or a '+' joining a string
    const seg = code.slice(a.start, a.end);
    if (/\$\{/.test(seg)) return true;
    for (let i = a.start; i < a.end; i++) if (flat[i] === '+' && !mask[i]) return /['"`]/.test(seg);
    return false;
  };
  const isConstantArg = (a) => /^\s*(?:['"`][^$]*['"`]|\d+)\s*$/.test(code.slice(a.start, a.end)) && !/\$\{/.test(code.slice(a.start, a.end));

  const scan = (re, fn) => {
    re.lastIndex = 0; let m;
    while ((m = re.exec(flat))) {
      if (mask[m.index]) continue;
      const c = callArgs(m.index + m[0].length);
      if (!c) continue;
      fn(m, c);
    }
  };

  // SQL
  scan(/(?<![\w$])(?:\w+\.)*(?:query|execute|raw|prepare|exec|queryRawUnsafe|\$queryRawUnsafe|\$executeRawUnsafe|all|get|run)\s*\(/g, (m, c) => {
    const first = c.args[0]; if (!first) return;
    const name = m[0].match(/(\w+|\$\w+)\s*\($/)[1];
    const generic = new Set(['all', 'get', 'run', 'exec', 'prepare']);
    const text0 = code.slice(first.start, first.end);
    if (generic.has(name) && !SQL_KW.test(text0)) return;
    if (!stringBuilt(first)) return;
    if (!SQL_KW.test(text0) && !/^(?:\w+\.)*(?:query|execute|raw)/.test(m[0])) return;
    sink(tainted(first, m.index), cleared(first, m.index), 'js/sql-injection', m.index, 'Request input reaches a SQL string built by interpolation or concatenation.');
  });
  // NoSQL $where
  { const re = /\$where\s*:\s*/g; let m;
    while ((m = re.exec(flat))) {
      if (mask[m.index] && !/\$where/.test(code.slice(m.index, m.index + 6))) continue;
      const end = statementEnd(flat, m.index + m[0].length);
      const a = { start: m.index + m[0].length, end: Math.min(end, endOfProp(flat, m.index + m[0].length)) };
      if (stringBuilt(a) && tainted(a, m.index)) push('js/nosql-injection', m.index, 'Request input is spliced into a $where JavaScript string.');
    }
  }
  // NoSQL operator injection: .find({ field: req.body.x })
  scan(/(?<![\w$])\w+\.(?:find|findOne|findOneAndUpdate|findOneAndDelete|update|updateOne|updateMany|deleteOne|deleteMany|remove|count|countDocuments)\s*\(/g, (m, c) => {
    const a = c.args[0]; if (!a) return;
    const t = code.slice(a.start, a.end).trim();
    if (!t.startsWith('{')) return;
    if (/\bwhere\s*:/.test(t)) return; // sequelize-style
    if (/^\{[^{}]*:\s*(?:req|request)\.(?:body|query|params)\.[\w$.]+\s*[,}]/.test(t) || /^\{[^{}]*:\s*(?:req|request)\.(?:body|query)\s*[,}]/.test(t)) {
      const msg = 'A request value is used directly as a query filter; an object such as {"$ne":null} would change the query.';
      const onlyParams = !/:\s*(?:req|request)\.(?:body|query)\b/.test(t);
      if (onlyParams) suppress('js/nosql-injection', m.index, msg, 'Express route parameters (req.params) are always strings, so they cannot carry a query operator object');
      else if (c.args.length < 2 && /\.(?:update|updateOne|updateMany|findOneAndUpdate)\s*\($/.test(m[0])) suppress('js/nosql-injection', m.index, msg, 'a one-argument update() sets values on a loaded record (an ORM instance update); it is not a query filter');
      else push('js/nosql-injection', m.index, msg);
    }
  });
  // command injection
  scan(/(?<![\w$.])(?:(?:child_process|childProcess|cp)\.)?(?:exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\(/g, (m, c) => {
    const name = m[0].replace(/\s*\($/, '').split('.').pop();
    const first = c.args[0]; if (!first) return;
    const isShell = name === 'exec' || name === 'execSync' || /shell\s*:\s*true/.test(code.slice(c.open, c.close));
    if (!/^(?:exec|execSync|spawn|spawnSync|execFile|execFileSync)$/.test(name)) return;
    if ((name === 'spawn' || name === 'spawnSync' || name === 'execFile' || name === 'execFileSync') && !isShell) {
      return; // argument-array form without a shell
    }
    if (sink(tainted(first, m.index), cleared(first, m.index), 'js/command-injection', m.index, `Request input reaches ${name}() with a shell.`)) return;
    if (isShell && stringBuilt(first)) push('js/command-injection', m.index, `${name}() runs a shell command built by interpolation; confirm every part is constant or allow-listed.`, { severity: 'medium' });
  });
  // path traversal
  scan(/(?<![\w$])(?:(?:fs|fsp|promises|fs\.promises)\.)(?:readFile|readFileSync|writeFile|writeFileSync|appendFile|appendFileSync|createReadStream|createWriteStream|readdir|readdirSync|unlink|unlinkSync|rm|rmSync|rmdir|stat|statSync|open|openSync|copyFile|copyFileSync|rename|renameSync|mkdir|mkdirSync)\s*\(/g, (m, c) => {
    if (c.args[0]) sink(pTainted(c.args[0], m.index), pCleared(c.args[0], m.index), 'js/path-traversal', m.index, 'Request input builds a file path used by fs.', { unless: () => containedPath(m.index, c.args[0]) });
  });
  scan(/(?<![\w$.])(?:readFile|readFileSync|createReadStream|createWriteStream|writeFile|writeFileSync)\s*\(/g, (m, c) => {
    if (c.args[0]) sink(pTainted(c.args[0], m.index), pCleared(c.args[0], m.index), 'js/path-traversal', m.index, 'Request input builds a file path used by fs.', { unless: () => containedPath(m.index, c.args[0]) });
  });
  scan(/(?<![\w$])res(?:ponse)?\.(?:sendFile|sendfile|download)\s*\(/g, (m, c) => {
    if (c.args[0]) sink(pTainted(c.args[0], m.index), pCleared(c.args[0], m.index), 'js/path-traversal', m.index, 'Request input chooses the file sent to the client.', { unless: () => containedPath(m.index, c.args[0]) });
  });
  scan(/(?<![\w$])path\.(?:join|resolve)\s*\(/g, (m, c) => {
    sink(pAnyTainted(c, m.index), pAnyCleared(c, m.index), 'js/path-traversal', m.index, 'Request input is joined into a path; check the result stays under a fixed base directory.', { props: { severity: 'medium' }, unless: () => containedPath(m.index, null) });
  });
  // SSRF
  scan(SSRF_SINK_RE, (m, c) => {
    const first = c.args[0]; if (!first) return;
    sink(tainted(first, m.index), cleared(first, m.index), 'js/ssrf', m.index, 'Request input chooses the target of a server-side HTTP request.');
  });
  // eval / Function / vm
  scan(/(?<![\w$.])(?:eval|(?:new\s+)?Function|vm\.(?:runInContext|runInNewContext|runInThisContext)|new\s+vm\.Script)\s*\(/g, (m, c) => {
    if (c.args.length === 0) return;
    const isFn = /Function/.test(m[0]);
    // only the first argument of eval / vm.run* / new vm.Script is code; every argument of Function is
    const codeArgs = isFn ? c.args : c.args.slice(0, 1);
    const ci = 'Request input is evaluated as code.';
    if (sink(codeArgs.some(a => tainted(a, m.index)), codeArgs.some(a => cleared(a, m.index)), 'js/code-injection', m.index, ci)) return;
    if (!isFn && c.args.slice(1).some(a => tainted(a, m.index))) {
      // the context data is still code when the constant code hands it to an evaluator: 'safeEval(input)', 'eval(x)'
      const code0 = code.slice(c.args[0].start, c.args[0].end);
      if (/(?:eval|Eval|Function|exec|compile|runIn\w*|require|import)\s*\(/.test(code0) || !isConstantArg(c.args[0])) { push('js/code-injection', m.index, ci); return; }
      suppress('js/code-injection', m.index, ci, 'only the first argument is evaluated as code; it is a constant that does not evaluate the request value passed in the context object');
    }
    const last = c.args[c.args.length - 1];
    const constArgs = c.args.every(a => isConstantArg(a));
    if (isFn && constArgs) return;
    if (/vm\./.test(m[0]) && c.args.slice(0, 1).every(a => isConstantArg(a))) return;
    if (!constArgs || (!isFn && !isConstantArg(c.args[0]))) {
      const ue = 'Dynamic evaluation with a non-constant argument.';
      if (!isFn && constExpr(code.slice(c.args[0].start, c.args[0].end), m.index)) suppress('js/unsafe-eval', m.index, ue, 'the evaluated text is built only from literals, numbers, Math.* and constant tables in this file (a constant source)');
      else push('js/unsafe-eval', m.index, ue);
    }
  });
  // XSS
  scan(/(?<![\w$])res(?:ponse)?\.(?:send|write|end)\s*\(/g, (m, c) => {
    const first = c.args[0]; if (!first) return;
    const ft = code.slice(first.start, first.end);
    if (/^\s*\{/.test(ft)) return;
    sink(tainted(first, m.index), cleared(first, m.index), 'js/reflected-xss', m.index, 'Request input is written to the response body.', { unless: () =>
      /\.digest\s*\(/.test(ft) ? 'the response is a hash digest of the input (hex or base64), which cannot carry markup'
        : /^\s*(?:await\s+)?(?:fs\.|fsp\.|promises\.)?readFile(?:Sync)?\s*\(/.test(ft) ? 'the response is the contents of a file, not the request string (the choice of file is reported as path traversal)' : null });
  });
  scan(/\bbypassSecurityTrust(?:Html|Script|Style|Url|ResourceUrl)\s*\(/g, (m, c) => {
    const a = c.args[0]; if (!a || isConstantArg(a)) return;
    push('js/dom-xss', m.index, 'Angular sanitisation is bypassed for a non-constant value.');
  });
  scan(/(?<![\w$])(?:document\.write|document\.writeln|insertAdjacentHTML)\s*\(/g, (m, c) => {
    const a = c.args[c.args.length - 1]; if (!a || isConstantArg(a)) return;
    push('js/dom-xss', m.index, 'HTML is written to the document from a non-constant value.');
  });
  { const re = /\.(?:innerHTML|outerHTML)\s*(?:\+)?=(?![=>])\s*/g; let m;
    while ((m = re.exec(flat))) {
      if (mask[m.index]) continue;
      const s = m.index + m[0].length; const e = statementEnd(flat, s);
      const a = { start: s, end: e };
      const t = code.slice(s, e).trim();
      if (!t || /^(?:(['"`])\1|['"][^'"$]*['"]|`[^$`]*`)$/.test(t)) continue;
      push('js/dom-xss', m.index, 'innerHTML/outerHTML receives a non-constant value.', tainted(a, m.index) ? { severity: 'high' } : {});
    }
  }
  scan(/dangerouslySetInnerHTML\s*=\s*\{\{\s*__html\s*:\s*/g, (m) => {
    push('js/dom-xss', m.index, 'dangerouslySetInnerHTML with a non-constant value.');
  });
  // open redirect
  scan(/(?<![\w$])res(?:ponse)?\.redirect\s*\(/g, (m, c) => {
    const target = c.args[c.args.length - 1];
    if (target) sink(tainted(target, m.index), cleared(target, m.index), 'js/open-redirect', m.index, 'Request input chooses the redirect target.');
  });
  // XXE
  scan(/(?<![\w$])\w*(?:parseXml|parseXmlString|parseFromString|xml2js\.parseString|parseString|libxml\.parseXml)\s*\(/g, (m, c) => {
    if (/^\w*parseFromString$/.test(m[0].replace(/\s*\($/, ''))) { if (!/xml/i.test(code.slice(c.open, c.close))) return; }
    if (c.args[0] && tainted(c.args[0], m.index)) push('js/xxe', m.index, 'Request data is parsed as XML; make sure external entities and DTDs are disabled.');
  });
  { const re = /\b(?:noent\s*:\s*true|xmlRegisterFsInputProviders\s*\()/g; let m;
    while ((m = re.exec(flat))) { if (mask[m.index]) continue; push('js/xxe', m.index, 'XML parser configured to load external entities.'); }
  }
  // directory listing
  scan(/(?<![\w$.])serveIndex\s*\(/g, (m) => push('js/directory-listing', m.index, 'serveIndex publishes a directory listing.'));
  // CORS
  scan(/(?<![\w$.])cors\s*\(/g, (m, c) => {
    const inner = code.slice(c.open + 1, c.close).trim();
    if (inner === '' || /origin\s*:\s*(?:true|['"]\*['"])/.test(inner)) push('js/cors-wildcard', m.index, 'CORS allows any origin.');
  });
  { const re = /Access-Control-Allow-Origin['"]\s*,\s*['"]\*['"]/gi; let m;
    while ((m = re.exec(code))) push('js/cors-wildcard', m.index, 'Access-Control-Allow-Origin set to *.'); }
  // weak hash
  scan(/(?<![\w$])createHash\s*\(/g, (m, c) => {
    const a = c.args[0]; if (!a) return;
    const v = code.slice(a.start, a.end).trim().replace(/^['"`]|['"`]$/g, '').toLowerCase();
    if (v === 'md5' || v === 'sha1' || v === 'sha-1') {
      const near = code.slice(Math.max(0, m.index - 200), c.close + 120).toLowerCase();
      const pw = /passw|pwd|credential/.test(near);
      if (!pw && /checksum|\.md5\b|etag|fingerprint|cache[-_ ]?key|dedup/.test(near)) suppress('js/weak-hash', m.index, `${v.toUpperCase()} is a weak hash.`, `${v.toUpperCase()} is used as a file checksum or cache key here, not to protect a secret`);
      else push('js/weak-hash', m.index, `${v.toUpperCase()} is a weak hash.`, pw ? { severity: 'medium' } : {});
    }
  });
  // JWT
  { const re = /algorithms?\s*:\s*\[?[^\]\n;]*['"]none['"]/gi; let m;
    while ((m = re.exec(code))) push('jwt/none-algorithm', m.index, 'The "none" algorithm is accepted.'); }
  { const re = /\bignoreExpiration\s*:\s*true/g; let m;
    while ((m = re.exec(flat))) if (!mask[m.index]) push('jwt/ignore-expiration', m.index, 'Token expiry is ignored.'); }
  scan(/(?<![\w$.])(?:jwt\.(?:sign|verify)|jsonwebtoken\.(?:sign|verify)|jws\.(?:sign|verify))\s*\(/g, (m, c) => {
    const isVerify = /verify/.test(m[0]);
    const secretArg = c.args[1];
    if (secretArg) {
      const lit = code.slice(secretArg.start, secretArg.end).trim().match(/^(['"`])((?:(?!\1).)*)\1$/s);
      if (lit && !/\$\{/.test(lit[2])) {
        if (lit[2].length < 32) push('jwt/weak-secret', m.index, `JWT secret is a ${lit[2].length}-character literal.`);
        else push('js/hardcoded-secret', m.index, 'JWT secret is a string literal.');
      }
    }
    if (/^jws\./.test(m[0]) && isVerify) push('jwt/no-algorithm-pin', m.index, 'jws.verify reads the algorithm from the token header.');
    else if (isVerify && /^(?:jwt|jsonwebtoken)\./.test(m[0]) && !/algorithms/.test(code.slice(c.open, c.close))) {
      // only a check in THIS function that REJECTS other algorithms counts: `if (alg === 'HS256') warn()` rejects nothing
      // (held-out V10), `if (alg !== 'none') return verify(...)` trusts unsigned tokens otherwise and a neighbouring
      // function's check covers nothing (heldout2 V9/V10); a `switch (header.alg) { ... default: throw }` does pin it
      const winStart = Math.max(0, m.index - 800); let fnAt = winStart;
      for (const x of flat.slice(winStart, m.index).matchAll(/\bfunction\b[^{;]*\{|=>\s*\{/g)) fnAt = winStart + x.index;
      const before = code.slice(fnAt, m.index);
      const rej = /header\??\.alg\s*!==?\s*(['"`])([^'"`]+)\1\s*\)\s*\{?\s*(?:throw\b|return\s*(?:null|undefined|false|;|\}|res\.|ctx\.|next\s*\())/.exec(before);
      const pinnedHere = (rej && rej[2].toLowerCase() !== 'none') || /switch\s*\(\s*[\w$.?]*header\??\.alg\s*\)\s*\{[\s\S]*?default\s*:\s*throw\b/.test(before);
      if (pinnedHere) suppress('jwt/no-algorithm-pin', m.index, 'jwt.verify without an algorithms list.', 'tokens whose header algorithm is not the fixed one are rejected (return/throw) just before verify', { severity: 'low' });
      else push('jwt/no-algorithm-pin', m.index, 'jwt.verify without an algorithms list.', { severity: 'low' });
    }
  });
  scan(/(?<![\w$.])(?:expressJwt|expressjwt|jwt)\s*\(\s*(?=[({a-zA-Z])/g, (m, c) => {
    if (/^jwt\s*\(/.test(m[0]) && !/secret/.test(code.slice(c.open, c.close))) return;
    if (!/algorithms/.test(code.slice(c.open, c.close))) push('jwt/no-algorithm-pin', m.index, 'express-jwt middleware without an algorithms list.');
  });
  // hard-coded secrets in calls
  scan(/(?<![\w$.])(?:\w+\.)?createHmac\s*\(/g, (m, c) => {
    const a = c.args[1]; if (!a) return;
    const lit = code.slice(a.start, a.end).trim().match(/^(['"`])((?:(?!\1).)*)\1$/s);
    if (lit && lit[2].length >= 6 && !/\$\{/.test(lit[2])) push('js/hardcoded-secret', m.index, 'HMAC key is a string literal.');
  });
  scan(/(?<![\w$.])(?:cookieParser|cookieSession|session|expressSession)\s*\(/g, (m, c) => {
    const a = c.args[0]; if (!a) return;
    const t = code.slice(a.start, a.end).trim();
    const lit = t.match(/^(['"`])((?:(?!\1).)*)\1$/s) || t.match(/secret\s*:\s*(['"`])((?:(?!\1).)*)\1/s);
    if (lit && lit[2].length >= 3 && !/\$\{/.test(lit[2])) push('js/hardcoded-secret', m.index, 'Cookie/session signing secret is a string literal.');
  });

  // secret literals in source text (raw text, so comments are scanned too)
  scanSecretsInText(relPath, text, li, findings, suppressed);

  // missing auth
  if (!opts.skipAuth) findAuthGaps(file, li, findings, opts, suppressed);

  // second review ruling: nothing a filter judges safe is removed; it is listed after the rest, in the likely-safe tier
  const kept = dedupe(findings);
  const keptKeys = new Set(kept.map(f => `${f.ruleId}:${f.line}`));
  for (const f of dedupe(suppressed)) if (!keptKeys.has(`${f.ruleId}:${f.line}`)) kept.push(likelySafe(f, f.suppressedBecause));
  return kept;
}

function endOfProp(flat, from) {
  let depth = 0;
  for (let i = from; i < flat.length; i++) {
    const ch = flat[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) return i; depth--; }
    else if (ch === ',' && depth === 0) return i;
  }
  return flat.length;
}

function dedupe(list) {
  const seen = new Set(); const out = [];
  for (const f of list) { const k = `${f.ruleId}:${f.line}`; if (seen.has(k)) continue; seen.add(k); out.push(f); }
  return out;
}

// ---------- secrets ----------

const KEY_PREFIXES = [
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key id'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/, 'GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{50,}\b/, 'GitHub fine-grained token'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, 'Slack token'],
  [/\bsk_live_[0-9a-zA-Z]{16,}\b/, 'Stripe live key'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}\b/, 'Anthropic API key'],
  [/\bsk-[A-Za-z0-9]{32,}\b/, 'OpenAI-style API key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'Google API key'],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/, 'SendGrid key'],
  [/-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/, 'private key'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, 'JSON Web Token'],
];
const SECRET_NAME = /(?:secret|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|private[_-]?key|client[_-]?secret|credential|signing[_-]?key|token)/i;
const PLACEHOLDER = /^(?:|x+|\*+|changeme|change[-_ ]me|example|sample|test|dummy|placeholder|todo|your[-_ ].*|<.*>|\$\{.*\}|\{\{.*\}\}|%.*%|process\.env.*|null|undefined|true|false|none|password|secret|token|string|\.\.\.|[a-z]+(?:[-_ ][a-z]+)*)$/i;

function scanSecretsInText(relPath, text, li, findings, suppressed = []) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 4000) continue;
    if (/(?:integrity|sha\d{3}-|data:[a-z]+\/[a-z0-9.+-]+;base64)/.test(line)) continue;
    const pos = li.starts[i];
    let hit = false;
    for (const [re, label] of KEY_PREFIXES) {
      const m = re.exec(line);
      if (m) {
        if (/EXAMPLE|example|your[-_]/i.test(m[0])) continue;
        findings.push({ ruleId: 'js/hardcoded-secret', line: i + 1, col: m.index + 1, message: `Looks like a ${label}.`, snippet: redact(line.trim()) });
        hit = true; break;
      }
    }
    if (hit) continue;
    // NAME = 'literal' with a secret-like name and a high-entropy / long value
    const m = line.match(/(?:^|[\s,{(])['"]?([\w$.-]*)['"]?\s*[:=]\s*(['"`])([^'"`\n]{12,})\2/);
    if (!m) continue;
    const name = m[1]; const val = m[3];
    if (!SECRET_NAME.test(name) || /(?:^|[_.-])(?:path|file|dir|url|uri|header|name|label|type|field|key[_-]?name|env|id)$/i.test(name)) continue;
    if (PLACEHOLDER.test(val) || /\s/.test(val) || /^(?:https?:|\/|\.\/|[A-Z_]{4,}$)/.test(val)) continue;
    if (val.includes('${')) continue;
    const ent = shannonEntropy(val);
    const cls = /^[A-Fa-f0-9]+$/.test(val) ? 3.0 : 3.6;
    if (val.length >= 16 && ent >= cls && /^0x[0-9a-fA-F]{40}$/.test(val)) {
      suppressed.push({ ruleId: 'js/high-entropy-secret', line: i + 1, col: (m.index || 0) + 1, message: `High-entropy literal assigned to "${name}".`, snippet: redact(line.trim()), suppressedBecause: 'a 20-byte 0x… value is a public blockchain (EVM) address, not a secret' });
      continue;
    }
    if (val.length >= 16 && ent >= cls) findings.push({ ruleId: 'js/high-entropy-secret', line: i + 1, col: (m.index || 0) + 1, message: `High-entropy literal (${ent.toFixed(1)} bits/char) assigned to "${name}".`, snippet: redact(line.trim()) });
  }
}

// second review: the old redact left secrets under 12 characters, and literals with an inner quote, in clear
function redact(s) { return maskSecrets(s).slice(0, 200); }

/** Config-file credentials (yaml, .env, properties). */
export function analyzeConfig(relPath, text) {
  const findings = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*#/.test(line) || line.length > 2000) continue;
    const m = line.match(/^\s*(?:-\s*)?(?:export\s+)?['"]?([A-Za-z0-9_.-]+)['"]?\s*[:=]\s*(?:'([^']*)'|"([^"]*)"|([^\s#]+))\s*(?:#.*)?$/);
    if (!m) continue;
    const name = m[1]; const val = (m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (!SECRET_NAME.test(name) || /(?:^|[_.-])(?:path|file|dir|url|uri|header|name|label|type|field|env|id|length|expiry|ttl|enabled|required|min|max)$/i.test(name)) continue;
    if (val.length < 4 || PLACEHOLDER.test(val) || /^\$|^\{\{|^<|^%|^process\.env|^env\./i.test(val) || /^(?:true|false|null|yes|no|\d+)$/i.test(val)) continue;
    findings.push({ ruleId: 'config/hardcoded-credential', line: i + 1, col: 1, message: `Literal value assigned to "${name}".`, snippet: `${name}: ${val.length >= 10 ? val.slice(0, 2) + '***' : '***'}` });
  }
  const keys = [];
  for (const [re, label] of KEY_PREFIXES) {
    for (let i = 0; i < lines.length; i++) { const m = re.exec(lines[i]); if (m && !/EXAMPLE|example/.test(m[0])) keys.push({ ruleId: 'js/hardcoded-secret', line: i + 1, col: m.index + 1, message: `Looks like a ${label}.`, snippet: redact(lines[i].trim()) }); }
  }
  return dedupe([...findings, ...keys]);
}

// ---------- missing auth ----------

const AUTH_IDENT = /(?:auth|jwt|passport|session|requireAuth|isAuthorized|isAuthenticated|authenticate|verifyToken|requireApiAuth|requireScope|requireLocal|requireOperator|guard|protect|permission|isAdmin|isAccounting|appendUserId|denyAll|csrf|checkToken|ensureLoggedIn|bearer|apiKey|operator)/i;
// A path-less app.use(mw) covers every later route only when mw is a real gate; a name like updateAuthenticatedUsers() just fills a map.
const STRICT_GATE = /(?:(?<![A-Za-z])(?:require|ensure|verify|check|must|is)[A-Za-z]*(?:Auth|Login|Token|Scope|Operator|Admin|User)[A-Za-z]*|authenticate\b|passport|authorize\b|expressJwt|jwt\s*\(|bearer|denyAll|isAuthorized|requireApiAuth|requireScopedApiAuth)/;
const PUBLIC_PATH = /(?:login|signin|sign-in|signup|sign-up|register|logout|reset|forgot|verify|callback|webhook|hook|oauth|token|health|ping|status|contact|subscribe|captcha|csrf|public|\.well-known|mcp|pair|ui\/session)/i;
const ROUTE_RE = /(?<![\w$])(\w+)\.(post|put|patch|delete)\s*\(\s*(['"`])([^'"`]*)\3/g;
const USE_RE = /(?<![\w$])(\w+)\.(use|all|get|post|put|patch|delete)\s*\(/g;

function pathToRegex(p) {
  const esc = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:[\w$]+/g, '[^/]+').replace(/\\\*/g, '.*').replace(/\*/g, '.*');
  return new RegExp(`^${esc}(?:/|$)`);
}

function findAuthGaps(file, li, findings, opts, suppressed = []) {
  const { flat, code, mask } = file;
  const covered = []; // { re, from }
  let anyGlobal = false;
  let m;
  USE_RE.lastIndex = 0;
  while ((m = USE_RE.exec(flat))) {
    if (mask[m.index]) continue;
    const open = m.index + m[0].length - 1;
    const close = matching(flat, open);
    if (close < 0) continue;
    const args = splitArgs(flat, open + 1, close);
    if (!args.length) continue;
    const firstText = code.slice(args[0].start, args[0].end).trim();
    const pathLit = firstText.match(/^(['"`])([^'"`]*)\1$/);
    const rest = pathLit ? args.slice(1) : args;
    const hasAuth = rest.some(a => AUTH_IDENT.test(code.slice(a.start, a.end)));
    if (!hasAuth) continue;
    if (m[2] !== 'use' && !pathLit) continue;
    if (m[2] !== 'use' && m[2] !== 'all' && !pathLit) continue;
    if (pathLit) covered.push({ re: pathToRegex(pathLit[2].replace(/\/$/, '')), from: m.index, method: m[2] });
    else if (rest.some(a => STRICT_GATE.test(code.slice(a.start, a.end)))) { covered.push({ re: /.*/, from: m.index, method: 'use' }); anyGlobal = true; }
  }
  // A method + path with captcha-verifying MIDDLEWARE in one of its registrations is a public form (anonymous by
  // design, bot-gated). Express runs every registration of the same method and path in order, so the gate covers
  // the others. Review 2026-12-11 (held-out V5/V6): another method on the same path is not gated, and a handler body
  // that merely reads req.body.captcha verifies nothing, so function literals and non-verifier names do not count.
  // a verifier verb is required: `recaptchaConfig` only sets a site key (heldout2 V6)
  const CAPTCHA_MW = /(?:verify|check|validate|require|ensure)\w*captcha|captcha\w*(?:verif|check|valid|guard|required)/i;
  const FN_LIT = /^(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/;
  const captchaGated = new Set();
  ROUTE_RE.lastIndex = 0;
  while ((m = ROUTE_RE.exec(code))) {
    if (mask[m.index]) continue;
    const openIdx = m.index + m[0].indexOf('('); const close = matching(flat, openIdx);
    if (close < 0) continue;
    const mws = splitArgs(flat, openIdx + 1, close).slice(1).map(a => code.slice(a.start, a.end).trim());
    if (mws.some(t => CAPTCHA_MW.test(t) && !FN_LIT.test(t))) captchaGated.add(`${m[2]} ${m[4]}`);
  }
  ROUTE_RE.lastIndex = 0;
  while ((m = ROUTE_RE.exec(code))) {
    if (mask[m.index]) continue;
    const obj = m[1];
    if (!/^(?:app|router|server|api|\w*Router|\w+App|route|routes|v\d)$/i.test(obj)) continue;
    const openIdx = m.index + m[0].indexOf('(');
    const close = matching(flat, openIdx);
    if (close < 0) continue;
    const args = splitArgs(flat, openIdx + 1, close);
    const routePath = (code.slice(args[0].start, args[0].end).match(/['"`]([^'"`]*)['"`]/) || [])[1] ?? '';
    if (PUBLIC_PATH.test(routePath)) continue;
    const handlerText = code.slice(args[1] ? args[1].start : close, close);
    if (!args[1]) continue;
    if (args.slice(1).some(a => AUTH_IDENT.test(code.slice(a.start, a.end)))) continue;
    if (/(?:req\.(?:principal|user|auth|session)|requireAuth|isAuthenticated|authenticated|status\(\s*40[13]\s*\)|verifyBearer|authorize\()/.test(handlerText)) continue;
    if (covered.some(c => c.from < m.index && c.re.test(routePath.replace(/\/$/, '')))) continue;
    const prefixes = opts.repoAuthPrefixes || [];
    if (prefixes.some(pre => routePath === pre || routePath.startsWith(pre.endsWith('/') ? pre : pre + '/'))) continue; // behind a repo-wide auth mount
    if (/^(?:router|\w*Router|routes?)$/i.test(obj) && (anyGlobal || prefixes.length)) continue; // router mounted behind an auth middleware elsewhere
    const line = li.lineOf(m.index);
    const f = { ruleId: 'express/missing-auth', line, col: li.colOf(m.index), message: `${m[2].toUpperCase()} ${routePath || '(dynamic path)'} writes data and no authentication middleware is in its chain.`, snippet: code.slice(li.starts[line - 1], li.starts[line] ?? code.length).trim().slice(0, 200) };
    // a captcha stops bots, not strangers: a write to ONE resource (`/:id/email`) is not a public form (heldout2 V5)
    if (captchaGated.has(`${m[2]} ${routePath}`) && !/:[A-Za-z_]/.test(routePath)) suppressed.push({ ...f, suppressedBecause: `${m[2].toUpperCase()} ${routePath} is a public form: a captcha-verifying middleware is registered on this method and path` });
    else findings.push(f);
  }
}

/** Prefixes ('/api', '/') this file mounts behind an auth middleware via app.use(prefix, ...auth...). */
export function authMountPrefixes(text) {
  const { flat, code, mask } = prepare(text);
  const re = /(?<![\w$])\w+\.use\s*\(/g; let m;
  const out = [];
  while ((m = re.exec(flat))) {
    if (mask[m.index]) continue;
    const open = m.index + m[0].length - 1; const close = matching(flat, open);
    if (close < 0) continue;
    const args = splitArgs(flat, open + 1, close);
    if (!args.length) continue;
    const t0 = code.slice(args[0].start, args[0].end).trim();
    const lit = t0.match(/^(['"`])([^'"`]*)\1$/);
    if (lit && !/^\/(?:api|rest|v\d+)?\/?$/.test(lit[2])) continue;
    const rest = lit ? args.slice(1) : args;
    const gate = lit ? AUTH_IDENT : STRICT_GATE;
    if (rest.some(a => gate.test(code.slice(a.start, a.end)))) out.push(lit ? (lit[2] || '/') : '/');
  }
  return out;
}
