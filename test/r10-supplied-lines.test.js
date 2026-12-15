// Round-10 media audit: the model pool rewrote 6 of 10 client-supplied commercial lines with no approval. Supplied lines
// are used word for word; a change stops the job at a review step that lists it, unless the request allowed changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fitVoicedLines, lineReview, lineChanges, FIT } from '../server/media/commercial-fit.js';
import { commercialScript } from '../server/media/commercial.js';
import { writeWav } from '../server/media/flat/audio.js';
import { speechLike } from './helpers/speech-like.js';

const words = s => s.trim().split(/\s+/).length;
const slowVoice = dir => async (text, i, attempt) => { const p = join(dir, `l${i}-${attempt}.wav`); writeFileSync(p, writeWav(speechLike(0.42 * words(text) + 0.15, { seed: i + 1 + attempt * 13 }))); return p; };
const SCENES = [
  { say: 'Evenings used to feel flat, with one switch and one kind of light.', where: 'city', show: ['clock'], who: ['nilo'] },
  { say: 'Every room the same cold glow, every night the same.', where: 'room', show: ['lamp'], who: ['nilo'] },
  { say: 'Meet Lumo, the smart bulb that listens to your mood.', where: 'room', show: ['lamp'], who: ['nilo'] },
  { say: 'Warm for dinner, bright for work, soft when the day is done.', where: 'room', show: ['sun'], who: ['bru'] },
  { say: 'It learns your routine, all by itself.', where: 'field', show: ['tree'], who: ['bru'] },
  { say: 'And it trims your energy bill by up to thirty percent.', where: 'city', show: ['lamp'], who: ['nilo'] },
  { say: 'Set it up in a minute, with no hub and no wires.', where: 'room', show: ['lamp'], who: ['nilo'] },
  { say: 'Just screw it in, and tell it how you feel.', where: 'room', show: ['lamp'], who: ['bru'] },
  { say: 'Lumo. Light that listens. Try one tonight.', where: 'sunset', show: ['logo'], who: ['nilo'] },
];
const TEN = [...SCENES.slice(0, 8), { say: 'Light that follows you from the first coffee to the last page.', where: 'sunset', show: ['sun'], who: ['nilo'] }, SCENES[8]];
const script = () => commercialScript({ title: 'Lumo', shots: SCENES }, { seconds: 30, brand: { name: 'Lumo', logo: 'logo.png' }, briefText: 'Lumo smart bulb' });
// a pool that "helps": shortens whatever it is given (the audit's behaviour)
const pool = async ({ text }) => text.split(' ').slice(0, Math.max(3, words(text) - 3)).join(' ');

test('R10: with locked lines the pool is never asked and no line is changed; the job stops instead of shipping a rewrite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r10-lines-'));
  try {
    const s = script(); assert.ok(s.ok, s.reason);
    let asked = 0;
    const r = await fitVoicedLines({ shots: s.shots, voiceLine: slowVoice(dir), seconds: 30, cutSeconds: 15, workDir: dir, rewrite: async a => { asked++; return pool(a); }, protect: ['Lumo'], lockLines: true });
    assert.equal(asked, 0, 'the writer pool is not asked to shorten the client\'s lines');
    assert.equal(r.ok, false); assert.equal(r.locked, true); assert.match(r.fit.reason, /left as written/);
    assert.deepEqual(lineChanges(SCENES, r.shots), [], 'every supplied line is still word for word');
    assert.equal(r.shots.length, SCENES.length, 'no shot dropped');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R10: without the lock (the writer\'s own script) the fit still shortens, as before; the changes against a supplied script are listed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r10-lines2-'));
  try {
    const s = script();
    const r = await fitVoicedLines({ shots: s.shots, voiceLine: slowVoice(dir), seconds: 30, cutSeconds: 15, workDir: dir, rewrite: pool, protect: ['Lumo'] });
    assert.equal(r.ok, true, r.fit.reason);
    const rv = lineReview(SCENES, r.shots, { allow: false });
    assert.ok(rv.changes.length > 0, 'the audit\'s probe: lines were rewritten');
    assert.equal(rv.needsReview, true, 'unapproved changes need a person');
    assert.ok(rv.changes.every(c => c.from && c.shot >= 1), 'each change lists the original line');
    assert.match(rv.message, /shot \d+: ".+" -> ".+"/);
    assert.equal(lineReview(SCENES, r.shots, { allow: true }).needsReview, false, 'allowLineChanges accepts them, still listed');
    assert.deepEqual(lineReview(SCENES, s.shots).changes.map(c => c.shot), lineChanges(SCENES, s.shots).map(c => c.shot));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R10: supplied lines that already fit are used word for word and nothing needs review', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r10-lines3-'));
  try {
    const fast = async (text, i, attempt) => { const p = join(dir, `f${i}-${attempt}.wav`); writeFileSync(p, writeWav(speechLike(0.3 * words(text) + 0.15, { seed: i + 1 }))); return p; };
    const s = script(); assert.ok(s.ok, s.reason);
    const short = SCENES;
    const r = await fitVoicedLines({ shots: s.shots, voiceLine: fast, seconds: 30, workDir: dir, rewrite: pool, lockLines: true });
    assert.equal(r.ok, true, r.fit.reason);
    assert.equal(lineReview(short, r.shots).needsReview, false);
    assert.ok(r.fit.tempo <= FIT.maxTempo);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R10: the script checker itself cannot change supplied lines unseen: a dropped shot shows up in the review', () => {
  const s = commercialScript({ title: 'Lumo', shots: TEN }, { seconds: 30, brand: { name: 'Lumo', logo: 'logo.png' }, briefText: 'Lumo smart bulb' });
  const rv = lineReview(TEN, s.shots, { allow: false });
  if (s.shots.length < TEN.length) { assert.equal(rv.needsReview, true); assert.ok(rv.changes.some(c => c.to === null), rv.message); }
  else assert.equal(rv.needsReview, rv.changes.length > 0);
});
