import { db } from '../db.js';
import { chatOllama } from '../commerce/shared.js';
import { writeOverride, loadManifests, removeOverride } from './manifest.js';
import { reloadManifests } from './runtime.js';
import { publish } from './bus.js';
import { buildForgePrompt, forgeToolNames, FORGE_CREATIVE_REQUIRED } from './forge-catalog.js';

const now = () => Date.now();

/** Rebuilt from forge-catalog.js so creative tools stay current. */
const FORGE_PROMPT = buildForgePrompt();

export { forgeToolNames, FORGE_CREATIVE_REQUIRED, FORGE_PROMPT };

function parseForgeResponse(text) {
  const cleaned = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('No JSON object found in LLM response');
  return JSON.parse(cleaned.slice(start, end + 1));
}

function validateManifest(manifest) {
  if (!manifest.id || typeof manifest.id !== 'string') throw new Error('Missing or invalid id');
  if (!/^[a-z0-9][a-z0-9-]{2,50}$/.test(manifest.id)) throw new Error('id must be lowercase kebab-case, 3-51 chars');
  if (!manifest.name || typeof manifest.name !== 'string') throw new Error('Missing or invalid name');
  if (!manifest.systemPrompt || manifest.systemPrompt.length < 20) throw new Error('systemPrompt too short (min 20 chars)');
  manifest.role = manifest.role || manifest.name;
  manifest.description = manifest.description || '';
  manifest.model = manifest.model || '';
  manifest.tools = manifest.tools || '*';
  return manifest;
}

const FORGE_DEDUP_WINDOW_MS = 7 * 24 * 3600_000;
const MAX_FORGED_AGENTS = 30;

const normalizeGoal = g => g.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

export function checkForgeAllowed(goal) {
  const total = db.prepare(`SELECT COUNT(*) as c FROM forged_agents`).get()?.c || 0;
  if (total >= MAX_FORGED_AGENTS) {
    return { allowed: false, reason: 'forge_cap_reached', total, cap: MAX_FORGED_AGENTS };
  }
  const wanted = normalizeGoal(goal);
  const recent = db.prepare(`SELECT agent_id, goal, created_at FROM forged_agents WHERE created_at > ? ORDER BY created_at DESC LIMIT 500`)
    .all(now() - FORGE_DEDUP_WINDOW_MS);
  const dup = recent.find(r => normalizeGoal(r.goal || '') === wanted);
  if (dup) return { allowed: false, reason: 'duplicate_goal', existingAgentId: dup.agent_id, forgedAt: dup.created_at };
  return { allowed: true, total, cap: MAX_FORGED_AGENTS };
}

export async function forgeAgent(goal, { context, forgedBy = 'system', force = false } = {}) {
  if (!goal || typeof goal !== 'string') throw new Error('goal is required');

  if (!force) {
    const check = checkForgeAllowed(goal);
    if (!check.allowed) {
      console.warn(`[forge] suppressed (${check.reason}) for "${goal.slice(0, 80)}" by ${forgedBy}`);
      return { forged: false, ...check, agent: check.existingAgentId ? { id: check.existingAgentId } : null };
    }
  }

  const prompt = context
    ? `Goal: ${goal}\n\nAdditional context: ${context}`
    : `Goal: ${goal}`;

  const response = await chatOllama([
    { role: 'system', content: FORGE_PROMPT },
    { role: 'user', content: prompt },
  ]);

  const manifest = validateManifest(parseForgeResponse(response));

  const existing = loadManifests();
  if (existing.has(manifest.id)) {
    manifest.id = manifest.id + '-' + Date.now().toString(36).slice(-4);
  }

  writeOverride(manifest, { writtenBy: 'forge' });
  try { reloadManifests(); } catch (_) {}

  db.prepare(
    `INSERT INTO forged_agents (agent_id, forged_by, goal, context, created_at) VALUES (?, ?, ?, ?, ?)`
  ).run(manifest.id, forgedBy, goal, context || null, now());

  try {
    publish('system', 'system.evolution', JSON.stringify({
      action: 'agent_forged',
      agentId: manifest.id,
      name: manifest.name,
      goal,
      forgedBy,
      at: now(),
    }));
  } catch (_) {}

  return {
    forged: true,
    agent: { id: manifest.id, name: manifest.name, role: manifest.role, description: manifest.description },
  };
}

export function listForgedAgents() {
  return db.prepare(
    `SELECT * FROM forged_agents ORDER BY created_at DESC`
  ).all();
}

export function removeForgedAgent(agentId) {
  const row = db.prepare(`SELECT * FROM forged_agents WHERE agent_id = ?`).get(agentId);
  if (!row) return { removed: false, error: 'Not a forged agent' };
  removeOverride(agentId);
  try { reloadManifests(); } catch (_) {}
  db.prepare(`DELETE FROM forged_agents WHERE agent_id = ?`).run(agentId);

  try {
    publish('system', 'system.evolution', JSON.stringify({
      action: 'agent_removed',
      agentId,
      at: now(),
    }));
  } catch (_) {}

  return { removed: true, agentId };
}

export function installForgeRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  app.post('/api/fleet/forge', route(async (req, res) => {
    const { goal, context, force } = req.body;
    if (!goal) return res.status(400).json({ error: 'goal required' });
    const result = await forgeAgent(goal, { context, forgedBy: 'api', force: force === true });
    res.status(result.forged ? 201 : 409).json(result);
  }));

  app.get('/api/fleet/forge/history', route((_req, res) => {
    res.json({ forged: listForgedAgents() });
  }));

  app.delete('/api/fleet/forge/:agentId', route((req, res) => {
    const result = removeForgedAgent(req.params.agentId);
    if (!result.removed) return res.status(404).json(result);
    res.json(result);
  }));
}
