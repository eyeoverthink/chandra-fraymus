// Plan-level approval (gauntlet r2 client #9, 2026-12-07): every file write paused for its own approval, so a 25-file app
// needed 25 approvals of SHA-256 hashes. Now the agent can propose a plan — a summary plus the exact files and folders it
// will touch and how — and ONE approval of that plan covers later workspace calls inside the declared paths for that run.
// Anything outside the plan, any other operation, and every non-workspace tool still asks. The deny-list, root
// confinement and hash preconditions apply to covered calls exactly as before: a plan decides who must say yes, not what
// is possible. Every covered call is still recorded as its own approval row (status 'consumed', covered_by = the plan).
import { randomUUID } from 'node:crypto';
import { allowedRelative } from './workspace.js';
import { fail, stableJson } from './schema.js';

export const PLAN_OPS = Object.freeze(['write', 'mkdir', 'delete', 'rename']);
const OP_WORDS = { write: 'create or change', mkdir: 'create folders', delete: 'delete', rename: 'rename or move' };
const fold = text => (process.platform === 'win32' ? text.toLowerCase() : text);

export function ensurePlanTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_plan_approvals (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, approval_id TEXT NOT NULL, summary TEXT NOT NULL,
    entries_json TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS agent_plan_approvals_run ON agent_plan_approvals(run_id);`);
}

/** Validate plan entries: workspace-relative, deny-list checked, never the whole workspace. A trailing '/' covers a folder. */
export function normalizePlanEntries(entries) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 64) fail('invalid_plan', 'A plan declares 1–64 paths');
  const out = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string') fail('invalid_plan', 'Each plan entry needs a path');
    const prefix = /[\\/]$/.test(entry.path) || entry.folder === true;   // already-normalized entries carry folder:true
    const raw = entry.path.replace(/[\\/]+$/, '');
    if (!raw || raw === '.' || raw === '*' || raw.includes('*')) fail('invalid_plan', 'A plan cannot cover the whole workspace or use wildcards; name files or folders');
    const relative = allowedRelative(raw).join('/');
    const ops = [...new Set(Array.isArray(entry.ops) && entry.ops.length ? entry.ops : ['write'])];
    if (ops.some(op => !PLAN_OPS.includes(op))) fail('invalid_plan', `Plan operations are ${PLAN_OPS.join(', ')}`);
    const key = `${fold(relative)}${prefix ? '/' : ''}`;
    const previous = out.get(key);
    out.set(key, { path: relative, folder: prefix, ops: [...new Set([...(previous?.ops ?? []), ...ops])].sort(), ...(entry.why ? { why: String(entry.why).slice(0, 300) } : previous?.why ? { why: previous.why } : {}) });
  }
  return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Plain-language lines a person reads before approving. */
export function describePlan(summary, entries) {
  const lines = entries.map(entry => `${entry.folder ? `Everything under folder ${entry.path}/` : `File ${entry.path}`}: ${entry.ops.map(op => OP_WORDS[op]).join(', ')}${entry.why ? ` — ${entry.why}` : ''}`);
  return { kind: 'workspace_plan', summary: String(summary).slice(0, 2000), lines, entries,
    covers: 'One approval covers workspace write/mkdir/delete/rename/edit/patch calls inside these paths for the rest of this run. Anything else still asks.' };
}

export function previewPlan(args) {
  return describePlan(args.summary, normalizePlanEntries(args.entries));
}

export function recordPlan(db, { runId, approvalId, summary, entries }) {
  const normalized = normalizePlanEntries(entries), id = randomUUID();
  db.prepare('INSERT INTO agent_plan_approvals(id,run_id,approval_id,summary,entries_json,created_at) VALUES (?,?,?,?,?,?)')
    .run(id, runId, approvalId, String(summary).slice(0, 2000), stableJson(normalized), Date.now());
  return { planId: id, approved: true, entries: normalized, covers: describePlan(summary, normalized).covers };
}

/** The (op, path) pairs a workspace call needs, or null when the tool is never covered by a plan. */
export function planNeeds(toolName, args) {
  switch (toolName) {
    case 'workspace.write': case 'workspace.edit': case 'workspace.replace': return [{ op: 'write', path: args.path }];
    case 'workspace.patch': return Array.isArray(args.files) ? args.files.map(file => ({ op: 'write', path: file?.path })) : null;
    case 'workspace.mkdir': return [{ op: 'mkdir', path: args.path }];
    case 'workspace.delete': return [{ op: 'delete', path: args.path }];
    case 'workspace.rename': return [{ op: 'rename', path: args.from }, { op: 'rename', path: args.to }];
    default: return null;
  }
}

/** Does one entry cover one need? Exact file, or anything at or under a declared folder. */
export function entryCovers(entry, need) {
  let relative;
  try { relative = allowedRelative(need.path).join('/'); } catch { return false; }
  if (!entry.ops.includes(need.op)) return false;
  const a = fold(entry.path), b = fold(relative);
  return entry.folder ? b === a || b.startsWith(`${a}/`) : b === a;
}

/**
 * Inside an approved plan, a workspace.write that names no mode means create-or-overwrite (gauntlet r4 app audit: qwen3:14b
 * left out createOnly/overwrite/expectedHash, got write_precondition, and the retry wrote nothing). Returns the defaulted
 * arguments, or null when the call already chose a mode (an explicit createOnly or expectedHash keeps its stricter check)
 * or is not a write. createParents is added only when the parent folder is itself covered by the plan for mkdir.
 */
export function plannedWriteArgs(toolName, args, { parentCovered = () => false } = {}) {
  if (toolName !== 'workspace.write' || !args || typeof args !== 'object' || typeof args.path !== 'string') return null;
  const modes = [args.createOnly === true, Boolean(args.expectedHash), args.overwrite === true].filter(Boolean).length;
  if (modes !== 0) return null;
  const { createOnly: _c, overwrite: _o, ...rest } = args;
  const parent = args.path.replace(/\\/g, '/').split('/').filter(Boolean).slice(0, -1).join('/');
  return { ...rest, overwrite: true, ...(args.createParents === undefined && parent && parentCovered(parent) ? { createParents: true } : {}) };
}

/** The first approved plan of this run that covers every need of the call, or null. */
export function coveringPlan(db, runId, toolName, args) {
  const needs = planNeeds(toolName, args);
  if (!needs?.length || needs.some(need => typeof need.path !== 'string')) return null;
  for (const row of db.prepare('SELECT * FROM agent_plan_approvals WHERE run_id=? ORDER BY created_at').all(runId)) {
    const entries = JSON.parse(row.entries_json);
    if (needs.every(need => entries.some(entry => entryCovers(entry, need)))) return row;
  }
  return null;
}
