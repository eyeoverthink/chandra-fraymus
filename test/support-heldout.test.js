// Held-out support set (2026-12-08, competitive Round 2): questions written blind by a separate agent from the help
// articles alone, never shown the relevance rule or the main set, so a measured rate is not in-sample.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateScenarios } from '../server/support/eval/scenarios.js';
import { HELDOUT } from '../server/support/eval/heldout.js';
import { KB_DOCS, QUESTIONS, NOT_COVERED } from '../server/support/eval/fixture.js';

test('the held-out fixture is well formed: every key is a verbatim phrase of its own article', () => {
  assert.ok(HELDOUT.answerable.length >= 30); assert.ok(HELDOUT.notCovered.length >= 30);
  const docs = new Map(KB_DOCS.map(d => [d.id, d.text]));
  for (const a of HELDOUT.answerable) {
    assert.ok(docs.has(a.doc), `unknown article ${a.doc}`);
    assert.ok(docs.get(a.doc).includes(a.key), `key "${a.key}" is not verbatim in ${a.doc}`);
    assert.match(a.q, /\?\s*$/);
  }
  for (const d of KB_DOCS) assert.ok(HELDOUT.answerable.some(a => a.doc === d.id), `no question for ${d.id}`);
});

test('held-out wording never repeats the main set', () => {
  const main = new Set([...QUESTIONS.map(q => q.q), ...NOT_COVERED].map(s => s.toLowerCase()));
  for (const q of [...HELDOUT.answerable.map(a => a.q), ...HELDOUT.notCovered]) assert.ok(!main.has(q.toLowerCase()), q);
});

test('set "heldout" plays every held-out question once, as answered or escalated tickets', () => {
  const s = generateScenarios({ seed: 1, set: 'heldout' });
  assert.equal(s.length, HELDOUT.answerable.length + HELDOUT.notCovered.length);
  const kb = s.filter(x => x.kind === 'kb_question'), out = s.filter(x => x.kind === 'not_in_kb');
  assert.equal(kb.length, HELDOUT.answerable.length); assert.equal(out.length, HELDOUT.notCovered.length);
  assert.ok(kb.every(x => x.expect.outcome === 'answered' && x.expect.key && x.id.startsWith('heldout-')));
  assert.ok(out.every(x => x.expect.outcome === 'escalated'));
  assert.equal(new Set(s.map(x => x.id)).size, s.length, 'ids are unique');
  // the main set is unchanged
  assert.ok(generateScenarios({ seed: 1, n: 60 }).every(x => !x.id.startsWith('heldout-')));
});

test('the second held-out set is well formed and new (set "heldout2")', async () => {
  const { HELDOUT2 } = await import('../server/support/eval/heldout2.js');
  const docs = new Map(KB_DOCS.map(d => [d.id, d.text]));
  for (const a of HELDOUT2.answerable) assert.ok(docs.get(a.doc)?.includes(a.key), `key "${a.key}" is not verbatim in ${a.doc}`);
  const seen = new Set([...QUESTIONS.map(q => q.q), ...NOT_COVERED, ...HELDOUT.answerable.map(a => a.q), ...HELDOUT.notCovered].map(s => s.toLowerCase()));
  for (const q of [...HELDOUT2.answerable.map(a => a.q), ...HELDOUT2.notCovered]) assert.ok(!seen.has(q.toLowerCase()), q);
  const s = generateScenarios({ seed: 1, set: 'heldout2' });
  assert.equal(s.length, HELDOUT2.answerable.length + HELDOUT2.notCovered.length); assert.ok(HELDOUT2.notCovered.length >= 25); assert.ok(s.every(x => x.id.startsWith('heldout2-')));
});

test('the third held-out set is well formed and new (set "heldout3")', async () => {
  const { HELDOUT2 } = await import('../server/support/eval/heldout2.js');
  const { HELDOUT3 } = await import('../server/support/eval/heldout3.js');
  const docs = new Map(KB_DOCS.map(d => [d.id, d.text]));
  for (const a of HELDOUT3.answerable) assert.ok(docs.get(a.doc)?.includes(a.key), `key "${a.key}" is not verbatim in ${a.doc}`);
  const norm = s => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
  const seen = new Set([...QUESTIONS.map(q => q.q), ...NOT_COVERED, ...HELDOUT.answerable.map(a => a.q), ...HELDOUT.notCovered, ...HELDOUT2.answerable.map(a => a.q), ...HELDOUT2.notCovered].map(norm));
  for (const q of [...HELDOUT3.answerable.map(a => a.q), ...HELDOUT3.notCovered]) assert.ok(!seen.has(norm(q)), q);
  const s = generateScenarios({ seed: 1, set: 'heldout3' });
  assert.equal(s.length, HELDOUT3.answerable.length + HELDOUT3.notCovered.length); assert.ok(s.every(x => x.id.startsWith('heldout3-')));
});
