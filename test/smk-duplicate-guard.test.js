// 22 code branches piled up for server/mcp/server.js (2026-12-06): agents built through the self_modify tool,
// which skipped the review-backlog gate and never checked for a waiting branch on the same file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRefusal, sameChange } from '../server/intelligence/self-modification.js';

const waiting = [
  { id: 'code_a', title: 'Implement retry mechanism with exponential backoff and backup rerouting', target_file: 'server/mcp/server.js', status: 'ready' },
];

test('the same change in other words is recognised; a different change is not', () => {
  assert.ok(sameChange('Implement retry mechanism with exponential backoff', 'Implement retry mechanism with exponential backoff for P9 in server/mcp/server.js'));
  assert.ok(!sameChange('Implement retry mechanism with exponential backoff', 'Clamp the limit query param in the runs route'));
});

test('an agent cannot stack a second branch on a file that has one waiting', () => {
  const dup = buildRefusal({ source: 'agent:forge_keeper', title: 'Implement retry mechanism with exponential backoff', targetRel: 'server/mcp/server.js', waiting });
  assert.equal(dup.reason, 'duplicate_waiting'); assert.equal(dup.duplicateOf, 'code_a');
  const other = buildRefusal({ source: 'ouroboros:daemon', title: 'Add retry logic for fetch errors', targetRel: 'server/mcp/server.js', waiting });
  assert.equal(other.reason, 'file_has_waiting_branch');
  assert.equal(buildRefusal({ source: 'convention:silent_catch', title: 'log the error', targetRel: 'server/app.js', waiting }), null, 'another file is fine');
});

test('agents wait while the review queue is full; a person is never blocked', () => {
  const full = [1, 2, 3].map(i => ({ id: `c${i}`, title: `change ${i}`, target_file: `server/f${i}.js`, status: 'ready' }));
  assert.equal(buildRefusal({ source: 'agent:fraymus_prime', title: 'new thing', targetRel: 'server/x.js', waiting: full }).reason, 'review_backlog_full');
  assert.equal(buildRefusal({ source: 'api', title: 'Implement retry mechanism with exponential backoff', targetRel: 'server/mcp/server.js', waiting: [...waiting, ...full] }), null);
});
