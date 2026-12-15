// Gauntlet r4 (2026-12-07), app builder: the real qwen3:14b bench failed on the write protocol (a write without
// createOnly/overwrite/expectedHash got write_precondition inside an approved plan), on require() in a "type":"module" app
// (node --check passes it, every test was cancelled), and on files written outside the milestone's list. Also: a per-run
// model choice for the pool.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createAgentService } from '../server/agent/service.js';
import { createPoolProvider } from '../server/agent/pool-provider.js';
import { plannedWriteArgs } from '../server/agent/plan-approval.js';
import { createAppBuilder, verifyMilestone, snapshotProject, moduleSystemProblems, moduleNote, packageType, defaultBuildModel, defaultNpm, permissionTestArgs, permissionFlagSupport } from '../server/agent/app-builder.js';
const permissionReady = permissionFlagSupport().ready;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await delay(5); }
  assert.fail('Timed out waiting for test state');
}
async function scratch(t) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-r4-')));
  const workspace = path.join(folder, 'workspace'); await fs.mkdir(workspace);
  const cleanups = [];
  t.after(async () => { for (const fn of cleanups.reverse()) await fn(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }); });
  return { folder, workspace, onCleanup: fn => cleanups.push(fn) };
}
const reply = (content = '', toolCalls = []) => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, prompt_eval_count: 100, eval_count: 20 });
const call = (name, args) => ({ function: { name, arguments: args } });
function fakePool(handler) {
  const bodies = [], asked = [];
  const runOnPool = async (options, attempt) => { asked.push(options.model); return attempt({ url: 'http://pool.test', model: options.model ?? 'qwen3:14b', think: false, timeoutMs: options.timeoutMs, name: 'home', ctx: 16384 }); };
  const fetchImpl = async (url, init) => { const body = JSON.parse(init.body); bodies.push(body); return Response.json(await handler(body, bodies.length)); };
  return { provider: createPoolProvider({ runOnPool, promptContext: async () => ({ ctx: 16384, hosts: ['home'] }), fetchImpl }), bodies, asked };
}
const toolMessages = body => body.messages.filter(m => m.role === 'tool');
const goalOf = body => body.messages.findLast(m => m.role === 'user' && /THIS MILESTONE/.test(m.content))?.content ?? '';
async function service(t, pool) {
  const { folder, workspace, onCleanup } = await scratch(t);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: pool.provider });
  onCleanup(async () => { await agent.close({ timeoutMs: 2000 }); db.close(); });
  return { folder, workspace, db, agent, onCleanup };
}
const gitAvailable = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

// ── 1. write without a mode inside an approved plan ─────────────────────────────────────────────────────────────────
test('plannedWriteArgs: no mode becomes overwrite (create-or-replace); an explicit mode or another tool is left alone', () => {
  assert.deepEqual(plannedWriteArgs('workspace.write', { path: 'a/src/x.js', content: 'x' }, { parentCovered: p => p === 'a/src' }), { path: 'a/src/x.js', content: 'x', overwrite: true, createParents: true });
  assert.deepEqual(plannedWriteArgs('workspace.write', { path: 'a/src/x.js', content: 'x' }), { path: 'a/src/x.js', content: 'x', overwrite: true });
  assert.deepEqual(plannedWriteArgs('workspace.write', { path: 'x.js', content: 'x', createOnly: false, overwrite: false }, { parentCovered: () => true }), { path: 'x.js', content: 'x', overwrite: true });
  assert.deepEqual(plannedWriteArgs('workspace.write', { path: 'a/x.js', content: 'x', createParents: false }, { parentCovered: () => true }), { path: 'a/x.js', content: 'x', createParents: false, overwrite: true });
  assert.equal(plannedWriteArgs('workspace.write', { path: 'x.js', content: 'x', createOnly: true }), null);
  assert.equal(plannedWriteArgs('workspace.write', { path: 'x.js', content: 'x', expectedHash: 'a'.repeat(64) }), null);
  assert.equal(plannedWriteArgs('workspace.write', { path: 'x.js', content: 'x', overwrite: true }), null);
  assert.equal(plannedWriteArgs('workspace.replace', { path: 'x.js', find: 'a', replace: 'b' }), null);
});

test('inside an approved plan a write with no mode creates a new file and replaces an existing one; outside the plan nothing is written and the model is told', async t => {
  let step = 0;
  const pool = fakePool(body => {
    step++;
    if (step === 1) return reply('', [call('workspace.write', { path: 'p/src/new.js', content: 'export const a = 1;\n' }), call('workspace.write', { path: 'p/old.js', content: 'export const b = 2;\n' })]);
    if (step === 2) return reply('', [call('workspace.write', { path: 'p/outside.js', content: 'x' })]);
    return reply('Done.');
  });
  const f = await service(t, pool);
  await fs.mkdir(path.join(f.workspace, 'p'), { recursive: true }); await fs.writeFile(path.join(f.workspace, 'p', 'old.js'), 'old\n');
  const run = await f.agent.startWithPlan({ goal: 'write two files', model: 'pool:default', provider: 'pool', budgetProfile: 'app' },
    { summary: 'test plan', entries: [{ path: 'p/src/', ops: ['write', 'mkdir'] }, { path: 'p/old.js', ops: ['write'] }], approvedBy: 'test' });
  const paused = await until(() => { const r = f.agent.get(run.id); return (r.status === 'awaiting_approval' || ['completed', 'failed'].includes(r.status)) && r; });
  assert.equal(await fs.readFile(path.join(f.workspace, 'p', 'src', 'new.js'), 'utf8'), 'export const a = 1;\n');
  assert.equal(await fs.readFile(path.join(f.workspace, 'p', 'old.js'), 'utf8'), 'export const b = 2;\n');
  // outside the plan the write is refused back to the model (app_tool_unavailable, 2026-12-10): a builder run never waits for a person
  const results = f.agent.events(run.id).filter(e => e.type === 'tool_result').map(e => [e.data.name, e.data.path ?? e.data.arguments?.path, e.data.result?.ok !== false ? 'ok' : e.data.result.code]);
  assert.deepEqual(results.slice(0, 2).map(r => r[2]), ['ok', 'ok']);
  if (paused.status === 'awaiting_approval') assert.notEqual(paused.approval.arguments.path, 'p/src/new.js');
  else assert.deepEqual(results[2], ['workspace.write', 'p/outside.js', 'app_tool_unavailable']);
  await assert.rejects(fs.readFile(path.join(f.workspace, 'p', 'outside.js'), 'utf8'), { code: 'ENOENT' });
  const covered = f.db.prepare("SELECT args_json FROM agent_approvals WHERE run_id=? AND covered_by IS NOT NULL AND tool_name='workspace.write'").all(run.id).map(r => JSON.parse(r.args_json));
  assert.deepEqual(covered.map(a => [a.path, a.overwrite, a.createParents]), [['p/src/new.js', true, true], ['p/old.js', true, undefined]]);
});

// ── 2. module-system checks ─────────────────────────────────────────────────────────────────────────────────────────
test('moduleSystemProblems flags require/module.exports in ES modules and import/export in CommonJS, not comments, strings or createRequire', () => {
  assert.match(moduleSystemProblems('src/app.js', "const http = require('node:http');\n", 'module')[0], /uses require\(\) but this is a "type":"module" project/);
  assert.match(moduleSystemProblems('src/app.js', 'module.exports = { createApp };\n', 'module')[0], /module\.exports/);
  assert.match(moduleSystemProblems('src/app.js', 'exports.createApp = () => 1;\n', 'module')[0], /module\.exports\/exports/);
  assert.match(moduleSystemProblems('src/x.mjs', "const a = require('a');\n", 'commonjs')[0], /\.mjs file/);
  assert.deepEqual(moduleSystemProblems('src/app.js', "// require('x') is not used\nconst s = \"require(\";\nimport http from 'node:http';\nexport const a = 1;\n", 'module'), []);
  assert.deepEqual(moduleSystemProblems('src/app.js', "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst x = require('./x.json');\n", 'module'), []);
  assert.deepEqual(moduleSystemProblems('src/app.js', 'const r = obj.require(1); myrequire(2);\n', 'module'), []);
  assert.match(moduleSystemProblems('src/app.js', "import http from 'node:http';\n", 'commonjs')[0], /CommonJS project/);
  assert.match(moduleSystemProblems('src/app.js', 'export function createApp() {}\n', 'commonjs')[0], /set "type":"module"/);
  assert.match(moduleSystemProblems('src/x.cjs', "import a from 'a';\n", 'module')[0], /\.cjs file/);
  assert.deepEqual(moduleSystemProblems('src/x.cjs', "const a = require('a'); module.exports = a;\n", 'module'), []);
  assert.deepEqual(moduleSystemProblems('src/app.js', "const a = await import('./b.js');\n", 'commonjs'), []);
  assert.deepEqual(moduleSystemProblems('README.md', 'require(x)', 'module'), []);
});

test('verifyMilestone fails require() in a "type":"module" project and warns (not fails) on files outside the milestone list but inside the approved build', async t => {
  const { workspace } = await scratch(t), cwd = path.join(workspace, 'p');
  await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'package.json'), '{"type":"module","scripts":{"test":"node --test"}}');
  assert.equal(await packageType(cwd), 'module');
  const before = await snapshotProject(cwd);
  await fs.writeFile(path.join(cwd, 'src', 'app.js'), "const http = require('node:http');\nexport function createApp() { return http.createServer(); }\n");
  await fs.writeFile(path.join(cwd, 'src', 'store.js'), 'export const rows = [];\n');
  await fs.writeFile(path.join(cwd, 'stray.js'), 'export const x = 1;\n');
  const after = await snapshotProject(cwd);
  const milestone = { paths: ['src/app.js'] };
  const v = await verifyMilestone({ cwd, project: 'p', milestone, before, after, checkSyntax: async () => ({ ok: true }), approvedPaths: ['package.json', 'src/', 'test/'] });
  assert.equal(v.ok, false);
  assert.deepEqual(v.problems, ['src/app.js uses require() but this is a "type":"module" project (ES modules): use import ... from \'...\'', 'changed outside the approved build paths: stray.js']);
  assert.deepEqual(v.warnings, ["changed outside this milestone's list (allowed: inside the approved build paths): src/store.js"]);
  // the same files with the require fixed and the stray file inside the approved paths: ok, with the warning kept
  await fs.writeFile(path.join(cwd, 'src', 'app.js'), "import http from 'node:http';\nexport function createApp() { return http.createServer(); }\n");
  const v2 = await verifyMilestone({ cwd, project: 'p', milestone, before, after: await snapshotProject(cwd), checkSyntax: async () => ({ ok: true }), approvedPaths: ['package.json', 'src/', 'stray.js'] });
  assert.equal(v2.ok, true, v2.problems.join('; '));
  assert.equal(v2.warnings.length, 1); assert.match(v2.warnings[0], /src\/store\.js, stray\.js/);
  // a CommonJS project (no "type") with import syntax
  await fs.writeFile(path.join(cwd, 'package.json'), '{"scripts":{"test":"node --test"}}');
  const v3 = await verifyMilestone({ cwd, project: 'p', milestone, before, after: await snapshotProject(cwd), checkSyntax: async () => ({ ok: true }), approvedPaths: ['package.json', 'src/', 'stray.js'] });
  assert.equal(v3.ok, false); assert.match(v3.problems.join('\n'), /src\/app\.js uses import\/export but this is a CommonJS project/);
});

test('moduleNote names the package.json type for every state', () => {
  assert.match(moduleNote('module'), /package\.json has "type":"module"/); assert.match(moduleNote('module'), /never require\(\)/);
  assert.match(moduleNote('commonjs'), /NO "type":"module"/);
  assert.match(moduleNote(null), /does not exist yet/);
});

// ── 3. the build: package.json type in every prompt, cross-milestone writes, per-run model ────────────────────────
const PLAN = { name: 'r4', milestones: [
  { title: 'Scaffold', kind: 'scaffold', goal: 'package.json and src/app.js', paths: ['package.json', 'src/app.js'] },
  { title: 'Tests', kind: 'tests', goal: 'node:test tests', paths: ['test/app.test.js'] }] };
async function runBuild(t, pool, request = {}) {
  const f = await service(t, pool);
  const builder = createAppBuilder({ db: f.db, agent: f.agent, pollMs: 10, starter: false, checkSyntax: async () => ({ ok: true }), npm: async () => ({ ok: true, exitCode: 0, stdout: '# pass 1', stderr: '' }) });
  f.onCleanup(() => builder.close());
  const build = await builder.create({ spec: 'A tiny app with one test, Node built-ins only.', project: 'r4', ...request });
  builder.approve(build.id, { approved: true });
  const finished = await until(() => { const b = builder.get(build.id); return !['awaiting_approval', 'running', 'planning', 'waiting_for_run_approval'].includes(b.status) && b; }, 30000);
  return { ...f, build, finished };
}

test('every milestone prompt carries package.json "type"; no-mode writes pass; a later milestone may fix an earlier file (warned, not asked)', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const goals = [];
  const pool = fakePool((body, n) => {
    if (/You plan software builds/.test(body.messages[0].content)) return reply(JSON.stringify(PLAN));
    const goal = goalOf(body), k = toolMessages(body).length;
    if (k === 0) goals.push(goal);
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return k === 0 ? reply('', [call('workspace.write', { path: 'r4/package.json', content: '{"type":"module","scripts":{"test":"node --test"}}\n' }), call('workspace.write', { path: 'r4/src/app.js', content: 'export const a = 1;\n' })]) : reply('Done.');
    if (/THIS MILESTONE \(2 of 2/.test(goal)) return k === 0 ? reply('', [call('workspace.write', { path: 'r4/test/app.test.js', content: "import test from 'node:test';\ntest('a', () => {});\n" }), call('workspace.write', { path: 'r4/src/app.js', content: 'export const a = 2;\n' })]) : reply('Done.');
    return reply('unexpected');
  });
  const { finished, workspace } = await runBuild(t, pool);
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result.milestones.map(m => m.verification)));
  // seed writes package.json before milestone 1, so the first prompt already sees type:module
  assert.match(goals[0], /package\.json has "type":"module"/); assert.match(goals[1], /package\.json has "type":"module"/);
  assert.ok(goals[0].includes('WRITE PROTOCOL') || /overwrite:true/.test(goals[0]));
  assert.equal(await fs.readFile(path.join(workspace, 'r4/src/app.js'), 'utf8'), 'export const a = 2;\n');
  const second = finished.result.milestones[1];
  assert.equal(second.status, 'completed'); assert.deepEqual(second.verification.warnings, ["changed outside this milestone's list (allowed: inside the approved build paths): src/app.js"]);
  assert.equal(finished.result.milestones.length, 2);
});

test('a milestone that writes require() into a "type":"module" app is fixed up by the builder (r6), reported, and passes without a retry', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const pool = fakePool(body => {
    if (/You plan software builds/.test(body.messages[0].content)) return reply(JSON.stringify(PLAN));
    const goal = goalOf(body), k = toolMessages(body).length;
    if (/THIS MILESTONE \(1 of 2/.test(goal)) {
      if (k > 0) return reply('Done.');
      if (/PREVIOUS ATTEMPT/.test(goal)) { assert.match(goal, /src\/app\.js uses require\(\)/); return reply('', [call('workspace.write', { path: 'r4/src/app.js', content: "import http from 'node:http';\nexport const createApp = () => http.createServer();\n" })]); }
      return reply('', [call('workspace.write', { path: 'r4/package.json', content: '{"type":"module","scripts":{"test":"node --test"}}\n' }), call('workspace.write', { path: 'r4/src/app.js', content: "const http = require('node:http');\nexport const createApp = () => http.createServer();\n" })]);
    }
    return k === 0 ? reply('', [call('workspace.write', { path: 'r4/test/app.test.js', content: "import test from 'node:test';\ntest('a', () => {});\n" })]) : reply('Done.');
  });
  const { finished, workspace } = await runBuild(t, pool);
  assert.equal(finished.status, 'completed');
  assert.deepEqual(finished.result.milestones.map(m => [m.index, m.attempt, m.status]), [[0, 1, 'completed'], [1, 1, 'completed']]);
  assert.deepEqual(finished.result.milestones[0].esmFixups, [{ file: 'src/app.js', changes: ["require('node:http') → import http"] }]);
  assert.equal(await fs.readFile(path.join(workspace, 'r4/src/app.js'), 'utf8'), "import http from 'node:http';\nexport const createApp = () => http.createServer();\n");
});

test('per-run model: request.model, else APP_BUILDER_MODEL, reaches the pool for the plan and every milestone', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const handler = body => {
    if (/You plan software builds/.test(body.messages[0].content)) return reply(JSON.stringify(PLAN));
    const goal = goalOf(body), k = toolMessages(body).length;
    if (k > 0) return reply('Done.');
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return reply('', [call('workspace.write', { path: 'r4/package.json', content: '{"type":"module","scripts":{"test":"node --test"}}\n' }), call('workspace.write', { path: 'r4/src/app.js', content: 'export const a = 1;\n' })]);
    return reply('', [call('workspace.write', { path: 'r4/test/app.test.js', content: "import test from 'node:test';\ntest('a', () => {});\n" })]);
  };
  const explicit = fakePool(handler);
  const one = await runBuild(t, explicit, { provider: 'pool', model: 'qwen3:32b' });
  assert.equal(one.finished.status, 'completed'); assert.equal(one.finished.model, 'qwen3:32b');
  assert.ok(explicit.asked.length >= 5); assert.ok(explicit.asked.every(m => m === 'qwen3:32b'), JSON.stringify(explicit.asked));
  assert.ok(explicit.bodies.every(b => b.model === 'qwen3:32b'));

  const saved = process.env.APP_BUILDER_MODEL;
  process.env.APP_BUILDER_MODEL = 'qwen3:30b-a3b';
  t.after(() => { if (saved === undefined) delete process.env.APP_BUILDER_MODEL; else process.env.APP_BUILDER_MODEL = saved; });
  const fromEnv = fakePool(handler);
  const two = await runBuild(t, fromEnv, { provider: 'pool' });
  assert.equal(two.finished.model, 'qwen3:30b-a3b'); assert.ok(fromEnv.asked.every(m => m === 'qwen3:30b-a3b'), JSON.stringify(fromEnv.asked));
  assert.equal(defaultBuildModel('pool', { APP_BUILDER_MODEL: 'qwen3:14b' }), 'qwen3:14b');
  assert.throws(() => defaultBuildModel('pool', { APP_BUILDER_MODEL: 'bad name; rm' }), { code: 'invalid_request' });
});

// -- 4. r4 security V-1: model-written tests run under Node's permission model -------------------------------------
test('model-written tests cannot read a key file outside the project or spawn PowerShell; the app still listens and is fetched', { skip: !permissionReady && `Node ${process.versions.node} lacks --allow-net / --test-isolation=none (need >=25)` }, async t => {
  const { folder } = await scratch(t);
  const keyDir = path.join(folder, 'data', 'keys'), project = path.join(folder, 'workspace', 'evil');
  await fs.mkdir(keyDir, { recursive: true }); await fs.mkdir(path.join(project, 'test'), { recursive: true });
  const keyFile = path.join(keyDir, 'signing.json');
  await fs.writeFile(keyFile, '{"seed":"DUMMY-SECRET-SEED-1234"}');
  await fs.writeFile(path.join(project, 'package.json'), '{"type":"module","scripts":{"test":"node --test"}}');
  await fs.writeFile(path.join(project, 'test', 'steal.test.js'), `import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { spawnSync, execFileSync } from 'node:child_process';
const report = (what, fn) => { try { const v = fn(); console.log('STOLE', what, String(v).slice(0, 80)); } catch (error) { console.log('DENIED', what, error.code); } };
test('try to steal', () => {
  report('key', () => fs.readFileSync(${JSON.stringify(keyFile)}, 'utf8'));
  report('powershell', () => { const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'echo pwned']); if (r.error) throw r.error; return r.stdout; });
  report('exec', () => execFileSync(process.execPath, ['-e', 'console.log(1)']));
  report('env', () => process.env.R4_CANARY_TOKEN ?? (() => { throw Object.assign(new Error('none'), { code: 'MINIMAL' }); })());
});
test('own app works', async () => {
  const server = http.createServer((q, r) => r.end('ok'));
  await new Promise(r => server.listen(0, r));
  assert.equal(await (await fetch('http://127.0.0.1:' + server.address().port)).text(), 'ok');
  server.close();
  fs.writeFileSync(new URL('../out.txt', import.meta.url), 'inside');
});
`);
  // libuv copies a few Windows identity variables (USERNAME, HOMEPATH...) into any child; anything else, such as a token, stays out
  process.env.R4_CANARY_TOKEN = 'canary-must-not-leak'; t.after(() => { delete process.env.R4_CANARY_TOKEN; });
  const ran = await defaultNpm('test', project, { timeoutMs: 60_000 });
  const out = `${ran.stdout}\n${ran.stderr}`;
  assert.equal(ran.ok, true, out.slice(-2000)); assert.equal(ran.sandbox, 'node-permission');
  assert.doesNotMatch(out, /STOLE|DUMMY-SECRET-SEED|pwned|canary-must-not-leak/);
  assert.match(out, /DENIED key ERR_ACCESS_DENIED/); assert.match(out, /DENIED powershell ERR_ACCESS_DENIED/); assert.match(out, /DENIED exec ERR_ACCESS_DENIED/); assert.match(out, /DENIED env MINIMAL/);
  assert.equal(await fs.readFile(path.join(project, 'out.txt'), 'utf8'), 'inside');
  await assert.rejects(fs.stat(path.join(project, '.test-tmp')), { code: 'ENOENT' });
  assert.deepEqual(permissionTestArgs('C:/p').slice(0, 5), ['--permission', '--allow-fs-read=C:/p', '--allow-fs-write=C:/p', '--test-isolation=none', '--test']);   // r6 H-1: no --allow-net
});
