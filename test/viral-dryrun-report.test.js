// Task 8: the 72-hour dry-run report. A synthetic database with known timestamps, a fake YouTube function that counts
// its calls, and no network. The database lives under F:/Claude-Work/viral-dryrun (never a temp folder) and is removed after.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { buildReport, formatReport, median, MAX_UNITS, SEARCH_UNITS } from '../scripts/viral-dryrun-report.mjs';

const ROOT = 'F:/Claude-Work/viral-dryrun';
const RUN = join(ROOT, `test-${process.pid}-${Date.now()}`);
mkdirSync(RUN, { recursive: true });
after(() => { try { rmSync(RUN, { recursive: true, force: true }); } catch { /* best effort */ } });

const H = 3_600_000, MIN = 60_000;
const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
let n = 0;

function makeDb(name, { drafts = [], signals = [], quotaUsed = 0, threshold = 80 } = {}) {
  const path = join(RUN, `${name}-${++n}.db`);
  const d = new Database(path);
  d.pragma('journal_mode = WAL');
  d.exec(`
CREATE TABLE radar_signals (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, topic_key TEXT NOT NULL, title TEXT, url TEXT, metrics TEXT, seen_at INTEGER NOT NULL);
CREATE INDEX idx_radar_signals_seen ON radar_signals(seen_at DESC);
CREATE TABLE radar_quota (source TEXT NOT NULL, day INTEGER NOT NULL, units INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (source, day));
CREATE TABLE viral_settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE distribution_runs (id TEXT PRIMARY KEY, creation_run_id TEXT, platform TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', optimized_content TEXT, publish_result TEXT, engagement TEXT, created_at INTEGER NOT NULL, published_at INTEGER, last_checked_at INTEGER, mode TEXT, trend TEXT, score REAL, receipt_id TEXT);
CREATE INDEX idx_distrun_created ON distribution_runs(created_at DESC);`);
  d.prepare('INSERT INTO viral_settings (id, json, updated_at) VALUES (1, ?, ?)').run(JSON.stringify({ threshold }), NOW);
  if (quotaUsed) d.prepare('INSERT INTO radar_quota (source, day, units) VALUES (?, ?, ?)').run('youtube', Math.floor(NOW / 86_400_000), quotaUsed);
  const insS = d.prepare('INSERT INTO radar_signals (source, topic_key, title, url, metrics, seen_at) VALUES (?, ?, ?, ?, ?, ?)');
  for (const s of signals) insS.run(s.source, '', s.title, s.url, '{}', s.at);
  const insD = d.prepare(`INSERT INTO distribution_runs (id, platform, status, optimized_content, created_at, mode, trend, score, receipt_id) VALUES (?, ?, 'draft', ?, ?, 'auto', ?, ?, ?)`);
  drafts.forEach((x, i) => insD.run(`d${n}_${i}`, x.platform || 'youtube', JSON.stringify(x.content || { verdicts: [], blocked: false, category: null }), x.at, x.trend, x.score, x.receipt ?? `r${n}_${i}`));
  d.pragma('wal_checkpoint(TRUNCATE)');
  d.close();
  return path;
}

// A fake YouTube search: uploads (minutes after `base`) per query text. Counts calls.
function fakeYoutube(table) {
  const f = async (url) => {
    f.calls++;
    const q = new URL(url).searchParams.get('q');
    const rows = table[q] || [];
    const items = rows.map((t, i) => ({ id: { videoId: `v${i}` }, snippet: { title: `${q} ${i}`, publishedAt: new Date(t).toISOString() } }));
    return { ok: true, status: 200, text: JSON.stringify({ items }) };
  };
  f.calls = 0;
  return f;
}
const uploads = (base, offsets) => offsets.map(m => base + m * MIN);

test('median: odd, even, empty', () => {
  assert.equal(median([30, 90, 50]), 50);
  assert.equal(median([30, 50, 90, 110]), 70);
  assert.equal(median([]), null);
});

test('leads 30, 50, 90 give median 50; a never-peaked high-score topic is a false alarm', async () => {
  const flagA = NOW - 60 * H, flagB = NOW - 58 * H, flagC = NOW - 56 * H, flagD = NOW - 55 * H;
  const dbPath = makeDb('leads', { drafts: [
    { trend: 'Zephyr rocket recycling', at: flagA, score: 85 },
    { trend: 'Quokka marathon record', at: flagB, score: 82 },
    { trend: 'Lumen battery breakthrough', at: flagC, score: 91 },
    { trend: 'Narwhal tuba festival', at: flagD, score: 90 },
  ] });
  const yt = fakeYoutube({
    'Zephyr rocket recycling': uploads(flagA, [30, 40, 50, 60, 70, 80]),
    'Quokka marathon record': uploads(flagB, [50, 55, 60, 70, 90]),
    'Lumen battery breakthrough': uploads(flagC, [90, 100, 110, 120, 130]),
    'Narwhal tuba festival': uploads(flagD, [20, 600]),
  });
  const r = await buildReport({ dbPath, hours: 72, now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(r.threshold, 80);
  assert.equal(r.flagged, 4);
  assert.equal(r.peaked, 3);
  assert.equal(r.flaggedBefore, 3);
  assert.deepEqual([...r.leadsMinutes].sort((a, b) => a - b), [30, 50, 90]);
  assert.equal(r.medianLeadMinutes, 50);
  assert.equal(r.falseAlarms, 1);
  assert.equal(r.falseAlarmTopics[0].label, 'Narwhal tuba festival');
  assert.equal(yt.calls, 4);
  assert.match(formatReport(r), /median lead/i);
});

test('non-positive leads are reported separately and are not "flagged before"', async () => {
  const flag = NOW - 60 * H;
  const dbPath = makeDb('neg', { drafts: [{ trend: 'Plover satellite arrays', at: flag, score: 88 }] });
  const yt = fakeYoutube({ 'Plover satellite arrays': uploads(flag, [-45, -30, -10, 0, 20]) });
  const r = await buildReport({ dbPath, now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(r.peaked, 1);
  assert.equal(r.flaggedBefore, 0);
  assert.deepEqual(r.leadsMinutes, []);
  assert.deepEqual(r.nonPositiveLeadsMinutes, [-45]);
  assert.equal(r.medianLeadMinutes, null);
});

test('without --youtube nothing is fetched and peak data is null with a note', async () => {
  const dbPath = makeDb('nofetch', { drafts: [{ trend: 'Plover satellite arrays', at: NOW - 60 * H, score: 88 }] });
  const yt = fakeYoutube({});
  const r = await buildReport({ dbPath, now: NOW, fetch: yt, key: 'k' });
  assert.equal(yt.calls, 0);
  assert.equal(r.peaked, null);
  assert.equal(r.flaggedBefore, null);
  assert.equal(r.medianLeadMinutes, null);
  assert.equal(r.falseAlarms, null);
  assert.equal(r.flagged, 1);
  assert.ok(r.notes.some(x => /unavailable/i.test(x) && /--youtube/.test(x)));
});

test('the 1,000-unit cap: 12 candidate topics make at most 10 searches', async () => {
  const words = ['aurora', 'basalt', 'cobalt', 'dune', 'ember', 'fjord', 'garnet', 'harbor', 'ivory', 'jasper', 'kelp', 'lagoon'];
  const drafts = words.map((w, i) => ({ trend: `${w} cinder`, at: NOW - 60 * H + i * MIN, score: 95 - i }));
  const dbPath = makeDb('cap', { drafts });
  const yt = fakeYoutube({});
  const r = await buildReport({ dbPath, now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(MAX_UNITS, 1000);
  assert.equal(SEARCH_UNITS, 100);
  assert.ok(yt.calls <= 10, `calls ${yt.calls}`);
  assert.equal(yt.calls, 10);
  assert.equal(r.youtube.searches, 10);
  assert.equal(r.youtube.units, 1000);
  assert.equal(r.unchecked, 2);
  // topics never searched are not counted as false alarms
  assert.equal(r.falseAlarms, 10);
});

test('the report cannot starve the live radar: a low remaining daily budget limits the searches', async () => {
  const drafts = ['aurora', 'basalt', 'cobalt', 'dune'].map((w, i) => ({ trend: `${w} cinder`, at: NOW - 60 * H + i * MIN, score: 90 }));
  const dbPath = makeDb('quota', { drafts, quotaUsed: 8_750 }); // 250 left = 2 searches
  const yt = fakeYoutube({});
  const r = await buildReport({ dbPath, now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(yt.calls, 2);
  assert.equal(r.youtube.budgetRemainingBefore, 250);
  const none = await buildReport({ dbPath: makeDb('quota0', { drafts, quotaUsed: 8_950 }), now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(yt.calls, 2);
  assert.equal(none.youtube.searches, 0);
  assert.ok(none.notes.some(x => /budget/i.test(x)));
});

test('--youtube without an API key fetches nothing', async () => {
  const dbPath = makeDb('nokey', { drafts: [{ trend: 'Plover satellite arrays', at: NOW - 60 * H, score: 88 }] });
  const yt = fakeYoutube({});
  const r = await buildReport({ dbPath, now: NOW, youtube: true, fetch: yt, key: '' });
  assert.equal(yt.calls, 0);
  assert.equal(r.peaked, null);
  assert.ok(r.notes.some(x => /key/i.test(x)));
});

test('read-only: the database file is unchanged by a run', async () => {
  const dbPath = makeDb('ro', { drafts: [{ trend: 'Plover satellite arrays', at: NOW - 60 * H, score: 88 }],
    signals: [{ source: 'hn', title: 'Plover satellite arrays go up', url: 'https://hn/1', at: NOW - 3 * H }] });
  await new Promise(r => setTimeout(r, 30));
  const before = statSync(dbPath);
  await buildReport({ dbPath, now: NOW, youtube: true, fetch: fakeYoutube({}), key: 'k' });
  await buildReport({ dbPath, now: NOW });
  const after = statSync(dbPath);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
  assert.ok(!existsSync(`${dbPath}-wal`) || statSync(`${dbPath}-wal`).size === 0);
  // a missing database is an error, never created
  await assert.rejects(() => buildReport({ dbPath: join(RUN, 'nope.db'), now: NOW }));
  assert.ok(!existsSync(join(RUN, 'nope.db')));
});

test('gate pass rates, blocked counts and draft counts', async () => {
  const run = (verdicts, extra = {}) => ({ content: { verdicts, blocked: false, category: null, ...extra } });
  const v = (id, pass) => ({ id, kind: 'rule', pass });
  const at = NOW - 10 * H;
  const dbPath = makeDb('gates', { drafts: [
    { trend: 'Aurora lens', at, score: 60, receipt: 'ra', ...run([v('corroborated', true), v('novelty', true)]) },
    { trend: 'Aurora lens', at: at + 1, platform: 'bluesky', score: 60, receipt: 'ra', ...run([v('corroborated', true), v('novelty', true)]) }, // same run, second platform
    { trend: 'Basalt flood', at: at + MIN, score: 60, receipt: 'rb', ...run([v('corroborated', true), v('novelty', false)]) },
    { trend: 'Cobalt trial', at: at + 2 * MIN, score: 60, receipt: 'rc', ...run([v('corroborated', false), v('blocked', false)], { blocked: true, category: 'health' }) },
    { trend: 'Dune fire', at: at + 3 * MIN, score: 60, receipt: 'rd', ...run([v('corroborated', true), v('blocked', false)], { blocked: true, category: 'tragedy' }) },
    { trend: 'Ember crash', at: at + 4 * MIN, score: 60, receipt: 're', ...run([v('corroborated', true), v('blocked', false)], { blocked: true, category: 'health' }) },
    { trend: 'Old news', at: NOW - 100 * H, score: 99, receipt: 'rold', ...run([v('corroborated', false)]) }, // outside the window
  ] });
  const r = await buildReport({ dbPath, now: NOW });
  assert.equal(r.drafts, 6);
  assert.equal(r.draftRuns, 5);
  assert.deepEqual(r.gates.corroborated, { runs: 5, passes: 4, passRate: 0.8 });
  assert.deepEqual(r.gates.novelty, { runs: 2, passes: 1, passRate: 0.5 });
  assert.deepEqual(r.gates.blocked, { runs: 3, passes: 0, passRate: 0 });
  assert.deepEqual(r.blocked, { health: 2, tragedy: 1 });
  assert.equal(r.flagged, 0); // nothing at or above the threshold in the window
});

test('topics detected come from the window\'s signals, clustered the radar\'s way', async () => {
  const dbPath = makeDb('topics', { signals: [
    { source: 'hn', title: 'Quokka marathon record broken', url: 'https://hn/q', at: NOW - 2 * H },
    { source: 'reddit', title: 'Quokka marathon record broken today', url: 'https://r/q', at: NOW - 2 * H + MIN },
    { source: 'hn', title: 'Narwhal tuba festival opens', url: 'https://hn/n', at: NOW - 5 * H },
    { source: 'hn', title: 'Ancient story outside window', url: 'https://hn/old', at: NOW - 90 * H },
  ] });
  const r = await buildReport({ dbPath, now: NOW });
  assert.equal(r.topicsDetected, 2);
  assert.equal(r.signalsScanned, 3);
});

test('queries are bounded by the time window and use an index (EXPLAIN QUERY PLAN)', async () => {
  const { QUERIES } = await import('../scripts/viral-dryrun-report.mjs');
  const dbPath = makeDb('plan');
  const d = new Database(dbPath, { readonly: true });
  try {
    for (const [name, sql] of Object.entries(QUERIES)) {
      const plan = d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(name === 'quota' ? ['youtube', 1] : name === 'settings' ? [] : [0, 1])).map(x => x.detail).join(' | ');
      if (name === 'quota' || name === 'settings') continue; // primary-key lookups
      assert.ok(!/SCAN (radar_signals|distribution_runs)(?! USING)/.test(plan), `${name}: ${plan}`);
      assert.match(plan, /USING (COVERING )?INDEX (idx_radar_signals_seen|idx_distrun_created)/, `${name}: ${plan}`);
    }
  } finally { d.close(); }
});

test('CLI: prints a summary and writes --out JSON; the database is untouched', () => {
  const dbPath = makeDb('cli', { drafts: [{ trend: 'Plover satellite arrays', at: Date.now() - 2 * H, score: 88 }] });
  const out = join(RUN, 'report.json');
  const before = statSync(dbPath);
  const r = spawnSync(process.execPath, ['scripts/viral-dryrun-report.mjs', '--db', dbPath, '--hours', '24', '--out', out], { encoding: 'utf8', env: { ...process.env, YOUTUBE_API_KEY: '' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Topics detected/);
  const j = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(j.window.hours, 24);
  assert.equal(j.flagged, 1);
  assert.equal(j.peaked, null);
  assert.equal(statSync(dbPath).mtimeMs, before.mtimeMs);
});
