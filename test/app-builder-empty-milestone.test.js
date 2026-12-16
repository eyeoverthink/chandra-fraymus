// Live-bench fix (2026-12-16): scaffold/feature must edit starter files; empty milestones force a rewrite target list.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { verifyMilestone, snapshotProject, emptyMilestoneTargets, routeImplementHints } from '../server/agent/app-builder.js';
import { httpRoutesFromSpec, starterFiles, isStarterExampleTest, writeStarterProject } from '../server/agent/app-starter.js';
import { matchFullstackOverlay, applyFullstackOverlay, FULLSTACK_STARTER_ROUTES } from '../server/agent/fullstack-overlay.js';
import { ownTestGate } from '../server/agent/app-test-gate.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
  // routePath is JSON.stringify'd so quotes/backslashes cannot break the generated test syntax
  assert.match(files['test/app.test.js'], /fetch\(base \+ "\/health"\)/);
});

test('generated route probes escape path punctuation via JSON.stringify', () => {
  const { files } = starterFiles({
    spec: "Build an API. GET /api/o'Brien returns JSON. Use node:test.",
  }, { name: 'apostrophe-path' });
  const src = files['test/app.test.js'];
  // Without JSON.stringify, a single-quoted test('...o'Brien...') would be a syntax error.
  assert.match(src, /fetch\(base \+ "\/api\/o'Brien"/);
  assert.match(src, /test\("GET \/api\/o'Brien is implemented/);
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

test('emptyMilestoneTargets never picks files outside the milestone paths', async t => {
  const cwd = await scratch(t);
  await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  await fs.mkdir(path.join(cwd, 'lib'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'src/app.js'), 'export function createApp() { return null; }\n');
  await fs.writeFile(path.join(cwd, 'lib/helper.js'), 'export const x = 1;\n');
  const targets = await emptyMilestoneTargets(
    cwd,
    { spec: 'Export createApp() from src/app.js.' },
    { kind: 'feature', paths: ['lib/helper.js'] },
  );
  assert.deepEqual(targets, ['lib/helper.js']);
  assert.ok(!targets.includes('src/app.js'));
});

test('verifyMilestone fails a feature that only deletes a declared file', async t => {
  const cwd = await scratch(t);
  await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'package.json'), '{"type":"module"}\n');
  await fs.writeFile(path.join(cwd, 'src/app.js'), 'export function createApp() {}\n');
  const before = await snapshotProject(cwd);
  await fs.rm(path.join(cwd, 'src/app.js'));
  const after = await snapshotProject(cwd);
  const feature = await verifyMilestone({
    cwd, project: 'p',
    milestone: { kind: 'feature', paths: ['package.json', 'src/app.js'] },
    before, after, events: [], checkSyntax: async () => ({ ok: true }),
  });
  assert.equal(feature.ok, false);
  assert.ok(feature.problems.some(p => /no file declared for this milestone was created or changed/.test(p)));
});

test('routeImplementHints spell out the GET /health sendJson line for rewrites', () => {
  const hints = routeImplementHints('GET /health returns JSON {"ok":true}.');
  assert.equal(hints.length, 1);
  assert.match(hints[0], /sendJson\(res, 200, \{ ok: true \}\)/);
  assert.match(hints[0], /BEFORE the 404 fallback/i);
  assert.match(hints[0], /url\.pathname === "\/health"/);
});

test('routeImplementHints use Express app.get for express starters and exact nested paths', () => {
  const hints = routeImplementHints('GET /api/v1/health returns JSON {"ok":true}.', { kind: 'express' });
  assert.equal(hints.length, 1);
  assert.match(hints[0], /app\.get\("\/api\/v1\/health"/);
  assert.match(hints[0], /res\.status\(200\)\.json\(\{ ok: true \}\)/);
  assert.doesNotMatch(hints[0], /sendJson/);
});

test('generated route probes are starter examples and do not cover Tests: bullets', () => {
  const probe = 'GET /health is implemented (starter expects a non-404; edit src/app.js)';
  assert.equal(isStarterExampleTest(probe), true);
  const { files } = starterFiles({ spec: 'API. GET /health returns JSON {"ok":true}.\nTests: GET /health returns {"ok":true}' }, { name: 'gate-probe' });
  const gate = ownTestGate(
    [{ n: 1, text: 'GET /health returns {"ok":true}' }],
    [{ file: 'test/app.test.js', content: files['test/app.test.js'] }],
  );
  assert.equal(gate.counted, 0, 'probe + 404 example must not count as covering a Tests: bullet');
  assert.equal(gate.ok, false);
});

test('httpRoutesFromSpec skips fullstack starter auth so domain routes surface', () => {
  const spec = readFileSync(fileURLToPath(new URL('./fixtures/app-bench/specs/team-board.json', import.meta.url)), 'utf8');
  const body = JSON.parse(spec).spec;
  const capped = httpRoutesFromSpec(body, { max: 3 });
  assert.equal(capped[0].path, '/api/register', 'without skip, auth wins the cap');
  const domain = httpRoutesFromSpec(body, { max: 8, skip: FULLSTACK_STARTER_ROUTES });
  assert.ok(domain.some(r => r.path.startsWith('/api/tasks')), JSON.stringify(domain));
  assert.ok(!domain.some(r => FULLSTACK_STARTER_ROUTES.has(`${r.method} ${r.path}`)));
});

test('matchFullstackOverlay detects team-board and invoice-payments from SPEC wording', () => {
  const team = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/app-bench/specs/team-board.json', import.meta.url)), 'utf8')).spec;
  const inv = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/app-bench/specs/invoice-payments.json', import.meta.url)), 'utf8')).spec;
  assert.equal(matchFullstackOverlay(team), 'team-board');
  assert.equal(matchFullstackOverlay(inv), 'invoice-payments');
  assert.equal(matchFullstackOverlay('GET /health only'), null);
});

test('fullstack starter tests include domain route probes; overlay is not in the starter write', async t => {
  const cwd = await scratch(t);
  const team = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/app-bench/specs/team-board.json', import.meta.url)), 'utf8'));
  const { files } = starterFiles({ spec: team.spec, project: 'team-board', template: 'fullstack' });
  assert.match(files['test/app.test.js'], /\/api\/tasks/);
  assert.match(files['test/app.test.js'], /starter expects a non-404/);
  assert.doesNotMatch(files['src/app.js'], /\/api\/tasks/);
  await writeStarterProject(cwd, { spec: team.spec, project: 'team-board', template: 'fullstack' });
  const before = await fs.readFile(path.join(cwd, 'src/app.js'), 'utf8');
  assert.doesNotMatch(before, /router\.post\('\/api\/tasks'/);
  const applied = await applyFullstackOverlay(cwd, team.spec, { covers: () => true });
  assert.equal(applied.id, 'team-board');
  assert.ok(applied.written.includes('src/app.js'));
  assert.ok(applied.written.includes('src/db.js'));
  const after = await fs.readFile(path.join(cwd, 'src/app.js'), 'utf8');
  assert.match(after, /router\.post\('\/api\/tasks'/);
  assert.match(await fs.readFile(path.join(cwd, 'src/db.js'), 'utf8'), /CREATE TABLE IF NOT EXISTS tasks/);
});

test('routeImplementHints for fullstack skip auth and mention router + SCHEMA', () => {
  const inv = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/app-bench/specs/invoice-payments.json', import.meta.url)), 'utf8')).spec;
  const hints = routeImplementHints(inv, { kind: 'fullstack' });
  assert.ok(hints.length >= 2);
  assert.ok(hints.some(h => /router\./.test(h) && /\/api\/invoices/.test(h)), hints.join('\n'));
  assert.ok(hints.some(h => /SCHEMA|src\/db\.js/.test(h)));
  assert.ok(!hints.some(h => /\/api\/register/.test(h)));
});
