// Topic clustering and the explainable 0-100 score: deterministic, no model calls, `now` injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { topicKey, clusterSignals, scoreTopic, DEFAULT_WEIGHTS } from '../server/viral/score.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
let n = 0;
const QUERY = { reddit: 'technology', hn: 'ai models', bluesky: 'openai', youtube: 'gpt news', rss: 'feed' };
const sig = (source, title, agoMin, extra = {}) => ({
  source, topicText: QUERY[source] || 'q', title, url: `https://${source}.example/${++n}`,
  metrics: { count: 1, published: NOW - agoMin * MIN }, seenAt: NOW - agoMin * MIN, ...extra,
});

test('the same story from 3 sources, different queries and headlines, forms one topic', () => {
  const sigs = [
    sig('reddit', 'OpenAI ships GPT-6 to all users', 5),
    sig('hn', 'GPT-6 released by OpenAI today', 6),
    sig('bluesky', 'openai gpt-6 launch rolls out', 7),
  ];
  assert.equal(new Set(sigs.map(s => s.topicText)).size, 3);
  const topics = clusterSignals(sigs);
  assert.equal(topics.length, 1);
  assert.equal(topics[0].sources.size, 3);
  assert.equal(topics[0].signals.length, 3);
  assert.equal(topics[0].firstSeen, NOW - 7 * MIN);
  assert.equal(clusterSignals([...sigs].reverse())[0].key, topics[0].key); // order-independent
});

test('two different stories found by the same query form two topics', () => {
  const topics = clusterSignals([
    sig('hn', 'OpenAI ships GPT-6 to all users', 5, { topicText: 'ai models' }),
    sig('hn', 'Anthropic raises funding round at record valuation', 6, { topicText: 'ai models' }),
  ]);
  assert.equal(topics.length, 2);
});

test('unrelated headlines sharing one common word do not merge', () => {
  const topics = clusterSignals([
    sig('reddit', 'Apple unveils faster laptop chip', 5),
    sig('hn', 'Apple orchard harvest hits record yields', 6),
    sig('bluesky', 'Rust compiler gets faster linker', 7),
  ]);
  assert.equal(topics.length, 3);
});

test('store-shaped history rows (title + topicKey, no topicText) join their live topic and give the baseline', () => {
  const live = [];
  for (let i = 0; i < 8; i++) live.push(sig(['reddit', 'hn', 'bluesky'][i % 3], 'Edge AI chips beat GPUs on power', 1 + i * 3));
  const topic = clusterSignals(live)[0];
  const hist = [];
  for (let i = 0; i < 40; i++) {
    const seenAt = NOW - (31 + i * 7) * MIN;
    hist.push({ source: 'hn', topicKey: 'edge ai chips', title: 'edge ai chips beat gpus on power', url: `https://h/${i}`, metrics: {}, seenAt });
  }
  const without = scoreTopic(topic, [], undefined, { now: NOW });
  const withHist = scoreTopic(topic, hist, undefined, { now: NOW });
  assert.ok(withHist.parts.velocity < without.parts.velocity, 'history baseline lowers velocity of a topic that is not new');
  assert.ok(withHist.parts.acceleration !== without.parts.acceleration || withHist.parts.velocity !== without.parts.velocity);
  // unrelated history rows must not join
  const other = hist.map(h => ({ ...h, title: 'Tomato blight spreads in greenhouses', url: h.url + 'x' }));
  assert.deepEqual(scoreTopic(topic, other, undefined, { now: NOW }), without);
});

// A topic with `recent` signals in the last 30 min, `prev` in the 30 before that, and `base` spread evenly over the 5h before.
function topicWith({ recent, prev, base, text = 'edge ai chips beat gpus on power' }) {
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
  const one = [1, 2, 3, 4, 5, 6].map(i => sig('reddit', 'Quantum toaster hits market', i));
  const three = [sig('reddit', 'Quantum toaster hits market', 1), sig('hn', 'Quantum toaster hits market', 2), sig('bluesky', 'Quantum toaster hits market', 3)];
  const a = scoreTopic(clusterSignals(one)[0], one, undefined, { now: NOW });
  const b = scoreTopic(clusterSignals(three)[0], three, undefined, { now: NOW });
  assert.ok(b.parts.spread > a.parts.spread);
  const twoDup = [...three, sig('hn', 'Quantum toaster hits market', 4), sig('hn', 'Quantum toaster hits market', 5)];
  assert.equal(scoreTopic(clusterSignals(twoDup)[0], twoDup, undefined, { now: NOW }).parts.spread, b.parts.spread);
});

test('a topic already on 5 YouTube uploads gets a saturation penalty and loses lead', () => {
  const base = [sig('reddit', 'Quantum toaster hits market', 2), sig('hn', 'Quantum toaster hits market', 3)];
  const yt = Array.from({ length: 5 }, (_, i) => sig('youtube', 'Quantum toaster hits market', 10 + i));
  const clean = scoreTopic(clusterSignals(base)[0], base, undefined, { now: NOW });
  const sat = scoreTopic(clusterSignals([...base, ...yt])[0], [...base, ...yt], undefined, { now: NOW });
  assert.equal(clean.parts.saturation, 0);
  assert.equal(sat.parts.saturation, 1);
  assert.ok(sat.parts.lead < clean.parts.lead);
  assert.ok(sat.score < clean.score);
});

test('fit rewards topics matching the niche or triggers', () => {
  const s = [sig('reddit', 'Short form video editing gets AI boost', 2)];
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
