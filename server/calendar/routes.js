import { Router } from 'express';
import {
  initSmartCalendarTables, getCalendar, scheduleItem, updateItemStatus,
  cancelItem, getCalendarStats, learnTimingPatterns, suggestSchedule,
} from './smart-calendar.js';

export function installCalendarRoutes(app, { memoryBridge, broadcast } = {}) {
  initSmartCalendarTables();
  const router = Router();

  router.get('/api/calendar', (req, res, next) => {
    try {
      const { status, from, to, limit } = req.query;
      const items = getCalendar({
        status: status || undefined,
        from: from ? parseInt(from) : undefined,
        to: to ? parseInt(to) : undefined,
        limit: Math.min(200, Math.max(1, parseInt(limit, 10) || 50)),
      });
      res.json({ items });
    } catch (e) { next(e); }
  });

  router.get('/api/calendar/stats', (req, res, next) => {
    try {
      res.json(getCalendarStats());
    } catch (e) { next(e); }
  });

  router.post('/api/calendar/schedule', (req, res, next) => {
    try {
      const b = req.body || {};
      if (!b.topic || typeof b.topic !== 'string') return res.status(400).json({ error: 'topic required' });
      const result = scheduleItem({ ...b, topic: b.topic.slice(0, 300), scheduledAt: Number.isFinite(Number(b.scheduledAt)) ? Number(b.scheduledAt) : undefined, platforms: Array.isArray(b.platforms) ? b.platforms.map(String).slice(0, 10) : undefined });
      if (broadcast) broadcast('calendar', { type: 'scheduled', id: result.id, topic: req.body.topic });
      res.json(result);
    } catch (e) { next(e); }
  });

  router.post('/api/calendar/:id/status', (req, res, next) => {
    try {
      const body = req.body || {};
      const ok = updateItemStatus(req.params.id, body.status, { outcome: typeof body.outcome === 'string' ? body.outcome.slice(0, 500) : undefined });
      if (ok && broadcast) broadcast('calendar', { type: 'status', id: req.params.id, status: body.status });
      res.status(ok ? 200 : 404).json({ updated: ok, ...(ok ? {} : { error: 'calendar item not found' }) });
    } catch (e) {
      if (e.status === 400) return res.status(400).json({ error: e.message });
      next(e);
    }
  });

  router.delete('/api/calendar/:id', (req, res, next) => {
    try {
      const ok = cancelItem(req.params.id);
      if (ok && broadcast) broadcast('calendar', { type: 'cancelled', id: req.params.id });
      res.json({ cancelled: ok });
    } catch (e) { next(e); }
  });

  router.post('/api/calendar/learn-patterns', async (req, res, next) => {
    try {
      const result = await learnTimingPatterns();
      res.json(result);
    } catch (e) { next(e); }
  });

  router.post('/api/calendar/suggest', async (req, res, next) => {
    try {
      const { count, daysAhead } = req.body || {};
      const result = await suggestSchedule({ count, daysAhead, memoryBridge });
      if (broadcast) broadcast('calendar', { type: 'suggestions', count: result.suggestions?.length || 0 });
      res.json(result);
    } catch (e) { next(e); }
  });

  app.use(router);
}
