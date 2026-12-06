/**
 * Learning Loop — measurement and decisions (2026-12-06 rebuild).
 *
 * Answers "what is working, and what will we do differently" from outcomes the system already records:
 *   1. revenue           revenue_attributions (Shopify orders, polled) + learning_loop_polls
 *   2. agents            goal_executions.quality by agent and by kind of goal, outcome_feedback (👍/👎)
 *   3. makers            creation_jobs / music_jobs / worlds / games / episodes by status + card_ledger seconds
 *   4. world             outlier_board, youtube_channels, ab_experiments that have ab_events
 *   5. decisions         built by rules from (1)–(4); every number a decision states must be in its evidence
 *
 * A decision either DOES something real when applied — a goal proposal in goal_proposals (source
 * 'learning-loop') or a bounded self-modification experiment on a tunable — or it is a note with no Apply.
 * Every read is guarded: a table that does not exist yet reads as empty, never throws.
 */

import { randomUUID } from 'node:crypto';
import { db as defaultDb } from '../db.js';
import { sameJob } from '../intelligence/goal-landscape.js';

const DAY = 86_400_000;

function exists(db, table) {
  try { return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table); }
  catch (e) { console.error('[learning-loop] table check:', e.message); return false; }
}

// A time column as epoch ms whatever it holds (some tables store TEXT 'YYYY-MM-DD HH:MM:SS' UTC).
const ms = col => `(CASE WHEN typeof(${col}) = 'integer' OR typeof(${col}) = 'real' THEN ${col} ELSE CAST(strftime('%s', ${col}) AS INTEGER) * 1000 END)`;

const r3 = x => (x == null || !Number.isFinite(+x) ? null : +(+x).toFixed(3));
const r1 = x => (x == null || !Number.isFinite(+x) ? null : +(+x).toFixed(1));

// ── 1. Revenue ──────────────────────────────────────────────────────────

export const ATTRIBUTED_METHODS = ['utm', 'chandra_tag'];
export const NO_TAG_REASON = 'No published links carry chandra_dist or utm tags yet; the Distribution outbox adds utm_source=chandra and utm_campaign=<draft id> to every link in its drafts, so attribution stays at 0 until such a link is published and someone orders through it.';

export function revenueSection({ db = defaultDb } = {}) {
  const out = { orders: 0, revenue: 0, attributed: 0, attributedRevenue: 0, referrerOnly: 0, unattributed: 0, avgConfidence: null, byMethod: [], byTopic: [], byPlatform: [], lastPoll: null, polls: [], attributionNote: null };
  if (exists(db, 'revenue_attributions')) {
    const t = db.prepare(`SELECT COUNT(*) n, SUM(order_total) rev, AVG(attribution_confidence) conf FROM revenue_attributions`).get();
    out.orders = t.n || 0; out.revenue = r3(t.rev || 0); out.avgConfidence = t.n ? r3(t.conf) : null;
    out.byMethod = db.prepare(`SELECT attribution_method AS method, COUNT(*) AS orders, SUM(order_total) AS revenue FROM revenue_attributions GROUP BY attribution_method ORDER BY orders DESC`).all()
      .map(r => ({ ...r, revenue: r3(r.revenue || 0) }));
    for (const m of out.byMethod) {
      if (ATTRIBUTED_METHODS.includes(m.method)) { out.attributed += m.orders; out.attributedRevenue = r3(out.attributedRevenue + m.revenue); }
      else if (m.method === 'referrer') out.referrerOnly += m.orders;
      else out.unattributed += m.orders;
    }
    out.byTopic = db.prepare(`SELECT source_content_topic AS topic, COUNT(*) AS orders, SUM(order_total) AS revenue FROM revenue_attributions WHERE source_content_topic IS NOT NULL GROUP BY 1 ORDER BY revenue DESC LIMIT 10`).all()
      .map(r => ({ ...r, revenue: r3(r.revenue || 0) }));
    out.byPlatform = db.prepare(`SELECT source_platform AS platform, COUNT(*) AS orders, SUM(order_total) AS revenue FROM revenue_attributions WHERE source_platform IS NOT NULL GROUP BY 1 ORDER BY revenue DESC LIMIT 10`).all()
      .map(r => ({ ...r, revenue: r3(r.revenue || 0) }));
  }
  if (exists(db, 'learning_loop_polls')) {
    out.polls = db.prepare(`SELECT * FROM learning_loop_polls ORDER BY at DESC LIMIT 5`).all();
    out.lastPoll = out.polls[0] || null;
  }
  if (out.attributed === 0) {
    out.attributionNote = out.orders === 0
      ? `No orders recorded yet${out.lastPoll ? '' : ' (the store has not been polled)'}. ${NO_TAG_REASON}`
      : `${out.orders} order(s) seen, 0 carry a tag. ${NO_TAG_REASON}`;
  }
  return out;
}

// ── 2. Agents ───────────────────────────────────────────────────────────

/** Kind of goal: the project it served, "measured problem" for P1…Pn (those ids change every batch), else its source. */
export function goalKind(buildsOn, source) {
  const b = String(buildsOn || '').trim();
  if (/^P\d+$/i.test(b)) return 'measured problem';
  if (b) return b;
  return source ? `source: ${source}` : 'unlabelled';
}

function trendOf(rows) {
  // rows: [{ t, q }] sorted by t — mean of the later half minus mean of the earlier half
  const qs = rows.filter(r => r.q != null);
  if (qs.length < 4) return null;
  const mid = Math.floor(qs.length / 2);
  const mean = a => a.reduce((s, r) => s + r.q, 0) / a.length;
  return r3(mean(qs.slice(mid)) - mean(qs.slice(0, mid)));
}

export function agentsSection({ db = defaultDb, days = 7, now = Date.now() } = {}) {
  const since = now - days * DAY;
  const out = { days, executions: 0, scored: 0, meanQuality: null, completed: 0, failed: 0, timeouts: 0, trend: null, daily: [], byAgent: [], byKind: [], feedback: { up: 0, down: 0, votes: 0, agreement: null, agreementSamples: 0, byAgent: [] } };
  if (!exists(db, 'goal_executions')) return out;
  const hasProposals = exists(db, 'goal_proposals');
  const rows = db.prepare(
    `SELECT e.agent_id, e.status, e.quality, e.error, ${ms('e.started_at')} AS t${hasProposals ? ', p.builds_on, p.source' : ', NULL AS builds_on, NULL AS source'}
     FROM goal_executions e ${hasProposals ? 'LEFT JOIN goal_proposals p ON p.id = e.goal_id' : ''}
     WHERE ${ms('e.started_at')} > ? ORDER BY t`
  ).all(since);
  out.executions = rows.length;
  const scored = rows.filter(r => r.quality != null);
  out.scored = scored.length;
  out.meanQuality = scored.length ? r3(scored.reduce((s, r) => s + r.quality, 0) / scored.length) : null;
  out.completed = rows.filter(r => r.status === 'completed').length;
  out.failed = rows.filter(r => r.status === 'failed' || r.status === 'blocked').length;
  out.timeouts = rows.filter(r => /^timeout|caller waited|aborted due to timeout/i.test(r.error || '')).length;
  out.trend = trendOf(rows.map(r => ({ t: r.t, q: r.quality })));

  const daily = new Map();
  for (const r of scored) {
    const d = new Date(r.t).toISOString().slice(0, 10);
    const e = daily.get(d) || { day: d, n: 0, sum: 0 }; e.n++; e.sum += r.quality; daily.set(d, e);
  }
  out.daily = [...daily.values()].map(d => ({ day: d.day, n: d.n, mean: r3(d.sum / d.n) }));

  const group = keyOf => {
    const m = new Map();
    for (const r of rows) {
      const k = keyOf(r);
      const g = m.get(k) || { key: k, n: 0, completed: 0, failed: 0, rows: [] };
      g.n++; if (r.status === 'completed') g.completed++; if (r.status === 'failed' || r.status === 'blocked') g.failed++;
      g.rows.push({ t: r.t, q: r.quality });
      m.set(k, g);
    }
    return [...m.values()].map(g => {
      const q = g.rows.filter(x => x.q != null);
      return { key: g.key, n: g.n, completed: g.completed, failed: g.failed, scored: q.length, mean: q.length ? r3(q.reduce((s, x) => s + x.q, 0) / q.length) : null, trend: trendOf(g.rows) };
    }).sort((a, b) => b.n - a.n);
  };
  out.byAgent = group(r => r.agent_id || 'unknown').slice(0, 25).map(({ key, ...g }) => ({ agent: key, ...g }));
  out.byKind = group(r => goalKind(r.builds_on, r.source)).slice(0, 15).map(({ key, ...g }) => ({ kind: key, ...g }));

  if (exists(db, 'outcome_feedback')) {
    const f = db.prepare(`SELECT COUNT(*) n, SUM(rating > 0) up, SUM(rating < 0) down FROM outcome_feedback WHERE ${ms('created_at')} > ?`).get(since);
    out.feedback.votes = f.n || 0; out.feedback.up = f.up || 0; out.feedback.down = f.down || 0;
    const pairs = db.prepare(
      `SELECT f.rating, e.quality_machine AS m FROM outcome_feedback f JOIN goal_executions e ON e.id = f.exec_id
       WHERE ${ms('f.created_at')} > ? AND e.quality_machine IS NOT NULL`
    ).all(since);
    let agree = 0; for (const p of pairs) if ((p.m >= 0.5) === (p.rating > 0)) agree++;
    out.feedback.agreementSamples = pairs.length;
    out.feedback.agreement = pairs.length ? r3(agree / pairs.length) : null;
    out.feedback.byAgent = db.prepare(
      `SELECT agent_id AS agent, COUNT(*) AS n, SUM(rating > 0) AS up, SUM(rating < 0) AS down FROM outcome_feedback WHERE ${ms('created_at')} > ? GROUP BY agent_id ORDER BY n DESC LIMIT 15`
    ).all(since);
  }
  return out;
}

// ── 3. Makers ───────────────────────────────────────────────────────────

const MAKER_SOURCES = [
  { table: 'creation_jobs', name: r => `Make: ${r.style || r.kind || 'unknown'}${r.kind && r.style ? ` ${r.kind}` : ''}`, cols: 'id, status, error, kind, style' },
  { table: 'music_jobs', name: () => 'Music', cols: 'id, status, error' },
  { table: 'worlds', name: () => 'Walkable worlds', cols: 'id, status, error' },
  { table: 'games', name: () => 'Platform games', cols: 'id, status, error' },
  { table: 'episodes', name: r => `Episodes${r.style ? `: ${r.style}` : ''}`, cols: 'id, status, error, style' },
];
const DONE = new Set(['completed', 'done', 'ready']);
const FAILED = new Set(['error', 'failed']);
// A job a restart or a person stopped is not the maker failing.
const INTERRUPTED = /interrupted by restart|process restarted|cancelled|canceled/i;

export function makersSection({ db = defaultDb, days = 7, now = Date.now() } = {}) {
  const since = now - days * DAY;
  const jobs = new Map(); // job id → maker name
  const makers = new Map();
  for (const src of MAKER_SOURCES) {
    if (!exists(db, src.table)) continue;
    let rows = [];
    try { rows = db.prepare(`SELECT ${src.cols} FROM ${src.table} WHERE ${ms('created_at')} > ?`).all(since); }
    catch (e) { console.error(`[learning-loop] ${src.table}:`, e.message); continue; }
    for (const r of rows) {
      const name = src.name(r);
      jobs.set(r.id, name);
      const m = makers.get(name) || { maker: name, jobs: 0, completed: 0, failed: 0, interrupted: 0, other: 0, errors: new Map(), mediaSeconds: 0, modelSeconds: 0 };
      m.jobs++;
      if (DONE.has(r.status)) m.completed++;
      else if (r.status === 'cancelled' || (FAILED.has(r.status) && INTERRUPTED.test(r.error || ''))) m.interrupted++;
      else if (FAILED.has(r.status)) m.failed++;
      else m.other++;
      if (FAILED.has(r.status) && r.error && !INTERRUPTED.test(r.error)) { const e = String(r.error).slice(0, 120); m.errors.set(e, (m.errors.get(e) || 0) + 1); }
      makers.set(name, m);
    }
  }
  let byKind = [];
  let unjoinedMedia = 0;
  if (exists(db, 'card_ledger')) {
    const ledger = db.prepare(`SELECT job, kind, card, SUM(seconds) AS s FROM card_ledger WHERE at > ? GROUP BY job, kind, card`).all(since);
    const k = new Map();
    for (const l of ledger) {
      const key = `${l.kind}|${l.card}`;
      k.set(key, (k.get(key) || 0) + (l.s || 0));
      const name = l.job ? jobs.get(l.job) : null;
      if (name) {
        const m = makers.get(name);
        if (l.kind === 'model') m.modelSeconds += l.s || 0; else m.mediaSeconds += l.s || 0;
      } else if (l.kind !== 'model') unjoinedMedia += l.s || 0;
    }
    byKind = [...k.entries()].map(([key, s]) => { const [kind, card] = key.split('|'); return { kind, card, seconds: Math.round(s) }; })
      .sort((a, b) => b.seconds - a.seconds);
  }
  const list = [...makers.values()].map(m => ({
    maker: m.maker, jobs: m.jobs, completed: m.completed, failed: m.failed, interrupted: m.interrupted, other: m.other,
    failRate: m.jobs ? r3(m.failed / m.jobs) : null,
    topError: [...m.errors.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null,
    mediaSeconds: Math.round(m.mediaSeconds), modelSeconds: Math.round(m.modelSeconds),
    secondsPerCompleted: m.completed ? Math.round((m.mediaSeconds + m.modelSeconds) / m.completed) : null,
  })).sort((a, b) => b.jobs - a.jobs);
  return {
    days, makers: list, ledgerByKind: byKind, unjoinedMediaSeconds: Math.round(unjoinedMedia),
    note: 'Card seconds are joined to a maker by job id. Looks jobs (restyle, motion, rigs…) live in memory and are not in a table, so their card time shows only under "by kind" and in "not tied to a listed job".',
  };
}

// ── 4. The world ────────────────────────────────────────────────────────

export function worldSection({ db = defaultDb, days = 7, now = Date.now() } = {}) {
  const since = now - days * DAY;
  const out = { days, outliers: [], outliersInWindow: 0, channels: 0, channelsWithErrors: 0, abWithData: [], abWithoutData: 0, abNote: null };
  if (exists(db, 'outlier_board')) {
    out.outliers = db.prepare(
      `SELECT video_id, title, channel_title, view_count, subscriber_count, outlier_ratio, outlier_tier, notes, ${ms('created_at')} AS at
       FROM outlier_board WHERE (outlier_tier IN ('big', 'mid') OR notes LIKE '%typical views%') ORDER BY at DESC LIMIT 10`
    ).all().map(r => ({ ...r, multiple: typicalMultiple(r.notes) }));
    out.outliersInWindow = out.outliers.filter(o => o.at > since).length;
  }
  if (exists(db, 'youtube_channels')) {
    const c = db.prepare(`SELECT COUNT(*) n, SUM(last_error IS NOT NULL AND last_error != '') e FROM youtube_channels WHERE active IS NULL OR active = 1`).get();
    out.channels = c.n || 0; out.channelsWithErrors = c.e || 0;
  }
  if (exists(db, 'ab_experiments')) {
    const hasEvents = exists(db, 'ab_events');
    const exps = db.prepare(`SELECT id, name, status, winner FROM ab_experiments ORDER BY created_at DESC LIMIT 50`).all();
    for (const x of exps) {
      const ev = hasEvents ? db.prepare(
        `SELECT variant, SUM(event_type = 'impression') imp, SUM(event_type = 'conversion') conv FROM ab_events WHERE experiment_id = ? GROUP BY variant`
      ).all(x.id) : [];
      const a = ev.find(e => e.variant === 'a') || {}, b = ev.find(e => e.variant === 'b') || {};
      if ((a.imp || 0) + (b.imp || 0) + (a.conv || 0) + (b.conv || 0) > 0) {
        out.abWithData.push({ id: x.id, name: x.name, status: x.status, winner: x.winner, a: { impressions: a.imp || 0, conversions: a.conv || 0 }, b: { impressions: b.imp || 0, conversions: b.conv || 0 } });
      } else out.abWithoutData++;
    }
    if (!out.abWithData.length) out.abNote = `${out.abWithoutData} experiment(s), none with recorded events: nothing records impressions automatically. Record results by hand in the A/B Testing panel.`;
  }
  return out;
}

export function typicalMultiple(notes) {
  const m = String(notes || '').match(/(\d+(?:\.\d+)?)\s*×/);
  return m ? parseFloat(m[1]) : null;
}

// ── All four ────────────────────────────────────────────────────────────

export function measureAll(opts = {}) {
  return { at: opts.now || Date.now(), revenue: revenueSection(opts), agents: agentsSection(opts), makers: makersSection(opts), world: worldSection(opts) };
}

// ── 5. Decisions ────────────────────────────────────────────────────────

/** Every number in the text, as written (commas dropped; "45%" → 45). */
export function numbersIn(text) {
  return (String(text || '').replace(/(\d),(?=\d{3}\b)/g, '$1').match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
}

function flatNumbers(v, acc = []) {
  if (typeof v === 'number' && Number.isFinite(v)) acc.push(v);
  else if (Array.isArray(v)) for (const x of v) flatNumbers(x, acc);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) flatNumbers(x, acc);
  else if (typeof v === 'string') for (const n of numbersIn(v)) acc.push(n);
  return acc;
}

/**
 * The fact-check rule for decisions: every number the text states must be one of the evidence's numbers,
 * as is, rounded, or as a percentage of a share. Returns { ok, unknown: [numbers not found] }.
 */
export function numbersGrounded(text, evidence) {
  const known = flatNumbers(evidence);
  const forms = new Set();
  for (const k of known) {
    forms.add(k); forms.add(Math.round(k)); forms.add(+k.toFixed(1)); forms.add(+k.toFixed(2)); forms.add(+k.toFixed(3));
    if (Math.abs(k) <= 1) { forms.add(Math.round(k * 100)); forms.add(+(k * 100).toFixed(1)); }
  }
  const unknown = numbersIn(text).filter(n => !forms.has(n));
  return { ok: unknown.length === 0, unknown };
}

const pct = x => `${Math.round(x * 100)}%`;

/**
 * Rules over the measurements. Each decision: { rule, key, type, title, recommendation, evidence, action }.
 * action.kind: 'goal' { objective, doneWhen } | 'experiment' { tunable, value, hypothesis } | 'note'.
 * `tunables` = { get(name), registry } so the experiment rule knows the live value and its bounds.
 */
export function ruleDecisions(m, { tunables = null } = {}) {
  const out = [];
  const A = m.agents, M = m.makers, W = m.world, R = m.revenue;

  // Goals running out of time → give a goal more time to finish (a bounded, reverted-if-worse experiment).
  if (A.executions >= 20 && A.timeouts >= 10 && A.timeouts / A.executions >= 0.1 && tunables) {
    const name = 'goals.run_wait_ms';
    const r = tunables.registry?.[name];
    const cur = tunables.get?.(name);
    if (r && Number.isFinite(cur) && cur < r.max) {
      const value = Math.min(r.max, cur + r.step * 4);
      const share = r3(A.timeouts / A.executions);
      out.push({
        rule: 'goal_timeouts', key: 'goal_timeouts', type: 'experiment',
        title: 'Goals are running out of time',
        recommendation: `${A.timeouts} of ${A.executions} goal runs in ${A.days} days ended in a timeout (${pct(share)}). Try a longer wait per goal, ${Math.round(cur / 1000)} s → ${Math.round(value / 1000)} s, and keep it only if the kernel measures no loss.`,
        evidence: { timeouts: A.timeouts, executions: A.executions, days: A.days, share, currentS: Math.round(cur / 1000), proposedS: Math.round(value / 1000) },
        action: { kind: 'experiment', tunable: name, value, hypothesis: `${A.timeouts} of ${A.executions} goal runs timed out in ${A.days} days; more time per run should complete more of them without lowering quality.` },
      });
    }
  }

  // An agent whose goals keep scoring low → find out why (a goal proposal).
  const fleetMean = A.meanQuality;
  for (const g of A.byAgent) {
    if (g.scored < 5 || g.mean == null || g.mean >= 0.3) continue;
    out.push({
      rule: 'agent_low_quality', key: `agent_low_quality:${g.agent}`, type: 'goal',
      title: `${g.agent} scores low`,
      recommendation: `${g.agent} averaged quality ${g.mean} over ${g.scored} scored goals in ${A.days} days (fleet ${fleetMean}); ${g.failed} failed. Find out why before it gets more goals.`,
      evidence: { agent: g.agent, mean: g.mean, scored: g.scored, failed: g.failed, fleetMean, days: A.days },
      action: { kind: 'goal', objective: `Find why agent ${g.agent} scores low: mean quality ${g.mean} over ${g.scored} goals in ${A.days} days, ${g.failed} failed. Read its lowest-scored goal_executions and name the cause.`, doneWhen: `the cause is written down citing at least two of ${g.agent}'s executions` },
    });
  }
  // A kind of goal well below the fleet → look at that kind.
  for (const k of A.byKind) {
    if (k.scored < 10 || k.mean == null || fleetMean == null || k.mean > fleetMean - 0.1) continue;
    out.push({
      rule: 'kind_low_quality', key: `kind_low_quality:${k.kind}`, type: 'goal',
      title: `Goals for "${k.kind}" score below the rest`,
      recommendation: `Goals for "${k.kind}" averaged ${k.mean} over ${k.scored} scored runs, against ${fleetMean} for all goals in ${A.days} days.`,
      evidence: { kind: k.kind, mean: k.mean, scored: k.scored, fleetMean, days: A.days },
      action: { kind: 'goal', objective: `Find why goals for "${k.kind}" average quality ${k.mean} (all goals ${fleetMean}) over ${k.scored} runs in ${A.days} days, and say what such a goal should ask for instead.`, doneWhen: `a written comparison of three low and three high "${k.kind}" executions` },
    });
  }
  // A kind of goal well above → note what works.
  for (const k of A.byKind) {
    if (k.scored < 10 || k.mean == null || fleetMean == null || k.mean < fleetMean + 0.1) continue;
    out.push({
      rule: 'kind_high_quality', key: `kind_high_quality:${k.kind}`, type: 'note',
      title: `Goals for "${k.kind}" work best`,
      recommendation: `Goals for "${k.kind}" averaged ${k.mean} over ${k.scored} scored runs, against ${fleetMean} for all goals in ${A.days} days.`,
      evidence: { kind: k.kind, mean: k.mean, scored: k.scored, fleetMean, days: A.days },
      action: { kind: 'note' },
    });
  }
  // The judge disagrees with the human → compare the cases.
  const F = A.feedback;
  if (F.agreementSamples >= 20 && F.agreement != null && F.agreement < 0.6) {
    out.push({
      rule: 'judge_disagrees', key: 'judge_disagrees', type: 'goal',
      title: 'The machine judge often disagrees with your votes',
      recommendation: `The machine judge agreed with your 👍/👎 on ${pct(F.agreement)} of ${F.agreementSamples} rated goals in ${A.days} days. Your votes are the better label; find what the judge misses.`,
      evidence: { agreement: F.agreement, samples: F.agreementSamples, days: A.days },
      action: { kind: 'goal', objective: `Compare ten goal executions where the machine judge and the human vote disagreed (agreement ${pct(F.agreement)} over ${F.agreementSamples} votes) and say what the judge in outcome-scorer.js misses.`, doneWhen: 'a written list of the judge\'s mistakes with the execution ids' },
    });
  }
  // A maker that fails often → find the cause.
  for (const k of M.makers) {
    if (k.failed < 3 || k.failRate == null || k.failRate < 0.25) continue;
    out.push({
      rule: 'maker_failing', key: `maker_failing:${k.maker}`, type: 'goal',
      title: `${k.maker} fails often`,
      recommendation: `${k.maker}: ${k.failed} of ${k.jobs} jobs failed in ${M.days} days${k.topError ? `; most common error: "${k.topError}"` : ''}.`,
      evidence: { maker: k.maker, failed: k.failed, jobs: k.jobs, failRate: k.failRate, days: M.days, topError: k.topError },
      action: { kind: 'goal', objective: `Find why ${k.maker} jobs fail: ${k.failed} of ${k.jobs} failed in ${M.days} days${k.topError ? `, most often with "${k.topError.slice(0, 80)}"` : ''}.`, doneWhen: `the cause is written down and the next ${k.maker} job completes` },
    });
  }
  // The most expensive maker per finished output → note.
  const priced = M.makers.filter(k => k.completed >= 2 && k.secondsPerCompleted != null).sort((a, b) => b.secondsPerCompleted - a.secondsPerCompleted);
  if (priced.length >= 2) {
    const k = priced[0];
    out.push({
      rule: 'maker_cost', key: `maker_cost:${k.maker}`, type: 'note',
      title: `${k.maker} costs the most card time per output`,
      recommendation: `${k.maker} used ${k.secondsPerCompleted} card seconds per finished output (${k.completed} finished in ${M.days} days); the next most is ${priced[1].maker} at ${priced[1].secondsPerCompleted}.`,
      evidence: { maker: k.maker, perOutput: k.secondsPerCompleted, completed: k.completed, days: M.days, nextMaker: priced[1].maker, next: priced[1].secondsPerCompleted },
      action: { kind: 'note' },
    });
  }
  // A video far above its channel's typical views → a draft idea for the studio (nothing published).
  const o = W.outliers.find(x => x.at > m.at - W.days * DAY && x.multiple != null && x.multiple >= 3);
  if (o) {
    out.push({
      rule: 'world_outlier', key: `world_outlier:${o.video_id}`, type: 'goal',
      title: 'A video far beat its channel',
      recommendation: `"${o.title}" on ${o.channel_title} drew ${o.multiple}× that channel's typical views. Worth a draft film idea in the same format.`,
      evidence: { multiple: o.multiple, title: o.title, channel: o.channel_title },
      action: { kind: 'goal', objective: `Draft (do not publish) a short film brief for the studio project in the format of "${String(o.title).slice(0, 90)}" (${o.channel_title}, ${o.multiple}× its typical views): what makes its hook work and one original idea in that format.`, doneWhen: 'a brief is saved as a draft; nothing is published' },
    });
  }
  // Revenue honesty.
  if (R.orders > 0 && R.attributed === 0) {
    out.push({
      rule: 'revenue_unattributed', key: 'revenue_unattributed', type: 'note',
      title: 'Orders arrive, none traced to Chandra\'s work',
      recommendation: `${R.orders} order(s) worth $${R.revenue} are recorded and 0 carry a Chandra tag, so no content can be credited yet.`,
      evidence: { orders: R.orders, revenue: R.revenue },
      action: { kind: 'note' },
    });
  }
  for (const t of R.byTopic.slice(0, 1)) {
    if (R.attributed < 2) break;
    out.push({
      rule: 'revenue_topic', key: `revenue_topic:${t.topic}`, type: 'note',
      title: `"${t.topic}" earned the most`,
      recommendation: `Orders traced to "${t.topic}": ${t.orders}, worth $${t.revenue}.`,
      evidence: { topic: t.topic, orders: t.orders, revenue: t.revenue },
      action: { kind: 'note' },
    });
  }
  // Self-check: a rule that states a number not in its evidence is a bug — drop it rather than show it.
  return out.filter(d => numbersGrounded(`${d.recommendation} ${d.title}`, d.evidence).ok || (console.error('[learning-loop] rule stated an ungrounded number:', d.rule), false));
}

const MODEL_PROMPT = `You read measurements of a local AI system (agents' goal quality, makers' jobs and card time, store orders, YouTube outliers).
Write at most 3 short observations a person should know that the listed decisions do not already say.
Use ONLY numbers that appear in the data, written exactly as they appear. Do not estimate, extrapolate or invent numbers.
Return JSON: {"notes":[{"title":"...","recommendation":"one or two sentences"}]}`;

/** Optional model pass: notes only (never actions), each refused unless every number it states is in the data. */
export async function modelNotes(m, decisions, { chat } = {}) {
  if (!chat) return { notes: [], refused: [] };
  const data = { agents: { ...m.agents, daily: undefined }, makers: m.makers.makers, revenue: { orders: m.revenue.orders, revenue: m.revenue.revenue, attributed: m.revenue.attributed }, outliers: m.world.outliers.slice(0, 5).map(o => ({ title: o.title, channel: o.channel_title, multiple: o.multiple })) };
  const raw = await chat([{ role: 'system', content: MODEL_PROMPT }, { role: 'user', content: JSON.stringify({ data, decisions: decisions.map(d => d.title) }) }]);
  let parsed = null;
  try { parsed = typeof raw === 'string' ? JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim()) : raw; }
  catch (e) { return { notes: [], refused: [{ reason: `reply was not JSON: ${e.message}` }] }; }
  const notes = [], refused = [];
  for (const n of (parsed?.notes || []).slice(0, 3)) {
    if (!n || typeof n.recommendation !== 'string') continue;
    const g = numbersGrounded(`${n.title || ''} ${n.recommendation}`, data);
    if (!g.ok) { refused.push({ title: n.title, recommendation: n.recommendation, reason: `numbers not in the data: ${g.unknown.join(', ')}` }); continue; }
    notes.push({ rule: 'model_note', key: `model_note:${String(n.title || n.recommendation).slice(0, 60)}`, type: 'note', title: String(n.title || 'Observation').slice(0, 120), recommendation: n.recommendation.slice(0, 500), evidence: { source: 'model, numbers checked against the measurements' }, action: { kind: 'note' } });
  }
  return { notes, refused };
}

// ── Storage ─────────────────────────────────────────────────────────────

export function ensureDecisionColumns(db = defaultDb) {
  db.exec(`CREATE TABLE IF NOT EXISTS learning_loop_decisions (
      id TEXT PRIMARY KEY, decision_type TEXT NOT NULL, input_data TEXT DEFAULT '{}', recommendation TEXT NOT NULL,
      confidence REAL DEFAULT 0.5, applied INTEGER DEFAULT 0, outcome TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS learning_loop_polls (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, trigger TEXT, polled INTEGER DEFAULT 0,
      new_orders INTEGER DEFAULT 0, attributed INTEGER DEFAULT 0, error TEXT);`);
  const cols = new Set(db.prepare(`PRAGMA table_info(learning_loop_decisions)`).all().map(c => c.name));
  for (const [c, t] of [['title', 'TEXT'], ['rule', 'TEXT'], ['rule_key', 'TEXT'], ['action', 'TEXT'], ['applied_at', 'INTEGER']]) {
    if (!cols.has(c)) db.exec(`ALTER TABLE learning_loop_decisions ADD COLUMN ${c} ${t}`);
  }
}

/** Store new decisions; one still waiting (same rule_key, not applied, < 7 days) is not stored again. */
export function storeDecisions(decisions, { db = defaultDb, now = Date.now() } = {}) {
  ensureDecisionColumns(db);
  const stored = [], skipped = [];
  for (const d of decisions) {
    const open = db.prepare(`SELECT id FROM learning_loop_decisions WHERE rule_key = ? AND applied = 0 AND created_at > ?`).get(d.key, now - 7 * DAY);
    if (open) { skipped.push({ key: d.key, existing: open.id }); continue; }
    const id = `lld_${now.toString(36)}_${randomUUID().slice(0, 6)}`;
    db.prepare(`INSERT INTO learning_loop_decisions (id, decision_type, input_data, recommendation, confidence, created_at, title, rule, rule_key, action)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, d.type, JSON.stringify(d.evidence || {}), d.recommendation, 1, now, d.title, d.rule, d.key, JSON.stringify(d.action || { kind: 'note' }));
    stored.push({ id, ...d });
  }
  return { stored, skipped };
}

function parse(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }

/** Decisions with what became of them: the goal's status and quality, or the experiment's verdict. */
export function listDecisions({ db = defaultDb, limit = 30 } = {}) {
  ensureDecisionColumns(db);
  const rows = db.prepare(`SELECT * FROM learning_loop_decisions ORDER BY created_at DESC LIMIT ?`).all(limit);
  const hasGoals = exists(db, 'goal_proposals'), hasExec = exists(db, 'goal_executions'), hasExp = exists(db, 'smk_experiments');
  return rows.map(r => {
    const action = parse(r.action, null) || { kind: 'note', legacy: true };
    const outcome = parse(r.outcome, r.outcome ? { text: r.outcome } : null);
    let followUp = null;
    if (outcome?.kind === 'goal' && outcome.goalId && hasGoals) {
      const g = db.prepare(`SELECT status FROM goal_proposals WHERE id = ?`).get(outcome.goalId);
      const e = hasExec ? db.prepare(`SELECT status, quality FROM goal_executions WHERE goal_id = ? ORDER BY started_at DESC LIMIT 1`).get(outcome.goalId) : null;
      followUp = { goalStatus: g?.status || 'gone', execution: e || null };
    } else if (outcome?.kind === 'experiment' && outcome.experimentId && hasExp) {
      const x = db.prepare(`SELECT verdict, reason, before_value, after_value FROM smk_experiments WHERE id = ?`).get(outcome.experimentId);
      followUp = x ? { verdict: x.verdict, reason: x.reason, before: x.before_value, after: x.after_value } : { verdict: 'gone' };
    }
    return { ...r, evidence: parse(r.input_data, {}), action, outcome, followUp };
  });
}

/**
 * Apply a decision: a goal proposal or a self-modification experiment. Notes cannot be applied.
 * deps.startExperiment is self-modification.js startExperiment (injected so tests need not load the kernel).
 */
export async function applyDecision(id, { db = defaultDb, startExperiment, now = Date.now() } = {}) {
  ensureDecisionColumns(db);
  const row = db.prepare(`SELECT * FROM learning_loop_decisions WHERE id = ?`).get(id);
  if (!row) return { applied: false, status: 404, reason: 'no such decision' };
  if (row.applied) return { applied: false, status: 409, reason: 'already applied', outcome: parse(row.outcome, row.outcome) };
  const action = parse(row.action, null);
  if (!action || action.kind === 'note') return { applied: false, status: 400, reason: 'this is a note: there is nothing to apply' };

  if (action.kind === 'goal') {
    db.exec(`CREATE TABLE IF NOT EXISTS goal_proposals (id TEXT PRIMARY KEY, objective TEXT NOT NULL, rationale TEXT, priority TEXT DEFAULT 'medium',
      builds_on TEXT, complexity TEXT DEFAULT 'moderate', status TEXT DEFAULT 'proposed', source TEXT DEFAULT 'goal-engine', chain_run_id TEXT,
      landscape_summary TEXT, created_at INTEGER, acted_at INTEGER)`);
    const objective = `${action.objective} (Done when: ${action.doneWhen})`;
    const recent = db.prepare(`SELECT id, objective FROM goal_proposals WHERE created_at > ? ORDER BY created_at DESC LIMIT 300`).all(now - 7 * DAY);
    const same = recent.find(r => sameJob(r.objective, objective));
    if (same) return { applied: false, status: 409, reason: 'a goal for the same job was proposed this week', goalId: same.id };
    const goalId = 'goal_' + randomUUID().replace(/-/g, '').slice(0, 10);
    db.prepare(`INSERT INTO goal_proposals (id, objective, rationale, priority, builds_on, complexity, status, source, created_at)
      VALUES (?, ?, ?, 'medium', ?, 'moderate', 'proposed', 'learning-loop', ?)`)
      .run(goalId, objective, `Learning Loop decision ${id}: ${row.recommendation}`.slice(0, 2000), `learning-loop:${id}`, now);
    const outcome = { kind: 'goal', goalId };
    db.prepare(`UPDATE learning_loop_decisions SET applied = 1, applied_at = ?, outcome = ? WHERE id = ?`).run(now, JSON.stringify(outcome), id);
    return { applied: true, outcome };
  }

  if (action.kind === 'experiment') {
    if (typeof startExperiment !== 'function') return { applied: false, status: 503, reason: 'the self-modification kernel is not available' };
    const r = await startExperiment({ tunable: action.tunable, value: action.value, hypothesis: action.hypothesis, source: `learning-loop:${id}`, rule: 'learning_loop' });
    if (!r?.started) return { applied: false, status: 409, reason: `the kernel did not start it: ${r?.reason || 'unknown'}`, detail: r };
    const outcome = { kind: 'experiment', experimentId: r.id, tunable: action.tunable, before: r.before, after: r.after };
    db.prepare(`UPDATE learning_loop_decisions SET applied = 1, applied_at = ?, outcome = ? WHERE id = ?`).run(now, JSON.stringify(outcome), id);
    return { applied: true, outcome };
  }
  return { applied: false, status: 400, reason: `unknown action ${action.kind}` };
}
