import test from 'node:test';
import assert from 'node:assert/strict';
import { shotCount, shotMessages, checkShots, withFraming } from '../server/media/looks/shortfilm-plan.js';

const good = (n, secs = 4) => ({ title: 'Last Train', shots: Array.from({ length: n }, (_, i) => ({ picture: `wide shot of a woman in a navy raincoat on an empty platform at night, rain falling under sodium lamps, shot ${i + 1}`, motion: 'rain falls, she lifts her head, the camera holds still', seconds: secs })) });

test('the shot count follows the length, and the writer is told the rules and the cast', () => {
  assert.equal(shotCount(6), 2); assert.equal(shotCount(20), 5); assert.equal(shotCount(60), 12);
  const m = shotMessages('a woman waits for the last train', 20, { cast: [{ description: 'Mara: woman, aged 30s; navy raincoat' }] });
  assert.match(m[0].content, /Exactly 5 shots/);
  assert.match(m[1].content, /CAST .*Mara: woman/);
  assert.match(shotMessages('x', 20, { feedback: 'too short' })[1].content, /refused: too short/);
});

test('a good plan passes; thin, wordy, texty or wrong-length plans are refused with the reason', () => {
  const ok = checkShots(JSON.stringify(good(5)), 20);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.plan.shots.length, 5); assert.equal(ok.plan.seconds, 20);
  assert.match(checkShots('not json', 20).problems[0], /not JSON/);
  assert.match(checkShots(good(2), 20).problems.join(), /2 shots; 5 were asked/);
  const thin = good(5); thin.shots[1].picture = 'a woman';
  assert.match(checkShots(thin, 20).problems.join(), /shot 2's picture is too short/);
  const still = good(5); still.shots[0].motion = '';
  assert.match(checkShots(still, 20).problems.join(), /shot 1 does not say what moves/);
  const text = good(5); text.shots[2].picture += ' with a caption at the bottom';
  assert.match(checkShots(text, 20).problems.join(), /asks for text/);
  assert.match(checkShots(good(5, 2), 20).problems.join(), /add up to 10 s/);
  // seconds are clamped to what one Wan clip can be
  assert.equal(checkShots(good(5, 9), 20).plan.shots[0].seconds, 5);
});

test('franchise characters are rewritten in a plan, and every picture carries a framing', () => {
  const p = good(5); p.shots[0].picture = 'wide shot of Spider-Man swinging between towers at dusk over a busy avenue full of cars';
  const c = checkShots(p, 20);
  assert.ok(!/spider-man/i.test(c.plan.shots[0].picture), c.plan.shots[0].picture);
  assert.equal(withFraming('a woman on a platform'), 'medium shot, a woman on a platform');
  assert.equal(withFraming('close-up of a ticket in her hand'), 'close-up of a ticket in her hand');
});
