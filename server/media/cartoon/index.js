/**
 * Cartoon show jobs (2026-12-07, spec docs/superpowers/specs/2026-12-07-cartoon-show-design.md). Every job runs on
 * the Looks queue, so card work stays one job at a time. Machines (the painter, the vision reader, workers, voices)
 * come in through `deps`, so tests run with stand-ins.
 */
import { basename, join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { DATA_DIR } from '../../config.js';
import { enqueueLook, paintStills, inpaintInput, lookJob } from '../looks/index.js';
import { splitFigures, cropBox } from '../looks/turnaround.js';
import { createSeries, requireSeries, describeCast, createCast, setCastViews, getCast, matchPath } from '../series.js';
import { noteMedia } from '../media-meta.js';
import { pickWorker, runOnWorker } from '../workers.js';
import { withOllama } from '../../intelligence/ollama-scheduler.js';
import {
  SITCOM_2D, refPrompts, namesAShow, characterSheetPrompt, propSheetPrompt, locationPlatePrompt, judgeCartoonView,
  CARTOON_VIEW_PROMPT, castAnswers, figureRows, HEAD_SHARE, ACTING_AREA, placeFigures, keyOut, scaleFor,
} from './plan.js';
const sharp = createRequire(import.meta.url)('sharp');
const MEDIA_DIR = join(DATA_DIR, 'media');
const OLLAMA = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const VISION_MODEL = process.env.CAST_VISION_MODEL || process.env.SERIES_VISION_MODEL || 'qwen3-vl:4b';
const newName = ext => `${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;

const clip = (s, n) => String(s ?? '').slice(0, n);
const seed = () => Math.floor(Math.random() * 2 ** 31);
export const ANIME_CHECKPOINT = 'animagine-xl-4.0-opt.safetensors';

/** Paint n original reference stills in the written style and make a series of them (STYLE = the written style). */
export function startCartoonStyle({ name = 'Cold Storage', checkpoint = null, count = 5, seed: base = null, deps = {}, source = 'api' } = {}) {
  const paint = deps.paint || paintStills, makeSeries = deps.createSeries || createSeries;
  const prompts = refPrompts(count);
  return enqueueLook('cartoon-style', `${prompts.length} reference stills for "${clip(name, 60)}"`, async job => {
    const s0 = Number.isInteger(base) ? base : seed();
    const items = prompts.map((p, i) => ({ ...p, width: 1216, height: 704, steps: 28, seed: s0 + i, ...(checkpoint ? { checkpoint, checkpointPrompt: p.prompt, checkpointNegative: p.negative, cfg: 5 } : {}) }));
    job.stage = 'painting the reference stills';
    const painted = await paint(items, `cartoon style references for ${name}`, job);
    const refs = [], errors = [];
    painted.forEach((r, i) => {
      if (!r?.ok) { errors.push(r?.error || 'not painted'); return; }
      const file = basename(r.path);
      noteMedia(file, 'cartoon-ref', [items[i].prompt, { seed: items[i].seed, checkpoint: r.checkpoint || checkpoint || 'sd_xl_base_1.0.safetensors', series: name, paintedOn: r.paintedOn }], { source });
      refs.push(file);
    });
    if (!refs.length) throw new Error(`no reference still was painted: ${clip(errors.join('; '), 200)}`);
    job.stage = 'measuring the references into a series';
    // the written style is the series' STYLE; the vision model is not asked, so no show's name can enter it
    const series = await makeSeries({ name, about: 'original 2D animated sitcom (cartoon show)', refs, notes: `${SITCOM_2D.style}; finish: ${SITCOM_2D.finish}`, exclusions: SITCOM_2D.exclusions, look: null, describe: false });
    const hit = namesAShow(`${series.style} ${series.finish} ${series.exclusions}`);
    if (hit) throw new Error(`the stored style names "${hit}"`);
    return { series: series.id, refs, checkpoint: checkpoint || null, failed: errors.length };
  });
}

// ── Reading a cartoon panel ─────────────────────────────────────────────────────────────────────────────────────────
/** The vision model's reading of one panel (CARTOON_VIEW_PROMPT's JSON). A busy card is tried again; {seen:null, note} on failure. */
export async function readCartoonView(bytes, { model = VISION_MODEL, fetchImpl = fetch, tries = 3, waitMs = 20_000 } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise(r => setTimeout(r, waitMs));
    try {
      const raw = await withOllama('goal', async () => {
        const res = await fetchImpl(`${OLLAMA}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(180_000),
          body: JSON.stringify({ model, stream: false, format: 'json', think: false, options: { temperature: 0, num_ctx: 4096 }, messages: [{ role: 'user', content: CARTOON_VIEW_PROMPT, images: [Buffer.from(bytes).toString('base64')] }] }) });
        if (!res.ok) throw new Error(`the vision model answered ${res.status}`);
        return (await res.json()).message?.content || '';
      }, { label: 'cartoon:read-view' });
      return { seen: JSON.parse(String(raw).replace(/^```(json)?|```$/g, '').trim()), note: null };
    } catch (e) {
      last = { seen: null, note: `no reading: ${clip(e.message, 160)}` };
      if (!/answered 5\d\d|aborted|timeout|fetch failed|ECONN/i.test(e.message)) return last;
    }
  }
  return last;
}

// ── Sheets: character (3 views), prop (2 views), location plate ────────────────────────────────────────────────────
const SHEET_VIEWS = { character: ['front', 'three-quarter', 'side'], product: ['front', 'side'], location: ['plate'] };
export const SHEET_ATTEMPTS = 3;
const raw = async path => { const r = await sharp(readFileSync(path)).removeAlpha().raw().toBuffer({ resolveWithObject: true }); return { d: r.data, w: r.info.width, h: r.info.height }; };

/** Guide lines across a character sheet at the front view's head top, chin, waist and feet (drawn by us, never painted). */
async function withGuideLines(path, rows) {
  const { width: W, height: H } = await sharp(readFileSync(path)).metadata();
  const hh = rows.bottom - rows.top, ys = [rows.top, rows.top + hh * HEAD_SHARE, rows.top + hh * 0.5, rows.bottom].map(Math.round);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${ys.map(y => `<line x1="0" x2="${W}" y1="${y}" y2="${y}" stroke="#2a6f97" stroke-width="2" stroke-dasharray="14 8"/>`).join('')}</svg>`;
  const out = newName('png');
  await sharp(readFileSync(path)).composite([{ input: Buffer.from(svg) }]).png().toFile(join(MEDIA_DIR, out));
  return { file: out, lines: ys };
}

/**
 * One sheet in the series' style. kind: person | robot | product | location. Up to SHEET_ATTEMPTS paintings on new
 * seeds; kept only when the figure count is right and every panel passes the cartoon check. Stored as a cast entry.
 */
export function startCartoonSheet({ series, kind = 'person', name, answers = {}, seed: base = null, deps = {}, source = 'api' } = {}) {
  const S = requireSeries(series);
  if (!S) throw Object.assign(new Error('give the series this sheet belongs to'), { status: 400 });
  if (!['person', 'robot', 'product', 'location'].includes(kind)) throw Object.assign(new Error('kind is one of person, robot, product, location'), { status: 400 });
  const ca = castAnswers({ name, kind, answers });
  const { description, missing } = describeCast(ca.kind, String(name || '').trim(), ca.answers);
  if (missing.length) throw Object.assign(new Error(`answer these first: ${missing.join(', ')}`), { status: 400, missing });
  const paint = deps.paint || paintStills, read = deps.readCartoonView || readCartoonView;
  const views = SHEET_VIEWS[ca.kind], want = views.length;
  const ask = ca.kind === 'character' ? characterSheetPrompt(description, S) : ca.kind === 'product' ? propSheetPrompt(description, S) : locationPlatePrompt(description, S);
  const ctx = { S, ca, name, description, views, want, ask, base, paint, read, source };
  return enqueueLook('cartoon-sheet', `${ca.kind} sheet: ${clip(name, 50)}`, job => sheetWork(job, ctx));
}
/** The sheet work itself; called by startCartoonSheet's job and directly inside an episode job (one queue). */
export async function sheetWork(job, { S, ca, name, description, views, want, ask, base, paint, read, source }) {
  {
    const s0 = Number.isInteger(base) ? base : seed();
    let lastProblems = [];
    for (let attempt = 1; attempt <= SHEET_ATTEMPTS; attempt++) {
      job.stage = `painting the sheet (attempt ${attempt} of ${SHEET_ATTEMPTS})`;
      const [r] = await paint([{ prompt: ask.prompt, negative: ask.negative, width: ask.width, height: ask.height, steps: 28, seed: s0 + attempt }], `${ca.kind} sheet of ${name}`, job);
      if (!r?.ok) { lastProblems = [r?.error || 'not painted']; continue; }
      const pic = await raw(r.path);
      let boxes;
      if (ca.kind === 'location') boxes = [{ left: 0, top: 0, width: pic.w, height: pic.h }];
      else {
        const figs = splitFigures(pic.d, pic.w, pic.h);
        if (figs.length !== want) { lastProblems = [`found ${figs.length} figure(s), wanted ${want}`]; continue; }
        boxes = figs.map((f, i) => cropBox(f, pic.w, pic.h, { lo: i ? Math.round((figs[i - 1].x1 + f.x0) / 2) : 0, hi: i < figs.length - 1 ? Math.round((f.x1 + figs[i + 1].x0) / 2) : pic.w - 1 }));
      }
      job.stage = `checking ${want} panel(s)`;
      const panels = [], checks = [];
      for (let i = 0; i < boxes.length; i++) {
        const png = await sharp(readFileSync(r.path)).extract(boxes[i]).png().toBuffer();
        const reading = await read(png);
        const verdict = reading?.seen ? judgeCartoonView(reading.seen, description, { kind: ca.kind }) : { ok: false, problems: [`panel ${i + 1} unchecked: ${reading?.note || 'no reading'}`] };
        checks.push({ view: views[i], ...verdict, seen: reading?.seen || null });
        panels.push(png);
      }
      const bad = checks.filter(c => !c.ok);
      if (bad.length) { lastProblems = bad.flatMap(c => c.problems.map(p => `${c.view}: ${p}`)); continue; }
      // kept: every panel on the shelf with what it is, the sheet with guide lines, one cast entry
      const files = [];
      for (let i = 0; i < panels.length; i++) {
        const f = newName('png'); writeFileSync(join(MEDIA_DIR, f), panels[i]);
        noteMedia(f, 'cartoon-sheet', [`${name}: ${views[i]} view`, { series: S.id, kind: ca.kind, view: views[i], sheet: basename(r.path), description: clip(description, 300) }], { source });
        files.push(f);
      }
      let sheet = basename(r.path), lines = null;
      if (ca.kind === 'character') {
        const rows = figureRows(pic.d, pic.w, pic.h, { x0: boxes[0].left, x1: boxes[0].left + boxes[0].width - 1 });
        if (rows) { const g = await withGuideLines(r.path, rows); sheet = g.file; lines = g.lines; }
      }
      noteMedia(sheet, 'cartoon-sheet', [`${name}: ${ca.kind} sheet`, { series: S.id, kind: ca.kind, views: files, guideLines: lines, attempt, seed: s0 + attempt }], { source });
      const c = createCast({ series: S.id, kind: ca.kind, name, answers: ca.answers });
      setCastViews(c.id, { picture: files[0], views: files, sheet });
      return { cast: c.id, sheet, views: files, checks: checks.map(({ seen, ...k }) => k), attempt, robot: ca.robot, ...(ca.kind === 'location' ? { area: ACTING_AREA } : {}) };
    }
    throw new Error(`the ${ca.kind} sheet for ${name} failed after ${SHEET_ATTEMPTS} attempts: ${clip(lastProblems.join('; '), 300)}`);
  }
}

// ── Outfit change: repaint below the head, keep everything else ────────────────────────────────────────────────────
async function inpaintOnWorker(png, spec, job) {
  const picked = await pickWorker('inpaint');
  if (!picked.worker) throw new Error(`no painter for the outfit edit (${picked.why})`);
  const r = await runOnWorker(picked.worker, { id: `${job.id}-outfit-${randomUUID().slice(0, 4)}`, kind: 'inpaint', spec, files: { 'image.png': png }, purpose: 'outfit edit' }, { outDir: join(DATA_DIR, 'creations', job.id), timeoutMs: 900_000 });
  const p = r.outputs.find(o => o.name === 'plate.png');
  if (!p) throw new Error('the worker sent no picture');
  return readFileSync(p.path);
}
export const OUTFIT_DENOISE = 0.55;
export function startCartoonOutfit({ cast, outfit, deps = {}, source = 'api' } = {}) {
  const c = getCast(cast);
  if (!c || c.kind !== 'character' || !c.views?.length) throw Object.assign(new Error('give a character with a sheet (cast)'), { status: 404 });
  const what = String(outfit || '').trim().slice(0, 160);
  if (what.length < 3) throw Object.assign(new Error('say the new outfit'), { status: 400 });
  const S = requireSeries(c.series);
  const answers = { ...c.answers, outfit: what };
  const { description } = describeCast('character', c.name, answers);
  const inpaint = deps.inpaint || inpaintOnWorker, read = deps.readCartoonView || readCartoonView;
  const ask = characterSheetPrompt(description, S);
  return enqueueLook('cartoon-outfit', `${c.name} in ${clip(what, 50)}`, async job => {
    const files = [], checks = [];
    for (const [i, v] of c.views.entries()) {
      job.stage = `repainting view ${i + 1} of ${c.views.length}`;
      const pic = await raw(join(MEDIA_DIR, v));
      const rows = figureRows(pic.d, pic.w, pic.h, { x0: 0, x1: pic.w - 1 });
      if (!rows) throw new Error(`no figure found in view ${i + 1}`);
      const headEnd = Math.round(rows.top + (rows.bottom - rows.top) * HEAD_SHARE);
      const hole = new Uint8Array(pic.w * pic.h); for (let p = headEnd * pic.w; p < hole.length; p++) hole[p] = 1;
      const s = 1024 / Math.max(pic.w, pic.h), pw = Math.max(512, Math.round((pic.w * s) / 64) * 64), ph = Math.max(512, Math.round((pic.h * s) / 64) * 64);
      const sent = await inpaintInput({ w: pic.w, h: pic.h, d: pic.d }, hole, pw, ph);
      const painted = await sharp(await inpaint(sent, { prompt: ask.prompt, negative: ask.negative, denoise: OUTFIT_DENOISE, seed: 7100 + i }, job)).removeAlpha().resize(pic.w, pic.h, { fit: 'fill' }).raw().toBuffer();
      const out = Buffer.from(pic.d); let head = 0, body = 0, hn = 0, bn = 0;
      for (let p = 0; p < pic.w * pic.h; p++) for (let k = 0; k < 3; k++) {
        const j = p * 3 + k;
        if (hole[p]) { out[j] = painted[j]; body += Math.abs(painted[j] - pic.d[j]); bn++; } else { head += Math.abs(out[j] - pic.d[j]); hn++; }
      }
      const png = await sharp(out, { raw: { width: pic.w, height: pic.h, channels: 3 } }).png().toBuffer();
      const reading = await read(png);
      const verdict = reading?.seen ? judgeCartoonView(reading.seen, description) : { ok: false, problems: [`unchecked: ${reading?.note || 'no reading'}`] };
      checks.push({ view: v, headDiff: hn ? head / hn : 0, bodyDiff: bn ? body / bn : 0, ...verdict });
      if (!verdict.ok) throw new Error(`view ${i + 1} after the outfit edit: ${verdict.problems.join('; ')}`);
      const f = newName('png'); writeFileSync(join(MEDIA_DIR, f), png);
      noteMedia(f, 'cartoon-outfit', [`${c.name} in ${what}`, { from: v, series: c.series, denoise: OUTFIT_DENOISE }], { source });
      files.push(f);
    }
    const nc = createCast({ series: c.series, kind: 'character', name: `${c.name} (${clip(what, 30)})`, answers });
    setCastViews(nc.id, { picture: files[0], views: files, sheet: c.sheet });
    return { cast: nc.id, from: c.id, views: files, checks };
  });
}

// ── Scene still: sheets cut out, placed at scale on the plate, then one light repaint ─────────────────────────────
export const SCENE_DENOISE = 0.35, SCALE_TOLERANCE = 0.15;
const VIEW_INDEX = { front: 0, 'three-quarter': 1, side: 2 };
async function repaintOnWorker(png, spec, job) { return inpaintOnWorker(png, spec, job); }
const kindOf = c => c.kind === 'product' ? 'product' : c.answers?.presentation === 'robot' ? 'robot' : 'person';

/** Height of what changed between the plate and the still inside one placement's columns (the figure as painted). */
function measuredHeight(still, plate, box) {
  let top = -1, bottom = -1;
  const x0 = Math.max(0, box.x), x1 = Math.min(still.w - 1, box.x + box.w - 1);
  for (let y = 0; y < still.h; y++) {
    let hit = 0;
    for (let x = x0; x <= x1; x++) { const i = (y * still.w + x) * 3; if (Math.abs(still.d[i] - plate.d[i]) + Math.abs(still.d[i + 1] - plate.d[i + 1]) + Math.abs(still.d[i + 2] - plate.d[i + 2]) > 60) hit++; }
    if (hit > (x1 - x0 + 1) * 0.05) { if (top < 0) top = y; bottom = y; }
  }
  return top < 0 ? 0 : bottom - top + 1;
}

export function startCartoonScene({ series, location, cast = [], props = [], view = 'front', prompt = '', deps = {}, source = 'api' } = {}) {
  const S = requireSeries(series);
  const L = getCast(location);
  if (!L || L.kind !== 'location' || !L.views?.length) throw Object.assign(new Error('give a location plate (location) made by a location sheet'), { status: 404 });
  const people = cast.map(id => { const c = getCast(id); if (!c?.views?.length) throw Object.assign(new Error(`no sheet for cast "${id}"`), { status: 404 }); return c; });
  const things = props.map(p => { const c = getCast(p?.id || p); if (!c?.views?.length) throw Object.assign(new Error(`no sheet for prop "${p?.id || p}"`), { status: 404 }); return c; });
  const repaint = deps.repaint || repaintOnWorker, read = deps.readCartoonView || readCartoonView;
  const ctx = { S, L, people, things, view, prompt, repaint, read, source };
  return enqueueLook('cartoon-scene', `scene in ${clip(L.name, 40)} with ${[...people, ...things].map(c => c.name).join(', ')}`, job => sceneWork(job, ctx));
}
/** The scene work itself; called by startCartoonScene's job and directly inside an episode job. */
export async function sceneWork(job, { S, L, people, things, view = 'front', prompt = '', repaint = repaintOnWorker, read = readCartoonView, source = 'api' }) {
  {
    const platePath = join(MEDIA_DIR, L.views[0]), plate = await raw(platePath);
    const area = { x: Math.round(ACTING_AREA.x * plate.w), y: Math.round(ACTING_AREA.y * plate.h), w: Math.round(ACTING_AREA.w * plate.w), h: Math.round(ACTING_AREA.h * plate.h) };
    const all = [...people, ...things], shares = scaleFor(all.map(c => ({ name: c.name, kind: kindOf(c), answers: c.answers })));
    // every figure cut off its sheet background and cropped to itself
    const cuts = [], notes = [];
    for (const c of all) {
      const back = view === 'back';
      const idx = back ? Math.min(2, c.views.length - 1) : Math.min(VIEW_INDEX[view] ?? 0, c.views.length - 1);
      if (back) notes.push(`${c.name}: no back view, the side view is mirrored`);
      const v = await raw(join(MEDIA_DIR, c.views[idx]));
      const alpha = keyOut(v.d, v.w, v.h);
      let x0 = v.w, y0 = v.h, x1 = -1, y1 = -1;
      for (let p = 0; p < alpha.length; p++) if (alpha[p]) { const x = p % v.w, y = (p / v.w) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x1 < 0) throw new Error(`nothing to cut out of ${c.name}'s sheet`);
      const rgba = Buffer.alloc(v.w * v.h * 4);
      for (let p = 0; p < alpha.length; p++) { rgba[p * 4] = v.d[p * 3]; rgba[p * 4 + 1] = v.d[p * 3 + 1]; rgba[p * 4 + 2] = v.d[p * 3 + 2]; rgba[p * 4 + 3] = alpha[p]; }
      let png = await sharp(rgba, { raw: { width: v.w, height: v.h, channels: 4 } }).extract({ left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 }).png().toBuffer();
      if (back) png = await sharp(png).flop().png().toBuffer();
      cuts.push({ c, png, aspect: (x1 - x0 + 1) / (y1 - y0 + 1) });
    }
    const placements = placeFigures({ w: plate.w, h: plate.h, area }, cuts.map(k => ({ name: k.c.name, heightShare: shares.get(k.c.name), aspect: k.aspect })));
    const layers = [];
    for (const [i, b] of placements.entries()) {
      const sw = Math.round(b.w * 1.1), sh = Math.max(6, Math.round(b.h * 0.05));
      layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${sw}" height="${sh * 2}"><ellipse cx="${sw / 2}" cy="${sh}" rx="${sw / 2}" ry="${sh / 2}" fill="black" fill-opacity="0.28"/></svg>`), left: Math.max(0, b.x - Math.round(b.w * 0.05)), top: Math.min(plate.h - sh * 2, b.y + b.h - sh) });
      layers.push({ input: await sharp(cuts[i].png).resize(b.w, b.h, { fit: 'fill' }).png().toBuffer(), left: b.x, top: b.y });
    }
    const composed = await sharp(readFileSync(platePath)).removeAlpha().composite(layers).png().toBuffer();
    const want = placements.map(b => b.h);
    let still = null, measured = [], denoise = SCENE_DENOISE;
    for (let attempt = 1; attempt <= 2; attempt++, denoise = 0.25) {
      job.stage = `one light repaint (denoise ${denoise})`;
      const comp = await sharp(composed).raw().toBuffer({ resolveWithObject: true });
      const s = 1024 / Math.max(plate.w, plate.h), pw = Math.max(512, Math.round((plate.w * s) / 64) * 64), ph = Math.max(512, Math.round((plate.h * s) / 64) * 64);
      const sent = await inpaintInput({ w: plate.w, h: plate.h, d: comp.data }, new Uint8Array(plate.w * plate.h).fill(1), pw, ph);
      const painted = await sharp(await repaint(sent, { prompt: `${L.description}; ${all.map(k => k.description).join('; ')}. ${prompt}`.slice(0, 1500), negative: SITCOM_2D.exclusions, denoise, seed: 5300 + attempt }, job)).removeAlpha().resize(plate.w, plate.h, { fit: 'fill' }).raw().toBuffer();
      const st = { d: painted, w: plate.w, h: plate.h };
      measured = placements.map(b => measuredHeight(st, plate, b));
      const off = measured.map((m, i) => Math.abs(m / want[i] - 1));
      still = st;
      if (off.every(o => o <= SCALE_TOLERANCE)) break;
      if (attempt === 2) throw new Error(`the repaint changed the figures' scale: heights ${measured.join(', ')} px against ${want.join(', ')} px asked (more than ${SCALE_TOLERANCE * 100} % off)`);
    }
    const file = newName('png');
    await sharp(still.d, { raw: { width: still.w, height: still.h, channels: 3 } }).png().toFile(join(MEDIA_DIR, file));
    const match = await matchPath(S, join(MEDIA_DIR, file)).catch(e => ({ ok: false, note: e.message }));
    const reading = await read(readFileSync(join(MEDIA_DIR, file)));
    const seenFigures = Number(reading?.seen?.figures);
    const checks = { styleMatch: match, figures: reading?.seen ? { asked: all.length, seen: seenFigures, ok: seenFigures >= people.length } : { ok: null, note: reading?.note } };
    noteMedia(file, 'cartoon-scene', [`${L.name}: ${all.map(c => c.name).join(', ')}${prompt ? `; ${prompt}` : ''}`, { series: S.id, location: L.id, cast: all.map(c => c.id), placements, view, denoise, notes }], { source });
    return { still: file, placements, scale: { asked: want, measured }, styleMatch: match, checks, notes };
  }
}

// ── Tools and routes ─────────────────────────────────────────────────────────────────────────────────────────────
const jobView = j => j && { id: j.id, kind: j.kind, describe: j.describe, status: j.status, stage: j.stage, result: j.result, error: j.error, createdAt: j.createdAt };
const started = (job, what) => ({ jobId: job.id, status: job.status, replyToUser: `${what}. It runs on the card queue; ask cartoon.status with job id ${job.id} for the result.` });
const str = (maxLength, description, extra = {}) => ({ type: 'string', maxLength, description, ...extra });
const answersSchema = { type: 'object', description: 'Answers about it: person {age, presentation, hair, outfit, build, face…}; robot {build, face, outfit}; product {what, size in cm, colours}; location {place, time, mood…}', additionalProperties: { type: 'string', maxLength: 160 } };
export function createCartoonTools() {
  return [
    { name: 'cartoon.style', group: 'cartoon', risk: 'safe', ownsReply: true,
      description: 'Start an original 2D cartoon show: paint a few reference stills in a written 2D-sitcom style (no existing show copied) and make a series from them, so every later sheet and scene keeps one look. Returns a job id.',
      parameters: { type: 'object', properties: { name: str(80, 'The show\'s name', { minLength: 2 }), checkpoint: str(80, 'Optional checkpoint file, e.g. animagine-xl-4.0-opt.safetensors'), count: { type: 'integer', minimum: 2, maximum: 6 } }, required: ['name'], additionalProperties: false },
      execute: async ({ args }) => started(startCartoonStyle({ ...args, source: 'agent' }), `Painting the style references for ${args.name}`) },
    { name: 'cartoon.sheet', group: 'cartoon', risk: 'safe', ownsReply: true,
      description: 'Make a model sheet in a cartoon series: a character (person or robot: front, three-quarter and side views at one scale with head-height guide lines), a prop (two views) or a location plate (an empty set). Every panel is checked by the vision model. Returns a job id.',
      parameters: { type: 'object', properties: { series: str(60, 'Series id', { minLength: 2 }), kind: { type: 'string', enum: ['person', 'robot', 'product', 'location'] }, name: str(60, 'Its name', { minLength: 2 }), answers: answersSchema }, required: ['series', 'kind', 'name'], additionalProperties: false },
      execute: async ({ args }) => started(startCartoonSheet({ ...args, source: 'agent' }), `Making the ${args.kind} sheet for ${args.name}`) },
    { name: 'cartoon.outfit', group: 'cartoon', risk: 'safe', ownsReply: true,
      description: 'Change one cartoon character\'s outfit and keep everything else: each view is repainted below the head only. Makes a new cast entry. Returns a job id.',
      parameters: { type: 'object', properties: { cast: str(120, 'Cast entry id of the character', { minLength: 3 }), outfit: str(160, 'The new outfit with colours', { minLength: 3 }) }, required: ['cast', 'outfit'], additionalProperties: false },
      execute: async ({ args }) => started(startCartoonOutfit({ ...args, source: 'agent' }), `Changing the outfit to ${args.outfit}`) },
    { name: 'cartoon.scene', group: 'cartoon', risk: 'safe', ownsReply: true,
      description: 'Make a cartoon scene still: characters and props from their sheets placed at measured scale on a location plate, then one light repaint so they match. The still is a shot\'s start frame. Returns a job id.',
      parameters: { type: 'object', properties: { series: str(60, 'Series id', { minLength: 2 }), location: str(120, 'Cast id of the location plate', { minLength: 3 }), cast: { type: 'array', items: { type: 'string', maxLength: 120 }, description: 'Cast ids of the characters, left to right' }, props: { type: 'array', items: { type: 'string', maxLength: 120 }, description: 'Cast ids of props' }, view: { type: 'string', enum: ['front', 'three-quarter', 'side', 'back'] }, prompt: str(400, 'What is happening, in a few words') }, required: ['series', 'location', 'cast'], additionalProperties: false },
      execute: async ({ args }) => started(startCartoonScene({ ...args, source: 'agent' }), 'Composing the scene still') },
    { name: 'cartoon.status', group: 'cartoon', risk: 'safe',
      description: 'The state and result of a cartoon job (style, sheet, outfit, scene, episode) by job id.',
      parameters: { type: 'object', properties: { jobId: str(40, 'Job id', { minLength: 5 }) }, required: ['jobId'], additionalProperties: false },
      execute: async ({ args }) => jobView(lookJob(args.jobId)) || { error: `no job ${args.jobId}` } },
  ];
}
export function installCartoonRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message, code: e.code }) : next(e)));
  app.get('/api/cartoon', route((_req, res) => res.json({ style: SITCOM_2D, tools: createCartoonTools().map(t => t.name) })));
  app.post('/api/cartoon/style', route((req, res) => res.status(202).json(jobView(startCartoonStyle(req.body || {})))));
  app.post('/api/cartoon/sheet', route((req, res) => res.status(202).json(jobView(startCartoonSheet(req.body || {})))));
  app.post('/api/cartoon/outfit', route((req, res) => res.status(202).json(jobView(startCartoonOutfit(req.body || {})))));
  app.post('/api/cartoon/scene', route((req, res) => res.status(202).json(jobView(startCartoonScene(req.body || {})))));
  app.get('/api/cartoon/jobs/:id', route((req, res) => { const j = lookJob(req.params.id); return j ? res.json(jobView(j)) : res.status(404).json({ error: `no job ${req.params.id}` }); }));
}
