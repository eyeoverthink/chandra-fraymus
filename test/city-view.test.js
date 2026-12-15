import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ringArea, pointInRing, clipRing, clipLine, estimateHeight, signCategory, roadWidth, startPoint } from '../server/media/city-data.js';

const kit = () => { const ctx = { window: {}, Math, Object, performance }; vm.createContext(ctx); vm.runInContext(readFileSync(new URL('../server/media/page-kit/city.js', import.meta.url), 'utf8'), ctx); return ctx.window.ChandraCity; };
const triArea = (ring, t) => { let a = 0; for (let i = 0; i < t.length; i += 3) { const [p, q, r] = [ring[t[i]], ring[t[i + 1]], ring[t[i + 2]]]; a += Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])) / 2; } return a; };

// Serves a city page the way /sites does: the page, and weather.js beside it (answered here with no weather, or the
// forecast a test passes). Same Content-Security-Policy as the real /sites route.
function sitePage(html, weather = { available: false, reason: 'test page' }, signals = { available: false, reason: 'test page' }) {
  return (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'");
    if (req.url.startsWith('/signals.js')) { res.setHeader('Content-Type', 'application/javascript'); return res.end(`window.__chandraSignals && window.__chandraSignals(${JSON.stringify(signals)});`); }
    if (req.url.startsWith('/weather.js')) { res.setHeader('Content-Type', 'application/javascript'); return res.end(`window.__chandraWeather && window.__chandraWeather(${JSON.stringify(weather)});`); }
    res.setHeader('Content-Type', 'text/html'); res.end(html);
  };
}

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

test('wall probe waits for collision on slow renderers and reports an unverified timeout', async () => {
  const { probeCityWall } = await import('../server/media/world-builder.js');
  let steps = 0;
  const setup = blockedAt => ({
    aim: async () => 17.4,
    read: async () => ({ x: steps * 4, z: 0, blocked: steps >= blockedAt ? 1 : 0 }),
    press: async () => { steps++; },
    wait: async () => {},
    maxAttempts: 6,
  });
  const slow = await probeCityWall(setup(5));
  assert.equal(steps, 5);
  assert.equal(slow.walls, true);
  assert.equal(slow.problem, null);
  steps = 0;
  const missed = await probeCityWall(setup(Infinity));
  assert.equal(steps, 6);
  assert.equal(missed.walls, false);
  assert.equal(missed.distanceMoved, 24);
  assert.equal(missed.problem, 'could not verify a wall collision after running 24.0 m toward a wall initially 17.4 m away');
  steps = 0;
  const absent = await probeCityWall({ ...setup(1), aim: async () => null });
  assert.equal(absent.walls, false);
  assert.equal(absent.problem, 'no suitable building wall was found for the collision check');
  assert.equal(steps, 0);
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
  const server = createServer(sitePage(html));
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
  const server = createServer(sitePage(html));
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

test('living streets: lights at a real crossroads, cars stop at red and queue, people wait at the kerb', async t => {
  const { cityPage, cityWalkCheck } = await import('../server/media/world-builder.js');
  const block = (x, z, w, d, h) => ({ ring: [[x, z], [x + w, z], [x + w, z + d], [x, z + d]], h, kind: 'building' });
  // two streets crossing at a shared point (0, 0): one junction with four arms, a 3 s green so the cycle turns quickly
  const city = { radiusM: 150, lightGreen: 3,
    buildings: [block(12, -40, 25, 25, 15), block(-37, -40, 25, 25, 12), block(12, 15, 25, 25, 9), block(-37, 15, 25, 25, 18)],
    roads: [{ line: [[-140, 0], [0, 0], [140, 0]], w: 12, major: true, path: false }, { line: [[0, -140], [0, 0], [0, 140]], w: 10, major: false, path: false }],
    green: [], water: [], signs: [{ name: 'Corner Shop', cat: 'shop', x: 14, z: 10 }],
    start: { x: -60, z: 9, yaw: Math.PI / 2 }, stats: { buildings: 4, mappedHeights: 4, estimatedHeights: 0, signs: 1, roads: 2, green: 0, water: 0, tiles: 0 } };
  const html = cityPage({ name: 'Crossroads', summary: 'A test junction.', city });
  const server = createServer(sitePage(html));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const r = await cityWalkCheck(`http://127.0.0.1:${server.address().port}/`, { minBuildings: 4 });
  assert.deepEqual(r.problems, [], JSON.stringify(r));
  assert.equal(r.lights, 1, 'one junction gets lights');
  assert.ok(r.redStopSeconds > 0, `cars stopped at red: ${r.redStopSeconds} s`);
  assert.ok(r.waitSeconds > 0, `people waited at the kerb: ${r.waitSeconds} s`);
  const { closeBrowser } = await import('../server/media/page-builder.js');
  await closeBrowser();
});

test('junctions are found by geometry: a crossing without a shared vertex, a T; a bend gets no light', () => {
  const T = kit().makeTraffic([
    { line: [[-140, 0], [140, 0]], w: 12, major: true, path: false },        // two straight streets crossing at (0, 0)
    { line: [[0, -140], [0, 140]], w: 10, major: false, path: false },       // with no vertex there (simplified lines)
    { line: [[80, 0], [80, 120]], w: 8, path: false },                       // a T on the first street
    { line: [[-100, -100], [-60, -100]], w: 8, path: false }, { line: [[-60, -100], [-60, -60]], w: 8, path: false },   // a bend
  ], [], 1, { x: 0, z: 0 }, () => 0, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(T.junctions.map(j => [Math.round(j.x), Math.round(j.z), j.arms.length]))), [[0, 0, 4], [80, 0, 3]]);
  for (let i = 0; i < 600; i++) T.update(0.05, null, null);
  assert.ok(T.redStopSeconds > 0, 'cars stopped at red');
  assert.ok(T.waitSeconds > 0, 'people waited to cross');
});

test('live weather: a thunderstorm forecast brings rain with the wind, lightning, fog and the alert; clear weather none', async t => {
  const { cityPage } = await import('../server/media/world-builder.js');
  const { withBrowserPage, closeBrowser } = await import('../server/media/page-builder.js');
  const block = (x, z, w, d, h) => ({ ring: [[x, z], [x + w, z], [x + w, z + d], [x, z + d]], h, kind: 'building' });
  const city = { radiusM: 150, buildings: [block(-10, -40, 20, 20, 25), block(20, 10, 15, 15, 12)],
    roads: [{ line: [[-120, 0], [120, 0]], w: 10, major: true, path: false }], green: [], water: [], signs: [], start: { x: 0, z: 0, yaw: 0 },
    stats: { buildings: 2, mappedHeights: 2, estimatedHeights: 0, signs: 0, roads: 1, green: 0, water: 0, tiles: 0 } };
  const html = cityPage({ name: 'Storm Street', summary: 'A test street.', city });
  const storm = { available: true, place: 'Testville, CA', now: { shortForecast: 'Showers And Thunderstorms', temperature: 54, unit: 'F', isDaytime: false, pop: 90, windSpeed: '20 mph', windDirection: 'SW', windMps: 8.9, windFromDeg: 225 },
    alerts: [{ event: 'Severe Thunderstorm Warning', severity: 'Severe' }] };
  const servers = [];
  const serve = async w => { const sv = createServer(sitePage(html, w)); await new Promise(r => sv.listen(0, '127.0.0.1', r)); servers.push(sv); return `http://127.0.0.1:${sv.address().port}/`; };
  t.after(async () => { for (const sv of servers) await new Promise(r => sv.close(r)); await closeBrowser(); });
  const read = url => withBrowserPage(async page => {
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(url, { waitUntil: 'load', timeout: 30_000 });
    await new Promise(r => setTimeout(r, 2500));
    return { st: await page.evaluate(() => window.__chandraCity.state()), wx: await page.evaluate(() => document.getElementById('wx').textContent), errors };
  });
  const s = await read(await serve(storm));
  assert.deepEqual(s.errors, []);
  assert.equal(s.st.glError, null);
  assert.equal(s.st.weather.available, true);
  assert.ok(s.st.weather.rain > 0.5 && s.st.weather.thunder && s.st.weather.night === 1, JSON.stringify(s.st.weather));
  assert.ok(s.st.precipDrawn > 300, `rain streaks drawn: ${s.st.precipDrawn}`);
  assert.ok(s.st.weather.windX > 0 && s.st.weather.windZ < 0, 'a south-west wind blows the rain north-east');
  assert.match(s.wx, /Showers And Thunderstorms · 54°F · wind 20 mph SW/);
  assert.match(s.wx, /Severe Thunderstorm Warning/);
  const c = await read(await serve({ available: true, now: { shortForecast: 'Sunny', temperature: 70, unit: 'F', isDaytime: true, pop: 0, windSpeed: '5 mph', windDirection: 'W', windMps: 2.2, windFromDeg: 270 }, alerts: [] }));
  assert.equal(c.st.precipDrawn, 0, 'no rain on a sunny day');
  assert.equal(c.st.weather.thunder, false);
  const none = await read(await serve({ available: false, reason: 'outside the US' }));
  assert.equal(none.st.weather.available, false); assert.equal(none.wx, '', 'no weather line when none is known');
});

test('a tuned plan drives the lights it matches, with exactly the simulator\'s timing; the rest keep theirs', async () => {
  const { signalPlan, lightAt } = await import('../server/media/traffic-lab.js');
  const roads = [{ line: [[-140, 0], [140, 0]], w: 12, major: true, path: false }, { line: [[0, -140], [0, 140]], w: 10, path: false }, { line: [[80, 0], [80, 120]], w: 8, path: false }];
  const code = { g: 'green', y: 'amber', r: 'red' };
  for (const [axis, phase0Along] of [[0, 'x'], [Math.PI / 2, 'z']]) {
    const T = kit().makeTraffic(roads, [], 1, { x: 0, z: 0 }, () => 0, 3);
    const n = T.applyPlan([{ x: 3, z: -2, axis, cycle: 45, split: 0.7, offset: 5 }]);
    assert.equal(n, 1, 'only the junction within 20 m follows the plan');
    const j = T.junctions.find(q => Math.abs(q.x) < 1), other = T.junctions.find(q => Math.abs(q.x - 80) < 1);
    assert.ok(j.plan && !other.plan);
    // which of the page's axes runs along x
    const axX = j.arms.find(a => Math.abs(Math.sin(a.ang)) < 0.1).axis;
    const pageAxisOfPhase0 = phase0Along === 'x' ? axX : 1 - axX;
    const sig = signalPlan({ cycle: 45, split: 0.7, amber: 3, allRed: 1 });
    for (let t = 0; t < 90; t += 0.5) {
      assert.equal(code[T.lightAtTime(j, pageAxisOfPhase0, t)], lightAt(sig, 0, t + 5), `phase 0 at t=${t}`);
      assert.equal(code[T.lightAtTime(j, 1 - pageAxisOfPhase0, t)], lightAt(sig, 1, t + 5), `phase 1 at t=${t}`);
    }
    T.applyPlan([]);
    assert.ok(!j.plan, 'an empty plan puts the fixed timing back');
  }
});

test('the page loads signals.js, applies the plan and says so', async t => {
  const { cityPage } = await import('../server/media/world-builder.js');
  const { withBrowserPage, closeBrowser } = await import('../server/media/page-builder.js');
  const block = (x, z, w, d, h) => ({ ring: [[x, z], [x + w, z], [x + w, z + d], [x, z + d]], h, kind: 'building' });
  const city = { radiusM: 150, buildings: [block(20, 20, 20, 20, 25), block(-40, -40, 15, 15, 12)],
    roads: [{ line: [[-120, 0], [120, 0]], w: 10, major: true, path: false }, { line: [[0, -120], [0, 120]], w: 10, path: false }], green: [], water: [], signs: [], start: { x: 0, z: 30, yaw: 0 },
    stats: { buildings: 2, mappedHeights: 2, estimatedHeights: 0, signs: 0, roads: 2, green: 0, water: 0, tiles: 0 } };
  const html = cityPage({ name: 'Signal Street', summary: 'A test crossing.', city });
  const plan = { available: true, tuningId: 'tt-test', holdout: { before: 32.3, after: 17.6 }, lights: [{ x: 1, z: 1, axis: 0, cycle: 45, split: 0.6, offset: 0 }] };
  const sv = createServer(sitePage(html, undefined, plan)); await new Promise(r => sv.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => sv.close(r)); await closeBrowser(); });
  const seen = await withBrowserPage(async page => {
    await page.goto(`http://127.0.0.1:${sv.address().port}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__chandraCity && window.__chandraCity.state().signals && window.__chandraCity.state().signals.tuned > 0, { timeout: 15000 });
    return page.evaluate(() => ({ s: window.__chandraCity.state().signals, text: document.getElementById('sig').textContent }));
  });
  assert.equal(seen.s.tuned, 1);
  assert.equal(seen.s.tuningId, 'tt-test');
  assert.match(seen.text, /1 of 1 on the plan Chandra tuned.*32\.3 → 17\.6/);
});
