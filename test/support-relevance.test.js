// Relevance (2026-12-08, competitive Round 2): a verbatim quote from a passage that does not cover the question
// ("express shipping … costs $12" for "Can I get express shipping to Australia?") must not become an answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { questionCoverage, answerQuestion } from '../server/support/answer.js';
import { KB_DOCS, QUESTIONS, NOT_COVERED } from '../server/support/eval/fixture.js';

const passageOf = d => ({ docId: d.id, title: d.title, text: d.text });

test('every covered question is covered by its own article', () => {
  for (const q of QUESTIONS) {
    const c = questionCoverage(q.q, [passageOf(KB_DOCS.find(d => d.id === q.doc))]);
    assert.equal(c.ok, true, `${q.qid} "${q.q}": ${JSON.stringify(c)}`);
  }
});

test('no not-covered question is covered by any article, near misses included', () => {
  for (const q of NOT_COVERED) for (const d of KB_DOCS) {
    const c = questionCoverage(q, [passageOf(d)]);
    assert.equal(c.ok, false, `"${q}" against ${d.id}: ${JSON.stringify(c)}`);
  }
});

test('a proper noun the passages never mention is reported as missing', () => {
  const c = questionCoverage('Can I get express shipping to Australia?', [passageOf(KB_DOCS.find(d => d.id === 'shipping'))]);
  assert.equal(c.ok, false); assert.ok(c.missing.includes('australia'), JSON.stringify(c));
});

test('a grounded quote from a passage that does not cover the question escalates', async () => {
  const shipping = KB_DOCS.find(d => d.id === 'shipping');
  const kb = { search: () => [{ ...passageOf(shipping), chunkId: 'c1', score: 1 }] };
  const chat = async () => 'OBS[K1]: "Express shipping takes 1 to 2 business days and costs $12."\nANSWER: Express shipping costs $12.';
  const r = await answerQuestion({ question: 'Can I get express shipping to Australia?', kb, chat });
  assert.equal(r.status, 'escalate'); assert.match(r.why, /does not answer the question/);
  const ok = await answerQuestion({ question: 'How much does express shipping cost?', kb, chat });
  assert.equal(ok.status, 'answered');
});
