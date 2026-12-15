// Gauntlet R10 app fix P5 (2026-12-09): best of N whole builds. qwen3:14b swings between runs on the same spec
// (ledger-transfers 9/9 then 1/9), so a build may run up to 3 times in sibling folders and keep the best attempt,
// chosen only on the build's OWN tests (never the hidden acceptance tests).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createAgentService } from '../server/agent/service.js';
import { createPoolProvider } from '../server/agent/pool-provider.js';
import { createAppBuilder, chooseAttempt, attemptPasses, attemptProject, rerootPlan, summarizeAttempt, MAX_ATTEMPTS } from '../server/agent/app-builder.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await delay(5); }
  assert.fail('Timed out waiting for test state');
}
const reply = (content = '') => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content }, prompt_eval_count: 100, eval_count: 20 });
const SPEC = 'A tiny notes service. Node.js HTTP JSON API with built-in modules only. Export createApp() from src/app.js. POST /notes stores a note and GET /notes lists them. Add tests for both routes.';
const PLAN = { name: 'notes', milestones: [
  { title: 'Scaffold', kind: 'scaffold', goal: 'package.json and src/app.js', paths: ['package.json', 'src/app.js'] },
  { title: 'Tests', kind: 'tests', goal: 'node:test coverage', paths: ['test/'] }] };
const isPlan = body => /You plan software builds/.test(body.messages[0]?.content ?? '');

async function make(t, npmFor) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-r10p5-')));
  const workspace = path.join(folder, 'workspace'); await fs.mkdir(workspace);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const run = async (options, attempt) => attempt({ url: 'http://pool.test', model: 'qwen3:14b', think: undefined, timeoutMs: options.timeoutMs, name: 'home', ctx: 16384 });
  const fetchImpl = async (url, init) => { const body = JSON.parse(init.body); return Response.json(isPlan(body) ? reply(JSON.stringify(PLAN)) : reply('Nothing to change.')); };
  const provider = createPoolProvider({ runOnPool: run, promptContext: async () => ({ ctx: 16384, hosts: ['home'] }), fetchImpl });
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: provider });
  const npmLog = [];
  const npm = async (kind, cwd) => { npmLog.push({ kind, cwd: path.basename(cwd) }); return npmFor(path.basename(cwd), kind); };
  const builder = createAppBuilder({ db, agent, pollMs: 10, createMissing: false, ownTestGate: false, checkSyntax: async () => ({ ok: true }), npm });
  t.after(async () => { await builder.close(); await agent.close({ timeoutMs: 2000 }); db.close(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }); });
  return { builder, workspace, npmLog };
}
const tap = (pass, fail) => ({ ok: fail === 0 && pass > 0, exitCode: fail ? 1 : 0, stdout: `ℹ tests ${pass + fail}\nℹ pass ${pass}\nℹ fail ${fail}\n`, stderr: '' });
async function run(builder, request) {
  const build = await builder.create({ spec: SPEC, project: 'notes', provider: 'pool', fixRounds: 0, ...request });
  builder.approve(build.id, { approved: true });
  return until(() => { const b = builder.get(build.id); return !['awaiting_approval', 'running', 'planning', 'waiting_for_run_approval'].includes(b.status) && b; });
}

test('pure helpers: the choice uses own-test numbers only', () => {
  const s = (attempt, ok, pass, problems, status = 'completed') => ({ attempt, status, ownTests: { ok, pass }, problems });
  assert.equal(chooseAttempt([s(1, false, 3, 1), s(2, true, 5, 0), s(3, true, 9, 0)]), 2, 'first passing attempt wins, not the biggest');
  assert.equal(chooseAttempt([s(1, false, 2, 1, 'failed'), s(2, false, 6, 3, 'completed_tests_failing'), s(3, false, 4, 0, 'failed')]), 2, 'most own tests passing');
  assert.equal(chooseAttempt([s(1, false, 4, 3), s(2, false, 4, 1), s(3, false, 4, 1)]), 2, 'tie: fewest problems, then earliest');
  assert.equal(attemptPasses(s(1, true, 5, 0, 'failed')), false, 'a failed build (e.g. parse failure) is not a pass');
  assert.equal(chooseAttempt([{ attempt: 1, status: 'failed', ownTests: { ok: false, pass: 5 }, problems: 1, hidden: { pass: false } }, { attempt: 2, status: 'failed', ownTests: { ok: false, pass: 1 }, problems: 1, hidden: { pass: true } }]), 1, 'a hidden field is never consulted');
  assert.equal(attemptProject('x', 1), 'x'); assert.equal(attemptProject('x', 3), 'x-attempt3');
  const plan = rerootPlan({ name: 'n', milestones: [{ index: 0, paths: ['package.json', 'test/'], entries: [] }] }, 'x', 'x-attempt2');
  assert.deepEqual(plan.milestones[0].entries.map(e => e.path).sort(), ['x-attempt2/package.json', 'x-attempt2/test']);
  assert.equal(MAX_ATTEMPTS, 3);
  const sum = summarizeAttempt({ attempt: 1, project: 'x', status: 'failed', result: { milestones: [{ index: 0, kind: 'scaffold', status: 'completed' }, { index: 1, kind: 'tests', status: 'failed' }, { index: 1, kind: 'tests', status: 'failed' }], tests: { ran: true, ok: false, counts: { tests: 4, pass: 3, fail: 1 } }, usage: { runs: 5 } } });
  assert.deepEqual([sum.milestones.ok, sum.milestones.failed, sum.ownTests.pass, sum.calls, sum.problems], [1, 1, 3, 5, 2]);
});

test('attempts is validated: 1 to 3', async t => {
  const { builder } = await make(t, () => tap(1, 0));
  for (const bad of [0, 4, 1.5, '2']) await assert.rejects(builder.create({ spec: SPEC, project: 'notes', provider: 'pool', attempts: bad }), /attempts must be 1–3/);
});

test('attempt 1 fails its own tests, attempt 2 passes: attempt 2 is kept and attempt 3 never runs', async t => {
  const { builder, workspace, npmLog } = await make(t, name => (name === 'notes' ? tap(1, 3) : tap(4, 0)));
  const b = await run(builder, { attempts: 3 });
  assert.equal(b.result.chosenAttempt, 2);
  assert.equal(b.result.chosenProject, 'notes-attempt2');
  assert.match(b.status, /^completed/);
  assert.equal(b.result.attempts.length, 2);
  assert.deepEqual(b.result.attempts.map(a => [a.attempt, a.ownTests.ok, a.ownTests.pass]), [[1, false, 1], [2, true, 4]]);
  assert.ok(b.result.attempts.every(a => a.project && a.status && 'milestones' in a && 'calls' in a && 'seconds' in a));
  assert.ok(npmLog.every(x => x.cwd !== 'notes-attempt3'));
  for (const dir of ['notes', 'notes-attempt2']) assert.ok((await fs.stat(path.join(workspace, dir, 'package.json'))).isFile(), `${dir} is a fresh project`);
  await assert.rejects(fs.stat(path.join(workspace, 'notes-attempt3')));
  assert.equal(b.attempts, 3);
});

test('all attempts fail: the one with the most own tests passing is kept', async t => {
  const passes = { notes: 2, 'notes-attempt2': 7, 'notes-attempt3': 4 };
  const { builder } = await make(t, name => tap(passes[name], 1));
  const b = await run(builder, { attempts: 3 });
  assert.equal(b.result.attempts.length, 3);
  assert.equal(b.result.chosenAttempt, 2);
  assert.equal(b.result.chosenProject, 'notes-attempt2');
  assert.equal(b.result.tests.counts.pass, 7, 'the build result is the chosen attempt\'s');
  assert.equal(b.status, 'failed', 'the fake model writes nothing, so milestones fail');
});

test('attempts run one after another, never in parallel', async t => {
  let live = 0, overlap = 0;
  const { builder } = await make(t, async () => { live++; overlap = Math.max(overlap, live); await delay(30); live--; return tap(1, 1); });
  const b = await run(builder, { attempts: 3 });
  assert.equal(b.result.attempts.length, 3);
  assert.equal(overlap, 1);
});

test('attempts: 1 (or none) behaves as before: one build in the project folder, no attempt fields', async t => {
  for (const request of [{}, { attempts: 1 }]) {
    const { builder, workspace } = await make(t, () => tap(1, 2));
    const b = await run(builder, request);
    assert.equal(b.result.attempts, undefined);
    assert.equal(b.result.chosenAttempt, undefined);
    assert.equal(b.status, 'failed', 'the fake model writes nothing, so milestones fail');
    assert.ok((await fs.stat(path.join(workspace, 'notes', 'package.json'))).isFile());
    await assert.rejects(fs.stat(path.join(workspace, 'notes-attempt2')));
  }
});

test('hidden acceptance tests are never read while choosing', async t => {
  const { builder } = await make(t, name => (name === 'notes' ? tap(1, 1) : tap(2, 0)));
  const src = await fs.readFile(new URL('../server/agent/app-builder.js', import.meta.url), 'utf8');
  const from = src.indexOf('export function summarizeAttempt'), to = src.indexOf('export function createAppBuilder');
  assert.doesNotMatch(src.slice(from, to), /acceptance|hidden/i, 'the choice code mentions neither');
  const b = await run(builder, { attempts: 2 });
  assert.equal(b.result.chosenAttempt, 2);
});
