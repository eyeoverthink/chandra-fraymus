import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { blockers, freeSpot, citySpecFromPage, walkStart, defaultSpot, COMPASS, angleDiff, facing } from '../server/media/placement.js';
import { applyEdit, verifyEdit, editCity, placeAll } from '../server/media/figures.js';
import { SITES_DIR } from '../server/media/page-builder.js';

// A small city: one 20 × 20 m building north of the start, a pond to the east, the walk starting at the origin facing north.
const spec = {
  buildings: [{ ring: [[-10, -40], [10, -40], [10, -20], [-10, -20]], h: 12, kind: 'building' }],
  water: [[[30, -5], [40, -5], [40, 5], [30, 5]]],
  start: { x: 0, z: 0, yaw: 0 }, signs: [{ name: 'say "}" safely', x: 0, z: 0 }],
};
const city = { spec, start: walkStart(spec) };
const tris = Buffer.from(new Float32Array([0.4, 0, 0, -0.4, 0, 0, 0, 1.7, 0.3]).buffer).toString('base64');
const fig = (name, at, extra = {}) => ({ id: name.toLowerCase(), name, at, r: 0.5, height: 1.7, tris, cols: 'AAAA', ...extra });

test('blockers: inside a building, on water, overlapping a character — and clear ground is clear', () => {
  const ctx = { buildings: spec.buildings, water: spec.water, others: [{ name: 'Mara', x: 0, z: -5, r: 0.5 }] };
  assert.equal(blockers(0, -30, 0.5, ctx)[0].what, 'building');
  assert.equal(blockers(0, -19.9, 0.5, ctx)[0].what, 'building', 'a footprint reaching through the wall');
  assert.deepEqual(blockers(0, -19.75, 0.5, ctx), [], 'within the 0.3 m slack');
  assert.equal(blockers(35, 0, 0.5, ctx)[0].what, 'water');
  assert.equal(blockers(0.4, -5, 0.5, ctx)[0].what, 'figure');
  assert.deepEqual(blockers(-5, -10, 0.5, ctx), []);
  const spot = freeSpot(0, -30, 0.5, ctx);
  assert.ok(spot && spot.moved > 0 && !blockers(spot.x, spot.z, 0.5, ctx).length, 'the nearest free spot is outside the building');
});

test('the city spec is read back from the page, even with a brace inside a string', () => {
  const html = `<script>ChandraCity.mount(document.getElementById('city'), ${JSON.stringify(spec)});</script>`;
  assert.deepEqual(citySpecFromPage(html), spec);
  assert.equal(citySpecFromPage('<p>no city</p>'), null);
  // like the page, the walk start steps back 14 m (to z 14), and the first character stands 7 m north of it
  assert.deepEqual([city.start.x, city.start.z], [0, 14]);
  const d = defaultSpot(city.start, 0);
  assert.ok(Math.abs(d.x) < 1e-9 && Math.abs(d.z - 7) < 1e-9, 'first character 7 m ahead (north) of the start');
});

test('applyEdit + verifyEdit: north is −z, a reversed move, a changed neighbour, a move into a wall and a turn are all caught', () => {
  const before = [fig('Mara', [0, -5]), fig('Robot', [3, -5])];
  const moved = applyEdit(city, before, { op: 'move', name: 'mara', north: 4 });
  assert.deepEqual(moved.list[0].at, [0, -9]);
  assert.ok(verifyEdit(city, before, moved.list, { op: 'move', name: 'Mara', north: 4 }, moved.target).ok);
  // a reversed direction (the paper's cosine −1 failure) and a neighbour nudged by the same edit are refused
  const reversed = [{ ...before[0], at: [0, -1] }, before[1]];
  assert.match(verifyEdit(city, before, reversed, { op: 'move', name: 'Mara', north: 4 }, before[0]).problems.join(), /from where it was sent/);
  const overEdit = [moved.list[0], { ...before[1], at: [3, -6] }];
  assert.match(verifyEdit(city, before, overEdit, { op: 'move', name: 'Mara', north: 4 }, before[0]).problems.join(), /another character changed/);
  // into the building: refused with the nearest free spot
  const wall = applyEdit(city, before, { op: 'move', name: 'Mara', north: 25 });
  assert.match(wall.error, /building.*nearest free spot/);
  // turning to face east, and a turn that also moved it
  const turned = applyEdit(city, before, { op: 'turn', name: 'Robot', face: 'east' });
  assert.ok(angleDiff(facing(turned.list[1], city.start), COMPASS.east) < 1e-3);
  assert.ok(verifyEdit(city, before, turned.list, { op: 'turn', name: 'Robot', face: 'east' }, before[1]).ok);
  const turnMoved = [before[0], { ...turned.list[1], at: [4, -5] }];
  assert.match(verifyEdit(city, before, turnMoved, { op: 'turn', name: 'Robot', face: 'east' }, before[1]).problems.join(), /turn moved it/);
  assert.match(applyEdit(city, before, { op: 'move', name: 'Nobody', east: 1 }).error, /Mara; Robot/);
});

test('editCity on a real page folder: lists, moves, refuses a wall and writes nothing then, removes; old characters get a checked spot', () => {
  const slug = 'edit-test-city-' + Date.now().toString(36), dir = join(SITES_DIR, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), `<script>ChandraCity.mount(document.getElementById('city'), ${JSON.stringify(spec)});</script>`);
  // one character from before spots were stored (no "at"), one with a spot
  writeFileSync(join(dir, 'figures.json'), JSON.stringify([{ id: 'old', name: 'Old Timer', height: 1.7, tris, cols: 'AAAA' }, fig('Mara', [-4, -8])]));
  const list = editCity({ site: `/sites/${slug}`, op: 'list' });
  assert.equal(list.figures.length, 2); assert.ok(list.figures[0].at, 'the old character now has a spot');
  assert.equal(placeAll(city, [{ id: 'x', name: 'X', tris }]).length, 1);
  const ok = editCity({ site: `/sites/${slug}`, op: 'move', name: 'Mara', east: 2 });
  assert.deepEqual(ok.change.to, [-2, -8]);
  const saved = readFileSync(join(dir, 'figures.json'), 'utf8');
  assert.throws(() => editCity({ site: `/sites/${slug}`, op: 'move', name: 'Mara', north: 20 }), /building/);
  assert.equal(readFileSync(join(dir, 'figures.json'), 'utf8'), saved, 'a refused edit writes nothing');
  assert.match(readFileSync(join(dir, 'figures.js'), 'utf8'), /setFigures/);
  editCity({ site: `/sites/${slug}`, op: 'remove', name: 'Old Timer' });
  assert.equal(editCity({ site: `/sites/${slug}`, op: 'list' }).figures.length, 1);
});
