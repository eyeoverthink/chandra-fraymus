// Round 25 (ruling 4): the code scan behind agents-r24-codescan / agents-r25-codescan, as functions so a test can run it on the real
// tree and on a changed copy (the scan must fail on the old /api/agent/runs code). Not a test file itself.
//
//   readServerSources()      every .js / .mjs / .cjs file under server/ -> { 'server/x.js': text }
//   discoverTables(src)      every table any CREATE TABLE (or ALTER TABLE ... ADD COLUMN) under server/ defines, with its columns
//   freeTextColumns(table)   the columns that can hold a person's words (by name: content, text, message, body, goal, request, ...)
//   findTextWrites(src, t)   every INSERT / REPLACE / UPDATE in server/ that writes one of those columns, with the file, the line, the
//                            innermost named function around it and the columns written
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export function readServerSources(root = process.cwd()) {
  const base = join(root, 'server');
  const files = [];
  (function walk(d) {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (n === 'node_modules' || n.startsWith('.')) continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(?:m?js|cjs)$/.test(n)) files.push(p);
    }
  })(base);
  return Object.fromEntries(files.map(f => [relative(root, f).split(sep).join('/'), readFileSync(f, 'utf8')]));
}

// ── a small JavaScript reader: where each block ends (strings, templates, comments and regex literals skipped) ─────────────────
const REGEX_BEFORE = /[(,=:[!&|?{};+\-*%<>~^]|^$/;
/** Map of each `{` offset to its matching `}` offset (code braces only), and `(` to `)`. */
export function bracketPairs(text) {
  const pairs = new Map(), stack = [], tpl = [];
  let i = 0, prev = '';
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') { const e = text.indexOf('\n', i); i = e < 0 ? n : e; continue; }
    if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '"' || c === "'") { i++; while (i < n && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1; i++; prev = 'x'; continue; }
    if (c === '`' || (c === '}' && tpl.length && tpl.at(-1) === stack.length)) {
      if (c === '}') { tpl.pop(); }
      i++;
      while (i < n && text[i] !== '`') {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === '$' && text[i + 1] === '{') { tpl.push(stack.length); i += 2; break; }
        i++;
      }
      if (text[i] === '`') { i++; prev = 'x'; }
      else prev = '{';
      continue;
    }
    if (c === '/') {
      const word = text.slice(Math.max(0, i - 8), i).match(/(?:return|typeof|case|in|of)\s*$/);
      if (REGEX_BEFORE.test(prev) || word) {
        i++;
        let cls = false;
        while (i < n && text[i] !== '\n') {
          if (text[i] === '\\') { i += 2; continue; }
          if (text[i] === '[') cls = true; else if (text[i] === ']') cls = false; else if (text[i] === '/' && !cls) break;
          i++;
        }
        i++; while (/[a-z]/.test(text[i] || '')) i++;
        prev = 'x';
        continue;
      }
    }
    if (c === '{' || c === '(' || c === '[') stack.push([c, i]);
    else if (c === '}' || c === ')' || c === ']') { const top = stack.pop(); if (top) pairs.set(top[1], i); }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return pairs;
}

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'with', 'do', 'else', 'try', 'new', 'typeof', 'await', 'yield']);
const FN_DECL = /(?:^|[\s;(,])(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
const ARROW = /(?:^|[\s;(,])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g;
const METHOD = /(?:^|\n)[ \t]*(?:static\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/g;
const PROP_FN = /(?:^|[\s{,])([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?(?:function\b[^(]*\(|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/g;
/** The named functions of a file, each with the span of its body: [{ name, start, end }]. */
export function namedFunctions(text) {
  const pairs = bracketPairs(text);
  const out = [];
  const bodyAfterParams = openParen => {
    const close = pairs.get(openParen);
    if (close == null) return null;
    const m = /^\s*\{/.exec(text.slice(close + 1, close + 200));
    if (!m) return null;
    const open = close + 1 + m[0].length - 1;
    return pairs.has(open) ? [open, pairs.get(open)] : null;
  };
  for (const m of text.matchAll(FN_DECL)) {
    const b = bodyAfterParams(m.index + m[0].length - 1);
    if (b) out.push({ name: m[1], start: m.index, end: b[1] });
  }
  for (const m of text.matchAll(METHOD)) {
    if (KEYWORDS.has(m[1])) continue;
    const b = bodyAfterParams(m.index + m[0].length - 1);
    if (b) out.push({ name: m[1], start: m.index, end: b[1] });
  }
  const arrowBody = after => {
    const m = /^\s*/.exec(text.slice(after, after + 50));
    const at = after + m[0].length;
    if (text[at] === '{' && pairs.has(at)) return pairs.get(at);
    // an expression body: to the end of its statement (the first newline outside brackets)
    let j = at;
    while (j < text.length && text[j] !== '\n' && text[j] !== ';') { if (pairs.has(j)) j = pairs.get(j); j++; }
    return j;
  };
  for (const m of text.matchAll(ARROW)) out.push({ name: m[1], start: m.index, end: arrowBody(m.index + m[0].length) });
  for (const m of text.matchAll(PROP_FN)) {
    const rest = m[0];
    if (/=>$/.test(rest)) out.push({ name: m[1], start: m.index, end: arrowBody(m.index + rest.length) });
    else { const b = bodyAfterParams(m.index + rest.length - 1); if (b) out.push({ name: m[1], start: m.index, end: b[1] }); }
  }
  return out;
}
/** The innermost named function that contains `at` ('(top level)' when none). */
export function enclosingFunction(text, at, fns = namedFunctions(text)) {
  let best = null;
  for (const f of fns) if (f.start <= at && at <= f.end && (!best || f.end - f.start < best.end - best.start)) best = f;
  return best ? best.name : '(top level)';
}

// ── the schema ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Column names that can hold a person's words. A column counts when one of its underscore-separated parts is one of these
// ("issue_sealed", "sealed_text", "request_json", "args_json").
const FREE_PARTS = new Set(['content', 'text', 'message', 'messages', 'body', 'goal', 'request', 'question', 'issue', 'prompt', 'input', 'transcript', 'task',
  'query', 'reply', 'answer', 'title', 'note', 'notes', 'summary', 'description', 'subject', 'caption', 'comment', 'comments', 'feedback', 'args', 'output',
  'payload', 'raw', 'excerpt', 'snippet', 'utterance', 'instruction', 'instructions', 'memo', 'narrative', 'story', 'complaint', 'symptoms']);
export const isFreeTextColumn = (name, type = '') => /TEXT|CHAR|CLOB|^$/i.test(type) && !/^(?:id|\w+_id|\w+_at|\w+_hash|\w+_key)$/i.test(name)
  && String(name).toLowerCase().split('_').some(p => FREE_PARTS.has(p));

function constValue(text, name) {
  const m = new RegExp(String.raw`\b(?:const|let|var)\s+${name}\s*=\s*['"\`]([A-Za-z_]\w*)['"\`]`).exec(text);
  return m ? m[1] : null;
}
function columnsOf(body) {
  const parts = [];
  let depth = 0, cur = '';
  for (const ch of body) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch; }
  parts.push(cur);
  return parts.map(c => c.trim()).filter(c => c && !/^(?:PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)\b/i.test(c))
    .map(c => { const [n, ty = ''] = c.split(/\s+/); return { name: n.replace(/["`[\]]/g, ''), type: /^[A-Z]+/i.test(ty) ? ty.toUpperCase() : '' }; });
}
/** { table: { columns: [{ name, type }], files: [path] } } from every CREATE TABLE and ALTER TABLE ... ADD COLUMN under server/. */
export function discoverTables(src) {
  const tables = {};
  const add = (t, cols, f) => { const e = (tables[t] ||= { columns: [], files: [] }); for (const c of cols) if (!e.columns.some(x => x.name === c.name)) e.columns.push(c); if (!e.files.includes(f)) e.files.push(f); };
  for (const [f, text] of Object.entries(src)) {
    for (const m of text.matchAll(/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["`]?(\w+)["`]?|\$\{(\w+)\})\s*(?:USING\s+\w+\s*)?\(/gi)) {
      const name = m[1] || constValue(text, m[2]);
      if (!name) continue;
      let i = m.index + m[0].length, depth = 1;
      while (i < text.length && depth) { if (text[i] === '(') depth++; else if (text[i] === ')') depth--; i++; }
      const body = text.slice(m.index + m[0].length, i - 1);
      // an FTS table lists bare column names
      add(name, /USING\s+fts/i.test(m[0]) ? body.split(',').map(c => ({ name: c.trim().split(/\s|=/)[0], type: 'TEXT' })).filter(c => /^\w+$/.test(c.name)) : columnsOf(body), f);
    }
    for (const m of text.matchAll(/ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+ADD\s+(?:COLUMN\s+)?["`]?(\w+)["`]?\s*([A-Z]*)/gi)) add(m[1], [{ name: m[2], type: (m[3] || '').toUpperCase() }], f);
  }
  return tables;
}
export const freeTextColumns = entry => (entry?.columns || []).filter(c => isFreeTextColumn(c.name, c.type)).map(c => c.name);

// ── the writes ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Every INSERT / REPLACE / UPDATE under server/ that writes a free-text column of a discovered table.
 *  → [{ f, line, fn, table, op, columns }] (columns: the free-text columns written; '*' for an INSERT without a column list) */
export function findTextWrites(src, tables = discoverTables(src)) {
  const free = Object.fromEntries(Object.entries(tables).map(([t, e]) => [t.toLowerCase(), new Set(freeTextColumns(e).map(c => c.toLowerCase()))]).filter(([, s]) => s.size));
  const out = [];
  const re = /\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?)\s+["`[]?(\w+|\$\{\w+\})["`\]]?/gi;
  for (const [f, text] of Object.entries(src)) {
    let fns = null;
    for (const m of text.matchAll(re)) {
      let table = m[2];
      if (table.startsWith('${')) table = constValue(text, table.slice(2, -1)) || table;
      const cols = free[String(table).toLowerCase()];
      if (!cols) continue;
      const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 1200);
      let written = [];
      if (/^UPDATE/i.test(m[1])) {
        const set = (tail.match(/^\s+SET\s+([\s\S]*?)(?:\s+WHERE\b|['"`]|$)/i) || [])[1] || '';
        written = set.split(',').map(x => x.trim().split(/\s*=/)[0].replace(/["`]/g, '').toLowerCase()).filter(c => cols.has(c));
      } else {
        const list = tail.match(/^\s*\(([^)]*)\)/);
        written = list ? list[1].split(',').map(c => c.trim().replace(/["`]/g, '').toLowerCase()).filter(c => cols.has(c)) : (/^\s*(?:VALUES|SELECT)\b/i.test(tail) ? ['*'] : []);
      }
      if (!written.length) continue;
      fns ||= namedFunctions(text);
      out.push({ f, line: text.slice(0, m.index).split('\n').length, fn: enclosingFunction(text, m.index, fns), table: String(table).toLowerCase(), op: m[1].split(/\s/)[0].toUpperCase(), columns: written });
    }
  }
  return out;
}
/**
 * The whole check: every discovered table is guarded or reviewed, and every write of a guarded table's free text is in an allowed
 * function (whose source still matches its `requires`). → { writes, unreviewed: [table], bad: [text], weak: [text], stale: [text] }
 *   guarded   { table: { file: { fn: reason | { reason, requires } } } }
 *   reviewed  { table: reason }
 */
export function checkCustomerTextWrites(src, { guarded, reviewed }) {
  const tables = discoverTables(src);
  const discovered = Object.keys(tables).filter(t => freeTextColumns(tables[t]).length);
  const unreviewed = discovered.filter(t => !guarded[t] && !reviewed[t]);
  const writes = findTextWrites(src, tables);
  const bad = [], weak = [], used = new Set();
  for (const w of writes) {
    const g = guarded[w.table];
    if (!g) { if (!reviewed[w.table]) bad.push(`${w.f}:${w.line} ${w.fn}() writes ${w.table} (${w.columns}) and the table is on neither list`); continue; }
    const entry = g[w.f]?.[w.fn];
    if (!entry) { bad.push(`${w.f}:${w.line} ${w.fn}() writes ${w.table} (${w.columns}) outside the guarded functions`); continue; }
    used.add(`${w.table}|${w.f}|${w.fn}`);
    const req = typeof entry === 'object' ? entry.requires : null;
    if (req && !req.test(functionSource(src[w.f], w.fn))) weak.push(`${w.f} ${w.fn}() writes ${w.table} but no longer matches ${req}`);
  }
  const stale = [];
  for (const [t, files] of Object.entries(guarded)) for (const [f, fns] of Object.entries(files)) for (const fn of Object.keys(fns)) if (!used.has(`${t}|${f}|${fn}`)) stale.push(`${t}: ${f} ${fn}()`);
  for (const t of Object.keys(reviewed)) if (!discovered.includes(t)) stale.push(`reviewed table ${t} is no longer discovered`);
  return { tables, discovered, writes, unreviewed, bad, weak, stale };
}

/** The source of one named function (its first definition in the file), or '' when there is none. */
export function functionSource(text, name) {
  const f = namedFunctions(text).filter(x => x.name === name).sort((a, b) => a.start - b.start)[0];
  return f ? text.slice(f.start, f.end + 1) : '';
}
