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
 */

import { dockedMembers, membershipOf } from './model.js';
import { getSession } from './sessions.js';

/** Dock honesty values that authorize tool families (stubs do not). */
export const AUTHORIZING_HONEST = Object.freeze(new Set(['bound', 'live', 'grant']));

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

/**
 * Classify a fleet tool into a gated family, or null if ungated.
 * @param {string} toolName
 * @param {object|null} tool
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
  // Carbon + Fraymus DNA / identity tools that belong to the DNA frame family.
  // Other fraymus-encoding formats (emoji/wasm/merkle) stay ungated.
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

function authorizingMember(member) {
  return AUTHORIZING_HONEST.has(String(member?.honest || '').toLowerCase());
}

function hasFamilyMember(session, family) {
  return membersForGate(session).some(
    (m) => surfaceMatches(m.surface, family.surfaces) && authorizingMember(m),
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

/**
 * Look up the principal's session and evaluate the gate.
 */
export function checkAgencyFrameToolAccess(owner, toolName, tool = null) {
  const session = getSession(owner);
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
  return evaluateAgencyFrameWorkflow(getSession(owner), nodes);
}

/**
 * Refusal string suitable for sealRefusal / tool error payloads.
 */
export function agencyFrameRefusalMessage(decision) {
  if (decision?.allowed) return null;
  return decision?.reason || 'Agency Frame membership gate refused this tool';
}
