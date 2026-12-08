// Radar sources map recorded fixtures to Signals via an injected fetch; 429 -> { rateLimited: true }; store backoff.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { migrateWorkspaces } from '../server/db-migrate.js';

migrateWorkspaces();
const fx = n => readFileSync(new URL(`./fixtures/viral/${n}`, import.meta.url), 'utf8');
const resp = (text, status = 200, headers = {}) => ({ status, ok: status >= 200 && status < 300, text, headers });
const fakeFetch = routes => { const calls = []; const f = async (url, opts = {}) => { calls.push({ url, opts }); for (const [k, v] of routes) if (url.includes(k)) return typeof v === 'function' ? v(url, opts) : v; return resp('', 404); }; f.calls = calls; return f; };
const SINCE = 1764000000000;
const kw = [{ type: 'keyword', value: 'short form video' }];
const mods = ['hn', 'bluesky', 'reddit', 'rss', 'google-trends', 'youtube'];

test('every source exports SOURCE_NAME, RATE and fetchSignals', async () => {
  for (const m of mods) {
    const s = await import(`../server/viral/sources/${m}.js`);
    assert.equal(typeof s.SOURCE_NAME, 'string'); assert.ok(s.RATE.minIntervalMs > 0); assert.equal(typeof s.fetchSignals, 'function');
  }
});

test('hn maps Algolia hits', async () => {
  const { fetchSignals } = await import('../server/viral/sources/hn.js');
  const f = fakeFetch([['hn.algolia.com', resp(fx('hn.json'))]]);
  const out = await fetchSignals({ triggers: kw, since: SINCE, fetch: f });
  assert.equal(out.length, 2);
  assert.match(f.calls[0].url, /search_by_date\?query=short%20form%20video/);
  assert.deepEqual([out[0].source, out[0].topicText, out[0].title, out[0].url], ['hn', 'short form video', 'Show HN: A tiny WASM video editor', 'https://example.com/wasm-editor']);
  assert.equal(out[0].metrics.score, 240); assert.equal(out[0].metrics.count, 88); assert.equal(out[0].metrics.published, 1765000000000);
  assert.equal(out[1].url, 'https://news.ycombinator.com/item?id=102');
});

test('bluesky maps searchPosts', async () => {
  const { fetchSignals } = await import('../server/viral/sources/bluesky.js');
  const f = fakeFetch([['searchPosts', resp(fx('bluesky.json'))]]);
  const out = await fetchSignals({ triggers: kw, since: SINCE, fetch: f });
  assert.equal(out.length, 1);
  assert.match(f.calls[0].url, /public\.api\.bsky\.app\/xrpc\/app\.bsky\.feed\.searchPosts\?q=short%20form%20video/);
  assert.equal(out[0].url, 'https://bsky.app/profile/alice.bsky.social/post/3kxyz');
  assert.equal(out[0].metrics.score, 40); assert.equal(out[0].metrics.count, 15);
  assert.equal(out[0].metrics.published, Date.parse('2026-12-07T10:00:00.000Z'));
});

test('reddit uses app-only OAuth then /rising; keys never leak into signals', async () => {
  const { fetchSignals } = await import('../server/viral/sources/reddit.js');
  const f = fakeFetch([['access_token', resp(fx('reddit-token.json'))], ['/r/videoediting/rising', resp(fx('reddit.json'))]]);
  const keys = { reddit: { clientId: 'cid', clientSecret: 'SECRET-xyz' } };
  const out = await fetchSignals({ triggers: [{ type: 'subreddit', value: 'r/videoediting' }], since: SINCE, fetch: f, keys });
  assert.equal(out.length, 1);
  assert.equal(f.calls[0].opts.method, 'POST');
  assert.equal(f.calls[1].opts.headers.authorization, 'Bearer tok-abc');
  assert.equal(out[0].url, 'https://www.reddit.com/r/videoediting/comments/r1/this_editing_trick/');
  assert.equal(out[0].metrics.score, 900);
  assert.ok(!JSON.stringify(out).includes('SECRET-xyz') && !JSON.stringify(out).includes('tok-abc'));
  assert.deepEqual(await fetchSignals({ triggers: [{ type: 'subreddit', value: 'x' }], since: SINCE, fetch: f, keys: {} }), []);
});

test('rss parses RSS 2.0 (CDATA, entities) and Atom', async () => {
  const { fetchSignals, parseFeed } = await import('../server/viral/sources/rss.js');
  assert.equal(parseFeed(fx('rss.xml'))[0].title, 'Big & bold launch');
  const f = fakeFetch([['a.example/rss', resp(fx('rss.xml'))], ['b.example/atom', resp(fx('atom.xml'))]]);
  const out = await fetchSignals({ triggers: [{ type: 'feed', value: 'https://a.example/rss' }, { type: 'feed', value: 'https://b.example/atom' }], since: SINCE, fetch: f });
  assert.deepEqual(out.map(s => s.title), ['Big & bold launch', 'Second story', 'Atom entry']);
  assert.equal(out[2].url, 'https://example.com/atom1');
  assert.equal(out[0].metrics.published, Date.parse('Mon, 07 Dec 2026 10:00:00 GMT'));
});

test('google-trends maps daily trends and degrades to []', async () => {
  const { fetchSignals } = await import('../server/viral/sources/google-trends.js');
  const ok = await fetchSignals({ triggers: [], since: SINCE, fetch: fakeFetch([['dailytrends', resp(fx('trends.txt'))]]) });
  assert.deepEqual(ok.map(s => [s.title, s.metrics.count]), [['Short form video', 200000], ['Other thing', 5000]]);
  assert.deepEqual(await fetchSignals({ triggers: [], since: SINCE, fetch: fakeFetch([['dailytrends', resp('<html>', 500)]]) }), []);
  assert.deepEqual(await fetchSignals({ triggers: [], since: SINCE, fetch: fakeFetch([['dailytrends', resp('not json')]]) }), []);
  assert.deepEqual(await fetchSignals({ triggers: [], since: SINCE, fetch: async () => { throw new Error('boom'); } }), []);
});

test('youtube search.list needs a key, orders by date, hides the key', async () => {
  const { fetchSignals } = await import('../server/viral/sources/youtube.js');
  const f = fakeFetch([['youtube/v3/search', resp(fx('youtube.json'))]]);
  assert.deepEqual(await fetchSignals({ triggers: kw, since: SINCE, fetch: f, keys: {} }), []);
  const out = await fetchSignals({ triggers: kw, since: SINCE, fetch: f, keys: { youtube: 'KEY123' } });
  assert.match(f.calls[0].url, /order=date/); assert.match(f.calls[0].url, /publishedAfter=/);
  assert.equal(out[0].url, 'https://www.youtube.com/watch?v=vid1');
  assert.ok(!JSON.stringify(out).includes('KEY123'));
  const bad = fakeFetch([['youtube/v3/search', resp('', 500)]]);
  await assert.rejects(() => fetchSignals({ triggers: kw, since: SINCE, fetch: bad, keys: { youtube: 'KEY123' } }), e => !String(e.message).includes('KEY123'));
});

test('429 makes every source reject with { rateLimited: true }', async () => {
  const f = async () => resp('', 429, { 'retry-after': '30' });
  const cfg = { triggers: [...kw, { type: 'subreddit', value: 'x' }, { type: 'feed', value: 'https://a.example/rss' }], since: SINCE, fetch: f, keys: { reddit: { clientId: 'a', clientSecret: 'b' }, youtube: 'k' } };
  for (const m of mods) {
    const { fetchSignals } = await import(`../server/viral/sources/${m}.js`);
    await assert.rejects(() => fetchSignals(cfg), { rateLimited: true }, m);
  }
});

test('store saves and reads signals; markSource backs off 1m, 2m, 4m ... cap 60m, ok resets', async () => {
  const { ensureViralTables, saveSignals, signalsSince, markSource, sourceStatus } = await import('../server/viral/store.js');
  ensureViralTables(); ensureViralTables();
  const now = Date.now();
  saveSignals([{ source: 'hn', topicText: 'Short-Form Video!', title: 't', url: 'u', metrics: { score: 3, published: 1 }, seenAt: now }]);
  const got = signalsSince(now - 1000).filter(s => s.title === 't');
  assert.equal(got.length, 1); assert.equal(got[0].topicKey, 'short form video'); assert.equal(got[0].metrics.score, 3);
  assert.equal(signalsSince(now + 10_000).length, 0);

  const T = 1_000_000;
  const gaps = [];
  for (let i = 0; i < 9; i++) gaps.push(markSource('hn-bo', { ok: false, error: Object.assign(new Error('rate'), { rateLimited: true }), now: T }).backoffUntil - T);
  assert.deepEqual(gaps.slice(0, 4), [60_000, 120_000, 240_000, 480_000]);
  assert.equal(gaps[8], 3_600_000); assert.equal(gaps[7], 3_600_000);
  assert.equal(sourceStatus('hn-bo').status, 'rate_limited');
  markSource('hn-bo', { ok: true, now: T });
  const s = sourceStatus('hn-bo');
  assert.equal(s.status, 'ok'); assert.equal(s.backoff_until, 0); assert.equal(s.last_ok, T);
  assert.equal(markSource('hn-bo', { ok: false, error: 'x', now: T }).backoffUntil - T, 60_000);
});

test('saveSignals dedupes on (source, url): one row, first seen_at, latest metrics', async () => {
  const { saveSignals, signalsSince } = await import('../server/viral/store.js');
  const t = Date.now();
  const item = (score, seenAt) => ({ source: 'hn', topicText: 'dedupe topic', title: 'dd', url: 'https://example.com/dd', metrics: { score, published: 5 }, seenAt });
  saveSignals([item(10, t)]); saveSignals([item(50, t + 5000)]);
  const rows = signalsSince(t - 1).filter(s => s.url === 'https://example.com/dd');
  assert.equal(rows.length, 1); assert.equal(rows[0].metrics.score, 50); assert.equal(rows[0].seenAt, t);
});

test('rss items without a date are unknown, not new: recorded once at first sight, never re-emitted as fresh', async () => {
  const { fetchSignals, parseFeed } = await import('../server/viral/sources/rss.js');
  const { saveSignals, signalsSince } = await import('../server/viral/store.js');
  const xml = '<rss><channel><item><title>Undated post</title><link>https://u.example/p1</link></item></channel></rss>';
  assert.equal(parseFeed(xml)[0].published, null);
  const f = async () => resp(xml);
  const cfg = { triggers: [{ type: 'feed', value: 'https://u.example/rss' }], since: Date.now(), fetch: f };
  const t = Date.now();
  const first = await fetchSignals(cfg);
  assert.equal(first.length, 1); assert.equal(first[0].metrics.published, null);
  first[0].seenAt = t; saveSignals(first);
  const again = await fetchSignals(cfg); again[0].seenAt = t + 60_000; saveSignals(again);
  const rows = signalsSince(t - 1).filter(s => s.url === 'https://u.example/p1');
  assert.equal(rows.length, 1); assert.equal(rows[0].seenAt, t); assert.equal(rows[0].metrics.published, t);
});
