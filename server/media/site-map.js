// "Find us" location card for site starters (round 10, 2026-12-09). Static, offline and privacy-safe: an inline SVG drawn
// at build time from the address's coordinates. Nothing is requested when a visitor opens the page (the page's CSP stays
// img-src 'self' data:, no frame, no script), and the build asks nobody for anything.
//
// Two looks, both pure functions of their input (same input → same bytes):
//   - the location card (default): a graticule and rings centred on the pin, a compass arrow, the pin. It claims no
//     street detail (it is not a map of the streets), so it needs no "not to scale" caveat; the coordinates sit in the
//     caption and two links go out on a click (OpenStreetMap, Google Maps directions), never on load;
//   - a real vector map (opt-in, brief.siteMap = 'offline'): when an offline Protomaps archive on this network covers the
//     point (Project NOMAD, http://fraymus-home:8085/pmtiles/… on the tailnet; see map-ground.js), the roads, water, parks
//     and buildings around it are drawn from it, once, at build time. No archive, an error or a timeout → the card.
//     Nothing from the public internet is ever asked.
import { listArchives, archiveFor, archiveAt } from './map-ground.js';
import { decodeMvt, lonLatToTile } from './pmtiles-reader.js';

export const MAP_W = 640, MAP_H = 480;
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const r1 = v => Math.round(v * 10) / 10;

/** { lat, lng } when both are finite and on the globe, else null. Pure. */
export function validGeo(geo) {
  const lat = Number(geo?.lat), lng = Number(geo?.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

/** "47.3769° N, 8.5417° E" in the page's number format. Pure. */
export function coordsLabel(geo, lang = 'en') {
  const g = validGeo(geo);
  if (!g) return '';
  let nf;
  try { nf = new Intl.NumberFormat(lang, { minimumFractionDigits: 4, maximumFractionDigits: 4, useGrouping: false }); } catch { nf = new Intl.NumberFormat('en', { minimumFractionDigits: 4, maximumFractionDigits: 4, useGrouping: false }); }
  return `${nf.format(Math.abs(g.lat))}° ${g.lat < 0 ? 'S' : 'N'}, ${nf.format(Math.abs(g.lng))}° ${g.lng < 0 ? 'W' : 'E'}`;
}

/** The two click-out links (never loaded with the page). Pure. */
export function mapLinks({ geo, query = '' } = {}) {
  const g = validGeo(geo);
  if (g) return { open: `https://www.openstreetmap.org/?mlat=${g.lat}&mlon=${g.lng}#map=16/${g.lat}/${g.lng}`, directions: `https://www.google.com/maps/dir/?api=1&destination=${g.lat},${g.lng}` };
  const q = String(query || '').trim();
  return q ? { open: `https://www.openstreetmap.org/search?query=${encodeURIComponent(q)}`, directions: null } : { open: null, directions: null };
}

const hash = s => { let h = 2166136261; for (const ch of String(s)) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0; return h >>> 0; };
const PIN = 'M0,-46c-14,0-25,11-25,25c0,19,25,45,25,45s25-26,25-45c0-14-11-25-25-25z';

/**
 * The card as an SVG string. { geo?, art?, title, seed } → '<svg …>'. Colours come from the page's CSS classes (.m-*), so
 * it follows the palette and passes the page's contrast checks. art: { water, parks, buildings: [d…], roads: { major,
 * minor, path: [d…] } } from offlineMapArt(), drawn under the pin.
 */
export function locationCardSvg({ geo = null, art = null, title = '', seed = '' } = {}) {
  const g = validGeo(geo), W = MAP_W, H = MAP_H, cx = W / 2, cy = H / 2;
  const id = `map-${(hash(`${seed}|${g ? `${g.lat},${g.lng}` : ''}`)).toString(36)}`;
  const parts = [`<rect class="m-bg" width="${W}" height="${H}"/>`];
  if (art) {
    const group = (cls, list) => (list?.length ? `<path class="${cls}" d="${esc(list.join(''))}"/>` : '');
    parts.push(group('m-park', art.parks), group('m-water', art.water), group('m-bld', art.buildings), group('m-road m-road--path', art.roads?.path), group('m-road m-road--minor', art.roads?.minor), group('m-road m-road--major', art.roads?.major));
  } else {
    // graticule every 80 units, rings every 90, shifted by the coordinates' fraction so two places differ a little
    const h = hash(`${seed}|${g ? `${g.lat.toFixed(3)},${g.lng.toFixed(3)}` : ''}`), off = (h % 80);
    const lines = [];
    for (let x = (cx % 80) - 80 + (off % 7); x < W; x += 80) lines.push(`M${r1(x)},0V${H}`);
    for (let y = (cy % 80) - 80 + (off % 5); y < H; y += 80) lines.push(`M0,${r1(y)}H${W}`);
    parts.push(`<path class="m-grid" d="${lines.join('')}"/>`);
    parts.push(...[90, 180, 270].map(r => `<circle class="m-ring" cx="${cx}" cy="${cy}" r="${r}"/>`));
    parts.push(`<path class="m-axis" d="M${cx},0V${H}M0,${cy}H${W}"/>`);
    // compass: a north arrow top-right
    parts.push('<g transform="translate(590,70)"><path class="m-n" d="M0,-34L12,10L0,2L-12,10z"/><path class="m-n-line" d="M0,16V30"/></g>');
  }
  parts.push(`<g transform="translate(${cx},${cy + 24})"><ellipse class="m-shadow" cx="0" cy="22" rx="22" ry="6"/><path class="m-pin" d="${PIN}"/><circle class="m-pin-dot" cx="0" cy="-22" r="9"/></g>`);
  return `<svg class="map-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="${id}"><title id="${id}">${esc(title)}</title>${parts.join('')}</svg>`;
}

/** The CSS for the card (palette variables only). */
export const MAP_CSS = '.loc .stack{display:grid;gap:1.5rem}.loc figure.map{margin:0;border:1px solid var(--line)}.loc figure.map svg{display:block;width:100%;height:auto}.loc figure.map figcaption{padding:.6rem .9rem;font:600 .8rem/1.4 var(--body);letter-spacing:.08em;color:var(--muted);background:var(--bg);border-top:1px solid var(--line)}'
  + '.m-bg{fill:var(--bg)}.m-grid,.m-axis,.m-n-line{fill:none;stroke:var(--line);stroke-width:1;opacity:.55}.m-axis{opacity:.9}.m-ring{fill:none;stroke:var(--line);stroke-width:1.5;stroke-dasharray:4 7;opacity:.8}.m-n{fill:var(--muted)}'
  + '.m-water{fill:var(--accent);opacity:.28}.m-park{fill:var(--accent);opacity:.12}.m-bld{fill:var(--line);opacity:.7}.m-road{fill:none;stroke:var(--muted);stroke-linecap:round;stroke-linejoin:round}.m-road--major{stroke-width:5}.m-road--minor{stroke-width:2.5;opacity:.8}.m-road--path{stroke-width:1.2;stroke-dasharray:3 3;opacity:.7}'
  + '.m-shadow{fill:var(--text);opacity:.18}.m-pin{fill:var(--accent);stroke:var(--bg);stroke-width:3}.m-pin-dot{fill:var(--on-accent)}';

// ── the optional real map, from an offline archive on this network ──────────────────────────────────────────────────
const SPAN_TILES = 3, MAP_ZOOM = 15, MAX_PATH = 24_000;
const ring = pts => `M${pts.map(p => `${r1(p[0])},${r1(p[1])}`).join('L')}`;

/**
 * Roads, water, parks and buildings around a point as SVG path data in card units (MAP_W × MAP_H, the point at the
 * centre), from an offline PMTiles archive. deps: { list, tile } for tests; by default NOMAD's archives
 * (NOMAD_MAPS_URL, else NOMAD_KIWIX_URL's host). Never throws: → { art } or { art: null, why }. Reads at most 9 tiles.
 */
export async function offlineMapArt(geo, { list = null, tile = null, zoom = MAP_ZOOM, timeoutMs = 20_000 } = {}) {
  const g = validGeo(geo);
  if (!g) return { art: null, why: 'no coordinates' };
  const run = async () => {
    const archives = list || await listArchives();
    const a = archiveFor(archives, g.lat, g.lng);
    if (!a || a.maxZoom < 12) return { art: null, why: 'no offline map archive covers this point' };
    const z = Math.min(zoom, a.maxZoom), t0 = lonLatToTile(g.lng, g.lat, z);
    const read = tile || ((zz, x, y) => archiveAt(a.url)?.tile(zz, x, y));
    const tx = Math.floor(t0.x), ty = Math.floor(t0.y);
    const px = 256 * 1.0, scale = MAP_H / (px * 1.6);          // the card shows ~1.6 tiles of height
    const art = { water: [], parks: [], buildings: [], roads: { major: [], minor: [], path: [] } };
    let size = 0, tiles = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      let buf;
      try { buf = await read(z, tx + dx, ty + dy); } catch { continue; }
      if (!buf) continue;
      tiles++;
      let layers;
      try { layers = decodeMvt(buf, { only: ['water', 'landuse', 'earth', 'roads', 'buildings', 'natural'] }); } catch { continue; }
      // tile units → card units, the point at the centre
      const at = (ext, x, y) => [MAP_W / 2 + ((tx + dx + x / ext) - t0.x) * 256 * scale, MAP_H / 2 + ((ty + dy + y / ext) - t0.y) * 256 * scale];
      const inView = p => p[0] > -40 && p[0] < MAP_W + 40 && p[1] > -40 && p[1] < MAP_H + 40;
      for (const [name, layer] of Object.entries(layers)) {
        for (const f of layer.features) {
          const bucket = name === 'water' && f.type === 'polygon' ? art.water
            : name === 'landuse' && f.type === 'polygon' && /park|forest|wood|grass|garden|recreation|nature|golf|meadow/.test(`${f.props.kind || ''} ${f.props.landuse || ''}`) ? art.parks
            : name === 'buildings' && f.type === 'polygon' ? art.buildings
            : name === 'roads' && f.type === 'line' ? (/highway|major/.test(f.props.kind || '') ? art.roads.major : /path|pedestrian|footway|other/.test(f.props.kind || '') ? art.roads.path : art.roads.minor)
            : null;
          if (!bucket) continue;
          for (const part of f.parts) {
            const pts = part.map(([x, y]) => at(layer.extent, x, y));
            if (pts.length < 2 || !pts.some(inView)) continue;
            const d = f.type === 'polygon' ? `${ring(pts)}z` : ring(pts);
            if (size + d.length > MAX_PATH) continue;
            bucket.push(d); size += d.length;
          }
        }
      }
    }
    if (!tiles) return { art: null, why: 'the archive has no tiles here' };
    return { art, source: a.name, tiles, bytes: size };
  };
  try { return await Promise.race([run(), new Promise((_, rej) => setTimeout(() => rej(new Error('the offline map timed out')), timeoutMs))]); }
  catch (e) { return { art: null, why: String(e.message).slice(0, 200) }; }
}
