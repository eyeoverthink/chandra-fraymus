// Traffic what-ifs — Chandra looks ahead: once a place has a kept light plan, it asks the gated simulator what happens
// to that plan when the world changes, and remembers the answers. Pure: no DOM, network, clock or database.
//
// Each scenario changes ONE thing and runs both the starting plan and the kept plan on the same paired seeds:
//   rush_25 / rush_50 — demand +25 % / +50 % on every trip
//   wet               — rain: drivers keep 25 % longer gaps, want 10 % lower speed, accelerate 20 % less. These
//                       numbers are an ASSUMPTION (adverse-weather IDM studies report changes of this size; they are not
//                       calibrated here) and every result says so.
//   closure           — the street segment carrying the most trips is closed both ways; trips re-route.
// Verdict per scenario: holds (kept plan still at least as good as the start), weaker (worse than the start), gridlock
// (the kept plan loses or locks up cars where the start did not), or both_fail. Nothing here changes a plan: a
// what-if is a forecast for a person (and for a later re-tune) to read.

import { simulateNetwork } from './traffic-network.js';
import { IDM } from './traffic-lab.js';
import { route } from './traffic-network.js';
import { evaluate } from './traffic-tuner.js';

export const WET = Object.freeze({ T: 1.25, v0: 0.9, a: 0.8, note: 'assumed rain effect: +25 % time gap, −10 % desired speed, −20 % acceleration (not calibrated)' });

export const SCENARIOS = Object.freeze([
  { id: 'rush_25', what: 'demand +25 %' },
  { id: 'rush_50', what: 'demand +50 %' },
  { id: 'wet', what: 'rain on the roads', assumption: WET.note },
  { id: 'closure', what: 'the busiest street segment closed' },
]);

/** Trips per hour over each link, following each trip's route. */
export function linkLoads(net, trips) {
  const load = new Float64Array(net.links.length);
  for (const t of trips) { const p = route(net, t.from, t.to); if (p) for (const id of p) load[id] += t.vph; }
  return load;
}

/** A copy of the network with one street segment (both directions) closed. */
export function closeEdge(net, edge) {
  const gone = new Set(net.links.filter(l => l.edge === edge).map(l => l.id));
  return { ...net, out: net.out.map(a => a.filter(id => !gone.has(id))), inn: net.inn.map(a => a.filter(id => !gone.has(id))), closed: { edge, links: [...gone] } };
}

const scale = (trips, f) => trips.map(t => ({ ...t, vph: t.vph * f }));

/** Build one scenario: { net, trips, idm, detail } or { skip } when it cannot be posed. */
export function poseScenario(id, net, trips) {
  if (id === 'rush_25') return { net, trips: scale(trips, 1.25), idm: IDM };
  if (id === 'rush_50') return { net, trips: scale(trips, 1.5), idm: IDM };
  // desired speed lives on each street (link.v0), so rain slows the streets; the gap and acceleration live in the driver model
  if (id === 'wet') return { net: { ...net, links: net.links.map(l => ({ ...l, v0: l.v0 * WET.v0 })) }, trips, idm: { ...IDM, T: IDM.T * WET.T, a: IDM.a * WET.a } };
  if (id === 'closure') {
    const load = linkLoads(net, trips);
    let best = -1;
    for (let i = 0; i < load.length; i++) if (best < 0 || load[i] > load[best]) best = i;
    if (best < 0 || load[best] <= 0) return { skip: 'no street carries traffic' };
    const link = net.links[best], closed = closeEdge(net, link.edge);
    const kept = trips.filter(t => route(closed, t.from, t.to));
    return { net: closed, trips: kept, idm: IDM, detail: { street: link.name || null, x: +((net.nodes[link.from].x + net.nodes[link.to].x) / 2).toFixed(1), z: +((net.nodes[link.from].z + net.nodes[link.to].z) / 2).toFixed(1), vph: Math.round(load[best]), tripsLost: trips.length - kept.length } };
  }
  return { skip: `unknown scenario ${id}` };
}

function run(net, trips, timing, seeds, cfg, idm) {
  if (idm === IDM) return evaluate(net, trips, timing, seeds, cfg);
  const runs = seeds.map(seed => simulateNetwork(net, { trips, timing, seed, duration: cfg.duration, warmup: cfg.warmup, idm }));
  const mean = xs => xs.reduce((s, x) => s + x, 0) / xs.length;
  return { delays: runs.map(r => r.meanDelay ?? Infinity), mean: mean(runs.map(r => r.meanDelay ?? Infinity)), stops: mean(runs.map(r => r.stopsPerTrip ?? 0)), ok: runs.every(r => r.conserved && !r.stuck && r.meanDelay != null) };
}

export function verdictOf(start, kept) {
  if (!start.ok && !kept.ok) return 'both_fail';
  if (!kept.ok) return 'gridlock';
  if (!start.ok) return 'holds';
  return kept.mean <= start.mean ? 'holds' : 'weaker';
}

/** Every scenario for one kept plan. */
export function runWhatIfs(net, { trips, start, kept, seeds = [301, 302, 303], duration = 1800, warmup = 600, only = null, onProgress = () => {} } = {}) {
  const cfg = { duration, warmup };
  const out = [];
  const list = SCENARIOS.filter(s => !only || only.includes(s.id));
  for (const [i, sc] of list.entries()) {
    onProgress({ stage: `what if: ${sc.what} (${i + 1} of ${list.length})` });
    const p = poseScenario(sc.id, net, trips);
    if (p.skip) { out.push({ scenario: sc.id, what: sc.what, skipped: p.skip }); continue; }
    const s = run(p.net, p.trips, start, seeds, cfg, p.idm), k = run(p.net, p.trips, kept, seeds, cfg, p.idm);
    const verdict = verdictOf(s, k);
    out.push({ scenario: sc.id, what: sc.what, ...(sc.assumption ? { assumption: sc.assumption } : {}), ...(p.detail ? { detail: p.detail } : {}),
      start: { delay: +s.mean.toFixed(2), ok: s.ok }, kept: { delay: +k.mean.toFixed(2), ok: k.ok }, verdict, seeds });
  }
  return out;
}

/** One sentence per scenario, for memories and the bus. */
export function sayWhatIf(place, r) {
  if (r.skipped) return null;
  const p = place || 'this place';
  if (r.verdict === 'holds') return `What-if for ${p}: with ${r.what}, the tuned lights still beat the old timing (${r.kept.delay} s vs ${r.start.delay} s mean delay, simulated).`;
  if (r.verdict === 'weaker') return `What-if for ${p}: with ${r.what}, the tuned lights do worse than the old timing (${r.kept.delay} s vs ${r.start.delay} s, simulated) — the plan is tuned for normal traffic.`;
  if (r.verdict === 'gridlock') return `What-if for ${p}: with ${r.what}, the tuned lights lock up in the simulator while the old timing does not — a re-tune for that case is needed.`;
  return `What-if for ${p}: with ${r.what}, both the old and the tuned timing lock up in the simulator.`;
}
