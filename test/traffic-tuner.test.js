// The traffic tuner keeps a new light plan only when fresh runs it was never tuned on say it is better.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNetwork, defaultTiming, gridStreets } from '../server/media/traffic-network.js';
import { IDM, rng } from '../server/media/traffic-lab.js';
import { signFlipP, tuneSignals, edgeDemand, junctionMoves, TUNER } from '../server/media/traffic-tuner.js';

const PASS = { lab: { pass: true }, network: { pass: true } };
const FAST = { duration: 600, warmup: 200, maxRounds: 1, topJunctions: 4, searchSeeds: [101, 102], holdoutSeeds: [201, 202, 203, 204, 205, 206] };
const grid = () => buildNetwork(gridStreets({ n: 3, block: 200 }), { speeds: { major: IDM.v0, minor: IDM.v0 } });
const badTiming = net => { const t = defaultTiming(net, { cycle: 90 }), r = rng(5); for (const k in t) t[k].offset = Math.floor(r() * 90); return t; };

test('sign-flip p is exact', () => {
  assert.equal(signFlipP([1, 1, 1, 1, 1, 1]), 1 / 64);
  assert.equal(signFlipP([1, -1]), 0.75);
  assert.equal(signFlipP([]), 1);
});

test('moves stay inside the cycle and the split bounds', () => {
  const ms = junctionMoves({ cycle: 60, split: 0.7, offset: 50 });
  for (const m of ms) { assert.ok(m.tm.offset >= 0 && m.tm.offset < 60); assert.ok(m.tm.split >= TUNER.splitMin - 1e-9 && m.tm.split <= TUNER.splitMax + 1e-9); }
  assert.ok(!ms.some(m => m.tm.split > 0.75 + 1e-9), 'no split past 0.75');
});

test('refuses without both gates, without demand, without lights', () => {
  const net = grid(), d = edgeDemand(net, { vph: 900, pairs: 20 });
  assert.equal(tuneSignals(net, { trips: d.trips, gates: { lab: { pass: true }, network: { pass: false } } }).verdict, 'refused');
  assert.match(tuneSignals(net, { trips: d.trips }).reason, /simulator_not_validated/);
  assert.match(tuneSignals(net, { trips: [], gates: PASS }).reason, /no_demand/);
  assert.match(tuneSignals(net, { trips: d.trips, timing: {}, gates: PASS }).reason, /no_signals/);
});

test('a bad plan is improved, every change won on every search seed, and the verdict comes from fresh seeds', () => {
  const net = grid(), d = edgeDemand(net, { vph: 1500, pairs: 30 });
  const r = tuneSignals(net, { trips: d.trips, timing: badTiming(net), gates: PASS, ...FAST });
  assert.equal(r.verdict, 'kept', r.reason);
  assert.ok(r.changes.length >= 1);
  for (const c of r.changes) assert.ok(c.after < c.before);
  assert.ok(r.holdout.gain >= TUNER.minGain && r.holdout.p <= TUNER.maxP);
  assert.deepEqual(r.holdout.seeds.filter(s => FAST.searchSeeds.includes(s)), [], 'judged only on seeds the search never saw');
  assert.notDeepEqual(r.plan, r.start);
});

test('a plan that does not clear the bar on fresh seeds is reverted to the starting plan', () => {
  const net = grid(), d = edgeDemand(net, { vph: 1500, pairs: 30 });
  const r = tuneSignals(net, { trips: d.trips, timing: badTiming(net), gates: PASS, ...FAST, minGain: 0.99 });
  assert.equal(r.verdict, 'reverted');
  assert.deepEqual(r.plan, r.start);
  assert.ok(r.tuned, 'the tuned plan is still reported for inspection');
});

test('service: gates measured once per code version; a tuning runs in a worker thread and is recorded', async () => {
  const svc = await import('../server/media/traffic-tuner-service.js');
  let runs = 0;
  const fakeGates = async () => { runs++; return { lab: { pass: true }, network: { pass: true } }; };
  const g1 = await svc.ensureGates({ force: true, deps: { run: fakeGates } }), g2 = await svc.ensureGates({ deps: { run: fakeGates } });
  assert.equal(runs, 1, 'second call reads the stored result');
  assert.equal(g1.hash, svc.simulatorHash()); assert.equal(g2.pass, true);

  const roads = gridStreets({ n: 3, block: 200 }).map(r => ({ ...r, w: 9 }));
  const { id } = svc.startTuning({ place: 'Test Grid', vph: 1500, cycle: 90, cfg: { ...FAST, cycles: [45, 90] } }, {
    ensureGates: async () => ({ ...g1, pass: true }),
    findPlace: async () => ({ found: true, lat: 1, lon: 2, name: 'Test Grid' }),
    cityData: async () => ({ ok: true, roads }),
  });
  let t;
  for (let i = 0; i < 600; i++) { t = svc.getTuning(id); if (!['queued', 'running'].includes(t.status)) break; await new Promise(r => setTimeout(r, 100)); }
  assert.ok(['kept', 'reverted'].includes(t.status), `${t.status}: ${t.error || t.result?.reason}`);
  assert.equal(t.result.network.signals, 9);
  assert.ok(Array.isArray(t.plan) && t.plan.length === 9 && t.plan.every(s => Number.isFinite(s.x) && s.cycle > 0), 'plan has every light with its position');
  assert.ok(svc.listTunings(5).some(x => x.id === id));
});

test('service: a failed gate refuses the tuning', async () => {
  const svc = await import('../server/media/traffic-tuner-service.js');
  const { id } = svc.startTuning({ lat: 1, lon: 2 }, { ensureGates: async () => ({ hash: 'x', pass: false, lab: { pass: false }, network: { pass: true } }) });
  let t;
  for (let i = 0; i < 100; i++) { t = svc.getTuning(id); if (!['queued', 'running'].includes(t.status)) break; await new Promise(r => setTimeout(r, 50)); }
  assert.equal(t.status, 'refused');
  assert.match(t.result.reason, /simulator_not_validated/);
});

test('service: a kept plan is served for a point inside its area, moved into that point\'s frame; outside it, none', async () => {
  const svc = await import('../server/media/traffic-tuner-service.js');
  const { db } = await import('../server/db.js');
  const { localFrame } = await import('../server/media/city-data.js');
  const c = { lat: 37.788, lon: -122.4075 };
  const plan = [{ junction: 1, x: 0, z: 0, axis: 1.5708, cycle: 45, split: 0.6, offset: 7 }, { junction: 2, x: 120, z: -80, axis: 0, cycle: 45, split: 0.5, offset: 0 }];
  db.prepare(`INSERT INTO traffic_tunings (id, place, lat, lon, radius_m, vph, status, stage, result, plan, created_at, finished_at) VALUES ('tt-frame', 'X', ?, ?, 600, 2400, 'kept', 'done', ?, ?, 1, 2)`)
    .run(c.lat, c.lon, JSON.stringify({ reason: 'test', holdout: { before: 30, after: 20 } }), JSON.stringify(plan));
  const p = localFrame(c).toLonLat(100, 0);                     // 100 m east of the tuning's centre
  const got = svc.planForPoint(p.lat, p.lon);
  assert.equal(got.available, true); assert.equal(got.tuningId, 'tt-frame');
  assert.ok(Math.abs(got.lights[0].x + 100) < 0.5 && Math.abs(got.lights[0].z) < 0.5, JSON.stringify(got.lights[0]));
  assert.ok(Math.abs(got.lights[1].x - 20) < 0.5 && Math.abs(got.lights[1].z + 80) < 0.5);
  assert.equal(got.lights[0].offset, 7);
  const far = localFrame(c).toLonLat(400, 0);                   // beyond half the 600 m radius
  assert.equal(svc.planForPoint(far.lat, far.lon).available, false);
  assert.match(svc.siteSignalsScript({ a: '</script>' }), /\u003c\/script>/);
  // a city that already has a kept plan does not start another; one with none does
  assert.equal(svc.tuneForCity({ lat: p.lat, lon: p.lon, name: 'X' }, { start: () => { throw new Error('should not start'); } }).started, false);
  let started = null;
  const r = svc.tuneForCity({ lat: far.lat + 1, lon: far.lon, name: 'Y' }, { start: a => { started = a; return { id: 'tt-new' }; } });
  assert.equal(r.started, true); assert.equal(started.source, 'city'); assert.equal(started.radiusM, 600);
});
