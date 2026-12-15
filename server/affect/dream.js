// Affect sleep (Phase E): once a day per agent, the Dreamer's consolidation replays the agent's somatic markers. Every
// marker's intensity fades ×FADE (the sting fades; its valence, the lesson, stays), and the strongest one becomes one
// plain dream line the agent reads in its memory block afterwards ("Still worried about …"). Agents with no markers —
// every agent while affect is off — are untouched. No model calls; text is built from the marker alone.
import { db } from '../db.js';
import { storeMemory } from '../fleet/agent-memory.js';

export const FADE = 0.9;
const MAX_MARKERS = 200;

const FEELING_LINE = {
  fear: 'Still worried about',
  anger: 'Still feels wronged by',
  sadness: 'Still feels low about',
  joy: 'Still glad about',
  pride: 'Still proud of',
  curiosity: 'Still curious about',
  surprise: 'Still surprised by',
};
const day = now => new Date(now).toISOString().slice(0, 10);
const clipOne = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/** The dream line for a marker, or null for a neutral one. */
export function dreamLine(marker, now = Date.now()) {
  const lead = FEELING_LINE[marker?.emotion];
  if (!lead || !marker.context) return null;
  return `${lead} "${clipOne(marker.context, 80)}" (${marker.emotion}, dreamt ${day(now)}).`;
}

/**
 * Consolidate every agent that has somatic markers and has not dreamt today. Returns
 * { agents, faded, lines: [{ agentId, line }] }. Marker rows keep their place (updated_at is not touched).
 */
export function consolidateAffect({ now = Date.now(), fade = FADE } = {}) {
  const out = { agents: 0, faded: 0, lines: [] };
  let agentIds = [];
  try { agentIds = db.prepare("SELECT DISTINCT agent_id FROM agent_memories WHERE category = 'somatic'").all().map(r => r.agent_id); }
  catch (e) { console.error('affect dream:', e.message); return out; }
  const key = `dream:affect:${day(now)}`;
  const update = db.prepare('UPDATE agent_memories SET value = ? WHERE id = ?');
  for (const agentId of agentIds) {
    try {
      if (db.prepare('SELECT 1 FROM agent_memories WHERE agent_id = ? AND key = ?').get(agentId, key)) continue; // dreamt today
      const rows = db.prepare("SELECT id, value FROM agent_memories WHERE agent_id = ? AND category = 'somatic' ORDER BY updated_at DESC, id DESC LIMIT ?").all(agentId, MAX_MARKERS);
      let strongest = null, strength = 0;
      const tx = db.transaction(() => {
        for (const r of rows) {
          let m; try { m = JSON.parse(r.value); } catch { continue; }
          const s = Math.abs(Number(m.valence) || 0) * (Number(m.intensity) || 0);
          if (s > strength && FEELING_LINE[m.emotion]) { strength = s; strongest = m; }
          m.intensity = Math.round((Number(m.intensity) || 0) * fade * 1e6) / 1e6;
          update.run(JSON.stringify(m), r.id);
          out.faded++;
        }
      });
      tx();
      out.agents++;
      const line = strongest ? dreamLine(strongest, now) : null;
      // the day's key is written even without a line, so an agent fades once a day, not once per consolidation
      storeMemory(agentId, 'dream', key, line || 'A quiet night.', { source: 'affect' });
      if (line) out.lines.push({ agentId, line });
    } catch (e) { console.error(`affect dream (${agentId}):`, e.message); }
  }
  return out;
}
