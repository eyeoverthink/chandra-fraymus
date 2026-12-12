/**
 * media_jobs: one row per media step (inpaint, t2v, i2v, music, voice, render), whatever provider runs it.
 * Lanes keep the shared card sane: 'gpu' runs one local job at a time, 'cpu' one ffmpeg render at a time, 'remote'
 * (worker, HTTP, Hugging Face, MCP) up to CHANDRA_MEDIA_REMOTE_JOBS (default 2) at once.
 * Rows carry the PID that runs them; at boot only rows of a dead process are closed (job-owner.js, the R8 rule).
 */
import { randomBytes } from 'node:crypto';
import { db } from '../../db.js';
import { OWNER, ensureOwnerColumn, closeOrphans } from '../job-owner.js';
import { redact } from './secrets.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS media_jobs (
    id TEXT PRIMARY KEY, capability TEXT NOT NULL, provider_id TEXT, status TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0, stage TEXT, input_json TEXT, output_json TEXT, error TEXT,
    parent_id TEXT, timeline_clip_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_media_jobs_clip ON media_jobs(timeline_clip_id);
  CREATE INDEX IF NOT EXISTS idx_media_jobs_created ON media_jobs(created_at);
`);
ensureOwnerColumn(db, 'media_jobs');

const parse = s => { if (s == null) return null; try { return JSON.parse(s); } catch { return null; } };

function rowToJob(r) {
  if (!r) return null;
  return {
    id: r.id, capability: r.capability, providerId: r.provider_id, status: r.status, progress: r.progress,
    stage: r.stage, input: parse(r.input_json), output: parse(r.output_json), error: r.error,
    parentId: r.parent_id, timelineClipId: r.timeline_clip_id, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

const finishedListeners = new Set();
/** Called with the job after it ends done, failed or cancelled. */
export function onJobFinished(fn) { finishedListeners.add(fn); return () => finishedListeners.delete(fn); }
function emitFinished(id) {
  const j = getJob(id);
  for (const fn of finishedListeners) { try { fn(j); } catch (e) { console.error('[media-jobs] listener:', e.message); } }
}

export function createJob({ capability, providerId, input, parentId = null, timelineClipId = null }) {
  const id = `mj_${randomBytes(6).toString('hex')}`;
  const t = Date.now();
  db.prepare(`INSERT INTO media_jobs (id, capability, provider_id, status, progress, input_json, parent_id, timeline_clip_id, owner, created_at, updated_at)
              VALUES (?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?)`)
    .run(id, String(capability), providerId ?? null, JSON.stringify(input ?? {}), parentId, timelineClipId, OWNER, t, t);
  return getJob(id);
}

const COLS = { status: 'status', progress: 'progress', stage: 'stage', output: 'output_json', error: 'error' };

export function updateJob(id, patch = {}) {
  const sets = [], args = [];
  for (const [k, col] of Object.entries(COLS)) {
    if (!(k in patch)) continue;
    let v = patch[k];
    if (k === 'output') v = v == null ? null : JSON.stringify(v);
    if (k === 'error') v = v == null ? null : redact(v).slice(0, 2000);
    if (k === 'progress') v = Math.max(0, Math.min(1, Number(v) || 0));
    sets.push(`${col} = ?`); args.push(v);
  }
  if (!sets.length) return getJob(id);
  sets.push('updated_at = ?'); args.push(Date.now(), id);
  db.prepare(`UPDATE media_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  return getJob(id);
}

export function getJob(id) { return rowToJob(db.prepare('SELECT * FROM media_jobs WHERE id = ?').get(String(id))); }

export function listJobs(ids = []) {
  const want = [...new Set(ids.map(String))].slice(0, 200);
  if (!want.length) return [];
  const rows = db.prepare(`SELECT * FROM media_jobs WHERE id IN (${want.map(() => '?').join(',')})`).all(...want);
  const byId = new Map(rows.map(r => [r.id, rowToJob(r)]));
  return ids.map(id => byId.get(String(id))).filter(Boolean);
}

// ── lanes ──
const lanes = {
  gpu: { cap: () => 1, running: 0, queue: [] },
  cpu: { cap: () => 1, running: 0, queue: [] },
  remote: { cap: () => Math.max(1, Number(process.env.CHANDRA_MEDIA_REMOTE_JOBS) || 2), running: 0, queue: [] },
};
const controllers = new Map(); // jobId -> AbortController (queued or running)

export function enqueue(job, runFn, { lane = 'remote' } = {}) {
  const L = lanes[lane];
  if (!L) throw new Error(`unknown lane ${lane}`);
  const ac = new AbortController();
  controllers.set(job.id, ac);
  L.queue.push({ id: job.id, runFn, ac });
  pump(L);
  return job.id;
}

function pump(L) {
  while (L.running < L.cap() && L.queue.length) {
    const item = L.queue.shift();
    if (item.ac.signal.aborted) continue;
    L.running++;
    run(item).finally(() => { L.running--; pump(L); });
  }
}

async function run({ id, runFn, ac }) {
  updateJob(id, { status: 'running' });
  const onProgress = (stage, p) => { if (!ac.signal.aborted) updateJob(id, { stage: stage ?? null, ...(p == null ? {} : { progress: p }) }); };
  try {
    const output = await runFn({ jobId: id, onProgress, signal: ac.signal });
    if (ac.signal.aborted) updateJob(id, { status: 'cancelled' });
    else updateJob(id, { status: 'done', progress: 1, output: output ?? null });
  } catch (e) {
    if (ac.signal.aborted) updateJob(id, { status: 'cancelled' });
    else updateJob(id, { status: 'failed', error: e?.message || String(e) });
  } finally {
    controllers.delete(id);
    emitFinished(id);
  }
}

export function cancelJob(id) {
  const ac = controllers.get(id);
  if (!ac) return false;
  ac.abort();
  const j = getJob(id);
  if (j?.status === 'queued') {
    updateJob(id, { status: 'cancelled' });
    controllers.delete(id);
    emitFinished(id);
  }
  return true;
}

/** Close rows left queued/running by a process that no longer exists. */
export function closeStaleJobs() {
  return closeOrphans(db, 'media_jobs', { stateCol: 'status', states: ['queued', 'running'], set: `status = 'failed', error = 'server restarted', updated_at = ?`, args: [Date.now()] });
}

try { const n = closeStaleJobs(); if (n) console.log(`[media-jobs] closed ${n} job(s) left open by a previous process`); }
catch (e) { console.error('[media-jobs] boot cleanup failed:', e.message); }
