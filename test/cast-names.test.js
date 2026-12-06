// The first live naming run (2026-12-06, 66 agents) gave nine Voss, eight Venn and three Mira Solen: the model never saw
// the names already chosen, and only an exact repeat was refused. These cases are taken from that run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameClash, selfDesignMessages } from '../server/cast/self-design.js';
import { suggestNames, NAME_GROUPS } from '../server/cast/name-pool.js';

test('name ideas never clash with the cast or with each other, change per key, and come from several groups', () => {
  const taken = ['Aoife Byrne', 'Kenji Takahashi', 'Ximena Castillo'];
  const a = suggestNames(taken, 'cantor:1'), b = suggestNames(taken, 'cantor:2');
  assert.equal(a.length, 6);
  for (const n of a) assert.equal(nameClash(n, taken), null, n);
  for (let i = 0; i < a.length; i++) assert.equal(nameClash(a[i], a.filter((_, j) => j !== i)), null, a[i]);
  assert.notDeepEqual(a, b);
  assert.deepEqual(suggestNames(taken, 'cantor:1'), a); // deterministic
  const groupOf = n => Object.keys(NAME_GROUPS).find(g => NAME_GROUPS[g].first.includes(n.split(' ')[0]));
  assert.ok(new Set(a.map(groupOf)).size >= 4);
});

test('ideas are still offered for a cast of 66', () => {
  const taken = [];
  for (let i = 0; i < 66; i++) { const [n] = suggestNames(taken, `agent-${i}:1`, 1); assert.ok(n, `agent ${i} got no idea`); taken.push(n); }
  assert.equal(suggestNames(taken, 'one-more:1').length > 0, true);
});

const firstRun = ['Ariana Voss', 'Elyra Voss', 'Elara Venn', 'Mira Solen', 'Soren Vale'];

test('a surname or first name already in the cast is refused, and so is a one-letter variation', () => {
  assert.match(nameClash('Kaelen Voss', firstRun), /surname "Voss"/);
  assert.match(nameClash('Lira Ven', firstRun), /surname "Ven"/);        // Venn
  assert.match(nameClash('Elira Thorne', firstRun), /first name "Elira"/); // Elyra
  assert.match(nameClash('Mira Solen', firstRun), /is taken/);
  assert.match(nameClash('Soren Kael', firstRun), /first name "Soren"/);
});

test('a genuinely different name passes, and short names are compared exactly', () => {
  assert.equal(nameClash('Tomasz Okafor', firstRun), null);
  assert.equal(nameClash('Ines Duarte', firstRun), null);
  assert.match(nameClash('Kai Lund', ['Kat Lund']), /surname "Lund"/);
  assert.equal(nameClash('Kai Moreno', ['Kat Dube']), null);                // Kai/Kat: 3 letters, not a variation
  assert.equal(nameClash('Tycho', []), null);
});

test('the model is shown the names already in the cast', () => {
  const facts = { id: 'x', name: 'x', role: 'r', description: '', runs: { total: 0, done: 0, error: 0 }, topTools: [], qualityMean: null, memoryThemes: [], handWritten: false };
  const [system] = selfDesignMessages(facts, [], firstRun);
  assert.match(system.content, /Names already in the cast/);
  assert.match(system.content, /Elyra Voss/);
  assert.match(system.content, /from 20 to 70/);
  const [bare] = selfDesignMessages(facts, [], []);
  assert.doesNotMatch(bare.content, /Names already in the cast/);
});
