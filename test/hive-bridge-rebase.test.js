// The bridge diverged on 2026-11-25: others pushed while Chandra's digests waited locally, `pull --ff-only`
// failed on every sync and every push was rejected for 9 days. Chandra now replays its own commits on top.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'chandra-bridge-'));
const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
const commit = (cwd, file, author) => {
  writeFileSync(join(cwd, file), file);
  g(cwd, 'add', file);
  g(cwd, '-c', `user.name=${author}`, '-c', 'user.email=a@b', 'commit', '-q', '-m', file);
};
const origin = join(root, 'origin.git'), local = join(root, 'local'), other = join(root, 'other');
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
execFileSync('git', ['clone', '-q', origin, local]);
commit(local, 'base.md', 'Vaughn');
g(local, 'push', '-q', '-u', 'origin', 'main');
execFileSync('git', ['clone', '-q', origin, other]);
process.env.FRAYMUS_BRIDGE_PATH = local;
const { replayOwnCommits } = await import('../server/intelligence/hive-peers.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

test('diverged with only Chandra digests local: replayed on top, then a push succeeds', async () => {
  commit(other, 'msg-500-peer.md', 'Peer');
  g(other, 'push', '-q');
  commit(local, 'msg-501-digest.md', 'Chandra-FRAYMUS');
  assert.throws(() => g(local, 'pull', '--ff-only', '--quiet'));
  assert.equal(await replayOwnCommits(), true);
  assert.equal(g(local, 'rev-list', '--count', 'HEAD..@{u}'), '0');
  g(local, 'push', '-q');
  assert.equal(g(local, 'rev-list', '--count', '@{u}..HEAD'), '0');
});

test('a local commit by someone else is never rebased', async () => {
  commit(other, 'msg-502-peer.md', 'Peer');
  g(other, 'pull', '-q', '--rebase'); g(other, 'push', '-q');
  commit(local, 'notes.md', 'Vaughn');
  const head = g(local, 'rev-parse', 'HEAD');
  assert.equal(await replayOwnCommits(), false);
  assert.equal(g(local, 'rev-parse', 'HEAD'), head);
});
