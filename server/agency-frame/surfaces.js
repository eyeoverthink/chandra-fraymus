/**
 * Probe existing Chandra surfaces for Agency Frame status.
 * All probes are injectable — tests never hit real desktop/MCP/browser.
 * Labels stay honest: stubs say stub; binds say bound / grant / live.
 */

import { dockSurface } from './model.js';

async function safe(label, fn) {
  try {
    return await fn();
  } catch (e) {
    console.error(`agency-frame surface ${label}:`, e.message);
    return { id: label, available: false, honest: 'error', error: e.message };
  }
}

export async function probeDesktop({ health } = {}) {
  return safe('desktop', async () => {
    if (typeof health !== 'function') {
      return {
        id: 'desktop',
        label: 'Desktop grant',
        available: false,
        honest: 'stub',
        note: 'Desktop broker not wired in this process',
        frameTool: 'desktop.session (selected HWND only — not full desktop)',
      };
    }
    const h = await health();
    const available = Boolean(h?.available || h?.configured);
    return {
      id: 'desktop',
      label: 'Desktop grant',
      available,
      honest: available ? 'grant' : 'unavailable',
      engine: h?.engine || null,
      configured: Boolean(h?.configured),
      note: available
        ? 'Selected-window grants only; frame membership must compose with allowlist'
        : 'Desktop driver not available on this host',
      frameTool: 'desktop.session',
    };
  });
}

export async function probeMcp({ listTools, listServers } = {}) {
  return safe('mcp', async () => {
    const tools = typeof listTools === 'function' ? await listTools() : [];
    const servers = typeof listServers === 'function' ? await listServers() : [];
    const toolCount = Array.isArray(tools) ? tools.length : (tools?.tools?.length || 0);
    const serverCount = Array.isArray(servers) ? servers.length : (servers?.length || 0);
    return {
      id: 'mcp',
      label: 'MCP gateway',
      available: toolCount > 0 || serverCount > 0,
      honest: toolCount > 0 ? 'live' : 'stub',
      toolCount,
      serverCount,
      note: toolCount > 0
        ? `${toolCount} MCP tool(s) advertised; frame does not invent a new transport`
        : 'MCP tools endpoint empty or unavailable',
      frameTool: 'mcp.tools',
    };
  });
}

export async function probeBrowser({ browserStatus } = {}) {
  return safe('browser', async () => {
    if (typeof browserStatus !== 'function') {
      return {
        id: 'browser',
        label: 'Browser preview',
        available: false,
        honest: 'stub',
        note: 'Browser service not wired',
        frameTool: 'browser.screenshot (frame-scoped when docked)',
      };
    }
    const s = await browserStatus();
    const pages = s?.pages?.length ?? s?.openPages ?? 0;
    const available = Boolean(s?.ready || s?.available || pages > 0 || s?.engine);
    return {
      id: 'browser',
      label: 'Browser preview',
      available,
      honest: available ? 'live' : 'idle',
      pages: Number(pages) || 0,
      note: available
        ? 'Headless / extension browser — dock into Preview for frame scope'
        : 'No open browser pages; open via Browser panel then dock',
      frameTool: 'browser.screenshot',
      raw: s && typeof s === 'object' ? { engine: s.engine, ready: s.ready } : undefined,
    };
  });
}

export async function probeVision({ capabilities } = {}) {
  return safe('vision', async () => {
    let localVision = { configured: true, desktopInputEnabled: false, accuracyVerified: false };
    if (typeof capabilities === 'function') {
      const caps = await capabilities();
      localVision = caps?.localVision || localVision;
    }
    return {
      id: 'vision',
      label: 'Local vision',
      available: Boolean(localVision?.configured),
      honest: localVision?.desktopInputEnabled ? 'grant' : 'stub',
      model: localVision?.model || 'gemma3:latest',
      desktopInputEnabled: Boolean(localVision?.desktopInputEnabled),
      accuracyVerified: Boolean(localVision?.accuracyVerified),
      note: localVision?.desktopInputEnabled
        ? 'Desktop image input enabled for framed grants'
        : 'Vision helper present; camera ingress into frame is a labeled stub until membership capture',
      frameTool: 'local-vision-helper',
    };
  });
}

export async function probeCast({ listEntities } = {}) {
  return safe('cast', async () => {
    if (typeof listEntities !== 'function') {
      return {
        id: 'cast',
        label: 'Cast (ECS props)',
        available: false,
        honest: 'stub',
        entities: [],
        note: 'Cast store not wired',
      };
    }
    const entities = await listEntities();
    const list = Array.isArray(entities) ? entities : (entities?.entities || []);
    const sample = list.slice(0, 3).map((e) => ({
      id: e.id,
      name: e.components?.identity?.name || e.name || e.id,
      status: e.status,
      kind: e.kind,
    }));
    return {
      id: 'cast',
      label: 'Cast (ECS props)',
      available: list.length > 0,
      honest: list.length ? 'bound' : 'empty',
      count: list.length,
      sample,
      note: list.length
        ? `Pin up to 3 Cast people/props as A|B|C rigid body (${list.length} available)`
        : 'No Cast entities yet — ECS slot shows empty A|B|C placeholders',
      frameTool: 'cast.list',
    };
  });
}

export async function probeCarbon({ carbonStatus } = {}) {
  return safe('carbon', async () => {
    if (typeof carbonStatus !== 'function') {
      return {
        id: 'carbon',
        label: 'Carbon DNA',
        available: false,
        honest: 'stub',
        note: 'Carbon routes not wired',
      };
    }
    const s = await carbonStatus();
    return {
      id: 'carbon',
      label: 'Carbon DNA',
      available: Boolean(s?.version || s?.layers),
      honest: 'bound',
      version: s?.version || null,
      layers: Array.isArray(s?.layers) ? s.layers.length : 0,
      capabilities: s?.capabilities || [],
      note: 'Frame session can bind a Carbon fingerprint — not a new encoding stack',
      frameTool: 'carbon.status',
    };
  });
}

export async function probeDnaIdentity({ identity } = {}) {
  return safe('dna', async () => {
    if (typeof identity !== 'function') {
      return {
        id: 'dna',
        label: 'Streaming identity',
        available: false,
        honest: 'stub',
        note: 'Streaming identity not initialized',
      };
    }
    const id = await identity();
    const pubkey = id?.pubkey || null;
    return {
      id: 'dna',
      label: 'Streaming identity',
      available: Boolean(pubkey),
      honest: pubkey ? 'bound' : 'uninitialized',
      pubkeyPreview: pubkey ? `${String(pubkey).slice(0, 12)}…` : null,
      number: id?.number ?? null,
      note: pubkey
        ? 'Ed25519 streaming identity available for frame DNA strip'
        : 'Mint an artifact or initialize streaming identity first',
      frameTool: 'streaming.identity',
    };
  });
}

export async function probeModel({ capabilities } = {}) {
  return safe('model', async () => {
    if (typeof capabilities !== 'function') {
      return {
        id: 'model',
        label: 'Model',
        available: false,
        honest: 'stub',
        name: null,
      };
    }
    const caps = await capabilities();
    const preferred = caps?.preferredModel?.name
      || caps?.models?.find((m) => m.provider === 'ollama' && m.allowed !== false)?.name
      || null;
    return {
      id: 'model',
      label: 'Model',
      available: Boolean(preferred),
      honest: preferred ? 'live' : 'unknown',
      name: preferred,
      provider: caps?.preferredModel?.provider || 'ollama',
    };
  });
}

export async function probeAllSurfaces(deps = {}) {
  const [desktop, mcp, browser, vision, cast, carbon, dna, model] = await Promise.all([
    probeDesktop(deps),
    probeMcp(deps),
    probeBrowser(deps),
    probeVision(deps),
    probeCast(deps),
    probeCarbon(deps),
    probeDnaIdentity(deps),
    probeModel(deps),
  ]);
  return { desktop, mcp, browser, vision, cast, carbon, dna, model };
}

/**
 * Auto-bind cheap real data into empty active slots (idempotent; won't overwrite docks).
 */
export function autoBindCheap(session, surfaces, now = Date.now()) {
  if (session.slots.code?.active && !session.slots.code.docked) {
    dockSurface(session, {
      slotId: 'code',
      surface: 'owned-routes',
      label: 'Owned routes / app-builder (frame-scoped stub until a build is pinned)',
      source: 'auto',
      honest: 'stub',
    }, now);
  }
  if (session.slots.methods?.active && !session.slots.methods.docked && surfaces.mcp) {
    dockSurface(session, {
      slotId: 'methods',
      surface: 'mcp.tools',
      label: surfaces.mcp.toolCount
        ? `MCP tools (${surfaces.mcp.toolCount})`
        : 'MCP tools (none listed)',
      source: 'auto',
      honest: surfaces.mcp.honest,
      meta: { toolCount: surfaces.mcp.toolCount || 0 },
    }, now);
  }
  if (session.slots.terminal?.active && !session.slots.terminal.docked) {
    dockSurface(session, {
      slotId: 'terminal',
      surface: 'run-history',
      label: 'Run / receipt strip (binds to /api/run-history when opened)',
      source: 'auto',
      honest: 'stub',
    }, now);
  }
  if (session.slots.preview?.active && !session.slots.preview.docked && surfaces.browser) {
    dockSurface(session, {
      slotId: 'preview',
      surface: 'browser',
      label: surfaces.browser.available
        ? `Browser (${surfaces.browser.pages || 0} page(s))`
        : 'Browser preview (idle)',
      source: 'auto',
      honest: surfaces.browser.honest,
      meta: { pages: surfaces.browser.pages || 0 },
    }, now);
  }
  if (session.slots.camera?.active && !session.slots.camera.docked && surfaces.vision) {
    dockSurface(session, {
      slotId: 'camera',
      surface: 'vision',
      label: surfaces.vision.desktopInputEnabled
        ? `Vision · ${surfaces.vision.model}`
        : `Camera ingress stub · ${surfaces.vision.model || 'local-vision'}`,
      source: 'auto',
      honest: surfaces.vision.honest,
      meta: { model: surfaces.vision.model },
    }, now);
  }
  if (session.slots.ecs?.active && !session.slots.ecs.docked && surfaces.cast) {
    const sample = surfaces.cast.sample || [];
    dockSurface(session, {
      slotId: 'ecs',
      surface: 'cast',
      label: sample.length
        ? `Cast rigid body · ${sample.map((s) => s.name).join(' | ')}`
        : 'ECS A|B|C placeholders (Cast empty)',
      source: 'auto',
      honest: surfaces.cast.honest,
      meta: { sample, count: surfaces.cast.count || 0 },
    }, now);
  }
  if (session.slots.dna?.active && !session.slots.dna.docked) {
    const carbonOk = surfaces.carbon?.available;
    const dnaOk = surfaces.dna?.available;
    dockSurface(session, {
      slotId: 'dna',
      surface: dnaOk ? 'streaming.identity' : (carbonOk ? 'carbon.status' : 'dna'),
      label: dnaOk
        ? `DNA · ${surfaces.dna.pubkeyPreview}`
        : (carbonOk ? `Carbon ${surfaces.carbon.version} (${surfaces.carbon.layers} layers)` : 'DNA identity unbound'),
      source: 'auto',
      honest: dnaOk || carbonOk ? 'bound' : 'stub',
      meta: {
        pubkeyPreview: surfaces.dna?.pubkeyPreview || null,
        carbonVersion: surfaces.carbon?.version || null,
      },
    }, now);
  }
  return session;
}
