// Own-test strength gate for the app builder (gauntlet R8 app, 2026-12-08, fix P3).
//
// The r8 bench accepted ONE model-written test where the ledger spec asked for five, and the money bugs it would have caught
// (idempotent replay, string/zero/negative amounts) reached the hidden tests unseen. This module reads the spec's "Tests:"
// item (inline, comma/semicolon separated, or bulleted/numbered lines under it), reads the project's own test files, and
// says which required bullets have no test case of their own and which test cases do not exercise the app at all.
//
// It is a static check of the test SOURCE (no code is run): a test case is `test('name', ...)` / `it('name', ...)`; it
// covers a bullet when its name shares a keyword with the bullet and its name + body hold at least half of the bullet's
// keywords (a status code the bullet names must appear); each bullet needs a test case of its own (one-to-one matching).
// A test case "exercises the app" when its body calls fetch / http.request, a function imported from the project, or a
// top-level helper that does; and it must hold at least one assertion on something other than literals. Pure functions.
import path from 'node:path';
import * as fs from 'node:fs/promises';

// The examples the builder's own starters write: generic, never counted as covering a spec bullet.
import { isStarterExampleTest } from './app-starter.js';

export const STARTER_EXAMPLE_TESTS = new Set(['an unknown route is 404 with a JSON error', 'hello greets by name']);

const STOP = new Set(('a an the and or but nor of to in on at by for from with without into onto over under than then that this these those it its is are be been '
  + 'being was were will would can could should may might must do does did done has have had having get gets got returns return returned reply replies '
  + 'test tests tested testing case cases same also only just when while who which what where there their they them '
  + 'one each every any all some other another more most less least not no yes via per as if so such right rest after before using use uses used').split(/\s+/));
// "only" and "all" carry meaning in some bullets ("only admin deletes") but appear everywhere; the other words do the work.

/** Lowercase word tokens of a text, camelCase split ("statusCode" -> status, code). */
function words(text) {
  return String(text ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
/** A crude stem: numbers stay whole; words keep their first 5 letters (plural s dropped first). */
function stem(word) {
  if (/^\d+$/.test(word)) return word;
  const w = word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
  return w.length > 5 ? w.slice(0, 5) : w;
}
/** The keyword stems of a bullet: no stop words, words of 3+ letters, and 3-digit numbers (status codes). */
export function bulletKeywords(text) {
  const out = new Set();
  for (const w of words(text)) {
    if (/^\d+$/.test(w)) { if (w.length === 3) out.add(w); continue; }
    if (w.length < 3 || STOP.has(w)) continue;
    out.add(stem(w));
  }
  return [...out];
}
const stems = text => new Set(words(text).map(stem));

const BULLET = /^\s*(?:[-*•]|\(?[a-z]\)|[a-z]\.|\(?\d+\)|\d+\.)\s+(.*)$/i;
const TESTS_HEAD = /^\s*(?:(?:\d+[.)]|[-*•])\s*)?(?:(?:own|unit|required)\s+)?tests?(?:\s+cases?)?(?:\s*\([^)]*\))?\s*:\s*(.*)$/i;
const ID_PREFIX = /^\s*\[?([A-Z]{1,4}-?\d{1,3})\]?\s*[:.)-]\s*/;

/** Split an inline list on commas/semicolons that are not inside brackets or quotes. */
function splitInline(text) {
  const parts = []; let depth = 0, quote = null, cur = '';
  for (const ch of String(text)) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    if ((ch === ',' || ch === ';') && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}
const clean = text => String(text).trim().replace(/^(?:and|or)\s+/i, '').replace(/[.;,]+$/, '').trim();

/**
 * The spec's required test bullets: [{ n, id, text, keywords }]. Reads every "Tests:" item (e.g. "4. Tests: a, b, c." or
 * "Tests:" followed by "- a" / "1. a" lines). Empty when the spec has no such item (the gate is then off).
 */
export function specTestRequirements(spec) {
  const lines = String(spec ?? '').replace(/\r\n?/g, '\n').split('\n');
  const texts = [];
  for (let i = 0; i < lines.length; i++) {
    const head = TESTS_HEAD.exec(lines[i]);
    if (!head) continue;
    const inline = head[1].trim();
    if (inline) texts.push(...splitInline(inline));
    let indent = null;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) { if (texts.length) break; continue; }
      const bullet = BULLET.exec(line);
      if (!bullet) break;
      const here = /^\s*/.exec(line)[0].length;
      // a numbered line after an inline list is the spec's next item, not a test bullet (unless indented); so is a
      // line indented less than the first bullet
      if (inline && /^\s*\(?\d+[.)]/.test(line) && here < 2) break;
      if (indent !== null && here < indent) break;
      indent ??= here;
      texts.push(bullet[1]);
      i = j;
    }
  }
  const out = [];
  for (const raw of texts) {
    let text = clean(raw);
    if (text.length < 3) continue;
    const id = ID_PREFIX.exec(text)?.[1] ?? null;
    if (id) text = text.replace(ID_PREFIX, '').trim();
    out.push({ n: out.length + 1, id, text: text.slice(0, 300), keywords: bulletKeywords(text) });
  }
  return out;
}

// ── 2026-12-10: rule clauses the listed tests never exercise ────────────────────────────────────────────
// qwen3-coder:30b csv-import (bench, master c28bacf): own tests 5/5 green, hidden 5/7. The spec's rules said "age an integer
// 0-130" and "email unique (also across earlier imports)"; its Tests item only asked for "a bad age" and "a duplicate email"
// in one file, so the model never tested the range edges or a second import, and both hidden tests failed. A rule clause
// that carries a constraint (a parenthesis, a numeric range, unique / exactly / integer / at most / at least) and that no
// listed test bullet already covers becomes a required test of its own (at most MAX_RULE_TESTS, so a long spec does not
// turn into a test-writing marathon inside the bench's time).
export const MAX_RULE_TESTS = 4;
const GENERIC_RULE_WORDS = new Set(['integ', 'other', 'uniqu', 'exact', 'least', 'most', 'posit', 'negat', 'zero', 'first', 'else', 'requi', 'numbe', 'whole',
  'maxim', 'minim', 'betwe', 'need', 'otherwise', 'unknown', 'unkno', 'empty', 'faile', 'error', 'statu', 'code', 'retur', 'route', 'post', 'get', 'put', 'patch', 'delet']);
// 4xx / 5xx status codes are generic too; other numbers ("0-130") are the rule's content
const isGenericRuleWord = k => GENERIC_RULE_WORDS.has(k) || /^[45]\d\d$/.test(k);
// a parenthesis counts only when it states a rule (a status code, otherwise / else / if, also / across, only / unique,
// non- / negative / zero / first), not a label like "(admin)" or "(random hex)"
const CONSTRAINT = /\((?=[^)]*(?:\b[45]\d\d\b|\botherwise\b|\belse\b|\bif\b|\balso\b|\bacross\b|\bonly\b|\bunique\b|\bnon-|\bnegative\b|\bzero\b|\bfirst\b))[^)]{3,}\)|\b\d+\s*[-–]\s*\d+\b|\bbetween\s+\d+\s+and\s+\d+\b|\b(?:unique|exactly|integer|whole number|at most|at least|no more than|no fewer than|max(?:imum)?|min(?:imum)?)\b/i;
const SETUP = /\b(?:node(?:\.js)?\s*\d|node\.js|package\.json|export|exports|module|import|listen|listening|packages?|built-in|in memory|memory|port|http\.server|createapp|scripts?)\b/i;
/** Rule clauses (from the numbered items other than "Tests:") that carry a constraint no test bullet covers. */
export function specRuleRequirements(spec, bullets = specTestRequirements(spec)) {
  const out = [];
  for (const item of numberedRequirements(spec)) {
    for (const sentence of item.text.split(/(?<=[.:])\s+/)) {
      for (const raw of splitInline(sentence)) {
        const text = clean(raw).replace(/^(?:validation per row|rules?|each row|per row)\s*:\s*/i, '');
        if (text.length < 6 || !CONSTRAINT.test(text) || SETUP.test(text)) continue;
        const keywords = bulletKeywords(text);
        if (keywords.length < 3) continue;
        // already a listed bullet's (or an earlier rule's) job when most of its CONTENT words are there: the constraint
        // vocabulary ("integer", "400", "otherwise", "unique") is shared by every rule and says nothing about which field
        const content = keywords.filter(k => !isGenericRuleWord(k));
        if (!content.length) continue;
        const covered = [...bullets, ...out].some(b => content.filter(k => b.keywords.includes(k)).length >= Math.ceil(content.length * 0.6));
        if (covered) continue;
        out.push({ n: 0, id: `R${out.length + 1}`, text: `${text.slice(0, 280)} (edge cases)`, keywords, rule: true });
        if (out.length >= MAX_RULE_TESTS) return out;
      }
    }
  }
  return out;
}
/** What the own-test gate requires: the spec's "Tests:" bullets and (only when there is such an item) its uncovered rule clauses. */
export function specRequirements(spec) {
  const bullets = specTestRequirements(spec);
  if (!bullets.length) return bullets;
  return [...bullets, ...specRuleRequirements(spec, bullets)].map((r, i) => ({ ...r, n: i + 1 }));
}

// ── test source scanning ─────────────────────────────────────────────────────────────────────────────────────────────

/** Index of the bracket closing the one at `open` (( [ {), skipping strings, templates, comments and regex literals; -1. */
export function matchBracket(src, open) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const stack = [pairs[src[open]]];
  if (!stack[0]) return -1;
  let prev = src[open];
  for (let i = open + 1; i < src.length; i++) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); if (nl < 0) return -1; i = nl; continue; }
    if (ch === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i + 2); if (end < 0) return -1; i = end + 1; continue; }
    if (ch === '"' || ch === "'") { i = skipString(src, i, ch); if (i < 0) return -1; prev = ch; continue; }
    if (ch === '`') { i = skipTemplate(src, i); if (i < 0) return -1; prev = ch; continue; }
    if (ch === '/' && /[(,=:[!&|?{};+\-*%<>~^]/.test(prev)) { i = skipRegex(src, i); if (i < 0) return -1; prev = '/'; continue; }
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === ')' || ch === ']' || ch === '}') { if (stack.pop() !== ch) return -1; if (!stack.length) return i; }
    if (!/\s/.test(ch)) prev = ch;
  }
  return -1;
}
function skipString(src, i, q) {
  for (let k = i + 1; k < src.length; k++) { if (src[k] === '\\') { k++; continue; } if (src[k] === q) return k; if (src[k] === '\n') return k; }
  return -1;
}
function skipTemplate(src, i) {
  for (let k = i + 1; k < src.length; k++) {
    if (src[k] === '\\') { k++; continue; }
    if (src[k] === '`') return k;
    if (src[k] === '$' && src[k + 1] === '{') { const end = matchBracket(src, k + 1); if (end < 0) return -1; k = end; }
  }
  return -1;
}
function skipRegex(src, i) {
  let inClass = false;
  for (let k = i + 1; k < src.length; k++) {
    const ch = src[k];
    if (ch === '\\') { k++; continue; }
    if (ch === '\n') return k;
    if (ch === '[') inClass = true; else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) { while (/[a-z]/i.test(src[k + 1] ?? '')) k++; return k; }
  }
  return -1;
}
/** The string literal at the start of `text` (after spaces), or null. */
function leadingString(text) {
  const m = /^\s*(['"`])/.exec(text);
  if (!m) return null;
  const start = m[0].length - 1, end = m[1] === '`' ? skipTemplate(text, start) : skipString(text, start, m[1]);
  return end > start ? text.slice(start + 1, end) : null;
}
const stripLiterals = text => String(text).replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, '""').replace(/\b\d+(?:\.\d+)?\b/g, '0');

/** Names a test file brings in from the project (relative imports), and top-level helpers/values that reach the app. */
export function appTouchingNames(src) {
  const names = new Set();
  for (const m of src.matchAll(/import\s+([^'";]+?)\s+from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const clause = m[1];
    for (const n of clause.replace(/[{}]/g, ',').split(',')) {
      const name = n.trim().replace(/^\*\s+as\s+/, '').split(/\s+as\s+/).pop()?.trim();
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  for (const m of src.matchAll(/(?:const|let|var)\s+\{([^}]+)\}\s*=\s*await\s+import\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]/g))
    for (const n of m[1].split(',')) { const name = n.split(':').pop().trim(); if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name); }
  // top-level definitions: function f(...) {...}, const f = (...) => ..., const x = <expr>;
  const defs = [];
  // the body of a function whose parameter list opens at `paren` (skips destructured defaults such as { body } = {},
  // which an earlier version took for the body: R8 P3 bench run 2, every call() helper looked like it never fetched)
  const bodyAfterParams = (paren, start) => {
    const closeParams = matchBracket(src, paren);
    if (closeParams < 0) return src.slice(start, start + 400);
    const rest = src.slice(closeParams + 1);
    const arrow = /^\s*=>\s*/.exec(rest), lead = /^\s*/.exec(rest)[0].length;
    const at = closeParams + 1 + (arrow ? arrow[0].length : lead);
    if (src[at] === '{') { const close = matchBracket(src, at); return src.slice(start, close > 0 ? close + 1 : at + 400); }
    const nl = src.indexOf('\n', at);
    return src.slice(start, nl < 0 ? src.length : nl);
  };
  for (const m of src.matchAll(/^(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/gm))
    defs.push({ name: m[1], body: bodyAfterParams(m.index + m[0].length - 1, m.index) });
  for (const m of src.matchAll(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/gm)) {
    const from = m.index + m[0].length;
    const fn = /^(?:async\s*)?(?:function\s*\*?\s*[\w$]*\s*)?\(/.exec(src.slice(from));
    if (fn) { defs.push({ name: m[1], body: bodyAfterParams(from + fn[0].length - 1, from) }); continue; }
    let end = src.indexOf('\n', from);
    const firstBrace = src.slice(from, end < 0 ? undefined : end).search(/[({[]/);
    if (firstBrace >= 0) { const close = matchBracket(src, from + firstBrace); if (close > 0) end = Math.max(end, src.indexOf('\n', close) < 0 ? src.length : src.indexOf('\n', close)); }
    defs.push({ name: m[1], body: src.slice(from, end < 0 ? src.length : end) });
  }
  names.asserting = new Set(defs.filter(d => /\bassert\b|\bexpect\s*\(/.test(d.body)).map(d => d.name));
  const reaches = body => /\bfetch\s*\(|\bhttp\.(?:request|get)\s*\(|\brequest\s*\(/.test(body) || [...names].some(n => new RegExp(`(?<![\\w$.])${n.replace(/\$/g, '\\$')}\\b`).test(body));
  for (let round = 0; round < 4; round++) {
    let grew = false;
    for (const d of defs) if (!names.has(d.name) && reaches(d.body)) { names.add(d.name); grew = true; }
    if (!grew) break;
  }
  return names;
}

/** The test cases of one test file: [{ name, body, skipped }]. */
export function testCasesIn(src) {
  const out = [];
  for (const m of String(src).matchAll(/(?<![\w$.])(test|it)(\.(?:skip|todo|only))?\s*\(/g)) {
    const open = m.index + m[0].length - 1, close = matchBracket(src, open);
    const inner = src.slice(open + 1, close > 0 ? close : Math.min(src.length, open + 4000));
    const name = leadingString(inner);
    if (name === null) continue;
    const skipped = m[2] === '.skip' || m[2] === '.todo' || /^\s*(['"`])[\s\S]*?\1\s*,\s*\{[^}]*\b(?:skip|todo)\s*:\s*(?!false)/.test(inner);
    out.push({ name: name.replace(/\s+/g, ' ').trim(), body: inner, skipped });
  }
  return out;
}

/** Does a test body call the app and assert something real? { exercises, asserts }. */
export function testStrength(body, touching) {
  const code = String(body);
  const calls = /\bfetch\s*\(|\bhttp\.(?:request|get)\s*\(|\brequest\s*\(/.test(code)
    || [...touching].some(n => new RegExp(`(?<![\\w$.])${n.replace(/\$/g, '\\$')}\\s*(?:\\(|\\.\\s*[A-Za-z_$][\\w$]*\\s*\\()`).test(code));
  let asserts = false;
  for (const m of code.matchAll(/\b(?:assert(?:\.[A-Za-z]+)?|expect)\s*\(/g)) {
    const open = m.index + m[0].length - 1, close = matchBracket(code, open);
    const args = stripLiterals(code.slice(open + 1, close > 0 ? close : open + 300));
    if (/[A-Za-z_$][\w$]*/.test(args.replace(/\b(?:true|false|null|undefined|NaN|Infinity)\b/g, ''))) { asserts = true; break; }
  }
  // a test that calls a top-level helper which asserts inside it (e.g. expectStatus(res, 409)) asserts too
  if (!asserts && [...(touching.asserting ?? [])].some(n => new RegExp(`(?<![\\w$.])${n.replace(/\$/g, '\\$')}\\s*\\(`).test(code))) asserts = true;
  return { exercises: calls, asserts };
}

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/.+\.[cm]?[jt]s$|\.(?:test|spec)\.[cm]?[jt]s$/i;
/** The project's own test files (relative paths, sorted), never node_modules/.git/.test-tmp. */
export async function ownTestFiles(cwd, { limit = 40 } = {}) {
  const out = [];
  async function walk(dir, rel, depth) {
    if (depth > 6 || out.length >= limit) return;
    let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (['node_modules', '.git', '.test-tmp'].includes(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r, depth + 1);
      else if (e.isFile() && TEST_FILE.test(r)) out.push(r);
    }
  }
  await walk(cwd, '', 0);
  return out.sort();
}

/** Greedy-with-augmenting-paths bipartite matching: bullet index -> test index (each test covers one bullet). */
function matchBullets(candidates, testCount) {
  const owner = new Array(testCount).fill(-1);
  const assign = (b, seen) => {
    for (const t of candidates[b]) {
      if (seen.has(t)) continue;
      seen.add(t);
      if (owner[t] < 0 || assign(owner[t], seen)) { owner[t] = b; return true; }
    }
    return false;
  };
  for (let b = 0; b < candidates.length; b++) assign(b, new Set());
  const byBullet = new Array(candidates.length).fill(-1);
  owner.forEach((b, t) => { if (b >= 0) byBullet[b] = t; });
  return byBullet;
}

/** Does test case t cover bullet b? */
export function covers(bullet, testCase) {
  if (bullet.id && new RegExp(`\\b${bullet.id.replace(/-/g, '-?')}\\b`, 'i').test(testCase.name)) return true;
  const k = bullet.keywords;
  if (!k.length) return true;
  const nameS = stems(testCase.name), allS = new Set([...nameS, ...stems(testCase.body)]);
  const nameHits = k.filter(w => nameS.has(w)).length, allHits = k.filter(w => allS.has(w)).length;
  const codes = k.filter(w => /^\d{3}$/.test(w));
  if (codes.some(c => !allS.has(c))) return false;
  return nameHits >= 1 && allHits >= Math.ceil(k.length * 0.5);
}

/**
 * The gate over a set of test sources: { required, tests, covered:[{n,text,test}], missing:[{n,text}], weak:[{file,name,why}], ok }.
 * sources: [{ file, content }]. Builder example tests are listed but never cover a bullet.
 */
export function ownTestGate(requirements, sources) {
  const cases = [];
  for (const { file, content } of sources) {
    const touching = appTouchingNames(String(content));
    for (const c of testCasesIn(String(content))) {
      if (c.skipped) continue;
      cases.push({ file, ...c, example: isStarterExampleTest(c.name), ...testStrength(c.body, touching) });
    }
  }
  const weak = cases.filter(c => !c.exercises || !c.asserts).map(c => ({ file: c.file, name: c.name.slice(0, 160), why: !c.exercises ? 'does not call the app (no fetch / http request / call of a project function)' : 'asserts nothing but literals' }));
  const usable = cases.map((c, i) => ({ c, i })).filter(({ c }) => !c.example && c.exercises && c.asserts);
  const candidates = requirements.map(b => usable.filter(({ c }) => covers(b, c)).map(({ i }) => i));
  const byBullet = matchBullets(candidates, cases.length);
  const covered = [], missing = [];
  requirements.forEach((b, i) => { if (byBullet[i] >= 0) covered.push({ n: b.n, text: b.text, test: cases[byBullet[i]].name.slice(0, 160) }); else missing.push({ n: b.n, ...(b.id ? { id: b.id } : {}), text: b.text }); });
  return { required: requirements.length, tests: cases.length, counted: usable.length, covered, missing, weak, ok: missing.length === 0 && weak.length === 0 };
}

/** Read the project's own test files and run the gate. */
export async function checkOwnTests(cwd, spec, { requirements = specRequirements(spec) } = {}) {
  if (!requirements.length) return { required: 0, ok: true, skipped: 'the spec has no "Tests:" item' };
  const files = await ownTestFiles(cwd);
  const sources = [];
  for (const file of files) { try { sources.push({ file, content: await fs.readFile(path.join(cwd, ...file.split('/')), 'utf8') }); } catch { /* gone */ } }
  return { ...ownTestGate(requirements, sources), files };
}

/** The builder's problems for a failed gate: one per missing bullet, one per weak test (the next attempt sees these). */
export function ownTestProblems(gate, { testFile = 'test/app.test.js' } = {}) {
  if (!gate || gate.ok) return [];
  const file = gate.files?.[0] ?? testFile;
  const out = [];
  if (gate.missing.length) out.push(`own tests cover ${gate.covered.length} of the spec's ${gate.required} required test bullets (${gate.counted} usable test case${gate.counted === 1 ? '' : 's'} in ${gate.files?.length ? gate.files.join(', ') : 'test/'}); add ONE test() per missing bullet to ${file}`);
  for (const m of gate.missing) out.push(`${file} has no test for required bullet ${m.n}: "${m.text}" — add test('${m.text.replace(/'/g, '')}', async () => { ... }) that calls the app over HTTP (fetch) and asserts the reply`);
  for (const w of gate.weak.slice(0, 4)) out.push(`${w.file}: test "${w.name}" ${w.why}; make it call the app and assert on the reply`);
  return out;
}

/** The lines a tests milestone's prompt carries about the required tests. */
export function requiredTestsNote(requirements) {
  if (!requirements?.length) return '';
  return `REQUIRED OWN TESTS (the builder checks this: at least one test() per line below, named after it, each calling the app over HTTP and asserting the reply; a milestone without them fails):\n${requirements.map(r => `${r.n}. ${r.text}`).join('\n')}`;
}

// ── R10 P4: at least one own test per numbered requirement ───────────────────────────────────────────────────────────
// Complements the per-bullet gate above (which only runs when the spec has a "Tests:" item and judges WHAT is tested):
// this one only counts. A spec that lists N numbered requirements needs at least N own test cases before the build may
// end "completed" (r9 bench: csv-import 0/1 own tests; a 1-test app "passed" its own run).

/** The spec's numbered requirements ("1. …", "2) …" at the start of a line), the "Tests:" item itself excluded. */
export function numberedRequirements(spec) {
  const out = [];
  for (const line of String(spec ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^\s{0,3}\(?(\d{1,2})[.)]\s+(\S.*)$/.exec(line);
    if (!m || /^(?:\*\*)?tests?\b/i.test(m[2])) continue;
    out.push({ n: Number(m[1]), text: m[2].trim().slice(0, 300) });
  }
  return out;
}

/** The project's own test cases (skipped ones and the builder's examples left out): { tests, examples, files }. */
export async function countOwnTests(cwd) {
  const files = await ownTestFiles(cwd);
  let tests = 0, examples = 0;
  for (const file of files) {
    let src; try { src = await fs.readFile(path.join(cwd, ...file.split('/')), 'utf8'); } catch { continue; }
    for (const c of testCasesIn(src)) { if (c.skipped) continue; if (isStarterExampleTest(c.name)) examples++; else tests++; }
  }
  return { tests, examples, files };
}

/**
 * Does the project have enough own tests for the spec? `runCount` is the number of tests the last run reported (a test
 * written in a loop is one source case but several runs). { required, tests, ok }.
 */
export function ownTestCountGate(spec, { tests = 0, examples = 0 } = {}, runCount = null) {
  const required = numberedRequirements(spec).length;
  const have = Math.max(tests, Number.isFinite(runCount) ? runCount - examples : 0);
  return { required, tests: have, ok: required === 0 || have >= required };
}
