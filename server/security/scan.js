// security.scan: walk a folder, run the rules, return findings + SARIF 2.1.0 + a short human summary.
// Read-only: it opens files for reading, never writes, never executes scanned code, never makes a network call.
// (The optional Semgrep wrapper runs only a semgrep binary that is already installed and only when asked.)
import { readdirSync, lstatSync, readFileSync, existsSync, openSync, readSync, closeSync } from 'node:fs';
import { join, relative, sep, resolve, extname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { analyzeSource, analyzeConfig } from './analyze.js';
import { buildAuthModel, gateBehaviour, credentialGate } from './auth-model.js';
import { scanDependencies } from './deps.js';
import { toSarif } from './sarif.js';
import { RULE_BY_ID, SEVERITY_ORDER } from './rules.js';
import { likelySafe, isLikelySafe } from './tier.js';

export const SCANNER_VERSION = '1.3.0';
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const CONFIG_EXT = new Set(['.yml', '.yaml', '.env', '.properties', '.ini']);
// markup whose <script> blocks are scanned (the rest of the file is blanked, so lines stay where they are)
const MARKUP_EXT = new Set(['.vue', '.html', '.htm', '.svelte']);
// Round 18 (auditor): folders and file types used to vanish with a bare count, and a first-party src/vendor/ was never
// read. Now nothing the scanner sees disappears silently: every file it does not analyse is named in result.skipped
// with the reason, in the notes, the summary, SARIF toolExecutionNotifications and the dashboard.
//  - third-party trees (node_modules and the like) are not walked; the folder itself is named;
//  - test, build-output and user-excluded folders are walked and every code file in them is named;
//  - vendor/ is scanned like any other folder (a real vendored library is ranked by vendoredReason, never dropped).
const THIRD_PARTY_DIRS = new Map([
  ['node_modules', 'third-party dependency tree (installed packages): not walked; the lock file is checked against the advisory snapshot instead'],
  ['bower_components', 'third-party dependency tree (bower): not walked'], ['jspm_packages', 'third-party dependency tree (jspm): not walked'],
  ['.pnpm-store', 'third-party dependency tree (pnpm store): not walked'], ['.yarn', 'third-party dependency tree (yarn cache): not walked'],
  ['.venv', 'third-party dependency tree (Python virtualenv): not walked'], ['venv', 'third-party dependency tree (Python virtualenv): not walked'],
  ['__pycache__', 'compiled Python cache: not walked'], ['.git', 'version-control data, not source: not walked'], ['.hg', 'version-control data, not source: not walked'],
  ['.svn', 'version-control data, not source: not walked'], ['.claude', 'agent tool folder (settings and worktree copies of the repository): not walked'],
]);
const GENERATED_DIRS = new Set(['dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.cache', '.turbo', '.output', '.svelte-kit']);
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'fixtures', '__fixtures__', 'cypress', 'e2e', '__mocks__', 'playwright']);
const MAX_BYTES = 1_500_000;
const MAX_SKIP_LIST = 5000;
const JS_SHEBANG = /^#!.*\b(?:node|nodejs|deno|bun|ts-node|tsx|zx)\b/;

function globToRegex(g) {
  const s = g.replace(/\\/g, '/').replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '(?:.*/)?');
  return new RegExp(`^${s}(?:/.*)?$`);
}
function makeExcluder(patterns) {
  const compiled = patterns.map(p => ({ re: globToRegex(p), slash: p.includes('/'), base: globToRegex(p.replace(/^.*\//, '')) }));
  return (rel) => {
    const norm = rel.split(sep).join('/');
    for (const c of compiled) {
      if (c.slash) { if (c.re.test(norm)) return true; }
      else if (norm.split('/').some(seg => c.re.test(seg))) return true;
    }
    return false;
  };
}

const isTestName = (name) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name);
const isMinName = (name) => /[.-]min\.[cm]?js$/.test(name);
const isDtsName = (name) => /\.d\.[cm]?ts$/.test(name);

/**
 * Read a source file as text (review r18): UTF-8 (BOM stripped), UTF-16 LE/BE with a BOM decoded, anything else that
 * is not text (NUL bytes, mostly replacement or control characters) reported as undecodable, never scanned blind.
 */
export function readSource(full) {
  const buf = readFileSync(full);
  let text;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.subarray(2).toString('utf16le');
  else if (buf[0] === 0xfe && buf[1] === 0xff) { const b = Buffer.from(buf.subarray(2)); b.swap16 && b.length % 2 === 0 ? b.swap16() : null; text = b.toString('utf16le'); }
  else text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const sample = text.slice(0, 20000);
  const bad = (sample.match(/[\u0000-\u0008\u000E-\u001F\uFFFD]/g) || []).length;
  if (sample.includes('\u0000') || bad > Math.max(4, sample.length * 0.02)) return { error: 'undecodable: binary or an unknown text encoding (not UTF-8 or UTF-16 with a byte-order mark)' };
  return { text };
}

/** First bytes of a file (for a shebang). */
function head(full, n = 200) {
  let fd; try { fd = openSync(full, 'r'); const b = Buffer.alloc(n); const k = readSync(fd, b, 0, n, 0); return b.subarray(0, k).toString('utf8'); } catch { return ''; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

/**
 * Blank everything in a .vue / .html / .svelte file except the JavaScript inside <script> blocks (and inline
 * on*="..." handlers), keeping every newline, so findings land on the real line. Data blocks (JSON, templates) are blanked.
 */
export function scriptBlocks(text) {
  const out = text.replace(/[^\n]/g, ' ').split('');
  const keep = (from, to) => { for (let i = from; i < to; i++) out[i] = text[i]; };
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi; let m; let blocks = 0;
  while ((m = re.exec(text))) {
    const type = (m[1].match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1] || '';
    if (type && !/^(?:module|text\/javascript|application\/javascript|text\/babel|text\/typescript|application\/typescript|jsx|ts)$/i.test(type)) continue;
    if (/\bsrc\s*=/.test(m[1]) && !m[2].trim()) continue;
    const s = m.index + m[0].indexOf('>') + 1;
    keep(s, s + m[2].length); blocks++;
  }
  // inline handlers: <a onclick="..."> is code too; each one is closed with a semicolon so they stay separate statements
  const ev = /\son[a-z]+\s*=\s*(["'])([^"'\n]*)\1/gi;
  while ((m = ev.exec(text))) { const s = m.index + m[0].indexOf(m[1]) + 1; keep(s, s + m[2].length); if (s + m[2].length < out.length) out[s + m[2].length] = ';'; blocks++; }
  return { text: out.join(''), blocks };
}

/**
 * List the files under root (never follows symlinks or junctions). Returns { files, skipped, stats }: files to analyse,
 * and every file or folder that is not analysed, named, with the reason.
 */
export function listFiles(root, { exclude = [], includeTests = false, maxFiles = 20000 } = {}) {
  const excluded = makeExcluder(exclude);
  const out = []; const skipped = []; let overflow = 0; let stopped = false; // eslint-disable-line no-unused-vars
  const counts = { total: 0, byReason: {}, otherTypes: {}, symlinks: 0, tooLarge: 0, excluded: 0 };
  const skip = (rel, reason, kind = 'file', key = reason) => {
    counts.total++; counts.byReason[key] = (counts.byReason[key] || 0) + 1;
    if (skipped.length < MAX_SKIP_LIST) skipped.push({ file: rel.split(sep).join('/') + (kind === 'dir' ? '/' : ''), reason, kind });
    else overflow++;
  };
  const walk = (dir, inherited) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch (e) { if (dir !== root) skip(relative(root, dir), `folder could not be read (${e.code || e.message})`, 'dir', 'unreadable folder'); return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = join(dir, e.name);
      const rel = relative(root, full);
      let st;
      try { st = lstatSync(full); } catch (err) { skip(rel, `could not be read (${err.code || err.message})`, 'file', 'unreadable'); continue; }
      if (st.isSymbolicLink()) { counts.symlinks++; skip(rel, 'symbolic link or junction: not followed (it may point outside the scanned folder)', 'file', 'symlink'); continue; }
      if (st.isDirectory()) {
        if (THIRD_PARTY_DIRS.has(e.name)) { counts.excluded++; skip(rel, THIRD_PARTY_DIRS.get(e.name), 'dir', 'third-party or tool folder'); continue; }
        let why = inherited;
        if (!why && excluded(rel)) { counts.excluded++; why = { reason: 'excluded by the exclude list given to this scan', key: 'excluded by request' }; }
        if (!why && !includeTests && TEST_DIRS.has(e.name)) why = { reason: `in a test folder (${e.name}/): test code is not shipped; pass includeTests to scan it`, key: 'test folder' };
        if (!why && !includeTests && GENERATED_DIRS.has(e.name)) why = { reason: `in a build-output folder (${e.name}/): generated code; its source is what gets scanned`, key: 'build output' };
        walk(full, why);
        continue;
      }
      if (!st.isFile()) continue;
      const ext = extname(e.name).toLowerCase();
      const isEnv = /^\.env(?:\.|$)/.test(e.name);
      let kind = null;
      if (CODE_EXT.has(ext)) kind = 'code';
      else if (CONFIG_EXT.has(ext) || isEnv) kind = 'config';
      else if (MARKUP_EXT.has(ext)) kind = 'markup';
      else if (!ext) {
        const h = head(full);
        if (JS_SHEBANG.test(h)) kind = 'code';
        else { skip(rel, h.startsWith('#!') ? `script for another interpreter (${h.split('\n')[0].slice(2, 60).trim()}): this scanner reads JavaScript and TypeScript` : 'extensionless file without a JavaScript shebang: not code this scanner reads', 'file', h.startsWith('#!') ? 'other-language script' : 'extensionless, not JavaScript'); continue; }
      } else { counts.otherTypes[ext] = (counts.otherTypes[ext] || 0) + 1; skip(rel, `not a file type this scanner reads (${ext}): JavaScript, TypeScript, script blocks in markup and config files are read`, 'file', 'other file type'); continue; }
      if (inherited) { skip(rel, inherited.reason, 'file', inherited.key); continue; }
      if (excluded(rel)) { counts.excluded++; skip(rel, 'excluded by the exclude list given to this scan', 'file', 'excluded by request'); continue; }
      if (kind === 'code' && !includeTests && isTestName(e.name)) { skip(rel, 'test file (*.test.* / *.spec.*): not shipped; pass includeTests to scan it', 'file', 'test file'); continue; }
      if (kind === 'code' && isDtsName(e.name)) { skip(rel, 'TypeScript declaration file (.d.ts): types only, no runtime code', 'file', 'type declarations'); continue; }
      if (kind === 'code' && isMinName(e.name)) { skip(rel, 'minified bundle (.min.js): one long line the scanner cannot read reliably; scan its readable source', 'file', 'minified bundle'); continue; }
      if (st.size > MAX_BYTES) { counts.tooLarge++; skip(rel, `larger than ${Math.round(MAX_BYTES / 1e6 * 10) / 10} MB: not read`, 'file', 'too large'); continue; }
      // review r18: past the file limit every remaining file is still named, one by one
      if (out.length >= maxFiles) { stopped = true; skip(rel, `file limit of ${maxFiles} reached: not analysed`, 'file', 'file limit reached'); continue; }
      out.push({ full, rel: rel.split(sep).join('/'), config: kind === 'config', markup: kind === 'markup' });
    }
  };
  walk(root, null);
  counts.listed = skipped.length; counts.notListed = overflow;
  return { files: out, skipped, stats: counts };
}

// ---------- precision pass at repo level (r11) ----------

/**
 * A vendored third-party file: under an assets/static/public/third_party folder, very long, with a licence banner,
 * AND named after a known published library whose name also appears in that banner. Review 2026-12-11 (held-out V12):
 * the project's own big bundle (`storefront.js`, "Copyright Acme Corp") matched the old size + banner test, and its
 * DOM XSS was dropped. A file name alone is easy to fake, so the banner must name the library too.
 */
const KNOWN_LIBS = ['three', 'jquery', 'lodash', 'underscore', 'd3', 'chart', 'moment', 'bootstrap', 'angular', 'react', 'react-dom', 'vue', 'backbone',
  'socket.io', 'highlight', 'prism', 'codemirror', 'ace', 'tinymce', 'ckeditor', 'pdf', 'leaflet', 'mapbox-gl', 'popper', 'axios', 'handlebars',
  'mustache', 'knockout', 'ember', 'zepto', 'raphael', 'fabric', 'pixi', 'babylon', 'phaser', 'swiper', 'select2', 'marked', 'showdown',
  'dompurify', 'purify', 'crypto-js', 'forge', 'qrcode', 'hammer', 'gsap', 'anime', 'modernizr', 'core-js', 'zone', 'rxjs', 'jszip', 'papaparse',
  'xlsx', 'quill', 'monaco', 'plotly', 'echarts', 'highcharts', 'cytoscape', 'tween', 'stats'];
export function vendoredReason(rel, text) {
  if (!/(?:^|\/)(?:assets|static|public|third[_-]party|external|vendor)\//i.test(rel)) return null;
  const base = rel.split('/').pop().toLowerCase().replace(/(?:[.-]min)?(?:[.-]v?\d+(?:\.\d+)*)?(?:[.-]min)?\.m?js$/, '');
  const lib = KNOWN_LIBS.find(l => base === l || base === `${l}js`);
  if (!lib) return null;
  const lines = text.split('\n');
  if (lines.length < 2000) return null;
  const banner = lines.slice(0, 30).join('\n');
  // second review (heldout2 V11): "Copyright Acme. All rights reserved." is the project's own code, even in chart.js
  if (!/@license|@author|\bMIT\b|\bBSD\b|Apache|\bISC\b|\bMPL\b/i.test(banner)) return null;
  if (!new RegExp(`(?<![a-z])${lib.replace(/[.]/g, '\\.')}(?:\\.?js)?(?![a-z])`, 'i').test(banner)) return null;
  return `vendored copy of the published library "${lib}" (its licence banner names it, ${lines.length} lines, under a static assets folder): check its upstream version with a dependency checker instead`;
}

/** Why a missing-auth finding is a false positive: a handler named in the route (resolved through the file's imports)
 *  rejects callers without a verified credential (401/403, next(err), throw). */
function handlerSelfChecks(lineText, model, fromFile) {
  const open = lineText.indexOf('(');
  if (open < 0) return null;
  const names = [...new Set([...lineText.slice(open + 1).matchAll(/(?<![\w$])(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)\s*(?:\(|,|\)\s*;?\s*$)/g)].map(m => m[1]))];
  for (const n of names) {
    const d = model.resolveName(n, fromFile);
    if (!d || !d.body) continue;                               // unknown or ambiguous name: no claim
    const gate = gateBehaviour(d.body);
    if (gate) return `the route handler ${n} (${d.file}) rejects callers without a credential: ${gate}`;
  }
  return null;
}
export { credentialGate };

function semgrepAvailable() {
  try { const r = spawnSync('semgrep', ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true }); return r.status === 0 ? r.stdout.trim() : null; } catch { return null; }
}

/**
 * Scan a folder.
 * @param {string} root folder to scan
 * @param {object} [opts] { exclude: string[], includeTests: boolean, semgrep: boolean, deps: boolean, timeBudgetMs }
 */
export function scanRepo(root, opts = {}) {
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const abs = resolve(String(root || '.'));
  if (!existsSync(abs)) throw new Error(`path not found: ${abs}`);
  if (!lstatSync(abs).isDirectory()) throw new Error(`not a folder: ${abs}`);
  const budget = opts.timeBudgetMs ?? 120_000;
  const listed = listFiles(abs, opts);
  const { files } = listed;
  const skipped = [...listed.skipped];
  const skipStats = listed.stats;
  const skipLater = (file, reason, key) => { skipStats.total++; skipStats.byReason[key] = (skipStats.byReason[key] || 0) + 1; if (skipped.length < MAX_SKIP_LIST) skipped.push({ file, reason, kind: 'file' }); else skipStats.notListed++; };
  const notes = [];
  const texts = new Map();
  for (const f of files) {
    if (f.config) { try { const r = readSource(f.full); if (r.error) { skipLater(f.rel, r.error, 'undecodable'); f.unreadable = true; } else f.text = r.text; } catch (e) { skipLater(f.rel, `could not be read (${e.code || e.message})`, 'unreadable'); f.unreadable = true; } continue; }
    let text; try { const r = readSource(f.full); if (r.error) { skipLater(f.rel, r.error, 'undecodable'); f.unreadable = true; continue; } text = r.text; } catch (e) { skipLater(f.rel, `could not be read (${e.code || e.message})`, 'unreadable'); f.unreadable = true; continue; }
    if (f.markup) {
      const sb = scriptBlocks(text);
      if (!sb.blocks) { skipLater(f.rel, 'markup file with no <script> block or inline handler: nothing to scan', 'markup without script'); f.noScript = true; continue; }
      text = sb.text;
    }
    texts.set(f.rel, text);
  }
  // repo-level auth model: which functions are gates (by what they do), which routers are mounted where, behind what
  const authModel = buildAuthModel(texts, { deadline: started + Math.max(50, budget * 0.6) });
  if (authModel.incomplete.length) notes.push(`auth model: time budget share reached before indexing ${authModel.incomplete.length} file(s) (${authModel.incomplete.slice(0, 5).join(', ')}${authModel.incomplete.length > 5 ? ', …' : ''}); middleware defined there is judged by its name only`);
  const findings = [];
  let analysed = 0; let failures = 0; let timedOut = false;
  const scannedFiles = []; // files actually analysed: a stored finding outside them is not "gone", just not looked at
  for (const f of files) {
    if (f.unreadable || f.noScript) continue;
    if (timedOut || Date.now() - started > budget) { timedOut = true; skipLater(f.rel, `time budget of ${budget} ms reached before this file was analysed`, 'time budget reached'); continue; }
    const text = f.config ? f.text : texts.get(f.rel);
    if (text === undefined) continue;
    try {
      const list = f.config ? analyzeConfig(f.rel, text) : analyzeSource(f.rel, text, { auth: authModel, deadline: started + budget });
      const vendored = f.config ? null : vendoredReason(f.rel, text);
      // second review ruling: a vendored file's findings are listed, in the likely-safe tier, never dropped
      for (const x of list) findings.push(vendored ? likelySafe({ ...x, file: f.rel }, vendored) : { ...x, file: f.rel });
      analysed++; scannedFiles.push(f.rel);
    } catch (e) {
      if (e.code === 'SCAN_BUDGET') { timedOut = true; skipLater(f.rel, `time budget of ${budget} ms reached while this file was analysed: not analysed`, 'time budget reached'); continue; }
      failures++; notes.push(`${f.rel}: analysis failed (${e.message})`); skipLater(f.rel, `analysis failed (${e.message.slice(0, 120)})`, 'analysis failed');
    }
  }
  // missing-auth: a handler defined in another scanned file that checks the caller itself is not a gap
  if (findings.some(f => f.ruleId === 'express/missing-auth')) {
    for (let i = findings.length - 1; i >= 0; i--) {
      const f = findings[i];
      if (f.ruleId !== 'express/missing-auth' || isLikelySafe(f)) continue;
      const src = texts.get(f.file); if (!src) continue;
      const lineText = src.split('\n')[f.line - 1] || '';
      const why = handlerSelfChecks(lineText, authModel, f.file);
      if (why) findings[i] = likelySafe(f, why);
    }
  }
  if (timedOut) notes.push(`time budget of ${budget} ms reached after ${analysed} of ${files.length} files`);
  let depsInfo = { findings: [], skipped: 'dependency check off' };
  if (opts.deps !== false) {
    depsInfo = scanDependencies(abs);
    findings.push(...depsInfo.findings);
    for (const d of depsInfo.findings) if (d.file && !scannedFiles.includes(d.file)) scannedFiles.push(d.file);
    if (depsInfo.skipped) notes.push(depsInfo.skipped);
  }
  const extraRuns = []; let semgrepInfo = null;
  if (opts.semgrep) semgrepInfo = runSemgrep(abs, opts, extraRuns, notes);
  const ended = Date.now();
  // severity + ordering
  for (const f of findings) f.severity = f.severity || RULE_BY_ID.get(f.ruleId)?.severity || 'medium';
  const likely = findings.filter(isLikelySafe).length;
  if (likely) notes.push(`${likely} finding(s) judged likely safe by the precision pass (constant or server-side source, checked path, public form, vendored file): still listed, at low severity, after the rest, each with its reason`);
  const rank = new Map(SEVERITY_ORDER.map((s, i) => [s, i]));
  findings.sort((a, b) => Number(isLikelySafe(a)) - Number(isLikelySafe(b)) || rank.get(a.severity) - rank.get(b.severity) || a.file.localeCompare(b.file) || a.line - b.line);
  const counts = Object.fromEntries(SEVERITY_ORDER.map(s => [s, 0]));
  const byRule = {};
  for (const f of findings) { counts[f.severity]++; byRule[f.ruleId] = (byRule[f.ruleId] || 0) + 1; }
  // nothing the scanner sees disappears silently: one note per reason with examples, every file named in `skipped`
  if (skipStats.total) {
    const byReason = new Map();
    for (const s of skipped) { const k = s.reason; if (!byReason.has(k)) byReason.set(k, []); byReason.get(k).push(s.file); }
    notes.unshift(`not scanned: ${skipStats.total} file(s) or folder(s), each named with its reason in the result's "skipped" list${skipStats.notListed ? ` (the first ${skipped.length} are listed; ${skipStats.notListed} more were counted but not named)` : ''}`);
    let i = 1;
    for (const [reason, list] of byReason) notes.splice(i++, 0, `not scanned (${reason}): ${list.slice(0, 6).join(', ')}${list.length > 6 ? ` and ${list.length - 6} more` : ''}`);
  }
  const other = Object.entries(skipStats.otherTypes || {}).sort((a, b) => b[1] - a[1]);
  if (other.length) notes.push(`files of other types are not code this scanner reads: ${other.slice(0, 10).map(([e, n]) => `${e} x${n}`).join(', ')}${other.length > 10 ? ', …' : ''}`);
  const filesSkipped = { ...skipStats, byReason: { ...skipStats.byReason } };
  const stats = { root: abs, filesScanned: analysed, likelySafe: likely, filesSkipped, failures, ms: ended - started, dependencies: depsInfo.packages ?? null, advisorySnapshot: depsInfo.snapshot ?? null, semgrep: semgrepInfo };
  const sarif = toSarif(findings, { root: abs, version: SCANNER_VERSION, startedAt, endedAt: new Date(ended).toISOString(), notes, extraRuns, skipped });
  return { findings, scannedFiles, skipped, counts, byRule, stats, notes, sarif, summary: summarize(findings, counts, byRule, stats, notes) };
}

export function summarize(findings, counts, byRule, stats, notes = []) {
  const lines = [];
  lines.push(`security.scan: ${findings.length} finding(s) in ${stats.filesScanned} file(s), ${stats.ms} ms${stats.likelySafe ? ` (${stats.likelySafe} of them likely safe, listed last)` : ''}`);
  lines.push(SEVERITY_ORDER.map(s => `${s} ${counts[s]}`).join('  |  '));
  const top = Object.entries(byRule).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} x${v}`);
  if (top.length) lines.push(`top rules: ${top.join(', ')}`);
  for (const sev of SEVERITY_ORDER.slice(0, 2)) {
    const rows = findings.filter(f => f.severity === sev).slice(0, 5);
    for (const r of rows) lines.push(`  [${sev}] ${r.file}:${r.line} ${r.ruleId} - ${r.message}`);
  }
  const sk = stats.filesSkipped;
  if (sk?.total) lines.push(`not scanned: ${sk.total} (${Object.entries(sk.byReason || {}).map(([k, v]) => `${k} x${v}`).join(', ')}), each named in the result's skipped list`);
  for (const n of notes.slice(0, 5)) lines.push(`note: ${n}`);
  lines.push('Findings are leads from a pattern and taint-lite engine, not proof of exploitability.');
  return lines.join('\n');
}

/**
 * The rule configs the optional Semgrep run may use: existing LOCAL files or folders only. Registry ids (p/..., r/...,
 * s/...), URLs and "auto" are dropped, so `semgrep: true` never fetches rules from the network (review r18).
 */
export function semgrepConfigs(opts = {}) {
  return (opts.semgrepConfigs || []).map(String).filter(c => !/^(?:[prs]\/|https?:|auto$)/i.test(c) && existsSync(c));
}

function runSemgrep(root, opts, extraRuns, notes) {
  const configs = semgrepConfigs(opts);
  const dropped = (opts.semgrepConfigs || []).length - configs.length;
  if (dropped) notes.push(`semgrep: ${dropped} config(s) that are not local rule files (registry ids, URLs, missing paths) were not used: rules are never downloaded`);
  if (!configs.length) { notes.push('semgrep requested without local rule files (semgrepConfigs): skipped; registry packs are never fetched'); return { available: null, configs: [] }; }
  const ver = semgrepAvailable();
  if (!ver) { notes.push('semgrep requested but not installed: skipped'); return { available: false }; }
  const args = ['scan', '--sarif', '--quiet', '--metrics=off', '--disable-version-check'];
  for (const c of configs) args.push('--config', c);
  for (const e of opts.exclude || []) args.push('--exclude', e);
  args.push(root);
  const r = spawnSync('semgrep', args, { encoding: 'utf8', timeout: 600_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', SEMGREP_SEND_METRICS: 'off', SEMGREP_ENABLE_VERSION_CHECK: '0' } });
  try {
    const doc = JSON.parse(r.stdout);
    for (const run of doc.runs || []) extraRuns.push(run);
    return { available: true, version: ver, status: r.status, configs, results: (doc.runs || []).reduce((n, x) => n + (x.results?.length || 0), 0) };
  } catch { notes.push(`semgrep ran but produced no SARIF (exit ${r.status})`); return { available: true, version: ver, status: r.status, results: 0 }; }
}
