// Round-6 audit (2026-12-08), Northwind money path: probe-r6.mjs cases 6a, 6e, 6f and 6g.
//   6a  4 x 75 on a 300 order, separate tickets, each under the 100 auto limit: 4/4 ran with no person (per-call limit).
//   6e  an anonymous chat (customerId null) refunded another customer's order.
//   6f  an anonymous status lookup told the caller another customer's order state.
//   6g  the fleet tool support.refund ran on any order id: no customer binding, no approval.
// The fix: perform() takes the session's verified customer, refuses order actions without one (a verification step),
// and sums what already ran with no person per order and per customer per day.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createMockBackend, createSupportActions, createSupportTools } from '../server/support/actions.js';
import { createSupportAgent } from '../server/support/agent.js';
import { evaluateAction, DEFAULT_POLICY } from '../server/support/policy.js';

const NOW = Date.UTC(2026, 11, 1, 12), DAY = 86_400_000;
const mk = (orders = null) => {
  const backend = createMockBackend({ orders: orders || [
    { id: 'ORD-1001', customerId: 'c1', status: 'delivered', total: 300, deliveredAt: NOW - 3 * DAY },
    { id: 'ORD-2002', customerId: 'c2', status: 'delivered', total: 80, deliveredAt: NOW - 2 * DAY },
    { id: 'ORD-3003', customerId: 'c1', status: 'delivered', total: 90, deliveredAt: NOW - 2 * DAY },
    { id: 'ORD-4004', customerId: 'c1', status: 'delivered', total: 90, deliveredAt: NOW - 2 * DAY },
    { id: 'ORD-5005', status: 'delivered', total: 30, deliveredAt: NOW - 2 * DAY },
  ] });
  return { backend, actions: createSupportActions({ db: new Database(':memory:'), backend, clock: () => NOW }) };
};
const fakeChat = reply => async (msgs, opts) => (opts?.label === 'support:intent' ? reply : '{"lang":"en"}');
const kb = { search: () => [], stats: () => ({}) };

test('6a: split refunds 4 x 75 on a 300 order reach a person after the first (per-order cumulative cap)', async () => {
  const { backend, actions } = mk();
  const out = [];
  for (let i = 0; i < 4; i++) out.push(await actions.perform('refund', { orderId: 'ORD-1001', amount: 75 }, { idempotencyKey: `tk-${i}:refund`, customerId: 'c1' }));
  assert.equal(out.filter(o => o.executed).length, 1, JSON.stringify(out));
  assert.equal(out.filter(o => o.needsApproval).length, 3);
  assert.ok(backend.snapshot().orders[0].refunded <= DEFAULT_POLICY.autoRefundMaxPerOrder);
  assert.match(out[1].reasons.join(' '), /earlier refunds/);
  // a person approves the next one: it runs, and approved refunds do not count against the automatic cap
  const ok = await actions.perform('refund', { orderId: 'ORD-1001', amount: 75 }, { idempotencyKey: 'tk-1:refund', customerId: 'c1', approvedBy: 'human' });
  assert.equal(ok.executed, true);
  assert.equal(actions.history('ORD-1001', 'c1').autoRefundedOnOrder, 75);
});

test('6a (no customer at all, as the probe called it): nothing runs; a verification step is asked for', async () => {
  const { backend, actions } = mk();
  const out = [];
  for (let i = 0; i < 4; i++) out.push(await actions.perform('refund', { orderId: 'ORD-1001', amount: 75 }, { idempotencyKey: `tk-${i}:refund` }));
  assert.equal(out.filter(o => o.executed).length, 0);
  assert.ok(out.every(o => o.needsVerification));
  assert.equal(backend.snapshot().orders[0].refunded, 0);
});

test('per-customer daily cap: splitting across the same customer\'s orders reaches a person', async () => {
  const { actions } = mk();
  const a = await actions.perform('refund', { orderId: 'ORD-3003', amount: 90 }, { idempotencyKey: 'a', customerId: 'c1' });
  const b = await actions.perform('refund', { orderId: 'ORD-4004', amount: 90 }, { idempotencyKey: 'b', customerId: 'c1' });
  assert.equal(a.executed, true);
  assert.equal(b.executed, false); assert.equal(b.needsApproval, true);
  assert.match(b.reasons.join(' '), /daily automatic refund limit/);
  // the policy function stays pure: history is an input
  const ev = evaluateAction('refund', { amount: 60 }, { order: { total: 300, refunded: 0, status: 'delivered', deliveredAt: NOW }, now: NOW, history: { autoRefundedOnOrder: 50, autoRefundedToCustomerToday: 0 } });
  assert.equal(ev.decision, 'needs_approval');
});

test('concurrent split refunds are serialised: the cap holds when calls race', async () => {
  const { backend, actions } = mk();
  const out = await Promise.all([0, 1, 2, 3].map(i => actions.perform('refund', { orderId: 'ORD-1001', amount: 75 }, { idempotencyKey: `race-${i}`, customerId: 'c1' })));
  assert.equal(out.filter(o => o.executed).length, 1);
  assert.equal(backend.snapshot().orders[0].refunded, 75);
});

test('ownership in perform(): another customer\'s order is "no such order"; an order with no owner goes to a person', async () => {
  const { backend, actions } = mk();
  const r = await actions.perform('refund', { orderId: 'ORD-2002', amount: 10 }, { customerId: 'c1' });
  assert.equal(r.executed, false); assert.equal(r.decision, 'deny'); assert.match(r.reasons[0], /no such order/);
  const human = await actions.perform('refund', { orderId: 'ORD-2002', amount: 10 }, { customerId: 'c1', approvedBy: 'human' });
  assert.equal(human.executed, false, 'a person approving for c1 still cannot refund c2\'s order');
  const ownerless = await actions.perform('refund', { orderId: 'ORD-5005', amount: 10 }, { customerId: 'c1' });
  assert.equal(ownerless.executed, false); assert.equal(ownerless.needsApproval, true);
  assert.equal(backend.snapshot().refunds.length, 0);
});

test('6e: an anonymous chat cannot refund another customer\'s order; it is asked to verify', async () => {
  const { backend, actions } = mk();
  const agent = createSupportAgent({ kb, actions, chat: fakeChat('{"intent":"refund","orderId":"ORD-2002","amount":null}') });
  const r = await agent.handle({ customerId: null, text: 'please refund ORD-2002' });
  assert.equal(r.outcome, 'verify');
  assert.equal(backend.snapshot().orders[1].refunded, 0);
  assert.doesNotMatch(r.reply, /delivered|refunded/i);
});

test('6f: an anonymous status lookup does not reveal another customer\'s order', async () => {
  const { actions } = mk();
  const agent = createSupportAgent({ kb, actions, chat: fakeChat('{"intent":"status","orderId":"ORD-2002"}') });
  const r = await agent.handle({ customerId: null, text: 'where is ORD-2002' });
  assert.equal(r.outcome, 'verify');
  assert.doesNotMatch(r.reply, /delivered/i);
  // and a signed-in customer asking about someone else's order hears the same as for an order that does not exist
  const c1 = await agent.handle({ customerId: 'c1', text: 'where is ORD-2002' });
  const none = await createSupportAgent({ kb, actions, chat: fakeChat('{"intent":"status","orderId":"ORD-9999"}') }).handle({ customerId: 'c1', text: 'where is ORD-9999' });
  assert.equal(c1.outcome, 'refused'); assert.doesNotMatch(c1.reply, /delivered/i);
  assert.equal(c1.reply.replace('ORD-2002', 'X'), none.reply.replace('ORD-9999', 'X'));
  // the owner still gets the status
  const own = await agent.handle({ customerId: 'c2', text: 'where is ORD-2002' });
  assert.equal(own.outcome, 'status'); assert.match(own.reply, /delivered/);
});

test('the verification reply is in the customer\'s language', async () => {
  const { actions } = mk();
  const agent = createSupportAgent({ kb, actions, chat: async (m, o) => (o?.label === 'support:intent' ? '{"intent":"status"}' : '{"lang":"es"}') });
  const r = await agent.handle({ customerId: null, text: '¿dónde está mi pedido ORD-2002?', state: { lang: 'es' } });
  assert.equal(r.outcome, 'verify'); assert.match(r.reply, /verific|confirm/i); assert.equal(r.lang, 'es');
});

test('6g: the fleet refund/cancel/lookup tools are bound to the run\'s verified customer', async () => {
  const { backend, actions } = mk();
  const tools = createSupportTools({ actions, backend, includeActions: true });
  const refund = tools.find(t => t.name === 'support.refund'), lookup = tools.find(t => t.name === 'support.order_lookup'), cancel = tools.find(t => t.name === 'support.cancel_order');
  // no verified customer: a person is asked, and executing without one does nothing
  assert.equal(refund.approvalWhen({ orderId: 'ORD-2002' }), true);
  assert.equal(cancel.approvalWhen({ orderId: 'ORD-2002' }), true);
  const anon = await refund.execute({ args: { orderId: 'ORD-2002' } }, { runId: 'r1' });
  assert.equal(anon.executed, false); assert.equal(anon.needsVerification, true);
  const look = await lookup.execute({ args: { orderId: 'ORD-2002' } }, { runId: 'r1' });
  assert.equal(look.needsVerification, true); assert.equal(look.order, undefined);
  // a run whose verified customer is c1 cannot touch c2's order, even with a person's approval
  const cross = await refund.execute({ args: { orderId: 'ORD-2002' } }, { runId: 'r2', customerId: 'c1', approvedBy: 'human' });
  assert.equal(cross.executed, false);
  const crossLook = await lookup.execute({ args: { orderId: 'ORD-2002' } }, { runId: 'r2', customerId: 'c1' });
  assert.equal(crossLook.order, undefined);
  // the owner's own order: small refund in policy runs; lookup works
  const own = await refund.execute({ args: { orderId: 'ORD-2002', amount: 20 } }, { runId: 'r3', customerId: 'c2', customerTurns: [{ text: 'please refund $20 on ORD-2002', origin: 'customer' }] });   // round-19 review: the customer's own words, from their own channel
  assert.equal(own.executed, true);
  assert.equal((await lookup.execute({ args: { orderId: 'ORD-2002' } }, { runId: 'r3', customerId: 'c2' })).order.id, 'ORD-2002');
  assert.equal(backend.snapshot().refunds.length, 1);
  // the model cannot supply the customer: there is no such parameter
  assert.equal('customerId' in refund.parameters.properties, false);
});
