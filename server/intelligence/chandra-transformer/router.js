/**
 * What the reasoner reads: the Chandra Transformer's per-strategy success predictions for one problem.
 * Kept apart from the service so reasoner.js can import it without an import cycle.
 */
import { readFileSync, existsSync } from 'node:fs';
import { db } from '../../db.js';
import { deserialize, predict } from './model.js';
import { STRATEGIES } from './data.js';

let cached = { id: null, model: null, checkedAt: 0 };

function ensureTable() {
  db.exec(`CREATE TABLE IF NOT EXISTS chandra_transformer_runs (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, trigger TEXT, rows INTEGER, held INTEGER, options TEXT, metrics TEXT,
    model_path TEXT, adopted INTEGER DEFAULT 0, error TEXT, created_at INTEGER NOT NULL, finished_at INTEGER)`);
}
try { ensureTable(); } catch (e) { console.error('[chandra-transformer] table setup failed:', e.message); }

/** The run whose model the reasoner should use: the adopted one, or (when `latest`) the newest completed one. */
export function modelRun({ latest = false } = {}) {
  try {
    return db.prepare(`SELECT * FROM chandra_transformer_runs WHERE status = 'completed' AND model_path IS NOT NULL
      ${latest ? '' : 'AND adopted = 1'} ORDER BY ${latest ? '' : 'adopted DESC,'} finished_at DESC LIMIT 1`).get() || null;
  } catch (e) { console.error('[chandra-transformer] modelRun:', e.message); return null; }
}

export function loadModel({ latest = false } = {}) {
  const now = Date.now();
  const run = modelRun({ latest });
  if (!run || !existsSync(run.model_path)) return null;
  if (cached.id === run.id && cached.model) return cached.model;
  try { cached = { id: run.id, model: deserialize(JSON.parse(readFileSync(run.model_path, 'utf8'))), checkedAt: now }; }
  catch (e) { console.error('[chandra-transformer] load:', e.message); return null; }
  cached.model.runId = run.id;
  return cached.model;
}

/** {strategy: probability} for a problem, or null when no model is available. */
export function predictStrategies(problem, { latest = false } = {}) {
  const model = loadModel({ latest });
  if (!model) return null;
  const ps = predict(model, problem.prompt || '');
  return { runId: model.runId, probs: Object.fromEntries(STRATEGIES.map((s, i) => [s, ps[i]])) };
}

/** Highest predicted strategy among those allowed. null when there is no model. */
export function chooseLearned(problem, applicable, opts) {
  const pred = predictStrategies(problem, opts);
  if (!pred) return null;
  let best = null;
  for (const s of applicable) if (best === null || pred.probs[s] > pred.probs[best]) best = s;
  return best ? { strategy: best, p: pred.probs[best], runId: pred.runId } : null;
}

export function resetRouterCache() { cached = { id: null, model: null, checkedAt: 0 }; }
