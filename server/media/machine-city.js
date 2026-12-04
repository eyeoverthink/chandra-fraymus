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
  // a run closed by a restart or a sweep did not fail: the server stopped under it (every restart would read as a storm)
  const NOT_A_FAILURE = "AND COALESCE(error, '') NOT LIKE '%restart%' AND COALESCE(error, '') NOT LIKE 'swept%'";
  const runsHour = count(`SELECT COUNT(*) n FROM runs WHERE created_at > ? AND status IN ('done', 'error', 'timeout') ${NOT_A_FAILURE}`, hour);
  const errorsHour = count(`SELECT COUNT(*) n FROM runs WHERE created_at > ? AND status IN ('error', 'timeout') ${NOT_A_FAILURE}`, hour);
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
export function machineLayout(facts, { townCount = 0, worksCount = 0 } = {}) {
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
      buildings.push({ ring: [[x0, z0], [x0 + P, z0], [x0 + P, z0 + P], [x0, z0 + P]], h: heightOf(t.value, max), kind: d.id, num: null, name: `${d.id}:${t.name}`,
        label: `${d.name}: ${t.name}`, verb: 'look inside', open: { type: 'script', src: `place.js?name=${encodeURIComponent(`${d.id}:${t.name}`)}` } });
      // the sign stands on the plot's street side
      const onLeft = ring[0] === 0, onTop = ring[1] === 0, onRight = ring[0] === per - 1;
      const sx = onLeft ? x0 - 3 : onRight ? x0 + P + 3 : x0 + P / 2, sz = onTop ? z0 - 3 : onLeft || onRight ? z0 + P / 2 : z0 + P + 3;
      signs.push({ name: `${t.name}: ${t.label}`.slice(0, 40), kind: d.id, cat: d.cat, x: +sx.toFixed(1), z: +sz.toFixed(1) });
    });
  });
  // start on the first avenue, facing the side of the first district's busiest building (plot 0, the corner plot)
  const start = { x: +(ox + S / 2).toFixed(1), z: +(oz + S + G + P / 2).toFixed(1), yaw: +(Math.PI / 2).toFixed(4) };
  // the Town's streets, for room to grow (its structures arrive live through machine.js)
  let reach = Math.max(W, H) / 2;
  if (townCount > 0) {
    // the same origin the structures use (townOrigin), so streets and plots always line up
    const rows = townRows(townCount), o = townOrigin();
    const tr = townRoads(rows, o); roads.push(...tr);
    for (const r of tr) for (const [x, z] of r.line) reach = Math.max(reach, Math.abs(x) + 20, Math.abs(z) + 20);
    signs.push({ name: 'The Town: every saved thing', kind: 'district', cat: 'stay', x: +(ox + 4).toFixed(1), z: +(o.top + 10).toFixed(1) });
  }
  if (worksCount > 0) {
    const wr = worksRoads(worksCount); roads.push(...wr);
    for (const r of wr) for (const [x, z] of r.line) reach = Math.max(reach, Math.abs(x) + 20, Math.abs(z) + 20);
    const o = worksOrigin(); signs.push({ name: 'The Works: Chandra improving itself', kind: 'district', cat: 'money', x: +(o.left + 8).toFixed(1), z: +(o.top + 4).toFixed(1) });
  }
  return {
    radiusM: Math.ceil(reach), buildings, roads, green, water: [], signs, start,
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
  // the Works: code waiting for you to inspect (red), an experiment being measured (green)
  if (has('smk_code_proposals')) for (const r of safe(() => db.prepare("SELECT id FROM smk_code_proposals WHERE status = 'ready'").all(), [])) out.push({ name: `works:code:${r.id}`, color: BEACON.waiting, why: 'ready for you to inspect' });
  if (has('smk_experiments')) for (const r of safe(() => db.prepare("SELECT id FROM smk_experiments WHERE verdict = 'running'").all(), [])) out.push({ name: `works:exp:${r.id}`, color: BEACON.thinking, why: 'being measured' });
  return out;
}

const js = v => JSON.stringify(v).replace(/</g, '\\u003c');
/** The live script beside the machine city: the sky, and (when given) the beacons. */
// beacons go last, so a beacon on a Town or Works building finds it on the very first load
export const machineScript = (value, active = null, town = null, events = null, works = null) => `window.__chandraWeather && window.__chandraWeather(${js(value)});` + (town ? `\nwindow.__chandraTown && window.__chandraTown(${js(Array.isArray(town) ? { items: town } : town)});` : '') + (works ? `\nwindow.__chandraWorks && window.__chandraWorks(${js({ items: works })});` : '') + (events ? `\nwindow.__chandraEvents && window.__chandraEvents(${js({ events })});` : '') + (active ? `\nwindow.__chandraMachine && window.__chandraMachine(${js({ active })});` : '');
export const itemScript = value => `window.__chandraOpenText && window.__chandraOpenText(${js(value)});`;

// ── the Town: every saved thing is a structure (2026-12-04, Vaughn: "every time a file, dream, media, data is saved, it
//    should occupy a new business, home, structure … functional in that space") ───────────────────────────────────────
// Plots are handed out in the order things were saved, so a structure never moves when something new arrives; the
// page adds new ones live (machine.js, every minute). Walk up to one and press Enter: a cinema plays its film, a record
// shop its song, a gallery shows its picture, a storefront opens its site, a home reads its dream, an office its text.
// The narrator's ~1,000 voice clips are ONE radio station (it plays the latest), not a thousand homes.
export const TOWN = Object.freeze({ plot: 16, gap: 4, side: 4, street: 12, blocksPerRow: 10, maxShown: 1600 });

export const TOWN_KINDS = Object.freeze({
  radio:   { label: 'Radio station', h: 34, col: [0.85, 0.28, 0.3], verb: 'listen' },
  video:   { label: 'Cinema',        h: 16, col: [0.55, 0.25, 0.55], verb: 'watch' },
  song:    { label: 'Record shop',   h: 9,  col: [0.95, 0.55, 0.2], verb: 'play' },
  image:   { label: 'Gallery',       h: 11, col: [0.9, 0.88, 0.8], verb: 'look' },
  site:    { label: 'Storefront',    h: 13, col: [0.2, 0.55, 0.85], verb: 'open' },
  report:  { label: 'Office',        h: 22, col: [0.45, 0.5, 0.55], verb: 'read' },
  wiki:    { label: 'Library',       h: 18, col: [0.6, 0.5, 0.35], verb: 'read' },
  draft:   { label: 'Office',        h: 20, col: [0.5, 0.52, 0.6], verb: 'read' },
  client:  { label: 'Workshop',      h: 8,  col: [0.4, 0.45, 0.3], verb: 'read' },
  dream:   { label: 'Home',          h: 6,  col: [0.86, 0.76, 0.6], verb: 'read', home: true },
  upload:  { label: 'Warehouse',     h: 10, col: [0.5, 0.42, 0.36], verb: 'see' },
});

/** Where plot i of the Town is: blocks of 4×4 plots, six blocks a row, rows going south from `top`. Pure. */
export function townPlot(i, { left, top }) {
  const { plot: P, gap: G, side: N, street: S, blocksPerRow: BR } = TOWN;
  const block = Math.floor(i / (N * N)), k = i % (N * N), bs = N * P + (N + 1) * G;
  const bx = left + S + (block % BR) * (bs + S), bz = top + S + Math.floor(block / BR) * (bs + S);
  const x = bx + G + (k % N) * (P + G), z = bz + G + Math.floor(k / N) * (P + G);
  return { x, z, w: P, d: P };
}
/** The Town's streets for `rows` rows of blocks, between and around the blocks. Pure. */
export function townRoads(rows, { left, top }) {
  const { plot: P, gap: G, side: N, street: S, blocksPerRow: BR } = TOWN;
  const bs = N * P + (N + 1) * G, W = BR * bs + (BR + 1) * S, H = rows * bs + (rows + 1) * S, out = [];
  for (let c = 0; c <= BR; c++) { const x = left + c * (bs + S) + S / 2; out.push({ line: [[x, top], [x, top + H]], w: S - 2, major: false, path: false, name: `Town Avenue ${c + 1}` }); }
  for (let r = 0; r <= rows; r++) { const z = top + r * (bs + S) + S / 2; out.push({ line: [[left, z], [left + W, z]], w: S - 2, major: r === 0, path: false, name: `Town Street ${r + 1}` }); }
  return out;
}
/** Where the Town starts: just south of the districts, sharing their west edge. Pure. */
export function townOrigin() {
  const { cols, district: D, street: S } = LAYOUT, rows = 2;
  const W = cols * D + (cols + 1) * S, H = rows * D + (rows + 1) * S;
  return { left: -W / 2, top: -H / 2 + H - TOWN.street / 2 };
}

const hashOf = s => { let h = 2166136261; for (const ch of String(s)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; } return h / 2 ** 32; };
const short = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

/** One structure from one saved thing. Pure (open is what the page does when you press Enter there). */
export function townStructure(item, index, origin = townOrigin()) {
  const t = TOWN_KINDS[item.type] || TOWN_KINDS.upload, p = townPlot(index, origin), r = hashOf(item.key);
  const shade = 0.88 + 0.24 * r;
  return { id: item.key, type: item.type, x: p.x, z: p.z, w: p.w, d: p.d, h: +(t.h * (t.home ? 1 : 0.8 + 0.5 * r) + (item.boost || 0)).toFixed(1),
    col: t.col.map(c => +Math.min(1, c * shade).toFixed(3)), home: !!t.home, label: `${t.label}: ${short(item.title, 60)}`, verb: t.verb, at: item.at, open: item.open };
}

let townCache = { at: 0, value: null };
/** Every saved thing, oldest first, as {key, type, title, at, open}. Cached 60 s. */
export async function townItems({ fresh = false } = {}) {
  if (!fresh && townCache.value && now() - townCache.at < 60_000) return townCache.value;
  const { listArtifacts } = await import('../hermes/free-tools.js');
  const items = [];
  const media = (kind, id) => `/api/hermes/artifacts/media?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`;
  let narration = { n: 0, latest: null };
  for (const kind of ['site', 'wiki', 'client', 'report', 'draft', 'image', 'video', 'audio']) {
    const list = safe(() => listArtifacts({ kind, limit: 5000 }).artifacts, []);
    for (const a of list) {
      if (kind === 'audio' && !a.music) { narration.n++; if (!narration.latest || a.at > narration.latest.at) narration.latest = a; continue; }
      const type = kind === 'audio' ? 'song' : kind;
      const open = kind === 'site' ? { type: 'link', src: `/sites/${encodeURIComponent(a.id)}/` }
        : ['image', 'video', 'audio'].includes(kind) ? { type: kind === 'audio' ? 'audio' : kind, src: a.media || media(kind, a.id) }
        : { type: 'script', src: `item.js?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(a.id)}` };
      items.push({ key: `${kind}:${a.id}`, type, title: a.title || a.id, at: Number(a.at) || 0, open });
    }
  }
  if (has('agent_memories')) for (const r of safe(() => db.prepare("SELECT id, value, created_at FROM agent_memories WHERE category = 'dream' ORDER BY id").all(), []))
    items.push({ key: `dream:${r.id}`, type: 'dream', title: short(r.value, 80), at: r.created_at, open: { type: 'text', title: 'A dream', text: String(r.value).slice(0, 2000) } });
  if (has('fraymus_os_attachments')) for (const r of safe(() => db.prepare('SELECT id, name, kind, bytes, shelf_file, created_at FROM fraymus_os_attachments ORDER BY created_at').all(), []))
    items.push({ key: `upload:${r.id}`, type: 'upload', title: r.name, at: r.created_at,
      open: r.shelf_file && r.kind === 'image' ? { type: 'image', src: media('image', r.shelf_file) } : r.shelf_file && r.kind === 'video' ? { type: 'video', src: media('video', r.shelf_file) }
        : { type: 'text', title: r.name, text: `${r.name}\n${r.kind}, ${Math.round((r.bytes || 0) / 1024)} KB, uploaded ${new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' ')}` } });
  items.sort((p, q) => p.at - q.at || (p.key < q.key ? -1 : 1));
  // the radio station takes plot 0 for good; it plays the narrator's latest clip and grows with how many there are
  const radio = { key: 'radio:narrator', type: 'radio', title: `the narrator (${narration.n} clips)`, at: 0, boost: Math.min(40, Math.log10(1 + narration.n) * 10),
    open: narration.latest ? { type: 'audio', src: narration.latest.media || media('audio', narration.latest.id), title: narration.latest.title } : { type: 'text', title: 'Radio station', text: 'Nothing on air yet.' } };
  const value = [radio, ...items];
  townCache = { at: now(), value };
  return value;
}

/** The structures the page draws (the newest TOWN.maxShown, each on the plot its save order gives it). */
export async function townStructures(opts) {
  const items = await townItems(opts), origin = townOrigin();
  const all = items.map((it, i) => townStructure(it, i, origin));
  return all.length > TOWN.maxShown ? [all[0], ...all.slice(-(TOWN.maxShown - 1))] : all;
}
/**
 * What the page needs of the Town (pure): the radio station always (it changes every minute), and either every building
 * or, when the page names the last building it has (`after`) and that building is still in the list, only the ones
 * after it plus the total, so the page can drop as many of its oldest as fell off the drawn window. ~650 KB → a few
 * hundred bytes a minute.
 */
export function townDelta(structures, after = null) {
  const radio = structures.find(s => s.type === 'radio') || null, list = structures.filter(s => s.type !== 'radio');
  const k = after ? list.findIndex(s => s.id === String(after)) : -1;
  if (k < 0) return { radio, items: list, total: list.length };
  return { radio, after: String(after), append: list.slice(k + 1), total: list.length };
}
export const townRows = n => Math.max(2, Math.ceil(n / (TOWN.side * TOWN.side * TOWN.blocksPerRow)));

// ── couriers: real events travelling between buildings (2026-12-04, "people are processes") ─────────────────────────
// Each event of the last minute becomes a courier the page drives along the streets from the building that did it to
// the building it was done to. A name the city has no building for falls back to its district (`fleet:*`).
export const COURIER = Object.freeze({ model: [0.35, 0.85, 1], receipt: [1, 1, 1], saved: [1, 0.45, 0.9], dream: [0.45, 1, 0.55] });

/** Events since `since` (ms), oldest first, at most 80: {from, to, color, what, at}. */
export async function machineEvents(since = now() - 60_000) {
  const out = [];
  const ev = (from, to, color, what, at) => out.push({ from, to, color, what: short(what, 80), at });
  if (has('fleet_model_calls')) for (const r of safe(() => db.prepare('SELECT agent_id a, host, at FROM fleet_model_calls WHERE at > ? ORDER BY at LIMIT 60').all(since), []))
    ev(r.a ? `fleet:${r.a}` : 'fleet:*', `models:${r.host || 'unknown'}`, COURIER.model, `${r.a || 'an agent'} asked ${r.host || 'a model'}`, r.at);
  if (has('tool_receipts')) for (const r of safe(() => db.prepare('SELECT agent_id a, kind, created_at at FROM tool_receipts WHERE created_at > ? ORDER BY created_at LIMIT 20').all(since), []))
    ev(r.a ? `fleet:${r.a}` : 'fleet:*', `receipts:${r.kind} receipts`, COURIER.receipt, `${r.a || 'a run'} signed a ${r.kind} receipt`, r.at);
  for (const it of (await townItems()).filter(i => i.at > since && i.type !== 'radio'))
    it.type === 'dream' ? ev('intelligence:daemon cycles', it.key, COURIER.dream, 'a dream was kept', it.at)
      : ev('studio:*', it.key, COURIER.saved, `saved: ${it.title}`, it.at);
  return out.sort((p, q) => p.at - q.at).slice(-80);
}

// ── every district building opens what it stands for (2026-12-04, "functional in that space") ───────────────────────
const ago = t => { const s = Math.max(0, (now() - Number(t)) / 1000); return s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`; };
const textAgo = t => { const ms = Date.parse(String(t).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(t)) ? '' : 'Z')); return Number.isFinite(ms) ? ago(ms) : String(t); };
const lines = rows => rows.length ? rows.join('\n') : '(nothing yet)';

/** What one district building (district:item) shows when you press Enter there: {title, text, media?}. Read-only. */
export async function buildingDetail(name) {
  const n = String(name || ''), i = n.indexOf(':'), district = n.slice(0, i), item = n.slice(i + 1);
  if (i < 0 || !item) return { title: 'Unknown', text: 'No such building.' };
  const day = now() - 86_400_000;
  if (district === 'fleet') {
    let role = '';
    try { const { getAgent } = await import('../fleet/runtime.js'); const a = getAgent('local', item); role = a ? [a.name || item, a.role, a.description].filter(Boolean).join(' — ') : ''; } catch (e) { role = ''; }
    const by = has('runs') ? safe(() => db.prepare("SELECT status, COUNT(*) n FROM runs WHERE created_at > ? AND model LIKE ? GROUP BY status").all(day, `${item}:%`), []) : [];
    const recent = has('runs') ? safe(() => db.prepare("SELECT r.status, r.created_at, (SELECT content FROM messages m WHERE m.thread_id = r.thread_id AND m.role = 'user' AND m.created_at <= r.created_at + 5000 ORDER BY m.id DESC LIMIT 1) task FROM runs r WHERE r.model LIKE ? ORDER BY r.created_at DESC LIMIT 6").all(`${item}:%`), []) : [];
    const mems = has('agent_memories') ? safe(() => db.prepare('SELECT category, value, created_at FROM agent_memories WHERE agent_id = ? ORDER BY id DESC LIMIT 5').all(item), []) : [];
    const memN = count('SELECT COUNT(*) n FROM agent_memories WHERE agent_id = ?', item);
    return { title: `Agent: ${item}`, text: [role || `Agent ${item}`, '', `Today: ${by.map(b => `${b.n} ${b.status}`).join(', ') || 'no runs'}`, '',
      'Latest runs:', lines(recent.map(r => `· ${r.status.padEnd(9)} ${ago(r.created_at).padEnd(12)} ${short(r.task || '(no task text)', 110)}`)), '',
      `Memories: ${memN}. Newest:`, lines(mems.map(m => `· [${m.category}] ${short(m.value, 140)}`))].join('\n') };
  }
  if (district === 'memory') {
    const rows = safe(() => db.prepare('SELECT agent_id, value, confidence, created_at FROM agent_memories WHERE category = ? ORDER BY id DESC LIMIT 8').all(item), []);
    return { title: `Memory: ${item}`, text: [`${count('SELECT COUNT(*) n FROM agent_memories WHERE category = ?', item)} memories in "${item}". Newest:`, '',
      lines(rows.map(r => `· ${ago(r.created_at).padEnd(12)} ${r.agent_id}: ${short(r.value, 160)}`))].join('\n') };
  }
  if (district === 'models') {
    const s = safe(() => db.prepare('SELECT COUNT(*) n, SUM(ok) ok, AVG(ms) ms FROM fleet_model_calls WHERE host = ? AND at > ?').get(item, day), {}) || {};
    const ms = safe(() => db.prepare('SELECT model, COUNT(*) n FROM fleet_model_calls WHERE host = ? AND at > ? GROUP BY model ORDER BY n DESC').all(item, day), []);
    return { title: `Model machine: ${item}`, text: [`Calls today: ${s.n || 0}, answered ${s.n ? Math.round(100 * (s.ok || 0) / s.n) : 0} %, typical ${s.ms ? (s.ms / 1000).toFixed(1) : '–'} s a call.`, '',
      'Models it ran:', lines(ms.map(m => `· ${m.model}: ${m.n} calls`))].join('\n') };
  }
  if (district === 'studio') {
    const style = item.replace(/ films$/, '');
    if (item.endsWith(' films') && has('creation_jobs')) {
      const jobs = safe(() => db.prepare('SELECT request, status, output, created_at FROM creation_jobs WHERE style = ? ORDER BY created_at DESC LIMIT 6').all(style), []);
      let media = null;
      for (const j of jobs) { try { const o = JSON.parse(j.output || 'null'); if (o?.url && o.kind === 'video') { media = { type: 'video', src: o.url }; break; } } catch (_) { /* no output */ } }
      return { title: `Studio: ${item}`, media, text: [media ? 'Playing the newest one.' : 'No finished film to play yet.', '', 'Latest jobs:', lines(jobs.map(j => `· ${j.status.padEnd(9)} ${ago(j.created_at).padEnd(12)} ${short(j.request, 120)}`))].join('\n') };
    }
    const t = item === 'songs' ? 'music_jobs' : item === 'walkable worlds' ? 'worlds' : null;
    const rows = t && has(t) ? safe(() => db.prepare(`SELECT request, status, created_at FROM ${t} ORDER BY created_at DESC LIMIT 8`).all(), []) : [];
    return { title: `Studio: ${item}`, text: ['Latest:', lines(rows.map(r => `· ${String(r.status).padEnd(9)} ${ago(r.created_at).padEnd(12)} ${short(r.request, 120)}`))].join('\n') };
  }
  if (district === 'intelligence') {
    const q = {
      'reflection': () => safe(() => db.prepare('SELECT insights x, created_at t FROM reflections ORDER BY created_at DESC LIMIT 5').all(), []).map(r => `· ${ago(r.t)}: ${short(r.x, 200)}`),
      'goal execution': () => safe(() => db.prepare('SELECT agent_id, status, quality, reply_excerpt, started_at FROM goal_executions ORDER BY started_at DESC LIMIT 6').all(), []).map(r => `· ${ago(r.started_at).padEnd(12)} ${r.agent_id} ${r.status}${r.quality != null ? ` (quality ${Number(r.quality).toFixed(2)})` : ''}: ${short(r.reply_excerpt, 110)}`),
      'consciousness audits': () => safe(() => db.prepare('SELECT verdict, proofs_passed, ei, phi, created_at FROM consciousness_audits ORDER BY rowid DESC LIMIT 6').all(), []).map(r => `· ${textAgo(r.created_at).padEnd(12)} ${r.verdict} — ${r.proofs_passed}/4 proofs, EI ${Number(r.ei).toFixed(2)}, Φ ${Number(r.phi).toFixed(2)}`),
      'verifier': () => safe(() => db.prepare('SELECT goal, status, created_at FROM verification_loops ORDER BY created_at DESC LIMIT 6').all(), []).map(r => `· ${String(r.status).padEnd(9)} ${ago(r.created_at).padEnd(12)} ${short(r.goal, 120)}`),
      'research reading': () => safe(() => db.prepare("SELECT title, status, relevance FROM research_items ORDER BY rowid DESC LIMIT 6").all(), []).map(r => `· ${String(r.status).padEnd(10)} ${Number(r.relevance || 0).toFixed(2)} ${short(r.title, 120)}`),
      'daemon cycles': () => safe(() => db.prepare('SELECT type, input_summary, duration_ms, created_at FROM daemon_cycles ORDER BY created_at DESC LIMIT 6').all(), []).map(r => `· ${ago(r.created_at).padEnd(12)} ${r.type} ${(Number(r.duration_ms || 0) / 1000).toFixed(0)} s ${short(r.input_summary, 90)}`),
      'traffic tuning': () => safe(() => db.prepare('SELECT place, status, result, created_at FROM traffic_tunings ORDER BY created_at DESC LIMIT 5').all(), []).map(r => { let why = ''; try { why = JSON.parse(r.result || 'null')?.reason || ''; } catch (_) { why = ''; } return `· ${String(r.status).padEnd(9)} ${ago(r.created_at).padEnd(12)} ${short(r.place, 50)} ${short(why, 90)}`; }),
      'forged skills': () => safe(() => db.prepare('SELECT name, status, calls, description FROM forged_skills ORDER BY created_at DESC LIMIT 8').all(), []).map(r => `· ${String(r.status).padEnd(8)} ${r.name} (${r.calls || 0} calls): ${short(r.description, 90)}`),
      'what-ifs': () => safe(() => db.prepare('SELECT place, status, results, created_at FROM traffic_whatifs ORDER BY created_at DESC LIMIT 4').all(), []).map(r => { let v = ''; try { v = (JSON.parse(r.results || '[]') || []).map(x => `${x.what}: ${x.verdict || 'skipped'}`).join('; '); } catch (_) { v = ''; } return `· ${ago(r.created_at).padEnd(12)} ${short(r.place, 40)} ${short(v, 120)}`; }),
    }[item];
    return { title: `Thinking: ${item}`, text: ['Latest:', lines(q ? q() : [])].join('\n') };
  }
  if (district === 'receipts') {
    const kind = item.replace(/ receipts$/, '');
    const rows = has('tool_receipts') ? safe(() => db.prepare('SELECT id, run_id, approval_id, agent_id, tool_calls, decision, created_at FROM tool_receipts WHERE kind = ? ORDER BY created_at DESC LIMIT 6').all(kind), []) : [];
    let key = '';
    try { const { publicKey } = await import('../fleet/receipts.js'); key = publicKey().publicKeyHex; } catch (_) { key = '(unavailable)'; }
    return { title: `Receipts: ${kind}`, text: [`Signed with Chandra's key ${key}`, 'Check one yourself: GET /api/receipts/<id>, save "receipt" and "deliverable", then', `  npx @eyeoverthink/ai-receipt verify receipt.json deliverable.txt --key ${key}`, '',
      'Newest:', lines(rows.map(r => `· ${r.id}  ${ago(r.created_at).padEnd(12)} ${r.agent_id || ''} ${kind === 'run' ? `${r.tool_calls} tool calls, ${r.decision}` : r.decision}`))].join('\n') };
  }
  return { title: n, text: 'Nothing to show for this building.' };
}

// ── the Works: Chandra improving itself, as construction sites (2026-12-04, "the dev-test-ship loop") ──────────────
// East of the districts. One site per self-modification experiment (a tunable tried for an hour, then kept or put
// back) and per code proposal (built and tested on a branch, then merged or rejected by a person). A site's look is its
// stage; Enter shows the experiment's numbers or the proposal's tests and diff. Sites change as their stage changes,
// so the Works are re-sent whole each minute (a few dozen sites, unlike the Town's thousands).
export const WORKS = Object.freeze({ plot: 16, gap: 6, perRow: 8, street: 12 });
export const WORKS_LOOK = Object.freeze({
  // code proposals
  building: { label: 'Building', h: 7, col: [0.95, 0.75, 0.2] },
  ready:    { label: 'Ready for you to inspect', h: 16, col: [0.95, 0.95, 0.92] },
  merged:   { label: 'Merged into Chandra', h: 20, col: [0.25, 0.45, 0.8] },
  failed:   { label: 'Failed its tests', h: 2, col: [0.25, 0.24, 0.24] },
  rejected: { label: 'Rejected', h: 3, col: [0.42, 0.4, 0.4] },
  // tunable experiments
  running:  { label: 'Experiment running', h: 9, col: [1, 0.55, 0.15] },
  kept:     { label: 'Experiment kept', h: 12, col: [0.35, 0.8, 0.4] },
  reverted: { label: 'Experiment put back', h: 4, col: [0.65, 0.3, 0.28] },
  inconclusive: { label: 'Experiment inconclusive', h: 5, col: [0.55, 0.55, 0.5] },
});
/** Where the Works start: east of the districts, level with their top. Pure. */
export function worksOrigin() {
  const { cols, district: D, street: S } = LAYOUT, rows = 2;
  const W = cols * D + (cols + 1) * S, H = rows * D + (rows + 1) * S;
  return { left: W / 2, top: -H / 2 };
}
export function worksPlot(i, o = worksOrigin()) {
  const { plot: P, gap: G, perRow: N, street: S } = WORKS;
  return { x: o.left + S + G + (i % N) * (P + G), z: o.top + S + G + Math.floor(i / N) * (P + G), w: P, d: P };
}
export function worksRoads(n, o = worksOrigin()) {
  const { plot: P, gap: G, perRow: N, street: S } = WORKS;
  const rows = Math.max(1, Math.ceil(n / N)), W = S + N * (P + G) + G + S, H = S + rows * (P + G) + G + S;
  return [{ line: [[o.left + S / 2, o.top], [o.left + S / 2, o.top + H]], w: S - 2, major: false, path: false, name: 'Works Avenue' },
    { line: [[o.left, o.top + S / 2], [o.left + W, o.top + S / 2]], w: S - 2, major: false, path: false, name: 'Works Street' },
    { line: [[o.left, o.top + H - S / 2], [o.left + W, o.top + H - S / 2]], w: S - 2, major: false, path: false, name: 'Works South Street' },
    { line: [[o.left + W - S / 2, o.top], [o.left + W - S / 2, o.top + H]], w: S - 2, major: false, path: false, name: 'Works East Avenue' }];
}

/** Every experiment and code proposal, oldest first, as sites. */
export function worksStructures() {
  const items = [];
  if (has('smk_experiments')) for (const r of safe(() => db.prepare('SELECT id, tunable, before_value, after_value, verdict, started_at FROM smk_experiments ORDER BY started_at').all(), []))
    items.push({ id: `works:exp:${r.id}`, at: r.started_at, stage: r.verdict || 'running', title: `${r.tunable} ${r.before_value} → ${r.after_value}` });
  if (has('smk_code_proposals')) for (const r of safe(() => db.prepare('SELECT id, title, target_file, status, created_at FROM smk_code_proposals ORDER BY created_at').all(), []))
    items.push({ id: `works:code:${r.id}`, at: r.created_at, stage: r.status, title: r.title || r.target_file });
  items.sort((p, q) => (p.at || 0) - (q.at || 0));
  return items.map((it, i) => {
    const look = WORKS_LOOK[it.stage] || WORKS_LOOK.inconclusive, p = worksPlot(i);
    return { id: it.id, type: 'works', x: p.x, z: p.z, w: p.w, d: p.d, h: look.h, col: look.col, label: `${look.label}: ${short(it.title, 60)}`, verb: 'inspect',
      stage: it.stage, open: { type: 'script', src: `works.js?id=${encodeURIComponent(it.id)}` } };
  });
}

/** What a site shows: the experiment's numbers, or the proposal's tests, decision and diff. */
export async function worksDetail(id) {
  const m = /^works:(exp|code):(.+)$/.exec(String(id || ''));
  if (!m) return { title: 'Unknown site', text: 'No such site.' };
  const smk = await import('../intelligence/self-modification.js');
  if (m[1] === 'exp') {
    const e = smk.getExperiment(m[2]);
    if (!e) return { title: 'Gone', text: 'This experiment is no longer recorded.' };
    const num = x => (x == null ? '–' : Number(x).toFixed(3));
    return { title: `Experiment: ${e.tunable}`, text: [`${e.tunable}: ${e.before_value} → ${e.after_value}`, `Verdict: ${e.verdict || 'running'}${e.reason ? ` — ${e.reason}` : ''}`, '',
      `Hypothesis: ${e.hypothesis || '(none)'}`, `Proposed by: ${e.source || ''}${e.rule ? ` (${e.rule})` : ''}`, '',
      `Objective before: ${num(e.baseline?.objective ?? e.baseline)}   after: ${num(e.post?.objective ?? e.post)}   change: ${num(e.delta)}`,
      `Started ${new Date(e.started_at).toISOString().slice(0, 16).replace('T', ' ')}${e.evaluated_at ? `, judged ${new Date(e.evaluated_at).toISOString().slice(0, 16).replace('T', ' ')}` : ''}`].join('\n') };
  }
  const c = smk.getCodeProposal(m[2], { diff: true });
  if (!c) return { title: 'Gone', text: 'This proposal is no longer recorded.' };
  return { title: `Code: ${c.title || c.target_file}`, text: [`${c.target_file} — ${c.status}${c.decided_by ? ` (decided by ${c.decided_by})` : ''}`, '',
    c.summary ? `Summary: ${c.summary}` : '', c.rationale ? `Why: ${short(c.rationale, 400)}` : '',
    // no test covers the file: the change was only syntax-checked, and the panel must say so (it read "tests 1 of 0 passed")
    `Checks: syntax ${c.check_passed ? 'passed' : 'not passed'}; ${Number(c.tests_selected) > 0 ? `tests ${c.tests_passed ?? '–'} of ${c.tests_selected} passed` : 'NO TEST covers this file — only its syntax was checked'}${c.diff_stat ? `; ${String(c.diff_stat).split('|')[1]?.trim() || c.diff_stat}` : ''}`,
    c.failure ? `Failure: ${short(c.failure, 400)}` : '',
    c.status === 'ready' ? `Waiting for you. Approve and merge, or reject, on the home screen's Self-Mod panel (proposal ${c.id}).` : '',
    c.merge_sha ? `Merged as ${c.merge_sha}.` : '', '', c.diff ? `Diff (branch ${c.branch}):\n${c.diff}` : '(no branch to show a diff for)'].filter(x => x !== '').join('\n') };
}
