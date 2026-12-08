/**
 * Agency Frame REST — P0 in-app hollow frame session + surface probes + gate check.
 * Sessions are keyed by authenticated principal (or "local" on loopback).
 */

import {
  contractDoc,
  createSession,
  publicSession,
  dockSurface,
  undockSurface,
  applyPreset,
  setAgencyActive,
  toggleAgency,
  PRESETS,
  clampLimit,
} from './model.js';
import { probeAllSurfaces, autoBindCheap } from './surfaces.js';
import {
  getOrCreateSession,
  getSession,
  setSession,
  resetSession as resetStoredSession,
} from './sessions.js';
import { checkAgencyFrameToolAccess, classifyGatedTool, GATED_FAMILIES } from './gate.js';

function principalKey(req) {
  return String(req?.principal?.userId || 'local');
}

export function installAgencyFrameRoutes(app, deps = {}) {
  const route = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  function getOrCreate(owner, { preset = 'ecs' } = {}) {
    return getOrCreateSession(owner, { preset });
  }

  async function surfaces() {
    return probeAllSurfaces(deps);
  }

  async function hydrate(session, auto = false) {
    const probed = await surfaces();
    if (auto) autoBindCheap(session, probed);
    return { session: publicSession(session), surfaces: probed };
  }

  app.get('/api/agency-frame', route(async (req, res) => {
    const session = getOrCreate(principalKey(req));
    res.json({
      ...contractDoc(),
      session: publicSession(session),
    });
  }));

  app.get('/api/agency-frame/surfaces', route(async (_req, res) => {
    res.json({ surfaces: await surfaces() });
  }));

  // Read-only: never mutates membership. Use POST .../bind for auto-dock.
  app.get('/api/agency-frame/session', route(async (req, res) => {
    const session = getOrCreate(principalKey(req));
    const probed = await surfaces();
    res.json({ session: publicSession(session), surfaces: probed });
  }));

  app.post('/api/agency-frame/session/bind', route(async (req, res) => {
    const session = getOrCreate(principalKey(req));
    res.json(await hydrate(session, true));
  }));

  app.post('/api/agency-frame/session', route(async (req, res) => {
    const owner = principalKey(req);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const preset = typeof body.preset === 'string' ? body.preset : 'ecs';
    if (!PRESETS[preset]) {
      res.status(400).json({ error: `Unknown preset: ${preset}` });
      return;
    }
    // Idempotent unless reset:true — retries must not wipe docks.
    if (!body.reset && getSession(owner)) {
      const existing = getSession(owner);
      res.json(await hydrate(existing, body.auto === true));
      return;
    }
    const session = createSession({ preset, owner });
    setSession(owner, session);
    res.status(201).json(await hydrate(session, body.auto !== false));
  }));

  app.post('/api/agency-frame/session/preset', route(async (req, res) => {
    const session = getOrCreate(principalKey(req));
    try {
      applyPreset(session, req.body?.preset);
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
      return;
    }
    // Commit preset immediately; probes are best-effort and bounded.
    const auto = req.body?.auto !== false;
    try {
      res.json(await hydrate(session, auto));
    } catch (e) {
      console.error('agency-frame preset hydrate:', e.message);
      res.json({ session: publicSession(session), surfaces: null, warning: e.message });
    }
  }));

  app.post('/api/agency-frame/session/agency', route(async (req, res) => {
    const session = getOrCreate(principalKey(req));
    if (req.body?.toggle === true) {
      toggleAgency(session);
      res.json({ session: publicSession(session) });
      return;
    }
    if (typeof req.body?.active !== 'boolean') {
      res.status(400).json({ error: 'active boolean required (or toggle:true)' });
      return;
    }
    setAgencyActive(session, req.body.active);
    res.json({ session: publicSession(session) });
  }));

  app.post('/api/agency-frame/session/dock', route(async (req, res) => {
    const session = getOrCreate(principalKey(req));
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
    const session = getOrCreate(principalKey(req));
    try {
      undockSurface(session, req.body?.slotId);
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
      return;
    }
    res.json({ session: publicSession(session) });
  }));

  // Introspection: would this tool be allowed under current membership / pause?
  app.get('/api/agency-frame/gate', route(async (req, res) => {
    const tool = typeof req.query.tool === 'string' ? req.query.tool : '';
    if (!tool) {
      res.status(400).json({ error: 'tool query param required' });
      return;
    }
    const group = typeof req.query.group === 'string' ? req.query.group : undefined;
    const mcp = req.query.mcp === '1' || req.query.mcp === 'true';
    const toolObj = {
      name: tool,
      ...(group ? { group } : {}),
      ...(mcp ? { _mcpServer: 'probe' } : {}),
    };
    const decision = checkAgencyFrameToolAccess(principalKey(req), tool, toolObj);
    res.json({
      tool,
      family: classifyGatedTool(tool, toolObj)?.id || null,
      families: Object.keys(GATED_FAMILIES),
      ...decision,
    });
  }));

  app.post('/api/agency-frame/gate/check', route(async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const tool = typeof body.tool === 'string' ? body.tool : '';
    if (!tool) {
      res.status(400).json({ error: 'tool is required' });
      return;
    }
    const toolObj = {
      name: tool,
      ...(typeof body.group === 'string' ? { group: body.group } : {}),
      ...(body.mcp || body._mcpServer ? { _mcpServer: String(body._mcpServer || body.mcp || 'probe') } : {}),
    };
    const decision = checkAgencyFrameToolAccess(principalKey(req), tool, toolObj);
    res.json({
      tool,
      family: classifyGatedTool(tool, toolObj)?.id || null,
      ...decision,
    });
  }));

  app.get('/api/agency-frame/runs', route(async (req, res) => {
    const limit = clampLimit(req.query.limit, 12);
    const userId = principalKey(req);
    // agent_runs is not principal-scoped in schema; only the local operator may list.
    if (userId !== 'local') {
      res.json({
        runs: [],
        honest: 'denied',
        note: 'Run listing is local-operator only until agent_runs is principal-scoped',
      });
      return;
    }
    if (typeof deps.listRecentRuns !== 'function') {
      res.json({ runs: [], honest: 'stub', note: 'Run history not wired' });
      return;
    }
    const runs = await deps.listRecentRuns({ limit, userId });
    // Strip goals/titles — only status pulse for the terminal strip.
    const safe = (Array.isArray(runs) ? runs : []).slice(0, limit).map((r) => ({
      id: r.id,
      status: r.status,
      label: r.label || 'agent',
      timestamp: r.timestamp || null,
    }));
    res.json({ runs: safe, honest: 'bound' });
  }));

  return {
    getSession: (owner = 'local') => getSession(owner),
    resetSession: (preset = 'ecs', owner = 'local') => resetStoredSession(preset, owner),
  };
}
