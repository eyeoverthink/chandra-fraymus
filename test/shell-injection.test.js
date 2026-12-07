// 2026-12-07: Hermes executors (POST /api/hermes/execute) and Motor nodes (POST /api/fraymus/motor/execute) built shell
// strings from caller arguments and ran them with execSync — `status && x`, `npm test & x`, a host of
// `-oProxyCommand=…`, or text holding `"; x; "` ran x. Every injection below must be refused or inert: the marker
// file is never created. The legit forms that can run offline (git status, node --check) still work.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  gitReadOnlyArgv, resolveCiCommand, sshArgv, validateFilter, runFile, tokenize, argPath,
} from '../server/safe-exec.js';
import { githubJobArgv } from '../server/fraymus/intelligence/motor.js';
import { executeCode } from '../server/intelligence/verifier-loop.js';

const REPO = process.cwd();
const dir = mkdtempSync(path.join(tmpdir(), 'chandra-shellinj-'));
const MARKER = path.join(dir, 'PWNED.txt');
after(() => rmSync(dir, { recursive: true, force: true }));
const noMarker = () => assert.equal(existsSync(MARKER), false, 'an injected command ran: marker file exists');

const { hermes, motor } = await import('../server/fraymus-tools.js');
const hermesRun = async (skill, params) => {
  const r = await hermes.execute(skill, params);
  assert.equal(r.status, 'completed', `hermes ${skill} threw: ${r.error}`);
  return r.result;
};

const INJECT = [`&& echo PWNED > "${MARKER}"`, `& echo PWNED > "${MARKER}"`, `; echo PWNED > "${MARKER}"`,
  `| echo PWNED > "${MARKER}"`, `$(echo PWNED > "${MARKER}")`, `\`echo PWNED > "${MARKER}"\``];

// ── github_ops ─────────────────────────────────────────────────────────────────────────────────────────────────
test('github_ops: chained commands are refused, the marker never appears', async () => {
  for (const tail of INJECT) {
    const r = await hermesRun('github_ops', { action: `status ${tail}`, repo: REPO });
    assert.ok(r.error, `accepted: status ${tail}`);
  }
  const r2 = await hermesRun('github_ops', { action: 'status', args: [`&& echo PWNED > ${MARKER}`], repo: REPO });
  assert.ok(r2.error);
  noMarker();
});

test('github_ops: only read-only forms and safe flags', () => {
  const bad = ['branch -D master', 'branch newbranch', 'branch -m a b', 'remote add x y', 'remote set-url origin x',
    'tag v9', 'tag -d v1', 'stash', 'stash pop', 'stash drop', 'log --output=x.txt', 'diff --output=x', 'log --exec=x',
    'log -c', 'diff --ext-diff', 'log --upload-pack=x', 'commit -m x', 'push', 'config core.pager x', '-c a=b status',
    'statusx', 'log -n abc', 'log --format=%H', 'diff ../../etc', 'log -p'];
  for (const a of bad) assert.throws(() => gitReadOnlyArgv(a), /not allowed|only|needs|plain ref|metacharacters/i, a);
  const ok = gitReadOnlyArgv('log --oneline -n 3 main');
  assert.deepEqual(ok, ['-c', 'core.fsmonitor=false', '--no-pager', 'log', '--no-ext-diff', '--no-textconv', '--oneline', '-n', '3', 'main']);
  for (const a of ['status', 'status -s', 'log -5', 'log --stat --since=2026-01-01', 'diff --name-only HEAD~1..HEAD', 'branch',
    'branch -a', 'remote -v', 'tag', 'tag -l', 'stash list', 'diff -- server/app.js']) assert.doesNotThrow(() => gitReadOnlyArgv(a), a);
});

test('github_ops: git status still works in the repo', async () => {
  const r = await hermesRun('github_ops', { action: 'status', repo: REPO });
  assert.equal(r.error, undefined, r.error);
  assert.equal(typeof r.output, 'string');
  const l = await hermesRun('github_ops', { action: 'log --oneline -n 1', repo: REPO });
  assert.equal(l.error, undefined, l.error);
  assert.match(l.output, /^[0-9a-f]{7,}/);
});

// ── ci_runner / deploy_app ─────────────────────────────────────────────────────────────────────────────────────
test('ci_runner: only exact commands; suffixes are refused', async () => {
  for (const c of ['npm test & echo x', `npm test & echo PWNED > ${MARKER}`, 'npm test && calc', 'npm test --x', 'npm test;x',
    'npm run build2', 'npm install', 'node -e 1', 'node --check a.js & calc', 'node --check ../x.js', 'node --check /etc/passwd',
    'node --check -e', 'npx x']) {
    const r = await hermesRun('ci_runner', { command: c, cwd: dir });
    assert.ok(r.error && !r.status, `accepted: ${c}`);
  }
  noMarker();
  assert.deepEqual(resolveCiCommand('npm test'), { kind: 'npm', fixed: 'npm test', args: ['test'] });
  assert.deepEqual(resolveCiCommand('npm run lint').args, ['run', 'lint']);
});

test('ci_runner: node --check on a file inside cwd still runs (and a syntax error fails)', async () => {
  writeFileSync(path.join(dir, 'ok.js'), 'export const a = 1;\n');
  writeFileSync(path.join(dir, 'bad.js'), 'export const = ;\n');
  const ok = await hermesRun('ci_runner', { command: 'node --check ok.js', cwd: dir });
  assert.equal(ok.status, 'passed', ok.error);
  const bad = await hermesRun('ci_runner', { command: 'node --check bad.js', cwd: dir });
  assert.equal(bad.status, 'failed');
});

test('deploy_app: buildCmd outside the CI allowlist is refused before anything runs', async () => {
  for (const b of [`npm run build && echo PWNED > ${MARKER}`, `npm run build & echo PWNED > ${MARKER}`, 'rm -rf /', 'calc']) {
    const r = await hermesRun('deploy_app', { buildCmd: b });
    assert.match(r.error || '', /buildCmd/, `accepted: ${b}`);
  }
  noMarker();
});

// ── text_to_speech / ffmpeg / whisper ──────────────────────────────────────────────────────────────────────────
test('text_to_speech: text reaches the binary on stdin verbatim, never a shell', async () => {
  const evil = `hi"; echo PWNED > "${MARKER}"; " $(echo PWNED > "${MARKER}") \`echo PWNED > "${MARKER}"\``;
  // the same runFile call the executor makes, with a binary that echoes stdin back
  const { stdout } = await runFile(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: evil, timeout: 15_000 });
  assert.equal(stdout, evil);
  noMarker();
  const r = await hermesRun('text_to_speech', { text: 'x', outputPath: '-oops.wav' });
  assert.match(r.error || '', /invalid outputPath/);
});

test('video_render / audio_mix / subtitle_gen: filters, paths and language cannot inject', async () => {
  for (const f of [`scale=320:240"; echo PWNED > "${MARKER}"; "`, 'scale=1:1;movie=x', 'movie=secret.mp4', 'amovie=a.wav',
    'sendcmd=f=cmds.txt', 'zmq', "drawtext=textfile='/etc/passwd'", 'scale=$(x)', 'subtitles=a.srt', 'scale=1:1,lut3d=x']) {
    assert.throws(() => validateFilter(f), /filter not allowed/, f);
    const r = await hermesRun('video_render', { inputPath: 'in.mp4', filters: f });
    assert.ok(r.error, `accepted filter ${f}`);
  }
  assert.equal(validateFilter('scale=320:240,fps=10'), 'scale=320:240,fps=10');
  assert.match((await hermesRun('video_render', { inputPath: '-i' })).error, /invalid inputPath/);
  // a path is one argv entry: ffmpeg fails (or is absent) and nothing else runs
  const v = await hermesRun('video_render', { inputPath: `in.mp4" & echo PWNED > "${MARKER}" & "`, outputPath: path.join(dir, 'o.mp4') });
  assert.ok(v.error);
  const a = await hermesRun('audio_mix', { tracks: [`a.wav" & echo PWNED > "${MARKER}" & "`, `$(echo PWNED > ${MARKER})`], outputPath: path.join(dir, 'm.wav') });
  assert.ok(a.error);
  assert.match((await hermesRun('audio_mix', { tracks: ['a.wav'], format: 'wav;calc' })).error, /invalid format/);
  assert.match((await hermesRun('subtitle_gen', { audioPath: 'a.wav', language: `en; echo PWNED > ${MARKER}` })).error, /invalid language/);
  assert.match((await hermesRun('subtitle_gen', { audioPath: '--model=x' })).error, /invalid audioPath/);
  noMarker();
});

// ── vps_command / Motor VPS ────────────────────────────────────────────────────────────────────────────────────
test('vps_command: a host cannot be an ssh option or carry a command', async () => {
  for (const h of ['-oProxyCommand=calc', '-oProxyCommand=echo PWNED', 'a;calc', 'a b', 'a&&calc', '$(calc)', '', '@x;y']) {
    const r = await hermesRun('vps_command', { host: h, command: 'uptime' });
    assert.equal(r.error, 'invalid host', `accepted host ${h}`);
  }
  // the remote command is one argv entry after '--', so even '-o…' there is not read as an ssh option
  assert.deepEqual(sshArgv('root@srv.example', '-oProxyCommand=calc'),
    ['-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new', '--', 'root@srv.example', '-oProxyCommand=calc']);
  noMarker();
});

test('Motor VPS_HOSTINGER: a hostile VPS_HOST is refused', async () => {
  const saved = process.env.VPS_HOST;
  process.env.VPS_HOST = '-oProxyCommand=calc';
  try {
    const r = await motor.execute({ node: 'VPS_HOSTINGER', command: 'uptime' });
    assert.equal(r.status, 'failed');
    assert.match(r.error, /invalid host/);
  } finally { if (saved === undefined) delete process.env.VPS_HOST; else process.env.VPS_HOST = saved; }
});

// ── Motor GITHUB ───────────────────────────────────────────────────────────────────────────────────────────────
test('Motor GITHUB: metacharacters, node, npm suffixes and program-running git/gh options are refused', async () => {
  const bad = [`git status && echo PWNED > ${MARKER}`, 'git status & calc', 'git status | calc', 'git log $(calc)',
    'node -e "require(\'child_process\').exec(\'calc\')"', 'node script.js', 'npm test & calc', 'npm install evil', 'npm run x',
    'npx evil', 'bash -c x', 'git -c core.sshCommand=calc fetch', 'git clone -c core.sshCommand=calc https://x/y',
    'git clone -u calc https://x/y', 'git fetch --upload-pack=calc origin', 'git push --receive-pack=calc', 'git config alias.x !calc',
    'git submodule foreach calc', 'git log --output=x', 'git clone ext::calc', 'gh alias set x --shell calc', 'gh extension install x/y',
    'git diff --ext-diff'];
  for (const c of bad) assert.throws(() => githubJobArgv(c), /not allowed|not in allowed|metacharacters|only/i, c);
  for (const c of [`git status && echo PWNED > ${MARKER}`, 'node -e 1', 'npm test & echo x']) {
    const r = await motor.execute({ node: 'GITHUB', command: c });
    assert.equal(r.status, 'failed', c);
  }
  noMarker();
  assert.deepEqual(githubJobArgv('git push -u origin main'), { bin: 'git', args: ['-c', 'core.fsmonitor=false', 'push', '-u', 'origin', 'main'] });
  assert.deepEqual(githubJobArgv('npm test').npm.args, ['test']);
  assert.deepEqual(githubJobArgv('gh pr list').args, ['pr', 'list']);
});

test('Motor GITHUB: git status still runs', async () => {
  const r = await motor.execute({ node: 'GITHUB', command: 'git status --short' });
  assert.equal(r.status, 'completed', r.error);
  assert.equal(typeof r.result.output, 'string');
});

test('helpers: tokenize and argPath refuse what a shell or a tool would misread', () => {
  for (const s of ['a && b', 'a;b', 'a|b', 'a`b`', '$(a)', 'a > b', 'a\nb', "a 'b'", 'a "b"', '', '%PATH%', 'a^&b']) {
    assert.throws(() => tokenize(s), undefined, JSON.stringify(s));
  }
  for (const p of ['-y', '--x', '', 'a\nb', 'a\0b']) assert.throws(() => argPath(p), /invalid/, JSON.stringify(p));
});

// ── verifier ───────────────────────────────────────────────────────────────────────────────────────────────────
test('verifier: model-written code cannot see the parent environment or read the repo', async () => {
  process.env.CHANDRA_SHELLINJ_DUMMY_SECRET = 'sk-dummy-0123456789';
  try {
    const envRun = await executeCode(`console.log(process.env.CHANDRA_SHELLINJ_DUMMY_SECRET ?? 'none'); console.log(Object.keys(process.env).sort().join(','));`, 'javascript');
    assert.equal(envRun.exitCode, 0, envRun.stderr);
    assert.equal(envRun.stdout.split('\n')[0].trim(), 'none');
    assert.doesNotMatch(envRun.stdout, /sk-dummy/);
    const pkg = JSON.stringify(path.join(REPO, 'package.json'));
    const fsRun = await executeCode(`import { readFileSync } from 'node:fs';
try { readFileSync(${pkg}); console.log('READ'); } catch (e) { console.log(e.code); }`, 'javascript');
    assert.equal(fsRun.exitCode, 0, fsRun.stderr);
    assert.equal(fsRun.stdout.trim(), 'ERR_ACCESS_DENIED');
    const ok = await executeCode(`console.log('ALL PASS');`, 'javascript');
    assert.equal(ok.stdout.trim(), 'ALL PASS', 'ordinary code still runs');
    const py = await executeCode(`import os\nprint(os.environ.get('CHANDRA_SHELLINJ_DUMMY_SECRET', 'none'))`, 'python');
    if (py.executed && py.exitCode === 0) assert.equal(py.stdout.trim(), 'none');
  } finally { delete process.env.CHANDRA_SHELLINJ_DUMMY_SECRET; }
});
