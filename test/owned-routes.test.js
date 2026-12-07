import test from 'node:test';
import assert from 'node:assert/strict';
import { induce, match, bestMatch, learnFrames, sameCall, frameText, MAX_SLOT_TOKENS } from '../server/fleet/owned-routes.js';

const ex = (task, tool, args) => ({ task, tool, args });

test('two map requests give a frame whose argument is a template over the slot', () => {
  const f = induce(
    ex('build a 3d map of downtown Seattle', 'world.create', { request: 'a 3d map of downtown Seattle' }),
    ex('build a 3d map of Pike Place Market in Seattle', 'world.create', { request: 'a 3d map of Pike Place Market in Seattle' }));
  assert.ok(f);
  // conservative: both examples end in Seattle, so the frame keeps it; it does not guess wider
  assert.equal(frameText(f), 'build a 3d map of {x} seattle');
  assert.equal(match(f, 'build a 3d map of Lombard Street in San Francisco'), null);
  // a third example that varies the ending gives the general frame
  const g = induce(
    ex('build a 3d map of downtown Seattle', 'world.create', { request: 'a 3d map of downtown Seattle' }),
    ex('build a 3d map of Union Square, San Francisco', 'world.create', { request: 'a 3d map of Union Square, San Francisco' }));
  assert.equal(frameText(g), 'build a 3d map of {x}');
  const m = match(g, 'Build a 3D map of Lombard Street in San Francisco');
  assert.deepEqual(m, { tool: 'world.create', args: { request: 'a 3d map of Lombard Street in San Francisco' }, slot: 'Lombard Street in San Francisco' });
});

test('values are never invented: no frame when the argument is not in the task, constants must agree', () => {
  assert.equal(induce(ex('weather in Oakland now', 'weather.now', { place: 'OAK' }), ex('weather in Seattle now', 'weather.now', { place: 'SEA' })), null);
  const f = induce(ex('where exactly is 100 Grand Ave', 'map.find_place', { name: '100 Grand Ave', radiusKm: 1 }), ex('where exactly is 1 Broadway', 'map.find_place', { name: '1 Broadway', radiusKm: 1 }));
  assert.deepEqual(f.constants, { radiusKm: 1 });
  assert.equal(induce(ex('where exactly is 100 Grand Ave', 'map.find_place', { name: '100 Grand Ave', radiusKm: 1 }), ex('where exactly is 1 Broadway', 'map.find_place', { name: '1 Broadway', radiusKm: 5 })), null);
});

test('a look-alike that does not fit word for word is not routed; long slots are refused', () => {
  const f = induce(ex('build a 3d map of downtown Seattle', 'world.create', { request: 'downtown Seattle' }), ex('build a 3d map of Union Square', 'world.create', { request: 'Union Square' }));
  assert.equal(match(f, 'build a 3d model of a teapot'), null);
  assert.equal(match(f, 'build a 3d map of'), null, 'an empty slot is not a value');
  const long = Array.from({ length: MAX_SLOT_TOKENS + 1 }, (_, i) => `w${i}`).join(' ');
  assert.equal(match(f, `build a 3d map of ${long}`), null);
  // goal sentences share a prefix but their varying part is a whole objective
  assert.equal(induce(
    ex('Autonomous objective (priority 2): check whether the ComfyUI job finishes within 180 s and report the cause', 'perspective_shift', { topic: 'check whether the ComfyUI job finishes within 180 s and report the cause' }),
    ex('Autonomous objective (priority 2): find why agent autonomy-snapshot-analyzer-v1 scores low over five goals in seven days', 'perspective_shift', { topic: 'find why agent autonomy-snapshot-analyzer-v1 scores low over five goals in seven days' })), null);
});

test('learnFrames needs two different values, and the most specific frame wins', () => {
  const same = [ex('build a 3d map of Seattle', 'world.create', { request: 'Seattle' }), ex('build a 3d map of Seattle', 'world.create', { request: 'Seattle' })];
  assert.equal(learnFrames(same).length, 0);
  const frames = learnFrames([
    ex('build a 3d map of Seattle', 'world.create', { request: 'Seattle' }), ex('build a 3d map of Oakland', 'world.create', { request: 'Oakland' }),
    ex('build a walkable city of Seattle', 'world.create', { request: 'a walkable city of Seattle' }), ex('build a walkable city of Oakland', 'world.create', { request: 'a walkable city of Oakland' }),
  ]).map((f, i) => ({ ...f, id: i }));
  assert.equal(frames.length, 2);
  const m = bestMatch(frames, 'build a walkable city of Denver');
  assert.equal(m.args.request, 'a walkable city of Denver');
  assert.ok(sameCall({ tool: 't', args: { a: 'X ' } }, { tool: 't', args: { a: 'x' } }));
  assert.ok(!sameCall({ tool: 't', args: { a: 'x' } }, { tool: 'u', args: { a: 'x' } }));
});

test('a frame learns the shape of its slot: "what is {x}" for sums does not take a capital city', async () => {
  const { slotShape, fitsShape } = await import('../server/fleet/owned-routes.js');
  const frames = learnFrames([
    ex('What is 17 times 23?', 'reason', { problem: 'What is 17 times 23?' }),
    ex('What is 46 times 12?', 'reason', { problem: 'What is 46 times 12?' }),
    ex('What is 389 times 47?', 'reason', { problem: 'What is 389 times 47?' }),
  ]);
  const f = frames.find(x => frameText(x) === 'what is {x}');
  assert.deepEqual(f.shape, { words: ['times'], numbers: 2 });
  assert.equal(match(f, 'What is 96 times 31?').args.problem, 'What is 96 times 31?');
  assert.equal(match(f, 'What is the capital of Australia?'), null);
  assert.equal(match(f, 'What is 5 times 6 times 7?'), null, 'three numbers is another shape');
  assert.equal(slotShape(['downtown', 'pike place market in']).words.length, 0);
  assert.ok(fitsShape(null, 'anything'));
});

test('one stray example does not erase a shape learned from many', async () => {
  const { slotShape } = await import('../server/fleet/owned-routes.js');
  const shape = slotShape(['17 times 23', '46 times 12', '389 times 47', '1234 times 5678', '96 times 31', 'the capital of Australia']);
  assert.deepEqual(shape, { words: ['times'], numbers: 2 });
  assert.deepEqual(slotShape(['a times 2', 'the capital']), { words: [], numbers: null }, 'two slots: only what both share');
});
