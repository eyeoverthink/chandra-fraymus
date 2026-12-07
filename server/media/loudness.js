/**
 * Loudness — two-pass EBU R128 normalisation and a measurement to check it by.
 *
 * Single-pass `loudnorm` runs in its dynamic mode and, on short material, undershoots: the Lumo commercial was
 * rendered "at −14 LUFS" and measured −17.2 (audit 2026-12-07). The two-pass form measures the whole programme
 * first (print_format=json) and then applies one linear gain with the measured values, which lands within a few
 * tenths of the target whenever the true-peak ceiling allows it.
 *
 * Targets: `web` (−14 LUFS, −1 dBTP — what short-video platforms normalise to) is the default; `broadcast`
 * (−24 LKFS, −2 dBTP, ATSC A/85) is the option for TV delivery; `ambience` (−23, −2) is a bed under nothing.
 */
import { spawn } from 'node:child_process';

export const LOUDNESS_TARGETS = Object.freeze({
  web: Object.freeze({ name: 'web', I: -14, TP: -1, LRA: 11 }),
  broadcast: Object.freeze({ name: 'broadcast', I: -24, TP: -2, LRA: 7 }),
  ambience: Object.freeze({ name: 'ambience', I: -23, TP: -2, LRA: 11 }),
});
/** How far the measured loudness may sit from the target and still pass. */
export const LOUDNESS_TOLERANCE_LU = 1;

/** 'web' | 'broadcast' | 'ambience' | { I, TP, LRA } | null (CHANDRA_LOUDNESS, else web) → a target. */
export function loudnessTarget(t = null) {
  if (t && typeof t === 'object' && Number.isFinite(t.I)) return { name: t.name || 'custom', I: t.I, TP: Number.isFinite(t.TP) ? t.TP : -1, LRA: Number.isFinite(t.LRA) ? t.LRA : 11 };
  const key = String(t || process.env.CHANDRA_LOUDNESS || 'web').toLowerCase();
  return { ...(LOUDNESS_TARGETS[key] || LOUDNESS_TARGETS.web) };
}

const runFfmpeg = args => new Promise((res, rej) => {
  const p = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; p.stderr.on('data', d => { err += d; if (err.length > 200_000) err = err.slice(-100_000); });
  p.on('error', rej);
  p.on('close', c => (c === 0 ? res(err) : rej(new Error(`ffmpeg exited ${c}: ${err.trim().slice(-300)}`))));
});

/** The last JSON block loudnorm prints (pass 1, or print_format=json on pass 2). */
export function parseLoudnormJson(stderr) {
  const s = String(stderr || ''), z = s.lastIndexOf('}'), a = s.lastIndexOf('{', z);
  if (a < 0 || z < a) throw new Error('loudnorm printed no measurement');
  const j = JSON.parse(s.slice(a, z + 1)), num = k => (j[k] == null ? null : Number(j[k]));
  return { input_i: num('input_i'), input_tp: num('input_tp'), input_lra: num('input_lra'), input_thresh: num('input_thresh'), target_offset: num('target_offset'),
    output_i: num('output_i'), output_tp: num('output_tp'), normalization_type: j.normalization_type || null };
}

const fmt = n => (Number.isFinite(n) ? n.toFixed(2) : '0');
const firstPass = t => `loudnorm=I=${t.I}:TP=${t.TP}:LRA=${t.LRA}:print_format=json`;
/** The second-pass filter: the measured values in, one linear gain out (ffmpeg falls back to dynamic only when the peak forbids it). */
export function loudnormSecondPass(target, m) {
  const t = loudnessTarget(target);
  // a silent programme measures −inf: nothing to bring up, so the gain is left alone
  if (!Number.isFinite(m?.input_i) || m.input_i < -69) return 'anull';
  return `loudnorm=I=${t.I}:TP=${t.TP}:LRA=${t.LRA}:measured_I=${fmt(m.input_i)}:measured_TP=${fmt(m.input_tp)}:measured_LRA=${fmt(m.input_lra)}:measured_thresh=${fmt(m.input_thresh)}:offset=${fmt(m.target_offset)}:linear=true:print_format=json`;
}

/**
 * Pass 1. `inputs` are ffmpeg input args (['-i', a, …]). With `graph` (a filter_complex chain with no output label,
 * e.g. '[0:a][1:a]amix=inputs=2') loudnorm reads its output; without, it reads the first input's audio.
 */
export async function measureLoudnorm({ inputs, graph = null, target = null }) {
  const t = loudnessTarget(target);
  const args = ['-hide_banner', '-nostats', ...inputs, ...(graph ? ['-filter_complex', `${graph},${firstPass(t)}[m]`, '-map', '[m]'] : ['-map', '0:a:0', '-af', firstPass(t)]), '-vn', '-f', 'null', '-'];
  return parseLoudnormJson(await runFfmpeg(args));
}

/** The integrated loudness (LUFS), true peak (dBTP) and range (LU) of a file's first audio stream, as delivered. */
export async function measureFileLoudness(path) {
  const m = await measureLoudnorm({ inputs: ['-i', path] });
  return { integrated: m.input_i, truePeak: m.input_tp, lra: m.input_lra };
}

/** Measured loudness against a target: { ok, detail, measured, target }. */
export function judgeLoudness(measured, target = null, tol = LOUDNESS_TOLERANCE_LU) {
  const t = loudnessTarget(target), I = measured?.integrated;
  const ok = Number.isFinite(I) && Math.abs(I - t.I) <= tol;
  return { ok, target: t, measured, detail: Number.isFinite(I) ? `${I.toFixed(1)} LUFS measured, ${t.I} asked (±${tol} LU), true peak ${Number.isFinite(measured.truePeak) ? measured.truePeak.toFixed(1) : '?'} dBTP` : 'no loudness could be measured' };
}

// ── mastering: two-pass, linear, under a true-peak ceiling ────────────────────────────────────────────────────────
//
// The music master was single-pass loudnorm (dynamic mode, a slow AGC): shelf files measured −13.0 to −16.0 LUFS and
// −1.0 to −1.4 dBTP against −14 / −1.5, and a dynamic instrumental went from LRA 11.4 to 4.6 (audit 2026-12-07).
// loudnorm keeps to linear mode only when the gain it needs fits under the TP ceiling AND the measured LRA is within
// its LRA target; otherwise it silently falls back to dynamic. So: the LRA target is set above the programme's own
// range (nothing to compress), and when the gain would push the peaks over the ceiling a lookahead limiter (run at
// 4× the rate, so it sees inter-sample peaks) takes the peaks off first. The second pass is then a near-unity linear
// gain, and the file written is measured again and judged.

/** The music delivery target: −14 LUFS integrated, −1.5 dBTP ceiling (streaming). */
export const MUSIC_MASTER = Object.freeze({ name: 'music', I: -14, TP: -1.5, LRA: 11 });

const dbToLin = d => 10 ** (d / 20);

/** A master is on target: integrated within ±tol LU and true peak at or under the ceiling. */
export function judgeMaster(measured, target = MUSIC_MASTER, tol = LOUDNESS_TOLERANCE_LU) {
  const t = loudnessTarget(target), I = measured?.integrated, TP = measured?.truePeak;
  const problems = [];
  if (!Number.isFinite(I)) problems.push('no loudness could be measured');
  else if (Math.abs(I - t.I) > tol) problems.push(`${I.toFixed(1)} LUFS is outside ${t.I} ±${tol} LU`);
  if (Number.isFinite(TP) && TP > t.TP + 0.005) problems.push(`true peak ${TP.toFixed(2)} dBTP is over the ${t.TP} dBTP ceiling`);
  return { ok: problems.length === 0, problems, target: t, measured,
    detail: Number.isFinite(I) ? `${I.toFixed(1)} LUFS (target ${t.I} ±${tol}), true peak ${Number.isFinite(TP) ? TP.toFixed(2) : '?'} dBTP (ceiling ${t.TP}), LRA ${Number.isFinite(measured.lra) ? measured.lra.toFixed(1) : '?'} LU` : 'no loudness could be measured' };
}

/**
 * Master `input` to `output` (a 24-bit 48 kHz WAV) at `target`, keeping its dynamics.
 * `preFilter`: an audio filter chain applied first (trim, fade), or null. `scratch`: a path for the limited
 * intermediate (the caller removes it with its folder).
 * @returns {{ file, firstPass, limiter, secondPass, measured, judged, method }}
 */
export async function masterAudio({ input, output, scratch, preFilter = null, target = MUSIC_MASTER }) {
  const base = loudnessTarget(target);
  const src = preFilter ? { inputs: ['-i', input], graph: `[0:a]${preFilter}` } : { inputs: ['-i', input] };
  const m1 = await measureLoudnorm({ ...src, target: base });
  if (!Number.isFinite(m1.input_i) || m1.input_i < -69) throw new Error('the audio is silent: nothing to master');
  // the LRA target sits above the programme's own range, so loudnorm never needs to compress it (linear mode)
  const lraFor = m => Math.min(50, Math.max(base.LRA, Math.ceil((m.input_lra || 0) + 1)));
  let t = { ...base, LRA: lraFor(m1) }, measuredIn = m1, from = input, fromFilter = preFilter, limiter = null;
  if (m1.input_tp + (t.I - m1.input_i) > t.TP - 0.1) {
    if (!scratch) throw new Error('masterAudio needs a scratch path for the limiter stage');
    let gain = t.I - m1.input_i, margin = 0.35, m = null, n = 0;
    for (n = 1; n <= 5; n++) {
      const chain = [preFilter, `volume=${gain.toFixed(2)}dB`, 'aresample=192000', `alimiter=limit=${dbToLin(t.TP - margin).toFixed(5)}:level=0:attack=5:release=60:asc=1`, 'aresample=48000'].filter(Boolean).join(',');
      await runFfmpeg(['-hide_banner', '-nostats', '-y', '-i', input, '-af', chain, '-c:a', 'pcm_f32le', scratch]);
      m = await measureLoudnorm({ inputs: ['-i', scratch], target: base });
      const offI = t.I - m.input_i, overTp = m.input_tp + offI - (t.TP - 0.1);
      if (Math.abs(offI) <= 0.2 && overTp <= 0) break;
      gain += offI;
      if (overTp > 0) margin += overTp + 0.05;
    }
    limiter = { gainDb: +gain.toFixed(2), ceilingDb: +(t.TP - margin).toFixed(2), passes: Math.min(n, 5), after: { integrated: m.input_i, truePeak: m.input_tp, lra: m.input_lra } };
    measuredIn = m; from = scratch; fromFilter = null;
    t = { ...t, LRA: lraFor(m) };
  }
  const chain = [fromFilter, loudnormSecondPass(t, measuredIn), 'aresample=48000'].filter(Boolean).join(',');
  const err = await runFfmpeg(['-hide_banner', '-nostats', '-y', '-i', from, '-af', chain, '-c:a', 'pcm_s24le', '-ar', '48000', output]);
  let secondPass = null; try { secondPass = parseLoudnormJson(err); } catch (_) { /* anull prints nothing */ }
  const measured = await measureFileLoudness(output);
  return { file: output, firstPass: { integrated: m1.input_i, truePeak: m1.input_tp, lra: m1.input_lra }, limiter,
    secondPass: secondPass && { mode: secondPass.normalization_type, outputI: secondPass.output_i, outputTp: secondPass.output_tp },
    measured, judged: judgeMaster(measured, base), method: `two-pass loudnorm, linear${limiter ? ', after a 4x oversampled lookahead limiter' : ''}` };
}

/**
 * Encode a master to a lossy delivery file (`codec` = ffmpeg output args) and hold the ceiling: a lossy encoder
 * overshoots the true peak (the MP3 shelf files did, by up to 0.5 dB; ffmpeg's AAC once put a 0 dBTP spike into a
 * −2.2 dBTP master, and 0.5 dB less gain removed it entirely); when it does, the encode is redone a little quieter
 * in steps of at most 0.5 dB (the overshoot is not linear in the gain), up to four encodes. Returns the file as measured.
 */
export async function encodeUnderCeiling(master, output, codec, target = MUSIC_MASTER) {
  const t = loudnessTarget(target);
  let trim = 0, measured = null, n = 0;
  for (n = 1; n <= 4; n++) {
    await runFfmpeg(['-hide_banner', '-nostats', '-y', '-i', master, ...(trim < 0 ? ['-af', `volume=${trim.toFixed(2)}dB`] : []), ...codec, output]);
    measured = await measureFileLoudness(output);
    const over = measured.truePeak - t.TP;
    if (!(over > 0) || n === 4) break;
    trim -= Math.min(0.5, over + 0.1);
  }
  return { file: output, trimDb: +trim.toFixed(2), encodes: n, measured, judged: judgeMaster(measured, t) };
}
