// Appraiser: what happened to an agent, as Chandra already measures it, -> affect engine events. No model calls.
// Each function takes plain numbers/strings from an existing module and returns an event for engine.event(), or null
// when nothing worth feeling happened. Pure. Sources:
//   run status + quality      server/intelligence/outcome-scorer.js scoreOutcome() -> { quality }
//   user rating (-1..1)       server/intelligence/outcome-feedback.js recordFeedback()
//   user's own words          server/fraymus/intelligence/heart.js analyze()/feel() -> { sentiment, primary, intensity, sarcasm }
//   trust outcome             server/intelligence/trust.js recordEvent()
//   task novelty              highest Vertiso recall similarity for the task (0..1)
//   a remembered feeling      server/affect/engine.js recallMarker()
import { clamp } from './engine.js';

const c01 = v => clamp(Number.isFinite(Number(v)) ? Number(v) : 0, 0, 1);
const c11 = v => clamp(Number.isFinite(Number(v)) ? Number(v) : 0, -1, 1);
const short = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);

const FAILED = new Set(['failed', 'error', 'errored', 'timeout', 'budget', 'step_budget', 'blocked']);

/**
 * A finished run. status 'done' with quality q: progress (good work, self-caused) or, below 0.5, a poor result the agent
 * owns. A failure: blocked; `errorKind` 'external' (a service, a missing file) means low control and not self-caused,
 * 'own' (its own bad tool call) means it could have done better. Cancelled or unknown status: nothing.
 */
export function runOutcomeEvent({ status, quality = null, errorKind = null, task = '' } = {}) {
  const trigger = short(task) || 'run';
  if (status === 'done' || status === 'completed') {
    const q = quality === null || quality === undefined ? 0.6 : c01(quality);
    if (q >= 0.5) {
      return { type: 'goal_progress', trigger, appraisal: { goal_relevance: 0.7, likelihood: q, control: 0.7, caused_by_self: 0.8, novelty: 0, desirability: clamp(0.4 + q * 0.6, 0, 1) } };
    }
    // poor work it owns: disappointment (sadness), read as "I could not do better this time"
    return { type: 'poor_result', trigger, appraisal: { goal_relevance: 0.7, likelihood: 0.4, control: 0.3, caused_by_self: 0.8, fairness: 0.7, novelty: 0, desirability: -(0.5 - q) * 2 } };
  }
  if (FAILED.has(status)) {
    const own = errorKind === 'own', ext = errorKind === 'external';
    return { type: 'goal_blocked', trigger, appraisal: { goal_relevance: 0.7, likelihood: 0.7, control: own ? 0.6 : ext ? 0.3 : 0.4,
      caused_by_self: own ? 0.7 : ext ? 0.2 : 0.5, fairness: ext ? 0.4 : 0.5, novelty: 0 } };
  }
  return null;
}

/** A person's rating of the agent's work, -1..1. Warmth or a cooling of the bond, felt in proportion: strong praise
 *  brings gratitude, mild praise shared joy, strong criticism guilt. */
export function feedbackEvent(rating, note = '') {
  const r = c11(rating);
  if (r === 0) return null;
  // its own types: 'connection'/'disconnect' also move the bond, and the bond must move once (bondDelta)
  return { type: r > 0 ? 'praise' : 'criticism', trigger: short(note) || (r > 0 ? 'praised' : 'criticised'),
    appraisal: { goal_relevance: 0.6, likelihood: 0.9, control: 0.5, caused_by_self: 0.7, fairness: 0.5 + 0.3 * r, novelty: 0, desirability: r },
    userValence: r, bondDelta: 0.15 * r }; // full praise (0.15) clears the engine's gratitude threshold (> 0.1)
}

/**
 * The person's message, as Heart read it. Mostly social (empathy, bond); anger aimed at the agent reads as unfair,
 * sarcasm as "this is not what it seems". Weak readings (intensity < 0.3) change nothing.
 */
export function userMessageEvent(reading) {
  if (!reading || c01(reading.intensity) < 0.3) return null;
  const s = c11(reading.sentiment ?? reading.valence);
  return { type: 'user_message', trigger: `user ${reading.primary || 'neutral'}`,
    appraisal: { goal_relevance: 0.3, likelihood: reading.sarcasm ? 0.3 : 0.7, control: 0.5, caused_by_self: 0.5,
      fairness: reading.primary === 'anger' ? 0.3 : 0.6, novelty: 0, desirability: 0.5 * s },
    userValence: s };
}

/** A trust event: kept promises draw the agent closer to the person, broken ones push it away. Social only. */
export function trustEvent(outcome) {
  const d = outcome === 'success' || outcome === 'ok' || outcome === true ? 0.05 : outcome === 'failure' || outcome === 'fail' || outcome === false ? -0.05 : 0;
  if (!d) return null;
  return { type: 'trust', trigger: 'trust', appraisal: { goal_relevance: 0, novelty: 0, desirability: 0 }, bondDelta: d };
}

/** How familiar a task is (highest memory similarity 0..1): unfamiliar wakes novelty, very familiar is routine. */
export function noveltyEvent(maxSimilarity, task = '') {
  if (maxSimilarity === null || maxSimilarity === undefined || !Number.isFinite(Number(maxSimilarity))) return null;
  const s = c01(maxSimilarity);
  const trigger = short(task) || 'task';
  if (s < 0.35) return { type: 'novel_input', trigger, appraisal: { goal_relevance: 0.5, likelihood: 0.5, control: 0.6, novelty: 1 - s, desirability: 0 } };
  if (s > 0.85) return { type: 'routine', trigger, appraisal: { goal_relevance: 0.3, likelihood: 0.9, novelty: 1 - s, desirability: 0 } };
  return null;
}

/** A remembered feeling about something like this task: a faint echo (30%) of how it felt last time. */
export function gutFeelingEvent(marker) {
  if (!marker || !Number.isFinite(marker.valence) || Math.abs(marker.valence) < 0.05 || !marker.emotion || marker.emotion === 'neutral') return null;
  return { type: 'gut_feeling', trigger: `remembered: ${short(marker.context)}`,
    appraisal: { goal_relevance: 0.5, likelihood: 0.6, control: 0.5, caused_by_self: 0.5, novelty: 0, desirability: c11(marker.valence * 0.3 * (1 + c01(marker.intensity))) } };
}
