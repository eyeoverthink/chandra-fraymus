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
 *      finally, and only once the worker no longer reports the job running: workers.js runOnWorker rides out lost
 *      contact (backoff, re-attach by job id, R8 audit Halo gap 1) and, when it does give up, cancels the job on the
 *      worker and waits for it to stop before it returns;
 *   4. a 5 s clip from the worker's `i2v` kind (Wan 2.2 TI2V 5B, native ComfyUI nodes), checked to open and to move.
 * The renderer (flat/render.js `generated`) crops the clip to each shape and draws the captions, logo and end card over
 * it exactly as on a flat shot. Any failure — no worker, card busy or locked, generation error, a clip that does not
 * move — leaves that beat a flat shot and the package's checks say why. It never fails the commercial.
 *
 * Off unless `generatedShot` is passed to makeCommercial.
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { propsFromLine } from './flat/plan.js';
import { PROPS, lineNamesProp } from './flat/props.js';
import { SETTINGS } from './flat/kit.js';
import { shotSvg } from './flat/scene.js';
import { loadProduct } from './flat/product.js';
import { clipSharpness } from './sharpness.js';
import { lineNouns, promptRelevance, studioBackdrop, startFrameSsim, stillClip, stylizeClip, START_SSIM_MIN } from './photo-look.js';

/** The size Wan 2.2 TI2V 5B is asked for (multiples of 32; Looks' 16:9 size, known to fit the 12 GB card). */
export const GEN_SIZE = Object.freeze({ width: 960, height: 544 });
/** The native 9:16 size (R7, Halo gap 1): the same pixel count turned upright — a separate generation, not a crop. */
export const GEN_SIZE_V = Object.freeze({ width: 544, height: 960 });
/** 720p-class sizes (Wan 2.2 TI2V 5B's own 1280×704), asked for with `hd: true` or CHANDRA_GEN_HD=1. */
export const GEN_SIZE_HD = Object.freeze({ landscape: Object.freeze({ width: 1280, height: 704 }), portrait: Object.freeze({ width: 704, height: 1280 }) });
/** The generation size for an orientation ('landscape' | 'portrait'). Pure. */
export const genSizeFor = (orientation, { hd = false } = {}) => (hd ? GEN_SIZE_HD[orientation === 'portrait' ? 'portrait' : 'landscape'] : orientation === 'portrait' ? GEN_SIZE_V : GEN_SIZE);
/** The clip length asked of the worker (its maximum: 121 frames at 24 fps). */
export const GEN_SECONDS = 5;
/** At most this many beats are generated per commercial unless asked (each holds the card for minutes). */
export const GEN_MAX_BEATS = 2;
/** With `beats: 'all'` or `'product'`, at most this many beats (every product beat of a 30–60 s spot). */
export const GEN_MAX_ALL = 8;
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
export function shotPrompt(shot, { brandName = null, productNoun = null, fromProduct = false, briefText = '', look = 'flat' } = {}) {
  // R9 (Halo gap 1): the nouns come from the line itself (lineNouns: "sirens" for the sirens line), not only from the
  // flat prop vocabulary — the R9 prompt for a horns/drills/sirens line said "It shows gear"
  const nouns = promptNouns(shot.say, { brandName, productNoun });
  const place = clean(shot.setting || shot.where || '');
  const brand = clean(brandName || ''), product = clean(productNoun || (fromProduct ? 'product' : ''));
  const photo = look === 'photo';
  const subject = fromProduct
    ? `${photo ? 'Photoreal commercial product film' : 'Commercial product shot'}: the ${brand ? `${brand} ` : ''}${product || 'product'} from the start frame stays in the centre of the frame, its shape, colour and details unchanged.`
    : `${photo ? 'Photoreal commercial film shot' : 'Commercial film shot'}${brand ? ` for ${brand}` : ''}.`;
  const shows = nouns.length ? ` ${fromProduct ? 'Around it the scene shows' : 'It shows'} ${nouns.map(clean).join(', ')}.` : '';
  const where = place ? ` Setting: ${place}${SETTINGS[place] ? ` (${SETTINGS[place].words.slice(0, 3).join(', ')})` : ''}.` : '';
  const line = ` The moment: ${clip(clean(shot.say), 300)}`;
  const brief = briefText ? ` Brief: ${clip(clean(briefText), 300)}.` : '';
  const style = photo ? ' Real photograph, real materials, slow cinematic camera push-in, soft studio key light, shallow depth of field, sharp focus, high detail, no illustration.'
    : ' Slow cinematic camera push-in, soft natural light, shallow depth of field, photorealistic, sharp focus, high detail.';
  return { prompt: clip(`${subject}${shows}${where}${line}${brief}${style}`, 1200), negative: photo ? `${NEGATIVE}, cartoon, illustration, drawing, vector art, flat colours` : NEGATIVE, nouns };
}

/**
 * The nouns a generated shot's prompt must ask for: the line's key nouns (props, brand, product) and the other nouns
 * the line says (photo-look.js lineNouns), brand excluded (the product carries it). Deterministic. Pure.
 */
export function promptNouns(line, { brandName = null, productNoun = null, max = 5 } = {}) {
  const brand = String(brandName || '').toLowerCase().split(/\s+/)[0];
  // only nouns the line SAYS: a prop the art director maps a line to ('exclaim' for a loud line) is not one
  const key = keyNouns(line, { brandName, productNoun }).filter(n => n !== String(brandName || '').toLowerCase() && saysWord(line, n));
  const more = lineNouns(line, { max: 8, exclude: [brand, ...key] });
  return [...new Set([...key, ...more])].slice(0, Math.max(max, key.length));
}

/**
 * Which shots get generated footage (0-based indexes): `beats` (1-based shot numbers) when given, else the hero —
 * the first shot with the product picture, else shot 2 — never the end card, at most `max`. Pure.
 */
export function chooseBeats(shots, { beats = null, max = GEN_MAX_BEATS } = {}) {
  const n = shots?.length || 0, ok = i => i >= 0 && i < n && !shots[i].endCard;
  let pick;
  // every beat but the end card ('all'), or every beat that shows the product ('product'; the hero when none does)
  if (beats === 'all') pick = shots.map((_, i) => i).filter(ok);
  else if (beats === 'product') { pick = shots.map((s, i) => (s.product || s.productProp ? i : -1)).filter(ok); if (!pick.length) return chooseBeats(shots, { max }); }
  else if (Array.isArray(beats) && beats.length) pick = [...new Set(beats.map(b => Math.round(Number(b)) - 1))].filter(ok);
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
export async function wanGenerate({ worker, prompt, negative, startPng, seconds = GEN_SECONDS, width = GEN_SIZE.width, height = GEN_SIZE.height, seed = null, steps = null, outDir, purpose = 'generated shot', onProgress = null, timeoutMs = 1_800_000, runOpts = {} }) {
  const { runOnWorker } = await import('./workers.js');
  const id = `gen-${randomUUID().slice(0, 12)}`;
  const spec = { prompt, negative, seconds, width, height, ...(Number.isInteger(seed) ? { seed } : {}), ...(steps ? { steps: Number(steps) } : {}) };
  const r = await runOnWorker(worker, { id, kind: 'i2v', spec, files: { 'start.png': startPng }, purpose: clip(purpose, 160) }, { outDir, onProgress, timeoutMs, ...runOpts });
  const out = r.outputs.find(o => o.name === 'clip.mp4');
  if (!out) throw new Error('the worker finished without a clip');
  return { file: out.path, seconds: r.seconds, detail: r.receipt?.detail || {}, worker: worker.name, job: id, contact: r.contact || null };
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
 * The start still for a product beat: a backdrop — the shot's own scene (`backdrop`, a PNG: its flat frame without
 * the flat product drawing), softened and dimmed, else a gradient in the setting's colours — a soft floor shadow, and
 * the brand kit's REAL product picture (background removed when plain, flat/product.js) standing in the middle, sized
 * to the frame (R7, Halo gap 1: it was a small flat drawing): up to 42 % of a landscape frame wide (60 % high), up to
 * 72 % of a portrait frame wide (46 % high). With `cropSafe` (a 16:9 clip that 9:16 will be cropped from) it stays
 * inside that crop: at most 28 % wide, as before. PNG Buffer.
 */
export async function productStill(productPath, { width = GEN_SIZE.width, height = GEN_SIZE.height, setting = 'room', backdrop = null, cropSafe = true, plain = false } = {}) {
  const p = await loadProduct(productPath), S = SETTINGS[setting] || SETTINGS.room;
  const cv = createCanvas(width, height), g = cv.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, height); sky.addColorStop(0, S.sky[0]); sky.addColorStop(1, S.sky[1]);
  g.fillStyle = sky; g.fillRect(0, 0, width, height);
  if (backdrop) {
    try {
      const img = await loadImage(backdrop), k = Math.max(width / img.width, height / img.height);
      g.save(); if (!plain) g.filter = `blur(${Math.max(2, Math.round(Math.min(width, height) / 160))}px)`;
      g.drawImage(img, (width - img.width * k) / 2, (height - img.height * k) / 2, img.width * k, img.height * k); g.restore();
      if (!plain) { g.fillStyle = 'rgba(0,0,0,0.18)'; g.fillRect(0, 0, width, height); }
    } catch { /* the gradient stays */ }
  }
  const portrait = height > width, [mw, mh] = portrait ? [0.72, 0.46] : cropSafe ? [0.28, 0.62] : [0.42, 0.6];
  const r = Math.min(width * mw / p.width, height * mh / p.height), pw = p.width * r, ph = p.height * r, cx = width / 2, base = height * (portrait ? 0.74 : 0.8);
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
 * The orientations a commercial's shapes need: 'landscape' for 16:9 and 1:1 (cropped from 16:9 as before), 'portrait'
 * for 9:16 — a separate native 9:16 generation (R7, Halo gap 1: the 9:16 crop kept 32 % of a 960×544 frame and was
 * upscaled 3.5×). `nativeVertical: false` crops 9:16 from the landscape clip as before. Pure.
 */
export function orientationsFor(shapes = ['16:9', '9:16', '1:1'], { nativeVertical = true } = {}) {
  const list = Array.isArray(shapes) && shapes.length ? shapes : ['16:9', '9:16', '1:1'];
  const out = [];
  if (list.some(s => s !== '9:16') || !nativeVertical) out.push('landscape');
  if (list.includes('9:16') && nativeVertical) out.push('portrait');
  return out;
}

/** Which clip each shape draws: 9:16 its native portrait clip when there is one, else the landscape crop; the others the landscape clip. Pure. */
export function clipsByShape(variants, shapes = ['16:9', '9:16', '1:1']) {
  const out = {};
  for (const s of shapes) {
    out[s] = {};
    for (const [k, v] of Object.entries(variants)) { const c = s === '9:16' ? v.portrait || v.landscape : v.landscape || v.portrait; if (c) out[s][k] = c; }
  }
  return out;
}

/**
 * Generate the chosen beats. Each generation (one per beat and orientation) takes the card lease, generates, and gives
 * the lease back in a finally; a beat that cannot be generated falls back with the reason (a 9:16 whose native clip
 * failed falls back to the landscape crop, and says so). Never throws (except 'cancelled').
 *
 * The look (R9 audit, Halo gap 1 — photo-look.js): `opts.look`
 *   'flat' (the default) — the start frame is the shot's flat frame (or the product over it) and every clip made is
 *          stylised (stylizeClip) to read as the same drawn world; a clip that cannot be stylised is not used.
 *   'photo' — every beat but the end card; the start frame is the product photo on a studio backdrop (no flat scene);
 *          the clip's first frame must match the start still (SSIM ≥ START_SSIM_MIN) or it is generated once more,
 *          then the beat becomes its photo still with a slow push (status 'still'). If a beat has no footage at all,
 *          the commercial drops to the flat look (`look` in the result) and the clips are stylised.
 * Every look: the prompt is built from the line's nouns and must carry them (promptRelevance); a prompt that misses
 * them is rebuilt once with the nouns named, then the beat falls back without spending the card.
 * @param opts   { beats (shot numbers, or 'all' / 'product'), max, seed, steps, waitMs, productNoun, hd, nativeVertical, look, maxJobs }
 * @param shapes the commercial's shapes (which orientations to generate)
 * @param deps   { lease: { acquire({purpose}) }, generate(args), prompt?(shot, k, built) } — defaults: cardLease() and wanGenerate
 * @returns {{ clips, byShape, variants, report: [{ shot, status: 'generated'|'partial'|'still'|'fallback', why, prompt, relevance, variants, ... }], prompts, look }}
 */
export async function prepareGeneratedShots({ shots, brand = null, briefText = '', opts = {}, shapes = ['16:9', '9:16', '1:1'], workDir, onProgress = null, isCancelled = () => false, deps = {} }) {
  const lease = deps.lease || cardLease({ waitMs: Number(opts.waitMs) || 0 });
  const generate = deps.generate || wanGenerate;
  let look = opts.look === 'photo' ? 'photo' : 'flat';
  const beatsAsked = look === 'photo' ? 'all' : opts.beats;
  const wide = beatsAsked === 'all' || beatsAsked === 'product';
  const beats = chooseBeats(shots, { beats: beatsAsked, max: Number.isInteger(opts.max) ? opts.max : wide ? GEN_MAX_ALL : GEN_MAX_BEATS });
  const productNoun = opts.productNoun || productWord(briefText, brand?.name) || null;
  const orients = orientationsFor(shapes, { nativeVertical: opts.nativeVertical !== false });
  const hd = opts.hd != null ? !!opts.hd : process.env.CHANDRA_GEN_HD === '1';
  // the most card jobs this call may start (regenerations included); unset: no cap beyond the beats
  let jobsLeft = Number.isInteger(opts.maxJobs) && opts.maxJobs >= 0 ? opts.maxJobs : Infinity;
  const clips = {}, variants = {}, report = [], prompts = {};
  const dir = join(workDir, 'generated'); mkdirSync(dir, { recursive: true });
  const jobs = beats.length * orients.length;
  let done = 0;
  for (const k of beats) {
    if (isCancelled()) throw new Error('cancelled');
    const shot = shots[k], t0 = Date.now(), row = { shot: k + 1, status: 'fallback', why: null, variants: {} };
    // the brand kit's real product picture in the start frame of every beat that shows the product (or every beat when
    // all beats are generated and the kit has one); otherwise the shot's own flat frame (flat look) or the studio backdrop (photo look)
    const productBeat = !!(shot.product || shot.productProp || (productNoun && keyNouns(shot.say, { productNoun }).includes(productNoun)) || wide);
    const fromProduct = !!(brand?.product && existsSync(brand.product) && productBeat);
    // the prompt from the line's nouns; it must carry them (once rebuilt with the nouns named), or the card is not spent
    const built = shotPrompt(shot, { brandName: brand?.name || null, productNoun, fromProduct, briefText, look });
    let { prompt, negative } = deps.prompt ? { ...built, prompt: deps.prompt(shot, k, built) } : built;
    let rel = promptRelevance(prompt, built.nouns, { line: shot.say });
    if (!rel.ok) {
      prompt = clip(`${prompt.replace(/\s*$/, '')} The shot must show: ${rel.misses.join(', ')}.`, 1200);
      if (deps.prompt) prompt = deps.prompt(shot, k, { ...built, prompt, forced: rel.misses });
      const again = promptRelevance(prompt, built.nouns, { line: shot.say });
      rel = { ...again, rebuilt: true };
    }
    Object.assign(row, { prompt, relevance: { ok: rel.ok, nouns: rel.nouns, misses: rel.misses, ...(rel.rebuilt ? { rebuilt: true } : {}) },
      start: look === 'photo' ? (fromProduct ? 'the brand kit\'s product photo on a studio backdrop' : 'a studio backdrop') : fromProduct ? 'the brand kit\'s product picture, composited over the shot\'s scene' : 'the shot\'s flat frame' });
    const whys = [];
    for (const o of orients) {
      if (isCancelled()) throw new Error('cancelled');
      const size = genSizeFor(o, { hd }), v = { status: 'fallback', size: `${size.width}x${size.height}` };
      row.variants[o] = v;
      let startPng; const startFile = join(dir, `shot${k + 1}-${o}-start.png`);
      try {
        startPng = look === 'photo' ? await photoStill(fromProduct ? brand.product : null, { ...size, setting: shot.setting, cropSafe: o === 'landscape' && !orients.includes('portrait') && (shapes || []).includes('9:16') })
          : fromProduct ? await productStill(brand.product, { ...size, setting: shot.setting, backdrop: await sceneStill(withoutProductProp(shot, productNoun), size).catch(() => null), cropSafe: o === 'landscape' && !orients.includes('portrait') && (shapes || []).includes('9:16') })
            : await sceneStill(shot, size);
        writeFileSync(startFile, startPng);
      } catch (e) { v.why = `the start still could not be made: ${clip(e.message, 160)}`; whys.push(`${o}: ${v.why}`); done++; continue; }
      const attempt = async (n) => {
        if (!rel.ok) return { why: `the prompt does not ask for the line's nouns (${rel.misses.join(', ')}), so the card was not spent` };
        if (jobsLeft <= 0) return { why: 'the card-job budget for this commercial is spent (maxJobs)' };
        onProgress?.(`generating shot ${k + 1} (${o}${n ? ', again' : ''}): waiting for the card`, done / jobs);
        let got;
        try { got = await lease.acquire({ purpose: `commercial shot ${k + 1} ${o}: ${clip(shot.say, 80)}` }); }
        catch (e) { got = { ok: false, reason: 'unavailable', detail: clip(e.message, 200) }; }
        if (!got?.ok) return { why: `card ${got?.reason || 'unavailable'}: ${got?.detail || 'no detail'}`, noCard: true };
        jobsLeft--;
        const g0 = Date.now();
        try {
          onProgress?.(`generating shot ${k + 1} (${o}) on ${got.worker?.name || 'the card'}`, (done + 0.1) / jobs);
          const seed = Number.isInteger(opts.seed) ? opts.seed + n : null;
          const r = await generate({ worker: got.worker, prompt, negative, startPng, seconds: GEN_SECONDS, ...size, seed, steps: opts.steps || null, outDir: join(dir, `shot${k + 1}-${o}${n ? `-${n}` : ''}`), purpose: `commercial shot ${k + 1} (${o})`,
            // a 704×1280 clip ran past 30 min on fraymus-home's 12 GB card (R7 real run: 11.8 GB in use, no result at 30 min)
            timeoutMs: size.width * size.height > GEN_SIZE.width * GEN_SIZE.height ? 75 * 60_000 : 30 * 60_000 });
          const info = await probeClip(r.file);
          if (info.seconds < 1) throw new Error(`the clip is ${info.seconds.toFixed(2)} s long`);
          const motion = await clipMotion(r.file, info);
          if (motion < GEN_MIN_MOTION) throw new Error(`the clip does not move (first and last frames differ by ${motion}, under ${GEN_MIN_MOTION})`);
          // the start frame is the still we sent: its first frame must match it (photo look: a hard gate, regenerated once)
          let ssim = null; try { ssim = await startFrameSsim(r.file, startFile, { width: info.width, height: info.height }); } catch (e) { v.ssimError = clip(e.message, 120); }
          let sharpness = null; try { sharpness = await clipSharpness(r.file, info); } catch (e) { v.sharpnessError = clip(e.message, 120); }
          const made = { file: r.file, info, motion, ssim, sharpness, r, wallSeconds: +((Date.now() - g0) / 1000).toFixed(1) };
          if (look === 'photo' && !(ssim >= START_SSIM_MIN)) return { why: `the clip's first frame does not match the start still (SSIM ${ssim ?? 'not measured'}, at least ${START_SSIM_MIN} needed)`, rejected: made };
          return { made };
        } catch (e) {
          if (e.message === 'cancelled') throw e;
          return { why: `generation failed: ${clip(e.message, 240)}` };
        } finally {
          try { await got.release(); } catch (e) { console.error('[generated-shot] lease release:', e.message); }
        }
      };
      let res = await attempt(0);
      // photo look: a clip whose first frame drifted from the start still is generated once more
      if (!res.made && res.rejected) { v.firstTry = { why: res.why, ssim: res.rejected.ssim }; res = await attempt(1); v.regenerated = true; }
      if (res.made) {
        const { file, info, motion, ssim, sharpness, r, wallSeconds } = res.made;
        variants[k] = { ...(variants[k] || {}), [o]: { file, prompt, info, motion, orientation: o, start: startFile } };
        Object.assign(v, { status: 'generated', why: null, worker: r.worker || null, clip: { seconds: +info.seconds.toFixed(3), width: info.width, height: info.height, fps: +info.fps.toFixed(3) }, motion, sharpness, startSsim: ssim,
          engine: r.detail?.engine || null, generateSeconds: r.detail?.generateSeconds ?? null, workerSeconds: r.seconds ?? null, wallSeconds, seed: r.detail?.seed ?? null, steps: r.detail?.steps ?? null, vram: r.detail?.vram ?? r.detail?.peakVramGb ?? null, ...(r.contact?.missedPolls ? { contact: r.contact } : {}) });
      } else {
        v.why = res.why; whys.push(`${o}: ${v.why}`);
        // photo look: the beat is its photo start still with a slow push — a photograph, never a cartoon
        if (look === 'photo') {
          try {
            const f = await stillClip(startFile, join(dir, `shot${k + 1}-${o}-still.mp4`), { seconds: GEN_SECONDS, ...size });
            const info = await probeClip(f);
            variants[k] = { ...(variants[k] || {}), [o]: { file: f, prompt: null, info, motion: null, orientation: o, start: startFile, still: true } };
            Object.assign(v, { status: 'still', clip: { seconds: +info.seconds.toFixed(3), width: info.width, height: info.height, fps: +info.fps.toFixed(3) } });
          } catch (e) { v.stillError = clip(e.message, 160); }
        }
      }
      done++;
    }
    const made = orients.filter(o => row.variants[o]?.status === 'generated'), stills = orients.filter(o => row.variants[o]?.status === 'still');
    const main = row.variants[made[0]] || null;
    if (made.length) {
      prompts[k] = prompt;
      // the top-level fields name the first clip made (as before R7); `variants` has each orientation's
      Object.assign(row, { status: made.length === orients.length ? 'generated' : 'partial', worker: main.worker, clip: main.clip, motion: main.motion, sharpness: main.sharpness, startSsim: main.startSsim, engine: main.engine, generateSeconds: main.generateSeconds, workerSeconds: main.workerSeconds, seed: main.seed, steps: main.steps });
      if (made.length < orients.length) row.why = `${whys.join('; ')}${orients.includes('portrait') && !made.includes('portrait') && !stills.includes('portrait') ? ' — 9:16 is cropped from the landscape clip instead' : stills.length ? ' — the photo still stands in' : ''}`;
    } else if (stills.length) { row.status = 'still'; row.why = `${whys.join('; ')} — the photo start still with a slow push stands in (no cartoon in a photo film)`; }
    else row.why = whys.join('; ') || 'nothing was generated';
    if (variants[k]) clips[k] = variants[k].landscape || variants[k].portrait;
    row.wallSeconds = +((Date.now() - t0) / 1000).toFixed(1);
    report.push(row);
  }
  // photo look: every beat must have footage (generated or its photo still); one that has none would be a cartoon in
  // a photo film, so the commercial drops to the flat look and its generated clips are stylised below
  let lookNote = null;
  if (look === 'photo') {
    const bare = report.filter(r => !clips[r.shot - 1]);
    if (bare.length) {
      look = 'flat'; lookNote = `the photo look was dropped: shot${bare.length > 1 ? 's' : ''} ${bare.map(r => r.shot).join(', ')} had no footage (${bare.map(r => r.why).join('; ')}), so the film is flat and its generated clips are stylised to match`;
      for (const [kk, vv] of Object.entries(variants)) for (const [o, c] of Object.entries(vv)) if (c.still) { delete vv[o]; const row = report.find(r => r.shot === Number(kk) + 1); if (row?.variants?.[o]) { row.variants[o].status = 'fallback'; } }
      for (const kk of Object.keys(variants)) if (!Object.keys(variants[kk]).length) { delete variants[kk]; delete clips[kk]; }
      for (const row of report) if (row.status === 'still') row.status = 'fallback';
    }
  }
  // flat look: every clip is stylised to the drawn world, or not used
  if (look === 'flat') {
    for (const [kk, vv] of Object.entries(variants)) {
      for (const [o, c] of Object.entries(vv)) {
        const row = report.find(r => r.shot === Number(kk) + 1), v = row?.variants?.[o];
        try {
          const s = await stylizeClip(c.file, c.file.replace(/\.mp4$/i, '') + '-flat.mp4');
          vv[o] = { ...c, file: s.file, stylized: { levels: s.levels, method: s.method, source: c.file } };
          if (v) v.stylized = { levels: s.levels, method: s.method };
        } catch (e) {
          delete vv[o];
          if (v) { v.status = 'fallback'; v.why = `the clip could not be stylised to the flat look, so the flat shot is drawn: ${clip(e.message, 160)}`; }
        }
      }
      const row = report.find(r => r.shot === Number(kk) + 1);
      if (!Object.keys(vv).length) { delete variants[kk]; delete clips[kk]; delete prompts[kk]; if (row) { row.status = 'fallback'; row.why = [row.why, ...Object.values(row.variants).map(x => x.why).filter(Boolean)].filter(Boolean).join('; '); } }
      else clips[kk] = vv.landscape || vv.portrait;
    }
  }
  // `opts.keepDir`: a copy of the start stills and clips for the record (the work folder is removed with the commercial's)
  if (opts.keepDir) { try { cpSync(dir, opts.keepDir, { recursive: true }); } catch (e) { console.error('[generated-shot] keepDir:', e.message); } }
  return { clips, byShape: clipsByShape(variants, shapes), variants, report, prompts, productNoun, orientations: orients, hd, look, ...(lookNote ? { lookNote } : {}) };
}

/**
 * The photo look's start still: the brand kit's product photo (background removed when plain) standing in the middle
 * of a plain studio backdrop (photo-look.js studioBackdrop) — no flat scene, nothing drawn. Without a product picture,
 * the studio backdrop alone. PNG Buffer.
 */
export async function photoStill(productPath, { width = GEN_SIZE.width, height = GEN_SIZE.height, setting = 'room', cropSafe = true } = {}) {
  const back = studioBackdrop(width, height, { setting });
  if (!productPath) return back.toBuffer('image/png');
  return productStill(productPath, { width, height, setting, backdrop: back.toBuffer('image/png'), cropSafe, plain: true });
}

/** The shot without its flat product prop (the backdrop of a start frame the real product picture is composited on). Pure. */
export function withoutProductProp(shot, productNoun = null) {
  return { ...shot, product: false, productProp: null, props: (shot.props || []).filter(p => p !== shot.productProp && p !== productNoun) };
}

/** The package check for generated shots: ok when every asked beat was generated in every orientation; sharpness reported. Soft. */
export function generatedCheck(report) {
  const fell = report.filter(r => r.status !== 'generated');
  if (!report.length) return { name: 'generated shots', ok: false, hard: false, detail: 'no beat could be generated (only the end card, or no shots)' };
  const made = r => Object.entries(r.variants || {}).filter(([, v]) => v.status === 'generated').map(([o, v]) => `${o} ${v.clip?.width}x${v.clip?.height}${v.sharpness != null ? ` sharpness ${v.sharpness}` : ''}`).join(', ');
  return { name: 'generated shots', ok: fell.length === 0, hard: false,
    detail: [report.filter(r => r.status === 'generated' || r.status === 'partial').map(r => `shot ${r.shot} generated (${r.engine || 'wan'}, ${r.clip?.seconds} s, motion ${r.motion}${r.startSsim != null ? `, start-frame SSIM ${r.startSsim}` : ''}${made(r) ? `; ${made(r)}` : ''})`).join('; '),
      fell.map(r => `shot ${r.shot}: ${r.status === 'partial' ? 'partly generated' : r.status === 'still' ? 'the photo still was used' : 'the flat shot was drawn instead'} — ${r.why}`).join('; ')].filter(Boolean).join('; ') };
}
