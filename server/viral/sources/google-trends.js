import { publicFetch } from '../../safe-fetch.js';
import { get } from './_util.js';

export const SOURCE_NAME = 'google-trends';
export const RATE = { minIntervalMs: 900_000 };

// Unofficial endpoint: any failure other than a 429 degrades to [].
export async function fetchSignals({ triggers = [], since = 0, fetch = publicFetch } = {}) {
  let res;
  try { res = await get(fetch, SOURCE_NAME, 'https://trends.google.com/trends/api/dailytrends?hl=en-US&tz=0&geo=US&ns=15'); }
  catch (e) { if (e.rateLimited) throw e; return []; }
  try {
    const j = JSON.parse(String(res.text).replace(/^\)\]\}',?\s*/, ''));
    const out = [];
    for (const day of j.default?.trendingSearchesDays || []) {
      for (const t of day.trendingSearches || []) {
        const q = t.title?.query;
        if (!q) continue;
        const n = parseInt(String(t.formattedTraffic || '').replace(/[^\d]/g, ''), 10) || 0;
        const mult = /M\+?/.test(t.formattedTraffic || '') ? 1_000_000 : /K\+?/.test(t.formattedTraffic || '') ? 1000 : 1;
        out.push({ source: SOURCE_NAME, topicText: q, title: q, url: t.articles?.[0]?.url || `https://trends.google.com/trends/explore?q=${encodeURIComponent(q)}`, metrics: { count: n * mult, published: Date.now() }, seenAt: Date.now() });
      }
    }
    return out;
  } catch { return []; }
}
