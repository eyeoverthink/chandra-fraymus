// GET /api/studio/create/jobs — Library shelf + Creation Studio package bay need clamped job lists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jobsListLimit } from '../server/media/jobs-limit.js';

test('jobsListLimit clamps to 1..100 with default 40 (same helper the route uses)', () => {
  assert.equal(jobsListLimit(undefined), 40);
  assert.equal(jobsListLimit(''), 40);
  assert.equal(jobsListLimit('0'), 40, '0 is falsy after parseInt || default');
  assert.equal(jobsListLimit('1'), 1);
  assert.equal(jobsListLimit('40'), 40);
  assert.equal(jobsListLimit('100'), 100);
  assert.equal(jobsListLimit('9999'), 100);
  assert.equal(jobsListLimit('nope'), 40);
});

test('installMakeRoutes registers GET /api/studio/create/jobs before the :id param route and calls jobsListLimit', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../server/media/make.js'), 'utf8');
  const jobsAt = src.indexOf("app.get('/api/studio/create/jobs'");
  const idAt = src.indexOf("app.get('/api/studio/create/:id'");
  assert.ok(jobsAt > 0, 'jobs list route must exist');
  assert.ok(idAt > jobsAt, 'jobs list must be registered before :id so "jobs" is not swallowed');
  assert.match(src, /listCreations\(jobsListLimit\(req\.query\.limit\)\)/);
});
