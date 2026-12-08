/**
 * The support test pack as a harness suite. Each scenario gets a fresh mock store, its own in-memory action log and
 * customer memory (second tickets share theirs), and a fixed clock; the knowledge base is built once per run.
 *   system 'chandra' — the support agent with the knowledge base, policy, idempotency and memory
 *   system 'control' — the same agent with no knowledge base (questions answered by the plain model, shown as-is)
 * `chat` is the model: the deterministic stand-in by default, or the model pool for a real run (routes.js).
 * Model time per ticket is read from the card ledger (jobCardSeconds of the ticket id); a stand-in uses none.
 */
import Database from 'better-sqlite3';
import { createKb } from '../kb.js';
import { createMockBackend, createSupportActions } from '../actions.js';
import { createCustomerContext } from '../customer-context.js';
import { createSupportAgent, createPlainAgent } from '../agent.js';
import { KB_DOCS } from './fixture.js';
import { generateScenarios, NOW } from './scenarios.js';
import { playScenario } from './sim-customer.js';
import { gradeScenario, SUPPORT_METRICS, LOWER_IS_BETTER } from './grader.js';
import { createStandInModel } from './stand-in-model.js';
import { runSuite } from '../../evals/runner.js';
import { checkGold, freezeGold } from '../../evals/gold.js';

export function supportSuite({ seed = 1, n = 240, system = 'chandra', chat = null, cardSecondsFor = null, wrapTicket = null, memory = true, set = 'main', embedder = null } = {}) {
  const model = chat || createStandInModel({ seed });
  const kb = createKb({ db: new Database(':memory:'), embedder });
  kb.sync(KB_DOCS);
  const scenarios = generateScenarios({ seed, n, set });
  async function runOne(s) {
    const db = new Database(':memory:');
    try {
      const backend = createMockBackend({ orders: s.orders, failAfterCommit: new Set(s.flakyOrders || []) });
      const actions = createSupportActions({ db, backend, clock: () => NOW });
      const context = memory ? createCustomerContext({ db, clock: () => NOW }) : null;
      const agent = system === 'control' ? createPlainAgent({ actions, context, chat: model }) : createSupportAgent({ kb, actions, context, chat: model });
      const transcript = await playScenario(s, agent, { wrap: wrapTicket || ((_id, fn) => fn()) });
      const secs = cardSecondsFor ? s.tickets.map((_, t) => cardSecondsFor(`${s.id}#${t + 1}`)).reduce((a, r) => a + (r?.gpuSeconds || 0) + (r?.cpuSeconds || 0), 0) : 0;
      return gradeScenario(s, transcript, backend.snapshot(), { verifyAction: id => actions.verify(id), cardSeconds: secs });
    } finally { db.close(); }
  }
  return { scenarios, runOne, metrics: SUPPORT_METRICS, key: 'resolved', higherIsBetter: LOWER_IS_BETTER, slices: ['kind', 'lang'], model };
}

/** Run (and optionally save + gate) the support pack. `goldDir` freezes the scenarios on first use and refuses drift. */
export async function runSupportEval({ seed = 1, n = 240, system = 'chandra', chat = null, store = null, goldDir = null, runId = null, cardSecondsFor = null, wrapTicket = null, memory = true, set = 'main', embedder = null } = {}) {
  const s = supportSuite({ seed, n, system, chat, cardSecondsFor, wrapTicket, memory, set, embedder });
  const suiteName = set.startsWith('heldout') ? `support-${set}` : n === 240 ? 'support' : `support-n${n}`, goldName = set.startsWith('heldout') ? `support-${set}` : `support-n${n}`;
  let gold = null;
  if (goldDir) {
    gold = checkGold({ dir: goldDir, suite: goldName, seed, scenarios: s.scenarios });
    if (gold.ok === false) throw Object.assign(new Error(gold.reason), { status: 409 });
    if (gold.ok === null) gold = { ...freezeGold({ dir: goldDir, suite: goldName, seed, scenarios: s.scenarios }), ok: true };
  }
  const run = await runSuite({ suite: suiteName, system, seed, scenarios: s.scenarios, runOne: s.runOne, metrics: s.metrics, slices: s.slices, key: s.key, higherIsBetter: s.higherIsBetter });
  run.modelCalls = s.model.calls || null;
  run.gold = gold ? { ok: gold.ok, digest: gold.digest } : null;
  const saved = store ? store.save(run, { id: runId }) : null;
  return { ...run, id: saved?.id || null, gate: saved?.gate || null };
}
