// Reasoner lessons: 24 of 25 were reverted while judged on 6 pairs with "wins − losses ≥ 2" (usually 1–2
// informative pairs). The test is now sequential with an exact sign test on the pairs where the arms differed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { signTestP, lessonVerdict } from '../server/intelligence/general-intelligence.js';

test('exact one-sided sign test', () => {
  assert.equal(signTestP(0, 0), 1);
  assert.equal(signTestP(4, 4), 1 / 16);
  assert.ok(Math.abs(signTestP(6, 7) - 8 / 128) < 1e-12);
  assert.ok(Math.abs(signTestP(5, 6) - 7 / 64) < 1e-12);
});

test('a clear gain is kept as soon as the evidence is there', () => {
  assert.deepEqual(lessonVerdict({ wins: 3, losses: 0, pairs: 5 }).done, false);   // p = .125, keep drawing
  const v = lessonVerdict({ wins: 4, losses: 0, pairs: 7 });
  assert.equal(v.status, 'kept'); assert.equal(v.p, 1 / 16);
  assert.equal(lessonVerdict({ wins: 6, losses: 1, pairs: 15 }).status, 'kept');
});

test('worse, flat or hopeless lessons are reverted, and the old 2-of-6 wins are no longer enough', () => {
  assert.equal(lessonVerdict({ wins: 0, losses: 3, pairs: 4 }).status, 'reverted');
  assert.equal(lessonVerdict({ wins: 5, losses: 3, pairs: 20 }).status, 'reverted');
  assert.equal(lessonVerdict({ wins: 1, losses: 0, pairs: 24 }).status, 'reverted');
  assert.equal(lessonVerdict({ wins: 2, losses: 0, pairs: 6 }).done, false);         // the old rule kept this
  // once even all-wins on the remaining informative pairs cannot reach p ≤ .1, stop early
  assert.equal(lessonVerdict({ wins: 1, losses: 4, pairs: 9 }).status, 'reverted');
});
