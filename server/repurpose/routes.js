import { Router } from 'express';
import {
  initRepurposeTables, getTemplates, getJobs, getJob, getRepurposeStats,
  repurposeContent, suggestRepurposeTargets, jobView, FORMAT_SPECS,
} from './repurpose-engine.js';
import { loadSource, listAttachmentSources, MAKERS, startFilmFromSource } from './sources.js';

export function installRepurposeRoutes(app, { memoryBridge, broadcast } = {}) {
  initRepurposeTables();
  const router = Router();

  router.get('/api/repurpose/templates', (req, res, next) => {
    try {
      const { sourceFormat, targetFormat } = req.query;
      res.json({ templates: getTemplates({ sourceFormat, targetFormat }) });
    } catch (e) { next(e); }
  });

  // What the panel can make: text formats (with each platform's limits) and the real makers it hands off to.
  router.get('/api/repurpose/formats', (_req, res) => {
    res.json({ formats: Object.entries(FORMAT_SPECS).map(([id, s]) => ({ id, ...s })), makers: MAKERS });
  });

  router.get('/api/repurpose/jobs', (req, res, next) => {
    try {
      const { status } = req.query;
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
      res.json({ jobs: getJobs({ status: typeof status === 'string' ? status : undefined, limit }).map(jobView) });
    } catch (e) { next(e); }
  });

  router.get('/api/repurpose/jobs/:id', (req, res, next) => {
    try {
      const job = getJob(req.params.id);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      res.json(jobView(job));
    } catch (e) { next(e); }
  });

  router.get('/api/repurpose/stats', (req, res, next) => {
    try {
      res.json(getRepurposeStats());
    } catch (e) { next(e); }
  });

  // Files attached on the home screen, as possible sources (newest first).
  router.get('/api/repurpose/attachments', (req, res, next) => {
    try {
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 40));
      res.json({ attachments: listAttachmentSources(limit) });
    } catch (e) { next(e); }
  });

  // The text of one source: a shelf item (?type=shelf&kind=&id=) or a home-screen attachment (?type=attachment&id=).
  router.get('/api/repurpose/source', async (req, res, next) => {
    try {
      const type = String(req.query.type || ''), kind = String(req.query.kind || ''), id = String(req.query.id || '');
      if (!['shelf', 'attachment'].includes(type) || !id) return res.status(400).json({ error: 'type (shelf | attachment) and id are required' });
      res.json(await loadSource({ type, kind, id }));
    } catch (e) {
      if (e.status && e.status < 500) return res.status(e.status).json({ error: e.message });
      next(e);
    }
  });

  // Short explainer film from the source: Make with the source as its supplied facts (flat or stick look).
  router.post('/api/repurpose/film', async (req, res, next) => {
    try {
      const r = await startFilmFromSource(req.body || {});
      res.status(r.accepted ? 202 : r.status || 422).json(r);
    } catch (e) {
      if (e.status && e.status < 500) return res.status(e.status).json({ error: e.message });
      next(e);
    }
  });

  router.post('/api/repurpose/run', async (req, res, next) => {
    try {
      const { content, sourceFormat, sourcePlatform, targetFormats, targetPlatforms, audienceSegment } = req.body || {};
      if (!content || typeof content !== 'string') return res.status(400).json({ error: 'content required' });
      const result = await repurposeContent({ content, sourceFormat, sourcePlatform, targetFormats, targetPlatforms, audienceSegment, memoryBridge, broadcast });
      res.json(result);
    } catch (e) { next(e); }
  });

  router.post('/api/repurpose/suggest', async (req, res, next) => {
    try {
      const { content } = req.body || {};
      if (!content || typeof content !== 'string') return res.status(400).json({ error: 'content required' });
      const result = await suggestRepurposeTargets(content, { memoryBridge });
      res.json(result);
    } catch (e) { next(e); }
  });

  app.use(router);
}
