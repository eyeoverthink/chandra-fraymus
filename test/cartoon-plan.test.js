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

// ── Task 2: story ────────────────────────────────────────────────────────────────────────────────
const { episodeMessages, checkEpisode } = await import('../server/media/cartoon/plan.js');
const goodEpisode = () => ({
  title: 'Cold Storage',
  characters: [
    { name: 'Hal', kind: 'person', answers: { presentation: 'man', age: '38', build: 'average, 180 cm', hair: 'short brown', outfit: 'green cardigan, grey trousers' } },
    { name: 'Unit', kind: 'robot', answers: { build: 'small boxy robot, 108 cm', face: 'a round face screen with two dot eyes, no mouth', outfit: 'teal metal body' } },
  ],
  props: [{ name: 'laptop', answers: { what: 'an old silver laptop', size: '36 cm wide' } }],
  locations: [{ name: 'garage', answers: { place: 'a cluttered suburban garage', key_features: 'shelves, a workbench' } }],
  beats: ['Hal remembers the laptop', 'He searches the garage', 'Unit admits it sold it', 'Hal realises what was on it'],
  parts: [
    { shots: [
      { location: 'garage', cast: ['Hal'], props: [], camera: 'wide, held still', actions: ['Hal opens a box'], speaker: 'Hal', line: 'Where is my old laptop?' },
      { location: 'garage', cast: ['Hal', 'Unit'], props: [], camera: 'medium', actions: ['Unit rolls in'], speaker: 'Unit', line: 'Which laptop?' },
      { location: 'garage', cast: ['Hal', 'Unit'], props: ['laptop'], camera: 'medium', actions: ['Unit shows a photo on its screen'], speaker: 'Unit', line: 'I sold it in spring.' },
    ] },
    { shots: [
      { location: 'garage', cast: ['Hal'], props: [], camera: 'close-up', actions: ['Hal freezes'], speaker: 'Hal', line: 'It had my 2010 Bitcoin on it.' },
      { location: 'garage', cast: ['Hal', 'Unit'], props: [], camera: 'medium', actions: ['Unit tilts its body'], speaker: 'Unit', line: 'It sold for twelve dollars.' },
      { location: 'garage', cast: ['Hal', 'Unit'], props: [], camera: 'wide', actions: ['Hal sits on the floor'], speaker: null, line: '' },
    ] },
  ],
});

test('episodeMessages asks for JSON with the fixed limits', () => {
  const m = episodeMessages('Cold Storage: a man and his robot', { parts: 2 });
  const all = m.map(x => x.content).join(' ');
  assert.match(all, /JSON/); assert.match(all, /no mouth/); assert.match(all, /18 words/);
});

test('checkEpisode accepts a good episode and refuses each fault by name', () => {
  assert.equal(checkEpisode(JSON.stringify(goodEpisode())).ok, true);
  const bad = (mut, re) => { const e = goodEpisode(); mut(e); const r = checkEpisode(e); assert.equal(r.ok, false); assert.match(r.problems.join(' | '), re); };
  bad(e => e.parts.pop(), /2 parts/);
  bad(e => { e.parts[0].shots = e.parts[0].shots.slice(0, 2); }, /3.6 shots/);
  bad(e => { e.parts[0].shots[0].location = 'moon base'; }, /moon base/);
  bad(e => { e.parts[0].shots[2].props = ['phone']; }, /phone/);
  bad(e => { e.parts[0].shots[0].line = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'; }, /18 words/);
  bad(e => { e.parts[0].shots[0].speaker = 'Unit'; }, /not in the shot/);
  bad(e => { e.title = 'Springfield Storage'; }, /springfield/i);
  bad(e => { e.characters[1].answers.face = 'a screen with a smiling mouth'; }, /mouth/);
  assert.equal(checkEpisode('not json').ok, false);
});

// ── Task 5: robot answers the cast questions require; figure rows for guide lines ─────────────────
const { castAnswers, figureRows } = await import('../server/media/cartoon/plan.js');
test('castAnswers fills what a robot cannot answer, keeps what a person said', () => {
  const r = castAnswers({ name: 'Unit', kind: 'robot', answers: { build: 'boxy, 108 cm', outfit: 'teal metal body' } });
  assert.equal(r.kind, 'character');
  for (const k of ['age', 'presentation', 'hair', 'outfit']) assert.ok(String(r.answers[k] || '').length > 1, k);
  assert.match(r.answers.face, /no mouth/);
  const p = castAnswers({ name: 'Hal', kind: 'person', answers: { age: '38', presentation: 'man', hair: 'brown', outfit: 'green cardigan' } });
  assert.equal(p.answers.hair, 'brown');
});
test('figureRows finds the top and bottom of a figure in its columns', () => {
  const w = 100, h = 100, rgb = new Uint8Array(w * h * 3).fill(128);
  for (let y = 20; y < 90; y++) for (let x = 40; x < 60; x++) { const i = (y * w + x) * 3; rgb[i] = 200; rgb[i + 1] = 40; rgb[i + 2] = 40; }
  assert.deepEqual(figureRows(rgb, w, h, { x0: 40, x1: 59 }), { top: 20, bottom: 89 });
});

// ── Task 6: placement and keying ───────────────────────────────────────────────────────────────────
const { placeFigures, keyOut } = await import('../server/media/cartoon/plan.js');
test('placeFigures stands figures on the floor line, at scale, without overlap', () => {
  const plate = { w: 1344, h: 768, area: { x: 200, y: 350, w: 944, h: 380 } };
  const p = placeFigures(plate, [{ name: 'Hal', heightShare: 0.62, aspect: 0.4 }, { name: 'Unit', heightShare: 0.372, aspect: 0.7 }]);
  assert.equal(p.length, 2);
  for (const b of p) assert.equal(b.y + b.h, 730);
  assert.ok(Math.abs(p[1].h / p[0].h - 0.6) < 0.01);
  assert.ok(p[0].x + p[0].w <= p[1].x, 'no overlap');
  const crowd = placeFigures({ w: 400, h: 400, area: { x: 0, y: 0, w: 200, h: 400 } }, [1, 2, 3].map(i => ({ name: `f${i}`, heightShare: 0.9, aspect: 0.6 })));
  for (let i = 1; i < 3; i++) assert.ok(crowd[i - 1].x + crowd[i - 1].w <= crowd[i].x, 'shrunk to fit');
  assert.ok(Math.abs(crowd[1].h / crowd[0].h - 1) < 0.01, 'ratios kept when shrunk');
});
test('keyOut removes the plain sheet background from the border inward and keeps grey inside the figure', () => {
  const w = 60, h = 60, rgb = new Uint8Array(w * h * 3).fill(128);
  for (let y = 10; y < 50; y++) for (let x = 20; x < 40; x++) { const i = (y * w + x) * 3; const ring = x < 23 || x > 36 || y < 13 || y > 46; rgb[i] = ring ? 20 : 128; rgb[i + 1] = ring ? 20 : 128; rgb[i + 2] = ring ? 20 : 128; }
  const a = keyOut(rgb, w, h);
  assert.equal(a[0], 0); assert.equal(a[(30 * w + 30)], 255, 'grey inside an outline stays'); assert.equal(a[(30 * w + 21)], 255);
});

test('review 3: malformed shots are refused by name and names are trimmed', () => {
  const e1 = goodEpisode(); e1.parts[0].shots[0].actions = 'walks in';
  assert.match(checkEpisode(e1).problems.join(' '), /actions/);
  const e2 = goodEpisode(); delete e2.parts[0].shots[1].cast;
  assert.match(checkEpisode(e2).problems.join(' '), /cast/);
  const e3 = goodEpisode(); e3.parts[0].shots[0].cast = [' Hal']; e3.parts[0].shots[0].speaker = 'Hal ';
  const r = checkEpisode(e3); assert.equal(r.ok, true, r.problems.join(';')); assert.equal(r.episode.parts[0].shots[0].cast[0], 'Hal');
  const e4 = goodEpisode(); e4.locations.push({ name: 'Hal', answers: { place: 'x' } });
  assert.match(checkEpisode(e4).problems.join(' '), /Hal/);
});

test('live 1: a sheet prompt starts with what is drawn (SDXL weighs the start most)', () => {
  const d = 'Unit: small boxy teal robot, 108 cm tall';
  assert.ok(characterSheetPrompt(d, series).prompt.startsWith(d));
  assert.ok(propSheetPrompt('laptop: old silver laptop', series).prompt.startsWith('laptop: old silver laptop'));
});
