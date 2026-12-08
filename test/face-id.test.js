import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { faceVerdict, consistentSet, summarise, meanSimilarity, faceReady, faceFeatures, FACE_MATCH, FACE_DIFFERENT, FACE_MARGIN } from '../server/media/looks/face-id.js';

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

// 2026-12-07 recalibration on 18 same-person and 36 different-person scores from the Cast's own pictures
// (F:/Claude-Work/chandra-longer-films/face-calibration.json): no different person reached 0.44; 0.42 let 2 through.
test('a match needs 0.44: the 0.43 look-alike of the hiker is no longer a match', () => {
  const refs = [base, base, base];
  assert.equal(FACE_MATCH, 0.44);
  assert.equal(faceVerdict(face(at(0.43)), refs).verdict, 'uncertain');
  assert.equal(faceVerdict(face(at(0.45)), refs).verdict, 'match');
});

test('a match that another Cast member scores almost as high is a look-alike, named', () => {
  const refs = [base, base, base];
  // the picture is 0.60 to the target; another person's references sit at an angle that scores the picture 0.58
  const pic = at(0.6);
  const otherDir = Array.from({ length: 128 }, (_, i) => (i === 0 ? 0.58 / 0.6 * 0.6 : i === 1 ? 0.58 / 0.6 * 0.8 : 0)).map((x, _, a) => x / Math.hypot(...a));
  const close = [{ name: 'Meera Kwon', refs: [otherDir, otherDir, otherDir] }];
  const v = faceVerdict(face(pic), refs, { others: close });
  assert.equal(v.verdict, 'lookalike'); assert.match(v.why, /Meera Kwon/); assert.ok(v.margin < FACE_MARGIN);
  // the same picture beside someone it does not resemble stays a match
  const far = [{ name: 'Lan Duong', refs: [at(0.0, 7), at(0.0, 7), at(0.0, 7)] }];
  assert.equal(faceVerdict(face(pic), refs, { others: far }).verdict, 'match');
  // no other people known: unchanged
  assert.equal(faceVerdict(face(pic), refs).verdict, 'match');
});

test('a clip summary counts look-alike frames and never calls them a match', () => {
  const s = summarise([{ verdict: 'lookalike', score: 0.5 }, { verdict: 'lookalike', score: 0.48 }]);
  assert.equal(s.lookalike, 2); assert.equal(s.verdict, 'lookalike');
  assert.equal(summarise([{ verdict: 'match', score: 0.5 }, { verdict: 'lookalike', score: 0.5 }]).verdict, 'mixed');
});
