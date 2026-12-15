// 2026-12-09: /api/cast/builder hung for good when picking the next person stalled (its embedder call has no time limit).
// The status must answer anyway: busy/running from the builder, "next" reported as pending.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { castBuilderInfo } from '../server/cast/build.js';

test('castBuilderInfo answers within its time limit when choosing the next person stalls', async () => {
  const t0 = Date.now();
  const info = await castBuilderInfo({ next: () => new Promise(() => {}), statusTimeoutMs: 200 });
  assert.ok(Date.now() - t0 < 2000, 'answered quickly');
  assert.equal(info.next, null);
  assert.equal(info.nextPending, true);
  assert.equal(typeof info.busy, 'boolean');
});

test('a quick answer still reports the next person', async () => {
  const info = await castBuilderInfo({ next: async () => null, statusTimeoutMs: 200 });
  assert.equal(info.nextPending, undefined);
});
