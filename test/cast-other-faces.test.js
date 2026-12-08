// The other Cast members a face is compared against for the look-alike margin (2026-12-07).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { otherCastFaces } from '../server/media/series.js';

const v = k => Array.from({ length: 4 }, (_, i) => (i === k ? 1 : 0));
const rows = [
  { id: 'cast--me', name: 'Me', faces: { features: [v(0), v(0), v(0)] } },
  { id: 'cast--a', name: 'A', faces: { features: [v(1), v(1), v(1)] } },
  { id: 'cast--b', name: 'B', faces: { features: [v(2)] } },          // too few references to judge against
  { id: 'cast--c', name: 'C', faces: null },
];

test('every other Cast member with enough face references, never the person themself', () => {
  const o = otherCastFaces('cast--me', { all: () => rows });
  assert.deepEqual(o.map(x => x.name), ['A']);
  assert.equal(o[0].refs.length, 3);
});

test('a broken source gives no comparisons rather than failing the check', () => {
  assert.deepEqual(otherCastFaces('cast--me', { all: () => { throw new Error('db gone'); } }), []);
});
