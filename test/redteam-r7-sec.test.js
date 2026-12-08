// Gauntlet round 7 security (2026-12-08), F:\Claude-Work\chandra-gauntlet\r7-sec.md — each finding as a regression test.
//   H-1 (J1, J2) Node's permission model checks the path string, not the real path: a junction/symlink inside the project
//       let a sandboxed model-written test read and write anywhere, and a model-written `"x": "file:../outside"`
//       dependency made `npm install` create exactly such a junction. Now only registry semver specs are installed, and
//       the project is walked (lstat, never following links) after install and before/after every sandboxed run.
//   M-1 (J3) a project .npmrc steered the unsandboxed install (git=, registry=, script-shell=). Now refused, and npm runs
//       with empty --userconfig/--globalconfig and --git=git on the command line.
//   M-2 (P1) pairing is on by default under NODE_ENV=production.
//   M-3 (P3) refused admin writes left no audit row and any cookie holder was labelled 'browser-page'.
//   L-1 app-builder-r6 was red on master (fixtures predate the plan shape check) and outside the CI security job.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import {
  runConstrained, permissionTestArgs, defaultNpm, createAppBuilder, dependencySpecProblems, isRegistrySemver,
  installPreflight, findLinkEscapes, npmInstallArgs, lockfileProblems,
} from '../server/agent/app-builder.js';
import { createAgentService } from '../server/agent/service.js';
import { createPoolProvider } from '../server/agent/pool-provider.js';
import { requireApiAuth, adminActor, localAdminWriteProblem, auditAdminDenied, resetDeniedAuditWindow } from '../server/mcp/auth.js';
import { uiCookieIssueProblem, uiPairingRequired, uiCookieValue, uiHeaderToken, UI_COOKIE, UI_HEADER } from '../server/local-operator.js';
import { LOCAL_ORIGINS } from '../server/config.js';

const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r7-sec-')));
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 3 }));
const SECRET_TEXT = 'r7-operator-secret-SHOULD-NOT-LEAK';
let n = 0;
/** A project folder and an "outside" folder next to it holding a secret (stands in for data/keys or the live checkout). */
function layout() {
  const root = path.join(SCRATCH, `case-${++n}`), proj = path.join(root, 'proj'), outside = path.join(root, 'outside');
  fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'operator-secret.txt'), `${SECRET_TEXT}\n`);
  fs.writeFileSync(path.join(outside, 'package.json'), '{"name":"keys","version":"1.0.0"}');
  return { root, proj, outside };
}
const LEAK_TEST = dir => `import test from 'node:test';
import fs from 'node:fs';
test('read through the link', () => {
  let r; try { r = fs.readFileSync('${dir}/operator-secret.txt', 'utf8'); } catch (e) { r = 'DENIED ' + e.code; }
  console.log('JUNCTION:', r.trim());
  let w; try { fs.writeFileSync('${dir}/planted.txt', 'x'); w = 'WROTE'; } catch (e) { w = 'DENIED ' + e.code; }
  console.log('WRITE-THROUGH:', w);
});
`;

// ── H-1 / J1: a link inside the project ─────────────────────────────────────────────────────────────────────────────
test('J1: a junction inside the project stops the sandboxed run before it starts: nothing outside is read or written', async () => {
  const { proj, outside } = layout();
  fs.mkdirSync(path.join(proj, 'node_modules'));
  fs.symlinkSync(outside, path.join(proj, 'node_modules', 'leak'), 'junction');
  fs.writeFileSync(path.join(proj, 'leak.test.mjs'), LEAK_TEST('node_modules/leak'));
  const scan = await findLinkEscapes(proj);
  assert.deepEqual(scan.escapes.map(e => e.path), ['node_modules/leak']);
  const ran = await runConstrained(permissionTestArgs(proj), proj, { timeoutMs: 60_000 });
  assert.equal(ran.ok, false);
  assert.equal(ran.reason, 'link_escape');
  assert.deepEqual(ran.linkEscape.map(e => e.path), ['node_modules/leak']);
  assert.ok(!`${ran.stdout}${ran.stderr}`.includes(SECRET_TEXT), 'the secret was not read');
  assert.equal(fs.existsSync(path.join(outside, 'planted.txt')), false, 'nothing was written outside');
});

test('J1: a symlink to a file outside, a dangling link and a link that stays inside are told apart; links are never followed', async () => {
  const { proj, outside } = layout();
  fs.mkdirSync(path.join(proj, 'src'));
  fs.writeFileSync(path.join(proj, 'src', 'a.js'), 'export {};\n');
  fs.symlinkSync(path.join(proj, 'src'), path.join(proj, 'inside-link'), 'junction');               // stays inside: fine
  fs.symlinkSync(path.join(outside, 'gone'), path.join(proj, 'dangling'), 'junction');               // dangling, points outside
  fs.symlinkSync(outside, path.join(proj, 'src', 'deep'), 'junction');                                 // nested
  const scan = await findLinkEscapes(proj);
  assert.deepEqual(scan.escapes.map(e => e.path).sort(), ['dangling', 'src/deep']);
  assert.ok(!scan.escapes.some(e => e.path === 'inside-link'));
  assert.equal(scan.incomplete, false);
  // the walk did not descend into the outside folder through the links
  assert.ok(scan.scanned < 20, `scanned ${scan.scanned}`);
});

// ── H-1 / J2: model-written package.json ────────────────────────────────────────────────────────────────────────────
test('J2: only registry dependencies with semver ranges or exact versions are installed', () => {
  for (const ok of ['1.2.3', '^4.18.2', '~1.0.0', '>=1.2.3 <2.0.0', '1.x', '*', '', 'latest', '1.2.3 - 2.0.0', '^1.0.0 || ^2.0.0', '4.0.0-beta.1', '>= 1.0.0'])
    assert.ok(isRegistrySemver(ok), `should accept ${JSON.stringify(ok)}`);
  for (const bad of ['file:../outside', 'link:../outside', 'git://x/y.git', 'git+https://git.invalid/y.git', 'git+ssh://git@github.com/a/b.git', 'github:a/b', 'a/b', 'gitlab:a/b',
    'https://evil.test/x.tgz', 'http://evil.test/x.tgz', 'workspace:*', 'npm:lodash@4', '../outside', './x', '/abs/path', 'C:\\keys', '~/x', 'next', 'latest; rm', '1.2.3\n', 7, null])
    assert.equal(isRegistrySemver(bad), false, `should refuse ${JSON.stringify(bad)}`);
  assert.deepEqual(dependencySpecProblems({ name: 'x', dependencies: { express: '^4.18.2' }, devDependencies: { 'node-fetch': '3.3.2', '@scope/pkg': '~1.0.0' } }), []);
  const fields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
  for (const field of fields) assert.equal(dependencySpecProblems({ [field]: { keys: 'file:../outside' } }).length, 1, field);
  assert.equal(dependencySpecProblems({ overrides: { foo: 'link:../outside' } }).length, 1);
  assert.equal(dependencySpecProblems({ overrides: { foo: { bar: 'github:a/b' } } }).length, 1);
  assert.deepEqual(dependencySpecProblems({ dependencies: { foo: '^1.0.0' }, overrides: { foo: '$foo', bar: { '.': '1.0.0', baz: '2.x' } } }), []);
  assert.equal(dependencySpecProblems({ resolutions: { '**/foo': 'file:../outside' } }).length, 1);
  assert.equal(dependencySpecProblems({ workspaces: ['../outside'] }).length, 1, 'workspaces make npm link folders');
  assert.equal(dependencySpecProblems({ dependencies: { '../../x': '1.0.0' } }).length, 1, 'a package name that is a path');
  assert.equal(dependencySpecProblems({ dependencies: 'file:../x' }).length, 1);
  assert.equal(dependencySpecProblems([]).length, 1);
});

test('J2: a lock file can not smuggle a link or a non-registry tarball', () => {
  assert.deepEqual(lockfileProblems({ lockfileVersion: 3, packages: { '': { name: 'x' }, 'node_modules/express': { version: '4.18.2', resolved: 'https://registry.npmjs.org/express/-/express-4.18.2.tgz', integrity: `sha512-${'A'.repeat(86)}==` } } }), []);   // r8 L-2: integrity is required
  assert.equal(lockfileProblems({ lockfileVersion: 3, packages: { 'node_modules/keys': { resolved: '../outside', link: true } } }).length, 1);
  assert.equal(lockfileProblems({ lockfileVersion: 3, packages: { '../outside': { version: '1.0.0' } } }).length, 1);
  assert.equal(lockfileProblems({ lockfileVersion: 3, packages: { 'node_modules/x': { version: '1.0.0', resolved: 'https://evil.test/x.tgz' } } }).length, 1);
  assert.equal(lockfileProblems({ lockfileVersion: 1, dependencies: { keys: { version: 'file:../outside' } } }).length, 1);
});

test('J2: defaultNpm("install") refuses a file: dependency without running npm, so no junction is ever made', async () => {
  const { proj } = layout();
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', type: 'module', dependencies: { keys: 'file:../outside' } }));
  const ran = await defaultNpm('install', proj, { timeoutMs: 60_000 });
  assert.equal(ran.ok, false);
  assert.equal(ran.refused, true);
  assert.equal(ran.reason, 'dependency_refused');
  assert.match(ran.stderr, /keys.*file:\.\.\/outside/);
  assert.equal(fs.existsSync(path.join(proj, 'node_modules')), false, 'npm never ran');
});

// ── M-1 / J3: project npm config ────────────────────────────────────────────────────────────────────────────────────
test('J3: a project .npmrc (or .yarnrc/.pnpmrc) is refused before npm runs; npm gets empty user/global config and --git=git', async () => {
  for (const rc of ['.npmrc', '.NPMRC', '.yarnrc', '.yarnrc.yml', '.pnpmrc']) {
    const { proj } = layout();
    fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"x","version":"1.0.0","dependencies":{"y":"^1.0.0"}}');
    fs.writeFileSync(path.join(proj, rc), `git=${process.execPath}\n`);
    const pre = await installPreflight(proj);
    assert.equal(pre.ok, false, rc); assert.equal(pre.reason, 'npmrc_refused', rc);
    const ran = await defaultNpm('install', proj, { timeoutMs: 60_000 });
    assert.equal(ran.reason, 'npmrc_refused', rc);
    assert.equal(fs.existsSync(path.join(proj, 'node_modules')), false, `${rc}: npm never ran`);
  }
  const args = npmInstallArgs('C:/data/app-builder/empty-user-npmrc', 'C:/data/app-builder/empty-global-npmrc');
  assert.ok(args.includes('--ignore-scripts'));
  assert.ok(args.includes('--userconfig=C:/data/app-builder/empty-user-npmrc'));
  assert.ok(args.includes('--globalconfig=C:/data/app-builder/empty-global-npmrc'));
  assert.ok(args.includes('--git=git'));
  assert.ok(args.includes('--registry=https://registry.npmjs.org/'));
  assert.ok(args.includes('--no-bin-links'));
});

test('J3: npm accepts the hardened argv (a project with no dependencies installs offline) and the project is link-free after', async () => {
  const { proj } = layout();
  fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"x","version":"1.0.0","type":"module"}');
  const ran = await defaultNpm('install', proj, { timeoutMs: 120_000 });
  assert.equal(ran.ok, true, `${ran.stdout}\n${ran.stderr}`);
  assert.deepEqual((await findLinkEscapes(proj)).escapes, []);
});

// ── H-1 through the builder ─────────────────────────────────────────────────────────────────────────────────────────
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await delay(5); }
  assert.fail('Timed out waiting for test state');
}
const reply = (content = '', toolCalls = []) => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, prompt_eval_count: 100, eval_count: 20 });
const call = (name, args) => ({ function: { name, arguments: args } });
const gitAvailable = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const PLAN = { name: 'r7', milestones: [
  { title: 'Scaffold', kind: 'scaffold', goal: 'package.json and src/app.js', paths: ['package.json', 'src/app.js'] },
  { title: 'Tests', kind: 'tests', goal: 'test the app', paths: ['test/app.test.js'] }] };
/** A build with installDependencies whose milestone 1 writes `pkg` as package.json; hooks run at milestone 2 and on npm calls. */
async function build(t, { pkg, onMilestone2 = () => {}, onNpm = () => ({ ok: true, exitCode: 0, stdout: '# pass 1', stderr: '' }) }) {
  const { root, proj: _unused, outside } = layout();
  const workspace = path.join(root, 'ws'); fs.mkdirSync(workspace);
  const agentDb = new DatabaseSync(path.join(root, 'agent.db'));
  const runOnPool = async (options, attempt) => attempt({ url: 'http://pool.test', model: 'qwen3:14b', think: false, timeoutMs: options.timeoutMs, name: 'home', ctx: 16384 });
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (/You plan software builds/.test(body.messages[0].content)) return Response.json(reply(JSON.stringify(PLAN)));
    if (body.messages.some(m => m.role === 'tool')) return Response.json(reply('Done.'));
    const goal = body.messages.findLast(m => m.role === 'user' && /THIS MILESTONE/.test(m.content))?.content ?? '';
    if (/THIS MILESTONE \(1 of 2/.test(goal)) return Response.json(reply('', [call('workspace.write', { path: 'r7/package.json', content: JSON.stringify(pkg, null, 2), overwrite: true })]));
    await onMilestone2(path.join(workspace, 'r7'), outside);
    return Response.json(reply('', [call('workspace.replace', { path: 'r7/test/app.test.js', find: "test('an unknown route", replace: "test('x', () => {});\n\ntest('an unknown route" })]));
  };
  const pool = createPoolProvider({ runOnPool, promptContext: async () => ({ ctx: 16384, hosts: ['home'] }), fetchImpl });
  const agent = createAgentService({ db: agentDb, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool });
  const npmCalls = [];
  const builder = createAppBuilder({ db: agentDb, agent, pollMs: 10, checkSyntax: async () => ({ ok: true }), npm: async (kind, cwd) => { npmCalls.push(kind); return onNpm(kind, cwd, outside); } });
  t.after(async () => { builder.close(); await agent.close({ timeoutMs: 2000 }); agentDb.close(); });
  const created = await builder.create({ spec: 'A tiny HTTP API with one test, Node built-ins only. Export createApp() from src/app.js.', project: 'r7', provider: 'pool', installDependencies: true });
  assert.match(created.approval.lines.join('\n'), /registry/);
  builder.approve(created.id, { approved: true });
  const finished = await until(() => { const b = builder.get(created.id); return !['awaiting_approval', 'running', 'planning', 'waiting_for_run_approval'].includes(b.status) && b; });
  return { finished, npmCalls, outside, cwd: path.join(workspace, 'r7') };
}
const basePkg = { name: 'r7', version: '1.0.0', private: true, type: 'module', scripts: { test: 'node --test' } };

test('J2 via the builder: a model-written file: dependency fails the build (dependency_refused) and npm is never run', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const { finished, npmCalls, outside } = await build(t, { pkg: { ...basePkg, dependencies: { keys: 'file:../../outside' } } });
  assert.equal(finished.status, 'failed', finished.error);
  assert.equal(finished.result.reason, 'dependency_refused');
  assert.equal(finished.result.install.refused, true);
  assert.match(finished.error, /dependency_refused/);
  assert.deepEqual(npmCalls, [], 'neither install nor the tests ran');
  assert.equal(fs.existsSync(path.join(outside, 'planted.txt')), false);
});

test('J2 via the builder: an install that leaves a junction to outside ends status failed, reason link_escape, before any test runs', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const { finished, npmCalls, outside } = await build(t, {
    pkg: { ...basePkg, dependencies: { express: '^4.18.2' } },
    onNpm: (kind, cwd, out) => {
      if (kind === 'install') { fs.mkdirSync(path.join(cwd, 'node_modules'), { recursive: true }); fs.symlinkSync(out, path.join(cwd, 'node_modules', 'keys'), 'junction'); }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(finished.status, 'failed', finished.error);
  assert.equal(finished.result.reason, 'link_escape');
  assert.deepEqual(finished.result.linkEscape.map(e => e.path), ['node_modules/keys']);
  assert.deepEqual(npmCalls, ['install'], 'the tests never ran');
  assert.equal(fs.existsSync(path.join(outside, 'planted.txt')), false);
});

test('J1 via the builder: a link that appears in the project before the tests stops the build (link_escape), tests not run', { skip: !gitAvailable && 'git is not installed' }, async t => {
  const { finished, npmCalls } = await build(t, {
    pkg: basePkg,
    onMilestone2: (cwd, outside) => { if (!fs.existsSync(path.join(cwd, 'lib'))) fs.symlinkSync(outside, path.join(cwd, 'lib'), 'junction'); },
  });
  assert.equal(finished.status, 'failed', finished.error);
  assert.equal(finished.result.reason, 'link_escape');
  assert.ok(!npmCalls.includes('test'), JSON.stringify(npmCalls));
});

// ── M-3 / P3: denied admin writes are audited, and labelled by what was proved ──────────────────────────────────────
const UI_ORIGIN = [...LOCAL_ORIGINS][0];
const loopback = (headers = {}, body = { name: 'x' }) => ({ method: 'POST', path: '/api/access/tokens', baseUrl: '', url: '/api/access/tokens', originalUrl: '/api/access/tokens', headers: { host: '127.0.0.1:8787', ...headers }, socket: { remoteAddress: '127.0.0.1' }, ip: '127.0.0.1', body });
const pageHeaders = () => ({ 'sec-fetch-site': 'same-origin', origin: UI_ORIGIN, cookie: `${UI_COOKIE}=${uiCookieValue()}`, [UI_HEADER]: uiHeaderToken() });
function fakeRes() {
  const listeners = {};
  return { statusCode: 200, locals: {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; listeners.finish?.(); return this; }, setHeader() { return this; }, once(ev, fn) { listeners[ev] = fn; } };
}
const auditCount = () => db.prepare("SELECT COUNT(*) n FROM tool_receipts WHERE kind IN ('admin_audit','admin_audit_denied')").get().n;
const newest = kind => db.prepare('SELECT * FROM tool_receipts WHERE kind = ? ORDER BY seq DESC LIMIT 1').get(kind);

test('P3: a denied admin write and an allowed one leave 2 chained rows (1 admin_audit_denied, 1 admin_audit)', () => {
  resetDeniedAuditWindow();
  const mw = requireApiAuth({ requiredScope: 'admin' });
  const before = auditCount();
  const r1 = fakeRes(); let reached = 0;
  mw(loopback(), r1, () => { reached++; });
  assert.equal(r1.statusCode, 403); assert.equal(reached, 0);
  const r2 = fakeRes();
  mw(loopback(pageHeaders(), { name: 'y' }), r2, () => { reached++; r2.json({ ok: true }); });
  assert.equal(reached, 1);
  assert.equal(auditCount() - before, 2);
  const denied = newest('admin_audit_denied');
  assert.equal(denied.decision, 'denied');
  const text = `${denied.receipt}${denied.deliverable}`;
  assert.match(text, /"outcome":"denied"/);
  assert.match(text, /"route":"\/api\/access\/tokens"/);
  assert.match(text, /"authMethod":"none"/);
  assert.match(text, /"reason":"no Sec-Fetch-Site/);
  assert.match(text, /"bodySha256":"[0-9a-f]{64}"/);
  assert.ok(!text.includes('"name":"x"'), 'only the body hash');
});

test('P3: repeats of a denied write per principal+route are coalesced per minute (no DoS amplification), and counted', () => {
  resetDeniedAuditWindow();
  const t0 = 1_000_000;
  const before = auditCount();
  for (let i = 0; i < 50; i++) auditAdminDenied(loopback(), 403, 'r7 flood', { now: t0 + i });
  assert.equal(auditCount() - before, 1, 'one row for 50 identical refusals in a minute');
  const next = auditAdminDenied(loopback(), 403, 'r7 flood', { now: t0 + 61_000 });
  assert.ok(next?.id);
  assert.equal(auditCount() - before, 2);
  const last = newest('admin_audit_denied');
  assert.match(`${last.receipt}${last.deliverable}`, /"coalesced":49/);
  // many different routes in one minute are capped too
  resetDeniedAuditWindow();
  const b2 = auditCount();
  for (let i = 0; i < 500; i++) auditAdminDenied({ ...loopback(), path: `/api/access/tokens/${i}`, url: `/api/access/tokens/${i}` }, 403, 'r7 spray', { now: t0 + i });
  assert.ok(auditCount() - b2 <= 30, `at most 30 denied rows a minute (got ${auditCount() - b2})`);
  resetDeniedAuditWindow();
});

test('M-3: browser-page needs cookie + X-Chandra-UI + same-origin; a cookie-only script is refused and labelled cookie-only; unpaired page credentials say so', () => {
  const cookieOnly = loopback({ 'sec-fetch-site': 'same-origin', origin: UI_ORIGIN, cookie: `${UI_COOKIE}=${uiCookieValue()}` });
  assert.match(localAdminWriteProblem(cookieOnly), /X-Chandra-UI/);
  assert.equal(adminActor(cookieOnly).via, 'cookie-only');
  const headerNoSite = loopback({ cookie: `${UI_COOKIE}=${uiCookieValue()}`, [UI_HEADER]: uiHeaderToken() });
  assert.notEqual(localAdminWriteProblem(headerNoSite), null);
  assert.equal(adminActor(headerNoSite).via, 'cookie-only', 'no same-origin: not the page');
  const page = loopback(pageHeaders());
  assert.equal(localAdminWriteProblem(page), null);
  const prev = process.env.CHANDRA_UI_PAIRING;
  try {
    process.env.CHANDRA_UI_PAIRING = '0';
    assert.equal(adminActor(page).via, 'browser-page-unpaired', 'pairing off: any local process could have fetched these credentials');
    process.env.CHANDRA_UI_PAIRING = '1';
    assert.equal(adminActor(page).via, 'browser-page');
  } finally { if (prev === undefined) delete process.env.CHANDRA_UI_PAIRING; else process.env.CHANDRA_UI_PAIRING = prev; }
  assert.equal(adminActor(loopback()).via, 'loopback');
});

// ── M-2 / P1: pairing on by default in production ───────────────────────────────────────────────────────────────────
test('P1: under NODE_ENV=production pairing is on by default, so a plain local process is refused the page cookie (403)', () => {
  assert.equal(uiPairingRequired({ NODE_ENV: 'production' }), true);
  assert.equal(uiPairingRequired({ NODE_ENV: 'production', CHANDRA_UI_PAIRING: '0' }), false, 'an explicit opt-out still works');
  assert.equal(uiPairingRequired({}), false, 'dev behaviour unchanged');
  assert.equal(uiPairingRequired({ CHANDRA_UI_PAIRING: '1' }), true);
  const curl = { method: 'GET', url: '/api/ui/session', originalUrl: '/api/ui/session', headers: { host: '127.0.0.1:8787' }, socket: { remoteAddress: '127.0.0.1' } };
  const prevEnv = process.env.NODE_ENV, prevPair = process.env.CHANDRA_UI_PAIRING;
  try {
    delete process.env.CHANDRA_UI_PAIRING;
    process.env.NODE_ENV = 'production';
    assert.match(String(uiCookieIssueProblem(curl)), /pairing/i);
    process.env.NODE_ENV = 'development';
    assert.equal(uiCookieIssueProblem(curl), null);
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
    if (prevPair === undefined) delete process.env.CHANDRA_UI_PAIRING; else process.env.CHANDRA_UI_PAIRING = prevPair;
  }
});

// ── M-4 / L-1: CI and supply chain ──────────────────────────────────────────────────────────────────────────────────
test('M-4: every GitHub Action is pinned by full commit SHA, CodeQL runs, and the security job runs app-builder-r6 and this file', async () => {
  const dir = path.join(import.meta.dirname, '..', '.github', 'workflows');
  const files = (await fsp.readdir(dir)).filter(f => /\.ya?ml$/.test(f));
  assert.ok(files.length >= 2);
  for (const f of files) {
    const text = await fsp.readFile(path.join(dir, f), 'utf8');
    for (const [, ref] of text.matchAll(/uses:\s*([^\s#]+)/g)) assert.match(ref, /@[0-9a-f]{40}$/, `${f}: ${ref} is not pinned by SHA`);
    for (const [, image] of text.matchAll(/docker run[^\n]*?\s((?:ghcr\.io|docker\.io)\/[^\s]+)/g)) assert.match(image, /@sha256:[0-9a-f]{64}$/, `${f}: ${image} is not pinned by digest`);
  }
  const all = (await Promise.all(files.map(f => fsp.readFile(path.join(dir, f), 'utf8')))).join('\n');
  assert.match(all, /github\/codeql-action\/init@[0-9a-f]{40}/);
  assert.match(all, /languages:\s*javascript/);
  const security = await fsp.readFile(path.join(dir, 'security.yml'), 'utf8');
  assert.match(security, /test\/app-builder-r6\.test\.js/);
  assert.match(security, /test\/redteam-\*\.test\.js/);
});

test('M-4: lighthouse is not imported eagerly by server code (a lazy, optional import only)', async () => {
  const hits = [];
  async function walk(dir) {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (/\.(m?js)$/.test(e.name)) { const text = await fsp.readFile(p, 'utf8'); if (/^\s*import\s[^;]*from\s+['"]lighthouse/m.test(text)) hits.push(p); }
    }
  }
  await walk(path.join(import.meta.dirname, '..', 'server'));
  assert.deepEqual(hits, []);
});
