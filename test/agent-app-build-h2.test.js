// Gauntlet r3 (2026-12-07), app builder H2: the real qwen3:14b build failed because a refused write gave the model nothing to
// go on, a milestone whose writes all failed still reported "completed", and the tests imported afterAll/expect from
// node:test. Also r3 security V2: workspace.read could read the repo's data/ folder (signing seed, tokens).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createWorkspacePolicy, planReplace, allowedRelative } from '../server/agent/workspace.js';
import { createAgentService } from '../server/agent/service.js';
import { createPoolProvider } from '../server/agent/pool-provider.js';
import { createAppBuilder, verifyMilestone, snapshotProject, defaultCheckSyntax, NODE_TEST_REMINDER } from '../server/agent/app-builder.js';
import { hash } from '../server/agent/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await delay(5); }
  assert.fail('Timed out waiting for test state');
}
async function scratch(t) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-h2-')));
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
async function service(t, pool) {
  const { folder, workspace, onCleanup } = await scratch(t);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: pool.provider });
  onCleanup(async () => { await agent.close({ timeoutMs: 2000 }); db.close(); });
  return { folder, workspace, db, agent, onCleanup };
}
const gitAvailable = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

// ── 1. a refused write returns the file's content and hash; overwrite needs no hash ───────────────────────────────
test('createOnly on an existing file and a wrong expectedHash both return the current content and hash', async t => {
  const { workspace } = await scratch(t), policy = createWorkspacePolicy(workspace);
  await policy.write({ path: 'app.js', content: 'export const a = 1;\n', createOnly: true });
  const created = await policy.previewWrite({ path: 'app.js', content: 'x', createOnly: true }).catch(error => error);
  assert.equal(created.code, 'write_conflict');
  assert.equal(created.details.currentHash, hash('export const a = 1;\n'));
  assert.equal(created.details.currentContent, 'export const a = 1;\n');
  assert.match(created.details.next, /overwrite:true/); assert.match(created.details.next, /workspace\.replace/);
  const guessed = await policy.previewWrite({ path: 'app.js', content: 'x', expectedHash: 'a'.repeat(64) }).catch(error => error);
  assert.equal(guessed.code, 'write_conflict'); assert.equal(guessed.details.currentHash, hash('export const a = 1;\n'));
  const none = await policy.previewWrite({ path: 'app.js', content: 'x' }).catch(error => error);
  assert.equal(none.code, 'write_precondition'); assert.equal(none.details.currentContent, 'export const a = 1;\n');
  await assert.rejects(policy.previewWrite({ path: 'app.js', content: 'x', overwrite: true, createOnly: true }), { code: 'write_precondition' });
  // long files are cut in the middle, with both ends kept
  await policy.write({ path: 'big.js', content: `${'// head\n'.repeat(400)}${'// tail\n'.repeat(400)}`, createOnly: true });
  const big = await policy.previewWrite({ path: 'big.js', content: 'x', createOnly: true }).catch(error => error);
  assert.equal(big.details.contentTruncated, true); assert.ok(big.details.currentContent.length < 5200);
  assert.match(big.details.currentContent, /^\/\/ head/); assert.match(big.details.currentContent, /\/\/ tail\n$/); assert.match(big.details.currentContent, /characters omitted/);
});

test('overwrite:true replaces an existing file without a hash, or creates a missing one', async t => {
  const { workspace } = await scratch(t), policy = createWorkspacePolicy(workspace);
  await policy.write({ path: 'a.txt', content: 'one\ntwo\n', createOnly: true });
  const preview = await policy.previewWrite({ path: 'a.txt', content: 'three\n', overwrite: true });
  assert.match(preview.summary, /^Overwrite a\.txt \(3 lines → 2 lines, 6 bytes\)$/); assert.equal(preview.previousHash, hash('one\ntwo\n'));
  await policy.write({ path: 'a.txt', content: 'three\n', overwrite: true });
  assert.equal(await fs.readFile(path.join(workspace, 'a.txt'), 'utf8'), 'three\n');
  assert.match((await policy.previewWrite({ path: 'new/b.txt', content: 'b', overwrite: true, createParents: true })).summary, /^Create new file new\/b\.txt/);
  await policy.write({ path: 'new/b.txt', content: 'b', overwrite: true, createParents: true });
  assert.equal(await fs.readFile(path.join(workspace, 'new/b.txt'), 'utf8'), 'b');
});

// ── 2. find/replace ───────────────────────────────────────────────────────────────────────────────────────────────
test('find/replace: exact unique match; a miss lists the nearest lines; a repeat lists where; CRLF files still match', () => {
  const text = "import http from 'node:http';\nexport function createApp() {\n  return http.createServer((req, res) => {\n    res.end('ok');\n  });\n}\n";
  const file = { path: 'src/app.js', text, sha256: hash(text) };
  const done = planReplace(file, { find: "    res.end('ok');", replace: "    res.end('hello');" });
  assert.match(done.content, /res\.end\('hello'\)/); assert.equal(done.preview.line, 4); assert.equal(done.preview.expectedHash, file.sha256);
  assert.match(done.preview.summary, /Change src\/app\.js at line 4/);
  const missed = (() => { try { planReplace(file, { find: 'res.end("ok")', replace: 'x' }); } catch (error) { return error; } })();
  assert.equal(missed.code, 'replace_not_found'); assert.equal(missed.details.nearMatches[0].line, 4);
  assert.match(missed.details.nearMatches[0].text, /res\.end\('ok'\)/); assert.match(missed.details.next, /exactly/);
  const twice = { path: 'x.js', text: 'a();\nb();\na();\n', sha256: hash('a();\nb();\na();\n') };
  assert.throws(() => planReplace(twice, { find: 'a();', replace: 'c();' }), error => error.code === 'replace_ambiguous' && /lines 1, 3/.test(error.message));
  const crlf = 'one\r\ntwo\r\nthree\r\n';
  assert.equal(planReplace({ path: 'c.txt', text: crlf, sha256: hash(crlf) }, { find: 'one\ntwo', replace: 'uno\ndos' }).content, 'uno\r\ndos\r\nthree\r\n');
  assert.throws(() => planReplace(file, { find: 'abc', replace: 'abc' }), { code: 'edit_no_change' });
});

test('agent run: a refused write shows the model the file; workspace.replace then changes it under the plan', async t => {
  const pool = fakePool(body => {
    const tools = toolMessages(body);
    if (tools.length === 0) return reply('', [call('workspace.plan', { summary: 'edit app', entries: [{ path: 'app/', ops: ['write'] }] })]);
    if (tools.length === 1) return reply('', [call('workspace.write', { path: 'app/app.js', content: 'new', createOnly: true })]);
    if (tools.length === 2) {
      const refused = JSON.parse(tools[1].content.slice(tools[1].content.indexOf('\n') + 1));
      assert.equal(refused.code, 'write_conflict'); assert.equal(refused.current.currentContent, 'const port = 3000;\n');
      return reply('', [call('workspace.replace', { path: 'app/app.js', find: 'port = 3000', replace: 'port = 8080' })]);
    }
    return reply('Changed the port.');
  });
  const f = await service(t, pool);
  await fs.mkdir(path.join(f.workspace, 'app')); await fs.writeFile(path.join(f.workspace, 'app/app.js'), 'const port = 3000;\n');
  const run = await f.agent.start({ requestId: 'h2-replace', goal: 'Change the app port to 8080 in app/app.js.', model: 'pool:default', provider: 'pool', budgetProfile: 'app' });
  const approval = await until(() => f.agent.get(run.id)?.approval);
  f.agent.approve(run.id, { approvalId: approval.approvalId, approved: true });
  const done = await until(() => { const r = f.agent.get(run.id); return ['completed', 'failed', 'cancelled'].includes(r.status) && r; });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(await fs.readFile(path.join(f.workspace, 'app/app.js'), 'utf8'), 'const port = 8080;\n');
  const results = f.agent.events(run.id).filter(e => e.type === 'tool_result');
  assert.ok(results.some(e => e.data.name === 'workspace.write' && e.data.path === 'app/app.js' && e.data.result.ok === false));
  assert.ok(results.some(e => e.data.name === 'workspace.replace' && e.data.result.ok === true && e.data.result.line === 1));
});

// ── 3. honest milestones ─────────────────────────────────────────────────────────────────────────────────────────
test('verifyMilestone fails a milestone whose declared file was never written, whose write failed unrecovered, or whose JS does not parse', async t => {
  const { workspace } = await scratch(t), cwd = path.join(workspace, 'p'); await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'src/app.js'), 'export const a = 1;\n');
  const before = await snapshotProject(cwd);
  await fs.writeFile(path.join(cwd, 'src/users.js'), 'export const users = [];\n');
  await fs.writeFile(path.join(cwd, 'src/broken.js'), 'const broken = ;\n');
  const after = await snapshotProject(cwd);
  const milestone = { paths: ['src/app.js', 'src/users.js', 'src/broken.js', 'src/audit.js'] };
  const events = [
    { type: 'tool_result', data: { name: 'workspace.write', path: 'p/src/app.js', result: { ok: false, code: 'write_conflict', error: 'createOnly target already exists' } } },
    { type: 'tool_result', data: { name: 'workspace.write', path: 'p/src/users.js', result: { ok: false, code: 'write_conflict' } } },
    { type: 'tool_result', data: { name: 'workspace.write', path: 'p/src/users.js', result: { path: 'p/src/users.js', sha256: 'x' } } }];
  const checked = await verifyMilestone({ cwd, project: 'p', milestone, before, after, events, checkSyntax: defaultCheckSyntax });
  assert.equal(checked.ok, false);
  assert.ok(checked.problems.some(p => /src\/audit\.js is in the plan .* does not exist/.test(p)));
  assert.ok(checked.problems.some(p => /p\/src\/app\.js: workspace\.write failed \(write_conflict/.test(p)));
  assert.ok(!checked.problems.some(p => /users\.js: workspace\.write failed/.test(p)), 'a later successful write recovers the path');
  assert.ok(checked.problems.some(p => /src\/broken\.js does not parse/.test(p)));
  assert.deepEqual(checked.unchanged, ['src/app.js']);
  const nothing = await verifyMilestone({ cwd, project: 'p', milestone: { paths: ['src/'] }, before: after, after, events: [], checkSyntax: async () => ({ ok: true }) });
  assert.deepEqual(nothing.problems, ['no file declared for this milestone was created or changed']);
});

const PLAN = { name: 'h2', milestones: [
  { title: 'Scaffold', kind: 'scaffold', goal: 'package.json and src/app.js', paths: ['package.json', 'src/app.js'] },
  { title: 'Tests', kind: 'tests', goal: 'node:test tests', paths: ['test/app.test.js'] }] };
function builderPool(milestoneHandler) {
  return fakePool((body, n) => {
    if (/You plan software builds/.test(body.messages[0].content)) return reply(JSON.stringify(PLAN));
    return milestoneHandler(body, goalOf(body), toolMessages(body).length);
  });
}
async function runBuild(t, pool, { npm, fixRounds } = {}) {
  const f = await service(t, pool);
  const npmCalls = [];
  const builder = createAppBuilder({ db: f.db, agent: f.agent, pollMs: 10, starter: false, createMissing: false, checkSyntax: async () => ({ ok: true }),
    npm: async (kind, cwd) => { npmCalls.push(kind); return npm ? npm(npmCalls.length) : { ok: true, exitCode: 0, stdout: '# pass 1', stderr: '' }; } });
  f.onCleanup(() => builder.close());
  const build = await builder.create({ spec: 'A tiny app with one test, Node built-ins only.', project: 'h2', ...(fixRounds !== undefined ? { fixRounds } : {}) });
  builder.approve(build.id, { approved: true });
  const finished = await until(() => { const b = builder.get(build.id); return !['awaiting_approval', 'running', 'planning', 'waiting_for_run_approval'].includes(b.status) && b; }, 30000);
  return { ...f, build, finished, npmCalls };
}
const pkg = call('workspace.write', { path: 'h2/package.json', content: '{"type":"module","scripts":{"test":"node --test"}}\n', overwrite: true, createParents: true });

test('a milestone that writes nothing it declared is failed, retried once with the problems in its prompt, and passes on the retry', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const pool = builderPool((body, goal, n) => {
    if (/THIS MILESTONE \(1 of 2/.test(goal)) {
      if (!/PREVIOUS ATTEMPT/.test(goal)) return n === 0 ? reply('', [pkg]) : reply('Done (but src/app.js was skipped).');
      assert.match(goal, /src\/app\.js is in the plan for this milestone but does not exist/);
      if (n === 0) return reply('', [call('workspace.write', { path: 'h2/src/app.js', content: 'export const a = 1;\n', createOnly: true, createParents: true })]);
      return reply('Wrote src/app.js.');
    }
    if (n === 0) return reply('', [call('workspace.write', { path: 'h2/test/app.test.js', content: "import test from 'node:test';\ntest('a', () => {});\n", createOnly: true, createParents: true })]);
    return reply('Wrote the test.');
  });
  const { finished } = await runBuild(t, pool);
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result.milestones.map(m => [m.status, m.verification])));
  assert.deepEqual(finished.result.milestones.map(m => [m.index, m.attempt, m.status]), [[0, 1, 'failed'], [0, 2, 'completed'], [1, 1, 'completed']]);
  assert.equal(finished.result.milestones[0].runStatus, 'completed');      // the run said completed; the check said no
  assert.match(finished.result.milestones[0].commit.files.join(), /package\.json/);
});

test('a milestone that fails twice is reported failed and the build is not "completed", but later milestones and tests still run', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const pool = builderPool((body, goal, n) => {
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return n === 0 ? reply('', [pkg]) : reply('Done.');
    if (n === 0) return reply('', [call('workspace.write', { path: 'h2/test/app.test.js', content: "import test from 'node:test';\ntest('a', () => {});\n", createOnly: true, createParents: true })]);
    return reply('Wrote the test.');
  });
  const { finished, npmCalls } = await runBuild(t, pool);
  assert.equal(finished.status, 'completed_with_failures');
  assert.deepEqual(finished.result.milestones.map(m => [m.index, m.attempt, m.status]), [[0, 1, 'failed'], [0, 2, 'failed'], [1, 1, 'completed']]);
  assert.match(finished.error, /Milestone 1 failed the check after a retry/);
  assert.deepEqual(npmCalls, ['test']);
});

// ── 4. node:test fit and the fix round ──────────────────────────────────────────────────────────────────────────
test('test-writing milestones get the node:test reminder; failing tests go back for one fix round, then pass', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const goals = [];
  const pool = builderPool((body, goal, n) => {
    if (n === 0) goals.push(goal);
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return n === 0 ? reply('', [pkg, call('workspace.write', { path: 'h2/src/app.js', content: 'export const a = 1;\n', createOnly: true, createParents: true })]) : reply('Done.');
    if (/THIS MILESTONE \(2 of 2/.test(goal)) return n === 0 ? reply('', [call('workspace.write', { path: 'h2/test/app.test.js', content: "import { test, afterAll } from 'node:test';\n", createOnly: true, createParents: true })]) : reply('Done.');
    if (/THIS MILESTONE \(3 of 2/.test(goal)) {
      assert.match(goal, /does not provide an export named 'afterAll'/);
      return n === 0 ? reply('', [call('workspace.replace', { path: 'h2/test/app.test.js', find: 'test, afterAll', replace: 'test, after' })]) : reply('Fixed the import.');
    }
    return reply('unexpected');
  });
  const { finished, npmCalls, workspace } = await runBuild(t, pool, { npm: round => round === 1
    ? { ok: false, exitCode: 1, stdout: '', stderr: "SyntaxError: The requested module 'node:test' does not provide an export named 'afterAll'" }
    : { ok: true, exitCode: 0, stdout: '# pass 1', stderr: '' } });
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result));
  assert.deepEqual(npmCalls, ['test', 'test']);
  assert.deepEqual(finished.result.testRuns.map(r => r.ok), [false, true]);
  assert.equal(finished.result.milestones.at(-1).kind, 'fix'); assert.equal(finished.result.milestones.at(-1).status, 'completed');
  assert.equal(await fs.readFile(path.join(workspace, 'h2/test/app.test.js'), 'utf8'), "import { test, after } from 'node:test';\n");
  const scaffold = goals.find(g => /THIS MILESTONE \(1 of 2/.test(g)), tests = goals.find(g => /THIS MILESTONE \(2 of 2/.test(g)), fix = goals.find(g => /THIS MILESTONE \(3 of 2/.test(g));
  assert.ok(!scaffold.includes(NODE_TEST_REMINDER)); assert.ok(tests.includes(NODE_TEST_REMINDER)); assert.ok(fix.includes(NODE_TEST_REMINDER));
  assert.match(NODE_TEST_REMINDER, /NO beforeAll, afterAll, expect\(\)/); assert.match(NODE_TEST_REMINDER, /node:assert\/strict/);
  assert.match(finished.approval.lines.join('\n'), /retried once/); assert.match(finished.approval.lines.join('\n'), /under Node's permission model/);
});

// ── 5. r3 security V2: Chandra data, keys and secrets are out of reach ──────────────────────────────────────────
test('the workspace refuses any Chandra checkout data/ folder (after realpath, junctions included), key folders, token files and 8.3 names', async t => {
  const { folder, workspace } = await scratch(t), policy = createWorkspacePolicy(workspace);
  const repo = path.join(workspace, 'chandra'); await fs.mkdir(path.join(repo, 'server'), { recursive: true }); await fs.mkdir(path.join(repo, 'data', 'receipts'), { recursive: true });
  await fs.writeFile(path.join(repo, 'server', 'config.js'), '// checkout marker\n'); await fs.writeFile(path.join(repo, 'data', 'receipts', 'signing.json'), '{"seed":"x"}');
  await fs.writeFile(path.join(repo, 'package.json'), '{}');
  assert.equal((await policy.read('chandra/package.json')).text, '{}');
  for (const denied of ['chandra/data/receipts/signing.json', 'chandra/data']) await assert.rejects(policy.read(denied), { code: 'path_denied' }, denied);
  await assert.rejects(policy.list('chandra/data'), { code: 'path_denied' });
  await assert.rejects(policy.write({ path: 'chandra/data/new.txt', content: 'x', createOnly: true }), { code: 'path_denied' });
  await assert.rejects(policy.mkdir('chandra/data/sub'), { code: 'path_denied' });
  // a data folder that is not a Chandra checkout's is an ordinary app folder
  await fs.mkdir(path.join(workspace, 'app', 'data'), { recursive: true }); await fs.writeFile(path.join(workspace, 'app', 'data', 'rows.json'), '[]');
  assert.equal((await policy.read('app/data/rows.json')).text, '[]');
  // a junction that points into data/ from elsewhere in the workspace is refused once resolved
  await fs.symlink(path.join(repo, 'data'), path.join(workspace, 'innocent'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(policy.read('innocent/receipts/signing.json'), { code: 'path_denied' });
  for (const bad of ['keys/id.json', 'app/.keys/a', 'private-keys/x', 'nomad-bridge-token.txt', 'worker-token.txt', 'signing.seed', 'app/api-secret.json', 'CHANDR~1/data', 'DATA~1', 'PROGRA~2.JS'])
    assert.throws(() => allowedRelative(bad), { code: 'path_denied' }, bad);
  for (const ok of ['src/tokens.js', 'src/token-service.ts', 'db/seed.json', 'src/keyboard.js', 'notes~draft.md']) assert.doesNotThrow(() => allowedRelative(ok), ok);
  assert.ok(folder);
});

test('write results report JS that does not parse; a missing parent folder says to use createParents; declared files imply their folders', async t => {
  const { workspace } = await scratch(t), policy = createWorkspacePolicy(workspace);
  const { builtinTools } = await import('../server/agent/tools.js');
  const db = new DatabaseSync(':memory:');
  const write = builtinTools({ db, policy }).find(tool => tool.name === 'workspace.write');
  // Use a SyntaxError that Node's --check rejects on both Node 22 and 25 (bare `export const =` is accepted by some 22 --check paths).
  const bad = await write.execute({ args: { path: 'bad.js', content: 'const broken = ;\n', createOnly: true } });
  assert.equal(bad.syntax.ok, false); assert.match(bad.syntax.error, /SyntaxError/); assert.match(bad.syntax.next, /does not parse/);
  const good = await write.execute({ args: { path: 'good.mjs', content: 'export const a = 1;\n', createOnly: true } });
  assert.deepEqual(good.syntax, { ok: true });
  assert.equal((await write.execute({ args: { path: 'notes.md', content: '# x', createOnly: true } })).syntax, undefined);
  await assert.rejects(policy.previewWrite({ path: 'app/src/a.js', content: 'x', createOnly: true }), error => error.code === 'parent_missing' && /createParents:true/.test(error.message));
  db.close();
  const { withParentFolders } = await import('../server/agent/app-builder.js');
  const entries = withParentFolders('p', [{ path: 'p/src/lib/a.js', folder: false, ops: ['write'] }]);
  assert.deepEqual(entries.map(e => [e.path, e.ops.join()]), [['p/src', 'mkdir'], ['p/src/lib', 'mkdir'], ['p/src/lib/a.js', 'write']]);
});

test('a milestone whose declared files all existed already may change nothing; a new declared file must appear', async t => {
  const { workspace } = await scratch(t), cwd = path.join(workspace, 'p'); await fs.mkdir(cwd);
  await fs.writeFile(path.join(cwd, 'a.js'), 'export const a = 1;\n');
  const snap = await snapshotProject(cwd), ok = async () => ({ ok: true });
  assert.equal((await verifyMilestone({ cwd, project: 'p', milestone: { paths: ['a.js'] }, before: snap, after: snap, checkSyntax: ok })).ok, true);
  const missing = await verifyMilestone({ cwd, project: 'p', milestone: { paths: ['a.js', 'b.js'] }, before: snap, after: snap, checkSyntax: ok });
  assert.deepEqual(missing.problems, ['b.js is in the plan for this milestone but does not exist', 'no file declared for this milestone was created or changed']);
});

test('a plan with a stray closing bracket still parses; a broken one names where it broke', async () => {
  const { parseMilestonePlan } = await import('../server/agent/app-builder.js');
  // JSON-recovery cases: requireShape false so a one-milestone fragment still exercises the bracket closer
  assert.equal(parseMilestonePlan('{"milestones":[{"title":"a","goal":"b","paths":["src/"]}]}]}', { project: 'p', maxMilestones: 1, requireShape: false }).milestones.length, 1);
  assert.equal(parseMilestonePlan('{"name":"x","milestones":[{"title":"a","goal":"b","paths":["src/"]}]', { project: 'p', maxMilestones: 1, requireShape: false }).milestones.length, 1);   // missing final brace (seen live)
  assert.throws(() => parseMilestonePlan('{"milestones":[{"title":"a" "goal":"b"}]}', { project: 'p', maxMilestones: 1, requireShape: false }), error => error.code === 'plan_invalid' && /near:/.test(error.message));
});

test('the data folder in use (CHANDRA_DATA_DIR) is refused too, and the shared isSecretPath list is asked', async t => {
  const { DATA_DIR } = await import('../server/config.js');
  const { isSecretPath } = await import('../server/secret-paths.js');
  await fs.mkdir(DATA_DIR, { recursive: true });
  const secret = path.join(DATA_DIR, 'fraymus-identity.json');
  await fs.writeFile(secret, '{"privateKey":"x"}');
  t.after(() => fs.rm(secret, { force: true }));
  assert.equal(isSecretPath(secret), true);
  const policy = createWorkspacePolicy(path.dirname(DATA_DIR));
  await assert.rejects(policy.read(`${path.basename(DATA_DIR)}/fraymus-identity.json`), { code: 'path_denied' });
});

test('an app-profile run nudges a model that replies with nothing, instead of failing at once', async t => {
  const pool = fakePool((body, n) => n === 1 ? reply('') : reply('Done after a nudge.'));
  const f = await service(t, pool);
  const run = await f.agent.start({ requestId: 'h2-empty', goal: 'Say done.', model: 'pool:default', provider: 'pool', budgetProfile: 'app' });
  const done = await until(() => { const r = f.agent.get(run.id); return ['completed', 'failed', 'cancelled'].includes(r.status) && r; });
  assert.equal(done.status, 'completed', JSON.stringify(done.error)); assert.equal(done.output, 'Done after a nudge.');
  assert.match(pool.bodies[1].messages.at(-1).content, /Your last reply was empty/);
});
