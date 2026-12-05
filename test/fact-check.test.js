import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkLines, pickCitations, sourcesReel } from '../server/media/fact-check.js';

const FACTS = 'The Emu War was a nuisance wildlife management operation undertaken in Western Australia in 1932. Soldiers armed with Lewis guns were sent to cull about 20,000 emus that were damaging crops. The birds proved hard to kill and the operation was largely unsuccessful.';

test('lines are judged against the source: words and numbers', () => {
  const r = checkLines([
    'In 1932 soldiers in Western Australia went to war with emus.',
    'Soldiers with Lewis guns were sent to cull about 20,000 emus.',
    'Soldiers with Lewis guns were sent to cull about 50,000 emus.',
    'The emus later formed their own parliament and won.',
    'So it goes.',
  ], FACTS);
  assert.deepEqual(r.lines.map(l => l.verdict), ['supported', 'supported', 'unsupported', 'unsupported', 'skipped']);
  assert.match(r.lines[2].why, /50000/);
  assert.equal(r.judged, 4); assert.equal(r.supported, 2); assert.equal(r.share, 0.5);
});

test('citations: best first, one per sentence, kept in film order', () => {
  const r = checkLines(['Soldiers with Lewis guns were sent to cull about 20,000 emus.', 'In 1932 soldiers in Western Australia went to war with emus.', 'Lewis guns were sent to cull 20,000 emus that damaged crops.'], FACTS);
  const p = pickCitations(r);
  assert.equal(new Set(p.map(x => x.sentence)).size, p.length);
  assert.deepEqual(p.map(x => x.n), [...p.map(x => x.n)].sort((a, b) => a - b));
});

test('no reel for a page citation shots may not open, and failed shots are reported, not thrown', async () => {
  const check = checkLines(['Soldiers with Lewis guns were sent to cull about 20,000 emus.'], FACTS);
  const dir = mkdtempSync(join(tmpdir(), 'fc-'));
  const off = await sourcesReel({ check, url: 'https://example.com/emu', dir });
  assert.match(off.note, /only Wikipedia/);
  const failed = await sourcesReel({ check, url: 'https://en.wikipedia.org/wiki/Emu_War', dir, shoot: async () => { throw new Error('offline'); } });
  assert.equal(failed.shots[0].error, 'offline');
  assert.match(failed.note, /could be made/);
});

test('topic words alone are no evidence (a real false positive from the first live film)', () => {
  const src = 'The Emu War was a nuisance wildlife management military operation undertaken in Australia in late 1932 to address public concern over the number of emus destroying crops. The unsuccessful attempts to curb the emu population led to the deployment of soldiers armed with Lewis guns. Although many emus were killed, the emu population persisted and continued to cause crop destruction.';
  const r = checkLines(['The military could not control the emus.', 'Many emus were killed, but the problem continued.'], src);
  assert.equal(r.lines[0].verdict, 'unsupported');
  assert.equal(r.lines[1].verdict, 'supported');
  assert.ok(r.topic.includes('emu'));
});

test('an explainer is written from its facts when it has them', async () => {
  const { scriptMessagesFor } = await import('../server/media/make-looks.js');
  const plan = { style: 'explainer', request: 'explain the Emu War', seconds: 40, format: '16:9' };
  const bare = scriptMessagesFor(plan).at(-1).content;
  assert.doesNotMatch(bare, /FACTS/);
  const grounded = scriptMessagesFor({ ...plan, facts: { text: FACTS, source: 'Wikipedia, "Emu War"' } }).at(-1).content;
  assert.match(grounded, /FACTS from Wikipedia, "Emu War"/);
  assert.match(grounded, /Lewis guns/);
});

test('words about the film are not looked up as its subject ("narrated", "has")', async () => {
  const { groundFacts } = await import('../server/media/make.js');
  const asked = [];
  const fake = { name: 'fake', ready: true, search: async q => { asked.push(q); return []; }, intro: async () => '', url: k => k };
  await groundFacts('a 45 second narrated explainer about why the ocean has tides', { sources: [fake] });
  assert.deepEqual(asked, ['ocean tides']);
});

test('passages from the rest of the article: what it keeps returning to, in order, within budget, not the opening again', async () => {
  const { relevantPassages } = await import('../server/media/fact-check.js');
  const opening = 'Tides are the rise and fall of sea level caused by the Moon and the Sun acting on the oceans.';
  const article = [opening,
    'The Moon pulls the ocean water toward it and a bulge of water forms on the side facing the Moon.',
    'A second bulge of water forms on the far side, where the Moon pulls the water less than the Earth.',
    'Tide gauges were first installed in harbours by port authorities during the nineteenth century.',
    'As the Earth turns, each coast passes through both bulges of water, which gives two high tides a day.',
    'The Sun also pulls the water, but its share is about half of the Moon share because it is so far away.',
    'A famous painting of a harbour at low tide hangs in a gallery in a city by the sea.'].join(' ');
  const p = relevantPassages(article, 'why the ocean has tides', { opening, budget: 300 });
  assert.ok(p.length <= 320, String(p.length));
  assert.doesNotMatch(p, /rise and fall of sea level caused/); // the opening is given separately
  assert.match(p, /bulge of water/);
  assert.doesNotMatch(p, /painting/);
  const order = ['side facing', 'far side', 'two high tides'].map(k => p.indexOf(k)).filter(i => i >= 0);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(relevantPassages('', 'anything'), '');
});
