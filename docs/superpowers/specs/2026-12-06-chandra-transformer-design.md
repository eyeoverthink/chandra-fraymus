# Chandra Transformer — design

Date: 2026-12-06. Asked on the home screen: "create agents that successfully achieve AGI. Figure out how
to create a neuro-network and Chandra Transformer." Vaughn did not choose between owning the model and making
Chandra smarter; this design takes the recommended one: **a neural network of Chandra's own that learns from
Chandra's own graded work, kept only when it moves a number.**

## Intent

Everything Chandra reasons with today comes from qwen3:14b. Its gain on the gauge (raw 0.58 → 0.90) came from
scaffolding: a Thompson-sampling bandit picks one of six strategies (`direct, cot, vote, program, induce,
search`) **per family**. That bandit has two blind spots:

1. It knows nothing about a problem that is not one of the eight gauge families. Every agent `reason` call is
   family `general`, so agents get a uniform prior: a coin toss among strategies.
2. Within a family it cannot tell an easy item from a hard one.

The Chandra Transformer is a small transformer written in plain JavaScript, trained from scratch on this machine's
CPU. It reads a problem's text and predicts, for each strategy, the chance that strategy gets it right. The reasoner
uses it to choose a strategy and to state its confidence. It is Chandra's own: no download, no GPU, weights in
`data/`.

## Goals (each with the number that decides it)

- **G1, transfer to unseen problem kinds.** Leave one family out: train on seven families, predict the eighth.
  Pass = log-loss on the held-out family below the baseline the bandit actually has there (global per-strategy
  success rate), for at least 5 of 8 folds.
- **G2, per-problem prediction.** On held-out seeds from known families: AUC and log-loss better than the
  family × strategy rate (the bandit's posterior mean). Pass = log-loss lower, AUC higher.
- **G3, live.** Paired gauge run, same seeds and level: `auto` (bandit) against `learned` (router). The router
  is used by default only if it is not worse (paired sign-flip, no net loss) and better on at least one of g or
  Brier. Otherwise it stays available as a strategy mode and the bandit stays the default.
- **Honest control.** The transformer is compared with a hashed bag-of-words logistic model trained on the same
  data. If the bag of words is as good, the result says so, and the simpler model is the one used.

## Non-goals

- Replacing qwen3:14b. A CPU-trained model of this size cannot write or reason. It decides *how* Chandra reasons.
- Wiring the CTRNN into reasoning. No gauge task passes through it, and nothing measurable would change. It stays
  the nervous system it is.
- Training on GPU, downloads, Colab. All of that needs Vaughn's OK and is not needed here.

## Anti-goals

- A number measured on items the model trained on. Splits are by seed hash, and the gauge stays fresh-seeded (blueprint invariant 8).
- Claiming AGI. The result is reported against the blueprint's requirements 8 (metacognition) and 11 (transfer), nothing more.

## Approaches considered

1. **Own transformer as strategy router (chosen).** Small, trainable here in minutes, uses data that already
   exists, and every claim can be checked offline first and then live.
2. **Train a language model from scratch (FraynixGPT-style) to replace qwen.** Owning the mind. Measured cost:
   r9 at 6.6M parameters is about 2,000× too small to reason; anything useful needs GPU weeks. Not now.
3. **More adapters on qwen3:14b.** Two were trained; neither moved a number. Needs Colab and Vaughn each time.

## The design

- **Data** (`server/intelligence/chandra-transformer/data.js`): every non-skipped `capability_items` row →
  prompt regenerated with `generateTask(family, seed, level)` + `publicView` → `{text, strategy, correct}`. Split by
  a hash of `family:seed:level` into 80 % train / 20 % held-out. Only strategies `applicableStrategies` allows.
- **Tokens:** bytes after lowercasing, digits kept, at most 160 positions (the end of a long prompt is kept, since
  the question is there). Vocabulary 256 + 2.
- **Model** (`model.js`, pure, no dependencies): token + learned position embedding, d = 48, 2 layers, 4 heads,
  pre-RMSNorm, causal-free (encoder) self-attention, GELU feed-forward ×4, mean pooling, then 6 sigmoid heads, one per
  strategy. Loss = binary cross-entropy on the observed strategy's head only. Hand-written backward pass checked
  against finite differences in tests. AdamW.
- **Training** (`train.js`) runs in a worker thread (a training run must never freeze the server). Early stop on
  held-out loss. Weights + metrics → `data/chandra-transformer/model-<stamp>.json`, table `chandra_transformer_runs`.
- **Evaluation** (`evaluate.js`): G1 and G2 against the two count baselines and the bag-of-words control.
- **Use:** new strategy mode `learned` in `reasoner.solve`: choose the applicable strategy with the highest
  predicted success; when the model has not been adopted or is missing, fall back to the bandit. Confidence blends
  the stated value with the predicted rate, as the arm mean does today.
- **Agents:** fleet tool `chandra_transformer` (status | train | evaluate | ab) so any agent can retrain it and
  run the A/B. Training is single-flight. The gauge's `runBenchmark({strategy: 'learned'})` gives the paired run.
- **Routes:** `GET /api/intelligence/chandra-transformer`, `POST …/train`, `POST …/ab`.

## Left to the builder

Learning rate, epochs, and early-stop patience; the exact width if 48 is too slow on this CPU (target a training
run under 10 minutes).
