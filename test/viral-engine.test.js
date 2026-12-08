// Viral Engine wiring (Task 7): the radar runs the Viral Engine skin end to end into the draft outbox. Nothing posts:
// publish.post is a stub. Fake sources, a fake model pool and a fake pack maker; the data folder is the test scratch one.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { migrateWorkspaces } from '../server/db-migrate.js';

migrateWorkspaces();
const { db } = await import('../server/db.js');
const store = await import('../server/viral/store.js');
const { createRadar } = await import('../server/viral/radar.js');
const { installViralRoutes, startViralEngine, stopViralEngine } = await import('../server/viral/index.js');
const { registerCapability, getCapability } = await import('../server/skins/capabilities.js');
const { getReceipt, verifyReceipt } = await import('../server/fleet/receipts.js');
const { createToken, requireScopedApiAuth, apiScopeFor } = await import('../server/mcp/auth.js');

// Each test runs at its own clock, 12 h apart, so one test's signals never fall in another's window.
let epoch = Date.UTC(2026, 11, 7, 0, 0, 0);
const clock = () => { epoch += 12 * 3_600_000; const t = epoch; return () => t; };

const src = (name, items, { fail, delayMs = 0 } = {}) => {
  const s = {
    SOURCE_NAME: name, RATE: { minIntervalMs: 0 }, calls: 0,
    async fetchSignals({ triggers }) {
      s.calls++;
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      if (fail) throw fail;
      assert.ok(Array.isArray(triggers));
      return items.map((it, i) => ({ source: name, topicText: 'kites', title: it, url: `https://${name}.example/${encodeURIComponent(it)}/${i}`, metrics: { count: 3, score: 10 } }));
    },
  };
  return s;
};
const rateLimited = name => Object.assign(new Error(`${name} rate limited`), { rateLimited: true, source: name });
const pool = async () => '{"score": 0.95}';
function fakeMake() {
  const calls = [];
  const fn = async (topic, opts) => {
    calls.push({ topic, opts });
    const hook = `Here is the story: ${topic.label.toLowerCase()}`;
    const captions = Object.fromEntries((opts.platforms || []).map(p => [p, `${hook}. Read the sources.`]));
    return {
      hook, hooks: [hook], captions, notes: [],
      video: { path: `${opts.outDir}/x-9x16.mp4`, seconds: 15, ok: true, problems: [], checks: [{ name: 'text clears the safe zone', ok: true, hard: true }] },
      sources: topic.signals.map(s => s.url), sourceTitles: [topic.label, ...topic.signals.map(s => s.title)],
      topic: { key: topic.key, label: topic.label, score: topic.score },
    };
  };
  fn.calls = calls;
  return fn;
}
const settings = (over = {}) => () => ({ niche: 'kites', triggers: [{ kind: 'keyword', value: 'kites' }], threshold: 10, voice: 'plain, upbeat, no clickbait', ...over });
const autoRows = trend => db.prepare("SELECT * FROM distribution_runs WHERE mode = 'auto' AND trend = ?").all(trend);

after(() => { stopViralEngine(); });

test('one full cycle: two corroborating sources -> a draft row mode=auto with trend, score and a keyframe receipt', async () => {
  const now = clock();
  const make = fakeMake();
  const title = 'Tiny solar kite crosses the whole bay';
  const radar = createRadar({ sources: [src('hn-a', [title]), src('bsky-a', [title])], getSettings: settings(), makePack: make, pool, now });
  const cycle = await radar.scan();
  assert.equal(cycle.ok, true);
  assert.ok(cycle.topics >= 1);
  await radar.idle();
  assert.equal(make.calls.length, 1, `one pack made: ${JSON.stringify(radar.view().queue.done)}`);
  const rows = autoRows(title);
  assert.ok(rows.length >= 1, 'a draft row exists');
  for (const r of rows) {
    assert.equal(r.mode, 'auto');
    assert.equal(r.status, 'draft', 'never posted');
    assert.equal(typeof r.score, 'number');
    assert.ok(r.score >= 10);
    assert.ok(r.receipt_id, 'keyframe receipt id');
    assert.equal(getReceipt(r.receipt_id).kind, 'skin.keyframe');
    const c = JSON.parse(r.optimized_content);
    assert.equal(c.blocked, false);
    assert.equal(c.gatesPassed, true);
    assert.equal(JSON.parse(r.publish_result).posted, false);
    assert.equal(JSON.parse(r.publish_result).drafted, true, 'the publish stub ran and only drafted');
  }
  assert.deepEqual(rows.map(r => r.platform).sort(), ['bluesky', 'instagram', 'youtube']);
  // the radar view has topics with their score parts
  const view = radar.view();
  const t = view.topics.find(x => x.label === title);
  assert.ok(t && typeof t.parts.spread === 'number' && t.sources.length === 2);
});

test('a blocked-category topic ends as a draft flagged blocked and never reaches publish.post', async () => {
  const now = clock();
  const make = fakeMake();
  const title = 'Wildfires spread near the hillside kite festival';
  const radar = createRadar({ sources: [src('hn-b', [title]), src('bsky-b', [title])], getSettings: settings({ threshold: 0 }), makePack: make, pool, now });
  const real = getCapability('publish.post');
  let posts = 0;
  registerCapability('publish.post', async ctx => { posts++; return real(ctx); });
  await radar.scan();
  await radar.idle();
  const rows = autoRows(title);
  assert.ok(rows.length >= 1);
  for (const r of rows) {
    assert.equal(r.status, 'draft');
    const c = JSON.parse(r.optimized_content);
    assert.equal(c.blocked, true);
    assert.equal(c.category, 'tragedy/disaster');
    assert.equal(c.gatesPassed, false);
    assert.equal(JSON.parse(r.publish_result).posted, false);
    assert.equal(JSON.parse(r.publish_result).drafted, false);
  }
  assert.equal(posts, 0, 'publish.post never called');
  // fix round 1: the blocked draft still carries signed verdicts
  const rc = getReceipt(rows[0].receipt_id);
  assert.equal(rc.kind, 'skin.keyframe');
  const d = JSON.parse(rc.deliverable);   // the signed payload (bound by statement.deliverableSha256)
  assert.equal(d.beatId, 'judge.draft');
  assert.equal(d.outcome.category, 'tragedy/disaster');
  assert.equal(d.outcome.blocked, true);
  assert.deepEqual(d.verdicts.find(v => v.id === 'safe'), { id: 'safe', kind: 'rule', pass: false, blocked: true, category: 'tragedy/disaster' });
  assert.equal(verifyReceipt(rc.receipt, rc.deliverable).ok, true);
  assert.ok(rows.every(r => r.receipt_id === rows[0].receipt_id));
  assert.equal(make.calls.length, 1, 'a re-take cannot fix a blocked topic, so it is not re-made');
});

test('overlapping scan() calls run once (single flight)', async () => {
  const now = clock();
  const a = src('hn-c', ['Kite racing league opens its season'], { delayMs: 30 });
  const radar = createRadar({ sources: [a], getSettings: settings(), makePack: fakeMake(), pool, now });
  const [x, y] = await Promise.all([radar.scan(), radar.scan()]);
  assert.equal(a.calls, 1);
  assert.equal(x, y);
  await radar.idle();
});

test('a source answering 429 is backed off and does not stop the cycle', async () => {
  const now = clock();
  const title = 'Kite makers share a new folding frame design';
  const bad = src('rl-d', [], { fail: rateLimited('rl-d') });
  const radar = createRadar({ sources: [bad, src('hn-d', [title]), src('bsky-d', [title])], getSettings: settings(), makePack: fakeMake(), pool, now });
  const cycle = await radar.scan();
  assert.equal(cycle.ok, true);
  assert.equal(cycle.sources['rl-d'].rateLimited, true);
  assert.equal(store.sourceStatus('rl-d').status, 'rate_limited');
  await radar.idle();
  assert.ok(autoRows(title).length >= 1, 'the other sources still made a draft');
  await radar.scan();
  assert.equal(bad.calls, 1, 'skipped while backing off');
  assert.equal(radar.view().sources.find(s => s.source === 'rl-d').skipped, 'backoff');
});

test('YouTube runs only for the top 10 candidates, at most every 30 min', async () => {
  let t = clock()();
  const now = () => t;
  const titles = Array.from({ length: 12 }, (_, i) => `Zephyr${i} gadget${i} review${i}`); // 12 distinct stories
  const yt = { SOURCE_NAME: 'youtube', RATE: { minIntervalMs: 0 }, calls: [], async fetchSignals({ triggers }) { yt.calls.push(triggers); return []; } };
  const radar = createRadar({ sources: [src('hn-e', titles), yt], getSettings: settings({ threshold: 100 }), makePack: fakeMake(), pool, now, keys: { youtube: 'k' } });
  await radar.scan();
  assert.equal(yt.calls.length, 1);
  assert.equal(yt.calls[0].length, 10, 'top 10 candidates only');
  t += 5 * 60_000; await radar.scan();
  assert.equal(yt.calls.length, 1, 'not again within 30 min');
  t += 26 * 60_000; await radar.scan();
  assert.equal(yt.calls.length, 2);
  await radar.idle();
});

test('ensureViralTables creates tables and dedupes once per database handle; later calls run no DELETE', () => {
  store._resetViralTablesForTest();
  db.exec('DROP INDEX IF EXISTS idx_radar_signals_item');
  const seen = [];
  const exec = db.exec, prepare = db.prepare;
  db.exec = function (sql) { seen.push(String(sql)); return exec.call(this, sql); };
  db.prepare = function (sql) { seen.push(String(sql)); return prepare.call(this, sql); };
  try {
    store.ensureViralTables();
    const deletes = () => seen.filter(s => /DELETE\s+FROM\s+radar_signals/i.test(s)).length;
    assert.equal(deletes(), 1, 'the one-time dedupe ran before the unique index was built');
    seen.length = 0;
    store.ensureViralTables();
    store.saveSignals([{ source: 'once', topicText: 'x', title: 'x', url: 'https://once.example/x', metrics: {}, seenAt: 1 }]);
    store.signalsSince(0);
    assert.equal(deletes(), 0, 'no DELETE on later calls');
    assert.equal(seen.filter(s => /CREATE\s/i.test(s)).length, 0, 'no schema work on later calls');
    // a new process (guard reset) with the unique index already built still skips the dedupe scan
    store._resetViralTablesForTest();
    seen.length = 0;
    store.ensureViralTables();
    assert.equal(deletes(), 0, 'the unique index makes the dedupe unnecessary');
  } finally { db.exec = exec; db.prepare = prepare; }
});

test('distribution_runs gains mode, trend, score, receipt_id (additive)', () => {
  const cols = new Set(db.prepare('PRAGMA table_info(distribution_runs)').all().map(c => c.name));
  for (const c of ['mode', 'trend', 'score', 'receipt_id']) assert.ok(cols.has(c), c);
});

test('POST /api/viral/settings: run token 403, admin 200; GET routes read', async () => {
  assert.equal(apiScopeFor('POST', '/api/viral/settings'), 'admin');
  assert.equal(apiScopeFor('GET', '/api/viral/drafts'), 'read');
  process.env.CHANDRA_REQUIRE_API_AUTH = '1';
  const app = express();
  app.use(express.json());
  app.use('/api', requireScopedApiAuth());
  installViralRoutes(app);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const NAME = 'viral-engine-test';
  const run = createToken('viral-user', NAME, ['run']), admin = createToken('viral-user', NAME, ['admin']), read = createToken('viral-user', NAME, ['read']);
  const call = (method, path, token, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token.token}` }, body: body ? JSON.stringify(body) : undefined });
  try {
    const body = { niche: 'kites', triggers: [{ kind: 'keyword', value: 'kites' }, { kind: 'subreddit', value: 'kiteboarding' }], threshold: 75, voice: 'plain' };
    assert.equal((await call('POST', '/api/viral/settings', run, body)).status, 403);
    const ok = await call('POST', '/api/viral/settings', admin, body);
    assert.equal(ok.status, 200);
    const got = await (await call('GET', '/api/viral/settings', read)).json();
    assert.equal(got.threshold, 75);
    assert.equal(got.niche, 'kites');
    assert.equal(got.triggers.length, 2);
    assert.equal((await call('POST', '/api/viral/settings', admin, { ...body, threshold: 400 })).status, 400);
    assert.equal((await call('POST', '/api/viral/settings', admin, { ...body, triggers: [{ kind: 'shell', value: 'x' }] })).status, 400);
    const drafts = await call('GET', '/api/viral/drafts', read);
    assert.equal(drafts.status, 200);
    const d = await drafts.json();
    assert.ok(Array.isArray(d.drafts) && d.drafts.length >= 1);
    assert.ok(d.drafts.every(x => x.mode === 'auto' && x.status === 'draft'));
    const radar = await call('GET', '/api/viral/radar', read);
    assert.equal(radar.status, 200);
    const rv = await radar.json();
    assert.equal(rv.enabled, false);
    assert.ok(Array.isArray(rv.topics));
  } finally {
    db.prepare('DELETE FROM access_tokens WHERE name = ?').run(NAME);
    delete process.env.CHANDRA_REQUIRE_API_AUTH;
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  }
});

test('with CHANDRA_VIRAL unset no timer is started and nothing is fetched; with it set the 5 min radar starts', async () => {
  const timers = { set: [], cleared: [], setInterval(fn, ms) { const h = { fn, ms, unref() {} }; timers.set.push(h); return h; }, clearInterval(h) { timers.cleared.push(h); } };
  const off = startViralEngine({ env: {}, timers });
  assert.equal(off.started, false);
  assert.equal(timers.set.length, 0);
  const on = startViralEngine({ env: { CHANDRA_VIRAL: '1' }, timers, sources: [], getSettings: settings() });
  assert.equal(on.started, true);
  assert.equal(timers.set.length, 1);
  assert.equal(timers.set[0].ms, 300_000);
  await stopViralEngine();
  assert.equal(timers.cleared.length, 1);
});

test('capabilities: the skin names all resolve; radar.scan is network external; publish.post is a draft-only stub', async () => {
  const { createViralTools, registerViralCapabilities } = await import('../server/viral/index.js');
  const names = registerViralCapabilities({ sources: [], getSettings: settings() });
  for (const n of ['radar.scan', 'radar.score', 'make.trendPack', 'judge.corroborated', 'judge.blockedCategories', 'judge.novelty', 'media.checks', 'model.rubric', 'publish.post']) {
    assert.ok(names.includes(n), n);
    assert.equal(typeof getCapability(n), 'function', n);
  }
  const tools = createViralTools();
  assert.equal(tools.find(t => t.name === 'radar.scan').network, 'external');
  assert.ok(tools.filter(t => t.name !== 'radar.scan').every(t => t.network === 'local'));
  assert.deepEqual(await getCapability('publish.post')({}), { drafted: true });
  // the shipped skin validates against the registered capabilities and keeps the draft-only post rule
  const { loadSkin } = await import('../server/skins/schema.js');
  const { capabilityNames } = await import('../server/skins/capabilities.js');
  const skin = loadSkin(new URL('../skins/viral-engine.skin.json', import.meta.url), { capabilities: capabilityNames() });
  const post = skin.beats.find(b => b.id === 'post');
  assert.equal(post.when, 'score >= inputs.threshold && all_gates_passed && !category_blocked');
  assert.equal(post.else, 'draft');
});

// ── fix round 1 ──────────────────────────────────────────────────────────────────────────────────────────────────

test('novelty: a second topic whose hook repeats an earlier one fails judge.novelty and stays a draft', async () => {
  const now = clock();
  const hook = 'A calm look at what people are flying this week';
  const calls = [];
  const make = async (topic, opts) => { calls.push(topic.key); return { hook, hooks: [hook], captions: Object.fromEntries(opts.platforms.map(p => [p, hook])), notes: [],
    video: { path: 'v.mp4', ok: true, problems: [], checks: [] }, sources: [], sourceTitles: [topic.label, ...topic.signals.map(s => s.title)] }; };
  const t1 = 'Paper kite workshop fills the town library', t2 = 'Harbour wind festival adds night flights';
  const radar = createRadar({ sources: [src('hn-n', [t1, t2]), src('bsky-n', [t1, t2])], getSettings: settings(), makePack: make, pool, now });
  await radar.scan(); await radar.idle();
  const outcomes = [t1, t2].map(t => JSON.parse(autoRows(t)[0].optimized_content));
  const passed = outcomes.filter(o => o.gatesPassed), failed = outcomes.filter(o => !o.gatesPassed);
  assert.equal(passed.length, 1, 'the first hook is new');
  assert.equal(failed.length, 1, 'the repeat is caught');
  const orig = failed[0].verdicts.find(v => v.id === 'original');
  assert.equal(orig.pass, false);
  assert.match(orig.reasons.join(' '), /too close to existing posts/);
  assert.equal(failed[0].outcome, 'draft');
});

test('markSource honours Retry-After when longer than the doubling (capped at 60 min)', () => {
  const T = 5_000_000;
  const e = Object.assign(new Error('429'), { rateLimited: true, retryAfterMs: 600_000 });
  assert.equal(store.markSource('ra-a', { ok: false, error: e, now: T }).backoffUntil - T, 600_000);
  assert.equal(store.markSource('ra-b', { ok: false, error: Object.assign(new Error('429'), { retryAfterMs: 1_000 }), now: T }).backoffUntil - T, 60_000, 'a shorter Retry-After keeps the doubling');
  assert.equal(store.markSource('ra-c', { ok: false, error: Object.assign(new Error('429'), { retryAfterMs: 9e9 }), now: T }).backoffUntil - T, 3_600_000, 'capped');
});

test('radar.scan outside the radar run refuses with a named error, so runSkin cannot bypass the queue', async () => {
  createRadar({ sources: [], getSettings: settings(), makePack: fakeMake(), pool, now: clock() });
  await assert.rejects(getCapability('radar.scan')({}), /radar\.scan is radar-only/);
  const { runSkin } = await import('../server/skins/runtime.js');
  const { loadSkin } = await import('../server/skins/schema.js');
  const r = await runSkin(loadSkin(new URL('../skins/viral-engine.skin.json', import.meta.url)), { threshold: 0 });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /radar\.scan is radar-only/);
});

test('YouTube has a daily unit budget (100 per search, resets at UTC midnight) shown in the radar view', async () => {
  let t = Date.UTC(2031, 0, 1, 1, 0, 0);
  const now = () => t;
  const titles = Array.from({ length: 12 }, (_, i) => `Quasar${i} widget${i} report${i}`);
  const yt = { SOURCE_NAME: 'youtube', RATE: { minIntervalMs: 0 }, calls: [], async fetchSignals({ triggers }) { yt.calls.push(triggers.length); return []; } };
  // fresh items every poll, so the candidates stay inside the recent window
  let poll = 0;
  const fresh = { SOURCE_NAME: 'hn-q', RATE: { minIntervalMs: 0 }, async fetchSignals() { poll++; return titles.map((x, i) => ({ source: 'hn-q', topicText: 'q', title: x, url: `https://q.example/${poll}/${i}`, metrics: {} })); } };
  const radar = createRadar({ sources: [fresh, yt], getSettings: settings({ threshold: 100 }), makePack: fakeMake(), pool, now, keys: { youtube: 'k' }, youtubeDailyUnits: 2_500 });
  await radar.scan();
  assert.deepEqual(radar.view().youtube, { dailyUnits: 2_500, used: 1_000, remaining: 1_500, unitsPerSearch: 100, resetsAt: Date.UTC(2031, 0, 2) });
  t += 31 * 60_000; await radar.scan();
  t += 31 * 60_000; await radar.scan();
  assert.deepEqual(yt.calls, [10, 10, 5], 'the last call only gets what is left');
  t += 31 * 60_000; const c = await radar.scan();
  assert.deepEqual(yt.calls, [10, 10, 5]);
  assert.equal(c.sources.youtube.skipped, 'daily quota');
  assert.equal(radar.view().youtube.remaining, 0);
  t = Date.UTC(2031, 0, 2, 0, 5); await radar.scan();
  assert.deepEqual(yt.calls, [10, 10, 5, 10], 'a new UTC day has a new budget');
  await radar.idle();
  // GET /api/viral/radar shows the remaining budget
  const routes = await import('../server/viral/routes.js');
  const app = express(); routes.installViralRoutes(app, { getRadar: () => radar, enabled: () => true });
  const server = await new Promise(r => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
  try {
    const body = await (await fetch(`http://127.0.0.1:${server.address().port}/api/viral/radar`)).json();
    assert.equal(body.youtube.remaining, 1_500);
    assert.equal(body.youtube.dailyUnits, 2_500);
  } finally { server.closeAllConnections?.(); await new Promise(r => server.close(r)); }
});

test('each cycle prunes radar_signals older than 2x the baseline, in bounded slices, through the seen_at index', async () => {
  const now = clock(), t = now();
  const { BASELINE_MS } = await import('../server/viral/score.js');
  store.saveSignals([
    { source: 'prune', topicText: 'p', title: 'old one', url: 'https://prune.example/old1', metrics: {}, seenAt: t - 2 * BASELINE_MS - 60_000 },
    { source: 'prune', topicText: 'p', title: 'old two', url: 'https://prune.example/old2', metrics: {}, seenAt: t - 2 * BASELINE_MS - 120_000 },
    { source: 'prune', topicText: 'p', title: 'recent', url: 'https://prune.example/new', metrics: {}, seenAt: t - BASELINE_MS },
  ]);
  const radar = createRadar({ sources: [src('hn-p', ['Prune cycle story about kites'])], getSettings: settings({ threshold: 100 }), makePack: fakeMake(), pool, now });
  await radar.scan(); await radar.idle();
  const left = db.prepare("SELECT url FROM radar_signals WHERE source = 'prune'").all().map(r => r.url);
  assert.deepEqual(left, ['https://prune.example/new']);
  // bounded: one call deletes at most `limit` rows
  store.saveSignals([1, 2, 3].map(i => ({ source: 'prune2', topicText: 'p', title: `o${i}`, url: `https://prune.example/b${i}`, metrics: {}, seenAt: 10 + i })));
  assert.equal(store.pruneSignals(100, 2), 2);
  assert.equal(store.pruneSignals(100, 2), 1);
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM radar_signals WHERE seen_at < ? ORDER BY seen_at LIMIT ?').all(1, 5000).map(r => r.detail).join(' | ');
  assert.match(plan, /idx_radar_signals_seen/);
});

test('stop() resolves only after the cycle and the render in flight finish; nothing runs after it', async () => {
  const now = clock();
  const title = 'Slow render of the twin kite flight';
  let finished = false;
  const base = fakeMake();
  const make = async (topic, opts) => { await new Promise(r => setTimeout(r, 80)); const p = await base(topic, opts); finished = true; return p; };
  const a = src('hn-s', [title]), b = src('bsky-s', [title]);
  const radar = createRadar({ sources: [a, b], getSettings: settings(), makePack: make, pool, now });
  const { startRadar } = await import('../server/viral/radar.js');
  const timers = { setInterval: () => ({ unref() {} }), clearInterval() {} };
  const h = startRadar({ radar, timers });
  await radar.scan();
  assert.equal(finished, false, 'the render is still going');
  const stopped = h.stop();
  assert.ok(stopped instanceof Promise);
  await stopped;
  assert.equal(finished, true);
  assert.ok(autoRows(title).length >= 1, 'its drafts were written before stop resolved');
  await radar.scan();
  assert.equal(a.calls, 1, 'no polling after stop');
});

// ── cross-task fix: per-topic history (radar_topics) ─────────────────────────────────────────────────────────────
const topicRow = label => db.prepare('SELECT * FROM radar_topics WHERE label = ?').get(label);

test('radar_topics: a threshold crossing the queue throttled still has first_flag_at, and no draft', async () => {
  const now = clock();
  const t1 = 'Throttled pair kite story about glass lines', t2 = 'Second throttled harbour regatta for paper sails';
  const make = fakeMake();
  const radar = createRadar({ sources: [src('hn-t', [t1, t2]), src('bsky-t', [t1, t2])], getSettings: settings(), makePack: make, pool, now, maxPerHour: 1 });
  await radar.scan(); await radar.idle();
  assert.equal(make.calls.length, 1, 'the hourly cap let one through');
  const rows = [topicRow(t1), topicRow(t2)];
  assert.ok(rows.every(r => r && r.first_flag_at === now()), 'both crossed the threshold this cycle');
  const drafted = [t1, t2].filter(t => autoRows(t).length);
  assert.equal(drafted.length, 1, 'only one became a draft');
});

test('radar_topics: upserts keep first_seen_at and first_flag_at; last_seen_at and max_score move', async () => {
  let t = clock()();
  const t0 = t, now = () => t;
  const title = 'Stable history kite lantern parade';
  const radar = createRadar({ sources: [src('hn-u', [title]), src('bsky-u', [title])], getSettings: settings({ threshold: 100 }), makePack: fakeMake(), pool, now });
  await radar.scan();
  const a = topicRow(title);
  assert.equal(a.first_seen_at, t0);
  assert.equal(a.first_flag_at, null, 'not over 100');
  t += 5 * 60_000; await radar.scan();
  const b = topicRow(title);
  assert.equal(b.first_seen_at, t0);
  assert.equal(b.last_seen_at, t);
  assert.ok(b.max_score >= a.max_score);
  // a lower threshold flags it once; later cycles keep that first flag time
  const r2 = createRadar({ sources: [src('hn-u', [title]), src('bsky-u', [title])], getSettings: settings({ threshold: 1 }), makePack: fakeMake(), pool, now: () => t });
  const flagAt = t; await r2.scan();
  t += 5 * 60_000; await r2.scan();
  const c = topicRow(title);
  assert.equal(c.first_seen_at, t0);
  assert.equal(c.first_flag_at, flagAt);
  await radar.idle(); await r2.idle();
});

test('radar_topics: the 30-min YouTube turn records uploads; a saturated page is walked back with publishedBefore', async () => {
  let t = Date.UTC(2032, 0, 1, 1, 0, 0);
  const now = () => t;
  const title = 'Walkback rotor kite festival upload rush';
  const pages = [10, 3];
  const yt = { SOURCE_NAME: 'youtube', MAX_RESULTS: 10, RATE: { minIntervalMs: 0 }, asked: [],
    async fetchSignals({ triggers, onQuery }) {
      for (const tr of triggers) {
        yt.asked.push({ after: tr.after, before: tr.before });
        const n = pages.shift() ?? 0;
        const end = tr.before ?? t;
        const published = Array.from({ length: n }, (_, i) => end - (i + 1) * 60_000); // newest first
        onQuery({ q: tr.value, count: n, published });
      }
      return [];
    } };
  let poll = 0;
  const fresh = { SOURCE_NAME: 'hn-w', RATE: { minIntervalMs: 0 }, async fetchSignals() { poll++; return [{ source: 'hn-w', topicText: 'k', title, url: `https://w.example/${poll}`, metrics: {} }]; } };
  const radar = createRadar({ sources: [fresh, yt], getSettings: settings({ threshold: 100 }), makePack: fakeMake(), pool, now, keys: { youtube: 'k' } });
  const t0 = t;
  await radar.scan();
  let r = topicRow(title);
  assert.equal(r.peak_uploads, 10);
  assert.equal(r.saturated, 1);
  assert.equal(r.first_upload_at, t0 - 10 * 60_000);
  assert.equal(r.uploads_checked_at, t0);
  assert.equal(yt.asked[0].after, t0 - 24 * 3_600_000);
  assert.equal(yt.asked[0].before, undefined);
  t += 31 * 60_000; await radar.scan();
  assert.equal(yt.asked[1].before, t0 - 10 * 60_000, 'the narrower window asks only about uploads before the earliest seen');
  r = topicRow(title);
  assert.equal(r.peak_uploads, 13);
  assert.equal(r.saturated, 0, 'resolved: fewer than a full page before it');
  assert.equal(r.first_upload_at, t0 - 13 * 60_000);
  await radar.idle();
});

test('radar_topics prune is bounded, oldest first, through idx_radar_topics_last_seen', () => {
  const old = 1_000_000;
  store.saveTopicCycle([1, 2, 3].map(i => ({ key: `prune-old-${i}`, label: `old ${i}`, score: 1, firstSeen: old + i })), { now: old, threshold: 50 });
  store.saveTopicCycle([{ key: 'prune-new', label: 'new', score: 1 }], { now: old + 10 * 86_400_000, threshold: 50 });
  assert.equal(store.pruneTopics(old + 1, 2), 2);
  assert.equal(store.pruneTopics(old + 1, 2), 1);
  assert.equal(store.pruneTopics(old + 1, 2), 0);
  assert.ok(db.prepare("SELECT 1 FROM radar_topics WHERE topic_key = 'prune-new'").get());
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT rowid FROM radar_topics WHERE last_seen_at < ? ORDER BY last_seen_at LIMIT ?').all(1, 5000).map(r => r.detail).join(' | ');
  assert.match(plan, /idx_radar_topics_last_seen/);
});

test('with CHANDRA_VIRAL unset, starting up and installing the routes runs no SQL at all', () => {
  const seen = [];
  const exec = db.exec, prepare = db.prepare;
  db.exec = function (sql) { seen.push(String(sql)); return exec.call(this, sql); };
  db.prepare = function (sql) { seen.push(String(sql)); return prepare.call(this, sql); };
  try {
    const timers = { setInterval() { throw new Error('no timer may start'); }, clearInterval() {} };
    assert.equal(startViralEngine({ env: {}, timers }).started, false);
    installViralRoutes(express());
  } finally { db.exec = exec; db.prepare = prepare; }
  assert.deepEqual(seen, []);
});

// ── final review fixes: re-take reasons, notRun kept, cancel on stop, pack retention ──────────────────────────────
const { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, rmSync, symlinkSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { sweepPacks, packBase } = await import('../server/viral/pack-retention.js');
const { createOutbox } = await import('../server/distribution/scheduler.js');
const DAY = 86_400_000;
const scratch = name => mkdtempSync(join(tmpdir(), `${name}-`)); // the runner's per-run scratch (TEMP/TMP point into it)
const touch = (p, at) => { const s = at / 1000; utimesSync(p, s, s); };

test('a pool that never answers: the re-take gets the failed reasons, and notRun is kept in the draft and its signed keyframe', async () => {
  const now = clock();
  const make = fakeMake();
  const title = 'Quiet pool day for the canal kite club';
  const down = async () => { throw new Error('pool down'); };
  const radar = createRadar({ sources: [src('hn-p', [title]), src('bsky-p', [title])], getSettings: settings(), makePack: make, pool: down, now });
  await radar.scan(); await radar.idle();
  assert.equal(make.calls.length, 3, 'take 1 and two re-takes');
  assert.deepEqual(make.calls[0].opts.retryReasons, [], 'take 1 has no retry reasons');
  for (const c of make.calls.slice(1)) assert.match(c.opts.retryReasons.join(' '), /on-voice: model did not answer \(pool down\)/);
  const rows = autoRows(title);
  assert.ok(rows.length >= 1);
  const c = JSON.parse(rows[0].optimized_content);
  const ov = c.verdicts.find(v => v.id === 'on_voice');
  assert.equal(ov.pass, false); assert.equal(ov.notRun, true);
  for (const v of c.verdicts.filter(v => v.id !== 'on_voice')) assert.ok(!('notRun' in v), `${v.id}: notRun only when true`);
  const d = JSON.parse(getReceipt(rows[0].receipt_id).deliverable);
  assert.deepEqual(d.verdicts.find(v => v.id === 'on_voice'), { id: 'on_voice', kind: 'model', pass: false, notRun: true });
  assert.ok(!('notRun' in d.verdicts.find(v => v.id === 'real')), 'a gate that ran carries no notRun');
});

test('stop() during a slow render cancels it promptly; no draft is saved', async () => {
  const now = clock();
  const title = 'Endless render of the lantern kite parade';
  let sawCancel = false;
  const base = fakeMake();
  const make = async (topic, opts) => {
    assert.equal(typeof opts.isCancelled, 'function');
    for (let i = 0; i < 500; i++) { // 5 s if never cancelled
      if (opts.isCancelled()) { sawCancel = true; throw new Error('cancelled'); }
      await new Promise(r => setTimeout(r, 10));
    }
    return base(topic, opts);
  };
  const radar = createRadar({ sources: [src('hn-c', [title]), src('bsky-c', [title])], getSettings: settings(), makePack: make, pool, now });
  const { startRadar } = await import('../server/viral/radar.js');
  const h = startRadar({ radar, timers: { setInterval: () => ({ unref() {} }), clearInterval() {} } });
  await radar.scan();
  await new Promise(r => setTimeout(r, 30));
  const t0 = Date.now();
  await h.stop();
  assert.ok(Date.now() - t0 < 1000, `stop resolved in ${Date.now() - t0} ms`);
  assert.equal(sawCancel, true, 'the render saw isCancelled');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(autoRows(title).length, 0, 'no draft after stop');
  assert.equal(radar.view().queue.done.at(-1).status, 'failed');
});

test('pack retention (unit): age, keepMax, protected drafts, recent files, deletion cap, unknown names left alone', () => {
  const dir = scratch('packs');
  try {
    const T = Date.UTC(2026, 11, 20);
    const pack = (b, at, { lines = true } = {}) => {
      const files = [join(dir, `${b}-9x16.mp4`), join(dir, `${b}.srt`), join(dir, `${b}.vtt`)];
      for (const f of files) { writeFileSync(f, 'x'); touch(f, at); }
      if (lines) { const l = join(dir, `${b}-lines`); mkdirSync(l); writeFileSync(join(l, 'line-01.wav'), 'x'); touch(l, at); }
    };
    pack('pack-old-kite-0000000a', T - 5 * DAY);
    pack('pack-kept-kite-0000000b', T - 5 * DAY);          // old, but a recent draft points at it
    pack('pack-new-kite-0000000c', T - 1 * DAY);
    pack('pack-live-kite-0000000d', T - 10 * 60_000);       // a render may be writing it
    mkdirSync(join(dir, '.work-1a2b3c4d')); touch(join(dir, '.work-1a2b3c4d'), T - 4 * DAY);
    writeFileSync(join(dir, 'notes.txt'), 'x'); touch(join(dir, 'notes.txt'), T - 30 * DAY);
    assert.equal(packBase('pack-a-b-12345678-9x16-15s.mp4'), 'pack-a-b-12345678');
    assert.equal(packBase('pack-a-12345678-lines'), 'pack-a-12345678');
    assert.equal(packBase('notes.txt'), null);

    const r = sweepPacks({ dir, now: T, protect: [join(dir, 'pack-kept-kite-0000000b-9x16.mp4')], keepDays: 3, keepMax: 200 });
    assert.deepEqual(r.deleted.sort(), ['.work-1a2b3c4d', 'pack-old-kite-0000000a-9x16.mp4', 'pack-old-kite-0000000a-lines', 'pack-old-kite-0000000a.srt', 'pack-old-kite-0000000a.vtt'].sort());
    for (const b of ['pack-kept-kite-0000000b', 'pack-new-kite-0000000c', 'pack-live-kite-0000000d']) assert.ok(existsSync(join(dir, `${b}-9x16.mp4`)), b);
    assert.ok(existsSync(join(dir, 'notes.txt')), 'an unknown name is left alone');

    // keepMax: only the newest N stay (the live and protected ones are never counted out)
    const r2 = sweepPacks({ dir, now: T, protect: [join(dir, 'pack-kept-kite-0000000b-9x16.mp4')], keepDays: 3, keepMax: 1 });
    assert.ok(r2.deleted.includes('pack-new-kite-0000000c-9x16.mp4'), r2.deleted.join(','));
    assert.ok(existsSync(join(dir, 'pack-live-kite-0000000d-9x16.mp4')) && existsSync(join(dir, 'pack-kept-kite-0000000b-9x16.mp4')));

    // the cap: 30 old packs of 4 entries, cap 50 → 12 packs (48 entries) this sweep, oldest first, never part of one
    for (let i = 0; i < 30; i++) pack(`pack-bulk-${String(i).padStart(2, '0')}-${(0x10000000 + i).toString(16)}`, T - (10 + i) * DAY);
    const r3 = sweepPacks({ dir, now: T, protect: [], keepDays: 3, keepMax: 200, maxDeletes: 50 });
    assert.equal(r3.deleted.length, 48);
    assert.ok(r3.deleted.includes('pack-bulk-29-1000001d-9x16.mp4'), 'the oldest went first');
    assert.ok(!r3.deleted.some(n => n.startsWith('pack-bulk-00-')), 'the newest bulk pack waits for a later sweep');

    // drafts unreadable → nothing deleted
    assert.equal(sweepPacks({ dir, now: T, protect: null }).deleted.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pack retention never follows a link or leaves the packs folder', () => {
  const outside = scratch('outside'), dir = scratch('packs');
  try {
    const T = Date.UTC(2026, 11, 20);
    writeFileSync(join(outside, 'precious.wav'), 'x'); touch(join(outside, 'precious.wav'), T - 30 * DAY);
    let linked = true;
    try { symlinkSync(outside, join(dir, 'pack-evil-kite-0000000e-lines'), 'junction'); } catch { linked = false; }
    const r = sweepPacks({ dir, now: T, protect: [], keepDays: 3 });
    assert.ok(existsSync(join(outside, 'precious.wav')), 'the target of a link is untouched');
    if (linked) {
      assert.ok(r.skipped.includes('pack-evil-kite-0000000e-lines'));
      assert.equal(r.deleted.length, 0);
      // a packs folder that is itself a link is refused
      const via = join(outside, 'via');
      symlinkSync(dir, via, 'junction');
      const r2 = sweepPacks({ dir: via, now: T, protect: [] });
      assert.match(r2.reason, /link/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('each radar cycle sweeps the packs folder; a pack a recent draft points at survives, an old unreferenced one goes', async () => {
  const dir = scratch('radar-packs');
  try {
    let t = Date.UTC(2027, 0, 5);
    const now = () => t;
    const ob = createOutbox({ now });
    const title = 'Retained kite pack from the dune race';
    const b = 'pack-dune-kite-0abc1234';
    const make = async (topic, opts) => {
      assert.equal(opts.outDir, dir);
      const video = join(dir, `${b}-9x16.mp4`);
      writeFileSync(video, 'x'); mkdirSync(join(dir, `${b}-lines`), { recursive: true });
      return { ...(await fakeMake()(topic, opts)), video: { path: video, seconds: 15, ok: true, problems: [], checks: [] } };
    };
    const radar = createRadar({ sources: [src('hn-r', [title]), src('bsky-r', [title])], getSettings: settings(), makePack: make, pool, now, outbox: () => ob, outDir: dir });
    await radar.scan(); await radar.idle();
    assert.ok(autoRows(title).length >= 1);
    // the referenced pack's files are old on disk; an unreferenced old pack sits beside it
    for (const n of [`${b}-9x16.mp4`, `${b}-lines`]) touch(join(dir, n), t - 5 * DAY);
    const old = join(dir, 'pack-gone-kite-0def5678-9x16.mp4'); writeFileSync(old, 'x'); touch(old, t - 5 * DAY);
    t += 2 * 3_600_000;
    await radar.scan(); await radar.idle();
    assert.ok(!existsSync(old), 'the unreferenced old pack is deleted');
    assert.ok(existsSync(join(dir, `${b}-9x16.mp4`)), 'the pack a draft from the last 3 days points at stays');
    assert.equal(radar.view().packSweep.deleted, 1);
    await radar.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
