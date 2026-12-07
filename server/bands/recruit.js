/**
 * Bands — recruiting (2026-12-06). Choosing who plays which instrument, and checking a bandleader agent's answer.
 * The bandleader proposes; code checks every name it gives (exists, not retired, not already in 3 bands, plays an
 * instrument the template has) and the caller fills any dropped slot with pickMembers().
 */
import { db } from '../db.js';
import { listInstruments, bandsOfAgent, chemistryOf, listTemplates } from './store.js';
import { agentQualityWeight } from '../intelligence/agent-quality.js';
import { embedTexts } from '../intelligence/memory-search-service.js';

export const MATCH_FLOOR = 0.35;          // below this, nobody plays the instrument (it is listed as missing)
export const MAX_BANDS_PER_AGENT = 3;

const isRetiredDb = id => { try { return !!db.prepare('SELECT 1 FROM agent_retirements WHERE agent_id = ? AND restored_at IS NULL').get(id); } catch { return false; } };

// Meaning match between an agent and an instrument (cosine of the local embedding model), cached per text.
const vecs = new Map();
const cosine = (x, y) => { let d = 0, a = 0, b = 0; for (let i = 0; i < x.length; i++) { d += x[i] * y[i]; a += x[i] * x[i]; b += y[i] * y[i]; } return a && b ? d / Math.sqrt(a * b) : 0; };
async function vec(text, kind) {
  const key = `${kind}:${text}`;
  if (!vecs.has(key)) { const [v] = await embedTexts([text], { kind }); vecs.set(key, v); }
  return vecs.get(key);
}
export async function meaningScore(agent, instrument) {
  const a = await vec(`search_document: ${agent.name || agent.id}. ${agent.role || ''}. ${agent.description || ''}`, 'document');
  const i = await vec(`search_query: ${instrument.name}: ${instrument.description}`, 'query');
  return cosine(a, i);
}

/** For each instrument of the template, in order: the best-matching free agent. */
export async function pickMembers(template, { agents, score = meaningScore, retired = isRetiredDb, exclude = [], full = id => bandsOfAgent(id) >= MAX_BANDS_PER_AGENT, quality = id => agentQualityWeight(id).weight } = {}) {
  const instruments = Object.fromEntries(listInstruments().map(i => [i.id, i]));
  const taken = new Set(exclude);
  const members = [], missing = [];
  for (const insId of template.instruments) {
    const ins = instruments[insId];
    let best = null;
    for (const a of agents) {
      if (!a?.id || taken.has(a.id) || retired(a.id) || full(a.id)) continue;
      const fit = await score(a, ins);
      if (fit < MATCH_FLOOR) continue;
      const chem = members.length ? members.reduce((s, m) => s + (chemistryOf(a.id, m.agentId).meanLift || 0), 0) / members.length : 0;
      const total = fit * quality(a.id) + 0.05 * chem;
      if (!best || total > best.total) best = { agent: a, total, fit };
    }
    if (best) { taken.add(best.agent.id); members.push({ agentId: best.agent.id, instrument: insId, why: `matches ${ins.name} (${best.fit.toFixed(2)})` }); }
    else missing.push(insId);
  }
  return { members, missing };
}

/** Check a bandleader's JSON answer. Returns the usable plan and what was dropped, or ok:false. */
export function validateLeaderAnswer(answer, { agents, templates = listTemplates(), work, retired = isRetiredDb, full = id => bandsOfAgent(id) >= MAX_BANDS_PER_AGENT }) {
  const fixes = [];
  if (!answer || typeof answer !== 'object') return { ok: false, fixes: ['the answer was not an object'] };
  if (answer.pass === true) return { ok: true, pass: true, fixes };
  const piece = work.find(w => String(w.id) === String(answer.workId));
  if (!piece) return { ok: false, fixes: [`no waiting work has id ${answer.workId}`] };
  let tpl = templates.find(t => t.id === answer.template);
  if (!tpl) {
    tpl = templates.find(t => t.kinds.includes(piece.kind)) || templates[0];
    fixes.push(`template ${answer.template} does not exist; used ${tpl.id} for ${piece.kind} work`);
  } else if (!tpl.kinds.includes(piece.kind)) {
    // a line-up is for the kinds of work its template names (live 2026-12-06: dream work went to the studio band)
    const fit = templates.find(t => t.kinds.includes(piece.kind));
    if (fit) { fixes.push(`template ${tpl.id} does not play ${piece.kind} work; used ${fit.id}`); tpl = fit; }
  }
  const known = new Map(agents.map(a => [a.id, a]));
  const members = [], used = new Set();
  for (const m of Array.isArray(answer.members) ? answer.members : []) {
    const id = String(m?.agentId || ''), ins = String(m?.instrument || '');
    if (!known.has(id)) { fixes.push(`${id || '(blank)'} is not an agent`); continue; }
    if (retired(id)) { fixes.push(`${id} is retired`); continue; }
    if (full(id)) { fixes.push(`${id} is already in ${MAX_BANDS_PER_AGENT} bands`); continue; }
    if (!tpl.instruments.includes(ins) || members.some(x => x.instrument === ins) || used.has(id)) { fixes.push(`${id} cannot play ${ins || '(none)'} here`); continue; }
    used.add(id); members.push({ agentId: id, instrument: ins });
  }
  const name = String(answer.name || '').trim().slice(0, 40) || `${tpl.name} ${Math.floor(Date.now() / 1000) % 1000}`;
  return { ok: true, fixes, plan: { workId: piece.id, work: piece, templateId: tpl.id, name, members } };
}
