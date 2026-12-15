// Affect dials -> runtime settings (Phase E). Pure. The engine's behaviour dials (engine.js DIAL_NAMES, 0..1) reach three
// places, each bounded, and none can make an agent less careful than it already is:
//   approvals    risk_budget < ASK_SOONER_BELOW: a tool that decides per call whether a person is needed (`callGated`:
//                browser click/fill/navigate, email.send …) asks every time. Only ever adds an ask (approvalWith).
//   memory save  save_frequency > SAVE_MORE_ABOVE: a finished run is remembered in more detail (longer task and reply
//                excerpts). Never stores a reply the run would not store anyway (untrusted sources, memory: off).
//   recall       exploration_rate moves how many task-relevant memories the prompt carries by ±2 (default 6).
// No dial touches tools, permissions, privacy, policy or the model's temperature.

export const ASK_SOONER_BELOW = 0.35;
export const SAVE_MORE_ABOVE = 0.6;
export const RECALL_BASE = 6;

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Does this agent's state make it ask a person before this call, where the tool alone would not? */
export function asksSooner(dials, tool) {
  const r = num(dials?.risk_budget);
  return r !== null && r < ASK_SOONER_BELOW && tool?.callGated === true;
}

/** The approval decision with affect: the base decision, or an extra ask. Never turns a yes-needed into a no. */
export const approvalWith = (base, dials, tool) => !!base || asksSooner(dials, tool);

/** How many task-relevant memories to carry (RECALL_BASE ± 2), or RECALL_BASE without dials. */
export function recallCount(dials, base = RECALL_BASE) {
  const x = num(dials?.exploration_rate);
  if (x === null) return base;
  return x > 0.65 ? base + 2 : x < 0.35 ? Math.max(2, base - 2) : base;
}

/** How much of a finished run to remember: 'more' or 'normal'. */
export function saveDetail(dials) {
  const s = num(dials?.save_frequency);
  return s !== null && s > SAVE_MORE_ABOVE ? 'more' : 'normal';
}
