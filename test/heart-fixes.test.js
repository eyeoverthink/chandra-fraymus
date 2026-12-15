// Heart and its bridges, fixed 2026-12-10 (F:\Claude-Work\persona-emotion-re\REPORT.md §1.2 and §2):
// H1 a lone emoji counted twice, H2 '❤️' never matched, H3 the caps check slid onto the wrong word after a token
// that cleans to nothing, B1 the sensory bridge read a field Heart never returns, B2 MemoryBridge had no
// store()/recall() though two callers used them, B3 feel() had no valence though callers read it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { analyze, Heart } from '../server/fraymus/intelligence/heart.js';
import { MemoryBridge } from '../server/fraymus/intelligence/memory-bridge.js';
import { SCHEMAS } from '../server/fraymus/entities/schemas.js';

migrateWorkspaces();
const { setSensoryHeart, readSensorySignals } = await import('../server/intelligence/sensory-bridge.js');

test('H1: a lone emoji scores once (1.2), as an emoji inside a word does', () => {
  assert.equal(analyze('😊').scores.joy, 1.2);
  assert.equal(analyze('💕').scores.love, 1.2);
  assert.equal(analyze('yay😊').scores.joy, 1.2);
  assert.equal(analyze('😊😊').scores.joy, 2.4, 'two emoji in one token count twice');
});

test("H2: '❤️' (heart + VS-16) scores love, as the bare '❤' does", () => {
  assert.equal(analyze('❤️').scores.love, 1.2);
  assert.equal(analyze('❤').scores.love, 1.2);
  assert.equal(analyze('thanks ❤️').primary, 'love');
});

test('H3: a token that cleans to nothing does not move the caps boost onto another word', () => {
  assert.equal(analyze('AWESOME').scores.joy, 1.5);
  assert.equal(analyze('great — AWESOME').scores.joy, 1.5);
  assert.equal(analyze('— — AWESOME').scores.joy, 1.5);
  assert.deepEqual(analyze('ok — HAPPY').triggers.map(t => t.word), ['HAPPY']);
});

test('unchanged behaviour: amplifiers, negation, exclamations, sarcasm', () => {
  assert.equal(analyze('very happy').scores.joy, 1.6);
  const neg = analyze('not happy'); assert.equal(neg.scores.joy, 0); assert.equal(neg.scores.sadness, 0.4);
  assert.ok(Math.abs(analyze('happy!').scores.joy - 1.15) < 1e-9);
  assert.equal(analyze('yeah right').sarcasm, true);
});

test('B3: feel() returns valence (the sentiment) for callers that read it', () => {
  const f = new Heart(null).feel('I am so happy today');
  assert.equal(f.valence, f.sentiment);
  assert.ok(f.valence > 0);
});

test('B4: HeartReadings lists the compounds field it is written with', () => {
  assert.ok(SCHEMAS.HeartReadings.fields.includes('compounds'));
});

test('B2: MemoryBridge.store/recall exist and reach Vertiso; with no Vertiso they do nothing', async () => {
  const calls = [];
  const vertiso = { store: async a => { calls.push(['store', a]); return { stored: true }; }, recallGlobal: async a => { calls.push(['recall', a]); return [{ content: 'x' }]; } };
  const mb = new MemoryBridge(vertiso);
  assert.deepEqual(await mb.store('analytics_insight:pattern:1', { lift: 0.2 }, { provenance: 'measured', type: 'analytics' }), { stored: true });
  const [, s] = calls[0];
  assert.equal(s.agentId, 'fraymus-intelligence');
  assert.equal(s.namespace, 'analytics');
  assert.equal(s.provenance, 'measured');
  assert.match(s.content, /^\[analytics_insight:pattern:1\] \{"lift":0.2\}$/);
  assert.deepEqual(await mb.recall('distribution performance x', 3), [{ content: 'x' }]);
  assert.deepEqual(calls[1][1], { query: 'distribution performance x', limit: 3, minSimilarity: 0.3 });
  assert.equal(await new MemoryBridge(null).store('k', 'v'), null);
  assert.equal(await mb.store('', 'v'), null, 'no key, no write');
});

test("B1: the sensory bridge's emotion channel reads Heart's real intensityAvg", () => {
  setSensoryHeart({ recentMood: () => ({ readings: 5, intensityAvg: 0.82 }) });
  assert.equal(readSensorySignals().emotion, 0.82);
  setSensoryHeart({ recentMood: () => ({ readings: 0 }) });
  assert.equal(readSensorySignals().emotion, 0.3, 'no readings: the 0.3 resting value');
  setSensoryHeart(null);
});
