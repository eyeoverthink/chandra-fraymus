import { Router } from 'express';
import {
  initAnalyticsTables,
  recordMetrics,
  getTopPerformers,
  getAnalyticsByTopic,
  getAnalyticsOverview,
  generateInsights,
  getInsights,
  checkRecord,
} from './collector.js';
import { createYouTubeViews } from './youtube-views.js';

export function installAnalyticsRoutes(app, { memoryBridge, broadcast = () => {}, youtube = null } = {}) {
  const router = Router();
  const yt = youtube || createYouTubeViews();

  initAnalyticsTables();

  // a result a person typed in (source 'manual'); the body cannot claim another source
  router.post('/api/analytics/record', async (req, res, next) => {
    try {
      const c = checkRecord(req.body || {}, 'manual');
      if (!c.ok) return res.status(400).json({ error: c.error });
      const result = recordMetrics(c.value);
      broadcast('analytics', { type: 'metrics_recorded', platform: c.value.platform, topic: c.value.topic });
      res.status(201).json({ ...result, source: 'manual' });
    } catch (e) { next(e); }
  });

  // keyless YouTube views: watched channels' public feeds, and posted drafts matched to them
  router.get('/api/analytics/youtube', async (req, res, next) => {
    try { res.json(await yt.views({ fresh: req.query.fresh === '1' })); } catch (e) { next(e); }
  });
  router.post('/api/analytics/youtube/record', async (req, res, next) => {
    try {
      const { videoId, distributionRunId, topic } = req.body || {};
      const r = await yt.recordVideo({ videoId, distributionRunId, topic });
      broadcast('analytics', { type: 'metrics_recorded', platform: 'youtube', topic: r.title });
      res.status(201).json(r);
    } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); next(e); }
  });

  const limitOf = (v, d, max) => Math.min(max, Math.max(1, parseInt(v, 10) || d));
  router.get('/api/analytics/overview', (_req, res, next) => {
    try { res.json(getAnalyticsOverview()); } catch (e) { next(e); }
  });

  router.get('/api/analytics/top', (req, res, next) => {
    try {
      const platform = typeof req.query.platform === 'string' ? req.query.platform.slice(0, 30) : null;
      res.json({ top: getTopPerformers(platform, limitOf(req.query.limit, 10, 100)) });
    } catch (e) { next(e); }
  });

  router.get('/api/analytics/topic/:topic', (req, res, next) => {
    try { res.json({ analytics: getAnalyticsByTopic(String(req.params.topic).slice(0, 200), limitOf(req.query.limit, 20, 200)) }); } catch (e) { next(e); }
  });

  router.post('/api/analytics/insights', async (req, res, next) => {
    try {
      const result = await generateInsights(memoryBridge);
      if (result.insights.length > 0) {
        broadcast('analytics', { type: 'insights_generated', count: result.insights.length });
      }
      res.json(result);
    } catch (e) { next(e); }
  });

  router.get('/api/analytics/insights', (req, res, next) => {
    try { res.json({ insights: getInsights(limitOf(req.query.limit, 20, 100)) }); } catch (e) { next(e); }
  });

  app.use(router);
}
