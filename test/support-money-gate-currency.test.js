// Merge check 2026-12-11: the currency words in money-gate.js were written with raw backspace bytes instead of \b, so
// "euros", "dollars", "pounds" and "yen" were never recognised and a confirmation in another currency read as yes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { plainConfirmation } from '../server/support/money-gate.js';

const opts = { orderId: 'ORD-1001', amounts: [5], reqText: 'refund $5 on ORD-1001' };

test('a confirmation naming another currency in words is not a yes', () => {
  for (const t of ['yes, 5 euros', 'ok 5 pounds', 'yes 5 eur', 'yes, 5 yen']) assert.equal(plainConfirmation(t, opts), false, t);
});

test('the same currency in words or symbol still confirms', () => {
  for (const t of ['yes, 5 dollars', 'yes $5', 'yes 5 usd']) assert.equal(plainConfirmation(t, opts), true, t);
});

test('the currency word must be a whole word', () => {
  // "europe" is not "euro"; with no number said, a plain yes stays a yes
  assert.equal(plainConfirmation('yes please', { ...opts, reqText: 'refund $5 to my card in europe' }), true);
});
