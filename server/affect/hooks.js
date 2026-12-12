// Affect hooks for the run loop (Phase D). fleet/runtime.js calls these three; nothing here throws into a run.
//   affectEnabled(agent, opts)   is affect on for this agent and run?
//   affectRunStart(agent, ctx)   before the first model call of a fresh run: a gut feeling about the task (a remembered
//                                somatic marker) and the person's message as Heart read it
//   affectRunEnd(agent, ctx)     when the run reaches a terminal status: progress or a blocked goal, remembered as a marker
// Off by default. On per agent with `affect: on` in its manifest, or for every agent with CHANDRA_AFFECT=1; `affect: off`
// always wins. Never for a private (pii/phi) or clinical agent, nor for a run that inherited privacy: a marker keeps the
// task's words. An agent with `context_blocks:` gets it only when the list names `affect`.
import { applyAffect, loadAffect } from './store.js';
import { runOutcomeEvent, userMessageEvent, gutFeelingEvent, noveltyEvent } from './appraiser.js';
import { senseTask } from './sense.js';

/** Is affect on for this agent (and this run)? `privateRun`: the run inherited privacy from its parent. */
export function affectEnabled(agent, { privateRun = false, env = process.env } = {}) {
  if (!agent || agent.affect === false || privateRun) return false;
  if (agent.privacy === 'pii' || agent.privacy === 'phi' || agent.policy === 'clinical') return false;
  if (Array.isArray(agent.contextBlocks) && !agent.contextBlocks.includes('affect')) return false;
  return agent.affect === true || env.CHANDRA_AFFECT === '1';
}

/** The agent's behaviour dials now (engine.js DIAL_NAMES), read-only, or null when they cannot be read. */
export function affectDials(agentId) {
  try { return loadAffect(agentId).affect.dials(); } catch (e) { console.error(`affect dials (${agentId}):`, e.message); return null; }
}

/** A run's terminal status -> the appraiser's terms, or null when the run did not end in a way worth feeling. */
export function outcomeOf(status, error = '') {
  if (status === 'done') return { status: 'done' };
  if (status === 'incomplete') return /^ran out of steps/.test(String(error || '')) ? { status: 'step_budget' } : { status: 'failed' };
  if (status === 'error' || status === 'timeout' || status === 'expired') return { status: status === 'expired' ? 'timeout' : status };
  return null; // cancelled, rejected, awaiting approval, still running: nothing to feel yet
}

/**
 * Before the first model call of a fresh run: the remembered feeling about something like this task (by meaning when the
 * memory search has vectors, else by words), how new the task is to this agent, and the person's message as Heart read
 * it. Async (one query embedding, at most SENSE_TIMEOUT_MS); never throws. `sense` replaces senseTask (tests). Returns
 * applyAffect's result plus `sensed` ({ markerBy, similarity, similarityBy }), or null when nothing applied.
 */
export async function affectRunStart(agent, { runId = null, userId = null, task = '', reading = null, now, sense = senseTask } = {}) {
  try {
    const events = [];
    const s = task ? await sense(agent.id, task) : null;
    const gut = gutFeelingEvent(s?.marker);
    if (gut) events.push(gut);
    const novel = noveltyEvent(s?.similarity, task);
    if (novel) events.push(novel);
    const msg = userMessageEvent(reading);
    if (msg) events.push(msg);
    if (!events.length) return null;
    const r = applyAffect(agent.id, events, { userId, runId, now });
    return { ...r, sensed: { markerBy: s?.markerBy ?? null, similarity: s?.similarity ?? null, similarityBy: s?.similarityBy ?? null } };
  } catch (e) { console.error(`affect run start (${agent?.id}):`, e.message); return null; }
}

/** When a run has ended. Remembers the task with how it felt (a somatic marker). `quality`: how good the reply looks. */
export function affectRunEnd(agent, { runId = null, userId = null, task = '', status, error = '', quality = null, now } = {}) {
  try {
    const o = outcomeOf(status, error);
    if (!o) return null;
    // quality (0..1, sense.js runQuality) only colours a finished run; a failure is a failure however it was worded
    const ev = runOutcomeEvent({ ...o, task, quality: o.status === 'done' && Number.isFinite(quality) ? quality : null });
    if (!ev) return null;
    return applyAffect(agent.id, [ev], { userId, runId, markContext: String(task || '').trim() || null, now });
  } catch (e) { console.error(`affect run end (${agent?.id}):`, e.message); return null; }
}
