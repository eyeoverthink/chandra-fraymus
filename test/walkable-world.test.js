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
