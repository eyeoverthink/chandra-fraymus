// The fleet's mood (Phase E): the mean valence and arousal of the agents whose feelings changed recently, so the global
// CTRNN's emotional feedback (server/intelligence/emotional-feedback.js) reflects the agents' feelings as well as the
// user's. Read-only. With affect off no agent has a saved state, fleetMood() is null and nothing changes.
import { db } from '../db.js';

export const FLEET_WINDOW_MS = 60 * 60_000;
export const FLEET_WEIGHT = 0.3;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** { agents, valence, arousal } over agent states saved in the last `windowMs`, or null when there are none. */
export function fleetMood({ now = Date.now(), windowMs = FLEET_WINDOW_MS } = {}) {
  let rows = [];
  try { rows = db.prepare("SELECT value FROM agent_memories WHERE category = 'affect' AND key = 'affect:state'").all(); }
  catch { return null; }
  let n = 0, v = 0, a = 0;
  for (const r of rows) {
    let saved; try { saved = JSON.parse(r.value); } catch { continue; }
    if (!saved?.state || !(now - (Number(saved.savedAt) || 0) <= windowMs)) continue;
    const sv = Number(saved.state.valence), sa = Number(saved.state.arousal);
    if (!Number.isFinite(sv) || !Number.isFinite(sa)) continue;
    n++; v += sv; a += sa;
  }
  return n ? { agents: n, valence: v / n, arousal: a / n } : null;
}

/** The user's emotion with the fleet's mood blended in at `weight`; unchanged without a fleet mood. Pure. */
export function blendFleetMood(emotion, fleet, weight = FLEET_WEIGHT) {
  if (!emotion || !fleet) return emotion;
  const w = clamp(Number(weight) || 0, 0, 1);
  return { ...emotion,
    valence: clamp((1 - w) * emotion.valence + w * fleet.valence, -1, 1),
    arousal: clamp((1 - w) * emotion.arousal + w * fleet.arousal, 0, 1),
    fleet: { agents: fleet.agents, valence: fleet.valence, arousal: fleet.arousal } };
}
