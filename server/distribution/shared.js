/**
 * Distribution = an OUTBOX (2026-12-06). Chandra writes one platform-shaped draft per platform; a person copies it,
 * opens their own logged-in window (the Social browser, server/browser/social.js) and posts it themselves, then marks
 * it posted. Nothing here calls a platform API and nothing ever claims a post that did not happen.
 *
 * The social sites are the Social browser's own list (SITES); Podcast RSS is a draft only (episode title + notes to
 * paste into the person's podcast host).
 */
import { heart } from '../fraymus-tools.js';
import { sanitizeOllamaContent } from '../fraymus/intelligence/ollama-sanitize.js';
import { poolChat } from '../intelligence/model-pool.js';
import { SITES } from '../browser/social.js';

export async function chatOllama(system, user, model = undefined) {
  return sanitizeOllamaContent(await poolChat([{ role: 'system', content: system }, { role: 'user', content: user }], { ...(model ? { model } : {}), label: 'distribution', timeoutMs: 90_000 }));
}

export function parseJSON(text) {
  const t = String(text || '');
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/) || t.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
  if (!m) return null;
  try { return JSON.parse(m[1].trim()); } catch { return null; }
}

// Each platform's real limits (characters). title 0 = the platform has no title field; hashtags = how many to use.
const LIMITS = {
  x:         { title: 0,   text: 280,  hashtags: 2,  voice: 'punchy and direct, one idea, under 280 characters including hashtags' },
  instagram: { title: 0,   text: 2200, hashtags: 15, voice: 'visual, story-led caption; the first line must hook; hashtags at the end' },
  facebook:  { title: 0,   text: 2000, hashtags: 3,  voice: 'conversational, a short story or question that invites comments' },
  tiktok:    { title: 0,   text: 2200, hashtags: 5,  voice: 'casual, hook in the first words, trend-aware caption' },
  youtube:   { title: 100, text: 5000, hashtags: 3,  voice: 'searchable title, description whose first two lines say what the video gives the viewer' },
  linkedin:  { title: 0,   text: 3000, hashtags: 3,  voice: 'professional, first-person lesson or result, short paragraphs' },
  reddit:    { title: 300, text: 5000, hashtags: 0,  voice: 'plain and honest, no marketing tone, no hashtags; title states the point' },
  threads:   { title: 0,   text: 500,  hashtags: 1,  voice: 'casual, conversational, under 500 characters' },
  bluesky:   { title: 0,   text: 300,  hashtags: 1,  voice: 'short and plain, under 300 characters' },
  pinterest: { title: 100, text: 500,  hashtags: 3,  voice: 'descriptive, keyword-rich pin title and description' },
};

export const PLATFORMS = Object.fromEntries([
  ...SITES.map(s => [s.id, { name: s.label, siteUrl: s.url, social: true, ...LIMITS[s.id] }]),
  ['podcast', { name: 'Podcast RSS', siteUrl: null, social: false, title: 255, text: 4000, hashtags: 0, voice: 'episode title and show notes: what the episode covers, in plain sentences' }],
]);

export const PLATFORM_IDS = Object.keys(PLATFORMS);

/** Every platform, always. No API token is needed for any of them: the person posts from their own window. */
export function allPlatforms() {
  return PLATFORM_IDS.map(id => {
    const p = PLATFORMS[id];
    return { id, name: p.name, siteUrl: p.siteUrl, social: p.social, limits: { title: p.title, text: p.text, hashtags: p.hashtags },
      how: p.social ? `Draft here, then open ${p.name} in the Social window and post it yourself.` : 'Draft here, then paste the title and notes into your podcast host.' };
  });
}

/** Kept for old callers: every platform is available (drafts need no credentials). */
export function availablePlatforms() { return allPlatforms(); }

export function createDistributionIntel(memoryBridge, heartRef) {
  const h = heartRef || heart;
  return {
    analyzeContent: async (text) => {
      try { return h?.feel?.(text) || { valence: 0 }; } catch (e) { console.error('[distribution] feel:', e.message); return { valence: 0 }; }
    },
    recallPerformance: async (topic) => {
      try {
        if (!memoryBridge?.recall) return [];
        return await memoryBridge.recall(`distribution performance ${topic}`, 5);
      } catch (e) { console.error('[distribution] recall:', e.message); return []; }
    },
    storeResult: async (key, value) => {
      try { memoryBridge?.store?.(key, value, { provenance: 'measured', type: 'distribution' }); } catch (e) { console.error('[distribution] store:', e.message); }
    },
  };
}
