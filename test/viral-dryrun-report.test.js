// Task 8: the 72-hour dry-run report. A synthetic database with known timestamps, a fake YouTube function that counts
// its calls, and no network. The databases live in the test runner's own per-run scratch (scripts/run-tests.mjs points
// TEMP/TMP/TMPDIR at it and removes it after the run) and are removed after this file too.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { buildReport, formatReport, median, MAX_UNITS, SEARCH_UNITS } from '../scripts/viral-dryrun-report.mjs';

const RUN = mkdtempSync(join(tmpdir(), 'viral-dryrun-'));
after(() => { try { rmSync(RUN, { recursive: true, force: true }); } catch { /* best effort */ } });

const H = 3_600_000, MIN = 60_000;
const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
let n = 0;

function makeDb(name, { drafts = [], topics = [], quotaUsed = 0, threshold = 80 } = {}) {
  const path = join(RUN, `${name}-${++n}.db`);
  const d = new Database(path);
  d.pragma('journal_mode = WAL');
  d.exec(`
CREATE TABLE radar_topics (topic_key TEXT PRIMARY KEY, label TEXT, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, max_score REAL, first_flag_at INTEGER, peak_uploads INTEGER, first_upload_at INTEGER, uploads_checked_at INTEGER, saturated INTEGER DEFAULT 0);
CREATE INDEX idx_radar_topics_first_seen ON radar_topics(first_seen_at);
CREATE INDEX idx_radar_topics_last_seen ON radar_topics(last_seen_at);
CREATE TABLE radar_quota (source TEXT NOT NULL, day INTEGER NOT NULL, units INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (source, day));
CREATE TABLE viral_settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE distribution_runs (id TEXT PRIMARY KEY, creation_run_id TEXT, platform TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', optimized_content TEXT, publish_result TEXT, engagement TEXT, created_at INTEGER NOT NULL, published_at INTEGER, last_checked_at INTEGER, mode TEXT, trend TEXT, score REAL, receipt_id TEXT);
CREATE INDEX idx_distrun_created ON distribution_runs(created_at DESC);`);
  d.prepare('INSERT INTO viral_settings (id, json, updated_at) VALUES (1, ?, ?)').run(JSON.stringify({ threshold }), NOW);
  if (quotaUsed) d.prepare('INSERT INTO radar_quota (source, day, units) VALUES (?, ?, ?)').run('youtube', Math.floor(NOW / 86_400_000), quotaUsed);
  const insT = d.prepare(`INSERT INTO radar_topics (topic_key, label, first_seen_at, last_seen_at, max_score, first_flag_at, peak_uploads, first_upload_at, uploads_checked_at, saturated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const t of topics) insT.run(t.key || t.label.toLowerCase(), t.label, t.seen, t.last ?? t.seen, t.score ?? 50, t.flag ?? null, t.uploads ?? null, t.firstUpload ?? null, t.checked ?? null, t.saturated ? 1 : 0);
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

// A topic row as the radar writes it. Times in minutes relative to a base.
const T = (label, o) => ({ label, ...o });

test('leads 30, 50, 90 give median 50 (radar_topics); a flagged topic never at 5 uploads 48 h on is a false alarm', async () => {
  const flagA = NOW - 60 * H, flagB = NOW - 58 * H, flagC = NOW - 56 * H, flagD = NOW - 55 * H;
  const dbPath = makeDb('leads', { topics: [
    T('Zephyr rocket recycling', { seen: flagA - 10 * MIN, flag: flagA, uploads: 6, firstUpload: flagA + 30 * MIN, checked: NOW - H }),
    T('Quokka marathon record', { seen: flagB - 5 * MIN, flag: flagB, uploads: 5, firstUpload: flagB + 50 * MIN, checked: NOW - H }),
    T('Lumen battery breakthrough', { seen: flagC, flag: flagC, uploads: 9, firstUpload: flagC + 90 * MIN, checked: NOW - H }),
    T('Narwhal tuba festival', { seen: flagD, flag: flagD, uploads: 2, firstUpload: flagD + 20 * MIN, checked: NOW - H }),
  ] });
  const r = await buildReport({ dbPath, hours: 72, now: NOW });
  assert.equal(r.threshold, 80);
  assert.equal(r.topicsDetected, 4);
  assert.equal(r.flagged, 4);
  assert.equal(r.peaked, 3);
  assert.equal(r.flaggedBefore, 3);
  assert.equal(r.recall, 1);
  assert.deepEqual([...r.leadsMinutes].sort((a, b) => a - b), [30, 50, 90]);
  assert.equal(r.medianLeadMinutes, 50);
  assert.equal(r.falseAlarms, 1);
  assert.equal(r.falseAlarmTopics[0].label, 'Narwhal tuba festival');
  assert.match(formatReport(r), /median lead/i);
});

test('a threshold crossing that never became a draft still counts as flagged', async () => {
  const dbPath = makeDb('nodraft', { topics: [T('Throttled glider topic', { seen: NOW - 20 * H, flag: NOW - 19 * H })], drafts: [] });
  const r = await buildReport({ dbPath, now: NOW });
  assert.equal(r.flagged, 1);
  assert.equal(r.drafts, 0);
});

test('peaked counts every detected topic: one that peaked but was never flagged lowers recall', async () => {
  const s = NOW - 60 * H;
  const dbPath = makeDb('recall', { topics: [
    T('Flagged early story', { seen: s, flag: s + 10 * MIN, uploads: 7, firstUpload: s + 70 * MIN, checked: NOW - H }),
    T('Missed story', { seen: s, flag: null, uploads: 12, firstUpload: s + 40 * MIN, checked: NOW - H }),
    T('Quiet story', { seen: s, flag: null, uploads: 1, firstUpload: s + 40 * MIN, checked: NOW - H }),
  ] });
  const r = await buildReport({ dbPath, now: NOW });
  assert.equal(r.peaked, 2);
  assert.equal(r.flaggedBefore, 1);
  assert.equal(r.recall, 0.5);
  assert.match(formatReport(r), /recall:\s+50%/);
});

test('a saturated 50-upload topic is left out of the median and reported separately as bounds', async () => {
  const s = NOW - 60 * H;
  const dbPath = makeDb('sat', { topics: [
    T('Exact story', { seen: s, flag: s, uploads: 6, firstUpload: s + 40 * MIN, checked: NOW - H }),
    T('Saturated story', { seen: s, flag: s, uploads: 50, firstUpload: s + 300 * MIN, checked: NOW - H, saturated: true }),
  ] });
  const r = await buildReport({ dbPath, now: NOW });
  assert.equal(r.peaked, 2);
  assert.deepEqual(r.leadsMinutes, [40]);
  assert.equal(r.medianLeadMinutes, 40);
  assert.equal(r.flaggedBefore, 1, 'a saturated topic is never counted as flagged before');
  assert.equal(r.recall, 0.5);
  assert.deepEqual(r.saturated.map(x => [x.label, x.uploadsAtLeast, x.leadAtMostMinutes]), [['Saturated story', 50, 300]]);
  assert.match(formatReport(r), /saturated \(bounds only\)/);
  // the --youtube top-up detects saturation too (a full page of 50)
  const s2 = NOW - 60 * H;
  const dbPath2 = makeDb('sat2', { topics: [T('Topped up story', { seen: s2, flag: s2 })] });
  const yt = fakeYoutube({ 'Topped up story': uploads(s2, Array.from({ length: 50 }, (_, i) => 60 + i)) });
  const r2 = await buildReport({ dbPath: dbPath2, now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(yt.calls, 1);
  assert.equal(r2.saturated.length, 1);
  assert.equal(r2.medianLeadMinutes, null);
});

test('non-positive leads are reported separately and are not "flagged before"', async () => {
  const flag = NOW - 60 * H;
  const dbPath = makeDb('neg', { topics: [T('Plover satellite arrays', { seen: flag - H, flag, uploads: 5, firstUpload: flag - 45 * MIN, checked: NOW - H })] });
  const r = await buildReport({ dbPath, now: NOW });
  assert.equal(r.peaked, 1);
  assert.equal(r.flaggedBefore, 0);
  assert.deepEqual(r.leadsMinutes, []);
  assert.deepEqual(r.nonPositiveLeadsMinutes, [-45]);
  assert.equal(r.medianLeadMinutes, null);
});

test('false alarms need a check 48 h after the flag: younger is pending, never checked is unchecked', async () => {
  const dbPath = makeDb('fa', { topics: [
    T('Young flag', { seen: NOW - 10 * H, flag: NOW - 10 * H, uploads: 1, checked: NOW - H }),
    T('Old but stale check', { seen: NOW - 60 * H, flag: NOW - 60 * H, uploads: 1, checked: NOW - 59 * H }),
    T('Some checked topic', { seen: NOW - 60 * H, uploads: 0, checked: NOW - H }),
    T('Never checked', { seen: NOW - 60 * H, flag: NOW - 60 * H }),
  ] });
  const r = await buildReport({ dbPath, now: NOW });
  assert.equal(r.falseAlarms, 0);
  assert.equal(r.pending, 1);
  assert.equal(r.unchecked, 2);
});

test('without any upload checks, peak data is null with a note; nothing is fetched without --youtube', async () => {
  const dbPath = makeDb('nofetch', { topics: [T('Plover satellite arrays', { seen: NOW - 60 * H, flag: NOW - 60 * H, score: 88 })] });
  const yt = fakeYoutube({});
  const r = await buildReport({ dbPath, now: NOW, fetch: yt, key: 'k' });
  assert.equal(yt.calls, 0);
  assert.equal(r.peaked, null);
  assert.equal(r.recall, null);
  assert.equal(r.falseAlarms, null);
  assert.equal(r.flagged, 1);
  assert.ok(r.notes.some(x => /No upload data/i.test(x) && /--youtube/.test(x)));
});

test('the coverage line and the first-upload note print on every run', async () => {
  const dbPath = makeDb('cov', { topics: [T('Coverage story', { seen: NOW - 12 * H })] });
  const r = await buildReport({ dbPath, hours: 72, now: NOW });
  assert.equal(r.coverage.hours, 12);
  const text = formatReport(r);
  assert.match(text, /topics recorded from 2026-12-07 00:00Z to now \(12 h of the 72 h window\)/);
  assert.match(text, /not a verified top-creator upload/);
  const empty = formatReport(await buildReport({ dbPath: makeDb('cov0'), now: NOW }));
  assert.match(empty, /no topics recorded/);
  assert.match(empty, /not a verified top-creator upload/);
});

test('the 1,000-unit cap: 12 unchecked topics make at most 10 top-up searches; the key never leaks', async () => {
  const words = ['aurora', 'basalt', 'cobalt', 'dune', 'ember', 'fjord', 'garnet', 'harbor', 'ivory', 'jasper', 'kelp', 'lagoon'];
  const topics = words.map((w, i) => T(`${w} cinder`, { seen: NOW - 60 * H + i * MIN, flag: NOW - 60 * H + i * MIN, score: 95 - i }));
  const dbPath = makeDb('cap', { topics });
  const yt = fakeYoutube({});
  const r = await buildReport({ dbPath, now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(MAX_UNITS, 1000);
  assert.equal(SEARCH_UNITS, 100);
  assert.equal(yt.calls, 10);
  assert.equal(r.youtube.searches, 10);
  assert.equal(r.youtube.units, 1000);
  assert.equal(r.unchecked, 2);
  assert.equal(r.falseAlarms, 10);
  // an error message carrying the key (twice) is masked everywhere
  const leaky = async () => { throw new Error('bad key SECRETKEY in SECRETKEY'); };
  const r2 = await buildReport({ dbPath, now: NOW, youtube: true, fetch: leaky, key: 'SECRETKEY' });
  assert.ok(!JSON.stringify(r2).includes('SECRETKEY'));
});

test('the report cannot starve the live radar: a low remaining daily budget limits the searches', async () => {
  const topics = ['aurora', 'basalt', 'cobalt', 'dune'].map((w, i) => T(`${w} cinder`, { seen: NOW - 60 * H + i * MIN, flag: NOW - 60 * H }));
  const dbPath = makeDb('quota', { topics, quotaUsed: 8_750 }); // 250 left = 2 searches
  const yt = fakeYoutube({});
  const r = await buildReport({ dbPath, now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(yt.calls, 2);
  assert.equal(r.youtube.budgetRemainingBefore, 250);
  const none = await buildReport({ dbPath: makeDb('quota0', { topics, quotaUsed: 8_950 }), now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(yt.calls, 2);
  assert.equal(none.youtube.searches, 0);
  assert.ok(none.notes.some(x => /budget/i.test(x)));
});

test('--youtube without an API key fetches nothing', async () => {
  const dbPath = makeDb('nokey', { topics: [T('Plover satellite arrays', { seen: NOW - 60 * H, flag: NOW - 60 * H })] });
  const yt = fakeYoutube({});
  const r = await buildReport({ dbPath, now: NOW, youtube: true, fetch: yt, key: '' });
  assert.equal(yt.calls, 0);
  assert.equal(r.peaked, null);
  assert.ok(r.notes.some(x => /key/i.test(x)));
});

test('the radar checks are used as they are; the top-up only asks about topics never checked', async () => {
  const s = NOW - 60 * H;
  const dbPath = makeDb('mix', { topics: [
    T('Radar checked', { seen: s, flag: s, uploads: 6, firstUpload: s + 20 * MIN, checked: NOW - H }),
    T('Not yet checked', { seen: s, flag: s }),
  ] });
  const yt = fakeYoutube({ 'Not yet checked': uploads(s, [10, 20, 30, 40, 50]) });
  const r = await buildReport({ dbPath, now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(yt.calls, 1);
  assert.equal(r.peaked, 2);
  assert.deepEqual([...r.leadsMinutes].sort((a, b) => a - b), [10, 20]);
});

test('read-only: the database file is unchanged by a run', async () => {
  const dbPath = makeDb('ro', { topics: [T('Plover satellite arrays', { seen: NOW - 60 * H, flag: NOW - 60 * H })] });
  await new Promise(r => setTimeout(r, 30));
  const before = statSync(dbPath);
  await buildReport({ dbPath, now: NOW, youtube: true, fetch: fakeYoutube({}), key: 'k' });
  await buildReport({ dbPath, now: NOW });
  const after = statSync(dbPath);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
  assert.ok(!existsSync(`${dbPath}-wal`) || statSync(`${dbPath}-wal`).size === 0);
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
});

test('topics detected are the radar_topics rows first seen in the window', async () => {
  const dbPath = makeDb('topics', { topics: [
    T('Quokka marathon record broken', { seen: NOW - 2 * H }),
    T('Narwhal tuba festival opens', { seen: NOW - 5 * H }),
    T('Ancient story outside window', { seen: NOW - 90 * H, last: NOW - 80 * H }),
  ] });
  const r = await buildReport({ dbPath, now: NOW });
  assert.equal(r.topicsDetected, 2);
});

test('queries are bounded by the time window and use an index (EXPLAIN QUERY PLAN), radar_topics included', async () => {
  const { QUERIES } = await import('../scripts/viral-dryrun-report.mjs');
  const dbPath = makeDb('plan');
  const d = new Database(dbPath, { readonly: true });
  try {
    assert.ok(QUERIES.topics);
    for (const [name, sql] of Object.entries(QUERIES)) {
      const plan = d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(name === 'quota' ? ['youtube', 1] : name === 'settings' ? [] : [0, 1])).map(x => x.detail).join(' | ');
      if (name === 'quota' || name === 'settings') continue; // primary-key lookups
      assert.ok(!/SCAN (radar_topics|distribution_runs)(?! USING)/.test(plan), `${name}: ${plan}`);
      assert.match(plan, /USING (COVERING )?INDEX (idx_radar_topics_first_seen|idx_distrun_created)/, `${name}: ${plan}`);
    }
  } finally { d.close(); }
});

test('CLI: prints a summary and writes --out JSON; the database is untouched', () => {
  const dbPath = makeDb('cli', { topics: [T('Plover satellite arrays', { seen: Date.now() - 3 * H, flag: Date.now() - 2 * H })] });
  const out = join(RUN, 'report.json');
  const before = statSync(dbPath);
  const r = spawnSync(process.execPath, ['scripts/viral-dryrun-report.mjs', '--db', dbPath, '--hours', '24', '--out', out], { encoding: 'utf8', env: { ...process.env, YOUTUBE_API_KEY: '' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Topics detected/);
  assert.match(r.stdout, /Coverage: topics recorded from/);
  const j = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(j.window.hours, 24);
  assert.equal(j.flagged, 1);
  assert.equal(j.peaked, null);
  assert.equal(statSync(dbPath).mtimeMs, before.mtimeMs);
});

// ── round 2: 48 h re-checks and a split top-up ───────────────────────────────────────────────────────────────────

test('a flagged, non-peaked topic radar-checked only at flag time: pending before 48 h, a false alarm after a 48 h re-check', async () => {
  const flag = NOW - 60 * H;
  const topics = [T('Fizzle glider story', { seen: flag - 10 * MIN, flag, uploads: 1, firstUpload: flag + 5 * MIN, checked: flag + 10 * MIN })];
  // without a re-check it cannot be judged
  const before = await buildReport({ dbPath: makeDb('fa0', { topics }), now: NOW });
  assert.equal(before.falseAlarms, 0);
  assert.equal(before.unchecked, 1);
  // younger than 48 h: pending, and not re-checked
  const young = makeDb('fa1', { topics: [T('Fizzle glider story', { seen: NOW - 11 * H, flag: NOW - 10 * H, uploads: 1, checked: NOW - 10 * H })] });
  const ytY = fakeYoutube({});
  const ry = await buildReport({ dbPath: young, now: NOW, youtube: true, fetch: ytY, key: 'k' });
  assert.equal(ytY.calls, 0);
  assert.equal(ry.pending, 1);
  assert.equal(ry.falseAlarms, 0);
  // after 48 h the top-up re-checks it over [firstSeen - 24 h, flag + 48 h]
  const asked = [];
  const yt = async url => { asked.push(new URL(url).searchParams); return { ok: true, status: 200, text: JSON.stringify({ items: uploads(flag, [5, 600]).map((t, i) => ({ id: { videoId: `v${i}` }, snippet: { title: 'x', publishedAt: new Date(t).toISOString() } })) }) }; };
  const r = await buildReport({ dbPath: makeDb('fa2', { topics }), now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].get('publishedAfter'), new Date(flag - 10 * MIN - 24 * H).toISOString());
  assert.equal(asked[0].get('publishedBefore'), new Date(flag + 48 * H).toISOString());
  assert.equal(r.youtube.recheck, 1);
  assert.equal(r.falseAlarms, 1);
  assert.equal(r.falseAlarmJudged, 1);
  assert.equal(r.unchecked, 0);
  assert.match(formatReport(r), /False alarms:\s+1 of 1 flagged topic\(s\) checked 48 h after the flag/);
  // a re-check that finds the topic peaked is not a false alarm
  const ytP = fakeYoutube({ 'Fizzle glider story': uploads(flag, [30, 60, 90, 120, 150, 180]) });
  const rp = await buildReport({ dbPath: makeDb('fa3', { topics }), now: NOW, youtube: true, fetch: ytP, key: 'k' });
  assert.equal(rp.falseAlarms, 0);
  assert.equal(rp.peaked, 1);
});

test('the split gives slots to high-scoring unflagged topics; a peaked never-flagged one found that way lowers recall', async () => {
  const s = NOW - 60 * H;
  const due = ['aurora', 'basalt', 'cobalt', 'dune', 'ember', 'fjord', 'garnet', 'harbor'].map((w, i) => T(`${w} due`, { seen: s, flag: s, score: 90 - i, uploads: 0, checked: s + MIN }));
  const unflagged = ['ivory', 'jasper', 'kelp', 'lagoon', 'mesa', 'nimbus', 'onyx', 'prism'].map((w, i) => T(`${w} quiet`, { seen: s, score: 70 - i }));
  const flaggedPeak = T('Caught early story', { seen: s, flag: s, score: 95, uploads: 8, firstUpload: s + 30 * MIN, checked: NOW - H });
  const yt = fakeYoutube({ 'ivory quiet': uploads(s, [20, 30, 40, 50, 60, 70]) }); // the top unflagged one peaked
  const r = await buildReport({ dbPath: makeDb('split', { topics: [...due, ...unflagged, flaggedPeak] }), now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(yt.calls, 10);
  assert.equal(r.youtube.recheck, 5);
  assert.equal(r.youtube.unflagged, 5);
  assert.deepEqual(r.topics.filter(t => t.source === 'report').map(t => t.label).filter(l => l.endsWith('quiet')), ['ivory quiet', 'jasper quiet', 'kelp quiet', 'lagoon quiet', 'mesa quiet'], 'the highest-scoring unflagged topics');
  assert.equal(r.peaked, 2);
  assert.equal(r.flaggedBefore, 1);
  assert.equal(r.recall, 0.5);
  assert.match(formatReport(r), /recall:\s+50% \(over \d+ checked of 17 detected\)/);
  // one half lends unused slots to the other: only 2 due re-checks leaves 8 for unflagged topics
  const yt2 = fakeYoutube({});
  const r2 = await buildReport({ dbPath: makeDb('split2', { topics: [...due.slice(0, 2), ...unflagged] }), now: NOW, youtube: true, fetch: yt2, key: 'k' });
  assert.equal(r2.youtube.recheck, 2);
  assert.equal(r2.youtube.unflagged, 8);
  assert.equal(yt2.calls, 10);
});

test('round 2 keeps the caps: at most 10 searches and never past the radar daily budget', async () => {
  const s = NOW - 60 * H;
  const topics = [
    ...Array.from({ length: 9 }, (_, i) => T(`due${i} item${i}`, { seen: s, flag: s, score: 90 })),
    ...Array.from({ length: 9 }, (_, i) => T(`quiet${i} thing${i}`, { seen: s, score: 50 })),
  ];
  const yt = fakeYoutube({});
  const r = await buildReport({ dbPath: makeDb('cap2', { topics }), now: NOW, youtube: true, fetch: yt, key: 'k' });
  assert.equal(yt.calls, 10);
  assert.equal(r.youtube.units, 1000);
  assert.equal(r.youtube.recheck + r.youtube.unflagged, 10);
  const q = await buildReport({ dbPath: makeDb('cap3', { topics, quotaUsed: 8_650 }), now: NOW, youtube: true, fetch: yt, key: 'k' }); // 350 left: 3
  assert.equal(q.youtube.searches, 3);
  assert.equal(yt.calls, 13);
  assert.ok(q.notes.some(x => /budget/i.test(x)));
});

test('the recall line shows checked of detected, with a note when most topics are unchecked', async () => {
  const s = NOW - 60 * H;
  const topics = [
    T('Checked peaked story', { seen: s, flag: s, uploads: 6, firstUpload: s + 20 * MIN, checked: NOW - H }),
    ...Array.from({ length: 3 }, (_, i) => T(`plain${i} topic${i}`, { seen: s })),
  ];
  const r = await buildReport({ dbPath: makeDb('rline', { topics }), now: NOW });
  const text = formatReport(r);
  assert.match(text, /recall:\s+100% \(over 1 checked of 4 detected\)/);
  assert.ok(r.notes.some(x => /More than half of the detected topics \(3 of 4\)/.test(x)));
});
