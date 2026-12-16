import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  createSession,
  dockSurface,
  setAgencyActive,
  contractDoc,
} from '../server/agency-frame/model.js';
import {
  clearAllSessions,
  setSession,
  getSession,
  touchSession,
} from '../server/agency-frame/sessions.js';
import {
  createAgencyFrameOverlay,
  unionAabb,
  rectInside,
  pointInside,
  normalizeRect,
  desktopDockMembers,
} from '../server/agency-frame/overlay.js';
import { rimGeometry, createOverlayChrome } from '../server/agency-frame/overlay-chrome.js';
import { installAgencyFrameRoutes } from '../server/agency-frame/routes.js';
import { apiScopeFor } from '../server/mcp/auth.js';

const AABB_A = { x: 100, y: 200, width: 400, height: 300 };
const AABB_B = { x: 450, y: 350, width: 200, height: 150 };

function fakeChrome() {
  const calls = [];
  return {
    calls,
    status: () => ({ platform: 'linux', drawable: false, drawn: calls.some((c) => c.op === 'draw' && !calls.slice(calls.indexOf(c)).some((x) => x.op === 'clear')), geometry: null, note: 'test stub' }),
    draw: async (aabb) => { calls.push({ op: 'draw', aabb }); return { ok: true, chrome: 'noop' }; },
    clear: async () => { calls.push({ op: 'clear' }); return { ok: true }; },
  };
}

function fakeBroker({ available = true, grants = new Map() } = {}) {
  return {
    health: async () => ({ available, configured: available, engine: 'windows-uia', reason: available ? undefined : 'test_unavailable' }),
    session: (id) => {
      const g = grants.get(id);
      if (!g) {
        const err = new Error('missing');
        err.code = 'desktop_session_missing';
        err.status = 404;
        throw err;
      }
      if (g.state !== 'active') {
        const err = new Error('inactive');
        err.code = 'desktop_session_inactive';
        err.status = 409;
        throw err;
      }
      return {
        sessionId: g.sessionId,
        state: g.state,
        window: g.window,
        allowScreenshots: g.allowScreenshots !== false,
        expiresAt: g.expiresAt || Date.now() + 60_000,
      };
    },
    listActive: () => [...grants.values()].filter((g) => g.state === 'active').map((g) => ({
      sessionId: g.sessionId,
      state: g.state,
      window: g.window,
      allowScreenshots: g.allowScreenshots !== false,
      expiresAt: g.expiresAt || Date.now() + 60_000,
    })),
    windowBounds: async (id) => {
      const g = grants.get(id);
      if (!g?.bounds) {
        const err = new Error('no bounds');
        err.code = 'desktop_capture_unavailable';
        throw err;
      }
      return g.bounds;
    },
  };
}

test('contract advertises P0+P1 overlay without absorbing non-goals', () => {
  const doc = contractDoc();
  assert.equal(doc.phase, 'P0+P1');
  assert.equal(doc.overlay.requireBroker, true);
  assert.equal(doc.overlay.capture, 'frame AABB / docked membership only');
  assert.ok(doc.nonGoals.some((g) => /16384D/i.test(g)));
  assert.ok(doc.nonGoals.some((g) => /Constellation/i.test(g)));
  assert.ok(doc.nonGoals.some((g) => /MCP transport/i.test(g)));
  assert.ok(!doc.nonGoals.some((g) => /OS overlay \/ HWND docking \(P1\)/i.test(g)));
});

test('AABB helpers: union, inside, normalize', () => {
  assert.deepEqual(normalizeRect({ x: 1, y: 2, width: 3, height: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.equal(normalizeRect({ x: 1.5, y: 2, width: 3, height: 4 }), null);
  assert.equal(normalizeRect({ x: 0, y: 0, width: 0, height: 10 }), null);

  const u = unionAabb([AABB_A, AABB_B]);
  assert.deepEqual(u, { x: 100, y: 200, width: 550, height: 300 });
  assert.equal(unionAabb([]), null);

  assert.equal(rectInside(AABB_A, u), true);
  assert.equal(rectInside({ x: 0, y: 0, width: 50, height: 50 }, u), false);
  assert.equal(pointInside({ x: 100, y: 200 }, u), true);
  assert.equal(pointInside({ x: 99, y: 200 }, u), false);
});

test('rimGeometry pads hollow double rim', () => {
  const g = rimGeometry(AABB_A);
  assert.ok(g);
  assert.equal(g.inner.width, AABB_A.width);
  assert.ok(g.outer.width > g.inner.width);
  assert.equal(rimGeometry(null), null);
});

test('Linux chrome is honest no-op (never spawns)', async () => {
  let spawned = false;
  const chrome = createOverlayChrome({
    platform: 'linux',
    spawnImpl: () => { spawned = true; throw new Error('must not spawn'); },
  });
  const result = await chrome.draw(AABB_A);
  assert.equal(result.ok, true);
  assert.equal(result.chrome, 'noop');
  assert.equal(result.drawable, false);
  assert.equal(spawned, false);
  assert.match(result.note, /Windows-first|no-op/i);
});

test('no desktop broker ⇒ overlay unavailable; start fails closed', async () => {
  clearAllSessions();
  const chrome = fakeChrome();
  const overlay = createAgencyFrameOverlay({
    desktopBroker: null,
    chrome,
    platform: 'linux',
    getSessionFor: () => null,
  });
  const status = overlay.status();
  assert.equal(status.brokerWired, false);
  await assert.rejects(() => overlay.start('local'), (e) => e.code === 'overlay_broker_unavailable');
  const sync = await overlay.sync('local');
  assert.equal(sync.code, 'overlay_broker_unavailable');
  assert.equal(sync.started, false);
});

test('broker wired but health unavailable ⇒ no OS overlay start', async () => {
  clearAllSessions();
  const session = createSession({ preset: 'dev', owner: 'local' });
  setSession('local', session);
  const overlay = createAgencyFrameOverlay({
    desktopBroker: fakeBroker({ available: false }),
    chrome: fakeChrome(),
    platform: 'linux',
    getSessionFor: (o) => getSession(o),
  });
  await assert.rejects(() => overlay.start('local'), (e) => {
    assert.equal(e.code, 'overlay_broker_unavailable');
    assert.equal(e.status, 503);
    return true;
  });
});

test('no session ⇒ overlay inactive (compose with P0 gate inactive)', async () => {
  clearAllSessions();
  const grants = new Map();
  const overlay = createAgencyFrameOverlay({
    desktopBroker: fakeBroker({ available: true, grants }),
    chrome: fakeChrome(),
    platform: 'linux',
    getSessionFor: () => null,
  });
  const sync = await overlay.sync('local');
  assert.equal(sync.code, 'no_session');
  assert.equal(sync.memberCount, 0);
  const capture = overlay.checkCapture('local', { rect: AABB_A });
  assert.equal(capture.code, 'no_session');
  assert.equal(capture.allowed, true);
  assert.equal(capture.gated, false);
});

test('dock grant + AABB capture bounds; outside refused; revoke drops membership', async () => {
  clearAllSessions();
  const session = createSession({ preset: 'dev', owner: 'local' });
  setSession('local', session);

  const grantId = 'grant-aabb-1';
  const grants = new Map([
    [grantId, {
      sessionId: grantId,
      state: 'active',
      window: { title: 'Notepad', app: 'notepad.exe' },
      allowScreenshots: true,
      bounds: AABB_A,
      expiresAt: Date.now() + 120_000,
    }],
  ]);
  const chrome = fakeChrome();
  const overlay = createAgencyFrameOverlay({
    desktopBroker: fakeBroker({ available: true, grants }),
    chrome,
    platform: 'linux',
    getSessionFor: (o) => getSession(o),
  });

  const docked = overlay.dockGrant('local', {
    sessionId: grantId,
    slotId: 'preview',
    bounds: AABB_A,
  });
  touchSession('local');
  assert.equal(docked.sessionId, grantId);

  const members = desktopDockMembers(getSession('local'));
  assert.equal(members.length, 1);
  assert.equal(members[0].meta.sessionId, grantId);

  const started = await overlay.start('local');
  assert.ok(['overlay_started', 'overlay_started_empty'].includes(started.code) || started.started === true);
  assert.equal(started.memberCount, 1);
  assert.deepEqual(started.aabb, AABB_A);
  assert.ok(chrome.calls.some((c) => c.op === 'draw'));

  const inside = overlay.checkCapture('local', { rect: { x: 120, y: 220, width: 50, height: 50 } });
  assert.equal(inside.allowed, true);
  assert.equal(inside.code, 'overlay_aabb_capture');

  const outside = overlay.checkCapture('local', { rect: { x: 0, y: 0, width: 40, height: 40 } });
  assert.equal(outside.allowed, false);
  assert.equal(outside.code, 'overlay_outside_aabb');

  const outsidePoint = overlay.checkCapture('local', { point: { x: 10, y: 10 } });
  assert.equal(outsidePoint.allowed, false);

  // Expire / revoke grant — membership drops on sync
  grants.get(grantId).state = 'revoked';
  const after = await overlay.sync('local');
  assert.equal(after.memberCount, 0);
  assert.equal(after.aabb, null);
  const refused = overlay.checkCapture('local', { rect: AABB_A });
  assert.equal(refused.allowed, false);
  assert.equal(refused.code, 'agency_frame_outside');
});

test('paused agency empties overlay membership and refuses capture', async () => {
  clearAllSessions();
  const session = createSession({ preset: 'dev', owner: 'local' });
  const grantId = 'grant-pause-1';
  dockSurface(session, {
    slotId: 'preview',
    surface: 'desktop.session',
    label: 'HWND',
    source: 'overlay',
    honest: 'grant',
    meta: { sessionId: grantId, bounds: AABB_A },
  });
  setSession('local', session);

  const grants = new Map([
    [grantId, {
      sessionId: grantId,
      state: 'active',
      window: { title: 'Calc', app: 'calc.exe' },
      allowScreenshots: true,
      bounds: AABB_A,
    }],
  ]);
  const chrome = fakeChrome();
  const overlay = createAgencyFrameOverlay({
    desktopBroker: fakeBroker({ available: true, grants }),
    chrome,
    platform: 'linux',
    getSessionFor: (o) => getSession(o),
  });

  await overlay.start('local');
  assert.equal(overlay.status().memberCount, 1);

  setAgencyActive(getSession('local'), false);
  touchSession('local');
  const paused = await overlay.sync('local');
  assert.equal(paused.code, 'agency_paused');
  assert.equal(paused.memberCount, 0);
  assert.equal(paused.started, false);
  assert.ok(chrome.calls.some((c) => c.op === 'clear'));

  const capture = overlay.checkCapture('local', { rect: AABB_A });
  assert.equal(capture.allowed, false);
  assert.equal(capture.code, 'agency_frame_paused');
});

test('union AABB across multiple docked grants', async () => {
  clearAllSessions();
  // ecs preset has camera + terminal (no preview) — dock two HWND grants there
  const ecs = createSession({ preset: 'ecs', owner: 'local' });
  setSession('local', ecs);

  const g1 = 'g1';
  const g2 = 'g2';
  const grants = new Map([
    [g1, { sessionId: g1, state: 'active', window: { title: 'A', app: 'a.exe' }, allowScreenshots: true, bounds: AABB_A }],
    [g2, { sessionId: g2, state: 'active', window: { title: 'B', app: 'b.exe' }, allowScreenshots: true, bounds: AABB_B }],
  ]);
  const overlay = createAgencyFrameOverlay({
    desktopBroker: fakeBroker({ available: true, grants }),
    chrome: fakeChrome(),
    platform: 'linux',
    getSessionFor: (o) => getSession(o),
  });

  overlay.dockGrant('local', { sessionId: g1, slotId: 'camera', bounds: AABB_A });
  dockSurface(getSession('local'), {
    slotId: 'terminal',
    surface: 'desktop.session',
    label: 'HWND B',
    source: 'overlay',
    honest: 'grant',
    meta: { sessionId: g2, bounds: AABB_B },
  });
  touchSession('local');

  const synced = await overlay.sync('local');
  assert.equal(synced.memberCount, 2);
  assert.deepEqual(synced.aabb, unionAabb([AABB_A, AABB_B]));
  assert.equal(rectInside(AABB_B, synced.aabb), true);
  assert.equal(overlay.checkCapture('local', { point: { x: 500, y: 400 } }).allowed, true);
});

test('overlay mutation routes require admin scope', () => {
  assert.equal(apiScopeFor('GET', '/api/agency-frame/overlay'), 'read');
  assert.equal(apiScopeFor('POST', '/api/agency-frame/overlay/start'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/agency-frame/overlay/dock'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/agency-frame/overlay/capture-check'), 'admin');
});

test('HTTP overlay routes: no broker ⇒ capture-check / start fail closed; no session sync ok', async (t) => {
  clearAllSessions();
  const app = express();
  app.use(express.json());
  installAgencyFrameRoutes(app, {
    desktopBroker: null,
    health: async () => ({ available: false }),
    platform: 'linux',
    overlayChrome: fakeChrome(),
    listTools: () => [],
    listServers: () => [],
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise((r, j) => server.close((e) => (e ? j(e) : r()))));
  const port = server.address().port;
  async function request(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  }

  const status = await request('GET', '/api/agency-frame/overlay');
  assert.equal(status.status, 200);
  assert.equal(status.json.code, 'overlay_broker_unavailable');
  assert.equal(status.json.brokerWired, false);

  const start = await request('POST', '/api/agency-frame/overlay/start', {});
  assert.equal(start.status, 503);
  assert.equal(start.json.code, 'overlay_broker_unavailable');

  const capture = await request('POST', '/api/agency-frame/overlay/capture-check', {
    rect: AABB_A,
  });
  assert.equal(capture.status, 403);
  assert.equal(capture.json.code, 'overlay_broker_unavailable');
});

test('HTTP overlay dock + capture-check with fake broker', async (t) => {
  clearAllSessions();
  const grantId = 'http-grant-1';
  const grants = new Map([
    [grantId, {
      sessionId: grantId,
      state: 'active',
      window: { title: 'Demo', app: 'demo.exe' },
      allowScreenshots: true,
      bounds: AABB_A,
    }],
  ]);
  const app = express();
  app.use(express.json());
  installAgencyFrameRoutes(app, {
    desktopBroker: fakeBroker({ available: true, grants }),
    health: async () => ({ available: true }),
    platform: 'linux',
    overlayChrome: fakeChrome(),
    listTools: () => [],
    listServers: () => [],
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise((r, j) => server.close((e) => (e ? j(e) : r()))));
  const port = server.address().port;
  async function request(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  }

  // Create session first (admin)
  const created = await request('POST', '/api/agency-frame/session', { preset: 'dev', reset: true, auto: false });
  assert.ok(created.status === 201 || created.status === 200);

  const dock = await request('POST', '/api/agency-frame/overlay/dock', {
    sessionId: grantId,
    slotId: 'preview',
    bounds: AABB_A,
  });
  assert.equal(dock.status, 200);
  assert.equal(dock.json.docked.sessionId, grantId);
  assert.equal(dock.json.overlay.memberCount, 1);

  const start = await request('POST', '/api/agency-frame/overlay/start', {});
  assert.equal(start.status, 200);
  assert.equal(start.json.started, true);
  assert.deepEqual(start.json.aabb, AABB_A);

  const ok = await request('POST', '/api/agency-frame/overlay/capture-check', {
    rect: { x: 110, y: 210, width: 20, height: 20 },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.allowed, true);

  const bad = await request('POST', '/api/agency-frame/overlay/capture-check', {
    point: { x: 1, y: 1 },
  });
  assert.equal(bad.status, 403);
  assert.equal(bad.json.code, 'overlay_outside_aabb');

  const stop = await request('POST', '/api/agency-frame/overlay/stop', {});
  assert.equal(stop.status, 200);
  assert.equal(stop.json.started, false);
});
