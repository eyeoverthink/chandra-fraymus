/**
 * Takes — a camera path recorded in a walkable city, rendered as reference videos (2026-12-04).
 *
 * Step 1 of docs/WORLD-TO-FILM-OUTLINE.md. A person walks the camera through a city page and records a take
 * (page-kit/city.js: R record, P reset pose, O play, "Save take" downloads the JSON). Here the take is replayed in
 * the shared headless browser at a chosen shape and every 1/24 s is drawn three ways:
 *   color — the city as it looks;  clay — grey forms with sun shading (the "block set" an AI video model repaints);
 *   depth — near white, far black on a log scale (10 m ≈ 60 % grey, 50 m ≈ 35 %, 400 m black): street range is where the detail is.
 * Each pass becomes an mp4 on the shelf. Nothing here calls a model: the passes are the reference, not the film.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, PORT } from '../config.js';
import { withBrowserPage, SITES_DIR } from './page-builder.js';
import { noteMedia } from './media-meta.js';
import { VIDEO_DIR } from './video-engine.js';
import { publish } from '../fleet/bus.js';

export const ASPECTS = { '16:9': [1280, 720], '9:16': [720, 1280], '21:9': [1680, 720], '1:1': [960, 960] };
export const PASSES = ['color', 'clay', 'depth'];
export const FPS = 24;
const MAX_SECONDS = 60, MAX_FRAMES = 20000;

/** A take as JSON, checked: returns { take } or { error } naming what is wrong. */
export function checkTake(take) {
  if (!take || typeof take !== 'object') return { error: 'a take is a JSON object' };
  if (take.kind !== 'chandra-take') return { error: 'not a Chandra take (kind must be "chandra-take")' };
  const F = take.frames;
  if (!Array.isArray(F) || F.length < 2) return { error: 'a take needs at least two camera samples' };
  if (F.length > MAX_FRAMES) return { error: `a take may hold at most ${MAX_FRAMES} samples` };
  let prev = -Infinity;
  for (const f of F) {
    if (!Array.isArray(f) || f.length < 6 || f.slice(0, 6).some(v => typeof v !== 'number' || !Number.isFinite(v))) return { error: 'each sample is [t, x, y, z, yaw, pitch], all numbers' };
    if (f[0] < prev) return { error: 'sample times must not go backwards' };
    prev = f[0];
  }
  const durationS = F[F.length - 1][0] - F[0][0];
  if (durationS <= 0) return { error: 'the take has no length' };
  if (durationS > MAX_SECONDS) return { error: `a take may last at most ${MAX_SECONDS} s (this one is ${durationS.toFixed(1)} s)` };
  const t0 = F[0][0];
  return { take: { kind: 'chandra-take', version: 1, fov: Number.isFinite(take.fov) ? Math.min(2.2, Math.max(0.3, take.fov)) : 1.15, mode: take.mode === 'fly' ? 'fly' : 'walk', durationS, frames: F.map(f => [f[0] - t0, f[1], f[2], f[3], f[4], f[5]]) } };
}

/** Camera jitter: mean absolute second difference of yaw and pitch per sample, radians. A hand-held take has some. */
export function takeJitter(take) {
  const F = take.frames; let s = 0, n = 0;
  for (let i = 2; i < F.length; i++) for (const k of [4, 5]) { s += Math.abs(F[i][k] - 2 * F[i - 1][k] + F[i - 2][k]); n++; }
  return n ? s / n : 0;
}

function encoder(file, fps) {
  const p = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-c:v', 'mjpeg', '-r', String(fps), '-i', 'pipe:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-preset', 'veryfast', '-r', String(fps), '-movflags', '+faststart', file], { windowsHide: true });
  let err = '';
  p.stderr.on('data', d => { err += d; });
  const done = new Promise((resolve, reject) => { p.on('error', reject); p.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg: ${err.trim().slice(0, 300) || `exit ${code}`}`)))); });
  let pipeErr = null;
  p.stdin.on('error', e => { pipeErr = e; });   // one listener for the whole film, not one per frame
  const write = buf => new Promise((resolve, reject) => {
    if (pipeErr) return reject(pipeErr);
    if (p.stdin.write(buf)) return resolve();
    const onDrain = () => { clearInterval(watch); resolve(); };
    const watch = setInterval(() => { if (pipeErr) { p.stdin.off('drain', onDrain); clearInterval(watch); reject(pipeErr); } }, 50);
    p.stdin.once('drain', onDrain);
  });
  return { write, end: () => { p.stdin.end(); return done; }, kill: () => { try { p.kill(); } catch (_) {} } };
}

/**
 * Where the city's characters stand on screen at moment `t` of a take: the depth pass drawn with and without them
 * (same moment, traffic held still) — the pixels that differ are exactly the characters. Returns the box as fractions
 * of the frame {x, y, w, h, feetY, cx} (null when no character is in view), and the frame size it was measured at.
 */
export async function figureBox({ url, take, t = 0, aspect = '16:9' }) {
  const [one] = await figureTimeline({ url, take, times: [t], aspect });
  return one;
}

/** figureBox at several moments of a take on one page load: [{t, box, pixels, width, height}]. */
export async function figureTimeline({ url, take, times = [0], aspect = '16:9', thumb = false }) {
  const [w, h] = ASPECTS[aspect] || ASPECTS['16:9'];
  return withBrowserPage(async page => {
    await page.setViewport({ width: w, height: h });
    // the page may have just been rewritten (its kit refreshed): never let the shared browser answer from its cache,
    // or the old kit ignores hideFigures, both pictures match and the character is "not in view" (seen live)
    await page.setCacheEnabled(false);
    await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
    await page.waitForFunction(() => window.__chandraCity && typeof window.__chandraCity.renderFrame === 'function', { timeout: 60_000 });
    // characters arrive from figures.js: wait for them (a city with none answers after 8 s)
    await page.waitForFunction(() => (window.__chandraCity.state().figures || []).length > 0, { timeout: 8_000 }).catch(() => {});
    const kitOk = await page.evaluate(() => /figuresHidden/.test(document.documentElement.innerHTML));
    if (!kitOk) throw new Error('the page carries a city kit without the hide-figures switch');
    await page.evaluate(() => window.__chandraCity.freeze(true));
    return page.evaluate(async (tk, times, doThumb) => {
      const out = [];
      for (const t of times) out.push({ t, ...(await measure(t)) });
      // thumb: the depth picture WITH the characters at 160x90 grey, to compare with a take rendered earlier
      if (doThumb) for (const r of out) { const im = await grab(r.t, false); const c = document.createElement('canvas'); c.width = 160; c.height = 90; const x = c.getContext('2d'); x.drawImage(im, 0, 0, 160, 90); const d = x.getImageData(0, 0, 160, 90).data; const g = new Array(160 * 90); for (let i = 0; i < g.length; i++) g[i] = Math.round((d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3); r.thumb = g; }
      return out;
      function grab(t, hide) { const C = window.__chandraCity; return new Promise(res => { const img = new Image(); img.onload = () => res(img); img.src = C.renderFrame({ take: tk, t, pass: 'depth', time: t, dt: 0, hideFigures: hide, hideTraffic: true, type: 'image/png' }); }); }
      async function measure(t) {
      const a = await grab(t, false), b = await grab(t, true);
      const W = a.width, H = a.height, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
      const g = cv.getContext('2d'); g.drawImage(a, 0, 0); const da = g.getImageData(0, 0, W, H).data; g.drawImage(b, 0, 0); const db = g.getImageData(0, 0, W, H).data;
      let x0 = W, y0 = H, x1 = -1, y1 = -1, n = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; if (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) > 24) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } }
      if (n < 30) return { box: null, width: W, height: H };
      return { box: { x: x0 / W, y: y0 / H, w: (x1 - x0 + 1) / W, h: (y1 - y0 + 1) / H, feetY: (y1 + 1) / H, cx: (x0 + x1 + 1) / 2 / W }, pixels: n, width: W, height: H };
      }
    }, take, times, thumb);
  });
}

/**
 * The first moment a character is fully in view, from a figureTimeline: at least 80 % of their tallest height on screen
 * and not cut off at the left or right edge. null when they never are.
 */
export function firstFullView(timeline) {
  return fullViews(timeline)[0] || null;
}

/** Every moment of a figureTimeline at which the character is fully in view, in time order (see firstFullView). */
export function fullViews(timeline) {
  const seen = timeline.filter(r => r.box);
  if (!seen.length) return [];
  const tallest = Math.max(...seen.map(r => r.box.h));
  return seen.filter(r => r.box.h >= 0.8 * tallest && r.box.x > 0.01 && r.box.x + r.box.w < 0.99);
}

/**
 * Does a take rendered earlier show the character where the page draws them now? Mean grey difference inside the box
 * between the page's depth picture (with characters, 160x90 grey) and the take's depth frame at the same moment.
 * Walkers in takes rendered before 2026-12-05 stand wherever the page's load time put them, so this catches those.
 */
export function boxAgrees(pageThumb, takeThumb, box, limit = 12) {
  const x0 = Math.max(0, Math.floor(box.x * 160)), x1 = Math.min(160, Math.ceil((box.x + box.w) * 160));
  const y0 = Math.max(0, Math.floor(box.y * 90)), y1 = Math.min(90, Math.ceil((box.y + box.h) * 90));
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { sum += Math.abs(pageThumb[y * 160 + x] - takeThumb[y * 160 + x]); n++; }
  const diff = n ? sum / n : 255;
  return { ok: diff <= limit, diff: +diff.toFixed(1), limit };
}

/**
 * Replay `take` on the page at `url`; write one mp4 per pass into `outDir`.
 * Returns { files: {pass: path}, frames, seconds, stats: {pass: {first, last, meanStd}} }.
 */
export async function renderTake({ url, take, aspect = '16:9', passes = PASSES, fps = FPS, outDir, onProgress = () => {} }) {
  const [w, h] = ASPECTS[aspect] || ASPECTS['16:9'];
  const use = PASSES.filter(p => passes.includes(p));
  if (!use.length) throw new Error('no pass to render');
  mkdirSync(outDir, { recursive: true });
  const count = Math.max(2, Math.round(take.durationS * fps) + 1);
  return withBrowserPage(async page => {
    await page.setViewport({ width: w, height: h });
    await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
    await page.waitForFunction(() => window.__chandraCity && typeof window.__chandraCity.renderFrame === 'function', { timeout: 60_000 });
    await page.evaluate(() => window.__chandraCity.freeze(true));
    const enc = Object.fromEntries(use.map(p => [p, encoder(join(outDir, `${p}.mp4`), fps)]));
    const stats = Object.fromEntries(use.map(p => [p, { std: [], mean: [] }]));
    try {
      for (let i = 0; i < count; i++) {
        const t = Math.min(take.durationS, i / fps);
        // all passes of one moment in one call, so traffic and time match across the three videos
        const shots = await page.evaluate((tk, t, use, dt) => use.map((pass, j) => window.__chandraCity.renderFrame({ take: tk, t, pass, time: t, dt: j === 0 ? dt : 0, stats: true })), take, t, use, i ? 1 / fps : 0);
        for (let j = 0; j < use.length; j++) {
          const s = shots[j];
          await enc[use[j]].write(Buffer.from(s.url.slice(s.url.indexOf(',') + 1), 'base64'));
          stats[use[j]].std.push(s.std); stats[use[j]].mean.push(s.mean);
        }
        if (i % 24 === 0) onProgress(i / count);
      }
      for (const p of use) await enc[p].end();
    } catch (e) { for (const p of use) enc[p].kill(); throw e; }
    const files = Object.fromEntries(use.map(p => [p, join(outDir, `${p}.mp4`)]));
    const summary = Object.fromEntries(use.map(p => { const S = stats[p]; return [p, { meanStd: +(S.std.reduce((a, b) => a + b, 0) / S.std.length).toFixed(2), firstMean: +S.mean[0].toFixed(1), lastMean: +S.mean[S.mean.length - 1].toFixed(1) }]; }));
    return { files, frames: count, seconds: take.durationS, size: [w, h], stats: summary };
  });
}

// ── jobs: one at a time, in memory (the files and provenance are what last) ────────────────────────────────────
const jobs = new Map();
let chain = Promise.resolve();
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

/** Start rendering a take on one of Chandra's own city pages. */
export function startTakeRender({ site, take, aspect = '16:9', passes = PASSES, source = 'api' }) {
  const slug = String(site || '').replace(/^\/?sites\//, '').replace(/\/+$/, '');
  if (!SLUG_RE.test(slug)) throw Object.assign(new Error('site must be the name of a page under /sites (e.g. "union-square-san-francisco")'), { status: 400 });
  if (!existsSync(join(SITES_DIR, slug, 'index.html'))) throw Object.assign(new Error(`no page /sites/${slug}/`), { status: 404 });
  const checked = checkTake(typeof take === 'string' ? safeParse(take) : take);
  if (checked.error) throw Object.assign(new Error(checked.error), { status: 400 });
  if (!ASPECTS[aspect]) throw Object.assign(new Error(`aspect must be one of ${Object.keys(ASPECTS).join(', ')}`), { status: 400 });
  const id = `take-${randomUUID().slice(0, 8)}`;
  const job = { id, site: slug, aspect, passes: PASSES.filter(p => passes.includes(p)), status: 'queued', progress: 0, seconds: checked.take.durationS, jitter: +takeJitter(checked.take).toFixed(5), files: null, error: null, startedAt: Date.now(), source };
  jobs.set(id, job);
  chain = chain.then(() => runJob(job, checked.take)).catch(() => {});
  return view(job);
}

async function runJob(job, take) {
  job.status = 'running';
  const outDir = join(DATA_DIR, 'creations', job.id);
  try {
    mkdirSync(outDir, { recursive: true });
    // the site travels with the take, so later steps (a film's cast reference) can open the same page
    writeFileSync(join(outDir, 'take.json'), JSON.stringify({ ...take, site: job.site, aspect: job.aspect }));
    const r = await renderTake({ url: `http://127.0.0.1:${PORT}/sites/${job.site}/`, take, aspect: job.aspect, passes: job.passes, outDir, onProgress: p => { job.progress = +p.toFixed(2); } });
    const shelf = {};
    for (const [pass, file] of Object.entries(r.files)) {
      const name = `${Date.now()}-${job.id}-${pass}.mp4`;
      copyFileSync(file, join(VIDEO_DIR, name));
      noteMedia(name, 'take', [`${pass} pass of a ${job.seconds.toFixed(1)} s camera take in /sites/${job.site}/`, { aspect: job.aspect, frames: r.frames, fps: FPS }]);
      shelf[pass] = name;
    }
    Object.assign(job, { status: 'completed', progress: 1, files: shelf, folder: outDir, frames: r.frames, size: r.size, stats: r.stats, finishedAt: Date.now() });
    publish('take-render', 'system.studio', { action: 'take_rendered', id: job.id, site: job.site, seconds: job.seconds, passes: Object.keys(shelf) });
  } catch (e) {
    Object.assign(job, { status: 'error', error: String(e.message).slice(0, 300), finishedAt: Date.now() });
  }
}

const view = j => j && ({ ...j });
export const getTakeJob = id => view(jobs.get(id));
export const listTakeJobs = () => [...jobs.values()].slice(-20).reverse().map(view);
function safeParse(s) { try { return JSON.parse(s); } catch (_) { return null; } }

export function installTakeRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
  app.get('/api/worlds/takes', route((req, res) => res.json({ aspects: Object.keys(ASPECTS), passes: PASSES, fps: FPS, jobs: listTakeJobs() })));
  app.post('/api/worlds/takes', route((req, res) => { const b = req.body || {}; res.status(202).json(startTakeRender({ site: b.site, take: b.take, aspect: b.aspect || '16:9', passes: Array.isArray(b.passes) ? b.passes : PASSES })); }));
  app.get('/api/worlds/takes/:id', route((req, res) => { const j = getTakeJob(req.params.id); if (!j) return res.status(404).json({ error: 'no such take job' }); res.json(j); }));
}
