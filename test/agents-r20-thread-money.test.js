// Round 20, fourth fix round (ruling 1: whole-thread template conformance). A refund auto-runs only when EVERY customer turn in
// the thread is (a) a greeting, thanks or plain confirmation, (b) one strict refund template (an amount template or the
// whole-order template, at most one closed-list reason clause) in en/es/fr/de/it/pt/ru/hi, or (c) an order number on its own.
// Any other turn, wherever it is, a turn over 400 characters, a thread longer than the read window, or two requests on the order
// go to a person. Our own inputs (no reviewer case reused).
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { moneyGate } from '../server/support/money-gate.js';
import { matchRefundTemplate, wholeOrderTemplate } from '../server/support/amounts.js';
import { createSupportAgent } from '../server/support/agent.js';
import { createSupportActions, createMockBackend } from '../server/support/actions.js';

const C = t => ({ text: t, origin: 'customer', at: 1000 });
const gate = (turns, amount = null, extra = {}) => moneyGate({ action: 'refund', orderId: 'ORD-1001', amount, turns: (Array.isArray(turns) ? turns : [turns]).map(C), remaining: 80, orderCurrency: 'USD', ...extra });
const held = (turns, amount, extra) => { const g = gate(turns, amount, extra); assert.equal(g.allow, false, `allowed: ${JSON.stringify(turns).slice(0, 300)} (${amount})`); return g; };
const runs = (turns, amount, extra) => { const g = gate(turns, amount, extra); assert.equal(g.allow, true, `held: ${JSON.stringify(turns).slice(0, 300)} (${amount}): ${g.reasons.join('; ')}`); return g; };

test('r20 thread: one shared template function reads both the amount and the whole-order requests', () => {
  assert.deepEqual(pick(matchRefundTemplate('refund $20 on ORD-1001')), { kind: 'amount', amount: 20, orderId: 'ORD-1001' });
  assert.deepEqual(pick(matchRefundTemplate('Reembolsen 20 dólares del pedido ORD-1001 porque llegó roto')), { kind: 'amount', amount: 20, orderId: 'ORD-1001' });
  assert.deepEqual(pick(matchRefundTemplate('Верните 25 долларов за заказ ORD-1001')), { kind: 'amount', amount: 25, orderId: 'ORD-1001' });
  assert.deepEqual(pick(matchRefundTemplate('refund ORD-1001, it never arrived')), { kind: 'whole', amount: null, orderId: 'ORD-1001' });
  assert.equal(matchRefundTemplate('refund $20 on ORD-1001 plus the shipping'), null);
  assert.equal(matchRefundTemplate('refund $20 and $5 on ORD-1001'), null);
  assert.equal(matchRefundTemplate('refund 1.500 on ORD-1001'), null);
  assert.ok(wholeOrderTemplate('refund ORD-1001'));
  function pick(m) { return m && { kind: m.kind, amount: m.amount, orderId: m.orderId }; }
});

// one stated amount with a modifier in another language: no word list decides, the template does
const MODIFIED = [
  ['Reembolsen 15 dólares del pedido ORD-1001 cuando llegue el reemplazo', 15], ['Remboursez 15 € pour la commande ORD-1001 une seconde fois', 15, 'EUR'],
  ['Erstatten Sie 15 Euro für ORD-1001 pro Paket', 15, 'EUR'], ['Rimborsate 15 euro per ORD-1001 di nuovo', 15, 'EUR'],
  ['Reembolsem 15 dólares do pedido ORD-1001 por cada item', 15], ['Верните $15 за заказ ORD-1001 за каждую вещь', 15],
  ['ORD-1001 ka 15 dollar refund karo har ek ke liye', 15], ['Reembolsen 30 dólares del pedido ORD-1001 sin contar el envío', 30],
  ['Remboursez 30 € sur ORD-1001 hors livraison', 30, 'EUR'], ['Refund $30 on ORD-1001 after deducting postage', 30], ['Refund $30 on ORD-1001 provided it is returned', 30],
  ['Erstatten Sie 30 Euro für ORD-1001 ohne Versandkosten', 30, 'EUR'], ['Rimborsate 30 euro per ORD-1001 tolta la spedizione', 30, 'EUR'],
  ['Верните $30 за заказ ORD-1001 без учёта доставки', 30], ['ORD-1001 ka 30 dollar refund karo delivery chhod ke', 30],
  ['Reembolsem 30 dólares do pedido ORD-1001 caso não chegue', 30], ['refund $30 for ORD-1001 each', 30], ['refund $30 on ORD-1001 for the lid', 30],
];
test('r20 thread: an amount with a modifier in any of the languages goes to a person (amount proposed or not)', () => {
  for (const [t, a, cur] of MODIFIED) for (const amount of [a, null]) held([t], amount, cur ? { orderCurrency: cur } : {});
});

test('r20 thread: an item named in an EARLIER turn holds a later plain request', () => {
  held(['The mug from ORD-1001 is cracked, the plates are fine.', 'Refund it please.']);
  held(['The mug from ORD-1001 is cracked, the plates are fine.', 'Refund it please.', 'ORD-1001']);
  held(['I only want money back for the mug on ORD-1001.', 'refund ORD-1001']);
  held(['Ich will nur Geld für die Tasse aus ORD-1001.', 'Erstatten Sie die Bestellung ORD-1001']);
  held(['La taza de ORD-1001 llegó rota', 'reembolsen el pedido ORD-1001']);
  held(['my cat likes the box', 'refund ORD-1001']);
  held(['refund ORD-1001', 'the lid is the only broken part']);
});

test('r20 thread: a long turn goes to a person, never cut and then read', () => {
  held(['Refund ORD-1001' + ' '.repeat(500) + 'only the cable please']);
  held(['refund ORD-1001 please ' + 'thanks '.repeat(60)]);
  held(['hi', 'x'.repeat(401), 'refund ORD-1001']);
  held(['refund ORD-1001', 'thank you ' + 'so much '.repeat(60)]);
});

test('r20 thread: a thread longer than the read window goes to a person', () => {
  held(['The cable in ORD-1001 cost $9, only that is broken', ...Array(40).fill('hello?'), 'refund ORD-1001']);
  held([...Array(40).fill('hi'), 'refund ORD-1001']);
  runs([...Array(39).fill('hi'), 'refund ORD-1001']);
});

test('r20 thread: one request per order; two requests or two amounts go to a person', () => {
  held(['refund $20 on ORD-1001', 'refund $20 on ORD-1001'], 20);
  held(['refund $20 on ORD-1001', 'refund $25 on ORD-1001'], 25);
  held(['refund ORD-1001', 'refund $20 on ORD-1001'], 20);
  held(['refund $20 on ORD-1001', 'refund ORD-1001']);
});

test('r20 thread: conforming threads run (greetings, order-only turns, confirmations, one template)', () => {
  runs(['refund $20 on ORD-1001'], 20);
  runs(['hi', 'refund $20 on ORD-1001', 'thanks'], 20);
  runs(['hello', 'I want a refund', 'ORD-1001']);
  runs(['refund ORD-1001', 'yes please']);
  runs(['Reembolsen 20 dólares del pedido ORD-1001 porque llegó roto'], 20);
  runs(['Верните 25 долларов за заказ ORD-1001'], 25);
  runs(['Remboursez 12 € sur la commande ORD-1001'], 12, { orderCurrency: 'EUR' });
  held(['refund $20 on ORD-1001'], null);
  held(['refund $20 on ORD-1001'], 25);
  held(['refund 20 € on ORD-1001'], 20);   // another currency than the order's
  held(['refund 20 on ORD-1001'], 20);     // a bare number is not an amount (round 9)
  // a reason naming a part of the order explains a stated amount, never a whole-order refund
  runs(['Please refund $40 on order ORD-1001, one item was missing.'], 40);
  held(['Please refund order ORD-1001, one item was missing.']);
});

const NEG_REASONS = [
  'Reembolsen el pedido ORD-1001, nunca llegó', "Remboursez la commande ORD-1001, elle n'est jamais arrivée", 'Верните деньги за заказ ORD-1001, он не пришёл',
  'ORD-1001 ka refund karo, order nahi aaya', "Rimborsate l'ordine ORD-1001, non è mai arrivato", 'Reembolsem o pedido ORD-1001, nunca chegou',
  'Erstatten Sie die Bestellung ORD-1001, sie ist nie angekommen', 'Ich möchte eine Rückerstattung für ORD-1001, weil sie nie angekommen ist',
];
test('r20 thread: the common negative reasons in each language do not hold a plain request', () => {
  for (const t of NEG_REASONS) runs([t]);
});

test('r20 thread: the prior-refund lookup reads order ids case-insensitively and trimmed', () => {
  const db = new Database(':memory:');
  const actions = createSupportActions({ db, backend: createMockBackend({ orders: [] }), sign: false });
  db.prepare("INSERT INTO support_actions (id, action, order_id, amount, decision, created_at) VALUES ('x1', 'refund', ' ord-1001 ', 12, 'auto', 1)").run();
  assert.deepEqual(actions.refundsOnOrder('ORD-1001').map(r => r.amount), [12]);
  assert.deepEqual(actions.refundsOnOrder(' Ord-1001').map(r => r.amount), [12]);
});

test('r20 thread: the agent holds a refund once the conversation is longer than the read window', async () => {
  const NOW = Date.UTC(2026, 11, 11, 12);
  const be = createMockBackend({ orders: [{ id: 'ORD-1001', customerId: 'c1', status: 'delivered', total: 80, currency: 'USD', deliveredAt: new Date(NOW - 86400e3).toISOString() }] });
  const actions = createSupportActions({ db: new Database(':memory:'), backend: be, sign: false, clock: () => NOW });
  const chat = async (m, o = {}) => { const u = m.find(x => x.role === 'user')?.content || ''; if (o.label === 'support:language') return '{"lang":"en"}'; return JSON.stringify({ intent: /refund/i.test(u) ? 'refund' : 'question', orderId: u.match(/ORD-\d+/)?.[0] || null, amount: null }); };
  const agent = createSupportAgent({ kb: null, actions, chat });
  const turns = [{ text: 'only the lamp in ORD-1001 is broken, it was $15', origin: 'customer', at: 1 }, ...Array(40).fill(0).map((_, i) => ({ text: 'hello?', origin: 'customer', at: 2 + i }))];
  const r = await agent.handle({ customerId: 'c1', text: 'refund ORD-1001', state: { turns } });
  assert.equal(r.outcome, 'escalated');
  assert.equal(be.snapshot().refunds.length, 0);
  // and a plain one-turn request still runs
  const ok = await agent.handle({ customerId: 'c1', text: 'refund ORD-1001' });
  assert.equal(ok.outcome, 'refunded');
});
