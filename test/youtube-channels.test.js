// Watched channels for the Outlier Board without an API key: page + RSS, judged against subscribers and against
// the channel's own typical views.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCount, channelUrl, parseChannelPage, parseFeed, judgeVideos, MEDIAN_MULTIPLE } from '../server/youtube/channels.js';

test('counts and channel addresses', () => {
  assert.equal(parseCount('341K'), 341000);
  assert.equal(parseCount('1.2M subscribers'), 1200000);
  assert.equal(parseCount('12,345'), 12345);
  assert.equal(channelUrl('@Dankieft'), 'https://www.youtube.com/@Dankieft');
  assert.equal(channelUrl('https://www.youtube.com/@Dankieft/videos'), 'https://www.youtube.com/@Dankieft');
  assert.equal(channelUrl('youtube.com/channel/UCdNj_PP__5kKtjZabuEjbqA'), 'https://www.youtube.com/channel/UCdNj_PP__5kKtjZabuEjbqA');
  assert.equal(channelUrl('UCdNj_PP__5kKtjZabuEjbqA'), 'https://www.youtube.com/channel/UCdNj_PP__5kKtjZabuEjbqA');
  assert.equal(channelUrl('https://evil.example/@x'), null, 'only youtube.com');
  assert.equal(channelUrl('https://www.youtube.com/watch?v=abc'), null, 'a video is not a channel');
});

test('the channel page and the feed are read', () => {
  const page = '<meta property="og:title" content="Dan &amp; Co"> "externalId":"UCdNj_PP__5kKtjZabuEjbqA" "canonicalBaseUrl":"/@Dankieft" <span>341K subscribers</span>';
  assert.deepEqual(parseChannelPage(page), { id: 'UCdNj_PP__5kKtjZabuEjbqA', title: 'Dan & Co', handle: '@Dankieft', subscribersText: '341K subscribers', subscribers: 341000 });
  const xml = `<feed><entry><yt:videoId>AAAAAAAAAAA</yt:videoId><title>One &amp; two</title><link rel="alternate" href="https://www.youtube.com/shorts/AAAAAAAAAAA"/><published>2026-11-01T00:00:00+00:00</published><media:thumbnail url="https://i1.ytimg.com/vi/AAAAAAAAAAA/hqdefault.jpg"/><media:statistics views="1234"/></entry></feed>`;
  const [v] = parseFeed(xml);
  assert.equal(v.videoId, 'AAAAAAAAAAA'); assert.equal(v.title, 'One & two'); assert.equal(v.viewCount, 1234); assert.equal(v.isShort, true);
});

test('standouts: against subscribers, against the channel’s typical views, and never too young', () => {
  const now = Date.parse('2026-12-04T00:00:00Z'), day = 86400_000;
  const vid = (id, views, ageDays) => ({ videoId: id.padEnd(11, 'x'), title: id, viewCount: views, publishedAt: new Date(now - ageDays * day).toISOString() });
  const videos = [vid('a', 100_000, 10), vid('b', 120_000, 12), vid('c', 90_000, 14), vid('d', 110_000, 16), vid('hit', 600_000, 20), vid('new', 5, 0.2)];
  const j = judgeVideos(videos, 1_000_000, now);
  assert.equal(j.judged, 5, 'the 5-hour-old video is not judged');
  assert.equal(j.medianViews, 110_000);
  assert.deepEqual(j.standouts.map(s => s.title), ['hit'], 'a big channel’s standout found by its typical views');
  assert.match(j.standouts[0].why, /5\.5× this channel's typical views/);
  assert.ok(600_000 / 110_000 >= MEDIAN_MULTIPLE);
  const small = judgeVideos([vid('s1', 4000, 5), vid('s2', 300, 5)], 1000, now);
  assert.deepEqual(small.standouts.map(s => [s.title, s.outlierTier]), [['s1', 'mid']], 'a small channel’s video at 4× its subscribers; too few videos for a median');
});
