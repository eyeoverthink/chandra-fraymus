/**
 * Agency Frame (P0) — spatial AI agency boundary.
 * Interior membership = what the model may see / tool against.
 * Exterior = out of AI scope. No OS window manager here — in-app slots only.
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
    preset: p.id,
    presetLabel: p.label,
    agencyActive: true,
    createdAt: now,
    updatedAt: now,
    slots,
    membership: [],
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

export function membershipOf(session) {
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

export function aiCanSeeCount(session) {
  return membershipOf(session).length;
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
  const def = emptySlot(slotId);
  session.slots[slotId] = {
    ...def,
    active: session.slots[slotId].active,
  };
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
    const was = session.slots[id];
    const active = p.slots.includes(id);
    if (!active) {
      session.slots[id] = { ...emptySlot(id), active: false };
    } else if (!was || !was.active) {
      session.slots[id] = { ...(was?.docked ? was : emptySlot(id)), active: true };
      if (!session.slots[id].docked) session.slots[id].stub = true;
    } else {
      session.slots[id].active = true;
    }
  }
  session.updatedAt = now;
  session.membership = membershipOf(session);
  return session;
}

export function setAgencyActive(session, active, now = Date.now()) {
  session.agencyActive = Boolean(active);
  session.updatedAt = now;
  return session;
}

export function publicSession(session) {
  return {
    ...session,
    membership: membershipOf(session),
    aiCanSee: aiCanSeeCount(session),
    activeSlots: listActiveSlots(session).map((s) => s.id),
  };
}

export function contractDoc() {
  return {
    version: FRAME_VERSION,
    phase: 'P0',
    form: 'in-app Nexus Agency Frame',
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
