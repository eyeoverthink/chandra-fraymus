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
  return out;
}

export function loadManifests() {
  const agents = new Map();

  if (existsSync(DEFAULTS_DIR)) {
    for (const file of readdirSync(DEFAULTS_DIR).filter(f => f.endsWith('.md'))) {
      const text = readFileSync(join(DEFAULTS_DIR, file), 'utf8');
      const agent = parseManifest(text, file.replace(/\.md$/, ''));
      agents.set(agent.id, { ...agent, source: 'default' });
    }
  }

  mkdirSync(OVERRIDES_DIR, { recursive: true });
  for (const file of readdirSync(OVERRIDES_DIR).filter(f => f.endsWith('.md'))) {
    const text = readFileSync(join(OVERRIDES_DIR, file), 'utf8');
    const agent = parseManifest(text, file.replace(/\.md$/, ''));
    agents.set(agent.id, { ...agent, source: 'override' });
  }

  return agents;
}

/** The front-matter lines that carry an agent's safety settings, so an override (an evolved prompt, an edit) keeps them. */
export function safetyFrontLines(agent) {
  const lines = [];
  if (agent.privacy) lines.push(`privacy: ${agent.privacy}`);
  else if (agent.privacyOptOut) lines.push('privacy: none');
  if (agent.policy) lines.push(`policy: ${agent.policy}`);
  if (agent.memory === 'off') lines.push('memory: off');
  if (agent.memoryGeneral != null && agent.memoryGeneral !== !(agent.privacy === 'phi' || agent.privacy === 'pii')) lines.push(`memory_general: ${agent.memoryGeneral}`);
  if (agent.contextBlocks != null) lines.push(`context_blocks: ${agent.contextBlocks === 'all' ? 'all' : agent.contextBlocks.length ? agent.contextBlocks.join(', ') : 'none'}`);
  if (agent.phiTerms?.length) lines.push(`phi_terms: ${agent.phiTerms.join(', ')}`);
  const p = agent.permissions;
  if (p && typeof p === 'object') {
    const parts = ['allow', 'deny', 'ask'].filter(k => Array.isArray(p[k]));
    if (parts.length) { lines.push('permissions:'); for (const k of parts) lines.push(`  ${k}: ${p[k].join(', ')}`); }
  }
  return lines;
}

export function writeOverride(agent) {
  mkdirSync(OVERRIDES_DIR, { recursive: true });
  const front = [
    `id: ${agent.id}`,
    `name: ${agent.name}`,
    agent.role ? `role: ${agent.role}` : '',
    agent.description ? `description: ${agent.description}` : '',
    agent.greeting ? `greeting: ${agent.greeting}` : '',
    agent.model ? `model: ${agent.model}` : '',
    `tools: ${Array.isArray(agent.tools) ? agent.tools.join(', ') : agent.tools || '*'}`,
    ...safetyFrontLines(agent),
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
