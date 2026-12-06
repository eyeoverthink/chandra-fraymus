import { Router } from 'express';
import {
  initLearningLoopTables, attributeRevenue, getRevenueSummary, getRevenueByTopic,
  getRevenueByPlatform, processShopifyWebhook, generateDecisions, getDecisions,
  markDecisionApplied, pollShopifyOrders,
} from './learning-loop.js';
import { measureAll, ensureDecisionColumns } from './learning-loop-measure.js';
import { shopifyHeaders, shopifyBase } from './shared.js';

const POLL_MS = Math.max(15 * 60_000, parseInt(process.env.LEARNING_LOOP_POLL_MS, 10) || 6 * 3_600_000);
let pollTimer = null, firstPoll = null;

/** Read Shopify orders every POLL_MS (read-only). Off under the test runner, with CHANDRA_NO_LOOPS=1,
 *  LEARNING_LOOP_POLL=0, or when no Shopify credentials are set. */
export function startLearningLoopPoller({ broadcast, memoryBridge } = {}) {
  if (pollTimer || process.env.NODE_TEST_CONTEXT || process.env.CHANDRA_NO_LOOPS === '1' || process.env.LEARNING_LOOP_POLL === '0') return false;
  if (!shopifyHeaders() || !shopifyBase()) return false;
  const run = () => pollShopifyOrders({ broadcast, memoryBridge, trigger: 'timer' })
    .then(r => { if (r.error) console.error('[learning-loop] poll:', r.error); })
    .catch(e => console.error('[learning-loop] poll:', e.message));
  firstPoll = setTimeout(run, 3 * 60_000); firstPoll.unref?.();
  pollTimer = setInterval(run, POLL_MS); pollTimer.unref?.();
  return true;
}
export function stopLearningLoopPoller() {
  if (firstPoll) clearTimeout(firstPoll);
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = firstPoll = null;
}

export function installLearningLoopRoutes(app, { memoryBridge, broadcast } = {}) {
  initLearningLoopTables();
  ensureDecisionColumns();
  const router = Router();

  // Everything the panel shows, measured: revenue, agents, makers, the world.
  router.get('/api/commerce/learning/measure', (req, res, next) => {
    try {
      const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 7));
      res.json({ ...measureAll({ days }), poller: { on: !!pollTimer, everyMs: POLL_MS } });
    } catch (e) { next(e); }
  });

  router.get('/api/commerce/revenue/summary', (req, res, next) => {
    try {
      res.json(getRevenueSummary());
    } catch (e) { next(e); }
  });

  router.get('/api/commerce/revenue/by-topic', (req, res, next) => {
    try {
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
      res.json({ topics: getRevenueByTopic(limit) });
    } catch (e) { next(e); }
  });

  router.get('/api/commerce/revenue/by-platform', (req, res, next) => {
    try {
      res.json({ platforms: getRevenueByPlatform() });
    } catch (e) { next(e); }
  });

  router.post('/api/commerce/revenue/attribute', async (req, res, next) => {
    try {
      const result = attributeRevenue(req.body);
      if (broadcast) broadcast('commerce', { type: 'revenue_attribution', ...result });
      res.json(result);
    } catch (e) { next(e); }
  });

  router.post('/api/commerce/webhook/shopify-order', async (req, res, next) => {
    try {
      const result = await processShopifyWebhook(req.body, { broadcast, memoryBridge });
      res.json(result);
    } catch (e) { next(e); }
  });

  router.post('/api/commerce/learning/decisions', async (req, res, next) => {
    try {
      const result = await generateDecisions({ memoryBridge, broadcast, useModel: req.body?.useModel === true });
      res.json(result);
    } catch (e) { next(e); }
  });

  router.get('/api/commerce/learning/decisions', (req, res, next) => {
    try {
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
      res.json({ decisions: getDecisions(limit) });
    } catch (e) { next(e); }
  });

  router.post('/api/commerce/learning/decisions/:id/apply', async (req, res, next) => {
    try {
      const r = await markDecisionApplied(req.params.id);
      if (!r.applied) return res.status(r.status || 400).json({ error: r.reason, ...r });
      if (broadcast) broadcast('commerce', { type: 'learning_loop_applied', id: req.params.id, outcome: r.outcome });
      res.json(r);
    } catch (e) { next(e); }
  });

  router.post('/api/commerce/revenue/poll-shopify', async (req, res, next) => {
    try {
      const result = await pollShopifyOrders({ broadcast, memoryBridge, trigger: 'manual' });
      res.json(result);
    } catch (e) { next(e); }
  });

  app.use(router);
  startLearningLoopPoller({ broadcast, memoryBridge });
}
