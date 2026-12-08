/**
 * Series bible: one show's look, written once and pasted unchanged into every picture and film made for it
 * (docs/WORLD-TO-FILM-OUTLINE.md §9–10, after Dan Kieft's method: a style trained from references once, then reused,
 * so a series does not drift between looks from shot to shot).
 *
 * A series is made from reference pictures (or clips: three frames each) Vaughn chooses. Its style has two halves:
 *   measured  — computed from the pixels, so nothing in it is made up: a palette (k-means, with shares), the key
 *               (mean brightness), contrast, saturation and warmth;
 *   described — a local vision model (qwen3-vl on this PC) reads all the references together and writes the shared
 *               look in fixed categories (lighting, colour, lens and camera, rendering, texture, atmosphere,
 *               composition, what to avoid). Optional: with no vision model the series is measured only, and says so.
 * From both, styleBlock() writes three fixed texts: STYLE, FINISH and EXCLUSIONS. Makers that take `series` (looks.generate,
 * looks.motion, looks.from_take) paste STYLE and FINISH into every prompt and EXCLUSIONS into the negative, and
 * styleMatch() measures each result against the series (palette distance in Lab, key, saturation, warmth), so a drift
 * shows up as a number on the result instead of only by eye.
 */
import { readFileSync, existsSync, writeFileSync, copyFileSync } from 'node:fs';
import { bleedGuard } from './looks/turnaround.js';
import { extname, basename, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { db } from '../db.js';
import { withOllama } from '../intelligence/ollama-scheduler.js';
import { shelfFile } from './looks/convert.js';
import { image as rgbImage, kmeansPalette } from './looks/filters.js';
import { cleanSubject } from './looks/recipes.js';
import { getEntity as getCastPerson } from '../cast/store.js';

const sharp = createRequire(import.meta.url)('sharp');
const VISION_MODEL = process.env.SERIES_VISION_MODEL || 'qwen3-vl:4b';
const OLLAMA = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
export const STYLE_FIELDS = ['lighting', 'colour', 'lens_camera', 'rendering', 'texture', 'atmosphere', 'composition'];
export const MAX_REFS = 8;
const PALETTE_K = 6;

db.exec(`CREATE TABLE IF NOT EXISTS series (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, about TEXT, refs TEXT NOT NULL, measured TEXT, described TEXT, describe_note TEXT,
  style TEXT, finish TEXT, exclusions TEXT, notes TEXT, look TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
)`);

// ── colour maths (pure) ────────────────────────────────────────────────────────────────────────────────────────
const hex = c => '#' + c.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
export function toLab([r, g, b]) {
  const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const R = lin(r), G = lin(g), B = lin(b);
  const X = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047, Y = 0.2126 * R + 0.7152 * G + 0.0722 * B, Z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  const f = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
}
const dE = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export function fromLab([L, a, b]) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const inv = t => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const X = inv(fx) * 0.95047, Y = inv(fy), Z = inv(fz) * 1.08883;
  const R = 3.2406 * X - 1.5372 * Y - 0.4986 * Z, G = -0.9689 * X + 1.8758 * Y + 0.0415 * Z, B = 0.0557 * X - 0.2040 * Y + 1.0570 * Z;
  const gam = v => { v = Math.max(0, Math.min(1, v)); return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055; };
  return [gam(R), gam(G), gam(B)];   // 0–1
}

/** The measured half of a style, from one picture (rgb image from filters.js). */
export function measureStyle(img) {
  const { d } = img, n = d.length / 3;
  let lum = 0, lum2 = 0, sat = 0, warm = 0;
  for (let p = 0; p < d.length; p += 3) {
    const r = d[p], g = d[p + 1], b = d[p + 2], y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    lum += y; lum2 += y * y; sat += mx ? (mx - mn) / mx : 0; warm += (r - b) / 255;
  }
  const mean = lum / n, sd = Math.sqrt(Math.max(0, lum2 / n - mean * mean));
  // colour statistics in Lab (every 4th pixel): what a grade moves toward
  const acc = [0, 0, 0], acc2 = [0, 0, 0]; let m = 0;
  for (let p = 0; p < d.length; p += 12) { const l = toLab([d[p], d[p + 1], d[p + 2]]); for (let c = 0; c < 3; c++) { acc[c] += l[c]; acc2[c] += l[c] * l[c]; } m++; }
  const labMean = acc.map(v => +(v / m).toFixed(2)), labStd = acc2.map((v, c) => +Math.sqrt(Math.max(0, v / m - (acc[c] / m) ** 2)).toFixed(2));
  const pal = kmeansPalette(img, PALETTE_K, { step: 5 });
  const counts = pal.map(() => 0);
  for (let p = 0; p < d.length; p += 15) { let bi = 0, bd = Infinity; for (let i = 0; i < pal.length; i++) { const c = pal[i], q = (d[p] - c[0]) ** 2 + (d[p + 1] - c[1]) ** 2 + (d[p + 2] - c[2]) ** 2; if (q < bd) { bd = q; bi = i; } } counts[bi]++; }
  const tot = counts.reduce((a, b) => a + b, 0) || 1;
  const palette = pal.map((c, i) => ({ rgb: c, hex: hex(c), share: +(counts[i] / tot).toFixed(3) })).filter(c => c.share > 0.01).sort((a, b) => b.share - a.share);
  return { palette, key: +(mean / 255).toFixed(3), contrast: +(sd / 255).toFixed(3), saturation: +(sat / n).toFixed(3), warmth: +(warm / n).toFixed(3), lab: { mean: labMean, std: labStd } };
}
/** Several references into one measured style: palettes merged by share, the rest averaged. */
export function mergeMeasures(list) {
  if (!list.length) return null;
  const avg = k => +(list.reduce((s, m) => s + m[k], 0) / list.length).toFixed(3);
  const pool = [];
  for (const m of list) for (const c of m.palette) pool.push({ ...c, share: c.share / list.length });
  // join colours closer than 12 ΔE, then keep the strongest PALETTE_K
  const out = [];
  for (const c of pool.sort((a, b) => b.share - a.share)) {
    const near = out.find(o => dE(toLab(o.rgb), toLab(c.rgb)) < 12);
    if (near) { const w = near.share + c.share; near.rgb = near.rgb.map((v, i) => (v * near.share + c.rgb[i] * c.share) / w); near.share = w; near.hex = hex(near.rgb); }
    else out.push({ rgb: [...c.rgb], hex: c.hex, share: c.share });
  }
  const top = out.sort((a, b) => b.share - a.share).slice(0, PALETTE_K), s = top.reduce((a, c) => a + c.share, 0) || 1;
  const withLab = list.filter(m => m.lab);
  const labAvg = k => [0, 1, 2].map(c => +(withLab.reduce((a, m) => a + m.lab[k][c], 0) / withLab.length).toFixed(2));
  return { palette: top.map(c => ({ rgb: c.rgb.map(Math.round), hex: hex(c.rgb), share: +(c.share / s).toFixed(3) })), key: avg('key'), contrast: avg('contrast'), saturation: avg('saturation'), warmth: avg('warmth'), references: list.length,
    ...(withLab.length ? { lab: { mean: labAvg('mean'), std: labAvg('std') } } : {}) };
}
const word = (v, bands) => bands.find(([max]) => v <= max)[1];
/** The fixed texts a maker pastes: STYLE, FINISH, EXCLUSIONS. Pure: from the measured half, the described half and the person's notes. */
export function styleBlock({ measured, described = null, notes = '', exclusions = '' }) {
  const m = measured;
  const keyW = word(m.key, [[0.28, 'low-key, mostly dark'], [0.45, 'moody mid-dark'], [0.62, 'balanced mid-key'], [1, 'bright high-key']]);
  const conW = word(m.contrast, [[0.13, 'soft low contrast'], [0.22, 'moderate contrast'], [1, 'strong contrast']]);
  const satW = word(m.saturation, [[0.18, 'muted, near-monochrome colour'], [0.38, 'restrained colour'], [0.6, 'rich colour'], [1, 'vivid saturated colour']]);
  const warmW = m.warmth > 0.06 ? 'warm' : m.warmth < -0.04 ? 'cool' : 'neutral';
  const pal = m.palette.map(c => `${c.hex} ${Math.round(c.share * 100)}%`).join(', ');
  const parts = [`${keyW}, ${conW}, ${satW}, ${warmW} overall`, `palette ${pal}`];
  if (described) for (const f of STYLE_FIELDS.filter(f => f !== 'texture')) if (described[f]) parts.push(described[f]);
  if (notes) parts.push(String(notes).trim());
  const finish = [described?.texture, 'the same grade and palette in every shot'].filter(Boolean).join('; ');
  const excl = [String(exclusions || '').trim(), described?.avoid, 'colours outside the palette, a different art style, text, watermark'].filter(Boolean).join(', ');
  return { style: parts.join('; ').replace(/\s+/g, ' ').slice(0, 1400), finish: finish.slice(0, 400), exclusions: excl.slice(0, 600) };
}
/**
 * How closely a picture keeps the series look: every colour of the picture's palette is matched to the nearest series
 * colour (Lab ΔE, weighted by share), plus key, saturation and warmth differences. score 1 = the same look.
 * ok when score ≥ MATCH_MIN — a reference for "it drifted", not a verdict on quality.
 */
// Set from the first real series (2026-12-04, "Night Streets" from two realistic Union Square films): the films it
// was made from scored 0.97; the block-city film from the same take, visibly another look, 0.59; one that starts blocky
// and turns realistic 0.62. One series is a start, not a calibration: move it when more films say so.
export const MATCH_MIN = 0.7;
export const NO_MEASURE = 'series has no measured style';
export function styleMatch(picture, series) {
  if (!series?.palette || !picture?.palette) return { ok: false, score: null, note: NO_MEASURE };
  const sp = series.palette.map(c => toLab(c.rgb));
  let pd = 0, ws = 0;
  for (const c of picture.palette) { const l = toLab(c.rgb); pd += c.share * Math.min(...sp.map(s => dE(l, s))); ws += c.share; }
  pd = ws ? pd / ws : 100;
  const keyDiff = Math.abs(picture.key - series.key), satDiff = Math.abs(picture.saturation - series.saturation), warmDiff = Math.abs(picture.warmth - series.warmth);
  const score = Math.max(0, 1 - pd / 40) * 0.55 + Math.max(0, 1 - keyDiff / 0.35) * 0.2 + Math.max(0, 1 - satDiff / 0.4) * 0.15 + Math.max(0, 1 - warmDiff / 0.3) * 0.1;
  return { score: +score.toFixed(3), paletteDistance: +pd.toFixed(1), keyDiff: +keyDiff.toFixed(3), saturationDiff: +satDiff.toFixed(3), warmthDiff: +warmDiff.toFixed(3), ok: score >= MATCH_MIN };
}

// ── pictures in ────────────────────────────────────────────────────────────────────────────────────────────────
const isVideo = p => /\.(mp4|webm|mov|mkv)$/i.test(p);
/** A shelf picture → small JPEG frames (a clip gives three, at 20 %, 50 % and 80 %). */
async function framesOf(path) {
  if (!isVideo(path)) return [await sharp(path).rotate().flatten({ background: '#000' }).resize(512, 512, { fit: 'inside' }).jpeg({ quality: 85 }).toBuffer()];
  const dur = Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path], { encoding: 'utf8' }).stdout) || 3;
  const out = [];
  for (const f of [0.2, 0.5, 0.8]) {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-ss', String(dur * f), '-i', path, '-frames:v', '1', '-vf', 'scale=512:-2', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'], { maxBuffer: 1 << 24 });
    if (r.status === 0 && r.stdout.length) out.push(r.stdout);
  }
  return out;
}
export async function measureBuffer(buf) {
  const { data, info } = await sharp(buf).removeAlpha().resize(256, 256, { fit: 'inside' }).raw().toBuffer({ resolveWithObject: true });
  return measureStyle(rgbImage(info.width, info.height, new Uint8ClampedArray(data)));
}

const DESCRIBE_PROMPT = `These pictures are the visual references for one film series. Describe the look they SHARE, so an image model can
paint new shots in the same style. Describe only what you can see. Do not name films, shows, studios, artists, brands or
characters. Answer with one JSON object, each value at most 25 words of plain visual description:
{"lighting": "...", "colour": "...", "lens_camera": "...", "rendering": "...", "texture": "...", "atmosphere": "...", "composition": "...", "avoid": "what would break this look"}`;
/** The described half, from a local vision model; null with a reason when it cannot be had. */
export async function describeReferences(frames, { model = VISION_MODEL, fetchImpl = fetch } = {}) {
  const images = frames.slice(0, 6).map(b => b.toString('base64'));
  const run = async () => {
    const res = await fetchImpl(`${OLLAMA}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(240_000),
      body: JSON.stringify({ model, stream: false, format: 'json', think: false, options: { temperature: 0.2, num_ctx: 8192 }, messages: [{ role: 'user', content: DESCRIBE_PROMPT, images }] }) });
    if (!res.ok) throw new Error(`the vision model answered ${res.status}`);
    return (await res.json()).message?.content || '';
  };
  let raw;
  try { raw = await withOllama('goal', run, { label: 'series:describe' }); } catch (e) { return { described: null, note: `no description: ${String(e.message).slice(0, 160)}` }; }
  return checkDescription(raw);
}
/** The model's JSON, checked: known fields only, strings, short, no franchise or artist names left in. */
export function checkDescription(raw) {
  let o; try { o = JSON.parse(String(raw).replace(/^```(json)?|```$/g, '').trim()); } catch (_) { return { described: null, note: 'the vision model did not answer in JSON' }; }
  const out = {};
  for (const f of [...STYLE_FIELDS, 'avoid']) {
    const v = typeof o[f] === 'string' ? o[f] : Array.isArray(o[f]) ? o[f].join(', ') : '';
    const words = v.replace(/\s+/g, ' ').trim().split(' ').slice(0, 30).join(' ');
    if (words) out[f] = cleanSubject(words).subject.replace(/[.;]+$/, '');
  }
  const got = STYLE_FIELDS.filter(f => out[f]).length;
  return got >= 4 ? { described: out, note: null } : { described: null, note: `the vision model described only ${got} of ${STYLE_FIELDS.length} parts of the look` };
}

// ── the store ─────────────────────────────────────────────────────────────────────────────────────────────────
const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'series';
const parse = s => { try { return s ? JSON.parse(s) : null; } catch (_) { return null; } };
const view = r => r && { id: r.id, name: r.name, about: r.about, refs: parse(r.refs) || [], measured: parse(r.measured), described: parse(r.described), describeNote: r.describe_note, style: r.style, finish: r.finish, exclusions: r.exclusions, notes: r.notes, look: r.look, createdAt: r.created_at, updatedAt: r.updated_at };
export const getSeries = id => view(db.prepare(`SELECT * FROM series WHERE id = ?`).get(String(id || '')));
export const listSeries = () => db.prepare(`SELECT * FROM series ORDER BY updated_at DESC`).all().map(view);

async function derive(refs, { describe = true } = {}) {
  const frames = [], measures = [];
  for (const f of refs) for (const b of await framesOf(shelfFile(f))) { frames.push(b); measures.push(await measureBuffer(b)); }
  if (!frames.length) throw Object.assign(new Error('none of the references could be read as pictures'), { status: 400 });
  const measured = mergeMeasures(measures);
  const d = describe ? await describeReferences(frames) : { described: null, note: 'not described (describe: false)' };
  return { measured, described: d.described, note: d.note };
}
/** Make a series from reference pictures or clips on the shelf. */
export async function createSeries({ name, about = '', refs = [], notes = '', exclusions = '', look = null, describe = true }) {
  const nm = String(name || '').trim().slice(0, 80);
  if (nm.length < 2) throw Object.assign(new Error('name the series'), { status: 400 });
  const files = [...new Set((Array.isArray(refs) ? refs : [refs]).map(String))].slice(0, MAX_REFS);
  if (!files.length) throw Object.assign(new Error(`give 1–${MAX_REFS} reference pictures or clips from the shelf (refs)`), { status: 400 });
  for (const f of files) shelfFile(f);   // throws 404 for a missing one
  let id = slug(nm); for (let k = 2; getSeries(id); k++) id = `${slug(nm)}-${k}`;
  const { measured, described, note } = await derive(files, { describe });
  const block = styleBlock({ measured, described, notes, exclusions });
  const t = Date.now();
  db.prepare(`INSERT INTO series (id, name, about, refs, measured, described, describe_note, style, finish, exclusions, notes, look, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, nm, String(about).slice(0, 600), JSON.stringify(files), JSON.stringify(measured), described ? JSON.stringify(described) : null, note, block.style, block.finish, block.exclusions, String(notes).slice(0, 600), look, t, t);
  return getSeries(id);
}
/**
 * The neutral `cast` series Chandra's people are made in: no references, no style, no vision call; the photoreal recipe
 * is its look. Written directly in the shape createSeries stores, once.
 */
export const CAST_SERIES_ID = 'cast';
export function ensureCastSeries() {
  const have = getSeries(CAST_SERIES_ID);
  if (have) return have;
  const t = Date.now();
  db.prepare(`INSERT OR IGNORE INTO series (id, name, about, refs, measured, described, describe_note, style, finish, exclusions, notes, look, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(CAST_SERIES_ID, 'Cast', "Chandra's people: a neutral series with no style of its own", '[]', null, null, 'no references: a neutral series, nothing to describe', '', '', '', '', 'photoreal', t, t);
  return getSeries(CAST_SERIES_ID);
}
/** Change notes, exclusions, look, name, or the references (then the style is derived again). */
export async function updateSeries(id, patch = {}) {
  const s = getSeries(id);
  if (!s) throw Object.assign(new Error('no such series'), { status: 404 });
  const refs = Array.isArray(patch.refs) ? [...new Set(patch.refs.map(String))].slice(0, MAX_REFS) : s.refs;
  let { measured, described, describeNote } = s;
  if (Array.isArray(patch.refs) || patch.rederive) { for (const f of refs) shelfFile(f); ({ measured, described, note: describeNote } = await derive(refs, { describe: patch.describe !== false })); }
  const notes = patch.notes != null ? String(patch.notes).slice(0, 600) : s.notes, exclusions = patch.exclusions != null ? String(patch.exclusions).slice(0, 600) : (s.exclusions || '');
  // the stored exclusions already carry the derived ones; rebuild from the person's own text when it changes
  const block = styleBlock({ measured, described, notes, exclusions: patch.exclusions != null ? exclusions : '' });
  db.prepare(`UPDATE series SET name = ?, about = ?, refs = ?, measured = ?, described = ?, describe_note = ?, style = ?, finish = ?, exclusions = ?, notes = ?, look = ?, updated_at = ? WHERE id = ?`)
    .run(String(patch.name || s.name).slice(0, 80), patch.about != null ? String(patch.about).slice(0, 600) : s.about, JSON.stringify(refs), JSON.stringify(measured), described ? JSON.stringify(described) : null, describeNote || null,
      block.style, block.finish, patch.exclusions != null ? block.exclusions : s.exclusions, notes, patch.look !== undefined ? patch.look : s.look, Date.now(), s.id);
  return getSeries(s.id);
}
export function deleteSeries(id) {
  // 'cast' holds the Cast's people (server/cast/); deleting it would orphan every person's look
  if (String(id) === 'cast') throw Object.assign(new Error("the 'cast' series belongs to the Cast and cannot be deleted"), { status: 409 });
  return { deleted: db.prepare(`DELETE FROM series WHERE id = ?`).run(String(id)).changes > 0 };
}

/** What a maker pastes: the prompt with STYLE and FINISH after it, and the negative with EXCLUSIONS. */
export function withSeries(prompt, negative, series) {
  // a series with no style of its own (the neutral `cast` series) adds nothing to a prompt
  if (!series || (!series.style && !series.finish && !series.exclusions)) return { prompt, negative };
  return { prompt: `${prompt}. STYLE: ${series.style}. FINISH: ${series.finish}.`, negative: [negative, series.exclusions].filter(Boolean).join(', ') };
}
/** A series by id for a maker, or a 404 that names the ones there are. */
export function requireSeries(id) {
  if (!id) return null;
  const s = getSeries(id);
  if (!s) throw Object.assign(new Error(`no series "${id}" (there are: ${listSeries().map(x => x.id).join(', ') || 'none yet'})`), { status: 404 });
  return s;
}
/** Measure a shelf picture or clip against a series. */
export async function matchFile(seriesId, file) {
  const s = requireSeries(seriesId), frames = await framesOf(shelfFile(file));
  const m = mergeMeasures(await Promise.all(frames.map(measureBuffer)));
  return { series: s.id, file: basename(file), ...styleMatch(m, s.measured), palette: m.palette.map(c => c.hex) };
}
/**
 * How alike two pictures (or clips) look: one measured against the other with the series scoring (palette, key,
 * saturation, warmth), both ways, the lower kept. Used to tell a repainted still that kept its scene from one that drifted.
 */
export async function sceneMatch(pathA, pathB) {
  const [a, b] = await Promise.all([pathA, pathB].map(async p => mergeMeasures(await Promise.all((await framesOf(p)).map(measureBuffer)))));
  const ab = styleMatch(a, b), ba = styleMatch(b, a);
  return ab.score <= ba.score ? ab : ba;
}
export async function matchPath(series, path) {
  if (!series?.measured) return { ok: false, score: null, note: NO_MEASURE };
  const frames = await framesOf(path);
  const m = mergeMeasures(await Promise.all(frames.map(measureBuffer)));
  if (!series?.measured) return { ok: false, score: null, note: NO_MEASURE };
  return styleMatch(m, series.measured);
}

// ── the series grade: a colour transfer baked into a 3D LUT ─────────────────────────────────────────────────────
/**
 * A .cube LUT that moves colour statistics `from` (a film's Lab mean and spread) toward `to` (the series'): per channel
 * t = μt + (x − μs) · k, k = σt / σs clamped to [0.6, 1.6] so a flat clip is not blown apart, then mixed with the
 * original by `strength`. Pure; `size` points per side (33 is the common grade size; Resolve and Premiere read it).
 */
export function gradeCube(from, to, { size = 33, strength = 0.8, title = 'Chandra series grade' } = {}) {
  const k = [0, 1, 2].map(c => Math.max(0.6, Math.min(1.6, to.std[c] / Math.max(1e-3, from.std[c]))));
  const lines = [`TITLE "${title.replace(/"/g, '')}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1'];
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {   // red changes fastest
    const rgb = [r, g, b].map(v => (v / (size - 1)) * 255), l = toLab(rgb);
    const t = l.map((v, c) => to.mean[c] + (v - from.mean[c]) * k[c]);
    const o = fromLab(t), base = rgb.map(v => v / 255);
    lines.push(o.map((v, c) => (base[c] + (v - base[c]) * strength).toFixed(5)).join(' '));
  }
  return lines.join('\n') + '\n';
}
const run = (args, cwd) => { const r = spawnSync('ffmpeg', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 24 }); if (r.status !== 0) throw new Error(`ffmpeg: ${(r.stderr || '').trim().slice(-300)}`); };
/** The series' Lab target; series made before grades carry none, so it is measured from their references once. */
export async function seriesLab(series) {
  if (!series.measured) return null;
  if (series.measured.lab) return series.measured.lab;
  const ms = [];
  for (const f of series.refs) for (const b of await framesOf(shelfFile(f))) ms.push(await measureBuffer(b));
  const merged = mergeMeasures(ms);
  db.prepare(`UPDATE series SET measured = ? WHERE id = ?`).run(JSON.stringify({ ...series.measured, lab: merged.lab }), series.id);
  return merged.lab;
}
/**
 * Grade a picture or clip to a series: one LUT from the whole input's colour toward the series, written beside the
 * output as grade.cube (so the same grade can be loaded in an editor), applied with ffmpeg lut3d (sound kept).
 * Returns { out, cube, before, after } where before/after are styleMatch() against the series.
 */
export async function gradeToSeries(inPath, series, outPath, { strength = 0.8 } = {}) {
  if (!series?.measured) {   // a neutral series (the cast's) has no look to grade toward: the input passes through unchanged
    copyFileSync(inPath, outPath);
    const none = { ok: false, score: null, note: NO_MEASURE };
    return { out: outPath, cube: '', before: none, after: none, strength, skipped: true, note: NO_MEASURE };
  }
  const target = await seriesLab(series);
  const frames = await framesOf(inPath), ms = await Promise.all(frames.map(measureBuffer)), src = mergeMeasures(ms);
  const dir = dirname(outPath), cube = join(dir, `${basename(outPath).replace(/\.[^.]+$/, '')}.cube`);
  writeFileSync(cube, gradeCube(src.lab, target, { strength, title: `${series.name} grade` }));
  const vid = isVideo(inPath);
  // ffmpeg reads the LUT by a plain relative name from the output's folder: no drive-letter escaping in the filter
  run(['-v', 'error', '-y', '-i', inPath, '-vf', `lut3d=${basename(cube)}`, ...(vid ? ['-c:v', 'libx264', '-crf', '17', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart'] : []), outPath], dir);
  const after = mergeMeasures(await Promise.all((await framesOf(outPath)).map(measureBuffer)));
  return { out: outPath, cube, before: styleMatch(src, series.measured), after: styleMatch(after, series.measured), strength };
}

export function createSeriesTools() {
  const str = (maxLength, description, extra = {}) => ({ type: 'string', maxLength, description, ...extra });
  return [
    { name: 'series.create', group: 'looks', risk: 'safe',
      description: 'Make a series bible — one show\'s look, written once and used in every picture and film made for it: give the series a name and 1–8 reference pictures or clips from the shelf. Chandra measures their palette and light and a local vision model describes the shared look; the result is STYLE, FINISH and EXCLUSIONS text that looks.generate, looks.motion and looks.from_take paste into every prompt when you pass series.',
      parameters: { type: 'object', properties: { name: str(80, 'Name of the series or show', { minLength: 2 }), refs: { type: 'array', items: { type: 'string', maxLength: 160 }, description: 'Shelf file names of reference pictures or clips' }, about: str(600, 'What the series is'), notes: str(600, 'Look notes in your own words, added to the style'), exclusions: str(600, 'What must never appear') }, required: ['name', 'refs'], additionalProperties: false },
      execute: async ({ args }) => { const s = await createSeries(args); return { id: s.id, style: s.style, finish: s.finish, exclusions: s.exclusions, palette: s.measured.palette.map(c => c.hex), described: !!s.described, note: s.describeNote }; } },
    { name: 'series.list', group: 'looks', risk: 'safe', description: 'The series bibles there are, with their style text and palette.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ series: listSeries().map(s => ({ id: s.id, name: s.name, about: s.about, palette: s.measured?.palette.map(c => c.hex), style: s.style })) }) },
    { name: 'series.cast_add', group: 'looks', risk: 'safe',
      description: 'Add a character, product or place to a series from questionnaire answers (series.cast_questions lists the questions). The answers become one fixed description every maker repeats; then looks.cast_views makes its reference views. A real person (realPerson: true) is only stored with their consent: { given: true, who, purpose }.',
      parameters: { type: 'object', properties: { series: str(60, 'Series id', { minLength: 2 }), kind: { type: 'string', enum: [...CAST_KINDS] }, name: str(60, 'Name', { minLength: 2 }),
        answers: { type: 'object', description: 'Answers keyed by question (character: age, presentation, build, skin, face, hair, facial_hair, marks, outfit, accessories, voice, manner; product: what, size, materials, colours, label, shape, not; location: place, time, light, weather, landmarks, scale, mood)', additionalProperties: { type: 'string' } },
        picture: str(160, 'Optional shelf picture of it'), realPerson: { type: 'boolean', description: 'It is a real, identifiable person' },
        consent: { type: 'object', properties: { given: { type: 'boolean' }, who: { type: 'string', maxLength: 120 }, purpose: { type: 'string', maxLength: 300 } }, additionalProperties: false } }, required: ['series', 'name', 'answers'], additionalProperties: false },
      execute: async ({ args }) => { const c = createCast(args); return { id: c.id, description: c.description, next: `Call looks.cast_views with cast "${c.id}" to make its reference views.` }; } },
    { name: 'series.cast_questions', group: 'looks', risk: 'safe', description: 'The questions to answer for a character, product or place in a series.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }, execute: async () => ({ questions: QUESTIONS }) },
    { name: 'series.cast_list', group: 'looks', risk: 'safe', description: 'The cast of a series: characters, products and places with their descriptions and reference views.',
      parameters: { type: 'object', properties: { series: str(60, 'Series id', { minLength: 2 }) }, required: ['series'], additionalProperties: false },
      execute: async ({ args }) => { requireSeries(args.series); return { cast: listCast(args.series).map(c => ({ id: c.id, kind: c.kind, name: c.name, description: c.description, views: c.views.length, sheet: c.sheet })) }; } },
    { name: 'series.check', group: 'looks', risk: 'safe', description: 'Measure whether a picture or clip on the shelf keeps a series\' look (palette, light, saturation, warmth): a score from 0 to 1 and what differs.',
      parameters: { type: 'object', properties: { series: str(60, 'Series id', { minLength: 2 }), file: str(160, 'Shelf file name', { minLength: 3 }) }, required: ['series', 'file'], additionalProperties: false },
      execute: async ({ args }) => matchFile(args.series, args.file) },
  ];
}

export function installSeriesRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
  app.get('/api/series', route((req, res) => res.json({ series: listSeries(), visionModel: VISION_MODEL, matchMin: MATCH_MIN })));
  app.get('/api/cast/questions', route((req, res) => res.json({ kinds: CAST_KINDS, questions: QUESTIONS })));
  // not a series cast entry: fall through, so the Cast's own routes (server/cast/routes.js: /api/cast/merges, /api/cast/builder,
  // /api/cast/<person id>) are reached — this route is installed first and used to answer 404 for all of them
  app.get('/api/cast/:id', (req, res, next) => { try { const c = getCast(req.params.id); return c ? res.json(c) : next(); } catch (e) { return next(e); } });
  app.delete('/api/cast/:id', route((req, res) => res.json(deleteCast(req.params.id))));
  app.get('/api/series/:id/cast', route((req, res) => { requireSeries(req.params.id); res.json({ cast: listCast(req.params.id) }); }));
  app.post('/api/series/:id/cast', route((req, res) => res.status(201).json(createCast({ ...(req.body || {}), series: req.params.id }))));
  app.post('/api/series', route(async (req, res) => res.status(201).json(await createSeries(req.body || {}))));
  app.get('/api/series/:id/match', route(async (req, res) => res.json(await matchFile(req.params.id, String(req.query.file || '')))));
  app.get('/api/series/:id', route((req, res) => { const s = getSeries(req.params.id); return s ? res.json(s) : res.status(404).json({ error: 'no such series' }); }));
  app.put('/api/series/:id', route(async (req, res) => res.json(await updateSeries(req.params.id, req.body || {}))));
  app.delete('/api/series/:id', route((req, res) => res.json(deleteSeries(req.params.id))));
}

// ── the cast: characters, products and places that belong to a series ──────────────────────────────────────────
// After Dan Kieft's questionnaire (docs/WORLD-TO-FILM-OUTLINE.md §12): a character is described by answering fixed
// questions, the answers become one description every maker repeats word for word, and a set of reference views made
// from one picture (looks.cast_views) is what image-taking makers are given. A real person needs a consent record.
export const CAST_KINDS = ['character', 'product', 'location'];
export const QUESTIONS = {
  character: [
    { key: 'age', ask: 'Age or age range', required: true }, { key: 'presentation', ask: 'Woman, man, girl, boy, or other', required: true },
    { key: 'build', ask: 'Build and height' }, { key: 'skin', ask: 'Skin tone' }, { key: 'face', ask: 'Face: shape, eyes, brows, nose' },
    { key: 'hair', ask: 'Hair: colour, length, style', required: true }, { key: 'facial_hair', ask: 'Facial hair' },
    { key: 'marks', ask: 'Marks that make them them: freckles, scars, glasses, tattoos' },
    { key: 'outfit', ask: 'Outfit, with colours', required: true }, { key: 'accessories', ask: 'Accessories' },
    { key: 'voice', ask: 'Voice (a VoiceStudio voice id, e.g. vaughn-one, overlord)' }, { key: 'manner', ask: 'How they move and talk: pauses, gestures, posture' },
  ],
  product: [
    { key: 'what', ask: 'What it is', required: true }, { key: 'size', ask: 'Real size in cm', required: true },
    { key: 'materials', ask: 'Materials and finish' }, { key: 'colours', ask: 'Colours', required: true },
    { key: 'label', ask: 'Exact text on the label (wording, as printed)' }, { key: 'shape', ask: 'Shape and parts' }, { key: 'not', ask: 'What it is NOT (no lid, no second box…)' },
  ],
  location: [
    { key: 'place', ask: 'What the place is', required: true }, { key: 'time', ask: 'Time of day' }, { key: 'light', ask: 'Light sources' },
    { key: 'weather', ask: 'Weather' }, { key: 'landmarks', ask: 'Things that must be there' }, { key: 'scale', ask: 'Scale check (a doorway, a car)' }, { key: 'mood', ask: 'Mood' },
  ],
};
/** One description from the answers, in a fixed order (pure). Returns { description, missing } — missing = required unanswered. */
export function describeCast(kind, name, answers = {}) {
  const qs = QUESTIONS[kind];
  if (!qs) throw Object.assign(new Error(`kind must be one of ${CAST_KINDS.join(', ')}`), { status: 400 });
  // "none", "no", "n/a" mean nothing to describe: left out, not written into the description as a word
  const a = k => { const v = String(answers[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, 160); return /^(none|no|n\/?a|nothing|-)\.?$/i.test(v) ? '' : v; };
  const missing = qs.filter(q => q.required && !a(q.key)).map(q => q.key);
  let d;
  if (kind === 'character') d = [`${name}: ${[a('presentation'), a('age') && `aged ${a('age')}`].filter(Boolean).join(', ')}`, a('build'), a('skin') && `${a('skin')} skin`, a('face'), a('hair') && `hair ${a('hair')}`, a('facial_hair'), a('marks'), a('outfit') && `wearing ${a('outfit')}`, a('accessories') && `with ${a('accessories')}`].filter(Boolean).join('; ');
  else if (kind === 'product') d = [`${name}: ${a('what')}`, a('size') && `${a('size')} in real size`, a('materials'), a('colours') && `colours ${a('colours')}`, a('shape'), a('label') && `label reads exactly "${a('label')}"`, a('not') && `not: ${a('not')}`].filter(Boolean).join('; ');
  else d = [`${name}: ${a('place')}`, a('time'), a('light') && `lit by ${a('light')}`, a('weather'), a('landmarks') && `with ${a('landmarks')}`, a('scale') && `scale: ${a('scale')}`, a('mood')].filter(Boolean).join('; ');
  return { description: cleanSubject(d).subject.slice(0, 700), missing };
}

db.exec(`CREATE TABLE IF NOT EXISTS series_cast (
  id TEXT PRIMARY KEY, series_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, answers TEXT NOT NULL, description TEXT NOT NULL,
  picture TEXT, views TEXT, sheet TEXT, voice TEXT, real_person INTEGER NOT NULL DEFAULT 0, consent TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
)`);
for (const col of ['lora', 'faces']) if (!db.prepare(`PRAGMA table_info(series_cast)`).all().some(c => c.name === col)) db.exec(`ALTER TABLE series_cast ADD COLUMN ${col} TEXT`);
const castView = r => r && { id: r.id, series: r.series_id, kind: r.kind, name: r.name, answers: parse(r.answers) || {}, description: r.description, picture: r.picture, views: parse(r.views) || [], sheet: r.sheet, voice: r.voice, realPerson: !!r.real_person, consent: parse(r.consent), lora: parse(r.lora), faces: parse(r.faces), createdAt: r.created_at, updatedAt: r.updated_at };
/**
 * A cast description is derived from its answers alone, so a fix to describeCast must reach entries made before it
 * (the hiker kept "…worn down; none; wearing…" after "none" answers were dropped). Re-derived once when this loads.
 */
export function refreshCastDescriptions() {
  let changed = 0;
  for (const r of db.prepare(`SELECT id, kind, name, answers, description FROM series_cast`).all()) {
    try {
      const { description } = describeCast(r.kind, r.name, parse(r.answers) || {});
      if (description && description !== r.description) { db.prepare(`UPDATE series_cast SET description = ?, updated_at = ? WHERE id = ?`).run(description, Date.now(), r.id); changed++; }
    } catch (e) { console.error(`[series] cast ${r.id}: description not refreshed (${e.message})`); }
  }
  return changed;
}
export const getCast = id => castView(db.prepare(`SELECT * FROM series_cast WHERE id = ?`).get(String(id || '')));
export const listCast = seriesId => db.prepare(`SELECT * FROM series_cast WHERE series_id = ? ORDER BY created_at`).all(String(seriesId)).map(castView);
/**
 * Add a character, product or location to a series from questionnaire answers. A real person (realPerson: true) is
 * only stored with consent: { given: true, who, purpose } — recorded with the entry and its date.
 */
export function createCast({ series, kind = 'character', name, answers = {}, picture = null, realPerson = false, consent = null }) {
  const s = requireSeries(series);
  if (!s) throw Object.assign(new Error('give the series this belongs to'), { status: 400 });
  const nm = String(name || '').trim().slice(0, 60);
  if (nm.length < 2) throw Object.assign(new Error('name the character, product or place'), { status: 400 });
  const { description, missing } = describeCast(kind, nm, answers);
  if (missing.length) throw Object.assign(new Error(`answer these first: ${missing.map(k => QUESTIONS[kind].find(q => q.key === k).ask).join('; ')}`), { status: 400, missing });
  if (realPerson && !(consent && consent.given === true && String(consent.who || '').trim())) throw Object.assign(new Error("a real person's likeness is only stored with their consent: consent: { given: true, who, purpose }"), { status: 422, code: 'consent_required' });
  if (picture) shelfFile(picture);
  let id = `${s.id}--${slug(nm)}`; for (let k = 2; getCast(id); k++) id = `${s.id}--${slug(nm)}-${k}`;
  const t = Date.now();
  db.prepare(`INSERT INTO series_cast (id, series_id, kind, name, answers, description, picture, voice, real_person, consent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, s.id, kind, nm, JSON.stringify(answers), description, picture, kind === 'character' ? (String(answers.voice || '').trim() || null) : null, realPerson ? 1 : 0, realPerson ? JSON.stringify({ ...consent, recordedAt: new Date(t).toISOString() }) : null, t, t);
  return getCast(id);
}
export function setCastViews(id, { picture, views, sheet }) {
  db.prepare(`UPDATE series_cast SET picture = COALESCE(?, picture), views = ?, sheet = ?, updated_at = ? WHERE id = ?`).run(picture || null, JSON.stringify(views || []), sheet || null, Date.now(), String(id));
  return getCast(id);
}
/** A trained character LoRA for a cast entry: {name, token, strength, …}; null removes it (the entry goes back to its description). */
export function setCastLora(id, lora) {
  db.prepare(`UPDATE series_cast SET lora = ?, updated_at = ? WHERE id = ?`).run(lora ? JSON.stringify(lora) : null, Date.now(), String(id));
  return getCast(id);
}
/** Face references for identity checks (face-id.js): {files, features, …}; null removes them. */
export function setCastFaces(id, faces) {
  db.prepare(`UPDATE series_cast SET faces = ?, updated_at = ? WHERE id = ?`).run(faces ? JSON.stringify(faces) : null, Date.now(), String(id));
  return getCast(id);
}
const allCastFaces = () => db.prepare(`SELECT id, name, faces FROM series_cast WHERE faces IS NOT NULL`).all().map(r => ({ ...r, faces: JSON.parse(r.faces) }));
/**
 * Every other Cast member's face references, for the look-alike margin (2026-12-07): [{id, name, refs}] with at least 3
 * references each. A source that fails gives [] (the check then runs without the margin) rather than failing the check.
 */
export function otherCastFaces(id, { all = allCastFaces } = {}) {
  try {
    return all().filter(r => r.id !== id && Array.isArray(r.faces?.features) && r.faces.features.length >= 3)
      .map(r => ({ id: r.id, name: r.name, refs: r.faces.features }));
  } catch (e) { console.error(`[series] other cast faces: ${e.message}`); return []; }
}

/** The trigger word a LoRA was trained on, with the class word, for the front of a prompt. */
export const castTrigger = c => (c?.lora?.token ? `${c.lora.token} ${String(c.answers?.presentation || (c.kind === 'product' ? 'product' : 'person')).toLowerCase()}` : '');
/** The LoRA a still loads for these cast entries: the first one that has one (SDXL stills load one LoRA). */
export const castLoraFields = cast => { const c = (cast || []).find(x => x.lora?.name); return c ? { lora: c.lora.name, lora_strength: c.lora.strength ?? 0.9 } : {}; };
export function deleteCast(id) { return { deleted: db.prepare(`DELETE FROM series_cast WHERE id = ?`).run(String(id)).changes > 0 }; }
/** The cast entry id for an id: a `person--…` id (a person of the Cast) resolves to the cast entry of their look; anything else is itself. */
export function castIdFor(idOrPerson) {
  const id = String(idOrPerson);
  if (!id.startsWith('person--')) return id;
  const e = getCastPerson(id);
  if (!e) throw Object.assign(new Error(`no person "${id}"`), { status: 404 });
  // any person status with a look is accepted for films on purpose: a film needs the look, not a finished person
  const cast = e.components?.look?.cast;
  if (!cast) throw Object.assign(new Error(`${e.name} has no look yet (status ${e.status})`), { status: 409 });
  return cast;
}
/** Cast entries for a maker: one or several ids (cast entries or people), each must exist. */
export function requireCast(ids) {
  const list = (Array.isArray(ids) ? ids : ids ? [ids] : []).map(String).slice(0, 4);
  return list.map(id => { const c = getCast(castIdFor(id)); if (!c) throw Object.assign(new Error(`no cast entry "${id}"`), { status: 404 }); return c; });
}
/** The cast part of a prompt: every entry's description, word for word. */
export const castPrompt = (cast, { weights = false } = {}) => (cast.length ? ` CAST: ${cast.map(c => { const d = c.lora?.token ? `${castTrigger(c)}, ${c.description}` : c.description; const g = weights ? bleedGuard(c.description) : null; return g?.emphasis.length ? `${d}, wearing ${g.emphasis.join(', ')}` : d; }).join(' | ')}.` : '');
/** The colour-bleed negatives for these cast entries (SDXL): each garment kept off the other colour words in its description. */
export const castNegative = cast => [...new Set((cast || []).flatMap(c => bleedGuard(c.description).negative))].join(', ');
/** The picture an image-taking maker is given for a cast entry: its front view, else its source picture. */
export const castReference = c => (c.views && c.views[0]) || c.picture || null;

// derived descriptions follow the current rules (see refreshCastDescriptions)
try { const n = refreshCastDescriptions(); if (n) console.log(`[series] refreshed ${n} cast description(s)`); } catch (e) { console.error(`[series] cast description refresh: ${e.message}`); }
