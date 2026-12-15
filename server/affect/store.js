// Affect store: each agent's feelings, kept in agent_memories (no migration), plus somatic markers and a bond per person.
//   affect:state            the engine state (category 'affect')
//   affect:bond:<subject>   bond to one person (category 'affect'); the engine's one bond is swapped in per event
//   somatic:<hash>          a memory tagged with how it felt (category 'somatic'), newest MARKER_MAX kept
// Temperament comes from the Cast persona linked to the agent (entities.agent_id), else the Persona Forge defaults.
// Every change is noted on the run's receipt as numbers, names and a hash only (receipts carry no text).
import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { storeMemory, recallMemories, subjectKey } from '../fleet/agent-memory.js';
import { noteRunEvent } from '../fleet/receipts.js';
import { publish } from '../fleet/bus.js';
import { castToPersona } from '../cast/persona.js';
import { createAffect, tagMarker, recallMarker } from './engine.js';
import { paramsFromTraits } from './temperament.js';

export const MARKER_MAX = 200;
const LOG_KEEP = 50;            // engine log entries kept on disk (the engine keeps up to 200 in memory)
const IDLE_TICK_MS = 60_000;    // one tick per idle minute …
const IDLE_TICK_MAX = 60;       // … at most an hour's worth at once

const readOne = (agentId, key) => {
  const row = db.prepare('SELECT value FROM agent_memories WHERE agent_id = ? AND key = ?').get(agentId, key);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
};

/** The Cast persona linked to this agent, or null. Read-only. */
export function personaForAgent(agentId) {
  try {
    const r = db.prepare("SELECT id, name FROM entities WHERE agent_id = ? AND kind = 'person' ORDER BY updated_at DESC LIMIT 1").get(agentId);
    if (!r) return null;
    const components = {};
    for (const c of db.prepare('SELECT name, data FROM entity_components WHERE entity_id = ?').all(r.id)) {
      try { components[c.name] = JSON.parse(c.data); } catch { /* a bad component is skipped */ }
    }
    return castToPersona({ name: r.name, components });
  } catch { return null; } // no cast tables yet
}

const bondKey = userId => { const s = subjectKey(userId); return s ? `affect:bond:${s}` : null; };

/** The agent's affect, read-only: { affect, params, persona, savedAt }. Nothing is written. */
export function loadAffect(agentId) {
  const persona = personaForAgent(agentId);
  const params = paramsFromTraits(persona || {}, persona);
  const saved = readOne(agentId, 'affect:state');
  let affect;
  try { affect = createAffect(params, saved?.state || null); } catch { affect = createAffect(params); }
  return { affect, params, persona, savedAt: saved?.savedAt ?? null };
}

/** Save the engine state (log trimmed to LOG_KEEP). */
export function saveAffect(agentId, affect, now = Date.now()) {
  const state = affect.state();
  state.log = state.log.slice(-LOG_KEEP);
  storeMemory(agentId, 'affect', 'affect:state', { state, savedAt: now }, { source: 'affect' });
}

/** Somatic markers for an agent, newest first. Read-only. */
export function listMarkers(agentId, limit = MARKER_MAX) {
  return recallMemories(agentId, { category: 'somatic', limit: Math.min(100, limit), touch: false })
    .map(r => { try { return JSON.parse(r.value); } catch { return null; } }).filter(Boolean);
}

/** The remembered feeling about something like `context`, or null. Read-only. */
export function recallFeeling(agentId, context) {
  return recallMarker(listMarkers(agentId, 100), context);
}

function pruneMarkers(agentId) {
  db.prepare(`DELETE FROM agent_memories WHERE agent_id = ? AND category = 'somatic' AND id NOT IN (
    SELECT id FROM agent_memories WHERE agent_id = ? AND category = 'somatic' ORDER BY updated_at DESC, id DESC LIMIT ?)`).run(agentId, agentId, MARKER_MAX);
}

const brief = f => ({ valence: f.valence, arousal: f.arousal, dominant: f.dominant ? { name: f.dominant.name, intensity: f.dominant.intensity } : null });
const hash12 = s => createHash('sha256').update(String(s)).digest('hex').slice(0, 12);

/**
 * Apply events to an agent's affect and save it. Idle time since the last save is ticked first (one per minute, at
 * most 60). With `userId`, the bond to that person is used and kept. With `markContext`, the result is remembered as
 * a somatic marker. With `runId`, one 'affect' event goes on the run's receipt. Returns { before, after, applied, dials }.
 */
export function applyAffect(agentId, events, { userId = null, runId = null, markContext = null, now = Date.now() } = {}) {
  if (!agentId) throw new Error('applyAffect needs an agentId');
  const list = (Array.isArray(events) ? events : [events]).filter(Boolean);
  const { affect, params, savedAt } = loadAffect(agentId);
  if (savedAt && now > savedAt) affect.tick(Math.min(IDLE_TICK_MAX, Math.floor((now - savedAt) / IDLE_TICK_MS)));

  const bk = bondKey(userId);
  if (bk) { // swap in this person's bond (a stranger starts at the agent's bond set point)
    const bond = readOne(agentId, bk);
    affect.setBond(Number.isFinite(bond?.bond) ? bond.bond : params.setPoints.bond);
  }

  const before = brief(affect.feel());
  const applied = list.map(ev => { const r = affect.event(ev); return { type: r.type, added: r.added }; });
  const after = brief(affect.feel());

  if (bk) storeMemory(agentId, 'affect', bk, { bond: affect.state().body.bond, at: now }, { source: 'affect', subject: userId });
  saveAffect(agentId, affect, now);
  if (markContext) {
    const m = tagMarker(affect, markContext, new Date(now).toISOString());
    if (m.emotion !== 'neutral') { storeMemory(agentId, 'somatic', `somatic:${m.hash}`, m, { source: 'affect' }); pruneMarkers(agentId); }
  }
  if (runId && applied.length) {
    noteRunEvent(runId, 'affect', { types: applied.map(a => a.type), before, after,
      triggerHash: list.length ? hash12(list.map(e => e.trigger ?? '').join('\n')) : null }, agentId);
  }
  // the fleet bus hears when the agent's dominant feeling changes (names and numbers only, never the trigger's words)
  const fromName = before.dominant?.name ?? null, toName = after.dominant?.name ?? null;
  if (applied.length && fromName !== toName) {
    try { publish(agentId, 'affect.changed', { agentId, from: fromName, to: toName, intensity: after.dominant?.intensity ?? 0, valence: after.valence, arousal: after.arousal }); }
    catch (e) { console.error('affect bus:', e.message); }
  }
  return { before, after, applied, dials: affect.dials() };
}
