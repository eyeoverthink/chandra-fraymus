/**
 * Walkable worlds: a place (real or imagined) or a picture becomes a page you can walk and fly through.
 *
 * Absorbed from Vaughn's Nexus Engine (docs/NEXUS-ENGINE-CREATION-METHODS.md, methods 8 and 20): a model wrote world
 * parameters (water level, elevation, fog, palette, landmarks) from a search, and a three.js scene drew them. Here:
 *   spec   — the model pool writes the same kind of JSON; for a real place the opening of its Wikipedia article is
 *            given as FACTS with the place names the WHOLE article contains (`placeNames`), and a landmark whose name
 *            the whole article (or the request) does not contain is dropped: a world of a real place may not invent
 *            real landmarks. Fewer than MIN_LANDMARKS → asked again; a real place still short is topped up from its
 *            article's names (`topUpLandmarks`). A landmark is drawn as what its name says (`kindFor`). A picture's
 *            own summits are its landmarks (`pictureSummits`). `checkWorldSpec` clamps every number.
 *   ground — page-kit/terrain.js builds the terrain from the spec (seeded noise, ridges, a peak where a peak is
 *            named, a flat spot under anything built), or from a picture: its brightness is the height, its colours
 *            the ground (`worldFromPicture`, e.g. a background plate from looks.layers).
 *   page   — a fixed template, not written by a model: the component, the spec, a title card, the landmark list and
 *            the controls. Saved under Sites.
 *   check  — opened in headless Chromium under the site policy: it must draw and move on its own, and then a walk
 *            is driven through the page (W held for a second): the position must change and the eye must stay
 *            on the ground. A world that fails is removed and the job says what the browser saw.
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { withOrigin } from '../intelligence/card-ledger.js';
import { createRequire } from 'node:module';
import { db } from '../db.js';
import { DATA_DIR, PORT, mayRecoverAtBoot } from '../config.js';
import { publish } from '../fleet/bus.js';
import { chatOllama } from '../commerce/shared.js';
import { SITES_DIR, verifyPage, withBrowserPage, slugFor } from './page-builder.js';
import { groundFacts } from './make.js';
import { shelfFile } from './looks/convert.js';
import { fillHole, components } from './looks/layers.js';
import { depthToTerrain } from './picture-depth.js';
import { pickWorker, runOnWorker } from './workers.js';
import { placeGeographically, realElevation, heightsFromElevation, ontoLand, realElevationScale, landmarkScaleFor, colourRealGround } from './geo-terrain.js';
import { mapGround, matchMapName, closeBlocks, BUILDING_DEFAULT_M } from './map-ground.js';
import { findAddress, findPlace, parseStreetAddress } from './map-tools.js';
import { cityData } from './city-data.js';
import { plainJson, sealCitySnapshot, writeCitySnapshot } from './mender-export.js';
import { tuneForCity } from './traffic-tuner-service.js';
import { machineFacts, machineLayout, machineWeather, machineScript, machineActive, townStructures, itemScript, machineEvents, townDelta, buildingDetail, worksStructures, worksDetail } from './machine-city.js';
import { readArtifact } from '../hermes/free-tools.js';
// buildings stand at their true height while the land under them is drawn EXAGGERATION times taller: true height reads
// right to a walker in a town and does not turn a street into a canyon
const BUILDING_SCALE = 1 / 3;   // the renderer draws all relief at geo-terrain EXAGGERATION (3×); a building is shown at its true height

const sharp = createRequire(import.meta.url)('sharp');
const KIT = join(dirname(fileURLToPath(import.meta.url)), 'page-kit', 'terrain.js');
const clip = (s, n) => String(s ?? '').slice(0, n);
const now = () => Date.now();
export const LANDMARK_KINDS = ['tower', 'spire', 'castle', 'lighthouse', 'dome', 'arch', 'bridge', 'village', 'ruin', 'monument', 'grove', 'peak', 'plaza', 'depot'];
export const MIN_LANDMARKS = 3, MAX_LANDMARKS = 6;
// a name says what a thing is more reliably than a model's kind field ("Canyon Gate" was filed as a peak, glass towers
// as plain towers); first match wins, so the more specific words come first
const KIND_WORDS = [
  ['lighthouse', /\b(lighthouse|beacon)\b/i],
  ['spire', /\b(spires?|cathedral|church|kirk|abbey|chapel|minaret|needle|glass tower)\b/i],
  ['castle', /\b(castle|fort|fortress|keep|citadel|palace|stronghold)\b/i],
  ['dome', /\b(dome|observatory|temple|mosque|planetarium|biodome)\b/i],
  ['arch', /\b(arch|gate|gateway|portal)\b/i],
  ['bridge', /\b(bridge|viaduct|aqueduct)\b/i],
  ['monument', /\b(monument|statue|stone|stones|obelisk|memorial|monolith|cairn)\b/i],
  ['ruin', /\b(ruins?|remains|broch|dun)\b/i],
  ['village', /\b(village|town|hamlet|settlement|township|croft)\b/i],
  ['grove', /\b(forest|wood|woods|grove|garden|orchard|park)\b/i],
  ['peak', /\b(mount|mountains?|peaks?|hills?|ben|sgurr|summit|ridge|range|storr|crag|cliffs?|canyon|mesa|point|head|headland|dome rock)\b/i],
  ['plaza', /\b(harbou?r|square|market|quay|pier|plaza|forum)\b/i],
  ['depot', /\b(depot|station|warehouse|mine|outpost|hangar|factory|base|museum|hall|library|school|hotel|lodge|inn|house|theatre|theater)\b/i],
  ['tower', /\b(towers?|keep|mast)\b/i],
];
/** The kind a name says it is, or null when its words name no kind (a loch, a valley, a person). */
export function strictKind(name) {
  for (const [kind, re] of KIND_WORDS) if (re.test(String(name))) return kind;
  return null;
}
// words that only say "a high place", not what stands there: Neist Point is famous for its lighthouse
const WEAK_KIND_WORDS = /\b(point|head|headland|hills?)\b/i;
// …it gives way only to something that stands there; a "plaza" on Calton Hill or Neist Point is a worse picture than a peak
const STANDS_THERE = new Set(['lighthouse', 'castle', 'spire', 'monument', 'tower', 'dome', 'arch', 'ruin', 'village']);
/**
 * The kind a landmark should be drawn as: its name decides when it says what it is, else a valid given kind, else a
 * tower. A name whose only kind word is a weak one (point, head, hill) gives way to a valid kind the writer chose.
 */
export function kindFor(name, given, fromArticle = null) {
  const fromName = strictKind(name), valid = LANDMARK_KINDS.includes(given);
  if (fromName === 'peak' && STANDS_THERE.has(given) && WEAK_KIND_WORDS.test(String(name)) && !strictKind(String(name).replace(WEAK_KIND_WORDS, ''))) return given;
  // then what the article says it is ("the Cuillin hills": the writer had called the Cuillin a tower), then the writer
  return fromName || fromArticle || (valid ? given : 'tower');
}

// words that make a capitalised phrase a place on the land (Portree Harbour, Dunvegan Castle, the Cuillin mountains)
const PLACE_WORD = /^(castle|loch|lake|lochs|bay|harbou?r|bridge|tower|mount|mountains?|hills?|point|head|falls|pools|glen|isle|island|lighthouse|church|abbey|cathedral|palace|fort|river|peak|ridge|valley|square|market|museum|station|park|gate|pass|cliffs?|beach|forest|wood|range|summit|ben|sgurr|crag|stones?|monument|quay|pier|garden|gardens|village|old|broch|kirk)$/i;
const NOT_A_NAME = new Set(['the', 'a', 'an', 'in', 'on', 'it', 'this', 'that', 'there', 'he', 'she', 'they', 'his', 'her', 'its', 'during', 'after', 'before', 'between', 'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december', 'english', 'scottish', 'british', 'gaelic', 'norse', 'european', 'american']);
// a capitalised word that opens a sentence is not part of a name ("Beyond Loch Snizort" is Loch Snizort)
const LEAD_WORDS = new Set(['the', 'a', 'an', 'beyond', 'in', 'on', 'at', 'from', 'near', 'to', 'by', 'with', 'after', 'before', 'during', 'when', 'while', 'although', 'since', 'across', 'along', 'above', 'below', 'between', 'north-east', 'south-west', 'both', 'its', 'their', 'today', 'there']);
// a phrase with one of these is an organisation, a title or a person, not a place on the land
const NOT_A_PLACE = /\b(service|ranger|rangers|company|society|council|department|association|agency|act|party|board|trust|commission|captain|president|king|queen|lord|sir|general|governor|professor|doctor|records?|census|survey|museum of|university|college|church of|age|century|era|war|battle|music|festival|games|club|league|team)\b/i;
/**
 * Real place names in an article, by rule, no model: capitalised phrases that contain a place word ("Portree Harbour",
 * "Dunvegan Castle", "Isle of Raasay"), or that a place word follows ("the Cuillin mountains" → "Cuillin"). The place
 * the article is about is left out. Most-mentioned first.
 */
export function placeNames(text, { exclude = '' } = {}) {
  const t = String(text || ''), counts = new Map(), skip = new Set(String(exclude).toLowerCase().split(/\s+/).filter(Boolean));
  const add = (name, kindHint) => {
    let parts = name.replace(/\s+/g, ' ').trim().split(' ');
    while (parts.length > 1 && LEAD_WORDS.has(parts[0].toLowerCase())) parts.shift();
    const n = parts.join(' ');
    if (NOT_A_PLACE.test(n)) return;
    const ws = n.toLowerCase().split(' ').filter(w => !['of', 'the', 'na', 'an', 'de', 'la', 'du'].includes(w));
    if (!ws.length || ws.every(w => skip.has(w) || NOT_A_NAME.has(w))) return;
    if (skip.size > 1 && [...skip].every(w => ws.includes(w))) return;  // the subject itself ("Isle of Skye Music")
    if (ws.every(w => PLACE_WORD.test(w))) return;                       // "Island", "Loch": a word, not a name
    if (n.length < 4 || n.length > 40) return;
    const e = counts.get(n) || { name: n, count: 0, kindHint, kind: strictKind(`${n} ${kindHint || ''}`) }; e.count++; counts.set(n, e);
  };
  const re = /\b([A-Z][a-z'’]+(?:\s+(?:of|the|na|an|de|la|du)?\s*[A-Z][a-z'’]+){0,3})(?:\s+([a-z]+))?/g;
  for (let m; (m = re.exec(t));) {
    const phrase = m[1], next = m[2] || '', before = t.slice(Math.max(0, m.index - 2), m.index);
    const atSentenceStart = m.index === 0 || /[.!?]\s*$/.test(before) || /^\s*$/.test(before);
    const hasPlaceWord = phrase.split(/\s+/).some(w => PLACE_WORD.test(w));
    if (hasPlaceWord) add(phrase);
    else if (PLACE_WORD.test(next) && !atSentenceStart) add(phrase, next.toLowerCase());
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, 24);
}
export const MIN_LAND_IN_VIEW = 0.1, MAX_LAND_IN_VIEW = 0.85;
/** The place a world request is about, for the Wikipedia lookup: the world words go ("a walkable world of the Isle of Skye" → "Isle of Skye"). */
export function placeOf(request) {
  return String(request || '').replace(/\b(a|an|make|create|build|me|please|walkable|explorable|open|3-?d|three-dimensional|world|worlds|map|level|scene|landscape|version|place|of|the|in|style)\b/gi, ' ').replace(/\s+/g, ' ').trim();
}
const HEX = /^#[0-9a-f]{6}$/i;
const emit = p => { try { publish('studio', 'system.studio', JSON.stringify(p)); } catch (e) { console.error('[worlds] publish:', e.message); } };

db.exec(`CREATE TABLE IF NOT EXISTS worlds (id TEXT PRIMARY KEY, request TEXT, source_file TEXT, status TEXT NOT NULL, stage TEXT, slug TEXT, spec TEXT, facts TEXT, check_result TEXT, error TEXT, created_at INTEGER, completed_at INTEGER)`);
if (mayRecoverAtBoot()) db.prepare(`UPDATE worlds SET status = 'error', error = 'interrupted by restart', completed_at = ? WHERE status IN ('queued', 'running')`).run(now());

// ── the spec ─────────────────────────────────────────────────────────────────────────────────────────

export function worldMessages(request, facts = null, feedback = null, places = []) {
  const sys = [
    'You design a small walkable 3-D world for a browser. Reply with ONE JSON object and nothing else:',
    '{"name": short title, "summary": 1-2 sentences about the place, "seed": integer, "elevation": 0.3-2 (how tall the land is),',
    ' "water": 0-0.6 (share of the land under water), "rugged": 0-1 (0 rolling hills, 1 jagged ridges), "island": true|false,',
    ' "fog": 0-1, "sky": ["#top", "#horizon"], "palette": {"water","shore","ground","rock","snow"} as "#rrggbb" (snow null where it never snows),',
    ` "landmarks": ${MIN_LANDMARKS} to ${MAX_LANDMARKS} of {"name", "kind": one of ${LANDMARK_KINDS.join(' | ')}, "x": -1..1, "z": -1..1, "color": "#rrggbb"}, "start": {"x": -1..1, "z": -1..1}}`,
    `Give AT LEAST ${MIN_LANDMARKS} landmarks. Colours should match the real place or the mood asked for. Spread landmarks apart; start away from all of them.`,
    facts ? `FACTS about the place are given. Landmark names must be real places named in the FACTS; do not invent real places.${places.length ? ' The PLACES list holds the place names the FACTS contain: choose landmarks from it.' : ' If the FACTS name none, use descriptive names ("the old harbour").'}`
      : 'The place is imaginary: invent fitting landmark names, and use the kind that matches each (a glass tower is a spire, a gate is an arch).',
  ].join('\n');
  const list = places.length ? `PLACES named in the facts (most mentioned first): ${places.map(p => p.name).join('; ')}\n\n` : '';
  const user = `${facts ? `FACTS:\n${clip(facts, 6000)}\n\n` : ''}${list}World to make: ${request}${feedback ? `\n\nYour last answer was not usable: ${feedback}` : ''}`;
  return [{ role: 'system', content: sys }, { role: 'user', content: user }];
}

const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
const words = s => new Set(String(s || '').toLowerCase().match(/[a-z][a-z'-]{2,}/g) || []);
const GENERIC = new Set(['the', 'old', 'new', 'great', 'little', 'high', 'low', 'north', 'south', 'east', 'west', 'upper', 'lower']);
const isPlaceWord = w => PLACE_WORD.test(w) || PLACE_WORD.test(w.replace(/s$/, ''));
/**
 * Is a landmark name grounded in the facts (the whole article) or the request?
 *   - a description made of ordinary words ("the old harbour") passes: it names no real place;
 *   - the whole name appears ("Old Man of Storr", "Portree");
 *   - or its distinctive words (not place words like Peaks, Castle) appear AND the article names a place of those
 *     words drawn as the same kind: "Cuillin Peaks" ⇐ "the Cuillin hills" (both peaks), while "Portree Castle" is
 *     refused unless the article has a castle at Portree. Before this, any name whose capitalised words each appeared
 *     somewhere passed, and the real Cuillin was dropped because the opening paragraphs do not name it.
 */
export function nameGrounded(name, facts, request, places = []) {
  const capitals = (String(name).match(/\b[A-Z][a-z'’]+/g) || []).map(w => w.toLowerCase()).filter(w => !GENERIC.has(w));
  if (!capitals.length) return true;                                     // a description, not a proper name
  const hay = ` ${facts || ''} ${request || ''} `.toLowerCase().replace(/\s+/g, ' ');
  if (hay.includes(` ${String(name).toLowerCase().replace(/\s+/g, ' ').trim()}`)) return true;
  const src = words(hay), proper = capitals.filter(w => !isPlaceWord(w)), kind = strictKind(name);
  if (!proper.length || !kind || !proper.every(w => src.has(w))) return false;
  return places.some(p => strictKind(`${p.name} ${p.kindHint || ''}`) === kind && proper.every(w => p.name.toLowerCase().split(/\s+/).includes(w)));
}

/** Clamp and tidy a model's world JSON. Returns { ok, spec, fixes, reason }. */
export function checkWorldSpec(raw, { facts = null, request = '', places = [] } = {}) {
  let o = raw;
  if (typeof raw === 'string') { const a = raw.indexOf('{'), z = raw.lastIndexOf('}'); try { o = a >= 0 && z > a ? JSON.parse(raw.slice(a, z + 1)) : null; } catch (_) { o = null; } }
  if (!o || typeof o !== 'object') return { ok: false, reason: 'not a JSON object' };
  const fixes = [];
  const pal = o.palette && typeof o.palette === 'object' ? o.palette : {};
  const palette = {};
  for (const k of ['water', 'shore', 'ground', 'rock', 'snow']) {
    if (k === 'snow' && pal.snow === null) { palette.snow = null; continue; }
    if (HEX.test(String(pal[k] || ''))) palette[k] = String(pal[k]).toLowerCase(); else fixes.push(`palette.${k} missing or not a colour: default used`);
  }
  const sky = Array.isArray(o.sky) && o.sky.length === 2 && o.sky.every(c => HEX.test(String(c))) ? o.sky.map(c => String(c).toLowerCase()) : (fixes.push('sky not two colours: default used'), ['#7fb6ff', '#dfefff']);
  const landmarks = [];
  for (const L of (Array.isArray(o.landmarks) ? o.landmarks : []).slice(0, 8)) {
    const name = clip(String(L?.name || '').trim(), 40);
    if (!name) continue;
    if (facts && !nameGrounded(name, facts, request, places)) { fixes.push(`landmark "${name}" is not in the facts: dropped`); continue; }
    if (landmarks.some(x => x.name.toLowerCase() === name.toLowerCase())) continue;
    const kind = kindFor(name, L.kind, places.find(p => p.name.toLowerCase() === name.toLowerCase())?.kind || null);
    if (kind !== L.kind) fixes.push(`landmark "${name}" drawn as ${kind} (given "${L.kind}")`);
    landmarks.push({ name, kind, x: num(L.x, -1, 1, 0), z: num(L.z, -1, 1, 0), color: kind === 'peak' ? KIND_COLOUR.peak : HEX.test(String(L.color || '')) ? String(L.color).toLowerCase() : '#f4a261' });   // a cairn is stone, whatever colour the writer chose
    if (landmarks.length >= MAX_LANDMARKS) break;
  }
  // landmarks closer than a tenth of the map are pushed apart: two on one spot hide each other
  for (let i = 0; i < landmarks.length; i++) for (let j = 0; j < i; j++) {
    const a = landmarks[i], b = landmarks[j];
    if (Math.hypot(a.x - b.x, a.z - b.z) < 0.2) { a.x = Math.max(-1, Math.min(1, a.x + (a.x >= b.x ? 0.25 : -0.25))); fixes.push(`landmark "${a.name}" moved away from "${b.name}"`); }
  }
  const spec = {
    name: clip(String(o.name || 'A world').trim(), 60), summary: clip(String(o.summary || '').trim(), 280),
    seed: Number.isInteger(o.seed) ? Math.abs(o.seed) % 100000 : 7, elevation: num(o.elevation, 0.3, 2, 1), water: num(o.water, 0, 0.6, 0.28),
    rugged: num(o.rugged, 0, 1, 0.4), island: o.island === true, fog: num(o.fog, 0, 1, 0.35), sky, palette, landmarks,
    start: { x: num(o.start?.x, -1, 1, 0), z: num(o.start?.z, -1, 1, 0.6) },
  };
  if (!spec.summary) fixes.push('no summary');
  return { ok: true, spec, fixes };
}

const KIND_COLOUR = { tower: '#c9a227', spire: '#a8d8ff', castle: '#8d8478', lighthouse: '#f2f2f2', dome: '#e9e4d4', arch: '#b08968', bridge: '#9c8b7a', village: '#d9a066', ruin: '#9a8f80', monument: '#cfc8b8', grove: '#3f7f3a', peak: '#8f8a80', plaza: '#e9c46a', depot: '#7a7f86' };
/**
 * Spread positions for new landmarks: of 32 points on two rings, the one farthest from everything already placed
 * (and from the start), one at a time. Pure.
 */
export function freeSpots(taken, n) {
  const pts = [], out = [], all = [...taken];
  for (let k = 0; k < 16; k++) for (const r of [0.7, 0.4]) { const a = (k / 16) * Math.PI * 2 + (r === 0.4 ? 0.2 : 0); pts.push({ x: +(Math.cos(a) * r).toFixed(3), z: +(Math.sin(a) * r).toFixed(3) }); }
  for (let i = 0; i < n; i++) {
    let best = null, bestD = -1;
    for (const p of pts) { const d = all.length ? Math.min(...all.map(q => Math.hypot(p.x - q.x, p.z - q.z))) : 1; if (d > bestD) { bestD = d; best = p; } }
    out.push(best); all.push(best);
  }
  return out;
}
/** A real place with too few landmarks gets them from the place names in its own article — never invented ones. */
export function topUpLandmarks(spec, places, fixes = []) {
  const have = new Set(spec.landmarks.map(l => l.name.toLowerCase())), need = MIN_LANDMARKS - spec.landmarks.length;
  if (need <= 0) return spec;
  // only places the renderer can draw as what they are: a castle, a bridge, a peak — not a loch or a valley
  const add = places.filter(p => p.kind && !have.has(p.name.toLowerCase())).slice(0, need);
  const spots = freeSpots([...spec.landmarks, spec.start], add.length);
  add.forEach((p, i) => {
    const kind = kindFor(`${p.name} ${p.kindHint || ''}`, null);
    spec.landmarks.push({ name: p.name, kind, x: spots[i].x, z: spots[i].z, color: KIND_COLOUR[kind] || '#f4a261' });
    fixes.push(`landmark "${p.name}" added from the article (${p.count}× mentioned), drawn as ${kind}`);
  });
  return spec;
}

// ── a world from a picture ───────────────────────────────────────────────────────────────────────────

/**
 * The picture's own summits as landmarks: the highest point, then up to two more at least a quarter of the map
 * apart, inside the part of the map landmarks can stand on. Descriptive names: a picture names no places. Pure.
 */
export function pictureSummits(heights, size) {
  const lo = Math.round(size * 0.1), hi = Math.round(size * 0.9), found = [];
  const cells = [];
  for (let y = lo; y < hi; y += 2) for (let x = lo; x < hi; x += 2) cells.push({ x, y, h: heights[y * size + x] });
  cells.sort((a, b) => b.h - a.h);
  for (const c of cells) {
    if (found.length >= 3) break;
    if (found.some(f => Math.hypot(f.x - c.x, f.y - c.y) < size / 4)) continue;
    found.push(c);
  }
  const names = ['The high ground', 'The second summit', 'The far summit'];
  return found.filter(c => c.h > 60).map((c, i) => ({ name: names[i], kind: 'peak', x: +((c.x / size - 0.5) / 0.42).toFixed(3), z: +((c.y / size - 0.5) / 0.42).toFixed(3), color: KIND_COLOUR.peak }))
    .filter(l => Math.abs(l.x) <= 1 && Math.abs(l.z) <= 1);
}

/** Blue sky, or bright pale cloud and haze. Pure. */
export const skyLike = (r, g, b) => {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), lum = 0.299 * r + 0.587 * g + 0.114 * b, sat = mx ? (mx - mn) / mx : 0;
  return (b >= r + 8 && b >= g - 12 && lum > 80) || (lum > 175 && sat < 0.28);
};

/**
 * The sky of a picture: everything sky-coloured reachable from the top edge through small colour steps (clouds are
 * reached through the sky around them; a tree's crown is not). Too small a region means the picture has no sky (a
 * view from above). Returns a 0/1 mask or null. Pure: `rgb` is size² × 3.
 */
export function skyMask(rgb, w, h, { step = 60, minShare = 0.03 } = {}) {
  const at = i => [rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]];
  const sky = new Uint8Array(w * h), queue = [];
  for (let x = 0; x < w; x++) if (skyLike(...at(x))) { sky[x] = 1; queue.push(x); }
  if (queue.length < w * 0.08) return null;
  while (queue.length) {
    const i = queue.pop(), x = i % w, y = (i / w) | 0, c = at(i);
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) {
      if (j < 0 || sky[j]) continue;
      const d = at(j);
      if (skyLike(...d) && Math.abs(d[0] - c[0]) + Math.abs(d[1] - c[1]) + Math.abs(d[2] - c[2]) < step) { sky[j] = 1; queue.push(j); }
    }
  }
  // small islands of non-sky inside the sky (a cloud's bright core, a bird) become sky: left alone, each would stand as
  // a spike — the first version put a "summit" on one
  const { label, sizes } = components(sky.map(v => 1 - v), w, h), touches = new Set();
  for (let x = 0; x < w; x++) { touches.add(label[(h - 1) * w + x]); }
  for (let y = 0; y < h; y++) { touches.add(label[y * w]); touches.add(label[y * w + w - 1]); }
  // …and so does a whole cloud with a hard edge (a painted one), however big: enclosed by sky and sky-coloured itself
  const sum = sizes.map(() => [0, 0, 0]);
  for (let i = 0; i < sky.length; i++) if (!sky[i]) { const s = sum[label[i]]; s[0] += rgb[i * 3]; s[1] += rgb[i * 3 + 1]; s[2] += rgb[i * 3 + 2]; }
  const fill = sizes.map((n, k) => k > 0 && !touches.has(k) && (n < w * h * 0.015 || skyLike(...sum[k].map(v => v / n))));
  for (let i = 0; i < sky.length; i++) if (!sky[i] && fill[label[i]]) sky[i] = 1;
  // sky is above the land: a pale region running down to the bottom of the picture is snow, sand or mist on the ground
  let low = 0; for (let i = Math.floor(h * 0.85) * w; i < w * h; i++) low += sky[i];
  if (low > w * Math.ceil(h * 0.15) * 0.02) return null;
  let n = 0; for (const v of sky) n += v;
  return n >= w * h * minShare ? sky : null;
}

/**
 * A picture's brightness becomes the height and its colours the ground, at 256²; blurred so pixels are not cliffs.
 * The sky is not ground: it would make every bright cloud a mountain. Its heights and colours are filled in from the
 * land around it (push-pull), and its heights are kept no higher than the land's median — far away reads as low.
 */
export async function worldFromPicture(bytes, { size = 256, depth = null } = {}) {
  // with a depth map the picture is rebuilt as the scene it shows (picture-depth.js); brightness is only the fallback
  if (depth) {
    const rgb = await sharp(bytes).rotate().flatten({ background: '#808080' }).resize(depth.w, depth.h, { fit: 'fill' }).removeAlpha().raw().toBuffer();
    const sky = skyMask(rgb, depth.w, depth.h);
    const t = depthToTerrain(rgb, depth.values, depth.w, depth.h, { size, sky });
    if (t) {
      return { size, heights: t.heights.toString('base64'), colours: t.colours.toString('base64'), summits: pictureSummits(t.heights, size),
        skyShare: t.skyShare, fromDepth: { by: depth.by, elevation: t.elevation, start: t.start, coverage: t.coverage } };
    }
  }
  const base = sharp(bytes).rotate().flatten({ background: '#808080' }).resize(size, size, { fit: 'cover' });
  let colours = await base.clone().removeAlpha().raw().toBuffer();
  const grey = await base.clone().greyscale().blur(1.6).extractChannel(0).raw().toBuffer();
  const sky = skyMask(colours, size, size);
  // stretch the brightness range of the LAND to the full height range, so a dim picture is not flat
  let lo = 255, hi = 0; grey.forEach((v, i) => { if (sky?.[i]) return; if (v < lo) lo = v; if (v > hi) hi = v; });
  let h = Buffer.from(grey.map(v => Math.max(0, Math.min(255, Math.round(((v - lo) / Math.max(1, hi - lo)) * 255)))));
  let skyShare = 0;
  if (sky) {
    const land = []; sky.forEach((s, i) => { if (s) skyShare++; else land.push(h[i]); });
    land.sort((a, b) => a - b);
    const median = land[land.length >> 1] ?? 128;
    const filled = fillHole({ w: size, h: size, d: Uint8Array.from({ length: size * size * 3 }, (_, k) => h[(k / 3) | 0]) }, sky);
    h = Buffer.from(h.map((v, i) => (sky[i] ? Math.min(median, Math.round(filled.d[i * 3])) : v)));
    colours = Buffer.from(fillHole({ w: size, h: size, d: colours }, sky).d);
    skyShare = +(skyShare / (size * size)).toFixed(3);
  }
  return { size, heights: h.toString('base64'), colours: colours.toString('base64'), summits: pictureSummits(h, size), skyShare };
}

// ── the page ─────────────────────────────────────────────────────────────────────────────────────────

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export function worldPage(spec, { credit = '' } = {}) {
  const kit = readFileSync(KIT, 'utf8');
  if (/<\/script/i.test(kit)) throw new Error('terrain.js must not contain a closing script tag');
  const data = JSON.stringify(spec).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(spec.name)}</title>
<style>
html,body{margin:0;height:100%;background:#0b0f18;color:#eef2f8;font:15px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;overflow:hidden}
#world{position:fixed;inset:0;width:100vw;height:100vh;display:block;touch-action:none;cursor:grab}
.card{position:fixed;left:14px;top:14px;max-width:min(380px,calc(100vw - 200px));background:rgba(10,14,24,.62);backdrop-filter:blur(6px);border:1px solid rgba(255,255,255,.12);border-radius:12px;padding:12px 14px}
.card h1{margin:0 0 4px;font-size:18px} .card p{margin:0 0 8px;font-size:13px;opacity:.85} .card ul{margin:0;padding-left:18px;font-size:12.5px;opacity:.9}
.help{position:fixed;left:14px;bottom:14px;font-size:12px;background:rgba(10,14,24,.55);border-radius:8px;padding:6px 10px;opacity:.9}
.mode{position:fixed;right:14px;bottom:14px;font-size:12px;background:rgba(10,14,24,.55);border-radius:8px;padding:6px 10px}
.pad{position:fixed;right:14px;bottom:52px;display:none;grid-template-columns:repeat(3,48px);gap:6px}
.pad button{height:48px;border-radius:10px;border:1px solid rgba(255,255,255,.25);background:rgba(10,14,24,.6);color:#fff;font-size:18px}
@media (pointer:coarse){.pad{display:grid}.help{display:none}}
.credit{position:fixed;right:14px;top:auto;bottom:4px;font-size:10px;opacity:.6}
</style></head><body>
<canvas id="world" aria-label="${esc(spec.name)}: a walkable world"></canvas>
<div class="card"><h1>${esc(spec.name)}</h1>${spec.summary ? `<p>${esc(spec.summary)}</p>` : ''}${spec.geo ? `<p style="font-size:12px">${spec.geo.terrain ? `Real ground, ${esc(spec.geo.kmAcross)} km across, north up` : 'Invented ground'}; landmarks at their real positions.</p>` : ''}${spec.landmarks.length ? `<ul>${spec.landmarks.map(l => `<li>${esc(l.name)} <span style="opacity:.6">(${esc(l.kind)})</span></li>`).join('')}</ul>` : ''}</div>
<div class="help">W/S or ↑/↓ walk · A/D or ←/→ turn · drag to look · F fly · Space/Shift up/down</div>
<div class="mode" id="mode">walking</div>
<div class="pad" id="pad"><span></span><button data-k="up" aria-label="forward">▲</button><span></span><button data-k="left" aria-label="turn left">◀</button><button data-k="fly" aria-label="walk or fly">✈</button><button data-k="right" aria-label="turn right">▶</button><span></span><button data-k="down" aria-label="back">▼</button><span></span></div>
${credit ? `<div class="credit">${esc(credit)}</div>` : ''}
<script>
${kit}
</script>
<script>
(function(){
  var spec = ${data};
  var modeEl = document.getElementById('mode');
  var w = ChandraTerrain.mount(document.getElementById('world'), spec, { onMode: function(m){ modeEl.textContent = m === 'fly' ? 'flying' : 'walking'; } });
  document.querySelectorAll('#pad button').forEach(function(b){
    var k = b.getAttribute('data-k');
    b.addEventListener('pointerdown', function(e){ e.preventDefault(); if (k === 'fly') w.setMode(w.state().mode === 'walk' ? 'fly' : 'walk'); else w.press(k, true); });
    ['pointerup','pointerleave','pointercancel'].forEach(function(ev){ b.addEventListener(ev, function(){ if (k !== 'fly') w.press(k, false); }); });
  });
})();
</script></body></html>`;
}

// ── the check ────────────────────────────────────────────────────────────────────────────────────────

/** Drive a walk through the page: the position must change and the eye must stay on the ground. */
export async function walkCheck(url, { landmarks = 0 } = {}) {
  return withBrowserPage(async page => {
    const errors = [];
    page.on('pageerror', e => errors.push(clip(e.message, 200)));
    await page.setViewport({ width: 1280, height: 720 });
    await page.goto(url, { waitUntil: 'load', timeout: 20_000 });
    await new Promise(r => setTimeout(r, 800));
    const before = await page.evaluate(() => window.__chandraWorld && window.__chandraWorld.state());
    if (!before) return { ok: false, problems: ['the page has no world handle (the component did not mount)'], errors };
    // the first view must show the world, not open sea or sky (the first world started at the shore facing out)
    // …and not a wall of ground with no sky (all three first worlds, at 100 %: the land was far too tall for the eye)
    const firstViewProblem = before.landShare < MIN_LAND_IN_VIEW ? `the first view shows almost no land (${Math.round(before.landShare * 100)} % of the frame, at least ${MIN_LAND_IN_VIEW * 100} %)`
      : before.landShare > MAX_LAND_IN_VIEW ? `the first view is a wall of ground (${Math.round(before.landShare * 100)} % of the frame is land, at most ${MAX_LAND_IN_VIEW * 100} %)` : null;
    await page.keyboard.down('KeyW'); await new Promise(r => setTimeout(r, 1200)); await page.keyboard.up('KeyW');
    await new Promise(r => setTimeout(r, 300));
    const after = await page.evaluate(() => window.__chandraWorld.state());
    const walked = Math.hypot(after.x - before.x, after.z - before.z);
    const onGround = Math.abs(after.y - after.ground - 5.5) < 2;
    const problems = firstViewProblem ? [firstViewProblem] : [];
    // a world with landmarks must show one at the start (7 of 8 worlds before this showed none)
    if (landmarks > 0 && !(before.landmarksVisible || []).length) problems.push(`none of the ${landmarks} landmark(s) is in sight at the start`);
    if (walked < 3) problems.push(`holding W for 1.2 s moved only ${walked.toFixed(2)} map units`);
    if (!onGround) problems.push(`after walking the eye is ${(after.y - after.ground).toFixed(1)} above the ground, not 5.5`);
    await page.keyboard.press('KeyF'); await new Promise(r => setTimeout(r, 300));
    const fly = await page.evaluate(() => window.__chandraWorld.state());
    if (fly.mode !== 'fly' || fly.y - fly.ground < 20) problems.push('F did not take off');
    for (const e of errors) problems.push(`JavaScript error: ${e}`);
    return { ok: !problems.length, problems, landInFirstView: before.landShare, walked: +walked.toFixed(1), eyeAboveGround: +(after.y - after.ground).toFixed(2), flewTo: +(fly.y - fly.ground).toFixed(1), landmarksAtStart: before.landmarksVisible, landmarksSeen: after.landmarksVisible, errors };
  });
}

// ── a street address as a city you walk through (page-kit/city.js) ───────────────────────────────────

const CITY_KIT = join(dirname(fileURLToPath(import.meta.url)), 'page-kit', 'city.js');
export function cityPage(spec, { credit = '', live = 'weather.js', liveEveryMs = 600000, signals = true, beacons = false, town = false, card = null, geometryHash = null } = {}) {
  const kit = readFileSync(CITY_KIT, 'utf8');
  if (/<\/script/i.test(kit)) throw new Error('city.js must not contain a closing script tag');
  const data = JSON.stringify(spec.city).replace(/</g, '\\u003c');
  const s = spec.city.stats;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(spec.name)}</title>
<style>
html,body{margin:0;height:100%;background:#a9c3dc;color:#eef2f8;font:15px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;overflow:hidden}
#city{position:fixed;inset:0;width:100vw;height:100vh;display:block;touch-action:none;cursor:grab}
.card{position:fixed;left:14px;top:14px;max-width:min(380px,calc(100vw - 280px));background:rgba(10,14,24,.62);backdrop-filter:blur(6px);border:1px solid rgba(255,255,255,.12);border-radius:12px;padding:12px 14px}
.card h1{margin:0 0 4px;font-size:18px} .card p{margin:0 0 6px;font-size:13px;opacity:.85}
#minimap{position:fixed;right:14px;top:14px;width:220px;height:220px;border-radius:10px;border:1px solid rgba(255,255,255,.25)}
/* the bottom-left boxes share one column that stacks itself: each takes the height its own text needs, so a long
   traffic or weather line pushes the others up instead of covering them */
#dock{position:fixed;left:14px;bottom:14px;display:flex;flex-direction:column;gap:6px;align-items:flex-start;max-width:min(440px,calc(50vw - 110px));z-index:5}
#dock > div{position:static;font-size:12px;background:rgba(10,14,24,.6);border-radius:8px;padding:5px 10px;max-width:100%}
#dock > div:empty{display:none}
.help{opacity:.9} #wx{font-size:12.5px} #wx b{color:#ffb4a2}
#mode{position:fixed;right:14px;bottom:14px;font-size:12px;background:rgba(10,14,24,.55);border-radius:8px;padding:6px 10px}
#near{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);font-size:15px;font-weight:600;background:rgba(10,14,24,.6);border-radius:999px;padding:6px 14px;max-width:calc(50vw - 40px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#near:empty{display:none}
@media (max-width:760px){#dock{max-width:calc(100vw - 28px);bottom:56px} #near{left:14px;transform:none;bottom:14px;max-width:calc(100vw - 130px)} #minimap{width:110px;height:110px} .card{box-sizing:border-box;max-width:calc(100vw - 152px);padding:9px 11px} .card h1{font-size:16px} .card p{font-size:12px}}
.credit{position:fixed;right:14px;bottom:44px;font-size:10.5px;opacity:.75;max-width:520px;text-align:right;color:#1d2533}
</style></head><body>
<canvas id="city"></canvas><canvas id="minimap" width="220" height="220"></canvas>
<div class="card"><h1>${esc(spec.name)}</h1><p>${esc(spec.summary)}</p><p>${card ? esc(card) : `${s.buildings} buildings (${s.mappedHeights} at their mapped height), ${s.signs} named shops and places, ${spec.city.radiusM} m around it. ${spec.city.ground ? `Real ground: ${spec.city.ground.relief} m from the lowest to the highest point.` : esc(spec.city.groundNote || 'Ground is flat.')}`}</p></div>
<div id="dock"><div id="sig"></div><div id="wx"></div><div class="help">W/S walk · A/D step · drag to look · Shift run · F fly · E/Q up/down</div></div>
<div id="near"></div><div id="mode">walking</div><div class="credit">${esc(credit)}</div>
<script>${kit}</script>
<script>ChandraCity.mount(document.getElementById('city'), ${data}, ${JSON.stringify(geometryHash)});
// live weather: weather.js beside this page, re-read every 10 minutes (the page may load scripts from its own address)
window.__chandraWeather = function (w) { ChandraCity.setWeather(w); };${beacons ? '\nwindow.__chandraMachine = function (m) { ChandraCity.setBeacons(m); };' : ''}${town ? '\nwindow.__chandraTown = function (t) { ChandraCity.setStructures(t); };\nwindow.__chandraEvents = function (e) { ChandraCity.setCouriers(e); };\nwindow.__chandraWorks = function (w) { ChandraCity.setWorks(w); };' : ''}
(function load() { var s = document.createElement('script'); s.src = '${live}?t=' + Date.now() + (window.__chandraTownLast ? '&after=' + encodeURIComponent(window.__chandraTownLast) : ''); s.onload = s.onerror = function () { s.remove(); }; document.head.appendChild(s); setTimeout(load, ${Number(liveEveryMs) || 600000}); })();
${signals ? `// traffic lights: the plan Chandra tuned for this place in the simulator (signals.js), when one was kept
window.__chandraSignals = function (p) { ChandraCity.setSignals(p); };
(function loadSig() { var s = document.createElement('script'); s.src = 'signals.js?t=' + Date.now(); s.onload = s.onerror = function () { s.remove(); }; document.head.appendChild(s); setTimeout(loadSig, 600000); })();` : ''}</script>
</body></html>`;
}

/** Keep walking until a collision is observed, or the bounded probe expires. */
export async function probeCityWall({ aim, read, press, wait, maxAttempts = 10 }) {
  const targetDistance = await aim();
  const before = await read();
  let hit = before;
  for (let i = 0; targetDistance != null && i < maxAttempts && hit.blocked <= before.blocked; i++) {
    await press();
    await wait(6300);
    hit = await read();
  }
  const walls = hit.blocked > before.blocked;
  const distanceMoved = Math.hypot(hit.x - before.x, hit.z - before.z);
  const problem = walls ? null : targetDistance == null
    ? 'no suitable building wall was found for the collision check'
    : `could not verify a wall collision after running ${distanceMoved.toFixed(1)} m toward a wall initially ${targetDistance.toFixed(1)} m away`;
  return { hit, walls, targetDistance, distanceMoved, problem };
}

/** Open a city page, check it draws, walk into the street, and check you cannot walk through a building. */
export async function cityWalkCheck(url, { minBuildings = 20 } = {}) {
  return withBrowserPage(async page => {
    const errors = [];
    page.on('pageerror', e => errors.push(clip(e.message, 200)));
    await page.setViewport({ width: 1280, height: 720 });
    await page.goto(url, { waitUntil: 'load', timeout: 30_000 });
    await new Promise(r => setTimeout(r, 1500));
    const before = await page.evaluate(() => window.__chandraCity && window.__chandraCity.state());
    if (!before) return { ok: false, problems: ['the page has no city handle (the component did not mount)'], errors };
    const problems = [];
    if (before.glError) problems.push(`WebGL: ${before.glError}`);
    if (before.frames < 2) problems.push(`only ${before.frames} frame(s) drawn`);
    if (before.buildings < minBuildings) problems.push(`only ${before.buildings} buildings`);
    // walk: turn away from the address building first (it is right in front), so the walk is along the street
    await page.evaluate(() => window.__chandraCity.press('ArrowLeft', 900));
    await new Promise(r => setTimeout(r, 1100));
    const turned = await page.evaluate(() => window.__chandraCity.state());
    await page.evaluate(() => window.__chandraCity.press('KeyW', 1500));
    await new Promise(r => setTimeout(r, 1800));
    const after = await page.evaluate(() => window.__chandraCity.state());
    const walked = Math.hypot(after.x - turned.x, after.z - turned.z);
    if (walked < 2 && !after.blocked) problems.push(`holding W for 1.5 s moved only ${walked.toFixed(2)} m and nothing blocked it`);
    // on real ground the eye follows it: 1.7 m above the ground under the walker
    if (typeof after.ground === 'number' && Math.abs(after.y - after.ground - 1.7) > 0.05) problems.push(`after walking the eye is ${(after.y - after.ground).toFixed(2)} m above the ground, not 1.7`);
    // F with the real keyboard, as a person presses it: take off at least 10 m, then F again lands
    await page.keyboard.press('KeyF'); await new Promise(r => setTimeout(r, 400));
    const up = await page.evaluate(() => window.__chandraCity.state());
    if (up.mode !== 'fly' || !(up.y - up.ground >= 10)) problems.push(`F did not take off (mode ${up.mode}, ${(up.y - up.ground).toFixed(1)} m above the ground)`);
    await page.keyboard.press('KeyF'); await new Promise(r => setTimeout(r, 400));
    const down = await page.evaluate(() => window.__chandraCity.state());
    if (down.mode !== 'walk' || Math.abs(down.y - down.ground - 1.7) > 0.05) problems.push('pressing F again did not land');
    // a building stops you: walk at the address building from the start until something blocks
    const probe = await probeCityWall({
      aim: () => page.evaluate(() => window.__chandraCity.faceNearestBuilding()),
      read: () => page.evaluate(() => window.__chandraCity.state()),
      press: () => page.evaluate(() => { window.__chandraCity.press('KeyW', 6000); window.__chandraCity.press('ShiftLeft', 6000); }),
      wait: ms => new Promise(r => setTimeout(r, ms)),
    });
    const { hit, walls } = probe;
    if (probe.problem) problems.push(probe.problem);
    // traffic: cars and people exist where there are streets, and they move
    if (hit.cars && !(hit.carTravel > before.carTravel)) problems.push(`${hit.cars} cars never moved`);
    if (hit.people && !(hit.walkTravel > before.walkTravel)) problems.push(`${hit.people} people never moved`);
    // living streets: where there are lights and cars, some car stops at a red light. A light cycle is 42 s and the
    // check's browser draws slowly, so keep watching (up to 20 s more) until a stop is seen
    let lit = hit;
    for (let k = 0; k < 20 && lit.lights && lit.cars && !(lit.redStopSeconds > 0); k++) { await new Promise(r => setTimeout(r, 1000)); lit = await page.evaluate(() => window.__chandraCity.state()); }
    hit.redStopSeconds = lit.redStopSeconds; hit.waitSeconds = lit.waitSeconds;
    if (lit.lights && lit.cars && !(lit.redStopSeconds > 0)) problems.push(`${lit.lights} traffic lights, but no car stopped at a red one`);
    for (const e of errors) problems.push(`JavaScript error: ${e}`);
    return { ok: !problems.length, problems, triangles: before.triangles, frames: after.frames, walked: +walked.toFixed(1), wallsStopYou: walls, nearestSign: hit.nearest, flewTo: +(up.y - up.ground).toFixed(1), mountMs: before.mountMs, lights: hit.lights, redStopSeconds: hit.redStopSeconds, waitSeconds: hit.waitSeconds, relief: before.relief, eyeAboveGround: typeof after.ground === 'number' ? +(after.y - after.ground).toFixed(2) : null, cars: hit.cars, people: hit.people, carsDrove: +(hit.carTravel - before.carTravel).toFixed(0), peopleWalked: +(hit.walkTravel - before.walkTravel).toFixed(0), errors };
  });
}

/** Build, check and keep a street-level city page (shared by addresses and built-up places). Throws when the check fails. */
// "Chandra as a city", "a city of yourself", "the machine city": the machine city, not a place on the map
export const MACHINE_CITY = /\b(machine city|city of (chandra|yourself|itself|the machine)|(chandra|yourself|itself) as a city|your own city|city that is (chandra|you))\b/i;
export const MACHINE_SLUG = 'chandra-machine-city';

/** Build the machine city page, check it like any city, and keep it at /sites/chandra-machine-city/ (rebuilt each time). */
async function machineCityJob(id, t0) {
  setW(id, { stage: 'reading Chandra\'s own tables' });
  const facts = machineFacts();
  // the Town's streets are laid for half again as many saved things as there are now; new ones arrive live
  const townNow = (await townStructures({ fresh: true })).length;
  const city = machineLayout(facts, { townCount: Math.ceil(townNow * 1.5) + 32, worksCount: Math.ceil(worksStructures().length * 1.5) + 16 });
  const counts = facts.districts.map(d => `${d.name} ${d.items.length}`).join(', ');
  const spec = { name: 'Chandra — the machine city', summary: `Chandra drawn as a city from its own tables: each district is a subsystem (${counts}), each building one real thing in it, as tall as its measured activity; signs give the number. The sky is the system's health, re-read every minute.`, landmarks: [], city };
  setW(id, { stage: 'building the page', spec: { name: spec.name, summary: spec.summary, landmarks: [], city: { stats: city.stats, start: city.start } } });
  const dir = join(SITES_DIR, MACHINE_SLUG);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), cityPage(spec, { credit: 'Built from Chandra\'s own database: every building is a row that exists.', live: 'machine.js', liveEveryMs: 60000, signals: false, beacons: true, town: true,
    card: `${city.buildings.length} buildings, one per real thing, as tall as its measured activity. A beacon on a roof means it is working right now (amber: an agent running, red: waiting for your approval, blue: a model answering, pink: rendering, green: thinking, white: a receipt signed). The sky is the system's health. South of the districts is the Town: every film, song, picture, site, report and dream Chandra has saved is a building there — walk up to one and press Enter. East of the districts are the Works: every experiment and code change Chandra tried on itself, as a site that shows its stage (white and red-beaconed: ready for you to inspect).` }), 'utf8');
  writeFileSync(join(dir, 'machine.json'), JSON.stringify({ machine: true, builtAt: new Date().toISOString() }), 'utf8');
  const url = `http://127.0.0.1:${PORT}/sites/${MACHINE_SLUG}/`;
  setW(id, { stage: 'opening it in a browser' });
  const seen = await verifyPage(url, { motionExpected: false });
  setW(id, { stage: 'walking the street' });
  const walk = seen.ok ? await cityWalkCheck(url, { minBuildings: Math.min(20, city.buildings.length) }) : null;
  const check = { inBrowser: seen.ok, problems: [...seen.problems, ...(walk?.problems || [])], colours: seen.colours, walk, view: 'machine-city' };
  if (!seen.ok || !walk?.ok) throw Object.assign(new Error(`the machine city failed its check: ${check.problems.slice(0, 3).join('; ')}`), { check });
  if (seen.screenshot) writeFileSync(join(dir, 'preview.png'), seen.screenshot);
  writeFileSync(join(dir, 'page.json'), JSON.stringify({ slug: MACHINE_SLUG, title: spec.name, kind: 'world', view: 'machine-city', checked: check, madeAt: new Date().toISOString() }, null, 2), 'utf8');
  setW(id, { status: 'completed', stage: 'done', slug: MACHINE_SLUG, check_result: { ...check, fixes: [`machine city: ${counts}`], attempts: 0, seconds: +((now() - t0) / 1000).toFixed(1) }, completed_at: now() });
  emit({ action: 'world_ready', id, slug: MACHINE_SLUG, name: spec.name });
}

/** Live sky for the machine city: machine.js beside the page. */
export function installMachineCityRoutes(app) {
  const js = res => { res.setHeader('Content-Type', 'application/javascript; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff'); };
  app.get('/sites/:slug/machine.js', async (req, res, next) => {
    try {
      js(res);
      if (req.params.slug !== MACHINE_SLUG) return res.send(machineScript({ available: false, reason: 'not the machine city' }));
      res.send(machineScript(machineWeather(machineFacts().health), machineActive(), townDelta(await townStructures(), req.query.after), await machineEvents(), worksStructures()));
    } catch (e) { next(e); }
  });
  // a Works site: an experiment's numbers, or a code proposal's tests and diff
  app.get('/sites/:slug/works.js', async (req, res, next) => {
    try {
      js(res);
      if (req.params.slug !== MACHINE_SLUG) return res.send(itemScript({ text: 'Nothing to show here.' }));
      res.send(itemScript(await worksDetail(String(req.query.id || '').slice(0, 200))));
    } catch (e) { next(e); }
  });
  // what a district building stands for, when you press Enter there (an agent's runs, a loop's latest results, …)
  app.get('/sites/:slug/place.js', async (req, res, next) => {
    try {
      js(res);
      if (req.params.slug !== MACHINE_SLUG) return res.send(itemScript({ text: 'Nothing to show here.' }));
      res.send(itemScript(await buildingDetail(String(req.query.name || '').slice(0, 200))));
    } catch (e) { next(e); }
  });
  // the text behind an office, library or workshop in the Town (pages cannot fetch; they load a script)
  app.get('/sites/:slug/item.js', (req, res, next) => {
    try {
      js(res);
      const kind = String(req.query.kind || ''), id = String(req.query.id || '');
      if (req.params.slug !== MACHINE_SLUG || !['wiki', 'report', 'draft', 'client'].includes(kind)) return res.send(itemScript({ text: 'Nothing to show here.' }));
      let r = null; try { r = readArtifact(kind, id); } catch (e) { r = null; }
      res.send(itemScript(r ? { title: r.title, text: String(r.text || '').slice(0, 60000) } : { text: 'This one is gone from the shelf.' }));
    } catch (e) { next(e); }
  });
}

async function cityPageJob(id, t0, request, spec, fixes, facts, city, label) {
  let dir = null;
    const st = city.stats;
    spec.city = plainJson(city); // rebuilt from plain JSON parts only before it goes into the page and onto disk
    spec.summary = `Street level around ${label}: every building from NOMAD's offline map extruded from its real outline (${st.mappedHeights} at their mapped height, ${st.estimatedHeights} estimated from their footprint), the streets by type, parks and water, and ${st.signs} named shops and places on signs.`;
    fixes.push(`city view: ${st.buildings} buildings (${st.mappedHeights} mapped heights, ${st.estimatedHeights} estimated), ${st.roads} street pieces, ${st.signs} signs, ${st.green} parks, ${st.water} water areas from ${st.tiles} z15 tiles of ${city.archive}`);
    setW(id, { stage: 'building the page', spec: { name: spec.name, summary: spec.summary, landmarks: spec.landmarks, city: { stats: st, start: city.start } } });
    const slug = slugFor(spec.name, id.slice(6));
    dir = join(SITES_DIR, slug);
    mkdirSync(dir, { recursive: true });
    const geometryHash = writeCitySnapshot(dir, city);
    const html = cityPage(spec, { credit: 'Buildings, streets and places: Protomaps © OpenStreetMap contributors (NOMAD offline map)', geometryHash });
    writeFileSync(join(dir, 'index.html'), html, 'utf8');
    sealCitySnapshot(dir, html);
    const url = `http://127.0.0.1:${PORT}/sites/${slug}/`;
    setW(id, { stage: 'opening it in a browser' });
    const seen = await verifyPage(url, { motionExpected: false });
    setW(id, { stage: 'walking the street' });
    const walk = seen.ok ? await cityWalkCheck(url) : null;
    const check = { inBrowser: seen.ok, problems: [...seen.problems, ...(walk?.problems || [])], colours: seen.colours, walk, view: 'city' };
    if (!seen.ok || !walk?.ok) {
      try { rmSync(dir, { recursive: true, force: true }); } catch (e) { console.error('[worlds] cleanup:', e.message); }
      throw Object.assign(new Error(`the city failed its check: ${check.problems.slice(0, 3).join('; ')}`), { check });
    }
    if (seen.screenshot) writeFileSync(join(dir, 'preview.png'), seen.screenshot);
    // the point the page's live weather is read for (/sites/<slug>/weather.js, weather-sense.js)
    if (city.centre) writeFileSync(join(dir, 'place.json'), JSON.stringify({ name: spec.name, lat: city.centre.lat, lon: city.centre.lon }), 'utf8');
    // its traffic lights: Chandra tunes them in the simulator (minutes, in a worker); the page picks the plan up when it is kept
    if (city.centre && process.env.CITY_AUTO_TUNE !== '0' && !process.env.NODE_TEST_CONTEXT) {
      const tt = tuneForCity({ lat: city.centre.lat, lon: city.centre.lon, name: spec.name });
      fixes.push(tt.started ? `traffic lights: tuning ${tt.id} started` : `traffic lights: no tuning started (${tt.why})`);
    }
    writeFileSync(join(dir, 'page.json'), JSON.stringify({ slug, title: spec.name, request, kind: 'world', view: 'city', fixes, attempts: 0, facts: { source: facts.source, why: facts.why }, checked: check, madeAt: new Date().toISOString() }, null, 2), 'utf8');
    setW(id, { status: 'completed', stage: 'done', slug, check_result: { ...check, fixes, attempts: 0, seconds: +((now() - t0) / 1000).toFixed(1) }, completed_at: now() });
    emit({ action: 'world_ready', id, slug, name: spec.name });
}

// ── jobs ─────────────────────────────────────────────────────────────────────────────────────────────

const jobsTail = { p: Promise.resolve() };
const setW = (id, f) => { const k = Object.keys(f); db.prepare(`UPDATE worlds SET ${k.map(x => `${x} = ?`).join(', ')} WHERE id = ?`).run(...k.map(x => (typeof f[x] === 'object' && f[x] !== null ? JSON.stringify(f[x]) : f[x])), id); };
const rowOut = r => r && ({ id: r.id, request: r.request, sourceFile: r.source_file, status: r.status, stage: r.stage, slug: r.slug, url: r.slug ? `/sites/${r.slug}/` : null,
  spec: r.spec ? JSON.parse(r.spec) : null, facts: r.facts ? JSON.parse(r.facts) : null, check: r.check_result ? JSON.parse(r.check_result) : null, error: r.error, createdAt: r.created_at, completedAt: r.completed_at });
export const getWorld = id => rowOut(db.prepare(`SELECT * FROM worlds WHERE id = ?`).get(String(id)));
export const listWorlds = (limit = 20) => db.prepare(`SELECT * FROM worlds ORDER BY created_at DESC LIMIT ?`).all(Math.min(100, Math.max(1, parseInt(limit, 10) || 20))).map(rowOut);

/**
 * The spec, ≤ 3 attempts. An answer with fewer than MIN_LANDMARKS that survive the checks is sent back with the reason
 * (it is kept as the best so far); a real place still short after that is topped up from its article's place names.
 * `article` is the whole article (names are checked against it, not only the opening), `places` its place names.
 */
async function writeSpec(id, request, facts, { article = null, places = [] } = {}) {
  let feedback = null, last = null, best = null;
  const groundText = article || facts?.text || null;
  for (let n = 1; n <= 3; n++) {
    setW(id, { stage: `writing the world${n > 1 ? `, attempt ${n}` : ''}` });
    const raw = await chatOllama(worldMessages(request, facts?.text || null, feedback, places), { format: 'json', temperature: 0.5, maxTokens: 1400, priority: 'goal', label: 'worlds:spec', timeoutMs: 180_000 });
    const r = checkWorldSpec(raw, { facts: groundText, request, places });
    if (!r.ok) { feedback = r.reason; last = r.reason; continue; }
    r.attempts = n;
    if (!best || r.spec.landmarks.length > best.spec.landmarks.length) best = r;
    if (r.spec.landmarks.length >= MIN_LANDMARKS) break;
    const dropped = r.fixes.filter(f => /dropped/.test(f)).slice(0, 4).join('; ');
    feedback = `only ${r.spec.landmarks.length} landmark(s) were usable${dropped ? ` (${dropped})` : ''}; give ${MIN_LANDMARKS} to ${MAX_LANDMARKS}${places.length ? ', named from the PLACES list' : ''}`;
    last = feedback;
  }
  if (!best) throw new Error(`no usable world description after 3 attempts (${last})`);
  if (groundText && places.length) topUpLandmarks(best.spec, places, best.fixes);
  return best;
}

/**
 * A real place on a real map: landmarks moved to their Wikipedia coordinates and the ground read from elevation
 * tiles. Landmarks with no coordinates are replaced by article places that have them (a real map cannot hold an
 * invented position). Any step that cannot be done leaves the world as written and says why in `fixes`.
 */
async function groundGeography(id, spec, facts, places, fixes) {
  setW(id, { stage: 'looking up real coordinates' });
  const spare = places.filter(p => p.kind && !spec.landmarks.some(l => l.name.toLowerCase() === p.name.toLowerCase())).slice(0, 16);
  const coords = await facts.coords([facts.title, ...spec.landmarks.map(l => l.name), ...spare.map(p => p.name)]);
  const centre = coords[facts.title] || null;
  // swap landmarks that have no coordinates for article places that do, keeping the count
  let lms = spec.landmarks.filter(l => coords[l.name]);
  for (const p of spare) {
    if (lms.length >= Math.max(MIN_LANDMARKS, spec.landmarks.length) || lms.length >= MAX_LANDMARKS) break;
    if (!coords[p.name]) continue;
    const kind = kindFor(`${p.name} ${p.kindHint || ''}`, null);
    lms.push({ name: p.name, kind, x: 0, z: 0, color: KIND_COLOUR[kind] || '#f4a261' });
    fixes.push(`landmark "${p.name}" added from the article with its real coordinates, drawn as ${kind}`);
  }
  // NOMAD's offline maps give coordinates to places Wikipedia has none for (a neighbourhood, a park): read the names
  // in the area the landmarks found so far cover, and place any landmark the map names
  const around = placeGeographically(lms, coords, centre) || (centre ? { centre, halfKm: 4 } : null);
  if (around) {
    const named = await mapGround({ centre: around.centre, halfKm: around.halfKm * 1.3 }, { namesOnly: true });
    if (named.ok) {
      const want = [...spec.landmarks.filter(l => !coords[l.name]), ...spare.filter(p => !coords[p.name])];
      const taken = new Set();   // one map place stands for one landmark ("Giles Cathedral" and "St Giles' Cathedral" are one)
      for (const w of want) {
        if (lms.length >= MAX_LANDMARKS && !spec.landmarks.includes(w)) break;
        const m = matchMapName(w.name, named.names, { placeWords: [facts.title, ...(String(facts.title).split(',')).slice(1)] });
        if (!m || taken.has(m.name)) continue;
        taken.add(m.name);
        coords[w.name] = { lat: m.lat, lon: m.lon };
        if (!lms.some(l => l.name === w.name)) {
          if (spec.landmarks.includes(w)) lms.push(w);
          else { const kind = kindFor(`${w.name} ${w.kindHint || ''}`, null); lms.push({ name: w.name, kind, x: 0, z: 0, color: KIND_COLOUR[kind] || '#f4a261' }); }
        }
        fixes.push(`landmark "${w.name}" placed from NOMAD's offline map ("${m.name}", ${m.kind}), which Wikipedia had no coordinates for`);
      }
    } else fixes.push(`offline map names not used: ${named.note}`);
  }
  const g = placeGeographically(lms, coords, centre);
  if (!g) { fixes.push(`positions not geographic: fewer than two landmarks have coordinates in ${facts.source}`); return; }
  for (const n of spec.landmarks.filter(l => !coords[l.name]).map(l => l.name)) fixes.push(`landmark "${n}" left out: no coordinates in the article to place it by`);
  for (const n of g.outside) fixes.push(`landmark "${n}" left out: it lies far outside the area the others cover`);
  await realGroundAt(id, spec, g, fixes, `${facts.source}`);
}

/**
 * A world around a street address ("a 3d map of 100 Grand Ave, Oakland"): no article describes an address, so the
 * address itself is placed (map-tools findAddress: the building with that number on that street) and the named places
 * of NOMAD's map within ADDRESS_LANDMARK_KM become the landmarks. Nothing is written by a model: every name and
 * position is the map's. Returns { spec, fixes, g, facts }; throws with what was tried when the address cannot be placed.
 */
export const ADDRESS_LANDMARK_KM = 0.9;
const ADDRESS_SKIP_KINDS = new Set(['locality', 'macrohood', 'county', 'region', 'state', 'country', 'city', 'town']);
export function addressInRequest(request) {
  // try each number that starts a word ("3d map of 100 grand ave…": "3d" is not a house number, "100" is)
  const text = String(request || '').replace(/[.?!]+$/, '');
  for (const m of text.matchAll(/(?:^|\s)(\d{1,6})\s+[A-Za-z]/g)) {
    const found = parseStreetAddress(text.slice(m.index + m[0].indexOf(m[1])));
    if (found && !/\b(of|for|at|to|in)\b/i.test(found.street)) return found;
  }
  return null;
}
async function addressWorld(id, addr) {
  setW(id, { stage: 'placing the address' });
  const where = await findAddress(addr);
  if (!where.found) throw new Error(`could not place ${addr.number} ${addr.street}, ${addr.town}: ${where.tried.join('; ')}`);
  const fixes = [`placed ${where.name} at ${where.lat}, ${where.lon} (${where.precision === 'building' ? 'its numbered building' : 'the street only'}): ${where.source}`];
  if (where.note) fixes.push(where.note);
  const centre = { lat: where.lat, lon: where.lon };
  const named = await mapGround({ centre, halfKm: ADDRESS_LANDMARK_KM * 1.3 }, { namesOnly: true });
  if (!named.ok) fixes.push(`no nearby places named: ${named.note}`);
  const kmTo = n => Math.hypot((n.lat - centre.lat) * 111, (n.lon - centre.lon) * 111 * Math.cos(centre.lat * Math.PI / 180));
  const near = (named.ok ? named.names : [])
    .filter(n => !ADDRESS_SKIP_KINDS.has(n.kind))
    .map(n => ({ ...n, km: kmTo(n) }))
    .filter(n => n.km <= ADDRESS_LANDMARK_KM && n.km > 0.03)
    .sort((a, b) => a.rank - b.rank || a.km - b.km)
    .slice(0, MAX_LANDMARKS - 1);
  const here = { name: where.name.split(',')[0], kind: 'tower', color: '#e63946', x: 0, z: 0 };
  // the map says what a place is: a neighbourhood is an area of houses (not a tower; "Adams Point" is not a peak)
  const MAP_KIND = { neighbourhood: 'village', suburb: 'village', hamlet: 'village', village: 'village', park: 'grove', garden: 'grove', station: 'depot', peak: 'peak', castle: 'castle', monument: 'monument', attraction: 'monument', bridge: 'bridge' };
  const lms = [here, ...near.map(n => { const kind = MAP_KIND[n.kind] || kindFor(n.name, null); return { name: n.name, kind, color: KIND_COLOUR[kind] || '#f4a261', x: 0, z: 0 }; })];
  const coords = { [here.name]: centre };
  for (const n of near) { coords[n.name] = { lat: n.lat, lon: n.lon }; fixes.push(`landmark "${n.name}" (${n.kind}, ${Math.round(n.km * 1000)} m away) from NOMAD's offline map`); }
  // a real map needs two placed points; with no named neighbour a marker 500 m north keeps the address in the middle
  if (lms.length < 2) {
    lms.push({ name: 'North', kind: 'monument', color: KIND_COLOUR.monument, x: 0, z: 0 });
    coords.North = { lat: centre.lat + 0.0045, lon: centre.lon };
    fixes.push('no named place within reach on the map: a marker 500 m north keeps the address in the middle');
  }
  const { spec } = checkWorldSpec({ name: where.name, summary: `${where.name} on real ground: the streets, the buildings at their mapped height and the places around it, from NOMAD's offline map.`, landmarks: lms });
  spec.landmarks = lms;   // the map's own names: there is no article to check them against
  const g = placeGeographically(lms, coords, centre);
  return { spec, fixes, g, where, facts: { text: null, source: 'NOMAD offline map (Protomaps © OpenStreetMap contributors)', why: 'a street address: placed from the map, not described by an article' } };
}

/**
 * A named place as a city: placed (map-tools findPlace: the map's own names, Wikipedia coordinates, towns), then read
 * at street level. It is a city when NOMAD's map has at least CITY_MIN_BUILDINGS buildings within the city radius
 * around it; otherwise (open country, an island, a place the maps do not cover, an imagined world) the caller builds
 * the terrain world. Words that ask for the land itself skip this. Returns { city, spec, fixes, facts, name } or null.
 */
export const CITY_MIN_BUILDINGS = 150;
export const LANDSCAPE_WORDS = /\b(landscape|terrain|island|isle|mountains?|valley|countryside|coast(?:line)?|national park|wilderness|desert|planet|fantasy|imagined|from above)\b/i;
/**
 * The place a city request names, kept whole: only the instruction in front goes ("build a 3d map of", "a walkable
 * world of"). placeOf() also drops words such as "place" and "in", which turned "Pike Place Market in Seattle" into
 * "Pike Market Seattle" (found nowhere). "in Seattle" is kept: map-tools findPlace reads it as the place to look near.
 */
export function cityPlaceName(request) {
  const t = String(request || '').trim().replace(/[.?!]+$/, '');
  const m = t.match(/^(?:.*?\b(?:map|world|city|model|version|view|tour|walk-?through)\s+(?:of|for|around)\s+)(.+)$/i);
  return (m ? m[1] : placeOf(t)).replace(/^(?:the|a|an)\s+/i, '').trim();
}
export async function cityPlace(id, request, deps = {}) {
  if (LANDSCAPE_WORDS.test(request)) return null;
  const name = cityPlaceName(request);
  if (name.length < 2) return null;
  const find = deps.findPlace || findPlace, read = deps.cityData || cityData;
  setW(id, { stage: 'looking for the place on the map' });
  const where = await find(name).catch(e => { console.error('[worlds] city place:', e.message); return null; });
  if (!where?.found) return null;
  setW(id, { stage: 'reading the streets and buildings' });
  const city = await read({ centre: { lat: where.lat, lon: where.lon } });
  if (!city.ok || city.stats.buildings < CITY_MIN_BUILDINGS) return null;
  // the place's own sign where the walk starts
  // the place's own sign replaces the map's sign of the same name close by (Lombard Street had both, side by side)
  const own = String(where.name).split(',')[0].slice(0, 40);
  city.signs = city.signs.filter(s => !(s.name.toLowerCase() === own.toLowerCase() && Math.hypot(s.x, s.z) < 150));
  city.signs.unshift({ name: own, kind: 'place', cat: 'address', x: 0, z: 0 });
  const { spec } = checkWorldSpec({ name: where.name, summary: '', landmarks: [] });
  spec.landmarks = [];
  const fixes = [`placed ${where.name} at ${where.lat}, ${where.lon}: ${where.source}`, `a built-up place (${city.stats.buildings} buildings within ${city.radiusM} m): the street-level city view`];
  return { city, spec, fixes, name: where.name, facts: { text: null, source: 'NOMAD offline map (Protomaps © OpenStreetMap contributors)', why: `a built-up place, placed by ${where.source}` } };
}

/** The real ground under a placed world: elevation tiles, then NOMAD's offline map (land cover, roads, buildings). */
async function realGroundAt(id, spec, g, fixes, positions) {
  spec.landmarks = g.landmarks;
  spec.geo = { centre: g.centre, halfKm: g.halfKm, kmAcross: +(2 * g.halfKm / 0.84).toFixed(1), positions };
  setW(id, { stage: 'reading the real ground' });
  try {
    const e = await realElevation(g);
    spec.landmarks = ontoLand(spec.landmarks, e.elev, e.size, fixes);
    // the ground's colours come from the ground (height, slope, coast, snow line, light) and, where NOMAD's offline map
    // covers the place, from what is on it (land cover, roads, buildings standing at their mapped height)
    setW(id, { stage: 'reading the offline map' });
    const map = await mapGround(g, { size: e.size });
    let ground = e.elev;
    if (map.ok && map.built && map.buildings) {
      map.built = closeBlocks(map.built, e.size);
      ground = Float32Array.from(e.elev);
      for (let i = 0; i < ground.length; i++) if (map.built[i] > 0 && ground[i] > 0) ground[i] += map.built[i] * BUILDING_SCALE;
    }
    const hh = heightsFromElevation(ground);
    spec.data = { size: e.size, heights: hh.heights.toString('base64'), colours: colourRealGround(ground, e.size, { kmAcross: e.kmAcross, lat: g.centre.lat, cover: map.ok ? map.cover : null, roads: map.ok ? map.roads : null, built: map.ok ? map.built : null }).toString('base64') };
    if (map.ok) {
      spec.geo.map = { source: `NOMAD offline map ${map.archive} (Protomaps © OpenStreetMap)`, zoom: map.zoom, tiles: map.tiles, coveredShare: map.coveredShare, cover: map.counts, roadCells: map.roadCells, buildings: map.buildings, builtCells: map.builtCells, skippedDesignations: map.skippedDesignations };
      const top = Object.entries(map.counts).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k, n]) => `${k} ${Math.round(100 * n / (e.size * e.size))} %`).join(', ');
      fixes.push(`ground coloured by land cover from NOMAD's offline map (${map.archive}, zoom ${map.zoom}, ${map.tiles} tiles): ${top}`);
      if (map.skippedDesignations?.length) fixes.push(`not painted as cover (an area designation, not what grows there): ${map.skippedDesignations.join(', ')}`);
      fixes.push(map.roadCells ? `roads drawn from the map (${map.roadCells} cells)` : 'no roads drawn: the grid is too coarse or the map has none here');
      fixes.push(map.buildings ? `${map.buildings} buildings raised to their mapped height (${BUILDING_DEFAULT_M} m where the map gives none)` : `no buildings: ${map.buildingNote || 'none on the map here'}`);
    } else fixes.push(`ground coloured by height only: ${map.note}`);
    spec.water = hh.seaShare; spec.island = false; spec.elevation = realElevationScale(hh.maxLandM, e.kmAcross); spec.landmarkScale = landmarkScaleFor(e.kmAcross);
    Object.assign(spec.geo, { terrain: 'Terrain Tiles (Mapzen, AWS Open Data)', zoom: e.zoom, tiles: e.tiles, highestM: hh.maxLandM, deepestM: hh.minSeaM, kmAcross: e.kmAcross });
    fixes.push(`ground read from elevation tiles: ${e.kmAcross} km across, highest point ${hh.maxLandM} m, ${Math.round(hh.seaShare * 100)} % sea`);
  } catch (err) {
    fixes.push(`landmarks are at their real positions but the ground is invented: elevation tiles unavailable (${clip(err.message, 120)})`);
  }
}

/**
 * A picture's relative depth from the worker (Depth Anything V2 Small on its CPU), sent at 512 px on the long side.
 * Never throws: with no worker or a failed job the world falls back to brightness and `note` says why.
 */
async function pictureDepth(id, bytes) {
  const picked = await pickWorker('depth');
  if (!picked.worker) return { depth: null, note: `no machine can measure depth (${picked.why})` };
  try {
    const png = await sharp(bytes).rotate().flatten({ background: '#808080' }).resize(512, 512, { fit: 'inside' }).png().toBuffer();
    const { width: w, height: h } = await sharp(png).metadata();
    const outDir = join(DATA_DIR, 'creations', id); mkdirSync(outDir, { recursive: true });
    const r = await runOnWorker(picked.worker, { id: `${id}-depth`, kind: 'depth', spec: {}, files: { 'image.png': png }, purpose: `depth of a picture for world ${id}` },
      { outDir, onProgress: s => setW(id, { stage: `${picked.worker.name}: ${s}` }), timeoutMs: 300_000 });
    const f = r.outputs.find(o => o.name === 'depth.f32');
    if (!f) throw new Error('the worker sent no depth values');
    const raw = readFileSync(f.path);
    if (raw.length !== w * h * 4) throw new Error(`depth has ${raw.length / 4} values for a ${w}×${h} picture`);
    const values = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
    return { depth: { values, w, h, by: `Depth Anything V2 Small on ${picked.worker.name}` }, note: null };
  } catch (e) {
    console.error('[worlds] depth:', e.message);
    return { depth: null, note: `the depth map failed (${clip(e.message, 160)})` };
  }
}

async function runWorld(id, { request, file }) {
  const t0 = now();
  setW(id, { status: 'running', stage: 'starting' });
  let dir = null;
  try {
    let data = null, picFacts = null;
    let depthNote = null;
    if (file) {
      const bytes = readFileSync(shelfFile(file));
      setW(id, { stage: 'measuring the picture\'s depth' });
      const dp = await pictureDepth(id, bytes);
      depthNote = dp.note;
      setW(id, { stage: 'reading the picture' });
      data = await worldFromPicture(bytes, { depth: dp.depth });
      if (dp.depth && !data.fromDepth) depthNote = 'the depth map was measured, but too little of the picture is land to place; brightness was used as the height';
    }
    // Chandra itself as a city (machine-city.js): its subsystems as districts, built from its own tables
    if (request && !file && MACHINE_CITY.test(request)) { await machineCityJob(id, t0); return; }
    // a street address is placed from the map, not described by an article
    const addr = request && !file ? addressInRequest(request) : null;
    let facts, spec, fixes, attempts = 0;
    if (addr) {
      const aw = await addressWorld(id, addr);
      ({ facts, spec, fixes } = aw);
      setW(id, { facts: { source: facts.source, url: null, why: facts.why, articleChars: 0, places: spec.landmarks.map(l => l.name) } });
      // street level first: the buildings, streets and shops around the address (page-kit/city.js)
      setW(id, { stage: 'reading the streets and buildings' });
      const city = await cityData({ centre: { lat: aw.where.lat, lon: aw.where.lon }, address: addr });
      if (city.ok) { await cityPageJob(id, t0, request, spec, fixes, facts, city, aw.where.name); return; }
      fixes.push(`street-level view not available (${city.note}): the ground around the address instead`);
      if (aw.g) await realGroundAt(id, spec, aw.g, fixes, facts.source);
      else fixes.push('the address could not be laid out on a map grid; the ground is invented');
    } else {
      // a built-up place ("a 3d map of downtown Oakland", "the Royal Mile, Edinburgh") gets the street-level city too;
      // open country, an island or an imagined world keeps the terrain world below
      const place = request && !file ? await cityPlace(id, request) : null;
      if (place?.city) { await cityPageJob(id, t0, request, place.spec, place.fixes, place.facts, place.city, place.name); return; }
      facts = request ? await groundFacts(placeOf(request)) : { text: null, why: 'made from a picture' };
      // the whole article: landmark names are checked against it (the Cuillin is not in Skye's opening paragraphs) and its
      // real place names are handed to the writer
      let article = null, places = [];
      if (facts.text && facts.article) { setW(id, { stage: 'reading the whole article' }); article = (await facts.article()) || null; places = placeNames(article || facts.text, { exclude: placeOf(request) }); }
      setW(id, { facts: { source: facts.source || null, url: facts.url || null, why: facts.why, articleChars: article ? article.length : 0, places: places.slice(0, 12).map(p => p.name) } });
      ({ spec, fixes, attempts } = request
        ? await writeSpec(id, request, facts, { article, places })
        : { spec: checkWorldSpec({ name: `World from ${file}`, summary: data?.fromDepth ? 'The scene in a picture, rebuilt from its measured depth: walk into it from where the camera stood.' : 'A landscape read from a picture: its brightness is the height, its colours the ground.', water: 0.12, landmarks: data?.summits || [] }).spec, fixes: [], attempts: 0 });
      if (request && facts.text && facts.coords) await groundGeography(id, spec, facts, places, fixes);
    }
    if (data) {
      const { summits, skyShare, fromDepth, ...rest } = data; spec.data = rest; spec.water = Math.min(spec.water, 0.15);
      if (fromDepth) {
        // a picture's scene has no sea unless it shows one; the camera's own place and the scene's own relief
        Object.assign(spec, { water: 0.02, island: false, elevation: fromDepth.elevation, start: fromDepth.start });
        fixes.push(`height from measured depth (${fromDepth.by}): each pixel placed where the camera saw it, ${Math.round(fromDepth.coverage * 100)} % of the ground seen directly, the rest filled from around it`);
      } else fixes.push(`height from brightness: ${depthNote || 'no depth map'}`);
      fixes.push(fromDepth ? `sky left out (${Math.round((skyShare || 0) * 100)} % of the picture: sky-coloured or as far as the depth map goes, reached from the top edge)` : skyShare ? `sky found (${Math.round(skyShare * 100)} % of the picture) and filled in from the land around it, so clouds are not high ground` : 'no sky found in the picture (a view from above, or no sky reaching its top edge)');
      // the picture's own summits fill a world from a picture that the words left short
      for (const s of summits) if (spec.landmarks.length < MIN_LANDMARKS && !spec.landmarks.some(l => l.name === s.name)) { spec.landmarks.push(s); fixes.push(`landmark "${s.name}" taken from the picture's heights`); }
    }
    setW(id, { stage: 'building the page', spec: { ...spec, data: data ? { size: data.size, fromPicture: file } : undefined } });
    const slug = slugFor(spec.name, id.slice(6));
    dir = join(SITES_DIR, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.html'), worldPage(spec, { credit: [facts.source ? `Facts: ${facts.source}` : '', spec.geo?.terrain ? `Elevation: ${spec.geo.terrain}` : '', spec.geo?.map ? 'Land cover and places: Protomaps © OpenStreetMap contributors (NOMAD offline map)' : ''].filter(Boolean).join(' · ') }), 'utf8');
    const url = `http://127.0.0.1:${PORT}/sites/${slug}/`;
    setW(id, { stage: 'opening it in a browser' });
    const seen = await verifyPage(url, { motionExpected: true });
    setW(id, { stage: 'walking through it' });
    const walk = seen.ok ? await walkCheck(url, { landmarks: spec.landmarks.length }) : null;
    const check = { inBrowser: seen.ok, problems: [...seen.problems, ...(walk?.problems || [])], colours: seen.colours, movedOnItsOwn: seen.moved, walk };
    if (!seen.ok || !walk?.ok) {
      try { rmSync(dir, { recursive: true, force: true }); } catch (e) { console.error('[worlds] cleanup:', e.message); }
      throw Object.assign(new Error(`the world failed its check: ${check.problems.slice(0, 3).join('; ')}`), { check });
    }
    if (seen.screenshot) writeFileSync(join(dir, 'preview.png'), seen.screenshot);
    const page = { slug, title: spec.name, request: request || `world from ${file}`, kind: 'world', fixes, attempts, facts: { source: facts.source || null, why: facts.why }, checked: check, madeAt: new Date().toISOString() };
    writeFileSync(join(dir, 'page.json'), JSON.stringify(page, null, 2), 'utf8');
    setW(id, { status: 'completed', stage: 'done', slug, check_result: { ...check, fixes, attempts, seconds: +((now() - t0) / 1000).toFixed(1) }, completed_at: now() });
    emit({ action: 'world_ready', id, slug, name: spec.name });
  } catch (e) {
    setW(id, { status: 'error', stage: 'failed', error: clip(e.message, 600), check_result: e.check || null, completed_at: now() });
    emit({ action: 'world_failed', id, error: clip(e.message, 200) });
  }
}

/** Start a world from words (`request`) or from a shelf picture (`file`). Returns at once. */
export function startWorld({ request = '', file = null, source = 'api' } = {}) {
  const text = clip(request, 600).replace(/\s+/g, ' ').trim();
  if (!text && !file) throw Object.assign(new Error('say what world to make (request) or name a picture on the shelf (file)'), { status: 400 });
  if (file) shelfFile(file);                                          // throws a 404 when it is not there
  const id = `world-${randomUUID().slice(0, 10)}`;
  db.prepare(`INSERT INTO worlds (id, request, source_file, status, stage, created_at) VALUES (?, ?, ?, 'queued', 'queued', ?)`).run(id, text, file, now());
  const done = jobsTail.p.then(() => withOrigin({ via: id }, () => runWorld(id, { request: text, file })));
  jobsTail.p = done.catch(e => console.error('[worlds] queue:', e.message));
  return { id, status: 'queued', done };
}

// ── tools and routes ─────────────────────────────────────────────────────────────────────────────────

export function createWorldTools() {
  return [
    { name: 'world.create', group: 'studio', risk: 'safe', ownsReply: true,
      description: 'Build a 3D map you can walk through, as a web page: a street address in 3D ("a 3d map of 100 Grand Ave, Oakland, CA": the real buildings, streets, shops and signs at street level), a real place ("the Isle of Skye"), an imagined world ("a desert planet with glass towers"), Chandra itself as a city ("Chandra as a city": the machine city, its subsystems as districts built from its live data), or a picture on the shelf, whose brightness becomes the land. Real places are checked against their Wikipedia article and get no invented landmarks. The page is opened in a real browser and walked through before it is kept; it appears under Sites. Returns a job id; a world takes about a minute.',
      parameters: { type: 'object', properties: { request: { type: 'string', description: "The world, in the user's words" }, file: { type: 'string', description: 'Optional: a picture on the shelf to build the land from' } } },
      execute: async ({ args = {} } = {}) => {
        try {
          const r = startWorld({ request: args.request, file: args.file, source: 'agent' });
          return { jobId: r.id, status: r.status, replyToUser: `I have started the world. It is not finished yet: it is written, built, then opened in a real browser and walked through, and it appears under Sites only if that works. Job ${r.id}.` };
        } catch (e) { return { error: clip(e.message, 300), replyToUser: `I did not start the world. ${clip(e.message, 300)}` }; }
      } },
    { name: 'world.status', group: 'studio', risk: 'safe',
      description: 'Progress and result of a walkable world started with world.create: stage, the page address, what the browser check saw.',
      parameters: { type: 'object', properties: { id: { type: 'string' } } },
      execute: async ({ args = {} } = {}) => (args.id ? (getWorld(args.id) || { error: 'no such world' }) : { worlds: listWorlds(5) }) },
  ];
}

export function installWorldRoutes(app) {
  installMachineCityRoutes(app);
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
  app.get('/api/worlds', route((req, res) => res.json({ worlds: listWorlds(req.query.limit), kinds: LANDMARK_KINDS })));
  app.post('/api/worlds', route((req, res) => { const r = startWorld({ ...(req.body || {}), source: 'api' }); res.status(202).json({ id: r.id, status: r.status }); }));
  app.get('/api/worlds/:id', route((req, res) => { const w = getWorld(req.params.id); if (!w) return res.status(404).json({ error: 'no such world' }); res.json(w); }));
}
