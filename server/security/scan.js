// security.scan: walk a folder, run the rules, return findings + SARIF 2.1.0 + a short human summary.
// Read-only: it opens files for reading, never writes, never executes scanned code, never makes a network call.
// (The optional Semgrep wrapper runs only a semgrep binary that is already installed and only when asked.)
import { readdirSync, lstatSync, readFileSync, existsSync } from 'node:fs';
import { join, relative, sep, resolve, extname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { analyzeSource, analyzeConfig, authMountPrefixes } from './analyze.js';
import { prepare, matching, statementEnd } from './lexer.js';
import { scanDependencies } from './deps.js';
import { toSarif } from './sarif.js';
import { RULE_BY_ID, SEVERITY_ORDER } from './rules.js';

export const SCANNER_VERSION = '1.2.0';
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const CONFIG_EXT = new Set(['.yml', '.yaml', '.env', '.properties', '.ini']);
const DEFAULT_EXCLUDE_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt', 'vendor', 'out', '.cache', '.turbo', '.claude', 'test', 'tests', '__tests__', 'spec', 'fixtures', '__fixtures__', 'cypress', 'e2e', '.venv', 'venv', '__pycache__']);
const MAX_BYTES = 1_500_000;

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

function isTestFile(name) { return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name) || /\.d\.ts$/.test(name) || /\.min\.[cm]?js$/.test(name); }

/** List scannable files under root (never follows symlinks or junctions). */
export function listFiles(root, { exclude = [], includeTests = false, maxFiles = 20000 } = {}) {
  const excluded = makeExcluder(exclude);
  const out = []; const skipped = { symlinks: 0, tooLarge: 0, excluded: 0 };
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) return;
      const full = join(dir, e.name);
      const rel = relative(root, full);
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) { skipped.symlinks++; continue; }
      if (st.isDirectory()) {
        if (!includeTests && DEFAULT_EXCLUDE_DIRS.has(e.name)) { skipped.excluded++; continue; }
        if (includeTests && ['.git', 'node_modules', '.claude'].includes(e.name)) continue;
        if (excluded(rel)) { skipped.excluded++; continue; }
        walk(full);
      } else if (st.isFile()) {
        const ext = extname(e.name).toLowerCase();
        const isEnv = /^\.env(?:\.|$)/.test(e.name);
        if (!(CODE_EXT.has(ext) || CONFIG_EXT.has(ext) || isEnv)) continue;
        if (!includeTests && isTestFile(e.name)) continue;
        if (/\.d\.ts$|\.min\.[cm]?js$/.test(e.name)) continue;
        if (excluded(rel)) { skipped.excluded++; continue; }
        if (st.size > MAX_BYTES) { skipped.tooLarge++; continue; }
        out.push({ full, rel: rel.split(sep).join('/'), config: CONFIG_EXT.has(ext) || isEnv });
      }
    }
  };
  walk(root);
  return { files: out, skipped };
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
  if (!/(?:^|\/)(?:assets|static|public|third[_-]party|external|libs?\/vendor)\//i.test(rel)) return null;
  const base = rel.split('/').pop().toLowerCase().replace(/(?:[.-]min)?(?:[.-]v?\d+(?:\.\d+)*)?(?:[.-]min)?\.m?js$/, '');
  const lib = KNOWN_LIBS.find(l => base === l || base === `${l}js`);
  if (!lib) return null;
  const lines = text.split('\n');
  if (lines.length < 2000) return null;
  const banner = lines.slice(0, 30).join('\n');
  if (!/@license|@author|copyright|\(c\)\s*\d{4}/i.test(banner)) return null;
  if (!new RegExp(`(?<![a-z])${lib.replace(/[.]/g, '\\.')}(?:\\.?js)?(?![a-z])`, 'i').test(banner)) return null;
  return `vendored copy of the published library "${lib}" (its licence banner names it, ${lines.length} lines, under a static assets folder): check its upstream version with a dependency checker instead`;
}

const CRED_READ = /(?:cookies\??\.(?:token|session|sid|jwt|auth\w*)|headers\??\.authorization\b|headers\[['"]authorization['"]\]|req\.(?:user|principal)\b|req\.session\??\.user\b)/;
const REJECTS = /(?:status\s*\(\s*40[13]\s*\)|sendStatus\s*\(\s*40[13]\s*\)|next\s*\(\s*new\s+\w*Error|throw\s+new\s+\w*Error)/;

/** Functions defined in the scanned files: name -> [{ file, body }]. */
function definitionIndex(texts) {
  const defs = new Map();
  const re = /(?:^|[\s;])(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|(?:^|[\s;])export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=|(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g;
  for (const [file, text] of texts) {
    if (text.length > 400_000) continue;
    let flat = null; let m;
    re.lastIndex = 0;
    while ((m = re.exec(text))) {
      const name = m[1] || m[2] || m[3];
      flat ||= prepare(text).flat;
      if (flat[m.index + m[0].length - 1] === '_') continue;   // inside a string
      const open = flat.indexOf('{', m.index + m[0].length);
      if (open < 0) continue;
      const close = matching(flat, open);
      const body = text.slice(open, close < 0 ? Math.min(text.length, open + 20000) : close + 1);
      if (!defs.has(name)) defs.set(name, []);
      defs.get(name).push({ file, body });
    }
  }
  return defs;
}

/** Why a missing-auth finding is a false positive: a handler named in the route, defined once in the scanned files,
 *  reads the caller's credential and has a branch that rejects (401/403, next(new Error), throw). */
function handlerSelfChecks(lineText, defs) {
  const open = lineText.indexOf('(');
  if (open < 0) return null;
  const names = [...new Set([...lineText.slice(open + 1).matchAll(/(?<![\w$])(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)\s*(?:\(|,|\)\s*$)/g)].map(m => m[1]))];
  for (const n of names) {
    const d = defs.get(n);
    if (!d || d.length !== 1) continue;                        // unknown or ambiguous name: no claim
    const { body, file } = d[0];
    const gate = credentialGate(body);
    if (gate) return `the route handler ${n} (${file}) rejects callers without a credential: ${gate}`;
  }
  return null;
}

/**
 * Review 2026-12-11 (held-out V7): reading req.user somewhere and rejecting something else somewhere is not a gate.
 * The rejecting `if` must test the credential itself (or a variable assigned from it): `if (!user) reject`,
 * `if (user == null) reject`, or `if (user) { ... } else { reject }`. Returns the test it found, or null.
 */
export function credentialGate(body) {
  const { flat } = prepare(body);
  const holders = [];
  for (const m of body.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*([^;\n]+)/g)) if (CRED_READ.test(m[2])) holders.push(m[1]);
  const credSrc = `(?:${CRED_READ.source}${holders.map(h => `|(?<![\\w$.])${h.replace(/\$/g, '\\$')}(?![\\w$])`).join('')})`;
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
    const cond = body.slice(open + 1, close);
    const then = branch(close + 1);
    if (NEG.test(cond) && !/&&/.test(cond) && REJECTS_GATE.test(then.text)) return `if (${cond.trim().slice(0, 60)}) rejects`;
    if (POS.test(cond)) {
      const el = flat.slice(then.end).match(/^\s*else\b/);
      if (el && REJECTS_GATE.test(branch(then.end + el[0].length).text)) return `if (${cond.trim().slice(0, 60)}) { ... } else rejects`;
    }
  }
  return null;
}
const REJECTS_GATE = /(?:status\s*\(\s*40[13]\s*\)|sendStatus\s*\(\s*40[13]\s*\)|next\s*\(\s*new\s+\w*Error|next\s*\(\s*(?:createError|httpError)\s*\(\s*40[13]|throw\s+new\s+\w*Error)/;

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
  const { files, skipped } = listFiles(abs, opts);
  const notes = [];
  // pass 1: which path prefixes does the repo mount behind an auth middleware (so routes under them are not flagged one by one)?
  const repoAuthPrefixes = new Set();
  const texts = new Map();
  for (const f of files) {
    if (f.config) continue;
    let text; try { text = readFileSync(f.full, 'utf8'); } catch { continue; }
    texts.set(f.rel, text);
    if (/\.use\s*\(/.test(text)) for (const pre of authMountPrefixes(text)) repoAuthPrefixes.add(pre);
  }
  const findings = [];
  const suppressed = [];
  let analysed = 0; let failures = 0; let timedOut = false;
  const scannedFiles = []; // files actually analysed: a stored finding outside them is not "gone", just not looked at
  for (const f of files) {
    if (Date.now() - started > budget) { timedOut = true; break; }
    let text = texts.get(f.rel);
    if (text === undefined) { try { text = readFileSync(f.full, 'utf8'); } catch { continue; } }
    try {
      const list = f.config ? analyzeConfig(f.rel, text) : analyzeSource(f.rel, text, { repoAuthPrefixes: [...repoAuthPrefixes] });
      const vendored = f.config ? null : vendoredReason(f.rel, text);
      for (const x of list) (vendored ? suppressed : findings).push({ ...x, file: f.rel, ...(vendored ? { suppressedBecause: vendored } : {}) });
      for (const x of list.suppressed || []) suppressed.push({ ...x, file: f.rel });
      analysed++; scannedFiles.push(f.rel);
    } catch (e) { failures++; notes.push(`${f.rel}: analysis failed (${e.message})`); }
  }
  // missing-auth: a handler defined in another scanned file that checks the caller itself is not a gap
  if (findings.some(f => f.ruleId === 'express/missing-auth')) {
    const defs = definitionIndex(texts);
    for (let i = findings.length - 1; i >= 0; i--) {
      const f = findings[i];
      if (f.ruleId !== 'express/missing-auth') continue;
      const src = texts.get(f.file); if (!src) continue;
      const lineText = src.split('\n')[f.line - 1] || '';
      const why = handlerSelfChecks(lineText, defs);
      if (why) { suppressed.push({ ...f, suppressedBecause: why }); findings.splice(i, 1); }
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
  for (const f of [...findings, ...suppressed]) f.severity = f.severity || RULE_BY_ID.get(f.ruleId)?.severity || 'medium';
  if (suppressed.length) notes.push(`${suppressed.length} finding(s) suppressed by the precision pass (constant or server-side source, checked path, public form, vendored file); listed in "suppressed" with reasons`);
  const rank = new Map(SEVERITY_ORDER.map((s, i) => [s, i]));
  findings.sort((a, b) => rank.get(a.severity) - rank.get(b.severity) || a.file.localeCompare(b.file) || a.line - b.line);
  const counts = Object.fromEntries(SEVERITY_ORDER.map(s => [s, 0]));
  const byRule = {};
  for (const f of findings) { counts[f.severity]++; byRule[f.ruleId] = (byRule[f.ruleId] || 0) + 1; }
  suppressed.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const stats = { root: abs, filesScanned: analysed, suppressed: suppressed.length, filesSkipped: skipped, failures, ms: ended - started, dependencies: depsInfo.packages ?? null, advisorySnapshot: depsInfo.snapshot ?? null, semgrep: semgrepInfo };
  const sarif = toSarif(opts.includeSuppressed ? [...findings, ...suppressed] : findings, { root: abs, version: SCANNER_VERSION, startedAt, endedAt: new Date(ended).toISOString(), notes, extraRuns });
  return { findings, suppressed, scannedFiles, counts, byRule, stats, notes, sarif, summary: summarize(findings, counts, byRule, stats, notes) };
}

export function summarize(findings, counts, byRule, stats, notes = []) {
  const lines = [];
  lines.push(`security.scan: ${findings.length} finding(s) in ${stats.filesScanned} file(s), ${stats.ms} ms${stats.suppressed ? ` (${stats.suppressed} suppressed by the precision pass)` : ''}`);
  lines.push(SEVERITY_ORDER.map(s => `${s} ${counts[s]}`).join('  |  '));
  const top = Object.entries(byRule).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} x${v}`);
  if (top.length) lines.push(`top rules: ${top.join(', ')}`);
  for (const sev of SEVERITY_ORDER.slice(0, 2)) {
    const rows = findings.filter(f => f.severity === sev).slice(0, 5);
    for (const r of rows) lines.push(`  [${sev}] ${r.file}:${r.line} ${r.ruleId} - ${r.message}`);
  }
  for (const n of notes.slice(0, 5)) lines.push(`note: ${n}`);
  lines.push('Findings are leads from a pattern and taint-lite engine, not proof of exploitability.');
  return lines.join('\n');
}

function runSemgrep(root, opts, extraRuns, notes) {
  const ver = semgrepAvailable();
  if (!ver) { notes.push('semgrep requested but not installed: skipped'); return { available: false }; }
  const configs = opts.semgrepConfigs?.length ? opts.semgrepConfigs : ['p/javascript', 'p/owasp-top-ten'];
  const args = ['scan', '--sarif', '--quiet', '--metrics=off'];
  for (const c of configs) args.push('--config', c);
  for (const e of opts.exclude || []) args.push('--exclude', e);
  args.push(root);
  const r = spawnSync('semgrep', args, { encoding: 'utf8', timeout: 600_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' } });
  try {
    const doc = JSON.parse(r.stdout);
    for (const run of doc.runs || []) extraRuns.push(run);
    return { available: true, version: ver, status: r.status, results: (doc.runs || []).reduce((n, x) => n + (x.results?.length || 0), 0) };
  } catch { notes.push(`semgrep ran but produced no SARIF (exit ${r.status})`); return { available: true, version: ver, status: r.status, results: 0 }; }
}
