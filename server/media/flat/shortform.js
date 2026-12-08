/**
 * Short-form style kit for the flat renderer (render.js `shortform` option, commercial.js `style: 'shortform'`):
 *   - a hook card on frame 1 (no dip from black): the hook in big type on a dark panel, until the first line ends;
 *   - karaoke captions: each caption group's words appear one by one as they are spoken, the spoken one in yellow;
 *   - a new visual beat every 3–5 s: every shot cut is a beat, and a shot longer than 5 s gets punch-ins (a 12 % zoom
 *     that holds until the next beat) so no stretch runs longer than 5 s without a new picture;
 *   - a loop ending: the last 0.5 s cross-fades back into frame 1, so the last frame is the first and a replay is seamless;
 *   - all text (hook card, captions, an end-card tagline) placed inside the platform safe zone and checked against it
 *     with the pixels actually drawn (each box is the bounding box of the element's own painted pixels).
 *
 * The overlay is drawn with the canvas itself (not inside the scene SVG), so the boxes measured here are the pixels
 * the film shows. CPU only: @napi-rs/canvas (Skia), no model, no GPU.
 */
import { createCanvas } from '@napi-rs/canvas';
import { FONT } from './scene.js';
import { DEFAULT_BANDS, checkSafeZone } from '../safe-zone.js';

export const SHORTFORM = Object.freeze({ beatMin: 3, beatMax: 5, punch: 1.12, loopSeconds: 0.5, hookMinSeconds: 1.5, hookMaxSeconds: 4, hookFade: 0.2 });
const YELLOW = '#ffe066', INK = '#0b0b1a';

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
 * `beatMax`; alternate punch-ins zoom in and back out). `skip`: shot indices that get no punch-in (an end card). Pure.
 * @param spans [{ from, to }]
 * @returns [{ at, shot, kind: 'cut'|'punch', zoom }]
 */
export function planBeats(spans, seconds, { beatMax = SHORTFORM.beatMax, punch = SHORTFORM.punch, skip = [] } = {}) {
  const beats = [];
  spans.forEach((s, k) => {
    const to = Math.min(s.to, seconds); beats.push({ at: s.from, shot: k, kind: 'cut', zoom: 1 });
    const len = to - s.from;
    if (len > beatMax && !skip.includes(k)) {
      const n = Math.ceil(len / beatMax) - 1;
      for (let j = 1; j <= n; j++) beats.push({ at: s.from + j * len / (n + 1), shot: k, kind: 'punch', zoom: j % 2 ? punch : 1 });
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
export function hookLayout(ctx, text, { w, h, safe }) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean), unit = Math.min(w, h) / 1080;
  const pad = Math.round(36 * unit), maxW = safe.w - 2 * pad - 8;
  let size = Math.round(100 * unit), lines = [];
  for (; size >= Math.round(44 * unit); size -= 4) {
    ctx.font = `900 ${size}px ${FONT}`; lines = wrap(ctx, words, maxW);
    if (lines.length <= 3 && lines.every(l => ctx.measureText(l).width <= maxW)) break;
  }
  size = Math.max(size, Math.round(44 * unit)); ctx.font = `900 ${size}px ${FONT}`; lines = wrap(ctx, words, maxW);
  const lineH = Math.round(size * 1.16), textW = Math.max(...lines.map(l => ctx.measureText(l).width), 0);
  const panel = { w: textW + 2 * pad, h: lines.length * lineH + 2 * pad };
  panel.x = safe.x + safe.w / 2 - panel.w / 2; panel.y = safe.y + Math.max(0, Math.min(safe.h * 0.08, safe.h - panel.h));
  return { size, lines, lineH, pad, panel, cx: safe.x + safe.w / 2 };
}
export function drawHook(ctx, L, alpha = 1) {
  if (alpha <= 0) return;
  ctx.save(); ctx.globalAlpha = alpha;
  const { x, y, w, h } = L.panel, r = Math.min(28, h / 4);
  ctx.fillStyle = 'rgba(11,11,26,0.88)'; ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.fill();
  ctx.fillStyle = YELLOW; ctx.fillRect(x + L.pad, y + L.pad * 0.45, Math.min(w - 2 * L.pad, L.size * 1.6), Math.max(4, L.size * 0.08));
  ctx.font = `900 ${L.size}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic'; ctx.fillStyle = '#ffffff';
  L.lines.forEach((line, i) => ctx.fillText(line, L.cx, y + L.pad + i * L.lineH + L.size * 0.9));
  ctx.restore();
}

/** Caption layout for one group: words side by side, the type shrunk until the group fits the safe width; low in the safe zone. */
export function captionLayout(ctx, words, { w, h, safe }) {
  const unit = Math.min(w, h) / 1080, maxW = safe.w * 0.92;
  let size = Math.round(84 * unit), widths = [], space = 0, total = 0;
  for (; size >= Math.round(40 * unit); size -= 2) {
    ctx.font = `900 ${size}px ${FONT}`; space = ctx.measureText(' ').width; widths = words.map(x => ctx.measureText(x).width);
    total = widths.reduce((a, b) => a + b, 0) + space * Math.max(0, words.length - 1);
    if (total <= maxW) break;
  }
  size = Math.max(size, Math.round(40 * unit));
  const cx = safe.x + safe.w / 2, y = safe.y + safe.h - Math.max(24 * unit, size * 0.5);
  const xs = []; let x = cx - total / 2; for (const wd of widths) { xs.push(x); x += wd + space; }
  return { size, y, xs, widths };
}
/** Karaoke: words 0..hot drawn (the rest not yet), the word being spoken in yellow. `hot` = words.length − 1 draws all. */
export function drawCaption(ctx, L, words, hot) {
  if (hot < 0) return;
  ctx.save(); ctx.font = `900 ${L.size}px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round'; ctx.lineWidth = L.size * 0.22; ctx.strokeStyle = INK;
  for (let i = 0; i <= hot && i < words.length; i++) { ctx.strokeText(words[i], L.xs[i], L.y); ctx.fillStyle = i === hot ? YELLOW : '#ffffff'; ctx.fillText(words[i], L.xs[i], L.y); }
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
 * `opts`: { hook (text; default the first line), bands, loopSeconds, beatMax, punch }; `endShot`: the end card's shot
 * index (no punch-ins there) or −1.
 * @returns {{ frame(ctx, canvas, { n, t, total, fps, caption }), addBox(kind, box), report() }}
 */
export function prepareShortform({ w, h, shots, timeline, seconds, opts = {}, endShot = -1 }) {
  const o = { ...SHORTFORM, ...opts }, bands = bandsFor(w, h, o.bands), safe = safeRect(w, h, o.bands);
  const scratch = createCanvas(w, h), mctx = scratch.getContext('2d');
  const hookText = clipWords(String(o.hook || shots[0]?.say || '').replace(/\s+/g, ' ').trim(), 120);
  const hookUntil = Math.min(seconds, Math.max(o.hookMinSeconds, Math.min(o.hookMaxSeconds, timeline.spans[0]?.to ?? o.hookMinSeconds)));
  const hook = hookText ? hookLayout(mctx, hookText, { w, h, safe }) : null;
  const boxes = [];
  if (hook) boxes.push({ kind: 'hook card', box: paintedBox(scratch, w, h, g => drawHook(g, hook, 1)) });
  const caps = timeline.captions.map((c, i) => {
    const L = captionLayout(mctx, c.words, { w, h, safe });
    boxes.push({ kind: `caption ${i + 1}`, box: paintedBox(scratch, w, h, g => drawCaption(g, L, c.words, c.words.length - 1)) });
    return L;
  });
  const beats = planBeats(timeline.spans, seconds, { beatMax: o.beatMax, punch: o.punch, skip: endShot >= 0 ? [endShot] : [] });
  const zoomAt = t => { let z = 1; for (const b of beats) { if (b.at <= t + 1e-9) z = b.zoom; else break; } return z; };
  const hookAlpha = t => (t < hookUntil - o.hookFade ? 1 : Math.max(0, (hookUntil - t) / o.hookFade));
  const loopFrom = seconds - o.loopSeconds;
  let first = null, firstSig = null, lastSig = null, partialFrames = 0, hookOnFrame1 = false;
  const zoomCanvas = createCanvas(w, h), zctx = zoomCanvas.getContext('2d');
  return {
    hookText, hookUntil, beats, safe, bands,
    /** Finish frame n on `ctx` (the scene already drawn without captions): zoom, overlays, loop blend. */
    frame(ctx, canvas, { n, t, total, fps, caption }) {
      const z = zoomAt(t);
      if (z !== 1) { zctx.clearRect(0, 0, w, h); zctx.drawImage(canvas, 0, 0); const cx = w / 2, cy = h * 0.55; ctx.drawImage(zoomCanvas, cx - cx * z, cy - cy * z, w * z, h * z); }
      const a = hook ? hookAlpha(t) : 0;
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
        loop: { seconds: o.loopSeconds, diff: firstSig && lastSig ? +sigDiff(firstSig, lastSig).toFixed(3) : null }, boxes };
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
