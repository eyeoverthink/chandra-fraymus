// The Cast, phase 9: a ready person studies their field once a day. One agent run (6 min limit) over a handful of
// sources: research the scout already read, trend signals (for the trend analyst), pages of the offline library.
// The notes go to the person's agent as `study` memories; the time goes in their mind component, so a restart never
// makes anyone study twice in a day.
import { db } from '../db.js';
import { getEntity, listEntities, getComponent, setComponent, logEntity } from './store.js';
import { isResourceConstrained } from '../intelligence/resource-envelope.js';
import { runAgentAndWait } from '../fleet/runtime.js';
import { storeMemory } from '../fleet/agent-memory.js';
import { createNomadLibrary } from '../media/nomad-library-tools.js';

const MIN = 60_000, DAY = 24 * 3600_000;
const MAX_MATERIAL = 5;
const STUDY_TIMEOUT = 6 * MIN;
let timer = null, busy = false;

const words = s => new Set(String(s || '').toLowerCase().match(/[a-z]{3,}/g) || []);
const overlap = (q, t) => { const a = words(q), b = words(t); let n = 0; for (const w of a) if ([...b].some(x => x.startsWith(w.slice(0, 5)))) n++; return a.size ? n / a.size : 0; };
const cosine = (a, b) => { let s = 0, x = 0, y = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) { s += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return x && y ? s / Math.sqrt(x * y) : 0; };

async function defaultEmbed(texts) {
  const { embedTexts } = await import('../intelligence/memory-search-service.js');
  if (!embedTexts) return null;
  return embedTexts(texts, { kind: 'query' });
}

const DEFAULT_MAKERS = {
  constrained: () => isResourceConstrained(),
  embed: defaultEmbed,
  run: (agentId, task) => runAgentAndWait('cast-study', agentId, task, null, STUDY_TIMEOUT, { fanout: true }),
  library: () => createNomadLibrary(),
  now: () => Date.now(),
};
let makers = { ...DEFAULT_MAKERS };
export function setStudyMakers(m) { makers = { ...DEFAULT_MAKERS, ...(m || {}) }; }

const fieldOf = identity => [identity?.profession, ...(Array.isArray(identity?.skills) ? identity.skills : [])].filter(Boolean).join(' ');
const isTrendAnalyst = identity => /trend|audience|youtube/i.test(String(identity?.profession || ''));

async function pickBySimilarity(query, rows, textOf, n) {
  if (!rows.length) return [];
  let scores = null;
  try {
    const vecs = await makers.embed([query, ...rows.map(textOf)]);
    if (Array.isArray(vecs) && vecs.length === rows.length + 1) scores = rows.map((_, i) => cosine(vecs[0], vecs[i + 1]));
  } catch (e) { console.error(`[cast-study] embedding failed, using word overlap: ${e.message}`); }
  if (!scores) scores = rows.map(r => overlap(query, textOf(r)));
  return rows.map((r, i) => ({ r, s: scores[i] })).sort((a, b) => b.s - a.s).slice(0, n).map(x => x.r);
}

export async function studyMaterial(person) {
  const identity = person?.components?.identity || {};
  const field = fieldOf(identity);
  const out = [];
  if (!field) return out;
  try {
    const rows = db.prepare(`SELECT id, title, abstract, url FROM research_items WHERE status != 'ignored' ORDER BY fetched_at DESC LIMIT 200`).all();
    for (const r of await pickBySimilarity(field, rows, r => `${r.title} ${r.abstract || ''}`, MAX_MATERIAL)) out.push({ kind: 'research', title: r.title, ref: r.url || r.id });
  } catch (e) { if (!/no such table/i.test(e.message)) console.error(`[cast-study] research: ${e.message}`); }
  if (isTrendAnalyst(identity)) {
    try {
      const cols = new Set(db.prepare(`PRAGMA table_info(trend_signals)`).all().map(c => c.name));
      if (cols.has('topic')) {
        const order = cols.has('relevance_score') ? 'ORDER BY relevance_score DESC' : '';
        for (const t of db.prepare(`SELECT ${cols.has('id') ? 'id,' : ''} topic FROM trend_signals ${order} LIMIT 3`).all()) out.push({ kind: 'trend', title: t.topic, ref: t.id || t.topic });
      }
    } catch (e) { console.error(`[cast-study] trends: ${e.message}`); }
  }
  try {
    const lib = makers.library();
    const res = lib && await lib.search({ query: field, limit: 2 });
    for (const h of (res?.results || []).slice(0, 2)) out.push({ kind: 'library', title: h.title, ref: h.path });
  } catch (e) { console.error(`[cast-study] library: ${e.message}`); }
  return out.slice(0, MAX_MATERIAL);
}

export function studyPrompt(person, material) {
  const id = person?.components?.identity || {};
  const list = (material || []).map((m, i) => `${i + 1}. [${m.kind}] ${m.title}${m.ref ? ` (${m.ref})` : ''}`).join('\n') || '(nothing new today; think about what you already know)';
  return [
    `You are ${person?.name || 'a member of the cast'}, ${id.profession || 'a specialist'}. Once a day you study your field.`,
    `Your skills: ${(Array.isArray(id.skills) ? id.skills : []).join(', ') || 'general'}.`,
    `Today's material:\n${list}`,
    'Read what you can with your tools, then write 3 to 6 short notes of what you learned that matters to your work. Say which source each note came from. Write only what the sources support; if they say nothing useful, say that.',
  ].join('\n\n');
}

/** One study session for one person. */
export async function studyOnce(entityId) {
  const person = getEntity(entityId);
  if (!person) return { studied: false, reason: 'no such person' };
  if (!person.agentId) return { studied: false, reason: 'no agent' };
  const mind = getComponent(entityId, 'mind') || {};
  const t = makers.now();
  if (mind.last_study && t - mind.last_study < DAY) return { studied: false, reason: 'already today' };
  if (makers.constrained()) return { studied: false, reason: 'resource pressure' };
  const material = await studyMaterial(person);
  const res = await makers.run(person.agentId, studyPrompt(person, material));
  const notes = String(res?.lastReply || '').trim();
  if (!notes || res?.status !== 'done') {
    logEntity(entityId, { component: 'mind', action: 'study_failed', detail: { status: res?.status || 'unknown' } });
    return { studied: false, reason: `the run ended ${res?.status || 'with no reply'}` };
  }
  storeMemory(person.agentId, 'study', `study:${new Date(t).toISOString().slice(0, 10)}`, notes.slice(0, 4000), { confidence: 0.7, source: 'cast-study' });
  setComponent(entityId, 'mind', { ...(getComponent(entityId, 'mind') || {}), last_study: t });
  logEntity(entityId, { component: 'mind', action: 'studied', detail: { material: material.length } });
  return { studied: true, notes, material };
}

async function studyTick() {
  if (busy) return;
  busy = true;
  try {
    for (const p of listEntities({ status: 'ready' })) {
      const mind = getComponent(p.id, 'mind') || {};
      if (mind.last_study && makers.now() - mind.last_study < DAY) continue;
      const r = await studyOnce(p.id);
      if (r.reason === 'resource pressure') break;
    }
  } finally { busy = false; }
}

export function startStudy({ intervalMs = 60 * MIN } = {}) {
  if (process.env.NODE_TEST_CONTEXT || process.env.CHANDRA_NO_LOOPS === '1' || process.env.CAST_STUDY === '0') return { started: false };
  if (timer) return { started: false, already: true };
  const ms = Math.max(MIN, Number(intervalMs) || 60 * MIN);
  timer = setInterval(() => { studyTick().catch(e => console.error(`[cast-study] tick: ${e.message}`)); }, ms);
  timer.unref?.();
  return { started: true, intervalMs: ms };
}
export function stopStudy() { if (timer) clearInterval(timer); timer = null; }
export const studyTickNow = studyTick;
