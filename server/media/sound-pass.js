/**
 * The sound pass: an ambience bed under a film, an impact hit with a reverb tail where a title or reveal lands, and the
 * bed ducked under any voice. Why (2026-12-05, docs/WORLD-TO-FILM-OUTLINE.md §13): films from camera takes and Wan
 * motion clips came out silent, and narrated films had nothing under the voice. Every sound here is synthesised from
 * seeded noise and oscillators — no model, no download, the same seed gives the same sound.
 *
 * Pure (tested): `bedFor(text)` picks a bed from the words, `synthBed(kind, seconds)` and `synthHit()` make stereo
 * samples, `writeWavStereo`. `addSoundPass(in, out, opts)` lays them under a video with ffmpeg.
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { loudnessTarget, measureFileLoudness, judgeLoudness, deliverAudio } from './loudness.js';

export const SR = 48000;
export const BEDS = {
  rain: 'steady rain with drops close by',
  storm: 'heavy rain with rolling thunder',
  city: 'a city street: traffic rumble, cars passing',
  wind: 'wind in gusts',
  sea: 'waves on a shore',
  forest: 'a quiet forest with birds',
  night: 'a quiet night with crickets',
  room: 'room tone: a quiet interior',
};
// words → bed, strongest first; the first that matches wins
const BED_WORDS = [
  ['storm', /\b(storm|stormy|thunderstorm|rainstorm|thunder|lightning|downpour)\b/i],
  ['rain', /\b(rain|rainy|raining|drizzle|wet street|showers?)\b/i],
  ['sea', /\b(sea|ocean|beach|shore|waves?|harbou?r|coast)\b/i],
  ['wind', /\b(wind|windy|gale|desert|mountain|cliff|blizzard|snow)\b/i],
  ['forest', /\b(forest|woods|jungle|garden|park|meadow|birds?)\b/i],
  ['city', /\b(city|street|traffic|downtown|avenue|square|market|cars?|urban|crowd)\b/i],
  ['night', /\b(night|midnight|crickets?|moonlit)\b/i],
  ['room', /\b(room|office|kitchen|interior|indoors?|studio|bedroom|hall)\b/i],
];
/** The bed the words ask for, with the word that decided it; default room tone. */
export function bedFor(text) {
  for (const [bed, re] of BED_WORDS) { const m = String(text || '').match(re); if (m) return { bed, why: `"${m[0]}" in the prompt` }; }
  return { bed: 'room', why: 'no place or weather word: quiet room tone' };
}

// ── synthesis ─────────────────────────────────────────────────────────────────────────────────────────────────
function rng(seed) { let a = (seed >>> 0) || 1; return () => { a ^= a << 13; a >>>= 0; a ^= a >> 17; a ^= a << 5; a >>>= 0; return a / 2147483648 - 1; }; }
const lp = (x, cut, prev) => prev + (x - prev) * Math.min(1, 2 * Math.PI * cut / SR);   // one-pole low-pass step

/** Stereo ambience: {L, R} Float32Arrays, peak ≈ 0.5, 1.5 s fades. */
export function synthBed(kind, seconds, { seed = 7 } = {}) {
  const n = Math.max(1, Math.round(seconds * SR)), L = new Float32Array(n), R = new Float32Array(n);
  const r1 = rng(seed), r2 = rng(seed + 101), ev = rng(seed + 202);
  let a1 = 0, a2 = 0, b1 = 0, b2 = 0, br = 0;        // filter states
  // sparse events: drops, car passes, bird chirps, cricket pulses, thunder
  const events = [];
  const add = (t, type, extra = {}) => events.push({ at: Math.round(t * SR), type, ...extra });
  const perSec = { rain: 14, storm: 22, city: 0.18, forest: 0.5, night: 1.6, sea: 0, wind: 0, room: 0 }[kind] || 0;
  for (let t = 0; t < seconds; t += 1 / Math.max(perSec, 1e-9)) { if (!perSec) break; add(t + Math.abs(ev()) / perSec, kind === 'storm' || kind === 'rain' ? 'drop' : kind === 'city' ? 'car' : kind === 'forest' ? 'bird' : 'cricket', { pan: ev(), f: Math.abs(ev()) }); }
  if (kind === 'storm') for (let t = 1 + Math.abs(ev()) * 3; t < seconds; t += 6 + Math.abs(ev()) * 6) add(t, 'thunder', { pan: ev() * 0.6 });
  for (let i = 0; i < n; i++) {
    const t = i / SR, w1 = r1(), w2 = r2();
    let l = 0, r = 0;
    if (kind === 'rain' || kind === 'storm') { a1 = lp(w1, 3800, a1); a2 = lp(w2, 3800, a2); l = a1 * 0.55; r = a2 * 0.55; }
    else if (kind === 'city') { br = lp((w1 + w2) / 2, 140, br); a1 = lp(w1, 1500, a1); a2 = lp(w2, 1500, a2); l = br * 3 + a1 * 0.12; r = br * 3 + a2 * 0.12; }
    else if (kind === 'wind') { const cut = 300 + 500 * (0.5 + 0.5 * Math.sin(t * 0.7 + Math.sin(t * 0.23) * 2)); const g = 0.4 + 0.6 * (0.5 + 0.5 * Math.sin(t * 0.37)); a1 = lp(w1, cut, a1); a2 = lp(w2, cut * 1.1, a2); l = a1 * g * 1.6; r = a2 * g * 1.6; }
    else if (kind === 'sea') { const wave = Math.pow(0.5 + 0.5 * Math.sin(2 * Math.PI * t / 7.5 - 1.2), 3); a1 = lp(w1, 900 + 1800 * wave, a1); a2 = lp(w2, 900 + 1800 * wave, a2); l = a1 * (0.15 + 0.9 * wave); r = a2 * (0.15 + 0.9 * wave); }
    else if (kind === 'forest' || kind === 'night') { a1 = lp(w1, 2500, a1); a2 = lp(w2, 2500, a2); l = a1 * 0.05; r = a2 * 0.05; }
    else { b1 = lp(w1, 350, b1); b2 = lp(w2, 350, b2); l = b1 * 0.5; r = b2 * 0.5; }
    L[i] = l; R[i] = r;
  }
  for (const e of events) {
    const panL = 0.5 - 0.5 * e.pan, panR = 0.5 + 0.5 * e.pan;
    if (e.type === 'drop') { const len = Math.round(SR * 0.012), f = 2000 + 3000 * e.f; for (let k = 0; k < len && e.at + k < n; k++) { const s = Math.sin(2 * Math.PI * f * k / SR) * Math.exp(-k / (len / 4)) * 0.18; L[e.at + k] += s * panL; R[e.at + k] += s * panR; } }
    else if (e.type === 'car') { const len = Math.round(SR * 3.5); let st = 0; const nz = rng(e.at + 3); for (let k = 0; k < len && e.at + k < n; k++) { const p = k / len, env = Math.sin(Math.PI * p) ** 2; st = lp(nz(), 600 + 900 * env, st); const pan = -1 + 2 * p; L[e.at + k] += st * env * 1.2 * (0.5 - 0.5 * pan); R[e.at + k] += st * env * 1.2 * (0.5 + 0.5 * pan); } }
    else if (e.type === 'bird') { const chirps = 2 + Math.floor(e.f * 4); for (let c = 0; c < chirps; c++) { const at = e.at + Math.round(c * SR * 0.13), len = Math.round(SR * 0.08), f0 = 2600 + 1800 * e.f; for (let k = 0; k < len && at + k < n; k++) { const p = k / len, s = Math.sin(2 * Math.PI * (f0 + 1500 * p) * k / SR) * Math.sin(Math.PI * p) * 0.12; L[at + k] += s * panL; R[at + k] += s * panR; } } }
    else if (e.type === 'cricket') { for (let c = 0; c < 5; c++) { const at = e.at + Math.round(c * SR * 0.045), len = Math.round(SR * 0.025); for (let k = 0; k < len && at + k < n; k++) { const s = Math.sin(2 * Math.PI * 4600 * k / SR) * Math.sin(Math.PI * k / len) * 0.07; L[at + k] += s * panL; R[at + k] += s * panR; } } }
    else if (e.type === 'thunder') { const len = Math.round(SR * 4); let st = 0; const nz = rng(e.at + 9); for (let k = 0; k < len && e.at + k < n; k++) { const p = k / len, env = Math.min(1, p * 25) * Math.exp(-p * 4); st = lp(nz(), 180, st); L[e.at + k] += st * env * 6 * panL; R[e.at + k] += st * env * 6 * panR; } }
  }
  return fadeAndPeak({ L, R }, 1.5, 0.5);
}

/** Simple Schroeder reverb (4 combs, 2 all-passes) for the hit's tail. */
function reverb(x, { mix = 0.35, decay = 0.82 } = {}) {
  const combs = [1557, 1617, 1491, 1422].map(d => ({ d: Math.round(d * SR / 44100), b: null, i: 0 }));
  const aps = [225, 556].map(d => ({ d: Math.round(d * SR / 44100), b: null, i: 0 }));
  for (const c of [...combs, ...aps]) c.b = new Float32Array(c.d);
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    let s = 0;
    for (const c of combs) { const o = c.b[c.i]; c.b[c.i] = x[i] + o * decay; c.i = (c.i + 1) % c.d; s += o; }
    s /= combs.length;
    for (const a of aps) { const o = a.b[a.i]; const v = s + o * 0.5; a.b[a.i] = v; a.i = (a.i + 1) % a.d; s = o - v * 0.5; }
    y[i] = x[i] * (1 - mix) + s * mix * 2.2;
  }
  return y;
}
/** An impact hit: a falling low sine, a noise burst, a reverb tail. {L, R}, about `seconds` long. */
export function synthHit({ seconds = 3, seed = 11 } = {}) {
  const n = Math.round(seconds * SR), x = new Float32Array(n), nz = rng(seed);
  let ph = 0, st = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR, f = 35 + 40 * Math.exp(-t * 6);
    ph += 2 * Math.PI * f / SR;
    st = lp(nz(), 2500, st);
    x[i] = Math.sin(ph) * Math.exp(-t * 2.2) * 0.9 + st * Math.exp(-t * 18) * 1.4;
  }
  const wet = reverb(x);
  const R = Float32Array.from(wet, (v, i) => v * 0.96 + (i > 240 ? wet[i - 240] * 0.04 : 0));
  return fadeAndPeak({ L: wet, R }, 0.002, 0.9, 0.6);
}

function fadeAndPeak({ L, R }, fadeIn, peak, fadeOut = fadeIn) {
  const n = L.length, fi = Math.round(fadeIn * SR), fo = Math.round(fadeOut * SR);
  let m = 1e-9;
  for (let i = 0; i < n; i++) { const g = Math.min(1, i / Math.max(1, fi), (n - 1 - i) / Math.max(1, fo)); L[i] *= g; R[i] *= g; m = Math.max(m, Math.abs(L[i]), Math.abs(R[i])); }
  const k = peak / m;
  for (let i = 0; i < n; i++) { L[i] *= k; R[i] *= k; }
  return { L, R };
}
/** RMS of a channel in dBFS (for tests and the result). */
export const rmsDb = x => { let s = 0; for (const v of x) s += v * v; return +(10 * Math.log10(s / Math.max(1, x.length) + 1e-12)).toFixed(1); };

export function writeWavStereo({ L, R }) {
  const n = L.length, buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, L[i])) * 32767), 44 + i * 4); buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, R[i])) * 32767), 46 + i * 4); }
  return buf;
}

// ── laying it under a film ───────────────────────────────────────────────────────────────────────────────────
const run = (cmd, args) => new Promise((res, rej) => { const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', err = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; }); p.on('error', rej); p.on('close', c => (c === 0 ? res({ out, err }) : rej(new Error(`${cmd} exited ${c}: ${err.slice(-400)}`)))); });
async function info(path) {
  const { out } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path]);
  const j = JSON.parse(out);
  return { seconds: Number(j.format?.duration || 0), audio: (j.streams || []).some(s => s.codec_type === 'audio') };
}

/**
 * Lay a sound pass under a video. Options: prompt (picks the bed), bed (overrides), hitAt (seconds, or null for none;
 * default: a hit at the start when the film has no voice), seed. A film with its own sound keeps it on top and the bed
 * is ducked under it; a silent film gets the bed at ambience level. Returns what was done.
 */
export async function addSoundPass(inPath, outPath, { prompt = '', bed = null, hitAt, seed = 7, loudness = null } = {}) {
  const v = await info(inPath);
  if (!v.seconds) throw new Error('the video has no length');
  const chosen = bed && BEDS[bed] ? { bed, why: 'asked for' } : bedFor(prompt);
  const hit = hitAt === undefined ? (v.audio ? null : 0.1) : hitAt;
  const bedSamples = synthBed(chosen.bed, v.seconds + 0.5, { seed });
  if (hit != null && hit >= 0 && hit < v.seconds) {
    const h = synthHit({ seed: seed + 1 }), at = Math.round(hit * SR);
    for (let i = 0; i < h.L.length && at + i < bedSamples.L.length; i++) { bedSamples.L[at + i] += h.L[i] * 0.9; bedSamples.R[at + i] += h.R[i] * 0.9; }
  }
  const dir = dirname(outPath); mkdirSync(dir, { recursive: true });
  const wav = join(dir, `sound-bed-${chosen.bed}.wav`);
  writeFileSync(wav, writeWavStereo(bedSamples));
  // the film's own sound on top with the bed ducked under it (to −14 LUFS); a silent film's bed alone at an ambience
  // level a viewer can talk over (−23) unless a delivery level is asked (`loudness`: 'web' | 'broadcast' | {I, TP, LRA}).
  // Two passes: the mix is measured first, then one linear gain applied (single-pass loudnorm undershot short clips).
  const graph = v.audio
    ? '[0:a]aformat=sample_rates=48000:channel_layouts=stereo,asplit=2[voice][key];[1:a]volume=0.5[bed];[bed][key]sidechaincompress=threshold=0.02:ratio=10:attack=15:release=450[ducked];[voice][ducked]amix=inputs=2:normalize=0:duration=first'
    : `[1:a]atrim=duration=${v.seconds.toFixed(3)}`;
  const target = loudnessTarget(loudness || (v.audio ? 'web' : 'ambience'));
  // the mix is written out, then delivered like every other soundtrack (loudness.js deliverAudio): a limiter when the
  // gain needs one, a linear second pass, stereo AAC held under the true-peak ceiling. The bare second pass this replaced
  // shipped −14.0 LUFS at −0.8 dBTP over a −1 dBTP ceiling (R3 audit 2026-12-07).
  const premix = join(dir, `sound-premix-${process.pid}-${Date.now()}.wav`), aac = join(dir, `sound-mix-${process.pid}-${Date.now()}.m4a`);
  let d;
  try {
    await run('ffmpeg', ['-y', '-v', 'error', '-i', inPath, '-i', wav, '-filter_complex', `${graph},aresample=48000[a]`, '-map', '[a]', '-c:a', 'pcm_f32le', premix]);
    d = await deliverAudio({ input: premix, output: aac, workDir: dir, target });
    await run('ffmpeg', ['-y', '-v', 'error', '-i', inPath, '-i', aac, '-map', '0:v', '-map', '1:a', '-c', 'copy', '-shortest', '-movflags', '+faststart', outPath]);
  } finally { for (const f of [premix, aac, d?.masterWav, d?.scratch]) if (f) rmSync(f, { force: true }); }
  const after = await info(outPath);
  if (!after.audio) throw new Error('the sound pass produced no audio track');
  let measured = null; try { measured = await measureFileLoudness(outPath); } catch (e) { console.error('[sound-pass] loudness:', e.message); }
  const judged = judgeLoudness(measured, target);
  return { bed: chosen.bed, about: BEDS[chosen.bed], why: chosen.why, hitAt: hit, ducked: v.audio, seconds: after.seconds, wav, channels: 2,
    loudness: { target, measured, ok: judged.ok, problems: judged.problems, detail: judged.detail, limiter: d.master.limiter, method: d.method } };
}
