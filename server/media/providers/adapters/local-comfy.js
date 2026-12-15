/**
 * Local provider: ComfyUI on this PC (supervised by studio.js), under the hub GPU lease. Inpaint only for now: the
 * 8 GB card holds SDXL with --lowvram, not a video model. The graph is the worker's SDXL inpaint
 * (scripts/worker/chandra_worker.py inpaint_workflow): VAEEncode -> SetLatentNoiseMask -> KSampler(denoise=strength).
 * The mask is white where the picture is repainted.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { withGpuLease } from '../../gpu-lease.js';
import { studioInstalled, comfyReachable, runComfyGraph, comfyFree, studioCheckpoint } from '../../studio.js';

const OWNER = 'media-providers';

export function inpaintGraph({ imageName, maskName, prompt, negative = 'blurry, low quality, watermark, text, deformed', seed, steps = 28, cfg = 6.5, strength = 0.85, checkpoint }) {
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint } },
    2: { class_type: 'LoadImage', inputs: { image: imageName } },
    3: { class_type: 'LoadImageMask', inputs: { image: maskName, channel: 'red' } },
    4: { class_type: 'VAEEncode', inputs: { pixels: ['2', 0], vae: ['1', 2] } },
    5: { class_type: 'SetLatentNoiseMask', inputs: { samples: ['4', 0], mask: ['3', 0] } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['1', 1] } },
    8: { class_type: 'KSampler', inputs: { seed, steps, cfg, sampler_name: 'dpmpp_2m', scheduler: 'karras', denoise: strength, model: ['1', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
    9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['1', 2] } },
    10: { class_type: 'SaveImage', inputs: { filename_prefix: 'chandra-inpaint', images: ['9', 0] } },
  };
}

const local = {
  capabilities: i => i.capabilities ?? ['inpaint'],

  async status() {
    if (await comfyReachable()) return { ready: true, why: '' };
    const inst = studioInstalled();
    if (inst.comfyui && inst.python && inst.checkpoint) return { ready: true, why: '' };
    return { ready: false, why: 'ComfyUI or its SDXL checkpoint is missing on this PC' };
  },

  async run(instance, capability, input, ctx) {
    if (capability !== 'inpaint') throw new Error('the local provider does inpaint only');
    const lease = ctx.lease || withGpuLease;
    const seed = Number.isInteger(input.seed) ? input.seed : Math.floor(Math.random() * 2 ** 31);
    const steps = instance.steps ?? 28, cfg = instance.cfg ?? 6.5;
    const checkpoint = instance.checkpoint || process.env.STUDIO_SDXL_INPAINT_CHECKPOINT || studioCheckpoint();
    const tag = randomBytes(4).toString('hex');
    const imageName = `chandra-in-${tag}.png`, maskName = `chandra-mask-${tag}.png`;
    const graph = inpaintGraph({ imageName, maskName, prompt: input.prompt, negative: input.negative || undefined, seed, steps, cfg, strength: input.strength ?? 0.85, checkpoint });
    const bytes = await lease(OWNER, { purpose: 'inpaint', ttlMs: 20 * 60_000 }, async () => {
      try {
        return await runComfyGraph(graph, { uploads: { [imageName]: readFileSync(input.image), [maskName]: readFileSync(input.mask) }, owner: OWNER, onProgress: ctx.onProgress, signal: ctx.signal });
      } finally { await comfyFree(); }
    });
    mkdirSync(ctx.outDir, { recursive: true });
    const path = join(ctx.outDir, `local-inpaint-${tag}.png`);
    writeFileSync(path, bytes);
    return { files: [{ path, mime: 'image/png' }], meta: { seed, steps, cfg, checkpoint } };
  },
};

export default local;
