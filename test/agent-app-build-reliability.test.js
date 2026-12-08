// App-builder reliability (2026-12-07): prompting/scaffolding/permission/model checks that CI can measure without a live GPU.
// Real-model hidden-acceptance bench remains `node scripts/app-bench.mjs` (see docs/APP-BUILDER-BENCH.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createAgentService } from '../server/agent/service.js';
import { createPoolProvider } from '../server/agent/pool-provider.js';
import {
  createAppBuilder, planSystem, parseMilestonePlan, scaffoldPackageJson, seedProjectScaffold,
  WRITE_PROTOCOL, SCAFFOLD_HINT, NODE_TEST_REMINDER, permissionFlagSupport, permissionTestArgs,
  defaultBuildModel, moduleNote, defaultNpm,
} from '../server/agent/app-builder.js';
import { matchGlossary, glossaryPins, glossaryBlock } from '../server/fleet/glossary.js';
/** Local copy of scripts/app-bench.mjs testCounts (avoid importing the CLI entry). */
function testCounts(text) {
  const num = key => { const m = [...String(text ?? '').matchAll(new RegExp(`(?:ℹ|#) ${key} (\\d+)`, 'g'))].at(-1); return m ? Number(m[1]) : null; };
  return { tests: num('tests'), pass: num('pass'), fail: num('fail') };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'test/fixtures/app-bench');
const gitAvailable = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const permissionReady = permissionFlagSupport().ready;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await delay(5); }
  assert.fail('Timed out waiting for test state');
}
async function scratch(t) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-app-rel-')));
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
const goalOf = body => body.messages.findLast(m => m.role === 'user' && /THIS MILESTONE/.test(m.content))?.content ?? '';
const toolMessages = body => body.messages.filter(m => m.role === 'tool');

test('planSystem pins ESM createApp + node:test shape (no jest)', () => {
  const prompt = planSystem({ maxMilestones: 4, install: false });
  assert.match(prompt, /"type":"module"|type module/i);
  assert.match(prompt, /createApp\(\)/);
  assert.match(prompt, /node:test/);
  assert.match(prompt, /node:assert\/strict/);
  assert.match(prompt, /no jest\/vitest\/mocha/i);
  assert.match(prompt, /ONLY one JSON object/i);
  assert.doesNotMatch(prompt, /\bexpect\(/);
});

test('WRITE_PROTOCOL and SCAFFOLD_HINT cover the r3/r4 failure modes', () => {
  assert.match(WRITE_PROTOCOL, /overwrite:true/);
  assert.match(WRITE_PROTOCOL, /empty milestone fails/i);
  assert.match(WRITE_PROTOCOL, /createApp\(\)/);
  assert.match(SCAFFOLD_HINT, /type":"module"/);
  assert.match(SCAFFOLD_HINT, /Do not switch to CommonJS or require\(\)/);
  assert.match(SCAFFOLD_HINT, /pathToFileURL/);
  assert.match(NODE_TEST_REMINDER, /NO beforeAll, afterAll, expect\(\)/);
});

test('parseMilestonePlan rejects incomplete / nested / undersized plans; accepts root src + tests', () => {
  assert.throws(() => parseMilestonePlan(JSON.stringify({
    milestones: [
      { title: 'A', kind: 'scaffold', goal: 'x', paths: ['readme.md'] },
      { title: 'B', kind: 'tests', goal: 'y', paths: ['notes.txt'] },
    ],
  }), { project: 'p' }), { code: 'plan_invalid' });
  assert.throws(() => parseMilestonePlan(JSON.stringify({
    milestones: [{ title: 'Only one', kind: 'scaffold', goal: 'x', paths: ['package.json', 'src/app.js', 'test/'] }],
  }), { project: 'p' }), error => error.code === 'plan_invalid' && /2–5 milestones/.test(error.message));
  assert.throws(() => parseMilestonePlan(JSON.stringify({
    milestones: [
      { title: 'Scaffold', kind: 'scaffold', goal: 'nested', paths: ['package.json', 'backend/src/app.js'] },
      { title: 'Tests', kind: 'tests', goal: 't', paths: ['test/'] },
    ],
  }), { project: 'p' }), error => error.code === 'plan_invalid' && /project root/.test(error.message));
  assert.throws(() => parseMilestonePlan(JSON.stringify({
    milestones: [
      { title: 'A', kind: 'scaffold', goal: 'x', paths: ['package.json', 'src/app.js'] },
      { title: 'B', kind: 'tests', goal: 'y', paths: 'test/' },
    ],
  }), { project: 'p' }), error => error.code === 'plan_invalid' && /needs 1–32 paths/.test(error.message));
  const ok = parseMilestonePlan(JSON.stringify({
    name: 'ok',
    milestones: [
      { title: 'Scaffold', kind: 'scaffold', goal: 'pkg + app', paths: ['package.json', 'src/app.js'] },
      { title: 'Tests', kind: 'feature', goal: 'write tests', paths: ['test/app.test.js'] },
    ],
  }), { project: 'p' });
  assert.equal(ok.milestones[0].kind, 'scaffold');
  assert.equal(ok.milestones[1].kind, 'tests'); // last looks like tests → normalized
});

test('scaffoldPackageJson is valid ESM with node --test', () => {
  const pkg = JSON.parse(scaffoldPackageJson('demo'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.scripts.test, 'node --test');
  assert.equal(pkg.private, true);
});

test('seedProjectScaffold writes package.json once and makes src/test; refuses symlinks; stages only seed files', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const { folder } = await scratch(t);
  const cwd = path.join(folder, 'proj'); await fs.mkdir(cwd);
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q'], { cwd });
  const git = async (args, dir) => {
    const out = execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
    return { stdout: out, stderr: '' };
  };
  await fs.writeFile(path.join(cwd, 'unrelated.txt'), 'keep me\n');
  const first = await seedProjectScaffold({ cwd, project: 'proj', git });
  assert.equal(first.wrotePackage, true);
  assert.ok(first.created.includes('package.json'));
  assert.equal(JSON.parse(await fs.readFile(path.join(cwd, 'package.json'), 'utf8')).type, 'module');
  assert.ok((await fs.stat(path.join(cwd, 'src'))).isDirectory());
  assert.ok((await fs.stat(path.join(cwd, 'test'))).isDirectory());
  assert.equal(await fs.readFile(path.join(cwd, 'unrelated.txt'), 'utf8'), 'keep me\n');
  const staged = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd, encoding: 'utf8' });
  assert.doesNotMatch(staged, /unrelated\.txt/);
  assert.match(staged, /package\.json/);
  await fs.writeFile(path.join(cwd, 'package.json'), '{"type":"commonjs"}\n');
  const second = await seedProjectScaffold({ cwd, project: 'proj', git: async () => ({ stdout: '', stderr: '' }) });
  assert.equal(second.wrotePackage, false);
  assert.equal(JSON.parse(await fs.readFile(path.join(cwd, 'package.json'), 'utf8')).type, 'commonjs');
  // dangling symlink must not be written through
  const other = path.join(folder, 'outside-pkg.json');
  await fs.rm(path.join(cwd, 'package.json'));
  // r7 P1: Windows without Developer Mode or admin cannot create file symlinks (EPERM); skip only this case, with the reason
  try { await fs.symlink(other, path.join(cwd, 'package.json')); }
  catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOSYS') { t.skip(`this platform cannot create a file symlink (${error.code}); the symlink refusal was not exercised here`); return; }
    throw error;
  }
  await assert.rejects(seedProjectScaffold({ cwd, project: 'proj', git: async () => ({ stdout: '', stderr: '' }) }), { code: 'scaffold_failed' });
  await assert.rejects(fs.access(other), { code: 'ENOENT' });
});

test('permissionFlagSupport and permissionTestArgs document Node >=25 requirements', () => {
  const support = permissionFlagSupport('22.23.5');
  assert.equal(support.ready, false);
  assert.equal(support.allowNet, false);
  assert.equal(support.enginesRequired, '>=25.0.0');
  assert.equal(permissionFlagSupport('25.0.0').ready, true);
  assert.deepEqual(permissionTestArgs('/proj').slice(0, 5), ['--permission', '--allow-fs-read=/proj', '--allow-fs-write=/proj', '--test-isolation=none', '--test']);   // r6 H-1: no --allow-net
});

test('defaultNpm reports permissionUnsupported on Node <25 instead of a cryptic bad-option crash', { skip: permissionReady && 'this Node already supports the permission model' }, async t => {
  const { folder } = await scratch(t);
  const cwd = path.join(folder, 'p'); await fs.mkdir(cwd);
  await fs.writeFile(path.join(cwd, 'package.json'), scaffoldPackageJson('p'));
  const ran = await defaultNpm('test', cwd, { timeoutMs: 5_000 });
  assert.equal(ran.ok, false);
  assert.equal(ran.permissionUnsupported, true);
  assert.match(ran.stderr, /permission-model tests/);
});

test('defaultBuildModel / moduleNote stay explicit for pool runs', () => {
  assert.equal(defaultBuildModel('pool', { APP_BUILDER_MODEL: 'qwen3:14b' }), 'qwen3:14b');
  assert.match(moduleNote('module'), /never require\(\)/);
  assert.match(moduleNote(null), /does not exist yet/);
});

test('glossary pins app.propose for build-an-app language', () => {
  assert.equal(matchGlossary('please build an app for inventory')[0].id, 'app-builder');
  assert.ok(glossaryPins('build me an app with milestones').includes('app.propose'));
  assert.match(glossaryBlock('use the app builder'), /app\.propose/);
});

test('milestone prompts include WRITE_PROTOCOL + scaffold hint; seed runs before the model', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const PLAN = { name: 'rel', milestones: [
    { title: 'Scaffold', kind: 'scaffold', goal: 'package.json and src/app.js', paths: ['package.json', 'src/app.js'] },
    { title: 'Tests', kind: 'tests', goal: 'node:test', paths: ['test/app.test.js'] },
  ] };
  const goals = [];
  const pool = fakePool(body => {
    if (/You plan software builds/.test(body.messages[0].content)) {
      assert.match(body.messages[0].content, /createApp\(\)/);
      return reply(JSON.stringify(PLAN));
    }
    const goal = goalOf(body), k = toolMessages(body).length;
    if (k === 0) goals.push(goal);
    if (/THIS MILESTONE \(1 of 2/.test(goal)) {
      return k === 0
        ? reply('', [call('workspace.write', { path: 'rel/src/app.js', content: "import http from 'node:http';\nexport function createApp(){return http.createServer((q,r)=>r.end('ok'));}\n" })])
        : reply('Done.');
    }
    return k === 0
      ? reply('', [call('workspace.write', { path: 'rel/test/app.test.js', content: "import test from 'node:test';\ntest('a', () => {});\n" })])
      : reply('Done.');
  });
  const { folder, workspace, onCleanup } = await scratch(t);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: pool.provider });
  onCleanup(async () => { await agent.close({ timeoutMs: 2000 }); db.close(); });
  const builder = createAppBuilder({ db, agent, pollMs: 10, checkSyntax: async () => ({ ok: true }), npm: async () => ({ ok: true, exitCode: 0, stdout: '# pass 1', stderr: '' }) });
  onCleanup(() => builder.close());
  const build = await builder.create({ spec: 'A tiny reliability fixture app with one health route and tests.', project: 'rel' });
  assert.match(build.approval.lines.join('\n'), /seed it with "type":"module"/);
  builder.approve(build.id, { approved: true });
  const finished = await until(() => { const b = builder.get(build.id); return !['awaiting_approval', 'running', 'planning', 'waiting_for_run_approval'].includes(b.status) && b; }, 30000);
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result));
  assert.equal(finished.result.scaffold?.wrotePackage, true);
  assert.equal(JSON.parse(await fs.readFile(path.join(workspace, 'rel/package.json'), 'utf8')).type, 'module');
  assert.ok(goals[0].includes(WRITE_PROTOCOL));
  assert.ok(goals[0].includes(SCAFFOLD_HINT));
  assert.match(goals[0], /package\.json has "type":"module"/); // seed happened before milestone 1
});

test('CI offline: golden hello-api own tests + hidden acceptance grade without a model', { skip: !permissionReady && `Node ${process.versions.node} cannot run permission-model acceptance (need >=25)` }, async t => {
  const project = path.join(FIXTURE, 'golden/hello-api');
  const own = await defaultNpm('test', project, { timeoutMs: 60_000 });
  assert.equal(own.ok, true, `${own.stdout}\n${own.stderr}`.slice(-2000));
  const counts = testCounts(`${own.stdout}\n${own.stderr}`);
  assert.ok((counts.pass ?? 0) >= 1);

  // Mirror scripts/app-bench.mjs acceptance() without importing its main side effects: runConstrained path.
  const { runConstrained } = await import('../server/agent/app-builder.js');
  const accept = path.join(FIXTURE, 'acceptance/hello-api.test.mjs');
  const slash = p => p.replace(/\\/g, '/');
  const ran = await runConstrained(
    ['--permission', `--allow-fs-read=${slash(project)}`, `--allow-fs-read=${slash(path.join(FIXTURE, 'acceptance'))}`, `--allow-fs-write=${slash(project)}`, '--test-timeout=20000', slash(accept)],
    project,
    { timeoutMs: 60_000, env: { APP_DIR: project } },
  );
  const out = `${ran.stdout}\n${ran.stderr}`;
  assert.equal(ran.ok, true, out.slice(-2000));
  const aCounts = testCounts(out);
  assert.ok((aCounts.pass ?? 0) >= 1);
  assert.equal(aCounts.fail ?? 0, 0);
});

test('fixture specs + acceptance files are present for the offline check path', async () => {
  const spec = JSON.parse(await fs.readFile(path.join(FIXTURE, 'specs/hello-api.json'), 'utf8'));
  assert.equal(spec.name, 'hello-api');
  assert.ok(spec.spec.length >= 20);
  await fs.access(path.join(FIXTURE, 'acceptance/hello-api.test.mjs'));
  await fs.access(path.join(FIXTURE, 'golden/hello-api/src/app.js'));
});
