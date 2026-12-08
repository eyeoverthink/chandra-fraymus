// No generic feed parser exists in the repo (world-pollers' parseYouTubeRss is YouTube-only and unexported), so this is a
// minimal <item>/<entry> extractor for RSS 2.0 and Atom.
import { publicFetch } from '../../safe-fetch.js';
import { get, triggerValues, unescapeXml } from './_util.js';

export const SOURCE_NAME = 'rss';
export const RATE = { minIntervalMs: 300_000 };

export function parseFeed(xml) {
  const items = [];
  for (const m of String(xml).matchAll(/<(item|entry)[\s>]([\s\S]*?)<\/\1>/g)) {
    const b = m[2];
    const title = unescapeXml(b.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1]);
    const link = unescapeXml(b.match(/<link[^>]*?href=["']([^"']+)["']/)?.[1] || b.match(/<link[^>]*>([\s\S]*?)<\/link>/)?.[1]);
    const date = unescapeXml(b.match(/<(?:pubDate|published|updated|dc:date)[^>]*>([\s\S]*?)<\//)?.[1]);
    const parsed = date ? Date.parse(date) : NaN;
    if (title) items.push({ title, link, published: Number.isFinite(parsed) ? parsed : null });
  }
  return items;
}

export async function fetchSignals({ triggers = [], since = 0, fetch = publicFetch } = {}) {
  const out = [];
  for (const feed of triggerValues(triggers, ['feed', 'rss'])) {
    if (!/^https?:\/\//i.test(feed)) continue;
    const res = await get(fetch, SOURCE_NAME, feed);
    for (const it of parseFeed(res.text)) {
      // undated items are unknown, not new: the store stamps first sight and its (source, url) dedupe stops re-emission
      if (it.published != null && it.published < since) continue;
      out.push({ source: SOURCE_NAME, topicText: it.title, title: it.title, url: it.link || feed, metrics: { published: it.published }, seenAt: Date.now() });
    }
  }
  return out;
}
