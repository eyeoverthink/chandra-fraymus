import { Router } from 'express';
import {
  initTrendRadarTables, getTrends, countTrends, getTrendStats,
  dismissTrend, scanTrends, assessTrendForContent,
} from './radar.js';

/**
 * A scan is one local-model call that can take many minutes when the card is busy (742 s measured).
 * The route starts it in the background and answers at once; the panel follows GET /api/trends/scan.
 * One scan at a time: a second request while one runs gets the running one.
 */
export function createScanRunner(scan) {
  const state = { running: false, startedAt: null, finishedAt: null, result: null, error: null };
  let current = null;
  function start(opts) {
    if (current) return { started: false, ...view() };
    state.running = true; state.startedAt = Date.now(); state.finishedAt = null; state.error = null;
    current = Promise.resolve().then(() => scan(opts))
      .then(r => { state.result = { newTrends: r?.newTrends ?? 0, found: Array.isArray(r?.trends) ? r.trends.length : 0, totalTracked: r?.totalTracked ?? null, scanId: r?.scanId || null }; return r; })
      .catch(e => { state.error = e.message; console.error('[trend-radar] scan:', e.message); })
      .finally(() => { state.running = false; state.finishedAt = Date.now(); current = null; });
    return { started: true, ...view() };
  }
  const view = () => ({ ...state, elapsedMs: state.running && state.startedAt ? Date.now() - state.startedAt : null });
  return { start, view, wait: () => current };
}

export function installTrendRadarRoutes(app, { memoryBridge, broadcast } = {}) {
  initTrendRadarTables();
  const router = Router();
  const runner = createScanRunner(async (opts) => {
    const result = await scanTrends({ ...opts, memoryBridge });
    if (broadcast) broadcast('trend_radar', { type: 'scan_complete', newTrends: result.newTrends, total: result.totalTracked });
    return result;
  });

  router.get('/api/trends', (req, res, next) => {
    try {
      const q = req.query;
      const filter = {
        status: typeof q.status === 'string' && q.status ? q.status : undefined,
        category: typeof q.category === 'string' && q.category ? q.category : undefined,
        minRelevance: q.minRelevance,
        stale: ['hide', 'only'].includes(q.stale) ? q.stale : undefined,
      };
      const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 20));
      const offset = Math.max(0, parseInt(q.offset, 10) || 0);
      res.json({ trends: getTrends({ ...filter, limit, offset }), total: countTrends(filter), limit, offset });
    } catch (e) { next(e); }
  });

  router.get('/api/trends/stats', (req, res, next) => {
    try {
      res.json({ ...getTrendStats(), scan: runner.view() });
    } catch (e) { next(e); }
  });

  router.get('/api/trends/scan', (_req, res) => res.json(runner.view()));

  // 202 at once; `wait: true` keeps the old behaviour (answer when the scan is done).
  router.post('/api/trends/scan', async (req, res, next) => {
    try {
      const { niche, wait } = req.body || {};
      const r = runner.start({ niche: typeof niche === 'string' ? niche.slice(0, 300) : undefined });
      if (wait === true) {
        await runner.wait();
        return res.json(runner.view());
      }
      res.status(202).json(r);
    } catch (e) { next(e); }
  });

  router.post('/api/trends/:id/assess', async (req, res, next) => {
    try {
      const result = await assessTrendForContent(req.params.id, { memoryBridge });
      if (result.error) return res.status(404).json(result);
      res.json(result);
    } catch (e) { next(e); }
  });

  router.post('/api/trends/:id/dismiss', (req, res, next) => {
    try {
      const ok = dismissTrend(req.params.id);
      if (ok && broadcast) broadcast('trend_radar', { type: 'trend_dismissed', id: req.params.id });
      res.status(ok ? 200 : 404).json({ dismissed: ok, ...(ok ? {} : { error: 'trend not found' }) });
    } catch (e) { next(e); }
  });

  app.use(router);
}
