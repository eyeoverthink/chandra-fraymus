/**
 * Agency Frame P1 — OS hollow-frame overlay controller.
 *
 * Membership = granted desktop HWNDs already proven by the desktop broker
 * and docked into the Agency Frame session (surface desktop.session, honesty grant).
 * Capture / vision is limited to the AABB of those docked grants.
 * Outside the frame stays invisible to the model.
 *
 * Fail-closed:
 *   - no desktop broker → overlay unavailable (no chrome, no capture path)
 *   - broker health unavailable → cannot start chrome
 *   - no Agency Frame session → gate inactive (compose with P0; do not invent session)
 *   - agency paused → membership empty, capture refused, chrome cleared
 *
 * Platform: Windows draws rim chrome; Linux/macOS keep logical AABB + capture
 * enforcement with an honest chrome no-op.
 */

import { dockedMembers, membershipOf, dockSurface, undockSurface } from './model.js';
import { isAuthorizingHonest } from './gate.js';
import { getSession } from './sessions.js';
import { createOverlayChrome, rimGeometry } from './overlay-chrome.js';

const DESKTOP_SURFACES = new Set(['desktop', 'desktop.session']);

function fail(code, message, status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

/** Normalize / validate an integer rectangle. */
export function normalizeRect(value) {
  if (!value || typeof value !== 'object') return null;
  const x = Number(value.x);
  const y = Number(value.y);
  const width = Number(value.width);
  const height = Number(value.height);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height)) return null;
  if (width <= 0 || height <= 0) return null;
  if (Math.abs(x) > 131072 || Math.abs(y) > 131072 || width > 32768 || height > 32768) return null;
  return { x, y, width, height };
}

/** Axis-aligned bounding box union of rectangles. */
export function unionAabb(rects = []) {
  const list = (Array.isArray(rects) ? rects : []).map(normalizeRect).filter(Boolean);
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
  });
}

/** True if `inner` is entirely inside `outer` (inclusive edges). */
export function rectInside(inner, outer) {
  const a = normalizeRect(inner);
  const b = normalizeRect(outer);
  if (!a || !b) return false;
  return a.x >= b.x
    && a.y >= b.y
    && a.x + a.width <= b.x + b.width
    && a.y + a.height <= b.y + b.height;
}

/** True if point lies inside rect (inclusive left/top, exclusive right/bottom for edges of zero-area). */
export function pointInside(point, rect) {
  const r = normalizeRect(rect);
  if (!r || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  const x = Number(point.x);
  const y = Number(point.y);
  return x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
}

function surfaceIsDesktop(surface) {
  const s = String(surface || '').toLowerCase();
  return DESKTOP_SURFACES.has(s) || s.startsWith('desktop.');
}

/**
 * Docked desktop membership entries from a frame session (authorizing honesty only).
 */
export function desktopDockMembers(session) {
  if (!session?.agencyActive) return [];
  return dockedMembers(session).filter(
    (m) => surfaceIsDesktop(m.surface) && isAuthorizingHonest(m.honest),
  );
}

/**
 * Create the overlay controller.
 *
 * @param {object} opts
 * @param {object|null} opts.desktopBroker — createDesktopBroker() instance or null
 * @param {object} [opts.chrome] — createOverlayChrome() instance
 * @param {string} [opts.platform]
 * @param {() => number} [opts.now]
 * @param {(owner: string) => object|null} [opts.getSessionFor] — injectable session lookup
 */
export function createAgencyFrameOverlay(opts = {}) {
  const desktop = opts.desktopBroker ?? null;
  const platform = opts.platform || process.platform;
  const now = opts.now || Date.now;
  const chrome = opts.chrome || createOverlayChrome({ platform });
  const getSessionFor = opts.getSessionFor || ((owner) => getSession(owner));

  let started = false;
  let lastAabb = null;
  let lastMembers = [];
  let lastOwner = null;
  let lastError = null;

  function brokerAvailableSync() {
    // Synchronous availability: presence of broker API. Live health is checked async on start/sync.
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

  function listActiveGrants() {
    if (!desktop) return [];
    if (typeof desktop.listActive === 'function') {
      try {
        return desktop.listActive() || [];
      } catch (e) {
        console.error('agency-frame overlay listActive:', e.message);
        return [];
      }
    }
    return [];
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

  /**
   * Resolve docked desktop grants that are still active in the broker.
   * Expired/revoked grants are dropped from effective membership (revoke/expiry reused).
   */
  function resolveMembership(session) {
    const docks = desktopDockMembers(session);
    const active = [];
    for (const dock of docks) {
      const sessionId = dock.meta?.sessionId || dock.meta?.grantSessionId || null;
      if (!sessionId) {
        // Dock without a grant id cannot authorize OS capture.
        continue;
      }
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
        bounds: normalizeRect(dock.meta?.bounds) || null,
      });
    }
    return active;
  }

  async function refreshBounds(members) {
    const out = [];
    for (const m of members) {
      let bounds = m.bounds;
      if (!bounds && desktop && typeof desktop.windowBounds === 'function') {
        try {
          bounds = normalizeRect(await desktop.windowBounds(m.sessionId));
        } catch (e) {
          console.error('agency-frame overlay windowBounds:', e.message);
          bounds = null;
        }
      }
      out.push({ ...m, bounds });
    }
    return out;
  }

  function publicStatus(extra = {}) {
    const healthPromiseNote = lastError;
    return {
      phase: 'P1',
      form: 'os-overlay',
      platform,
      started,
      brokerWired: brokerAvailableSync(),
      aabb: lastAabb,
      rim: lastAabb ? rimGeometry(lastAabb) : null,
      members: lastMembers.map((m) => ({
        slotId: m.slotId,
        sessionId: m.sessionId,
        label: m.label,
        window: m.window,
        bounds: m.bounds,
        expiresAt: m.expiresAt,
        allowScreenshots: m.allowScreenshots,
      })),
      memberCount: lastMembers.length,
      owner: lastOwner,
      chrome: chrome.status(),
      capture: {
        mode: 'frame-aabb-only',
        note: 'Vision/capture limited to docked HWND AABB; outside frame is invisible to the model',
      },
      privacy: {
        spatial: true,
        defaultDeny: true,
        revokeReuse: 'Desktop grant revoke/expiry ends overlay membership for that HWND',
        noSessionBypass: true,
      },
      nonGoals: [
        '16384D absorption',
        'Replace Constellation',
        'New MCP transport',
        'Full-desktop vision',
      ],
      ...(healthPromiseNote ? { lastError: String(healthPromiseNote).slice(0, 300) } : {}),
      ...extra,
    };
  }

  /**
   * Sync membership + AABB from the principal's Agency Frame session.
   * Does not create a session (preserves P0 "no session ⇒ gate inactive").
   */
  async function sync(owner = 'local', { redraw = true } = {}) {
    lastOwner = String(owner || 'local');
    lastError = null;

    if (!brokerAvailableSync()) {
      lastMembers = [];
      lastAabb = null;
      if (started) {
        await chrome.clear();
        started = false;
      }
      return publicStatus({
        ok: false,
        code: 'overlay_broker_unavailable',
        reason: 'No OS overlay without desktop broker',
      });
    }

    let session = null;
    try {
      session = getSessionFor(lastOwner);
    } catch (e) {
      lastError = e.message;
      lastMembers = [];
      lastAabb = null;
      await chrome.clear();
      started = false;
      return publicStatus({
        ok: false,
        code: e.code || 'agency_frame_store',
        reason: e.message,
      });
    }

    if (!session) {
      lastMembers = [];
      lastAabb = null;
      if (started) await chrome.clear();
      started = false;
      return publicStatus({
        ok: true,
        code: 'no_session',
        note: 'No Agency Frame session — overlay inactive (membership gate inactive)',
      });
    }

    if (!session.agencyActive) {
      lastMembers = [];
      lastAabb = null;
      if (started) await chrome.clear();
      // Keep started flag false while paused — resume requires explicit start/sync with active agency.
      started = false;
      return publicStatus({
        ok: true,
        code: 'agency_paused',
        agencyActive: false,
        note: 'Agency paused — overlay membership empty; capture refused',
      });
    }

    const resolved = resolveMembership(session);
    lastMembers = await refreshBounds(resolved);
    lastAabb = unionAabb(lastMembers.map((m) => m.bounds).filter(Boolean));

    if (started && redraw) {
      if (lastAabb) await chrome.draw(lastAabb);
      else await chrome.clear();
    }

    return publicStatus({
      ok: true,
      code: lastMembers.length ? 'overlay_synced' : 'overlay_empty_membership',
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
    // Session must already exist — do not create one (would activate P0 gate accidentally).
    let session;
    try {
      session = getSessionFor(String(owner || 'local'));
    } catch (e) {
      fail(e.code || 'agency_frame_store', e.message, e.status || 503);
    }
    if (!session) {
      fail('overlay_no_session', 'Open an Agency Frame session before starting the OS overlay', 409);
    }
    if (!session.agencyActive) {
      fail('overlay_agency_paused', 'Resume Agency Frame agency before starting the OS overlay', 409);
    }
    started = true;
    const status = await sync(owner, { redraw: true });
    return { ...status, started: true, code: status.code === 'overlay_empty_membership' ? 'overlay_started_empty' : 'overlay_started' };
  }

  async function stop(owner = 'local') {
    lastOwner = String(owner || 'local');
    started = false;
    await chrome.clear();
    return publicStatus({ ok: true, code: 'overlay_stopped' });
  }

  /**
   * Dock an existing desktop grant into the frame (docking = granting reuse).
   * Requires an active broker grant; does not create new HWND authority.
   */
  function dockGrant(owner, { sessionId, slotId = 'preview', label, bounds } = {}) {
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
      session = getSessionFor(String(owner || 'local'));
    } catch (e) {
      fail(e.code || 'agency_frame_store', e.message, e.status || 503);
    }
    if (!session) {
      fail('overlay_no_session', 'Open an Agency Frame session before docking a HWND grant', 409);
    }
    const rect = normalizeRect(bounds);
    dockSurface(session, {
      slotId,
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
        ...(rect ? { bounds: rect } : {}),
      },
    }, now());
    return {
      sessionId: grant.sessionId,
      slotId,
      window: grant.window,
      expiresAt: grant.expiresAt,
      bounds: rect,
    };
  }

  function undockGrant(owner, { slotId = 'preview' } = {}) {
    let session;
    try {
      session = getSessionFor(String(owner || 'local'));
    } catch (e) {
      fail(e.code || 'agency_frame_store', e.message, e.status || 503);
    }
    if (!session) {
      fail('overlay_no_session', 'No Agency Frame session to undock', 409);
    }
    undockSurface(session, slotId, now());
    return { slotId, undocked: true };
  }

  /**
   * Capture / vision authorization against the frame AABB + docked membership.
   * Outside frame → refused. No session / not started → refuse when an overlay
   * policy is being asked; callers that want P0-only behavior use the gate.
   */
  function checkCapture(owner, { rect, point, requireScreenshots = true } = {}) {
    const base = {
      allowed: false,
      gated: true,
      mode: 'frame-aabb-only',
    };

    if (!brokerAvailableSync()) {
      return {
        ...base,
        code: 'overlay_broker_unavailable',
        reason: 'Capture refused — desktop broker unavailable (no OS overlay / no HWND membership)',
      };
    }

    let session;
    try {
      session = getSessionFor(String(owner || 'local'));
    } catch (e) {
      return {
        ...base,
        code: e.code || 'agency_frame_store',
        reason: e.message,
      };
    }

    if (!session) {
      return {
        allowed: true,
        gated: false,
        code: 'no_session',
        mode: 'frame-aabb-only',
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

    // Prefer live synced members; fall back to resolving now.
    const members = lastOwner === String(owner || 'local') && lastMembers.length
      ? lastMembers
      : resolveMembership(session);

    if (!members.length) {
      return {
        ...base,
        code: 'agency_frame_outside',
        reason: 'No authorizing docked HWND membership — capture outside AI scope',
        aabb: lastAabb,
      };
    }

    if (requireScreenshots && members.every((m) => m.allowScreenshots !== true)) {
      return {
        ...base,
        code: 'overlay_screenshots_denied',
        reason: 'Docked grants do not allow screenshots',
        members: members.map((m) => m.sessionId),
      };
    }

    const aabb = lastAabb || unionAabb(members.map((m) => m.bounds).filter(Boolean));
    if (!aabb) {
      return {
        ...base,
        code: 'overlay_aabb_unknown',
        reason: 'Frame AABB unknown — refresh overlay sync after docking grants with bounds',
        members: members.map((m) => m.sessionId),
      };
    }

    if (rect) {
      if (!rectInside(rect, aabb)) {
        return {
          ...base,
          code: 'overlay_outside_aabb',
          reason: 'Capture rect is outside the Agency Frame AABB — outside frame stays invisible',
          aabb,
          rect: normalizeRect(rect),
        };
      }
    } else if (point) {
      if (!pointInside(point, aabb)) {
        return {
          ...base,
          code: 'overlay_outside_aabb',
          reason: 'Capture point is outside the Agency Frame AABB — outside frame stays invisible',
          aabb,
          point: { x: Number(point.x), y: Number(point.y) },
        };
      }
    } else {
      // No geometry supplied: membership alone authorizes selected-window capture
      // (desktop broker already scopes to the granted HWND). Still refuse if AABB
      // is required by caller — here we allow grant-scoped observe.
      return {
        allowed: true,
        gated: true,
        code: 'overlay_member_capture',
        mode: 'frame-aabb-only',
        aabb,
        members: members.map((m) => m.sessionId),
        note: 'Grant-scoped capture authorized; pixels outside AABB must not be supplied',
      };
    }

    return {
      allowed: true,
      gated: true,
      code: 'overlay_aabb_capture',
      mode: 'frame-aabb-only',
      aabb,
      members: members.map((m) => m.sessionId),
    };
  }

  return {
    status: () => publicStatus(),
    sync,
    start,
    stop,
    dockGrant,
    undockGrant,
    checkCapture,
    /** Test/helpers */
    _state: () => ({ started, lastAabb, lastMembers, lastOwner }),
  };
}

export { rimGeometry };
