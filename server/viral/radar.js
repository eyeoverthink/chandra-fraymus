/**
 * The radar loop (Viral Engine, plan 1: dry run). Every cycle (5 min) it polls the open sources through publicFetch,
 * stores the signals, clusters them into topics and scores each (score.js). YouTube is asked only about the top 10
 * candidates and at most every 30 min (search.list costs quota). Topics scoring at least `threshold − 15` go into the
 * PackQueue (one at a time, at most 3 per hour, CPU-only flat renderer; the GPU lock is never taken). For each topic
 * the queue starts, the Viral Engine skin runs end to end (watch → score → make → judge → post) and its outcome is
 * written to the outbox as drafts (distribution_runs, mode 'auto'). Nothing is ever posted: publish.post is a stub.
 *
 * The skin is data. Its first two beats (radar.scan, radar.score) replay the topic the cycle already scanned and
 * scored, through an AsyncLocalStorage scope, so a queued topic is judged with the score it was admitted on.
 *
 * Fetched text (titles, feed text) is untrusted: it is only stored, clustered, pattern-matched and passed to the pack
 * maker as quoted data.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { saveSignals, signalsSince, markSource, sourceStatus, getViralSettings, pruneSignals, quotaUsed, addQuotaUsed, utcDay, saveTopicCycle, getTopics, pruneTopics, TOPIC_KEEP_MS, recentDraftVideos } from './store.js';
import { sweepPacks, PACK_KEEP_DAYS, PACK_KEEP_MAX, PACK_SWEEP_MAX_DELETES } from './pack-retention.js';
import { mintKeyframe } from '../skins/keyframes.js';
import { clusterSignals, scoreTopic, DEFAULT_WEIGHTS, WINDOW_MS, BASELINE_MS } from './score.js';
import { judgeCorroborated, judgeBlockedCategories, judgeNovelty, judgeOnVoice, MIN_SOURCES, MIN_NOVELTY, MIN_ON_VOICE } from './judges.js';
import { makeTrendPack, PackQueue } from './make-pack.js';
import { releaseSong } from './release-pack.js';
import { loadSkin } from '../skins/schema.js';
import { runSkin } from '../skins/runtime.js';
import { registerCapability } from '../skins/capabilities.js';
import { outbox as liveOutbox } from '../distribution/scheduler.js';
import { poolChat } from '../intelligence/model-pool.js';
import { DATA_DIR, PROJECT_ROOT } from '../config.js';
import * as hn from './sources/hn.js';
import * as bluesky from './sources/bluesky.js';
import * as reddit from './sources/reddit.js';
import * as rss from './sources/rss.js';
import * as googleTrends from './sources/google-trends.js';
import * as youtube from './sources/youtube.js';

const UPLOAD_LOOKBACK_MS = 24 * 3_600_000; // uploads this long before a topic was first seen still count toward it

export const RADAR_INTERVAL_MS = 300_000, YOUTUBE_EVERY_MS = 1_800_000, YOUTUBE_TOP = 10;
// YouTube Data API: search.list costs 100 units; the default project quota is 10,000 a day (reset at midnight Pacific;
// the budget here resets at UTC midnight and stays under it). Top 10 every 30 min would want ~48,000, so calls stop
// for the day once the budget is spent.
export const YOUTUBE_DAILY_UNITS = 9_000, YOUTUBE_SEARCH_UNITS = 100;
// radar_signals rows older than twice the scoring baseline are pruned, a bounded slice per cycle
export const PRUNE_AFTER_MS = 2 * BASELINE_MS;
export const DEFAULT_SKIN_PATH = 'skins/viral-engine.skin.json';
export const DEFAULT_SOURCES = Object.freeze([hn, bluesky, reddit, rss, googleTrends, youtube]);
const MAX_TOPICS = 200;
// skin platform names → outbox platform ids (distribution/shared.js)
const PLATFORM_IDS = { youtube_shorts: 'youtube', bluesky: 'bluesky', instagram: 'instagram' };
// a re-take re-makes the pack; it cannot change who reported the story or what the story is about
const UNFIXABLE = new Set(['judge.corroborated', 'judge.blockedCategories']);

export const DEFAULT_SETTINGS = Object.freeze({ niche: '', triggers: [], threshold: 80, voice: 'plain, upbeat, no clickbait' });

const scope = new AsyncLocalStorage();

/** The keys the official APIs need, from the environment. Never logged, never stored in a signal. */
export function envKeys(env = process.env) {
  return {
    ...(env.YOUTUBE_API_KEY ? { youtube: env.YOUTUBE_API_KEY } : {}),
    ...(env.REDDIT_CLIENT_ID && env.REDDIT_CLIENT_SECRET ? { reddit: { clientId: env.REDDIT_CLIENT_ID, clientSecret: env.REDDIT_CLIENT_SECRET } } : {}),
  };
}

const publicTopic = t => ({
  key: t.key, label: t.label, score: t.score, parts: t.parts, firstSeen: t.firstSeen,
  sources: [...new Set(t.signals.map(s => s.source))], signals: t.signals.length,
  links: t.signals.slice(0, 10).map(s => ({ source: s.source, title: s.title, url: s.url })),
});

/**
 * @param deps { sources, getSettings, makePack(topic, opts), pool, now, keys, outbox, skinPath, outDir,
 *               youtubeEveryMs, youtubeDailyUnits, maxPerHour,
 *               packKeepDays (3, env VIRAL_PACK_KEEP_DAYS), packKeepMax (200, env VIRAL_PACK_KEEP_MAX), packSweepMax (50),
 *               draftVideos(since) → video paths drafts point at (pack-retention.js) }
 */
export function createRadar(deps = {}) {
  const {
    sources = DEFAULT_SOURCES, getSettings = () => ({ ...DEFAULT_SETTINGS, ...(getViralSettings() || {}) }),
    makePack = makeTrendPack, pool = poolChat, now = Date.now, keys = envKeys(), outbox = liveOutbox,
    skinPath = DEFAULT_SKIN_PATH, outDir = join(DATA_DIR, 'viral', 'packs'), youtubeEveryMs = YOUTUBE_EVERY_MS,
    youtubeDailyUnits = YOUTUBE_DAILY_UNITS, maxPerHour,
    packKeepDays = Number(process.env.VIRAL_PACK_KEEP_DAYS) || PACK_KEEP_DAYS, packKeepMax = Number(process.env.VIRAL_PACK_KEEP_MAX) || PACK_KEEP_MAX,
    packSweepMax = PACK_SWEEP_MAX_DELETES, draftVideos = recentDraftVideos,
  } = deps;
  const ytSources = sources.filter(s => s.SOURCE_NAME === 'youtube');
  const openSources = sources.filter(s => s.SOURCE_NAME !== 'youtube');
  const lastRun = new Map();
  let lastYoutube = -Infinity, inflight = null, lastCycle = null, topics = [], sourceView = [];
  const recentHooks = [];
  let queue = null, closed = false, lastSweep = null;
  const resolvedSkinPath = /^(?:[a-z]:)?[\\/]/i.test(skinPath) ? skinPath : join(PROJECT_ROOT, skinPath);

  const settingsNow = () => {
    const s = { ...DEFAULT_SETTINGS, ...(getSettings() || {}) };
    return { ...s, threshold: Number.isFinite(Number(s.threshold)) ? Number(s.threshold) : DEFAULT_SETTINGS.threshold, triggers: Array.isArray(s.triggers) ? s.triggers : [] };
  };

  // ── polling ────────────────────────────────────────────────────────────────────────────────────────────────────
  async function poll(src, triggers, t, report, extra = {}) {
    const name = src.SOURCE_NAME;
    const st = sourceStatus(name);
    if (st && Number(st.backoff_until) > t) { report.push({ source: name, skipped: 'backoff', until: st.backoff_until }); return { skipped: 'backoff' }; }
    const min = Number(src.RATE?.minIntervalMs) || 0;
    if (lastRun.has(name) && t - lastRun.get(name) < min) { report.push({ source: name, skipped: 'rate' }); return { skipped: 'rate' }; }
    lastRun.set(name, t);
    try {
      const got = await src.fetchSignals({ triggers, since: t - 2 * WINDOW_MS, keys, ...extra });
      const list = (Array.isArray(got) ? got : []).map(s => ({ ...s, source: name, seenAt: t }));
      saveSignals(list);
      markSource(name, { ok: true, now: t });
      report.push({ source: name, ok: true, signals: list.length });
      return { ok: true, signals: list.length };
    } catch (e) {
      const b = markSource(name, { ok: false, error: e, now: t });
      const out = { ok: false, error: String(e?.message || e).slice(0, 200), ...(e?.rateLimited ? { rateLimited: true } : {}), backoffUntil: b.backoffUntil };
      report.push({ source: name, ...out });
      return out;
    }
  }

  function scoreAll(settings, t) {
    const history = signalsSince(t - BASELINE_MS).filter(s => s.seenAt <= t);
    const recent = history.filter(s => s.seenAt > t - 2 * WINDOW_MS);
    const clusters = clusterSignals(recent).sort((a, b) => b.signals.length - a.signals.length).slice(0, MAX_TOPICS);
    return clusters.map(c => ({ ...c, ...scoreTopic(c, history, DEFAULT_WEIGHTS, { niche: settings.niche, triggers: settings.triggers, now: t }) }))
      .sort((a, b) => b.score - a.score);
  }

  async function cycle() {
    const t = now(), settings = settingsNow(), report = [], bySource = {};
    if (closed) return lastCycle || { at: t, ok: true, idle: 'stopped' };
    pruneSignals(t - PRUNE_AFTER_MS);
    pruneTopics(t - TOPIC_KEEP_MS);
    try {
      const swept = sweepPacks({ dir: outDir, now: t, protect: draftVideos(t - packKeepDays * 86_400_000), keepDays: packKeepDays, keepMax: packKeepMax, maxDeletes: packSweepMax });
      lastSweep = { at: t, deleted: swept.deleted.length, kept: swept.kept, ...(swept.reason ? { reason: swept.reason } : {}) };
    } catch (e) { lastSweep = { at: t, error: String(e?.message || e).slice(0, 200) }; }
    if (!settings.triggers.length) { lastCycle = { at: t, ok: true, idle: 'no triggers set' }; return { ...lastCycle, topics: 0, sources: {} }; }
    for (const src of openSources) bySource[src.SOURCE_NAME] = await poll(src, settings.triggers, t, report);
    let scored = scoreAll(settings, t);
    const uploads = [], checkedTopics = [];
    if (ytSources.length && scored.length && t - lastYoutube >= youtubeEveryMs) {
      lastYoutube = t;
      let ran = false;
      for (const src of ytSources) {
        const name = src.SOURCE_NAME;
        if (!keys.youtube) { report.push({ source: name, skipped: 'no key' }); bySource[name] = { skipped: 'no key' }; continue; }
        const left = youtubeBudget(t).remaining;
        const n = Math.min(YOUTUBE_TOP, scored.length, Math.floor(left / YOUTUBE_SEARCH_UNITS));
        if (n <= 0) { report.push({ source: name, skipped: 'daily quota' }); bySource[name] = { skipped: 'daily quota' }; continue; }
        // One search per topic, as before. A topic whose last search was saturated (maxResults items, so the earliest
        // seen is only an upper bound) is asked about uploads before that earliest instead: same cost, narrower window.
        const picked = scored.slice(0, n), rows = getTopics(picked.map(x => x.key));
        const byLabel = new Map();
        const top = picked.map(x => {
          const row = rows.get(x.key);
          const after = (row?.first_seen_at ?? (Number.isFinite(x.firstSeen) ? x.firstSeen : t)) - UPLOAD_LOOKBACK_MS;
          const walkback = !!(row?.saturated && row.first_upload_at != null);
          const label = String(x.label).trim();
          if (!byLabel.has(label)) byLabel.set(label, { topic: x, row, walkback });
          return { kind: 'keyword', value: x.label, after, ...(walkback ? { before: row.first_upload_at } : {}) };
        });
        const max = Number(src.MAX_RESULTS) || youtube.MAX_RESULTS;
        const onQuery = ({ q, count, published }) => {
          const m = byLabel.get(String(q).trim());
          if (!m) return;
          const earliest = published.length ? Math.min(...published) : null;
          const full = count >= max;
          // a full forward page only leaves the earliest uncertain if it was not already known exactly
          const saturated = m.walkback ? full : full && (m.row?.first_upload_at == null || !!m.row?.saturated);
          uploads.push({ key: m.topic.key, mode: m.walkback ? 'walkback' : 'forward', count, earliest, saturated });
          checkedTopics.push(m.topic);
        };
        const r = await poll(src, top, t, report, { onQuery });
        bySource[name] = r;
        // a call that was made spends its units even when it failed
        if (!r.skipped) { addQuotaUsed(name, utcDay(t), n * YOUTUBE_SEARCH_UNITS); ran = true; }
      }
      if (ran) scored = scoreAll(settings, t);
    }
    // per-topic history, one transaction: the top topics (and any just checked on YouTube), their first flag, uploads
    const keep = scored.slice(0, MAX_TOPICS), have = new Set(keep.map(x => x.key));
    for (const x of checkedTopics) if (!have.has(x.key)) { keep.push(x); have.add(x.key); }
    saveTopicCycle(keep, { now: t, threshold: settings.threshold, uploads });
    topics = scored; sourceView = report;
    const q = getQueue(settings);
    const enqueued = [];
    for (const x of scored) { const r = q.enqueue(x); if (r.accepted) enqueued.push(x.key); }
    q.tick();
    lastCycle = { at: t, ok: true, topics: scored.length, enqueued, sources: bySource };
    return lastCycle;
  }

  /** One radar cycle. Overlapping calls share the cycle in flight. */
  function scan() {
    if (inflight) return inflight;
    inflight = cycle().catch(e => { lastCycle = { at: now(), ok: false, error: String(e?.message || e) }; return lastCycle; })
      .finally(() => { inflight = null; });
    return inflight;
  }

  function youtubeBudget(t = now()) {
    const day = utcDay(t), used = quotaUsed('youtube', day);
    return { dailyUnits: youtubeDailyUnits, used, remaining: Math.max(0, youtubeDailyUnits - used), unitsPerSearch: YOUTUBE_SEARCH_UNITS, resetsAt: (day + 1) * 86_400_000 };
  }

  // ── making and judging: the skin, one topic at a time ──────────────────────────────────────────────────────────
  function getQueue(settings) {
    if (!queue) queue = new PackQueue({ threshold: settings.threshold, make: topic => runTopic(topic), now, ...(maxPerHour ? { maxPerHour } : {}) });
    queue.threshold = settings.threshold;
    return queue;
  }

  async function runTopic(topic) {
    if (closed) throw new Error('the radar is stopped');
    const settings = settingsNow();
    const skin = loadSkin(resolvedSkinPath);
    const inputs = { niche: settings.niche, triggers: settings.triggers, threshold: settings.threshold, voice: settings.voice, platforms: Array.isArray(settings.platforms) ? settings.platforms : [] };
    const posted = { calls: 0 }, run = { topics: [topic], posted, made: null };
    const r = await scope.run(run, () => runSkin(skin, inputs, { now }));
    const item = r.items[0];
    // item.output is the last beat's output (the publish stub's when it ran); the pack is the last one made
    if (!item || item.status === 'failed' || !run.made?.pack) throw new Error(`the skin run failed: ${(item?.reasons?.length ? item.reasons : [r.error || 'no pack was made']).join('; ').slice(0, 300)}`);
    const { pack } = run.made;
    const verdicts = item.verdicts || [];
    const blockedV = verdicts.find(v => v.use === 'judge.blockedCategories' && !v.pass);
    const category = blockedV ? (String(blockedV.reasons?.[0] || '').match(/^blocked category ([^:]+):/) || [])[1] || 'unknown' : null;
    const gatesPassed = verdicts.length > 0 && verdicts.every(v => v.pass);
    const content = {
      skin: skin.id, outcome: item.status, gatesPassed, blocked: !!blockedV, category, takes: item.take,
      verdicts: verdicts.map(v => ({ id: v.id, kind: v.kind, pass: v.pass, ...(typeof v.score === 'number' ? { score: v.score } : {}), ...(v.notRun ? { notRun: true } : {}), reasons: v.reasons })),
      parts: topic.parts, hook: pack.hook, hooks: pack.hooks, video: pack.video?.path || null, sources: pack.sources || [], notes: pack.notes || [],
    };
    // every draft carries signed verdicts: when the skin minted no keyframe (a failed or blocked judge), mint one here
    let receiptId = r.keyframes.length ? r.keyframes[r.keyframes.length - 1] : null;
    if (!receiptId) {
      const signed = verdicts.map(v => (v === blockedV ? { ...v, category } : v));
      receiptId = mintKeyframe({ skinId: skin.id, beatId: 'judge.draft', itemKey: item.key, verdicts: signed, take: item.take, now,
        outcome: { status: 'draft', gatesPassed, blocked: !!blockedV, ...(category ? { category } : {}) } }) || null;
    }
    const platforms = packPlatforms(inputs.platforms);
    const rows = platforms.map(p => outbox().saveAutoDraft({
      platform: p, trend: topic.label, score: topic.score, receiptId, title: pack.hook, text: pack.captions?.[p] || pack.hook, content,
      result: { drafted: posted.calls > 0, publishStub: posted.calls > 0 },
    }));
    if (pack.hook) { recentHooks.push(pack.hook); if (recentHooks.length > 50) recentHooks.shift(); }
    return { key: topic.key, outcome: item.status, blocked: !!blockedV, drafts: rows.map(x => x.id), receiptId };
  }

  // ── capabilities the skin names ─────────────────────────────────────────────────────────────────────────────────
  const packOf = ctx => ctx.prev?.pack;
  const topicOf = ctx => ctx.prev?.topic;
  const defs = [
    { name: 'radar.scan', network: 'external', description: 'Scan the open trend sources (official APIs and feeds) and return candidate topics.',
      // only inside the radar's own run: a direct runSkin would otherwise make packs for every topic past the queue cap
      impl: async () => { const s = scope.getStore(); if (s?.topics) return s.topics; throw new Error('radar.scan is radar-only: topics reach the skin through the radar queue'); } },
    { name: 'radar.score', network: 'local', description: 'Score one candidate topic 0-100 with explainable parts.',
      impl: async ctx => {
        const t = ctx.prev;
        if (!t || typeof t.score === 'number') return t;
        const settings = settingsNow(), at = now();
        return { ...t, ...scoreTopic(t, signalsSince(at - BASELINE_MS), DEFAULT_WEIGHTS, { niche: settings.niche, triggers: settings.triggers, now: at }) };
      } },
    { name: 'make.trendPack', network: 'local', description: 'Make a trend pack (hooks, captions, 9:16 video) for one scored topic. CPU only.',
      impl: async ctx => {
        const prevOut = ctx.item?.output;
        const failed = (ctx.item?.verdicts || []).filter(v => !v.pass && !v.skipped);
        if (ctx.take > 1 && prevOut?.pack && failed.length && failed.every(v => UNFIXABLE.has(v.use))) return prevOut;
        const topic = ctx.prev;
        // a re-take carries the failed gates' reasons into the writer's prompts (quoted, capped: they can quote fetched text);
        // stop() cancels a render between lines and frames
        const retryReasons = ctx.take > 1 && Array.isArray(ctx.reasons) ? ctx.reasons : [];
        // the label's single under the pack when the settings name a song-release job (R7, Vanta gap 3: radar packs
        // could not play the client's song); a release that cannot be read leaves the synth bed and says why
        const song = radarSong(settingsNow().release);
        const pack = await makePack(topic, { voice: ctx.inputs?.voice || '', platforms: packPlatforms(ctx.inputs?.platforms), seconds: 15, outDir, pool, retryReasons, isCancelled: () => closed, ...(song.song ? { song: song.song } : {}) });
        if (song.why && pack && typeof pack === 'object') pack.notes = [...(Array.isArray(pack.notes) ? pack.notes : []), song.why];
        const out = { topic, pack, score: topic?.score };
        const s = scope.getStore(); if (s) s.made = out;
        return out;
      } },
    { name: 'judge.corroborated', network: 'local', description: 'Rule gate: the story is reported by at least 2 independent sources.',
      impl: async ctx => judgeCorroborated(topicOf(ctx), { min: Math.max(MIN_SOURCES, Number(ctx.min) || 0) }) },
    { name: 'judge.blockedCategories', network: 'local', description: 'Rule gate: tragedy, health, elections, breaking crime and minors are never auto-posted.',
      impl: async ctx => judgeBlockedCategories(topicOf(ctx), packOf(ctx)) },
    { name: 'judge.novelty', network: 'local', description: 'Rule gate: no facts beyond the sources, wording not copied from recent posts.',
      impl: async ctx => { const p = packOf(ctx); return judgeNovelty(p, { sourceTexts: p?.sourceTitles || [], recentPosts: [...recentHooks], min: Math.max(MIN_NOVELTY, Number(ctx.min) || 0) }); } },
    { name: 'media.checks', network: 'local', description: 'Rule gate: the 9:16 video exists and passed its measured checks (safe zone, loudness).',
      impl: async ctx => mediaChecks(packOf(ctx)) },
    { name: 'model.rubric', network: 'local', description: 'Model gate: on-voice score from the local model pool (judgeOnVoice).',
      impl: async ctx => judgeOnVoice(packOf(ctx), { voice: ctx.rubric || ctx.inputs?.voice || '', min: Math.max(MIN_ON_VOICE, Number(ctx.min) || 0), chat: pool }) },
    { name: 'publish.post', network: 'local', description: 'Stub (plan 1 never posts): records that the pack stays a draft.',
      impl: async () => { const s = scope.getStore(); if (s?.posted) s.posted.calls++; return { drafted: true }; } },
  ];

  function registerCapabilities() { for (const d of defs) registerCapability(d.name, d.impl); return defs.map(d => d.name); }
  registerCapabilities();

  return {
    scan, registerCapabilities, defs,
    /** Resolves when no pack is being made. */
    async idle() { while (inflight) await inflight; while (queue?.running) await queue.idle(); },
    /** No new cycles or packs after this; resolves when the cycle and the pack in flight are finished. */
    close() { closed = true; return this.idle(); },
    youtubeBudget,
    view() { return { lastCycle, topics: topics.map(publicTopic), sources: sourceView, queue: queue ? queue.status() : null, youtube: youtubeBudget(), packSweep: lastSweep, stopped: closed }; },
  };
}

/**
 * The song a radar pack plays: the song-release job the settings name (release-pack.js releaseSong), as makeTrendPack's
 * `song`. { song } or { why } (no release named → {}). Never throws.
 */
export function radarSong(release, { resolve = releaseSong } = {}) {
  if (!release) return {};
  try { const s = resolve(release); return { song: { file: s.file, instrumental: s.instrumental, vocals: s.vocals, bpm: s.bpm, title: s.title || '' } }; }
  catch (e) { return { why: `the release ${String(release).slice(0, 60)} could not be played (${String(e.message).slice(0, 160)}); the synth bed was used` }; }
}

function packPlatforms(list) {
  const want = Array.isArray(list) && list.length ? list : Object.keys(PLATFORM_IDS);
  return [...new Set(want.map(p => PLATFORM_IDS[p] || null).filter(Boolean))];
}

export function mediaChecks(pack) {
  const v = pack?.video;
  if (!v || !v.path) return { pass: false, reasons: ['media: no video was made'] };
  const reasons = [];
  if (!v.ok) reasons.push('media: the video did not pass its checks');
  for (const p of Array.isArray(v.problems) ? v.problems : []) reasons.push(`media: ${String(p).slice(0, 200)}`);
  for (const c of Array.isArray(v.checks) ? v.checks : []) if (c && c.hard && !c.ok) reasons.push(`media: ${String(c.name).slice(0, 100)}: ${String(c.detail || 'failed').slice(0, 200)}`);
  return reasons.length ? { pass: false, reasons: [...new Set(reasons)] } : { pass: true, reasons: [] };
}

/**
 * Start the 5-minute radar. Single flight: a tick while a cycle runs joins it. `timers` is injectable for tests.
 * @returns {{ stop(): Promise, radar }} stop() resolves when the cycle and the render in flight have finished
 */
export function startRadar({ intervalMs = RADAR_INTERVAL_MS, youtubeEveryMs = YOUTUBE_EVERY_MS, skinPath = DEFAULT_SKIN_PATH, timers = globalThis, radar, ...deps } = {}) {
  const r = radar || createRadar({ ...deps, youtubeEveryMs, skinPath });
  const h = timers.setInterval(() => { r.scan().catch(e => console.error('[viral] radar:', e.message)); }, intervalMs);
  h?.unref?.();
  let stopped = false;
  return { radar: r, stop() { if (!stopped) { stopped = true; timers.clearInterval(h); } return r.close(); } };
}
