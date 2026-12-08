/**
 * Cartoon show jobs (2026-12-07, spec docs/superpowers/specs/2026-12-07-cartoon-show-design.md). Every job runs on
 * the Looks queue, so card work stays one job at a time. Machines (the painter, the vision reader, workers, voices)
 * come in through `deps`, so tests run with stand-ins.
 */
import { basename } from 'node:path';
import { enqueueLook, paintStills } from '../looks/index.js';
import { createSeries } from '../series.js';
import { noteMedia } from '../media-meta.js';
import { SITCOM_2D, refPrompts, namesAShow } from './plan.js';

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
