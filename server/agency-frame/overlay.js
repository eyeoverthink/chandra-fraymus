/**
 * Agency Frame P1 — OS hollow-frame overlay controller.
 *
 * Membership = granted desktop HWNDs already proven by the desktop broker
 * and docked into the Agency Frame session (surface desktop.session, honesty grant).
 * Capture / vision is limited to docked window bounds (not AABB gaps).
 *
 * Fail-closed:
 *   - no desktop broker / broker unhealthy → overlay unavailable
 *   - no Agency Frame session → gate inactive (compose with P0)
 *   - agency paused / overlay stopped → capture refused, chrome cleared
 *   - stale grants revalidated on every capture decision
 *
 * State is per-principal — never share membership/AABB across owners.
 */

import { dockedMembers, membershipOf, dockSurface, undockSurface, SLOT_ORDER } from './model.js';
import { isAuthorizingHonest } from './gate.js';
import { getSession } from './sessions.js';
import { createOverlayChrome, rimGeometry } from './overlay-chrome.js';

const DESKTOP_SURFACES = new Set(['desktop', 'desktop.session']);
/** Single-window rect limit (matches desktop driver). */
const MAX_WINDOW = 32768;
/** Union AABB may span multi-monitor virtual desktops. */
const MAX_UNION = 262144;

function fail(code, message, status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

/** Normalize / validate an integer rectangle (single window). */
export function normalizeRect(value, { maxSize = MAX_WINDOW } = {}) {
  if (!value || typeof value !== 'object') return null;
  const x = Number(value.x);
  const y = Number(value.y);
  const width = Number(value.width);
  const height = Number(value.height);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height)) return null;
  if (width <= 0 || height <= 0) return null;
  if (Math.abs(x) > 131072 || Math.abs(y) > 131072 || width > maxSize || height > maxSize) return null;
  return { x, y, width, height };
}

/** Axis-aligned bounding box union (allows multi-monitor spans). */
export function unionAabb(rects = []) {
  const list = (Array.isArray(rects) ? rects : []).map((r) => normalizeRect(r)).filter(Boolean);
  if (!list.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of list) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }
  return normalizeRect({
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  }, { maxSize: MAX_UNION });
}

/** True if `inner` is entirely inside `outer` (inclusive edges). */
export function rectInside(inner, outer) {
  const a = normalizeRect(inner, { maxSize: MAX_UNION });
  const b = normalizeRect(outer, { maxSize: MAX_UNION });
  if (!a || !b) return false;
  return a.x >= b.x
    && a.y >= b.y
    && a.x + a.width <= b.x + b.width
    && a.y + a.height <= b.y + b.height;
}

export function pointInside(point, rect) {
  const r = normalizeRect(rect, { maxSize: MAX_UNION });
  if (!r || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  const x = Number(point.x);
  const y = Number(point.y);
  return x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
}

/**
 * Capture geometry must lie entirely inside at least one docked window bound
 * (no AABB-gap authorization).
 */
export function coveredByMemberBounds(geometry, members, { point = false } = {}) {
  const list = Array.isArray(members) ? members : [];
  for (const m of list) {
    if (!m?.bounds) continue;
    if (point) {
      if (pointInside(geometry, m.bounds)) return m;
    } else if (rectInside(geometry, m.bounds)) {
      return m;
    }
  }
  return null;
}

function surfaceIsDesktop(surface) {
  const s = String(surface || '').toLowerCase();
  return DESKTOP_SURFACES.has(s) || s.startsWith('desktop.');
}

export function desktopDockMembers(session) {
  if (!session?.agencyActive) return [];
  return dockedMembers(session).filter(
    (m) => surfaceIsDesktop(m.surface) && isAuthorizingHonest(m.honest),
  );
}

/** Prefer an active preset slot for HWND docks (ecs has no preview). */
export function defaultDesktopSlot(session) {
  const prefer = ['preview', 'camera', 'terminal', 'code', 'methods'];
  for (const id of prefer) {
    if (session?.slots?.[id]?.active) return id;
  }
  for (const id of SLOT_ORDER) {
    if (session?.slots?.[id]?.active) return id;
  }
  return null;
}

/**
 * @param {object} opts
 * @param {object|null} opts.desktopBroker
 * @param {object} [opts.chrome]
 * @param {string} [opts.platform]
 * @param {() => number} [opts.now]
 * @param {(owner: string) => object|null} [opts.getSessionFor]
 */
export function createAgencyFrameOverlay(opts = {}) {
  const desktop = opts.desktopBroker ?? null;
  const platform = opts.platform || process.platform;
  const now = opts.now || Date.now;
  const chrome = opts.chrome || createOverlayChrome({ platform });
  const getSessionFor = opts.getSessionFor || ((owner) => getSession(owner));

  /** @type {Map<string, { desiredStarted: boolean, started: boolean, lastAabb: object|null, lastMembers: object[], lastError: string|null }>} */
  const byOwner = new Map();

  function ownerKey(owner) {
    return String(owner || 'local');
  }

  function stateFor(owner) {
    const key = ownerKey(owner);
    let s = byOwner.get(key);
    if (!s) {
      s = {
        desiredStarted: false,
        started: false,
        lastAabb: null,
        lastMembers: [],
        lastError: null,
      };
      byOwner.set(key, s);
    }
    return s;
  }

  function brokerAvailableSync() {
    return Boolean(desktop && typeof desktop.health === 'function' && typeof desktop.session === 'function');
  }

  async function brokerHealth() {
    if (!brokerAvailableSync()) {
      return { available: false, configured: false, reason: 'Desktop broker not wired' };
    }
    try {
      return await desktop.health();
    } catch (e) {
      console.error('agency-frame overlay broker health:', e.message);
      return { available: false, configured: false, reason: e.message };
    }
  }

  function grantBySessionId(sessionId) {
    if (!desktop || !sessionId) return null;
    try {
      return desktop.session(sessionId);
    } catch (e) {
      if (e.code === 'desktop_session_missing' || e.code === 'desktop_session_inactive') return null;
      console.error('agency-frame overlay grant lookup:', e.message);
      return null;
    }
  }

  function resolveMembership(session) {
    const docks = desktopDockMembers(session);
    const active = [];
    for (const dock of docks) {
      const sessionId = dock.meta?.sessionId || dock.meta?.grantSessionId || null;
      if (!sessionId) continue;
      const grant = grantBySessionId(sessionId);
      if (!grant || grant.state !== 'active') continue;
      active.push({
        slotId: dock.slotId,
        surface: dock.surface,
        label: dock.label,
        honest: dock.honest,
        sessionId: grant.sessionId,
        window: grant.window || null,
        expiresAt: grant.expiresAt || null,
        allowScreenshots: grant.allowScreenshots === true,
        bounds: null, // always refreshed from broker — never trust dock meta
      });
    }
    return active;
  }

  async function refreshBounds(members, { touchIdle = true } = {}) {
    const out = [];
    for (const m of members) {
      let bounds = null;
      if (desktop && typeof desktop.windowBounds === 'function') {
        try {
          bounds = normalizeRect(await desktop.windowBounds(m.sessionId, { touchIdle }));
        } catch (e) {
          console.error('agency-frame overlay windowBounds:', e.message);
          bounds = null;
        }
      }
      out.push({ ...m, bounds });
    }
    return out;
  }

  function publicStatus(owner, extra = {}) {
    const state = stateFor(owner);
    return {
      phase: 'P1',
      form: 'os-overlay',
      platform,
      owner: ownerKey(owner),
      started: state.started,
      desiredStarted: state.desiredStarted,
      brokerWired: brokerAvailableSync(),
      aabb: state.lastAabb,
      rim: state.lastAabb ? rimGeometry(state.lastAabb) : null,
      members: state.lastMembers.map((m) => ({
        slotId: m.slotId,
        sessionId: m.sessionId,
        label: m.label,
        window: m.window,
        bounds: m.bounds,
        expiresAt: m.expiresAt,
        allowScreenshots: m.allowScreenshots,
      })),
      memberCount: state.lastMembers.length,
      chrome: chrome.status(),
      capture: {
        mode: 'docked-window-bounds',
        note: 'Vision/capture limited to docked HWND bounds; AABB gaps and outside frame are invisible',
      },
      privacy: {
        spatial: true,
        defaultDeny: true,
        revokeReuse: 'Desktop grant revoke/expiry ends overlay membership for that HWND',
        noSessionBypass: true,
        perPrincipal: true,
      },
      nonGoals: [
        '16384D absorption',
        'Replace Constellation',
        'New MCP transport',
        'Full-desktop vision',
      ],
      ...(state.lastError ? { lastError: String(state.lastError).slice(0, 300) } : {}),
      ...extra,
    };
  }

  async function clearChromeFor(state) {
    state.started = false;
    await chrome.clear();
  }

  /**
   * Sync membership + AABB for one principal.
   * @param {string} owner
   * @param {{ redraw?: boolean, touchIdle?: boolean }} [opts]
   */
  async function sync(owner = 'local', { redraw = true, touchIdle = true } = {}) {
    const state = stateFor(owner);
    state.lastError = null;

    if (!brokerAvailableSync()) {
      state.lastMembers = [];
      state.lastAabb = null;
      await clearChromeFor(state);
      return publicStatus(owner, {
        ok: false,
        code: 'overlay_broker_unavailable',
        reason: 'No OS overlay without desktop broker',
      });
    }

    const health = await brokerHealth();
    if (!health.available) {
      state.lastMembers = [];
      state.lastAabb = null;
      await clearChromeFor(state);
      return publicStatus(owner, {
        ok: false,
        code: 'overlay_broker_unavailable',
        reason: health.reason || 'Desktop broker is not available — overlay fail-closed',
      });
    }

    let session = null;
    try {
      session = getSessionFor(ownerKey(owner));
    } catch (e) {
      state.lastError = e.message;
      state.lastMembers = [];
      state.lastAabb = null;
      await clearChromeFor(state);
      return publicStatus(owner, {
        ok: false,
        code: e.code || 'agency_frame_store',
        reason: e.message,
      });
    }

    if (!session) {
      state.lastMembers = [];
      state.lastAabb = null;
      await clearChromeFor(state);
      state.desiredStarted = false;
      return publicStatus(owner, {
        ok: true,
        code: 'no_session',
        note: 'No Agency Frame session — overlay inactive (membership gate inactive)',
      });
    }

    if (!session.agencyActive) {
      state.lastMembers = [];
      state.lastAabb = null;
      await clearChromeFor(state);
      return publicStatus(owner, {
        ok: true,
        code: 'agency_paused',
        agencyActive: false,
        note: 'Agency paused — overlay membership empty; capture refused (desiredStarted preserved for resume-via-sync)',
      });
    }

    const resolved = resolveMembership(session);
    state.lastMembers = await refreshBounds(resolved, { touchIdle });
    state.lastAabb = unionAabb(state.lastMembers.map((m) => m.bounds).filter(Boolean));

    // Resume-via-sync: if operator desired the overlay and agency is active again, restore chrome.
    const shouldRun = state.desiredStarted === true;
    if (!shouldRun) {
      if (state.started) await clearChromeFor(state);
      return publicStatus(owner, {
        ok: true,
        code: state.lastMembers.length ? 'overlay_synced' : 'overlay_empty_membership',
        agencyActive: true,
        frameMembership: membershipOf(session).map((m) => ({ surface: m.surface, honest: m.honest })),
      });
    }

    // Always clear chrome when membership empty (even if redraw:false).
    if (!state.lastMembers.length || !state.lastAabb) {
      await clearChromeFor(state);
      state.desiredStarted = true; // keep desire; operator can re-dock then sync/start
      return publicStatus(owner, {
        ok: true,
        code: 'overlay_empty_membership',
        agencyActive: true,
      });
    }

    if (redraw || !state.started) {
      const drawn = await chrome.draw(state.lastAabb);
      state.started = drawn?.ok !== false;
      if (drawn?.ok === false) {
        state.lastError = drawn.reason || 'chrome_draw_failed';
        state.started = false;
      }
    }

    return publicStatus(owner, {
      ok: true,
      code: 'overlay_synced',
      agencyActive: true,
      frameMembership: membershipOf(session).map((m) => ({ surface: m.surface, honest: m.honest })),
    });
  }

  async function start(owner = 'local') {
    if (!brokerAvailableSync()) {
      fail('overlay_broker_unavailable', 'No OS overlay if desktop broker is unavailable', 503);
    }
    const health = await brokerHealth();
    if (!health.available) {
      fail(
        'overlay_broker_unavailable',
        health.reason || 'Desktop broker is not available on this host — OS overlay refused',
        503,
      );
    }
    let session;
    try {
      session = getSessionFor(ownerKey(owner));
    } catch (e) {
      fail(e.code || 'agency_frame_store', e.message, e.status || 503);
    }
    if (!session) {
      fail('overlay_no_session', 'Open an Agency Frame session before starting the OS overlay', 409);
    }
    if (!session.agencyActive) {
      fail('overlay_agency_paused', 'Resume Agency Frame agency before starting the OS overlay', 409);
    }
    const state = stateFor(owner);
    state.desiredStarted = true;
    const status = await sync(owner, { redraw: true, touchIdle: true });
    return {
      ...status,
      started: state.started,
      code: state.lastMembers.length ? 'overlay_started' : 'overlay_started_empty',
    };
  }

  async function stop(owner = 'local') {
    const state = stateFor(owner);
    state.desiredStarted = false;
    await clearChromeFor(state);
    return publicStatus(owner, { ok: true, code: 'overlay_stopped' });
  }

  function dockGrant(owner, { sessionId, slotId, label, bounds: _ignoredBounds } = {}) {
    if (!brokerAvailableSync()) {
      fail('overlay_broker_unavailable', 'No OS overlay if desktop broker is unavailable', 503);
    }
    if (!sessionId || typeof sessionId !== 'string') {
      fail('overlay_grant_required', 'sessionId of an active desktop grant is required');
    }
    const grant = grantBySessionId(sessionId);
    if (!grant || grant.state !== 'active') {
      fail('overlay_grant_inactive', 'Desktop grant is missing, revoked, or expired — select the window again', 409);
    }
    let session;
    try {
      session = getSessionFor(ownerKey(owner));
    } catch (e) {
      fail(e.code || 'agency_frame_store', e.message, e.status || 503);
    }
    if (!session) {
      fail('overlay_no_session', 'Open an Agency Frame session before docking a HWND grant', 409);
    }
    const slot = slotId || defaultDesktopSlot(session);
    if (!slot) {
      fail('overlay_slot_required', 'No active Agency Frame slot available for HWND docking', 400);
    }
    // Bounds come from broker on sync — never persist caller-supplied rectangles.
    dockSurface(session, {
      slotId: slot,
      surface: 'desktop.session',
      label: String(label || grant.window?.title || `HWND grant ${sessionId.slice(0, 8)}`).slice(0, 200),
      source: 'overlay',
      honest: 'grant',
      meta: {
        sessionId: grant.sessionId,
        grantSessionId: grant.sessionId,
        window: grant.window || null,
        expiresAt: grant.expiresAt || null,
        allowScreenshots: grant.allowScreenshots === true,
      },
    }, now());
    return {
      sessionId: grant.sessionId,
      slotId: slot,
      window: grant.window,
      expiresAt: grant.expiresAt,
      bounds: null,
      note: 'Bounds refreshed from desktop broker on sync — caller bounds ignored',
    };
  }

  function undockGrant(owner, { slotId } = {}) {
    let session;
    try {
      session = getSessionFor(ownerKey(owner));
    } catch (e) {
      fail(e.code || 'agency_frame_store', e.message, e.status || 503);
    }
    if (!session) {
      fail('overlay_no_session', 'No Agency Frame session to undock', 409);
    }
    const slot = slotId || defaultDesktopSlot(session);
    if (!slot) {
      fail('overlay_slot_required', 'slotId is required', 400);
    }
    undockSurface(session, slot, now());
    return { slotId: slot, undocked: true };
  }

  /**
   * Live capture authorization for one principal.
   * Always re-resolves membership (no stale lastMembers authorization).
   * Screenshot permission is always enforced (not caller-bypassable).
   */
  async function checkCapture(owner, { rect, point, sessionId } = {}) {
    const base = { allowed: false, gated: true, mode: 'docked-window-bounds' };
    const state = stateFor(owner);

    if (rect && point) {
      return {
        ...base,
        code: 'overlay_geometry_ambiguous',
        reason: 'Provide either rect or point, not both',
      };
    }

    if (!brokerAvailableSync()) {
      return {
        ...base,
        code: 'overlay_broker_unavailable',
        reason: 'Capture refused — desktop broker unavailable',
      };
    }

    const health = await brokerHealth();
    if (!health.available) {
      state.lastMembers = [];
      state.lastAabb = null;
      await clearChromeFor(state);
      return {
        ...base,
        code: 'overlay_broker_unavailable',
        reason: health.reason || 'Desktop broker unhealthy — capture fail-closed',
      };
    }

    let session;
    try {
      session = getSessionFor(ownerKey(owner));
    } catch (e) {
      return { ...base, code: e.code || 'agency_frame_store', reason: e.message };
    }

    if (!session) {
      return {
        allowed: true,
        gated: false,
        code: 'no_session',
        mode: 'docked-window-bounds',
        note: 'No Agency Frame session — overlay capture policy inactive (P0 gate inactive)',
      };
    }

    if (!session.agencyActive) {
      return {
        ...base,
        code: 'agency_frame_paused',
        reason: 'Agency Frame is paused — capture refused until agency is resumed',
      };
    }

    if (!state.desiredStarted || !state.started) {
      return {
        ...base,
        code: 'overlay_stopped',
        reason: 'OS overlay is not started — capture refused until overlay/start (or resume-via-sync after start)',
      };
    }

    // Live membership — never authorize from stale cache alone.
    const resolved = resolveMembership(session);
    const members = await refreshBounds(resolved, { touchIdle: false });
    state.lastMembers = members;
    state.lastAabb = unionAabb(members.map((m) => m.bounds).filter(Boolean));

    if (!members.length) {
      await clearChromeFor(state);
      return {
        ...base,
        code: 'agency_frame_outside',
        reason: 'No authorizing docked HWND membership — capture outside AI scope',
        aabb: state.lastAabb,
      };
    }

    let targetMembers = members;
    if (sessionId) {
      targetMembers = members.filter((m) => m.sessionId === sessionId);
      if (!targetMembers.length) {
        return {
          ...base,
          code: 'agency_frame_outside',
          reason: 'Desktop grant is not in the current overlay membership (revoked, expired, or undocked)',
        };
      }
    }

    if (rect || point) {
      const covering = coveredByMemberBounds(rect || point, targetMembers, { point: Boolean(point) && !rect });
      if (!covering) {
        return {
          ...base,
          code: 'overlay_outside_bounds',
          reason: 'Capture geometry is outside docked HWND bounds (AABB gaps are not authorized)',
          aabb: state.lastAabb,
          rect: rect ? normalizeRect(rect, { maxSize: MAX_UNION }) : undefined,
          point: point ? { x: Number(point.x), y: Number(point.y) } : undefined,
        };
      }
      if (covering.allowScreenshots !== true) {
        return {
          ...base,
          code: 'overlay_screenshots_denied',
          reason: 'Docked grant covering this geometry does not allow screenshots',
          sessionId: covering.sessionId,
        };
      }
      return {
        allowed: true,
        gated: true,
        code: 'overlay_bounds_capture',
        mode: 'docked-window-bounds',
        aabb: state.lastAabb,
        sessionId: covering.sessionId,
        members: members.map((m) => m.sessionId),
      };
    }

    // Grant-scoped observe (no geometry): require the named grant (or any) to allow screenshots.
    const shotOk = targetMembers.filter((m) => m.allowScreenshots === true);
    if (!shotOk.length) {
      return {
        ...base,
        code: 'overlay_screenshots_denied',
        reason: 'Docked grant(s) do not allow screenshots',
        members: targetMembers.map((m) => m.sessionId),
      };
    }
    return {
      allowed: true,
      gated: true,
      code: 'overlay_member_capture',
      mode: 'docked-window-bounds',
      aabb: state.lastAabb,
      members: shotOk.map((m) => m.sessionId),
      note: 'Grant-scoped capture authorized only for screenshot-allowed docked HWNDs',
    };
  }

  /**
   * Hook for desktop.preview / desktop.observe image paths.
   * Resolves the principal that has this grant docked with overlay started.
   */
  async function checkDesktopCapture({ sessionId, bounds, owner = 'local' } = {}) {
    const key = ownerKey(owner);
    const decision = await checkCapture(key, {
      sessionId,
      rect: bounds || undefined,
    });
    return decision;
  }

  return {
    status: (owner = 'local') => publicStatus(owner),
    sync,
    start,
    stop,
    dockGrant,
    undockGrant,
    checkCapture,
    checkDesktopCapture,
    _state: (owner = 'local') => ({ ...stateFor(owner) }),
    _owners: () => [...byOwner.keys()],
  };
}

export { rimGeometry };
