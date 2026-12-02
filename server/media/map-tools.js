/**
 * Offline map tools for every agent: where is a place, and what is around it — from Project NOMAD's offline maps
 * (Protomaps extracts, read by map-ground.js) and its offline Wikipedia (coordinates, kiwix-http.js). Nothing leaves
 * the private network.
 *
 * map.find_place {name, near?}
 *   1. near given ("Sedona" or "34.87,-111.76"): the names on the map around it (≤ 15 km), matched by map-ground's
 *      rules — finds what only the map names (Bell Rock, a park, a neighbourhood);
 *   2. the place's Wikipedia article coordinates (NOMAD's library);
 *   3. towns anywhere on NOMAD's maps: each region's places at zoom 8, read once and kept in memory.
 *   Answers say which source placed it. Nothing found → says so; never a guess.
 * map.describe_area {place | lat+lon, radiusKm}: land cover shares, buildings, named roads, named places and points
 *   of interest within the radius.
 * map.regions: the areas NOMAD has maps for.
 */
import { mapGround, listArchives, archiveAt, mapsConfig, matchMapName, normName, COVER_NAMES } from './map-ground.js';
import { decodeMvt, lonLatToTile, tileToLonLat } from './pmtiles-reader.js';
import { kiwixHttpConfig, kiwixHttpSource, pool } from './kiwix-http.js';
import { kmFrom } from './geo-terrain.js';

const clip = (s, n) => String(s ?? '').slice(0, n);
const r5 = v => +Number(v).toFixed(5);
const SPAN = 0.42;
export const TOWN_ZOOM = 8;
export const TOWN_TILE_CAP = 400;

/** "34.87,-111.76" / "34.87 -111.76" → {lat, lon}, or null. Pure. */
export function parseLatLon(s) {
  const m = String(s ?? '').trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = Number(m[1]), lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

/** Compass direction and distance from a to b, e.g. "6.1 km SSW". Pure. */
export function bearing(a, b) {
  const d = kmFrom(a, b), km = Math.hypot(d.e, d.n);
  if (km < 0.05) return { km: 0, text: 'here' };
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const deg = (Math.atan2(d.e, d.n) * 180 / Math.PI + 360) % 360;
  return { km: +km.toFixed(1), text: `${km.toFixed(1)} km ${dirs[Math.round(deg / 22.5) % 16]}` };
}

// ── towns anywhere: each archive's places at zoom 8, read once per process ──────────────────────────────────────
const townCache = new Map();
async function townsOf(arc) {
  if (townCache.has(arc.url)) return townCache.get(arc.url);
  const job = (async () => {
    const a = archiveAt(arc.url);
    if (!a || arc.maxZoom < TOWN_ZOOM) return [];
    const z = TOWN_ZOOM, b = arc.bounds, p0 = lonLatToTile(b.west, b.north, z), p1 = lonLatToTile(b.east, b.south, z);
    const cells = [];
    for (let y = Math.floor(p0.y); y <= Math.floor(p1.y); y++) for (let x = Math.floor(p0.x); x <= Math.floor(p1.x); x++) cells.push([x, y]);
    if (cells.length > TOWN_TILE_CAP) return [];
    const out = [];
    await pool(cells, 8, async ([x, y]) => {
      const raw = await a.tile(z, x, y);
      if (!raw) return;
      const L = decodeMvt(raw, { only: ['places'] }).places;
      for (const f of L?.features || []) {
        const name = f.props['name:en'] || f.props.name;
        if (f.type !== 'point' || !name || !f.parts[0]?.[0]) continue;
        const [px, py] = f.parts[0][0], ll = tileToLonLat(x + px / L.extent, y + py / L.extent, z);
        out.push({ name: String(name), kind: String(f.props.kind || 'place'), lat: r5(ll.lat), lon: r5(ll.lon), population: f.props.population || null });
      }
    });
    return out;
  })().catch(e => { townCache.delete(arc.url); throw e; });
  townCache.set(arc.url, job);
  return job;
}

let wiki = null;
const wikiSource = () => { if (wiki === null) { const c = kiwixHttpConfig(); wiki = c.ready ? kiwixHttpSource(c) : false; } return wiki || null; };

/** Where a place is. deps are injectable for tests. */
export async function findPlace(name, { near = null, radiusKm = 15 } = {}, deps = {}) {
  const ground = deps.mapGround || mapGround, wikiCoords = deps.wikiCoords || (async n => (wikiSource() ? wikiSource().coords(n) : {}));
  const towns = deps.towns || (async () => (await Promise.all((await listArchives()).map(a => townsOf(a).catch(() => [])))).flat());
  const q = clip(String(name ?? '').trim(), 120);
  if (q.length < 2) throw Object.assign(new Error('say which place'), { status: 400 });
  const tried = [];
  // "Old Town, Edinburgh" / "Bell Rock in Sedona" / "X near Y": the first part near the second
  const split = !near && q.match(/^(.+?)(?:\s*,\s*|\s+(?:in|near|by)\s+)(.+)$/i);
  if (split) {
    const inner = await findPlace(split[1], { near: split[2], radiusKm }, deps).catch(() => null);
    if (inner?.found) return inner;
    if (inner) tried.push(...inner.tried.map(t => `as "${split[1]}" near "${split[2]}": ${t}`));
  }
  // where to look around, if anywhere
  let around = near ? parseLatLon(near) : null;
  if (near && !around) {
    const w = await wikiCoords([String(near)]).catch(() => ({}));
    around = w[String(near)] || (await towns()).find(t => normName(t.name) === normName(near)) || null;
    if (!around) tried.push(`"${clip(near, 60)}" could not be placed, so the search was not limited to near it`);
  }
  if (around) {
    const r = Math.min(40, Math.max(1, Number(radiusKm) || 15));
    const g = await ground({ centre: { lat: around.lat, lon: around.lon }, halfKm: r * 2 * SPAN }, { namesOnly: true, size: 128 });
    if (g.ok) {
      const m = matchMapName(q, g.names);
      if (m) return { found: true, name: m.name, kind: m.kind, lat: m.lat, lon: m.lon, source: `NOMAD offline map ${g.archive}`, from: near ? { place: near, ...bearing({ lat: around.lat, lon: around.lon }, m) } : null, tried };
      tried.push(`not among ${g.names.length} names on the map within ${r} km of ${near}`);
    } else tried.push(g.note);
  }
  const w = await wikiCoords([q]).catch(e => { tried.push(`Wikipedia: ${e.message}`); return {}; });
  if (w[q]) return { found: true, name: w[q].title || q, kind: 'article', lat: r5(w[q].lat), lon: r5(w[q].lon), source: 'Wikipedia (NOMAD library)', from: around && near ? { place: near, ...bearing(around, w[q]) } : null, tried };
  tried.push('no Wikipedia article with coordinates by that name');
  const all = await towns().catch(e => { tried.push(`map towns: ${e.message}`); return []; });
  const t = matchMapName(q, all);
  if (t) return { found: true, name: t.name, kind: t.kind, lat: t.lat, lon: t.lon, source: 'NOMAD offline map (towns)', from: around && near ? { place: near, ...bearing(around, t) } : null, tried };
  tried.push(`not among ${all.length} towns on NOMAD's maps`);
  return { found: false, name: q, tried };
}

/** What is around a place. */
export async function describeArea({ place = null, lat = null, lon = null, radiusKm = 2 } = {}, deps = {}) {
  const ground = deps.mapGround || mapGround;
  let centre = lat != null && lon != null ? parseLatLon(`${lat},${lon}`) : null, placedBy = 'coordinates given';
  if (!centre && place) {
    const f = await findPlace(place, {}, deps);
    if (!f.found) return { ok: false, note: `could not place "${clip(place, 80)}": ${f.tried.join('; ')}` };
    centre = { lat: f.lat, lon: f.lon }; placedBy = `${f.name} (${f.source})`;
  }
  if (!centre) throw Object.assign(new Error('give a place or lat and lon'), { status: 400 });
  const r = Math.min(20, Math.max(0.3, Number(radiusKm) || 2));
  const g = await ground({ centre, halfKm: r * 0.84 }, { size: 128 });
  if (!g.ok) return { ok: false, note: g.note };
  const cells = 128 * 128, share = n => Math.round(1000 * n / cells) / 10;
  const named = g.names.map(n => ({ name: n.name, kind: n.kind, ...bearing(centre, n) })).filter(n => n.km <= r * 1.2).sort((a, b) => a.km - b.km);
  return {
    ok: true, centre, placedBy, radiusKm: r, source: `NOMAD offline map ${g.archive} (Protomaps © OpenStreetMap contributors)`, zoom: g.zoom,
    landCover: Object.fromEntries(Object.entries(g.counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => [k, `${share(n)} %`])),
    notCover: g.skippedDesignations,
    buildings: g.buildings != null && g.built ? g.buildings : null, buildingNote: g.buildingNote,
    roads: g.roadNames,   // names only: a footpath fills a whole grid cell, so a road share of the area would overstate it
    places: named.filter(n => ['locality', 'neighbourhood', 'macrohood', 'suburb', 'hamlet', 'village', 'town', 'city'].includes(n.kind)).slice(0, 15).map(n => `${n.name} (${n.kind}, ${n.text})`),
    pointsOfInterest: named.filter(n => !['locality', 'neighbourhood', 'macrohood', 'suburb', 'hamlet', 'village', 'town', 'city'].includes(n.kind)).slice(0, 25).map(n => `${n.name} (${n.kind}, ${n.text})`),
  };
}

export async function mapRegions() {
  const cfg = mapsConfig();
  if (!cfg.ready) return { ready: false, problems: cfg.problems };
  const list = await listArchives(cfg);
  return { ready: true, url: cfg.base, regions: list.map(a => ({ name: a.name, maxZoom: a.maxZoom, bounds: Object.fromEntries(Object.entries(a.bounds).map(([k, v]) => [k, +v.toFixed(3)])) })) };
}

const errOut = e => ({ error: clip(e.message, 300) });
export function createMapTools() {
  return [
    {
      name: 'map.find_place', group: 'map', risk: 'safe',
      description: 'Where is a place: town, landmark, park, mountain, neighbourhood, street. Gives its coordinates and, with `near`, how far and which direction from another place ("Bell Rock" near "Sedona"). Offline: NOMAD\'s maps and offline Wikipedia, nothing leaves the private network.',
      parameters: { type: 'object', required: ['name'], properties: {
        name: { type: 'string', description: 'the place to find; add its town or region if it is not a town itself ("Old Town, Edinburgh")' },
        near: { type: 'string', description: 'optional: a town or "lat,lon" to search around (finds smaller places the map names)' },
        radiusKm: { type: 'number', description: 'optional: how far around `near` to look, in km (1-40)' },
      } },
      execute: async ({ args = {} } = {}) => { try { return await findPlace(args.name, { near: args.near, radiusKm: args.radiusKm }); } catch (e) { return errOut(e); } },
    },
    {
      name: 'map.describe_area', group: 'map', risk: 'safe',
      description: 'What is around a place: is it mostly buildings and town, parks, woods, fields or water; how many buildings; named roads; nearby neighbourhoods, landmarks and points of interest with distance and direction. Offline, from NOMAD\'s maps. Pass a place name, or lat and lon.',
      parameters: { type: 'object', properties: {
        place: { type: 'string', description: 'the place with its town or region, e.g. "Old Town, Edinburgh" or "Bell Rock, Sedona"' },
        lat: { type: 'number', description: 'or: latitude' }, lon: { type: 'number', description: 'and longitude' },
        radiusKm: { type: 'number', description: 'radius in km (0.3-20); buildings are counted up to about 4 km' },
      } },
      execute: async ({ args = {} } = {}) => { try { return await describeArea(args); } catch (e) { return errOut(e); } },
    },
    {
      name: 'map.regions', group: 'map', risk: 'safe',
      description: 'Which parts of the world NOMAD has offline maps for (country and state extracts with their bounds).',
      parameters: { type: 'object', properties: {} },
      execute: async () => { try { return await mapRegions(); } catch (e) { return errOut(e); } },
    },
  ];
}

export function installMapToolRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  const fail = (res, e) => res.status(e.status || 502).json({ error: clip(e.message, 300) });
  app.get('/api/offline-map', route(async (_req, res) => { try { res.json(await mapRegions()); } catch (e) { fail(res, e); } }));
  app.get('/api/offline-map/find', route(async (req, res) => { try { res.json(await findPlace(req.query.name, { near: req.query.near, radiusKm: req.query.radiusKm })); } catch (e) { fail(res, e); } }));
  app.get('/api/offline-map/area', route(async (req, res) => {
    try { res.json(await describeArea({ place: req.query.place, lat: req.query.lat != null ? Number(req.query.lat) : null, lon: req.query.lon != null ? Number(req.query.lon) : null, radiusKm: req.query.radiusKm })); } catch (e) { fail(res, e); }
  }));
}

export { COVER_NAMES };
