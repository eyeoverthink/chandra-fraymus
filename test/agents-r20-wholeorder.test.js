// (Round 20, third fix round: the allow-list below was replaced by sentence templates, amounts.js wholeOrderTemplate; the inputs
// still hold.) Round 20 blind-review follow-up (ruling 1, structural): a whole-order refund auto-executes ONLY when the customer's request reads
// as a whole-order request from an allow-list (refund verbs, "full refund", "the whole order", reason phrases, polite and filler
// words). Anything else left over (an item, a fraction, a fee, a number word, "the remainder", a quoted amount) is unclear and goes
// to a person. Our own inputs, in the reviewer's shapes (no review case reused).
import test from 'node:test';
import assert from 'node:assert/strict';
import { moneyGate } from '../server/support/money-gate.js';
import { customerAmounts } from '../server/support/amounts.js';

const C = t => ({ text: t, origin: 'customer', at: 1000 });
const gate = (text, amount = null) => moneyGate({ action: 'refund', orderId: 'ORD-1001', amount, turns: [C(text)], remaining: 100, orderCurrency: 'USD' });

const PARTS = [
  'refund the red mug from ORD-1001', 'I just want my money back for the cracked handle on ORD-1001', 'refund the scarf on ORD-1001',
  'split the refund on ORD-1001 fifty fifty', 'refund ORD-1001, three-quarters', 'a tenth of ORD-1001 refund please',
  'reembolsa un cuarto de ORD-1001', 'remboursez un tiers de ORD-1001', 'erstatten Sie ein Viertel von ORD-1001', 'aadhi refund kar do ORD-1001',
  'верните треть денег за ORD-1001, возврат', 'refund the remainder of ORD-1001', 'refund the duplicate charge on ORD-1001',
  'refund ORD-1001 for "$7"', 'only ‘$7’ of ORD-1001 refund', "refund ORD-1001 'just $7'", 'refund ORD-1001 for seven',
  'refund ORD-1001 for the restocking charge', 'refund ORD-1001 for three of the four', 'reembolsa ORD-1001 por cinco',
  'remboursez ORD-1001 pour cinq', 'erstatten Sie ORD-1001 fünf', 'ORD-1001 paanch ka refund karo', 'возврат ORD-1001 пять',
  'refund ORD-1001 except the cable', 'refund what is left on ORD-1001',
];
test('r20 whole order: a request that names anything besides the whole order never runs the whole order', () => {
  for (const t of PARTS) for (const amount of [null, 100]) {
    const g = gate(t, amount);
    assert.equal(g.allow, false, `${t} (proposed ${amount}): ${g.reasons.join('; ')}`);
  }
});

const WHOLE = [
  'refund ORD-1001', 'please refund ORD-1001, it never arrived', 'full refund for ORD-1001 please, it arrived damaged',
  "I'd like a refund for order ORD-1001.", 'Can I get my money back for ORD-1001?', 'refund the whole order ORD-1001, it was the wrong order' /* cap ruling 1 */,
  'refund ORD-1001, it came late', 'hi, could you refund ORD-1001? it arrived broken. thanks!', 'it does not work, refund ORD-1001',
  "refund ORD-1001, it didn't fit", 'refund ORD-1001 I did not want it', 'reembolso completo del pedido ORD-1001 por favor, llegó dañado',
  'remboursez la commande ORD-1001 s’il vous plaît, arrivée cassée', 'bitte erstatten Sie die ganze Bestellung ORD-1001, sie kam beschädigt an', 'ORD-1001 ka refund kar do please',
  'полный возврат за заказ ORD-1001, пожалуйста',
];
test('r20 whole order: plain whole-order requests with allow-listed reasons still run', () => {
  for (const t of WHOLE) { const g = gate(t, null); assert.equal(g.allow, true, `${t}: ${g.reasons.join('; ')}`); }
});

test('r20: number words and fractions in six languages, Hindi and Russian mark the request unclear', () => {
  for (const t of ['for five', 'por cinco', 'pour cinq', 'fünf', 'paanch', 'пять', 'two-thirds', 'fifty-fifty', 'un tercio', 'un quart', 'ein Drittel', 'aadha', 'половину', 'a hundredth of it'])
    assert.ok(customerAmounts(t).unclear.length > 0 || customerAmounts(t).partial, t);
});
