import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  createSession,
  dockSurface,
  undockSurface,
  setAgencyActive,
} from '../server/agency-frame/model.js';
import {
  classifyGatedTool,
  evaluateAgencyFrameGate,
  checkAgencyFrameToolAccess,
  checkAgencyFrameWorkflowAccess,
  GATED_FAMILIES,
} from '../server/agency-frame/gate.js';
import {
  clearAllSessions,
  resetSession,
  setSession,
  getSession,
  reloadSessionsFromDisk,
} from '../server/agency-frame/sessions.js';
import { DATA_DIR } from '../server/config.js';
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { installAgencyFrameRoutes } from '../server/agency-frame/routes.js';
import { setFleetTools, callToolDirect } from '../server/fleet/runtime.js';

test('classifyGatedTool maps desktop/browser/vision/mcp/cast/carbon/DNA', () => {
  assert.equal(classifyGatedTool('desktop.observe', { group: 'desktop' }).id, 'desktop');
  assert.equal(classifyGatedTool('browser_screenshot', { group: 'browser' }).id, 'browser');
  assert.equal(classifyGatedTool('artifact.analyzeImage', { group: 'vision' }).id, 'vision');
  assert.equal(classifyGatedTool('crm__list', { group: 'mcp:crm', _mcpServer: 'crm' }).id, 'mcp');
  assert.equal(classifyGatedTool('cast.ask', { group: 'cast' }).id, 'cast');
  assert.equal(classifyGatedTool('carbon_encode', { group: 'carbon' }).id, 'carbon');
  assert.equal(classifyGatedTool('fraymus.encode.dna', { group: 'fraymus-encoding' }).id, 'carbon');
  assert.equal(classifyGatedTool('fraymus.identity.sign', { group: 'fraymus-identity' }).id, 'carbon');
  assert.equal(classifyGatedTool('fraymus.encode.emoji', { group: 'fraymus-encoding' }), null);
  assert.equal(classifyGatedTool('memory_search', { group: 'memory' }), null);
  assert.ok(GATED_FAMILIES.browser.surfaces.includes('browser'));
});

test('no session → gated tools allowed (gate inactive)', () => {
  clearAllSessions();
  const decision = checkAgencyFrameToolAccess('local', 'browser_screenshot', { group: 'browser' });
  assert.equal(decision.allowed, true);
  assert.equal(decision.code, 'no_session');
});

test('active frame denies outside-membership browser/desktop/mcp/vision', () => {
  const session = createSession({ preset: 'dev', id: 'af-gate-1', owner: 'local' });
  // Active, empty membership
  assert.equal(session.agencyActive, true);

  const browserDeny = evaluateAgencyFrameGate(session, 'browser_screenshot', { group: 'browser' });
  assert.equal(browserDeny.allowed, false);
  assert.equal(browserDeny.code, 'agency_frame_outside');
  assert.match(browserDeny.reason, /outside AI scope/i);

  const desktopDeny = evaluateAgencyFrameGate(session, 'desktop.observe', { group: 'desktop' });
  assert.equal(desktopDeny.allowed, false);
  assert.equal(desktopDeny.family, 'desktop');

  const mcpDeny = evaluateAgencyFrameGate(session, 'ext__ping', { group: 'mcp:ext', _mcpServer: 'ext' });
  assert.equal(mcpDeny.allowed, false);
  assert.equal(mcpDeny.family, 'mcp');

  const visionDeny = evaluateAgencyFrameGate(session, 'artifact.analyzeImage', { group: 'vision' });
  assert.equal(visionDeny.allowed, false);

  // Ungated tools still pass
  const memoryOk = evaluateAgencyFrameGate(session, 'memory_search', { group: 'memory' });
  assert.equal(memoryOk.allowed, true);
  assert.equal(memoryOk.gated, false);
});

test('docked membership allows matching family only; stubs do not authorize', () => {
  const session = createSession({ preset: 'dev', id: 'af-gate-2' });
  dockSurface(session, {
    slotId: 'preview', surface: 'browser', label: 'Browser stub', honest: 'stub',
  });
  assert.equal(
    evaluateAgencyFrameGate(session, 'browser_open', { group: 'browser' }).allowed,
    false,
    'stub dock does not authorize',
  );

  dockSurface(session, {
    slotId: 'preview', surface: 'browser', label: 'Browser', honest: 'live',
  });

  const browserOk = evaluateAgencyFrameGate(session, 'browser_open', { group: 'browser' });
  assert.equal(browserOk.allowed, true);
  assert.equal(browserOk.code, 'agency_frame_member');

  const desktopStillDeny = evaluateAgencyFrameGate(session, 'desktop.act', { group: 'desktop' });
  assert.equal(desktopStillDeny.allowed, false);
  assert.equal(desktopStillDeny.code, 'agency_frame_outside');

  dockSurface(session, {
    slotId: 'methods', surface: 'mcp.tools', label: 'MCP', honest: 'live',
  });
  const mcpOk = evaluateAgencyFrameGate(session, 'srv__tool', { _mcpServer: 'srv', group: 'mcp:srv' });
  assert.equal(mcpOk.allowed, true);

  // desktop.session docked into preview (swap)
  undockSurface(session, 'preview');
  dockSurface(session, {
    slotId: 'preview', surface: 'desktop.session', label: 'HWND grant', honest: 'grant',
  });
  assert.equal(
    evaluateAgencyFrameGate(session, 'desktop.observe', { group: 'desktop' }).allowed,
    true,
  );
  assert.equal(
    evaluateAgencyFrameGate(session, 'browser_screenshot', { group: 'browser' }).allowed,
    false,
    'browser undocked when desktop took preview',
  );
});

test('paused frame refuses agency mutations even when docked', () => {
  // Dev preset: preview + methods; ecs has no preview slot for browser.
  const session = createSession({ preset: 'dev', id: 'af-gate-3' });
  dockSurface(session, {
    slotId: 'preview', surface: 'browser', label: 'Browser', honest: 'live',
  });
  dockSurface(session, {
    slotId: 'methods', surface: 'mcp.tools', label: 'MCP', honest: 'live',
  });
  // Membership is surface-keyed: vision may sit in any active slot for the gate.
  dockSurface(session, {
    slotId: 'terminal', surface: 'vision', label: 'Vision', honest: 'bound',
  });

  assert.equal(evaluateAgencyFrameGate(session, 'browser_screenshot', { group: 'browser' }).allowed, true);

  setAgencyActive(session, false);
  const pausedBrowser = evaluateAgencyFrameGate(session, 'browser_screenshot', { group: 'browser' });
  assert.equal(pausedBrowser.allowed, false);
  assert.equal(pausedBrowser.code, 'agency_frame_paused');
  assert.match(pausedBrowser.reason, /paused/i);

  assert.equal(
    evaluateAgencyFrameGate(session, 'artifact.analyzeImage', { group: 'vision' }).code,
    'agency_frame_paused',
  );
  assert.equal(
    evaluateAgencyFrameGate(session, 'x__y', { _mcpServer: 'x' }).code,
    'agency_frame_paused',
  );

  // Resume restores membership allow
  setAgencyActive(session, true);
  assert.equal(evaluateAgencyFrameGate(session, 'browser_screenshot', { group: 'browser' }).allowed, true);
});

test('fleet callToolDirect honors membership allow/deny + pause', async () => {
  clearAllSessions();
  let calls = 0;
  setFleetTools([
    {
      name: 'browser_screenshot',
      group: 'browser',
      execute: async () => { calls += 1; return { ok: true, shot: 'x.png' }; },
    },
    {
      name: 'memory_search',
      group: 'memory',
      execute: async () => ({ hits: [] }),
    },
  ]);

  // No session → allow
  const open = await callToolDirect('local', 'browser_screenshot', {});
  assert.equal(open.ok, true);
  assert.equal(calls, 1);

  const session = resetSession('dev', 'local');
  // Active empty → deny, executor not called
  const denied = await callToolDirect('local', 'browser_screenshot', {});
  assert.ok(denied.error);
  assert.match(denied.error, /outside AI scope/i);
  assert.equal(denied.agency_frame?.code, 'agency_frame_outside');
  assert.equal(calls, 1);

  dockSurface(session, {
    slotId: 'preview', surface: 'browser', label: 'Browser', source: 'manual', honest: 'live',
  });
  const allowed = await callToolDirect('local', 'browser_screenshot', {});
  assert.equal(allowed.ok, true);
  assert.equal(calls, 2);

  setAgencyActive(session, false);
  const paused = await callToolDirect('local', 'browser_screenshot', {});
  assert.match(paused.error, /paused/i);
  assert.equal(paused.agency_frame?.code, 'agency_frame_paused');
  assert.equal(calls, 2);

  // Ungated tool still works while paused
  const mem = await callToolDirect('local', 'memory_search', { q: 'x' });
  assert.deepEqual(mem, { hits: [] });

  clearAllSessions();
  setFleetTools([]);
});

async function restHarness(t) {
  clearAllSessions();
  const app = express();
  app.use(express.json());
  installAgencyFrameRoutes(app, {
    health: async () => ({ available: true, configured: true, engine: 'windows-uia' }),
    listTools: () => [{ name: 't1' }, { name: 't2' }],
    listServers: () => [{ name: 'demo' }],
    listEntities: () => ({ entities: [{ id: 'c1', name: 'Cast', status: 'ready' }], count: 1 }),
    carbonStatus: () => ({ available: true, version: '1.0.0', layers: [1, 2, 3, 4] }),
    identity: () => ({ pubkey: 'abcdef0123456789' }),
    capabilities: async () => ({
      models: [],
      localVision: { configured: true, model: 'gemma3:latest', desktopInputEnabled: true },
    }),
    browserStatus: () => ({ available: true, running: true, pages: [{}] }),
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
  return { request };
}

test('REST gate check: deny outside, allow docked, refuse when paused', async (t) => {
  const { request } = await restHarness(t);

  // GET alone must not activate the gate
  const peek = await request('GET', '/api/agency-frame/gate?tool=browser_screenshot&group=browser');
  assert.equal(peek.json.code, 'no_session');
  assert.equal(peek.json.allowed, true);

  // Dev preset includes preview + methods (browser + MCP docks)
  const created = await request('POST', '/api/agency-frame/session', {
    preset: 'dev', reset: true, auto: false,
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.session.preset, 'dev');

  const contract = await request('GET', '/api/agency-frame');
  assert.equal(contract.status, 200);
  assert.equal(contract.json.runtimeGate.enabled, true);
  assert.ok(contract.json.session);

  const deny = await request('GET', '/api/agency-frame/gate?tool=browser_screenshot&group=browser');
  assert.equal(deny.status, 200);
  assert.equal(deny.json.allowed, false);
  assert.equal(deny.json.code, 'agency_frame_outside');
  assert.equal(deny.json.family, 'browser');

  const docked = await request('POST', '/api/agency-frame/session/dock', {
    slotId: 'preview', surface: 'browser', label: 'Browser', honest: 'live',
  });
  assert.equal(docked.status, 200);
  assert.equal(docked.json.session.slots.preview.docked.surface, 'browser');

  const allow = await request('POST', '/api/agency-frame/gate/check', {
    tool: 'browser_navigate', group: 'browser',
  });
  assert.equal(allow.status, 200);
  assert.equal(allow.json.allowed, true);
  assert.equal(allow.json.code, 'agency_frame_member');

  await request('POST', '/api/agency-frame/session/agency', { active: false });
  const paused = await request('GET', '/api/agency-frame/gate?tool=browser_screenshot&group=browser');
  assert.equal(paused.json.allowed, false);
  assert.equal(paused.json.code, 'agency_frame_paused');

  // MCP family via mcp flag
  await request('POST', '/api/agency-frame/session/agency', { active: true });
  const mcpDeny = await request('GET', '/api/agency-frame/gate?tool=demo__ping&mcp=1');
  assert.equal(mcpDeny.json.allowed, false);
  assert.equal(mcpDeny.json.family, 'mcp');

  const mcpDock = await request('POST', '/api/agency-frame/session/dock', {
    slotId: 'methods', surface: 'mcp.tools', label: 'MCP', honest: 'live',
  });
  assert.equal(mcpDock.status, 200);
  const mcpAllow = await request('POST', '/api/agency-frame/gate/check', {
    tool: 'demo__ping', mcp: true,
  });
  assert.equal(mcpAllow.json.allowed, true);

  assert.ok(getSession('local'));
  clearAllSessions();
});

test('setSession store used by checkAgencyFrameToolAccess + persists across clear/reload path', () => {
  clearAllSessions();
  const session = createSession({ preset: 'creative', owner: 'alice' });
  dockSurface(session, {
    slotId: 'camera', surface: 'vision', label: 'Cam', honest: 'bound',
  });
  setSession('alice', session);

  assert.equal(
    checkAgencyFrameToolAccess('alice', 'artifact.analyzeImage', { group: 'vision' }).allowed,
    true,
  );
  assert.equal(
    checkAgencyFrameToolAccess('alice', 'browser_open', { group: 'browser' }).allowed,
    false,
  );
  assert.equal(
    checkAgencyFrameToolAccess('bob', 'browser_open', { group: 'browser' }).code,
    'no_session',
  );

  reloadSessionsFromDisk();
  const again = getSession('alice');
  assert.equal(again?.slots?.camera?.docked?.surface, 'vision');
  assert.equal(
    checkAgencyFrameToolAccess('alice', 'artifact.analyzeImage', { group: 'vision' }).allowed,
    true,
    'membership survives disk reload',
  );
  clearAllSessions();
});

test('ungated workflows allowed during session-store outage; carbon refused', () => {
  clearAllSessions();
  const path = join(DATA_DIR, 'agency-frame', 'sessions.json');
  mkdirSync(dirname(path), { recursive: true });
  // Corrupt the store so ensureLoaded fails closed.
  writeFileSync(path, 'NOT-JSON', { mode: 0o600 });
  // Force a reload attempt from the bad file.
  try {
    reloadSessionsFromDisk();
  } catch (e) {
    console.error('expected corrupt-store reload:', e.message);
  }

  const ungated = checkAgencyFrameWorkflowAccess('local', [{ type: 'llm' }, { type: 'text' }]);
  assert.equal(ungated.allowed, true);
  assert.equal(ungated.code, 'ungated');

  const gated = checkAgencyFrameWorkflowAccess('local', [{ type: 'carbon_encode' }]);
  assert.equal(gated.allowed, false);
  assert.equal(gated.code, 'agency_frame_store');

  // Recover: rewrite a valid empty store, then ordinary gate checks must retry without reloadSessionsFromDisk().
  const tmp = join(dirname(path), `.sessions.recover.${process.pid}.tmp`);
  writeFileSync(tmp, '{}\n', { mode: 0o600 });
  renameSync(tmp, path);
  assert.equal(
    checkAgencyFrameWorkflowAccess('local', [{ type: 'carbon_encode' }]).code,
    'no_session',
    'ordinary gated checks retry after the store recovers',
  );
  clearAllSessions();
});
