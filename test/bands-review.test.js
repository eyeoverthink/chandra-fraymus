// Bands, Task 3: fair gig score, solo baseline, lift, chemistry, stay or break up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { ensureBandSchema, createBand, createGig, updateGig, getBand, chemistryOf } from '../server/bands/store.js';
import { scoreGig, reviewGig, decideStatus } from '../server/bands/review.js';

ensureBandSchema();
const judge = async () => ({ overall: 0.8 });
const DAY = 86_400_000;
function band(name, a = 'm1', b = 'm2') {
  return createBand({ name, templateId: 'fix-it-duo', members: [{ agentId: `${name}-${a}`, instrument: 'builder' }, { agentId: `${name}-${b}`, instrument: 'checker' }] });
}
function gig(bandId, lift, kind = 'goal', at = Date.now()) {
  const g = createGig({ bandId, workKind: kind, workId: 'w', objective: 'o' });
  updateGig(g.id, { status: 'scored', lift, quality: 0.5, finished_at: at });
  return g;
}

test('three turns that each make one solo run\'s tool calls score the same as that solo run', async () => {
  const det = () => ({ score: 0.6 });
  const solo = await scoreGig({ objective: 'o', turns: [{ threadId: 't0', reply: 'done', status: 'done' }], judge, det });
  const trio = await scoreGig({ objective: 'o', turns: [1, 2, 3].map(i => ({ threadId: `t${i}`, reply: 'done', status: 'done' })), judge, det });
  assert.equal(trio.quality, solo.quality);
  assert.equal(solo.quality, 0.5 * 0.8 + 0.5 * 0.6);
});

test('no successful turn caps quality at 0.2', async () => {
  const r = await scoreGig({ objective: 'o', turns: [{ threadId: 'a', reply: '', status: 'error' }, { threadId: 'b', reply: '', status: 'timeout' }], judge, det: () => ({ score: 0.9 }) });
  assert.ok(r.quality <= 0.2);
});

test('lift = quality - solo_expected for a goal gig and NULL for a dream gig', async () => {
  const b = band('lift');
  const g1 = createGig({ bandId: b.id, workKind: 'goal', workId: 'g', objective: 'fix the parser' });
  const r1 = await reviewGig(g1.id, { quality: 0.7, solo: () => 0.5 });
  assert.equal(+r1.lift.toFixed(3), 0.2);
  assert.deepEqual(chemistryOf('lift-m1', 'lift-m2'), { gigs: 1, meanLift: 0.2 });
  const g2 = createGig({ bandId: b.id, workKind: 'dream', workId: 'd', objective: 'dreams' });
  const r2 = await reviewGig(g2.id, { quality: 0.7, solo: () => 0.5 });
  assert.equal(r2.lift, null);
  assert.equal(chemistryOf('lift-m1', 'lift-m2').gigs, 1, 'unrated gigs do not move chemistry');
});

test('stay, rest or break up on the last 3 rated lifts', () => {
  const a = band('stay'); [0.1, 0, -0.04].forEach((l, i) => gig(a.id, l, 'goal', Date.now() - i));
  assert.equal(decideStatus(a.id), 'ready');
  const b = band('rest'); [-0.02, -0.03, -0.04].forEach((l, i) => gig(b.id, l, 'goal', Date.now() - i));
  assert.equal(decideStatus(b.id), 'resting'); assert.ok(getBand(b.id).rest_until > Date.now());
  const c = band('brk'); [-0.1, -0.2, 0].forEach((l, i) => gig(c.id, l, 'goal', Date.now() - i));
  assert.equal(decideStatus(c.id), 'broken_up'); assert.match(getBand(c.id).break_reason, /lift/);
});

test('unrated gigs never break a band up; no gig in 7 days does', () => {
  const u = band('unrated'); for (let i = 0; i < 4; i++) gig(u.id, null, 'dream', Date.now() - i);
  assert.equal(decideStatus(u.id), 'ready');
  const idle = band('idle');
  db.prepare('UPDATE bands SET formed_at = ? WHERE id = ?').run(Date.now() - 8 * DAY, idle.id);
  assert.equal(decideStatus(idle.id), 'broken_up'); assert.match(getBand(idle.id).break_reason, /idle/);
});
