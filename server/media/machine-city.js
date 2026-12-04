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
export function machineLayout(facts, { townCount = 0 } = {}) {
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
  // the Town's streets, for room to grow (its structures arrive live through machine.js)
  let reach = Math.max(W, H) / 2;
  if (townCount > 0) {
    // the same origin the structures use (townOrigin), so streets and plots always line up
    const rows = townRows(townCount), o = townOrigin();
    const tr = townRoads(rows, o); roads.push(...tr);
    for (const r of tr) for (const [x, z] of r.line) reach = Math.max(reach, Math.abs(x) + 20, Math.abs(z) + 20);
    signs.push({ name: 'The Town: every saved thing', kind: 'district', cat: 'stay', x: +(ox + 4).toFixed(1), z: +(o.top + 10).toFixed(1) });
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
  return out;
}

const js = v => JSON.stringify(v).replace(/</g, '\\u003c');
/** The live script beside the machine city: the sky, and (when given) the beacons. */
export const machineScript = (value, active = null, town = null, events = null) => `window.__chandraWeather && window.__chandraWeather(${js(value)});` + (active ? `\nwindow.__chandraMachine && window.__chandraMachine(${js({ active })});` : '') + (town ? `\nwindow.__chandraTown && window.__chandraTown(${js(Array.isArray(town) ? { items: town } : town)});` : '') + (events ? `\nwindow.__chandraEvents && window.__chandraEvents(${js({ events })});` : '');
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
