// Brief-aware placeholder art (round 5, 2026-12-07). The R5 audit found an alpine hotel group drawn as a sea villa with
// cypresses, one clinic drawing reused for every clinic and one cartoon face reused for every clinician. This module:
//
//   detectSetting(brief, vertical)  → { setting, season, palette } from brief.setting / brief.season, else from the words
//                                      and cities in the brief (Zermatt → alpine, Nice → coastal, Phoenix → desert, …)
//   settingOf(text, fallback)        → the setting one property's or clinic's own city/name points to
//   artSvg({ subject, setting, season, seed, w, h, accent, initials }) → an SVG scene
//
// Settings: alpine, coastal, city, desert, forest (landscapes), urban-clinic, suburban-clinic (buildings), restaurant,
// studio, shop (interiors). Subjects: hero / exterior (the setting's landscape with a building), room / suite / garden
// (a bedroom whose window shows the setting), dining, spa, interior, product, avatar (abstract initials: never a face).
// Every drawing varies sky, time of day, palette, composition and props from its seed, so two items never share a
// picture; starters hand each image its own seed. These stand in until real photos arrive (the CMS lists them first).

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { briefParts, isBigCity, scoreSettings, SETTING_LABELS, topLabel } from './site-classify.js';

// Round 6 (2026-12-08): the R6 audit found Santorini drawn as a night-time city and Moroccan riads among saguaro cacti.
// Three regional settings were added (aegean: whitewashed cubes and blue domes above a bright sea, by day; medina:
// ochre riad walls, a minaret, date palms and the Atlas behind, never a cactus; canal: gabled canal houses over the
// water), the brief's country and region now decide when its words do not (COUNTRY_SETTING / REGION_SETTING, so the
// choice is deterministic), and a brief that names no recognisable place gets a neutral texture, not a city skyline.
// Round 7 (2026-12-08): the R7 audit found a Maasai Mara safari lodge drawn as a pine forest with a log cabin, and
// Aurelia's Kyoto and Paris houses drawn as snowy alpine chalets (the group's vote overrode each property's own city).
// Three settings were added (savanna: golden grass, flat-topped acacias, an escarpment and a canvas safari tent; japan:
// a ryokan with dark timber and a tiled roof, a vermilion torii, maples and onsen steam, a cone mountain behind;
// eurocity: a street of stone townhouses with mansard roofs, iron balconies and a café awning), "safari", "mara",
// "serengeti", "ryokan", "onsen" win over the generic "lodge", and every property is drawn from its own country and
// city (propertySetting): a property whose place the art does not know gets the neutral texture, never the group's.
const SETTINGS = ['alpine', 'coastal', 'shore', 'aegean', 'medina', 'canal', 'savanna', 'japan', 'eurocity', 'heritage', 'vineyard', 'fjord', 'gulf', 'tropical', 'volcanic', 'city', 'desert', 'forest', 'texture', 'urban-clinic', 'suburban-clinic', 'restaurant', 'studio', 'shop'];
export const ART_SETTINGS = SETTINGS;
export const SEASONS = ['winter', 'spring', 'summer', 'autumn'];
/** The outdoor settings (a landscape that can be drawn as a hero, an exterior or the view from a window). */
export const OUTDOOR_SETTINGS = ['alpine', 'coastal', 'shore', 'aegean', 'medina', 'canal', 'savanna', 'japan', 'eurocity', 'heritage', 'vineyard', 'fjord', 'gulf', 'tropical', 'volcanic', 'city', 'desert', 'forest', 'texture'];

// Round 9 (2026-12-08): the R9 audit found a terracotta villa with cypresses drawn for a geothermal hotel in Iceland and
// for villas among Bali's rice terraces, and a palm-and-minaret medina for an eco-lodge below Toubkal. Two scenes were
// added (tropical: jungle hills, rice terraces in South-East Asia or a palm beach elsewhere, a thatched villa; volcanic:
// a black lava field, a steaming cone, a milky-blue geothermal pool, a turf-roofed hotel and, often, the aurora), and
// the Mediterranean props are vetoed by country: a coast outside the Mediterranean world is drawn as 'shore' (a timber
// beach house, dune grass and pines; no cypress, no terracotta roof). The country is the brief's (or the property's).
export const MEDITERRANEAN = new Set(['ES', 'FR', 'IT', 'GR', 'HR', 'ME', 'AL', 'SI', 'BA', 'MT', 'CY', 'TR', 'MC', 'PT', 'LB', 'IL', 'SM', 'VA', 'AD']);
/** The scene actually drawn for a setting in a country: a non-Mediterranean coast is a 'shore'. */
export function artSettingFor(setting, country) {
  const cc = String(country || '').toUpperCase().trim();
  return setting === 'coastal' && cc && !MEDITERRANEAN.has(cc) ? 'shore' : setting;
}
const SE_ASIA = new Set(['ID', 'TH', 'MY', 'PH', 'VN', 'LK', 'KH', 'LA', 'MM', 'NP', 'CN', 'BD', 'IN']);

// Round 8 (2026-12-08): the scene is chosen by scoring every setting against all of the brief's evidence
// (server/media/site-classify.js: subject words, whole place names whose country agrees, a weak country prior, and the
// local embedding model when one answers), not by the first keyword in a fixed order. Three scenes were added:
// vineyard (rows of vines, a white Cape-Dutch gable, mountains behind), fjord (cliffs falling into deep water, a
// waterfall, a timber hotel on a ledge) and gulf (glass towers and a sail tower behind a beach resort, a dhow, palms).
export { COUNTRY_SETTING, REGION_SETTING, countrySetting, BIG_CITIES } from './site-classify.js';
const SEASON_WORDS = { winter: /\b(ski\w*|snow\w*|winter|hiver|invierno|inverno|christmas|no[eë]l)\b/i, autumn: /\b(autumn|fall foliage|automne|oto[ñn]o|harvest)\b/i, spring: /\b(spring|printemps|primavera|blossom\w*|cherry)\b/i, summer: /\b(summer|[ée]t[ée]|verano|estate)\b/i };
const LANDSCAPE = new Set(['alpine', 'coastal', 'aegean', 'medina', 'canal', 'desert', 'savanna', 'japan', 'eurocity', 'heritage', 'vineyard', 'fjord', 'gulf', 'tropical', 'volcanic', 'forest', 'city']);

/**
 * One property's own setting (round 7): its city, name and text, then its country/region. A property that names a
 * place the art does not know gets 'city' (a big city) or the neutral texture; only a property with no place at all
 * takes the group's setting (fallback). Deterministic.
 */
export function propertySetting(h = {}, fallback = 'texture') {
  const own = settingOf(`${h.city || ''} , ${h.name || ''} , ${textOf(h.text)}`, null, { country: h.country, region: h.region });
  if (own) return own;
  if (h.country || h.city) return isBigCity(h.city, h.country) ? 'city' : 'texture';
  return fallback;
}
/** The setting a piece of text points to (city, property name, tagline…) in a country, or the fallback. */
export function settingOf(text, fallback = null, { country, region } = {}) {
  const { scores } = scoreSettings([{ text, weight: 1 }], { country, region });
  return topLabel(scores, SETTING_LABELS.filter(l => LANDSCAPE.has(l))) || fallback;
}
const textOf = v => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? Object.values(v).map(textOf).join(' ') : String(v));

/**
 * The brief's setting and season. brief.setting / brief.season win; otherwise every setting is scored over the brief
 * (site-classify.js) and the highest wins, with a per-vertical default. extra: { [label]: points } adds bounded
 * evidence (the embedding model's, from site-spec.js). Returns { setting, season, accent, scores, evidence }.
 */
export function detectSetting(brief = {}, vertical = 'hospitality', { extra = null, explain = false } = {}) {
  const given = String(brief.setting || '').toLowerCase().trim().replace(/\s+/g, '-');
  const alias = { mountain: 'alpine', mountains: 'alpine', ski: 'alpine', alps: 'alpine', sea: 'coastal', coast: 'coastal', beach: 'coastal', seaside: 'coastal', urban: vertical === 'clinic' ? 'urban-clinic' : 'city', town: 'city', woods: 'forest', woodland: 'forest', suburban: 'suburban-clinic', suburbs: 'suburban-clinic', interior: vertical === 'restaurant' ? 'restaurant' : vertical === 'retail' ? 'shop' : 'studio', wine: 'vineyard', vineyards: 'vineyard', winery: 'vineyard', fjords: 'fjord', 'arabian-gulf': 'gulf', 'persian-gulf': 'gulf', neutral: 'texture' };
  let setting = SETTINGS.includes(given) ? given : alias[given] || null;
  const addr = brief.contact?.address || {};
  const parts = briefParts(brief, { withProperties: false });
  let scores = null, evidence = [];
  if (!setting) {
    // the brand's own words in its home country, plus each property's (or clinic's) place in its own country: a group
    // of three riads in MA scores medina even when only one city name is known
    const home = scoreSettings(parts, { country: addr.country || brief.country, region: addr.region || brief.region });
    scores = { ...home.scores }; evidence = [...home.evidence];
    for (const p of [...(brief.properties || []), ...(brief.clinics || [])]) {
      const s = scoreSettings([{ text: [p.name, p.city, textOf(p.text)].join(' , '), weight: 1 }], { country: p.country || addr.country, region: p.region });
      for (const [k, v] of Object.entries(s.scores)) scores[k] += v;
      evidence.push(...s.evidence.map(e => `${e} [${p.name || p.city || p.id}]`));
    }
    if (extra) for (const [k, v] of Object.entries(extra)) if (k in scores && scores[k] > 0) { scores[k] += v; evidence.push(`${k} ${v >= 0 ? '+' : ''}${v} meaning (embedding)`); }
    const top = topLabel(scores, SETTING_LABELS.filter(l => LANDSCAPE.has(l)));
    if (vertical === 'clinic') {
      const cities = [...(brief.clinics || []).map(c => [c.city, c.country || addr.country]), [addr.city, addr.country]].filter(([c]) => c);
      setting = top === 'desert' ? 'desert' : cities.some(([c, cc]) => isBigCity(c, cc)) ? 'urban-clinic' : 'suburban-clinic';
    } else if (vertical === 'restaurant') setting = 'restaurant';
    else if (vertical === 'professional') setting = 'studio';
    else if (vertical === 'retail') setting = 'shop';
    // a hotel in no recognisable place: a big city keeps its street scene; anywhere else gets a neutral texture rather
    // than a skyline it may not have
    else setting = top || ([[addr.city, addr.country], [brief.city, addr.country], ...(brief.properties || []).map(h => [h.city, h.country])].some(([c, cc]) => isBigCity(c, cc)) ? 'city' : 'texture');
  }
  const all = parts.map(p => textOf(p.text)).join(' ') + ' ' + (brief.properties || []).map(h => [h.name, h.city, textOf(h.text)].join(' ')).join(' ');
  const givenSeason = String(brief.season || '').toLowerCase();
  const season = SEASONS.includes(givenSeason) ? givenSeason : (Object.entries(SEASON_WORDS).find(([, re]) => re.test(all))?.[0] || (setting === 'alpine' ? 'winter' : 'summer'));
  const out = { setting, season, accent: /^#[0-9a-f]{6}$/i.test(brief.palette?.accent || '') ? brief.palette.accent : null };
  if (explain) Object.assign(out, { scores: scores && Object.fromEntries(Object.entries(scores).filter(([, v]) => v).map(([k, v]) => [k, Math.round(v * 10) / 10])), evidence: evidence.slice(0, 40) });
  return out;
}
/** A clinic's own setting: its city (big city → urban), else the group's. */
export function clinicSetting(c = {}, group = 'suburban-clinic') {
  if (group === 'desert') return 'desert';
  if (isBigCity(c.city, c.country)) return /\b(suburb|park|village|heights)\b/i.test(String(c.name || '')) ? 'suburban-clinic' : 'urban-clinic';
  return c.city ? 'suburban-clinic' : group;
}

// ── drawing helpers ────────────────────────────────────────────────────────────────────────────────────────────────
function rng(seed) { let s = (seed >>> 0) || 1; return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296; }
const hashStr = s => { let h = 2166136261; for (const ch of String(s)) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0; return h; };
const f = n => Math.round(n * 10) / 10;
const hex = (r, g, b) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
const parse = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => { const x = parse(a), y = parse(b); return hex(...x.map((v, i) => v + (y[i] - v) * t)); };
const pick = (r, list) => list[Math.floor(r() * list.length) % list.length];

const SKIES = {
  dawn: ['#2b3a63', '#b98aa3', '#f3cfa9'], morning: ['#4f8fcc', '#9ccbea', '#eaf3f6'], noon: ['#3d7fc4', '#86bde6', '#d9ecf5'],
  golden: ['#34507f', '#d9a26a', '#f7dbab'], dusk: ['#1b2142', '#6a4b74', '#e08f68'], overcast: ['#7f8b98', '#aeb8c1', '#dde2e5'], night: ['#0b1026', '#1f2b52', '#3e4f7a'],
};
const TIMES = ['dawn', 'morning', 'noon', 'golden', 'dusk', 'overcast'];
const GROUND = { winter: '#e9eef3', spring: '#7ea65a', summer: '#6b8f45', autumn: '#a77a3c' };
const FOLIAGE = { winter: ['#5d6b63', '#6f7d74'], spring: ['#6fa35a', '#9cc77a', '#f1b8c8'], summer: ['#3f6b35', '#55823f', '#2f5a2e'], autumn: ['#c46a2b', '#d89a3a', '#9c4a24'] };

function skyDefs(id, tod) {
  const [a, b, c] = SKIES[tod];
  return `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${a}"/><stop offset=".55" stop-color="${b}"/><stop offset="1" stop-color="${c}"/></linearGradient>`;
}
function sun(r, w, h, hz, tod) {
  if (tod === 'overcast') return '';
  const x = w * (0.15 + r() * 0.7), y = hz * (tod === 'noon' || tod === 'morning' ? 0.18 + r() * 0.2 : 0.6 + r() * 0.25), rad = w * (0.025 + r() * 0.02);
  const col = tod === 'dusk' || tod === 'golden' ? '#ffd8a0' : tod === 'dawn' ? '#ffe1c0' : '#fff6dc';
  return `<circle cx="${f(x)}" cy="${f(y)}" r="${f(rad * 3)}" fill="${col}" opacity=".18"/><circle cx="${f(x)}" cy="${f(y)}" r="${f(rad)}" fill="${col}" opacity=".9"/>`;
}
function clouds(r, w, hz, n, col = '#ffffff', op = 0.5) {
  return Array.from({ length: n }, () => { const x = w * r(), y = hz * (0.1 + r() * 0.45), s = w * (0.04 + r() * 0.07); return `<g fill="${col}" opacity="${f(op * (0.6 + r() * 0.4))}"><ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(s)}" ry="${f(s * 0.28)}"/><ellipse cx="${f(x + s * 0.5)}" cy="${f(y - s * 0.12)}" rx="${f(s * 0.6)}" ry="${f(s * 0.3)}"/></g>`; }).join('');
}
/** A jagged mountain ridge from x=0..w with its foot at baseY; snow caps on the peaks above capY. */
function ridge(r, w, h, baseY, top, peaks, fill, snow) {
  const pts = [[0, baseY - (baseY - top) * (0.2 + r() * 0.3)]];
  const n = peaks * 2 + 1;
  for (let i = 1; i < n; i++) {
    const x = (w * i) / n + (r() - 0.5) * (w / n) * 0.6;
    const peak = i % 2 === 1;
    const y = peak ? top + (baseY - top) * r() * 0.35 : top + (baseY - top) * (0.45 + r() * 0.3);
    pts.push([x, y]);
  }
  pts.push([w, baseY - (baseY - top) * (0.15 + r() * 0.35)]);
  const d = `M0 ${f(baseY)} ` + pts.map(([x, y]) => `L${f(x)} ${f(y)}`).join(' ') + ` L${f(w)} ${f(baseY)} Z`;
  let caps = '';
  if (snow) for (let i = 1; i < pts.length - 1; i++) {
    const [x, y] = pts[i], [px, py] = pts[i - 1], [nx, ny] = pts[i + 1];
    if (y > py || y > ny) continue;
    const t = 0.32 + r() * 0.12;
    const lx = x + (px - x) * t, ly = y + (py - y) * t, rx = x + (nx - x) * t, ry = y + (ny - y) * t;
    caps += `<path d="M${f(x)} ${f(y)} L${f(lx)} ${f(ly)} L${f((lx + x) / 2)} ${f((ly + y) / 2 + (baseY - top) * 0.03)} L${f(x)} ${f(Math.max(ly, ry) - (baseY - top) * 0.02)} L${f((rx + x) / 2)} ${f((ry + y) / 2 + (baseY - top) * 0.04)} L${f(rx)} ${f(ry)} Z" fill="${snow}"/>`;
  }
  return `<path d="${d}" fill="${fill}"/>${caps}`;
}
function pine(x, y, s, col, snow) {
  return `<g><rect x="${f(x - s * 0.05)}" y="${f(y - s * 0.2)}" width="${f(s * 0.1)}" height="${f(s * 0.22)}" fill="#3b2a1e"/>${[0, 1, 2].map(k => `<path d="M${f(x)} ${f(y - s * (1.05 - k * 0.28))} L${f(x - s * (0.22 + k * 0.08))} ${f(y - s * (0.55 - k * 0.22))} L${f(x + s * (0.22 + k * 0.08))} ${f(y - s * (0.55 - k * 0.22))} Z" fill="${col}"/>${snow ? `<path d="M${f(x)} ${f(y - s * (1.05 - k * 0.28))} L${f(x - s * 0.08)} ${f(y - s * (0.9 - k * 0.28))} L${f(x + s * 0.08)} ${f(y - s * (0.9 - k * 0.28))} Z" fill="${snow}"/>` : ''}`).join('')}</g>`;
}
function leafy(x, y, s, cols, r, bare) {
  const trunk = `<rect x="${f(x - s * 0.05)}" y="${f(y - s * 0.55)}" width="${f(s * 0.1)}" height="${f(s * 0.56)}" fill="#4a3826"/>`;
  if (bare) return trunk + `<g stroke="#4a3826" stroke-width="${f(s * 0.03)}" fill="none"><path d="M${f(x)} ${f(y - s * 0.5)} L${f(x - s * 0.3)} ${f(y - s * 0.95)}"/><path d="M${f(x)} ${f(y - s * 0.55)} L${f(x + s * 0.28)} ${f(y - s * 1)}"/><path d="M${f(x)} ${f(y - s * 0.7)} L${f(x + s * 0.05)} ${f(y - s * 1.1)}"/></g>`;
  return trunk + Array.from({ length: 4 }, (_, k) => `<circle cx="${f(x + (r() - 0.5) * s * 0.5)}" cy="${f(y - s * (0.75 + r() * 0.3))}" r="${f(s * (0.24 + r() * 0.12))}" fill="${cols[k % cols.length]}"/>`).join('');
}
const windowsGrid = (r, x, y, w, h, cols, rows, lit, dark, litP = 0.55) => {
  let out = '';
  const cw = w / cols, rh = h / rows;
  for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) out += `<rect x="${f(x + i * cw + cw * 0.22)}" y="${f(y + j * rh + rh * 0.2)}" width="${f(cw * 0.56)}" height="${f(rh * 0.56)}" fill="${r() < litP ? lit : dark}"/>`;
  return out;
};

// ── buildings ──────────────────────────────────────────────────────────────────────────────────────────────────────
function chalet(r, x, y, s, snow, accent) {
  const wood = pick(r, ['#6b4426', '#7a4f2c', '#5a3a22', '#8a5a33']), stone = pick(r, ['#cfc6b8', '#bdb3a3', '#e3dccf']);
  const floors = 2 + Math.floor(r() * 2), bw = s * (1.1 + r() * 0.5), fh = s * 0.32;
  const top = y - floors * fh;
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - fh)}" width="${f(bw)}" height="${f(fh)}" fill="${stone}"/>`;
  o += `<rect x="${f(x - bw / 2)}" y="${f(top)}" width="${f(bw)}" height="${f((floors - 1) * fh)}" fill="${wood}"/>`;
  for (let k = 1; k < floors; k++) o += `<rect x="${f(x - bw / 2 - s * 0.05)}" y="${f(y - k * fh - s * 0.02)}" width="${f(bw + s * 0.1)}" height="${f(s * 0.03)}" fill="${mix(wood, '#000000', 0.35)}"/>`;
  o += windowsGrid(r, x - bw / 2, top, bw, floors * fh, Math.max(3, Math.round(bw / (s * 0.28))), floors, '#ffd58a', '#2a2420', 0.7);
  const roof = `M${f(x - bw / 2 - s * 0.18)} ${f(top + s * 0.02)} L${f(x)} ${f(top - s * 0.42)} L${f(x + bw / 2 + s * 0.18)} ${f(top + s * 0.02)} Z`;
  o += `<path d="${roof}" fill="${mix(wood, '#000000', 0.45)}"/>`;
  if (snow) o += `<path d="M${f(x - bw / 2 - s * 0.18)} ${f(top + s * 0.02)} L${f(x)} ${f(top - s * 0.42)} L${f(x + bw / 2 + s * 0.18)} ${f(top + s * 0.02)} L${f(x + bw / 2 + s * 0.1)} ${f(top - s * 0.02)} L${f(x)} ${f(top - s * 0.34)} L${f(x - bw / 2 - s * 0.1)} ${f(top - s * 0.02)} Z" fill="${snow}"/>`;
  o += `<rect x="${f(x - s * 0.09)}" y="${f(y - fh * 0.75)}" width="${f(s * 0.18)}" height="${f(fh * 0.75)}" fill="${accent || mix(wood, '#000000', 0.2)}"/>`;
  return o;
}
function villa(r, x, y, s, accent) {
  const wall = pick(r, ['#efe2c9', '#f2d6b3', '#e9c9a0', '#f5ede0']), roof = pick(r, ['#b5603a', '#a34f30', '#c27347']);
  const bw = s * (1.3 + r() * 0.5), bh = s * (0.5 + r() * 0.25);
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${wall}"/><path d="M${f(x - bw / 2 - s * 0.06)} ${f(y - bh)} L${f(x - bw * 0.3)} ${f(y - bh - s * 0.16)} L${f(x + bw * 0.3)} ${f(y - bh - s * 0.16)} L${f(x + bw / 2 + s * 0.06)} ${f(y - bh)} Z" fill="${roof}" class="terracotta"/>`;
  o += windowsGrid(r, x - bw / 2, y - bh, bw, bh, Math.round(bw / (s * 0.22)), 2, '#ffd99a', accent || '#3d5a6a', 0.45);
  return o;
}
function cypress(x, y, s, col) { return `<ellipse class="cypress" cx="${f(x)}" cy="${f(y - s * 0.5)}" rx="${f(s * 0.08)}" ry="${f(s * 0.5)}" fill="${col}"/>`; }
function adobe(r, x, y, s, accent) {
  const wall = pick(r, ['#d9a77a', '#c98f62', '#e2b98c']), bw = s * (1.2 + r() * 0.6), bh = s * (0.45 + r() * 0.2);
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" rx="${f(s * 0.04)}" fill="${wall}"/>`;
  if (r() < 0.6) o += `<rect x="${f(x - bw * 0.2)}" y="${f(y - bh - s * 0.22)}" width="${f(bw * 0.45)}" height="${f(s * 0.24)}" rx="${f(s * 0.03)}" fill="${mix(wall, '#ffffff', 0.08)}"/>`;
  o += Array.from({ length: 6 }, (_, i) => `<circle cx="${f(x - bw / 2 + bw * (0.1 + i * 0.16))}" cy="${f(y - bh + s * 0.05)}" r="${f(s * 0.02)}" fill="#5a3a22"/>`).join('');
  o += windowsGrid(r, x - bw / 2, y - bh * 0.75, bw, bh * 0.6, Math.round(bw / (s * 0.3)), 1, '#ffcf8a', '#3a2a20', 0.6);
  o += `<rect x="${f(x - s * 0.08)}" y="${f(y - bh * 0.55)}" width="${f(s * 0.16)}" height="${f(bh * 0.55)}" fill="${accent || '#3f6b6b'}"/>`;
  return o;
}
function cactus(x, y, s, col) { return `<g class="saguaro" fill="${col}"><rect x="${f(x - s * 0.05)}" y="${f(y - s)}" width="${f(s * 0.1)}" height="${f(s)}" rx="${f(s * 0.05)}"/><rect x="${f(x - s * 0.22)}" y="${f(y - s * 0.62)}" width="${f(s * 0.08)}" height="${f(s * 0.3)}" rx="${f(s * 0.04)}"/><rect x="${f(x - s * 0.22)}" y="${f(y - s * 0.38)}" width="${f(s * 0.2)}" height="${f(s * 0.07)}"/><rect x="${f(x + s * 0.14)}" y="${f(y - s * 0.75)}" width="${f(s * 0.08)}" height="${f(s * 0.35)}" rx="${f(s * 0.04)}"/><rect x="${f(x + s * 0.03)}" y="${f(y - s * 0.46)}" width="${f(s * 0.18)}" height="${f(s * 0.07)}"/></g>`; }
function cabin(r, x, y, s, snow, accent) {
  const log = pick(r, ['#6b4a2e', '#5b3d26', '#7d5636']), bw = s * (0.9 + r() * 0.4), bh = s * 0.38;
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${log}"/>${Array.from({ length: 5 }, (_, i) => `<rect x="${f(x - bw / 2)}" y="${f(y - bh + i * bh / 5)}" width="${f(bw)}" height="${f(s * 0.012)}" fill="${mix(log, '#000000', 0.3)}"/>`).join('')}`;
  o += `<path d="M${f(x - bw / 2 - s * 0.1)} ${f(y - bh)} L${f(x)} ${f(y - bh - s * 0.35)} L${f(x + bw / 2 + s * 0.1)} ${f(y - bh)} Z" fill="${snow || mix(log, '#000000', 0.45)}"/>`;
  o += `<rect x="${f(x - bw * 0.35)}" y="${f(y - bh * 0.7)}" width="${f(bw * 0.18)}" height="${f(bh * 0.35)}" fill="#ffd38a"/><rect x="${f(x + bw * 0.15)}" y="${f(y - bh * 0.7)}" width="${f(bw * 0.18)}" height="${f(bh * 0.35)}" fill="#ffd38a"/><rect x="${f(x - s * 0.07)}" y="${f(y - bh * 0.75)}" width="${f(s * 0.14)}" height="${f(bh * 0.75)}" fill="${accent || '#3a2a1c'}"/>`;
  o += `<rect x="${f(x + bw * 0.25)}" y="${f(y - bh - s * 0.3)}" width="${f(s * 0.07)}" height="${f(s * 0.18)}" fill="#5a4a3e"/>`;
  return o;
}

// Cycladic houses: white cubes stepping down a cliff, blue doors and shutters, a few blue domes, by day
function cubeHouse(r, x, y, s, accent) {
  const bw = s * (0.32 + r() * 0.3), bh = s * (0.22 + r() * 0.2), wall = pick(r, ['#fbfaf6', '#f6f4ee', '#f2efe6', '#fffdf8']);
  const blue = accent || pick(r, ['#1f5fa8', '#2a6fb8', '#18508f', '#3b7cc4']);
  let o = `<rect x="${f(x)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${wall}"/><rect x="${f(x + bw * 0.7)}" y="${f(y - bh)}" width="${f(bw * 0.3)}" height="${f(bh)}" fill="${mix(wall, '#9fb4c8', 0.22)}"/>`;
  if (r() < 0.7) o += `<rect x="${f(x + bw * 0.18)}" y="${f(y - bh * 0.62)}" width="${f(bw * 0.16)}" height="${f(bh * 0.62)}" fill="${blue}"/>`;
  if (r() < 0.8) o += `<rect x="${f(x + bw * 0.45)}" y="${f(y - bh * 0.78)}" width="${f(bw * 0.14)}" height="${f(bh * 0.24)}" fill="${blue}"/>`;
  return o;
}
function dome(x, y, s, blue) {
  return `<rect x="${f(x - s * 0.55)}" y="${f(y - s * 0.6)}" width="${f(s * 1.1)}" height="${f(s * 0.6)}" fill="#fbfaf6"/><path d="M${f(x - s * 0.5)} ${f(y - s * 0.6)} A ${f(s * 0.5)} ${f(s * 0.5)} 0 0 1 ${f(x + s * 0.5)} ${f(y - s * 0.6)} Z" fill="${blue}"/><rect x="${f(x - s * 0.02)}" y="${f(y - s * 1.28)}" width="${f(s * 0.04)}" height="${f(s * 0.2)}" fill="#e9e4d6"/><rect x="${f(x - s * 0.08)}" y="${f(y - s * 1.22)}" width="${f(s * 0.16)}" height="${f(s * 0.035)}" fill="#e9e4d6"/>`;
}
function datePalm(x, y, s, r) {
  const lean = (r() - 0.5) * s * 0.3, tx = x + lean, ty = y - s;
  let o = `<path d="M${f(x - s * 0.025)} ${f(y)} Q ${f(x + lean * 0.3)} ${f(y - s * 0.5)} ${f(tx - s * 0.015)} ${f(ty)} L${f(tx + s * 0.015)} ${f(ty)} Q ${f(x + lean * 0.3 + s * 0.04)} ${f(y - s * 0.5)} ${f(x + s * 0.025)} ${f(y)} Z" fill="#7a5a3a"/>`;
  for (let k = 0; k < 7; k++) { const a = -Math.PI * (0.05 + k * 0.13), len = s * (0.32 + r() * 0.1); const ex = tx + Math.cos(a) * len, ey = ty + Math.sin(a) * len * 0.55 + len * 0.25; o += `<path d="M${f(tx)} ${f(ty)} Q ${f((tx + ex) / 2)} ${f(ty - s * 0.08)} ${f(ex)} ${f(ey)}" stroke="${pick(r, ['#3f6b35', '#4f7a3a', '#35602f'])}" stroke-width="${f(s * 0.05)}" fill="none" stroke-linecap="round"/>`; }
  return o;
}
function riad(r, x, y, s, accent) {
  const wall = pick(r, ['#c9774a', '#d98c5f', '#c46e43', '#d4956a']), bw = s * (1.3 + r() * 0.5), bh = s * (0.5 + r() * 0.2);
  const dark = mix(wall, '#000000', 0.25);
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${wall}"/>`;
  // crenellated parapet
  const n = Math.max(6, Math.round(bw / (s * 0.12)));
  for (let i = 0; i < n; i += 2) o += `<rect x="${f(x - bw / 2 + (bw / n) * i)}" y="${f(y - bh - s * 0.05)}" width="${f(bw / n)}" height="${f(s * 0.05)}" fill="${wall}"/>`;
  // keyhole arch door in the accent (or a deep teal), two small arched windows
  const dw = s * 0.2, dh = bh * 0.62, dx = x - dw / 2, dy = y - dh;
  o += `<path d="M${f(dx)} ${f(y)} L${f(dx)} ${f(dy + dw * 0.5)} A ${f(dw / 2)} ${f(dw / 2)} 0 1 1 ${f(dx + dw)} ${f(dy + dw * 0.5)} L${f(dx + dw)} ${f(y)} Z" fill="${accent || '#1f5a5a'}"/>`;
  for (const k of [-1, 1]) { const wx = x + k * bw * 0.3 - s * 0.04, wy = y - bh * 0.78; o += `<path d="M${f(wx)} ${f(wy + s * 0.14)} L${f(wx)} ${f(wy + s * 0.04)} A ${f(s * 0.04)} ${f(s * 0.04)} 0 0 1 ${f(wx + s * 0.08)} ${f(wy + s * 0.04)} L${f(wx + s * 0.08)} ${f(wy + s * 0.14)} Z" fill="${dark}"/>`; }
  // a square minaret beside the house, with its lantern and a small dome
  const mx = x + (r() < 0.5 ? -1 : 1) * bw * (0.62 + r() * 0.1), mw = s * 0.16, mh = s * (0.95 + r() * 0.25);
  o += `<rect x="${f(mx - mw / 2)}" y="${f(y - mh)}" width="${f(mw)}" height="${f(mh)}" fill="${mix(wall, '#ffffff', 0.08)}"/><rect x="${f(mx - mw * 0.32)}" y="${f(y - mh - s * 0.12)}" width="${f(mw * 0.64)}" height="${f(s * 0.12)}" fill="${mix(wall, '#ffffff', 0.08)}"/><path d="M${f(mx - mw * 0.32)} ${f(y - mh - s * 0.12)} A ${f(mw * 0.32)} ${f(mw * 0.32)} 0 0 1 ${f(mx + mw * 0.32)} ${f(y - mh - s * 0.12)} Z" fill="#2f7a5a"/><rect x="${f(mx - mw * 0.2)}" y="${f(y - mh + s * 0.12)}" width="${f(mw * 0.4)}" height="${f(s * 0.14)}" fill="${dark}"/>`;
  return o;
}
function canalHouse(r, x, y, bw, bh, accent) {
  const brick = pick(r, ['#7a3b2a', '#5b4636', '#8a4a32', '#3f4a3c', '#6a2f2a', '#e9e0cc', '#2f3a48']);
  const trim = '#f4efe4';
  let o = `<rect x="${f(x)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${brick}"/>`;
  const kind = Math.floor(r() * 3), top = y - bh;
  if (kind === 0) o += `<path d="M${f(x)} ${f(top)} L${f(x + bw / 2)} ${f(top - bw * 0.55)} L${f(x + bw)} ${f(top)} Z" fill="${brick}"/>`;   // spout gable
  else if (kind === 1) { const st = bw / 6; o += `<path d="M${f(x)} ${f(top)} L${f(x)} ${f(top - st)} L${f(x + st)} ${f(top - st)} L${f(x + st)} ${f(top - 2 * st)} L${f(x + 2 * st)} ${f(top - 2 * st)} L${f(x + 2 * st)} ${f(top - 3 * st)} L${f(x + 4 * st)} ${f(top - 3 * st)} L${f(x + 4 * st)} ${f(top - 2 * st)} L${f(x + 5 * st)} ${f(top - 2 * st)} L${f(x + 5 * st)} ${f(top - st)} L${f(x + bw)} ${f(top - st)} L${f(x + bw)} ${f(top)} Z" fill="${brick}"/>`; }   // step gable
  else o += `<path d="M${f(x + bw * 0.15)} ${f(top)} L${f(x + bw * 0.15)} ${f(top - bw * 0.35)} A ${f(bw * 0.35)} ${f(bw * 0.35)} 0 0 1 ${f(x + bw * 0.85)} ${f(top - bw * 0.35)} L${f(x + bw * 0.85)} ${f(top)} Z" fill="${brick}"/>`;   // bell gable
  o += windowsGrid(r, x, top + bh * 0.05, bw, bh * 0.85, 2, Math.max(3, Math.round(bh / (bw * 0.6))), trim, mix(brick, '#000000', 0.35), 0.5);
  o += `<rect x="${f(x + bw * 0.38)}" y="${f(y - bh * 0.16)}" width="${f(bw * 0.24)}" height="${f(bh * 0.16)}" fill="${accent || '#24402e'}"/>`;
  return o;
}

// savanna: a flat-topped acacia and a canvas safari tent on a wooden deck
function acacia(x, y, s, col, r) {
  const lean = (r() - 0.5) * s * 0.2;
  let o = `<path d="M${f(x - s * 0.02)} ${f(y)} Q ${f(x + lean)} ${f(y - s * 0.4)} ${f(x + lean - s * 0.12)} ${f(y - s * 0.62)} L${f(x + lean - s * 0.1)} ${f(y - s * 0.64)} Q ${f(x + lean + s * 0.03)} ${f(y - s * 0.42)} ${f(x + s * 0.02)} ${f(y)} Z" fill="#4a3a2a"/>`;
  o += `<path d="M${f(x + lean)} ${f(y - s * 0.45)} L${f(x + lean + s * 0.16)} ${f(y - s * 0.63)}" stroke="#4a3a2a" stroke-width="${f(s * 0.025)}"/>`;
  o += `<ellipse cx="${f(x + lean)}" cy="${f(y - s * 0.66)}" rx="${f(s * 0.5)}" ry="${f(s * 0.07)}" fill="${col}"/><ellipse cx="${f(x + lean + s * 0.08)}" cy="${f(y - s * 0.71)}" rx="${f(s * 0.34)}" ry="${f(s * 0.05)}" fill="${mix(col, '#000000', 0.15)}"/>`;
  return `<g class="acacia">${o}</g>`;
}
function safariTent(r, x, y, s, accent) {
  const canvas = pick(r, ['#e8dcc0', '#ddd0b0', '#efe6cf']), wood = pick(r, ['#6b4a2e', '#7a5636']), tw = s * (1.2 + r() * 0.3), th = s * 0.34;
  let o = `<rect x="${f(x - tw * 0.62)}" y="${f(y - s * 0.05)}" width="${f(tw * 1.24)}" height="${f(s * 0.06)}" fill="${wood}"/>`;
  for (let i = 0; i < 5; i++) o += `<rect x="${f(x - tw * 0.6 + i * tw * 0.29)}" y="${f(y)}" width="${f(s * 0.03)}" height="${f(s * 0.08)}" fill="${mix(wood, '#000000', 0.25)}"/>`;
  o += `<path d="M${f(x - tw / 2)} ${f(y - s * 0.05)} L${f(x - tw / 2)} ${f(y - s * 0.05 - th)} L${f(x + tw / 2)} ${f(y - s * 0.05 - th)} L${f(x + tw / 2)} ${f(y - s * 0.05)} Z" fill="${canvas}"/>`;
  o += `<path d="M${f(x - tw / 2 - s * 0.1)} ${f(y - s * 0.05 - th + s * 0.02)} L${f(x)} ${f(y - s * 0.05 - th - s * 0.24)} L${f(x + tw / 2 + s * 0.1)} ${f(y - s * 0.05 - th + s * 0.02)} Z" fill="${mix(canvas, '#6b5a3a', 0.35)}"/>`;
  o += `<path d="M${f(x - s * 0.12)} ${f(y - s * 0.05)} L${f(x - s * 0.12)} ${f(y - s * 0.05 - th * 0.8)} L${f(x)} ${f(y - s * 0.05 - th * 0.95)} L${f(x + s * 0.12)} ${f(y - s * 0.05 - th * 0.8)} L${f(x + s * 0.12)} ${f(y - s * 0.05)} Z" fill="${accent || '#3a2a1c'}"/>`;
  o += `<rect x="${f(x - tw * 0.4)}" y="${f(y - s * 0.05 - th * 0.75)}" width="${f(tw * 0.16)}" height="${f(th * 0.4)}" fill="#ffd38a" opacity=".85"/><rect x="${f(x + tw * 0.24)}" y="${f(y - s * 0.05 - th * 0.75)}" width="${f(tw * 0.16)}" height="${f(th * 0.4)}" fill="#ffd38a" opacity=".85"/>`;
  return `<g class="safari-tent">${o}</g>`;
}
// japan: a ryokan (dark timber, shoji, a grey tiled roof with lifted eaves), a torii, maples
function ryokan(r, x, y, s, accent) {
  const timber = pick(r, ['#3b2a20', '#4a3426', '#33261d']), tile = pick(r, ['#4f555c', '#5a6068', '#454b52']), bw = s * (1.4 + r() * 0.4), fh = s * 0.3;
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - fh)}" width="${f(bw)}" height="${f(fh)}" fill="${timber}"/>`;
  const panes = Math.max(4, Math.round(bw / (s * 0.16)));
  for (let i = 0; i < panes; i++) o += `<rect x="${f(x - bw / 2 + (i + 0.12) * bw / panes)}" y="${f(y - fh * 0.85)}" width="${f(bw / panes * 0.76)}" height="${f(fh * 0.7)}" fill="${r() < 0.7 ? '#f6ecd2' : '#ffd99a'}"/>`;
  const roof = (yy, ww, hh) => `<path d="M${f(x - ww / 2 - s * 0.16)} ${f(yy - s * 0.02)} Q ${f(x - ww / 2)} ${f(yy)} ${f(x - ww * 0.32)} ${f(yy - hh)} L${f(x + ww * 0.32)} ${f(yy - hh)} Q ${f(x + ww / 2)} ${f(yy)} ${f(x + ww / 2 + s * 0.16)} ${f(yy - s * 0.02)} Z" fill="${tile}"/>`;
  o += roof(y - fh, bw, s * 0.1);
  const uw = bw * 0.7, uy = y - fh - s * 0.08;
  o += `<rect x="${f(x - uw / 2)}" y="${f(uy - fh * 0.8)}" width="${f(uw)}" height="${f(fh * 0.8)}" fill="${mix(timber, '#ffffff', 0.08)}"/>`;
  for (let i = 0; i < panes - 2; i++) o += `<rect x="${f(x - uw / 2 + (i + 0.15) * uw / (panes - 2))}" y="${f(uy - fh * 0.68)}" width="${f(uw / (panes - 2) * 0.7)}" height="${f(fh * 0.5)}" fill="#f6ecd2"/>`;
  o += roof(uy - fh * 0.8, uw, s * 0.16);
  o += `<rect x="${f(x - s * 0.07)}" y="${f(y - fh * 0.9)}" width="${f(s * 0.14)}" height="${f(fh * 0.25)}" fill="${accent || '#2d4a6a'}"/>`;
  return `<g class="ryokan">${o}</g>`;
}
function torii(x, y, s, col = '#c8372d') {
  return `<g class="torii" fill="${col}"><rect x="${f(x - s * 0.36)}" y="${f(y - s)}" width="${f(s * 0.07)}" height="${f(s)}"/><rect x="${f(x + s * 0.29)}" y="${f(y - s)}" width="${f(s * 0.07)}" height="${f(s)}"/><rect x="${f(x - s * 0.44)}" y="${f(y - s * 0.78)}" width="${f(s * 0.88)}" height="${f(s * 0.06)}"/><path d="M${f(x - s * 0.62)} ${f(y - s * 1.02)} Q ${f(x)} ${f(y - s * 0.94)} ${f(x + s * 0.62)} ${f(y - s * 1.02)} L${f(x + s * 0.58)} ${f(y - s * 0.92)} Q ${f(x)} ${f(y - s * 0.86)} ${f(x - s * 0.58)} ${f(y - s * 0.92)} Z" fill="#2a2420"/><rect x="${f(x - s * 0.5)}" y="${f(y - s * 0.93)}" width="${f(s)}" height="${f(s * 0.06)}"/></g>`;
}
// eurocity: one stone townhouse with a mansard roof, dormers and iron balconies
// round 8: vineyard (a Cape-Dutch gabled house among rows of vines), fjord (a timber hotel on a ledge above deep water
// between cliffs), gulf (a low modern resort on a beach, glass towers behind, a dhow on the water, palms)
function capeDutch(r, x, y, s, accent) {
  const wall = pick(r, ['#f4f1ea', '#efebe2', '#f7f3ec']), thatch = pick(r, ['#6b5a3e', '#7a6646', '#5f5036']), bw = s * (1.5 + r() * 0.3), bh = s * 0.42;
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${wall}"/>`;
  o += `<path d="M${f(x - bw / 2 - s * 0.05)} ${f(y - bh)} L${f(x - bw * 0.38)} ${f(y - bh - s * 0.26)} L${f(x + bw * 0.38)} ${f(y - bh - s * 0.26)} L${f(x + bw / 2 + s * 0.05)} ${f(y - bh)} Z" fill="${thatch}"/>`;
  // the curved central gable, white, rising above the thatch
  const gw = s * 0.42, gy = y - bh;
  o += `<path class="gable" d="M${f(x - gw / 2)} ${f(gy)} L${f(x - gw / 2)} ${f(gy - s * 0.22)} Q ${f(x - gw / 2)} ${f(gy - s * 0.3)} ${f(x - gw * 0.3)} ${f(gy - s * 0.32)} Q ${f(x - gw * 0.18)} ${f(gy - s * 0.46)} ${f(x)} ${f(gy - s * 0.48)} Q ${f(x + gw * 0.18)} ${f(gy - s * 0.46)} ${f(x + gw * 0.3)} ${f(gy - s * 0.32)} Q ${f(x + gw / 2)} ${f(gy - s * 0.3)} ${f(x + gw / 2)} ${f(gy - s * 0.22)} L${f(x + gw / 2)} ${f(gy)} Z" fill="${wall}"/>`;
  o += `<rect x="${f(x - s * 0.07)}" y="${f(y - bh * 0.62)}" width="${f(s * 0.14)}" height="${f(bh * 0.62)}" fill="${accent || '#2f4a3a'}"/><rect x="${f(x - s * 0.06)}" y="${f(gy - s * 0.3)}" width="${f(s * 0.12)}" height="${f(s * 0.12)}" fill="${accent || '#2f4a3a'}"/>`;
  for (const side of [-1, 1]) for (let i = 0; i < 2; i++) o += `<rect x="${f(x + side * (s * 0.22 + i * s * 0.22) - s * 0.05)}" y="${f(y - bh * 0.7)}" width="${f(s * 0.1)}" height="${f(bh * 0.4)}" fill="${accent || '#2f4a3a'}"/>`;
  return `<g class="cape-dutch">${o}</g>`;
}
function vineRows(r, w, h, top, bottom, ground, leaf) {
  // rows of vines converging toward a point on the horizon: the stripes read as a vineyard at any size
  let o = `<rect y="${f(top)}" width="${w}" height="${f(h - top)}" fill="${ground}"/>`;
  const vx = w * (0.3 + r() * 0.4), n = 22;
  for (let i = -n; i <= n * 2; i++) {
    const bx0 = w * (i / n), x1 = vx + (bx0 - vx) * 0.04;
    o += `<path class="vines" d="M${f(x1)} ${f(top)} L${f(bx0 - w * 0.012)} ${f(bottom)} L${f(bx0 + w * 0.012)} ${f(bottom)} Z" fill="${leaf}" opacity=".9"/>`;
  }
  return o;
}
function timberHotel(r, x, y, s, accent) {
  const wall = pick(r, ['#9b2d24', '#f2efe7', '#c8a24a', '#8a2a22']), bw = s * (1.1 + r() * 0.3), bh = s * 0.5;
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${wall}"/>`;
  for (let i = 1; i < 10; i++) o += `<rect x="${f(x - bw / 2 + (bw * i) / 10)}" y="${f(y - bh)}" width="${f(s * 0.006)}" height="${f(bh)}" fill="#000000" opacity=".12"/>`;
  o += `<path d="M${f(x - bw / 2 - s * 0.06)} ${f(y - bh)} L${f(x)} ${f(y - bh - s * 0.28)} L${f(x + bw / 2 + s * 0.06)} ${f(y - bh)} Z" fill="#2b2f33"/>`;
  o += windowsGrid(r, x - bw / 2, y - bh, bw, bh, Math.round(bw / (s * 0.2)), 2, '#ffe0a0', accent || '#2a3540', 0.5);
  return `<g class="timber-hotel">${o}</g>`;
}
// round 9 props: a coconut palm (thin curved trunk, drooping fronds), a thatched tropical villa, a shingled beach house,
// a turf-roofed lava-field hotel, steam
function coconutPalm(x, y, s, r) {
  const lean = (r() - 0.3) * s * 0.5, tx = x + lean, ty = y - s;
  let o = `<path d="M${f(x)} ${f(y)} Q ${f(x + lean * 0.15)} ${f(y - s * 0.55)} ${f(tx)} ${f(ty)}" stroke="#8a6b4a" stroke-width="${f(s * 0.035)}" fill="none" stroke-linecap="round"/>`;
  for (let k = 0; k < 8; k++) { const a = Math.PI * (k / 7) + Math.PI + (r() - 0.5) * 0.3, len = s * (0.3 + r() * 0.12); const ex = tx + Math.cos(a) * len, ey = ty + Math.abs(Math.sin(a)) * len * -0.2 + len * 0.45; o += `<path d="M${f(tx)} ${f(ty)} Q ${f(tx + Math.cos(a) * len * 0.6)} ${f(ty - s * 0.1)} ${f(ex)} ${f(ey)}" stroke="${pick(r, ['#2f6b3a', '#3d7f3f', '#28602f', '#4a8a46'])}" stroke-width="${f(s * 0.035)}" fill="none" stroke-linecap="round"/>`; }
  return `<g class="coconut-palm">${o}<circle cx="${f(tx)}" cy="${f(ty + s * 0.02)}" r="${f(s * 0.025)}" fill="#6a4a2a"/></g>`;
}
function thatchedVilla(r, x, y, s, accent) {
  const wall = pick(r, ['#c9a77c', '#b8916a', '#d8bd94']), thatch = pick(r, ['#8a6a3a', '#7a5c30', '#9a7a48']), bw = s * (1 + r() * 0.3), bh = s * 0.36;
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${wall}"/>`;
  o += `<path class="thatch" d="M${f(x - bw / 2 - s * 0.14)} ${f(y - bh + s * 0.02)} L${f(x - bw * 0.12)} ${f(y - bh - s * 0.42)} L${f(x + bw * 0.12)} ${f(y - bh - s * 0.42)} L${f(x + bw / 2 + s * 0.14)} ${f(y - bh + s * 0.02)} Z" fill="${thatch}"/>`;
  for (let i = 1; i < 8; i++) o += `<path d="M${f(x - bw / 2 - s * 0.14 + (bw + s * 0.28) * i / 8)} ${f(y - bh + s * 0.02)} L${f(x - bw * 0.12 + bw * 0.24 * i / 8)} ${f(y - bh - s * 0.42)}" stroke="#000000" stroke-opacity=".12" stroke-width="${f(s * 0.008)}"/>`;
  o += windowsGrid(r, x - bw / 2, y - bh, bw, bh, Math.max(3, Math.round(bw / (s * 0.24))), 1, '#ffd99a', accent || '#4a3a2a', 0.6);
  return `<g class="thatched-villa">${o}</g>`;
}
function beachHouse(r, x, y, s, accent) {
  const wall = pick(r, ['#d9d6cf', '#c8c3b8', '#e6e2d8', '#b9b3a6']), roof = pick(r, ['#3a3f45', '#4a4f55', '#5a5048']), bw = s * (1.1 + r() * 0.3), bh = s * 0.5;
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${wall}"/>`;
  for (let i = 1; i < 9; i++) o += `<rect x="${f(x - bw / 2)}" y="${f(y - bh + (bh * i) / 9)}" width="${f(bw)}" height="${f(s * 0.005)}" fill="#000000" opacity=".1"/>`;
  o += `<path class="shingle-roof" d="M${f(x - bw / 2 - s * 0.05)} ${f(y - bh)} L${f(x - bw * 0.1)} ${f(y - bh - s * 0.3)} L${f(x + bw * 0.1)} ${f(y - bh - s * 0.3)} L${f(x + bw / 2 + s * 0.05)} ${f(y - bh)} Z" fill="${roof}"/>`;
  o += windowsGrid(r, x - bw / 2, y - bh, bw, bh, Math.round(bw / (s * 0.22)), 2, '#ffe3a8', accent || '#2a3a4a', 0.4);
  return `<g class="beach-house">${o}</g>`;
}
// round 11 props: a heritage riverside town (Hoi An, Hue, Luang Prabang, Malacca, Gion). A paper lantern on its cord, a
// wooden boat with a bamboo canopy, a row-house with ochre walls and a low tiled roof.
function paperLantern(x, y, s, col) {
  return `<g class="lantern"><circle cx="${f(x)}" cy="${f(y)}" r="${f(s * 1.5)}" fill="#ffb347" opacity=".18"/><line x1="${f(x)}" y1="${f(y - s * 1.05)}" x2="${f(x)}" y2="${f(y - s * 0.7)}" stroke="#3a2a20" stroke-width="${f(s * 0.07)}"/><ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(s * 0.55)}" ry="${f(s * 0.7)}" fill="${col}"/><path d="M${f(x - s * 0.3)} ${f(y - s * 0.62)} Q ${f(x)} ${f(y - s * 0.3)} ${f(x + s * 0.3)} ${f(y - s * 0.62)}" stroke="#ffd98a" stroke-width="${f(s * 0.06)}" fill="none" opacity=".7"/><rect x="${f(x - s * 0.22)}" y="${f(y - s * 0.78)}" width="${f(s * 0.44)}" height="${f(s * 0.12)}" fill="#3a2a20"/><rect x="${f(x - s * 0.18)}" y="${f(y + s * 0.66)}" width="${f(s * 0.36)}" height="${f(s * 0.1)}" fill="#3a2a20"/><line x1="${f(x)}" y1="${f(y + s * 0.76)}" x2="${f(x)}" y2="${f(y + s * 1.05)}" stroke="#e8b04a" stroke-width="${f(s * 0.06)}"/></g>`;
}
function woodenBoat(r, x, y, s, lit) {
  const hull = pick(r, ['#5a3a22', '#6a4428', '#4a3220']), roof = pick(r, ['#b9904a', '#a8803f', '#c9a05a']);
  let o = `<path d="M${f(x - s * 0.52)} ${f(y - s * 0.1)} Q ${f(x - s * 0.3)} ${f(y + s * 0.16)} ${f(x)} ${f(y + s * 0.16)} Q ${f(x + s * 0.3)} ${f(y + s * 0.16)} ${f(x + s * 0.52)} ${f(y - s * 0.1)} Q ${f(x)} ${f(y - s * 0.03)} ${f(x - s * 0.52)} ${f(y - s * 0.1)} Z" fill="${hull}"/>`;
  o += `<path d="M${f(x - s * 0.5)} ${f(y - s * 0.07)} Q ${f(x)} ${f(y - s * 0.01)} ${f(x + s * 0.5)} ${f(y - s * 0.07)}" stroke="#e8c27a" stroke-width="${f(s * 0.012)}" fill="none" opacity=".6"/>`;
  o += `<path d="M${f(x - s * 0.2)} ${f(y - s * 0.07)} Q ${f(x - s * 0.2)} ${f(y - s * 0.3)} ${f(x + s * 0.02)} ${f(y - s * 0.3)} Q ${f(x + s * 0.24)} ${f(y - s * 0.3)} ${f(x + s * 0.24)} ${f(y - s * 0.07)} Z" fill="${roof}"/>`;
  for (let k = 1; k < 4; k++) o += `<path d="M${f(x - s * 0.2 + k * s * 0.11)} ${f(y - s * 0.07)} L${f(x - s * 0.2 + k * s * 0.11)} ${f(y - s * 0.3 + Math.abs(k - 2) * s * 0.025)}" stroke="#000000" stroke-opacity=".18" stroke-width="${f(s * 0.008)}"/>`;
  o += `<line x1="${f(x - s * 0.5)}" y1="${f(y - s * 0.09)}" x2="${f(x - s * 0.58)}" y2="${f(y - s * 0.2)}" stroke="${hull}" stroke-width="${f(s * 0.025)}" stroke-linecap="round"/>`;
  if (lit) o += paperLantern(x - s * 0.5, y - s * 0.08, s * 0.07, pick(r, ['#d8322a', '#e8572a', '#f2a22a']));
  o += `<ellipse cx="${f(x)}" cy="${f(y + s * 0.19)}" rx="${f(s * 0.62)}" ry="${f(s * 0.03)}" fill="#ffffff" opacity=".18"/>`;
  return `<g class="wooden-boat">${o}</g>`;
}
function rowHouse(r, x, y, bw, bh, accent, hotel) {
  const wall = hotel ? pick(r, ['#d9a441', '#e0b45a', '#cf9a3a']) : pick(r, ['#d9a441', '#c98f2e', '#e0b45a', '#c47f3a', '#d8a85c', '#e6c06a']);
  const tile = pick(r, ['#8a4a2c', '#7a3f26', '#94512f', '#6e3a24']), rh = bh * (hotel ? 0.2 : 0.24), shutter = pick(r, ['#3f5a50', '#35504a', '#4a3a2a', '#5a4630']);
  let o = `<rect class="ochre-wall" x="${f(x)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${wall}"/>`;
  o += `<rect x="${f(x)}" y="${f(y - bh * 0.5)}" width="${f(bw)}" height="${f(bh * 0.025)}" fill="#000000" opacity=".16"/>`;
  o += `<path class="tiled-roof" d="M${f(x - bw * 0.06)} ${f(y - bh)} L${f(x + bw * 0.1)} ${f(y - bh - rh)} L${f(x + bw * 0.9)} ${f(y - bh - rh)} L${f(x + bw * 1.06)} ${f(y - bh)} Z" fill="${tile}"/>`;
  for (let k = 1; k < 5; k++) o += `<path d="M${f(x - bw * 0.06 + (bw * 1.12 * k) / 5)} ${f(y - bh)} L${f(x + bw * 0.1 + (bw * 0.8 * k) / 5)} ${f(y - bh - rh)}" stroke="#000000" stroke-opacity=".2" stroke-width="${f(bw * 0.012)}"/>`;
  o += windowsGrid(r, x + bw * 0.08, y - bh * 0.92, bw * 0.84, bh * 0.4, Math.max(2, Math.round(bw / (bh * 0.32))), 1, '#ffd58a', shutter, 0.55);
  o += `<path d="M${f(x + bw * 0.38)} ${f(y)} L${f(x + bw * 0.38)} ${f(y - bh * 0.26)} Q ${f(x + bw * 0.5)} ${f(y - bh * 0.38)} ${f(x + bw * 0.62)} ${f(y - bh * 0.26)} L${f(x + bw * 0.62)} ${f(y)} Z" fill="#3a2a1e"/>`;
  if (hotel) o += `<rect x="${f(x + bw * 0.04)}" y="${f(y - bh * 0.56)}" width="${f(bw * 0.92)}" height="${f(bh * 0.045)}" fill="${accent || '#8a2a2a'}"/>`;
  return o;
}

function turfHotel(r, x, y, s, accent) {
  const wall = pick(r, ['#2f3236', '#f0ede6', '#7a2a24', '#3a3f3a']), bw = s * (1.6 + r() * 0.4), bh = s * 0.32;
  let o = `<rect x="${f(x - bw / 2)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${wall}"/>`;
  o += `<path class="turf-roof" d="M${f(x - bw / 2 - s * 0.04)} ${f(y - bh)} L${f(x - bw / 2 + s * 0.08)} ${f(y - bh - s * 0.12)} L${f(x + bw / 2 - s * 0.08)} ${f(y - bh - s * 0.12)} L${f(x + bw / 2 + s * 0.04)} ${f(y - bh)} Z" fill="${pick(r, ['#5d7a45', '#6a8a4a', '#4f6b3c'])}"/>`;
  o += windowsGrid(r, x - bw / 2, y - bh, bw, bh, Math.round(bw / (s * 0.16)), 1, '#ffd58a', accent || '#22282e', 0.75);
  return `<g class="turf-hotel">${o}</g>`;
}
function steam(r, x, y, s, op = 0.5) {
  let o = '';
  for (let k = 0; k < 5; k++) o += `<ellipse cx="${f(x + (r() - 0.5) * s * 0.5 + k * s * 0.06)}" cy="${f(y - k * s * 0.22)}" rx="${f(s * (0.14 + k * 0.06))}" ry="${f(s * (0.08 + k * 0.03))}" fill="#ffffff" opacity="${f(op * (1 - k * 0.15))}"/>`;
  return `<g class="steam">${o}</g>`;
}
function dhow(x, y, s, col = '#7a4a2a') {
  return `<g class="dhow"><path d="M${f(x - s * 0.5)} ${f(y - s * 0.08)} Q ${f(x)} ${f(y + s * 0.08)} ${f(x + s * 0.55)} ${f(y - s * 0.12)} L${f(x + s * 0.35)} ${f(y)} L${f(x - s * 0.35)} ${f(y)} Z" fill="${col}"/><rect x="${f(x - s * 0.01)}" y="${f(y - s * 0.75)}" width="${f(s * 0.02)}" height="${f(s * 0.7)}" fill="#4a3020"/><path d="M${f(x - s * 0.35)} ${f(y - s * 0.12)} L${f(x + s * 0.02)} ${f(y - s * 0.78)} Q ${f(x + s * 0.3)} ${f(y - s * 0.4)} ${f(x + s * 0.28)} ${f(y - s * 0.14)} Z" fill="#f2ece0"/></g>`;
}
function tower(r, x, base, tw, th, tint, kind) {
  // a modern glass tower: a plain slab, a tapering spire or a sail
  if (kind === 'sail') return `<g class="tower"><path d="M${f(x)} ${f(base)} L${f(x)} ${f(base - th)} Q ${f(x + tw * 1.4)} ${f(base - th * 0.55)} ${f(x + tw * 0.9)} ${f(base)} Z" fill="${mix(tint, '#ffffff', 0.35)}"/><rect x="${f(x - tw * 0.06)}" y="${f(base - th * 1.04)}" width="${f(tw * 0.12)}" height="${f(th * 1.04)}" fill="${mix(tint, '#000000', 0.2)}"/></g>`;
  if (kind === 'spire') return `<path class="tower" d="M${f(x - tw / 2)} ${f(base)} L${f(x - tw * 0.3)} ${f(base - th * 0.8)} L${f(x)} ${f(base - th)} L${f(x + tw * 0.3)} ${f(base - th * 0.8)} L${f(x + tw / 2)} ${f(base)} Z" fill="${tint}"/>`;
  let o = `<rect class="tower" x="${f(x - tw / 2)}" y="${f(base - th)}" width="${f(tw)}" height="${f(th)}" fill="${tint}"/>`;
  for (let k = 1; k < 12; k++) o += `<rect x="${f(x - tw / 2)}" y="${f(base - th + (th * k) / 12)}" width="${f(tw)}" height="${f(Math.max(1, th * 0.004))}" fill="#ffffff" opacity=".18"/>`;
  return o;
}
function townhouse(r, x, y, bw, bh, accent, hotel) {
  const stone = pick(r, ['#eadfc8', '#e4d6bb', '#efe6d3', '#dccdb2', '#e9d9c0']), roofC = pick(r, ['#5d6b78', '#56636f', '#66727e']);
  let o = `<rect x="${f(x)}" y="${f(y - bh)}" width="${f(bw)}" height="${f(bh)}" fill="${stone}"/>`;
  const floors = 4, fh = bh / (floors + 0.6), cols = Math.max(2, Math.round(bw / (fh * 0.75)));
  for (let k = 0; k < floors; k++) {
    const fy = y - bh + fh * 0.35 + k * fh;
    for (let i = 0; i < cols; i++) o += `<rect x="${f(x + (i + 0.25) * bw / cols)}" y="${f(fy)}" width="${f(bw / cols * 0.5)}" height="${f(fh * 0.62)}" fill="${r() < 0.4 ? '#ffd99a' : '#4a5664'}"/>`;
    if (k === 1 || (k === 3 && r() < 0.6)) o += `<rect x="${f(x + bw * 0.04)}" y="${f(fy + fh * 0.5)}" width="${f(bw * 0.92)}" height="${f(fh * 0.06)}" fill="#2a2e34"/>${Array.from({ length: cols * 3 }, (_, i) => `<rect x="${f(x + bw * 0.05 + i * bw * 0.9 / (cols * 3))}" y="${f(fy + fh * 0.42)}" width="${f(bw * 0.006)}" height="${f(fh * 0.1)}" fill="#2a2e34"/>`).join('')}`;
  }
  const mt = y - bh, mh = fh * 0.9;
  o += `<path d="M${f(x - bw * 0.02)} ${f(mt)} L${f(x + bw * 0.08)} ${f(mt - mh)} L${f(x + bw * 0.92)} ${f(mt - mh)} L${f(x + bw * 1.02)} ${f(mt)} Z" fill="${roofC}"/>`;
  for (let i = 0; i < cols; i++) o += `<rect x="${f(x + (i + 0.3) * bw / cols)}" y="${f(mt - mh * 0.75)}" width="${f(bw / cols * 0.4)}" height="${f(mh * 0.5)}" fill="${mix(stone, '#ffffff', 0.2)}"/><rect x="${f(x + (i + 0.36) * bw / cols)}" y="${f(mt - mh * 0.65)}" width="${f(bw / cols * 0.28)}" height="${f(mh * 0.35)}" fill="#4a5664"/>`;
  if (r() < 0.7) o += `<rect x="${f(x + bw * (0.15 + r() * 0.6))}" y="${f(mt - mh * 1.25)}" width="${f(bw * 0.07)}" height="${f(mh * 0.45)}" fill="${mix(roofC, '#b5603a', 0.4)}"/>`;
  if (hotel) o += `<path d="M${f(x + bw * 0.08)} ${f(y - fh * 0.62)} L${f(x + bw * 0.92)} ${f(y - fh * 0.62)} L${f(x + bw * 0.98)} ${f(y - fh * 0.4)} L${f(x + bw * 0.02)} ${f(y - fh * 0.4)} Z" fill="${accent || '#7a2a2a'}"/><rect x="${f(x + bw * 0.42)}" y="${f(y - fh * 0.4)}" width="${f(bw * 0.16)}" height="${f(fh * 0.4)}" fill="#3a2a22"/>`;
  return o;
}

// ── landscapes ─────────────────────────────────────────────────────────────────────────────────────────────────────
function landscape(setting, { r, w, h, season, id, accent, subject, country }) {
  const cc = String(country || '').toUpperCase();
  // the Aegean and the medina are drawn in daylight (the R6 audit's Santorini was a skyline at night); canals and
  // texture keep the full range
  const tod = setting === 'aegean' ? pick(r, ['morning', 'noon', 'noon']) : setting === 'medina' ? pick(r, ['morning', 'noon', 'golden']) : setting === 'savanna' ? pick(r, ['morning', 'golden', 'golden', 'dusk']) : setting === 'heritage' ? pick(r, ['golden', 'dusk', 'dusk', 'noon']) : pick(r, TIMES);
  const hz = h * (0.5 + r() * 0.16), mirror = r() < 0.5;
  const snow = season === 'winter' ? '#f4f7fa' : null;
  const defs = [skyDefs(`${id}sky`, tod)];
  let body = `<rect width="${w}" height="${h}" fill="url(#${id}sky)"/>${sun(r, w, h, hz, tod)}${clouds(r, w, hz, 2 + Math.floor(r() * 4), tod === 'dusk' ? '#f3b8a0' : '#ffffff', tod === 'overcast' ? 0.7 : 0.45)}`;
  const bx = w * (mirror ? 0.25 + r() * 0.2 : 0.55 + r() * 0.2), bs = h * (0.32 + r() * 0.12) * (subject === 'hero' ? 0.9 : 1.1);
  if (setting === 'alpine') {
    const far = mix(SKIES[tod][1], '#5b6b82', 0.55), mid = mix('#3d4a5c', SKIES[tod][0], 0.3), near = season === 'winter' ? '#dfe6ec' : mix(GROUND[season], '#2e4a2e', 0.3);
    body += ridge(r, w, h, hz + h * 0.05, h * (0.08 + r() * 0.1), 2 + Math.floor(r() * 3), far, '#f6f8fb');
    body += ridge(r, w, h, hz + h * 0.12, h * (0.22 + r() * 0.1), 2 + Math.floor(r() * 3), mid, '#eef2f6');
    body += `<path d="M0 ${f(hz + h * 0.1)} C ${f(w * 0.3)} ${f(hz + h * (0.02 + r() * 0.06))}, ${f(w * 0.6)} ${f(hz + h * (0.14 + r() * 0.06))}, ${f(w)} ${f(hz + h * 0.06)} L${w} ${h} L0 ${h} Z" fill="${near}"/>`;
    const pineCol = season === 'autumn' ? '#2f4a33' : '#24402e';
    const trees = 6 + Math.floor(r() * 10);
    for (let i = 0; i < trees; i++) { const x = w * r(), y = hz + h * (0.14 + r() * 0.3); if (Math.abs(x - bx) < bs * 0.9) continue; body += pine(x, y, h * (0.08 + r() * 0.1), pineCol, snow); }
    body += chalet(r, bx, hz + h * (0.3 + r() * 0.08), bs, snow, accent);
  } else if (setting === 'coastal') {
    const seaTop = mix('#3e6a86', SKIES[tod][2], 0.25), seaBot = '#12293a';
    defs.push(`<linearGradient id="${id}sea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${seaTop}"/><stop offset="1" stop-color="${seaBot}"/></linearGradient>`);
    body += `<rect y="${f(hz)}" width="${w}" height="${f(h - hz)}" fill="url(#${id}sea)"/>`;
    body += Array.from({ length: 24 + Math.floor(r() * 20) }, () => `<rect x="${f(w * r())}" y="${f(hz + (h - hz) * r() ** 1.5)}" width="${f(w * (0.02 + r() * 0.08))}" height="${f(2 + r() * 3)}" fill="#ffe2b8" opacity="${f(0.12 + r() * 0.3)}"/>`).join('');
    const hx = mirror ? 0 : w * 0.45, hw = w * 0.55;
    body += `<path d="M${f(hx)} ${f(hz + h * 0.02)} C ${f(hx + hw * 0.2)} ${f(hz - h * (0.12 + r() * 0.1))}, ${f(hx + hw * 0.7)} ${f(hz - h * (0.06 + r() * 0.08))}, ${f(hx + hw)} ${f(hz - h * 0.02)} L${f(hx + hw)} ${f(hz + h * 0.25)} L${f(hx)} ${f(hz + h * 0.25)} Z" fill="${mix(GROUND[season === 'winter' ? 'autumn' : season], '#3a3a2a', 0.35)}"/>`;
    for (let i = 0; i < 2 + Math.floor(r() * 3); i++) body += `<path d="M${f(w * r())} ${f(hz + h * (0.05 + r() * 0.2))} l${f(w * 0.03)} 0 l${f(-w * 0.004)} ${f(h * 0.012)} l${f(-w * 0.022)} 0 Z" fill="#f2efe8" opacity=".85"/>`;
    const vy = hz + h * (0.02 + r() * 0.04);
    body += villa(r, bx, vy, bs * 0.8, accent);
    for (let i = 0; i < 3 + Math.floor(r() * 4); i++) body += cypress(bx + (mirror ? 1 : -1) * bs * (0.75 + i * 0.13), vy + h * 0.01, h * (0.14 + r() * 0.08), '#1f3326');
  } else if (setting === 'desert') {
    const sand = pick(r, ['#d9a86c', '#e0b47c', '#cf9a5e']);
    for (let k = 0; k < 2; k++) { const y = hz - h * (0.02 + r() * 0.12); const x = w * r() * 0.7, ww = w * (0.18 + r() * 0.25); body += `<path d="M${f(x)} ${f(hz + 2)} L${f(x + ww * 0.12)} ${f(y)} L${f(x + ww * 0.88)} ${f(y)} L${f(x + ww)} ${f(hz + 2)} Z" fill="${mix('#a85a3a', SKIES[tod][1], 0.25 + k * 0.2)}"/>`; }
    body += `<rect y="${f(hz)}" width="${w}" height="${f(h - hz)}" fill="${sand}"/>`;
    for (let k = 0; k < 3; k++) body += `<path d="M0 ${f(hz + h * (0.08 + k * 0.1))} C ${f(w * 0.3)} ${f(hz + h * (0.02 + k * 0.1 + r() * 0.05))}, ${f(w * 0.7)} ${f(hz + h * (0.14 + k * 0.1))}, ${f(w)} ${f(hz + h * (0.06 + k * 0.1))} L${w} ${h} L0 ${h} Z" fill="${mix(sand, '#8a5a32', 0.1 + k * 0.08)}"/>`;
    body += adobe(r, bx, hz + h * (0.28 + r() * 0.06), bs, accent);
    for (let i = 0; i < 2 + Math.floor(r() * 4); i++) { const x = w * r(); if (Math.abs(x - bx) < bs) continue; body += cactus(x, hz + h * (0.3 + r() * 0.3), h * (0.12 + r() * 0.12), '#4f6b3a'); }
  } else if (setting === 'forest') {
    const g = season === 'winter' ? '#e4ebf0' : GROUND[season];
    for (let k = 0; k < 3; k++) {
      const col = mix(k === 0 ? '#4c6a5a' : k === 1 ? '#2f4f3a' : '#1f3a2a', SKIES[tod][1], 0.4 - k * 0.15);
      for (let i = 0; i < 18; i++) body += pine(w * (i / 17) + (r() - 0.5) * w * 0.04, hz + h * (0.04 + k * 0.06), h * (0.16 + r() * 0.1 + k * 0.04), col, k === 2 ? snow : null);
      body += `<rect y="${f(hz + h * (0.03 + k * 0.06))}" width="${w}" height="${f(h * 0.02)}" fill="#ffffff" opacity=".12"/>`;
    }
    body += `<rect y="${f(hz + h * 0.16)}" width="${w}" height="${f(h)}" fill="${g}"/>`;
    if (r() < 0.6) body += `<path d="M${f(w * 0.1)} ${f(hz + h * 0.32)} C ${f(w * 0.4)} ${f(hz + h * 0.26)}, ${f(w * 0.6)} ${f(hz + h * 0.4)}, ${f(w * 0.95)} ${f(hz + h * 0.34)} L${f(w * 0.95)} ${f(hz + h * 0.4)} C ${f(w * 0.6)} ${f(hz + h * 0.46)}, ${f(w * 0.3)} ${f(hz + h * 0.34)}, ${f(w * 0.1)} ${f(hz + h * 0.4)} Z" fill="${mix(SKIES[tod][2], '#4a7a8c', 0.5)}" opacity=".85"/>`;
    body += cabin(r, bx, hz + h * (0.3 + r() * 0.06), bs, snow, accent);
    for (let i = 0; i < 6; i++) { const x = w * r(); if (Math.abs(x - bx) < bs) continue; body += leafy(x, hz + h * (0.35 + r() * 0.3), h * (0.18 + r() * 0.1), FOLIAGE[season], r, season === 'winter'); }
  } else if (setting === 'aegean') {
    // deep blue sea, a caldera cliff on one side, white cubes and blue domes stepping down it
    defs.push(`<linearGradient id="${id}sea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2f7fbf"/><stop offset="1" stop-color="#0d3f73"/></linearGradient>`);
    body += `<rect y="${f(hz)}" width="${w}" height="${f(h - hz)}" fill="url(#${id}sea)"/>`;
    body += Array.from({ length: 30 + Math.floor(r() * 20) }, () => `<rect x="${f(w * r())}" y="${f(hz + (h - hz) * r() ** 1.4)}" width="${f(w * (0.02 + r() * 0.06))}" height="${f(2 + r() * 2)}" fill="#ffffff" opacity="${f(0.15 + r() * 0.25)}"/>`).join('');
    // a far island on the horizon
    body += `<path d="M${f(w * (mirror ? 0.05 : 0.6))} ${f(hz)} q ${f(w * 0.12)} ${f(-h * 0.06)} ${f(w * 0.3)} 0 Z" fill="${mix('#7d8fa3', SKIES[tod][2], 0.4)}"/>`;
    const cx0 = mirror ? 0 : w * 0.38, cw = w * 0.62, rock = pick(r, ['#9c7a5c', '#8a6a52', '#a9876a']);
    const cliffTop = hz - h * (0.18 + r() * 0.08);
    body += `<path d="M${f(mirror ? 0 : w)} ${f(cliffTop)} L${f(mirror ? cw : cx0)} ${f(cliffTop + h * 0.04)} L${f(mirror ? cw * 1.05 : cx0 - w * 0.03)} ${f(h)} L${f(mirror ? 0 : w)} ${f(h)} Z" fill="${rock}"/><path d="M${f(mirror ? 0 : w)} ${f(cliffTop + h * 0.2)} L${f(mirror ? cw * 0.95 : cx0 + w * 0.03)} ${f(cliffTop + h * 0.26)} L${f(mirror ? cw : cx0)} ${f(h)} L${f(mirror ? 0 : w)} ${f(h)} Z" fill="${mix(rock, '#3a2a20', 0.3)}"/>`;
    const blue = accent && /^#[0-9a-f]{6}$/i.test(accent) ? accent : pick(r, ['#1f5fa8', '#2a6fb8', '#18508f']);
    const rows = 4 + Math.floor(r() * 2);
    for (let k = 0; k < rows; k++) {
      const y = cliffTop + h * 0.02 + k * h * 0.075, inset = k * w * 0.02;
      let x = (mirror ? 0 : cx0 + w * 0.02) + inset;
      const end = mirror ? cw - w * 0.03 - inset : w;
      while (x < end - w * 0.04) { const s = h * (0.16 + r() * 0.08); body += cubeHouse(r, x, y + h * 0.04, s, null); x += s * (0.42 + r() * 0.2); }
    }
    for (let k = 0; k < 2 + Math.floor(r() * 2); k++) { const dx = mirror ? w * (0.08 + r() * 0.45) : cx0 + w * (0.08 + r() * 0.45); body += dome(dx, cliffTop + h * (0.06 + r() * 0.16), h * (0.07 + r() * 0.03), blue); }
    if (r() < 0.6) { const bx2 = mirror ? w * 0.04 : w * 0.95; body += `<rect x="${f(bx2 - h * 0.03)}" y="${f(cliffTop - h * 0.1)}" width="${f(h * 0.06)}" height="${f(h * 0.12)}" fill="#fbfaf6"/><path d="M${f(bx2 - h * 0.035)} ${f(cliffTop - h * 0.1)} L${f(bx2)} ${f(cliffTop - h * 0.14)} L${f(bx2 + h * 0.035)} ${f(cliffTop - h * 0.1)} Z" fill="#b5895a"/>${[0, 1, 2, 3].map(k => `<line x1="${f(bx2)}" y1="${f(cliffTop - h * 0.12)}" x2="${f(bx2 + Math.cos(k * Math.PI / 2 + 0.4) * h * 0.08)}" y2="${f(cliffTop - h * 0.12 + Math.sin(k * Math.PI / 2 + 0.4) * h * 0.08)}" stroke="#6b5440" stroke-width="${f(h * 0.006)}"/>`).join('')}`; }
    // bougainvillea
    for (let i = 0; i < 3; i++) body += `<circle cx="${f(mirror ? w * (0.05 + r() * 0.5) : cx0 + w * (0.05 + r() * 0.5))}" cy="${f(cliffTop + h * (0.08 + r() * 0.25))}" r="${f(h * (0.012 + r() * 0.01))}" fill="#c2367a" opacity=".85"/>`;
  } else if (setting === 'medina') {
    // the Atlas on the horizon (snow on the high peaks), ochre walls, a minaret and date palms; never a cactus
    body += ridge(r, w, h, hz + h * 0.02, hz - h * (0.22 + r() * 0.08), 3 + Math.floor(r() * 2), mix('#9a8a8c', SKIES[tod][1], 0.45), r() < 0.7 ? '#f4f1ee' : null);
    const earth = pick(r, ['#d8b48a', '#cfa57a', '#dcbc94']);
    body += `<rect y="${f(hz)}" width="${w}" height="${f(h - hz)}" fill="${earth}"/>`;
    for (let k = 0; k < 2; k++) body += `<path d="M0 ${f(hz + h * (0.1 + k * 0.12))} C ${f(w * 0.3)} ${f(hz + h * (0.06 + k * 0.12))}, ${f(w * 0.7)} ${f(hz + h * (0.14 + k * 0.12))}, ${f(w)} ${f(hz + h * (0.08 + k * 0.12))} L${w} ${h} L0 ${h} Z" fill="${mix(earth, '#8a5a32', 0.12 + k * 0.1)}"/>`;
    // a low town wall behind the house
    body += `<rect y="${f(hz + h * 0.02)}" width="${w}" height="${f(h * 0.06)}" fill="${mix(earth, '#b5673f', 0.5)}"/>`;
    const ry = hz + h * (0.3 + r() * 0.05);
    body += riad(r, bx, ry, bs, accent);
    for (let i = 0; i < 3 + Math.floor(r() * 3); i++) { const x = w * r(); if (Math.abs(x - bx) < bs * 1.1) continue; body += datePalm(x, hz + h * (0.25 + r() * 0.25), h * (0.28 + r() * 0.12), r); }
  } else if (setting === 'canal') {
    // a row of gabled canal houses, a canal in front with their reflections, a bridge, trees along the quay
    const water = mix('#3c5a66', SKIES[tod][2], 0.25), quayY = hz + h * 0.14;
    let x = -w * 0.01;
    while (x < w) { const bw = w * (0.07 + r() * 0.04), bh = h * (0.3 + r() * 0.16); body += canalHouse(r, x, quayY, bw, bh, accent); x += bw + w * 0.002; }
    body += `<rect y="${f(quayY)}" width="${w}" height="${f(h * 0.03)}" fill="#6f6a62"/><rect y="${f(quayY + h * 0.03)}" width="${w}" height="${f(h)}" fill="${water}"/>`;
    body += Array.from({ length: 26 }, () => `<rect x="${f(w * r())}" y="${f(quayY + h * (0.05 + r() * 0.3))}" width="${f(w * (0.03 + r() * 0.08))}" height="${f(2 + r() * 2)}" fill="#ffffff" opacity="${f(0.1 + r() * 0.2)}"/>`).join('');
    const brx = w * (0.2 + r() * 0.6), brw = w * 0.3;
    body += `<path d="M${f(brx - brw / 2)} ${f(quayY + h * 0.03)} L${f(brx + brw / 2)} ${f(quayY + h * 0.03)} L${f(brx + brw / 2)} ${f(quayY + h * 0.12)} L${f(brx + brw * 0.28)} ${f(quayY + h * 0.12)} A ${f(brw * 0.28)} ${f(h * 0.1)} 0 0 0 ${f(brx - brw * 0.28)} ${f(quayY + h * 0.12)} L${f(brx - brw / 2)} ${f(quayY + h * 0.12)} Z" fill="#7a4a36"/>`;
    if (season !== 'winter') for (let i = 0; i < 4; i++) body += leafy(w * (0.08 + i * 0.27 + r() * 0.05), quayY + h * 0.01, h * 0.2, FOLIAGE[season], r, false);
  } else if (setting === 'savanna') {
    // an escarpment on the horizon, golden grass to the foreground, flat-topped acacias, a canvas tent on its deck
    const grass = pick(r, ['#c9a55a', '#d4b26a', '#bf9a4e']);
    body += `<path d="M0 ${f(hz + 2)} L0 ${f(hz - h * 0.03)} L${f(w * (0.15 + r() * 0.1))} ${f(hz - h * (0.05 + r() * 0.03))} L${f(w * 0.45)} ${f(hz - h * (0.08 + r() * 0.03))} L${f(w * 0.6)} ${f(hz - h * 0.03)} L${w} ${f(hz - h * 0.04)} L${w} ${f(hz + 2)} Z" fill="${mix('#7d8aa0', SKIES[tod][1], 0.45)}"/>`;
    body += `<rect y="${f(hz)}" width="${w}" height="${f(h - hz)}" fill="${grass}"/>`;
    for (let k = 0; k < 3; k++) body += `<path d="M0 ${f(hz + h * (0.06 + k * 0.1))} C ${f(w * 0.3)} ${f(hz + h * (0.03 + k * 0.1 + r() * 0.04))}, ${f(w * 0.7)} ${f(hz + h * (0.09 + k * 0.1))}, ${f(w)} ${f(hz + h * (0.05 + k * 0.1))} L${w} ${h} L0 ${h} Z" fill="${mix(grass, '#7a5a2a', 0.08 + k * 0.08)}"/>`;
    body += Array.from({ length: 60 }, () => { const x = w * r(), y = hz + (h - hz) * (0.15 + r() * 0.85); return `<path d="M${f(x)} ${f(y)} l${f(-w * 0.003)} ${f(-h * 0.02)} M${f(x)} ${f(y)} l${f(w * 0.003)} ${f(-h * 0.018)}" stroke="${mix(grass, '#5a4220', 0.3)}" stroke-width="${f(w * 0.0015)}"/>`; }).join('');
    for (let i = 0; i < 4 + Math.floor(r() * 3); i++) { const x = w * r(); if (Math.abs(x - bx) < bs * 0.9) continue; const far = r() < 0.5; body += acacia(x, hz + h * (far ? 0.02 + r() * 0.04 : 0.12 + r() * 0.2), h * (far ? 0.12 + r() * 0.06 : 0.28 + r() * 0.14), far ? '#5d6a3a' : '#4a5a2a', r); }
    body += safariTent(r, bx, hz + h * (0.24 + r() * 0.06), bs, accent);
  } else if (setting === 'japan') {
    // a cone mountain behind (snow on its top), a wooded hillside, a ryokan, a vermilion torii, maples and onsen steam
    const peakX = w * (0.25 + r() * 0.5), cone = mix('#6f7f98', SKIES[tod][1], 0.35);
    body += `<path d="M${f(peakX - w * 0.42)} ${f(hz + 2)} L${f(peakX - w * 0.04)} ${f(hz - h * 0.3)} L${f(peakX + w * 0.04)} ${f(hz - h * 0.3)} L${f(peakX + w * 0.42)} ${f(hz + 2)} Z" fill="${cone}"/>`;
    if (season !== 'summer' || r() < 0.6) body += `<path d="M${f(peakX - w * 0.04)} ${f(hz - h * 0.3)} L${f(peakX + w * 0.04)} ${f(hz - h * 0.3)} L${f(peakX + w * 0.11)} ${f(hz - h * 0.22)} L${f(peakX + w * 0.05)} ${f(hz - h * 0.235)} L${f(peakX)} ${f(hz - h * 0.215)} L${f(peakX - w * 0.06)} ${f(hz - h * 0.235)} L${f(peakX - w * 0.11)} ${f(hz - h * 0.22)} Z" fill="#f4f6f8"/>`;
    body += ridge(r, w, h, hz + h * 0.06, hz - h * 0.08, 3 + Math.floor(r() * 2), mix('#2f4a33', SKIES[tod][1], 0.25), null);
    const moss = season === 'winter' ? '#e7ecef' : mix(GROUND[season], '#3a5a2a', 0.35);
    body += `<rect y="${f(hz + h * 0.05)}" width="${w}" height="${f(h)}" fill="${moss}"/><path d="M${f(w * 0.05)} ${f(h)} C ${f(w * 0.3)} ${f(hz + h * 0.3)}, ${f(w * 0.5)} ${f(hz + h * 0.2)}, ${f(bx)} ${f(hz + h * 0.3)} L${f(bx + w * 0.04)} ${f(hz + h * 0.3)} C ${f(w * 0.55)} ${f(hz + h * 0.25)}, ${f(w * 0.4)} ${f(hz + h * 0.4)}, ${f(w * 0.2)} ${f(h)} Z" fill="#d9d2c2" opacity=".7"/>`;
    const ry = hz + h * (0.3 + r() * 0.05);
    body += ryokan(r, bx, ry, bs, accent);
    for (let k = 0; k < 3; k++) body += `<path d="M${f(bx + bs * (0.3 + k * 0.15))} ${f(ry - bs * 0.1)} q ${f(bs * 0.05)} ${f(-bs * 0.12)} 0 ${f(-bs * 0.24)} q ${f(-bs * 0.05)} ${f(-bs * 0.12)} 0 ${f(-bs * 0.24)}" stroke="#ffffff" stroke-width="${f(bs * 0.03)}" fill="none" opacity=".45" stroke-linecap="round"/>`;
    const tx = bx < w / 2 ? w * (0.72 + r() * 0.15) : w * (0.1 + r() * 0.15);
    body += torii(tx, hz + h * (0.34 + r() * 0.06), h * (0.22 + r() * 0.06));
    const maple = season === 'spring' ? ['#f1b8c8', '#f5c9d6', '#e8a5b8'] : season === 'summer' ? ['#4f7a3a', '#c0392b', '#5d8a43'] : season === 'winter' ? ['#8a3a2a', '#6f7d74'] : ['#c0392b', '#d35400', '#e67e22'];
    for (let i = 0; i < 9; i++) { const x = w * r(); if (Math.abs(x - bx) < bs * 0.8 || Math.abs(x - tx) < h * 0.12) continue; body += `<g class="maple">${leafy(x, hz + h * (0.3 + r() * 0.3), h * (0.18 + r() * 0.1), maple, r, false)}</g>`; }
  } else if (setting === 'eurocity') {
    // a street of stone townhouses (the hotel among them, with an awning), plane trees, lamps and the pavement
    const street = hz + h * 0.2;
    let x = -w * 0.02, hotelAt = null;
    while (x < w) { const bw = w * (0.15 + r() * 0.05), bh = h * (0.4 + r() * 0.12); const isHotel = hotelAt == null && x + bw > bx; if (isHotel) hotelAt = x; body += townhouse(r, x, street, bw, bh, accent, isHotel); x += bw + w * 0.004; }
    body += `<rect y="${f(street)}" width="${w}" height="${f(h * 0.05)}" fill="#cfc8ba"/><rect y="${f(street + h * 0.05)}" width="${w}" height="${f(h)}" fill="${season === 'winter' ? '#c9ced3' : '#6a6e75'}"/>`;
    for (let k = 0; k < 4; k++) { const lx = w * (0.08 + k * 0.28 + r() * 0.04); body += `<rect x="${f(lx)}" y="${f(street - h * 0.1)}" width="${f(w * 0.004)}" height="${f(h * 0.12)}" fill="#22262c"/><rect x="${f(lx - w * 0.005)}" y="${f(street - h * 0.115)}" width="${f(w * 0.014)}" height="${f(h * 0.02)}" fill="#ffe3a8"/>`; }
    if (season !== 'winter') for (let k = 0; k < 3; k++) { const tx = w * (0.15 + k * 0.33 + r() * 0.05); if (hotelAt != null && Math.abs(tx - bx) < w * 0.08) continue; body += leafy(tx, street + h * 0.04, h * 0.22, FOLIAGE[season], r, false); }
  } else if (setting === 'vineyard') {
    // mountains behind, rows of vines down the slope, a white Cape-Dutch gabled house, a few oaks or cypresses
    const far = mix('#6a7d8f', SKIES[tod][1], 0.4), mid = mix('#4f6a4a', SKIES[tod][1], 0.2);
    body += ridge(r, w, h, hz + h * 0.02, h * (0.16 + r() * 0.1), 2 + Math.floor(r() * 2), far, null);
    body += `<path d="M0 ${f(hz + h * 0.04)} C ${f(w * 0.3)} ${f(hz - h * 0.03)}, ${f(w * 0.6)} ${f(hz + h * 0.05)}, ${f(w)} ${f(hz)} L${w} ${f(hz + h * 0.1)} L0 ${f(hz + h * 0.1)} Z" fill="${mid}"/>`;
    const soil = season === 'winter' ? '#8a7560' : season === 'autumn' ? '#9a7044' : '#8b6d47';
    const leaf = season === 'autumn' ? pick(r, ['#b5652b', '#c98a2e', '#a34a2a']) : season === 'winter' ? '#6b5a48' : pick(r, ['#4f7a35', '#5d8a3a', '#46702f']);
    body += vineRows(r, w, h, hz + h * 0.07, h, soil, leaf);
    const hy = hz + h * (0.16 + r() * 0.05);
    body += `<rect x="${f(bx - bs * 1.1)}" y="${f(hy - bs * 0.05)}" width="${f(bs * 2.2)}" height="${f(bs * 0.12)}" fill="${mix(GROUND[season === 'winter' ? 'autumn' : season], '#3a4a2a', 0.2)}"/>`;
    body += capeDutch(r, bx, hy, bs * 0.85, accent);
    for (let i = 0; i < 3; i++) { const x = bx + (i % 2 ? 1 : -1) * bs * (1.05 + i * 0.12); body += i === 1 ? cypress(x, hy + h * 0.01, h * 0.16, '#24402e') : leafy(x, hy + h * 0.01, h * 0.14, FOLIAGE[season], r, season === 'winter'); }
  } else if (setting === 'fjord') {
    // two steep cliff walls falling into deep water, snow on the tops, a waterfall, a timber hotel on a green ledge
    const water = mix('#1f4a5e', SKIES[tod][1], 0.25), cliff = mix('#4a5560', SKIES[tod][0], 0.2), cliff2 = mix('#5d6a72', SKIES[tod][1], 0.3);
    const wy = hz + h * 0.06;
    defs.push(`<linearGradient id="${id}fj" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${mix(water, SKIES[tod][2], 0.35)}"/><stop offset="1" stop-color="${mix(water, '#000000', 0.35)}"/></linearGradient>`);
    body += `<path class="cliff" d="M${f(w * 0.3)} ${f(wy)} L${f(w * 0.42)} ${f(h * 0.2)} L${f(w * 0.55)} ${f(h * 0.16)} L${f(w * 0.68)} ${f(wy)} Z" fill="${cliff2}"/>`;
    body += `<rect class="water" y="${f(wy)}" width="${w}" height="${f(h - wy)}" fill="url(#${id}fj)"/>`;
    for (let k = 0; k < 18; k++) body += `<rect x="${f(w * (0.25 + r() * 0.5))}" y="${f(wy + (h - wy) * r() ** 1.4)}" width="${f(w * (0.02 + r() * 0.06))}" height="${f(2 + r() * 2)}" fill="#e8f2f6" opacity="${f(0.1 + r() * 0.25)}"/>`;
    const left = `M0 ${f(h)} L0 ${f(h * (0.05 + r() * 0.08))} L${f(w * 0.12)} ${f(h * (0.08 + r() * 0.06))} L${f(w * 0.22)} ${f(h * 0.2)} L${f(w * 0.3)} ${f(wy - h * 0.06)} L${f(w * 0.34)} ${f(h)} Z`;
    const right = `M${w} ${f(h)} L${w} ${f(h * (0.04 + r() * 0.08))} L${f(w * 0.86)} ${f(h * (0.1 + r() * 0.05))} L${f(w * 0.76)} ${f(h * 0.22)} L${f(w * 0.69)} ${f(wy - h * 0.05)} L${f(w * 0.65)} ${f(h)} Z`;
    body += `<path class="cliff" d="${left}" fill="${cliff}"/><path class="cliff" d="${right}" fill="${mix(cliff, '#000000', 0.12)}"/>`;
    body += `<path d="M0 ${f(h * 0.05)} L${f(w * 0.12)} ${f(h * 0.08)} L${f(w * 0.16)} ${f(h * 0.12)} L${f(w * 0.06)} ${f(h * 0.11)} L0 ${f(h * 0.13)} Z" fill="#f4f7fa" opacity=".9"/><path d="M${w} ${f(h * 0.05)} L${f(w * 0.86)} ${f(h * 0.1)} L${f(w * 0.83)} ${f(h * 0.14)} L${f(w * 0.93)} ${f(h * 0.12)} L${w} ${f(h * 0.14)} Z" fill="#f4f7fa" opacity=".9"/>`;
    const fx = w * (0.76 + r() * 0.04);
    body += `<path class="waterfall" d="M${f(fx)} ${f(h * 0.24)} C ${f(fx - w * 0.01)} ${f(h * 0.4)}, ${f(fx + w * 0.012)} ${f(h * 0.5)}, ${f(fx - w * 0.004)} ${f(wy)}" stroke="#f2f7fa" stroke-width="${f(w * 0.006)}" fill="none" opacity=".85"/>`;
    // the hotel on a green ledge on the near shore, pines beside it
    const lx = mirror ? w * 0.2 : w * 0.8, ly = wy + h * (0.16 + r() * 0.05);
    body += `<path d="M${f(lx - w * 0.2)} ${f(h)} L${f(lx - w * 0.16)} ${f(ly)} L${f(lx + w * 0.16)} ${f(ly - h * 0.01)} L${f(lx + w * 0.2)} ${f(h)} Z" fill="${season === 'winter' ? '#dfe6ec' : mix(GROUND[season], '#2e4a2e', 0.35)}"/>`;
    body += timberHotel(r, lx, ly + h * 0.005, bs * 0.75, accent);
    for (let i = 0; i < 4; i++) body += pine(lx + (i < 2 ? -1 : 1) * w * (0.08 + (i % 2) * 0.04), ly + h * 0.02, h * (0.1 + r() * 0.05), '#24402e', snow);
  } else if (setting === 'gulf') {
    // a turquoise sea, a pale beach, a low modern resort with palms, glass towers and a sail-shaped tower behind, a dhow
    const sky2 = SKIES[tod][2], base = hz, tint = mix('#8fa9bd', sky2, 0.35);
    let x = w * 0.02;
    while (x < w * 0.98) { const tw = w * (0.025 + r() * 0.035), th = h * (0.14 + r() * 0.3); body += tower(r, x + tw / 2, base, tw, th, mix(tint, '#2a3a4a', r() * 0.35), r() < 0.2 ? 'spire' : 'slab'); x += tw + w * (0.01 + r() * 0.04); }
    body += tower(r, mirror ? w * 0.78 : w * 0.15, base + h * 0.01, w * 0.04, h * 0.3, '#c9d6de', 'sail');
    const seaTop = mix('#2fa5b5', sky2, 0.2), seaBot = '#0f5e74';
    defs.push(`<linearGradient id="${id}gs" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${seaTop}"/><stop offset="1" stop-color="${seaBot}"/></linearGradient>`);
    body += `<rect class="sea" y="${f(base)}" width="${w}" height="${f(h * 0.2)}" fill="url(#${id}gs)"/>`;
    const sand = pick(r, ['#efdcb4', '#f2e2c0', '#e9d3a6']), by = base + h * 0.17;
    body += `<path class="beach" d="M0 ${f(by)} C ${f(w * 0.3)} ${f(by - h * 0.03)}, ${f(w * 0.7)} ${f(by + h * 0.02)}, ${f(w)} ${f(by - h * 0.02)} L${w} ${h} L0 ${h} Z" fill="${sand}"/>`;
    body += `<path class="dunes" d="M0 ${f(h)} L0 ${f(h * 0.9)} Q ${f(w * 0.15)} ${f(h * 0.84)} ${f(w * 0.3)} ${f(h * 0.92)} Q ${f(w * 0.42)} ${f(h * 0.96)} ${f(w * 0.5)} ${f(h)} Z" fill="${mix(sand, '#c9925a', 0.35)}"/>`;
    body += dhow(mirror ? w * 0.35 : w * 0.62, base + h * 0.09, h * 0.12);
    // the resort: long white blocks with deep balconies, the brand accent in the shade sails
    const rw = bs * 2, rh = bs * 0.35, ry = by + h * 0.12;
    body += `<rect x="${f(bx - rw / 2)}" y="${f(ry - rh)}" width="${f(rw)}" height="${f(rh)}" fill="#f6f3ec"/><rect x="${f(bx - rw * 0.3)}" y="${f(ry - rh * 1.7)}" width="${f(rw * 0.6)}" height="${f(rh * 0.7)}" fill="#efeae0"/>`;
    body += windowsGrid(r, bx - rw / 2, ry - rh, rw, rh, Math.round(rw / (bs * 0.16)), 2, '#bfe3ea', '#5a7a86', 0.6);
    for (let k = 0; k < 3; k++) body += `<path d="M${f(bx - rw * 0.45 + k * rw * 0.35)} ${f(ry + h * 0.01)} l${f(rw * 0.12)} ${f(-h * 0.035)} l${f(rw * 0.05)} ${f(h * 0.035)} Z" fill="${accent || '#c9a24a'}" opacity=".9"/>`;
    for (let i = 0; i < 5; i++) { const px = bx + (i % 2 ? 1 : -1) * rw * (0.55 + i * 0.06); body += datePalm(px, ry + h * 0.02, h * (0.16 + r() * 0.05), r); }
  } else if (setting === 'shore') {
    // a coast outside the Mediterranean: the sea, a pale beach with dune grass, a shingled timber house, pines and
    // broad-leaved trees (never cypresses or a terracotta roof)
    const seaTop = mix('#3e6a86', SKIES[tod][2], 0.25), seaBot = '#1a3242';
    defs.push(`<linearGradient id="${id}sea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${seaTop}"/><stop offset="1" stop-color="${seaBot}"/></linearGradient>`);
    body += `<rect class="sea" y="${f(hz)}" width="${w}" height="${f(h - hz)}" fill="url(#${id}sea)"/>`;
    body += Array.from({ length: 20 + Math.floor(r() * 16) }, () => `<rect x="${f(w * r())}" y="${f(hz + (h - hz) * 0.4 * r() ** 1.5)}" width="${f(w * (0.02 + r() * 0.06))}" height="${f(2 + r() * 2)}" fill="#e8f2f6" opacity="${f(0.1 + r() * 0.25)}"/>`).join('');
    const sand = pick(r, ['#e7dcc2', '#ddd0b2', '#efe6d0']), by = hz + h * (0.18 + r() * 0.06);
    body += `<path class="beach" d="M0 ${f(by)} C ${f(w * 0.3)} ${f(by - h * 0.04)}, ${f(w * 0.7)} ${f(by + h * 0.03)}, ${f(w)} ${f(by - h * 0.02)} L${w} ${h} L0 ${h} Z" fill="${sand}"/>`;
    for (let i = 0; i < 40; i++) { const gx = w * r(), gy = by + h * (0.06 + r() * 0.3); body += `<path class="dune-grass" d="M${f(gx)} ${f(gy)} l${f((r() - 0.5) * w * 0.01)} ${f(-h * (0.03 + r() * 0.03))}" stroke="${pick(r, ['#9a9a5a', '#a8a46a', '#7f8a4a'])}" stroke-width="${f(w * 0.0018)}" stroke-linecap="round"/>`; }
    const hy = by + h * (0.16 + r() * 0.04);
    body += beachHouse(r, bx, hy, bs * 0.85, accent);
    for (let i = 0; i < 4; i++) { const x = bx + (i % 2 ? 1 : -1) * bs * (0.95 + i * 0.12); body += i % 2 ? pine(x, hy + h * 0.01, h * (0.14 + r() * 0.06), '#2f4a3a', null) : leafy(x, hy + h * 0.01, h * 0.13, FOLIAGE[season], r, season === 'winter'); }
  } else if (setting === 'tropical') {
    // jungle hills behind; rice terraces in South-East Asia, else a turquoise lagoon and a palm beach; a thatched villa
    const terraces = SE_ASIA.has(cc) && r() < 0.8;
    for (let k = 0; k < 2; k++) {
      const y0 = hz - h * (0.06 + r() * 0.1) + k * h * 0.05, col = mix(k === 0 ? '#3f6a4a' : '#2a5a34', SKIES[tod][1], 0.35 - k * 0.2);
      body += `<path class="jungle" d="M0 ${f(hz + h * 0.04)} L0 ${f(y0 + h * 0.04)} C ${f(w * 0.2)} ${f(y0 - h * 0.08)}, ${f(w * 0.35)} ${f(y0 + h * 0.02)}, ${f(w * 0.5)} ${f(y0 - h * 0.04)} C ${f(w * 0.68)} ${f(y0 - h * 0.1)}, ${f(w * 0.82)} ${f(y0 + h * 0.04)}, ${f(w)} ${f(y0 - h * 0.02)} L${w} ${f(hz + h * 0.04)} Z" fill="${col}"/>`;
      for (let i = 0; i < 14; i++) body += `<circle cx="${f(w * r())}" cy="${f(y0 + h * (0.02 + r() * 0.04))}" r="${f(h * (0.02 + r() * 0.025))}" fill="${mix(col, '#000000', 0.1 + r() * 0.1)}"/>`;
    }
    let gy = hz + h * 0.04;
    if (terraces) {
      const greens = season === 'autumn' ? ['#b8a24a', '#c9b45a', '#a8923e'] : ['#7fb04a', '#94c25a', '#6a9e3e', '#a8cc6a'];
      for (let k = 0; k < 9; k++) {
        const y = gy + (h - gy) * (k / 9) ** 0.9, y2 = gy + (h - gy) * ((k + 1) / 9) ** 0.9, wob = h * 0.03 * (r() - 0.5);
        body += `<path class="rice-terrace" d="M0 ${f(y)} C ${f(w * 0.3)} ${f(y - h * 0.03 + wob)}, ${f(w * 0.65)} ${f(y + h * 0.025)}, ${f(w)} ${f(y - h * 0.01)} L${w} ${f(y2)} L0 ${f(y2)} Z" fill="${greens[k % greens.length]}"/><path d="M0 ${f(y)} C ${f(w * 0.3)} ${f(y - h * 0.03 + wob)}, ${f(w * 0.65)} ${f(y + h * 0.025)}, ${f(w)} ${f(y - h * 0.01)}" stroke="#d9e8b0" stroke-opacity=".55" stroke-width="${f(h * 0.004)}" fill="none"/>`;
      }
    } else {
      const lag = mix('#38b6c0', SKIES[tod][2], 0.2);
      defs.push(`<linearGradient id="${id}lag" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${lag}"/><stop offset="1" stop-color="#1b8a9e"/></linearGradient>`);
      body += `<rect class="lagoon" y="${f(gy)}" width="${w}" height="${f(h * 0.2)}" fill="url(#${id}lag)"/>`;
      gy += h * 0.16;
      body += `<path class="beach" d="M0 ${f(gy)} C ${f(w * 0.3)} ${f(gy - h * 0.03)}, ${f(w * 0.7)} ${f(gy + h * 0.02)}, ${f(w)} ${f(gy - h * 0.02)} L${w} ${h} L0 ${h} Z" fill="${pick(r, ['#f3e7c9', '#f6edd6', '#efe0bc'])}"/>`;
    }
    const vy = Math.min(gy + h * (terraces ? 0.2 + r() * 0.06 : 0.08 + r() * 0.04), h * 0.92);
    body += thatchedVilla(r, bx, vy, bs * 0.85, accent);
    for (let i = 0; i < 5 + Math.floor(r() * 3); i++) { const x = (i % 2 ? bx + bs * (0.8 + i * 0.12) : bx - bs * (0.8 + i * 0.12)); body += coconutPalm(x, vy + h * (0.02 + r() * 0.08), h * (0.26 + r() * 0.12), r); }
  } else if (setting === 'heritage') {
    // an old riverside town at golden hour: a row of ochre houses with tiled roofs along the far bank, silk lanterns on
    // cords across the lane, a river with wooden boats and the lantern light on the water; the hotel is the biggest house
    const bank = hz + h * 0.04, lanternCols = ['#d8322a', '#e8572a', '#f2a22a', '#e63a3a', '#f5b53a'];
    const riverTop = mix('#4f8a86', SKIES[tod][2], 0.28), riverBot = mix('#243f40', SKIES[tod][0], 0.2);
    defs.push(`<linearGradient id="${id}rv" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${riverTop}"/><stop offset="1" stop-color="${riverBot}"/></linearGradient>`);
    for (let i = 0; i < 3; i++) { const tx = w * (0.08 + i * 0.4 + r() * 0.12); body += SE_ASIA.has(cc) ? coconutPalm(tx, bank - h * 0.02, h * (0.3 + r() * 0.1), r) : leafy(tx, bank - h * 0.01, h * 0.26, FOLIAGE[season], r, season === 'winter'); }
    let x = -w * 0.02;
    while (x < w) {
      const bw = w * (0.075 + r() * 0.055), bh = h * (0.17 + r() * 0.1);
      if (Math.abs(x + bw / 2 - bx) > bs * 0.85) body += rowHouse(r, x, bank, bw, bh, accent, false);
      x += bw + w * 0.003;
    }
    body += rowHouse(r, bx - bs * 0.62, bank + h * 0.02, bs * 1.24, bs * 0.78, accent, true);
    // two strings of lanterns across the lane, one low over the hotel's eaves
    for (let k = 0; k < 2; k++) {
      const y0 = bank - h * (0.22 + k * 0.1) + (r() - 0.5) * h * 0.02, y1 = bank - h * (0.2 + k * 0.08) + (r() - 0.5) * h * 0.02, sag = h * (0.05 + r() * 0.03);
      const P = [[w * (-0.02 + k * 0.03), y0], [w * 0.5, (y0 + y1) / 2 + sag * 2], [w * (1.02 - k * 0.04), y1]];
      body += `<path d="M${f(P[0][0])} ${f(P[0][1])} Q ${f(P[1][0])} ${f(P[1][1])} ${f(P[2][0])} ${f(P[2][1])}" stroke="#2a1f18" stroke-width="${f(h * 0.003)}" fill="none" opacity=".7"/>`;
      const n = 8 + Math.floor(r() * 4);
      for (let i = 1; i <= n; i++) { const t = i / (n + 1), px = (1 - t) * (1 - t) * P[0][0] + 2 * (1 - t) * t * P[1][0] + t * t * P[2][0], py = (1 - t) * (1 - t) * P[0][1] + 2 * (1 - t) * t * P[1][1] + t * t * P[2][1]; body += paperLantern(px, py + h * 0.03, h * (0.026 + r() * 0.012), pick(r, lanternCols)); }
    }
    for (let i = 0; i < 3; i++) body += paperLantern(bx - bs * 0.45 + i * bs * 0.45, bank + h * 0.02 - bs * 0.45, h * 0.024, pick(r, lanternCols));
    // the river, the lantern light and the houses mirrored in it, then the boats
    const ry = bank + h * 0.03;
    body += `<rect class="river" y="${f(ry)}" width="${w}" height="${f(h - ry)}" fill="url(#${id}rv)"/>`;
    for (let i = 0; i < 26; i++) body += `<rect class="reflection" x="${f(w * r())}" y="${f(ry + (h - ry) * 0.05 * r() + h * 0.01)}" width="${f(w * (0.002 + r() * 0.004))}" height="${f(h * (0.04 + r() * 0.12))}" fill="${pick(r, lanternCols)}" opacity="${f(0.15 + r() * 0.3)}"/>`;
    body += Array.from({ length: 18 }, () => `<rect x="${f(w * r())}" y="${f(ry + (h - ry) * (0.1 + 0.85 * r() ** 1.3))}" width="${f(w * (0.02 + r() * 0.06))}" height="${f(2 + r() * 2)}" fill="#e8f2f6" opacity="${f(0.08 + r() * 0.2)}"/>`).join('');
    for (let i = 0; i < 3; i++) { const t = (i + 0.4 + r() * 0.3) / 3.2, by = ry + (h - ry) * (0.12 + t * 0.7), bs2 = h * (0.16 + t * 0.2); body += woodenBoat(r, w * (0.1 + ((i * 0.37 + r() * 0.2) % 0.8)), by, bs2, i !== 1); }
  } else if (setting === 'volcanic') {
    // a lava field under a steaming cone, a milky-blue geothermal pool, a turf-roofed hotel; the aurora on dark evenings
    const aurora = season === 'winter' ? r() < 0.75 : r() < 0.3;
    if (aurora) {
      defs.push(`<linearGradient id="${id}night" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#070b1e"/><stop offset=".7" stop-color="#13234a"/><stop offset="1" stop-color="#2a3d63"/></linearGradient>`);
      body = `<rect width="${w}" height="${h}" fill="url(#${id}night)"/>`;
      for (let i = 0; i < 60; i++) body += `<circle cx="${f(w * r())}" cy="${f(hz * r() * 0.9)}" r="${f(1 + r() * 1.6)}" fill="#ffffff" opacity="${f(0.4 + r() * 0.5)}"/>`;
      for (let k = 0; k < 3; k++) { const y0 = h * (0.12 + k * 0.07 + r() * 0.05); body += `<path class="aurora" d="M${f(-w * 0.05)} ${f(y0 + h * 0.1)} C ${f(w * 0.25)} ${f(y0 - h * 0.08)}, ${f(w * 0.55)} ${f(y0 + h * 0.14)}, ${f(w * 1.05)} ${f(y0 - h * 0.02)}" stroke="${pick(r, ['#5ef2a0', '#48d9b0', '#7cf0c0'])}" stroke-width="${f(h * (0.04 + r() * 0.05))}" fill="none" opacity="${f(0.25 + r() * 0.2)}" stroke-linecap="round"/>`; }
    }
    const cone = mix('#3a3634', aurora ? '#13234a' : SKIES[tod][1], 0.35), cx0 = w * (mirror ? 0.68 : 0.32), cw = w * (0.32 + r() * 0.12), ch = h * (0.2 + r() * 0.1);
    body += `<path class="volcano" d="M${f(cx0 - cw / 2)} ${f(hz + h * 0.03)} L${f(cx0 - cw * 0.08)} ${f(hz - ch)} L${f(cx0 + cw * 0.08)} ${f(hz - ch)} L${f(cx0 + cw / 2)} ${f(hz + h * 0.03)} Z" fill="${cone}"/>`;
    if (season === 'winter') body += `<path d="M${f(cx0 - cw * 0.17)} ${f(hz - ch * 0.62)} L${f(cx0 - cw * 0.08)} ${f(hz - ch)} L${f(cx0 + cw * 0.08)} ${f(hz - ch)} L${f(cx0 + cw * 0.17)} ${f(hz - ch * 0.62)} Z" fill="#eef2f6" opacity=".9"/>`;
    body += steam(r, cx0, hz - ch - h * 0.02, h * 0.18, aurora ? 0.25 : 0.55);
    const lava = season === 'winter' ? '#cfd6dc' : pick(r, ['#2e2b2a', '#35302c', '#2a2826']);
    body += `<path class="lava-field" d="M0 ${f(hz + h * 0.02)} C ${f(w * 0.3)} ${f(hz - h * 0.01)}, ${f(w * 0.6)} ${f(hz + h * 0.05)}, ${f(w)} ${f(hz + h * 0.01)} L${w} ${h} L0 ${h} Z" fill="${lava}"/>`;
    for (let i = 0; i < 26; i++) body += `<ellipse cx="${f(w * r())}" cy="${f(hz + h * (0.06 + r() * 0.4))}" rx="${f(w * (0.02 + r() * 0.05))}" ry="${f(h * (0.008 + r() * 0.015))}" fill="${season === 'winter' ? '#b9c2ca' : pick(r, ['#5f7a4a', '#4a4440', '#6a7f52', '#3e3a37'])}" opacity=".85"/>`;
    const py = hz + h * (0.3 + r() * 0.08), pw = w * (0.3 + r() * 0.12), px = mirror ? w * 0.68 : w * 0.32;
    body += `<ellipse class="geothermal-pool" cx="${f(px)}" cy="${f(py)}" rx="${f(pw / 2)}" ry="${f(h * 0.06)}" fill="${pick(r, ['#8fd3d6', '#9ad8da', '#7ccbd1'])}"/><ellipse cx="${f(px)}" cy="${f(py - h * 0.01)}" rx="${f(pw * 0.42)}" ry="${f(h * 0.035)}" fill="#ffffff" opacity=".18"/>`;
    for (let k = 0; k < 3; k++) body += steam(r, px + (k - 1) * pw * 0.3, py - h * 0.03, h * 0.08, 0.35);
    for (let k = 0; k < 2; k++) body += steam(r, w * r(), hz + h * (0.06 + r() * 0.08), h * 0.06, 0.4);
    body += turfHotel(r, bx, hz + h * (0.16 + r() * 0.04), bs * 0.7, accent);
  } else if (setting === 'texture') {
    // a place we cannot draw truthfully: soft plaster light and arches, no skyline, no landmark
    const base = pick(r, ['#e9dfcf', '#e4e0d8', '#efe6d8', '#dfe4e0']), tone = accent || pick(r, ['#b98a5a', '#7a8a7a', '#9a7a6a', '#6a7a8a']);
    body = `<rect width="${w}" height="${h}" fill="${base}"/>`;
    for (let k = 0; k < 5; k++) { const ax = w * (0.1 + k * 0.2 + (r() - 0.5) * 0.05), aw = w * (0.12 + r() * 0.05), ay = h * (0.25 + r() * 0.15); body += `<path d="M${f(ax - aw / 2)} ${f(h)} L${f(ax - aw / 2)} ${f(ay + aw / 2)} A ${f(aw / 2)} ${f(aw / 2)} 0 0 1 ${f(ax + aw / 2)} ${f(ay + aw / 2)} L${f(ax + aw / 2)} ${f(h)} Z" fill="${mix(base, tone, 0.12 + r() * 0.12)}"/>`; }
    body += `<rect y="${f(h * 0.82)}" width="${w}" height="${f(h * 0.18)}" fill="${mix(base, tone, 0.3)}"/>`;
    body += `<path d="M0 0 L${f(w * 0.45)} 0 L${f(w * 0.75)} ${h} L${f(w * 0.3)} ${h} Z" fill="#fffaf0" opacity=".18"/>`;
  } else { // city
    const base = hz + h * 0.12;
    for (let k = 0; k < 2; k++) {
      let x = -w * 0.02;
      const col = mix(k === 0 ? '#7a8597' : '#4a5263', SKIES[tod][1], k === 0 ? 0.45 : 0.15);
      while (x < w) {
        const bw = w * (0.05 + r() * 0.07), bh = h * (k === 0 ? 0.25 + r() * 0.25 : 0.18 + r() * 0.3);
        body += `<rect x="${f(x)}" y="${f(base - bh + k * h * 0.06)}" width="${f(bw)}" height="${f(bh + 4)}" fill="${col}"/>`;
        if (r() < 0.25) body += `<path d="M${f(x)} ${f(base - bh + k * h * 0.06)} L${f(x + bw / 2)} ${f(base - bh + k * h * 0.06 - bw * 0.5)} L${f(x + bw)} ${f(base - bh + k * h * 0.06)} Z" fill="${mix(col, '#000000', 0.2)}"/>`;
        if (k === 1) body += windowsGrid(r, x, base - bh + k * h * 0.06 + h * 0.02, bw, bh - h * 0.03, Math.max(2, Math.round(bw / (w * 0.018))), Math.max(3, Math.round(bh / (h * 0.045))), tod === 'dusk' || tod === 'dawn' ? '#ffd58a' : '#cfe0ea', mix(col, '#000000', 0.25), tod === 'dusk' ? 0.55 : 0.35);
        x += bw + w * (0.004 + r() * 0.01);
      }
    }
    body += `<rect y="${f(base + h * 0.06)}" width="${w}" height="${f(h)}" fill="${season === 'winter' ? '#d8dde2' : '#59606b'}"/><rect y="${f(base + h * 0.2)}" width="${w}" height="${f(h * 0.012)}" fill="#e8e2d4" opacity=".6"/>`;
    // the hotel: a taller townhouse with an awning in the brand accent
    const tw = bs * 0.9, th = bs * 1.5, ty = base + h * 0.08;
    const wall = pick(r, ['#e6d6bd', '#d9c3a5', '#efe4d2', '#c9b39a']);
    body += `<rect x="${f(bx - tw / 2)}" y="${f(ty - th)}" width="${f(tw)}" height="${f(th)}" fill="${wall}"/>${windowsGrid(r, bx - tw / 2, ty - th + h * 0.02, tw, th * 0.72, 4, 4, '#ffd89a', '#3d4654', 0.5)}<rect x="${f(bx - tw / 2 - h * 0.01)}" y="${f(ty - th * 0.22)}" width="${f(tw + h * 0.02)}" height="${f(h * 0.035)}" fill="${accent || '#7a5a22'}"/>`;
    for (let i = 0; i < 4; i++) { const x = w * (0.05 + i * 0.3 + r() * 0.05); body += `<rect x="${f(x)}" y="${f(base + h * 0.02)}" width="${f(w * 0.004)}" height="${f(h * 0.12)}" fill="#2a2e36"/><circle cx="${f(x + w * 0.002)}" cy="${f(base + h * 0.02)}" r="${f(w * 0.007)}" fill="#ffe3a8"/>`; }
    if (season !== 'winter') for (let i = 0; i < 3; i++) { const x = w * r(); if (Math.abs(x - bx) < tw) continue; body += leafy(x, base + h * 0.14, h * 0.16, FOLIAGE[season], r, false); }
  }
  return { defs: defs.join(''), body };
}

// ── clinics ────────────────────────────────────────────────────────────────────────────────────────────────────────
function clinicScene(setting, { r, w, h, season, id, accent }) {
  const tod = pick(r, ['morning', 'noon', 'golden', 'overcast']), hz = h * (0.58 + r() * 0.08);
  const acc = accent || pick(r, ['#1f6f66', '#2b5f8a', '#6a4c8a', '#a2533a']);
  let body = `<rect width="${w}" height="${h}" fill="url(#${id}sky)"/>${sun(r, w, h, hz, tod)}${clouds(r, w, hz, 2 + Math.floor(r() * 3))}`;
  const cross = (x, y, s) => `<rect x="${f(x - s * 0.5)}" y="${f(y - s * 0.5)}" width="${f(s)}" height="${f(s)}" rx="${f(s * 0.12)}" fill="${acc}"/><rect x="${f(x - s * 0.12)}" y="${f(y - s * 0.34)}" width="${f(s * 0.24)}" height="${f(s * 0.68)}" fill="#ffffff"/><rect x="${f(x - s * 0.34)}" y="${f(y - s * 0.12)}" width="${f(s * 0.68)}" height="${f(s * 0.24)}" fill="#ffffff"/>`;
  if (setting === 'urban-clinic') {
    body += `<rect y="${f(hz)}" width="${w}" height="${f(h - hz)}" fill="#8d9096"/><rect y="${f(hz + h * 0.1)}" width="${w}" height="${f(h)}" fill="#5c6068"/>`;
    for (let i = 0; i < 8; i++) body += `<rect x="${f(w * (0.05 + i * 0.12))}" y="${f(hz + h * 0.18)}" width="${f(w * 0.06)}" height="${f(h * 0.015)}" fill="#e9e6dc"/>`;
    let x = -w * 0.02; const mid = w * (0.3 + r() * 0.35), cw = w * (0.26 + r() * 0.12);
    while (x < w) {
      const bw = w * (0.09 + r() * 0.08), bh = h * (0.32 + r() * 0.3);
      if (x + bw > mid - cw / 2 && x < mid + cw / 2) { x = mid + cw / 2 + w * 0.006; continue; }
      const col = pick(r, ['#b9a48c', '#a6b0bb', '#c7b8a6', '#8f9aa6', '#d3c2a8']);
      body += `<rect x="${f(x)}" y="${f(hz - bh)}" width="${f(bw)}" height="${f(bh + 2)}" fill="${col}"/>${windowsGrid(r, x, hz - bh + h * 0.02, bw, bh - h * 0.05, 3, Math.max(3, Math.round(bh / (h * 0.07))), '#dfeaf0', mix(col, '#000000', 0.3), 0.3)}`;
      x += bw + w * 0.006;
    }
    const chh = h * (0.4 + r() * 0.15), glass = pick(r, ['#9ec4d6', '#a8c9cf', '#b5cbe0']);
    body += `<rect x="${f(mid - cw / 2)}" y="${f(hz - chh)}" width="${f(cw)}" height="${f(chh + 2)}" fill="#eef0f0"/>`;
    const bands = 3 + Math.floor(r() * 3);
    for (let k = 0; k < bands; k++) body += `<rect x="${f(mid - cw / 2 + cw * 0.04)}" y="${f(hz - chh + h * 0.04 + k * (chh * 0.7 / bands))}" width="${f(cw * 0.92)}" height="${f(chh * 0.7 / bands - h * 0.012)}" fill="${glass}"/>`;
    body += `<rect x="${f(mid - cw / 2)}" y="${f(hz - h * 0.09)}" width="${f(cw)}" height="${f(h * 0.03)}" fill="${acc}"/><rect x="${f(mid - cw * 0.12)}" y="${f(hz - h * 0.06)}" width="${f(cw * 0.24)}" height="${f(h * 0.06)}" fill="#cfe3ea"/>${cross(mid + cw * 0.36, hz - chh + h * 0.05, h * 0.05)}`;
    for (let i = 0; i < 3; i++) { const tx = w * (0.1 + i * 0.4 + r() * 0.06); body += `<rect x="${f(tx - w * 0.015)}" y="${f(hz + h * 0.01)}" width="${f(w * 0.03)}" height="${f(h * 0.03)}" fill="#7a6a58"/>${leafy(tx, hz + h * 0.02, h * 0.14, FOLIAGE[season], r, season === 'winter')}`; }
  } else { // suburban clinic (also used for desert clinics, with sand instead of lawn)
    const desert = setting === 'desert';
    const lawn = desert ? '#d6b07c' : season === 'winter' ? '#e7ecef' : GROUND[season];
    body += `<rect y="${f(hz)}" width="${w}" height="${f(h - hz)}" fill="${lawn}"/><rect y="${f(hz + h * 0.14)}" width="${w}" height="${f(h)}" fill="#8f939a"/>`;
    for (let i = 0; i < 9; i++) body += `<rect x="${f(w * (0.04 + i * 0.11))}" y="${f(hz + h * 0.16)}" width="${f(w * 0.006)}" height="${f(h * 0.1)}" fill="#f2f0ea"/>`;
    const cw = w * (0.45 + r() * 0.2), cx = w * (0.35 + r() * 0.3), chh = h * (0.16 + r() * 0.08);
    const wall = desert ? pick(r, ['#e2b98c', '#d9a77a']) : pick(r, ['#f1ede4', '#e6e0d2', '#d8d2c4', '#ebe4da']);
    const roof = pick(r, ['#5a6470', '#6b5a4e', '#4f5b55']);
    body += `<rect x="${f(cx - cw / 2)}" y="${f(hz - chh)}" width="${f(cw)}" height="${f(chh + 2)}" fill="${wall}"/><rect x="${f(cx - cw / 2 - w * 0.01)}" y="${f(hz - chh - h * 0.03)}" width="${f(cw + w * 0.02)}" height="${f(h * 0.035)}" fill="${roof}"/>`;
    body += windowsGrid(r, cx - cw / 2, hz - chh + h * 0.03, cw, chh * 0.6, Math.round(cw / (w * 0.06)), 1, '#bcd7e2', '#93b3c2', 0.5);
    const ex = cx + (r() - 0.5) * cw * 0.5;
    body += `<path d="M${f(ex - w * 0.06)} ${f(hz - chh * 0.55)} L${f(ex + w * 0.06)} ${f(hz - chh * 0.55)} L${f(ex + w * 0.07)} ${f(hz - chh * 0.45)} L${f(ex - w * 0.07)} ${f(hz - chh * 0.45)} Z" fill="${acc}"/><rect x="${f(ex - w * 0.025)}" y="${f(hz - chh * 0.45)}" width="${f(w * 0.05)}" height="${f(chh * 0.45)}" fill="#d5e6ec"/>${cross(cx - cw / 2 + w * 0.05, hz - chh + h * 0.05, h * 0.04)}`;
    for (let i = 0; i < 4 + Math.floor(r() * 3); i++) { const x = w * r(); if (Math.abs(x - cx) < cw / 2 + w * 0.02) continue; body += desert ? cactus(x, hz + h * 0.08, h * 0.14, '#4f6b3a') : leafy(x, hz + h * 0.06, h * (0.16 + r() * 0.08), FOLIAGE[season], r, season === 'winter'); }
    for (let i = 0; i < 2 + Math.floor(r() * 3); i++) { const x = w * (0.08 + r() * 0.84), col = pick(r, ['#c23b3b', '#3b6bc2', '#e8e8e8', '#2b2b2b', '#c2a33b']); body += `<rect x="${f(x)}" y="${f(hz + h * 0.19)}" width="${f(w * 0.07)}" height="${f(h * 0.045)}" rx="${f(w * 0.01)}" fill="${col}"/><rect x="${f(x + w * 0.012)}" y="${f(hz + h * 0.17)}" width="${f(w * 0.045)}" height="${f(h * 0.03)}" rx="${f(w * 0.008)}" fill="${mix(col, '#000000', 0.25)}"/>`; }
  }
  return { defs: skyDefs(`${id}sky`, tod), body };
}

// ── interiors ──────────────────────────────────────────────────────────────────────────────────────────────────────
const WALLS = ['#ece0cb', '#e4e9e4', '#efe6e0', '#dfe3ea', '#f1e9d8', '#e8ddd2', '#d9e2dc'];
function view(setting, season, { r, x, y, w, h, id, accent, country }) {
  // a window: the setting's landscape drawn into a nested viewport (so a room in Zermatt looks onto mountains)
  const land = OUTDOOR_SETTINGS.includes(setting) ? setting : setting === 'suburban-clinic' ? 'forest' : 'city';
  const sc = landscape(land, { r, w: 1200, h: 900, season, id: `${id}v`, accent, subject: 'view', country });
  return `<svg x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" viewBox="0 0 1200 900" preserveAspectRatio="xMidYMid slice"><defs>${sc.defs}</defs>${sc.body}</svg>`;
}
function interior(subject, setting, { r, w, h, season, id, accent, country }) {
  const wall = pick(r, WALLS), floor = pick(r, ['#6b4a33', '#8a6a4a', '#a58b6c', '#4f3a2c', '#7d6a58']);
  const acc = accent || pick(r, ['#7a5a22', '#2b4c7e', '#8a3b1f', '#1f6f66', '#5b4a8a']);
  const floorY = h * (0.7 + r() * 0.08);
  let body = `<rect width="${w}" height="${h}" fill="${wall}"/><rect y="${f(floorY)}" width="${w}" height="${f(h - floorY)}" fill="${floor}"/>`;
  const winLeft = r() < 0.5, ww = w * (0.26 + r() * 0.14), wh = h * (0.4 + r() * 0.14);
  const wx = winLeft ? w * (0.06 + r() * 0.08) : w * (0.94 - r() * 0.08) - ww, wy = h * (0.1 + r() * 0.06);
  const frame = mix(wall, '#ffffff', 0.5);
  const win = `${view(setting, season, { r, x: wx, y: wy, w: ww, h: wh, id, accent, country })}<g stroke="${frame}" stroke-width="${f(w * 0.008)}" fill="none"><rect x="${f(wx)}" y="${f(wy)}" width="${f(ww)}" height="${f(wh)}"/><line x1="${f(wx + ww / 2)}" y1="${f(wy)}" x2="${f(wx + ww / 2)}" y2="${f(wy + wh)}"/></g><path d="M${f(wx)} ${f(wy + wh)} L${f(wx + ww)} ${f(wy + wh)} L${f(wx + ww * 1.2)} ${f(h)} L${f(wx - ww * 0.3)} ${f(h)} Z" fill="#fff6e0" opacity=".14"/>`;
  const other = winLeft ? w * 0.55 : w * 0.08; // where the furniture goes
  if (subject === 'room' || subject === 'suite' || subject === 'garden') {
    body += win;
    const bw = w * (0.38 + r() * 0.08), bx = other + (winLeft ? 0 : w * 0.02), by = floorY - h * 0.2;
    const linen = pick(r, ['#f7f3ea', '#eef1f4', '#f4ede4']), throwC = mix(acc, '#ffffff', 0.25);
    body += `<rect x="${f(bx + bw * 0.05)}" y="${f(by - h * 0.18)}" width="${f(bw * 0.9)}" height="${f(h * 0.2)}" rx="${f(w * 0.01)}" fill="${mix(floor, '#ffffff', 0.15)}"/>`;
    body += `<rect x="${f(bx)}" y="${f(by)}" width="${f(bw)}" height="${f(h * 0.2)}" rx="${f(w * 0.012)}" fill="${linen}"/><rect x="${f(bx)}" y="${f(by + h * 0.09)}" width="${f(bw)}" height="${f(h * 0.05)}" fill="${throwC}"/>`;
    body += `<rect x="${f(bx + bw * 0.1)}" y="${f(by - h * 0.05)}" width="${f(bw * 0.3)}" height="${f(h * 0.07)}" rx="${f(w * 0.02)}" fill="#fffaf1"/><rect x="${f(bx + bw * 0.58)}" y="${f(by - h * 0.05)}" width="${f(bw * 0.3)}" height="${f(h * 0.07)}" rx="${f(w * 0.02)}" fill="#fffaf1"/>`;
    const lx = winLeft ? bx + bw + w * 0.04 : bx - w * 0.05;
    body += `<rect x="${f(lx - w * 0.03)}" y="${f(floorY - h * 0.12)}" width="${f(w * 0.06)}" height="${f(h * 0.12)}" fill="${mix(floor, '#000000', 0.2)}"/><rect x="${f(lx - w * 0.004)}" y="${f(floorY - h * 0.24)}" width="${f(w * 0.008)}" height="${f(h * 0.12)}" fill="#3a3a3a"/><path d="M${f(lx - w * 0.03)} ${f(floorY - h * 0.24)} L${f(lx + w * 0.03)} ${f(floorY - h * 0.24)} L${f(lx + w * 0.02)} ${f(floorY - h * 0.3)} L${f(lx - w * 0.02)} ${f(floorY - h * 0.3)} Z" fill="#f6e2b8"/><circle cx="${f(lx)}" cy="${f(floorY - h * 0.25)}" r="${f(w * 0.06)}" fill="#ffd99a" opacity=".18"/>`;
    if (subject === 'suite') body += `<rect x="${f(winLeft ? wx + ww * 0.1 : wx - w * 0.02)}" y="${f(floorY - h * 0.12)}" width="${f(ww * 0.9)}" height="${f(h * 0.12)}" rx="${f(w * 0.01)}" fill="${mix(acc, '#000000', 0.15)}"/><rect x="${f(winLeft ? wx + ww * 0.1 : wx - w * 0.02)}" y="${f(floorY - h * 0.17)}" width="${f(ww * 0.9)}" height="${f(h * 0.06)}" rx="${f(w * 0.01)}" fill="${acc}"/>`;
    if (subject === 'garden') body += Array.from({ length: 3 }, (_, i) => `<rect x="${f(wx + ww * (0.15 + i * 0.3))}" y="${f(floorY - h * 0.08)}" width="${f(w * 0.03)}" height="${f(h * 0.08)}" fill="#a8744a"/><circle cx="${f(wx + ww * (0.15 + i * 0.3) + w * 0.015)}" cy="${f(floorY - h * 0.12)}" r="${f(w * 0.03)}" fill="${FOLIAGE.summer[i % 3]}"/>`).join('');
    if (r() < 0.6) body += `<rect x="${f(winLeft ? w * 0.72 : w * 0.2)}" y="${f(h * 0.16)}" width="${f(w * 0.1)}" height="${f(h * 0.14)}" fill="${mix(acc, '#ffffff', 0.4)}" stroke="${mix(floor, '#000000', 0.2)}" stroke-width="${f(w * 0.004)}"/>`;
  } else if (subject === 'dining' || setting === 'restaurant') {
    const dark = r() < 0.6;
    if (dark) body = `<rect width="${w}" height="${h}" fill="${mix(pick(r, ['#4a3123', '#2e3b33', '#3b2a3a', '#33302a']), '#000000', 0.2)}"/><rect y="${f(floorY)}" width="${w}" height="${f(h - floorY)}" fill="${mix(floor, '#000000', 0.3)}"/>`;
    else body += win;
    const tables = 3 + Math.floor(r() * 3);
    for (let i = 0; i < tables; i++) {
      const tx = w * ((i + 0.5) / tables) + (r() - 0.5) * w * 0.04, ty = floorY - h * 0.05 + (i % 2) * h * 0.06, tw = w * (0.12 + r() * 0.05);
      body += `<line x1="${f(tx)}" y1="0" x2="${f(tx)}" y2="${f(h * (0.2 + r() * 0.1))}" stroke="#222" stroke-width="${f(w * 0.002)}"/><path d="M${f(tx - w * 0.03)} ${f(h * 0.3)} L${f(tx + w * 0.03)} ${f(h * 0.3)} L${f(tx + w * 0.015)} ${f(h * 0.25)} L${f(tx - w * 0.015)} ${f(h * 0.25)} Z" fill="${acc}"/><circle cx="${f(tx)}" cy="${f(h * 0.31)}" r="${f(w * 0.08)}" fill="#ffcf8a" opacity="${dark ? '.22' : '.12'}"/>`;
      body += `<ellipse cx="${f(tx)}" cy="${f(ty)}" rx="${f(tw / 2)}" ry="${f(h * 0.025)}" fill="${pick(r, ['#f4efe6', '#e9e2d4', '#7a5a3a'])}"/><rect x="${f(tx - w * 0.006)}" y="${f(ty)}" width="${f(w * 0.012)}" height="${f(h * 0.12)}" fill="#2a221c"/>`;
      body += `<rect x="${f(tx - tw / 2 - w * 0.02)}" y="${f(ty - h * 0.06)}" width="${f(w * 0.02)}" height="${f(h * 0.14)}" fill="${mix(floor, '#000000', 0.35)}"/><rect x="${f(tx + tw / 2)}" y="${f(ty - h * 0.06)}" width="${f(w * 0.02)}" height="${f(h * 0.14)}" fill="${mix(floor, '#000000', 0.35)}"/>`;
      body += `<circle cx="${f(tx - tw * 0.2)}" cy="${f(ty - h * 0.008)}" r="${f(w * 0.012)}" fill="#ffffff" opacity=".9"/><rect x="${f(tx + tw * 0.15)}" y="${f(ty - h * 0.045)}" width="${f(w * 0.004)}" height="${f(h * 0.04)}" fill="#ffffff" opacity=".7"/>`;
    }
    if (r() < 0.5) body += `<rect x="${f(w * 0.02)}" y="${f(h * 0.35)}" width="${f(w * 0.25)}" height="${f(h * 0.03)}" fill="${mix(floor, '#000000', 0.2)}"/>${Array.from({ length: 6 }, (_, i) => `<rect x="${f(w * (0.04 + i * 0.035))}" y="${f(h * 0.27)}" width="${f(w * 0.012)}" height="${f(h * 0.08)}" fill="${pick(r, ['#5a7a3a', '#8a2a2a', '#c9a24a', '#2a4a6a'])}"/>`).join('')}`;
  } else if (subject === 'spa') {
    const stone = pick(r, ['#e4dccf', '#d9d6cf', '#e8e1d6', '#cfd6d4']);
    body = `<rect width="${w}" height="${h}" fill="${stone}"/>${Array.from({ length: 6 }, (_, i) => `<line x1="0" y1="${f(h * (0.08 + i * 0.08))}" x2="${w}" y2="${f(h * (0.08 + i * 0.08))}" stroke="${mix(stone, '#000000', 0.15)}" stroke-width="2" opacity=".5"/>`).join('')}${win}`;
    const pool = pick(r, ['#8cc6c0', '#7fb6c9', '#9bd0c4']);
    body += `<rect x="${f(w * 0.08)}" y="${f(h * 0.62)}" width="${f(w * 0.84)}" height="${f(h * 0.3)}" fill="${pool}"/>${Array.from({ length: 20 }, () => `<ellipse cx="${f(w * (0.1 + r() * 0.8))}" cy="${f(h * (0.64 + r() * 0.26))}" rx="${f(w * (0.02 + r() * 0.05))}" ry="${f(h * 0.005)}" fill="#effcf9" opacity="${f(0.25 + r() * 0.3)}"/>`).join('')}<rect x="${f(w * 0.06)}" y="${f(h * 0.6)}" width="${f(w * 0.88)}" height="${f(h * 0.025)}" fill="${mix(stone, '#ffffff', 0.3)}"/>`;
    body += `<rect x="${f(winLeft ? w * 0.6 : w * 0.12)}" y="${f(h * 0.5)}" width="${f(w * 0.2)}" height="${f(h * 0.04)}" fill="${mix(acc, '#ffffff', 0.5)}"/>`;
  } else if (subject === 'product' || setting === 'shop') {
    body += subject === 'product' ? '' : win;
    if (subject === 'product') {
      const table = pick(r, ['#a07850', '#c4a27a', '#7a5a3e', '#d6c3a5']);
      body = `<rect width="${w}" height="${h}" fill="${pick(r, ['#ece5da', '#e2e6e3', '#efe3d6', '#dcd8e4'])}"/><rect y="${f(h * 0.62)}" width="${w}" height="${f(h * 0.38)}" fill="${table}"/><ellipse cx="${f(w * 0.5)}" cy="${f(h * 0.7)}" rx="${f(w * 0.3)}" ry="${f(h * 0.04)}" fill="#000000" opacity=".12"/>`;
      const kind = Math.floor(r() * 4), col = pick(r, ['#c9b8a0', '#5b7a8a', '#a8553a', '#e8e2d6', '#3f5a4a', '#8a6aa0']), cx = w * (0.38 + r() * 0.24);
      if (kind === 0) body += `<path d="M${f(cx - w * 0.1)} ${f(h * 0.42)} L${f(cx + w * 0.1)} ${f(h * 0.42)} L${f(cx + w * 0.08)} ${f(h * 0.68)} L${f(cx - w * 0.08)} ${f(h * 0.68)} Z" fill="${col}"/><path d="M${f(cx + w * 0.1)} ${f(h * 0.48)} q ${f(w * 0.07)} ${f(h * 0.02)} 0 ${f(h * 0.12)}" stroke="${col}" stroke-width="${f(w * 0.015)}" fill="none"/>`;
      else if (kind === 1) body += `<path d="M${f(cx)} ${f(h * 0.2)} C ${f(cx - w * 0.02)} ${f(h * 0.3)}, ${f(cx - w * 0.14)} ${f(h * 0.4)}, ${f(cx - w * 0.1)} ${f(h * 0.6)} Q ${f(cx)} ${f(h * 0.72)} ${f(cx + w * 0.1)} ${f(h * 0.6)} C ${f(cx + w * 0.14)} ${f(h * 0.4)}, ${f(cx + w * 0.02)} ${f(h * 0.3)}, ${f(cx)} ${f(h * 0.2)} Z" fill="${col}"/>`;
      else if (kind === 2) body += `<rect x="${f(cx - w * 0.22)}" y="${f(h * 0.6)}" width="${f(w * 0.44)}" height="${f(h * 0.06)}" rx="${f(w * 0.02)}" fill="${col}"/><circle cx="${f(cx + w * 0.18)}" cy="${f(h * 0.63)}" r="${f(w * 0.012)}" fill="${mix(col, '#000000', 0.3)}"/>`;
      else body += `<ellipse cx="${f(cx)}" cy="${f(h * 0.6)}" rx="${f(w * 0.16)}" ry="${f(h * 0.08)}" fill="${col}"/><ellipse cx="${f(cx)}" cy="${f(h * 0.56)}" rx="${f(w * 0.14)}" ry="${f(h * 0.04)}" fill="${mix(col, '#000000', 0.25)}"/>`;
      if (r() < 0.6) body += `<rect x="${f(cx + w * 0.16)}" y="${f(h * 0.3)}" width="${f(w * 0.006)}" height="${f(h * 0.32)}" fill="#4a6a3a"/><circle cx="${f(cx + w * 0.163)}" cy="${f(h * 0.3)}" r="${f(w * 0.025)}" fill="${pick(r, FOLIAGE.spring)}"/>`;
    } else {
      for (let k = 0; k < 3; k++) {
        const sy = h * (0.25 + k * 0.17), sx = winLeft ? w * 0.48 : w * 0.06, sw = w * 0.44;
        body += `<rect x="${f(sx)}" y="${f(sy)}" width="${f(sw)}" height="${f(h * 0.015)}" fill="${mix(floor, '#000000', 0.15)}"/>`;
        let x = sx + w * 0.01;
        while (x < sx + sw - w * 0.05) { const ow = w * (0.025 + r() * 0.03), oh = h * (0.05 + r() * 0.07); body += r() < 0.5 ? `<rect x="${f(x)}" y="${f(sy - oh)}" width="${f(ow)}" height="${f(oh)}" rx="${f(ow * 0.2)}" fill="${pick(r, ['#c9b8a0', '#5b7a8a', '#a8553a', '#e8e2d6', '#3f5a4a', acc])}"/>` : `<ellipse cx="${f(x + ow / 2)}" cy="${f(sy - oh / 2)}" rx="${f(ow / 2)}" ry="${f(oh / 2)}" fill="${pick(r, ['#d6c3a5', '#7a8a9a', '#b86a4a', '#f0ebe2', acc])}"/>`; x += ow + w * (0.008 + r() * 0.012); }
      }
      body += `<rect x="${f(w * 0.3)}" y="${f(floorY - h * 0.14)}" width="${f(w * 0.3)}" height="${f(h * 0.14)}" fill="${mix(floor, '#ffffff', 0.2)}"/>`;
    }
  } else { // studio / office interior
    body += win;
    const dx = other, dw = w * 0.36;
    body += `<rect x="${f(dx)}" y="${f(floorY - h * 0.2)}" width="${f(dw)}" height="${f(h * 0.025)}" fill="${pick(r, ['#c4a27a', '#e8e2d6', '#6b4a33'])}"/><rect x="${f(dx + w * 0.01)}" y="${f(floorY - h * 0.18)}" width="${f(w * 0.01)}" height="${f(h * 0.18)}" fill="#333"/><rect x="${f(dx + dw - w * 0.02)}" y="${f(floorY - h * 0.18)}" width="${f(w * 0.01)}" height="${f(h * 0.18)}" fill="#333"/>`;
    body += `<rect x="${f(dx + dw * 0.3)}" y="${f(floorY - h * 0.34)}" width="${f(dw * 0.36)}" height="${f(h * 0.13)}" fill="#2a2e36"/><rect x="${f(dx + dw * 0.32)}" y="${f(floorY - h * 0.33)}" width="${f(dw * 0.32)}" height="${f(h * 0.11)}" fill="${mix(acc, '#ffffff', 0.55)}"/>`;
    for (let k = 0; k < 3; k++) body += `<rect x="${f(winLeft ? w * 0.84 : w * 0.04)}" y="${f(h * (0.2 + k * 0.12))}" width="${f(w * 0.12)}" height="${f(h * 0.012)}" fill="${mix(floor, '#000000', 0.2)}"/>${Array.from({ length: 4 }, (_, i) => `<rect x="${f((winLeft ? w * 0.845 : w * 0.045) + i * w * 0.025)}" y="${f(h * (0.2 + k * 0.12) - h * 0.07)}" width="${f(w * 0.018)}" height="${f(h * 0.07)}" fill="${pick(r, ['#8a2a2a', '#2a4a6a', '#c9a24a', '#5a7a3a', '#ddd'])}"/>`).join('')}`;
    body += `<rect x="${f(dx + dw + w * 0.04)}" y="${f(floorY - h * 0.1)}" width="${f(w * 0.05)}" height="${f(h * 0.1)}" fill="#b98a5a"/><circle cx="${f(dx + dw + w * 0.065)}" cy="${f(floorY - h * 0.16)}" r="${f(w * 0.045)}" fill="${FOLIAGE.summer[0]}"/>`;
  }
  return { defs: '', body };
}

/** Abstract initials avatar: geometric shapes and the person's initials. Never a face. */
function avatar({ r, w, h, accent, initials }) {
  const hue = Math.floor(r() * 360), bg = `hsl(${hue} 32% 86%)`, fg = `hsl(${hue} 38% 26%)`, mid = `hsl(${(hue + 40) % 360} 34% 70%)`;
  const kind = Math.floor(r() * 3);
  let shapes = '';
  if (kind === 0) shapes = Array.from({ length: 4 }, (_, i) => `<circle cx="${f(w * (r() < 0.5 ? 0.1 : 0.9))}" cy="${f(h * (r() < 0.5 ? 0.1 : 0.9))}" r="${f(w * (0.2 + i * 0.12))}" fill="none" stroke="${mid}" stroke-width="${f(w * 0.03)}" opacity="${f(0.6 - i * 0.1)}"/>`).join('');
  else if (kind === 1) shapes = Array.from({ length: 5 }, (_, i) => `<rect x="${f(-w * 0.2 + i * w * 0.28)}" y="${f(-h * 0.2)}" width="${f(w * 0.12)}" height="${f(h * 1.6)}" fill="${mid}" opacity=".45" transform="rotate(${f(20 + r() * 20)} ${f(w / 2)} ${f(h / 2)})"/>`).join('');
  else shapes = `<path d="M0 ${f(h * (0.6 + r() * 0.2))} C ${f(w * 0.3)} ${f(h * (0.4 + r() * 0.2))}, ${f(w * 0.7)} ${f(h * (0.7 + r() * 0.2))}, ${f(w)} ${f(h * 0.5)} L${w} ${h} L0 ${h} Z" fill="${mid}" opacity=".6"/>`;
  return { defs: '', body: `<rect width="${w}" height="${h}" fill="${bg}"/>${shapes}<circle cx="${f(w / 2)}" cy="${f(h / 2)}" r="${f(Math.min(w, h) * 0.3)}" fill="${accent || fg}"/>${strokeText(initials, w / 2, h / 2, Math.min(w, h) * 0.2, '#ffffff')}` };
}
// The rasteriser (sharp's resvg) has no system fonts, so initials are drawn as strokes on a 4×6 grid (A–Z, 0–9).
// A letter outside that set (Hangul, kana…) becomes a small diamond mark: still abstract, never a face.
const GLYPHS = {
  A: ['0,6 2,0 4,6', '1,3.6 3,3.6'], B: ['0,6 0,0 3,0 4,1 4,2 3,3 0,3', '3,3 4,4 4,5 3,6 0,6'], C: ['4,1 3,0 1,0 0,1 0,5 1,6 3,6 4,5'], D: ['0,0 0,6 2.5,6 4,4.5 4,1.5 2.5,0 0,0'],
  E: ['4,0 0,0 0,6 4,6', '0,3 3,3'], F: ['4,0 0,0 0,6', '0,3 3,3'], G: ['4,1 3,0 1,0 0,1 0,5 1,6 3,6 4,5 4,3.5 2.5,3.5'], H: ['0,0 0,6', '4,0 4,6', '0,3 4,3'],
  I: ['1,0 3,0', '2,0 2,6', '1,6 3,6'], J: ['4,0 4,5 3,6 1,6 0,5'], K: ['0,0 0,6', '4,0 0,3.5', '1.3,2.7 4,6'], L: ['0,0 0,6 4,6'], M: ['0,6 0,0 2,3 4,0 4,6'],
  N: ['0,6 0,0 4,6 4,0'], O: ['1,0 3,0 4,1 4,5 3,6 1,6 0,5 0,1 1,0'], P: ['0,6 0,0 3,0 4,1 4,2 3,3 0,3'], Q: ['1,0 3,0 4,1 4,5 3,6 1,6 0,5 0,1 1,0', '2.5,4.5 4,6'],
  R: ['0,6 0,0 3,0 4,1 4,2 3,3 0,3', '2,3 4,6'], S: ['4,1 3,0 1,0 0,1 0,2 1,3 3,3 4,4 4,5 3,6 1,6 0,5'], T: ['0,0 4,0', '2,0 2,6'], U: ['0,0 0,5 1,6 3,6 4,5 4,0'],
  V: ['0,0 2,6 4,0'], W: ['0,0 1,6 2,3 3,6 4,0'], X: ['0,0 4,6', '4,0 0,6'], Y: ['0,0 2,3 4,0', '2,3 2,6'], Z: ['0,0 4,0 0,6 4,6'],
  0: ['1,0 3,0 4,1 4,5 3,6 1,6 0,5 0,1 1,0'], 1: ['1,1 2,0 2,6', '1,6 3,6'], 2: ['0,1 1,0 3,0 4,1 4,2 0,6 4,6'], 3: ['0,0 4,0 2,2.5 3,2.5 4,3.5 4,5 3,6 1,6 0,5'],
  4: ['3,6 3,0 0,4 4,4'], 5: ['4,0 0,0 0,3 3,3 4,4 4,5 3,6 0,6'], 6: ['4,0 1,0 0,1 0,5 1,6 3,6 4,5 4,4 3,3 0,3'], 7: ['0,0 4,0 1.5,6'], 8: ['1,0 3,0 4,1 4,2 3,3 1,3 0,4 0,5 1,6 3,6 4,5 4,4 3,3', '1,3 0,2 0,1 1,0'], 9: ['4,3 1,3 0,2 0,1 1,0 3,0 4,1 4,5 3,6 0,6'],
};
function strokeText(text, cx, cy, size, col) {
  const chars = [...String(text || '?').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()].slice(0, 3);
  const u = size / 6, gap = u * 1.6, wEach = u * 4;
  const total = chars.length * wEach + (chars.length - 1) * gap;
  let out = '', x0 = cx - total / 2;
  for (const ch of chars) {
    const g = GLYPHS[ch];
    if (g) out += g.map(pl => `<polyline points="${pl.split(' ').map(p => { const [a, b] = p.split(',').map(Number); return `${f(x0 + a * u)},${f(cy - size / 2 + b * u)}`; }).join(' ')}"/>`).join('');
    else out += `<polygon points="${f(x0 + 2 * u)},${f(cy - size / 2)} ${f(x0 + 4 * u)},${f(cy)} ${f(x0 + 2 * u)},${f(cy + size / 2)} ${f(x0)},${f(cy)}"/>`;
    x0 += wEach + gap;
  }
  return `<g fill="none" stroke="${col}" stroke-width="${f(u * 0.85)}" stroke-linecap="round" stroke-linejoin="round">${out}</g>`;
}
/** Initials from a name: "Dr. Minh Tran" → "MT"; titles and credentials are skipped. */
export function initialsOf(name) {
  const words = String(name || '').replace(/,.*$/, '').split(/\s+/).filter(Boolean).filter(w => !/^(dr|dra|mr|mrs|ms|mx|prof|sr|sra)\.?$/i.test(w));
  const letters = words.map(w => [...w].find(ch => /\p{L}/u.test(ch)) || '').filter(Boolean);
  return (letters.length > 2 ? letters[0] + letters.at(-1) : letters.join('')) || '?';
}

/**
 * One placeholder picture as SVG. subject: hero | exterior | room | suite | garden | dining | spa | interior | product |
 * avatar. setting: one of ART_SETTINGS. seed varies everything; the same arguments always draw the same picture.
 */
export function artSvg({ subject = 'exterior', setting = 'city', season = 'summer', seed = 1, w = 2400, h = 1600, accent = null, initials = '', country = null } = {}) {
  setting = artSettingFor(setting, country);
  const r = rng(hashStr(`${subject}|${setting}|${season}|${seed}`));
  const id = `a${(seed >>> 0).toString(36)}`;
  const ctx = { r, w, h, season, id, accent, subject, country };
  let sc;
  if (subject === 'avatar') sc = avatar({ r, w, h, accent, initials });
  else if (['room', 'suite', 'garden', 'dining', 'spa', 'interior', 'product'].includes(subject) || ['restaurant', 'studio', 'shop'].includes(setting)) sc = interior(subject, setting, ctx);
  else if (setting === 'urban-clinic' || setting === 'suburban-clinic' || (subject === 'clinic' && setting === 'desert')) sc = clinicScene(setting === 'desert' ? 'desert' : setting, ctx);
  else sc = landscape(setting, ctx);
  const grain = subject === 'avatar' ? '' : `<filter id="${id}g"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" seed="${seed % 1000}"/><feColorMatrix values="0 0 0 0 .5 0 0 0 0 .5 0 0 0 0 .5 0 0 0 .5 0"/></filter>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" data-setting="${setting}" data-subject="${subject}"><defs>${grain}${sc.defs}</defs>${sc.body}${grain ? `<rect width="${w}" height="${h}" filter="url(#${id}g)" opacity=".14" style="mix-blend-mode:overlay"/>` : ''}</svg>`;
}

/** Write one placeholder picture as a JPEG (sharp); returns the file. */
export async function artPhoto(file, opts = {}) {
  const sharp = (await import('sharp')).default;
  mkdirSync(dirname(file), { recursive: true });
  await sharp(Buffer.from(artSvg(opts))).jpeg({ quality: 84, mozjpeg: true }).toFile(file);
  return file;
}
