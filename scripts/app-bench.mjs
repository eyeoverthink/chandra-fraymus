#!/usr/bin/env node
// App-builder benchmark (gauntlet r3, 2026-12-07; hidden acceptance tests and per-run model, r4). Runs each small spec through
// server/agent/app-builder.js on the REAL model pool and reports, per spec: hidden acceptance pass/fail, the model's own
// tests (pass count), milestones ok/failed, time, model calls and tokens.
//
//   node scripts/app-bench.mjs --root F:/Claude-Work/chandra-gauntlet/r4-app/bench [--only todo-auth,csv-import] [--fixRounds 2] [--attempts 3] [--model qwen3:32b]
//   node scripts/app-bench.mjs --root <bench root> --grade <run folder>    (hidden acceptance tests only, on an earlier run's projects)
//   node scripts/app-bench.mjs --check [--root test/fixtures/app-bench]   (CI / offline: fixtures + permission/model readiness; no GPU build)
//
// <root>/specs/*.json hold {name, spec}. Everything else is scratch under <root>/runs/<timestamp>[-model]/: its own
// CHANDRA_DATA_DIR, its own workspace, one project folder per spec. The build plan is approved by this script (the operator's
// own scratch run); run-level approval requests for workspace.* inside the project are approved and COUNTED as human glue;
// anything else is denied. Specs use Node built-ins only: nothing is installed.
//
// Grading (r4): a spec passes ONLY when its hidden acceptance test <root>/acceptance/<spec>.test.mjs passes. Those files live
// outside the workspace, are never shown to the model, and their failures never reach a fix round (fix rounds see only the
// model's own tests). They start the built app the way the builder runs tests: node under the permission model, reading only
// the project and the acceptance folder, writing only the project, no child processes, minimal env (r4 security V-1).
// The pool is checked first (GET <server>/api/intelligence/model-pool, else a direct host check); if no host answers, the
// script stops without running anything.
// Model calls (R8, 2026-12-08) go THROUGH the live server's pool (POST /api/intelligence/model-pool/relay/…, admin scope,
// with the operator secret from CHANDRA_OPERATOR_SECRET, --operatorSecretFile or data/keys/operator-secret.txt — the main
// checkout's when run from a worktree), so the bench and the live server share one queue for fraymus-home's single
// Ollama slot. Without the server or the secret, or with --direct, the bench uses its own in-process pool as before
// (a second client on home: both wait inside Ollama). In relay mode a model swap (CHANDRA_ALLOW_MODEL_SWAP) is the live
// server's to make, not the bench's.
//
// See docs/APP-BUILDER-BENCH.md for the operator re-run recipe.
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const hasFlag = name => process.argv.includes(`--${name}`);

/** "ℹ tests N / ℹ pass N" (spec reporter) or "# tests N / # pass N" (tap) from a node:test run's output. */
export function testCounts(text) {
  const num = key => { const m = [...String(text ?? '').matchAll(new RegExp(`(?:ℹ|#) ${key} (\\d+)`, 'g'))].at(-1); return m ? Number(m[1]) : null; };
  return { tests: num('tests'), pass: num('pass'), fail: num('fail') };
}

/**
 * Where the live server's operator secret may be read (R8, 2026-12-08: the relay needs it). This checkout's data/ first;
 * a bench run from a git worktree (<main>/.claude/worktrees/<name>) also looks in the main checkout's data/, where the
 * live server runs. CHANDRA_OPERATOR_SECRET and --operatorSecretFile are read by the caller first. Pure.
 */
export function operatorSecretDirs(repo) {
  const dirs = [path.join(repo, 'data')];
  const m = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(repo);
  if (m) dirs.push(path.join(m[1], 'data'));
  return dirs;
}

/**
 * Relay or direct? (R8, 2026-12-08.) fraymus-home's Ollama has one slot. A bench with its own in-process pool is a second
 * client the live server's pool cannot see: both queue inside Ollama, the live server's 0.3 s calls took 20–43 s and new
 * requests waited minutes. So the bench sends its calls through the live server's pool (one queue) whenever that server
 * answers and the operator secret is readable; --direct keeps the old in-process pool. Pure.
 */
export function chooseBenchRoute({ direct = false, poolStatus = null, secret = null } = {}) {
  if (direct) return { mode: 'direct', why: '--direct: in-process pool (competes with the live server for home\'s single slot)' };
  if (!poolStatus) return { mode: 'direct', why: 'the live server does not answer: in-process pool' };
  if (!secret) return { mode: 'direct', why: 'no operator secret readable (CHANDRA_OPERATOR_SECRET, --operatorSecretFile, data/keys/operator-secret.txt): in-process pool, competing with the live server for home\'s single slot' };
  return { mode: 'relay', why: 'through the live server\'s pool: one queue for home\'s single slot' };
}

const SERVER_DIR = path.join(REPO, 'server');
const load = rel => import(pathToFileURL(path.join(SERVER_DIR, rel)).href);

/** Offline / CI readiness: fixtures present, permission flags, optional model-pool probe. Never starts a build. */
export async function runCheck({ root = path.join(REPO, 'test/fixtures/app-bench'), server = 'http://127.0.0.1:8787', probePool = true } = {}) {
  const { permissionFlagSupport } = await load('agent/app-builder.js');
  const support = permissionFlagSupport();
  const specsDir = path.join(root, 'specs');
  const acceptDir = path.join(root, 'acceptance');
  const goldenDir = path.join(root, 'golden');
  const specs = [];
  for (const name of (await fs.readdir(specsDir)).filter(n => n.endsWith('.json')).sort()) {
    const spec = JSON.parse((await fs.readFile(path.join(specsDir, name), 'utf8')).replace(/^\uFEFF/, ''));
    const accept = path.join(acceptDir, `${spec.name}.test.mjs`);
    try { await fs.access(accept); } catch { throw new Error(`missing acceptance test for ${spec.name}: ${accept}`); }
    specs.push({ name: spec.name, specFile: name, acceptance: accept });
  }
  if (!specs.length) throw new Error(`no specs under ${specsDir}`);
  let goldenOk = false;
  try { await fs.access(path.join(goldenDir, specs[0].name, 'src', 'app.js')); goldenOk = true; } catch { goldenOk = false; }

  let pool = { probed: false, healthy: false, detail: null };
  if (probePool) {
    pool.probed = true;
    try {
      const res = await fetch(`${server}/api/intelligence/model-pool`, { signal: AbortSignal.timeout(5_000) });
      if (res.ok) {
        const body = await res.json();
        pool.detail = body;
        pool.healthy = Boolean(body?.hosts?.some(h => h.healthy));
      } else pool.detail = { status: res.status };
    } catch (error) {
      pool.detail = { error: String(error.message || error).slice(0, 200) };
      // Direct host check when the live server is down (same as the real bench).
      try {
        process.env.CHANDRA_NO_LOOPS = process.env.CHANDRA_NO_LOOPS || '1';
        const mod = await load('intelligence/model-pool.js');
        const direct = await mod.checkAllHosts();
        pool.detail = { serverUnreachable: true, direct };
        pool.healthy = Boolean(direct.hosts?.some(h => h.healthy));
      } catch (inner) {
        pool.detail = { ...(pool.detail || {}), directError: String(inner.message || inner).slice(0, 200) };
      }
    }
  }

  return {
    ok: specs.length > 0,
    root,
    specs,
    goldenOk,
    permission: support,
    modelPool: pool,
    realModelReady: support.ready && pool.healthy,
    next: support.ready
      ? (pool.healthy
        ? 'Real-model bench can run: node scripts/app-bench.mjs --root <bench-root> [--model qwen3:14b]'
        : 'Fixtures/permission OK; no healthy model host. Start Ollama/pool (or set MODEL_HOSTS), then re-run without --check.')
      : `Permission model needs Node ${support.enginesRequired} (this is ${support.node}). CI measured prompting/scaffolding/glossary only; re-run real bench on Node >=25 + GPU/pool.`,
  };
}

async function acceptance({ acceptDir, name, projectDir, runConstrained }) {
  const file = path.join(acceptDir, `${name}.test.mjs`);
  try { await fs.access(file); } catch { return { ran: false, reason: 'no acceptance test for this spec' }; }
  try { await fs.access(path.join(projectDir, 'src', 'app.js')); } catch { return { ran: true, pass: false, tests: null, passed: 0, failed: null, failures: ['src/app.js does not exist'] }; }
  const slash = p => p.replace(/\\/g, '/');
  const ran = await runConstrained(['--permission', `--allow-fs-read=${slash(projectDir)}`, `--allow-fs-read=${slash(acceptDir)}`, `--allow-fs-write=${slash(projectDir)}`, '--test-timeout=20000', slash(file)],
    projectDir, { timeoutMs: 120_000, env: { APP_DIR: projectDir } });
  const out = `${ran.stdout}\n${ran.stderr}`, counts = testCounts(out);
  const failures = [...out.matchAll(/^✖ (.+?)(?: \(\d[\d.]*ms\))?$/gm)].map(m => m[1]).filter((v, i, a) => a.indexOf(v) === i && v !== 'failing tests:').slice(0, 12);
  return { ran: true, pass: ran.ok && counts.fail === 0 && (counts.tests ?? 0) > 0, tests: counts.tests, passed: counts.pass, failed: counts.fail, ...(ran.timedOut ? { timedOut: true } : {}), failures, tail: out.slice(-1500) };
}

async function main() {
  const ROOT = path.resolve(arg('root', path.join(REPO, 'test/fixtures/app-bench')));
  const ONLY = arg('only', '') ? new Set(arg('only').split(',')) : null;
  const FIX_ROUNDS = Number(arg('fixRounds', '1'));
  const MAX_MILESTONES = Number(arg('maxMilestones', '4'));
  // R10 P5: best of N whole builds per spec (the builder keeps the attempt chosen on its own tests; only that one is graded)
  const ATTEMPTS = Number(arg('attempts', '1'));
  const SERVER = arg('server', 'http://127.0.0.1:8787');
  const SPEC_MINUTES = Number(arg('minutes', '40'));
  const MODEL = arg('model', process.env.APP_BUILDER_MODEL || '');
  const ACCEPT = path.resolve(arg('acceptance', path.join(ROOT, 'acceptance')));
  const GRADE = arg('grade', '');
  const STAMP = new Date().toISOString().replace(/[:.]/g, '-') + (MODEL ? `-${MODEL.replace(/[^a-zA-Z0-9.-]+/g, '_')}` : '');

  if (hasFlag('check')) {
    const report = await runCheck({ root: ROOT, server: SERVER, probePool: !hasFlag('skip-pool') });
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 2);
  }

  let runConstrained = null;
  if (GRADE) {
    const runDir = path.resolve(GRADE), ws = path.join(runDir, 'workspace'), rows = [];
    process.env.CHANDRA_DATA_DIR = path.join(runDir, 'data'); process.env.CHANDRA_NO_LOOPS = '1';
    runConstrained ??= (await load('agent/app-builder.js')).runConstrained;
    for (const name of (await fs.readdir(ws)).sort()) {
      if (ONLY && !ONLY.has(name)) continue;
      const a = await acceptance({ acceptDir: ACCEPT, name, projectDir: path.join(ws, name), runConstrained });
      rows.push({ spec: name, ...a }); console.log(name, a.pass ? 'PASS' : 'FAIL', `${a.passed ?? 0}/${a.tests ?? '?'}`, (a.failures ?? []).join(' | ').slice(0, 300));
    }
    await fs.writeFile(path.join(runDir, 'acceptance.json'), JSON.stringify(rows, null, 2));
    process.exit(0);
  }

  const { permissionFlagSupport } = await load('agent/app-builder.js');
  const support = permissionFlagSupport();
  if (!support.ready) {
    console.error(`NO PERMISSION MODEL: Node ${support.node} (need ${support.enginesRequired}). Use --check for offline CI, or run on Node >=25.`);
    process.exit(4);
  }

  const RUN_DIR = path.join(ROOT, 'runs', STAMP), DATA = path.join(RUN_DIR, 'data'), WS = path.join(RUN_DIR, 'workspace');
  await fs.mkdir(DATA, { recursive: true }); await fs.mkdir(WS, { recursive: true });
  process.env.CHANDRA_DATA_DIR = DATA;
  process.env.CHANDRA_NO_LOOPS = '1';
  process.env.MODEL_HOSTS = process.env.MODEL_HOSTS || 'home=qwen3:14b@http://100.99.98.101:11434|slots=1|keep=10m|ctx=16384';

  const { DatabaseSync } = await import('node:sqlite');
  const pool = await load('intelligence/model-pool.js');
  const { createPoolProvider } = await load('agent/pool-provider.js');
  const { createAgentService } = await load('agent/service.js');
  const { createAppBuilder } = await load('agent/app-builder.js');
  runConstrained = (await load('agent/app-builder.js')).runConstrained;

  const logLines = [];
  const say = (...a) => { const line = `[${new Date().toISOString()}] ${a.join(' ')}`; logLines.push(line); console.log(line); };

  let poolStatus = null;
  try { const res = await fetch(`${SERVER}/api/intelligence/model-pool`, { signal: AbortSignal.timeout(10_000) }); if (res.ok) poolStatus = await res.json(); } catch { poolStatus = null; }
  if (poolStatus) say('server pool view:', JSON.stringify(poolStatus.hosts?.map(h => [h.name, h.defaultModel, h.healthy, h.meanSeconds])));
  const direct = await pool.checkAllHosts();
  say('direct host check:', JSON.stringify(direct.hosts.map(h => [h.name, h.healthy, h.why])));
  if (!direct.hosts.some(h => h.healthy)) { say('NO MODEL ANSWERS: nothing was run'); await fs.writeFile(path.join(RUN_DIR, 'bench.log'), logLines.join('\n')); process.exit(3); }
  say('model:', MODEL || '(pool default)');

  const specs = [];
  for (const name of (await fs.readdir(path.join(ROOT, 'specs'))).filter(n => n.endsWith('.json')).sort()) {
    const spec = JSON.parse((await fs.readFile(path.join(ROOT, 'specs', name), 'utf8')).replace(/^\uFEFF/, ''));
    if (!ONLY || ONLY.has(spec.name)) specs.push(spec);
  }

  let calls = [];
  // node:http, like the provider's default: Node's fetch would give up on a first, model-loading call after 300 s (r6)
  const { httpFetch } = await load('intelligence/http-fetch.js');
  const countingFetch = async (url, init) => {
    const t0 = Date.now(); const res = await httpFetch(url, init);
    let usage = {};
    try { const j = await res.clone().json(); usage = { in: j.prompt_eval_count ?? 0, out: j.eval_count ?? 0, tools: j.message?.tool_calls?.length ?? 0, model: j.model }; } catch { /* not JSON */ }
    // which machine served the call (the pool always has an implicit `local` host and fails over): the bake-off checks it
    // (through the relay the live server names the machine in X-Pool-Address)
    let host = res.headers?.get?.('x-pool-address') || null;
    if (!host) try { host = new URL(String(url?.url ?? url)).host; } catch { /* not a URL */ }
    calls.push({ status: res.status, ms: Date.now() - t0, host, ...usage });
    return res;
  };
  // one queue for home's single slot: through the live server's pool when it answers and the operator secret is readable
  const { readOperatorSecret } = await load('local-operator.js');
  const secretFile = arg('operatorSecretFile', '');
  let secret = process.env.CHANDRA_OPERATOR_SECRET?.trim() || null;
  if (!secret && secretFile) { try { secret = (await fs.readFile(secretFile, 'utf8')).trim() || null; } catch { secret = null; } }
  for (const dir of operatorSecretDirs(REPO)) secret ??= readOperatorSecret({ dataDir: dir, env: {} });
  const route = chooseBenchRoute({ direct: hasFlag('direct'), poolStatus, secret });
  say('model calls:', route.mode, '-', route.why);
  let runOnPool = pool.runOnPool, fetchImpl = countingFetch;
  if (route.mode === 'relay') {
    const { relayRunOnPool, withRelayHeaders } = await load('intelligence/pool-relay.js');
    runOnPool = relayRunOnPool({ server: SERVER });
    // R8 P3: the secret changes when the live server restarts (bench run 2: every later plan call got 403 "does not
    // match this boot"); a secret read from data/ is read again for each relay call
    const fixedSecret = process.env.CHANDRA_OPERATOR_SECRET?.trim() || (secretFile ? secret : null);
    const currentSecret = () => {
      if (fixedSecret) return fixedSecret;
      for (const dir of operatorSecretDirs(REPO)) { const s = readOperatorSecret({ dataDir: dir, env: {} }); if (s) return s; }
      return secret;
    };
    fetchImpl = (url, init) => withRelayHeaders(countingFetch, SERVER, { 'X-Chandra-Operator': currentSecret() })(url, init);
  }
  const provider = createPoolProvider({ runOnPool, promptContext: pool.promptContext, learnSpeed: pool.learnSpeed, fetchImpl });
  const db = new DatabaseSync(path.join(DATA, 'agent.db'));
  const agent = createAgentService({ db, workspace: WS, fetchImpl: fetch, pool: provider });
  // a model swap happens only when the operator ran this with CHANDRA_ALLOW_MODEL_SWAP=1 (the pool refuses otherwise)
  const builder = createAppBuilder({ db, agent, pollMs: 1000, modelPool: { requestModelSwap: pool.requestModelSwap, releaseModelSwap: pool.releaseModelSwap, promptContext: pool.promptContext } });
  const DONE = new Set(['rejected', 'completed', 'completed_tests_failing', 'completed_with_failures', 'failed', 'cancelled', 'interrupted']);

  const results = [];
  for (const { name, spec, template } of specs) {
    calls = [];
    const t0 = Date.now(), denied = [];
    let build, row = { spec: name, model: MODEL || 'pool:default' };
    say(`── ${name}: planning`);
    // R8 P3: a spec may opt into a starter template ({"template":"fullstack"}); the builder retries a plan once after a busy pool
    try { build = await builder.create({ spec, project: name, provider: 'pool', ...(MODEL ? { model: MODEL } : {}), ...(template ? { template } : {}), maxMilestones: MAX_MILESTONES, fixRounds: FIX_ROUNDS, runTests: true, ...(ATTEMPTS > 1 ? { attempts: ATTEMPTS } : {}) }); }
    catch (error) { row = { ...row, status: 'plan_failed', error: `${error.code}: ${error.message}`.slice(0, 300) }; }
    if (build) {
      say(name, 'plan:', JSON.stringify(build.plan.milestones.map(m => [m.kind, m.title, m.paths])));
      builder.approve(build.id, { approved: true }, { decidedBy: 'app-bench-script' });
      const deadline = Date.now() + SPEC_MINUTES * 60_000;
      for (;;) {
        const b = builder.get(build.id);
        if (DONE.has(b.status)) { build = b; break; }
        if (Date.now() > deadline) { say(name, 'DEADLINE: cancelling'); builder.cancel(build.id); await new Promise(r => setTimeout(r, 3000)); build = builder.get(build.id); break; }
        for (const run of agent.list().filter(r => r.status === 'awaiting_approval' && r.approval)) {
          const a = run.approval, p = String(a.arguments?.path ?? a.arguments?.from ?? '').replace(/\\/g, '/');
          const ok = /^workspace\./.test(a.name) && a.name !== 'workspace.plan' && (p === name || p.startsWith(`${name}/`));
          denied.push({ tool: a.name, path: p, approved: ok });
          say(name, `run approval asked -> ${ok ? 'approved (human glue)' : 'denied'}:`, a.name, p);
          try { agent.approve(run.id, { approvalId: a.approvalId, approved: ok }); } catch (e) { say('approve error', e.message); }
        }
        await new Promise(r => setTimeout(r, 2000));
      }
      const ms = build.result?.milestones ?? [];
      const attempts = build.result?.attempts ?? null;
      if (attempts) for (const a of attempts) say(name, `attempt ${a.attempt}${a.attempt === build.result.chosenAttempt ? ' (CHOSEN)' : ''}: ${a.status} own tests ${a.ownTests?.pass ?? 0}/${a.ownTests?.tests ?? '?'} ${a.ownTests?.ok ? 'PASS' : 'fail'} milestones ${a.milestones?.ok ?? 0}/${(a.milestones?.ok ?? 0) + (a.milestones?.failed ?? 0)} problems ${a.problems} calls ${a.calls} ${a.seconds}s in ${a.project}/`);
      const planned = build.plan.milestones.length;
      const finalPerMilestone = build.plan.milestones.map(m => ms.filter(r => r.index === m.index).at(-1));
      const ownCounts = testCounts(build.result?.tests?.output);
      row = { ...row, status: build.status, buildId: build.id, planned, ...(attempts ? { attempts, chosenAttempt: build.result.chosenAttempt, chosenProject: build.result.chosenProject } : {}),
        milestonesOk: finalPerMilestone.filter(r => r?.status === 'completed').length,
        milestonesFailed: finalPerMilestone.filter(r => r && r.status !== 'completed').length,
        retries: ms.filter(r => r.attempt > 1).length, fixRounds: ms.filter(r => r.kind === 'fix').length,
        testsRan: Boolean(build.result?.tests?.ran), testsPass: build.result?.tests?.ok === true, testsSandbox: build.result?.tests?.sandbox ?? null, ownTests: ownCounts, testRuns: build.result?.testRuns ?? [],
        problems: ms.filter(r => r.status !== 'completed').map(r => ({ m: r.index + 1, attempt: r.attempt, problems: r.verification?.problems })),
        warnings: ms.filter(r => r.verification?.warnings?.length).map(r => ({ m: r.index + 1, attempt: r.attempt, warnings: r.verification.warnings })),
        writePreconditionProblems: ms.flatMap(r => r.verification?.problems ?? []).filter(p => /write_precondition/.test(p)).length,
        testTail: String(build.result?.tests?.output ?? '').slice(-1500), error: build.error, humanGlue: denied.filter(d => d.approved).length, deniedApprovals: denied.filter(d => !d.approved).length };
    }
    row.seconds = Math.round((Date.now() - t0) / 1000);
    row.modelCalls = calls.length; row.tokensIn = calls.reduce((s, c) => s + (c.in || 0), 0); row.tokensOut = calls.reduce((s, c) => s + (c.out || 0), 0);
    row.modelsSeen = [...new Set(calls.map(c => c.model).filter(Boolean))];
    row.hostsSeen = [...new Set(calls.map(c => c.host).filter(Boolean))];
    // r6: what the builder did itself (starter files, CommonJS rewrites, "create X" steps, small-context retries)
    if (build) {
      const ms = build.result?.milestones ?? [];
      row.ownTestGate = build.result?.ownTestGate ?? null;
      row.planRetry = build.plan?.plannedBy?.retriedAfter ?? null;
      row.builder = { starter: build.result?.starter?.written ?? null, scaffold: build.result?.scaffold ?? null, scaffoldFolded: build.result?.scaffoldFolded ?? null, esmFixups: ms.flatMap(m => m.esmFixups ?? []), createSteps: ms.filter(m => m.createStep).map(m => ({ m: m.index + 1, ...m.createStep })),
        compactRetries: ms.filter(m => m.compactContext).map(m => ({ m: m.index + 1, attempt: m.attempt, goalChars: m.compactContext.goalChars })), modelSwap: build.plan?.modelSwap ?? null };
      // r7 P1: prompt sizes of retries / fix rounds / rewrites, parse failures put back, failed find/replace, budget_context
      const sent = build.result?.prompts?.sent ?? [];
      const allProblems = ms.flatMap(m => m.verification?.problems ?? []);
      row.p1 = { promptCap: build.result?.prompts?.cap ?? null, modelContext: build.result?.prompts?.modelContext ?? null, capPrompts: sent.length, maxPromptChars: sent.reduce((a, s) => Math.max(a, s.chars), 0), overCap: sent.filter(s => s.chars > (build.result?.prompts?.cap ?? Infinity)).length,
        parseRestores: ms.flatMap(m => (m.restored ?? []).map(r => ({ m: m.index + 1, attempt: m.attempt, file: r.file, action: r.action, error: String(r.error ?? '').slice(0, 160) }))),
        rewrites: ms.filter(m => m.mode === 'rewrite').map(m => ({ m: m.index + 1, attempt: m.attempt, status: m.status, files: m.rewrite?.files })),
        replaceFailures: ms.reduce((a, m) => a + (m.replaceFailures?.length ?? 0), 0),
        budgetContext: ms.filter(m => m.error?.code === 'budget_context' || (m.verification?.problems ?? []).some(p => /budget_context/.test(p))).length,
        editNoChange: allProblems.filter(p => /edit_no_change/.test(p)).length, finalParse: build.result?.finalParse ?? null };
    }
    row.poolStats = (({ coldLoads, loadingNotDown, swaps }) => ({ coldLoads, loadingNotDown, swaps }))(pool.modelPoolStatus());
    row.acceptance = await acceptance({ acceptDir: ACCEPT, name, projectDir: path.join(WS, row.chosenProject ?? name), runConstrained });
    row.pass = row.acceptance.pass === true;
    results.push(row);
    say(name, 'DONE', row.status, `hidden ${row.pass ? 'PASS' : 'FAIL'} ${row.acceptance.passed ?? 0}/${row.acceptance.tests ?? '?'}`, `own ${own(row)}`, `milestones ${row.milestonesOk ?? 0}/${row.planned ?? 0}`, `${row.seconds}s`, `calls=${row.modelCalls}`, `tokens=${row.tokensIn}/${row.tokensOut}`);
    if (row.ownTestGate) say(name, 'own-test gate:', JSON.stringify({ ok: row.ownTestGate.ok, required: row.ownTestGate.required, covered: row.ownTestGate.covered, tests: row.ownTestGate.tests, missing: (row.ownTestGate.missing ?? []).map(m => m.n), weak: (row.ownTestGate.weak ?? []).length }));
    if (row.p1) say(name, 'prompts/parse:', JSON.stringify({ cap: row.p1.promptCap, ctx: row.p1.modelContext, capPrompts: row.p1.capPrompts, maxPromptChars: row.p1.maxPromptChars, overCap: row.p1.overCap, parseRestores: row.p1.parseRestores.length, rewrites: row.p1.rewrites.length, replaceFailures: row.p1.replaceFailures, budgetContext: row.p1.budgetContext, finalParseOk: row.p1.finalParse?.ok ?? null }));
    await fs.writeFile(path.join(RUN_DIR, 'results.json'), JSON.stringify({ stamp: STAMP, model: MODEL || 'pool:default', fixRounds: FIX_ROUNDS, attempts: ATTEMPTS, hosts: process.env.MODEL_HOSTS, results }, null, 2));
  }
  function own(r) { return r.ownTests?.tests != null ? `${r.ownTests.pass ?? 0}/${r.ownTests.tests}` : r.testsRan ? '?' : 'not run'; }

  const passed = results.filter(r => r.pass).length;
  const table = ['| Spec | Hidden acceptance | Own tests pass | Status | Milestones ok/failed (retries) | Fix rounds | Glue | Time | Calls | Tokens in / out |', '|---|---|---|---|---|---|---|---|---|---|',
    ...results.map(r => `| ${r.spec} | ${r.pass ? '**pass**' : 'fail'} ${r.acceptance?.passed ?? 0}/${r.acceptance?.tests ?? '?'} | ${own(r)} | ${r.status} | ${r.milestonesOk ?? 0}/${r.milestonesFailed ?? 0} (${r.retries ?? 0}) | ${r.fixRounds ?? 0} | ${r.humanGlue ?? 0} | ${r.seconds} s | ${r.modelCalls} | ${r.tokensIn} / ${r.tokensOut} |`),
    '', `Model: ${MODEL || 'pool:default'}. Pass (hidden acceptance tests green): **${passed}/${results.length}**. Own tests green: ${results.filter(r => r.testsPass).length}/${results.length}.`];
  say('\n' + table.join('\n'));
  await fs.writeFile(path.join(RUN_DIR, 'results.md'), `# App-builder bench ${STAMP}\n\nModel: ${MODEL || 'pool:default'}\nHosts: ${process.env.MODEL_HOSTS}\nfixRounds: ${FIX_ROUNDS}\n\n${table.join('\n')}\n`);
  await fs.writeFile(path.join(RUN_DIR, 'bench.log'), logLines.join('\n'));
  await builder.close(); await agent.close({ timeoutMs: 5000 }).catch(() => {}); db.close();
  process.exit(0);
}

if (isMain) {
  main().catch(error => { console.error(error); process.exit(1); });
}
