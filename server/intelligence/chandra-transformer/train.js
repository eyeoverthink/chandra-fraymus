/**
 * Training loop and evaluation for the Chandra Transformer. Pure (no database): runs in a worker thread.
 */
import { createModel, forward, backward, zeroGrads, createAdam, adamStep, encode, sigmoid } from './model.js';
import { countBaselines, createBagOfWords, scoreSet } from './data.js';

/** Validation rows for early stopping: a hash slice (not the oldest rows — the gauge changed over time). */
export function splitValid(rows, share = 0.1) {
  const fit = [], valid = [];
  for (const r of rows) {
    let h = 0x811c9dc5; const k = `${r.family}:${r.seed}:${r.level}:valid`;
    for (let i = 0; i < k.length; i++) { h ^= k.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    ((h >>> 0) / 2 ** 32 < share ? valid : fit).push(r);
  }
  return { fit, valid };
}

export const DEFAULTS = { d: 32, layers: 2, heads: 4, maxLen: 128, epochs: 8, lr: 2e-3, wd: 0.01, batch: 16, patience: 2, seed: 1 };

/** Mean binary cross-entropy of the observed strategy's head over rows, plus each row's probability. */
export function lossOn(model, rows, encoded) {
  const ps = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) ps[i] = sigmoid(forward(model, encoded[i]).logits[rows[i].s]);
  return ps;
}

/**
 * Train on `train`, early-stop on `valid` loss. Returns { model, epochs: [{epoch, trainLoss, validLoss}], stoppedAt }.
 * Throws on a non-finite loss (the model is not returned).
 */
export function trainModel(train, valid, options = {}, onEpoch = () => {}) {
  const o = { ...DEFAULTS, ...options };
  if (!train.length) throw new Error('no training rows');
  let model = createModel({ d: o.d, layers: o.layers, heads: o.heads, maxLen: o.maxLen, outputs: 6, seed: o.seed });
  const opt = createAdam(model, { lr: o.lr, wd: o.wd });
  const encT = train.map(r => encode(r.text, o.maxLen)), encV = valid.map(r => encode(r.text, o.maxLen));
  let a = o.seed >>> 0; const rnd = () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 2 ** 32; };
  const order = train.map((_, i) => i);
  const history = []; let best = Infinity, bestParams = null, bad = 0, stoppedAt = o.epochs;
  for (let epoch = 1; epoch <= o.epochs; epoch++) {
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    let sum = 0;
    for (let b = 0; b < order.length; b += o.batch) {
      const idx = order.slice(b, b + o.batch), g = zeroGrads(model);
      for (const k of idx) {
        const r = train[k], { logits, cache } = forward(model, encT[k]);
        const p = sigmoid(logits[r.s]);
        sum -= r.y ? Math.log(Math.max(p, 1e-9)) : Math.log(Math.max(1 - p, 1e-9));
        const d = new Float64Array(6); d[r.s] = (p - r.y) / idx.length;
        backward(model, cache, d, g);
      }
      adamStep(opt, model, g);
    }
    const trainLoss = sum / train.length;
    if (!Number.isFinite(trainLoss)) throw new Error(`training diverged at epoch ${epoch} (loss ${trainLoss})`);
    const validLoss = valid.length ? scoreSet(lossOn(model, valid, encV), valid.map(r => r.y)).logLoss : trainLoss;
    history.push({ epoch, trainLoss, validLoss });
    onEpoch(history.at(-1));
    if (validLoss < best - 1e-4) { best = validLoss; bestParams = Object.fromEntries(Object.entries(model.params).map(([k, v]) => [k, Float64Array.from(v)])); bad = 0; }
    else if (++bad >= o.patience) { stoppedAt = epoch; break; }
  }
  if (bestParams) model = { ...model, params: bestParams };
  return { model, epochs: history, stoppedAt, options: o };
}

/**
 * G2: held-out seeds of known families. The transformer against the bandit's family × strategy rate,
 * the global strategy rate, and the bag-of-words control. Validation for early stopping is a slice of train.
 */
export function evaluateHeldOut(rows, options = {}, onEpoch) {
  const train = rows.filter(r => r.split === 'train'), held = rows.filter(r => r.split === 'held');
  const { fit, valid } = splitValid(train);
  const t = trainModel(fit, valid, options, onEpoch);
  const ys = held.map(r => r.y), b = countBaselines(train), bow = createBagOfWords().fit(train);
  const enc = held.map(r => encode(r.text, t.options.maxLen));
  const result = {
    n: { train: train.length, held: held.length },
    transformer: scoreSet(lossOn(t.model, held, enc), ys),
    familyStrategy: scoreSet(held.map(r => b.familyStrategy(r.family, r.s)), ys),
    global: scoreSet(held.map(r => b.global(r.s)), ys),
    bagOfWords: scoreSet(held.map(r => bow.predict(r.text, r.s)), ys),
    epochs: t.epochs,
  };
  result.passed = result.transformer.logLoss < result.familyStrategy.logLoss && (result.transformer.auc ?? 0) > (result.familyStrategy.auc ?? 1);
  result.beatsBagOfWords = result.transformer.logLoss < result.bagOfWords.logLoss;
  return { result, model: t.model, options: t.options };
}

/**
 * G1: leave one family out. Train on the other families, score on all items of the left-out one. The bandit
 * knows nothing about a new family; the stricter baseline used here is the global per-strategy rate.
 */
export function evaluateTransfer(rows, options = {}, onFold = () => {}) {
  const families = [...new Set(rows.map(r => r.family))].sort();
  const folds = [];
  for (const fam of families) {
    const out = rows.filter(r => r.family === fam), inn = rows.filter(r => r.family !== fam);
    const { fit, valid } = splitValid(inn);
    const t = trainModel(fit, valid, { ...options, epochs: options.foldEpochs ?? 4 });
    const ys = out.map(r => r.y), b = countBaselines(inn), bow = createBagOfWords().fit(inn);
    const fold = {
      family: fam, n: out.length,
      transformer: scoreSet(lossOn(t.model, out, out.map(r => encode(r.text, t.options.maxLen))), ys),
      global: scoreSet(out.map(r => b.global(r.s)), ys),
      bagOfWords: scoreSet(out.map(r => bow.predict(r.text, r.s)), ys),
    };
    fold.pass = fold.transformer.logLoss < fold.global.logLoss;
    folds.push(fold); onFold(fold);
  }
  const passes = folds.filter(f => f.pass).length;
  return { folds, passes, passed: passes >= 5 };
}
