/**
 * Word timings for a lyric video, heard on the VOCAL STEM (R9 audit 2026-12-08, Vanta gap 3): the release's lyric video
 * was timed from the music job's Whisper segments — heard on the full mix, segment level only (a near-uniform 4.6 s
 * grid, no word times) — and the same transcript both placed the captions and scored them.
 *
 * Here Whisper (openai/whisper-large-v3-turbo through Hugging Face transformers, `return_timestamps='word'`: word times
 * from the decoder's cross-attention, aligned by dynamic time warping) listens to the Demucs vocal stem only, on the
 * CPU, offline, in a Python that already has the model cached. The words come back as segments (one per sung phrase:
 * a new segment at a pause ≥ PHRASE_GAP s) carrying `words: [{ word, start, end }]`, the shape lyric-video.js
 * heardWords reads. The lyric video's hard sync gate does NOT use these times: it is lyric-video.js vocalSync (vocal-stem
 * energy against the caption times), so the timing and its proof come from different measurements.
 *
 * Safety: Python is run with execFile and an argument array (never a shell), in isolated mode (-I), with a minimal
 * environment and Hugging Face offline (HF_HUB_OFFLINE=1: no download, ever). The audio path is an argument; the
 * script is our constant.
 * Config: CHANDRA_WHISPER_PY (a Python with transformers + torch; default C:/Python3/python.exe on Windows),
 * CHANDRA_WHISPER_MODEL (default openai/whisper-large-v3-turbo; a Hub id in the local cache or a folder),
 * CHANDRA_WHISPER_HF_HOME (the cache; default the user's ~/.cache/huggingface), CHANDRA_WHISPER_THREADS (default 8).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';

/** A pause this long (s) between two heard words starts a new phrase (segment). */
export const PHRASE_GAP = 0.6;
/** A phrase longer than this many words is split. */
export const PHRASE_MAX_WORDS = 14;

export function whisperConfig(env = process.env) {
  const python = env.CHANDRA_WHISPER_PY || (process.platform === 'win32' ? 'C:/Python3/python.exe' : '/usr/bin/python3');
  const model = env.CHANDRA_WHISPER_MODEL || 'openai/whisper-large-v3-turbo';
  const threads = Math.max(1, Math.min(32, Number(env.CHANDRA_WHISPER_THREADS) || 8));
  return { python, model, hfHome: env.CHANDRA_WHISPER_HF_HOME || join(homedir(), '.cache', 'huggingface'), threads };
}

const CODE = `
import sys, json, subprocess
import numpy as np
raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', sys.argv[1], '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], capture_output=True).stdout
a = np.frombuffer(raw, dtype=np.float32).copy()
import torch
torch.set_num_threads(int(sys.argv[3]))
from transformers import pipeline
p = pipeline('automatic-speech-recognition', model=sys.argv[2], device='cpu', chunk_length_s=30)
r = p(a, return_timestamps='word', generate_kwargs={'language': 'en', 'task': 'transcribe'})
out = []
for c in r.get('chunks') or []:
    s, e = c.get('timestamp') or (None, None)
    if s is None: continue
    out.append({'word': c.get('text', '').strip(), 'start': round(float(s), 3), 'end': round(float(e if e is not None else s + 0.3), 3)})
print(json.dumps(out))
`;

function pyEnv(cfg) {
  const keep = ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'];
  const env = {}; for (const k of keep) if (process.env[k] != null) env[k] = process.env[k];
  return { ...env, HF_HOME: cfg.hfHome, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', PYTHONIOENCODING: 'utf-8', CUDA_VISIBLE_DEVICES: '' };
}

/**
 * Heard words → phrases (segments with their words): a new phrase at a pause ≥ PHRASE_GAP or after PHRASE_MAX_WORDS.
 * Words with no letters are dropped; times are made monotonic and each word at least 0.05 s long. Pure.
 */
export function phrasesOf(words, { gap = PHRASE_GAP, maxWords = PHRASE_MAX_WORDS } = {}) {
  // Whisper's long-form chunking can emit a garbage run (R9 real run, "Paper Satellites" at 87.7 s: six zero-length
  // words stamped 117.52 s, then the 80–87 s chunk transcribed AGAIN): words with no length or no end are dropped, and
  // the rest are put in time order and every word that starts before the last kept word ended (a re-transcribed
  // overlap) is dropped, so a stray word stamped far ahead cannot swallow the stretch transcribed after it
  const valid = [];
  for (const [i, w] of (words || []).entries()) {
    const s = Number(w?.start), e = w?.end == null ? NaN : Number(w.end);
    if (!/[a-z0-9]/i.test(String(w?.word || '')) || !Number.isFinite(s) || !Number.isFinite(e) || e - s < 0.02) continue;
    valid.push({ w, s, e, i });
  }
  valid.sort((a, b) => a.s - b.s || a.i - b.i);
  const ws = [];
  for (const { w, s, e } of valid) {
    const last = ws[ws.length - 1];
    if (last && s < last.end - 0.05) continue;
    ws.push({ word: String(w.word).trim(), start: last ? Math.max(s, last.start) : s, end: Math.max(s + 0.05, e) });
  }
  const out = []; let cur = null;
  for (const w of ws) {
    if (!cur || w.start - cur.end >= gap || cur.words.length >= maxWords) { cur = { start: w.start, end: w.end, words: [] }; out.push(cur); }
    cur.words.push(w); cur.end = Math.max(cur.end, w.end);
  }
  return out.map(p => ({ start: +p.start.toFixed(3), end: +p.end.toFixed(3), text: p.words.map(w => w.word).join(' '), words: p.words }));
}

/**
 * Whisper word times on an audio file: a vocal stem, or (content engine) a spoken voice note; `heardOn` names it in
 * every reason and result. Resolves { ok: true, segments, words, seconds, model } or
 * { ok: false, reason }; never throws. `run`: a test hook replacing the Python call (resolves the words JSON array).
 */
export async function vocalWordTimes(audio, { cfg = whisperConfig(), timeoutMs = 20 * 60_000, run = null, heardOn = 'vocal stem' } = {}) {
  const t0 = Date.now();
  try {
    if (!audio || !existsSync(audio)) return { ok: false, reason: `the ${heardOn} is not on disk` };
    let words;
    if (run) words = await run(audio, cfg);
    else {
      if (!isAbsolute(cfg.python) || !existsSync(cfg.python)) return { ok: false, reason: `no Python for Whisper word timing at ${cfg.python} (set CHANDRA_WHISPER_PY)` };
      const stdout = await new Promise((res, rej) => execFile(cfg.python, ['-I', '-c', CODE, audio, cfg.model, String(cfg.threads)], { windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: pyEnv(cfg) },
        (err, out, errOut) => (err ? rej(new Error(String(errOut || err.message).trim().split('\n').slice(-1)[0].slice(0, 300))) : res(String(out)))));
      words = JSON.parse(stdout.trim().split('\n').pop());
    }
    if (!Array.isArray(words) || !words.length) return { ok: false, reason: `Whisper heard no words on the ${heardOn}` };
    const segments = phrasesOf(words);
    return { ok: true, segments, words: segments.reduce((n, s) => n + s.words.length, 0), seconds: +((Date.now() - t0) / 1000).toFixed(1), model: cfg.model, heardOn };
  } catch (e) { return { ok: false, reason: `Whisper word timing failed: ${String(e.message).slice(0, 300)}` }; }
}
