/**
 * Agency Frame REST — P0 in-app hollow frame session + surface probes.
 */

import {
  contractDoc,
  createSession,
  publicSession,
  dockSurface,
  undockSurface,
  applyPreset,
  setAgencyActive,
  PRESETS,
  clampLimit,
} from './model.js';
import { probeAllSurfaces, autoBindCheap } from './surfaces.js';

export function installAgencyFrameRoutes(app, deps = {}) {
  const route = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  let session = createSession({ preset: 'ecs' });

  async function surfaces() {
    return probeAllSurfaces(deps);
  }

  async function hydrate(auto = true) {
    const probed = await surfaces();
    if (auto) autoBindCheap(session, probed);
    return { session: publicSession(session), surfaces: probed };
  }

  app.get('/api/agency-frame', route(async (_req, res) => {
    res.json({
      ...contractDoc(),
      session: publicSession(session),
    });
  }));

  app.get('/api/agency-frame/surfaces', route(async (_req, res) => {
    res.json({ surfaces: await surfaces() });
  }));

  app.get('/api/agency-frame/session', route(async (req, res) => {
    const auto = String(req.query.auto ?? '1') !== '0';
    res.json(await hydrate(auto));
  }));

  app.post('/api/agency-frame/session', route(async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const preset = typeof body.preset === 'string' ? body.preset : 'ecs';
    if (!PRESETS[preset]) {
      res.status(400).json({ error: `Unknown preset: ${preset}` });
      return;
    }
    session = createSession({ preset });
    const auto = body.auto !== false;
    res.status(201).json(await hydrate(auto));
  }));

  app.post('/api/agency-frame/session/preset', route(async (req, res) => {
    try {
      applyPreset(session, req.body?.preset);
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
      return;
    }
    const auto = req.body?.auto !== false;
    res.json(await hydrate(auto));
  }));

  app.post('/api/agency-frame/session/agency', route(async (req, res) => {
    if (typeof req.body?.active !== 'boolean') {
      res.status(400).json({ error: 'active boolean required' });
      return;
    }
    setAgencyActive(session, req.body.active);
    res.json({ session: publicSession(session) });
  }));

  app.post('/api/agency-frame/session/dock', route(async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    try {
      dockSurface(session, {
        slotId: body.slotId,
        surface: body.surface,
        label: body.label,
        source: body.source || 'manual',
        honest: body.honest || 'bound',
        meta: body.meta,
      });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
      return;
    }
    res.json({ session: publicSession(session) });
  }));

  app.post('/api/agency-frame/session/undock', route(async (req, res) => {
    try {
      undockSurface(session, req.body?.slotId);
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
      return;
    }
    res.json({ session: publicSession(session) });
  }));

  app.get('/api/agency-frame/runs', route(async (req, res) => {
    const limit = clampLimit(req.query.limit, 12);
    if (typeof deps.listRecentRuns !== 'function') {
      res.json({ runs: [], honest: 'stub', note: 'Run history not wired' });
      return;
    }
    const runs = await deps.listRecentRuns({ limit });
    res.json({ runs: Array.isArray(runs) ? runs.slice(0, limit) : [], honest: 'bound' });
  }));

  // expose for tests
  return {
    getSession: () => session,
    resetSession: (preset = 'ecs') => { session = createSession({ preset }); return session; },
  };
}
