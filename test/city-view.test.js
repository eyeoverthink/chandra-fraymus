import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ringArea, pointInRing, clipRing, clipLine, estimateHeight, signCategory, roadWidth, startPoint } from '../server/media/city-data.js';

const kit = () => { const ctx = { window: {}, Math, Object }; vm.createContext(ctx); vm.runInContext(readFileSync(new URL('../server/media/page-kit/city.js', import.meta.url), 'utf8'), ctx); return ctx.window.ChandraCity; };
const triArea = (ring, t) => { let a = 0; for (let i = 0; i < t.length; i += 3) { const [p, q, r] = [ring[t[i]], ring[t[i + 1]], ring[t[i + 2]]]; a += Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])) / 2; } return a; };

test('rings: signed area, inside test, clipping to a tile', () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]];
  assert.equal(ringArea(sq), 100, 'counter-clockwise is positive (the convention the walls\' normals rely on)');
  assert.equal(ringArea([...sq].reverse()), -100);
  assert.equal(pointInRing([5, 5], sq), true);
  assert.equal(pointInRing([15, 5], sq), false);
  const half = clipRing(sq, [0, 0, 5, 20]);
  assert.equal(Math.abs(ringArea(half)), 50, 'a building crossing a tile edge keeps only its part in this tile');
  assert.deepEqual(clipLine([[-5, 1], [1, 1], [3, 1], [9, 1]], [0, 0, 5, 5]), [[[1, 1], [3, 1]]]);
});

test('a building with no mapped height gets the same estimate every time; signs and roads by kind', () => {
  assert.equal(estimateHeight('b:1', 300), estimateHeight('b:1', 300));
  assert.ok(estimateHeight('b:1', 80) < estimateHeight('b:1', 3000), 'small footprints are lower');
  assert.equal(signCategory('restaurant'), 'food');
  assert.equal(signCategory('bank'), 'money');
  assert.equal(signCategory('bench'), null, 'street furniture gets no sign');
  assert.equal(roadWidth('major_road', 'primary'), 15);
  assert.equal(roadWidth('path', 'footway'), 2.4);
});

test('the walk starts on the street nearest the address, facing it', () => {
  const target = { ring: [[0, -20], [10, -20], [10, -10], [0, -10]] };   // north of the street
  const roads = [{ line: [[-50, 0], [50, 0]], path: false }];
  const s = startPoint(target, roads);
  assert.equal(s.z, 0);
  assert.equal(s.x, 5);
  assert.ok(Math.abs(s.yaw) < 0.01, `facing north (yaw 0), got ${s.yaw}`);
});

test('roofs are triangulated without overlap for concave outlines, either winding', () => {
  const T = kit().triangulate;
  for (const [ring, area] of [[[[0, 0], [4, 0], [4, 1], [1, 1], [1, 3], [0, 3]], 6], [[[0, 0], [3, 0], [3, 3], [2, 3], [2, 1], [1, 1], [1, 3], [0, 3]], 7]]) {
    assert.equal(triArea(ring, T(ring)), area);
    const rev = [...ring].reverse();
    assert.equal(triArea(rev, T(rev)), area);
  }
});

test('a city page draws in a real browser, walks along the street, and its walls stop you', async t => {
  const { cityPage, cityWalkCheck } = await import('../server/media/world-builder.js');
  const block = (x, z, w, d, h, extra = {}) => ({ ring: [[x, z], [x + w, z], [x + w, z + d], [x, z + d]], h, kind: 'building', ...extra });
  const city = {
    radiusM: 200,
    buildings: [block(-10, -40, 20, 20, 30, { target: true }), block(20, -40, 15, 15, 12), block(-40, -40, 15, 18, 18), block(-10, 20, 25, 20, 9)],
    roads: [{ line: [[-150, 0], [150, 0]], w: 12, major: true, path: false }, { line: [[0, -150], [0, -45]], w: 8, major: false, path: false }],
    green: [[[40, 20], [80, 20], [80, 60], [40, 60]]], water: [],
    signs: [{ name: '100 Test St', cat: 'address', x: 0, z: -18 }, { name: 'Corner Cafe', cat: 'food', x: 25, z: -22 }],
    start: { x: 0, z: 0, yaw: 0 }, stats: { buildings: 4, mappedHeights: 4, estimatedHeights: 0, signs: 2, roads: 2, green: 1, water: 0, tiles: 0 },
  };
  const html = cityPage({ name: '100 Test St', summary: 'A test street.', city });
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'"); res.end(html); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const r = await cityWalkCheck(`http://127.0.0.1:${server.address().port}/`, { minBuildings: 4 });
  assert.deepEqual(r.problems, [], JSON.stringify(r));
  assert.ok(r.triangles > 50);
  assert.equal(r.wallsStopYou, true);
  assert.ok(r.cars > 0 && r.carsDrove > 0, `cars drive the streets: ${r.cars} cars, ${r.carsDrove} m`);
  assert.ok(r.people > 0 && r.peopleWalked > 0, `people walk: ${r.people} people, ${r.peopleWalked} m`);
  const { closeBrowser } = await import('../server/media/page-builder.js');
  await closeBrowser();
});

test('a named place (no address building) starts on the sidewalk, looking down the street', () => {
  const s = startPoint(null, [{ line: [[-50, 0], [50, 0]], w: 10, path: false }]);
  assert.ok(Math.abs(Math.abs(s.z) - 7.5) < 0.01, `on the sidewalk: 5 m to the kerb + 2.5 m, got z ${s.z}`);
  assert.ok(Math.abs(Math.abs(s.yaw) - Math.PI / 2) < 0.01, `looking along the street (east or west), got yaw ${s.yaw}`);
});

test('a built-up place gets the city view; sparse places, islands and imagined worlds keep the terrain world', async () => {
  const { cityPlace, CITY_MIN_BUILDINGS } = await import('../server/media/world-builder.js');
  const found = async name => ({ found: true, name, lat: 37.788, lon: -122.407, source: 'test map' });
  const city = n => async () => ({ ok: true, radiusM: 600, buildings: [], signs: [], stats: { buildings: n } });
  const dense = await cityPlace('t', 'a 3d map of Union Square, San Francisco', { findPlace: found, cityData: city(CITY_MIN_BUILDINGS + 500) });
  assert.equal(dense.name, 'Union Square, San Francisco');
  assert.equal(dense.city.signs[0].cat, 'address', 'the place gets its own sign where the walk starts');
  assert.equal(await cityPlace('t', 'a 3d map of a farm in Montana', { findPlace: found, cityData: city(12) }), null, 'too few buildings: terrain');
  let asked = false;
  assert.equal(await cityPlace('t', 'a walkable world of the Isle of Skye', { findPlace: async () => { asked = true; return { found: true }; }, cityData: city(5000) }), null);
  assert.equal(asked, false, 'landscape words skip the city lookup entirely');
  assert.equal(await cityPlace('t', 'a desert planet with glass towers', { findPlace: found, cityData: city(5000) }), null);
  assert.equal(await cityPlace('t', 'a 3d map of Nowhereville', { findPlace: async () => ({ found: false, tried: [] }), cityData: city(5000) }), null, 'a place the maps cannot find: terrain');
});

test('the place in a city request is kept whole ("Pike Place Market in Seattle" is not "Pike Market Seattle")', async () => {
  const { cityPlaceName } = await import('../server/media/world-builder.js');
  assert.equal(cityPlaceName('a 3D map of Pike Place Market in Seattle'), 'Pike Place Market in Seattle');
  assert.equal(cityPlaceName('build a 3d map of the Ferry Building in San Francisco'), 'Ferry Building in San Francisco');
  assert.equal(cityPlaceName('a walkable world of Edinburgh'), 'Edinburgh');
  assert.equal(cityPlaceName('the Royal Mile, Edinburgh'), 'Royal Mile, Edinburgh');
});

test('on a hill the streets, buildings and walker follow the real ground', async t => {
  const { cityPage, cityWalkCheck } = await import('../server/media/world-builder.js');
  const { groundAt } = await import('../server/media/city-data.js');
  // a slope rising 40 m from south (z = +150) to north (z = -150), on a 31 × 31 grid
  const n = 31, halfM = 150, h = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) h.push(+(40 * (1 - j / (n - 1))).toFixed(1));
  const ground = { size: n, halfM, base: 0, relief: 40, h };
  assert.ok(Math.abs(groundAt(ground, 0, 150)) < 0.01, 'the south edge is the bottom');
  assert.ok(Math.abs(groundAt(ground, 0, -150) - 40) < 0.01, 'the north edge is 40 m up');
  assert.ok(Math.abs(groundAt(ground, 0, 0) - 20) < 0.01, 'bilinear in the middle');
  const block = (x, z, w, d, hh) => ({ ring: [[x, z], [x + w, z], [x + w, z + d], [x, z + d]], h: hh, kind: 'building' });
  const city = { radiusM: 120, ground, buildings: [block(10, -40, 20, 20, 12), block(-40, 20, 20, 20, 9), block(15, 30, 15, 15, 9), block(-35, -60, 15, 15, 15)],
    roads: [{ line: [[0, 140], [0, -140]], w: 10, major: true, path: false }], green: [], water: [], signs: [],
    start: { x: 0, z: 60, yaw: 0 }, stats: { buildings: 4, mappedHeights: 4, estimatedHeights: 0, signs: 0, roads: 1, green: 0, water: 0, tiles: 0, relief: 40 } };
  const html = cityPage({ name: 'Hill Street', summary: 'A test slope.', city });
  assert.match(html, /Real ground: 40 m/);
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(html); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const r = await cityWalkCheck(`http://127.0.0.1:${server.address().port}/`, { minBuildings: 4 });
  assert.deepEqual(r.problems, [], JSON.stringify(r));
  assert.equal(r.eyeAboveGround, 1.7, 'the eye stays 1.7 m above the slope');
  assert.equal(r.relief, 40);
  const { closeBrowser } = await import('../server/media/page-builder.js');
  await closeBrowser();
});

test('the place sign replaces the map\'s sign of the same name nearby, not one far away', async () => {
  const { cityPlace } = await import('../server/media/world-builder.js');
  const r = await cityPlace('t', 'a 3d map of Lombard Street in San Francisco', {
    findPlace: async () => ({ found: true, name: 'Lombard Street', lat: 37.8, lon: -122.42, source: 'test' }),
    cityData: async () => ({ ok: true, radiusM: 600, buildings: [], stats: { buildings: 900 },
      signs: [{ name: 'Lombard Street', cat: 'culture', x: 20, z: 5 }, { name: 'Lombard Street', cat: 'culture', x: 500, z: 0 }, { name: 'Cafe', cat: 'food', x: 3, z: 3 }] }),
  });
  assert.deepEqual(r.city.signs.map(s => `${s.name}:${s.cat}`), ['Lombard Street:address', 'Lombard Street:culture', 'Cafe:food']);
  assert.equal(r.city.signs[1].x, 500, 'only the one far away stays');
});
