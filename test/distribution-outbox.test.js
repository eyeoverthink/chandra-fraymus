// Distribution outbox + Analytics sources (2026-12-06). Scratch database, stand-in writer and stand-in YouTube feed:
// no model call and no network. The rule under test: nothing ever claims a post that a person did not mark.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

process.env.CHANDRA_DATA_DIR ||= mkdtempSync(join(tmpdir(), 'chandra-outbox-'));
const { allPlatforms, PLATFORM_IDS } = await import('../server/distribution/shared.js');
const { fitDraft } = await import('../server/distribution/social.js');
const { createOutbox } = await import('../server/distribution/scheduler.js');
const { installDistributionRoutes } = await import('../server/distribution/routes.js');
const { installAnalyticsRoutes } = await import('../server/analytics/routes.js');
const { createYouTubeViews, videoIdFromUrl } = await import('../server/analytics/youtube-views.js');
const { checkRecord } = await import('../server/analytics/collector.js');
const { SITES } = await import('../server/browser/social.js');
const { db } = await import('../server/db.js');

// a stand-in writer: answers like the model would, or throws for one platform
const writer = (failFor = []) => async ({ topic, content }, pid) => {
  if (failFor.includes(pid)) throw new Error('model unavailable');
  return { title: `About ${topic}`, text: `${content || topic} — draft for ${pid}. `.repeat(pid === 'x' ? 30 : 1), hashtags: ['local', 'ai', 'chandra'] };
};

test('every platform is listed — the Social sites and Podcast RSS — with no token needed', () => {
  const ids = allPlatforms().map(p => p.id);
  for (const s of SITES) assert.ok(ids.includes(s.id), `${s.id} listed`);
  assert.ok(ids.includes('podcast'));
  assert.equal(ids.length, SITES.length + 1);
  for (const p of allPlatforms()) assert.ok(p.limits.text > 0 && p.how);
});

test('drafts fit each platform: X under 280 with hashtags, Reddit with none', () => {
  const x = fitDraft({ text: 'word '.repeat(200), hashtags: ['a', 'b', 'c'] }, 'x');
  assert.ok(x.text.length <= 280, `x ${x.text.length}`);
  assert.equal(x.trimmed, true);
  assert.equal(x.hashtags.length, 2);
  const r = fitDraft({ title: 'T', text: 'Plain post #spam here', hashtags: ['x'] }, 'reddit');
  assert.equal(r.hashtags.length, 0);
  assert.ok(!r.text.includes('#'));
  assert.equal(r.title, 'T');
  assert.equal(fitDraft({ title: 'ignored', text: 'hi' }, 'bluesky').title, '');
});

test('the outbox writes drafts only; posted only when a person marks it', async () => {
  const ob = createOutbox({ db, write: writer(['tiktok']) });
  const out = await ob.makeDrafts({ topic: 'tides', content: 'Why the sea rises twice a day', platforms: ['x', 'linkedin', 'tiktok', 'podcast'], file: { kind: 'video', id: 'a.mp4', title: 'Tides film' } });
  assert.equal(out.posted, 0);
  assert.deepEqual(out.drafts.map(d => d.platform).sort(), ['linkedin', 'podcast', 'x']);
  assert.ok(out.drafts.every(d => d.status === 'draft'));
  assert.deepEqual(out.failed.map(f => f.platform), ['tiktok']);
  assert.equal(out.drafts.find(d => d.platform === 'x').draft_text.length <= 280, true);
  assert.equal(out.drafts[0].source_file.title, 'Tides film');
  await assert.rejects(ob.makeDrafts({ topic: 't', platforms: ['myspace'] }), /unknown platform/);
  await assert.rejects(ob.makeDrafts({ platforms: ['x'] }), /topic or some content/);

  let s = ob.stats();
  assert.ok(s.drafts >= 3);
  const before = s.posted;
  const x = out.drafts.find(d => d.platform === 'x');
  assert.throws(() => ob.markPosted(x.id, { url: 'javascript:alert(1)' }), /http/);
  const posted = ob.markPosted(x.id, { url: 'https://x.com/me/status/1' });
  assert.equal(posted.status, 'posted');
  assert.equal(posted.published_url, 'https://x.com/me/status/1');
  s = ob.stats();
  assert.equal(s.posted, before + 1);
  assert.ok(s.platformsUsed >= 1);
  const d = ob.discard(out.drafts.find(d => d.platform === 'podcast').id);
  assert.equal(d.status, 'discarded');
  assert.throws(() => ob.markPosted(d.id), /not a draft/);
  const edited = ob.updateDraft(out.drafts.find(d => d.platform === 'linkedin').id, { text: 'my own words' });
  assert.equal(edited.draft_text, 'my own words');
});

test('rows the old fake publishers left as queued are relabelled not_sent', () => {
  db.prepare(`INSERT INTO distribution_runs (id, platform, status, created_at) VALUES ('old-q', 'x', 'queued', 1)`).run();
  createOutbox({ db, write: writer() });
  assert.equal(db.prepare(`SELECT status FROM distribution_runs WHERE id = 'old-q'`).get().status, 'not_sent');
});

test('a due calendar entry becomes drafts (never a post); a failing writer leaves it due with the reason', async () => {
  let t = 1_000_000;
  const ob = createOutbox({ db, write: writer(), now: () => t });
  const e = ob.schedule({ topic: 'launch day', platforms: ['bluesky', 'threads'], scheduledAt: t + 60_000 });
  assert.equal(e.status, 'scheduled');
  assert.deepEqual(e.platforms, ['bluesky', 'threads']);
  assert.equal((await ob.sweepDue()).due, 0);
  t += 120_000;
  const r = await ob.sweepDue();
  assert.equal(r.due, 1);
  const after = ob.listCalendar().find(x => x.id === e.id);
  assert.equal(after.status, 'drafted');
  assert.equal(after.draft_ids.length, 2);
  for (const id of after.draft_ids) assert.equal(ob.getDraft(id).status, 'draft');

  const bad = createOutbox({ db, write: writer(['x']), now: () => t });
  const e2 = bad.schedule({ topic: 'oops', platforms: ['x'], scheduledAt: t - 1 });
  await bad.sweepDue();
  const a2 = bad.listCalendar().find(x => x.id === e2.id);
  assert.equal(a2.status, 'due');
  assert.match(a2.note, /model unavailable/);
});

test('HTTP: publish writes drafts (string content, chosen platforms only), stats are real, analytics sources are honest', async () => {
  const store = createOutbox({ db, write: writer() });
  const feed = `<feed><entry><yt:videoId>dQw4w9WgXcQ</yt:videoId><title>My film</title><published>2026-11-01T00:00:00Z</published><media:statistics views="4321"/></entry></feed>`;
  const youtube = createYouTubeViews({ db, listChannels: () => [{ id: 'UCxxxxxxxxxxxxxxxxxxxxxx', title: 'Mine' }], fetchFeed: async () => feed });
  const app = express(); app.use(express.json());
  installDistributionRoutes(app, { store });
  installAnalyticsRoutes(app, { youtube });
  const server = app.listen(0); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, method = body ? 'POST' : 'GET') => { const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  try {
    const plats = await call('/api/distribution/platforms');
    assert.equal(plats.body.platforms.length, PLATFORM_IDS.length);

    const pub = await call('/api/distribution/publish', { content: 'a plain string', platforms: ['youtube', 'reddit'] });
    assert.equal(pub.status, 201);
    assert.deepEqual(pub.body.drafts.map(d => d.platform).sort(), ['reddit', 'youtube']);
    assert.equal(pub.body.posted, 0);
    const all = await call('/api/distribution/outbox');
    assert.ok(all.body.drafts.every(d => d.status !== 'queued' && d.status !== 'published'));

    const yt = pub.body.drafts.find(d => d.platform === 'youtube');
    const marked = await call(`/api/distribution/drafts/${yt.id}/posted`, { url: 'https://youtu.be/dQw4w9WgXcQ' });
    assert.equal(marked.body.status, 'posted');
    const stats = await call('/api/distribution/stats');
    for (const k of ['drafts', 'posted', 'platformsUsed', 'scheduled']) assert.equal(typeof stats.body[k], 'number', k);

    const cal = await call('/api/distribution/calendar', { topic: 'later', platform: 'x', scheduledAt: Date.now() + 3600_000 });
    assert.equal(cal.status, 201);
    assert.deepEqual(cal.body.platforms, ['x']);
    const list = await call('/api/distribution/calendar');
    assert.ok(Array.isArray(list.body.entries) && list.body.entries.some(e => e.id === cal.body.id));

    const views = await call('/api/analytics/youtube');
    assert.equal(views.body.channels[0].videos[0].views, 4321);
    const link = views.body.linked.find(l => l.draftId === yt.id);
    assert.equal(link.views, 4321);

    const rec = await call('/api/analytics/record', { platform: 'x', topic: 'tides', metrics: { views: 10, likes: 2 }, source: 'youtube-rss' });
    assert.equal(rec.status, 201);
    assert.equal(rec.body.source, 'manual');
    assert.equal((await call('/api/analytics/record', { platform: 'x', metrics: { views: 0 } })).status, 400);
    const ytRec = await call('/api/analytics/youtube/record', { videoId: 'dQw4w9WgXcQ', distributionRunId: yt.id });
    assert.equal(ytRec.body.views, 4321);
    assert.equal((await call('/api/analytics/youtube/record', { videoId: 'zzzzzzzzzzz' })).status, 404);
    const ov = await call('/api/analytics/overview');
    assert.ok(ov.body.bySource.some(s => s.source === 'youtube-rss'));
  } finally { server.close(); }
});

test('YouTube links and record checks', () => {
  assert.equal(videoIdFromUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3'), 'dQw4w9WgXcQ');
  assert.equal(videoIdFromUrl('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(videoIdFromUrl('https://youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(videoIdFromUrl('https://x.com/a/status/1'), null);
  assert.equal(checkRecord({ platform: 'x', metrics: { views: -5 } }).ok, false);
  assert.equal(checkRecord({ platform: 'x', metrics: { views: 5 }, url: 'ftp://a' }).ok, false);
  assert.equal(checkRecord({ platform: 'x', metrics: { views: 5 } }, 'agent').value.source, 'agent');
});

test('links in a draft carry utm tags naming the draft, without pushing past the limit', async () => {
  const { tagLinks } = await import('../server/distribution/social.js');
  const t = tagLinks('New hat https://store.example.com/p/hat', 'dist-9', 'linkedin');
  assert.match(t, /utm_source=chandra/); assert.match(t, /utm_medium=linkedin/); assert.match(t, /utm_campaign=dist-9/);
  assert.equal(tagLinks('see https://a.com/?utm_source=me', 'd', 'linkedin'), 'see https://a.com/?utm_source=me');
  const long = 'x'.repeat(270) + ' https://a.com/';
  assert.equal(tagLinks(long, 'dist-1', 'x'), long, 'untagged when the tag would pass the 280 limit');
});
