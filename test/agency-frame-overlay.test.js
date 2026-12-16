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
  coveredByMemberBounds,
  desktopDockMembers,
} from '../server/agency-frame/overlay.js';
import { rimGeometry, createOverlayChrome } from '../server/agency-frame/overlay-chrome.js';
import { installAgencyFrameRoutes } from '../server/agency-frame/routes.js';
import { apiScopeFor } from '../server/mcp/auth.js';

const AABB_A = { x: 100, y: 200, width: 400, height: 300 }; // 100–500 × 200–500
const AABB_B = { x: 600, y: 200, width: 200, height: 150 }; // 600–800 × 200–350 (no overlap)
const GAP_POINT = { x: 520, y: 250 }; // in union AABB gap between A and B

function fakeChrome() {
  const calls = [];
  return {
    calls,
    status: () => ({
      platform: 'linux',
      drawable: false,
      drawn: calls.length > 0 && calls[calls.length - 1]?.op === 'draw',
      geometry: null,
      note: 'test stub',
    }),
    draw: async (aabb) => { calls.push({ op: 'draw', aabb }); return { ok: true, chrome: 'noop' }; },
    clear: async () => { calls.push({ op: 'clear' }); return { ok: true }; },
  };
}

function fakeBroker({ available = true, grants = new Map() } = {}) {
  const touches = [];
  return {
    touches,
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
    windowBounds: async (id, { touchIdle = true } = {}) => {
      const g = grants.get(id);
      if (!g?.bounds) {
        const err = new Error('no bounds');
        err.code = 'desktop_capture_unavailable';
        throw err;
      }
      if (touchIdle !== false) touches.push(id);
      return g.bounds;
    },
  };
}

test('contract advertises P0+P1 overlay without absorbing non-goals', () => {
  const doc = contractDoc();
  assert.equal(doc.phase, 'P0+P1');
  assert.equal(doc.overlay.requireBroker, true);
  assert.ok(doc.nonGoals.some((g) => /16384D/i.test(g)));
  assert.ok(doc.nonGoals.some((g) => /Constellation/i.test(g)));
  assert.ok(doc.nonGoals.some((g) => /MCP transport/i.test(g)));
});

test('AABB helpers + coverage rejects gaps', () => {
  assert.deepEqual(normalizeRect({ x: 1, y: 2, width: 3, height: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  const u = unionAabb([AABB_A, AABB_B]);
  assert.deepEqual(u, { x: 100, y: 200, width: 700, height: 300 });
  assert.equal(rectInside(AABB_A, u), true);
  assert.equal(pointInside(GAP_POINT, u), true);
  const members = [
    { sessionId: 'a', bounds: AABB_A, allowScreenshots: true },
    { sessionId: 'b', bounds: AABB_B, allowScreenshots: true },
  ];
  assert.equal(coveredByMemberBounds(GAP_POINT, members, { point: true }), null);
  assert.ok(coveredByMemberBounds({ x: 120, y: 220, width: 10, height: 10 }, members));
  assert.ok(coveredByMemberBounds({ x: 610, y: 210, width: 10, height: 10 }, members));
  // Oversized multi-monitor union still accepted
  const wide = unionAabb([
    { x: 0, y: 0, width: 30000, height: 100 },
    { x: 40000, y: 0, width: 30000, height: 100 },
  ]);
  assert.ok(wide);
  assert.ok(wide.width > 32768);
});

test('rimGeometry pads hollow double rim', () => {
  const g = rimGeometry(AABB_A);
  assert.ok(g);
  assert.equal(g.inner.width, AABB_A.width);
  assert.ok(g.outer.width > g.inner.width);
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
  assert.equal(spawned, false);
});

test('no desktop broker ⇒ overlay unavailable; start fails closed', async () => {
  clearAllSessions();
  const overlay = createAgencyFrameOverlay({
    desktopBroker: null,
    chrome: fakeChrome(),
    platform: 'linux',
    getSessionFor: () => null,
  });
  assert.equal(overlay.status('local').brokerWired, false);
  await assert.rejects(() => overlay.start('local'), (e) => e.code === 'overlay_broker_unavailable');
  const sync = await overlay.sync('local');
  assert.equal(sync.code, 'overlay_broker_unavailable');
});

test('broker unhealthy ⇒ sync/capture fail closed', async () => {
  clearAllSessions();
  const session = createSession({ preset: 'dev', owner: 'local' });
  setSession('local', session);
  const grants = new Map([
    ['g1', { sessionId: 'g1', state: 'active', window: { title: 'A' }, allowScreenshots: true, bounds: AABB_A }],
  ]);
  const broker = fakeBroker({ available: true, grants });
  const overlay = createAgencyFrameOverlay({
    desktopBroker: broker,
    chrome: fakeChrome(),
    platform: 'linux',
    getSessionFor: (o) => getSession(o),
  });
  overlay.dockGrant('local', { sessionId: 'g1', slotId: 'preview' });
  touchSession('local');
  await overlay.start('local');
  assert.equal(overlay._state('local').started, true);

  broker.health = async () => ({ available: false, reason: 'quarantined' });
  const sync = await overlay.sync('local');
  assert.equal(sync.code, 'overlay_broker_unavailable');
  const capture = await overlay.checkCapture('local', { rect: { x: 110, y: 210, width: 10, height: 10 } });
  assert.equal(capture.allowed, false);
  assert.equal(capture.code, 'overlay_broker_unavailable');
});

test('per-principal state does not leak bounds across owners', async () => {
  clearAllSessions();
  const alice = createSession({ preset: 'dev', owner: 'alice' });
  const bob = createSession({ preset: 'dev', owner: 'bob' });
  setSession('alice', alice);
  setSession('bob', bob);

  const grants = new Map([
    ['ga', { sessionId: 'ga', state: 'active', window: { title: 'A' }, allowScreenshots: true, bounds: AABB_A }],
    ['gb', { sessionId: 'gb', state: 'active', window: { title: 'B' }, allowScreenshots: true, bounds: AABB_B }],
  ]);
  const overlay = createAgencyFrameOverlay({
    desktopBroker: fakeBroker({ available: true, grants }),
    chrome: fakeChrome(),
    platform: 'linux',
    getSessionFor: (o) => getSession(o),
  });

  overlay.dockGrant('alice', { sessionId: 'ga', slotId: 'preview' });
  overlay.dockGrant('bob', { sessionId: 'gb', slotId: 'preview' });
  touchSession('alice');
  touchSession('bob');
  await overlay.start('alice');
  await overlay.start('bob');

  const aliceOk = await overlay.checkCapture('alice', { rect: { x: 110, y: 210, width: 10, height: 10 } });
  assert.equal(aliceOk.allowed, true);
  const aliceOnBob = await overlay.checkCapture('alice', { rect: { x: 610, y: 210, width: 10, height: 10 } });
  assert.equal(aliceOnBob.allowed, false, 'alice cannot use bob window bounds');
  const bobOk = await overlay.checkCapture('bob', { rect: { x: 610, y: 210, width: 10, height: 10 } });
  assert.equal(bobOk.allowed, true);
});

test('no session ⇒ overlay inactive (compose with P0)', async () => {
  clearAllSessions();
  const overlay = createAgencyFrameOverlay({
    desktopBroker: fakeBroker({ available: true }),
    chrome: fakeChrome(),
    platform: 'linux',
    getSessionFor: () => null,
  });
  const sync = await overlay.sync('local');
  assert.equal(sync.code, 'no_session');
  const capture = await overlay.checkCapture('local', { rect: AABB_A });
  assert.equal(capture.code, 'no_session');
  assert.equal(capture.allowed, true);
});

test('dock grant + bounds capture; gaps refused; revoke drops membership', async () => {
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

  // Caller-supplied wrong bounds must be ignored
  overlay.dockGrant('local', {
    sessionId: grantId,
    slotId: 'preview',
    bounds: { x: 0, y: 0, width: 10, height: 10 },
  });
  touchSession('local');
  assert.equal(desktopDockMembers(getSession('local'))[0].meta.bounds, undefined);

  const started = await overlay.start('local');
  assert.equal(started.memberCount, 1);
  assert.deepEqual(started.aabb, AABB_A);

  const inside = await overlay.checkCapture('local', { rect: { x: 120, y: 220, width: 50, height: 50 } });
  assert.equal(inside.allowed, true);

  const outside = await overlay.checkCapture('local', { rect: { x: 0, y: 0, width: 40, height: 40 } });
  assert.equal(outside.allowed, false);

  grants.get(grantId).state = 'revoked';
  const afterRevoke = await overlay.checkCapture('local', { rect: { x: 120, y: 220, width: 50, height: 50 } });
  assert.equal(afterRevoke.allowed, false);
  assert.equal(afterRevoke.code, 'agency_frame_outside');
});

test('stopped overlay refuses capture; resume-via-sync restores', async () => {
  clearAllSessions();
  const session = createSession({ preset: 'dev', owner: 'local' });
  setSession('local', session);
  const grantId = 'grant-stop';
  const grants = new Map([
    [grantId, { sessionId: grantId, state: 'active', window: { title: 'X' }, allowScreenshots: true, bounds: AABB_A }],
  ]);
  const chrome = fakeChrome();
  const overlay = createAgencyFrameOverlay({
    desktopBroker: fakeBroker({ available: true, grants }),
    chrome,
    platform: 'linux',
    getSessionFor: (o) => getSession(o),
  });
  overlay.dockGrant('local', { sessionId: grantId, slotId: 'preview' });
  touchSession('local');
  await overlay.start('local');

  await overlay.stop('local');
  const stopped = await overlay.checkCapture('local', { rect: { x: 110, y: 210, width: 10, height: 10 } });
  assert.equal(stopped.allowed, false);
  assert.equal(stopped.code, 'overlay_stopped');

  // start again then pause/resume via sync
  await overlay.start('local');
  setAgencyActive(getSession('local'), false);
  touchSession('local');
  await overlay.sync('local');
  assert.equal(overlay._state('local').started, false);
  assert.equal(overlay._state('local').desiredStarted, true);

  setAgencyActive(getSession('local'), true);
  touchSession('local');
  const resumed = await overlay.sync('local', { redraw: true });
  assert.equal(resumed.started, true);
  const ok = await overlay.checkCapture('local', { rect: { x: 110, y: 210, width: 10, height: 10 } });
  assert.equal(ok.allowed, true);
});

test('union AABB gaps are not authorized; per-grant screenshot permission', async () => {
  clearAllSessions();
  const ecs = createSession({ preset: 'ecs', owner: 'local' });
  setSession('local', ecs);
  const grants = new Map([
    ['g1', { sessionId: 'g1', state: 'active', window: { title: 'A' }, allowScreenshots: true, bounds: AABB_A }],
    ['g2', { sessionId: 'g2', state: 'active', window: { title: 'B' }, allowScreenshots: false, bounds: AABB_B }],
  ]);
  const overlay = createAgencyFrameOverlay({
    desktopBroker: fakeBroker({ available: true, grants }),
    chrome: fakeChrome(),
    platform: 'linux',
    getSessionFor: (o) => getSession(o),
  });
  overlay.dockGrant('local', { sessionId: 'g1', slotId: 'camera' });
  dockSurface(getSession('local'), {
    slotId: 'terminal',
    surface: 'desktop.session',
    label: 'B',
    source: 'overlay',
    honest: 'grant',
    meta: { sessionId: 'g2' },
  });
  touchSession('local');
  await overlay.start('local');

  const gap = await overlay.checkCapture('local', { point: GAP_POINT });
  assert.equal(gap.allowed, false);
  assert.equal(gap.code, 'overlay_outside_bounds');

  const deniedGrant = await overlay.checkCapture('local', {
    rect: { x: 610, y: 210, width: 10, height: 10 },
    sessionId: 'g2',
  });
  assert.equal(deniedGrant.allowed, false);
  assert.equal(deniedGrant.code, 'overlay_screenshots_denied');

  const allowedGrant = await overlay.checkCapture('local', {
    rect: { x: 110, y: 210, width: 10, height: 10 },
    sessionId: 'g1',
  });
  assert.equal(allowedGrant.allowed, true);
});

test('status sync does not renew grant idle (touchIdle false)', async () => {
  clearAllSessions();
  const session = createSession({ preset: 'dev', owner: 'local' });
  setSession('local', session);
  const grants = new Map([
    ['g1', { sessionId: 'g1', state: 'active', window: { title: 'A' }, allowScreenshots: true, bounds: AABB_A }],
  ]);
  const broker = fakeBroker({ available: true, grants });
  const overlay = createAgencyFrameOverlay({
    desktopBroker: broker,
    chrome: fakeChrome(),
    platform: 'linux',
    getSessionFor: (o) => getSession(o),
  });
  overlay.dockGrant('local', { sessionId: 'g1', slotId: 'preview' });
  touchSession('local');
  await overlay.start('local');
  broker.touches.length = 0;
  await overlay.sync('local', { redraw: false, touchIdle: false });
  assert.equal(broker.touches.length, 0);
});

test('mixed rect+point rejected; empty membership clears chrome even if redraw false', async () => {
  clearAllSessions();
  const session = createSession({ preset: 'dev', owner: 'local' });
  setSession('local', session);
  const grants = new Map([
    ['g1', { sessionId: 'g1', state: 'active', window: { title: 'A' }, allowScreenshots: true, bounds: AABB_A }],
  ]);
  const chrome = fakeChrome();
  const overlay = createAgencyFrameOverlay({
    desktopBroker: fakeBroker({ available: true, grants }),
    chrome,
    platform: 'linux',
    getSessionFor: (o) => getSession(o),
  });
  overlay.dockGrant('local', { sessionId: 'g1', slotId: 'preview' });
  touchSession('local');
  await overlay.start('local');

  const mixed = await overlay.checkCapture('local', {
    rect: { x: 110, y: 210, width: 10, height: 10 },
    point: { x: 1, y: 1 },
  });
  assert.equal(mixed.code, 'overlay_geometry_ambiguous');

  grants.get('g1').state = 'revoked';
  await overlay.sync('local', { redraw: false });
  assert.ok(chrome.calls.some((c) => c.op === 'clear'));
  assert.equal(overlay._state('local').started, false);
});

test('overlay mutation routes require admin scope', () => {
  assert.equal(apiScopeFor('GET', '/api/agency-frame/overlay'), 'read');
  assert.equal(apiScopeFor('POST', '/api/agency-frame/overlay/start'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/agency-frame/overlay/dock'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/agency-frame/overlay/capture-check'), 'admin');
});

test('HTTP overlay routes: no broker fail-closed; capture-check ignores requireScreenshots bypass', async (t) => {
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
    return { status: res.status, json: await res.json().catch(() => null) };
  }

  const status = await request('GET', '/api/agency-frame/overlay');
  assert.equal(status.json.code, 'overlay_broker_unavailable');
  const start = await request('POST', '/api/agency-frame/overlay/start', {});
  assert.equal(start.status, 503);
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
    return { status: res.status, json: await res.json().catch(() => null) };
  }

  await request('POST', '/api/agency-frame/session', { preset: 'dev', reset: true, auto: false });
  const dock = await request('POST', '/api/agency-frame/overlay/dock', { sessionId: grantId });
  assert.equal(dock.status, 200);
  assert.equal(dock.json.docked.sessionId, grantId);

  const start = await request('POST', '/api/agency-frame/overlay/start', {});
  assert.equal(start.status, 200);
  assert.equal(start.json.started, true);

  const ok = await request('POST', '/api/agency-frame/overlay/capture-check', {
    rect: { x: 110, y: 210, width: 20, height: 20 },
    requireScreenshots: false, // must be ignored
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.allowed, true);

  const bad = await request('POST', '/api/agency-frame/overlay/capture-check', {
    point: { x: 1, y: 1 },
  });
  assert.equal(bad.status, 403);

  // ecs default dock without slotId should pick an active slot (camera)
  await request('POST', '/api/agency-frame/session', { preset: 'ecs', reset: true, auto: false });
  const dockEcs = await request('POST', '/api/agency-frame/overlay/dock', { sessionId: grantId });
  assert.equal(dockEcs.status, 200);
  assert.notEqual(dockEcs.json.docked.slotId, 'preview');
});
