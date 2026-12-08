// Cartoon show — pure planning: style, sheet prompts, the cartoon view check, scale, timing (no machines).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SITCOM_2D, namesAShow, refPrompts, characterSheetPrompt, propSheetPrompt, locationPlatePrompt,
  animationPrompt, judgeCartoonView, scaleFor, shotTimeline, CARTOON_VIEW_PROMPT,
} from '../server/media/cartoon/plan.js';

const series = { style: SITCOM_2D.style, finish: SITCOM_2D.finish, exclusions: SITCOM_2D.exclusions };

test('every prompt carries STYLE and FINISH unchanged and names no show', () => {
  const prompts = [
    ...refPrompts(5),
    characterSheetPrompt('Hal: a man in his 30s, brown hair, green cardigan', series),
    propSheetPrompt('an old silver laptop with a sticker', series),
    locationPlatePrompt('a cluttered garage with shelves', series),
    animationPrompt({ camera: 'medium shot, held still', actions: ['the robot turns to the man'], speaker: 'Unit', speakerKind: 'robot', line: 'I sold it.' }),
  ];
  for (const p of prompts) {
    assert.ok(p.prompt.includes(SITCOM_2D.style), `style missing in: ${p.prompt.slice(0, 60)}`);
    assert.ok(p.prompt.includes(SITCOM_2D.finish), 'finish missing');
    assert.equal(namesAShow(p.prompt), null);
  }
  assert.equal(refPrompts(5).length, 5);
});

test('namesAShow finds a show or franchise name', () => {
  assert.notEqual(namesAShow('drawn in the style of the simpsons'), null);
  assert.notEqual(namesAShow('a cameo by Mickey Mouse'), null);
  assert.equal(namesAShow('a man and his robot in a garage'), null);
});

test('judgeCartoonView accepts one cartoon figure and refuses photographs, renders and crowds', () => {
  assert.equal(judgeCartoonView({ figures: 1, kinds: ['person'], style: 'cartoon' }, 'a man').ok, true);
  const photo = judgeCartoonView({ figures: 1, kinds: ['person'], style: 'photograph' }, 'a man');
  assert.equal(photo.ok, false); assert.match(photo.problems.join(' '), /photo/);
  assert.equal(judgeCartoonView({ figures: 1, kinds: ['person'], style: '3d render' }, 'a man').ok, false);
  assert.equal(judgeCartoonView({ figures: 2, kinds: ['person', 'person'], style: 'cartoon' }, 'a man').ok, false);
  assert.equal(judgeCartoonView({ figures: 1, kinds: ['robot'], style: 'cartoon' }, 'a robot', { kind: 'character' }).ok, true);
  assert.equal(judgeCartoonView({ figures: 1, kinds: ['object'], style: 'illustration' }, 'a laptop', { kind: 'product' }).ok, true);
  assert.equal(judgeCartoonView({ figures: 0, kinds: [], style: 'cartoon' }, 'a garage', { kind: 'location' }).ok, true);
  assert.equal(judgeCartoonView({ figures: 1, kinds: ['person'], style: 'cartoon' }, 'a garage', { kind: 'location' }).ok, false);
  assert.match(CARTOON_VIEW_PROMPT, /robot/);
});

test('a colour the description gives must agree with the panel', () => {
  const r = judgeCartoonView({ figures: 1, kinds: ['person'], style: 'cartoon', colours: { cardigan: 'red' } }, 'a man in a green cardigan');
  assert.equal(r.ok, false); assert.match(r.problems.join(' '), /cardigan/);
});

test('animation prompt: the robot keeps its head still, the man faces away', () => {
  const robot = animationPrompt({ camera: 'medium shot', actions: ['looks at the laptop'], speaker: 'Unit', speakerKind: 'robot', line: 'Sold.' });
  assert.match(robot.prompt, /head still/);
  assert.match(robot.prompt, /1\. looks at the laptop/);
  const man = animationPrompt({ camera: 'wide', actions: ['paces'], speaker: 'Hal', speakerKind: 'person', line: 'Where is it?' });
  assert.match(man.prompt, /faces away from the camera/);
  assert.match(man.negative, /morphing/);
});

test('shotTimeline holds a long line on the last frame', () => {
  const t = shotTimeline([{ clipSeconds: 5, lineSeconds: 7 }, { clipSeconds: 5, lineSeconds: 2 }]);
  assert.equal(t[0].seconds, 7.4); assert.equal(t[0].holdSeconds, 2.4); assert.equal(t[0].start, 0);
  assert.equal(t[1].seconds, 5); assert.equal(t[1].holdSeconds, 0); assert.equal(t[1].start, 7.4);
  assert.equal(shotTimeline([{ clipSeconds: 4, lineSeconds: 0 }])[0].seconds, 4);
});

test('scaleFor: the robot is 0.6 of the man, a prop by its size in cm', () => {
  const s = scaleFor([{ name: 'Hal', kind: 'person' }, { name: 'Unit', kind: 'robot' }, { name: 'laptop', kind: 'product', answers: { size: '36 cm wide' } }]);
  assert.ok(Math.abs(s.get('Unit') - 0.6 * s.get('Hal')) < 0.001);
  assert.ok(Math.abs(s.get('laptop') - s.get('Hal') * 36 / 180) < 0.001);
});
