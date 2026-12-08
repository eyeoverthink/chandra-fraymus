/**
 * Eval harness routes. Suites: 'support' (the scripted support pack; system chandra | control; model stand-in | pool)
 * and 'security' (the V1–V3 regression slice). Runs start in the background (202) one at a time and are saved to
 * eval_runs with their regression gate. A 'pool' run uses the real model pool: each ticket's model time is attributed
 * through the card ledger (withOrigin via support-eval:<ticket>) and read back with jobCardSeconds. Gold scenario sets
 * are frozen under <DATA_DIR>/evals/gold the first time a (suite, seed) is used.
 */
import path from 'node:path';
import { createEvalStore, runSuite } from './runner.js';
import { securitySuite } from './security-slice.js';
import { DATA_DIR, mayRecoverAtBoot } from '../config.js';

const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
const int = (v, lo, hi, d) => Math.min(hi, Math.max(lo, parseInt(v, 10) || d));

let running = null;

/** deps (for tests): { db, store, chatPool, goldDir } */
export function installEvalRoutes(app, deps = {}) {
  let store = deps.store || null;
  const getStore = async () => {
    if (store) return store;
    const { db } = deps.db ? { db: deps.db } : await import('../db.js');
    store = createEvalStore({ db });
    if (mayRecoverAtBoot()) store.closeOrphans();
    return store;
  };
  const goldDir = deps.goldDir || path.join(DATA_DIR, 'evals', 'gold');

  async function execute({ suite, system, seed, n, model }, id) {
    const s = await getStore();
    try {
      if (suite === 'security') {
        const sec = securitySuite();
        const run = await runSuite({ suite: 'security', system: 'chandra', seed, ...sec, slices: ['kind'] });
        s.save(run, { id });
        return;
      }
      const { runSupportEval } = await import('../support/eval/suite.js');
      let chat = null, cardSecondsFor = null, wrapTicket = null;
      if (model === 'pool') {
        const { chatOllama } = await import('../commerce/shared.js');
        const ledger = await import('../intelligence/card-ledger.js');
        chat = deps.chatPool || ((messages, opts = {}) => chatOllama(messages, { ...opts, priority: opts.priority || 'goal', timeoutMs: 120_000 }));
        wrapTicket = (ticketId, fn) => ledger.withOrigin({ origin: 'api', via: `support-eval:${ticketId}` }, fn);
        cardSecondsFor = ticketId => ledger.jobCardSeconds(`support-eval:${ticketId}`);
      }
      await runSupportEval({ seed, n, system, chat, cardSecondsFor, wrapTicket, store: s, goldDir, runId: id });
    } catch (e) { console.error('[evals] run failed:', e.message); s.fail(id, e.message); }
  }

  app.get('/api/evals', route(async (_req, res) => {
    const s = await getStore();
    res.json({ suites: { support: { systems: ['chandra', 'control'], models: ['stand-in', 'pool'], defaultN: 240 }, security: { checks: securitySuite().scenarios } }, running, runs: s.list({ limit: 20 }) });
  }));
  app.get('/api/evals/runs', route(async (req, res) => res.json({ runs: (await getStore()).list({ suite: req.query.suite ? String(req.query.suite).slice(0, 40) : null, limit: int(req.query.limit, 1, 200, 20) }) })));
  app.get('/api/evals/runs/:id', route(async (req, res) => {
    const r = (await getStore()).get(req.params.id);
    if (!r) return res.status(404).json({ error: 'no such eval run' });
    res.json(r);
  }));
  app.post('/api/evals/run', route(async (req, res) => {
    const b = req.body || {};
    const suite = b.suite === 'security' ? 'security' : 'support';
    const system = b.system === 'control' ? 'control' : 'chandra';
    const model = b.model === 'pool' ? 'pool' : 'stand-in';
    const seed = int(b.seed, 1, 2 ** 31 - 1, 1), n = int(b.n, 9, 1000, 240);
    if (running) return res.status(409).json({ error: 'an eval is already running', running });
    const s = await getStore();
    const id = s.start({ suite: suite === 'support' && n !== 240 ? `support-n${n}` : suite, system: suite === 'security' ? 'chandra' : system, seed, note: suite === 'support' ? `model: ${model}` : null });
    running = { id, suite, system, model, seed, n, startedAt: Date.now() };
    execute({ suite, system, seed, n, model }, id).finally(() => { running = null; });
    res.status(202).json({ id, suite, system, model, seed, n, note: model === 'stand-in' && suite === 'support' ? 'stand-in model: measures the harness and guards, not answer quality' : null });
  }));
}
