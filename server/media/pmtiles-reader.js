/**
 * PMTiles v3 + Mapbox Vector Tile reader, no dependencies: reads only the tiles a world needs from a map archive
 * over HTTP byte ranges (Project NOMAD serves its Protomaps extracts at http://fraymus-home:8085/pmtiles/<file>).
 *
 * PMTiles v3 (github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md): a 127-byte header, a root directory, leaf
 * directories and tile data. Directories are varint-coded runs of Hilbert tile ids. Tiles here are gzip'd MVT
 * (github.com/mapbox/vector-tile-spec, v2): protobuf layers of features with tags and zig-zag delta geometry.
 * Pure functions are exported for tests; `openPmtiles(url)` does the I/O, with an in-memory cache per archive.
 */
import { gunzipSync, inflateSync } from 'node:zlib';

// ── PMTiles ─────────────────────────────────────────────────────────────────────────────────────────────────────
const u64 = (b, o) => Number(b.readBigUInt64LE(o));
export function parseHeader(b) {
  if (b.length < 127 || b.toString('latin1', 0, 7) !== 'PMTiles') throw new Error('not a PMTiles archive');
  if (b[7] !== 3) throw new Error(`PMTiles version ${b[7]} is not supported (3 is)`);
  const e7 = o => b.readInt32LE(o) / 1e7;
  return {
    rootOffset: u64(b, 8), rootLength: u64(b, 16), metadataOffset: u64(b, 24), metadataLength: u64(b, 32),
    leafOffset: u64(b, 40), leafLength: u64(b, 48), dataOffset: u64(b, 56), dataLength: u64(b, 64),
    internalCompression: b[97], tileCompression: b[98], tileType: b[99], minZoom: b[100], maxZoom: b[101],
    bounds: { west: e7(102), south: e7(106), east: e7(110), north: e7(114) },
  };
}

export function decompress(buf, kind) {
  if (kind === 0 || kind === 1) return buf;          // unknown / none
  if (kind === 2) return buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : inflateSync(buf);
  throw new Error(`compression ${kind} is not supported (gzip is)`);
}

function varints(buf) {
  let pos = 0;
  const next = () => {
    let v = 0, shift = 0, b;
    do { b = buf[pos++]; if (b === undefined) throw new Error('directory ends inside a number'); v += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80);
    return v;
  };
  return { next };
}

export function parseDirectory(buf) {
  const r = varints(buf), n = r.next(), e = Array.from({ length: n }, () => ({}));
  let id = 0;
  for (const x of e) { id += r.next(); x.tileId = id; }
  for (const x of e) x.runLength = r.next();
  for (const x of e) x.length = r.next();
  e.forEach((x, i) => { const v = r.next(); x.offset = v === 0 && i > 0 ? e[i - 1].offset + e[i - 1].length : v - 1; });
  return e;
}

/** Hilbert tile id (PMTiles): tiles of all lower zooms first, then the Hilbert index of (x, y) at z. */
export function zxyToTileId(z, x, y) {
  if (z > 26) throw new Error('zoom over 26');
  const n = 2 ** z;
  if (x < 0 || y < 0 || x >= n || y >= n) throw new Error(`tile ${z}/${x}/${y} is outside the world`);
  let acc = (4 ** z - 1) / 3, d = 0;
  for (let s = n / 2; s >= 1; s /= 2) {
    const rx = (x & s) > 0 ? 1 : 0, ry = (y & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) { if (rx === 1) { x = n - 1 - x; y = n - 1 - y; } const t = x; x = y; y = t; }
  }
  return acc + d;
}

export function findEntry(entries, tileId) {
  let lo = 0, hi = entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, c = entries[mid].tileId;
    if (c === tileId) return entries[mid];
    if (c < tileId) lo = mid + 1; else hi = mid - 1;
  }
  if (hi >= 0) { const e = entries[hi]; if (e.runLength === 0 || tileId - e.tileId < e.runLength) return e; }
  return null;
}

/** An archive read over HTTP byte ranges. `fetchRange(offset, length) → Buffer` may be supplied (tests). */
export function openPmtiles(url, { fetchImpl = fetch, fetchRange = null, timeoutMs = 20_000 } = {}) {
  const range = fetchRange || (async (offset, length) => {
    const r = await fetchImpl(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (r.status !== 206 && r.status !== 200) throw new Error(`map archive answered ${r.status}`);
    const b = Buffer.from(await r.arrayBuffer());
    return r.status === 200 ? b.subarray(offset, offset + length) : b;
  });
  let header = null;
  const dirs = new Map(), tiles = new Map();
  async function getHeader() { return header ??= parseHeader(await range(0, 127)); }
  async function dir(offset, length) {
    const k = `${offset}:${length}`;
    if (!dirs.has(k)) dirs.set(k, range(offset, length).then(b => parseDirectory(decompress(b, header.internalCompression))).catch(e => { dirs.delete(k); throw e; }));
    return dirs.get(k);
  }
  /** The raw (decompressed) tile, or null when the archive has none there. */
  async function tile(z, x, y) {
    const h = await getHeader();
    if (z < h.minZoom || z > h.maxZoom) return null;
    const k = `${z}/${x}/${y}`;
    if (tiles.has(k)) return tiles.get(k);
    const id = zxyToTileId(z, x, y);
    let entries = await dir(h.rootOffset, h.rootLength), out = null;
    for (let depth = 0; depth < 4; depth++) {
      const e = findEntry(entries, id);
      if (!e) break;
      if (e.runLength === 0) { entries = await dir(h.leafOffset + e.offset, e.length); continue; }
      out = decompress(await range(h.dataOffset + e.offset, e.length), h.tileCompression);
      break;
    }
    if (tiles.size > 400) tiles.clear();
    tiles.set(k, out);
    return out;
  }
  return { header: getHeader, tile, url };
}

// ── Mapbox Vector Tile ──────────────────────────────────────────────────────────────────────────────────────────
function pb(buf, start = 0, end = buf.length) {
  let pos = start;
  const varint = () => { let v = 0, shift = 0, b; do { b = buf[pos++]; v += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80); return v; };
  return {
    more: () => pos < end,
    tag: () => { const t = varint(); return { field: Math.floor(t / 8), wire: t & 7 }; },
    varint,
    bytes: () => { const n = varint(), s = pos; pos += n; return [s, s + n]; },
    fixed32: () => { const v = buf.readFloatLE(pos); pos += 4; return v; },
    fixed64: () => { const v = buf.readDoubleLE(pos); pos += 8; return v; },
    skip: wire => { if (wire === 0) varint(); else if (wire === 1) pos += 8; else if (wire === 2) { const n = varint(); pos += n; } else if (wire === 5) pos += 4; else throw new Error(`unknown wire type ${wire}`); },
  };
}
const zz = n => (n % 2 === 1 ? -(n + 1) / 2 : n / 2);
const packed = (buf, [s, e]) => { const r = pb(buf, s, e), out = []; while (r.more()) out.push(r.varint()); return out; };

function value(buf, [s, e]) {
  const r = pb(buf, s, e);
  let v = null;
  while (r.more()) {
    const { field, wire } = r.tag();
    if (field === 1) { const [a, b] = r.bytes(); v = buf.toString('utf8', a, b); }
    else if (field === 2) v = r.fixed32();
    else if (field === 3) v = r.fixed64();
    else if (field === 4 || field === 5) v = r.varint();
    else if (field === 6) v = zz(r.varint());
    else if (field === 7) v = !!r.varint();
    else r.skip(wire);
  }
  return v;
}

/** Geometry commands → arrays of [x, y] parts (points: one part of points; lines and rings: one part each). */
export function decodeGeometry(cmds) {
  const parts = [];
  let x = 0, y = 0, cur = null, i = 0;
  while (i < cmds.length) {
    const c = cmds[i++], id = c & 7, count = c >> 3;
    if (id === 1 || id === 2) {
      for (let k = 0; k < count; k++) {
        x += zz(cmds[i++]); y += zz(cmds[i++]);
        if (id === 1) { cur = [[x, y]]; parts.push(cur); } else cur?.push([x, y]);
      }
    } else if (id === 7) { if (cur?.length) cur.push([...cur[0]]); }
    else throw new Error(`unknown geometry command ${id}`);
  }
  return parts;
}

const TYPES = ['unknown', 'point', 'line', 'polygon'];
/** layers: { name: { extent, features: [{ type, props, parts }] } }. `only` limits which layers are decoded. */
export function decodeMvt(buf, { only = null } = {}) {
  const layers = {}, r = pb(buf);
  while (r.more()) {
    const { field, wire } = r.tag();
    if (field !== 3) { r.skip(wire); continue; }
    const [ls, le] = r.bytes(), l = pb(buf, ls, le);
    let name = null, extent = 4096;
    const keys = [], values = [], feats = [];
    while (l.more()) {
      const t = l.tag();
      if (t.field === 1) { const [a, b] = l.bytes(); name = buf.toString('utf8', a, b); }
      else if (t.field === 2) feats.push(l.bytes());
      else if (t.field === 3) { const [a, b] = l.bytes(); keys.push(buf.toString('utf8', a, b)); }
      else if (t.field === 4) values.push(l.bytes());
      else if (t.field === 5) extent = l.varint();
      else l.skip(t.wire);
    }
    if (only && !only.includes(name)) continue;
    const vals = values.map(v => value(buf, v));
    const features = feats.map(([fs, fe]) => {
      const f = pb(buf, fs, fe);
      let type = 0, tags = [], geom = [], id = null;
      while (f.more()) {
        const t = f.tag();
        if (t.field === 1) id = f.varint();
        else if (t.field === 2) tags = packed(buf, f.bytes());
        else if (t.field === 3) type = f.varint();
        else if (t.field === 4) geom = packed(buf, f.bytes());
        else f.skip(t.wire);
      }
      const props = {};
      for (let k = 0; k + 1 < tags.length; k += 2) props[keys[tags[k]]] = vals[tags[k + 1]];
      return { id, type: TYPES[type] || 'unknown', props, parts: decodeGeometry(geom) };
    });
    layers[name] = { extent, features };
  }
  return layers;
}

// ── tile maths (Web Mercator) ───────────────────────────────────────────────────────────────────────────────────
export const lonLatToTile = (lon, lat, z) => {
  const n = 2 ** z, r = lat * Math.PI / 180;
  return { x: (lon + 180) / 360 * n, y: (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n };
};
export const tileToLonLat = (x, y, z) => {
  const n = 2 ** z;
  return { lon: x / n * 360 - 180, lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI };
};
