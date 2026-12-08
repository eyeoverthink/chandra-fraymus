import { publicFetch } from '../../safe-fetch.js';
import { getJson, triggerValues } from './_util.js';

export const SOURCE_NAME = 'youtube';
export const RATE = { minIntervalMs: 600_000 };

// search.list costs 100 quota units: call only for top candidates (triggers = the candidate topics).
// keys.youtube is an API key. It is sent as a query parameter, never logged or put in a Signal or error.
export async function fetchSignals({ triggers = [], since = 0, fetch = publicFetch, keys = {} } = {}) {
  if (!keys.youtube) return [];
  const out = [];
  for (const q of triggerValues(triggers, ['keyword'])) {
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=date&maxResults=10&q=${encodeURIComponent(q)}&publishedAfter=${encodeURIComponent(new Date(since).toISOString())}&key=${encodeURIComponent(keys.youtube)}`;
    const j = await getJson(fetch, SOURCE_NAME, url);
    for (const it of j.items || []) {
      const id = it.id?.videoId;
      if (!id || !it.snippet?.title) continue;
      out.push({ source: SOURCE_NAME, topicText: q, title: it.snippet.title, url: `https://www.youtube.com/watch?v=${id}`, metrics: { count: 1, published: Date.parse(it.snippet.publishedAt) || 0 }, seenAt: Date.now() });
    }
  }
  return out;
}
