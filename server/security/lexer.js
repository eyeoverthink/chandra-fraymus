// Small lexical helpers for the security scanner: comment stripping, a string/regex mask, balanced-bracket search and
// statement ends. No parser dependency: the scanner is a taint-ish pattern engine, not a compiler, and it must run on
// JavaScript and TypeScript alike. Everything here is pure and works on one file's text.

/**
 * Prepare a file's text.
 *  code : text with comments replaced by spaces (same length, same newlines)
 *  mask : Uint8Array, 1 where the character sits inside a string / template text / regex literal (0 for `${...}` code)
 *  flat : code with every masked character replaced by '_' (newlines kept) so identifier tests never see string text
 */
export function prepare(text) {
  const n = text.length;
  const out = new Array(n);
  const mask = new Uint8Array(n);
  const stack = []; // 'tpl' | 'expr:<depth>'
  let i = 0;
  let lastSig = ''; // last significant (non-space) character in code state
  let lastWord = '';
  const REGEX_PREV = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
  const KEYWORD_BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do']);
  const put = (idx, ch, m = 0) => { out[idx] = ch; mask[idx] = m; };
  while (i < n) {
    const c = text[i];
    const top = stack[stack.length - 1];
    if (top === 'tpl') {
      if (c === '\\') { put(i, c, 1); if (i + 1 < n) put(i + 1, text[i + 1] === '\n' ? '\n' : text[i + 1], 1); i += 2; continue; }
      if (c === '`') { put(i, c, 1); stack.pop(); lastSig = '`'; i++; continue; }
      if (c === '$' && text[i + 1] === '{') { put(i, '$'); put(i + 1, '{'); stack.push({ depth: 1 }); i += 2; lastSig = '{'; lastWord = ''; continue; }
      put(i, c, 1); i++; continue;
    }
    if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') { put(i, ' '); i++; } continue; }
    if (c === '/' && text[i + 1] === '*') {
      put(i, ' '); put(i + 1, ' '); i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) { put(i, text[i] === '\n' ? '\n' : ' '); i++; }
      if (i < n) { put(i, ' '); put(i + 1, ' '); i += 2; }
      continue;
    }
    if (c === '"' || c === "'") {
      put(i, c, 1); i++;
      while (i < n && text[i] !== c && text[i] !== '\n') {
        if (text[i] === '\\' && i + 1 < n) { put(i, text[i], 1); put(i + 1, text[i + 1] === '\n' ? '\n' : text[i + 1], 1); i += 2; continue; }
        put(i, text[i], 1); i++;
      }
      if (i < n && text[i] === c) { put(i, c, 1); i++; }
      lastSig = c; lastWord = '';
      continue;
    }
    if (c === '`') { put(i, c, 1); stack.push('tpl'); i++; continue; }
    if (c === '/' && (REGEX_PREV.has(lastSig) || KEYWORD_BEFORE_REGEX.has(lastWord))) {
      // regex literal: scan to the closing slash on the same line, honouring escapes and [] classes
      let j = i + 1; let inClass = false; let ok = false;
      while (j < n && text[j] !== '\n') {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === '[') inClass = true; else if (text[j] === ']') inClass = false;
        else if (text[j] === '/' && !inClass) { ok = true; break; }
        j++;
      }
      if (ok) {
        j++;
        while (j < n && /[a-z]/.test(text[j])) j++;
        for (let k = i; k < j; k++) put(k, text[k], 1);
        i = j; lastSig = ')'; lastWord = '';
        continue;
      }
    }
    if (top && typeof top === 'object') {
      if (c === '{') top.depth++;
      else if (c === '}') { top.depth--; if (top.depth === 0) { stack.pop(); put(i, c, 0); i++; lastSig = '}'; continue; } }
    }
    put(i, c, 0);
    if (!/\s/.test(c)) {
      if (/[\w$]/.test(c)) { lastWord = /[\w$]/.test(text[i - 1] || '') && lastSig && /[\w$]/.test(lastSig) ? lastWord + c : c; }
      else lastWord = '';
      lastSig = c;
    }
    i++;
  }
  const code = out.join('');
  const flatArr = new Array(n);
  for (let k = 0; k < n; k++) flatArr[k] = mask[k] && code[k] !== '\n' ? '_' : code[k];
  return { code, mask, flat: flatArr.join('') };
}

export function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return {
    starts,
    lineOf(pos) { // 1-based
      let lo = 0; let hi = starts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; }
      return lo + 1;
    },
    colOf(pos) { let lo = 0; let hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; } return pos - starts[lo] + 1; },
  };
}

const OPEN = { '(': ')', '[': ']', '{': '}' };
const CLOSE = new Set([')', ']', '}']);

/** Index of the bracket that closes the one at `open` (flat text), or -1. */
export function matching(flat, open) {
  const o = flat[open]; const c = OPEN[o];
  if (!c) return -1;
  let depth = 0;
  for (let i = open; i < flat.length; i++) {
    const ch = flat[i];
    if (ch === o) depth++;
    else if (ch === c) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** Split the text between two indexes at depth-0 commas, returning [{start,end}] ranges (end exclusive). */
export function splitArgs(flat, from, to) {
  const parts = [];
  let depth = 0; let start = from;
  for (let i = from; i < to; i++) {
    const ch = flat[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (CLOSE.has(ch)) depth--;
    else if (ch === ',' && depth === 0) { parts.push({ start, end: i }); start = i + 1; }
  }
  if (flat.slice(start, to).trim()) parts.push({ start, end: to });
  return parts;
}

/** End (exclusive) of the statement or expression that starts at `from`. */
export function statementEnd(flat, from) {
  let depth = 0;
  const n = flat.length;
  for (let i = from; i < n; i++) {
    const ch = flat[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (CLOSE.has(ch)) { depth--; if (depth < 0) return i; }
    else if (ch === ';' && depth === 0) return i;
    else if (ch === '\n' && depth === 0) {
      let j = i - 1; while (j >= from && /[ \t\r]/.test(flat[j])) j--;
      const prev = flat[j];
      if (prev && '=+-*/&|?:,(<>%^~!'.includes(prev) && j >= from) continue;
      let k = i + 1; while (k < n && /\s/.test(flat[k])) k++;
      const nx = flat[k];
      const two = flat.slice(k, k + 2);
      if (nx === '.' || nx === '?' || nx === ':' || nx === '+' || nx === '-' && flat[k + 1] !== '-' || nx === ',' || two === '&&' || two === '||' || two === '??' || nx === ')' || nx === ']' || nx === '}' && depth > 0) continue;
      return i;
    }
  }
  return n;
}

/** For each position, the index just past the block `{...}` that encloses it (or text length). */
export function enclosingBlockEnds(flat, positions) {
  const wanted = [...positions].sort((a, b) => a - b);
  const res = new Map();
  const stack = []; let w = 0;
  const closeOf = new Map();
  // first pass: pair braces
  const pairStack = [];
  for (let i = 0; i < flat.length; i++) {
    if (flat[i] === '{') pairStack.push(i);
    else if (flat[i] === '}' && pairStack.length) closeOf.set(pairStack.pop(), i);
  }
  for (let i = 0; i < flat.length && w < wanted.length; i++) {
    while (w < wanted.length && wanted[w] === i) { res.set(i, stack.length ? (closeOf.get(stack[stack.length - 1]) ?? flat.length) : flat.length); w++; }
    if (flat[i] === '{') stack.push(i);
    else if (flat[i] === '}') stack.pop();
  }
  for (; w < wanted.length; w++) res.set(wanted[w], flat.length);
  return res;
}

export function shannonEntropy(s) {
  if (!s) return 0;
  const freq = new Map();
  for (const ch of s) freq.set(ch, (freq.get(ch) || 0) + 1);
  let h = 0;
  for (const v of freq.values()) { const p = v / s.length; h -= p * Math.log2(p); }
  return h;
}
