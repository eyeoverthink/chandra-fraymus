/**
 * Trend packs on a client's song, on request (R7 audit 2026-12-08, Vanta gap 3: makeTrendPack({ song }) had no
 * production caller — a pack on the label's single needed code).
 *
 *   POST /api/viral/packs      { release: 'make-…' (a song-release job) | song: 'music-…' (a finished music job) or a
 *                                file name in data/music, seconds: 15 | 30 | 'both' (default), title?, artist?, date?,
 *                                voice?, headline? } → 202 { id } (admin scope: every write under /api/viral is)
 *   GET  /api/viral/packs      the pack jobs of this run (newest first)
 *   GET  /api/viral/packs/:id  one job: status, and when done every pack's video, checks, music window, release card
 *
 * One pack job at a time (single flight; a second gets 409). A release's packs are made INTO its package folder and
 * listed in its package.json (`packs`, and each file with `pack: true`), so the review screen shows them in its Packs
 * section and the zip and the signed approval cover them; a pack on a plain song goes to DATA_DIR/viral/packs with a
 * `<base>.pack.json` beside it. The 15 s pack is made first; the 30 s pack's music window contains its hook
 * (song-hook.js nestedHookWindow). Nothing is posted. The song's text (title, artist, date, headline) is caller input,
 * cleaned like any line the pack speaks or draws (make-pack.js cleanLine) and passed to the writer as quoted data.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from '../config.js';
import { makeTrendPack, cleanLine } from './make-pack.js';
import { readPackage, outDirOf, writePackageManifest, MANIFEST } from '../media/creation-package.js';

const JOB_RE = /^make-[\w-]{4,40}$/, MUSIC_JOB_RE = /^music-[\w-]{4,40}$/, MUSIC_FILE_RE = /^[\w.-]{1,160}\.(mp3|m4a|wav|flac)$/i;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
export const PACKS_DIR = join(DATA_DIR, 'viral', 'packs');

/**
 * The song inside a song-release package: its 24-bit master, the instrumental and vocal stems when split, the title,
 * whether it is sung (a vocal stem or a lyric video), the tempo the release measured. Throws a 4xx when there is none.
 */
export function releaseSong(id, { read = readPackage, dirOf = outDirOf } = {}) {
  if (!JOB_RE.test(String(id || ''))) throw bad('release must be a song-release job id (make-…)');
  const m = read(id);
  if (!m) throw bad(`job ${id} has no package`, 404);
  if (m.kind !== 'release') throw bad(`job ${id} is a ${m.kind || 'package'}, not a song release`);
  const dir = dirOf(id), files = m.files || [];
  const master = files.find(f => /^master \(24-bit WAV\)/.test(f.role || '')) || files.find(f => /^master/.test(f.role || '') && /\.wav$/i.test(f.name));
  if (!master || !existsSync(join(dir, master.name))) throw bad(`release ${id} has no master on disk`, 409);
  const inst = files.find(f => f.stem === 'instrumental'), vox = files.find(f => f.stem === 'vocals');
  let bpm = null;
  try { const t = JSON.parse(readFileSync(join(dir, '..', 'lineage.json'), 'utf8'))?.result?.analysis?.tempo; bpm = Number(typeof t === 'number' ? t : t?.bpm) || null; } catch { /* no lineage: no tempo */ }
  return { file: join(dir, master.name), instrumental: inst && existsSync(join(dir, inst.name)) ? join(dir, inst.name) : null,
    vocals: !!vox || files.some(f => /^lyric video/.test(f.role || '')) || !inst, bpm, title: m.title || null, outDir: dir, release: id, segments: transcriptOf(dir, files) };
}

/** The release's transcript (what Whisper heard sung, <base>-transcript.json, release.js), or null. */
function transcriptOf(dir, files) {
  const t = files.find(f => f.role === 'transcript (what Whisper heard sung)');
  if (!t || !existsSync(join(dir, t.name))) return null;
  try { const j = JSON.parse(readFileSync(join(dir, t.name), 'utf8')); return Array.isArray(j?.segments) ? j.segments : null; } catch { return null; }
}

/** A song from a finished music job id or a file name in data/music (resolved by music.js, loaded only when asked). */
export async function plainSong(song, { lookup = null } = {}) {
  const s = String(song || '');
  const music = lookup || await import('../media/music.js');
  if (MUSIC_JOB_RE.test(s)) {
    const rec = music.getSong(s);
    if (!rec || rec.status !== 'completed' || !rec.file) throw bad(`song ${s} is not a finished song`, 409);
    const file = join(music.MUSIC_DIR, rec.file); if (!existsSync(file)) throw bad(`song ${s}'s file is not on disk`, 409);
    return { file, vocals: !rec.plan?.instrumental, title: rec.plan?.title || null, bpm: Number(rec.plan?.bpm) || null, outDir: PACKS_DIR,
      // what Whisper heard sung: the hook is put on the chorus (song-hook.js chorusHookWindow)
      segments: Array.isArray(rec.check?.heard?.transcript) ? rec.check.heard.transcript : null };
  }
  if (!MUSIC_FILE_RE.test(s) || !existsSync(join(music.MUSIC_DIR, s))) throw bad('song must be a finished music job id (music-…) or a file name in data/music');
  return { file: join(music.MUSIC_DIR, s), vocals: true, title: null, bpm: null, outDir: PACKS_DIR };
}

/** The topic a pack on a release is written about: the caller's headline, else "<artist> - <title> new single". */
export function releaseTopic({ title, artist, date, headline }, seconds, key) {
  const t = cleanLine(title || '', 8) || 'New single', a = cleanLine(artist || '', 6), d = cleanLine(date || '', 6);
  const label = cleanLine(headline || '', 18) || `${a ? `${a} - ` : ''}${t} new single`;
  return { key: `${key}-${seconds}s`, label, score: 100, signals: [{ source: 'release', url: null, title: `${t}${a ? ` by ${a}` : ''} is out ${d || 'now'}` }] };
}

/** One pack's summary for a manifest and the review screen. Pure. */
export function packSummary(p, seconds) {
  const v = p.video || {};
  return { seconds, video: v.path ? basename(v.path) : null, ok: !!v.ok, problems: v.problems || [], hook: p.hook || null, captions: p.captions || {},
    checks: (v.checks || []).map(c => ({ name: c.name, ok: !!c.ok, hard: !!c.hard, detail: String(c.detail ?? '').slice(0, 300) })), loudness: v.loudness || null,
    music: p.music ? { file: p.music.file, window: p.music.window, fromInstrumental: !!p.music.fromInstrumental, judged: p.music.judged, measured: p.music.measured || null } : null,
    releaseCard: p.releaseCard || null };
}

/**
 * Make the packs. `deps`: { make (makeTrendPack), pool, speak, makeCommercial, fps } — injectable for tests.
 * @returns {{ packs: [...packSummary], outDir, release, manifest? }}
 */
export async function makeSongPacks({ release = null, song = null, seconds = 'both', title = null, artist = null, date = null, voice = '', headline = null, isCancelled = () => false, deps = {} } = {}) {
  const lengths = seconds === 'both' || seconds == null ? [15, 30] : [Number(seconds)];
  if (!lengths.every(s => s === 15 || s === 30)) throw bad('seconds must be 15, 30 or "both"');
  if (!release && !song) throw bad('name the song: release (a song-release job id) or song (a music job id or a file in data/music)');
  const s = release ? releaseSong(release, deps) : await plainSong(song, deps);
  mkdirSync(s.outDir, { recursive: true });
  const make = deps.make || makeTrendPack, key = release ? `release-${release}` : `song-${basename(s.file).replace(/\.[^.]+$/, '')}`;
  const songArg = { file: s.file, instrumental: s.instrumental || null, vocals: s.vocals, bpm: s.bpm, segments: s.segments || null, title: title || s.title || '', artist: artist || '', date: date || '' };
  const packs = [];
  for (const secs of lengths) {
    if (isCancelled()) throw new Error('cancelled');
    const topic = releaseTopic({ title: songArg.title, artist, date, headline }, secs, key);
    const p = await make(topic, { voice, platforms: ['tiktok', 'instagram', 'youtube'], seconds: secs, outDir: s.outDir, song: songArg, isCancelled,
      ...(deps.pool ? { pool: deps.pool } : {}), ...(deps.speak ? { speak: deps.speak } : {}), ...(deps.makeCommercial ? { makeCommercial: deps.makeCommercial } : {}), ...(deps.fps ? { fps: deps.fps } : {}) });
    const sum = packSummary(p, secs);
    writeFileSync(join(s.outDir, `${sum.video ? sum.video.replace(/-9x16\.mp4$/, '') : `pack-${secs}`}.pack.json`), JSON.stringify({ ...sum, song: basename(s.file), release: release || null, madeAt: new Date().toISOString() }, null, 1));
    packs.push(sum);
  }
  let manifest = null;
  if (release) manifest = addPacksToRelease(release, packs, { dir: s.outDir, read: deps.read || readPackage });
  return { packs, outDir: s.outDir, release: release || null, ...(manifest ? { manifest: { files: manifest.files.length, packs: manifest.packs.length } } : {}) };
}

/**
 * List the packs in the release's package.json: each pack's video, release-card frame, cover and bed as files with
 * `pack: true` (so the file route serves them and the zip and approval cover them), and `packs` (the summaries). A
 * pack of the same length made before is replaced.
 */
export function addPacksToRelease(id, packs, { dir = outDirOf(id), read = readPackage } = {}) {
  const m = read(id); if (!m) throw bad(`job ${id} has no package`, 404);
  const names = new Set(); const add = [];
  for (const p of packs) {
    const entries = [[p.video, 'video', `trend pack ${p.seconds} s (9:16)`], [p.releaseCard?.frame, 'image', `trend pack ${p.seconds} s release card`],
      [p.releaseCard?.cover, 'image', 'trend pack cover'], [p.music?.file, 'audio', `trend pack ${p.seconds} s song bed`]];
    for (const [name, kind, role] of entries) if (name && !names.has(name)) { names.add(name); add.push({ name, kind, role, pack: p.seconds, ...(kind === 'video' ? { seconds: p.seconds, measured: p.loudness || null, ok: p.ok } : {}) }); }
  }
  const keep = (m.files || []).filter(f => !names.has(f.name) && !(f.pack && packs.some(p => p.seconds === f.pack)));
  const prior = (m.packs || []).filter(x => !packs.some(p => p.seconds === x.seconds));
  const { madeAt, spec, ...rest } = m;
  return writePackageManifest(dir, { ...rest, files: [...keep, ...add], packs: [...prior, ...packs].sort((a, b) => a.seconds - b.seconds) });
}

// ── the routes ─────────────────────────────────────────────────────────────────────────────────────────────────

const text = (v, max) => (v == null ? null : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) || null);

export function installPackRoutes(app, { deps = {} } = {}) {
  const jobs = new Map(); let running = null;
  const view = j => ({ id: j.id, status: j.status, release: j.release, song: j.song, seconds: j.seconds, startedAt: j.startedAt, endedAt: j.endedAt || null, error: j.error || null, ...(j.result ? { result: j.result } : {}) });
  app.post('/api/viral/packs', (req, res) => {
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const release = b.release != null ? String(b.release) : null, song = b.song != null ? String(b.song) : null;
    if (!release && !song) return res.status(400).json({ error: 'name the song: release (a song-release job id) or song (a music job id or a file in data/music)' });
    if (release && !JOB_RE.test(release)) return res.status(400).json({ error: 'release must be a song-release job id (make-…)' });
    if (song && !(MUSIC_JOB_RE.test(song) || MUSIC_FILE_RE.test(song))) return res.status(400).json({ error: 'song must be a music job id (music-…) or a file name in data/music' });
    const seconds = b.seconds == null || b.seconds === 'both' ? 'both' : Number(b.seconds);
    if (seconds !== 'both' && seconds !== 15 && seconds !== 30) return res.status(400).json({ error: 'seconds must be 15, 30 or "both"' });
    if (running) return res.status(409).json({ error: `a pack job is running (${running.id}); one at a time` });
    // the song must resolve before the job is queued, so a wrong id is a 4xx now and not a failed job later
    if (release) { try { releaseSong(release, deps); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); } }
    const id = `packs-${randomUUID().slice(0, 10)}`;
    const job = { id, status: 'running', release, song, seconds, startedAt: new Date().toISOString() };
    jobs.set(id, job); running = job;
    while (jobs.size > 50) jobs.delete(jobs.keys().next().value);
    job.done = makeSongPacks({ release, song, seconds, title: text(b.title, 80), artist: text(b.artist, 60), date: text(b.date, 40), voice: text(b.voice, 500) || '', headline: text(b.headline, 200), deps })
      .then(r => { job.status = 'done'; job.result = r; }, e => { job.status = 'error'; job.error = String(e?.message || e).slice(0, 500); })
      .finally(() => { job.endedAt = new Date().toISOString(); if (running === job) running = null; });
    res.status(202).json({ id, status: 'running', poll: `/api/viral/packs/${id}`, ...(release ? { review: `/api/studio/create/${release}/package` } : {}) });
  });
  app.get('/api/viral/packs', (_req, res) => res.json({ jobs: [...jobs.values()].reverse().map(view), running: running?.id || null }));
  app.get('/api/viral/packs/:id', (req, res) => {
    const j = jobs.get(String(req.params.id || ''));
    if (!j) return res.status(404).json({ error: 'no such pack job (pack jobs are kept for this run only)' });
    res.json(view(j));
  });
  return { jobs, idle: async () => { while (running) await running.done; } };
}

export { MANIFEST };
