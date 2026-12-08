/**
 * Upscale to 1080p — a shelf picture, or every frame of a shelf clip, to 1920×1080 or 1080×1920.
 *
 * Engine: Real-ESRGAN x4plus (already installed: F:/Chandra-Studio/ComfyUI/models/upscale_models/
 * RealESRGAN_x4plus.pth, sha256 4fa0d389…82f1, see F:/Chandra-Studio/INSTALLED.md) run by the local
 * ComfyUI under the GPU lease, then a lanczos resize to the exact target (cover: centre-cropped when
 * the shape differs). When the card is busy, ComfyUI is missing or a call fails, the job falls back
 * to sharp's lanczos on the CPU and says why (`fallbackReason`). `engine: 'esrgan'` refuses instead
 * of falling back; `engine: 'lanczos'` never asks for the card.
 *
 * Measured check on every result: output size is the target; for a clip, frames out = frames in;
 * and sharpness (variance of the Laplacian on grey, at the target size) is compared with the same
 * source resized by lanczos. An ESRGAN result that is not at least SHARPNESS_MIN_RATIO sharper than
 * that baseline is not kept: the lanczos result is used and the reason recorded. For a clip the
 * first frame is tried before any other frame goes to the card, so a clip that ESRGAN does not
 * sharpen does not spend minutes of card time. A sharper Laplacian means more fine contrast, which
 * can also be invented texture: the check proves "not blurrier than lanczos", not "faithful".
 *
 * Nothing here downloads anything or calls a remote service: the only network traffic is ComfyUI
 * on 127.0.0.1. The ESRGAN session is injectable (`createUpscaler({ esrgan })`) so tests need no GPU.
 */
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, unlinkSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { DATA_DIR } from '../config.js';
import { noteMedia } from './media-meta.js';
import { shelfFile, saveUpload, run, probe } from './looks/convert.js';

export const TARGETS = Object.freeze({ '1920x1080': { w: 1920, h: 1080 }, '1080x1920': { w: 1080, h: 1920 } });
const ALIASES = { '16:9': '1920x1080', '1080p': '1920x1080', landscape: '1920x1080', '9:16': '1080x1920', vertical: '1080x1920', portrait: '1080x1920' };
export const SHARPNESS_MIN_RATIO = 1.02;
export const MAX_FRAMES = Math.max(1, parseInt(process.env.UPSCALE_MAX_FRAMES, 10) || 720);   // 30 s at 24 fps
const ESRGAN_MODEL = process.env.UPSCALE_ESRGAN_MODEL || 'RealESRGAN_x4plus.pth';
const STUDIO_DIR = process.env.CHANDRA_STUDIO_DIR || 'F:/Chandra-Studio';
const COMFY_URL = process.env.COMFYUI_URL || 'http://127.0.0.1:8188';
const FRAME_TIMEOUT_MS = 180_000;
const LEASE_OWNER = 'upscale';
const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i, VIDEO_EXT = /\.(mp4|webm|mov|mkv)$/i;
const clip = (s, n) => String(s ?? '').slice(0, n);
const stamp = ext => `${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;

/** The 1080p target for a source of w×h: by its shape unless `target` names one. */
export function targetFor(w, h, target = null) {
  if (target != null && target !== '' && target !== 'auto') {
    const key = TARGETS[target] ? target : ALIASES[String(target).toLowerCase()];
    if (!key) throw Object.assign(new Error('target must be 1920x1080 or 1080x1920 (or 16:9 / 9:16)'), { status: 400 });
    return { ...TARGETS[key], name: key };
  }
  const name = h > w ? '1080x1920' : '1920x1080';
  return { ...TARGETS[name], name };
}

/** Variance of the 4-neighbour Laplacian over a grey image (one byte per pixel). Higher = more fine contrast. */
export function laplacianVariance(grey, w, h) {
  let n = 0, sum = 0, sq = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const l = grey[i - 1] + grey[i + 1] + grey[i - w] + grey[i + w] - 4 * grey[i];
    n++; sum += l; sq += l * l;
  }
  if (!n) return 0;
  const mean = sum / n;
  return sq / n - mean * mean;
}

async function sharpnessOf(buf) {
  const { data, info } = await sharp(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
  return laplacianVariance(data, info.width, info.height);
}
const toTarget = (buf, t) => sharp(buf).resize(t.w, t.h, { fit: 'cover', position: 'centre', kernel: 'lanczos3' }).png().toBuffer();
const lanczos = (buf, t) => toTarget(buf, t);

/** Frames in a video file, counted by decoding (not the container's claim). */
export async function frameCount(path) {
  const out = (await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', path])).toString().trim();
  const n = parseInt(out, 10);
  if (!Number.isFinite(n)) throw new Error(`could not count the frames of ${basename(path)}`);
  return n;
}
async function frameRateOf(path) {
  const r = (await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate', '-of', 'csv=p=0', path])).toString().trim();
  if (!/^\d+(\/\d+)?$/.test(r)) throw new Error(`unreadable frame rate "${clip(r, 40)}"`);
  return r;
}

// ── the default ESRGAN session: ComfyUI on this PC, under the GPU lease ────────────────────────────────

function comfyFile(kind, name, subfolder = '') {
  const p = join(STUDIO_DIR, 'ComfyUI', kind, subfolder || '', name);
  try { if (existsSync(p)) unlinkSync(p); } catch (e) { console.error(`[upscale] could not remove ComfyUI ${kind} file ${name}: ${e.message}`); }
}

async function comfyUpscaleOne(buf, heartbeat) {
  const inName = `chandra-upscale-${randomUUID().slice(0, 10)}.png`;
  const form = new FormData();
  form.append('image', new Blob([buf], { type: 'image/png' }), inName);
  form.append('overwrite', 'true');
  const up = await fetch(`${COMFY_URL}/upload/image`, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });
  const upBody = await up.json().catch(() => ({}));
  if (!up.ok || !upBody.name) throw new Error(`ComfyUI refused the upload: HTTP ${up.status}`);
  const wf = {
    '1': { class_type: 'LoadImage', inputs: { image: upBody.name } },
    '2': { class_type: 'UpscaleModelLoader', inputs: { model_name: ESRGAN_MODEL } },
    '3': { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['2', 0], image: ['1', 0] } },
    '4': { class_type: 'SaveImage', inputs: { filename_prefix: 'chandra-upscale', images: ['3', 0] } },
  };
  try {
    const res = await fetch(`${COMFY_URL}/prompt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: wf }), signal: AbortSignal.timeout(60_000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.prompt_id) throw new Error(`ComfyUI refused the upscale workflow: ${clip(JSON.stringify(body.error || body.node_errors || body), 300)}`);
    const deadline = Date.now() + FRAME_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 400));
      heartbeat();
      const h = await fetch(`${COMFY_URL}/history/${body.prompt_id}`, { signal: AbortSignal.timeout(10_000) }).then(r => r.json()).catch(e => { console.error('[upscale] history:', e.message); return {}; });
      const entry = h[body.prompt_id];
      if (!entry) continue;
      if (entry.status?.status_str === 'error') throw new Error(`ComfyUI upscale failed: ${clip(JSON.stringify(entry.status.messages?.slice(-1)), 300)}`);
      const img = Object.values(entry.outputs || {}).flatMap(o => o.images || [])[0];
      if (!img) continue;
      const v = await fetch(`${COMFY_URL}/view?filename=${encodeURIComponent(img.filename)}&subfolder=${encodeURIComponent(img.subfolder || '')}&type=output`, { signal: AbortSignal.timeout(30_000) });
      if (!v.ok) throw new Error(`ComfyUI view: HTTP ${v.status}`);
      const out = Buffer.from(await v.arrayBuffer());
      comfyFile('output', img.filename, img.subfolder);
      return out;
    }
    throw new Error(`no upscaled frame after ${FRAME_TIMEOUT_MS / 1000} s`);
  } finally { comfyFile('input', upBody.name, upBody.subfolder); }
}

export const comfyEsrgan = {
  /** Run fn(upscaleOne) holding the card. Throws (code gpu_unavailable / esrgan_unavailable) when it cannot. */
  async session(purpose, fn) {
    const { studioInstalled, ensureComfy } = await import('./studio.js');
    const inst = studioInstalled();
    if (!inst.comfyui || !inst.python) throw Object.assign(new Error(`ComfyUI is not installed under ${inst.studioDir}`), { code: 'esrgan_unavailable' });
    if (!existsSync(join(inst.studioDir, 'ComfyUI', 'models', 'upscale_models', ESRGAN_MODEL))) throw Object.assign(new Error(`${ESRGAN_MODEL} is not in ComfyUI's upscale_models`), { code: 'esrgan_unavailable' });
    const { withGpuLease, heartbeatGpuLease } = await import('./gpu-lease.js');
    const ttl = 20 * 60_000;
    return withGpuLease(LEASE_OWNER, { purpose: clip(purpose, 120), ttlMs: ttl }, async () => {
      await ensureComfy();
      try { return await fn(buf => comfyUpscaleOne(buf, () => heartbeatGpuLease(LEASE_OWNER, ttl))); }
      finally {
        try { await fetch(`${COMFY_URL}/free`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }), signal: AbortSignal.timeout(15_000) }); }
        catch (e) { console.error('[upscale] ComfyUI free:', e.message); }
      }
    });
  },
};

// ── the upscaler ─────────────────────────────────────────────────────────────────────────────────

function resolveInput({ file, dataBase64, ext } = {}) {
  if (file) return shelfFile(file);
  if (dataBase64) return saveUpload(String(dataBase64), String(ext || '').replace(/^\./, ''));
  throw Object.assign(new Error('give a shelf file name (file) or an upload (dataBase64 + ext)'), { status: 400 });
}
const ENGINES = ['auto', 'esrgan', 'lanczos'];
function checkEngine(engine) {
  const e = engine || 'auto';
  if (!ENGINES.includes(e)) throw Object.assign(new Error(`engine must be one of ${ENGINES.join(', ')}`), { status: 400 });
  return e;
}
const refuse = e => Object.assign(new Error(`Real-ESRGAN is not available: ${e.message}`), { status: 409, code: e.code || 'esrgan_unavailable' });

export function createUpscaler({ esrgan = comfyEsrgan, dataDir = DATA_DIR } = {}) {
  const MEDIA = join(dataDir, 'media'), VIDEO = join(dataDir, 'video'), CREATIONS = join(dataDir, 'creations');

  async function sharpnessCheck(source, result, t) {
    const base = await sharpnessOf(await lanczos(source, t));
    const out = await sharpnessOf(result);
    const ratio = base > 0 ? +(out / base).toFixed(3) : null;
    return { output: +out.toFixed(1), lanczos: +base.toFixed(1), ratio };
  }

  /** One picture → 1080p. Returns { file, path, engine, width, height, target, fallbackReason, check, ms }. */
  async function upscalePicture({ file, dataBase64, ext, target = null, engine = 'auto', source = 'looks' } = {}) {
    const mode = checkEngine(engine);
    const path = resolveInput({ file, dataBase64, ext });
    if (!IMAGE_EXT.test(path)) throw Object.assign(new Error('that file is not a picture (png, jpg, webp, gif); give a clip to upscaleClip'), { status: 400 });
    const t0 = Date.now();
    const src = await sharp(readFileSync(path)).png().toBuffer();
    const meta = await sharp(src).metadata();
    const t = targetFor(meta.width, meta.height, target);
    let out = null, used = 'lanczos', fallbackReason = null, sharpness = null;
    if (mode !== 'lanczos') {
      try {
        const up = await esrgan.session(`upscale ${basename(path)}`, async one => one(src));
        const candidate = await toTarget(up, t);
        sharpness = await sharpnessCheck(src, candidate, t);
        if (sharpness.ratio != null && sharpness.ratio >= SHARPNESS_MIN_RATIO) { out = candidate; used = 'esrgan'; }
        else fallbackReason = `Real-ESRGAN's result was not sharper than lanczos (${sharpness.ratio}× the baseline, ${SHARPNESS_MIN_RATIO}× needed)`;
      } catch (e) {
        if (mode === 'esrgan') throw refuse(e);
        fallbackReason = clip(e.message, 300);
        console.error('[upscale] falling back to lanczos:', fallbackReason);
      }
    }
    if (!out) out = await lanczos(src, t);
    const m = await sharp(out).metadata();
    const name = stamp('png');
    mkdirSync(MEDIA, { recursive: true });
    writeFileSync(join(MEDIA, name), out);
    const aboveLanczos = used === 'esrgan' ? true : (fallbackReason && sharpness ? false : null);
    const check = { sizeOk: m.width === t.w && m.height === t.h, sharpness: { ...(sharpness || {}), aboveLanczos, minRatio: SHARPNESS_MIN_RATIO } };
    check.ok = check.sizeOk && aboveLanczos !== false;
    noteMedia(name, 'upscale', [`upscale of ${basename(path)} to ${t.name}`, { engine: used, from: basename(path), target: t.name, fallbackReason }], { source });
    return { file: name, path: join(MEDIA, name), engine: used, width: m.width, height: m.height, target: t.name, from: { file: basename(path), width: meta.width, height: meta.height }, fallbackReason, check, ms: Date.now() - t0 };
  }

  /** Every frame of a clip → 1080p, re-encoded at the same frame rate with its sound. */
  async function upscaleClip({ file, dataBase64, ext, target = null, engine = 'auto', source = 'looks', onProgress = null, jobId = null } = {}) {
    const mode = checkEngine(engine);
    const path = resolveInput({ file, dataBase64, ext });
    if (!VIDEO_EXT.test(path)) throw Object.assign(new Error('that file is not a clip (mp4, webm, mov, mkv); give a picture to upscalePicture'), { status: 400 });
    const t0 = Date.now();
    const info = await probe(path);
    const t = targetFor(info.w, info.h, target);
    const framesIn = await frameCount(path);
    if (framesIn > MAX_FRAMES) throw Object.assign(new Error(`that clip has ${framesIn} frames; at most ${MAX_FRAMES} are upscaled in one job (UPSCALE_MAX_FRAMES)`), { status: 422 });
    const rate = await frameRateOf(path);
    const id = jobId || `upscale-${randomUUID().slice(0, 10)}`;
    const dir = join(CREATIONS, id), inDir = join(dir, 'frames-in'), outDir = join(dir, 'frames-out');
    mkdirSync(inDir, { recursive: true }); mkdirSync(outDir, { recursive: true });
    try {
      await run('ffmpeg', ['-v', 'error', '-y', '-i', path, '-map', '0:v:0', '-fps_mode', 'passthrough', join(inDir, '%06d.png')]);
      const frames = readdirSync(inDir).filter(f => f.endsWith('.png')).sort();
      if (frames.length !== framesIn) throw new Error(`decoded ${frames.length} frames where ffprobe counted ${framesIn}`);
      const readFrame = f => readFileSync(join(inDir, f));
      let used = 'lanczos', fallbackReason = null, sharpness = null;
      const lanczosAll = async (from = 0) => { for (let i = from; i < frames.length; i++) { writeFileSync(join(outDir, frames[i]), await lanczos(readFrame(frames[i]), t)); onProgress?.(i + 1, frames.length); } };
      if (mode !== 'lanczos') {
        try {
          await esrgan.session(`upscale ${frames.length} frames of ${basename(path)}`, async one => {
            const first = readFrame(frames[0]);
            const firstUp = await toTarget(await one(first), t);
            sharpness = await sharpnessCheck(first, firstUp, t);
            if (sharpness.ratio == null || sharpness.ratio < SHARPNESS_MIN_RATIO) { fallbackReason = `Real-ESRGAN's first frame was not sharper than lanczos (${sharpness.ratio}× the baseline, ${SHARPNESS_MIN_RATIO}× needed)`; return; }
            writeFileSync(join(outDir, frames[0]), firstUp); onProgress?.(1, frames.length);
            for (let i = 1; i < frames.length; i++) { writeFileSync(join(outDir, frames[i]), await toTarget(await one(readFrame(frames[i])), t)); onProgress?.(i + 1, frames.length); }
            used = 'esrgan';
          });
        } catch (e) {
          if (mode === 'esrgan') throw refuse(e);
          fallbackReason = clip(e.message, 300);
          console.error('[upscale] clip falling back to lanczos:', fallbackReason);
        }
      }
      if (used !== 'esrgan') { for (const f of readdirSync(outDir)) rmSync(join(outDir, f), { force: true }); await lanczosAll(0); }
      // the middle frame, measured again against lanczos (the first one decided the engine)
      const mid = frames[Math.floor(frames.length / 2)];
      const midCheck = await sharpnessCheck(readFrame(mid), readFileSync(join(outDir, mid)), t);
      const name = stamp('mp4');
      mkdirSync(VIDEO, { recursive: true });
      const out = join(VIDEO, name);
      const args = ['-v', 'error', '-y', '-framerate', rate, '-i', join(outDir, '%06d.png'), '-i', path, '-map', '0:v:0', '-map', '1:a?', '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-r', rate, '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out];
      await run('ffmpeg', args);
      const framesOut = await frameCount(out);
      const o = await probe(out);
      const aboveLanczos = used === 'esrgan' ? midCheck.ratio != null && midCheck.ratio >= SHARPNESS_MIN_RATIO : (fallbackReason && sharpness ? false : null);
      const check = { sizeOk: o.w === t.w && o.h === t.h, framesIn, framesOut, framesKept: framesIn === framesOut, frameRate: rate, audioKept: info.audio ? o.audio : null, sharpness: { firstFrame: sharpness, middleFrame: midCheck, aboveLanczos, minRatio: SHARPNESS_MIN_RATIO } };
      check.ok = check.sizeOk && check.framesKept && aboveLanczos !== false && check.audioKept !== false;
      noteMedia(name, 'upscale', [`upscale of ${basename(path)} to ${t.name}`, { engine: used, from: basename(path), target: t.name, frames: framesOut, fallbackReason }], { source });
      return { jobId: id, file: name, path: out, engine: used, width: o.w, height: o.h, target: t.name, from: { file: basename(path), width: info.w, height: info.h, frames: framesIn }, fallbackReason, check, ms: Date.now() - t0 };
    } finally {
      for (const d of [inDir, outDir]) { try { rmSync(d, { recursive: true, force: true }); } catch (e) { console.error(`[upscale] could not remove ${d}: ${e.message}`); } }
    }
  }

  // jobs: one at a time, in memory (a restart loses the record, never a finished file)
  const jobs = new Map();
  let chain = Promise.resolve();
  function startUpscale(opts = {}) {
    const isClip = opts.file ? VIDEO_EXT.test(String(opts.file)) : VIDEO_EXT.test(`.${opts.ext || ''}`);
    resolveInput(opts);   // refuse bad names before queueing
    checkEngine(opts.engine);
    const id = `upscale-${randomUUID().slice(0, 10)}`;
    const job = { id, kind: isClip ? 'clip' : 'picture', status: 'queued', progress: null, result: null, error: null, createdAt: Date.now() };
    jobs.set(id, job);
    while (jobs.size > 50) jobs.delete(jobs.keys().next().value);
    job.done = chain = chain.then(async () => {
      job.status = 'running';
      try {
        job.result = isClip ? await upscaleClip({ ...opts, jobId: id, onProgress: (i, n) => { job.progress = { frame: i, of: n }; } }) : await upscalePicture(opts);
        job.status = 'completed';
      } catch (e) { job.status = 'error'; job.error = clip(e.message, 400); job.errorStatus = e.status || null; console.error(`[upscale] job ${id}:`, e.message); }
      return view(job);
    });
    return view(job);
  }
  const view = j => ({ id: j.id, kind: j.kind, status: j.status, progress: j.progress, result: j.result, error: j.error, createdAt: j.createdAt });
  const getJob = id => { const j = jobs.get(id); return j ? view(j) : null; };
  const waitJob = async id => { const j = jobs.get(id); if (!j) return null; await j.done; return view(j); };

  return { upscalePicture, upscaleClip, startUpscale, getJob, waitJob };
}

let shared = null;
const upscaler = () => (shared ||= createUpscaler());

function describe(r) {
  const how = r.engine === 'esrgan' ? 'Real-ESRGAN x4plus on this PC\'s card' : `lanczos on the CPU${r.fallbackReason ? ` (${r.fallbackReason})` : ''}`;
  const frames = r.check.framesIn != null ? `, ${r.check.framesOut} of ${r.check.framesIn} frames kept` : '';
  const sh = r.check.sharpness?.ratio ?? r.check.sharpness?.middleFrame?.ratio;
  return `Upscaled ${r.from.file} (${r.from.width}x${r.from.height}) to ${r.target} with ${how}${frames}${sh != null ? `; sharpness ${sh}× the lanczos baseline` : ''}. Saved as ${r.file}${r.check.ok ? '' : ' (check not passed: see check)'}.`;
}

export function createUpscaleTools({ upscaler: up = null } = {}) {
  const get = () => up || upscaler();
  return [{
    name: 'looks.upscale', group: 'looks', risk: 'safe', ownsReply: true,
    description: 'Upscale a picture or a video clip from the shelf to 1080p (1920x1080, or 1080x1920 for a vertical one) with Real-ESRGAN on this PC\'s card, or lanczos on the CPU when the card is busy. Measured: output size, every frame kept, sharper than plain lanczos. A picture is answered at once; a clip returns a job id — call again with jobId to see it.',
    parameters: { type: 'object', properties: {
      file: { type: 'string', maxLength: 160, description: 'Bare file name of a picture or clip on the shelf' },
      target: { type: 'string', enum: ['auto', '1920x1080', '1080x1920'], description: 'auto = by the source\'s shape' },
      engine: { type: 'string', enum: ENGINES, description: 'auto = ESRGAN when the card is free, else lanczos' },
      jobId: { type: 'string', maxLength: 40, description: 'A clip job to check on' },
    }, additionalProperties: false },
    execute: async ({ args }) => {
      const a = args || {};
      if (a.jobId) {
        const j = get().getJob(String(a.jobId));
        if (!j) return { error: `no upscale job ${a.jobId}`, replyToUser: `There is no upscale job ${a.jobId} (jobs are kept in memory until a restart).` };
        return { ...j, replyToUser: j.status === 'completed' ? describe(j.result) : j.status === 'error' ? `The upscale failed: ${j.error}` : `Upscale ${j.id} is ${j.status}${j.progress ? ` (frame ${j.progress.frame} of ${j.progress.of})` : ''}.` };
      }
      const job = get().startUpscale({ file: a.file, target: a.target, engine: a.engine, source: 'agent' });
      if (job.kind === 'picture') {
        const done = await get().waitJob(job.id);
        if (done.status === 'error') throw new Error(done.error);
        return { ...done.result, replyToUser: describe(done.result) };
      }
      return { ...job, replyToUser: `Upscaling the clip ${a.file} to 1080p as job ${job.id}; every frame goes through the upscaler, so this takes a while. Ask with jobId ${job.id} to see it.` };
    },
  }];
}

export function installUpscaleRoutes(app) {
  const send = (res, e, next) => (e.status ? res.status(e.status).json({ error: e.message, code: e.code }) : next(e));
  app.post('/api/looks/upscale', async (req, res, next) => {
    try {
      const b = req.body || {};
      const job = upscaler().startUpscale({ file: b.file, dataBase64: b.dataBase64, ext: b.ext, target: b.target, engine: b.engine, source: 'api' });
      if (b.wait === true) { const done = await upscaler().waitJob(job.id); return res.status(done.status === 'error' ? 500 : 200).json(done); }
      res.status(202).json(job);
    } catch (e) { send(res, e, next); }
  });
  app.get('/api/looks/upscale/:id', (req, res, next) => {
    try {
      const id = clip(req.params.id, 40);
      const j = upscaler().getJob(id);
      if (!j) return res.status(404).json({ error: `no upscale job ${id}` });
      res.json(j);
    } catch (e) { next(e); }
  });
}
