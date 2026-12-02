import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLatLon, bearing, findPlace, describeArea, createMapTools } from '../server/media/map-tools.js';

const SEDONA = { lat: 34.8697, lon: -111.761 };
const fakeGround = calls => async (frame, opts) => {
  calls?.push({ frame, opts });
  return {
    ok: true, archive: 'arizona.pmtiles', zoom: 13,
    names: [{ name: 'Bell Rock', kind: 'peak', lat: 34.8003, lon: -111.7646 }, { name: 'West Sedona', kind: 'macrohood', lat: 34.866, lon: -111.80 }],
    counts: { forest: 9000, urban: 4000, grass: 1000 }, skippedDesignations: ['forest'], built: null, buildings: 0, buildingNote: 'too big', roadCells: 10, roadNames: [{ name: 'State Route 179', kind: 'major' }],
  };
};

test('coordinates and bearings', () => {
  assert.deepEqual(parseLatLon('34.87, -111.76'), { lat: 34.87, lon: -111.76 });
  assert.deepEqual(parseLatLon('34.87 -111.76'), { lat: 34.87, lon: -111.76 });
  assert.equal(parseLatLon('Sedona'), null);
  assert.equal(parseLatLon('95,10'), null);
  const b = bearing(SEDONA, { lat: 34.8003, lon: -111.7646 });
  assert.match(b.text, /^7\.\d km S$/);
  assert.equal(bearing(SEDONA, SEDONA).text, 'here');
});

test('find: near a place, the map names it; else Wikipedia; else towns; else an honest miss', async () => {
  const calls = [];
  const deps = { mapGround: fakeGround(calls), wikiCoords: async names => (names[0] === 'Sedona' ? { Sedona: SEDONA } : names[0] === 'Edinburgh Castle' ? { 'Edinburgh Castle': { lat: 55.9486, lon: -3.2008, title: 'Edinburgh Castle' } } : {}), towns: async () => [{ name: 'Pitlochry', kind: 'locality', lat: 56.70, lon: -3.73 }] };
  const bell = await findPlace('Bell Rock', { near: 'Sedona', radiusKm: 10 }, deps);
  assert.equal(bell.found, true); assert.equal(bell.source, 'NOMAD offline map arizona.pmtiles'); assert.match(bell.from.text, /km S$/);
  assert.equal(calls[0].opts.namesOnly, true, 'the near search reads names only');
  assert.ok(Math.abs(calls[0].frame.halfKm / 0.84 - 10) < 1e-9, 'the map reaches the radius asked');
  const castle = await findPlace('Edinburgh Castle', {}, deps);
  assert.equal(castle.source, 'Wikipedia (NOMAD library)');
  const town = await findPlace('Pitlochry', {}, deps);
  assert.equal(town.source, 'NOMAD offline map (towns)');
  const miss = await findPlace('Nowhereville', { near: 'Atlantis' }, deps);
  assert.equal(miss.found, false);
  assert.ok(miss.tried.some(t => /could not be placed/.test(t)) && miss.tried.some(t => /towns/.test(t)), 'says where it looked');
  await assert.rejects(findPlace(' ', {}, deps), /which place/);
  const comma = await findPlace('Bell Rock, Sedona', {}, deps);
  assert.equal(comma.found, true); assert.equal(comma.from.place, 'Sedona', '"A, B" searches A near B');
  const inword = await findPlace('Bell Rock in Sedona', {}, deps);
  assert.equal(inword.name, 'Bell Rock');
});

test('describe an area: shares, designations, roads, places and points of interest with directions', async () => {
  const deps = { mapGround: fakeGround(), wikiCoords: async () => ({ Sedona: SEDONA }), towns: async () => [] };
  const a = await describeArea({ place: 'Sedona', radiusKm: 12 }, deps);
  assert.equal(a.ok, true);
  assert.deepEqual(Object.keys(a.landCover), ['forest', 'urban', 'grass'], 'largest first');
  assert.deepEqual(a.notCover, ['forest']);
  assert.equal(a.roads[0].name, 'State Route 179');
  assert.ok(a.places.some(p => p.startsWith('West Sedona')));
  assert.ok(a.pointsOfInterest.some(p => p.startsWith('Bell Rock (peak, 7.')));
  assert.equal('roadsShare' in a, false);
  const nowhere = await describeArea({ place: 'Atlantis' }, { ...deps, wikiCoords: async () => ({}) });
  assert.equal(nowhere.ok, false);
  await assert.rejects(describeArea({}, deps), /place or lat/);
});

test('every map tool is safe and describes itself in the words people use', () => {
  const tools = createMapTools();
  assert.deepEqual(tools.map(t => t.name), ['map.find_place', 'map.describe_area', 'map.regions']);
  assert.ok(tools.every(t => t.risk === 'safe'));
  assert.match(tools[0].description, /^Where is a place/);
});
