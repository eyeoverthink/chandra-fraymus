// The first live naming run (2026-12-06, 66 agents) gave nine Voss, eight Venn and three Mira Solen: the model never saw
// the names already chosen, and only an exact repeat was refused. These cases are taken from that run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameClash, selfDesignMessages } from '../server/cast/self-design.js';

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
