/**
 * Deliverables: a clip from the shelf made ready to hand over — a loudness preset hit by two-pass loudnorm and checked
 * by an independent ebur128 measurement, an optional end card (logo, tagline, legal line in the format's safe area),
 * and an optional ProRes 422 HQ master. Why (2026-12-07, PLAN R1-02 + R1-08): every film left the studio at whatever
 * loudness its own pass chose (sound-pass.js: one-pass loudnorm, −14 or −23), which a broadcaster rejects; and nothing
 * could close a commercial with the client's logo and type.
 *
 * Pure (tested): PRESETS, parseEbur128, checkDelivery, SAFE_AREAS, safeBox, endCardLayout, formatFor, deltaE.
 * ffmpeg: measureLoudness, normalizeToPreset, exportProRes, appendEndCard. Jobs: startDeliver / deliverJob (one at a
 * time, in memory). Route POST /api/looks/deliver, fleet tool looks.deliver. CPU only, no model, no network.
 *
 * Honest limits: loudness is measured, not listened to; a ProRes master of a 960×544 clip is a 960×544 ProRes file
 * (no upscale here); stems (dialogue/music/effects) are not split — the films are mixed before they reach the shelf.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { DATA_DIR } from '../config.js';
import { shelfFile, shelveClip } from './looks/convert.js';
import { noteMedia } from './media-meta.js';

// ── presets ──────────────────────────────────────────────────────────────────────────────────────────────────
/** Loudness targets: integrated loudness (LUFS/LKFS), true-peak ceiling (dBTP), the LRA asked of loudnorm, ±tolerance. */
export const PRESETS = {
  'broadcast-eu': { I: -23, TP: -1, LRA: 20, tolerance: 0.5, label: 'Broadcast, Europe (EBU R128: −23 LUFS, −1 dBTP)' },
  'broadcast-us': { I: -24, TP: -2, LRA: 20, tolerance: 0.5, label: 'Broadcast, US (ATSC A/85: −24 LKFS, −2 dBTP)' },
  streaming: { I: -14, TP: -1, LRA: 20, tolerance: 0.5, label: 'Streaming (−14 LUFS, −1 dBTP)' },
  social: { I: -14, TP: -1.5, LRA: 15, tolerance: 0.5, label: 'Social, phone speakers (−14 LUFS, −1.5 dBTP)' },
};
export const PRESET_NAMES = Object.keys(PRESETS);
const presetOf = name => {
  const p = PRESETS[name];
  if (!p) throw Object.assign(new Error(`unknown preset "${name}"; presets: ${PRESET_NAMES.join(', ')}`), { status: 400 });
  return p;
};

/** The summary block ffmpeg's ebur128 filter prints: {I, LRA, TP} or null. */
export function parseEbur128(text) {
  const s = String(text || ''), at = s.lastIndexOf('Summary:');
  if (at < 0) return null;
  const tail = s.slice(at), num = re => { const m = tail.match(re); return m ? Number(m[1]) : NaN; };
  const I = num(/I:\s*(-?[\d.]+|-inf)\s*LUFS/), LRA = num(/LRA:\s*(-?[\d.]+)\s*LU\b/), TP = num(/Peak:\s*(-?[\d.]+|-inf)\s*dBFS/);
  if (!Number.isFinite(I)) return null;
  return { I, LRA: Number.isFinite(LRA) ? LRA : null, TP: Number.isFinite(TP) ? TP : null };
}

/** Does a measurement meet the preset: |I − target| ≤ tolerance and true peak at or under the ceiling. */
export function checkDelivery(m, preset) {
  const p = presetOf(preset), dI = +(m.I - p.I).toFixed(2);
  const loudnessOk = Math.abs(dI) <= p.tolerance + 1e-9, peakOk = m.TP != null && m.TP <= p.TP + 1e-9;
  const why = [loudnessOk ? null : `${Math.abs(dI).toFixed(1)} LU ${dI > 0 ? 'too loud' : 'too quiet'} (${m.I} against ${p.I})`,
    peakOk ? null : `true peak ${m.TP} dBTP over the ${p.TP} ceiling`].filter(Boolean).join('; ');
  return { ok: loudnessOk && peakOk, loudnessOk, peakOk, deltaLU: dI, target: { I: p.I, TP: p.TP }, why: why || 'within the preset' };
}

// ── ffmpeg ───────────────────────────────────────────────────────────────────────────────────────────────────
const LIMIT_MS = 15 * 60_000;
function run(cmd, args, { input = null } = {}) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
    const out = [], err = []; let errLen = 0;
    const timer = setTimeout(() => p.kill('SIGKILL'), LIMIT_MS);
    p.stdout.on('data', d => out.push(d));
    p.stderr.on('data', d => { errLen += d.length; err.push(d); while (errLen > 2_000_000 && err.length > 1) errLen -= err.shift().length; });
    p.on('error', e => { clearTimeout(timer); rej(e); });
    p.on('close', c => { clearTimeout(timer); const e = Buffer.concat(err).toString(); c === 0 ? res({ out: Buffer.concat(out), err: e }) : rej(new Error(`${cmd} exited ${c}: ${e.slice(-400)}`)); });
    if (input) input(p.stdin);
  });
}
async function streams(path) {
  const j = JSON.parse((await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path])).out.toString());
  const v = (j.streams || []).find(s => s.codec_type === 'video'), a = (j.streams || []).find(s => s.codec_type === 'audio');
  const [fn, fd] = String(v?.avg_frame_rate || v?.r_frame_rate || '30/1').split('/').map(Number);
  return { seconds: Number(j.format?.duration || 0), video: v ? { codec: v.codec_name, w: v.width, h: v.height, fps: fd ? fn / fd : 30 } : null, audio: !!a };
}

/** Integrated loudness, LRA and true peak of a file's sound, measured by ebur128 (peak=true: 4× oversampled). */
export async function measureLoudness(path) {
  const { err } = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', path, '-vn', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-']);
  const m = parseEbur128(err);
  if (!m) throw new Error('ebur128 printed no summary (no sound?)');
  return m;
}

const loudnormJson = text => { const s = String(text), at = s.lastIndexOf('{'), end = s.lastIndexOf('}'); return JSON.parse(s.slice(at, end + 1)); };
const lin = db => 10 ** (db / 20);

/**
 * Two-pass loudnorm to a preset, then measured with ebur128; a measurement outside the preset gets a corrective gain
 * and an oversampled limiter, measured again (at most 3 corrections). The work is done on 48 kHz 24-bit WAV; the
 * final container's sound (AAC for .mp4, PCM for .mov) is measured once more, because AAC moves the true peak.
 * Video is copied when it is H.264/HEVC going into .mp4 or already ProRes going into .mov, else re-encoded.
 */
export async function normalizeToPreset(inPath, outPath, preset, { workDir = null } = {}) {
  const p = presetOf(preset), info = await streams(inPath);
  if (!info.audio) throw Object.assign(new Error('the clip has no sound to bring to a loudness preset'), { status: 400 });
  const dir = workDir || join(DATA_DIR, 'creations', `deliver-work-${randomUUID().slice(0, 8)}`); mkdirSync(dir, { recursive: true });
  const lossy = !/\.mov$/i.test(outPath), margin = lossy ? 0.6 : 0.15;           // AAC can lift the peak a few tenths
  const tpAim = p.TP - margin, before = await measureLoudness(inPath);
  // pass 1: loudnorm's own measurement
  const lra = Math.min(50, Math.max(p.LRA, Math.ceil((before.LRA || 0) + 1)));
  const base = `I=${p.I}:TP=${tpAim.toFixed(2)}:LRA=${lra}`;
  const m1 = loudnormJson((await run('ffmpeg', ['-hide_banner', '-nostats', '-i', inPath, '-vn', '-af', `loudnorm=${base}:print_format=json`, '-f', 'null', '-'])).err);
  // pass 2: the measured values handed back, linear when the gain allows it
  const wav = join(dir, 'norm.wav');
  const f2 = `loudnorm=${base}:measured_I=${m1.input_i}:measured_TP=${m1.input_tp}:measured_LRA=${m1.input_lra}:measured_thresh=${m1.input_thresh}:offset=${m1.target_offset}:linear=true:print_format=json,aresample=48000`;
  const r2 = loudnormJson((await run('ffmpeg', ['-hide_banner', '-nostats', '-y', '-i', inPath, '-vn', '-af', f2, '-c:a', 'pcm_s24le', '-ar', '48000', wav])).err);
  let passes = 2, cur = wav, m = await measureLoudness(cur);
  const fixes = [];
  const fit = mm => Math.abs(mm.I - p.I) <= p.tolerance * 0.6 && mm.TP <= tpAim + 0.05;
  for (let k = 0; k < 3 && !fit(m); k++) {
    const gain = +(p.I - m.I).toFixed(2), next = join(dir, `fix-${k}.wav`);
    // gain to the target, then a 4× oversampled limiter so inter-sample peaks stay under the aim
    const af = `volume=${gain}dB,aresample=192000,alimiter=limit=${lin(tpAim - 0.3).toFixed(4)}:attack=1:release=60:level=false:asc=1,aresample=48000`;
    await run('ffmpeg', ['-hide_banner', '-nostats', '-y', '-i', cur, '-af', af, '-c:a', 'pcm_s24le', '-ar', '48000', next]);
    cur = next; passes += 1; m = await measureLoudness(cur);
    fixes.push({ gain, after: m });
  }
  // into the container
  const mov = /\.mov$/i.test(outPath), vc = info.video?.codec;
  const copyVideo = info.video && (mov ? vc === 'prores' : ['h264', 'hevc'].includes(vc));
  const vArgs = !info.video ? ['-vn'] : copyVideo ? ['-c:v', 'copy'] : mov ? proresArgs() : ['-c:v', 'libx264', '-crf', '16', '-preset', 'medium', '-pix_fmt', 'yuv420p'];
  const aArgs = mov ? ['-c:a', 'pcm_s24le'] : ['-c:a', 'aac', '-b:a', '320k', '-ar', '48000'];
  await run('ffmpeg', ['-hide_banner', '-nostats', '-y', '-i', inPath, '-i', cur, '-map', '0:v?', '-map', '1:a', ...vArgs, ...aArgs, ...(mov ? [] : ['-movflags', '+faststart']), '-shortest', outPath]);
  const after = await measureLoudness(outPath), check = checkDelivery(after, preset);
  return { preset, target: { I: p.I, TP: p.TP }, before, firstPass: { I: Number(m1.input_i), TP: Number(m1.input_tp), LRA: Number(m1.input_lra) }, normalization: r2.normalization_type, fixes, passes, after, check };
}

function proresArgs() { return ['-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0', '-pix_fmt', 'yuv422p10le', '-bits_per_mb', '8000']; }

/** A ProRes 422 HQ master (.mov, 10-bit 4:2:2, 24-bit PCM). Same picture size as the source: no upscale here. */
export async function exportProRes(inPath, outPath) {
  const info = await streams(inPath);
  if (!info.video) throw Object.assign(new Error('no picture to make a ProRes master of'), { status: 400 });
  await run('ffmpeg', ['-hide_banner', '-nostats', '-y', '-i', inPath, '-map', '0:v:0', '-map', '0:a?', ...proresArgs(), '-c:a', 'pcm_s24le', '-ar', '48000', outPath]);
  const after = await streams(outPath);
  return { file: outPath, profile: 'HQ', codec: 'prores_ks', w: after.video?.w, h: after.video?.h, seconds: after.seconds, audio: after.audio };
}

// ── end card ─────────────────────────────────────────────────────────────────────────────────────────────────
/** Margins as a share of width (left/right) and height (top/bottom). 16:9 = EBU title-safe 90 %; 9:16 keeps clear of
 * app chrome (name and caption at the bottom, header at the top); 1:1 a feed square. */
export const SAFE_AREAS = {
  '16:9': { left: 0.05, right: 0.05, top: 0.05, bottom: 0.05 },
  '9:16': { left: 0.06, right: 0.06, top: 0.14, bottom: 0.22 },
  '1:1': { left: 0.08, right: 0.08, top: 0.08, bottom: 0.08 },
};
export function formatFor(w, h) { const r = w / h; return r > 1.2 ? '16:9' : r < 0.83 ? '9:16' : '1:1'; }
export function safeBox(format, w, h) {
  const s = SAFE_AREAS[format] || SAFE_AREAS['16:9'];
  const x = Math.round(w * s.left), y = Math.round(h * s.top);
  return { x, y, w: Math.round(w * (1 - s.left - s.right)), h: Math.round(h * (1 - s.top - s.bottom)) };
}
const FONT = '"Segoe UI", Arial, sans-serif';
function wrapLines(ctx, text, maxW) {
  const out = []; let line = '';
  for (const word of String(text || '').split(/\s+/).filter(Boolean)) { const t = line ? `${line} ${word}` : word; if (ctx.measureText(t).width > maxW && line) { out.push(line); line = word; } else line = t; }
  if (line) out.push(line);
  return out;
}
/** Largest font size (from start down to min) at which the text fits in maxLines lines of maxW. */
function fitText(ctx, text, { maxW, maxLines, start, min, weight = '' }) {
  for (let size = start; size >= min; size -= 1) {
    ctx.font = `${weight}${size}px ${FONT}`;
    const lines = wrapLines(ctx, text, maxW);
    if (lines.length <= maxLines && lines.every(l => ctx.measureText(l).width <= maxW)) return { size, lines };
  }
  ctx.font = `${weight}${min}px ${FONT}`;
  let lines = wrapLines(ctx, text, maxW).slice(0, maxLines);
  lines = lines.map(l => { let s = l; while (s.length > 1 && ctx.measureText(`${s}…`).width > maxW) s = s.slice(0, -1); return s === l ? l : `${s}…`; });
  return { size: min, lines, cut: true };
}

/**
 * Where everything goes, all inside the safe box: the logo in the upper part (at most 40 % of the safe height and
 * 60 % of its width, its own shape kept), the tagline under it (≤ 2 lines), the legal line at the foot (≤ 3 lines).
 */
export function endCardLayout(ctx, { w, h, format, logoAspect = 2, tagline = '', legal = '' }) {
  const safe = safeBox(format, w, h), u = Math.min(w, h) / 1080;
  const gap = Math.round(36 * u);
  let legalBox = null, legalLines = [], legalSize = 0;
  if (legal) {
    const f = fitText(ctx, legal, { maxW: safe.w, maxLines: 3, start: Math.round(26 * u), min: Math.max(10, Math.round(16 * u)) });
    legalLines = f.lines; legalSize = f.size;
    const lh = Math.round(f.size * 1.3), hh = lh * f.lines.length;
    legalBox = { x: safe.x, y: safe.y + safe.h - hh, w: safe.w, h: hh, lineHeight: lh };
  }
  const bottom = legalBox ? legalBox.y - gap : safe.y + safe.h;
  let tagBox = null, taglineLines = [], taglineSize = 0;
  if (tagline) {
    const f = fitText(ctx, tagline, { maxW: safe.w, maxLines: 2, start: Math.round(72 * u), min: Math.max(12, Math.round(28 * u)), weight: '600 ' });
    taglineLines = f.lines; taglineSize = f.size;
    const lh = Math.round(f.size * 1.2);
    tagBox = { w: safe.w, h: lh * f.lines.length, lineHeight: lh };
  }
  const room = bottom - safe.y - (tagBox ? tagBox.h + gap : 0);
  const maxH = Math.max(10, Math.min(safe.h * 0.4, room)), maxW = safe.w * 0.6;
  let lw = maxW, lh = lw / logoAspect; if (lh > maxH) { lh = maxH; lw = lh * logoAspect; }
  // logo and tagline as one block, centred in the space above the legal line
  const block = lh + (tagBox ? gap + tagBox.h : 0), top = safe.y + Math.max(0, (bottom - safe.y - block) / 2);
  const logo = { x: safe.x + (safe.w - lw) / 2, y: top, w: lw, h: lh };
  if (tagBox) Object.assign(tagBox, { x: safe.x, y: top + lh + gap });
  return { safe, logo, tagline: tagBox, taglineLines, taglineSize, legal: legalBox, legalLines, legalSize };
}

const HEX = /^#[0-9a-f]{6}$/i;
export function hexToRgb(hex) { const n = parseInt(String(hex).slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function lab([r, g, b]) {
  const f = c => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const R = f(r), G = f(g), B = f(b);
  const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047, Y = R * 0.2126 + G * 0.7152 + B * 0.0722, Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const t = v => (v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116);
  return [116 * t(Y) - 16, 500 * (t(X) - t(Y)), 200 * (t(Y) - t(Z))];
}
/** CIE76 colour difference in Lab (stricter than ΔE2000 for saturated colours). */
export function deltaE(a, b) { const [l1, a1, b1] = lab(a), [l2, a2, b2] = lab(b); return Math.hypot(l1 - l2, a1 - a2, b1 - b2); }

const logoCache = new Map();
async function logoImage(path) { if (!logoCache.has(path)) { logoCache.set(path, await loadImage(readFileSync(path))); if (logoCache.size > 8) logoCache.delete(logoCache.keys().next().value); } return logoCache.get(path); }

/**
 * One frame of the end card as RGBA (and PNG with png:true). `t` 0–1 runs the push-in: the logo grows by `pushIn`
 * (default 4 %) about its centre over the hold, the type stays still so it reads.
 */
export async function renderEndCardFrame({ w, h, format, logo = null, logoText = '', tagline = '', legal = '', bg = '#111111', fg = '#ffffff', t = 0, pushIn = 0.04, png = false }) {
  const c = createCanvas(w, h), ctx = c.getContext('2d');
  const back = HEX.test(bg) ? bg : '#111111', fore = HEX.test(fg) ? fg : '#ffffff';
  const img = logo ? await logoImage(logo) : null;
  const aspect = img ? img.width / img.height : (() => { ctx.font = `bold 100px ${FONT}`; return Math.max(1, ctx.measureText(logoText || ' ').width / 100); })();
  const lay = endCardLayout(ctx, { w, h, format: format || formatFor(w, h), logoAspect: aspect, tagline, legal });
  ctx.fillStyle = back; ctx.fillRect(0, 0, w, h);
  const s = 1 + Math.max(0, Math.min(0.15, pushIn)) * Math.max(0, Math.min(1, t)), L = lay.logo;
  const dw = L.w * s, dh = L.h * s, dx = L.x + (L.w - dw) / 2, dy = L.y + (L.h - dh) / 2;
  if (img) { ctx.imageSmoothingEnabled = true; ctx.drawImage(img, dx, dy, dw, dh); }
  else if (logoText) {
    let size = Math.floor(dh * 0.8); ctx.font = `bold ${size}px ${FONT}`;
    while (size > 8 && ctx.measureText(logoText).width > dw) { size -= 2; ctx.font = `bold ${size}px ${FONT}`; }
    ctx.fillStyle = fore; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(logoText, dx + dw / 2, dy + dh / 2);
  }
  ctx.fillStyle = fore; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  if (lay.tagline) { ctx.font = `600 ${lay.taglineSize}px ${FONT}`; lay.taglineLines.forEach((l, i) => ctx.fillText(l, w / 2, lay.tagline.y + i * lay.tagline.lineHeight)); }
  if (lay.legal) { ctx.globalAlpha = 0.75; ctx.font = `${lay.legalSize}px ${FONT}`; lay.legalLines.forEach((l, i) => ctx.fillText(l, w / 2, lay.legal.y + i * lay.legal.lineHeight)); ctx.globalAlpha = 1; }
  const rgba = Buffer.from(ctx.getImageData(0, 0, w, h).data.buffer);
  return { rgba, layout: lay, ...(png ? { png: c.toBuffer('image/png') } : {}) };
}

/**
 * Append an end card held `seconds` (1–15) to a clip, at the clip's size and frame rate; silence under the card when
 * the clip has sound. Encoded to H.264 (CRF 14) with the sound as PCM when `pcm` (an intermediate), else AAC.
 */
export async function appendEndCard(inPath, outPath, { logo = null, logoText = '', tagline = '', legal = '', seconds = 3, bg, fg, pushIn = 0.04, pcm = false } = {}) {
  if (!logo && !logoText && !tagline) throw Object.assign(new Error('an end card needs a logo (shelf picture), logo text or a tagline'), { status: 400 });
  const info = await streams(inPath);
  if (!info.video) throw Object.assign(new Error('no picture to put an end card after'), { status: 400 });
  const { w, h } = info.video, fps = Math.max(1, Math.min(60, info.video.fps || 30)), hold = Math.max(1, Math.min(15, Number(seconds) || 3));
  const format = formatFor(w, h), frames = Math.round(hold * fps);
  let layout = null;
  const writeFrames = async stdin => {
    stdin.on('error', () => {});            // ffmpeg may close early on error; its exit code reports it
    for (let i = 0; i < frames; i++) {
      const f = await renderEndCardFrame({ w, h, format, logo, logoText, tagline, legal, bg, fg, pushIn, t: frames > 1 ? i / (frames - 1) : 0 });
      if (i === frames - 1) layout = f.layout;
      if (!stdin.write(f.rgba)) await new Promise(r => stdin.once('drain', r));
    }
    stdin.end();
  };
  const audioIn = info.audio ? ['-f', 'lavfi', '-t', String(hold), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000'] : [];
  const fc = info.audio
    ? `[0:v]fps=${fps},setsar=1,format=yuv420p[v0];[1:v]fps=${fps},setsar=1,format=yuv420p[v1];[0:a]aformat=sample_rates=48000:channel_layouts=stereo[a0];[2:a]aformat=sample_rates=48000:channel_layouts=stereo[a1];[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]`
    : `[0:v]fps=${fps},setsar=1,format=yuv420p[v0];[1:v]fps=${fps},setsar=1,format=yuv420p[v1];[v0][v1]concat=n=2:v=1:a=0[v]`;
  await run('ffmpeg', ['-hide_banner', '-nostats', '-y', '-i', inPath, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-r', String(fps), '-i', 'pipe:0', ...audioIn,
    '-filter_complex', fc, '-map', '[v]', ...(info.audio ? ['-map', '[a]'] : []), '-c:v', 'libx264', '-crf', '14', '-preset', 'medium', '-pix_fmt', 'yuv420p',
    ...(info.audio ? (pcm ? ['-c:a', 'pcm_s24le'] : ['-c:a', 'aac', '-b:a', '320k']) : []), outPath], { input: writeFrames });
  const after = await streams(outPath);
  return { file: outPath, format, seconds: after.seconds, held: hold, w, h, layout };
}

// ── jobs ─────────────────────────────────────────────────────────────────────────────────────────────────────
const jobs = new Map();
let chain = Promise.resolve();
const viewJob = j => ({ id: j.id, kind: 'deliver', what: j.what, status: j.status, stage: j.stage, result: j.result, error: j.error });
export function deliverJob(id) { const j = jobs.get(id); return j ? viewJob(j) : null; }

/**
 * Make a deliverable from a shelf clip. Options: preset (a loudness preset), prores (also a ProRes 422 HQ master),
 * an end card (logo = a shelf picture, logoText, tagline, legal, cardSeconds, bg, fg, pushIn). Order: end card →
 * loudness → master, so the card is inside the measured programme. Returns the job; files land on the shelf.
 */
export function startDeliver({ file, preset = null, prores = false, logo = null, logoText = '', tagline = '', legal = '', cardSeconds = 3, bg, fg, pushIn, source = 'api' } = {}) {
  const path = shelfFile(file);
  if (!/\.(mp4|mov|webm|mkv)$/i.test(path)) throw Object.assign(new Error('give a video clip from the shelf'), { status: 400 });
  if (preset != null && preset !== '') presetOf(preset);
  const logoPath = logo ? shelfFile(logo) : null;
  if (logoPath && !/\.(png|jpe?g|webp)$/i.test(logoPath)) throw Object.assign(new Error('the logo must be a picture (png, jpg or webp) on the shelf'), { status: 400 });
  const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
  const card = (logoPath || clean(logoText, 60) || clean(tagline, 160)) ? { logo: logoPath, logoText: clean(logoText, 60), tagline: clean(tagline, 160), legal: clean(legal, 400), seconds: Math.max(1, Math.min(15, Number(cardSeconds) || 3)), bg, fg, pushIn: pushIn == null ? 0.04 : Number(pushIn) } : null;
  if (!card && !preset && !prores) throw Object.assign(new Error('nothing to do: give a preset, prores: true or an end card (logo, logoText or tagline)'), { status: 400 });
  const job = { id: `dlv-${randomUUID().slice(0, 8)}`, what: `deliver ${basename(path)}${preset ? ` (${preset})` : ''}${card ? ' + end card' : ''}${prores ? ' + ProRes' : ''}`, status: 'queued', stage: 'waiting', result: null, error: null };
  jobs.set(job.id, job); while (jobs.size > 50) jobs.delete(jobs.keys().next().value);
  chain = chain.then(async () => {
    job.status = 'running';
    try {
      const dir = join(DATA_DIR, 'creations', job.id); mkdirSync(dir, { recursive: true });
      let cur = path, carded = null, loud = null, master = null;
      if (card) { job.stage = 'drawing the end card'; carded = await appendEndCard(cur, join(dir, 'with-card.mkv'), { ...card, pcm: true }); cur = carded.file; }
      const final = join(dir, 'deliverable.mp4');
      if (preset) { job.stage = `bringing the sound to ${preset}`; loud = await normalizeToPreset(cur, final, preset, { workDir: dir }); if (!loud.check.ok) throw new Error(`the deliverable missed ${preset}: ${loud.check.why}`); cur = final; }
      else if (cur !== path) { await run('ffmpeg', ['-hide_banner', '-nostats', '-y', '-i', cur, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '320k', '-movflags', '+faststart', final]); cur = final; }
      let shelved = null;
      if (cur !== path) {
        const params = { from: basename(path), preset, loudness: loud && { I: loud.after.I, TP: loud.after.TP, ok: loud.check.ok }, endCard: card && { tagline: card.tagline, legal: card.legal, logo: logo || null, logoText: card.logoText, seconds: card.seconds } };
        shelved = shelveClip(readFileSync(cur), { op: 'deliver', note: `${preset ? PRESETS[preset].label : 'end card'}: ${basename(path)}`, params, source: source === 'agent' ? 'agent' : 'looks' });
      }
      if (prores) {
        job.stage = 'writing the ProRes 422 HQ master';
        // from the mastered sound when there is one, else from the source
        const src = cur, mov = join(dir, 'master.mov');
        if (preset) {
          // re-run the loudness into PCM so the master's sound is not the AAC copy
          loud.master = await normalizeToPreset(carded ? carded.file : path, mov, preset, { workDir: dir });
          if (!loud.master.check.ok) throw new Error(`the ProRes master missed ${preset}: ${loud.master.check.why}`);
        } else await exportProRes(src, mov);
        const name = `${Date.now()}-${randomUUID().slice(0, 8)}.mov`, vdir = join(DATA_DIR, 'video'); mkdirSync(vdir, { recursive: true });
        copyFileSync(mov, join(vdir, name));
        noteMedia(name, 'deliver', [`ProRes 422 HQ master: ${basename(path)}`, { from: basename(path), preset, codec: 'prores_ks', profile: 'HQ' }], { source: source === 'agent' ? 'agent' : 'looks' });
        master = name;
      }
      const s = await streams(shelved ? join(DATA_DIR, 'video', shelved) : path);
      job.result = { file: shelved, master, from: basename(path), seconds: s.seconds, preset, loudness: loud && { before: loud.before, after: loud.after, check: loud.check, passes: loud.passes, normalization: loud.normalization, master: loud.master && { after: loud.master.after, check: loud.master.check } }, endCard: carded && { format: carded.format, held: carded.held, layout: carded.layout }, folder: `data/creations/${job.id}` };
      job.status = 'done'; job.stage = 'done';
    } catch (e) { job.status = 'error'; job.error = e.message; job.stage = 'failed'; console.error(`[deliver] ${job.id}: ${e.message}`); }
  });
  return viewJob(job);
}

// ── tool and routes ──────────────────────────────────────────────────────────────────────────────────────────
export function createDeliverTools() {
  const str = (maxLength, description, extra = {}) => ({ type: 'string', maxLength, description, ...extra });
  return [{
    name: 'looks.deliver', group: 'looks', risk: 'safe', ownsReply: true,
    description: `Make a clip from the shelf ready to hand over: bring its sound to a loudness preset (${PRESET_NAMES.join(', ')}: broadcast Europe −23 LUFS, broadcast US −24 LKFS, streaming −14) with two passes and a measured check, add an end card (client logo from a shelf picture or logo text, tagline, legal line, held a few seconds, inside the safe area of 16:9, 9:16 or 1:1), and/or write a ProRes 422 HQ master. Results go on the shelf. Returns a job id.`,
    parameters: { type: 'object', properties: {
      file: str(160, 'Shelf file name of the clip', { minLength: 3 }),
      preset: { type: 'string', enum: [...PRESET_NAMES], description: 'Loudness preset' },
      prores: { type: 'boolean', description: 'Also write a ProRes 422 HQ master (.mov)' },
      logo: str(160, 'Shelf file name of the logo picture for the end card'),
      logoText: str(60, 'Brand name drawn as the logo when there is no logo picture'),
      tagline: str(160, 'End card tagline'),
      legal: str(400, 'Small legal line at the foot of the end card'),
      cardSeconds: { type: 'integer', minimum: 1, maximum: 15, description: 'How long the end card holds (default 3)' },
    }, required: ['file'], additionalProperties: false },
    execute: async ({ args }) => {
      try { const j = startDeliver({ ...args, source: 'agent' }); return { ...j, replyToUser: `Preparing ${args.file} for delivery — not finished yet. It is job ${j.id}; the result appears on the shelf when done.` }; }
      catch (e) { return { error: e.message, replyToUser: `Could not start the delivery: ${e.message}` }; }
    },
  }, {
    name: 'looks.deliver_status', group: 'looks', risk: 'safe',
    description: 'Progress and result of a looks.deliver job: measured loudness before and after, whether it met the preset, the files made.',
    parameters: { type: 'object', properties: { id: str(40, 'Job id', { minLength: 6 }) }, required: ['id'], additionalProperties: false },
    execute: async ({ args }) => { const j = deliverJob(args.id); if (!j) throw new Error('no such delivery job (jobs are kept until a restart)'); return j; },
  }];
}

export function installDeliverRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
  app.get('/api/looks/deliver/presets', route((_req, res) => res.json({ presets: PRESET_NAMES.map(id => ({ id, ...PRESETS[id] })), safeAreas: SAFE_AREAS })));
  app.post('/api/looks/deliver', route((req, res) => res.status(202).json(startDeliver(req.body || {}))));
  app.get('/api/looks/deliver/:id', route((req, res) => { const j = deliverJob(String(req.params.id).slice(0, 40)); return j ? res.json(j) : res.status(404).json({ error: 'no such delivery job' }); }));
}
