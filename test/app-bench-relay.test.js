// R8 (2026-12-08): the app bench sends its model calls through the live server's pool (one queue for home's single slot)
// whenever the server answers and the operator secret is readable; otherwise, or with --direct, it keeps its own pool.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

const { chooseBenchRoute, operatorSecretDirs } = await import('../scripts/app-bench.mjs');

test('relay when the live server answers and the secret is readable; direct otherwise, saying why', () => {
  const status = { hosts: [{ name: 'home' }] };
  assert.equal(chooseBenchRoute({ poolStatus: status, secret: 's' }).mode, 'relay');
  const noSecret = chooseBenchRoute({ poolStatus: status, secret: null });
  assert.equal(noSecret.mode, 'direct'); assert.match(noSecret.why, /operator secret/);
  assert.equal(chooseBenchRoute({ poolStatus: null, secret: 's' }).mode, 'direct');
  const forced = chooseBenchRoute({ direct: true, poolStatus: status, secret: 's' });
  assert.equal(forced.mode, 'direct'); assert.match(forced.why, /--direct/);
});

test('a bench run from a worktree also looks for the secret in the main checkout, where the live server runs', () => {
  const main = path.join('F:', 'Fraymus-Skill-Lab', 'chandra-fraymus');
  assert.deepEqual(operatorSecretDirs(main), [path.join(main, 'data')]);
  const wt = path.join(main, '.claude', 'worktrees', 'r8-audit');
  assert.deepEqual(operatorSecretDirs(wt), [path.join(wt, 'data'), path.join(main, 'data')]);
});
