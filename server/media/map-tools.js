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
import { mapGround, listArchives, archiveAt, archiveFor, mapsConfig, matchMapName, normName, COVER_NAMES } from './map-ground.js';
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

// ── street addresses: "100 Grand Ave, Oakland, California 94612" ────────────────────────────────────────────────
// Protomaps names every road and, at z15, gives buildings an addr_housenumber (no street on the building). So an address
// is placed by: the town → roads with that street's name near it → a building numbered so that lies along that street.
const SUFFIX = { ave: 'avenue', av: 'avenue', st: 'street', str: 'street', rd: 'road', dr: 'drive', blvd: 'boulevard', bl: 'boulevard', ln: 'lane',
  ct: 'court', pl: 'place', pkwy: 'parkway', hwy: 'highway', ter: 'terrace', terr: 'terrace', cir: 'circle', sq: 'square', trl: 'trail', wy: 'way', fwy: 'freeway' };
const DIRS = { n: 'north', s: 'south', e: 'east', w: 'west', ne: 'northeast', nw: 'northwest', se: 'southeast', sw: 'southwest' };
const STREET_WORD = /\b(avenue|ave|av|street|st|str|road|rd|drive|dr|boulevard|blvd|lane|ln|court|ct|place|pl|parkway|pkwy|highway|hwy|way|terrace|ter|circle|cir|square|sq|trail|trl|row|close|crescent|freeway|fwy)\b\.?/i;
const US_STATES = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware',
  FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana',
  ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska',
  NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio',
  OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas',
  UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming', DC: 'District of Columbia' };

/** "Grand Ave." / "W Grand Av" → "grand avenue" / "west grand avenue". Pure. */
export function normStreet(s) {
  const words = String(s ?? '').toLowerCase().replace(/[.,#]/g, ' ').split(/\s+/).filter(Boolean);
  return words.map((w, i) => {
    if (i === words.length - 1 && SUFFIX[w]) return SUFFIX[w];          // the street type is the last word
    if (i === 0 && words.length > 1 && DIRS[w]) return DIRS[w];          // a direction is the first
    return w;
  }).join(' ');
}

/** "100 Grand Ave, Oakland, California 94612" → { number: '100', street: 'Grand Ave', town: 'Oakland', region: 'California' }, or null. Pure. */
export function parseStreetAddress(s) {
  let parts = String(s ?? '').split(',').map(p => p.trim()).filter(Boolean);
  // no commas ("100 grand ave oakland california 95612"): split after the street word, then before a trailing state/ZIP
  if (parts.length === 1) {
    const m = parts[0].match(/^(\d{1,6}[A-Za-z]?\s+.*?\b(?:avenue|ave|av|street|st|road|rd|drive|dr|boulevard|blvd|lane|ln|court|ct|place|pl|parkway|pkwy|highway|hwy|way|terrace|ter|circle|cir|square|sq|trail|trl)\b\.?)\s+(.+)$/i);
    if (m) {
      const rest = m[2].replace(/\b\d{5}(?:-\d{4})?\b/g, '').trim();
      const state = Object.values(US_STATES).find(v => new RegExp(`\\s${v}$`, 'i').test(` ${rest}`)) || (rest.match(/\s([A-Z]{2})$/) && US_STATES[rest.match(/\s([A-Z]{2})$/)[1]]);
      const town = state ? rest.slice(0, rest.length - (rest.match(new RegExp(`\\s?(${state}|[A-Z]{2})$`, 'i'))?.[0].length || 0)).trim() : rest;
      parts = [m[1], town, ...(state ? [state] : [])].filter(Boolean);
    }
  }
  const m = parts[0]?.match(/^(\d{1,6}[A-Za-z]?)(?:-\d+)?\s+([A-Za-z].+)$/);
  if (!m || parts.length < 2) return null;
  // "Grand Ave" names a street; "Broadway" does not say so, but a ZIP code or a US state after it does
  const tail = parts.slice(1).join(', ');
  if (!STREET_WORD.test(m[2]) && !/\b\d{5}(?:-\d{4})?\b/.test(tail) && !parts.slice(1).some(p => US_STATES[p.toUpperCase()] || Object.values(US_STATES).includes(p) || /\s[A-Z]{2}$/.test(p))) return null;
  const rest = parts.slice(1).map(p => p.replace(/\b\d{5}(?:-\d{4})?\b/g, '').replace(/\bUSA?\b|\bUnited States\b/gi, '').trim()).filter(Boolean);
  if (!rest.length) return null;
  let region = null;
  const last = rest[rest.length - 1];
  const abbr = last.match(/^([A-Z]{2})$/) || last.match(/^(.+?)\s+([A-Z]{2})$/);
  if (rest.length >= 2) region = US_STATES[last.toUpperCase()] || last;
  else if (abbr && abbr[2] && US_STATES[abbr[2]]) { region = US_STATES[abbr[2]]; rest[0] = abbr[1]; }
  return { number: m[1], street: m[2].replace(/\.$/, ''), town: rest[0], region };
}

/** Of the numbered buildings, the one with this number nearest the street (within maxM metres). Pure. */
export function pickAddress(buildings, streetPts, number, maxM = 80) {
  let best = null;
  for (const b of buildings) {
    if (String(b.number).toLowerCase() !== String(number).toLowerCase()) continue;
    let d = Infinity;
    for (const p of streetPts) { const k = kmFrom(b, p); d = Math.min(d, Math.hypot(k.e, k.n) * 1000); }
    if (d <= maxM && (!best || d < best.m)) best = { ...b, m: Math.round(d) };
  }
  return best;
}

const ADDRESS_ROAD_ZOOM = 14, ADDRESS_RADIUS_KM = 8, ADDRESS_BUILDING_TILES = 48;
export async function findAddress(addr, deps = {}) {
  const tried = [];
  if (addr.town === addr.town.toLowerCase()) addr = { ...addr, town: addr.town.replace(/\b\w/g, c => c.toUpperCase()) };   // article titles are capitalised
  const wikiCoords = deps.wikiCoords || (async n => (wikiSource() ? wikiSource().coords(n) : {}));
  const towns = deps.towns || (async () => (await Promise.all((await listArchives()).map(a => townsOf(a).catch(() => [])))).flat());
  // 1. the town: its article ("Oakland, California" before "Oakland"), else the map's towns
  let town = null;
  const titles = [...new Set([addr.region ? `${addr.town}, ${addr.region}` : null, addr.town].filter(Boolean))];
  const w = await wikiCoords(titles).catch(e => { tried.push(`Wikipedia: ${e.message}`); return {}; });
  for (const t of titles) if (w[t]) { town = { name: w[t].title || t, lat: w[t].lat, lon: w[t].lon, by: 'Wikipedia (NOMAD library)' }; break; }
  if (!town) { const t = matchMapName(addr.town, await towns().catch(() => [])); if (t) town = { name: t.name, lat: t.lat, lon: t.lon, by: 'NOMAD offline map (towns)' }; }
  if (!town) return { found: false, name: addr.town, tried: [...tried, `the town "${addr.town}" could not be placed`] };
  // 2. the street: roads with that name within ADDRESS_RADIUS_KM of the town
  const list = await listArchives();
  const arc = archiveFor(list, town.lat, town.lon);
  if (!arc) return { found: false, name: addr.street, tried: [...tried, `no NOMAD map covers ${town.name}`] };
  const a = archiveAt(arc.url), want = normStreet(addr.street), z = Math.min(ADDRESS_ROAD_ZOOM, arc.maxZoom);
  const dLat = ADDRESS_RADIUS_KM / 111, dLon = ADDRESS_RADIUS_KM / (111 * Math.cos(town.lat * Math.PI / 180));
  const p0 = lonLatToTile(town.lon - dLon, town.lat + dLat, z), p1 = lonLatToTile(town.lon + dLon, town.lat - dLat, z);
  const cells = [];
  for (let y = Math.floor(p0.y); y <= Math.floor(p1.y); y++) for (let x = Math.floor(p0.x); x <= Math.floor(p1.x); x++) cells.push([x, y]);
  const pts = [], tilesOf15 = new Set(), similar = new Set();
  await pool(cells, 8, async ([x, y]) => {
    const raw = await a.tile(z, x, y);
    if (!raw) return;
    const L = decodeMvt(raw, { only: ['roads'] }).roads;
    for (const f of L?.features || []) {
      const name = f.props['name:en'] || f.props.name;
      if (f.type !== 'line' || !name) continue;
      const n = normStreet(name);
      if (n !== want) { if (n.includes(want) || want.includes(n.replace(/^(north|south|east|west) /, ''))) similar.add(String(name)); continue; }
      for (const part of f.parts) for (const [px, py] of part) {
        const ll = tileToLonLat(x + px / L.extent, y + py / L.extent, z);
        if (Math.abs(ll.lat - town.lat) > dLat || Math.abs(ll.lon - town.lon) > dLon) continue;
        pts.push({ lat: ll.lat, lon: ll.lon, name: String(name) });
        const t15 = lonLatToTile(ll.lon, ll.lat, 15); tilesOf15.add(`${Math.floor(t15.x)}/${Math.floor(t15.y)}`);
      }
    }
  });
  if (!pts.length) return { found: false, name: addr.street, tried: [...tried, `no road named "${addr.street}" within ${ADDRESS_RADIUS_KM} km of ${town.name}${similar.size ? ` (similar: ${[...similar].slice(0, 4).join(', ')})` : ''}`] };
  // 3. the house: a z15 building with that number along the street
  const buildings = [];
  const t15 = [...tilesOf15].slice(0, ADDRESS_BUILDING_TILES).map(k => k.split('/').map(Number));
  if (arc.maxZoom >= 15) await pool(t15, 6, async ([x, y]) => {
    const raw = await a.tile(15, x, y);
    if (!raw) return;
    const L = decodeMvt(raw, { only: ['buildings'] }).buildings;
    for (const f of L?.features || []) {
      const num = f.props.addr_housenumber;
      if (num == null || String(num).toLowerCase() !== String(addr.number).toLowerCase() || !f.parts[0]?.length) continue;
      const ring = f.parts[0], c = ring.reduce((s, [px, py]) => [s[0] + px, s[1] + py], [0, 0]).map(v => v / ring.length);
      const ll = tileToLonLat(x + c[0] / L.extent, y + c[1] / L.extent, 15);
      buildings.push({ lat: ll.lat, lon: ll.lon, number: String(num) });
    }
  });
  const streetName = pts[0].name;
  const hit = pickAddress(buildings, pts, addr.number);
  const label = `${addr.number} ${streetName}, ${town.name}`;
  if (hit) return { found: true, name: label, kind: 'address', lat: r5(hit.lat), lon: r5(hit.lon), precision: 'building',
    source: `NOMAD offline map ${arc.name}: the building numbered ${addr.number}, ${hit.m} m from ${streetName} (Protomaps © OpenStreetMap contributors)`,
    from: { place: town.name, ...bearing(town, hit) }, tried };
  // no numbered building: the point of the street nearest the town centre, and say exactly that
  const near = pts.reduce((b, p) => { const k = kmFrom(town, p), d = Math.hypot(k.e, k.n); return !b || d < b.d ? { ...p, d } : b; }, null);
  return { found: true, name: `${streetName}, ${town.name}`, kind: 'street', lat: r5(near.lat), lon: r5(near.lon), precision: 'street',
    note: `The map has no building numbered ${addr.number} along ${streetName}, so this is the street (its point nearest ${town.name}'s centre), not the house itself.`,
    source: `NOMAD offline map ${arc.name} (Protomaps © OpenStreetMap contributors)`, from: { place: town.name, ...bearing(town, near) }, tried };
}

let wiki = null;
const wikiSource = () => { if (wiki === null) { const c = kiwixHttpConfig(); wiki = c.ready ? kiwixHttpSource(c) : false; } return wiki || null; };

/** Where a place is. deps are injectable for tests. */
export async function findPlace(name, { near = null, radiusKm = 15 } = {}, deps = {}) {
  const ground = deps.mapGround || mapGround, wikiCoords = deps.wikiCoords || (async n => (wikiSource() ? wikiSource().coords(n) : {}));
  const towns = deps.towns || (async () => (await Promise.all((await listArchives()).map(a => townsOf(a).catch(() => [])))).flat());
  const q = clip(String(name ?? '').trim(), 120);
  if (q.length < 2) throw Object.assign(new Error('say which place'), { status: 400 });
  // a street address ("100 Grand Ave, Oakland, CA 94612") is placed by street and house number, never split as "X near Y"
  const addr = parseStreetAddress(near ? `${q}, ${near}` : q);
  if (addr) return findAddress(addr, deps);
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
  // an article of that name far from where the person said it is is another place with the same name (1 Broadway in New York, not Oakland)
  const far = around && w[q] && bearing(around, w[q]).km > Math.max(50, (Number(radiusKm) || 15) * 3);
  if (far) { tried.push(`Wikipedia's "${w[q].title || q}" is ${bearing(around, w[q]).text} from ${near}: a different place of that name`); delete w[q]; }
  if (w[q]) return { found: true, name: w[q].title || q, kind: 'article', lat: r5(w[q].lat), lon: r5(w[q].lon), source: 'Wikipedia (NOMAD library)', from: around && near ? { place: near, ...bearing(around, w[q]) } : null, tried };
  tried.push('no Wikipedia article with coordinates by that name');
  const all = await towns().catch(e => { tried.push(`map towns: ${e.message}`); return []; });
  let t = matchMapName(q, all);
  if (t && around && bearing(around, t).km > Math.max(50, (Number(radiusKm) || 15) * 3)) { tried.push(`the map's town "${t.name}" is ${bearing(around, t).text} from ${near}: a different place of that name`); t = null; }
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
      description: 'Where is a place or a street address: town, landmark, park, mountain, neighbourhood, street, "100 Grand Ave, Oakland, CA". Gives its coordinates and, with `near`, how far and which direction from another place ("Bell Rock" near "Sedona"). Offline: NOMAD\'s maps and offline Wikipedia, nothing leaves the private network.',
      parameters: { type: 'object', required: ['name'], properties: {
        name: { type: 'string', description: 'the place to find; add its town or region if it is not a town itself ("Old Town, Edinburgh"); a street address goes in whole ("100 Grand Ave, Oakland, California 94612")' },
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
