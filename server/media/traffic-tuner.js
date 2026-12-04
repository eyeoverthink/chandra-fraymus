// Traffic tuner — Chandra retimes a city's traffic lights, and keeps a new plan only when it is measured better.
//
// Pure: no DOM, network, clock or database. The search runs on the routed-trip simulator (traffic-network.js),
// which is trusted only while both gates pass (junction lab vs Webster, network vs the lab and vs Webster's
// uniform delay). A tuning refuses to start without them.
//
// The discipline is the self-modification kernel's, applied to a city:
//   1. Search on a few seeds: a shared cycle first, then the junctions where cars wait longest, one change at a
//      time (offset ±¼ and ±⅛ of a cycle, split ±0.1). A change is taken only if it lowers mean delay on EVERY
//      search seed (paired: same arrivals) and by at least `minStep` overall.
//   2. Judge on fresh seeds the search never saw: the tuned plan against the starting plan, paired. Kept only if
//      mean delay falls by at least `minGain`, a one-sided sign-flip test gives p ≤ `maxP`, and no run loses a car
//      or locks up. Otherwise the starting plan stays and the result says why.
// Search seeds pick the moves; hold-out seeds decide. A plan that only fits its own seeds is reverted.

import { simulateNetwork, defaultTiming, route } from './traffic-network.js';
import { rng } from './traffic-lab.js';

export const TUNER = Object.freeze({
  searchSeeds: [101, 102, 103],
  holdoutSeeds: [201, 202, 203, 204, 205, 206],
  duration: 1800, warmup: 600,
  cycles: [45, 60, 75, 90],
  topJunctions: 10, maxRounds: 3,
  splitStep: 0.1, splitMin: 0.25, splitMax: 0.75,
  minStep: 0.005, minGain: 0.02, maxP: 0.05,
});

const mean = xs => xs.reduce((s, x) => s + x, 0) / xs.length;
const clone = timing => Object.fromEntries(Object.entries(timing).map(([k, v]) => [k, { ...v }]));
const mod = (x, m) => ((x % m) + m) % m;

// One-sided exact sign-flip test: the share of sign assignments whose mean is at least the observed one.
export function signFlipP(diffs) {
  const n = diffs.length;
  if (!n) return 1;
  if (n > 16) throw new Error('signFlipP: at most 16 pairs');
  const obs = mean(diffs);
  let hits = 0;
  for (let m = 0; m < 1 << n; m++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += (m >> i) & 1 ? -diffs[i] : diffs[i];
    if (s / n >= obs - 1e-12) hits++;
  }
  return hits / (1 << n);
}

// Trips between the map's edge entries (dead ends well away from the centre): invented demand, said as such.
export function edgeDemand(net, { vph = 2400, pairs = 120, seed = 7, minR = null } = {}) {
  const radius = Math.max(...net.nodes.map(n => Math.hypot(n.x, n.z)));
  const r0 = minR ?? radius * 0.75;
  const gates = net.nodes.filter(n => n.degree === 1 && Math.hypot(n.x, n.z) > r0).map(n => n.id);
  const ok = [];
  for (const a of gates) for (const b of gates) if (a !== b && route(net, a, b)) ok.push([a, b]);
  if (!ok.length) return { trips: [], entries: gates.length, pairs: 0 };
  const r = rng(seed), trips = [];
  for (let i = 0; i < pairs; i++) { const [a, b] = ok[Math.floor(r() * ok.length)]; trips.push({ from: a, to: b, vph: vph / pairs }); }
  return { trips, entries: gates.length, pairs: ok.length };
}

// Runs one timing plan on a list of seeds.
export function evaluate(net, trips, timing, seeds, cfg = TUNER) {
  const runs = seeds.map(seed => simulateNetwork(net, { trips, timing, seed, duration: cfg.duration, warmup: cfg.warmup }));
  const nodeWait = {};
  for (const r of runs) for (const [k, v] of Object.entries(r.nodeWait || {})) nodeWait[k] = (nodeWait[k] || 0) + v / runs.length;
  return {
    delays: runs.map(r => r.meanDelay ?? Infinity),
    mean: mean(runs.map(r => r.meanDelay ?? Infinity)),
    stops: mean(runs.map(r => r.stopsPerTrip ?? 0)),
    trips: runs.reduce((s, r) => s + r.trips, 0),
    ok: runs.every(r => r.conserved && !r.stuck && r.meanDelay != null),
    nodeWait,
  };
}

// The changes tried at one junction.
export function junctionMoves(tm, cfg = TUNER) {
  const c = tm.cycle, out = [];
  for (const f of [0.25, -0.25, 0.125, -0.125]) out.push({ what: `offset ${f > 0 ? '+' : '−'}${Math.abs(f) === 0.25 ? '¼' : '⅛'} cycle`, tm: { ...tm, offset: +mod((tm.offset || 0) + f * c, c).toFixed(2) } });
  for (const d of [cfg.splitStep, -cfg.splitStep]) {
    const s = +(tm.split + d).toFixed(3);
    if (s >= cfg.splitMin - 1e-9 && s <= cfg.splitMax + 1e-9) out.push({ what: `split ${d > 0 ? '+' : '−'}${cfg.splitStep}`, tm: { ...tm, split: s } });
  }
  return out;
}

// A candidate is taken only if it is better on every paired seed and by minStep overall.
const dominates = (cand, cur, minStep) => cand.ok && cand.delays.every((d, i) => d < cur.delays[i]) && cand.mean <= cur.mean * (1 - minStep);

export function tuneSignals(net, { trips, timing = defaultTiming(net), gates, onProgress = () => {}, ...over } = {}) {
  const cfg = { ...TUNER, ...over };
  if (!gates?.lab?.pass || !gates?.network?.pass) return { verdict: 'refused', reason: 'simulator_not_validated: both traffic gates must pass before the simulator may judge a plan' };
  if (!trips?.length) return { verdict: 'refused', reason: 'no_demand: no routable trips between the map edges' };
  if (!Object.keys(timing).length) return { verdict: 'refused', reason: 'no_signals: the street network has no signalised junction' };
  const start = clone(timing);
  let evals = 0;
  const ev = (t, seeds) => { evals++; return evaluate(net, trips, t, seeds, cfg); };
  const base = ev(start, cfg.searchSeeds);
  if (!base.ok) return { verdict: 'refused', reason: 'baseline_not_sound: the starting plan loses cars or locks up at this demand', baseline: base.mean };
  let cur = clone(start), curEv = base;
  const changes = [];
  onProgress({ stage: 'searching: shared cycle', search: { start: base.mean, now: base.mean }, evals });

  // 1. A shared cycle (offsets keep their place within it).
  const c0 = Object.values(cur)[0].cycle;
  let best = null;
  for (const c of cfg.cycles) {
    if (c === c0) continue;
    const t = clone(cur);
    for (const tm of Object.values(t)) { tm.offset = +(mod(tm.offset || 0, tm.cycle) * c / tm.cycle).toFixed(2); tm.cycle = c; }
    const e = ev(t, cfg.searchSeeds);
    if (dominates(e, curEv, cfg.minStep) && (!best || e.mean < best.e.mean)) best = { t, e, c };
  }
  if (best) { changes.push({ junction: 'all', what: `cycle ${c0} → ${best.c} s`, before: +curEv.mean.toFixed(2), after: +best.e.mean.toFixed(2) }); cur = best.t; curEv = best.e; }

  // 2. Junctions where cars wait longest, one change at a time.
  for (let round = 1; round <= cfg.maxRounds; round++) {
    const worst = Object.entries(curEv.nodeWait).filter(([k]) => cur[k]).sort((a, b) => b[1] - a[1]).slice(0, cfg.topJunctions).map(([k]) => k);
    let improved = false;
    for (const [i, node] of worst.entries()) {
      onProgress({ stage: `searching: round ${round}, junction ${i + 1} of ${worst.length}`, search: { start: base.mean, now: curEv.mean }, evals, changes: changes.length });
      let pick = null;
      for (const mv of junctionMoves(cur[node], cfg)) {
        const t = clone(cur); t[node] = mv.tm;
        const e = ev(t, cfg.searchSeeds);
        if (dominates(e, curEv, cfg.minStep) && (!pick || e.mean < pick.e.mean)) pick = { t, e, what: mv.what };
      }
      if (pick) {
        changes.push({ junction: Number(node), x: +net.nodes[node].x.toFixed(1), z: +net.nodes[node].z.toFixed(1), what: pick.what, before: +curEv.mean.toFixed(2), after: +pick.e.mean.toFixed(2) });
        cur = pick.t; curEv = pick.e; improved = true;
      }
    }
    if (!improved) break;
  }

  // 3. Judge on seeds the search never saw.
  onProgress({ stage: 'judging on fresh seeds', search: { start: base.mean, now: curEv.mean }, evals, changes: changes.length });
  const search = { before: +base.mean.toFixed(2), after: +curEv.mean.toFixed(2), seeds: cfg.searchSeeds };
  if (!changes.length) return { verdict: 'reverted', reason: 'no_change_found: no single change beat the starting plan on every search seed', plan: start, start, changes, search, evals };
  const hb = ev(start, cfg.holdoutSeeds), ha = ev(cur, cfg.holdoutSeeds);
  const diffs = hb.delays.map((d, i) => d - ha.delays[i]);
  const gain = 1 - ha.mean / hb.mean, p = signFlipP(diffs), wins = diffs.filter(d => d > 0).length;
  const holdout = { before: +hb.mean.toFixed(2), after: +ha.mean.toFixed(2), gain: +gain.toFixed(4), p: +p.toFixed(4), wins, of: diffs.length,
    stopsBefore: +hb.stops.toFixed(2), stopsAfter: +ha.stops.toFixed(2), seeds: cfg.holdoutSeeds };
  const why = !ha.ok ? 'the tuned plan lost cars or locked up on a fresh seed'
    : gain < cfg.minGain ? `on fresh seeds mean delay fell ${(gain * 100).toFixed(1)} %, under the ${cfg.minGain * 100} % needed`
    : p > cfg.maxP ? `the gain on fresh seeds could be chance (p = ${p.toFixed(3)} > ${cfg.maxP})` : null;
  if (why) return { verdict: 'reverted', reason: why, plan: start, start, tuned: cur, changes, search, holdout, evals };
  return { verdict: 'kept', reason: `mean delay ${hb.mean.toFixed(1)} → ${ha.mean.toFixed(1)} s on ${diffs.length} fresh seeds (better on ${wins}), p = ${p.toFixed(3)}`, plan: cur, start, tuned: cur, changes, search, holdout, evals };
}
