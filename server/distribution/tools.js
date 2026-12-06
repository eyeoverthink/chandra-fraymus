/**
 * Distribution agent tools (2026-12-06): agents can write drafts into the outbox and read it. No tool posts, and no
 * tool marks a draft posted — only a person does that, from the panel, after posting it themselves.
 */
import { allPlatforms, PLATFORM_IDS } from './shared.js';
import { optimizeForPlatform } from './social.js';
import { outbox } from './scheduler.js';

const string = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const object = (properties, required = []) => ({ type: 'object', properties, required });
const platformList = { type: 'array', items: { type: 'string' }, description: `Platform ids: ${PLATFORM_IDS.join(', ')}` };

export function createDistributionTools({ broadcast } = {}) {
  return [
    {
      name: 'distribution.platforms', group: 'distribution', risk: 'safe',
      description: 'List the platforms the outbox can draft for (X, Instagram, Facebook, TikTok, YouTube, LinkedIn, Reddit, Threads, Bluesky, Pinterest, Podcast RSS) with their length limits.',
      parameters: object({}),
      execute: async () => ({ platforms: allPlatforms() }),
    },
    {
      name: 'distribution.optimize', group: 'distribution', risk: 'safe',
      description: 'Write one platform-shaped draft (title, text, hashtags within the platform limits) without saving it.',
      parameters: object({
        topic: string(500), content: string(8000, { description: 'What the post is about, in the person\'s words' }),
        platform: string(30, { enum: PLATFORM_IDS, description: 'Target platform' }),
      }, ['platform']),
      execute: async ({ args }) => optimizeForPlatform({ topic: args.topic, content: args.content }, args.platform),
    },
    {
      name: 'distribution.draft', group: 'distribution', risk: 'safe',
      description: 'Write social post drafts into the outbox, one per platform. Nothing is posted: a person reads each draft, posts it from their own logged-in window, and marks it posted.',
      parameters: object({
        topic: string(500), content: string(8000),
        platforms: platformList,
        creationRunId: string(100, { description: 'Link back to the creation that made the content' }),
      }, ['platforms']),
      execute: async ({ args }) => {
        const out = await outbox().makeDrafts(args);
        if (out.drafts.length) broadcast?.('creation', { type: 'distribution', action: 'drafted', count: out.drafts.length });
        return { drafts: out.drafts.map(d => ({ id: d.id, platform: d.platform, title: d.title, text: d.draft_text, chars: d.draft_text?.length, trimmed: d.trimmed })), failed: out.failed, posted: 0, note: out.note };
      },
    },
    {
      name: 'distribution.schedule', group: 'distribution', risk: 'safe',
      description: 'Schedule drafts for later: when the time comes the outbox writes the drafts and shows them as due. It never posts.',
      parameters: object({
        topic: string(500), content: string(8000),
        platforms: platformList,
        scheduledAt: { type: 'number', description: 'Unix time in milliseconds' },
      }, ['topic', 'platforms', 'scheduledAt']),
      execute: async ({ args }) => outbox().schedule(args),
    },
    {
      name: 'distribution.calendar', group: 'distribution', risk: 'safe',
      description: 'List scheduled outbox entries and their status (scheduled, due, drafted, cancelled).',
      parameters: object({ limit: { type: 'number', description: 'Max entries to return' } }),
      execute: async ({ args }) => ({ entries: outbox().listCalendar(args.limit || 50) }),
    },
    {
      name: 'distribution.runs', group: 'distribution', risk: 'safe',
      description: 'List the outbox: drafts, and which ones a person has marked posted (with the post link when given).',
      parameters: object({ limit: { type: 'number', description: 'Max entries to return' }, status: string(20, { enum: ['draft', 'posted', 'discarded', 'not_sent'] }) }),
      execute: async ({ args }) => ({ drafts: outbox().listOutbox({ status: args.status || null, limit: args.limit || 100 }) }),
    },
    {
      name: 'distribution.stats', group: 'distribution', risk: 'safe',
      description: 'Outbox counts: drafts waiting, posted (marked by a person), platforms used, scheduled and due.',
      parameters: object({}),
      execute: async () => outbox().stats(),
    },
  ];
}
