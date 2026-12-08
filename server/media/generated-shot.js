/**
 * Generated shots — a commercial's chosen beats as real generated footage, and a check that every shot shows what its
 * line says.
 *
 * Why (R6 audit 2026-12-08, client 4 Halo, gaps 2–3): every shot was a flat cartoon; Runway Gen-4 makes generated
 * 5–10 s shots. Props matched the script only loosely and the product never appeared in a shot.
 *
 * What happens, per chosen beat (default: the hero shot, never the end card):
 *   1. a start still at the generation size (960×544, what fraymus-home's 12 GB card runs Wan 2.2 TI2V 5B at for the
 *      Looks jobs): the brand kit's product picture standing in the middle of a backdrop in the shot's colours when the
 *      kit has one (so the product is in the footage, and inside every shape's crop), else the shot's own flat frame;
 *   2. a prompt built from the line, its key nouns, the setting, the brand and the product — sent as data in the job's
 *      JSON spec (the worker puts it into ComfyUI's workflow JSON); nothing from a brief ever reaches a shell;
 *   3. the card: `cardLease` (one hub-side holder at a time, and only a worker that holds the shared card lock
 *      D:\Models\fraymus\gpu.lock — scripts/worker/chandra_worker.py GpuFileLock, taken and released in a finally by the
 *      worker for the whole job — that is idle and whose lock no one else holds). The lease is always given back in a
 *      finally;
 *   4. a 5 s clip from the worker's `i2v` kind (Wan 2.2 TI2V 5B, native ComfyUI nodes), checked to open and to move.
 * The renderer (flat/render.js `generated`) crops the clip to each shape and draws the captions, logo and end card over
 * it exactly as on a flat shot. Any failure — no worker, card busy or locked, generation error, a clip that does not
 * move — leaves that beat a flat shot and the package's checks say why. It never fails the commercial.
 *
 * Off unless `generatedShot` is passed to makeCommercial.
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { propsFromLine } from './flat/plan.js';
import { PROPS, lineNamesProp } from './flat/props.js';
import { SETTINGS } from './flat/kit.js';
import { shotSvg } from './flat/scene.js';
import { loadProduct } from './flat/product.js';

/** The size Wan 2.2 TI2V 5B is asked for (multiples of 32; Looks' 16:9 size, known to fit the 12 GB card). */
export const GEN_SIZE = Object.freeze({ width: 960, height: 544 });
/** The clip length asked of the worker (its maximum: 121 frames at 24 fps). */
export const GEN_SECONDS = 5;
/** At most this many beats are generated per commercial unless asked (each holds the card for minutes). */
export const GEN_MAX_BEATS = 2;
/** A clip whose first and last frames differ by less than this (mean grey level, 0–255, at 96 px wide) does not move. */
export const GEN_MIN_MOTION = 1.0;

const NEGATIVE = 'static, still image, frozen, blurry, low quality, distorted, deformed, morphing, melting, extra limbs, duplicate, text, letters, words, captions, subtitles, watermark, logo distortion, flicker, jpeg artifacts, cartoon outlines';
const clip = (s, n) => String(s ?? '').slice(0, n);
/** Brief text made safe to put in a prompt: no control characters, quotes and backticks gone, spaces collapsed. */
const clean = s => String(s ?? '').replace(/[\u0000-\u001f\u007f`"\\]/g, ' ').replace(/\s+/g, ' ').trim();
const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'with', 'by', 'from', 'your', 'our', 'is', 'are', 'that', 'this', 'it', 'its', 'new', 'all', 'more', 'every', 'just']);

/** The product's word in the brief: the word after the brand's name ("Halo headphones" → headphones), or null. Pure. */
export function productWord(briefText = '', brandName = '') {
  const name = String(brandName || '').trim(); if (!name) return null;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`\\b${esc}\\s+([A-Za-z][A-Za-z-]{2,30})`, 'i').exec(String(briefText || ''));
  const w = m ? m[1].toLowerCase() : null;
  return w && !STOP.has(w) ? w : null;
}

const saysWord = (line, word) => { const t = ` ${String(line || '').toLowerCase().replace(/[^a-z0-9 -]/g, ' ').replace(/\s+/g, ' ')} `; const w = String(word).toLowerCase(); return t.includes(` ${w} `) || t.includes(` ${w}s `) || (w.endsWith('s') && t.includes(` ${w.slice(0, -1)} `)); };
const names = (text, noun) => (PROPS[noun] ? lineNamesProp(text, noun) : saysWord(text, noun));

/**
 * The nouns a line says that a picture can show: the props the line names (the flat prop vocabulary, the same
 * matching the art director uses), the brand's name and the product's word when the line says them. Lower case,
 * sorted by first appearance is not promised; deterministic. Pure.
 */
export function keyNouns(line, { brandName = null, productNoun = null } = {}) {
  const out = [...propsFromLine(line, 6)];
  if (productNoun && !out.includes(productNoun) && names(line, productNoun)) out.push(String(productNoun).toLowerCase());
  if (brandName && saysWord(line, String(brandName).toLowerCase().split(/\s+/)[0])) out.push(String(brandName).toLowerCase());
  return [...new Set(out)];
}

/**
 * Does each shot show what its line says? For a flat shot the scene is its props, its setting, the logo (the brand)
 * and the product picture (the brand and the product); for a generated shot it is the prompt sent (`prompts`, keyed by
 * 0-based shot index). `misses`: key nouns the line says that the scene does not show; `extras`: props shown that the
 * line does not say (the product and the brand kit's own props excepted). Deterministic and cheap; a soft check. Pure.
 */
export function relevanceReport(shots, { brandName = null, productNoun = null, kitProps = [], prompts = {} } = {}) {
  const brand = brandName ? String(brandName).toLowerCase() : null;
  const rows = (shots || []).map((sh, k) => {
    const nouns = keyNouns(sh.say, { brandName, productNoun });
    const prompt = prompts[k];
    if (prompt) {
      const misses = nouns.filter(n => !(n === brand ? String(prompt).toLowerCase().includes(n) : names(prompt, n)));
      return { shot: k + 1, via: 'prompt', nouns, shown: nouns.filter(n => !misses.includes(n)), misses, extras: [] };
    }
    const props = sh.props || [], shown = new Set(props);
    if (sh.productProp) shown.add(sh.productProp);
    if (brand && (sh.logo || sh.product || sh.endCard)) shown.add(brand);
    if (productNoun && (sh.product || sh.productProp === productNoun)) shown.add(productNoun);
    const misses = nouns.filter(n => !shown.has(n));
    const extras = props.filter(p => !nouns.includes(p) && p !== productNoun && !kitProps.includes(p));
    return { shot: k + 1, via: 'scene', nouns, shown: nouns.filter(n => shown.has(n)), misses, extras };
  });
  const missed = rows.filter(r => r.misses.length), extra = rows.filter(r => r.extras.length);
  const named = rows.reduce((n, r) => n + r.nouns.length, 0), hit = rows.reduce((n, r) => n + r.shown.length, 0);
  const detail = (missed.length ? `not shown: ${missed.map(r => `shot ${r.shot}: ${r.misses.join(', ')}`).join('; ')}` : `${hit} of ${named} key nouns shown`)
    + (extra.length ? `; shown but not said: ${extra.map(r => `shot ${r.shot}: ${r.extras.join(', ')}`).join('; ')}` : '');
  return { ok: missed.length === 0, named, shown: hit, detail, shots: rows };
}

/**
 * The prompt for one generated beat, built from the line (data, not instructions): what is shown, where, in what
 * light, with the camera held to a slow push so the product stays framed. ≤ 1200 characters. Pure.
 */
export function shotPrompt(shot, { brandName = null, productNoun = null, fromProduct = false, briefText = '' } = {}) {
  const nouns = keyNouns(shot.say, { brandName, productNoun }).filter(n => n !== String(brandName || '').toLowerCase());
  const place = clean(shot.setting || shot.where || '');
  const brand = clean(brandName || ''), product = clean(productNoun || (fromProduct ? 'product' : ''));
  const subject = fromProduct
    ? `Commercial product shot: the ${brand ? `${brand} ` : ''}${product || 'product'} from the start frame stays in the centre of the frame, its shape, colour and details unchanged.`
    : `Commercial film shot${brand ? ` for ${brand}` : ''}.`;
  const shows = nouns.length ? ` It shows ${nouns.map(clean).join(', ')}.` : '';
  const where = place ? ` Setting: ${place}${SETTINGS[place] ? ` (${SETTINGS[place].words.slice(0, 3).join(', ')})` : ''}.` : '';
  const line = ` The moment: ${clip(clean(shot.say), 300)}`;
  const brief = briefText ? ` Brief: ${clip(clean(briefText), 300)}.` : '';
  const style = ' Slow cinematic camera push-in, soft natural light, shallow depth of field, photorealistic, sharp focus, high detail.';
  return { prompt: clip(`${subject}${shows}${where}${line}${brief}${style}`, 1200), negative: NEGATIVE };
}

/**
 * Which shots get generated footage (0-based indexes): `beats` (1-based shot numbers) when given, else the hero —
 * the first shot with the product picture, else shot 2 — never the end card, at most `max`. Pure.
 */
export function chooseBeats(shots, { beats = null, max = GEN_MAX_BEATS } = {}) {
  const n = shots?.length || 0, ok = i => i >= 0 && i < n && !shots[i].endCard;
  let pick;
  if (Array.isArray(beats) && beats.length) pick = [...new Set(beats.map(b => Math.round(Number(b)) - 1))].filter(ok);
  else {
    const hero = shots.findIndex((s, i) => s.product && ok(i));
    pick = [hero >= 0 ? hero : ok(1) ? 1 : ok(0) ? 0 : -1].filter(ok);
  }
  return pick.slice(0, Math.max(0, max));
}

/**
 * The card lease for generated shots. Resolves { ok: true, worker, release } or { ok: false, reason: 'busy' |
 * 'unavailable', detail }; never throws. A worker is taken only when it is idle, ready for i2v, holds the shared card
 * lock (its health names the lock path) and that lock is not held by anyone else; one hub-side holder at a time.
 * `waitMs` > 0 waits (polling every `pollMs`) while the card is busy; an unavailable card is not waited for.
 */
export function cardLease({ pick = null, waitMs = 0, pollMs = 15_000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let holder = null;
  const look = async () => {
    try {
      const p = await (pick || (await import('./workers.js')).pickWorker)('i2v');
      if (!p?.worker) return /\bbusy\b/.test(String(p?.why || '')) ? { reason: 'busy', detail: clip(p.why, 300) } : { reason: 'unavailable', detail: clip(p?.why || 'no worker can generate video', 300) };
      const lock = p.worker.gpuLock;
      if (!lock) return { reason: 'unavailable', detail: `${p.worker.name} does not hold the shared card lock (start the worker with --gpu-lock D:/Models/fraymus/gpu.lock)` };
      if (lock.held && !lock.mine) return { reason: 'busy', detail: `${p.worker.name}'s card is locked by ${clip(lock.holder || `PID ${lock.pid}`, 80)} (${lock.ageS ?? '?'} s)` };
      return { worker: p.worker };
    } catch (e) { return { reason: 'unavailable', detail: clip(e.message, 200) }; }
  };
  return {
    async acquire({ purpose = '' } = {}) {
      const deadline = Date.now() + Math.max(0, waitMs);
      for (;;) {
        let seen;
        if (holder) seen = { reason: 'busy', detail: `another generated shot holds the card on this hub (${clip(holder, 80)})` };
        else seen = await look();
        if (seen.worker && !holder) {
          holder = purpose || 'generated shot';
          let given = false;
          return { ok: true, worker: seen.worker, release: async () => { if (!given) { given = true; holder = null; } } };
        }
        if (seen.reason !== 'busy' || Date.now() + pollMs > deadline) return { ok: false, ...seen };
        await sleep(pollMs);
      }
    },
  };
}

/** One clip from the worker's i2v kind (Wan 2.2 TI2V 5B in ComfyUI on the worker, under its card lock). */
export async function wanGenerate({ worker, prompt, negative, startPng, seconds = GEN_SECONDS, width = GEN_SIZE.width, height = GEN_SIZE.height, seed = null, steps = null, outDir, purpose = 'generated shot', onProgress = null, timeoutMs = 1_800_000 }) {
  const { runOnWorker } = await import('./workers.js');
  const id = `gen-${randomUUID().slice(0, 12)}`;
  const spec = { prompt, negative, seconds, width, height, ...(Number.isInteger(seed) ? { seed } : {}), ...(steps ? { steps: Number(steps) } : {}) };
  const r = await runOnWorker(worker, { id, kind: 'i2v', spec, files: { 'start.png': startPng }, purpose: clip(purpose, 160) }, { outDir, onProgress, timeoutMs });
  const out = r.outputs.find(o => o.name === 'clip.mp4');
  if (!out) throw new Error('the worker finished without a clip');
  return { file: out.path, seconds: r.seconds, detail: r.receipt?.detail || {}, worker: worker.name, job: id };
}

const run = (cmd, args) => new Promise((res, rej) => {
  const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); const out = []; let err = '';
  p.stdout.on('data', d => out.push(d)); p.stderr.on('data', d => { err = (err + d).slice(-2000); }); p.on('error', rej);
  p.on('close', c => (c === 0 ? res(Buffer.concat(out)) : rej(new Error(`${cmd} exited ${c}: ${err.trim().slice(-200)}`))));
});

/** What a clip is: { seconds, width, height, fps } from ffprobe. */
export async function probeClip(file) {
  const j = JSON.parse((await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate,nb_frames:format=duration', '-of', 'json', file])).toString());
  const v = j.streams?.[0]; if (!v) throw new Error('the clip has no picture');
  const [a, b] = String(v.r_frame_rate || '24/1').split('/').map(Number);
  return { seconds: Number(j.format?.duration) || 0, width: v.width, height: v.height, fps: b ? a / b : 24 };
}

/** How much a clip moves: mean grey difference (0–255) between its first and last frames at 96 px wide. */
export async function clipMotion(file, info = null) {
  const p = info || await probeClip(file), w = 96, h = Math.max(2, Math.round(96 * p.height / p.width / 2) * 2);
  const raw = await run('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${w}:${h},format=gray`, '-f', 'rawvideo', 'pipe:1']);
  const n = Math.floor(raw.length / (w * h)); if (n < 2) return 0;
  const a = raw.subarray(0, w * h), z = raw.subarray((n - 1) * w * h, n * w * h);
  let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - z[i]);
  return +(d / a.length).toFixed(2);
}

/**
 * The start still for a product beat: a backdrop in the shot's setting colours, a soft floor shadow, and the product
 * picture (background removed when plain, flat/product.js) standing in the middle — at most 28 % of the frame wide, so
 * a 9:16 crop of the 16:9 clip (31.9 % of its width) still holds all of it. PNG Buffer.
 */
export async function productStill(productPath, { width = GEN_SIZE.width, height = GEN_SIZE.height, setting = 'room' } = {}) {
  const p = await loadProduct(productPath), S = SETTINGS[setting] || SETTINGS.room;
  const cv = createCanvas(width, height), g = cv.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, height); sky.addColorStop(0, S.sky[0]); sky.addColorStop(1, S.sky[1]);
  g.fillStyle = sky; g.fillRect(0, 0, width, height);
  const r = Math.min(width * 0.28 / p.width, height * 0.62 / p.height), pw = p.width * r, ph = p.height * r, cx = width / 2, base = height * 0.8;
  g.fillStyle = 'rgba(0,0,0,0.28)'; g.beginPath(); g.ellipse(cx, base, pw * 0.6, Math.max(4, ph * 0.05), 0, 0, Math.PI * 2); g.fill();
  g.drawImage(p.canvas, cx - pw / 2, base - ph, pw, ph);
  return cv.toBuffer('image/png');
}

/** The start still for a beat without a product picture: the shot's own flat frame (no caption, no label) at the generation size. */
export async function sceneStill(shot, { width = GEN_SIZE.width, height = GEN_SIZE.height, t = 1.0 } = {}) {
  const svg = shotSvg({ ...shot, label: '' }, t, { format: '16:9', dur: 4, caption: null, fadeIn: false });
  const img = await loadImage(Buffer.from(svg)), cv = createCanvas(width, height), g = cv.getContext('2d');
  const r = Math.max(width / img.width, height / img.height), w = img.width * r, h = img.height * r;
  g.drawImage(img, (width - w) / 2, (height - h) / 2, w, h);
  return cv.toBuffer('image/png');
}

/**
 * Generate the chosen beats. Each beat takes the card lease, generates, and gives the lease back in a finally; a beat
 * that cannot be generated falls back to its flat shot with the reason. Never throws (except 'cancelled').
 * @param opts   { beats, max, seed, steps, waitMs, productNoun }
 * @param deps   { lease: { acquire({purpose}) }, generate(args) } — defaults: cardLease() and wanGenerate
 * @returns {{ clips: { [index]: { file, prompt, ... } }, report: [{ shot, status: 'generated'|'fallback', why, prompt, ... }], prompts }}
 */
export async function prepareGeneratedShots({ shots, brand = null, briefText = '', opts = {}, workDir, onProgress = null, isCancelled = () => false, deps = {} }) {
  const lease = deps.lease || cardLease({ waitMs: Number(opts.waitMs) || 0 });
  const generate = deps.generate || wanGenerate;
  const beats = chooseBeats(shots, { beats: opts.beats, max: Number.isInteger(opts.max) ? opts.max : GEN_MAX_BEATS });
  const productNoun = opts.productNoun || productWord(briefText, brand?.name) || null;
  const clips = {}, report = [], prompts = {};
  const dir = join(workDir, 'generated'); mkdirSync(dir, { recursive: true });
  for (const [j, k] of beats.entries()) {
    if (isCancelled()) throw new Error('cancelled');
    const shot = shots[k], t0 = Date.now(), row = { shot: k + 1, status: 'fallback', why: null };
    const fromProduct = !!(brand?.product && existsSync(brand.product));
    const { prompt, negative } = shotPrompt(shot, { brandName: brand?.name || null, productNoun, fromProduct, briefText });
    Object.assign(row, { prompt, start: fromProduct ? 'the brand kit\'s product picture' : 'the shot\'s flat frame' });
    let startPng;
    try { startPng = fromProduct ? await productStill(brand.product, { ...GEN_SIZE, setting: shot.setting }) : await sceneStill(shot); writeFileSync(join(dir, `shot${k + 1}-start.png`), startPng); }
    catch (e) { row.why = `the start still could not be made: ${clip(e.message, 160)}`; report.push(row); continue; }
    onProgress?.(`generating shot ${k + 1}: waiting for the card`, j / beats.length);
    let got;
    try { got = await lease.acquire({ purpose: `commercial shot ${k + 1}: ${clip(shot.say, 80)}` }); }
    catch (e) { got = { ok: false, reason: 'unavailable', detail: clip(e.message, 200) }; }
    if (!got?.ok) { row.why = `card ${got?.reason || 'unavailable'}: ${got?.detail || 'no detail'}`; report.push(row); continue; }
    try {
      onProgress?.(`generating shot ${k + 1} on ${got.worker?.name || 'the card'}`, (j + 0.1) / beats.length);
      const r = await generate({ worker: got.worker, prompt, negative, startPng, seconds: GEN_SECONDS, ...GEN_SIZE, seed: Number.isInteger(opts.seed) ? opts.seed : null, steps: opts.steps || null, outDir: join(dir, `shot${k + 1}`), purpose: `commercial shot ${k + 1}` });
      const info = await probeClip(r.file);
      if (info.seconds < 1) throw new Error(`the clip is ${info.seconds.toFixed(2)} s long`);
      const motion = await clipMotion(r.file, info);
      if (motion < GEN_MIN_MOTION) throw new Error(`the clip does not move (first and last frames differ by ${motion}, under ${GEN_MIN_MOTION})`);
      clips[k] = { file: r.file, prompt, info, motion };
      prompts[k] = prompt;
      Object.assign(row, { status: 'generated', why: null, worker: r.worker || got.worker?.name || null, clip: { seconds: +info.seconds.toFixed(3), width: info.width, height: info.height, fps: +info.fps.toFixed(3) }, motion, engine: r.detail?.engine || null, generateSeconds: r.detail?.generateSeconds ?? null, workerSeconds: r.seconds ?? null, seed: r.detail?.seed ?? null, steps: r.detail?.steps ?? null });
    } catch (e) {
      if (e.message === 'cancelled') throw e;
      row.why = `generation failed: ${clip(e.message, 240)}`;
    } finally {
      try { await got.release(); } catch (e) { console.error('[generated-shot] lease release:', e.message); }
      row.wallSeconds = +((Date.now() - t0) / 1000).toFixed(1);
    }
    report.push(row);
  }
  return { clips, report, prompts, productNoun };
}

/** The package check for generated shots: ok when every asked beat was generated; a fallback says why. Soft. */
export function generatedCheck(report) {
  const fell = report.filter(r => r.status !== 'generated');
  if (!report.length) return { name: 'generated shots', ok: false, hard: false, detail: 'no beat could be generated (only the end card, or no shots)' };
  return { name: 'generated shots', ok: fell.length === 0, hard: false,
    detail: [report.filter(r => r.status === 'generated').map(r => `shot ${r.shot} generated (${r.engine || 'wan'}, ${r.clip?.seconds} s, motion ${r.motion})`).join('; '),
      fell.map(r => `shot ${r.shot}: the flat shot was drawn instead — ${r.why}`).join('; ')].filter(Boolean).join('; ') };
}
