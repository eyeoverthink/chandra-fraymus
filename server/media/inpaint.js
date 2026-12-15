/**
 * Inpaint: repaint only the painted part of a picture, on any provider, and keep every other pixel identical.
 *
 * The guarantee is ours, not the provider's: whatever comes back (another size, shifted colours, a re-encoded whole
 * frame) is resized to the base and pasted back through the painted mask. Outside the painted mask the base's
 * decoded bytes are copied unchanged. The soft edge (feather, default 4 px) runs INWARD only, so it never reaches
 * past the paint; this differs on purpose from the outward blend Looks uses for background plates. The provider is
 * shown the mask grown by 8 px, so it paints with some context and its seam lands inside the paste-back area.
 *
 * Every pass is a new file; media_versions links it to its parent (undo = go back to the parent; nothing is deleted).
 */
import { mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import sharp from 'sharp';
import multer from 'multer';
import { db } from '../db.js';
import { noteMedia } from './media-meta.js';
import { pickProvider } from './providers/registry.js';
import { createJob, enqueue } from './providers/jobs.js';
import { resolveMediaFile, newName, DIRS } from './providers/files.js';
import { runOnProvider, cleanupWork } from './providers/run.js';
import { sendStepError } from './providers/routes.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS media_versions (
    file TEXT PRIMARY KEY, parent TEXT NOT NULL, mask TEXT, prompt TEXT, provider TEXT, job_id TEXT, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_media_versions_parent ON media_versions(parent);
`);

const bad = (code, msg) => Object.assign(new Error(msg), { code });
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
export const MASK_DIR = join(DIRS.media, 'masks');

/** The browser's mask (white = repaint) at the picture's size, as 0/1 per pixel, plus a clean PNG of it. */
export async function prepareMask(maskPng, width, height) {
  let meta;
  try { meta = await sharp(maskPng).metadata(); } catch { throw bad('mask_size', 'the mask is not a picture'); }
  const want = width / height, got = meta.width / meta.height;
  if (Math.abs(got - want) / want > 0.01) throw bad('mask_size', `the mask is ${meta.width}×${meta.height}, which is not the picture's shape (${width}×${height})`);
  const g = await sharp(maskPng).flatten({ background: '#000000' }).greyscale().resize(width, height, { fit: 'fill', kernel: 'nearest' }).extractChannel(0).raw().toBuffer();
  const hard = new Uint8Array(width * height);
  let n = 0;
  for (let i = 0; i < hard.length; i++) if (g[i] >= 128) { hard[i] = 1; n++; }
  if (!n) throw bad('mask_empty', 'paint over the part to change first (the mask is empty)');
  const png = await sharp(Buffer.from(hard.map(v => v * 255)), { raw: { width, height, channels: 1 } }).png().toBuffer();
  return { hard, png };
}

/** Grow a 0/1 mask by r pixels (square window, separable max). */
export function dilate(hard, w, h, r) {
  if (r <= 0) return Uint8Array.from(hard);
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let run = -Infinity;   // last x with a set pixel, scanning both ways
    for (let x = 0; x < w; x++) { if (hard[y * w + x]) run = x; if (x - run <= r) tmp[y * w + x] = 1; }
    run = Infinity;
    for (let x = w - 1; x >= 0; x--) { if (hard[y * w + x]) run = x; if (run - x <= r) tmp[y * w + x] = 1; }
  }
  for (let x = 0; x < w; x++) {
    let run = -Infinity;
    for (let y = 0; y < h; y++) { if (tmp[y * w + x]) run = y; if (y - run <= r) out[y * w + x] = 1; }
    run = Infinity;
    for (let y = h - 1; y >= 0; y--) { if (tmp[y * w + x]) run = y; if (run - y <= r) out[y * w + x] = 1; }
  }
  return out;
}

/**
 * Paste-back weights: 0 outside the painted mask, rising to 1 at `radius` pixels inside it (distance to the nearest
 * unpainted pixel ÷ radius; the picture's own border does not count as unpainted).
 */
export function featherInward(hard, w, h, radius = 4) {
  const n = w * h;
  const out = new Float32Array(n);
  if (radius <= 0) { for (let i = 0; i < n; i++) out[i] = hard[i] ? 1 : 0; return out; }
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = hard[i] ? Infinity : 0;
  const D = Math.SQRT2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; if (!d[i]) continue;
    let v = d[i];
    if (x > 0) v = Math.min(v, d[i - 1] + 1);
    if (y > 0) { v = Math.min(v, d[i - w] + 1); if (x > 0) v = Math.min(v, d[i - w - 1] + D); if (x < w - 1) v = Math.min(v, d[i - w + 1] + D); }
    d[i] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x; if (!d[i]) continue;
    let v = d[i];
    if (x < w - 1) v = Math.min(v, d[i + 1] + 1);
    if (y < h - 1) { v = Math.min(v, d[i + w] + 1); if (x < w - 1) v = Math.min(v, d[i + w + 1] + D); if (x > 0) v = Math.min(v, d[i + w - 1] + D); }
    d[i] = v;
  }
  for (let i = 0; i < n; i++) out[i] = hard[i] ? Math.min(1, d[i] / radius) : 0;
  return out;
}

/** out = base·(1−w) + gen·w per colour channel; where w is 0 the base bytes are copied; alpha always from the base. */
export function composite(baseRaw, genRaw, weights, width, height, channels) {
  const out = Buffer.from(baseRaw);
  for (let p = 0; p < width * height; p++) {
    const wgt = weights[p];
    if (wgt === 0) continue;
    for (let c = 0; c < Math.min(channels, 3); c++) {
      const i = p * channels + c;
      out[i] = Math.round(baseRaw[i] * (1 - wgt) + genRaw[i] * wgt);
    }
  }
  return out;
}

function recordVersion(row) {
  db.prepare(`INSERT OR REPLACE INTO media_versions (file, parent, mask, prompt, provider, job_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(row.file, row.parent, row.mask, row.prompt, row.provider, row.jobId, Date.now());
}

const vRow = r => ({ file: r.file, parent: r.parent, prompt: r.prompt, provider: r.provider, createdAt: r.created_at });

/** The chain from the original picture to `file`, and the passes made from `file`. */
export function versionsOf(file) {
  const get = db.prepare('SELECT * FROM media_versions WHERE file = ?');
  const chain = [];
  let cur = String(file);
  const seen = new Set();
  while (cur && !seen.has(cur) && chain.length < 200) {
    seen.add(cur);
    const r = get.get(cur);
    if (!r) { chain.unshift({ file: cur, parent: null, prompt: null, provider: null, createdAt: null }); break; }
    chain.unshift(vRow(r));
    cur = r.parent;
  }
  const children = db.prepare('SELECT * FROM media_versions WHERE parent = ? ORDER BY created_at').all(String(file)).map(vRow);
  return { chain, children };
}

export async function startInpaint({ file, maskPng, prompt, negative, seed, strength, providerId, feather = 4 }) {
  const base = resolveMediaFile(file);
  if (!IMAGE_EXT.has(extname(base.name).toLowerCase())) throw bad('bad_file', 'only a png, jpeg or webp picture can be edited');
  const text = String(prompt ?? '').trim();
  if (!text || text.length > 2000) throw bad('bad_input', 'say what the painted part should become (at most 2000 characters)');
  const s = strength == null || strength === '' ? 0.85 : Number(strength);
  if (!Number.isFinite(s) || s < 0.3 || s > 1) throw bad('bad_input', 'strength must be between 0.3 and 1');
  const f = Number(feather);
  if (!Number.isFinite(f) || f < 0 || f > 32) throw bad('bad_input', 'feather must be between 0 and 32 pixels');
  if (!maskPng?.length) throw bad('bad_input', 'a mask is needed');
  // the picture as it is shown: EXIF rotation applied (a phone photo is stored sideways; the browser shows it upright)
  const shownPng = await sharp(base.path).rotate().png().toBuffer();
  const { width, height } = await sharp(shownPng).metadata();
  const { hard, png: maskClean } = await prepareMask(maskPng, width, height);
  const instance = await pickProvider('inpaint', providerId || undefined);
  const stored = { file: base.name, prompt: text, strength: s, feather: f, ...(negative ? { negative: String(negative).slice(0, 1000) } : {}), ...(Number.isInteger(seed) ? { seed } : {}) };
  const job = createJob({ capability: 'inpaint', providerId: instance.id, input: stored });

  enqueue(job, async ctx => {
    const work = join(DIRS.work, ctx.jobId);
    try {
      mkdirSync(work, { recursive: true });
      const grown = dilate(hard, width, height, 8);
      const maskForProvider = join(work, 'mask-grown.png');
      await sharp(Buffer.from(grown.map(v => v * 255)), { raw: { width, height, channels: 1 } }).png().toFile(maskForProvider);
      const shownPath = join(work, 'base-shown.png');
      writeFileSync(shownPath, shownPng);
      const r = await runOnProvider(instance, 'inpaint', { image: shownPath, mask: maskForProvider, prompt: text, negative: stored.negative, seed: stored.seed, strength: s }, ctx);
      const gen = r.files.find(x => x.mime.startsWith('image/'));
      if (!gen) throw new Error('the provider returned no picture');
      ctx.onProgress('pasting back', 0.97);
      const { data: baseRaw, info } = await sharp(shownPng).raw().toBuffer({ resolveWithObject: true });
      let g = sharp(gen.path).resize(width, height, { fit: 'fill' });
      g = info.channels === 4 ? g.ensureAlpha() : g.removeAlpha();
      const genRaw = await g.raw().toBuffer();
      const out = composite(baseRaw, genRaw, featherInward(hard, width, height, f), width, height, info.channels);
      const name = newName('png');
      await sharp(out, { raw: { width, height, channels: info.channels } }).png().toFile(join(DIRS.media, name));
      mkdirSync(MASK_DIR, { recursive: true });
      writeFileSync(join(MASK_DIR, name), maskClean);
      recordVersion({ file: name, parent: base.name, mask: `masks/${name}`, prompt: text, provider: instance.id, jobId: ctx.jobId });
      noteMedia(name, 'inpaint', [text, { strength: s, provider: instance.id, parent: base.name }], { source: 'inpaint' });
      return { file: name, url: `/media/${name}`, parent: base.name, mask: `masks/${name}` };
    } finally { cleanupWork(ctx.jobId); }
  }, { lane: instance.type === 'local' ? 'gpu' : 'remote' });
  return { jobId: job.id };
}

export function installInpaintRoutes(app) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  app.post('/api/media/inpaint', (req, res, next) => upload.single('mask')(req, res, err => (err ? res.status(400).json({ error: `mask upload: ${err.message}` }) : next())), async (req, res) => {
    const b = req.body || {};
    try {
      res.status(202).json(await startInpaint({
        file: b.file, maskPng: req.file?.buffer, prompt: b.prompt, negative: b.negative,
        seed: b.seed != null && b.seed !== '' ? parseInt(b.seed, 10) : undefined,
        strength: b.strength, providerId: b.providerId || undefined, feather: b.feather ?? 4,
      }));
    } catch (e) { sendStepError(res, e); }
  });

  app.get('/api/media/versions/:file', (req, res) => {
    const f = String(req.params.file);
    if (!/^[\w.-]{1,160}$/.test(f) || f.includes('..')) return res.status(400).json({ error: 'bad file name' });
    res.json(versionsOf(f));
  });
}
