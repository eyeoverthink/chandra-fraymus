// Live-bench fix (2026-12-16): scaffold/feature must edit starter files; empty milestones force a rewrite target list.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { verifyMilestone, snapshotProject, emptyMilestoneTargets, routeImplementHints } from '../server/agent/app-builder.js';
import { httpRoutesFromSpec, starterFiles } from '../server/agent/app-starter.js';

async function scratch(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-empty-ms-'));
  t.after(async () => { await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }); });
  return folder;
}

test('httpRoutesFromSpec picks GET /health from the hello-api wording', () => {
  const routes = httpRoutesFromSpec('src/app.js must export createApp(). GET /health returns JSON {"ok":true}.');
  assert.deepEqual(routes, [{ method: 'GET', path: '/health' }]);
});

test('starter HTTP tests include a failing /health assertion when the SPEC names it', () => {
  const { files } = starterFiles({ spec: 'Build an API. GET /health returns JSON {"ok":true}. Use node:test.' }, { name: 'hello-api' });
  assert.match(files['test/app.test.js'], /\/health/);
  assert.match(files['test/app.test.js'], /assert\.equal\(res\.status, 200\)/);
  assert.match(files['test/app.test.js'], /an unknown route is 404/);
});

test('verifyMilestone fails an unchanged feature even when the starter already wrote every declared file', async t => {
  const cwd = await scratch(t);
  await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'package.json'), '{"type":"module"}\n');
  await fs.writeFile(path.join(cwd, 'src/app.js'), 'export function createApp() {}\n');
  const snap = await snapshotProject(cwd);
  const feature = await verifyMilestone({
    cwd, project: 'p',
    milestone: { kind: 'feature', paths: ['package.json', 'src/app.js'] },
    before: snap, after: snap, events: [], checkSyntax: async () => ({ ok: true }),
  });
  assert.equal(feature.ok, false);
  assert.ok(feature.problems.some(p => /no file declared for this milestone was created or changed/.test(p)));

  const tests = await verifyMilestone({
    cwd, project: 'p',
    milestone: { kind: 'tests', paths: ['test/'] },
    before: snap, after: snap, events: [], checkSyntax: async () => ({ ok: true }),
  });
  // Folder-only tests with no covered files yet still fail (nothing under test/).
  assert.equal(tests.ok, false);

  await fs.mkdir(path.join(cwd, 'test'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'test/app.test.js'), 'import test from "node:test";\ntest("x", () => {});\n');
  const withTests = await snapshotProject(cwd);
  const testsReady = await verifyMilestone({
    cwd, project: 'p',
    milestone: { kind: 'tests', paths: ['test/'] },
    before: withTests, after: withTests, events: [], checkSyntax: async () => ({ ok: true }),
  });
  assert.equal(testsReady.ok, true, 'tests may stay empty when starter/earlier work already left files under the folder');
});

test('emptyMilestoneTargets prefers src/app.js for a feature that lists src/', async t => {
  const cwd = await scratch(t);
  await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'src/app.js'), 'export function createApp() { return null; }\n');
  await fs.writeFile(path.join(cwd, 'src/other.js'), 'export const x = 1;\n');
  const targets = await emptyMilestoneTargets(cwd, { spec: 'Export createApp() from src/app.js. GET /health.' }, { kind: 'feature', paths: ['src/'] });
  assert.equal(targets[0], 'src/app.js');
  assert.ok(targets.length <= 2);
});

test('routeImplementHints spell out the GET /health sendJson line for rewrites', () => {
  const hints = routeImplementHints('GET /health returns JSON {"ok":true}.');
  assert.equal(hints.length, 1);
  assert.match(hints[0], /sendJson\(res, 200, \{ ok: true \}\)/);
  assert.match(hints[0], /BEFORE the 404 fallback/i);
});
