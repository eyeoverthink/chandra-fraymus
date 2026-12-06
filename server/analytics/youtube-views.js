/**
 * Keyless YouTube views for Analytics (2026-12-06).
 *
 * The channels watched by the Outlier Board (server/youtube/channels.js) are read from YouTube's public RSS feed,
 * which carries each of the 15 newest videos' view count. This module shows those numbers per video, and links a
 * draft a person marked posted (its link is a YouTube address) to that video's views. No API key; nothing is guessed:
 * a posted link whose video is not in a watched channel's feed says so.
 */
import { db as realDb } from '../db.js';
import { listChannels as realListChannels, parseFeed } from '../youtube/channels.js';
import { recordMetrics } from './collector.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36';
const CACHE_MS = 10 * 60_000;

/** The 11-character video id in a YouTube link, or null. Pure. */
export function videoIdFromUrl(url) {
  let u; try { u = new URL(String(url || '')); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/)?.[1] || null;
  }
  return /^[\w-]{11}$/.test(id || '') ? id : null;
}

async function realFetchFeed(channelId) {
  const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`YouTube's feed answered ${res.status}`);
  return res.text();
}

export function createYouTubeViews({ db = realDb, listChannels = realListChannels, fetchFeed = realFetchFeed, now = Date.now } = {}) {
  const cache = new Map();   // channelId -> { at, videos, error }

  async function feedOf(ch, fresh = false) {
    const c = cache.get(ch.id);
    if (c && !fresh && now() - c.at < CACHE_MS) return c;
    let entry;
    try { entry = { at: now(), videos: parseFeed(await fetchFeed(ch.id)), error: null }; }
    catch (e) { entry = { at: now(), videos: c?.videos || [], error: String(e.message).slice(0, 200) }; }
    cache.set(ch.id, entry);
    return entry;
  }

  /** Every watched channel's newest videos with views, and posted drafts matched to them. */
  async function views({ fresh = false } = {}) {
    const channels = [];
    const byVideo = new Map();
    for (const ch of listChannels()) {
      const f = await feedOf(ch, fresh);
      const videos = f.videos.map(v => ({ videoId: v.videoId, title: v.title, views: v.viewCount, publishedAt: v.publishedAt, isShort: v.isShort, url: `https://www.youtube.com/watch?v=${v.videoId}` }));
      for (const v of videos) byVideo.set(v.videoId, { ...v, channel: ch.title || ch.handle || ch.id });
      channels.push({ id: ch.id, title: ch.title, handle: ch.handle, subscribers: ch.subscribers, readAt: f.at, error: f.error, videos });
    }
    let posted = [];
    try { posted = db.prepare(`SELECT id, platform, content_topic, published_url, published_at FROM distribution_runs WHERE status = 'posted' AND published_url IS NOT NULL ORDER BY published_at DESC LIMIT 200`).all(); }
    catch (e) { if (!/no such (table|column)/.test(e.message)) throw e; }
    const linked = posted.map(r => {
      const videoId = videoIdFromUrl(r.published_url);
      const v = videoId ? byVideo.get(videoId) : null;
      return { draftId: r.id, platform: r.platform, topic: r.content_topic, url: r.published_url, videoId, views: v ? v.views : null, title: v?.title || null, channel: v?.channel || null,
        why: !videoId ? 'not a YouTube link' : v ? null : 'this video is not in the newest 15 of any watched channel — add your channel on the Outlier Board (Channels tab)' };
    });
    return { channels, linked, source: 'YouTube public RSS feed of each watched channel (15 newest videos; no API key)', cachedForMinutes: CACHE_MS / 60_000 };
  }

  /** Save one video's current views as an analytics result (source youtube-rss). Reads the feed itself. */
  async function recordVideo({ videoId, distributionRunId = null, topic = null } = {}) {
    const id = String(videoId || '');
    if (!/^[\w-]{11}$/.test(id)) throw Object.assign(new Error('a YouTube video id (11 characters) is required'), { status: 400 });
    for (const ch of listChannels()) {
      const f = await feedOf(ch, true);
      const v = f.videos.find(x => x.videoId === id);
      if (!v) continue;
      const res = recordMetrics({ platform: 'youtube', topic: topic || v.title, distributionRunId, metrics: { views: v.viewCount }, source: 'youtube-rss', url: `https://www.youtube.com/watch?v=${id}`, videoId: id });
      return { ...res, videoId: id, views: v.viewCount, title: v.title, channel: ch.title };
    }
    throw Object.assign(new Error('that video is not in the newest 15 of any watched channel, so its views cannot be read without an API key'), { status: 404 });
  }

  return { views, recordVideo };
}
