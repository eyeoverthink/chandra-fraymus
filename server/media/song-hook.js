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
 * The chorus first (R8 audit 2026-12-08, Vanta gap 2: the picker above put the 15 s hook of "Night Bus Home" on the outro
 * tag over the fade, the 30 s window began mid-line): with the song's own transcript (`segments`, what Whisper heard
 * sung — the music job's check.heard.transcript, a release's <base>-transcript.json) the hook is chorusHookWindow's —
 * the most repeated run of heard lines is the chorus, the 15 s window starts within 0.5 s of a chorus line and holds
 * whole lines, the 30 s window nests it on a line boundary, and the last 10 % (the outro fade) is kept out. The
 * energy/repetition picker is the fallback for a song without a transcript or without a chorus.
 *
 * Line boundaries (R9 audit 2026-12-08, Vanta gap 3: the 15 s hook of "Paper Satellites" cut the chorus's 4th line and
 * faded it; the 30 s window skipped the pre-chorus and ended mid-verse): the 15 s window ENDS on the chorus's last line
 * (it holds the chorus to its end; when the whole chorus fits it also starts on its first line), and a longer window
 * starts on the pre-chorus when the song has one (findPreChorus: the heard lines sung right before every chorus).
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
import { wordsOf, lineMatch } from './lyric-video.js';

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
 * With the song's own transcript (`segments`, Whisper's [{ start, end, text }]) the chorus decides instead
 * (chorusHookWindow); this energy/repetition picker is the fallback for a song with no transcript.
 */
export function nestedHookWindow(frames, seconds, { duration = frames.rms.length * frames.hop, core = HOOK.core, segments = null } = {}) {
  if (Array.isArray(segments) && segments.length) {
    const ch = chorusHookWindow(segments, seconds, { duration, core, frames });
    if (ch) return ch;
  }
  if (!(core > 0) || seconds <= core || duration < seconds) return pickHookWindow(frames, seconds, { duration });
  const c = pickHookWindow(frames, core, { duration });
  const w = pickHookWindow(frames, seconds, { duration, within: [c.end - seconds, c.start] });
  return { ...w, core: { start: c.start, end: c.end, score: c.score } };
}

// ── the chorus from the song's own transcript (R8 audit 2026-12-08, Vanta gap 2) ─────────────────────────────────────
// The energy/repetition picker put the 15 s hook of "Night Bus Home" on the outro tag over the fade (132.5–147.5 s;
// the choruses start at 41, 81 and 114 s) and the 30 s window began mid-line. The music job keeps what Whisper heard
// sung (check.heard.transcript, one segment per sung line); the chorus is the run of lines that comes back most often.

/** Two heard lines are the same sung line: F1 of their fuzzy word match ≥ `min`. Pure. */
export function sameLine(a, b, min = 0.8) {
  const x = wordsOf(a), y = wordsOf(b);
  return x.length > 0 && y.length > 0 && lineMatch(x, y).f1 >= min;
}

/**
 * The chorus in a transcript: the run of ≥ 2 consecutive heard lines that recurs most often (ties: the longer run, then
 * the earlier), and every place it is sung. Lines are grouped by sameLine. Null when no run of lines comes back. Pure.
 * @returns {{ lines: number, count, instances: [{ start, end, lines: [{ start, end, text }] }], groups }} | null
 */
export function findChorus(segments, { maxRun = 8 } = {}) {
  const segs = (Array.isArray(segments) ? segments : []).filter(s => Number.isFinite(+s.start) && Number.isFinite(+s.end) && +s.end > +s.start && wordsOf(s.text).length)
    .map(s => ({ start: +s.start, end: +s.end, text: String(s.text).trim() })).sort((a, b) => a.start - b.start);
  if (segs.length < 4) return null;
  const reps = [], gid = segs.map(s => { let k = reps.findIndex(r => sameLine(r, s.text)); if (k < 0) { reps.push(s.text); k = reps.length - 1; } return k; });
  let best = null;
  for (let k = 2; k <= Math.min(maxRun, Math.floor(segs.length / 2)); k++) {
    const seen = new Map();
    for (let i = 0; i + k <= segs.length; i++) {
      const key = gid.slice(i, i + k).join(',');
      if (new Set(gid.slice(i, i + k)).size < 2) continue;            // "night bus home ×2" is a tag, not a chorus
      const at = seen.get(key) || []; if (!at.length || i >= at[at.length - 1] + k) at.push(i); seen.set(key, at);
    }
    for (const [, at] of seen) {
      if (at.length < 2) continue;
      const cand = { k, at };
      if (!best || at.length > best.at.length || (at.length === best.at.length && (k > best.k || (k === best.k && at[0] < best.at[0])))) best = cand;
    }
  }
  if (!best) return null;
  const instances = best.at.map(i => { const lines = segs.slice(i, i + best.k); return { start: lines[0].start, end: lines[lines.length - 1].end, lines }; });
  return { lines: best.k, count: best.at.length, instances, segments: segs };
}

const meanRms = (frames, a, z) => { if (!frames) return 0; const i0 = Math.max(0, Math.floor(a / frames.hop)), i1 = Math.min(frames.rms.length, Math.ceil(z / frames.hop)); let s = 0; for (let i = i0; i < i1; i++) s += frames.rms[i]; return i1 > i0 ? s / (i1 - i0) : 0; };

/**
 * What a window holds of the heard lines: the whole lines (inside it, Whisper's ±`tol` s allowed), and the line it cuts
 * at its end (sung past the end), with how much of it is cut. Pure.
 */
export function linesIn(segs, start, end, tol = 0.5) {
  const whole = segs.filter(l => l.start >= start - tol && l.end <= end + tol);
  const cut = segs.filter(l => !whole.includes(l) && l.end > start + tol && l.start < end - tol);
  const outside = l => (l.end - l.start) - Math.max(0, Math.min(l.end, end) - Math.max(l.start, start));
  return { whole, cut, cutSeconds: +cut.reduce((n, l) => n + outside(l), 0).toFixed(2),
    lastWholeEnd: whole.length ? Math.max(...whole.map(l => l.end)) : null };
}

/**
 * The pre-chorus: the run of 1–3 heard lines sung right before at least two choruses that is the same run each time
 * (sameLine), ending within `gap` s of the chorus. Null when there is none. Pure.
 * @returns {{ lines, instances: [{ start, end, chorus }] }} | null
 */
export function findPreChorus(ch, { gap = 1.5, maxLines = 3 } = {}) {
  if (!ch?.instances?.length) return null;
  const segs = ch.segments, idxOf = inst => segs.findIndex(x => Math.abs(x.start - inst.start) < 1e-6);
  for (let k = maxLines; k >= 1; k--) {
    const runs = ch.instances.map(inst => { const i = idxOf(inst); if (i - k < 0) return null; const run = segs.slice(i - k, i); return inst.start - run[run.length - 1].end <= gap ? run : null; });
    const have = runs.map((r, n) => (r ? n : -1)).filter(n => n >= 0);
    for (const a of have) {
      const same = have.filter(b => runs[b].every((l, j) => sameLine(l.text, runs[a][j].text)));
      // a pre-chorus is not part of the chorus itself and repeats before ≥ 2 choruses
      if (same.length >= 2 && !runs[a].some(l => ch.instances.some(i => i.lines.some(c => sameLine(c.text, l.text))))) {
        return { lines: k, instances: same.map(n => ({ start: runs[n][0].start, end: runs[n][k - 1].end, chorus: n })) };
      }
    }
  }
  return null;
}

/** The lead a window takes before a line's first word (inside the 0.5 s the chorus rule allows; the fade-in is shorter). */
export const LINE_LEAD = 0.25;
/** The share at the song's end kept out of a hook (the outro fade), unless the song has no chorus. */
export const OUTRO_SHARE = 0.1;

/**
 * The hook window on the chorus (see above). The core (≤ `core` s) window starts LINE_LEAD before a chorus line —
 * the first line of a chorus when one fits — and holds whole lines (the line it may cut at its end is faded out:
 * `fadeOutFrom`); it ends before the last OUTRO_SHARE of the song. A longer window nests the core, starts on a heard
 * line too, and holds the whole chorus when it can. Among equals the louder (frames' RMS), then the earlier, wins.
 * Null when the transcript has no chorus or no chorus window fits. Pure.
 */
export function chorusHookWindow(segments, seconds, { duration, core = HOOK.core, frames = null, outroShare = OUTRO_SHARE } = {}) {
  const ch = findChorus(segments); if (!ch) return null;
  const D = Number(duration) || Math.max(...ch.segments.map(s => s.end));
  const limit = D * (1 - outroShare), segs = ch.segments;
  const lineStarts = ch.instances.flatMap((inst, n) => inst.lines.map((l, j) => ({ t: l.start, first: j === 0, inst: n })));
  // R9: a core window that holds its chorus to the last line (ends on the chorus's line boundary) scores 1.5, one that
  // starts on the chorus's first line 1; only chorus lines it cuts cost (a verse line after the chorus end is faded)
  const chorusEnd = n => ch.instances[n].end, isChorusLine = l => ch.instances.some(i => i.lines.some(c => Math.abs(c.start - l.start) < 1e-6));
  const coreLen = Math.min(seconds, core > 0 ? core : seconds);
  const score = (a, len, extra = 0) => { const L = linesIn(segs, a, a + len); return { L, s: extra - 0.15 * L.cutSeconds + 0.5 * (frames ? meanRms(frames, a, a + len) / (Math.max(...frames.rms) || 1) : 0) }; };
  let bestCore = null;
  for (const c of lineStarts) {
    const a = +Math.max(0, c.t - LINE_LEAD).toFixed(3), z = a + coreLen;
    if (z > limit + 1e-9 || z > D + 1e-9) continue;
    const L0 = linesIn(segs, a, z), endsChorus = L0.lastWholeEnd != null && Math.abs(L0.lastWholeEnd - chorusEnd(c.inst)) <= 0.5;
    const chorusCut = L0.cut.filter(isChorusLine), outside = l => (l.end - l.start) - Math.max(0, Math.min(l.end, z) - Math.max(l.start, a));
    const { L, s: s0 } = score(a, coreLen, (c.first ? 1 : 0) + (endsChorus ? 1.5 : 0));
    const s = s0 + 0.15 * L.cutSeconds - 0.15 * chorusCut.reduce((n, l) => n + outside(l), 0);
    if (!bestCore || s > bestCore.s + 1e-9) bestCore = { start: a, end: +z.toFixed(3), s, L, line: c };
  }
  if (!bestCore) return null;
  const pre = findPreChorus(ch);
  const pack = (w, L) => ({ start: w.start, end: w.end, by: 'chorus', chorusAt: ch.instances.map(i => +i.start.toFixed(2)), chorusLines: ch.lines, ...(pre ? { preChorusAt: pre.instances.map(i => +i.start.toFixed(2)) } : {}),
    wholeLines: L.whole.map(l => ({ start: l.start, end: l.end, text: l.text })), cutLine: L.cut.length ? { start: L.cut[0].start, end: L.cut[0].end, text: L.cut[0].text } : null,
    fadeOutFrom: L.cut.length && L.lastWholeEnd != null && L.lastWholeEnd < w.end ? +(L.lastWholeEnd - w.start).toFixed(3) : null, score: +w.s.toFixed(4) });
  const coreWin = { ...pack(bestCore, bestCore.L), endsOnChorus: Math.abs((bestCore.L.lastWholeEnd ?? -1) - chorusEnd(bestCore.line.inst)) <= 0.5 };
  if (seconds <= coreLen) return coreWin;
  // the longer window: a heard line's start, between core.end − seconds and core.start, wholly before the outro
  // (when no such window ends before the outro, the outro is allowed for the longer window only: the core stays put)
  const inst = ch.instances.find(i => i.start <= bestCore.line.t + 1e-9 && i.end >= bestCore.line.t);
  // R9: the pre-chorus right before this chorus, when the song has one: a window starting on it scores 2 more
  const preHere = pre?.instances.find(p => inst && Math.abs(p.end - inst.start) <= 1.5 + 1e-9) || null;
  let best = null;
  for (const lim of [limit, D]) {
    for (const l of segs) {
      const a = +Math.max(0, l.start - LINE_LEAD).toFixed(3), z = a + seconds;
      if (a > bestCore.start + 1e-9 || z < bestCore.end - 1e-9 || z > D + 1e-9 || z > lim + 1e-9) continue;
      const onPre = !!preHere && Math.abs(l.start - preHere.start) < 1e-6;
      const { L, s } = score(a, seconds, (inst && a <= inst.start && z >= inst.end - 0.5 ? 1 : 0) + (onPre ? 2 : 0));
      if (!best || s > best.s + 1e-9) best = { start: a, end: +z.toFixed(3), s, L, onPre };
    }
    if (best) break;
  }
  if (!best) return null;
  return { ...pack(best, best.L), startsOnPreChorus: !!best.onPre, core: { start: coreWin.start, end: coreWin.end, score: coreWin.score, endsOnChorus: coreWin.endsOnChorus } };
}

/**
 * The hook of `song` (path) as a mastered bed `seconds` long: chosen on the song itself (nested around the 15 s hook,
 * nestedHookWindow), cut from the full mix — or from `instrumental` only with `useInstrumental: true` (the same window:
 * the stems are aligned to the master) — faded, mastered to −14 LUFS / −1 dBTP and measured.
 * @returns {{ file, start, end, seconds, window, source, fromInstrumental, measured, judged }}
 */
export async function songHookBed({ song, instrumental = null, useInstrumental = false, seconds, outFile, workDir, fadeIn = HOOK.fadeIn, fadeOut = HOOK.fadeOut, target = 'web', core = HOOK.core, segments = null }) {
  if (!song || !existsSync(song)) throw new Error('the song file is not on disk');
  const x = await decodeMono(song), duration = x.length / HOOK.rate;
  if (duration < seconds + 0.5) throw new Error(`the song is ${duration.toFixed(1)} s long: too short for a ${seconds} s hook`);
  const w = nestedHookWindow(hookFrames(x), seconds, { duration, core, segments });
  // a line the window cuts at its end is faded out from the end of the last whole line (≤ 3 s), not chopped
  const fadeLen = w.fadeOutFrom != null ? Math.min(3, Math.max(fadeOut, seconds - w.fadeOutFrom)) : fadeOut;
  const src = useInstrumental && instrumental && existsSync(instrumental) ? instrumental : song;
  mkdirSync(workDir, { recursive: true });
  const scratch = join(workDir, `hook-limited-${randomUUID().slice(0, 6)}.wav`);
  const pre = `atrim=start=${w.start.toFixed(3)}:duration=${seconds},asetpts=PTS-STARTPTS,aformat=channel_layouts=stereo,afade=t=in:st=0:d=${fadeIn},afade=t=out:st=${(seconds - fadeLen).toFixed(3)}:d=${fadeLen.toFixed(3)},apad=whole_dur=${seconds},atrim=duration=${seconds}`;
  const t = loudnessTarget(target);
  try {
    const m = await masterAudio({ input: src, output: outFile, scratch, preFilter: pre, target: { ...t, TP: t.TP - 0.2 } });
    return { file: outFile, start: w.start, end: w.end, seconds, window: w, source: basename(src), fromInstrumental: src !== song, measured: m.measured, judged: judgeLoudness(m.measured, t), method: m.method };
  } finally { rmSync(scratch, { force: true }); }
}
