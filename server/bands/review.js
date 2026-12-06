/**
 * Bands — the review (2026-12-06). How a gig is scored so a band is compared fairly with one agent alone, the band's
 * lift over solo work, pair chemistry, and the stay / rest / break-up rule.
 *  - Fair score: the judge half reads the final deliverable against the objective; the deterministic half is the MEAN
 *    of each turn's own deterministic score, so three members do not earn three times the tool-use points.
 *  - Lift only for goal gigs (the only work with a like-for-like solo baseline); other kinds are unrated.
 *  - Rule on the last 3 rated gigs: mean >= 0 ready; -0.05 <= mean < 0 rests BAND_REST_MS; < -0.05 breaks up.
 *    No gig for BAND_IDLE_MS breaks a band up as idle.
 */
import { db } from '../db.js';
import { getGig, getBand, updateGig, addChemistry, setBandStatus, breakUp } from './store.js';
import { judgeReply, deterministicSignals } from '../intelligence/outcome-scorer.js';
import { goalUtility } from '../intelligence/agent-quality.js';

export const BAND_REST_MS = Math.max(60_000, parseInt(process.env.BAND_REST_MS, 10) || 6 * 3_600_000);
export const BAND_IDLE_MS = 7 * 86_400_000;
const clamp01 = x => Math.max(0, Math.min(1, x));
const OK = new Set(['done', 'ok']);

export async function scoreGig({ objective, turns, judge = judgeReply, det = deterministicSignals }) {
  const dets = turns.map(t => det({ threadId: t.threadId, reply: t.reply }).score);
  const detMean = dets.length ? dets.reduce((a, b) => a + b, 0) / dets.length : 0;
  const good = turns.filter(t => OK.has(t.status) && String(t.reply || '').trim());
  if (!good.length) return { quality: Math.min(0.2, detMean * 0.4), detail: { deterministicMean: detMean, judge: null, turns: dets.length, reason: 'no turn finished' } };
  const final = good[good.length - 1];
  let j = null;
  try { j = await judge({ objective, reply: final.reply }); } catch (e) { j = { error: e.message }; }
  const judged = j && !j.error && typeof j.overall === 'number';
  const quality = clamp01(judged ? 0.5 * j.overall + 0.5 * detMean : detMean);
  return { quality, detail: { deterministicMean: detMean, judge: j, turns: dets.length, finalTurnThread: final.threadId } };
}

/** The expected quality of one agent alone on this goal: similar past single-agent work, else the fleet's 7-day mean. */
export function soloExpected(goal) {
  try { const u = goalUtility(goal); if (u?.expected != null) return u.expected; } catch (e) { console.error('[bands] goalUtility:', e.message); }
  try {
    const r = db.prepare(`SELECT AVG(quality) q FROM goal_executions WHERE quality IS NOT NULL AND agent_id NOT LIKE 'band:%' AND started_at > ?`).get(Date.now() - 7 * 86_400_000);
    return r?.q ?? null;
  } catch { return null; }
}

/** Store the gig's quality, baseline and lift; credit pair chemistry (rated gigs only); decide the band's status. */
export async function reviewGig(gigId, { quality, detail = null, solo = soloExpected, rated = true } = {}) {
  const gig = getGig(gigId);
  if (!gig) throw new Error(`no such gig: ${gigId}`);
  let expected = null, lift = null;
  if (gig.work_kind === 'goal' && rated) {
    let goal = null;
    try { goal = db.prepare(`SELECT * FROM goal_proposals WHERE id = ?`).get(gig.work_id); } catch (e) { if (!/no such table/.test(e.message)) console.error('[bands] goal lookup:', e.message); }
    goal ||= { id: gig.work_id, objective: gig.objective };
    expected = solo(goal);
    if (expected != null && quality != null) lift = quality - expected;
  }
  updateGig(gigId, { quality, solo_expected: expected, lift, detail: detail ? JSON.stringify(detail).slice(0, 8000) : null });
  if (lift != null) {
    const members = db.prepare(`SELECT DISTINCT agent_id FROM band_turns WHERE gig_id = ?`).all(gigId).map(r => r.agent_id);
    const pool = members.length >= 2 ? members : getBand(gig.band_id).members.map(m => m.agent_id);
    addChemistry(pool, lift);
  }
  // only a rated gig can change the stay / rest / break-up decision; an unrated one leaves the band as it is
  return { quality, soloExpected: expected, lift, decision: lift != null ? decideStatus(gig.band_id) : (getBand(gig.band_id)?.status || 'broken_up') };
}

export function decideStatus(bandId, { now = Date.now() } = {}) {
  const band = getBand(bandId);
  if (!band || band.status === 'broken_up') return 'broken_up';
  const last = db.prepare(`SELECT MAX(COALESCE(finished_at, created_at)) t FROM band_gigs WHERE band_id = ?`).get(bandId).t;
  if (now - (last || band.formed_at) > BAND_IDLE_MS) { breakUp(bandId, 'idle: no gig for 7 days'); return 'broken_up'; }
  const lifts = db.prepare(`SELECT lift FROM band_gigs WHERE band_id = ? AND lift IS NOT NULL ORDER BY COALESCE(finished_at, created_at) DESC LIMIT 3`).all(bandId).map(r => r.lift);
  if (lifts.length < 3) { if (band.status === 'resting' && (band.rest_until || 0) > now) return 'resting'; setBandStatus(bandId, 'ready'); return 'ready'; }
  const mean = lifts.reduce((a, b) => a + b, 0) / lifts.length;
  if (mean < -0.05) { breakUp(bandId, `mean lift ${mean.toFixed(3)} over the last 3 gigs is below -0.05: worse than one agent alone`); return 'broken_up'; }
  if (mean < 0) { setBandStatus(bandId, 'resting', { until: now + BAND_REST_MS }); return 'resting'; }
  setBandStatus(bandId, 'ready'); return 'ready';
}
