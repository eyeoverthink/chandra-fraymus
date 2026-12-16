// Gauntlet R8 app fix P3 (2026-12-08). The r8 bench accepted ONE model test where the ledger spec asked for five (its money
// bugs reached the hidden tests unseen), 8 specs ended in plan_failed within seconds while home's single slot was busy,
// and there was no full-stack path at all. Here: the own-test strength gate, the planner's one retry after a pause, the
// opt-in full-stack starter, and the two new bench specs whose reference apps pass their hidden tests under the sandbox.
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
import { createAppBuilder, isTransientPoolError, gatedTestsIndex, runConstrained, permissionTestArgs, permissionFlagSupport, describeBuild } from '../server/agent/app-builder.js';
import { specTestRequirements, ownTestGate, testCasesIn, checkOwnTests, ownTestProblems, matchBracket } from '../server/agent/app-test-gate.js';
import { starterFiles, starterKind, writeStarterProject, starterNote, STARTER_TEMPLATES } from '../server/agent/app-starter.js';
import { AgentError } from '../server/agent/schema.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BENCH = path.join(REPO, 'test/fixtures/app-bench');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await delay(5); }
  assert.fail('Timed out waiting for test state');
}
async function scratch(t) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-r8p3-')));
  const workspace = path.join(folder, 'workspace'); await fs.mkdir(workspace);
  const cleanups = [];
  t.after(async () => { for (const fn of cleanups.reverse()) await fn(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }); });
  return { folder, workspace, onCleanup: fn => cleanups.push(fn) };
}
const reply = (content = '', toolCalls = []) => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, prompt_eval_count: 100, eval_count: 20 });
const call = (name, args) => ({ function: { name, arguments: args } });
function fakePool(handler, { ctx = 16384, runOnPool = null } = {}) {
  const bodies = [];
  const run = runOnPool ?? (async (options, attempt) => attempt({ url: 'http://pool.test', model: 'qwen3:14b', think: false, timeoutMs: options.timeoutMs, name: 'home', ctx }));
  const fetchImpl = async (url, init) => { const body = JSON.parse(init.body); bodies.push(body); return Response.json(await handler(body, bodies.length)); };
  return { provider: createPoolProvider({ runOnPool: run, promptContext: async () => ({ ctx, hosts: ['home'] }), fetchImpl }), bodies };
}
const toolMessages = body => body.messages.filter(m => m.role === 'tool');
const goalOf = body => body.messages.findLast(m => m.role === 'user' && /THIS MILESTONE/.test(m.content))?.content ?? '';
const isPlan = body => /You plan software builds/.test(body.messages[0]?.content ?? '');
const gitAvailable = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const sandboxReady = permissionFlagSupport().ready;

const LEDGER_SPEC = `Ledger transfers. Node.js HTTP JSON API using only built-in modules. Export createApp() from src/app.js.
1. POST /accounts {owner} creates an account. GET /accounts/:id returns it, 404 if unknown.
2. POST /deposits {accountId, amount}. POST /transfers {from, to, amount} with header Idempotency-Key; 409 when the balance is too low.
3. GET /accounts/:id/entries lists entries in order.
4. Tests: deposit then transfer moves exact cents, overdraft is 409 and balances unchanged, repeating the same Idempotency-Key does not move money twice, non-integer amount is 400, unknown account is 404.`;
const HEAD = `import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
const server = createApp();
let base;
before(() => new Promise(r => server.listen(0, '127.0.0.1', () => { base = \`http://127.0.0.1:\${server.address().port}\`; r(); })));
after(() => new Promise(r => server.close(r)));
const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
`;
const ONE_TEST = `${HEAD}
test('deposit then transfer moves exact cents', async () => {
  const a = await (await post('/accounts', { owner: 'a' })).json();
  const b = await (await post('/accounts', { owner: 'b' })).json();
  await post('/deposits', { accountId: a.id, amount: 500 });
  const t = await post('/transfers', { from: a.id, to: b.id, amount: 200 }, { 'idempotency-key': 'k1' });
  assert.equal(t.status, 201);
});
`;
const FIVE_TESTS = `${ONE_TEST}
test('overdraft is 409 and balances unchanged', async () => { const r = await post('/transfers', { from: 1, to: 2, amount: 10_000 }, { 'idempotency-key': 'k2' }); assert.equal(r.status, 409); });
test('repeating the same Idempotency-Key does not move money twice', async () => { const r = await post('/transfers', { from: 1, to: 2, amount: 1 }, { 'idempotency-key': 'k1' }); assert.equal(r.status, 201); });
test('non-integer amount is 400', async () => { const r = await post('/deposits', { accountId: 1, amount: 1.5 }); assert.equal(r.status, 400); });
test('unknown account is 404', async () => { const r = await fetch(base + '/accounts/999'); assert.equal(r.status, 404); });
`;

// ── 1. own-test strength gate ─────────────────────────────────────────────────────────────────────────────────────
test('specTestRequirements reads an inline "Tests:" item and a bulleted list; ids are kept; no Tests item means no gate', () => {
  const inline = specTestRequirements(LEDGER_SPEC);
  assert.deepEqual(inline.map(r => r.text), ['deposit then transfer moves exact cents', 'overdraft is 409 and balances unchanged', 'repeating the same Idempotency-Key does not move money twice', 'non-integer amount is 400', 'unknown account is 404']);
  assert.ok(inline[1].keywords.includes('409'));
  const bulleted = specTestRequirements('An API.\n1. GET /x returns 1.\n2. Tests:\n   - T1: GET /x returns 1\n   - T2: unknown route is 404\n3. Something else.');
  assert.deepEqual(bulleted.map(r => [r.id, r.text]), [['T1', 'GET /x returns 1'], ['T2', 'unknown route is 404']]);
  const numbered = specTestRequirements('Tests:\n1. login works\n2. logout clears the session\n\nNotes: none');
  assert.deepEqual(numbered.map(r => r.text), ['login works', 'logout clears the session']);
  assert.deepEqual(specTestRequirements('A tiny HTTP API with one test, Node built-ins only.'), []);
});

test('the gate: 1 test for a 5-bullet spec covers 1 and lists the 4 missing bullets; 5 matching tests pass', () => {
  const req = specTestRequirements(LEDGER_SPEC);
  const weak = ownTestGate(req, [{ file: 'test/app.test.js', content: ONE_TEST }]);
  assert.equal(weak.ok, false);
  assert.deepEqual(weak.covered.map(c => c.n), [1]);
  assert.deepEqual(weak.missing.map(m => m.n), [2, 3, 4, 5]);
  const problems = ownTestProblems({ ...weak, files: ['test/app.test.js'] });
  assert.match(problems[0], /cover 1 of the spec's 5 required test bullets/);
  for (const m of weak.missing) assert.ok(problems.some(p => p.includes(m.text)), m.text);
  const strong = ownTestGate(req, [{ file: 'test/app.test.js', content: FIVE_TESTS }]);
  assert.equal(strong.ok, true, JSON.stringify(strong));
  assert.equal(strong.covered.length, 5);
});

test('the gate refuses tests that do not call the app or assert only literals, skipped tests and the builder\'s example', () => {
  const req = specTestRequirements(LEDGER_SPEC);
  const src = `${HEAD}
test('deposit then transfer moves exact cents', () => { assert.ok(true); });
test('overdraft is 409 and balances unchanged', async () => { const r = await post('/transfers', {}); assert.equal(1, 1); });
test.skip('non-integer amount is 400', async () => { const r = await post('/deposits', { amount: 1.5 }); assert.equal(r.status, 400); });
test('an unknown route is 404 with a JSON error', async () => { const res = await fetch(base + '/x/unknown-account'); assert.equal(res.status, 404); });
`;
  const gate = ownTestGate(req, [{ file: 'test/app.test.js', content: src }]);
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.weak.map(w => [w.name, /does not call/.test(w.why) ? 'no-call' : 'literal']), [['deposit then transfer moves exact cents', 'no-call'], ['overdraft is 409 and balances unchanged', 'literal']]);
  assert.equal(gate.covered.length, 0, 'the skipped test and the builder\'s example cover nothing');
  assert.equal(testCasesIn(src).find(c => c.name.startsWith('non-integer')).skipped, true);
});

test('helpers with destructured default parameters count as calling the app (bench run 2: the starter\'s call() looked like it never fetched)', () => {
  const { files } = starterFiles({ spec: 'x', project: 'g', template: 'fullstack' });
  const gate = ownTestGate([], [{ file: 'test/app.test.js', content: files['test/app.test.js'] }]);
  assert.deepEqual(gate.weak, []);
  assert.equal(gate.counted, 4);
  const arrow = `${HEAD}
const get = async (p, { cookie } = {}) => {
  const res = await fetch(base + p, { headers: cookie ? { cookie } : {} });
  return res.status;
};
test('unknown account is 404', async () => { assert.equal(await get('/accounts/9'), 404); });
`;
  assert.deepEqual(ownTestGate(specTestRequirements(LEDGER_SPEC), [{ file: 't', content: arrow }]).weak, []);
});

test('matchBracket skips strings, templates, comments and regex literals', () => {
  const src = "test('a (b', async () => { const s = `x ${f(')')} y`; // )\n /* ) */ assert.match(t, /\\)(/); })";
  assert.equal(matchBracket(src, 4), src.length - 1);
});

test('the hidden acceptance tests of the bench specs pass the gate against their own spec (the bullets are coverable)', async () => {
  for (const name of ['team-board', 'invoice-payments']) {
    const spec = JSON.parse(await fs.readFile(path.join(BENCH, 'specs', `${name}.json`), 'utf8'));
    const content = await fs.readFile(path.join(BENCH, 'acceptance', `${name}.test.mjs`), 'utf8');
    const req = specTestRequirements(spec.spec);
    assert.ok(req.length >= 6, `${name}: ${req.length} bullets`);
    const gate = ownTestGate(req, [{ file: 'acceptance', content }]);
    assert.equal(gate.ok, true, `${name}: ${JSON.stringify(gate.missing)} ${JSON.stringify(gate.weak)}`);
  }
});

async function runBuild(t, pool, { builderOptions = {}, spec, project = 'p3', template } = {}) {
  const { folder, workspace, onCleanup } = await scratch(t);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: pool.provider });
  onCleanup(async () => { await agent.close({ timeoutMs: 2000 }); db.close(); });
  const builder = createAppBuilder({ db, agent, pollMs: 10, checkSyntax: async () => ({ ok: true }), npm: async () => ({ ok: true, exitCode: 0, stdout: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n', stderr: '' }), ...builderOptions });
  onCleanup(() => builder.close());
  const build = await builder.create({ spec, project, provider: 'pool', ...(template ? { template } : {}) });
  builder.approve(build.id, { approved: true });
  const finished = await until(() => { const b = builder.get(build.id); return !['awaiting_approval', 'running', 'planning', 'waiting_for_run_approval'].includes(b.status) && b; }, 60000);
  return { workspace, build, finished, agent };
}
const PLAN = { name: 'p3', milestones: [
  { title: 'Ledger', kind: 'feature', goal: 'Implement the ledger in src/app.js', paths: ['package.json', 'src/app.js'] },
  { title: 'Tests', kind: 'tests', goal: 'node:test coverage', paths: ['test/app.test.js'] }] };

test('fake model writes 1 test for a 5-bullet spec: the tests milestone is not complete and the next prompt lists the 4 missing bullets', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const goals = [];
  const pool = fakePool(async body => {
    if (isPlan(body)) return reply(JSON.stringify(PLAN));
    const goal = goalOf(body);
    if (toolMessages(body).length > 0) return reply('Done.');
    goals.push(goal);
    if (/THIS MILESTONE \(2 of 2/.test(goal)) return reply('', [call('workspace.write', { path: 'p3/test/app.test.js', content: ONE_TEST, overwrite: true })]);
    return reply('Nothing to change.');
  });
  const { finished } = await runBuild(t, pool, { spec: LEDGER_SPEC });
  const m2 = finished.result.milestones.filter(m => m.index === 1);
  assert.deepEqual(m2.map(m => [m.attempt, m.status]), [[1, 'failed'], [2, 'failed']]);
  assert.deepEqual(m2[0].ownTestGate.missing.map(m => m.n), [2, 3, 4, 5]);
  assert.equal(m2[0].ownTestGate.covered, 1);
  const first = goals.find(g => /THIS MILESTONE \(2 of 2/.test(g) && /You are building/.test(g));
  assert.match(first, /REQUIRED OWN TESTS[\s\S]*1\. deposit then transfer moves exact cents[\s\S]*5\. unknown account is 404/, 'the first tests prompt lists every required test');
  const retry = goals.find(g => /THIS MILESTONE \(2 of 2/.test(g) && /You are fixing/.test(g));
  assert.ok(retry, 'the tests milestone was retried');
  const block = /REQUIRED TESTS STILL MISSING[^\n]*\n((?:\d+\. .*\n?)+)/.exec(retry)?.[1] ?? '';
  assert.deepEqual(block.trim().split('\n').map(l => l.replace(/^\d+\. /, '')), ['overdraft is 409 and balances unchanged', 'repeating the same Idempotency-Key does not move money twice', 'non-integer amount is 400', 'unknown account is 404']);
  assert.doesNotMatch(block, /deposit then transfer/);
  assert.notEqual(finished.status, 'completed');
  assert.equal(finished.result.ownTestGate.ok, false);
});

test('when the retry adds the missing tests the tests milestone completes; a spec without a Tests item is not gated', { skip: !gitAvailable && 'git is not installed' }, async t => {
  // Feature must change a declared file (scaffold/feature no longer pass empty when the starter already wrote them).
  const touchApp = call('workspace.write', {
    path: 'p3/src/app.js',
    content: `import http from 'node:http';
export function sendJson(res, status, body) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body ?? {})); }
export function createApp() {
  return http.createServer((req, res) => sendJson(res, 404, { error: 'not found' }));
}
`,
    overwrite: true,
  });
  const pool = fakePool(async body => {
    if (isPlan(body)) return reply(JSON.stringify(PLAN));
    const goal = goalOf(body);
    if (toolMessages(body).length > 0) return reply('Done.');
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return reply('', [touchApp]);
    if (/THIS MILESTONE \(2 of 2/.test(goal)) return reply('', [call('workspace.write', { path: 'p3/test/app.test.js', content: /You are fixing/.test(goal) ? FIVE_TESTS : ONE_TEST, overwrite: true })]);
    return reply('Nothing to change.');
  });
  const { finished } = await runBuild(t, pool, { spec: LEDGER_SPEC });
  assert.deepEqual(finished.result.milestones.filter(m => m.index === 1).map(m => [m.attempt, m.status]), [[1, 'failed'], [2, 'completed']]);
  assert.equal(finished.status, 'completed', JSON.stringify(finished.result.milestones.map(m => m.verification.problems)));
  assert.equal(finished.result.ownTestGate.ok, true);

  const plain = fakePool(async body => {
    if (isPlan(body)) return reply(JSON.stringify(PLAN));
    if (toolMessages(body).length > 0) return reply('Done.');
    const goal = goalOf(body);
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return reply('', [touchApp]);
    if (/THIS MILESTONE \(2 of 2/.test(goal)) return reply('', [call('workspace.write', { path: 'p3/test/app.test.js', content: ONE_TEST, overwrite: true })]);
    return reply('Nothing to change.');
  });
  const second = await runBuild(t, plain, { spec: 'A tiny HTTP API with one test, Node built-ins only. Export createApp() from src/app.js.' });
  assert.equal(second.finished.status, 'completed');
  assert.equal(second.finished.result.ownTestGate, undefined);
  assert.equal(gatedTestsIndex(PLAN.milestones ? { milestones: PLAN.milestones.map((m, index) => ({ ...m, index })) } : null), 1);
});

// ── 2. planner retry ──────────────────────────────────────────────────────────────────────────────────────────────
test('isTransientPoolError: busy / timeout / exhausted / 502-503 relay replies are transient; 404, bad requests and context overflows are not', () => {
  assert.equal(isTransientPoolError(new AgentError('provider_unavailable', 'Model pool could not answer: Ollama 503: {"error":"all hosts busy","code":"model_pool_exhausted"}')), true);
  assert.equal(isTransientPoolError(new AgentError('provider_unavailable', 'Model pool could not answer: The operation was aborted due to timeout')), true);
  assert.equal(isTransientPoolError(new AgentError('provider_unavailable', 'Model pool could not answer: home: timeout; local: busy')), true);
  assert.equal(isTransientPoolError(Object.assign(new Error('x'), { code: 'model_pool_busy' })), true);
  assert.equal(isTransientPoolError(new AgentError('provider_unavailable', "Model pool could not answer: Ollama 404: model 'qwen3:14b' not found")), false);
  assert.equal(isTransientPoolError(new AgentError('budget_context', 'does not fit')), false);
  assert.equal(isTransientPoolError(new AgentError('plan_invalid', 'not JSON')), false);
  assert.equal(isTransientPoolError(Object.assign(new Error('aborted'), { name: 'AbortError' })), false);
});

test('a planning call that fails with a transient pool error is retried once after the pause; a 404 or a second failure is not', async t => {
  const plan = JSON.stringify(PLAN);
  let calls = 0;
  const flaky = fakePool(async () => reply(plan), { runOnPool: async (options, attempt) => {
    calls++;
    if (calls === 1) throw new Error('Ollama 503: {"code":"model_pool_exhausted"}');
    return attempt({ url: 'http://pool.test', model: 'qwen3:14b', think: false, timeoutMs: options.timeoutMs, name: 'home', ctx: 16384 });
  } });
  const make = async pool => {
    const { folder, workspace, onCleanup } = await scratch(t);
    const db = new DatabaseSync(path.join(folder, 'agent.db'));
    const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: pool.provider });
    const builder = createAppBuilder({ db, agent, pollMs: 10, planRetryMs: 50 });
    onCleanup(async () => { await builder.close(); await agent.close({ timeoutMs: 2000 }); db.close(); });
    return builder;
  };
  const t0 = Date.now();
  const build = await (await make(flaky)).create({ spec: LEDGER_SPEC, project: 'p3', provider: 'pool' });
  assert.equal(build.status, 'awaiting_approval');
  assert.equal(calls, 2);
  assert.ok(Date.now() - t0 >= 45, 'waited planRetryMs before the retry');
  assert.match(build.plan.plannedBy.retriedAfter, /503/);

  let missing = 0;
  const notFound = fakePool(async () => reply(plan), { runOnPool: async () => { missing++; throw new Error("Ollama 404: model 'qwen3:14b' not found"); } });
  await assert.rejects((await make(notFound)).create({ spec: LEDGER_SPEC, project: 'p3', provider: 'pool' }), /404/);
  assert.equal(missing, 1, 'a missing model is not retried');

  let busy = 0;
  const alwaysBusy = fakePool(async () => reply(plan), { runOnPool: async () => { busy++; throw new Error('home: timeout'); } });
  const builder = await make(alwaysBusy);
  await assert.rejects(builder.create({ spec: LEDGER_SPEC, project: 'p3', provider: 'pool' }), /timeout/);
  assert.equal(busy, 2, 'one retry only');
  assert.equal(builder.list()[0].status, 'failed');
});

// ── 3. full-stack starter ────────────────────────────────────────────────────────────────────────────────────────
test('the full-stack starter is opt-in: React page, node:sqlite, scrypt + session roles, Stripe test-mode webhook, CI and Dockerfile', () => {
  assert.deepEqual(STARTER_TEMPLATES, ['fullstack']);
  assert.equal(starterKind({ spec: 'An HTTP API with GET /x' }), 'node-http');
  assert.equal(starterKind({ spec: 'An HTTP API with GET /x', template: 'fullstack' }), 'fullstack');
  const { kind, files } = starterFiles({ spec: 'x', project: 'Team Board', template: 'fullstack' });
  assert.equal(kind, 'fullstack');
  for (const f of ['package.json', 'src/app.js', 'src/db.js', 'src/auth.js', 'src/http.js', 'src/stripe.js', 'src/server.js', 'public/index.html', 'public/app.js', 'test/app.test.js', 'Dockerfile', '.dockerignore', '.github/workflows/ci.yml']) assert.ok(files[f], f);
  const pkg = JSON.parse(files['package.json']);
  assert.deepEqual([pkg.name, pkg.type, pkg.scripts.test, pkg.dependencies], ['team-board', 'module', 'node --test', undefined]);
  assert.match(files['src/db.js'], /from 'node:sqlite'/);
  assert.match(files['src/auth.js'], /scryptSync\(/); assert.match(files['src/auth.js'], /timingSafeEqual/); assert.match(files['src/auth.js'], /HttpOnly; SameSite=Lax/);
  assert.match(files['src/stripe.js'], /createHmac\('sha256'/); assert.match(files['src/stripe.js'], /TOLERANCE_SECONDS = 300/);
  assert.match(files['public/index.html'], /react@18\.3\.1/); assert.match(files['public/app.js'], /ReactDOM\.createRoot/);
  assert.match(files.Dockerfile, /^USER node$/m); assert.match(files.Dockerfile, /^CMD \["node", "src\/server\.js"\]$/m);
  assert.match(files['.github/workflows/ci.yml'], /run: npm test/); assert.match(files['.github/workflows/ci.yml'], /permissions:\n {2}contents: read/);
  assert.match(starterNote({ kind: 'fullstack', written: ['src/app.js'] }), /full-stack[\s\S]*router\.get\/post/);
  assert.match(describeBuild({ project: 'p', milestones: [], starter: true, template: 'fullstack', sandbox: 's' }).join('\n'), /full-stack starter/);
});

test('the full-stack starter\'s own tests pass under the no-network sandbox', { skip: !sandboxReady && 'needs Node >= 25 (permission model)' }, async t => {
  const { folder } = await scratch(t);
  const dir = path.join(folder, 'fs');
  await fs.mkdir(dir);
  const written = await writeStarterProject(dir, { spec: 'x', project: 'fs', template: 'fullstack' });
  assert.ok(written.written.includes('src/app.js'));
  const ran = await runConstrained(permissionTestArgs(dir), dir, { timeoutMs: 90_000 });
  assert.equal(ran.ok, true, `${ran.stdout}\n${ran.stderr}`.slice(-2000));
  assert.match(ran.stdout, /ℹ pass 4/);
});

test('a build request accepts template "fullstack" and refuses other templates', async t => {
  const { folder, workspace, onCleanup } = await scratch(t);
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const pool = fakePool(async () => reply(JSON.stringify(PLAN)));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool: pool.provider });
  const builder = createAppBuilder({ db, agent, pollMs: 10 });
  onCleanup(async () => { await builder.close(); await agent.close({ timeoutMs: 2000 }); db.close(); });
  const build = await builder.create({ spec: LEDGER_SPEC, project: 'p3', provider: 'pool', template: 'fullstack' });
  assert.equal(build.template, 'fullstack');
  assert.ok(build.approval.lines.some(l => /full-stack starter/.test(l)));
  await assert.rejects(builder.create({ spec: LEDGER_SPEC, project: 'p3', provider: 'pool', template: 'rails' }), /template must be one of: fullstack/);
});

// ── 4. the two new bench specs: reference apps pass their hidden tests under the sandbox ─────────────────────────────
for (const name of ['team-board', 'invoice-payments']) {
  test(`reference ${name} (full-stack starter + overlay) passes its hidden acceptance tests under the no-network sandbox`, { skip: !sandboxReady && 'needs Node >= 25 (permission model)' }, async t => {
    const { folder } = await scratch(t);
    const dir = path.join(folder, name);
    await fs.mkdir(dir);
    const spec = JSON.parse(await fs.readFile(path.join(BENCH, 'specs', `${name}.json`), 'utf8'));
    assert.equal(spec.template, 'fullstack');
    await writeStarterProject(dir, { spec: spec.spec, project: name, template: 'fullstack' });
    const overlay = path.join(BENCH, 'acceptance', 'reference', name);
    await fs.cp(overlay, dir, { recursive: true, force: true });
    const accept = path.join(BENCH, 'acceptance');
    const slash = p => p.replace(/\\/g, '/');
    const ran = await runConstrained(['--permission', `--allow-fs-read=${slash(dir)}`, `--allow-fs-read=${slash(accept)}`, `--allow-fs-write=${slash(dir)}`, '--test-timeout=20000', slash(path.join(accept, `${name}.test.mjs`))], dir, { timeoutMs: 120_000, env: { APP_DIR: dir } });
    const out = `${ran.stdout}\n${ran.stderr}`;
    assert.equal(ran.ok, true, out.slice(-3000));
    assert.match(out, /ℹ fail 0/);
    assert.ok(Number(/ℹ pass (\d+)/.exec(out)?.[1]) >= 9, out.slice(-800));
    // and the starter alone (no overlay) does not pass them: the hidden tests measure the spec's work
    const bare = path.join(folder, `${name}-bare`);
    await fs.mkdir(bare);
    await writeStarterProject(bare, { spec: spec.spec, project: name, template: 'fullstack' });
    const none = await runConstrained(['--permission', `--allow-fs-read=${slash(bare)}`, `--allow-fs-read=${slash(accept)}`, `--allow-fs-write=${slash(bare)}`, '--test-timeout=20000', slash(path.join(accept, `${name}.test.mjs`))], bare, { timeoutMs: 120_000, env: { APP_DIR: bare } });
    assert.equal(none.ok, false);
    // the gate on the starter's own tests for this spec: not enough (the model must add the spec's tests)
    const gate = await checkOwnTests(bare, spec.spec);
    assert.equal(gate.ok, false);
    assert.ok(gate.missing.length >= 4, JSON.stringify(gate.missing));
  });
}

test('full-stack builds: the planner is told not to list the starter modules, and a module that lost its exports is put back', async t => {
  const { planSystem } = await import('../server/agent/app-builder.js');
  const { guardStarterExports, FULLSTACK_GUARDED } = await import('../server/agent/app-starter.js');
  assert.match(planSystem({ maxMilestones: 4, template: 'fullstack' }), /NEVER list src\/auth\.js, src\/http\.js or src\/stripe\.js/);
  assert.doesNotMatch(planSystem({ maxMilestones: 4 }), /FULL-STACK STARTER/);
  const { folder } = await scratch(t);
  const dir = path.join(folder, 'g');
  await fs.mkdir(dir);
  await writeStarterProject(dir, { spec: 'x', project: 'g', template: 'fullstack' });
  assert.deepEqual(await guardStarterExports(dir, { kind: 'fullstack' }), []);
  const original = await fs.readFile(path.join(dir, 'src/auth.js'), 'utf8');
  await fs.writeFile(path.join(dir, 'src/auth.js'), 'export const auth = {};\n');
  await fs.appendFile(path.join(dir, 'src/http.js'), '\nexport const extra = 1;\n');
  const put = await guardStarterExports(dir, { kind: 'fullstack' });
  assert.deepEqual(put.map(p => p.file), ['src/auth.js']);
  assert.ok(put[0].lost.includes('registerAuthRoutes'));
  assert.equal(await fs.readFile(path.join(dir, 'src/auth.js'), 'utf8'), original);
  assert.match(await fs.readFile(path.join(dir, 'src/http.js'), 'utf8'), /export const extra = 1/, 'additions are kept');
  assert.deepEqual(await guardStarterExports(dir, { kind: 'node-http' }), []);
  assert.deepEqual(FULLSTACK_GUARDED, ['src/http.js', 'src/auth.js', 'src/stripe.js']);
});
