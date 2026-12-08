// Meaning-based search as the last resort (2026-12-08): 5 of 13 remaining held-out misses found no passage even after
// a query rewrite ("my headphones died after 18 months, are they still covered?").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createKb } from '../server/support/kb.js';
import { answerQuestion } from '../server/support/answer.js';
import { KB_DOCS } from '../server/support/eval/fixture.js';

// a stand-in embedder: one dimension per topic, so similarity is exact and easy to reason about
const TOPICS = [['warranty', /warrant|covered|died|broke|defect|guarantee/i], ['shipping', /ship|deliver|express/i], ['payment', /pay|card|charged|visa|paypal/i], ['sizing', /size|shoe|sneaker|fit/i]];
const vec = t => { const v = TOPICS.map(([, re]) => (re.test(t) ? 1 : 0)); const n = Math.hypot(...v) || 1; return Float32Array.from(v.map(x => x / n)); };
function embedder() {
  const calls = { document: 0, query: 0 };
  return { calls, embed: async (texts, { kind }) => { calls[kind] += texts.length; return { vectors: texts.map(t => (t ? vec(t) : new Float32Array(TOPICS.length))) }; } };
}
const kbWith = e => { const kb = createKb({ db: new Database(':memory:'), embedder: e }); kb.sync(KB_DOCS); return kb; };

test('semantic search finds the article by meaning when no words are shared, and caches the article vectors', async () => {
  const e = embedder(), kb = kbWith(e);
  assert.equal(kb.search('my headphones died after 18 months, still ok?').length, 0, 'no shared words');
  const hits = await kb.semanticSearch('my headphones died after 18 months, still ok?');
  assert.equal(hits[0].docId, 'warranty'); assert.equal(hits[0].via, 'embedding'); assert.ok(hits[0].similarity >= 0.5);
  const docsEmbedded = e.calls.document;
  await kb.semanticSearch('does it work for the sneakers?');
  assert.equal(e.calls.document, docsEmbedded, 'article vectors are cached');
});

test('nothing similar enough means no passage; no embedder means no semantic search', async () => {
  const kb = kbWith(embedder());
  assert.deepEqual(await kb.semanticSearch('what is the meaning of life?'), []);
  const plain = createKb({ db: new Database(':memory:') }); plain.sync(KB_DOCS);
  assert.deepEqual(await plain.semanticSearch('my headphones died'), []);
});

test('answerQuestion uses the semantic search only after words and the rewrite found nothing; checks still apply', async () => {
  const kb = kbWith(embedder());
  const chat = async msgs => {
    const sys = msgs[0].content;
    if (sys.startsWith('[task:rewrite-query]')) return 'electronics broken after 18 months';
    if (sys.startsWith('[task:relevance]')) return 'YES';
    return 'OBS[K1]: "All electronics carry a 2-year limited warranty against manufacturing defects."\nANSWER: Yes, it has a 2-year limited warranty.';
  };
  const r = await answerQuestion({ question: 'my headphones died after 18 months, still ok?', kb, chat });
  assert.equal(r.status, 'answered'); assert.equal(r.passages[0].docId, 'warranty'); assert.equal(r.searchedBy, 'embedding');
});
