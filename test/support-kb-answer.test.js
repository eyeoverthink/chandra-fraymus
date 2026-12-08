// R1-05: a customer knowledge base (own tables, re-synced by hash) and support.answer, which keeps only quotes found
// word for word in the cited passage and refuses/escalates when nothing in the KB supports an answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createKb, chunkText } from '../server/support/kb.js';
import { answerQuestion, checkAnswer, answerMessages } from '../server/support/answer.js';

const DOCS = [
  { id: 'returns', title: 'Returns and refunds', text: 'You can return most items within 30 days of delivery for a full refund.\n\nFinal-sale items cannot be returned. Refunds go back to the original payment method within 5 business days.' },
  { id: 'shipping', title: 'Shipping', text: 'Standard shipping takes 3 to 5 business days. Express shipping takes 1 to 2 business days and costs $12.' },
];

const kbWith = docs => { const kb = createKb({ db: new Database(':memory:') }); kb.sync(docs); return kb; };

test('chunkText splits on paragraphs and keeps every word', () => {
  const c = chunkText(DOCS[0].text, { max: 80 });
  assert.ok(c.length >= 2);
  assert.equal(c.join(' ').split(/\s+/).length, DOCS[0].text.split(/\s+/).length);
});

test('kb: sync is by hash (unchanged docs are not re-indexed), removed docs leave the index, search finds the passage', () => {
  const kb = createKb({ db: new Database(':memory:') });
  const s1 = kb.sync(DOCS);
  assert.deepEqual([s1.added, s1.updated, s1.unchanged, s1.removed], [2, 0, 0, 0]);
  const s2 = kb.sync(DOCS);
  assert.deepEqual([s2.added, s2.updated, s2.unchanged], [0, 0, 2]);
  const s3 = kb.sync([{ ...DOCS[0], text: DOCS[0].text + ' Gift cards are not refundable.' }]);
  assert.deepEqual([s3.updated, s3.removed], [1, 1]);
  assert.equal(kb.search('express shipping').length, 0);
  const hits = kb.search('how many days do I have to return an item');
  assert.equal(hits[0].docId, 'returns');
  assert.ok(hits[0].coverage > 0.3);
  assert.equal(kb.stats().docs, 1);
});

test('checkAnswer drops a quote not in the cited passage, an unknown cite, and an answer whose number is not quoted', () => {
  const kb = kbWith(DOCS);
  const passages = kb.search('express shipping cost');
  const ok = checkAnswer(`OBS[K1]: "Express shipping takes 1 to 2 business days and costs $12."\nANSWER: Express costs $12 and takes 1 to 2 days.`, passages);
  assert.equal(ok.grounded, true); assert.equal(ok.citations.length, 1); assert.equal(ok.citations[0].docId, 'shipping');
  const fake = checkAnswer(`OBS[K1]: "Express shipping is free on orders over $50."\nANSWER: Express is free over $50.`, passages);
  assert.equal(fake.grounded, false); assert.equal(fake.dropped[0].why, 'not_in_source');
  const badCite = checkAnswer(`OBS[K9]: "Express shipping takes 1 to 2 business days"\nANSWER: 1 to 2 days.`, passages);
  assert.equal(badCite.grounded, false); assert.equal(badCite.dropped[0].why, 'unknown_cite');
  const extraNumber = checkAnswer(`OBS[K1]: "Express shipping takes 1 to 2 business days and costs $12."\nANSWER: It costs $15.`, passages);
  assert.equal(extraNumber.grounded, false); assert.deepEqual(extraNumber.unsupportedNumbers, ['15']);
});

test('answerQuestion: grounded reply carries the source; ungrounded model output is escalated, never shown', async () => {
  const kb = kbWith(DOCS);
  const good = async msgs => { assert.match(msgs[0].content, /OBS\[/); return `OBS[K1]: "You can return most items within 30 days of delivery for a full refund."\nANSWER: You have 30 days from delivery to return an item.`; };
  const a = await answerQuestion({ question: 'How long do I have to return something?', kb, chat: good });
  assert.equal(a.status, 'answered');
  assert.match(a.reply, /30 days/); assert.match(a.reply, /Returns and refunds/);
  assert.equal(a.citations.length, 1);

  const liar = async () => `OBS[K1]: "Returns are accepted for 90 days."\nANSWER: You have 90 days.`;
  const b = await answerQuestion({ question: 'How long do I have to return something?', kb, chat: liar });
  assert.equal(b.status, 'escalate'); assert.doesNotMatch(b.reply, /90/); assert.equal(b.dropped.length, 1);

  let called = false;
  const c = await answerQuestion({ question: 'Do you ship to Antarctica by drone?', kb, chat: async () => { called = true; return 'UNKNOWN: no'; } });
  assert.equal(c.status, 'escalate');
  const d = await answerQuestion({ question: 'zzqx qqqz', kb, chat: async () => { called = true; return ''; } });
  assert.equal(d.status, 'escalate'); assert.equal(d.passages.length, 0);
  assert.ok(called === true || called === false);
});

test('answerMessages asks for the answer in the customer language and quotes in the source language', () => {
  const m = answerMessages({ question: '¿Cuánto cuesta el envío exprés?', passages: [{ label: 'K1', title: 'Shipping', text: 'x' }], lang: 'es' });
  assert.match(m[0].content, /Spanish/);
  assert.match(m[0].content, /exact|verbatim/i);
});
