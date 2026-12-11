// 2026-12-10 app bench (qwen3-coder:30b, audit-log): the scaffold milestone spent 35 of 70 minutes re-making files the
// builder's starter had already written. A starter-covered scaffold milestone is folded into the feature milestone after it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { foldStarterScaffold, gatedTestsIndex } from '../server/agent/app-builder.js';

const m = (index, kind, title, paths, goal = `${title} goal`) => ({ index, kind, title, goal, paths, entries: paths.map(p => ({ path: `app/${p.replace(/\/$/, '')}`, folder: p.endsWith('/') })) });
const plan = () => ({ name: 'app', milestones: [m(0, 'scaffold', 'Scaffold ESM HTTP app', ['package.json', 'src/app.js']), m(1, 'feature', 'Core routes', ['src/']), m(2, 'tests', 'node:test coverage', ['test/'])] });
const starter = { kind: 'node', written: ['package.json', 'src/app.js', 'src/server.js', 'test/app.test.js'], kept: [] };

test('a scaffold the starter covered is folded into the feature milestone; indexes and the gated tests milestone follow', () => {
  const { plan: out, folded } = foldStarterScaffold(plan(), starter);
  assert.equal(folded, true);
  assert.deepEqual(out.milestones.map(x => [x.index, x.kind, x.title]), [[0, 'feature', 'Core routes'], [1, 'tests', 'node:test coverage']]);
  assert.deepEqual(out.milestones[0].paths, ['src/', 'package.json', 'src/app.js']);
  assert.match(out.milestones[0].goal, /^Core routes goal\nAlso .*starter already wrote.*Scaffold ESM HTTP app goal$/s);
  assert.equal(out.milestones[0].entries.length, 3);
  assert.equal(gatedTestsIndex(out), 1);
  // the approved paths of the build do not change
  assert.deepEqual(new Set(out.milestones.flatMap(x => x.paths)), new Set(plan().milestones.flatMap(x => x.paths)));
});

test('kept starter files count; a folder path counts when the starter wrote a file inside it', () => {
  const p = plan(); p.milestones[0].paths = ['package.json', 'src/'];
  assert.equal(foldStarterScaffold(p, { written: [], kept: ['package.json', 'src/app.js'] }).folded, true);
});

test('nothing is folded without a starter, with a starter error, when a scaffold file is missing, or with only two milestones', () => {
  const unchanged = (p, s) => { const r = foldStarterScaffold(p, s); assert.equal(r.folded, false); assert.equal(r.plan, p); };
  unchanged(plan(), null);
  unchanged(plan(), { error: 'disk full' });
  const extra = plan(); extra.milestones[0].paths = ['package.json', 'src/app.js', 'src/db.js'];
  unchanged(extra, starter);
  const two = plan(); two.milestones.splice(1, 1); two.milestones[1].index = 1;
  unchanged(two, starter);
  const noFeature = plan(); noFeature.milestones[1].kind = 'tests';
  unchanged(noFeature, starter);
});

test('bench shape: package.json came from the scaffold seed, not the starter; the fold still happens', () => {
  // 2026-12-10 rerun: starter.written had no package.json (the seed made it), so nothing was folded
  const starterOnly = { kind: 'node', written: ['src/app.js', 'src/server.js', 'test/app.test.js'], kept: [] };
  assert.equal(foldStarterScaffold(plan(), starterOnly).folded, false);
  const seeded = { created: ['src/', 'test/', 'package.json'], wrotePackage: true };
  assert.equal(foldStarterScaffold(plan(), starterOnly, seeded).folded, true);
  // seeded folders alone do not cover a scaffold file
  const p = plan(); p.milestones[0].paths = ['package.json', 'src/db.js'];
  assert.equal(foldStarterScaffold(p, starterOnly, seeded).folded, false);
});
