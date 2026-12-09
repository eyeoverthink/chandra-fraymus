/**
 * One look per commercial (R9 audit 2026-12-08, Halo gap 1): a generated photoreal clip landed inside a flat cartoon
 * film — its start frame was the flat scene, so the clip morphed from cartoon into a photoreal street, and the flat
 * captions and props sat over it. A commercial now has one `look`:
 *
 *   'photo' — every shot but the end card is generated footage that starts from the brand kit's product photo on a
 *             plain photographic studio backdrop (no flat scene in the start frame); captions are a clean photographic
 *             lower third and the end card sits on the same studio backdrop. Nothing cartoon is drawn over footage.
 *             A beat that cannot be generated (or fails its checks twice) becomes its photo start still with a slow
 *             push — still a photograph, never a cartoon. If even that cannot be made the whole film drops to 'flat'.
 *   'flat'  — today's cartoon film. A generated shot in it is stylised to read as the same world (stylizeClip:
 *             edge-preserving smoothing, a few colour levels per channel, dark outlines), or it is not used.
 *
 * Also here: the nouns a line says (so a prompt is built from the line: the "sirens" line asks for sirens), the
 * prompt relevance check, the start-frame SSIM check and the photo start still / still clip.
 * Everything runs on the CPU: canvas and ffmpeg with argument arrays, no shell, no caller text in a filter graph.
 */
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { SETTINGS } from './flat/kit.js';

export const LOOKS = Object.freeze(['flat', 'photo']);
/** The least SSIM (luma, 0–1) between a photo shot's start still and its clip's first frame. */
export const START_SSIM_MIN = 0.6;
/** Colour levels per channel in a flat-look stylised clip (5 → 125 colours at most before the outline pass). */
export const FLAT_LEVELS = 5;

/**
 * The look of a commercial: 'flat' or 'photo'. `look` 'auto' → 'photo' when generated footage is asked for every beat
 * (or every product beat) and the brand kit has a product picture, else 'flat'. An unknown look throws. Pure.
 */
export function resolveLook(look, { generatedShot = null, hasProduct = false } = {}) {
  if (look == null || look === 'flat') return 'flat';
  if (look === 'photo') return 'photo';
  if (look === 'auto') { const b = generatedShot && typeof generatedShot === 'object' ? generatedShot.beats : null; return generatedShot && hasProduct && (b === 'all' || b === 'product') ? 'photo' : 'flat'; }
  throw new Error(`unknown look "${String(look).slice(0, 30)}" (known: ${LOOKS.join(', ')}, auto)`);
}

// ── the nouns a line says ─────────────────────────────────────────────────────────────────────────────────────────

/** Words that are never the thing a shot shows: function words, pronouns, common verbs, adverbs and adjectives. */
const NOT_NOUN = new Set(`a an the and or but nor so yet of for to in on at by from with without into onto over under up down out off away about above below
across after before behind between through during until while as than then like unlike via per your you yours our ours we us my me mine i he him his she her hers it its they them their theirs this that these those
there here who whom whose which what when where why how all any both each every few more most other some such no not only own same too very just also even ever never always often still again once
is are was were be been being am do does did done doing have has had having get gets got getting make makes made making take takes took taking let lets keep keeps kept give gives gave go goes went gone going
come comes came coming see sees saw seen hear hears heard say says said know knows knew think thinks thought want wants feel feels felt find finds found need needs stop stops stopped start starts
follow follows followed put puts goes way ways thing things lot fold folds folded turn turns turned bring brings brought hold holds held matter matters run runs ran fade fades faded meet meets met carry carries carried shine shines play plays use uses used
can could will would shall should may might must new old good great best better big small little long short high low loud quiet soft hard easy fast slow right left real true full
single whole every-day everyday today tonight tomorrow yesterday now later soon one two three four five six seven eight nine ten hundred thousand first last next ready
s t ll ve re d m don won can't won't don't it's that's let's`.split(/\s+/));

/**
 * The nouns a line says that a picture can show, in order, lower case, at most `max`: content words that are not
 * function words, pronouns or common verbs/adjectives ("Horns, drills and sirens never stop." → horns, drills, sirens).
 * A heuristic (no tagger): a word of 3+ letters not on the NOT_NOUN list. Deterministic. Pure.
 */
export function lineNouns(line, { max = 5, exclude = [] } = {}) {
  const ex = new Set(exclude.map(x => String(x).toLowerCase()));
  const out = [];
  for (const raw of String(line || '').toLowerCase().replace(/[’']/g, "'").match(/[a-z][a-z'-]*/g) || []) {
    const w = raw.replace(/'s$/, '').replace(/^-+|-+$/g, '');
    if (w.length < 3 || NOT_NOUN.has(w) || ex.has(w) || /ly$/.test(w) || out.includes(w)) continue;
    out.push(w);
    if (out.length >= max) break;
  }
  return out;
}

const said = (text, w) => { const t = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9 -]/g, ' ').replace(/\s+/g, ' ')} `; return t.includes(` ${w} `) || t.includes(` ${w}s `) || (w.endsWith('s') && t.includes(` ${w.slice(0, -1)} `)); };

/**
 * Does a prompt carry its line's key nouns? `nouns`: the line's nouns (lineNouns ∪ the caller's key nouns). Every
 * noun must be in the prompt OUTSIDE the quoted line itself ("The moment: …" repeats the line, so it does not count:
 * the prompt has to ask for the thing). { ok, nouns, shown, misses }. Pure.
 */
export function promptRelevance(prompt, nouns, { line = null } = {}) {
  let body = String(prompt || '');
  const quoted = line != null ? String(line).replace(/[\u0000-\u001f\u007f`"\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : null;
  body = quoted && body.includes(`The moment: ${quoted}`) ? body.replace(`The moment: ${quoted}`, ' ') : body.replace(/The moment:[^.]*(\.|$)/i, ' ');
  const list = [...new Set((nouns || []).map(n => String(n).toLowerCase()).filter(Boolean))];
  const misses = list.filter(n => !said(body, n));
  return { ok: misses.length === 0, nouns: list, shown: list.filter(n => !misses.includes(n)), misses };
}

// ── the photographic look ─────────────────────────────────────────────────────────────────────────────────────────

const mix = (a, b, k) => { const p = x => [1, 3, 5].map(i => parseInt(x.slice(i, i + 2), 16)); const A = p(a), B = p(b); return `rgb(${A.map((v, i) => Math.round(v + (B[i] - v) * k)).join(',')})`; };
const grey = hex => { const v = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)), m = (v[0] + v[1] + v[2]) / 3; return `#${v.map(x => Math.round(m + (x - m) * 0.18).toString(16).padStart(2, '0')).join('')}`; };

/**
 * A plain photographic studio backdrop (a seamless paper sweep under a soft key light): the wall lit from above,
 * falling off to the sides, a floor that catches the light, fine grain. Its colours are the setting's sky turned
 * almost grey, so it suits the brief's world without being a drawing. Deterministic. Canvas.
 */
export function studioBackdrop(width, height, { setting = 'room', seed = 7 } = {}) {
  const S = SETTINGS[setting] || SETTINGS.room, top = grey(S.sky[0]), bottom = grey(S.sky[1]);
  const cv = createCanvas(width, height), g = cv.getContext('2d');
  const wall = g.createLinearGradient(0, 0, 0, height);
  wall.addColorStop(0, mix(top, '#202226', 0.55)); wall.addColorStop(0.62, mix(bottom, '#8a8c90', 0.55)); wall.addColorStop(1, mix(bottom, '#3a3c40', 0.5));
  g.fillStyle = wall; g.fillRect(0, 0, width, height);
  const key = g.createRadialGradient(width / 2, height * 0.42, Math.min(width, height) * 0.05, width / 2, height * 0.5, Math.max(width, height) * 0.75);
  key.addColorStop(0, 'rgba(255,250,240,0.42)'); key.addColorStop(0.55, 'rgba(255,250,240,0.10)'); key.addColorStop(1, 'rgba(0,0,0,0.45)');
  g.fillStyle = key; g.fillRect(0, 0, width, height);
  // grain: a deterministic hash, ±5 levels, so the backdrop reads as a photograph and not a flat fill
  const img = g.getImageData(0, 0, width, height), d = img.data;
  let s = seed >>> 0 || 1;
  for (let i = 0; i < d.length; i += 4) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; const n = ((s >>> 0) % 11) - 5; d[i] = Math.max(0, Math.min(255, d[i] + n)); d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + n)); d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + n)); }
  g.putImageData(img, 0, 0);
  return cv;
}

/** The photo caption's font: a plain sans, medium weight (not the flat look's black display face). */
export const PHOTO_FONT = `'Segoe UI', 'Helvetica Neue', Arial, sans-serif`;
/** The photo caption's centre line, as a share of the height (the flat caption's own place, so end-card layouts still clear it). */
export const PHOTO_CAPTION_Y = Object.freeze({ '16:9': 0.92, '9:16': 0.84, '1:1': 0.86 });
export const photoCaptionSize = (format, w, h) => Math.round((format === '9:16' ? 62 : format === '1:1' ? 54 : 50) * (Math.min(w, h) / 1080));

/**
 * The photographic caption: the words on one line in a plain medium-weight sans, white with a soft shadow, on a
 * translucent dark band behind the line (a lower third), the word being spoken full white and the others at 72 %.
 * No outline stroke, no yellow, nothing drawn. Draws on `ctx`; returns the band's box.
 */
export function drawPhotoCaption(ctx, words, hot, { format = '16:9', w, h, alpha = 1 } = {}) {
  if (!words?.length) return null;
  const size = photoCaptionSize(format, w, h), y = h * (PHOTO_CAPTION_Y[format] || 0.9);
  ctx.save(); ctx.globalAlpha = alpha; ctx.font = `600 ${size}px ${PHOTO_FONT}`; ctx.textBaseline = 'middle';
  const gap = size * 0.28, widths = words.map(x => ctx.measureText(String(x)).width), total = widths.reduce((a, b) => a + b, 0) + gap * (words.length - 1);
  const padX = size * 0.6, padY = size * 0.34, bx = (w - total) / 2 - padX, by = y - size / 2 - padY, bw = total + 2 * padX, bh = size + 2 * padY;
  ctx.fillStyle = 'rgba(12,14,18,0.55)';
  const r = bh * 0.2; ctx.beginPath(); ctx.moveTo(bx + r, by); ctx.arcTo(bx + bw, by, bx + bw, by + bh, r); ctx.arcTo(bx + bw, by + bh, bx, by + bh, r); ctx.arcTo(bx, by + bh, bx, by, r); ctx.arcTo(bx, by, bx + bw, by, r); ctx.closePath(); ctx.fill();
  ctx.shadowColor = 'rgba(0,0,0,0.5)'; ctx.shadowBlur = size * 0.12; ctx.shadowOffsetY = size * 0.04;
  let x = (w - total) / 2;
  words.forEach((wd, i) => { ctx.fillStyle = i === hot || hot == null || hot < 0 ? '#ffffff' : 'rgba(255,255,255,0.72)'; ctx.fillText(String(wd), x, y); x += widths[i] + gap; });
  ctx.restore();
  return { x: bx, y: by, w: bw, h: bh };
}

// ── ffmpeg helpers ────────────────────────────────────────────────────────────────────────────────────────────────

const ff = (args, { timeoutMs = 600_000 } = {}) => new Promise((res, rej) => {
  const p = spawn('ffmpeg', ['-hide_banner', '-nostats', ...args], { windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; const timer = setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, timeoutMs);
  p.stderr.on('data', d => { err = (err + d).slice(-8000); }); p.on('error', e => { clearTimeout(timer); rej(e); });
  p.on('close', c => { clearTimeout(timer); c === 0 ? res(err) : rej(new Error(`ffmpeg exited ${c}: ${err.trim().slice(-300)}`)); });
});

/**
 * SSIM (luma, ffmpeg's `ssim` filter, "All") between a start still (PNG file) and the first frame of a clip, both
 * scaled to the clip's size. 0–1; higher is closer.
 */
export async function startFrameSsim(clipFile, stillFile, { width, height } = {}) {
  const size = width && height ? `${width}:${height}` : '960:544';
  const out = await ff(['-i', clipFile, '-i', stillFile, '-filter_complex', `[0:v]select='eq(n\\,0)',scale=${size}:flags=bicubic,format=gray,setsar=1[a];[1:v]scale=${size}:flags=bicubic,format=gray,setsar=1[b];[a][b]ssim`, '-frames:v', '1', '-f', 'null', '-'], { timeoutMs: 120_000 });
  const m = /All:([0-9.]+)/.exec(out);
  if (!m) throw new Error('ffmpeg reported no SSIM');
  return +Number(m[1]).toFixed(4);
}

/**
 * A photo still as a clip: `seconds` long at `fps`, a slow push-in (4 % over the clip) centred on the frame. The
 * photo look's fallback for a beat with no generated footage: a photograph, never a cartoon.
 */
export async function stillClip(stillFile, outFile, { seconds = 5, width = 960, height = 544, fps = 24 } = {}) {
  const n = Math.max(2, Math.round(seconds * fps));
  await ff(['-y', '-loop', '1', '-i', stillFile, '-vf', `scale=${width * 2}:${height * 2}:flags=lanczos,zoompan=z='1+0.04*on/${n}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${n}:s=${width}x${height}:fps=${fps},format=yuv420p`,
    '-frames:v', String(n), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', outFile], { timeoutMs: 300_000 });
  return outFile;
}

/**
 * The flat look's pass over a generated clip, so it reads as the same drawn world: edge-preserving smoothing
 * (bilateral), `levels` colour levels per channel (posterised flat fills), a saturation lift, and dark outlines from
 * an edge pass multiplied over it. Same size, frame rate and length.
 */
export async function stylizeClip(inFile, outFile, { levels = FLAT_LEVELS } = {}) {
  const L = Math.max(2, Math.min(16, Math.round(levels))), step = 255 / (L - 1);
  const q = `'clip(round(val/${step.toFixed(4)})*${step.toFixed(4)},0,255)'`;
  const graph = `[0:v]format=gbrp,split[c][e];[c]bilateral=sigmaS=6:sigmaR=0.12,bilateral=sigmaS=4:sigmaR=0.1,eq=saturation=1.25,lutrgb=r=${q}:g=${q}:b=${q}[p];`
    + `[e]format=gray,gblur=sigma=1.2,edgedetect=low=0.08:high=0.22,negate,format=gbrp[o];[p][o]blend=all_mode=multiply,format=yuv420p[v]`;
  await ff(['-y', '-i', inFile, '-filter_complex', graph, '-map', '[v]', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', outFile], { timeoutMs: 600_000 });
  return { file: outFile, levels: L, method: `bilateral smoothing, ${L} levels per channel, outlines from an edge pass` };
}
