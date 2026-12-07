/**
 * Training data, baselines and metrics for the Chandra Transformer. Pure: no database import, so the
 * training worker can load it. The service passes the database and the reasoner's applicability rule in.
 */
import { createHash } from 'node:crypto';
import { tokenize } from './model.js';

/** Same order as reasoner.STRATEGIES (a test asserts it). One output head each. */
export const STRATEGIES = ['direct', 'cot', 'vote', 'program', 'induce', 'search'];
export const STRATEGY_INDEX = Object.fromEntries(STRATEGIES.map((s, i) => [s, i]));
export const HELD_SHARE = 0.2;

export function splitOf(family, seed, level) {
  const h = createHash('sha1').update(`${family}:${seed}:${level}`).digest();
  return h.readUInt32BE(0) / 2 ** 32 < HELD_SHARE ? 'held' : 'train';
}

/**
 * Every graded, non-skipped gauge item → {text, family, seed, level, strategy, s, y, allowed, split}.
 * gen(family, seed, level) returns the public problem; applicable(problem) the strategies it allows.
 */
export function buildDataset(db, { gen, applicable }) {
  const rows = db.prepare(`SELECT family, seed, level, strategy, correct FROM capability_items
    WHERE skipped = 0 AND correct IS NOT NULL AND strategy IS NOT NULL ORDER BY id`).all();
  const cache = new Map(), out = [];
  for (const r of rows) {
    if (!(r.strategy in STRATEGY_INDEX)) continue;
    const key = `${r.family}:${r.seed}:${r.level}`;
    let prob = cache.get(key);
    if (!prob) {
      try { const p = gen(r.family, r.seed, r.level); prob = { text: p.prompt, allowed: applicable(p).map(s => STRATEGY_INDEX[s]) }; }
      catch { prob = null; }
      cache.set(key, prob);
    }
    if (!prob) continue;
    out.push({ text: prob.text, family: r.family, seed: r.seed, level: r.level, strategy: r.strategy, s: STRATEGY_INDEX[r.strategy], y: r.correct ? 1 : 0, allowed: prob.allowed, split: splitOf(r.family, r.seed, r.level) });
  }
  return out;
}

// ── baselines ────────────────────────────────────────────────────────────────
/** The bandit's knowledge: success rate per strategy overall, and per family × strategy (Laplace smoothed). */
export function countBaselines(train) {
  const g = new Map(), fs = new Map();
  const add = (m, k, y) => { const c = m.get(k) || [0, 0]; c[0] += y; c[1]++; m.set(k, c); };
  for (const r of train) { add(g, r.s, r.y); add(fs, `${r.family}:${r.s}`, r.y); }
  const rate = (c) => (c ? (c[0] + 1) / (c[1] + 2) : 0.5);
  return { global: (s) => rate(g.get(s)), familyStrategy: (f, s) => rate(fs.get(`${f}:${s}`)) };
}

/** Hashed bag of words + character trigrams, one logistic model per strategy. The honest control. */
export function createBagOfWords({ dim = 4096, epochs = 8, lr = 0.1, l2 = 1e-4 } = {}) {
  const W = STRATEGIES.map(() => new Float64Array(dim)), B = new Float64Array(STRATEGIES.length);
  const hash = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h % dim; };
  const featCache = new Map();
  function features(text) {
    let f = featCache.get(text); if (f) return f;
    const set = new Set();
    for (const w of tokenize(text)) { set.add(hash(`w:${w}`)); if (w.length >= 3 && !w.startsWith('#')) for (let i = 0; i + 3 <= w.length; i++) set.add(hash(`c:${w.slice(i, i + 3)}`)); }
    f = Int32Array.from(set); featCache.set(text, f); return f;
  }
  const score = (f, s) => { let z = B[s]; const w = W[s]; for (const i of f) z += w[i]; return z; };
  return {
    fit(rows, seed = 1) {
      let a = seed >>> 0; const rnd = () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 2 ** 32; };
      const order = rows.map((_, i) => i);
      for (let e = 0; e < epochs; e++) {
        for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
        for (const k of order) {
          const r = rows[k], f = features(r.text), w = W[r.s];
          const p = 1 / (1 + Math.exp(-score(f, r.s))), g = p - r.y, step = lr / Math.sqrt(f.length || 1);
          for (const i of f) w[i] -= step * (g + l2 * w[i]);
          B[r.s] -= lr * 0.1 * g;
        }
      }
      return this;
    },
    predict(text, s) { return 1 / (1 + Math.exp(-score(features(text), s))); },
  };
}

// ── metrics ──────────────────────────────────────────────────────────────────
export function logLoss(ps, ys) {
  let s = 0;
  for (let i = 0; i < ps.length; i++) { const p = Math.min(1 - 1e-6, Math.max(1e-6, ps[i])); s -= ys[i] ? Math.log(p) : Math.log(1 - p); }
  return ps.length ? s / ps.length : null;
}

/** Area under the ROC curve by ranks (ties share their mean rank). null when only one class is present. */
export function auc(scores, labels) {
  const idx = scores.map((_, i) => i).sort((a, b) => scores[a] - scores[b]);
  const ranks = new Array(scores.length);
  for (let i = 0; i < idx.length;) {
    let j = i; while (j + 1 < idx.length && scores[idx[j + 1]] === scores[idx[i]]) j++;
    for (let k = i; k <= j; k++) ranks[idx[k]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  let pos = 0, sum = 0;
  for (let i = 0; i < labels.length; i++) if (labels[i]) { pos++; sum += ranks[i]; }
  const neg = labels.length - pos;
  return pos && neg ? (sum - pos * (pos + 1) / 2) / (pos * neg) : null;
}

export function scoreSet(ps, ys) { return { n: ps.length, logLoss: logLoss(ps, ys), auc: auc(ps, ys) }; }
