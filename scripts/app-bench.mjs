#!/usr/bin/env node
// App-builder benchmark (gauntlet r3, 2026-12-07). Runs each small spec through server/agent/app-builder.js on the REAL model
// pool and reports, per spec: milestones ok/failed, npm test pass/fail, time, model calls and tokens.
//
//   node scripts/app-bench.mjs --root F:/Claude-Work/chandra-gauntlet/r3-app/bench [--only todo-auth,csv-import] [--fixRounds 1]
//
// <root>/specs/*.json hold {name, spec}. Everything else is scratch under <root>/runs/<timestamp>/: its own CHANDRA_DATA_DIR,
// its own workspace, one project folder per spec. The build plan is approved by this script (the operator's own scratch run);
// run-level approval requests for workspace.* inside the project are approved and COUNTED as human glue; anything else is denied.
// Specs use Node built-ins only: nothing is installed. `npm test` runs the model-written tests on this computer (the app
// builder's approval says so). The pool is checked first (GET <server>/api/intelligence/model-pool, else a direct host check);
// if no host answers, the script stops without running anything.
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const ROOT = path.resolve(arg('root', 'F:/Claude-Work/chandra-gauntlet/r3-app/bench'));
const ONLY = arg('only', '') ? new Set(arg('only').split(',')) : null;
const FIX_ROUNDS = Number(arg('fixRounds', '1'));
const MAX_MILESTONES = Number(arg('maxMilestones', '4'));
const SERVER = arg('server', 'http://127.0.0.1:8787');
const SPEC_MINUTES = Number(arg('minutes', '40'));
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const RUN_DIR = path.join(ROOT, 'runs', STAMP), DATA = path.join(RUN_DIR, 'data'), WS = path.join(RUN_DIR, 'workspace');
await fs.mkdir(DATA, { recursive: true }); await fs.mkdir(WS, { recursive: true });
process.env.CHANDRA_DATA_DIR = DATA;
process.env.CHANDRA_NO_LOOPS = '1';
process.env.MODEL_HOSTS = process.env.MODEL_HOSTS || 'home=qwen3:14b@http://100.99.98.101:11434|slots=1|keep=10m|ctx=16384';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server');
const load = rel => import(pathToFileURL(path.join(SERVER_DIR, rel)).href);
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

const specs = [];
for (const name of (await fs.readdir(path.join(ROOT, 'specs'))).filter(n => n.endsWith('.json')).sort()) {
  const spec = JSON.parse((await fs.readFile(path.join(ROOT, 'specs', name), 'utf8')).replace(/^\uFEFF/, ''));
  if (!ONLY || ONLY.has(spec.name)) specs.push(spec);
}

let calls = [];
const countingFetch = async (url, init) => {
  const t0 = Date.now(); const res = await fetch(url, init);
  let usage = {};
  try { const j = await res.clone().json(); usage = { in: j.prompt_eval_count ?? 0, out: j.eval_count ?? 0, tools: j.message?.tool_calls?.length ?? 0, model: j.model }; } catch { /* not JSON */ }
  calls.push({ status: res.status, ms: Date.now() - t0, ...usage });
  return res;
};
const provider = createPoolProvider({ runOnPool: pool.runOnPool, promptContext: pool.promptContext, learnSpeed: pool.learnSpeed, fetchImpl: countingFetch });
const db = new DatabaseSync(path.join(DATA, 'agent.db'));
const agent = createAgentService({ db, workspace: WS, fetchImpl: fetch, pool: provider });
const builder = createAppBuilder({ db, agent, pollMs: 1000 });
const DONE = new Set(['rejected', 'completed', 'completed_tests_failing', 'completed_with_failures', 'failed', 'cancelled', 'interrupted']);

const results = [];
for (const { name, spec } of specs) {
  calls = [];
  const t0 = Date.now(), denied = [];
  let build, row = { spec: name };
  say(`── ${name}: planning`);
  try { build = await builder.create({ spec, project: name, provider: 'pool', maxMilestones: MAX_MILESTONES, fixRounds: FIX_ROUNDS, runTests: true }); }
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
    row = { ...row, status: build.status, buildId: build.id, planned,
      milestonesOk: finalPerMilestone.filter(r => r?.status === 'completed').length,
      milestonesFailed: finalPerMilestone.filter(r => r && r.status !== 'completed').length,
      retries: ms.filter(r => r.attempt > 1).length, fixRounds: ms.filter(r => r.kind === 'fix').length,
      testsRan: Boolean(build.result?.tests?.ran), testsPass: build.result?.tests?.ok === true, testRuns: build.result?.testRuns ?? [],
      problems: ms.filter(r => r.status !== 'completed').map(r => ({ m: r.index + 1, attempt: r.attempt, problems: r.verification?.problems })),
      testTail: String(build.result?.tests?.output ?? '').slice(-1500), error: build.error, humanGlue: denied.filter(d => d.approved).length, deniedApprovals: denied.filter(d => !d.approved).length };
  }
  row.seconds = Math.round((Date.now() - t0) / 1000);
  row.modelCalls = calls.length; row.tokensIn = calls.reduce((s, c) => s + (c.in || 0), 0); row.tokensOut = calls.reduce((s, c) => s + (c.out || 0), 0);
  results.push(row);
  say(name, 'DONE', row.status, `milestones ${row.milestonesOk ?? 0}/${row.planned ?? 0}`, `tests ${row.testsPass ? 'PASS' : row.testsRan ? 'FAIL' : 'not run'}`, `${row.seconds}s`, `calls=${row.modelCalls}`, `tokens=${row.tokensIn}/${row.tokensOut}`);
  await fs.writeFile(path.join(RUN_DIR, 'results.json'), JSON.stringify({ stamp: STAMP, fixRounds: FIX_ROUNDS, hosts: process.env.MODEL_HOSTS, results }, null, 2));
}

const passed = results.filter(r => r.testsPass && r.milestonesFailed === 0).length;
const table = ['| Spec | Status | Milestones ok/failed (retries) | npm test | Fix rounds | Run-level asks (glue) | Time | Model calls | Tokens in / out |', '|---|---|---|---|---|---|---|---|---|',
  ...results.map(r => `| ${r.spec} | ${r.status} | ${r.milestonesOk ?? 0}/${r.milestonesFailed ?? 0} (${r.retries ?? 0}) | ${r.testsPass ? 'pass' : r.testsRan ? 'fail' : 'not run'} | ${r.fixRounds ?? 0} | ${r.humanGlue ?? 0} | ${r.seconds} s | ${r.modelCalls} | ${r.tokensIn} / ${r.tokensOut} |`),
  '', `Pass (every milestone checked ok and npm test green): **${passed}/${results.length}**. Tests green at all: ${results.filter(r => r.testsPass).length}/${results.length}.`];
say('\n' + table.join('\n'));
await fs.writeFile(path.join(RUN_DIR, 'results.md'), `# App-builder bench ${STAMP}\n\nHosts: ${process.env.MODEL_HOSTS}\nfixRounds: ${FIX_ROUNDS}\n\n${table.join('\n')}\n`);
await fs.writeFile(path.join(RUN_DIR, 'bench.log'), logLines.join('\n'));
await builder.close(); await agent.close({ timeoutMs: 5000 }).catch(() => {}); db.close();
process.exit(0);
