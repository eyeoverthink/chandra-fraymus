// Topic clustering and the explainable 0-100 score: deterministic, no model calls, `now` injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { topicKey, clusterSignals, scoreTopic, DEFAULT_WEIGHTS } from '../server/viral/score.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
let n = 0;
const sig = (source, text, agoMin, extra = {}) => ({
  source, topicText: text, title: text, url: `https://${source}.example/${++n}`,
  metrics: { count: 1, published: NOW - agoMin * MIN }, seenAt: NOW - agoMin * MIN, ...extra,
});

test('differently worded signals about one story share a topic key and cluster', () => {
  const sigs = [sig('reddit', 'OpenAI ships X', 5), sig('hn', 'X released by OpenAI', 6), sig('bluesky', 'openai x launch', 7)];
  assert.equal(topicKey(sigs[0].topicText), topicKey(sigs[1].topicText));
  assert.equal(topicKey(sigs[1].topicText), topicKey(sigs[2].topicText));
  const topics = clusterSignals(sigs);
  assert.equal(topics.length, 1);
  assert.equal(topics[0].sources.size, 3);
  assert.equal(topics[0].signals.length, 3);
  assert.equal(topics[0].firstSeen, NOW - 7 * MIN);
});

test('unrelated stories stay separate topics', () => {
  const topics = clusterSignals([sig('reddit', 'OpenAI ships X', 5), sig('hn', 'Rust compiler gets faster linker', 5)]);
  assert.equal(topics.length, 2);
});

// A topic with `recent` signals in the last 30 min, `prev` in the 30 before that, and `base` spread evenly over the 5h before.
function topicWith({ recent, prev, base, text = 'edge ai chips' }) {
  const src = ['reddit', 'hn', 'bluesky'];
  const s = [];
  for (let i = 0; i < recent; i++) s.push(sig(src[i % 3], text, 1 + (i * 28) / Math.max(recent, 1)));
  for (let i = 0; i < prev; i++) s.push(sig(src[i % 3], text, 31 + (i * 28) / Math.max(prev, 1)));
  for (let i = 0; i < base; i++) s.push(sig(src[i % 3], text, 61 + (i * 238) / Math.max(base, 1)));
  return s;
}

test('a topic whose last-30-min count doubles scores higher velocity and acceleration than a flat one', () => {
  const flat = topicWith({ recent: 4, prev: 4, base: 36 });
  const hot = topicWith({ recent: 8, prev: 4, base: 36 });
  const f = scoreTopic(clusterSignals(flat)[0], flat, undefined, { now: NOW });
  const h = scoreTopic(clusterSignals(hot)[0], hot, undefined, { now: NOW });
  assert.ok(h.parts.velocity > f.parts.velocity, `${h.parts.velocity} > ${f.parts.velocity}`);
  assert.ok(h.parts.acceleration > f.parts.acceleration);
  assert.ok(h.score > f.score);
  for (const p of Object.values(h.parts)) assert.ok(p >= 0 && p <= 1);
});

test('spread counts distinct sources, not signals', () => {
  const one = [1, 2, 3, 4, 5, 6].map(i => sig('reddit', 'quantum toaster', i));
  const three = [sig('reddit', 'quantum toaster', 1), sig('hn', 'quantum toaster', 2), sig('bluesky', 'quantum toaster', 3)];
  const a = scoreTopic(clusterSignals(one)[0], one, undefined, { now: NOW });
  const b = scoreTopic(clusterSignals(three)[0], three, undefined, { now: NOW });
  assert.ok(b.parts.spread > a.parts.spread);
  const twoDup = [...three, sig('hn', 'quantum toaster', 4), sig('hn', 'quantum toaster', 5)];
  assert.equal(scoreTopic(clusterSignals(twoDup)[0], twoDup, undefined, { now: NOW }).parts.spread, b.parts.spread);
});

test('a topic already on 5 YouTube uploads gets a saturation penalty and loses lead', () => {
  const base = [sig('reddit', 'quantum toaster', 2), sig('hn', 'quantum toaster', 3)];
  const yt = Array.from({ length: 5 }, (_, i) => sig('youtube', 'quantum toaster', 10 + i));
  const clean = scoreTopic(clusterSignals(base)[0], base, undefined, { now: NOW });
  const sat = scoreTopic(clusterSignals([...base, ...yt])[0], [...base, ...yt], undefined, { now: NOW });
  assert.equal(clean.parts.saturation, 0);
  assert.equal(sat.parts.saturation, 1);
  assert.ok(sat.parts.lead < clean.parts.lead);
  assert.ok(sat.score < clean.score);
});

test('fit rewards topics matching the niche or triggers', () => {
  const s = [sig('reddit', 'short form video editing', 2)];
  const t = clusterSignals(s)[0];
  const on = scoreTopic(t, s, undefined, { now: NOW, niche: 'short form video', triggers: [{ type: 'keyword', value: 'editing' }] });
  const off = scoreTopic(t, s, undefined, { now: NOW, niche: 'gardening', triggers: [] });
  assert.ok(on.parts.fit > off.parts.fit);
});

test('deterministic: same inputs give the same score; clamped to 0-100', () => {
  const s = topicWith({ recent: 8, prev: 4, base: 36 });
  const a = scoreTopic(clusterSignals(s)[0], s, DEFAULT_WEIGHTS, { now: NOW, niche: 'edge ai' });
  const b = scoreTopic(clusterSignals(s)[0], s, DEFAULT_WEIGHTS, { now: NOW, niche: 'edge ai' });
  assert.deepEqual(a, b);
  assert.ok(a.score >= 0 && a.score <= 100);
  const crazy = scoreTopic(clusterSignals(s)[0], s, { ...DEFAULT_WEIGHTS, velocity: 50 }, { now: NOW });
  assert.equal(crazy.score, 100);
  assert.deepEqual(DEFAULT_WEIGHTS, { velocity: 0.25, acceleration: 0.2, spread: 0.2, lead: 0.15, fit: 0.2, saturation: -0.2 });
});
