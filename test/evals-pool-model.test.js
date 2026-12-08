// A real-model eval can name one model (2026-12-08: an unpinned run mixed qwen3:14b, fraynix-dna:8b and qwen3:4b across
// three machines, so two runs of the same code were not comparable).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanPoolModel, poolChatOptions } from '../server/evals/routes.js';

test('a model name is accepted as written; anything else is refused', () => {
  assert.equal(cleanPoolModel('qwen3:14b'), 'qwen3:14b');
  assert.equal(cleanPoolModel('fraynix-dna:8b'), 'fraynix-dna:8b');
  assert.equal(cleanPoolModel(undefined), null);
  assert.equal(cleanPoolModel(''), null);
  for (const bad of ['qwen3:14b; rm -rf', '../x', 'a'.repeat(81), 42, { m: 1 }]) assert.throws(() => cleanPoolModel(bad), /model name/);
});

test('the pinned model is sent on every call; unpinned calls keep what the caller asked', () => {
  assert.deepEqual(poolChatOptions({ label: 'support:answer', temperature: 0.1 }, 'qwen3:14b'),
    { label: 'support:answer', temperature: 0.1, priority: 'goal', timeoutMs: 120_000, model: 'qwen3:14b' });
  assert.equal(poolChatOptions({ priority: 'interactive' }, null).priority, 'interactive');
  assert.equal('model' in poolChatOptions({}, null), false);
});
