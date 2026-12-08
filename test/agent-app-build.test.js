// Gauntlet r2 client #9 (2026-12-07): folders/deletes/renames, a narrower secret-file deny-list, the durable agent on the
// model pool, plan-level approval, and the milestone app builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createWorkspacePolicy, allowedRelative } from '../server/agent/workspace.js';
import { createAgentService } from '../server/agent/service.js';
import { createPoolProvider } from '../server/agent/pool-provider.js';
import { createAppBuilder, parseMilestonePlan } from '../server/agent/app-builder.js';
import { hash } from '../server/agent/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await delay(5); }
  assert.fail('Timed out waiting for test state');
}
async function scratch(t, { before } = {}) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-appbuild-')));
  const workspace = path.join(folder, 'workspace'); await fs.mkdir(workspace);
  const cleanups = [];
  t.after(async () => { for (const fn of cleanups.reverse()) await fn(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }); });
  return { folder, workspace, onCleanup: fn => cleanups.push(fn) };
}

// ── 1. folders, deletes, renames: confined to the workspace ───────────────────────────────────────────────────────
test('mkdir creates nested folders inside the root and refuses traversal, files in the way and junctions', async t => {
  const { folder, workspace } = await scratch(t), policy = createWorkspacePolicy(workspace);
  const preview = await policy.previewMkdir('quanta/src/auth');
  assert.deepEqual(preview.creates, ['quanta', 'quanta/src', 'quanta/src/auth']); assert.match(preview.summary, /Create folders/);
  await assert.rejects(fs.access(path.join(workspace, 'quanta')));                       // a preview creates nothing
  const made = await policy.mkdir('quanta/src/auth');
  assert.deepEqual(made.receipt.created, ['quanta', 'quanta/src', 'quanta/src/auth']);
  assert.ok((await fs.stat(path.join(workspace, 'quanta/src/auth'))).isDirectory());
  assert.deepEqual((await policy.mkdir('quanta/src')).receipt.created, []);              // idempotent
  for (const bad of ['../escape', '..\\escape', 'C:\\escape', '/abs', 'quanta/../../escape', '.git/hooks', '.ssh']) await assert.rejects(policy.mkdir(bad), { code: 'path_denied' }, bad);
  await fs.writeFile(path.join(workspace, 'quanta/file.txt'), 'x');
  await assert.rejects(policy.mkdir('quanta/file.txt/sub'), { code: 'path_denied' });
  await fs.mkdir(path.join(folder, 'outside'));
  await fs.symlink(path.join(folder, 'outside'), path.join(workspace, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(policy.mkdir('link/sub'), { code: 'path_denied' });
  await assert.rejects(policy.previewMkdir('link/sub'), { code: 'path_denied' });
  assert.deepEqual(await fs.readdir(path.join(folder, 'outside')), []);
});

test('write with createParents makes missing folders; without it the parent must exist', async t => {
  const { workspace } = await scratch(t), policy = createWorkspacePolicy(workspace);
  await assert.rejects(policy.write({ path: 'app/src/server.js', content: 'x', createOnly: true }), { code: 'ENOENT' });
  const preview = await policy.previewWrite({ path: 'app/src/server.js', content: 'a\nb', createOnly: true, createParents: true });
  assert.deepEqual(preview.createsDirectories, ['app', 'app/src']);
  assert.match(preview.summary, /^Create new file app\/src\/server\.js \(3 bytes, 2 lines\), first creating folders app, app\/src$/);
  await policy.write({ path: 'app/src/server.js', content: 'a\nb', createOnly: true, createParents: true });
  assert.equal(await fs.readFile(path.join(workspace, 'app/src/server.js'), 'utf8'), 'a\nb');
  const replace = await policy.previewWrite({ path: 'app/src/server.js', content: 'one', expectedHash: hash('a\nb') });
  assert.match(replace.summary, /^Replace app\/src\/server\.js \(2 lines → 1 lines, 3 bytes\)$/);
});

test('delete needs the current hash for files, only empties folders, and never follows a junction', async t => {
  const { folder, workspace } = await scratch(t), policy = createWorkspacePolicy(workspace);
  await fs.mkdir(path.join(workspace, 'dir')); await fs.writeFile(path.join(workspace, 'dir/a.txt'), 'alpha');
  await assert.rejects(policy.remove({ path: 'dir/a.txt' }), { code: 'write_precondition' });
  await assert.rejects(policy.remove({ path: 'dir/a.txt', expectedHash: hash('other') }), { code: 'write_conflict' });
  await assert.rejects(policy.remove({ path: 'dir' }), { code: 'directory_not_empty' });
  assert.match((await policy.previewDelete({ path: 'dir/a.txt', expectedHash: hash('alpha') })).summary, /Delete file dir\/a\.txt \(5 bytes\)/);
  const removed = await policy.remove({ path: 'dir/a.txt', expectedHash: hash('alpha') });
  assert.equal(removed.receipt.verifiedAbsent, true);
  await policy.remove({ path: 'dir' });
  await assert.rejects(fs.access(path.join(workspace, 'dir')));
  await assert.rejects(policy.remove({ path: '.' }), { code: 'path_denied' });
  await fs.mkdir(path.join(folder, 'outside')); await fs.writeFile(path.join(folder, 'outside/keep.txt'), 'keep');
  await fs.symlink(path.join(folder, 'outside'), path.join(workspace, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(policy.remove({ path: 'link/keep.txt', expectedHash: hash('keep') }), { code: 'path_denied' });
  await assert.rejects(policy.remove({ path: 'link' }), { code: 'path_denied' });
  assert.equal(await fs.readFile(path.join(folder, 'outside/keep.txt'), 'utf8'), 'keep');
});

test('rename moves files and folders inside the root only, never onto an existing path or a secret name', async t => {
  const { folder, workspace } = await scratch(t), policy = createWorkspacePolicy(workspace);
  await fs.mkdir(path.join(workspace, 'src')); await fs.writeFile(path.join(workspace, 'src/a.js'), 'A'); await fs.writeFile(path.join(workspace, 'src/b.js'), 'B');
  await assert.rejects(policy.rename({ from: 'src/a.js', to: 'src/b.js' }), { code: 'rename_conflict' });
  await assert.rejects(policy.rename({ from: 'src/a.js', to: '.env' }), { code: 'path_denied' });
  await assert.rejects(policy.rename({ from: 'src/a.js', to: '../a.js' }), { code: 'path_denied' });
  await assert.rejects(policy.rename({ from: 'src/a.js', to: 'lib/a.js' }), { code: 'ENOENT' });
  await assert.rejects(policy.rename({ from: 'src/a.js', to: 'x.js', expectedHash: hash('nope') }), { code: 'write_conflict' });
  const moved = await policy.rename({ from: 'src/a.js', to: 'lib/deep/a.js', createParents: true, expectedHash: hash('A') });
  assert.equal(moved.receipt.to, 'lib/deep/a.js'); assert.equal(await fs.readFile(path.join(workspace, 'lib/deep/a.js'), 'utf8'), 'A');
  await assert.rejects(policy.rename({ from: 'lib', to: 'lib/deep/inner' }), { code: 'path_denied' });
  await policy.rename({ from: 'lib', to: 'library' });
  assert.equal(await fs.readFile(path.join(workspace, 'library/deep/a.js'), 'utf8'), 'A');
  await fs.mkdir(path.join(folder, 'outside'));
  await fs.symlink(path.join(folder, 'outside'), path.join(workspace, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(policy.rename({ from: 'src/b.js', to: 'link/b.js' }), { code: 'path_denied' });
  await assert.rejects(policy.rename({ from: 'link', to: 'elsewhere' }), { code: 'path_denied' });
  assert.deepEqual(await fs.readdir(path.join(folder, 'outside')), []);
});

// ── 2. deny-list, both directions ─────────────────────────────────────────────────────────────────────────────────
test('normal app files are allowed: .env.example, tokens.js, secrets.js, token-service.ts …', () => {
  for (const ok of ['quanta/.env.example', '.env.sample', '.env.template', 'quanta/src/auth/tokens.js', 'quanta/src/auth/token-service.ts', 'quanta/src/secrets.js',
    'src/credentials-form.jsx', 'docs/secrets-handling.md', 'src/api-keys.ts', 'Dockerfile', '.github/workflows/ci.yml', 'src/audit/log.js', '.gitignore', 'src/keyboard.js', '.npmrc'])
    assert.doesNotThrow(() => allowedRelative(ok), ok);
});
test('real secret files are refused by exact name or extension', () => {
  for (const bad of ['.env', '.env.local', '.env.production', 'quanta/.env.development.local', '.envrc', 'server.pem', 'tls/private.key', 'cert.p12', 'store.jks', 'id_rsa', 'id_rsa.pub', 'id_ed25519',
    'credentials', 'credentials.json', 'secrets.yaml', 'secrets.json', 'tokens.json', 'api-key.json', 'access_token.txt', 'client_secret_123.apps.googleusercontent.com.json', 'service-account.json',
    'service_account_key-prod.json', '.ssh/config', '.git/config', '.aws/credentials', '.netrc', '.git-credentials', '.gitconfig', '.pgpass', 'authorized_keys'])
    assert.throws(() => allowedRelative(bad), { code: 'path_denied' }, bad);
});
test('.npmrc and .pypirc are ordinary until they hold a token or password', async t => {
  const { workspace } = await scratch(t), policy = createWorkspacePolicy(workspace);
  await policy.write({ path: '.npmrc', content: 'registry=https://registry.npmjs.org/\nsave-exact=true\n', createOnly: true });
  assert.match((await policy.read('.npmrc')).text, /save-exact/);
  await assert.rejects(policy.write({ path: 'app/.npmrc', content: '//registry.npmjs.org/:_authToken=abc123\n', createOnly: true, createParents: true }), { code: 'path_denied' });
  await assert.rejects(policy.write({ path: '.pypirc', content: '[pypi]\nusername = me\npassword = hunter2\n', createOnly: true }), { code: 'path_denied' });
  await fs.writeFile(path.join(workspace, 'tokened.npmrc.dir'), '');                     // unrelated name: fine
  await fs.mkdir(path.join(workspace, 'pkg')); await fs.writeFile(path.join(workspace, 'pkg/.npmrc'), '//npm.pkg.github.com/:_authToken=ghp_x\n');
  await assert.rejects(policy.read('pkg/.npmrc'), { code: 'path_denied' });
});

// ── fakes for the model pool ──────────────────────────────────────────────────────────────────────────────────────
const reply = (content = '', toolCalls = []) => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, prompt_eval_count: 120, eval_count: 30 });
const call = (name, args) => ({ function: { name, arguments: args } });
function fakePool(handler, { ctx = 12288 } = {}) {
  const runs = [], bodies = [];
  const runOnPool = async (options, attempt) => { runs.push(options); return attempt({ url: 'http://pool.test', model: options.model ?? 'qwen3:14b', think: false, timeoutMs: options.timeoutMs, name: 'home', ctx }); };
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'http://pool.test/api/chat');
    const body = JSON.parse(init.body); bodies.push(body);
    return Response.json(await handler(body, bodies.length));
  };
  const provider = createPoolProvider({ runOnPool, promptContext: async () => ({ ctx, hosts: ['home'] }), fetchImpl });
  return { provider, runs, bodies };
}
const localDown = async () => { throw new TypeError('fetch failed'); };
const toolsUsed = body => body.messages.filter(m => m.role === 'tool').length;
async function service(t, pool, extra = {}) {
  const { folder, workspace, onCleanup } = await scratch(t);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: localDown, pool: pool.provider, ...extra });
  onCleanup(async () => { await agent.close({ timeoutMs: 2000 }); db.close(); });
  const terminal = id => until(() => { const run = agent.get(id); return ['completed', 'failed', 'cancelled'].includes(run.status) && run; });
  return { folder, workspace, db, agent, terminal, onCleanup };
}

// ── 3. the pool provider ──────────────────────────────────────────────────────────────────────────────────────────
test('pool provider: agent_run priority, default model, native tool calls back in Ollama shape', async () => {
  const pool = fakePool(() => reply('', [call('workspace.read', { path: 'a.txt' })]));
  const answer = await pool.provider.chat({ model: 'pool:default', messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'read a.txt' }],
    tools: [{ type: 'function', function: { name: 'workspace.read', description: 'read', parameters: { type: 'object', properties: {} } } }], maxOutputTokens: 30000 });
  assert.equal(pool.runs[0].priority, 'agent_run'); assert.equal(pool.runs[0].model, null); assert.equal(pool.runs[0].maxTokens, 4096);
  assert.equal(pool.bodies[0].options.num_ctx, 12288); assert.equal(pool.bodies[0].think, false); assert.equal(pool.bodies[0].tools[0].function.name, 'workspace.read');
  assert.equal(answer.message.tool_calls[0].function.name, 'workspace.read'); assert.deepEqual(answer.usage, { inputTokens: 120, outputTokens: 30, costUsd: 0 });
  assert.equal(answer.pool.host, 'home');
  const named = fakePool(() => reply('hi'));
  await named.provider.chat({ model: 'qwen3:14b', messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 10 });
  assert.equal(named.runs[0].model, 'qwen3:14b');
  await assert.rejects(named.provider.chat({ model: 'gpt-oss:120b-cloud', messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 10 }), { code: 'local_cloud_blocked' });
});

test('pool provider fits the prompt to the largest reachable context, and fails rather than send what cannot fit', async () => {
  const pool = fakePool(() => reply('ok'), { ctx: 2048 });
  const history = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `old ${i} `.repeat(300) }));
  await pool.provider.chat({ model: 'pool:default', messages: [{ role: 'system', content: 'RULES' }, ...history, { role: 'user', content: 'current goal' }], maxOutputTokens: 256 });
  const sent = pool.bodies[0].messages;
  assert.equal(sent[0].content, 'RULES'); assert.equal(sent.at(-1).content, 'current goal');
  assert.ok(JSON.stringify(sent).length < JSON.stringify(history).length / 2);
  const tiny = fakePool(() => reply('never'), { ctx: 2048 });
  await assert.rejects(tiny.provider.chat({ model: 'pool:default', messages: [{ role: 'system', content: 'R'.repeat(20000) }, { role: 'user', content: 'go' }], maxOutputTokens: 256 }), { code: 'budget_context' });
  assert.equal(tiny.bodies.length, 0);
});

test('a run with no provider goes to the pool when local Ollama is down, and says so', async t => {
  const pool = fakePool(() => reply('Answered by the pool.'));
  const f = await service(t, pool);
  const run = await f.agent.start({ requestId: 'r1', goal: 'Say hello.', model: 'fraynix-dreamer-ultimate:8b' });
  const done = await f.terminal(run.id);
  assert.equal(done.status, 'completed'); assert.equal(done.output, 'Answered by the pool.'); assert.equal(done.provider, 'pool'); assert.equal(done.model, 'pool:default');
  assert.equal(JSON.parse(f.db.prepare('SELECT request_json FROM agent_runs WHERE id=?').get(run.id).request_json).fallbackFrom.model, 'fraynix-dreamer-ultimate:8b');
  assert.equal((await f.agent.start({ requestId: 'r1', goal: 'Say hello.', model: 'fraynix-dreamer-ultimate:8b' })).id, run.id);   // idempotent
  const explicit = await f.agent.start({ requestId: 'r2', goal: 'Say hello.', model: 'fraynix-dreamer-ultimate:8b', provider: 'ollama' });
  assert.equal((await f.terminal(explicit.id)).error.code, 'provider_unavailable');       // a named provider is never swapped
});

// ── 4. plan-level approval ────────────────────────────────────────────────────────────────────────────────────────
test('one plan approval covers writes inside the declared paths; anything outside still asks', async t => {
  const pool = fakePool((body) => {
    const n = toolsUsed(body);
    if (n === 0) return reply('', [call('workspace.plan', { summary: 'Scaffold the Quanta app', entries: [{ path: 'quanta/', ops: ['write', 'mkdir'], why: 'the app' }, { path: 'README.md', ops: ['write'] }] })]);
    if (n === 1) return reply('', [call('workspace.write', { path: 'quanta/src/server.js', content: 'export const ok = 1;\n', createOnly: true, createParents: true }),
      call('workspace.mkdir', { path: 'quanta/test' }), call('workspace.write', { path: 'README.md', content: '# Quanta\n', createOnly: true })]);
    if (n === 4) return reply('', [call('workspace.write', { path: 'outside.txt', content: 'not in the plan', createOnly: true })]);
    return reply('Scaffold written.');
  });
  const f = await service(t, pool);
  const run = await f.agent.start({ requestId: 'plan-1', goal: 'Build the Quanta ops console app scaffold.', model: 'pool:default', provider: 'pool' });
  const planApproval = await until(() => f.agent.get(run.id)?.approval);
  assert.equal(planApproval.name, 'workspace.plan');
  assert.deepEqual(planApproval.preview.lines, ['File README.md: create or change', 'Everything under folder quanta/: create folders, create or change — the app']);
  f.agent.approve(run.id, { approvalId: planApproval.approvalId, approved: true });
  const outside = await until(() => { const a = f.agent.get(run.id)?.approval; return a?.name === 'workspace.write' && a; });
  assert.equal(outside.arguments.path, 'outside.txt'); assert.match(outside.preview.summary, /Create new file outside\.txt/);
  assert.equal(await fs.readFile(path.join(f.workspace, 'quanta/src/server.js'), 'utf8'), 'export const ok = 1;\n');
  assert.ok((await fs.stat(path.join(f.workspace, 'quanta/test'))).isDirectory());
  const covered = f.db.prepare("SELECT tool_name,status,covered_by FROM agent_approvals WHERE run_id=? AND covered_by IS NOT NULL ORDER BY created_at").all(run.id);
  assert.deepEqual(covered.map(r => [r.tool_name, r.status]), [['workspace.write', 'consumed'], ['workspace.mkdir', 'consumed'], ['workspace.write', 'consumed']]);
  assert.ok(f.agent.events(run.id).some(e => e.type === 'approval_covered' && /Create new file quanta\/src\/server\.js/.test(e.data.summary)));
  f.agent.approve(run.id, { approvalId: outside.approvalId, approved: false });
  assert.equal((await f.terminal(run.id)).status, 'cancelled');
  await assert.rejects(fs.access(path.join(f.workspace, 'outside.txt')));
});

test('a plan cannot declare the whole workspace or a secret, and covers only its own operations', async t => {
  const pool = fakePool((body) => {
    const n = toolsUsed(body);
    if (n === 0) return reply('', [call('workspace.plan', { summary: 'everything', entries: [{ path: './', ops: ['write'] }] })]);
    if (n === 1) return reply('', [call('workspace.plan', { summary: 'app', entries: [{ path: 'app/', ops: ['write'] }] })]);
    if (n === 2) return reply('', [call('workspace.mkdir', { path: 'app/lib' })]);
    return reply('done');
  });
  const f = await service(t, pool);
  const run = await f.agent.start({ requestId: 'plan-2', goal: 'Build an app.', model: 'pool:default', provider: 'pool', budgetProfile: 'app' });
  const second = await until(() => f.agent.get(run.id)?.approval);        // the whole-workspace plan failed preparation; the model retried
  assert.deepEqual(second.arguments.entries, [{ path: 'app/', ops: ['write'] }]);
  assert.ok(f.agent.events(run.id).some(e => e.type === 'tool_result' && e.data.result?.code === 'invalid_plan'));
  f.agent.approve(run.id, { approvalId: second.approvalId, approved: true });
  const mkdir = await until(() => { const a = f.agent.get(run.id)?.approval; return a?.name === 'workspace.mkdir' && a; });   // 'mkdir' was not declared
  assert.equal(mkdir.arguments.path, 'app/lib');
  f.agent.cancel(run.id);
  assert.throws(() => allowedRelative('app/.env'), { code: 'path_denied' });
});

// ── 5. the milestone app builder ─────────────────────────────────────────────────────────────────────────────────
const gitAvailable = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
test('app builder: a two-milestone plan writes files under one approval, commits each milestone, then runs npm test in the project', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const plan = { name: 'quanta-lite', milestones: [
    { title: 'Scaffold the server', kind: 'scaffold', goal: 'package.json and an http server', paths: ['package.json', 'src/'] },
    { title: 'Tests', kind: 'tests', goal: 'node:test tests for the server', paths: ['test/'] }] };
  const pool = fakePool((body) => {
    const system = body.messages[0].content, goal = body.messages.findLast(m => m.role === 'user' && /THIS MILESTONE/.test(m.content))?.content ?? '';
    if (/You plan software builds/.test(system)) return reply(`Here is the plan:\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``);
    const n = toolsUsed(body);              // earlier milestones reach this one only as user/assistant history, never as tool items
    if (/THIS MILESTONE \(1 of 2/.test(goal)) {
      if (n === 0) return reply('', [call('workspace.write', { path: 'quanta/package.json', content: '{"name":"quanta-lite","type":"module","scripts":{"test":"node --test"}}\n', overwrite: true, createParents: true }),
        call('workspace.write', { path: 'quanta/src/server.js', content: 'export const port = 3000;\n', createOnly: true, createParents: true })]);
      return reply('Wrote package.json and src/server.js.');
    }
    if (/THIS MILESTONE \(2 of 2/.test(goal)) {
      if (n === 0) return reply('', [call('workspace.write', { path: 'quanta/test/server.test.js', content: "import test from 'node:test';\nimport { port } from '../src/server.js';\ntest('port', () => { if (port !== 3000) throw new Error('port'); });\n", createOnly: true, createParents: true })]);
      return reply('Wrote the test.');
    }
    return reply('unexpected');
  });
  const f = await service(t, pool);
  const npmCalls = [];
  // Mock checkSyntax: under parallel load a real node --check can sit on the 30s timeout and flake this test.
  // starter:false keeps the seed-only path under test (master also ships writeStarterProject when starter is on).
  const builder = createAppBuilder({ db: f.db, agent: f.agent, pollMs: 10, starter: false, checkSyntax: async () => ({ ok: true }), npm: async (kind, cwd) => { npmCalls.push({ kind, cwd }); return { ok: true, exitCode: 0, stdout: '# pass 1', stderr: '' }; } });
  f.onCleanup(() => builder.close());
  const build = await builder.create({ spec: 'A tiny shipment server for Quanta Logistics with one test.', project: 'quanta' });
  assert.equal(build.status, 'awaiting_approval'); assert.equal(build.plan.milestones.length, 2);
  assert.ok(build.approval.lines.some(line => /Milestone 1 \(scaffold\): Scaffold the server\. May create, change, delete or rename without asking again: quanta\/package\.json, quanta\/src\//.test(line)));
  assert.ok(build.approval.lines.some(line => /"node --test"\) in quanta\/ on this computer under Node's permission model/.test(line)));
  assert.ok(build.approval.lines.some(line => /seed it with "type":"module"/.test(line)));
  await assert.rejects(fs.access(path.join(f.workspace, 'quanta')));                        // planning writes nothing
  builder.approve(build.id, { approved: true });
  const finished = await until(() => { const b = builder.get(build.id); return ['completed', 'completed_tests_failing', 'failed', 'cancelled', 'completed_with_failures'].includes(b.status) && b; }, 60000)
    .catch(error => { const b = builder.get(build.id); const runs = b.result.milestones?.map(m => f.agent.events(m.runId).slice(-4)); throw new Error(`${error.message}: ${JSON.stringify({ status: b.status, error: b.error, result: b.result, runs, live: f.agent.list().map(r => [r.status, r.error, r.approval?.name, r.approval?.arguments?.path]) }).slice(0, 3000)}`); });
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result));
  assert.deepEqual(finished.result.milestones.map(m => [m.status, m.commit.committed]), [['completed', true], ['completed', true]]);
  assert.deepEqual(finished.result.milestones[0].commit.files.sort(), ['package.json', 'src/server.js']);
  assert.deepEqual(finished.result.milestones[1].commit.files, ['test/server.test.js']);
  const cwd = path.join(f.workspace, 'quanta');
  const log = execFileSync('git', ['log', '--format=%s'], { cwd, encoding: 'utf8' }).trim().split(/\r?\n/);
  assert.deepEqual(log, ['Milestone 2: Tests', 'Milestone 1: Scaffold the server', 'Seed ESM package.json and folders']);
  assert.equal(finished.result.scaffold?.wrotePackage, true);
  assert.deepEqual(npmCalls, [{ kind: 'test', cwd }]);
  assert.equal(finished.result.tests.ok, true); assert.equal(finished.result.tests.host, true); assert.equal(finished.result.tests.sandboxed, false);
  // nothing in either milestone asked a person: every write was covered by the milestone's pre-approved plan
  for (const m of finished.result.milestones) assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM agent_approvals WHERE run_id=? AND covered_by IS NULL AND tool_name!='workspace.plan'").get(m.runId).n, 0);
});

test('milestone plans are validated: paths stay in the project and secrets are refused', () => {
  const good = parseMilestonePlan('{"milestones":[{"title":"a","goal":"b","paths":["src/","./package.json"]}]}', { project: 'app', maxMilestones: 1, requireShape: false });
  assert.deepEqual(good.milestones[0].paths, ['package.json', 'src/']);
  assert.throws(() => parseMilestonePlan('{"milestones":[{"title":"a","goal":"b","paths":[".env"]}]}', { project: 'app', maxMilestones: 1, requireShape: false }), { code: 'path_denied' });
  assert.throws(() => parseMilestonePlan('{"milestones":[{"title":"a","goal":"b","paths":["../x"]}]}', { project: 'app', maxMilestones: 1, requireShape: false }), { code: 'path_denied' });
  assert.throws(() => parseMilestonePlan('no json here', { project: 'app' }), { code: 'plan_invalid' });
});
