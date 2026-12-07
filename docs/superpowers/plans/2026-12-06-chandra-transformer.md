# Chandra Transformer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A small transformer of Chandra's own, trained on its graded gauge items, that predicts per problem which reasoning strategy succeeds, used by the reasoner only if it beats the bandit.

**Architecture:** Pure-JS encoder transformer (`server/intelligence/chandra-transformer/`), trained in a worker thread on CPU, evaluated offline (held-out seeds, leave-one-family-out, against count baselines and a bag-of-words control), then wired into `reasoner.solve` as strategy mode `learned`.

**Tech Stack:** Node ESM, better-sqlite3, worker_threads, node:test. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-06-chandra-transformer-design.md`

## Global Constraints

- No downloads, no GPU, no paid or `:cloud` models.
- Training never runs on the main thread; one training run at a time.
- Splits are by a hash of `family:seed:level`; a held-out item is never trained on.
- Tests run on scratch data (no `CHANDRA_DATA_DIR` → test runner's throwaway folder).
- Every claim in docs carries the measured number.

## Review Focus

- No model file yet → `learned` mode must fall back to the bandit, never throw.
- A prompt longer than 160 bytes → keep its end (the question), not its start.
- A strategy the problem does not allow → never chosen even if predicted best.
- NaN in training (exploding loss) → run fails with the reason, model not saved.
- Fewer than ~200 graded items → training refuses (`too_little_data`).

---

### Task 1: Model (forward, backward, AdamW)

**Files:** Create `server/intelligence/chandra-transformer/model.js`; Test `test/chandra-transformer-model.test.js`

**Interfaces — Produces:**
- `encode(text, maxLen=160) → Int32Array` (lowercased UTF-8 bytes + 2 offset, end kept, 0 = pad, 1 = start)
- `createModel({d=48, layers=2, heads=4, maxLen=160, outputs=6, seed}) → model` (params as named Float64Arrays)
- `forward(model, tokens) → {logits: Float64Array(outputs), cache}`
- `backward(model, cache, dLogits) → grads` (same keys as params)
- `createAdam(model, {lr, wd}) ; adamStep(opt, model, grads)`
- `serialize(model) / deserialize(json)`

- [ ] Test: `encode` keeps the end of long text; finite-difference gradient check on a tiny model (d=8, 1 layer, 2 heads, maxLen=12) agrees with `backward` to relative error < 1e-4 for a sample of parameters in every tensor; 200 Adam steps fit 4 toy examples (loss falls below 0.1); serialize round-trip gives identical logits.
- [ ] Implement; run `node --test test/chandra-transformer-model.test.js` → PASS.
- [ ] Commit.

### Task 2: Data, baselines, metrics

**Files:** Create `server/intelligence/chandra-transformer/data.js`; Test `test/chandra-transformer-data.test.js`

**Interfaces — Produces:**
- `STRATEGY_INDEX` (from `reasoner.STRATEGIES`)
- `buildDataset(db) → [{text, family, seed, level, strategy, s, y, split: 'train'|'held'}]` (non-skipped rows; text = `publicView(generateTask(...)).prompt` plus examples rendered as `in → out` lines)
- `splitOf(family, seed, level) → 'train'|'held'` (sha1, 20 % held)
- `countBaselines(train) → {global(s), familyStrategy(f,s)}` with Laplace smoothing
- `createBagOfWords({dim=4096}) → {fit(rows), predict(text, s)}` (hashed word + char-trigram logistic, one weight row per strategy)
- `logLoss(p, y)`, `auc(scores, labels)`

- [ ] Test: split is deterministic and ~20 %; baselines on a fixture give expected smoothed rates; bag-of-words separates a toy set (AUC > 0.9); `auc` of perfect / reversed scores is 1 / 0.
- [ ] Implement; tests PASS; commit.

### Task 3: Training worker, evaluation, persistence

**Files:** Create `server/intelligence/chandra-transformer/train-worker.js`, `server/intelligence/chandra-transformer/service.js`; Test `test/chandra-transformer-service.test.js`

**Interfaces — Produces (service.js):**
- `trainTransformer({epochs, lr, wait}) → {started, runId} | result` — single-flight; builds dataset on main thread, trains in worker, early stop on held loss (patience 2); refuses `< 200` rows (`too_little_data`); NaN → status `failed`.
- `evaluate(model, rows) → {g2: {transformer, bow, familyStrategy, global}: {logLoss, auc}, g1: [{family, transformer, global, pass}], g1Passed, g2Passed}` — G1 folds retrain a smaller budget per left-out family inside the worker.
- `loadAdopted() → model|null`, `predictStrategies(problem) → {strategy: p}|null`
- Table `chandra_transformer_runs` (id, status, rows, held, metrics JSON, model_path, adopted, error, created_at, finished_at); weights in `data/chandra-transformer/<runId>.json`. Boot closes `running` rows behind `mayRecoverAtBoot`.

- [ ] Test (fixture DB with ~300 synthetic rows where success depends on a word in the prompt): training finishes in the worker, held log-loss < global baseline, row `completed`, weights file exists; second call while running returns the same run; 50 rows → `too_little_data`.
- [ ] Implement; tests PASS; commit.

### Task 4: Reasoner `learned` mode, A/B, tool, routes

**Files:** Modify `server/intelligence/reasoner.js` (`solve`), `server/intelligence/general-intelligence.js` (`runBenchmark` accepts `learned`), `server/fleet/tools.js` (tool `chandra_transformer`), `server/runtime.js` (routes); Test extend `test/chandra-transformer-service.test.js`

- `solve(p, {strategy:'learned'})`: predictions from `predictStrategies`; pick highest among `applicableStrategies`; no adopted model → `chooseStrategy` (bandit), result carries `router: 'bandit-fallback'`. Confidence blends stated with predicted.
- `abTest({perFamily, level, baseSeed})` in service.js: runs `auto` then `learned` on the same battery; verdict via `signTestP`; `adopt` only on no net loss and a gain in g or Brier.
- Routes: `GET /api/intelligence/chandra-transformer`, `POST …/train`, `POST …/ab`, `POST …/adopt/:runId`.
- [ ] Test: with no model, `learned` picks an applicable strategy and says `bandit-fallback`; with a stub predictor returning `search` best for a non-list problem, `search` is never chosen.
- [ ] Implement; tests PASS; commit.

### Task 5: Train on the real data, record results, document

- [ ] Run training on a copy of `data/chandra.db` (script `F:/Claude-Work/chandra-transformer/train-real.mjs`), record G1/G2 numbers.
- [ ] CLAUDE.md section + blueprint row; `npm run skills:sync`; full `npm test` passes; commit and push.
- [ ] Live A/B needs the server restarted on the new code: ask the peer session `local_bd1b1cdf…` to restart, then run `POST /api/intelligence/chandra-transformer/ab`.
