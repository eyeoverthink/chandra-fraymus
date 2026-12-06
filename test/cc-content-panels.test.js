// Command Center, group D: Content Repurposing, Content Calendar, Trend Radar, Audience Intelligence.
// Runs on a throwaway database (the test runner gives every test process its own data folder).
import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import {
  initRepurposeTables, checkVariant, platformFor, jobView, repurposeContent, getRepurposeStats, FORMAT_SPECS,
} from '../server/repurpose/repurpose-engine.js';
import { loadSource, startFilmFromSource, subjectOf } from '../server/repurpose/sources.js';
import { initSmartCalendarTables, updateItemStatus, scheduleItem, getCalendarStats } from '../server/calendar/smart-calendar.js';
import { initTrendRadarTables, primaryCategory, getTrends, countTrends, getTrendStats, STALE_DAYS } from '../server/trend-radar/radar.js';
import { createScanRunner } from '../server/trend-radar/routes.js';
import { initAudienceTables, discoverSegments, realAudienceSources } from '../server/audience/audience-engine.js';

test('repurpose: checks are measurements against each platform', () => {
  const longPart = 'x'.repeat(300);
  const thread = checkVariant({ format: 'twitter_thread', content: `Hook\n\n${longPart}\n\nEnd #ai`, hashtags: ['#ai'] });
  assert.equal(thread.withinLimit, false);
  assert.equal(thread.parts, 3);
  assert.equal(thread.longParts, 1);
  const reddit = checkVariant({ format: 'reddit_post', content: 'A plain post', hashtags: ['#nope'] });
  assert.equal(reddit.withinLimit, false);
  assert.match(reddit.issues.join(), /does not use them/);
  const bsky = checkVariant({ format: 'bluesky_post', content: 'Short and fine #one', hashtags: [] });
  assert.equal(bsky.withinLimit, true);
  assert.equal(bsky.hashtags, 1);
  assert.equal(platformFor('blog_post'), 'blog');
  assert.equal(platformFor('blog_post', { target_platform: 'medium' }), 'medium');
  assert.ok(FORMAT_SPECS.podcast_outline && FORMAT_SPECS.product_description);
});

test('repurpose: a stored job is parsed; platform follows the format, not the list position', async () => {
  initRepurposeTables();
  const chat = async (messages) => JSON.stringify({ title: 'T', content: `Body for ${messages[0].content.slice(0, 20)}`, hashtags: [] });
  const r = await repurposeContent({ content: 'Tides are caused by the Moon. '.repeat(5), targetFormats: ['blog_post', 'reddit_post'], chat });
  assert.deepEqual(r.variants.map(v => v.platform), ['blog', 'reddit']);
  const row = db.prepare('SELECT * FROM repurpose_jobs WHERE id = ?').get(r.jobId);
  assert.equal(typeof row.variants, 'string');
  const view = jobView(row);
  assert.ok(Array.isArray(view.variants) && view.variants.length === 2);
  assert.deepEqual(view.target_platforms, ['blog', 'reddit']);
  assert.equal(view.checkedVariants, 2);
  assert.equal(typeof view.duration, 'number');
  // an old row whose variants are unreadable does not throw
  assert.deepEqual(jobView({ id: 'x', variants: '{broken', target_formats: null }).variants, []);
  const stats = getRepurposeStats();
  assert.ok(stats.checkedVariants >= 2 && !('avgQuality' in stats));
});

test('repurpose: sources from attachments and drafts; film hand-off passes the source as facts', async () => {
  const { createAttachmentStore } = await import('../server/fraymus-os/attachments.js');
  const att = createAttachmentStore({ db }).save({ buffer: Buffer.from('The water cycle moves water between sea, sky and land.'), name: 'cycle.txt' });
  const fromAtt = await loadSource({ type: 'attachment', id: att.id });
  assert.match(fromAtt.text, /water cycle/);
  assert.equal(fromAtt.method, 'text');

  db.exec(`CREATE TABLE IF NOT EXISTS fraymus_os_artifacts (id TEXT PRIMARY KEY, preset TEXT, topic TEXT, status TEXT, payload TEXT, error TEXT, created_at INTEGER)`);
  db.prepare('INSERT INTO fraymus_os_artifacts VALUES (?, ?, ?, ?, ?, ?, ?)').run('d1', 'blog-draft', 'Why tides happen', 'done', JSON.stringify({ body: 'The Moon pulls the ocean.' }), null, Date.now());
  const fromDraft = await loadSource({ type: 'shelf', kind: 'draft', id: 'd1' });
  assert.match(fromDraft.text, /Moon pulls/);
  await assert.rejects(loadSource({ type: 'shelf', kind: 'draft', id: 'missing' }), e => e.status === 404);
  await assert.rejects(loadSource({ type: 'shelf', kind: 'model', id: 'x' }), e => e.status === 422);

  let seen = null;
  const create = async (args) => { seen = args; return { accepted: true, id: 'job-1' }; };
  const ok = await startFilmFromSource({ text: 'Tides rise and fall twice a day because the Moon pulls on the ocean. '.repeat(2), title: 'Tides', style: 'stick', seconds: 500, format: '9:16' }, { create });
  assert.equal(ok.accepted, true);
  assert.equal(seen.style, 'stick');
  assert.equal(seen.seconds, 90);
  assert.equal(seen.format, '9:16');
  assert.match(seen.facts.text, /Moon pulls/);
  assert.match(seen.request, /stick figure explainer about Tides/);
  const short = await startFilmFromSource({ text: 'too short' }, { create });
  assert.equal(short.accepted, false);
  assert.equal(subjectOf('First sentence here. Second.', ''), 'First sentence here.');
});

test('calendar: honest stats and only known statuses', () => {
  initSmartCalendarTables();
  const past = scheduleItem({ topic: 'old reminder', scheduledAt: Date.now() - 3600_000 });
  scheduleItem({ topic: 'future reminder', scheduledAt: Date.now() + 3600_000 });
  assert.throws(() => updateItemStatus(past.id, 'published'), e => e.status === 400);
  const s = getCalendarStats();
  assert.equal(s.executes, false);
  assert.equal(s.overdue, 1);
  assert.equal(s.patternCount, 0);
  assert.equal(typeof s.analyticsRows, 'number');
  assert.equal(updateItemStatus(past.id, 'completed', { outcome: 'done by hand' }), true);
  assert.equal(getCalendarStats().overdue, 0);
});

test('trend radar: clean categories, paging, stale by display, background scan', async () => {
  initTrendRadarTables();
  assert.equal(primaryCategory('commerce|culture|platform'), 'commerce');
  assert.equal(primaryCategory('Live Streaming|culture'), 'culture');
  assert.equal(primaryCategory(''), 'general');
  const now = Date.now(), old = now - (STALE_DAYS + 3) * 86400000;
  const ins = db.prepare(`INSERT INTO trend_signals (id, topic, source, category, relevance_score, velocity, volume, keywords, first_seen_at, last_seen_at, status) VALUES (?, ?, 'llm', ?, ?, 0.5, 1, '[]', ?, ?, ?)`);
  ins.run('t1', 'fresh topic', 'culture', 0.9, now, now, 'emerging');
  ins.run('t2', 'piped topic', 'commerce|culture', 0.8, old, old, 'emerging');
  for (let i = 0; i < 30; i++) ins.run(`p${i}`, `topic ${i}`, 'format', 0.5, now, now, 'emerging');
  const culture = getTrends({ category: 'culture', limit: 50 });
  assert.deepEqual(culture.map(t => t.id).sort(), ['t1', 't2']);
  const piped = culture.find(t => t.id === 't2');
  assert.equal(piped.category, 'commerce');
  assert.equal(piped.stale, true);
  assert.equal(getTrends({ category: 'culture', stale: 'hide', limit: 50 }).length, 1);
  assert.equal(countTrends({}), 32);
  const page2 = getTrends({ limit: 20, offset: 20 });
  assert.equal(page2.length, 12);
  const stats = getTrendStats();
  assert.equal(stats.stale, 1);
  assert.ok(stats.byCategory.every(c => !c.category.includes('|')));

  let release;
  const runner = createScanRunner(() => new Promise(r => { release = r; }));
  const first = runner.start({});
  assert.equal(first.started, true);
  assert.equal(first.running, true);
  assert.equal(runner.start({}).started, false);
  await new Promise(r => setImmediate(r)); // the scan itself starts on the next tick
  release({ newTrends: 2, trends: [{}, {}], totalTracked: 34 });
  await runner.wait();
  const done = runner.view();
  assert.equal(done.running, false);
  assert.equal(done.result.newTrends, 2);
});

test('audience: no invented segments without data; real sources only', async () => {
  initAudienceTables();
  const r = await discoverSegments({});
  assert.equal(r.refused, 'no_data');
  assert.equal(r.segments.length, 0);

  db.exec(`CREATE TABLE IF NOT EXISTS youtube_channels (id TEXT PRIMARY KEY, handle TEXT, title TEXT, url TEXT, subscribers INTEGER, subscribers_text TEXT,
    added_at INTEGER NOT NULL, checked_at INTEGER, videos_seen INTEGER DEFAULT 0, added_to_board INTEGER DEFAULT 0, median_views INTEGER, last_error TEXT, active INTEGER NOT NULL DEFAULT 1)`);
  db.prepare('INSERT INTO youtube_channels (id, handle, title, subscribers, median_views, added_at) VALUES (?, ?, ?, ?, ?, ?)').run('UC1', '@someone', 'Someone', 341000, 52000, Date.now());
  db.exec(`CREATE TABLE IF NOT EXISTS distribution_runs (id TEXT PRIMARY KEY, creation_run_id TEXT, platform TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    optimized_content TEXT, publish_result TEXT, engagement TEXT, created_at INTEGER NOT NULL, published_at INTEGER, last_checked_at INTEGER)`);
  db.prepare('INSERT INTO distribution_runs (id, platform, status, publish_result, created_at, published_at) VALUES (?, ?, ?, ?, ?, ?)').run('d1', 'x', 'published', JSON.stringify({ ok: true, post: { url: 'https://x.com/a/status/1' } }), Date.now(), Date.now());
  db.prepare('INSERT INTO distribution_runs (id, platform, status, created_at) VALUES (?, ?, ?, ?)').run('d2', 'x', 'pending', Date.now());
  const s = realAudienceSources();
  assert.equal(s.youtube.channels[0].subscribers, 341000);
  assert.equal(s.distribution.publishedCount, 1);
  assert.equal(s.distribution.published[0].url, 'https://x.com/a/status/1');
  assert.equal(s.evidence.signals, 0);
});
