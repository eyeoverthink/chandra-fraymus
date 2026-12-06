// The Cast — agent facts and eligibility. Read-only over existing tables.
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db.js';
import { listAgents } from '../fleet/runtime.js';
import { isRetired } from '../intelligence/agent-quality.js';

const AGENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'agents');
const WEEK_MS = 7 * 24 * 3600 * 1000;

function safe(label, fn, fallback) {
  try { return fn(); } catch (e) { console.error(`[cast-agents] ${label}: ${e.message}`); return fallback; }
}

/** Agents that may become people: everything not retired. `agents` is injectable for tests. */
export function eligibleAgents(agents = listAgents()) {
  return agents.filter(a => a && a.id && !isRetired(a.id));
}

const BS = String.fromCharCode(92);
const LIT = "'" + BS + "'";
function escLike(s) { return String(s).split(BS).join(BS + BS).split('%').join(BS + '%').split('_').join(BS + '_'); }

export function agentFacts(agentId, agents = listAgents()) {
  const m = agents.find(a => a.id === agentId) || {};
  const like = `${escLike(agentId)}:%`;
  const runs = safe('runs', () => db.prepare(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(status='done'),0) AS done,
            COALESCE(SUM(status='error'),0) AS error
       FROM runs WHERE model LIKE ? ESCAPE ${LIT}`).get(like), { total: 0, done: 0, error: 0 });
  const topTools = safe('tools', () => db.prepare(
    `SELECT m.name AS name, COUNT(*) AS count
       FROM messages m JOIN runs r ON r.id = m.run_id
      WHERE m.role = 'tool' AND m.name IS NOT NULL AND r.model LIKE ? ESCAPE ${LIT}
      GROUP BY m.name ORDER BY count DESC, m.name ASC LIMIT 8`).all(like), []);
  const q = safe('quality', () => db.prepare(
    `SELECT AVG(quality) AS q FROM goal_executions
      WHERE agent_id = ? AND quality IS NOT NULL AND finished_at > ?`).get(agentId, Date.now() - WEEK_MS), null);
  const cats = safe('categories', () => db.prepare(
    `SELECT category FROM agent_memories WHERE agent_id = ?
      GROUP BY category ORDER BY COUNT(*) DESC, category ASC LIMIT 6`).all(agentId).map(r => r.category), []);
  const keys = safe('keys', () => db.prepare(
    `SELECT key FROM agent_memories WHERE agent_id = ? ORDER BY created_at DESC, id DESC LIMIT 6`)
    .all(agentId).map(r => r.key), []);
  return {
    id: agentId,
    name: m.name || agentId,
    role: m.role || '',
    description: m.description || '',
    handWritten: existsSync(join(AGENTS_DIR, `${agentId}.md`)),
    topTools,
    runs: { total: runs.total || 0, done: runs.done || 0, error: runs.error || 0 },
    qualityMean: q && q.q != null ? q.q : null,
    memoryThemes: [...cats, ...keys],
  };
}
