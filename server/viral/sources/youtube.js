import { publicFetch } from '../../safe-fetch.js';
import { getJson, triggerValues } from './_util.js';

export const SOURCE_NAME = 'youtube';
export const RATE = { minIntervalMs: 600_000 };

// search.list costs 100 quota units: call only for top candidates (triggers = the candidate topics).
// keys.youtube is an API key. It is sent as a query parameter, never logged or put in a Signal or error.
// A keyword trigger may carry its own window ({ value, after, before } in ms; default after = since, no before), so a
// caller can ask a narrower question (e.g. "anything before the earliest upload seen so far?") for the same one call.
// onQuery({ q, count, published }) reports each search's raw item count (count === MAX_RESULTS means saturated: the
// earliest upload seen is then only an upper bound) and the publish times, newest first as returned.
export const MAX_RESULTS = 10;
export async function fetchSignals({ triggers = [], since = 0, fetch = publicFetch, keys = {}, onQuery } = {}) {
  if (!keys.youtube) return [];
  const windows = new Map();
  for (const t of triggers || []) if (t && typeof t === 'object' && (t.after != null || t.before != null)) {
    const v = String(t.value ?? t.text ?? t.query ?? '').trim();
    if (v && !windows.has(v)) windows.set(v, { after: Number(t.after), before: Number(t.before) });
  }
  const out = [];
  for (const q of triggerValues(triggers, ['keyword'])) {
    const w = windows.get(q) || {};
    const after = Number.isFinite(w.after) ? w.after : since;
    const before = Number.isFinite(w.before) ? `&publishedBefore=${encodeURIComponent(new Date(w.before).toISOString())}` : '';
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=date&maxResults=${MAX_RESULTS}&q=${encodeURIComponent(q)}&publishedAfter=${encodeURIComponent(new Date(after).toISOString())}${before}&key=${encodeURIComponent(keys.youtube)}`;
    const j = await getJson(fetch, SOURCE_NAME, url);
    const items = Array.isArray(j.items) ? j.items : [];
    onQuery?.({ q, count: items.length, published: items.map(it => Date.parse(it?.snippet?.publishedAt)).filter(Number.isFinite) });
    for (const it of items) {
      const id = it.id?.videoId;
      if (!id || !it.snippet?.title) continue;
      out.push({ source: SOURCE_NAME, topicText: q, title: it.snippet.title, url: `https://www.youtube.com/watch?v=${id}`, metrics: { count: 1, published: Date.parse(it.snippet.publishedAt) || 0 }, seenAt: Date.now() });
    }
  }
  return out;
}
