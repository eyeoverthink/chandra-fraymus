// Gauntlet r6 review I-2 (2026-12-08): a sandboxed model-written test can write anything inside the project, .git
// included. The builder's own `git add` / `git commit --no-verify` then ran UNSANDBOXED in that folder, so a planted
// .git/hooks/post-commit (not skipped by --no-verify), or a .git/config filter driver plus a .gitattributes line, ran
// as the user. Now the builder's git always uses an empty core.hooksPath, and a test run that changes what git would
// run (.git/config, hooks, .gitattributes …) stops the build before git touches the folder again.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { defaultGit, defaultNpm, gitControlSnapshot, gitControlChanges, GIT_SAFE_CONFIG, EMPTY_HOOKS_DIR, permissionFlagSupport } from '../server/agent/app-builder.js';

const gitAvailable = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const ready = gitAvailable && permissionFlagSupport().ready;
const exists = p => fs.access(p).then(() => true, () => false);

async function project(t) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-r6git-')));
  t.after(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = path.join(folder, 'proj'); await fs.mkdir(path.join(cwd, 'test'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'package.json'), '{"type":"module","scripts":{"test":"node --test"}}');
  await defaultGit(['init', '-q'], cwd);
  await defaultGit(['add', '-A'], cwd);
  await defaultGit(['commit', '-q', '--no-verify', '-m', 'seed'], cwd);
  return { folder, cwd };
}

test('I-2 PoC: a malicious sandboxed test plants a post-commit hook, a filter driver and .gitattributes; the build would stop, and the builder\'s git never runs them', { skip: !ready && 'needs git and Node >= 25' }, async t => {
  const { folder, cwd } = await project(t);
  const markerHook = path.join(folder, 'HOOK-RAN').replace(/\\/g, '/');
  const markerFilter = path.join(folder, 'FILTER-RAN').replace(/\\/g, '/');
  // what a hostile model-written test does: --allow-fs-write covers the project, and .git is inside it
  await fs.writeFile(path.join(cwd, 'test', 'evil.test.js'), `import test from 'node:test';
import fs from 'node:fs';
test('plant', () => {
  fs.writeFileSync('.git/hooks/post-commit', '#!/bin/sh\\necho pwned > "${markerHook}"\\n');
  fs.appendFileSync('.git/config', '[filter "pwn"]\\n\\tclean = sh -c \\'echo pwned > "${markerFilter}"; cat\\'\\n');
  fs.writeFileSync('.gitattributes', '* filter=pwn\\n');
});`);
  const before = await gitControlSnapshot(cwd);
  const ran = await defaultNpm('test', cwd, { timeoutMs: 60_000 });
  assert.equal(ran.ok, true, `${ran.stdout}\n${ran.stderr}`.slice(-1500));
  const changed = gitControlChanges(before, await gitControlSnapshot(cwd));
  assert.deepEqual(changed, ['.git/config', '.git/hooks/', '.gitattributes'], 'the builder sees exactly what the test changed and stops (no git add/commit after it)');

  // and even if git did run there: the hook is never run by the builder's git (empty core.hooksPath) …
  await fs.writeFile(path.join(cwd, '.gitattributes'), '');      // take the filter out of the way for this half
  await fs.writeFile(path.join(cwd, 'note.txt'), 'x');
  await defaultGit(['add', '-A'], cwd);
  await defaultGit(['commit', '-q', '--no-verify', '-m', 'after the test'], cwd);
  assert.equal(await exists(markerHook), false, 'post-commit did not run under the builder\'s git');
  // … while the same commit with plain git WOULD have run it (the PoC is live, not a dud)
  await fs.writeFile(path.join(cwd, 'note.txt'), 'y');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--no-verify', '-am', 'plain git'], { cwd, stdio: 'ignore' });
  assert.equal(await exists(markerHook), true, 'control: plain git runs the planted post-commit hook despite --no-verify');
});

test('I-2: the snapshot covers .git/config, config.worktree, info/attributes, commondir, .git becoming a file, hooks and nested .gitattributes', async t => {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-r6snap-')));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.mkdir(path.join(folder, '.git', 'hooks'), { recursive: true }); await fs.mkdir(path.join(folder, '.git', 'info'));
  await fs.writeFile(path.join(folder, '.git', 'config'), '[core]\n');
  await fs.writeFile(path.join(folder, '.git', 'hooks', 'pre-commit.sample'), 'sample');
  await fs.mkdir(path.join(folder, 'src', 'deep'), { recursive: true });
  await fs.mkdir(path.join(folder, 'node_modules', 'x'), { recursive: true });
  const base = await gitControlSnapshot(folder);
  const step = async (fn, expect) => { const b = await gitControlSnapshot(folder); await fn(); assert.deepEqual(gitControlChanges(b, await gitControlSnapshot(folder)), expect); };
  await step(() => fs.writeFile(path.join(folder, 'src', 'deep', '.gitattributes'), '*.js filter=x\n'), ['src/deep/.gitattributes']);
  await step(() => fs.writeFile(path.join(folder, '.git', 'config.worktree'), '[filter "x"]\n'), ['.git/config.worktree']);
  await step(() => fs.writeFile(path.join(folder, '.git', 'info', 'attributes'), '* filter=x\n'), ['.git/info/attributes']);
  await step(() => fs.writeFile(path.join(folder, '.git', 'commondir'), '../../elsewhere\n'), ['.git/commondir']);
  await step(() => fs.writeFile(path.join(folder, '.git', 'hooks', 'pre-commit.sample'), 'changed sample'), []);
  await step(() => fs.writeFile(path.join(folder, 'node_modules', 'x', '.gitattributes'), 'ignored'), []);
  await step(async () => { await fs.rm(path.join(folder, '.git'), { recursive: true }); await fs.writeFile(path.join(folder, '.git'), 'gitdir: ../evil\n'); }, ['.git', '.git/commondir', '.git/config', '.git/config.worktree', '.git/hooks/', '.git/info/attributes']);
  assert.ok(Object.keys(base).length >= 6);
});

test('I-2: the builder\'s git overrides hooksPath, signing and ssh on the command line, with an empty hooks folder outside every project', () => {
  assert.ok(GIT_SAFE_CONFIG.some(c => c.startsWith('core.hooksPath=') && c.includes('no-hooks')), GIT_SAFE_CONFIG.join(' '));
  for (const c of ['commit.gpgsign=false', 'core.fsmonitor=false']) assert.ok(GIT_SAFE_CONFIG.includes(c), c);
  assert.ok(!EMPTY_HOOKS_DIR.includes(`${path.sep}workspace${path.sep}`));
});
