import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';

// the component is a browser script; run it in Node with a bare global, as the page would
const src = readFileSync(new URL('../server/media/page-kit/terrain.js', import.meta.url), 'utf8');
const g = {}; new Function('globalThis', 'window', src)(g, undefined);
const T = g.ChandraTerrain;

test('the terrain is deterministic and honours the water share', () => {
  const spec = { seed: 11, water: 0.3, rugged: 0.5, island: true, landmarks: [{ name: 'Hill', kind: 'peak', x: 0.3, z: -0.2 }] };
  const a = T.generate(spec), b = T.generate(spec);
  assert.deepEqual(Buffer.from(a.h), Buffer.from(b.h));
  for (const water of [0.15, 0.3, 0.5]) {
    const w = T.generate({ ...spec, water });
    let under = 0; for (const v of w.h) if (v <= w.water * 255) under++;
    assert.ok(Math.abs(under / w.h.length - water) < 0.02, `asked ${water}, got ${(under / w.h.length).toFixed(3)}`);
  }
  // a named peak raises the land where it stands
  const flat = T.generate({ ...spec, landmarks: [] }), N = a.size, at = (w, x, z) => w.h[Math.round((z * 0.42 + 0.5) * N) * N + Math.round((x * 0.42 + 0.5) * N)];
  assert.ok(at(a, 0.3, -0.2) > at(flat, 0.3, -0.2), 'the peak is higher than the same spot without it');
});

test('a world spec is clamped, and a real place gets no invented landmarks', async () => {
  const { checkWorldSpec, nameGrounded, placeOf } = await import('../server/media/world-builder.js');
  const facts = 'The Isle of Skye is the largest island in the Inner Hebrides. The Cuillin hills and the Old Man of Storr are on it; Portree is its main town.';
  const raw = JSON.stringify({ name: 'Skye', elevation: 9, water: -1, sky: ['#123456', 'blue'], palette: { water: '#2255aa', ground: 'green' },
    landmarks: [{ name: 'Old Man of Storr', kind: 'peak', x: 0.2, z: 0.1 }, { name: 'Dunvegan Castle', kind: 'tower', x: -0.4, z: 0.3 }, { name: 'the old harbour', kind: 'dock', x: 0.21, z: 0.12 }] });
  const r = checkWorldSpec(raw, { facts, request: 'a walkable world of the Isle of Skye' });
  assert.equal(r.ok, true);
  assert.equal(r.spec.elevation, 2); assert.equal(r.spec.water, 0);
  assert.deepEqual(r.spec.sky, ['#7fb6ff', '#dfefff']);
  assert.deepEqual(r.spec.landmarks.map(l => l.name), ['Old Man of Storr', 'the old harbour'], 'Dunvegan Castle is not in the facts');
  assert.equal(r.spec.landmarks[1].kind, 'plaza', 'a harbour is drawn as what its name says, whatever kind was given');
  assert.ok(Math.hypot(r.spec.landmarks[0].x - r.spec.landmarks[1].x, r.spec.landmarks[0].z - r.spec.landmarks[1].z) >= 0.2, 'two landmarks on one spot are pushed apart');
  assert.equal(nameGrounded('Portree', facts, ''), true);
  assert.equal(nameGrounded('Talisker Distillery', facts, ''), false);
  assert.equal(placeOf('a walkable world of the Isle of Skye'), 'Isle Skye');
  assert.equal(checkWorldSpec('no json here').ok, false);
});

// a passage in the shape of the real Isle of Skye article: the Cuillin is named only well past the opening
const SKYE = `The Isle of Skye is the largest island in the Inner Hebrides of Scotland. Portree is its main town.
History. The island has been occupied since the Mesolithic. Dunvegan Castle has been the seat of the clan MacLeod. Armadale Castle stands in the south.
Geography. The island's mountains are dominated by the Cuillin hills, a range of gabbro peaks. Beyond Loch Snizort lies the Trotternish ridge, where the Old Man of Storr stands. The Old Man of Storr is a famous rock pinnacle.
Transport. The Skye Bridge opened in 1995; before the Skye Bridge, ferries crossed from Kyle of Lochalsh. The National Park Service has no office here. The Isle of Skye Music Festival is held each year. An Iron Age hill fort stands at Dun Ringill.
The Island has a varied coast; the Loch is deep.`;

test('real place names come from the whole article by rule, and a landmark is grounded by its name and kind', async () => {
  const { placeNames, nameGrounded, kindFor, strictKind, topUpLandmarks, freeSpots, MIN_LANDMARKS, LANDMARK_KINDS } = await import('../server/media/world-builder.js');
  const places = placeNames(SKYE, { exclude: 'Isle Skye' });
  const names = places.map(p => p.name);
  for (const n of ['Skye Bridge', 'Old Man of Storr', 'Cuillin', 'Dunvegan Castle', 'Armadale Castle', 'Loch Snizort']) assert.ok(names.includes(n), `${n} is found (${names.join('; ')})`);
  for (const junk of ['Beyond Loch Snizort', 'National Park Service', 'Isle of Skye Music', 'Iron Age', 'Island', 'Loch']) assert.ok(!names.includes(junk), `${junk} is not a place name`);
  assert.equal(places.find(p => p.name === 'Cuillin').kind, 'peak', 'the word after a name says what it is');
  assert.equal(places.find(p => p.name === 'Loch Snizort').kind, null, 'a loch is real but not drawable');
  for (let i = 1; i < places.length; i++) assert.ok(places[i - 1].count >= places[i].count, 'most mentioned first');
  // grounding: the whole phrase, or its own words with a known place of the same kind
  assert.equal(nameGrounded('Cuillin Peaks', SKYE, '', places), true, 'the Cuillin hills are peaks');
  assert.equal(nameGrounded('Portree Castle', SKYE, '', places), false, 'Portree is real, a castle at Portree is not');
  assert.equal(nameGrounded('Clan MacLeod Stone', SKYE, '', places), false);
  assert.equal(nameGrounded('Dunvegan Castle', SKYE, '', places), true);
  const { checkWorldSpec } = await import('../server/media/world-builder.js');
  const cuillin = checkWorldSpec({ name: 'Skye', landmarks: [{ name: 'Cuillin', kind: 'tower', x: 0, z: 0 }] }, { facts: SKYE, request: '', places }).spec.landmarks[0];
  assert.equal(cuillin.kind, 'peak', 'checkWorldSpec takes the kind from the article');
  // kinds by name
  assert.equal(kindFor('Glass Spire', 'tower'), 'spire');
  assert.equal(kindFor('Canyon Gate', 'peak'), 'arch');
  assert.equal(kindFor('Neist Point Lighthouse', 'tower'), 'lighthouse');
  assert.equal(kindFor('Neist Point', 'lighthouse'), 'lighthouse', 'a weak word gives way to the kind the writer chose');
  assert.equal(kindFor('Calton Hill', 'monument'), 'monument', 'Calton Hill carries the National Monument');
  assert.equal(kindFor('Neist Point', 'dock'), 'peak', 'with no valid kind given, the weak word still says something');
  assert.equal(kindFor('Calton Hill', 'plaza'), 'peak', 'a flat square is a worse picture of a hill than a peak (seen live)');
  assert.equal(kindFor('Edinburgh Castle', 'peak'), 'castle', 'a strong word still decides');
  assert.equal(kindFor('the sunken ruins', 'dock'), 'ruin');
  assert.equal(kindFor('Whatever', 'dock'), 'tower');
  assert.equal(kindFor('Cuillin', 'tower', 'peak'), 'peak', 'the article ("the Cuillin hills") outranks the writer (seen live)');
  assert.equal(strictKind('Mono Lake'), null);
  for (const k of LANDMARK_KINDS) assert.ok(T.SHAPES.includes(k), `the renderer can draw ${k}`);
  // a real place left with one landmark is topped up from its article's drawable names, spread apart
  const spec = { landmarks: [{ name: 'Old Man of Storr', kind: 'peak', x: 0, z: 0 }], start: { x: 0, z: 0.6 } }, fixes = [];
  topUpLandmarks(spec, places, fixes);
  assert.equal(spec.landmarks.length, MIN_LANDMARKS);
  const expected = places.filter(p => p.kind && p.name !== 'Old Man of Storr').slice(0, 2);
  assert.deepEqual(spec.landmarks.slice(1).map(l => l.name), expected.map(p => p.name), 'the most-mentioned drawable names not already used');
  assert.ok(spec.landmarks.slice(1).every(l => l.kind === places.find(p => p.name === l.name).kind));
  assert.ok(!spec.landmarks.some(l => l.name === 'Loch Snizort'), 'an undrawable loch is never added');
  assert.match(fixes.join(' '), /added from the article/);
  for (let i = 0; i < spec.landmarks.length; i++) for (let j = 0; j < i; j++)
    assert.ok(Math.hypot(spec.landmarks[i].x - spec.landmarks[j].x, spec.landmarks[i].z - spec.landmarks[j].z) > 0.35, 'added landmarks stand apart');
  assert.equal(freeSpots([], 3).length, 3);
});

test('every landmark kind draws a recognisable shape', () => {
  const profile = k => Array.from({ length: 50 }, (_, i) => T.shape(k, (i + 0.5) / 50));
  const seen = new Set();
  for (const k of T.SHAPES) {
    const cols = profile(k), filled = cols.filter(Boolean);
    assert.ok(filled.length >= 5 && filled.length <= 50, `${k} fills ${filled.length} of 50 columns`);
    assert.ok(filled.every(s => s[0] >= 0 && s[1] <= 1.0001 && s[1] > s[0]), `${k} spans stay inside the sprite`);
    assert.ok(Math.max(...filled.map(s => s[1])) > 0.15, `${k} has height`);
    const sig = cols.map(s => (s ? `${s[0].toFixed(2)}-${s[1].toFixed(2)}` : '_')).join('|');
    assert.ok(!seen.has(sig), `${k} looks different from the others`); seen.add(sig);
  }
  // sized against the walker, not the mountains: a castle in a tall world was ~53 units high, a wall over the sky
  for (const elev of [0.3, 1, 2]) {
    const h = T.landmarkHeight(elev);
    assert.ok(h >= 2.5 * T.EYE && h <= 5 * T.EYE, `at elevation ${elev} a landmark is ${h.toFixed(1)} units, ${(h / T.EYE).toFixed(1)} eye-heights`);
  }
  // the arch is open underneath in the middle, a tower is not
  assert.ok(T.shape('arch', 0.5)[0] > 0.3);
  assert.equal(T.shape('tower', 0.5)[0], 0);
});

test('a picture world gets its own summits as landmarks, apart and on the map', async () => {
  const { pictureSummits } = await import('../server/media/world-builder.js');
  const size = 64, h = new Uint8Array(size * size);
  const bump = (cx, cy, top) => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) h[y * size + x] = Math.max(h[y * size + x], Math.round(top * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / 40))); };
  bump(20, 22, 250); bump(44, 40, 200); bump(21, 24, 240);
  const s = pictureSummits(h, size);
  assert.equal(s.length, 2, 'two separate summits, the one beside the highest is not a second');
  assert.deepEqual(s.map(l => l.name), ['The high ground', 'The second summit']);
  assert.ok(s.every(l => Math.abs(l.x) <= 1 && Math.abs(l.z) <= 1 && l.kind === 'peak'));
  assert.ok(s[0].x < 0 && s[1].x > 0, 'positions follow the picture');
  assert.equal(pictureSummits(new Uint8Array(size * size), size).length, 0, 'a flat picture has no summit');
});

test('a picture becomes a height map: bright is high, dark is low', async () => {
  const sharp = (await import('sharp')).default;
  const { worldFromPicture } = await import('../server/media/world-builder.js');
  const w = 64, h = 64, rgb = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = Math.round((x / (w - 1)) * 255); rgb.fill(v, (y * w + x) * 3, (y * w + x) * 3 + 3); }
  const png = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const d = await worldFromPicture(png, { size: 64 });
  const heights = Buffer.from(d.heights, 'base64');
  assert.equal(heights.length, 64 * 64);
  assert.ok(heights[32 * 64 + 60] > heights[32 * 64 + 4] + 150, 'the bright side is high');
  const world = T.generate({ data: d, water: 0 });
  assert.equal(world.size, 64);
  assert.equal(d.skyShare, 0, 'a pale band running to the bottom is ground, not sky');
});

test('a summit is a cairn of stone courses, not a pole with a pennant', () => {
  const top = u => (T.shape('peak', u) || [0, 0])[1];
  assert.ok(top(0.5) > 0.95 && top(0.5) <= 1, 'it rises to a point in the middle');
  assert.ok(top(0.3) > 0.25 && top(0.3) < top(0.5), 'it is broad at the base, not one thin pole');
  assert.ok(top(0.12) > 0 && top(0.12) < top(0.3), 'each course is narrower than the one below');
  for (let u = 0.1; u < 0.9; u += 0.02) assert.equal(T.shape('peak', u)[0], 0, 'stones stand on the ground: no flag hanging in the air');
  assert.ok(Math.abs(top(0.35) - top(0.65)) < 1e-9, 'symmetrical');
});

test('landmarks of a real place stand at their real coordinates, north up', async () => {
  const { placeGeographically } = await import('../server/media/geo-terrain.js');
  const coords = { 'Skye Bridge': { lat: 57.27958, lon: -5.73972 }, 'Dunvegan Castle': { lat: 57.448, lon: -6.59 }, 'The Storr': { lat: 57.50669, lon: -6.18368 },
    Cuillin: { lat: 57.2, lon: -6.2 }, Portree: { lat: 57.4125, lon: -6.1942 }, Glasgow: { lat: 55.86, lon: -4.25 } };
  const lms = ['Skye Bridge', 'Dunvegan Castle', 'The Storr', 'Cuillin', 'Portree', 'Glasgow', 'Fairy Glen'].map(name => ({ name, kind: 'tower', x: 0, z: 0 }));
  const g = placeGeographically(lms, coords, { lat: 57.3, lon: -6.35 });
  const at = n => g.landmarks.find(l => l.name === n);
  assert.ok(at('Skye Bridge').x > 0.6, 'the bridge is at the east end');
  assert.ok(at('Dunvegan Castle').x < -0.2, 'Dunvegan is in the west');
  assert.ok(at('The Storr').z < at('Portree').z && at('Portree').z < at('Cuillin').z, 'north to south: Storr, Portree, Cuillin');
  assert.deepEqual(g.outside, ['Glasgow'], 'a city 200 km off is left out, not used to shrink the map');
  assert.deepEqual(g.unplaced, ['Fairy Glen'], 'a name with no coordinates is reported');
  assert.ok(g.landmarks.every(l => Math.abs(l.x) <= 1 && Math.abs(l.z) <= 1 && l.geo));
  assert.ok(g.halfKm > 30 && g.halfKm < 60, `the area is island-sized (${g.halfKm} km)`);
  assert.equal(placeGeographically(lms, { Portree: coords.Portree }), null, 'one real point is not a real map');
});

test('real elevation becomes ground whose coast is the real coast', async () => {
  const sharp = (await import('sharp')).default;
  const { realElevation, heightsFromElevation, ontoLand } = await import('../server/media/geo-terrain.js');
  // stand-in tiles: sea (−80 m) west of 0° longitude, land rising east of it
  let calls = 0;
  const fetchImpl = async url => {
    calls++;
    const [, z, x] = url.match(/terrarium\/(\d+)\/(\d+)\/\d+\.png$/).map(Number);
    const px = Buffer.alloc(256 * 256 * 3);
    for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
      const lon = ((x + i / 256) / 2 ** z) * 360 - 180, m = lon < 0 ? -80 : 40 + lon * 400, v = m + 32768;
      px.set([Math.floor(v / 256), Math.floor(v % 256), Math.round((v % 1) * 256)], (j * 256 + i) * 3);
    }
    return new Response(new Uint8Array(await sharp(px, { raw: { width: 256, height: 256, channels: 3 } }).png().toBuffer()));   // a bare Buffer is sent as text
  };
  const e = await realElevation({ centre: { lat: 10.123, lon: 0.0001 }, halfKm: 8 }, { size: 64, fetchImpl });
  assert.ok(calls >= 1 && calls <= 16);
  assert.ok(e.elev[32 * 64 + 5] < 0 && e.elev[32 * 64 + 58] > 0, 'west is sea, east is land');
  const hh = heightsFromElevation(e.elev);
  assert.ok(hh.seaShare > 0.4 && hh.seaShare < 0.6, `about half is sea (${hh.seaShare})`);
  const world = T.generate({ data: { size: 64, heights: hh.heights.toString('base64') }, water: hh.seaShare });
  const wl = world.water * 255;
  assert.ok(world.h[32 * 64 + 5] <= wl && world.h[32 * 64 + 58] > wl, "the renderer's water line falls on the real coast");
  const fixes = [], moved = ontoLand([{ name: 'Pier', x: -0.06, z: 0 }], e.elev, 64, fixes);
  assert.ok(moved[0].x > -0.06 && fixes.length === 1, 'a landmark in the sea is moved onto the nearest land');
});

test('a picture with measured depth becomes the scene it shows, seen from where the camera stood', async () => {
  const { depthToTerrain, distanceOf } = await import('../server/media/picture-depth.js');
  // a level camera over flat ground: rows below the horizon are ground at distance ∝ 1/(row − horizon); a tower stands
  // in the middle distance, filling a few columns above the horizon at one depth; above that is sky
  const w = 96, h = 64, hor = 32, rgb = Buffer.alloc(w * h * 3), depth = new Float32Array(w * h), sky = new Uint8Array(w * h);
  // the tower at 4 of the scene's ~6.5 usable distance: ground nearer the horizon is as far as the sky and is left out with it
  const towerZ = 4, invOf = Z => Math.min(1, Math.max(0, (1 / Z - 0.06) / 0.94));   // the inverse of distanceOf
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, tower = x >= 40 && x <= 56 && y > 12;   // wide enough that its inside survives the depth-edge filter (a 5-px tower did not)
    if (tower && y <= hor + 4) { depth[i] = invOf(towerZ); rgb.set([200, 60, 60], i * 3); continue; }
    if (y <= hor) { sky[i] = 1; rgb.set([120, 170, 230], i * 3); continue; }
    depth[i] = invOf(Math.min(16, 40 / (y - hor))); rgb.set([70, 130, 60], i * 3);
  }
  assert.ok(Math.abs(distanceOf(invOf(towerZ)) - towerZ) < 1e-6, 'distanceOf and its inverse agree');
  const t = depthToTerrain(rgb, depth, w, h, { size: 64, sky });
  assert.ok(t && t.coverage > 0.05, `ground was placed (${t?.coverage})`);
  let top = 0, at = -1;
  for (let c = 0; c < 64 * 64; c++) if (t.heights[c] > top) { top = t.heights[c]; at = c; }
  const tx = at % 64, tz = Math.floor(at / 64);
  assert.ok(Math.abs(tx - 32) <= 4, `the tower stands in the middle of the map (column ${tx})`);
  assert.ok(tz > 8 && tz < 56, `…in the middle distance, not at the camera or the far edge (row ${tz})`);
  assert.ok(t.colours[at * 3] > 150 && t.colours[at * 3 + 1] < 110, 'its cell has the tower\'s colour, not the sky\'s or the grass\'s');
  const ground = t.heights[60 * 64 + 10];
  assert.ok(top > ground + 100, `the tower rises over the ground (${top} vs ${ground})`);
  assert.ok(t.start.z > 0.5, 'the walk starts near the camera, at the bottom of the map');
  assert.equal(depthToTerrain(rgb, depth, w, h, { size: 64, sky: new Uint8Array(w * h).fill(1) }), null, 'all sky: nothing to place');
  // a sky not drawn blue (the woodblock's stripes): with no colour sky given, depth alone keeps it out of the ground
  const { depthSkyMask } = await import('../server/media/picture-depth.js');
  const deep = depthSkyMask(depth, w, h);
  assert.ok(deep[2 * w + 10] && !deep[20 * w + 48] && !deep[60 * w + 10], 'sky by depth: the far top is sky, the tower and the near ground are not');
  const t2 = depthToTerrain(rgb, depth, w, h, { size: 64, sky: null });
  let top2 = 0, at2 = -1; for (let c = 0; c < 64 * 64; c++) if (t2.heights[c] > top2) { top2 = t2.heights[c]; at2 = c; }
  assert.equal(at2, at, 'the same tower stands in the same place without the colour sky');
});

test('real ground is coloured by height, slope, coast and snow line', async () => {
  const { colourRealGround, snowLineM } = await import('../server/media/geo-terrain.js');
  const N = 32, elev = new Float32Array(N * N);
  for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) elev[z * N + x] = x < 10 ? -60 + x : x < 12 ? 2 : (x - 12) * 120;   // sea, low shore, a slope to 2,280 m
  const px = (c, x, z = 16) => [...c.subarray((z * N + x) * 3, (z * N + x) * 3 + 3)];
  const low = colourRealGround(elev, N, { kmAcross: 30, lat: 57 }), high = colourRealGround(elev, N, { kmAcross: 30, lat: 10 });
  const [sr, , sb] = px(low, 2); assert.ok(sb > sr + 30, 'the sea is blue');
  const [br, bg, bb] = px(low, 10); assert.ok(br > 150 && bg > 140 && bb < br, 'low gentle land by the sea is a beach');
  const top57 = px(low, 31), top10 = px(high, 31);
  assert.ok(Math.min(...top57) > 200, `at 57° the 2,280 m top is above the snow line (${snowLineM(57)} m) and white`);
  assert.ok(Math.min(...top10) < 200, `at 10° the same top (snow line ${snowLineM(10)} m) is not`);
  const mid = px(low, 13); assert.ok(mid[1] > mid[2], 'lowland is green');
});

test('the sky of a picture is not high ground', async () => {
  const sharp = (await import('sharp')).default;
  const { worldFromPicture, skyMask } = await import('../server/media/world-builder.js');
  // blue sky with a bright white cloud over darker green hills
  const w = 64, rgb = Buffer.alloc(w * w * 3);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 3, cloud = Math.hypot(x - 40, y - 12) < 7;
    if (y < 30) rgb.set(cloud ? [250, 250, 252] : [110, 160, 230], o);
    else rgb.set([40 + (x % 32) * 3, 110 + (x % 32) * 3, 50], o);
  }
  const png = await sharp(rgb, { raw: { width: w, height: w, channels: 3 } }).png().toBuffer();
  const mask = skyMask(rgb, w, w);
  assert.ok(mask[12 * w + 40] && mask[5 * w + 5], 'the cloud is part of the sky, reached through the blue around it');
  assert.ok(!mask[50 * w + 20], 'the hills are not');
  const d = await worldFromPicture(png, { size: 64 }), h = Buffer.from(d.heights, 'base64');
  assert.ok(d.skyShare > 0.35 && d.skyShare < 0.6, `the sky share is measured (${d.skyShare})`);
  const land = [...h].filter((_, i) => i >= 34 * w).sort((a, b) => a - b);
  assert.ok(h[12 * w + 40] <= land[land.length >> 1], 'the bright cloud is no higher than the middle of the land');
  assert.ok(d.summits.every(s => (s.z * 0.42 + 0.5) * w > 30), 'every summit stands on the land, none in the sky');
});

test('a built world page opens in a real browser, shows land, walks on the ground and flies', async () => {
  const { worldPage, walkCheck, checkWorldSpec } = await import('../server/media/world-builder.js');
  // the start is far from the landmarks and faces away from them: the page must turn (or move) to show one
  const spec = checkWorldSpec({ name: 'Test Valley', summary: 'Hills and a lake.', seed: 3, water: 0.25, rugged: 0.5, landmarks: [
    { name: 'Watch tower', kind: 'tower', x: 0, z: -0.3 }, { name: 'Grey Castle', kind: 'castle', x: -0.6, z: -0.5 }, { name: 'Glass Spire', kind: 'tower', x: 0.6, z: -0.6 }], start: { x: 0, z: 0.9 } }).spec;
  const dir = join(process.env.CHANDRA_DATA_DIR || '.', 'world-test');
  mkdirSync(dir, { recursive: true });
  const html = worldPage(spec);
  writeFileSync(join(dir, 'index.html'), html);
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'"); res.end(html); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const r = await walkCheck(`http://127.0.0.1:${server.address().port}/`, { landmarks: spec.landmarks.length });
    assert.equal(r.ok, true, r.problems.join('; '));
    assert.ok(r.landmarksAtStart.length >= 1, 'a landmark is in sight at the start');
    assert.ok(r.landInFirstView >= 0.1 && r.landInFirstView <= 0.85, `land in view ${r.landInFirstView}: neither open sky nor a wall of ground`);
    assert.ok(Math.abs(r.eyeAboveGround - 5.5) < 2);
    assert.ok(r.flewTo > 20);
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
});

after(async () => { const { closeBrowser } = await import('../server/media/page-builder.js'); await closeBrowser(); });

test('a world request that names a street address is recognised as one ("3d" is not a house number)', async () => {
  const { addressInRequest } = await import('../server/media/world-builder.js');
  assert.deepEqual(addressInRequest('build a 3d map of 100 grand ave oakland california 95612'), { number: '100', street: 'grand ave', town: 'oakland', region: 'California' });
  assert.deepEqual(addressInRequest('creade a 3d map for 100 Grand Ave, Oakland, California 94612'), { number: '100', street: 'Grand Ave', town: 'Oakland', region: 'California' });
  assert.equal(addressInRequest('a walkable world of the Isle of Skye'), null);
  assert.equal(addressInRequest('make 3 worlds of Edinburgh'), null);
});
