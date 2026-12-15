/**
 * Content engine routes (2026-12-10). Nothing here posts: a run writes drafts into the outbox, where a person
 * approves and posts each one from their own logged-in window.
 *
 *   POST /api/content-engine/run   { attachmentId | transcript, startDate? } → 202 { job }   (queued; poll the job)
 *   GET  /api/content-engine/jobs                → recent jobs
 *   GET  /api/content-engine/jobs/:id            → the job, its hooks and its unsaved (failed) slots
 *   GET  /api/content-engine/hooks.csv[?job=id]  → the hook log
 */
import { Router } from 'express';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';
import { outbox } from '../distribution/scheduler.js';
import { createAttachmentStore } from '../fraymus-os/attachments.js';
import { createContentEngine } from './engine.js';

let live = null;
/** The live engine (real db, outbox and attachment store), made on first use. */
export function contentEngine({ broadcast = null } = {}) {
  if (!live) {
    const store = createAttachmentStore({ db });
    live = createContentEngine({ db, outbox: outbox(), dataDir: DATA_DIR, broadcast, getAttachment: id => store.get(id) });
  }
  return live;
}

export function installContentEngineRoutes(app, { engine = null, broadcast = null } = {}) {
  const ce = () => engine || contentEngine({ broadcast });
  try { ce(); } catch (e) { console.error(`content engine: ${e.message}`); }   // tables + interrupted-job sweep at boot
  const router = Router();
  const fail = (res, next, e) => (e.status && e.status < 500 ? res.status(e.status).json({ error: e.message }) : next(e));

  router.post('/api/content-engine/run', (req, res, next) => {
    try {
      const { attachmentId, transcript, startDate } = req.body || {};
      if (transcript != null && typeof transcript !== 'string') return res.status(400).json({ error: 'transcript must be text' });
      const job = ce().start({ attachmentId: attachmentId || null, transcript: transcript ?? null, startDate: startDate || null });
      res.status(202).json({ job, note: 'Queued. Drafts go to the outbox only; nothing is posted. Poll GET /api/content-engine/jobs/' + job.id });
    } catch (e) { fail(res, next, e); }
  });

  router.get('/api/content-engine/jobs', (req, res, next) => {
    try { res.json({ jobs: ce().listJobs(req.query.limit) }); } catch (e) { fail(res, next, e); }
  });

  router.get('/api/content-engine/jobs/:id', (req, res, next) => {
    try {
      const job = ce().getJob(req.params.id);
      if (!job) return res.status(404).json({ error: 'job not found' });
      res.json({ job, hooks: ce().hooksOf(job.id) });
    } catch (e) { fail(res, next, e); }
  });

  router.get('/api/content-engine/hooks.csv', (req, res, next) => {
    try {
      const job = req.query.job ? String(req.query.job) : null;
      if (job && !ce().getJob(job)) return res.status(404).json({ error: 'job not found' });
      res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="hooks${job ? `-${job}` : ''}.csv"`).send(ce().hooksCsv(job));
    } catch (e) { fail(res, next, e); }
  });

  app.use(router);
}
