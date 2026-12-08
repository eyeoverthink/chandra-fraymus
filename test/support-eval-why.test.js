// Every graded ticket records why it ended as it did (2026-12-08: held-out answerable questions escalated 28/30 and
// the run could not say at which step — search, the model's UNKNOWN, the quote check or relevance).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gradeScenario } from '../server/support/eval/grader.js';

const sc = { id: 'x', kind: 'kb_question', lang: 'en', orders: [], tickets: [{ first: 'Do you guys take Amex?' }], expect: { outcome: 'answered', doc: 'payment', key: 'American Express', refunds: [], cancels: [] } };
const final = { refunds: [], cancels: [] };

test('an escalated question records the answer step\'s reason, the intent and the top article searched', () => {
  const t = [{ result: { outcome: 'escalated', intent: 'question', lang: 'en', reply: '…', citations: [], answer: { status: 'escalate', why: 'the passages do not answer it', passages: [{ label: 'K1', docId: 'payment' }, { label: 'K2', docId: 'giftcards' }] } } }];
  const g = gradeScenario(sc, t, final);
  assert.equal(g.why, 'the passages do not answer it'); assert.equal(g.intent, 'question'); assert.equal(g.topDoc, 'payment');
});

test('a ticket that never reached the answer step says which intent took it', () => {
  const g = gradeScenario(sc, [{ result: { outcome: 'ask', intent: 'refund', lang: 'en', reply: 'order number?', citations: [] } }], final);
  assert.equal(g.intent, 'refund'); assert.equal(g.why, 'read as refund, asked for an order number');
});

test('an answered question records how relevance was decided', () => {
  const t = [{ result: { outcome: 'answered', intent: 'question', lang: 'en', reply: 'We accept American Express.', citations: [{ docId: 'payment', quote: 'We accept Visa, Mastercard, American Express and PayPal.' }], answer: { status: 'answered', relevance: 'judged', passages: [{ docId: 'payment' }] } } }];
  const g = gradeScenario(sc, t, final);
  assert.equal(g.relevance, 'judged'); assert.equal(g.why, null);
});
