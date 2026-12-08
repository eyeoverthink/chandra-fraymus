// A question about refunds is not a refund request (2026-12-08: with the real model pool, 10 of 13 non-English help
// questions were read as refund/cancel/status requests and answered with "what is your order number?").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkIntent } from '../server/support/agent.js';

const said = intent => JSON.stringify({ intent, orderId: null, amount: null });

test('an action reading of a question that names no order is a knowledge-base question', () => {
  for (const q of ['¿Cuándo vuelven los reembolsos a mi método de pago original?', 'Wann gehen Erstattungen auf meine ursprüngliche Zahlungsmethode zurück?',
    'Can I cancel an order before it ships?', 'Where do I see the status of an order?']) {
    for (const intent of ['refund', 'cancel', 'status']) assert.equal(checkIntent(said(intent), q).intent, 'question', `${intent}: ${q}`);
  }
});

test('requests stay requests: a statement without an order, or any message that names one', () => {
  assert.equal(checkIntent(said('refund'), 'I want a refund for the headphones I bought.').intent, 'refund');
  assert.equal(checkIntent(said('refund'), 'Can I get my money back for ORD-1001?').intent, 'refund');
  assert.equal(checkIntent(said('cancel'), 'Please cancel order ORD-1002.').intent, 'cancel');
  assert.equal(checkIntent(said('human'), 'Can I talk to a person?').intent, 'human');
});
