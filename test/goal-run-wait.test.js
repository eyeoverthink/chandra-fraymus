// The goal executor's wait for one agent run is a tunable (it was a fixed 240 s, set while agent prompts were truncated).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { REGISTRY, tunable } from '../server/intelligence/tunables.js';

test('goals.run_wait_ms is registered with sane bounds and a 10-minute default', () => {
  const r = REGISTRY['goals.run_wait_ms'];
  assert.ok(r, 'registered');
  assert.equal(r.default, 600_000);
  assert.ok(r.min <= 240_000 && r.max >= 1_200_000);
  assert.equal(tunable('goals.run_wait_ms'), 600_000);
});

test('the executor reads the wait at use time, not from a fixed constant', () => {
  const src = readFileSync(new URL('../server/intelligence/goal-executor.js', import.meta.url), 'utf8');
  assert.ok(!/RUN_TIMEOUT_MS\s*=\s*240/.test(src), 'no fixed 240 s constant');
  assert.match(src, /tunable\('goals\.run_wait_ms'/);
  assert.ok(src.includes('buildTask(goal, null), null, runWaitMs())'), 'the run wait comes from the tunable');
});
