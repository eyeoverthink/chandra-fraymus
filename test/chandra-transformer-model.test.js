import test from 'node:test';
import assert from 'node:assert/strict';
import { encode, tokenize, createModel, forward, backward, zeroGrads, createAdam, adamStep, sigmoid, serialize, deserialize } from '../server/intelligence/chandra-transformer/model.js';

test('encode keeps the end of long text and starts with the start token', () => {
  const words = Array.from({ length: 300 }, (_, i) => `w${'abcdefghij'[i % 10]}${'x'.repeat(i % 3)}`).join(' ') + ' final question';
  const ids = encode(words, 16);
  assert.equal(ids.length, 16);
  assert.equal(ids[0], 1);
  assert.deepEqual(Array.from(encode('final question', 16)).slice(1), Array.from(ids).slice(-2));
  assert.deepEqual(tokenize('Solve 12345 + x!'), ['solve', '#5', '+', 'x', '!']);
});

function lossOf(model, tokens, target) { // BCE on output 0 + squared on output 1 (exercises two heads)
  const { logits } = forward(model, tokens);
  const p = sigmoid(logits[0]);
  return -(target * Math.log(p) + (1 - target) * Math.log(1 - p)) + 0.5 * logits[1] ** 2;
}

test('backward agrees with finite differences in every tensor', () => {
  const model = createModel({ d: 8, layers: 2, heads: 2, maxLen: 12, outputs: 2, vocab: 40, seed: 7 });
  for (const v of Object.values(model.params)) for (let i = 0; i < v.length; i++) v[i] += (Math.sin(i * 12.9898 + v.length) * 0.15); // move off the init so gains/biases matter
  const tokens = Int32Array.from([1, 5, 9, 33, 5, 17, 2]);
  const target = 1;
  const { logits, cache } = forward(model, tokens);
  const dLogits = Float64Array.from([sigmoid(logits[0]) - target, logits[1]]);
  const grads = backward(model, cache, dLogits, zeroGrads(model));
  const h = 1e-5;
  for (const [name, w] of Object.entries(model.params)) {
    const idx = name === 'tok' ? [5 * 8, 9 * 8 + 3, 33 * 8 + 7] : name === 'pos' ? [0, 13, 6 * 8 + 2] : [0, Math.floor(w.length / 2), w.length - 1];
    for (const i of idx) {
      const old = w[i];
      w[i] = old + h; const lp = lossOf(model, tokens, target);
      w[i] = old - h; const lm = lossOf(model, tokens, target);
      w[i] = old;
      const num = (lp - lm) / (2 * h), ana = grads[name][i];
      const rel = Math.abs(num - ana) / Math.max(1e-6, Math.abs(num) + Math.abs(ana));
      assert.ok(rel < 1e-4 || Math.abs(num - ana) < 1e-8, `${name}[${i}] numeric ${num} vs analytic ${ana}`);
    }
  }
});

test('Adam fits a toy set and serialisation round-trips', () => {
  const model = createModel({ d: 16, layers: 1, heads: 2, maxLen: 16, outputs: 2, seed: 3 });
  const data = [['the sky is red', [1, 0]], ['the sky is blue', [0, 1]], ['grass is red', [1, 0]], ['grass is blue', [0, 1]]];
  const opt = createAdam(model, { lr: 1e-2, wd: 0 });
  let loss = Infinity;
  for (let step = 0; step < 200; step++) {
    const g = zeroGrads(model); loss = 0;
    for (const [text, y] of data) {
      const { logits, cache } = forward(model, encode(text, 16));
      const d = new Float64Array(2);
      for (let j = 0; j < 2; j++) { const p = sigmoid(logits[j]); loss -= y[j] * Math.log(p) + (1 - y[j]) * Math.log(1 - p); d[j] = (p - y[j]) / data.length; }
      backward(model, cache, d, g);
    }
    loss /= data.length * 2;
    adamStep(opt, model, g);
  }
  assert.ok(loss < 0.1, `loss ${loss}`);
  const copy = deserialize(JSON.parse(JSON.stringify(serialize(model))));
  const a = forward(model, encode('grass is blue', 16)).logits, b = forward(copy, encode('grass is blue', 16)).logits;
  for (let j = 0; j < 2; j++) assert.ok(Math.abs(a[j] - b[j]) < 1e-3);
});
