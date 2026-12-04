// Traffic tuner service — runs tunings for real places in a worker thread, one at a time, and keeps the record.
//
// Gates: the junction gate (≈ 40 s) and the network gate are run once per version of the simulator's code — the
// key is the SHA-256 of traffic-lab.js + traffic-network.js — and stored in `traffic_gates`. Change the simulator
// and the gates run again before it may judge anything. A failed gate refuses every tuning.
//
// Tables: traffic_gates (hash, lab, network, pass, measured_at), traffic_tunings (one row per tuning: place, demand,
// status queued | running | kept | reverted | refused | error, stage, result, plan). Rows a dead process left
// open are closed at boot (behind mayRecoverAtBoot). Bus: system.traffic.
import { Worker } from 'node:worker_threads';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { mayRecoverAtBoot, DATA_DIR } from '../config.js';
import { publish } from '../fleet/bus.js';
import { findPlace } from './map-tools.js';
import { cityData, localFrame } from './city-data.js';
import { sayWhatIf, SCENARIOS } from './traffic-whatif.js';
import { weatherForPoint } from '../intelligence/weather-sense.js';
import { storeMemory } from '../fleet/agent-memory.js';

const WORKER = new URL('./traffic-tuner-worker.js', import.meta.url);
const now = () => Date.now();
const clip = (s, n) => String(s ?? '').slice(0, n);
const emit = p => { try { publish('traffic', 'system.traffic', JSON.stringify(p)); } catch (e) { console.error('[traffic] publish:', e.message); } };

db.exec(`CREATE TABLE IF NOT EXISTS traffic_gates (hash TEXT PRIMARY KEY, lab TEXT, network TEXT, pass INTEGER, measured_at INTEGER)`);
db.exec(`CREATE TABLE IF NOT EXISTS traffic_tunings (id TEXT PRIMARY KEY, place TEXT, lat REAL, lon REAL, radius_m INTEGER, vph INTEGER,
  status TEXT, stage TEXT, gates_hash TEXT, result TEXT, plan TEXT, error TEXT, source TEXT, created_at INTEGER, finished_at INTEGER)`);
if (mayRecoverAtBoot()) db.prepare(`UPDATE traffic_tunings SET status = 'error', error = 'interrupted by restart', finished_at = ? WHERE status IN ('queued', 'running')`).run(now());

export function simulatorHash() {
  const h = createHash('sha256');
  for (const f of ['./traffic-lab.js', './traffic-network.js']) h.update(readFileSync(new URL(f, import.meta.url)));
  return h.digest('hex');
}

function runWorker(data, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { workerData: data });
    w.on('message', m => { if (m.type === 'progress') onProgress(m); else if (m.type === 'done') resolve(m.result); else if (m.type === 'error') reject(new Error(m.error)); });
    w.on('error', reject);
    w.on('exit', code => { if (code !== 0) reject(new Error(`tuner worker exited with code ${code}`)); });
  });
}

const gateRow = hash => db.prepare('SELECT * FROM traffic_gates WHERE hash = ?').get(hash);
const gateView = r => r && { hash: r.hash, pass: !!r.pass, measuredAt: r.measured_at, lab: JSON.parse(r.lab), network: JSON.parse(r.network) };
let gatesRunning = null;

/** Both gates for the simulator as it is now; measured once per code version unless forced. */
export async function ensureGates({ force = false, deps = {} } = {}) {
  const hash = simulatorHash();
  const have = gateRow(hash);
  if (have && !force) return gateView(have);
  if (gatesRunning) return gatesRunning;
  gatesRunning = (deps.run || runWorker)({ mode: 'gates' }).then(({ lab, network }) => {
    const pass = !!(lab?.pass && network?.pass);
    db.prepare('INSERT OR REPLACE INTO traffic_gates (hash, lab, network, pass, measured_at) VALUES (?, ?, ?, ?, ?)').run(hash, JSON.stringify(lab), JSON.stringify(network), pass ? 1 : 0, now());
    emit({ action: 'gates_measured', pass, hash: hash.slice(0, 12) });
    return gateView(gateRow(hash));
  }).finally(() => { gatesRunning = null; });
  return gatesRunning;
}

const view = r => r && {
  id: r.id, place: r.place, lat: r.lat, lon: r.lon, radiusM: r.radius_m, vph: r.vph, status: r.status, stage: r.stage,
  gatesHash: r.gates_hash, error: r.error, source: r.source, createdAt: r.created_at, finishedAt: r.finished_at,
  result: r.result ? JSON.parse(r.result) : null, plan: r.plan ? JSON.parse(r.plan) : null,
};
export const getTuning = id => view(db.prepare('SELECT * FROM traffic_tunings WHERE id = ?').get(String(id)));
export function listTunings(limit = 10) {
  const n = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
  return db.prepare('SELECT * FROM traffic_tunings ORDER BY created_at DESC LIMIT ?').all(n).map(r => { const v = view(r); delete v.plan; return v; });
}
const setT = (id, f) => {
  const cols = Object.keys(f), vals = cols.map(k => (f[k] !== null && typeof f[k] === 'object' ? JSON.stringify(f[k]) : f[k]));
  db.prepare(`UPDATE traffic_tunings SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...vals, id);
};

let chain = Promise.resolve(), open = 0;

/**
 * Start a tuning. place: a name ("Union Square, San Francisco") or lat+lon. vph: invented total demand between the
 * map's edges (default 2400). Returns at once; the work runs in a worker thread.
 */
export function startTuning({ place, lat, lon, radiusM = 600, vph = 2400, cycle = 60, source = 'api', cfg = {} } = {}, deps = {}) {
  const hasPoint = Number.isFinite(Number(lat)) && Number.isFinite(Number(lon));
  if (!hasPoint && !clip(place, 200).trim()) throw Object.assign(new Error('say which place, or give lat and lon'), { status: 400 });
  if (open >= 2) throw Object.assign(new Error('a tuning is already running and another is waiting; try again when one finishes'), { status: 429 });
  const r = Math.min(900, Math.max(250, Number(radiusM) || 600)), v = Math.min(6000, Math.max(200, Number(vph) || 2400));
  const id = 'tt-' + randomUUID().slice(0, 8);
  db.prepare(`INSERT INTO traffic_tunings (id, place, lat, lon, radius_m, vph, status, stage, source, created_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', 'waiting', ?, ?)`)
    .run(id, clip(place, 200) || null, hasPoint ? Number(lat) : null, hasPoint ? Number(lon) : null, r, v, clip(source, 40), now());
  open++;
  chain = chain.then(() => runTuning(id, { cycle, cfg }, deps)).catch(e => console.error('[traffic] tuning:', e.message)).finally(() => { open--; });
  return { id, status: 'queued' };
}

async function runTuning(id, { cycle, cfg }, deps) {
  const row = getTuning(id);
  try {
    setT(id, { status: 'running', stage: 'checking the simulator against its gates' });
    const gates = await (deps.ensureGates || ensureGates)();
    setT(id, { gates_hash: gates.hash });
    if (!gates.pass) {
      setT(id, { status: 'refused', stage: 'done', result: { verdict: 'refused', reason: 'simulator_not_validated: a traffic gate failed', gates: { lab: gates.lab?.pass, network: gates.network?.pass } }, finished_at: now() });
      return;
    }
    let { lat, lon } = row, name = row.place;
    if (lat == null) {
      setT(id, { stage: 'looking for the place on the map' });
      const where = await (deps.findPlace || findPlace)(row.place);
      if (!where?.found) throw new Error(`could not place "${row.place}" on the offline map`);
      lat = where.lat; lon = where.lon; name = where.name || name;
      setT(id, { lat, lon, place: name });
    }
    setT(id, { stage: 'reading the streets' });
    const city = await (deps.cityData || cityData)({ centre: { lat, lon }, radiusM: row.radiusM }, { elevation: async () => null });
    if (!city.ok) throw new Error(city.note || 'the map could not be read here');
    const roads = city.roads.map(r => ({ line: r.line, w: r.w, path: r.path, major: r.major }));
    setT(id, { stage: 'tuning in the simulator' });
    const result = await (deps.run || runWorker)({ mode: 'tune', roads, demand: { vph: row.vph, pairs: 120, seed: 7 }, timing: { cycle }, gates, cfg },
      p => setT(id, { stage: clip(p.stage, 160) }));
    const { plan, start, tuned, where, ...rest } = result;
    const signals = plan ? Object.entries(plan).map(([k, tm]) => ({ junction: Number(k), ...(where?.[k] || {}), ...tm })) : null;
    setT(id, { status: result.verdict, stage: 'done', result: rest, plan: signals, finished_at: now() });
    emit({ action: 'tuning_' + result.verdict, id, place: name, reason: result.reason, holdout: result.holdout || null, changes: result.changes?.length || 0 });
  } catch (e) {
    setT(id, { status: 'error', stage: 'failed', error: clip(e.message, 500), finished_at: now() });
    emit({ action: 'tuning_error', id, error: clip(e.message, 200) });
  }
}

// ── the tuned plan for a drawn city ────────────────────────────────────────────────────────────────
const metresBetween = (a, b) => { const [x, z] = localFrame(a).toLocal(b.lon, b.lat); return Math.hypot(x, z); };

/**
 * The newest KEPT plan whose tuning area holds this point (its centre within half its radius), with every light moved
 * into a frame centred on the point (x east, z south, metres) — the frame a city page centred there draws in.
 */
export function planForPoint(lat, lon) {
  const p = { lat: Number(lat), lon: Number(lon) };
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return { available: false, reason: 'no coordinates' };
  const rows = db.prepare(`SELECT * FROM traffic_tunings WHERE status = 'kept' AND plan IS NOT NULL AND lat IS NOT NULL ORDER BY finished_at DESC LIMIT 50`).all();
  const row = rows.find(r => metresBetween(p, { lat: r.lat, lon: r.lon }) <= r.radius_m / 2);
  if (!row) {
    const pending = db.prepare(`SELECT id, status FROM traffic_tunings WHERE status IN ('queued', 'running') AND lat IS NOT NULL ORDER BY created_at DESC LIMIT 20`).all()
      .find(r => { const t = getTuning(r.id); return metresBetween(p, { lat: t.lat, lon: t.lon }) <= t.radiusM / 2; });
    return { available: false, reason: pending ? 'a tuning for this place is still running' : 'no kept plan for this place', pending: pending?.id || null };
  }
  const t = view(row), from = localFrame({ lat: row.lat, lon: row.lon }), to = localFrame(p);
  const lights = (t.plan || []).filter(s => Number.isFinite(s.x) && Number.isFinite(s.axis)).map(s => {
    const ll = from.toLonLat(s.x, s.z), [x, z] = to.toLocal(ll.lon, ll.lat);
    return { x: +x.toFixed(1), z: +z.toFixed(1), axis: s.axis, cycle: s.cycle, split: s.split, offset: s.offset || 0 };
  });
  if (!lights.length) return { available: false, reason: 'the kept plan has no light positions (tuned before positions were stored)' };
  const w = db.prepare("SELECT results, relevant_now FROM traffic_whatifs WHERE tuning_id = ? AND status = 'done' ORDER BY finished_at DESC LIMIT 1").get(t.id);
  const whatif = w ? { verdicts: Object.fromEntries(JSON.parse(w.results).filter(r => !r.skipped).map(r => [r.what, r.verdict])), relevantNow: w.relevant_now ? JSON.parse(w.relevant_now) : null } : null;
  return { available: true, tuningId: t.id, place: t.place, finishedAt: t.finishedAt, holdout: t.result?.holdout || null, reason: t.result?.reason || null, whatif, lights };
}

export const siteSignalsScript = value => `window.__chandraSignals && window.__chandraSignals(${JSON.stringify(value).replace(/</g, '\u003c')});`;

/** Start a tuning for a newly built city unless one covering it is kept or running. Never throws. */
export function tuneForCity({ lat, lon, name }, { start = startTuning } = {}) {
  try {
    const have = planForPoint(lat, lon);
    if (have.available || have.pending) return { started: false, why: have.available ? 'already tuned' : 'already running' };
    const r = start({ lat, lon, place: name, radiusM: 600, source: 'city' });
    return { started: true, id: r.id };
  } catch (e) { return { started: false, why: e.message }; }
}

// ── what-ifs: the kept plan asked about rush hour, rain and a closed street ─────────────────────────
db.exec(`CREATE TABLE IF NOT EXISTS traffic_whatifs (id TEXT PRIMARY KEY, tuning_id TEXT, place TEXT, status TEXT, results TEXT,
  relevant_now TEXT, error TEXT, source TEXT, created_at INTEGER, finished_at INTEGER)`);
if (mayRecoverAtBoot()) db.prepare(`UPDATE traffic_whatifs SET status = 'error', error = 'interrupted by restart', finished_at = ? WHERE status = 'running'`).run(now());
const wview = r => r && { id: r.id, tuningId: r.tuning_id, place: r.place, status: r.status, error: r.error, source: r.source, createdAt: r.created_at, finishedAt: r.finished_at,
  results: r.results ? JSON.parse(r.results) : null, relevantNow: r.relevant_now ? JSON.parse(r.relevant_now) : null };
export function listWhatIfs({ tuningId = null, limit = 10 } = {}) {
  const n = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
  return (tuningId ? db.prepare('SELECT * FROM traffic_whatifs WHERE tuning_id = ? ORDER BY created_at DESC LIMIT ?').all(String(tuningId), n)
    : db.prepare('SELECT * FROM traffic_whatifs ORDER BY created_at DESC LIMIT ?').all(n)).map(wview);
}
export const getWhatIf = id => wview(db.prepare('SELECT * FROM traffic_whatifs WHERE id = ?').get(String(id)));

/** Run every scenario for a kept tuning (in the worker). Returns at once; one at a time with the tunings. */
export function startWhatIf(tuningId, { source = 'api', deps = {} } = {}) {
  const t = getTuning(tuningId);
  if (!t) throw Object.assign(new Error('no such tuning'), { status: 404 });
  if (t.status !== 'kept' || !t.plan?.length) throw Object.assign(new Error('only a kept plan has what-ifs (this one is ' + t.status + ')'), { status: 409 });
  const id = 'wi-' + randomUUID().slice(0, 8);
  db.prepare(`INSERT INTO traffic_whatifs (id, tuning_id, place, status, source, created_at) VALUES (?, ?, ?, 'running', ?, ?)`).run(id, t.id, t.place, clip(source, 40), now());
  chain = chain.then(() => runWhatIf(id, t, deps)).catch(e => console.error('[traffic] what-if:', e.message));
  return { id, status: 'running' };
}

async function runWhatIf(id, t, deps) {
  const set = f => { const k = Object.keys(f); db.prepare(`UPDATE traffic_whatifs SET ${k.map(x => `${x} = ?`).join(', ')} WHERE id = ?`).run(...k.map(x => (f[x] !== null && typeof f[x] === 'object' ? JSON.stringify(f[x]) : f[x])), id); };
  try {
    const city = await (deps.cityData || cityData)({ centre: { lat: t.lat, lon: t.lon }, radiusM: t.radiusM }, { elevation: async () => null });
    if (!city.ok) throw new Error(city.note || 'the map could not be read here');
    const roads = city.roads.map(r => ({ line: r.line, w: r.w, path: r.path, major: r.major }));
    const kept = Object.fromEntries(t.plan.map(s => [String(s.junction), { cycle: s.cycle, split: s.split, offset: s.offset || 0 }]));
    const { results } = await (deps.run || runWorker)({ mode: 'whatif', roads, demand: { vph: t.vph, pairs: 120, seed: 7 }, timing: { cycle: 60 }, kept, cfg: deps.cfg || {} });
    // live weather at the place: when it is raining now, the rain case is the one that matters today
    let relevant = null;
    try {
      const w = await (deps.weather || weatherForPoint)(t.lat, t.lon);
      if (w?.available && /rain|shower|storm|drizzle|thunder/i.test(w.now?.shortForecast || '')) relevant = { scenario: 'wet', because: `live weather: ${w.now.shortForecast}` };
    } catch (e) { console.error('[traffic] what-if weather:', e.message); }
    set({ status: 'done', results, relevant_now: relevant, finished_at: now() });
    // what it learned: a plan that breaks under a scenario is worth remembering (holds is the expected case)
    for (const r of results) {
      if (r.skipped || r.verdict === 'holds') continue;
      const line = sayWhatIf(t.place, r);
      try { (deps.remember || storeMemory)('system', 'world', `whatif:${t.id}:${r.scenario}`, line + (r.assumption ? ` (${r.assumption})` : ''), { confidence: 0.6, source: 'traffic-whatif' }); } catch (e) { console.error('[traffic] what-if memory:', e.message); }
    }
    emit({ action: 'whatif_done', id, tuningId: t.id, place: t.place, verdicts: Object.fromEntries(results.map(r => [r.scenario, r.verdict || 'skipped'])), relevantNow: relevant });
  } catch (e) {
    set({ status: 'error', error: clip(e.message, 500), finished_at: now() });
  }
}

// The background look-ahead: every TRAFFIC_WHATIF_INTERVAL_MS, the newest kept plan with no what-ifs in 24 h.
let whatIfTimer = null;
export function whatIfTick({ deps = {} } = {}) {
  const t = db.prepare(`SELECT id FROM traffic_tunings WHERE status = 'kept' AND plan IS NOT NULL AND id NOT IN
    (SELECT tuning_id FROM traffic_whatifs WHERE created_at > ? AND status != 'error') ORDER BY finished_at DESC LIMIT 1`).get(now() - 86_400_000);
  if (!t || open > 0) return null;
  return startWhatIf(t.id, { source: 'background', deps });
}
export function startWhatIfLoop() {
  if (whatIfTimer || process.env.TRAFFIC_WHATIF === '0' || process.env.NODE_TEST_CONTEXT) return false;
  const every = Math.max(600_000, Number(process.env.TRAFFIC_WHATIF_INTERVAL_MS) || 7_200_000);
  whatIfTimer = setInterval(() => { try { whatIfTick(); } catch (e) { console.error('[traffic] what-if tick:', e.message); } }, every);
  whatIfTimer.unref?.();
  return true;
}

export function installTrafficRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
  app.get('/api/traffic', route((req, res) => {
    const g = gateView(gateRow(simulatorHash()));
    res.json({ gates: g ? { pass: g.pass, measuredAt: g.measuredAt, hash: g.hash.slice(0, 12) } : { pass: null, note: 'not measured for this version of the simulator yet' }, tunings: listTunings(req.query.limit) });
  }));
  app.get('/api/traffic/gates', route(async (req, res) => res.json(gateView(gateRow(simulatorHash())) || { pass: null })));
  app.post('/api/traffic/gates/check', route(async (req, res) => res.json(await ensureGates({ force: !!req.body?.force }))));
  app.post('/api/traffic/tune', route((req, res) => res.status(202).json(startTuning({ ...(req.body || {}), source: 'api' }))));
  app.get('/sites/:slug/signals.js', route((req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
    const slug = String(req.params.slug || '');
    const file = /^[\w.-]{1,120}$/.test(slug) && !slug.startsWith('.') ? join(DATA_DIR, 'sites', slug, 'place.json') : null;
    if (!file || !existsSync(file)) return res.send(siteSignalsScript({ available: false, reason: 'this page has no place' }));
    let place; try { place = JSON.parse(readFileSync(file, 'utf8')); } catch { return res.send(siteSignalsScript({ available: false, reason: 'place.json unreadable' })); }
    res.send(siteSignalsScript(planForPoint(place.lat, place.lon)));
  }));
  app.get('/api/traffic/whatifs', route((req, res) => res.json({ scenarios: SCENARIOS, whatifs: listWhatIfs({ tuningId: req.query.tuningId, limit: req.query.limit }) })));
  app.get('/api/traffic/whatifs/:id', route((req, res) => { const w = getWhatIf(req.params.id); if (!w) return res.status(404).json({ error: 'no such what-if' }); res.json(w); }));
  app.post('/api/traffic/whatif', route((req, res) => res.status(202).json(startWhatIf(req.body?.tuningId, { source: 'api' }))));
  startWhatIfLoop();
  app.get('/api/traffic/plan', route((req, res) => res.json(planForPoint(req.query.lat, req.query.lon))));
  app.get('/api/traffic/tunings/:id', route((req, res) => { const t = getTuning(req.params.id); if (!t) return res.status(404).json({ error: 'no such tuning' }); res.json(t); }));
}

export function createTrafficTools() {
  return [
    { name: 'traffic.tune', group: 'simulation', risk: 'safe', ownsReply: true,
      description: 'Retime the traffic lights of a real place in the traffic simulator: improve signal timing, reduce delay at intersections, make a green wave ("tune the lights around Union Square, San Francisco"). Reads the real streets from the offline map, invents demand between the map edges, searches cycle/offsets/splits, and keeps a new plan only if it is measurably better on fresh runs it was not tuned on. Simulation only: no real light is changed. Returns a job id; a tuning takes several minutes.',
      parameters: { type: 'object', properties: { place: { type: 'string', description: 'The place, with its town' }, vph: { type: 'number', description: 'Total vehicles per hour entering the area, only if the user gave one' } } },
      execute: async ({ args = {} } = {}) => {
        try {
          const r = startTuning({ place: args.place, vph: args.vph, source: 'agent' });
          return { jobId: r.id, replyToUser: `I have started retiming the lights for ${clip(args.place, 120)} in the simulator. It is not finished: the plan is searched, then judged on fresh runs, and kept only if it is clearly better. Job ${r.id}.` };
        } catch (e) { return { error: clip(e.message, 300), replyToUser: `I did not start the tuning. ${clip(e.message, 300)}` }; }
      } },
    { name: 'traffic.status', group: 'simulation', risk: 'safe',
      description: 'Result of a traffic-light tuning started with traffic.tune: verdict (kept / reverted / refused), delay before and after on fresh runs, the changes made, and whether the simulator passed its gates.',
      parameters: { type: 'object', properties: { id: { type: 'string' } } },
      execute: async ({ args = {} } = {}) => (args.id ? (getTuning(args.id) ? { ...getTuning(args.id), whatifs: listWhatIfs({ tuningId: args.id, limit: 3 }) } : { error: 'no such tuning' }) : { tunings: listTunings(5), whatifs: listWhatIfs({ limit: 3 }) }) },
  ];
}
