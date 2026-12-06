/**
 * Watched channels for the Outlier Board — no API key (2026-12-04).
 *
 * The board's own search needs YOUTUBE_API_KEY. This path does not: a channel is resolved from its public page
 * (channel id, name, "341K subscribers"), and its 15 newest videos come from the public RSS feed, which carries each
 * video's view count. A video is judged once it is MIN_AGE_DAYS old (a few hours' views say nothing) in two ways:
 *   · views ÷ subscribers — the board's existing tier (≥ 3× mid, ≥ 10× big), via classifyOutlier();
 *   · views ÷ the channel's own median views over its judged videos — what outlier tools use; it also finds the
 *     standouts of big channels, whose videos rarely reach 3× their subscriber count.
 * A video that stands out either way goes on the board, with the reason in its notes. Fragile on purpose-free
 * grounds: if YouTube changes the channel page, resolving fails with a message saying so; RSS is long-stable.
 */
import { db } from '../db.js';
import { classifyOutlier, saveToBoard } from './service.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36';
export const MIN_AGE_DAYS = 2;
export const MEDIAN_MULTIPLE = 2.5;
const CHECK_EVERY_MS = Number(process.env.YT_CHANNEL_CHECK_MS) || 6 * 3600_000;

db.exec(`CREATE TABLE IF NOT EXISTS youtube_channels (
  id TEXT PRIMARY KEY, handle TEXT, title TEXT, url TEXT, subscribers INTEGER, subscribers_text TEXT,
  added_at INTEGER NOT NULL, checked_at INTEGER, videos_seen INTEGER DEFAULT 0, added_to_board INTEGER DEFAULT 0,
  median_views INTEGER, last_error TEXT, active INTEGER NOT NULL DEFAULT 1
)`);

/** "341K" → 341000, "1.2M" → 1200000, "12,345" → 12345. */
export function parseCount(text) {
  const m = String(text || '').replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/i);
  if (!m) return null;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1;
  return Math.round(parseFloat(m[1]) * mult);
}

/** A channel link, @handle or UC… id → the page URL to read. */
export function channelUrl(input) {
  const s = String(input || '').trim();
  if (/^UC[\w-]{22}$/.test(s)) return `https://www.youtube.com/channel/${s}`;
  if (/^@[\w.-]{2,60}$/.test(s)) return `https://www.youtube.com/${s}`;
  let u; try { u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch (_) { return null; }
  if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(@[\w.-]{2,60}|channel\/UC[\w-]{22}|c\/[\w.-]{1,80}|user\/[\w.-]{1,80})/);
  return m ? `https://www.youtube.com/${m[1]}` : null;
}

/** Read the public channel page: id, name, handle, subscribers. */
export function parseChannelPage(html) {
  const id = html.match(/"externalId":"(UC[\w-]{22})"/)?.[1] || html.match(/itemprop="identifier" content="(UC[\w-]{22})"/)?.[1] || null;
  const title = decode(html.match(/<meta property="og:title" content="([^"]*)"/)?.[1] || '');
  const handle = html.match(/"canonicalBaseUrl":"\/(@[\w.-]+)"/)?.[1] || html.match(/"vanityChannelUrl":"https?:\/\/www\.youtube\.com\/(@[\w.-]+)"/)?.[1] || null;
  const subsText = html.match(/([\d.,]+\s*[KMB]?) subscribers/)?.[1]?.trim() || null;
  return { id, title, handle, subscribersText: subsText ? `${subsText} subscribers` : null, subscribers: subsText ? parseCount(subsText) : null };
}

/** The RSS feed: newest videos with views. */
export function parseFeed(xml) {
  const out = [];
  for (const m of String(xml).matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1], id = e.match(/<yt:videoId>([\w-]{11})</)?.[1];
    if (!id) continue;
    out.push({
      videoId: id, title: decode(e.match(/<title>([^<]*)</)?.[1] || ''), publishedAt: e.match(/<published>([^<]+)</)?.[1] || null,
      viewCount: Number(e.match(/<media:statistics views="(\d+)"/)?.[1] || 0), thumbnail: e.match(/<media:thumbnail url="([^"]+)"/)?.[1] || '',
      isShort: /\/shorts\//.test(e.match(/<link rel="alternate" href="([^"]+)"/)?.[1] || ''),
    });
  }
  return out;
}

const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };

/** Which videos stand out, and why. Pure: videos from parseFeed, subscribers from the page, `now` in ms. */
export function judgeVideos(videos, subscribers, now = Date.now()) {
  const old = videos.filter(v => v.publishedAt && now - Date.parse(v.publishedAt) >= MIN_AGE_DAYS * 86400_000);
  const typical = median(old.map(v => v.viewCount));
  return {
    medianViews: Math.round(typical),
    judged: old.length,
    standouts: old.map(v => {
      const tier = classifyOutlier(v.viewCount, subscribers || 0);
      const multiple = typical > 0 ? v.viewCount / typical : 0;
      const bySubs = tier.outlierTier === 'mid' || tier.outlierTier === 'big';
      const byMedian = old.length >= 4 && multiple >= MEDIAN_MULTIPLE;
      if (!bySubs && !byMedian) return null;
      const why = [bySubs ? `${tier.outlierRatio}× its subscribers` : null, byMedian ? `${multiple.toFixed(1)}× this channel's typical views (${Math.round(typical).toLocaleString('en-US')})` : null].filter(Boolean).join('; ');
      return { ...v, ...tier, multiple: +multiple.toFixed(2), why };
    }).filter(Boolean),
  };
}

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(20_000), redirect: 'follow' });
  if (!res.ok) throw new Error(`${new URL(url).pathname} answered ${res.status}`);
  return res.text();
}

/** Resolve and store a channel; checks it straight away. */
export async function addChannel(input) {
  const url = channelUrl(input);
  if (!url) throw Object.assign(new Error('give a YouTube channel link, an @handle, or a channel id (UC…)'), { status: 400 });
  const page = parseChannelPage(await get(url));
  if (!page.id) throw Object.assign(new Error('could not read the channel id from its page (YouTube may have changed the page, or showed a consent screen)'), { status: 502 });
  db.prepare(`INSERT INTO youtube_channels (id, handle, title, url, subscribers, subscribers_text, added_at, active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(id) DO UPDATE SET handle = excluded.handle, title = excluded.title, url = excluded.url, subscribers = excluded.subscribers, subscribers_text = excluded.subscribers_text, active = 1`)
    .run(page.id, page.handle, page.title, url, page.subscribers, page.subscribersText, Date.now());
  return checkChannel(page.id);
}

/** Read the feed (and refresh the subscriber count), put standouts on the board. */
export async function checkChannel(id) {
  const ch = db.prepare(`SELECT * FROM youtube_channels WHERE id = ?`).get(id);
  if (!ch) throw Object.assign(new Error('no such channel'), { status: 404 });
  try {
    let subs = ch.subscribers, subsText = ch.subscribers_text;
    try { const p = parseChannelPage(await get(ch.url)); if (p.subscribers) { subs = p.subscribers; subsText = p.subscribersText; } } catch (_) { /* keep the last count */ }
    const videos = parseFeed(await get(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(id)}`));
    const j = judgeVideos(videos, subs);
    const onBoard = new Set(db.prepare(`SELECT video_id FROM outlier_board WHERE user_id = 'local' AND channel_id = ?`).all(id).map(r => r.video_id));
    let added = 0;
    for (const v of j.standouts) {
      if (onBoard.has(v.videoId)) continue;   // never overwrite a saved row (its notes are the person's)
      saveToBoard('local', { videoId: v.videoId, title: v.title, channelTitle: ch.title, channelId: id, thumbnail: v.thumbnail, publishedAt: v.publishedAt, viewCount: v.viewCount, subscriberCount: subs || 0, duration: 0, outlierRatio: v.outlierRatio, outlierTier: v.outlierTier }, `Found by watching ${ch.title}: ${v.why}.`, `channel:${ch.handle || id}`);
      added++;
    }
    db.prepare(`UPDATE youtube_channels SET subscribers = ?, subscribers_text = ?, checked_at = ?, videos_seen = ?, added_to_board = added_to_board + ?, median_views = ?, last_error = NULL WHERE id = ?`)
      .run(subs, subsText, Date.now(), videos.length, added, j.medianViews, id);
    return { channel: listChannels().find(c => c.id === id), videos: videos.length, judged: j.judged, standouts: j.standouts.length, added };
  } catch (e) {
    db.prepare(`UPDATE youtube_channels SET checked_at = ?, last_error = ? WHERE id = ?`).run(Date.now(), String(e.message).slice(0, 200), id);
    throw e;
  }
}

export const listChannels = () => db.prepare(`SELECT * FROM youtube_channels WHERE active = 1 ORDER BY added_at DESC`).all();
export function removeChannel(id) { return { removed: db.prepare(`UPDATE youtube_channels SET active = 0 WHERE id = ?`).run(id).changes > 0 }; }

let timer = null, running = false;
export async function checkAllChannels() {
  if (running) return { skipped: true };
  running = true;
  const out = [];
  try {
    for (const c of listChannels()) {
      try { out.push(await checkChannel(c.id)); } catch (e) { out.push({ id: c.id, error: e.message }); }
      await new Promise(r => setTimeout(r, 1500));   // polite between channels
    }
  } finally { running = false; }
  return { checked: out.length, added: out.reduce((a, r) => a + (r.added || 0), 0) };
}
export function startChannelWatch() {
  if (timer || process.env.NODE_TEST_CONTEXT || process.env.YT_CHANNEL_WATCH === '0') return;
  setTimeout(() => checkAllChannels().catch(e => console.error('[yt-channels]', e.message)), 120_000).unref?.();
  timer = setInterval(() => checkAllChannels().catch(e => console.error('[yt-channels]', e.message)), CHECK_EVERY_MS);
  timer.unref?.();
}

export function installChannelRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : res.status(502).json({ error: String(e.message).slice(0, 200) })));
  app.get('/api/youtube/channels', route((req, res) => res.json({ channels: listChannels(), everyHours: CHECK_EVERY_MS / 3600_000, minAgeDays: MIN_AGE_DAYS, medianMultiple: MEDIAN_MULTIPLE })));
  app.post('/api/youtube/channels', route(async (req, res) => res.status(201).json(await addChannel((req.body || {}).channel))));
  app.post('/api/youtube/channels/check', route(async (req, res) => res.json(await checkAllChannels())));
  app.post('/api/youtube/channels/:id/check', route(async (req, res) => res.json(await checkChannel(req.params.id))));
  app.delete('/api/youtube/channels/:id', route((req, res) => res.json(removeChannel(req.params.id))));
  startChannelWatch();
}

function decode(s) { return String(s).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'); }

/** Agent tool: the YouTube channels being watched and the videos that stood out on each. */
export function createChannelReportTools() {
  return [{ name: 'youtube.channels_report', group: 'youtube', risk: 'safe',
    description: 'Which YouTube channels are being watched and which of their videos are doing unusually well (outliers, standout videos, what is trending on those channels).',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({ channels: listChannels().map(c => ({ id: c.id, handle: c.handle, title: c.title, subscribers: c.subscribers, medianViews: c.median_views, checkedAt: c.checked_at, error: c.last_error,
      standouts: db.prepare(`SELECT video_id AS videoId, title, view_count AS views, outlier_ratio AS ratio, outlier_tier AS tier FROM outlier_board WHERE user_id = 'local' AND channel_id = ? ORDER BY outlier_ratio DESC LIMIT 5`).all(c.id) })) }) }];
}
