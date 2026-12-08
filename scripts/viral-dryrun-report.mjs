#!/usr/bin/env node
// 72-hour dry-run report for the Viral Engine radar: did it spot topics before they peaked (lead time), how many false
// alarms did it raise, and how did the gates behave.
//
//   node scripts/viral-dryrun-report.mjs [--hours 72] [--db <path>] [--threshold N] [--youtube] [--out file.json]
//
// READ-ONLY. The database is opened readonly (never written, no tables created, no migrations). The live database is
// ~2 GB on a spinning disk, so every query is bounded by the time window and driven by an index (radar_signals by
// seen_at, distribution_runs by created_at); the QUERIES below are checked with EXPLAIN QUERY PLAN in the tests.
// This file deliberately does not import server/db.js or server/viral/store.js (both open the live database).
//
// Definitions:
//   flagged        the first time a topic reached a score >= the threshold, read from the radar's drafts (mode 'auto')
//   peaked         >= 5 YouTube uploads on the topic (needs --youtube; otherwise peak data is null and says so)
//   first upload   the earliest YouTube upload found for the topic. The search cannot tell a "top creator" from anyone
//                  else without extra quota, so the first upload stands in for the first top-creator upload.
//   lead minutes   first upload minus our first flag. Only a positive lead counts as "flagged before"; zero and
//                  negative leads are listed separately.
//   false alarm    flagged, but not peaked within 48 h of the flag (only judged once the 48 h have passed)
// YouTube is opt-in (--youtube): at most 1,000 units (10 search.list calls) per report, and never more than the radar's
// remaining daily budget (radar_quota, read-only), so the report cannot starve the live radar.
import Database from 'better-sqlite3';
import { writeFileSync, realpathSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { clusterSignals, topicKey } from '../server/viral/score.js';
import { getJson } from '../server/viral/sources/_util.js';

export const MAX_UNITS = 1000;
export const SEARCH_UNITS = 100;          // search.list cost, as in server/viral/radar.js
export const DAILY_UNITS = 9000;          // the radar's daily YouTube budget (radar.js YOUTUBE_DAILY_UNITS)
export const PEAK_UPLOADS = 5;
export const FALSE_ALARM_MS = 48 * 3_600_000;
export const DEFAULT_THRESHOLD = 80;
const LOOKBACK_MS = 24 * 3_600_000;       // uploads this long before the flag still count toward the topic
const SIGNAL_CAP = 100_000, DRAFT_CAP = 20_000;
const DAY_MS = 86_400_000;

export const QUERIES = Object.freeze({
  signals: `SELECT source, title, url, topic_key, seen_at FROM radar_signals WHERE seen_at >= ? AND seen_at <= ? ORDER BY seen_at LIMIT ${SIGNAL_CAP + 1}`,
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
  const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=date&maxResults=50&q=${encodeURIComponent(label)}&publishedAfter=${encodeURIComponent(new Date(from).toISOString())}&publishedBefore=${encodeURIComponent(new Date(to).toISOString())}&key=${encodeURIComponent(key)}`;
  const j = await getJson(fetch, 'youtube', url);
  return (j.items || []).map(it => Date.parse(it.snippet?.publishedAt)).filter(Number.isFinite).sort((a, b) => a - b);
}

/**
 * Build the report. `fetch` (publicFetch-shaped) and `key` are injectable; without `youtube: true` nothing is fetched.
 */
export async function buildReport({ dbPath = defaultDbPath(), hours = 72, now = Date.now(), threshold, youtube = false, fetch, key = process.env.YOUTUBE_API_KEY || '', maxUnits = MAX_UNITS } = {}) {
  const notes = [];
  const from = now - Math.max(0, Number(hours)) * 3_600_000;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let signals, draftRows, settings, quotaUsed = 0, hasMode = true;
  try {
    const cols = db.prepare('PRAGMA table_info(distribution_runs)').all().map(c => c.name);
    hasMode = cols.includes('mode');
    try { signals = db.prepare(QUERIES.signals).all(from, now); } catch (e) { signals = []; notes.push(`radar_signals unavailable: ${e.message}`); }
    try { draftRows = hasMode ? db.prepare(QUERIES.drafts).all(from, now) : []; } catch (e) { draftRows = []; notes.push(`distribution_runs unavailable: ${e.message}`); }
    if (!hasMode) notes.push('distribution_runs has no mode column: no radar drafts to read');
    try { settings = parse(db.prepare(QUERIES.settings).get()?.json, null); } catch { settings = null; }
    try { quotaUsed = db.prepare(QUERIES.quota).get('youtube', Math.floor(now / DAY_MS))?.units || 0; } catch { quotaUsed = 0; }
  } finally { db.close(); }

  if (signals.length > SIGNAL_CAP) { signals = signals.slice(0, SIGNAL_CAP); notes.push(`signals capped at ${SIGNAL_CAP} (oldest first)`); }
  if (draftRows.length > DRAFT_CAP) { draftRows = draftRows.slice(0, DRAFT_CAP); notes.push(`drafts capped at ${DRAFT_CAP} (oldest first)`); }
  const thr = Number.isFinite(Number(threshold)) && threshold !== undefined && threshold !== null ? Number(threshold)
    : Number.isFinite(Number(settings?.threshold)) ? Number(settings.threshold) : DEFAULT_THRESHOLD;

  // topics detected: clustered exactly as the radar does
  const clusters = clusterSignals(signals.map(s => ({ source: s.source, title: s.title, url: s.url, topicKey: s.topic_key, seenAt: s.seen_at })));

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

  // flagged topics: first draft whose score reached the threshold
  const flagMap = new Map();
  for (const r of draftRows) {
    if (!(Number(r.score) >= thr) || !r.trend) continue;
    const k = topicKey(r.trend);
    const f = flagMap.get(k);
    if (!f) flagMap.set(k, { key: k, label: r.trend, flaggedAt: r.created_at, score: Number(r.score) });
    else { f.score = Math.max(f.score, Number(r.score)); if (r.created_at < f.flaggedAt) { f.flaggedAt = r.created_at; f.label = r.trend; } }
  }
  const flagged = [...flagMap.values()].sort((a, b) => b.score - a.score || a.flaggedAt - b.flaggedAt);

  const yt = { enabled: !!youtube, searches: 0, units: 0, budgetRemainingBefore: Math.max(0, DAILY_UNITS - quotaUsed), maxUnits };
  let peaked = null, flaggedBefore = null, leads = [], nonPositive = [], falseAlarms = null, falseAlarmTopics = [], unchecked = 0, pending = 0;
  const topics = flagged.map(f => ({ ...f, checked: false, uploads: null, peaked: null, firstUploadAt: null, leadMinutes: null, falseAlarm: null }));

  if (!youtube) {
    notes.push('Peak data unavailable: run with --youtube to look up uploads (peaked, lead time, false alarms). Costs up to 1,000 YouTube units.');
  } else if (!key) {
    notes.push('Peak data unavailable: --youtube needs an API key (YOUTUBE_API_KEY).');
  } else {
    const fetchFn = fetch || (await import('../server/safe-fetch.js')).publicFetch;
    const maxSearches = Math.max(0, Math.min(Math.floor(maxUnits / SEARCH_UNITS), Math.floor(yt.budgetRemainingBefore / SEARCH_UNITS)));
    if (maxSearches < Math.min(topics.length, Math.floor(maxUnits / SEARCH_UNITS))) notes.push(`YouTube budget: ${yt.budgetRemainingBefore} units left today for the radar; the report limits itself to ${maxSearches} search(es).`);
    for (const t of topics.slice(0, maxSearches)) {
      yt.searches++; yt.units += SEARCH_UNITS; // a call that was made spends its units even if it fails
      try {
        const times = await searchUploads({ fetch: fetchFn, key, label: t.label, from: t.flaggedAt - LOOKBACK_MS, to: t.flaggedAt + FALSE_ALARM_MS });
        t.checked = true; t.uploads = times.length; t.peaked = times.length >= PEAK_UPLOADS;
        if (times.length) { t.firstUploadAt = times[0]; t.leadMinutes = Math.round((times[0] - t.flaggedAt) / 60_000); }
        t.falseAlarm = !t.peaked && t.flaggedAt + FALSE_ALARM_MS <= now ? true : (!t.peaked ? null : false);
      } catch (e) { t.error = String(e?.message || e).replace(key, '***').slice(0, 200); }
    }
    const checked = topics.filter(t => t.checked);
    unchecked = topics.length - checked.length;
    if (unchecked) notes.push(`${unchecked} flagged topic(s) were not looked up (search cap or error); they are not counted as peaked or false alarms.`);
    peaked = checked.filter(t => t.peaked).length;
    for (const t of checked) if (t.peaked && t.leadMinutes != null) (t.leadMinutes > 0 ? leads : nonPositive).push(t.leadMinutes);
    flaggedBefore = leads.length;
    falseAlarmTopics = checked.filter(t => t.falseAlarm === true).map(t => ({ label: t.label, score: t.score, flaggedAt: t.flaggedAt, uploads: t.uploads }));
    falseAlarms = falseAlarmTopics.length;
    pending = checked.filter(t => !t.peaked && t.falseAlarm === null).length;
    if (pending) notes.push(`${pending} flagged topic(s) have not had 48 h yet; not judged as false alarms.`);
  }
  if (flagged.length) notes.push('Flag time comes from the radar drafts (the first draft scoring at or above the threshold); radar_signals older than 12 h are pruned by the live radar, so topics detected cover at most that history.');

  return {
    window: { hours: Number(hours), from, to: now },
    threshold: thr,
    signalsScanned: signals.length,
    topicsDetected: clusters.length,
    flagged: flagged.length,
    peaked, flaggedBefore,
    leadsMinutes: leads, nonPositiveLeadsMinutes: nonPositive,
    medianLeadMinutes: median(leads),
    falseAlarms, falseAlarmTopics, unchecked, pending,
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
  L.push(`Score threshold:            ${r.threshold}`);
  L.push(`Topics detected:            ${r.topicsDetected} (from ${r.signalsScanned} signals)`);
  L.push(`Topics flagged (>= thr):    ${r.flagged}`);
  L.push(`Peaked (>= ${PEAK_UPLOADS} YouTube uploads): ${show(r.peaked)}`);
  L.push(`  flagged before first upload: ${show(r.flaggedBefore)}`);
  L.push(`  median lead minutes:         ${show(r.medianLeadMinutes)}${r.leadsMinutes.length ? `  (leads: ${[...r.leadsMinutes].sort((a, b) => a - b).join(', ')})` : ''}`);
  if (r.nonPositiveLeadsMinutes.length) L.push(`  zero/negative leads:         ${r.nonPositiveLeadsMinutes.join(', ')}`);
  L.push(`False alarms:               ${show(r.falseAlarms)}${r.falseAlarmTopics.length ? ` (${r.falseAlarmTopics.map(t => `"${t.label}"`).join(', ')})` : ''}`);
  L.push(`Drafts made:                ${r.drafts} rows, ${r.draftRuns} runs`);
  L.push('Gate pass rates:');
  const ids = Object.keys(r.gates);
  if (!ids.length) L.push('  (no gate verdicts)');
  for (const id of ids) { const g = r.gates[id]; L.push(`  ${id}: ${g.passes}/${g.runs} (${Math.round(g.passRate * 100)}%)`); }
  L.push('Blocked by category:');
  const cats = Object.keys(r.blocked);
  if (!cats.length) L.push('  (none)');
  for (const c of cats) L.push(`  ${c}: ${r.blocked[c]}`);
  if (r.youtube.enabled) L.push(`YouTube: ${r.youtube.searches} search(es), ${r.youtube.units} of ${r.youtube.maxUnits} units; radar budget left before: ${r.youtube.budgetRemainingBefore}`);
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
    else if (a === '--threshold') o.threshold = Number(next());
    else if (a === '--youtube') o.youtube = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isFinite(o.hours) || o.hours <= 0) throw new Error('--hours must be a positive number');
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log('usage: node scripts/viral-dryrun-report.mjs [--hours 72] [--db path] [--threshold N] [--youtube] [--out file.json]'); return; }
  const { out, help, ...opts } = o;
  const report = await buildReport(opts);
  console.log(formatReport(report));
  if (out) { writeFileSync(out, JSON.stringify(report, null, 2)); console.log(`Full JSON written to ${out}`); }
}

const isMain = (() => { try { return process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (isMain) main().catch(e => { console.error(`viral-dryrun-report: ${e.message}`); process.exit(1); });
