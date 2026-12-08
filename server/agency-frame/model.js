/**
 * Agency Frame (P0+) — spatial AI agency boundary.
 * Interior membership = what the model may see / tool against (when agencyActive).
 * Exterior = out of AI scope. No OS window manager here — in-app slots only.
 *
 * Runtime membership gating (desktop/browser/MCP/vision + similar) lives in gate.js
 * and is enforced from fleet tool execution when a session exists for the principal.
 */

export const FRAME_VERSION = 'agency-frame/1';

export const SLOT_DEFS = Object.freeze({
  code: {
    id: 'code',
    label: 'CODE',
    kind: 'code',
    description: 'Owned routes / app-builder / fleet code surface inside the frame',
  },
  methods: {
    id: 'methods',
    label: 'Methods',
    kind: 'methods',
    description: 'Callable agent actions scoped to the framed code surface',
  },
  terminal: {
    id: 'terminal',
    label: 'Terminal',
    kind: 'terminal',
    description: 'Verified run log / receipt transcript (SHA-flavored)',
  },
  preview: {
    id: 'preview',
    label: 'Preview',
    kind: 'browser',
    description: 'Browser / preview pane (frame-scoped, not full desktop)',
  },
  camera: {
    id: 'camera',
    label: 'Camera',
    kind: 'vision',
    description: 'Vision ingress into the frame (stub until capture membership)',
  },
  ecs: {
    id: 'ecs',
    label: 'ECS · Rigid body',
    kind: 'ecs',
    description: 'Cast A|B|C chars/props pinned as one addressable rigid body',
  },
  dna: {
    id: 'dna',
    label: 'DNA',
    kind: 'identity',
    description: 'Carbon / streaming identity fingerprint bound to this frame session',
  },
});

export const SLOT_ORDER = Object.freeze(['code', 'methods', 'terminal', 'preview', 'camera', 'ecs', 'dna']);

export const PRESETS = Object.freeze({
  ecs: {
    id: 'ecs',
    label: 'ECS · Data Security',
    slots: ['code', 'methods', 'terminal', 'camera', 'ecs', 'dna'],
  },
  dev: {
    id: 'dev',
    label: 'Dev workbench',
    slots: ['code', 'terminal', 'preview', 'methods'],
  },
  creative: {
    id: 'creative',
    label: 'Creative',
    slots: ['preview', 'ecs', 'dna', 'camera', 'terminal'],
  },
});

export const PRIVACY_CONTRACT = Object.freeze({
  spatial: 'Model vision and tool context are limited to surfaces docked inside the Agency Frame membership set.',
  defaultDeny: 'Undocked Nexus chrome, drawer panels, and personal workspace outside the rim are out of AI scope.',
  noOsOverlay: 'P0 is an in-app hollow frame only — not a Windows/OS overlay window manager (P1 later).',
  seals: 'Frame membership composes with existing PHI seal and untrusted-observation envelopes; it does not replace them.',
  enforcement: 'When an Agency Frame session exists and agency is active, fleet tools for desktop/browser/MCP/vision (and similar cast/carbon) run only if a matching surface is docked; paused agency refuses those actions.',
});

function clampLimit(n, fallback = 24) {
  return Math.min(100, Math.max(1, Number.parseInt(n, 10) || fallback));
}

export function emptySlot(slotId) {
  const def = SLOT_DEFS[slotId];
  if (!def) throw new Error(`Unknown Agency Frame slot: ${slotId}`);
  return {
    id: def.id,
    label: def.label,
    kind: def.kind,
    description: def.description,
    docked: null,
    stub: true,
  };
}

export function createSession({
  preset = 'ecs',
  now = Date.now(),
  id = `af-${now.toString(36)}`,
  owner = 'local',
} = {}) {
  const p = PRESETS[preset] || PRESETS.ecs;
  const slots = {};
  for (const slotId of SLOT_ORDER) {
    slots[slotId] = emptySlot(slotId);
    slots[slotId].active = p.slots.includes(slotId);
  }
  return {
    version: FRAME_VERSION,
    id,
    owner: String(owner || 'local'),
    preset: p.id,
    presetLabel: p.label,
    agencyActive: true,
    createdAt: now,
    updatedAt: now,
    slots,
    membership: [],
    /** Slots the operator intentionally undocked — auto-bind must not restore them. */
    autoSuppressed: [],
    outsideScope: {
      label: 'Outside AI scope',
      note: 'Anything rendered below / outside the double rim is not in model vision or frame tool context.',
    },
    privacy: PRIVACY_CONTRACT,
  };
}

export function listActiveSlots(session) {
  return SLOT_ORDER
    .map((id) => session.slots[id])
    .filter((s) => s && s.active);
}

/** Docked surfaces that would be AI-visible when agency is active. */
export function dockedMembers(session) {
  const members = [];
  for (const slot of listActiveSlots(session)) {
    if (slot.docked) {
      members.push({
        slotId: slot.id,
        surface: slot.docked.surface,
        label: slot.docked.label,
        source: slot.docked.source || 'frame',
        honest: slot.docked.honest || 'bound',
      });
    }
  }
  return members;
}

/** Effective membership: empty while agency is paused. */
export function membershipOf(session) {
  if (!session?.agencyActive) return [];
  return dockedMembers(session);
}

export function aiCanSeeCount(session) {
  return membershipOf(session).length;
}

function clearAutoSuppress(session, slotId) {
  if (!Array.isArray(session.autoSuppressed)) session.autoSuppressed = [];
  session.autoSuppressed = session.autoSuppressed.filter((id) => id !== slotId);
}

/**
 * Dock a Chandra surface into a frame slot. Does not invent HWND/OS windows.
 */
export function dockSurface(session, { slotId, surface, label, source, honest, meta } = {}, now = Date.now()) {
  if (!session?.slots?.[slotId]) {
    const err = new Error(`Unknown or inactive slot: ${slotId}`);
    err.status = 400;
    throw err;
  }
  const slot = session.slots[slotId];
  if (!slot.active) {
    const err = new Error(`Slot ${slotId} is not in the current preset`);
    err.status = 400;
    throw err;
  }
  if (!surface || typeof surface !== 'string') {
    const err = new Error('surface is required');
    err.status = 400;
    throw err;
  }
  slot.docked = {
    surface: String(surface).slice(0, 120),
    label: String(label || surface).slice(0, 200),
    source: String(source || 'manual').slice(0, 80),
    honest: String(honest || 'bound').slice(0, 80),
    meta: meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : undefined,
    dockedAt: now,
  };
  slot.stub = false;
  clearAutoSuppress(session, slotId);
  session.updatedAt = now;
  session.membership = membershipOf(session);
  return session;
}

export function undockSurface(session, slotId, now = Date.now()) {
  if (!session?.slots?.[slotId]) {
    const err = new Error(`Unknown slot: ${slotId}`);
    err.status = 400;
    throw err;
  }
  const wasAuto = session.slots[slotId]?.docked?.source === 'auto';
  const def = emptySlot(slotId);
  session.slots[slotId] = {
    ...def,
    active: session.slots[slotId].active,
  };
  if (!Array.isArray(session.autoSuppressed)) session.autoSuppressed = [];
  // Intentional undock: suppress auto-restore whether prior dock was auto or manual.
  if (!session.autoSuppressed.includes(slotId)) session.autoSuppressed.push(slotId);
  // Keep wasAuto unused except as documentation signal for tests
  void wasAuto;
  session.updatedAt = now;
  session.membership = membershipOf(session);
  return session;
}

export function applyPreset(session, presetId, now = Date.now()) {
  const p = PRESETS[presetId];
  if (!p) {
    const err = new Error(`Unknown preset: ${presetId}`);
    err.status = 400;
    throw err;
  }
  session.preset = p.id;
  session.presetLabel = p.label;
  for (const id of SLOT_ORDER) {
    const was = session.slots[id] || emptySlot(id);
    const active = p.slots.includes(id);
    // Preserve docked state while inactive so switching presets back restores pins.
    session.slots[id] = {
      ...was,
      id,
      label: SLOT_DEFS[id].label,
      kind: SLOT_DEFS[id].kind,
      description: SLOT_DEFS[id].description,
      active,
      stub: was.docked ? false : true,
      docked: was.docked || null,
    };
  }
  session.updatedAt = now;
  session.membership = membershipOf(session);
  return session;
}

export function setAgencyActive(session, active, now = Date.now()) {
  session.agencyActive = Boolean(active);
  session.updatedAt = now;
  session.membership = membershipOf(session);
  return session;
}

export function toggleAgency(session, now = Date.now()) {
  return setAgencyActive(session, !session.agencyActive, now);
}

export function publicSession(session) {
  const docked = dockedMembers(session);
  return {
    ...session,
    membership: membershipOf(session),
    dockedCount: docked.length,
    aiCanSee: aiCanSeeCount(session),
    activeSlots: listActiveSlots(session).map((s) => s.id),
    autoSuppressed: [...(session.autoSuppressed || [])],
  };
}

export function contractDoc() {
  return {
    version: FRAME_VERSION,
    phase: 'P0',
    form: 'in-app Nexus Agency Frame',
    runtimeGate: {
      enabled: true,
      families: ['desktop', 'browser', 'mcp', 'vision', 'cast', 'carbon'],
      pausedRefuses: true,
      noSessionBypass: true,
    },
    nonGoals: [
      'OS overlay / HWND docking (P1)',
      '16384D absorption',
      'Fake desktop window manager',
      'Full desktop vision without grants',
    ],
    slots: SLOT_ORDER.map((id) => SLOT_DEFS[id]),
    presets: Object.values(PRESETS),
    privacy: PRIVACY_CONTRACT,
  };
}

export { clampLimit };
