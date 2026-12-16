// Gauntlet r6 (2026-12-07), app builder fix 2: the four mechanical failures of the r5 qwen3:14b bench. A builder-written
// starter project, an automatic CommonJS → ESM fix-up, import/export mismatch checks, retries in a fresh small context,
// and an explicit "create X" step for a planned file the model never wrote.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createAgentService } from '../server/agent/service.js';
import { createPoolProvider } from '../server/agent/pool-provider.js';
import { createAppBuilder, runConstrained, permissionTestArgs, moduleSystemProblems } from '../server/agent/app-builder.js';
import { starterKind, appEntry, starterFiles, writeStarterProject, esmFixup, fixProjectEsm, exportsOf, importProblems, retryGoal, filesMentioned } from '../server/agent/app-starter.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await delay(5); }
  assert.fail('Timed out waiting for test state');
}
async function scratch(t) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-r6-')));
  const workspace = path.join(folder, 'workspace'); await fs.mkdir(workspace);
  const cleanups = [];
  t.after(async () => { for (const fn of cleanups.reverse()) await fn(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }); });
  return { folder, workspace, onCleanup: fn => cleanups.push(fn) };
}
const reply = (content = '', toolCalls = []) => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, prompt_eval_count: 100, eval_count: 20 });
const call = (name, args) => ({ function: { name, arguments: args } });
function fakePool(handler) {
  const bodies = [];
  const runOnPool = async (options, attempt) => attempt({ url: 'http://pool.test', model: 'qwen3:14b', think: false, timeoutMs: options.timeoutMs, name: 'home', ctx: 16384 });
  const fetchImpl = async (url, init) => { const body = JSON.parse(init.body); bodies.push(body); return Response.json(await handler(body, bodies.length)); };
  return { provider: createPoolProvider({ runOnPool, promptContext: async () => ({ ctx: 16384, hosts: ['home'] }), fetchImpl }), bodies };
}
const toolMessages = body => body.messages.filter(m => m.role === 'tool');
const goalOf = body => body.messages.findLast(m => m.role === 'user' && /THIS MILESTONE/.test(m.content))?.content ?? '';
const gitAvailable = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
async function runBuild(t, pool, plan, { builderOptions = {}, spec = 'A tiny HTTP API with one test, Node built-ins only. Export createApp() from src/app.js.', project = 'r6' } = {}) {
  const { folder, workspace, onCleanup } = await scratch(t);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: pool.provider });
  onCleanup(async () => { await agent.close({ timeoutMs: 2000 }); db.close(); });
  const builder = createAppBuilder({ db, agent, pollMs: 10, checkSyntax: async () => ({ ok: true }), npm: async () => ({ ok: true, exitCode: 0, stdout: '# pass 1', stderr: '' }), ...builderOptions });
  onCleanup(() => builder.close());
  const build = await builder.create({ spec, project, provider: 'pool' });
  builder.approve(build.id, { approved: true });
  const finished = await until(() => { const b = builder.get(build.id); return !['awaiting_approval', 'running', 'planning', 'waiting_for_run_approval'].includes(b.status) && b; }, 30000);
  return { workspace, build, finished, agent };
}
const planned = plan => body => /You plan software builds/.test(body.messages[0].content) ? reply(JSON.stringify(plan)) : null;

// ── (a) starter project ─────────────────────────────────────────────────────────────────────────────────────────
test('the starter kind and entry come from the spec; files are ESM with a node:test example and a run script', () => {
  assert.equal(starterKind({ spec: 'HTTP JSON API: POST /items' }), 'node-http');
  assert.equal(starterKind({ spec: 'An Express API with GET /x', installDependencies: true }), 'express');
  assert.equal(starterKind({ spec: 'An Express API with GET /x' }), 'node-http', 'no packages: express cannot be installed');
  assert.equal(starterKind({ spec: 'A slugify function library' }), 'library');
  assert.equal(appEntry('Export createApp() from src/server.js returning an http.Server'), 'src/server.js');
  assert.equal(appEntry('no entry named'), 'src/app.js');
  const { files } = starterFiles({ spec: 'HTTP API, Export createApp() from src/app.js', project: 'Ledger Transfers' }, { name: 'ledger' });
  assert.deepEqual(Object.keys(files).sort(), ['package.json', 'src/app.js', 'src/server.js', 'test/app.test.js']);
  const pkg = JSON.parse(files['package.json']);
  assert.equal(pkg.type, 'module'); assert.equal(pkg.scripts.test, 'node --test'); assert.equal(pkg.scripts.start, 'node src/server.js');
  for (const [file, source] of Object.entries(files)) if (file.endsWith('.js')) assert.deepEqual(moduleSystemProblems(file, source, 'module'), [], file);
  assert.match(files['test/app.test.js'], /from 'node:test'/); assert.match(files['src/app.js'], /export function createApp\(\)/);
});

test('the starter project is written only where files are missing, and its own example test passes under the permission model', async t => {
  const { workspace } = await scratch(t), cwd = path.join(workspace, 'app');
  await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'README.md'), '# mine\n');
  const first = await writeStarterProject(cwd, { spec: 'HTTP JSON API with POST /notes', project: 'app' });
  assert.deepEqual(first.written.sort(), ['package.json', 'src/app.js', 'src/server.js', 'test/app.test.js']);
  await fs.writeFile(path.join(cwd, 'src/app.js'), '// the model edited this\nexport function createApp() {}\n');
  const second = await writeStarterProject(cwd, { spec: 'HTTP JSON API with POST /notes', project: 'app' });
  assert.deepEqual(second.written, []); assert.equal(second.kept.length, 4);
  assert.match(await fs.readFile(path.join(cwd, 'src/app.js'), 'utf8'), /the model edited this/, 'never overwritten');
  // a fresh starter with no named routes: the 404 example passes under the permission model
  const cwd2 = path.join(workspace, 'app2'); await fs.mkdir(cwd2);
  await writeStarterProject(cwd2, { spec: 'HTTP JSON API Export createApp() from src/app.js', project: 'app2' });
  const ran = await runConstrained(permissionTestArgs(cwd2), cwd2, { timeoutMs: 60_000 });
  assert.equal(ran.ok, true, `${ran.stdout}\n${ran.stderr}`);
  assert.match(ran.stdout, /pass 1/);
  // a SPEC that names a route gets a starter assertion that fails until the model implements it (live-bench fix)
  const cwd3 = path.join(workspace, 'app3'); await fs.mkdir(cwd3);
  await writeStarterProject(cwd3, { spec: 'HTTP JSON API with POST /notes', project: 'app3' });
  const named = await runConstrained(permissionTestArgs(cwd3), cwd3, { timeoutMs: 60_000 });
  assert.equal(named.ok, false, 'starter route assertions must fail until createApp implements them');
  assert.match(`${named.stdout}\n${named.stderr}`, /POST \/notes is implemented/);
});

test('a build writes and commits the starter before milestone 1, and every milestone prompt says to edit it', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const PLAN = { name: 'r6', milestones: [
    { title: 'Routes', kind: 'feature', goal: 'Add GET /ping to src/app.js', paths: ['package.json', 'src/app.js'] },
    { title: 'Tests', kind: 'tests', goal: 'test GET /ping', paths: ['test/app.test.js'] }] };
  const goals = [];
  const pool = fakePool(async body => {
    const plan = planned(PLAN)(body); if (plan) return plan;
    const goal = goalOf(body), k = toolMessages(body).length;
    if (k === 0) goals.push(goal);
    if (k > 0) return reply('Done.');
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return reply('', [call('workspace.replace', { path: 'r6/src/app.js', find: "      return sendJson(res, 404, { error: 'not found' });", replace: "      if (req.method === 'GET' && url.pathname === '/ping') return sendJson(res, 200, { pong: true });\n      return sendJson(res, 404, { error: 'not found' });" })]);
    return reply('', [call('workspace.replace', { path: 'r6/test/app.test.js', find: "test('an unknown route", replace: "test('ping', async () => { assert.equal((await fetch(`${base}/ping`)).status, 200); });\n\ntest('an unknown route" })]);
  });
  const { finished, workspace } = await runBuild(t, pool, PLAN);
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result.milestones.map(m => m.verification)));
  // package.json is seeded by seedProjectScaffold before the starter runs, so the starter writes the other three
  assert.ok(finished.result.scaffold.created.includes('package.json'), JSON.stringify(finished.result.scaffold));
  assert.deepEqual(finished.result.starter.written.sort(), ['src/app.js', 'src/server.js', 'test/app.test.js']);
  assert.equal(finished.result.starter.commit.committed, true);
  assert.ok(finished.approval.lines.some(l => /builder itself writes a starter project/.test(l)), finished.approval.lines.join(' | '));
  assert.ok(goals.length === 2 && goals.every(g => /STARTER PROJECT: the builder already wrote package\.json/.test(g)), goals.join('\n----\n'));
  const app = await fs.readFile(path.join(workspace, 'r6/src/app.js'), 'utf8');
  assert.match(app, /\/ping/);
  const log = execFileSync('git', ['log', '--format=%s'], { cwd: path.join(workspace, 'r6') }).toString();
  assert.match(log, /Starter project \(written by the app builder\)/);
});

// ── (b) ESM fix-up ──────────────────────────────────────────────────────────────────────────────────────────────
test('esmFixup rewrites simple require/module.exports/exports.x and leaves what it does not recognise', () => {
  const src = [
    "const http = require('node:http');",
    "const { randomUUID, createHash: hash } = require('node:crypto');",
    "require('./setup');",
    'function createApp() { return http.createServer(); }',
    'const helper = 1;',
    'exports.helper = helper;',
    'exports.version = "1.0";',
    'module.exports = { createApp, hash: hashIt };',
    '  const nested = require("inner");',
  ].join('\n');
  const { source, changes } = esmFixup(src, { existsLocal: p => p === './setup.js' });
  assert.match(source, /^import http from 'node:http';$/m);
  assert.match(source, /^import \{ randomUUID, createHash as hash \} from 'node:crypto';$/m);
  assert.match(source, /^import '\.\/setup\.js';$/m);
  assert.match(source, /^export \{ helper \};$/m);
  assert.match(source, /^export const version = "1\.0";$/m);
  assert.match(source, /^export \{ createApp, hashIt as hash \};$/m);
  assert.match(source, /^ {2}const nested = require\("inner"\);$/m, 'an indented require is not top level: left for the check to report');
  assert.ok(changes.length >= 6);
  const def = esmFixup('function createApp() {}\nmodule.exports = createApp;\n').source;
  assert.match(def, /^export default createApp;$/m);
  assert.match(esmFixup('module.exports = function app() {};\n').source, /^export default function app\(\) \{\};$/m);
  const dir = esmFixup("import path from 'node:path';\nconst file = path.join(__dirname, 'data.json');\n");
  assert.match(dir.source, /const __dirname = __dirOf\(__filename\);/);
  assert.match(esmFixup("import { a } from './lib';\n", { existsLocal: p => p === './lib.js' }).source, /from '\.\/lib\.js'/);
});

test('fixProjectEsm fixes a whole ESM project: a local CommonJS module becomes named exports and its importer a namespace import', async t => {
  const { workspace } = await scratch(t), cwd = path.join(workspace, 'p');
  await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'package.json'), '{"type":"module"}\n');
  await fs.writeFile(path.join(cwd, 'src/store.js'), 'const items = [];\nfunction add(x) { items.push(x); return items.length; }\nmodule.exports = { add, items };\n');
  await fs.writeFile(path.join(cwd, 'src/app.js'), "const store = require('./store');\nconst { add } = require('./store');\nexport function run() { add(1); return store.items.length; }\n");
  const report = await fixProjectEsm(cwd, ['src/app.js', 'src/store.js']);
  assert.deepEqual(report.map(r => r.file).sort(), ['src/app.js', 'src/store.js']);
  const app = await fs.readFile(path.join(cwd, 'src/app.js'), 'utf8');
  assert.match(app, /^import \* as store from '\.\/store\.js';$/m); assert.match(app, /^import \{ add \} from '\.\/store\.js';$/m);
  for (const f of ['src/app.js', 'src/store.js']) assert.deepEqual(moduleSystemProblems(f, await fs.readFile(path.join(cwd, f), 'utf8'), 'module'), []);
  const mod = await import(`${new URL(`file:///${path.join(cwd, 'src/app.js').replace(/\\/g, '/')}`).href}?v=${Date.now()}`);
  assert.equal(mod.run(), 1, 'the fixed modules load and work');
});

test('importProblems names an import the other file does not export (r5: "does not provide an export named tamper")', async t => {
  const { workspace } = await scratch(t), cwd = path.join(workspace, 'p');
  await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'src/verify.js'), 'export function verify() {}\nexport const VERSION = 1;\n');
  await fs.writeFile(path.join(cwd, 'src/app.js'), "import { verify, tamper } from './verify.js';\nimport v from './verify.js';\nexport { verify, tamper, v };\n");
  const problems = await importProblems(cwd, ['src/app.js', 'src/verify.js']);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /src\/app\.js imports \{ tamper \} from '\.\/verify\.js', but src\/verify\.js does not export it \(it exports: verify, VERSION\)/);
  assert.match(problems[1], /no "export default"/);
  assert.deepEqual(await importProblems(cwd, ['src/app.js'], { pendingPaths: ['src/verify.js'] }), [], 'a file a later milestone will write is not judged yet');
  assert.deepEqual([...exportsOf('export { a, b as c };\nexport default x;').names], ['a', 'c']);
});

// ── (c) retries: fresh, small context ───────────────────────────────────────────────────────────────────────────
test('retryGoal holds the plan, the problems, the failing output and only the failing files, clipped', () => {
  const plan = { milestones: [{ index: 0, kind: 'scaffold', title: 'S', goal: 'g', paths: ['src/app.js'] }, { index: 1, kind: 'tests', title: 'T', goal: 'g', paths: ['test/a.test.js'] }] };
  const request = { project: 'p', spec: 'x'.repeat(20_000) };
  const big = 'y'.repeat(30_000);
  const goal = retryGoal({ request, plan, milestone: plan.milestones[0], problems: ['src/app.js uses require()'], testOutput: 'z'.repeat(50_000), files: [{ path: 'src/app.js', content: 'a'.repeat(4000) }, { path: 'src/b.js', content: big }, { path: 'src/c.js', content: 'c'.repeat(3000) }], maxChars: 18_000 });   // r7 P1: the default cap is 6,000; this test sets a larger one
  assert.ok(goal.length < 18_000, `goal is ${goal.length} characters`);
  assert.match(goal, /THIS MILESTONE \(1 of 2, scaffold\)/); assert.match(goal, /PREVIOUS ATTEMPT OF THIS MILESTONE FAILED/); assert.match(goal, /src\/app\.js uses require\(\)/);
  assert.match(goal, /--- p\/src\/app\.js \(current content, complete\)\na{4000}\n/);
  assert.match(goal, /p\/src\/b\.js \(30000 characters, not shown here/); assert.match(goal, /p\/src\/c\.js \(current content, complete\)/);
  assert.doesNotMatch(goal.slice(goal.indexOf('FILES TO FIX'), goal.indexOf('\nSPEC (clipped)')), /…/, 'a file is never shown clipped: the model copied the marker into the file');
  assert.deepEqual(filesMentioned(['at file:///F:/w/p/src/app.js:3:9', 'test/a.test.js failed', 'src/zzz.js'], 'p', ['src/app.js', 'test/a.test.js', 'package.json']), ['src/app.js', 'test/a.test.js']);
});

test('a failed milestone is retried in a fresh conversation whose goal carries only the failing files, not the earlier turns', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const PLAN = { name: 'r6', milestones: [
    { title: 'Store', kind: 'feature', goal: 'src/store.js with add()', paths: ['package.json', 'src/store.js'] },
    { title: 'App', kind: 'feature', goal: 'src/app.js uses the store', paths: ['src/app.js', 'src/store.js', 'test/app.test.js'] }] };
  const firstCalls = [];
  const pool = fakePool(async body => {
    const plan = planned(PLAN)(body); if (plan) return plan;
    const goal = goalOf(body), k = toolMessages(body).length;
    if (k === 0) firstCalls.push(body);
    if (k > 0) return reply('Done.');
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return reply('', [call('workspace.write', { path: 'r6/src/store.js', content: 'export function add(x) { return x; }\n', createParents: true })]);
    if (/PREVIOUS ATTEMPT/.test(goal)) return reply('', [call('workspace.replace', { path: 'r6/src/app.js', find: 'import { add, remove }', replace: 'import { add }' })]);
    return reply('', [call('workspace.write', { path: 'r6/src/app.js', content: "import { add, remove } from './store.js';\nexport function createApp() { return null; }\nexport { add, remove };\n", overwrite: true })]);
  });
  const { finished } = await runBuild(t, pool, PLAN);
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result.milestones.map(m => [m.index, m.attempt, m.verification.problems])));
  assert.deepEqual(finished.result.milestones.map(m => [m.index, m.attempt, m.status]), [[0, 1, 'completed'], [1, 1, 'failed'], [1, 2, 'completed']]);
  assert.match(finished.result.milestones[1].verification.problems.join('\n'), /imports \{ remove \} from '\.\/store\.js', but src\/store\.js does not export it/);
  const retryBody = firstCalls.find(b => /PREVIOUS ATTEMPT/.test(goalOf(b)));
  const normalBody = firstCalls.find(b => /THIS MILESTONE \(2 of 2/.test(goalOf(b)) && !/PREVIOUS ATTEMPT/.test(goalOf(b)));
  assert.equal(retryBody.messages.length, 2, 'system + the retry goal: no earlier conversation');
  assert.ok(normalBody.messages.length > 2, 'a normal milestone still sees the earlier milestones of its conversation');
  const goal = goalOf(retryBody);
  assert.match(goal, /--- r6\/src\/app\.js \(current content, complete\)\nimport \{ add, remove \}/);
  assert.doesNotMatch(goal, /How to work: use workspace\.list/, 'the long milestone instructions are not repeated');
  assert.ok(finished.result.milestones[2].compactContext.fresh);
});

// (gauntlet r7 L-1: plans list package.json, src/ and test/ as parseMilestonePlan's shape check and planSystem require.)
// ── (d) a planned file never created ────────────────────────────────────────────────────────────────────────────
test('a planned file the model never wrote gets an explicit "create X" step before the milestone is judged', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const PLAN = { name: 'r6', milestones: [
    { title: 'Core', kind: 'feature', goal: 'src/accounts.js and src/validators.js', paths: ['package.json', 'src/app.js', 'src/accounts.js', 'src/validators.js'] },
    { title: 'Tests', kind: 'tests', goal: 'tests', paths: ['test/app.test.js'] }] };
  const createGoals = [];
  const pool = fakePool(async body => {
    const plan = planned(PLAN)(body); if (plan) return plan;
    const goal = goalOf(body), k = toolMessages(body).length;
    if (k > 0) return reply('Done.');
    if (/create step/.test(goal)) { createGoals.push(goal); return reply('', [call('workspace.write', { path: 'r6/src/validators.js', content: 'export const isCents = n => Number.isInteger(n) && n > 0;\n', createOnly: true, createParents: true })]); }
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return reply('', [call('workspace.write', { path: 'r6/src/accounts.js', content: 'export const accounts = new Map();\n', createParents: true })]);
    return reply('', [call('workspace.replace', { path: 'r6/test/app.test.js', find: "test('an unknown route", replace: "test('x', () => {});\n\ntest('an unknown route" })]);
  });
  const { finished, workspace } = await runBuild(t, pool, PLAN);
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result.milestones.map(m => m.verification)));
  assert.equal(createGoals.length, 1);
  assert.match(createGoals[0], /^Create r6\/src\/validators\.js now\./);
  assert.deepEqual(finished.result.milestones.map(m => [m.index, m.attempt, m.status]), [[0, 1, 'completed'], [1, 1, 'completed']]);
  assert.deepEqual(finished.result.milestones[0].createStep.files, ['src/validators.js']);
  assert.deepEqual(finished.result.milestones[0].createStep.created, ['src/validators.js']);
  assert.match(await fs.readFile(path.join(workspace, 'r6/src/validators.js'), 'utf8'), /isCents/);
  assert.equal(finished.result.usage.runs, 3, 'the create step is counted');
});

// ── service: an app run is not killed by its own tool-call shape ────────────────────────────────────────────────
async function appService(t, pool) {
  const { folder, workspace, onCleanup } = await scratch(t);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: pool.provider });
  onCleanup(async () => { await agent.close({ timeoutMs: 2000 }); db.close(); });
  return { workspace, agent };
}
const finishedRun = (agent, id) => until(() => { const r = agent.get(id); return ['completed', 'failed', 'cancelled'].includes(r.status) && r; });

test('an app run that asks for more than 8 tool calls at once runs the first 8 instead of failing budget_tools', async t => {
  const pool = fakePool(async body => toolMessages(body).length ? reply('Listed.') : reply('', Array.from({ length: 11 }, () => call('workspace.list', { path: '.' }))));
  const { agent } = await appService(t, pool);
  const run = await agent.start({ requestId: 'r6-many', goal: 'List the workspace.', model: 'pool:default', provider: 'pool', budgetProfile: 'app' });
  const done = await finishedRun(agent, run.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  const events = agent.events(run.id);
  assert.equal(events.filter(e => e.type === 'tool_result').length, 8);
  assert.deepEqual(events.find(e => e.type === 'tool_calls_truncated').data, { requested: 11, kept: 8 });
});

test('an app run compacts whole-file find/replace arguments of earlier rounds instead of failing budget_context', async t => {
  const big = 'x'.repeat(7000);
  const pool = fakePool(async body => {
    const rounds = body.messages.filter(m => m.role === 'assistant').length;
    if (rounds < 3) return reply('', [call('workspace.replace', { path: 'a.txt', find: `${big}${rounds}`, replace: `${big}${rounds}` })]);
    return reply('Gave up.');
  });
  const { agent, workspace } = await appService(t, pool);
  await fs.writeFile(path.join(workspace, 'a.txt'), 'small\n');
  const run = await agent.start({ requestId: 'r6-compact', goal: 'Edit a.txt.', model: 'pool:default', provider: 'pool', budgetProfile: 'app', budget: { maxInputTokens: 36000 } });
  const done = await finishedRun(agent, run.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.ok(agent.events(run.id).some(e => e.type === 'context_compacted' && e.data.currentTurnItemsShortened > 0));
});
