// Shell-free process execution for tool executors (Hermes skills, Motor nodes).
//
// 2026-12-07: github_ops, ci_runner, text_to_speech, video_render, audio_mix, subtitle_gen, vps_command, deploy_app
// and the Motor GITHUB / VPS_HOSTINGER nodes built shell strings from caller arguments and ran them with execSync —
// `status && x`, `npm test & x`, a host of `-oProxyCommand=…` or text holding `"; x; "` ran x. Everything here runs
// with execFile/spawn and shell:false: a caller value is one argv entry and never meets a shell. On top of that, the
// accepted forms are allowlists (read-only git, exact CI commands, strict host and filter patterns).
import { execFile, execFileSync, exec } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

// Characters that mean something to sh or cmd.exe. Nothing below needs them; a value holding one is refused outright
// rather than trusted to shell:false alone.
export const SHELL_META = /[;&|`$<>(){}[\]!*?"'\\\r\n\0%^]/;

export class ExecRefused extends Error {
  constructor(message) { super(message); this.name = 'ExecRefused'; this.refused = true; }
}
const refuse = (msg) => { throw new ExecRefused(msg); };

/** Run a binary with an argv array, never through a shell. Resolves {stdout, stderr}; rejects with err.stdout/stderr. */
export function runFile(bin, args, { cwd, timeout = 60_000, input, maxBuffer = 1024 * 1024, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { cwd, timeout, maxBuffer, env, encoding: 'utf8', shell: false, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) { err.stdout = stdout; err.stderr = stderr; return reject(err); }
        resolve({ stdout, stderr });
      });
    if (child.stdin) {
      child.stdin.on('error', () => {});   // a binary that exits before reading stdin is not our crash
      if (input != null) child.stdin.end(input); else child.stdin.end();
    }
  });
}

/** Split a command string into argv; refuses shell metacharacters, empty input and oversize tokens. */
export function tokenize(command, { maxTokens = 64 } = {}) {
  const s = String(command ?? '').trim();
  if (!s) refuse('empty command');
  if (SHELL_META.test(s)) refuse('shell metacharacters are not allowed');
  const t = s.split(/\s+/);
  if (t.length > maxTokens) refuse('too many arguments');
  if (t.some(x => x.length > 512)) refuse('argument too long');
  return t;
}

/** A caller-supplied path used as ONE argv entry: a string, no NUL/newline, and not something a tool reads as a flag. */
export function argPath(p, what = 'path') {
  const s = String(p ?? '');
  if (!s || s.length > 1024 || /[\0\r\n]/.test(s) || s.startsWith('-')) refuse(`invalid ${what}`);
  return s;
}

// ── git: read-only forms only ────────────────────────────────────────────────────────────────────────────────────
// refs, ranges (a..b), relative paths — but no '..' path segment
const GIT_TOKEN = /^(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9_.][A-Za-z0-9._/~-]{0,199}$/;
const GIT_LOG_DIFF_FLAGS = new Set(['--oneline', '--stat', '--name-only', '--name-status', '--shortstat', '--cached',
  '--staged', '--no-color', '--graph', '--decorate', '--all', '--', '-n']);
const GIT_FLAG_PATTERNS = [/^-\d{1,4}$/, /^-n\d{1,4}$/, /^-U\d{1,3}$/, /^--max-count=\d{1,4}$/, /^--(since|until|after|before)=[A-Za-z0-9.:_-]{1,40}$/];
const GIT_STATUS_FLAGS = new Set(['-s', '--short', '--porcelain', '-b', '--branch', '--', '-uno']);
const GIT_BRANCH_FLAGS = new Set(['-a', '-r', '-v', '-vv', '--all', '--remotes', '--list', '--show-current', '--no-color']);

/**
 * Turn a github_ops action (+ optional extra args) into a read-only git argv, or throw ExecRefused.
 * Allowed: status, log, diff, branch (list only), remote (-v only), tag (list only), stash list.
 */
export function gitReadOnlyArgv(action, extra) {
  const tokens = tokenize(action || 'status');
  if (Array.isArray(extra)) for (const a of extra) tokens.push(...tokenize(String(a)));
  else if (extra != null && extra !== '') tokens.push(...tokenize(String(extra)));
  const [sub, ...rest] = tokens;
  const sc = sub.toLowerCase();
  const onlyFlags = (set) => rest.forEach(a => { if (!set.has(a)) refuse(`git ${sc}: '${a}' not allowed`); });

  switch (sc) {
    case 'status':
      for (const a of rest) if (!GIT_STATUS_FLAGS.has(a) && (a.startsWith('-') || !GIT_TOKEN.test(a))) refuse(`git status: '${a}' not allowed`);
      break;
    case 'log': case 'diff': {
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '-n') { if (!/^\d{1,4}$/.test(rest[i + 1] || '')) refuse('git -n needs a number'); i++; continue; }
        if (a.startsWith('-')) {
          if (!GIT_LOG_DIFF_FLAGS.has(a) && !GIT_FLAG_PATTERNS.some(re => re.test(a))) refuse(`git ${sc}: flag '${a}' not allowed`);
        } else if (!GIT_TOKEN.test(a)) refuse(`git ${sc}: '${a}' is not a plain ref or path`);
      }
      // never run an external diff driver or textconv filter a repo config may name
      rest.unshift('--no-ext-diff', '--no-textconv');
      break;
    }
    case 'branch': onlyFlags(GIT_BRANCH_FLAGS); break;            // no names → no create/rename/delete
    case 'remote': onlyFlags(new Set(['-v', '--verbose'])); break;
    case 'tag': onlyFlags(new Set(['-l', '--list'])); break;
    case 'stash': if (rest.length !== 1 || rest[0] !== 'list') refuse('git stash: only "stash list" is allowed'); break;
    default: refuse(`Only read-only git ops allowed: status, log, diff, branch, remote, tag, stash list`);
  }
  // core.fsmonitor in a repo's config is a command git runs on status/diff; switch it off for this call (with the rest
  // of GIT_SAFE_CONFIG: no hooks, no external diff, no pager).
  return [...GIT_SAFE_CONFIG, '--no-pager', sc, ...rest];
}

// red-team r4 V-6 (2026-12-07): a repository's own .git/config can name programs git runs as the user: core.fsmonitor
// on status/diff, diff.external on diff, hooks on commit/merge/checkout, a pager, an editor. Every git call in server/
// puts these command-line overrides first (they beat the repo's config). Filter drivers (filter.<name>.clean/smudge/
// process) cannot be switched off by name, so read-only calls on a repo we did not create also run gitRepoCommandKeys()
// and refuse when the repo's own config names one.
export const GIT_NULL_HOOKS = process.platform === 'win32' ? 'NUL' : '/dev/null';
export const GIT_SAFE_CONFIG = Object.freeze(['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${GIT_NULL_HOOKS}`,
  '-c', 'diff.external=', '-c', 'core.pager=cat', '-c', 'protocol.ext.allow=never']);
/** Environment for a git child: no prompts, and no GIT_* variable from our own environment that names a program. */
export function gitEnv(extra = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extra };
  for (const k of ['GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'GIT_PROXY_COMMAND', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_DIR', 'GIT_WORK_TREE']) if (!(k in extra)) delete env[k];
  return env;
}
// keys in a repo's own (local/worktree) config that make git run a program and that GIT_SAFE_CONFIG does not override
const REPO_COMMAND_KEY = /^(filter\..+\.(clean|smudge|process)|diff\..+\.(command|textconv)|merge\..+\.driver|core\.(sshcommand|gitproxy|askpass|editor)|sequence\.editor|credential\..*helper|gpg\.(.+\.)?program|uploadpack\.packobjectshook|include\.path|includeif\..+\.path)$/i;
/** Names (not values) of command-running keys in the repo's own config at `cwd`; [] when there are none. */
export function gitRepoCommandKeys(cwd) {
  const dir = argPath(cwd, 'repository path');
  let out = '';
  try { out = execFileSync('git', ['-C', dir, ...GIT_SAFE_CONFIG, 'config', '--list', '--show-scope', '--includes'], { encoding: 'utf8', timeout: 10_000, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv() }); }
  catch (e) { out = String(e.stdout || ''); }
  const keys = [];
  for (const line of out.split('\n')) {
    const m = /^(\w+)\t([^=\n]+)=?/.exec(line);
    if (m && (m[1] === 'local' || m[1] === 'worktree') && REPO_COMMAND_KEY.test(m[2])) keys.push(m[2]);
  }
  return [...new Set(keys)];
}
/**
 * The one way server code runs a read-only git command: gitReadOnlyArgv's allowlist, GIT_SAFE_CONFIG, a scrubbed env,
 * and (untrusted: true, the default) a refusal when the repo's own config names a command-running driver.
 */
export async function runGitReadOnly(cwd, action, extra, { untrusted = true, timeout = 20_000, maxBuffer = 8 * 1024 * 1024 } = {}) {
  const dir = argPath(cwd, 'repository path');
  const argv = gitReadOnlyArgv(action, extra);
  if (untrusted) {
    const bad = gitRepoCommandKeys(dir);
    if (bad.length) refuse(`refused: this repository's own git config names a program git would run (${bad.slice(0, 4).join(', ')})`);
  }
  return runFile('git', ['-C', dir, ...argv], { timeout, maxBuffer, env: gitEnv() });
}

// ── CI: exact commands only ──────────────────────────────────────────────────────────────────────────────────────
export const NPM_CI = Object.freeze({ 'npm test': ['test'], 'npm run build': ['run', 'build'], 'npm run lint': ['run', 'lint'] });

/**
 * Accept only 'npm test' | 'npm run build' | 'npm run lint' (exactly) or 'node --check <file>' with the file inside cwd.
 * Returns {kind:'npm', fixed, args} | {kind:'node-check', file}; throws ExecRefused otherwise.
 */
export function resolveCiCommand(command, cwd = process.cwd()) {
  const cmd = String(command ?? 'npm test').trim();
  if (Object.hasOwn(NPM_CI, cmd)) return { kind: 'npm', fixed: cmd, args: NPM_CI[cmd] };
  const m = /^node --check ([A-Za-z0-9_./-]{1,300})$/.exec(cmd);   // forward-slash relative paths only
  if (m) {
    const rel = m[1];
    if (rel.startsWith('-') || path.isAbsolute(rel)) refuse('node --check: file must be a relative path');
    const root = path.resolve(cwd);
    const file = path.resolve(root, rel);
    const inside = path.relative(root, file);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) refuse('node --check: file must be inside cwd');
    if (!existsSync(file) || !statSync(file).isFile()) refuse('node --check: file not found');
    return { kind: 'node-check', file };
  }
  refuse(`Only safe CI commands: ${Object.keys(NPM_CI).join(', ')}, node --check <file>`);
}

/** Where npm-cli.js lives for the running node, so npm runs as `node npm-cli.js …` with no shell (npm.cmd needs one). */
export function findNpmCli() {
  const dir = path.dirname(process.execPath);
  const cands = [process.env.npm_execpath, path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  return cands.find(c => c && /npm-cli\.js$/.test(c) && existsSync(c)) || null;
}

/**
 * Run an allowlisted npm command. Preferred: process.execPath + npm-cli.js (no shell). Fallback when npm-cli.js is not
 * found: exec() of the FIXED allowlist key — that string is a constant from NPM_CI, nothing caller-supplied reaches it.
 */
export function runNpm(resolved, { cwd, timeout = 60_000 } = {}) {
  if (resolved?.kind !== 'npm' || !Object.hasOwn(NPM_CI, resolved.fixed)) refuse('not an allowlisted npm command');
  const cli = findNpmCli();
  if (cli) return runFile(process.execPath, [cli, ...NPM_CI[resolved.fixed]], { cwd, timeout });
  const fixed = Object.keys(NPM_CI).find(k => k === resolved.fixed);
  return new Promise((resolve, reject) => exec(fixed, { cwd, timeout, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 },
    (err, stdout, stderr) => { if (err) { err.stdout = stdout; err.stderr = stderr; return reject(err); } resolve({ stdout, stderr }); }));
}

/** Run a resolved CI command (see resolveCiCommand). */
export function runCi(resolved, { cwd, timeout = 60_000 } = {}) {
  if (resolved.kind === 'node-check') return runFile(process.execPath, ['--check', resolved.file], { cwd, timeout });
  return runNpm(resolved, { cwd, timeout });
}

// ── ssh ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export const SSH_HOST = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,252}$/;
export const SSH_OPTS = ['-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new'];

/** ssh argv: fixed options, '--' (so neither host nor command can be read as an ssh option), host, remote command. */
export function sshArgv(host, command) {
  const h = String(host ?? '');
  if (!SSH_HOST.test(h)) refuse('invalid host');
  const c = String(command ?? '');
  if (!c || /\0/.test(c)) refuse('invalid command');
  return [...SSH_OPTS, '--', h, c];
}

// ── ffmpeg ───────────────────────────────────────────────────────────────────────────────────────────────────────
// A -vf filtergraph: names, numbers, '=', ':', ',' and '.'. No quotes, slashes, ';' or brackets, and no filters that
// read files, run plugins or take runtime commands.
const FILTER_CHARS = /^[A-Za-z0-9_=:,.\- ]{1,500}$/;
const FILTER_DENY = /(^|[,;:=\s])(a?movie|a?sendcmd|a?zmq|ladspa|lv2|frei0r|subtitles|ass|lut3d|haldclut|drawtext|textfile|fontfile|filename)\b/i;
export function validateFilter(filters) {
  const f = String(filters ?? '');
  if (!FILTER_CHARS.test(f) || FILTER_DENY.test(f)) refuse('filter not allowed');
  return f;
}

export const LANG_TOKEN = /^[A-Za-z][A-Za-z_-]{1,19}$/;

// ── PowerShell: a fixed script, caller values as data ────────────────────────────────────────────────────────────
// 2026-12-07 (red-team R1): sapiSpeak built PowerShell script text from the text to speak and escaped only ASCII '.
// PowerShell also closes a single-quoted string at U+2018/2019/201A/201B, so `hi’); <code>; #` ran <code>. Scripts
// are now constants and every caller value travels as base64(UTF-8 JSON) on stdin, which the script decodes into
// $in. No caller byte is ever parsed as PowerShell, and base64 keeps stdin ASCII so the console code page cannot
// mangle non-ASCII text.
export const PS_EXE = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'pwsh';
const PS_PRELUDE = '$ErrorActionPreference = "Stop"; '
  + '$in = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())) | ConvertFrom-Json; ';

/**
 * Run a CONSTANT PowerShell script with `data` available as `$in` (parsed JSON). `script` must be a literal in the
 * caller's source, never built from caller values.
 */
export function runPowerShell(script, data = {}, { timeout = 60_000, maxBuffer = 1024 * 1024, exe = PS_EXE } = {}) {
  if (typeof script !== 'string') throw new TypeError('script must be a constant string');
  const input = Buffer.from(JSON.stringify(data ?? {}), 'utf8').toString('base64');
  return runFile(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_PRELUDE + script],
    { timeout, maxBuffer, input });
}

/** runFile, synchronous: same rules (argv array, shell:false). For one-off work such as loading a key. Returns stdout. */
export function runFileSync(bin, args, { cwd, timeout = 30_000, input, maxBuffer = 1024 * 1024, env } = {}) {
  return execFileSync(bin, args, { cwd, timeout, maxBuffer, env, input: input ?? '', encoding: 'utf8', shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** runPowerShell, synchronous: a CONSTANT script, caller data only as base64 JSON on stdin. Returns stdout. */
export function runPowerShellSync(script, data = {}, { timeout = 30_000, maxBuffer = 1024 * 1024, exe = PS_EXE } = {}) {
  if (typeof script !== 'string') throw new TypeError('script must be a constant string');
  const input = Buffer.from(JSON.stringify(data ?? {}), 'utf8').toString('base64');
  return runFileSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_PRELUDE + script], { timeout, maxBuffer, input });
}
