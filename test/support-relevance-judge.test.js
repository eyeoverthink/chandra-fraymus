// The relevance judge (2026-12-08): the word-coverage rule rejected 23 of 30 casually worded answerable held-out
// questions ("Do you guys take Amex?"), so when it fails the model is asked one narrow yes/no question instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerQuestion, relevanceMessages, readVerdict } from '../server/support/answer.js';
import { KB_DOCS } from '../server/support/eval/fixture.js';

const doc = id => { const d = KB_DOCS.find(x => x.id === id); return { docId: d.id, title: d.title, text: d.text, chunkId: `${id}-1`, score: 1 }; };
const kbOf = id => ({ search: () => [doc(id)] });
/** A model stand-in: answers with `quote`, judges relevance with `verdict`, and counts relevance calls. */
function model(quote, verdict) {
  const calls = { relevance: 0 };
  const chat = async msgs => {
    const sys = msgs[0].content;
    if (sys.startsWith('[task:relevance]')) { calls.relevance++; return verdict; }
    return `OBS[K1]: "${quote}"\nANSWER: ${quote}`;
  };
  chat.calls = calls;
  return chat;
}

test('a casually worded question the word rule misses is answered when the judge says the passage answers it', async () => {
  const chat = model('We accept Visa, Mastercard, American Express and PayPal.', 'YES');
  const r = await answerQuestion({ question: 'Do you guys take Amex?', kb: kbOf('payment'), chat });
  assert.equal(r.status, 'answered'); assert.equal(chat.calls.relevance, 1);
});

test('a near miss is still escalated when the judge says no', async () => {
  const chat = model('Express shipping takes 1 to 2 business days and costs $12.', 'NO');
  const r = await answerQuestion({ question: 'Can I get express shipping to Australia?', kb: kbOf('shipping'), chat });
  assert.equal(r.status, 'escalate'); assert.match(r.why, /does not answer the question/);
});

test('when the word rule already covers the question, no judge call is made', async () => {
  const chat = model('Express shipping takes 1 to 2 business days and costs $12.', 'NO');
  const r = await answerQuestion({ question: 'How much does express shipping cost?', kb: kbOf('shipping'), chat });
  assert.equal(r.status, 'answered'); assert.equal(chat.calls.relevance, 0);
});

test('the judge is asked one narrow question and only a clear yes counts', () => {
  const m = relevanceMessages({ question: 'Do you take Amex?', quotes: ['We accept American Express.'] });
  assert.match(m[0].content, /^\[task:relevance\]/); assert.match(m[1].content, /Do you take Amex\?/); assert.match(m[1].content, /American Express/);
  for (const [raw, want] of [['YES', true], ['Yes.', true], ['yes, it does', true], ['NO', false], ['No.', false], ['Maybe', false], ['', false], ['YES but also NO', false]]) assert.equal(readVerdict(raw), want, raw);
});

test('a judge that errors escalates rather than answering', async () => {
  const chat = async msgs => { if (msgs[0].content.startsWith('[task:relevance]')) throw new Error('pool busy'); return 'OBS[K1]: "We accept Visa, Mastercard, American Express and PayPal."\nANSWER: yes'; };
  const r = await answerQuestion({ question: 'Do you guys take Amex?', kb: kbOf('payment'), chat });
  assert.equal(r.status, 'escalate');
});
