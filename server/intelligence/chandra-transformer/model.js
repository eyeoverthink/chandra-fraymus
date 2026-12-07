/**
 * Chandra Transformer — a small encoder transformer in plain JavaScript (no dependencies).
 *
 * Reads a problem's text and outputs one logit per reasoning strategy: the predicted chance that this
 * strategy answers the problem correctly. Every forward op has a hand-written backward pass; the test checks
 * them against finite differences.
 *
 * Layout: token + position embedding → L × [RMSNorm → multi-head self-attention → residual,
 * RMSNorm → GELU feed-forward (×4) → residual] → RMSNorm → mean over positions → linear → logits.
 * Matrices are row-major Float64Array, y = x·W with W of shape (in × out).
 */

export const VOCAB = 2048;
const EPS = 1e-6;

// ── tokens ───────────────────────────────────────────────────────────────────
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

/** Word-level tokens: lowercase words, numbers as "#<digits>", punctuation kept. */
export function tokenize(text) {
  const out = [];
  for (const m of String(text || '').toLowerCase().matchAll(/[a-z]+|\d+|[^\s\w]/g)) {
    const w = m[0];
    out.push(/^\d/.test(w) ? `#${Math.min(w.length, 6)}` : w);
  }
  return out;
}

/** Token ids: 1 = start, 2.. = hashed words. Long text keeps its END (the question is there). */
export function encode(text, maxLen = 128) {
  const words = tokenize(text);
  const keep = words.slice(Math.max(0, words.length - (maxLen - 1)));
  const ids = new Int32Array(keep.length + 1);
  ids[0] = 1;
  for (let i = 0; i < keep.length; i++) ids[i + 1] = 2 + (fnv1a(keep[i]) % (VOCAB - 2));
  return ids;
}

// ── parameters ───────────────────────────────────────────────────────────────
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function createModel({ d = 48, layers = 2, heads = 4, maxLen = 128, outputs = 6, vocab = VOCAB, seed = 1 } = {}) {
  if (d % heads) throw new Error('d must divide by heads');
  const rnd = mulberry32(seed);
  const normal = (std) => { let u = 0, v = 0; while (u === 0) u = rnd(); while (v === 0) v = rnd(); return std * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  const mat = (n, std) => { const a = new Float64Array(n); for (let i = 0; i < n; i++) a[i] = normal(std); return a; };
  const ones = (n) => new Float64Array(n).fill(1);
  const resid = 0.02 / Math.sqrt(2 * layers);
  const p = { tok: mat(vocab * d, 0.02), pos: mat(maxLen * d, 0.02) };
  for (let l = 0; l < layers; l++) {
    p[`g1_${l}`] = ones(d);
    p[`wq_${l}`] = mat(d * d, 0.02); p[`wk_${l}`] = mat(d * d, 0.02); p[`wv_${l}`] = mat(d * d, 0.02);
    p[`wo_${l}`] = mat(d * d, resid);
    p[`g2_${l}`] = ones(d);
    p[`w1_${l}`] = mat(d * 4 * d, 0.02); p[`b1_${l}`] = new Float64Array(4 * d);
    p[`w2_${l}`] = mat(4 * d * d, resid); p[`b2_${l}`] = new Float64Array(d);
  }
  p.gf = ones(d);
  p.wout = mat(d * outputs, 0.02); p.bout = new Float64Array(outputs);
  return { config: { d, layers, heads, maxLen, outputs, vocab }, params: p };
}

// ── kernels ──────────────────────────────────────────────────────────────────
function matmul(X, T, n, W, m) { // X: T×n, W: n×m → T×m
  const Y = new Float64Array(T * m);
  for (let t = 0; t < T; t++) {
    const xo = t * n, yo = t * m;
    for (let i = 0; i < n; i++) { const x = X[xo + i]; if (x === 0) continue; const wo = i * m; for (let j = 0; j < m; j++) Y[yo + j] += x * W[wo + j]; }
  }
  return Y;
}
function matmulBack(dY, X, T, n, W, m, dW) { // returns dX, accumulates dW
  const dX = new Float64Array(T * n);
  for (let t = 0; t < T; t++) {
    const xo = t * n, yo = t * m;
    for (let i = 0; i < n; i++) {
      const wo = i * m, x = X[xo + i]; let s = 0;
      for (let j = 0; j < m; j++) { const g = dY[yo + j]; s += g * W[wo + j]; dW[wo + j] += x * g; }
      dX[xo + i] = s;
    }
  }
  return dX;
}
function rmsnorm(X, T, d, g) {
  const Y = new Float64Array(T * d), R = new Float64Array(T);
  for (let t = 0; t < T; t++) {
    let s = 0; for (let i = 0; i < d; i++) s += X[t * d + i] ** 2;
    const r = Math.sqrt(s / d + EPS); R[t] = r;
    for (let i = 0; i < d; i++) Y[t * d + i] = g[i] * X[t * d + i] / r;
  }
  return { Y, R };
}
function rmsnormBack(dY, X, R, T, d, g, dg) {
  const dX = new Float64Array(T * d);
  for (let t = 0; t < T; t++) {
    const r = R[t]; let dot = 0;
    for (let i = 0; i < d; i++) { const k = t * d + i; dg[i] += dY[k] * X[k] / r; dot += g[i] * dY[k] * X[k]; }
    for (let i = 0; i < d; i++) { const k = t * d + i; dX[k] = g[i] * dY[k] / r - X[k] * dot / (d * r * r * r); }
  }
  return dX;
}
const C = Math.sqrt(2 / Math.PI);
const gelu = (u) => 0.5 * u * (1 + Math.tanh(C * (u + 0.044715 * u * u * u)));
const geluGrad = (u) => { const th = Math.tanh(C * (u + 0.044715 * u * u * u)); return 0.5 * (1 + th) + 0.5 * u * (1 - th * th) * C * (1 + 3 * 0.044715 * u * u); };

// ── forward / backward ───────────────────────────────────────────────────────
export function forward(model, tokens) {
  const { d, layers, heads, outputs } = model.config, p = model.params;
  const T = Math.min(tokens.length, model.config.maxLen), dh = d / heads, scale = 1 / Math.sqrt(dh);
  let x = new Float64Array(T * d);
  for (let t = 0; t < T; t++) for (let i = 0; i < d; i++) x[t * d + i] = p.tok[tokens[t] * d + i] + p.pos[t * d + i];
  const cache = { T, tokens, L: [] };
  for (let l = 0; l < layers; l++) {
    const c = { x0: x };
    const n1 = rmsnorm(x, T, d, p[`g1_${l}`]); c.n1 = n1;
    const q = matmul(n1.Y, T, d, p[`wq_${l}`], d), k = matmul(n1.Y, T, d, p[`wk_${l}`], d), v = matmul(n1.Y, T, d, p[`wv_${l}`], d);
    const att = new Float64Array(heads * T * T), o = new Float64Array(T * d);
    for (let h = 0; h < heads; h++) {
      const ho = h * dh;
      for (let t = 0; t < T; t++) {
        const row = h * T * T + t * T; let mx = -Infinity;
        for (let s = 0; s < T; s++) { let dot = 0; for (let i = 0; i < dh; i++) dot += q[t * d + ho + i] * k[s * d + ho + i]; att[row + s] = dot * scale; if (att[row + s] > mx) mx = att[row + s]; }
        let z = 0; for (let s = 0; s < T; s++) { att[row + s] = Math.exp(att[row + s] - mx); z += att[row + s]; }
        for (let s = 0; s < T; s++) { att[row + s] /= z; const a = att[row + s]; for (let i = 0; i < dh; i++) o[t * d + ho + i] += a * v[s * d + ho + i]; }
      }
    }
    Object.assign(c, { q, k, v, att, o });
    const ao = matmul(o, T, d, p[`wo_${l}`], d);
    const x1 = new Float64Array(T * d); for (let i = 0; i < x1.length; i++) x1[i] = x[i] + ao[i];
    c.x1 = x1;
    const n2 = rmsnorm(x1, T, d, p[`g2_${l}`]); c.n2 = n2;
    const u = matmul(n2.Y, T, d, p[`w1_${l}`], 4 * d); const b1 = p[`b1_${l}`];
    for (let t = 0; t < T; t++) for (let j = 0; j < 4 * d; j++) u[t * 4 * d + j] += b1[j];
    const a = new Float64Array(u.length); for (let i = 0; i < u.length; i++) a[i] = gelu(u[i]);
    Object.assign(c, { u, a });
    const f = matmul(a, T, 4 * d, p[`w2_${l}`], d); const b2 = p[`b2_${l}`];
    const x2 = new Float64Array(T * d); for (let t = 0; t < T; t++) for (let i = 0; i < d; i++) x2[t * d + i] = x1[t * d + i] + f[t * d + i] + b2[i];
    cache.L.push(c); x = x2;
  }
  const nf = rmsnorm(x, T, d, p.gf); cache.xf = x; cache.nf = nf;
  const pooled = new Float64Array(d); for (let t = 0; t < T; t++) for (let i = 0; i < d; i++) pooled[i] += nf.Y[t * d + i] / T;
  cache.pooled = pooled;
  const logits = matmul(pooled, 1, d, p.wout, outputs); for (let j = 0; j < outputs; j++) logits[j] += p.bout[j];
  return { logits, cache };
}

export function zeroGrads(model) { const g = {}; for (const [k, v] of Object.entries(model.params)) g[k] = new Float64Array(v.length); return g; }

/** Accumulates into grads (create with zeroGrads). dLogits: Float64Array(outputs). */
export function backward(model, cache, dLogits, grads = zeroGrads(model)) {
  const { d, layers, heads, outputs } = model.config, p = model.params, T = cache.T, dh = d / heads, scale = 1 / Math.sqrt(dh);
  for (let j = 0; j < outputs; j++) grads.bout[j] += dLogits[j];
  const dPooled = matmulBack(dLogits, cache.pooled, 1, d, p.wout, outputs, grads.wout);
  const dnf = new Float64Array(T * d); for (let t = 0; t < T; t++) for (let i = 0; i < d; i++) dnf[t * d + i] = dPooled[i] / T;
  let dx = rmsnormBack(dnf, cache.xf, cache.nf.R, T, d, p.gf, grads.gf);
  for (let l = layers - 1; l >= 0; l--) {
    const c = cache.L[l];
    // feed-forward: x2 = x1 + a·W2 + b2
    const db2 = grads[`b2_${l}`]; for (let t = 0; t < T; t++) for (let i = 0; i < d; i++) db2[i] += dx[t * d + i];
    const da = matmulBack(dx, c.a, T, 4 * d, p[`w2_${l}`], d, grads[`w2_${l}`]);
    const du = new Float64Array(da.length); for (let i = 0; i < du.length; i++) du[i] = da[i] * geluGrad(c.u[i]);
    const db1 = grads[`b1_${l}`]; for (let t = 0; t < T; t++) for (let j = 0; j < 4 * d; j++) db1[j] += du[t * 4 * d + j];
    const dn2 = matmulBack(du, c.n2.Y, T, d, p[`w1_${l}`], 4 * d, grads[`w1_${l}`]);
    const dx1 = rmsnormBack(dn2, c.x1, c.n2.R, T, d, p[`g2_${l}`], grads[`g2_${l}`]);
    for (let i = 0; i < dx1.length; i++) dx1[i] += dx[i];
    // attention: x1 = x0 + o·Wo
    const dO = matmulBack(dx1, c.o, T, d, p[`wo_${l}`], d, grads[`wo_${l}`]);
    const dq = new Float64Array(T * d), dk = new Float64Array(T * d), dv = new Float64Array(T * d), da2 = new Float64Array(T);
    for (let h = 0; h < heads; h++) {
      const ho = h * dh;
      for (let t = 0; t < T; t++) {
        const row = h * T * T + t * T; let sum = 0;
        for (let s = 0; s < T; s++) {
          const a = c.att[row + s]; let g = 0;
          for (let i = 0; i < dh; i++) { g += dO[t * d + ho + i] * c.v[s * d + ho + i]; dv[s * d + ho + i] += a * dO[t * d + ho + i]; }
          da2[s] = g; sum += a * g;
        }
        for (let s = 0; s < T; s++) {
          const ds = c.att[row + s] * (da2[s] - sum) * scale;
          if (ds === 0) continue;
          for (let i = 0; i < dh; i++) { dq[t * d + ho + i] += ds * c.k[s * d + ho + i]; dk[s * d + ho + i] += ds * c.q[t * d + ho + i]; }
        }
      }
    }
    const dn1 = matmulBack(dq, c.n1.Y, T, d, p[`wq_${l}`], d, grads[`wq_${l}`]);
    const dn1k = matmulBack(dk, c.n1.Y, T, d, p[`wk_${l}`], d, grads[`wk_${l}`]);
    const dn1v = matmulBack(dv, c.n1.Y, T, d, p[`wv_${l}`], d, grads[`wv_${l}`]);
    for (let i = 0; i < dn1.length; i++) dn1[i] += dn1k[i] + dn1v[i];
    const dx0 = rmsnormBack(dn1, c.x0, c.n1.R, T, d, p[`g1_${l}`], grads[`g1_${l}`]);
    for (let i = 0; i < dx0.length; i++) dx0[i] += dx1[i];
    dx = dx0;
  }
  for (let t = 0; t < T; t++) {
    const tok = cache.tokens[t];
    for (let i = 0; i < d; i++) { grads.tok[tok * d + i] += dx[t * d + i]; grads.pos[t * d + i] += dx[t * d + i]; }
  }
  return grads;
}

// ── optimiser ────────────────────────────────────────────────────────────────
export function createAdam(model, { lr = 3e-3, wd = 0.01, b1 = 0.9, b2 = 0.999 } = {}) {
  const m = zeroGrads(model), v = zeroGrads(model);
  return { lr, wd, b1, b2, m, v, step: 0 };
}

/** grads are averaged by the caller. Weight decay skips gains and biases. Returns the gradient norm. */
export function adamStep(opt, model, grads, { clip = 1 } = {}) {
  let sq = 0; for (const g of Object.values(grads)) for (let i = 0; i < g.length; i++) sq += g[i] * g[i];
  const norm = Math.sqrt(sq), f = norm > clip ? clip / norm : 1;
  opt.step++;
  const c1 = 1 - opt.b1 ** opt.step, c2 = 1 - opt.b2 ** opt.step;
  for (const [k, w] of Object.entries(model.params)) {
    const g = grads[k], m = opt.m[k], v = opt.v[k], decay = /^(g|b)/.test(k) ? 0 : opt.wd;
    for (let i = 0; i < w.length; i++) {
      const gi = g[i] * f;
      m[i] = opt.b1 * m[i] + (1 - opt.b1) * gi; v[i] = opt.b2 * v[i] + (1 - opt.b2) * gi * gi;
      w[i] -= opt.lr * ((m[i] / c1) / (Math.sqrt(v[i] / c2) + 1e-8) + decay * w[i]);
    }
  }
  return norm;
}

// ── helpers ──────────────────────────────────────────────────────────────────
export const sigmoid = (z) => 1 / (1 + Math.exp(-z));

/** Probability per output. */
export function predict(model, text) {
  const { logits } = forward(model, encode(text, model.config.maxLen));
  return Array.from(logits, sigmoid);
}

export function serialize(model, meta = {}) {
  const params = {};
  for (const [k, v] of Object.entries(model.params)) params[k] = Array.from(v, (x) => Math.round(x * 1e7) / 1e7);
  return { kind: 'chandra-transformer', version: 1, config: model.config, meta, params };
}
export function deserialize(json) {
  if (!json || json.kind !== 'chandra-transformer') throw new Error('not a Chandra Transformer file');
  const params = {};
  for (const [k, v] of Object.entries(json.params)) params[k] = Float64Array.from(v);
  return { config: json.config, params, meta: json.meta || {} };
}
export function paramCount(model) { return Object.values(model.params).reduce((s, v) => s + v.length, 0); }
