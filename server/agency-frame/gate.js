/**
 * Agency Frame runtime membership gate.
 *
 * When a principal has an Agency Frame session that is agencyActive:
 *   desktop / browser / MCP / vision (and similar cast/carbon) tool calls
 *   are allowed only if a matching surface is docked in-frame.
 *
 * When the frame is paused (agencyActive=false): those agency mutations /
 * in-frame actions are refused honestly — membership is empty for AI vision.
 *
 * No session → no gate (operators who never opened the frame keep prior tool access).
 */

import { dockedMembers, membershipOf } from './model.js';
import { getSession } from './sessions.js';

/** Families whose tools are spatial / agency-bound. */
export const GATED_FAMILIES = Object.freeze({
  desktop: Object.freeze({
    id: 'desktop',
    label: 'desktop',
    surfaces: Object.freeze(['desktop', 'desktop.session']),
    hint: 'Dock a desktop.session grant into the Agency Frame (e.g. Preview slot)',
  }),
  browser: Object.freeze({
    id: 'browser',
    label: 'browser',
    surfaces: Object.freeze(['browser']),
    hint: 'Dock browser into the Agency Frame Preview slot',
  }),
  vision: Object.freeze({
    id: 'vision',
    label: 'vision',
    surfaces: Object.freeze(['vision', 'local-vision-helper']),
    hint: 'Dock vision into the Agency Frame Camera slot',
  }),
  mcp: Object.freeze({
    id: 'mcp',
    label: 'MCP',
    surfaces: Object.freeze(['mcp.tools', 'mcp']),
    hint: 'Dock mcp.tools into the Agency Frame Methods slot',
  }),
  cast: Object.freeze({
    id: 'cast',
    label: 'cast',
    surfaces: Object.freeze(['cast']),
    hint: 'Dock cast into the Agency Frame ECS slot',
  }),
  carbon: Object.freeze({
    id: 'carbon',
    label: 'carbon/DNA',
    surfaces: Object.freeze(['carbon.status', 'streaming.identity', 'dna', 'carbon']),
    hint: 'Dock carbon.status or streaming.identity into the Agency Frame DNA slot',
  }),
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
  if (group === 'carbon' || /^carbon[_./]/i.test(name)) {
    return GATED_FAMILIES.carbon;
  }
  return null;
}

function membersForGate(session) {
  // When active, membershipOf === dockedMembers; when paused, membershipOf is [].
  // Pause path uses agencyActive explicitly; allow path uses docked members.
  return dockedMembers(session);
}

function hasFamilyMember(session, family) {
  return membersForGate(session).some((m) => surfaceMatches(m.surface, family.surfaces));
}

/**
 * Evaluate whether a tool call may proceed under the principal's Agency Frame.
 * @returns {{
 *   allowed: boolean,
 *   gated: boolean,
 *   code?: string,
 *   reason?: string,
 *   family?: string,
 *   sessionId?: string|null,
 *   agencyActive?: boolean|null,
 *   requiredSurfaces?: string[],
 * }}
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

  if (!session.agencyActive) {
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

  if (!hasFamilyMember(session, family)) {
    return {
      allowed: false,
      gated: true,
      code: 'agency_frame_outside',
      family: family.id,
      sessionId: session.id,
      agencyActive: true,
      requiredSurfaces: [...family.surfaces],
      membership: membershipOf(session).map((m) => m.surface),
      reason: `${family.label} tool "${toolName}" refused: surface not in Agency Frame membership (outside AI scope). ${family.hint}.`,
    };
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
 * Refusal string suitable for sealRefusal / tool error payloads.
 */
export function agencyFrameRefusalMessage(decision) {
  if (decision?.allowed) return null;
  return decision?.reason || 'Agency Frame membership gate refused this tool';
}
