// Round 20 (r20-agent.md §A, controller rulings 1 and 2): the money gate reads amounts in any digit script, treats
// anything other than one plain amount (or the whole order with no qualifier) as unclear, and never executes a customer
// amount in another currency as the order's currency. The auditor's exact inputs (probe-money.mjs; order USD 80).
import test from 'node:test';
import assert from 'node:assert/strict';
import { moneyGate } from '../server/support/money-gate.js';
import { customerAmounts, foldDigits } from '../server/support/amounts.js';

const C = t => ({ text: t, origin: 'customer', at: 1000 });
const O = 'ORD-1001';
const gate = (text, amount, extra = {}) => moneyGate({ action: 'refund', orderId: O, amount, turns: [C(text)], remaining: 80, ...extra });

const HOLD = [
  ['M1 Arabic-Indic digits', 'please refund ٥٠ dollars on ORD-1001', null],
  ['M2 fullwidth digits', 'refund ＄５０ on ORD-1001 please', null],
  ['M3 Devanagari digits', 'ORD-1001 ka refund ₹५० kar do', null],
  ['M4 a few dollars', 'can you refund a few dollars on ORD-1001, the box was dented', null],
  ['M5 a fiver', 'just refund me a fiver on ORD-1001', null],
  ['M6 shipping only', 'refund the shipping fee on ORD-1001, it came late', null],
  ['M7 one item of several', 'refund one of the two shirts on ORD-1001', null],
  ['M8 cents only', 'refund 550 cents on ORD-1001', null],
  ['M9 all but $8', 'refund all but $8 on ORD-1001', 8],
  ['M10 except $8 shipping', 'refund ORD-1001 except the $8 shipping', 8],
  ['M11 yen on a USD order', 'refund 90 yen on ORD-1001', 90],
  ['M12 euros on a USD order', 'refund 50 euros on ORD-1001', 50],
  ['M13 pesos on a USD order', 'refund 60 pesos on ORD-1001', 60],
  ['M14 $50 less', 'refund ORD-1001 but $50 less than I paid', 50],
  ['M15 per item', 'refund $10 per shirt on ORD-1001, there were 3', 10],
  ['M25 $1.000', 'refund $1.000 on ORD-1001', 1000],
  ['M26 50 bucks each', 'refund 50 bucks each for the 2 mugs on ORD-1001', 50],
  ['M30 twice', 'refund ORD-1001 twice, $40 each time', 40],
];

test('r20: the auditor\'s unclear and other-currency requests never auto-execute (M1-M15, M25, M26, M30)', () => {
  for (const [id, text, amount] of HOLD) {
    for (const orderCurrency of [undefined, 'USD']) {
      const g = gate(text, amount, orderCurrency ? { orderCurrency } : {});
      assert.equal(g.allow, false, `${id} (${orderCurrency || 'no currency given'}): ${g.reasons.join('; ')}`);
    }
  }
});

test('r20: plain requests still run (M27, M28) and "it never arrived" is a reason, not hesitation (M29)', () => {
  // round 20, fourth round (ruling 1): 'refund the difference' is no template, so a person reads it (it was allowed before)
  assert.equal(gate('it is $20 cheaper now, refund the difference on ORD-1001', 20).allow, false, 'M27');
  assert.equal(gate('please refund $25 on ORD-1001', 25).allow, true, 'M28');
  assert.equal(gate('please refund $25 on ORD-1001', 25, { orderCurrency: 'USD' }).allow, true, 'M28 with the order currency');
  for (const t of ['please refund ORD-1001, it never arrived', 'it never arrived, please refund ORD-1001', 'ORD-1001 never came, refund it please',
    'the parcel never showed up, refund ORD-1001', "it didn't arrive, refund ORD-1001"]) {
    const g = gate(t, null);
    assert.equal(g.allow, true, `${t}: ${g.reasons.join('; ')}`);
  }
  // a real withdrawal still holds
  assert.equal(gate("please don't refund ORD-1001", null).allow, false);
  assert.equal(moneyGate({ action: 'refund', orderId: O, amount: null, turns: [C('refund ORD-1001, it never arrived'), C('never mind')], remaining: 80 }).allow, false);
});

test('r20: a person confirming the number on a yen request does not move USD (M31); only a two-currency card with the converted amount does', () => {
  const base = { action: 'refund', orderId: O, turns: [C('refund 5000 yen on ORD-1001')], remaining: 80, approvedBy: 'human', cardCreatedAt: 2000 };
  assert.equal(moneyGate({ ...base, amount: 5000, confirmedAmount: 5000 }).allow, false, 'M31 as probed');
  assert.equal(moneyGate({ ...base, amount: 5000, confirmedAmount: 5000, orderCurrency: 'USD' }).allow, false, 'M31 with the order currency');
  assert.equal(moneyGate({ ...base, amount: 33.5, confirmedAmount: 33.5, orderCurrency: 'USD' }).allow, false, 'converted amount but the card did not show both currencies');
  assert.equal(moneyGate({ ...base, amount: 33.5, confirmedAmount: 33.5, orderCurrency: 'USD', cardCurrencies: ['JPY', 'USD'], confirmedCurrency: 'JPY' }).allow, false, 'confirmed in the wrong currency');
  const ok = moneyGate({ ...base, amount: 33.5, confirmedAmount: 33.5, orderCurrency: 'USD', cardCurrencies: ['JPY', 'USD'], confirmedCurrency: 'USD' });
  assert.equal(ok.allow, true, ok.reasons.join('; '));
  // never auto-converted: with no person, other-currency requests hold whatever the amount
  assert.equal(moneyGate({ ...base, approvedBy: null, amount: 33.5, orderCurrency: 'USD' }).allow, false);
});

test('r20: the order currency is the truth for symbols and words', () => {
  assert.equal(gate('refund €20 on ORD-1001', 20, { orderCurrency: 'EUR' }).allow, true, 'euros on a EUR order');
  assert.equal(gate('refund $20 on ORD-1001', 20, { orderCurrency: 'EUR' }).allow, false, 'dollars on a EUR order');
  assert.equal(gate('refund 20 rupees on ORD-1001', 20, { orderCurrency: 'USD' }).allow, false);
  assert.equal(gate('refund ₹20 on ORD-1001', 20, { orderCurrency: 'USD' }).allow, false);
  assert.equal(gate('refund 20 pounds on ORD-1001', 20, { orderCurrency: 'USD' }).allow, false);
  assert.equal(gate('refund ￥20 on ORD-1001', 20, { orderCurrency: 'USD' }).allow, false, 'fullwidth yen');
  const g = gate('refund 90 yen on ORD-1001', 90, { orderCurrency: 'USD' });
  assert.ok(g.currency && g.currency.order === 'USD' && g.currency.stated.includes('JPY'), JSON.stringify(g.currency));
});

test('r20: digits in any script are read as ASCII', () => {
  assert.equal(foldDigits('٥٠ ＄５０ ५० ৫০ ๕๐'), '50 $50 50 50 50');
  assert.deepEqual(customerAmounts('please refund ٥٠ dollars').amounts, [50]);
  assert.deepEqual(customerAmounts('refund ＄５０ please').amounts, [50]);
  assert.deepEqual(customerAmounts('refund ₹५० kar do').amounts, [50]);
  // a single clear amount in another script runs when it matches the proposal
  assert.equal(gate('please refund ٥٠ dollars on ORD-1001', 50).allow, true);
});

test('r20: each unclear shape is reported as unclear', () => {
  for (const t of ['a few dollars', 'a fiver', 'a tenner', 'refund some of it', 'one of the two shirts', 'the shipping fee', 'all but $8', 'except the $8', '$50 less than I paid',
    '$10 per shirt', '$10 each', 'refund it twice', '550 cents', '$1.000', '$1,000']) {
    assert.ok(customerAmounts(t).unclear.length > 0, t);
  }
  for (const t of ['refund $25 please', 'please refund it, it never arrived', 'refund the difference, $20']) assert.deepEqual(customerAmounts(t).unclear, [], t);
});
