import test from 'node:test';
import assert from 'node:assert/strict';
import { strictMet, tierFor, standIns } from '../server/intelligence/skill-evidence.js';

test('strict check: the expected value must be the answer, not any leaf', () => {
  assert.equal(strictMet({ isPalindrome: true }, true, { text: 'aba' }), true);
  assert.equal(strictMet({ a: true, b: false }, false, {}), false, 'two answers is not an answer');
  assert.equal(strictMet({ text: 'aba', palindrome: true }, true, { text: 'aba' }), true, 'echoed input leaves do not count');
  assert.equal(strictMet({ result: 120, steps: 5 }, 120, { number: 5 }), true);
  assert.equal(strictMet({ valid: true, reason: 'ok' }, { valid: true }, {}), true);
  assert.equal(strictMet({ x: 1 }, null, {}), false, 'an example with no expectation checks nothing');
});

test('tiers: discriminating examples reach T4, constant examples are T1, a failing example is T0', () => {
  const good = [{ input: { n: 0 }, expect: 1 }, { input: { n: 5 }, expect: 120 }];
  assert.equal(tierFor(good, [{ result: 1 }, { result: 120 }], [{ result: 1 }, { result: 120 }]).tier, 'T4');
  assert.equal(tierFor(good, [{ result: 1 }, { result: 120 }], [{ result: 1 }, { result: 121 }]).tier, 'T2');
  const same = [{ input: { t: 'aba' }, expect: true }, { input: { t: 'abba' }, expect: true }];
  const t1 = tierFor(same, [{ ok: true }, { ok: true }], [{ ok: true }, { ok: true }]);
  assert.equal(t1.tier, 'T1');
  assert.ok(t1.fooled.some(n => /result: true/.test(n)));
  assert.equal(tierFor(good, [{ result: 1 }, { result: 6 }]).tier, 'T0');
  assert.equal(tierFor([{ input: {}, expect: null }], [{}]).tier, 'T0');
  // echo the input: an identity-shaped skill whose examples only echo is caught
  const echo = [{ input: { value: 3 }, expect: { value: 3 } }, { input: { value: 4 }, expect: { value: 4 } }];
  assert.equal(tierFor(echo, [{ value: 3 }, { value: 4 }]).tier, 'T1');
  assert.ok(standIns(good, [{ result: 1 }]).length >= 3);
});
