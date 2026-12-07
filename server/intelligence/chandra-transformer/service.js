/**
 * Chandra Transformer service: builds the dataset from graded gauge items, trains in a worker thread,
 * records each run with its held-out (G2) and leave-one-family-out (G1) numbers, and runs the live A/B
 * (bandit vs learned on the same seeds) that decides whether the reasoner uses it by default.
 * Design: docs/superpowers/specs/2026-12-06-chandra-transformer-design.md
 */
import { Worker } from 'node:worker_threads';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { db } from '../../db.js';
import { DATA_DIR, mayRecoverAtBoot } from '../../config.js';
import { publish } from '../../fleet/bus.js';
import { generateTask, publicView } from '../capability-bench.js';
import { applicableStrategies } from '../reasoner.js';
import { runBenchmark, getRun, signTestP } from '../general-intelligence.js';
import { buildDataset } from './data.js';
import { modelRun, resetRouterCache } from './router.js';

export const MIN_ROWS = 200;
const MODEL_DIR = join(DATA_DIR, 'chandra-transformer');
const state = { training: null, ab: null };
const now = () => Date.now();
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const emit = (data) => { try { publish('system.capability', 'chandra-transformer', data); } catch (e) { console.error('[chandra-transformer] bus:', e.message); } };

if (mayRecoverAtBoot()) {
  try { db.prepare(`UPDATE chandra_transformer_runs SET status = 'failed', error = 'interrupted by restart', finished_at = ? WHERE status = 'running'`).run(now()); }
  catch (e) { console.error('[chandra-transformer] boot sweep:', e.message); }
}

export function datasetRows(database = db) {
  return buildDataset(database, { gen: (f, s, l) => publicView(generateTask(f, s, l)), applicable: applicableStrategies });
}

function rowOf(r) {
  if (!r) return null;
  return { ...r, options: parse(r.options, {}), metrics: parse(r.metrics, null), adopted: !!r.adopted };
}
export function listRuns({ limit = 10 } = {}) {
  return db.prepare(`SELECT * FROM chandra_transformer_runs ORDER BY created_at DESC LIMIT ?`).all(limit).map(rowOf);
}
export function getTransformerRun(id) { return rowOf(db.prepare(`SELECT * FROM chandra_transformer_runs WHERE id = ?`).get(id)); }

/**
 * Train and evaluate. Single-flight: a call while training returns the running job.
 * opts: { epochs, d, layers, lr, transfer (default true), wait, rows (tests), workerUrl (tests) }
 */
export async function trainTransformer({ trigger = 'api', wait = false, transfer = true, rows, ...options } = {}) {
  if (state.training) return { started: false, running: true, runId: state.training.runId };
  const data = rows || datasetRows();
  if (data.length < MIN_ROWS) return { started: false, reason: 'too_little_data', rows: data.length, needed: MIN_ROWS };
  const runId = `ct-${randomUUID().slice(0, 8)}`;
  const held = data.filter(r => r.split === 'held').length;
  const opts = Object.fromEntries(Object.entries(options).filter(([k, v]) => ['epochs', 'd', 'layers', 'heads', 'lr', 'foldEpochs', 'batch'].includes(k) && Number.isFinite(v)));
  db.prepare(`INSERT INTO chandra_transformer_runs (id, status, trigger, rows, held, options, created_at) VALUES (?, 'running', ?, ?, ?, ?, ?)`)
    .run(runId, trigger, data.length, held, JSON.stringify({ ...opts, transfer }), now());
  const progress = { epochs: [], folds: [] };
  const promise = new Promise((resolve) => {
    const worker = new Worker(new URL('./train-worker.js', import.meta.url), { workerData: { rows: data, options: opts, transfer } });
    let settled = false;
    const finish = (status, patch) => {
      if (settled) return; settled = true;
      db.prepare(`UPDATE chandra_transformer_runs SET status = ?, metrics = ?, model_path = ?, error = ?, finished_at = ? WHERE id = ?`)
        .run(status, patch.metrics ? JSON.stringify(patch.metrics) : null, patch.modelPath || null, patch.error || null, now(), runId);
      state.training = null;
      emit({ action: 'transformer_trained', runId, status, g2: patch.metrics?.g2 ? { passed: patch.metrics.g2.passed, logLoss: patch.metrics.g2.transformer.logLoss } : null, g1: patch.metrics?.g1 ? { passes: patch.metrics.g1.passes } : null, error: patch.error });
      resolve(getTransformerRun(runId));
    };
    worker.on('message', (m) => {
      if (m.type === 'epoch') progress.epochs.push(m);
      else if (m.type === 'fold') progress.folds.push(m);
      else if (m.type === 'error') finish('failed', { error: m.error });
      else if (m.type === 'done') {
        try {
          mkdirSync(MODEL_DIR, { recursive: true });
          const modelPath = join(MODEL_DIR, `${runId}.json`);
          writeFileSync(modelPath, JSON.stringify(m.model));
          finish('completed', { modelPath, metrics: { g2: m.g2, g1: m.g1, params: m.params, options: m.options, seconds: m.seconds } });
        } catch (e) { finish('failed', { error: `could not save the model: ${e.message}` }); }
      }
    });
    worker.on('error', (e) => finish('failed', { error: e.message }));
    worker.on('exit', (code) => finish('failed', { error: `worker exited (${code}) before finishing` }));
  });
  state.training = { runId, startedAt: now(), progress, promise };
  if (wait) return promise;
  return { started: true, runId, rows: data.length, held };
}

/** Use this run's model by default ('auto'); clears the flag on every other run. */
export function adoptRun(id, { adopted = true } = {}) {
  const run = getTransformerRun(id);
  if (!run || run.status !== 'completed') return { ok: false, error: 'no completed run with that id' };
  db.transaction(() => {
    if (adopted) db.prepare(`UPDATE chandra_transformer_runs SET adopted = 0`).run();
    db.prepare(`UPDATE chandra_transformer_runs SET adopted = ? WHERE id = ?`).run(adopted ? 1 : 0, id);
  })();
  resetRouterCache();
  emit({ action: adopted ? 'transformer_adopted' : 'transformer_unadopted', runId: id });
  return { ok: true, runId: id, adopted };
}

/** Paired verdict over items graded in both runs (same family + seed). Pure. */
export function pairedVerdict(a, b) {
  const key = (i) => `${i.family}:${i.seed}:${i.level}`;
  const A = new Map(a.filter(i => !i.skipped).map(i => [key(i), i]));
  let wins = 0, losses = 0, pairs = 0;
  for (const i of b) {
    if (i.skipped) continue;
    const j = A.get(key(i)); if (!j) continue;
    pairs++;
    if (i.correct && !j.correct) wins++; else if (!i.correct && j.correct) losses++;
  }
  return { pairs, wins, losses, p: signTestP(wins, wins + losses) };
}

/**
 * Live A/B: the same battery answered by the bandit and by the learned router. Adopts the model only when
 * it lost no more items than it won AND improved g or Brier. Long: two full gauge runs (tens of minutes).
 */
export async function abTest({ perFamily = 3, level = 1, baseSeed, wait = false } = {}) {
  if (state.ab) return { started: false, running: true, ...state.ab.info };
  const run = modelRun({ latest: true });
  if (!run) return { started: false, reason: 'no_trained_model' };
  const seed = Number.isInteger(baseSeed) ? baseSeed : 900000 + Math.floor(Math.random() * 90000);
  const info = { runId: run.id, baseSeed: seed, perFamily, level, startedAt: now() };
  const job = (async () => {
    try {
      const bandit = await runBenchmark({ strategy: 'bandit', perFamily, level, baseSeed: seed, trigger: 'transformer-ab', wait: true });
      if (!bandit.started) return { ...info, error: `bandit run did not start: ${bandit.reason}` };
      const learned = await runBenchmark({ strategy: 'learned', perFamily, level, baseSeed: seed, trigger: 'transformer-ab', wait: true });
      if (!learned.started) return { ...info, error: `learned run did not start: ${learned.reason}` };
      const ra = getRun(bandit.runId), rb = getRun(learned.runId);
      const v = pairedVerdict(ra?.items || [], rb?.items || []);
      const better = (rb?.g_score ?? 0) > (ra?.g_score ?? 0) || (rb?.brier ?? 1) < (ra?.brier ?? 1);
      const adopt = v.pairs > 0 && v.losses <= v.wins && better;
      const result = { ...info, bandit: { runId: ra?.id, g: ra?.g_score, brier: ra?.brier }, learned: { runId: rb?.id, g: rb?.g_score, brier: rb?.brier }, ...v, adopt };
      db.prepare(`UPDATE chandra_transformer_runs SET metrics = json_set(COALESCE(metrics, '{}'), '$.ab', json(?)) WHERE id = ?`).run(JSON.stringify(result), run.id);
      if (adopt) adoptRun(run.id);
      emit({ action: 'transformer_ab', ...result });
      return result;
    } finally { state.ab = null; }
  })();
  state.ab = { info, job };
  if (wait) return job;
  return { started: true, ...info };
}

export function getTransformerStatus() {
  const adopted = modelRun();
  return {
    training: state.training ? { runId: state.training.runId, startedAt: state.training.startedAt, epochs: state.training.progress.epochs, folds: state.training.progress.folds } : null,
    ab: state.ab ? state.ab.info : null,
    adopted: adopted ? adopted.id : null,
    runs: listRuns({ limit: 5 }).map(r => ({ id: r.id, status: r.status, rows: r.rows, adopted: r.adopted, error: r.error, created_at: r.created_at, finished_at: r.finished_at,
      g2: r.metrics?.g2 ? { transformer: r.metrics.g2.transformer, familyStrategy: r.metrics.g2.familyStrategy, bagOfWords: r.metrics.g2.bagOfWords, passed: r.metrics.g2.passed, beatsBagOfWords: r.metrics.g2.beatsBagOfWords } : null,
      g1: r.metrics?.g1 ? { passes: r.metrics.g1.passes, passed: r.metrics.g1.passed, folds: r.metrics.g1.folds.map(f => ({ family: f.family, transformer: f.transformer.logLoss, global: f.global.logLoss, bagOfWords: f.bagOfWords.logLoss, pass: f.pass })) } : null,
      ab: r.metrics?.ab || null })),
  };
}

export function createChandraTransformerTool() {
  return {
    name: 'chandra_transformer',
    group: 'skill',
    description: "Chandra's own neural network (a small transformer trained on its graded reasoning) that predicts which reasoning strategy will solve a problem. Modes: status (numbers so far), train (train and evaluate a new model, minutes, in the background), ab (live test against the bandit on the same seeds; adopts the model only if it wins).",
    parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['status', 'train', 'ab'] } } },
    risk: 'safe',
    execute: async ({ args } = {}) => {
      const mode = args?.mode || 'status';
      if (mode === 'train') return trainTransformer({ trigger: 'agent' });
      if (mode === 'ab') return abTest({});
      return getTransformerStatus();
    },
  };
}

export function installChandraTransformerRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  const base = '/api/intelligence/chandra-transformer';
  app.get(base, route((req, res) => res.json(getTransformerStatus())));
  app.post(`${base}/train`, route(async (req, res) => {
    const b = req.body || {};
    res.json(await trainTransformer({ trigger: 'api', transfer: b.transfer !== false, wait: b.wait === true, epochs: Number(b.epochs) || undefined }));
  }));
  app.post(`${base}/ab`, route(async (req, res) => {
    const b = req.body || {};
    res.json(await abTest({ perFamily: Math.min(6, Math.max(1, parseInt(b.perFamily, 10) || 3)), level: Math.min(3, Math.max(1, parseInt(b.level, 10) || 1)), baseSeed: Number.isInteger(b.baseSeed) ? b.baseSeed : undefined, wait: b.wait === true }));
  }));
  app.post(`${base}/adopt/:id`, route((req, res) => res.json(adoptRun(req.params.id, { adopted: req.body?.adopted !== false }))));
  app.get(`${base}/runs/:id`, route((req, res) => { const r = getTransformerRun(req.params.id); return r ? res.json(r) : res.status(404).json({ error: 'run not found' }); }));
}
