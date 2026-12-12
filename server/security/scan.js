// security.scan: walk a folder, run the rules, return findings + SARIF 2.1.0 + a short human summary.
// Read-only: it opens files for reading, never writes, never executes scanned code, never makes a network call.
// (The optional Semgrep wrapper runs only a semgrep binary that is already installed and only when asked.)
import { readdirSync, lstatSync, readFileSync, existsSync, openSync, readSync, closeSync, readlinkSync } from 'node:fs';
import { join, relative, sep, resolve, extname, basename, posix } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { analyzeSource, csrfContext } from './analyze.js';
import { parseSimpleYaml } from './analyze-more.js';
import { analyzeConfigFile, analyzePoly, analyzeTemplate, analyzeSecretsOnly, scanGitHistory, terraformOpenVars, terraformVarValues, POLY_LANG, gitIgnoredPaths } from './analyze-more.js';
import { UNMODELLED_FW } from './analyze.js';
import { pythonRoutes } from './py-routes.js';
import { buildPyIndex } from './py-model.js';
import { buildAuthModel, gateBehaviour, credentialGate, resolveModule, gateBypass } from './auth-model.js';
import { scanDependencies } from './deps.js';
import { toSarif } from './sarif.js';
import { RULE_BY_ID, SEVERITY_ORDER } from './rules.js';
import { likelySafe, isLikelySafe } from './tier.js';
import { own } from './lexer.js';
import { repoIdentity } from './repo-id.js';
/** Round 21b (memory): a shallow copy whose string fields no longer reference the text they were cut from. */
const detach = (o) => { if (!o || typeof o !== 'object') return o; for (const k of Object.keys(o)) if (typeof o[k] === 'string') o[k] = own(o[k]); return o; };

export const SCANNER_VERSION = '1.6.0';
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
// round 19 (F3): IaC and config files are analysed for secrets, public exposure, privileged containers and TLS facts
const CONFIG_EXT = new Set(['.yml', '.yaml', '.env', '.properties', '.ini', '.json', '.jsonc', '.json5', '.tf', '.tfvars', '.hcl', '.bicep', '.toml', '.cfg', '.conf', '.npmrc', '.pypirc', '.netrc', '.yarnrc']);
const CONFIG_NAME = /^(?:Dockerfile|Containerfile)(?:\..+)?$|\.dockerfile$|^\.(?:npmrc|pypirc|netrc|yarnrc|env)(?:\..+)?$|^\.yarnrc\.yml$/i;
// markup whose <script> blocks are scanned (the rest of the file is blanked, so lines stay where they are)
const MARKUP_EXT = new Set(['.vue', '.html', '.htm', '.svelte']);
const TEMPLATE_EXT = new Set(['.ejs', '.hbs', '.handlebars']);
// languages this scanner has no rules for: named as "language unsupported" and counted against coverage
const UNSUPPORTED_CODE = new Map([['.rb', 'ruby'], ['.php', 'php'], ['.cs', 'csharp'], ['.kt', 'kotlin'], ['.kts', 'kotlin'], ['.scala', 'scala'], ['.rs', 'rust'], ['.swift', 'swift'],
  ['.c', 'c'], ['.h', 'c'], ['.cpp', 'cpp'], ['.cc', 'cpp'], ['.hpp', 'cpp'], ['.m', 'objective-c'], ['.pl', 'perl'], ['.pm', 'perl'], ['.lua', 'lua'], ['.ex', 'elixir'], ['.exs', 'elixir'],
  ['.erb', 'ruby-template'], ['.pug', 'pug-template'], ['.jade', 'pug-template'], ['.twig', 'twig-template'], ['.jsp', 'java-template'], ['.cshtml', 'razor-template'], ['.groovy', 'groovy'], ['.dart', 'dart'], ['.clj', 'clojure'], ['.fs', 'fsharp'], ['.vb', 'vb']]);
const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|bmp|ico|icns|tiff?|psd|svgz|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|bz2|xz|7z|rar|tar|jar|war|class|pyc|pyo|o|a|so|dll|dylib|exe|bin|wasm|mp3|mp4|m4a|wav|ogg|flac|webm|mov|avi|mkv|db|sqlite3?|dat|pak|onnx|gguf|safetensors|pt|ckpt|npy|npz|parquet|lockb)$/i;
/** Language label of a file name (coverage by language, round 19). */
export function languageOf(rel) {
  const base = rel.split('/').pop(); const ext = extname(base).toLowerCase();
  if (/^\.(?:js|mjs|cjs|jsx)$/.test(ext)) return 'javascript';
  if (/^\.(?:ts|tsx|mts|cts)$/.test(ext)) return 'typescript';
  if (MARKUP_EXT.has(ext)) return 'markup';
  if (POLY_LANG[ext]) return POLY_LANG[ext];
  if (TEMPLATE_EXT.has(ext)) return 'template';
  if (UNSUPPORTED_CODE.has(ext)) return UNSUPPORTED_CODE.get(ext);
  if (/\.(?:tf|tfvars|hcl)$/.test(ext)) return 'terraform';
  if (ext === '.bicep') return 'bicep';
  if (/^(?:Dockerfile|Containerfile)/i.test(base) || ext === '.dockerfile') return 'dockerfile';
  if (/\.ya?ml$/.test(ext)) return 'yaml';
  if (/\.json5?c?$/.test(ext)) return 'json';
  if (/^\.env/.test(base) || ext === '.env') return 'env';
  if (CONFIG_EXT.has(ext) || CONFIG_NAME.test(base)) return 'config';
  return null;
}
/** Languages whose files count as code in the coverage ratio. */
export const CODE_LANGS = new Set(['javascript', 'typescript', 'markup', 'python', 'go', 'java', 'template', ...UNSUPPORTED_CODE.values()]);
/** Languages this scanner has rules for (anything else in CODE_LANGS is "language unsupported"). */
export const SUPPORTED_LANGS = new Set(['javascript', 'typescript', 'markup', 'python', 'go', 'java', 'template', 'terraform', 'bicep', 'dockerfile', 'yaml', 'json', 'env', 'config']);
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
  const sha = createHash('sha256').update(buf).digest('hex');   // round 21b: the code hash covers the bytes on disk
  let text;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.subarray(2).toString('utf16le');
  else if (buf[0] === 0xfe && buf[1] === 0xff) { const b = Buffer.from(buf.subarray(2)); b.swap16 && b.length % 2 === 0 ? b.swap16() : null; text = b.toString('utf16le'); }
  else text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const sample = text.slice(0, 20000);
  const bad = (sample.match(/[\u0000-\u0008\u000E-\u001F\uFFFD]/g) || []).length;
  if (sample.includes('\u0000') || bad > Math.max(4, sample.length * 0.02)) return { error: 'undecodable: binary or an unknown text encoding (not UTF-8 or UTF-16 with a byte-order mark)', sha };
  return { text, sha };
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
  // round 19: code skipped only by the test/build folder policy is held back; scanRepo analyses it when shipped code requires it
  // round 21b (ruling 1): every code file skipped by a POLICY (test or build folder, an exclude, a *.test/*.spec or
  // *.min.js name, the size limit) is held back the same way: shipped code that requires it gets it analysed
  const held = [];
  // round 21b (ruling 1): every file walked (skipped or not), for the code hash an inventory confirmation is tied to
  const all = [];
  const hold = (full, rel, size, key, reason) => held.push({ full, rel: rel.split(sep).join('/'), size, key, reason });
  const skip = (rel, reason, kind = 'file', key = reason) => {
    counts.total++; counts.byReason[key] = (counts.byReason[key] || 0) + 1;
    if (skipped.length < MAX_SKIP_LIST) skipped.push({ file: rel.split(sep).join('/') + (kind === 'dir' ? '/' : ''), reason, kind, key });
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
      if (st.isSymbolicLink()) { all.push({ full, rel: rel.split(sep).join('/'), link: true }); counts.symlinks++; skip(rel, 'symbolic link or junction: not followed (it may point outside the scanned folder)', 'file', 'symlink'); continue; }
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
      all.push({ full, rel: rel.split(sep).join('/'), size: st.size, mtimeMs: st.mtimeMs });
      const ext = extname(e.name).toLowerCase();
      let kind = null; let lang = null;
      const textSkip = (reason, key) => { if (!inherited && !excluded(rel) && st.size <= MAX_BYTES && !BINARY_EXT.test(e.name)) out.push({ full, rel: rel.split(sep).join('/'), secretsOnly: true }); skip(rel, inherited ? inherited.reason : reason, 'file', inherited ? inherited.key : key); };
      if (CODE_EXT.has(ext)) kind = 'code';
      else if (CONFIG_EXT.has(ext) || CONFIG_NAME.test(e.name)) kind = 'config';
      else if (MARKUP_EXT.has(ext)) kind = 'markup';
      else if (POLY_LANG[ext]) { kind = 'poly'; lang = POLY_LANG[ext]; }
      else if (TEMPLATE_EXT.has(ext)) kind = 'template';
      else if (!ext) {
        const h = head(full);
        if (JS_SHEBANG.test(h)) kind = 'code';
        else if (/^#!.*\bpython[\d.]*\b/.test(h)) { kind = 'poly'; lang = 'python'; }
        else { textSkip(h.startsWith('#!') ? `script for another interpreter (${h.split('\n')[0].slice(2, 60).trim()}): language unsupported; known-format secrets were still checked` : 'extensionless file without a JavaScript or Python shebang: not code this scanner reads; known-format secrets were still checked', h.startsWith('#!') ? 'other-language script' : 'extensionless, not JavaScript'); continue; }
      } else if (UNSUPPORTED_CODE.has(ext)) { counts.otherTypes[ext] = (counts.otherTypes[ext] || 0) + 1; textSkip(`language unsupported (${UNSUPPORTED_CODE.get(ext)}): this scanner has no rules for it, so its code is not analysed (it counts against coverage); known-format secrets were still checked`, 'language unsupported'); continue; }
      else { counts.otherTypes[ext] = (counts.otherTypes[ext] || 0) + 1; textSkip(`not a file type this scanner reads (${ext}): JavaScript, TypeScript, Python, Go, Java, templates, markup scripts, IaC and config files are read${BINARY_EXT.test(e.name) ? '' : '; known-format secrets were still checked'}`, 'other file type'); continue; }
      if (inherited) { if (kind === 'code' && (inherited.key === 'test folder' || inherited.key === 'build output' || inherited.key === 'excluded by request')) hold(full, rel, st.size, inherited.key, inherited.reason); skip(rel, inherited.reason, 'file', inherited.key); continue; }
      if (excluded(rel)) { const why = 'excluded by the exclude list given to this scan'; if (kind === 'code') hold(full, rel, st.size, 'excluded by request', why); counts.excluded++; skip(rel, why, 'file', 'excluded by request'); continue; }
      if (kind === 'code' && !includeTests && isTestName(e.name)) { const why = 'test file (*.test.* / *.spec.*): not shipped; pass includeTests to scan it'; hold(full, rel, st.size, 'test file', why); skip(rel, why, 'file', 'test file'); continue; }
      if (kind === 'code' && isDtsName(e.name)) { skip(rel, 'TypeScript declaration file (.d.ts): types only, no runtime code', 'file', 'type declarations'); continue; }
      if (kind === 'code' && isMinName(e.name)) { const why = 'minified bundle (.min.js): one long line the scanner cannot read reliably; scan its readable source'; hold(full, rel, st.size, 'minified bundle', why); skip(rel, why, 'file', 'minified bundle'); continue; }
      if (st.size > MAX_BYTES) { if (kind === 'code') hold(full, rel, st.size, 'too large', 'too large'); counts.tooLarge++; skip(rel, `larger than ${Math.round(MAX_BYTES / 1e6 * 10) / 10} MB: not read`, 'file', 'too large'); continue; }
      // review r18: past the file limit every remaining file is still named, one by one
      if (out.length >= maxFiles) { stopped = true; skip(rel, `file limit of ${maxFiles} reached: not analysed`, 'file', 'file limit reached'); continue; }
      out.push({ full, rel: rel.split(sep).join('/'), config: kind === 'config', markup: kind === 'markup', poly: kind === 'poly' ? lang : null, template: kind === 'template' });
    }
  };
  walk(root, null);
  counts.listed = skipped.length; counts.notListed = overflow;
  // secrets-only text files are capped too (a docs folder of 50k pages must not stall the scan)
  let nText = 0; const files = out.filter(f => !f.secretsOnly || ++nText <= maxFiles);
  return { files, skipped, stats: counts, held, all };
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
    // round 25 (ruling 2): a check with a bypass before it (a dev / env / header / path bypass) does not always run
    if (gate && !gateBypass(d.body)) return `the route handler ${n} (${d.file}) rejects callers without a credential: ${gate}`;
  }
  return null;
}
export { credentialGate };

/**
 * Round 20 (r20-sec finding 3): every entry file a workspace package names, source first: `source`, conditional
 * `exports` ('.' -> { source | import | development | default | require | node | types }, nested), `module`, `main`.
 * The first one that is a scanned file wins in resolveModule, so a `dist/` entry that is not scanned falls through to
 * its source.
 */
export function packageEntries(j) {
  const out = [];
  const push = (v) => { if (typeof v === 'string' && v && !/\.d\.[cm]?ts$/.test(v) && !out.includes(v)) out.push(v); };
  const cond = (e, depth = 0) => {
    if (depth > 4 || e == null) return;
    if (typeof e === 'string') return push(e);
    if (Array.isArray(e)) { for (const x of e) cond(x, depth + 1); return; }
    if (typeof e === 'object') for (const k of ['source', 'development', 'import', 'module', 'default', 'require', 'node']) if (k in e) cond(e[k], depth + 1);
  };
  push(j.source);
  const ex = j.exports;
  if (ex && typeof ex === 'object' && !Array.isArray(ex) && Object.keys(ex).some(k => k.startsWith('.'))) cond(ex['.']);
  else cond(ex);
  push(j.module); push(j.main);
  return out;
}

/** JSON with comments and trailing commas (tsconfig.json) to plain JSON; strings are kept as they are. */
export function stripJsonComments(text) {
  let out = ''; let i = 0; const t = String(text);
  while (i < t.length) {
    const ch = t[i];
    if (ch === '"') { let j = i + 1; while (j < t.length && t[j] !== '"') { if (t[j] === '\\') j++; j++; } out += t.slice(i, j + 1); i = j + 1; continue; }
    if (ch === '/' && t[i + 1] === '/') { while (i < t.length && t[i] !== '\n') i++; continue; }
    if (ch === '/' && t[i + 1] === '*') { const e = t.indexOf('*/', i + 2); i = e < 0 ? t.length : e + 2; continue; }
    out += ch; i++;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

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
  const files = [...listed.files];
  let skipped = [...listed.skipped];
  const skipStats = listed.stats;
  const skipLater = (file, reason, key) => { skipStats.total++; skipStats.byReason[key] = (skipStats.byReason[key] || 0) + 1; if (skipped.length < MAX_SKIP_LIST) skipped.push({ file, reason, kind: 'file', key }); else skipStats.notListed++; };
  const notes = [];
  const texts = new Map();
  const shas = new Map();   // rel -> sha256 of the bytes read (the code hash reuses them instead of reading twice)
  const read = (f) => { try { const r = readSource(f.full); if (r.sha) shas.set(f.rel, r.sha); if (r.error) { if (!f.secretsOnly) skipLater(f.rel, r.error, 'undecodable'); f.unreadable = true; f.notAnalysed = r.error; return null; } return r.text; } catch (e) { if (!f.secretsOnly) skipLater(f.rel, `could not be read (${e.code || e.message})`, 'unreadable'); f.unreadable = true; f.notAnalysed = `could not be read (${e.code || e.message})`; return null; } };
  for (const f of files) {
    if (f.config || f.poly || f.template || f.secretsOnly) { const t = read(f); if (t !== null) f.text = t; continue; }
    let text = read(f); if (text === null) continue;
    if (f.markup) {
      const sb = scriptBlocks(text);
      if (!sb.blocks) { skipLater(f.rel, 'markup file with no <script> block or inline handler: nothing to scan', 'markup without script'); f.noScript = true; continue; }
      text = sb.text;
    }
    texts.set(f.rel, text);
  }
  // review r19 (2): git submodules are separate repositories: their history (and their files, when not checked out) is named
  try {
    const gm = join(abs, '.gitmodules');
    if (existsSync(gm)) for (const m of readFileSync(gm, 'utf8').matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)) {
      const p = m[1].replace(/\\/g, '/').replace(/\/+$/, '');
      const out = !existsSync(join(abs, p)) || !readdirSync(join(abs, p)).some(n => n !== '.git');
      skipLater(`${p}/`, `git submodule: a separate repository whose history was not searched for secrets${out ? '; it is not checked out here, so its files were not scanned either (scan it on its own)' : ''}`, 'submodule');
    }
  } catch { /* unreadable .gitmodules: nothing to name */ }
  // round 19 (mono M6): workspace packages of a monorepo, so `import { x } from '@clinic/shared'` resolves to its source
  const packages = new Map();
  for (const f of files) {
    if (!f.config || !/(?:^|\/)package\.json$/.test(f.rel) || !f.text) continue;
    try { const j = JSON.parse(f.text); if (typeof j.name === 'string' && j.name) packages.set(j.name, { dir: posix.dirname(f.rel) === '.' ? '' : posix.dirname(f.rel), main: typeof j.main === 'string' ? j.main : typeof j.module === 'string' ? j.module : typeof j.exports === 'string' ? j.exports : (typeof j.exports?.['.'] === 'string' ? j.exports['.'] : null), mains: packageEntries(j) }); } catch { /* not JSON */ }
  }
  // round 20 (fourth pass): TypeScript path aliases (tsconfig / jsconfig compilerOptions.paths, JSON with comments) are
  // workspace entries too, so `import { x } from '@app/db'` resolves to its source; and the declared dependencies, so an
  // import that is neither a scanned file nor a dependency is reported, not ignored
  const declaredDeps = new Set();
  for (const f of files) {
    if (!f.config || !f.text) continue;
    if (/(?:^|\/)package\.json$/.test(f.rel)) { try { const j = JSON.parse(f.text); for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) if (j[k] && typeof j[k] === 'object') for (const n of Object.keys(j[k])) declaredDeps.add(n); if (typeof j.name === 'string') declaredDeps.add(j.name); } catch { /* not JSON */ } continue; }
    if (!/(?:^|\/)[jt]sconfig(?:\.[\w-]+)?\.json$/.test(f.rel)) continue;
    let j = null;
    try { j = JSON.parse(stripJsonComments(f.text)); } catch { continue; }
    const co = j?.compilerOptions; if (!co || typeof co.paths !== 'object' || !co.paths) continue;
    const dir = posix.dirname(f.rel) === '.' ? '' : posix.dirname(f.rel);
    const base = posix.normalize(posix.join(dir, typeof co.baseUrl === 'string' ? co.baseUrl : '.')).replace(/^\.$/, '');
    for (const [alias, targets] of Object.entries(co.paths)) {
      const t = Array.isArray(targets) ? targets.find(x => typeof x === 'string') : null; if (!t) continue;
      if (alias.endsWith('/*') && t.endsWith('/*')) { const name = alias.slice(0, -2); if (!packages.has(name)) packages.set(name, { dir: posix.normalize(posix.join(base, t.slice(0, -2))).replace(/^\.$/, ''), main: null, mains: [] }); declaredDeps.add(name); }
      else if (!alias.includes('*')) { const full = posix.normalize(posix.join(base, t)); if (!packages.has(alias)) packages.set(alias, { dir: posix.dirname(full) === '.' ? '' : posix.dirname(full), main: posix.basename(full), mains: [posix.basename(full)] }); declaredDeps.add(alias); }
    }
  }
  // round 21b (ruling 1): skipped files never hide code. Any code file held back by a policy (test or build folder, the
  // exclude list, a *.test / *.spec or *.min.js name, the size limit) that shipped code require()s or imports, by a
  // relative path, a workspace package or a path alias, is analysed and named in a note, whatever its name or folder.
  // Followed transitively. One that still cannot be analysed (too large, binary) is an "unknown" inventory entry and
  // counts against coverage, so the controls it could affect never read clean.
  const requiredUnanalysed = []; const promotedInfo = [];
  const requiredBy = new Map();   // code file -> the first shipped file that requires it (for files that end up not analysed)
  {
    const heldMap = new Map(listed.held.map(h => [h.rel, h]));
    const known = new Set([...texts.keys(), ...heldMap.keys(), ...files.filter(f => f.unreadable && !f.secretsOnly && !f.config).map(f => f.rel)]);
    const resolveHeld = (from, spec) => { const t = resolveModule(from, spec, known, packages); if (t && t !== from && !requiredBy.has(t)) requiredBy.set(t, from); return t && heldMap.has(t) ? t : null; };
    const SPEC_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s+(?:[^'";]+?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bexport\s+(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g;
    const dropSkip = (rel) => { const i = skipped.findIndex(s => s.file === rel); if (i >= 0) { const k = skipped[i].key; skipped.splice(i, 1); skipStats.total--; if (k && skipStats.byReason[k]) skipStats.byReason[k]--; } };
    let queue = [...texts.keys()];
    while (queue.length) {
      const next = [];
      for (const rel of queue) {
        const src = texts.get(rel) || '';
        if (!/\b(?:require|import|export)\b/.test(src)) continue;
        for (const m of src.matchAll(SPEC_RE)) {
          const spec = m[1] || m[2] || m[3] || m[4];
          if (!spec || (!spec.startsWith('.') && !packages.size)) continue;
          const h = resolveHeld(rel, spec); if (!h) continue;
          const held = heldMap.get(h); heldMap.delete(h);
          dropSkip(h);
          const unanalysable = (why) => { requiredUnanalysed.push({ file: h, by: rel, why, policy: held.key }); skipLater(h, `required by ${rel}, but could not be analysed (${why}): what it registers or does is not assessed`, 'required but not analysed'); };
          if (held.size > MAX_BYTES) { unanalysable(`larger than ${Math.round(MAX_BYTES / 1e6 * 10) / 10} MB`); continue; }
          let r; try { r = readSource(held.full); } catch (e) { unanalysable(`could not be read: ${e.code || e.message}`); continue; }
          if (r.sha) shas.set(h, r.sha);
          if (r.error) { unanalysable(r.error); continue; }
          files.push({ full: held.full, rel: h, promotedBy: rel });
          texts.set(h, r.text); next.push(h); known.add(h);
          promotedInfo.push({ file: h, by: rel, policy: held.key });
        }
      }
      queue = next;
    }
    if (promotedInfo.length) notes.push(`analysed although skipped by policy (test or build folder, exclude list, test or minified name), because shipped code requires it: ${promotedInfo.slice(0, 8).map(p => `${p.file} (${p.policy}; required by ${p.by})`).join(', ')}${promotedInfo.length > 8 ? ` and ${promotedInfo.length - 8} more` : ''}`);
  }
  // repo-level auth model: which functions are gates (by what they do), which routers are mounted where, behind what
  const authModel = buildAuthModel(texts, { deadline: started + Math.max(50, budget * 0.6), packages });
  if (authModel.incomplete.length) notes.push(`auth model: time budget share reached before indexing ${authModel.incomplete.length} file(s) (${authModel.incomplete.slice(0, 5).join(', ')}${authModel.incomplete.length > 5 ? ', …' : ''}); middleware defined there is judged by its name only`);
  // round 22 (ruling 3): the scan root's checked-in public-data allow-list (no defaults)
  const publicData = readPublicData(abs);
  if (publicData.error) notes.push(`.chandra-security.json: ${publicData.error}; no table is treated as public data`);
  const publicSet = new Set(publicData.tables);
  // round 25 (ruling 3): entries the owner declares public by design (they count only after two admins approve them)
  const publicEntries = readPublicEntries(abs);
  for (const e of publicEntries.errors) notes.push(`.chandra-security.json publicEntries: ${e}`);
  // round 25 (ruling 3): cookie sessions and CSRF protection, repo-wide (the CSRF rule judges each write against them)
  const csrf = csrfContext(texts);
  const findings = [];
  let pyIndex = null;
  let analysed = 0; let failures = 0; let timedOut = false;
  const scannedFiles = []; // files actually analysed: a stored finding outside them is not "gone", just not looked at
  const analysedFiles = [];
  // round 20 (second pass, ruling 1): endpoints reached through a mount the scanner could not resolve: "auth unknown"
  const handlerExports = new Set();   // round 21b: "file|default" / "file|handler" exports used as a route's handler
  const authUnknown = []; const authStats = { endpoints: 0 }; const authUnmodelled = []; const sinkUnresolved = []; const authEntries = []; const iacUnresolved = [];
  const sinkSites = new Set();                // review r19 (2): "file|rule|function|callee#n" of every sink candidate seen
  // round 20 (fifth pass, REVIEW4 ruling 5): Helm charts: values.yaml next to Chart.yaml, used to render templates/*.yaml
  const helmValues = new Map();
  for (const f of files) { if (!f.config || !f.text || !/(?:^|\/)values\.ya?ml$/i.test(f.rel)) continue; const dir = posix.dirname(f.rel) === '.' ? '' : posix.dirname(f.rel); if (files.some(g => g.rel === (dir ? dir + '/' : '') + 'Chart.yaml')) helmValues.set(dir, parseSimpleYaml(f.text)); }
  const tfTexts = files.filter(f => f.config && f.text && /\.(?:tf|tfvars|hcl)$/i.test(f.rel)).map(f => [f.rel, f.text]);
  const tfOpenVars = terraformOpenVars(tfTexts);
  const tfVarValues = terraformVarValues(tfTexts);     // round 21: literal values of variables and locals
  for (const f of files) {
    if (f.unreadable || f.noScript) continue;
    if (timedOut || Date.now() - started > budget) { timedOut = true; if (!f.secretsOnly) { skipLater(f.rel, `time budget of ${budget} ms reached before this file was analysed`, 'time budget reached'); f.notAnalysed = `the time budget of ${budget} ms was reached first`; } continue; }
    const text = (f.config || f.poly || f.template || f.secretsOnly) ? f.text : texts.get(f.rel);
    if (text === undefined) continue;
    const lens = [authEntries.length, authUnknown.length, authUnmodelled.length, sinkUnresolved.length];
    try {
      const list = f.secretsOnly ? analyzeSecretsOnly(f.rel, text) : f.config ? analyzeConfigFile(f.rel, text, { tfOpenVars, helmValues, tfVarValues }) : f.poly ? analyzePoly(f.rel, text, f.poly) : f.template ? analyzeTemplate(f.rel, text) : analyzeSource(f.rel, text, { auth: authModel, deadline: started + budget, authUnknown, authStats, authUnmodelled, sinkUnresolved, declaredDeps, authEntries, handlerExports, publicData: publicSet, csrf });
      // round 27 (ruling 2): Python web routes (Flask, FastAPI, Django) are entries of the inventory
      // round 28 (ruling 2): their gates are judged across the repository's Python modules
      if (f.poly === 'python' && !f.secretsOnly) {
        if (!pyIndex) pyIndex = buildPyIndex(files.filter(x => x.poly === 'python' && !x.secretsOnly && typeof x.text === 'string').map(x => [x.rel, x.text]));
        const py = pythonRoutes(f.rel, text, { authEntries, authUnmodelled, existing: list, index: pyIndex });
        for (let k = list.length - 1; k >= 0; k--) if (/\/missing-auth$/.test(list[k].ruleId) && py.clearLines.has(list[k].line)) list.splice(k, 1);
        list.push(...py);
      }
      const vendored = (f.config || f.poly || f.template || f.secretsOnly) ? null : vendoredReason(f.rel, text);
      // second review ruling: a vendored file's findings are listed, in the likely-safe tier, never dropped
      // round 21b (memory): every string kept past this file is detached from the file's text (see own() in lexer.js)
      for (const x of list) findings.push(detach(vendored ? likelySafe({ ...x, file: f.rel }, vendored) : { ...x, file: f.rel }));
      for (const s of list.sites || []) sinkSites.add(own(`${f.rel}|${s}`));
      for (const u of list.iacUnresolved || []) iacUnresolved.push(detach({ file: f.rel, ...u }));
      [authEntries, authUnknown, authUnmodelled, sinkUnresolved].forEach((arr, k) => { for (let j = lens[k]; j < arr.length; j++) arr[j] = detach(arr[j]); });
      for (const s of list.skips || []) skipLater(`${f.rel}:${s.line}`, s.reason, 'part of a file not read');
      scannedFiles.push(f.rel);
      if (!f.secretsOnly) { analysed++; analysedFiles.push(f.rel); }
    } catch (e) {
      if (e.code === 'SCAN_BUDGET') { timedOut = true; skipLater(f.rel, `time budget of ${budget} ms reached while this file was analysed: not analysed`, 'time budget reached'); f.notAnalysed = `the time budget of ${budget} ms ran out while it was analysed`; continue; }
      failures++; notes.push(`${f.rel}: analysis failed (${e.message})`); if (!f.secretsOnly) { skipLater(f.rel, `analysis failed (${e.message.slice(0, 120)})`, 'analysis failed'); f.notAnalysed = `analysis failed: ${e.message.slice(0, 80)}`; }
    }
  }
  // round 19 (F4): git history, bounded and offline: a secret removed from the working tree but still committed stays a finding
  let history = null;
  if (opts.history !== false) {
    const cache = new Map();
    const currentText = (rel) => { if (cache.has(rel)) return cache.get(rel); let t = null; try { const p = join(abs, rel); if (existsSync(p) && lstatSync(p).size <= MAX_BYTES) t = readFileSync(p, 'utf8'); } catch { /* gone */ } cache.set(rel, t); return t; };
    history = scanGitHistory(abs, { currentText, maxCommits: opts.historyMaxCommits ?? 1000, timeoutMs: Math.max(2_000, Math.min(20_000, budget - (Date.now() - started))) });
    if (history.note) notes.push(history.note);
    for (const s of history.skipped || []) skipLater(s.file, s.reason, s.key);
    findings.push(...history.findings);
    for (const f of history.files) if (!scannedFiles.includes(f)) scannedFiles.push(f);
  }
  // missing-auth: a handler defined in another scanned file that checks the caller itself is not a gap
  if (findings.some(f => f.ruleId === 'express/missing-auth')) {
    for (let i = findings.length - 1; i >= 0; i--) {
      const f = findings[i];
      if (f.ruleId !== 'express/missing-auth' || isLikelySafe(f)) continue;
      if (f.massAssignment || f.roleCheck) continue;                     // round 24 (ruling 3): a gate does not stop a whole-body write
      const src = texts.get(f.file); if (!src) continue;
      const lineText = src.split('\n')[f.line - 1] || '';
      const why = handlerSelfChecks(lineText, authModel, f.file);
      if (why) findings[i] = likelySafe(f, why);
    }
  }
  if (timedOut) notes.push(`time budget of ${budget} ms reached after ${analysed} of ${files.length} files`);
  // round 21b (ruling 1): code that shipped code requires but that was not analysed (undecodable, unreadable, the time
  // budget, a failure) is an "unknown" entry too, like a required file held back by policy that could not be read
  const ruSeen = new Set(requiredUnanalysed.map(u => u.file));
  for (const f of files) if (f.notAnalysed && !f.secretsOnly && !f.config && !f.poly && !f.template && requiredBy.has(f.rel) && !ruSeen.has(f.rel)) requiredUnanalysed.push({ file: f.rel, by: requiredBy.get(f.rel), why: f.notAnalysed, policy: null });
  if (requiredUnanalysed.length) notes.push(`required by shipped code but not analysed: ${requiredUnanalysed.slice(0, 8).map(p => `${p.file} (${p.why}; required by ${p.by})`).join(', ')}${requiredUnanalysed.length > 8 ? ` and ${requiredUnanalysed.length - 8} more` : ''}: each is an "unknown" entry, and the controls it could affect are partially assessed`);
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
  const coverage = coverageOf(analysedFiles, skipped);
  // round 20 (third pass): web frameworks in package.json dependencies that this scanner has no model for
  const frameworks = [];
  for (const f of files) {
    if (!f.config || !f.text || !/(?:^|\/)package\.json$/.test(f.rel)) continue;
    // round 30 (ruling 2): Fastify is modelled once the scan found a Fastify app (fastify-model.js)
    try { const j = JSON.parse(f.text); for (const dep of UNMODELLED_FW) if (!(dep === 'fastify' && authModel.fastify?.apps > 0) && ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].some(k => j[k] && typeof j[k] === 'object' && dep in j[k])) frameworks.push({ file: f.rel, name: dep, why: `${dep} is a dependency: this scanner has no model of its routes, so access control there is not assessed` }); } catch { /* not JSON */ }
  }
  // round 21b (ruling 3): a handler in its own file that a known route uses is part of that route (judged there from
  // its body), never a separate "unmodelled serverless export" entry
  if (handlerExports.size) {
    for (let i = authEntries.length - 1; i >= 0; i--) {
      const e = authEntries[i];
      if (!(e.state === 'unmodelled' && e.kind === 'serverless' && e.exportName && handlerExports.has(`${e.file}|${e.exportName}`))) continue;
      authEntries.splice(i, 1);
      const j = authUnmodelled.findIndex(u => u.file === e.file && u.line === e.line && u.why === e.why); if (j >= 0) authUnmodelled.splice(j, 1);
    }
  }
  // round 21b (ruling 1): a file shipped code requires that could not be analysed is an "unknown" entry
  for (const u of requiredUnanalysed) {
    const why = `${u.by} requires ${u.file}, which could not be analysed (${u.why}): the routes or handlers it may register are not assessed`;
    authEntries.push({ file: u.file, line: 1, kind: 'module', state: 'unknown', why });
    authUnknown.push({ file: u.file, line: 1, method: 'ALL', path: '(anything it registers)', why });
  }
  // round 21: the state counts come from the WHOLE inventory. Round 23 (ruling 3): so does the stored list: every entry
  // is kept and served (paged), because a confirmation covers exactly the entries the person was shown
  applyPublicEntries(authEntries, publicEntries.entries, notes);
  const stateCounts = {}; for (const e of authEntries) stateCounts[e.state] = (stateCounts[e.state] || 0) + 1;
  coverage.auth = { endpoints: authStats.endpoints, unknownCount: authUnknown.length, unknown: authUnknown.slice(0, 200), unresolvedMounts: (authModel.graph?.unresolved || []).slice(0, 50), unmodelled: authUnmodelled.slice(0, 200), unmodelledCount: authUnmodelled.length, frameworks, entries: authEntries, entryCount: authEntries.length, stateCounts };
  // round 21 (ruling 1): the code hash an inventory confirmation is tied to, with the scanner version (a new scanner may
  // find a different inventory). Round 21b: it covers EVERY file in the scan root that is not git-ignored or in a
  // dependency / tool tree, skipped and excluded ones included, so an edit to any of them resets a confirmation.
  // Ruling 2: server signals, so an empty inventory of code that clearly serves requests is never read as clean.
  // round 22 (ruling 2): a git-ignored file is in the code hash when shipped code requires it or it adds entries
  const entryFiles = new Set(authEntries.map(e => e.file));
  coverage.codeHash = repoCodeHash(abs, listed.all, shas, (rel) => requiredBy.has(rel) || entryFiles.has(rel));
  coverage.inventoryHash = inventoryHashOf(authEntries);
  coverage.inventoryHashPrefix = INVENTORY_HASH_PREFIX;
  coverage.options = scanOptionsOf(opts);
  coverage.optionsHash = optionsHashOf(coverage.options, publicData.tables, publicEntries.entries.map(d => d.id));
  // round 26 (ruling 2): each declaration carries the code hash of the entries it covers (their resolved handlers and
  // middleware chains); an approval holds the hash it was given for, and a different one resets it
  coverage.publicEntries = publicEntries.entries.map(d => { const covered = authEntries.filter(e => e.declared?.id === d.id); return { ...d, matched: covered.length, bind: covered.length ? publicEntryBind(covered) : null }; });
  coverage.publicData = { file: PUBLIC_DATA_FILE, tables: publicData.tables, found: publicData.found, ...(publicData.error ? { error: publicData.error } : {}) };
  coverage.partialScan = partialScanReasons(opts, { timedOut, fileLimit: skipStats.byReason?.['file limit reached'] || 0, budget });
  coverage.hashedFiles = listed.all.length;
  // round 21b (ruling 1): what was not analysed by policy, and why (the HIPAA rows show it), and what shipped code
  // requires but could not be analysed
  coverage.notAnalysed = notAnalysedSummary(skipped, skipStats, opts.exclude || [], promotedInfo);
  coverage.requiredUnanalysed = requiredUnanalysed.slice(0, 200);
  coverage.surface = { signals: serverSignals(files, texts) };
  coverage.iacUnresolved = iacUnresolved.slice(0, 200);
  coverage.injection = { unresolved: sinkUnresolved.slice(0, 200), unresolvedCount: sinkUnresolved.length };
  if (authUnmodelled.length || frameworks.length) notes.unshift(`routes not modelled: ${authUnmodelled.length} route registration(s) and ${frameworks.length} framework dependenc(ies) this scanner has no model for (${[...authUnmodelled.slice(0, 3).map(u => `${u.file}:${u.line}: ${u.why}`), ...frameworks.slice(0, 2).map(x => `${x.file}: ${x.name}`)].join('; ')}): access control there is not assessed`);
  if (sinkUnresolved.length) notes.unshift(`sink calls not followed: ${sinkUnresolved.length} call(s) into a module with a database sink could not be followed to it (${sinkUnresolved.slice(0, 3).map(u => `${u.file}:${u.line} ${u.callee}()`).join('; ')}): injection there is not assessed`);
  if (authUnknown.length) notes.unshift(`auth unknown: ${authUnknown.length} endpoint(s) are reached through a mount the scanner could not resolve (${authUnknown.slice(0, 3).map(u => `${u.method} ${u.path} at ${u.file}:${u.line}: ${u.why}`).join('; ')}${authUnknown.length > 3 ? '; ...' : ''}): access control there is not assessed`);
  if (coverage.codeTotal && coverage.codeAnalysed < coverage.codeTotal) notes.unshift(`coverage: ${coverage.codeAnalysed} of ${coverage.codeTotal} code files analysed (${Object.entries(coverage.byLanguage).filter(([, v]) => v.skipped && CODE_LANGS.has(v.lang)).map(([k, v]) => `${k}: ${v.skipped} not analysed${v.supported ? '' : ', language unsupported'}`).join('; ')}): a clean result covers only what was read`);
  // round 28 (ruling 3): every finding is bound to the code of its enclosing route (handler, helpers, middleware), else
  // its enclosing function, else its file: a decision on it holds only while that code is unchanged
  attachBinds(findings, authEntries, (rel) => texts.get(rel) ?? files.find(x => x.rel === rel)?.text ?? null, authModel.defs);
  coverage.repo = repoIdentity(abs);
  const stats = { root: abs, filesScanned: analysed, likelySafe: likely, filesSkipped, failures, ms: ended - started, dependencies: depsInfo.packages ?? null, advisorySnapshot: depsInfo.snapshot ?? null, semgrep: semgrepInfo };
  const { entryResults, entryCounts } = entryResultsOf(authEntries, findings);
  const sarif = toSarif(findings, { root: abs, version: SCANNER_VERSION, startedAt, endedAt: new Date(ended).toISOString(), notes, extraRuns, skipped, entries: entryResults });
  return { findings, scannedFiles, sinkSites: [...sinkSites], skipped, counts, entryCounts, entryResults, byRule, stats, coverage, history: history ? { ran: history.ran, found: history.findings.length } : null, notes, sarif, summary: summarize(findings, counts, byRule, stats, notes, coverage, entryResults) };
}

/** Round 28: line starts of a text, and the line (1-based) of a character offset. */
function lineStartsOf(text) { const a = [0]; for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) a.push(i + 1); return a; }
function lineAt(starts, off) { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; } return lo + 1; }
const bindHash = (...parts) => createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24);
/** Round 28: the `def` (Python) whose indented block holds `line`, innermost first: { start, end, text } or null. */
function pyEnclosing(lines, line) {
  const ind = (l) => l.match(/^[ \t]*/)[0].length;
  const own = lines[line - 1] ?? '';
  let limit = own.trim() ? ind(own) : Infinity;
  for (let i = line - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l || !l.trim()) continue;
    const m = /^([ \t]*)(?:async\s+)?def\s+\w+\s*\(/.exec(l);
    if (m && (i === line - 1 || m[1].length < limit)) {
      let k = i; while (k > 0 && /^\s*@/.test(lines[k - 1])) k--;
      let j = i + 1; while (j < lines.length && (lines[j].trim() === '' || ind(lines[j]) > m[1].length || /^[ \t]*[)\]]/.test(lines[j]))) j++;
      if (j >= line) return { start: k + 1, end: j, text: lines.slice(k, j).join('\n') };
    }
    if (ind(l) < limit) limit = ind(l);
    if (limit === 0 && !m) return null;
  }
  return null;
}
/**
 * Round 28 (ruling 3): set `bind` on every finding: the code hash of the route entry at its line or whose registration
 * (inline handler) or resolved handler holds it; else of the innermost function around it; else of its whole file.
 * A finding with no readable file (git history, dependencies) keeps no bind and is matched by its line text.
 */
function attachBinds(findings, entries, textOf, defs) {
  const ranges = new Map();          // file -> [{ s, e, bind }]
  const add = (file, s, e, bind) => { if (!file || !bind || !(s <= e)) return; if (!ranges.has(file)) ranges.set(file, []); ranges.get(file).push({ s, e, bind }); };
  const startsCache = new Map();
  const startsOf = (file) => { if (!startsCache.has(file)) { const t = textOf(file); startsCache.set(file, t == null ? null : lineStartsOf(t)); } return startsCache.get(file); };
  const at = new Map();
  for (const e of entries) {
    if (!e.bind) continue;
    at.set(`${e.file}:${e.line}`, e.bind);
    if (Array.isArray(e.span)) add(e.file, e.span[0], e.span[1], e.bind);
    if (e.hspan && e.hspan.file) { const st = startsOf(e.hspan.file); if (st) add(e.hspan.file, lineAt(st, e.hspan.start), lineAt(st, e.hspan.start + Math.max(0, e.hspan.len - 1)), e.bind); }
    delete e.hspan;
  }
  let fnByFile = null;
  const fnsOf = (file) => {
    if (!fnByFile) { fnByFile = new Map(); for (const list of (defs?.values?.() || [])) for (const d of list) if (d.file && d.body != null && Number.isFinite(d.start)) { if (!fnByFile.has(d.file)) fnByFile.set(d.file, []); fnByFile.get(d.file).push(d); } }
    return fnByFile.get(file) || [];
  };
  const pyLines = new Map();
  for (const f of findings) {
    if (f.bind || !f.file || !f.line) continue;
    const direct = at.get(`${f.file}:${f.line}`);
    if (direct) { f.bind = direct; continue; }
    const inside = (ranges.get(f.file) || []).filter(r => r.s <= f.line && f.line <= r.e).sort((a, b) => (a.e - a.s) - (b.e - b.s))[0];
    if (inside) { f.bind = inside.bind; continue; }
    const text = textOf(f.file);
    if (text == null) continue;
    if (/\.py$/i.test(f.file)) {
      if (!pyLines.has(f.file)) pyLines.set(f.file, text.split('\n'));
      const d = pyEnclosing(pyLines.get(f.file), f.line);
      f.bind = d ? bindHash('chandra-fn-bind/1', f.file, d.text) : bindHash('chandra-file-bind/1', f.file, text);
      continue;
    }
    const st = startsOf(f.file);
    const fn = st && fnsOf(f.file).map(d => ({ d, s: lineAt(st, d.start), e: lineAt(st, d.start + Math.max(0, d.body.length - 1)) })).filter(x => x.s <= f.line && f.line <= x.e).sort((a, b) => (a.e - a.s) - (b.e - b.s))[0];
    f.bind = fn ? bindHash('chandra-fn-bind/1', f.file, fn.d.body) : bindHash('chandra-file-bind/1', f.file, text);
  }
}

const HASH_FULL_MAX = 32 * 1024 * 1024;
/**
 * Round 21b (ruling 1): SHA-256 over the scanner version and every listed file (path and content hash), in path order,
 * minus the git-ignored ones. Content hashes already computed while reading are reused; a file over 32 MB is hashed by
 * its size, modification time and first and last MB. A symbolic link is hashed by its target.
 */
export function repoCodeHash(abs, all, shas = new Map(), keepIgnored = () => false) {
  const ignored = gitIgnoredPaths(abs, all.map(f => f.rel));
  const h = createHash('sha256').update(`chandra-security-scan ${SCANNER_VERSION}\n`);
  for (const f of [...all].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    if (ignored.has(f.rel) && !keepIgnored(f.rel)) continue;
    let d = shas.get(f.rel);
    if (!d) {
      try {
        if (f.link) d = 'link:' + readlinkSync(f.full);
        else if (f.size > HASH_FULL_MAX) {
          const fd = openSync(f.full, 'r'); const MB = 1 << 20; const a = Buffer.alloc(MB), b = Buffer.alloc(MB);
          try { readSync(fd, a, 0, MB, 0); readSync(fd, b, 0, MB, Math.max(0, f.size - MB)); } finally { closeSync(fd); }
          d = createHash('sha256').update(`${f.size}:${f.mtimeMs}:`).update(a).update(b).digest('hex');
        } else d = createHash('sha256').update(readFileSync(f.full)).digest('hex');
      } catch (e) { d = `unreadable:${e.code || e.message}`; }
    }
    h.update(`${f.rel}\u0000${d}\n`);
  }
  return h.digest('hex');
}

// ── round 22 (ruling 2): everything that produced an inventory is part of what a confirmation binds to ─────────────
export const PUBLIC_DATA_FILE = '.chandra-security.json';
/** The scan root's public-data allow-list: { found, tables: [lower-case names], error? }. Never a default entry. */
export function readPublicData(abs) {
  const p = join(abs, PUBLIC_DATA_FILE);
  if (!existsSync(p)) return { found: false, tables: [] };
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'));
    const list = j && Array.isArray(j.publicData) ? j.publicData : null;
    if (!list && j && Array.isArray(j.publicEntries)) return { found: true, tables: [] };
    if (!list) return { found: true, tables: [], error: 'has no "publicData" list' };
    const tables = [...new Set(list.filter(x => typeof x === 'string' && /^[\w.$-]{1,80}$/.test(x.trim())).map(x => x.trim().split('.').pop().toLowerCase()))].sort();
    return { found: true, tables, ...(tables.length < list.length ? { error: 'some publicData entries are not table names and were ignored' } : {}) };
  } catch (e) { return { found: true, tables: [], error: `could not be read as JSON (${String(e.message).slice(0, 80)})` }; }
}
/**
 * SHA-256 over the whole inventory (every entry's file, line, kind, state, method and path), in a canonical order.
 * Round 23 (ruling 3): the panel computes the same hash over the entries it received (inventoryHashOf in
 * client/src/panels/securityFindings.js): the UTF-8 text `<prefix>\n` followed by one row per entry, the six fields
 * joined by U+0000 and the rows sorted by UTF-16 code units, each row ended by `\n`.
 */
export const INVENTORY_HASH_PREFIX = `chandra-inventory ${SCANNER_VERSION}`;
export function inventoryHashOf(entries, prefix = INVENTORY_HASH_PREFIX) {
  const rows = (entries || []).map(e => [e.file, e.line, e.kind, e.state, e.method || '', e.path || ''].map(x => String(x ?? '')).join('\u0000')).sort();
  const h = createHash('sha256').update(`${prefix}\n`);
  for (const r of rows) h.update(r + '\n');
  return h.digest('hex');
}
/** The scan options that decide what was looked at: excludes, tests, budgets, limits, extra engines. */
export function scanOptionsOf(opts = {}) {
  return { exclude: [...new Set((opts.exclude || []).map(String))].sort(), includeTests: !!opts.includeTests, timeBudgetMs: opts.timeBudgetMs ?? 120_000, maxFiles: opts.maxFiles ?? 20000,
    semgrep: !!opts.semgrep, deps: opts.deps !== false, history: opts.history !== false };
}
export function optionsHashOf(options, publicTables = [], publicEntryIds = []) {
  return createHash('sha256').update(JSON.stringify({ v: SCANNER_VERSION, options, publicData: [...publicTables].sort(), ...(publicEntryIds.length ? { publicEntries: [...publicEntryIds].sort() } : {}) })).digest('hex');
}

// ── round 25 (ruling 3): public-by-design declarations ──────────────────────────────────────────────────────────────
const DECL_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'ALL']);
/** The id of a declaration: it changes when its method, path or reason changes (an approval is for that exact text). */
export const publicEntryId = (d) => createHash('sha256').update(`chandra-public-entry/1\n${d.method}\n${d.path}\n${d.reason}`).digest('hex').slice(0, 24);
/**
 * `.chandra-security.json` {"publicEntries": [{"method", "path", "reason"}]}: entries the owner states are public by
 * design (a password-reset request, a sign-up form). Each needs a method, a path starting with "/" and a reason of at
 * least 20 characters. A declaration changes nothing by itself: it takes effect only after two different named admins
 * approve it (findings.js approvePublicEntry), and the inventory shows it either way.
 */
export function readPublicEntries(abs) {
  const p = join(abs, PUBLIC_DATA_FILE);
  if (!existsSync(p)) return { entries: [], errors: [] };
  let j; try { j = JSON.parse(readFileSync(p, 'utf8')); } catch { return { entries: [], errors: [] }; }
  if (!j || j.publicEntries == null) return { entries: [], errors: [] };
  if (!Array.isArray(j.publicEntries)) return { entries: [], errors: ['is not a list; no entry is declared public'] };
  const entries = []; const errors = [];
  for (const [i, x] of j.publicEntries.slice(0, 200).entries()) {
    const method = String(x?.method || '').trim().toUpperCase();
    const path = String(x?.path || '').trim();
    const reason = String(x?.reason || '').normalize('NFKC').trim().slice(0, 500);
    if (!DECL_METHODS.has(method) || !/^\/[^\s]{0,300}$/.test(path)) { errors.push(`entry ${i + 1} needs a method (GET, POST, ...) and a path starting with "/": ignored`); continue; }
    if (reason.replace(/\s+/g, '').length < 20) { errors.push(`${method} ${path} needs a reason of at least 20 characters: ignored`); continue; }
    const d = { method, path, reason };
    entries.push({ ...d, id: publicEntryId(d) });
  }
  return { entries, errors };
}
/** Round 26 (ruling 2): the code hash of the entries a declaration covers (each entry's `bind`, with its place). */
export const publicEntryBind = (entries) => createHash('sha256').update(`chandra-public-entry-bind/1\n${entries.map(e => `${e.file}\u0000${e.method}\u0000${e.path}\u0000${e.bind || 'unbound'}`).sort().join('\n')}`).digest('hex').slice(0, 24);
const declPath = (p) => String(p || '').replace(/\/+$/, '').toLowerCase() || '/';
/**
 * Mark the inventory entries a declaration names (same method, same path). Only an entry that is a gap or unknown for
 * want of authentication can be declared public: a role, tenant, identity or whole-body-write problem is not about who
 * may call it, and a declaration does not cover it. Declarations that name nothing (or nothing they can cover) are noted.
 */
export function applyPublicEntries(entries, decls, notes = []) {
  for (const d of decls) {
    const named = entries.filter(e => e.kind === 'route' && (e.method === d.method || d.method === 'ALL') && declPath(e.path) === declPath(d.path));
    if (!named.length) { notes.push(`.chandra-security.json declares ${d.method} ${d.path} public, but no such entry point was found in this scan: the declaration has no effect`); continue; }
    const ok = named.filter(e => !e.issue && (e.state === 'gap' || e.state === 'unknown'));
    for (const e of ok) e.declared = { id: d.id, reason: d.reason };
    if (ok.length < named.length) notes.push(`.chandra-security.json declares ${d.method} ${d.path} public, but ${named.length - ok.length} matching entr${named.length - ok.length === 1 ? 'y has' : 'ies have'} a problem a declaration does not cover (it is already gated or public, or it has a role, tenant, identity or whole-body-write problem)`);
  }
}

/** Why this scan looked at less than the whole application (an exclude list, a budget or file limit reached). */
export function partialScanReasons(opts = {}, { timedOut = false, fileLimit = 0, budget = 120_000 } = {}) {
  const out = [];
  const ex = (opts.exclude || []).map(String);
  if (ex.length) out.push({ key: 'exclude list', why: `the scan was given the exclude list ${ex.map(x => JSON.stringify(x)).join(', ')}` });
  if (timedOut) out.push({ key: 'time budget', why: `the time budget of ${budget} ms ran out before every file was analysed` });
  if (fileLimit) out.push({ key: 'file limit', why: `the file limit was reached: ${fileLimit} file(s) were not analysed` });
  return out;
}

/** Round 21b: policy skips grouped by reason (code files and folders), for the HIPAA rows: what and why. */
export function notAnalysedSummary(skipped, skipStats, exclude = [], promoted = []) {
  const groups = new Map();
  for (const s of skipped) {
    if (!POLICY_KEYS.has(s.key) && s.key !== 'required but not analysed') continue;
    if (s.kind === 'file' && !CODE_LANGS.has(languageOf(s.file)) && s.key !== 'excluded by request') continue;
    if (!groups.has(s.key)) groups.set(s.key, { key: s.key, reason: s.reason, count: 0, examples: [] });
    const g = groups.get(s.key); g.count++; if (g.examples.length < 5) g.examples.push(s.file);
  }
  for (const g of groups.values()) if (skipStats?.byReason?.[g.key] > g.count && g.key !== 'required but not analysed') g.counted = skipStats.byReason[g.key];
  const out = [...groups.values()];
  if (exclude.length) out.unshift({ key: 'exclude list', reason: `this scan was given the exclude list ${exclude.map(x => JSON.stringify(String(x))).join(', ')}${promoted.some(p => p.policy === 'excluded by request') ? `; analysed anyway because shipped code requires them: ${promoted.filter(p => p.policy === 'excluded by request').slice(0, 5).map(p => p.file).join(', ')}` : ''}`, count: exclude.length, examples: exclude.slice(0, 5).map(String) });
  return out.slice(0, 30);
}

/** Round 21: SHA-256 over the scanner version and every analysed file (path and content), in path order. */
export function codeHashOf(rels, textOf) {
  const h = createHash('sha256').update(`chandra-security-scan ${SCANNER_VERSION}\n`);
  for (const rel of [...new Set(rels)].sort()) h.update(`${rel}\u0000${createHash('sha256').update(String(textOf(rel) ?? '')).digest('hex')}\n`);
  return h.digest('hex');
}

// Round 21 (ruling 2): signs that the code receives network requests. With 0 entry points in the inventory they make
// (a)(1) and (d) "partial": the scanner did not recognise how the application is reached.
const SERVER_DEPS = ['express', 'koa', 'fastify', 'hono', 'next', '@vercel/node', '@hapi/hapi', 'hapi', 'restify', 'polka', 'connect', 'micro', '@nestjs/core', '@nestjs/platform-express', 'h3', 'elysia', 'sirv', 'serve-static', 'koa-static', 'serverless-http', '@netlify/functions', '@azure/functions', 'firebase-functions', '@sveltejs/kit', 'nuxt', '@remix-run/node', 'astro', 'socket.io', 'ws', '@apollo/server', 'apollo-server', 'graphql-yoga', 'uWebSockets.js', 'http-server', 'feathers', '@feathersjs/feathers', 'sails', 'loopback', '@loopback/rest', 'adonis', '@adonisjs/core'];
const SIGNAL_CODE = [
  [/(?:require\s*\(\s*|\bfrom\s+|\bimport\s+)['"](?:node:)?(https?|http2|net|tls|dgram)['"]/, (m) => `imports node:${m[1]}`],
  [/\bcreate(?:Secure)?Server\s*\(/, () => 'calls createServer('],
  [/\bnew\s+(?:[A-Za-z_$][\w$]*\s*\.\s*)?Server\s*\(/, () => 'constructs a Server'],
  [/\.\s*listen\s*\(/, () => 'calls listen('],
  [/\bexport\s+default\s+(?:async\s+)?(?:function\b|\()/, (m, rel) => (/(?:^|\/)(?:api|functions)\//.test(rel) ? 'exports a default function under api/ or functions/' : null)],
];
const SIGNAL_POLY = /^\s*(?:from\s+(?:flask|fastapi|django|starlette|aiohttp|tornado|sanic|bottle|falcon)\b|import\s+(?:flask|fastapi|django|aiohttp|tornado)\b)|"net\/http"|"github\.com\/(?:gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi|gorilla\/mux)|@(?:RestController|Controller|GetMapping|PostMapping|RequestMapping|Path)\b|extends\s+HttpServlet\b/m;
export function serverSignals(files, texts) {
  const out = []; const add = (file, why) => { if (out.length < 50 && !out.some(x => x.file === file && x.why === why)) out.push({ file, why }); };
  for (const f of files) {
    const base = f.rel.split('/').pop();
    if (/^(?:vercel\.json|netlify\.toml|serverless\.ya?ml|now\.json|app\.yaml|fly\.toml|render\.yaml|Procfile)$/i.test(base)) add(f.rel, `${base} (a deployment config for a web service)`);
    if (f.config && /^(?:Dockerfile|Containerfile)(?:\..+)?$|\.dockerfile$/i.test(base) && /^\s*EXPOSE\s+\S/im.test(f.text || '')) add(f.rel, 'Dockerfile EXPOSE (the container serves a port)');
    if (f.config && /(?:^|\/)package\.json$/.test(f.rel) && f.text) {
      try { const j = JSON.parse(f.text); for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) for (const dep of SERVER_DEPS) if (j[k] && typeof j[k] === 'object' && dep in j[k]) add(f.rel, `depends on ${dep}`); } catch { /* not JSON */ }
    }
    if (f.poly && f.text && SIGNAL_POLY.test(f.text)) add(f.rel, `${f.poly} web framework or server import`);
    const t = texts.get(f.rel);
    if (t && t.length <= 400_000) for (const [re, why] of SIGNAL_CODE) { const m = re.exec(t); if (m) { const w = why(m, f.rel); if (w) add(f.rel, w); } }
  }
  return out;
}

// skip reasons that are policy (not shipped, generated, excluded on purpose): they do not count against coverage
const POLICY_KEYS = new Set(['test folder', 'build output', 'excluded by request', 'test file', 'type declarations', 'minified bundle', 'third-party or tool folder', 'symlink', 'markup without script']);
/**
 * Round 19 (F2): files analysed vs not analysed per language. `codeAnalysed / codeTotal` counts code files only (any
 * language, supported or not); config and IaC files are listed per language too. A clean result is worth only as
 * much as this ratio.
 */
export function coverageOf(analysedFiles, skipped) {
  const byLanguage = {};
  const bump = (lang, k) => { if (!lang) return; (byLanguage[lang] ||= { lang, analysed: 0, skipped: 0, supported: SUPPORTED_LANGS.has(lang), code: CODE_LANGS.has(lang) })[k]++; };
  for (const rel of analysedFiles) bump(languageOf(rel), 'analysed');
  for (const s of skipped || []) if (s.kind === 'file' && !POLICY_KEYS.has(s.key)) bump(languageOf(s.file), 'skipped');
  let codeAnalysed = 0, codeTotal = 0;
  for (const v of Object.values(byLanguage)) if (v.code) { codeAnalysed += v.analysed; codeTotal += v.analysed + v.skipped; }
  return { byLanguage, codeAnalysed, codeTotal, ratio: codeTotal ? Math.round((codeAnalysed / codeTotal) * 1000) / 1000 : null };
}

// ── round 26 (ruling 3): entry points that are not cleared are results of their own ─────────────────────────────────
// An entry that is a gap (with no finding of its own at that line), authz-unknown, unknown or unmodelled is a SARIF
// result (chandra/entry-*), with a level and its HIPAA tags, and counts toward the CLI's --fail-on. They are not main
// findings: the findings list and its counts are unchanged.
const ENTRY_RESULT = {
  gap: { ruleId: 'chandra/entry-gap', severity: 'high', what: 'a gap: protected data with no gate that always runs, or a role, tenant or identity problem' },
  'authz-unknown': { ruleId: 'chandra/entry-authz-unknown', severity: 'high', what: 'authz-unknown: a signed-in caller names a record by id and nothing ties it to the caller, so authorization was not assessed' },
  // round 27 (ruling 2): a gate the scanner cannot resolve (a missing file, an unknown package) is counted at high
  'unresolved-gate': { ruleId: 'chandra/entry-unresolved-gate', severity: 'high', what: 'an unresolved gate: its only gate comes from a file that does not exist or a package the scanner cannot read, so it is not counted as gated' },
  unknown: { ruleId: 'chandra/entry-unassessed', severity: 'medium', what: 'unknown: the scanner could not tell whether a gate covers it, so access control was not assessed' },
  unmodelled: { ruleId: 'chandra/entry-unassessed', severity: 'medium', what: 'unmodelled: a way in the scanner recognises but has no model for, so access control was not assessed' },
};
export function entryResultsOf(entries, findings) {
  const findingAt = new Set((findings || []).filter(f => f.tier !== 'likely-safe').map(f => `${f.file}:${f.line}`));
  const entryResults = [];
  for (const e of entries || []) {
    const spec = ENTRY_RESULT[e.state]; if (!spec) continue;
    if (e.state === 'gap' && findingAt.has(`${e.file}:${e.line}`)) continue;            // its finding is the result
    const name = e.label || [e.kind, e.method, e.path].filter(Boolean).join(' ');
    entryResults.push({ ruleId: spec.ruleId, severity: spec.severity, state: e.state, file: e.file, line: e.line, message: `${name} is ${spec.what}: ${String(e.why || '').slice(0, 300)}`, snippet: '' });
  }
  const entryCounts = Object.fromEntries(SEVERITY_ORDER.map(s => [s, 0]));
  for (const r of entryResults) entryCounts[r.severity]++;
  return { entryResults, entryCounts };
}

export function summarize(findings, counts, byRule, stats, notes = [], coverage = null, entryResults = []) {
  const lines = [];
  lines.push(`security.scan: ${findings.length} finding(s) in ${stats.filesScanned} file(s), ${stats.ms} ms${stats.likelySafe ? ` (${stats.likelySafe} of them likely safe, listed last)` : ''}`);
  if (entryResults.length) {
    const by = entryResults.reduce((m, r) => { m[r.state] = (m[r.state] || 0) + 1; return m; }, {});
    lines.push(`entry points not cleared: ${Object.entries(by).map(([k, v]) => `${v} ${k}`).join(', ')} (each a SARIF result; counted by --fail-on)`);
    for (const r of entryResults.slice(0, 5)) lines.push(`  [${r.state}] ${r.file}:${r.line} ${r.message.slice(0, 160)}`);
  }
  if (coverage?.codeTotal && coverage.codeAnalysed < coverage.codeTotal) lines.push(`coverage: ${coverage.codeAnalysed} of ${coverage.codeTotal} code files analysed; findings and "no findings" cover only those`);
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
