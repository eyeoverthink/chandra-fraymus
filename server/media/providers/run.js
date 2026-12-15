/**
 * Start one media step (t2v, i2v, music, voice) on a provider: validate, pick, record a media_jobs row, queue it on the
 * right lane, and move the result into the shelf folders. Inpaint has its own service (inpaint.js), because its result
 * must be pasted back through the mask; it is refused here.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import './adapters/index.js';
import { pickProvider, getAdapter } from './registry.js';
import { createJob, enqueue, updateJob, onJobFinished } from './jobs.js';
import { resolveMediaFile, placeOutput, DIRS, hidePaths } from './files.js';
import { publish } from '../../fleet/bus.js';

export const STEP_CAPABILITIES = Object.freeze(['t2v', 'i2v', 'music', 'voice']);
const LIMITS = { t2v: [1, 30, 4], i2v: [1, 30, 4], music: [1, 240, 30] };

const bad = msg => Object.assign(new Error(msg), { code: 'bad_input' });

/** Normalized, checked input: { stored, run } (stored keeps file names, run carries full paths). */
export function checkStepInput(capability, input = {}) {
  if (capability === 'inpaint') throw Object.assign(new Error('inpaint runs through /api/media/inpaint (its result is pasted back through the mask)'), { code: 'use_inpaint' });
  if (!STEP_CAPABILITIES.includes(capability)) throw bad(`capability must be one of ${STEP_CAPABILITIES.join(', ')}`);
  const stored = {}, run = {};
  if (capability === 'voice') {
    const text = String(input.text ?? '').trim();
    if (!text || text.length > 5000) throw bad('voice needs text (at most 5000 characters)');
    Object.assign(stored, { text, ...(input.voice ? { voice: String(input.voice).slice(0, 80) } : {}) });
    return { stored, run: { ...stored } };
  }
  const prompt = String(input.prompt ?? '').trim();
  if (!prompt || prompt.length > 2000) throw bad('a prompt is needed (at most 2000 characters)');
  const [lo, hi, def] = LIMITS[capability];
  const seconds = input.seconds == null || input.seconds === '' ? def : Number(input.seconds);
  if (!Number.isFinite(seconds) || seconds < lo || seconds > hi) throw bad(`seconds must be between ${lo} and ${hi}`);
  Object.assign(stored, { prompt, seconds });
  if (input.negative) stored.negative = String(input.negative).slice(0, 1000);
  if (Number.isInteger(input.seed)) stored.seed = input.seed;
  if (capability !== 'music' && input.width && input.height) { stored.width = Math.round(Number(input.width)); stored.height = Math.round(Number(input.height)); }
  Object.assign(run, stored);
  if (capability === 'i2v') {
    if (!input.image) throw bad('image-to-video needs a start image');
    const f = resolveMediaFile(input.image);
    stored.image = f.name; run.image = f.path;
  }
  return { stored, run };
}

const emit = j => { try { publish('media', 'system.media', JSON.stringify({ id: j.id, status: j.status, progress: j.progress })); } catch {} };
onJobFinished(emit);

/** Runs a picked instance's adapter and places its outputs; shared with inpaint and the timeline. */
export async function runOnProvider(instance, capability, runInput, ctx) {
  const outDir = join(DIRS.work, ctx.jobId);
  try {
    const r = await getAdapter(instance.type).run(instance, capability, runInput, { ...ctx, outDir });
    return { files: r.files, meta: r.meta || {} };
  } catch (e) {
    throw new Error(hidePaths(e?.message || String(e)));
  }
}

export function cleanupWork(jobId) { try { rmSync(join(DIRS.work, jobId), { recursive: true, force: true }); } catch {} }

export async function startStep({ capability, providerId, input, timelineClipId = null }) {
  const { stored, run } = checkStepInput(capability, input);
  const instance = await pickProvider(capability, providerId || undefined);
  const job = createJob({ capability, providerId: instance.id, input: stored, timelineClipId });
  emit(job);
  enqueue(job, async ctx => {
    try {
      const r = await runOnProvider(instance, capability, run, { ...ctx, onProgress: (s, p) => { ctx.onProgress(s, p); } });
      return { files: r.files.map(f => placeOutput(f.path, f.mime, capability)) };
    } finally { cleanupWork(ctx.jobId); }
  }, { lane: instance.type === 'local' ? 'gpu' : 'remote' });
  return { jobId: job.id };
}

export { updateJob };
