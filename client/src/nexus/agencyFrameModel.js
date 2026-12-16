/**
 * Client-side Agency Frame layout helpers (pure — unit-tested).
 * Mirrors server slot order for the ECS / Dev / Creative presets.
 */

export const FRAME_PHASE = 'P0+P1';

export const PRESET_LAYOUTS = Object.freeze({
  ecs: {
    id: 'ecs',
    label: 'ECS · Data Security',
    grid: [
      ['code', 'camera', 'ecs'],
      ['methods', 'camera', 'ecs'],
      ['terminal', 'dna', 'dna'],
    ],
  },
  dev: {
    id: 'dev',
    label: 'Dev workbench',
    grid: [
      ['code', 'preview'],
      ['methods', 'preview'],
      ['terminal', 'terminal'],
    ],
  },
  creative: {
    id: 'creative',
    label: 'Creative',
    grid: [
      ['preview', 'camera', 'ecs'],
      ['preview', 'dna', 'ecs'],
      ['terminal', 'terminal', 'terminal'],
    ],
  },
});

export const HONEST_TONE = Object.freeze({
  bound: { label: 'bound', color: '#34d399' },
  live: { label: 'live', color: '#34d399' },
  grant: { label: 'grant', color: '#60a5fa' },
  catalog: { label: 'catalog', color: '#94a3b8' },
  stub: { label: 'stub', color: '#fbbf24' },
  idle: { label: 'idle', color: '#888' },
  empty: { label: 'empty', color: '#666' },
  uninitialized: { label: 'uninitialized', color: '#f59e0b' },
  unavailable: { label: 'unavailable', color: '#f87171' },
  error: { label: 'error', color: '#f87171' },
  denied: { label: 'denied', color: '#f87171' },
  unknown: { label: 'unknown', color: '#888' },
});

/** Surfaces the frame UI can pin into a slot (honest labels). */
export const DOCKABLE_SURFACES = Object.freeze([
  { surface: 'owned-routes', label: 'Owned routes / app-builder', slotHint: 'code', honest: 'stub' },
  { surface: 'mcp.tools', label: 'MCP tools', slotHint: 'methods', honest: 'live' },
  { surface: 'run-history', label: 'Run / receipt strip', slotHint: 'terminal', honest: 'stub' },
  { surface: 'browser', label: 'Browser preview', slotHint: 'preview', honest: 'idle' },
  { surface: 'vision', label: 'Local vision / camera', slotHint: 'camera', honest: 'stub' },
  { surface: 'cast', label: 'Cast ECS props', slotHint: 'ecs', honest: 'bound' },
  { surface: 'streaming.identity', label: 'Streaming DNA identity', slotHint: 'dna', honest: 'bound' },
  { surface: 'carbon.status', label: 'Carbon DNA catalog', slotHint: 'dna', honest: 'catalog' },
  { surface: 'desktop.session', label: 'Desktop grant (HWND) — OS overlay dock', slotHint: 'preview', honest: 'grant' },
]);

/** Honest client copy: P1 OS overlay is Windows-first; non-Windows chrome is a no-op. */
export const OVERLAY_PLATFORM_NOTE = 'OS hollow-rim overlay is Windows-first. On Linux/macOS the rim chrome is a no-op; docked HWND membership and capture bounds still apply when the desktop broker is available.';

export function formatFrameClock(date = new Date(), timeZone = undefined) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '—';
  const weekday = d.toLocaleDateString('en-US', { weekday: 'short', timeZone });
  const md = d.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: '2-digit', timeZone });
  const tm = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone });
  return `${weekday} ${md} ${tm}`;
}

export function ecsRigidBody(sample = []) {
  const letters = ['A', 'B', 'C'];
  return letters.map((letter, i) => {
    const ent = sample[i];
    return {
      letter,
      id: ent?.id || null,
      name: ent?.name || null,
      status: ent?.status || null,
      empty: !ent,
    };
  });
}

export function membershipBadge(session) {
  const n = Number(session?.aiCanSee ?? session?.membership?.length ?? 0);
  const agency = session?.agencyActive !== false;
  return {
    count: n,
    agencyActive: agency,
    label: agency
      ? (n ? `AI can see: ${n} surface${n === 1 ? '' : 's'}` : 'AI can see: 0 surfaces (empty frame)')
      : 'Agency paused — frame vision off',
  };
}

export function slotPanelModel(slot, surfaces = {}) {
  if (!slot) return null;
  const docked = slot.docked;
  const honest = docked?.honest || (slot.stub ? 'stub' : 'empty');
  const tone = HONEST_TONE[honest] || HONEST_TONE.unknown;
  let body = docked?.label || slot.description;
  let extras = {};

  if (slot.id === 'ecs') {
    const sample = docked?.meta?.sample || surfaces.cast?.sample || [];
    extras.rigid = ecsRigidBody(sample);
  }
  if (slot.id === 'dna') {
    extras.pubkeyPreview = docked?.meta?.pubkeyPreview || surfaces.dna?.pubkeyPreview || null;
    extras.carbonVersion = docked?.meta?.carbonVersion || surfaces.carbon?.version || null;
  }
  if (slot.id === 'terminal') {
    extras.receiptHint = 'SHA / receipt lines appear when runs bind into this slot';
  }
  if (slot.id === 'camera') {
    extras.visionNote = surfaces.vision?.note || 'Camera ingress is a labeled stub until framed capture membership';
  }
  if (slot.id === 'methods') {
    extras.toolCount = docked?.meta?.toolCount ?? surfaces.mcp?.toolCount ?? 0;
  }

  return {
    id: slot.id,
    label: slot.label,
    kind: slot.kind,
    active: Boolean(slot.active),
    docked: Boolean(docked),
    honest,
    tone,
    body,
    surface: docked?.surface || null,
    extras,
  };
}

export function layoutCells(presetId, slots) {
  const layout = PRESET_LAYOUTS[presetId] || PRESET_LAYOUTS.ecs;
  const seen = new Set();
  const cells = [];
  for (let r = 0; r < layout.grid.length; r++) {
    const row = layout.grid[r];
    for (let c = 0; c < row.length; c++) {
      const id = row[c];
      if (seen.has(id)) continue;
      seen.add(id);
      let rowSpan = 1;
      let colSpan = 1;
      for (let rr = r + 1; rr < layout.grid.length; rr++) {
        if (layout.grid[rr][c] === id) rowSpan++;
        else break;
      }
      for (let cc = c + 1; cc < row.length; cc++) {
        if (row[cc] === id) colSpan++;
        else break;
      }
      const slot = slots?.[id];
      if (slot && slot.active === false) continue;
      cells.push({ id, row: r + 1, col: c + 1, rowSpan, colSpan });
    }
  }
  return { preset: layout, cells };
}

export function outsideScopeCopy() {
  return {
    title: 'Outside AI scope',
    body: 'Nexus chrome, undocked panels, and this gutter are not in model vision or frame tool context. Dock a surface into the rim to grant agency.',
  };
}
