/**
 * Distribution outbox routes (2026-12-06). Drafts are written here; posting is done by a person in their own window.
 * No route posts to any platform, and the only route that sets 'posted' is the person's "Mark posted".
 */
import { Router } from 'express';
import { optimizeForPlatform } from './social.js';
import { allPlatforms, createDistributionIntel } from './shared.js';
import { outbox, startCalendarSweep } from './scheduler.js';

export function installDistributionRoutes(app, { memoryBridge, broadcast = () => {}, store = null } = {}) {
  const router = Router();
  const intel = createDistributionIntel(memoryBridge);
  const ob = () => store || outbox();
  ob();
  if (!store) startCalendarSweep();
  const send = (res, e, next) => (e.status ? res.status(e.status).json({ error: e.message }) : next(e));
  const limitOf = (v, d, max) => Math.min(max, Math.max(1, parseInt(v, 10) || d));

  router.get('/api/distribution/platforms', (_req, res) => {
    res.json({ platforms: allPlatforms(), note: 'Every platform works the same way: Chandra writes a draft, you post it from your own logged-in window. No API token is used.' });
  });

  // one platform's draft, not saved
  router.post('/api/distribution/optimize', async (req, res, next) => {
    try {
      const { content, topic, platform } = req.body || {};
      if (!(content || topic) || !platform) return res.status(400).json({ error: 'content (or topic) and platform required' });
      res.json({ platform, draft: await optimizeForPlatform({ topic, content }, String(platform)) });
    } catch (e) { send(res, e, next); }
  });

  // write drafts into the outbox (the old "publish"): one per chosen platform; nothing is posted
  const draft = async (req, res, next) => {
    try {
      const { topic, content, file, platforms, creationRunId } = req.body || {};
      const out = await ob().makeDrafts({ topic, content: typeof content === 'string' ? content : content?.content || content?.description, file, platforms, creationRunId });
      if (out.drafts.length) {
        broadcast('creation', { type: 'distribution', action: 'drafted', count: out.drafts.length });
        intel.storeResult(`distribution:draft:${Date.now()}`, { topic: topic || null, platforms: out.drafts.map(d => d.platform), posted: false });
      }
      res.status(out.drafts.length ? 201 : 502).json(out.drafts.length ? out : { ...out, error: `no draft could be written: ${out.failed.map(f => `${f.platform}: ${f.error}`).join('; ')}` });
    } catch (e) { send(res, e, next); }
  };
  router.post('/api/distribution/drafts', draft);
  router.post('/api/distribution/publish', draft);   // old name; it writes drafts, it never posts

  router.get('/api/distribution/outbox', (req, res, next) => {
    try { res.json({ drafts: ob().listOutbox({ status: typeof req.query.status === 'string' ? req.query.status : null, limit: limitOf(req.query.limit, 100, 500) }) }); } catch (e) { send(res, e, next); }
  });
  router.get('/api/distribution/runs', (req, res, next) => {
    try { res.json({ runs: ob().listOutbox({ limit: limitOf(req.query.limit, 100, 500) }) }); } catch (e) { send(res, e, next); }
  });
  router.put('/api/distribution/drafts/:id', (req, res, next) => {
    try { res.json(ob().updateDraft(req.params.id, req.body || {})); } catch (e) { send(res, e, next); }
  });
  router.post('/api/distribution/drafts/:id/posted', (req, res, next) => {
    try {
      const row = ob().markPosted(req.params.id, { url: (req.body || {}).url || null });
      broadcast('creation', { type: 'distribution', action: 'posted', platform: row.platform });
      res.json(row);
    } catch (e) { send(res, e, next); }
  });
  router.post('/api/distribution/drafts/:id/discard', (req, res, next) => {
    try { res.json(ob().discard(req.params.id)); } catch (e) { send(res, e, next); }
  });

  router.get('/api/distribution/stats', (_req, res, next) => {
    try { res.json(ob().stats()); } catch (e) { send(res, e, next); }
  });

  // Calendar: a due entry becomes drafts in the outbox (status only — nothing posts)
  router.post('/api/distribution/calendar', (req, res, next) => {
    try {
      const entry = ob().schedule(req.body || {});
      broadcast('creation', { type: 'calendar', action: 'scheduled', topic: entry.topic, id: entry.id });
      res.status(201).json(entry);
    } catch (e) { send(res, e, next); }
  });
  router.get('/api/distribution/calendar', (req, res, next) => {
    try {
      ob().sweepDue().catch(e => console.error('[distribution] sweep:', e.message));   // marks due entries now; drafts follow
      res.json({ entries: ob().listCalendar(limitOf(req.query.limit, 50, 200)) });
    } catch (e) { send(res, e, next); }
  });
  router.post('/api/distribution/calendar/:id/draft', async (req, res, next) => {
    try { res.json(await ob().draftEntry(req.params.id)); } catch (e) { send(res, e, next); }
  });
  router.delete('/api/distribution/calendar/:id', (req, res, next) => {
    try {
      if (!ob().cancel(req.params.id)) return res.status(404).json({ error: 'not found or already drafted/cancelled' });
      res.json({ cancelled: true });
    } catch (e) { send(res, e, next); }
  });

  app.use(router);
}
