#!/usr/bin/env node
// Paired bake-off: run app-bench once per model on the sealed hidden suite, pair each candidate against the base,
// post one signed forge receipt per model, write report.md.
//   node scripts/forge/bakeoff.mjs --hidden <dir> --seal <seal.json> --models a,b,c --base a [--minutes 20]
//   node scripts/forge/bakeoff.mjs --dry-run --results a=<folder|results.json>,b=<folder> --base a [--report-dir <dir>] [--seal s --hidden h]
// --dry-run skips app-bench and every POST, and reads results that already exist. A trailing '!incomplete' on a --results path
// (model=<path>!incomplete) marks that model's run as incomplete, as a non-zero bench exit would.
// Exit codes: 4 seal mismatch (before the run, or the sealed suite changed during it), 5 base missing (nothing scored or posted),
// 6 a model errored or was incomplete, 7 a receipt POST failed, 8 the host guard refused (MODEL_HOSTS / CHANDRA_HOME_OLLAMA).
// report.md is written before any receipt is posted.
// The sealed suite is never written: after the seal check, specs/ and acceptance/ are copied to <report-dir>/bench/ and
// app-bench runs there (its runs/ and the agents' workspaces land in the copy). The seal is checked again at the end
// (sealStillOk, in the report and every receipt).
// Hidden specs go to fraymus-home only: app-bench gets MODEL_HOSTS naming fraymus-home alone (CHANDRA_HOME_OLLAMA, private or
// Tailscale, else 100.99.98.101), and an operator MODEL_HOSTS naming any other machine is refused. The pool still keeps an
// implicit `local` host and may fail over to it, so every app-bench row records hostsSeen: a row served by any other machine
// is unpaired and flagged offHost.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkSeal } from '../../server/forge/seal.js';
import { pairedVerdict } from '../../server/forge/paired.js';
import { copyBenchSuite, dedupe, foreignModelHosts, homeModelHosts, homeOllama, markOffHost } from './bakeoff-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const argv = process.argv.slice(2);
const flag = n => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const die = (m, code = 1) => { console.error(m); process.exit(code); };

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const reportDir = opt('--report-dir', `F:/Claude-Work/model-forge/bakeoff/${stamp}`);
// static imports above must stay free of server/db.js; server modules (model-pool -> db.js) open <CHANDRA_DATA_DIR>/chandra.db on import: always a scratch folder, never the repo's data/ or a caller's env
process.env.CHANDRA_DATA_DIR = path.join(path.resolve(reportDir), 'data');
const dry = flag('--dry-run');
const hidden = opt('--hidden'), sealPath = opt('--seal');
const base = opt('--base', 'qwen3:14b');
const minutes = opt('--minutes', '20');
const resultsArg = opt('--results');
let models = dedupe((opt('--models', '') || '').split(',').map(s => s.trim()).filter(Boolean));
const given = new Map();
if (resultsArg) for (const pair of resultsArg.split(',')) { const i = pair.indexOf('='); if (i > 0) given.set(pair.slice(0, i), pair.slice(i + 1)); }
if (dry && !models.length) models = [...given.keys()];
if (!models.length) die('usage: bakeoff.mjs --hidden <dir> --seal <seal.json> --models a,b --base a  (or --dry-run --results a=<path>,b=<path>)');
if (!models.includes(base)) models.unshift(base);
if (!dry && (!hidden || !sealPath)) die('--hidden and --seal are required unless --dry-run');

// 0. hidden specs go to fraymus-home and nowhere else
let homeUrl;
try { homeUrl = homeOllama(process.env); } catch (e) { die(`host guard: ${e.message}`, 8); }
const foreign = foreignModelHosts(process.env.MODEL_HOSTS, homeUrl);
if (foreign.length) die(`host guard: MODEL_HOSTS names a machine other than fraymus-home (${homeUrl}): ${foreign.join(' ; ')}\nunset it (the bake-off sets its own) or name fraymus-home only`, 8);
const benchHosts = homeModelHosts(homeUrl);

// 1. the suite must still be the sealed one
let seal = null;
if (sealPath) seal = JSON.parse(fs.readFileSync(sealPath, 'utf8'));
if (seal && hidden) {
  const check = checkSeal(hidden, seal);
  if (!check.ok) die(`seal mismatch:\n${JSON.stringify({ changed: check.changed, added: check.added, removed: check.removed }, null, 2)}`, 4);
} else if (!dry) die('seal could not be checked', 4);
const sealRoot = seal?.root ?? null;

// 1b. the bench's own copy of specs/ and acceptance/: app-bench writes runs/ and workspaces under its --root, never the sealed suite
const benchRoot = path.join(path.resolve(reportDir), 'bench');
if (hidden) {
  const norm = p => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const rel = path.relative(norm(hidden), norm(reportDir));
  if (!(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))) die(`--report-dir ${reportDir} is inside --hidden ${hidden}: the sealed suite is never written`);
}
if (!dry) {
  try { copyBenchSuite(hidden, benchRoot); } catch (e) { die(`could not copy the suite for the bench: ${e.message}`); }
  console.log(`[bakeoff] bench copy (specs/ + acceptance/) -> ${benchRoot}`);
}

// 2. production num_ctx, read the way the pool reads it (MODEL_HOSTS -> parseHosts -> host.ctx); never overridden
async function productionCtx() {
  try {
    const { parseHosts } = await import(pathToFileURL(path.join(REPO, 'server', 'intelligence', 'model-pool.js')).href);
    // the spec app-bench is given (fraymus-home only); parseHosts appends an implicit local host, which is not part of it
    const ctxs = parseHosts(benchHosts).hosts.filter(h => !h.local).map(h => h.ctx ?? null);
    const source = 'bake-off MODEL_HOSTS (fraymus-home only) via parseHosts';
    if (!ctxs.length || ctxs.some(c => c == null)) return { numCtx: null, numCtxSource: `${source}: a host has no fixed window (the model's own Modelfile decides)` };
    return { numCtx: Math.max(...ctxs), numCtxSource: source };
  } catch (e) { return { numCtx: null, numCtxSource: `could not read pool config: ${e.message}` }; }
}

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const safeModel = m => m.replace(/[^a-zA-Z0-9.-]+/g, '_'); // app-bench's folder suffix
const listRuns = root => { try { return fs.readdirSync(path.join(root, 'runs')); } catch { return []; } };

// 3. get a results.json per model
function locate(model) {
  if (dry) {
    let p = given.get(model);
    if (!p) return { error: 'no --results entry' };
    const incomplete = p.endsWith('!incomplete');
    if (incomplete) p = p.slice(0, -'!incomplete'.length);
    const file = fs.existsSync(p) && fs.statSync(p).isDirectory() ? path.join(p, 'results.json') : p;
    return fs.existsSync(file) ? { file, incomplete } : { error: `no results.json at ${file}` };
  }
  const before = new Set(listRuns(benchRoot));
  console.log(`[bakeoff] app-bench ${model} ...`);
  const run = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'app-bench.mjs'), '--root', benchRoot, '--model', model, '--minutes', minutes],
    { stdio: 'inherit', cwd: REPO, env: { ...process.env, MODEL_HOSTS: benchHosts } });
  const fresh = listRuns(benchRoot).filter(n => !before.has(n) && n.endsWith(`-${safeModel(model)}`)).sort();
  const dir = fresh.at(-1);
  const file = dir && path.join(benchRoot, 'runs', dir, 'results.json');
  if (!file || !fs.existsSync(file)) return { error: `bench exit ${run.status}, no results.json produced` };
  return { file, incomplete: run.status !== 0 };
}

const { numCtx, numCtxSource } = await productionCtx();
const sum = (rows, k) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);

const per = new Map();
for (const model of models) {
  const got = locate(model);
  if (got.error) { per.set(model, { model, error: got.error }); continue; }
  const bytes = fs.readFileSync(got.file);
  const marked = markOffHost(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')).results ?? [], homeUrl);
  per.set(model, { model, file: got.file, bytes, rows: marked.rows, offHosts: marked.offHosts, incomplete: got.incomplete, sha: sha256(bytes) });
}

// the sealed suite must be byte-identical after the run (nothing above writes it; this proves it)
const sealStillOk = seal && hidden ? checkSeal(hidden, seal).ok : null;
const isOffHost = row => row?.offHost === true;

const baseRun = per.get(base);
const baseMissing = Boolean(baseRun?.error);
const baseIncomplete = !baseMissing && baseRun.incomplete === true;
const lines = ['| Model | Passed/of | Verdict vs base | p | Mean min/spec | Tokens/s | Notes |', '|---|---|---|---|---|---|---|'];
const bodies = [];
for (const model of models) {
  const r = per.get(model);
  if (r.error) { lines.push(`| ${model} | - | - | - | - | - | ${r.error} |`); continue; }
  const passed = r.rows.filter(x => x.pass === true).length, of = r.rows.length;
  const wall = sum(r.rows, 'seconds'), tIn = sum(r.rows, 'tokensIn'), tOut = sum(r.rows, 'tokensOut');
  let v = null, verdict = model === base ? 'base' : 'unscored', downgraded = null;
  if (model !== base && !baseMissing) {
    v = pairedVerdict(baseRun.rows, r.rows, { isOffHost }); verdict = v.verdict;
    if (baseIncomplete && verdict === 'better') { verdict = 'inconclusive'; downgraded = 'base incomplete'; }
  }
  const offRows = r.rows.filter(isOffHost).length;
  const detail = { sealRoot, sealStillOk, verdict, wins: v?.wins ?? null, losses: v?.losses ?? null, p: v?.p ?? null, passed, of,
    numCtx, numCtxSource, ...(r.incomplete ? { incomplete: true } : {}), ...(v?.unpaired.length ? { unpaired: v.unpaired.length } : {}),
    ...(model !== base && baseIncomplete ? { baseIncomplete: true } : {}), ...(downgraded ? { downgraded } : {}),
    ...(offRows ? { offHost: true, offHostRows: offRows, offHosts: r.offHosts } : {}), ...(v?.offHost.length ? { offHostSpecs: v.offHost.length } : {}) };
  if (!baseMissing || model === base) {
    bodies.push({ step: 'bakeoff', subject: model, artifactSha256: r.sha,
      // the receipt names fraymus-home: off-host rows are unpaired above and counted in detail.offHostRows
      timing: { host: 'fraymus-home', hardware: 'rtx5070-12g', wallSeconds: wall, tokensIn: tIn, tokensOut: tOut }, detail });
  }
  const notes = [r.incomplete ? 'incomplete' : '', baseIncomplete && model !== base ? 'BASE INCOMPLETE' : '', downgraded ? `downgraded: ${downgraded}` : '',
    v?.unpaired.length ? `${v.unpaired.length} unpaired` : '', offRows ? `${offRows} off-host (${r.offHosts.join(' ')})` : '', v ? `${v.wins}W/${v.losses}L/${v.ties}T` : ''].filter(Boolean).join(', ');
  lines.push(`| ${model} | ${passed}/${of} | ${verdict} | ${v ? v.p : '-'} | ${of ? (wall / of / 60).toFixed(1) : '-'} | ${wall ? (tOut / wall).toFixed(1) : '-'} | ${notes} |`);
}

const anyFailed = [...per.values()].some(r => r.error || r.incomplete);
const offAll = [...new Set([...per.values()].flatMap(r => r.offHosts ?? []))].sort();
const offWarn = offAll.length ? `\n**OFF-HOST: some calls were served by a machine other than fraymus-home (${offAll.join(', ')}); those specs are unpaired and flagged offHost.**\n` : '';
const sealWarn = sealStillOk === false ? '\n**SEAL BROKEN DURING THE RUN: the sealed suite no longer matches seal.json. Every receipt records sealStillOk:false.**\n' : '';
const warn = sealWarn + offWarn + (baseMissing ? `\n**BASE MISSING (${baseRun.error}): nothing was scored and no candidate receipts were posted.**\n`
  : baseIncomplete ? '\n**BASE INCOMPLETE: candidates are paired against a truncated base; "better" verdicts were downgraded to inconclusive.**\n' : '');
// report first, so a failed POST cannot lose it
fs.mkdirSync(reportDir, { recursive: true });
const md = `# Model Forge bake-off ${stamp}\n\nBase: ${base}. Seal root: ${sealRoot ?? 'not checked'}. Seal still ok after the run: ${sealStillOk ?? 'not checked'}. Model host: fraymus-home (${homeUrl}). num_ctx: ${numCtx ?? 'null'} (${numCtxSource}).${dry ? ' DRY RUN: nothing posted.' : ''}\n${warn}\n${lines.join('\n')}\n`;
fs.writeFileSync(path.join(reportDir, 'report.md'), md);
console.log(md);
console.log(`report -> ${path.join(reportDir, 'report.md')}`);

if (baseMissing) process.exit(5);

const outcomes = [];
for (const body of bodies) {
  if (dry) { console.log(`[dry-run] would POST ${JSON.stringify(body)}`); continue; }
  try { const { postForgeReceipt } = await import('./forge-client.mjs'); const res = await postForgeReceipt(body); outcomes.push({ model: body.subject, id: res.id }); console.log(`receipt ${body.subject} -> ${res.id}`); }
  catch (e) { outcomes.push({ model: body.subject, error: String(e.message || e) }); console.error(`receipt ${body.subject} FAILED: ${e.message}`); }
}
if (outcomes.length) fs.writeFileSync(path.join(reportDir, 'receipts.json'), JSON.stringify(outcomes, null, 2));
if (sealStillOk === false) process.exit(4);
if (outcomes.some(o => o.error)) process.exit(7);
process.exit(anyFailed ? 6 : 0);
