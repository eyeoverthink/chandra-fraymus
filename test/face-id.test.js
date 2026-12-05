import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { faceVerdict, consistentSet, summarise, meanSimilarity, faceReady, faceFeatures, FACE_MATCH, FACE_DIFFERENT } from '../server/media/looks/face-id.js';

// unit vectors at a chosen cosine to a base direction
const base = Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0));
const at = (c, k = 1) => Array.from({ length: 128 }, (_, i) => (i === 0 ? c : i === k ? Math.sqrt(1 - c * c) : 0));
const face = (feature, width = 200) => ({ feature, box: [0, 0, width, width] });

test('verdict bands, size and reference rules', () => {
  const refs = [base, base, base];
  assert.equal(faceVerdict(face(at(0.6)), refs).verdict, 'match');
  assert.equal(faceVerdict(face(at(0.39)), refs).verdict, 'uncertain');
  assert.equal(faceVerdict(face(at(0.2)), refs).verdict, 'different');
  assert.equal(faceVerdict(face(at(0.9), 60), refs).verdict, 'too_small'); // a 60 px face is never judged, however close
  assert.equal(faceVerdict({ feature: null, faces: 0 }, refs).verdict, 'no_face');
  assert.equal(faceVerdict(face(at(0.9)), [base]).verdict, 'no_references');
  assert.ok(FACE_DIFFERENT < FACE_MATCH);
});

test('the reference set keeps the faces that agree and drops the odd one out', () => {
  const same = [at(0.95, 1), at(0.95, 2), at(0.95, 3), at(0.95, 4)].map(f => ({ ...face(f), path: 'm' }));
  const odd = { ...face(at(0.1, 5)), path: 'odd' };
  const small = { ...face(at(0.99, 6), 50), path: 'small' };
  const kept = consistentSet([...same, odd, small]);
  assert.equal(kept.length, 4); assert.ok(!kept.includes(odd)); assert.ok(!kept.includes(small));
  assert.ok(meanSimilarity(same[0].feature, kept.slice(1).map(k => k.feature)) > FACE_MATCH);
});

test('a clip summary says which way the frames went', () => {
  assert.equal(summarise([{ verdict: 'match', score: 0.5 }, { verdict: 'too_small' }]).verdict, 'match');
  assert.equal(summarise([{ verdict: 'different', score: 0.2 }, { verdict: 'different', score: 0.3 }, { verdict: 'match', score: 0.5 }]).verdict, 'mixed'); // a clear match beside off frames: reported, not re-filmed
  assert.equal(summarise([{ verdict: 'different', score: 0.15 }, { verdict: 'too_small' }]).verdict, 'different');
  assert.equal(summarise([{ verdict: 'too_small' }, { verdict: 'no_face' }]).verdict, 'not_judged');
});

// the calibration set (F:/Claude-Work/face-id): Mara with her LoRA against six clearly different women
const CAL = 'F:/Claude-Work/face-id/closeups';
test('real model: Mara matches herself and not six different women', { skip: !faceReady().ready || !existsSync(`${CAL}/other-5.png`) }, async () => {
  const W = [0, 1, 2, 3, 4, 5].map(i => `${CAL}/with-${i}.png`), X = [0, 1, 2, 3, 4, 5].map(i => `${CAL}/other-${i}.png`);
  const res = await faceFeatures([...W, ...X]);
  const mara = res.slice(0, 6), others = res.slice(6);
  for (let i = 0; i < 6; i++) {
    const refs = mara.filter((_, j) => j !== i).map(r => r.feature);
    assert.notEqual(faceVerdict(mara[i], refs).verdict, 'different', `Mara ${i}`);
  }
  const refs = mara.map(r => r.feature);
  assert.ok(others.every(o => faceVerdict(o, refs).verdict !== 'match'), others.map(o => faceVerdict(o, refs).score).join(' '));
  // calibration: 4 of 6 fall below 0.36, two sit in the uncertain band (0.37, 0.38) — no action either way
  assert.ok(others.filter(o => faceVerdict(o, refs).verdict === 'different').length >= 4);
});
