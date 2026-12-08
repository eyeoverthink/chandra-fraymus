import { publicFetch } from '../../safe-fetch.js';
import { getJson, triggerValues } from './_util.js';

export const SOURCE_NAME = 'hn';
export const RATE = { minIntervalMs: 60_000 };

export async function fetchSignals({ triggers = [], since = 0, fetch = publicFetch } = {}) {
  const out = [];
  for (const q of triggerValues(triggers, ['keyword'])) {
    const url = `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(q)}&tags=story&numericFilters=${encodeURIComponent(`created_at_i>${Math.floor(since / 1000)}`)}`;
    const j = await getJson(fetch, SOURCE_NAME, url);
    for (const h of j.hits || []) {
      if (!h.title) continue;
      out.push({
        source: SOURCE_NAME, topicText: q, title: h.title,
        url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
        metrics: { count: Number(h.num_comments) || 0, score: Number(h.points) || 0, published: (Number(h.created_at_i) || 0) * 1000 },
        seenAt: Date.now(),
      });
    }
  }
  return out;
}
