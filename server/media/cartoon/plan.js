/**
 * Cartoon show — the decisions that need no machine (2026-12-07, Dan Kieft's animated-show method on local tools;
 * spec docs/superpowers/specs/2026-12-07-cartoon-show-design.md). Pure: no DB, no network, no clock.
 *
 * One written 2D-sitcom style (traits only, never a show's name), pasted unchanged into every prompt; prompt builders
 * for character sheets, prop sheets, location plates and per-shot animation; the vision check that accepts flat
 * cartoon art (the photo cast's judgeView refuses anything that is not a photograph); scale; shot timing.
 */
import { coloursAgree, colourFamily } from '../looks/turnaround.js';
import { FRANCHISE_CHARACTERS } from '../looks/recipes.js';
import { withSeries } from '../series.js';

export const SITCOM_2D = Object.freeze({
  style: 'original 2D animated sitcom look: thick even dark outlines, simple rounded shapes, large white oval eyes with small dot pupils, '
    + 'flat colour fills with at most one hard cel shadow, a limited warm palette of mustard, teal, brick red and cream, '
    + 'clean readable silhouettes, plain uncluttered backgrounds drawn in the same flat way',
  finish: 'broadcast television softness, a faint halo along the outlines, fine film grain, restrained video compression',
  exclusions: 'photograph, photorealistic, 3d render, cgi, realistic skin texture, gradient shading, text, captions, watermark, logo, signature',
});

// Proper names only: the recipe aliases also hold ordinary style words (brick, stencil, watercolour, cinematic), which
// a prompt may use freely; these are the shows, studios, films and creators among them.
const PROPER_ALIASES = ['miyazaki', 'hayao', 'ghibli', 'tezuka', 'astro boy', 'dragon ball', 'dbz', 'toriyama', 'super saiyan', 'spider-verse',
  'arcane', 'fortiche', 'klimt', 'mia and me', 'hokusai', 'hiroshige', 'samurai jack', 'kubo', 'over the garden wall', 'fleischer',
  'fantastic planet', 'tekkonkinkreet', 'red turtle', 'waltz with bashir', 'scanner darkly', 'kurzgesagt', 'lego', 'minifig', 'warhol',
  'banksy', 'peanuts', 'schulz', 'snes', 'super nintendo', 'sega genesis', 'mega drive', 'linkedin', 'reddit', 'simpsons', 'springfield',
  'groening', 'pixar', 'dreamworks', 'disney', 'toy story', 'incredibles', 'game boy', 'gameboy', 'futurama', 'family guy', 'south park',
  'king of the hill', 'bobs burgers', "bob's burgers", 'rick and morty', 'cartoon network', 'nickelodeon', 'hanna-barbera', 'looney tunes'];
const SHOW_NAMES = [...new Set([...FRANCHISE_CHARACTERS, ...PROPER_ALIASES])].sort((a, b) => b.length - a.length);
/** The first show, franchise character or creator name in a text, else null. */
export function namesAShow(text) {
  const s = ` ${String(text || '')} `;
  for (const name of SHOW_NAMES) {
    const re = new RegExp(`(^|[^\\p{L}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/-/g, '[- ]?')}(?=[^\\p{L}]|$)`, 'iu');
    if (re.test(s)) return name;
  }
  return null;
}

const styled = (p, n = '') => ({ prompt: `${p}. ${SITCOM_2D.style}. ${SITCOM_2D.finish}`, negative: [n, SITCOM_2D.exclusions].filter(Boolean).join(', ') });
const REF_SCENES = [
  'a small cluttered kitchen in the morning, a kettle on the stove, no people',
  'a quiet suburban street with two houses and a parked car, late afternoon',
  'two original characters talking at a kitchen table, a man and a small boxy robot',
  'close-up of an original middle-aged man looking surprised',
  'an old laptop on a workbench in a garage',
  'a living room with a couch and a window, evening light',
];
/** n reference scenes in the written style (a series is measured from these). */
export function refPrompts(n = 5) {
  return Array.from({ length: Math.max(1, Math.min(REF_SCENES.length, n)) }, (_, i) => styled(REF_SCENES[i], 'crowd, many characters'));
}

// A sheet prompt in the series' own STYLE/FINISH when it has them (a cartoon series made by the style job holds the
// written style in its STYLE already), else in the written style; the written exclusions always apply.
const sheet = (body, series, negative, size) => {
  const base = series?.style ? withSeries(body, [negative, SITCOM_2D.exclusions].filter(Boolean).join(', '), series) : styled(body, negative);
  return { ...base, ...size };
};
export const SHEET_GREY = 'plain flat mid-grey background';
export function characterSheetPrompt(desc, series) {
  // what is drawn comes first: with the description last, SDXL drew a tall grey humanoid for a small boxy teal robot (2026-12-08)
  return sheet(`${desc}. Character model sheet of this one character: exactly three views side by side with wide empty gaps between them, left to right: facing the camera, turned three-quarters, in side profile; same scale, full body head to feet, standing straight, ${SHEET_GREY}`,
    series, 'background scenery, extra characters, overlapping figures, cropped feet', { width: 1536, height: 768 });
}
export function propSheetPrompt(desc, series) {
  return sheet(`${desc}. Prop model sheet of this one object: shown twice side by side with a wide empty gap, left: front view, right: side view; same scale, ${SHEET_GREY}`,
    series, 'hands, people, background scenery, extra objects', { width: 1536, height: 768 });
}
export function locationPlatePrompt(desc, series) {
  return sheet(`empty set, background layout for an animated show, fixed camera at eye level, wide shot, open floor space in the middle for the characters, no people, no characters. The place: ${desc}`,
    series, 'people, characters, person, robot, animals', { width: 1344, height: 768 });
}

/** One shot's motion prompt for Wan: camera, numbered actions, performance, consistency. */
export function animationPrompt({ camera = 'medium shot, camera held still', actions = [], speaker = null, speakerKind = null, line = '', consistency = '' }) {
  const steps = actions.map((a, i) => `${i + 1}. ${a}`).join(' ');
  const talk = !speaker ? ''
    : speakerKind === 'robot' ? `${speaker} is talking: it has no mouth and keeps its head still while it talks, only a small glow on its face screen.`
    : `${speaker} is talking and faces away from the camera, so the mouth is not seen.`;
  return styled(`${camera}. ${steps} ${talk} ${consistency} The characters keep the same shapes, colours and outlines throughout.`.replace(/\s+/g, ' ').trim(),
    'morphing, melting, extra limbs, changing shape, changing colours, lip sync, talking mouth close-up, text, camera shake');
}

/** What the vision model is asked about a cartoon panel (the photo reader has no robot and no style choice). */
export const CARTOON_VIEW_PROMPT = 'Look at this picture and answer ONLY with JSON: {"figures": <number of characters or objects shown>, '
  + '"kinds": [one of "person", "robot", "animal", "object" for each], "style": one of "cartoon", "illustration", "anime", "photograph", "3d render", '
  + '"facing": one of "front", "three-quarter", "side", "back", "colours": {"<part or garment>": "<colour>"}}.';

/** Judge one cartoon panel from CARTOON_VIEW_PROMPT's answer against its description. */
export function judgeCartoonView(seen, description = '', { kind = 'character' } = {}) {
  const problems = [];
  const style = String(seen?.style || '').toLowerCase();
  if (!style) problems.push('the style was not read');
  else if (/photo|3d|render|cgi/.test(style)) problems.push(`it is ${style}, not flat cartoon art`);
  else if (!/cartoon|illustration|anime|2d/.test(style)) problems.push(`it is ${style}, not cartoon art`);
  const n = Number(seen?.figures);
  if (kind === 'location') { if (n > 0) problems.push(`the empty set shows ${n} figure(s)`); }
  else if (n !== 1) problems.push(`the panel shows ${Number.isFinite(n) ? n : 'an unknown number of'} figures, not one`);
  const text = String(description).toLowerCase();
  for (const [part, colour] of Object.entries(seen?.colours || {})) {
    const p = String(part).toLowerCase().trim();
    if (!p || !text.includes(p)) continue;
    const m = text.match(new RegExp(`([a-z-]+)\\s+${p.replace(/[^a-z ]/g, '')}`));
    const want = m ? colourFamily(m[1]) : null;
    if (want && !coloursAgree(want, colourFamily(String(colour)))) problems.push(`the ${p} is ${colour}, the description says ${m[1]}`);
  }
  return { ok: problems.length === 0, problems };
}

/** Heights as a share of the frame: the man 0.62, the robot 0.6 of him, props by their size in cm against 180 cm. */
export const MAN_SHARE = 0.62, ROBOT_OF_MAN = 0.6, MAN_CM = 180;
export function scaleFor(cast) {
  const out = new Map();
  for (const c of cast) {
    if (c.kind === 'robot') out.set(c.name, MAN_SHARE * ROBOT_OF_MAN);
    else if (c.kind === 'product') {
      const m = String(c.answers?.size || '').match(/(\d+(?:\.\d+)?)\s*(cm|m|in|inch|inches)\b/i);
      const cm = m ? Number(m[1]) * ({ cm: 1, m: 100 }[m[2].toLowerCase()] || 2.54) : 30;
      out.set(c.name, MAN_SHARE * cm / MAN_CM);
    } else out.set(c.name, MAN_SHARE);
  }
  return out;
}

/** Shot lengths: a shot lasts as long as its clip or its line + 0.4 s, whichever is longer; the rest is a held frame. */
export const LINE_PAD = 0.4;
export function shotTimeline(shots) {
  let start = 0;
  return shots.map(s => {
    const clip = Number(s.clipSeconds) || 0, line = Number(s.lineSeconds) || 0;
    const seconds = Math.round(Math.max(clip, line ? line + LINE_PAD : 0) * 1000) / 1000;
    const out = { start: Math.round(start * 1000) / 1000, clipSeconds: clip, lineSeconds: line, holdSeconds: Math.round(Math.max(0, seconds - clip) * 1000) / 1000, seconds };
    start += seconds;
    return out;
  });
}

// ── Story: beats first, then a shot list per part ──────────────────────────────────────────────────────
export const MAX_LINE_WORDS = 18, PART_SHOTS = [3, 6];
/** The writer's prompt: one JSON object holding the cast, props, locations, beats and a shot list per part. */
export function episodeMessages(premise, { parts = 2, feedback = '' } = {}) {
  const system = [
    'You write very short episodes of an original 2D animated sitcom. Answer ONLY with JSON:',
    '{"title": "...", "characters": [{"name": "...", "kind": "person"|"robot", "answers": {"presentation": "...", "age": "...", "build": "... with height in cm", "face": "...", "hair": "...", "outfit": "... with colours"}}],',
    ' "props": [{"name": "...", "answers": {"what": "...", "size": "... in cm", "colours": "..."}}], "locations": [{"name": "...", "answers": {"place": "...", "key_features": "..."}}],',
    ` "beats": ["..."], "parts": [{"shots": [{"location": "<a location name>", "cast": ["<character names in the shot>"], "props": ["<prop names>"], "camera": "...", "actions": ["..."], "speaker": "<a name from cast, or null>", "line": "..."}]}]}`,
    `Rules: exactly ${parts} parts of 4-5 shots each; one person (a man in his 30s or 40s) and one robot; the robot has no mouth (a face screen with eyes); `,
    `invent original names; a light comic tone; the last part ends on the reveal and its fallout; every line at most ${MAX_LINE_WORDS} words and spoken by someone in that shot; `,
    'one speaker per shot; use only the characters, props and locations you list; no real people, shows or brands.',
  ].join('');
  return [{ role: 'system', content: system }, { role: 'user', content: `Premise: ${premise}${feedback ? `\nYour last answer was refused: ${feedback}` : ''}` }];
}

/** Check the writer's answer; returns the episode or every problem by name. */
export function checkEpisode(raw, { parts = 2 } = {}) {
  let e = raw;
  if (typeof raw === 'string') { try { e = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim()); } catch { return { ok: false, problems: ['the answer is not JSON'] }; } }
  const problems = [];
  if (!e || typeof e !== 'object') return { ok: false, problems: ['the answer is not an object'] };
  // names are trimmed everywhere, so " Hal" in a shot is the Hal of the cast
  const tidy = v => String(v ?? '').trim();
  for (const k of ['characters', 'props', 'locations']) if (Array.isArray(e[k])) for (const x of e[k]) if (x && typeof x === 'object') x.name = tidy(x.name);
  for (const p of Array.isArray(e.parts) ? e.parts : []) for (const sh of Array.isArray(p?.shots) ? p.shots : []) {
    if (!sh || typeof sh !== 'object') continue;
    if (Array.isArray(sh.cast)) sh.cast = sh.cast.map(tidy);
    if (Array.isArray(sh.props)) sh.props = sh.props.map(tidy);
    sh.location = tidy(sh.location); sh.speaker = sh.speaker == null || tidy(sh.speaker) === '' || /^null$/i.test(tidy(sh.speaker)) ? null : tidy(sh.speaker);
  }
  const all = ['characters', 'props', 'locations'].flatMap(k => (Array.isArray(e[k]) ? e[k] : []).map(x => x?.name).filter(Boolean));
  for (const n of new Set(all.filter((x, i) => all.indexOf(x) !== i))) problems.push(`"${n}" is used for two different things; every character, prop and location needs its own name`);
  const names = list => new Set((Array.isArray(list) ? list : []).map(x => String(x?.name || '').trim()).filter(Boolean));
  const chars = names(e.characters), props = names(e.props), places = names(e.locations);
  if (!Array.isArray(e.parts) || e.parts.length !== parts) problems.push(`the episode needs ${parts} parts, it has ${Array.isArray(e.parts) ? e.parts.length : 0}`);
  for (const c of e.characters || []) if (c?.kind === 'robot' && /(?<!no\s)(?<!without\s)\bmouth\b/i.test(JSON.stringify(c.answers || {}).replace(/no mouth|without a mouth|mouthless/gi, ''))) problems.push(`${c.name} is a robot with a mouth; it must have none`);
  (e.parts || []).forEach((p, pi) => {
    const shots = Array.isArray(p?.shots) ? p.shots : [];
    if (shots.length < PART_SHOTS[0] || shots.length > PART_SHOTS[1]) problems.push(`part ${pi + 1} has ${shots.length} shots, ${PART_SHOTS[0]}-${PART_SHOTS[1]} shots are needed`);
    shots.forEach((s, si) => {
      const at = `part ${pi + 1} shot ${si + 1}`;
      if (!Array.isArray(s?.cast)) { problems.push(`${at} has no cast list`); return; }
      if (!Array.isArray(s?.actions) || s.actions.some(x => typeof x !== 'string')) problems.push(`${at}'s actions must be a list of short sentences`);
      if (s.props != null && !Array.isArray(s.props)) problems.push(`${at}'s props must be a list`);
      if (!places.has(s?.location)) problems.push(`${at} is set in "${s?.location}", which is not a listed location`);
      for (const c of s?.cast || []) if (!chars.has(c)) problems.push(`${at} has "${c}", who is not a listed character`);
      for (const x of s?.props || []) if (!props.has(x)) problems.push(`${at} uses "${x}", which is not a listed prop`);
      const words = String(s?.line || '').trim().split(/\s+/).filter(Boolean).length;
      if (words > MAX_LINE_WORDS) problems.push(`${at}'s line has ${words} words, at most ${MAX_LINE_WORDS} words`);
      if (s?.speaker && !(s.cast || []).includes(s.speaker)) problems.push(`${at}'s speaker ${s.speaker} is not in the shot`);
    });
  });
  const show = namesAShow(JSON.stringify(e));
  if (show) problems.push(`the episode names ${show}; use only original names`);
  return problems.length ? { ok: false, problems } : { ok: true, episode: e, problems: [] };
}

// ── Cast entries: robots answer the cast questions with fixed words ─────────────────────────────────────
/** {name, kind: person|robot|product|location, answers} → the cast kind and answers createCast needs. */
export function castAnswers({ name, kind = 'person', answers = {} }) {
  if (kind === 'robot') {
    const a = { ...answers };
    a.presentation ||= 'robot'; a.age ||= 'built a few years ago'; a.hair ||= 'no hair, a smooth metal head';
    a.outfit ||= 'its own painted metal body';
    a.face = `${a.face ? `${a.face}; ` : ''}a face screen with two eyes and no mouth`.replace(/(no mouth).*\1/, '$1');
    return { name, kind: 'character', robot: true, answers: a };
  }
  if (kind === 'person') return { name, kind: 'character', robot: false, answers: { ...answers } };
  return { name, kind, robot: false, answers: { ...answers } };
}

/** Top and bottom rows of the figure inside columns x0..x1 (rows that differ from the top-left background colour). */
export function figureRows(rgb, w, h, { x0, x1 }, { channels = 3, diff = 38 } = {}) {
  const bg = [rgb[0], rgb[1], rgb[2]];
  let top = -1, bottom = -1;
  for (let y = 0; y < h; y++) {
    let hit = 0;
    for (let x = x0; x <= x1; x++) { const i = (y * w + x) * channels; if (Math.abs(rgb[i] - bg[0]) + Math.abs(rgb[i + 1] - bg[1]) + Math.abs(rgb[i + 2] - bg[2]) > diff) hit++; }
    if (hit > (x1 - x0 + 1) * 0.05) { if (top < 0) top = y; bottom = y; }
  }
  return top < 0 ? null : { top, bottom };
}
/** Head share of a cartoon figure's height (big heads): the guide line under the chin, and the outfit edit's border. */
export const HEAD_SHARE = 0.28;
/** Where characters stand on a location plate, as shares of the plate: the open floor in the lower middle. */
export const ACTING_AREA = Object.freeze({ x: 0.15, y: 0.45, w: 0.7, h: 0.5 });

// ── Scene stills: placement at scale, and figures cut off their plain sheet background ─────────────────────────────
/**
 * Boxes for figures standing on the acting area's floor line, left to right, evenly spaced. Heights = share × plate
 * height; when they do not fit side by side, every figure is shrunk by one factor (ratios kept).
 */
export function placeFigures(plate, figures, { gapShare = 0.06 } = {}) {
  const A = plate.area, floor = A.y + A.h;
  let hs = figures.map(f => f.heightShare * plate.h);
  const widths = () => figures.map((f, i) => hs[i] * f.aspect);
  const need = () => widths().reduce((a, b) => a + b, 0) + gapShare * A.w * (figures.length - 1);
  if (need() > A.w) { const k = (A.w - gapShare * A.w * (figures.length - 1)) / widths().reduce((a, b) => a + b, 0); hs = hs.map(h => h * k); }
  const ws = widths(), gap = (A.w - ws.reduce((a, b) => a + b, 0)) / (figures.length + 1);
  let x = A.x + gap;
  return figures.map((f, i) => { const b = { name: f.name, x: Math.round(x), y: Math.round(floor - hs[i]), w: Math.round(ws[i]), h: Math.round(hs[i]) }; x += ws[i] + gap; return b; });
}

/**
 * Alpha (0/255) for a figure on a plain sheet: background = pixels reached from the border through colours within
 * `tol` of the border's median colour; everything else (grey inside an outline included) is the figure.
 */
export function keyOut(rgb, w, h, { tol = 34, channels = 3 } = {}) {
  const border = [];
  for (let x = 0; x < w; x++) border.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) border.push(y * w, y * w + w - 1);
  const med = k => { const v = border.map(p => rgb[p * channels + k]).sort((a, b) => a - b); return v[v.length >> 1]; };
  const bg = [med(0), med(1), med(2)];
  const near = p => Math.abs(rgb[p * channels] - bg[0]) + Math.abs(rgb[p * channels + 1] - bg[1]) + Math.abs(rgb[p * channels + 2] - bg[2]) <= tol;
  const alpha = new Uint8Array(w * h).fill(255), stack = border.filter(near);
  for (const p of stack) alpha[p] = 0;
  while (stack.length) {
    const p = stack.pop(), x = p % w, y = (p / w) | 0;
    for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]) if (q >= 0 && alpha[q] && near(q)) { alpha[q] = 0; stack.push(q); }
  }
  return alpha;
}
