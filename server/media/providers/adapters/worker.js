/**
 * Worker provider: a CHANDRA_WORKERS machine (scripts/worker/chandra_worker.py) runs the step under its own card lock.
 * Capabilities come from the worker's /health: inpaint -> inpaint, i2v -> i2v (Wan 2.2 TI2V 5B), music -> music
 * (ACE-Step). The worker's other kinds (video, control, bridge, matte) have their own spec shapes and are not mapped.
 */
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import sharp from 'sharp';

const KIND_TO_CAP = { inpaint: 'inpaint', i2v: 'i2v', music: 'music' };
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.ogg': 'audio/ogg' };

/**
 * The picture the worker's inpaint gets: the base colours with the mask as transparency (alpha 0 = repaint).
 * Colour and alpha are built apart and joined, never resized as RGBA (premultiplying turns hidden colour black:
 * looks/index.js inpaintInput, 2026-11-14).
 */
export async function rgbaForWorker(imagePath, maskPath) {
  const base = sharp(readFileSync(imagePath)).removeAlpha();
  const { width, height } = await base.metadata();
  const rgb = await base.raw().toBuffer();
  const m = await sharp(readFileSync(maskPath)).greyscale().resize(width, height, { fit: 'fill', kernel: 'nearest' }).extractChannel(0).raw().toBuffer();
  const alpha = Buffer.from(m.map(v => (v >= 128 ? 0 : 255)));
  return sharp(rgb, { raw: { width, height, channels: 3 } }).joinChannel(alpha, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

export function createWorkerAdapter({ workersStatus, runOnWorker, cancelOnWorker }) {
  const lastHealth = new Map(); // worker name -> health row

  const capsFromHealth = h => Object.entries(KIND_TO_CAP).filter(([kind]) => h?.capabilities?.[kind]).map(([, cap]) => cap);

  async function findWorker(name) {
    const list = await workersStatus();
    for (const w of list) lastHealth.set(w.name, w);
    return list.find(w => w.name === name) || null;
  }

  return {
    capabilities: i => i.capabilities ?? capsFromHealth(lastHealth.get(i.worker)),

    async status(i) {
      const w = await findWorker(i.worker);
      if (!w) return { ready: false, why: `worker ${i.worker} is not configured` };
      if (!w.ok) return { ready: false, why: `worker ${i.worker}: ${w.error || 'not answering'}` };
      if (w.busy) return { ready: true, why: '' };   // busy is fine: the job waits on the worker's own queue
      return capsFromHealth(w).some(c => w.capabilities[Object.keys(KIND_TO_CAP).find(k => KIND_TO_CAP[k] === c)]?.ready)
        ? { ready: true, why: '' } : { ready: false, why: `worker ${i.worker} has no ready media kind` };
    },

    async run(i, capability, input, ctx) {
      const kind = Object.keys(KIND_TO_CAP).find(k => KIND_TO_CAP[k] === capability);
      if (!kind) throw new Error(`the worker provider does not do ${capability}`);
      const w = await findWorker(i.worker);
      if (!w?.ok) throw new Error(`worker ${i.worker} is not answering`);
      const id = `${ctx.jobId}-${kind}`;
      let spec, files = {};
      if (kind === 'inpaint') {
        spec = { prompt: input.prompt, ...(input.negative ? { negative: input.negative } : {}), denoise: Math.max(0.3, Math.min(1, Number(input.strength) || 0.9)), ...(Number.isInteger(input.seed) ? { seed: input.seed } : {}) };
        files['image.png'] = await rgbaForWorker(input.image, input.mask);
      } else if (kind === 'i2v') {
        spec = { prompt: input.prompt, ...(input.negative ? { negative: input.negative } : {}), seconds: input.seconds, ...(input.width ? { width: input.width, height: input.height } : {}), ...(Number.isInteger(input.seed) ? { seed: input.seed } : {}) };
        files['start.png'] = await sharp(readFileSync(input.image)).png().toBuffer();
      } else {
        spec = { tags: input.prompt, lyrics: input.lyrics || '[instrumental]', seconds: input.seconds, ...(Number.isInteger(input.seed) ? { seed: input.seed } : {}) };
      }
      const onAbort = () => { cancelOnWorker(i.worker, id).catch(() => {}); };
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const r = await runOnWorker(w, { id, kind, spec, files, purpose: `media job ${ctx.jobId}` },
          { outDir: ctx.outDir, onProgress: (stage, p) => ctx.onProgress?.(stage, typeof p === 'number' ? p : null), timeoutMs: 3_600_000 });
        const out = r.outputs.filter(o => MIME[extname(o.name).toLowerCase()]);
        if (!out.length) throw new Error('the worker sent no media file');
        return { files: out.map(o => ({ path: o.path, mime: MIME[extname(o.name).toLowerCase()] })), meta: { worker: w.name, seconds: r.seconds } };
      } finally { ctx.signal?.removeEventListener('abort', onAbort); }
    },
  };
}

let real = null;
async function adapter() {
  if (!real) { const m = await import('../../workers.js'); real = createWorkerAdapter(m); }
  return real;
}

/** The registry's worker adapter, bound to server/media/workers.js on first use. */
export default {
  capabilities: i => (real ? real.capabilities(i) : (i.capabilities ?? [])),
  status: async i => (await adapter()).status(i),
  run: async (...a) => (await adapter()).run(...a),
};
