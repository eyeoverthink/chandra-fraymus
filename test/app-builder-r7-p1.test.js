// Gauntlet r7 app fix P1 (2026-12-08). Both r7 bench builds ended on a src/app.js that did not parse (one still reported
// 4/4 milestones completed), fix-round prompts of 10–15k characters ran out of context 9 times, and failed find/replace
// edits were repeated. Here: a file left unparseable is put back before the commit and the error goes to the next
// attempt; retry / fix / rewrite prompts stay under a cap; a failed find/replace becomes a whole-file rewrite; a test run
// with 0 passing is not a pass; and CI runs every app-builder test file.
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
import { createAppBuilder, defaultCheckSyntax, checkFileSyntax, _setTsParser, restoreSources, snapshotSources, failedReplaces, nodeTestCounts, projectParseFailures } from '../server/agent/app-builder.js';
import { retryGoal, rewritePrompt, extractFileContent, firstFailure, fixPromptCap, FIX_PROMPT_CHARS, REWRITE_SYSTEM } from '../server/agent/app-starter.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await delay(5); }
  assert.fail('Timed out waiting for test state');
}
async function scratch(t) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-r7p1-')));
  const workspace = path.join(folder, 'workspace'); await fs.mkdir(workspace);
  const cleanups = [];
  t.after(async () => { for (const fn of cleanups.reverse()) await fn(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }); });
  return { folder, workspace, onCleanup: fn => cleanups.push(fn) };
}
const reply = (content = '', toolCalls = []) => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, prompt_eval_count: 100, eval_count: 20 });
const call = (name, args) => ({ function: { name, arguments: args } });
function fakePool(handler, { ctx = 16384 } = {}) {
  const bodies = [];
  const runOnPool = async (options, attempt) => attempt({ url: 'http://pool.test', model: 'qwen3:14b', think: false, timeoutMs: options.timeoutMs, name: 'home', ctx });
  const fetchImpl = async (url, init) => { const body = JSON.parse(init.body); bodies.push(body); return Response.json(await handler(body, bodies.length)); };
  return { provider: createPoolProvider({ runOnPool, promptContext: async () => ({ ctx, hosts: ['home'] }), fetchImpl }), bodies };
}
const toolMessages = body => body.messages.filter(m => m.role === 'tool');
const goalOf = body => body.messages.findLast(m => m.role === 'user' && /THIS MILESTONE/.test(m.content))?.content ?? '';
const isRewrite = body => body.messages[0]?.role === 'system' && body.messages[0].content === REWRITE_SYSTEM;
const isPlan = body => /You plan software builds/.test(body.messages[0]?.content ?? '');
const gitAvailable = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
async function runBuild(t, pool, { builderOptions = {}, spec = 'A tiny HTTP API with one test, Node built-ins only. Export createApp() from src/app.js.', project = 'p1', fixRounds } = {}) {
  const { folder, workspace, onCleanup } = await scratch(t);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: pool.provider });
  onCleanup(async () => { await agent.close({ timeoutMs: 2000 }); db.close(); });
  const builder = createAppBuilder({ db, agent, pollMs: 10, checkSyntax: async () => ({ ok: true }), npm: async () => ({ ok: true, exitCode: 0, stdout: '# pass 1', stderr: '' }), ...builderOptions });
  onCleanup(() => builder.close());
  const build = await builder.create({ spec, project, provider: 'pool', ...(fixRounds !== undefined ? { fixRounds } : {}) });
  builder.approve(build.id, { approved: true });
  const finished = await until(() => { const b = builder.get(build.id); return !['awaiting_approval', 'running', 'planning', 'waiting_for_run_approval'].includes(b.status) && b; }, 60000);
  return { workspace, build, finished, agent };
}
const PLAN = { name: 'p1', milestones: [
  { title: 'Ids', kind: 'feature', goal: 'Add GET /ping to src/app.js', paths: ['package.json', 'src/app.js'] },
  { title: 'Tests', kind: 'tests', goal: 'test GET /ping', paths: ['test/app.test.js'] }] };
const GOOD_APP = "import http from 'node:http';\nexport function createApp() {\n  return http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ pong: req.url === '/ping' })); });\n}\n";
const BROKEN_APP = "let id = 1;\nlet id = 2;\nexport function createApp() { return null; }\n";

// ── 1. never end on a file that does not parse ─────────────────────────────────────────────────────────────────
test('checkFileSyntax: node --check for JS, JSON.parse for JSON, a TS/JSX parser only from Chandra\'s own install (else skipped with a note)', async t => {
  const { folder } = await scratch(t);
  const write = async (name, text) => { const file = path.join(folder, name); await fs.writeFile(file, text); return file; };
  assert.equal((await checkFileSyntax(await write('ok.js', 'export const a = 1;\n'), 'ok.js')).ok, true);
  const dup = await checkFileSyntax(await write('dup.js', BROKEN_APP), 'dup.js');
  assert.equal(dup.ok, false); assert.match(dup.error, /Identifier 'id' has already been declared/);
  const json = await checkFileSyntax(await write('bad.json', '{"a":1,}'), 'bad.json');
  assert.equal(json.ok, false); assert.match(json.error, /not valid JSON/);
  t.after(() => _setTsParser(undefined));
  _setTsParser(null);
  const skipped = await checkFileSyntax(await write('a.ts', 'const x: number = ;'), 'a.ts');
  assert.equal(skipped.ok, true); assert.match(skipped.skipped, /no TypeScript\/JSX parser/);
  _setTsParser({ name: 'fake', check: async source => { if (/= ;/.test(source)) throw new Error('Expression expected'); } });
  const ts = await checkFileSyntax(path.join(folder, 'a.ts'), 'a.ts');
  assert.equal(ts.ok, false); assert.match(ts.error, /Expression expected/);
});

test('restoreSources puts a file back to its earlier bytes, removes one the attempt created, and never writes through a link', async t => {
  const { folder } = await scratch(t);
  await fs.mkdir(path.join(folder, 'src'));
  await fs.writeFile(path.join(folder, 'src/app.js'), GOOD_APP);
  const before = await snapshotSources(folder);
  await fs.writeFile(path.join(folder, 'src/app.js'), BROKEN_APP);
  await fs.writeFile(path.join(folder, 'src/new.js'), 'let = ;\n');
  const done = await restoreSources(folder, ['src/app.js', 'src/new.js'], before);
  assert.deepEqual(done.map(d => [d.file, d.action]), [['src/app.js', 'restored'], ['src/new.js', 'removed']]);
  assert.equal(await fs.readFile(path.join(folder, 'src/app.js'), 'utf8'), GOOD_APP);
  await assert.rejects(fs.access(path.join(folder, 'src/new.js')));
  assert.deepEqual((await projectParseFailures(folder)).failures, []);
});

test('a broken edit is put back before the commit, the milestone is not completed, and the next attempt sees the parse error', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const rewrites = [];
  const pool = fakePool(async body => {
    if (isPlan(body)) return reply(JSON.stringify(PLAN));
    if (isRewrite(body)) { rewrites.push(body.messages[1].content); return reply(`\`\`\`js\n${BROKEN_APP}\`\`\``); }   // the retry breaks it again
    const goal = goalOf(body), k = toolMessages(body).length;
    if (k > 0) return reply('Done.');
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return reply('', [call('workspace.write', { path: 'p1/src/app.js', content: BROKEN_APP, overwrite: true })]);
    return reply('Nothing to change.');
  });
  const { finished, workspace } = await runBuild(t, pool, { builderOptions: { checkSyntax: defaultCheckSyntax } });
  const m1 = finished.result.milestones.filter(m => m.index === 0);
  assert.deepEqual(m1.map(m => [m.attempt, m.status]), [[1, 'failed'], [2, 'failed']], JSON.stringify(m1.map(m => m.verification.problems)));
  assert.deepEqual(m1[0].restored.map(r => [r.file, r.action]), [['src/app.js', 'restored']]);
  assert.match(m1[0].restored[0].error, /Identifier 'id' has already been declared/);
  assert.equal(m1[1].mode, 'rewrite', 'the retry of a small unparseable file is a whole-file rewrite');
  assert.equal(rewrites.length, 1);
  assert.match(rewrites[0], /Identifier 'id' has already been declared/, 'the next attempt sees the parse error');
  assert.match(rewrites[0], /CURRENT CONTENT OF p1\/src\/app\.js:\n[\s\S]*export function createApp\(\)/, 'and the restored (starter) file');
  assert.notEqual(finished.status, 'completed');
  assert.equal(finished.result.finalParse.ok, true, JSON.stringify(finished.result.finalParse));
  const app = await fs.readFile(path.join(workspace, 'p1/src/app.js'), 'utf8');
  assert.doesNotMatch(app, /let id = 2/);
  assert.equal((await checkFileSyntax(path.join(workspace, 'p1/src/app.js'), 'src/app.js')).ok, true);
  const history = execFileSync('git', ['log', '-p', '--format=%s'], { cwd: path.join(workspace, 'p1') }).toString();
  assert.doesNotMatch(history, /let id = 2/, 'no commit ever held the unparseable file');
});

test('when the rewrite parses, the milestone completes on its retry and the build completes', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const pool = fakePool(async body => {
    if (isPlan(body)) return reply(JSON.stringify(PLAN));
    if (isRewrite(body)) return reply(`<think>fix the duplicate</think>Here it is:\n\`\`\`js\n${GOOD_APP}\`\`\`\n`);
    const goal = goalOf(body), k = toolMessages(body).length;
    if (k > 0) return reply('Done.');
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return reply('', [call('workspace.write', { path: 'p1/src/app.js', content: BROKEN_APP, overwrite: true })]);
    return reply('', [call('workspace.replace', { path: 'p1/test/app.test.js', find: "test('an unknown route", replace: "test('ping', () => {});\n\ntest('an unknown route" })]);
  });
  const { finished, workspace } = await runBuild(t, pool, { builderOptions: { checkSyntax: defaultCheckSyntax } });
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result.milestones.map(m => [m.index, m.attempt, m.status, m.verification.problems])));
  assert.deepEqual(finished.result.milestones.map(m => [m.index, m.attempt, m.status]), [[0, 1, 'failed'], [0, 2, 'completed'], [1, 1, 'completed']]);
  assert.equal(await fs.readFile(path.join(workspace, 'p1/src/app.js'), 'utf8'), GOOD_APP);
});

test('a test run that exits 0 with no passing test is not a pass: the build is not "completed"', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const npmCalls = [];
  const pool = fakePool(async body => {
    if (isPlan(body)) return reply(JSON.stringify(PLAN));
    if (toolMessages(body).length > 0) return reply('Done.');
    const goal = goalOf(body);
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return reply('', [call('workspace.write', { path: 'p1/src/app.js', content: GOOD_APP, overwrite: true })]);
    if (/THIS MILESTONE \(2 of 2/.test(goal) && !/fixing/.test(goal)) return reply('', [call('workspace.write', { path: 'p1/test/app.test.js', content: "import test from 'node:test';\n", overwrite: true })]);
    return reply('Nothing to change.');
  });
  const { finished } = await runBuild(t, pool, { builderOptions: { npm: async kind => { npmCalls.push(kind); return { ok: true, exitCode: 0, stdout: 'ℹ tests 0\nℹ pass 0\nℹ fail 0\n', stderr: '' }; } } });
  assert.equal(finished.status, 'completed_tests_failing');
  assert.equal(finished.result.tests.ok, false); assert.equal(finished.result.tests.reason, 'no_tests_passed');
  assert.deepEqual(finished.result.testRuns.map(r => [r.ok, r.pass, r.reason]), [[false, 0, 'no_tests_passed'], [false, 0, 'no_tests_passed']]);
  assert.deepEqual(nodeTestCounts('# tests 3\n# pass 2\n# fail 1'), { tests: 3, pass: 2, fail: 1 });
});

// ── 2. stop context overflow ───────────────────────────────────────────────────────────────────────────────────
const LONG_OUTPUT = `${'noise line from an earlier passing test\n'.repeat(400)}✖ transfers reject an overdraft (12.5ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  201 !== 422

      at TestContext.<anonymous> (file:///W:/ws/p1/test/app.test.js:41:10)
      at Test.runInAsyncScope (node:internal/test_runner/test:897:14)
      at Test.run (node:internal/test_runner/test:1447:25)
      at Test.processPendingSubtests (node:internal/test_runner/test:1019:18)
      at Test.postRun (node:internal/test_runner/test:1587:19)
✔ a later test (1ms)
${'more noise\n'.repeat(800)}ℹ tests 9\nℹ pass 8\nℹ fail 1\n`;

test('firstFailure keeps the first ✖, its error and at most three stack lines', () => {
  const first = firstFailure(LONG_OUTPUT);
  assert.match(first, /^✖ transfers reject an overdraft/);
  assert.match(first, /201 !== 422/);
  assert.equal(first.match(/^\s*at /gm).length, 3);
  assert.doesNotMatch(first, /noise|a later test/);
  assert.match(firstFailure('Error: boom\n    at x (a.js:1:1)'), /^Error: boom/);
});

test('retryGoal stays under the cap with a huge spec, test log and files; shows the failing region; small files are rewritten whole', () => {
  const plan = { milestones: [{ index: 0, kind: 'feature', title: 'Transfers', goal: 'POST /transfers with idempotency', paths: ['src/app.js', 'test/'] }, { index: 1, kind: 'tests', title: 'T', goal: 'g', paths: ['test/'] }] };
  const request = { project: 'p1', spec: 'S'.repeat(19_000) };
  const bigApp = Array.from({ length: 400 }, (_, i) => i === 199 ? '  if (from.balance < amount) return sendJson(res, 201, {}); // LINE200' : `  const line${i + 1} = ${i + 1};`).join('\n');
  const goal = retryGoal({ request, plan, milestone: plan.milestones[0], problems: ['src/app.js:200 returns 201 for an overdraft', 'x'.repeat(5000)], testOutput: `${LONG_OUTPUT}\n at handler (file:///W:/ws/p1/src/app.js:200:5)`, files: [{ path: 'src/app.js', content: bigApp }, { path: 'test/app.test.js', content: "import test from 'node:test';\ntest('x', () => {});\n" }], moduleLine: 'MODULE SYSTEM: ESM', notes: 'R'.repeat(3000), avoidReplace: ['src/app.js'] });
  assert.ok(goal.length <= FIX_PROMPT_CHARS, `goal is ${goal.length} characters`);
  assert.match(goal, /THIS MILESTONE \(1 of 2, feature\): Transfers/);
  assert.match(goal, /FIRST FAILING TEST[\s\S]*201 !== 422/);
  assert.doesNotMatch(goal, /noise line/, 'not the whole test log');
  assert.match(goal, /LINE200/, 'the excerpt is around the failing line');
  assert.match(goal, /ONLY lines \d+-\d+ of 400/);
  assert.match(goal, /--- p1\/test\/app\.test\.js \(current content, complete\)/);
  assert.match(goal, /rewrite p1\/test\/app\.test\.js WHOLE with ONE workspace\.write/);
  assert.match(goal, /workspace\.replace on p1\/src\/app\.js already failed: do NOT repeat it/);
  assert.ok(retryGoal({ request, plan, milestone: plan.milestones[0], testOutput: LONG_OUTPUT, files: [{ path: 'src/app.js', content: bigApp }], maxChars: 3000 }).length <= 3000);
});

test('fixPromptCap: option, else APP_BUILDER_FIX_PROMPT_CHARS, else 6000, never above ~40% of the model context', () => {
  assert.equal(fixPromptCap({ env: {} }), 6000);
  assert.equal(fixPromptCap({ env: { APP_BUILDER_FIX_PROMPT_CHARS: '9000' } }), 9000);
  assert.equal(fixPromptCap({ configured: 5000, env: { APP_BUILDER_FIX_PROMPT_CHARS: '9000' } }), 5000);
  assert.equal(fixPromptCap({ ctx: 16384, env: {} }), 6000);
  assert.equal(fixPromptCap({ ctx: 4096, env: {} }), 4096);
  assert.equal(fixPromptCap({ ctx: 512, env: {} }), 1500, 'floor');
  // a known large window grows an unconfigured cap (whole files fit); a configured cap is kept
  assert.equal(fixPromptCap({ ctx: 32768, env: {} }), 14000);
  assert.equal(fixPromptCap({ ctx: 24576, env: {} }), 12288);
  assert.equal(fixPromptCap({ ctx: 32768, configured: 6000, env: {} }), 6000);
  assert.equal(fixPromptCap({ ctx: 32768, env: { APP_BUILDER_FIX_PROMPT_CHARS: '8000' } }), 8000);
});

test('rewritePrompt fits the cap or returns null; extractFileContent takes the fenced file', () => {
  const plan = { milestones: [{ index: 0, kind: 'feature', title: 'A', goal: 'g', paths: ['src/app.js'] }] };
  const request = { project: 'p1', spec: 'S'.repeat(19_000) };
  const ok = rewritePrompt({ request, plan, milestone: plan.milestones[0], file: 'src/app.js', content: GOOD_APP, reasons: ['src/app.js does not parse: x'], testOutput: LONG_OUTPUT });
  assert.ok(ok.chars <= FIX_PROMPT_CHARS && ok.messages.reduce((n, m) => n + m.content.length, 0) <= FIX_PROMPT_CHARS);
  assert.equal(rewritePrompt({ request, plan, milestone: plan.milestones[0], file: 'src/app.js', content: 'z'.repeat(7000) }), null);
  assert.equal(extractFileContent('<think>hmm ```js\nnope\n```</think>ok\n```js\nconst a = 1;\n```\n'), 'const a = 1;\n');
  assert.equal(extractFileContent('```\n```'), '');
});

test('fix-round, retry and rewrite prompts never exceed the cap, which follows the pool context; the big test log is not sent', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const bigApp = `${GOOD_APP}${Array.from({ length: 200 }, (_, i) => `export const v${i} = ${i};`).join('\n')}\n`;
  const pool = fakePool(async body => {
    if (isPlan(body)) return reply(JSON.stringify(PLAN));
    if (isRewrite(body)) return reply(`\`\`\`js\n${GOOD_APP}\`\`\``);
    const goal = goalOf(body), k = toolMessages(body).length;
    if (k > 0) return reply('Done.');
    if (/You are fixing/.test(goal) && /Make npm test pass/.test(goal)) return reply('', [call('workspace.write', { path: 'p1/test/app.test.js', content: "import test from 'node:test';\ntest('ok', () => {});\n", overwrite: true })]);
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return reply('', [call('workspace.write', { path: 'p1/src/app.js', content: bigApp, overwrite: true })]);
    return reply('', [call('workspace.replace', { path: 'p1/test/app.test.js', find: "test('an unknown route", replace: "test('ping', () => {});\n\ntest('an unknown route" })]);
  }, { ctx: 16384 });
  let round = 0;
  const { finished } = await runBuild(t, pool, { spec: `HTTP API. ${'Long spec detail. '.repeat(250)}`, builderOptions: { modelPool: { promptContext: async () => ({ ctx: 16384 }) }, npm: async () => (++round === 1 ? { ok: false, exitCode: 1, stdout: LONG_OUTPUT, stderr: '' } : { ok: true, exitCode: 0, stdout: '# pass 2', stderr: '' }) } });
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result.milestones.map(m => [m.index, m.attempt, m.status, m.verification.problems])));
  const cap = finished.result.prompts.cap;
  assert.equal(cap, 6000); assert.equal(finished.result.prompts.modelContext, 16384);
  const fixGoals = pool.bodies.filter(b => toolMessages(b).length === 0 && /You are fixing one milestone/.test(goalOf(b))).map(goalOf);
  assert.ok(fixGoals.length >= 1, 'a fix round ran');
  for (const goal of fixGoals) { assert.ok(goal.length <= cap, `fix goal ${goal.length} > ${cap}`); assert.doesNotMatch(goal, /noise line/); assert.match(goal, /201 !== 422/); }
  assert.ok(finished.result.prompts.sent.length >= 1 && finished.result.prompts.sent.every(s => s.chars <= cap), JSON.stringify(finished.result.prompts));
  // a smaller model context lowers the cap
  const small = fakePool(async body => isPlan(body) ? reply(JSON.stringify(PLAN)) : toolMessages(body).length ? reply('Done.') : reply('', [call('workspace.write', { path: 'p1/src/app.js', content: GOOD_APP, overwrite: true })]), { ctx: 4096 });
  const second = await runBuild(t, small, { builderOptions: { modelPool: { promptContext: async () => ({ ctx: 4096 }) } } });
  assert.equal(second.finished.result.prompts.cap, 4096);
});

test('a find/replace whose text is not found is followed by a whole-file rewrite of that file, not the same edit again', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const BAD_FIND = 'THIS TEXT IS NOT IN THE FILE';
  let replaceCalls = 0;
  const rewrites = [];
  const pool = fakePool(async body => {
    if (isPlan(body)) return reply(JSON.stringify(PLAN));
    if (isRewrite(body)) { rewrites.push(body.messages[1].content); return reply(`\`\`\`js\n${GOOD_APP}\`\`\``); }
    const goal = goalOf(body), k = toolMessages(body).length;
    if (k > 0) return reply('Done.');
    if (/THIS MILESTONE \(1 of 2/.test(goal)) { replaceCalls++; return reply('', [call('workspace.replace', { path: 'p1/src/app.js', find: BAD_FIND, replace: 'x' })]); }
    return reply('', [call('workspace.replace', { path: 'p1/test/app.test.js', find: "test('an unknown route", replace: "test('ping', () => {});\n\ntest('an unknown route" })]);
  });
  const { finished, workspace } = await runBuild(t, pool);
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result.milestones.map(m => [m.index, m.attempt, m.status, m.verification.problems])));
  const m1 = finished.result.milestones.filter(m => m.index === 0);
  assert.deepEqual(m1.map(m => [m.attempt, m.status, m.mode ?? 'tools']), [[1, 'failed', 'tools'], [2, 'completed', 'rewrite']]);
  assert.deepEqual(m1[0].replaceFailures, ['src/app.js']);
  assert.equal(replaceCalls, 1, 'the failing find/replace was not repeated');
  assert.equal(rewrites.length, 1); assert.match(rewrites[0], /^FILE TO REWRITE: p1\/src\/app\.js/);
  assert.match(rewrites[0], /replace_not_found/);
  assert.equal(await fs.readFile(path.join(workspace, 'p1/src/app.js'), 'utf8'), GOOD_APP);
  assert.deepEqual(failedReplaces([
    { type: 'tool_result', data: { name: 'workspace.replace', path: 'p1/a.js', result: { ok: false, code: 'replace_not_found' } } },
    { type: 'tool_result', data: { name: 'workspace.replace', path: 'p1/b.js', result: { ok: false, code: 'replace_not_found' } } },
    { type: 'tool_result', data: { name: 'workspace.write', path: 'p1/b.js', result: { ok: true } } }], 'p1'), ['a.js'], 'a later successful write clears it');
});

// ── 3. CI runs every app-builder test file ─────────────────────────────────────────────────────────────────────
test('the security workflow runs every app-builder test file on Node 26', async () => {
  const yml = await fs.readFile(path.join(REPO, '.github/workflows/security.yml'), 'utf8');
  assert.match(yml, /node-version: '26\.x'/);
  for (const file of ['test/app-builder-r6.test.js', 'test/app-builder-r7-p1.test.js', 'test/agent-app-build*.test.js']) assert.ok(yml.includes(file), `${file} is not in security.yml`);
  const files = (await fs.readdir(path.join(REPO, 'test'))).filter(f => /^(?:agent-app-build|app-builder).*\.test\.js$/.test(f));
  assert.ok(files.length >= 6, files.join(', '));
});
