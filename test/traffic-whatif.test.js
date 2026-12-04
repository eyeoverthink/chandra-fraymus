// What-ifs: a kept light plan is asked about rush hour, rain and a closed street, and the answers are kept.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNetwork, defaultTiming, gridStreets, route } from '../server/media/traffic-network.js';
import { IDM, rng } from '../server/media/traffic-lab.js';
import { edgeDemand, tuneSignals } from '../server/media/traffic-tuner.js';
import { poseScenario, linkLoads, closeEdge, verdictOf, sayWhatIf, runWhatIfs, SCENARIOS } from '../server/media/traffic-whatif.js';

const grid = () => buildNetwork(gridStreets({ n: 3, block: 200 }), { speeds: { major: IDM.v0, minor: IDM.v0 } });
const FAST = { duration: 600, warmup: 200 };

test('each scenario changes one thing', () => {
  const net = grid(), d = edgeDemand(net, { vph: 1200, pairs: 20 });
  const total = t => t.reduce((s, x) => s + x.vph, 0);
  assert.ok(Math.abs(total(poseScenario('rush_50', net, d.trips).trips) - 1.5 * total(d.trips)) < 1e-6);
  const wet = poseScenario('wet', net, d.trips);
  assert.ok(wet.idm.T > IDM.T && wet.idm.a < IDM.a && wet.net.links.every((l, i) => Math.abs(l.v0 - 0.9 * net.links[i].v0) < 1e-9));
  assert.equal(net.links[0].v0, IDM.v0, 'the original network is untouched');
  const c = poseScenario('closure', net, d.trips), load = linkLoads(net, d.trips);
  const busiest = load.indexOf(Math.max(...load));
  assert.ok(c.net.closed.links.includes(busiest), 'the busiest segment is the one closed');
  for (const id of c.net.closed.links) assert.ok(!c.net.out.some(a => a.includes(id)));
  for (const t of c.trips) assert.ok(route(c.net, t.from, t.to), 'only trips that can still drive are kept');
  assert.ok(SCENARIOS.find(s => s.id === 'wet').assumption, 'the rain numbers are labelled an assumption');
});

test('verdicts and sentences', () => {
  assert.equal(verdictOf({ ok: true, mean: 50 }, { ok: true, mean: 40 }), 'holds');
  assert.equal(verdictOf({ ok: true, mean: 40 }, { ok: true, mean: 50 }), 'weaker');
  assert.equal(verdictOf({ ok: true, mean: 40 }, { ok: false, mean: Infinity }), 'gridlock');
  assert.equal(verdictOf({ ok: false }, { ok: false }), 'both_fail');
  assert.match(sayWhatIf('X', { what: 'demand +50 %', verdict: 'weaker', start: { delay: 1 }, kept: { delay: 2 } }), /do worse than the old timing/);
  assert.equal(sayWhatIf('X', { skipped: 'none' }), null);
});

test('a tuned plan run through every scenario gives a result for each, on paired seeds', () => {
  const net = grid(), d = edgeDemand(net, { vph: 1500, pairs: 30 });
  const t = defaultTiming(net, { cycle: 90 }), r = rng(5); for (const k in t) t[k].offset = Math.floor(r() * 90);
  const tuned = tuneSignals(net, { trips: d.trips, timing: t, gates: { lab: { pass: true }, network: { pass: true } }, ...FAST, maxRounds: 1, topJunctions: 4, searchSeeds: [101, 102], holdoutSeeds: [201, 202, 203, 204, 205, 206] });
  const out = runWhatIfs(net, { trips: d.trips, start: tuned.start, kept: tuned.plan, ...FAST, seeds: [301, 302] });
  assert.deepEqual(out.map(o => o.scenario), SCENARIOS.map(s => s.id));
  for (const o of out) assert.ok(o.skipped || ['holds', 'weaker', 'gridlock', 'both_fail'].includes(o.verdict));
});

test('service: a kept plan gets its what-ifs in the worker; rain today is flagged; plans that break are remembered', async () => {
  const svc = await import('../server/media/traffic-tuner-service.js');
  const roads = gridStreets({ n: 3, block: 200 }).map(r => ({ ...r, w: 9 }));
  const deps = { ensureGates: async () => ({ hash: 'h', pass: true, lab: { pass: true }, network: { pass: true } }), findPlace: async () => ({ found: true, lat: 10, lon: 20, name: 'Grid' }), cityData: async () => ({ ok: true, roads }) };
  const { id } = svc.startTuning({ place: 'Grid', vph: 1500, cycle: 90, cfg: { ...FAST, maxRounds: 1, topJunctions: 4, cycles: [45, 90], searchSeeds: [101, 102] } }, deps);
  let t;
  for (let i = 0; i < 600; i++) { t = svc.getTuning(id); if (!['queued', 'running'].includes(t.status)) break; await new Promise(r => setTimeout(r, 100)); }
  if (t.status !== 'kept') { assert.equal(t.status, 'reverted'); assert.throws(() => svc.startWhatIf(id), /only a kept plan/); return; }
  const remembered = [];
  const w = svc.startWhatIf(id, { deps: { cityData: deps.cityData, cfg: { ...FAST, seeds: [301, 302] }, weather: async () => ({ available: true, now: { shortForecast: 'Light Rain' } }), remember: (...a) => remembered.push(a) } });
  let wi;
  for (let i = 0; i < 600; i++) { wi = svc.getWhatIf(w.id); if (wi.status !== 'running') break; await new Promise(r => setTimeout(r, 100)); }
  assert.equal(wi.status, 'done', wi.error);
  assert.equal(wi.results.length, 4);
  assert.deepEqual(wi.relevantNow, { scenario: 'wet', because: 'live weather: Light Rain' });
  const broken = wi.results.filter(r => !r.skipped && r.verdict !== 'holds').length;
  assert.equal(remembered.length, broken, 'one memory per scenario where the plan does not hold');
  for (const m of remembered) { assert.equal(m[0], 'system'); assert.equal(m[1], 'world'); }
  const plan = svc.planForPoint(10, 20);
  assert.ok(plan.whatif && Object.keys(plan.whatif.verdicts).length === 4, 'the city page gets the verdicts');
});
