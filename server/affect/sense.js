// What an agent senses about a task before it starts (affect, after Phase E): the remembered feeling about something like
// it (a somatic marker), and how familiar the task is (novelty). By meaning when the memory search has vectors, by
// shared words otherwise. And how good a finished run's reply looks (quality), without a model.
//
//   senseTask(agentId, task)  -> { marker, markerBy, similarity, similarityBy }      (async, never throws, <= SENSE_TIMEOUT_MS)
//   runQuality(signals)       -> 0..1, from outcome-scorer's deterministicSignals     (pure)
//
// Meaning: one query embedding (memory-search.js vectorArm, the agent's own stored vectors, which the background indexer
// already keeps for every agent_memories row, somatic markers included). No vectors, no model, or too slow: words.
import { db } from '../db.js';
import { memorySearch } from '../intelligence/memory-search-service.js';
import { markerHash } from './engine.js';

export const MEANING_MATCH = 0.8;          // cosine at or above which a marker is "about the same thing"
export const WORDS_MATCH = 0.3;            // Jaccard of content words for the same, when there are no vectors
export const SENSE_TIMEOUT_MS = 2500;      // a run never waits longer than this on the embedding model
export const NOVELTY_MIN_HISTORY = 5;      // with fewer memories there is nothing to call a task new against
const NOT_KNOWLEDGE = ['affect', 'somatic', 'dream'];   // the agent's inner state is not what a task is familiar from

const STOP = new Set('a an and are as at be been but by can could do does for from has have he her his how i if in into is it its me my of on or our please she so than that the their them then there they this to was we were what when which who will with would you your'.split(' '));
export const contentWords = s => new Set(String(s ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1 && !STOP.has(w)));
/** Jaccard similarity of two texts' content words, 0..1. */
export function wordSimilarity(a, b) {
  const x = contentWords(a), y = contentWords(b);
  if (!x.size || !y.size) return 0;
  let i = 0; for (const w of x) if (y.has(w)) i++;
  return i / (x.size + y.size - i);
}

const parse = v => { try { return JSON.parse(v); } catch { return null; } };
const timeout = (p, ms) => new Promise(resolve => {
  const t = setTimeout(() => resolve(null), ms); t.unref?.();
  Promise.resolve(p).then(v => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(null); });
});

/** The default meaning source: cosine of the task to every embedded memory of the agent (Map id -> cos), or null. */
async function agentCosines(agentId, text) {
  try { memorySearch.ensure(); const r = await memorySearch.vectorArm(agentId, text, {}); return r?.cosOf instanceof Map && r.cosOf.size ? r.cosOf : null; }
  catch (e) { console.error('affect sense vectors:', e.message); return null; }
}

/**
 * The remembered feeling and the familiarity of `task` for one agent. `cosines` (for tests) replaces the vector source.
 * marker: the somatic marker (exact task first, then by meaning >= MEANING_MATCH, then by words >= WORDS_MATCH) or null.
 * similarity: the highest similarity of the task to the agent's other memories (null with too little history).
 */
export async function senseTask(agentId, task, { cosines = agentCosines, timeoutMs = SENSE_TIMEOUT_MS } = {}) {
  const out = { marker: null, markerBy: null, similarity: null, similarityBy: null };
  const text = String(task || '').trim();
  if (!agentId || !text) return out;
  let markerRows = [], known = [];
  try {
    markerRows = db.prepare("SELECT id, value FROM agent_memories WHERE agent_id = ? AND category = 'somatic' ORDER BY updated_at DESC, id DESC LIMIT 200").all(agentId);
    known = db.prepare(`SELECT id, value FROM agent_memories WHERE agent_id = ? AND category NOT IN (${NOT_KNOWLEDGE.map(() => '?').join(', ')}) ORDER BY updated_at DESC, id DESC LIMIT 500`).all(agentId, ...NOT_KNOWLEDGE);
  } catch (e) { console.error('affect sense:', e.message); return out; }
  const markers = markerRows.map(r => ({ id: r.id, m: parse(r.value) })).filter(x => x.m?.context);
  if (!markers.length && known.length < NOVELTY_MIN_HISTORY) return out;   // nothing to sense from: no embedding call

  const hash = markerHash(text);
  const exact = markers.find(x => x.m.hash === hash);
  const cos = await timeout(cosines(agentId, text), timeoutMs);

  if (exact) { out.marker = exact.m; out.markerBy = 'hash'; }
  else if (markers.length) {
    const byMeaning = cos ? markers.map(x => ({ m: x.m, s: cos.get(x.id) })).filter(x => typeof x.s === 'number').sort((a, b) => b.s - a.s)[0] : null;
    if (byMeaning && byMeaning.s >= MEANING_MATCH) { out.marker = byMeaning.m; out.markerBy = 'meaning'; }
    else {
      const byWords = markers.map(x => ({ m: x.m, s: wordSimilarity(text, x.m.context) })).sort((a, b) => b.s - a.s)[0];
      if (byWords && byWords.s >= WORDS_MATCH) { out.marker = byWords.m; out.markerBy = 'words'; }
    }
  }

  if (known.length >= NOVELTY_MIN_HISTORY) {
    const meaning = cos ? known.map(r => cos.get(r.id)).filter(s => typeof s === 'number') : [];
    // meaning only when most of what the agent knows has a vector; otherwise the unembedded part would read as "new"
    if (meaning.length >= Math.ceil(known.length * 0.8)) { out.similarity = Math.max(0, Math.min(1, Math.max(...meaning))); out.similarityBy = 'meaning'; }
    else { out.similarity = Math.max(...known.map(r => wordSimilarity(text, r.value))); out.similarityBy = 'words'; }
  }
  return out;
}

/**
 * How good a finished reply looks, 0..1, from outcome-scorer.js deterministicSignals (no model). A plain answer is a
 * modest success (0.6, as an unscored run always was); concrete results and real tool work raise it; narration of what
 * the agent "will" do instead of doing it lowers it.
 */
export function runQuality(sig) {
  if (!sig || typeof sig !== 'object') return null;
  const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const q = 0.6 + 0.25 * n(sig.concreteness) + 0.1 * Math.min(1, n(sig.toolCalls) / 3) - 0.5 * n(sig.metaRatio);
  return Math.round(Math.max(0, Math.min(1, q)) * 1000) / 1000;
}
