import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DATA_DIR } from '../config.js';

const DEFAULTS_DIR = resolve(DATA_DIR, '..', 'agents');
const OVERRIDES_DIR = join(DATA_DIR, 'agents');

const list = v => String(v || '').replace(/^\[|\]$/g, '').split(',').map(x => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
const flag = (v, dflt = null) => v == null || v === '' ? dflt : /^(?:1|true|yes|on)$/i.test(String(v).trim()) ? true : /^(?:0|false|no|off)$/i.test(String(v).trim()) ? false : dflt;

/**
 * Front matter as a flat map. One level of nesting is read too, so both spellings work:
 *   permissions:                 permissions.allow: calendar.*, sms.send
 *     allow: calendar.*, sms.*   permissions.deny: group:web
 *     deny: group:web
 * Until 2026-12-07 the nested block was silently dropped, so `permissions` in a manifest never applied.
 */
function readFront(block) {
  const front = {};
  let parent = null;
  for (const raw of block.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indented = /^\s+/.test(raw);
    const line = raw.trim();
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (!key) continue;
    if (indented && parent) { if (val) front[`${parent}.${key}`] = val; continue; }
    parent = val ? null : key;
    if (val) front[key] = val;
  }
  return front;
}

/** `permissions` from the front matter: `{ allow?, deny?, ask? }` lists of tool names, `prefix.*` or `group:<name>`. */
function readPermissions(front) {
  const perms = {};
  for (const k of ['allow', 'deny', 'ask']) {
    const v = front[`permissions.${k}`] ?? front[`permissions_${k}`] ?? front[`${k}_tools`];
    if (v != null) perms[k] = list(v);
  }
  // single-line form: `permissions: allow=a,b; deny=c; ask=d`
  if (front.permissions && /=/.test(front.permissions)) {
    for (const part of front.permissions.split(';')) {
      const [k, v] = part.split('=');
      const key = String(k || '').trim().toLowerCase();
      if (['allow', 'deny', 'ask'].includes(key)) perms[key] = list(v);
    }
  }
  return Object.keys(perms).length ? perms : null;
}

const CUSTOMER_FACING = /\b(?:support tickets?|tickets?|helpdesk|help desk|customers?|clients?|patients?|intake|front desk|reception(?:ist)?|callers?|crm|member services|guest services|cust(?:omer)? care|telehealth|clinic)\b/i;
/** Does this manifest describe an agent that handles customers' or patients' messages? (role, description, name and the
 *  first lines of its prompt) */
export function customerFacing({ role = '', description = '', name = '', body = '' } = {}) {
  return CUSTOMER_FACING.test(`${name}\n${role}\n${description}\n${String(body).slice(0, 600)}`);
}

export function parseManifest(text, fallbackId = '') {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text.replace(/^﻿/, ''));
  if (!m) return { id: fallbackId, name: fallbackId, systemPrompt: text.trim(), tools: '*' };

  const front = readFront(m[1]);

  const id = front.id || fallbackId;
  const name = front.name || id;
  const role = front.role || '';
  const description = front.description || '';
  const greeting = front.greeting || '';
  const model = front.model || '';
  const t = front.tools || '*';
  const tools = t === '*' || t === '' ? '*' : t.split(',').map(x => x.trim()).filter(Boolean);

  const out = { id, name, role, description, greeting, model, tools, systemPrompt: m[2].trim() };
  // privacy / policy (2026-12-07): `privacy: phi | pii` seals identifiers before every model call (server/privacy/phi-seal.js);
  // `policy: clinical` blocks medical advice both ways (fleet/policy/clinical.js)
  // A customer-facing agent (tickets, customers, patients, intake, front desk) with no `privacy:` line is `pii` by default
  // (round-3 audit 2026-12-07: an ops agent's prompts carried a customer's name, card and address to the model because
  // nobody wrote the label). `privacy: none` opts out explicitly.
  const declared = String(front.privacy || '').trim().toLowerCase();
  const privacy = declared || (customerFacing({ role, description, name, body: m[2] }) ? 'pii' : '');
  if (privacy && privacy !== 'none') out.privacy = privacy;
  if (!declared && privacy === 'pii') out.privacyDefaulted = true;
  if (declared === 'none') out.privacyOptOut = true;
  if (front.policy) out.policy = String(front.policy).trim().toLowerCase();
  // round-8: the clinic's country (ISO alpha-2) picks the emergency numbers in a clinical agent's referrals; approval
  // expiry hours and the tools that explicitly opt out of approval expiry (runtime.js approvalTtlMs)
  if (front.country && /^[A-Za-z]{2}$/.test(String(front.country).trim())) out.country = String(front.country).trim().toUpperCase();
  if (front.approval_ttl_hours != null && front.approval_ttl_hours !== '') out.approval_ttl_hours = Number(front.approval_ttl_hours);
  if (front.approval_ttl_optout) out.approval_ttl_optout = list(front.approval_ttl_optout);
  const permissions = readPermissions(front);
  if (permissions) out.permissions = permissions;
  // memory: auto (default) | off — `off` never auto-stores a run's task or reply; a phi agent is `off` unless it says otherwise
  const memory = String(front.memory || '').trim().toLowerCase();
  out.memory = memory === 'off' || memory === 'none' ? 'off' : memory === 'auto' || memory === 'on' ? 'auto' : (privacy === 'phi' ? 'off' : 'auto');
  // memory_general: whether a run with a subject also sees subject-less memories (default: yes, except for private agents)
  out.memoryGeneral = flag(front.memory_general, !(privacy === 'phi' || privacy === 'pii'));
  // context_blocks: all (default) | none | a list of system-prompt parts to keep (rules is always kept) — opt out of the
  // mood / consciousness / lineage / roster blocks that every agent's prompt carries
  if (front.context_blocks) {
    const cb = String(front.context_blocks).trim().toLowerCase();
    out.contextBlocks = cb === 'all' ? 'all' : cb === 'none' ? [] : list(cb);
  }
  if (front.phi_terms) out.phiTerms = list(front.phi_terms);
  if (front.memory_general != null && front.memory_general !== '') out.memoryGeneralDeclared = true;
  // who wrote an override: `owner` (a person, through the agent editor), `daemon` (prompt evolution), `forge`
  if (front.written_by) out.writtenBy = String(front.written_by).trim().toLowerCase();
  // affect: on | off — the agent's own feelings (server/affect/) in its prompt and receipts; unset follows CHANDRA_AFFECT
  const affect = flag(front.affect, null);
  if (affect !== null) out.affect = affect;
  return out;
}

/** The safety fields a manifest carries (what safetyFrontLines writes out). */
// round-8 review I5: the clinic's country and the approval-expiry settings are safety fields too (a saved or evolved
// solace-intake lost `country: US` and its referrals left 911 / 988)
const SAFETY_FIELDS = ['privacy', 'privacyDefaulted', 'privacyOptOut', 'policy', 'memory', 'memoryGeneral', 'memoryGeneralDeclared', 'contextBlocks', 'phiTerms', 'permissions',
  'country', 'approval_ttl_hours', 'approval_ttl_optout'];
const DAEMON_BLOCK = /\n\n\[(?:Proven Patterns|Perspective Playbook|Outcome Feedback) — injected by daemon at /;
/** Does this prompt carry a block the daemon's prompt evolution wrote? */
export const hasDaemonBlock = prompt => DAEMON_BLOCK.test(String(prompt || ''));

/**
 * `agent` with its safety settings taken from `base` (the shipped default manifest): privacy only when the default
 * declares it (`privacy: pii | phi | none`; an undeclared one is worked out from the agent's own text, as at parse time),
 * everything else (policy, memory, context blocks, phi terms, permissions) as the default has it.
 */
export function rebaseSafety(agent, base) {
  if (!base) return agent;
  const out = { ...agent };
  const baseDeclared = base.privacyOptOut || (base.privacy && !base.privacyDefaulted);
  for (const k of SAFETY_FIELDS) {
    if (!baseDeclared && ['privacy', 'privacyDefaulted', 'privacyOptOut'].includes(k)) continue;
    if (base[k] === undefined) delete out[k]; else out[k] = base[k];
  }
  if (!base.memoryGeneralDeclared) out.memoryGeneral = !(out.privacy === 'phi' || out.privacy === 'pii');
  return out;
}

/** The shipped manifests (agents/*.md) only, without the overrides in the data directory. */
export function loadDefaultManifests() {
  const agents = new Map();
  if (existsSync(DEFAULTS_DIR)) {
    for (const file of readdirSync(DEFAULTS_DIR).filter(f => f.endsWith('.md'))) {
      const text = readFileSync(join(DEFAULTS_DIR, file), 'utf8');
      const agent = parseManifest(text, file.replace(/\.md$/, ''));
      agents.set(agent.id, { ...agent, source: 'default' });
    }
  }
  return agents;
}

/**
 * An override's safety settings as they apply at load. The rule never lets the daemon weaken what a person set:
 *  - `written_by: daemon`: the daemon only copies safety lines, it never decides them, so they follow the shipped
 *    default (rebaseSafety): a default's `privacy: none` opt-out, or a stricter default, wins over the stale copy.
 *  - `written_by: owner` (or `forge`): a person's (or the forge's) settings, used exactly as written.
 *  - no `written_by` line (written before 2026-12-08): used as written, except the one case that can only have come
 *    from the old bug: the default says `privacy: none`, the override says `privacy: pii`, its prompt carries a daemon
 *    block, and its own text is customer-facing (so `pii` was the parse-time default the daemon wrote out). Then the
 *    default's opt-out wins (live: data/agents/concierge.md). The owner keeps `privacy: pii` by saving the agent, which
 *    marks the file `written_by: owner`.
 */
export function effectiveOverride(agent, base) {
  if (!base) return agent;
  if (agent.writtenBy === 'daemon') return rebaseSafety(agent, base);
  if (agent.writtenBy) return agent;
  if (base.privacyOptOut && agent.privacy === 'pii' && !agent.privacyDefaulted && hasDaemonBlock(agent.systemPrompt)
      && customerFacing({ role: agent.role, description: agent.description, name: agent.name, body: agent.systemPrompt })) {
    const out = { ...agent, privacyOptOut: true, healed: 'privacy: none (default) over a daemon-written privacy: pii' };
    delete out.privacy; delete out.privacyDefaulted;
    if (!agent.memoryGeneralDeclared) out.memoryGeneral = base.memoryGeneral;
    return out;
  }
  return agent;
}

export function loadManifests() {
  const agents = loadDefaultManifests();
  const defaults = new Map(agents);

  mkdirSync(OVERRIDES_DIR, { recursive: true });
  for (const file of readdirSync(OVERRIDES_DIR).filter(f => f.endsWith('.md'))) {
    const text = readFileSync(join(OVERRIDES_DIR, file), 'utf8');
    const agent = parseManifest(text, file.replace(/\.md$/, ''));
    agents.set(agent.id, { ...effectiveOverride(agent, defaults.get(agent.id)), source: 'override' });
  }

  return agents;
}

/** The front-matter lines that carry an agent's safety settings, so an override (an evolved prompt, an edit) keeps them.
 *  A privacy that was only worked out at parse time (`privacyDefaulted`) is not written: written out it would read as
 *  a deliberate setting and outlive a later `privacy: none` in the default (live 2026-12-08: concierge). */
const LINE_BREAKS = new RegExp(`[\\r\\n${String.fromCharCode(0x2028, 0x2029)}]+`, 'g');
const oneLine = v => String(v ?? '').replace(LINE_BREAKS, ' ').trim();
export function safetyFrontLines(agent) {
  const lines = [];
  if (agent.privacy && !agent.privacyDefaulted) lines.push(`privacy: ${agent.privacy}`);
  else if (agent.privacyOptOut) lines.push('privacy: none');
  if (agent.policy) lines.push(`policy: ${agent.policy}`);
  if (agent.memory === 'off') lines.push('memory: off');
  if (agent.memoryGeneral != null && agent.memoryGeneral !== !(agent.privacy === 'phi' || agent.privacy === 'pii')) lines.push(`memory_general: ${agent.memoryGeneral}`);
  if (agent.contextBlocks != null) lines.push(`context_blocks: ${agent.contextBlocks === 'all' ? 'all' : agent.contextBlocks.length ? agent.contextBlocks.join(', ') : 'none'}`);
  if (agent.phiTerms?.length) lines.push(`phi_terms: ${agent.phiTerms.map(oneLine).join(', ')}`);
  if (agent.country && /^[A-Za-z]{2}$/.test(String(agent.country))) lines.push(`country: ${String(agent.country).toUpperCase()}`);
  if (agent.approval_ttl_hours != null && Number.isFinite(Number(agent.approval_ttl_hours))) lines.push(`approval_ttl_hours: ${Number(agent.approval_ttl_hours)}`);
  if (Array.isArray(agent.approval_ttl_optout) && agent.approval_ttl_optout.length) lines.push(`approval_ttl_optout: ${agent.approval_ttl_optout.map(oneLine).join(', ')}`);
  const p = agent.permissions;
  if (p && typeof p === 'object') {
    const parts = ['allow', 'deny', 'ask'].filter(k => Array.isArray(p[k]));
    if (parts.length) { lines.push('permissions:'); for (const k of parts) lines.push(`  ${k}: ${p[k].map(oneLine).join(', ')}`); }
  }
  return lines;
}

/** Write an override. `writtenBy`: 'owner' (default: the agent editor, a person), 'daemon', 'forge', or null for no
 *  `written_by` line (the daemon re-writing a pre-2026-12-08 override it cannot attribute). Never taken from `agent`:
 *  a person saving an agent the daemon last wrote makes the file theirs. */
export function writeOverride(agent, { writtenBy = 'owner' } = {}) {
  mkdirSync(OVERRIDES_DIR, { recursive: true });
  // round-8 review I7: a value is one line (a description holding "\napproval_ttl_optout: …" wrote its own front-matter line)
  const front = [
    `id: ${oneLine(agent.id)}`,
    `name: ${oneLine(agent.name)}`,
    agent.role ? `role: ${oneLine(agent.role)}` : '',
    agent.description ? `description: ${oneLine(agent.description)}` : '',
    agent.greeting ? `greeting: ${oneLine(agent.greeting)}` : '',
    agent.model ? `model: ${oneLine(agent.model)}` : '',
    `tools: ${oneLine(Array.isArray(agent.tools) ? agent.tools.join(', ') : agent.tools || '*')}`,
    ...safetyFrontLines(agent),
    typeof agent.affect === 'boolean' ? `affect: ${agent.affect ? 'on' : 'off'}` : '',
    writtenBy ? `written_by: ${writtenBy}` : '',
  ].filter(Boolean).join('\n');
  const content = `---\n${front}\n---\n${agent.systemPrompt || ''}\n`;
  writeFileSync(join(OVERRIDES_DIR, `${agent.id}.md`), content, 'utf8');
}

export function removeOverride(id) {
  const path = join(OVERRIDES_DIR, `${id}.md`);
  if (!existsSync(path)) return false;
  unlinkSync(path);
  return true;
}
