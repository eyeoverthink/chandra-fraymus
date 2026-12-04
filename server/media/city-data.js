/**
 * A street-level city around a point, from NOMAD's offline map (Protomaps z15 tiles): building outlines with heights,
 * roads by type, parks and water, and named shops and venues — all in local metres (x east, z south, y up), ready for
 * page-kit/city.js to extrude. Nothing is invented except a building's height where the map gives none, and that is a
 * stable estimate from its footprint (the same building always gets the same height), counted in `estimatedHeights`.
 *
 * Pure helpers are exported and tested; `cityData()` reads the tiles.
 */
import { listArchives, archiveAt, archiveFor } from './map-ground.js';
import { decodeMvt, lonLatToTile, tileToLonLat } from './pmtiles-reader.js';
import { pool } from './kiwix-http.js';
import { cityElevation } from './geo-terrain.js';

export const CITY_GROUND_SIZE = 129;

export const CITY_RADIUS_M = 600, CITY_MAX_BUILDINGS = 5000, CITY_MAX_SIGNS = 160;

// ── geometry (pure) ────────────────────────────────────────────────────────────────────────────────────────────
export function localFrame(centre) {
  const kx = 111320 * Math.cos(centre.lat * Math.PI / 180), kz = 110540;
  return {
    toLocal: (lon, lat) => [(lon - centre.lon) * kx, -(lat - centre.lat) * kz],
    toLonLat: (x, z) => ({ lon: centre.lon + x / kx, lat: centre.lat - z / kz }),
  };
}
/** Signed area (standard shoelace): positive when the ring runs counter-clockwise in (x, z). Rings are stored positive. */
export function ringArea(r) { let a = 0; for (let i = 0; i < r.length; i++) { const p = r[i], q = r[(i + 1) % r.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; }
export function pointInRing([x, z], r) {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, zi] = r[i], [xj, zj] = r[j];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
/** Sutherland–Hodgman: a polygon clipped to an axis-aligned box. */
export function clipRing(ring, [x0, z0, x1, z1]) {
  let out = ring;
  const edges = [[p => p[0] >= x0, (a, b) => [x0, a[1] + (b[1] - a[1]) * (x0 - a[0]) / (b[0] - a[0])]],
    [p => p[0] <= x1, (a, b) => [x1, a[1] + (b[1] - a[1]) * (x1 - a[0]) / (b[0] - a[0])]],
    [p => p[1] >= z0, (a, b) => [a[0] + (b[0] - a[0]) * (z0 - a[1]) / (b[1] - a[1]), z0]],
    [p => p[1] <= z1, (a, b) => [a[0] + (b[0] - a[0]) * (z1 - a[1]) / (b[1] - a[1]), z1]]];
  for (const [inside, cut] of edges) {
    const src = out; out = [];
    for (let i = 0; i < src.length; i++) {
      const cur = src[i], prev = src[(i + src.length - 1) % src.length];
      if (inside(cur)) { if (!inside(prev)) out.push(cut(prev, cur)); out.push(cur); }
      else if (inside(prev)) out.push(cut(prev, cur));
    }
    if (!out.length) break;
  }
  return out;
}
/** A line clipped to a box (each piece that is inside). */
export function clipLine(line, [x0, z0, x1, z1]) {
  const inside = p => p[0] >= x0 && p[0] <= x1 && p[1] >= z0 && p[1] <= z1, pieces = [];
  let cur = [];
  for (const p of line) { if (inside(p)) cur.push(p); else { if (cur.length > 1) pieces.push(cur); cur = []; } }
  if (cur.length > 1) pieces.push(cur);
  return pieces;
}
const round = v => Math.round(v * 10) / 10;
function simplify(ring, tol = 0.5) {
  // drop points that lie on the line through their neighbours (MVT outlines carry many)
  if (ring.length <= 4) return ring;
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const a = out.length ? out[out.length - 1] : ring[ring.length - 1], b = ring[i], c = ring[(i + 1) % ring.length];
    const cross = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / (Math.hypot(c[0] - a[0], c[1] - a[1]) || 1);
    if (cross > tol) out.push(b);
  }
  return out.length >= 3 ? out : ring;
}
const hash = s => { let h = 2166136261; for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967296; };
/** The height of a building the map gives none for: stable per building, larger footprints a little taller. */
export function estimateHeight(key, area) {
  const floors = area < 120 ? 2 : area < 400 ? 2 + Math.floor(hash(key) * 2) : area < 1500 ? 3 + Math.floor(hash(key) * 3) : 4 + Math.floor(hash(key) * 4);
  return floors * 3.3 + 0.6;
}

// road widths in metres by Protomaps kind_detail (else kind)
const ROAD_W = { motorway: 22, trunk: 18, primary: 15, secondary: 13, tertiary: 11, residential: 8, unclassified: 8, living_street: 6, service: 5, pedestrian: 6, footway: 2.4, sidewalk: 2, path: 2, cycleway: 2.2, steps: 2.2, crossing: 3 };
export function roadWidth(kind, detail) { return ROAD_W[detail] || (kind === 'major_road' ? 12 : kind === 'minor_road' ? 7 : kind === 'highway' ? 18 : kind === 'path' ? 2.2 : 0); }

// what a named place is, for its sign
const SIGN_KIND = {
  food: ['restaurant', 'fast_food', 'cafe', 'bar', 'pub', 'bakery', 'ice_cream', 'nightclub', 'biergarten', 'food_court'],
  shop: ['supermarket', 'convenience', 'alcohol', 'gift', 'florist', 'shoes', 'jewelry', 'clothes', 'books', 'copyshop', 'hairdresser', 'beauty', 'dry_cleaning', 'pet_grooming', 'massage', 'travel_agency', 'mobile_phone', 'electronics', 'department_store', 'mall', 'bicycle', 'car', 'car_repair', 'cleaning', 'optician', 'hardware', 'furniture', 'variety_store', 'tattoo'],
  money: ['bank', 'atm'],
  culture: ['theatre', 'museum', 'gallery', 'arts_centre', 'library', 'cinema', 'attraction', 'events_venue', 'theme_park', 'artwork'],
  civic: ['place_of_worship', 'school', 'college', 'university', 'townhall', 'post_office', 'police', 'fire_station', 'community_centre', 'social_facility', 'courthouse'],
  health: ['doctors', 'dentist', 'clinic', 'hospital', 'pharmacy', 'fitness_centre', 'sports_centre', 'swimming_pool'],
  stay: ['hotel', 'hostel', 'motel', 'guest_house'],
  park: ['park', 'garden', 'playground', 'pitch', 'dog_park'],
  transit: ['station', 'bus_station', 'parking', 'fuel', 'charging_station', 'car_rental', 'car_sharing', 'bicycle_rental'],
};
const KIND_TO_SIGN = Object.fromEntries(Object.entries(SIGN_KIND).flatMap(([cat, ks]) => ks.map(k => [k, cat])));
export function signCategory(kind) { return KIND_TO_SIGN[kind] || null; }

const GREEN = new Set(['park', 'grass', 'garden', 'playground', 'pitch', 'golf_course', 'recreation_ground', 'cemetery', 'village_green', 'forest', 'wood', 'meadow', 'nature_reserve', 'dog_park']);

// ── reading the map ────────────────────────────────────────────────────────────────────────────────────────────
/**
 * The city within radiusM of centre. Returns { ok, buildings: [{ring, h, kind, target?}], roads: [{line, w, major}],
 * green: [ring], water: [ring], signs: [{name, kind, cat, x, z}], start: {x, z, yaw}, stats } or { ok: false, note }.
 * Never throws.
 */
export async function cityData({ centre, radiusM = CITY_RADIUS_M, address = null }, { elevation = cityElevation } = {}) {
  try {
    const arc = archiveFor(await listArchives(), centre.lat, centre.lon);
    if (!arc) return { ok: false, note: `NOMAD has no map covering ${centre.lat}, ${centre.lon}` };
    if (arc.maxZoom < 15) return { ok: false, note: `the map for this area stops at zoom ${arc.maxZoom}; buildings need 15` };
    const a = archiveAt(arc.url), f = localFrame(centre), box = [-radiusM, -radiusM, radiusM, radiusM];
    const nw = f.toLonLat(-radiusM, -radiusM), se = f.toLonLat(radiusM, radiusM);
    const p0 = lonLatToTile(nw.lon, nw.lat, 15), p1 = lonLatToTile(se.lon, se.lat, 15);
    const cells = [];
    for (let y = Math.floor(p0.y); y <= Math.floor(p1.y); y++) for (let x = Math.floor(p0.x); x <= Math.floor(p1.x); x++) cells.push([x, y]);
    const tiles = await pool(cells, 6, async ([x, y]) => {
      const raw = await a.tile(15, x, y);
      return raw ? { x, y, L: decodeMvt(raw, { only: ['buildings', 'roads', 'pois', 'landuse', 'water'] }) } : null;
    });
    const buildings = [], roads = [], green = [], water = [], signs = [];
    let estimated = 0;
    for (const t of tiles.filter(Boolean)) {
      // each tile's features are clipped to the tile's own square, so pieces from neighbouring tiles meet instead of overlapping
      const tw = tileToLonLat(t.x, t.y, 15), te = tileToLonLat(t.x + 1, t.y + 1, 15);
      const [tx0, tz0] = f.toLocal(tw.lon, tw.lat), [tx1, tz1] = f.toLocal(te.lon, te.lat);
      const tileBox = [Math.max(tx0, box[0]), Math.max(tz0, box[1]), Math.min(tx1, box[2]), Math.min(tz1, box[3])];
      if (tileBox[0] >= tileBox[2] || tileBox[1] >= tileBox[3]) continue;
      const local = (L, ring) => ring.map(([px, py]) => { const ll = tileToLonLat(t.x + px / L.extent, t.y + py / L.extent, 15); return f.toLocal(ll.lon, ll.lat); });
      const outers = (L, feat) => {
        // MVT: rings with the first ring's winding are outer rings, the others holes (holes are not drawn)
        const rings = feat.parts.map(p => local(L, p)); if (!rings.length) return [];
        const s = Math.sign(ringArea(rings[0]));
        return rings.filter(r => Math.sign(ringArea(r)) === s);
      };
      const B = t.L.buildings;
      for (const feat of B?.features || []) {
        if (feat.type !== 'polygon') continue;
        for (const r of outers(B, feat)) {
          const ring = simplify(clipRing(r, tileBox).map(([x, z]) => [round(x), round(z)]));
          if (ring.length < 3) continue;
          const area = Math.abs(ringArea(ring));
          if (area < 6) continue;
          const mapped = Number(feat.props.height) > 0;
          const h = mapped ? Math.min(330, Number(feat.props.height)) : estimateHeight(`${feat.id ?? ''}:${ring[0]}`, area);
          if (!mapped) estimated++;
          buildings.push({ ring: ringArea(ring) < 0 ? ring.reverse() : ring, h: round(h), kind: String(feat.props.kind_detail || feat.props.kind || 'building'), num: feat.props.addr_housenumber ?? null });
        }
      }
      const R = t.L.roads;
      for (const feat of R?.features || []) {
        if (feat.type !== 'line' || feat.props.kind === 'rail' || feat.props.kind === 'ferry') continue;
        const w = roadWidth(feat.props.kind, feat.props.kind_detail);
        if (!w || feat.props.is_tunnel || Number(feat.props.layer) < 0) continue;
        for (const part of feat.parts) for (const piece of clipLine(local(R, part), tileBox))
          roads.push({ line: piece.map(([x, z]) => [round(x), round(z)]), w, major: feat.props.kind === 'major_road' || feat.props.kind === 'highway', path: feat.props.kind === 'path', name: feat.props.name || null });
      }
      for (const [layer, into, test] of [['landuse', green, p => GREEN.has(p.kind)], ['water', water, () => true]]) {
        const Ly = t.L[layer];
        for (const feat of Ly?.features || []) {
          if (feat.type !== 'polygon' || !test(feat.props)) continue;
          for (const r of outers(Ly, feat)) { const ring = clipRing(r, tileBox).map(([x, z]) => [round(x), round(z)]); if (ring.length >= 3 && Math.abs(ringArea(ring)) > 20) into.push(ringArea(ring) < 0 ? ring.reverse() : ring); }
        }
      }
      const P = t.L.pois;
      for (const feat of P?.features || []) {
        const name = feat.props['name:en'] || feat.props.name, cat = signCategory(feat.props.kind);
        if (feat.type !== 'point' || !name || !cat) continue;
        const [x, z] = local(P, [feat.parts[0][0]])[0];
        if (x < tileBox[0] || x > tileBox[2] || z < tileBox[1] || z > tileBox[3]) continue;
        signs.push({ name: String(name).slice(0, 40), kind: String(feat.props.kind), cat, x: round(x), z: round(z) });
      }
    }
    // the nearest buildings first when there are too many; signs nearest first
    const dist = b => Math.hypot(b.ring[0][0], b.ring[0][1]);
    buildings.sort((p, q) => dist(p) - dist(q)); buildings.length = Math.min(buildings.length, CITY_MAX_BUILDINGS);
    const seen = new Set();
    const uniqSigns = signs.filter(s => { const k = `${s.name}|${Math.round(s.x / 20)}|${Math.round(s.z / 20)}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((p, q) => Math.hypot(p.x, p.z) - Math.hypot(q.x, q.z)).slice(0, CITY_MAX_SIGNS);
    // the address: the building under the centre (findAddress places it on the building with that number)
    let target = buildings.find(b => pointInRing([0, 0], b.ring)) || buildings.filter(b => address && String(b.num) === String(address.number)).sort((p, q) => dist(p) - dist(q))[0] || null;
    if (target) target.target = true;
    // the address itself gets the first sign, on its building's street side
    if (target && address) {
      const c = target.ring.reduce((m, p) => [m[0] + p[0] / target.ring.length, m[1] + p[1] / target.ring.length], [0, 0]);
      const title = `${address.number} ${address.street}`.split(' ').map(w => w ? w[0].toUpperCase() + w.slice(1) : w).join(' ');
      uniqSigns.unshift({ name: title.slice(0, 40), kind: 'address', cat: 'address', x: round(c[0]), z: round(c[1]) });
    }
    const start = startPoint(target, roads);
    // the address sign stands outside the building's street-facing wall, not at its centre (inside a large building)
    if (target && uniqSigns[0]?.cat === 'address') {
      let best = null;
      const r = target.ring;
      for (let i = 0; i < r.length; i++) {
        const [ax, az] = r[i], [bx, bz] = r[(i + 1) % r.length], dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1;
        const u = Math.max(0, Math.min(1, ((start.x - ax) * dx + (start.z - az) * dz) / L2)), px = ax + u * dx, pz = az + u * dz, d = Math.hypot(px - start.x, pz - start.z);
        if (!best || d < best.d) best = { x: px, z: pz, d };
      }
      if (best) { const k = Math.min(2, best.d) / (best.d || 1); uniqSigns[0].x = round(best.x + (start.x - best.x) * k); uniqSigns[0].z = round(best.z + (start.z - best.z) * k); }
    }
    const ground = await groundFor(centre, radiusM, elevation);
    return { ok: true, archive: arc.name, radiusM, centre: { lat: +Number(centre.lat).toFixed(4), lon: +Number(centre.lon).toFixed(4) }, ground: ground.grid, groundNote: ground.note, buildings, roads, green, water, signs: uniqSigns, start, target: target ? { h: target.h } : null,
      stats: { relief: ground.grid ? ground.grid.relief : 0, buildings: buildings.length, mappedHeights: buildings.length - estimated, estimatedHeights: estimated, roads: roads.length, signs: uniqSigns.length, green: green.length, water: water.length, tiles: tiles.filter(Boolean).length } };
  } catch (e) {
    return { ok: false, note: `NOMAD's maps could not be read for the city: ${String(e.message).slice(0, 160)}` };
  }
}

/** Where to stand: on the street nearest the address's building, facing it. Pure. */
export function startPoint(target, roads) {
  const c = target ? target.ring.reduce((s, p) => [s[0] + p[0] / target.ring.length, s[1] + p[1] / target.ring.length], [0, 0]) : [0, 0];
  let best = null;
  for (const r of roads) {
    if (r.path) continue;
    for (let i = 1; i < r.line.length; i++) {
      const [ax, az] = r.line[i - 1], [bx, bz] = r.line[i], dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1;
      const u = Math.max(0, Math.min(1, ((c[0] - ax) * dx + (c[1] - az) * dz) / L2)), px = ax + u * dx, pz = az + u * dz;
      const d = Math.hypot(px - c[0], pz - c[1]);
      if (!best || d < best.d) best = { x: px, z: pz, d, dx, dz, w: r.w };
    }
  }
  if (!best || best.d > 150) best = { x: c[0], z: c[1] + 30, d: 30 };
  // no building to face (a named place, not an address): look down the street
  if (!target && best.dx != null) {
    // on the right-hand sidewalk, not in the traffic lane
    const L = Math.hypot(best.dx, best.dz) || 1, off = (best.w || 8) / 2 + 2.5;
    return { x: round(best.x - best.dz / L * off), z: round(best.z + best.dx / L * off), yaw: +Math.atan2(best.dx, -best.dz).toFixed(3) };
  }
  // back off the kerb a little toward the far side of the street, and face the building
  const yaw = Math.atan2(c[0] - best.x, -(c[1] - best.z));
  return { x: round(best.x), z: round(best.z), yaw: +yaw.toFixed(3) };
}

/**
 * The real ground under the city: metres above its lowest point on a CITY_GROUND_SIZE² grid covering ±1.25 × radius.
 * Below sea level counts as sea level, so the sea and a lake bed are flat (the renderer levels water too). Never throws:
 * without elevation tiles (offline, not cached) the city is flat and `note` says why.
 */
export async function groundFor(centre, radiusM, elevation = cityElevation) {
  try {
    const e = await elevation({ centre, halfM: radiusM * 1.25 }, { size: CITY_GROUND_SIZE });
    let lo = Infinity, hi = -Infinity;
    const v = Array.from(e.elev, m => Math.max(0, m));
    for (const m of v) { if (m < lo) lo = m; if (m > hi) hi = m; }
    return { grid: { size: e.size, halfM: e.halfM, base: Math.round(lo * 10) / 10, relief: Math.round((hi - lo) * 10) / 10, h: v.map(m => Math.round((m - lo) * 10) / 10) }, note: null };
  } catch (err) {
    return { grid: null, note: `the ground is drawn flat: elevation tiles unavailable (${String(err.message).slice(0, 120)})` };
  }
}

/** Height of the ground at (x, z) from a grid made by groundFor (bilinear; clamped at the edge). Pure; city.js has the same. */
export function groundAt(grid, x, z) {
  if (!grid) return 0;
  const n = grid.size, step = (2 * grid.halfM) / (n - 1);
  const fx = Math.max(0, Math.min(n - 1.001, (x + grid.halfM) / step)), fz = Math.max(0, Math.min(n - 1.001, (z + grid.halfM) / step));
  const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, w = fz - j, h = grid.h;
  return (h[j * n + i] * (1 - u) + h[j * n + i + 1] * u) * (1 - w) + (h[(j + 1) * n + i] * (1 - u) + h[(j + 1) * n + i + 1] * u) * w;
}
