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
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepare, lineIndex, matching, splitArgs, statementEnd, enclosingBlockEnds, shannonEntropy } from './lexer.js';
import { likelySafe, maskSecrets, SECRET_RULE_IDS } from './tier.js';
import { buildAuthModel, gateBehaviour, ASYNC_VERIFY, awaitedAt, bypassCovers } from './auth-model.js';
import { ROUTE_OBJ_NAME } from './router-graph.js';
export { SECRET_RULE_IDS };

// Sink names live in data (sinks.json), not in this file's source text.
const SINKS = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'sinks.json'), 'utf8'));
const SSRF_SINK_RE = new RegExp(`(?<![\\w$.])(?:${SINKS.ssrf.join('|')})\\s*\\(`, 'g');

const IDENT = '[A-Za-z_$][\\w$]*';
const SOURCE_RE = new RegExp([
  '(?<![\\w$])(?:req|request)\\.(?:body|query|params|headers|cookies|signedCookies|files?|rawBody|url|originalUrl|baseUrl|hostname|path|payload)(?![\\w$])',
  '(?<![\\w$])(?:req|request)\\.(?:get|header|json|formData|text)\\s*\\(',
  // review r19 (2b): bracket access with a literal key, req['query']['id'] / req["body"][k] (string text is masked to
  // '_' in flat; in code the key is checked to be a request bag or any literal)
  '(?<![\\w$.])(?:req|request|ctx)\\s*\\[\\s*(?:_{2,}|[\'"`](?:body|query|params|headers|cookies|files?)[\'"`])\\s*\\]',
  '(?<![\\w$])ctx\\.(?:request\\.)?(?:body|query|querystring|params|headers|header|cookies|url|path|href|files?)(?![\\w$])',
  '(?<![\\w$])ctx\\.(?:request\\.)?get\\s*\\(',
  // round 30 (ruling 2): Hono's request object (c.req.param('id'), c.req.query('q'), await c.req.json() ...)
  '(?<![\\w$.])(?:c|ctx|context)\\.req\\.(?:param|query|queries|header|json|text|formData|parseBody|valid|url|path)(?![\\w$])',
  '(?<![\\w$])event\\.(?:queryStringParameters|pathParameters|body|headers)(?![\\w$])',
  '(?<![\\w$])(?:window\\.|document\\.)?location\\.(?:search|hash|href|pathname)(?![\\w$])',
  '(?<![\\w$])document\\.(?:URL|referrer|cookie|documentURI)(?![\\w$])',
  '(?<![\\w$])window\\.name(?![\\w$])',
  '(?<![\\w$.])(?:snapshot\\.)?queryParams(?:Map)?(?![\\w$])',
  '(?<![\\w$])entry\\.(?:path|fileName|entryName)(?![\\w$])',
].join('|'));
const REQUEST_PARAM_RE = /\(\s*(?:async\s+)?\{([^}]*)\}\s*:\s*(?:express\.)?Request\b/g;
// ---------- sanitizers (round 19, F1) ----------
// A sanitizer protects only the sinks it was written for: an HTML escaper does nothing for SQL or a shell, a URL encoder
// leaves the quote character alone, basename protects a path only. Even then it only RANKS a finding (likely-safe tier,
// with the reason), never removes it. A user-defined sanitize*() counts only when its body is not an identity function
// and calls a known escaper; a no-op or unknown body never neutralises anything. Contexts: sql, cmd, path, url, xss, code.
const SAN_FAMILIES = [
  [/^(?:Number|parseInt|parseFloat|Boolean|BigInt|Number\.parseInt|Number\.parseFloat|Number\.isInteger|Math\.(?:floor|ceil|round|trunc|abs|min|max))$/, 'all', 'a numeric cast'],
  [/^(?:escapeId|(?:mysql|mysql2|connection|conn|pool|db|SqlString|sqlstring|knex)\.(?:escape|escapeId)|format\.literal|format\.ident|pgFormat|escapeLiteral|escapeIdentifier|\w+\.escapeLiteral|\w+\.escapeIdentifier)$/, ['sql'], 'a SQL escaper'],
  [/^(?:shellEscape|shellQuote|shescape\.quote|shellQuote\.quote|shellescape|quote)$/, ['cmd'], 'a shell quoting function'],
  [/^(?:path\.basename|basename|sanitizeFilename)$/, ['path'], 'basename (only the file name is kept)'],
  [/^(?:encodeURIComponent|encodeURI|querystring\.escape|qs\.escape)$/, ['url', 'xss'], 'a URL encoder'],
  [/^(?:escapeHtml|escapeHTML|htmlEscape|escapeXml|encodeHTML|DOMPurify\.sanitize|purify\.sanitize|sanitizeHtml|sanitizeHTML|xss|filterXSS|he\.(?:encode|escape)|validator\.escape|_\.escape|lodash\.escape|entities\.encode\w*|escape|\w+\.escape)$/, ['xss'], 'an HTML escaper'],
];
const SAN_NAMEISH = /^(?:[A-Za-z_$][\w$]*\.)?(?:sanitiz|esc|clean|encode|purify|safe|strip|quote)\w*$/i;
/** Known sanitizer family of a call name: { ctx: 'all' | string[], label } or null. */
function knownSanitizer(name) {
  for (const [re, ctx, label] of SAN_FAMILIES) if (re.test(name)) return { ctx, label };
  return null;
}
/** A function body that hands its first parameter back unchanged (or only as a string): `s => s`, `return String(s)`. */
function identityBody(params, body) {
  const p = String(params || '').split(',')[0].replace(/[=:].*$/s, '').trim().replace(/^\(|\)$/g, '').trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(p)) return false;
  const e = p.replace(/\$/g, '\\$');
  let b = String(body || '').trim().replace(/^\{\s*/, '').replace(/\s*\}$/, '').replace(/^return\s+/, '').replace(/;\s*$/, '').trim();
  b = b.replace(/^\(|\)$/g, '').trim();
  return new RegExp(`^(?:${e}|String\\(\\s*${e}\\s*\\)|\`\\$\\{${e}\\}\`|${e}\\.toString\\(\\)|${e}\\.trim\\(\\)|${e}\\s*\\+\\s*(['"])\\1|(['"])\\2\\s*\\+\\s*${e}|${e}\\s*\\?\\?\\s*(['"])\\3|${e}\\s*\\|\\|\\s*(['"])\\4)$`).test(b);
}
// ---------- hand-written escapers, proven statically (review r19 ruling: never execute target code) ----------
// An escaper ranks likely-safe only if its body is SHOWN to encode all five of & < > " ' :
//  - a chain of .replace(/X/g, '&entity;') / .replaceAll('X', '&entity;') calls, one per character, with & first; or
//  - one .replace(/[&<>"']/g, c => MAP[c]) (or .replaceAll) whose MAP is an object literal (inline, or a const table in
//    the same file) with an entity for each of the five keys.
// An allow-list replace (`/[^a-z0-9_-]/g` -> '') keeps only plain characters. Anything else is unknown: no downgrade.
const ESC_FIVE = ['&', '<', '>', '"', "'"];
const ENTITY = /^&(?:[a-z]+|#\d+|#x[0-9a-f]+);$/i;
/** Module-level literal tables the body names (`const MAP = { '<': '&lt;' }`), as declaration text. */
function tableDecls(code, flat, body) {
  const out = [];
  for (const id of new Set([...prepare(body).flat.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\[/g)].map(m => m[1]))) {
    if (!constTable(code, flat, id)) continue;
    const d = new RegExp(`\\bconst\\s+${id.replace(/\$/g, '\\$')}\\s*=\\s*`).exec(flat);
    if (d) out.push({ id, text: code.slice(d.index + d[0].length, statementEnd(flat, d.index + d[0].length)) });
  }
  return out;
}
const strLit = (t) => { const m = String(t).trim().match(/^(['"`])((?:\\.|(?!\1).)*)\1$/s); return m && !(m[1] === '`' && m[2].includes('${')) ? m[2].replace(/\\(.)/g, '$1') : null; };
/** The characters a regex literal source matches when it is one character or a character class; null otherwise. */
function regexChars(src) {
  const cls = src.match(/^\[([^\]^]+)\]$/);
  const body = cls ? cls[1] : src;
  const chars = []; let i = 0;
  while (i < body.length) {
    if (body[i] === '\\') { if (/[\\/&<>"'\-\]\[.]/.test(body[i + 1] || '')) { chars.push(body[i + 1]); i += 2; continue; } return null; }
    if (cls && body[i + 1] === '-' && i + 2 < body.length) return null;          // ranges: not judged
    if (!cls && body.length > 1) return null;
    chars.push(body[i]); i++;
  }
  return chars;
}
/** Entries of an object literal with quoted one-character keys and string values: Map(char -> value). */
function literalMap(text) {
  const t = String(text).trim().replace(/^\(\s*|\s*\)$/g, '');
  if (!/^\{[\s\S]*\}$/.test(t)) return null;
  const map = new Map();
  for (const m of t.matchAll(/(['"])((?:\\.|(?!\1).)+)\1\s*:\s*(['"`])((?:\\.|(?!\3).)*)\3/g)) map.set(m[2].replace(/\\(.)/g, '$1'), m[4].replace(/\\(.)/g, '$1'));
  return map;
}
function escaperStatic(body, tables) {
  const src = String(body);
  if (src.length > 6000) return null;
  const { flat, code } = prepare(src);
  const calls = [];
  for (const m of flat.matchAll(/\.\s*(replace|replaceAll)\s*\(/g)) {
    const open = m.index + m[0].length - 1; const close = matching(flat, open); if (close < 0) continue;
    const args = splitArgs(flat, open + 1, close).map(a => code.slice(a.start, a.end).trim());
    calls.push({ kind: m[1], pos: m.index, pat: args[0] || '', rep: args[1] || '' });
  }
  // allow-list: keeps only plain characters
  for (const c of calls) {
    const rx = c.pat.match(/^\/\[\^([\w\\\-. ]*)\]\+?\/([a-z]*)$/);
    if (rx && rx[2].includes('g') && strLit(c.rep) === '' && !/[^\w\\\-. ]/.test(rx[1])) {
      return /\./.test(rx[1]) ? { ctx: ['xss', 'sql', 'cmd', 'url', 'code'], label: 'an allow-list replace that keeps only letters, digits and a few plain marks' }
        : { ctx: 'all', label: 'an allow-list replace that keeps only letters, digits, _ and -' };
    }
  }
  const covered = new Map();
  for (const c of calls) {
    let chars = null;
    const rx = c.pat.match(/^\/(.+)\/([a-z]*)$/s);
    if (rx) { if (!rx[2].includes('g') && c.kind === 'replace') continue; chars = regexChars(rx[1]); }
    else if (c.kind === 'replaceAll') { const s = strLit(c.pat); chars = s && s.length === 1 ? [s] : null; }
    if (!chars || !chars.length) continue;
    const lit = strLit(c.rep);
    if (lit !== null) { if (chars.length === 1 && ENTITY.test(lit) && !covered.has(chars[0])) covered.set(chars[0], c.pos); continue; }
    // c => MAP[c] / (c) => ({ ... })[c] / c => MAP[c] || c
    const fn = c.rep.match(/^\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*([\s\S]+?)\s*\[\s*\1\s*\](?:\s*(?:\|\||\?\?)\s*\1)?\s*$/);
    if (!fn) continue;
    const target = fn[2].trim();
    const table = /^[A-Za-z_$][\w$]*$/.test(target) ? (tables.find(t => t.id === target)?.text ?? null) : target;
    const map = table && literalMap(table);
    if (!map) continue;
    for (const ch of chars) if (ENTITY.test(map.get(ch) || '') && !covered.has(ch)) covered.set(ch, c.pos);
  }
  if (!ESC_FIVE.every(ch => covered.has(ch))) return null;
  // & first (or in the same single pass), so the entities written later are not escaped again into text
  const amp = covered.get('&');
  if (ESC_FIVE.some(ch => covered.get(ch) < amp)) return null;
  // the proven chain must be what the function returns on every path: a block body has one return, holding the chain,
  // and no branch before it (`if (v) return v;` would hand back the raw value)
  if (/^\s*\{/.test(src)) {
    const rets = [...flat.matchAll(/\breturn\b/g)];
    if (rets.length !== 1 || amp < rets[0].index || /\b(?:if|switch|try|throw|for|while)\b|\?/.test(flat.slice(0, rets[0].index))) return null;
  }
  return { ctx: ['xss'], label: 'which statically encodes all of & < > " \' (checked from its code, not run)' };
}
/**
 * Per file: name -> sanitizer family, resolving user-defined sanitize*() / escape*() through this file and the
 * cross-file definition index. Unknown or identity bodies return null (never a sanitizer).
 */
// ---------- numeric wrappers (round 20, second pass, ruling 3) ----------
// A function whose every return is a number (a numeric cast of anything, +x, x | 0, a literal, or a value checked with
// Number.isInteger / isFinite / typeof === 'number' before it is returned) hands a number to the sink, whatever the
// request sent: it is a sanitizer for SQL (and any string context), also when it lives in another package.
const NUM_CAST = /^(?:Number|parseInt|parseFloat|Number\.parseInt|Number\.parseFloat|Math\.(?:trunc|floor|ceil|round|abs|min|max))$/;
const numericCache = new Map();
function numericExpr(e0, nums, depth = 0) {
  let e = String(e0).trim().replace(/;\s*$/, '').trim();
  if (depth > 4 || !e) return false;
  if (e.startsWith('(') && matching(e, 0) === e.length - 1) return numericExpr(e.slice(1, -1), nums, depth + 1);
  if (nums.has(e) || /^-?\d+(?:\.\d+)?$/.test(e)) return true;
  if (/^\+\s*[A-Za-z_$][\w$.]*$/.test(e) || /^~~\s*[A-Za-z_$][\w$.]*$/.test(e) || /^[A-Za-z_$][\w$.]*\s*\|\s*0$/.test(e)) return true;
  const c = e.match(/^((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*\(/);
  if (c && NUM_CAST.test(c[1])) { const open = c[0].length - 1; return matching(e, open) === e.length - 1; }
  return false;
}
function numericBody(params, body0) {
  const p = String(params || '').split(',')[0].replace(/[=:].*$/s, '').trim().replace(/^\(|\)$/g, '').trim();
  const body = String(body0 || '').trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(p) || body.length > 3000) return false;
  const key = `${p}\u0000${body}`;
  if (numericCache.has(key)) return numericCache.get(key);
  let out = false;
  if (!body.startsWith('{')) out = numericExpr(body, new Set());
  else {
    const { flat, code } = prepare(body);
    const nums = new Set();
    for (const m of flat.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=([^;\n]+)/g)) if (numericExpr(code.slice(m.index + m[0].length - m[2].length, m.index + m[0].length), nums)) nums.add(m[1]);
    // `if (!Number.isInteger(v)) throw ...` / `if (typeof v !== 'number') throw ...`: v is a number afterwards
    for (const m of code.matchAll(/\bif\s*\(\s*(?:!\s*Number\.(?:isInteger|isFinite|isSafeInteger)\s*\(\s*([A-Za-z_$][\w$]*)\s*\)|typeof\s+([A-Za-z_$][\w$]*)\s*!==?\s*['"]number['"]|Number\.isNaN\s*\(\s*([A-Za-z_$][\w$]*)\s*\))\s*\)\s*(?:\{\s*)?throw\b/g)) nums.add(m[1] || m[2] || m[3]);
    const rets = [...flat.matchAll(/\breturn\b/g)].map(r => code.slice(r.index + 6, statementEnd(flat, r.index + 6)));
    out = rets.length > 0 && rets.every(r => numericExpr(r, nums));
  }
  if (numericCache.size > 5000) numericCache.clear();
  numericCache.set(key, out);
  return out;
}

function makeSanitizerClassifier(code, flat, model, relPath) {
  const cache = new Map();
  const driverMemo = new Map();
  const driverVar = (v) => {
    if (driverMemo.has(v)) return driverMemo.get(v);
    const e = v.replace(/\$/g, '\\$');
    const r = /^(?:mysql2?|SqlString|sqlstring)$/.test(v) && new RegExp('\\b' + e + '\\s*=\\s*require\\s*\\(\\s*[\'"](?:mysql2?|sqlstring)(?:/promise)?[\'"]|import\\s+(?:\\*\\s+as\\s+)?' + e + '\\s+from\\s+[\'"](?:mysql2?|sqlstring)').test(code)
      || new RegExp('\\b' + e + '\\s*=\\s*(?:await\\s+)?[A-Za-z_$][\\w$]*\\s*\\.\\s*(?:createPool|createConnection|createPoolCluster)\\s*\\(').test(code);
    driverMemo.set(v, !!r);
    return !!r;
  };
  // round 21b (speed): this regex ran over the whole file for every name classified; the file has no driver import at
  // all in almost every case, which a plain substring test settles
  const mayImportDriver = /mysql|sqlstring/.test(code);
  const driverImport = (n) => {
    if (!mayImportDriver) return false;
    for (const m of code.matchAll(/\b(?:const|let|var)\s+\{([^}]*)\}\s*=\s*require\s*\(\s*['"](?:mysql2?|sqlstring)(?:\/promise)?['"]\s*\)|\bimport\s+\{([^}]*)\}\s+from\s+['"](?:mysql2?|sqlstring)(?:\/promise)?['"]/g)) {
      for (const part of (m[1] || m[2]).split(',')) {
        const [a, b] = part.split(/\s*(?::|\bas\b)\s*/).map(x => x.trim());
        if (/^(?:format|escape|escapeId)$/.test(a) && (b || a) === n) return true;
      }
    }
    return false;
  };
  // functions defined in this file (one pass), so the numeric-wrapper check below only looks up names that exist here
  // round 20 (second pass): local definitions are indexed in one pass (a regex per name was 10% of a monorepo scan)
  let localMap = null;
  const localIndex = () => {
    if (localMap) return localMap;
    localMap = new Map();
    for (const m of flat.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\s*\(([^)]*)\)|\(([^)]*)\)\s*=>|([A-Za-z_$][\w$]*)\s*=>)\s*/g)) {
      const nm = m[1] || m[3];
      if (!localMap.has(nm) || m[1]) localMap.set(nm, m);
    }
    return localMap;
  };
  const localFns = { has: (n) => localIndex().has(n) };
  const localDef = (name) => {
    const m = localIndex().get(name);
    if (!m) return null;
    const params = m[2] ?? m[4] ?? m[5] ?? m[6] ?? '';
    const s = m.index + m[0].length;
    const bodyStart = flat[s - 1] === '{' ? s - 1 : flat[s] === '{' ? s : s;
    if (flat[bodyStart] === '{') { const c = matching(flat, bodyStart); return { params, body: code.slice(bodyStart, c < 0 ? flat.length : c + 1) }; }
    return { params, body: code.slice(bodyStart, statementEnd(flat, bodyStart)) };
  };
  const classify = (name, depth = 0) => {
    if (cache.has(name)) return cache.get(name);
    cache.set(name, null);
    // round 20 (fourth pass): `my.escape(x)` / `conn.escapeId(x)` / `mysql.format(sql, values)` on a mysql driver or pool
    const dm = name.match(/^([A-Za-z_$][\w$]*)\.(escape|escapeId|format)$/);
    if (dm && driverVar(dm[1])) { const out = { ctx: ['sql'], label: `${name}(), the database driver's own escaping` }; cache.set(name, out); return out; }
    // round 21 (ruling 5): `const { format } = require('mysql2')` or `import { format as f } from 'sqlstring'`
    if (/^[A-Za-z_$][\w$]*$/.test(name) && driverImport(name)) { const out = { ctx: ['sql'], label: `${name}(), the database driver's own escaping (imported from the driver)` }; cache.set(name, out); return out; }
    // only known sanitizers and sanitizer-named functions are looked up (a plain helper never neutralises anything),
    // except a numeric wrapper: a function (here or in another package) whose every return is a number
    if (!knownSanitizer(name) && !SAN_NAMEISH.test(name)) {
      if (name.includes('.') || /^(?:require|String|Boolean|JSON|Object|Array|Promise|Symbol|Date|Error|RegExp|Map|Set)$/.test(name)) return null;
      const d = localFns.has(name) ? localDef(name) : (depth < 3 && model?.resolveName ? model.resolveName(name, relPath) : null);
      const num = d && d.body != null && d.params != null && numericBody(d.params, d.body) ? { ctx: 'all', label: `${name}()${d.file && d.file !== relPath ? ` (${d.file})` : ''}, which returns a number on every path (a numeric cast)` } : null;
      cache.set(name, num);
      return num;
    }
    let out = null;
    const local = !name.includes('.') ? localDef(name) : null;
    const d = local || (depth < 3 && model?.resolveName && !name.includes('.') ? model.resolveName(name, relPath) : null);
    if (d && d.body != null) {
      // a definition in the scanned code decides, even for a known name (a local `escapeHtml = s => s` is a no-op)
      const body = String(d.body);
      if (!identityBody(d.params, body)) {
        for (const cm of body.matchAll(/(?<![\w$.])((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*\(/g)) {
          if (cm[1] === name || /\.replace$/.test(cm[1])) continue;
          const k = knownSanitizer(cm[1]) || (SAN_NAMEISH.test(cm[1]) ? classify(cm[1], depth + 1) : null);
          if (k) { out = { ctx: k.ctx, label: `${name}(), which calls ${cm[1]}` }; break; }
        }
        // review r19 ruling: a hand-written escaper is judged from its code only (never run); a body that cannot be
        // shown to encode all five characters is unknown and ranks nothing
        if (!out) {
          const tables = local ? tableDecls(code, flat, body) : [];
          const got = escaperStatic(body, tables);
          if (got) out = { ctx: got.ctx, label: `${name}(), ${got.label}` };
        }
      }
    } else {
      // no body in the scanned code (a package import, or not defined here): only a known library sanitizer counts
      const k = knownSanitizer(name);
      if (k) out = { ctx: k.ctx, label: `${name}(), ${k.label}` };
    }
    cache.set(name, out);
    return out;
  };
  return classify;
}
const CALL_NAME_RE = /(?<![\w$.])((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*\(/g;
/**
 * Round 21b (speed): the identifiers of s that are not a property (not after '.') and not inside a longer word: the
 * names `new RegExp('(?<![\\w$.])' + name + '(?![\\w$])')` would find, so "is n used in s" is identSet(s).has(n).
 */
const IDENT_TOKEN_RE = /(?<![\w$.])[A-Za-z_$][\w$]*/g;
const WS_CHAR = /\s/;
export function identSet(s) {
  const out = new Set();
  for (const m of String(s).matchAll(IDENT_TOKEN_RE)) out.add(m[0]);
  return out;
}

/** Blank the sanitizer calls `strips(name)` accepts in flat[from, to). strips === null blanks nothing (the raw state). */
// a unary plus in operand position: `= +x`, `(+x`, `, +x`, `return +x` (never the binary `a + b`)
const UNARY_NUM = { test: (flat) => { for (let i = flat.indexOf('+'); i >= 0; i = flat.indexOf('+', i + 1)) { if (flat[i + 1] === '+' || flat[i - 1] === '+' || flat[i + 1] === '=') continue; let k = i + 1; while (flat[k] === ' ' || flat[k] === '\t') k++; if (!/[A-Za-z_$]/.test(flat[k] || '')) continue; let j = i - 1; while (j >= 0 && /\s/.test(flat[j])) j--; if (j < 0 || '=(,:?!&|'.includes(flat[j]) || (flat[j] === '+' && j < i - 1 && flat[j - 1] !== '+') || /\breturn$/.test(flat.slice(Math.max(0, j - 6), j + 1))) return true; } return false; } };
function stripSafe(flat, from, to, strips) {
  let s = flat.slice(from, to);
  if (strips && strips.unary) s = s.replace(/(^\s*|[=(,:?!&|]\s*|(?<!\+)\+\s+|\breturn\s+)\+\s*([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\[[^\]]*\])*)/g, (all, pre) => pre + ' '.repeat(all.length - pre.length));
  if (strips && (!strips.names || strips.names.some(n => s.includes(n)))) for (let guard = 0; guard < 20; guard++) {
    CALL_NAME_RE.lastIndex = 0; let m, hit = false;
    while ((m = CALL_NAME_RE.exec(s))) {
      if (!strips(m[1])) continue;
      const open = m.index + m[0].length - 1;
      const close = matching(s, open);
      if (close < 0) continue;
      s = s.slice(0, m.index) + ' '.repeat(close + 1 - m.index) + s.slice(close + 1); hit = true; break;
    }
    if (!hit) break;
  }
  // `list.map(() => 'col = ?')` (round 18): the result depends on the list's length only, not on what it holds
  const MAP_CONST = /\.map\s*\(\s*(?:\(\s*\)|_+|\(\s*_\w*\s*\))\s*=>\s*_+\s*\)/g; let mc;
  while ((mc = MAP_CONST.exec(s))) {
    let k = mc.index - 1;
    for (let d = 0; k >= 0; k--) { const ch = s[k]; if (ch === ')' || ch === ']') d++; else if (ch === '(' || ch === '[') { if (d === 0) break; d--; } else if (d === 0 && !/[\w$.]/.test(ch)) break; }
    s = s.slice(0, k + 1) + ' '.repeat(mc.index + mc[0].length - k - 1) + s.slice(mc.index + mc[0].length);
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
// round 21b (speed): memoised for the file being analysed (one regex over the whole file per name and call was 4.6 s of
// a 15 s scan of popular libraries)
let ctFlat = null; const ctMemo = new Map();
function constTable(code, flat, name) {
  if (flat !== ctFlat) { ctFlat = flat; ctMemo.clear(); }
  if (ctMemo.has(name)) return ctMemo.get(name);
  const v = constTableImpl(code, flat, name);
  ctMemo.set(name, v);
  return v;
}
function constTableImpl(code, flat, name) {
  const d = new RegExp(`\\bconst\\s+${name.replace(/\$/g, '\\$')}\\s*=\\s*`).exec(flat);
  if (!d) return false;
  const s = d.index + d[0].length; let rhs = code.slice(s, statementEnd(flat, s));
  if (!/^\s*(?:Object\.freeze\s*\(\s*)?(?:new\s+(?:Map|Set)\s*\(|\{|\[)/.test(rhs)) return false;
  rhs = rhs.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, ' ').replace(/-?\d+(?:\.\d+)?/g, ' ').replace(/new\s+(?:Map|Set)|Object\.freeze/g, ' ').replace(/[A-Za-z_$][\w$]*\s*:/g, ' ');
  return /^[\s[\](){},:;]*$/.test(rhs);
}

function blank(s, from, to) { return s.slice(0, from) + ' '.repeat(Math.max(0, to - from)) + s.slice(to); }

/** Blank allow-list ternaries in `e` (flat text) using the matching `c` (same span of code text, strings intact). */
function stripAllowList(e, c, isTable = null, isConst = null) {
  // round 20 (fourth pass): also `COLS.has(x) ? x : 'name'` / `ALLOWED.includes(x) ? x : 'asc'` over a constant table
  const re = /(?:\[\s*(?:(['"`])[^'"`]*\1\s*,?\s*)+\]|(?<![\w$.])([A-Za-z_$][\w$]*))\s*\.(?:includes|has)\s*\(/g; let m;
  while ((m = re.exec(c))) {
    if (m[2] && !(isTable && isTable(m[2]))) continue;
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
    // round 21 (ruling 5): the fallback may be a constant identifier (`: DEFAULT_SORT`, const DEFAULT_SORT = 'name')
    if (norm(cons) === norm(arg) && (STR_LIT.test(alt) || (isConst && /^[A-Za-z_$][\w$]*$/.test(alt) && isConst(alt)))) e = blank(e, m.index, altEnd);
  }
  return e;
}

// ---------- taint state for one file ----------

// `lookups`: 'all' clears any lookup on an untainted store (used only at path sinks, where the value picks a file the
// server names); 'const' clears only lookups on module-level constant tables (`const COLS = new Map([['a','b']])`).
// A value read back from a database or repository is data someone wrote: second-order SQL injection and stored XSS
// (second review, heldout2 V12/V13), so it is not cleared at any other sink.
/** Review r18: analysis stops at the scan's time budget; scanRepo names the file in `skipped` (reason: time budget). */
export function budgetCheck(deadline) { if (deadline !== undefined && Date.now() > deadline) throw Object.assign(new Error('time budget reached'), { code: 'SCAN_BUDGET' }); }

/**
 * Round 21b (speed, same result): the part of a taint state that does not depend on the state (the candidate
 * assignments, the request-input names seeded from parameters and decorators, the local functions and their call
 * sites). It was rebuilt for every state of a file (3 to 6 per file); it is now built once per prepared file.
 */
const taintStructures = new WeakMap();
function taintStructure(file) {
  if (taintStructures.has(file)) return taintStructures.get(file);
  const { flat, code, mask } = file;
  const seeds = [];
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
  // for (const k in obj) / for (const [k, v] of Object.entries(obj)): keys and values of request objects (review r18)
  const forRe = /\bfor\s*\(\s*(?:const|let|var)\s+(\[[^\]]*\]|[A-Za-z_$][\w$]*)\s+(?:in|of)\s+/g;
  while ((m = forRe.exec(flat))) {
    if (mask[m.index]) continue;
    const s0 = m.index + m[0].length; let d = 0, e0 = s0;
    for (; e0 < flat.length; e0++) { const ch = flat[e0]; if (ch === '(') d++; else if (ch === ')') { if (d === 0) break; d--; } }
    const names = m[1].startsWith('[') ? m[1].slice(1, -1).split(',').map(x => x.trim()).filter(x => /^[A-Za-z_$][\w$]*$/.test(x)) : [m[1]];
    assigns.push({ names, pos: m.index, s: s0, e: e0 });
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
  // review r19 (2): a route handler that destructures the request (`app.get('/u', ({ query }, res) => ...)`), and
  // GraphQL resolvers (`(parent, args, ctx)` / `(_, { id })` in a resolver map): those names are request input
  const fnBodyEnd = (from) => { const bo = flat.indexOf('{', from); const arrow = flat.slice(from, from + 12).match(/^\s*=>\s*/); if (arrow && flat[from + arrow[0].length] !== '{') return statementEnd(flat, from + arrow[0].length); if (bo < 0) return flat.length; const bc = matching(flat, bo); return bc < 0 ? flat.length : bc; };
  for (const rm of flat.matchAll(/(?<![\w$])\w+\.(?:get|post|put|patch|delete|all|use)\s*\(\s*_+\s*,\s*(?:async\s*)?\(\s*\{([^}]*)\}\s*(?::[^,)]*)?\s*,/g)) {
    const open = flat.indexOf('(', rm.index + rm[0].indexOf(',')); const close = matching(flat, open); if (close < 0) continue;
    const end = fnBodyEnd(close + 1);
    for (const part of rm[1].split(',')) { const nm = part.split(':').pop().replace(/=.*$/, '').trim(); if (/^(?:query|body|params|headers|cookies|files?|signedCookies)$/.test(part.split(':')[0].trim()) && /^[A-Za-z_$][\w$]*$/.test(nm)) reqScopes.push({ name: nm, start: rm.index, end }); }
  }
  if (/\bresolvers?\b|\b(?:Query|Mutation)\s*:\s*\{|graphql|@Resolver|makeExecutableSchema|ApolloServer/.test(code)) {
    for (const gm of flat.matchAll(/(?:^|[,{\s])(?:async\s+)?(?:[A-Za-z_$][\w$]*\s*:\s*(?:async\s*)?)?\(\s*(?:[A-Za-z_$][\w$]*|_+)\s*,\s*(args|input|\{[^}]*\})\s*(?:,\s*[A-Za-z_$][\w$]*\s*)*(?:,\s*[A-Za-z_$][\w$]*\s*)?\)\s*=>/g)) {
      const close = gm.index + gm[0].lastIndexOf(')'); const end = fnBodyEnd(close + 1);
      const p2 = gm[1];
      if (p2.startsWith('{')) { for (const part of p2.slice(1, -1).split(',')) { const nm = part.split(':').pop().replace(/=.*$/, '').trim(); if (/^[A-Za-z_$][\w$]*$/.test(nm)) reqScopes.push({ name: nm, start: gm.index, end }); } }
      else reqScopes.push({ name: p2, start: gm.index, end });
    }
  }
  for (const r of reqScopes) seeds.push([r.name, r.start, r.end]);

  // NestJS parameter decorators (round 18): search(@Query('name') name: string) { ... } -> name is request input
  const DECOR_RE = /@(?:Query|Param|Params|Body|Headers|UploadedFiles?|Cookies|Ip)\s*\(/g;
  while ((m = DECOR_RE.exec(flat))) {
    const dClose = matching(flat, m.index + m[0].length - 1);
    if (dClose < 0) continue;
    const after = flat.slice(dClose + 1).match(/^\s*(?:(?:public|private|protected|readonly)\s+)*([A-Za-z_$][\w$]*)/);
    if (!after) continue;
    let depth = 0, open = -1;
    for (let k = m.index - 1; k >= 0; k--) { const ch = flat[k]; if (ch === ')') depth++; else if (ch === '(') { if (depth === 0) { open = k; break; } depth--; } }
    if (open < 0) continue;
    const close = matching(flat, open); if (close < 0) continue;
    const bodyOpen = flat.indexOf('{', close); if (bodyOpen < 0) continue;
    const bodyEnd = matching(flat, bodyOpen);
    seeds.push([after[1], bodyOpen, bodyEnd < 0 ? flat.length : bodyEnd]);
  }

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

  // call sites of the local functions, for argument -> parameter propagation
  const IDENT_ONLY = new RegExp(`^${IDENT}$`);
  const sites = [];
  for (const f of funcs) {
    const callRe = new RegExp(`(?<![\\w$.])${f.name.replace(/\$/g, '\\$')}\\s*\\(`, 'g');
    while ((m = callRe.exec(flat))) {
      if (mask[m.index]) continue;
      const open = m.index + m[0].length - 1;
      const close = matching(flat, open);
      if (close < 0) continue;
      const at = m.index;
      splitArgs(flat, open + 1, close).forEach((ar, i) => { if (f.params[i] && IDENT_ONLY.test(f.params[i])) sites.push({ f, i, ar, at }); });
    }
  }
  const out = { assigns, seeds, funcs, sites };
  taintStructures.set(file, out);
  return out;
}

function buildTaint(file, refined = false, { lookups = 'all', deadline, helperSpans = [], strips = null } = {}) {
  const { flat, code, mask } = file;
  const entries = []; // { name, start, end }
  // round 21b (speed): entries by name, so a use is found by reading the expression's identifiers once (identSet's
  // rule, the same as the old per-entry regex) instead of running one regex per tainted name over it
  const byName = new Map();
  const seen = new Set();
  const add = (name, start, end) => {
    const k = `${name}@${start}`;
    if (seen.has(k)) return false;
    seen.add(k);
    const t = { name, start, end };
    entries.push(t);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(t);
    return true;
  };
  const inScope = (name, pos) => { const list = byName.get(name); return !!list && list.some(t => pos >= t.start && pos <= t.end); };
  const rootTainted = (root, pos) => inScope(root, pos);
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
    // `DEST[req.query.to]` with `const DEST = { home: '/', ... }`: a fixed lookup map holds the value (review r18)
    if (lookups) for (const bm of [...e.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\[/g)].reverse()) {
      if (rootTainted(bm[1], pos) || SOURCEISH_ROOT.test(bm[1]) || !constTable(code, flat, bm[1])) continue;
      const close = matching(e, bm.index + bm[0].length - 1); if (close > 0) e = blank(e, bm.index, close + 1);
    }
    return stripAllowList(e, code.slice(exprStart, exprStart + e.length), (n) => constTable(code, flat, n), (n) => constString(code, n) != null);
  };
  const taintedAt = (exprStart, exprEnd, pos) => {
    let e = stripSafe(flat, exprStart, exprEnd, strips);
    if (refined) e = stripReach(e, exprStart, pos);
    if (SOURCE_RE.test(e)) return true;
    // a call to a helper (this file or another) that returns request input from the request object it is given
    for (const sp of helperSpans) if (sp.start >= exprStart && sp.end <= exprEnd && e.slice(sp.start - exprStart, sp.end - exprStart).trim()) return true;
    if (!entries.length) return false;
    for (const m of e.matchAll(IDENT_TOKEN_RE)) {
      if (!inScope(m[0], pos)) continue;
      // `{ id: 5 }` is an object key, not a use
      let a = m.index + m[0].length; while (a < e.length && WS_CHAR.test(e[a])) a++;
      const after = e[a] === ':' && e[a + 1] !== ':';
      let b = m.index - 1; while (b >= 0 && WS_CHAR.test(e[b])) b--;
      const before = b >= 0 && (e[b] === '{' || e[b] === ',');
      if (after && before) continue;
      return true;
    }
    return false;
  };

  const struct = taintStructure(file);
  // fixpoint
  // round 21b (speed, same result): taintedAt depends only on the entries (plus fixed facts), and every stripping step
  // blanks text, so an expression can only turn tainted through a new entry whose name occurs in its raw text. Each
  // expression is therefore re-checked only when such an entry was added since its last check, and never again once
  // all its names are tainted. Call sites of local functions are found once, not once per round.
  const fresh = (item) => {
    if (item.done) return false;
    if (item.checked === undefined) return true;
    for (let k = item.checked; k < entries.length; k++) if (item.text.includes(entries[k].name)) return true;
    item.checked = entries.length;
    return false;
  };
  const check = (item, s, e, pos) => { item.text ??= flat.slice(s, e); item.checked = entries.length; return taintedAt(s, e, pos); };
  const assigns = struct.assigns.map(x => ({ ...x }));
  const sites = struct.sites.map(x => ({ ...x }));
  for (const [nme, st0, en0] of struct.seeds) add(nme, st0, en0);
  for (let round = 0; round < 6; round++) {
    let changed = false;
    budgetCheck(deadline);
    for (const a of assigns) {
      if (!fresh(a) || !check(a, a.s, a.e, a.pos)) continue;
      for (const nme of a.names) if (add(nme, a.pos, a.end)) changed = true;
      a.done = true;
    }
    for (const st of sites) {
      if (!fresh(st) || !check(st, st.ar.start, st.ar.end, st.at)) continue;
      if (add(st.f.params[st.i], st.f.bodyStart, st.f.bodyEnd)) changed = true;
      st.done = true;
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
  const deadline = opts.deadline;
  budgetCheck(deadline);
  const model = opts.auth || buildAuthModel(new Map([[relPath, text]]));
  // round 25 (ruling 3): a single file analysed on its own judges CSRF against its own session setup
  opts = { ...opts, auth: model, csrf: opts.csrf !== undefined ? opts.csrf : csrfContext(new Map([[relPath, text]])) };
  // calls to helpers that return request input from the request object passed in: `await pick(req)` (review r18)
  const helperSpans = [];
  for (const hm of flat.matchAll(/(?<![\w$.])((?:[A-Za-z_$][\w$]*\.)?[A-Za-z_$][\w$]*)\s*\(/g)) {
    if (mask[hm.index] || /^(?:if|for|while|switch|return|function|typeof|catch|require|import)$/.test(hm[1])) continue;
    const idx = model.returnsRequestInput?.(hm[1], relPath);
    if (!idx || !idx.length) continue;
    const open = hm.index + hm[0].length - 1; const close = matching(flat, open); if (close < 0) continue;
    const args = splitArgs(flat, open + 1, close);
    if (idx.some(i => args[i] && /^(?:req|request|ctx|event)$/.test(code.slice(args[i].start, args[i].end).trim()))) helperSpans.push({ start: hm.index, end: close + 1 });
  }
  // Round 19 (F1): one taint state per sink context, so a sanitizer clears only the sinks it protects. States whose
  // sanitizer set is the same (most files have none) are shared. 'raw' strips nothing: a flow it sees and the context
  // state does not was cleared by a sanitizer, which ranks the finding likely safe and never drops it.
  const classify = makeSanitizerClassifier(code, flat, model, relPath);
  const callNames = new Set([...flat.matchAll(CALL_NAME_RE)].map(x => x[1]));
  const stripsIn = (ctx) => (name) => { const f = classify(name); return !!f && (f.ctx === 'all' || f.ctx.includes(ctx)); };
  const keys = new Map();
  // round 20 (second pass): unary plus (`const id = +req.query.id`) is a numeric cast too; '+' marks it in the strip set
  const hasUnary = UNARY_NUM.test(flat);
  const namesFor = (ctx) => { if (!keys.has(ctx)) keys.set(ctx, ctx === 'raw' ? [] : [...[...callNames].filter(stripsIn(ctx)).sort(), ...(hasUnary ? ['+'] : [])]); return keys.get(ctx); };
  const states = new Map();
  const state = (kind, ctx = 'generic') => {
    const names = namesFor(ctx);
    const k = `${kind}|${names.join(',')}`;
    if (!states.has(k)) {
      // no sanitizer of this context in the file: nothing to strip (the common case, and the cheap one)
      const strips = names.length ? Object.assign(stripsIn(ctx), { names: names.map(n => n.split('.').pop()), unary: names.includes('+') }) : null;
      states.set(k, buildTaint(file, kind !== 'basic', { lookups: kind === 'path' ? 'all' : 'const', deadline, helperSpans, strips }));
    }
    return states.get(k);
  };
  const taint = state('const');
  /** Why a flow reached only the raw state: the sanitizer call(s) in the argument that fit this context. */
  const sanitizerWhy = (a, ctx) => {
    const seg = flat.slice(a.start, a.end); const names = [];
    for (const m of seg.matchAll(CALL_NAME_RE)) if (stripsIn(ctx)(m[1])) names.push(classify(m[1]).label);
    const label = (names[0] || 'a sanitizer applied earlier to this value') + (names.length && names.every(n => /driver's own escaping|numeric cast/.test(n)) ? ' [structural sanitizer]' : '');
    return `the request value passes through ${label}, which protects this kind of sink (${ctx === 'url' ? 'a URL' : ctx === 'xss' ? 'HTML output' : ctx === 'sql' ? 'a SQL string' : ctx === 'cmd' ? 'a shell command' : ctx === 'path' ? 'a file path' : 'any sink'}): ranked likely safe, not removed; check the sanitizer is applied on every path`;
  };
  const make = (ruleId, pos, message, extra) => {
    const line = li.lineOf(pos);
    const lineText = text.slice(li.starts[line - 1], li.starts[line] ?? text.length).replace(/\r?\n$/, '');
    // secret rules never carry the raw literal: the snippet is stored and served by the findings dashboard
    return { ruleId, line, col: li.colOf(pos), message, snippet: SECRET_RULE_IDS.has(ruleId) ? redact(lineText.trim()) : lineText.trim().slice(0, 200), sinkKey: sinkKeyAt(pos), _pos: pos, ...extra };
  };
  // review r19 (2): every sink candidate the rules looked at, so a finding that vanishes while its sink is still in the
  // file (only the source spelling or a wrapper changed) is recognised as "not present: pending second review"
  const sitePos = [];
  const site = (rule, pos) => { sitePos.push({ rule, pos }); };
  /** The function a position sits in, named by what does not change when the source is rewritten: a call with a
   *  string first argument (`app.get('/u')`), a function name, or 'top'. */
  function fnLabelAt(pos) {
    let d = 0;
    for (let k = pos - 1; k >= 0; k--) {
      const ch = flat[k];
      if (ch === ')' || ch === '}' || ch === ']') { d++; continue; }
      if (ch !== '(' && ch !== '{' && ch !== '[') continue;
      if (d > 0) { d--; continue; }
      if (ch === '(') {
        const cm = flat.slice(Math.max(0, k - 120), k).match(/((?:[A-Za-z_$][\w$]*\s*\.\s*)*[A-Za-z_$][\w$]*)\s*$/);
        if (cm && !/^(?:if|for|while|switch|catch|function|return)$/.test(cm[1])) {
          const close = matching(flat, k); const args = close > 0 ? splitArgs(flat, k + 1, close) : [];
          const a0 = args[0] ? code.slice(args[0].start, args[0].end).trim() : '';
          if (args.length > 1 && args[0].end < pos && /^(['"`])[^'"`]*\1$/.test(a0)) return `${cm[1].replace(/\s+/g, '')}(${a0})`;
        }
      } else if (ch === '{') {
        const head = flat.slice(Math.max(0, k - 200), k);
        const fm = head.match(/function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*$/) || head.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b[^{]*|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)\s*$/) || head.match(/(?:^|[\s,{])([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*$/);
        if (fm && !/^(?:if|for|while|switch|catch)$/.test(fm[1])) return fm[1];
      }
    }
    return 'top';
  }
  const calleeAt = (pos) => (flat.slice(pos, pos + 120).match(/^(?:new\s+)?((?:[A-Za-z_$][\w$]*\s*\.\s*)*[A-Za-z_$][\w$]*)/) || [])[1]?.replace(/\s+/g, '') || '';
  /**
   * Review r19: the identity of a sink, independent of its line and of any wrapper around the value: the call (or
   * assignment target) at the finding plus the request sources in its statement (or, without one, the plain
   * identifiers it uses). A finding that vanishes while a finding with the same rule and sink key remains (ranked
   * likely safe) stays "pending second review".
   */
  function sinkKeyAt(pos) {
    const callee = (flat.slice(pos, pos + 120).match(/^(?:new\s+)?((?:[A-Za-z_$][\w$]*\s*\.\s*)*[A-Za-z_$][\w$]*)/) || [])[1]?.replace(/\s+/g, '') || '';
    const end = statementEnd(flat, pos); const seg = flat.slice(pos, Math.min(end, pos + 2000)); const segCode = code.slice(pos, pos + seg.length);
    const srcs = [...new Set([...segCode.matchAll(new RegExp(`(?:${SOURCE_RE.source})(?:\\??\\.[A-Za-z_$][\\w$]*|\\[[^\\]\\n]{1,60}\\])*`, 'g'))].map(m => m[0].replace(/\s+/g, '')))].sort();
    const ids = srcs.length ? srcs : [...new Set([...seg.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?![\w$]*\s*\()/g)].map(m => m[1]).filter(x => x !== callee.split('.')[0] && !/^_+$/.test(x)))].sort().slice(0, 12);
    return `${callee}|${ids.join(',')}`;
  }
  const push = (ruleId, pos, message, extra = {}) => { findings.push(make(ruleId, pos, message, extra)); };
  /** A finding the precision pass drops: kept in `suppressed` with the reason, so a person can still look. */
  const suppress = (ruleId, pos, message, reason, extra = {}) => { suppressed.push({ ...make(ruleId, pos, message, extra), suppressedBecause: reason }); };
  const callArgs = (matchEnd) => { // matchEnd = index just past '('
    const open = matchEnd - 1;
    const close = matching(flat, open);
    if (close < 0) return null;
    return { open, close, args: splitArgs(flat, open + 1, close) };
  };
  const tainted = (a, pos, ctx = 'generic') => state('const', ctx).taintedAt(a.start, a.end, pos);
  const anyTainted = (c, pos, ctx = 'generic') => c.args.some(a => tainted(a, pos, ctx));
  const cleared = (a, pos, ctx = 'generic') => !tainted(a, pos, ctx) && state('basic', ctx).taintedAt(a.start, a.end, pos);
  const anyCleared = (c, pos, ctx = 'generic') => !anyTainted(c, pos, ctx) && c.args.some(a => state('basic', ctx).taintedAt(a.start, a.end, pos));
  // path sinks: a lookup result (a user id, a stored name) picks a file under a folder the server names
  const pTainted = (a, pos) => state('path', 'path').taintedAt(a.start, a.end, pos);
  const pCleared = (a, pos) => !pTainted(a, pos) && state('basic', 'path').taintedAt(a.start, a.end, pos);
  const pAnyTainted = (c, pos) => c.args.some(a => pTainted(a, pos));
  const pAnyCleared = (c, pos) => !pAnyTainted(c, pos) && c.args.some(a => state('basic', 'path').taintedAt(a.start, a.end, pos));
  /** Sanitized: neither the context state nor its unrefined twin sees the flow, the raw state does -> likely-safe reason. */
  // an allow-list ternary with a constant fallback in the argument (`COLS.has(x) ? x : 'name'`, `['a','b'].includes(x) ? x : 'a'`)
  const allowListArg = (a) => { if (!a || Array.isArray(a)) return false; const t0 = code.slice(a.start, a.end); return allowListText(t0) || [...new Set(t0.match(/(?<![\w$.'"`])[A-Za-z_$][\w$]*(?![\w$])/g) || [])].some(id => { const d = new RegExp('\\b(?:const|let|var)\\s+' + id.replace(/\$/g, '\\$') + '\\s*=\\s*').exec(flat); return !!d && allowListText(code.slice(d.index + d[0].length, statementEnd(flat, d.index + d[0].length))); }); };
  const allowListText = (t) => {
    const mm = t.match(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\[[^\]]+\]\s*(?:\?\?|\|\|)\s*(?:(['"`])[^'"`]*\2|([A-Za-z_$][\w$]*))/); if (mm && constTable(code, flat, mm[1]) && (!mm[3] || constString(code, mm[3]) != null)) return true;
    const m = t.match(/(?:\[\s*(?:(['"`])[^'"`]*\1\s*,?\s*)+\]|(?<![\w$.])([A-Za-z_$][\w$]*))\s*\.(?:includes|has)\s*\([^()]*\)\s*\?\s*[^:?]+:\s*(?:(['"`])[^'"`]*\3|([A-Za-z_$][\w$]*))/);
    return !!m && (!m[2] || constTable(code, flat, m[2])) && (!m[4] || constString(code, m[4]) != null);
  };
  const _unusedAllow = 0;
  const sanitized = (args, pos, ctx) => {
    for (const a of [].concat(args).filter(Boolean)) {
      if (state(ctx === 'path' ? 'path' : 'const', ctx).taintedAt(a.start, a.end, pos) || state('basic', ctx).taintedAt(a.start, a.end, pos)) continue;
      if (state('const', 'raw').taintedAt(a.start, a.end, pos)) {
        // round 20 (fourth pass): when every sanitizer in the argument itself is a numeric cast (Number(x),
        // parseInt(x, 10), +x, a numeric wrapper), the value at the sink is a number: clean, nothing to list
        const seg = flat.slice(a.start, a.end); const names = [...seg.matchAll(CALL_NAME_RE)].map(m => m[1]).filter(n => stripsIn(ctx)(n));
        const numeric = names.length ? names.every(n => /numeric cast/.test(classify(n)?.label || '')) : UNARY_NUM.test(seg);
        if (numeric && (names.length || UNARY_NUM.test(seg))) return { clean: true };
        return sanitizerWhy(a, ctx);
      }
    }
    return null;
  };
  /** Report a taint sink: tainted -> finding; reached only without the refinements -> suppressed with the reason. */
  // `unless` returns a reason string (suppress), { downgrade } (keep the finding at low severity, with why) or null.
  const sink = (isTainted, isCleared, ruleId, pos, message, extra = {}) => {
    site(ruleId, pos);
    if (isTainted) {
      const why = extra.unless?.();
      if (typeof why === 'string') suppress(ruleId, pos, message, why, extra.props || {});
      else if (why?.downgrade) push(ruleId, pos, `${message} ${why.downgrade}`, { ...(extra.props || {}), severity: 'low', downgradedBecause: why.downgrade });
      else push(ruleId, pos, message, extra.props || {});
      return true;
    }
    if (isCleared) { suppress(ruleId, pos, message, extra.san && allowListArg(extra.san[0]) ? `${CLEARED_REASON} [structural sanitizer: an allow-list check with a constant fallback]` : CLEARED_REASON, extra.props || {}); return false; }
    const why = extra.san ? sanitized(extra.san[0], pos, extra.san[1]) : null;
    if (why && why.clean) return false;
    if (why) { suppress(ruleId, pos, message, why, extra.props || {}); return true; }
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
    let name = (flat.slice(Math.max(0, pos - 160), pos).match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*(?:await\s+)?(?:(?:path\.)?(?:normalize|resolve)\s*\(\s*)*$/) || [])[1];
    if (!name && a) { const t = code.slice(a.start, a.end).trim(); if (/^[A-Za-z_$][\w$]*$/.test(t)) name = t; }
    if (!name) return null;
    const esc = name.replace(/\$/g, '\\$');
    const declRe = new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*(?::[^=;\\n]+)?=\\s*`, 'g'); let d, decl = null;
    while ((d = declRe.exec(flat)) && d.index <= pos) decl = d;
    if (!decl || !/^(?:await\s+)?(?:path\.)?(?:resolve|join|normalize)\s*\(/.test(flat.slice(decl.index + decl[0].length, decl.index + decl[0].length + 40))) return null;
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
    // review r19 (2): "…".concat(x) and [ "…", x ].join('') build a string too
    if (/(?:"[^"\n]*"|'[^'\n]*'|`[^`]*`)\s*\.\s*concat\s*\(/.test(seg) || /^\s*\[[\s\S]*\]\s*\.\s*join\s*\(/.test(seg)) return true;

    for (let i = a.start; i < a.end; i++) if (flat[i] === '+' && !mask[i]) return /['"`]/.test(seg);
    return false;
  };
  /** An identifier argument whose value this file builds by concatenation: `let sql = '...'; sql += x;` (round 18, T02). */
  const builtVar = (a, pos) => {
    const name = code.slice(a.start, a.end).trim();
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
    const esc = name.replace(/\$/g, '\\$');
    const re = new RegExp(`(?<![\\w$.])(?:(?:const|let|var)\\s+)?${esc}\\s*(\\+)?=(?![=>])`, 'g'); let w; let built = false; const parts = [];
    while ((w = re.exec(flat)) && w.index < pos) {
      if (mask[w.index]) continue;
      const s0 = w.index + w[0].length; const e0 = statementEnd(flat, s0);
      parts.push(code.slice(s0, e0));
      if (w[1] || stringBuilt({ start: s0, end: e0 })) built = true;
    }
    return built ? parts.join(' ') : null;
  };
  /** Review r18: an allow-list check of the URL's host that rejects (return/throw) before the request, or an enclosing
   *  `if (LIST.includes(u.hostname)) { ... }`. A check that only warns does not count. */
  const urlAllowListed = (pos, argText = '') => {
    const before = code.slice(Math.max(0, pos - 1500), pos);
    // review r19 (2): a Set / array allow-list of the very value the request uses, checked before it with a rejecting branch
    const argId = (String(argText).trim().match(/^(?:new\s+URL\s*\(\s*)?([A-Za-z_$][\w$]*)/) || [])[1];
    const listed = argId && new RegExp(`if\\s*\\(\\s*!\\s*\\(?\\s*[\\w$.]+\\.(?:includes|has)\\s*\\(\\s*(?:new\\s+URL\\s*\\(\\s*)?${argId.replace(/\$/g, '\\$')}\\b[^)]*\\)\\s*\\)?\\s*\\)?\\s*\\)\\s*\\{?\\s*(?:return|throw)\\b`).test(before);
    const reject = listed || /if\s*\(\s*!\s*\(?\s*[\w$.]+\.(?:includes|has|test)\s*\(\s*[\w$.]*(?:host|hostname|origin|href|url)[\w$.]*\s*\)\s*\)?\s*\)\s*\{?\s*(?:return|throw)\b/i.test(before)
      || /if\s*\(\s*[\w$.]*(?:host|hostname|origin)\s*!==\s*(['"`])[^'"`]+\1\s*\)\s*\{?\s*(?:return|throw)\b/i.test(before);
    const cond = enclosingIfCondition(flat, code, pos);
    if (reject || (cond && /(?:host|hostname|origin)/i.test(cond) && /\.(?:includes|has|test)\s*\(|===/.test(cond) && !/^\s*!/.test(cond))) return 'the URL\'s host is checked against an allow-list (or a fixed host) that rejects other hosts before the request';
    return null;
  };
  /** `readReport(x)` where readReport (this file or another) returns fs.readFile*() of its argument: its name and file. */
  const fileReaderCall = (ft) => {
    const cm = ft.match(/^\s*(?:await\s+)?([A-Za-z_$][\w$]*)\s*\(/); if (!cm) return null;
    const d = model.resolveName?.(cm[1], relPath);
    return d && d.body != null && /\breturn\s+(?:await\s+)?(?:(?:fs|fsp|promises)\.)?readFile(?:Sync)?\s*\(|^\s*(?:await\s+)?(?:(?:fs|fsp|promises)\.)?readFile(?:Sync)?\s*\(/.test(String(d.body)) ? `${cm[1]}() (${d.file})` : null;
  };
  /** Review r19 (2): the redirect target is checked to be a local path (starts with one "/", not "//") before use. */
  const localPathChecked = (pos, targetText) => {
    const id = (String(targetText).trim().match(/^([A-Za-z_$][\w$]*)$/) || [])[1]; if (!id) return null;
    const e = id.replace(/\$/g, '\\$');
    const before = code.slice(Math.max(0, pos - 1500), pos);
    const rejects = new RegExp(`if\\s*\\(\\s*!\\s*${e}\\.startsWith\\s*\\(\\s*(['"\`])/\\1\\s*\\)\\s*\\|\\|\\s*${e}\\.startsWith\\s*\\(\\s*(['"\`])//\\2\\s*\\)[^)]*\\)\\s*\\{?\\s*(?:return|throw)\\b|if\\s*\\(\\s*!\\s*/\\^\\\\/\\(\\?!\\\\/\\)/\\.test\\s*\\(\\s*${e}\\s*\\)\\s*\\)\\s*\\{?\\s*(?:return|throw)\\b`).test(before);
    const cond = enclosingIfCondition(flat, code, pos);
    const encloses = cond && new RegExp(`${e}\\.startsWith\\s*\\(\\s*(['"\`])/\\1\\s*\\)\\s*&&\\s*!\\s*${e}\\.startsWith\\s*\\(\\s*(['"\`])//\\2`).test(cond);
    return rejects || encloses ? 'the redirect target is checked to be a local path (one leading "/", not "//") before it is used' : null;
  };
  const isConstantArg = (a) => /^\s*(?:['"`][^$]*['"`]|\d+)\s*$/.test(code.slice(a.start, a.end)) && !/\$\{/.test(code.slice(a.start, a.end));

  const scan = (re, fn) => {
    re.lastIndex = 0; let m;
    while ((m = re.exec(flat))) {
      if (mask[m.index]) continue;
      budgetCheck(deadline);
      const c = callArgs(m.index + m[0].length);
      if (!c) continue;
      fn(m, c);
    }
  };

  // round 20 (fourth pass): helpers for the broad SQL-likeness check
  const notedLines = new Set();
  const sqlNote = (pos, callee, why) => { const line = li.lineOf(pos); if (!opts.sinkUnresolved || notedLines.has(line)) return; notedLines.add(line); opts.sinkUnresolved.push({ file: relPath, line, callee, why }); };
  const constRhs = (id) => { const d = new RegExp('\\b(?:const|let|var)\\s+' + id.replace(/\$/g, '\\$') + '\\s*(?::[^=;\\n]+)?=\\s*').exec(flat); return d && !mask[d.index] ? code.slice(d.index + d[0].length, statementEnd(flat, d.index + d[0].length)).trim() : null; };
  const PLACEHOLDER_JOIN = /^[\w$.]+\s*\.\s*map\s*\(\s*\(?\s*[\w$]*\s*(?:,\s*[\w$]+\s*)?\)?\s*=>\s*(['"`])[^'"`$]*\1\s*\)\s*\.\s*join\s*\(\s*(['"`])[^'"`]*\2\s*\)$/;
  const constSql = (t0, depth = 0) => {
    const t = String(t0).trim().replace(/;$/, '').trim();
    if (!t || depth > 3) return false;
    if (/^(['"])(?:\\.|(?!\1)[^\\])*\1$/s.test(t)) return true;
    if (/^[A-Za-z_$][\w$.]*\s*`[\s\S]*`$/.test(t)) return true;                       // a tagged template (sql`...`) binds its values
    if (/^`[\s\S]*`$/.test(t)) return [...t.matchAll(/\$\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)].every(x => constSql(x[1], depth + 1) || numericExpr(x[1], new Set()));
    if (numericExpr(t, new Set()) || PLACEHOLDER_JOIN.test(t)) return true;
    if (/^[A-Za-z_$][\w$]*$/.test(t)) { if (constString(code, t) != null) return true; const r = constRhs(t); return r != null && constSql(r, depth + 1); }
    // round 20 (fifth pass, REVIEW4 ruling 4): `mysql.format('... ? ...', [values])` / pg-format's format('%L', v) bind values
    const fm = t.match(/^(?:([A-Za-z_$][\w$]*)\s*\.\s*)?format\s*\(/);
    if (fm && (fm[1] ? /^(?:mysql2?|SqlString|sqlstring|\w*[Pp]ool|conn\w*|connection|db)$/.test(fm[1]) : (/['"]pg-format['"]/.test(code) || /\{[^}]*\bformat\b[^}]*\}\s*(?:=\s*require\s*\(\s*|from\s+)['"](?:mysql2?|sqlstring)(?:\/promise)?['"]/.test(code)))) { const g = matching(t, fm[0].length - 1); if (g === t.length - 1) { const a0 = splitArgs(prepare(t).flat, fm[0].length, g)[0]; if (a0 && constSql(t.slice(a0.start, a0.end), depth + 1)) return true; } }
    const mm = t.match(/^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/); if (mm && constMember(code, flat, mm[1], mm[2]) != null) return true;
    if (t.startsWith('(') && matching(t, 0) === t.length - 1) return constSql(t.slice(1, -1), depth + 1);
    const { flat: tf } = prepare(t); const parts = []; let d = 0, from = 0;
    for (let i = 0; i < tf.length; i++) { const ch = tf[i]; if ('([{'.includes(ch)) d++; else if (')]}'.includes(ch)) d--; else if (ch === '+' && d === 0) { parts.push(t.slice(from, i)); from = i + 1; } }
    if (!parts.length) return false;
    parts.push(t.slice(from));
    return parts.every(p => constSql(p, depth + 1));
  };
  /** `x` is a parameter of the function the call sits in: its callers hand the SQL in, and they are judged there. */
  const passthroughParam = (t, pos) => {
    if (!/^[A-Za-z_$][\w$]*$/.test(t)) return false;
    const before = flat.slice(Math.max(0, pos - 4000), pos);
    let lastParams = null;
    for (const fm of before.matchAll(/function\s*\*?\s*[\w$]*\s*\(([^()]*)\)|\(([^()]*)\)\s*(?::[^=]+)?=>|([A-Za-z_$][\w$]*)\s*=>/g)) lastParams = fm[1] ?? fm[2] ?? fm[3];
    return lastParams != null && lastParams.split(',').map(x => x.trim().replace(/^\.\.\./, '').replace(/[:=?].*$/s, '').trim()).includes(t);
  };
  // SQL
  // round 20 (fourth pass, REVIEW3 ruling 2): broad SQL-likeness. Every SQL-like call (query / raw / execute and the
  // knex *Raw builders on any receiver; exec / run / all / get / prepare on a database-looking receiver) is judged:
  // a finding when request input is proven to reach it, nothing when its text is a proven constant, sanitized or a
  // parameter handed in by callers (those are judged at the call sites); anything else is noted as "not followed",
  // so HIPAA (c)(1) reads partially assessed instead of "no findings"
  const DB_RECV = /^(?:db|database|sql|sqlite\w*|conn|connection|pool|knex|sequelize|prisma|stmt|statement|tx|trx|pg|mysql\w*|my|\w*[Dd]b|\w*DB|\w*Pool|\w*Conn(?:ection)?)$/;
  const NOT_DB = /^(?:document|window|navigator|chrome|browser|req|request|ctx|router|\$|jQuery|this|location|history|el|element|node|cursor|regex|re|pattern|cmd|command|shell|child|proc|process|task|job|worker|queue)$/;
  scan(/(?<![\w$])((?:[\w$]+\s*\.\s*)*)(query|execute|raw|prepare|exec|queryRawUnsafe|\$queryRawUnsafe|\$executeRawUnsafe|all|get|run|whereRaw|orWhereRaw|havingRaw|orderByRaw|joinRaw|fromRaw|groupByRaw)\s*\(/g, (m, c) => {
    const first = c.args[0]; if (!first) return;
    const name = m[2];
    const recv = (m[1] || '').replace(/\s+/g, '').replace(/\.$/, '');
    const last = recv.split('.').pop() || '';
    // (sink sites are recorded by sink(): only string-built SQL, so a move to bound parameters really removes it)
    const generic = new Set(['all', 'get', 'run', 'exec', 'prepare']);
    const viaVar = stringBuilt(first) ? null : builtVar(first, m.index);
    const text0 = viaVar ?? code.slice(first.start, first.end);
    const strong = /Raw$|Unsafe$|^(?:query|execute|raw)$/.test(name);
    const relevant = (generic.has(name) ? SQL_KW.test(text0) || DB_RECV.test(last) : true) && !(recv && NOT_DB.test(last));
    if (!relevant) return;
    const firstText = code.slice(first.start, first.end).trim();
    if (firstText.startsWith('{') && !/\b(?:text|sql)\s*:/.test(firstText)) return;   // a GraphQL / API options object, not SQL text
    if (stringBuilt(first) || viaVar !== null) {
      if (!SQL_KW.test(text0) && !strong) return;
      const isT = tainted(first, m.index, 'sql'); const isC = cleared(first, m.index, 'sql');
      const hit = sink(isT, isC, 'js/sql-injection', m.index, 'Request input reaches a SQL string built by interpolation or concatenation.', { san: [first, 'sql'] });
      if (!hit && !isC && !constSql(firstText) && !(viaVar !== null && constSql(viaVar))) sqlNote(m.index, `${recv ? recv + '.' : ''}${name}`, 'the SQL text is built from values the scanner could not prove constant or sanitized');
      return;
    }
    if (!recv && !strong) return;
    if (!recv && !/^(?:query|execute)$/.test(name)) return;
    // not built here: a request value straight in is a finding; a constant or a caller's parameter is fine
    if (tainted(first, m.index, 'sql')) { sink(true, false, 'js/sql-injection', m.index, 'Request input is used as the SQL text of this call.', { san: [first, 'sql'] }); return; }
    if (constSql(firstText) || cleared(first, m.index, 'sql') || passthroughParam(firstText, m.index) || (!strong && !DB_RECV.test(last))) return;
    sqlNote(m.index, `${recv ? recv + '.' : ''}${name}`, `its SQL text (${firstText.slice(0, 40)}) is not a constant the scanner can prove, and its origin was not followed`);
  });
  // NoSQL $where
  { const re = /\$where\s*:\s*/g; let m;
    while ((m = re.exec(flat))) {
      if (mask[m.index] && !/\$where/.test(code.slice(m.index, m.index + 6))) continue;
      const end = statementEnd(flat, m.index + m[0].length);
      const a = { start: m.index + m[0].length, end: Math.min(end, endOfProp(flat, m.index + m[0].length)) };
      const wmsg = stringBuilt(a) ? 'Request input is spliced into a $where JavaScript string.' : 'Request input is used as a $where clause: the database runs it as JavaScript.';
      if (tainted(a, m.index, 'code')) push('js/nosql-injection', m.index, wmsg, { severity: 'critical' });
      else { const why = sanitized(a, m.index, 'code'); if (why && !why.clean) suppress('js/nosql-injection', m.index, wmsg, why, { severity: 'critical' }); }
    }
  }
  // $function / $accumulator run JavaScript on the server; mapReduce takes JavaScript functions (review r18)
  { const re = /\$(?:function|accumulator)\s*:\s*\{/g; let m;
    while ((m = re.exec(code))) {
      const open = m.index + m[0].length - 1; const close = matching(flat, open); if (close < 0) continue;
      if (tainted({ start: open, end: close + 1 }, m.index)) push('js/nosql-injection', m.index, 'Request input reaches a $function/$accumulator body: the database runs it as JavaScript.', { severity: 'critical' });
    }
  }
  scan(/\.mapReduce\s*\(/g, (m, c) => {
    if (c.args.some(a => tainted(a, m.index))) push('js/nosql-injection', m.index, 'Request input reaches mapReduce: the database runs its map/reduce functions as JavaScript.', { severity: 'critical' });
  });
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
  // command injection (round 18: inline require('child_process').exec, module aliases, renamed destructures)
  {
    const CP_NAMES = 'exec|execSync|spawn|spawnSync|execFile|execFileSync';
    const aliases = new Set(['child_process', 'childProcess', 'cp']);
    const renamed = new Map();
    for (const a of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/g)) aliases.add(a[1]);
    for (const a of code.matchAll(/\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s+['"](?:node:)?child_process['"]/g)) aliases.add(a[1]);
    for (const a of code.matchAll(/\{([^}]*)\}\s*=\s*require\s*\(\s*['"](?:node:)?child_process['"]\s*\)|\bimport\s*\{([^}]*)\}\s*from\s*['"](?:node:)?child_process['"]/g)) {
      for (const part of (a[1] ?? a[2]).split(',')) { const [orig, local] = part.split(/\s*(?::|\bas\b)\s*/).map(x => x.trim()); if (local && new RegExp(`^(?:${CP_NAMES})$`).test(orig) && /^[A-Za-z_$][\w$]*$/.test(local)) renamed.set(local, orig); }
    }
    const esc = [...aliases].map(x => x.replace(/\$/g, '\\$')).join('|');
    const cmdSink = (m, c, name) => {
      const first = c.args[0]; if (!first) return;
      const isShell = name === 'exec' || name === 'execSync' || /shell\s*:\s*true/.test(code.slice(c.open, c.close));
      if ((name === 'spawn' || name === 'spawnSync' || name === 'execFile' || name === 'execFileSync') && !isShell) return; // argument-array form without a shell
      if (sink(tainted(first, m.index, 'cmd'), cleared(first, m.index, 'cmd'), 'js/command-injection', m.index, `Request input reaches ${name}() with a shell.`, { san: [first, 'cmd'] })) return;
      if (isShell && stringBuilt(first)) push('js/command-injection', m.index, `${name}() runs a shell command built by interpolation; confirm every part is constant or allow-listed.`, { severity: 'medium' });
    };
    scan(new RegExp(`(?<![\\w$.])(?:(?:${esc})\\.)?(?:${CP_NAMES})\\s*\\(`, 'g'), (m, c) => cmdSink(m, c, m[0].replace(/\s*\($/, '').split('.').pop()));
    if (renamed.size) scan(new RegExp(`(?<![\\w$.])(?:${[...renamed.keys()].map(x => x.replace(/\$/g, '\\$')).join('|')})\\s*\\(`, 'g'), (m, c) => cmdSink(m, c, renamed.get(m[0].replace(/\s*\($/, ''))));
    // round 19: bracket access, cp['execSync'](...) (string text is masked to '_' in flat, so the name is read from code)
    scan(new RegExp(`(?<![\\w$.])(?:${esc})\\s*\\[\\s*_+\\s*\\]\\s*\\(`, 'g'), (m, c) => {
      const nm = code.slice(m.index, m.index + m[0].length).match(new RegExp(`\\[\\s*(['"\`])(${CP_NAMES})\\1\\s*\\]`));
      if (nm) cmdSink(m, c, nm[2]);
    });
    // review r19 (2): a computed name that folds to a child_process function: const m = 'ex' + 'ec'; cp[m](...)
    scan(new RegExp(`(?<![\\w$.])(?:${esc})\\s*\\[\\s*([A-Za-z_$][\\w$]*)\\s*\\]\\s*\\(`, 'g'), (m, c) => {
      const d = code.match(new RegExp(`\\b(?:const|let|var)\\s+${m[1].replace(/\$/g, '\\$')}\\s*=\\s*([^;\\n]+)`));
      if (!d || !/^\s*(?:(['"`])[^'"`$]*\1\s*(?:\+\s*|$))+\s*$/.test(d[1].trim())) return;
      const folded = [...d[1].matchAll(/(['"`])([^'"`$]*)\1/g)].map(x => x[2]).join('');
      if (new RegExp(`^(?:${CP_NAMES})$`).test(folded)) cmdSink(m, c, folded);
    });
    // review r19 (2): Reflect.apply(cp.exec, cp, [cmd, ...]) calls exec with the array's items
    scan(new RegExp(`(?<![\\w$.])Reflect\\.apply\\s*\\((?=\\s*(?:${esc})\\.(${CP_NAMES})\\s*,)`, 'g'), (m, c) => {

      const arr = c.args[2]; if (!arr) return;
      const o = flat.indexOf('[', arr.start); if (o < 0 || o >= arr.end) return;
      const cl = matching(flat, o); if (cl < 0) return;
      cmdSink(m, { open: o, close: cl, args: splitArgs(flat, o + 1, cl) }, m[1]);
    });
    scan(new RegExp(`(?<![\\w$.])require\\s*\\(\\s*_+\\s*\\)\\s*\\.\\s*(?:${CP_NAMES})\\s*\\(`, 'g'), (m, c) => {
      if (!/^require\s*\(\s*['"](?:node:)?child_process['"]/.test(code.slice(m.index, m.index + 40))) return;
      cmdSink(m, c, m[0].replace(/\s*\($/, '').split('.').pop().trim());
    });
  }
  // path traversal
  scan(/(?<![\w$])(?:(?:fs|fsp|promises|fs\.promises)\.)(?:readFile|readFileSync|writeFile|writeFileSync|appendFile|appendFileSync|createReadStream|createWriteStream|readdir|readdirSync|unlink|unlinkSync|rm|rmSync|rmdir|stat|statSync|open|openSync|copyFile|copyFileSync|rename|renameSync|mkdir|mkdirSync)\s*\(/g, (m, c) => {
    if (c.args[0]) sink(pTainted(c.args[0], m.index), pCleared(c.args[0], m.index), 'js/path-traversal', m.index, 'Request input builds a file path used by fs.', { unless: () => containedPath(m.index, c.args[0]), san: [c.args[0], 'path'] });
  });
  scan(/(?<![\w$.])(?:readFile|readFileSync|createReadStream|createWriteStream|writeFile|writeFileSync)\s*\(/g, (m, c) => {
    if (c.args[0]) sink(pTainted(c.args[0], m.index), pCleared(c.args[0], m.index), 'js/path-traversal', m.index, 'Request input builds a file path used by fs.', { unless: () => containedPath(m.index, c.args[0]), san: [c.args[0], 'path'] });
  });
  scan(/(?<![\w$])res(?:ponse)?\.(?:sendFile|sendfile|download)\s*\(/g, (m, c) => {
    if (c.args[0]) sink(pTainted(c.args[0], m.index), pCleared(c.args[0], m.index), 'js/path-traversal', m.index, 'Request input chooses the file sent to the client.', { unless: () => containedPath(m.index, c.args[0]), san: [c.args[0], 'path'] });
  });
  scan(/(?<![\w$])path\.(?:join|resolve)\s*\(/g, (m, c) => {
    sink(pAnyTainted(c, m.index), pAnyCleared(c, m.index), 'js/path-traversal', m.index, 'Request input is joined into a path; check the result stays under a fixed base directory.', { props: { severity: 'medium' }, unless: () => containedPath(m.index, null), san: [c.args, 'path'] });
  });
  // SSRF
  scan(SSRF_SINK_RE, (m, c) => {
    const first = c.args[0]; if (!first) return;
    sink(tainted(first, m.index, 'url'), cleared(first, m.index, 'url'), 'js/ssrf', m.index, 'Request input chooses the target of a server-side HTTP request.', { unless: () => urlAllowListed(m.index, code.slice(first.start, first.end)), san: [first, 'url'] });
  });
  // eval / Function / vm
  scan(/(?<![\w$.])(?:eval|(?:new\s+)?Function|vm\.(?:runInContext|runInNewContext|runInThisContext)|new\s+vm\.Script)\s*\(/g, (m, c) => {
    if (c.args.length === 0) return;
    const isFn = /Function/.test(m[0]);
    // only the first argument of eval / vm.run* / new vm.Script is code; every argument of Function is
    const codeArgs = isFn ? c.args : c.args.slice(0, 1);
    const ci = 'Request input is evaluated as code.';
    if (sink(codeArgs.some(a => tainted(a, m.index, 'code')), codeArgs.some(a => cleared(a, m.index, 'code')), 'js/code-injection', m.index, ci, { san: [codeArgs, 'code'] })) return;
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
  // round 19: an evaluator reached through a computed global name: globalThis['ev' + 'al'](x), window[name](x)
  scan(/(?<![\w$.])(?:globalThis|window|global|self)\s*\[([^\]\n]{1,120})\]\s*\(/g, (m, c) => {
    if (!c.args.length) return;
    const keySrc = code.slice(m.index, m.index + m[0].length).replace(/^[^[]*\[/, '').replace(/\]\s*\($/, '').trim();
    const parts = /^(?:(['"`])[^'"`$]*\1\s*(?:\+\s*|$))+$/.test(keySrc) ? [...keySrc.matchAll(/(['"`])([^'"`$]*)\1/g)].map(x => x[2]).join('') : null;
    const evaluator = parts !== null && /^(?:eval|Function|execScript|setTimeout|setInterval)$/.test(parts);
    const anyT = c.args.some(a => tainted(a, m.index, 'code'));
    if (evaluator && anyT) push('js/code-injection', m.index, `Request input is evaluated as code through a computed global name (${parts}).`);
    else if (evaluator) push('js/unsafe-eval', m.index, `Dynamic evaluation through a computed global name (${parts}).`);
    else if (parts === null && anyT) push('js/code-injection', m.index, 'A global function chosen by a computed name is called with request input (it may be eval or Function).', { severity: 'high' });
  });
  // round 19 (F2): TLS facts in code: certificate checks turned off, plain http:// to a remote host
  { const re = /\b(?:rejectUnauthorized\s*:\s*(?:false|0)\b|process\.env(?:\.|\[\s*['"`])NODE_TLS_REJECT_UNAUTHORIZED['"`]?\s*\]?\s*=\s*(['"`]?)0\1|strictSSL\s*:\s*false\b|checkServerIdentity\s*:\s*\(\s*\)\s*=>\s*(?:undefined|null|\{\s*\}))/g; let m;
    while ((m = re.exec(code))) {
      if (mask[m.index]) continue;
      push('tls/verification-disabled', m.index, /NODE_TLS/.test(m[0]) ? 'NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks for every TLS connection this process makes: data in transit can be read or changed by anyone in the network path (164.312(e)(1)).' : 'TLS certificate verification is turned off for this connection: anyone in the network path can read or change the data (164.312(e)(1)).');
    }
  }
  // round 20: a TLS context that accepts retired protocol versions (minVersion TLSv1 / TLSv1.1, SSLv3 / TLSv1 methods)
  { const re = /\b(?:minVersion\s*:\s*(['"`])TLSv1(?:\.1)?\1|secureProtocol\s*:\s*(['"`])(?:SSLv2|SSLv3|TLSv1|TLSv1_1)_(?:client_|server_)?method\2)/g; let m;
    while ((m = re.exec(code))) { if (!mask[m.index]) push('tls/weak-protocol', m.index, 'This TLS setting accepts TLS 1.0/1.1 (or SSL), which are retired and have known weaknesses: require TLS 1.2 or later (164.312(e)(1)).'); }
  }
  { const re = new RegExp(`(?<![\\w$.])(?:${SINKS.ssrf.join('|')})\\s*\\(\\s*(['"\`])http://([^'"\`/\\s:?#]+)([^'"\`]*)|\\b(?:baseURL|baseUrl|url|uri|endpoint|href|target)\\s*:\\s*(['"\`])http://([^'"\`/\\s:?#]+)([^'"\`]*)`, 'g'); let m;
    while ((m = re.exec(code))) {
      if (mask[m.index]) continue;
      const host = m[2] ?? m[5]; const rest = (m[3] ?? m[6]) || '';
      if (LOCAL_HOST.test(host) || host.includes('${')) continue;            // a host chosen at run time: nothing to judge here
      const phi = PHI_WORDS.test(rest) || PHI_WORDS.test(code.slice(m.index, statementEnd(flat, m.index)));
      push('tls/plaintext-http', m.index, `A request goes to http://${host} without TLS${phi ? ', carrying what looks like patient data' : ''}: anyone in the network path can read or change it (164.312(e)(1)). Use https://.`, phi ? { severity: 'high' } : {});
    }
  }
  // review r19 (2): fetch-style servers (Bun.serve, Deno, workers, Hono): new Response(html, { 'Content-Type': 'text/html' })
  scan(/(?<![\w$.])new\s+Response\s*\(/g, (m, c) => {
    const first = c.args[0]; if (!first) return;
    if (!/text\/html/i.test(code.slice(c.open, c.close))) return;
    sink(tainted(first, m.index, 'xss'), cleared(first, m.index, 'xss'), 'js/reflected-xss', m.index, 'Request input is written into an HTML Response body.', { san: [first, 'xss'] });
  });
  // review r19 (2): infrastructure as code in TypeScript / JavaScript (Pulumi, CDK): public buckets and open ingress
  if (/@pulumi\/|aws-cdk-lib|@aws-cdk\/|cdktf/.test(code)) {
    for (const am of code.matchAll(/\b(?:acl|accessControl)\s*:\s*(?:(['"`])(public-read(?:-write)?|authenticated-read)\1|[\w.]*\.(?:PUBLIC_READ(?:_WRITE)?|PublicRead(?:Write)?))/g)) if (!mask[am.index]) push('iac/public-storage', am.index, 'A storage bucket is given a public ACL in infrastructure code: anyone on the internet can read what it holds (164.312(a)(1)).');
    for (const im of code.matchAll(/\b(?:cidrBlocks|ipv6CidrBlocks|cidrIp|cidrIpv6|sourceRanges)\s*:\s*\[?\s*(['"`])(?:0\.0\.0\.0\/0|::\/0)\1/g)) {
      if (mask[im.index]) continue;
      if (!/ingress|Ingress|addIngressRule|SecurityGroup|firewall/i.test(code.slice(Math.max(0, im.index - 400), im.index))) continue;
      push('iac/open-ingress', im.index, 'An ingress rule in infrastructure code admits the whole internet (0.0.0.0/0): restrict it to known addresses (164.312(a)(1), (e)(1)).');
    }
  }
  // XSS
  scan(/(?<![\w$])res(?:ponse)?\.(?:send|write|end)\s*\(/g, (m, c) => {
    const first = c.args[0]; if (!first) return;
    const ft = code.slice(first.start, first.end);
    if (/^\s*\{/.test(ft)) return;
    sink(tainted(first, m.index, 'xss'), cleared(first, m.index, 'xss'), 'js/reflected-xss', m.index, 'Request input is written to the response body.', { san: [first, 'xss'], unless: () =>
      /\.digest\s*\(/.test(ft) ? 'the response is a hash digest of the input (hex or base64), which cannot carry markup'
        : /^\s*(?:await\s+)?(?:fs\.|fsp\.|promises\.)?readFile(?:Sync)?\s*\(/.test(ft) ? 'the response is the contents of a file, not the request string (the choice of file is reported as path traversal)'
        : fileReaderCall(ft) ? `the response is the contents of a file read by ${fileReaderCall(ft)}, not the request string (the choice of file is reported as path traversal)`
        : NUMBERISH.test(ft) ? 'the response is a number (a length or count), which cannot carry markup' : null });
  });
  // Koa (round 18, blind2 v06): a string assigned to ctx.body is served as text/html when it starts with "<"
  { const re = /(?<![\w$.])ctx\.(?:response\.)?body\s*=(?![=>])\s*/g; let m;
    while ((m = re.exec(flat))) {
      if (mask[m.index]) continue;
      const s0 = m.index + m[0].length; const e0 = statementEnd(flat, s0);
      const a = { start: s0, end: e0 }; const t = code.slice(s0, e0).trim();
      if (!t || /^[{[]/.test(t)) continue;                                   // an object or array is sent as JSON
      const direct = /^(?:ctx\.(?:request\.)?(?:query|body|params|headers|header|querystring)\b[\w$.[\]'"]*|[A-Za-z_$][\w$]*(?:\.[\w$]+)*)$/.test(t);
      if (!stringBuilt(a) && !direct) continue;                              // a function result (a DB row, a buffer) is not a reflected string
      const fnStart = Math.max(0, flat.lastIndexOf('=>', m.index) - 200);
      const typed = /ctx\.type\s*=\s*['"`](?:json|text|text\/plain|application\/json)['"`]/.test(code.slice(fnStart, m.index));
      sink(tainted(a, m.index, 'xss'), cleared(a, m.index, 'xss'), 'js/reflected-xss', m.index, 'Request input is written to the response body (Koa ctx.body).', { san: [a, 'xss'], unless: () =>
        typed ? 'ctx.type is set to JSON or plain text before the body, so the browser does not render it as HTML' : NUMBERISH.test(t) ? 'the body is a number (a length or count), which cannot carry markup' : null });
    }
  }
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
      push('js/dom-xss', m.index, 'innerHTML/outerHTML receives a non-constant value.', tainted(a, m.index, 'xss') ? { severity: 'high' } : {});
    }
  }
  // round 19: this was a scan() call, which needs a '(' after the match, so React's dangerouslySetInnerHTML never fired
  { const re = /dangerouslySetInnerHTML\s*=\s*\{\s*\{\s*__html\s*:\s*/g; let m;
    while ((m = re.exec(flat))) {
      if (mask[m.index]) continue;
      const s0 = m.index + m[0].length; const e0 = endOfProp(flat, s0);
      const t = code.slice(s0, e0).trim();
      if (!t || /^(?:(['"`])[^'"`$]*\1)$/.test(t)) continue;                 // a constant string
      push('js/dom-xss', m.index, 'dangerouslySetInnerHTML receives a non-constant value (stored data from an API or the request becomes live markup).', tainted({ start: s0, end: e0 }, m.index, 'xss') ? { severity: 'high' } : {});
    }
  }
  // Hapi (review r18): h.response(string) and a handler that returns markup
  scan(/(?<![\w$.])h\.response\s*\(/g, (m, c) => {
    const first = c.args[0]; if (!first) return;
    if (/^\s*[{[]/.test(code.slice(first.start, first.end))) return;
    sink(tainted(first, m.index, 'xss'), cleared(first, m.index, 'xss'), 'js/reflected-xss', m.index, 'Request input is written to the response body (Hapi h.response).', { san: [first, 'xss'], unless: () => NUMBERISH.test(code.slice(first.start, first.end)) ? 'the response is a number (a length or count), which cannot carry markup' : null });
  });
  for (const hm of flat.matchAll(/\(\s*request\s*,\s*h\s*\)\s*=>\s*\{/g)) {
    const open = hm.index + hm[0].length - 1; const close = matching(flat, open); if (close < 0) continue;
    for (const r of flat.slice(open, close).matchAll(/\breturn\s+/g)) {
      const s0 = open + r.index + r[0].length; const e0 = statementEnd(flat, s0); const a = { start: s0, end: e0 };
      if (/^\s*[{[]/.test(code.slice(s0, e0)) || !stringBuilt(a)) continue;
      sink(tainted(a, s0, 'xss'), cleared(a, s0, 'xss'), 'js/reflected-xss', s0, 'Request input is returned as the response body of a Hapi handler (served as HTML).', { san: [a, 'xss'] });
    }
  }
  // prototype pollution (review r18): a user-controlled key in a nested assignment, a recursive copy of request
  // objects, or a deep merge of request data, with no __proto__ / constructor guard (CWE-1321)
  { const guardAt = (pos) => { const fnText = code.slice(Math.max(0, pos - 1500), pos + 300); return /__proto__|['"`]constructor['"`]|['"`]prototype['"`]|hasOwnProperty|Object\.hasOwn\b|Object\.create\s*\(\s*null\s*\)/.test(fnText); };
    const fnNameAt = (pos) => (flat.slice(Math.max(0, pos - 1500), pos).match(/function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{(?:(?!\bfunction\b)[^])*$/) || [])[1];
    const msg = 'A key chosen by the request is used to write into an object, so "__proto__" or "constructor" can change every object in the program.';
    for (const am of flat.matchAll(/\]\s*=(?![=>])/g)) {
      if (mask[am.index]) continue;
      // walk back over the bracket groups: obj[k1][k2] = v
      const keys = []; let k = am.index;
      while (flat[k] === ']') { let d = 0, o = -1; for (let q = k; q >= 0; q--) { if (flat[q] === ']') d++; else if (flat[q] === '[' && --d === 0) { o = q; break; } } if (o < 0) break; keys.unshift({ start: o + 1, end: k }); k = o - 1; while (k >= 0 && /\s/.test(flat[k])) k--; }
      if (!keys.length || !/[\w$)\]]/.test(flat[k] || '')) continue;
      const valStart = am.index + am[0].length; const valEnd = statementEnd(flat, valStart); const val = { start: valStart, end: valEnd };
      const keyTainted = tainted(keys[0], am.index);
      if (!keyTainted) continue;
      const fn = fnNameAt(am.index);
      const recursive = fn && new RegExp(`(?<![\\w$.])${fn.replace(/\$/g, '\\$')}\\s*\\(`).test(code.slice(code.indexOf('{', code.lastIndexOf(fn, am.index)), am.index + 400));
      const simpleVal = /^\s*[A-Za-z_$][\w$.]*(?:\[[^\]]+\])*\s*$/.test(code.slice(valStart, valEnd));
      // one level (obj[k] = v) replaces only obj's own prototype: reported when the key IS request input, not a loop key
      const directKey = SOURCE_RE.test(flat.slice(keys[0].start, keys[0].end));
      if (!(keys.length >= 2 || recursive || (directKey && simpleVal && tainted(val, am.index)))) continue;
      const props = keys.length >= 2 || recursive ? {} : { severity: 'medium' };
      // an allow-list on the key right before the write: `if (OPTIONS.has(k)) opts[k] = v`
      const keyText = code.slice(keys[0].start, keys[0].end).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const listed = new RegExp(`\\.(?:has|includes)\\s*\\(\\s*${keyText}\\s*\\)`).test(code.slice(Math.max(0, am.index - 300), am.index));
      if (listed) suppress('js/prototype-pollution', am.index, msg, 'the key is checked against an allow-list (.has / .includes) right before the write', props);
      else if (guardAt(am.index)) suppress('js/prototype-pollution', am.index, msg, 'the code compares keys with __proto__ / constructor / prototype (or checks own properties, or uses a null-prototype object) before writing', props);
      else push('js/prototype-pollution', am.index, msg, props);
    }
    const local = new Set([...code.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>)/g)].map(x => x[1] || x[2]));
    scan(/(?<![\w$.])(?:(?:_|lodash|Hoek|hoek|\$|jQuery)\.(?:merge|mergeWith|defaultsDeep|set|setWith|extend|applyToDefaults)|deepmerge|deepMerge|mergeDeep|merge|extend)\s*\(/g, (m, c) => {
      const name = m[0].replace(/\s*\($/, '');
      if (!name.includes('.') && local.has(name)) return;               // a merge defined here is judged by its body
      if (/extend$/.test(name) && !/^\s*true\s*$/.test(code.slice(c.args[0]?.start ?? 0, c.args[0]?.end ?? 0))) return; // only a deep extend
      if (!c.args.slice(1).some(a => tainted(a, m.index))) return;
      if (guardAt(m.index)) suppress('js/prototype-pollution', m.index, `${name}() deep-merges request data into an object.`, 'the code checks for __proto__ / constructor before merging', {});
      else push('js/prototype-pollution', m.index, `${name}() deep-merges request data into an object: a "__proto__" key changes every object in the program.`);
    });
  }
  // open redirect
  scan(/(?<![\w$])(?:res(?:ponse)?|ctx|reply)\.redirect\s*\(/g, (m, c) => {
    const target = c.args[c.args.length - 1];
    if (target) sink(tainted(target, m.index, 'url'), cleared(target, m.index, 'url'), 'js/open-redirect', m.index, 'Request input chooses the redirect target.', { san: [target, 'url'], unless: () => localPathChecked(m.index, code.slice(target.start, target.end)) });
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
    if (inner === '' || /origin\s*:\s*(?:true|['"]\*['"])/.test(inner)) push('js/cors-wildcard', m.index, `CORS allows any origin${/credentials\s*:\s*true/.test(inner) && /origin\s*:\s*true/.test(inner) ? ', and reflects it with credentials allowed' : ''}.`, /credentials\s*:\s*true/.test(inner) && /origin\s*:\s*true/.test(inner) ? { severity: 'high' } : {});
  });
  { const re = /Access-Control-Allow-Origin['"]\s*,\s*['"]\*['"]/gi; let m;
    while ((m = re.exec(code))) push('js/cors-wildcard', m.index, 'Access-Control-Allow-Origin set to *.'); }
  // reflected origin (round 18, T14): the request's own Origin echoed back, worst with credentials allowed
  { const withCreds = /Access-Control-Allow-Credentials['"]\s*,\s*(?:true|['"]true['"])|credentials\s*:\s*true/i.test(code);
    const ORIGIN_READ = /(?:headers\??\.origin\b|headers\[['"]origin['"]\]|\.get\s*\(\s*['"]origin['"]\s*\)|\.header\s*\(\s*['"]origin['"]\s*\))/i;
    scan(/\.(?:setHeader|header|set|append)\s*\(/g, (m, c) => {
      if (c.args.length < 2) return;
      if (!/^\s*['"`]access-control-allow-origin['"`]\s*$/i.test(code.slice(c.args[0].start, c.args[0].end))) return;
      const v = c.args[1]; const vt = code.slice(v.start, v.end).trim();
      if (/^['"`][^'"`$]*['"`]$/.test(vt)) return;                          // a fixed origin (or '*', reported above)
      if (!tainted(v, m.index) && !ORIGIN_READ.test(vt)) return;
      const msg = `The request's own Origin header is echoed in Access-Control-Allow-Origin${withCreds ? ' with credentials allowed: any site can read this API as the signed-in user' : ''}.`;
      const props = withCreds ? {} : { severity: 'medium' };
      // an allow-list in front of the echo: the enclosing if tests the origin against a list or a fixed value
      const cond = enclosingIfCondition(flat, code, m.index);
      const listed = /\.(?:includes|has|indexOf|test)\s*\(|===/.test(vt) || (cond && /origin/i.test(cond) && /\.(?:includes|has|indexOf|test)\s*\(|===/.test(cond));
      if (listed) suppress('js/cors-reflected-origin', m.index, msg, 'the origin is compared with a list or a fixed value before it is echoed', props);
      else push('js/cors-reflected-origin', m.index, msg, props);
    });
    scan(/(?<![\w$.])cors\s*\(/g, (m, c) => {
      const inner = code.slice(c.open + 1, c.close);
      if (/origin\s*:\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>[^}]*cb\s*\(\s*null\s*,\s*true\s*\)|origin\s*:\s*function\s*\([^)]*\)\s*\{[^}]*\(\s*null\s*,\s*true\s*\)/.test(inner))
        push('js/cors-reflected-origin', m.index, `CORS accepts every origin through a callback that always allows${withCreds ? ', with credentials' : ''}.`, withCreds ? {} : { severity: 'medium' });
    });
  }
  // weak hash (round 18, T19): judged on its own line. The old 200-character window let an `etag` on the NEXT line demote
  // an MD5 of a patient PIN to "file checksum". A secret, credential or PHI word on the line keeps it in the main list.
  scan(/(?<![\w$])createHash\s*\(/g, (m, c) => {
    const a = c.args[0]; if (!a) return;
    const v = code.slice(a.start, a.end).trim().replace(/^['"`]|['"`]$/g, '').toLowerCase();
    if (v !== 'md5' && v !== 'sha1' && v !== 'sha-1') return;
    const line = li.lineOf(m.index);
    const lineCode = code.slice(li.starts[line - 1], li.starts[line] ?? code.length);
    const words = lineCode.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_$]/g, ' ').toLowerCase();
    const secret = /\b(?:pins?|passcodes?|passw\w*|pwd|pw|pass|credentials?|secrets?|tokens?|otp|ssn|mrn|dob|patients?|phi|social|cvv|card|api ?key|private ?key|hmac|sign\w*|auth\w*)\b/.test(words);
    const label = v.toUpperCase().replace('-', '');
    // checksum context: this line, the file name (etag.js) or the enclosing function's name (etagOf); a secret word wins
    const fnName = (flat.slice(Math.max(0, m.index - 400), m.index).match(/(?:function\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*[:=]\s*(?:async\s*)?(?:function\b|\([^()]*\)\s*=>))(?:(?!function\b|=>)[^])*$/) || []).slice(1).find(Boolean) || '';
    if (!secret && /checksum|\.md5\b|etag|fingerprint|cache[-_ ]?key|dedup/i.test(`${lineCode} ${relPath.split('/').pop()} ${fnName}`)) suppress('js/weak-hash', m.index, `${label} is a weak hash.`, `${label} is used as a file checksum or cache key on this line, not to protect a secret`);
    else push('js/weak-hash', m.index, secret ? `${label} hashes a secret, credential or patient value here; it is fast to brute-force (use bcrypt/scrypt/argon2 for secrets, SHA-256 or HMAC for integrity).` : `${label} is a weak hash.`, secret ? { severity: 'medium' } : {});
  });
  // round 24 (ruling 4): the literal behind a secret expression: `'lit'`, `process.env.K || 'lit'` (or ??), or a name
  // this file declares as one of those. { value, fallback, name, at } or null. An empty fallback is not a secret.
  const secretLiteral = (t) => { const x = String(t).trim().match(/^(['"`])((?:(?!\1).)*)\1$/s); return x && !/\$\{/.test(x[2]) ? x[2] : null; };
  const secretFallback = (t) => { const x = String(t).trim().match(/^(?:process\s*\.\s*env(?:\s*\.\s*[\w$]+|\s*\[[^\]]+\])|[A-Za-z_$][\w$.]*)\s*(?:\|\||\?\?)\s*(['"`])((?:(?!\1).)*)\1$/s); return x && !/\$\{/.test(x[2]) && x[2].length ? x[2] : null; };
  // round 26 (ruling 3): a literal built from pieces is still a literal. Concatenation ('a' + 'b'), template literals
  // whose ${...} parts fold, numbers and names this file declares as such (a short const chain) fold to one string.
  const declRhs = (name) => { for (const d of code.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+${name.replace(/\$/g, '\\$')}\s*(?::[^=;\n]+)?=\s*([^;\n]+)`, 'g'))) { if (!mask[d.index]) return { rhs: d[1], at: d.index }; } return null; };
  let foldPieces = 0;                                              // top-level '+' joins and folded ${...} parts seen
  const foldConst = (expr0, depth = 0) => {
    const expr = String(expr0).trim().replace(/^\((.*)\)$/s, '$1').trim();
    if (!expr || depth > 4 || expr.length > 600) return null;
    const parts = []; let q = null, d = 0, s = 0;
    for (let i = 0; i < expr.length; i++) {
      const c = expr[i];
      if (q) { if (c === '\\') { i++; continue; } if (q === '`' && c === '$' && expr[i + 1] === '{') { d++; i++; continue; } if (c === '}' && d && q === '`') { d--; continue; } if (c === q && !d) q = null; continue; }
      if (c === '"' || c === "'" || c === '`') { q = c; continue; }
      if (c === '(' || c === '[' || c === '{') d++; else if (c === ')' || c === ']' || c === '}') d--;
      else if (c === '+' && d === 0) { parts.push(expr.slice(s, i)); s = i + 1; foldPieces++; }
    }
    parts.push(expr.slice(s));
    let out = '';
    for (const p0 of parts) {
      const p = p0.trim();
      let m;
      if ((m = p.match(/^(['"])((?:\\.|(?!\1).)*)\1$/s))) out += m[2];
      else if ((m = p.match(/^`((?:\\.|[^`])*)`$/s))) {
        let t = '', rest = m[1];
        for (let k = rest.indexOf('${'); k >= 0; k = rest.indexOf('${')) {
          let e = k + 2, dd = 1; for (; e < rest.length && dd; e++) { if (rest[e] === '{') dd++; else if (rest[e] === '}') dd--; }
          const inner = foldConst(rest.slice(k + 2, e - 1), depth + 1); if (inner == null) return null;
          t += rest.slice(0, k) + inner; rest = rest.slice(e); foldPieces++;
        }
        out += t + rest;
      } else if (/^\d+(?:\.\d+)?$/.test(p)) out += p;
      else if (/^[A-Za-z_$][\w$]*$/.test(p)) { const r = declRhs(p); const v = r ? foldConst(r.rhs, depth + 1) : null; if (v == null) return null; out += v; }
      else return null;
    }
    return out;
  };
  const builtFromPieces = (rhs) => /\+|`[^`]*\$\{/.test(rhs) || /^\s*[A-Za-z_$][\w$]*\s*$/.test(rhs);
  const secretValue = (t0) => {
    const t = String(t0).trim();
    const fb = secretFallback(t); if (fb != null) return { value: fb, fallback: true, name: null, at: null };
    if (!/^[A-Za-z_$][\w$]*$/.test(t)) return null;
    for (const d of code.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+${t.replace(/\$/g, '\\$')}\s*(?::[^=;\n]+)?=\s*([^;\n]+)`, 'g'))) {
      if (mask[d.index]) continue;
      const lit = secretLiteral(d[1]); if (lit) return { value: lit, fallback: false, name: t, at: d.index };
      const f = secretFallback(d[1]); if (f != null) return { value: f, fallback: true, name: t, at: d.index };
      const folded = builtFromPieces(d[1]) ? foldConst(d[1]) : null;
      if (folded) return { value: folded, fallback: false, name: t, at: d.index };
      return null;
    }
    return null;
  };
  // round 26 (ruling 3): the secret rules on literals built from pieces: a secret-like name with a long high-entropy
  // value, or a value that itself reads as a key ('...-signing-key-...', '...secret...') with digits or high entropy
  for (const d of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*([^;\n]+)/g)) {
    if (mask[d.index] || !/\+|`[^`]*\$\{/.test(d[2])) continue;
    foldPieces = 0;
    const v = foldConst(d[2]); if (!v || !foldPieces || v.length < 16 || /\s/.test(v) || PLACEHOLDER.test(v) || /^(?:https?:|\/|\.\/)/.test(v)) continue;
    const ent = shannonEntropy(v);
    const named = SECRET_NAME.test(d[1]) && !/(?:^|[_.-])(?:path|file|dir|url|uri|header|name|label|type|field|key[_-]?name|env|id)$/i.test(d[1]);
    if (named && ent >= (/^[A-Fa-f0-9]+$/.test(v) ? 3.0 : 3.6)) { push('js/high-entropy-secret', d.index, `High-entropy literal (${ent.toFixed(1)} bits/char) built from pieces and assigned to "${d[1]}".`); continue; }
    if (/(?:secret|signing[-_]?key|private[-_]?key|passw(?:or)?d|api[-_]?key|auth[-_]?token)/i.test(v) && (/\d/.test(v) || ent >= 3.6)) push('js/hardcoded-secret', d.index, `"${d[1]}" is a literal built from pieces (concatenation or a template) whose value reads as a key or secret.`);
  }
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
      } else {
        // round 24 (ruling 4): `process.env.K || 'secret'`, or a constant that holds a literal or a literal fallback
        const s = secretValue(code.slice(secretArg.start, secretArg.end));
        if (s) {
          const what = `JWT ${isVerify ? 'verification' : 'signing'} secret${s.name ? ` ${s.name}` : ''} ${s.fallback ? `falls back to a ${s.value.length}-character string literal when the environment variable is unset` : `is a ${s.value.length}-character string literal`}`;
          push(s.value.length < 32 ? 'jwt/weak-secret' : 'js/hardcoded-secret', s.at ?? m.index, `${what}.`);
        }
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
      else push('jwt/no-algorithm-pin', m.index, 'jwt.verify without an algorithms list.');
    }
  });
  scan(/(?<![\w$.])(?:expressJwt|expressjwt|jwt)\s*\(\s*(?=[({a-zA-Z])/g, (m, c) => {
    if (/^jwt\s*\(/.test(m[0]) && !/secret/.test(code.slice(c.open, c.close))) return;
    // round 20 (third pass): Hono's jwt() from hono/jwt verifies with one fixed algorithm (HS256 unless `alg` is set)
    if (/^jwt\s*\(/.test(m[0]) && /['"]hono\/jwt['"]/.test(code)) return;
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
    if (lit && lit[2].length >= 3 && !/\$\{/.test(lit[2])) { push('js/hardcoded-secret', m.index, 'Cookie/session signing secret is a string literal.'); return; }
    // round 24 (ruling 4): a secret that falls back to a literal, or a constant holding a literal or a literal fallback
    const sec = t.match(/^\{[\s\S]*?\bsecret\s*:\s*([^,}\n]+)/) || (/^\{/.test(t) ? null : [null, t]);
    const s = sec ? secretValue(sec[1]) : null;
    if (s && s.value.length >= 3) push('js/hardcoded-secret', s.at ?? m.index, `Cookie/session signing secret ${s.fallback ? 'falls back to a string literal when the environment variable is unset' : 'is a string literal'}${s.name ? ` (${s.name})` : ''}.`);
  });

  // ── round 25 (ruling 3): uploads, weak random tokens, secret compares ──────────────────────────────────────────────
  // multer: a disk store in the web root (a public / static folder, or one this file serves with express.static), a
  // file name the caller chose (originalname), no fileFilter (any type) or no limits.fileSize (any size)
  const staticDirs = [...code.matchAll(/\bexpress\s*\.\s*static\s*\(([^)]*)\)|\bserveStatic\s*\(([^)]*)\)/g)].map(s => (s[1] ?? s[2] ?? '').replace(/\s+/g, ''));
  const constText = (id) => { const d = code.match(new RegExp(String.raw`\b(?:const|let|var)\s+${id.replace(/\$/g, '\\$')}\s*=\s*`)); if (!d) return ''; const at = d.index + d[0].length; return code.slice(at, Math.min(code.length, statementEnd(flat, at) + 1)); };
  scan(/(?<![\w$.])multer\s*\(/g, (m, c) => {
    if (/function\s*$/.test(flat.slice(Math.max(0, m.index - 12), m.index))) return;
    let opts = code.slice(c.open + 1, c.close);
    if (/^\s*[A-Za-z_$][\w$]*\s*$/.test(opts)) opts = constText(opts.trim()) || opts;
    const sv = opts.match(/\bstorage\s*:\s*([A-Za-z_$][\w$]*)\s*[,}]/) || opts.match(/[{,]\s*(storage)\s*[,}]/); if (sv) opts += '\n' + constText(sv[1]);
    for (const id of [...opts.matchAll(/\bdest(?:ination)?\s*:\s*([A-Za-z_$][\w$]*)\b/g)].map(x => x[1])) opts += '\n' + constText(id);
    const memory = /\bmemoryStorage\s*\(/.test(opts) || !/\b(?:diskStorage\s*\(|dest(?:ination)?\s*:)/.test(opts);
    const destText = (opts.match(/\bdest(?:ination)?\s*:\s*([^\n]{0,200})/g) || []).join(' ');
    const webRoot = !memory && (/['"`/\\](?:public|static|www|wwwroot|htdocs|dist|build)(?:['"`/\\]|$)/i.test(destText) || staticDirs.some(sd => sd && destText.replace(/\s+/g, '').includes(sd.replace(/^path\.join\(__dirname,/, '').slice(0, 40))));
    const problems = [];
    if (webRoot) problems.push('stores uploads in a folder the web server serves, so an uploaded HTML or script file is served back to other users');
    if (/\boriginalname\b/.test(opts)) problems.push('names the stored file after the name the caller sent (originalname): the caller chooses the file name and its extension and can overwrite another file');
    if (!/\bfileFilter\s*:/.test(opts)) problems.push('has no fileFilter, so any file type is accepted');
    if (!/\blimits\s*:\s*\{[^}]*\bfileSize\b/.test(opts)) problems.push('sets no limits.fileSize, so a caller can send files of any size');
    if (!problems.length) return;
    push('js/unsafe-upload', m.index, `This upload handler ${problems.join('; ')}.`, { severity: webRoot || /originalname/.test(opts) ? 'high' : 'medium' });
  });
  // Math.random() feeding a token, secret, reset or invite code: predictable
  const TOKENISH = /(?:token|secret|passw(?:or)?d|passwd|nonce|salt|otp|csrf|xsrf|api_?key|apiKey|session_?id|sessionId|\bsid\b|reset|invite|verif\w*code|auth\w*code|magic_?link|signature)/i;
  for (const wm of flat.matchAll(/\bMath\s*\.\s*random\s*\(\s*\)/g)) {
    if (mask[wm.index]) continue;
    const st = exprContext(flat, wm.index);
    const before = code.slice(st.start, wm.index);
    const name = (before.match(/^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$.]*)\s*(?::[^=]+)?=(?!=)/) || before.match(/([A-Za-z_$][\w$]*)\s*:\s*[^,{}:]*$/) || [])[1] || '';
    const fn = fnLabelAt(wm.index);
    const used = TOKENISH.test(name) ? name : TOKENISH.test(fn) && !/^(?:top|[\w$.]+\(['"`])/.test(fn) ? `the value returned by ${fn}()` : null;
    if (!used) continue;
    push('js/weak-random', wm.index, `Math.random() makes ${used}: it is not a cryptographic generator and its output can be predicted, so the token can be guessed; use crypto.randomBytes(32) or crypto.randomUUID().`, { severity: 'high' });
  }
  // a request value compared with a secret from the environment: loose (==) passes when the variable is unset
  // (undefined == undefined); a strict compare is timing-unsafe (advisory: use crypto.timingSafeEqual)
  const REQ_VALUE = /\b(?:req|request|ctx)\s*\.\s*(?:headers|query|body|params|cookies)\b|\b(?:req|request|ctx)\s*\.\s*(?:get|header)\s*\(/;
  const reqLocal = (id) => { const t = constText(id); return !!t && REQ_VALUE.test(t); };
  for (const em of code.matchAll(/process\s*\.\s*env\s*(?:\.\s*([A-Za-z_]\w*)|\[\s*['"]([^'"]+)['"]\s*\])/g)) {
    if (mask[em.index]) continue;
    const envName = em[1] || em[2];
    if (!SECRET_NAME.test(envName) && !/key|token|secret/i.test(envName)) continue;
    const after = code.slice(em.index + em[0].length, em.index + em[0].length + 160).match(/^\s*(!==?|===?)\s*([^;&|?,)\n]{1,140})/);
    const before = code.slice(Math.max(0, em.index - 160), em.index).match(/([^;&|?,(\n]{1,140}?)\s*(!==?|===?)\s*$/);
    const op = after ? after[1] : before ? before[2] : null; if (!op) continue;
    const other = (after ? after[2] : before[1]).trim();
    const otherId = other.match(/^([A-Za-z_$][\w$]*)$/);
    if (!REQ_VALUE.test(other) && !(otherId && reqLocal(otherId[1]))) continue;
    const loose = op.length === 2;
    push('js/insecure-secret-compare', em.index, loose
      ? `The request value is compared with process.env.${envName} using ${op}: when the variable is unset and the caller sends nothing, undefined ${op} undefined lets the caller through. Compare with crypto.timingSafeEqual on equal-length buffers after checking the secret is set.`
      : `The request value is compared with process.env.${envName} using ${op}, which leaks the secret's length and prefix through timing. Compare with crypto.timingSafeEqual on equal-length buffers.`,
    loose ? { severity: 'high' } : { severity: 'low', tier: 'advisory' });
  }

  // round 19 (mono M6): request input passed to a function in ANOTHER scanned file (a workspace package, a helper module)
  // that hands it to a path / SQL / shell sink there; reported at the call, naming the file that holds the sink
  // round 20 (third pass, REVIEW2 ruling 1): member calls into another module (`db.runRaw(x)` after
  // `const db = require('@ws/db')`) are followed like plain names, through re-exports and further packages; a call into
  // a module with a database sink that cannot be followed is reported (HIPAA (c)(1) then reads partially assessed)
  for (const cm of flat.matchAll(CALL_NAME_RE)) {
    const nm = cm[1];
    if (mask[cm.index] || /^(?:if|for|while|switch|return|function|typeof|catch|require|import|super|await)$/.test(nm)) continue;
    const parts = nm.split('.');
    if (parts.length > 2) continue;
    const d = parts.length === 2 ? model.resolveMember?.(nm, relPath) : model.resolveName?.(nm, relPath);
    const imp = model.imports?.get(relPath)?.get(parts[0]);
    if (!d || d.body == null || !d.file) {
      // round 20 (fourth pass): an import from a scanned module that holds a database sink, called with request input,
      // that cannot be followed; only the driver's own SQL methods are exempt (the SQL-likeness check judges them)
      const open = cm.index + cm[0].length - 1; const close = matching(flat, open);
      const taintedArg = close > 0 && opts.sinkUnresolved && splitArgs(flat, open + 1, close).some(a => tainted(a, cm.index, 'sql'));
      if (taintedArg && imp?.file && model.sinkModule?.(imp.file) && !(parts.length === 2 && /^(?:query|execute|raw|queryRawUnsafe|\$queryRawUnsafe|\$executeRawUnsafe|prepare|exec|run|all|get|each)$/.test(parts[1]))) sqlNote(cm.index, nm, `${imp.file} holds a database sink, but ${nm} could not be followed to a function there`);
      // an import that resolves to nothing: not a declared dependency, not a built-in (an unread path alias, a missing file)
      else if (taintedArg && imp && !imp.file && imp.pkg && /^(?:~|#|@\/|@@\/)/.test(imp.pkg) && opts.declaredDeps && !opts.declaredDeps.has(pkgName(imp.pkg)) && !NODE_BUILTIN.has(imp.pkg.replace(/^node:/, '').split('/')[0])) sqlNote(cm.index, nm, `${imp.pkg} is neither a scanned file nor a declared dependency (a path alias the scanner could not read?), so ${nm} could not be followed`);
      continue;
    }
    // a SQL builder (here or in another module) whose result is the SQL text of a sink call: `pool.query(byName(n))`
    if (/(?:query|execute|raw|exec|run|all|get|prepare|\$queryRawUnsafe|\$executeRawUnsafe|Raw)\s*\(\s*$/.test(flat.slice(Math.max(0, cm.index - 60), cm.index))) {
      const bi = sqlBuilderParams(d);
      if (bi.length) {
        const open = cm.index + cm[0].length - 1; const close = matching(flat, open);
        if (close > 0) { const args = splitArgs(flat, open + 1, close); for (const i of bi) { const a = args[i]; if (!a) continue; sink(tainted(a, cm.index, 'sql'), cleared(a, cm.index, 'sql'), 'js/sql-injection', cm.index, `Request input is passed to ${nm}()${d.file !== relPath ? ` (${d.file})` : ''}, which builds SQL text from it, and that text is executed here.`, { san: [a, 'sql'] }); } }
      }
    }
    if (d.file === relPath) continue;
    const sinksOf = paramSinks(d, model); if (!sinksOf.length) continue;
    const open = cm.index + cm[0].length - 1; const close = matching(flat, open); if (close < 0) continue;
    const args = splitArgs(flat, open + 1, close);
    for (const sk of sinksOf) {
      const a = args[sk.index]; if (!a) continue;
      const rule = { path: 'js/path-traversal', sql: 'js/sql-injection', cmd: 'js/command-injection' }[sk.kind];
      const isT = sk.kind === 'path' ? pTainted(a, cm.index) : tainted(a, cm.index, sk.kind);
      const isC = sk.kind === 'path' ? pCleared(a, cm.index) : cleared(a, cm.index, sk.kind);
      sink(isT, isC, rule, cm.index, `Request input is passed to ${nm}() (${d.file}), which hands it to ${sk.sink}() there without a containment or escaping check.`, { san: [a, sk.kind] });
    }
  }

  // round 20 (fourth pass): SQL-looking template literals anywhere, event-emitter and callback-registry hops
  for (const tm of code.matchAll(/(?<![\w$.`])`((?:\\.|\$\{(?:[^{}`]|\{[^{}]*\})*\}|[^`\\$]|\$(?!\{))*)`/g)) {
    const body = tm[1];
    if (!/\$\{/.test(body) || !/\b(?:SELECT\s[\s\S]*?\bFROM|INSERT\s+INTO|UPDATE\s+[\w."`]+\s+SET|DELETE\s+FROM)\b/i.test(body)) continue;
    if (constSql('`' + body + '`')) continue;
    const line = li.lineOf(tm.index);
    if (notedLines.has(line) || findings.some(f => f.line === line && /sql-injection/.test(f.ruleId))) continue;
    sqlNote(tm.index, 'SQL text', 'SQL text is built here with an interpolation the scanner could not prove constant or sanitized, and where it is executed was not followed');
  }
  for (const em of flat.matchAll(/(?<![\w$])([A-Za-z_$][\w$.]*)\s*\.\s*(?:emit|publish|dispatch|send)\s*\(/g)) {
    if (mask[em.index] || /^(?:res|response|reply|socket|ws|io|process|window|self)$/.test(em[1])) continue;
    const open = em.index + em[0].length - 1; const close = matching(flat, open); if (close < 0) continue;
    const args = splitArgs(flat, open + 1, close);
    if (args.slice(1).some(a => tainted(a, em.index, 'sql'))) sqlNote(em.index, `${em[1]}.emit`, 'request input is handed to an event or message the scanner cannot follow to its handler');
  }
  for (const cm of flat.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\[[^\]]+\]\s*\(/g)) {
    if (mask[cm.index]) continue;
    const open = cm.index + cm[0].length - 1; const close = matching(flat, open); if (close < 0) continue;
    if (splitArgs(flat, open + 1, close).some(a => tainted(a, cm.index, 'sql'))) sqlNote(cm.index, `${cm[1]}[...]`, 'request input is handed to a function chosen at run time (a callback registry) that the scanner cannot follow');
  }

  // secret literals in source text (raw text, so comments are scanned too)
  const secSkips = [];
  scanSecretsInText(relPath, text, li, findings, suppressed, secSkips);

  // missing auth
  if (!opts.skipAuth) findAuthGaps(file, li, findings, opts, suppressed, relPath);

  // second review ruling: nothing a filter judges safe is removed; it is listed after the rest, in the likely-safe tier
  const kept = dedupe(findings);
  const keptKeys = new Set(kept.map(f => `${f.ruleId}:${f.line}`));
  for (const f of dedupe(suppressed)) if (!keptKeys.has(`${f.ruleId}:${f.line}`)) kept.push(likelySafe(f, f.suppressedBecause));
  // sink sites: rule | enclosing function | callee # occurrence among that rule's sites in that function
  // review r19 (2b): a second, function-independent key: rule + callee + the call's literal text (its "shape"), so the
  // same sink moved into a renamed function is still recognised; with no literal text the key is broad, which errs
  // on the side of keeping a finding pending
  const shapeKey = new Map();
  const argShapeAt = (pos) => {
    const open = flat.indexOf('(', pos); if (open < 0 || open - pos > 160) return '';
    const close = matching(flat, open); if (close < 0) return '';
    const a0 = splitArgs(flat, open + 1, close)[0]; if (!a0) return '';
    return [...code.slice(a0.start, a0.end).matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map(x => x[2].replace(/\$\{[^}]*\}/g, '${}').replace(/\s+/g, ' ')).join('|').slice(0, 300);
  };
  const seenSite = new Set(); const siteKey = new Map(); const count = new Map();
  for (const f of kept) if (f._pos != null) sitePos.push({ rule: f.ruleId, pos: f._pos });
  for (const s of sitePos.sort((a, b) => a.pos - b.pos)) {
    const id = `${s.rule}@${s.pos}`; if (seenSite.has(id)) continue; seenSite.add(id);
    const base = `${s.rule}|${fnLabelAt(s.pos)}|${calleeAt(s.pos)}`;
    const n = count.get(base) || 0; count.set(base, n + 1);
    siteKey.set(id, `${base}#${n}`);
    shapeKey.set(id, `${s.rule}|~|${calleeAt(s.pos)}|${argShapeAt(s.pos)}`);
  }
  for (const f of kept) { if (f._pos != null) { f.sinkSite = siteKey.get(`${f.ruleId}@${f._pos}`); f.sinkShape = shapeKey.get(`${f.ruleId}@${f._pos}`); } delete f._pos; }
  Object.defineProperty(kept, 'sites', { value: [...new Set([...siteKey.values(), ...shapeKey.values()])], enumerable: false });
  Object.defineProperty(kept, 'skips', { value: secSkips, enumerable: false });
  return kept;
}

export const PHI_WORDS = /(?:mrn|patient|ssn|dob|birth|diagnos|chart|record|phi\b|medical|health|lab|result|rx\b|prescri|insur|member)/i;
export const LOCAL_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|[\w.-]+\.localhost|(?:[\w-]+\.)*example\.(?:com|org|net)|www\.w3\.org|schemas\.[\w.]+|json-schema\.org|xmlns\.[\w.]+|purl\.org)$/i;

/**
 * Round 19 (mono M6): which parameters of a function defined in ANOTHER file reach a sink inside it. The body is read
 * with the same lexer; a parameter (or a local built from it) inside a path / SQL / shell sink call counts, unless the
 * body checks the path (startsWith / path.relative) or takes basename() of it. Returns [{ index, kind, sink }].
 */
const PARAM_SINKS = [
  ['path', /(?<![\w$])(?:(?:fs|fsp|promises|fs\.promises)\.)?(?:readFile|readFileSync|writeFile|writeFileSync|appendFile|appendFileSync|createReadStream|createWriteStream|unlink|unlinkSync|rm|rmSync|readdir|readdirSync)\s*\(|(?<![\w$])res(?:ponse)?\.(?:sendFile|download)\s*\(/g],
  ['sql', /(?<![\w$])(?:\w+\.)*(?:query|execute|raw|queryRawUnsafe|\$queryRawUnsafe)\s*\(/g],
  ['cmd', /(?<![\w$.])(?:(?:child_process|childProcess|cp)\.)?(?:exec|execSync)\s*\(/g],
];
const paramSinkCache = new Map();
const paramSinkByModel = new WeakMap();
export function paramSinks(d, model = null, depth = 0) {
  if (!d || d.body == null || d.params == null || String(d.body).length > 50_000) return [];
  const key = `${d.file}\u0000${d.at}\u0000${String(d.body).length}\u0000${depth}`;
  // round 20 (third pass): with a model, sinks are also followed through calls to other modules (a repository
  // function in one package calling db.runRaw in another); those results depend on the repo, so they are cached per model
  const cacheOf = model ? (paramSinkByModel.get(model) || (paramSinkByModel.set(model, new Map()), paramSinkByModel.get(model))) : paramSinkCache;
  if (cacheOf.has(key)) return cacheOf.get(key);
  cacheOf.set(key, []);
  const body = String(d.body); const { flat, code } = prepare(body);
  const params = String(d.params).split(',').map(x => x.trim().replace(/^\.\.\./, '').replace(/[=:?].*$/s, '').trim());
  const out = [];
  // round 21b (speed): the declarations and the cross-module calls are read once per body, not once per parameter, and
  // "is name n used in s" is a lookup in the set of identifiers of s (the same test as the old per-name regex)
  let decls = null, calls = null;
  params.forEach((p, i) => {
    if (!/^[A-Za-z_$][\w$]*$/.test(p)) return;
    const names = [p];
    // a local built from the parameter carries it, unless it is a hash / digest / fresh id of it (a name the server makes)
    decls ??= [...flat.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=([^;\n]+)/g)].map(m => ({ name: m[1], hashed: /digest\s*\(|createHash|\b(?:sha\w*|hash\w*|md5)\s*\(|randomUUID|randomBytes|Date\.now/i.test(m[2]), ids: identSet(m[2]) }));
    for (let r = 0; r < 2; r++) for (const dcl of decls) if (!names.includes(dcl.name) && !dcl.hashed && names.some(n => dcl.ids.has(n))) names.push(dcl.name);
    const used = (seg) => { const ids = identSet(seg); return names.some(n => ids.has(n)); };
    for (const [kind, re] of PARAM_SINKS) {
      re.lastIndex = 0; let m;
      while ((m = re.exec(flat))) {
        const close = matching(flat, m.index + m[0].length - 1); if (close < 0) continue;
        const list = splitArgs(flat, m.index + m[0].length, close);
        // the path (or SQL text, or command) is the FIRST argument; a parameter written as file CONTENT is not a path
        const args = list[0] ? flat.slice(list[0].start, list[0].end) : '';
        if (!used(args)) continue;
        // `readFileSync(videoInputPath(p))`: the parameter goes through another helper first, which may check it; only
        // the plain path builders (join / resolve / normalize / String / a template) keep it a direct flow
        if (kind === 'path') {
          const direct = names.some(n => { const re = new RegExp(`(?<![\\w$.])${n.replace(/\$/g, '\\$')}(?![\\w$])`, 'g'); let u;
            while ((u = re.exec(args))) { let d = 0, k = u.index - 1; for (; k >= 0; k--) { if (args[k] === ')') d++; else if (args[k] === '(') { if (d === 0) break; d--; } }
              const callee = k < 0 ? '' : (args.slice(0, k).match(/((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*$/) || [])[1] || '';
              if (k < 0 || /^(?:(?:path\.)?(?:join|resolve|normalize)|String|decodeURIComponent)$/.test(callee)) return true; }
            return false; });
          if (!direct) continue;
        }
        // the body checks the path or the name: containment, basename, an allow-list or a pattern test of the parameter
        if (kind === 'path' && (/\.startsWith\s*\(|path\.relative\s*\(|basename\s*\(|\b(?:isSafe|safe|isValid|valid|assert|check|ensure)\w*\s*\(/i.test(flat)
          || names.some(n => new RegExp(`\\.test\\s*\\(\\s*(?:String\\s*\\(\\s*)?${n.replace(/\$/g, '\\$')}\\b|\\.(?:includes|has)\\s*\\(\\s*${n.replace(/\$/g, '\\$')}\\s*\\)`).test(code)))) continue;
        // parameterised: no string building. Round 20 (r20-sec finding 3): a pass-through wrapper (`runQuery(sql) {
        // return pool.query(sql) }`) hands the WHOLE query text to the driver: the caller's argument is the SQL, so
        // the call site is judged (string built from request input there is the injection)
        const sqlArg = list[0] ? code.slice(list[0].start, list[0].end).trim() : '';
        if (kind === 'sql' && !/\$\{|\+/.test(sqlArg) && !names.includes(sqlArg)) continue;
        out.push({ index: i, kind, sink: m[0].replace(/\s*\($/, '') });
        break;
      }
    }
    // calls in the body to a function in another module that sinks one of its parameters: the parameter flows on
    // (computed at the first parameter that gets here, as before, so a cycle of helpers resolves in the same order)
    if (model && depth < 3 && !calls) {
      calls = [];
      for (const cm of flat.matchAll(CALL_NAME_RE)) {
        const nm = cm[1]; const ps = nm.split('.'); if (ps.length > 2 || /^(?:if|for|while|switch|return|function|typeof|catch|require|import)$/.test(nm)) continue;
        const callee = ps.length === 2 ? model.resolveMember?.(nm, d.file) : model.resolveName?.(nm, d.file);
        if (!callee || callee.body == null || callee === d || (callee.file === d.file && callee.at === d.at)) continue;
        const inner = paramSinks(callee, model, depth + 1); if (!inner.length) continue;
        const close = matching(flat, cm.index + cm[0].length - 1); if (close < 0) continue;
        calls.push({ nm, inner, cargs: splitArgs(flat, cm.index + cm[0].length, close) });
      }
    }
    if (model && depth < 3) for (const { nm, inner, cargs } of calls) {
      for (const sk of inner) {
        const a = cargs[sk.index]; if (!a) continue;
        const at = flat.slice(a.start, a.end);
        if (!used(at)) continue;
        if (out.some(o => o.index === i && o.kind === sk.kind)) continue;
        out.push({ index: i, kind: sk.kind, sink: `${nm} -> ${sk.sink}` });
      }
    }
  });
  cacheOf.set(key, out);
  return out;
}

const NUMBERISH = /(?:\.length|\.size|\.count)\s*(?:\+\s*(['"`])\1)?\s*$|^\s*String\s*\([^()]*(?:\([^()]*\))*[^()]*\.(?:length|size|count)\s*\)\s*$/;

const NODE_BUILTIN = new Set(['assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dgram', 'dns', 'events', 'fs', 'http', 'http2', 'https', 'net', 'os', 'path', 'perf_hooks', 'process', 'querystring', 'readline', 'stream', 'string_decoder', 'timers', 'tls', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib', 'module', 'async_hooks', 'inspector', 'test']);
const pkgName = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
/** Round 20 (fourth pass): parameters of a function whose return value is SQL text built from them (a SQL builder). */
function sqlBuilderParams(d) {
  if (!d || d.body == null || d.params == null || String(d.body).length > 20_000) return [];
  const body = String(d.body);
  const rets = /^\s*\{/.test(body) ? [...body.matchAll(/\breturn\b([\s\S]*?)(?:;|\n\s*\})/g)].map(r => r[1]) : [body];
  const params = String(d.params).split(',').map(x => x.trim().replace(/^\.\.\./, '').replace(/[:=?].*$/s, '').trim());
  const out = [];
  params.forEach((p, i) => {
    if (!/^[A-Za-z_$][\w$]*$/.test(p)) return;
    const use = new RegExp('(?<![\\w$.])' + p.replace(/\$/g, '\\$') + '(?![\\w$])');
    if (rets.some(r => SQL_KW.test(r) && /\$\{|\+/.test(r) && use.test(r))) out.push(i);
  });
  return out;
}
/** Round 20 (fourth pass): the value of `OBJ.key` for `const OBJ = { key: 'literal', ... }` in this file, or null. */
function constMember(code, flat, obj, key) {
  const esc = (x) => x.replace(/\$/g, '\\$');
  const d = new RegExp('\\b(?:const|let|var)\\s+' + esc(obj) + '\\s*=\\s*(?:Object\\.freeze\\s*\\(\\s*)?\\{').exec(flat);
  if (!d) return null;
  const open = d.index + d[0].length - 1; const close = matching(flat, open); if (close < 0) return null;
  const m = code.slice(open, close + 1).match(new RegExp('(?:^|[\\s,{])[\'"]?' + esc(key) + '[\'"]?\\s*:\\s*([\'"`])([^\'"`$]*)\\1'));
  return m ? m[2] : null;
}
/** The value of `const id = 'literal'` in this file, or null. */
let csCode = null; const csMemo = new Map();
function constString(code, id) {
  if (code !== csCode) { csCode = code; csMemo.clear(); }
  if (csMemo.has(id)) return csMemo.get(id);
  const v = constStringImpl(code, id);
  csMemo.set(id, v);
  return v;
}
function constStringImpl(code, id) {
  const d = code.match(new RegExp(`\\bconst\\s+${id.replace(/\$/g, '\\$')}\\s*=\\s*(['"\`])([^'"\`$]*)\\1`));
  return d ? d[2] : null;
}

/** The condition text of the nearest `if (...) {` block enclosing pos, or null. */
function enclosingIfCondition(flat, code, pos) {
  let d = 0;
  for (let k = pos - 1; k >= 0; k--) {
    if (flat[k] === '}') d++;
    else if (flat[k] === '{') {
      if (d > 0) { d--; continue; }
      let j = k - 1; while (j >= 0 && /\s/.test(flat[j])) j--;
      if (flat[j] !== ')') return null;
      let p = 0, o = -1; for (let q = j; q >= 0; q--) { if (flat[q] === ')') p++; else if (flat[q] === '(' && --p === 0) { o = q; break; } }
      if (o < 0 || !/\bif\s*$/.test(flat.slice(Math.max(0, o - 6), o))) return null;
      return code.slice(o + 1, j);
    }
  }
  return null;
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
  // round 19 (F6): two secrets on one line are two findings (keyed by column), everything else one per rule and line
  const seen = new Set(); const out = [];
  for (const f of list) { const k = `${f.ruleId}:${f.line}${SECRET_RULE_IDS.has(f.ruleId) && f.ruleId === 'js/hardcoded-secret' ? `:${f.col}` : ''}`; if (seen.has(k)) continue; seen.add(k); out.push(f); }
  return out;
}

// ---------- secrets ----------

export const KEY_PREFIXES = [
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AWS access key id'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, 'GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{50,}\b/g, 'GitHub fine-grained token'],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, 'GitLab token'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, 'Slack token'],
  [/https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{16,}/g, 'Slack webhook URL'],
  [/\b[sr]k_live_[0-9a-zA-Z]{16,}\b/g, 'Stripe live key'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, 'Anthropic API key'],
  [/\bsk-[A-Za-z0-9]{32,}\b/g, 'OpenAI-style API key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, 'Google API key'],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, 'SendGrid key'],
  [/\bnpm_[A-Za-z0-9]{30,}\b/g, 'npm access token'],
  [/\bpypi-AgE[A-Za-z0-9_-]{50,}\b/g, 'PyPI token'],
  [/-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/g, 'private key'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, 'JSON Web Token'],
];
/** Every known-format key on one line: [{ index, value, label }] (examples and placeholders left out). */
export function knownKeys(line) {
  const out = [];
  for (const [re, label] of KEY_PREFIXES) { re.lastIndex = 0; let m; while ((m = re.exec(line))) { if (!/EXAMPLE|example|your[-_]/i.test(m[0])) out.push({ index: m.index, value: m[0], label }); } }
  return out.sort((a, b) => a.index - b.index);
}
export const SECRET_NAME = /(?:secret|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|auth[_-]?token|access[_-]?token|access[_-]?key|private[_-]?key|client[_-]?secret|credential|signing[_-]?key|token|_auth$|_password$)/i;
export const PLACEHOLDER = /^(?:|x+|\*+|changeme|change[-_ ]me|example|sample|test|dummy|placeholder|todo|your[-_ ].*|<.*>|\$\{.*\}|\{\{.*\}\}|%.*%|process\.env.*|null|undefined|true|false|none|password|secret|token|string|\.\.\.|[a-z]+(?:[-_ ][a-z]+)*)$/i;

/** A snippet of a (possibly very long) line around a column. */
export const snippetAround = (line, idx = 0) => (line.length <= 300 ? line.trim() : `…${line.slice(Math.max(0, idx - 80), idx + 160).trim()}…`);
export const LONG_LINE = 200_000;
// round 30 (ruling 3): a literal used as the key of a JWT or HMAC signature is a signing key whatever it is called:
// anyone with the code can mint tokens or signatures, so it is a high hardcoded secret (two signers to clear)
const SIGNING_USE = [
  /\bjwt\s*\.\s*(?:sign|verify|encode|decode)\s*\(\s*(?:[^,()]|\([^()]*\))*,\s*(?:key\s*=\s*)?([A-Za-z_$][\w$.]*)/g,
  /\bhmac\s*\.\s*(?:new|HMAC)\s*\(\s*(?:key\s*=\s*)?([A-Za-z_$][\w$.]*)/g,
  /\bcreateHmac\s*\(\s*[^,()]+,\s*([A-Za-z_$][\w$.]*)/g,
  /\b(?:jwt|expressjwt|expressJwt)\s*\(\s*\{[^}]*\bsecret\s*:\s*([A-Za-z_$][\w$.]*)/g,
  /\bnew\s+TextEncoder\s*\(\s*\)\s*\.\s*encode\s*\(\s*([A-Za-z_$][\w$.]*)\s*\)/g,
];
const SIGNING_NAME = /^(?:jwt_?(?:secret|key|signing_?key)\w*|\w*signing_?(?:key|secret)\w*|hmac_?\w*(?:key|secret)\w*|\w*token_?secret)$/i;
const lastSeg = (n) => String(n || '').split('.').pop();
function signingNames(text) {
  const out = new Set();
  if (!/jwt|hmac|Hmac|TextEncoder/.test(text)) return out;
  for (const re of SIGNING_USE) for (const m of text.matchAll(re)) out.add(lastSeg(m[1]));
  return out;
}
export function scanSecretsInText(relPath, text, li, findings, suppressed = [], skips = []) {
  const lines = text.split('\n');
  const signers = signingNames(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // review r19 (2): no line is skipped silently. Known-format keys are searched on every line, however long (the
    // patterns are linear); the NAME = 'value' check stops at LONG_LINE characters and says so in skips.
    const keys = knownKeys(line);
    for (const k of keys) findings.push({ ruleId: 'js/hardcoded-secret', line: i + 1, col: k.index + 1, message: `Looks like a ${k.label}.`, snippet: redact(snippetAround(line, k.index)) });
    if (keys.length) continue;
    if (line.length > LONG_LINE) { skips.push({ line: i + 1, reason: `line ${i + 1} is ${line.length} characters: searched for known-format keys only, not for secret-named literals` }); continue; }
    // NAME = 'literal' with a secret-like name and a high-entropy / long value
    const m = line.match(/(?:^|[\s,{(])['"]?([\w$.-]*)['"]?\s*[:=]\s*(['"`])([^'"`\n]{12,})\2/);
    if (!m) continue;
    const name = m[1]; const val = m[3];
    // an SRI integrity hash or a base64 data: URI is not a secret (only that value, not the whole line, is excused)
    if (/^sha(?:256|384|512)-[A-Za-z0-9+/]+=*$/.test(val) || /^data:[a-z]+\/[a-z0-9.+-]+;base64,/.test(val)) continue;
    const signing = !!name && (signers.has(lastSeg(name)) || SIGNING_NAME.test(lastSeg(name)));
    if (!signing && (!SECRET_NAME.test(name) || /(?:^|[_.-])(?:path|file|dir|url|uri|header|name|label|type|field|key[_-]?name|env|id)$/i.test(name))) continue;
    if (PLACEHOLDER.test(val) || /\s/.test(val) || /^(?:https?:|\/|\.\/|[A-Z_]{4,}$)/.test(val)) continue;
    if (val.includes('${')) continue;
    const ent = shannonEntropy(val);
    const cls = /^[A-Fa-f0-9]+$/.test(val) ? 3.0 : 3.6;
    if (val.length >= 16 && ent >= cls && /^0x[0-9a-fA-F]{40}$/.test(val)) {
      suppressed.push({ ruleId: 'js/high-entropy-secret', line: i + 1, col: (m.index || 0) + 1, message: `High-entropy literal assigned to "${name}".`, snippet: redact(line.trim()), suppressedBecause: 'a 20-byte 0x… value is a public blockchain (EVM) address, not a secret' });
      continue;
    }
    if (signing && val.length >= 16 && ent >= cls) { findings.push({ ruleId: 'js/hardcoded-secret', line: i + 1, col: (m.index || 0) + 1, message: `A JWT / HMAC signing key ("${lastSeg(name)}") is a string literal in the code: anyone with the code can mint valid tokens or signatures. Read it from the environment (no literal fallback) and rotate it.`, snippet: redact(line.trim().split(val).join(`${val.slice(0, 3)}***`)) }); continue; }
    if (val.length >= 16 && ent >= cls) findings.push({ ruleId: 'js/high-entropy-secret', line: i + 1, col: (m.index || 0) + 1, message: `High-entropy literal (${ent.toFixed(1)} bits/char) assigned to "${name}".`, snippet: redact(line.trim()) });
  }
}

// second review: the old redact left secrets under 12 characters, and literals with an inner quote, in clear
// round 19: a known-format key outside quotes (`ENV KEY=sk_live_…`, a bare token) is masked too
export function redact(s) {
  let t = String(s || '');
  for (const k of knownKeys(t).reverse()) t = t.slice(0, k.index) + k.value.slice(0, 4) + '***' + t.slice(k.index + k.value.length);
  return maskSecrets(t).slice(0, 200);
}

/** Config-file credentials (yaml, .env, properties, json, ini, terraform, Dockerfile ENV, .npmrc). */
export function analyzeConfig(relPath, text) {
  const findings = []; const skips = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:#|;|\/\/(?![\w.-]+(?::\d+)?\/))/.test(line)) continue;   // `//registry.npmjs.org/:_authToken=` is .npmrc, not a comment
    if (line.length > LONG_LINE) { skips.push({ line: i + 1, reason: `line ${i + 1} is ${line.length} characters: searched for known-format keys only` }); continue; }
    // `name: value`, `name = value`, `"name": "value",` (JSON), `ENV NAME=value` / `ARG NAME=value` (Dockerfile),
    // `//registry/:_authToken=value` (.npmrc)
    const m = line.match(/^\s*(?:-\s*)?(?:export\s+|ENV\s+|ARG\s+)?(?:\/\/[^\s=]*:)?['"]?([A-Za-z0-9_.-]+)['"]?\s*[:=]\s*(?:'([^']*)'|"([^"]*)"|([^\s#,]+))\s*,?\s*(?:#.*)?$/);
    if (!m) continue;
    const name = m[1]; const val = (m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (!SECRET_NAME.test(name) || /(?:^|[_.-])(?:path|file|dir|url|uri|header|name|label|type|field|env|id|length|expiry|ttl|enabled|required|min|max|ref|arn)$/i.test(name)) continue;
    if (val.length < 4 || PLACEHOLDER.test(val) || /^\$|^\{\{|^<|^%|^process\.env|^env\.|^var\.|^local\.|^data\.|^module\./i.test(val) || /^(?:true|false|null|yes|no|\d+)$/i.test(val)) continue;
    // review r19: a package manifest maps package names ("jsonwebtoken", "passport-token") to version ranges, not secrets
    if (/(?:^|\/)(?:package|package-lock|composer|bower)\.json$/i.test(relPath) && /^(?:[\^~<>=v\s]*\d+(?:\.(?:\d+|x|\*))*(?:[-+][\w.-]+)?(?:\s*(?:\|\||-|\s)\s*[\^~<>=v]*\d[\w.*+-]*)*|\*|x|latest|next|(?:workspace|npm|file|link|portal|patch|catalog|git(?:\+\w+)?|github|https?):.*)$/i.test(val)) continue;
    findings.push({ ruleId: 'config/hardcoded-credential', line: i + 1, col: 1, message: `Literal value assigned to "${name}".`, snippet: `${name}: ${val.length >= 10 ? val.slice(0, 2) + '***' : '***'}` });
  }
  const keys = [];
  for (let i = 0; i < lines.length; i++) for (const k of knownKeys(lines[i])) keys.push({ ruleId: 'js/hardcoded-secret', line: i + 1, col: k.index + 1, message: `Looks like a ${k.label}.`, snippet: redact(snippetAround(lines[i], k.index)) });
  const out = dedupe([...findings, ...keys]);
  Object.defineProperty(out, 'skips', { value: skips, enumerable: false });
  return out;
}

// ---------- missing auth ----------
// Round 18: decided by what the middleware does (server/security/auth-model.js), not by its name, and router mounts
// are followed across files. Nothing is dropped silently: a route the precision checks think is covered by something
// the scanner cannot fully see (a package middleware judged by name, a public-looking path, a handler that checks the
// caller itself, an unseen mount when a global gate exists) is listed in the likely-safe tier with the reason.

const ROUTE_RE = /(?<![\w$])(\w+)\.(post|put|patch|delete)\s*\(\s*(['"`])([^'"`]*)\3/g;
// round 20 (r20-sec finding 2): reads of protected health records are access-control gaps too (164.312(a)(1))
// round 20 (fifth pass, REVIEW4 ruling 3): endpoints that are public by design when they touch no patient data
// round 22 (ruling 1): the path-word lists (PUBLIC_PATH, PUBLIC_BY_DESIGN) are gone: what a handler does decides
const ROUTE_ANY_RE = /(?<![\w$])(\w+)\.(post|put|patch|delete|get)\s*\(\s*(['"`])([^'"`]*)\3/g;
const PHI_ROUTE = /(?:^|[/_-])(?:patients?|records?|ehr|emr|phi|medical|diagnos[ei]s|prescriptions?|medications?|lab-?results?|insurance|claims?|encounters?|clinical|immunizations?|allerg(?:y|ies)|vitals|mrn|ssn|health-?records?|appointments?|visits?)(?=$|[/_.-])/i;
// round 20 (second pass): a handler that reads patient tables or models serves protected records whatever its path
// round 20 (third pass): web frameworks this scanner has no route / hook model for, and route-like registrations
export const UNMODELLED_FW = ['fastify', '@nestjs/common', '@nestjs/core', '@hapi/hapi', 'hapi', 'restify', '@feathersjs/feathers', '@feathersjs/express', 'h3', 'elysia', '@adonisjs/core', 'sails', '@loopback/rest', 'micro', 'next', 'routing-controllers', 'tsoa', '@trpc/server', '@sveltejs/kit', '@remix-run/node', '@remix-run/server-runtime', '@remix-run/react', '@react-router/node', 'nuxt', 'astro', 'ws', 'socket.io', '@apollo/server', 'apollo-server', 'apollo-server-express', 'graphql-yoga', 'graphql-http', 'express-graphql', 'mercurius', 'uWebSockets.js'];
const UNMODELLED_FW_RE = /(?:require\s*\(\s*|\bfrom\s+|\bimport\s+)['"](fastify|@nestjs\/(?:common|core)|@hapi\/hapi|hapi|restify|@feathersjs\/feathers|h3|elysia|@adonisjs\/core|sails|@loopback\/rest|routing-controllers|tsoa)['"]/;
const ROUTE_LIKE_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|del|all)\s*\(\s*(['"`])(\/[^'"`]*)\3\s*,/g;
// round 21 (ruling 3): "touches patient data" is judged on the RESOLVED handler body (and the helpers it calls), with
// wider table, query-builder, model and field shapes: patient_profiles, knex('patients'), .from(patients), getRepository(
// Patient), db.patient., collection('visits'), *_profiles with person-like columns, diagnosis / rx / insurance fields
const PHI_TABLE = String.raw`(?:\w+_)?(?:patients?\w*|patient_\w+|appointments?|visits?|visit_\w+|encounters?|medical_\w+|records?|record_\w+|diagnos[ei]s\w*|prescriptions?|rx_\w+|medications?|lab_?results?|claims?|charts?|chart_\w+|clinical_\w+|immunizations?|allerg(?:y|ies)|vitals|insurance\w*)`;
const PERSON_FIELD = String.raw`(?:dob|date_of_birth|dateOfBirth|birth_?date|ssn|social_security\w*|mrn|medical_record_(?:no|number)|diagnos[ei]s(?:_code|Code)?|icd_?10\w*|insurance_(?:id|number|member\w*|policy\w*)|insuranceId|policy_number|rx_\w+|prescription\w*|last_visit|lastVisit)`;
const PHI_DATA = new RegExp([
  String.raw`\b(?:FROM|from|JOIN|join|INTO|into|UPDATE|update)\s+["'\x60\[]?(?:\w+\.)?${PHI_TABLE}\b`,
  String.raw`(?<![\w$])(?:knex|db|database|trx|tx|qb|sql|conn|connection|client|pool|this\.knex|this\.db)\s*(?:\.\s*(?:table|from|into|collection|model|selectFrom|insertInto|deleteFrom|updateTable))?\s*\(\s*["'\x60]${PHI_TABLE}["'\x60]`,
  String.raw`\.\s*(?:from|table|into|update|collection|selectFrom|insertInto|deleteFrom|updateTable)\s*\(\s*["'\x60]?(?:schema\.)?${PHI_TABLE}\b`,
  String.raw`\b(?:Patient\w*|Appointment|Encounter|MedicalRecord|Prescription|Diagnosis|LabResult|Visit|Chart|Claim|InsurancePolicy)s?\s*\.\s*(?:find\w*|get\w*|query|all|where|select|aggregate|count\w*)\s*\(`,
  String.raw`\bgetRepository\s*\(\s*(?:Patient\w*|Appointment|Encounter|MedicalRecord|Prescription|Diagnosis|LabResult|Visit|Chart)\b|\bmodel\s*\(\s*["'\x60](?:Patient\w*|Visit|Chart|MedicalRecord|Encounter)["'\x60]`,
  String.raw`\b(?:prisma|db|database|ctx\.db|ctx\.prisma)\s*\.\s*(?:query\s*\.\s*)?(?:patients?\w*|appointments?|encounters?|medicalRecords?|prescriptions?|diagnos[ei]s|labResults?|visits?|charts?|records)\b`,
  String.raw`\b\w+_profiles?\b[\s\S]{0,400}?\b${PERSON_FIELD}\b|\b${PERSON_FIELD}\b[\s\S]{0,400}?\b\w+_profiles?\b`,
  String.raw`\b(?:SELECT|RETURNING)\b[^;]{0,300}?\b${PERSON_FIELD}\b`,
].join('|'));
const USE_RE = /(?<![\w$])(\w+)\.(use|all)\s*\(/g;

// ── round 22 (rulings 1 and 3): deny-by-default judgements from what a handler DOES, never from path words ──────────
// A handler issues a session or token: it signs a JWT, sets a session or a cookie, logs a user in.
const ISSUE_RE = /\bjwt\s*\.\s*sign\s*\(|(?<![\w$.])sign\s*\(|\bnew\s+SignJWT\b|\breq\s*\.\s*session(?:\s*\.\s*[\w$]+)*\s*=(?!=)|\.\s*session\s*\.\s*regenerate\s*\(|\breq\s*\.\s*(?:login|logIn)\s*\(|\bcreateSession\w*\s*\(|(?<![\w$.])setCookie\s*\(|\bsetSignedCookie\s*\(|\bres\s*\.\s*cookie\s*\(|\bcookies\s*\.\s*set\s*\(/g;
// A handler verifies a credential: a password-hash compare, a constant-time compare, a token / OTP / WebAuthn verify, an
// OAuth authorization-code exchange. These are library calls; a project's own helper counts through its resolved body.
const VERIFY_CRED_RE = /(?:\b(?:bcrypt|bcryptjs|argon2|scrypt\w*|pbkdf2\w*)|\brequire\s*\(\s*['"](?:bcrypt|bcryptjs|argon2|@node-rs\/(?:bcrypt|argon2))['"]\s*\))\s*\.\s*(?:compare|compareSync|verify)\s*\(|\btimingSafeEqual\s*\(|\bjwt\s*\.\s*verify\s*\(|\bjwtVerify\s*\(|\.\s*verifyIdToken\s*\(|\b(?:authenticator|totp|hotp)\s*\.\s*(?:verify|check)\s*\(|\bspeakeasy\s*\.\s*totp\s*\.\s*verify\w*\s*\(|\bverify(?:Authentication|Registration)Response\s*\(|\.\s*getToken\s*\(|\bvalidateAuthorizationCode\s*\(|\bauthorizationCodeGrant\s*\(|\bexchangeCode\w*\s*\(|['"`]authorization_code['"`]|\bpassport\s*\.\s*authenticate\s*\(/g;
// ...and it refuses the caller when the check fails
const REJECT_RE = /\bstatus\s*\(\s*4\d\d|\bsendStatus\s*\(\s*4\d\d|\bwriteHead\s*\(\s*4\d\d|\bcode\s*\(\s*4\d\d|,\s*4\d\d\s*\)|\bthrow\b|\bctx\s*\.\s*throw\s*\(|\bctx\s*\.\s*status\s*=\s*4\d\d|\bnext\s*\(\s*(?:new\s+)?\w*(?:Error|err)\b/;
// A data-store write (SQL or a query builder / ORM call)
const WRITE_RE = /\b(?:insert\s+into|update\s+["`[]?\w+["`\]]?\s+set|delete\s+from|upsert\s+into|replace\s+into)\b|\.\s*(?:insert\w*|update\w*|upsert|delete\w*|destroy|create\w*|save|remove|findOneAndUpdate|findByIdAndUpdate|bulkWrite)\s*\(/i;
// Round 22 (refinement): sign-up of a NEW account and logout of the caller's OWN session are public by design.
const HASH_PW_RE = /\b(?:bcrypt|bcryptjs|argon2|@node-rs\/(?:bcrypt|argon2))\s*\.\s*hash(?:Sync)?\s*\(|\brequire\s*\(\s*['"](?:bcrypt|bcryptjs|argon2)['"]\s*\)\s*\.\s*hash(?:Sync)?\s*\(|(?<![\w$])(?:crypto\s*\.\s*)?(?:scrypt|scryptSync|pbkdf2|pbkdf2Sync)\s*\(/;
const BODY_PASSWORD_RE = /(?:\b(?:req|request|ctx\.request)\s*\.\s*body|\bbody|\bpayload|\binput)\s*\??\.\s*password\b|\{[^{}]{0,200}\bpassword\b[^{}]{0,200}\}\s*=\s*(?:await\s+)?(?:req\s*\.\s*body|request\s*\.\s*body|ctx\s*\.\s*request\s*\.\s*body|readJson\s*\(|c\s*\.\s*req\s*\.\s*json\s*\(|body\b)/;
// an existing account named by the request: a path parameter, or an id field of the body
const REQUEST_ID_RE = /\b(?:req|request|ctx|c\.req)\s*\.\s*params\b|\bparams\s*\.\s*[\w$]+|\bc\s*\.\s*req\s*\.\s*param\s*\(|(?:\b(?:req|request)\s*\.\s*body|\bbody|\bpayload|\binput)\s*\??\.\s*(?:id|userId|user_id|uid|accountId|account_id|staffId|staff_id)\b/;
// a privilege set from the body (body.role, a destructured { role } / { isAdmin } from the body)
const BODY_PRIV_RE = /(?:\b(?:req|request|ctx\.request)\s*\.\s*body|\bbody|\bpayload|\binput)\s*\??\.\s*(?:role|roles|isAdmin|is_admin|admin|permissions|scopes|isStaff|superuser)\b|\{[^{}]{0,200}\b(?:role|roles|isAdmin|is_admin|admin|permissions|scopes|superuser)\b[^{}]{0,200}\}\s*=\s*(?:await\s+)?(?:req\s*\.\s*body|request\s*\.\s*body|ctx\s*\.\s*request\s*\.\s*body|readJson\s*\(|c\s*\.\s*req\s*\.\s*json\s*\(|body\b)/;
const UPDATE_WRITE_RE = /\bupdate\s+["`[]?\w+["`\]]?\s+set\b|\.\s*(?:update\w*|upsert|findOneAndUpdate|findByIdAndUpdate|save)\s*\(/i;
const INSERT_WRITE_RE = /\binsert\s+into\b|\.\s*(?:insert\w*|create\w*)\s*\(/i;
// ending a session: destroy it, log out, clear or expire the cookie, revoke the presented token
const END_SESSION_RE = /\.\s*session\s*\.\s*destroy\s*\(|\breq\s*\.\s*session\s*=\s*null\b|\breq\s*\.\s*(?:logout|logOut)\s*\(|\bclearCookie\s*\(|\bdeleteCookie\s*\(|\bcookies\s*\.\s*delete\s*\(|Max-Age=0\b|\bmaxAge\s*:\s*0\b|\bexpires\s*:\s*new\s+Date\s*\(\s*0\s*\)|\bdelete\s+from\s+["`[]?\w*(?:session|token)\w*["`\]]?/i;
// the caller's own credential: its cookie, bearer header or session
const CALLER_CRED_RE = /\bcookies\b|\bheaders\s*\??\.\s*(?:cookie|authorization)\b|\bheaders\s*\[\s*['"](?:cookie|authorization)['"]\s*\]|\bgetCookie\s*\(|\breq\s*\.\s*session\b|\.\s*header\s*\(\s*['"](?:cookie|authorization)['"]/i;
const SESSION_TABLE = /session|token/i;
// Round 23 (ruling 2): the whole request body written to the store (spread, Object.assign, passed as the row, or as a
// query parameter for `INSERT ... SET ?`): the caller chooses every field, a role or admin flag included
const BODY_SRC = String.raw`(?:(?:req|request)\s*\.\s*body|ctx\s*\.\s*request\s*\.\s*body|(?:await\s+)?c\s*\.\s*req\s*\.\s*json\s*\(\s*\))`;
const NOT_MEMBER = String.raw`(?!\s*(?:\.|\[|\?\.|\)\s*\.))`;
const wholeBodyRe = (src) => new RegExp([
  String.raw`\.\.\.\s*\(?\s*(?:await\s+)?${src}${NOT_MEMBER}`,
  String.raw`\bObject\s*\.\s*assign\s*\([^;]{0,200}?${src}${NOT_MEMBER}`,
  String.raw`\.\s*(?:insert\w*|create\w*|save|update\w*|upsert|build|bulkCreate|set|values|merge)\s*\(\s*(?:await\s+)?${src}\s*[,)]`,
  String.raw`\bnew\s+[A-Z][\w$]*\s*\(\s*${src}\s*[,)]`,
  String.raw`\[\s*${src}\s*[\],]`,
  // round 24 (ruling 3): prisma `data: req.body`, mongo `$set: req.body`, and the update document passed as the second
  // argument (mongoose findByIdAndUpdate(id, req.body), updateOne(filter, req.body), sequelize-style update(filter, body))
  String.raw`(?:\bdata|\$set|\$setOnInsert)\s*:\s*(?:await\s+)?${src}\s*[,}]`,
  String.raw`\.\s*(?:findByIdAndUpdate|findOneAndUpdate|findOneAndReplace|updateOne|updateMany|replaceOne|update|upsert)\s*\(\s*(?:[^;()]|\([^;()]*\))*?,\s*(?:await\s+)?${src}\s*[,)]`,
].join('|'));
const WHOLE_BODY_RE = wholeBodyRe(BODY_SRC);
/** Round 23 (ruling 2): how a handler writes the whole request body into the store, or null. */
/** Round 25 (ruling 3): does the app recognise callers by a cookie session, with what SameSite, and does it check CSRF tokens? */
export function csrfContext(texts) {
  const rank = { none: 3, unset: 2, lax: 1, strict: 0 };
  let session = null, protectedBy = null, parser = null, credCookie = false;
  const LIB = /(?:csurf|csrf-csrf|csrf-sync|tiny-csrf|lusca|@dr\.pogodin\/csurf|csrf)/.source;
  const PROT = new RegExp(String.raw`require\s*\(\s*['"]${LIB}['"]\s*\)|from\s+['"]${LIB}['"]|\bcsrfToken\s*\(|['"]x-(?:csrf|xsrf)-token['"]|\b(?:req|request)\s*\.\s*body\s*\.\s*_csrf\b|\bdoubleCsrf\s*\(|\bcsrfSync\s*\(`, 'i');
  for (const [rel, t] of texts) {
    if (t.length > 400_000) continue;
    if (!protectedBy && PROT.test(t)) protectedBy = rel;
    const sites = [];
    if (/require\s*\(\s*['"](?:express-session|cookie-session)['"]|from\s+['"](?:express-session|cookie-session)['"]/.test(t)) for (const m of t.matchAll(/(?<![\w$.])(?:session|expressSession|cookieSession)\s*\(\s*\{/g)) sites.push(m.index);
    for (const m of t.matchAll(/\bres\s*\.\s*cookie\s*\(\s*['"`][\w.-]*(?:session|sid|token|auth|jwt)[\w.-]*['"`]/gi)) sites.push(m.index);
    // round 27 (ruling 4): cookie-parser with a gate that reads a credential cookie is a cookie session too
    if (!parser && /require\s*\(\s*['"]cookie-parser['"]|from\s+['"]cookie-parser['"]/.test(t)) {
      const pm = /(?<![\w$.])cookieParser\s*\(|require\s*\(\s*['"]cookie-parser['"]\s*\)\s*\(/.exec(t);
      if (pm) parser = `${rel}:${t.slice(0, pm.index).split('\n').length}`;
    }
    if (!credCookie && /\b(?:req|request)\s*\.\s*(?:signedCookies\b|cookies\s*(?:\.\s*|\[\s*['"`])[\w-]*(?:session|sid|token|auth|jwt|login|user))/i.test(t)) credCookie = true;
    for (const at of sites) {
      const win = t.slice(at, at + 600);
      const ss = win.match(/\bsameSite\s*:\s*(?:(['"`])(\w+)\1|(true|false)\b)/i);
      let v = ss ? (ss[3] === 'true' ? 'strict' : ss[3] === 'false' ? 'unset' : ss[2].toLowerCase()) : 'unset';
      if (rank[v] == null) v = 'unset';
      const line = t.slice(0, at).split('\n').length;
      if (!session || rank[v] > rank[session.sameSite]) session = { sameSite: v, where: `${rel}:${line}` };
    }
  }
  if (!session && parser && credCookie) session = { sameSite: 'unset', where: parser };
  return session ? { session: true, sameSite: session.sameSite, where: session.where, protected: !!protectedBy } : null;
}

export function massAssignment(text) {
  let t = String(text || '');
  if (!WRITE_RE.test(t)) return null;
  // round 24: hashing the body (a webhook HMAC check: createHmac(...).update(req.body)) writes nothing to a store
  if (/\bcreate(?:Hash|Hmac|Sign|Verify|Cipheriv|Decipheriv)\s*\(/.test(t)) {
    t = t.replace(/\bcreate(?:Hash|Hmac|Sign|Verify|Cipheriv|Decipheriv)\s*\((?:[^()]|\([^()]*\))*\)\s*\.\s*update\s*\(/g, s => s.replace(/update\s*\($/, 'digestOf('));
    for (const v of [...t.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:[\w$]+\s*\.\s*)?create(?:Hash|Hmac|Sign|Verify|Cipheriv|Decipheriv)\s*\(/g)].map(x => x[1])) {
      t = t.replace(new RegExp(String.raw`(?<![\w$.])${v.replace(/\$/g, '\\$')}\s*\.\s*update\s*\(`, 'g'), `${v}.digestOf(`);
    }
  }
  const m = t.match(WHOLE_BODY_RE);
  if (m) return m[0].replace(/\s+/g, ' ').slice(0, 60);
  // an alias of the whole body: const data = req.body; insert(data). Round 24 (ruling 3): the rest of the body after
  // a few fields are taken out (`const { id, ...rest } = req.body`) still carries every other field the caller sent
  const aliases = [
    ...[...t.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${BODY_SRC}\s*(?:;|\n|$)`, 'g'))].map(a => [a[1], a[0], a.index + a[0].length]),
    ...[...t.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s*\{[^{}]*?\.\.\.\s*([A-Za-z_$][\w$]*)\s*\}\s*=\s*(?:await\s+)?${BODY_SRC}${NOT_MEMBER}`, 'g'))].map(a => [a[1], a[0], a.index + a[0].length]),
  ];
  for (const [name, decl, after] of aliases) {
    const hit = t.slice(after).match(wholeBodyRe(String.raw`\b${name.replace(/\$/g, '\\$')}\b`));
    if (hit) return `${decl.trim().replace(/;$/, '')}; ${hit[0].replace(/\s+/g, ' ').slice(0, 50)}`;
  }
  return null;
}
// Round 23 (ruling 2): a value the caller chose in the request (query, path parameters, body)
const REQUEST_INPUT_RE = /\b(?:req|request|ctx)\s*\.\s*(?:query|params|body)\b|\bctx\s*\.\s*request\s*\.\s*(?:query|body)\b|\bc\s*\.\s*req\s*\.\s*(?:query|param|json)\s*\(|\bsearchParams\b/;
// Reading credentials is never public, whatever the table is called
const CRED_COL = /\b(?:password\w*|passwd\w*|pass_hash|pwd\w*|api_?key\w*|secret\w*|totp_\w*|mfa_\w*|otp_secret\w*|reset_token\w*|refresh_token\w*|session_token\w*|access_token\w*|private_key\w*)\b/i;
const NOT_MODEL = new Set(['Object', 'Array', 'Promise', 'Math', 'JSON', 'Date', 'Number', 'String', 'Boolean', 'Reflect', 'Intl', 'Buffer', 'Map', 'Set', 'WeakMap', 'URL', 'Symbol', 'RegExp', 'Error', 'BigInt', 'Atomics', 'Proxy', 'React', 'Vue']);
const SQL_VERB = /^\s*(?:select|with|insert|update|delete|merge|replace|upsert)\b|\b(?:select|insert|delete)\b[\s\S]{0,400}?\b(?:from|into)\b|\bupdate\s+["`[]?\w+["`\]]?\s+set\b/i;
const SQL_TABLE = /\b(?:from|join|into|update)\s+(?:only\s+)?["`[]?((?:\w+\s*\.\s*)?\w+)["`\]]?/gi;
const BUILDER_TABLE = [
  /(?<![\w$])(?:knex|db|database|trx|tx|qb|sql|conn|connection|client|pool|supabase|this\s*\.\s*(?:knex|db))\s*(?:\.\s*(?:table|from|into|collection|model|selectFrom|insertInto|deleteFrom|updateTable))?\s*\(\s*['"`]((?:\w+\.)?\w+)['"`]/g,
  /(?<!\b(?:Buffer|Array|Object|Promise|Uint8Array|Set|Map|Int8Array|Float32Array))\.\s*(?:from|table|into|collection|selectFrom|insertInto|deleteFrom|updateTable|model)\s*\(\s*['"`]((?:\w+\.)?\w+)['"`]/g,
  /\b(?:prisma|db|ctx\s*\.\s*prisma|ctx\s*\.\s*db|this\s*\.\s*prisma)\s*\.\s*([a-z]\w*)\s*\.\s*(?:find\w*|create\w*|update\w*|delete\w*|upsert|count|aggregate|groupBy)\s*\(/g,
  /\bgetRepository\s*\(\s*([A-Z]\w*)/g,
];
const MODEL_CALL = /(?<![\w$.])([A-Z][A-Za-z0-9_]*)\s*\.\s*(?:find|findOne|findAll|findById|findByPk|findMany|findFirst|findUnique|aggregate|countDocuments|count|where|select|query|scan|get)\s*\(/g;
const UNNAMED_QUERY = /\.\s*(?:query|execute|raw|unsafe|prepare|exec|queryRaw|\$queryRaw|\$queryRawUnsafe|runSql)\s*\(\s*(?!['"`])([^\s,)]{1,60})/g;
const REPO_CALL = /(?<![\w$.])([A-Za-z_$][\w$]*(?:[Rr]epo(?:sitory)?|[Mm]odel|[Cc]ollection|[Dd]ao|[Ss]tore))\s*\.\s*(?:find\w*|get\w*|list\w*|select\w*|query\w*|aggregate|count\w*|all|scan)\s*\(/g;
const STR_LIT_RE = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;
const tableName = (t) => String(t).replace(/\s+/g, '').split('.').pop().replace(/["`[\]]/g, '').toLowerCase();

/**
 * Round 22 (ruling 3): what data a handler's text (its body plus the helpers it calls) reads.
 * { touches, tables: [names], unnamed: [why], credCols: [columns] }. A literal query with no table (SELECT 1) reads none.
 */
export function dataReads(text, constOf = () => null) {
  const t = String(text || '');
  const tables = new Set(); const unnamed = []; const credCols = new Set();
  const sqlOf = (s) => {
    if (!SQL_VERB.test(s)) return;
    for (const m of s.matchAll(SQL_TABLE)) { const n = tableName(m[1]); if (n && !/^(?:select|set|values|where|lateral|unnest|generate_series|dual|json_\w+|jsonb_\w+)$/.test(n)) tables.add(n); }
    for (const m of s.matchAll(/\b(?:select|returning)\b([\s\S]{0,600}?)(?:\bfrom\b|$)/gi)) for (const c of m[1].matchAll(new RegExp(CRED_COL.source, 'gi'))) credCols.add(c[0].toLowerCase());
  };
  for (const m of t.matchAll(STR_LIT_RE)) sqlOf(m[0].slice(1, -1));
  for (const re of BUILDER_TABLE) for (const m of t.matchAll(re)) tables.add(tableName(m[1]));
  for (const m of t.matchAll(/\.\s*select\s*\(\s*['"`]([^'"`]{0,200})['"`]/g)) for (const c of m[1].matchAll(new RegExp(CRED_COL.source, 'gi'))) credCols.add(c[0].toLowerCase());
  for (const m of t.matchAll(MODEL_CALL)) if (!NOT_MODEL.has(m[1])) tables.add(tableName(m[1]));
  for (const m of t.matchAll(UNNAMED_QUERY)) {
    const arg = m[1].replace(/[;{}].*$/, '');
    const lit = /^[A-Za-z_$][\w$]*$/.test(arg) ? constOf(arg) : null;
    if (lit != null) { sqlOf(lit); continue; }
    unnamed.push(`a query whose text (${arg.slice(0, 30)}) is not a literal the scanner can read`);
  }
  for (const m of t.matchAll(REPO_CALL)) unnamed.push(`${m[0].replace(/\s+/g, '').slice(0, 40)}...) reads a store whose table the scanner cannot name`);
  return { touches: tables.size > 0 || unnamed.length > 0, tables: [...tables].sort(), unnamed, credCols: [...credCols].sort() };
}

/** Round 22 (ruling 3): a table is public data only when the scan root's checked-in allow-list names it. */
export function onPublicList(table, list) {
  if (!list || !list.size) return false;
  const t = String(table).toLowerCase();
  return list.has(t) || list.has(t + 's') || (t.endsWith('s') && list.has(t.slice(0, -1)));
}

/**
 * Round 22 (ruling 3): code loaded by a name chosen at run time is an unresolved mount: require(<expression>),
 * import(<non-literal>), require.context(...) and import.meta.glob(...). What it registers is not assessed.
 */
export function dynamicLoads(code, flat, mask) {
  const out = [];
  const literal = (s) => /^\s*(?:'[^'\\\n]*'|"[^"\\\n]*"|`[^`$\\]*`)\s*$/.test(s);
  for (const m of flat.matchAll(/(?<![\w$.])(require|import)\s*\(/g)) {
    if (mask[m.index]) continue;
    const open = m.index + m[0].length - 1; const close = matching(flat, open); if (close < 0) continue;
    const arg = code.slice(open + 1, close);
    if (!arg.trim() || literal(arg.split(',')[0])) continue;
    out.push({ pos: m.index, why: `${m[1]}(${arg.trim().replace(/\s+/g, ' ').slice(0, 50)}) loads code chosen at run time: the routes or handlers it registers are not assessed (an unresolved mount)` });
  }
  for (const m of flat.matchAll(/\b(require\s*\.\s*context|import\s*\.\s*meta\s*\.\s*glob(?:Eager)?)\s*\(/g)) {
    if (mask[m.index]) continue;
    out.push({ pos: m.index, why: `${m[1].replace(/\s+/g, '')}(...) loads every file a pattern matches: the routes or handlers they register are not assessed (an unresolved mount)` });
  }
  return out;
}

// ── Round 23 (ruling 1): a credential check counts only when its result decides the flow ───────────────────────────
// A failed compare / verify / OTP check must lead to a refusal (a 4xx, a throw, next(err)) BEFORE the session or token
// is issued, on every path to the issue. Verifiers whose failure throws (or that refuse the caller themselves) need no
// check of their result, unless a try around them swallows the error.
const THROWING_VERIFY = /^(?:jwt\s*\.\s*verify|jwtVerify|\.?\s*verifyIdToken|\.?\s*getToken|validateAuthorizationCode|authorizationCodeGrant|exchangeCode\w*|passport\s*\.\s*authenticate)/;
const EXITS_RE = /\breturn\b|\bthrow\b/;
const isWordCh = (c) => !!c && /[\w$]/.test(c);
function wordBefore(flat, i) {
  let j = i - 1; while (j >= 0 && /\s/.test(flat[j])) j--;
  let k = j; while (k >= 0 && isWordCh(flat[k])) k--;
  return { word: flat.slice(k + 1, j + 1), ch: flat[j], at: j, start: k + 1 };
}
/** The open brackets around a position (innermost last). */
function openersAt(flat, pos) {
  const st = [];
  for (let i = 0; i < pos && i < flat.length; i++) { const c = flat[i]; if (c === '(' || c === '[' || c === '{') st.push(i); else if ((c === ')' || c === ']' || c === '}') && st.length) st.pop(); }
  return st;
}
function openOf(flat, close) {
  const c = flat[close], o = c === ')' ? '(' : c === ']' ? '[' : '{'; let d = 0;
  for (let i = close; i >= 0; i--) { if (flat[i] === c) d++; else if (flat[i] === o) { d--; if (d === 0) return i; } }
  return -1;
}
/** A `{` that opens a block (not an object literal): after `)`, `=>`, try/else/finally/do, or a statement boundary. */
function isBlockBrace(flat, o) {
  const wb = wordBefore(flat, o);
  if (/^(?:try|else|finally|do)$/.test(wb.word)) return true;
  if (wb.word) return false;
  return wb.ch === undefined || wb.ch === ')' || wb.ch === ';' || wb.ch === '{' || wb.ch === '}' || (wb.ch === '>' && flat[wb.at - 1] === '=');
}
const CONT_END = '=+-*/&|?:,(<>%^~!{[';
/** The statement holding `p`: { start, cond } where cond is the `(` of an if/while condition holding p, if any. */
function exprContext(flat, p) {
  const st = openersAt(flat, p);
  let lo = 0;
  for (let k = st.length - 1; k >= 0; k--) {
    const o = st[k], c = flat[o];
    if (c === '(') {
      const w = wordBefore(flat, o).word;
      if (w === 'if' || w === 'while') return { start: o + 1, cond: o };
      if (/^(?:for|switch|catch|function)$/.test(w)) { lo = o + 1; break; }
      continue;
    }
    if (c === '{' && isBlockBrace(flat, o)) { lo = o + 1; break; }
  }
  let start = lo, d = 0;
  for (let i = lo; i < p; i++) {
    const c = flat[i];
    if (c === '(' || c === '[' || c === '{') d++;
    else if (c === ')' || c === ']' || c === '}') { d--; if (d === 0 && c === '}') start = i + 1; if (d < 0) d = 0; }
    else if (d === 0 && c === ';') start = i + 1;
    else if (d === 0 && c === '\n') {
      let j = i - 1; while (j >= lo && /[ \t\r]/.test(flat[j])) j--;
      let k = i + 1; while (k < p && /\s/.test(flat[k])) k++;
      if (j >= lo && !CONT_END.includes(flat[j]) && !'.?:+-,)]&|'.includes(flat[k] || '')) start = i + 1;
    }
  }
  while (start < p && /\s/.test(flat[start])) start++;
  return { start, cond: null };
}
/** Extent of `if (<cond>) THEN [else ELSE]` from the condition's `(`. */
function ifExtent(flat, condOpen) {
  const cc = matching(flat, condOpen); if (cc < 0) return null;
  const branch = (from) => {
    let i = from; while (i < flat.length && /\s/.test(flat[i])) i++;
    if (flat[i] === '{') { const e = matching(flat, i); return { s: i, e: e < 0 ? flat.length : e + 1 }; }
    const e = statementEnd(flat, i); return { s: i, e: Math.min(flat.length, e + (flat[e] === ';' ? 1 : 0)) };
  };
  const T = branch(cc + 1);
  let E = null, i = T.e;
  while (i < flat.length && /\s/.test(flat[i])) i++;
  if (flat.startsWith('else', i) && !isWordCh(flat[i + 4])) {
    let j = i + 4; while (j < flat.length && /\s/.test(flat[j])) j++;
    if (flat.startsWith('if', j) && !isWordCh(flat[j + 2])) { const o = flat.indexOf('(', j); const sub = o > 0 ? ifExtent(flat, o) : null; E = { s: j, e: sub ? sub.end : flat.length }; }
    else E = branch(i + 4);
  }
  return { cc, T, E, end: E ? E.e : T.e };
}
/**
 * Round 23 (ruling 1): does the check at `pos` decide every path to `target`? Every block around it that does not hold
 * the target must be a try whose catch refuses the caller; a check nested under another if without braces does not.
 */
function dominates(body, flat, pos, target, isStatement = false) {
  if (isStatement) {
    const wb = wordBefore(flat, pos);
    if (wb.word === 'else') return false;
    if (!wb.word && wb.ch === ')') { const o = openOf(flat, wb.at); if (o >= 0 && /^(?:if|while|for)$/.test(wordBefore(flat, o).word)) return false; }
  }
  const st = openersAt(flat, pos).filter(o => flat[o] === '{');
  for (let k = st.length - 1; k >= 0; k--) {
    const o = st[k], m = matching(flat, o), close = m < 0 ? flat.length : m;
    if (target > o && target < close) return true;
    if (wordBefore(flat, o).word === 'try') {
      const cb = catchBlock(flat, close);
      if (cb && REJECT_RE.test(body.slice(cb.s, cb.e)) && EXITS_RE.test(flat.slice(cb.s, cb.e))) continue;
    }
    return false;
  }
  return true;
}
function catchBlock(flat, tryClose) {
  let i = tryClose + 1; while (i < flat.length && /\s/.test(flat[i])) i++;
  if (!flat.startsWith('catch', i)) return null;
  const o = flat.indexOf('{', i); if (o < 0) return null;
  const e = matching(flat, o); return { s: o, e: e < 0 ? flat.length : e + 1 };
}
const within = (t, seg) => !!seg && t >= seg.s && t < seg.e;
/** An if whose condition holds the check: a failed check must refuse before the target, on that branch. */
function ifGates(body, flat, condOpen, target) {
  const x = ifExtent(flat, condOpen); if (!x) return false;
  const ifStart = wordBefore(flat, condOpen).start;
  if (target < ifStart || (target > condOpen && target < x.cc)) return false;
  const rej = (seg) => !!seg && REJECT_RE.test(body.slice(seg.s, seg.e));
  const exits = (seg) => !!seg && EXITS_RE.test(flat.slice(seg.s, seg.e));
  let ok = false;
  if (within(target, x.T)) ok = rej(x.E) || REJECT_RE.test(body.slice(x.end));
  else if (within(target, x.E)) ok = rej(x.T);
  else if (target >= x.end) ok = (rej(x.T) && exits(x.T)) || (rej(x.E) && exits(x.E));
  return ok && dominates(body, flat, ifStart, target, true);
}
/** `<check> ? A : B`: the target in one arm and a refusal in the other. */
function ternaryGates(body, flat, refEnd, refPos, target) {
  let i = refEnd; while (i < flat.length && /[\s)]/.test(flat[i])) i++;
  if (flat[i] !== '?' || flat[i + 1] === '.' || flat[i + 1] === '?') return false;
  let d = 0, q = 0, j = i + 1;
  for (; j < flat.length; j++) {
    const c = flat[j];
    if (c === '(' || c === '[' || c === '{') d++;
    else if (c === ')' || c === ']' || c === '}') { if (d === 0) return false; d--; }
    else if (d === 0 && c === '?' && flat[j + 1] !== '.' && flat[j + 1] !== '?' && flat[j - 1] !== '?') q++;
    else if (d === 0 && c === ':') { if (q === 0) break; q--; }
    else if (d === 0 && c === ';') return false;
  }
  if (j >= flat.length) return false;
  const A = { s: i + 1, e: j }, B = { s: j + 1, e: statementEnd(flat, j + 1) };
  const ok = (within(target, A) && REJECT_RE.test(body.slice(B.s, B.e))) || (within(target, B) && REJECT_RE.test(body.slice(A.s, A.e)));
  return ok && dominates(body, flat, refPos, target);
}
/** The names a statement assigns its value to: `const ok = ...`, `ok = ...`, `const { verified } = ...`. */
function assignedNames(stmt) {
  const d = stmt.match(/^\s*(?:const|let|var)\s*\{([^{}]*)\}\s*=(?![=>])/);
  if (d) return d[1].split(',').map(x => x.split(':').pop().split('=')[0].trim()).filter(x => /^[A-Za-z_$][\w$]*$/.test(x));
  const m = stmt.match(/^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=(?![=>])/);
  return m ? [m[1]] : [];
}
/** A boolean-style check at [pos, end): its value (directly, or through the names it is stored in) must gate. */
function boolGates(body, flat, pos, end, target) {
  if (target <= pos) return false;
  const ctx = exprContext(flat, pos);
  if (ctx.cond != null) return ifGates(body, flat, ctx.cond, target);
  if (end > pos && ternaryGates(body, flat, end, pos, target)) return true;
  const seen = new Set(); let frontier = [{ names: assignedNames(flat.slice(ctx.start, pos)), from: statementEnd(flat, pos) }];
  for (let depth = 0; depth < 3 && frontier.length; depth++) {
    const next = [];
    for (const { names, from } of frontier) for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      const re = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
      re.lastIndex = from;
      for (let m; (m = re.exec(flat));) {
        const p = m.index;
        if (p >= flat.length) break;
        if (/^\s*=(?![=>])/.test(flat.slice(p + name.length, p + name.length + 4))) continue;   // reassigned, not read
        const c2 = exprContext(flat, p);
        if (c2.cond != null) { if (ifGates(body, flat, c2.cond, target)) return true; continue; }
        if (ternaryGates(body, flat, p + name.length, p, target)) return true;
        const alias = assignedNames(flat.slice(c2.start, p));                                    // const allowed = ok && ...
        if (alias.length && alias[0] !== name) next.push({ names: alias, from: statementEnd(flat, p) });
      }
    }
    frontier = next;
  }
  return false;
}
/** A verifier whose failure throws: gating unless a try around it swallows the error before the target. */
function throwGates(body, flat, pos, target) {
  if (target <= pos) return false;
  const st = openersAt(flat, pos).filter(o => flat[o] === '{');
  for (let k = st.length - 1; k >= 0; k--) {
    const o = st[k];
    if (wordBefore(flat, o).word !== 'try') continue;
    const m = matching(flat, o), close = m < 0 ? flat.length : m;
    const cb = catchBlock(flat, close);
    if (!cb) continue;                                                                           // try/finally: it propagates
    if (REJECT_RE.test(body.slice(cb.s, cb.e)) && EXITS_RE.test(flat.slice(cb.s, cb.e))) return true;
    return target > o && target < close;                                                         // swallowed: only a target inside the try is guarded
  }
  return true;
}
/** Round 23 (ruling 2): every `DELETE FROM <session table>` is keyed by the caller's own credential (directly or by a
 *  name declared from it). */
function sessionDeletesKeyedByCaller(text) {
  const { flat } = prepare(text);
  for (const m of text.matchAll(/\bdelete\s+from\s+["`[]?\w*(?:session|token)\w*/gi)) {
    // the whole statement holding the SQL: db.prepare('DELETE ...').run(token) keys it in a later call
    const start = exprContext(flat, m.index).start, end = statementEnd(flat, start);
    if (CALLER_CRED_RE.test(text.slice(start, end))) continue;
    const names = [...flat.slice(start, end).matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)/g)].map(x => x[1]).filter(x => !/^_+$/.test(x));
    const fromCaller = names.some(nm => new RegExp(String.raw`\b(?:const|let|var)\s+${nm.replace(/\$/g, '\\$')}\s*=[^;\n]*(?:${CALLER_CRED_RE.source})`, 'i').test(text));
    if (!fromCaller) return false;
  }
  return true;
}

/** Round 23: does any check written in `body` itself gate the position `target`? */
function credentialGates(body, target) {
  const flat = prepare(body).flat;
  for (const vm of body.matchAll(VERIFY_CRED_RE)) {
    const open = vm[0].endsWith('(') ? vm.index + vm[0].length - 1 : -1;
    const close = open >= 0 ? matching(flat, open) : -1;
    const end = close >= 0 ? close + 1 : vm.index + vm[0].length;
    if (unawaitedVerify(flat, vm, open, close)) continue;                                        // round 24: a Promise decides nothing
    if (THROWING_VERIFY.test(vm[0]) ? throwGates(body, flat, vm.index, target) : boolGates(body, flat, vm.index, end, target)) return true;
  }
  return false;
}
// ── Round 24 follow-up (V11): an authorization / role check counts only when its failing branch refuses ─────────────
// A role, admin, permission or scope of the caller tested in a comparison, an includes(), a negation or an if; or a
// hasRole()/isAdmin()-style call. The protected action is the first data-store call (or next()) after the check.
// round 25 (ruling 1): role helpers by name too (checkRole, canAccess, isOwner ...): each counts only when awaited
// (when it is async), its result decides, and the refusal is not on the matching branch
const ROLE_CALL = String.raw`(?:hasRole|hasAnyRole|hasPermission|hasScope|isAdmin|checkRoles?|checkPermissions?|checkAccess|canAccess|isAuthorized|isOwner|(?:is|has|check|can|ensure|assert)[A-Z]\w*?(?:Role|Roles|Admin|Permission|Permissions|Scope|Access|Owner|Privilege|Staff))`;
const ROLE_EXPR = new RegExp(String.raw`\b(?:req|request|ctx\s*\.\s*state|res\s*\.\s*locals)\s*\.\s*(?:user|principal|auth|account|session\s*\.\s*user)\s*\??\.\s*(?:role|roles|isAdmin|is_admin|admin|permissions|scopes?|groups|isStaff|superuser)\b|(?<![\w$])${ROLE_CALL}\s*\(`, 'g');
const PRIVILEGED_ROLE = /^\s*===?\s*(['"`])(?:admin|administrator|superuser|super_?admin|root|owner|manager|staff)\1\s*$/i;
const PROTECTED_ACTION = /\.\s*(?:query|all|run|exec|execute|find\w*|insert\w*|update\w*|delete\w*|destroy|remove|save|create\w*|upsert|bulkWrite|aggregate)\s*\(|(?<![\w$.])next\s*\(\s*\)/g;
/**
 * The role checks written in `body` and whether each refuses before the protected action after it:
 * { checks, refusing, first } (first: the first check that does not refuse, as text), or null when there is none.
 */
export function roleChecks(body0, resolve = null) {
  const body = String(body0 || '');
  if (body.length > 200_000) return null;
  ROLE_EXPR.lastIndex = 0;
  const any = ROLE_EXPR.test(body); ROLE_EXPR.lastIndex = 0;
  if (!any) return null;
  const { flat } = prepare(body);
  let checks = 0, refusing = 0, first = null;
  const problems = [];
  for (const m of flat.matchAll(ROLE_EXPR)) {
    const pos = m.index;
    let end = pos + m[0].length;
    const isCall = m[0].endsWith('(');
    let callOpen = -1, callClose = -1;
    if (isCall) { callOpen = end - 1; const c = matching(flat, end - 1); callClose = c; end = c < 0 ? end : c + 1; }
    const after = flat.slice(end, end + 60), before = flat.slice(Math.max(0, pos - 3), pos);
    const cmp = after.match(/^\s*(?:!==?|===?)\s*(?:(['"`])[^'"`]*\1|[\w$.]+)/) || after.match(/^\s*\??\.\s*(?:includes|indexOf|some|has|every)\s*\(/);
    const cmpText = cmp ? body.slice(end, end + cmp[0].length) : '';
    if (cmp && cmp[0].endsWith('(')) { const c = matching(flat, end + cmp[0].length - 1); end = c < 0 ? end + cmp[0].length : c + 1; }
    else if (cmp) end += cmp[0].length;
    const ctx = exprContext(flat, pos);
    const isCheck = !!cmp || /!\s*\(?\s*$/.test(before) || isCall || ctx.cond != null;
    if (!isCheck) continue;
    PROTECTED_ACTION.lastIndex = end;
    const act = PROTECTED_ACTION.exec(flat);
    if (!act) continue;                                                                           // nothing protected after it
    checks++;
    const text = body.slice(pos, end).replace(/\s+/g, ' ').slice(0, 60);
    // round 25 (ruling 1): an async role helper called without await hands back a Promise (always truthy)
    if (isCall) {
      const name = m[0].replace(/\s*\($/, '');
      const d = resolve ? resolve(name) : null;
      const isAsync = !!(d && !d.pkg && (d.async || (d.body != null && promiseHelper(d))));
      if (isAsync && !awaitedAt(flat, pos, callOpen, callClose)) { problems.push({ kind: 'unawaited', text, name }); first ||= text; continue; }
      if (boolGates(body, flat, pos, end, act.index)) { refusing++; continue; }
      // a helper that refuses the caller itself (throws or answers 403) needs no check of its result
      if (d && d.body != null && REJECT_RE.test(d.body) && /\bthrow\b|\bstatus\s*\(\s*40[13]|\bsendStatus\s*\(\s*40[13]/.test(d.body)) { refusing++; continue; }
      const stmt = flat.slice(ctx.start, pos);
      if (ctx.cond == null && !assignedNames(stmt).length) problems.push({ kind: 'ignored', text, name });
      first ||= text;
      continue;
    }
    // round 25 (ruling 1): `if (req.user.role === 'admin') return 403` refuses the role it should let through
    if (cmp && PRIVILEGED_ROLE.test(cmpText) && ctx.cond != null) {
      const x = ifExtent(flat, ctx.cond);
      const condText = x ? flat.slice(ctx.cond + 1, x.cc) : '';
      if (x && !/&&|\|\|/.test(condText) && REJECT_RE.test(body.slice(x.T.s, x.T.e))) { problems.push({ kind: 'inverted', text }); first ||= text; continue; }
    }
    if (boolGates(body, flat, pos, end, act.index)) refusing++;
    else first ||= text;
  }
  return checks ? { checks, refusing, first, problems } : null;
}

// ── Round 26 (ruling 3): a role or permission taken from the request ─────────────────────────────────────────────────
const REQ_ROLE = /\b(?:req|request)\s*\.\s*(?:query|body|headers|cookies|params)\s*(?:\??\.\s*|\[\s*['"`])(?:x-)?(?:user-)?(?:role|roles|isAdmin|is_admin|admin|permissions?|scopes?|groups|isStaff|is_staff|superuser|accessLevel|access-level)(?![\w$-])|\b(?:req|request)\s*\.\s*(?:get|header)\s*\(\s*['"`](?:x-)?(?:user-)?(?:role|roles|admin|permissions?|scopes?|groups)['"`]\s*\)/gi;
/** The first test of a role / permission value read from the request (query, header, body, cookie), as text, or null. */
export function requestRoleTest(body0) {
  const body = String(body0 || '');
  if (body.length > 200_000 || !/\b(?:req|request)\s*\.\s*(?:query|body|headers|cookies|params|get|header)\b/.test(body)) return null;
  const { flat, code } = prepare(body);
  REQ_ROLE.lastIndex = 0;
  for (const m of code.matchAll(REQ_ROLE)) {                       // `code` (comments blanked), not `flat`: header names are strings
    if (flat[m.index] !== code[m.index]) continue;                 // the match starts inside a string
    const end = m.index + m[0].length;
    const after = code.slice(end, end + 40), before = flat.slice(Math.max(0, m.index - 3), m.index);
    const tested = /^\s*['"`]?\s*\]?\s*(?:!==?|===?|\?(?![.?])|&&|\|\||\??\.\s*(?:includes|indexOf|some|has|every)\s*\()/.test(after) || /!\s*\(?\s*$/.test(before) || exprContext(flat, m.index).cond != null;
    if (!tested) continue;
    const op = after.match(/^\s*['"`]?\s*\]?\s*(?:(?:!==?|===?)\s*(?:(['"`])[^'"`]*\1|[\w$.]+)|\??\.\s*(?:includes|indexOf|some|has|every)\s*\([^()]{0,30}\)?)?/);
    return code.slice(m.index, end + (op ? op[0].length : 0)).replace(/\s+/g, ' ').trim().slice(0, 60);
  }
  return null;
}

// ── Round 25 (ruling 1): authorization is deny-by-default ──────────────────────────────────────────────────────────
// A request value that names a record (an id) or a tenant, used in a data-store call, must be tied to the caller in
// that call (a where / filter term from req.user, req.session's user, res.locals.user, ctx.state.user, or a name taken
// from them) or checked against the caller by an ownership test that refuses first.
// round 30 (ruling 2): Hono's c.req.param('id') / c.req.query('q') (groups 5-7), and its verified caller
// c.get('jwtPayload') / c.var.user
const REQ_FIELD = /\b(?:req|request)\s*\.\s*(params|query|body)\s*(?:\??\.\s*([A-Za-z_$][\w$]*)|\[\s*(['"])([^'"]+)\3\s*\])|\b(?:c|ctx|context)\s*\.\s*req\s*\.\s*(param|query)\s*\(\s*(['"])([^'"]+)\6\s*\)/g;
const fieldSrc = (m) => m[1] || (m[5] === 'param' ? 'params' : m[5]);
const fieldName = (m) => m[2] || m[4] || m[7];
const PRINCIPAL_RE = /\b(?:req|request)\s*\.\s*(?:user|principal|auth|account|session\s*\.\s*(?:user|staff|account|uid|userId|staffId|accountId|clinicId|tenantId)\w*)\b|\bres\s*\.\s*locals\s*\.\s*(?:user|principal|auth|account)\b|\bctx\s*\.\s*state\s*\.\s*(?:user|auth)\b|\b(?:c|ctx|context)\s*\.\s*(?:get\s*\(\s*['"](?:jwtPayload|user|session|auth\w*|principal|account|claims)['"]\s*\)|var\s*\.\s*(?:jwtPayload|user|auth\w*|principal|account|claims))/;
const TENANT_FIELD = /^(?:clinic|tenant|org|organi[sz]ation|account|practice|company|workspace|team|hospital)(?:_?id|Id|ID)$/;
const ID_FIELD = /^(?:id|_id|uuid|guid|[A-Za-z][\w$]*?(?:_id|Id|ID|Uuid|_uuid))$/;
const DATA_CALL_RE = /\.\s*(?:get|all|first|run|each|iterate|query|execute|exec|find\w*|select\w*|where|update\w*|delete\w*|destroy|remove|upsert|count\w*|aggregate|insert\w*|create\w*|save)\s*\(/;
const escId = (s) => s.replace(/\$/g, '\\$');
/**
 * What a handler body does with record ids and tenant ids taken from the request: { tenant, idor } (each the first
 * unscoped use, as { text, call }) or null. `touchesData(name)`: does the helper called `name` read or write a store.
 */
export function recordAuthz(body0, touchesData = () => false) {
  const body = String(body0 || '');
  if (body.length > 100_000 || !/\b(?:req|request)\s*\.\s*(?:params|query|body)\b|\b(?:c|ctx|context)\s*\.\s*req\s*\.\s*(?:param|query)\s*\(/.test(body)) return null;
  const { flat } = prepare(body);
  const aliases = new Map();                       // local name -> { src, field }
  const principals = new Set();                    // local names taken from the caller
  for (const m of body.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*([^;\n]{0,200})/g)) {
    if (PRINCIPAL_RE.test(m[2])) { principals.add(m[1]); continue; }
    if (DATA_CALL_RE.test(m[2])) continue;
    REQ_FIELD.lastIndex = 0; const f = REQ_FIELD.exec(m[2]); REQ_FIELD.lastIndex = 0;
    if (f && fieldName(f)) aliases.set(m[1], { src: fieldSrc(f), field: fieldName(f), decl: m.index });
  }
  for (const m of body.matchAll(/\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*([^;\n]{0,120})/g)) {
    const fromReq = m[2].match(/^\s*(?:req|request)\s*\.\s*(params|query|body)\b\s*(?:[;\n]|$)/);
    const fromUser = PRINCIPAL_RE.test(m[2]);
    for (const part of m[1].split(',')) {
      const [k, v] = part.split(':').map(x => x.split('=')[0].trim());
      const local = v || k; if (!/^[A-Za-z_$][\w$]*$/.test(local || '')) continue;
      if (fromUser) principals.add(local); else if (fromReq) aliases.set(local, { src: fromReq[1], field: k, decl: m.index });
    }
  }
  const princRes = [...principals].map(n => new RegExp(String.raw`(?<![\w$.])${escId(n)}(?![\w$])`));
  const hasPrincipal = (seg) => PRINCIPAL_RE.test(seg) || princRes.some(re => re.test(seg));
  const uses = [];
  for (const m of body.matchAll(REQ_FIELD)) { const field = fieldName(m); if (field) uses.push({ pos: m.index, src: fieldSrc(m), field, text: m[0].replace(/\s+/g, '') }); }
  for (const [name, a] of aliases) for (const m of flat.matchAll(new RegExp(String.raw`(?<![\w$.])${escId(name)}(?![\w$:])`, 'g'))) if (m.index > a.decl + 4) uses.push({ pos: m.index, src: a.src, field: a.field, text: `${name} (req.${a.src}.${a.field})` });
  // an ownership test that refuses: if (<row field> !== req.user.x) return 403/404 (or a negated ===)
  const owners = [];
  for (const m of flat.matchAll(/\bif\s*\(/g)) {
    const open = m.index + m[0].length - 1; const close = matching(flat, open); if (close < 0 || close - open > 600) continue;
    const cond = body.slice(open + 1, close);
    if (!hasPrincipal(cond) || !/[!=]==?/.test(cond)) continue;
    const x = ifExtent(flat, open); if (!x) continue;
    const then = body.slice(x.T.s, x.T.e);
    if (REJECT_RE.test(then) && EXITS_RE.test(flat.slice(x.T.s, x.T.e))) owners.push(m.index);
  }
  const out = { tenant: null, idor: null };
  for (const u of uses.sort((a, b) => a.pos - b.pos)) {
    const tenant = TENANT_FIELD.test(u.field);
    if (!tenant && !ID_FIELD.test(u.field) && u.src !== 'params') continue;
    const ctx = exprContext(flat, u.pos);
    if (ctx.cond != null) continue;                                          // a test of the value, not a lookup
    const end = statementEnd(flat, ctx.start);
    const seg = body.slice(ctx.start, Math.min(end + 1, ctx.start + 3000));
    if (/^\s*(?:const|let|var)\s/.test(seg) && !DATA_CALL_RE.test(seg) && ![...seg.matchAll(/(?<![\w$.])((?:[A-Za-z_$][\w$]*\.)?[A-Za-z_$][\w$]*)\s*\(/g)].some(c => touchesData(c[1]))) continue;   // an alias or a plain value
    const calls = [...seg.matchAll(/(?<![\w$.])((?:[A-Za-z_$][\w$]*\.)?[A-Za-z_$][\w$]*)\s*\(/g)].map(c => c[1]);
    const isData = DATA_CALL_RE.test(seg) || SQL_VERB.test(seg) || calls.some(c => touchesData(c));
    if (!isData || hasPrincipal(seg)) continue;
    const write = WRITE_RE.test(seg);
    if (owners.some(p => (write ? p < ctx.start : true))) continue;
    const call = seg.replace(/\s+/g, ' ').trim().slice(0, 90);
    if (tenant) out.tenant ||= { text: u.text, call };
    else out.idor ||= { text: u.text, call };
  }
  return out.tenant || out.idor ? out : null;
}
/** Round 24 (ruling 1): an async verifier (bcrypt.compare, argon2.verify, jose jwtVerify ...) whose Promise is not awaited. */
function unawaitedVerify(flat, vm, open, close) {
  return ASYNC_VERIFY.test(vm[0]) && !awaitedAt(flat, vm.index, open, close);
}
/** Round 24 (ruling 1): a helper that returns a Promise (it awaits, or calls an async verifier): its call must be awaited. */
const ASYNC_VERIFY_G = new RegExp(ASYNC_VERIFY.source, 'g');
function promiseHelper(d) {
  const b = String(d?.body || '');
  ASYNC_VERIFY_G.lastIndex = 0;
  return /\bawait\b|\.\s*then\s*\(|\bnew\s+Promise\b/.test(prepare(b).flat) || ASYNC_VERIFY_G.test(b);
}

function pathToRegex(p) {
  const esc = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:[\w$]+/g, '[^/]+').replace(/\\\*/g, '.*').replace(/\*/g, '.*');
  return new RegExp(`^${esc}(?:/|$)`);
}

function findAuthGaps(file, li, findings, opts, suppressed = [], relPath = 'file.js') {
  const { flat, code, mask } = file;
  const model = opts.auth || buildAuthModel(new Map([[relPath, code]]));
  const graph = model.graph || null;
  const gate = (t) => model.gateOf(t, relPath);
  // review r18: a router under any name (const r = Router(); new Router(); express.Router()) or an app (express())
  const routerVars = new Set([...code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*(?:new\s+)?(?:(?:express|require\s*\(\s*['"](?:express|@koa\/router|koa-router)['"]\s*\))\s*\.\s*)?(?:Router\s*\(|express\s*\(\s*\))/g)].map(x => x[1]));
  let m;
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
  const prefixGates = (opts.repoAuthPrefixes || []).map(p => ({ prefix: p, file: 'another file', why: 'an authentication gate' }));
  // round 20 (second pass, REVIEW.md ruling 1): which objects are routers comes from the repo's router graph
  // round 30 (ruling 2): Fastify apps and plugin instances are modelled by fastify-model.js, never read as Express
  const fz = model.fastify && model.fastify.files.has(relPath) ? model.fastify : null;
  const fzObjs = fz ? fz.objsIn(relPath) : new Set();
  const routeObj = (obj) => !fzObjs.has(obj) && ((graph && graph.isNode(relPath, obj)) || routerVars.has(obj) || ROUTE_OBJ_NAME.test(obj));
  const entryPoint = (pos, kind, state, why, extra = {}) => { if (opts.authEntries) opts.authEntries.push({ file: relPath, line: li.lineOf(pos), kind, state, why, ...extra }); };
  const unmodelled = (pos, why, kind = 'route', extra = {}) => { entryPoint(pos, kind, 'unmodelled', why, extra); if (opts.authUnmodelled) opts.authUnmodelled.push({ file: relPath, line: li.lineOf(pos), why }); };
  const argsAt = (open) => { const close = matching(flat, open); return close < 0 ? null : { close, args: splitArgs(flat, open + 1, close) }; };
  const txt = (a) => code.slice(a.start, a.end).trim();
  const lineSnippet = (line) => code.slice(li.starts[line - 1], li.starts[line] ?? code.length).trim().slice(0, 200);
  // round 21 (ruling 3): a handler is judged from its RESOLVED body. A function literal is its own body; a name (local,
  // imported, a member of an imported module) or a factory call resolves through the repo's definitions. The helpers it
  // calls are followed one level more, so a route calling svc.recent(), which reads visits, touches patient data.
  const defOf = (expr) => { try { return (expr.includes('.') ? model.resolveMember?.(expr, relPath) : model.resolveName?.(expr, relPath)) || null; } catch { return null; } };
  const resolveHandler = (t0) => {
    const t = String(t0 || '').trim();
    if (FN_LIT.test(t)) return { body: t, resolved: true };
    const m2 = t.match(/^((?:[A-Za-z_$][\w$]*\s*\.\s*)*[A-Za-z_$][\w$]*)\s*(\([\s\S]*\))?$/);
    if (!m2) return { body: t, resolved: false, why: `the handler ${t.slice(0, 40)} is not code the scanner can read` };
    const expr = m2[1].replace(/\s+/g, '');
    let d = defOf(expr);
    if (d && d.call && d.body == null) { const c = defOf(d.call); d = c && c.body != null ? c : null; }     // const h = makeHandler(...)
    if (!d || d.pkg || d.body == null) return { body: t, resolved: false, why: `its handler ${expr} could not be resolved to code in the scanned folder${d?.pkg ? ` (it comes from the package ${d.pkg})` : ''}, so whether it touches patient data cannot be told` };
    return { body: d.body, resolved: true, file: d.file, start: d.start };
  };
  const NOT_HELPER = /^(?:if|for|while|switch|catch|function|return|await|typeof|require|next|Number|String|Boolean|parseInt|parseFloat|(?:res|req|ctx|c|console|JSON|Object|Array|Math|Promise|Date|URL|path|fs)\.[\w$]+)$/;
  const phiCache = new Map();
  // a body plus the helpers it calls (two levels, at most 30 of them): the text every behaviour judgement reads
  const expCache = new Map();
  const expanded = (body0) => {
    const body = String(body0 || '');
    if (expCache.has(body)) return expCache.get(body);
    let text = body, budget = 30; const seen = new Set();
    const follow = (b, depth) => {
      if (depth >= 2) return;
      for (const cm of String(b).matchAll(/(?<![\w$.])((?:[A-Za-z_$][\w$]*\.)?[A-Za-z_$][\w$]*)\s*\(/g)) {
        const name = cm[1];
        if (seen.has(name) || NOT_HELPER.test(name)) continue;
        seen.add(name);
        if (--budget < 0) return;
        const d = defOf(name);
        if (d && !d.pkg && d.body != null && d.body.length < 60_000) { text += '\n' + d.body; follow(d.body, depth + 1); }
      }
    };
    follow(body, 0);
    expCache.set(body, text);
    return text;
  };
  const touchesPhiBody = (body0) => {
    const body = String(body0 || '');
    if (phiCache.has(body)) return phiCache.get(body);
    const v = PHI_DATA.test(body) || PHI_DATA.test(expanded(body));
    phiCache.set(body, v);
    return v;
  };
  // round 22 (ruling 1): does the handler verify a credential BEFORE it issues a session or token? Positions are taken
  // in the handler's own body; a call to a helper counts at the call, by what the helper's resolved body does.
  const flowCache = new Map();
  const authFlow = (body0) => {
    const body = String(body0 || '');
    if (flowCache.has(body)) return flowCache.get(body);
    const first = (re, s) => { re.lastIndex = 0; const m = re.exec(s); re.lastIndex = 0; return m ? { pos: m.index, what: m[0].replace(/\s+/g, '').replace(/\($/, '()') } : null; };
    let issue = first(ISSUE_RE, body), verify = first(VERIFY_CRED_RE, body);
    // round 23 (ruling 1): every check in the body, each with how its failure shows: a value to test, or a throw
    const checks = [];
    const bflat = prepare(body).flat;
    // round 24 (ruling 1): an async verifier whose Promise is not awaited is no check (the Promise is always truthy)
    let unawaited = null;
    for (const vm of body.matchAll(VERIFY_CRED_RE)) {
      const open = vm[0].endsWith('(') ? vm.index + vm[0].length - 1 : -1;
      const close = open >= 0 ? matching(bflat, open) : -1;
      if (unawaitedVerify(bflat, vm, open, close)) { unawaited ||= vm[0].replace(/\s+/g, '').replace(/\($/, '()'); continue; }
      checks.push({ pos: vm.index, end: close >= 0 ? close + 1 : vm.index + vm[0].length, throws: THROWING_VERIFY.test(vm[0]), what: vm[0].replace(/\s+/g, '').replace(/\($/, '()') });
    }
    for (const cm of body.matchAll(/(?<![\w$.])((?:[A-Za-z_$][\w$]*\.)?[A-Za-z_$][\w$]*)\s*\(/g)) {
      if (NOT_HELPER.test(cm[1])) continue;
      const d = defOf(cm[1]);
      if (!d || d.pkg || d.body == null || d.body.length >= 60_000) continue;
      const t = expanded(d.body);
      if (!issue || cm.index < issue.pos) { const x = first(ISSUE_RE, t); if (x) issue = { pos: cm.index, what: `${cm[1]}() (${x.what})` }; }
      const x = first(VERIFY_CRED_RE, t);
      if (x) {
        if (!verify || cm.index < verify.pos) verify = { pos: cm.index, what: `${cm[1]}() (${x.what})` };
        // a helper that throws when its own check fails refuses the caller itself; any other helper hands back a value
        const helperThrows = /\bthrow\b/.test(prepare(d.body).flat) && credentialGates(d.body, d.body.length);
        const open = cm.index + cm[0].length - 1, close = matching(bflat, open);
        // round 24 (ruling 1): a helper that returns a Promise decides nothing unless its call is awaited
        if (promiseHelper(d) && !awaitedAt(bflat, cm.index, open, close)) { unawaited ||= `${cm[1]}() (${x.what})`; continue; }
        checks.push({ pos: cm.index, end: close >= 0 ? close + 1 : open + 1, throws: helperThrows, what: `${cm[1]}() (${x.what})` });
      }
    }
    const text = expanded(body);
    const rejects = REJECT_RE.test(body) || REJECT_RE.test(text);
    // a check that issues nothing and writes nothing (it only answers yes or no) needs no refusal path; one that issues
    // a session must refuse the caller when the check fails, BEFORE it issues, on every path (round 23, ruling 1)
    const writes = WRITE_RE.test(text);
    const gating = issue ? checks.find(c => (c.throws ? throwGates(body, bflat, c.pos, issue.pos) : boolGates(body, bflat, c.pos, c.end, issue.pos))) : null;
    // round 26 (ruling 3): with no session or token issued, a check counts only when its result refuses the caller
    // before the handler answers (`await checkAccess(req)` with the result ignored, or only logged, refuses nobody).
    // A check that refuses guards what follows (selfGated); one that refuses nobody is no gate (ignored). A pure yes/no
    // answer (it reads and writes no data) keeps the old reading.
    let selfGated = null, ignored = null;
    if (!issue && checks.length) {
      let target = -1;
      for (const m of bflat.matchAll(/\b(?:res|ctx|reply|response)\s*\.\s*[A-Za-z_$]/g)) target = m.index;
      const after = (c) => (target > c.end ? target : bflat.length - 1);
      selfGated = checks.find(c => (c.throws ? throwGates(body, bflat, c.pos, after(c)) : boolGates(body, bflat, c.pos, c.end, after(c)))) || null;
      // a check whose result is the answer (`res.json({ ok: await bcrypt.compare(...) })`, or a name holding it that the
      // answer sends) is a yes/no endpoint, not an ignored check
      const answers = (c) => {
        const st = exprContext(bflat, c.pos).start, en = statementEnd(bflat, c.pos);
        const stmt = bflat.slice(st, en + 1);
        if (/\b(?:res|ctx|reply|response)\s*\.|\breturn\b/.test(stmt)) return true;
        return assignedNames(stmt).some(nm => [...bflat.slice(en).matchAll(new RegExp(String.raw`[^;{}]*(?<![\w$.])${nm.replace(/\$/g, '\\$')}(?![\w$])[^;{}]*`, 'g'))].some(x => /\b(?:res|ctx|reply|response)\s*\.\s*(?:json|send|end|body|write|render)\b|\breturn\b/.test(x[0]) && !/\bif\s*\(/.test(x[0])));
      };
      if (!selfGated && !checks.some(answers)) ignored = checks[0];
    }
    const readsData = !issue && !!ignored && (dataReads(text, constOf).touches || PHI_DATA.test(text));
    const v = { issue, verify: gating || selfGated || verify, unawaited, ungated: !!(issue && verify && !gating), selfGated,
      ignored: readsData || (ignored && writes) ? ignored : null,
      verifiedFirst: issue ? !!gating : !!(verify && checks.length && (selfGated || (!writes && !readsData))) };
    flowCache.set(body, v);
    return v;
  };
  // round 22 (refinement): a sign-up that creates a NEW account (it hashes a password from the body, inserts, takes no
  // account id from the request, updates nothing and sets no privilege from the body), or a logout that only ends the
  // caller's own session (destroy, clear the cookie, revoke the token it presented; no other table, no request id)
  const accountFlow = (body0) => {
    const body = String(body0 || ''); const text = expanded(body);
    if (/\bjwt\s*\.\s*sign\s*\(|\bnew\s+SignJWT\b|\breq\s*\.\s*(?:login|logIn)\s*\(/.test(text) && !BODY_PASSWORD_RE.test(body)) return null;
    if (REQUEST_ID_RE.test(body) || BODY_PRIV_RE.test(text)) return null;
    if (BODY_PASSWORD_RE.test(body) && HASH_PW_RE.test(text) && INSERT_WRITE_RE.test(text) && !UPDATE_WRITE_RE.test(text)) {
      return 'a sign-up that creates a new account: it hashes the password it was sent and inserts a new row, takes no existing account id from the request and sets no role or admin flag from the body';
    }
    if (END_SESSION_RE.test(text) && !INSERT_WRITE_RE.test(text) && !UPDATE_WRITE_RE.test(text) && !/\bjwt\s*\.\s*sign\s*\(|\bnew\s+SignJWT\b|\breq\s*\.\s*(?:login|logIn)\s*\(|\bcreateSession\w*\s*\(/.test(text)) {
      const dr = dataReads(text, constOf);
      if (dr.unnamed.length || dr.tables.some(t => !SESSION_TABLE.test(t))) return null;
      // round 23 (ruling 2): a logout that ends sessions named by the request ends ANOTHER account's sessions
      if (dr.tables.length && REQUEST_INPUT_RE.test(text)) return { gap: `a logout that ends sessions in ${dr.tables.join(', ')} for a value taken from the request (${text.match(REQUEST_INPUT_RE)[0].replace(/\s+/g, '')}): anyone can end any account's sessions; a logout may only end the caller's own session (from its session or the token it presented)` };
      if (dr.tables.length && !CALLER_CRED_RE.test(text)) return null;
      if (dr.tables.length && !sessionDeletesKeyedByCaller(text)) return { gap: `a logout that ends sessions in ${dr.tables.join(', ')} that are not keyed by the caller's own session or presented token: it may end any account's sessions` };
      return `a logout that ends only the caller's own session${dr.tables.length ? ` (it revokes the token the caller presented in ${dr.tables.join(', ')})` : ''} and reads or writes no other account's data`;
    }
    return null;
  };
  // a constant string the file defines (`const LIST_SQL = 'SELECT ...'`), for a query passed by name
  const constOf = (name) => { const m = code.match(new RegExp(`\\b(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\s*=\\s*('(?:\\\\.|[^'\\\\\\n])*'|"(?:\\\\.|[^"\\\\\\n])*"|\`[^\`]*\`)`)); return m ? m[1].slice(1, -1) : null; };
  const publicData = opts.publicData instanceof Set ? opts.publicData : new Set((opts.publicData || []).map(x => String(x).toLowerCase()));
  // round 25 (ruling 1): does the helper called `name` read or write a data store (followed two levels)?
  const dataMemo = new Map();
  const touchesDataHelper = (name) => {
    if (dataMemo.has(name)) return dataMemo.get(name);
    let v = false;
    if (!NOT_HELPER.test(name)) { const d = defOf(name); if (d && !d.pkg && d.body != null && d.body.length < 60_000) { const t = expanded(d.body); v = WRITE_RE.test(t) || dataReads(t, constOf).touches; } }
    dataMemo.set(name, v);
    return v;
  };
  // round 22 (ruling 3): code loaded by a name chosen at run time is an unresolved mount: an unknown entry each
  for (const d of dynamicLoads(code, flat, mask)) {
    entryPoint(d.pos, 'mount', 'unknown', d.why);
    if (opts.authUnknown) opts.authUnknown.push({ file: relPath, line: li.lineOf(d.pos), method: 'ALL', path: '(whatever it loads)', why: d.why });
  }
  const gapAt = (pos, kind, why, message, extra = {}) => {
    entryPoint(pos, kind, 'gap', why, extra);
    if (opts.authStats) opts.authStats.endpoints++;
    const line = li.lineOf(pos);
    findings.push({ ruleId: 'express/missing-auth', line, col: li.colOf(pos), snippet: lineSnippet(line), message });
  };
  const unknownAt = (pos, kind, why, extra = {}) => { entryPoint(pos, kind, 'unknown', why, extra); if (opts.authUnknown) opts.authUnknown.push({ file: relPath, line: li.lineOf(pos), method: extra.method || 'ALL', path: extra.path || '/', why }); };
  // round 20 (fifth pass, REVIEW4 ruling 1): the network surface. Every place this file can receive a request goes into
  // the inventory: modelled (gated / gap / public) or unmodelled. Route syntax alone is not the surface.
  const useAround = (pos) => {
    // the `X.use(path?, ...mw, <call at pos>)` this call is an argument of: { obj, path, gates, status }
    let k = pos - 1, depth = 0;
    for (; k >= 0; k--) { const ch = flat[k]; if (ch === ')') depth++; else if (ch === '(') { if (depth === 0) break; depth--; } else if (depth === 0 && (ch === ';' || ch === '{' || ch === '}')) return null; }
    if (k < 0) return null;
    const um = flat.slice(Math.max(0, k - 80), k + 1).match(/([A-Za-z_$][\w$]*)\s*\.\s*use\s*\($/);
    if (!um) return null;
    const close = matching(flat, k); if (close < 0) return null;
    const args = splitArgs(flat, k + 1, close);
    const before = args.filter(a => a.end <= pos);
    const p0 = before[0] ? txt(before[0]).match(/^(['"`])([^'"`]*)\1$/) : null;
    const path = p0 ? p0[2] : '';
    const gates = before.filter(a => !/^(['"`])/.test(txt(a))).map(a => gate(txt(a))).filter(j => j.gate);
    const status = graph && graph.isNode(relPath, um[1]) ? graph.routeStatus(relPath, um[1], path || '/', k) : null;
    return { obj: um[1], path, gates, status, pos: k };
  };
  // round 21 (ruling 4): a Vercel / Next / Netlify function: the default export of a file under api/ (pages/api too),
  // functions/ or netlify/functions/ answers requests at a path taken from the file name. Its resolved body decides: a
  // credential check makes it gated; patient data with no check is a gap (a finding); anything else is unmodelled.
  let apiHandled = false;
  if (/(?:^|\/)(?:api|functions)\//.test(relPath) && !/(?:^|\/)app\/(?:[^/]+\/)*route\.[cm]?[jt]sx?$/.test(relPath) && !/(?:^|\/)_[^/]*$/.test(relPath)) {
    const dm = /\bexport\s+default\b(?!\s*\{)|\bmodule\.exports\s*=(?!=)(?!\s*\{)/.exec(flat);
    const exprM0 = dm ? flat.slice(dm.index + dm[0].length, dm.index + dm[0].length + 120).match(/^\s*([A-Za-z_$][\w$]*)\s*;?\s*(?:$|\n)/) : null;
    const dd0 = dm ? (model.defs?.get('<default>') || []).find(d => d.file === relPath && d.body != null) || (exprM0 ? defOf(exprM0[1]) : null) : null;
    // a library's api/ helper is not an endpoint: the default export must take a request (req, request, event, ctx ...)
    const handlerish = !dd0 || dd0.params == null || /\b(?:req|request|res|response|event|evt|ctx|context|c)\b|\{|:\s*(?:Request|NextApiRequest|NextRequest|VercelRequest|HandlerEvent|IncomingMessage)\b/i.test(String(dd0.params));
    if (dm && !mask[dm.index] && handlerish) {
      apiHandled = true;
      const urlPath = '/' + relPath.replace(/^(?:.*?\/)?(?:pages\/)?((?:netlify\/)?(?:api|functions)\/.*)$/, '$1').replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '');
      const exprM = flat.slice(dm.index + dm[0].length, dm.index + dm[0].length + 120).match(/^\s*([A-Za-z_$][\w$]*)\s*;?\s*(?:$|\n)/);
      const dd = (model.defs?.get('<default>') || []).find(d => d.file === relPath && d.body != null) || null;
      const label = `the ${/netlify/.test(relPath) ? 'Netlify' : /pages\/api/.test(relPath) ? 'Next.js API route' : 'serverless'} function ${urlPath}`;
      if (exprM && graph && graph.isNode(relPath, exprM[1])) entryPoint(dm.index, 'serverless', 'modelled', `${label} exports the app ${exprM[1]}; its routes are in this inventory`, { path: urlPath });
      else {
        const h = dd ? { body: dd.body, resolved: true } : exprM && !/^(?:function|async|class)$/.test(exprM[1]) ? resolveHandler(exprM[1]) : { resolved: false };
        if (!h.resolved) unmodelled(dm.index, `${label}: its default export could not be read, so who may call it is not modelled`, 'serverless');
        else {
          const g = gateBehaviour(h.body);
          if (g) entryPoint(dm.index, 'serverless', 'gated', `${label} checks the caller itself: ${g}`, { path: urlPath, method: 'ALL' });
          else if (PHI_ROUTE.test(urlPath) || touchesPhiBody(h.body)) gapAt(dm.index, 'serverless', `${label} touches patient data and checks no credential`, `${label} reads or changes protected records and checks no credential before it does.`, { path: urlPath, method: 'ALL' });
          else unmodelled(dm.index, `${label}: a serverless function that touches no patient data the scanner can see; who may call it is not modelled`, 'serverless');
        }
      }
    }
  }
  const SURFACE = [
    [/\bexport\s+(?:const|let|var)\s+handler\s*=|\bexport\s+(?:async\s+)?function\s+handler\s*\(|\b(?:module\.)?exports\.handler\s*=|\bexport\s+default\s+\{[^}]{0,200}?\bfetch\b|\bmodule\.exports\s*=\s*(?:async\s*)?(?:function\s*\w*\s*)?\(\s*(?:event|req|request)\b/g, 'serverless', 'a serverless / fetch handler export: no model of what authenticates its callers'],
    [/\b(?:Bun|Deno)\s*\.\s*serve\s*\(/g, 'listener', 'Bun.serve / Deno.serve: its fetch handler is not modelled'],
    [/\bnew\s+(?:WebSocketServer|WebSocket\s*\.\s*Server|Server)\s*\(\s*(?:\{|\d|[A-Za-z_$])/g, 'websocket', 'a WebSocket / socket.io server: its handlers are not modelled'],
    [/(?<![\w$])(?:ws|wss|socket|io|\w*[Ss]ocket\w*|\w*[Ww]ss|wsServer)\s*\.\s*on\s*\(\s*['"](?:message|connection)['"]/g, 'websocket', 'a WebSocket message / connection handler: who may send is not modelled'],
    [/\bnew\s+ApolloServer\s*\(|\bstartStandaloneServer\s*\(|\bcreateYoga\s*\(|\bgraphqlHTTP\s*\(|\bcreateHandler\s*\(|\bexpressMiddleware\s*\(|\bmercurius\b/g, 'graphql', 'a GraphQL server: resolvers are not modelled'],
  ];
  for (const [re, kind, why] of SURFACE) {
    for (const sm of code.matchAll(re)) {
      if (mask[sm.index + 1] && mask[sm.index]) continue;
      if (kind === 'websocket' && /^new\s+Server/.test(sm[0]) && !/['"]socket\.io['"]/.test(code)) continue;
      if (kind === 'serverless' && apiHandled && /module\.exports|export\s+default/.test(sm[0])) continue;   // judged above
      if (kind === 'serverless' && /module\.exports/.test(sm[0]) && /^[^)]*\bnext\b/.test(code.slice(sm.index + sm[0].length, sm.index + sm[0].length + 80))) continue;   // a middleware, not a handler
      if (kind === 'graphql' && /createHandler/.test(sm[0]) && !/['"]graphql-http/.test(code)) continue;
      if (kind === 'graphql' || kind === 'listener') {
        const u = kind === 'graphql' ? useAround(sm.index) : null;
        if (u && (u.gates.length || u.status?.state === 'gated')) { entryPoint(sm.index, kind, 'gated', u.gates[0]?.why || u.status.why, { path: u.path }); continue; }
      }
      // round 21b (ruling 3): which export this is, so a handler a known route uses (in another file) is dropped from
      // the inventory as a separate entry: it is part of that route (scanRepo removes it once every file is read)
      unmodelled(sm.index, why, kind, kind === 'serverless' ? { exportName: /handler/.test(sm[0]) ? 'handler' : 'default' } : {});
    }
  }
  // raw Node servers: http.createServer(handler) with a function literal (or nothing) is a handler no model covers;
  // createServer(app) with a modelled app is that app
  // round 21 (ruling 4): new http.Server(handler) too, and the handler (inline or a resolved name) is read: patient data
  // with no credential check is a gap; a check somewhere in a hand-written router is unknown (it may not cover every
  // branch); anything else stays unmodelled (its own routing is not modelled)
  const rawServer = (pos, last, label) => {
    if (/^[A-Za-z_$][\w$]*$/.test(last) && graph && graph.isNode(relPath, last)) { entryPoint(pos, 'listener', 'modelled', `serves the app ${last}`, { listener: last, port: '(unknown)', label: `listener ${last} on port (unknown)` }); return; }
    const h = last && !/^\{/.test(last) ? resolveHandler(last) : { resolved: false };
    if (!h.resolved) { unmodelled(pos, `${label}${last ? ` with handler ${last.slice(0, 30)}` : ''}: its request handling is not modelled`, 'listener'); return; }
    const g = gateBehaviour(h.body); const phi = touchesPhiBody(h.body);
    if (phi && !g) { gapAt(pos, 'listener', `${label}: its handler reads patient data and checks no credential`, `${label} answers requests with a handler that reads protected records and checks no credential.`, { path: '/', method: 'ALL' }); return; }
    if (phi) { unknownAt(pos, 'listener', `${label}: its handler checks a credential (${g}), but its own routing is not modelled, so whether the check covers every branch cannot be told`); return; }
    unmodelled(pos, `${label}: its own routing is not modelled (it touches no patient data the scanner can see)`, 'listener');
  };
  const httpMods = /['"](?:node:)?https?['"]|['"](?:node:)?http2['"]/.test(code);
  for (const cs of code.matchAll(/(?<![\w$])(?:(?:https?|http2|node:https?)\s*\.\s*)?create(?:Secure)?Server\s*\(/g)) {
    if (mask[cs.index] || !httpMods) continue;
    const g = argsAt(cs.index + cs[0].length - 1); if (!g) continue;
    rawServer(cs.index, g.args.length ? txt(g.args[g.args.length - 1]) : '', 'a raw HTTP server');
  }
  const httpNames = new Set([...code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"](?:node:)?(?:https?|http2)['"]\s*\)|\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s+['"](?:node:)?(?:https?|http2)['"]/g)].map(x => x[1] || x[2]));
  const bareServer = /\{[^}]*\bServer\b[^}]*\}\s*(?:=\s*require\s*\(\s*|from\s+)['"](?:node:)?https?['"]/.test(code);
  for (const ns of code.matchAll(/\bnew\s+(?:([A-Za-z_$][\w$]*)\s*\.\s*)?Server\s*\(/g)) {
    if (mask[ns.index] || !(ns[1] ? httpNames.has(ns[1]) : bareServer)) continue;
    const g = argsAt(ns.index + ns[0].length - 1); if (!g) continue;
    rawServer(ns.index, g.args.length ? txt(g.args[g.args.length - 1]) : '', `new ${ns[1] ? ns[1] + '.' : ''}Server`);
  }
  // static serving: a patient-data folder with no gate is a finding; other folders are public assets
  const PHI_DIR = /(?:^|[\/\\_.-])(?:patients?|records?|phi|medical|ehr|emr|dicom|imaging|charts?|lab-?results?|uploads?)(?:$|[\/\\_.-])/i;
  // round 21 (ruling 4): static middleware under ANY import name: koa-static, serve-static, sirv, serve-handler,
  // express-static-gzip, @fastify/static (registered with { root }), and `<name bound to express>.static(...)`
  const staticNames = new Set(['serveStatic', 'serve_static', 'koaStatic', 'staticFiles']); const expressNames = new Set(['express']); const fastifyStatic = [];
  const STATIC_PKG = /^(?:serve-static|koa-static|koa-static-cache|sirv|serve-handler|express-static-gzip|@fastify\/static|fastify-static|@koa\/static)$/;
  for (const im of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s+([A-Za-z_$][\w$]*)(?:\s*,\s*\{[^}]*\})?\s+from\s+['"]([^'"]+)['"]|\bimport\s+\{\s*default\s+as\s+([A-Za-z_$][\w$]*)\s*\}\s+from\s+['"]([^'"]+)['"]/g)) {
    const name = im[1] || im[3] || im[5], pkg = im[2] || im[4] || im[6];
    if (/^(?:@fastify\/static|fastify-static)$/.test(pkg)) fastifyStatic.push(name); else if (STATIC_PKG.test(pkg)) staticNames.add(name); else if (pkg === 'express') expressNames.add(name);
  }
  const STATIC_CALL = new RegExp(`(?<![\\w$.])(?:(?:${[...expressNames].map(x => x.replace(/\$/g, '\\$')).join('|')})\\s*\\.\\s*static|${[...staticNames].map(x => x.replace(/\$/g, '\\$')).join('|')})\\s*\\(`, 'g');
  const staticSites = [...code.matchAll(STATIC_CALL)].map(sm => ({ index: sm.index, open: sm.index + sm[0].length - 1, root: false }));
  if (fastifyStatic.length) for (const rm of code.matchAll(new RegExp(`\\.\\s*register\\s*\\(\\s*(?:${fastifyStatic.map(x => x.replace(/\$/g, '\\$')).join('|')})\\s*,`, 'g'))) staticSites.push({ index: rm.index + 1, open: rm.index + rm[0].indexOf('('), root: true });
  for (const sm of staticSites) {
    if (mask[sm.index]) continue;
    const g = argsAt(sm.open); if (!g || !g.args.length) continue;
    if (sm.root && !g.args[1]) continue;
    const dirArg = sm.root ? { start: g.args[1].start + Math.max(0, code.slice(g.args[1].start, g.args[1].end).search(/\broot\s*:/)), end: g.args[1].end } : g.args[0];
    if (sm.root && !/\broot\s*:/.test(code.slice(g.args[1].start, g.args[1].end))) continue;
    const dirLits = [...code.slice(dirArg.start, sm.root ? Math.min(dirArg.end, statementEnd(flat, dirArg.start), dirArg.start + 200) : dirArg.end).matchAll(/(['"`])([^'"`]+)\1/g)].map(x => x[2]);
    if (sm.root) g.args[0] = dirArg;
    const dir = dirLits.join('/') || txt(g.args[0]);
    const u = useAround(sm.index);
    if (u && (u.gates.length || u.status?.state === 'gated')) { entryPoint(sm.index, 'static', 'gated', u.gates[0]?.why || u.status.why, { path: u.path, dir }); continue; }
    if (PHI_DIR.test(dir) || (u && PHI_DIR.test(u.path))) {
      const line = li.lineOf(sm.index);
      entryPoint(sm.index, 'static', 'gap', `the folder "${dir}" looks like patient data and is served with no gate`, { path: u?.path || '/', dir });
      findings.push({ ruleId: 'express/missing-auth', line, col: li.colOf(sm.index), snippet: code.slice(li.starts[line - 1], li.starts[line] ?? code.length).trim().slice(0, 200), message: `The folder "${dir}" is served as static files at ${u?.path || '/'} with no authentication gate, and its name says it holds patient data: anyone can download what is in it.` });
      continue;
    }
    entryPoint(sm.index, 'static', 'public', `static assets from "${dir}" (no patient-like name)`, { path: u?.path || '/', dir });
  }
  // listeners of a modelled app
  for (const lm of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*listen\s*\(/g)) {
    if (mask[lm.index]) continue;
    // round 26 (ruling 4): the row names the listener and its port (a literal, the expression, or "(unknown)")
    if (graph && graph.isNode(relPath, lm[1])) {
      const g = argsAt(lm.index + lm[0].length - 1);
      const a0 = g && g.args.length ? txt(g.args[0]).replace(/\s+/g, ' ').trim() : '';
      const port = /^\d{1,5}$/.test(a0) ? a0 : (a0 && !FN_LIT.test(a0) && a0.length <= 60 ? a0 : '(unknown)');
      entryPoint(lm.index, 'listener', 'modelled', `the app ${lm[1]} listens here (port ${port}); its routes are in this inventory`, { listener: lm[1], port, label: `listener ${lm[1]} on port ${port}` });
    }
  }
  // round 20 (fourth pass, REVIEW3 ruling 1): detection is broad, modelling is narrow. File-system routes, decorator
  // routes and RPC procedures have no model here: each is reported as unmodelled with its line, never treated as absent
  if (/(?:^|\/)pages\/api\//.test(relPath) && !apiHandled) unmodelled(Math.max(0, code.search(/\bexport\s+default\b/)), 'a Next.js API route (pages/api): file-system routes are not modelled');
  if (/(?:^|\/)app\/(?:[^/]+\/)*route\.[cm]?[jt]sx?$/.test(relPath) || /(?:^|\/)\+server\.[jt]s$/.test(relPath)) for (const em of code.matchAll(/\bexport\s+(?:async\s+)?(?:function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|fallback)\b/g)) unmodelled(em.index, `an exported ${em[1]} handler in a file-system route (${/\+server/.test(relPath) ? 'SvelteKit' : 'Next.js app router'}): not modelled`);
  if (/(?:^|\/)routes\//.test(relPath)) for (const em of code.matchAll(/\bexport\s+(?:async\s+)?(?:function\s+|const\s+)(loader|action)\b/g)) unmodelled(em.index, `a Remix / React Router ${em[1]} export: not modelled`);
  for (const dm of code.matchAll(/@(Get|Post|Put|Patch|Delete|All|Head|Options|Controller|JsonController|Route)\s*\(/g)) if (!mask[dm.index]) unmodelled(dm.index, `@${dm[1]}() decorator route (NestJS / routing-controllers / tsoa): not modelled`);
  if (/['"]@trpc\/server['"]|\b(?:public|protected)Procedure\b/.test(code)) for (const pm of code.matchAll(/\b(?:\w*[Pp]rocedure)\b[\s\S]{0,300}?\.\s*(query|mutation|subscription)\s*\(/g)) unmodelled(pm.index, `a tRPC ${pm[1]} procedure: not modelled`);
  // a file that uses a web framework this scanner has no model for: every route-like registration is unmodelled
  const fw = UNMODELLED_FW_RE.exec(code);
  if (fw && !mask[fw.index + 1] && !(fw[1] === 'fastify' && fz)) {
    unmodelled(fw.index, `${fw[1]} is imported here: this scanner has no model of its routes or hooks, so access control is not assessed`);
    for (const rm of code.matchAll(ROUTE_LIKE_RE)) if (!mask[rm.index]) unmodelled(rm.index, `${rm[1]}.${rm[2]}('${rm[4]}') is a ${fw[1]} route: not modelled`);
    return;
  }
  // every endpoint the Express/Koa/Hono model covers: `obj.method('path' | CONST, ...mw, handler)`, `obj['delete'](...)`,
  // and route chains `obj.route('path').get(...).post(...)`
  const routes = []; const modelled = new Set();
  // round 30 (ruling 2): Fastify routes come with their status (gated by a hook, ungated, or in a plugin nobody registers)
  if (fz) {
    for (const fr of fz.routesIn(relPath)) { routes.push({ ...fr, mws: [] }); modelled.add(fr.pos); }
    for (const u of fz.unmodelledIn(relPath)) { modelled.add(u.pos); unmodelled(u.pos, u.why); }
  }
  const pathOf = (a) => {
    const t = txt(a); const s = t.match(/^(['"`])([^'"`]*)\1$/);
    if (s) return s[2].replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (all, id) => constString(code, id) ?? all);
    if (/^[A-Za-z_$][\w$]*$/.test(t)) return constString(code, t);
    const mm = t.match(/^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/); return mm ? constMember(code, flat, mm[1], mm[2]) : null;
  };
  // round 21 (ruling 4): an array of paths is one route per path; a regex path is a route whose path is the regex
  // source with its escapes removed (`/^\/charts\/(\d+)$/` -> /charts/(\d+)), judged like any other
  const pathsOf = (a) => {
    const t = txt(a);
    if (t.startsWith('[') && t.endsWith(']')) {
      const items = t.slice(1, -1).split(',').map(x => x.trim()).filter(Boolean);
      const lits = items.map(x => (x.match(/^(['"`])([^'"`]*)\1$/) || [])[2]).filter(x => x != null);
      return items.length && lits.length === items.length ? lits : null;
    }
    const rx = t.match(/^\/((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n[])+)\/[a-z]*$/);
    if (rx) return [rx[1].replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/') || '/'];
    const one = pathOf(a); return one == null ? null : [one];
  };
  for (const rm of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\.\s*(get|post|put|patch|delete)|\[\s*(['"])(get|post|put|patch|delete|all)\3\s*\])\s*\(/g)) {
    if (mask[rm.index] || !routeObj(rm[1])) continue;
    const g = argsAt(rm.index + rm[0].length - 1); if (!g || !g.args[1]) continue;
    const paths = pathsOf(g.args[0]);
    if (paths == null) { if (/^\[/.test(txt(g.args[0]))) { modelled.add(rm.index); unmodelled(rm.index, `${rm[1]}.${rm[2] || rm[4]}(${txt(g.args[0]).slice(0, 40)}, ...) has an array of paths the scanner could not resolve to constants`); } continue; }
    modelled.add(rm.index);
    const method = rm[2] || (rm[4] === 'all' ? 'post' : rm[4]);
    for (const routePath of paths) routes.push({ obj: rm[1], method, pos: rm.index, routePath, mws: g.args.slice(1, -1), handler: g.args[g.args.length - 1], close: g.close });
  }
  // Hono: app.on('GET' | ['GET', 'POST'], path | [paths], ...mw, handler)
  const HTTP_M = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
  for (const om of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*on\s*\(/g)) {
    if (mask[om.index] || !routeObj(om[1])) continue;
    const g = argsAt(om.index + om[0].length - 1); if (!g || g.args.length < 3) continue;
    const ms = [...txt(g.args[0]).matchAll(/(['"`])([A-Za-z]+)\1/g)].map(x => x[2].toLowerCase());
    if (!ms.length || !ms.every(x => HTTP_M.has(x))) continue;
    modelled.add(om.index);
    const paths = pathsOf(g.args[1]);
    if (paths == null) { unmodelled(om.index, `${om[1]}.on(${txt(g.args[0]).slice(0, 30)}, ${txt(g.args[1]).slice(0, 30)}, ...) has a path the scanner could not resolve to a constant`); continue; }
    for (const method of ms) for (const routePath of paths) routes.push({ obj: om[1], method, pos: om.index, routePath, mws: g.args.slice(2, -1), handler: g.args[g.args.length - 1], close: g.close });
  }
  // app.use([path,] ...mw, <inline function>): the inline function receives every request under the path: a catch-all
  // entry (method ALL), judged like a route. An inline gate is left to the router graph; an error handler is not an entry.
  for (const um of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*use\s*\(/g)) {
    if (mask[um.index] || !routeObj(um[1])) continue;
    const g = argsAt(um.index + um[0].length - 1); if (!g || !g.args.length) continue;
    const last = txt(g.args[g.args.length - 1]);
    if (!FN_LIT.test(last)) continue;
    const params = (last.match(/^(?:async\s+)?(?:function\s*\w*\s*)?\(([^)]*)\)/) || [])[1];
    if (params != null && params.split(',').filter(x => x.trim()).length >= 4) continue;   // (err, req, res, next)
    if (gate(last).gate) continue;
    const p0 = g.args.length > 1 ? txt(g.args[0]).match(/^(['"`])([^'"`]*)\1$/) : null;
    routes.push({ obj: um[1], method: 'all', pos: um.index, routePath: p0 ? p0[2] : '/', mws: g.args.slice(p0 ? 1 : 0, -1), handler: g.args[g.args.length - 1], close: g.close, catchAll: true });
  }
  for (const rc of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*route\s*\(\s*(['"`])([^'"`]*)\2\s*\)/g)) {
    if (mask[rc.index]) continue;
    if (routeObj(rc[1])) modelled.add(rc.index);
    let k = rc.index + rc[0].length;
    for (let guard = 0; guard < 12; guard++) {
      const cm = flat.slice(k, k + 40).match(/^\s*\.\s*(get|post|put|patch|delete|all)\s*\(/);
      if (!cm) break;
      const open = k + cm[0].length - 1; const close = matching(flat, open); if (close < 0) break;
      const args = splitArgs(flat, open + 1, close);
      if (args.length) routes.push({ obj: rc[1], method: cm[1] === 'all' ? 'post' : cm[1], pos: k + cm[0].indexOf('.'), routePath: rc[3], mws: args.slice(0, -1), handler: args[args.length - 1], close });
      k = close + 1;
    }
  }
  // broad route-likeness: anything that looks like a route registration and was not modelled above is unmodelled
  const CLIENT = /^(?:axios|got|ky|superagent|needle|fetch|https?|request|supertest|agent|\$http|client|\w+Client|instance|cache|\w*[Cc]ache|map|\w*Map|headers|params|searchParams|url|storage|localStorage|sessionStorage|redis|store|config|conf|settings|env|process|window|document|this)$/;
  const PATHISH = { test: (t) => /path|route|url|uri|endpoint/i.test(t) || /^[A-Z][A-Z0-9_]+(?:\.[A-Za-z_$][\w$]*)*$/.test(t) };
  const HANDLERISH = /handler|controller|action|^(?:get|list|show|create|add|update|edit|delete|remove|find|fetch|read|write|save|upsert)[A-Z_]/;
  const routeLikeArgs = (args, method, recvKnown) => {
    if (!args.length) return false;
    const first = txt(args[0]);
    const strPath = /^(['"`])\//.test(first);
    const idPath = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])*$/.test(first);
    if (!strPath && !idPath) return false;
    if (method === 'route') return strPath || PATHISH.test(first);
    if (args.length < 2) return false;
    const last = txt(args[args.length - 1]);
    const fnLast = FN_LIT.test(last); const idLast = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(last) && !/^(?:opts|options|config|cfg|params|headers|query|body|data|init|settings|undefined|null|true|false)$/i.test(last);
    if (!fnLast && !idLast) return false;
    if (strPath) return true;
    return recvKnown || fnLast || PATHISH.test(first) || HANDLERISH.test(last.split('.').pop());
  };
  for (const rm of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|del|all|head|options|route|use)\s*\(/g)) {
    if (mask[rm.index] || modelled.has(rm.index) || CLIENT.test(rm[1]) || fzObjs.has(rm[1])) continue;
    const known = routeObj(rm[1]);
    if (rm[2] === 'use' && (known || (graph && graph.isNode(relPath, rm[1])))) continue;       // mounts and gates: the router graph
    const g = argsAt(rm.index + rm[0].length - 1); if (!g) continue;
    if (rm[2] === 'use' && !(g.args.length >= 2 && /^(['"`])\//.test(txt(g.args[0])))) continue;
    if (!routeLikeArgs(g.args, rm[2], known)) continue;
    unmodelled(rm.index, known ? `${rm[1]}.${rm[2]}(${txt(g.args[0]).slice(0, 40)}, ...) has a path the scanner could not resolve to a constant` : `${rm[1]}.${rm[2]}(${txt(g.args[0]).slice(0, 40)}, ...) looks like a route, but ${rm[1]} is not an app or router this scanner models`);
  }
  // computed members: `target[method](path, handler)`, `app[r.method](r.path, r.h)` (helpers, route tables)
  for (const cm of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\[([^\]'"`]+)\]\s*\(/g)) {
    if (mask[cm.index] || modelled.has(cm.index)) continue;
    const g = argsAt(cm.index + cm[0].length - 1); if (!g || g.args.length < 2) continue;
    if (!routeLikeArgs(g.args, 'get', routeObj(cm[1].split('.')[0])) && !/method|verb/i.test(cm[2])) continue;
    unmodelled(cm.index, `${cm[1]}[${cm[2].trim().slice(0, 30)}](...) registers a route with a computed method: not modelled`);
  }
  // objects that put a gate in the chain of at least one of their routes: an ungated read of one record (`/:id`)
  // next to them is a gap too
  const objGatesSome = new Set();
  for (const r of routes) if (!objGatesSome.has(r.obj) && r.mws.some(a => gate(code.slice(a.start, a.end).trim()).gate)) objGatesSome.add(r.obj);
  for (const r of routes) {
    budgetCheck(opts.deadline);
    const { obj, routePath, close } = r;
    const method = r.method;
    // a catch-all (method ALL) serves reads too: like a read, it is a gap only when it touches protected records
    const isRead = method === 'get' || method === 'head' || method === 'options' || method === 'all';
    if (!r.fz && !routeObj(obj)) continue;
    // how this endpoint is reached from the app root: gated | ungated | unknown | orphan (its mount was not found)
    const st = r.st || (graph ? graph.routeStatus(relPath, obj, routePath, r.pos) : { state: 'orphan', full: routePath });
    const full = st.full || routePath;
    const handlerText = code.slice(r.handler.start, close);
    // round 21 (ruling 3): the handler's RESOLVED body (and the helpers it calls) decides whether it touches patient data
    const hr = resolveHandler(code.slice(r.handler.start, r.handler.end));
    // round 21b (ruling 3): a handler defined in another file is part of this route: record which export it is
    if (hr.resolved && hr.file && hr.file !== relPath && opts.handlerExports) {
      for (const name of ['<default>', 'handler']) if ((model.defs?.get(name) || []).some(d => d.file === hr.file && d.body === hr.body)) opts.handlerExports.add(`${hr.file}|${name === '<default>' ? 'default' : 'handler'}`);
    }
    const line = li.lineOf(r.pos);
    // round 20 (fifth pass, REVIEW4 ruling 1): every route is an entry in the network-surface inventory
    // round 25: `issue` names a problem that is not about who may call the entry (a declaration cannot cover it)
    // round 28 (ruling 3): the lines of the registration (an inline handler) and of the resolved handler, so a finding
    // inside either is bound to this route's code hash, not to its own line
    const entry = (state, why, issue = null) => entryPoint(r.pos, 'route', state, why, { method: method.toUpperCase(), path: full, ...(issue ? { issue } : {}), bind: bindOf(), span: [li.lineOf(r.pos), li.lineOf(Math.max(r.pos, close - 1))], ...(hr.resolved && hr.file && Number.isFinite(hr.start) ? { hspan: { file: hr.file, start: hr.start, len: String(hr.body).length } } : {}) });
    const mws = r.mws.map(a => code.slice(a.start, a.end).trim());
    // round 26 (ruling 2): what a person's approval of this entry is bound to: its resolved handler (and the helpers it
    // calls), its middleware chain (each middleware's resolved body) and the gates on its path. A rescan where this
    // differs resets the approval.
    let bindHash = null;
    function bindOf() {
      if (bindHash) return bindHash;
      const mwBodies = mws.map(t => { const nm = t.match(/^((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*(?:\(|$)/); return FN_LIT.test(t) ? t : nm ? (defOf(nm[1])?.body ?? '') : ''; });
      const parts = ['chandra-route-bind/1', method.toUpperCase(), full, handlerText, hr.resolved ? expanded(hr.body) : '', ...mws, ...mwBodies, String(st.state), String(st.why || '')];
      bindHash = createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24);
      return bindHash;
    }
    const judged = mws.map(t => ({ t, ...gate(t) }));
    // round 24 follow-up (V11): a role check in the handler or in a middleware of this route's chain that does not
    // refuse before the protected action is no authorization: the route is a gap, whatever authenticates the caller
    // round 25 (ruling 1): an async role helper used without await, an awaited one whose result is ignored, and a
    // check that refuses the very role it should let through are no authorization either
    const roleWords = (who, rc, mw) => {
      const p = rc.problems?.[0];
      if (p?.kind === 'unawaited') return `${who} calls ${p.name}() without await: ${p.name} is async, so the check tests a Promise, which is always truthy, and never refuses (${p.text}); anyone who passes the login check gets through`;
      if (p?.kind === 'ignored') return `${who} awaits ${p.name}() but its result is ignored (${p.text}): nothing refuses a caller without the role, so anyone who passes the login check gets through`;
      if (p?.kind === 'inverted') return `${who} refuses the role it should let through (${p.text} answers 4xx): the check is inverted, so every other signed-in caller gets through`;
      return mw ? `${who} tests the caller's role (${rc.first}) but calls next() without refusing when the check fails: anyone who passes the login check gets through`
        : `${who} tests the caller's role (${rc.first}) but does not refuse when the check fails before it acts: anyone who passes the login check can do what the role check was meant to stop`;
    };
    const ownRole = hr.resolved ? roleChecks(hr.body, defOf) : null;
    const mwRoles = mws.map(t => { const nm = t.match(/^((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*(?:\(|$)/); const body = FN_LIT.test(t) ? t : nm ? defOf(nm[1])?.body : null; return { t, rc: body ? roleChecks(body, defOf) : null }; });
    const roleProblem = (() => {
      // round 26 (ruling 3): a role or permission read from the request (query, header, body, cookie) is a value the
      // caller chose, not the verified principal's: whatever it tests, any caller can claim the role
      const own = hr.resolved ? requestRoleTest(hr.body) : null;
      if (own) return `${selfWhoOf()} takes the caller's role or permission from the request (${own}) instead of the verified caller: any caller can send the role it wants`;
      for (const t of mws) { const nm = t.match(/^((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*(?:\(|$)/); const body = FN_LIT.test(t) ? t : nm ? defOf(nm[1])?.body : null; const x = body ? requestRoleTest(body) : null; if (x) return `the middleware ${t.slice(0, 40)} takes the caller's role or permission from the request (${x}) instead of the verified caller: any caller can send the role it wants`; }
      if (ownRole && (ownRole.refusing < ownRole.checks || ownRole.problems.length)) return roleWords(selfWhoOf(), ownRole, false);
      for (const { t, rc } of mwRoles) if (rc && (rc.refusing < rc.checks || rc.problems.length)) return roleWords(`the middleware ${t.slice(0, 40)}`, rc, true);
      return null;
    })();
    function selfWhoOf() { return hr.file && hr.file !== relPath ? `the route handler (${hr.file})` : 'the handler'; }
    const lineText = () => code.slice(li.starts[line - 1], li.starts[line] ?? code.length).trim().slice(0, 200);
    let facts = null;
    const pathFacts = () => (facts ||= graph?.pathFacts ? graph.pathFacts(relPath, obj, routePath, r.pos) : { spoofs: null, role: false });
    const gatedOr = (why, unresolved = null) => {
      // round 25 (ruling 2): a middleware on the path that sets req.user from a header, cookie or query without verifying
      // it lets any caller claim any identity, whatever gate tests req.user afterwards
      const spoof = judged.find(j => j.spoofs) || null;
      const spoofWhy = spoof ? spoof.why : pathFacts().spoofs;
      if (spoofWhy) {
        if (opts.authStats) opts.authStats.endpoints++;
        entry('gap', `the caller's identity is set from the request without verification by ${String(spoofWhy).slice(0, 160)}: any caller can claim any identity, so the gate that tests req.user later (${String(why).slice(0, 100)}) checks a value the caller chose`, 'identity');
        findings.push({ ruleId: 'express/missing-auth', line, col: li.colOf(r.pos), snippet: lineText(), message: `${method.toUpperCase()} ${full || '(dynamic path)'}: req.user is set from the request (a header, cookie or query value) without verification before the gate tests it, so any caller can claim any identity.`, roleCheck: true });
        return;
      }
      if (roleProblem) {
        if (opts.authStats) opts.authStats.endpoints++;
        entry('gap', `${roleProblem} (it is behind a gate: ${String(why).slice(0, 120)})`, 'role');
        findings.push({ ruleId: 'express/missing-auth', line, col: li.colOf(r.pos), snippet: lineText(),
          message: `${method.toUpperCase()} ${full || '(dynamic path)'}: ${roleProblem} (an authorization check that does not refuse is no gate).`, roleCheck: true });
        return;
      }
      // round 25 (ruling 1): authorization is deny-by-default. A record or tenant named by the request must be tied to
      // the caller in the lookup, or an ownership or role check must refuse first
      const az = hr.resolved && !r.catchAll ? recordAuthz(hr.body, touchesDataHelper) : null;
      if (az?.tenant) {
        if (opts.authStats) opts.authStats.endpoints++;
        entry('gap', `it takes the tenant (${az.tenant.text}) from the request instead of the verified caller and reads or changes records with it (${az.tenant.call}): any signed-in caller can name another clinic or tenant; take it from req.user (it is behind a gate: ${String(why).slice(0, 100)})`, 'tenant');
        findings.push({ ruleId: 'express/tenant-from-request', line, col: li.colOf(r.pos), snippet: lineText(), message: `${method.toUpperCase()} ${full || '(dynamic path)'} takes the tenant id from the request (${az.tenant.text}) instead of the signed-in caller, so any signed-in caller can read or change another tenant's records.`, roleCheck: true });
        return;
      }
      const roleOk = (ownRole && ownRole.checks && ownRole.refusing === ownRole.checks) || mwRoles.some(x => x.rc && x.rc.checks && x.rc.refusing === x.rc.checks) || judged.some(j => j.gate && j.role) || pathFacts().role;
      if (az?.idor && !roleOk) { entry('authz-unknown', `it loads or changes a record by an id from the request (${az.idor.text} in ${az.idor.call}) and the lookup is not scoped to the caller: no where-term ties the row to req.user's id or tenant, and no ownership or role check refuses first, so whether one signed-in caller can reach another's records cannot be told (it is behind a gate: ${String(why).slice(0, 100)})`, 'authz'); return; }
      // round 27 (ruling 2): the only gate is one the scanner cannot resolve (a missing file, an unknown package)
      if (unresolved) { entry('unresolved-gate', unresolved); return; }
      entry('gated', why);
    };
    // round 25 (ruling 2): a gate whose path bypass covers this entry does not gate it
    const chainOk = (j) => j.gate && !bypassCovers(j.bypass, routePath) && !bypassCovers(j.bypass, full);
    const chainGate = judged.find(j => chainOk(j) && !j.unresolved) || judged.find(chainOk);
    // round 27 (ruling 2): an unresolved gate counts only when no resolved one is on the path
    const unresolvedOf = (g, s2) => (g ? (g.unresolved || null) : s2?.state === 'gated' ? (s2.unresolved || null) : null);
    // round 25 (ruling 3): a write authenticated by a cookie session with no CSRF token check and no SameSite=strict
    if (!isRead && opts.csrf?.session && !opts.csrf.protected && opts.csrf.sameSite !== 'strict') {
      const viaSession = (chainGate && chainGate.session) || st.session || (hr.resolved && /\b(?:req|request)\s*\.\s*(?:session|signedCookies|cookies)\b/.test(expanded(hr.body)));
      if (viaSession) findings.push({ ruleId: 'express/csrf', line, col: li.colOf(r.pos), snippet: lineText(), severity: opts.csrf.sameSite === 'none' ? 'high' : 'medium',
        message: `${method.toUpperCase()} ${full || '(dynamic path)'} changes data for a caller recognised by a cookie session (${opts.csrf.where}, SameSite ${opts.csrf.sameSite}) and the app checks no CSRF token: another site can make a signed-in user's browser send this request.` });
    }
    const touchesPhi = PHI_ROUTE.test(full) || PHI_DATA.test(handlerText) || touchesPhiBody(hr.body);
    // round 24 (ruling 3): a write of the whole request body is a gap on every route, gated or not: behind a gate, any
    // signed-in caller can still set its own role, admin or permission flag (the 164.312(a)(1) failure)
    const mass = !isRead && hr.resolved ? massAssignment(expanded(hr.body)) : null;
    if (mass) {
      const gatedBy = chainGate ? chainGate.why : st.state === 'gated' ? st.why : null;
      if (opts.authStats) opts.authStats.endpoints++;
      entry('gap', `it writes the whole request body into the store (${mass})${gatedBy ? `; it is behind a gate (${String(gatedBy).slice(0, 120)}), but any caller who passes it` : ': the caller'} can set any field, a role, admin or permission flag included; pick the fields explicitly`, 'mass-assignment');
      findings.push({ ruleId: 'express/missing-auth', line, col: li.colOf(r.pos), snippet: code.slice(li.starts[line - 1], li.starts[line] ?? code.length).trim().slice(0, 200),
        message: `${method.toUpperCase()} ${full || '(dynamic path)'} writes the whole request body into the store (${mass})${gatedBy ? ' behind its gate: any signed-in caller' : ' with no gate: the caller'} can set any field, including a role or admin flag (mass assignment).`, massAssignment: true });
      continue;
    }
    // a read is a gap when it serves protected records: a patient-data path or query, or one record (`/:id`) next to
    // routes or routers that need a login. Round 22 (rulings 1 and 3): any other ungated read is public only when it
    // touches no data store, or reads only tables on the scan root's public-data list; another table is "unknown"; a
    // credential column, or a session issued with no credential check first, is a gap.
    if (isRead && !(touchesPhi || (/:[A-Za-z_$]/.test(routePath) && (objGatesSome.has(obj) || (graph && graph.siblingGated(relPath, obj)))))) {
      if (chainGate || st.state === 'gated') { gatedOr(chainGate ? chainGate.why : st.why, chainGate && !chainGate.unresolved ? null : st.state === 'gated' && !st.unresolved ? null : unresolvedOf(chainGate, st)); continue; }
      if (st.state === 'unknown') { entry('unknown', st.why); continue; }
      // ruling 3: public by design only when the handler was read; an unresolvable handler is unknown
      if (!hr.resolved) { entry('unknown', hr.why); if (opts.authUnknown) opts.authUnknown.push({ file: relPath, line, method: method.toUpperCase(), path: full, why: hr.why }); continue; }
      const readGate = gateBehaviour(hr.body);
      if (readGate) { gatedOr(`the handler checks the caller itself: ${readGate}`); continue; }
      const af = authFlow(hr.body);
      const dr = dataReads(expanded(hr.body), constOf);
      if (af.issue && af.verifiedFirst) { entry('public', `a real sign-in or OAuth callback: its handler checks a credential (${af.verify.what}) and a failed check refuses the caller on every path before it issues a session or token (${af.issue.what})`); continue; }
      if (!af.issue && !dr.credCols.length) {
        const what = r.catchAll ? 'a catch-all handler' : 'a read';
        if (!dr.touches) { entry('public', `${what} that touches no data store (its resolved handler reads no table, model or collection) and issues no session or token`); continue; }
        if (dr.unnamed.length) { entry('unknown', `${what} that reads a data store the scanner cannot name (${dr.unnamed[0]}): whether that data may be public cannot be told`); continue; }
        const undeclared = dr.tables.filter(t => !onPublicList(t, publicData));
        if (undeclared.length) { entry('unknown', `${what} with no gate that reads ${undeclared.slice(0, 4).join(', ')}${undeclared.length > 4 ? ', ...' : ''}, which ${undeclared.length === 1 ? 'is' : 'are'} not on the public-data list: if ${undeclared.length === 1 ? 'it is' : 'they are'} public, declare ${undeclared.length === 1 ? 'it' : 'them'} in .chandra-security.json {"publicData": [...]}; otherwise put a gate on it`); continue; }
        entry('public', `${what} that reads only ${dr.tables.join(', ')}, declared public data in .chandra-security.json`); continue;
      }
      // a credential column, or a session issued without a credential check: judged below like a write
    }
    if (opts.authStats) opts.authStats.endpoints++;
    const base = { ruleId: 'express/missing-auth', line, col: li.colOf(r.pos), snippet: code.slice(li.starts[line - 1], li.starts[line] ?? code.length).trim().slice(0, 200) };
    const msg = (extra = '') => `${method.toUpperCase()} ${full || '(dynamic path)'} ${isRead ? 'reads protected records' : 'writes data'} and no authentication gate is on its path from the app.${extra}`;
    const ls = (why, extra = '') => suppressed.push({ ...base, message: msg(extra), suppressedBecause: why });
    // 1. a gate in the route's own chain (every argument but the final handler)
    if (chainGate && !(chainGate.unresolved && st.state === 'gated' && !st.unresolved)) { gatedOr(chainGate.why, chainGate.unresolved || null); continue; }       // by behaviour, or by name for code not in the scanned folder
    const decoys = judged.filter(j => j.known && !j.gate && /auth|guard|protect|require|ensure|check|verify|session|token|login/i.test(j.t));
    const decoyNote = decoys.length ? ` ${decoys.map(d => d.why).join('; ')}.` : '';
    // 2. a gate on its own path from the app root: its router before it, the mount, or a parent before the mount
    if (st.state === 'gated') { gatedOr(st.why, st.unresolved || null); continue; }
    const pg = prefixGates.find(g => full === g.prefix || full.startsWith(g.prefix.replace(/\/$/, '') + '/'));
    if (pg) { gatedOr(pg.why); continue; }
    // 3. a mount the scanner could not resolve, or a conditional gate: "auth unknown" (HIPAA reads it as not assessed)
    const unknown = (why) => { entry('unknown', why); if (opts.authUnknown) opts.authUnknown.push({ file: relPath, line, method: method.toUpperCase(), path: full, why }); };
    if (st.state === 'unknown') { unknown(st.why); continue; }
    // a read on a router whose mount is nowhere in the scanned code: whether a gate sits above it cannot be told
    if (isRead && st.state === 'orphan' && graph) { unknown('its router is not mounted anywhere in the scanned files, so whether a gate sits above it cannot be told'); continue; }
    if (st.state === 'orphan' && graph && graph.unresolved.length) { const u = graph.unresolved[0]; unknown(`its mount was not found, and ${graph.unresolved.length} mount site(s) could not be resolved (${u.why} at ${u.file}:${u.line})`); continue; }
    const mountNote = st.state === 'ungated' ? ` It is ${st.mount || st.why}.` : '';
    // 4. round 22 (ruling 1): public by design is decided by behaviour, never by path words. A real sign-in, sign-up or
    // OAuth callback verifies a credential (password-hash compare, token / OTP verify, code exchange) BEFORE it issues
    // a session or token, and refuses the caller otherwise. Every other ungated write is a gap.
    // 5. the precision checks: listed, never dropped
    // round 21b (ruling 3): the RESOLVED handler body decides, wherever it is defined (a function literal is its own body)
    const selfGate = FN_LIT.test(handlerText.trim()) ? gateBehaviour(handlerText) : hr.resolved ? gateBehaviour(hr.body) : null;
    const selfWho = hr.file && hr.file !== relPath ? `the route handler ${code.slice(r.handler.start, r.handler.end).trim().slice(0, 40)} (${hr.file})` : 'the handler';
    const af = hr.resolved ? authFlow(hr.body) : null;
    // a handler that checks a credential it was sent and then issues a session or token is a sign-in (public by design);
    // one that checks the caller and issues nothing is gated by that check
    if (selfGate && !(af?.issue && af.verifiedFirst)) { gatedOr(`${selfWho} checks the caller itself: ${selfGate}`); if (roleProblem) continue; ls(`${selfWho} checks the caller itself: ${selfGate}`); continue; }
    // round 23 (ruling 2) / round 24 (ruling 3): a write of the whole request body was judged above, gated or not
    // round 26 (ruling 3): a check of the caller's credential that refuses before a handler that reads or changes data
    // answers gates that handler (it is not a sign-in: it issues nothing); one whose result is ignored is no gate
    if (af && !af.issue && af.selfGated && (touchesPhi || dataReads(expanded(hr.body), constOf).touches)) { gatedOr(`${selfWho} checks the caller itself: ${af.selfGated.what} refuses the caller when it fails, before the handler answers`); continue; }
    if (af && !af.issue && af.ignored) {
      const why = `it calls ${af.ignored.what}, but nothing refuses the caller when the check fails (its result is ignored, or only logged): it is not a gate, so anyone reaches the data it reads or changes`;
      entry('gap', why);
      findings.push({ ...base, message: `${method.toUpperCase()} ${full || '(dynamic path)'} calls ${af.ignored.what} but ignores its result (or only logs it), so a caller without a valid credential still gets through.${decoyNote}${mountNote}` });
      continue;
    }
    if (af?.verifiedFirst) { entry('public', `a real sign-in, sign-up or OAuth callback: its handler checks a credential (${af.verify.what})${af.issue ? ` and a failed check refuses the caller on every path before it issues a session or token (${af.issue.what})` : ', and refuses the caller otherwise'}`); continue; }
    const acct = !isRead && hr.resolved ? accountFlow(hr.body) : null;
    if (acct?.gap) { entry('gap', acct.gap); findings.push({ ...base, message: `${method.toUpperCase()} ${full}: ${acct.gap}.${decoyNote}${mountNote}` }); continue; }
    if (acct) { entry('public', acct); continue; }
    if (af?.issue && af.ungated) {
      // round 23 (ruling 1): a check whose result does not decide the flow is no check
      const why = af.unawaited ? `it calls ${af.unawaited} without await: the check returns a Promise, which is always truthy, so a wrong password or a bad token still passes and the handler issues a session or token (${af.issue.what}): anyone can sign in as any account`
        : `it calls ${af.verify.what}, but the result does not decide whether the caller is refused before it issues a session or token (${af.issue.what}): the result is ignored, used only after the token is issued, or checked on only one path, so anyone can sign in as any account`;
      entry('gap', why);
      findings.push({ ...base, message: `${method.toUpperCase()} ${full} issues a session or token (${af.issue.what}) whatever ${af.verify.what} returns: a failed check does not refuse the caller first, so anyone can sign in as any account.${decoyNote}${mountNote}` });
      continue;
    }
    if (af?.issue) { entry('gap', `it issues a session or token (${af.issue.what}) with no credential check before it${af.verify ? ` (${af.verify.what} comes after, or nothing refuses the caller when it fails)` : ''}: anyone can obtain one for any account`); findings.push({ ...base, message: `${method.toUpperCase()} ${full} issues a session or token (${af.issue.what}) and verifies no credential before it: anyone can sign in as any account.${decoyNote}${mountNote}` }); continue; }
    // round 22 (ruling 1): a captcha stops bots, not strangers: the form stays a gap in the inventory; the finding is
    // ranked likely safe for review order only
    if (!isRead && captchaGated.has(`${method} ${routePath}`) && !/:[A-Za-z_]/.test(routePath)) { entry('gap', 'a public form behind a captcha: a captcha checks for a person, not who the person is, so this write has no gate'); ls(`${method.toUpperCase()} ${routePath} is a public form: a captcha-verifying middleware is registered on this method and path`); continue; }
    // a captcha stops bots, not strangers: a write to ONE resource (`/:id/email`) is not a public form (heldout2 V5)
    if (st.state === 'orphan' && graph && graph.appGate && !graph.appGate.byName) { entry('unknown', 'mount not found; the app registers a gate for every later route'); ls(`this router's mount was not found in the scanned files; ${graph.appGate.file} registers a gate on the app for every later route: ${graph.appGate.why}`); continue; }
    // round 25 (ruling 2): name the gate that does not always run (a bypass before verification, a path it skips)
    const skippedGates = [...judged.filter(j => j.bypassed || (j.gate && j !== chainGate && j.bypass)).map(j => j.why), ...(st.mount && /skips|bypass/.test(st.mount) ? [st.mount] : [])];
    entry('gap', `no gate on its path from the app, and it reads or changes protected data${skippedGates.length ? `: ${skippedGates.join('; ').slice(0, 300)}` : ''}`);
    findings.push({ ...base, message: msg(decoyNote + mountNote) });
  }
}
