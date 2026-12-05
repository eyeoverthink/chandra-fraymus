import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const py = ['py', ['-3']], alt = ['python', []];
const pick = spawnSync(py[0], [...py[1], '--version']).status === 0 ? py : alt;

test('the worker cancels a running job: its process is killed and the job says it was cancelled', { skip: spawnSync(pick[0], [...pick[1], '--version']).status !== 0 && 'no python' }, () => {
  const r = spawnSync(pick[0], [...pick[1], 'scripts/worker/cancel_check.py'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /CANCEL OK/);
});
