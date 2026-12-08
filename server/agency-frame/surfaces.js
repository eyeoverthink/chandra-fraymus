/**
 * Probe existing Chandra surfaces for Agency Frame status.
 * All probes are injectable — tests never hit real desktop/MCP/browser.
 * Labels stay honest: stubs say stub; binds say bound / grant / live.
 */

import { dockSurface } from './model.js';

const PROBE_TIMEOUT_MS = 2_500;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} probe timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function safe(label, fn) {
  try {
    return await withTimeout(Promise.resolve().then(fn), PROBE_TIMEOUT_MS, label);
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
    const operational = Boolean(h?.available);
    const configured = Boolean(h?.configured);
    return {
      id: 'desktop',
      label: 'Desktop grant',
      available: operational,
      configured,
      honest: operational ? 'grant' : (configured ? 'unavailable' : 'stub'),
      engine: h?.engine || null,
      note: operational
        ? 'Selected-window grants only; frame membership must compose with allowlist'
        : (configured
          ? 'Desktop driver configured but not available on this host'
          : 'Desktop driver not available on this host'),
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
      honest: toolCount > 0 ? 'live' : (serverCount > 0 ? 'idle' : 'stub'),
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
    const pages = Array.isArray(s?.pages) ? s.pages.length : (Number(s?.openPages) || 0);
    const installed = Boolean(s?.available);
    const running = Boolean(s?.running || s?.ready);
    const live = running || pages > 0;
    return {
      id: 'browser',
      label: 'Browser preview',
      available: live,
      installed,
      running,
      honest: live ? 'live' : (installed ? 'idle' : 'stub'),
      pages,
      note: live
        ? 'Headless / extension browser — dock into Preview for frame scope'
        : (installed
          ? 'Browser package present but not running; open a page then dock'
          : 'No browser available'),
      frameTool: 'browser.screenshot',
      raw: s && typeof s === 'object' ? { engine: s.engine, ready: s.ready, running: s.running } : undefined,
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
    // Prefer a bounded sample when the injector supports { limit }.
    const entities = await listEntities({ limit: 3 });
    const list = Array.isArray(entities) ? entities : (entities?.entities || []);
    const sample = list.slice(0, 3).map((e) => ({
      id: e.id,
      name: e.components?.identity?.name || e.name || e.id,
      status: e.status,
      kind: e.kind,
    }));
    const count = Number(entities?.count ?? list.length);
    return {
      id: 'cast',
      label: 'Cast (ECS props)',
      available: count > 0 || sample.length > 0,
      honest: (count > 0 || sample.length > 0) ? 'bound' : 'empty',
      count,
      sample,
      note: sample.length
        ? `Pin up to 3 Cast people/props as A|B|C rigid body (${count} available)`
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
    const available = Boolean(s?.available ?? (s?.ok || s?.live));
    return {
      id: 'carbon',
      label: 'Carbon DNA',
      available,
      honest: available ? 'bound' : (s?.version ? 'catalog' : 'stub'),
      version: s?.version || null,
      layers: Array.isArray(s?.layers) ? s.layers.length : 0,
      capabilities: s?.capabilities || [],
      note: available
        ? 'Carbon service reachable — frame can bind a fingerprint'
        : (s?.version
          ? 'Carbon capability catalog only — not verified live for this session'
          : 'Carbon status unavailable'),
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

function suppressed(session, slotId) {
  return Array.isArray(session.autoSuppressed) && session.autoSuppressed.includes(slotId);
}

function shouldAutoFill(session, slotId) {
  if (!session.slots[slotId]?.active) return false;
  if (suppressed(session, slotId)) return false;
  const docked = session.slots[slotId].docked;
  if (!docked) return true;
  // Refresh auto docks; never overwrite manual docks.
  return docked.source === 'auto';
}

/**
 * Auto-bind cheap real data into empty active slots.
 * Skips autoSuppressed (intentional undocks). Refreshes prior auto docks; leaves manual docks alone.
 */
export function autoBindCheap(session, surfaces, now = Date.now()) {
  if (shouldAutoFill(session, 'code')) {
    dockSurface(session, {
      slotId: 'code',
      surface: 'owned-routes',
      label: 'Owned routes / app-builder (frame-scoped stub until a build is pinned)',
      source: 'auto',
      honest: 'stub',
    }, now);
  }
  if (shouldAutoFill(session, 'methods') && surfaces.mcp) {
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
  if (shouldAutoFill(session, 'terminal')) {
    dockSurface(session, {
      slotId: 'terminal',
      surface: 'run-history',
      label: 'Run / receipt strip (binds to /api/run-history when opened)',
      source: 'auto',
      honest: 'stub',
    }, now);
  }
  if (shouldAutoFill(session, 'preview') && surfaces.browser) {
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
  if (shouldAutoFill(session, 'camera') && surfaces.vision) {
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
  if (shouldAutoFill(session, 'ecs') && surfaces.cast) {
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
  if (shouldAutoFill(session, 'dna')) {
    const carbonOk = surfaces.carbon?.available;
    const dnaOk = surfaces.dna?.available;
    dockSurface(session, {
      slotId: 'dna',
      surface: dnaOk ? 'streaming.identity' : (carbonOk ? 'carbon.status' : 'dna'),
      label: dnaOk
        ? `DNA · ${surfaces.dna.pubkeyPreview}`
        : (carbonOk
          ? `Carbon ${surfaces.carbon.version} (${surfaces.carbon.layers} layers)`
          : 'DNA identity unbound'),
      source: 'auto',
      honest: dnaOk || carbonOk ? 'bound' : (surfaces.carbon?.honest === 'catalog' ? 'catalog' : 'stub'),
      meta: {
        pubkeyPreview: surfaces.dna?.pubkeyPreview || null,
        carbonVersion: surfaces.carbon?.version || null,
      },
    }, now);
  }
  return session;
}
