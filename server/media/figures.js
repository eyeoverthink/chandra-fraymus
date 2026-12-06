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
import { getEntity as getCastPerson } from '../cast/store.js';
import { mediaMetaFor } from './media-meta.js';
import { parseGlb as parseRigged, posed } from '../../client/src/fraymus/glb.js';
import { blockers, freeSpot, citySpecFromPage, walkStart, defaultSpot, facing, COMPASS, angleDiff } from './placement.js';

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
  let r = 0; for (let i = 0; i < tris.length; i += 3) r = Math.max(r, Math.hypot(tris[i], tris[i + 2]));
  return { tris: Buffer.from(tris.buffer).toString('base64'), cols: Buffer.from(cols.buffer).toString('base64'), triangles: n, height, coloured: !!m.colors, r: +r.toFixed(2) };
}

/**
 * Pure: a rigged model (.glb with a skin and clips) baked into a clip the city page can play without skinning: the
 * clip is posed on the full model at `frames` moments, the model is slimmed by the same grid clustering as
 * model-prep.simplify (each cell's vertices averaged, so the slim figure moves exactly as the full one), positions are
 * metres (feet at 0 in the rest pose, centred) stored as 16-bit integers. → { anim, r, triangles } or { error }.
 */
export const ANIM_TRIANGLES = 8000, ANIM_FRAMES = 24;
export function animatedPayload(buf, { clip = 'walk', height = 1.7, maxTriangles = ANIM_TRIANGLES, frames = ANIM_FRAMES } = {}) {
  const v = parseRigged(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  if (!v.skin) return { error: 'this model is not rigged: rig it first (looks.character_rig)' };
  const C = v.skin.clips.find(c => c.name === clip);
  if (!C) return { error: `this model has no "${clip}" clip (it has ${v.skin.clips.map(c => c.name).join(', ') || 'none'})` };
  const P = v.positions, n = P.length / 3;
  // the slimming grid: the cell size model-prep.simplify would choose, applied to vertices so every frame is averaged per cell
  const { cells } = simplify({ positions: P, indices: v.indices }, maxTriangles);
  const B = bounds(P), of = new Int32Array(n); let k = n;
  if (cells) {
    const step = Math.max(...B.size) / cells, key = new Map();
    for (let i = 0; i < n; i++) {
      const kk = `${Math.floor((P[i * 3] - B.min[0]) / step)},${Math.floor((P[i * 3 + 1] - B.min[1]) / step)},${Math.floor((P[i * 3 + 2] - B.min[2]) / step)}`;
      let id = key.get(kk); if (id === undefined) { id = key.size; key.set(kk, id); } of[i] = id;
    }
    k = key.size;
  } else for (let i = 0; i < n; i++) of[i] = i;
  const count = new Uint32Array(k); for (let i = 0; i < n; i++) count[of[i]]++;
  const seen = new Set(), idx = [];
  for (let t = 0; t < v.indices.length; t += 3) {
    const a = of[v.indices[t]], b = of[v.indices[t + 1]], c = of[v.indices[t + 2]];
    if (a === b || b === c || a === c) continue;
    const key = [a, b, c].sort((x, y) => x - y).join(','); if (seen.has(key)) continue; seen.add(key); idx.push(a, b, c);
  }
  // metres: from the rest pose, feet at 0, centred on x/z, `height` tall
  const sc = height / Math.max(1e-6, B.size[1]), cx = (B.min[0] + B.max[0]) / 2, cz = (B.min[2] + B.max[2]) / 2;
  const out = new Float32Array(P.length), frame = new Float32Array(k * 3), all = new Float32Array(frames * k * 3);
  for (let f = 0; f < frames; f++) {
    posed(v, C, (f / frames) * C.duration, out);
    frame.fill(0);
    for (let i = 0; i < n; i++) { const c = of[i]; frame[c * 3] += out[i * 3]; frame[c * 3 + 1] += out[i * 3 + 1]; frame[c * 3 + 2] += out[i * 3 + 2]; }
    for (let c = 0; c < k; c++) { const m = count[c] || 1, o = (f * k + c) * 3; all[o] = (frame[c * 3] / m - cx) * sc; all[o + 1] = (frame[c * 3 + 1] / m - B.min[1]) * sc; all[o + 2] = (frame[c * 3 + 2] / m - cz) * sc; }
  }
  let maxAbs = 1e-6; for (const x of all) maxAbs = Math.max(maxAbs, Math.abs(x));
  const q = maxAbs / 32767, ints = Int16Array.from(all, x => Math.round(x / q));
  // one colour a triangle, from the model's vertex colours (or a plain clay)
  const col = new Float32Array(k * 3);
  if (v.colors) { for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) col[of[i] * 3 + c] += v.colors[i * 3 + c]; for (let c = 0; c < k; c++) for (let d = 0; d < 3; d++) col[c * 3 + d] /= count[c] || 1; }
  const tc = new Uint8Array(idx.length);
  for (let t = 0; t < idx.length; t += 3) for (let d = 0; d < 3; d++) tc[t + d] = v.colors ? Math.round(255 * (col[idx[t] * 3 + d] + col[idx[t + 1] * 3 + d] + col[idx[t + 2] * 3 + d]) / 3) : [196, 182, 164][d];
  let r = 0; for (let c = 0; c < k; c++) r = Math.max(r, Math.hypot(all[c * 3], all[c * 3 + 2]));
  const b64 = a => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
  return { anim: { clip, fps: +(frames / C.duration).toFixed(3), frameCount: frames, verts: k, q, frames: b64(ints), indices: b64(Uint32Array.from(idx)), cols: b64(tc) }, r: +r.toFixed(2), triangles: idx.length / 3, coloured: !!v.colors };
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
export function placeCharacter({ site, model = null, person = null, name = null, about = null, height = 1.7, at = null, clip = null, walkM = 6 }) {
  if (person) {
    const e = getCastPerson(String(person));
    if (!e) throw Object.assign(new Error(`no person "${person}"`), { status: 404 });
    if (e.status !== 'ready') throw Object.assign(new Error(`${e.name} is not ready to be placed (status ${e.status})`), { status: 409 });
    model = e.components?.body?.rig?.rigged || e.components?.body?.model_prep?.clean || null;
    if (!model) throw Object.assign(new Error(`${e.name} has no body model yet (status ${e.status})`), { status: 409 });
    name = name || e.name;
  }
  const slug = SLUG_OF(site);
  if (!SLUG.test(slug)) throw Object.assign(new Error('give the city page (its /sites/<name> address)'), { status: 400 });
  const dir = join(SITES_DIR, slug), page = join(dir, 'index.html');
  if (!existsSync(page)) throw Object.assign(new Error(`no page at /sites/${slug}`), { status: 404 });
  let html = readFileSync(page, 'utf8');
  if (!html.includes('ChandraCity.mount')) throw Object.assign(new Error('that page is not a walkable city (characters stand in city pages)'), { status: 422 });
  const path = shelfFile(model);
  if (!/\.glb$/i.test(path)) throw Object.assign(new Error('give a 3-D model (.glb) from the shelf'), { status: 400 });
  const h = Math.max(0.3, Math.min(30, Number(height) || 1.7));
  const meta = mediaMetaFor([basename(path)]).get(basename(path));
  // a clip (walk, wave, idle) needs a rigged model and is baked for the page; without one the figure stands still
  const wantClip = clip ? String(clip).toLowerCase() : null;
  const payload = wantClip ? animatedPayload(readFileSync(path), { clip: wantClip, height: h }) : figurePayload(parseGlb(readFileSync(path)), { height: h });
  if (payload.error) throw Object.assign(new Error(payload.error), { status: 422 });
  const fig = { id: basename(path).replace(/\.glb$/i, ''), name: String(name || meta?.prompt || 'A character').slice(0, 80), about: String(about || meta?.prompt || '').slice(0, 600), height: h,
    r: payload.r, ...(Array.isArray(at) && at.length === 2 && at.every(Number.isFinite) ? { at } : {}),
    ...(payload.anim ? { anim: payload.anim, ...(wantClip === 'walk' ? { walkM: Math.max(0, Math.min(30, Number(walkM) || 6)) } : {}) } : { tris: payload.tris, cols: payload.cols }) };
  const city = cityOf(html);
  let list = readFigures(dir);
  list = list.filter(f => f.id !== fig.id);
  // every character gets a spot of its own that runs into nothing (the page used to guess one and never checked):
  // the one asked for (or the page's old default), else the nearest free spot, and the result says how far it moved
  const placed = placeAll(city, list);
  const asked = fig.at ? { x: fig.at[0], z: fig.at[1] } : defaultSpot(city.start, placed.length);
  const spot = freeSpot(asked.x, asked.z, fig.r, contextFor(city, placed));
  if (!spot) throw Object.assign(new Error(`no free spot within 40 m of [${asked.x.toFixed(1)}, ${asked.z.toFixed(1)}]: buildings or other characters fill it`), { status: 409 });
  fig.at = [+spot.x.toFixed(2), +spot.z.toFixed(2)];
  list = placed.concat(fig).slice(-MAX_FIGURES);
  writeFigures(dir, list);
  // the page: the current city kit (older pages carry one without characters) and the figures script, once
  const kit = readFileSync(CITY_KIT, 'utf8'), fresh = withCurrentKit(html, kit);
  if (fresh) html = fresh;
  if (!html.includes('src="figures.js"')) html = html.replace(/<\/body>/i, '<script src="figures.js"></script>\n</body>');
  writeFileSync(page, html);
  return { site: `/sites/${slug}/`, figure: fig.name, model: basename(path), triangles: payload.triangles, coloured: payload.coloured, height: h, figures: list.length, kitRefreshed: !!fresh,
    at: fig.at, asked: [+asked.x.toFixed(2), +asked.z.toFixed(2)], movedM: spot.moved,
    placement: spot.moved ? `the spot asked for was blocked (${blockers(asked.x, asked.z, fig.r, contextFor(city, placed)).map(b => b.what).join(', ')}); it stands ${spot.moved} m away` : 'stands where asked, clear of buildings, water and other characters' };
}

/** Bring a city page's inlined kit up to date (a page carries the kit it was built with). Returns true when it changed. */
export function refreshCityKit(site) {
  const slug = SLUG_OF(site);
  const page = join(SITES_DIR, slug, 'index.html');
  if (!slug || !existsSync(page)) return false;
  const fresh = withCurrentKit(readFileSync(page, 'utf8'), readFileSync(CITY_KIT, 'utf8'));
  if (!fresh) return false;
  writeFileSync(page, fresh);
  return true;
}

// ── the city and its characters, read and written

const SLUG_OF = site => String(site || '').replace(/^\/?sites\//, '').replace(/\/.*$/, '');
function cityOf(html) {
  const spec = citySpecFromPage(html);
  if (!spec) throw Object.assign(new Error('could not read the city from the page'), { status: 422 });
  return { spec, start: walkStart(spec) };
}
function readFigures(dir) {
  const file = join(dir, 'figures.json');
  try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []; } catch (e) { console.error('[figures] list:', e.message); return []; }
}
function writeFigures(dir, list) {
  writeFileSync(join(dir, 'figures.json'), JSON.stringify(list));
  writeFileSync(join(dir, 'figures.js'), `(function(){var f=${JSON.stringify(list)};window.__chandraFigures=f;if(window.ChandraCity&&ChandraCity.setFigures)ChandraCity.setFigures(f);})();\n`);
}
const radiusOf = f => f.r ?? figurePayloadRadius(f);
function figurePayloadRadius(f) { const t = new Float32Array(Buffer.from(f.tris, 'base64').buffer.slice(0)); let r = 0; for (let i = 0; i < t.length; i += 3) r = Math.max(r, Math.hypot(t[i], t[i + 2])); return +r.toFixed(2); }
export function contextFor(city, figures, except = null) {
  return { buildings: city.spec.buildings || [], water: city.spec.water || [], others: figures.filter(f => f !== except && f.at).map(f => ({ name: f.name, x: f.at[0], z: f.at[1], r: radiusOf(f) })) };
}
/** Characters placed before this had no stored spot (the page chose it): give each its old spot, checked, in order. */
export function placeAll(city, list) {
  const out = [];
  for (const [n, f0] of list.entries()) {
    const f = { ...f0, r: radiusOf(f0) };
    if (!f.at) { const d = defaultSpot(city.start, n), sp = freeSpot(d.x, d.z, f.r, contextFor(city, out)) || { x: d.x, z: d.z }; f.at = [+sp.x.toFixed(2), +sp.z.toFixed(2)]; }
    out.push(f);
  }
  return out;
}

// ── world.edit: precise edits of the characters in a city, checked exactly before anything is written

/**
 * Pure: the figure list after one edit, or an error. Edits: {op: 'move', name, east?, north?} (metres; north is −z) or
 * {op: 'move', name, to: [x, z]}; {op: 'turn', name, degrees} (clockwise seen from above) or {op: 'turn', name, face:
 * 'north'|'east'|'south'|'west'}; {op: 'remove', name}.
 */
export function applyEdit(city, list, edit) {
  const named = String(edit.name || '').trim().toLowerCase();
  const hits = list.filter(f => f.name.toLowerCase() === named);
  const target = hits.length === 1 ? hits[0] : (hits.length ? null : (() => { const p = list.filter(f => f.name.toLowerCase().includes(named)); return named && p.length === 1 ? p[0] : null; })());
  if (!target) return { error: `no single character called "${edit.name}" — there are: ${list.map(f => f.name).join('; ') || 'none'}` };
  const i = list.indexOf(target), next = list.slice();
  if (edit.op === 'remove') { next.splice(i, 1); return { list: next, target, change: { removed: target.name } }; }
  if (edit.op === 'move') {
    const to = Array.isArray(edit.to) && edit.to.length === 2 && edit.to.every(Number.isFinite) ? edit.to
      : [target.at[0] + (Number(edit.east) || 0), target.at[1] - (Number(edit.north) || 0)];
    if (Math.hypot(to[0] - target.at[0], to[1] - target.at[1]) < 0.01) return { error: 'that move does not move it: give east/north metres or a destination' };
    const ctx = contextFor(city, list, target), r = radiusOf(target), hit = blockers(to[0], to[1], r, ctx);
    if (hit.length) {
      const near = freeSpot(to[0], to[1], r, ctx);
      return { error: `${target.name} would stand in ${hit.map(h => `${h.what} (${h.name}, ${h.depth} m in)`).join(', ')}${near ? `; the nearest free spot is [${near.x}, ${near.z}], ${near.moved} m from there` : ''}` };
    }
    next[i] = { ...target, at: [+to[0].toFixed(2), +to[1].toFixed(2)] };
    return { list: next, target, change: { from: target.at, to: next[i].at } };
  }
  if (edit.op === 'turn') {
    const now = facing(target, city.start);
    const want = edit.face ? COMPASS[String(edit.face).toLowerCase()] : now - (Number(edit.degrees) || 0) * Math.PI / 180;
    if (want == null || !Number.isFinite(want)) return { error: 'turn needs degrees or a face of north, east, south or west' };
    next[i] = { ...target, yaw: +Math.atan2(Math.sin(want), Math.cos(want)).toFixed(4) };
    return { list: next, target, change: { from: +now.toFixed(4), to: next[i].yaw } };
  }
  return { error: `unknown edit "${edit.op}": move, turn or remove` };
}

/**
 * Pure: is `after` exactly `before` with only the asked edit made? Every other character unchanged, field for field;
 * a move lands within 0.1 m of where it was sent (so a reversed direction fails); a turn within 5°; a removal removes
 * one; and nothing in the city now overlaps anything. Returns {ok, problems}.
 */
export function verifyEdit(city, before, after, edit, target) {
  const problems = [], others = l => l.filter(f => f.id !== target.id).map(f => JSON.stringify(f));
  const bo = others(before), ao = others(after);
  if (bo.length !== ao.length || bo.some((s, k) => s !== ao[k])) problems.push('another character changed');
  const t = after.find(f => f.id === target.id);
  if (edit.op === 'remove') { if (t) problems.push('the character is still there'); if (after.length !== before.length - 1) problems.push('more than one character went'); }
  else if (!t) problems.push('the character disappeared');
  else {
    const untouched = Object.keys({ ...target, ...t }).filter(k => !['at', 'yaw'].includes(k) && JSON.stringify(target[k]) !== JSON.stringify(t[k]));
    if (untouched.length) problems.push(`its ${untouched.join(', ')} changed`);
    if (edit.op === 'move') {
      const want = Array.isArray(edit.to) ? edit.to : [target.at[0] + (Number(edit.east) || 0), target.at[1] - (Number(edit.north) || 0)];
      const off = Math.hypot(t.at[0] - want[0], t.at[1] - want[1]);
      if (off > 0.1) problems.push(`it is ${off.toFixed(2)} m from where it was sent`);
      if (JSON.stringify(t.yaw) !== JSON.stringify(target.yaw)) problems.push('a move turned it');
    }
    if (edit.op === 'turn') {
      const want = edit.face ? COMPASS[String(edit.face).toLowerCase()] : facing(target, city.start) - (Number(edit.degrees) || 0) * Math.PI / 180;
      if (angleDiff(facing(t, city.start), want) > 5 * Math.PI / 180) problems.push('it faces more than 5° from where it was turned');
      if (JSON.stringify(t.at) !== JSON.stringify(target.at)) problems.push('a turn moved it');
    }
  }
  for (const f of after) { const hit = blockers(f.at[0], f.at[1], radiusOf(f), contextFor(city, after, f)); if (hit.length) problems.push(`${f.name} overlaps ${hit.map(h => h.what).join(', ')}`); }
  return { ok: !problems.length, problems };
}

/** world.edit: list, move, turn or remove a character in a city page; written only if the exact check passes. */
export function editCity({ site, op = 'list', name, east, north, to, degrees, face }) {
  const slug = SLUG_OF(site);
  if (!SLUG.test(slug)) throw Object.assign(new Error('give the city page (its /sites/<name> address)'), { status: 400 });
  const dir = join(SITES_DIR, slug), page = join(dir, 'index.html');
  if (!existsSync(page)) throw Object.assign(new Error(`no page at /sites/${slug}`), { status: 404 });
  const city = cityOf(readFileSync(page, 'utf8'));
  const before = placeAll(city, readFigures(dir));
  if (op === 'list') return { site: `/sites/${slug}/`, figures: before.map(f => ({ name: f.name, at: f.at, facing: +(facing(f, city.start) * 180 / Math.PI).toFixed(0), height: f.height, radius: radiusOf(f) })), start: { x: +city.start.x.toFixed(2), z: +city.start.z.toFixed(2) } };
  const edit = { op, name, east, north, to, degrees, face };
  const r = applyEdit(city, before, edit);
  if (r.error) throw Object.assign(new Error(r.error), { status: 422 });
  const check = verifyEdit(city, before, r.list, edit, r.target);
  if (!check.ok) throw Object.assign(new Error(`the edit was not saved: ${check.problems.join('; ')}`), { status: 422, problems: check.problems });
  writeFigures(dir, r.list);
  return { site: `/sites/${slug}/`, op, figure: r.target.name, change: r.change, checked: 'only that character changed, exactly as asked, and nothing overlaps', figures: r.list.length };
}

export function createFigureTools() {
  return [{ name: 'world.place_character', group: 'world', risk: 'safe', ownsReply: true,
    description: 'Put a 3-D character (a .glb model from the shelf, best after looks.model_prep) into a walkable city page, so you meet it when you walk there: it stands on the ground near where the walk starts (or at given city coordinates in metres), casts a shadow, blocks your way, and Enter shows its name and description. Up to 12 characters a city.',
    parameters: { type: 'object', properties: { site: { type: 'string', maxLength: 120, description: 'The city page, e.g. /sites/union-square-ab12cd' }, model: { type: 'string', maxLength: 160, description: 'Shelf file name of the .glb' }, name: { type: 'string', maxLength: 80 }, about: { type: 'string', maxLength: 600 }, height: { type: 'number', minimum: 0.3, maximum: 30, description: 'How tall it stands, in metres (default 1.7)' }, clip: { type: 'string', enum: ['walk', 'wave', 'idle'], description: 'Make it move with one of its animations (the model must be rigged: looks.character_rig)' }, walkM: { type: 'number', minimum: 0, maximum: 30, description: 'For walk: how far it walks before turning back, in metres (default 6)' } }, required: ['site', 'model'], additionalProperties: false },
    execute: async ({ args }) => { const r = placeCharacter(args); return { ...r, replyToUser: `${r.figure} now stands in ${r.site} (${r.triangles.toLocaleString()} triangles, ${r.height} m tall${r.coloured ? '' : ', uncoloured — run looks.model_prep for colour'}). ${r.movedM ? `The spot asked for was blocked, so it stands ${r.movedM} m away. ` : ''}Walk there; Enter near it shows its card.` }; } },
  { name: 'world.edit', group: 'world', risk: 'safe',
    description: 'Edit the characters standing in a walkable city page: list them (op list), move one by metres east/north or to city coordinates (op move), turn it by degrees clockwise or to face north/east/south/west (op turn), or remove it (op remove). Every edit is checked before it is saved: only that character changes, it lands exactly where it was sent, and it does not stand in a building, on water or in another character — otherwise nothing is saved and the reason (and the nearest free spot) is returned. Put characters in with world.place_character.',
    parameters: { type: 'object', properties: { site: { type: 'string', maxLength: 120, description: 'The city page, e.g. /sites/union-square-ab12cd' }, op: { type: 'string', enum: ['list', 'move', 'turn', 'remove'] }, name: { type: 'string', maxLength: 80, description: 'The character, as op list names it' }, east: { type: 'number', minimum: -500, maximum: 500, description: 'Metres east (negative = west)' }, north: { type: 'number', minimum: -500, maximum: 500, description: 'Metres north (negative = south)' }, to: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'City coordinates [x east, z south] in metres' }, degrees: { type: 'number', minimum: -360, maximum: 360, description: 'Turn clockwise seen from above (negative = anticlockwise)' }, face: { type: 'string', enum: ['north', 'east', 'south', 'west'] } }, required: ['site'], additionalProperties: false },
    execute: async ({ args }) => { try { return editCity(args); } catch (e) { return { error: e.message, problems: e.problems }; } } }];
}

export function installFigureRoutes(app) {
  app.post('/api/worlds/place-character', (req, res, next) => { try { res.json(placeCharacter(req.body || {})); } catch (e) { if (e.status) res.status(e.status).json({ error: e.message }); else next(e); } });
  app.post('/api/worlds/edit', (req, res, next) => { try { res.json(editCity(req.body || {})); } catch (e) { if (e.status) res.status(e.status).json({ error: e.message, problems: e.problems }); else next(e); } });
}
