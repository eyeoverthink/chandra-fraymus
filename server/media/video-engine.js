import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, extname, basename, relative, isAbsolute, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { DATA_DIR } from '../config.js';
import { noteMedia } from './media-meta.js';

const execFileAsync = promisify(execFile);

const VIDEO_DIR = join(DATA_DIR, 'video');
mkdirSync(VIDEO_DIR, { recursive: true });

export { VIDEO_DIR };

// ── red-team r4 V-2 (2026-12-07) ──────────────────────────────────────────────────────────────────────────────────
// POST /api/video/overlay-text put x, y and color raw into the -vf filtergraph (',drawtext=textfile=<any file>' burned
// that file into the video) and format raw into the output name ('mp4/../../x.mp4' wrote outside data/video); the
// routes joined body.path into VIDEO_DIR unchecked. Every caller value below is now picked from an allow-list or parsed
// as a number, the filtergraph is assembled from those validated parts only, the text travels in a file we name, and
// input/output paths are confined to data/video by their real path.
export const VIDEO_FORMATS = Object.freeze(['mp4', 'webm', 'gif']);
export const AUDIO_FORMATS = Object.freeze(['mp3', 'wav', 'aac']);
export const NAMED_COLORS = Object.freeze(['white', 'black', 'red', 'green', 'blue', 'yellow', 'cyan', 'magenta', 'orange', 'gray', 'grey', 'pink', 'purple']);
const POS_X = { center: '(w-text_w)/2', left: '20', right: 'w-text_w-20' };
const POS_Y = { center: '(h-text_h)/2', top: '20', bottom: 'h-th-40', middle: '(h-text_h)/2' };
const badInput = msg => Object.assign(new Error(msg), { status: 400 });
/** One of the allowed formats (lower-case), or the default when none was given. Anything else is refused. */
export function pickFormat(fmt, allowed, def) {
  if (fmt == null || fmt === '') return def;
  const f = String(fmt).toLowerCase();
  if (!allowed.includes(f)) throw badInput(`format must be one of: ${allowed.join(', ')}`);
  return f;
}
/** x / y for drawtext: a number of pixels or one of the named positions. */
export function pickPosition(v, axis) {
  const names = axis === 'x' ? POS_X : POS_Y;
  if (v == null || v === '') return axis === 'x' ? POS_X.center : POS_Y.bottom;
  if (typeof v === 'number' || /^-?\d{1,5}(\.\d{1,3})?$/.test(String(v))) { const n = Number(v); if (Number.isFinite(n) && Math.abs(n) <= 20000) return String(n); }
  const k = String(v).toLowerCase();
  if (Object.hasOwn(names, k)) return names[k];
  if (Object.values(names).includes(k)) return k;   // the fixed expressions themselves (the old defaults)
  throw badInput(`${axis} must be a number of pixels or one of: ${Object.keys(names).join(', ')}`);
}
/** #rrggbb or a named colour, as an ffmpeg colour. */
export function pickColor(v) {
  if (v == null || v === '') return 'white';
  const s = String(v).trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return `0x${s.slice(1).toLowerCase()}`;
  if (NAMED_COLORS.includes(s.toLowerCase())) return s.toLowerCase();
  throw badInput(`color must be #rrggbb or one of: ${NAMED_COLORS.join(', ')}`);
}
const pickNumber = (v, def, lo, hi) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v != null ? Math.min(hi, Math.max(lo, n)) : def; };
const TIME = /^\d{1,6}(?:\.\d{1,3})?$|^\d{1,3}:\d{2}(?::\d{2})?(?:\.\d{1,3})?$/;
const pickTime = (v, what) => { if (v == null || v === '') return null; const s = String(v); if (!TIME.test(s)) throw badInput(`${what} must be seconds or hh:mm:ss`); return s; };

function outName(ext = 'mp4') {
  if (!/^[a-z0-9]{2,5}$/.test(String(ext))) throw badInput('bad output format');
  return `${Date.now()}-${randomBytes(4).toString('hex')}.${ext}`;
}

const realOr = p => { try { return realpathSync.native(p); } catch { return p; } };
const within = (p, dir) => { const rel = relative(dir.toLowerCase(), p.toLowerCase()); return !!rel && !rel.startsWith('..') && !isAbsolute(rel); };
function savePath(name) {
  if (!/^[\w.-]{1,120}$/.test(name) || name.startsWith('.')) throw badInput('bad output name');
  const p = resolve(VIDEO_DIR, name);
  if (!within(p, resolve(VIDEO_DIR))) throw badInput('output must stay in data/video');
  return p;
}
/** A caller-named input ('/video/<name>' or '<name>'): one plain file name, resolved through links, inside data/video. */
export function videoInputPath(p) {
  const clean = basename(String(p ?? '').replace(/^\/video\//, ''));
  if (!clean || clean !== String(p ?? '').replace(/^\/video\//, '') || !/^[\w.-]{1,160}$/.test(clean) || clean.startsWith('.')) throw badInput('path must be a file name in data/video');
  const full = join(VIDEO_DIR, clean);
  if (!existsSync(full)) throw Object.assign(new Error('video file not found'), { status: 404 });
  if (!within(realOr(full), realOr(VIDEO_DIR))) throw badInput('path must be a file name in data/video');
  return full;
}
export function readVideoInput(p) { return readFileSync(videoInputPath(p)); }

export function videoUrl(name) { return `/video/${name}`; }

export function listVideos(limit = 50) {
  try {
    return readdirSync(VIDEO_DIR)
      .filter(f => /\.(mp4|webm|mkv|gif|mp3|wav|aac|png|jpg)$/i.test(f))
      .sort((a, b) => statSync(join(VIDEO_DIR, b)).mtimeMs - statSync(join(VIDEO_DIR, a)).mtimeMs)
      .slice(0, Math.min(limit, 200))
      .map(f => {
        const s = statSync(join(VIDEO_DIR, f));
        return { name: f, size: s.size, url: videoUrl(f), modified: s.mtimeMs };
      });
  } catch { return []; }
}

async function runFF(bin, args, timeoutMs = 120_000, cwd) {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout, stderr };
}

function writeTempInput(buf, ext = '.mp4') {
  const name = `chandra-tmp-${randomBytes(6).toString('hex')}${ext}`;
  const p = join(tmpdir(), name);
  writeFileSync(p, buf);
  return p;
}

function cleanTemp(p) { try { unlinkSync(p); } catch { /* ok */ } }

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === 'string' && input.startsWith('data:')) {
    const m = input.match(/^data:[^;]+;base64,(.+)$/s);
    if (m) return Buffer.from(m[1], 'base64');
  }
  if (typeof input === 'string') return Buffer.from(input, 'base64');
  throw new Error('Invalid video input — expected Buffer, Uint8Array, base64, or data URI');
}

// ── Video Info (ffprobe) ──────────────────────
export async function videoInfo(input) {
  const buf = toBuffer(input);
  const tmp = writeTempInput(buf);
  try {
    const { stdout } = await runFF('ffprobe', [
      '-v', 'quiet', '-print_format', 'json',
      '-show_format', '-show_streams', tmp,
    ]);
    const data = JSON.parse(stdout);
    const vs = data.streams?.find(s => s.codec_type === 'video');
    const as = data.streams?.find(s => s.codec_type === 'audio');
    return {
      duration: parseFloat(data.format?.duration) || 0,
      size: parseInt(data.format?.size) || buf.length,
      bitrate: parseInt(data.format?.bit_rate) || 0,
      format: data.format?.format_name,
      video: vs ? {
        codec: vs.codec_name, width: vs.width, height: vs.height,
        fps: vs.r_frame_rate, pixFmt: vs.pix_fmt,
      } : null,
      audio: as ? {
        codec: as.codec_name, sampleRate: parseInt(as.sample_rate),
        channels: as.channels,
      } : null,
      streams: data.streams?.length || 0,
    };
  } finally { cleanTemp(tmp); }
}

// ── Extract Thumbnail Frame ───────────────────
export async function videoThumbnail(input, opts = {}) {
  const buf = toBuffer(input);
  const tmp = writeTempInput(buf);
  const time = pickTime(opts.time, 'time') || '00:00:01';
  const name = outName('png');
  noteMedia(name, 'videoThumbnail', arguments);
  const out = savePath(name);
  try {
    await runFF('ffmpeg', [
      '-y', '-ss', String(time), '-i', tmp,
      '-frames:v', '1', '-q:v', '2', out,
    ]);
    const s = statSync(out);
    return { url: videoUrl(name), path: out, size: s.size, time };
  } finally { cleanTemp(tmp); }
}

// ── Trim Video ────────────────────────────────
export async function videoTrim(input, opts = {}) {
  const buf = toBuffer(input);
  const ext = pickFormat(opts.format, VIDEO_FORMATS, 'mp4');
  const start = pickTime(opts.start, 'start'), end = pickTime(opts.end, 'end'), duration = pickTime(opts.duration, 'duration');
  const tmp = writeTempInput(buf);
  const name = outName(ext);
  noteMedia(name, 'videoTrim', arguments);
  const out = savePath(name);
  const args = ['-y', '-i', tmp];
  if (start) args.push('-ss', start);
  if (end) args.push('-to', end);
  if (duration) args.push('-t', duration);
  args.push('-c', 'copy', '-movflags', '+faststart', out);
  try {
    await runFF('ffmpeg', args, 180_000);
    const s = statSync(out);
    return { url: videoUrl(name), path: out, size: s.size, format: ext };
  } finally { cleanTemp(tmp); }
}

// ── Resize Video ──────────────────────────────
export async function videoResize(input, opts = {}) {
  const buf = toBuffer(input);
  const tmp = writeTempInput(buf);
  const w = Math.round(pickNumber(opts.width, -2, -2, 7680)) || -2;
  const h = Math.round(pickNumber(opts.height, -2, -2, 4320)) || -2;
  const scale = `scale=${w}:${h}`;
  const ext = pickFormat(opts.format, VIDEO_FORMATS, 'mp4');
  const name = outName(ext);
  noteMedia(name, 'videoResize', arguments);
  const out = savePath(name);
  try {
    await runFF('ffmpeg', [
      '-y', '-i', tmp, '-vf', scale,
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '23',
      '-c:a', 'copy', '-movflags', '+faststart', out,
    ], 300_000);
    const s = statSync(out);
    return { url: videoUrl(name), path: out, size: s.size, width: w, height: h };
  } finally { cleanTemp(tmp); }
}

// ── Convert Format ────────────────────────────
export async function videoConvert(input, opts = {}) {
  const buf = toBuffer(input);
  const ext = pickFormat(opts.format, VIDEO_FORMATS, 'webm');
  const tmp = writeTempInput(buf);
  const name = outName(ext);
  noteMedia(name, 'videoConvert', arguments);
  const out = savePath(name);
  const args = ['-y', '-i', tmp];
  if (ext === 'webm') {
    args.push('-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', '-c:a', 'libopus');
  } else if (ext === 'mp4') {
    args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '23', '-c:a', 'aac', '-movflags', '+faststart');
  } else if (ext === 'gif') {
    args.push('-an');   // ffmpeg's own gif encoder
  }
  args.push(out);
  try {
    await runFF('ffmpeg', args, 300_000);
    const s = statSync(out);
    return { url: videoUrl(name), path: out, size: s.size, format: ext };
  } finally { cleanTemp(tmp); }
}

// ── Extract Audio ─────────────────────────────
export async function videoExtractAudio(input, opts = {}) {
  const buf = toBuffer(input);
  const ext = pickFormat(opts.format, AUDIO_FORMATS, 'mp3');
  const tmp = writeTempInput(buf);
  const name = outName(ext);
  noteMedia(name, 'videoExtractAudio', arguments);
  const out = savePath(name);
  const args = ['-y', '-i', tmp, '-vn'];
  if (ext === 'mp3') args.push('-c:a', 'libmp3lame', '-q:a', '2');
  else if (ext === 'wav') args.push('-c:a', 'pcm_s16le');
  else args.push('-c:a', 'aac', '-b:a', '192k');
  args.push(out);
  try {
    await runFF('ffmpeg', args, 120_000);
    const s = statSync(out);
    return { url: videoUrl(name), path: out, size: s.size, format: ext };
  } finally { cleanTemp(tmp); }
}

// ── Video to GIF ──────────────────────────────
export async function videoToGif(input, opts = {}) {
  const buf = toBuffer(input);
  const tmp = writeTempInput(buf);
  const width = Math.round(pickNumber(opts.width, 480, 16, 1920));
  const fps = Math.round(pickNumber(opts.fps, 10, 1, 30));
  const gStart = pickTime(opts.start, 'start'), gDuration = pickTime(opts.duration, 'duration');
  const name = outName('gif');
  noteMedia(name, 'videoToGif', arguments);
  const out = savePath(name);
  const args = ['-y', '-i', tmp];
  if (gStart) args.push('-ss', gStart);
  if (gDuration) args.push('-t', gDuration);
  else if (!gStart) args.push('-t', '5');
  args.push(
    '-vf', `fps=${fps},scale=${width}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`,
    '-loop', '0', out,
  );
  try {
    await runFF('ffmpeg', args, 120_000);
    const s = statSync(out);
    return { url: videoUrl(name), path: out, size: s.size, width, fps };
  } finally { cleanTemp(tmp); }
}

// ── Concatenate Videos ────────────────────────
export async function videoConcat(inputs, opts = {}) {
  if (!Array.isArray(inputs) || inputs.length < 2) throw new Error('videoConcat requires at least 2 inputs');
  const tmpFiles = inputs.map((inp, i) => {
    const buf = toBuffer(inp);
    return writeTempInput(buf, `.${i}.mp4`);
  });
  const listContent = tmpFiles.map(f => `file '${f.replace(/\\/g, '/')}'`).join('\n');
  const listFile = join(tmpdir(), `chandra-concat-${randomBytes(4).toString('hex')}.txt`);
  writeFileSync(listFile, listContent);
  const ext = pickFormat(opts.format, VIDEO_FORMATS, 'mp4');
  const name = outName(ext);
  noteMedia(name, 'videoConcat', arguments);
  const out = savePath(name);
  try {
    await runFF('ffmpeg', [
      '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
      '-c', 'copy', '-movflags', '+faststart', out,
    ], 300_000);
    const s = statSync(out);
    return { url: videoUrl(name), path: out, size: s.size, inputCount: inputs.length };
  } finally {
    tmpFiles.forEach(cleanTemp);
    cleanTemp(listFile);
  }
}

// ── Overlay Text ──────────────────────────────
export async function videoOverlayText(input, text, opts = {}) {
  const buf = toBuffer(input);
  // validated parts only (r4 V-2): nothing a caller typed is spliced into the filtergraph
  const fontSize = Math.round(pickNumber(opts.fontSize, 48, 8, 400));
  const color = pickColor(opts.color);
  const x = pickPosition(opts.x, 'x');
  const y = pickPosition(opts.y, 'y');
  const ext = pickFormat(opts.format, ['mp4', 'webm'], 'mp4');
  if (typeof text !== 'string' || !text || text.length > 2000) throw badInput('text must be 1-2000 characters');
  const tmp = writeTempInput(buf);
  // the text goes in a file whose name we choose, read with expansion=none (no %{...} functions); ffmpeg runs in the
  // temp folder so the filter names it relatively and no drive colon needs escaping
  const textName = `chandra-text-${randomBytes(6).toString('hex')}.txt`;
  const textFile = join(tmpdir(), textName);
  writeFileSync(textFile, text.replace(/\r\n?/g, '\n'));
  const name = outName(ext);
  noteMedia(name, 'videoOverlayText', arguments);
  const out = savePath(name);
  const codec = ext === 'webm' ? ['-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', '-c:a', 'libopus'] : ['-c:v', 'libx264', '-preset', 'fast', '-crf', '23', '-c:a', 'copy', '-movflags', '+faststart'];
  try {
    await runFF('ffmpeg', [
      '-y', '-i', tmp,
      '-vf', `drawtext=textfile=${textName}:expansion=none:fontsize=${fontSize}:fontcolor=${color}:x=${x}:y=${y}:borderw=2:bordercolor=black`,
      ...codec, out,
    ], 300_000, tmpdir());
    const s = statSync(out);
    return { url: videoUrl(name), path: out, size: s.size, text };
  } finally { cleanTemp(tmp); cleanTemp(textFile); }
}

// ── Extract Frames ────────────────────────────
export async function videoFrames(input, opts = {}) {
  const buf = toBuffer(input);
  const tmp = writeTempInput(buf);
  const count = Math.round(pickNumber(opts.count, 5, 1, 30));
  const prefix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const pattern = join(VIDEO_DIR, `${prefix}-frame-%03d.png`);
  try {
    const info = await videoInfo(buf);
    const interval = info.duration / (count + 1);
    await runFF('ffmpeg', [
      '-y', '-i', tmp,
      '-vf', `fps=1/${Math.max(interval, 0.1)}`,
      '-frames:v', String(count), '-q:v', '2', pattern,
    ]);
    const frames = [];
    for (let i = 1; i <= count; i++) {
      const fname = `${prefix}-frame-${String(i).padStart(3, '0')}.png`;
      const fp = join(VIDEO_DIR, fname);
      try {
        const s = statSync(fp);
        frames.push({ url: videoUrl(fname), path: fp, size: s.size, frame: i });
      } catch { break; }
    }
    return { frames, count: frames.length };
  } finally { cleanTemp(tmp); }
}

// ── ffmpeg Status ─────────────────────────────
export async function ffmpegStatus() {
  try {
    const { stdout } = await runFF('ffmpeg', ['-version'], 5000);
    const ver = stdout.split('\n')[0] || 'unknown';
    return { available: true, version: ver.trim() };
  } catch (e) {
    return { available: false, error: e.message };
  }
}
