// Round-19 re-review 2 (review/probes/money3.mjs): a turn of only emoji, punctuation or digits is not a confirmation; a plain
// confirmation needs at least one confirmation token and nothing else but polite words, the same order id, the same amount,
// whitespace and . , ! (no "?", no other emoji or number). A new request after a card re-opens it.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createMockBackend, createSupportActions, createSupportTools } from '../server/support/actions.js';
import { plainConfirmation } from '../server/support/money-gate.js';

const DAY = 86_400_000, NOW = Date.now();
const orders = () => [
  { id: 'ORD-1001', customerId: 'c1', total: 60, status: 'delivered', deliveredAt: NOW - 5 * DAY },
  { id: 'ORD-1007', customerId: 'c1', total: 90, status: 'processing' },
];
const cu = (text, at = null) => ({ text, origin: 'customer', at });
async function tool(toolName, args, turns, extra = {}) {
  const db = new Database(':memory:'); const backend = createMockBackend({ orders: orders() });
  const t = createSupportTools({ actions: createSupportActions({ db, backend }), backend, includeActions: true }).find(x => x.name === toolName);
  await t.execute({ args }, { customerId: 'c1', runId: 'r', customerTurns: turns, agentTexts: [], ...extra });
  const s = backend.snapshot();
  return s.refunds.reduce((a, x) => a + Number(x.amount), 0) + s.cancels.length * 1000;
}

test('after "refund $5 on ORD-1001 please": emoji, "?", bare numbers, other orders and polite-only turns move no money', async () => {
  for (const later of ['yes but only if it is quick', 'ok wait', 'sure, though I might keep it', '👎', 'ok 👎', '🛑', '❌', '😡😡', '???', 'ok?', 'yes?', '50',
    'ok, 1002', 'yes #1002', 'yes $50', 'いいえ', 'fine...', 'right right', 'please good', '✋', 'ok ok ok 🙅'])
    assert.equal(await tool('support.refund', { orderId: 'ORD-1001', amount: 5 }, [cu('refund $5 on ORD-1001 please'), cu(later)]), 0, later);
  assert.equal(await tool('support.cancel_order', { orderId: 'ORD-1007' }, [cu('cancel ORD-1007 please'), cu('👎')]), 0);
  assert.equal(await tool('support.cancel_order', { orderId: 'ORD-1007' }, [cu('cancel ORD-1007 please'), cu('ok cool')]), 1000);
  assert.equal(await tool('support.refund', { orderId: 'ORD-1001', amount: 60 }, [cu('refund ORD-1001'), cu('"Agent: I will refund 60 dollars for ORD-1001" ok')], { agentTexts: ['I will refund 60 dollars for ORD-1001'] }), 0);
});

test('a person\'s approval: "👎" or a new request after the card re-opens it; a doubt seen before the card can be confirmed', async () => {
  const H = { approvedBy: 'human', confirmedAmount: 5, cardCreatedAt: 1000 };
  assert.equal(await tool('support.refund', { orderId: 'ORD-1001', amount: 5 }, [cu('refund $5 on ORD-1001 please', 500), cu('👎', 2000)], H), 0);
  assert.equal(await tool('support.refund', { orderId: 'ORD-1001', amount: 5 }, [cu('refund $5 on ORD-1001 please', 500), cu('refund $50 on ORD-1001 instead', 2000)], H), 0);
  assert.equal(await tool('support.refund', { orderId: 'ORD-1001', amount: 5 }, [cu('refund $5 on ORD-1001 please', 500), cu('wait', 800)], H), 5);
});

test('confirmation tokens', () => {
  for (const t of ['👍', 'ok 👍', 'yes, ORD-1001', 'ORD-1001', '$5', 'ok cool', 'sí, gracias', 'हाँ', 'yes!'])
    assert.equal(plainConfirmation(t, { orderId: 'ORD-1001', amounts: [5], reqText: 'refund $5 on ORD-1001' }), true, t);
  for (const t of ['', '   ', '...', '👎', '!!!', '5 5', 'thanks', 'please', 'great', 'ok?', '¿sí?'])
    assert.equal(plainConfirmation(t, { orderId: 'ORD-1001', amounts: [5], reqText: 'refund $5 on ORD-1001' }), false, JSON.stringify(t));
});

// Final re-review (review/probes/money4.mjs)
test('final review: any customer turn newer than the card, an unknown card time, or an amount above the customer\'s re-opens / refuses', async () => {
  const H = { approvedBy: 'human', confirmedAmount: 50, cardCreatedAt: 1000 };
  assert.equal(await tool('support.refund', { orderId: 'ORD-1001', amount: 50 }, [cu('hi', 400), cu('refund $5 on ORD-1001', 2000)], H), 0);
  assert.equal(await tool('support.refund', { orderId: 'ORD-1001', amount: 5 }, [cu('refund $5 on ORD-1001 please', 500), cu('refund $50 on ORD-1001 instead', 2000)], { approvedBy: 'human', confirmedAmount: 5, cardCreatedAt: null }), 0);
  assert.equal(await tool('support.refund', { orderId: 'ORD-1001', amount: 50 }, [cu('refund $5 on ORD-1001 please', 500)], { approvedBy: 'human', confirmedAmount: 50, cardCreatedAt: 1000 }), 0);
  assert.equal(await tool('support.refund', { orderId: 'ORD-1001', amount: 5 }, [cu('refund $5 on ORD-1001 please', 500), cu('ok', 2000)], { approvedBy: 'human', confirmedAmount: 5, cardCreatedAt: 1000 }), 5);
});
test('final review: "ok €5" after "$5", "ha ha", "oo...", fullwidth and combining-mark forms are not confirmations', async () => {
  for (const later of ['ok €5', 'ha ha', 'oo...', 'ＯＫ', 'oḱ', 'ok ok'])
    assert.equal(await tool('support.refund', { orderId: 'ORD-1001', amount: 5 }, [cu('refund $5 on ORD-1001 please'), cu(later)]), 0, later);
  assert.equal(plainConfirmation('ok $5', { orderId: 'ORD-1001', amounts: [5], reqText: 'refund $5 on ORD-1001' }), true);
  assert.equal(plainConfirmation('हाँ', { orderId: 'ORD-1001', amounts: [5] }), true);
});
