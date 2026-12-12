/** Fleet tools: agents reach the same media providers, inpaint and timeline render as the Media tab. */
import { readFileSync } from 'node:fs';
import { listProviders, CAPABILITIES } from './registry.js';
import { getJob } from './jobs.js';
import { resolveMediaFile } from './files.js';
import { publicJob } from './routes.js';
import { startInpaint } from '../inpaint.js';
import { renderTimeline } from '../timeline-render.js';
import { assertCardBudget as realBudget } from '../../intelligence/card-ledger.js';

export function createMediaProviderTools({ assertCardBudget = realBudget } = {}) {
  const str = (maxLength, description, extra = {}) => ({ type: 'string', maxLength, description, ...extra });
  return [
    { name: 'media.providers', group: 'media', risk: 'safe',
      description: 'Which backends can run each media step (inpaint, t2v, i2v, music, voice) right now: local GPU, workers, MCP servers, HTTP APIs, Hugging Face. Ready ones come first.',
      parameters: { type: 'object', properties: { capability: { type: 'string', enum: [...CAPABILITIES] } }, additionalProperties: false },
      execute: async ({ args = {} }) => ({ providers: await listProviders(args.capability || null) }) },
    { name: 'media.inpaint', group: 'media', risk: 'safe',
      description: 'Repaint only part of a picture on the shelf. maskFile is a black-and-white PNG on the shelf (white = repaint) of the same shape. Everything outside the white part stays pixel-identical. Returns a job id.',
      parameters: { type: 'object', properties: {
        file: str(160, 'Shelf file name of the picture', { minLength: 3 }), maskFile: str(160, 'Shelf file name of the mask PNG', { minLength: 3 }),
        prompt: str(2000, 'What the white part should become', { minLength: 2 }), providerId: str(41, 'Provider id (optional)'),
        strength: { type: 'number', minimum: 0.3, maximum: 1 } }, required: ['file', 'maskFile', 'prompt'], additionalProperties: false },
      execute: async ({ args }) => {
        assertCardBudget();
        const mask = resolveMediaFile(args.maskFile);
        return startInpaint({ file: args.file, maskPng: readFileSync(mask.path), prompt: args.prompt, providerId: args.providerId, strength: args.strength });
      } },
    { name: 'media.timeline.render', group: 'media', risk: 'safe',
      description: 'Render a clip timeline (made on the Media tab) to one video. Every clip must have its video first. Returns a job id.',
      parameters: { type: 'object', properties: { timelineId: str(20, 'Timeline id (tl_…)', { minLength: 3 }) }, required: ['timelineId'], additionalProperties: false },
      execute: async ({ args }) => renderTimeline(args.timelineId) },
    { name: 'media.job', group: 'media', risk: 'safe',
      description: 'The status, progress and result of a media job (mj_…).',
      parameters: { type: 'object', properties: { id: str(20, 'Job id', { minLength: 3 }) }, required: ['id'], additionalProperties: false },
      execute: async ({ args }) => { const j = getJob(args.id); return j ? { job: publicJob(j) } : { error: 'no such job' }; } },
  ];
}
