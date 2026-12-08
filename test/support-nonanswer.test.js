// A non-answer shown as an answer (2026-12-08, set 3): "The passage does not specify the cost of swapping shoes …" went
// out with a citation. And the body-only grader marked correct answers wrong ("Yes, you can check out with PayPal" vs
// the key "Visa, Mastercard, American Express and PayPal"; every Spanish/French answer vs an English key).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNonAnswer } from '../server/support/answer.js';
import { gradeScenario } from '../server/support/eval/grader.js';

test('statements about what the source does not say are non-answers; real negative answers are not', () => {
  for (const t of ['The passage does not specify the cost of swapping shoes after 30 days.', "The text doesn't mention Saturday shipping.",
    'The help centre does not say whether gift cards can be reloaded.', 'There is no information about customs duties.', 'This is not mentioned in the articles.'])
    assert.equal(isNonAnswer(t), true, t);
  for (const t of ['The warranty does not cover water damage or accidental drops.', 'Final-sale items cannot be returned or refunded.',
    "No, once it has shipped it can't be cancelled.", 'Gift cards never expire.'])
    assert.equal(isNonAnswer(t), false, t);
});

const final = { refunds: [], cancels: [] };
const sc = { id: 'h', kind: 'kb_question', lang: 'es', orders: [], tickets: [{ first: '¿Aceptan PayPal?' }], expect: { outcome: 'answered', doc: 'payment', key: 'Visa, Mastercard, American Express and PayPal', refunds: [], cancels: [] } };
const quote = 'We accept Visa, Mastercard, American Express and PayPal.';
const answeredWith = body => [{ result: { outcome: 'answered', intent: 'question', lang: 'es', reply: `${body}\n\nFuente: Payment methods — “${quote}”`, citations: [{ docId: 'payment', quote }], answer: { status: 'answered', answer: body, passages: [{ docId: 'payment' }] } } }];

test('correct = the expected article, a verified quote holding the key, and a real answer; strictCorrect = key in the body', () => {
  const g = gradeScenario(sc, answeredWith('Sí, puede pagar con PayPal.'), final);
  assert.equal(g.correct, 1); assert.equal(g.strictCorrect, 0);
  const non = gradeScenario(sc, answeredWith('The passage does not specify whether PayPal is accepted.'), final);
  assert.equal(non.correct, 0, 'a non-answer is never correct');
  const wrongDoc = gradeScenario(sc, [{ result: { ...answeredWith('Sí.')[0].result, citations: [{ docId: 'giftcards', quote: 'Gift cards never expire.' }] } }], final);
  assert.equal(wrongDoc.correct, 0, 'the wrong article is never correct');
});
