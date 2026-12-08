/**
 * Sequential A/B statistics — a peeking guard for conversion-rate experiments (pure: no DB, no clock).
 *
 * Why it exists (2026-12-07, R1-17 in F:/Claude-Work/chandra-competitive/2026-12-07/PLAN.md):
 * ab-engine.js called a winner the first time a fixed-horizon z-test gave p < 0.05. Checked after
 * every few events, that test calls a winner in an A/A experiment (no real difference) far more often
 * than 5 % of the time — test/ab-peeking.test.js measures it. Two rules fix it:
 *
 *   1. A sample size is planned before the test (baseline rate, smallest effect worth finding, alpha,
 *      power). No winner is called before both arms reach it, unless early stopping is asked for.
 *   2. The decision uses an always-valid p-value: the mixture sequential probability ratio test
 *      (mSPRT; Johari, Pekelis & Walsh, "Always valid inference", 2017), normal approximation for a
 *      difference of two proportions, mixing distribution N(0, τ²) with τ = the planned effect. Its
 *      false-positive rate stays ≤ alpha however often, and for however long, it is checked.
 *
 * The fixed-horizon p-value is still reported (as `fixedP`, with `naiveWouldCall`) so a person can see
 * what the old rule would have said; it never decides.
 */

const SQRT2 = Math.SQRT2;
const MIN_PER_ARM = 30;                 // under this the normal approximation is not worth reporting

/** Standard normal CDF (Abramowitz & Stegun 7.1.26 via erf, |error| < 1.5e-7). */
export function normalCdf(z) {
  const x = Math.abs(z) / SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Inverse standard normal CDF (Acklam's rational approximation, relative error < 1.2e-9). */
export function normalQuantile(p) {
  if (!(p > 0 && p < 1)) throw new Error('normalQuantile needs 0 < p < 1');
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - lo) return -normalQuantile(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

const clampRate = x => Math.min(0.999, Math.max(0.001, Number(x)));

/** Plan with defaults filled in: { baselineRate, mdeAbsolute, mdeRelative, alpha, power }. */
export function resolvePlan(plan = {}) {
  const baselineRate = clampRate(plan.baselineRate ?? 0.05);
  const alpha = Math.min(0.2, Math.max(0.001, Number(plan.alpha ?? 0.05)));
  const power = Math.min(0.99, Math.max(0.5, Number(plan.power ?? 0.8)));
  const raw = Number(plan.mde ?? 0.2);
  // a value ≥ the baseline cannot be an absolute lift worth planning for; read it as relative
  const relative = plan.relative ?? (plan.mde === undefined || raw >= baselineRate);
  // an already-resolved plan carries mdeAbsolute; resolving it again must not change it
  let mdeAbsolute = plan.mdeAbsolute != null ? Number(plan.mdeAbsolute) : relative ? baselineRate * raw : raw;
  mdeAbsolute = Math.min(0.999 - baselineRate, Math.max(1e-4, mdeAbsolute));
  return { baselineRate, mdeAbsolute, mdeRelative: mdeAbsolute / baselineRate, alpha, power };
}

function nForDelta(p1, delta, alpha, power) {
  const p2 = Math.min(0.999, p1 + delta);
  const pbar = (p1 + p2) / 2;
  const za = normalQuantile(1 - alpha / 2), zb = normalQuantile(power);
  const top = za * Math.sqrt(2 * pbar * (1 - pbar)) + zb * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2));
  return (top * top) / (delta * delta);
}

/** Visitors per arm a two-sided fixed-horizon test needs to find the planned effect with the planned power. */
export function plannedSampleSize(plan = {}) {
  const p = resolvePlan(plan);
  return Math.ceil(nForDelta(p.baselineRate, p.mdeAbsolute, p.alpha, p.power));
}

/** Smallest absolute (and relative) lift findable with `nPerArm` visitors per arm, at the plan's alpha and power. */
export function minimumDetectableEffect({ baselineRate = 0.05, nPerArm, alpha = 0.05, power = 0.8 } = {}) {
  const p1 = clampRate(baselineRate);
  const n = Math.max(1, Number(nPerArm) || 0);
  let lo = 1e-6, hi = 0.999 - p1;
  if (nForDelta(p1, hi, alpha, power) > n) return { absolute: null, relative: null, nPerArm: n, note: 'no lift up to 100 % is detectable with this few visitors' };
  for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (nForDelta(p1, mid, alpha, power) > n) lo = mid; else hi = mid; }
  return { absolute: hi, relative: hi / p1, nPerArm: n };
}

/** Two-sided fixed-horizon z-test p-value (pooled). Only valid if looked at once, at a size fixed in advance. */
export function fixedPValue({ nA, cA, nB, cB }) {
  if (nA < 1 || nB < 1) return 1;
  const pool = (cA + cB) / (nA + nB);
  if (pool <= 0 || pool >= 1) return 1;
  const se = Math.sqrt(pool * (1 - pool) * (1 / nA + 1 / nB));
  const z = (cB / nB - cA / nA) / se;
  return Math.min(1, 2 * (1 - normalCdf(Math.abs(z))));
}

/** mSPRT always-valid p-value for pB − pA = 0, mixing N(0, τ²). Valid at any stopping time. */
export function msprtPValue({ nA, cA, nB, cB, tau }) {
  if (nA < MIN_PER_ARM || nB < MIN_PER_ARM) return 1;
  const pool = (cA + cB) / (nA + nB);
  if (pool <= 0 || pool >= 1) return 1;
  const V = pool * (1 - pool) * (1 / nA + 1 / nB);
  const t2 = tau * tau;
  const theta = cB / nB - cA / nA;
  const logLambda = 0.5 * Math.log(V / (V + t2)) + (theta * theta * t2) / (2 * V * (V + t2));
  return Math.min(1, Math.exp(-logLambda));
}

/** Wald interval for the difference pB − pA, plus the relative lift. */
export function liftInterval({ nA, cA, nB, cB, alpha = 0.05 }) {
  if (nA < 1 || nB < 1) return { diff: 0, low: null, high: null, relative: null };
  const pA = cA / nA, pB = cB / nB;
  const se = Math.sqrt(pA * (1 - pA) / nA + pB * (1 - pB) / nB);
  const z = normalQuantile(1 - alpha / 2);
  const diff = pB - pA;
  return { diff, low: diff - z * se, high: diff + z * se, relative: pA > 0 ? diff / pA : null, level: 1 - alpha };
}

/**
 * Decide an experiment from its counts. `previousP` is the smallest always-valid p seen at earlier
 * looks (the always-valid p is a running minimum). Returns { winner: 'a'|'b'|null, reason, … }.
 * Reasons: below_minimum, below_planned_sample, not_significant, planned_sample_reached, sequential_evidence.
 */
export function decide({ nA, cA, nB, cB, plan = {}, allowEarlyStop = false, previousP = 1, looks = null }) {
  const p = resolvePlan(plan);
  const planned = plannedSampleSize({ baselineRate: p.baselineRate, mde: p.mdeAbsolute, relative: false, alpha: p.alpha, power: p.power });
  const n = Math.min(nA, nB);
  const current = msprtPValue({ nA, cA, nB, cB, tau: p.mdeAbsolute });
  const alwaysValidP = Math.min(Number.isFinite(previousP) ? previousP : 1, current);
  const fixedP = fixedPValue({ nA, cA, nB, cB });
  const reached = n >= planned;
  const rateA = nA ? cA / nA : 0, rateB = nB ? cB / nB : 0;
  const base = {
    alpha: p.alpha, plannedPerArm: planned, progress: Math.min(1, n / planned), reached,
    alwaysValidP, fixedP, naiveWouldCall: fixedP < p.alpha, looks,
    plan: p,
    minimumDetectableEffect: minimumDetectableEffect({ baselineRate: cA > 0 ? rateA : p.baselineRate, nPerArm: n, alpha: p.alpha, power: p.power }),
    lift: liftInterval({ nA, cA, nB, cB, alpha: p.alpha }),
  };
  if (n < MIN_PER_ARM) return { ...base, winner: null, reason: 'below_minimum', message: `Fewer than ${MIN_PER_ARM} visitors in an arm; nothing to say yet.` };
  if (!reached && !allowEarlyStop) {
    return { ...base, winner: null, reason: 'below_planned_sample',
      message: `${n} of ${planned} planned visitors per arm. No winner is called before the planned size${base.naiveWouldCall ? ' (a naive test would already call one; that is how peeking produces false winners)' : ''}.` };
  }
  if (alwaysValidP >= p.alpha) return { ...base, winner: null, reason: 'not_significant', message: `Always-valid p = ${alwaysValidP.toFixed(4)} ≥ ${p.alpha}; no winner yet.` };
  const winner = rateB > rateA ? 'b' : 'a';
  return { ...base, winner, reason: reached ? 'planned_sample_reached' : 'sequential_evidence',
    message: `Variant ${winner.toUpperCase()} wins: always-valid p = ${alwaysValidP.toExponential(2)} < ${p.alpha}, valid however often the test was checked.` };
}
