// Gauntlet R10 app fix P4 (2026-12-09). The r9 bench: a bigger model (qwen3:30b-a3b) planned 0/6 (reasoning text in the
// plan, replies cut at the 2048-token cap); qwen3:14b left a missing export in url-shortener through two fix rounds
// (the builder's own check had flagged it), and accepted apps with one own test for four numbered requirements.
// Here: plan calls that work with any model, the deterministic fallback plan, budgets from the model's window, fix
// rounds that start from the problem already found, the export repair, and the own-test count.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createAgentService } from '../server/agent/service.js';
import { createPoolProvider } from '../server/agent/pool-provider.js';
import { createAppBuilder, parseMilestonePlan, stripReasoning, fallbackPlan, milestoneBudget, PLAN_OUTPUT_TOKENS } from '../server/agent/app-builder.js';
import { repairMissingExports, importProblems, appThrowing, retryGoal } from '../server/agent/app-starter.js';
import { numberedRequirements, ownTestCountGate, countOwnTests } from '../server/agent/app-test-gate.js';
import { parseRelay } from '../server/intelligence/pool-relay.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await delay(5); }
  assert.fail('Timed out waiting for test state');
}
async function scratch(t) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-r10p4-')));
  const workspace = path.join(folder, 'workspace'); await fs.mkdir(workspace);
  const cleanups = [];
  t.after(async () => { for (const fn of cleanups.reverse()) await fn(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }); });
  return { folder, workspace, onCleanup: fn => cleanups.push(fn) };
}
const reply = (content = '', toolCalls = []) => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, prompt_eval_count: 100, eval_count: 20 });
const call = (name, args) => ({ function: { name, arguments: args } });
// the machine does NOT ask for think:false itself (think: undefined), so a body with think:false came from the builder
function fakePool(handler, { ctx = 16384 } = {}) {
  const bodies = [];
  const run = async (options, attempt) => attempt({ url: 'http://pool.test', model: 'qwen3:30b-a3b', think: undefined, timeoutMs: options.timeoutMs, name: 'home', ctx });
  const fetchImpl = async (url, init) => { const body = JSON.parse(init.body); bodies.push(body); return Response.json(await handler(body, bodies.length)); };
  return { provider: createPoolProvider({ runOnPool: run, promptContext: async () => ({ ctx, hosts: ['home'] }), fetchImpl }), bodies };
}
const toolMessages = body => body.messages.filter(m => m.role === 'tool');
const goalOf = body => body.messages.findLast(m => m.role === 'user' && /THIS MILESTONE/.test(m.content))?.content ?? '';
const isPlan = body => /You plan software builds/.test(body.messages[0]?.content ?? '');
const gitAvailable = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

const SPEC = `Rate-limited URL shortener. Node.js HTTP JSON API, built-in modules only. Export createApp() from src/app.js.
1. POST /shorten {url} accepts only http/https URLs (400 otherwise) and returns {code, short}.
2. GET /:code redirects with 302, 404 for an unknown code, and counts hits.
3. Rate limit: at most 5 POST /shorten per client IP per 60 seconds; the 6th gets 429.
4. Tests: shorten and redirect, invalid URL 400, unknown code 404, hits counted, 429 after the limit.`;
const GOOD_PLAN = { name: 'short', milestones: [
  { title: 'Scaffold', kind: 'scaffold', goal: 'package.json and src/app.js', paths: ['package.json', 'src/app.js'] },
  { title: 'Routes', kind: 'feature', goal: 'The SPEC routes in src/', paths: ['src/'] },
  { title: 'Tests', kind: 'tests', goal: 'node:test coverage', paths: ['test/'] }] };

async function make(t, pool, builderOptions = {}) {
  const { folder, workspace, onCleanup } = await scratch(t);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: pool.provider });
  const builder = createAppBuilder({ db, agent, pollMs: 10, planRetryMs: 20, checkSyntax: async () => ({ ok: true }), npm: async () => ({ ok: true, exitCode: 0, stdout: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n', stderr: '' }), ...builderOptions });
  onCleanup(async () => { await builder.close(); await agent.close({ timeoutMs: 2000 }); db.close(); });
  return { builder, workspace, agent };
}
async function finish(builder, id) {
  builder.approve(id, { approved: true });
  return until(() => { const b = builder.get(id); return !['awaiting_approval', 'running', 'planning', 'waiting_for_run_approval'].includes(b.status) && b; }, 60000);
}

// ── 1. plans that work with any model ─────────────────────────────────────────────────────────────────────────────
test('the plan call asks for JSON with thinking off and a 4096-token reply; later calls do not', async t => {
  const pool = fakePool(async body => (isPlan(body) ? reply(JSON.stringify(GOOD_PLAN)) : reply('Nothing to change.')));
  const { builder } = await make(t, pool);
  const build = await builder.create({ spec: SPEC, project: 'short', provider: 'pool', model: 'qwen3:30b-a3b' });
  assert.equal(build.status, 'awaiting_approval');
  const plan = pool.bodies.find(isPlan);
  assert.equal(plan.format, 'json');
  assert.equal(plan.think, false);
  assert.equal(plan.options.num_predict, 4096);
  assert.equal(PLAN_OUTPUT_TOKENS, 4096);
  assert.equal(build.plan.plannedBy.fallback, undefined);
});

test('the pool never asks for a reply bigger than half the model window; the relay passes think:false and format on', async t => {
  const pool = fakePool(async () => reply(JSON.stringify(GOOD_PLAN)), { ctx: 2048 });
  const { builder } = await make(t, pool);
  await builder.create({ spec: SPEC, project: 'short', provider: 'pool' });
  assert.equal(pool.bodies[0].options.num_predict, 1024);
  const parsed = parseRelay({ priority: 'goal', label: 'x', timeoutMs: 60000 }, { model: 'qwen3:30b-a3b', messages: [{ role: 'user', content: 'hi' }], format: 'json', think: false, options: { num_predict: 4096 } });
  assert.equal(parsed.body.think, false);
  assert.equal(parsed.body.format, 'json');
  assert.equal(parseRelay({ priority: 'goal', label: 'x', timeoutMs: 60000 }, { messages: [{ role: 'user', content: 'hi' }], think: true }).body.think, undefined);
});

test('a reasoning prefix is stripped: <think> blocks, a lone </think>, prose and braces before the plan, and a bare array', () => {
  const plan = JSON.stringify(GOOD_PLAN);
  const opts = { project: 'short', maxMilestones: 4 };
  for (const text of [
    `<think>The user wants {a shortener}. Wait, let me think [again].</think>\n${plan}`,
    `Okay, so the plan needs a {scaffold} first. Let me think...\n</think>\n${plan}`,
    `Let me think about {name} and [paths] first.\n\n${plan}\n\nHope that helps!`,
    `\`\`\`json\n${plan}\n\`\`\``,
    JSON.stringify(GOOD_PLAN.milestones),
  ]) {
    const parsed = parseMilestonePlan(text, opts);
    assert.deepEqual(parsed.milestones.map(m => m.kind), ['scaffold', 'feature', 'tests'], text.slice(0, 50));
  }
  assert.equal(stripReasoning('<think>x</think>{"a":1}'), '{"a":1}');
  assert.throws(() => parseMilestonePlan('I could not decide on a plan.', opts), /did not return a JSON/);
  assert.throws(() => parseMilestonePlan('<think>{"milestones": [', opts), /plan_invalid|not valid JSON|milestones/);
});

test('after two parse failures the builder plans scaffold / feature / tests from the spec and says so', async t => {
  let plans = 0;
  const pool = fakePool(async body => { if (isPlan(body) || /could not be used/.test(JSON.stringify(body.messages.at(-1)))) { plans++; return reply('<think>hmm</think> Wait, the plan: {"name": "short", "milestones": [ {"title": "x" '); } return reply('x'); });
  const { builder } = await make(t, pool);
  const build = await builder.create({ spec: SPEC, project: 'short', provider: 'pool' });
  assert.equal(plans, 2, 'exactly two plan calls');
  assert.equal(build.status, 'awaiting_approval');
  assert.deepEqual(build.plan.milestones.map(m => m.kind), ['scaffold', 'feature', 'tests']);
  assert.ok(build.plan.plannedBy.fallback, 'the plan records that the fallback was used');
  assert.equal(build.plan.plannedBy.fallback.errors.length, 2);
  assert.match(build.approval.lines[0], /made by the builder/);
  assert.match(build.approval.summary, /made by the builder/);
  const feature = build.plan.milestones[1];
  assert.match(feature.goal, /1\. POST \/shorten/);
  assert.doesNotMatch(feature.goal, /4\. Tests/, 'the Tests item is for the tests milestone');
  assert.match(build.plan.milestones[2].goal, /at least 3 test/);
  assert.ok(build.plan.milestones[0].paths.includes('package.json') && build.plan.milestones[0].paths.includes('src/app.js'));
});

test('a model plan that parses on the second try is used as is (no fallback); a transport error is not turned into a fallback', async t => {
  let n = 0;
  const pool = fakePool(async body => (isPlan(body) || n++ >= 0 ? reply(n === 1 ? 'not json at all' : JSON.stringify(GOOD_PLAN)) : reply('x')));
  const { builder } = await make(t, pool);
  const build = await builder.create({ spec: SPEC, project: 'short', provider: 'pool' });
  assert.equal(build.plan.plannedBy.fallback, undefined);
  assert.equal(build.plan.milestones.length, 3);
  const dead = fakePool(async () => reply('')); dead.provider.chat = async () => { throw Object.assign(new Error('Ollama 404: model not found'), { code: 'provider_unavailable' }); };
  const second = await make(t, dead);
  await assert.rejects(second.builder.create({ spec: SPEC, project: 'short', provider: 'pool' }), /404/);
});

test('fallbackPlan: groups numbered requirements into features within maxMilestones, covers package.json, src/app.js and test/, honours the full-stack starter', () => {
  const many = `Big API. Export createApp() from src/app.js.\n${Array.from({ length: 9 }, (_, i) => `${i + 1}. requirement number ${i + 1} does a thing`).join('\n')}\n10. Tests: all of them.`;
  const plan = fallbackPlan(many, { project: 'big', maxMilestones: 5 });
  assert.equal(plan.milestones.length, 5);
  assert.deepEqual(plan.milestones.map(m => m.kind), ['scaffold', 'feature', 'feature', 'feature', 'tests']);
  const text = plan.milestones.map(m => m.goal).join('\n');
  for (let i = 1; i <= 9; i++) assert.match(text, new RegExp(`${i}\\. requirement number ${i} `));
  const two = fallbackPlan('A tiny API with no numbered items at all, Node built-ins only.', { project: 'tiny', maxMilestones: 2 });
  assert.deepEqual(two.milestones.map(m => m.kind), ['scaffold', 'tests']);
  const full = fallbackPlan(SPEC, { project: 'fs', maxMilestones: 4, template: 'fullstack' });
  assert.ok(!full.milestones.flatMap(m => m.paths).some(p => /auth|http\.js|stripe/.test(p)));
});

// ── 2. budgets from the model's window ────────────────────────────────────────────────────────────────────────────
test('milestoneBudget is sized from the context window and never above the fixed profile', () => {
  assert.equal(milestoneBudget(null), null);
  assert.equal(milestoneBudget(0), null);
  const small = milestoneBudget(4096), mid = milestoneBudget(16384), big = milestoneBudget(131072);
  assert.ok(small.maxInputTokens < mid.maxInputTokens && mid.maxInputTokens <= big.maxInputTokens);
  assert.ok(small.maxOutputTokens < mid.maxOutputTokens);
  // never above the app profile's limits (the input cap is the limit, 65536 estimate tokens, not the 40000 default)
  assert.ok(big.maxInputTokens <= 65536 && big.maxOutputTokens <= 48000, 'never above the profile limits');
  assert.ok(milestoneBudget(32768).maxInputTokens > 40000, 'a 32k window gets more than the default');
  assert.equal(milestoneBudget(16384).maxInputTokens, Math.floor((16384 * 0.9 - 4096) * 3.6), '16k windows are unchanged');
  for (const ctx of [4096, 8192, 16384, 32768]) {
    const b = milestoneBudget(ctx);
    assert.ok(b.maxInputTokens <= ctx * 3.6 * 0.9, `${ctx}: the prompt fits the window`);
    assert.ok(b.maxInputTokens + 4096 * 3.6 <= ctx * 3.6 * 0.9 + 4096 * 3.6, 'room is left for a reply');
  }
});

test('each milestone run gets the budget of the window the pool reports', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const pool = fakePool(async body => (isPlan(body) ? reply(JSON.stringify(GOOD_PLAN)) : reply('Nothing to change.')), { ctx: 8192 });
  const { builder, agent } = await make(t, pool, { modelPool: { promptContext: async () => ({ ctx: 8192 }) }, createMissing: false });
  const seen = [];
  const original = agent.startWithPlan;
  agent.startWithPlan = (input, plan) => { seen.push(input.budget); return original(input, plan); };
  const build = await builder.create({ spec: 'A tiny HTTP API, Node built-ins only. Export createApp() from src/app.js.', project: 'short', provider: 'pool' });
  const done = await finish(builder, build.id);
  assert.ok(seen.length >= 3);
  for (const b of seen) { assert.deepEqual(b, milestoneBudget(8192)); assert.ok(b.maxInputTokens <= 8192 * 3.6 * 0.9); }
  assert.deepEqual(done.result.prompts.runBudget, milestoneBudget(8192));
  // a pool that does not report a window keeps the profile's budget
  const quiet = fakePool(async body => (isPlan(body) ? reply(JSON.stringify(GOOD_PLAN)) : reply('Nothing to change.')));
  const second = await make(t, quiet, { createMissing: false });
  const budgets = []; const orig2 = second.agent.startWithPlan;
  second.agent.startWithPlan = (input, plan) => { budgets.push(input.budget); return orig2(input, plan); };
  const b2 = await second.builder.create({ spec: 'A tiny HTTP API, Node built-ins only. Export createApp() from src/app.js.', project: 'short', provider: 'pool' });
  await finish(second.builder, b2.id);
  assert.ok(budgets.length >= 3 && budgets.every(b => b === undefined));
});

// ── 3. the export repair ──────────────────────────────────────────────────────────────────────────────────────────
async function project(t, files) {
  const { folder } = await scratch(t);
  const cwd = path.join(folder, 'p');
  for (const [rel, content] of Object.entries(files)) { const abs = path.join(cwd, ...rel.split('/')); await fs.mkdir(path.dirname(abs), { recursive: true }); await fs.writeFile(abs, content); }
  return cwd;
}
test('repairMissingExports adds a throwing export stub for a missing name, exports a helper that exists, and is idempotent', async t => {
  const cwd = await project(t, {
    'package.json': '{"type":"module"}',
    'src/app.js': "import { readBody, readJson, sendJson } from './http.js';\nimport { clamp } from './util.js';\nimport * as all from './star.js';\nimport { gone } from './star.js';\nexport function createApp() { return { readBody, readJson, sendJson, clamp, all, gone }; }\n",
    'src/http.js': 'export function other() { return 1; }\n',
    'src/util.js': 'function clamp(n) { return n; }\nexport const x = 1;\n',
    'src/star.js': "export * from './http.js';\n",
  });
  const files = ['src/app.js', 'src/http.js', 'src/util.js', 'src/star.js'];
  assert.equal((await importProblems(cwd, files)).length, 2);
  const out = await repairMissingExports(cwd, files);
  assert.deepEqual(out.repairs.map(r => [r.kind, r.file, r.name]).sort(), [['export_stub', 'src/http.js', 'readBody'], ['export_stub', 'src/http.js', 'readJson'], ['export_stub', 'src/http.js', 'sendJson'], ['exported_existing', 'src/util.js', 'clamp']]);
  assert.ok(out.repairs.every(r => r.importedBy === 'src/app.js' && /imports \{/.test(r.problem)));
  const http = await fs.readFile(path.join(cwd, 'src/http.js'), 'utf8');
  assert.match(http, /export function readBody\(\) \{ throw new Error\('not implemented: readBody'\); \}/);
  assert.match(http, /export function other\(\)/, 'existing code is kept');
  assert.match(await fs.readFile(path.join(cwd, 'src/util.js'), 'utf8'), /export \{ clamp \};/);
  assert.deepEqual(await importProblems(cwd, files), []);
  const again = await repairMissingExports(cwd, files);
  assert.deepEqual(again.repairs, []);
  // the module loads and the stub throws the named error
  const mod = await import(`file://${cwd.replace(/\\/g, '/')}/src/http.js?x=${Date.now()}`);
  assert.throws(() => mod.readBody(), /not implemented: readBody/);
});

test('appThrowing finds the app throwing in a test run, not an assertion failure', () => {
  assert.match(appThrowing('✖ x\n  TypeError: sendJson is not a function\n    at handle (file:///p/src/app.js:12:5)\n    at Server.<anonymous> (file:///p/src/app.js:30:3)\n'), /^TypeError: sendJson is not a function\n {2}at handle/);
  assert.match(appThrowing("SyntaxError: The requested module './http.js' does not provide an export named 'readBody'"), /readBody/);
  assert.match(appThrowing('Error: not implemented: readBody\n    at readBody (src/http.js:3:9)'), /not implemented: readBody/);
  assert.equal(appThrowing('✖ x\n  AssertionError [ERR_ASSERTION]: 200 !== 201\n'), null);
  assert.equal(appThrowing('ℹ tests 3\nℹ pass 3\n'), null);
});

test('retryGoal puts the first problems before the milestone, the earlier problems and the failing test', () => {
  const plan = { milestones: [{ index: 0, kind: 'scaffold', title: 'S', paths: ['src/app.js'] }] };
  const milestone = { index: 1, kind: 'fix', title: 'Make npm test pass', goal: 'npm test failed.', paths: ['src/'] };
  const goal = retryGoal({ request: { project: 'p', spec: SPEC }, plan, milestone, problems: ['older problem'], testOutput: '✖ some test\n  TypeError: x', firstProblems: ["src/app.js imports { readBody } from './http.js', but src/http.js does not export it"] });
  const at = s => goal.indexOf(s);
  assert.ok(at('FIX THIS FIRST') > 0);
  assert.ok(at('imports { readBody }') < at('THIS MILESTONE') && at('THIS MILESTONE') < at('older problem') && at('older problem') < at('FIRST FAILING TEST'));
  assert.ok(goal.length <= 6000);
  assert.doesNotMatch(retryGoal({ request: { project: 'p', spec: SPEC }, plan, milestone, testOutput: '✖ t' }), /FIX THIS FIRST/);
});

// ── 4. fix rounds start from the problem already found ────────────────────────────────────────────────────────────
const APP_JS = "import { readBody, sendJson } from './http.js';\nexport function createApp() { return { readBody, sendJson }; }\n";
const HTTP_JS = 'export function other() { return 1; }\n';
const TWO_TESTS = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { createApp } from '../src/app.js';\ntest('a', () => { assert.ok(createApp()); });\ntest('b', () => { assert.ok(createApp()); });\n";
const FOUR_TESTS = `${TWO_TESTS}test('c', () => { assert.ok(createApp()); });\ntest('d', () => { assert.ok(createApp()); });\n`;
const TINY_PLAN = { name: 'short', milestones: [
  { title: 'App', kind: 'feature', goal: 'src files', paths: ['package.json', 'src/'] },
  { title: 'Tests', kind: 'tests', goal: 'node:test coverage', paths: ['test/app.test.js'] }] };

test('a missing export is repaired before the tests run and heads the fix goal; the repair is in the build report', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const goals = [];
  const pool = fakePool(async body => {
    if (isPlan(body)) return reply(JSON.stringify(TINY_PLAN));
    if (toolMessages(body).length > 0) return reply('Done.');
    const goal = goalOf(body); goals.push(goal);
    if (/THIS MILESTONE \(1 of 2/.test(goal) && /You are building/.test(goal)) return reply('', [call('workspace.write', { path: 'short/src/app.js', content: APP_JS, overwrite: true }), call('workspace.write', { path: 'short/src/http.js', content: HTTP_JS, overwrite: true })]);
    if (/THIS MILESTONE \(2 of 2/.test(goal) && /You are building/.test(goal)) return reply('', [call('workspace.write', { path: 'short/test/app.test.js', content: FOUR_TESTS, overwrite: true })]);
    return reply('Nothing to change.');
  });
  let runs = 0, sawStub = null;
  const { builder, workspace } = await make(t, pool, { fixRounds: 1, npm: async (kind, cwd) => {
    if (kind !== 'test') return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    runs++;
    sawStub = await fs.readFile(path.join(cwd, 'src/http.js'), 'utf8');
    return runs === 1 ? { ok: false, exitCode: 1, stdout: '✖ a (1ms)\n  Error: not implemented: readBody\n      at readBody (file:///p/src/http.js:3:9)\nℹ tests 4\nℹ pass 0\nℹ fail 4\n', stderr: '' }
      : { ok: true, exitCode: 0, stdout: 'ℹ tests 4\nℹ pass 4\nℹ fail 0\n', stderr: '' };
  } });
  const build = await builder.create({ spec: 'A tiny HTTP API, Node built-ins only. Export createApp() from src/app.js.', project: 'short', provider: 'pool' });
  const done = await finish(builder, build.id);
  assert.match(sawStub, /not implemented: readBody/, 'the stub was there when the first test run happened');
  assert.deepEqual(done.result.repairs.map(r => [r.kind, r.name, r.file, r.importedBy, r.round]).sort(), [['export_stub', 'readBody', 'src/http.js', 'src/app.js', 0], ['export_stub', 'sendJson', 'src/http.js', 'src/app.js', 0]]);
  const fixGoal = goals.find(g => /You are fixing/.test(g) && /Make npm test pass/.test(g));
  assert.ok(fixGoal, 'a fix round ran');
  assert.match(fixGoal, /FIX THIS FIRST[\s\S]*src\/app\.js imports \{ readBody, sendJson \} from '\.\/http\.js'/);
  assert.ok(fixGoal.indexOf('FIX THIS FIRST') < fixGoal.indexOf('THIS MILESTONE') && fixGoal.indexOf('FIX THIS FIRST') < fixGoal.indexOf('FIRST FAILING TEST'));
  assert.match(fixGoal, /write the real readBody there/);
  assert.match(fixGoal, /the app throws when the tests run: Error: not implemented: readBody/);
  assert.ok(await fs.readFile(path.join(workspace, 'short/src/http.js'), 'utf8'));
});

test('a test run that shows the app throwing puts that error first in the fix goal', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const goals = [];
  const pool = fakePool(async body => {
    if (isPlan(body)) return reply(JSON.stringify(TINY_PLAN));
    if (toolMessages(body).length > 0) return reply('Done.');
    const goal = goalOf(body); goals.push(goal);
    if (/THIS MILESTONE \(1 of 2/.test(goal) && /You are building/.test(goal)) return reply('', [call('workspace.write', { path: 'short/src/app.js', content: 'export function createApp() { return 1; }\n', overwrite: true })]);
    if (/THIS MILESTONE \(2 of 2/.test(goal) && /You are building/.test(goal)) return reply('', [call('workspace.write', { path: 'short/test/app.test.js', content: FOUR_TESTS, overwrite: true })]);
    return reply('Nothing to change.');
  });
  let runs = 0;
  const { builder } = await make(t, pool, { fixRounds: 1, npm: async kind => {
    if (kind !== 'test') return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    return ++runs === 1 ? { ok: false, exitCode: 1, stdout: '✖ a (1ms)\n  TypeError: store.get is not a function\n      at handle (file:///p/src/app.js:12:5)\n      at Server.emit (node:events:1:1)\n✖ b (1ms)\n  AssertionError: 1 !== 2\nℹ tests 4\nℹ pass 0\nℹ fail 4\n', stderr: '' }
      : { ok: true, exitCode: 0, stdout: 'ℹ tests 4\nℹ pass 4\nℹ fail 0\n', stderr: '' };
  } });
  const build = await builder.create({ spec: 'A tiny HTTP API, Node built-ins only. Export createApp() from src/app.js.', project: 'short', provider: 'pool' });
  const done = await finish(builder, build.id);
  const fixGoal = goals.find(g => /You are fixing/.test(g) && /Make npm test pass/.test(g));
  assert.match(fixGoal, /FIX THIS FIRST[^\n]*\n- the app throws when the tests run: TypeError: store\.get is not a function\n {2}at handle/);
  assert.ok(fixGoal.indexOf('FIX THIS FIRST') < fixGoal.indexOf('FIRST FAILING TEST'));
  assert.equal(done.result.repairs, undefined, 'nothing to repair when no import is missing');
});

// ── 5. own tests >= numbered requirements ─────────────────────────────────────────────────────────────────────────
test('numberedRequirements counts the numbered items except the Tests item; the count gate needs that many own tests', () => {
  assert.deepEqual(numberedRequirements(SPEC).map(r => r.n), [1, 2, 3]);
  assert.equal(numberedRequirements('A tiny API with one test.').length, 0);
  assert.equal(numberedRequirements('1) one\n 2) two\n3. Tests: a, b').length, 2);
  assert.deepEqual(ownTestCountGate(SPEC, { tests: 2, examples: 0 }, 2), { required: 3, tests: 2, ok: false });
  assert.equal(ownTestCountGate(SPEC, { tests: 3, examples: 0 }, 3).ok, true);
  assert.equal(ownTestCountGate(SPEC, { tests: 1, examples: 1 }, 6).ok, true, 'a loop of generated tests counts by run');
  assert.equal(ownTestCountGate('A tiny API', { tests: 0 }, 0).ok, true);
});

test('countOwnTests leaves out skipped tests and the builder\'s examples', async t => {
  const cwd = await project(t, { 'test/app.test.js': "import test from 'node:test';\ntest('an unknown route is 404 with a JSON error', async () => {});\ntest('real one', async () => {});\ntest.skip('skipped', async () => {});\n" });
  assert.deepEqual(await countOwnTests(cwd), { tests: 1, examples: 1, files: ['test/app.test.js'] });
});

test('with 2 own tests for 3 numbered requirements the build is not "completed" and the fix goal asks for the missing tests; with 4 it completes', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const run = async content => {
    const goals = [];
    const pool = fakePool(async body => {
      if (isPlan(body)) return reply(JSON.stringify(TINY_PLAN));
      if (toolMessages(body).length > 0) return reply('Done.');
      const goal = goalOf(body); goals.push(goal);
      if (/THIS MILESTONE \(1 of 2/.test(goal) && /You are building/.test(goal)) return reply('', [call('workspace.write', { path: 'short/src/app.js', content: 'export function createApp() { return 1; }\n', overwrite: true })]);
      if (/THIS MILESTONE \(2 of 2/.test(goal) && /You are building/.test(goal)) return reply('', [call('workspace.write', { path: 'short/test/app.test.js', content: content, overwrite: true })]);
      return reply('Nothing to change.');
    });
    const { builder } = await make(t, pool, { fixRounds: 1, npm: async kind => ({ ok: true, exitCode: 0, stdout: kind === 'test' ? 'ℹ tests 2\nℹ pass 2\nℹ fail 0\n' : '', stderr: '' }) });
    const build = await builder.create({ spec: SPEC.replace('4. Tests:', '4. Also, tests:'), project: 'short', provider: 'pool' });
    return { done: await finish(builder, build.id), goals };
  };
  // the fake npm always reports 2 tests, so only the source count can lift the gate
  const thin = await run(TWO_TESTS);
  assert.equal(thin.done.status, 'completed_tests_failing');
  assert.equal(thin.done.result.tests.reason, 'too_few_tests');
  assert.deepEqual(thin.done.result.ownTestCount, { required: 4, tests: 2, ok: false, round: 1 });
  const fix = thin.goals.find(g => /Make npm test pass/.test(g));
  assert.match(fix, /npm test passed, but the project has 2 own tests and the spec has 4 numbered requirements/);
  const enough = await run(FOUR_TESTS);
  assert.equal(enough.done.status, 'completed', JSON.stringify(enough.done.result.testRuns));
  assert.equal(enough.done.result.ownTestCount.ok, true);
  assert.equal(enough.goals.some(g => /Make npm test pass/.test(g)), false, 'no fix round was needed');
});
