// Which shots must start with the person in view, and which with their face visible (2026-12-07, longer character films).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shotNeeds } from '../server/media/looks/shot-presence.js';

const hiker = { name: 'The hiker' };
const shot = (picture, motion = 'the camera holds still') => ({ picture, motion });

test('a shot that names the person must start with them in view', () => {
  assert.equal(shotNeeds(shot('A wide shot of a quiet street. The hiker stands with her back to the camera.'), hiker).inView, true);
  assert.equal(shotNeeds(shot('An empty street at night, lit office windows above.'), hiker).inView, false);
  assert.equal(shotNeeds(shot('A street.', 'the hiker walks into frame from the left'), hiker).inView, true, 'named in the motion only');
});

test('a person who turns toward the camera must show the face in the first frame', () => {
  for (const motion of ['the hiker turns slowly to face the camera', 'she turns around toward the camera', 'he looks into the camera', 'she glances over her shoulder']) {
    assert.equal(shotNeeds(shot('The hiker on a street.', motion), hiker).face, true, motion);
  }
  assert.equal(shotNeeds(shot('A medium shot of the hiker turning slowly to face the camera.'), hiker).face, true, 'turn written in the picture');
});

test('a back view that stays a back view keeps its intent: in view, face not demanded', () => {
  const n = shotNeeds(shot('The hiker stands with her back to the camera, looking up.', 'the camera holds still as the hiker stands motionless'), hiker);
  assert.deepEqual(n, { inView: true, face: false });
});

test('a shot without the person never demands a face; names match whole words in any case', () => {
  assert.deepEqual(shotNeeds(shot('A cityscape.', 'the camera turns to face the river'), hiker), { inView: false, face: false });
  assert.equal(shotNeeds(shot('SAOIRSE DOHERTY at a desk.'), { name: 'Saoirse Doherty' }).inView, true);
  assert.equal(shotNeeds(shot('Lands near Ann Arbor.'), { name: 'Ann' }).inView, true);
  assert.equal(shotNeeds(shot('A banner reads Annual Sale.'), { name: 'Ann' }).inView, false);
  assert.deepEqual(shotNeeds(shot('x'), null), { inView: false, face: false });
});
