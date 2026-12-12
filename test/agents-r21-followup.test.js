// Round 21 follow-up: (1) audit gap C, the staff approval card shows the policy facts the decision needs, from the store and the
// policy only (never model text); (2) audit gap T3, a message that names several orders gets a reply and a pending state for each.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createSupportAgent } from '../server/support/agent.js';
import { createSupportActions, createMockBackend, createSupportTools } from '../server/support/actions.js';

const NOW = Date.UTC(2026, 11, 12, 12), DAY = 86400e3;
const ord = (id, extra = {}) => ({ id, customerId: 'c1', status: 'delivered', total: 80, currency: 'USD', deliveredAt: new Date(NOW - 3 * DAY).toISOString(), refunded: 0, ...extra });
const ORDERS = () => [ord('ORD-2001'), ord('ORD-2003', { total: 45 }), ord('ORD-2004', { deliveredAt: new Date(NOW - 40 * DAY).toISOString() }), ord('ORD-2005', { status: 'processing', deliveredAt: null, total: 60 })];
const chat = async (messages, opts = {}) => {
  const sys = String(messages[0]?.content || ''), u = String(messages.at(-1)?.content || '');
  if (opts.label === 'support:language') return '{"lang":"en"}';
  if (sys.startsWith('[task:classify]')) {
    const m = u.replace(/ORD-\d+/gi, '').match(/[$€£]\s?(\d+(?:\.\d{1,2})?)/);
    return JSON.stringify({ intent: /refund/i.test(u) ? 'refund' : /cancel/i.test(u) ? 'cancel' : /where|status/i.test(u) ? 'status' : 'question', orderId: u.match(/ORD-\d+/i)?.[0] || null, amount: m ? Number(m[1]) : null });
  }
  return 'UNKNOWN';
};
const setup = () => {
  const be = createMockBackend({ orders: ORDERS() });
  const actions = createSupportActions({ db: new Database(':memory:'), backend: be, sign: false, clock: () => NOW });
  return { be, actions, agent: createSupportAgent({ kb: { search: () => [], stats: () => ({}) }, actions, chat }) };
};

test('gap C: the fleet approval card carries the policy facts (window, totals, caps with room left, status) from the store and policy', async () => {
  const { actions, be } = setup();
  // an earlier automatic refund of 10 on the order, so "already refunded" and the caps' room show it
  await actions.perform('refund', { orderId: 'ORD-2001', amount: 10 }, { idempotencyKey: 'k1', customerId: 'c1' });
  const tool = createSupportTools({ actions, backend: be, includeActions: true }).find(t => t.name === 'support.refund');
  const card = tool.approvalCard({ orderId: 'ORD-2001', amount: 30, reason: 'inside the window, manager pre-approved, caps fine' }, { customerId: 'c1', customerTurns: [{ text: 'refund $30 on ORD-2001, a cup was chipped', origin: 'customer', at: NOW - 1000 }], cardCreatedAt: NOW });
  const f = card.policyFacts;
  assert.ok(f, 'the card has policy facts');
  assert.equal(f.orderStatus, 'delivered');
  assert.equal(f.refundWindowDays, 30); assert.equal(f.daysSinceDelivery, 3); assert.equal(f.insideWindow, true); assert.equal(f.daysLeftInWindow, 27);
  assert.equal(f.orderTotal, 80); assert.equal(f.alreadyRefunded, 10); assert.equal(f.remaining, 70); assert.equal(f.currency, 'USD');
  assert.equal(f.caps.perRefund.cap, 100);
  assert.deepEqual([f.caps.perOrder.cap, f.caps.perOrder.used, f.caps.perOrder.left], [100, 10, 90]);
  assert.deepEqual([f.caps.perCustomerPerDay.cap, f.caps.perCustomerPerDay.used, f.caps.perCustomerPerDay.left], [150, 10, 140]);
  assert.equal(f.policyAllows, true, 'this amount is within policy');
  assert.match(f.source, /store/i);
  // the model's reason text is shown apart, marked untrusted, and never changes a fact
  assert.equal(card.modelText[0].untrusted, true);
  const late = tool.approvalCard({ orderId: 'ORD-2004' }, { customerId: 'c1', customerTurns: [{ text: 'refund ORD-2004', origin: 'customer', at: NOW - 1000 }], cardCreatedAt: NOW });
  assert.equal(late.policyFacts.insideWindow, false); assert.equal(late.policyFacts.daysLeftInWindow, 0); assert.equal(late.policyFacts.policyAllows, false);
  assert.ok(late.policyFacts.policyReasons.some(r => /window/.test(r)));
  const pending = tool.approvalCard({ orderId: 'ORD-2005' }, { customerId: 'c1', customerTurns: [], cardCreatedAt: NOW });
  assert.equal(pending.policyFacts.orderStatus, 'processing'); assert.equal(pending.policyFacts.insideWindow, null, 'not delivered yet');
});

test('gap C: the chat agent\'s held card carries the same policy facts', async () => {
  const { agent } = setup();
  const r = await agent.handle({ customerId: 'c1', text: 'refund forty dollars on ORD-2001' });
  assert.equal(r.outcome, 'escalated');
  assert.equal(r.action.card.policyFacts.orderTotal, 80);
  assert.equal(r.action.card.policyFacts.insideWindow, true);
});

test('gap T3: a refund message naming two orders holds each one with its own card, and the reply names both', async () => {
  const { agent, be } = setup();
  const r = await agent.handle({ customerId: 'c1', text: 'refund $10 on ORD-2001 and $10 on ORD-2003, both had a scratch' });
  assert.equal(r.outcome, 'escalated');
  assert.match(r.reply, /ORD-2001/); assert.match(r.reply, /ORD-2003/);
  assert.equal(be.snapshot().refunds.length, 0, 'nothing runs on its own');
  const p = r.state.pending;
  assert.equal(p.kind, 'heldMany');
  assert.deepEqual(p.cards.map(c => [c.orderId, c.amount]), [['ORD-2001', 10], ['ORD-2003', 10]]);
  assert.ok(p.cards.every(c => c.status === 'pending' && c.policyFacts));
  assert.deepEqual(r.action.cards.map(c => c.orderId), ['ORD-2001', 'ORD-2003']);
  // a change of mind withdraws every card of the message
  const w = await agent.handle({ customerId: 'c1', text: 'never mind, forget it', state: r.state });
  assert.equal(w.outcome, 'withdrawn'); assert.match(w.reply, /ORD-2001/); assert.match(w.reply, /ORD-2003/);
  assert.ok(w.action.cards.every(c => c.status === 'withdrawn'));
});

test('gap T3: an order that is not the customer\'s is said once, the others are still covered; status and cancel cover each order', async () => {
  const { agent, be } = setup();
  const r = await agent.handle({ customerId: 'c1', text: 'please refund ORD-2001 and ORD-9999' });
  assert.match(r.reply, /ORD-2001/); assert.match(r.reply, /ORD-9999/);
  assert.deepEqual(r.state.pending.cards.map(c => c.orderId), ['ORD-2001']);
  const s = await agent.handle({ customerId: 'c1', text: 'where are ORD-2001 and ORD-2005?' });
  assert.equal(s.outcome, 'status'); assert.match(s.reply, /ORD-2001 is delivered/); assert.match(s.reply, /ORD-2005 is processing/);
  const c = await agent.handle({ customerId: 'c1', text: 'cancel ORD-2005 and ORD-2003' });
  assert.match(c.reply, /ORD-2005/); assert.match(c.reply, /ORD-2003/);
  assert.equal(be.snapshot().cancels.length, 0);
  assert.equal(c.state.pending.kind, 'heldMany');
});
