#!/usr/bin/env node
// 72-hour dry-run report for the Viral Engine radar: did it spot topics before they peaked (lead time), how many false
// alarms did it raise, and how did the gates behave.
//
//   node scripts/viral-dryrun-report.mjs [--hours 72] [--db <path>] [--youtube] [--out file.json]
//
// READ-ONLY. The database is opened readonly (never written, no tables created, no migrations). The live database is
// ~2 GB on a spinning disk, so every query is bounded by the time window and driven by an index (radar_topics by
// first_seen_at, distribution_runs by created_at); the QUERIES below are checked with EXPLAIN QUERY PLAN in the tests.
// This file deliberately does not import server/db.js or server/viral/store.js (both open the live database).
//
// Definitions (all read from radar_topics, the radar's per-topic history, kept 7 days):
//   detected       a row whose first_seen_at falls in the window
//   flagged        first_flag_at is set: the first radar cycle where the topic's score reached the radar's threshold,
//                  whether or not the pack queue (3 an hour) made a draft for it
//   peaked         peak_uploads >= 5 YouTube uploads, over ALL detected topics (flagged or not)
//   first upload   the earliest YouTube upload found for the topic. It is not a verified "top creator" upload: a
//                  smaller channel can upload first, so this understates the lead over the big channels.
//   flagged before the topic peaked and first_flag_at < first_upload_at
//   recall         flagged-before / peaked. A saturated topic (a search page came back full, so the earliest upload
//                  found is only an upper bound) never counts as flagged-before; it is listed separately.
//   lead minutes   first upload minus first flag, positive leads only, saturated topics excluded
//   false alarm    flagged, and fewer than 5 uploads seen by a check made at least 48 h after the flag.
//                  Flagged less than 48 h ago: pending. No check covering the 48 h: unchecked.
// Upload facts come from the live radar's own 30-min YouTube turn. --youtube tops up, split in two halves that lend
// each other unused slots: (a) 48 h re-checks of flagged topics under 5 uploads, so false alarms can be judged, and
// (b) the highest-scoring unflagged topics never checked, so recall is not measured over flagged topics only. At most
// 1,000 units (10 search.list calls) per report and never more than the radar's remaining daily budget (radar_quota,
// read-only), so the report cannot starve the live radar. Its results stay in the report; the database is not written.
import Database from 'better-sqlite3';
import { writeFileSync, realpathSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getJson } from '../server/viral/sources/_util.js';

export const MAX_UNITS = 1000;
export const SEARCH_UNITS = 100;          // search.list cost, as in server/viral/radar.js
export const DAILY_UNITS = 9000;          // the radar's daily YouTube budget (radar.js YOUTUBE_DAILY_UNITS)
export const PEAK_UPLOADS = 5;
export const FALSE_ALARM_MS = 48 * 3_600_000;
export const DEFAULT_THRESHOLD = 80;
export const TOPUP_MAX_RESULTS = 50;
const LOOKBACK_MS = 24 * 3_600_000;       // uploads this long before a topic was first seen still count toward it
const TOPIC_CAP = 100_000, DRAFT_CAP = 20_000;
const DAY_MS = 86_400_000, H = 3_600_000;
const FIRST_UPLOAD_NOTE = '"First upload" is the earliest YouTube upload found, not a verified top-creator upload; a smaller channel often posts first, so the lead over the big channels is understated.';

export const QUERIES = Object.freeze({
  topics: `SELECT topic_key, label, first_seen_at, last_seen_at, max_score, first_flag_at, peak_uploads, first_upload_at, uploads_checked_at, saturated FROM radar_topics WHERE first_seen_at >= ? AND first_seen_at <= ? ORDER BY first_seen_at LIMIT ${TOPIC_CAP + 1}`,
  drafts: `SELECT id, platform, optimized_content, created_at, trend, score, receipt_id FROM distribution_runs WHERE mode = 'auto' AND created_at >= ? AND created_at <= ? ORDER BY created_at LIMIT ${DRAFT_CAP + 1}`,
  quota: `SELECT units FROM radar_quota WHERE source = ? AND day = ?`,
  settings: `SELECT json FROM viral_settings WHERE id = 1`,
});

export function median(list) {
  const a = (list || []).filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const rate = (p, n) => (n ? Math.round((p / n) * 10_000) / 10_000 : 0);

function defaultDbPath() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  return join(resolve(process.env.CHANDRA_DATA_DIR || join(root, 'data')), 'chandra.db');
}

async function searchUploads({ fetch, key, label, from, to }) {
  const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=date&maxResults=${TOPUP_MAX_RESULTS}&q=${encodeURIComponent(label)}&publishedAfter=${encodeURIComponent(new Date(from).toISOString())}&publishedBefore=${encodeURIComponent(new Date(to).toISOString())}&key=${encodeURIComponent(key)}`;
  const j = await getJson(fetch, 'youtube', url);
  const items = Array.isArray(j.items) ? j.items : [];
  const times = items.map(it => Date.parse(it.snippet?.publishedAt)).filter(Number.isFinite).sort((a, b) => a - b);
  return { count: items.length, earliest: times.length ? times[0] : null, saturated: items.length >= TOPUP_MAX_RESULTS };
}

/**
 * Build the report. `fetch` (publicFetch-shaped) and `key` are injectable; without `youtube: true` nothing is fetched.
 */
export async function buildReport({ dbPath = defaultDbPath(), hours = 72, now = Date.now(), youtube = false, fetch, key = process.env.YOUTUBE_API_KEY || '', maxUnits = MAX_UNITS } = {}) {
  const notes = [];
  const from = now - Math.max(0, Number(hours)) * H;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let rows, draftRows, settings, quotaUsed = 0, hasMode = true;
  try {
    const cols = db.prepare('PRAGMA table_info(distribution_runs)').all().map(c => c.name);
    hasMode = cols.includes('mode');
    try { rows = db.prepare(QUERIES.topics).all(from, now); } catch (e) { rows = []; notes.push(`radar_topics unavailable (the radar has not run with this version yet): ${e.message}`); }
    try { draftRows = hasMode ? db.prepare(QUERIES.drafts).all(from, now) : []; } catch (e) { draftRows = []; notes.push(`distribution_runs unavailable: ${e.message}`); }
    if (!hasMode) notes.push('distribution_runs has no mode column: no radar drafts to read');
    try { settings = parse(db.prepare(QUERIES.settings).get()?.json, null); } catch { settings = null; }
    try { quotaUsed = db.prepare(QUERIES.quota).get('youtube', Math.floor(now / DAY_MS))?.units || 0; } catch { quotaUsed = 0; }
  } finally { db.close(); }

  if (rows.length > TOPIC_CAP) { rows = rows.slice(0, TOPIC_CAP); notes.push(`topics capped at ${TOPIC_CAP} (oldest first)`); }
  if (draftRows.length > DRAFT_CAP) { draftRows = draftRows.slice(0, DRAFT_CAP); notes.push(`drafts capped at ${DRAFT_CAP} (oldest first)`); }
  const thr = Number.isFinite(Number(settings?.threshold)) ? Number(settings.threshold) : DEFAULT_THRESHOLD;

  // the real coverage: the radar may have run for less than the window
  const earliest = rows.length ? rows[0].first_seen_at : null;
  const coverage = { from: earliest, to: now, hours: earliest == null ? 0 : Math.round(((now - earliest) / H) * 10) / 10, windowHours: Number(hours) };

  // drafts: one run can hold several platform rows; count a run once (by receipt id, else by row)
  const runs = new Map();
  for (const r of draftRows) {
    const k = r.receipt_id ? `r:${r.receipt_id}` : `id:${r.id}`;
    if (!runs.has(k)) runs.set(k, { content: parse(r.optimized_content, {}) || {} });
  }
  const gates = {}, blocked = {};
  for (const { content } of runs.values()) {
    for (const v of Array.isArray(content.verdicts) ? content.verdicts : []) {
      if (!v || v.id == null) continue;
      const g = (gates[v.id] ||= { runs: 0, passes: 0, passRate: 0 });
      g.runs++; if (v.pass) g.passes++;
    }
    if (content.blocked) { const c = String(content.category || 'unknown'); blocked[c] = (blocked[c] || 0) + 1; }
  }
  for (const g of Object.values(gates)) g.passRate = rate(g.passes, g.runs);

  const topics = rows.map(r => ({
    key: r.topic_key, label: r.label, firstSeenAt: r.first_seen_at, lastSeenAt: r.last_seen_at, maxScore: r.max_score,
    flaggedAt: r.first_flag_at ?? null, uploads: r.peak_uploads ?? null, firstUploadAt: r.first_upload_at ?? null,
    checkedAt: r.uploads_checked_at ?? null, saturated: !!r.saturated, source: r.uploads_checked_at != null ? 'radar' : null,
  }));

  // optional top-up, split so the sample does not lean towards flagged topics:
  //  (a) due re-checks: flagged, under 5 uploads, flag + 48 h has passed and no check covers it yet (else false alarms
  //      could never be judged: the radar checks a topic only while it is in its top 10);
  //  (b) the highest-scoring unflagged topics never checked (a peaked one found here lowers recall, as it should).
  // Each half lends the slots it cannot use to the other; together at most min(10 searches, the radar's budget left).
  const yt = { enabled: !!youtube, searches: 0, units: 0, budgetRemainingBefore: Math.max(0, DAILY_UNITS - quotaUsed), maxUnits, recheck: 0, unflagged: 0 };
  if (youtube) {
    if (!key) notes.push('--youtube needs an API key (YOUTUBE_API_KEY); no top-up was made.');
    else {
      const fetchFn = fetch || (await import('../server/safe-fetch.js')).publicFetch;
      const byScore = (a, b) => (b.maxScore ?? 0) - (a.maxScore ?? 0) || a.firstSeenAt - b.firstSeenAt;
      const due = topics.filter(t => t.flaggedAt != null && !(t.uploads >= PEAK_UPLOADS) && t.flaggedAt + FALSE_ALARM_MS <= now
        && (t.checkedAt == null || t.checkedAt < t.flaggedAt + FALSE_ALARM_MS)).sort(byScore);
      const fresh = topics.filter(t => t.flaggedAt == null && t.checkedAt == null).sort(byScore);
      const maxSearches = Math.max(0, Math.min(Math.floor(maxUnits / SEARCH_UNITS), Math.floor(yt.budgetRemainingBefore / SEARCH_UNITS)));
      const wanted = due.length + fresh.length;
      if (maxSearches < Math.min(wanted, Math.floor(maxUnits / SEARCH_UNITS))) notes.push(`YouTube budget: ${yt.budgetRemainingBefore} units left today for the radar; the report limits itself to ${maxSearches} search(es).`);
      const halfA = Math.ceil(maxSearches / 2), halfB = maxSearches - halfA;
      let nA = Math.min(due.length, halfA), nB = Math.min(fresh.length, halfB);
      const spare = maxSearches - nA - nB;
      const moreA = Math.min(due.length - nA, spare); nA += moreA; nB += Math.min(fresh.length - nB, spare - moreA);
      const plan = [...due.slice(0, nA).map(t => ({ t, kind: 'recheck' })), ...fresh.slice(0, nB).map(t => ({ t, kind: 'unflagged' }))];
      for (const { t, kind } of plan) {
        yt.searches++; yt.units += SEARCH_UNITS; yt[kind]++; // a call that was made spends its units even if it fails
        try {
          const to = kind === 'recheck' ? t.flaggedAt + FALSE_ALARM_MS : Math.min(now, t.firstSeenAt + FALSE_ALARM_MS);
          const s = await searchUploads({ fetch: fetchFn, key, label: t.label, from: t.firstSeenAt - LOOKBACK_MS, to });
          // the window starts where the radar's did, so its count is the whole count up to `to` (a full page: at least)
          const exactBefore = t.firstUploadAt != null && !t.saturated;
          const earliest = s.earliest == null ? t.firstUploadAt : t.firstUploadAt == null ? s.earliest : Math.min(t.firstUploadAt, s.earliest);
          Object.assign(t, { uploads: Math.max(t.uploads ?? 0, s.count), firstUploadAt: earliest, saturated: s.saturated && !exactBefore, checkedAt: to, source: t.source ? `${t.source}+report` : 'report' });
        } catch (e) { t.error = String(e?.message || e).replaceAll(key, '***').slice(0, 200); }
      }
      const leftDue = due.filter(t => t.checkedAt == null || t.checkedAt < t.flaggedAt + FALSE_ALARM_MS).length;
      const leftFresh = fresh.filter(t => t.checkedAt == null).length;
      if (leftDue || leftFresh) notes.push(`Not topped up (search cap or error): ${leftDue} due 48 h re-check(s), ${leftFresh} never-checked unflagged topic(s).`);
    }
  }

  // peak, recall, lead and false alarms over every detected topic
  const checked = topics.filter(t => t.checkedAt != null);
  const peakedT = checked.filter(t => t.uploads >= PEAK_UPLOADS);
  const leads = [], nonPositive = [], saturatedTopics = [];
  let flaggedBefore = 0;
  for (const t of peakedT) {
    const lead = t.flaggedAt != null && t.firstUploadAt != null ? Math.round((t.firstUploadAt - t.flaggedAt) / 60_000) : null;
    t.leadMinutes = lead;
    if (t.saturated) { saturatedTopics.push({ label: t.label, uploadsAtLeast: t.uploads, leadAtMostMinutes: lead, flaggedAt: t.flaggedAt }); continue; }
    if (lead != null && lead > 0) { flaggedBefore++; leads.push(lead); }
    else if (lead != null) nonPositive.push(lead);
  }
  const falseAlarmTopics = []; let pending = 0, unchecked = 0;
  for (const t of topics.filter(x => x.flaggedAt != null)) {
    if (t.uploads >= PEAK_UPLOADS && t.checkedAt != null) { t.falseAlarm = false; continue; }
    if (t.flaggedAt + FALSE_ALARM_MS > now) { t.falseAlarm = null; pending++; continue; }
    if (t.checkedAt == null || t.checkedAt < t.flaggedAt + FALSE_ALARM_MS) { t.falseAlarm = null; unchecked++; continue; }
    t.falseAlarm = true;
    falseAlarmTopics.push({ label: t.label, score: t.maxScore, flaggedAt: t.flaggedAt, uploads: t.uploads });
  }
  const anyChecked = checked.length > 0;
  if (topics.length && topics.length - checked.length > topics.length / 2) notes.push(`More than half of the detected topics (${topics.length - checked.length} of ${topics.length}) were never checked on YouTube: peaked and recall come from a sample of ${checked.length}.`);
  const falseAlarmJudged = topics.filter(t => t.falseAlarm === true || t.falseAlarm === false).length;
  if (!anyChecked) notes.push('No upload data yet: the radar has not checked any of these topics on YouTube (no key, budget spent, or not yet run). Run with --youtube to top up.');
  if (pending) notes.push(`${pending} flagged topic(s) have not had 48 h yet; not judged as false alarms.`);
  if (unchecked) notes.push(`${unchecked} flagged topic(s) have no upload check covering 48 h after the flag; not judged as false alarms.`);
  if (saturatedTopics.length) notes.push(`${saturatedTopics.length} peaked topic(s) hit a full search page: their earliest upload found is only an upper bound, so their lead is at most the value shown. They are left out of the median and never counted as flagged-before.`);
  notes.push(FIRST_UPLOAD_NOTE);

  return {
    window: { hours: Number(hours), from, to: now },
    coverage,
    threshold: thr,
    topicsDetected: topics.length,
    flagged: topics.filter(t => t.flaggedAt != null).length,
    checked: checked.length,
    peaked: anyChecked ? peakedT.length : null,
    flaggedBefore: anyChecked ? flaggedBefore : null,
    recall: anyChecked && peakedT.length ? Math.round((flaggedBefore / peakedT.length) * 10_000) / 10_000 : null,
    leadsMinutes: leads, nonPositiveLeadsMinutes: nonPositive,
    medianLeadMinutes: median(leads),
    saturated: saturatedTopics,
    falseAlarms: anyChecked ? falseAlarmTopics.length : null, falseAlarmTopics, falseAlarmJudged, unchecked, pending,
    drafts: draftRows.length, draftRuns: runs.size,
    gates, blocked,
    youtube: yt,
    topics, notes,
  };
}

const show = v => (v == null ? 'unavailable' : String(v));
export function formatReport(r) {
  const L = [];
  const day = t => new Date(t).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
  L.push(`Viral Engine dry-run report: ${day(r.window.from)} to ${day(r.window.to)} (${r.window.hours} h)`);
  L.push(r.coverage.from == null ? `Coverage: no topics recorded in the ${r.coverage.windowHours} h window`
    : `Coverage: topics recorded from ${day(r.coverage.from)} to now (${r.coverage.hours} h of the ${r.coverage.windowHours} h window)`);
  L.push(`Score threshold:            ${r.threshold}`);
  L.push(`Topics detected:            ${r.topicsDetected} (${r.checked} checked on YouTube)`);
  L.push(`Topics flagged (>= thr):    ${r.flagged}`);
  L.push(`Peaked (>= ${PEAK_UPLOADS} YouTube uploads): ${show(r.peaked)}  (over all detected topics)`);
  L.push(`  flagged before first upload: ${show(r.flaggedBefore)}`);
  L.push(`  recall:                      ${r.recall == null ? 'unavailable' : `${Math.round(r.recall * 100)}%`} (over ${r.checked} checked of ${r.topicsDetected} detected)`);
  L.push(`  median lead minutes:         ${show(r.medianLeadMinutes)}${r.leadsMinutes.length ? `  (leads: ${[...r.leadsMinutes].sort((a, b) => a - b).join(', ')})` : ''}`);
  if (r.nonPositiveLeadsMinutes.length) L.push(`  zero/negative leads:         ${r.nonPositiveLeadsMinutes.join(', ')}`);
  if (r.saturated.length) L.push(`  saturated (bounds only):     ${r.saturated.map(t => `"${t.label}" >= ${t.uploadsAtLeast} uploads, lead <= ${show(t.leadAtMostMinutes)} min`).join('; ')}`);
  L.push(`False alarms:               ${show(r.falseAlarms)} of ${r.falseAlarmJudged} flagged topic(s) checked 48 h after the flag${r.falseAlarmTopics.length ? ` (${r.falseAlarmTopics.map(t => `"${t.label}"`).join(', ')})` : ''}; pending ${r.pending}, unchecked ${r.unchecked}`);
  L.push(`Drafts made:                ${r.drafts} rows, ${r.draftRuns} runs`);
  L.push('Gate pass rates:');
  const ids = Object.keys(r.gates);
  if (!ids.length) L.push('  (no gate verdicts)');
  for (const id of ids) { const g = r.gates[id]; L.push(`  ${id}: ${g.passes}/${g.runs} (${Math.round(g.passRate * 100)}%)`); }
  L.push('Blocked by category:');
  const cats = Object.keys(r.blocked);
  if (!cats.length) L.push('  (none)');
  for (const c of cats) L.push(`  ${c}: ${r.blocked[c]}`);
  if (r.youtube.enabled) L.push(`YouTube top-up: ${r.youtube.searches} search(es) (${r.youtube.recheck} 48 h re-check(s), ${r.youtube.unflagged} unflagged), ${r.youtube.units} of ${r.youtube.maxUnits} units; radar budget left before: ${r.youtube.budgetRemainingBefore}`);
  for (const n of r.notes) L.push(`Note: ${n}`);
  return L.join('\n');
}

function parseArgs(argv) {
  const o = { hours: 72, youtube: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--hours') o.hours = Number(next());
    else if (a === '--db') o.dbPath = resolve(next());
    else if (a === '--out') o.out = resolve(next());
    else if (a === '--youtube') o.youtube = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isFinite(o.hours) || o.hours <= 0) throw new Error('--hours must be a positive number');
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log('usage: node scripts/viral-dryrun-report.mjs [--hours 72] [--db path] [--youtube] [--out file.json]'); return; }
  const { out, help, ...opts } = o;
  const report = await buildReport(opts);
  console.log(formatReport(report));
  if (out) { writeFileSync(out, JSON.stringify(report, null, 2)); console.log(`Full JSON written to ${out}`); }
}

const isMain = (() => { try { return process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (isMain) main().catch(e => { console.error(`viral-dryrun-report: ${e.message}`); process.exit(1); });
