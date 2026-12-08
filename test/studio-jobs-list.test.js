// GET /api/studio/create/jobs — Library shelf + Creation Studio package bay need clamped job lists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Same clamp the route uses (mirrored here so the test stays dependency-free). */
function jobsLimit(val) {
  return Math.min(100, Math.max(1, parseInt(val, 10) || 40));
}

test('studio create jobs limit clamps to 1..100 with default 40', () => {
  assert.equal(jobsLimit(undefined), 40);
  assert.equal(jobsLimit(''), 40);
  assert.equal(jobsLimit('0'), 40, '0 is falsy after parseInt || default');
  assert.equal(jobsLimit('1'), 1);
  assert.equal(jobsLimit('40'), 40);
  assert.equal(jobsLimit('100'), 100);
  assert.equal(jobsLimit('9999'), 100);
  assert.equal(jobsLimit('nope'), 40);
});

test('installMakeRoutes registers GET /api/studio/create/jobs before the :id param route', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../server/media/make.js'), 'utf8');
  const jobsAt = src.indexOf("app.get('/api/studio/create/jobs'");
  const idAt = src.indexOf("app.get('/api/studio/create/:id'");
  assert.ok(jobsAt > 0, 'jobs list route must exist');
  assert.ok(idAt > jobsAt, 'jobs list must be registered before :id so "jobs" is not swallowed');
  assert.match(src, /Math\.min\(100, Math\.max\(1, parseInt\(req\.query\.limit/);
});
