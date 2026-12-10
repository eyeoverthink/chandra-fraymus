// Affect engine (server/affect/engine.js): the parts kept from Vaughn's Java EmotionEngine behave as it did, and the
// seven defects measured on 2026-12-10 (F:\Claude-Work\persona-emotion-re\REPORT.md, D1–D7) stay fixed. Pure: no DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createAffect, DEFAULT_PARAMS, DIAL_NAMES, EMOTIONS, BODY_DIMS, EVENT_TYPES, markerHash, tagMarker, recallMarker,
} from '../server/affect/engine.js';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} expected ${b}±${eps}, got ${a}`);
const withEmotions = (emotions, extra = {}) => {
  const s = createAffect().state();
  s.emotions = Object.fromEntries(Object.entries(emotions).map(([n, i]) => [n, { intensity: i, trigger: 't' }]));
  return createAffect(DEFAULT_PARAMS, { ...s, ...extra });
};

test('dials at rest equal the Java base values', () => {
  assert.deepEqual(Object.values(createAffect().dials()), [0.5, 0.5, 0.3, 0.5, 0.5, 0.5, 0.5]);
  assert.deepEqual(Object.keys(createAffect().dials()), DIAL_NAMES);
});

test('the Java dial table: one emotion at intensity 0.5 moves the same dials by the same amounts', () => {
  const expect = { // Java EmotionEngine.modulateBehavior, per unit intensity
    fear: { risk_budget: -0.4, focus: 0.3, trust_weight: -0.2 },
    anger: { risk_budget: 0.2, focus: 0.4, patience: -0.3 },
    sadness: { save_frequency: 0.5, exploration_rate: -0.3, patience: 0.2 },
    joy: { trust_weight: 0.3, exploration_rate: 0.2, learning_rate: 0.2 },
    pride: { trust_weight: 0.2, learning_rate: 0.3 },
    curiosity: { exploration_rate: 0.5, risk_budget: 0.2, patience: 0.1 },
    surprise: { focus: 0.3, exploration_rate: 0.2 },
  };
  const base = createAffect().dials();
  for (const [emotion, moves] of Object.entries(expect)) {
    const d = withEmotions({ [emotion]: 0.5 }).dials();
    for (const name of DIAL_NAMES) near(d[name], base[name] + 0.5 * (moves[name] ?? 0), 1e-9, `${emotion}/${name}`);
  }
});

test('conflict pairs match the Java engine; the persona contradiction is always carried', () => {
  assert.deepEqual(withEmotions({ fear: 0.4, curiosity: 0.3 }).conflicts().active, ['fear-curiosity']);
  assert.deepEqual(withEmotions({ anger: 0.4, sadness: 0.3 }).conflicts().active, ['anger-sadness']);
  const guilt = withEmotions({ joy: 0.4 }, { social: { emotion: 'guilt', intensity: 0.3, empathyRead: 0 } });
  assert.deepEqual(guilt.conflicts().active, ['joy-guilt']);
  const a = createAffect({ standingConflicts: [{ name: 'contradiction', text: 'Builds for speed, thinks slowly.' }] });
  assert.deepEqual(a.conflicts(), { active: [], standing: [{ name: 'contradiction', text: 'Builds for speed, thinks slowly.' }] });
});

test('D1: a good, self-caused event gives joy and pride and no fear (Java gave fear 0.28)', () => {
  const a = createAffect();
  const r = a.event({ type: 'goal_progress', trigger: 'shipped', appraisal: { goal_relevance: 0.8, likelihood: 0.9, caused_by_self: 0.9 } });
  assert.ok(r.added.joy >= 0.3, `joy ${r.added.joy}`);
  assert.ok(r.added.pride >= 0.3, `pride ${r.added.pride}`);
  assert.equal(r.added.fear, undefined);
  assert.equal(a.dominant().name, 'joy');
});

test('D1: a blocked goal the agent cannot control still gives fear', () => {
  const r = createAffect().event({ type: 'goal_blocked', appraisal: { goal_relevance: 0.7, likelihood: 0.8, control: 0.2 } });
  assert.ok(r.added.fear >= 0.3, `fear ${r.added.fear}`);
  assert.equal(r.added.joy, undefined);
});

test('D1: an unfair loss caused by someone else, which the agent could act on, gives anger first', () => {
  const r = createAffect().event({ type: 'loss', appraisal: { goal_relevance: 0.9, control: 0.7, caused_by_self: 0.1, fairness: 0.1 } });
  const top = Object.entries(r.added).sort((x, y) => y[1] - x[1])[0][0];
  assert.equal(top, 'anger');
});

test('D1: a neutral event (desirability 0) makes no fear, anger, sadness, joy or pride', () => {
  const r = createAffect().event({ type: 'something_else', appraisal: { goal_relevance: 0.7 } });
  for (const n of ['fear', 'anger', 'sadness', 'joy', 'pride']) assert.equal(r.added[n], undefined, n);
});

test('D2: a bond surplus feels good, a bond loss feels bad', () => {
  const up = createAffect(); up.perturb('bond', 0.2); up.tick(0); up.event({ type: 'x', appraisal: { goal_relevance: 0 } });
  const down = createAffect(); down.event({ type: 'disconnect', appraisal: { goal_relevance: 0 } });
  assert.ok(up.feel().valence > 0, `bond up valence ${up.feel().valence}`);
  assert.ok(down.feel().valence < 0, `bond down valence ${down.feel().valence}`);
});

test('D2: novelty appetite turns new input from unsettling to pleasant', () => {
  const ev = { type: 'novel_input', appraisal: { goal_relevance: 0.7, likelihood: 0.1, novelty: 0.9, control: 0.8 } };
  const wary = createAffect({ appetite: { novelty: 0 } }).event(ev).after.valence;
  const eager = createAffect({ appetite: { novelty: 1 } }).event(ev).after.valence;
  assert.ok(wary < -0.2, `wary ${wary}`);
  assert.ok(eager >= 0, `eager ${eager}`);
});

test('D4: each emotion halves on its own half-life and keeps its own trigger', () => {
  const a = createAffect({ halfLife: { fear: 8, surprise: 2 } });
  a.event({ type: 'goal_blocked', trigger: 'blocked deploy', appraisal: { goal_relevance: 0.9, likelihood: 0.9, control: 0.1, novelty: 0 } });
  a.event({ type: 'x', trigger: 'odd log line', appraisal: { goal_relevance: 0, novelty: 1, likelihood: 0 } });
  const f0 = a.feel().emotions.fear.intensity, s0 = a.feel().emotions.surprise.intensity;
  a.tick(2);
  near(a.feel().emotions.surprise.intensity / s0, 0.5, 0.001, 'surprise after its half-life');
  near(a.feel().emotions.fear.intensity / f0, Math.pow(0.5, 2 / 8), 0.001, 'fear after 2 of its 8');
  assert.equal(a.feel().emotions.fear.trigger, 'blocked deploy');
  assert.equal(a.feel().emotions.surprise.trigger, 'odd log line');
});

test('D4: emotions fade out entirely and the body returns to its set points', () => {
  const a = createAffect();
  a.event({ type: 'loss', appraisal: { goal_relevance: 0.9, control: 0.2, likelihood: 0.9 } });
  a.tick(300);
  assert.equal(a.dominant(), null);
  for (const k of BODY_DIMS) near(a.state().body[k], DEFAULT_PARAMS.setPoints[k], 1e-3, k);
  near(a.feel().valence, 0, 1e-3, 'valence back to calm');
});

test('D3: state() round-trips exactly, including active emotions, and the restored engine evolves identically', () => {
  const a = createAffect();
  a.event({ type: 'goal_blocked', trigger: 'x', appraisal: { goal_relevance: 0.8, control: 0.2, likelihood: 0.8 }, userValence: -0.6, bondDelta: -0.2 });
  a.tick(3);
  const b = createAffect(DEFAULT_PARAMS, JSON.parse(JSON.stringify(a.state())));
  assert.deepEqual(b.state(), a.state());
  assert.ok(Object.keys(b.feel().emotions).length > 0, 'emotions survive a save');
  a.tick(5); b.tick(5);
  a.event({ type: 'goal_progress', appraisal: { goal_relevance: 0.6 } }); b.event({ type: 'goal_progress', appraisal: { goal_relevance: 0.6 } });
  assert.deepEqual(b.state(), a.state());
});

test('determinism: the same params and events give byte-identical state', () => {
  const run = () => {
    const a = createAffect({ halfLife: { joy: 3 } });
    for (const type of Object.keys(EVENT_TYPES)) { a.event({ type, appraisal: { goal_relevance: 0.6, novelty: 0.7 } }); a.tick(1); }
    return JSON.stringify(a.state());
  };
  assert.equal(run(), run());
});

test('D5: social reads change the one bond in the body; guilt, gratitude and compassion as in the Java engine', () => {
  const a = createAffect();
  a.readSocial(0, -0.2);
  near(a.state().body.bond, 0.4, 1e-9, 'bond'); assert.equal(a.feel().social.emotion, 'guilt');
  a.readSocial(0, 0.2); assert.equal(a.feel().social.emotion, 'gratitude');
  a.readSocial(-0.9, 0); assert.equal(a.feel().social.emotion, 'compassion');
  a.readSocial(0.9, 0); assert.equal(a.feel().social.emotion, 'shared_joy');
});

test('somatic markers: Java-compatible hash; recall ignores stop-words (D7)', () => {
  assert.equal(markerHash('deploy to vps'), createHash('sha256').update('deploy to vps').digest('hex').slice(0, 16));
  const a = createAffect();
  a.event({ type: 'goal_blocked', appraisal: { goal_relevance: 0.9, control: 0.1, likelihood: 0.9 } });
  const m1 = tagMarker(a, 'the deploy of the server to the vps failed', '2026-12-10T00:00:00Z');
  const m2 = tagMarker(createAffect(), 'the cat is in the hat and the dog is on the mat', '2026-12-10T00:00:00Z');
  assert.equal(m1.emotion, 'fear');
  assert.equal(recallMarker([m2, m1], 'the deploy of the server to the vps failed'), m1, 'exact hash');
  assert.equal(recallMarker([m2, m1], 'is the vps deploy safe'), m1, 'content words, not "the"/"is"');
  assert.equal(recallMarker([m2, m1], 'the and is of'), null, 'stop-words alone recall nothing');
});

// Seeded PRNG so the property test is reproducible.
const mulberry32 = seed => () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

test('invariants under 5,000 random events: bounded, finite, fixed keys, bounded log', () => {
  const rnd = mulberry32(20261210);
  const types = [...Object.keys(EVENT_TYPES), 'unknown', '', null];
  const wild = () => (rnd() < 0.1 ? [NaN, Infinity, -Infinity, 9, -9, '0.3', null][Math.floor(rnd() * 7)] : rnd() * 2 - 0.5);
  const a = createAffect();
  for (let i = 0; i < 5000; i++) {
    const appraisal = {}; for (const k of ['goal_relevance', 'likelihood', 'control', 'caused_by_self', 'fairness', 'novelty', 'desirability']) appraisal[k] = wild();
    a.event({ type: types[Math.floor(rnd() * types.length)], trigger: 'x'.repeat(Math.floor(rnd() * 600)), appraisal,
      userValence: wild(), bondDelta: rnd() < 0.3 ? wild() : undefined, body: rnd() < 0.2 ? { energy: wild(), bogus: 1 } : undefined });
    if (rnd() < 0.5) a.tick(Math.floor(rnd() * 4));
    const s = a.state(), f = a.feel(), d = a.dials();
    assert.deepEqual(Object.keys(d), DIAL_NAMES);
    for (const v of Object.values(d)) assert.ok(Number.isFinite(v) && v >= 0 && v <= 1, `dial ${v}`);
    for (const k of BODY_DIMS) assert.ok(Number.isFinite(s.body[k]) && s.body[k] >= 0 && s.body[k] <= 1, `body ${k}`);
    assert.ok(f.valence >= -1 && f.valence <= 1 && f.arousal >= 0 && f.arousal <= 1 && Math.abs(f.dopamine) <= 1);
    for (const [n, e] of Object.entries(s.emotions)) {
      assert.ok(EMOTIONS.includes(n), n);
      assert.ok(Number.isFinite(e.intensity) && e.intensity > 0 && e.intensity <= 1, `${n} ${e.intensity}`);
      assert.ok(e.trigger.length <= 300);
    }
    assert.ok(s.log.length <= 200);
    assert.deepEqual(Object.keys(s.body), BODY_DIMS, 'no new body keys from bad input');
  }
});

test('setBond swaps in another person\'s bond quietly: mood follows, no arousal, no approach', () => {
  const a = createAffect();
  a.setBond(0.95);
  assert.equal(a.state().body.bond, 0.95);
  assert.equal(a.feel().arousal, 0);
  assert.equal(a.state().velocity.bond, 0);
  assert.ok(a.feel().valence > 0, 'a warm bond feels good');
  a.setBond(0.2);
  assert.ok(a.feel().valence < 0, 'a cold bond feels bad');
  assert.equal(a.setBond(NaN), false);
});
