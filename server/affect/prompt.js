// Affect prompt part: how the agent feels right now, as a few short lines the model reads (Phase D). Pure text from the
// engine's feel(), dials() and conflicts(); the DB read is in affectPart(). Never more than AFFECT_PART_MAX characters.
// What it may say: the dominant emotion and its strength, the feeling toward this person, 1-3 behaviour lines from the
// dials (only toward more care: ask sooner, check more, stay on task), the persona's leak at intensity >= LEAK_AT, and
// its standing contradiction while an emotion is active. It never carries the persona's secret (temperament.js does not
// pass it on, and nothing here reads it) and never names a tool, a permission or a policy.
import { loadAffect, personaForAgent } from './store.js';
import { personaPrompt } from '../cast/persona.js';

export const AFFECT_PART_MAX = 350;
export const LEAK_AT = 0.6;
const ACTIVE_AT = 0.1;   // weaker feelings are not worth a line

/** Behaviour lines from the dials, most protective first. Each one only ever asks for more care, never less. */
export function dialLines(d = {}) {
  const out = [];
  if (d.risk_budget < 0.35) out.push('Ask before any irreversible step.');
  if (d.trust_weight < 0.35) out.push('Check claims before relying on them.');
  if (d.focus > 0.7) out.push('Stay on the one thing asked.');
  if (d.patience < 0.35) out.push('Keep it brief.');
  else if (d.patience > 0.7) out.push('Take the time to be thorough.');
  if (d.exploration_rate > 0.7) out.push('Consider one unusual approach.');
  return out.slice(0, 3);
}

const pct = x => `${Math.round(Math.max(0, Math.min(1, x)) * 100)}%`;
const SOCIAL_WORD = { shared_joy: 'glad with them', compassion: 'concern for them', gratitude: 'grateful', guilt: 'regret' };

/**
 * The part's text from an engine snapshot, or '' when nothing is felt strongly enough. `extra` carries the persona's
 * leak and contradiction (params.leak, params.standingConflicts). Pieces are added in priority order while they fit.
 */
export function affectText({ feel, dials = {}, conflicts = null }, { leak = '' } = {}) {
  const dom = feel?.dominant && feel.dominant.intensity >= ACTIVE_AT ? feel.dominant : null;
  const soc = feel?.social && feel.social.emotion && feel.social.emotion !== 'neutral' && feel.social.intensity >= ACTIVE_AT ? feel.social : null;
  if (!dom && !soc) return '';
  const head = [dom ? `${dom.name} (${pct(dom.intensity)})` : null, soc ? `toward this person: ${SOCIAL_WORD[soc.emotion] || soc.emotion}` : null].filter(Boolean).join('; ');
  const pieces = [`\n\nYour own state right now (not the user's): ${head}.`];
  for (const l of dialLines(dials)) pieces.push(` ${l}`);
  if (dom && dom.intensity >= LEAK_AT && leak) pieces.push(` Under pressure it shows: ${String(leak).replace(/\s+/g, ' ').trim().replace(/\.$/, '')}.`);
  const standing = dom ? (conflicts?.standing || [])[0]?.text : null;
  if (standing) pieces.push(` You carry a tension: ${String(standing).replace(/\s+/g, ' ').trim().replace(/\.$/, '')}.`);
  pieces.push(' Let it shape tone and care; never name it as a label.');
  let text = '';
  for (const p of pieces) if (text.length + p.length <= AFFECT_PART_MAX) text += p;
  return text;
}

/** The `affect` system-prompt part for an agent (read-only): `{ id: 'affect', text }`, text '' when calm. */
export function affectPart(agentId) {
  try {
    const { affect, params } = loadAffect(agentId);
    return { id: 'affect', text: affectText({ feel: affect.feel(), dials: affect.dials(), conflicts: affect.conflicts() }, { leak: params.leak }) };
  } catch (e) { console.error('affect part:', e.message); return { id: 'affect', text: '' }; }
}

/**
 * The `persona` part: the Cast person this agent is, in Persona Forge's own words (cast/persona.js personaPrompt), or
 * null when no person is linked. This is what cast.ask lacked: the question reached the agent, never the person.
 */
export function personaPart(agentId) {
  try {
    const p = personaForAgent(agentId);
    if (!p?.name) return null;
    return { id: 'persona', text: `\n\n${personaPrompt(p)}` };
  } catch (e) { console.error('affect persona part:', e.message); return null; }
}
