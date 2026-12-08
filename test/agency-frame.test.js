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
  aiCanSeeCount,
  publicSession,
  contractDoc,
  PRIVACY_CONTRACT,
  PRESETS,
} from '../server/agency-frame/model.js';
import { autoBindCheap, probeAllSurfaces, probeDesktop, probeCast } from '../server/agency-frame/surfaces.js';
import { installAgencyFrameRoutes } from '../server/agency-frame/routes.js';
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
  assert.equal(doc.phase, 'P0');
  assert.ok(doc.nonGoals.some((g) => /16384D/i.test(g)));
  assert.ok(doc.nonGoals.some((g) => /OS overlay/i.test(g)));
  assert.ok(doc.nonGoals.some((g) => /window manager/i.test(g)));
  assert.equal(doc.privacy.defaultDeny, PRIVACY_CONTRACT.defaultDeny);
  assert.ok(Object.keys(PRESETS).includes('ecs'));
});

test('session membership only counts docked active slots', () => {
  const session = createSession({ preset: 'ecs', now: 1_700_000_000_000, id: 'af-test' });
  assert.equal(aiCanSeeCount(session), 0);
  dockSurface(session, {
    slotId: 'code', surface: 'owned-routes', label: 'Code', honest: 'stub',
  }, 1_700_000_000_100);
  assert.equal(aiCanSeeCount(session), 1);
  assert.equal(membershipOf(session)[0].surface, 'owned-routes');
  undockSurface(session, 'code', 1_700_000_000_200);
  assert.equal(aiCanSeeCount(session), 0);
  assert.equal(publicSession(session).outsideScope.label, 'Outside AI scope');
});

test('dock rejects unknown slots and inactive preset slots', () => {
  const session = createSession({ preset: 'dev' });
  assert.throws(() => dockSurface(session, { slotId: 'nope', surface: 'x' }), /Unknown/);
  assert.throws(
    () => dockSurface(session, { slotId: 'ecs', surface: 'cast' }),
    /not in the current preset/,
  );
});

test('applyPreset swaps active slots without inventing OS windows', () => {
  const session = createSession({ preset: 'ecs' });
  dockSurface(session, { slotId: 'ecs', surface: 'cast', label: 'A|B|C' });
  applyPreset(session, 'dev');
  assert.equal(session.preset, 'dev');
  assert.equal(session.slots.ecs.active, false);
  assert.equal(session.slots.preview.active, true);
  assert.equal(session.slots.code.active, true);
});

test('surface probes stay honest with injectable stubs', async () => {
  const desktop = await probeDesktop({
    health: async () => ({ available: true, configured: true, engine: 'windows-uia' }),
  });
  assert.equal(desktop.honest, 'grant');
  assert.match(desktop.note, /Selected-window/);

  const cast = await probeCast({
    listEntities: () => ([
      { id: 'p1', status: 'ready', components: { identity: { name: 'Ada' } } },
      { id: 'p2', status: 'named', name: 'Ben' },
    ]),
  });
  assert.equal(cast.count, 2);
  assert.equal(cast.sample[0].name, 'Ada');
  assert.equal(cast.honest, 'bound');
});

test('autoBindCheap fills empty slots once and does not overwrite docks', async () => {
  const session = createSession({ preset: 'ecs', now: 42 });
  dockSurface(session, {
    slotId: 'code', surface: 'manual-code', label: 'Pinned', honest: 'bound', source: 'manual',
  }, 42);
  const surfaces = await probeAllSurfaces({
    listTools: () => [{ name: 't1' }, { name: 't2' }],
    listEntities: () => [{ id: 'a', name: 'Alpha', status: 'ready' }],
    carbonStatus: () => ({ version: '1.0.0', layers: [1, 2, 3, 4] }),
    identity: () => ({ pubkey: 'abcdef0123456789' }),
    capabilities: async () => ({
      preferredModel: { name: 'fraynix-test:8b', provider: 'ollama' },
      localVision: { configured: true, model: 'gemma3:latest', desktopInputEnabled: false },
      models: [],
    }),
    browserStatus: () => ({ available: true, pages: [] }),
    health: async () => ({ available: false }),
  });
  autoBindCheap(session, surfaces, 99);
  assert.equal(session.slots.code.docked.surface, 'manual-code', 'manual dock preserved');
  assert.equal(session.slots.methods.docked.meta.toolCount, 2);
  assert.equal(session.slots.ecs.docked.honest, 'bound');
  assert.equal(session.slots.dna.docked.honest, 'bound');
  assert.match(session.slots.camera.docked.label, /stub/i);
  assert.ok(aiCanSeeCount(session) >= 5);
});

async function harness(t, deps = {}) {
  const app = express();
  app.use(express.json());
  const api = installAgencyFrameRoutes(app, {
    health: async () => ({ available: false, configured: false }),
    listTools: () => [],
    listEntities: () => [],
    carbonStatus: () => ({ version: '1.0.0', layers: [1, 2, 3, 4] }),
    identity: () => null,
    capabilities: async () => ({ models: [], preferredModel: { name: 'test:1b', provider: 'ollama' } }),
    browserStatus: () => ({ available: true, pages: [] }),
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

test('REST: contract + session hydrate + dock/undock + agency toggle', async (t) => {
  const { request } = await harness(t, {
    listEntities: () => [
      { id: 'c1', status: 'ready', components: { identity: { name: 'Cast One' } } },
    ],
  });

  const contract = await request('GET', '/api/agency-frame');
  assert.equal(contract.status, 200);
  assert.equal(contract.json.phase, 'P0');
  assert.ok(contract.json.privacy.spatial);

  const session = await request('GET', '/api/agency-frame/session');
  assert.equal(session.status, 200);
  assert.ok(session.json.session.aiCanSee >= 1);
  assert.ok(session.json.surfaces.cast.count === 1);

  const dock = await request('POST', '/api/agency-frame/session/dock', {
    slotId: 'terminal', surface: 'run-history', label: 'Manual terminal', honest: 'bound',
  });
  assert.equal(dock.status, 200);
  assert.equal(dock.json.session.slots.terminal.docked.surface, 'run-history');

  const undock = await request('POST', '/api/agency-frame/session/undock', { slotId: 'terminal' });
  assert.equal(undock.status, 200);
  assert.equal(undock.json.session.slots.terminal.docked, null);

  const pause = await request('POST', '/api/agency-frame/session/agency', { active: false });
  assert.equal(pause.status, 200);
  assert.equal(pause.json.session.agencyActive, false);

  const bad = await request('POST', '/api/agency-frame/session', { preset: 'not-a-preset' });
  assert.equal(bad.status, 400);
});

test('client layout model: clock, ECS A|B|C, membership badge, outside copy', () => {
  assert.equal(FRAME_PHASE, 'P0');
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
