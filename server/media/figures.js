/**
 * Characters in walkable cities (phase 3): a 3-D model from the shelf placed in a city page. The page cannot fetch
 * (its security policy), so the figure travels as a script beside it — figures.js sets window.__chandraFigures and
 * calls ChandraCity.setFigures. The model is slimmed to ≤ FIGURE_TRIANGLES (model-prep.simplify), scaled to a real
 * height with its feet at y 0, and sent as base64: 9 floats a triangle and one RGB colour a triangle.
 * Older city pages carry an older copy of the city kit inline; placing a character swaps in the current one.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITES_DIR } from './page-builder.js';
import { parseGlb } from './looks/mesh3d.js';
import { simplify, bounds } from './looks/model-prep.js';
import { shelfFile } from './looks/convert.js';
import { mediaMetaFor } from './media-meta.js';

export const FIGURE_TRIANGLES = 20000, MAX_FIGURES = 12;
const CITY_KIT = join(fileURLToPath(new URL('.', import.meta.url)), 'page-kit', 'city.js');
const SLUG = /^[a-z0-9][a-z0-9-]{0,90}$/;

/** Pure: a mesh → the page's figure data (feet at 0, centred, `height` metres tall). */
export function figurePayload(mesh, { height = 1.7, maxTriangles = FIGURE_TRIANGLES } = {}) {
  const m = mesh.indices.length / 3 > maxTriangles ? simplify(mesh, maxTriangles).mesh : mesh;
  const B = bounds(m.positions), s = height / Math.max(1e-6, B.size[1]), cx = (B.min[0] + B.max[0]) / 2, cz = (B.min[2] + B.max[2]) / 2;
  const n = m.indices.length / 3, tris = new Float32Array(n * 9), cols = new Uint8Array(n * 3);
  for (let t = 0; t < n; t++) {
    const rgb = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const v = m.indices[t * 3 + k];
      tris[t * 9 + k * 3] = (m.positions[v * 3] - cx) * s; tris[t * 9 + k * 3 + 1] = (m.positions[v * 3 + 1] - B.min[1]) * s; tris[t * 9 + k * 3 + 2] = (m.positions[v * 3 + 2] - cz) * s;
      if (m.colors) for (let c = 0; c < 3; c++) rgb[c] += m.colors[v * 4 + c] / 3; else { rgb[0] += 196 / 3; rgb[1] += 182 / 3; rgb[2] += 164 / 3; }
    }
    cols[t * 3] = rgb[0]; cols[t * 3 + 1] = rgb[1]; cols[t * 3 + 2] = rgb[2];
  }
  return { tris: Buffer.from(tris.buffer).toString('base64'), cols: Buffer.from(cols.buffer).toString('base64'), triangles: n, height, coloured: !!m.colors };
}

/** Pure: index.html with the city kit's inline block replaced by `kit` (the block that defines window.ChandraCity). */
export function withCurrentKit(html, kit) {
  const mark = html.indexOf('window.ChandraCity = {');
  if (mark < 0) return null;
  const open = html.lastIndexOf('<script>', mark), close = html.indexOf('</script>', mark);
  if (open < 0 || close < 0) return null;
  return html.slice(0, open + '<script>'.length) + kit + html.slice(close);
}

/** Place (or replace) a character from the shelf in a city page. */
export function placeCharacter({ site, model, name = null, about = null, height = 1.7, at = null }) {
  const slug = String(site || '').replace(/^\/?sites\//, '').replace(/\/.*$/, '');
  if (!SLUG.test(slug)) throw Object.assign(new Error('give the city page (its /sites/<name> address)'), { status: 400 });
  const dir = join(SITES_DIR, slug), page = join(dir, 'index.html');
  if (!existsSync(page)) throw Object.assign(new Error(`no page at /sites/${slug}`), { status: 404 });
  let html = readFileSync(page, 'utf8');
  if (!html.includes('ChandraCity.mount')) throw Object.assign(new Error('that page is not a walkable city (characters stand in city pages)'), { status: 422 });
  const path = shelfFile(model);
  if (!/\.glb$/i.test(path)) throw Object.assign(new Error('give a 3-D model (.glb) from the shelf'), { status: 400 });
  const h = Math.max(0.3, Math.min(30, Number(height) || 1.7));
  const meta = mediaMetaFor([basename(path)]).get(basename(path));
  const payload = figurePayload(parseGlb(readFileSync(path)), { height: h });
  const fig = { id: basename(path).replace(/\.glb$/i, ''), name: String(name || meta?.prompt || 'A character').slice(0, 80), about: String(about || meta?.prompt || '').slice(0, 600), height: h,
    ...(Array.isArray(at) && at.length === 2 && at.every(Number.isFinite) ? { at } : {}), tris: payload.tris, cols: payload.cols };
  // the list lives in figures.json; figures.js is written from it
  const listFile = join(dir, 'figures.json');
  let list = []; try { list = existsSync(listFile) ? JSON.parse(readFileSync(listFile, 'utf8')) : []; } catch (e) { console.error('[figures] list:', e.message); }
  list = list.filter(f => f.id !== fig.id).concat(fig).slice(-MAX_FIGURES);
  writeFileSync(listFile, JSON.stringify(list));
  writeFileSync(join(dir, 'figures.js'), `(function(){var f=${JSON.stringify(list)};window.__chandraFigures=f;if(window.ChandraCity&&ChandraCity.setFigures)ChandraCity.setFigures(f);})();\n`);
  // the page: the current city kit (older pages carry one without characters) and the figures script, once
  const kit = readFileSync(CITY_KIT, 'utf8'), fresh = withCurrentKit(html, kit);
  if (fresh) html = fresh;
  if (!html.includes('src="figures.js"')) html = html.replace(/<\/body>/i, '<script src="figures.js"></script>\n</body>');
  writeFileSync(page, html);
  return { site: `/sites/${slug}/`, figure: fig.name, model: basename(path), triangles: payload.triangles, coloured: payload.coloured, height: h, figures: list.length, kitRefreshed: !!fresh };
}

export function createFigureTools() {
  return [{ name: 'world.place_character', group: 'world', risk: 'safe', ownsReply: true,
    description: 'Put a 3-D character (a .glb model from the shelf, best after looks.model_prep) into a walkable city page, so you meet it when you walk there: it stands on the ground near where the walk starts (or at given city coordinates in metres), casts a shadow, blocks your way, and Enter shows its name and description. Up to 12 characters a city.',
    parameters: { type: 'object', properties: { site: { type: 'string', maxLength: 120, description: 'The city page, e.g. /sites/union-square-ab12cd' }, model: { type: 'string', maxLength: 160, description: 'Shelf file name of the .glb' }, name: { type: 'string', maxLength: 80 }, about: { type: 'string', maxLength: 600 }, height: { type: 'number', minimum: 0.3, maximum: 30, description: 'How tall it stands, in metres (default 1.7)' } }, required: ['site', 'model'], additionalProperties: false },
    execute: async ({ args }) => { const r = placeCharacter(args); return { ...r, replyToUser: `${r.figure} now stands in ${r.site} (${r.triangles.toLocaleString()} triangles, ${r.height} m tall${r.coloured ? '' : ', uncoloured — run looks.model_prep for colour'}). Walk there; Enter near it shows its card.` }; } }];
}

export function installFigureRoutes(app) {
  app.post('/api/worlds/place-character', (req, res, next) => { try { res.json(placeCharacter(req.body || {})); } catch (e) { if (e.status) res.status(e.status).json({ error: e.message }); else next(e); } });
}
