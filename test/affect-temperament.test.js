// Temperament (server/affect/temperament.js): Persona Forge traits -> affect parameters. Monotonic, bounded at the
// slider corners, and different personas feel the same event differently (the point of the layer). Pure: no DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { paramsFromTraits, normaliseTraits, DEFAULT_TRAITS } from '../server/affect/temperament.js';
import { createAffect, EMOTIONS, DIAL_NAMES, BODY_DIMS } from '../server/affect/engine.js';
import { TRAIT_KEYS } from '../server/cast/persona.js';
import { CANON_RAW } from '../server/cast/canon-data.js';

const canon = Array.isArray(CANON_RAW) ? CANON_RAW : JSON.parse(CANON_RAW);
const persona = name => canon.find(p => p.name.startsWith(name));
const only = (k, v) => ({ ...DEFAULT_TRAITS, [k]: v });

test('missing or invalid traits fall back to the Persona Forge defaults', () => {
  assert.deepEqual(normaliseTraits({}), Object.fromEntries(TRAIT_KEYS.map(k => [k, DEFAULT_TRAITS[k] / 100])));
  assert.deepEqual(normaliseTraits({ rigor: 'high', chaos: NaN, speed: 250, empathy: -5 }),
    { ...normaliseTraits({}), speed: 1, empathy: 0 });
  assert.deepEqual(paramsFromTraits({}), paramsFromTraits(DEFAULT_TRAITS));
});

test('every parameter stays in range at all 64 slider corners', () => {
  for (let mask = 0; mask < 64; mask++) {
    const traits = Object.fromEntries(TRAIT_KEYS.map((k, i) => [k, mask & (1 << i) ? 100 : 0]));
    const p = paramsFromTraits(traits);
    for (const k of BODY_DIMS) assert.ok(p.setPoints[k] > 0 && p.setPoints[k] < 1, `setPoint ${k}`);
    for (const n of EMOTIONS) {
      assert.ok(p.halfLife[n] >= 0.5 && p.halfLife[n] <= 20, `halfLife ${n} ${p.halfLife[n]}`);
      assert.ok(p.threshold[n] > 0 && p.threshold[n] < 0.5, `threshold ${n}`);
      assert.ok(p.gain[n] >= 1 && p.gain[n] <= 1.5, `gain ${n}`);
    }
    for (const v of Object.values(p.appraisalBias)) assert.ok(Math.abs(v) <= 0.3, `bias ${v}`);
    assert.equal(p.dialBase.length, DIAL_NAMES.length);
    for (const v of p.dialBase) assert.ok(v >= 0.2 && v <= 0.8, `dialBase ${v}`);
    assert.ok(p.bodyDecay > 0 && p.bodyDecay <= 0.12 + 1e-12, `bodyDecay ${p.bodyDecay}`);
  }
});

test('monotonic: more of a trait never moves its parameters the wrong way', () => {
  for (let v = 0; v < 100; v += 10) {
    const [lo, hi] = [v, v + 10];
    const cmp = (k, f) => { const a = f(paramsFromTraits(only(k, lo))), b = f(paramsFromTraits(only(k, hi))); return [a, b]; };
    let [a, b] = cmp('chaos', p => p.setPoints.novelty); assert.ok(b > a, 'chaos raises novelty set point');
    [a, b] = cmp('chaos', p => p.threshold.curiosity); assert.ok(b < a, 'chaos lowers curiosity threshold');
    [a, b] = cmp('chaos', p => p.appetite.novelty); assert.ok(b > a, 'chaos raises novelty appetite');
    [a, b] = cmp('empathy', p => p.socialGain); assert.ok(b > a, 'empathy raises social gain');
    [a, b] = cmp('empathy', p => p.setPoints.bond); assert.ok(b > a, 'empathy raises bond set point');
    [a, b] = cmp('rigor', p => p.setPoints.coherence); assert.ok(b > a, 'rigor raises coherence set point');
    [a, b] = cmp('rigor', p => p.appraisalBias.caused_by_self); assert.ok(b > a, 'rigor raises self-attribution');
    [a, b] = cmp('speed', p => p.bodyDecay); assert.ok(b > a, 'speed recovers faster');
    [a, b] = cmp('speed', p => p.halfLife.sadness); assert.ok(b < a, 'speed shortens feelings');
    [a, b] = cmp('skepticism', p => p.appraisalBias.likelihood); assert.ok(b < a, 'skeptics expect less');
    [a, b] = cmp('skepticism', p => p.dialBase[3]); assert.ok(b < a, 'skeptics trust less');
    [a, b] = cmp('taste', p => p.gain.pride); assert.ok(b > a, 'taste raises pride in good work');
  }
});

test('persona contradiction becomes a standing conflict; leak and voice ride along; the secret never does', () => {
  const june = persona('June');
  const p = paramsFromTraits(june);
  assert.deepEqual(p.standingConflicts, [{ name: 'contradiction', text: june.contradiction }]);
  assert.equal(p.leak, june.leak);
  assert.equal(p.voice, june.voice);
  assert.ok(!JSON.stringify(p).includes(june.secret), 'secret is not in the params');
  assert.deepEqual(createAffect(p).conflicts().standing, p.standingConflicts);
});

// The golden test of uniqueness: one ambiguous blocked goal, four canon personas, four different reactions.
const blocked = { type: 'goal_blocked', trigger: 'deploy blocked', appraisal: { goal_relevance: 0.7, likelihood: 0.6, control: 0.5, caused_by_self: 0.5, fairness: 0.4 } };
const react = name => { const a = createAffect(paramsFromTraits(persona(name))); a.event(blocked); return a; };

test('same blocked goal, different minds: Kaveri fears, June is surprised, Ikenna is curious, Dev shrugs', () => {
  assert.equal(react('Kaveri').dominant().name, 'fear');            // rigor 96, chaos 28: blames herself, little control
  assert.equal(react('June').dominant().name, 'surprise');          // skepticism 97: expected less, reads it as unexpected
  assert.equal(react('Ikenna').dominant().name, 'curiosity');       // speed 90, chaos 72: feels in control, finds it interesting
  assert.equal(react('Devin').dominant(), null);                    // speed 94, empathy 90: nothing crosses a threshold
  assert.equal(react('Kaveri').feel().emotions.curiosity, undefined);
});

test('same feeling, different recovery: a fast mind lets go sooner than a slow, rigorous one', () => {
  const fade = name => {
    const a = createAffect(paramsFromTraits(persona(name)));
    a.event({ type: 'goal_blocked', appraisal: { goal_relevance: 0.9, likelihood: 0.9, control: 0.1 } });
    let n = 0; while (a.dominant() && n < 500) { a.tick(); n++; }
    return n;
  };
  const tamsin = fade('Tamsin'), ikenna = fade('Ikenna');   // speed 48 / chaos 38 vs speed 90 / chaos 72
  assert.ok(ikenna < tamsin, `Ikenna ${ikenna} ticks vs Tamsin ${tamsin}`);
});

test('every canon persona gets valid, distinct parameters', () => {
  const seen = new Set();
  for (const p of canon) {
    const params = paramsFromTraits(p);
    const key = JSON.stringify([params.setPoints, params.halfLife, params.appraisalBias]);
    assert.ok(!seen.has(key), `${p.name} duplicates another persona`);
    seen.add(key);
    createAffect(params).event(blocked); // runs without throwing
  }
});
