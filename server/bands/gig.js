/**
 * Bands — the gig (2026-12-06). A band plays one piece of work round robin: for each round, each instrument in the
 * template's order, the member who plays it takes a turn on a fresh thread; the prompt carries the objective, the
 * member's part and what the earlier turns produced. A turn that fails is recorded and the next member continues; a
 * turn that stops for a person's approval is cancelled (a gig never holds the slot waiting for a person). Afterwards
 * the gig is scored fairly (review.js), a goal gig is written to goal_executions as `band:<id>`, a dream gig sends its
 * claimed dreams through the validated dream bridge, each member remembers its part, and the band's record is updated.
 */
import { db } from '../db.js';
import { getGig, getBand, getTemplate, listInstruments, updateGig, recordTurn } from './store.js';
import { scoreGig, reviewGig } from './review.js';
import { ensureGoalExecutionsTable } from '../intelligence/goal-executions-schema.js';
import { mayRecoverAtBoot } from '../config.js';

export const HANDOFF_CHARS = 5000;
const now = () => Date.now();
let playing = null;                       // the gig being played, system-wide (one at a time)
export const isGigPlaying = () => !!playing;
export const gigPlaying = () => playing;

const dreamIds = gig => String(gig.work_id || '').split(',').map(s => s.trim()).filter(Boolean);

/** Take the work so no one else plays it. Goals: proposed → executing. Dreams: dream_new → band_claimed. */
export function claimWork({ kind, id = null, ids = [] }) {
  if (kind === 'goal') {
    let r;
    try { r = db.prepare(`UPDATE goal_proposals SET status = 'executing', acted_at = ? WHERE id = ? AND status IN ('proposed', 'failed')`).run(now(), id); }
    catch (e) { return { ok: false, reason: `goal lookup failed: ${e.message}` }; }
    return r.changes ? { ok: true } : { ok: false, reason: 'taken: the goal is not waiting any more' };
  }
  if (kind === 'dream') {
    if (!ids.length) return { ok: false, reason: 'no dreams named' };
    const up = db.prepare(`UPDATE research_items SET status = 'band_claimed', fetched_at = ? WHERE id = ? AND source = 'dream' AND status = 'dream_new'`);
    let n = 0; db.transaction(() => { for (const d of ids) n += up.run(now(), d).changes; })();
    return n ? { ok: true, claimed: n } : { ok: false, reason: 'taken: none of the dreams is waiting any more' };
  }
  return { ok: true };   // research, request, studio: nothing to claim
}

export function turnPrompt({ objective, band, template, instrument, round, rounds, workSoFar }) {
  const before = workSoFar.length
    ? workSoFar.map(w => `--- ${w.member} (${w.instrument}${w.status !== 'done' ? `, ${w.status}` : ''}):\n${w.text}`).join('\n\n')
    : '(you play first; nothing has been done yet)';
  let handoff = before;
  if (handoff.length > HANDOFF_CHARS) handoff = `…(earlier parts trimmed)\n${handoff.slice(-HANDOFF_CHARS)}`;
  return [
    `You are playing in a band called "${band.name}" (${template.name}). The band works on one piece of work, each member in turn.`,
    `THE WORK: ${objective}`,
    `YOUR INSTRUMENT: ${instrument.name}. Your part: ${instrument.part}`,
    `Round ${round} of ${rounds}. What the band has done so far:`,
    handoff,
    `Add your part now. Use real tools where your part needs them. Do not redo the others' parts and do not claim work you did not do. End your reply with one line starting "ADDED:" that says what you added.`,
  ].join('\n\n');
}

async function defaults() {
  const rt = await import('../fleet/runtime.js');
  const { tunable } = await import('../intelligence/tunables.js');
  const { storeMemory } = await import('../fleet/agent-memory.js');
  const { translateDreamsByIds } = await import('../intelligence/dream-bridge.js');
  return { runAgent: rt.runAgentAndWait, cancel: rt.cancelRun, timeoutMs: tunable('goals.run_wait_ms', 600_000), memory: storeMemory, translate: translateDreamsByIds };
}

function ensureExecColumns() {
  ensureGoalExecutionsTable();
  for (const c of ['quality REAL', 'quality_detail TEXT']) { try { db.prepare(`ALTER TABLE goal_executions ADD COLUMN ${c}`).run(); } catch (e) { if (!/duplicate column/.test(e.message)) console.error('[bands] goal_executions column:', e.message); } }
}

export async function playGig(gigId, injected = {}) {
  const gig = getGig(gigId);
  if (!gig) throw new Error(`no such gig: ${gigId}`);
  if (playing) return { status: 'queued', reason: `gig ${playing} is playing` };
  playing = gigId;                         // taken before any await: two callers can never both pass the check above
  let band = null, prior = null;
  const restore = () => { if (band && prior) { try { db.prepare(`UPDATE bands SET status = ? WHERE id = ? AND status = 'playing'`).run(prior, band.id); } catch (e) { console.error('[bands] restore status:', e.message); } } };
  try {
    const d = { score: scoreGig, ...(injected.runAgent ? {} : await defaults()), ...injected };
    band = getBand(gig.band_id);
    if (!band || band.status === 'broken_up' || band.members.length < 2) {
      const reason = 'the band broke up before it played';
      updateGig(gigId, { status: 'failed', result: reason, finished_at: now() });
      return { status: 'failed', reason };
    }
    const template = getTemplate(band.template_id);
    const instruments = Object.fromEntries(listInstruments().map(i => [i.id, i]));
    const brokenUp = d.isBrokenUp || (() => getBand(band.id)?.status === 'broken_up');

    const claim = claimWork({ kind: gig.work_kind, id: gig.work_id, ids: gig.work_kind === 'dream' ? dreamIds(gig) : [] });
    if (!claim.ok) { updateGig(gigId, { status: 'failed', result: claim.reason, finished_at: now() }); return { status: 'failed', reason: claim.reason }; }

    prior = band.status === 'playing' ? 'ready' : band.status;
    db.prepare(`UPDATE bands SET status = 'playing' WHERE id = ? AND status <> 'broken_up'`).run(band.id);
    const started = now();
    updateGig(gigId, { status: 'playing', started_at: started });
    const turns = [], workSoFar = [];
    for (let round = 1; round <= template.rounds; round++) {
      for (let pos = 0; pos < template.instruments.length; pos++) {
        if (brokenUp()) break;
        const insId = template.instruments[pos];
        const member = getBand(band.id).members.find(m => m.instrument === insId);
        if (!member) { recordTurn(gigId, { round, position: pos, agentId: '(none)', instrument: insId, status: 'no_member', excerpt: `nobody plays ${insId} any more` }); continue; }
        const t0 = now();
        let res, status, text = '';
        try {
          res = await d.runAgent('system', member.agent_id, turnPrompt({ objective: gig.objective, band, template, instrument: instruments[insId], round, rounds: template.rounds, workSoFar }), null, d.timeoutMs, { fanout: true });
          status = res?.status === 'done' ? 'done' : res?.status || 'error';
          text = String(res?.lastReply || '');
          if (status === 'awaiting_approval') {
            try { d.cancel(res.runId, 'a band turn does not wait for approval'); } catch (e) { console.error('[bands] cancel:', e.message); }
            let tool = 'a tool';
            try { tool = db.prepare(`SELECT tool FROM approvals WHERE run_id = ? ORDER BY created_at DESC LIMIT 1`).get(res.runId)?.tool || tool; } catch { /* no approvals table in tests */ }
            status = 'needed_approval'; text = `needed approval for ${tool}; skipped so the band could go on`;
          }
        } catch (e) { status = 'error'; text = `turn failed: ${e.message}`; }
        recordTurn(gigId, { round, position: pos, agentId: member.agent_id, instrument: insId, runId: res?.runId || null, threadId: res?.threadId || null, status, ms: now() - t0, excerpt: text });
        turns.push({ agentId: member.agent_id, instrument: insId, round, threadId: res?.threadId || null, reply: text, status });
        workSoFar.push({ member: member.agent_id, instrument: instruments[insId].name, status, text: text.slice(0, 2000) });
      }
      if (brokenUp()) break;
    }

    let { quality, detail } = await d.score({ objective: gig.objective, turns });
    const finished = now();
    const anyDone = turns.some(t => t.status === 'done');
    // done = the last instrument of the last round finished; an early member's notes are not the deliverable
    const lastIns = template.instruments[template.instruments.length - 1];
    const completed = turns.some(t => t.round === template.rounds && t.instrument === lastIns && t.status === 'done');
    if (!completed && quality > 0.2) { detail = { ...(detail || {}), cappedFrom: quality, cap: 'the last instrument did not finish' }; quality = 0.2; }
    const last = [...turns].reverse().find(t => t.status === 'done') || turns[turns.length - 1];
    if (gig.work_kind === 'goal') {
      ensureExecColumns();
      db.prepare(`INSERT INTO goal_executions (id, goal_id, agent_id, thread_id, status, trigger, reply_excerpt, started_at, finished_at, duration_ms, quality, quality_detail)
        VALUES (?, ?, ?, ?, ?, 'band', ?, ?, ?, ?, ?, ?)`).run(`gx_band_${gigId}`, gig.work_id, `band:${band.id}`, last?.threadId || null, completed ? 'completed' : 'failed',
        String(last?.reply || '').slice(0, 2000), started, finished, finished - started, quality, JSON.stringify(detail || {}).slice(0, 8000));
      try { db.prepare(`UPDATE goal_proposals SET status = ?, acted_at = ? WHERE id = ?`).run(completed ? 'completed' : 'failed', finished, gig.work_id); } catch (e) { console.error('[bands] goal status:', e.message); }
    } else if (gig.work_kind === 'dream') {
      try { await d.translate(dreamIds(gig)); } catch (e) { console.error('[bands] dream translate:', e.message); }
    }
    for (const t of turns) {
      try { d.memory(t.agentId, 'outcome', `band:${gigId}:${t.instrument}`, `In band "${band.name}" I played ${t.instrument} on: ${gig.objective.slice(0, 200)}. My part (${t.status}): ${String(t.reply).slice(0, 400)}. The gig scored ${quality.toFixed(2)}.`, { confidence: Math.max(0.05, Math.min(0.99, quality)), source: 'bands' }); }
      catch (e) { console.error('[bands] memory:', e.message); }
    }
    updateGig(gigId, { status: completed ? 'scored' : 'failed', finished_at: finished, thread_id: last?.threadId || null, result: String(last?.reply || '').slice(0, 4000) });
    restore();                             // back to its earlier status before the review decides the next one
    // no turn finished (the model pool down, every turn timed out): not the band's fault, so no lift
    const review = await reviewGig(gigId, { quality, detail, solo: d.solo, rated: anyDone });
    return { status: completed ? 'scored' : 'failed', quality, ...review };
  } finally { restore(); playing = null; }
}

/** Close gigs a dead process left playing (or older than `before`), free their bands, return their goals to the queue
 *  and their claimed dreams to waiting. The gig this process is playing right now is never touched. */
export function sweepInterruptedGigs({ before = Date.now(), claimedOlderThan = before, staleQueuedBefore = null } = {}) {
  const out = { gigs: 0, dreams: 0 };
  if (!mayRecoverAtBoot()) return out;   // a test process on the real data folder never closes live gigs
  let stuck = [];
  try { stuck = db.prepare(`SELECT id, band_id, work_kind, work_id FROM band_gigs WHERE status = 'playing' AND COALESCE(started_at, created_at) < ?`).all(before).filter(g => g.id !== playing); }
  catch (e) { if (!/no such table/.test(e.message)) console.error('[bands] sweep:', e.message); return out; }
  for (const g of stuck) {
    db.prepare(`UPDATE band_gigs SET status = 'failed', result = 'interrupted by restart', finished_at = ? WHERE id = ?`).run(now(), g.id);
    db.prepare(`UPDATE bands SET status = 'ready' WHERE id = ? AND status = 'playing'`).run(g.band_id);
    if (g.work_kind === 'goal') { try { db.prepare(`UPDATE goal_proposals SET status = 'proposed' WHERE id = ? AND status = 'executing'`).run(g.work_id); } catch (e) { console.error('[bands] sweep goal:', e.message); } }
    out.gigs++;
  }
  if (staleQueuedBefore) {   // a gig the manager created but never played (two ticks overlapped); handed-in gigs wait their turn
    try { out.queued = db.prepare(`UPDATE band_gigs SET status = 'failed', result = 'never played: queued by the manager and left behind', finished_at = ? WHERE status = 'queued' AND handed_by IS NULL AND created_at < ?`).run(now(), staleQueuedBefore).changes; }
    catch (e) { if (!/no such table/.test(e.message)) console.error('[bands] sweep queued:', e.message); }
  }
  try { out.dreams = db.prepare(`UPDATE research_items SET status = 'dream_new' WHERE source = 'dream' AND status = 'band_claimed' AND fetched_at < ?`).run(claimedOlderThan).changes; }
  catch (e) { if (!/no such table/.test(e.message)) console.error('[bands] sweep dreams:', e.message); }
  return out;
}
