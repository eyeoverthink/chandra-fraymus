/**
 * Cast reference views painted as ONE picture (a turnaround sheet), cut into panels, and each panel checked against
 * the cast description before it is kept. Why (2026-12-05): views made one picture at a time drifted (a navy coat
 * painted olive, an umbrella nobody asked for), and a Wan orbit of a still subject never turned — six identical frames.
 * An image model holds one face, one outfit and one light far better WITHIN a picture than across separate pictures
 * (Dan Kieft's grid method, docs/WORLD-TO-FILM-OUTLINE.md §13).
 *
 * Pure parts (tested): the sheet prompts, `splitFigures` (find the figures in a sheet by its columns), the colour and
 * clothing reading of a description, and `judgeView` (does what the vision model saw match what was described).
 * The model only READS a panel; code decides whether it matches.
 */
import { withOllama } from '../../intelligence/ollama-scheduler.js';

const OLLAMA = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
export const VISION_MODEL = process.env.CAST_VISION_MODEL || process.env.SERIES_VISION_MODEL || 'qwen3-vl:4b';

// ── the sheets ────────────────────────────────────────────────────────────────────────────────────────────────
export const BODY_FACINGS = ['facing the camera', 'turned 45 degrees to its left', 'in left side profile', 'seen from behind'];
export const HEAD_FACINGS = ['facing the camera', 'turned 45 degrees to its left', 'in left side profile', 'turned 45 degrees to its right'];
const BACKDROP = 'photo studio with a pale grey seamless floor and wall, soft even daylight, a soft shadow under each figure';

/** The prompts for one pass: a full-body turnaround and a head-and-shoulders turnaround, both as one wide picture. */
export function sheetPrompts(c) {
  const who = c.kind === 'product' ? `the same ${c.description}` : `the same person: ${c.description}`;
  const n = c.kind === 'product' ? 'product' : 'figure';
  const avoidHeld = c.kind === 'character' && !/\b(hold|holding|carr(y|ies|ying)|umbrella|bag|phone|cup)\b/i.test(c.description) ? ', holding anything, umbrella, bag, props' : '';
  // "turnaround sheet" alone pulls SDXL toward 3-D game-character renders (seen 2026-12-05): ask for photographs of a
  // real person, keep renders out, and say the hair on its own so it is not lost inside a long description
  const notRender = '3d render, cgi, cartoon, anime, illustration, video game character, doll, mannequin, plastic skin';
  // "photographs side by side" painted photo prints with borders and empty panels (third run): ONE continuous photograph
  const negative = `different people, different outfits, mismatched clothes, overlapping figures, cropped, cut off, street, outdoors, city, text, labels, watermark, deformed hands, extra limbs, frames, borders, panels, split screen, collage, photo prints, grid lines, ${notRender}${avoidHeld}`;
  const hair = c.kind === 'character' ? describedHair(c.description) : null;
  const hairNote = hair?.text ? ` The hair is ${hair.text.replace(/^hair /, '').replace(/ hair$/, '')} every time.` : '';
  const body = c.kind === 'product'
    ? `product reference photographs, ${who} photographed four times side by side with clear gaps between them: front view, three-quarter view, side view, back view; identical colours and details in every view, ${BACKDROP}, realistic product photography`
    : `one wide studio photograph: ${who}, a real person, appears four times standing in a row on one seamless backdrop with wide empty space between them, full body head to feet, standing straight, arms relaxed, left to right: ${BODY_FACINGS.join(', ')}; the same face, hair and outfit every time.${hairNote} ${BACKDROP}, realistic photograph, natural skin texture, 35mm lens`;
  const head = c.kind === 'product'
    ? `close-up product reference photographs of ${who}, four close views side by side with clear gaps: front, three-quarter, side, top; ${BACKDROP}, realistic product photography`
    : `one wide studio photograph: the head and shoulders of ${who}, a real person, shown four times in a row on one seamless backdrop with empty space between them, left to right: ${HEAD_FACINGS.join(', ')}; the same face and the same clothes at the shoulders every time.${hairNote} ${BACKDROP}, realistic photograph, natural skin texture, 85mm lens`;
  return [
    { role: 'body', prompt: body, negative, width: 1536, height: 640, steps: 30 },
    { role: 'head', prompt: head, negative, width: 1536, height: 512, steps: 30 },
  ];
}

/**
 * Colour bleed: CLIP lets a colour word attach to the wrong object ("warm olive skin" painted the navy raincoat olive in
 * almost every portrait, 2026-12-05). For each described garment with a colour: weight it in the prompt, and put every
 * other colour word in the description that is not a look-alike onto that garment in the negative.
 */
export function bleedGuard(description) {
  const outfit = describedOutfit(description), text = ` ${String(description || '').toLowerCase()} `;
  const words = WORD2FAM.filter(([w]) => new RegExp(`[^a-z]${w.replace(/ /g, '[ -]')}[^a-z]`).test(text));
  const emphasis = [], negative = [];
  for (const g of Object.values(outfit)) {
    if (!g.colour) continue;
    const said = g.word || g.colour;
    emphasis.push(`(${said} ${g.noun}:1.3)`);
    // a dark garment also keeps off the light look-alikes ("silver watch" painted the navy raincoat silver, re-check 2)
    const dark = DARK_WORDS.test(g.word || g.colour);
    for (const [w, f] of words) if (f !== g.colour && (!coloursAgree(f, g.colour) || (dark && LIGHT_FAMILIES.has(f)))) negative.push(`${w} ${g.noun}`);
  }
  return { emphasis, negative: [...new Set(negative)] };
}

// 2026-12-09 (Ines Halden's sheet): ComfyUI reads a long prompt in 77-token chunks and later chunks weigh less, so an
// outfit written after a long face description ("charcoal overshirt over a cream knit") came out plain black. For a
// character with answers, what must show leads the prompt: presentation and age, the outfit with its colours, hair, build.
function leadOf(c) {
  const a = c?.answers || {}, v = k => String(a[k] || '').trim();
  if (c?.kind !== 'character' || !(v('outfit') || v('hair'))) return '';
  const who = [v('presentation').toLowerCase(), v('age') && `aged ${v('age')}`].filter(Boolean).join(', ');
  const parts = [who, v('outfit') && `wearing ${v('outfit')}`, v('hair') && `${v('hair')} hair`.replace(/ hair hair$/i, ' hair'), v('build')].filter(Boolean);
  return parts.length ? `${parts.join('; ')}. ` : '';
}

/** One full-body front portrait (one person, one picture): what SDXL paints reliably, and what the turn starts from. */
export function frontPrompt(c) {
  const [body] = sheetPrompts(c), hair = describedHair(c.description), guard = bleedGuard(c.description);
  const hairNote = hair?.text ? ` The hair is ${hair.text.replace(/^hair /, '').replace(/ hair$/, '')}.` : '';
  const wearing = guard.emphasis.length ? ` Wearing ${guard.emphasis.join(', ')}.` : '';
  return { role: 'body', width: 704, height: 1216, steps: 30,
    negative: body.negative.replace(', frames, borders, panels, split screen, collage, photo prints, grid lines', ', frame, border, several people, two people, sitting, seated, chair, stool, kneeling') + (guard.negative.length ? `, ${guard.negative.join(', ')}` : ''),
    // framing leads (a full body, head to feet, standing, facing the camera), then what must show, then the rest: the
    // first redraw with the outfit leading lost the framing (a waist-up portrait, hand in hair)
    prompt: c.kind === 'product'
      ? `full-body studio photograph of the ${c.description}, a real person, standing straight and facing the camera, arms relaxed, the whole body from head to feet in the frame with space above the head.${wearing}${hairNote} ${BACKDROP}, realistic photograph, natural skin texture, 50mm lens`
      : `full-body studio photograph, the whole body from head to feet in the frame with space above the head and below the shoes, one person standing straight and facing the camera, arms relaxed at the sides: ${leadOf(c)}${c.description}, a real person.${wearing}${hairNote} ${BACKDROP}, realistic photograph, natural skin texture, 50mm lens` };
}

// ── cutting a sheet into its figures ─────────────────────────────────────────────────────────────────────────
/**
 * Find the figures in a sheet from its columns: the backdrop is the median colour of the top rows; a column belongs
 * to a figure when enough of its pixels differ from the backdrop. Runs of such columns, with small gaps closed, are
 * the figures. rgb: Uint8Array (3 or 4 channels). Returns [{x0, x1}] left to right.
 */
export function splitFigures(rgb, w, h, { channels = 3, minShare = 0.05, diff = 38, flat = 9 } = {}) {
  const at = (x, y) => (y * w + x) * channels;
  const top = [], rows = Math.max(2, Math.round(h * 0.04));
  for (let y = 0; y < rows; y++) for (let x = 0; x < w; x += 3) { const i = at(x, y); top.push([rgb[i], rgb[i + 1], rgb[i + 2]]); }
  const med = k => { const v = top.map(p => p[k]).sort((a, b) => a - b); return v[v.length >> 1]; };
  const bg = [med(0), med(1), med(2)];
  const y0 = Math.round(h * 0.05), y1 = Math.round(h * 0.95), share = new Float64Array(w);
  for (let x = 0; x < w; x++) {
    let n = 0, sum = 0, cnt = 0;
    const lum = [];
    for (let y = y0; y < y1; y += 2) { const i = at(x, y); if (Math.abs(rgb[i] - bg[0]) + Math.abs(rgb[i + 1] - bg[1]) + Math.abs(rgb[i + 2] - bg[2]) > diff) n++; const l = (rgb[i] + rgb[i + 1] + rgb[i + 2]) / 3; lum.push(l); sum += l; cnt++; }
    // a column that is one flat tone top to bottom is a border line, an empty panel or backdrop, never a person
    const mean = sum / cnt; let mad = 0; for (const l of lum) mad += Math.abs(l - mean); mad /= cnt;
    share[x] = mad < flat ? 0 : n / cnt;
  }
  const sm = new Float64Array(w), r = Math.max(1, Math.round(w * 0.004));
  for (let x = 0; x < w; x++) { let s = 0, c = 0; for (let k = -r; k <= r; k++) if (x + k >= 0 && x + k < w) { s += share[x + k]; c++; } sm[x] = s / c; }
  let runs = [], start = -1;
  for (let x = 0; x <= w; x++) {
    const on = x < w && sm[x] > minShare;
    if (on && start < 0) start = x;
    if (!on && start >= 0) { runs.push({ x0: start, x1: x - 1 }); start = -1; }
  }
  const gap = Math.round(w * 0.015);
  runs = runs.reduce((out, cur) => { const last = out[out.length - 1]; if (last && cur.x0 - last.x1 <= gap) last.x1 = cur.x1; else out.push({ ...cur }); return out; }, []);
  return runs.filter(f => f.x1 - f.x0 >= w * 0.04);
}

/** A crop box for one figure: its columns plus a margin, widened to `aspect` (w/h) when it is narrower. */
export function cropBox(f, w, h, { margin = 0.12, aspect = 0.5, lo = 0, hi = w - 1 } = {}) {
  const fw = f.x1 - f.x0 + 1, pad = Math.round(fw * margin);
  let x0 = f.x0 - pad, x1 = f.x1 + pad;
  const want = Math.round(h * aspect);
  if (x1 - x0 + 1 < want) { const c = (x0 + x1) / 2; x0 = Math.round(c - want / 2); x1 = x0 + want - 1; }
  // never past the middle of the gap to a neighbouring figure (a sliver of the next head was kept, 2026-12-05)
  x0 = Math.max(0, lo, x0); x1 = Math.min(w - 1, hi, x1);
  return { left: x0, top: 0, width: x1 - x0 + 1, height: h };
}

// ── reading a description and judging a view ────────────────────────────────────────────────────────────────
const FAMILIES = {
  blue: ['blue', 'navy', 'cobalt', 'azure', 'denim', 'indigo', 'royal blue', 'sky blue', 'teal', 'turquoise', 'cyan'],
  green: ['green', 'olive', 'khaki', 'army green', 'sage', 'emerald', 'mint', 'forest green', 'lime'],
  grey: ['grey', 'gray', 'charcoal', 'silver', 'slate', 'ash', 'graphite', 'gunmetal'],
  black: ['black', 'jet', 'ebony'],
  white: ['white', 'cream', 'ivory', 'off-white', 'off white', 'platinum'],
  beige: ['beige', 'tan', 'camel', 'sand', 'khaki beige', 'taupe', 'nude'],
  brown: ['brown', 'chocolate', 'chestnut', 'mahogany', 'coffee', 'rust', 'brunette'],
  red: ['red', 'maroon', 'burgundy', 'crimson', 'scarlet', 'wine', 'cherry'],
  pink: ['pink', 'rose', 'blush', 'magenta', 'fuchsia'],
  purple: ['purple', 'violet', 'lavender', 'lilac', 'plum', 'mauve'],
  orange: ['orange', 'amber', 'coral', 'peach', 'copper', 'ginger', 'auburn', 'strawberry blonde'],
  yellow: ['yellow', 'mustard', 'gold', 'golden', 'lemon', 'blonde', 'blond'],
};
// colours a camera and a small vision model genuinely mix up; a description in one is not contradicted by the other
// green–grey is NOT a pair: an olive garment where grey was described is the drift this check exists for (2026-12-05);
// black–brown is: dark brown hair reads as black under studio light
const NEAR = [['blue', 'black'], ['grey', 'black'], ['grey', 'white'], ['beige', 'white'], ['beige', 'brown'], ['grey', 'blue'], ['red', 'pink'], ['orange', 'brown'], ['yellow', 'beige'], ['purple', 'blue'], ['black', 'brown']];
const WORD2FAM = Object.entries(FAMILIES).flatMap(([f, ws]) => ws.map(w => [w, f])).sort((a, b) => b[0].length - a[0].length);

/** The colour family a phrase names, or null. Longest name first ("army green" before "green"). "dark" alone is its own
 *  family: dark jeans may read as black, blue, grey or brown, but not olive. */
export function colourFamily(text) {
  const t = ` ${String(text || '').toLowerCase()} `;
  for (const [w, f] of WORD2FAM) if (new RegExp(`[^a-z]${w.replace(/ /g, '[ -]')}[^a-z]`).test(t)) return f;
  if (/[^a-z]dark[^a-z]/.test(t)) return 'dark';
  return null;
}
const DARK_OK = new Set(['dark', 'black', 'blue', 'grey', 'brown', 'purple']);
export const coloursAgree = (a, b) => !a || !b || a === b || (a === 'dark' && DARK_OK.has(b)) || (b === 'dark' && DARK_OK.has(a)) || NEAR.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
const DARK_WORDS = /^(navy|dark|black|charcoal|midnight|deep|jet|ebony|graphite|gunmetal|indigo)$/;
const LIGHT_FAMILIES = new Set(['grey', 'white', 'beige']);
/** How exactly a reading matches the described colours: garments in the same family score 2, look-alikes 1. */
export function colourExactness(seen, description) {
  const said = describedOutfit(description);
  let score = 0;
  for (const piece of Array.isArray(seen?.clothing) ? seen.clothing : []) {
    const g = garmentOf(piece?.item), want = g && said[g.group];
    if (!want?.colour) continue;
    const got = colourFamily(piece.colour);
    if (got === want.colour) score += 2; else if (coloursAgree(want.colour, got)) score += 1;
  }
  return score;
}
// a skirt or dress where trousers were described (or the other way) is a different garment, whatever its colour
const SKIRTLIKE = /\b(skirt|dress|kilt|gown)\b/;

/** What a description says about the hair: {text, length: short|medium|long|bald|null, colour}. */
export function describedHair(description) {
  const d = String(description || '').toLowerCase();
  // "hair short black bob" (the questionnaire's form) first, then "long red hair"
  const after = d.match(/\bhair\s+([^,;]+)/), before = after ? null : d.match(/([a-z][^,;]*?)\s+hair\b/);
  const text = (after?.[1] || before?.[1] || '').replace(/^(with|and|has)\s+/, '').trim();
  if (!text) return null;
  return { text: after ? `hair ${text}` : `${text} hair`, length: hairLength(text), colour: colourFamily(text) };
}
export function hairLength(text) {
  const t = String(text || '').toLowerCase();
  if (/\b(bald|shaved head|no hair)\b/.test(t)) return 'bald';
  if (/\b(short|bob|pixie|crop(ped)?|buzz|chin[- ]length|ear[- ]length)\b/.test(t)) return 'short';
  if (/\b(shoulder|medium|mid[- ]length)\b/.test(t)) return 'medium';
  if (/\b(long|waist|flowing)\b/.test(t)) return 'long';
  return null;
}

export const GARMENTS = {
  outer: ['raincoat', 'trench coat', 'overcoat', 'coat', 'jacket', 'parka', 'blazer', 'suit', 'tuxedo', 'anorak', 'cape', 'poncho'],
  top: ['sweater', 'jumper', 'cardigan', 'hoodie', 't-shirt', 'tee', 'shirt', 'blouse', 'top', 'vest', 'turtleneck', 'dress'],
  legs: ['jeans', 'trousers', 'pants', 'skirt', 'shorts', 'leggings', 'slacks', 'chinos'],
  feet: ['boots', 'boot', 'shoes', 'sneakers', 'trainers', 'heels', 'sandals', 'loafers'],
  head: ['hat', 'cap', 'beanie', 'hood', 'helmet', 'headscarf'],
  wrist: ['watch', 'bracelet', 'bangle'],
  neck: ['scarf', 'necklace', 'tie', 'chain'],
  face: ['glasses', 'sunglasses', 'spectacles'],
};
// things people are often painted holding; seen but not described = the view is wrong
export const HELD = ['umbrella', 'bag', 'handbag', 'backpack', 'phone', 'cup', 'mug', 'book', 'briefcase', 'guitar', 'bottle', 'flower', 'flowers', 'camera', 'sword', 'gun', 'cane', 'stick'];
const garmentOf = phrase => { const t = String(phrase || '').toLowerCase(); for (const [g, ws] of Object.entries(GARMENTS)) for (const w of ws) if (new RegExp(`\\b${w}s?\\b`).test(t)) return { group: g, noun: w }; return null; };

// bags a description can give (2026-12-07: a described backpack's colour was never checked)
const BAGS = ['backpack', 'rucksack', 'handbag', 'satchel', 'tote', 'briefcase', 'purse', 'bag'];
const bagOf = phrase => { const t = String(phrase || '').toLowerCase(); return BAGS.find(b => new RegExp(`\\b${b}s?\\b`).test(t)) || null; };
/** The bag a description gives: {noun, colour} from "carrying a green backpack"; null when none. */
export function describedBag(description) {
  for (const part of String(description || '').toLowerCase().split(/[,;]| and | with /)) {
    const noun = bagOf(part);
    if (noun) return { noun, colour: colourFamily(part) };
  }
  return null;
}
/** The colour words of a phrase like "an orange backpack" → "orange". */
const colourWords = (phrase, noun) => String(phrase || '').toLowerCase().replace(/^(a|an|the)\s+/, '').replace(new RegExp(`\\b${noun}s?\\b`), '').trim();

/** What a description says each garment group looks like: {outer: {noun, colour}, …} from phrases like "navy raincoat". */
export function describedOutfit(description) {
  const out = {}, text = String(description || '').toLowerCase();
  for (const part of text.split(/[,;]| and | over | with /)) {
    const g = garmentOf(part);
    if (g && !out[g.group]) {
      const p = ` ${part} `, w = WORD2FAM.find(([x]) => new RegExp(`[^a-z]${x.replace(/ /g, '[ -]')}[^a-z]`).test(p))?.[0] || (/[^a-z]dark[^a-z]/.test(p) ? 'dark' : null);
      out[g.group] = { noun: g.noun, colour: colourFamily(part), ...(w ? { word: w } : {}) };
    }
  }
  return out;
}

/**
 * Does a view match the cast description? `seen` is the vision model's reading:
 * {people, facing, clothing: [{item, colour}], held: [..]}. Returns {ok, problems[]}.
 */
export function judgeView(seen, description, { kind = 'character', role = 'body' } = {}) {
  const problems = [], said = describedOutfit(description), text = String(description || '').toLowerCase();
  if (!seen || typeof seen !== 'object') return { ok: false, problems: ['the vision model gave no reading'] };
  const people = Number(seen.people);
  if (kind === 'character' && people !== 1) problems.push(`${Number.isFinite(people) ? people : 'an unknown number of'} people in the panel, not one`);
  const clothes = Array.isArray(seen.clothing) ? seen.clothing : [];
  // An open blazer or jacket seen from the side or back is often read as a "cardigan" (cast person Saoirse Doherty,
  // 2026-12-06: grey blazer read as a grey cardigan, then compared with her black blouse and the blazer called missing).
  // When the description has an outer layer and no cardigan of its own, a cardigan is read as that outer layer.
  const garmentSeen = item => {
    const g = garmentOf(item);
    return g && g.noun === 'cardigan' && said.outer && said.top?.noun !== 'cardigan' ? { group: 'outer', noun: 'cardigan' } : g;
  };
  for (const piece of clothes) {
    const g = garmentSeen(piece?.item); if (!g) continue;
    const want = said[g.group];
    // an outer layer the description does not give (a jacket over the top at head-and-shoulders passed, 2026-12-07)
    if (!want && kind === 'character' && g.group === 'outer' && !said.outer) { problems.push(`it wears a ${g.noun} the description does not give`); continue; }
    if (!want) continue;
    if (g.group === 'legs' && SKIRTLIKE.test(String(piece.item).toLowerCase()) !== SKIRTLIKE.test(want.noun)) { problems.push(`it wears ${piece.item}, the description says ${want.noun}`); continue; }
    if (!want.colour) continue;
    const got = colourFamily(piece.colour);
    if (!coloursAgree(want.colour, got)) problems.push(`the ${g.noun} is ${piece.colour}, the description says ${want.colour}`);
    // a dark garment painted pale passed as a look-alike (a pale grey-blue coat for a navy raincoat, 2026-12-05)
    else if (DARK_WORDS.test(want.word || want.colour) && (/\b(light|pale|pastel|sky|baby|powder)\b/i.test(String(piece.colour))
      // a navy coat read as plain grey, silver or white is not navy (re-check 2 passed grey coats for a navy raincoat).
      // Not for the generic word "dark": grey is one of the colours "dark trousers" may be (DARK_OK), and this rule
      // refused grey trousers for "dark trousers" (Saoirse Doherty, 2026-12-06).
      || (want.colour !== 'dark' && got && got !== want.colour && LIGHT_FAMILIES.has(got) && !/\b(dark|charcoal|slate|deep)\b/i.test(String(piece.colour))))) problems.push(`the ${g.noun} is ${piece.colour}, the description says ${want.word || want.colour}`);
  }
  // a described bag: its colour, whether the reading lists it as clothing or as held; missing from a full-body back or
  // side view (from the front the straps can hide it) — 2026-12-07
  const bag = kind === 'character' ? describedBag(description) : null;
  if (bag) {
    const seenBags = [
      ...clothes.filter(pc => bagOf(pc?.item)).map(pc => ({ noun: bagOf(pc.item), colour: pc.colour })),
      ...(Array.isArray(seen.held) ? seen.held : []).filter(h => bagOf(h)).map(h => ({ noun: bagOf(h), colour: colourWords(h, bagOf(h)) })),
    ];
    for (const b of seenBags) {
      const got = colourFamily(b.colour);
      if (bag.colour && got && !coloursAgree(bag.colour, got)) problems.push(`the ${bag.noun} is ${b.colour}, the description says ${bag.colour}`);
    }
    if (role === 'body' && !seenBags.length && ['back', 'side'].includes(facingOf(seen))) problems.push(`the ${bag.noun} is missing`);
  }
  // a full-body view must show the whole person: Lan Duong's portrait was cut at the thighs (2026-12-06), and a view
  // without feet cannot teach the body or anchor a turn; a reading without the field is not judged on it
  if (role === 'body' && seen?.feet === false) problems.push('the feet are cut off: a full-body view must show the whole person');
  // a full-body reference stands: Jinwei Li's whole set was seated on a stool (2026-12-07), no use for a likeness or a 3-D body
  if (role === 'body' && seen?.pose && !/stand/i.test(String(seen.pose))) problems.push(`the person is ${String(seen.pose).toLowerCase()}: a full-body view must show the person standing`);
  // a described outer garment must be there in a full-body view (the fourth run kept ten views without the raincoat)
  if (kind === 'character' && role === 'body' && said.outer && !clothes.some(pc => garmentSeen(pc?.item)?.group === 'outer'))
    problems.push(`the ${said.outer.noun} is missing`);
  if (kind === 'character') {
    const age = describedAge(description), seenAge = Number(seen.age);
    // age is read from a face: a back view has none (Lan Duong's back was refused as 'about 28', 2026-12-06)
    if (age && facingOf(seen) !== 'back' && Number.isFinite(seenAge) && seenAge > 0 && Math.abs(seenAge - age) > AGE_SLACK) problems.push(`the person looks about ${seenAge}, the description says about ${age}`);
    const hair = describedHair(description), seenHair = seen.hair && typeof seen.hair === 'object' ? seen.hair : null;
    if (hair && seenHair) {
      const got = hairLength(seenHair.length);
      const far = (a, b) => a && b && a !== b && !(a === 'medium' || b === 'medium');
      if (far(hair.length, got)) problems.push(`the hair is ${seenHair.length}, the description says ${hair.length}`);
      if (hair.colour && !coloursAgree(hair.colour, colourFamily(seenHair.colour))) problems.push(`the hair is ${seenHair.colour}, the description says ${hair.colour}`);
    }
    const style = String(seen.style || '').toLowerCase();
    if (style && !/photo/.test(style)) problems.push(`it is ${style}, not a photograph`);
  }
  for (const h of (Array.isArray(seen.held) ? seen.held : [])) {
    const noun = String(h || '').toLowerCase().replace(/^(a|an|the)\s+/, '').trim();
    const base = HELD.find(x => new RegExp(`\\b${x}\\b`).test(noun));
    if (base && !new RegExp(`\\b${base}`).test(text)) problems.push(`it holds ${noun}, which the description does not give`);
  }
  return { ok: problems.length === 0, problems };
}

/** The age a description gives, as a number: "aged 30s" → 35, "42 years old" → 42, "teenage" → 16; null when none. */
export const AGE_SLACK = 12;
export function describedAge(description) {
  const d = String(description || '').toLowerCase();
  const decade = d.match(/\b(early|mid|late)?[- ]?(\d)0s\b/);
  if (decade) { const base = Number(decade[2]) * 10; return decade[1] === 'early' ? base + 2 : decade[1] === 'late' ? base + 8 : base + 5; }
  const years = d.match(/\b(\d{1,2})\s*(?:years? old|-year-old)\b|\baged?\s+(\d{1,2})\b/);
  if (years) return Number(years[1] || years[2]);
  if (/\b(teen|teenage|teenager)\b/.test(d)) return 16;
  if (/\b(elderly|old (?:wo)?man)\b/.test(d)) return 75;
  return null;
}

/** The facing a reading names, normalised: front | three-quarter | side | back | other. */
export function facingOf(seen) {
  // the 4B vision model calls a clear profile "three-quarter" (Lan Duong, 2026-12-06), but counts eyes and reads the
  // shoulders well: one eye with the shoulders edge-on is a side view; the back to the camera is a back view. Strict on
  // purpose: a three-quarter view must never count as the side a reference set needs. Readings without these fields
  // are read from 'facing' as before.
  const eyes = Number(seen?.eyes_visible), sh = String(seen?.shoulders || '').toLowerCase();
  if (/back faces|back is to|back to the camera/.test(sh)) return 'back';
  if (eyes === 1 && /edge-on|one behind the other/.test(sh)) return 'side';
  const f = String(seen?.facing || '').toLowerCase();
  if (/back|behind|rear/.test(f)) return 'back';
  if (/three|3\/4|45|quarter|angled/.test(f)) return 'three-quarter';
  if (/side|profile/.test(f)) return 'side';
  if (/front|camera|forward|straight/.test(f)) return 'front';
  return 'other';
}

const READ_PROMPT = `Look at this one picture and report only what you can see. Answer with one JSON object:
{"people": number of people visible,
 "age": the person's apparent age in years (one number),
 "facing": one of "front", "three-quarter left", "three-quarter right", "left side", "right side", "back",
 "style": one of "photograph", "3d render", "illustration", "cartoon",
 "hair": {"colour": in one or two words, "length": one of "bald", "short", "shoulder", "long"},
 "clothing": [{"item": garment name, "colour": its main colour in one or two words}],
 "held": [things the person holds or carries; [] if none],
 "feet": true if both of the person's feet are inside the picture, false if the picture cuts the person off above the feet,
 "pose": one of "standing", "sitting", "kneeling", "lying", "other",
 "eyes_visible": how many of the person's eyes you can see (0, 1 or 2),
 "nose": one of "pointing at the camera", "pointing partly sideways", "seen in outline against the background", "not visible",
 "shoulders": one of "both shoulders face the camera", "one shoulder is nearer the camera", "seen edge-on, one behind the other", "the back faces the camera"}`;
/** The vision model's reading of one panel (PNG/JPEG bytes); null with a reason when it cannot be had. */
export async function readView(bytes, { model = VISION_MODEL, fetchImpl = fetch, tries = 3, waitMs = 20_000 } = {}) {
  // The vision model shares this PC's 8 GB card with VoiceStudio and other models; when another model is loaded it is
  // pushed out and answers 500 or times out (Lan Duong's side views went unread, 2026-12-06). A failed call is tried
  // again after a wait; a reply that is not JSON is not (that is the model's answer, not the card).
  let last = null;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise(r => setTimeout(r, waitMs));
    const r = await readViewOnce(bytes, { model, fetchImpl });
    if (r.seen || !/answered 5\d\d|aborted|timeout|fetch failed|ECONN/i.test(r.note || '')) return r;
    last = r;
  }
  return last;
}
async function readViewOnce(bytes, { model, fetchImpl }) {
  const run = async () => {
    const res = await fetchImpl(`${OLLAMA}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(180_000),
      body: JSON.stringify({ model, stream: false, format: 'json', think: false, options: { temperature: 0, num_ctx: 4096 }, messages: [{ role: 'user', content: READ_PROMPT, images: [Buffer.from(bytes).toString('base64')] }] }) });
    if (!res.ok) throw new Error(`the vision model answered ${res.status}`);
    return (await res.json()).message?.content || '';
  };
  try {
    const raw = await withOllama('goal', run, { label: 'cast:read-view' });
    return { seen: JSON.parse(String(raw).replace(/^```(json)?|```$/g, '').trim()), note: null };
  } catch (e) { return { seen: null, note: `no reading: ${String(e.message).slice(0, 160)}` }; }
}

// ── the setting of a still: did a repaint keep the shot's scene? ────────────────────────────────────────────────────
// Measured 2026-12-05: a still repainted so the hiker faces the camera moved from a night city street to "a road outside
// town at dusk"; colour statistics could not tell (0.75 against 0.74-0.81 for stills of the same scene). The vision model
// sorts the setting into fixed categories and code compares them; night and dusk are one band (the model called two night
// stills "dusk"), and a plaza is a city street.
const SCENE_PROMPT = 'Look at this picture and answer only JSON: {"place": one of ["city street", "plaza", "road outside town", "countryside", "park", "indoors", "other"], "time": one of ["night", "dusk", "dawn", "day"], "city_lights": true or false (lit buildings, shop or office windows, or a city\'s street lights in view), "what": "at most 12 words describing the setting"}';
export async function readScene(bytes, { model = VISION_MODEL, fetchImpl = fetch } = {}) {
  const run = async () => {
    const res = await fetchImpl(`${OLLAMA}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(180_000),
      body: JSON.stringify({ model, stream: false, format: 'json', think: false, options: { temperature: 0, num_ctx: 4096 }, messages: [{ role: 'user', content: SCENE_PROMPT, images: [Buffer.from(bytes).toString('base64')] }] }) });
    if (!res.ok) throw new Error(`the vision model answered ${res.status}`);
    return (await res.json()).message?.content || '';
  };
  try { return { scene: JSON.parse(String(await withOllama('goal', run, { label: 'cast:read-scene' })).replace(/^```(json)?|```$/g, '').trim()), note: null }; }
  catch (e) { return { scene: null, note: `no reading: ${String(e.message).slice(0, 160)}` }; }
}
const placeBand = p => (p === 'plaza' ? 'city street' : String(p || 'other'));
const timeBand = t => (t === 'day' ? 'day' : 'dark');
/** Does `now` (a repainted still's reading) keep the setting of `was` (the still it replaces)? Pure. */
export function sceneAgrees(now, was) {
  if (!now || !was) return { ok: true, problems: [], note: 'no reading to compare' };
  const problems = [];
  if (placeBand(now.place) !== placeBand(was.place)) problems.push(`the setting moved from ${was.place} to ${now.place} (${now.what || ''})`);
  if (!!now.city_lights !== !!was.city_lights) problems.push(now.city_lights ? 'city lights appeared that the shot did not have' : 'the city lights of the shot are gone');
  if (timeBand(now.time) !== timeBand(was.time)) problems.push(`the time of day moved from ${was.time} to ${now.time}`);
  return { ok: !problems.length, problems };
}

// ── turning a person for the side and back views ─────────────────────────────────────────────────────────────
/**
 * The prompt for Wan to turn a person in place. Motion only: the start picture carries who they are. Measured
 * 2026-12-06 on Lan Duong, same seed: the old prompt (motion + the whole description) barely turned him and painted
 * a navy suit jacket on mid-turn; this one turned him front → three-quarter → side → back in the same clothes.
 */
export function turnPrompt(way, description = '') {
  const d = String(description).toLowerCase();
  const who = /\b(woman|girl|female|lady)\b/.test(d) ? ['woman', 'her'] : /\b(man|boy|male|gentleman)\b/.test(d) ? ['man', 'his'] : ['person', 'their'];
  const near = way === 'left' ? 'left' : 'right', far = way === 'left' ? 'right' : 'left';
  return `The ${who[0]} turns ${who[1]} whole body slowly to the ${way} on the spot until ${who[1]} ${near} side faces the camera, then the back, then the ${far} side. Studio photograph, plain grey wall.`;
}
/** A different seed for every job, way and attempt (fixed seeds made every retry repeat the same failed turn). */
export function turnSeed(jobId, way, attempt = 0) {
  let h = 2166136261;
  for (const ch of `${jobId}|${way}|${attempt}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 2_000_000_000;
}
/**
 * Rounds of turning: runRound(attempt) turns the person (left then right) and resolves to the facings it kept. Another
 * round runs only while no side or back view has come out. A later round that fails ends the rounds and keeps what came
 * before (Lan Duong, 2026-12-06: a ComfyUI fault in round 2 failed the whole step and lost round 1's good frames); a
 * first round that fails with nothing made still fails.
 */
export async function turnRounds({ maxRounds = 3, runRound }) {
  const facings = [];
  let rounds = 0, error = null;
  for (let attempt = 0; attempt < maxRounds; attempt++) {
    if (attempt > 0 && facings.some(f => f === 'side' || f === 'back')) break;
    rounds = attempt + 1;
    try { facings.push(...(await runRound(attempt)) || []); }
    catch (e) { facings.push(...(Array.isArray(e.partial) ? e.partial : [])); if (!facings.length) throw e; error = e.message; break; }
  }
  return { facings, rounds, error };
}
