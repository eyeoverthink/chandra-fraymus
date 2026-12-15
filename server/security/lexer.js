// Small lexical helpers for the security scanner: comment stripping, a string/regex mask, balanced-bracket search and
// statement ends. No parser dependency: the scanner is a taint-ish pattern engine, not a compiler, and it must run on
// JavaScript and TypeScript alike. Everything here is pure and works on one file's text.

// Character classes by code (round 21b, speed: the old per-character regex tests and the per-character string array
// were the scanner's top cost on real code). Same semantics as /\s/ and /[\w$]/.
const isWordCode = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36;
const isSpaceCode = (c) => c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
const REGEX_PREV_CODES = new Set([...'(,=:[!&|?{};+-*%<>~^'].map(ch => ch.charCodeAt(0)));
const KEYWORD_BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do']);
const blankRun = (s, ch) => s.replace(/[^\n]/g, ch);

/**
 * Prepare a file's text.
 *  code : text with comments replaced by spaces (same length, same newlines)
 *  mask : Uint8Array, 1 where the character sits inside a string / template text / regex literal (0 for `${...}` code)
 *  flat : code with every masked character replaced by '_' (newlines kept) so identifier tests never see string text
 * Round 21b: one pass over char codes; comments and masked runs are recorded as ranges and the two strings are built
 * from slices (the result is identical to the old per-character version, which a test compares).
 */
export function prepare(text) {
  const n = text.length;
  const mask = new Uint8Array(n);
  const comments = [];        // [start, end) ranges blanked to spaces (newlines kept)
  const stack = [];           // 'tpl' | { depth }
  let i = 0;
  let lastSig = -1;           // char code of the last significant (non-space) character in code state; -1 = none
  let wordStart = -1, wordEnd = -1; // the last word (lastWord) as a range; -1 = ''
  while (i < n) {
    const c = text.charCodeAt(i);
    const top = stack.length ? stack[stack.length - 1] : null;
    if (top === 'tpl') {
      if (c === 92) { mask[i] = 1; if (i + 1 < n) mask[i + 1] = 1; i += 2; continue; }                 // backslash
      if (c === 96) { mask[i] = 1; stack.pop(); lastSig = 96; i++; continue; }                          // `
      if (c === 36 && text.charCodeAt(i + 1) === 123) { stack.push({ depth: 1 }); i += 2; lastSig = 123; wordStart = -1; continue; } // ${
      mask[i] = 1; i++; continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 47) { const s = i; while (i < n && text.charCodeAt(i) !== 10) i++; comments.push(s, i); continue; }
    if (c === 47 && text.charCodeAt(i + 1) === 42) {
      const s = i; i += 2;
      while (i < n && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) i++;
      if (i < n) i += 2;
      comments.push(s, Math.min(i, n));
      continue;
    }
    if (c === 34 || c === 39) {
      mask[i] = 1; i++;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d === c || d === 10) break;
        if (d === 92 && i + 1 < n) { mask[i] = 1; mask[i + 1] = 1; i += 2; continue; }
        mask[i] = 1; i++;
      }
      if (i < n && text.charCodeAt(i) === c) { mask[i] = 1; i++; }
      lastSig = c; wordStart = -1;
      continue;
    }
    if (c === 96) { mask[i] = 1; stack.push('tpl'); i++; continue; }
    if (c === 47 && (lastSig === -1 || REGEX_PREV_CODES.has(lastSig) || (wordStart >= 0 && KEYWORD_BEFORE_REGEX.has(text.slice(wordStart, wordEnd + 1))))) {
      // regex literal: scan to the closing slash on the same line, honouring escapes and [] classes
      let j = i + 1; let inClass = false; let ok = false;
      while (j < n) {
        const d = text.charCodeAt(j);
        if (d === 10) break;
        if (d === 92) { j += 2; continue; }
        if (d === 91) inClass = true; else if (d === 93) inClass = false;
        else if (d === 47 && !inClass) { ok = true; break; }
        j++;
      }
      if (ok) {
        j++;
        while (j < n) { const d = text.charCodeAt(j); if (d >= 97 && d <= 122) j++; else break; }
        for (let k = i; k < j; k++) mask[k] = 1;
        i = j; lastSig = 41; wordStart = -1;
        continue;
      }
    }
    if (top) {
      if (c === 123) top.depth++;
      else if (c === 125) { top.depth--; if (top.depth === 0) { stack.pop(); i++; lastSig = 125; continue; } }
    }
    if (!isSpaceCode(c)) {
      if (isWordCode(c)) {
        if (!(i > 0 && isWordCode(text.charCodeAt(i - 1)) && lastSig !== -1 && isWordCode(lastSig) && wordStart >= 0)) wordStart = i;
        wordEnd = i;
      } else wordStart = -1;
      lastSig = c;
    }
    i++;
  }
  let code = text;
  if (comments.length) {
    const parts = []; let prev = 0;
    for (let k = 0; k < comments.length; k += 2) { const a = comments[k], b = comments[k + 1]; if (a > prev) parts.push(text.slice(prev, a)); parts.push(blankRun(text.slice(a, b), ' ')); prev = b; }
    if (prev < n) parts.push(text.slice(prev));
    code = parts.join('');
  }
  const fparts = []; let prev = 0; let k = 0;
  while (k < n) {
    if (!mask[k]) { k++; continue; }
    let e = k + 1; while (e < n && mask[e]) e++;
    if (k > prev) fparts.push(code.slice(prev, k));
    fparts.push(blankRun(code.slice(k, e), '_'));
    prev = k = e;
  }
  const flat = fparts.length ? (prev < n ? (fparts.push(code.slice(prev)), fparts.join('')) : fparts.join('')) : code;
  return { code, mask, flat };
}

/**
 * Round 21b (memory): a copy of a short string cut out of a whole file. V8 keeps a slice of 13+ characters as a view of
 * its parent, so an identifier kept in an index (a Map key, a callee name) held the whole flattened file alive: about
 * 150 MB on a 5,000-file repository. Names and callees that outlive the file pass through here.
 */
export const own = (s) => (typeof s === "string" && s.length >= 13 ? s.split("").join("") : s);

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
