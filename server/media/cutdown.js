/**
 * Cut-downs — 15 s and 30 s social edits of a finished song that sound edited by a person, not trimmed from the head.
 *
 * Round 2 of the client-6 audit (2026-12-07) found the "cut-downs" were the first 15 / 30 s of the song with a traffic
 * bed under them: the intro played, the hook never arrived and the end was a fade in the middle of a bar. Here:
 *
 *   grid     — the beat from the song's own measured tempo (music.js stores the plan BPM; the onset envelope and
 *              music.js `tempoOf` find it when none is given), its phase from where the onsets line up, and bars of
 *              `beatsPerBar` beats starting on the beat that carries the most onset energy (the downbeat).
 *   section  — the loudest stretch of whole bars (bar RMS; within 1 dB of the best the EARLIEST wins — the first
 *              chorus rather than the last), starting on a downbeat.
 *   edit     — that stretch, then the song's own ending (its last bars) joined on a downbeat with a 40 ms
 *              equal-power crossfade that finishes just before the incoming downbeat's transient; a song too short
 *              for a join plays straight from the section. Nothing is padded: every second is the song's own audio.
 *   sound    — optional (`sfx`): a riser synthesized here over the bar before the join and an impact (flat/audio.js
 *              `boom`) on the first downbeat and on the join, mixed 6–9 dB under the music. Arithmetic only, no samples.
 *   deliver  — two-pass linear loudness (loudness.js masterAudio) to −14 LUFS under the ceiling, a 24-bit WAV cut to
 *              the exact sample count, and conform.js `conformLength` to exactly 15.000 / 30.000 s as AAC; every file
 *              is measured again (length, loudness, true peak) and judged.
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tempoOf } from './music.js';
import { synthSfx, RATE as SFX_RATE } from './flat/audio.js';
import { masterAudio, measureFileLoudness, judgeMaster, MUSIC_MASTER } from './loudness.js';
import { conformLength, probeMedia } from './conform.js';

export const CUTDOWN_LENGTHS = [15, 30];
const RATE = 48000;
const XFADE = 0.04, PRE = 0.005;

const decode = (path, rate, channels) => new Promise((res, rej) => {
  const p = spawn('ffmpeg', ['-v', 'error', '-i', path, '-ac', String(channels), '-ar', String(rate), '-f', 'f32le', 'pipe:1'], { windowsHide: true });
  const out = [], err = []; p.stdout.on('data', d => out.push(d)); p.stderr.on('data', d => err.push(d)); p.on('error', rej);
  p.on('close', c => { if (c !== 0) return rej(new Error(`ffmpeg: ${Buffer.concat(err).toString().trim().slice(-300)}`)); const b = Buffer.concat(out); res(new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + Math.floor(b.length / 4) * 4))); });
});

/** Onset envelope of mono samples: the rise of log high-passed energy in ~10 ms hops. Pure. */
export function onsetEnvelope(mono, rate) {
  const hop = Math.max(1, Math.round(rate * 0.01)), hops = Math.floor(mono.length / hop), e = new Float64Array(hops);
  for (let k = 0; k < hops; k++) { let s = 0; for (let i = Math.max(1, k * hop); i < (k + 1) * hop; i++) { const d = mono[i] - mono[i - 1]; s += d * d; } e[k] = Math.log10(s / hop + 1e-10); }
  const env = new Float64Array(hops); for (let k = 1; k < hops; k++) env[k] = Math.max(0, e[k] - e[k - 1]);
  return { env, hopSeconds: hop / rate };
}

/**
 * The beat grid. `bpm` (the song's own) wins; else the tempo is measured. The phase is where the onsets line up best;
 * the downbeat is the beat of the bar with the most onset energy. Pure.
 * @returns {{ bpm, beat, bar, beats: number[], downbeats: number[], tempoFrom }}
 */
export function beatGrid(mono, rate, { bpm = null, beatsPerBar = 4 } = {}) {
  const { env, hopSeconds } = onsetEnvelope(mono, rate);
  let tempoFrom = 'given';
  if (!(bpm >= 40 && bpm <= 240)) {
    // tempoOf wants ~23 ms hops: pool the 10 ms envelope by its maximum
    const k = 2, pooled = Array.from({ length: Math.floor(env.length / k) }, (_, i) => Math.max(env[i * k], env[i * k + 1]));
    bpm = tempoOf(pooled, hopSeconds * k).bpm; tempoFrom = 'measured';
    if (!bpm) throw new Error('no beat could be found in the song');
  }
  const beat = 60 / bpm, P = beat / hopSeconds, seconds = mono.length / rate;
  const at = h => { const i = Math.round(h); let m = 0; for (let j = i - 1; j <= i + 1; j++) if (j >= 0 && j < env.length) m = Math.max(m, env[j]); return m; };
  let bestPhase = 0, best = -1;
  for (let ph = 0; ph < P; ph += 0.5) { let s = 0; for (let h = ph; h < env.length; h += P) s += at(h); if (s > best) { best = s; bestPhase = ph; } }
  // the envelope at hop k is the rise INTO hop k: the onset sits about half a hop earlier
  const first = Math.max(0, (bestPhase - 0.5) * hopSeconds);
  const beats = []; for (let t = first; t < seconds; t += beat) beats.push(+t.toFixed(4));
  // the downbeat: the beat position in the bar with the most broadband energy just after it (the kick, the accent).
  // Not the high-passed onset strength used for the phase — that favours bright hats over the bar's heavy first beat.
  const punch = t => { const a = Math.round(t * rate), z = Math.min(mono.length, a + Math.round(0.08 * rate)); let s = 0; for (let k = a; k < z; k++) s += mono[k] * mono[k]; return Math.sqrt(s / Math.max(1, z - a)); };
  const strength = Array.from({ length: beatsPerBar }, (_, o) => beats.filter((_, i) => i % beatsPerBar === o).reduce((s, t) => s + punch(t), 0));
  const offset = strength.indexOf(Math.max(...strength));
  return { bpm: +bpm.toFixed(2), beat, bar: beat * beatsPerBar, beats, downbeats: beats.filter((_, i) => i % beatsPerBar === offset), tempoFrom };
}

/** The exact time of the transient nearest `t` (±`radius`), by the biggest 2 ms rise in high-passed energy; `t` if none. Pure. */
export function snapToOnset(mono, rate, t, radius = 0.04) {
  const w = Math.max(1, Math.round(rate * 0.002)), a = Math.max(1, Math.round((t - radius) * rate)), z = Math.min(mono.length - w, Math.round((t + radius) * rate));
  let prev = null, bestRise = 0, bestAt = t;
  for (let i = a; i < z; i += w) {
    let s = 0; for (let k = i; k < i + w; k++) { const d = mono[k] - mono[k - 1]; s += d * d; }
    const db = 10 * Math.log10(s / w + 1e-12);
    if (prev != null && db - prev > bestRise) { bestRise = db - prev; bestAt = i / rate; }
    prev = db;
  }
  return bestRise >= 6 ? bestAt : t;
}

/** RMS (dB) of each bar between consecutive downbeats. Pure. */
export function barEnergy(mono, rate, downbeats) {
  return downbeats.slice(0, -1).map((t, i) => {
    const a = Math.round(t * rate), z = Math.min(mono.length, Math.round(downbeats[i + 1] * rate)); let s = 0;
    for (let k = a; k < z; k++) s += mono[k] * mono[k];
    return 10 * Math.log10(s / Math.max(1, z - a) + 1e-12);
  });
}

/**
 * Where to cut. Body: `bodyBars` whole bars from the strongest downbeat; then the song's ending from a downbeat,
 * so the cut ends where the song ends. Pure.
 * @returns {{ start, body: {from, to}, tail: {from, to} | null, join: number | null, strongestDb, sectionBars }}
 */
export function planCutdown({ downbeats, bar, energy, seconds, target }) {
  const W = Math.floor(target / bar);
  if (W < 2 || seconds < target) throw new Error(`the song (${seconds.toFixed(1)} s) is too short for a ${target} s cut-down`);
  const tailBars = W >= 6 ? 2 : 1, bodyBars = W - tailBars, tailLen = target - bodyBars * bar;
  const ends = downbeats.filter(d => d + tailLen <= seconds + 1e-6);
  const E = ends.length ? ends[ends.length - 1] : null;
  const score = (i, n) => { let p = 0; for (let k = i; k < i + n; k++) p += 10 ** (energy[k] / 10); return 10 * Math.log10(p / n + 1e-12); };
  const pick = (n, ok) => {
    // a section starts on a bar that is itself loud (within 3 dB of the loudest bar in it), not a bar early
    const cands = downbeats.map((d, i) => ({ d, i })).filter(({ d, i }) => i + n <= energy.length && ok(d) && energy[i] >= Math.max(...energy.slice(i, i + n)) - 3);
    if (!cands.length) return null;
    const scored = cands.map(c => ({ ...c, db: score(c.i, n) })), top = Math.max(...scored.map(c => c.db));
    return { ...scored.find(c => c.db >= top - 1), top };
  };
  const joined = E != null ? pick(bodyBars, d => d + bodyBars * bar <= E - bar * 0.5) : null;
  if (joined) {
    const to = joined.d + bodyBars * bar;
    return { start: joined.d, body: { from: joined.d, to }, tail: { from: E, to: E + tailLen }, join: bodyBars * bar, strongestDb: +joined.top.toFixed(1), sectionBars: bodyBars };
  }
  const straight = pick(W, d => d + target <= seconds + 1e-6);
  if (!straight) throw new Error(`no ${target} s stretch of the song starts on a downbeat`);
  return { start: straight.d, body: { from: straight.d, to: straight.d + target }, tail: null, join: null, strongestDb: +straight.top.toFixed(1), sectionBars: W };
}

/** A riser: noise through a rising band, a rising tone, a crescendo; `secs` long at `rate`. Pure. */
export function synthRiser(secs, rate = RATE, seed = 3) {
  const n = Math.round(secs * rate), out = new Float32Array(n); let a = seed >>> 0 || 1, lp = 0, hp = 0, ph = 0;
  for (let i = 0; i < n; i++) {
    a ^= a << 13; a >>>= 0; a ^= a >> 17; a ^= a << 5; a >>>= 0; const nz = a / 2147483648 - 1, u = i / n;
    // band-passed noise (one-pole low-pass minus a slower one) whose band climbs, under a tone sweeping up three octaves
    lp += (0.01 + 0.25 * u * u) * (nz - lp); hp += 0.004 * (lp - hp);
    ph += 2 * Math.PI * (180 * 2 ** (u * 3)) / rate;
    out[i] = ((lp - hp) * 2.5 + 0.25 * Math.sin(ph)) * u ** 2.2 * Math.min(1, (n - i) / (rate * 0.01));
  }
  return out;
}
const resample = (x, from, to) => { const n = Math.round(x.length * to / from), y = new Float32Array(n); for (let i = 0; i < n; i++) { const p = i * from / to, k = Math.floor(p), f = p - k; y[i] = (x[k] || 0) * (1 - f) + (x[k + 1] || 0) * f; } return y; };
const rms = (x, a = 0, z = x.length) => { let s = 0; for (let i = a; i < z; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, z - a)); };

/** A 32-bit float WAV of interleaved samples. */
export function wavF32(samples, rate, channels) {
  const buf = Buffer.alloc(44 + samples.length * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples.length * 4, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(3, 20); buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * channels * 4, 28); buf.writeUInt16LE(channels * 4, 32); buf.writeUInt16LE(32, 34); buf.write('data', 36); buf.writeUInt32LE(samples.length * 4, 40);
  for (let i = 0; i < samples.length; i++) buf.writeFloatLE(samples[i], 44 + i * 4);
  return buf;
}

/**
 * Render the edit: stereo `src` (interleaved, RATE) per `plan`, exactly `target` seconds, optional sound design. Pure.
 * @returns {{ mix: Float32Array, joins: number[], sfx: object[] }}
 */
export function renderCut(src, plan, target, { mono, sfx = true } = {}) {
  const C = 2, N = Math.round(target * RATE), out = new Float32Array(N * C), frames = src.length / C;
  const put = (outAt, from, len, gain = () => 1) => { for (let i = 0; i < len; i++) { const o = outAt + i, s = from + i; if (o < 0 || o >= N || s < 0 || s >= frames) continue; const g = gain(i); out[o * C] += src[s * C] * g; out[o * C + 1] += src[s * C + 1] * g; } };
  // output time 0 is PRE before the first downbeat, so the downbeat's transient is not shaved by the 5 ms fade-in
  const pre = Math.round(PRE * RATE), start = Math.round(plan.start * RATE) - pre, fadeIn = pre;
  const sfxLog = [];
  // where the tail's downbeat lands in the output: the body's own next downbeat
  const Jout = plan.tail ? pre + Math.round(plan.join * RATE) : null;
  if (!plan.tail) put(0, start, N, i => Math.min(1, i / fadeIn));
  else {
    // equal-power crossfade of XFADE that finishes PRE before the incoming downbeat's transient
    const x = Math.round(XFADE * RATE), a = Jout - pre - x;
    put(0, start, a + x, i => (i < fadeIn ? i / fadeIn : i < a ? 1 : Math.cos(0.5 * Math.PI * Math.min(1, (i - a) / x))));
    put(a, Math.round(plan.tail.from * RATE) - pre - x, N - a, i => (i < x ? Math.sin(0.5 * Math.PI * i / x) : 1));
  }
  // the song's own ring-out, not silence, fills to the end; a short fade closes it
  const fo = Math.round(0.3 * RATE); for (let i = 0; i < fo; i++) { const g = 1 - (i + 1) / fo, o = N - fo + i; out[o * C] *= g; out[o * C + 1] *= g; }
  if (sfx) {
    const level = rms(mono || out, 0, Math.min((mono || out).length, N)) || 0.05;
    const add = (x, at, gainDb, name) => { const g = level * 10 ** (gainDb / 20) / (rms(x) || 1), o = Math.round(at * RATE); for (let i = 0; i < x.length; i++) { const k = o + i; if (k < 0 || k >= N) continue; out[k * C] += x[i] * g; out[k * C + 1] += x[i] * g; } sfxLog.push({ name, at: +at.toFixed(3), seconds: +(x.length / RATE).toFixed(3), gainDb }); };
    const boom = resample(synthSfx('boom', 5), SFX_RATE, RATE);
    add(boom, PRE, -9, 'impact');
    if (plan.tail) {
      const j = Jout / RATE, riserLen = Math.min(4, Math.max(1, plan.bar || 2));
      add(synthRiser(riserLen), j - riserLen, -6, 'riser');
      add(boom, j, -9, 'impact');
    }
  }
  return { mix: out, firstDownbeat: PRE, joins: plan.tail ? [+(Jout / RATE).toFixed(4)] : [], sfx: sfxLog };
}

const ffmpeg = args => new Promise((res, rej) => {
  const p = spawn('ffmpeg', ['-v', 'error', '-y', ...args], { windowsHide: true }); let err = '';
  p.stderr.on('data', d => { err += d; }); p.on('error', rej);
  p.on('close', c => (c === 0 ? res() : rej(new Error(`ffmpeg: ${err.trim().slice(-300)}`))));
});

/**
 * One cut-down of `input` (a mastered song) into `outDir`: `<base>-<n>s.wav` (24-bit 48 kHz, exact sample count)
 * and `<base>-<n>s.m4a` (conformLength, AAC). `bpm`: the song's tempo when known.
 */
export async function makeCutdown(input, outDir, { seconds = 15, bpm = null, beatsPerBar = 4, sfx = true, base = 'cut', target = MUSIC_MASTER, decoded = null } = {}) {
  if (!CUTDOWN_LENGTHS.includes(seconds) && !(seconds >= 5 && seconds <= 120)) throw new Error('a cut-down is 5–120 s (15 or 30 for social)');
  mkdirSync(outDir, { recursive: true });
  const { stereo, mono } = decoded || await decodeSong(input);
  const songSeconds = mono.length / RATE;
  const grid = beatGrid(mono, RATE, { bpm, beatsPerBar });
  const downbeats = grid.downbeats.map(t => snapToOnset(mono, RATE, t));
  const energy = barEnergy(mono, RATE, downbeats);
  const plan = { ...planCutdown({ downbeats, bar: grid.bar, energy, seconds: songSeconds, target: seconds }), bar: grid.bar };
  const cut = renderCut(stereo, plan, seconds, { mono: mono.subarray(Math.round(plan.start * RATE), Math.round((plan.start + seconds) * RATE)), sfx });
  const tag = `${base}-${seconds}s`, work = join(outDir, `.${tag}-${randomUUID().slice(0, 6)}`);
  mkdirSync(work, { recursive: true });
  try {
    const raw = join(work, 'cut.wav'); writeFileSync(raw, wavF32(cut.mix, RATE, 2));
    let ceiling = target.TP - 0.5, result = null;
    for (let n = 1; n <= 3; n++) {
      // the AAC encode of conformLength overshoots the peak a little: the WAV is mastered under a lower ceiling first
      const m = await masterAudio({ input: raw, output: join(work, 'master.wav'), scratch: join(work, 'limited.wav'), target: { ...target, TP: ceiling } });
      const wav = join(outDir, `${tag}.wav`), aac = join(outDir, `${tag}.m4a`), samples = Math.round(seconds * RATE);
      await ffmpeg(['-i', m.file, '-af', `apad=whole_len=${samples},atrim=end_sample=${samples}`, '-c:a', 'pcm_s24le', '-ar', String(RATE), wav]);
      const conform = await conformLength(wav, aac, seconds);
      const [wavM, aacM, wavP, aacP] = await Promise.all([measureFileLoudness(wav), measureFileLoudness(aac), probeMedia(wav), probeMedia(aac)]);
      const judged = { wav: judgeMaster(wavM, target), aac: judgeMaster(aacM, target) };
      result = { seconds, files: { wav: `${tag}.wav`, aac: `${tag}.m4a` }, lengths: { wav: +wavP.seconds.toFixed(3), aac: +aacP.seconds.toFixed(3) }, conform,
        loudness: { wav: wavM, aac: aacM, method: m.method, limiter: m.limiter, secondPass: m.secondPass }, judged,
        ok: judged.wav.ok && judged.aac.ok && conform.ok && Math.abs(wavP.seconds - seconds) < 0.001 };
      if (result.ok || aacM.truePeak <= target.TP) break;
      ceiling -= aacM.truePeak - target.TP + 0.2;
    }
    return { ...result, grid: { bpm: grid.bpm, tempoFrom: grid.tempoFrom, beat: +grid.beat.toFixed(4), bar: +grid.bar.toFixed(4) },
      edit: { start: +plan.start.toFixed(4), firstDownbeatAt: cut.firstDownbeat, body: plan.body, tail: plan.tail, joins: cut.joins, strongestDb: plan.strongestDb, sectionBars: plan.sectionBars, songSeconds: +songSeconds.toFixed(3) },
      sfx: cut.sfx, problems: [...(result.judged.wav.problems || []).map(p => `WAV: ${p}`), ...(result.judged.aac.problems || []).map(p => `AAC: ${p}`), ...(result.conform.ok ? [] : [`length ${result.lengths.aac} s, not ${seconds}`])] };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/** The song decoded once: stereo interleaved and its mono mix, at 48 kHz. */
export async function decodeSong(input) {
  const stereo = await decode(input, RATE, 2), mono = new Float32Array(stereo.length / 2);
  for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * (stereo[2 * i] + stereo[2 * i + 1]);
  return { stereo, mono };
}

/** Both social cut-downs (15 s and 30 s) of one song. */
export async function makeCutdowns(input, outDir, { lengths = CUTDOWN_LENGTHS, ...opts } = {}) {
  const decoded = await decodeSong(input), cuts = [];
  for (const seconds of lengths) cuts.push(await makeCutdown(input, outDir, { ...opts, seconds, decoded }));
  return { ok: cuts.every(c => c.ok), cuts };
}
