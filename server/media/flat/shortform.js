/**
 * Short-form style kit for the flat renderer (render.js `shortform` option, commercial.js `style: 'shortform'`):
 *   - a hook card on frame 1 (no dip from black): the hook in big type on a dark panel, until the first line ends;
 *   - karaoke captions: each caption group's words appear one by one as they are spoken, the spoken one in yellow;
 *   - a new visual beat every 3–5 s: every shot cut is a beat, and a shot longer than 5 s gets punch-ins (a 12 % zoom
 *     that holds until the next beat) so no stretch runs longer than 5 s without a new picture;
 *   - a loop ending: the last 0.5 s cross-fades back into frame 1, so the last frame is the first and a replay is seamless;
 *   - all text (hook card, captions, an end-card tagline) placed inside the platform safe zone and checked against it
 *     with the pixels actually drawn (each box is the bounding box of the element's own painted pixels);
 *   - a brand kit (`brand`): its colours and typeface for the hook card and captions, its logo on the hook card and as a
 *     small bug in the safe zone's corner; the end card is laid out inside the same safe zone (endcard.js `bands`) and,
 *     held longer than 5 s, gets 'card' beats (its logo and product pump) instead of zooms.
 *
 * The overlay is drawn with the canvas itself (not inside the scene SVG), so the boxes measured here are the pixels
 * the film shows. CPU only: @napi-rs/canvas (Skia), no model, no GPU.
 */
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import { createHash } from 'node:crypto';
import { FONT } from './scene.js';
import { DEFAULT_BANDS, checkSafeZone } from '../safe-zone.js';

export const SHORTFORM = Object.freeze({ beatMin: 3, beatMax: 5, punch: 1.12, loopSeconds: 0.5, hookMinSeconds: 1.5, hookMaxSeconds: 4, hookFade: 0.2 });
const YELLOW = '#ffe066', INK = '#0b0b1a';
/** The overlay's look when no brand kit is given: exactly what the short-form kit always drew. */
export const DEFAULT_LOOK = Object.freeze({ accent: YELLOW, ink: INK, panel: 'rgba(11,11,26,0.88)', text: '#ffffff', font: FONT });

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const hexRgb = c => { const x = c.length === 4 ? c.slice(1).split('').map(d => d + d).join('') : c.slice(1); return [0, 2, 4].map(i => parseInt(x.slice(i, i + 2), 16)); };
const luma = c => { const [r, g, b] = hexRgb(c); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const registeredFonts = new Map();
/**
 * A brand kit's look for the short-form overlay (R6 audit, client 4: short-form refused a brand kit). Colours from
 * `colors` ({ accent, panel, ink, text } or [panel, accent]; only #rgb / #rrggbb are taken), the typeface from
 * `fontFile` (a .ttf/.otf/.woff/.woff2 on disk, registered under a hashed alias) or `font` (a family name: letters,
 * digits, spaces, dashes). Anything missing or malformed keeps the default look, field by field. The panel is drawn at
 * 88 % opacity and the hook's type on it is white or the ink colour, whichever reads on that panel. Pure but for the
 * font registration.
 */
export function brandLook(brand = null) {
  if (!brand) return { ...DEFAULT_LOOK };
  const c = brand.colors, pick = v => (typeof v === 'string' && HEX.test(v.trim()) ? v.trim() : null);
  const o = Array.isArray(c) ? { panel: pick(c[0]), accent: pick(c[1]) }
    : c && typeof c === 'object' ? { accent: pick(c.accent), panel: pick(c.panel || c.primary), ink: pick(c.ink), text: pick(c.text) } : {};
  const look = { ...DEFAULT_LOOK, branded: true };
  if (o.accent) look.accent = o.accent;
  if (o.ink) look.ink = o.ink;
  if (o.panel) { const [r, g, b] = hexRgb(o.panel); look.panel = `rgba(${r},${g},${b},0.88)`; look.text = o.text || (luma(o.panel) > 150 ? look.ink : '#ffffff'); }
  else if (o.text) look.text = o.text;
  let family = null;
  const file = typeof brand.fontFile === 'string' ? brand.fontFile : null;
  if (file && /^\.(ttf|otf|woff2?)$/i.test(extname(file)) && existsSync(file)) {
    if (!registeredFonts.has(file)) {
      const alias = `BrandFont${createHash('sha256').update(file).digest('hex').slice(0, 10)}`;
      let ok = false; try { ok = !!GlobalFonts.registerFromPath(file, alias); } catch { ok = false; }
      registeredFonts.set(file, ok ? alias : null);
    }
    family = registeredFonts.get(file);
  }
  if (!family && typeof brand.font === 'string' && /^[A-Za-z0-9 -]{1,60}$/.test(brand.font.trim())) family = brand.font.trim();
  if (family) look.font = `'${family}', ${FONT}`;
  return look;
}

/** The safe-zone bands (px) for a frame of w×h: the 1080×1920 bands scaled to the frame. */
export function bandsFor(w = 1080, h = 1920, bands = {}) {
  const b = { ...DEFAULT_BANDS, ...(bands || {}) }, sx = w / 1080, sy = h / 1920;
  return { top: b.top * sy, bottom: b.bottom * sy, right: b.right * sx, left: b.left * sx };
}
/** The rectangle inside the bands. */
export function safeRect(w = 1080, h = 1920, bands = {}) {
  const b = bandsFor(w, h, bands);
  return { x: b.left, y: b.top, w: w - b.left - b.right, h: h - b.top - b.bottom };
}

/**
 * Beats: every shot cut, plus punch-ins inside a shot longer than `beatMax` (evenly spaced, so each stretch is at most
 * `beatMax`; alternate punch-ins zoom in and back out). `skip`: shot indices that must not zoom (an end card, whose
 * logo and product boxes are checked in place): they get 'card' beats at the same spacing instead — zoom 1, drawn by
 * the renderer as a pump of the end card's logo and product, so an end card longer than `beatMax` still gets a new beat
 * (R6 audit: a short-form end card ran 8.94 → 15 s with none). Pure.
 * @param spans [{ from, to }]
 * @returns [{ at, shot, kind: 'cut'|'punch'|'card', zoom }]
 */
export function planBeats(spans, seconds, { beatMax = SHORTFORM.beatMax, punch = SHORTFORM.punch, skip = [] } = {}) {
  const beats = [];
  spans.forEach((s, k) => {
    const to = Math.min(s.to, seconds); beats.push({ at: s.from, shot: k, kind: 'cut', zoom: 1 });
    const len = to - s.from;
    if (len > beatMax) {
      const n = Math.ceil(len / beatMax) - 1, card = skip.includes(k);
      for (let j = 1; j <= n; j++) beats.push(card ? { at: s.from + j * len / (n + 1), shot: k, kind: 'card', zoom: 1 } : { at: s.from + j * len / (n + 1), shot: k, kind: 'punch', zoom: j % 2 ? punch : 1 });
    }
  });
  return beats.sort((a, b) => a.at - b.at);
}
/** The stretches between beats (and from the last beat to the end). Pure. */
export function beatGaps(beats, seconds) {
  const at = beats.map(b => b.at);
  return at.map((t, i) => +((i + 1 < at.length ? at[i + 1] : seconds) - t).toFixed(4));
}

/** At most `max` characters, cut at a word boundary (a single word longer than `max` is cut, there being no boundary). Pure. */
export function clipWords(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1), sp = cut.lastIndexOf(' ');
  return sp > 0 ? cut.slice(0, sp).trim() : s.slice(0, max);
}

function wrap(ctx, words, maxW) {
  const lines = []; let cur = '';
  for (const w of words) { const next = cur ? `${cur} ${w}` : w; if (cur && ctx.measureText(next).width > maxW) { lines.push(cur); cur = w; } else cur = next; }
  if (cur) lines.push(cur);
  return lines;
}

/** Hook card layout: the biggest type (≤ 3 lines) that fits the safe width; the panel near the top of the safe zone. */
export function hookLayout(ctx, text, { w, h, safe, look = DEFAULT_LOOK, logo = null }) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean), unit = Math.min(w, h) / 1080;
  const pad = Math.round(36 * unit), maxW = safe.w - 2 * pad - 8;
  let size = Math.round(100 * unit), lines = [];
  for (; size >= Math.round(44 * unit); size -= 4) {
    ctx.font = `900 ${size}px ${look.font}`; lines = wrap(ctx, words, maxW);
    if (lines.length <= 3 && lines.every(l => ctx.measureText(l).width <= maxW)) break;
  }
  size = Math.max(size, Math.round(44 * unit)); ctx.font = `900 ${size}px ${look.font}`; lines = wrap(ctx, words, maxW);
  const lineH = Math.round(size * 1.16), textW = Math.max(...lines.map(l => ctx.measureText(l).width), 0);
  // a brand logo rides at the top of the hook card, inside the panel, above the type
  let logoBox = null;
  if (logo?.width > 0 && logo?.height > 0) { const lh = Math.round(size * 1.1), lw = Math.min(maxW, lh * logo.width / logo.height); logoBox = { w: lw, h: lw * logo.height / logo.width }; }
  const top = logoBox ? logoBox.h + pad * 0.5 : 0;
  const panel = { w: Math.max(textW, logoBox?.w || 0) + 2 * pad, h: lines.length * lineH + 2 * pad + top };
  panel.x = safe.x + safe.w / 2 - panel.w / 2; panel.y = safe.y + Math.max(0, Math.min(safe.h * 0.08, safe.h - panel.h));
  return { size, lines, lineH, pad, panel, cx: safe.x + safe.w / 2, look, logo: logoBox ? logo : null, logoBox, top };
}
export function drawHook(ctx, L, alpha = 1) {
  if (alpha <= 0) return;
  const look = L.look || DEFAULT_LOOK, top = L.top || 0;
  ctx.save(); ctx.globalAlpha = alpha;
  const { x, y, w, h } = L.panel, r = Math.min(28, h / 4);
  ctx.fillStyle = look.panel; ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.fill();
  if (L.logo && L.logoBox) ctx.drawImage(L.logo.canvas || L.logo, L.cx - L.logoBox.w / 2, y + L.pad * 0.8, L.logoBox.w, L.logoBox.h);
  ctx.fillStyle = look.accent; ctx.fillRect(x + L.pad, y + top + L.pad * 0.45, Math.min(w - 2 * L.pad, L.size * 1.6), Math.max(4, L.size * 0.08));
  ctx.font = `900 ${L.size}px ${look.font}`; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic'; ctx.fillStyle = look.text;
  L.lines.forEach((line, i) => ctx.fillText(line, L.cx, y + top + L.pad + i * L.lineH + L.size * 0.9));
  ctx.restore();
}

/**
 * The band any short-form caption group can occupy (the largest type, its stroke and descenders), where
 * captionLayout puts it: an end card drawn with the short-form kit keeps its logo, product and tagline above it. Pure.
 */
export function captionBand(w = 1080, h = 1920, bands = {}) {
  const safe = safeRect(w, h, bands), unit = Math.min(w, h) / 1080, size = Math.round(84 * unit), y = safe.y + safe.h - Math.max(24 * unit, size * 0.5);
  const top = Math.max(safe.y, y - size * 1.08), bottom = Math.min(safe.y + safe.h, y + size * 0.42);
  return { x: safe.x, y: +top.toFixed(1), w: safe.w, h: +(bottom - top).toFixed(1) };
}

/** Caption layout for one group: words side by side, the type shrunk until the group fits the safe width; low in the safe zone. */
export function captionLayout(ctx, words, { w, h, safe, look = DEFAULT_LOOK }) {
  const unit = Math.min(w, h) / 1080, maxW = safe.w * 0.92;
  let size = Math.round(84 * unit), widths = [], space = 0, total = 0;
  for (; size >= Math.round(40 * unit); size -= 2) {
    ctx.font = `900 ${size}px ${look.font}`; space = ctx.measureText(' ').width; widths = words.map(x => ctx.measureText(x).width);
    total = widths.reduce((a, b) => a + b, 0) + space * Math.max(0, words.length - 1);
    if (total <= maxW) break;
  }
  size = Math.max(size, Math.round(40 * unit));
  const cx = safe.x + safe.w / 2, y = safe.y + safe.h - Math.max(24 * unit, size * 0.5);
  const xs = []; let x = cx - total / 2; for (const wd of widths) { xs.push(x); x += wd + space; }
  return { size, y, xs, widths, look };
}
/** Karaoke: words 0..hot drawn (the rest not yet), the word being spoken in the accent (yellow unless a brand kit says). `hot` = words.length − 1 draws all. */
export function drawCaption(ctx, L, words, hot) {
  if (hot < 0) return;
  const look = L.look || DEFAULT_LOOK;
  ctx.save(); ctx.font = `900 ${L.size}px ${look.font}`; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round'; ctx.lineWidth = L.size * 0.22; ctx.strokeStyle = look.ink;
  for (let i = 0; i <= hot && i < words.length; i++) { ctx.strokeText(words[i], L.xs[i], L.y); ctx.fillStyle = i === hot ? look.accent : '#ffffff'; ctx.fillText(words[i], L.xs[i], L.y); }
  ctx.restore();
}

/** The bounding box of what `draw` paints on an empty w×h canvas (alpha > 8), or an empty box. */
function paintedBox(scratch, w, h, draw) {
  const g = scratch.getContext('2d'); g.clearRect(0, 0, w, h); draw(g);
  const d = g.getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) { const row = y * w * 4; for (let x = 0; x < w; x++) if (d[row + x * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; y1 = y; } }
  return x1 < 0 ? { x: 0, y: 0, w: 0, h: 0 } : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}
const sigOf = (data, w, h) => { const out = new Float32Array(144); for (let y = 0; y < 9; y++) for (let x = 0; x < 16; x++) { const i = (Math.floor((y + 0.5) * h / 9) * w + Math.floor((x + 0.5) * w / 16)) * 4; out[y * 16 + x] = 0.3 * data[i] + 0.59 * data[i + 1] + 0.11 * data[i + 2]; } return out; };
const sigDiff = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]); return d / a.length; };

/**
 * Everything the renderer needs for one short-form film of one shape. `timeline`: render.js buildTimeline's result;
 * `opts`: { hook (text; default the first line), bands, loopSeconds, beatMax, punch, brand (a brand kit: its colours
 * and typeface for the overlay, brandLook) }; `endShot`: the end card's shot index (no zoom there: 'card' beats) or −1;
 * `logo`: the brand logo as loaded (drawn on the hook card, and as a small bug in the safe zone's top-right corner
 * after the hook and before the end card), or null.
 * @returns {{ frame(ctx, canvas, { n, t, total, fps, caption, endCard }), cardBeatAge(t), addBox(kind, box), report() }}
 */
export function prepareShortform({ w, h, shots, timeline, seconds, opts = {}, endShot = -1, logo = null }) {
  const o = { ...SHORTFORM, ...opts }, bands = bandsFor(w, h, o.bands), safe = safeRect(w, h, o.bands);
  const look = o.brand ? brandLook(o.brand) : DEFAULT_LOOK, mark = o.brand && logo?.width > 0 && logo?.height > 0 ? logo : null;
  const scratch = createCanvas(w, h), mctx = scratch.getContext('2d');
  const hookText = clipWords(String(o.hook || shots[0]?.say || '').replace(/\s+/g, ' ').trim(), 120);
  const hookUntil = Math.min(seconds, Math.max(o.hookMinSeconds, Math.min(o.hookMaxSeconds, timeline.spans[0]?.to ?? o.hookMinSeconds)));
  const hook = hookText ? hookLayout(mctx, hookText, { w, h, safe, look, logo: mark }) : null;
  const boxes = [];
  if (hook) boxes.push({ kind: 'hook card', box: paintedBox(scratch, w, h, g => drawHook(g, hook, 1)) });
  const caps = timeline.captions.map((c, i) => {
    const L = captionLayout(mctx, c.words, { w, h, safe, look });
    boxes.push({ kind: `caption ${i + 1}`, box: paintedBox(scratch, w, h, g => drawCaption(g, L, c.words, c.words.length - 1)) });
    return L;
  });
  // the logo bug: top-right of the safe zone, about 12 % of the short side, on the shots between the hook and the end card
  let bug = null;
  if (mark) {
    const side = Math.round(Math.min(w, h) * 0.12), r = Math.min(side / mark.width, side / mark.height), bw = mark.width * r, bh = mark.height * r;
    bug = { x: safe.x + safe.w - bw, y: safe.y, w: bw, h: bh };
    boxes.push({ kind: 'logo bug', box: paintedBox(scratch, w, h, g => g.drawImage(mark.canvas || mark, bug.x, bug.y, bug.w, bug.h)) });
  }
  const beats = planBeats(timeline.spans, seconds, { beatMax: o.beatMax, punch: o.punch, skip: endShot >= 0 ? [endShot] : [] });
  const cards = beats.filter(b => b.kind === 'card').map(b => b.at);
  const zoomAt = t => { let z = 1; for (const b of beats) { if (b.at <= t + 1e-9) z = b.zoom; else break; } return z; };
  const hookAlpha = t => (t < hookUntil - o.hookFade ? 1 : Math.max(0, (hookUntil - t) / o.hookFade));
  const loopFrom = seconds - o.loopSeconds;
  let first = null, firstSig = null, lastSig = null, partialFrames = 0, hookOnFrame1 = false;
  const zoomCanvas = createCanvas(w, h), zctx = zoomCanvas.getContext('2d');
  return {
    hookText, hookUntil, beats, safe, bands, look,
    /** Seconds since the latest 'card' beat at or before `t` (the end card pumps its logo and product then), or null. */
    cardBeatAge(t) { let at = null; for (const c of cards) if (c <= t + 1e-9) at = c; return at == null ? null : t - at; },
    /** Finish frame n on `ctx` (the scene already drawn without captions): zoom, overlays, loop blend. */
    frame(ctx, canvas, { n, t, total, fps, caption, endCard = false }) {
      const z = zoomAt(t);
      if (z !== 1) { zctx.clearRect(0, 0, w, h); zctx.drawImage(canvas, 0, 0); const cx = w / 2, cy = h * 0.55; ctx.drawImage(zoomCanvas, cx - cx * z, cy - cy * z, w * z, h * z); }
      const a = hook ? hookAlpha(t) : 0;
      if (bug && !endCard && t >= hookUntil) ctx.drawImage(mark.canvas || mark, bug.x, bug.y, bug.w, bug.h);
      if (a > 0) drawHook(ctx, hook, a);
      if (n === 0) hookOnFrame1 = a >= 1;
      if (caption && t >= hookUntil) {
        const c = timeline.captions[caption.index];
        drawCaption(ctx, caps[caption.index], c.words, caption.hot);
        if (caption.hot >= 0 && caption.hot < c.words.length - 1) partialFrames++;
      }
      if (n === 0) { first = createCanvas(w, h); first.getContext('2d').drawImage(canvas, 0, 0); firstSig = sigOf(ctx.getImageData(0, 0, w, h).data, w, h); }
      else if (first && t >= loopFrom) {
        const k = Math.min(1, (t - loopFrom + 1 / fps) / o.loopSeconds);
        ctx.save(); ctx.globalAlpha = k; ctx.drawImage(first, 0, 0); ctx.restore();
      }
      if (n === total - 1) lastSig = sigOf(ctx.getImageData(0, 0, w, h).data, w, h);
    },
    addBox(kind, box) { if (box) boxes.push({ kind, box: { x: box.x, y: box.y, w: box.w, h: box.h } }); },
    report() {
      return { width: w, height: h, bands, safe, hook: { text: hookText, until: +hookUntil.toFixed(3), shownOnFrame1: hookOnFrame1, box: boxes[0]?.kind === 'hook card' ? boxes[0].box : null, size: hook?.size ?? null },
        karaoke: { groups: timeline.captions.length, partialFrames }, beats: beats.map(b => ({ ...b, at: +b.at.toFixed(3) })), gaps: beatGaps(beats, seconds), beatMin: o.beatMin, beatMax: o.beatMax,
        loop: { seconds: o.loopSeconds, diff: firstSig && lastSig ? +sigDiff(firstSig, lastSig).toFixed(3) : null }, boxes,
        ...(look.branded ? { look: { accent: look.accent, panel: look.panel, text: look.text, font: look.font, logo: !!mark } } : {}) };
    },
  };
}

/** The style kit's checks, from render.js's `shortform` report. Every check is a measurement. Pure. */
export function shortformChecks(r) {
  const out = [], add = (name, ok, detail, hard = true) => out.push({ name, ok: !!ok, detail, hard });
  add('hook card on frame 1', r.hook?.shownOnFrame1 && r.hook.box?.w > 0, r.hook?.shownOnFrame1 ? `the hook card is on screen from frame 1 to ${r.hook.until} s` : 'frame 1 does not show the hook card');
  add('captions are karaoke, word by word', r.karaoke?.partialFrames > 0, `${r.karaoke?.groups ?? 0} caption groups, ${r.karaoke?.partialFrames ?? 0} frames show a group part-way through`);
  const gaps = r.gaps || [], worst = gaps.length ? Math.max(...gaps) : Infinity, least = gaps.length ? Math.min(...gaps) : 0;
  const short = gaps.filter(g => g < r.beatMin - 1e-6).length;
  add('a new beat every 3–5 s', worst <= r.beatMax + 1e-6, `${(r.beats || []).length} beats; stretches ${least.toFixed(1)}–${worst.toFixed(1)} s${short ? ` (${short} under ${r.beatMin} s: a line shorter than ${r.beatMin} s is its own beat)` : ''}`);
  add('loop ending: the last frame returns to the first', r.loop?.diff != null && r.loop.diff <= 2, r.loop?.diff != null ? `last frame differs from frame 1 by ${r.loop.diff} (of 255) after a ${r.loop.seconds} s cross-fade` : 'not measured');
  const boxes = r.boxes || [], v = checkSafeZone(boxes.map(b => b.box), { width: r.width, height: r.height, bands: r.bands });
  add('text clears the safe zone', v.ok, v.ok ? `${boxes.length} text boxes inside the bands (top ${Math.round(r.bands.top)}, bottom ${Math.round(r.bands.bottom)}, left ${Math.round(r.bands.left)}, right ${Math.round(r.bands.right)} px)`
    : v.violations.map(x => `${boxes[x.index]?.kind} sits in the ${x.band} band`).join('; '));
  return out;
}
