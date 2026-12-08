/**
 * Agency Frame runtime membership gate.
 *
 * When a principal has an Agency Frame session that is agencyActive:
 *   desktop / browser / MCP / vision (and similar cast/carbon/DNA) tool calls
 *   are allowed only if a matching surface is docked with authorizing honesty
 *   (bound / live / grant — not stub/idle/unavailable placeholders).
 *
 * When the frame is paused (agencyActive=false): those agency mutations /
 * in-frame actions are refused honestly — membership is empty for AI vision.
 *
 * No session → no gate (operators who never opened the frame keep prior tool access).
 * Session store unavailable → fail closed for gated families.
 */

import { dockedMembers, membershipOf } from './model.js';
import { getSession } from './sessions.js';

/** Private — do not export the mutable Set (callers must not .add). */
const AUTHORIZING_HONEST = new Set(['bound', 'live', 'grant']);

/** Read-only list of honesty values that authorize tool families. */
export const AUTHORIZING_HONEST_VALUES = Object.freeze(['bound', 'live', 'grant']);

export function isAuthorizingHonest(honest) {
  return AUTHORIZING_HONEST.has(String(honest || '').toLowerCase());
}

/** Families whose tools are spatial / agency-bound. */
export const GATED_FAMILIES = Object.freeze({
  desktop: Object.freeze({
    id: 'desktop',
    label: 'desktop',
    surfaces: Object.freeze(['desktop', 'desktop.session']),
    hint: 'Dock a live desktop.session grant into the Agency Frame (e.g. Preview slot)',
  }),
  browser: Object.freeze({
    id: 'browser',
    label: 'browser',
    surfaces: Object.freeze(['browser']),
    hint: 'Dock a live browser surface into the Agency Frame Preview slot',
  }),
  vision: Object.freeze({
    id: 'vision',
    label: 'vision',
    surfaces: Object.freeze(['vision', 'local-vision-helper']),
    hint: 'Dock a live vision surface into the Agency Frame Camera slot',
  }),
  mcp: Object.freeze({
    id: 'mcp',
    label: 'MCP',
    surfaces: Object.freeze(['mcp.tools', 'mcp']),
    hint: 'Dock live mcp.tools into the Agency Frame Methods slot',
  }),
  cast: Object.freeze({
    id: 'cast',
    label: 'cast',
    surfaces: Object.freeze(['cast']),
    hint: 'Dock a bound cast surface into the Agency Frame ECS slot',
  }),
  carbon: Object.freeze({
    id: 'carbon',
    label: 'carbon/DNA',
    surfaces: Object.freeze(['carbon.status', 'streaming.identity', 'dna', 'carbon']),
    hint: 'Dock carbon.status or streaming.identity (bound/live) into the Agency Frame DNA slot',
  }),
});

/** Workflow node types → gated family id. */
export const WORKFLOW_NODE_FAMILIES = Object.freeze({
  carbon_encode: 'carbon',
  carbon_plasmid: 'carbon',
  carbon_checkpoint: 'carbon',
});

function surfaceMatches(dockedSurface, allowed) {
  const s = String(dockedSurface || '').toLowerCase();
  if (!s) return false;
  return allowed.some((a) => {
    const want = String(a).toLowerCase();
    return s === want || s.startsWith(`${want}.`) || want.startsWith(`${s}.`);
  });
}

function probeForSurface(surface, surfaces) {
  if (!surfaces || typeof surfaces !== 'object') return null;
  const s = String(surface || '').toLowerCase();
  if (s === 'browser' || s.startsWith('browser.')) return surfaces.browser || null;
  if (s === 'desktop' || s.startsWith('desktop.')) return surfaces.desktop || null;
  if (s === 'vision' || s === 'local-vision-helper') return surfaces.vision || null;
  if (s === 'mcp' || s.startsWith('mcp.')) return surfaces.mcp || null;
  if (s === 'cast' || s.startsWith('cast.')) return surfaces.cast || null;
  if (s === 'carbon' || s.startsWith('carbon.')) return surfaces.carbon || null;
  if (s === 'dna' || s === 'streaming.identity' || s.startsWith('streaming.')) return surfaces.dna || null;
  return null;
}

/**
 * Honesty for a dock: authorizing labels must be confirmed by a live probe.
 * Caller-supplied bound/live/grant without a matching probe honesty becomes stub.
 */
export function honestForDock(surface, surfaces, claimed) {
  const claim = String(claimed || '').trim().toLowerCase() || 'bound';
  const probe = probeForSurface(surface, surfaces);
  const probedHonest = String(probe?.honest || 'stub').toLowerCase();
  if (isAuthorizingHonest(claim)) {
    return isAuthorizingHonest(probedHonest) ? probedHonest : 'stub';
  }
  return claim.slice(0, 80);
}

/**
 * Classify a fleet tool into a gated family, or null if ungated.
 */
export function classifyGatedTool(toolName, tool = null) {
  const name = String(toolName || '');
  const group = String(tool?.group || '');

  if (tool?._mcpServer || /^mcp:/i.test(group) || /^mcp[_./]/i.test(name)) {
    return GATED_FAMILIES.mcp;
  }
  if (group === 'desktop' || /^desktop[._]/i.test(name)) {
    return GATED_FAMILIES.desktop;
  }
  if (group === 'browser' || /^browser[_./]/i.test(name)) {
    return GATED_FAMILIES.browser;
  }
  if (group === 'vision' || /(?:^|[._-])(?:analyzeImage|local.?vision|vision)(?:$|[._-])/i.test(name)
    || /^artifact\.analyzeImage$/i.test(name)) {
    return GATED_FAMILIES.vision;
  }
  if (group === 'cast' || /^cast[._]/i.test(name)) {
    return GATED_FAMILIES.cast;
  }
  if (
    group === 'carbon'
    || /^carbon[_./]/i.test(name)
    || group === 'fraymus-identity'
    || /^fraymus\.identity\./i.test(name)
    || name === 'fraymus.encode.dna'
    || name === 'fraymus.encode.all'
  ) {
    return GATED_FAMILIES.carbon;
  }
  return null;
}

function membersForGate(session) {
  return dockedMembers(session);
}

function hasFamilyMember(session, family) {
  return membersForGate(session).some(
    (m) => surfaceMatches(m.surface, family.surfaces) && isAuthorizingHonest(m.honest),
  );
}

function refusePaused(session, family) {
  return {
    allowed: false,
    gated: true,
    code: 'agency_frame_paused',
    family: family.id,
    sessionId: session.id,
    agencyActive: false,
    requiredSurfaces: [...family.surfaces],
    reason: `Agency Frame is paused — ${family.label} agency actions are refused until agency is resumed.`,
  };
}

function refuseOutside(session, family, label) {
  return {
    allowed: false,
    gated: true,
    code: 'agency_frame_outside',
    family: family.id,
    sessionId: session.id,
    agencyActive: true,
    requiredSurfaces: [...family.surfaces],
    membership: membershipOf(session).map((m) => ({ surface: m.surface, honest: m.honest })),
    reason: `${family.label} ${label} refused: no authorizing in-frame membership (outside AI scope; stub/idle docks do not authorize). ${family.hint}.`,
  };
}

function refuseStore(family) {
  return {
    allowed: false,
    gated: true,
    code: 'agency_frame_store',
    family: family?.id || null,
    reason: `Agency Frame session store unavailable — ${family?.label || 'gated'} tools refused until store recovers.`,
  };
}

/**
 * Evaluate whether a tool call may proceed under the principal's Agency Frame.
 */
export function evaluateAgencyFrameGate(session, toolName, tool = null) {
  const family = classifyGatedTool(toolName, tool);
  if (!family) {
    return { allowed: true, gated: false, code: 'ungated', sessionId: session?.id || null };
  }

  if (!session) {
    return {
      allowed: true,
      gated: false,
      code: 'no_session',
      family: family.id,
      sessionId: null,
      agencyActive: null,
      note: 'No Agency Frame session — membership gate inactive',
    };
  }

  if (!session.agencyActive) return refusePaused(session, family);

  if (!hasFamilyMember(session, family)) {
    return refuseOutside(session, family, `tool "${toolName}"`);
  }

  return {
    allowed: true,
    gated: true,
    code: 'agency_frame_member',
    family: family.id,
    sessionId: session.id,
    agencyActive: true,
    requiredSurfaces: [...family.surfaces],
  };
}

function loadSessionSafe(owner) {
  try {
    return { session: getSession(owner), storeError: null };
  } catch (e) {
    if (e.code === 'agency_frame_store' || e.code === 'agency_frame_persist') {
      return { session: null, storeError: e };
    }
    throw e;
  }
}

/**
 * Look up the principal's session and evaluate the gate.
 */
export function checkAgencyFrameToolAccess(owner, toolName, tool = null) {
  const family = classifyGatedTool(toolName, tool);
  const { session, storeError } = loadSessionSafe(owner);
  if (storeError && family) return refuseStore(family);
  if (storeError) return { allowed: true, gated: false, code: 'ungated' };
  return evaluateAgencyFrameGate(session, toolName, tool);
}

/**
 * Gate workflow node types that map to agency families (e.g. carbon_*).
 */
export function evaluateAgencyFrameWorkflow(session, nodes = []) {
  const list = Array.isArray(nodes) ? nodes : [];
  const needed = new Set();
  for (const node of list) {
    const type = String(node?.type || node?.data?.type || '').trim();
    const familyId = WORKFLOW_NODE_FAMILIES[type];
    if (familyId) needed.add(familyId);
  }
  if (!needed.size) {
    return { allowed: true, gated: false, code: 'ungated', families: [] };
  }

  if (!session) {
    return {
      allowed: true,
      gated: false,
      code: 'no_session',
      families: [...needed],
      note: 'No Agency Frame session — workflow membership gate inactive',
    };
  }

  if (!session.agencyActive) {
    const family = GATED_FAMILIES[[...needed][0]];
    return refusePaused(session, family || GATED_FAMILIES.carbon);
  }

  for (const familyId of needed) {
    const family = GATED_FAMILIES[familyId];
    if (!family) continue;
    if (!hasFamilyMember(session, family)) {
      return refuseOutside(session, family, `workflow node family "${familyId}"`);
    }
  }

  return {
    allowed: true,
    gated: true,
    code: 'agency_frame_member',
    families: [...needed],
    sessionId: session.id,
    agencyActive: true,
  };
}

export function checkAgencyFrameWorkflowAccess(owner, nodes = []) {
  // Ungated workflows must not be blocked by a store outage — only refuse when gated nodes exist.
  const list = Array.isArray(nodes) ? nodes : [];
  let needsGate = false;
  for (const node of list) {
    const type = String(node?.type || node?.data?.type || '').trim();
    if (WORKFLOW_NODE_FAMILIES[type]) {
      needsGate = true;
      break;
    }
  }
  if (!needsGate) {
    return { allowed: true, gated: false, code: 'ungated', families: [] };
  }
  const { session, storeError } = loadSessionSafe(owner);
  if (storeError) return refuseStore(GATED_FAMILIES.carbon);
  return evaluateAgencyFrameWorkflow(session, nodes);
}

/** Recheck a single workflow node type against current membership. */
export function checkAgencyFrameWorkflowNode(owner, nodeType) {
  const familyId = WORKFLOW_NODE_FAMILIES[String(nodeType || '').trim()];
  if (!familyId) return { allowed: true, gated: false, code: 'ungated' };
  return checkAgencyFrameWorkflowAccess(owner, [{ type: nodeType }]);
}

/**
 * Refusal string suitable for sealRefusal / tool error payloads.
 */
export function agencyFrameRefusalMessage(decision) {
  if (decision?.allowed) return null;
  return decision?.reason || 'Agency Frame membership gate refused this tool';
}
