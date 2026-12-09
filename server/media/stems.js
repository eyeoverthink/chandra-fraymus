/**
 * Stems — a finished master split into vocals, drums, bass and other with Demucs (htdemucs, the package's default
 * model), on the CPU, in an isolated Python environment outside the repository. Every stem is a 32-bit float WAV at
 * the master's sample rate (float, so no stem clips even where it peaks above the mix), measured (integrated LUFS,
 * true peak), and the four are checked to sum back to the master: the null residual must be at most −30 dB.
 *
 * Why (R6 audit 2026-12-08, client 6 Vanta gap 1): a label release had no stems at all (deliverables.js said "stems are
 * not split"); a competitor (Suno "Get Stems") delivers them.
 *
 * How the null is kept: htdemucs's four outputs do not sum exactly to its input (about −28 dB of residual on a real
 * sung song). The 'other' stem is therefore made as the mix minus vocals, drums and bass (Demucs's own
 * `--other-method minus` idea), so the four sum back to the master to float precision; the separation's own residual
 * (what 'other' absorbed) is measured and reported as `separation.rawResidualDb`. The instrumental (everything but the
 * vocals) is written too: a commercial bed can sit under a voice without the 1–4 kHz cut a sung bed needs.
 *
 * Six stems (R9 audit 2026-12-08, Vanta gap 2: Suno Studio splits up to 12): `htdemucs_6s` adds guitar and piano to
 * vocals / drums / bass / other (STEMS_FOR). The same raw-residual gate applies to all six; when it is missed the 'other'
 * stem becomes the labelled fallback (mix − every other stem). Shifts ≥ 2 (DEMUCS_SHIFTS) average random time shifts.
 * Measured on the R9 single "Paper Satellites" (144.5 s, CPU, 24 threads): see the R9 fix notes in release.js.
 *
 * Safety: Python is run with execFile and an argument array (never a shell string), in isolated mode (-I), with a
 * minimal environment, the model cache pointed at the venv's own folder and Hugging Face offline unless a download is
 * allowed (CHANDRA_DEMUCS_DOWNLOAD=1). The input and every output must be inside the package folder.
 *
 * Config: CHANDRA_DEMUCS_PY — the venv's python (default D:/Models/fraymus/demucs-venv/Scripts/python.exe on Windows,
 * /opt/fraymus/demucs-venv/bin/python elsewhere); CHANDRA_DEMUCS_MODELS — the model cache (HF_HOME; default
 * `<venv>/models`); CHANDRA_DEMUCS_DEVICE — 'cpu' (the default). 'cuda' is refused with a problem: a GPU run must hold
 * the GPU lease, and this module does not take it yet.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, dirname, basename, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { measureFileLoudness } from './loudness.js';

export const STEM_NAMES = Object.freeze(['vocals', 'drums', 'bass', 'other']);
/** The stems each model writes (htdemucs_6s: six — guitar and piano split out of 'other'). */
export const STEMS_FOR = Object.freeze({ htdemucs: STEM_NAMES, htdemucs_ft: STEM_NAMES, htdemucs_6s: Object.freeze(['vocals', 'drums', 'bass', 'guitar', 'piano', 'other']) });
/** The stems a model writes. Pure. */
export const stemNamesFor = model => STEMS_FOR[model] || STEM_NAMES;
/** The models this module will name to Demucs (the author's own, on the Hugging Face hub under adefossez). */
export const DEMUCS_MODELS = Object.freeze(['htdemucs', 'htdemucs_ft', 'htdemucs_6s']);
// M5 measured on the real install (2026-12-08): htdemucs, 2 shifts -29.41 dB (best); htdemucs_ft -21.45; htdemucs_6s -22.63.
export const DEMUCS_MODEL = 'htdemucs';
/** A stem quieter than this (RMS dBFS) is not a real separation (R9 audit: guitar -46 and piano -60 dB on a song with neither). */
export const SILENT_STEM_DB = -35;
/** Random shifts averaged per run (Demucs --shifts) and the overlap between its segments (--overlap). */
export const DEMUCS_SHIFTS = 2, DEMUCS_OVERLAP = 0.25;
/** The most a stem sum may differ from the master (energy of the difference over the master's, dB). */
export const NULL_LIMIT_DB = -30;
/** The gate on Demucs's OWN four outputs summed against the master (R7: the constructed null proves only arithmetic). */
export const RAW_LIMIT_DB = -30;
const DEMUCS_RATE = 44100;

/** Demucs's Hugging Face repository name for a model (demucs/hf.py hf_repo_name). Pure. */
export const hfRepoName = m => (m === 'htdemucs' ? 'HTDemucs' : m.startsWith('htdemucs_') ? `HTDemucs-${m.slice(9)}` : `Demucs-${m}`);

/**
 * The venv's python, the model cache, the device, the model and its settings, from the environment. Pure.
 * CHANDRA_DEMUCS_MODEL (htdemucs | htdemucs_ft | htdemucs_6s), CHANDRA_DEMUCS_SHIFTS (0–8 random shifts averaged), CHANDRA_DEMUCS_OVERLAP (0–0.9).
 */
export function demucsConfig(env = process.env) {
  const python = env.CHANDRA_DEMUCS_PY || (process.platform === 'win32' ? 'D:/Models/fraymus/demucs-venv/Scripts/python.exe' : '/opt/fraymus/demucs-venv/bin/python');
  const venv = dirname(dirname(python));
  const num = v => (v == null || String(v).trim() === '' ? NaN : Number(v)), shifts = num(env.CHANDRA_DEMUCS_SHIFTS), overlap = num(env.CHANDRA_DEMUCS_OVERLAP);
  return { python, models: env.CHANDRA_DEMUCS_MODELS || join(venv, 'models'), device: env.CHANDRA_DEMUCS_DEVICE === 'cuda' ? 'cuda' : 'cpu', download: env.CHANDRA_DEMUCS_DOWNLOAD === '1',
    model: DEMUCS_MODELS.includes(env.CHANDRA_DEMUCS_MODEL) ? env.CHANDRA_DEMUCS_MODEL : DEMUCS_MODEL, modelIsDefault: !DEMUCS_MODELS.includes(env.CHANDRA_DEMUCS_MODEL),
    shifts: Number.isInteger(shifts) && shifts >= 0 && shifts <= 8 ? shifts : DEMUCS_SHIFTS,
    overlap: Number.isFinite(overlap) && overlap >= 0 && overlap <= 0.9 ? overlap : DEMUCS_OVERLAP };
}

/** Signal-to-distortion ratio of `est` against `ref` (energy of ref over energy of ref − est), dB. Pure. */
export function sdrDb(ref, est) {
  let e = 0, r = 0; const n = Math.min(ref.length, est.length);
  for (let i = 0; i < n; i++) { const d = ref[i] - est[i]; e += d * d; r += ref[i] * ref[i]; }
  return e > 0 ? 10 * Math.log10(r / e) : Infinity;
}

/** The environment Python runs in: only what it needs, the model cache pinned, offline unless a download is allowed. */
function pyEnv(cfg) {
  const keep = ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'];
  const env = {};
  for (const k of keep) if (process.env[k] != null) env[k] = process.env[k];
  return { ...env, HF_HOME: cfg.models, TORCH_HOME: join(cfg.models, 'torch'), HF_HUB_DISABLE_TELEMETRY: '1', HF_HUB_DISABLE_SYMLINKS_WARNING: '1', PYTHONIOENCODING: 'utf-8',
    ...(cfg.download ? {} : { HF_HUB_OFFLINE: '1' }), ...(cfg.device === 'cpu' ? { CUDA_VISIBLE_DEVICES: '' } : {}) };
}

const execFileP = (cmd, args, opts) => new Promise((res, rej) => {
  execFile(cmd, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => (err ? rej(Object.assign(err, { stderr: String(stderr || '') })) : res({ stdout: String(stdout), stderr: String(stderr) })));
});

let availability = null;
/**
 * Whether Demucs can run here: the python exists, `import demucs, torch` works and the model is in the cache
 * (or a download is allowed). { ok, reason, version }. Cached per python path, cache and model.
 */
export async function demucsAvailable(cfg = demucsConfig()) {
  const model = cfg.model || DEMUCS_MODEL;
  if (availability?.python === cfg.python && availability.models === cfg.models && availability.model === model) return availability.result;
  let result;
  if (!isAbsolute(cfg.python) || !existsSync(cfg.python)) result = { ok: false, reason: `Demucs is not installed: no python at ${cfg.python} (set CHANDRA_DEMUCS_PY)` };
  else {
    try {
      const { stdout } = await execFileP(cfg.python, ['-I', '-c', 'import demucs, torch; print(demucs.__version__, torch.__version__)'], { timeout: 120_000, env: pyEnv(cfg) });
      const cached = existsSync(join(cfg.models, 'hub', `models--adefossez--${hfRepoName(model)}`));
      result = cached || cfg.download ? { ok: true, version: stdout.trim(), model: cached ? 'cached' : 'will download' }
        : { ok: false, reason: `the ${model} model is not in ${cfg.models} (set CHANDRA_DEMUCS_MODELS, or CHANDRA_DEMUCS_DOWNLOAD=1 once)` };
    } catch (e) { result = { ok: false, reason: `Demucs does not import with ${cfg.python}: ${String(e.stderr || e.message).trim().split('\n').pop()}` }; }
  }
  availability = { python: cfg.python, models: cfg.models, model, result };
  return result;
}

/** Is `p` inside `dir` (resolved; `dir` itself does not count)? Pure. */
export function insideDir(p, dir) {
  const r = relative(resolve(dir), resolve(p));
  return !!r && !r.startsWith('..') && !isAbsolute(r) && !r.split(sep).includes('..');
}

/** Decode any audio file to interleaved stereo float32 at `rate` (ffmpeg). */
export function decodeStereo(file, rate) {
  return new Promise((res, rej) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-i', file, '-ac', '2', '-ar', String(rate), '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; let err = '';
    p.stdout.on('data', d => chunks.push(d)); p.stderr.on('data', d => { err = (err + d).slice(-1000); }); p.on('error', rej);
    p.on('close', c => { if (c !== 0) return rej(new Error(`ffmpeg could not decode ${basename(file)}: ${err.trim()}`)); const b = Buffer.concat(chunks); res(new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4))); });
  });
}

/** A 32-bit float WAV (format 3) from interleaved samples. Pure. */
export function floatWav(samples, rate, channels = 2) {
  const data = samples.length * 4, b = Buffer.alloc(44 + data);
  b.write('RIFF', 0); b.writeUInt32LE(36 + data, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(3, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * channels * 4, 28); b.writeUInt16LE(channels * 4, 32); b.writeUInt16LE(32, 34); b.write('data', 36); b.writeUInt32LE(data, 40);
  Buffer.from(samples.buffer, samples.byteOffset, data).copy(b, 44);
  return b;
}

/** Energy of (ref − Σ parts) over the energy of ref, in dB (−Infinity when exact). Pure. */
export function nullResidualDb(ref, parts) {
  let e = 0, r = 0;
  for (let i = 0; i < ref.length; i++) { let s = 0; for (const p of parts) s += i < p.length ? p[i] : 0; const d = ref[i] - s; e += d * d; r += ref[i] * ref[i]; }
  return r > 0 ? (e > 0 ? 10 * Math.log10(e / r) : -Infinity) : 0;
}

/** The sample rate of an audio file (ffprobe). */
async function rateOf(file) {
  const { stdout } = await execFileP('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate', '-of', 'csv=p=0', file], { timeout: 30_000 });
  return Number(stdout.trim()) || 48000;
}

/**
 * Split `input` (a master inside `packageDir`) into the model's stems (four, or six with htdemucs_6s) and the instrumental, written into `packageDir` as
 * `<base>-stem-<name>.wav` and `<base>-instrumental.wav`.
 * @returns {{ ok, problems, files: [{ name, stem, seconds, rate, measured }], null: { residualDb, limitDb, ok }, separation: { model, device, rawResidualDb, seconds }, instrumental }}
 */
export async function splitStems({ input, packageDir, base = 'release', cfg = demucsConfig(), timeoutMs = 30 * 60_000, onProgress = null }) {
  if (!packageDir || !existsSync(packageDir)) throw new Error('the package folder is not on disk');
  if (!input || !insideDir(input, packageDir) || !existsSync(input)) throw new Error('the stems input must be a file inside the package folder');
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(base)) throw new Error(`base "${String(base).slice(0, 40)}" is not a plain file stem`);
  // a GPU run must hold the shared card lease (gpu-lease.js, D:\Models\fraymus\gpu.lock); stems.js does not take it, so cuda is refused
  if (cfg.device !== 'cpu') throw new Error(`CHANDRA_DEMUCS_DEVICE=${cfg.device} is refused: a GPU split must hold the GPU lease, which stems.js does not take yet — unset it to split on the CPU`);
  // `cfg.run(args, { work })` replaces the Demucs process (tests only: a stub that writes the stems); it needs no install
  let avail = cfg.run ? { ok: true, version: 'stub' } : await demucsAvailable(cfg);
  // the default model is the one that passes the gate; when it is not in the cache the plain htdemucs is used rather than failing
  if (!avail.ok && cfg.modelIsDefault && cfg.model !== 'htdemucs') { cfg = { ...cfg, model: 'htdemucs' }; avail = await demucsAvailable(cfg); }
  if (!avail.ok) throw new Error(avail.reason);
  const work = join(packageDir, `.stems-${randomUUID().slice(0, 8)}`); mkdirSync(work, { recursive: true });
  const t0 = Date.now(), problems = [];
  try {
    // Demucs works at 44.1 kHz: it is given the master at that rate, as float (no requantising)
    const mix44 = join(work, 'mix.wav');
    await execFileP('ffmpeg', ['-v', 'error', '-y', '-i', input, '-ac', '2', '-ar', String(DEMUCS_RATE), '-c:a', 'pcm_f32le', mix44], { timeout: 300_000 });
    const model = DEMUCS_MODELS.includes(cfg.model) ? cfg.model : DEMUCS_MODEL;
    const shifts = Number.isInteger(cfg.shifts) ? cfg.shifts : DEMUCS_SHIFTS, overlap = Number.isFinite(cfg.overlap) ? cfg.overlap : DEMUCS_OVERLAP;
    onProgress?.(`separating stems (Demucs ${model}, ${shifts} shift${shifts === 1 ? '' : 's'}, CPU)`);
    const args = ['-I', '-m', 'demucs', '-n', model, '-d', cfg.device, '--shifts', String(shifts), '--overlap', String(overlap), '--float32', '--clip-mode', 'none', '-o', work, mix44];
    if (!insideDir(work, packageDir) || !insideDir(mix44, packageDir)) throw new Error('a Demucs path left the package folder');
    if (cfg.run) await cfg.run(args, { work, model }); else await execFileP(cfg.python, args, { timeout: timeoutMs, env: pyEnv(cfg), cwd: work });
    const outDir = join(work, model, 'mix'), NAMES = stemNamesFor(model);
    for (const n of NAMES) if (!existsSync(join(outDir, `${n}.wav`))) throw new Error(`Demucs wrote no ${n} stem`);
    const sepSeconds = +((Date.now() - t0) / 1000).toFixed(1);
    // back at the master's own rate; the gate is Demucs's OWN four outputs summed against the master (R7 audit,
    // Vanta gap 2: the constructed null was true by construction). When they pass (≤ RAW_LIMIT_DB) they are delivered
    // as Demucs made them; when they do not, 'other' is rebuilt as mix − vocals − drums − bass — a LABELLED fallback
    // (its role, the notes and the review screen say so and give the raw residual), never passed off as the separation
    const rate = await rateOf(input), master = await decodeStereo(input, rate);
    const raw = {};
    for (const n of NAMES) raw[n] = await decodeStereo(join(outDir, `${n}.wav`), rate);
    const rawResidualDb = nullResidualDb(master, NAMES.map(n => raw[n])), rawOk = rawResidualDb <= RAW_LIMIT_DB;
    // R10 audit (media): a failed raw gate is not a pass. The stems are kept, the release is marked needs_review and the
    // stems that fail are named: any stem too quiet to be a real separation (RMS under SILENT_STEM_DB) and the rebuilt 'other'
    const rms = x => { let e = 0; for (let i = 0; i < x.length; i++) e += x[i] * x[i]; return x.length ? 10 * Math.log10((e / x.length) || 1e-12) : -Infinity; };
    const levels = {}; for (const n of NAMES) levels[n] = +rms(raw[n]).toFixed(1);
    const failingStems = rawOk ? [] : [...new Set([...NAMES.filter(n => levels[n] < SILENT_STEM_DB), 'other'])];
    const others = NAMES.filter(n => n !== 'other');
    const len = master.length, other = new Float32Array(len), instrumental = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      let sum = 0; for (const n of others) sum += raw[n][i] || 0;
      other[i] = rawOk ? (raw.other[i] || 0) : master[i] - sum; instrumental[i] = master[i] - (raw.vocals[i] || 0);
    }
    const stems = { other }; for (const n of others) stems[n] = raw[n].subarray(0, len);
    const fallbackText = `mix − ${others.join(' − ')}`;
    const warnings = rawOk ? [] : [`stems: Demucs ${model}'s own ${NAMES.length} stems sum back to the master with ${rawResidualDb.toFixed(1)} dB of residual (gate ${RAW_LIMIT_DB} dB); the 'other' stem is the fallback ${fallbackText}, so it also carries what the separation missed`];
    if (!rawOk) problems.push(`stems: needs review — the raw sum misses the master by ${rawResidualDb.toFixed(1)} dB (gate ${RAW_LIMIT_DB} dB); failing stems: ${failingStems.join(', ')}`);
    const files = [];
    for (const n of NAMES) {
      const name = `${base}-stem-${n}.wav`, p = join(packageDir, name);
      writeFileSync(p, floatWav(stems[n], rate));
      files.push({ name, stem: n, rate, ...(n === 'other' && !rawOk ? { fallback: fallbackText } : {}) });
    }
    const instName = `${base}-instrumental.wav`; writeFileSync(join(packageDir, instName), floatWav(instrumental, rate));
    files.push({ name: instName, stem: 'instrumental', rate });
    // the null test from the files as written (decoded again), and every file measured
    const back = []; for (const n of NAMES) back.push(await decodeStereo(join(packageDir, `${base}-stem-${n}.wav`), rate));
    const residualDb = nullResidualDb(master, back), nullOk = residualDb <= NULL_LIMIT_DB;
    if (!nullOk) problems.push(`stems: the ${NAMES.length} stems sum back to the master with ${residualDb.toFixed(1)} dB of residual (limit ${NULL_LIMIT_DB} dB)`);
    for (const f of files) {
      const p = join(packageDir, f.name), m = await measureFileLoudness(p);
      f.seconds = +(len / 2 / rate).toFixed(3); f.bytes = statSync(p).size;
      f.measured = { integrated: m?.integrated ?? null, truePeak: m?.truePeak ?? null, lra: m?.lra ?? null };
      // a float stem never clips, but one over 0 dBTP clips when a DAW imports it as fixed point: say so
      f.truePeakOk = !(Number(m?.truePeak) > 0);
      if (!f.truePeakOk) problems.push(`stems: ${f.name} peaks at ${m.truePeak} dBTP, over 0 (clips if imported as fixed point)`);
    }
    return { ok: problems.length === 0, status: problems.length === 0 ? 'ok' : rawOk ? 'failed' : 'needs_review', needsReview: !rawOk, failingStems, levels, problems, warnings, files, null: { residualDb: Number.isFinite(residualDb) ? +residualDb.toFixed(2) : -Infinity, limitDb: NULL_LIMIT_DB, ok: nullOk },
      separation: { model, stems: NAMES.slice(), shifts, overlap, device: cfg.device, version: avail.version || null, rawResidualDb: Number.isFinite(rawResidualDb) ? +rawResidualDb.toFixed(2) : -Infinity, rawLimitDb: RAW_LIMIT_DB, rawOk, seconds: sepSeconds,
        otherMethod: rawOk ? "Demucs's own" : `fallback: minus (other = ${fallbackText})` },
      instrumental: instName, seconds: +((Date.now() - t0) / 1000).toFixed(1) };
  } finally { rmSync(work, { recursive: true, force: true }); }
}
