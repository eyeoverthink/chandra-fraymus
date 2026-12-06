// A still repainted to show a face must keep its shot's setting (2026-12-05: a night city street became a dusk road).
import test from 'node:test';
import assert from 'node:assert/strict';
import { sceneAgrees } from '../server/media/looks/turnaround.js';

// the vision model's real readings of the hiker film's stills
const shot1 = { place: 'city street', time: 'dusk', city_lights: true, what: 'Person on cobblestone street at dusk with moving yellow vehicle and lit buildings' };
const shot2old = { place: 'city street', time: 'night', city_lights: true, what: 'woman on city street at night with blurred lights' };
const shot3 = { place: 'city street', time: 'dusk', city_lights: true, what: 'city street dusk with blurred lights and person walking' };
const shot2new = { place: 'road outside town', time: 'dusk', city_lights: false, what: 'woman with backpack on road at dusk' };

test('stills of the same scene agree, though the model calls some night stills dusk', () => {
  assert.equal(sceneAgrees(shot1, shot2old).ok, true);
  assert.equal(sceneAgrees(shot3, shot2old).ok, true);
  assert.equal(sceneAgrees({ ...shot2old, place: 'plaza' }, shot2old).ok, true, 'a plaza is a city street');
});

test('the drifted repaint is caught, with what changed', () => {
  const r = sceneAgrees(shot2new, shot2old);
  assert.equal(r.ok, false);
  assert.ok(r.problems.some(p => /city street to road outside town/.test(p)), r.problems.join('; '));
  assert.ok(r.problems.some(p => /city lights of the shot are gone/.test(p)), r.problems.join('; '));
  assert.equal(sceneAgrees({ ...shot2old, time: 'day' }, shot2old).ok, false, 'night to day is a change');
  assert.equal(sceneAgrees(null, shot2old).ok, true, 'no reading never blocks');
});
