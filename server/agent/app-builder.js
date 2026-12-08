// Milestone app builder, first version (gauntlet r2 client #9, 2026-12-07: "Chandra cannot build a multi-file app from a
// spec", scored 1/10). A written spec becomes a milestone plan (scaffold → features → tests) asked of the model; a person
// approves the whole build ONCE — every milestone's declared paths, the local git commits, and running `npm test` on
// this computer — and then each milestone runs as a durable agent run with the 'app' budget profile and a pre-approved
// workspace plan (plan-approval.js). Writes outside a milestone's declared paths still stop and ask, through the usual
// run approval. After each milestone the project folder is committed to its own git repository (argv git, no shell);
// after the last one `npm test` runs inside the project folder only (safe-exec's NPM_CI allowlist, no shell).
//
// Honest limits: the Docker code sandbox runs code without host mounts, so it cannot see the project; tests therefore run
// on this computer with the user's permissions, which is why the build approval lists that step explicitly. Packages
// are not installed unless the request asks for it (then `npm install --ignore-scripts`, also listed in the approval).
// One fix round is attempted when tests fail. Nothing is pushed or deployed.
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { runFile, findNpmCli, NPM_CI, resolveCiCommand } from '../safe-exec.js';
import { allowedRelative } from './workspace.js';
import { normalizePlanEntries, PLAN_OPS } from './plan-approval.js';
import { AgentError, fail } from './schema.js';

const TERMINAL_RUN = new Set(['completed', 'failed', 'cancelled']);
// completed_with_failures: npm test passed, but a milestone failed its check even after its retry (so part of the plan is missing)
const BUILD_DONE = new Set(['rejected', 'completed', 'completed_tests_failing', 'completed_with_failures', 'failed', 'cancelled', 'interrupted']);
const KINDS = new Set(['scaffold', 'feature', 'tests', 'fix']);
const tail = (text, n = 4000) => { const s = String(text ?? ''); return s.length > n ? `…${s.slice(-n)}` : s; };

function minimalEnv(extra = {}) {
  const env = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'ComSpec', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key];
  return { ...env, ...extra };
}
export async function defaultGit(args, cwd) {
  const argv = ['-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', '-c', 'user.name=Chandra App Builder', '-c', 'user.email=app-builder@chandra.local', ...args];
  return runFile('git', argv, { cwd, timeout: 60_000, env: minimalEnv({ GIT_TERMINAL_PROMPT: '0' }), maxBuffer: 4 * 1024 * 1024 });
}
/** 'test' runs the allowlisted `npm test`; 'install' runs `npm install --ignore-scripts` (only when the build asked for it). */
export async function defaultNpm(kind, cwd, { timeoutMs = 180_000 } = {}) {
  const cli = findNpmCli();
  if (!cli) return { ok: false, exitCode: null, stdout: '', stderr: 'npm-cli.js was not found next to this Node', unavailable: true };
  const args = kind === 'test' ? NPM_CI[resolveCiCommand('npm test', cwd).fixed] : ['install', '--ignore-scripts', '--no-audit', '--no-fund'];
  try { const { stdout, stderr } = await runFile(process.execPath, [cli, ...args], { cwd, timeout: timeoutMs, env: minimalEnv({ CI: '1', NO_COLOR: '1' }), maxBuffer: 4 * 1024 * 1024 }); return { ok: true, exitCode: 0, stdout, stderr }; }
  catch (error) { return { ok: false, exitCode: typeof error.code === 'number' ? error.code : null, timedOut: Boolean(error.killed), stdout: error.stdout ?? '', stderr: error.stderr ?? String(error.message) }; }
}

/** `node --check` parses a file without running it. Used to verify a milestone's JavaScript before calling it done. */
export async function defaultCheckSyntax(file) {
  try { await runFile(process.execPath, ['--check', file], { timeout: 30_000, env: minimalEnv(), maxBuffer: 1024 * 1024 }); return { ok: true }; }
  catch (error) { return { ok: false, error: tail(String(error.stderr || error.message).replace(/\s+$/, ''), 600) }; }
}

// gauntlet r3: the real build's test file imported afterAll and expect from node:test, which has neither. Milestones that
// write tests get this reminder when the project uses the built-in runner.
export const NODE_TEST_REMINDER = `node:test reminder (tests run with "node --test"; this is NOT jest or vitest):
- import { test, describe, it, before, after, beforeEach, afterEach } from 'node:test'; import assert from 'node:assert/strict';
- Hooks are named before, after, beforeEach, afterEach. There is NO beforeAll, afterAll, expect() or any jest global.
- A test or hook callback that uses await must be async: test('name', async () => { ... }).
- Assertions: assert.equal(actual, expected), assert.deepEqual(a, b), assert.ok(value), assert.match(text, /re/), await assert.rejects(promise).
- HTTP tests: const server = createApp(); before(() => new Promise(r => server.listen(0, r))); after(() => server.close()); base URL \`http://127.0.0.1:\${server.address().port}\`; use the global fetch.
- Put tests in test/*.test.js and import app code with relative paths such as '../src/app.js'.`;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]s$/i;
export function usesNodeTest(request, plan) {
  if (!request.installDependencies) return true;     // built-ins only: node:test is the only runner there is
  const text = `${request.spec}\n${(plan?.milestones ?? []).map(m => m.goal).join('\n')}`;
  return /node:test|node --test/i.test(text) && !/\b(?:jest|vitest|mocha)\b/i.test(text);
}
export function writesTests(milestone) {
  return milestone.kind === 'tests' || milestone.kind === 'fix' || milestone.paths.some(p => TEST_PATH.test(p) || /^tests?\/?$/i.test(p));
}

const WRITE_TOOLS = new Set(['workspace.write', 'workspace.replace', 'workspace.edit', 'workspace.delete', 'workspace.rename']);
const fold = text => (process.platform === 'win32' ? text.toLowerCase() : text);
/** sha256 of every file in the project (not .git, not node_modules). Small projects only; stops at 2000 files. */
export async function snapshotProject(cwd) {
  const out = new Map();
  async function walk(dir, rel) {
    let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || out.size >= 2000) continue;
      const relative = rel ? `${rel}/${entry.name}` : entry.name, absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile()) out.set(relative, createHash('sha256').update(await fs.readFile(absolute)).digest('hex'));
    }
  }
  await walk(cwd, '');
  return out;
}
/**
 * Did a milestone do what its plan said? (gauntlet r3: milestone 2 reported "completed" though every write to src/app.js
 * failed.) Fails when a declared file is missing, nothing declared changed, a write-type tool call failed and the same path
 * was never written successfully afterwards, or a changed .js file or package.json does not parse.
 */
export async function verifyMilestone({ cwd, project, milestone, before, after, events = [], checkSyntax = defaultCheckSyntax, requireDeclared = true }) {
  const covers = file => milestone.paths.some(p => (p.endsWith('/') ? fold(file).startsWith(fold(p)) : fold(file) === fold(p)));
  const afterKeys = new Set([...after.keys()].map(fold));
  const changed = [...after.keys()].filter(file => before.get(file) !== after.get(file));
  const deleted = [...before.keys()].filter(file => !after.has(file));
  const problems = [];
  const declaredFiles = milestone.paths.filter(p => !p.endsWith('/'));
  if (requireDeclared) {
    for (const file of declaredFiles) if (!afterKeys.has(fold(file))) problems.push(`${file} is in the plan for this milestone but does not exist`);
    // Nothing changed is a failure unless every declared file already existed (an earlier milestone may have done the work;
    // the tests decide). A milestone that declares only folders must put something in them.
    const allExisted = declaredFiles.length > 0 && declaredFiles.every(file => [...before.keys()].some(k => fold(k) === fold(file)));
    if (![...changed, ...deleted].some(covers) && !allExisted) problems.push('no file declared for this milestone was created or changed');
  }
  const last = new Map(), prefix = `${project}/`;
  for (const event of events) {
    if (event.type !== 'tool_result' || !WRITE_TOOLS.has(event.data?.name)) continue;
    const raw = event.data.path ?? event.data.arguments?.path ?? event.data.arguments?.from;
    if (typeof raw !== 'string') continue;
    const relative = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    const key = fold(relative.startsWith(prefix) ? relative.slice(prefix.length) : relative);
    const result = event.data.result ?? {};
    last.set(key, result.ok === false ? { failed: true, tool: event.data.name, code: result.code ?? 'failed', error: String(result.error ?? '').slice(0, 160), path: relative } : { failed: false });
  }
  for (const [, outcome] of last) if (outcome.failed) problems.push(`${outcome.path}: ${outcome.tool} failed (${outcome.code}${outcome.error ? `: ${outcome.error}` : ''}) and was not written successfully afterwards`);
  for (const file of changed) {
    const absolute = path.join(cwd, ...file.split('/'));
    if (/\.[cm]?js$/i.test(file)) { const checked = await checkSyntax(absolute); if (!checked.ok) problems.push(`${file} does not parse: ${checked.error ?? 'syntax error'}`); }
    else if (/(?:^|\/)package\.json$/i.test(file)) { try { JSON.parse(await fs.readFile(absolute, 'utf8')); } catch (error) { problems.push(`${file} is not valid JSON: ${error.message.slice(0, 160)}`); } }
  }
  const unchanged = declaredFiles.filter(file => before.has(file) && before.get(file) === after.get(file));
  return { ok: problems.length === 0, problems, changed: changed.filter(covers), changedOutsidePlan: changed.filter(file => !covers(file)), deleted, unchanged };
}

function planSystem({ maxMilestones, install }) {
  return `You plan software builds for an autonomous coding agent. Reply with ONLY one JSON object, no prose and no code fences:
{"name":"short-app-name","milestones":[{"title":"...","kind":"scaffold|feature|tests","goal":"concrete work for this milestone","paths":["package.json","src/","test/"]}]}
Rules:
- 2 to ${maxMilestones} milestones, in the order scaffold, then features, then tests. Each milestone must be small enough to write in about 8 files.
- "paths" are relative to the project folder; a folder ends with "/". List every file or folder the milestone may create or change. Never list .env files, keys or secrets, and never the whole project.
- Node.js 20+ with ES modules ("type":"module"). ${install ? 'Packages may be added to package.json; they are installed with npm install --ignore-scripts before tests.' : 'Use ONLY Node built-in modules (node:http, node:fs, node:path, node:crypto, node:test, node:assert): no packages can be installed.'}
- The tests milestone writes tests that run with "npm test" (script: "node --test") and do not need network access.`;
}

/** Text with its still-open [ and { closed in order (strings respected), or null when brackets are mismatched. */
export function closeBrackets(text) {
  const stack = []; let inString = false, escaped = false, end = text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') inString = false; continue; }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') { if (stack.pop() !== ch) return null; if (!stack.length) { end = i + 1; break; } }
  }
  if (inString) return null;
  return text.slice(0, end).replace(/[\s,]+$/, '') + stack.reverse().join('');
}

export function parseMilestonePlan(text, { project, maxMilestones = 5 } = {}) {
  const raw = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/gi, '');
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) fail('plan_invalid', 'The model did not return a JSON milestone plan');
  let parsed, firstError;
  // small models sometimes add a stray bracket or a trailing remark after the object: try each closing brace from the last
  for (let close = end; close > start && parsed === undefined; close = raw.lastIndexOf('}', close - 1)) {
    try { parsed = JSON.parse(raw.slice(start, close + 1)); } catch (error) { firstError ??= error; }
  }
  if (parsed === undefined) {     // a missing closing bracket at the end (seen live): close what is still open
    const closed = closeBrackets(raw.slice(start));
    if (closed) { try { parsed = JSON.parse(closed); } catch { parsed = undefined; } }
  }
  if (parsed === undefined) {
    const at = Number(/position (\d+)/.exec(firstError?.message ?? '')?.[1] ?? -1);
    fail('plan_invalid', `The milestone plan is not valid JSON: ${firstError?.message ?? 'no object'}${at >= 0 ? ` (near: ${JSON.stringify(raw.slice(start + Math.max(0, at - 60), start + at + 20))})` : ''}`);
  }
  const list = parsed?.milestones;
  if (!Array.isArray(list) || list.length < 1 || list.length > maxMilestones) fail('plan_invalid', `The plan needs 1–${maxMilestones} milestones`);
  const milestones = list.map((m, index) => {
    if (!m || typeof m.title !== 'string' || !m.title.trim() || typeof m.goal !== 'string' || !m.goal.trim()) fail('plan_invalid', `Milestone ${index + 1} needs a title and a goal`);
    const kind = KINDS.has(m.kind) ? m.kind : index === 0 ? 'scaffold' : 'feature';
    if (!Array.isArray(m.paths) || !m.paths.length || m.paths.length > 32) fail('plan_invalid', `Milestone ${index + 1} needs 1–32 paths`);
    const entries = normalizePlanEntries(m.paths.map(p => ({ path: `${project}/${String(p).replace(/^[\\/]+/, '').replace(/^\.\//, '')}`, ops: [...PLAN_OPS] })));
    return { index, title: m.title.trim().slice(0, 200), kind, goal: m.goal.trim().slice(0, 4000), paths: entries.map(e => `${e.path.slice(project.length + 1)}${e.folder ? '/' : ''}`), entries };
  });
  return { name: typeof parsed.name === 'string' ? parsed.name.slice(0, 80) : project, milestones };
}

/**
 * A declared file implies creating the folders it sits in (gauntlet r3 bench: "src/app.js" was approved but
 * workspace.mkdir "src" stopped and asked). Adds mkdir-only entries for each parent folder inside the project, exact paths.
 */
export function withParentFolders(project, entries) {
  const extra = [];
  for (const entry of entries) {
    const parts = entry.path.split('/'), top = project.split('/').length;
    for (let i = top + 1; i <= parts.length - (entry.folder ? 0 : 1); i++) extra.push({ path: parts.slice(0, i).join('/'), ops: ['mkdir'] });
  }
  return extra.length ? normalizePlanEntries([...entries, ...extra]) : entries;
}

export function describeBuild({ project, milestones, runTests, installDependencies, sandbox, fixRounds = 1 }) {
  const lines = milestones.map(m => `Milestone ${m.index + 1} (${m.kind}): ${m.title}. May create, change, delete or rename without asking again: ${m.paths.map(p => `${project}/${p}`).join(', ')}.`);
  lines.push(`After each milestone: commit everything in ${project}/ to a local git repository there (created if missing). Nothing is pushed.`);
  if (installDependencies) lines.push(`Before tests: run "npm install --ignore-scripts" in ${project}/ (downloads packages from the npm registry; their install scripts are not run).`);
  lines.push('After each milestone its files are checked (declared files exist and changed, no failed write left behind, JavaScript parses with "node --check", which runs nothing). A milestone that fails the check is retried once with the same paths.');
  if (runTests) lines.push(`After the last milestone: run "npm test" in ${project}/ ON THIS COMPUTER, not in a sandbox (${sandbox}). The tests are code the model wrote and run with your user permissions. ${fixRounds === 0 ? 'If they fail, the failure is reported; no fix milestone runs.' : `If they fail, ${fixRounds === 1 ? 'one fix milestone runs' : `up to ${fixRounds} fix milestones run`} with the same paths and tests run once more after each.`}`);
  lines.push('Any write outside these paths, and any other approval-gated tool, still stops and asks.');
  return lines;
}

export function createAppBuilder({ db, agent, git = defaultGit, npm = defaultNpm, checkSyntax = defaultCheckSyntax, sandboxReason = 'the Docker code sandbox has no host mounts, so it cannot see the project', pollMs = 400, onEvent } = {}) {
  if (!db?.prepare || !agent?.startWithPlan || !agent?.complete || !agent?.workspacePolicy) fail('invalid_app_builder', 'The app builder needs the database and the agent service');
  const policy = agent.workspacePolicy;
  db.exec(`CREATE TABLE IF NOT EXISTS agent_app_builds (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, request_json TEXT NOT NULL, plan_json TEXT, approval_json TEXT,
    result_json TEXT NOT NULL DEFAULT '{}', error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, decided_by TEXT)`);
  for (const row of db.prepare("SELECT id FROM agent_app_builds WHERE status IN ('planning','running','waiting_for_run_approval')").all())
    db.prepare("UPDATE agent_app_builds SET status='interrupted', error=?, updated_at=? WHERE id=?").run('The service restarted during this build; start a new build to continue', Date.now(), row.id);
  const running = new Map();
  let closing = false;
  const read = id => db.prepare('SELECT * FROM agent_app_builds WHERE id=?').get(id);
  function view(row) {
    if (!row) return null;
    const request = JSON.parse(row.request_json);
    return { id: row.id, status: row.status, project: request.project, spec: request.spec.slice(0, 2000), model: request.model ?? null, provider: request.provider ?? null,
      runTests: request.runTests, installDependencies: request.installDependencies, fixRounds: request.fixRounds ?? 1, plan: row.plan_json ? JSON.parse(row.plan_json) : null,
      approval: row.approval_json ? JSON.parse(row.approval_json) : null, result: JSON.parse(row.result_json), error: row.error, decidedBy: row.decided_by ?? null, createdAt: row.created_at, updatedAt: row.updated_at };
  }
  function update(id, changes) {
    const row = read(id), now = Date.now();
    db.prepare('UPDATE agent_app_builds SET status=?, plan_json=?, approval_json=?, result_json=?, error=?, updated_at=? WHERE id=?').run(
      changes.status ?? row.status, changes.plan !== undefined ? JSON.stringify(changes.plan) : row.plan_json, changes.approval !== undefined ? JSON.stringify(changes.approval) : row.approval_json,
      changes.result !== undefined ? JSON.stringify(changes.result) : row.result_json, changes.error !== undefined ? changes.error : row.error, now, id);
    const next = view(read(id));
    try { onEvent?.({ type: 'app_build', build: next }); } catch { /* events are advisory */ }
    return next;
  }
  function normalizeRequest(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid_request', 'A build request is required');
    for (const key of Object.keys(input)) if (!['spec', 'project', 'model', 'provider', 'runTests', 'installDependencies', 'maxMilestones', 'fixRounds'].includes(key)) fail('invalid_request', `Unsupported build field: ${key}`);
    const fixRounds = input.fixRounds ?? 1;
    if (!Number.isInteger(fixRounds) || fixRounds < 0 || fixRounds > 3) fail('invalid_request', 'fixRounds must be 0–3');
    if (typeof input.spec !== 'string' || input.spec.trim().length < 20 || input.spec.length > 20000) fail('invalid_request', 'spec must be 20–20000 characters');
    if (typeof input.project !== 'string') fail('invalid_request', 'project must be a workspace-relative folder name');
    const project = allowedRelative(input.project.replace(/[\\/]+$/, '')).join('/');
    if (input.provider !== undefined && !['ollama', 'pool'].includes(input.provider)) fail('invalid_provider', 'Builds use local Ollama or the private model pool');
    if (input.model !== undefined && (typeof input.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,199}$/.test(input.model))) fail('invalid_request', 'model must be an exact model name');
    const maxMilestones = input.maxMilestones ?? 4;
    if (!Number.isInteger(maxMilestones) || maxMilestones < 2 || maxMilestones > 6) fail('invalid_request', 'maxMilestones must be 2–6');
    return { spec: input.spec.trim(), project, ...(input.model ? { model: input.model } : {}), ...(input.provider ? { provider: input.provider } : {}), runTests: input.runTests !== false, installDependencies: input.installDependencies === true, maxMilestones, fixRounds };
  }

  /** Plan a build: one model call for the milestone plan, then wait for one approval. Nothing is written yet. */
  async function create(input, { signal } = {}) {
    if (closing) fail('agent_closed', 'The app builder is shutting down');
    const request = normalizeRequest(input), id = randomUUID(), now = Date.now();
    db.prepare("INSERT INTO agent_app_builds(id,status,request_json,created_at,updated_at) VALUES (?,'planning',?,?,?)").run(id, JSON.stringify(request), now, now);
    try {
      const messages = [{ role: 'system', content: planSystem(request) }, { role: 'user', content: `Project folder: ${request.project}/\n\nSpec (from the user):\n${request.spec}` }];
      let answer = await agent.complete({ provider: request.provider, model: request.model, messages, maxOutputTokens: 2048, ...(signal ? { signal } : {}) });
      let parsedPlan;
      try { parsedPlan = parseMilestonePlan(answer.text, { project: request.project, maxMilestones: request.maxMilestones }); }
      catch (error) {
        if (error.code !== 'plan_invalid') throw error;
        // one more ask, with the parse error (gauntlet r3 bench: 5 of 5 qwen3:14b plans once came back as broken JSON)
        const retry = [...messages, { role: 'assistant', content: String(answer.text ?? '').slice(0, 6000) }, { role: 'user', content: `That reply could not be used: ${error.message}. Reply again with ONLY the corrected JSON object.` }];
        answer = await agent.complete({ provider: request.provider, model: request.model, messages: retry, maxOutputTokens: 2048, ...(signal ? { signal } : {}) });
        parsedPlan = parseMilestonePlan(answer.text, { project: request.project, maxMilestones: request.maxMilestones });
      }
      const plan = { ...parsedPlan, plannedBy: { provider: answer.provider, model: answer.model, ...(answer.pool ? { host: answer.pool.host, poolModel: answer.pool.model } : {}) } };
      const lines = describeBuild({ ...request, milestones: plan.milestones, sandbox: sandboxReason });
      return update(id, { status: 'awaiting_approval', plan, approval: { summary: `Build "${plan.name}" in ${request.project}/ in ${plan.milestones.length} milestones`, lines, approveWith: `POST /api/agent/apps/${id}/approve {"approved":true}` } });
    } catch (error) {
      update(id, { status: 'failed', error: `${error.code ?? 'plan_failed'}: ${String(error.message).slice(0, 500)}` });
      throw error;
    }
  }
  function approve(id, decision, { decidedBy = 'local' } = {}) {
    const row = read(id); if (!row) fail('build_not_found', 'Build not found');
    if (!decision || typeof decision.approved !== 'boolean' || Object.keys(decision).some(k => k !== 'approved')) fail('invalid_approval', 'approved (boolean) is required');
    if (row.status !== 'awaiting_approval') fail('approval_mismatch', `Build is ${row.status}, not awaiting approval`);
    db.prepare('UPDATE agent_app_builds SET decided_by=? WHERE id=?').run(String(decidedBy).slice(0, 200), id);
    if (!decision.approved) return update(id, { status: 'rejected' });
    const next = update(id, { status: 'running', result: { milestones: [], startedAt: Date.now() } });
    const work = execute(id).catch(error => { if (!BUILD_DONE.has(read(id)?.status)) update(id, { status: 'failed', error: `${error.code ?? 'build_failed'}: ${String(error.message).slice(0, 500)}` }); })
      .finally(() => running.delete(id));
    running.set(id, { promise: work, cancelled: false, runId: null });
    return next;
  }
  function cancel(id) {
    const row = read(id); if (!row) fail('build_not_found', 'Build not found');
    if (BUILD_DONE.has(row.status)) return view(row);
    const live = running.get(id);
    if (live) { live.cancelled = true; if (live.runId) { try { agent.cancel(live.runId); } catch { /* already terminal */ } } }
    return update(id, { status: 'cancelled' });
  }

  async function waitForRun(buildId, runId) {
    const live = running.get(buildId);
    if (live) live.runId = runId;
    for (;;) {
      const run = agent.get(runId);
      if (TERMINAL_RUN.has(run.status)) return run;
      if (live?.cancelled || closing) return agent.cancel(runId);
      const want = run.status === 'awaiting_approval' ? 'waiting_for_run_approval' : 'running';
      if (read(buildId).status !== want && !BUILD_DONE.has(read(buildId).status)) update(buildId, { status: want });
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  }
  async function commit(cwd, message) {
    await git(['add', '-A'], cwd);
    const status = (await git(['status', '--porcelain'], cwd)).stdout.trim();
    if (!status) return { committed: false, files: [] };
    await git(['commit', '-q', '--no-verify', '-m', message], cwd);
    const sha = (await git(['rev-parse', 'HEAD'], cwd)).stdout.trim();
    const files = (await git(['show', '--name-only', '--format=', 'HEAD'], cwd)).stdout.split(/\r?\n/).filter(Boolean);
    return { committed: true, sha, files };
  }
  function milestoneGoal(request, plan, milestone, extra = '') {
    const p = request.project;
    return `You are building one milestone of an app in the workspace folder "${p}/". Every path you use starts with "${p}/".

SPEC (the user's request):
${request.spec}

WHOLE PLAN:
${plan.milestones.map(m => `${m.index + 1}. [${m.kind}] ${m.title}`).join('\n')}

THIS MILESTONE (${milestone.index + 1} of ${plan.milestones.length}, ${milestone.kind}): ${milestone.title}
${milestone.goal}
${extra}
Already approved for this milestone, no per-file approval needed: ${milestone.paths.map(x => `${p}/${x}`).join(', ')}.
How to work: use workspace.list and workspace.read to see what earlier milestones wrote. Create a NEW file with workspace.write {path, content, createOnly:true, createParents:true}. Replace a whole EXISTING file with workspace.write {path, content, overwrite:true}. Change part of an existing file with workspace.replace {path, find, replace}, where find is exact text copied from workspace.read. If a write is refused, its result shows the file's current content: use it; never guess a hash. Write every file the milestone lists. Write complete, working code with no placeholders; keep each file under about 150 lines. ${request.installDependencies ? 'Packages may be listed in package.json.' : 'Use only Node built-in modules; no package can be installed.'} package.json must have "type":"module" and a "test" script "node --test". Do not run code; tests are run by the builder after the last milestone. When this milestone is done, reply with a short summary of the files you wrote.${usesNodeTest(request, plan) && writesTests(milestone) ? `\n\n${NODE_TEST_REMINDER}` : ''}`;
  }
  async function runMilestone(id, request, plan, milestone, extra, attempt = 1) {
    const run = await agent.startWithPlan({ requestId: `app:${id}:m${milestone.index + 1}${milestone.kind === 'fix' ? `:fix${milestone.round}` : ''}${attempt > 1 ? `:retry${attempt - 1}` : ''}`, conversationId: `app:${id}${attempt > 1 ? `:retry${attempt - 1}` : ''}`,
      goal: milestoneGoal(request, plan, milestone, extra), model: request.model ?? (request.provider === 'pool' ? 'pool:default' : process.env.FRAYMUS_DEFAULT_MODEL || 'fraynix-dreamer-ultimate:8b'),
      ...(request.provider ? { provider: request.provider } : {}), budgetProfile: 'app' },
    { summary: `App build ${id}, milestone ${milestone.index + 1}: ${milestone.title}`, entries: withParentFolders(request.project, milestone.entries), approvedBy: `app-build:${id}` });
    return waitForRun(id, run.id);
  }
  async function execute(id) {
    const request = JSON.parse(read(id).request_json), plan = JSON.parse(read(id).plan_json);
    await policy.mkdir(request.project);
    const cwd = (await policy.resolve(request.project, { directory: true })).path;
    const result = { milestones: [], startedAt: Date.now() };
    const save = changes => update(id, { ...changes, result });
    let repo = true;
    try { await fs.lstat(path.join(cwd, '.git')); } catch { repo = false; }
    if (!repo) { await git(['init', '-q'], cwd); result.git = { initialized: true }; }
    const cancelled = () => running.get(id)?.cancelled || closing;
    // One attempt of one milestone: run it, check what it actually did, commit whatever it wrote.
    async function attemptMilestone(milestone, extra, attempt, { requireDeclared = true, commitMessage } = {}) {
      // the folders a declared file sits in are part of the approved plan: make them now, so a forgotten createParents
      // cannot fail the milestone (gauntlet r3 bench: three ENOENT writes in the first milestone)
      for (const entry of milestone.entries) {
        const parts = entry.path.split('/'), folder = entry.folder ? entry.path : parts.slice(0, -1).join('/');
        if (folder && folder !== request.project && folder.startsWith(`${request.project}/`)) { try { await policy.mkdir(folder); } catch { /* the run reports it */ } }
      }
      const before = await snapshotProject(cwd);
      result.current = { index: milestone.index, kind: milestone.kind, title: milestone.title, attempt, startedAt: Date.now() };
      save({});
      const run = await runMilestone(id, request, plan, milestone, extra, attempt);
      delete result.current;
      const after = await snapshotProject(cwd);
      let events = [];
      try { events = agent.events?.(run.id) ?? []; } catch { events = []; }
      const verification = await verifyMilestone({ cwd, project: request.project, milestone, before, after, events, checkSyntax, requireDeclared });
      if (run.status !== 'completed') verification.problems.unshift(`the agent run ${run.status}${run.error?.code ? ` (${run.error.code}: ${String(run.error.message ?? '').slice(0, 200)})` : ''}`);
      const ok = run.status === 'completed' && verification.ok;
      const record = { index: milestone.index, title: milestone.title, kind: milestone.kind, attempt, runId: run.id, status: ok ? 'completed' : run.status === 'cancelled' ? 'cancelled' : 'failed', runStatus: run.status,
        ...(run.error ? { error: run.error } : {}), verification: { ok, problems: verification.problems.slice(0, 12), changed: verification.changed.slice(0, 40), unchanged: verification.unchanged, changedOutsidePlan: verification.changedOutsidePlan.slice(0, 20) },
        usage: run.usage, provider: run.provider, model: run.model };
      try { record.commit = await commit(cwd, commitMessage ?? `Milestone ${milestone.index + 1}: ${milestone.title}${attempt > 1 ? ` (retry ${attempt - 1})` : ''}${ok ? '' : ' (check failed)'}`); }
      catch (error) { record.commit = { committed: false, error: String(error.stderr || error.message).slice(0, 500) }; }
      result.milestones.push(record);
      addUsage(run.usage);
      save({});
      return record;
    }
    const usage = result.usage = { inputTokens: 0, outputTokens: 0, runs: 0 };
    function addUsage(u) { usage.runs++; usage.inputTokens += Number(u?.inputTokens) || 0; usage.outputTokens += Number(u?.outputTokens) || 0; }
    const retryNote = record => `\nPREVIOUS ATTEMPT OF THIS MILESTONE FAILED THE BUILDER'S CHECK:\n${record.verification.problems.map(p => `- ${p}`).join('\n')}\nFix exactly these problems now. Start with workspace.list on "${request.project}/" and workspace.read every file you will change. Use workspace.write overwrite:true to replace a whole file and workspace.replace for a small change.\n`;
    const failedMilestones = [];
    for (const milestone of plan.milestones) {
      if (cancelled()) return save({ status: 'cancelled' });
      let record = await attemptMilestone(milestone, '', 1);
      if (record.status === 'failed' && !cancelled()) record = await attemptMilestone(milestone, retryNote(record), 2);
      if (record.status === 'cancelled' || cancelled()) return save({ status: 'cancelled', error: `Milestone ${milestone.index + 1} was cancelled` });
      if (record.status !== 'completed') failedMilestones.push(milestone.index + 1);
    }
    const milestoneError = failedMilestones.length ? `Milestone${failedMilestones.length > 1 ? 's' : ''} ${failedMilestones.join(', ')} failed the check after a retry` : null;
    if (milestoneError) save({ error: milestoneError });
    let hasTests = false;
    try { hasTests = typeof JSON.parse(await fs.readFile(path.join(cwd, 'package.json'), 'utf8'))?.scripts?.test === 'string'; } catch { hasTests = false; }
    if (request.installDependencies && hasTests) { const installed = await npm('install', cwd); result.install = { ok: installed.ok, exitCode: installed.exitCode, output: tail(`${installed.stdout}\n${installed.stderr}`, 2000) }; save({}); }
    if (!request.runTests) return save({ status: failedMilestones.length ? 'failed' : 'completed' });
    if (!hasTests) { result.tests = { ran: false, reason: 'package.json has no test script' }; return save({ status: failedMilestones.length ? 'failed' : 'completed_tests_failing' }); }
    const allEntries = normalizePlanEntries(plan.milestones.flatMap(m => m.entries));
    const fixRounds = request.fixRounds ?? 1;
    result.testRuns = [];
    for (let round = 0; round <= fixRounds; round++) {
      const tested = await npm('test', cwd);
      result.tests = { ran: true, host: true, sandboxed: false, round, ok: tested.ok, exitCode: tested.exitCode, ...(tested.timedOut ? { timedOut: true } : {}), output: tail(`${tested.stdout}\n${tested.stderr}`) };
      result.testRuns.push({ round, ok: tested.ok, exitCode: tested.exitCode, ...(tested.timedOut ? { timedOut: true } : {}) });
      save({});
      if (tested.ok) return save({ status: failedMilestones.length ? 'completed_with_failures' : 'completed' });
      if (round === fixRounds || cancelled()) break;
      // The fix round: the failing output goes back to the model (with the node:test reminder when that is the runner).
      const fix = { index: plan.milestones.length + round, kind: 'fix', round: round + 1, title: 'Make npm test pass', goal: 'npm test failed. Read the failing tests and the code they test, find the cause, and fix the code (or a wrong test). Keep the spec\'s behaviour.',
        paths: [...new Set(plan.milestones.flatMap(m => m.paths))], entries: allEntries };
      const testOutput = `\nnpm test output (last part):\n${tail(result.tests.output, 4000)}\n`;
      let record = await attemptMilestone(fix, testOutput, 1, { requireDeclared: false, commitMessage: `Fix failing tests (round ${round + 1})` });
      // a fix that leaves a file unparseable or a failed write behind gets the same one retry as any milestone
      if (record.status === 'failed' && !cancelled()) record = await attemptMilestone(fix, `${testOutput}${retryNote(record)}`, 2, { requireDeclared: false, commitMessage: `Fix failing tests (round ${round + 1}, retry)` });
      if (record.status === 'cancelled' || cancelled()) return save({ status: 'cancelled' });
    }
    return save({ status: failedMilestones.length ? 'failed' : 'completed_tests_failing' });
  }
  /** The project's local git history (argv git, read-only), newest first. */
  async function gitLog(id, { limit = 30 } = {}) {
    const row = read(id); if (!row) fail('build_not_found', 'Build not found');
    const request = JSON.parse(row.request_json);
    let cwd;
    try { cwd = (await policy.resolve(request.project, { directory: true })).path; } catch { return { commits: [] }; }
    try { await fs.lstat(path.join(cwd, '.git')); } catch { return { commits: [] }; }
    try {
      const out = (await git(['log', `-n${Math.min(100, Math.max(1, limit))}`, '--format=%H%x09%ci%x09%s'], cwd)).stdout;
      return { commits: out.split(/\r?\n/).filter(Boolean).map(line => { const [sha, date, ...subject] = line.split('\t'); return { sha, date, subject: subject.join('\t') }; }) };
    } catch (error) { return { commits: [], error: String(error.stderr || error.message).slice(0, 300) }; }
  }
  async function close() {
    closing = true;
    await Promise.allSettled([...running.values()].map(live => live.promise));
  }
  return { create, approve, cancel, close, gitLog, get: id => view(read(id)), list: () => db.prepare('SELECT * FROM agent_app_builds ORDER BY created_at DESC LIMIT 50').all().map(view), _running: running };
}

/** Agent tool: propose a build (plans it, writes nothing). The person approves it with POST /api/agent/apps/:id/approve. */
export function createAppBuilderTools(getBuilder) {
  return [{
    name: 'app.propose', group: 'coding',
    description: 'Turn a written app spec into a milestone build plan (scaffold, features, tests) for the app builder. Writes nothing: it returns the plan and its plain-language approval lines; the user approves the whole build once, then each milestone runs as its own agent run, commits to git, and npm test runs at the end.',
    parameters: { type: 'object', additionalProperties: false, required: ['spec', 'project'], properties: {
      spec: { type: 'string', minLength: 20, maxLength: 20000 }, project: { type: 'string', minLength: 1, maxLength: 200 },
      runTests: { type: 'boolean' }, installDependencies: { type: 'boolean' } } },
    execute: async ({ args, signal }) => {
      const builder = getBuilder();
      if (!builder) throw new AgentError('app_builder_unavailable', 'The app builder is not running');
      const build = await builder.create(args, { signal });
      return { buildId: build.id, status: build.status, approval: build.approval, milestones: build.plan?.milestones.map(m => ({ title: m.title, kind: m.kind, paths: m.paths })) };
    },
  }];
}
