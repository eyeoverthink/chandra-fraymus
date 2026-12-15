// Affect engine: one agent's feelings. A port of Vaughn's fraymus.emotion.EmotionEngine (Java, decompiled
// 2026-12-10; see F:\Claude-Work\persona-emotion-re\REPORT.md) with its seven measured defects fixed:
//   D1 positive events fed fear: the Java appraisal had no event desirability, so (1 - valence) stood in for it.
//      Here every event carries desirability d in [-1, 1]; negative emotions scale with max(0, -d), positive ones
//      with max(0, d), and mood only amplifies (x0.5 .. x1.5).
//   D2 every body deviation felt bad: dimensions marked goodUp (energy, integrity, bond, coherence) only hurt when
//      below their set point, and a surplus adds a small bonus (at most +0.1 valence).
//   D3 load dropped the active emotions: state() carries everything and createAffect(params, state) restores it.
//   D4 fading re-appraised only the top emotion behind a relevance cliff: each emotion now decays on its own half-life
//      and keeps its own trigger.
//   D5 two bond values drifted apart: body.bond is the only bond.
//   D6 no detection: the caller (server/affect/appraiser.js, phase C) supplies appraisals; this file stays pure.
//   D7 marker recall counted stop-words: recallMarker drops them.
// Pure and deterministic: no clock, no randomness, no I/O. Time enters only as tick() calls and an optional `now`.
import { createHash } from 'node:crypto';

export const BODY_DIMS = ['energy', 'integrity', 'bond', 'uncertainty', 'novelty', 'coherence'];
export const GOOD_UP = new Set(['energy', 'integrity', 'bond', 'coherence']);
export const EMOTIONS = ['fear', 'anger', 'sadness', 'joy', 'pride', 'curiosity', 'surprise'];
export const DIAL_NAMES = ['risk_budget', 'exploration_rate', 'save_frequency', 'trust_weight', 'patience', 'learning_rate', 'focus'];
export const APPRAISAL_KEYS = ['goal_relevance', 'likelihood', 'control', 'caused_by_self', 'fairness', 'novelty', 'desirability'];

// Event types from the Java engine: dopamine change, body nudge, and (new) the event's default desirability.
export const EVENT_TYPES = {
  goal_progress: { dopamine: 0.3, desirability: 0.8 },
  goal_blocked: { dopamine: -0.3, desirability: -0.7 },
  surprise_positive: { dopamine: 0.5, desirability: 0.6 },
  surprise_negative: { dopamine: -0.4, desirability: -0.6 },
  loss: { dopamine: -0.5, body: ['integrity', -0.2], desirability: -0.9 },
  connection: { body: ['bond', 0.15], desirability: 0.5 },
  disconnect: { body: ['bond', -0.2], desirability: -0.5 },
  novel_input: { body: ['novelty', 0.3], desirability: 0 },
  routine: { body: ['novelty', -0.1], desirability: 0 },
  energy_drain: { body: ['energy', -0.2], desirability: -0.3 },
  energy_restore: { body: ['energy', 0.2], desirability: 0.3 },
};

// Java's behaviour-dial table: emotion -> [dial index, change per unit intensity].
const DIAL_EFFECTS = {
  fear: [[0, -0.4], [6, 0.3], [3, -0.2]],
  anger: [[0, 0.2], [6, 0.4], [4, -0.3]],
  sadness: [[2, 0.5], [1, -0.3], [4, 0.2]],
  joy: [[3, 0.3], [1, 0.2], [5, 0.2]],
  pride: [[3, 0.2], [5, 0.3]],
  curiosity: [[1, 0.5], [0, 0.2], [4, 0.1]],
  surprise: [[6, 0.3], [1, 0.2]],
};
const CONFLICT_PAIRS = [['fear', 'curiosity'], ['anger', 'sadness']];
const EMOTION_FLOOR = 0.05; // below this an emotion has faded out
const LOG_MAX = 200;
const APPROACH_FULL = 0.01; // a body move this size toward/away from its set point counts fully in valence

/** The Java engine's constants as parameters; server/affect/temperament.js derives per-agent values from traits. */
export const DEFAULT_PARAMS = Object.freeze({
  setPoints: { energy: 0.7, integrity: 0.9, bond: 0.6, uncertainty: 0.3, novelty: 0.4, coherence: 0.8 },
  bodyDecay: 0.05, arousalDecayGain: 0.03, dopamineDecay: 0.85, velocityDecay: 0.7,
  halfLife: { fear: 8, anger: 10, sadness: 14, joy: 6, pride: 8, curiosity: 5, surprise: 2 },
  threshold: { fear: 0.15, anger: 0.15, sadness: 0.15, joy: 0.15, pride: 0.15, curiosity: 0.1, surprise: 0.3 },
  gain: { fear: 1, anger: 1, sadness: 1, joy: 1, pride: 1, curiosity: 1, surprise: 1 },
  eventGain: {},            // { goal_blocked: { fear: 1.4 } }: extra gain for one emotion on one event type
  appraisalBias: {},        // { control: +0.1, … }: how this agent tends to read events (added before clamping)
  appetite: {},             // { novelty: 0.8 }: share of an upward gap on a two-sided dim that feels good, not bad
  socialGain: 1, socialThreshold: 0.3,
  dialBase: [0.5, 0.5, 0.3, 0.5, 0.5, 0.5, 0.5],
  standingConflicts: [],    // [{ name, text }]: tensions the persona always carries (its contradiction)
});

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const clamp01 = v => clamp(Number.isFinite(v) ? v : 0, 0, 1);
const round = v => Math.round(v * 1e6) / 1e6;

/** Merge partial params over DEFAULT_PARAMS (one level deep for the keyed tables). */
export function resolveParams(p = {}) {
  const d = DEFAULT_PARAMS;
  return {
    ...d, ...p,
    setPoints: { ...d.setPoints, ...p.setPoints },
    halfLife: { ...d.halfLife, ...p.halfLife },
    threshold: { ...d.threshold, ...p.threshold },
    gain: { ...d.gain, ...p.gain },
    eventGain: { ...p.eventGain },
    appraisalBias: { ...p.appraisalBias },
    appetite: { ...p.appetite },
    dialBase: Array.isArray(p.dialBase) && p.dialBase.length === DIAL_NAMES.length ? p.dialBase.slice() : d.dialBase.slice(),
    standingConflicts: Array.isArray(p.standingConflicts) ? p.standingConflicts.map(c => ({ ...c })) : [],
  };
}

function freshState(P) {
  const body = {}; const velocity = {};
  for (const k of BODY_DIMS) { body[k] = P.setPoints[k]; velocity[k] = 0; }
  return { body, velocity, prevBody: { ...body }, dopamine: 0, valence: 0, arousal: 0, emotions: {},
    social: { emotion: 'neutral', intensity: 0, empathyRead: 0 }, tick: 0, log: [] };
}

/**
 * One agent's affect. `state` (from a previous .state()) restores it exactly.
 * Returns { event, tick, readSocial, perturb, state, dials, conflicts, dominant, feel }.
 */
export function createAffect(params = {}, state = null) {
  const P = resolveParams(params);
  const S = state ? structuredClone(state) : freshState(P);
  for (const k of BODY_DIMS) { // tolerate a state saved under older parameters
    if (!Number.isFinite(S.body?.[k])) S.body[k] = P.setPoints[k];
    if (!Number.isFinite(S.velocity?.[k])) S.velocity[k] = 0;
    if (!Number.isFinite(S.prevBody?.[k])) S.prevBody[k] = S.body[k];
  }

  const perturb = (dim, delta) => {
    if (!BODY_DIMS.includes(dim) || !Number.isFinite(delta)) return false;
    S.velocity[dim] += delta;
    S.body[dim] = clamp01(S.body[dim] + delta);
    return true;
  };

  /** Hurt from being away from set points: goodUp dims hurt only below, the others both ways. */
  const deviation = () => Math.sqrt(BODY_DIMS.reduce((s, k) => {
    const gap = S.body[k] - P.setPoints[k];
    const hurt = GOOD_UP.has(k) ? Math.max(0, -gap) : gap < 0 ? -gap : gap * (1 - clamp01(P.appetite[k] ?? 0));
    return s + hurt * hurt;
  }, 0));

  const coreFeel = () => {
    // D8 (found while building): Java counted only the direction of each move, so a body drifting home by 1e-9
    // still added +0.05 valence for ever. A move of APPROACH_FULL or more counts in full, as in Java; smaller
    // moves count in proportion, so the term fades to zero at rest.
    let approach = 0;
    for (const k of BODY_DIMS) {
      const now = Math.abs(S.body[k] - P.setPoints[k]); const before = Math.abs(S.prevBody[k] - P.setPoints[k]);
      approach += clamp((before - now) / APPROACH_FULL, -1, 1) / BODY_DIMS.length;
    }
    const surplus = BODY_DIMS.reduce((s, k) => s + Math.max(0, S.body[k] - P.setPoints[k]) * (GOOD_UP.has(k) ? 1 : clamp01(P.appetite[k] ?? 0)), 0);
    S.valence = clamp(-deviation() + 0.5 * S.dopamine + 0.3 * approach + Math.min(0.1, 0.5 * surplus), -1, 1);
    const speed = BODY_DIMS.reduce((s, k) => s + Math.abs(S.velocity[k]), 0) / BODY_DIMS.length;
    S.arousal = clamp(speed + 0.4 * Math.abs(S.dopamine), 0, 1);
    S.prevBody = { ...S.body };
  };

  /** Appraisal -> candidate intensities (pure function of current mood and body). */
  const appraise = (type, a) => {
    const rel = a.goal_relevance, lk = a.likelihood, ct = a.control, cs = a.caused_by_self, fr = a.fairness, nv = a.novelty;
    const bad = Math.max(0, -a.desirability), good = Math.max(0, a.desirability);
    const moodNeg = 0.5 + (1 - S.valence) / 2, moodPos = 0.5 + (1 + S.valence) / 2; // x0.5 .. x1.5
    const raw = rel < 0.2 ? { surprise: nv * (1 - lk) } : {
      fear: rel * bad * lk * (1 - ct) * moodNeg,
      anger: rel * bad * (1 - cs) * ct * (1 - fr) * moodNeg,
      sadness: rel * bad * (1 - ct) * (1 - lk) * moodNeg,
      joy: rel * good * lk * moodPos,
      pride: rel * good * cs * moodPos,
      curiosity: rel * nv * ct * S.body.uncertainty,
      surprise: nv * (1 - lk),
    };
    const out = {};
    for (const [name, x] of Object.entries(raw)) {
      const v = x * P.gain[name] * (P.eventGain[type]?.[name] ?? 1);
      if (v > P.threshold[name]) out[name] = clamp01(v);
    }
    return out;
  };

  const dials = () => {
    const d = P.dialBase.slice();
    for (const [name, e] of Object.entries(S.emotions)) for (const [i, w] of DIAL_EFFECTS[name]) d[i] += w * e.intensity;
    d[5] += 0.3 * S.dopamine; d[4] += 0.2 * S.valence; d[6] += 0.2 * S.arousal;
    if (S.body.bond > 0.6) d[3] += (S.body.bond - 0.5) * 0.4;
    return Object.fromEntries(DIAL_NAMES.map((n, i) => [n, round(clamp01(d[i]))]));
  };

  const dominant = () => {
    let best = null;
    for (const [name, e] of Object.entries(S.emotions)) if (!best || e.intensity > best.intensity) best = { name, ...e };
    return best;
  };

  const conflicts = () => {
    const active = CONFLICT_PAIRS.filter(([a, b]) => S.emotions[a] && S.emotions[b]).map(p => p.join('-'));
    if (S.emotions.joy && S.social.emotion === 'guilt') active.push('joy-guilt');
    return { active, standing: P.standingConflicts.map(c => ({ ...c })) };
  };

  const feel = () => ({ valence: round(S.valence), arousal: round(S.arousal), dopamine: round(S.dopamine),
    deviation: round(deviation()), dominant: dominant(), emotions: structuredClone(S.emotions), social: { ...S.social, bond: round(S.body.bond) } });

  const readSocial = (userValence = 0, bondDelta = 0) => {
    const uv = clamp(Number(userValence) || 0, -1, 1), bd = clamp(Number(bondDelta) || 0, -1, 1);
    S.body.bond = clamp01(S.body.bond + bd);
    if (bd) S.velocity.bond += bd;
    const bond = S.body.bond, empathy = Math.abs(uv) * bond * P.socialGain;
    let emotion = 'neutral', intensity = 0;
    if (bd < -0.1 && bond > 0.3) { emotion = 'guilt'; intensity = Math.abs(bd) * bond; }
    else if (bd > 0.1) { emotion = 'gratitude'; intensity = bd * bond; }
    else if (empathy > P.socialThreshold) { emotion = uv > 0 ? 'shared_joy' : 'compassion'; intensity = empathy; }
    S.social = { emotion, intensity: round(clamp01(intensity)), empathyRead: uv };
  };

  /**
   * Apply one event. `event` = { type, trigger, appraisal: {goal_relevance…desirability}, userValence?, bondDelta?, body? }.
   * Unknown types are neutral (desirability 0 unless given). Returns { before, after, type, trigger, appraisal, added }.
   */
  const event = (event = {}) => {
    const before = feel();
    const type = String(event.type || 'neutral');
    const spec = EVENT_TYPES[type] || {};
    if (spec.dopamine) S.dopamine = clamp(S.dopamine + spec.dopamine, -1, 1);
    if (spec.body) perturb(...spec.body);
    for (const [k, v] of Object.entries(event.body || {})) perturb(k, v);
    coreFeel();
    const h = event.appraisal || {};
    const pick = (k, dflt) => (Number.isFinite(h[k]) ? h[k] : dflt) + (Number.isFinite(P.appraisalBias[k]) ? P.appraisalBias[k] : 0);
    const appraisal = {
      goal_relevance: clamp01(pick('goal_relevance', 0.5)), likelihood: clamp01(pick('likelihood', 0.5)),
      control: clamp01(pick('control', 0.5)), caused_by_self: clamp01(pick('caused_by_self', 0.5)),
      fairness: clamp01(pick('fairness', 0.5)), novelty: clamp01(pick('novelty', 0.5)),
      desirability: clamp(pick('desirability', spec.desirability ?? 0), -1, 1),
    };
    const trigger = String(event.trigger ?? type).slice(0, 300);
    const added = appraise(type, appraisal);
    for (const [name, x] of Object.entries(added)) { // saturating add; the stronger contribution names the trigger
      const old = S.emotions[name];
      const intensity = old ? 1 - (1 - old.intensity) * (1 - x) : x;
      S.emotions[name] = { intensity: round(intensity), trigger: !old || x >= old.intensity ? trigger : old.trigger };
    }
    if (event.userValence !== undefined || event.bondDelta !== undefined) {
      readSocial(event.userValence, event.bondDelta);
      coreFeel(); // the bond just moved: let the mood see it now, not a tick later (Java read social after the feel)
    }
    const record = { type, trigger, appraisal, added, before, after: feel() };
    S.log.push({ tick: S.tick, type, trigger, valence: record.after.valence, dominant: record.after.dominant?.name ?? null });
    if (S.log.length > LOG_MAX) S.log.splice(0, S.log.length - LOG_MAX);
    return record;
  };

  /** n ticks of time: body relaxes toward set points, dopamine and velocity fade, each emotion decays on its half-life. */
  const tick = (n = 1) => {
    const steps = Math.max(0, Math.min(10_000, Math.floor(Number(n) || 0)));
    for (let s = 0; s < steps; s++) {
      S.tick++;
      const rate = clamp(P.bodyDecay + S.arousal * P.arousalDecayGain, 0, 1);
      for (const k of BODY_DIMS) { S.body[k] += (P.setPoints[k] - S.body[k]) * rate; S.velocity[k] *= P.velocityDecay; }
      S.dopamine *= P.dopamineDecay;
      for (const [name, e] of Object.entries(S.emotions)) {
        const hl = Math.max(0.25, P.halfLife[name]);
        e.intensity = round(e.intensity * Math.pow(0.5, 1 / hl));
        if (e.intensity < EMOTION_FLOOR) delete S.emotions[name];
      }
      coreFeel();
      if (S.social.intensity > 0) {
        S.social.intensity = round(S.social.intensity * 0.85);
        if (S.social.intensity < EMOTION_FLOOR) S.social = { emotion: 'neutral', intensity: 0, empathyRead: S.social.empathyRead };
      }
    }
    return feel();
  };

  /** Put in the bond to the person now present (kept per person by the store). Not an event: no velocity, no approach. */
  const setBond = value => {
    if (!Number.isFinite(value)) return false;
    S.body.bond = clamp01(value);
    S.prevBody = { ...S.prevBody, bond: S.body.bond };
    const keepPrev = { ...S.prevBody };
    coreFeel();
    S.prevBody = keepPrev;
    return true;
  };

  return {
    event, tick, readSocial, perturb, setBond, dials, conflicts, dominant, feel,
    params: () => structuredClone(P),
    state: () => structuredClone(S),
  };
}

// ---- Somatic markers: a memory tagged with how it felt (stored by server/affect/store.js in phase C) ----

const STOP = new Set('a an and are as at be been but by for from has have he her his i if in into is it its me my of on or our she so than that the their them then there they this to was we were what when which who will with you your'.split(' '));
const words = s => String(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1 && !STOP.has(w));
export const markerHash = context => createHash('sha256').update(String(context)).digest('hex').slice(0, 16);

/** A marker for `context` from the affect's current feeling. `now` is supplied by the caller (ISO string). */
export function tagMarker(affect, context, now = null) {
  const f = affect.feel();
  return { hash: markerHash(context), context: String(context).slice(0, 500), valence: f.valence, arousal: f.arousal,
    emotion: f.dominant?.name ?? 'neutral', intensity: f.dominant?.intensity ?? 0, ts: now };
}

/** The marker matching `context`: exact hash first, else the most shared content words (stop-words ignored). */
export function recallMarker(markers, context) {
  const h = markerHash(context);
  const exact = markers.find(m => m.hash === h);
  if (exact) return exact;
  const want = new Set(words(context));
  let best = null, bestScore = 0;
  for (const m of markers) {
    const score = new Set(words(m.context)).size && [...new Set(words(m.context))].filter(w => want.has(w)).length;
    if (score > bestScore) { best = m; bestScore = score; }
  }
  return best;
}
