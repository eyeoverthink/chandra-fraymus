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

const clip = (s, n) => String(s ?? '').slice(0, n);
const KM_PER_DEG = 111.32;
const SPAN = 0.42;                 // geo-terrain.js / terrain.js: cell = (x * 0.42 + 0.5) * N
export const MAX_TILES = 25;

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
export function fillPolygon(out, size, rings, cls) {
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
      for (let i = i0; i <= i1; i++) out[j * size + i] = cls;
    }
  }
}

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
export function detailZoom(frame, maxZoom = 15) {
  let z = Math.max(7, Math.min(maxZoom, 14, Math.floor(Math.log2(40075 * Math.cos(frame.centre.lat * Math.PI / 180) / (frame.kmAcross / 4)))));
  while (z > 7 && tileRange(frame, z).count > MAX_TILES) z--;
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
    const z = detailZoom(frame, arc.maxZoom), zBase = Math.min(7, z, arc.maxZoom);
    const cover = new Uint8Array(size * size), names = new Map();
    const layersAt = async (zz, only) => {
      const r = tileRange(frame, zz), out = [];
      for (let ty = r.y0; ty <= r.y1; ty++) for (let tx = r.x0; tx <= r.x1; tx++) {
        const raw = await a.tile(zz, tx, ty);
        if (raw) out.push({ tx, ty, layers: decodeMvt(raw, { only }) });
      }
      return { tiles: out, count: r.count };
    };
    const toRings = (f, extent, tx, ty, zz) => f.parts.map(p => p.map(([px, py]) => { const ll = tileToLonLat(tx + px / extent, ty + py / extent, zz); const g = frame.toGrid(ll.lon, ll.lat); return [g.i, g.j]; }));
    const paint = (got, layer, zz) => {
      for (const t of got.tiles) {
        const L = t.layers[layer];
        if (!L) continue;
        for (const f of L.features) {
          if (f.type !== 'polygon') continue;
          const cls = coverClass(layer, f.props.kind);
          if (cls) fillPolygon(cover, size, toRings(f, L.extent, t.tx, t.ty, zz), cls);
        }
      }
    };
    let tilesRead = 0;
    if (!namesOnly) { const base = await layersAt(zBase, ['landcover']); tilesRead += base.tiles.length; paint(base, 'landcover', zBase); }
    const det = await layersAt(z, namesOnly ? ['places', 'pois'] : ['landuse', 'water', 'places', 'pois']);
    tilesRead += det.tiles.length;
    if (!namesOnly) { paint(det, 'landuse', z); paint(det, 'water', z); }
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
    };
  } catch (e) {
    return { ok: false, note: `NOMAD's maps could not be read: ${clip(e.message, 160)}` };
  }
}
