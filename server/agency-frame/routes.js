/**
 * Agency Frame REST — P0 in-app hollow frame session + surface probes + gate check
 * + P1 OS overlay (membership/AABB/capture; Windows rim chrome).
 * Sessions are keyed by authenticated principal (or "local" on loopback).
 * GET reads never create a session (avoids activating the membership gate by accident).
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
  touchSession,
} from './sessions.js';
import { checkAgencyFrameToolAccess, classifyGatedTool, GATED_FAMILIES, honestForDock } from './gate.js';
import { createAgencyFrameOverlay } from './overlay.js';

function principalKey(req) {
  return String(req?.principal?.userId || 'local');
}

export function installAgencyFrameRoutes(app, deps = {}) {
  const route = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  const overlay = deps.overlay || createAgencyFrameOverlay({
    desktopBroker: deps.desktopBroker ?? null,
    platform: deps.platform,
    chrome: deps.overlayChrome,
    getSessionFor: (owner) => getSession(owner),
  });

  function getOrCreate(owner, { preset = 'ecs' } = {}) {
    return getOrCreateSession(owner, { preset });
  }

  async function surfaces() {
    return probeAllSurfaces(deps);
  }

  async function hydrate(session, auto = false, owner = session?.owner || 'local') {
    const probed = await surfaces();
    // Re-bind to the live cache entry after await (persist rollback may have replaced it).
    const live = getSession(owner) || getOrCreate(owner) || session;
    if (auto) autoBindCheap(live, probed);
    touchSession(owner);
    return { session: publicSession(getSession(owner) || live), surfaces: probed };
  }

  // Contract + optional existing session — never creates / activates a frame.
  app.get('/api/agency-frame', route(async (req, res) => {
    const session = getSession(principalKey(req));
    res.json({
      ...contractDoc(),
      session: session ? publicSession(session) : null,
    });
  }));

  app.get('/api/agency-frame/surfaces', route(async (_req, res) => {
    res.json({ surfaces: await surfaces() });
  }));

  // Read-only: never creates a session or mutates membership. Use POST .../bind to activate.
  app.get('/api/agency-frame/session', route(async (req, res) => {
    const session = getSession(principalKey(req));
    const probed = await surfaces();
    res.json({
      session: session ? publicSession(session) : null,
      surfaces: probed,
    });
  }));

  app.post('/api/agency-frame/session/bind', route(async (req, res) => {
    const owner = principalKey(req);
    const session = getOrCreate(owner);
    res.json(await hydrate(session, true, owner));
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
      res.json(await hydrate(existing, body.auto === true, owner));
      return;
    }
    const session = createSession({ preset, owner });
    setSession(owner, session);
    res.status(201).json(await hydrate(session, body.auto !== false, owner));
  }));

  app.post('/api/agency-frame/session/preset', route(async (req, res) => {
    const owner = principalKey(req);
    const session = getOrCreate(owner);
    try {
      applyPreset(session, req.body?.preset);
      touchSession(owner);
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
      return;
    }
    const auto = req.body?.auto !== false;
    try {
      res.json(await hydrate(session, auto, owner));
    } catch (e) {
      console.error('agency-frame preset hydrate:', e.message);
      res.json({ session: publicSession(session), surfaces: null, warning: e.message });
    }
  }));

  app.post('/api/agency-frame/session/agency', route(async (req, res) => {
    const owner = principalKey(req);
    const session = getOrCreate(owner);
    if (req.body?.toggle === true) {
      toggleAgency(session);
      touchSession(owner);
      res.json({ session: publicSession(session) });
      return;
    }
    if (typeof req.body?.active !== 'boolean') {
      res.status(400).json({ error: 'active boolean required (or toggle:true)' });
      return;
    }
    setAgencyActive(session, req.body.active);
    touchSession(owner);
    res.json({ session: publicSession(session) });
  }));

  app.post('/api/agency-frame/session/dock', route(async (req, res) => {
    const owner = principalKey(req);
    getOrCreate(owner);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    try {
      // Authorizing honesty comes from live probes — never trust caller-supplied bound/live/grant alone.
      const probed = await surfaces();
      // Re-fetch after await so we mutate the live cache entry (not a detached pre-probe object).
      const session = getOrCreate(owner);
      const honest = honestForDock(body.surface, probed, body.honest);
      dockSurface(session, {
        slotId: body.slotId,
        surface: body.surface,
        label: body.label,
        source: body.source || 'manual',
        honest,
        meta: body.meta,
      });
      touchSession(owner);
      res.json({ session: publicSession(getSession(owner) || session) });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
    }
  }));

  app.post('/api/agency-frame/session/undock', route(async (req, res) => {
    const owner = principalKey(req);
    const session = getOrCreate(owner);
    try {
      undockSurface(session, req.body?.slotId);
      touchSession(owner);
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

  // ── P1 OS overlay ──────────────────────────────────────────────────────────
  app.get('/api/agency-frame/overlay', route(async (req, res) => {
    const owner = principalKey(req);
    // Read-only status: sync membership without renewing grant idle expiry.
    // Still clears chrome when membership becomes empty (even with redraw:false).
    const status = await overlay.sync(owner, { redraw: false, touchIdle: false });
    res.json(status);
  }));

  app.post('/api/agency-frame/overlay/start', route(async (req, res) => {
    try {
      const status = await overlay.start(principalKey(req));
      res.json(status);
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message, code: e.code || 'overlay_error' });
    }
  }));

  app.post('/api/agency-frame/overlay/stop', route(async (req, res) => {
    res.json(await overlay.stop(principalKey(req)));
  }));

  app.post('/api/agency-frame/overlay/sync', route(async (req, res) => {
    const redraw = req.body?.redraw !== false;
    // Resume-via-sync restores chrome when desiredStarted was set by a prior start.
    res.json(await overlay.sync(principalKey(req), { redraw, touchIdle: true }));
  }));

  app.post('/api/agency-frame/overlay/dock', route(async (req, res) => {
    const owner = principalKey(req);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    try {
      const docked = overlay.dockGrant(owner, {
        sessionId: body.sessionId,
        slotId: body.slotId, // default chosen from active preset slots
        label: body.label,
        // caller bounds ignored — broker is source of truth
      });
      touchSession(owner);
      const status = await overlay.sync(owner, { redraw: true, touchIdle: true });
      res.json({ docked, overlay: status, session: publicSession(getSession(owner)) });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message, code: e.code || 'overlay_error' });
    }
  }));

  app.post('/api/agency-frame/overlay/undock', route(async (req, res) => {
    const owner = principalKey(req);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    try {
      const undocked = overlay.undockGrant(owner, { slotId: body.slotId });
      touchSession(owner);
      const status = await overlay.sync(owner, { redraw: true, touchIdle: true });
      res.json({ undocked, overlay: status, session: publicSession(getSession(owner)) });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message, code: e.code || 'overlay_error' });
    }
  }));

  app.post('/api/agency-frame/overlay/capture-check', route(async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    // Screenshot permission is always enforced — callers cannot disable it.
    const decision = await overlay.checkCapture(principalKey(req), {
      rect: body.rect,
      point: body.point,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
    });
    res.status(decision.allowed ? 200 : 403).json(decision);
  }));

  return {
    getSession: (owner = 'local') => getSession(owner),
    resetSession: (preset = 'ecs', owner = 'local') => resetStoredSession(preset, owner),
    overlay,
  };
}
