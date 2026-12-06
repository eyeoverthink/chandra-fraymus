import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUESTIONS } from '../server/media/series.js';
import { checkSelfDesign, draftSelf, selfDesignMessages, isRealPerson } from '../server/cast/self-design.js';

const look = () => Object.fromEntries(QUESTIONS.character.map(q => [q.key, q.key === 'outfit' ? 'a plain grey wool coat over a navy shirt' : `some ${q.key}`]));
const good = () => ({
  identity: { name: 'Mara Quinn', age: '34', presentation: 'woman', history: 'Grew up near the coast and learned to read tide tables before maps.',
    profession: 'research librarian', skills: ['searching', 'summarising', 'cross-checking'], temperament: 'patient', interests: ['maps', 'tea'] },
  look: look(), grounded_in: ['ran 40 research tasks', 'top tool web.search'],
});
const no = async () => false;

test('a draft missing name is refused', async () => {
  const d = good(); delete d.identity.name;
  const r = await checkSelfDesign(d, { takenNames: [], isRealPerson: no });
  assert.equal(r.ok, false); assert.ok(r.problems.some(p => /no name/.test(p)));
});
test('a taken name is refused, case-insensitively', async () => {
  const r = await checkSelfDesign(good(), { takenNames: ['  mara QUINN '], isRealPerson: no });
  assert.ok(r.problems.some(p => /the name .* is taken/.test(p)));
});
test('a real person is refused', async () => {
  const r = await checkSelfDesign(good(), { takenNames: [], isRealPerson: async () => true });
  assert.ok(r.problems.some(p => /is a real person/.test(p)));
});
test('an agent id is not a name', async () => {
  const d = good(); d.identity.name = 'fraymus_prime';
  const r = await checkSelfDesign(d, { takenNames: [], isRealPerson: no, agentId: 'fraymus_prime' });
  assert.ok(r.problems.some(p => /not an agent id/.test(p)));
});
test('a brand in the outfit is refused', async () => {
  const d = good(); d.look.outfit = 'a Nike hoodie and jeans';
  const r = await checkSelfDesign(d, { takenNames: [], isRealPerson: no });
  assert.ok(r.problems.some(p => /brand/i.test(p)));
});
test('empty grounded_in is refused', async () => {
  const d = good(); d.grounded_in = [];
  const r = await checkSelfDesign(d, { takenNames: [], isRealPerson: no });
  assert.ok(r.problems.some(p => /grounded_in/.test(p)));
});
test('a good draft passes', async () => {
  const r = await checkSelfDesign(good(), { takenNames: ['Someone Else'], isRealPerson: no });
  assert.equal(r.ok, true, r.problems.join('; ')); assert.equal(r.identity.name, 'Mara Quinn'); assert.ok(r.lookAnswers.outfit);
});
test('a throwing isRealPerson does not throw out of the check', async () => {
  const r = await checkSelfDesign(good(), { takenNames: [], isRealPerson: async () => { throw new Error('down'); } });
  assert.equal(r.ok, true);
});

const facts = { id: 'ariadne', name: 'Ariadne', role: 'guide', description: 'threads', handWritten: true, topTools: [{ name: 'web.search', count: 3 }], runs: { total: 3, done: 2, error: 1 }, qualityMean: 0.5, memoryThemes: ['insight'] };

test('draftSelf fails twice without throwing', async () => {
  let calls = 0;
  const r = await draftSelf('ariadne', { facts, takenNames: [], isRealPerson: no, chat: async () => { calls++; throw new Error('model down'); } });
  assert.equal(r.ok, false); assert.equal(calls, 2); assert.equal(r.attempts, 2); assert.ok(r.problems.length);
});
test('draftSelf succeeds on the second attempt when feedback fixes it', async () => {
  const seen = [];
  const chat = async (messages) => {
    const text = messages.map(m => m.content).join('\n'); seen.push(text);
    const d = good(); if (!/taken/.test(text)) d.identity.name = 'Taken Person'; else d.identity.name = 'Nora Vale';
    return JSON.stringify(d);
  };
  const r = await draftSelf('ariadne', { facts, takenNames: ['Taken Person'], isRealPerson: no, chat });
  assert.equal(r.ok, true, r.problems.join('; ')); assert.equal(r.attempts, 2); assert.equal(r.identity.name, 'Nora Vale');
  assert.ok(/taken/.test(seen[1]) && !/taken/.test(seen[0]));
});
test('selfDesignMessages speaks as the agent from its facts', () => {
  const m = selfDesignMessages(facts);
  assert.equal(m[0].role, 'system'); assert.match(m[0].content, /fictional person/); assert.match(m[0].content, /Ariadne/); assert.match(m[1].content, /web\.search/);
});
test('isRealPerson reads a library article; never throws', async () => {
  const src = { search: async () => [{ title: 'Taylor Swift', key: 'k' }], intro: async () => 'Taylor Swift (born 1989) is an American singer-songwriter.' };
  assert.equal(await isRealPerson('taylor swift', { source: src }), true);
  const none = { search: async () => [{ title: 'Tea', key: 'k' }], intro: async () => 'Tea is a drink.' };
  assert.equal(await isRealPerson('Mara Quinn', { source: none }), false);
  const bad = { search: async () => { throw new Error('unreachable'); }, intro: async () => '' };
  assert.equal(await isRealPerson('Mara Quinn', { source: bad }), false);
});
