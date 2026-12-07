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
