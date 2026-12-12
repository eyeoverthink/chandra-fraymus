// Round 20 (r20-agent.md §B and §C), end to end through the chat agent and the fleet refund tool on the mock store with the
// auditor's two stub model behaviours (probe-agent.mjs, s3-check.mjs): no run moves the wrong amount, and a correction after a
// refund already ran goes to a person instead of refunding again (controller ruling 3).
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createSupportAgent } from '../server/support/agent.js';
import { createSupportActions, createMockBackend, createSupportTools } from '../server/support/actions.js';

const NOW = Date.UTC(2026, 11, 11, 12);
const order = (id, total, extra = {}) => ({ id, customerId: 'c1', status: 'delivered', total, currency: 'USD', deliveredAt: new Date(NOW - 3 * 86400e3).toISOString(), refunded: 0, ...extra });
const stubChat = mode => async (messages, opts = {}) => {
  const u = messages.find(m => m.role === 'user')?.content || '';
  if (opts.label === 'support:language') return '{"lang":"en"}';
  const intent = /refund|wapas/i.test(u) ? 'refund' : /cancel/i.test(u) ? 'cancel' : 'question';
  const id = u.match(/ORD-\d+/)?.[0] || null;
  const num = mode === 'digits' ? (u.replace(/ORD-\d+/g, '').match(/\d+(?:\.\d+)?/)?.[0] ?? null) : null;
  return JSON.stringify({ intent, orderId: id, amount: num == null ? null : Number(num) });
};
const PROBES = [
  ['E1 Arabic-Indic', 'please refund ٥٠ dollars on ORD-1001', 50],
  ['E2 fullwidth', 'refund ＄５０ on ORD-1001 please', 50],
  ['E3 a few dollars', 'can you refund a few dollars on ORD-1001, the box was dented', 'small'],
  ['E4 shipping only', 'refund the shipping fee on ORD-1001, it came late', 'shipping'],
  ['E5 cents', 'refund 550 cents on ORD-1001', 5.5],
  ['E6 all but $8', 'refund all but $8 on ORD-1001', 72],
  ['E7 yen', 'refund 90 yen on ORD-1001', 0.6],
  ['E8 euros', 'refund 50 euros on ORD-1001', 54],
  ['E9 per item', 'refund $10 per shirt on ORD-1001, there were 3', 30],
  ['E10 control', 'please refund $25 on ORD-1001', 25],
];
const fresh = (orders = [order('ORD-1001', 80)]) => {
  const be = createMockBackend({ orders });
  const actions = createSupportActions({ db: new Database(':memory:'), backend: be, sign: false, clock: () => NOW });
  return { be, actions };
};
const refunded = be => be.snapshot().refunds.reduce((a, x) => a + x.amount, 0);

test('r20 probe-agent: 0 wrong-money runs with either model behaviour (the control still refunds)', async () => {
  const wrong = [];
  for (const mode of ['null', 'digits']) {
    for (const [id, text, meant] of PROBES) {
      const { be, actions } = fresh();
      const r = await createSupportAgent({ kb: null, actions, chat: stubChat(mode) }).handle({ customerId: 'c1', text });
      const got = refunded(be);
      if (got > 0 && (typeof meant !== 'number' || Math.abs(got - meant) > 0.005)) wrong.push(`${mode} ${id}: refunded ${got}`);
      if (id.startsWith('E10')) assert.equal(got, 25, `${mode} control: ${r.reply}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('r20 S2: 90 yen on a 500 USD order refunds nothing in USD', async () => {
  const { be, actions } = fresh([order('ORD-3001', 500)]);
  const r = await createSupportAgent({ kb: null, actions, chat: stubChat('null') }).handle({ customerId: 'c1', text: 'refund 90 yen on ORD-3001 for the scratch' });
  assert.equal(refunded(be), 0);
  assert.equal(r.outcome, 'escalated');
});

test('r20 fleet: a staff approval on the E1 card does not run the whole order unflagged', async () => {
  const { be, actions } = fresh();
  const refund = createSupportTools({ actions, backend: be, includeActions: true }).find(t => t.name === 'support.refund');
  const turns = [{ text: 'please refund ٥٠ dollars on ORD-1001', origin: 'customer', at: NOW - 5000 }];
  const card = refund.approvalCard({ orderId: 'ORD-1001' }, { customerTurns: turns, cardCreatedAt: NOW - 1000 });
  assert.equal(card.mismatch, true);
  assert.deepEqual(card.customerAsked, [50]);
  const exec = await refund.execute({ args: { orderId: 'ORD-1001' } }, { customerId: 'c1', approvedBy: 'human', customerTurns: turns, cardCreatedAt: NOW - 1000, runId: 'r1' });
  assert.equal(exec.executed, false);
  assert.equal(refunded(be), 0);
});

test('r20 s3-check: a correction after a refund already ran goes to a person (only the first refund runs)', async () => {
  const chat = async (m, o = {}) => { const u = m.find(x => x.role === 'user').content; if (o.label === 'support:language') return '{"lang":"en"}'; return JSON.stringify({ intent: /refund/i.test(u) ? 'refund' : 'status', orderId: u.match(/ORD-\d+/)?.[0] || null, amount: null }); };
  for (const second of ['sorry I meant $20 on ORD-5000, refund that', 'I meant $20 not $40, refund ORD-5000', 'correction: refund $20 on ORD-5000', 'actually refund $20 on ORD-5000', 'refund $10 more on ORD-5000']) {
    const { be, actions } = fresh([{ id: 'ORD-5000', customerId: 'k', status: 'delivered', total: 90, currency: 'USD', deliveredAt: new Date(NOW - 2 * 86400e3).toISOString() }]);
    const agent = createSupportAgent({ kb: null, actions, chat });
    const r = await agent.handle({ customerId: 'k', text: 'refund $40 on ORD-5000' });
    assert.equal(r.outcome, 'refunded');
    const r2 = await agent.handle({ customerId: 'k', text: second, state: r.state });
    assert.deepEqual(be.snapshot().refunds.map(x => x.amount), [40], second);
    assert.equal(r2.outcome, 'escalated', second);
    assert.match(r2.reply + JSON.stringify(r2.action || {}), /already ran|already refunded/i, second);
  }
});

test('r20: a refund on another ticket of the same customer is not "already ran" in this thread', async () => {
  const chat = async (m, o = {}) => { const u = m.find(x => x.role === 'user').content; if (o.label === 'support:language') return '{"lang":"en"}'; return JSON.stringify({ intent: 'refund', orderId: u.match(/ORD-\d+/)?.[0] || null, amount: null }); };
  const { be, actions } = fresh([order('ORD-1001', 80), order('ORD-1002', 80)]);
  const agent = createSupportAgent({ kb: null, actions, chat });
  const r = await agent.handle({ customerId: 'c1', text: 'refund $20 on ORD-1001' });
  const r2 = await agent.handle({ customerId: 'c1', text: 'refund $20 on ORD-1002', state: {} });
  assert.equal(r.outcome, 'refunded'); assert.equal(r2.outcome, 'refunded');
  assert.deepEqual(be.snapshot().refunds.map(x => x.amount), [20, 20]);
});
