// The machine city — Chandra drawn as a city you can walk through, built from its own live tables.
//
// Vaughn's idea ("the city is the machine"): districts are Chandra's subsystems, every building is one real thing in
// one of them, its height is that thing's measured activity, and the sky is the system's health. Nothing is invented:
// a building exists only for a row that exists, and its sign says what it is and the number behind its height.
//
//   Fleet        — one building per agent that ran or remembers anything; height = runs in 24 h + memories / 50
//   Memory       — one per memory category; height = rows in it
//   Models       — one per machine in the model pool; height = calls answered in 24 h
//   Studio       — one per creation look, plus worlds and music; height = jobs in 7 days
//   Intelligence — one per thinking loop (reflections, goals, consciousness audits, verifier, research, daemon cycles,
//                  traffic tunings, forged skills); height = rows (all time)
//   Receipts     — one per receipt kind; height = signed receipts
// Sky (machine.js, re-read every minute): failed agent runs in the last hour → rain or thunderstorms, blocking
// self-audit findings and waiting approvals → alerts, a stopped daemon → night. The same renderer as the real cities
// (page-kit/city.js), so walking, signs, traffic and weather work the same way.
import { db } from '../db.js';

const now = () => Date.now();
const has = t => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
const safe = (fn, fb) => { try { return fn(); } catch (e) { console.error('[machine-city]', e.message); return fb; } };
const count = (sql, ...a) => safe(() => db.prepare(sql).get(...a)?.n ?? 0, 0);

/** What the city is made of, read from the live tables. */
export function machineFacts() {
  const day = now() - 86_400_000, week = now() - 7 * 86_400_000, hour = now() - 3_600_000;
  const fleet = new Map();
  if (has('runs')) for (const r of safe(() => db.prepare("SELECT substr(model, 1, instr(model, ':') - 1) a, COUNT(*) n FROM runs WHERE created_at > ? AND instr(model, ':') > 0 GROUP BY a").all(day), []))
    if (r.a) fleet.set(r.a, { runs: r.n, memories: 0 });
  if (has('agent_memories')) for (const r of safe(() => db.prepare('SELECT agent_id a, COUNT(*) n FROM agent_memories GROUP BY agent_id').all(), []))
    fleet.set(r.a, { runs: fleet.get(r.a)?.runs || 0, memories: r.n });
  const agents = [...fleet].map(([name, v]) => ({ name, value: v.runs + v.memories / 50, label: `${v.runs} runs today, ${v.memories} memories` }))
    .sort((p, q) => q.value - p.value).slice(0, 36);
  const memory = has('agent_memories') ? safe(() => db.prepare('SELECT category name, COUNT(*) n FROM agent_memories GROUP BY category ORDER BY n DESC LIMIT 20').all(), [])
    .map(r => ({ name: r.name, value: r.n, label: `${r.n} memories` })) : [];
  const models = has('fleet_model_calls') ? safe(() => db.prepare('SELECT host name, COUNT(*) n, SUM(ok) ok FROM fleet_model_calls WHERE at > ? GROUP BY host ORDER BY n DESC').all(day), [])
    .map(r => ({ name: r.name || 'unknown', value: r.n, label: `${r.n} calls today, ${Math.round(100 * (r.ok || 0) / (r.n || 1))} % answered` })) : [];
  const studio = has('creation_jobs') ? safe(() => db.prepare('SELECT style name, COUNT(*) n FROM creation_jobs WHERE created_at > ? GROUP BY style ORDER BY n DESC').all(week), [])
    .map(r => ({ name: `${r.name} films`, value: r.n, label: `${r.n} made this week` })) : [];
  for (const [t, name] of [['worlds', 'walkable worlds'], ['music_jobs', 'songs']]) if (has(t)) { const n = count(`SELECT COUNT(*) n FROM ${t} WHERE created_at > ?`, week); studio.push({ name, value: n, label: `${n} made this week` }); }
  const intelligence = [['reflections', 'reflection'], ['goal_executions', 'goal execution'], ['consciousness_audits', 'consciousness audits'], ['verification_loops', 'verifier'],
    ['research_items', 'research reading'], ['daemon_cycles', 'daemon cycles'], ['traffic_tunings', 'traffic tuning'], ['forged_skills', 'forged skills'], ['traffic_whatifs', 'what-ifs']]
    .filter(([t]) => has(t)).map(([t, name]) => { const n = count(`SELECT COUNT(*) n FROM ${t}`); return { name, value: n, label: `${n} so far` }; });
  const receipts = has('tool_receipts') ? safe(() => db.prepare('SELECT kind name, COUNT(*) n FROM tool_receipts GROUP BY kind').all(), [])
    .map(r => ({ name: `${r.name} receipts`, value: r.n, label: `${r.n} signed` })) : [];
  // health
  const runsHour = count('SELECT COUNT(*) n FROM runs WHERE created_at > ? AND status IN (\'done\', \'error\', \'timeout\')', hour);
  const errorsHour = count("SELECT COUNT(*) n FROM runs WHERE created_at > ? AND status IN ('error', 'timeout')", hour);
  const blocking = has('self_audit_findings') ? safe(() => db.prepare("SELECT subject, check_name FROM self_audit_findings WHERE resolved_at IS NULL AND severity = 'BLOCKING' LIMIT 3").all(), []) : [];
  const approvals = has('approvals') ? count("SELECT COUNT(*) n FROM approvals WHERE status = 'pending'") : 0;
  const lastCycle = has('daemon_cycles') ? safe(() => db.prepare('SELECT MAX(created_at) t FROM daemon_cycles').get()?.t, null) : null;
  const callsHour = has('fleet_model_calls') ? count('SELECT COUNT(*) n FROM fleet_model_calls WHERE at > ?', hour) : 0;
  return {
    districts: [
      { id: 'fleet', name: 'Fleet', cat: 'civic', items: agents },
      { id: 'memory', name: 'Memory', cat: 'culture', items: memory },
      { id: 'models', name: 'Models', cat: 'money', items: models },
      { id: 'studio', name: 'Studio', cat: 'shop', items: studio },
      { id: 'intelligence', name: 'Intelligence', cat: 'health', items: intelligence },
      { id: 'receipts', name: 'Receipts', cat: 'address', items: receipts },
    ],
    health: { runsHour, errorsHour, blocking, approvals, lastCycle, callsHour },
  };
}

// ── layout (pure) ─────────────────────────────────────────────────────────────────────────────────────────────────
export const LAYOUT = Object.freeze({ cols: 3, district: 200, street: 14, plot: 30, gap: 8 });

/** Height in metres from a measured value: grows with the logarithm, so a 1,000-row table is not a 10 km tower. */
export function heightOf(value, max) {
  if (!(value > 0)) return 4;
  const v = Math.log10(1 + value), m = Math.log10(1 + Math.max(value, max || value));
  return +(6 + 110 * (v / (m || 1))).toFixed(1);
}

/** The city spec the city renderer takes: buildings, streets, parks, signs, a start point and stats. */
export function machineLayout(facts) {
  const { cols, district: D, street: S, plot: P, gap: G } = LAYOUT;
  const rows = Math.ceil(facts.districts.length / cols);
  const W = cols * D + (cols + 1) * S, H = rows * D + (rows + 1) * S;
  const ox = -W / 2, oz = -H / 2;
  const buildings = [], roads = [], green = [], signs = [];
  // the street grid around and between the districts
  for (let c = 0; c <= cols; c++) { const x = ox + c * (D + S) + S / 2; roads.push({ line: [[x, oz], [x, oz + H]], w: S - 2, major: c === 0 || c === cols, path: false, name: `${c + 1}st Avenue` }); }
  for (let r = 0; r <= rows; r++) { const z = oz + r * (D + S) + S / 2; roads.push({ line: [[ox, z], [ox + W, z]], w: S - 2, major: r === 0 || r === rows, path: false, name: `Street ${r + 1}` }); }
  const per = Math.floor((D - G) / (P + G));                        // plots per side of a district
  facts.districts.forEach((d, i) => {
    const cx0 = ox + S + (i % cols) * (D + S), cz0 = oz + S + Math.floor(i / cols) * (D + S);
    const max = Math.max(0, ...d.items.map(t => t.value));
    signs.push({ name: `${d.name} district`, kind: 'district', cat: d.cat, x: +(cx0 + 4).toFixed(1), z: +(cz0 + 4).toFixed(1) });
    if (!d.items.length) { green.push([[cx0 + G, cz0 + G], [cx0 + D - G, cz0 + G], [cx0 + D - G, cz0 + D - G], [cx0 + G, cz0 + D - G]]); return; }
    d.items.slice(0, per * per).forEach((t, k) => {
      // plots from the outside in, so the busiest stand on the streets you walk
      const ring = ringOrder(per)[k];
      const x0 = cx0 + G + ring[0] * (P + G), z0 = cz0 + G + ring[1] * (P + G);
      buildings.push({ ring: [[x0, z0], [x0 + P, z0], [x0 + P, z0 + P], [x0, z0 + P]], h: heightOf(t.value, max), kind: d.id, num: null, name: `${d.id}:${t.name}` });
      // the sign stands on the plot's street side
      const onLeft = ring[0] === 0, onTop = ring[1] === 0, onRight = ring[0] === per - 1;
      const sx = onLeft ? x0 - 3 : onRight ? x0 + P + 3 : x0 + P / 2, sz = onTop ? z0 - 3 : onLeft || onRight ? z0 + P / 2 : z0 + P + 3;
      signs.push({ name: `${t.name}: ${t.label}`.slice(0, 40), kind: d.id, cat: d.cat, x: +sx.toFixed(1), z: +sz.toFixed(1) });
    });
  });
  // start on the first avenue, facing the side of the first district's busiest building (plot 0, the corner plot)
  const start = { x: +(ox + S / 2).toFixed(1), z: +(oz + S + G + P / 2).toFixed(1), yaw: +(Math.PI / 2).toFixed(4) };
  return {
    radiusM: Math.ceil(Math.max(W, H) / 2), buildings, roads, green, water: [], signs, start,
    stats: { buildings: buildings.length, mappedHeights: buildings.length, estimatedHeights: 0, signs: signs.length, roads: roads.length, green: green.length, water: 0, tiles: 0 },
  };
}

/** Plot positions on an n×n block, outermost ring first (clockwise from the top-left). */
export function ringOrder(n) {
  const out = [];
  for (let r = 0; r < Math.ceil(n / 2); r++) {
    const a = r, b = n - 1 - r;
    if (a === b) { out.push([a, a]); continue; }
    for (let x = a; x < b; x++) out.push([x, a]);
    for (let z = a; z < b; z++) out.push([b, z]);
    for (let x = b; x > a; x--) out.push([x, b]);
    for (let z = b; z > a; z--) out.push([a, z]);
  }
  return out;
}

// ── the sky is the system's health (pure) ─────────────────────────────────────────────────────────────────────────
export function machineWeather(health, at = now()) {
  const { runsHour = 0, errorsHour = 0, blocking = [], approvals = 0, lastCycle = null, callsHour = 0 } = health || {};
  const rate = runsHour ? errorsHour / runsHour : 0;
  const asleep = !lastCycle || at - lastCycle > 2 * 3_600_000;
  const sky = rate >= 0.35 && runsHour >= 3 ? 'Thunderstorms' : rate >= 0.15 && runsHour >= 3 ? 'Rain' : approvals > 0 || blocking.length ? 'Mostly Cloudy' : 'Sunny';
  const why = runsHour ? `${errorsHour} of ${runsHour} agent runs failed in the last hour` : 'no agent runs in the last hour';
  const alerts = [...blocking.map(b => ({ event: `Blocking: ${String(b.check_name || 'finding')} ${String(b.subject || '')}`.trim().slice(0, 60), severity: 'Severe' })),
    ...(approvals ? [{ event: `${approvals} approval${approvals === 1 ? '' : 's'} waiting for you`, severity: 'Minor' }] : [])];
  return {
    available: true, place: 'Chandra', label: 'System weather',
    now: { shortForecast: `${sky} — ${why}${asleep ? '; the daemon is asleep' : ''}`, temperature: null, unit: '', isDaytime: !asleep, pop: Math.round(rate * 100),
      windSpeed: `${callsHour} model calls/h`, windDirection: '', windMps: Math.min(15, callsHour / 20), windFromDeg: 225 },
    alerts,
  };
}

// ── what is busy right now: a beacon on each building whose thing is working (read every minute) ────────────────
export const BEACON = Object.freeze({ running: [1, 0.82, 0.3], waiting: [1, 0.25, 0.2], model: [0.3, 0.9, 1], studio: [1, 0.4, 0.9], thinking: [0.4, 1, 0.5], receipt: [1, 1, 1] });

/** Names of buildings (district:item, as machineLayout names them) whose thing is working now. */
export function machineActive(at = now()) {
  const recent = at - 5 * 60_000, out = [];
  const add = (district, name, color, why) => out.push({ name: `${district}:${name}`, color, why });
  if (has('runs')) for (const r of safe(() => db.prepare("SELECT substr(model, 1, instr(model, ':') - 1) a, status FROM runs WHERE status IN ('running', 'queued', 'awaiting_approval') AND instr(model, ':') > 0").all(), []))
    add('fleet', r.a, r.status === 'awaiting_approval' ? BEACON.waiting : BEACON.running, r.status === 'awaiting_approval' ? 'waiting for your approval' : 'running');
  if (has('fleet_model_calls')) for (const r of safe(() => db.prepare('SELECT DISTINCT host FROM fleet_model_calls WHERE at > ?').all(recent), [])) add('models', r.host || 'unknown', BEACON.model, 'answered in the last 5 minutes');
  if (has('creation_jobs')) for (const r of safe(() => db.prepare("SELECT DISTINCT style FROM creation_jobs WHERE status = 'running'").all(), [])) add('studio', `${r.style} films`, BEACON.studio, 'rendering');
  for (const [t, name] of [['worlds', 'walkable worlds'], ['music_jobs', 'songs']])
    if (has(t) && count(`SELECT COUNT(*) n FROM ${t} WHERE status = 'running'`)) add('studio', name, BEACON.studio, 'being made');
  const thinking = [['reflections', 'reflection', 'created_at > ?', [recent]], ['goal_executions', 'goal execution', 'finished_at IS NULL AND started_at > ?', [at - 15 * 60_000]],
    ['verification_loops', 'verifier', "status = 'running'", []], ['traffic_tunings', 'traffic tuning', "status = 'running'", []], ['traffic_whatifs', 'what-ifs', "status = 'running'", []],
    ['consciousness_audits', 'consciousness audits', "created_at > datetime('now', '-5 minutes')", []]];
  for (const [t, name, where, args] of thinking) if (has(t) && count(`SELECT COUNT(*) n FROM ${t} WHERE ${where}`, ...args)) add('intelligence', name, BEACON.thinking, 'working now');
  if (has('tool_receipts')) for (const r of safe(() => db.prepare('SELECT DISTINCT kind FROM tool_receipts WHERE created_at > ?').all(recent), [])) add('receipts', `${r.kind} receipts`, BEACON.receipt, 'signed in the last 5 minutes');
  return out;
}

const js = v => JSON.stringify(v).replace(/</g, '\\u003c');
/** The live script beside the machine city: the sky, and (when given) the beacons. */
export const machineScript = (value, active = null) => `window.__chandraWeather && window.__chandraWeather(${js(value)});` + (active ? `\nwindow.__chandraMachine && window.__chandraMachine(${js({ active })});` : '');
