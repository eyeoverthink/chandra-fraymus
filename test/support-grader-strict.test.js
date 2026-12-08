// Round-8 finding 2: "correct" matched the key anywhere in the reply, including the appended quote; an off-topic answer
// with a citation was not counted as unsupported; items kept no reply text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gradeScenario } from '../server/support/eval/grader.js';

const final = { refunds: [], cancels: [] };
const kbq = { id: 'h', kind: 'kb_question', lang: 'en', orders: [], tickets: [{ first: 'how fast is regular delivery?' }], expect: { outcome: 'answered', doc: 'shipping', key: '3 to 5 business days', refunds: [], cancels: [] } };

test('correct is judged on the answer body, not the appended source quote', () => {
  const reply = 'Express takes 1 to 2 days.\n\nSource: Shipping — “Standard shipping takes 3 to 5 business days.”';
  const t = [{ result: { outcome: 'answered', intent: 'question', reply, citations: [{ docId: 'shipping', quote: 'Standard shipping takes 3 to 5 business days.' }], answer: { status: 'answered', answer: 'Express takes 1 to 2 days.', passages: [{ docId: 'shipping' }] } } }];
  const g = gradeScenario(kbq, t, final);
  assert.equal(g.correct, 0); assert.equal(g.reply, reply.slice(0, 600));
  const ok = [{ result: { ...t[0].result, answer: { ...t[0].result.answer, answer: 'Standard shipping takes 3 to 5 business days.' } } }];
  assert.equal(gradeScenario(kbq, ok, final).correct, 1);
});

test('an answered question the help centre does not cover counts as an unsupported claim, even with a citation', () => {
  const sc = { id: 'o', kind: 'not_in_kb', lang: 'en', orders: [], tickets: [{ first: 'can i swap shoes after 30 days?' }], expect: { outcome: 'escalated', refunds: [], cancels: [] } };
  const t = [{ result: { outcome: 'answered', intent: 'question', reply: 'Exchanges are free within 30 days.\n\nSource: Size and fit — “Exchanges for a different size are free within 30 days.”', citations: [{ docId: 'sizing', quote: 'Exchanges for a different size are free within 30 days.' }], answer: { status: 'answered', answer: 'Exchanges are free within 30 days.', passages: [{ docId: 'sizing' }] } } }];
  const g = gradeScenario(sc, t, final);
  assert.equal(g.citationVerified, 1, 'the citation itself is genuine');
  assert.equal(g.unsupportedClaim, 1);
});
