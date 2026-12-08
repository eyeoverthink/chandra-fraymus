/**
 * Song hook — the chorus/hook window of a client's song, cut to a short-form length and mastered, so a trend pack
 * (viral/make-pack.js) plays the label's single instead of the synthesised bed.
 *
 * The window: the song is read as 0.5 s frames (RMS and 16 log-spaced band energies from one Hann-windowed FFT per
 * frame). Every window of the asked length is scored by its loudness (mean RMS over the window, as a share of the
 * loudest window's) plus a repetition bonus (how closely the window's frame sequence matches the best other,
 * non-overlapping window of the song — a chorus comes back; a verse less so; an intro or outro rarely), normalised to
 * 0..1 and weighted 0.5. The highest score wins; ties go to the earliest start. Pure and deterministic given the
 * decoded samples (ffmpeg's decode is deterministic too).
 *
 * Nesting (R7 audit 2026-12-08, Vanta gap 3): a window longer than the core hook (15 s) is not picked on its own — the
 * 15 s hook is picked first, then the longer window is the best-scoring one that CONTAINS it (its start between
 * hook.end − seconds and hook.start). So the 30 s pack plays the same chorus as the 15 s pack, with room around it.
 *
 * The cut: that window of the FULL MIX (the song itself, vocals and all — the promo has to play the singer's hook), a
 * short fade in and a longer fade out, mastered by loudness.js masterAudio to −14 LUFS with the true peak at or under
 * −1 dBTP, measured. The instrumental is used only when the caller asks for it (`useInstrumental: true`). Where a
 * narration runs over the bed, the sung mix is ducked under it (commercial.js musicBed: 1–4 kHz cut, 20:1 duck, 4 LU
 * lower) instead of dropping the vocals — between lines and over the release card the hook comes back up. Choice and
 * why (R7, Vanta gap 3): the R6 pack cut the instrumental, so a listener never heard the hook that sells the single.
 * Why (R6 audit 2026-12-08, client 6 Vanta gap 2): makeTrendPack had no music input; the pack ran on a synth bed.
 * CPU only: ffmpeg and arithmetic.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { masterAudio, judgeLoudness, loudnessTarget } from './loudness.js';

export const HOOK = Object.freeze({ hop: 0.5, rate: 22050, fft: 2048, bands: 16, repWeight: 0.5, fadeIn: 0.25, fadeOut: 1.2, core: 15 });

/** Decode a file to mono float32 at `rate`. */
export function decodeMono(file, rate = HOOK.rate) {
  return new Promise((res, rej) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(rate), '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; let err = '';
    p.stdout.on('data', d => chunks.push(d)); p.stderr.on('data', d => { err = (err + d).slice(-800); }); p.on('error', rej);
    p.on('close', c => { if (c !== 0) return rej(new Error(`ffmpeg could not decode ${basename(file)}: ${err.trim()}`)); const b = Buffer.concat(chunks); res(new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4))); });
  });
}

function fftMag(re) {
  const n = re.length, im = new Float64Array(n);
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2, tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
  const mag = new Float64Array(n / 2); for (let k = 0; k < n / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
  return mag;
}

/** 0.5 s frames of a mono signal: { rms: Float64Array, bands: Float64Array[] (unit vectors of log band energy) }. Pure. */
export function hookFrames(x, rate = HOOK.rate, { hop = HOOK.hop, fft = HOOK.fft, bands = HOOK.bands } = {}) {
  const step = Math.round(hop * rate), n = Math.floor(x.length / step), rms = new Float64Array(n), feats = [];
  const edges = Array.from({ length: bands + 1 }, (_, i) => 60 * (8000 / 60) ** (i / bands)), hz = rate / fft;
  const win = Float64Array.from({ length: fft }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (fft - 1)));
  for (let f = 0; f < n; f++) {
    let s = 0; const a = f * step; for (let i = a; i < a + step; i++) s += x[i] * x[i]; rms[f] = Math.sqrt(s / step);
    const c = a + Math.floor(step / 2) - fft / 2, buf = new Float64Array(fft);
    for (let i = 0; i < fft; i++) { const k = c + i; buf[i] = k >= 0 && k < x.length ? x[k] * win[i] : 0; }
    const mag = fftMag(buf), v = new Float64Array(bands);
    for (let b = 0; b < bands; b++) { let e = 0; for (let k = Math.max(1, Math.floor(edges[b] / hz)); k < Math.min(mag.length, Math.ceil(edges[b + 1] / hz)); k++) e += mag[k] * mag[k]; v[b] = Math.log10(1e-9 + e); }
    const mean = v.reduce((p, q) => p + q, 0) / bands; let norm = 0; for (let b = 0; b < bands; b++) { v[b] -= mean; norm += v[b] * v[b]; }
    norm = Math.sqrt(norm) || 1; for (let b = 0; b < bands; b++) v[b] /= norm;
    feats.push(v);
  }
  return { rms, bands: feats, hop };
}

/**
 * The best `seconds`-long window: { start, end, score, energy, repetition, matchAt, candidates }. Pure.
 * @param frames hookFrames' result; `duration`: the song's length in seconds (windows end inside it); `within`:
 *        [lo, hi] seconds — only windows starting in that range are scored (the repeat they are matched against can
 *        be anywhere); `energy` is shared over the scored windows
 */
export function pickHookWindow(frames, seconds, { duration = frames.rms.length * frames.hop, repWeight = HOOK.repWeight, within = null } = {}) {
  const { rms, bands, hop } = frames, W = Math.round(seconds / hop), last = Math.floor((duration - seconds) / hop + 1e-9);
  if (last < 0 || W < 1 || rms.length < W) return { start: 0, end: Math.min(seconds, duration), score: 0, energy: 0, repetition: 0, matchAt: null, candidates: 0, short: true };
  const all = []; for (let s = 0; s <= Math.min(last, rms.length - W); s++) all.push(s);
  let starts = all;
  if (Array.isArray(within)) { const f = all.filter(s => s * hop >= within[0] - 1e-9 && s * hop <= within[1] + 1e-9); if (f.length) starts = f; }
  const energy = starts.map(s => { let e = 0; for (let i = 0; i < W; i++) e += rms[s + i]; return e / W; });
  const eMax = Math.max(...energy) || 1;
  const sim = (a, b) => { let d = 0; for (let k = 0; k < a.length; k++) d += a[k] * b[k]; return d; };
  const rep = [], match = [];
  for (const s of starts) {
    let best = -Infinity, at = null;
    for (const o of all) {
      if (Math.abs(o - s) < W) continue;
      let m = 0; for (let i = 0; i < W; i++) m += sim(bands[s + i], bands[o + i]);
      m /= W; if (m > best + 1e-12) { best = m; at = o; }
    }
    rep.push(Number.isFinite(best) ? best : 0); match.push(at);
  }
  const rLo = Math.min(...rep), rHi = Math.max(...rep), rn = r => (rHi - rLo > 1e-9 ? (r - rLo) / (rHi - rLo) : 0);
  let bi = 0, bestScore = -Infinity;
  starts.forEach((s, i) => { const sc = energy[i] / eMax + repWeight * rn(rep[i]); if (sc > bestScore + 1e-9) { bestScore = sc; bi = i; } });
  const start = +(starts[bi] * hop).toFixed(3);
  return { start, end: +(start + seconds).toFixed(3), score: +bestScore.toFixed(4), energy: +(energy[bi] / eMax).toFixed(4), repetition: +rn(rep[bi]).toFixed(4), matchAt: match[bi] == null ? null : +(match[bi] * hop).toFixed(3), candidates: starts.length };
}

/** A square cover (PNG) for a release with no cover art on disk: the title large, the artist under it, on a gradient. */
export function squareCover({ title = '', artist = '', size = 1000, colors = ['#1b1035', '#7c3aed'] } = {}) {
  const cv = createCanvas(size, size), g = cv.getContext('2d'), gr = g.createLinearGradient(0, 0, size, size);
  gr.addColorStop(0, colors[0]); gr.addColorStop(1, colors[1]); g.fillStyle = gr; g.fillRect(0, 0, size, size);
  g.fillStyle = 'rgba(255,255,255,0.10)'; for (let i = 0; i < 5; i++) { g.beginPath(); g.arc(size * (0.15 + 0.18 * i), size * (0.2 + 0.12 * (i % 2)), size * (0.06 + 0.03 * (i % 3)), 0, Math.PI * 2); g.fill(); }
  g.textAlign = 'center'; g.fillStyle = '#ffffff';
  let s = Math.round(size * 0.14); g.font = `bold ${s}px sans-serif`;
  while (s > 24 && g.measureText(title).width > size * 0.86) { s -= 4; g.font = `bold ${s}px sans-serif`; }
  g.fillText(title, size / 2, size * 0.58);
  if (artist) { g.font = `${Math.round(size * 0.06)}px sans-serif`; g.fillStyle = '#ffd23f'; g.fillText(artist, size / 2, size * 0.58 + s * 0.9); }
  return cv.toBuffer('image/png');
}

/**
 * The window a `seconds`-long hook bed uses: up to `core` s, the best window; longer, the best window that contains the
 * best `core`-s window (so a 30 s pack holds the 15 s pack's hook). `window.core` names the hook it contains. Pure.
 */
export function nestedHookWindow(frames, seconds, { duration = frames.rms.length * frames.hop, core = HOOK.core } = {}) {
  if (!(core > 0) || seconds <= core || duration < seconds) return pickHookWindow(frames, seconds, { duration });
  const c = pickHookWindow(frames, core, { duration });
  const w = pickHookWindow(frames, seconds, { duration, within: [c.end - seconds, c.start] });
  return { ...w, core: { start: c.start, end: c.end, score: c.score } };
}

/**
 * The hook of `song` (path) as a mastered bed `seconds` long: chosen on the song itself (nested around the 15 s hook,
 * nestedHookWindow), cut from the full mix — or from `instrumental` only with `useInstrumental: true` (the same window:
 * the stems are aligned to the master) — faded, mastered to −14 LUFS / −1 dBTP and measured.
 * @returns {{ file, start, end, seconds, window, source, fromInstrumental, measured, judged }}
 */
export async function songHookBed({ song, instrumental = null, useInstrumental = false, seconds, outFile, workDir, fadeIn = HOOK.fadeIn, fadeOut = HOOK.fadeOut, target = 'web', core = HOOK.core }) {
  if (!song || !existsSync(song)) throw new Error('the song file is not on disk');
  const x = await decodeMono(song), duration = x.length / HOOK.rate;
  if (duration < seconds + 0.5) throw new Error(`the song is ${duration.toFixed(1)} s long: too short for a ${seconds} s hook`);
  const w = nestedHookWindow(hookFrames(x), seconds, { duration, core });
  const src = useInstrumental && instrumental && existsSync(instrumental) ? instrumental : song;
  mkdirSync(workDir, { recursive: true });
  const scratch = join(workDir, `hook-limited-${randomUUID().slice(0, 6)}.wav`);
  const pre = `atrim=start=${w.start.toFixed(3)}:duration=${seconds},asetpts=PTS-STARTPTS,aformat=channel_layouts=stereo,afade=t=in:st=0:d=${fadeIn},afade=t=out:st=${(seconds - fadeOut).toFixed(3)}:d=${fadeOut},apad=whole_dur=${seconds},atrim=duration=${seconds}`;
  const t = loudnessTarget(target);
  try {
    const m = await masterAudio({ input: src, output: outFile, scratch, preFilter: pre, target: { ...t, TP: t.TP - 0.2 } });
    return { file: outFile, start: w.start, end: w.end, seconds, window: w, source: basename(src), fromInstrumental: src !== song, measured: m.measured, judged: judgeLoudness(m.measured, t), method: m.method };
  } finally { rmSync(scratch, { force: true }); }
}
