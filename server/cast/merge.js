// The Cast — near-duplicate agents become one person, reversibly.
// Nothing is deleted: the others are retired (reason ends ':merge'), their memories are copied
// to the keeper under source `merge:<id>`, and undoMerge puts one back.
import { db } from '../db.js';
import { listAgents } from '../fleet/runtime.js';
import { embedTexts } from '../intelligence/memory-search-service.js';
import { retireAgent, restoreAgent } from '../intelligence/agent-quality.js';
import { storeMemory, recallMemories } from '../fleet/agent-memory.js';
import { createEntity, listEntities, getEntity, getComponent, setComponent, setStatus, logEntity } from './store.js';
import { eligibleAgents, agentFacts } from './agents.js';

// Measured 2026-12-05 over the 84 live manifests (F:/Claude-Work/cast/merge-threshold.mjs),
// cosine of `search_document: name. role. description` with nomic-embed-text:
//   the three bridge duplicates: 0.9726, 0.9758, 0.9771
//   nearest bridge agent that is NOT one of them (bridge-gaps-v1): 0.8882 max
//   highest non-bridge pairs: 0.983 down to 0.935 (probabilistic-model-developer-*,
//   mediator-relationship-* ... also genuine near-duplicates, so they group too).
// 0.95 sits between 0.8882 and 0.9726; the tool-overlap gate below is the second check.
export const MERGE_THRESHOLD = 0.95;
export const MIN_TOOL_JACCARD = 0.3;

function cosine(a, b) {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return x && y ? d / Math.sqrt(x * y) : 0;
}

/** A hand-written manifest (agents/<id>.md, source 'default'). Vaughn's own agents. */
export function isHandWritten(agentId, agents = listAgents()) {
  const a = agents.find(x => x.id === agentId);
  if (a?.source === 'default') return true;
  return !!agentFacts(agentId, agents).handWritten;
}

const bad = (status, message) => Object.assign(new Error(message), { status });

function toolJaccard(fa, fb) {
  const a = new Set(fa.topTools.map(t => t.name)), b = new Set(fb.topTools.map(t => t.name));
  if (!a.size && !b.size) return 1; // no evidence either way
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/** → [{keep, merge: [agentId], similarity}] — similarity is the weakest link inside the group. */
export async function duplicateGroups({ agents = listAgents(), embed = embedTexts, threshold = MERGE_THRESHOLD } = {}) {
  const pool = eligibleAgents(agents);
  if (pool.length < 2) return [];
  const vecs = await embed(pool.map(a => `search_document: ${a.name}. ${a.role || ''}. ${a.description || ''}`), { kind: 'document' });
  if (!vecs || vecs.length !== pool.length) return [];
  const facts = pool.map(a => agentFacts(a.id, agents));
  const parent = pool.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const links = [];
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const c = cosine(vecs[i], vecs[j]);
      if (c >= threshold && toolJaccard(facts[i], facts[j]) >= MIN_TOOL_JACCARD) {
        parent[find(i)] = find(j);
        links.push([i, j, c]);
      }
    }
  }
  const byRoot = new Map();
  pool.forEach((_, i) => { const r = find(i); if (!byRoot.has(r)) byRoot.set(r, []); byRoot.get(r).push(i); });
  const out = [];
  for (const members of byRoot.values()) {
    if (members.length < 2) continue;
    const hand = i => pool[i].source === 'default' || facts[i].handWritten;
    // a hand-written agent is always the keeper when there is one; then the busiest
    const ranked = [...members].sort((a, b) =>
      Number(hand(b)) - Number(hand(a))
      || facts[b].runs.total - facts[a].runs.total
      || (pool[a].id < pool[b].id ? -1 : 1));
    const set = new Set(members);
    const sim = Math.min(...links.filter(l => set.has(l[0])).map(l => l[2]));
    const merge = ranked.slice(1).map(i => pool[i].id);
    out.push({ keep: pool[ranked[0]].id, merge, similarity: sim, handWritten: ranked.filter(hand).map(i => pool[i].id) });
  }
  return out.sort((a, b) => (a.keep < b.keep ? -1 : 1));
}

function entityFor(agentId, name) {
  const found = listEntities({ kind: 'person' }).find(e => e.agentId === agentId);
  return found ? found.id : createEntity({ kind: 'person', name, agentId }).id;
}

/**
 * Merge the group into its keeper's person. `agents` is injectable for tests.
 * One transaction: memory copies, retirements (retireAgent writes through the same db handle,
 * so it nests as a savepoint), the merged-away agents' people set to 'merged' and the merge record
 * commit together or not at all. Applying the same group again changes nothing: memory keys are
 * upserted, an already-retired agent is skipped, and the merge list keeps one entry per agent.
 * A hand-written agent is never retired by a merge unless `allowHandWritten` is true.
 */
export function applyMerge(group, agents = listAgents(), { allowHandWritten = false } = {}) {
  if (!group || typeof group.keep !== 'string' || !group.keep) throw bad(400, 'a merge needs a keeper');
  if (!Array.isArray(group.merge) || !group.merge.length || group.merge.some(id => typeof id !== 'string' || !id)) throw bad(400, 'a merge needs a non-empty list of agents to merge');
  if (group.merge.includes(group.keep)) throw bad(400, `${group.keep} cannot be both kept and merged`);
  if (!allowHandWritten) {
    const hand = group.merge.filter(id => isHandWritten(id, agents));
    if (hand.length) throw bad(409, `${hand.join(', ')} ${hand.length > 1 ? 'are' : 'is'} hand-written; merging would retire ${hand.length > 1 ? 'them' : 'it'}. Send allowHandWritten: true to do it anyway.`);
  }
  const keeper = agents.find(a => a.id === group.keep);
  const facts = new Map(group.merge.map(id => [id, agentFacts(id, agents)]));
  const copies = new Map(group.merge.map(id => [id, recallMemories(id, { limit: 1000 })]));
  const retiredNote = m => m.category === 'outcome' && String(m.key).startsWith('retired:');
  return db.transaction(() => {
    const entityId = entityFor(group.keep, keeper?.name || group.keep);
    const prior = getComponent(entityId, 'merge') || { keep: group.keep, merged: [] };
    const known = new Map(prior.merged.map(m => [m.agentId, m]));
    for (const id of group.merge) {
      let copied = 0;
      for (const m of known.has(id) ? [] : copies.get(id)) { // an already-merged agent was copied once
        if (String(m.source || '').startsWith('merge:') || retiredNote(m)) continue;
        storeMemory(group.keep, m.category, `merge:${id}:${m.key}`, m.value, { confidence: m.confidence, source: `merge:${id}` });
        copied += 1;
      }
      const r = retireAgent(id, { reason: 'merged_duplicate', by: 'merge' });
      if (!r.retired && r.reason !== 'already_retired') console.error(`[cast-merge] could not retire ${id}`);
      if (!known.has(id)) {
        // the merged-away agent's own person stops being built and studied; its status is kept for undo
        const people = [];
        for (const p of listEntities().filter(p => p.agentId === id && p.id !== entityId && p.status !== 'merged')) {
          people.push({ id: p.id, status: p.status });
          setStatus(p.id, 'merged');
          logEntity(p.id, { component: 'merge', action: 'merged_into', detail: { entityId, keep: group.keep } });
        }
        known.set(id, { agentId: id, name: facts.get(id).name, runs: facts.get(id).runs.total, memoriesCopied: copied, mergedAt: Date.now(), people });
        logEntity(entityId, { component: 'merge', action: 'merged', detail: { agentId: id, memoriesCopied: copied, similarity: group.similarity, people: people.map(p => p.id) } });
      }
    }
    setComponent(entityId, 'merge', { keep: group.keep, merged: [...known.values()] });
    return { entityId };
  })();
}

/** Put one merged agent back: restore it, drop its copied memories, give its person back their status, shrink the merge list. */
export function undoMerge(entityId, agentId) {
  const e = getEntity(entityId);
  if (!e) throw bad(404, `no entity ${entityId}`);
  const comp = getComponent(entityId, 'merge');
  const entry = comp?.merged?.find(m => m.agentId === agentId);
  if (!entry) throw bad(400, `${agentId} is not merged into ${entityId}`);
  return db.transaction(() => {
    const row = db.prepare('SELECT reason FROM agent_retirements WHERE agent_id = ? AND restored_at IS NULL').get(agentId);
    if (row && String(row.reason).endsWith(':merge')) restoreAgent(agentId, { by: 'merge-undo' });
    const del = db.prepare('DELETE FROM agent_memories WHERE agent_id = ? AND source = ?').run(e.agentId, `merge:${agentId}`);
    const restoredPeople = [];
    for (const p of entry.people || []) {
      const now = getEntity(p.id);
      if (!now || now.status !== 'merged') continue;   // someone changed it since; leave it
      setStatus(p.id, p.status);
      logEntity(p.id, { component: 'merge', action: 'unmerged', detail: { entityId, status: p.status } });
      restoredPeople.push(p.id);
    }
    setComponent(entityId, 'merge', { ...comp, merged: comp.merged.filter(m => m.agentId !== agentId) });
    logEntity(entityId, { component: 'merge', action: 'unmerged', detail: { agentId, memoriesRemoved: del.changes, people: restoredPeople } });
    return { restored: agentId, memoriesRemoved: del.changes, people: restoredPeople };
  })();
}
