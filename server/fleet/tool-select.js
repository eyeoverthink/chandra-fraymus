/**
 * Tool selection + approval normalisation for the fleet run loop.
 *
 * The registry holds every tool the server shares (~360), and every agent may use any of them — shared tools,
 * skills and adaptations are the point of the app. A local 8–14B model cannot be handed 360 JSON schemas per
 * request (the prompt overflows and the task is truncated), so each run is OFFERED the most relevant few, and
 * the agent can find and attach any other with `tools.search` / `tools.load` (fleet/runtime.js). Being offered
 * is not a permission: safety comes from approvals, writ tiers and an explicit `permissions.deny`.
 */

// Outbound / side-effecting tools ask a person by default (audit 2026-12-07: 647 of 760 tools never asked, and an
// unlabelled `sms.send` sent with no human). `risk: 'safe'` was the registry's historical default label, not a
// statement that a tool is read-only, so it does not exempt a tool that sends, posts or calls an arbitrary URL.
// A tool is exempt only when it says so explicitly: `readOnly: true`, or `effect: 'read' | 'internal'`.
// (a plain `fetch` from one fixed, configured host — videostudio.fetch_file — is not an arbitrary URL; a tool that takes a
// URL is caught by its parameter instead)
const EGRESS_VERB = /(?:^|[._-])(?:send|sends|post|publish|tweet|sms|dm|reply|forward|notify|webhook|dispatch|upload|share|deploy|invite|book|purchase|checkout|pay|api_get|api_post|api_call|parallel_fetch|fetch_url|http|http_get|http_post|broadcast|email_send|text_send|call_phone)(?:$|[._-])/i;
const EGRESS_GROUPS = new Set(['messaging', 'sms', 'webhook', 'outbound', 'telephony', 'chat-out']);
const URL_PARAMS = new Set(['url', 'urls', 'endpoint', 'webhook', 'webhookurl', 'webhook_url', 'href', 'baseurl', 'base_url']);
const RECIPIENT_PARAMS = new Set(['to', 'recipient', 'recipients', 'phone', 'phonenumber', 'phone_number', 'cc', 'bcc', 'chat_id', 'chatid']);
const READ_LEAD = new Set(['list', 'get', 'read', 'search', 'status', 'stats', 'inspect', 'verify', 'check', 'find', 'lookup', 'show', 'view', 'describe', 'count', 'preview', 'health', 'analyze', 'trace', 'decode', 'extract']);
const READ_ONLY_NAME =/(?:^|[._-])(?:list|get|read|search|status|stats|inspect|verify|check|find|lookup|show|view|describe|count|preview|health)(?:$|[._-])/i;

/** Why a tool counts as outbound / side-effecting ('verb' | 'group' | 'url-param' | 'recipient-param' | 'declared'), or null. */
export function egressReason(tool) {
  if (!tool) return null;
  if (tool.readOnly === true || tool.effect === 'read' || tool.effect === 'internal') return null;
  if (['send', 'write', 'egress', 'external'].includes(tool.effect)) return 'declared';
  const name = String(tool.name || '');
  // the leading verb of the last name part decides: rea.inspect_native_dispatch_metadata reads, fraymus.mesh.post posts
  const lead = name.split('.').pop().split(/[_-]/)[0].toLowerCase();
  if (name && EGRESS_VERB.test(name) && !READ_LEAD.has(lead)) return 'verb';
  if (tool.group && EGRESS_GROUPS.has(String(tool.group).toLowerCase()) && !READ_ONLY_NAME.test(name)) return 'group';
  const props = Object.keys(tool.parameters?.properties || {}).map(k => k.toLowerCase());
  if (props.some(p => URL_PARAMS.has(p))) return 'url-param';
  if (props.some(p => RECIPIENT_PARAMS.has(p)) && !READ_ONLY_NAME.test(name)) return 'recipient-param';
  return null;
}

/** Tools label risk four ways across the codebase; anything that asks for approval gets it. A tool whose effect
 *  depends on its arguments (shopper.audit only writes to the store with autoApply) declares `approvalWhen(args)`.
 *  A tool with neither that sends, posts or calls arbitrary URLs (egressReason) asks too. */
export function needsApproval(tool, args = undefined) {
  if (!tool) return false;
  if (tool.risk === 'approval' || tool.risk === 'approval_required' || tool.safety === 'approval_required') return true;
  if (typeof tool.approvalWhen === 'function') {
    if (args === undefined) return true;   // unknown arguments: assume the effectful case
    try { return !!tool.approvalWhen(args || {}); } catch (e) { console.error('[tool-select] approvalWhen:', e.message); return true; }
  }
  return egressReason(tool) !== null;
}

// Results that come from outside (mail, the web, scraped pages, other people's posts) are never auto-stored as an
// agent's memory: an injected instruction or someone else's data would come back in every later prompt.
const UNTRUSTED_GROUPS = new Set(['email', 'mail', 'web', 'browser', 'hermes', 'social', 'rss', 'trends', 'youtube', 'scrape', 'search']);
const UNTRUSTED_NAME = /^(?:web[._-]|browser|email\.|mail\.|rss|scrape)|(?:^|[._-])(?:fetch|api_get|parallel_fetch|web_search|search_web|inbox|read_mail)(?:$|[._-])/i;
export function isUntrustedSource(tool) {
  if (!tool) return false;
  if (tool.untrusted === true) return true;
  if (tool.untrusted === false) return false;
  return UNTRUSTED_GROUPS.has(String(tool.group || '').toLowerCase()) || UNTRUSTED_NAME.test(String(tool.name || ''));
}

const STOP = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'your', 'you', 'use', 'using', 'tool', 'tools', 'then', 'into', 'have', 'what', 'will', 'are', 'was', 'not', 'now', 'run', 'get', 'all', 'any', 'its', 'can']);
const words = s => (String(s || '').toLowerCase().match(/[a-z][a-z0-9]{2,}/g) || []).filter(w => !STOP.has(w));

/**
 * Pick at most `max` tools for one run. Order of preference:
 *   1. tools the task names outright (by full name or by every part of the name)
 *   2. keyword overlap between the task and the tool's name (×3) and description (×1)
 *   3. `pinned` names (e.g. tools the manifest lists explicitly) and for-all-agents skill tools
 * Deterministic: ties keep registry order. Returns the input untouched when it already fits.
 */
export function selectToolsForRun(tools, task, { max = 24, pinned = [] } = {}) {
  if (!Array.isArray(tools) || tools.length <= max) return tools || [];
  return rankTools(tools, task, { pinned }).slice(0, max).sort((a, b) => a.i - b.i).map(s => s.t);
}

/** Every tool scored against `text`, best first (ties in registry order): `[{ t, i, score }]`. Used by the
 *  per-run offer above and by the agents' own `tools.search`, so both rank the shared registry the same way. */
export function rankTools(tools, text, { pinned = [] } = {}) {
  text = String(text || '').toLowerCase();
  const taskWords = new Set(words(text));
  const pin = new Set(pinned);
  const scored = (tools || []).map((t, i) => {
    const nameParts = words(t.name.replace(/[._-]+/g, ' '));
    let score = 0;
    if (text.includes(t.name.toLowerCase())) score += 100;
    else if (nameParts.length > 1 && nameParts.every(p => taskWords.has(p))) score += 40;
    for (const p of nameParts) if (taskWords.has(p)) score += 3;
    const seen = new Set();
    for (const w of words(t.description).slice(0, 80)) if (taskWords.has(w) && !seen.has(w)) { seen.add(w); score += 1; }
    if (pin.has(t.name)) score += 6;
    if (t.group === 'skill' && t.forAllAgents) score += 4;
    return { t, i, score };
  });
  return scored.sort((a, b) => b.score - a.score || a.i - b.i);
}
