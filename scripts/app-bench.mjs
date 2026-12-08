#!/usr/bin/env node
// App-builder benchmark (gauntlet r3, 2026-12-07; hidden acceptance tests and per-run model, r4). Runs each small spec through
// server/agent/app-builder.js on the REAL model pool and reports, per spec: hidden acceptance pass/fail, the model's own
// tests (pass count), milestones ok/failed, time, model calls and tokens.
//
//   node scripts/app-bench.mjs --root F:/Claude-Work/chandra-gauntlet/r4-app/bench [--only todo-auth,csv-import] [--fixRounds 2] [--model qwen3:32b]
//   node scripts/app-bench.mjs --root <bench root> --grade <run folder>    (hidden acceptance tests only, on an earlier run's projects)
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
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const ROOT = path.resolve(arg('root', 'F:/Claude-Work/chandra-gauntlet/r4-app/bench'));
const ONLY = arg('only', '') ? new Set(arg('only').split(',')) : null;
const FIX_ROUNDS = Number(arg('fixRounds', '1'));
const MAX_MILESTONES = Number(arg('maxMilestones', '4'));
const SERVER = arg('server', 'http://127.0.0.1:8787');
const SPEC_MINUTES = Number(arg('minutes', '40'));
const MODEL = arg('model', process.env.APP_BUILDER_MODEL || '');
const ACCEPT = path.resolve(arg('acceptance', path.join(ROOT, 'acceptance')));
const GRADE = arg('grade', '');
const STAMP = new Date().toISOString().replace(/[:.]/g, '-') + (MODEL ? `-${MODEL.replace(/[^a-zA-Z0-9.-]+/g, '_')}` : '');

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server');
const load = rel => import(pathToFileURL(path.join(SERVER_DIR, rel)).href);
// server modules read CHANDRA_DATA_DIR when first imported (config.js): every import below happens after it is set
let runConstrained = null;

/** "ℹ tests N / ℹ pass N" (spec reporter) or "# tests N / # pass N" (tap) from a node:test run's output. */
export function testCounts(text) {
  const num = key => { const m = [...String(text ?? '').matchAll(new RegExp(`(?:ℹ|#) ${key} (\\d+)`, 'g'))].at(-1); return m ? Number(m[1]) : null; };
  return { tests: num('tests'), pass: num('pass'), fail: num('fail') };
}
/** Run one spec's hidden acceptance test against a built project, constrained like the builder's own test run. */
async function acceptance(name, projectDir) {
  const file = path.join(ACCEPT, `${name}.test.mjs`);
  try { await fs.access(file); } catch { return { ran: false, reason: 'no acceptance test for this spec' }; }
  try { await fs.access(path.join(projectDir, 'src', 'app.js')); } catch { return { ran: true, pass: false, tests: null, passed: 0, failed: null, failures: ['src/app.js does not exist'] }; }
  runConstrained ??= (await load('agent/app-builder.js')).runConstrained;
  const slash = p => p.replace(/\\/g, '/');
  // the file is run directly (not through --test): node --test's file lookup needs reads outside the allowed folders
  const ran = await runConstrained(['--permission', `--allow-fs-read=${slash(projectDir)}`, `--allow-fs-read=${slash(ACCEPT)}`, `--allow-fs-write=${slash(projectDir)}`, '--allow-net', '--test-timeout=20000', slash(file)],
    projectDir, { timeoutMs: 120_000, env: { APP_DIR: projectDir } });
  const out = `${ran.stdout}\n${ran.stderr}`, counts = testCounts(out);
  const failures = [...out.matchAll(/^✖ (.+?)(?: \(\d[\d.]*ms\))?$/gm)].map(m => m[1]).filter((v, i, a) => a.indexOf(v) === i && v !== 'failing tests:').slice(0, 12);
  return { ran: true, pass: ran.ok && counts.fail === 0 && (counts.tests ?? 0) > 0, tests: counts.tests, passed: counts.pass, failed: counts.fail, ...(ran.timedOut ? { timedOut: true } : {}), failures, tail: out.slice(-1500) };
}

if (GRADE) {
  const runDir = path.resolve(GRADE), ws = path.join(runDir, 'workspace'), rows = [];
  process.env.CHANDRA_DATA_DIR = path.join(runDir, 'data'); process.env.CHANDRA_NO_LOOPS = '1';
  for (const name of (await fs.readdir(ws)).sort()) {
    if (ONLY && !ONLY.has(name)) continue;
    const a = await acceptance(name, path.join(ws, name));
    rows.push({ spec: name, ...a }); console.log(name, a.pass ? 'PASS' : 'FAIL', `${a.passed ?? 0}/${a.tests ?? '?'}`, (a.failures ?? []).join(' | ').slice(0, 300));
  }
  await fs.writeFile(path.join(runDir, 'acceptance.json'), JSON.stringify(rows, null, 2));
  process.exit(0);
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

const logLines = [];
const say = (...a) => { const line = `[${new Date().toISOString()}] ${a.join(' ')}`; logLines.push(line); console.log(line); };

// 1. Is a model there? The live server's view first (GET only), then a direct check of the configured hosts.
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
  calls.push({ status: res.status, ms: Date.now() - t0, ...usage });
  return res;
};
const provider = createPoolProvider({ runOnPool: pool.runOnPool, promptContext: pool.promptContext, learnSpeed: pool.learnSpeed, fetchImpl: countingFetch });
const db = new DatabaseSync(path.join(DATA, 'agent.db'));
const agent = createAgentService({ db, workspace: WS, fetchImpl: fetch, pool: provider });
// a model swap happens only when the operator ran this with CHANDRA_ALLOW_MODEL_SWAP=1 (the pool refuses otherwise)
const builder = createAppBuilder({ db, agent, pollMs: 1000, modelPool: { requestModelSwap: pool.requestModelSwap, releaseModelSwap: pool.releaseModelSwap } });
const DONE = new Set(['rejected', 'completed', 'completed_tests_failing', 'completed_with_failures', 'failed', 'cancelled', 'interrupted']);

const results = [];
for (const { name, spec } of specs) {
  calls = [];
  const t0 = Date.now(), denied = [];
  let build, row = { spec: name, model: MODEL || 'pool:default' };
  say(`── ${name}: planning`);
  try { build = await builder.create({ spec, project: name, provider: 'pool', ...(MODEL ? { model: MODEL } : {}), maxMilestones: MAX_MILESTONES, fixRounds: FIX_ROUNDS, runTests: true }); }
  catch (error) { row = { ...row, status: 'plan_failed', error: `${error.code}: ${error.message}`.slice(0, 300) }; }
  if (build) {
    say(name, 'plan:', JSON.stringify(build.plan.milestones.map(m => [m.kind, m.title, m.paths])));
    builder.approve(build.id, { approved: true }, { decidedBy: 'app-bench-script' });
    const deadline = Date.now() + SPEC_MINUTES * 60_000;
    for (;;) {
      const b = builder.get(build.id);
      if (DONE.has(b.status)) { build = b; break; }
      if (Date.now() > deadline) { say(name, 'DEADLINE: cancelling'); builder.cancel(build.id); await new Promise(r => setTimeout(r, 3000)); build = builder.get(build.id); break; }
      // Run-level asks: workspace.* inside this project is approved and COUNTED as human glue; anything else is denied.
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
    const planned = build.plan.milestones.length;
    const finalPerMilestone = build.plan.milestones.map(m => ms.filter(r => r.index === m.index).at(-1));
    const ownCounts = testCounts(build.result?.tests?.output);
    row = { ...row, status: build.status, buildId: build.id, planned,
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
  // r6: what the builder did itself (starter files, CommonJS rewrites, "create X" steps, small-context retries)
  if (build) {
    const ms = build.result?.milestones ?? [];
    row.builder = { starter: build.result?.starter?.written ?? null, esmFixups: ms.flatMap(m => m.esmFixups ?? []), createSteps: ms.filter(m => m.createStep).map(m => ({ m: m.index + 1, ...m.createStep })),
      compactRetries: ms.filter(m => m.compactContext).map(m => ({ m: m.index + 1, attempt: m.attempt, goalChars: m.compactContext.goalChars })), modelSwap: build.plan?.modelSwap ?? null };
  }
  row.poolStats = (({ coldLoads, loadingNotDown, swaps }) => ({ coldLoads, loadingNotDown, swaps }))(pool.modelPoolStatus());
  // hidden acceptance: after the build is finished; nothing of it goes back to the model
  row.acceptance = await acceptance(name, path.join(WS, name));
  row.pass = row.acceptance.pass === true;
  results.push(row);
  say(name, 'DONE', row.status, `hidden ${row.pass ? 'PASS' : 'FAIL'} ${row.acceptance.passed ?? 0}/${row.acceptance.tests ?? '?'}`, `own ${own(row)}`, `milestones ${row.milestonesOk ?? 0}/${row.planned ?? 0}`, `${row.seconds}s`, `calls=${row.modelCalls}`, `tokens=${row.tokensIn}/${row.tokensOut}`);
  await fs.writeFile(path.join(RUN_DIR, 'results.json'), JSON.stringify({ stamp: STAMP, model: MODEL || 'pool:default', fixRounds: FIX_ROUNDS, hosts: process.env.MODEL_HOSTS, results }, null, 2));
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
