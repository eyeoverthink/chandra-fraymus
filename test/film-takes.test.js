// Multi-take continuation (2026-12-07, longer character films): a shot marked "continues" carries on the same moment
// from the previous shot, filmed as a Wan 2.2 Fun InP bridge from the previous take's checked last frame to this shot's still.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkShots, shotMessages, takeKind } from '../server/media/looks/shortfilm-plan.js';

const shot = (extra = {}) => ({ picture: 'A medium shot of the hiker on a quiet street at night under warm lamps', motion: 'she walks slowly toward the door', seconds: 4, ...extra });

test('the planner is told about continuing shots, and the flag survives the check (never on the first shot)', () => {
  assert.match(shotMessages('a walk home', 20)[0].content, /"continues"/);
  const r = checkShots({ title: 't', shots: [shot({ continues: true }), shot({ continues: true }), shot(), shot({ continues: 'yes' }), shot()] }, 20);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.plan.shots.map(s => !!s.continues), [false, true, false, false, false]);
});

test('a continuing shot is bridged from the previous take when its last frame passed and the worker can bridge', () => {
  const prev = { lastFrame: 'last.png', lastFrameOk: true };
  assert.deepEqual(takeKind(shot({ continues: true }), 1, prev, { bridge: true }), { kind: 'bridge', why: 'continues shot 1 from its last frame' });
});

test('otherwise the take starts from its own still, and says why', () => {
  assert.equal(takeKind(shot(), 1, { lastFrame: 'x', lastFrameOk: true }, { bridge: true }).kind, 'i2v');
  const noBridge = takeKind(shot({ continues: true }), 1, { lastFrame: 'x', lastFrameOk: true }, { bridge: false });
  assert.deepEqual(noBridge, { kind: 'i2v', why: 'no worker can bridge two stills (Wan 2.2 Fun InP)' });
  const badFrame = takeKind(shot({ continues: true }), 2, { lastFrame: 'x', lastFrameOk: false, lastFrameWhy: 'a different face (0.21)' }, { bridge: true });
  assert.deepEqual(badFrame, { kind: 'i2v', why: "shot 2's last frame failed its check (a different face (0.21)); starting from this shot's own still" });
  assert.equal(takeKind(shot({ continues: true }), 1, null, { bridge: true }).kind, 'i2v', 'no previous take');
});
