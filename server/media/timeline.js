/**
 * Clip timelines for animated agent projects: a timeline is an ordered list of clips at one size and frame rate.
 * A clip is an existing video (data/video) or a generation spec (t2v / i2v on any provider) that becomes a video when
 * its media job finishes. Rendering lives in timeline-render.js.
 */
import { randomBytes } from 'node:crypto';
import { extname } from 'node:path';
import { db } from '../db.js';
import { getJob, onJobFinished } from './providers/jobs.js';
import { resolveMediaFile, DIRS } from './providers/files.js';
import { startStep, checkStepInput } from './providers/run.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS timelines (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, fps REAL NOT NULL,
    music_file TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS timeline_clips (
    id TEXT PRIMARY KEY, timeline_id TEXT NOT NULL, position INTEGER NOT NULL, source TEXT NOT NULL,
    file TEXT, job_id TEXT, spec_json TEXT, trim_in REAL NOT NULL DEFAULT 0, trim_out REAL, duration REAL,
    fit TEXT NOT NULL DEFAULT 'trim', note TEXT, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_timeline_clips ON timeline_clips(timeline_id, position);
`);

export const FITS = Object.freeze(['trim', 'pad', 'speed']);
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov']);
const bad = (code, msg) => Object.assign(new Error(msg), { code });
const id = p => `${p}_${randomBytes(5).toString('hex')}`;
const num = v => (v == null || v === '' ? null : Number(v));

const tRow = r => r && ({ id: r.id, title: r.title, width: r.width, height: r.height, fps: r.fps, musicFile: r.music_file, createdAt: r.created_at, updatedAt: r.updated_at });
const cRow = r => r && ({ id: r.id, timelineId: r.timeline_id, position: r.position, source: r.source, file: r.file, jobId: r.job_id,
  spec: r.spec_json ? JSON.parse(r.spec_json) : null, trimIn: r.trim_in, trimOut: r.trim_out, duration: r.duration, fit: r.fit, note: r.note, createdAt: r.created_at });

function checkTimeline({ title, width, height, fps }, partial = false) {
  const out = {};
  if (!partial || title !== undefined) { const t = String(title ?? '').trim(); if (!t || t.length > 120) throw bad('bad_input', 'a title is needed (at most 120 characters)'); out.title = t; }
  for (const [k, v, lo, hi] of [['width', width, 128, 3840], ['height', height, 128, 2160]]) {
    if (v === undefined) continue;
    const n = Math.round(Number(v));
    if (!(n >= lo && n <= hi) || n % 2) throw bad('bad_input', `${k} must be an even number from ${lo} to ${hi}`);
    out[k] = n;
  }
  if (fps !== undefined) { const f = Number(fps); if (!(f >= 1 && f <= 60)) throw bad('bad_input', 'fps must be from 1 to 60'); out.fps = f; }
  return out;
}

export function createTimeline({ title, width = 1280, height = 720, fps = 24 } = {}) {
  const v = checkTimeline({ title, width, height, fps });
  const t = Date.now(), tid = id('tl');
  db.prepare('INSERT INTO timelines (id, title, width, height, fps, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(tid, v.title, v.width, v.height, v.fps, t, t);
  return tRow(db.prepare('SELECT * FROM timelines WHERE id = ?').get(tid));
}

export function listTimelines() {
  return db.prepare('SELECT * FROM timelines ORDER BY updated_at DESC LIMIT 200').all().map(tRow);
}

export function getClip(clipId) { return cRow(db.prepare('SELECT * FROM timeline_clips WHERE id = ?').get(String(clipId))); }

function clipsOf(timelineId) { return db.prepare('SELECT * FROM timeline_clips WHERE timeline_id = ? ORDER BY position').all(timelineId).map(cRow); }

export function getTimeline(timelineId) {
  const t = tRow(db.prepare('SELECT * FROM timelines WHERE id = ?').get(String(timelineId)));
  if (!t) return null;
  return { ...t, clips: clipsOf(t.id).map(c => ({ ...c, status: clipStatus(c) })) };
}

const touch = timelineId => db.prepare('UPDATE timelines SET updated_at = ? WHERE id = ?').run(Date.now(), timelineId);

export function updateTimeline(timelineId, patch = {}) {
  if (!getTimeline(timelineId)) throw bad('not_found', 'no such timeline');
  const v = checkTimeline(patch, true);
  if (patch.musicFile !== undefined) {
    if (patch.musicFile === null || patch.musicFile === '') v.music_file = null;
    else { const name = String(patch.musicFile); if (!/^[\w.-]{1,160}$/.test(name) || name.includes('..')) throw bad('bad_file', 'bad music file'); v.music_file = name; }
  }
  const sets = Object.keys(v);
  if (sets.length) db.prepare(`UPDATE timelines SET ${sets.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...sets.map(k => v[k]), Date.now(), timelineId);
  return getTimeline(timelineId);
}

export function deleteTimeline(timelineId) {
  db.prepare('DELETE FROM timeline_clips WHERE timeline_id = ?').run(timelineId);
  return db.prepare('DELETE FROM timelines WHERE id = ?').run(timelineId).changes > 0;
}

function videoFile(ref) {
  const f = resolveMediaFile(ref);
  if (!VIDEO_EXT.has(extname(f.name).toLowerCase()) || !f.path.startsWith(DIRS.video)) throw bad('bad_file', 'a clip must be a video already in Chandra\'s video folder');
  return f.name;
}

function checkClip(c, partial = false) {
  const out = {};
  if (!partial) {
    if (!['file', 'job'].includes(c.source)) throw bad('bad_input', 'source must be file or job');
    out.source = c.source;
    if (c.source === 'file') out.file = videoFile(c.file);
  } else if (c.file !== undefined) out.file = c.file === null ? null : videoFile(c.file);
  if (c.spec !== undefined || (!partial && c.source === 'job')) {
    const spec = c.spec || {};
    if (!['t2v', 'i2v'].includes(spec.capability)) throw bad('bad_input', 'a generated clip is text-to-video (t2v) or image-to-video (i2v)');
    checkStepInput(spec.capability, spec);   // fails early on a bad prompt, length or start image
    out.spec_json = JSON.stringify({ capability: spec.capability, prompt: String(spec.prompt).trim(), seconds: Number(spec.seconds ?? 4),
      ...(spec.providerId ? { providerId: String(spec.providerId).slice(0, 41) } : {}), ...(spec.image ? { image: String(spec.image) } : {}),
      ...(spec.negative ? { negative: String(spec.negative).slice(0, 1000) } : {}) });
  }
  const trimIn = c.trimIn !== undefined ? num(c.trimIn) ?? 0 : undefined;
  const trimOut = c.trimOut !== undefined ? num(c.trimOut) : undefined;
  const duration = c.duration !== undefined ? num(c.duration) : undefined;
  if (trimIn !== undefined) { if (!(trimIn >= 0 && trimIn < 3600)) throw bad('bad_input', 'trim in must be 0 or more seconds'); out.trim_in = trimIn; }
  if (trimOut !== undefined) { if (trimOut !== null && !(trimOut > (trimIn ?? 0) && trimOut <= 3600)) throw bad('bad_input', 'trim out must come after trim in'); out.trim_out = trimOut; }
  if (duration !== undefined) { if (duration !== null && !(duration >= 0.1 && duration <= 600)) throw bad('bad_input', 'duration must be 0.1 to 600 seconds'); out.duration = duration; }
  if (c.fit !== undefined) { if (!FITS.includes(c.fit)) throw bad('bad_input', `fit must be one of ${FITS.join(', ')}`); out.fit = c.fit; }
  if (c.note !== undefined) out.note = c.note == null ? null : String(c.note).slice(0, 500);
  return out;
}

export function addClip(timelineId, c = {}) {
  if (!db.prepare('SELECT 1 FROM timelines WHERE id = ?').get(String(timelineId))) throw bad('not_found', 'no such timeline');
  const v = checkClip(c);
  const position = db.prepare('SELECT COUNT(*) AS n FROM timeline_clips WHERE timeline_id = ?').get(timelineId).n;
  const cid = id('tc');
  db.prepare(`INSERT INTO timeline_clips (id, timeline_id, position, source, file, spec_json, trim_in, trim_out, duration, fit, note, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(cid, timelineId, position, v.source, v.file ?? null, v.spec_json ?? null, v.trim_in ?? 0, v.trim_out ?? null, v.duration ?? null, v.fit ?? 'trim', v.note ?? null, Date.now());
  touch(timelineId);
  return getClip(cid);
}

export function updateClip(clipId, patch = {}) {
  const c = getClip(clipId);
  if (!c) throw bad('not_found', 'no such clip');
  const v = checkClip({ trimIn: patch.trimIn ?? (patch.trimOut !== undefined ? c.trimIn : undefined), ...patch }, true);
  const sets = Object.keys(v);
  if (sets.length) db.prepare(`UPDATE timeline_clips SET ${sets.map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...sets.map(k => v[k]), clipId);
  touch(c.timelineId);
  return getClip(clipId);
}

export function deleteClip(clipId) {
  const c = getClip(clipId);
  if (!c) return false;
  db.transaction(() => {
    db.prepare('DELETE FROM timeline_clips WHERE id = ?').run(clipId);
    clipsOf(c.timelineId).forEach((x, i) => db.prepare('UPDATE timeline_clips SET position = ? WHERE id = ?').run(i, x.id));
  })();
  touch(c.timelineId);
  return true;
}

export function reorderClips(timelineId, order) {
  const current = clipsOf(timelineId).map(c => c.id);
  const want = Array.isArray(order) ? order.map(String) : [];
  if (want.length !== current.length || new Set(want).size !== want.length || !want.every(x => current.includes(x))) throw bad('bad_order', 'the order must list every clip of the timeline once');
  db.transaction(() => want.forEach((cid, i) => db.prepare('UPDATE timeline_clips SET position = ? WHERE id = ?').run(i, cid)))();
  touch(timelineId);
  return getTimeline(timelineId);
}

/** Effective clip length: duration if set, else the trim window of the source, never under 0.1 s. */
export function effectiveLength(clip, sourceSeconds) {
  const len = clip.duration ?? ((clip.trimOut ?? sourceSeconds) - (clip.trimIn || 0));
  return Math.max(0.1, Number.isFinite(len) ? +len.toFixed(3) : 0.1);
}

export function clipStatus(clip) {
  const job = clip.jobId ? getJob(clip.jobId) : null;
  if (job && (job.status === 'queued' || job.status === 'running')) return { state: job.status, progress: job.progress, error: null, stage: job.stage };
  if (clip.file) return { state: 'ready', progress: 1, error: null };
  if (job?.status === 'failed') return { state: 'failed', progress: job.progress, error: job.error };
  if (job?.status === 'cancelled') return { state: 'failed', progress: job.progress, error: 'cancelled' };
  return { state: 'needs-generate', progress: 0, error: null };
}

export async function generateClip(clipId) {
  const c = getClip(clipId);
  if (!c) throw bad('not_found', 'no such clip');
  if (!c.spec) throw bad('bad_input', 'this clip has no generation spec (give it one, or pick a file)');
  const st = clipStatus(c);
  if (st.state === 'queued' || st.state === 'running') throw bad('bad_input', 'this clip is already being generated');
  const { capability, providerId, ...input } = c.spec;
  const r = await startStep({ capability, providerId, input, timelineClipId: c.id });
  db.prepare('UPDATE timeline_clips SET job_id = ? WHERE id = ?').run(r.jobId, c.id);
  touch(c.timelineId);
  return r;
}

onJobFinished(job => {
  if (!job?.timelineClipId || job.status !== 'done') return;
  const f = (job.output?.files || []).find(x => String(x.mime || '').startsWith('video/'));
  if (!f) return;
  // job_id may not be written yet if the job finished very fast; a newer job for the clip wins over an older one
  db.prepare('UPDATE timeline_clips SET file = ?, job_id = ? WHERE id = ? AND (job_id = ? OR job_id IS NULL)').run(f.file, job.id, job.timelineClipId, job.id);
});
