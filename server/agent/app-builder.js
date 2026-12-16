// Milestone app builder, first version (gauntlet r2 client #9, 2026-12-07: "Chandra cannot build a multi-file app from a
// spec", scored 1/10). A written spec becomes a milestone plan (scaffold → features → tests) asked of the model; a person
// approves the whole build ONCE — every milestone's declared paths, the local git commits, and running `npm test` on
// this computer — and then each milestone runs as a durable agent run with the 'app' budget profile and a pre-approved
// workspace plan (plan-approval.js). Writes outside a milestone's declared paths still stop and ask, through the usual
// run approval. After each milestone the project folder is committed to its own git repository (argv git, no shell);
// after the last one the project's tests run as `node --test` under Node's permission model (gauntlet r4 security V-1:
// reads/writes only inside the project, no child processes, minimal env; see permissionTestArgs).
//
// Honest limits: the Docker code sandbox runs code without host mounts, so it cannot see the project; tests therefore run
// on this computer, confined by Node's permission model with NO network (gauntlet r6 H-1: the apps' own HTTP tests are
// served in-process by sandbox-loopback.mjs; Node refuses every real socket). Packages
// are not installed unless the request asks for it (then `npm install --ignore-scripts`, also listed in the approval).
// One fix round is attempted when tests fail. Nothing is pushed or deployed.
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as fs from 'node:fs/promises';
import { runFile, findNpmCli } from '../safe-exec.js';
import { allowedRelative } from './workspace.js';
import { normalizePlanEntries, PLAN_OPS } from './plan-approval.js';
import { AgentError, fail } from './schema.js';
import { beginSandboxedRun, sandboxChildEnv } from '../local-operator.js';
import { DATA_DIR } from '../config.js';
import { writeStarterProject, starterNote, fixProjectEsm, importProblems, repairMissingExports, appThrowing, retryGoal, createFilesGoal, filesMentioned, rewritePrompt, extractFileContent, fixPromptCap, firstFailure, lineCount, SMALL_FILE_LINES, STARTER_TEMPLATES, guardStarterExports, appEntry, httpRoutesFromSpec, starterKind } from './app-starter.js';
import { matchFullstackOverlay, applyFullstackOverlay, fullstackOverlayFiles, FULLSTACK_STARTER_ROUTES, isDomainRouteFailure } from './fullstack-overlay.js';
import { specRequirements, checkOwnTests, ownTestProblems, requiredTestsNote, numberedRequirements, countOwnTests, ownTestCountGate } from './app-test-gate.js';
import { APP_AGENT_BUDGET, APP_BUDGET_LIMITS } from './budget.js';
import { setTimeout as sleep } from 'node:timers/promises';

const TERMINAL_RUN = new Set(['completed', 'failed', 'cancelled']);
// completed_with_failures: npm test passed, but a milestone failed its check even after its retry (so part of the plan is missing)
const BUILD_DONE = new Set(['rejected', 'completed', 'completed_tests_failing', 'completed_with_failures', 'failed', 'cancelled', 'interrupted']);
const KINDS = new Set(['scaffold', 'feature', 'tests', 'fix']);
const tail = (text, n = 4000) => { const s = String(text ?? ''); return s.length > n ? `…${s.slice(-n)}` : s; };

function minimalEnv(extra = {}) {
  const env = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'ComSpec', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key];
  return sandboxChildEnv({ ...env, ...extra });   // r5 R5-1: marker on, never the operator secret or an API token
}
/**
 * An empty folder outside every project, used as core.hooksPath (r6 review I-2): a sandboxed test can write anything
 * inside the project — .git/hooks included — and the builder's own `git add`/`commit` run unsandboxed afterwards, so
 * the project's hooks are never run. (`--no-verify` alone skips only pre-commit/commit-msg; post-commit still ran.)
 */
export const EMPTY_HOOKS_DIR = path.join(DATA_DIR, 'app-builder', 'no-hooks');
/** Config the builder's git always overrides on the command line (command-line -c beats the repository's .git/config). */
export const GIT_SAFE_CONFIG = ['core.fsmonitor=false', 'core.autocrlf=false', `core.hooksPath=${EMPTY_HOOKS_DIR.replace(/\\/g, '/')}`, 'commit.gpgsign=false', 'tag.gpgsign=false', 'core.sshCommand=', 'protocol.allow=never'];
export async function defaultGit(args, cwd) {
  await fs.mkdir(EMPTY_HOOKS_DIR, { recursive: true });
  const argv = [...GIT_SAFE_CONFIG.flatMap(c => ['-c', c]), '-c', 'user.name=Chandra App Builder', '-c', 'user.email=app-builder@chandra.local', ...args];
  return runFile('git', argv, { cwd, timeout: 60_000, env: minimalEnv({ GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }), maxBuffer: 4 * 1024 * 1024 });
}

/**
 * r6 review I-2: what in a project decides what git RUNS — .git/config (filters, hooksPath, gpg.program, includes …),
 * .git/config.worktree, .git/info/attributes, .git/commondir, whether .git is still a folder, the hooks folder, and every
 * .gitattributes in the tree (a filter attribute names a driver the config defines). Hashed before and after the
 * sandboxed test run; if any of it changed, the builder refuses to run git there again.
 */
export async function gitControlSnapshot(cwd) {
  const out = {};
  const hash = buf => createHash('sha256').update(buf).digest('hex');
  const one = async rel => { try { out[rel] = hash(await fs.readFile(path.join(cwd, rel))); } catch (e) { out[rel] = e.code === 'ENOENT' ? null : `error:${e.code}`; } };
  try { const st = await fs.lstat(path.join(cwd, '.git')); out['.git'] = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'file'; } catch { out['.git'] = null; }
  for (const rel of ['.git/config', '.git/config.worktree', '.git/info/attributes', '.git/commondir']) await one(rel);
  try { out['.git/hooks/'] = (await fs.readdir(path.join(cwd, '.git', 'hooks'))).filter(n => !n.endsWith('.sample')).sort().join(','); } catch { out['.git/hooks/'] = null; }
  const walk = async (dir, rel, depth) => {
    if (depth > 12) return;
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r, depth + 1);
      else if (e.name === '.gitattributes') await one(r);
    }
  };
  await walk(cwd, '', 0);
  return out;
}
/** The keys whose value differs between two snapshots ([] when nothing that steers git changed). */
export function gitControlChanges(before, after) {
  return [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])].filter(k => (before?.[k] ?? null) !== (after?.[k] ?? null)).sort();
}
/**
 * The argv that runs a project's tests under Node's permission model (gauntlet r4 security V-1: model-written `npm test`
 * ran on the host as the user and could read data/keys and unwrap the DPAPI-protected key through PowerShell). File reads
 * and writes are limited to the project folder; child processes, worker threads, addons, FFI, WASI and the inspector are
 * all denied (--permission denies whatever is not allowed).
 *
 * The network is denied too (gauntlet r6 security H-1, 2026-12-08). Until then the tests ran with --allow-net, which is
 * all-or-nothing: a model-written test could read and run Chandra's loopback API (GETs, POST /api/agent/runs,
 * /api/command) and send what it read to the internet. Without --allow-net Node refuses every listen, connect and DNS
 * lookup; the apps' own HTTP tests still work because sandbox-loopback.mjs (preloaded by runConstrained) serves
 * `server.listen(0)` + `fetch`/`http.request` to that port in memory. --test-isolation=none runs the test files in this
 * one process, since the default isolation would spawn a child per file.
 *
 * Requires Node >= 25 (package.json engines): older Node has no network permission and rejects --test-isolation=none.
 * Use permissionFlagSupport() before measuring a live permission run in CI.
 */
export function permissionTestArgs(cwd, files = []) {
  return ['--permission', `--allow-fs-read=${cwd}`, `--allow-fs-write=${cwd}`, '--test-isolation=none', '--test', '--test-timeout=60000', ...files];
}
/** Whether this Node can run the builder's permission-model test argv (engines: >=25: network permission, --test-isolation=none). */
export function permissionFlagSupport(version = process.versions.node) {
  const major = Number(String(version).split('.')[0]);
  const ready = Number.isFinite(major) && major >= 25;
  return { node: String(version), nodeMajor: Number.isFinite(major) ? major : null, netPermission: ready, allowNet: false, testIsolationNone: ready, ready, enginesRequired: '>=25.0.0' };
}
/** The preload that serves a test's own HTTP server in-process (no sockets). Not a security boundary: see that file. */
export const SANDBOX_LOOPBACK_FILE = fileURLToPath(new URL('./sandbox-loopback.mjs', import.meta.url));
/** The flags every sandboxed test process gets: read access to the preload, and the preload itself. */
export function sandboxLoopbackArgs() {
  return [`--allow-fs-read=${SANDBOX_LOOPBACK_FILE}`, `--import=${pathToFileURL(SANDBOX_LOOPBACK_FILE).href}`];
}
/** Grants a sandboxed run may never carry, whoever asks for them (app-bench and forge acceptance used to pass --allow-net). */
const FORBIDDEN_FLAG = /^--(allow-net|allow-child-process|allow-worker|allow-addons|allow-wasi|allow-inspector|allow-ffi)(=|$)/i;
/**
 * The argv runConstrained actually starts: it must begin with `--permission` (otherwise refused, never run unconfined),
 * every network / child-process / worker / addon / WASI / inspector grant is dropped, and the in-process loopback
 * preload goes right after --permission.
 */
export function sandboxedArgv(args) {
  const list = (args || []).map(String);
  if (list[0] !== '--permission') throw Object.assign(new Error('a sandboxed test run must start with --permission; not running it'), { code: 'sandbox_unavailable' });
  return ['--permission', ...sandboxLoopbackArgs(), ...list.slice(1).filter(a => !FORBIDDEN_FLAG.test(a))];
}
export const TEST_TMP = '.test-tmp';
/** R10 P4: a plan reply may be this long (r9: 2048 cut a thinking model's plan off); the pool caps it to half the model's window. */
export const PLAN_OUTPUT_TOKENS = 4096;
/**
 * Run `node <args>` in cwd with only PATH/SYSTEMROOT and a temp folder inside the project (removed afterwards), under the
 * permission model with no network (sandboxedArgv). Refuses — never runs — when this Node cannot sandbox.
 */
export async function runConstrained(args, cwd, { timeoutMs = 180_000, env = {} } = {}) {
  const support = permissionFlagSupport();
  if (!support.ready) return { ok: false, exitCode: null, stdout: '', stderr: `Node ${support.node} cannot sandbox tests (need ${support.enginesRequired}); not running them`, unavailable: true, permissionUnsupported: true };
  let argv;
  try { argv = sandboxedArgv(args); } catch (error) { return { ok: false, exitCode: null, stdout: '', stderr: error.message, unavailable: true }; }
  // r7 H-1: the permission model checks the path string, not the real path, so a link inside cwd reaches anywhere.
  // Never start the child while one leaves the project, and check again after it ran.
  const pre = await findLinkEscapes(cwd);
  if (pre.escapes.length || pre.incomplete) return linkEscapeResult(pre, 'before the run');
  const ran = await runConstrainedChild(argv, cwd, { timeoutMs, env });
  const post = await findLinkEscapes(cwd);
  if (post.escapes.length || post.incomplete) return { ...linkEscapeResult(post, 'after the run'), stdout: ran.stdout, exitCode: ran.exitCode };
  return ran;
}
function linkEscapeResult(scan, when) {
  const list = scan.escapes.slice(0, 20);
  const what = scan.incomplete ? `the project has more than ${LINK_SCAN_LIMIT} entries, so it could not be checked for links` : `${list.map(e => `${e.path} -> ${e.target}`).join(', ')}`;
  return { ok: false, exitCode: null, stdout: '', stderr: `link_escape (${when}): ${what}. A symlink or junction that leaves the project would let the sandboxed test read and write outside it; not running.`, reason: 'link_escape', linkEscape: list, ...(scan.incomplete ? { scanIncomplete: true } : {}) };
}
async function runConstrainedChild(argv, cwd, { timeoutMs, env }) {
  const tmp = path.join(cwd, TEST_TMP);
  await fs.mkdir(tmp, { recursive: true });
  const base = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT']) if (process.env[key]) base[key] = process.env[key];
  // r6 H-1: the child has no network at all. Belt and braces: it still gets the sandbox marker and never the operator
  // secret, and while it runs every tokenless loopback API request must prove it is not the child (sandboxWindowProblem
  // in server/mcp/auth.js).
  const endSandbox = beginSandboxedRun();
  try {
    const { stdout, stderr } = await runFile(process.execPath, argv, { cwd, timeout: timeoutMs, env: sandboxChildEnv({ ...base, TEMP: tmp, TMP: tmp, TMPDIR: tmp, CI: '1', NO_COLOR: '1', ...env }), maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, exitCode: 0, stdout, stderr };
  } catch (error) { return { ok: false, exitCode: typeof error.code === 'number' ? error.code : null, timedOut: Boolean(error.killed), stdout: error.stdout ?? '', stderr: error.stderr ?? String(error.message) }; }
  finally { endSandbox(); await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
}
export const TEST_SANDBOX = 'node-permission';

/**
 * 'test' runs the project's tests as `node --test` under the permission model (never through npm, never with the user's
 * full rights); 'install' runs `npm install --ignore-scripts` (only when the build asked for it).
 */
export async function defaultNpm(kind, cwd, { timeoutMs = 180_000 } = {}) {
  if (kind === 'test') {
    const support = permissionFlagSupport();
    if (!support.ready) {
      return { ok: false, exitCode: null, stdout: '', stderr: `Node ${support.node} cannot run permission-model tests (need ${support.enginesRequired}; no network permission / --test-isolation=none)`, unavailable: true, permissionUnsupported: true, sandbox: TEST_SANDBOX };
    }
    return { ...(await runConstrained(permissionTestArgs(cwd), cwd, { timeoutMs })), sandbox: TEST_SANDBOX };
  }
  // r7 H-1/M-1: the install runs unsandboxed, with network and the user's rights, on a model-written package.json
  const pre = await installPreflight(cwd);
  if (!pre.ok) return { ok: false, exitCode: null, stdout: '', stderr: `${pre.reason}: ${pre.problems.join('; ')}`, refused: true, reason: pre.reason, problems: pre.problems };
  const cli = findNpmCli();
  if (!cli) return { ok: false, exitCode: null, stdout: '', stderr: 'npm-cli.js was not found next to this Node', unavailable: true };
  await fs.mkdir(path.dirname(EMPTY_NPMRC), { recursive: true });
  for (const rc of [EMPTY_NPMRC, EMPTY_GLOBAL_NPMRC]) await fs.writeFile(rc, '');   // rewritten every time: always empty
  const args = npmInstallArgs(EMPTY_NPMRC, EMPTY_GLOBAL_NPMRC);
  let out;
  try { const { stdout, stderr } = await runFile(process.execPath, [cli, ...args], { cwd, timeout: timeoutMs, env: minimalEnv({ CI: '1', NO_COLOR: '1' }), maxBuffer: 4 * 1024 * 1024 }); out = { ok: true, exitCode: 0, stdout, stderr }; }
  catch (error) { out = { ok: false, exitCode: typeof error.code === 'number' ? error.code : null, timedOut: Boolean(error.killed), stdout: error.stdout ?? '', stderr: error.stderr ?? String(error.message) }; }
  const scan = await findLinkEscapes(cwd);
  if (scan.escapes.length || scan.incomplete) return { ...linkEscapeResult(scan, 'after npm install'), stdout: out.stdout };
  return out;
}

// ── r7 H-1 / M-1 (2026-12-08): what `npm install` may install, and links that leave the project ──────────────────────
// Probe J2: `"keys": "file:../outside"` made npm create node_modules/keys as a junction to the outside folder, and the
// sandboxed test then read and wrote through it (Node's permission model checks the path string, not the real path).
// Probe J3: a project .npmrc with `git=<any exe>` made the unsandboxed install run that program.
/** Always-empty files npm gets as --userconfig and --globalconfig (two: npm refuses one file for both), so neither the user's nor a global npmrc applies. */
export const EMPTY_NPMRC = path.join(DATA_DIR, 'app-builder', 'empty-user-npmrc');
export const EMPTY_GLOBAL_NPMRC = path.join(DATA_DIR, 'app-builder', 'empty-global-npmrc');
export const NPM_REGISTRY = 'https://registry.npmjs.org/';
/** The npm argv for a build's install: no scripts, no user/global config, git and the registry fixed on the command line. */
export function npmInstallArgs(userRc = EMPTY_NPMRC, globalRc = EMPTY_GLOBAL_NPMRC) {
  const slash = file => String(file).replace(/\\/g, '/');
  return ['install', '--ignore-scripts', '--no-audit', '--no-fund', `--userconfig=${slash(userRc)}`, `--globalconfig=${slash(globalRc)}`, '--git=git', `--registry=${NPM_REGISTRY}`, '--no-bin-links'];
}
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const SEMVER_PART = '(?:0|[1-9]\\d*|[xX*])';
const SEMVER_TAIL = '(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
const SEMVER_VERSION = `v?${SEMVER_PART}(?:\\.${SEMVER_PART}(?:\\.${SEMVER_PART}${SEMVER_TAIL})?)?`;
const SEMVER_BARE = new RegExp(`^${SEMVER_VERSION}$`);
const SEMVER_COMPARATOR = new RegExp(`^(?:<=|>=|<|>|=|~>|~|\\^)?${SEMVER_VERSION}$`);
/**
 * A registry dependency spec: a semver version or range ("1.2.3", "^4.18.2", ">=1 <2", "1.x || 2.x", "1.0.0 - 2.0.0"),
 * "*", "" or "latest". Everything else is refused: file:, link:, git, github:/gitlab:/user/repo shorthands, http(s)
 * tarballs, workspace:, npm: aliases, paths and other dist-tags.
 */
export function isRegistrySemver(spec) {
  if (typeof spec !== 'string' || spec.length > 256 || /[^\x20-\x7e]/.test(spec)) return false;
  const s = spec.trim();
  if (s === '' || s === '*' || s === 'latest') return true;
  return s.split('||').every(set => {
    const t = set.trim();
    if (!t) return false;
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(t);
    if (hyphen) return SEMVER_BARE.test(hyphen[1]) && SEMVER_BARE.test(hyphen[2]);
    return t.replace(/(<=|>=|<|>|=|~>|~|\^)\s+/g, '$1').split(/\s+/).every(tok => SEMVER_COMPARATOR.test(tok));
  });
}
const isPlainObject = v => v != null && typeof v === 'object' && !Array.isArray(v);
const validName = name => typeof name === 'string' && name.length <= 214 && NPM_NAME.test(name);
/** Problems with a package.json's dependency specs (r7 H-1); [] when every one is a registry semver spec. */
export function dependencySpecProblems(pkg) {
  if (!isPlainObject(pkg)) return ['package.json is not a JSON object'];
  const problems = [];
  for (const field of DEP_FIELDS) {
    if (pkg[field] == null) continue;
    if (!isPlainObject(pkg[field])) { problems.push(`${field} must be an object of name: version`); continue; }
    for (const [name, spec] of Object.entries(pkg[field])) {
      if (!validName(name)) problems.push(`${field}: ${JSON.stringify(name).slice(0, 80)} is not a registry package name`);
      else if (!isRegistrySemver(spec)) problems.push(`${field}: ${name}@${JSON.stringify(spec).slice(0, 120)} is not a registry version (only semver ranges or exact versions; no file:, link:, git, URL, path, workspace: or npm: alias)`);
    }
  }
  const override = (value, where, depth) => {
    if (depth > 8) { problems.push(`${where}: nested too deeply`); return; }
    if (typeof value === 'string') {
      if (value.startsWith('$')) { if (!validName(value.slice(1))) problems.push(`${where}: ${JSON.stringify(value).slice(0, 80)} is not a dependency reference`); }
      else if (!isRegistrySemver(value)) problems.push(`${where}: ${JSON.stringify(value).slice(0, 120)} is not a registry version`);
      return;
    }
    if (!isPlainObject(value)) { problems.push(`${where}: must be a version or an object`); return; }
    for (const [key, inner] of Object.entries(value)) {
      if (key !== '.') {
        const at = key.lastIndexOf('@');
        const name = at > 0 ? key.slice(0, at) : key, range = at > 0 ? key.slice(at + 1) : null;
        if (!validName(name) || (range != null && !isRegistrySemver(range))) { problems.push(`${where}: ${JSON.stringify(key).slice(0, 80)} is not a package selector`); continue; }
      }
      override(inner, `${where}.${key}`, depth + 1);
    }
  };
  if (pkg.overrides != null) override(pkg.overrides, 'overrides', 0);
  if (pkg.resolutions != null) {
    if (!isPlainObject(pkg.resolutions)) problems.push('resolutions must be an object');
    else for (const [key, spec] of Object.entries(pkg.resolutions)) {
      if (!/^[\w@./*~-]+$/.test(key) || key.includes('..')) problems.push(`resolutions: ${JSON.stringify(key).slice(0, 80)} is not a package pattern`);
      else if (!isRegistrySemver(spec)) problems.push(`resolutions: ${key}@${JSON.stringify(spec).slice(0, 120)} is not a registry version`);
    }
  }
  if (pkg.workspaces != null) problems.push('workspaces are not allowed (npm links each workspace folder into node_modules)');
  return problems;
}
/**
 * Gauntlet r8 L-2 (2026-12-08): a lock entry keyed node_modules/lodash whose `resolved` was another registry package's
 * tarball (/evil-typo/-/…) installed different code under the name the approval showed. A registry `resolved` must be
 * exactly <registry><name>/-/<unscoped name>-<version>.tgz for the entry's own name and version, the entry's `name` (if
 * any) must be that name, and `integrity` must be present (npm checks the download against it).
 */
const PKG_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
const INTEGRITY = /^(?:sha512|sha384|sha256|sha1)-[A-Za-z0-9+/]+={0,2}(?:\s+(?:sha512|sha384|sha256|sha1)-[A-Za-z0-9+/]+={0,2})*$/;
function registryTarballProblem(name, entry) {
  if (!PKG_NAME.test(name) || name.length > 214) return `has a package name ${JSON.stringify(name).slice(0, 80)} that is not a registry name`;
  if (entry.name != null && entry.name !== name) return `is named ${JSON.stringify(entry.name).slice(0, 80)} under the key of ${name} (a hidden alias)`;
  const version = String(entry.version ?? '');
  if (!SEMVER_BARE.test(version)) return 'resolves to the registry without a plain version';
  const unscoped = name.includes('/') ? name.slice(name.indexOf('/') + 1) : name;
  const want = `${NPM_REGISTRY}${name}/-/${unscoped}-${version}.tgz`;
  if (String(entry.resolved) !== want) return `resolves to ${JSON.stringify(entry.resolved).slice(0, 160)}, not ${name}@${version}'s own tarball (${want})`;
  if (typeof entry.integrity !== 'string' || !INTEGRITY.test(entry.integrity.trim())) return 'has no integrity hash for its registry tarball';
  return null;
}
/** Problems with a lock file (package-lock.json, npm-shrinkwrap.json, node_modules/.package-lock.json): links, non-registry sources. */
export function lockfileProblems(lock) {
  if (!isPlainObject(lock)) return ['the lock file is not a JSON object'];
  const problems = [];
  if (lock.packages != null) {
    if (!isPlainObject(lock.packages)) problems.push('lock packages must be an object');
    else for (const [key, entry] of Object.entries(lock.packages)) {
      if (key !== '' && (!key.startsWith('node_modules/') || /[\\:]/.test(key) || key.split('/').some(part => part === '..' || part === '.' || part === ''))) { problems.push(`lock entry ${JSON.stringify(key).slice(0, 80)} is not a package under node_modules/`); continue; }
      if (!isPlainObject(entry)) continue;
      if (entry.link) problems.push(`lock entry ${key} is a link to ${JSON.stringify(entry.resolved).slice(0, 80)}`);
      else if (key !== '' && entry.resolved != null && !String(entry.resolved).startsWith(NPM_REGISTRY)) problems.push(`lock entry ${key} resolves to ${JSON.stringify(entry.resolved).slice(0, 120)}, not the npm registry`);
      else if (key !== '' && entry.resolved != null) { const p = registryTarballProblem(key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length), entry); if (p) problems.push(`lock entry ${key} ${p}`); }
      else if (key !== '') {
        // Gauntlet r9 L-1 (2026-12-08): an entry with no `resolved` skipped the tarball check, so { name: 'evil-typo' }
        // under node_modules/lodash passed and npm would fetch name@version. Every non-root entry now needs its own
        // registry tarball and integrity; only a bundled dependency (inBundle: shipped inside its parent's checked
        // tarball) has none, and its name, if given, must still be its key's.
        const own = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
        if (!entry.inBundle) problems.push(`lock entry ${key} has no resolved registry tarball and integrity (npm would fetch whatever its name and version say)`);
        else if (entry.name != null && entry.name !== own) problems.push(`lock entry ${key} is named ${JSON.stringify(entry.name).slice(0, 80)} under the key of ${own} (a hidden alias)`);
      }
      if (key !== '' && entry.version != null && !SEMVER_BARE.test(String(entry.version))) problems.push(`lock entry ${key} has version ${JSON.stringify(entry.version).slice(0, 80)}`);
    }
  }
  const walkV1 = (deps, where, depth) => {
    if (!isPlainObject(deps) || depth > 32) return;
    for (const [name, entry] of Object.entries(deps)) {
      if (!isPlainObject(entry)) continue;
      const badVersion = entry.version != null && !SEMVER_BARE.test(String(entry.version));
      if (badVersion) problems.push(`lock ${where}${name} has version ${JSON.stringify(entry.version).slice(0, 80)}`);
      if (entry.resolved != null && !String(entry.resolved).startsWith(NPM_REGISTRY)) problems.push(`lock ${where}${name} resolves to ${JSON.stringify(entry.resolved).slice(0, 120)}`);
      else if (entry.resolved != null) { const p = registryTarballProblem(name, entry); if (p) problems.push(`lock ${where}${name} ${p}`); }
      else if (!entry.bundled && !badVersion) problems.push(`lock ${where}${name} has no resolved registry tarball and integrity`);   // r9 L-1
      walkV1(entry.dependencies, `${where}${name} > `, depth + 1);
    }
  };
  walkV1(lock.dependencies, '', 0);
  return problems;
}
/** Project-level package-manager config the builder refuses (npm reads <project>/.npmrc; the others for good measure). */
const PROJECT_RC = new Set(['.npmrc', '.yarnrc', '.yarnrc.yml', '.pnpmrc', 'pnpmfile.cjs', '.pnpmfile.cjs']);
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'node_modules/.package-lock.json'];
/**
 * Before `npm install` in a build (r7 H-1/M-1): { ok: true } or { ok: false, reason, problems }. Refuses a project
 * .npmrc/.yarnrc/.pnpmrc (npmrc_refused), a dependency that is not a registry semver spec (dependency_refused), a lock
 * file that links or points off the registry (lockfile_refused), and a package.json or lock file that is a link.
 */
export async function installPreflight(cwd) {
  let names = [];
  try { names = await fs.readdir(cwd); } catch (error) { return { ok: false, reason: 'dependency_refused', problems: [`cannot read the project folder: ${error.code ?? error.message}`] }; }
  const rcs = names.filter(n => PROJECT_RC.has(n.toLowerCase()));
  if (rcs.length) return { ok: false, reason: 'npmrc_refused', problems: rcs.map(n => `${n} in the project would configure the unsandboxed install (git=, registry=, script-shell=…); remove it`) };
  const readJson = async rel => {
    const file = path.join(cwd, ...rel.split('/'));
    let st; try { st = await fs.lstat(file); } catch { return { missing: true }; }
    if (!st.isFile()) return { problem: `${rel} is not a regular file (a link or folder)` };
    if (st.size > 16 * 1024 * 1024) return { problem: `${rel} is too large to check` };
    try { return { value: JSON.parse(await fs.readFile(file, 'utf8')) }; } catch { return { problem: `${rel} is not valid JSON` }; }
  };
  const pkg = await readJson('package.json');
  if (pkg.missing) return { ok: false, reason: 'dependency_refused', problems: ['package.json is missing'] };
  if (pkg.problem) return { ok: false, reason: 'dependency_refused', problems: [pkg.problem] };
  const depProblems = dependencySpecProblems(pkg.value);
  if (depProblems.length) return { ok: false, reason: 'dependency_refused', problems: depProblems.slice(0, 20) };
  const lockProblems = [];
  for (const rel of LOCKFILES) {
    const lock = await readJson(rel);
    if (lock.missing) continue;
    if (lock.problem) lockProblems.push(lock.problem);
    else lockProblems.push(...lockfileProblems(lock.value).map(p => `${rel}: ${p}`));
  }
  if (lockProblems.length) return { ok: false, reason: 'lockfile_refused', problems: lockProblems.slice(0, 20) };
  return { ok: true, problems: [] };
}
export const LINK_SCAN_LIMIT = 200_000;
const insideDir = (root, target) => {
  const rel = path.relative(fold(root), fold(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
/**
 * Every symlink or junction under root whose target leaves root (r7 H-1), found with readdir/lstat only: links are
 * never followed, and a dangling link counts by where it points. node_modules is walked too (that is where npm puts
 * links). { escapes: [{ path, target }], scanned, incomplete } — incomplete (more than LINK_SCAN_LIMIT entries) must be
 * treated as unsafe.
 */
export async function findLinkEscapes(root, { limit = LINK_SCAN_LIMIT } = {}) {
  let rootReal;
  try { rootReal = await fs.realpath(root); } catch { return { escapes: [], scanned: 0, incomplete: false }; }
  const escapes = [];
  let scanned = 0;
  const stack = [['', root]];
  while (stack.length) {
    const [rel, dir] = stack.pop();
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (++scanned > limit) return { escapes, scanned, incomplete: true };
      const relative = rel ? `${rel}/${entry.name}` : entry.name, absolute = path.join(dir, entry.name);
      let isLink = entry.isSymbolicLink(), isDir = entry.isDirectory();
      if (!isLink && !isDir && !entry.isFile()) {   // unknown dirent type: ask lstat (never stat)
        try { const st = await fs.lstat(absolute); isLink = st.isSymbolicLink(); isDir = st.isDirectory(); } catch { continue; }
      }
      if (isLink) {
        let target;
        try { target = await fs.realpath(absolute); }
        catch { try { target = path.resolve(dir, await fs.readlink(absolute)); } catch { target = '(unreadable link)'; } }
        if (target === '(unreadable link)' || !insideDir(rootReal, target)) escapes.push({ path: relative, target });
        continue;   // never descend through a link
      }
      if (isDir) { stack.push([relative, absolute]); continue; }
      // r8 L-3: a hardlink looks like a regular file, so readdir/lstat types never showed it; its second name can be
      // anywhere on the volume (a key, the database). A regular file with more than one link is refused. node_modules
      // is skipped here: registry tarballs cannot carry hardlinks (pacote drops tar link entries).
      if (!relative.split('/').includes('node_modules')) {
        try { const st = await fs.lstat(absolute); if (st.isFile() && st.nlink > 1) escapes.push({ path: relative, target: `(hardlink: ${st.nlink} names for this file)` }); }
        catch { /* vanished */ }
      }
    }
  }
  escapes.sort((a, b) => a.path.localeCompare(b.path));
  return { escapes, scanned, incomplete: false };
}

/** `node --check` parses a file without running it. Used to verify a milestone's JavaScript before calling it done. */
export async function defaultCheckSyntax(file) {
  try { await runFile(process.execPath, ['--check', file], { timeout: 30_000, env: minimalEnv(), maxBuffer: 1024 * 1024 }); return { ok: true }; }
  catch (error) { return { ok: false, error: tail(String(error.stderr || error.message).replace(/\s+$/, ''), 600) }; }
}

// ── r7 P1 (gauntlet r7 app, 2026-12-08): never end on a file that does not parse ─────────────────────────────────────
// Both r7 bench builds ended on a src/app.js that did not parse, and one still reported 4/4 milestones completed. After
// every attempt (milestone, retry, fix round, rewrite) each changed JS/TS/JSON file is parsed; one that fails is put back
// to its content from before the attempt (removed, if the attempt created it) BEFORE the commit, and its parse error goes
// to the next attempt.
/** Files the builder parses after an attempt. */
export const PARSE_CHECKED = /\.(?:[cm]?js|json|[cm]?tsx?|jsx)$/i;
let tsParser;
/**
 * A TypeScript/JSX parser from CHANDRA's own node_modules (esbuild, else typescript), or null. Never from the generated
 * project: that would run model-chosen package code in the builder's process, outside the sandbox.
 */
async function loadTsParser() {
  if (tsParser !== undefined) return tsParser;
  tsParser = null;
  try {
    const esbuild = await import('esbuild');
    const transform = esbuild.transform ?? esbuild.default?.transform;
    if (typeof transform === 'function') tsParser = { name: 'esbuild', check: async (source, file) => { await transform(source, { loader: /x$/i.test(file) ? (/\.jsx$/i.test(file) ? 'jsx' : 'tsx') : 'ts', sourcefile: file, logLevel: 'silent' }); } };
  } catch { /* not installed */ }
  if (!tsParser) {
    try {
      const mod = await import('typescript'), ts = mod.default ?? mod;
      if (typeof ts.transpileModule === 'function') tsParser = { name: 'typescript', check: async (source, file) => {
        const out = ts.transpileModule(source, { fileName: file, reportDiagnostics: true, compilerOptions: { jsx: ts.JsxEmit?.Preserve ?? 1 } });
        const first = out.diagnostics?.[0];
        if (first) throw new Error(typeof first.messageText === 'string' ? first.messageText : first.messageText?.messageText ?? 'syntax error');
      } };
    } catch { /* not installed */ }
  }
  return tsParser;
}
/** For tests: forget the cached TypeScript parser (or set one: { name, check(source, file) }). */
export function _setTsParser(parser) { tsParser = parser; }
/**
 * Parse one project file without running it: .js/.mjs/.cjs with `node --check` (checkSyntax), .json with JSON.parse,
 * .ts/.tsx/.jsx with esbuild or typescript when Chandra has one installed — else { ok: true, skipped } with a note.
 */
export async function checkFileSyntax(absolute, rel = absolute, { checkSyntax = defaultCheckSyntax } = {}) {
  if (/\.[cm]?js$/i.test(rel)) return checkSyntax(absolute);
  let source;
  try { source = await fs.readFile(absolute, 'utf8'); } catch (error) { return { ok: false, error: `cannot read: ${error.code ?? error.message}` }; }
  if (/\.json$/i.test(rel)) { try { JSON.parse(source); return { ok: true }; } catch (error) { return { ok: false, error: `not valid JSON: ${String(error.message).slice(0, 200)}` }; } }
  const parser = await loadTsParser();
  if (!parser) return { ok: true, skipped: `${rel}: no TypeScript/JSX parser (esbuild or typescript) is installed with Chandra, so it was not parsed` };
  try { await parser.check(source, rel); return { ok: true, parser: parser.name }; }
  catch (error) { return { ok: false, error: tail(String(error.errors?.[0]?.text ?? error.message).replace(/\s+$/, ''), 600) }; }
}
/** The content of every PARSE_CHECKED project file (not .git, node_modules or the test temp folder), for restoring. */
export async function snapshotSources(cwd) {
  const out = new Map();
  async function walk(dir, rel) {
    let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === TEST_TMP || out.size >= 2000) continue;
      const relative = rel ? `${rel}/${entry.name}` : entry.name, absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile() && PARSE_CHECKED.test(entry.name)) { try { out.set(relative, await fs.readFile(absolute)); } catch { /* gone */ } }
    }
  }
  await walk(cwd, '');
  return out;
}
// R10 (bench 2026-12-09, url-shortener and csv-import on qwen3:14b): the model wrote a test file whose line breaks
// were the two characters `\` `n` ("\ndescribe(...)"), so it did not parse and was put back, leaving 0 usable tests.
/**
 * A source whose line breaks were written as literal `\n` / `\r\n` / `\t` escapes, with those turned into real ones;
 * null when the source doesn't look like that (at least 3 literal `\n`, and one at a line start or more of them than
 * real line breaks). The caller keeps the result only if it then parses.
 */
export function unescapeLiteralNewlines(source) {
  const s = String(source ?? '');
  const literal = (s.match(/\\n/g) ?? []).length;
  if (literal < 3) return null;
  const real = (s.match(/\n/g) ?? []).length;
  if (!(literal > real || /(^|\n)[ \t]*\\n/.test(s))) return null;
  return s.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
}
/**
 * Try unescapeLiteralNewlines on each unparseable JS file; keep a rewrite only if the file then parses, else put the
 * original back. Returns the files repaired (they need no restore).
 */
export async function repairEscapedNewlines(cwd, files, { checkSyntax = defaultCheckSyntax } = {}) {
  const repaired = [];
  for (const rel of files) {
    if (!/\.[cm]?js$/i.test(rel)) continue;
    const absolute = path.join(cwd, ...rel.split('/'));
    const inside = path.relative(cwd, absolute);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) continue;
    let source;
    try { if ((await fs.lstat(absolute)).isSymbolicLink()) continue; source = await fs.readFile(absolute, 'utf8'); } catch { continue; }
    const fixed = unescapeLiteralNewlines(source);
    if (fixed == null) continue;
    await fs.writeFile(absolute, fixed);
    if ((await checkSyntax(absolute)).ok) repaired.push(rel);
    else await fs.writeFile(absolute, source);
  }
  return repaired;
}
/**
 * Put files back to their content in `before` (a snapshotSources map); a file that was not there before is removed.
 * Never writes through a link: a file that is now a symlink is removed and not recreated. Returns what was done per file.
 */
export async function restoreSources(cwd, files, before) {
  const done = [];
  for (const rel of files) {
    const absolute = path.join(cwd, ...rel.split('/'));
    const inside = path.relative(cwd, absolute);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) continue;
    let isLink = false;
    try { isLink = (await fs.lstat(absolute)).isSymbolicLink(); } catch { /* missing */ }
    try {
      if (isLink) { await fs.rm(absolute, { force: true }); done.push({ file: rel, action: 'removed_link' }); continue; }
      if (before.has(rel)) { await fs.writeFile(absolute, before.get(rel)); done.push({ file: rel, action: 'restored' }); }
      else { await fs.rm(absolute, { force: true }); done.push({ file: rel, action: 'removed' }); }
    } catch (error) { done.push({ file: rel, action: 'restore_failed', error: String(error.message).slice(0, 200) }); }
  }
  return done;
}
/** Every PARSE_CHECKED file of the project that does not parse now: [{ file, error }] (and skipped notes). */
export async function projectParseFailures(cwd, { checkSyntax = defaultCheckSyntax } = {}) {
  const failures = [], skipped = [];
  for (const rel of (await snapshotSources(cwd)).keys()) {
    const checked = await checkFileSyntax(path.join(cwd, ...rel.split('/')), rel, { checkSyntax });
    if (!checked.ok) failures.push({ file: rel, error: checked.error ?? 'syntax error' });
    else if (checked.skipped) skipped.push(checked.skipped);
  }
  return { failures, skipped };
}
/** Test counts from node:test output ("ℹ pass N" spec reporter, "# pass N" TAP); null when absent. */
export function nodeTestCounts(text) {
  const num = key => { const m = [...String(text ?? '').matchAll(new RegExp(`(?:ℹ|#) ${key} (\\d+)`, 'g'))].at(-1); return m ? Number(m[1]) : null; };
  return { tests: num('tests'), pass: num('pass'), fail: num('fail') };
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

/** Write protocol for small models (r3/r4 bench: empty milestones, write_precondition, guessed hashes). Injected into every milestone prompt. */
export const WRITE_PROTOCOL = `WRITE PROTOCOL (follow exactly):
- Call workspace.list on the project folder first, then workspace.read any file you will change.
- Prefer workspace.write with overwrite:true (and createParents:true when a parent folder might be missing). Inside the approved plan, a write with no mode also create-or-replaces — but always set overwrite:true yourself.
- For a small edit, workspace.replace {path, find, replace} with find copied verbatim from workspace.read. Never invent a hash.
- If a write is refused, the tool result includes the file's current content: use that and retry. Do not stop after one refusal.
- Every path listed for this milestone must exist and have been written or updated before you finish. An empty milestone fails the builder's check.
- Export a createApp() (or similarly named) HTTP server factory from src/app.js so tests can listen(0) and fetch it. Never leave TODO/placeholder bodies.`;

/** Deterministic package.json seed (r4: require() in missing/"commonjs" package.json cancelled every test). Written before milestones when absent. */
export function scaffoldPackageJson(name = 'app') {
  return `${JSON.stringify({ name: String(name).slice(0, 64) || 'app', version: '1.0.0', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`;
}
export const SCAFFOLD_HINT = `SCAFFOLD HINT: package.json may already exist with "type":"module" and "test":"node --test" (seeded by the builder). Keep that type. Do not switch to CommonJS or require(). Write src/app.js as an ES module that exports createApp() returning an http.Server (import http from 'node:http'). Example shape:
  import http from 'node:http';
  import { pathToFileURL } from 'node:url';
  export function createApp() {
    return http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end('ok'); });
  }
  if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) createApp().listen(Number(process.env.PORT) || 0);
Extend routes from the SPEC; keep files under ~150 lines.`;

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]s$/i;
export function usesNodeTest(request, plan) {
  if (!request.installDependencies) return true;     // built-ins only: node:test is the only runner there is
  const text = `${request.spec}\n${(plan?.milestones ?? []).map(m => m.goal).join('\n')}`;
  return /node:test|node --test/i.test(text) && !/\b(?:jest|vitest|mocha)\b/i.test(text);
}
export function writesTests(milestone) {
  return milestone.kind === 'tests' || milestone.kind === 'fix' || milestone.paths.some(p => TEST_PATH.test(p) || /^tests?\/?$/i.test(p));
}
/**
 * R8 P3: the milestone whose result the own-test gate judges: the last 'tests' milestone, else the last planned milestone
 * that writes tests; -1 when none does. Fix rounds are never gated (they run after the gate).
 */
export function gatedTestsIndex(plan) {
  const list = plan?.milestones ?? [];
  const tests = list.filter(m => m.kind === 'tests');
  if (tests.length) return tests.at(-1).index;
  const writing = list.filter(m => m.kind !== 'fix' && writesTests(m));
  return writing.length ? writing.at(-1).index : -1;
}
/**
 * 2026-12-10 app bench (qwen3-coder:30b, audit-log): the scaffold milestone took 35 of 70 minutes (two attempts, 13 list/read
 * calls then budget_context) re-making package.json and src/app.js that the builder's starter had already written. When the
 * starter wrote or kept every file the scaffold milestone lists and a feature milestone follows (and a later one remains),
 * the scaffold's goal and paths are folded into that feature milestone, so one agent run does both. Returns the plan
 * unchanged otherwise; `folded` says whether it changed.
 */
export function foldStarterScaffold(plan, starter, seeded = null) {
  const list = plan?.milestones ?? [];
  const [first, second] = list;
  // files the builder's scaffold seed made (package.json is seeded there, not by the starter) count as well
  const have = starter && !starter.error ? [...(starter.written ?? []), ...(starter.kept ?? []), ...(seeded?.created ?? []).filter(p => !p.endsWith('/'))] : [];
  const covered = p => p.endsWith('/') ? have.some(f => f.startsWith(p)) : have.includes(p);
  if (list.length < 3 || first?.kind !== 'scaffold' || second?.kind !== 'feature' || !first.paths.length || !first.paths.every(covered)) return { plan, folded: false };
  const seen = new Set();
  const entries = [...(second.entries ?? []), ...(first.entries ?? [])].filter(e => { const k = `${e.path}|${e.folder ? 1 : 0}`; if (seen.has(k)) return false; seen.add(k); return true; });
  const merged = { ...second, goal: `${second.goal}\nAlso (the planned scaffold step; the builder's starter already wrote these files, so edit them, do not recreate them): ${first.goal}`.slice(0, 4000),
    paths: [...new Set([...second.paths, ...first.paths])], entries };
  return { plan: { ...plan, milestones: [merged, ...list.slice(2)].map((m, index) => ({ ...m, index })) }, folded: true };
}
/**
 * R8 P3: a planning failure worth one more try after a pause: the pool (or the live server's relay) was busy, timed out,
 * was exhausted or answered 502/503. Never a missing model (404), a bad request, or a context that does not fit.
 */
export function isTransientPoolError(error) {
  if (!error || error.name === 'AbortError') return false;
  const code = String(error.code ?? ''), message = String(error.message ?? error);
  if (/\b404\b|not found|model_not_available|budget_context|invalid_|thinking_local_only/i.test(`${code} ${message}`)) return false;
  if (['model_pool_busy', 'model_pool_exhausted', 'model_pool_too_slow', 'provider_timeout'].includes(code)) return true;
  return /\b50[234]\b|time(?:d)?\s?out|timeout|exhausted|busy|too slow|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed|other side closed/i.test(message)
    && ['provider_unavailable', 'provider_error', 'provider_incomplete', ''].includes(code);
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
/** "module" or "commonjs" from the project's package.json (Node's default is commonjs), or null when it is missing or broken. */
export async function packageType(cwd) {
  try { const pkg = JSON.parse(await fs.readFile(path.join(cwd, 'package.json'), 'utf8')); return pkg?.type === 'module' ? 'module' : 'commonjs'; }
  catch { return null; }
}
/** Comments and string/template contents blanked, so `require(` inside a comment or a string does not count. */
function codeOnly(source) {
  return String(source).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, '""');
}
/**
 * Module-system mix-ups a small model makes (gauntlet r4 app audit: `require is not defined` in a "type":"module" app
 * cancelled every test). `node --check` passes such files, so this looks at the code: CommonJS in an ES module file
 * (require(, module.exports, exports.x =) or ES syntax in a CommonJS file (import ... from, export). A file that builds its
 * own require with createRequire is allowed.
 */
export function moduleSystemProblems(file, source, type) {
  const ext = /\.([cm]?)js$/i.exec(file)?.[1]?.toLowerCase();
  if (ext === undefined) return [];
  const esm = ext === 'm' || (ext === '' && type === 'module');
  const code = codeOnly(source), problems = [];
  if (esm) {
    const where = ext === 'm' ? 'an .mjs file' : 'a "type":"module" project';
    if (/(?<![\w$.])require\s*\(/.test(code) && !/\bcreateRequire\b/.test(code)) problems.push(`${file} uses require() but this is ${where} (ES modules): use import ... from '...'`);
    if (/(?<![\w$.])module\.exports\b|(?<![\w$.])exports\.[\w$]+\s*=/.test(code)) problems.push(`${file} uses module.exports/exports but this is ${where} (ES modules): use export`);
  } else {
    const where = ext === 'c' ? 'a .cjs file' : 'a CommonJS project (package.json has no "type":"module")';
    if (/^\s*import\s+(?:[\w$*{][^;]*?\s+from\s+)?['"]/m.test(code) || /^\s*export\s+(?:default|const|let|var|function|class|async|\{)/m.test(code)) problems.push(`${file} uses import/export but this is ${where}: ${ext === 'c' ? 'use require/module.exports' : 'set "type":"module" in package.json or use require'}`);
  }
  return problems;
}

/**
 * Did a milestone do what its plan said? (gauntlet r3: milestone 2 reported "completed" though every write to src/app.js
 * failed.) Fails when a declared file is missing, nothing declared changed, a write-type tool call failed and the same path
 * was never written successfully afterwards, a changed .js file or package.json does not parse, or a changed .js file uses
 * the wrong module system for the project. A file changed outside this milestone's list is allowed when it is inside the
 * build's approved paths (approvedPaths) and reported as a warning; outside them it is a problem.
 *
 * Live bench 2026-12-16 (qwen2.5-coder:1.5b hello-api): the builder's starter already writes package.json / src/app.js /
 * test/, so a feature/scaffold milestone whose declared files "all existed" used to pass with ZERO edits — the stub's
 * 404 fallback stayed, own tests (starter example) passed, and hidden acceptance failed. Scaffold and feature must
 * always change something; tests/fix may stay empty when earlier work (or the starter) already left the files in place
 * and npm test / the own-test gate decide.
 */
export async function verifyMilestone({ cwd, project, milestone, before, after, events = [], checkSyntax = defaultCheckSyntax, requireDeclared = true, approvedPaths = null, pendingPaths = [] }) {
  const coveredBy = paths => file => paths.some(p => (p.endsWith('/') ? fold(file).startsWith(fold(p)) : fold(file) === fold(p)));
  const covers = coveredBy(milestone.paths);
  const afterKeys = new Set([...after.keys()].map(fold));
  const changed = [...after.keys()].filter(file => before.get(file) !== after.get(file));
  const deleted = [...before.keys()].filter(file => !after.has(file));
  const problems = [];
  const declaredFiles = milestone.paths.filter(p => !p.endsWith('/'));
  const kind = milestone.kind;
  if (requireDeclared) {
    for (const file of declaredFiles) if (!afterKeys.has(fold(file))) problems.push(`${file} is in the plan for this milestone but does not exist`);
    // Nothing changed: scaffold/feature must always edit (starter/seed already created the paths). For tests/fix (or
    // callers that omit kind), allow an empty attempt when every declared file already existed — an earlier milestone
    // or the starter may have done the work; npm test and the own-test gate decide. Folder-only tests paths also pass
    // when covered files already exist under those folders (starter wrote test/app.test.js).
    const allExisted = declaredFiles.length > 0 && declaredFiles.every(file => [...before.keys()].some(k => fold(k) === fold(file)));
    // Only tests/fix folder paths may stay empty when covered files already exist (starter wrote test/). Callers that
    // omit kind keep the old rule: a folder-only milestone with no change still fails.
    const folderCovered = (kind === 'tests' || kind === 'fix')
      && declaredFiles.length === 0
      && milestone.paths.some(p => p.endsWith('/'))
      && [...before.keys()].some(covers);
    // Scaffold/feature must create or change content — a deletion-only attempt does not satisfy the edit gate
    // (otherwise force-rewrite is skipped and the starter stub stays).
    const mustEdit = kind === 'scaffold' || kind === 'feature';
    if (mustEdit) {
      if (![...changed].some(covers)) problems.push('no file declared for this milestone was created or changed');
    } else if (![...changed, ...deleted].some(covers) && (!allExisted && !folderCovered)) {
      problems.push('no file declared for this milestone was created or changed');
    }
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
  const type = await packageType(cwd);
  // r7 P1: every changed JS/TS/JSON file is parsed (was: .js and package.json only); the caller restores the failures
  const parseFailures = [], parseSkipped = [];
  for (const file of changed) {
    const absolute = path.join(cwd, ...file.split('/'));
    if (!PARSE_CHECKED.test(file)) continue;
    const checked = await checkFileSyntax(absolute, file, { checkSyntax });
    if (!checked.ok) {
      parseFailures.push({ file, error: checked.error ?? 'syntax error' });
      problems.push(/\.json$/i.test(file) ? `${file} is not valid JSON: ${String(checked.error ?? '').replace(/^not valid JSON: /, '').slice(0, 160)}` : `${file} does not parse: ${checked.error ?? 'syntax error'}`);
    } else if (checked.skipped) parseSkipped.push(checked.skipped);
    if (/\.[cm]?js$/i.test(file) && (type || /\.[cm]js$/i.test(file))) { try { problems.push(...moduleSystemProblems(file, await fs.readFile(absolute, 'utf8'), type)); } catch { /* unreadable: node --check reported it */ } }
  }
  // r6: an import of a name the other module does not export fails the whole file at load (r5 bench: 2 of 3 builds).
  // Every ES module of the project is checked once something changed (an unchanged importer breaks when its target
  // changes); targets a later milestone will write are not judged yet.
  const esmFiles = [...after.keys()].filter(file => /\.mjs$/i.test(file) || (type === 'module' && /\.js$/i.test(file)));
  if (changed.length && esmFiles.length) problems.push(...await importProblems(cwd, esmFiles, { pendingPaths }));
  const unchanged = declaredFiles.filter(file => before.has(file) && before.get(file) === after.get(file));
  const changedOutsidePlan = [...changed, ...deleted].filter(file => !covers(file));
  const warnings = [];
  if (changedOutsidePlan.length) {
    const approved = approvedPaths ? coveredBy(approvedPaths) : () => false;
    const inside = changedOutsidePlan.filter(approved), outside = changedOutsidePlan.filter(file => !approved(file));
    if (inside.length) warnings.push(`changed outside this milestone's list (allowed: inside the approved build paths): ${inside.slice(0, 20).join(', ')}`);
    if (outside.length) problems.push(`changed outside the approved build paths: ${outside.slice(0, 20).join(', ')}`);
  }
  return { ok: problems.length === 0, problems, warnings, changed: changed.filter(covers), changedOutsidePlan, deleted, unchanged, parseFailures, parseSkipped };
}

/**
 * Declared source files a scaffold/feature rewrite should touch when the model left the starter unchanged.
 * Prefers the app entry from the SPEC, then other small .js files under declared paths (at most maxFiles).
 */
export async function emptyMilestoneTargets(cwd, request, milestone, { maxFiles = 2 } = {}) {
  const entry = String(appEntry(request?.spec) || 'src/app.js').replace(/\\/g, '/');
  const known = [...(await snapshotProject(cwd)).keys()].filter(f => !f.startsWith(`${TEST_TMP}/`));
  const covers = file => milestone.paths.some(p => (p.endsWith('/') ? fold(file).startsWith(fold(p)) : fold(file) === fold(p)));
  const candidates = [];
  const consider = async rel => {
    // Stay inside the milestone's declared paths only (never pull an out-of-scope app entry).
    if (!rel || candidates.includes(rel) || !/\.[cm]?js$/i.test(rel) || !covers(rel)) return;
    try {
      const text = await fs.readFile(path.join(cwd, ...rel.split('/')), 'utf8');
      if (lineCount(text) > SMALL_FILE_LINES) return;
      candidates.push(rel);
    } catch { /* missing */ }
  };
  if (covers(entry)) await consider(entry);
  for (const file of known.filter(covers).sort()) {
    if (candidates.length >= maxFiles) break;
    await consider(file);
  }
  return candidates.slice(0, maxFiles);
}

/**
 * Concrete route-implementation reminders for empty-milestone / fix rewrites (live bench: 1.5B models rewrote
 * src/app.js with only comments about /health and left the 404 fallback). Pure.
 * `kind` selects Express (`app.get`), fullstack (`router.*` + SCHEMA), or bare `node:http` (`sendJson`).
 */
export function routeImplementHints(spec, { kind = null } = {}) {
  const express = kind === 'express';
  const fullstack = kind === 'fullstack';
  const routes = httpRoutesFromSpec(spec, fullstack
    ? { max: 8, skip: FULLSTACK_STARTER_ROUTES }
    : { max: 3 });
  const hints = routes.map(({ method, path: routePath }) => {
    const pathLit = JSON.stringify(routePath);
    if (method === 'GET' && /\/health$/i.test(routePath)) {
      if (express) {
        return `REQUIRED CODE (in createApp, before the 404 handler; real code not a comment): app.get(${pathLit}, (req, res) => res.status(200).json({ ok: true }));`;
      }
      if (fullstack) {
        return `REQUIRED CODE (real router registration, not a comment): router.get(${pathLit}, (req, res) => sendJson(res, 200, { ok: true }), { roles: ROLES });`;
      }
      return `REQUIRED CODE (add inside createApp, BEFORE the 404 fallback; do not leave as a comment): if (req.method === 'GET' && url.pathname === ${pathLit}) return sendJson(res, 200, { ok: true });`;
    }
    const verb = method.toLowerCase();
    if (express) {
      return `REQUIRED: implement ${method} ${routePath} with app.${verb}(${pathLit}, ...) before the 404 handler (real code, not a comment).`;
    }
    if (fullstack) {
      return `REQUIRED: register ${method} ${routePath} with router.${verb}(${pathLit}, handler, { roles }) under "the spec's routes go here" (real code, not a comment); add matching CREATE TABLE IF NOT EXISTS to SCHEMA in src/db.js.`;
    }
    return `REQUIRED: implement ${method} ${routePath} inside createApp() before the 404 fallback (real code, not a comment).`;
  });
  if (fullstack && matchFullstackOverlay(spec)) {
    hints.unshift('REQUIRED: keep starter auth/stripe; implement the SPEC domain in src/app.js + src/db.js (tables + router routes). Prefer editing the marked "spec\'s routes go here" block and SCHEMA.');
  }
  return hints;
}

/** Codes of a find/replace edit that did not apply (r7 bench: replace_not_found and edit_no_change in both builds). */
export const REPLACE_FAILURE_CODES = new Set(['replace_not_found', 'replace_ambiguous', 'edit_no_change', 'edit_not_found', 'edit_ambiguous']);
/**
 * Project files whose LAST write-type tool result in these events was a failed find/replace (r7 P1): the next attempt
 * rewrites them whole instead of repeating the edit. Paths are relative to the project.
 */
export function failedReplaces(events, project) {
  const last = new Map(), prefix = `${project}/`;
  for (const event of events || []) {
    if (event?.type !== 'tool_result' || !WRITE_TOOLS.has(event.data?.name)) continue;
    const raw = event.data.path ?? event.data.arguments?.path;
    if (typeof raw !== 'string') continue;
    const relative = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    const rel = relative.startsWith(prefix) ? relative.slice(prefix.length) : relative;
    const result = event.data.result ?? {};
    last.set(fold(rel), { rel, failed: result.ok === false && REPLACE_FAILURE_CODES.has(result.code) });
  }
  return [...last.values()].filter(v => v.failed).map(v => v.rel);
}

/**
 * System prompt for the milestone planner (exported for CI prompt checks). Small-model failures on the hidden-acceptance
 * bench (0/5) clustered around vague plans, missing src/app.js, and jest-shaped tests — this prompt pins the shape.
 */
export function planSystem({ maxMilestones, install, template = null }) {
  // R8 P3 bench: with the full-stack starter, a scaffold milestone listing src/auth.js, src/http.js and src/stripe.js
  // had the model rewrite them from scratch (their exports gone, every import broken)
  const fullstack = template === 'fullstack' ? `
- FULL-STACK STARTER: the builder has already written package.json, src/app.js, src/db.js, src/auth.js, src/http.js, src/stripe.js, src/server.js, public/ and test/app.test.js. The scaffold milestone lists ONLY package.json and src/app.js (or src/db.js) and adds the spec's tables/routes there. NEVER list src/auth.js, src/http.js or src/stripe.js in any milestone: they work and are imported as they are.` : '';
  return `You plan software builds for an autonomous coding agent. Reply with ONLY one JSON object, no prose and no code fences.
Example (shape only — adapt titles/goals/paths to the SPEC):
{"name":"todo-api","milestones":[{"title":"Scaffold ESM HTTP app","kind":"scaffold","goal":"package.json with type module + test script node --test; src/app.js exports createApp() HTTP server","paths":["package.json","src/app.js"]},{"title":"Core routes","kind":"feature","goal":"Implement the SPEC routes and in-memory store in src/","paths":["src/"]},{"title":"node:test coverage","kind":"tests","goal":"test/*.test.js using node:test + node:assert/strict; listen(0) + fetch createApp()","paths":["test/"]}]}
Rules:
- 2 to ${maxMilestones} milestones, in order: one scaffold, then feature(s), then one tests milestone last. Each milestone must be small enough to write in about 8 files.
- First milestone kind MUST be "scaffold" and MUST list package.json plus src/app.js (or src/). Last milestone kind MUST be "tests" and MUST list test/ or a test/*.test.js file.
- "paths" are relative to the project folder; a folder ends with "/". List every file or folder the milestone may create or change. Never list .env files, keys or secrets, and never the whole project.
- Node.js 20+ with ES modules ("type":"module"). ${install ? 'Packages may be added to package.json; they are installed with npm install --ignore-scripts before tests.' : 'Use ONLY Node built-in modules (node:http, node:fs, node:path, node:crypto, node:test, node:assert/strict, node:url): no packages can be installed.'}
- Export createApp() from src/app.js so tests can start the server without spawning a child process.
- The tests milestone writes tests that run with "npm test" (script: "node --test") using node:test + node:assert/strict only (no jest/vitest/mocha, no beforeAll/afterAll/expect). Tests may listen on a local port; they must not need the public internet.${fullstack}`;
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

/**
 * R10 P4: the plan text without a thinking model's reasoning (r9 bench, qwen3:30b-a3b: "Wai…" reasoning inside the plan, or
 * the reply cut at the output cap while it was still thinking). Removes closed <think> blocks, everything up to a lone
 * </think>, and code fences. Text before the first { or [ is skipped by the parser, which also tries a later { when an
 * earlier one (a brace in the reasoning) does not start a plan.
 */
export function stripReasoning(text) {
  let raw = String(text ?? '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  const lone = raw.search(/<\/think(?:ing)?>/i);
  if (lone >= 0) raw = raw.slice(raw.search(/<\/think(?:ing)?>/i)).replace(/^<\/think(?:ing)?>/i, '');
  return raw.replace(/```(?:json)?/gi, '');
}
// the first parse of `raw` from position `start` (an object, or an array of milestones): { value } or { error }
function parseFrom(raw, start) {
  const open = raw[start], closer = open === '[' ? ']' : '}';
  let firstError;
  // small models sometimes add a stray bracket or a trailing remark after the object: try each closing bracket from the last
  for (let close = raw.lastIndexOf(closer); close > start; close = raw.lastIndexOf(closer, close - 1)) {
    try { return { value: JSON.parse(raw.slice(start, close + 1)) }; } catch (error) { firstError ??= error; }
  }
  const closed = closeBrackets(raw.slice(start));     // a missing closing bracket at the end (seen live): close what is still open
  if (closed) { try { return { value: JSON.parse(closed) }; } catch (error) { firstError ??= error; } }
  return { error: firstError };
}

export function parseMilestonePlan(text, { project, maxMilestones = 5, requireShape = maxMilestones >= 2 } = {}) {
  const raw = stripReasoning(text);
  const starts = [];
  for (const m of raw.matchAll(/[{[]/g)) { starts.push(m.index); if (starts.length >= 24) break; }
  if (!starts.length) fail('plan_invalid', 'The model did not return a JSON milestone plan');
  let parsed, firstError;
  const firstStart = starts[0];
  for (const start of starts) {
    const r = parseFrom(raw, start);
    if (r.error) { firstError ??= r.error; continue; }
    // a bare array of milestone objects is a plan too
    const value = Array.isArray(r.value) ? (r.value.length && r.value.every(x => x && typeof x === 'object' && ('title' in x || 'goal' in x)) ? { milestones: r.value } : null) : r.value;
    if (value && typeof value === 'object' && Array.isArray(value.milestones)) { parsed = value; break; }
    if (value && typeof value === 'object') parsed ??= value;   // an object without milestones: reported below unless a later one has them
  }
  if (parsed === undefined) {
    const at = Number(/position (\d+)/.exec(firstError?.message ?? '')?.[1] ?? -1);
    fail('plan_invalid', `The milestone plan is not valid JSON: ${firstError?.message ?? 'no object'}${at >= 0 ? ` (near: ${JSON.stringify(raw.slice(firstStart + Math.max(0, at - 60), firstStart + at + 20))})` : ''}`);
  }
  const list = parsed?.milestones;
  const minMilestones = requireShape ? Math.min(2, maxMilestones) : 1;
  if (!Array.isArray(list) || list.length < minMilestones || list.length > maxMilestones) {
    fail('plan_invalid', `The plan needs ${minMilestones}–${maxMilestones} milestones`);
  }
  const milestones = list.map((m, index) => {
    if (!m || typeof m.title !== 'string' || !m.title.trim() || typeof m.goal !== 'string' || !m.goal.trim()) fail('plan_invalid', `Milestone ${index + 1} needs a title and a goal`);
    if (!Array.isArray(m.paths) || !m.paths.length || m.paths.length > 32) fail('plan_invalid', `Milestone ${index + 1} needs 1–32 paths`);
    let kind = KINDS.has(m.kind) ? m.kind : index === 0 ? 'scaffold' : 'feature';
    // normalize order for small models that omit/mislabel kind: first = scaffold; last looks like tests → tests
    if (index === 0) kind = 'scaffold';
    else if (index === list.length - 1 && list.length >= 2) {
      const blob = `${m.title}\n${m.goal}\n${m.paths.join('\n')}`;
      if (kind === 'tests' || kind === 'fix' || kind === 'scaffold' || /test/i.test(blob)) kind = 'tests';
    }
    const entries = normalizePlanEntries(m.paths.map(p => ({ path: `${project}/${String(p).replace(/^[\\/]+/, '').replace(/^\.\//, '')}`, ops: [...PLAN_OPS] })));
    return { index, title: m.title.trim().slice(0, 200), kind, goal: m.goal.trim().slice(0, 4000), paths: entries.map(e => `${e.path.slice(project.length + 1)}${e.folder ? '/' : ''}`), entries };
  });
  // Prefer a plan that can actually build: surface missing scaffold/tests paths as plan_invalid so the planner retries.
  if (requireShape) {
    const paths = milestones.flatMap(m => m.paths).map(p => p.replace(/\\/g, '/'));
    const hasPkg = paths.some(p => p === 'package.json');
    const hasApp = paths.some(p => p === 'src/app.js' || p === 'src/');
    const hasTests = paths.some(p => TEST_PATH.test(p) || p === 'test/' || p === 'tests/');
    if (!hasPkg || !hasApp || !hasTests) {
      fail('plan_invalid', `The plan must cover package.json, src/app.js (or src/), and test/ at the project root (got: ${paths.slice(0, 24).join(', ')})`);
    }
  }
  return { name: typeof parsed.name === 'string' ? parsed.name.slice(0, 80) : project, milestones };
}

/**
 * R10 P4: the plan the builder makes itself when the model's plan could not be parsed twice: scaffold, feature(s), tests,
 * built from the spec's numbered requirements. Same shape and checks as a model plan (it goes through parseMilestonePlan).
 */
export function fallbackPlan(spec, { project, maxMilestones = 4, template = null } = {}) {
  const items = numberedRequirements(spec);
  const featureCount = Math.max(1, Math.min(maxMilestones - 2, items.length ? Math.ceil(items.length / 3) : 1));
  const groups = Array.from({ length: featureCount }, () => []);
  items.forEach((item, i) => groups[Math.min(featureCount - 1, Math.floor(i * featureCount / items.length))].push(item));
  const fullstack = template === 'fullstack';
  const featurePaths = fullstack ? ['src/app.js', 'src/db.js', 'public/'] : ['src/'];
  const milestones = [
    { title: 'Scaffold ESM HTTP app', kind: 'scaffold', paths: ['package.json', 'src/app.js'],
      goal: 'package.json with "type":"module" and the test script "node --test"; src/app.js exports createApp() returning an http.Server that is not listening, with the SPEC\'s data store and a JSON 404 fallback.' },
    ...groups.map((group, i) => ({ title: featureCount > 1 ? `Spec requirements, part ${i + 1}` : 'Spec requirements', kind: 'feature', paths: featurePaths,
      goal: group.length ? `Implement these requirements of the SPEC in ${fullstack ? 'src/app.js and src/db.js' : 'src/'} (all of their status codes, validation and replies):\n${group.map(g => `${g.n}. ${g.text}`).join('\n')}` : `Implement every route, validation and reply the SPEC describes in ${fullstack ? 'src/app.js and src/db.js' : 'src/'}.` })),
    { title: 'node:test coverage', kind: 'tests', paths: ['test/'],
      goal: `test/app.test.js using node:test + node:assert/strict: listen(0) and fetch createApp(). Write at least ${Math.max(items.length, 1)} test() cases, one per requirement of the SPEC (and one per "Tests:" line when the SPEC lists them).` },
  ].slice(0, Math.max(2, maxMilestones));
  if (milestones.at(-1).kind !== 'tests') milestones[milestones.length - 1] = { title: 'node:test coverage', kind: 'tests', paths: ['test/'], goal: 'test/app.test.js using node:test + node:assert/strict: listen(0) and fetch createApp(); one test() per requirement of the SPEC.' };
  return parseMilestonePlan(JSON.stringify({ name: project, milestones }), { project, maxMilestones });
}

/**
 * R10 P4: the input and output budget of one milestone run, from the model's context window `ctx` (tokens, as the pool
 * reports it). The service counts input in bytes (about 3.6 per token): the prompt may use 90 % of the window less the room
 * for one reply; the whole run's output may be a few windows long (many replies). Never above the fixed profile caps, so
 * a small window gets a small budget instead of a "budget_context" failure deep inside a run. null without a window.
 */
export function milestoneBudget(ctx) {
  const window = Number(ctx);
  if (!Number.isFinite(window) || window <= 0) return null;
  const reply = Math.min(4096, Math.floor(window / 4));
  // 2026-12-11: capped at the app profile's LIMIT, not its default: the run counts one token per byte (~3.6x real), so a
  // 32k window fits ~90k "estimate tokens"; the 40,000 default failed qwen3-coder:30b runs with budget_context at ~10k real
  return { maxInputTokens: Math.max(1024, Math.min(APP_BUDGET_LIMITS.maxInputTokens[1], Math.floor((window * 0.9 - reply) * 3.6))),
    maxOutputTokens: Math.max(512, Math.min(APP_AGENT_BUDGET.maxOutputTokens, Math.floor(window * 3))) };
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

/** The package.json "type" line every milestone prompt carries (r4 app audit: require() in a "type":"module" app). */
export function moduleNote(pkgType) {
  if (pkgType === 'module') return 'MODULE SYSTEM: package.json has "type":"module". Every .js file is an ES module: use import x from \'./file.js\' (with the .js extension) and export; never require(), module.exports or __dirname.';
  if (pkgType === 'commonjs') return 'MODULE SYSTEM: package.json has NO "type":"module", so .js files are CommonJS. The spec wants ES modules: add "type":"module" to package.json, then use import/export everywhere; never mix require() with import.';
  return 'MODULE SYSTEM: package.json does not exist yet. Create it with "type":"module"; every .js file is then an ES module: use import/export (with .js extensions), never require() or module.exports.';
}

// Per-run model choice: the request's `model`, else APP_BUILDER_MODEL, else (pool builds only) APP_BUILDER_POOL_MODEL —
// the model measured best on the hidden-acceptance bench among the ones installed on the pool — else the provider default.
export const APP_BUILDER_POOL_MODEL = null;
const MODEL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,199}$/;
export function defaultBuildModel(provider, env = process.env) {
  const fromEnv = String(env.APP_BUILDER_MODEL ?? '').trim();
  if (fromEnv) { if (!MODEL_NAME.test(fromEnv)) fail('invalid_request', 'APP_BUILDER_MODEL must be an exact model name'); return fromEnv; }
  return provider === 'pool' ? APP_BUILDER_POOL_MODEL : null;
}
export function buildModel(request) {
  return request.model ?? (request.provider === 'pool' ? 'pool:default' : process.env.FRAYMUS_DEFAULT_MODEL || 'fraynix-dreamer-ultimate:8b');
}

export function describeBuild({ project, milestones, runTests, installDependencies, sandbox, fixRounds = 1, starter = false, modelSwap = null, template = null }) {
  const lines = [];
  lines.push(`Before milestones: if ${project}/package.json is missing, seed it with "type":"module" and "test":"node --test", and create empty src/ and test/ folders.`);
  if (starter && template === 'fullstack') lines.push(`Before milestone 1: the builder itself writes the full-stack starter in ${project}/ (a React page served by the app from public/, node:sqlite storage, session-cookie login with scrypt-hashed passwords and admin/member/viewer roles, a Stripe TEST-mode webhook stub that checks the signature with a test secret, .github/workflows/ci.yml and a Dockerfile; nothing is built, pushed or deployed), only files that do not exist yet, and commits it.`);
  else if (starter) lines.push(`Before milestone 1: the builder itself writes a starter project in ${project}/ (package.json with "type":"module", the app module, src/server.js as the run script and test/app.test.js), only files that do not exist yet, and commits it.`);
  lines.push(...milestones.map(m => `Milestone ${m.index + 1} (${m.kind}): ${m.title}. May create, change, delete or rename without asking again: ${m.paths.map(p => `${project}/${p}`).join(', ')}.`));
  lines.push(`After each milestone: commit everything in ${project}/ to a local git repository there (created if missing). Nothing is pushed.`);
  if (installDependencies) lines.push(`Before tests: run "npm install --ignore-scripts" in ${project}/ on this computer, outside the sandbox (downloads packages from the npm registry; their install scripts are not run). Only registry packages with a semver version are installed: a file:, link:, git, URL, path, workspace or npm: alias dependency, a project .npmrc/.yarnrc/.pnpmrc, or a lock file that links or points off the registry stops the build. npm ignores your own and the global npmrc for this install. Afterwards, and before and after the tests, the build stops if any symlink or junction in ${project}/ leads outside it.`);
  lines.push('After each milestone its files are checked (declared files exist and changed, no failed write left behind, JavaScript parses with "node --check", which runs nothing, and imports match what the other files export). A planned file the model did not create gets one extra "create" step first. Simple require()/module.exports in this ES-module project is rewritten to import/export by the builder and reported. A file a step leaves unparseable (JavaScript, JSON, TypeScript when a parser is installed) is put back to its content from before that step, and never committed. A milestone that fails the check is retried once with the same paths, in a fresh, smaller context (at most a few thousand characters); a small file that did not parse or whose find/replace failed is rewritten whole instead.');
  if (modelSwap?.allowed) lines.push('Model swap is on (operator setting CHANDRA_ALLOW_MODEL_SWAP=1): before the first load of this build\'s model, other models on that machine may be unloaded; each swap is recorded in the model pool status.');
  if (runTests) lines.push(`After the last milestone: run the project's tests ("node --test") in ${project}/ on this computer under Node's permission model (${sandbox}): the model-written tests can read and write only ${project}/, cannot start programs (no PowerShell, no npm), worker threads or native addons, and get no environment beyond PATH and a temp folder inside the project. They get no network at all (their own app's HTTP server is served to them in-process), and git hooks or config they write are never run (the build stops if they change them). ${fixRounds === 0 ? 'If they fail, the failure is reported; no fix milestone runs.' : `If they fail, ${fixRounds === 1 ? 'one fix milestone runs' : `up to ${fixRounds} fix milestones run`} with the same paths and tests run once more after each.`}`);
  lines.push('Any write outside these paths, and any other approval-gated tool, still stops and asks.');
  return lines;
}

/**
 * Write package.json only if absent, without following a symlink (O_EXCL|O_NOFOLLOW). Returns whether a new file was created.
 * EEXIST means another process (or a pre-existing file/symlink) won the race — treat as already present.
 */
export async function writePackageJsonExclusive(pkgPath, contents) {
  const { openSync, writeSync, closeSync, constants } = await import('node:fs');
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = openSync(pkgPath, flags, 0o644);
    writeSync(fd, contents);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST' || error.code === 'ELOOP') return false;
    throw error;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch (error) { console.error('[app-builder] seed close:', error.message); }
  }
}

/**
 * Deterministic project seed before the first model milestone. Avoids the CommonJS/`require is not defined` wipeouts
 * from a missing or wrong package.json. Idempotent: never overwrites an existing package.json. Failures throw (AgentError)
 * so execute can mark the build failed before any model milestone runs.
 */
export async function seedProjectScaffold({ cwd, project, policy = null, git = defaultGit } = {}) {
  const created = [];
  const rootReal = await fs.realpath(cwd);
  for (const folder of ['src', 'test']) {
    const relative = `${project}/${folder}`;
    try {
      if (policy?.mkdir) await policy.mkdir(relative);
      else await fs.mkdir(path.join(cwd, folder), { recursive: true });
      created.push(`${folder}/`);
    } catch (error) {
      fail('scaffold_failed', `Could not create ${relative}: ${String(error.message).slice(0, 200)}`);
    }
  }
  const pkgPath = path.join(cwd, 'package.json');
  let wrotePackage = false;
  let missing = false;
  try {
    const st = await fs.lstat(pkgPath);
    if (st.isSymbolicLink()) fail('scaffold_failed', 'package.json is a symlink; refusing to seed through it');
  } catch (error) {
    if (error.code !== 'ENOENT') fail('scaffold_failed', `Could not inspect package.json: ${String(error.message).slice(0, 200)}`);
    missing = true;
  }
  if (missing) {
    try {
      wrotePackage = await writePackageJsonExclusive(pkgPath, scaffoldPackageJson(project.split('/').pop() || 'app'));
      if (wrotePackage) {
        const writtenReal = await fs.realpath(pkgPath);
        if (!writtenReal.startsWith(rootReal + path.sep) && writtenReal !== path.join(rootReal, 'package.json')) {
          await fs.unlink(pkgPath).catch(() => {});
          fail('scaffold_failed', 'package.json resolved outside the project folder after seed');
        }
        created.push('package.json');
      }
    } catch (error) {
      if (error.code === 'scaffold_failed') throw error;
      fail('scaffold_failed', `Could not write package.json: ${String(error.message).slice(0, 200)}`);
    }
  }
  let commit = null;
  const staged = created.filter(c => c === 'package.json' || c === 'src/' || c === 'test/');
  if (staged.length) {
    try {
      // Stage only what this seed created — never git add -A (would commit unrelated pending work).
      const toAdd = [];
      if (created.includes('package.json')) toAdd.push('package.json');
      if (created.includes('src/')) toAdd.push('src');
      if (created.includes('test/')) toAdd.push('test');
      if (toAdd.length) {
        await git(['add', '--', ...toAdd], cwd);
        const status = (await git(['status', '--porcelain', '--', ...toAdd], cwd)).stdout.trim();
        if (status) {
          await git(['commit', '-q', '--no-verify', '-m', 'Seed ESM package.json and folders'], cwd);
          commit = (await git(['rev-parse', 'HEAD'], cwd)).stdout.trim();
        }
      }
    } catch (error) {
      fail('scaffold_failed', `Could not commit scaffold: ${String(error.message || error.stderr || error).slice(0, 200)}`);
    }
  }
  return { created, wrotePackage, commit };
}

export const MAX_ATTEMPTS = 3;
/** R10 P5: attempt 1 builds in the project folder itself; attempt N in a fresh sibling folder. */
export function attemptProject(project, n) { return n <= 1 ? project : `${project}-attempt${n}`; }
/** The same plan in another folder (paths are relative to the project; entries carry the folder prefix). */
export function rerootPlan(plan, from, to) {
  return { ...plan, milestones: plan.milestones.map(m => ({ ...m, entries: normalizePlanEntries(m.paths.map(p => ({ path: `${to}/${p}`, ops: [...PLAN_OPS] }))) })) };
}
/** What one attempt measured about itself (its own tests and checks only). */
export function summarizeAttempt({ attempt, project, result, status, error = null, seconds = 0 }) {
  const ms = result.milestones ?? [];
  const last = new Map(); for (const r of ms) last.set(r.index, r);
  const finals = [...last.values()].filter(r => r.kind !== 'fix');
  const failedMs = finals.filter(r => r.status !== 'completed').length;
  const counts = result.tests?.counts ?? {};
  const testsOk = result.tests?.ok === true;
  const problems = failedMs + (testsOk ? 0 : 1) + (result.finalParse?.failures?.length ?? 0);
  return { attempt, project, status, ownTests: { ran: Boolean(result.tests?.ran), ok: testsOk, pass: counts.pass ?? 0, fail: counts.fail ?? 0, tests: counts.tests ?? null },
    milestones: { ok: finals.length - failedMs, failed: failedMs, records: ms.length }, calls: result.usage?.runs ?? 0, seconds, problems, ...(error ? { error: String(error).slice(0, 300) } : {}) };
}
export function attemptPasses(summary) { return summary.ownTests?.ok === true && /^completed/.test(summary.status ?? ''); }
/** The attempt number to keep: first whose own tests pass, else most own tests passing, then fewest problems, then earliest. */
export function chooseAttempt(summaries) {
  const first = summaries.find(attemptPasses);
  if (first) return first.attempt;
  return [...summaries].sort((a, b) => (b.ownTests?.pass ?? 0) - (a.ownTests?.pass ?? 0) || (a.problems ?? 0) - (b.problems ?? 0) || a.attempt - b.attempt)[0].attempt;
}

export function createAppBuilder({ db, agent, git = defaultGit, npm = defaultNpm, checkSyntax = defaultCheckSyntax, sandboxReason = 'the Docker code sandbox has no host mounts, so it cannot see the project; the permission model is used instead', pollMs = 400, onEvent, starter = true, createMissing = true, modelPool = null, fixPromptChars = null, planRetryMs = 60_000, ownTestGate = true } = {}) {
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
      runTests: request.runTests, installDependencies: request.installDependencies, fixRounds: request.fixRounds ?? 1, attempts: request.attempts ?? 1, template: request.template ?? null, plan: row.plan_json ? JSON.parse(row.plan_json) : null,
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
    for (const key of Object.keys(input)) if (!['spec', 'project', 'model', 'provider', 'runTests', 'installDependencies', 'maxMilestones', 'fixRounds', 'template', 'attempts'].includes(key)) fail('invalid_request', `Unsupported build field: ${key}`);
    // R8 P3: an opt-in starter template (the default starter is chosen from the spec)
    if (input.template !== undefined && !STARTER_TEMPLATES.includes(input.template)) fail('invalid_request', `template must be one of: ${STARTER_TEMPLATES.join(', ')}`);
    // R10 P5: best of N whole builds (default 1 = one build, as before)
    if (input.attempts !== undefined && (!Number.isInteger(input.attempts) || input.attempts < 1 || input.attempts > MAX_ATTEMPTS)) fail('invalid_request', `attempts must be 1–${MAX_ATTEMPTS}`);
    const fixRounds = input.fixRounds ?? 1;
    if (!Number.isInteger(fixRounds) || fixRounds < 0 || fixRounds > 3) fail('invalid_request', 'fixRounds must be 0–3');
    if (typeof input.spec !== 'string' || input.spec.trim().length < 20 || input.spec.length > 20000) fail('invalid_request', 'spec must be 20–20000 characters');
    if (typeof input.project !== 'string') fail('invalid_request', 'project must be a workspace-relative folder name');
    let pe = input.project.length; while (pe > 0 && (input.project[pe - 1] === '/' || input.project[pe - 1] === '\\')) pe--;   // linear trim (CodeQL polynomial-redos)
    const project = allowedRelative(input.project.slice(0, pe)).join('/');
    if (input.provider !== undefined && !['ollama', 'pool'].includes(input.provider)) fail('invalid_provider', 'Builds use local Ollama or the private model pool');
    if (input.model !== undefined && (typeof input.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,199}$/.test(input.model))) fail('invalid_request', 'model must be an exact model name');
    const maxMilestones = input.maxMilestones ?? 4;
    if (!Number.isInteger(maxMilestones) || maxMilestones < 2 || maxMilestones > 6) fail('invalid_request', 'maxMilestones must be 2–6');
    const model = input.model ?? defaultBuildModel(input.provider);
    return { spec: input.spec.trim(), project, ...(model ? { model } : {}), ...(input.provider ? { provider: input.provider } : {}), runTests: input.runTests !== false, installDependencies: input.installDependencies === true, maxMilestones, fixRounds, ...(input.template ? { template: input.template } : {}), ...(input.attempts !== undefined && input.attempts > 1 ? { attempts: input.attempts } : {}) };
  }

  /** Plan a build: one model call for the milestone plan, then wait for one approval. Nothing is written yet. */
  async function create(input, { signal } = {}) {
    if (closing) fail('agent_closed', 'The app builder is shutting down');
    const request = normalizeRequest(input), id = randomUUID(), now = Date.now();
    db.prepare("INSERT INTO agent_app_builds(id,status,request_json,created_at,updated_at) VALUES (?,'planning',?,?,?)").run(id, JSON.stringify(request), now, now);
    // r6: a build that names a larger model may ask the pool to make room for it (unload the other models on that
    // machine before its first load). The pool refuses unless the operator set CHANDRA_ALLOW_MODEL_SWAP=1.
    let modelSwap = null;
    if (request.model && request.provider === 'pool' && typeof modelPool?.requestModelSwap === 'function') {
      try { modelSwap = modelPool.requestModelSwap(request.model, { by: `app-build:${id}` }); } catch (error) { modelSwap = { allowed: false, reason: String(error.message).slice(0, 200) }; }
    }
    const releaseSwap = () => { if (modelSwap?.allowed) { try { modelPool.releaseModelSwap?.(request.model); } catch { /* advisory */ } } };
    try {
      const messages = [{ role: 'system', content: planSystem(request) }, { role: 'user', content: `Project folder: ${request.project}/\n\nSpec (from the user):\n${request.spec}` }];
      // R8 P3: a planning call the pool could not serve for a passing reason (busy, timed out, exhausted, a 502/503 from
      // the live server's relay) is tried ONCE more after planRetryMs, instead of failing the spec (r8 bench: 8 specs
      // ended in plan_failed within 0–3 s while home's single slot was busy).
      let planRetry = null;
      const planCall = async msgs => {
        try { return await agent.complete({ provider: request.provider, model: request.model, messages: msgs, maxOutputTokens: PLAN_OUTPUT_TOKENS, format: 'json', think: false, ...(signal ? { signal } : {}) }); }
        catch (error) {
          if (planRetry || closing || signal?.aborted || !isTransientPoolError(error)) throw error;
          planRetry = { after: `${error.code ?? 'error'}: ${String(error.message).slice(0, 300)}`, waitMs: planRetryMs, at: Date.now() };
          update(id, { result: { planRetry } });
          await sleep(planRetryMs, undefined, signal ? { signal } : {});
          if (closing) throw error;
          return agent.complete({ provider: request.provider, model: request.model, messages: msgs, maxOutputTokens: PLAN_OUTPUT_TOKENS, format: 'json', think: false, ...(signal ? { signal } : {}) });
        }
      };
      let answer = await planCall(messages);
      let parsedPlan, planFallback = null;
      try { parsedPlan = parseMilestonePlan(answer.text, { project: request.project, maxMilestones: request.maxMilestones }); }
      catch (error) {
        if (error.code !== 'plan_invalid') throw error;
        // one more ask, with the parse error (gauntlet r3 bench: 5 of 5 qwen3:14b plans once came back as broken JSON)
        const retry = [...messages, { role: 'assistant', content: stripReasoning(answer.text).slice(0, 6000) }, { role: 'user', content: `That reply could not be used: ${error.message}. Reply again with ONLY the corrected JSON object.` }];
        const firstReason = error.message;
        answer = await planCall(retry);
        try { parsedPlan = parseMilestonePlan(answer.text, { project: request.project, maxMilestones: request.maxMilestones }); }
        catch (second) {
          if (second.code !== 'plan_invalid') throw second;
          // R10 P4: two unusable plans (r9 bench: qwen3:30b-a3b 0/6): the builder plans scaffold / feature / tests from the spec itself
          parsedPlan = fallbackPlan(request.spec, { project: request.project, maxMilestones: request.maxMilestones, template: request.template });
          planFallback = { reason: 'two plans from the model could not be parsed', errors: [firstReason, second.message].map(m => String(m).slice(0, 200)), at: Date.now() };
          update(id, { result: { planFallback } });
          try { console.warn(`[app-builder] ${id}: the model's plan could not be parsed twice; using the deterministic scaffold/feature/tests plan built from the spec`); } catch { /* logging is advisory */ }
        }
      }
      const plan = { ...parsedPlan, plannedBy: { provider: answer.provider, model: answer.model, ...(answer.pool ? { host: answer.pool.host, poolModel: answer.pool.model } : {}), ...(planRetry ? { retriedAfter: planRetry.after, waitMs: planRetry.waitMs } : {}), ...(planFallback ? { fallback: planFallback } : {}) }, ...(modelSwap ? { modelSwap } : {}) };
      const lines = describeBuild({ ...request, milestones: plan.milestones, sandbox: sandboxReason, starter, modelSwap });
      if (planFallback) lines.unshift('The model\'s plan could not be parsed after two tries, so this plan was made by the builder from the spec (scaffold, feature, tests).');
      return update(id, { status: 'awaiting_approval', plan, approval: { summary: `Build "${plan.name}" in ${request.project}/ in ${plan.milestones.length} milestones${planFallback ? ' (plan made by the builder)' : ''}`, lines, approveWith: `POST /api/agent/apps/${id}/approve {"approved":true}` } });
    } catch (error) {
      releaseSwap();
      update(id, { status: 'failed', error: `${error.code ?? 'plan_failed'}: ${String(error.message).slice(0, 500)}` });
      throw error;
    }
  }
  function approve(id, decision, { decidedBy = 'local' } = {}) {
    const row = read(id); if (!row) fail('build_not_found', 'Build not found');
    if (!decision || typeof decision.approved !== 'boolean' || Object.keys(decision).some(k => k !== 'approved')) fail('invalid_approval', 'approved (boolean) is required');
    if (row.status !== 'awaiting_approval') fail('approval_mismatch', `Build is ${row.status}, not awaiting approval`);
    db.prepare('UPDATE agent_app_builds SET decided_by=? WHERE id=?').run(String(decidedBy).slice(0, 200), id);
    if (!decision.approved) { const req = JSON.parse(row.request_json); if (req.model) { try { modelPool?.releaseModelSwap?.(req.model); } catch { /* advisory */ } } return update(id, { status: 'rejected' }); }
    const next = update(id, { status: 'running', result: { milestones: [], startedAt: Date.now() } });
    const work = execute(id).catch(error => { if (!BUILD_DONE.has(read(id)?.status)) update(id, { status: 'failed', error: `${error.code ?? 'build_failed'}: ${String(error.message).slice(0, 500)}` }); })
      .finally(() => running.delete(id));
    running.set(id, { promise: work, cancelled: false, runId: null, abort: new AbortController() });
    return next;
  }
  function cancel(id) {
    const row = read(id); if (!row) fail('build_not_found', 'Build not found');
    if (BUILD_DONE.has(row.status)) return view(row);
    const live = running.get(id);
    if (live) {
      live.cancelled = true;
      try { live.abort?.abort(); } catch { /* already aborted */ }
      if (live.runId) { try { agent.cancel(live.runId); } catch { /* already terminal */ } }
    }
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
    // r7 H-1: `git add -A` runs unsandboxed; never let it stage what a link outside the project points at
    const links = await findLinkEscapes(cwd);
    if (links.escapes.length || links.incomplete) throw new AgentError('link_escape', `not committing: ${links.incomplete ? 'the project is too large to check for links' : links.escapes.slice(0, 5).map(e => `${e.path} -> ${e.target}`).join(', ')} leaves the project`);
    await git(['add', '-A'], cwd);
    const status = (await git(['status', '--porcelain'], cwd)).stdout.trim();
    if (!status) return { committed: false, files: [] };
    await git(['commit', '-q', '--no-verify', '-m', message], cwd);
    const sha = (await git(['rev-parse', 'HEAD'], cwd)).stdout.trim();
    const files = (await git(['show', '--name-only', '--format=', 'HEAD'], cwd)).stdout.split(/\r?\n/).filter(Boolean);
    return { committed: true, sha, files };
  }
  function milestoneGoal(request, plan, milestone, extra = '', pkgType = null, starterLine = '') {
    const p = request.project;
    const scaffold = milestone.kind === 'scaffold' ? `\n${SCAFFOLD_HINT}\n` : '';
    const tests = usesNodeTest(request, plan) && writesTests(milestone) ? `\n\n${NODE_TEST_REMINDER}` : '';
    const required = gateApplies(request, plan, milestone) ? `\n\n${requiredTestsNote(specRequirements(request.spec))}` : '';
    return `You are building one milestone of an app in the workspace folder "${p}/". Every path you use starts with "${p}/".

SPEC (the user's request):
${request.spec}

WHOLE PLAN:
${plan.milestones.map(m => `${m.index + 1}. [${m.kind}] ${m.title}`).join('\n')}

THIS MILESTONE (${milestone.index + 1} of ${plan.milestones.length}, ${milestone.kind}): ${milestone.title}
${milestone.goal}
${extra}
${moduleNote(pkgType)}
${starterLine}
${WRITE_PROTOCOL}
${scaffold}Files for this milestone (approved, no per-file approval needed): ${milestone.paths.map(x => `${p}/${x}`).join(', ')}. Use these exact file names.
Write every file the milestone lists. Write complete, working code with no placeholders; keep each file under about 150 lines. ${request.installDependencies ? 'Packages may be listed in package.json.' : 'Use only Node built-in modules; no package can be installed.'} package.json must keep "type":"module" and a "test" script "node --test". Do not run code; tests are run by the builder after the last milestone. When this milestone is done, reply with a short summary of the files you wrote.${tests}${required}`;
  }
  // R8 P3: the own-test gate judges the plan's (last) tests milestone, when tests run with node:test and the spec lists tests
  function gateApplies(request, plan, milestone) {
    return ownTestGate && request.runTests !== false && milestone.kind !== 'fix' && milestone.index === gatedTestsIndex(plan) && usesNodeTest(request, plan) && specRequirements(request.spec).length > 0;
  }
  // goal: a ready goal text (retries, fix rounds and "create X" steps build a small one); step: a requestId suffix; fresh:
  // a conversation of its own, so no earlier milestone's turns are carried in (r5: retries overflowed the context).
  async function runMilestone(id, request, plan, milestone, extra, attempt = 1, pkgType = null, { goal = null, step = '', fresh = false, starterLine = '', budget = null } = {}) {
    // The whole build was approved at once, so a milestone's run is covered for every approved path of the build (r4 app
    // audit: a milestone writing another milestone's file stopped and asked). The check still reports such files.
    const own = withParentFolders(request.project, milestone.entries);
    let entries = own;
    try { const all = withParentFolders(request.project, normalizePlanEntries(plan.milestones.flatMap(m => m.entries))); if (all.length <= 64) entries = all; } catch { entries = own; }
    const aTag = request._attempt > 1 ? `:a${request._attempt}` : '';
    const requestId = `app:${id}${aTag}:m${milestone.index + 1}${milestone.kind === 'fix' ? `:fix${milestone.round}` : ''}${attempt > 1 ? `:retry${attempt - 1}` : ''}${step ? `:${step}` : ''}`;
    const run = await agent.startWithPlan({ requestId, conversationId: fresh ? requestId : `app:${id}${aTag}${attempt > 1 ? `:retry${attempt - 1}` : ''}`,
      goal: goal ?? milestoneGoal(request, plan, milestone, extra, pkgType, starterLine), model: buildModel(request),
      ...(request.provider ? { provider: request.provider } : {}), budgetProfile: 'app', ...(budget ? { budget } : {}) },
    { summary: `App build ${id}, milestone ${milestone.index + 1}: ${milestone.title}`, entries, approvedBy: `app-build:${id}` });
    return waitForRun(id, run.id);
  }
  async function execute(id) {
    const request = JSON.parse(read(id).request_json), plan = JSON.parse(read(id).plan_json);
    try { return request.attempts > 1 && request.runTests !== false ? await executeAttempts(id, request, plan) : await executeBuild(id, request, plan); }
    finally { if (request.model) { try { modelPool?.releaseModelSwap?.(request.model); } catch { /* advisory */ } } }
  }
  /**
   * R10 P5: best of N. The whole build runs up to request.attempts times, one after another (home has one model slot), each in
   * its own sibling folder from the same plan and spec. The first attempt whose own tests pass is kept; otherwise the one with
   * the most own tests passing, then the fewest problems. Only what the build itself measured is used (never hidden tests).
   */
  async function executeAttempts(id, request, plan) {
    const summaries = [], kept = [];
    for (let n = 1; n <= request.attempts; n++) {
      if (running.get(id)?.cancelled || closing) break;
      const project = attemptProject(request.project, n);
      const attemptRequest = { ...request, project, _attempt: n };
      const attemptPlan = n === 1 ? plan : rerootPlan(plan, request.project, project);
      const outcome = { status: null, error: null };
      const startedAt = Date.now();
      let finalResult = null;
      const sink = (res, changes) => {
        finalResult = res;
        if (changes.status && BUILD_DONE.has(changes.status)) outcome.status = changes.status;
        if (changes.error !== undefined) outcome.error = changes.error;
        const live = { attempt: n, project, status: 'running' };
        return update(id, { ...(changes.status && !BUILD_DONE.has(changes.status) ? { status: changes.status } : {}), result: { ...res, attempts: [...summaries, live], currentAttempt: n } });
      };
      try { await executeBuild(id, attemptRequest, attemptPlan, sink); }
      catch (error) { outcome.status = 'failed'; outcome.error = `${error.code ?? 'build_failed'}: ${String(error.message).slice(0, 300)}`; }
      const res = finalResult ?? { milestones: [] };
      const summary = summarizeAttempt({ attempt: n, project, result: res, status: outcome.status ?? 'failed', error: outcome.error, seconds: Math.round((Date.now() - startedAt) / 1000) });
      summaries.push(summary); kept.push({ summary, outcome, result: res });
      if (outcome.status === 'cancelled') break;
      if (attemptPasses(summary) || res.reason === 'link_escape') break;
    }
    if (!kept.length) return update(id, { status: 'cancelled' });
    const chosenN = chooseAttempt(summaries);
    const chosen = kept.find(k => k.summary.attempt === chosenN);
    const cancelledNow = chosen.outcome.status === 'cancelled' || running.get(id)?.cancelled || closing;
    return update(id, { status: cancelledNow ? 'cancelled' : (chosen.outcome.status ?? 'failed'), error: chosen.outcome.error ?? null,
      result: { ...chosen.result, attempts: summaries, chosenAttempt: chosenN, chosenProject: chosen.summary.project, attemptsRequested: request.attempts } });
  }
  async function executeBuild(id, request, plan, sink = null) {
    const cancelled = () => running.get(id)?.cancelled || closing;
    if (cancelled()) return update(id, { status: 'cancelled', result: { milestones: [], startedAt: Date.now() } });
    await policy.mkdir(request.project);
    if (cancelled()) return update(id, { status: 'cancelled', result: { milestones: [], startedAt: Date.now() } });
    const cwd = (await policy.resolve(request.project, { directory: true })).path;
    const result = { milestones: [], startedAt: Date.now() };
    const save = changes => (sink ? sink(result, changes) : update(id, { ...changes, result }));
    if (cancelled()) return save({ status: 'cancelled' });
    let repo = true;
    try { await fs.lstat(path.join(cwd, '.git')); } catch { repo = false; }
    if (!repo) { await git(['init', '-q'], cwd); result.git = { initialized: true }; }
    if (cancelled()) return save({ status: 'cancelled' });
    // Seed ESM package.json + src/test folders before the model runs (r4: CommonJS/missing package.json cancelled tests).
    try {
      result.scaffold = await seedProjectScaffold({ cwd, project: request.project, policy, git });
    } catch (error) {
      return save({ status: 'failed', error: `${error.code ?? 'scaffold_failed'}: ${String(error.message).slice(0, 500)}` });
    }
    if (cancelled()) return save({ status: 'cancelled' });
    const approvedPaths = [...new Set(plan.milestones.flatMap(m => m.paths))];
    const usage = result.usage = { inputTokens: 0, outputTokens: 0, runs: 0 };
    function addUsage(u) { usage.runs++; usage.inputTokens += Number(u?.inputTokens) || 0; usage.outputTokens += Number(u?.outputTokens) || 0; }
    // r6: the builder writes a starter project before the model's first milestone (only files that do not exist yet), so a
    // small model edits a working "type":"module" project instead of creating one (r5: require() in ESM on 2 of 3 builds)
    let starterLine = '';
    if (starter) {
      try {
        const written = await writeStarterProject(cwd, request, { name: plan.name });
        result.starter = written;
        starterLine = starterNote(written);
        if (written.written.length) result.starter.commit = await commit(cwd, `Starter project (written by the app builder): ${written.written.join(', ')}`).catch(error => ({ committed: false, error: String(error.stderr || error.message).slice(0, 300) }));
        save({});
      } catch (error) { result.starter = { error: String(error.message).slice(0, 300) }; }
      const fold = foldStarterScaffold(plan, result.starter, result.scaffold);
      if (fold.folded) {
        result.scaffoldFolded = { from: plan.milestones.length, to: fold.plan.milestones.length, into: fold.plan.milestones[0].title };
        plan = fold.plan;
        save({});
      }
    }
    const moduleLineFor = async () => moduleNote(await packageType(cwd));
    const readFiles = async files => {
      const out = [];
      for (const rel of files) { try { out.push({ path: rel, content: await fs.readFile(path.join(cwd, ...rel.split('/')), 'utf8') }); } catch { /* gone */ } }
      return out;
    };
    // r7 P1: retry / fix-round / rewrite prompts never exceed this many characters (configured cap, bounded by the model's
    // context window when the pool reports it)
    let poolCtx = null;
    if (request.provider === 'pool' && typeof modelPool?.promptContext === 'function') {
      try { poolCtx = (await modelPool.promptContext({ model: request.model ?? null }))?.ctx ?? null; } catch { poolCtx = null; }
    }
    const promptCap = fixPromptCap({ configured: fixPromptChars, ctx: poolCtx });
    // R10 P4: the run budget of each milestone follows the model's window (null: the profile's default when the pool reports none)
    const runBudget = milestoneBudget(poolCtx);
    result.prompts = { cap: promptCap, ...(poolCtx ? { modelContext: poolCtx } : {}), ...(runBudget ? { runBudget } : {}), sent: [] };
    if (plan.plannedBy?.fallback) result.planFallback = plan.plannedBy.fallback;
    const notePrompt = (kind, milestone, attempt, chars) => { result.prompts.sent.push({ kind, m: milestone.index + 1, attempt, chars }); };
    const approvedCovers = file => approvedPaths.some(p => (p.endsWith('/') ? fold(file).startsWith(fold(p)) : fold(file) === fold(p)));
    // the files a retry or fix round is about: those named in the problems / test output, else the milestone's own files
    async function failingFiles(milestone, texts) {
      const known = [...(await snapshotProject(cwd)).keys()].filter(f => !f.startsWith(`${TEST_TMP}/`));
      let files = filesMentioned(texts, request.project, known);
      if (!files.length) files = known.filter(f => milestone.paths.some(p => (p.endsWith('/') ? f.toLowerCase().startsWith(p.toLowerCase()) : f.toLowerCase() === p.toLowerCase())) && /\.(?:m?js|json)$/i.test(f));
      return readFiles(files.slice(0, 6));
    }
    /**
     * r7 P1: the builder's whole-file rewrite (no tools, one model reply per file, prompt within promptCap). Only approved
     * files inside the project, never through a link. Returns a run-like outcome for attemptMilestone.
     */
    async function rewriteFiles(milestone, attempt, { files, reasons = [], testOutput = '' }) {
      const step = { files: [] }, used = { inputTokens: 0, outputTokens: 0 };
      let status = 'completed', error = null, provider = request.provider ?? null, model = request.model ?? null;
      const rootReal = await fs.realpath(cwd);
      const signal = running.get(id)?.abort?.signal;
      for (const rel of files) {
        if (cancelled()) { status = 'cancelled'; break; }
        if (!approvedCovers(rel)) { step.files.push({ file: rel, written: false, reason: 'not an approved path of this build' }); continue; }
        const absolute = path.join(cwd, ...rel.split('/'));
        let content = '';
        try {
          const st = await fs.lstat(absolute);
          if (!st.isFile()) { step.files.push({ file: rel, written: false, reason: 'not a regular file' }); continue; }
          content = await fs.readFile(absolute, 'utf8');
        } catch { content = ''; }
        try { const parent = await fs.realpath(path.dirname(absolute)); if (!insideDir(rootReal, parent)) { step.files.push({ file: rel, written: false, reason: 'its folder leads outside the project' }); continue; } }
        catch { step.files.push({ file: rel, written: false, reason: 'its folder does not exist' }); continue; }
        const mine = reasons.filter(r => fold(String(r)).includes(fold(rel)));
        const prompt = rewritePrompt({ request, plan, milestone, file: rel, content, reasons: mine.length ? mine : reasons, testOutput, moduleLine: await moduleLineFor(), maxChars: promptCap, packagesAllowed: request.installDependencies });
        if (!prompt) { step.files.push({ file: rel, written: false, reason: 'too large to send whole within the prompt cap' }); continue; }
        notePrompt('rewrite', milestone, attempt, prompt.chars);
        let answer;
        try {
          answer = await agent.complete({
            provider: request.provider, model: request.model, messages: prompt.messages, maxOutputTokens: 4096,
            ...(signal ? { signal } : {}),
          });
        } catch (e) {
          if (cancelled() || e?.name === 'AbortError' || signal?.aborted) {
            status = 'cancelled';
            step.files.push({ file: rel, written: false, promptChars: prompt.chars, reason: 'cancelled' });
            break;
          }
          status = 'failed'; error = { code: e.code ?? 'rewrite_failed', message: String(e.message).slice(0, 300) };
          step.files.push({ file: rel, written: false, promptChars: prompt.chars, reason: error.code });
          break;
        }
        if (cancelled()) { status = 'cancelled'; step.files.push({ file: rel, written: false, promptChars: prompt.chars, reason: 'cancelled' }); break; }
        used.inputTokens += Number(answer.usage?.inputTokens) || 0; used.outputTokens += Number(answer.usage?.outputTokens) || 0;
        provider = answer.provider ?? provider; model = answer.model ?? model;
        const text = extractFileContent(answer.text);
        if (!text) { step.files.push({ file: rel, written: false, promptChars: prompt.chars, reason: 'empty reply' }); continue; }
        // Do not clobber a concurrent edit that landed while the model was rewriting.
        try {
          const current = await fs.readFile(absolute, 'utf8');
          if (current !== content) {
            step.files.push({ file: rel, written: false, promptChars: prompt.chars, reason: 'file changed since rewrite started' });
            continue;
          }
        } catch { /* missing: ok to write */ }
        if (cancelled()) { status = 'cancelled'; step.files.push({ file: rel, written: false, promptChars: prompt.chars, reason: 'cancelled' }); break; }
        await fs.writeFile(absolute, text);
        step.files.push({ file: rel, written: true, promptChars: prompt.chars, lines: lineCount(text) });
      }
      if (status === 'completed' && !step.files.some(f => f.written)) { status = 'failed'; error = { code: 'rewrite_empty', message: 'no file was rewritten' }; }
      return { run: { id: null, status, usage: used, provider, model, ...(error ? { error } : {}) }, step };
    }
    // One attempt of one milestone: run it (or the builder's whole-file rewrite), fix up the module system, create planned
    // files it skipped, check, put back files that do not parse (r7 P1), commit.
    async function attemptMilestone(milestone, extra, attempt, { requireDeclared = true, commitMessage, goal = null, fresh = false, rewrite = null, promptKind = null } = {}) {
      // the folders a declared file sits in are part of the approved plan: make them now, so a forgotten createParents
      // cannot fail the milestone (gauntlet r3 bench: three ENOENT writes in the first milestone)
      for (const entry of milestone.entries) {
        const parts = entry.path.split('/'), folder = entry.folder ? entry.path : parts.slice(0, -1).join('/');
        if (folder && folder !== request.project && folder.startsWith(`${request.project}/`)) { try { await policy.mkdir(folder); } catch { /* the run reports it */ } }
      }
      const before = await snapshotProject(cwd), beforeSources = await snapshotSources(cwd);
      result.current = { index: milestone.index, kind: milestone.kind, title: milestone.title, attempt, ...(rewrite ? { mode: 'rewrite' } : {}), startedAt: Date.now() };
      save({});
      let run, rewriteStep = null;
      const extraRuns = [];
      let createStep = null;
      if (rewrite) ({ run, step: rewriteStep } = await rewriteFiles(milestone, attempt, rewrite));
      else {
        if (goal) notePrompt(promptKind ?? (milestone.kind === 'fix' ? 'fix' : 'retry'), milestone, attempt, goal.length);
        run = await runMilestone(id, request, plan, milestone, extra, attempt, await packageType(cwd), { goal, fresh, starterLine, budget: runBudget });
        // r6 (d): a planned file the run never created gets an explicit "create X" step before the milestone is judged
        const declared = milestone.paths.filter(p => !p.endsWith('/'));
        const missingNow = async () => { const keys = new Set([...(await snapshotProject(cwd)).keys()].map(fold)); return declared.filter(f => !keys.has(fold(f))); };
        if (createMissing && requireDeclared && run.status === 'completed' && !cancelled()) {
          const missing = await missingNow();
          if (missing.length) {
            const existing = [...(await snapshotProject(cwd)).keys()].filter(f => !f.startsWith(`${TEST_TMP}/`));
            const step = await runMilestone(id, request, plan, milestone, '', attempt, null, { goal: createFilesGoal({ request, plan, milestone, missing, existing, moduleLine: await moduleLineFor() }), step: 'create', fresh: true, budget: runBudget });
            extraRuns.push(step);
            createStep = { files: missing, runId: step.id, runStatus: step.status };
            const still = await missingNow();
            createStep.created = missing.filter(f => !still.includes(f));
          }
        }
        // Live bench: starter already wrote declared files; a scaffold/feature run that only listed/read them left the
        // stub unchanged. Force a whole-file rewrite of the small declared JS so the model must implement the SPEC.
        // Skip when the run already attempted a write-type tool on a covered path (including a failed find/replace):
        // those go through the normal retry → rewrite path (r7 P1); forcing here would rewrite before the retry and
        // leave attempt 2 with nothing to change.
        if (createMissing && requireDeclared && run.status === 'completed' && !cancelled()
          && (milestone.kind === 'scaffold' || milestone.kind === 'feature')) {
          const mid = await snapshotProject(cwd);
          const coversPath = p => file => (p.endsWith('/') ? fold(file).startsWith(fold(p)) : fold(file) === fold(p));
          const coversAny = file => milestone.paths.some(p => coversPath(p)(file));
          const touched = [...mid.keys()].some(file => before.get(file) !== mid.get(file) && coversAny(file));
          // Content writes only — a delete-only run must still force rewrite (deletion ≠ edit for the gate).
          const CONTENT_WRITE = new Set(['workspace.write', 'workspace.replace', 'workspace.edit', 'workspace.rename']);
          let attemptedWrite = false;
          if (run.id) {
            try {
              for (const event of agent.events?.(run.id) ?? []) {
                if (event?.type !== 'tool_result' || !CONTENT_WRITE.has(event.data?.name)) continue;
                const raw = event.data.path ?? event.data.arguments?.path ?? event.data.arguments?.from;
                if (typeof raw !== 'string') continue;
                const relative = raw.replace(/\\/g, '/').replace(/^\.\//, '');
                const rel = relative.startsWith(`${request.project}/`) ? relative.slice(request.project.length + 1) : relative;
                if (coversAny(rel)) { attemptedWrite = true; break; }
              }
            } catch { /* advisory */ }
          }
          if (!touched && !attemptedWrite) {
            const hintKind = result.starter?.kind ?? starterKind(request);
            // Fullstack live bench: when the SPEC matches a known domain and the model left the starter unchanged,
            // write the feature overlay deterministically (tiny models never add /api/tasks or /api/invoices).
            let overlayApplied = null;
            if (hintKind === 'fullstack' && matchFullstackOverlay(request.spec)) {
              const coversMs = file => milestone.paths.some(p => (p.endsWith('/') ? fold(file).startsWith(fold(p)) : fold(file) === fold(p)));
              const overlayFiles = fullstackOverlayFiles(matchFullstackOverlay(request.spec)) || {};
              const touchesMilestone = Object.keys(overlayFiles).some(coversMs);
              if (touchesMilestone) {
                try {
                  // Write every overlay file the build approved (scaffold may list only src/app.js; db.js still lands).
                  overlayApplied = await applyFullstackOverlay(cwd, request.spec, { covers: approvedCovers });
                } catch (e) {
                  overlayApplied = null;
                  (result.repairErrors ??= []).push(`fullstack overlay: ${String(e.message).slice(0, 200)}`);
                }
              }
              if (overlayApplied?.written?.length) {
                rewriteStep = {
                  mode: 'fullstack-overlay',
                  id: overlayApplied.id,
                  files: overlayApplied.written.map(file => ({ file, written: true, reason: 'builder fullstack overlay' })),
                };
                (result.repairs ??= []).push({ kind: 'fullstack_overlay', id: overlayApplied.id, files: overlayApplied.written, milestone: milestone.index });
              }
            }
            if (!overlayApplied?.written?.length) {
              const targets = await emptyMilestoneTargets(cwd, request, milestone, { maxFiles: 2 });
              if (targets.length) {
                const forced = await rewriteFiles(milestone, attempt, {
                  files: targets,
                  reasons: [
                    'no file declared for this milestone was created or changed — the starter already wrote these paths; rewrite them to implement the SPEC (this is the builder forcing a whole-file rewrite)',
                    ...routeImplementHints(request.spec, { kind: hintKind }),
                  ],
                });
                rewriteStep = forced.step;
                if (forced.run.status === 'completed' && forced.step.files.some(f => f.written)) {
                  run = { ...run, usage: {
                    inputTokens: (Number(run.usage?.inputTokens) || 0) + (Number(forced.run.usage?.inputTokens) || 0),
                    outputTokens: (Number(run.usage?.outputTokens) || 0) + (Number(forced.run.usage?.outputTokens) || 0),
                  }, provider: forced.run.provider ?? run.provider, model: forced.run.model ?? run.model };
                } else if (forced.run.status !== 'completed') {
                  run = { ...run, status: forced.run.status, ...(forced.run.error ? { error: forced.run.error } : {}) };
                }
              }
            }
          }
        }
      }
      delete result.current;
      // r6 (b): simple CommonJS in an ES-module project is rewritten by the builder, and reported
      const type = await packageType(cwd);
      const touched = [...(await snapshotProject(cwd)).entries()].filter(([file, hash]) => before.get(file) !== hash).map(([file]) => file);
      let esmFixups = [];
      try { esmFixups = await fixProjectEsm(cwd, touched, { isEsm: file => /\.mjs$/i.test(file) || (type === 'module' && /\.js$/i.test(file)) }); }
      catch (error) { esmFixups = [{ file: '(fix-up failed)', changes: [String(error.message).slice(0, 200)] }]; }
      // R8 P3: a full-stack starter module that lost one of its exports is put back (its importers would all break)
      let starterGuard = [];
      try { starterGuard = await guardStarterExports(cwd, { kind: result.starter?.kind }); } catch { starterGuard = []; }
      const after = await snapshotProject(cwd);
      let events = [];
      for (const r of [run, ...extraRuns]) { if (!r.id) continue; try { events = events.concat(agent.events?.(r.id) ?? []); } catch { /* advisory */ } }
      const later = plan.milestones.filter(m => m.index > milestone.index).flatMap(m => m.paths);
      const verification = await verifyMilestone({ cwd, project: request.project, milestone, before, after, events, checkSyntax, requireDeclared, approvedPaths, pendingPaths: milestone.kind === 'fix' ? [] : later });
      for (const g of starterGuard) (verification.warnings ??= []).push(`${g.file} was put back to the full-stack starter's version: the attempt removed its exports ${g.lost.join(', ')} (add to the starter modules, never replace them)`);
      if (run.status !== 'completed') verification.problems.unshift(`the agent run ${run.status}${run.error?.code ? ` (${run.error.code}: ${String(run.error.message ?? '').slice(0, 200)})` : ''}`);
      // r7 P1: a changed file that does not parse is put back before anything is committed; the error goes to the next attempt
      let restored = [];
      // R10: a file whose line breaks were written as literal "\n" is repaired (kept only if it then parses), not reverted
      if (verification.parseFailures?.length) {
        let unescaped = [];
        try { unescaped = await repairEscapedNewlines(cwd, verification.parseFailures.map(f => f.file), { checkSyntax }); } catch { unescaped = []; }
        if (unescaped.length) {
          verification.parseFailures = verification.parseFailures.filter(f => !unescaped.includes(f.file));
          verification.problems = verification.problems.filter(p => !unescaped.some(f => p.startsWith(`${f} does not parse:`)));
          verification.ok = verification.problems.length === 0;
          for (const file of unescaped) (verification.warnings ??= []).push(`${file} had its line breaks written as literal "\\n"; the builder turned them into real line breaks and it now parses`);
          (result.repairs ??= []).push(...unescaped.map(file => ({ kind: 'escaped_newlines', file, milestone: milestone.index })));
        }
      }
      if (verification.parseFailures?.length) {
        restored = (await restoreSources(cwd, verification.parseFailures.map(f => f.file), beforeSources))
          .map(r => ({ ...r, error: verification.parseFailures.find(f => f.file === r.file)?.error ?? null }));
        for (const r of restored) verification.problems.push(`${r.file} ${r.action === 'restored' ? 'was put back to its content from before this attempt' : r.action === 'removed' ? 'was removed again (this attempt created it)' : `could not be put back (${r.action})`} because the attempt left it unparseable: ${String(r.error ?? '').slice(0, 300)}`);
      }
      const replaceFailures = failedReplaces(events, request.project);
      // R8 P3: own-test strength gate (r8 bench: ONE model test accepted where the ledger spec asked for five): the tests
      // milestone fails unless every "Tests:" bullet of the spec has a test case of its own and every test case calls the
      // app and asserts something real; the missing bullets go to the next attempt as problems.
      let testGate = null;
      if (run.status === 'completed' && !cancelled() && gateApplies(request, plan, milestone)) {
        try {
          const gate = await checkOwnTests(cwd, request.spec);
          testGate = { required: gate.required, tests: gate.tests ?? 0, counted: gate.counted ?? 0, covered: gate.covered?.length ?? 0, missing: gate.missing ?? [], weak: (gate.weak ?? []).slice(0, 10), files: gate.files ?? [], ok: gate.ok };
          verification.problems.push(...ownTestProblems(gate));
        } catch (error) { testGate = { error: String(error.message).slice(0, 200) }; }
        result.ownTestGate = testGate;
      }
      const wasCancelled = run.status === 'cancelled' || cancelled();
      const ok = !wasCancelled && run.status === 'completed' && verification.problems.length === 0;
      const record = { index: milestone.index, title: milestone.title, kind: milestone.kind, attempt, runId: run.id, status: ok ? 'completed' : wasCancelled ? 'cancelled' : 'failed', runStatus: run.status,
        ...(run.error ? { error: run.error } : {}), verification: { ok, problems: verification.problems.slice(0, 12), warnings: verification.warnings ?? [], changed: verification.changed.slice(0, 40), unchanged: verification.unchanged, changedOutsidePlan: verification.changedOutsidePlan.slice(0, 20), ...(verification.parseSkipped?.length ? { parseSkipped: verification.parseSkipped.slice(0, 10) } : {}) },
        ...(restored.length ? { restored } : {}), ...(replaceFailures.length ? { replaceFailures } : {}), ...(rewriteStep ? { mode: 'rewrite', rewrite: rewriteStep } : {}), ...(testGate ? { ownTestGate: testGate } : {}),
        ...(esmFixups.length ? { esmFixups } : {}), ...(createStep ? { createStep } : {}), ...(goal ? { compactContext: { goalChars: goal.length, fresh, cap: promptCap } } : {}),
        usage: run.usage, provider: run.provider, model: run.model };
      // Never commit a cancelled rewrite (partial model output must not land in the project history).
      if (wasCancelled) {
        record.commit = { committed: false, reason: 'cancelled' };
      } else {
        try { record.commit = await commit(cwd, commitMessage ?? `Milestone ${milestone.index + 1}: ${milestone.title}${attempt > 1 ? ` (retry ${attempt - 1})` : ''}${ok ? '' : ' (check failed)'}`); }
        catch (error) { record.commit = { committed: false, error: String(error.stderr || error.message).slice(0, 500) }; }
      }
      result.milestones.push(record);
      addUsage(run.usage);
      for (const r of extraRuns) addUsage(r.usage);
      save({});
      return record;
    }
    // r6 (c): a retry gets a fresh conversation and a small goal: the plan item, the problems, and only the failing files.
    // r7 P1: when the attempt left a small file unparseable (now put back) or a workspace.replace on it failed, the retry
    // is the builder's whole-file rewrite of that file instead of another find/replace; the goal is capped at promptCap.
    async function retry(milestone, record, attempt, { testOutput = '', requireDeclared = true, commitMessage } = {}) {
      // R10 P4: a missing export the check found heads the goal (and the problem list)
      const isImport = x => /\bimports \{[^}]*\} from\b|does not export|has no "export default"/.test(String(x));
      const problems = [...record.verification.problems.filter(isImport), ...record.verification.problems.filter(x => !isImport(x))];
      const firstProblems = [...new Set([...problems.filter(isImport), ...(milestone.kind === 'fix' ? currentFirst : [])])];
      const emptyChange = problems.some(p => /no file declared for this milestone was created or changed/.test(String(p)));
      let targets = [...new Set([...(record.restored ?? []).filter(r => r.action === 'restored' || r.action === 'removed').map(r => r.file), ...(record.replaceFailures ?? [])])]
        .filter(f => /\.(?:[cm]?js|json)$/i.test(f) && approvedCovers(f));
      // Empty scaffold/feature: rewrite the starter files whole (same path as a failed find/replace on a small file).
      if (!targets.length && emptyChange && (milestone.kind === 'scaffold' || milestone.kind === 'feature')) {
        targets = (await emptyMilestoneTargets(cwd, request, milestone, { maxFiles: 2 })).filter(approvedCovers);
      }
      if (targets.length && targets.length <= 2) {
        let allSmall = true;
        for (const rel of targets) { let text = ''; try { text = await fs.readFile(path.join(cwd, ...rel.split('/')), 'utf8'); } catch { /* removed: rewritten from nothing */ } if (lineCount(text) > SMALL_FILE_LINES) allSmall = false; }
        if (allSmall) {
          return attemptMilestone(milestone, '', attempt, { requireDeclared, commitMessage, rewrite: { files: targets, reasons: problems, testOutput } });
        }
      }
      const files = await failingFiles(milestone, [...problems, testOutput ? firstFailure(testOutput, 1400) : '']);
      const reminder = milestone.kind === 'fix' && usesNodeTest(request, plan) ? NODE_TEST_REMINDER : '';
      // R8 P3: the bullets the own-test gate found without a test, listed whole (the problems list may be clipped)
      const missing = record.ownTestGate?.missing ?? [];
      const gateNote = missing.length ? `REQUIRED TESTS STILL MISSING (add one test() per line, named after it, calling the app over HTTP and asserting the reply; keep the tests that already pass):\n${missing.map(m => `${m.n}. ${m.text}`).join('\n')}` : '';
      const goal = retryGoal({ request, plan, milestone, problems, testOutput, files, moduleLine: await moduleLineFor(), notes: [gateNote, reminder].filter(Boolean).join('\n\n'), maxChars: promptCap, avoidReplace: record.replaceFailures ?? [], firstProblems });
      return attemptMilestone(milestone, '', attempt, { requireDeclared, commitMessage, goal, fresh: true });
    }
    let currentFirst = [];     // R10 P4: problems the builder found itself, put first in the next fix goal
    const failedMilestones = [];
    for (const milestone of plan.milestones) {
      if (cancelled()) return save({ status: 'cancelled' });
      let record = await attemptMilestone(milestone, '', 1);
      if (record.status === 'failed' && !cancelled()) record = await retry(milestone, record, 2);
      if (record.status === 'cancelled' || cancelled()) return save({ status: 'cancelled', error: `Milestone ${milestone.index + 1} was cancelled` });
      if (record.status !== 'completed') failedMilestones.push(milestone.index + 1);
    }
    const milestoneError = failedMilestones.length ? `Milestone${failedMilestones.length > 1 ? 's' : ''} ${failedMilestones.join(', ')} failed the check after a retry` : null;
    if (milestoneError) save({ error: milestoneError });
    let hasTests = false;
    try { hasTests = typeof JSON.parse(await fs.readFile(path.join(cwd, 'package.json'), 'utf8'))?.scripts?.test === 'string'; } catch { hasTests = false; }
    // r7 H-1/M-1: a link leaving the project (planted, or made by npm for a file:/link: dependency) would let the
    // sandboxed tests read and write outside it; a project .npmrc or a non-registry dependency steers the unsandboxed install.
    const linkStop = async when => {
      const scan = await findLinkEscapes(cwd);
      if (!scan.escapes.length && !scan.incomplete) return null;
      result.reason = 'link_escape'; result.linkEscape = scan.escapes.slice(0, 20);
      return save({ status: 'failed', error: `link_escape: ${scan.incomplete ? 'the project is too large to check for links' : result.linkEscape.map(e => `${e.path} -> ${e.target}`).join(', ')} (${when}); nothing was run. Remove the link from ${request.project}/.` });
    };
    if (request.installDependencies && hasTests) {
      const pre = await installPreflight(cwd);
      if (!pre.ok) {
        result.install = { ok: false, refused: true, reason: pre.reason, problems: pre.problems };
        result.reason = pre.reason;
        return save({ status: 'failed', error: `${pre.reason}: ${pre.problems.slice(0, 5).join('; ').slice(0, 450)}` });
      }
      const installed = await npm('install', cwd);
      result.install = { ok: installed.ok, exitCode: installed.exitCode, ...(installed.reason ? { reason: installed.reason } : {}), output: tail(`${installed.stdout}\n${installed.stderr}`, 2000) };
      save({});
      const stopped = await linkStop('after npm install');
      if (stopped) return stopped;
    }
    // r7 P1: the build never ends "completed…" while a project file does not parse (the per-attempt restores keep that
    // from happening; this is the last check)
    const finish = async status => {
      if (/^completed/.test(status)) {
        const parsed = await projectParseFailures(cwd, { checkSyntax });
        result.finalParse = { ok: !parsed.failures.length, failures: parsed.failures.slice(0, 10), ...(parsed.skipped.length ? { skipped: parsed.skipped.slice(0, 10) } : {}) };
        if (parsed.failures.length) return save({ status: 'failed', error: `parse_failure: ${parsed.failures.map(x => x.file).slice(0, 10).join(', ')} does not parse at the end of the build` });
      }
      return save({ status });
    };
    if (!request.runTests) return finish(failedMilestones.length ? 'failed' : 'completed');
    if (!hasTests) { result.tests = { ran: false, reason: 'package.json has no test script' }; return finish(failedMilestones.length ? 'failed' : 'completed_tests_failing'); }
    const allEntries = normalizePlanEntries(plan.milestones.flatMap(m => m.entries));
    const fixRounds = request.fixRounds ?? 1;
    result.testRuns = [];
    for (let round = 0; round <= fixRounds; round++) {
      const linkedBefore = await linkStop(`before test round ${round}`);
      if (linkedBefore) return linkedBefore;
      // R10 P4: a name some module imports and its module does not export would make the app throw on load (r9 bench,
      // url-shortener: two fix rounds never repaired it). The builder adds an export for it (a stub that throws "not
      // implemented: <name>", or an `export` of a helper that exists) before the tests run, so the failing test points at
      // the real gap; the problem is kept to head the fix goal and each repair goes in the build report.
      currentFirst = [];
      try {
        if (await packageType(cwd) === 'module') {
          const sources = [...(await snapshotProject(cwd)).keys()].filter(f => /\.m?js$/i.test(f) && !f.startsWith(`${TEST_TMP}/`));
          const repaired = await repairMissingExports(cwd, sources);
          if (repaired.repairs.length) {
            (result.repairs ??= []).push(...repaired.repairs.map(r => ({ round, ...r })));
            currentFirst.push(...repaired.problems.map(x => String(x)));
            for (const r of repaired.repairs.filter(x => x.kind === 'export_stub')) currentFirst.push(`the builder added an export stub for ${r.name} to ${r.file} so ${r.importedBy} can load; it throws "not implemented: ${r.name}": write the real ${r.name} there`);
            await commit(cwd, `Export what other modules import (builder repair, round ${round}): ${repaired.repairs.map(r => r.name).slice(0, 8).join(', ')}`).catch(() => null);
            save({});
          }
        }
      } catch (error) { (result.repairErrors ??= []).push(String(error.message).slice(0, 200)); }
      const gitBefore = await gitControlSnapshot(cwd);
      const tested = await npm('test', cwd);
      const linkedAfter = await linkStop(`after test round ${round}`);
      if (linkedAfter) return linkedAfter;
      // r6 review I-2: the model-written tests may have written .git/config, hooks or .gitattributes; the next step would
      // be an unsandboxed `git add`/`commit` here. Stop instead, and say what changed.
      const gitTampered = gitControlChanges(gitBefore, await gitControlSnapshot(cwd));
      if (gitTampered.length) {
        result.tests = { ran: true, host: true, sandboxed: Boolean(tested.sandbox), round, ok: false, gitTampered, output: tail(`${tested.stdout}\n${tested.stderr}`) };
        result.testRuns.push({ round, ok: false, gitTampered });
        return save({ status: 'failed', error: `The project's tests changed what git would run (${gitTampered.join(', ')}); nothing more is committed in ${request.project}/. Inspect and remove those changes by hand.` });
      }
      // Fix rounds see only these, the model's own tests. Hidden acceptance tests (scripts/app-bench.mjs) run after the build.
      // r7 P1: a run that exits 0 with no passing test is not a pass (no "completed" with 0 passing)
      const counts = nodeTestCounts(`${tested.stdout}\n${tested.stderr}`);
      const nonePassed = tested.ok && !((counts.pass ?? 0) > 0);
      // R10 P4: never "completed" with fewer own tests than the spec has numbered requirements (the per-bullet gate above
      // judges what is tested when the spec has a "Tests:" item; this only counts)
      let countGate = null;
      if (tested.ok && !nonePassed) {
        try { countGate = ownTestCountGate(request.spec, await countOwnTests(cwd), counts.tests); } catch { countGate = null; }
        if (countGate) result.ownTestCount = { required: countGate.required, tests: countGate.tests, ok: countGate.ok, round };
      }
      const tooFew = Boolean(countGate && !countGate.ok);
      const passed = tested.ok && !nonePassed && !tooFew;
      const reason = nonePassed ? 'no_tests_passed' : tooFew ? 'too_few_tests' : null;
      result.tests = { ran: true, host: true, sandboxed: Boolean(tested.sandbox), ...(tested.sandbox ? { sandbox: tested.sandbox } : {}), round, ok: passed, exitCode: tested.exitCode, counts, ...(reason ? { reason } : {}), ...(tested.timedOut ? { timedOut: true } : {}), output: tail(`${tested.stdout}\n${tested.stderr}`) };
      result.testRuns.push({ round, ok: passed, exitCode: tested.exitCode, pass: counts.pass, fail: counts.fail, ...(reason ? { reason } : {}), ...(tested.timedOut ? { timedOut: true } : {}) });
      save({});
      if (passed) return finish(failedMilestones.length ? 'completed_with_failures' : 'completed');
      if (round === fixRounds || cancelled()) break;
      // The fix round: a fresh, small context with the failing output and the files it names (with the node:test reminder
      // when that is the runner).
      const fix = { index: plan.milestones.length + round, kind: 'fix', round: round + 1, title: 'Make npm test pass', goal: 'npm test failed. Read the failing tests and the code they test, find the cause, and fix the code (or a wrong test). Keep the spec\'s behaviour.',
        paths: [...new Set(plan.milestones.flatMap(m => m.paths))], entries: allEntries };
      // the whole output (not its tail: the first failure can be far from the end); retryGoal / rewritePrompt trim it to
      // the first failure and the top of its stack
      const fullOutput = tail(`${tested.stdout}\n${tested.stderr}`, 400_000);
      const output = nonePassed ? `${tail(fullOutput, 3000)}\nnpm test exited 0 but no test passed (${counts.tests ?? 0} tests): the project needs at least one real test in test/*.test.js that passes.`
        : tooFew ? `${tail(fullOutput, 3000)}\nnpm test passed, but the project has ${countGate.tests} own test${countGate.tests === 1 ? '' : 's'} and the spec has ${countGate.required} numbered requirements: add test() cases to test/app.test.js (calling the app over HTTP and asserting the reply) until every requirement has at least one; keep the tests that already pass.` : fullOutput;
      // R10 P4: what the builder already knows is wrong goes first: a missing export it repaired, the app throwing
      const thrown = tooFew ? null : appThrowing(fullOutput);
      if (thrown && !currentFirst.some(x => x.includes(thrown.split('\n')[0].slice(0, 80)))) currentFirst.push(`the app throws when the tests run: ${thrown}`);
      // Live bench: a failing starter route test (GET /health → 404 or fullstack domain probes) means the stub is still
      // in place — prefer a deterministic fullstack overlay, else force a whole-file rewrite with concrete route hints.
      const failHead = firstFailure(output, 800);
      const routeFail = /\/health|is implemented \(starter expects/i.test(failHead) || isDomainRouteFailure(failHead);
      const hintKind = result.starter?.kind ?? starterKind(request);
      const routeHints = routeImplementHints(request.spec, { kind: hintKind });
      if (routeFail && routeHints.length) {
        for (const hint of routeHints) if (!currentFirst.includes(hint)) currentFirst.push(hint);
      }
      result.firstProblems = currentFirst.slice(0, 6);
      const files = await failingFiles(fix, [firstFailure(output, 1400)]);
      const reminder = usesNodeTest(request, plan) ? NODE_TEST_REMINDER : '';
      const entry = appEntry(request.spec);
      let record;
      if (routeFail && hintKind === 'fullstack' && matchFullstackOverlay(request.spec)) {
        try {
          const applied = await applyFullstackOverlay(cwd, request.spec, { covers: approvedCovers });
          if (applied?.written?.length) {
            (result.repairs ??= []).push({ kind: 'fullstack_overlay', id: applied.id, files: applied.written, milestone: 'fix' });
            await commit(cwd, `Apply fullstack overlay ${applied.id} (fix round ${round + 1})`).catch(() => null);
            record = { status: 'completed', index: fix.index, kind: 'fix', attempt: 1, verification: { ok: true, problems: [], changed: applied.written }, mode: 'fullstack-overlay' };
            result.milestones.push(record);
            save({});
          }
        } catch (e) {
          (result.repairErrors ??= []).push(`fullstack overlay fix: ${String(e.message).slice(0, 200)}`);
        }
      }
      if (!record && routeFail && routeHints.length) {
        let entryText = '';
        try { entryText = await fs.readFile(path.join(cwd, ...entry.split('/')), 'utf8'); } catch { entryText = ''; }
        if (entryText && lineCount(entryText) <= SMALL_FILE_LINES && approvedCovers(entry)) {
          record = await attemptMilestone(fix, '', 1, {
            requireDeclared: false,
            commitMessage: `Fix failing tests (round ${round + 1}, route rewrite)`,
            rewrite: { files: [entry], reasons: [...routeHints, firstFailure(output, 400)], testOutput: output },
          });
        }
      }
      if (!record) {
        // r7 P1: capped at promptCap: the first failure, the files it names, the plan item; the reminder counts against the cap
        const goal = retryGoal({ request, plan, milestone: fix, testOutput: output, files, moduleLine: await moduleLineFor(), notes: reminder, maxChars: promptCap, firstProblems: currentFirst });
        record = await attemptMilestone(fix, '', 1, { requireDeclared: false, commitMessage: `Fix failing tests (round ${round + 1})`, goal, fresh: true });
      }
      // a fix that leaves a file unparseable or a failed write behind gets the same one retry as any milestone
      if (record.status === 'failed' && !cancelled()) record = await retry(fix, record, 2, { testOutput: output, requireDeclared: false, commitMessage: `Fix failing tests (round ${round + 1}, retry)` });
      if (record.status === 'cancelled' || cancelled()) return save({ status: 'cancelled' });
    }
    return finish(failedMilestones.length ? 'failed' : 'completed_tests_failing');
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
      runTests: { type: 'boolean' }, installDependencies: { type: 'boolean' },
      template: { type: 'string', enum: ['fullstack'], description: 'Opt-in starter: fullstack = React page + node:sqlite + session/role auth + Stripe test-mode webhook stub + CI + Dockerfile' } } },
    execute: async ({ args, signal }) => {
      const builder = getBuilder();
      if (!builder) throw new AgentError('app_builder_unavailable', 'The app builder is not running');
      const build = await builder.create(args, { signal });
      return { buildId: build.id, status: build.status, approval: build.approval, milestones: build.plan?.milestones.map(m => ({ title: m.title, kind: m.kind, paths: m.paths })) };
    },
  }];
}
