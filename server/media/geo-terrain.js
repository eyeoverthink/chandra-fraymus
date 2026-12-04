/**
 * Real ground for a world of a real place: landmarks at their Wikipedia coordinates, and the land and sea from
 * elevation tiles instead of noise.
 *
 * Elevation: the open "Terrain Tiles" set (AWS Open Data, s3 elevation-tiles-prod, terrarium encoding: metres =
 * R·256 + G + B/256 − 32768, sea floor included), keyless and free. Tiles are cached under data/geo-tiles, so a place
 * built once rebuilds offline. With no network and no cache the world keeps invented terrain and says so.
 *
 * Map frame (shared with page-kit/terrain.js): landmark x, z in −1..1 cover the middle 0.84 of the map; x grows east,
 * z grows south (north is up on the minimap). One unit of x or z is `halfKm` kilometres.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { DATA_DIR } from '../config.js';

const KM_PER_DEG = 111.32;
const SPAN = 0.42;                 // terrain.js: cell = (x * 0.42 + 0.5) * N
const TILE_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const TILE_DIR = join(DATA_DIR, 'geo-tiles');

/** Kilometres east and north of a centre (equirectangular; fine over the tens of km a world covers). Pure. */
export function kmFrom(c, p) {
  return { e: (p.lon - c.lon) * KM_PER_DEG * Math.cos(c.lat * Math.PI / 180), n: (p.lat - c.lat) * KM_PER_DEG };
}

/**
 * Place landmarks at their real coordinates. `coords` maps a name to {lat, lon}; `centre` is the subject's own
 * coordinates (else the landmarks' middle). A landmark much farther out than the others (a city the article mentions
 * in passing) is left out rather than shrinking the rest into a dot. Returns null when fewer than two landmarks are
 * placed — a "real" map with one real point would be an invented one. Pure.
 */
export function placeGeographically(landmarks, coords, centre = null, { maxKm = 150 } = {}) {
  const found = landmarks.filter(l => coords[l.name]);
  if (found.length < 2) return null;
  const c = centre || { lat: found.reduce((s, l) => s + coords[l.name].lat, 0) / found.length, lon: found.reduce((s, l) => s + coords[l.name].lon, 0) / found.length };
  const at = found.map(l => ({ l, ...kmFrom(c, coords[l.name]) })).map(p => ({ ...p, d: Math.hypot(p.e, p.n) }));
  const ds = at.map(p => p.d).sort((a, b) => a - b), median = ds[Math.floor(ds.length / 2)];
  const far = Math.max(maxKm > 0 ? Math.min(maxKm, median * 4) : median * 4, 2);
  const kept = at.filter(p => p.d <= far), outside = at.filter(p => p.d > far).map(p => p.l.name);
  if (kept.length < 2) return null;
  // half the width of the landmark area in km, padded so nobody stands on the map's edge; never under 2 km
  const halfKm = Math.max(2, Math.max(...kept.map(p => Math.max(Math.abs(p.e), Math.abs(p.n)))) / 0.82);
  const placed = kept.map(p => ({ ...p.l, x: +(p.e / halfKm).toFixed(3), z: +(-p.n / halfKm).toFixed(3), geo: true }));
  const unplaced = landmarks.filter(l => !coords[l.name]).map(l => l.name);
  return { landmarks: placed, centre: { lat: +c.lat.toFixed(5), lon: +c.lon.toFixed(5) }, halfKm: +halfKm.toFixed(2), outside, unplaced };
}

const tileOf = (lat, lon, z) => {
  const n = 2 ** z, r = lat * Math.PI / 180;
  return { x: (lon + 180) / 360 * n, y: (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n };
};

async function tile(z, x, y, fetchImpl) {
  const file = join(TILE_DIR, String(z), String(x), `${y}.png`);
  let buf = existsSync(file) ? readFileSync(file) : null;
  if (!buf) {
    // two tries, 45 s each: a tile is ~100 KB, but a busy line (a large download beside it) timed one out at 15 s
    for (let attempt = 1; !buf; attempt++) {
      try {
        const r = await fetchImpl(TILE_URL(z, x, y), { signal: AbortSignal.timeout(45_000) });
        if (!r.ok) throw new Error(`elevation tile ${z}/${x}/${y}: HTTP ${r.status}`);
        buf = Buffer.from(await r.arrayBuffer());
      } catch (e) { if (attempt >= 2) throw e; }
    }
    mkdirSync(join(TILE_DIR, String(z), String(x)), { recursive: true });
    writeFileSync(file, buf);
  }
  const { data, info } = await sharp(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const m = new Float32Array(info.width * info.height);
  for (let i = 0; i < m.length; i++) m[i] = data[i * 3] * 256 + data[i * 3 + 1] + data[i * 3 + 2] / 256 - 32768;
  return { m, w: info.width };
}

/**
 * Metres of elevation on an N×N grid over the world's map (north up), from the tiles at the zoom where the map is
 * about two to four tiles wide (≤ 16 tiles). Sea floor is negative.
 */
export async function realElevation({ centre, halfKm }, { size = 256, fetchImpl = fetch } = {}) {
  const kmAcross = 2 * halfKm / (2 * SPAN);     // the whole map, not only the landmark area
  const z = Math.max(5, Math.min(12, Math.floor(Math.log2(40075 * Math.cos(centre.lat * Math.PI / 180) / (kmAcross / 2.5)))));
  const latAt = j => centre.lat - ((j / size - 0.5) / SPAN) * halfKm / KM_PER_DEG;
  const lonAt = i => centre.lon + ((i / size - 0.5) / SPAN) * halfKm / (KM_PER_DEG * Math.cos(centre.lat * Math.PI / 180));
  const tl = tileOf(latAt(0), lonAt(0), z), br = tileOf(latAt(size - 1), lonAt(size - 1), z);
  const tx0 = Math.floor(tl.x), tx1 = Math.floor(br.x), ty0 = Math.floor(tl.y), ty1 = Math.floor(br.y);
  if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 16) throw new Error('the map would need more than 16 elevation tiles');
  const tiles = new Map();
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) tiles.set(`${tx},${ty}`, await tile(z, tx, ty, fetchImpl));
  const at = (gx, gy) => {   // one sample in global tile pixels
    const tx = Math.floor(gx / 256), ty = Math.floor(gy / 256), t = tiles.get(`${tx},${ty}`);
    if (!t) return 0;
    const px = Math.min(255, Math.max(0, Math.floor(gx - tx * 256))), py = Math.min(255, Math.max(0, Math.floor(gy - ty * 256)));
    return t.m[py * t.w + px];
  };
  const elev = new Float32Array(size * size);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const p = tileOf(latAt(j), lonAt(i), z), gx = p.x * 256 - 0.5, gy = p.y * 256 - 0.5;
    const x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0;
    elev[j * size + i] = (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
  }
  return { elev, size, zoom: z, tiles: tiles.size, kmAcross: +kmAcross.toFixed(1) };
}

/**
 * Street-scale elevation for a city: metres on a size×size grid spanning ±halfM around centre in local metres
 * (x east, z south; node (i, j) at x = -halfM + i·step, z = -halfM + j·step), from terrain tiles at `zoom` (15 is
 * about 4 m a pixel here). Same tiles and cache as realElevation. Throws when tiles cannot be had.
 */
export async function cityElevation({ centre, halfM }, { size = 129, zoom = 15, fetchImpl = fetch } = {}) {
  const kx = 111320 * Math.cos(centre.lat * Math.PI / 180), kz = 110540, step = (2 * halfM) / (size - 1);
  const latAt = j => centre.lat - (-halfM + j * step) / kz, lonAt = i => centre.lon + (-halfM + i * step) / kx;
  const tl = tileOf(latAt(0), lonAt(0), zoom), br = tileOf(latAt(size - 1), lonAt(size - 1), zoom);
  const tx0 = Math.floor(tl.x), tx1 = Math.floor(br.x), ty0 = Math.floor(tl.y), ty1 = Math.floor(br.y);
  if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 16) throw new Error('the city would need more than 16 elevation tiles');
  const tiles = new Map();
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) tiles.set(`${tx},${ty}`, await tile(zoom, tx, ty, fetchImpl));
  const at = (gx, gy) => {
    const tx = Math.floor(gx / 256), ty = Math.floor(gy / 256), t = tiles.get(`${tx},${ty}`);
    if (!t) return 0;
    return t.m[Math.min(255, Math.max(0, Math.floor(gy - ty * 256))) * t.w + Math.min(255, Math.max(0, Math.floor(gx - tx * 256)))];
  };
  const elev = new Float32Array(size * size);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const p = tileOf(latAt(j), lonAt(i), zoom), gx = p.x * 256 - 0.5, gy = p.y * 256 - 0.5;
    const x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0;
    elev[j * size + i] = (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
  }
  return { elev, size, halfM, step, zoom, tiles: tiles.size };
}

/**
 * Metres → the renderer's 0–255 heights, with the sea at a known share of the map so the renderer's water line (a
 * quantile) lands exactly on the real coast. Sea floor is squeezed into the bottom band, land spread above it. Pure.
 */
export function heightsFromElevation(elev) {
  let maxLand = 1, minSea = -1, sea = 0;
  for (const v of elev) { if (v > maxLand) maxLand = v; if (v < minSea) minSea = v; if (v <= 0) sea++; }
  const SEA_TOP = 40, h = Buffer.alloc(elev.length);
  for (let i = 0; i < elev.length; i++) {
    const v = elev[i];
    // land starts one step above the sea band so the quantile cannot cut through the coast
    // linear above the sea, so lowland stays low (a square root lifted Skye's lowland into a wall in the first view)
    h[i] = v <= 0 ? Math.round(SEA_TOP * (1 - v / minSea)) : Math.round(SEA_TOP + 2 + (253 - SEA_TOP) * (v / maxLand));
  }
  return { heights: h, seaShare: +(sea / elev.length).toFixed(4), maxLandM: Math.round(maxLand), minSeaM: Math.round(minSea) };
}

/**
 * The renderer's `elevation` for real ground: the relief drawn EXAGGERATION times its true height. terrain.js draws
 * the top of the height range at 0.13 × elevation of the map's width; a true-scale Skye (900 m over 107 km) would be
 * flat to a walker, and the renderer's own default (≈ 15× there) made the first view a wall of ground. Pure.
 */
export const EXAGGERATION = 3;
/** Landmark sprites on a real map: full size up to ~8 km across, smaller beyond (never under 0.4: they must stay visible). Pure. */
export const landmarkScaleFor = kmAcross => +Math.min(1, Math.max(0.4, Math.sqrt(8 / Math.max(1, kmAcross)))).toFixed(2);
export function realElevationScale(maxLandM, kmAcross) {
  return +Math.min(2, Math.max(0.3, (EXAGGERATION * maxLandM / 1000 / kmAcross) / 0.13)).toFixed(2);
}

/** Snow line in metres for a latitude: ~4,700 m near the equator, ~1,300 m at 60°, never under 900 m. Pure. */
export const snowLineM = lat => Math.max(900, 5500 - 70 * Math.abs(lat));

const RAMP = [   // [metres, rgb]: lowland grass → moor → heath → bare rock
  [0, [96, 138, 66]], [150, [112, 128, 70]], [400, [124, 112, 78]], [700, [128, 116, 104]], [1200, [136, 132, 126]]];
const mixRgb = (a, b, t) => a.map((v, k) => v + (b[k] - v) * t);
const rampAt = m => {
  for (let k = 1; k < RAMP.length; k++) if (m <= RAMP[k][0]) return mixRgb(RAMP[k - 1][1], RAMP[k][1], (m - RAMP[k - 1][0]) / (RAMP[k][0] - RAMP[k - 1][0]));
  return RAMP[RAMP.length - 1][1];
};

/**
 * The ground's colours from the ground itself, not from a palette band: sea by depth (shallow green-blue to deep navy),
 * a beach only where land within two cells of the sea is under 4 m and gentle, grass → moor → heath → rock by height,
 * rock on slopes over ~30°, snow above the latitude's snow line, lit from the north-west with the relief at the
 * drawn exaggeration. With `cover` (map-ground.js classes on the same grid) forest, fields, town and lochs come from
 * NOMAD's maps; without it land cover is not known. Pure.
 */
// land cover classes from NOMAD's maps (map-ground.js COVER): base colours that replace the height ramp on land
const COVER_RGB = { 1: [52, 88, 46], 2: [104, 148, 70], 3: [156, 152, 92], 4: [118, 114, 72], 5: [150, 145, 138], 6: [206, 190, 146], 7: [138, 132, 124], 8: [92, 118, 98], 9: [236, 240, 246], 10: [60, 108, 148] };
const ROAD_RGB = { 1: [92, 92, 98], 2: [124, 121, 118], 3: [178, 162, 130], 4: [78, 70, 68] };
const ROOF_RGB = [[176, 158, 146], [160, 150, 142], [150, 128, 116], [186, 176, 164]];
export function colourRealGround(elev, size, { kmAcross, lat = 50, exaggeration = EXAGGERATION, cover = null, roads = null, built = null } = {}) {
  const N = size, cellM = (kmAcross * 1000) / N, out = Buffer.alloc(N * N * 3), snow = snowLineM(lat);
  const at = (x, z) => elev[Math.min(N - 1, Math.max(0, z)) * N + Math.min(N - 1, Math.max(0, x))];
  let minSea = -1; for (const v of elev) if (v < minSea) minSea = v;
  const sun = [-0.55, 0.62, -0.55], sl = Math.hypot(...sun);
  for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) {
    const i = z * N + x, m = elev[i];
    let c;
    if (m <= 0) {
      c = mixRgb([70, 140, 150], [14, 38, 74], Math.min(1, Math.sqrt(m / Math.min(-1, minSea))));
    } else {
      const dx = (at(x + 1, z) - at(x - 1, z)) / (2 * cellM), dz = (at(x, z + 1) - at(x, z - 1)) / (2 * cellM);
      const slope = Math.hypot(dx, dz);
      let coast = false;
      if (m < 4 && slope < 0.08) for (let k = -2; k <= 2 && !coast; k++) for (let q = -2; q <= 2; q++) if (at(x + q, z + k) <= 0) { coast = true; break; }
      const cls = cover ? cover[i] : 0;
      // what the map says the ground is (forest, town, fields, a loch) wins over the height ramp; the coast band stays
      c = coast ? [196, 182, 140] : cls && COVER_RGB[cls] ? (cls === 10 ? COVER_RGB[cls] : mixRgb(rampAt(m), COVER_RGB[cls], 0.8)) : rampAt(m);
      if (cls === 10 && !(roads && roads[i])) { out[i * 3] = c[0]; out[i * 3 + 1] = c[1]; out[i * 3 + 2] = c[2]; continue; }   // inland water: flat, unlit
      const roof = built && built[i] > 0, road = !roof && roads && roads[i];
      if (roof) c = ROOF_RGB[(x * 7 + z * 13) % ROOF_RGB.length];      // a building's walls are steep but are not rock
      else if (road) c = ROAD_RGB[roads[i]] || c;
      if (slope > 0.45 && !roof && !road) c = mixRgb(c, [124, 120, 116], Math.min(1, (slope - 0.45) / 0.3));
      if (m > snow) c = mixRgb(c, [240, 242, 246], Math.min(1, (m - snow) / 250));
      // light: the normal of the drawn (exaggerated) surface against a north-west sun
      const nx = -dx * exaggeration, nz = -dz * exaggeration, nl = Math.hypot(nx, 1, nz);
      const light = Math.min(1.15, Math.max(0.55, 0.62 + 0.55 * (nx * sun[0] + sun[1] + nz * sun[2]) / (nl * sl)));
      c = c.map(v => v * light);
    }
    out[i * 3] = Math.round(Math.min(255, c[0])); out[i * 3 + 1] = Math.round(Math.min(255, c[1])); out[i * 3 + 2] = Math.round(Math.min(255, c[2]));
  }
  return out;
}

/** A landmark that fell in the sea (a coarse coast, a bridge's midpoint) moves to the nearest land within ~3 % of the map. Pure. */
export function ontoLand(landmarks, elev, size, fixes = []) {
  const reach = Math.max(3, Math.round(size * 0.03));
  return landmarks.map(l => {
    const cx = Math.round((l.x * SPAN + 0.5) * size), cz = Math.round((l.z * SPAN + 0.5) * size);
    const ok = (x, z) => x >= 0 && z >= 0 && x < size && z < size && elev[z * size + x] > 1;
    if (ok(cx, cz)) return l;
    let best = null;
    for (let dz = -reach; dz <= reach; dz++) for (let dx = -reach; dx <= reach; dx++) {
      const d = Math.hypot(dx, dz);
      if (d <= reach && ok(cx + dx, cz + dz) && (!best || d < best.d)) best = { d, x: cx + dx, z: cz + dz };
    }
    if (!best) return l;
    fixes.push(`landmark "${l.name}" stood in the sea on the elevation map; moved ${(best.d / size * 100).toFixed(1)} % of the map onto the nearest land`);
    return { ...l, x: +((best.x / size - 0.5) / SPAN).toFixed(3), z: +((best.z / size - 0.5) / SPAN).toFixed(3) };
  });
}
