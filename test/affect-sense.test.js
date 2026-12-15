// What an agent senses before a task (server/affect/sense.js): a remembered feeling found by meaning (vectors), by the
// exact task, or by shared words when there are no vectors; how new the task is; the run's quality without a model; and
// how the run hooks use them. Vectors are injected, so no embedding model is needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { db } from '../server/db.js';

migrateWorkspaces();
const { senseTask, runQuality, wordSimilarity, MEANING_MATCH, NOVELTY_MIN_HISTORY } = await import('../server/affect/sense.js');
const { applyAffect, loadAffect } = await import('../server/affect/store.js');
const { affectRunStart, affectRunEnd } = await import('../server/affect/hooks.js');
const { runOutcomeEvent } = await import('../server/affect/appraiser.js');
const { storeMemory } = await import('../server/fleet/agent-memory.js');
const { deterministicSignals } = await import('../server/intelligence/outcome-scorer.js');

const tag = `sense-${Date.now()}`;
const T0 = 1_800_000_000_000;
const fail = task => runOutcomeEvent({ status: 'failed', errorKind: 'external', task });
const markerId = (agent, context) => db.prepare("SELECT id, value FROM agent_memories WHERE agent_id = ? AND category = 'somatic'").all(agent).find(r => JSON.parse(r.value).context === context)?.id;
const never = () => new Promise(() => {});

test('word similarity: shared content words, stop-words ignored', () => {
  assert.equal(wordSimilarity('deploy the site to the vps', 'deploy the site to the vps'), 1);
  assert.equal(wordSimilarity('deploy the site', 'bake a cake'), 0);
  assert.equal(wordSimilarity('', 'x'), 0);
  assert.ok(wordSimilarity('deploy the site to the vps', 'push the site to the vps tonight') > 0.3);
});

test('quality without a model: a plain answer is a modest success; narration lowers it; concrete results and tools raise it', () => {
  assert.equal(runQuality({ concreteness: 0, toolCalls: 0, metaRatio: 0 }), 0.6);
  assert.ok(runQuality({ concreteness: 0, toolCalls: 0, metaRatio: 1 }) < 0.5, 'all "I will …": below the poor-result line');
  assert.ok(runQuality({ concreteness: 1, toolCalls: 3, metaRatio: 0 }) >= 0.9);
  assert.equal(runQuality(null), null);
  // the real signals on two replies
  const talk = runQuality(deterministicSignals({ reply: "I will look into it. Let me check the logs first. I'll then plan to fix it." }));
  const done = runQuality(deterministicSignals({ reply: 'Fixed: server.js returned 503 because the port was 8080; measured 42 ms after the change.' }));
  assert.ok(talk < 0.5 && done > 0.7, `talk ${talk}, done ${done}`);
});

test('nothing to sense from: no markers, little history, and the vector source is not even asked', async () => {
  let asked = 0;
  const r = await senseTask(`${tag}-empty`, 'anything at all', { cosines: async () => { asked++; return null; } });
  assert.deepEqual(r, { marker: null, markerBy: null, similarity: null, similarityBy: null });
  assert.equal(asked, 0);
});

test('a remembered feeling: the exact task first, then by meaning, then by shared words; unrelated finds none', async () => {
  const agent = `${tag}-recall`;
  const A = 'push the website live on the server', B = 'bake bread for the team picnic';
  applyAffect(agent, [fail(A), fail(A)], { markContext: A, now: T0 });
  applyAffect(agent, [runOutcomeEvent({ status: 'done', quality: 0.95, task: B })], { markContext: B, now: T0 + 1 });
  const idA = markerId(agent, A), idB = markerId(agent, B);
  assert.ok(idA && idB);

  const exact = await senseTask(agent, A, { cosines: async () => null });
  assert.equal(exact.markerBy, 'hash'); assert.equal(exact.marker.context, A);

  // different words, same meaning: only vectors can see it
  const task = 'deploy the site to the vps';
  assert.ok(wordSimilarity(task, A) < 0.3, 'the words alone do not match');
  const meaning = await senseTask(agent, task, { cosines: async () => new Map([[idA, MEANING_MATCH + 0.05], [idB, 0.1]]) });
  assert.equal(meaning.markerBy, 'meaning'); assert.equal(meaning.marker.context, A);
  assert.equal(meaning.marker.emotion, 'fear');
  const noVectors = await senseTask(agent, task, { cosines: async () => null });
  assert.equal(noVectors.marker, null, 'without vectors that match is not found');
  const weak = await senseTask(agent, task, { cosines: async () => new Map([[idA, MEANING_MATCH - 0.1]]) });
  assert.equal(weak.marker, null, 'below the meaning threshold');

  const words = await senseTask(agent, 'push the website live on the new server', { cosines: async () => null });
  assert.equal(words.markerBy, 'words'); assert.equal(words.marker.context, A);
});

test('novelty: highest similarity to what the agent knows, by meaning when most of it has vectors, else by words', async () => {
  const agent = `${tag}-novel`;
  const facts = ['invoice the acme account', 'renew the domain names', 'water the office plants', 'back up the photo library', 'order printer toner', 'book the team offsite'];
  facts.forEach((f, i) => storeMemory(agent, 'interaction', `task:${i}`, f));
  assert.ok(facts.length >= NOVELTY_MIN_HISTORY);
  const ids = db.prepare("SELECT id FROM agent_memories WHERE agent_id = ? AND category = 'interaction' ORDER BY id").all(agent).map(r => r.id);

  const byMeaning = await senseTask(agent, 'pay the acme bill', { cosines: async () => new Map(ids.map((id, i) => [id, i === 0 ? 0.91 : 0.2])) });
  assert.equal(byMeaning.similarityBy, 'meaning'); assert.equal(byMeaning.similarity, 0.91);
  const partial = await senseTask(agent, 'pay the acme bill', { cosines: async () => new Map([[ids[0], 0.91]]) });
  assert.equal(partial.similarityBy, 'words', 'too few vectors: words, so unembedded memories do not read as new');
  const byWords = await senseTask(agent, 'renew the domain names', { cosines: async () => null });
  assert.equal(byWords.similarityBy, 'words'); assert.equal(byWords.similarity, 1);
  const fresh = await senseTask(agent, 'compose a sonnet about volcanoes', { cosines: async () => null });
  assert.equal(fresh.similarity, 0);
});

test('a slow embedding model never holds a run: after the timeout, words', async () => {
  const agent = `${tag}-novel`;
  const t = Date.now();
  const r = await senseTask(agent, 'renew the domain names', { cosines: never, timeoutMs: 150 });
  assert.ok(Date.now() - t < 1500, `${Date.now() - t} ms`);
  assert.equal(r.similarityBy, 'words');
});

test('run start: a new kind of task wakes novelty, a remembered fear echoes; the result says how it was sensed', async () => {
  const agent = { id: `${tag}-start` };
  const r = await affectRunStart(agent, { task: 'compose a sonnet', now: T0, sense: async () => ({ marker: null, markerBy: null, similarity: 0.05, similarityBy: 'meaning' }) });
  assert.ok(r.applied.some(a => a.type === 'novel_input'));
  assert.deepEqual(r.sensed, { markerBy: null, similarity: 0.05, similarityBy: 'meaning' });
  const fearMarker = { context: 'deploy', valence: -0.6, emotion: 'fear', intensity: 0.7 };
  const r2 = await affectRunStart({ id: `${tag}-start2` }, { task: 'deploy the site', now: T0, sense: async () => ({ marker: fearMarker, markerBy: 'meaning', similarity: 0.6, similarityBy: 'meaning' }) });
  assert.deepEqual(r2.applied.map(a => a.type), ['gut_feeling']);
  assert.equal(await affectRunStart({ id: `${tag}-start3` }, { task: 'x', sense: async () => ({ marker: null, similarity: 0.6 }) }), null, 'nothing felt');
});

test('run end: a poor reply is a poor result (sadness), a strong one joy or pride; a failure ignores quality', () => {
  const poor = affectRunEnd({ id: `${tag}-q1` }, { task: 'write the summary', status: 'done', quality: 0.1, now: T0 });
  assert.deepEqual(poor.applied.map(a => a.type), ['poor_result']);
  assert.equal(loadAffect(`${tag}-q1`).affect.dominant().name, 'sadness');
  const good = affectRunEnd({ id: `${tag}-q2` }, { task: 'write the summary', status: 'done', quality: 0.95, now: T0 });
  assert.deepEqual(good.applied.map(a => a.type), ['goal_progress']);
  assert.ok(['joy', 'pride'].includes(loadAffect(`${tag}-q2`).affect.dominant().name));
  const failed = affectRunEnd({ id: `${tag}-q3` }, { task: 'write the summary', status: 'error', quality: 0.99, now: T0 });
  assert.deepEqual(failed.applied.map(a => a.type), ['goal_blocked']);
});
