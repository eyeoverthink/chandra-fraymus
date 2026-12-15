// Round 20, third fix round (REVIEW2 rulings A-C). A whole-order refund auto-runs only when the request matches a strict
// sentence template of its language, start to end (order id, greetings and polite words removed), with at most ONE reason clause
// from a closed list; amounts are read from every customer turn on the thread; refunds already run on the ORDER (any thread or
// ticket) send a new refund on it to a person. Our own inputs, in the reviewer's shapes (no review case reused).
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { moneyGate } from '../server/support/money-gate.js';
import { wholeOrderTemplate } from '../server/support/amounts.js';
import { createSupportAgent } from '../server/support/agent.js';
import { createSupportActions, createMockBackend, createSupportTools } from '../server/support/actions.js';

const C = t => ({ text: t, origin: 'customer', at: 1000 });
const gate = (turns, amount = null, extra = {}) => moneyGate({ action: 'refund', orderId: 'ORD-1001', amount, turns: (Array.isArray(turns) ? turns : [turns]).map(C), remaining: 80, orderCurrency: 'USD', ...extra });

const OUTSIDE = [
  'refund the cracked item on ORD-1001', 'please refund the faulty product from ORD-1001', 'refund the late shipping, ORD-1001', 'refund ORD-1001 for the wrong colour',
  'I want a full refund for the cracked screen on ORD-1001', 'refund what was damaged in ORD-1001', 'refund ORD-1001, everything that broke',
  'refund ORD-1001 if it gets lost', 'refund ORD-1001 unless it arrives tomorrow', 'refund ORD-1001 when it comes back', 'refund ORD-1001 in case it is lost',
  'refund ORD-1001 again', 'also refund ORD-1001', 'refund ORD-1001 and keep the cable', 'refund ORD-1001 but not the case', 'refund ORD-1001 💵', 'refund 🔢 on ORD-1001',
  'reembolsa el producto roto de ORD-1001', "remboursez l'article abîmé de ORD-1001", 'erstatten Sie den kaputten Artikel von ORD-1001', 'rimborsate il pezzo rotto di ORD-1001',
  'reembolsem o item quebrado do pedido ORD-1001', 'верните деньги за сломанную деталь заказа ORD-1001',
];
test('r20 template: anything outside a whole-order sentence template goes to a person', () => {
  for (const t of OUTSIDE) for (const amount of [null, 80]) { const g = gate(t, amount); assert.equal(g.allow, false, `${t} (${amount}): ${g.reasons.join('; ')}`); }
});

const PLAIN = [
  'refund ORD-1001', 'please refund ORD-1001', 'refund my whole order ORD-1001', 'I want a full refund for ORD-1001', 'I want a refund for ORD-1001 because it never arrived',
  'refund ORD-1001, it arrived damaged', 'refund ORD-1001 since it was the wrong order' /* cap ruling 1: an item reason is held */, 'hi, can you refund ORD-1001? it came late. thanks',
  'quiero un reembolso del pedido ORD-1001, llegó dañado', 'reembolsen el pedido ORD-1001 por favor', 'je voudrais un remboursement pour la commande ORD-1001',
  "remboursez la commande ORD-1001 s'il vous plaît", 'bitte erstatten Sie die Bestellung ORD-1001', 'ich möchte eine Rückerstattung für die Bestellung ORD-1001',
  "vorrei il rimborso dell'ordine ORD-1001, è arrivato danneggiato", "rimborsatemi l'ordine ORD-1001", 'quero o reembolso do pedido ORD-1001', 'reembolsem o pedido ORD-1001 por favor',
  'верните деньги за заказ ORD-1001', 'прошу возврат по заказу ORD-1001', 'ORD-1001 ka refund kar do',
];
test('r20 template: plain whole-order requests in the eight languages (and Hindi) match and run', () => {
  for (const t of PLAIN) { assert.ok(wholeOrderTemplate(t), `no template: ${t}`); const g = gate(t); assert.equal(g.allow, true, `${t}: ${g.reasons.join('; ')}`); }
});

test('r20 template: a stated amount with a modifier (plus, each, down to, keeping, so I only pay, if) goes to a person', () => {
  for (const [t, a] of [['refund $30 on ORD-1001 plus the shipping', 30], ['refund $5 cada uno on ORD-1001', 5], ['refund ORD-1001 down to $20', 20], ['refund ORD-1001 keeping $6 for restocking', 6],
    ['refund ORD-1001 so I only pay $45', 45], ["refund $25 on ORD-1001 if the new one doesn't come", 25], ['refund $25 on ORD-1001 again', 25]]) {
    const g = gate(t, a); assert.equal(g.allow, false, `${t}: ${g.reasons.join('; ')}`);
  }
  assert.equal(gate('please refund $25 on ORD-1001', 25).allow, true, 'a plain amount still runs');
});

test('r20 ruling B: an amount stated in ANY customer turn on the thread holds a later whole-order request', () => {
  for (const turns of [['I need $7 back on ORD-1001', 'refund ORD-1001'], ['the cable in ORD-1001 cost $9 and it snapped', 'refund ORD-1001 please'], ['only the postage on ORD-1001', 'refund ORD-1001']]) {
    const g = gate(turns); assert.equal(g.allow, false, `${turns.join(' / ')}: ${g.reasons.join('; ')}`);
  }
});

test('r20 ruling C: a refund already run on the order (another ticket or thread) sends a new refund to a person, and the card shows it', async () => {
  const NOW = Date.UTC(2026, 11, 11, 12);
  const be = createMockBackend({ orders: [{ id: 'ORD-1001', customerId: 'c1', status: 'delivered', total: 80, currency: 'USD', deliveredAt: new Date(NOW - 86400e3).toISOString() }] });
  const actions = createSupportActions({ db: new Database(':memory:'), backend: be, sign: false, clock: () => NOW });
  const chat = async (m, o = {}) => { const u = m.find(x => x.role === 'user')?.content || ''; if (o.label === 'support:language') return '{"lang":"en"}'; return JSON.stringify({ intent: 'refund', orderId: u.match(/ORD-\d+/)?.[0] || null, amount: null }); };
  const agent = createSupportAgent({ kb: null, actions, chat });
  assert.equal((await agent.handle({ customerId: 'c1', text: 'refund $15 on ORD-1001' })).outcome, 'refunded');
  const r2 = await agent.handle({ customerId: 'c1', text: 'refund ORD-1001', state: {} });
  assert.equal(r2.outcome, 'escalated');
  assert.deepEqual(be.snapshot().refunds.map(x => x.amount), [15]);
  const refund = createSupportTools({ actions, backend: be, includeActions: true }).find(t => t.name === 'support.refund');
  const card = refund.approvalCard({ orderId: 'ORD-1001' }, { customerTurns: [C('refund ORD-1001')], threadId: 'another-thread', runId: 'r9', cardCreatedAt: NOW });
  assert.equal(card.alreadyRefunded, 15);
  const r3 = await refund.execute({ args: { orderId: 'ORD-1001' } }, { customerId: 'c1', threadId: 'third-thread', runId: 'r10', customerTurns: [C('refund ORD-1001')] });
  assert.equal(r3.executed, false);
  assert.deepEqual(be.snapshot().refunds.map(x => x.amount), [15]);
});
