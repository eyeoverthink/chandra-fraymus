/**
 * Song release — one call turns a finished song into everything a label posts: the master (24-bit WAV, MP3, AAC at
 * −14 LUFS under the true-peak ceiling), the lossless file the song was generated as (kept, never discarded), 15 s and
 * 30 s cut-downs as audio AND as 9:16 videos (the cut's own mastered audio under a cover card with a live waveform),
 * the lyric video in both shapes (for a sung song), and a signed clearance over every file. Every file is measured
 * (length, integrated LUFS, true peak) and listed in the package manifest the review screen reads.
 *
 * Why (R4 audit 2026-12-07, client 6 D1/D2): the master, the cuts, the lyric video and the clearance were separate
 * calls, the cuts were audio only, and the song's lossless source was not kept beside the MP3.
 * CPU only: ffmpeg and @napi-rs/canvas; no model, no graphics card. With `stems: true` (R6, client 6 gap 1) the master
 * is also split into vocals / drums / bass / other and an instrumental by Demucs (stems.js) — a local model, still CPU.
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { analyseFile, masterSong, getSong } from './music.js';
import { makeCutdowns, CUTDOWN_LENGTHS } from './cutdown.js';
import { renderLyricVideo, lyricSections, SYNC_MIN } from './lyric-video.js';
import { buildClearance, verifyClearance } from './clearance.js';
import { measureFileLoudness } from './loudness.js';
import { probeMedia } from './conform.js';
import { splitStems, demucsConfig } from './stems.js';
import { vocalWordTimes } from './word-times.js';

/** A release's base name as a plain file stem (stems.js takes only [a-z0-9-]). Pure. */
const safeBase = b => String(b || 'release').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'release';

const ff = args => new Promise((res, rej) => {
  const p = spawn('ffmpeg', ['-hide_banner', '-nostats', '-y', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-2000); }); p.on('error', rej);
  p.on('close', c => (c === 0 ? res() : rej(new Error(`ffmpeg exited ${c}: ${err.trim().slice(-300)}`))));
});
const LOSSLESS = /\.(flac|wav)$/i;
const brief = m => (m ? { integrated: m.integrated ?? null, truePeak: m.truePeak ?? null, lra: m.lra ?? null } : null);

/** A 1080×1920 cover card: the title large, the artist line and the cut's length, on a two-colour gradient. */
export function coverCard({ title = '', subtitle = '', w = 1080, h = 1920, colors = ['#1b1035', '#7c3aed'] } = {}) {
  const cv = createCanvas(w, h), g = cv.getContext('2d');
  const grad = g.createLinearGradient(0, 0, w, h); grad.addColorStop(0, colors[0]); grad.addColorStop(1, colors[1]);
  g.fillStyle = grad; g.fillRect(0, 0, w, h);
  g.fillStyle = 'rgba(255,255,255,0.08)'; for (let i = 0; i < 6; i++) { g.beginPath(); g.arc(w * (0.15 + 0.17 * i), h * (0.18 + 0.05 * (i % 3)), 60 + 30 * (i % 3), 0, Math.PI * 2); g.fill(); }
  g.textAlign = 'center'; g.fillStyle = '#ffffff';
  let size = 120; g.font = `bold ${size}px sans-serif`;
  while (size > 48 && g.measureText(title).width > w * 0.86) { size -= 6; g.font = `bold ${size}px sans-serif`; }
  g.fillText(title, w / 2, h * 0.36);
  g.font = '52px sans-serif'; g.fillStyle = '#ffd23f'; g.fillText(subtitle, w / 2, h * 0.36 + size * 0.9 + 20);
  return cv.toBuffer('image/png');
}

/** A cut-down as a 9:16 video: the cover card, a waveform of the cut drawn live over its lower third, the cut's own audio (copied, so its loudness is unchanged). */
export async function cutVideo({ audio, cover, out, seconds, fps = 30 }) {
  const graph = `[1:a]aformat=channel_layouts=mono,showwaves=s=1080x420:mode=cline:rate=${fps}:colors=0xffd23f[w];[0:v]scale=1080:1920,format=rgba[bg];[bg][w]overlay=0:1180:format=auto,format=yuv420p[v]`;
  await ff(['-loop', '1', '-framerate', String(fps), '-i', cover, '-i', audio, '-filter_complex', graph, '-map', '[v]', '-map', '1:a:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'copy', '-t', String(seconds), '-movflags', '+faststart', out]);
  return out;
}

/**
 * The whole release from one song.
 * @param source     the best file the song exists as (the generated FLAC/WAV when kept; else its master or MP3)
 * @param song       { id, title, lyrics, instrumental, bpm, seed, segments (Whisper), recall, artist, cover (PNG/JPEG path) }
 * @param wordTimes  (R9) with stems: Whisper word times heard on the vocal stem (word-times.js) time the lyric video;
 *                   `false` turns it off, a function replaces it (tests). The lyric sync gate is then vocal-stem energy
 *                   against the caption times (lyric-video.js vocalSync), which does not reuse those timings.
 * @returns {{ ok, problems, files: [...manifest entries], lossless, master, cuts, lyric, clearance, verify, timings }}
 */
export async function makeSongRelease({ source, song, outDir, base = 'release', lengths = CUTDOWN_LENGTHS, lyricVideo = true, model = { name: 'ace-step-1.5-turbo' }, index = [], onProgress = null, stems = false, minSeconds = null, wordTimes = true }) {
  if (!source || !existsSync(source)) throw new Error('the song file is not on disk');
  mkdirSync(outDir, { recursive: true });
  const work = join(outDir, `.release-${randomUUID().slice(0, 8)}`); mkdirSync(work, { recursive: true });
  const T = {}, time = async (k, f) => { const t = Date.now(); try { return await f(); } finally { T[k] = +((Date.now() - t) / 1000).toFixed(1); } };
  const step = s => onProgress?.(s), problems = [], files = [], checks = [];
  // what Whisper heard sung (R8 audit 2026-12-08, Vanta gap 3: the release never received it, so the lyric video's sync
  // was never checked): the caller's, else the music job's own (check.heard.transcript)
  let segments = Array.isArray(song.segments) && song.segments.length ? song.segments : null;
  if (!segments && song.id) { try { const t = getSong(song.id)?.check?.heard?.transcript; if (Array.isArray(t) && t.length) segments = t; } catch (e) { /* no such job: no transcript */ } }
  try {
    // the lossless file the song was generated as, kept in the package as it came from the model
    let lossless = null;
    if (LOSSLESS.test(source)) { lossless = `${base}-generated${extname(source).toLowerCase()}`; copyFileSync(source, join(outDir, lossless)); }
    step('measuring the song');
    const a = await time('analyse', () => analyseFile(source));
    // a full-length single (R7, Vanta gap 2): a song shorter than `minSeconds` is refused as a reported problem —
    // nothing is mastered or cut, the package says why
    const length = Number(a.musicSeconds ?? a.seconds);
    if (Number(minSeconds) > 0 && !(length >= Number(minSeconds))) {
      const why = `length: the song is ${Number.isFinite(length) ? length.toFixed(1) : '?'} s; a full-length single needs at least ${Number(minSeconds)} s — make it again at 120–180 s (music.create says "single", or seconds 150) or ask for the release without "single"`;
      return { ok: false, refused: true, problems: [why], files: [], notes: [`Refused before mastering: ${why}.`], lossless: null, analysis: { seconds: a.seconds, musicSeconds: a.musicSeconds, tempo: a.tempo }, cuts: [], timings: T };
    }
    step('mastering');
    const master = await time('master', () => masterSong(source, { seconds: a.seconds, musicSeconds: a.musicSeconds ?? a.seconds, outDir, base, workDir: work }));
    if (!master.ok) problems.push(...master.problems.map(p => `master: ${p}`));
    const masterWav = join(outDir, master.files.wav);
    files.push({ name: master.files.wav, kind: 'audio', role: 'master (24-bit WAV)', seconds: +(await probeMedia(masterWav)).seconds.toFixed(3), measured: brief(master.measured.wav) },
      { name: master.files.mp3, kind: 'audio', role: 'master (MP3 320k)', measured: brief(master.measured.mp3) }, { name: master.files.aac, kind: 'audio', role: 'master (AAC 320k)', measured: brief(master.measured.aac) });
    if (lossless) files.push({ name: lossless, kind: 'audio', role: 'as generated (lossless, unmastered)' });
    // the transcript travels with the package (packs put their hook on its chorus; the clearance signs it)
    if (segments && !song.instrumental) {
      const name = `${base}-transcript.json`;
      writeFileSync(join(outDir, name), JSON.stringify({ song: song.id || null, title: song.title || null, heardBy: 'Whisper on the worker (music job check.heard)', segments: segments.map(x => ({ start: +x.start, end: +x.end, text: String(x.text ?? '') })) }, null, 1));
      files.push({ name, kind: 'data', role: 'transcript (what Whisper heard sung)' });
    }
    // stems (asked for: `stems: true`, or { cfg } to name the Demucs install, or { model: 'htdemucs_6s', shifts } for
    // six stems — R9, Vanta gap 2: vocals, drums, bass, guitar, piano, other): the stems and the instrumental, split from the master by Demucs on the CPU, null-tested against it and measured (stems.js)
    let stemsOut = null; const notesExtra = [];
    if (stems) {
      step('stems');
      try {
        stemsOut = await time('stems', () => splitStems({ input: masterWav, packageDir: outDir, base: safeBase(base), ...(stems?.cfg || stems?.model || Number.isInteger(stems?.shifts) ? { cfg: { ...(stems.cfg || demucsConfig()), ...(stems.model ? { model: stems.model } : {}), ...(Number.isInteger(stems.shifts) ? { shifts: stems.shifts } : {}) } } : {}), onProgress: step }));
        problems.push(...stemsOut.problems);
        // Demucs's own sum missing the master by more than the gate is a warning, not a failed release: 'other' is then
        // the labelled fallback (mix − vocals − drums − bass) and the review screen shows the raw residual
        notesExtra.push(...(stemsOut.warnings || []).map(w => `Warning: ${w}.`));
        for (const f of stemsOut.files) files.push({ name: f.name, kind: 'audio', role: f.stem === 'instrumental' ? 'instrumental (all but the vocals, 32-bit float WAV)' : f.fallback ? `stem: ${f.stem} (FALLBACK: ${f.fallback}; 32-bit float WAV)` : `stem: ${f.stem} (32-bit float WAV)`, stem: f.stem, ...(f.fallback ? { fallback: f.fallback } : {}), seconds: f.seconds, measured: brief(f.measured) });
      } catch (e) { problems.push(`stems: ${e.message}`); }
    }
    step('cut-downs');
    const cuts = await time('cutdowns', () => makeCutdowns(masterWav, outDir, { bpm: song.bpm || null, base, lengths }));
    for (const c of cuts.cuts) {
      if (!c.ok) problems.push(`${c.seconds} s cut: ${c.problems.join('; ')}`);
      files.push({ name: c.files.wav, kind: 'audio', role: `${c.seconds} s cut (WAV)`, seconds: c.lengths.wav, measured: brief(c.loudness.wav), cutdown: true },
        { name: c.files.aac, kind: 'audio', role: `${c.seconds} s cut (AAC)`, seconds: c.lengths.aac, measured: brief(c.loudness.aac), cutdown: true });
    }
    // each cut as a 9:16 video for the platforms that take video only
    step('cut-down videos');
    await time('cutVideos', async () => {
      for (const c of cuts.cuts) {
        const cover = join(work, `cover-${c.seconds}.png`); writeFileSync(cover, coverCard({ title: song.title || 'Untitled', subtitle: `${song.artist ? `${song.artist} · ` : ''}${c.seconds} s` }));
        const name = `${base}-${c.seconds}s-9x16.mp4`, out = join(outDir, name);
        await cutVideo({ audio: join(outDir, c.files.aac), cover, out, seconds: c.seconds });
        const [p, m] = [await probeMedia(out), await measureFileLoudness(out)];
        if (Math.abs(p.seconds - c.seconds) > 0.05) problems.push(`${name}: ${p.seconds.toFixed(3)} s on disk, not ${c.seconds}`);
        files.push({ name, kind: 'video', role: `${c.seconds} s cut-down video`, shape: '9:16', seconds: +p.seconds.toFixed(3), measured: brief(m), cutdown: true });
      }
    });
    // the lyric video of a sung song, both shapes, on the master's AAC
    let lyric = null;
    if (lyricVideo && !song.instrumental && lyricSections(song.lyrics).length) {
      step('lyric video');
      // R9 (Vanta gap 3): with a vocal stem, the words are timed by Whisper on the stem (not the full mix), and the
      // sync is proved against the stem's own energy
      const vocalStem = stemsOut?.files?.find(x => x.stem === 'vocals') ? join(outDir, stemsOut.files.find(x => x.stem === 'vocals').name) : null;
      let lyricSegments = segments, wordInfo = null;
      if (vocalStem && wordTimes !== false) {
        step('word times on the vocal stem');
        wordInfo = await time('words', () => (typeof wordTimes === 'function' ? wordTimes(vocalStem) : vocalWordTimes(vocalStem)));
        if (wordInfo?.ok) {
          lyricSegments = wordInfo.segments;
          const name = `${base}-words.json`;
          writeFileSync(join(outDir, name), JSON.stringify({ song: song.id || null, title: song.title || null, heardBy: `Whisper (${wordInfo.model || 'word timestamps'}) on the Demucs vocal stem`, segments: wordInfo.segments }, null, 1));
          files.push({ name, kind: 'data', role: 'word timings (Whisper on the vocal stem)' });
        }
      }
      const coverArt = song.cover && /\.(png|jpe?g)$/i.test(String(song.cover)) && existsSync(song.cover) ? song.cover : null;
      lyric = await time('lyric', () => renderLyricVideo({ audio: join(outDir, master.files.aac), lyrics: song.lyrics, outDir, base: `${base}-lyric`, segments: lyricSegments, title: song.title || '', artist: song.artist || '', cover: coverArt, vocals: vocalStem }));
      lyric.words = wordInfo ? (wordInfo.ok ? { heardOn: 'vocal stem', words: wordInfo.words, seconds: wordInfo.seconds, model: wordInfo.model } : { heardOn: null, why: wordInfo.reason }) : null;
      // the sync proof as a package check. With a vocal stem (R9): vocal-stem energy against the caption times
      // (lyric-video.js vocalSync, ≥ VOCAL_SYNC_MIN), hard — it does not reuse the timings it checks. Without one: word
      // onsets against caption times (onsetSync, ≥ SYNC_MIN); without a transcript the check says so and fails soft
      const v = lyric.vocalSync, o = lyric.onset || { score: null };
      if (v && v.score != null) {
        checks.push({ name: 'lyric sync', ok: v.ok, hard: true, score: v.score, threshold: v.threshold, by: 'vocal stem energy vs caption times', coverage: v.coverage, precision: v.precision, onsets: v.onsets, transcriptOnset: o.score ?? null, medianOffsetS: o.medianOffsetS ?? null, shownHeard: lyric.sync?.score ?? null, minWordSeconds: lyric.minWordSeconds, detail: v.detail });
        if (!v.ok) problems.push(`lyric sync: ${v.detail}`);
      } else {
        checks.push({ name: 'lyric sync', ok: o.score != null && o.score >= SYNC_MIN, hard: o.score != null, score: o.score, threshold: SYNC_MIN, by: 'transcript word onsets vs caption times', medianOffsetS: o.medianOffsetS ?? null, shownHeard: lyric.sync?.score ?? null, minWordSeconds: lyric.minWordSeconds, detail: o.detail || 'not measured' });
        if (o.score != null && o.score < SYNC_MIN) problems.push(`lyric sync: ${o.detail}`);
        if (lyric.sync?.ok === false) problems.push(`lyric video: ${lyric.sync.detail}`);
      }
      for (const [shape, f] of Object.entries(lyric.files)) files.push({ name: f.file, kind: 'video', role: `lyric video ${shape}`, shape, seconds: f.seconds, measured: brief(await measureFileLoudness(join(outDir, f.file))) });
    }
    // clearance over every file, verified straight away
    step('clearance');
    const clearance = await time('clearance', async () => buildClearance({ song: { id: song.id || base, title: song.title || null }, model, seed: song.seed ?? null,
      files: files.map(f => ({ path: join(outDir, f.name), role: f.role })), lineage: { source: basename(source), id: song.id || null, release: base }, lyrics: song.lyrics || '', instrumental: !!song.instrumental, recall: song.recall ?? null, index, sfx: 'riser synthesised by cutdown.js' }));
    const clearanceName = `${base}.clearance.json`;
    writeFileSync(join(outDir, clearanceName), JSON.stringify(clearance, null, 1));
    const verify = verifyClearance(clearance, { dir: outDir });
    if (!verify.ok) problems.push(`clearance: ${verify.problems.join('; ')}`);
    files.push({ name: clearanceName, kind: 'data', role: `clearance (signed, ${clearance.files.length} file hashes)` });
    const notes = [lossless ? `The lossless file the song was generated as is kept: ${lossless}.` : `The lossless file the song was generated as is not on disk (only ${basename(source)}): the master was made from that.`,
      ...(lyric ? [lyric.note] : []),
      ...(stemsOut ? [`Stems split by Demucs ${stemsOut.separation.model} (${stemsOut.separation.shifts} shift${stemsOut.separation.shifts === 1 ? '' : 's'}, overlap ${stemsOut.separation.overlap}) on the ${stemsOut.separation.device} in ${stemsOut.separation.seconds} s. Demucs's own ${stemsOut.separation.stems?.length || 4} stems (${(stemsOut.separation.stems || []).join(', ')}) sum back to the master with ${stemsOut.separation.rawResidualDb} dB of residual (gate ${stemsOut.separation.rawLimitDb} dB: ${stemsOut.separation.rawOk ? 'passed — the stems are delivered as Demucs made them' : `missed — the 'other' stem is the labelled ${stemsOut.separation.otherMethod}, which also carries what the separation missed`}). The files as written sum back with ${stemsOut.null.residualDb} dB.`, ...notesExtra] : []),
      ...clearance.notProven.map(n => `Not proven: ${n}.`)];
    // R10 audit (media): a stem split whose raw sum misses its gate is not `ok`; the release says needs_review and names the failing stems (files kept)
    const stemsReview = !!stemsOut?.needsReview, status = problems.length === 0 ? 'ok' : stemsReview && problems.every(p => /^stems: /.test(p)) ? 'needs_review' : 'failed';
    return { ok: problems.length === 0, status, ...(stemsReview ? { needsReview: { stems: stemsOut.failingStems, rawResidualDb: stemsOut.separation.rawResidualDb, rawLimitDb: stemsOut.separation.rawLimitDb } } : {}), problems, checks, transcript: segments ? { segments: segments.length } : null, files, notes, lossless, master: { files: master.files, measured: master.measured, method: master.method }, analysis: { seconds: a.seconds, musicSeconds: a.musicSeconds, tempo: a.tempo },
      cuts: cuts.cuts.map(c => ({ seconds: c.seconds, ok: c.ok, files: c.files, grid: c.grid })),
      ...(stems ? { stems: stemsOut ? { ok: stemsOut.ok, status: stemsOut.status, failingStems: stemsOut.failingStems, files: stemsOut.files.map(f => f.name), null: stemsOut.null, separation: stemsOut.separation, instrumental: stemsOut.instrumental } : { ok: false } } : {}), lyric: lyric && { ok: lyric.ok, timing: lyric.timing, anchored: lyric.anchored, written: lyric.written, sync: lyric.sync, onset: lyric.onset, vocalSync: lyric.vocalSync, minWordSeconds: lyric.minWordSeconds, words: lyric.words, files: lyric.files },
      clearance: { file: clearanceName, files: clearance.files.length }, verify, timings: T };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/** A release's package manifest (creation-package.js) from makeSongRelease's result. Pure. */
export function releaseManifest(r, { title = null, job = null, song = null } = {}) {
  return { kind: 'release', title, job, song, ok: r.ok, ...(r.status ? { status: r.status } : {}), ...(r.needsReview ? { needsReview: r.needsReview } : {}), problems: r.problems, notes: r.notes, files: r.files, captions: {}, ...(r.checks?.length ? { checks: r.checks } : {}),
    // the review screen shows Demucs's own residual and whether 'other' is the fallback (R7, Vanta gap 2)
    ...(r.stems?.separation ? { stems: { separation: r.stems.separation, null: r.stems.null } } : {}), ...(r.refused ? { refused: true } : {}) };
}
