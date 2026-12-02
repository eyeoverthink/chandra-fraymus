import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { zxyToTileId, parseDirectory, findEntry, parseHeader, openPmtiles, decodeMvt, decodeGeometry, lonLatToTile, tileToLonLat } from '../server/media/pmtiles-reader.js';
import { COVER, coverClass, fillPolygon, matchMapName, archiveFor, frameOf, detailZoom, mapsConfig } from '../server/media/map-ground.js';
import { colourRealGround } from '../server/media/geo-terrain.js';

// ── tiny encoders (only for building fixtures) ──
const vint = n => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; o.push(b); } while (n); return o; };
const zig = n => (n < 0 ? -2 * n - 1 : 2 * n);
const field = (f, wire, bytes) => [...vint(f * 8 + wire), ...(wire === 2 ? vint(bytes.length) : []), ...bytes];
const str = s => [...Buffer.from(s, 'utf8')];

test('tile ids follow the PMTiles spec: zoom levels in order, Hilbert within a level', () => {
  assert.equal(zxyToTileId(0, 0, 0), 0);
  assert.deepEqual([[0, 0], [0, 1], [1, 1], [1, 0]].map(([x, y]) => zxyToTileId(1, x, y)), [1, 2, 3, 4]);
  assert.equal(zxyToTileId(2, 0, 0), 5);
  const ids = new Set(); for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) ids.add(zxyToTileId(3, x, y));
  assert.equal(ids.size, 64); assert.equal(Math.min(...ids), 21); assert.equal(Math.max(...ids), 84);
  assert.throws(() => zxyToTileId(1, 2, 0), /outside/);
});

test('a directory round-trips and finds tiles inside runs and leaf pointers', () => {
  const entries = [{ tileId: 5, runLength: 1, length: 10, offset: 0 }, { tileId: 6, runLength: 3, length: 7, offset: 10 }, { tileId: 30, runLength: 0, length: 50, offset: 0 }];
  const bytes = [...vint(3), ...vint(5), ...vint(1), ...vint(24), ...vint(1), ...vint(3), ...vint(0), ...vint(10), ...vint(7), ...vint(50), ...vint(1), ...vint(0), ...vint(1)];
  const d = parseDirectory(Buffer.from(bytes));
  assert.deepEqual(d, entries);
  assert.equal(findEntry(d, 7).offset, 10, 'inside the run of 3');
  assert.equal(findEntry(d, 9), null, 'past the run');
  assert.equal(findEntry(d, 99).runLength, 0, 'a leaf directory covers the rest');
});

test('an archive is read through byte ranges: header, root directory, one gzip tile', async () => {
  const tileBytes = gzipSync(Buffer.from('hello tile'));
  const root = gzipSync(Buffer.from([...vint(1), ...vint(zxyToTileId(1, 1, 0)), ...vint(1), ...vint(tileBytes.length), ...vint(1)]));
  const h = Buffer.alloc(127); h.write('PMTiles', 0, 'latin1'); h[7] = 3;
  const rootOff = 127, dataOff = rootOff + root.length;
  h.writeBigUInt64LE(BigInt(rootOff), 8); h.writeBigUInt64LE(BigInt(root.length), 16); h.writeBigUInt64LE(BigInt(dataOff), 56);
  h[97] = 2; h[98] = 2; h[99] = 1; h[100] = 0; h[101] = 1;
  for (const [o, v] of [[102, -8.2], [106, 49.9], [110, 1.8], [114, 60.9]]) h.writeInt32LE(Math.round(v * 1e7), o);
  const file = Buffer.concat([h, root, tileBytes]);
  const calls = [];
  const a = openPmtiles('mem://x', { fetchRange: async (o, l) => { calls.push([o, l]); return file.subarray(o, o + l); } });
  assert.equal(parseHeader(file).bounds.north, 60.9);
  assert.equal((await a.tile(1, 1, 0)).toString(), 'hello tile');
  assert.equal(await a.tile(1, 0, 0), null);
  assert.equal(await a.tile(5, 0, 0), null, 'beyond the archive\'s zooms');
  assert.ok(calls.every(([o, l]) => l < file.length), 'never the whole file');
});

test('a vector tile decodes: layer, keys and values, polygon rings closed, points', () => {
  assert.deepEqual(decodeGeometry([9, zig(2), zig(3), 18, zig(4), zig(0), zig(0), zig(4), 15]), [[[2, 3], [6, 3], [6, 7], [2, 3]]]);
  const value = s => field(4, 2, field(1, 2, str(s)));
  const poly = field(2, 2, [...field(2, 2, [0, 0]), ...field(3, 0, [3]), ...field(4, 2, [9, zig(0), zig(0), 26, zig(10), zig(0), zig(0), zig(10), zig(-10), zig(0), 15])]);
  const pt = field(2, 2, [...field(2, 2, [1, 1]), ...field(3, 0, [1]), ...field(4, 2, [9, zig(5), zig(5)])]);
  const layer = (name, feats, keys, vals) => field(3, 2, [...field(15, 0, [2]), ...field(1, 2, str(name)), ...feats.flat(), ...keys.map(k => field(3, 2, str(k))).flat(), ...vals.flat(), ...field(5, 0, vint(4096))]);
  const buf = Buffer.from([...layer('landuse', [poly], ['kind'], [value('wood')]), ...layer('places', [pt], ['kind', 'name'], [value('x'), value('Old Town')])]);
  const L = decodeMvt(buf);
  assert.equal(L.landuse.features[0].type, 'polygon');
  assert.equal(L.landuse.features[0].props.kind, 'wood');
  assert.equal(L.landuse.features[0].parts[0].length, 5);
  assert.equal(L.places.features[0].props.name, 'Old Town');
  assert.deepEqual(Object.keys(decodeMvt(buf, { only: ['places'] })), ['places']);
});

test('tile maths round-trip', () => {
  const t = lonLatToTile(-3.19, 55.95, 14), back = tileToLonLat(t.x, t.y, 14);
  assert.ok(Math.abs(back.lon + 3.19) < 1e-9 && Math.abs(back.lat - 55.95) < 1e-9);
});

test('land cover: classes by kind, polygons filled even-odd (a hole stays empty), map names matched', () => {
  assert.equal(coverClass('landuse', 'wood'), COVER.FOREST);
  assert.equal(coverClass('landuse', 'residential'), COVER.URBAN);
  assert.equal(coverClass('water', 'lake'), COVER.WATER);
  assert.equal(coverClass('landuse', 'something_new'), COVER.NONE);
  const N = 20, out = new Uint8Array(N * N);
  fillPolygon(out, N, [[[2, 2], [18, 2], [18, 18], [2, 18], [2, 2]], [[8, 8], [12, 8], [12, 12], [8, 12], [8, 8]]], COVER.FOREST);
  assert.equal(out[5 * N + 5], COVER.FOREST); assert.equal(out[10 * N + 10], 0, 'hole'); assert.equal(out[0], 0);
  const names = [{ name: 'West Princes Street Gardens' }, { name: 'Old Town' }, { name: "Arthur's Seat" }, { name: 'Leith' }];
  assert.equal(matchMapName('Princes Street Gardens', names).name, 'West Princes Street Gardens');
  assert.equal(matchMapName('the old town', names).name, 'Old Town');
  assert.equal(matchMapName('Arthurs Seat', names).name, "Arthur's Seat");
  assert.equal(matchMapName('Town', names), null, 'one word only matches exactly');
  const ed = [...names, { name: "St Giles' Cathedral" }];
  assert.equal(matchMapName('Edinburgh Old Town Renewal', ed, { placeWords: ['Old Town, Edinburgh'] }), null, 'an organisation is not the neighbourhood');
  assert.equal(matchMapName("St Giles' Cathedral Edinburgh", ed, { placeWords: ['Old Town, Edinburgh'] }).name, "St Giles' Cathedral");
  assert.equal(matchMapName('Old Townhouse', ed), null, 'whole words only');
});

test('the right archive and zoom: the smallest detailed region, never more than 25 tiles', () => {
  const list = [
    { name: 'world.pmtiles', bounds: { west: -180, east: 180, south: -85, north: 85 }, maxZoom: 5 },
    { name: 'gb.pmtiles', bounds: { west: -8.2, east: 1.8, south: 49.9, north: 60.9 }, maxZoom: 15 },
    { name: 'europe.pmtiles', bounds: { west: -25, east: 45, south: 34, north: 72 }, maxZoom: 15 },
  ];
  assert.equal(archiveFor(list, 55.95, -3.19).name, 'gb.pmtiles');
  assert.equal(archiveFor(list, 48.85, 2.35).name, 'europe.pmtiles');
  assert.equal(archiveFor(list, -33.9, 151.2).name, 'world.pmtiles');
  for (const [lat, halfKm] of [[55.95, 2], [57.3, 45], [0, 150]]) {
    const f = frameOf({ centre: { lat, lon: 0 }, halfKm }, 256), z = detailZoom(f);
    assert.ok(z >= 7 && z <= 14, `zoom ${z}`);
  }
  assert.equal(mapsConfig({ NOMAD_KIWIX_URL: 'http://fraymus-home:8090' }).base, 'http://fraymus-home:8085');
  assert.equal(mapsConfig({ NOMAD_MAPS_URL: 'http://8.8.8.8:8085' }).ready, false);
});

test('ground colours follow the map: forest darker than town, inland water blue and flat, snow and coast unchanged', () => {
  const N = 8, elev = new Float32Array(N * N).fill(120), cover = new Uint8Array(N * N);
  cover.fill(COVER.FOREST, 0, 16); cover.fill(COVER.URBAN, 16, 32); cover.fill(COVER.WATER, 32, 40);
  const plain = colourRealGround(elev, N, { kmAcross: 2 }), map = colourRealGround(elev, N, { kmAcross: 2, cover });
  const rgb = (b, i) => [b[i * 3], b[i * 3 + 1], b[i * 3 + 2]], sum = c => c[0] + c[1] + c[2];
  assert.ok(sum(rgb(map, 3)) < sum(rgb(map, 19)), 'forest darker than town');
  assert.deepEqual(rgb(map, 35), [60, 108, 148]);
  assert.deepEqual(rgb(map, 60), rgb(plain, 60), 'no class: the height ramp as before');
});

test('roads: classes, strokes of the right width, a path never overwrites a road; roofs and roads coloured', async () => {
  const { ROAD, roadClass, strokeLine } = await import('../server/media/map-ground.js');
  assert.equal(roadClass('major_road'), ROAD.MAJOR); assert.equal(roadClass('path'), ROAD.PATH); assert.equal(roadClass('ferry'), ROAD.NONE);
  const N = 20, r = new Uint8Array(N * N);
  strokeLine(r, N, [[2, 10], [18, 10]], ROAD.MAJOR, 3);
  assert.equal(r[10 * N + 10], ROAD.MAJOR); assert.equal(r[11 * N + 10], ROAD.MAJOR); assert.equal(r[13 * N + 10], 0, 'three cells wide, not more');
  strokeLine(r, N, [[10, 2], [10, 18]], ROAD.PATH, 1);
  assert.equal(r[10 * N + 10], ROAD.MAJOR, 'the crossing keeps the road'); assert.equal(r[4 * N + 10], ROAD.PATH);
  const elev = new Float32Array(N * N).fill(50), built = new Float32Array(N * N); built[5 * N + 5] = 12;
  const c = colourRealGround(elev, N, { kmAcross: 1, roads: r, built });
  const rgb = i => [c[i * 3], c[i * 3 + 1], c[i * 3 + 2]], plain = colourRealGround(elev, N, { kmAcross: 1 });
  assert.notDeepEqual(rgb(10 * N + 3), [plain[(10 * N + 3) * 3], plain[(10 * N + 3) * 3 + 1], plain[(10 * N + 3) * 3 + 2]], 'a road is not grass');
  assert.notDeepEqual(rgb(5 * N + 5), rgb(5 * N + 6), 'a roof is not the ground beside it');
});

test('closing joins buildings one cell apart into a block, keeps a two-cell street open', async () => {
  const { closeBlocks } = await import('../server/media/map-ground.js');
  const N = 12, b = new Float32Array(N * N);
  for (const i of [2, 4]) b[5 * N + i] = 10;   // one empty cell between
  for (const i of [7, 10]) b[5 * N + i] = 8;   // two empty cells between
  const c = closeBlocks(b, N);
  assert.equal(c[5 * N + 3], 10, 'the gap of one is filled');
  assert.equal(c[5 * N + 8], 0, 'a street of two stays open'); assert.equal(c[5 * N + 9], 0);
  assert.equal(c[5 * N + 7], 8, 'a building keeps its own height');
  assert.equal(c[0], 0);
});
