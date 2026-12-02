/**
 * What the ground is, from Project NOMAD's offline maps: land cover (forest, fields, town, lochs…) and named places
 * for a walkable world's area, read from the Protomaps extracts NOMAD serves (http://fraymus-home:8085/pmtiles/…).
 *
 * Why: worlds of real places took their relief from elevation tiles and coloured it by height alone — "Edinburgh's
 * city is drawn as grass" — and a landmark needed Wikipedia coordinates, so "Old Town" or "Princes Street Gardens"
 * could never stand on the map. The map has both (measured 2026-12-01 on NOMAD's UK extract, z14 over Edinburgh:
 * 762 land-use polygons in 21 kinds, 11 places, 145 points of interest).
 *
 * Reading: the archive whose bounds hold the place (the smallest such), tiles at the zoom where the world's map is a
 * few tiles wide (≤ 25 tiles), plus the z≤7 `landcover` layer as a base wherever land use says nothing. Polygons are
 * filled onto the world's grid in paint order (land cover → land use → water). Never throws from `mapGround`: with no
 * map the world keeps its height colours and the note says why.
 *
 * Config: NOMAD_MAPS_URL (default: NOMAD_ADMIN_URL, else NOMAD_KIWIX_URL's host on port 8085).
 */
import { lookup } from 'node:dns/promises';
import { classifyHost } from '../fraymus-os/registry.js';
import { openPmtiles, decodeMvt, lonLatToTile, tileToLonLat } from './pmtiles-reader.js';
import { pool } from './kiwix-http.js';

const clip = (s, n) => String(s ?? '').slice(0, n);
const KM_PER_DEG = 111.32;
const SPAN = 0.42;                 // geo-terrain.js / terrain.js: cell = (x * 0.42 + 0.5) * N
export const MAX_TILES = 25;
export const NAME_TILES = 64;
/** A land-use polygon over this share of the map is a designation (a national forest, a park authority), not cover. */
export const DESIGNATION_SHARE = 0.35;

// ── land cover classes ──────────────────────────────────────────────────────────────────────────────────────────
export const COVER = { NONE: 0, FOREST: 1, GRASS: 2, FARM: 3, SCRUB: 4, URBAN: 5, SAND: 6, ROCK: 7, WET: 8, ICE: 9, WATER: 10 };
export const COVER_NAMES = Object.fromEntries(Object.entries(COVER).map(([k, v]) => [v, k.toLowerCase()]));
export const COVER_RGB = {
  [COVER.FOREST]: [52, 88, 46], [COVER.GRASS]: [104, 148, 70], [COVER.FARM]: [156, 152, 92], [COVER.SCRUB]: [118, 114, 72],
  [COVER.URBAN]: [150, 145, 138], [COVER.SAND]: [206, 190, 146], [COVER.ROCK]: [138, 132, 124], [COVER.WET]: [92, 118, 98],
  [COVER.ICE]: [236, 240, 246], [COVER.WATER]: [60, 108, 148],
};
const KINDS = {
  [COVER.FOREST]: 'forest wood woodland',
  [COVER.GRASS]: 'grassland grass park garden meadow golf_course pitch recreation_ground playground cemetery grave_yard village_green allotments dog_park common',
  [COVER.FARM]: 'farmland farm farmyard orchard vineyard plant_nursery greenhouse_horticulture',
  [COVER.SCRUB]: 'scrub heath',
  [COVER.URBAN]: 'urban_area residential commercial industrial retail railway school university college hospital military pedestrian platform parking kindergarten brownfield construction landfill garages zoo theme_park aerodrome runway taxiway apron',
  [COVER.SAND]: 'beach sand dune',
  [COVER.ROCK]: 'barren bare_rock scree shingle rock quarry',
  [COVER.WET]: 'wetland marsh bog swamp reedbed wet_meadow',
  [COVER.ICE]: 'glacier',
};
const KIND_CLASS = new Map();
for (const [cls, words] of Object.entries(KINDS)) for (const w of words.split(' ')) KIND_CLASS.set(w, Number(cls));
/** A Protomaps feature's class: water polygons are water whatever their kind; else by `kind`. Pure. */
export function coverClass(layer, kind) {
  if (layer === 'water') return COVER.WATER;
  return KIND_CLASS.get(String(kind || '').toLowerCase()) || COVER.NONE;
}

// ── the world's frame (shared with geo-terrain.js realElevation) ────────────────────────────────────────────────
export function frameOf({ centre, halfKm }, size) {
  const cos = Math.cos(centre.lat * Math.PI / 180);
  return {
    size, centre, halfKm,
    toGrid: (lon, lat) => ({ i: size * (0.5 + SPAN * (lon - centre.lon) * KM_PER_DEG * cos / halfKm), j: size * (0.5 - SPAN * (lat - centre.lat) * KM_PER_DEG / halfKm) }),
    latAt: j => centre.lat - ((j / size - 0.5) / SPAN) * halfKm / KM_PER_DEG,
    lonAt: i => centre.lon + ((i / size - 0.5) / SPAN) * halfKm / (KM_PER_DEG * cos),
    kmAcross: 2 * halfKm / (2 * SPAN),
  };
}

/** Fill polygons (rings in grid coordinates, even-odd per feature) onto `out` with `cls`, in order. Pure. */
export function fillPolygon(out, size, rings, cls) { fillSpans(size, rings, o => { out[o] = cls; }); }
/** Visit every cell inside the polygon (even-odd), touching only the rows and spans it covers. Pure. */
export function fillSpans(size, rings, visit) {
  let jMin = Infinity, jMax = -Infinity;
  for (const r of rings) for (const [, j] of r) { if (j < jMin) jMin = j; if (j > jMax) jMax = j; }
  const j0 = Math.max(0, Math.ceil(jMin - 0.5)), j1 = Math.min(size - 1, Math.floor(jMax - 0.5));
  for (let j = j0; j <= j1; j++) {
    const y = j + 0.5, xs = [];
    for (const r of rings) for (let k = 0; k + 1 < r.length; k++) {
      const [ax, ay] = r[k], [bx, by] = r[k + 1];
      if ((ay <= y && by > y) || (by <= y && ay > y)) xs.push(ax + (y - ay) / (by - ay) * (bx - ax));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil(xs[k] - 0.5)), i1 = Math.min(size - 1, Math.floor(xs[k + 1] - 0.5));
      for (let i = i0; i <= i1; i++) visit(j * size + i);
    }
  }
}

// ── roads and buildings ─────────────────────────────────────────────────────────────────────────────────────────
export const ROAD = { NONE: 0, MAJOR: 1, MINOR: 2, PATH: 3, RAIL: 4 };
export const ROAD_RGB = { 1: [92, 92, 98], 2: [124, 121, 118], 3: [178, 162, 130], 4: [78, 70, 68] };
const ROAD_WIDTH_M = { 1: 12, 2: 7, 3: 2.5, 4: 4 };
/** The coarsest grid (metres a cell) a road class is still drawn on. */
export const ROAD_MAX_CELL_M = { 1: 250, 2: 60, 3: 20, 4: 250 };
/** A Protomaps road's class (highway and major_road are drawn alike; ferries and aerialways are not drawn). Pure. */
export function roadClass(kind) {
  const k = String(kind || '');
  if (k === 'highway' || k === 'major_road') return ROAD.MAJOR;
  if (k === 'minor_road') return ROAD.MINOR;
  if (k === 'path') return ROAD.PATH;
  if (k === 'rail') return ROAD.RAIL;
  return ROAD.NONE;
}
/**
 * Stroke a polyline (grid coordinates) `widthCells` wide onto `out`. A narrower class never overwrites a wider one
 * already there (a footpath crossing a main road keeps the road). Pure.
 */
export function strokeLine(out, size, pts, cls, widthCells) {
  const r = Math.max(0.5, widthCells / 2), r2 = r * r, rank = c => (c ? ROAD_WIDTH_M[c] : 0);
  for (let k = 0; k + 1 < pts.length; k++) {
    const [ax, ay] = pts[k], [bx, by] = pts[k + 1], len = Math.hypot(bx - ax, by - ay), steps = Math.max(1, Math.ceil(len / 0.5));
    for (let s = 0; s <= steps; s++) {
      const x = ax + (bx - ax) * s / steps, y = ay + (by - ay) * s / steps;
      for (let j = Math.floor(y - r); j <= Math.ceil(y + r); j++) for (let i = Math.floor(x - r); i <= Math.ceil(x + r); i++) {
        if (i < 0 || j < 0 || i >= size || j >= size) continue;
        const dx = i + 0.5 - x, dy = j + 0.5 - y;
        if (dx * dx + dy * dy > r2) continue;
        const o = j * size + i;
        if (rank(out[o]) <= rank(cls)) out[o] = cls;
      }
    }
  }
}
export const BUILDING_DEFAULT_M = 10;
/**
 * Buildings one grid cell wide become spikes in the renderer, which blends heights between cells close up. An empty
 * cell with buildings on two opposite sides (left–right, up–down or a diagonal) is a gap of one cell inside a block,
 * not a street: it takes the lower of the two heights, so buildings join into flat-topped blocks. A street two cells
 * wide or more stays open. Pure.
 */
export function closeBlocks(built, size) {
  const out = Float32Array.from(built), at = (x, y) => (x >= 0 && y >= 0 && x < size && y < size ? built[y * size + x] : 0);
  const pairs = [[-1, 0, 1, 0], [0, -1, 0, 1], [-1, -1, 1, 1], [1, -1, -1, 1]];
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    if (built[j * size + i] > 0) continue;
    let h = 0;
    for (const [ax, ay, bx, by] of pairs) { const a = at(i + ax, j + ay), b = at(i + bx, j + by); if (a > 0 && b > 0) h = Math.max(h, Math.min(a, b)); }
    if (h) out[j * size + i] = h;
  }
  return out;
}
export const BUILDINGS_MAX_KM = 8;       // a building is under one grid cell beyond this (8 km / 256 ≈ 31 m)
export const BUILDINGS_MAX_TILES = 64;

/** Names compared: lower case, no "the", no punctuation. Pure. */
export const normName = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/\bthe\b/g, ' ').replace(/\s+/g, ' ').trim();
/**
 * A landmark name found among the map's names: the same name; or (two words or more) a map name that adds words to it
 * ("Princes Street Gardens" ⇐ "West Princes Street Gardens"); or the landmark adds only words of the place itself
 * (`placeWords`: "St Giles' Cathedral Edinburgh" ⇐ "St Giles' Cathedral"). A landmark that adds anything else is not
 * the map's place: "Edinburgh Old Town Renewal" is an organisation, not "Old Town". Pure.
 */
export function matchMapName(name, mapNames, { placeWords = [] } = {}) {
  const n = normName(name);
  if (!n) return null;
  const exact = mapNames.find(m => normName(m.name) === n);
  if (exact) return exact;
  const nw = n.split(' ');
  if (nw.length < 2) return null;
  const own = new Set(placeWords.flatMap(w => normName(w).split(' ')).filter(Boolean));
  const within = (short, long) => ` ${long} `.includes(` ${short} `);
  return mapNames.find(m => { const mn = normName(m.name), mw = mn.split(' '); return mw.length >= 2 && within(n, mn); })
    || mapNames.find(m => {
      const mn = normName(m.name), mw = mn.split(' ');
      return mw.length >= 2 && within(mn, n) && nw.filter(w => !mw.includes(w)).every(w => own.has(w));
    }) || null;
}

// ── NOMAD's archives ────────────────────────────────────────────────────────────────────────────────────────────
export function mapsConfig(env = process.env) {
  let raw = (env.NOMAD_MAPS_URL || env.NOMAD_ADMIN_URL || '').trim().replace(/\/+$/, '');
  if (!raw && env.NOMAD_KIWIX_URL) { try { const k = new URL(env.NOMAD_KIWIX_URL); raw = `${k.protocol}//${k.hostname}:8085`; } catch { /* below */ } }
  if (!raw) return { ready: false, problems: ['NOMAD_MAPS_URL is not set'] };
  let url;
  try { url = new URL(raw); } catch { return { ready: false, problems: [`NOMAD_MAPS_URL is not a URL: ${clip(raw, 80)}`] }; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search) return { ready: false, problems: ['NOMAD_MAPS_URL must be a plain http(s) origin'] };
  if (classifyHost(url.hostname) === 'public' && /^[\d.:[\]]+$/.test(url.hostname)) return { ready: false, problems: [`${url.hostname} is a public address; the maps must be on this network`] };
  return { ready: true, problems: [], base: `${url.protocol}//${url.host}`, host: url.hostname };
}

const archives = new Map();
/** The shared reader for a listed archive (same cache as mapGround). */
export const archiveAt = url => archives.get(url) || null;
let listing = null, listingAt = 0, hostChecked = null;
async function guard(cfg, resolve) {
  if (classifyHost(cfg.host) !== 'public') return;
  hostChecked ??= resolve(cfg.host, { all: true }).then(a => {
    if (!a.length || a.some(x => classifyHost(x.address) === 'public')) throw new Error(`${cfg.host} resolves to a public address; the maps must be on this network`);
  }).catch(e => { hostChecked = null; throw e; });
  await hostChecked;
}

/** Every NOMAD map archive with its bounds (cached 10 min). */
export async function listArchives(cfg = mapsConfig(), { fetchImpl = fetch, resolve = lookup } = {}) {
  if (!cfg.ready) throw new Error(cfg.problems.join('; '));
  if (listing && Date.now() - listingAt < 600_000) return listing;
  await guard(cfg, resolve);
  const r = await fetchImpl(`${cfg.base}/api/maps/regions`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`NOMAD's map list answered ${r.status}`);
  const files = ((await r.json()).files || []).map(f => f.name).filter(n => /^[\w.-]+\.pmtiles$/.test(n));
  const out = [];
  for (const name of files) {
    const url = `${cfg.base}/pmtiles/${encodeURIComponent(name)}`;
    if (!archives.has(url)) archives.set(url, openPmtiles(url, { fetchImpl }));
    try { const h = await archives.get(url).header(); out.push({ name, url, bounds: h.bounds, minZoom: h.minZoom, maxZoom: h.maxZoom }); }
    catch (e) { console.error(`[map-ground] ${name}: ${e.message}`); }
  }
  listing = out; listingAt = Date.now();
  return out;
}

/** The most specific archive holding the point at detailed zooms (the z0–5 world basemap only as a last resort). Pure. */
export function archiveFor(list, lat, lon) {
  const holds = a => lon >= a.bounds.west && lon <= a.bounds.east && lat >= a.bounds.south && lat <= a.bounds.north;
  const area = a => (a.bounds.east - a.bounds.west) * (a.bounds.north - a.bounds.south);
  const c = list.filter(holds).sort((a, b) => (b.maxZoom >= 10) - (a.maxZoom >= 10) || area(a) - area(b));
  return c[0] || null;
}

/** The detail zoom: the map a few tiles wide, never above the archive's maximum, at most MAX_TILES tiles. Pure. */
export function detailZoom(frame, maxZoom = 15, { maxTiles = MAX_TILES, widthTiles = 4 } = {}) {
  let z = Math.max(7, Math.min(maxZoom, 14, Math.floor(Math.log2(40075 * Math.cos(frame.centre.lat * Math.PI / 180) / (frame.kmAcross / widthTiles)))));
  while (z > 7 && tileRange(frame, z).count > maxTiles) z--;
  return z;
}
function tileRange(frame, z) {
  const a = lonLatToTile(frame.lonAt(0), frame.latAt(0), z), b = lonLatToTile(frame.lonAt(frame.size), frame.latAt(frame.size), z);
  const x0 = Math.floor(a.x), x1 = Math.floor(b.x), y0 = Math.floor(a.y), y1 = Math.floor(b.y);
  return { x0, x1, y0, y1, count: (x1 - x0 + 1) * (y1 - y0 + 1) };
}

const NAME_RANK = { locality: 1, neighbourhood: 2, macrohood: 2, castle: 1, attraction: 2, monument: 2, peak: 2, park: 3, station: 4 };
/**
 * Land cover and named places for a world's area. Returns { ok, cover (Uint8Array size²), counts, names, archive,
 * zoom, tiles, note }. Never throws.
 */
export async function mapGround({ centre, halfKm }, { size = 256, cfg = mapsConfig(), fetchImpl = fetch, resolve = lookup, namesOnly = false } = {}) {
  const frame = frameOf({ centre, halfKm }, size);
  try {
    const list = await listArchives(cfg, { fetchImpl, resolve });
    const arc = archiveFor(list, centre.lat, centre.lon);
    if (!arc) return { ok: false, note: `none of NOMAD's ${list.length} map region(s) covers ${centre.lat.toFixed(3)}, ${centre.lon.toFixed(3)}` };
    const a = archives.get(arc.url);
    // names come from two small layers, so they are read closer in (Bell Rock is on the Arizona map from z12, not z11)
    const z = namesOnly ? detailZoom(frame, arc.maxZoom, { maxTiles: NAME_TILES, widthTiles: 16 }) : detailZoom(frame, arc.maxZoom), zBase = Math.min(7, z, arc.maxZoom);
    const cover = new Uint8Array(size * size), names = new Map(), designations = new Set(), roadNames = new Map();
    const layersAt = async (zz, only) => {
      const r = tileRange(frame, zz), out = [];
      for (let ty = r.y0; ty <= r.y1; ty++) for (let tx = r.x0; tx <= r.x1; tx++) {
        const raw = await a.tile(zz, tx, ty);
        if (raw) out.push({ tx, ty, layers: decodeMvt(raw, { only }) });
      }
      return { tiles: out, count: r.count };
    };
    const toRings = (f, extent, tx, ty, zz) => f.parts.map(p => p.map(([px, py]) => { const ll = tileToLonLat(tx + px / extent, ty + py / extent, zz); const g = frame.toGrid(ll.lon, ll.lat); return [g.i, g.j]; }));
    const area = new Map(), pending = [];
    const flushLanduse = () => {
      for (const p of pending) {
        if (area.get(p.key) > DESIGNATION_SHARE * size * size) { designations.add(p.label); continue; }
        fillPolygon(cover, size, p.rings, p.cls);
      }
      pending.length = 0;
    };
    const paint = (got, layer, zz) => {
      for (const t of got.tiles) {
        const L = t.layers[layer];
        if (!L) continue;
        for (const f of L.features) {
          if (f.type !== 'polygon') continue;
          const cls = coverClass(layer, f.props.kind);
          if (!cls) continue;
          const rings = toRings(f, L.extent, t.tx, t.ty, zz);
          if (layer !== 'landuse') { fillPolygon(cover, size, rings, cls); continue; }
          // a polygon is cut into one piece per tile: add up its pieces by feature id before judging its size
          let n = 0; fillSpans(size, rings, () => { n++; });
          const key = f.id != null ? `id:${f.id}` : `piece:${pending.length}`;
          area.set(key, (area.get(key) || 0) + n);
          pending.push({ key, rings, cls, label: `${f.props.kind}${f.props.name ? ` (${f.props.name})` : ''}` });
        }
      }
    };
    let tilesRead = 0;
    if (!namesOnly) { const base = await layersAt(zBase, ['landcover']); tilesRead += base.tiles.length; paint(base, 'landcover', zBase); }
    const det = await layersAt(z, namesOnly ? ['places', 'pois'] : ['landuse', 'water', 'roads', 'places', 'pois']);
    tilesRead += det.tiles.length;
    const cellM = frame.kmAcross * 1000 / size;
    const roads = namesOnly ? null : new Uint8Array(size * size);
    let built = null, buildings = 0, buildingNote = null;
    if (!namesOnly) {
      paint(det, 'landuse', z); flushLanduse(); paint(det, 'water', z);
      // roads at the detail zoom; on a coarse grid only the larger classes, one cell wide (no footpaths across Skye)
      for (const t of det.tiles) {
        const L = t.layers.roads;
        if (!L) continue;
        for (const f of L.features) {
          if (f.type !== 'line') continue;
          const cls = roadClass(f.props.kind);
          if (!cls) continue;
          const lines = toRings(f, L.extent, t.tx, t.ty, z);
          // a tile reaches past the map's edge: a road is named only if it passes through the map itself
          const rn = f.props['name:en'] || f.props.name;
          if (rn && cls !== ROAD.PATH) {
            let d = Infinity;
            for (const l of lines) for (const [i, j] of l) if (i >= 0 && j >= 0 && i < size && j < size) d = Math.min(d, Math.hypot(i - size / 2, j - size / 2));
            const prev = roadNames.get(String(rn));
            if (d < Infinity && (!prev || d < prev.d)) roadNames.set(String(rn), { cls: Math.min(prev?.cls || 9, cls), d });
          }
          if (cellM > ROAD_MAX_CELL_M[cls]) continue;
          for (const line of lines) strokeLine(roads, size, line, cls, ROAD_WIDTH_M[cls] / cellM);
        }
      }
      // buildings: complete only at z15; read only for small maps, where a building is at least about a grid cell
      const zb = Math.min(15, arc.maxZoom), br = tileRange(frame, zb);
      if (frame.kmAcross > BUILDINGS_MAX_KM) buildingNote = `map ${frame.kmAcross.toFixed(1)} km across: buildings would be under one grid cell`;
      else if (br.count > BUILDINGS_MAX_TILES) buildingNote = `buildings need ${br.count} tiles (over ${BUILDINGS_MAX_TILES})`;
      else {
        built = new Float32Array(size * size);
        const cells = [];
        for (let ty = br.y0; ty <= br.y1; ty++) for (let tx = br.x0; tx <= br.x1; tx++) cells.push([tx, ty]);
        const got = await pool(cells, 6, async ([tx, ty]) => { const raw = await a.tile(zb, tx, ty); return raw ? { tx, ty, layers: decodeMvt(raw, { only: ['buildings'] }) } : null; });
        for (const t of got.filter(Boolean)) {
          tilesRead++;
          const L = t.layers.buildings;
          if (!L) continue;
          for (const f of L.features) {
            if (f.type !== 'polygon') continue;
            const h = Number(f.props.height) > 0 ? Math.min(300, Number(f.props.height)) : BUILDING_DEFAULT_M;
            let any = false;
            fillSpans(size, toRings(f, L.extent, t.tx, t.ty, zb), o => { any = true; if (h > built[o]) built[o] = h; });
            if (any) buildings++;
          }
        }
      }
    }
    for (const t of det.tiles) for (const layer of ['places', 'pois']) {
      const L = t.layers[layer];
      if (!L) continue;
      for (const f of L.features) {
        const name = f.props['name:en'] || f.props.name;
        if (f.type !== 'point' || !name || !f.parts[0]?.[0]) continue;
        const [px, py] = f.parts[0][0], ll = tileToLonLat(t.tx + px / L.extent, t.ty + py / L.extent, z), g = frame.toGrid(ll.lon, ll.lat);
        if (g.i < 0 || g.j < 0 || g.i >= size || g.j >= size) continue;
        const kind = String(f.props.kind || layer), rank = NAME_RANK[kind] || 5, prev = names.get(normName(name));
        if (!prev || rank < prev.rank) names.set(normName(name), { name: String(name), kind, layer, lat: +ll.lat.toFixed(6), lon: +ll.lon.toFixed(6), rank });
      }
    }
    const counts = {};
    if (!namesOnly) for (const v of cover) if (v) counts[COVER_NAMES[v]] = (counts[COVER_NAMES[v]] || 0) + 1;
    const covered = Object.values(counts).reduce((s, n) => s + n, 0);
    return {
      ok: true, cover: namesOnly ? null : cover, counts, coveredShare: +(covered / (size * size)).toFixed(3),
      names: [...names.values()].sort((x, y) => x.rank - y.rank).slice(0, 400),
      archive: arc.name, zoom: z, baseZoom: zBase, tiles: tilesRead, note: null,
      skippedDesignations: [...designations].slice(0, 8),
      // nearest the centre first (a tile's order would list the north first and cut the middle off at 40)
      roadNames: [...roadNames].sort((x, y) => x[1].d - y[1].d).slice(0, 40).map(([name, v]) => ({ name, kind: v.cls === ROAD.MAJOR ? 'major' : v.cls === ROAD.RAIL ? 'rail' : 'minor', km: +(v.d * cellM / 1000).toFixed(2) })),
      roads, roadCells: roads ? roads.reduce((n, v) => n + (v ? 1 : 0), 0) : 0,
      built, buildings, builtCells: built ? built.reduce((n, v) => n + (v > 0 ? 1 : 0), 0) : 0, buildingNote,
    };
  } catch (e) {
    return { ok: false, note: `NOMAD's maps could not be read: ${clip(e.message, 160)}` };
  }
}
