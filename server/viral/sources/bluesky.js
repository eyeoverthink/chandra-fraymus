import { publicFetch } from '../../safe-fetch.js';
import { getJson, triggerValues } from './_util.js';

export const SOURCE_NAME = 'bluesky';
export const RATE = { minIntervalMs: 60_000 };

export async function fetchSignals({ triggers = [], since = 0, fetch = publicFetch } = {}) {
  const out = [];
  for (const q of triggerValues(triggers, ['keyword'])) {
    const url = `https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=${encodeURIComponent(q)}&sort=latest&limit=25&since=${encodeURIComponent(new Date(since).toISOString())}`;
    const j = await getJson(fetch, SOURCE_NAME, url);
    for (const p of j.posts || []) {
      const text = p.record?.text;
      if (!text) continue;
      const rkey = String(p.uri || '').split('/').pop();
      out.push({
        source: SOURCE_NAME, topicText: q, title: text.slice(0, 280),
        url: `https://bsky.app/profile/${p.author?.handle || ''}/post/${rkey}`,
        metrics: { count: (p.repostCount || 0) + (p.replyCount || 0), score: p.likeCount || 0, published: Date.parse(p.record?.createdAt) || 0 },
        seenAt: Date.now(),
      });
    }
  }
  return out;
}
