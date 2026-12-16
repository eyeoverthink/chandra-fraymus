import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const KIT = fileURLToPath(new URL('./page-kit/city.js', import.meta.url));
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_VERTICES = 2_000_000;
const MAX_FRAMES = 20_000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;
const HASH = /^[a-f0-9]{64}$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const bad = message => Object.assign(new Error(message), { status: 400 });
const finite = n => typeof n === 'number' && Number.isFinite(n);

// Rebuilds a value from plain JSON parts only (objects, arrays, finite numbers, booleans, null and strings without
// control characters). Anything else, or anything nested absurdly deep, is refused, so what is written to disk is
// data we constructed rather than whatever object came in.
export function plainJson(value, depth = 0) {
  if (depth > 32) throw bad('city data is nested too deeply');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw bad('city data contains a non-finite number'); return value; }
  if (typeof value === 'string') return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (Array.isArray(value)) return value.map(v => plainJson(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw bad('city data contains a reserved key');
      if (value[key] !== undefined) out[key] = plainJson(value[key], depth + 1);
    }
    return out;
  }
  throw bad('city data contains a value that is not JSON');
}

function plainTake(take) {
  return {
    kind: take.kind, version: take.version, page: take.page, geometry_sha256: take.geometry_sha256,
    fov: take.fov, aspect: take.aspect, mode: take.mode, durationS: take.durationS,
    frames: take.frames.map(f => f.map(Number)),
  };
}

export function writeCitySnapshot(dir, city, kitPath = KIT) {
  const bytes = JSON.stringify(plainJson(city));
  const geometryHash = sha256(bytes);
  const rendererHash = sha256(readFileSync(kitPath));
  writeFileSync(join(dir, 'city.json'), bytes, 'utf8');
  writeFileSync(join(dir, 'city-export.json'), JSON.stringify({ version: 1, geometry_sha256: geometryHash, renderer_sha256: rendererHash }), 'utf8');
  return geometryHash;
}

export function sealCitySnapshot(dir, html) {
  const path = join(dir, 'city-export.json');
  const meta = parse(readFileSync(path), 'city metadata');
  meta.page_sha256 = sha256(Buffer.from(html, 'utf8'));
  writeFileSync(path, JSON.stringify(meta), 'utf8');
}

// Opens the file once and checks its size on that same descriptor, so the file cannot be swapped or grown between
// the size check and the read (a stat-then-read on the path leaves that window open).
function readBounded(path, max) {
  let fd;
  try {
    fd = openSync(path, 'r');
    if (fstatSync(fd).size > max) throw bad('city snapshot exceeds the size limit');
    const bytes = readFileSync(fd);
    if (bytes.length > max) throw bad('city snapshot exceeds the size limit');
    return bytes;
  } catch (e) {
    if (e.code === 'ENOENT') throw bad('this city has no structured snapshot; build a new city and record a new take');
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parse(bytes, label) {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch (e) { throw bad(`${label} is invalid JSON: ${e.message}`); }
}

function validateTake(take) {
  if (!take || take.kind !== 'chandra-take' || take.version !== 1) throw bad('a version 1 Chandra take is required');
  if (typeof take.page !== 'string' || !/^\/sites\/[a-z0-9][a-z0-9-]{0,80}\/$/.test(take.page)) throw bad('take.page must be a canonical /sites/<slug>/ path');
  if (!HASH.test(take.geometry_sha256 || '')) throw bad('take is not bound to a city snapshot; record a new take');
  if (!finite(take.fov) || take.fov <= 0 || take.fov >= Math.PI || !finite(take.aspect) || take.aspect <= 0) throw bad('take requires a valid vertical fov and numeric aspect');
  if (!['walk', 'fly'].includes(take.mode)) throw bad('invalid take mode');
  const frames = take.frames;
  if (!Array.isArray(frames) || frames.length < 2 || frames.length > MAX_FRAMES) throw bad(`take needs 2 to ${MAX_FRAMES} samples`);
  let prev = -Infinity;
  for (const f of frames) {
    if (!Array.isArray(f) || f.length !== 6 || !f.every(finite)) throw bad('each take sample must contain exactly six finite numbers');
    if (f[0] < 0 || f[0] < prev) throw bad('take times must be nonnegative and nondecreasing');
    prev = f[0];
  }
  if (prev <= frames[0][0] || prev - frames[0][0] > 60) throw bad('take duration must be positive and at most 60 seconds');
  if (!finite(take.durationS) || take.durationS !== prev) throw bad('take.durationS must equal the last sample timestamp');
}

function validateCity(city) {
  if (!city || city.ok !== true || !finite(city.radiusM) || city.radiusM <= 0 || city.radiusM > 5000) throw bad('unsupported city snapshot');
  if (!city.centre || !finite(city.centre.lat) || Math.abs(city.centre.lat) > 90 || !finite(city.centre.lon) || Math.abs(city.centre.lon) > 180) throw bad('invalid city centre');
  const point = p => Array.isArray(p) && p.length === 2 && p.every(n => finite(n) && Math.abs(n) <= 100_000);
  let polygonWork = 0, intersectingPolygons = 0, repeatedVertexPolygons = 0;
  const ring = r => {
    if (!Array.isArray(r) || r.length < 3 || r.length > 2000 || !r.every(point)) throw bad('unsupported city polygon');
    polygonWork += r.length * r.length;
    if (polygonWork > 10_000_000) throw bad('city polygon complexity exceeds the export limit');
    let area = 0, repeated = false, intersects = false;
    for (let i = 0; i < r.length; i++) {
      const a = r[i], b = r[(i + 1) % r.length];
      if (a[0] === b[0] && a[1] === b[1]) repeated = true;
      area += a[0] * b[1] - b[0] * a[1];
    }
    if (!Number.isFinite(area) || Math.abs(area) < 1e-8) throw bad('city polygon has zero area');
    const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const on = (a, b, p) => p[0] >= Math.min(a[0], b[0]) && p[0] <= Math.max(a[0], b[0]) && p[1] >= Math.min(a[1], b[1]) && p[1] <= Math.max(a[1], b[1]);
    for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) {
      if (j === i + 1 || (i === 0 && j === r.length - 1)) continue;
      const a = r[i], b = r[(i + 1) % r.length], c = r[j], d = r[(j + 1) % r.length];
      const abC = cross(a, b, c), abD = cross(a, b, d), cdA = cross(c, d, a), cdB = cross(c, d, b);
      if ((abC === 0 && on(a, b, c)) || (abD === 0 && on(a, b, d)) || (cdA === 0 && on(c, d, a)) || (cdB === 0 && on(c, d, b)) || (abC * abD < 0 && cdA * cdB < 0)) intersects = true;
    }
    if (repeated) repeatedVertexPolygons++;
    if (intersects) intersectingPolygons++;
  };
  for (const key of ['buildings', 'roads', 'green', 'water', 'signs']) if (!Array.isArray(city[key]) || city[key].length > 100_000) throw bad(`invalid city ${key}`);
  if (city.buildings.length > 5000) throw bad('too many city buildings');
  for (const b of city.buildings) {
    if (!b || !finite(b.h) || b.h <= 0 || b.h > 330) throw bad('invalid building height');
    if (b.col !== undefined && (!Array.isArray(b.col) || b.col.length !== 3 || !b.col.every(n => finite(n) && n >= 0 && n <= 1))) throw bad('invalid building color');
    ring(b.ring);
  }
  for (const r of city.roads) {
    if (!r || !finite(r.w) || r.w <= 0 || r.w > 100 || !Array.isArray(r.line) || r.line.length < 2 || r.line.length > 2000 || !r.line.every(point)) throw bad('invalid road geometry');
    for (let i = 1; i < r.line.length; i++) if (r.line[i][0] === r.line[i - 1][0] && r.line[i][1] === r.line[i - 1][1]) throw bad('road contains repeated adjacent points');
  }
  city.green.forEach(ring);
  city.water.forEach(ring);
  if (city.ground !== null) {
    const g = city.ground;
    if (!g || !Number.isInteger(g.size) || g.size < 2 || g.size > 257 || !finite(g.halfM) || g.halfM <= 0 || g.halfM > 10000 || !Array.isArray(g.h) || g.h.length !== g.size * g.size || !g.h.every(n => finite(n) && Math.abs(n) <= 100_000)) throw bad('invalid city ground grid');
  }
  return { intersectingPolygons, repeatedVertexPolygons };
}

export function buildMenderWorld({ take, sitesDir, kitPath = KIT }) {
  validateTake(take);
  const slug = take.page.split('/')[2];
  if (!SLUG.test(slug)) throw bad('invalid city site');
  const dir = join(sitesDir, slug);
  const page = parse(readBounded(join(dir, 'page.json'), 1024 * 1024), 'page metadata');
  if (page.slug !== slug || page.view !== 'city' || typeof page.title !== 'string' || typeof page.madeAt !== 'string' || !Number.isFinite(Date.parse(page.madeAt))) throw bad('site is not a completed NOMAD city');
  const meta = parse(readBounded(join(dir, 'city-export.json'), 4096), 'city metadata');
  const bytes = readBounded(join(dir, 'city.json'), 16 * 1024 * 1024);
  const digest = sha256(bytes);
  if (meta.version !== 1 || meta.geometry_sha256 !== digest || take.geometry_sha256 !== digest) throw bad('take and city snapshot do not match');
  const html = readBounded(join(dir, 'index.html'), 32 * 1024 * 1024);
  if (!HASH.test(meta.page_sha256 || '') || meta.page_sha256 !== sha256(html)) throw bad('city page has changed since the snapshot; rebuild the city and record a new take');
  const kit = readFileSync(kitPath);
  if (meta.renderer_sha256 !== sha256(kit)) throw bad('city renderer has changed since this snapshot; rebuild the city and record a new take');
  const city = parse(bytes, 'city snapshot');
  const polygonDiagnostics = validateCity(city);
  if ((typeof city.archive !== 'string' && city.archive !== null) || (typeof city.groundNote !== 'string' && city.groundNote !== null)) throw bad('city provenance is incomplete');
  const context = vm.createContext({ window: {} });
  vm.runInContext(kit.toString('utf8'), context, { filename: 'city.js', timeout: 1000 });
  let staticExport;
  try { staticExport = context.window.ChandraCity.exportStatic(city, MAX_VERTICES); }
  catch (e) { throw bad(`city geometry cannot be exported: ${e.message}`); }
  const result = {
    kind: 'chandra-mender-world', version: 1, coordinate_system: 'x-east-y-up-z-south-metres',
    name: page.title, site: { slug, page: take.page, geometry_sha256: digest },
    provenance: { source: 'NOMAD offline map', archive: city.archive, attribution: 'Buildings, streets and places: Protomaps © OpenStreetMap contributors (NOMAD offline map)', elevation_source: city.ground ? 'AWS Open Data Terrain Tiles (Terrarium)' : null, created_at: page.madeAt, centre: city.centre, ground_note: city.groundNote, renderer_sha256: meta.renderer_sha256 },
    geometry: staticExport.geometry, camera: plainTake(take), source_city: JSON.parse(bytes.toString('utf8')),
    limitations: [
      'Static NOMAD city geometry only; traffic, pedestrians, figures, weather, signals and live changes are excluded.',
      'Signs and their text, shader windows, textures, lighting, ambient occlusion, shadows and fog are excluded.',
      'Ground vertex colors are approximated as one flat color per triangle; road centerlines are solid rather than shader-dashed.',
      'Map polygon holes are already omitted by Chandra; building heights may be estimated. This is not a lossless or native editable scene.',
      `The source has ${polygonDiagnostics.intersectingPolygons} self-intersecting or self-touching polygons and ${polygonDiagnostics.repeatedVertexPolygons} with repeated adjacent vertices; the renderer used fan fallback on ${staticExport.fallbacks} polygons. Triangles can overlap or include degenerate faces.`,
      'The stored geographic centre is rounded to four decimal places; it is not an exact georeferencing transform.',
      'The geometry hash identifies the source city snapshot, not the exported mesh; renderer revision is recorded separately.'
    ],
  };
  return result;
}

export function exportMenderWorld(args) {
  const json = JSON.stringify(buildMenderWorld(args));
  if (Buffer.byteLength(json) > MAX_BYTES) throw bad('export exceeds the 64 MiB limit');
  return json;
}

export function installMenderExportRoutes(app, { sitesDir }) {
  app.post('/api/worlds/mender-export', (req, res, next) => {
    try {
      const world = buildMenderWorld({ take: req.body?.take, sitesDir });
      if (Buffer.byteLength(JSON.stringify(world)) > MAX_BYTES) throw bad('export exceeds the 64 MiB limit');
      res.setHeader('Content-Disposition', 'attachment; filename="chandra-mender-world.json"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.json(world);
    } catch (e) { if (e.status) res.status(e.status).json({ error: e.message }); else next(e); }
  });
}
