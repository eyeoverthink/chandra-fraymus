// Paired bake-off verdicts (server/forge/paired.js). Pure: no server, no GPU, no app-bench.
import test from 'node:test';
import assert from 'node:assert/strict';

const { pairedVerdict } = await import('../server/forge/paired.js');

const rows = (pairs, extra = {}) => pairs.map(([spec, pass]) => ({ spec, pass, status: 'completed', ...extra }));
const names = n => Array.from({ length: n }, (_, i) => `s${i}`);

test('six wins, zero losses is better', () => {
  const n = names(6);
  const v = pairedVerdict(rows(n.map(s => [s, false])), rows(n.map(s => [s, true])));
  assert.equal(v.n, 6); assert.equal(v.wins, 6); assert.equal(v.losses, 0);
  assert.ok(v.p < 0.05, `p ${v.p}`);
  assert.equal(v.verdict, 'better');
});

test('six losses, zero wins is worse', () => {
  const n = names(6);
  const v = pairedVerdict(rows(n.map(s => [s, true])), rows(n.map(s => [s, false])));
  assert.equal(v.losses, 6); assert.equal(v.verdict, 'worse');
});

test('one win, one loss is inconclusive', () => {
  const v = pairedVerdict(rows([['a', false], ['b', true]]), rows([['a', true], ['b', false]]));
  assert.equal(v.wins, 1); assert.equal(v.losses, 1); assert.equal(v.verdict, 'inconclusive');
});

test('a spec the candidate never finished is unpaired, not a loss', () => {
  const v = pairedVerdict(rows([['a', true], ['b', true]]), rows([['a', true]]));
  assert.deepEqual(v.unpaired, ['b']);
  assert.equal(v.n, 1); assert.equal(v.losses, 0); assert.equal(v.ties, 1);
});

test('a spec missing from the base is unpaired too', () => {
  const v = pairedVerdict(rows([['a', true]]), rows([['a', true], ['c', true]]));
  assert.deepEqual(v.unpaired, ['c']); assert.equal(v.n, 1);
});

test('a present row that failed to plan or build is a failure, not unpaired', () => {
  const base = rows([['a', true]]);
  const cand = [{ spec: 'a', pass: false, status: 'plan_failed' }];
  const v = pairedVerdict(base, cand);
  assert.deepEqual(v.unpaired, []); assert.equal(v.n, 1); assert.equal(v.losses, 1);
});

test('rows pair by name when spec is absent', () => {
  const v = pairedVerdict([{ name: 'a', pass: false }], [{ name: 'a', pass: true }]);
  assert.equal(v.n, 1); assert.equal(v.wins, 1);
});

test('all ties give p 1 and inconclusive', () => {
  const n = names(5);
  const v = pairedVerdict(rows(n.map(s => [s, true])), rows(n.map(s => [s, true])));
  assert.equal(v.ties, 5); assert.equal(v.p, 1); assert.equal(v.verdict, 'inconclusive');
});

test('seeded rows score by passing seeds', () => {
  const seeded = (pass) => ['a', 'b', 'c'].flatMap(spec => [1, 2, 3].map(seed => ({ spec, seed, pass, status: 'completed' })));
  const v = pairedVerdict(seeded(false), seeded(true));
  assert.equal(v.n, 3); assert.equal(v.wins, 3); assert.equal(v.losses, 0);
  assert.deepEqual(v.baseScores, [0, 0, 0]); assert.deepEqual(v.candScores, [3, 3, 3]);
});

test('nine wins two losses is not yet better', () => {
  const n = names(11);
  const base = n.map((s, i) => [s, i >= 9]);   // wins on 0-8, losses on 9-10
  const cand = n.map((s, i) => [s, i < 9]);
  const v = pairedVerdict(rows(base), rows(cand));
  assert.equal(v.wins, 9); assert.equal(v.losses, 2);
  assert.equal(v.verdict, 'inconclusive');
});

test('a row served off-host unpairs its spec on both sides', () => {
  const n = names(6);
  const cand = rows(n.map(s => [s, true])).map((r, i) => (i < 2 ? { ...r, offHost: true } : r));
  const v = pairedVerdict(rows(n.map(s => [s, false])), cand, { isOffHost: r => r.offHost === true });
  assert.equal(v.n, 4); assert.equal(v.wins, 4);
  assert.deepEqual(v.offHost, ['s0', 's1']);
  assert.deepEqual(v.unpaired, ['s0', 's1']);
  // an off-host base row unpairs too
  const v2 = pairedVerdict(rows(n.map(s => [s, false])).map((r, i) => (i === 5 ? { ...r, offHost: true } : r)), rows(n.map(s => [s, true])), { isOffHost: r => r.offHost === true });
  assert.equal(v2.n, 5); assert.deepEqual(v2.offHost, ['s5']);
  // without the predicate nothing changes
  assert.equal(pairedVerdict(rows(n.map(s => [s, false])), cand).n, 6);
});
