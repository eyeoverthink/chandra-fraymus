import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  FRAME_VERSION,
  createSession,
  dockSurface,
  undockSurface,
  applyPreset,
  membershipOf,
  dockedMembers,
  aiCanSeeCount,
  publicSession,
  contractDoc,
  PRIVACY_CONTRACT,
  PRESETS,
  setAgencyActive,
  toggleAgency,
} from '../server/agency-frame/model.js';
import { autoBindCheap, probeAllSurfaces, probeDesktop, probeCast, probeBrowser } from '../server/agency-frame/surfaces.js';
import { installAgencyFrameRoutes } from '../server/agency-frame/routes.js';
import { clearAllSessions } from '../server/agency-frame/sessions.js';
import { apiScopeFor } from '../server/mcp/auth.js';
import {
  formatFrameClock,
  ecsRigidBody,
  membershipBadge,
  layoutCells,
  slotPanelModel,
  outsideScopeCopy,
  FRAME_PHASE,
} from '../client/src/nexus/agencyFrameModel.js';

test('contract documents P0 hollow frame privacy and non-goals', () => {
  const doc = contractDoc();
  assert.equal(doc.version, FRAME_VERSION);
  assert.equal(doc.phase, 'P0+P1');
  assert.ok(doc.overlay?.requireBroker);
  assert.ok(doc.nonGoals.some((g) => /16384D/i.test(g)));
  assert.ok(doc.nonGoals.some((g) => /Constellation/i.test(g)));
  assert.ok(doc.nonGoals.some((g) => /window manager/i.test(g)));
  assert.equal(doc.runtimeGate?.enabled, true);
  assert.ok(doc.runtimeGate.families.includes('browser'));
  assert.match(doc.privacy.defaultDeny, /out of AI scope/i);
  assert.match(doc.privacy.defaultDeny, /Undocked Nexus chrome/);
  assert.match(PRIVACY_CONTRACT.enforcement, /docked/i);
  assert.match(PRIVACY_CONTRACT.enforcement, /paused/i);
  assert.ok(Object.keys(PRESETS).includes('ecs'));
});

test('session membership only counts docked active slots and clears when paused', () => {
  const session = createSession({ preset: 'ecs', now: 1_700_000_000_000, id: 'af-test' });
  assert.equal(aiCanSeeCount(session), 0);
  dockSurface(session, {
    slotId: 'code', surface: 'owned-routes', label: 'Code', honest: 'stub',
  }, 1_700_000_000_100);
  assert.equal(aiCanSeeCount(session), 1);
  assert.equal(membershipOf(session)[0].surface, 'owned-routes');
  setAgencyActive(session, false);
  assert.equal(aiCanSeeCount(session), 0);
  assert.equal(dockedMembers(session).length, 1, 'pins remain while paused');
  assert.equal(publicSession(session).aiCanSee, 0);
  toggleAgency(session);
  assert.equal(aiCanSeeCount(session), 1);
  undockSurface(session, 'code', 1_700_000_000_200);
  assert.equal(aiCanSeeCount(session), 0);
  assert.ok(session.autoSuppressed.includes('code'));
  assert.equal(publicSession(session).outsideScope.label, 'Outside AI scope');
});

test('dock/undock reject prototype-pollution slot keys', () => {
  const session = createSession({ preset: 'dev' });
  for (const bad of ['__proto__', 'constructor', 'prototype', 'toString']) {
    assert.throws(() => dockSurface(session, { slotId: bad, surface: 'browser' }), /Unknown/);
    assert.throws(() => undockSurface(session, bad), /Unknown/);
  }
});

test('dock rejects unknown slots and inactive preset slots', () => {
  const session = createSession({ preset: 'dev' });
  assert.throws(() => dockSurface(session, { slotId: 'nope', surface: 'x' }), /Unknown/);
  assert.throws(
    () => dockSurface(session, { slotId: 'ecs', surface: 'cast' }),
    /not in the current preset/,
  );
});

test('applyPreset preserves docks on inactive slots', () => {
  const session = createSession({ preset: 'ecs' });
  dockSurface(session, { slotId: 'ecs', surface: 'cast', label: 'A|B|C' });
  applyPreset(session, 'dev');
  assert.equal(session.preset, 'dev');
  assert.equal(session.slots.ecs.active, false);
  assert.equal(session.slots.ecs.docked?.surface, 'cast', 'dock preserved while inactive');
  assert.equal(session.slots.preview.active, true);
  applyPreset(session, 'ecs');
  assert.equal(session.slots.ecs.active, true);
  assert.equal(session.slots.ecs.docked?.surface, 'cast', 'dock restored when preset reactivates slot');
});

test('surface probes stay honest with injectable stubs', async () => {
  const desktop = await probeDesktop({
    health: async () => ({ available: true, configured: true, engine: 'windows-uia' }),
  });
  assert.equal(desktop.honest, 'grant');
  assert.match(desktop.note, /Selected-window/);

  const configuredOnly = await probeDesktop({
    health: async () => ({ available: false, configured: true, engine: 'windows-uia' }),
  });
  assert.equal(configuredOnly.honest, 'unavailable');
  assert.equal(configuredOnly.available, false);

  const browserIdle = await probeBrowser({
    browserStatus: () => ({ available: true, running: false, pages: [] }),
  });
  assert.equal(browserIdle.honest, 'idle');
  assert.equal(browserIdle.available, false);

  const cast = await probeCast({
    listEntities: () => ({
      count: 2,
      entities: [
        { id: 'p1', status: 'ready', components: { identity: { name: 'Ada' } } },
        { id: 'p2', status: 'named', name: 'Ben' },
      ],
    }),
  });
  assert.equal(cast.count, 2);
  assert.equal(cast.sample[0].name, 'Ada');
  assert.equal(cast.honest, 'bound');
});

test('autoBindCheap fills empty slots, refreshes auto, skips suppressed, keeps manual', async () => {
  const session = createSession({ preset: 'ecs', now: 42 });
  dockSurface(session, {
    slotId: 'code', surface: 'manual-code', label: 'Pinned', honest: 'bound', source: 'manual',
  }, 42);
  const surfaces = await probeAllSurfaces({
    listTools: () => [{ name: 't1' }, { name: 't2' }],
    listEntities: () => ({ count: 1, entities: [{ id: 'a', name: 'Alpha', status: 'ready' }] }),
    carbonStatus: () => ({ available: false, version: '1.0.0', layers: [1, 2, 3, 4] }),
    identity: () => ({ pubkey: 'abcdef0123456789' }),
    capabilities: async () => ({
      preferredModel: { name: 'fraynix-test:8b', provider: 'ollama' },
      localVision: { configured: true, model: 'gemma3:latest', desktopInputEnabled: false },
      models: [],
    }),
    browserStatus: () => ({ available: true, running: false, pages: [] }),
    health: async () => ({ available: false, configured: false }),
  });
  autoBindCheap(session, surfaces, 99);
  assert.equal(session.slots.code.docked.surface, 'manual-code', 'manual dock preserved');
  assert.equal(session.slots.methods.docked.meta.toolCount, 2);
  assert.equal(session.slots.ecs.docked.honest, 'bound');
  assert.equal(session.slots.dna.docked.honest, 'bound');
  assert.match(session.slots.camera.docked.label, /stub/i);

  // Refresh auto docks when probe data changes
  surfaces.mcp.toolCount = 5;
  autoBindCheap(session, surfaces, 100);
  assert.equal(session.slots.methods.docked.meta.toolCount, 5);

  undockSurface(session, 'ecs', 101);
  autoBindCheap(session, surfaces, 102);
  assert.equal(session.slots.ecs.docked, null, 'intentional undock stays empty');
  assert.ok(session.autoSuppressed.includes('ecs'));
});

test('agency-frame session mutations require admin scope', () => {
  assert.equal(apiScopeFor('POST', '/api/agency-frame/session/dock'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/agency-frame/session/bind'), 'admin');
  assert.equal(apiScopeFor('GET', '/api/agency-frame/session'), 'read');
});

async function harness(t, deps = {}) {
  clearAllSessions();
  const app = express();
  app.use(express.json());
  const api = installAgencyFrameRoutes(app, {
    health: async () => ({ available: false, configured: false }),
    listTools: () => [],
    listServers: () => [{ name: 'demo' }],
    listEntities: () => ({ entities: [], count: 0 }),
    carbonStatus: () => ({ available: false, version: '1.0.0', layers: [1, 2, 3, 4] }),
    identity: () => null,
    capabilities: async () => ({ models: [], preferredModel: { name: 'test:1b', provider: 'ollama' } }),
    browserStatus: () => ({ available: true, running: false, pages: [] }),
    ...deps,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  }));
  const port = server.address().port;
  async function request(method, path, body) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { status: response.status, json };
  }
  return { api, request };
}

test('REST: read-only GET, bind mutates, dock/undock stick, agency toggle, idempotent POST', async (t) => {
  const { request } = await harness(t, {
    listEntities: () => ({
      count: 1,
      entities: [{ id: 'c1', status: 'ready', components: { identity: { name: 'Cast One' } } }],
    }),
  });

  const contract = await request('GET', '/api/agency-frame');
  assert.equal(contract.status, 200);
  assert.equal(contract.json.phase, 'P0+P1');
  assert.ok(contract.json.privacy.spatial);
  assert.equal(contract.json.session, null, 'GET contract does not create a session');

  const before = await request('GET', '/api/agency-frame/session');
  assert.equal(before.status, 200);
  assert.equal(before.json.session, null, 'GET session is informational only');

  const bound = await request('POST', '/api/agency-frame/session/bind', {});
  assert.equal(bound.status, 200);
  assert.ok(bound.json.session.aiCanSee >= 1);
  assert.ok(bound.json.surfaces.cast.count === 1);

  const dock = await request('POST', '/api/agency-frame/session/dock', {
    slotId: 'terminal', surface: 'run-history', label: 'Manual terminal', honest: 'bound',
  });
  assert.equal(dock.status, 200);
  assert.equal(dock.json.session.slots.terminal.docked.surface, 'run-history');

  const undock = await request('POST', '/api/agency-frame/session/undock', { slotId: 'terminal' });
  assert.equal(undock.status, 200);
  assert.equal(undock.json.session.slots.terminal.docked, null);

  const rebind = await request('POST', '/api/agency-frame/session/bind', {});
  assert.equal(rebind.json.session.slots.terminal.docked, null, 'suppressed undock not restored');

  const pause = await request('POST', '/api/agency-frame/session/agency', { toggle: true });
  assert.equal(pause.status, 200);
  assert.equal(pause.json.session.agencyActive, false);
  assert.equal(pause.json.session.aiCanSee, 0);

  const again = await request('POST', '/api/agency-frame/session', { preset: 'ecs' });
  assert.equal(again.status, 200);
  assert.equal(again.json.session.agencyActive, false, 'idempotent POST keeps existing session');

  const reset = await request('POST', '/api/agency-frame/session', { preset: 'dev', reset: true });
  assert.equal(reset.status, 201);
  assert.equal(reset.json.session.preset, 'dev');

  const bad = await request('POST', '/api/agency-frame/session', { preset: 'not-a-preset', reset: true });
  assert.equal(bad.status, 400);
});

test('client layout model: clock, ECS A|B|C, membership badge, outside copy', () => {
  assert.equal(FRAME_PHASE, 'P0+P1');
  const clock = formatFrameClock(new Date('2026-12-07T20:48:00-08:00'), 'America/Los_Angeles');
  assert.match(clock, /12\/7\/26/);
  assert.match(clock, /8:48/);

  const rigid = ecsRigidBody([{ name: 'Ada' }, { name: 'Ben' }]);
  assert.equal(rigid[0].letter, 'A');
  assert.equal(rigid[0].name, 'Ada');
  assert.equal(rigid[2].empty, true);

  const badge = membershipBadge({ aiCanSee: 2, agencyActive: true });
  assert.equal(badge.label, 'AI can see: 2 surfaces');
  assert.match(membershipBadge({ aiCanSee: 0, agencyActive: false }).label, /paused/i);

  const { cells } = layoutCells('ecs', {
    code: { active: true }, camera: { active: true }, ecs: { active: true },
    methods: { active: true }, terminal: { active: true }, dna: { active: true },
  });
  assert.ok(cells.find((c) => c.id === 'code'));
  assert.ok(cells.find((c) => c.id === 'ecs'));
  assert.equal(outsideScopeCopy().title, 'Outside AI scope');

  const pane = slotPanelModel({
    id: 'ecs', label: 'ECS', kind: 'ecs', active: true, stub: false,
    docked: { surface: 'cast', label: 'Cast', honest: 'bound', meta: { sample: [{ name: 'Ada' }] } },
  });
  assert.equal(pane.extras.rigid[0].name, 'Ada');
  assert.equal(pane.tone.label, 'bound');
});
