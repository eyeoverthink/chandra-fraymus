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
const { getReceipt } = await import('../server/fleet/receipts.js');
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

test('with CHANDRA_VIRAL unset no timer is started and nothing is fetched; with it set the 5 min radar starts', () => {
  const timers = { set: [], cleared: [], setInterval(fn, ms) { const h = { fn, ms, unref() {} }; timers.set.push(h); return h; }, clearInterval(h) { timers.cleared.push(h); } };
  const off = startViralEngine({ env: {}, timers });
  assert.equal(off.started, false);
  assert.equal(timers.set.length, 0);
  const on = startViralEngine({ env: { CHANDRA_VIRAL: '1' }, timers, sources: [], getSettings: settings() });
  assert.equal(on.started, true);
  assert.equal(timers.set.length, 1);
  assert.equal(timers.set[0].ms, 300_000);
  stopViralEngine();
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
