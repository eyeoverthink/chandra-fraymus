/**
 * Creation — type what you want, get it on the shelf.
 *
 *   "a 40 second 8-bit short about a robot who finds a lighthouse"   → a finished 1080p video
 *   "a 2-bit still of a lighthouse in a storm"                        → a pixel-art PNG
 *
 * No category is chosen by the user. make-plan.js reads the sentence into a plan and records why
 * each choice was made; this module carries the plan out, one job at a time:
 *
 *   video  → a local model writes a two-character script (checked, retried with the reason, never
 *            invented by this code) → the script is rendered by fraymus-video-studio, run as a child
 *            process from its own checkout (VIDEO_STUDIO_DIR) → the master is copied to data/video with
 *            its provenance. The studio is used, not absorbed: nothing of it is copied into this repo.
 *   still  → a source picture (one already on the shelf, or one rendered by the local SDXL engine under
 *            the GPU lease) → pixel-art.js → data/media with its provenance.
 *
 * Voice: the studio's `http` voice backend is pointed at POST /api/studio/create/voice/<job>, which
 * speaks through Chandra's own TTS cascade and — because Chandra wrote the script and knows who says
 * each line — gives the two characters different voices.
 *
 * Every job is a row in creation_jobs; rows a dead process left open are closed at load and by the
 * transient sweeper. Agent-started jobs are deduplicated for 24 h and capped per day.
 */
import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname, basename, delimiter, extname } from 'node:path';
import sharp from 'sharp';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { db } from '../db.js';
import { DATA_DIR, PORT, mayRecoverAtBoot } from '../config.js';
import { mintPathKey } from '../local-operator.js';
import { publish } from '../fleet/bus.js';
import { chatOllama } from '../commerce/shared.js';
import { noteMedia } from './media-meta.js';
import { MEDIA_DIR } from './image-engine.js';
import { VIDEO_DIR } from './video-engine.js';
import { ttsSpeak } from './tts-engine.js';
import { renderStill, renderStillBatch } from './studio.js';
import { classifyUrl } from '../fraymus-os/registry.js';
import { filmVoiceFor } from './voices.js';
import { buildPage } from './page-builder.js';
import { pickWorker, runOnWorker, workersStatus, workersConfigured, installWorkerRoutes } from './workers.js';
import { installVideoStudioRoutes } from './video-studio-bridge.js';
import { installLooksRoutes } from './looks/index.js';
import { installCartoonRoutes } from './cartoon/index.js';
import { installSeriesRoutes, requireSeries, getSeries, withSeries, gradeToSeries } from './series.js';
import { pixelateBuffer, STYLES } from './pixel-art.js';
import { renderFlatFilm, checkFilm } from './flat/render.js';
import { checkLines, sourcesReel, relevantPassages } from './fact-check.js';
import { RULES as FLAT_RULES, titleFitsSubject, askedSeconds } from './flat/plan.js';
import { voiceBreaker, withVoiceRetry } from './voice-breaker.js';
import { getSong, MUSIC_DIR, wantsSingle } from './music.js';
import { renderLyricVideo, lyricSections } from './lyric-video.js';
import { commercialPlan, commercialScript, finishCommercial, makeCommercial, SHAPES, knownTempo } from './commercial.js';
import { fitVoicedLines, lineReview } from './commercial-fit.js';
import { writePackageManifest, commercialManifest, installPackageRoutes } from './creation-package.js';
import { jobsListLimit } from './jobs-limit.js';
export { jobsListLimit };
import { makeSongRelease, releaseManifest } from './release.js';
/** "a 30 second commercial" → 30; null when the sentence names no length. */
const askedFromText = text => { const m = /\b(\d{1,3})\s*(?:-|\s)?(?:s|sec|secs|second|seconds)\b/i.exec(String(text || '')); return m ? Number(m[1]) : null; };
import { offlineWikiSource, offlineWikiConfig } from './offline-wiki.js';
import { kiwixHttpSource, kiwixHttpConfig } from './kiwix-http.js';
import { CAST as FLAT_CAST } from './flat/kit.js';
import { forgeCast, spritePixels } from './sprite-forge.js';
import { timedCard, withOrigin, assertCardBudget, requesterOf } from '../intelligence/card-ledger.js';
import { planCreation, settleKind, describePlan, scriptMessages, normalizeScript, buildStudioMarkdown, speakerLines, normalizeLine, stillPrompt, backdropPrompt, backdropNegative, conditionsOf, subjectOf, PACES, bestDraft, extractJson, WIRED_STYLES, PIXEL_STYLES, RECIPES, isVector } from './make-plan.js';
import { scriptMessagesFor, normalizeFor, buildMarkdownFor, paintsBackdrops, forgePeople } from './make-looks.js';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const SHIM_DIR = join(HERE, 'pyshim');
const LAUNCHER = join(HERE, 'pystudio', 'chandra_studio.py');   // runs the studio with this film's forged cast
const STUDIO_REPO = resolve(process.env.VIDEO_STUDIO_DIR || 'F:/Claude-Work/vaughn-systems/fraymus-video-studio');
const ENGINE_DIR = resolve(process.env.CHANDRA_STUDIO_DIR || 'F:/Chandra-Studio');
const CREATIONS_DIR = join(DATA_DIR, 'creations');
const RENDER_TIMEOUT_MS = Math.max(120_000, parseInt(process.env.CREATION_RENDER_TIMEOUT_MS, 10) || 2_400_000);
const MAX_QUEUED = 6;
// No daily cap on agents' own films by default (Vaughn, 2026-12-04: the tools are free). Set
// CREATION_MAX_AGENT_JOBS_PER_DAY to a positive number to bring one back. The same-request dedup and the queue limit stay.
const MAX_AGENT_JOBS_PER_DAY = Math.max(0, parseInt(process.env.CREATION_MAX_AGENT_JOBS_PER_DAY, 10) || 0);
const SCRIPT_ATTEMPTS = 3;
const VOICES = {
  hero: { voice: process.env.CREATION_VOICE_HERO || 'en-US-GuyNeural' },
  robot: { voice: process.env.CREATION_VOICE_ROBOT || 'en-GB-RyanNeural', pitch: process.env.CREATION_VOICE_ROBOT_PITCH || '-12Hz', rate: '-4%' },
};
// CREATION_TTS_ENGINE=sapi keeps the voice fully offline (Windows built-in); unset, the TTS cascade picks (edge-tts is an online Microsoft service)
const TTS_ENGINE = process.env.CREATION_TTS_ENGINE || null;
// VoiceStudio (OpenAI-style /v1/audio/speech) holds Vaughn's cloned voices. Used for film lines when it is configured, not on a public host and answering.
// CREATION_VOICE_ENGINE=cascade opts out. Only the voices the home screen allows are used; nothing else is ever labelled as his voice.
const VOICESTUDIO = classifyUrl(process.env.FRAYMUS_VOICESTUDIO_URL || '');
// Voices are chosen per line (filmVoiceFor): a Cast person in the film speaks in their own voice; the hero/robot slot
// settings are read when the line is spoken, so a changed setting or a newly chosen voice needs no restart.
const slotVoices = () => ({ hero: filmVoiceFor(null, 'hero'), robot: filmVoiceFor(null, 'robot') });
const VS_LINE_TIMEOUT_MS = 240_000;
const now = () => Date.now();
const clip = (s, n) => String(s ?? '').slice(0, n);
const mediaName = ext => `${now()}-${randomBytes(4).toString('hex')}.${ext}`;

mkdirSync(CREATIONS_DIR, { recursive: true });

try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS creation_jobs (
      id TEXT PRIMARY KEY, request TEXT NOT NULL, kind TEXT, style TEXT, status TEXT NOT NULL, stage TEXT, progress REAL DEFAULT 0,
      plan TEXT, script TEXT, title TEXT, output TEXT, error TEXT, source TEXT, agent_id TEXT,
      seconds REAL, created_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_creation_jobs_created ON creation_jobs(created_at);
  `);
  const closed = !mayRecoverAtBoot() ? 0 : db.prepare(`UPDATE creation_jobs SET status = 'error', error = 'interrupted by restart', completed_at = ? WHERE status IN ('queued', 'running')`).run(now()).changes;
  if (closed) console.log(`[creation] closed ${closed} job(s) left open by a previous process`);
} catch (e) { console.error('[creation] table setup failed:', e.message); }

const emit = payload => { try { publish('studio', 'system.studio', JSON.stringify(payload)); } catch (e) { console.error('[creation] publish:', e.message); } };
const setJob = (id, fields) => {
  const keys = Object.keys(fields);
  try { db.prepare(`UPDATE creation_jobs SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map(k => fields[k]), id); }
  catch (e) { console.error('[creation] update:', e.message); }
};
const parse = (s, d = null) => { try { return s ? JSON.parse(s) : d; } catch (_) { return d; } };
const rowOut = r => r && ({ id: r.id, request: r.request, kind: r.kind, style: r.style, status: r.status, stage: r.stage, progress: r.progress, title: r.title,
  plan: parse(r.plan), script: r.script, output: parse(r.output), error: r.error, source: r.source, seconds: r.seconds, createdAt: r.created_at, startedAt: r.started_at, completedAt: r.completed_at });

// ── the video studio: where it is and whether it can run here ────────────────────────────────────────

const PROBE = 'import importlib.util as u, json, sys; print(json.dumps(dict(v=sys.version.split()[0], **{m: u.find_spec(m) is not None for m in ["numpy","PIL","scipy","soundfile","piper","faster_whisper"]})))';
let readiness = null, readinessAt = 0;

async function probePython(py) {
  try {
    const { stdout } = await execFileAsync(py, ['-I', '-c', PROBE], { timeout: 30_000, windowsHide: true });
    return parse(stdout.trim().split('\n').pop());
  } catch (_) { return null; }
}

/** Find an interpreter that can run the studio's pixel recipes. Cached for five minutes. */
export async function studioReadiness({ force = false } = {}) {
  if (readiness && !force && now() - readinessAt < 300_000) return readiness;
  const problems = [];
  const present = existsSync(join(STUDIO_REPO, 'studio', '__main__.py'));
  if (!present) problems.push(`fraymus-video-studio not found at ${STUDIO_REPO} (set VIDEO_STUDIO_DIR)`);
  const candidates = [process.env.VIDEO_STUDIO_PYTHON, join(ENGINE_DIR, 'video-env', 'Scripts', 'python.exe'), join(ENGINE_DIR, 'comfyui-env', 'Scripts', 'python.exe'), 'python']
    .filter((p, i, a) => p && a.indexOf(p) === i && (p === 'python' || existsSync(p)));
  let python = null, modules = null;
  for (const c of candidates) {
    const m = await probePython(c);
    if (m && m.numpy && m.PIL && m.scipy) { python = c; modules = m; break; }
  }
  if (!python) problems.push('no Python with numpy, pillow and scipy was found (set VIDEO_STUDIO_PYTHON)');
  let ffmpeg = false;
  try { await execFileAsync('ffmpeg', ['-version'], { timeout: 15_000, windowsHide: true }); ffmpeg = true; } catch (_) { problems.push('ffmpeg is not on PATH'); }
  readiness = {
    ready: present && !!python && ffmpeg, problems, repo: STUDIO_REPO, python, pythonVersion: modules?.v || null, ffmpeg,
    soundfile: modules ? (modules.soundfile ? 'installed' : 'built-in WAV stand-in') : null,
    wordTiming: modules?.faster_whisper ? 'faster-whisper' : 'estimated from text length',
    workers: 1, // the studio's parallel renderer uses fork, which Windows does not have
  };
  readinessAt = now();
  return readiness;
}

// ── the model's two jobs ─────────────────────────────────────────────────────────────────────────────

async function decideKind(request) {
  try {
    const raw = await chatOllama([
      { role: 'system', content: 'Reply with JSON only: {"kind":"still"} or {"kind":"video"}. "still" means one picture. "video" means an animation or short film in which characters talk or something happens over time.' },
      { role: 'user', content: request },
    ], { format: 'json', priority: 'agent_run', temperature: 0, maxTokens: 30, timeoutMs: 90_000, label: 'creation:kind' });
    const k = extractJson(raw)?.kind;
    if (k === 'still' || k === 'video') return { kind: k, why: 'the model read the request that way' };
  } catch (e) { console.error('[creation] kind:', e.message); }
  return { kind: 'video', why: 'not stated and the model gave no answer — defaulted to video' };
}

/**
 * Who writes the script. CREATION_WRITERS="model@http://host:11434,…" lists Ollama servers on the private
 * network, best first (measured 2026-11-10: qwen3:14b on the RTX 5070 wrote a usable script first time in
 * 4–14 s; the local 8B model took 16–126 s and half the length). The local model is always the last resort.
 * A writer whose call fails is skipped for this film; a writer that answers gets all three attempts.
 */
const WRITERS = (process.env.CREATION_WRITERS || '').split(',').map(x => x.trim()).filter(Boolean).map(x => {
  const i = x.lastIndexOf('@'); const c = classifyUrl(i > 0 ? x.slice(i + 1) : '');
  return i > 0 && c.url && c.routeClass !== 'public' ? { model: x.slice(0, i), url: c.url, label: `${x.slice(0, i)} on ${c.host}` } : null;
}).filter(Boolean);
const LOCAL_WRITER = { model: null, url: null, label: `${process.env.FRAYMUS_DEFAULT_MODEL || 'the local model'} on this PC` };
const WRITER_TIMEOUT_MS = 180_000;

async function askWriter(w, messages, maxTokens = 1500) {
  if (!w.url) return chatOllama(messages, { format: 'json', priority: 'agent_run', temperature: 0.8, maxTokens, timeoutMs: 240_000, label: 'creation:script' });
  const send = think => fetch(`${w.url}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(WRITER_TIMEOUT_MS),
    body: JSON.stringify({ model: w.model, messages, stream: false, format: 'json', ...(think ? {} : { think: false }), options: { temperature: 0.8, num_predict: maxTokens } }) });
  let r = await send(false);
  if (r.status === 400) r = await send(true);               // a model without a thinking switch refuses the flag
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j.message?.content || '';
}

async function writeScript(plan, onAttempt) {
  const refusals = [];
  let lastError = null;
  for (const w of [...WRITERS, LOCAL_WRITER]) {
    let feedback = null;
    const drafts = [];      // earlier replies refused only for their length: one of them may beat the last attempt
    for (let attempt = 1; attempt <= SCRIPT_ATTEMPTS; attempt++) {
      onAttempt?.(attempt, w.label);
      let raw;
      try { raw = await askWriter(w, scriptMessagesFor(plan, feedback), isVector(plan.style) ? 3600 : 1500); }
      catch (e) { lastError = e.message; refusals.push(`${w.label}: call failed: ${clip(e.message, 120)}`); if (w.url || attempt >= 2) break; continue; }
      const s = normalizeFor(raw, plan, { final: attempt === SCRIPT_ATTEMPTS });
      if (s.ok) {
        const offLength = (s.fixes || []).some(f => /shorter than asked|cut lines|rule 12 not met/.test(f));
        const best = offLength && plan.seconds ? bestDraft([...drafts, { script: s, reason: null, attempt }], plan.seconds) : null;
        if (best && best.script !== s) return { ...best.script, fixes: [...(best.script.fixes || []), `attempt ${best.attempt} of ${attempt} kept: it was the closest to the asked length`], attempts: refusals.length + 1, refusals, writtenBy: w.label };
        return { ...s, attempts: refusals.length + 1, refusals, writtenBy: w.label };
      }
      if (/too short|too long|would run about/.test(s.reason || '')) { const kept = normalizeFor(raw, plan, { final: true }); if (kept.ok) drafts.push({ script: kept, reason: s.reason, attempt }); }
      feedback = s.reason; lastError = s.reason; refusals.push(`${w.label}, attempt ${attempt}: ${s.reason}`);
    }
  }
  throw new Error(`no usable script after ${refusals.length} attempts: ${clip(lastError, 200)}`);
}

// ── voice bridge ─────────────────────────────────────────────────────────────────────────────────────

const voiceJobs = new Map(); // job id → { lines: Map<text, speaker>, dir, n, engines:Set, voices:Set }

/** Decide once per film which engine speaks, so a film never changes voice half way through. */
// VoiceStudio can answer /health while every speech request fails (2026-12-04: a display-driver reset left its CUDA
// context broken; 8 films and dream reels in 2 h failed at their first line). A speech failure is remembered for
// VS_COOLDOWN_MS and films chosen meanwhile use the backup voice, saying why; the first success clears it.
const VS_COOLDOWN_MS = Math.max(60_000, Number(process.env.CREATION_VS_COOLDOWN_MS) || 20 * 60_000);
let vsFailure = null;
export const voiceStudioFailure = () => vsFailure;
async function pickVoiceEngine() {
  if (TTS_ENGINE || process.env.CREATION_VOICE_ENGINE === 'cascade') return { engine: 'cascade', why: 'set by configuration' };
  if (!VOICESTUDIO.url) return { engine: 'cascade', why: 'VoiceStudio is not configured' };
  if (VOICESTUDIO.routeClass === 'public') return { engine: 'cascade', why: 'VoiceStudio is on a public host; not used' };
  try {
    const r = await fetch(`${VOICESTUDIO.url}/health`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return { engine: 'cascade', why: `VoiceStudio answered HTTP ${r.status}` };
    if (voiceBreaker.isOpen()) { const b = voiceBreaker.status(); return { engine: 'cascade', why: `VoiceStudio answers its health check, but its last line failed (${b.reason}) after ${b.failures || b.threshold} failures in a row; it is marked down until ${new Date(b.until).toISOString().slice(11, 16)} UTC and the backup voice is used until then`, breaker: b }; }
    if (vsFailure && Date.now() - vsFailure.at < VS_COOLDOWN_MS) return { engine: 'cascade', why: `VoiceStudio answers its health check, but its last line failed ${Math.round((Date.now() - vsFailure.at) / 60000)} min ago (${vsFailure.reason}); the backup voice is used until it works again` };
    const h = await r.json().catch(() => ({}));
    return { engine: 'voicestudio', why: 'VoiceStudio is running', device: h.device || null, version: h.version || null };
  } catch (e) { return { engine: 'cascade', why: `VoiceStudio is not answering (${clip(e.message, 60)})` }; }
}

// VoiceStudio runs on this PC's card: each line is charged to the card ledger (kind voice)
async function speakWithVoiceStudio(text, voice) {
  return timedCard({ machine: 'this PC', card: 'gpu', kind: 'voice', label: `voice: ${voice}` }, () => speakVS(text, voice));
}
async function speakVS(text, voice) {
  // Each line: one try and up to three more after 2, 6 and 18 s. Every failure is reported to the shared breaker
  // (voice-breaker.js); once it opens, no more tries are made and the dream reel stops starting films into the voice.
  try {
    const out = await withVoiceRetry(async () => {
      const r = await fetch(`${VOICESTUDIO.url}/v1/audio/speech`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'tts-1', input: text, voice, response_format: 'wav' }), signal: AbortSignal.timeout(VS_LINE_TIMEOUT_MS) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 2000) throw new Error(`only ${buf.length} bytes of audio`);
      return { buf, ext: (r.headers.get('content-type') || '').includes('mpeg') ? 'mp3' : 'wav' };
    }, { probeWhenOpen: true });   // a film already in this voice gets one try (no retries) while the breaker is open
    vsFailure = null;
    return out;
  } catch (lastError) {
    // No substitute voice: a film that started in the owner's voice does not finish in another one.
    vsFailure = { at: Date.now(), reason: clip(lastError?.message, 80) };
    throw Object.assign(new Error(`VoiceStudio could not speak a line as ${voice}: ${clip(lastError?.message, 120)}`), { status: 502, breakerOpen: voiceBreaker.isOpen() });
  }
}

async function speakLine(jobId, text) {
  const v = voiceJobs.get(jobId);
  if (!v) throw Object.assign(new Error('no render is waiting for a voice under that id'), { status: 404 });
  const speaker = v.lines.get(normalizeLine(text)) || v.names[0];
  const role = speaker === v.names[1] ? 'robot' : 'hero';   // voice slot: first cast member, second cast member
  if (v.engine === 'voicestudio') {
    // chosen once per speaker per film and kept: a film never changes a speaker's voice halfway through
    const chosen = (v.vsVoice ||= new Map());
    if (!chosen.has(speaker)) chosen.set(speaker, filmVoiceFor(speaker, role));
    const voice = chosen.get(speaker);
    const t0 = now();
    const { buf, ext } = await speakWithVoiceStudio(text, voice);
    const raw = join(v.dir, `line-${String(++v.n).padStart(2, '0')}-${speaker}.src.${ext}`), wavOut = raw.replace(/\.src\.\w+$/, '.wav');
    writeFileSync(raw, buf);
    await execFileAsync('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', wavOut], { timeout: 60_000, windowsHide: true });
    try { rmSync(raw, { force: true }); } catch (_) { /* the converted copy is what matters */ }
    v.engines.add('voicestudio'); v.voices.add(`${speaker}: ${voice}`); v.seconds += (now() - t0) / 1000;
    return readFileSync(wavOut);
  }
  const spoken = await ttsSpeak(text, TTS_ENGINE ? { ...VOICES[role], engine: TTS_ENGINE } : VOICES[role]);
  const wav = join(v.dir, `line-${String(++v.n).padStart(2, '0')}-${speaker}.wav`);
  await execFileAsync('ffmpeg', ['-v', 'error', '-y', '-i', spoken.path, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', wav], { timeout: 60_000, windowsHide: true });
  v.engines.add(spoken.engine || 'unknown'); if (spoken.voice) v.voices.add(`${speaker}: ${spoken.voice}`);
  return readFileSync(wav);
}

// ── running the studio ───────────────────────────────────────────────────────────────────────────────

let child = null, currentId = null;
process.once('exit', () => { try { child?.kill(); } catch (_) { /* process is ending */ } });

const STAGE_PROGRESS = { plan: 0.08, audio: 0.18, frames: 0.22, encode: 0.93 };

/**
 * The studio child's environment: a short, explicit one (a PATH for ffmpeg, nothing of the server's secrets), the voice
 * callback URL, and (r6 review I-1) STUDIO_TTS_TOKEN — a key valid only for POSTs to this job's own voice route, so the
 * callback still passes while a sandboxed app test runs. Call revoke() when the child is gone.
 */
export function studioChildEnv(id, { soundfile = 'installed', spritesPath = null, port = PORT } = {}) {
  const voicePath = `/api/studio/create/voice/${id}`;
  const { key, revoke } = mintPathKey(voicePath, RENDER_TIMEOUT_MS + 60_000);
  const env = { PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', NO_PROXY: '127.0.0.1,localhost', STUDIO_TTS_URL: `http://127.0.0.1:${port}${voicePath}`, STUDIO_TTS_TOKEN: key };
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'HOME']) if (process.env[k]) env[k] = process.env[k];
  env.PYTHONPATH = soundfile !== 'installed' ? [STUDIO_REPO, SHIM_DIR].join(delimiter) : STUDIO_REPO;
  if (spritesPath) env.CHANDRA_SPRITES = spritesPath;
  return { env, revoke };
}

function renderWithStudio(id, plan, scriptPath, outDir, ready, spritesPath = null, pagesOnly = false) {
  return new Promise((resolveP, reject) => {
    const args = [LAUNCHER, 'render', scriptPath, ...(pagesOnly ? ['--set', 'video=false'] : []), '--recipe', RECIPES[plan.style], '-o', outDir, '--workers', '1', '--voice', plan.voice === 'silent' || pagesOnly ? 'silent' : 'http', '--format', plan.format];
    const { env, revoke } = studioChildEnv(id, { soundfile: ready.soundfile, spritesPath });
    const log = [];
    let stderrBuf = '';
    child = spawn(ready.python, args, { cwd: STUDIO_REPO, env, windowsHide: true });
    child.once('close', revoke); child.once('error', revoke);
    const timer = setTimeout(() => { log.push('[creation] render timed out'); try { child?.kill(); } catch (_) { /* already gone */ } }, RENDER_TIMEOUT_MS);
    child.stderr.on('data', d => {
      stderrBuf += d.toString();
      const lines = stderrBuf.split(/\r?\n/); stderrBuf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        log.push(line); if (log.length > 60) log.shift();
        const m = /^\[studio\] (\w+)(?: (\d+)%)?/.exec(line);
        if (m && m[1] in STAGE_PROGRESS) {
          const frac = m[1] === 'frames' ? 0.22 + 0.7 * ((Number(m[2]) || 0) / 100) : STAGE_PROGRESS[m[1]];
          setJob(id, { stage: m[1] === 'plan' ? 'voicing' : m[1] === 'frames' ? 'rendering' : m[1] === 'audio' ? 'mixing' : 'encoding', progress: +frac.toFixed(3) });
        }
      }
    });
    child.stdout.on('data', () => { /* the result is read from result.json */ });
    child.on('error', e => { clearTimeout(timer); child = null; reject(new Error(`could not start the studio: ${e.message}`)); });
    child.on('close', code => {
      clearTimeout(timer); child = null;
      const result = parse(existsSync(join(outDir, 'result.json')) ? readFileSync(join(outDir, 'result.json'), 'utf8') : null);
      if (code === 0 && result?.ok) return resolveP({ result, log });
      reject(new Error(`the studio stopped (exit ${code}): ${clip(log.filter(l => !l.startsWith('[studio]')).slice(-4).join(' | ') || log.slice(-2).join(' | ') || 'no output', 500)}`));
    });
  });
}

/**
 * Paint one backdrop per place the script names (or one for the whole film from the request), all under a
 * single GPU lease. Never fails the job: without the card or the image model the film keeps the recipe's
 * built-in landscape and the result says why.
 */
async function paintBackdrops(id, plan, script) {
  if (!paintsBackdrops(plan)) return { files: [], info: { asked: 0, made: 0, note: plan.style === 'cartoon' ? 'the cartoon look draws its own sets' : 'not asked for' } };
  const looks = script.places?.length ? script.places : [subjectOf(plan)];
  const from = script.places?.length ? 'the script' : 'the request (the script named no place)';
  setJob(id, { stage: 'painting backdrops', progress: 0.04 });
  const conditions = looks.map(look => { const c = conditionsOf(plan, look); return { shown: c.words, fromRequest: c.fromRequest }; });
  const S = plan.series ? getSeries(plan.series) : null;   // a series paints every backdrop in its look
  const items = looks.map(look => { const w = withSeries(backdropPrompt(plan, look), backdropNegative(plan, look), S); return { prompt: w.prompt, negative: w.negative, width: 1024, height: 576, steps: 22, seed: Math.floor(Math.random() * 2 ** 31) }; });
  let workerNote = null;
  const picked = await pickWorker('stills');
  if (picked.worker) {
    try {
      const r = await runOnWorker(picked.worker, { id: `${id}-stills`, kind: 'stills', spec: { items }, purpose: `backdrops for ${id}` },
        { outDir: join(CREATIONS_DIR, id, 'from-worker'), onProgress: stage => setJob(id, { stage: `${picked.worker.name}: ${stage}` }), timeoutMs: 1_800_000 });
      const detail = r.receipt.detail?.items || [];
      const files = looks.map((_, i) => {
        const d = detail[i], o = d?.ok ? r.outputs.find(x => x.name === d.file) : null;
        if (!o) return null;
        const name = mediaName('png');
        copyFileSync(o.path, join(MEDIA_DIR, name));
        noteMedia(name, 'generate', [items[i].prompt, { seed: d.seed, width: d.width, height: d.height, steps: d.steps, model: 'sdxl-base-1.0', paintedOn: picked.worker.name, job: id }], { source: 'creation' });
        return join(MEDIA_DIR, name);
      });
      const made = files.filter(Boolean).length;
      return { files, info: { asked: looks.length, made, seconds: r.seconds, placesFrom: from, conditions, paintedOn: picked.worker.name, receipt: { digest: r.receipt.digest, finishedAt: r.receipt.finishedAt },
        items: looks.map((look, i) => detail[i]?.ok ? { look, file: basename(files[i]), seed: detail[i].seed, seconds: detail[i].seconds } : { look, error: detail[i]?.error || 'not painted' }),
        note: made < looks.length ? 'scenes whose backdrop failed use the built-in landscape' : null } };
    } catch (e) { workerNote = `${clip(e.message, 200)}; painted on this PC instead`; console.error('[creation] worker stills:', e.message); }
  } else if (workersConfigured()) workerNote = `no worker took it (${clip(picked.why, 200)}); painted on this PC`;
  try {
    const batch = await renderStillBatch(items,
      { source: 'creation', purpose: `backdrops for ${id}`, onProgress: (i, n) => setJob(id, { stage: `painting backdrop ${i + 1} of ${n}` }) });
    const painted = batch.results.map((r, i) => r.ok ? { look: looks[i], file: basename(r.path), seed: r.seed, seconds: r.seconds } : { look: looks[i], error: r.error });
    const made = batch.results.filter(r => r.ok).length;
    return { files: batch.results.map(r => r.ok ? r.path : null), info: { asked: looks.length, made, seconds: batch.seconds, placesFrom: from, conditions, paintedOn: 'this PC', workerNote, items: painted, note: made < looks.length ? 'scenes whose backdrop failed use the built-in landscape' : null } };
  } catch (e) {
    console.error('[creation] backdrops:', e.message);
    return { files: [], info: { asked: looks.length, made: 0, placesFrom: from, note: `no backdrops, built-in landscape used: ${clip(e.code === 'gpu_unavailable' ? 'the graphics card was in use' : e.message, 200)}` } };
  }
}

/**
 * Who writes a web page. CREATION_CODERS="model@http://host:11434,…" (same form as CREATION_WRITERS, which is used when it is unset),
 * then the local coding model. A coder whose call fails is skipped; the next one is asked.
 */
const CODERS = (process.env.CREATION_CODERS || process.env.CREATION_WRITERS || '').split(',').map(x => x.trim()).filter(Boolean).map(x => {
  const i = x.lastIndexOf('@'); const c = classifyUrl(i > 0 ? x.slice(i + 1) : '');
  return i > 0 && c.url && c.routeClass !== 'public' ? { model: x.slice(0, i), url: c.url, label: `${x.slice(0, i)} on ${c.host}` } : null;
}).filter(Boolean);
const LOCAL_CODER_MODEL = process.env.CREATION_CODE_MODEL || process.env.SMK_CODE_MODEL || 'qwen2.5-coder:7b';

async function askCoder(messages) {
  let lastError = null;
  for (const w of CODERS) {
    try {
      const send = think => fetch(`${w.url}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(480_000),
        body: JSON.stringify({ model: w.model, messages, stream: false, ...(think ? {} : { think: false }), options: { temperature: 0.4, num_predict: 7000, num_ctx: 12288 } }) });
      let r = await send(false);
      if (r.status === 400) r = await send(true);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      if (j.message?.content) return { reply: j.message.content, by: w.label };
      throw new Error('empty reply');
    } catch (e) { lastError = e; console.error(`[creation] coder ${w.label}:`, e.message); }
  }
  try { return { reply: await chatOllama(messages, { model: LOCAL_CODER_MODEL, priority: 'agent_run', temperature: 0.4, maxTokens: 7000, timeoutMs: 600_000, label: 'creation:page' }), by: `${LOCAL_CODER_MODEL} on this PC` }; }
  catch (e) { throw new Error(`no coding model answered (${clip(lastError?.message || '', 80)}; local: ${clip(e.message, 80)})`); }
}

/** A web page: written, checked, opened in a browser, and only then saved where the library lists it. */
async function makePage(id, plan) {
  const dir = join(CREATIONS_DIR, id);
  mkdirSync(dir, { recursive: true });
  let page;
  try { page = await buildPage({ id, request: plan.request, ask: askCoder, draftsDir: dir, onStage: stage => setJob(id, { stage, progress: stage.startsWith('opening') ? 0.7 : 0.3 }) }); }
  catch (e) { try { writeFileSync(join(dir, 'lineage.json'), JSON.stringify({ job: id, request: plan.request, plan, kept: false, attempts: e.log || [], madeAt: new Date().toISOString() }, null, 2), 'utf8'); } catch (_) { /* the error below is what matters */ } throw e; }
  setJob(id, { title: page.title });
  try { writeFileSync(join(dir, 'lineage.json'), JSON.stringify({ job: id, request: plan.request, plan, kept: true, page: { ...page, dir: undefined, log: undefined }, earlierAttempts: page.log, madeAt: page.madeAt }, null, 2), 'utf8'); }
  catch (e) { console.error('[creation] lineage:', e.message); }
  return { kind: 'page', file: page.slug, slug: page.slug, url: `/sites/${page.slug}/`, openAt: `http://127.0.0.1:${PORT}/sites/${page.slug}/`, title: page.title, bytes: page.bytes, lines: page.lines, components: page.components,
    writtenBy: page.writtenBy, attempts: page.attempts, earlierAttempts: page.log, checked: page.checked, preview: page.hasPreview ? `/sites/${page.slug}/preview.png` : null, folder: page.dir };
}

/**
 * Render on a worker: the lines are recorded HERE first (the voices never leave this machine as a service — only
 * the finished recordings travel), then script, cast, backdrops and recordings go as one bundle.
 */
async function renderOnWorker(worker, id, plan, script, backdropFiles, spritesPath, outDir) {
  const lines = [];
  const spoken = plan.voice !== 'silent' && plan.kind !== 'still';   // comic pages alone need no recording
  if (spoken) {
    for (const [i, sc] of script.scenes.entries()) {
      setJob(id, { stage: `voicing line ${i + 1} of ${script.scenes.length}`, progress: 0.06 });
      lines.push({ text: sc.say, file: `line-${String(i + 1).padStart(2, '0')}.wav`, wav: await speakLine(id, sc.say) });
    }
  }
  const rel = backdropFiles.map((f, i) => (f ? `backdrop-${i}${extname(f).toLowerCase()}` : null));
  const files = { 'script.md': Buffer.from(buildMarkdownFor(plan, script, rel), 'utf8'), 'cast.json': readFileSync(spritesPath) };
  backdropFiles.forEach((f, i) => { if (f) files[rel[i]] = readFileSync(f); });
  for (const l of lines) files[l.file] = l.wav;
  const r = await runOnWorker(worker, { id: `${id}-video`, kind: 'video', purpose: `render ${id}`, files,
    spec: { recipe: RECIPES[plan.style], pagesOnly: plan.kind === 'still', format: plan.format, voice: spoken ? 'lines' : 'silent', lines: lines.map(l => ({ text: l.text, file: l.file })) } },
    { outDir, onProgress: (stage, p) => setJob(id, { stage: `${worker.name}: ${stage}`, progress: Math.max(0.08, Number(p) || 0) }), timeoutMs: RENDER_TIMEOUT_MS + 600_000 });
  if (plan.kind !== 'still' && !r.outputs.some(o => /_master\.mp4$/i.test(o.name))) throw new Error('the worker returned no master video');
  return { result: { ok: true, files: r.outputs.map(o => o.path), duration_s: r.receipt.detail?.duration_s, render_s: r.receipt.detail?.render_s }, log: [], receipt: r.receipt };
}

/** With a series, the finished master is graded to it (one LUT for the whole film, grade cube kept beside it). */
async function gradeMaster(plan, master, dir) {
  if (!plan.series || !master) return { path: master, grade: null };
  const S = getSeries(plan.series);
  if (!S) return { path: master, grade: { skipped: `series ${plan.series} no longer exists` } };
  try { const g = await gradeToSeries(master, S, join(dir, 'film-graded.mp4')); return { path: g.out, grade: { series: S.id, before: g.before, after: g.after, cube: basename(g.cube) } }; }
  catch (e) { console.error('[creation] grade:', e.message); return { path: master, grade: { error: String(e.message).slice(0, 200) } }; }
}

async function makeVideo(id, plan, opts) {
  const ready = await studioReadiness();
  if (!ready.ready) throw new Error(`the video studio cannot run here: ${ready.problems.join('; ')}`);
  // The voice is chosen before the script is written: how many words fill the asked time depends on who speaks them.
  const picked = plan.voice === 'silent' ? { engine: 'silent', why: 'asked for no voice' } : await pickVoiceEngine();
  if (PACES[picked.engine] && plan.style !== 'explainer') plan = { ...plan, pace: PACES[picked.engine] };
  let script;
  if (Array.isArray(opts.scenes) && opts.scenes.length) {
    script = normalizeFor({ title: opts.title, cast: opts.cast, scenes: opts.scenes, panels: opts.scenes }, plan, { final: true });
    if (!script.ok) throw new Error(`the supplied script was refused: ${script.reason}`);
    script.attempts = 0; script.writtenBy = 'supplied by the caller';
  } else {
    // an explainer states facts, so it is written from a source when one can be found (as the flat look is)
    if (plan.style === 'explainer') { setJob(id, { stage: 'reading about the subject', progress: 0.01 }); plan = await withFacts(plan); }
    setJob(id, { stage: 'writing', progress: 0.02 });
    script = await writeScript(plan, (attempt, who) => setJob(id, { stage: `writing: ${who}${attempt > 1 ? `, attempt ${attempt}` : ''}` }));
  }
  const dir = join(CREATIONS_DIR, id), outDir = join(dir, 'out');
  mkdirSync(outDir, { recursive: true });
  // The cast: one sprite per character, forged from the script's description of each
  const pixel = PIXEL_STYLES.includes(plan.style), pagesOnly = plan.kind === 'still';
  const sprites = pixel ? forgeCast(script.cast, { style: plan.style, request: plan.request }) : [];
  const people = !pixel && plan.style !== 'explainer' ? forgePeople(script.cast) : [];
  const castInfo = pixel ? sprites.map(s => ({ name: s.name, look: s.look, kind: s.kind, template: s.template, colors: s.colors, why: s.why }))
    : people.length ? people.map(p => ({ name: p.name, look: p.look, kind: 'person', template: 'flat cartoon person', colors: { clothes: p.color, skin: p.skin, hair: p.hair }, why: p.why }))
    : [{ name: 'narrator', look: 'one narrating voice', kind: 'voice', template: 'none', colors: {}, why: [] }];
  if (pixel) script.cast.forEach((c, i) => { if (sprites[i].name !== c.name) { for (const sc of script.scenes) if (sc.speaker === c.name) sc.speaker = sprites[i].name; c.name = sprites[i].name; } });
  const spritesPath = join(dir, 'cast.json');
  writeFileSync(spritesPath, JSON.stringify(pixel ? { cast: sprites.map(s => ({ name: s.name, rows: s.rows, colors: s.colors, closed: s.closed })) } : { people: people.map(p => ({ name: p.name, color: p.color, skin: p.skin, hair: p.hair })) }, null, 1), 'utf8');
  if (pixel) try {
    const S = 10, tiles = [];
    for (const [i, s] of sprites.entries()) for (const talk of [false, true]) tiles.push({ input: await sharp(spritePixels(s, { talk }), { raw: { width: 16, height: 16, channels: 4 } }).resize(16 * S, 16 * S, { kernel: 'nearest' }).png().toBuffer(), left: (i * 2 + (talk ? 1 : 0)) * 16 * S, top: 0 });
    await sharp({ create: { width: sprites.length * 2 * 16 * S, height: 16 * S, channels: 3, background: plan.style === '2bit' ? '#9bbc0f' : '#3cbcfc' } }).composite(tiles).png().toFile(join(dir, 'cast.png'));
  } catch (e) { console.error('[creation] cast preview:', e.message); }
  const backdrops = await paintBackdrops(id, plan, script);
  if (cancelled.has(id)) throw new Error('cancelled');
  const markdown = buildMarkdownFor(plan, script, backdrops.files);
  const scriptPath = join(dir, 'script.md');
  writeFileSync(scriptPath, markdown, 'utf8');
  setJob(id, { script: markdown, title: script.title, stage: 'voicing', progress: 0.05 });

  const voice = { lines: speakerLines(script), names: script.cast.map(c => c.name), dir, n: 0, engines: new Set(), voices: new Set(), engine: picked.engine, seconds: 0 };
  voiceJobs.set(id, voice);
  let done, renderedOn = 'this PC', renderNote = null;
  try {
    const pw = await pickWorker('video');
    if (pw.worker) {
      try { done = await renderOnWorker(pw.worker, id, plan, script, backdrops.files, spritesPath, outDir); renderedOn = pw.worker.name; }
      catch (e) { if (cancelled.has(id)) throw e; renderNote = `${clip(e.message, 200)}; rendered on this PC instead`; console.error('[creation] worker render:', e.message); }
    } else if (workersConfigured()) renderNote = `no worker took it (${clip(pw.why, 200)}); rendered on this PC`;
    if (!done) done = await renderWithStudio(id, plan, scriptPath, outDir, ready, spritesPath, pagesOnly);
  } finally { voiceJobs.delete(id); }

  const produced = done.result.files || [];
  const master = produced.find(f => /_master\.mp4$/i.test(f));
  if (!pagesOnly && (!master || !existsSync(master))) throw new Error('the studio finished without a master video');
  // comic pages go on the shelf as pictures; the PDF stays in the film's folder
  const pageFiles = produced.filter(f => /page_\d+\.png$/i.test(f) && existsSync(f)).sort();
  const pages = pageFiles.map((f, i) => { const n = mediaName('png'); copyFileSync(f, join(MEDIA_DIR, n)); noteMedia(n, 'create', [plan.request, { style: plan.style, page: i + 1, of: pageFiles.length, title: script.title, job: id, renderer: 'fraymus-video-studio' }], { source: 'creation' }); return n; });
  const pdfSrc = produced.find(f => /_comic\.pdf$/i.test(f) && existsSync(f));
  let pdf = null;
  if (pdfSrc) { pdf = join(dir, basename(pdfSrc)); try { copyFileSync(pdfSrc, pdf); } catch (e) { console.error('[creation] pdf:', e.message); pdf = pdfSrc; } }
  if (pagesOnly && !pages.length) throw new Error('the studio finished without any comic page');
  const name = master ? mediaName('mp4') : pages[0];
  const gm = await gradeMaster(plan, master, dir);
  if (master) copyFileSync(gm.path, join(VIDEO_DIR, name));
  const voiced = plan.voice === 'silent' ? 'silent' : [...voice.engines].join('+') || 'none';
  if (master) noteMedia(name, 'create', [plan.request, { style: plan.style, palette: plan.palette, format: plan.format, seconds: done.result.duration_s, scenes: script.scenes.length, backdrops: backdrops.info.made, title: script.title, voice: voiced, job: id, renderer: 'fraymus-video-studio' }], { source: 'creation' });
  try { rmSync(join(outDir, 'work'), { recursive: true, force: true }); } catch (e) { console.error('[creation] cleanup:', e.message); }
  const cited = { output: {} };
  const { factCheck, sources } = master && plan.style === 'explainer' ? await checkAndCite(id, plan, script.scenes.map(sc => sc.say), dir, script.title, opts, cited) : { factCheck: null, sources: null };
  // Lineage: everything needed to say how this file came to be, and to make it again or change one line
  try {
    writeFileSync(join(dir, 'lineage.json'), JSON.stringify({ job: id, request: plan.request, plan, cast: castInfo,
      script: { title: script.title, places: script.places, scenes: script.scenes, writtenBy: script.writtenBy, attempts: script.attempts, refusals: script.refusals || [], fixes: script.fixes },
      backdrops: backdrops.info,
      voice: { engine: voiced, voices: [...voice.voices], chosen: picked, synthSeconds: +voice.seconds.toFixed(1), offline: voiced === 'sapi' || voiced === 'piper' || voiced === 'silent' || (voiced === 'voicestudio' && VOICESTUDIO.routeClass === 'local') }, wordTiming: ready.wordTiming,
      renderer: { name: 'fraymus-video-studio', renderedOn, note: renderNote, receipt: done.receipt ? { digest: done.receipt.digest, worker: done.receipt.worker, finishedAt: done.receipt.finishedAt } : null, recipe: plan.style, repo: STUDIO_REPO, python: ready.pythonVersion, workers: 1, renderSeconds: done.result.render_s },
      facts: plan.style === 'explainer' ? (plan.facts ? { source: plan.facts.source, url: plan.facts.url, chars: plan.facts.text.length, note: plan.factsNote } : { source: null, note: plan.factsNote || 'a script was supplied', warning: 'written from the model\'s memory: read it before showing it to anyone' }) : undefined,
      factCheck: cited.factCheck,
      output: { file: name, seconds: done.result.duration_s, pages, pdf, sources: cited.output.sources }, madeAt: new Date().toISOString() }, null, 2), 'utf8');
  } catch (e) { console.error('[creation] lineage:', e.message); }
  return {
    kind: master ? 'video' : 'pages', file: name, url: `/api/hermes/artifacts/media?kind=${master ? 'video' : 'image'}&id=${name}`, pages, pdf, title: script.title, seconds: done.result.duration_s, renderSeconds: done.result.render_s,
    scenes: script.scenes.length, words: script.words, scriptAttempts: script.attempts, scriptRefusals: script.refusals || [], scriptBy: script.writtenBy, scriptFixes: script.fixes,
    cast: castInfo.map(c => ({ name: c.name, look: c.look, sprite: c.template })), backdrops: backdrops.info, voice: voiced, voiceWhy: picked.why, voices: [...voice.voices], wordTiming: ready.wordTiming, renderedOn, renderNote, folder: dir, files: (done.result.files || []).map(f => basename(f)),
    factsFrom: plan.facts?.source || null, factsNote: plan.factsNote || null, factCheck: factSummary(factCheck), sources: sources ? { file: sources.file || null, note: sources.note } : null,
  };
}

/** Words in a request that are about the film, not its subject. */
const NOT_SUBJECT = /\b(make|create|draw|generate|render|give me|i want|please|me|you|your|an?|the|is|are|does|do|\d+(?:\.\d+)?\s*-?\s*(?:seconds?|secs?|minutes?|mins?)|vertical|square|kurzgesagt|flat|vector|style|styled|animation|animated|motion|graphics?|story|short|shorts|video|film|movie|cartoon|explainer|narrated|narrator|narration|explains?|explained|explaining|has|have|had|what|works?|told to the viewer as you|about|of|on|how|why|in a nutshell)\b/gi;

/** Wikipedia's free, keyless API as a grounding source: search → [{title, key}], intro(key) → the article's opening. */
export const onlineWikiSource = {
  name: 'Wikipedia',
  ready: true,
  ua: { 'User-Agent': 'Chandra-FRAYMUS/1.0 (local studio; facts for a short film)' },
  async search(subject) {
    const sr = await (await fetch(`https://en.wikipedia.org/w/api.php?action=query&list=search&srlimit=6&format=json&srsearch=${encodeURIComponent(subject)}`, { headers: this.ua, signal: AbortSignal.timeout(15_000) })).json();
    return (sr?.query?.search || []).map(h => ({ title: h.title, key: h.pageid }));
  },
  async intro(key) {
    const ex = await (await fetch(`https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exintro=1&format=json&pageids=${key}`, { headers: this.ua, signal: AbortSignal.timeout(15_000) })).json();
    return String(ex?.query?.pages?.[key]?.extract || '');
  },
  async article(key) {
    const ex = await (await fetch(`https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&format=json&pageids=${key}`, { headers: this.ua, signal: AbortSignal.timeout(20_000) })).json();
    return String(ex?.query?.pages?.[key]?.extract || '').slice(0, 40000);
  },
  /** Real coordinates of named places, ≤ 50 a request, redirects followed: { name: {lat, lon, title} }. */
  async coords(names) {
    const out = {};
    for (let i = 0; i < names.length; i += 50) {
      const batch = names.slice(i, i + 50);
      const j = await (await fetch(`https://en.wikipedia.org/w/api.php?action=query&prop=coordinates&colimit=max&redirects=1&format=json&titles=${encodeURIComponent(batch.join('|'))}`, { headers: this.ua, signal: AbortSignal.timeout(20_000) })).json();
      // follow the API's own normalisation and redirects back to the name that was asked
      const to = new Map(batch.map(n => [n, n]));
      for (const r of [...(j?.query?.normalized || []), ...(j?.query?.redirects || [])]) for (const [k, v] of to) if (v === r.from) to.set(k, r.to);
      const byTitle = new Map(Object.values(j?.query?.pages || {}).filter(p => p.coordinates?.[0]).map(p => [p.title, p.coordinates[0]]));
      for (const [asked, title] of to) { const c = byTitle.get(title); if (c) out[asked] = { lat: c.lat, lon: c.lon, title }; }
    }
    return out;
  },
  url: key => `https://en.wikipedia.org/?curid=${key}`,
};
/**
 * Sources in the order to ask. NOMAD's library on the tailnet first when configured (0.02–0.1 s a search, and the
 * question never leaves the private network), then the live API, then this machine's own ZIM (8–24 s a search).
 * CREATION_GROUNDING_SOURCE=offline: NOMAD, the ZIM, then the live API. =online: the live API first.
 */
export function groundingSources(env = process.env) {
  const nomad = kiwixHttpSource(kiwixHttpConfig(env)), off = offlineWikiSource(offlineWikiConfig(env));
  const mode = env.CREATION_GROUNDING_SOURCE;
  const list = mode === 'offline' ? [nomad, off, onlineWikiSource] : mode === 'online' ? [onlineWikiSource, nomad, off] : [nomad, onlineWikiSource, off];
  return list.filter(s => s.ready);
}

/**
 * Facts for a film about something real: the opening of the best-matching Wikipedia article — from the live API, or
 * from the offline copy in the vault when the API cannot be reached. Optional by design: with no source, or with
 * CREATION_GROUNDING=0, the film is written from the model's memory and its record says so. Never throws.
 * A source that ANSWERS "no article fits" is final (the other copy of the same encyclopedia would say the same);
 * only a source that cannot be reached passes the question on.
 */
export async function groundFacts(request, { sources = groundingSources() } = {}) {
  if (process.env.CREATION_GROUNDING === '0') return { text: null, why: 'switched off (CREATION_GROUNDING=0)' };
  const subject = clip(String(request).replace(NOT_SUBJECT, ' ').replace(/[^A-Za-z0-9' -]/g, ' ').replace(/\s+/g, ' ').trim(), 120);
  // one word is enough when it is a proper name ("Edinburgh", "Yosemite"); a lone common word is not a subject
  if (!subject || (subject.split(' ').length < 2 && !/^[A-Z][a-z]{2,}/.test(subject))) return { text: null, why: 'the request names no subject to look up' };
  const unreachable = [];
  for (const src of sources) {
    try {
      const hits = await src.search(subject);
      // the article must be ABOUT the subject: every word of its title is in the request ("Emu War", "Immune system"), not merely a top search hit
      // (the first search for "immune system fights virus" returned the article on HIV, and the film became a film about treatment)
      const hit = hits.find(h => titleFitsSubject(h.title, subject));
      if (!hit) {
        const why = `no article whose title matches "${subject}" in ${src.name} (closest: ${hits.slice(0, 2).map(h => h.title).join(', ') || 'none'})`;
        // a snapshot (src.final === false: NOMAD's dated edition) may just be older than the subject: ask the next source
        if (src.final === false) { unreachable.push(why); continue; }
        return { text: null, why: `${why}: written from the model's memory` };
      }
      const text = clip(String(await src.intro(hit.key)).replace(/\s+/g, ' ').trim(), 2200);
      if (text.length < 200) return { text: null, why: `the article "${hit.title}" had no usable opening` };
      const via = unreachable.length ? ` (${unreachable.join('; ')})` : '';
      // the whole article from the same source, for callers that need more than the opening (a world's landmarks);
      // a function, so it never ends up in a stored record
      const article = src.article ? () => src.article(hit.key).catch(e => { console.error('[facts] article:', e.message); return ''; }) : async () => '';
      // real coordinates of named places from the same source (a world's landmarks); never throws
      const coords = src.coords ? names => src.coords(names).catch(e => { console.error('[facts] coords:', e.message); return {}; }) : async () => ({});
      return { text, source: `${src.name}, "${hit.title}"`, url: src.url(hit.key), title: hit.title, why: `looked up "${subject}"${via}`, article, coords };
    } catch (e) { unreachable.push(`${src.name} could not be reached: ${clip(e.message, 80)}`); }
  }
  return { text: null, why: `${unreachable.length ? unreachable.join('; ') : 'no source is configured'}: written from the model's memory` };
}

/** A film written from a source: judge every narrated line against it, then film the best-supported ones (never throws). */
async function checkAndCite(id, plan, lines, dir, title, opts, lineage) {
  if (!plan.facts?.text) return { factCheck: null, sources: null };
  const factCheck = checkLines(lines, WHOLE_ARTICLE.get(plan.facts) || plan.facts.text);
  if (WHOLE_ARTICLE.has(plan.facts)) factCheck.against = 'the whole article';
  lineage.factCheck = factCheck;
  try { writeFileSync(join(dir, 'fact-check.json'), JSON.stringify(factCheck, null, 1), 'utf8'); } catch (e) { console.error('[creation] fact-check:', e.message); }
  let sources = null;
  if (opts.citations !== false && process.env.CREATION_CITATIONS !== '0') {
    setJob(id, { stage: 'filming the sources', progress: 0.98 });
    sources = await sourcesReel({ check: factCheck, url: plan.facts.url, format: plan.format, dir, title }).catch(e => ({ shots: [], note: e.message }));
    lineage.output = { ...(lineage.output || {}), sources };
  }
  return { factCheck, sources };
}
const factSummary = fc => (fc ? { judged: fc.judged, supported: fc.supported, unsupported: fc.lines.filter(l => l.verdict === 'unsupported').map(l => ({ n: l.n, line: l.line, why: l.why })) } : null);

/** Facts for a film: the caller's, else a lookup of the request's subject. Returns the plan with `facts`/`factsNote`. */
async function withFacts(plan) {
  const facts = plan.episode ? (plan.episode.facts || { text: null, why: 'an act of an episode whose premise had no source' })
    : plan.suppliedFacts ? { ...plan.suppliedFacts, why: `supplied: ${plan.suppliedFacts.source}` } : await groundFacts(plan.request);
  if (!facts.text) return { ...plan, facts: null, factsNote: facts.why };
  // the writer gets the opening plus the passages of the whole article most worth having; the check reads the whole article
  const article = typeof facts.article === 'function' ? await facts.article() : '';
  const more = article ? relevantPassages(article, plan.request, { opening: facts.text, budget: FACTS_MORE_CHARS }) : '';
  const out = { text: more ? `${facts.text}\n\nMore from the same article:\n${more}` : facts.text, source: facts.source, url: facts.url };
  if (article) WHOLE_ARTICLE.set(out, `${facts.text} ${article}`);
  return { ...plan, facts: out, factsNote: more ? `${facts.why}; opening + ${more.length} characters from the rest of the article` : facts.why };
}
/** facts object → the whole article it came from (kept out of the stored plan; a plan's spreads keep the same facts object). */
const WHOLE_ARTICLE = new WeakMap();
const FACTS_MORE_CHARS = Math.max(0, Number(process.env.CREATION_FACTS_MORE_CHARS ?? 4000));

/** The narrator: one line per shot (one engine for the whole film), each a 24 kHz mono WAV, so every line's start is known exactly. */
async function voiceShots(id, shots, dir, picked) {
  const t0 = now(), lineWavs = [], engines = new Set(), voices = new Set();
  for (const [i, s] of shots.entries()) {
    if (cancelled.has(id)) throw new Error('cancelled');
    setJob(id, { stage: `voicing line ${i + 1} of ${shots.length}`, progress: 0.06 + 0.2 * i / shots.length });
    const wav = join(dir, `line-${String(i + 1).padStart(2, '0')}.wav`);
    await voiceOne(s.say, wav, picked, engines, voices);
    lineWavs.push(wav);
  }
  return { lineWavs, engines, voices, synthSeconds: +((now() - t0) / 1000).toFixed(1) };
}

/** One narration line → a 24 kHz mono 16-bit WAV at `wav`, with the engine the film uses. */
async function voiceOne(text, wav, picked, engines, voices) {
  if (picked.engine === 'silent') {
    // a silent film still needs time for each caption to be read: quiet of the length the words would take
    const secs = Math.max(1.2, text.split(/\s+/).length / 2.75);
    await execFileAsync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', secs.toFixed(2), '-c:a', 'pcm_s16le', wav], { timeout: 60_000, windowsHide: true });
    engines.add('silent');
  } else if (picked.engine === 'voicestudio') {
    const narratorVoice = filmVoiceFor(null, 'hero');
    const { buf, ext } = await speakWithVoiceStudio(text, narratorVoice);
    const raw = wav.replace(/\.wav$/, `.src.${ext}`); writeFileSync(raw, buf);
    await execFileAsync('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', wav], { timeout: 60_000, windowsHide: true });
    try { rmSync(raw, { force: true }); } catch (_) { /* the converted copy is what matters */ }
    engines.add('voicestudio'); voices.add(`narrator: ${narratorVoice}`);
  } else {
    const spoken = await ttsSpeak(text, TTS_ENGINE ? { ...VOICES.hero, engine: TTS_ENGINE } : VOICES.hero);
    await execFileAsync('ffmpeg', ['-v', 'error', '-y', '-i', spoken.path, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', wav], { timeout: 60_000, windowsHide: true });
    engines.add(spoken.engine || 'unknown'); if (spoken.voice) voices.add(`narrator: ${spoken.voice}`);
  }
  return wav;
}

/** The model pool shortens one commercial line (commercial-fit.js `rewrite`); throws when the pool does not answer. */
async function poolShorten({ text, overBy }) {
  const raw = await chatOllama([
    { role: 'system', content: 'You shorten one narration line of a TV commercial so it is spoken faster. Keep its meaning, the brand name and any number. It must stay a statement, not a question. Answer only JSON: {"line": "..."}' },
    { role: 'user', content: `The spot is ${overBy} seconds too long. Rewrite this line with at least two fewer words (at least three words left):\n${text}` },
  ], { format: 'json', priority: 'agent_run', temperature: 0.3, maxTokens: 160, timeoutMs: 45_000, label: 'creation:commercial-fit' });
  return extractJson(raw)?.line || null;
}

/**
 * The flat vector look: plan → check against the numbered rules → record each line → cut the pictures to the
 * words → render on the CPU → measure the film. Nothing here uses the graphics card or the video studio.
 */
async function makeFlat(id, plan, opts) {
  const dir = join(CREATIONS_DIR, id), outDir = join(dir, 'out');
  mkdirSync(outDir, { recursive: true });
  const picked = plan.voice === 'silent' ? { engine: 'silent', why: 'asked for no voice' } : await pickVoiceEngine();
  let script;
  if (Array.isArray(opts.scenes) && opts.scenes.length) {
    script = normalizeFor({ title: opts.title, shots: opts.scenes }, plan, { final: true });
    if (!script.ok) throw new Error(`the supplied shot list was refused: ${script.reason}`);
    script.attempts = 0; script.writtenBy = 'supplied by the caller'; script.refusals = [];
  } else {
    setJob(id, { stage: 'reading about the subject', progress: 0.01 });
    // an act uses the facts looked up once for its episode's premise (its own request is "act 2 of …")
    plan = await withFacts(plan);
    setJob(id, { stage: 'planning shots', progress: 0.02 });
    script = await writeScript(plan, (attempt, who) => setJob(id, { stage: `planning shots: ${who}${attempt > 1 ? `, attempt ${attempt}` : ''}` }));
  }
  const shots = script.shots;
  writeFileSync(join(dir, 'shots.json'), JSON.stringify({ title: script.title, shots, rules: script.rules }, null, 1), 'utf8');
  setJob(id, { script: shots.map((s, i) => `${i + 1}. ${s.say}`).join('\n'), title: script.title, stage: 'voicing', progress: 0.06 });

  const { lineWavs, engines, voices, synthSeconds } = await voiceShots(id, shots, dir, picked);

  setJob(id, { stage: 'drawing', progress: 0.28 });
  const master = join(outDir, `${script.title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'film'}_master.mp4`);
  // a length the request named is met exactly (padded or trimmed); a default length is only a guide for the writer
  const render = await renderFlatFilm({ shots, lineWavs, format: plan.format, outPath: master, workDir: dir, figures: plan.style === 'stick' ? 'stick' : 'flat', isCancelled: () => cancelled.has(id),
    targetSeconds: askedSeconds(plan), loudness: plan.loudness || null,
    onProgress: (p, k) => setJob(id, { stage: `drawing shot ${k + 1} of ${shots.length}`, progress: 0.28 + 0.66 * p }) });
  setJob(id, { stage: 'checking the film', progress: 0.96 });
  const verdict = await checkFilm({ shots, format: plan.format, render });
  const voiced = [...engines].join('+') || 'none';
  const lineage = { job: id, request: plan.request, plan, method: 'flat vector: plan, check against rules, voice, cut to the words, render, measure',
    cast: script.cast.map(n => ({ name: n, title: FLAT_CAST[n]?.title, kind: 'flat character', template: FLAT_CAST[n]?.body, colors: { body: FLAT_CAST[n]?.color, accent: FLAT_CAST[n]?.accent }, why: ['from the recurring cast'] })),
    script: { title: script.title, shots, scenes: shots, words: script.words, estSeconds: script.estSeconds, writtenBy: script.writtenBy, attempts: script.attempts, refusals: script.refusals || [], fixes: script.fixes },
    rules: script.rules.map(r => ({ ...r, text: FLAT_RULES.find(x => x.n === r.n)?.text })), checks: verdict.checks, kept: verdict.passed,
    facts: plan.facts ? { source: plan.facts.source, url: plan.facts.url, chars: plan.facts.text.length, note: plan.factsNote } : { source: null, note: plan.factsNote || 'a shot list was supplied', warning: 'written from the model\'s memory: read it before showing it to anyone' },
    voice: { engine: voiced, voices: [...voices], chosen: picked, synthSeconds, offline: voiced === 'silent' || voiced === 'sapi' || voiced === 'piper' || (voiced === 'voicestudio' && VOICESTUDIO.routeClass === 'local') },
    timeline: { cuts: render.timeline.cuts.map(c => +c.toFixed(2)), lines: render.timeline.spans.map(s => [+s.lineStart.toFixed(2), +s.lineEnd.toFixed(2)]) },
    renderer: { name: 'chandra flat renderer', renderedOn: 'this PC (CPU)', fps: render.fps, frames: render.frames, size: `${render.width}x${render.height}`, renderSeconds: render.renderSeconds, gpu: false },
    output: { file: null, seconds: +render.seconds.toFixed(2), plannedSeconds: render.plannedSeconds, targetSeconds: render.targetSeconds, conform: render.conform, loudness: render.loudness, pages: [], pdf: null }, madeAt: new Date().toISOString() };
  if (!verdict.passed) {
    try { writeFileSync(join(dir, 'lineage.json'), JSON.stringify(lineage, null, 2), 'utf8'); } catch (e) { console.error('[creation] lineage:', e.message); }
    const bad = verdict.checks.filter(c => c.hard && !c.ok).map(c => `${c.name}: ${c.detail}`).join('; ');
    throw new Error(`the film was made but failed its checks and was not added to the library (${bad}); it is kept for inspection in ${outDir}`);
  }
  const name = mediaName('mp4');
  const gm = await gradeMaster(plan, master, dir);
  copyFileSync(gm.path, join(VIDEO_DIR, name));
  noteMedia(name, 'create', [plan.request, { style: plan.style, format: plan.format, seconds: +render.seconds.toFixed(1), shots: shots.length, title: script.title, voice: voiced, job: id, renderer: 'chandra flat renderer', ...(plan.series ? { series: plan.series } : {}) }], { source: 'creation' });
  lineage.output.file = name;
  if (gm.grade) lineage.output.grade = gm.grade;
  lineage.output.morphs = render.morphs || [];
  // Fact check against the source the writer was given, and a sources reel of citation shots (never fails the film)
  const { factCheck, sources } = await checkAndCite(id, plan, shots.map(s => s.say), dir, script.title, opts, lineage);
  try { writeFileSync(join(dir, 'lineage.json'), JSON.stringify(lineage, null, 2), 'utf8'); } catch (e) { console.error('[creation] lineage:', e.message); }
  return { kind: 'video', file: name, url: `/api/hermes/artifacts/media?kind=video&id=${name}`, pages: [], pdf: null, title: script.title, seconds: +render.seconds.toFixed(2), renderSeconds: render.renderSeconds, morphs: render.morphs || [],
    scenes: shots.length, words: script.words, scriptAttempts: script.attempts, scriptRefusals: script.refusals || [], scriptBy: script.writtenBy, scriptFixes: script.fixes,
    cast: script.cast.map(n => ({ name: n, look: FLAT_CAST[n]?.title, sprite: 'flat character' })), rules: script.rules, checks: verdict.checks, factsFrom: plan.facts?.source || null, factsNote: plan.factsNote || null,
    voice: voiced, voiceWhy: picked.why, voices: [...voices], renderedOn: 'this PC (CPU)', folder: dir, files: [basename(master)], grade: gm.grade,
    factCheck: factSummary(factCheck), sources: sources ? { file: sources.file || null, note: sources.note } : null };
}

async function makeStill(id, plan, opts) {
  let srcPath, from;
  if (opts.image) {
    const file = String(opts.image);
    if (!/^[\w.-]{1,120}\.(png|jpe?g|webp)$/i.test(file) || !existsSync(join(MEDIA_DIR, file))) throw new Error('image must be the file name of a picture already in data/media');
    srcPath = join(MEDIA_DIR, file); from = { source: 'shelf', file };
  } else {
    setJob(id, { stage: 'generating', progress: 0.1 });
    const [w, h] = plan.format === '9:16' ? [768, 1344] : plan.format === '1:1' ? [1024, 1024] : [1344, 768];
    const prompt = stillPrompt(plan), negative = 'photo, photograph, blurry, gradient, watermark, text, letters, deformed';
    // painted on fraymus-home's card when its worker is free, like the film backdrops; this PC's 8 GB card (shared
    // with Ollama and VoiceStudio) only when no worker takes it — a still from the Creation Studio timed out here waiting
    // for ComfyUI to start (2026-12-05)
    const picked = await pickWorker('stills');
    let workerNote = null;
    if (picked.worker) {
      try {
        const seed = Math.floor(Math.random() * 2 ** 31);
        const r = await runOnWorker(picked.worker, { id: `${id}-still`, kind: 'stills', spec: { items: [{ prompt, negative, width: w, height: h, steps: 24, seed }] }, purpose: `still for ${id}` },
          { outDir: join(CREATIONS_DIR, id, 'from-worker'), onProgress: stage => setJob(id, { stage: `${picked.worker.name}: ${stage}` }), timeoutMs: 900_000 });
        const d = r.receipt.detail?.items?.[0], o = d?.ok ? r.outputs.find(x => x.name === d.file) : null;
        if (!o) throw new Error(d?.error || 'the worker returned no picture');
        const name = mediaName('png');
        copyFileSync(o.path, join(MEDIA_DIR, name));
        noteMedia(name, 'generate', [prompt, { seed: d.seed, width: d.width, height: d.height, steps: d.steps, model: 'sdxl-base-1.0', paintedOn: picked.worker.name, job: id }], { source: 'creation' });
        srcPath = join(MEDIA_DIR, name); from = { source: 'sdxl', file: name, prompt, seed: d.seed, seconds: d.seconds, paintedOn: picked.worker.name };
      } catch (e) { workerNote = `${clip(e.message, 200)}; painted on this PC instead`; console.error('[creation] worker still:', e.message); }
    } else if (workersConfigured()) workerNote = `no worker took it (${clip(picked.why, 200)}); painted on this PC`;
    if (!srcPath) {
      const still = await renderStill({ prompt, negative, width: w, height: h, steps: 24, source: 'creation' });
      srcPath = still.path; from = { source: 'sdxl', file: basename(still.path), prompt, seed: still.seed, seconds: still.seconds, paintedOn: 'this PC', workerNote };
    }
  }
  setJob(id, { stage: 'pixelating', progress: 0.9 });
  const px = await pixelateBuffer(readFileSync(srcPath), { style: plan.style, palette: plan.palette, format: plan.format });
  const name = mediaName('png');
  writeFileSync(join(MEDIA_DIR, name), px.png);
  noteMedia(name, 'pixelate', [plan.request, { style: plan.style, palette: px.palette, native: `${px.native.w}x${px.native.h}`, scale: px.scale, colours: px.colours, from: from.file, job: id }], { source: 'creation' });
  return { kind: 'still', file: name, url: `/api/hermes/artifacts/media?kind=image&id=${name}`, width: px.width, height: px.height, native: px.native, scale: px.scale, palette: px.palette, colours: px.colours, from };
}

// ── the queue ────────────────────────────────────────────────────────────────────────────────────────

let tail = Promise.resolve();
const cancelled = new Set();

async function runJob(id, opts) {
  const row = db.prepare(`SELECT * FROM creation_jobs WHERE id = ?`).get(id);
  if (!row || row.status !== 'queued') return;
  const t0 = now();
  currentId = id;
  setJob(id, { status: 'running', stage: 'planning', started_at: t0 });
  let plan = parse(row.plan);
  try {
    if (!plan.kind) { const k = await decideKind(plan.request); plan = settleKind(plan, k.kind, k.why); setJob(id, { plan: JSON.stringify(plan), kind: plan.kind }); }
    emit({ action: 'creation_started', id, kind: plan.kind, style: plan.style });
    const output = plan.kind === 'page' ? await makePage(id, plan) : plan.commercial ? await makeCommercialJob(id, plan, opts) : plan.release ? await makeReleaseJob(id, plan) : plan.style === LYRIC_STYLE ? await makeLyricVideo(id, plan) : isVector(plan.style) ? await makeFlat(id, plan, opts) : plan.kind === 'still' && plan.style !== 'comic' ? await makeStill(id, plan, opts) : await makeVideo(id, plan, opts);
    if (cancelled.has(id)) throw new Error('cancelled');
    const seconds = +((now() - t0) / 1000).toFixed(1);
    // error cleared: a job another process wrongly closed and that then finished must not read "completed" + an error
    setJob(id, { status: 'completed', stage: 'done', progress: 1, output: JSON.stringify(output), error: null, seconds, completed_at: now() });
    emit({ action: 'creation_completed', id, kind: plan.kind, style: plan.style, file: output.file, seconds });
  } catch (e) {
    const wasCancelled = cancelled.has(id);
    setJob(id, { status: wasCancelled ? 'cancelled' : 'error', error: wasCancelled ? 'cancelled' : clip(e.code === 'gpu_unavailable' ? `the graphics card is in use: ${e.message}` : e.message, 600), seconds: +((now() - t0) / 1000).toFixed(1), completed_at: now() });
    emit({ action: wasCancelled ? 'creation_cancelled' : 'creation_failed', id, error: clip(e.message, 160) });
  } finally { currentId = null; cancelled.delete(id); }
}

/**
 * Accept a typed request. Returns at once; the work happens in the queue.
 * @returns {{ accepted: boolean, id?, status?, plan, summary, reason?, message? }}
 */
// ── lyric video of a finished song (lyric-video.js) ─────────────────────────────────────────────────
const LYRIC_STYLE = 'lyric video';

/** Queue a lyric video of music job `song`; refused with a reason when the song is missing, unfinished or has no words. */
function queueLyricVideo({ text, song, format, source, agentId }) {
  const s = getSong(String(song));
  const plan = { request: text, kind: 'video', style: LYRIC_STYLE, song: String(song), format: format === '9:16' ? '9:16' : '16:9', sizes: ['16:9', '9:16'], decided: { style: { value: LYRIC_STYLE, why: 'a song was given' } }, notes: [] };
  const no = (reason, message) => ({ accepted: false, reason, message, plan, summary: message });
  if (!s) return no('no_song', `There is no music job ${clip(song, 60)}. Make the song with music.create first.`);
  if (s.status !== 'completed' || !s.file) return no('song_not_ready', `Song ${s.id} is ${s.status}${s.error ? ` (${clip(s.error, 160)})` : ''}; a lyric video needs a finished song.`);
  if (s.plan?.instrumental || !lyricSections(s.plan?.lyrics).length) return no('no_lyrics', `Song ${s.id} is an instrumental: it has no lyrics to show.`);
  const summary = `a lyric video of "${s.plan?.title || s.id}" (1920×1080 and 1080×1920, words timed ${s.check?.heard?.transcript ? 'on what Whisper heard, estimated' : 'evenly over the music, estimated'})`;
  const id = `make-${randomUUID().slice(0, 10)}`;
  db.prepare(`INSERT INTO creation_jobs (id, request, kind, style, status, stage, plan, source, agent_id, created_at) VALUES (?, ?, ?, ?, 'queued', 'queued', ?, ?, ?, ?)`)
    .run(id, text, 'video', LYRIC_STYLE, JSON.stringify(plan), source, agentId, now());
  tail = tail.then(() => withOrigin({ via: id }, () => runJob(id, {}))).catch(e => console.error('[creation] queue:', e.message));
  return { accepted: true, id, status: 'queued', plan, summary };
}

async function makeLyricVideo(id, plan) {
  const s = getSong(plan.song);
  if (!s?.file) throw new Error(`the song ${plan.song} is gone`);
  setJob(id, { stage: 'timing the words and rendering both sizes', progress: 0.1 });
  const segments = Array.isArray(s.check?.heard?.transcript) ? s.check.heard.transcript : null;
  const dir = join(CREATIONS_DIR, id); mkdirSync(dir, { recursive: true });
  const v = await renderLyricVideo({ audio: join(MUSIC_DIR, s.file), lyrics: s.plan.lyrics, segments, outDir: dir, base: 'lyric', title: s.plan.title || '', sizes: plan.sizes, unsung: plan.unsung === 'grey' ? 'grey' : 'hide' });
  // the words on screen must be the words sung at that time: a video that fails the check is not put on the shelf
  if (v.sync.ok === false) {
    writeFileSync(join(dir, 'lineage.json'), JSON.stringify({ id, song: s.id, songFile: s.file, render: v, kept: false }, null, 2), 'utf8');
    throw new Error(`the lyric video was made but its words are not in sync with the singing (${v.sync.detail}); it was not added to the library and is kept for inspection in ${dir}`);
  }
  const names = {};
  for (const [key, f] of Object.entries(v.files)) {
    const name = mediaName('mp4'); copyFileSync(join(dir, f.file), join(VIDEO_DIR, name)); names[key] = name;
    noteMedia(name, 'create', [plan.request, { style: LYRIC_STYLE, format: key, seconds: f.seconds, song: s.id, title: s.plan.title, timing: v.timing, job: id, renderer: 'chandra lyric video (ffmpeg + ASS)' }], { source: 'creation' });
  }
  writeFileSync(join(dir, 'lineage.json'), JSON.stringify({ id, song: s.id, songFile: s.file, render: v, files: names }, null, 2), 'utf8');
  const main = names[plan.format] || names['16:9'];
  return { kind: 'video', file: main, url: `/api/hermes/artifacts/media?kind=video&id=${main}`, files: names, title: s.plan.title, seconds: v.seconds, timing: v.timing, note: v.note, lines: v.lines.length,
    sung: v.anchored, written: v.written, unsung: v.unsung, sync: v.sync };
}

// ── song release (release.js) ───────────────────────────────────────────────────────────────────────
const RELEASE_STYLE = 'release';
/** The shortest song a release of a full-length single takes (s): CHANDRA_RELEASE_MIN_SECONDS, default 120. Pure. */
export const releaseMinSeconds = (env = process.env) => (Number(env.CHANDRA_RELEASE_MIN_SECONDS) > 0 ? Number(env.CHANDRA_RELEASE_MIN_SECONDS) : 120);

/** The best file a finished song exists as: the generated FLAC (kept by music.js), else its 24-bit master, else the shelf MP3. */
export function songSource(s) {
  const base = String(s.file || '').replace(/\.[^.]+$/, '');
  for (const p of [join(CREATIONS_DIR, s.id, 'song.flac'), join(MUSIC_DIR, `${base}.flac`), join(MUSIC_DIR, `${base}.wav`), join(MUSIC_DIR, s.file || '')]) if (s.file && existsSync(p)) return p;
  return null;
}

/** Queue a one-call release of music job `song`: master, cut-downs (audio + 9:16 video), lyric video, clearance. */
function queueRelease({ text, song, source, agentId }) {
  const s = getSong(song);
  const plan = { request: text, kind: 'video', style: RELEASE_STYLE, song: String(song), release: true, decided: { style: { value: RELEASE_STYLE, why: 'a song release was asked for' } }, notes: [],
    ...(/\bstems?\b/i.test(String(text || '')) ? { stems: true } : {}),
    // a brief that asks for a (full-length) single refuses a song under CHANDRA_RELEASE_MIN_SECONDS (default 120 s)
    ...(wantsSingle(text) ? { minSeconds: releaseMinSeconds() } : {}) };
  const no = (reason, message) => ({ accepted: false, reason, message, plan, summary: message });
  if (!s) return no('no_song', `There is no music job ${clip(song, 60)}.`);
  if (s.status !== 'completed' || !s.file) return no('song_not_ready', `Song ${s.id} is ${s.status}; a release needs a finished song.`);
  if (!songSource(s)) return no('no_song_file', `Song ${s.id}'s file is not on disk.`);
  const id = `make-${randomUUID().slice(0, 10)}`;
  db.prepare(`INSERT INTO creation_jobs (id, request, kind, style, status, stage, plan, source, agent_id, created_at) VALUES (?, ?, ?, ?, 'queued', 'queued', ?, ?, ?, ?)`)
    .run(id, text, 'video', RELEASE_STYLE, JSON.stringify(plan), source, agentId, now());
  tail = tail.then(() => withOrigin({ via: id }, () => runJob(id, {}))).catch(e => console.error('[creation] queue:', e.message));
  const sung = !s.plan?.instrumental && lyricSections(s.plan?.lyrics).length > 0;
  return { accepted: true, id, status: 'queued', plan, summary: `a release of "${s.plan?.title || s.id}": the master (WAV, MP3, AAC at −14 LUFS), the lossless file it was generated as, 15 s and 30 s cut-downs as audio and 9:16 videos${sung ? ', the lyric video (16:9 and 9:16)' : ''}, and a signed clearance over every file` };
}

async function makeReleaseJob(id, plan) {
  const s = getSong(plan.song); if (!s) throw new Error(`music job ${plan.song} is gone`);
  const dir = join(CREATIONS_DIR, id), outDir = join(dir, 'out'); mkdirSync(outDir, { recursive: true });
  const base = String(s.plan?.title || s.id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'song';
  const r = await makeSongRelease({ source: songSource(s), outDir, base,
    song: { id: s.id, title: s.plan?.title, lyrics: s.plan?.lyrics, instrumental: !!s.plan?.instrumental, bpm: knownTempo(s), seed: s.check?.tries?.at(-1)?.seed ?? null, segments: s.check?.heard?.transcript || null, recall: s.check?.heard?.recall ?? null },
    onProgress: stage => setJob(id, { stage }),
    // stems (Demucs, CPU, stems.js) when the request asks for them or CHANDRA_RELEASE_STEMS=1; off otherwise
    stems: plan.stems === true || process.env.CHANDRA_RELEASE_STEMS === '1',
    // refused (a reported problem, nothing mastered) when the brief asked for a single and the song is too short
    minSeconds: Number(plan.minSeconds) > 0 ? Number(plan.minSeconds) : null });
  writeFileSync(join(dir, 'lineage.json'), JSON.stringify({ job: id, request: plan.request, plan, song: s.id, result: r, madeAt: new Date().toISOString() }, null, 2), 'utf8');
  writePackageManifest(outDir, releaseManifest(r, { title: s.plan?.title || s.id, job: id, song: s.id }));
  if (!r.ok) throw new Error(`the release was made but failed its checks (${r.problems.slice(0, 3).join('; ')}); it is kept for review in ${outDir}`);
  const videos = {};
  for (const f of r.files.filter(x => x.kind === 'video')) {
    const name = mediaName('mp4'); copyFileSync(join(outDir, f.name), join(VIDEO_DIR, name)); videos[f.role] = name;
    noteMedia(name, 'create', [plan.request, { style: RELEASE_STYLE, format: f.shape, seconds: f.seconds, song: s.id, title: s.plan?.title, job: id, renderer: 'chandra song release' }], { source: 'creation' });
  }
  const main = Object.values(videos)[0];
  return { kind: 'video', file: main, url: main ? `/api/hermes/artifacts/media?kind=video&id=${main}` : null, title: s.plan?.title || s.id, song: s.id, videos, lossless: r.lossless, files: r.files.map(f => f.name), clearance: r.clearance, verified: r.verify.ok, folder: dir, package: `/api/studio/create/${id}/package`, renderedOn: 'this PC (CPU)' };
}

// ── commercial package (commercial.js) ──────────────────────────────────────────────────────────────
const COMMERCIAL_STYLE = 'commercial';

/**
 * The `generatedShot` request option, checked: true or {} = the hero shot; `{ beats: [shot numbers], waitMs, steps, seed }`
 * (at most 4 beats, a wait of at most 15 min for a busy card, 8–30 steps). null when not asked. Pure.
 */
export function generatedShotOption(v) {
  if (!v) return null;
  const o = typeof v === 'object' && !Array.isArray(v) ? v : {}, out = {};
  if (Array.isArray(o.beats)) { const b = [...new Set(o.beats.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 30))].slice(0, 4); if (b.length) out.beats = b; }
  // every beat but the end card, or every product beat (R7, Halo gap 1): at most 8, each holding the card for minutes
  if (o.beats === 'all' || o.beats === 'product') out.beats = o.beats;
  if (Number(o.waitMs) > 0) out.waitMs = Math.min(15 * 60_000, Math.round(Number(o.waitMs)));
  if (Number.isInteger(o.steps)) out.steps = Math.min(30, Math.max(8, o.steps));
  if (Number.isInteger(o.seed) && o.seed >= 0) out.seed = o.seed;
  if (typeof o.hd === 'boolean') out.hd = o.hd;                                   // 720p-class (1280×704 / 704×1280)
  if (o.nativeVertical === false) out.nativeVertical = false;                     // 9:16 cropped from 16:9, as before R7
  if (Array.isArray(out.beats)) out.max = out.beats.length; else if (out.beats) out.max = 8;
  return out;
}

/** Queue a commercial: one brief → three shapes + 15 s cut-downs + SRT/VTT in one job. Refused with a reason when an asset is missing. */
function queueCommercial({ text, seconds, format, commercial = {}, scenes = null, title = null, source, agentId }) {
  const secs = Math.round(Math.min(120, Math.max(10, Number(seconds) || 30)));
  const c = commercial || {};
  const logo = c.logo ? String(c.logo) : null, brandName = c.brand ? clip(String(c.brand), 60) : null, product = c.product ? String(c.product) : null;
  let music = c.music ? String(c.music) : null, songRec = null;
  const base = { request: text, kind: 'video', style: 'flat', format: ['9:16', '1:1'].includes(format) ? format : '16:9', voice: c.voice || null, decided: { style: { value: COMMERCIAL_STYLE, why: 'a commercial was asked for' } }, notes: [] };
  const plan0 = { ...base, seconds: secs };
  const no = (reason, message) => ({ accepted: false, reason, message, plan: plan0, summary: message });
  if (logo && (!/^[\w.-]{1,120}\.(png|jpe?g|webp)$/i.test(logo) || !existsSync(join(MEDIA_DIR, logo)))) return no('no_logo', 'logo must be the file name of a picture already in data/media (the brand kit)');
  if (product && (!/^[\w.-]{1,120}\.(png|jpe?g|webp)$/i.test(product) || !existsSync(join(MEDIA_DIR, product)))) return no('no_product', 'product must be the file name of a picture already in data/media (the brand kit): a PNG with transparency, or a pack shot on a plain background');
  if (music && /^music-[\w-]+$/.test(music)) { const s = getSong(music); if (!s?.file || s.status !== 'completed') return no('song_not_ready', `Song ${music} is not a finished song.`); music = s.file; songRec = s; }
  if (music && (!/^[\w.-]{1,160}\.(mp3|m4a|wav|flac)$/i.test(music) || !existsSync(join(MUSIC_DIR, music)))) return no('no_music', `music must be a finished music job id or a file in data/music (${clip(music, 60)} is neither)`);
  // what the song's record knows: its tempo (the beat grid is not re-detected) and whether it is sung
  if (music && !songRec) { const row = db.prepare(`SELECT id FROM music_jobs WHERE file = ?`).get(music); if (row) songRec = getSong(row.id); }
  const instrumental = c.instrumental && /^[\w.-]{1,160}\.(mp3|m4a|wav|flac)$/i.test(String(c.instrumental)) && existsSync(join(MUSIC_DIR, String(c.instrumental))) ? String(c.instrumental) : null;
  const song = music ? { id: songRec?.id || null, bpm: songRec ? knownTempo(songRec) : null, vocals: songRec ? !songRec.plan?.instrumental : false, instrumental } : null;
  const brand = { name: brandName, logo, product, props: Array.isArray(c.props) ? c.props.map(p => clip(String(p), 30)).slice(0, 8) : [] };
  const generatedShot = generatedShotOption(c.generatedShot);
  const plan = { ...commercialPlan(base, { seconds: secs, brand: logo ? { ...brand } : brand, briefText: text }), commercial: { brand, music, song, shapes: SHAPES, cutSeconds: secs > 15 ? 15 : null, ...(generatedShot ? { generatedShot } : {}), ...(c.allowLineChanges === true ? { allowLineChanges: true } : {}) } };
  const id = `make-${randomUUID().slice(0, 10)}`;
  db.prepare(`INSERT INTO creation_jobs (id, request, kind, style, status, stage, plan, source, agent_id, created_at) VALUES (?, ?, ?, ?, 'queued', 'queued', ?, ?, ?, ?)`)
    .run(id, text, 'video', COMMERCIAL_STYLE, JSON.stringify(plan), source, agentId, now());
  const opts = { scenes: Array.isArray(scenes) ? scenes.slice(0, 30) : null, title: title ? clip(title, 60) : null };
  tail = tail.then(() => withOrigin({ via: id }, () => runJob(id, opts))).catch(e => console.error('[creation] queue:', e.message));
  const summary = `a ${secs} s commercial package: 16:9, 9:16 and 1:1${plan.commercial.cutSeconds ? ', a 15 s cut-down of each' : ''}, SRT and VTT captions, ${music ? `the song ${music} under the voice${song?.bpm ? ` (cut on its ${song.bpm} BPM grid)` : ''}${song?.vocals && !instrumental ? ' — it is sung and has no instrumental, so it is ducked harder and cut at 1–4 kHz under the voice' : ''}` : 'a music bed synthesised on this PC'} (ducked), −14 LUFS, true peak ≤ −1 dBTP${logo ? ', the brand logo on the end card' : ''}${product ? ', the product picture on the hero shot and end card' : ''}${generatedShot ? `; generated footage (Wan 2.2 on a worker's card, under its lock) on ${generatedShot.beats === 'all' ? 'every shot but the end card' : generatedShot.beats === 'product' ? 'every product shot' : generatedShot.beats ? `shot${generatedShot.beats.length > 1 ? 's' : ''} ${generatedShot.beats.join(', ')}` : 'the hero shot'} (16:9, and a native 9:16 clip for the vertical), the flat shot drawn instead if the card is busy or missing` : ''}; the script is fitted to the voiced length before drawing`;
  return { accepted: true, id, status: 'queued', plan, summary };
}

async function makeCommercialJob(id, plan, opts) {
  const dir = join(CREATIONS_DIR, id), outDir = join(dir, 'out'); mkdirSync(outDir, { recursive: true });
  const c = plan.commercial, brand = c.brand ? { ...c.brand, logo: c.brand.logo ? join(MEDIA_DIR, c.brand.logo) : null, product: c.brand.product ? join(MEDIA_DIR, c.brand.product) : null } : c.brand;
  const picked = plan.voice === 'silent' ? { engine: 'silent', why: 'asked for no voice' } : await pickVoiceEngine();
  let script;
  if (Array.isArray(opts.scenes) && opts.scenes.length) {
    script = commercialScript({ title: opts.title, shots: opts.scenes }, { seconds: plan.seconds, brand, briefText: plan.request });
    if (!script.ok) throw new Error(`the supplied shot list was refused: ${script.reason}`);
    Object.assign(script, { attempts: 0, writtenBy: 'supplied by the caller', refusals: [] });
    // R10 audit: the client's lines are used word for word. A change made to them (here, by the script checker) stops the
    // job at a review step that lists each change, unless the request said `commercial.allowLineChanges`
    const rv = lineReview(opts.scenes, script.shots, { allow: c.allowLineChanges === true });
    if (rv.needsReview) throw new Error(`needs review: the checker would change the supplied lines (${rv.message}). Nothing was voiced or drawn; send the lines as changed, or set commercial.allowLineChanges to accept the changes`);
  } else {
    setJob(id, { stage: 'writing the spot', progress: 0.02 });
    script = finishCommercial(await writeScript(plan, (attempt, who) => setJob(id, { stage: `writing the spot: ${who}${attempt > 1 ? `, attempt ${attempt}` : ''}` })), brand, { briefText: plan.request, allowedProps: plan.allowedProps });
  }
  setJob(id, { script: script.shots.map((s, i) => `${i + 1}. ${s.say}`).join('\n'), title: script.title, stage: 'voicing', progress: 0.06 });
  // voice first, then fit the script to the voice actually used (commercial-fit.js): a little faster (≤ 1.08×), or a
  // line shortened (the pool, else rules) and voiced again, until the lines, natural gaps and a 1.5 s end card fit;
  // the 15 s cut-down is planned here too, before a frame is drawn
  const t0v = now(), engines = new Set(), voices = new Set();
  const voiceLine = async (text, i, attempt) => {
    if (cancelled.has(id)) throw new Error('cancelled');
    setJob(id, { stage: attempt ? `voicing line ${i + 1} again, shorter (fit round ${attempt})` : `voicing line ${i + 1} of ${script.shots.length}`, progress: 0.06 + 0.2 * Math.min(1, i / script.shots.length) });
    return voiceOne(text, join(dir, `line-${String(i + 1).padStart(2, '0')}${attempt ? `-r${attempt}` : ''}.wav`), picked, engines, voices);
  };
  const supplied = Array.isArray(opts.scenes) && opts.scenes.length > 0, allowChanges = c.allowLineChanges === true;
  const fitted = await fitVoicedLines({ shots: script.shots, voiceLine, seconds: plan.seconds, cutSeconds: c.cutSeconds, workDir: dir, rewrite: poolShorten, protect: [brand?.name].filter(Boolean), lockLines: supplied && !allowChanges });
  if (!fitted.ok && fitted.locked) throw new Error(`needs review: ${fitted.fit.reason}. Nothing was changed or drawn; shorten the longest lines, or set commercial.allowLineChanges to let the writer shorten them and list each change`);
  if (!fitted.ok) throw new Error(`the script could not be fitted to ${plan.seconds} s in the voice used (${fitted.fit.reason}); nothing was drawn`);
  const shots = fitted.shots, lineWavs = fitted.lineWavs, synthSeconds = +((now() - t0v) / 1000).toFixed(1);
  const lineChanges = supplied ? lineReview(opts.scenes, shots, { allow: true }).changes : [];   // approved ones only reach here: each is listed
  writeFileSync(join(dir, 'shots.json'), JSON.stringify({ title: script.title, shots, rules: script.rules, fixes: script.fixes, fit: fitted.fit, ...(supplied ? { suppliedLines: opts.scenes.map(x => x.say), lineChanges } : {}) }, null, 1), 'utf8');
  setJob(id, { script: shots.map((s, i) => `${i + 1}. ${s.say}`).join('\n') });
  const r = await makeCommercial({ title: script.title, shots, lineWavs, seconds: plan.seconds, shapes: c.shapes || SHAPES, outDir, music: c.music ? join(MUSIC_DIR, c.music) : null, song: c.song ? { ...c.song, instrumental: c.song.instrumental ? join(MUSIC_DIR, c.song.instrumental) : null } : null, brand, cutSeconds: c.cutSeconds,
    briefText: plan.request, generatedShot: c.generatedShot ? { ...c.generatedShot } : null,
    onProgress: (stage, p) => setJob(id, { stage, progress: 0.28 + 0.7 * p }), isCancelled: () => cancelled.has(id) });
  r.fit = fitted.fit;
  if (lineChanges.length) r.notes = [...(r.notes || []), `Warning: ${lineChanges.length} supplied line${lineChanges.length === 1 ? ' was' : 's were'} changed (allowLineChanges): ${lineReview(opts.scenes, shots, { allow: true }).message}.`];
  const voiced = [...engines].join('+') || 'none';
  const lineage = { job: id, request: plan.request, plan, method: 'commercial: brief, rules (props only from the brief and brand kit), voice, fitted to the voiced length, music bed ducked under it, three shapes, captions, cut-down, measured', script: { title: script.title, shots, fixes: script.fixes, writtenBy: script.writtenBy, product: script.product || null }, voice: { engine: voiced, voices: [...voices], chosen: picked, synthSeconds }, fit: fitted.fit, result: r, madeAt: new Date().toISOString() };
  writeFileSync(join(dir, 'lineage.json'), JSON.stringify(lineage, null, 2), 'utf8');
  // the review screen also shows the brand kit and product used, and the end-card overlap check per shape
  writePackageManifest(outDir, { ...commercialManifest(r, { title: script.title, job: id, fit: fitted.fit }), brand: r.brand || null, product: r.product || null, endCard: r.endCard || null });
  if (!r.ok) throw new Error(`the commercial was made but failed its checks and was not added to the library (${r.problems.slice(0, 4).join('; ')}); it is kept for inspection in ${outDir}`);
  const files = {};
  for (const [shape, s] of Object.entries(r.shapes)) {
    const name = mediaName('mp4'); copyFileSync(join(outDir, s.file), join(VIDEO_DIR, name)); files[shape] = name;
    noteMedia(name, 'create', [plan.request, { style: COMMERCIAL_STYLE, format: shape, seconds: s.seconds, title: script.title, voice: voiced, job: id, renderer: 'chandra flat renderer (commercial)' }], { source: 'creation' });
  }
  const cuts = {};
  for (const [shape, s] of Object.entries(r.cutdown?.shapes || {})) {
    const name = mediaName('mp4'); copyFileSync(join(outDir, s.file), join(VIDEO_DIR, name)); cuts[shape] = name;
    noteMedia(name, 'create', [plan.request, { style: COMMERCIAL_STYLE, format: shape, seconds: s.seconds, cutdown: true, title: script.title, job: id, renderer: 'chandra flat renderer (commercial cut-down)' }], { source: 'creation' });
  }
  const main = files[plan.format] || files['16:9'];
  return { kind: 'video', file: main, url: `/api/hermes/artifacts/media?kind=video&id=${main}`, title: script.title, seconds: r.seconds, files, cutdowns: cuts, captions: { ...r.captions, folder: outDir, cutdown: r.cutdown?.captions || null },
    cutdownOk: r.cutdownOk, cutdownProblems: r.cutdownProblems, ...(supplied ? { lineChanges } : {}), fit: { tempo: fitted.fit.tempo, rounds: fitted.fit.rounds.length, words: fitted.fit.words, cut: fitted.fit.cut },
    music: r.music, soundtrack: r.soundtrack, product: r.product, voice: voiced, folder: dir, package: `/api/studio/create/${id}/package`, renderedOn: 'this PC (CPU)' };
}

/**
 * A look studio.create does not draw but another tool makes: the tool to call instead, in words an agent can act on.
 * null when nothing else makes it (then the refusal is the answer).
 */
export function betterToolFor(style, request = '') {
  const s = String(style || '').toLowerCase(), r = String(request || '').toLowerCase();
  if (s === '3d') {
    if (/\b(world|city|town|place|map|landscape|island|terrain|street|open[\s-]world|walk)/.test(r)) return 'call world.create with the request — it builds a walkable 3-D world or city page';
    return 'call looks.avatar for a 3-D character or object (a model you can turn), or world.create for a walkable 3-D place';
  }
  if (s === 'song') return 'call music.create with the request — it writes and sings a song on the local music model';
  if (s === 'music video') return 'make the song with music.create first (with lyrics), then call studio.create again with the same request and `song` set to the music job id — it makes a lyric video of that song';
  if (s === 'photoreal') return 'call looks.short_film (a realistic film from storyboard stills) or looks.generate (one realistic picture)';
  if (s === 'anime') return 'call looks.generate with the request — it paints anime pictures with the anime recipes; looks.short_film makes a film from such stills';
  if (s === 'talking avatar') return 'call looks.avatar for the character, then looks.motion to bring it to life';
  return null;
}

export async function createFromRequest({ request, kind, style, seconds, format, palette, voice, backdrops, image, scenes, cast, title, episode = null, facts = null, series = null, citations = true, source = 'api', agentId = null, lengthAsked = null, song = null, commercial = null } = {}) {
  const text = clip(request, 1500).replace(/\s+/g, ' ').trim();
  if (text.length < 3) throw Object.assign(new Error('request is required: say what to make'), { status: 400 });
  // a commercial package (commercial.js): the brief is the request; one job makes every shape, the cut-downs and captions
  if (commercial || String(style || '').toLowerCase() === COMMERCIAL_STYLE) return queueCommercial({ text, seconds: seconds || askedFromText(text) || 30, format, commercial: commercial || {}, scenes, title, source, agentId });
  const S = requireSeries(series);   // a series id that does not exist is refused here, with the ones that do
  let plan = planCreation(text, { kind: image ? 'still' : kind, style, seconds, format, palette, voice, backdrops });
  // a release of a song that exists: master + cut-downs (audio and 9:16 video) + lyric video + clearance in one job
  if (song && (String(style || '').toLowerCase() === RELEASE_STYLE || /\brelease\b/i.test(text))) return queueRelease({ text, song, source, agentId });
  // a lyric / music video of a song that exists: the lyric-video maker (lyric-video.js), no studio or card needed
  if (song && (plan.blocked?.style === 'music video' || String(style || '').toLowerCase().replace(/[\s-]/g, '') === 'lyricvideo')) return queueLyricVideo({ text, song, format, source, agentId });
  if (S) plan = { ...plan, series: S.id };
  // a length worked out by an internal loop (a reel sized to its lessons, an act's share of an episode) is a guide, not a promise
  { const la = typeof lengthAsked === 'boolean' ? lengthAsked : ['dream-reel', 'episode'].includes(source) ? false : null; if (la != null) plan = { ...plan, lengthAsked: la }; }
  if (plan.blocked) return { accepted: false, reason: plan.blocked.reason, message: describePlan(plan), plan, summary: describePlan(plan) };
  // an act of an episode (episode-builder.js): the writer is told which act, its beat and how the story stands
  if (episode) {
    if (!isVector(plan.style)) return { accepted: false, reason: 'episode_needs_vector_look', message: 'Episodes are made in the flat or stick look.', plan, summary: describePlan(plan) };
    plan = { ...plan, episode };
  }
  // facts the caller already has (a Kolibri lesson, kolibri-lessons.js): used instead of a Wikipedia lookup
  if (facts && String(facts.text || '').trim()) {
    if (!isVector(plan.style) && plan.style !== 'explainer') return { accepted: false, reason: 'facts_need_vector_look', message: 'Supplied facts are used by the flat, stick and explainer looks only.', plan, summary: describePlan(plan) };
    plan = { ...plan, suppliedFacts: { text: clip(String(facts.text).trim(), 6000), source: clip(facts.source || 'supplied by the caller', 160), url: facts.url ? clip(facts.url, 400) : null } };
  }
  if (plan.kind) plan = settleKind(plan, plan.kind);
  if (image && plan.kind !== 'page' && !PIXEL_STYLES.includes(plan.style)) return { accepted: false, reason: 'image_needs_pixel_look', message: 'Turning a picture into pixel art needs the 8-bit or 2-bit look.', plan, summary: describePlan(plan) };
  if (plan.kind !== 'page' && (plan.kind !== 'still' || plan.style === 'comic')) {
    const ready = await studioReadiness();
    if (!ready.ready) return { accepted: false, reason: 'studio_not_ready', message: `The video studio cannot run here: ${ready.problems.join('; ')}`, plan, summary: describePlan(plan) };
  }
  const open = db.prepare(`SELECT id, status FROM creation_jobs WHERE request = ? AND style = ? AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1`).get(text, plan.style);
  if (open) return { accepted: true, duplicateOf: open.id, id: open.id, status: open.status, plan, summary: describePlan(plan), message: 'The same request is already being made.' };
  if (source === 'agent') {
    try { assertCardBudget(); } catch (e) { return { accepted: false, reason: 'card_budget', message: e.message, plan, summary: describePlan(plan) }; }
    const recent = db.prepare(`SELECT id, status FROM creation_jobs WHERE request = ? AND style = ? AND status = 'completed' AND created_at > ? ORDER BY created_at DESC LIMIT 1`).get(text, plan.style, now() - 86_400_000);
    if (recent) return { accepted: true, duplicateOf: recent.id, id: recent.id, status: recent.status, plan, summary: describePlan(plan), message: 'This exact request was already made in the last 24 hours; see that job.' };
    const today = db.prepare(`SELECT COUNT(*) n FROM creation_jobs WHERE source = 'agent' AND created_at > ?`).get(now() - 86_400_000).n;
    if (MAX_AGENT_JOBS_PER_DAY > 0 && today >= MAX_AGENT_JOBS_PER_DAY) return { accepted: false, reason: 'daily_cap', message: `Agents have started ${today} creations in 24 hours (cap ${MAX_AGENT_JOBS_PER_DAY}).`, plan, summary: describePlan(plan) };
  }
  const queued = db.prepare(`SELECT COUNT(*) n FROM creation_jobs WHERE status = 'queued'`).get().n;
  if (queued >= MAX_QUEUED) return { accepted: false, reason: 'queue_full', message: `${queued} creations are already waiting.`, plan, summary: describePlan(plan) };

  const id = `make-${randomUUID().slice(0, 10)}`;
  db.prepare(`INSERT INTO creation_jobs (id, request, kind, style, status, stage, plan, source, agent_id, created_at) VALUES (?, ?, ?, ?, 'queued', 'queued', ?, ?, ?, ?)`)
    .run(id, text, plan.kind, plan.style, JSON.stringify(plan), source, agentId, now());
  const opts = { image: image || null, scenes: Array.isArray(scenes) ? scenes.slice(0, 30) : null, cast: Array.isArray(cast) ? cast.slice(0, 2) : null, title: title ? clip(title, 60) : null, citations: citations !== false };
  tail = tail.then(() => withOrigin({ via: id }, () => runJob(id, opts))).catch(e => console.error('[creation] queue:', e.message));
  return { accepted: true, id, status: 'queued', plan, summary: describePlan(plan) };
}

export function getCreation(id) { return rowOut(db.prepare(`SELECT * FROM creation_jobs WHERE id = ?`).get(String(id))); }

export function listCreations(limit = 20) {
  return db.prepare(`SELECT * FROM creation_jobs ORDER BY created_at DESC LIMIT ?`).all(Math.min(100, Math.max(1, parseInt(limit, 10) || 20))).map(r => ({ ...rowOut(r), script: undefined }));
}

export function cancelCreation(id) {
  const row = db.prepare(`SELECT id, status FROM creation_jobs WHERE id = ?`).get(String(id));
  if (!row) return { cancelled: false, reason: 'not_found' };
  if (row.status === 'queued') { setJob(row.id, { status: 'cancelled', error: 'cancelled', completed_at: now() }); return { cancelled: true, was: 'queued' }; }
  if (row.status === 'running' && currentId === row.id) { cancelled.add(row.id); try { child?.kill(); } catch (e) { console.error('[creation] cancel:', e.message); } return { cancelled: true, was: 'running' }; }
  return { cancelled: false, reason: `job is ${row.status}` };
}

export async function creationStatus() {
  const ready = await studioReadiness();
  let counts = {}, timing = null;
  try {
    for (const r of db.prepare(`SELECT status, COUNT(*) n FROM creation_jobs GROUP BY status`).all()) counts[r.status] = r.n;
    timing = db.prepare(`SELECT kind, COUNT(*) n, ROUND(AVG(seconds), 1) avgSeconds FROM creation_jobs WHERE status = 'completed' GROUP BY kind`).all();
  } catch (e) { console.error('[creation] status:', e.message); }
  return {
    wired: { styles: WIRED_STYLES, kinds: ['video', 'still'], looks: STYLES, videoFormats: ['16:9'], vectorVideoFormats: ['16:9', '9:16', '1:1'], stillFormats: ['16:9', '9:16', '1:1'] },
    writers: [...WRITERS, LOCAL_WRITER].map(w => w.label), coders: [...CODERS.map(w => w.label), `${LOCAL_CODER_MODEL} on this PC`], workers: await workersStatus(), studio: ready, voices: VOICES, voiceStudio: { ...(await pickVoiceEngine()), url: VOICESTUDIO.url || null, routeClass: VOICESTUDIO.routeClass || null, voices: slotVoices() }, ttsEngine: TTS_ENGINE || 'cascade (edge-tts online first, then offline SAPI)', running: currentId, counts, timing, agentCapPerDay: MAX_AGENT_JOBS_PER_DAY, jobs: listCreations(8),
  };
}

// ── fleet tools ──────────────────────────────────────────────────────────────────────────────────────

export function createMakeTools() {
  return [
    {
      name: 'studio.create', group: 'studio', risk: 'safe', ownsReply: true,
      description: 'Make something from a plain sentence and save it to the library: a web page or small web app (one self-contained file, opened in a real browser to check it runs), or a picture or a short film — animation, 8-bit or 2-bit pixel art, a flat cartoon, a comic strip (pages and a film of them), a narrated explainer video, a flat vector animation in the Kurzgesagt manner or a narrated cartoon story short with a recurring cast (say "flat" or "story short"; vertical for phones if asked), a still image, a movie, a short with dialogue. Pass the user\'s own words as `request`; the kind (still or video), look, length and shape are read from the sentence, so do not ask the user to choose a category. Runs on this machine, no paid service. Returns a job id at once; the finished file appears on the home screen shelf. Check progress with studio.create_status. When the user asks for a web page, an app, a game or anything else to build, call this tool — never paste code into the chat as the result: pasted code is not saved, not checked, and is not in the library. If this tool refuses, tell the user exactly what it said; do not ask them to pick a look unless they asked for a picture or a film.',
      parameters: { type: 'object', required: ['request'], properties: {
        request: { type: 'string', description: 'what to make, in the user\'s words, e.g. "a 40 second 8-bit short about a robot who finds a lighthouse"' },
        kind: { type: 'string', description: 'optional: "page", "still" or "video" (only if the user said so explicitly)' },
        style: { type: 'string', description: 'optional: "8bit", "2bit", "cartoon", "comic", "explainer" or "flat" (only if the user named the look), or "commercial" for an advert package (three shapes, a 15 s cut-down, captions, music under the voice, in one job)' },
        seconds: { type: 'integer', description: 'optional video length in seconds (8-180)' },
        image: { type: 'string', description: 'optional: file name of a picture already in data/media to turn into pixel art instead of generating one' },
        series: { type: 'string', description: 'optional: a series bible id (series.list) — its look is painted into the backdrops and the finished film is colour-graded to it' },
        song: { type: 'string', description: 'optional: a finished music job id (music.create) — with a lyric or music video request, makes a lyric video of that song (16:9 and 9:16); with style "release" (or a request that says release) the whole release in one job: master, the lossless original, 15/30 s cut-downs as audio and 9:16 videos, lyric video, signed clearance' },
        brand: { type: 'string', description: 'optional, commercial: the brand name' },
        logo: { type: 'string', description: 'optional, commercial (style "commercial"): file name of the brand logo or product picture in data/media — shown on the end card and wherever the brief says "logo"' },
        music: { type: 'string', description: 'optional, commercial: a finished music job id or a file in data/music to cut under the voice (default: a bed synthesised on this PC)' },
        product: { type: 'string', description: 'optional, commercial: file name of a product picture in data/media (a PNG with transparency, or a pack shot on a plain background, removed on the CPU) — shown standing on the hero shot and the end card' },
      } },
      execute: async ({ args = {} } = {}, ctx = {}) => {
        try {
          // a film a person asked for (home screen, chat) is theirs: not counted against the agents' own daily cap
          const r = await createFromRequest({ request: args.request, kind: args.kind, style: args.style, seconds: args.seconds, image: args.image, series: args.series, song: args.song, commercial: args.style === 'commercial' || args.logo || args.music || args.product ? { logo: args.logo, music: args.music, brand: args.brand, product: args.product } : null, source: requesterOf() === 'person' ? 'person' : 'agent', agentId: ctx?.agent?.id || ctx?.agentId || null });
          // A look this tool does not draw, but another tool makes: return a correctable error, NOT an owned reply, so the
          // agent can call the right tool. Measured 2026-12-06: a pasted paper about "an interactive 3D open world" made the
          // agent call studio.create, whose owned refusal ("3D is not wired") ended the run — world.create builds exactly that.
          const instead = r.reason === 'style_not_wired' ? betterToolFor(r.plan?.blocked?.style || args.style, args.request) : null;
          if (!r.accepted && instead) return { accepted: false, reason: r.reason, message: r.message, useInstead: instead, next: `Do not tell the person this is impossible: ${instead}` };
          if (!r.accepted) return { accepted: false, reason: r.reason, message: r.message, replyToUser: `I did not start anything. ${r.message}` };
          const what = r.plan.kind === 'page' ? 'a web page' : r.plan.kind === 'still' ? (r.plan.style === 'comic' ? 'comic pages' : `a ${r.plan.style} still`) : r.plan.kind === 'video' ? `a ${r.plan.style} film` : `something in the ${r.plan.style} look`;
          const where = r.plan.kind === 'page' ? 'under Sites' : r.plan.kind === 'still' ? 'under Images' : 'under Video';
          const wait = r.plan.kind === 'page' ? 'a few minutes' : r.plan.kind === 'still' && r.plan.style !== 'comic' ? 'about two minutes' : r.plan.style === 'explainer' ? 'around ten minutes' : 'a few minutes';
          const replyToUser = r.duplicateOf
            ? `${r.message} It is job ${r.id}, currently ${r.status}.`
            : `I have started ${what}. Here is how I read your request: ${r.summary}.\n\nIt is not finished yet. It takes ${wait}, and it will appear in the library on this screen ("Made here", ${where}) when it is done` +
              (r.plan.kind === 'page' ? ' — but only if it runs without errors when opened in a real browser. If it never passes that check, nothing is added and the job will say what went wrong.' : '.') + ` Job ${r.id}.`;
          return { accepted: true, jobId: r.id, status: r.status, willMake: r.summary, replyToUser };
        } catch (e) { return { error: clip(e.message, 300) }; }
      },
    },
    {
      name: 'studio.create_status', group: 'studio', risk: 'safe',
      description: 'Progress and result of creations started with studio.create: stage, percent, and the finished file. Pass `id` for one job, or nothing for the most recent few.',
      parameters: { type: 'object', properties: { id: { type: 'string', description: 'job id returned by studio.create' } } },
      execute: async ({ args = {} } = {}) => {
        try {
          const brief = j => j && ({ id: j.id, request: clip(j.request, 140), kind: j.kind, style: j.style, status: j.status, stage: j.stage, percent: Math.round((j.progress || 0) * 100), title: j.title, error: j.error, output: j.output });
          if (args.id) { const j = getCreation(args.id); return j ? brief(j) : { error: 'no such job' }; }
          return { jobs: listCreations(5).map(brief) };
        } catch (e) { return { error: clip(e.message, 300) }; }
      },
    },
  ];
}

// ── routes ───────────────────────────────────────────────────────────────────────────────────────────

export function installMakeRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  installWorkerRoutes(app);
  installVideoStudioRoutes(app);   // OhGee's fraymus-video-studio on FRAYMUS-HOME, as shared tools (video-studio-bridge.js)
  installSeriesRoutes(app);        // series bibles: one show's look from references, pasted into every prompt (series.js)
  installLooksRoutes(app);         // looks: convert pictures and video, camera moves, style-recipe generation (looks/)
  installCartoonRoutes(app);       // cartoon show: style refs, sheets, scene stills, episodes (cartoon/)
  installPackageRoutes(app);       // review, approve and zip a commercial or song-release package (creation-package.js)
  app.get('/api/studio/create', route(async (req, res) => res.json(await creationStatus())));
  app.post('/api/studio/create/plan', route((req, res) => {
    const b = req.body || {};
    let plan = planCreation(b.request, { kind: b.kind, style: b.style, seconds: b.seconds, format: b.format, palette: b.palette, voice: b.voice });
    if (plan.kind && !plan.blocked) plan = settleKind(plan, plan.kind);
    res.json({ plan, summary: describePlan(plan) });
  }));
  app.post('/api/studio/create/voice/:id', route(async (req, res) => {
    const text = clip(req.body?.text, 2000).trim();
    if (!text) return res.status(400).json({ error: 'text is required' });
    try { const wav = await speakLine(req.params.id, text); res.type('audio/wav').send(wav); }
    catch (e) { res.status(e.status || 502).json({ error: clip(e.message, 300) }); }
  }));
  app.post('/api/studio/create', route(async (req, res) => {
    const b = req.body || {};
    try {
      const r = await createFromRequest({ request: b.request, kind: b.kind, style: b.style, seconds: b.seconds, format: b.format, palette: b.palette, voice: b.voice, backdrops: b.backdrops, image: b.image, scenes: b.scenes, cast: b.cast, title: b.title, series: b.series, citations: b.citations, facts: b.facts, song: b.song, commercial: b.commercial && typeof b.commercial === 'object' ? b.commercial : null, source: 'api' });
      res.status(r.accepted ? 202 : r.reason === 'queue_full' ? 429 : 422).json(r);
    } catch (e) { if (e.status === 400 || e.status === 404) return res.status(e.status).json({ error: e.message }); throw e; }
  }));
  // before :id — otherwise "jobs" is treated as a job id
  app.get('/api/studio/create/jobs', route((req, res) => {
    res.json({ jobs: listCreations(jobsListLimit(req.query.limit)) });
  }));
  app.post('/api/studio/create/:id/cancel', route((req, res) => res.json(cancelCreation(req.params.id))));
  app.get('/api/studio/create/:id', route((req, res) => { const j = getCreation(req.params.id); if (!j) return res.status(404).json({ error: 'no such job' }); res.json(j); }));
}

// for tests: choosing the film voice and speaking one line through VoiceStudio
export { pickVoiceEngine as _pickVoiceEngine, speakVS as _speakVS };

// Shared with the cartoon-show episodes: one line in a VoiceStudio voice, charged to the card ledger.
export { speakWithVoiceStudio };
