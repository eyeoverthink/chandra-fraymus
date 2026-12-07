// Bands, Task 6: the manager — one gig at a time, a bandleader agent chooses, code checks.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { ensureBandSchema, createBand, createGig, listBands, updateGig } from '../server/bands/store.js';
import { managerTick, waitingWork } from '../server/bands/manager.js';

ensureBandSchema();
db.exec(`CREATE TABLE IF NOT EXISTS goal_proposals (id TEXT PRIMARY KEY, objective TEXT NOT NULL, rationale TEXT, priority TEXT, builds_on TEXT,
  complexity TEXT, status TEXT DEFAULT 'proposed', source TEXT, chain_run_id TEXT, landscape_summary TEXT, created_at INTEGER, acted_at INTEGER)`);
db.exec(`CREATE TABLE IF NOT EXISTS research_items (id TEXT PRIMARY KEY, source TEXT NOT NULL, ext_id TEXT, title TEXT NOT NULL, abstract TEXT, url TEXT,
  published_at INTEGER, topic TEXT, relevance REAL, relevance_terms TEXT, status TEXT NOT NULL DEFAULT 'new', fetched_at INTEGER NOT NULL, translate_note TEXT)`);
const agents = [
  { id: 'coder', name: 'Coder', role: 'builder', description: 'builder' },
  { id: 'tester', name: 'Tester', role: 'checker', description: 'checker' },
  { id: 'arch', name: 'Arch', role: 'architect', description: 'architect' },
];
const score = async (a, ins) => (a.description === ins.id ? 1 : 0.1);
const open = { paused: () => false, constrained: () => false, suppressed: () => false, executorBusy: () => false };
let played;
const play = async gigId => { played.push(gigId); updateGig(gigId, { status: 'scored' }); return { status: 'scored' }; };
const base = (extra = {}) => ({ agents, score, play, gates: open, budget: () => 12, leaderAgent: () => 'arch', retired: () => false, ...extra });
beforeEach(() => {
  played = [];
  db.exec(`DELETE FROM band_gigs; DELETE FROM band_members; DELETE FROM bands; DELETE FROM goal_proposals;`);
  db.prepare(`INSERT INTO goal_proposals (id, objective, priority, status, created_at) VALUES ('g1', 'fix the broken parser', 'high', 'proposed', ?)`).run(Date.now());
});

test('nothing plays while the goal executor has a goal in flight or a gig plays', async () => {
  const r = await managerTick(base({ gates: { ...open, executorBusy: () => true }, chat: async () => { throw new Error('must not ask'); } }));
  assert.equal(r.skipped, 'executor_busy'); assert.deepEqual(played, []);
});

test('the daily budget stops manager-started gigs but not a handed-in gig', async () => {
  const b = createBand({ name: 'Ready', templateId: 'fix-it-duo', members: [{ agentId: 'coder', instrument: 'builder' }, { agentId: 'tester', instrument: 'checker' }] });
  const handed = createGig({ bandId: b.id, workKind: 'goal', workId: 'g1', objective: 'fix', handedBy: 'person' });
  const r = await managerTick(base({ budget: () => 0, chat: async () => { throw new Error('must not ask'); } }));
  assert.equal(r.played, handed.id, 'the person\'s gig plays even with no budget left');
  const r2 = await managerTick(base({ budget: () => 0, chat: async () => { throw new Error('must not ask'); } }));
  assert.equal(r2.skipped, 'daily_budget_spent');
});

test('a leader answer naming a missing agent still produces a full band through the fallback, and says so', async () => {
  const chat = async () => JSON.stringify({ workId: 'g1', template: 'fix-it-duo', name: 'Patch Kit', members: [{ agentId: 'ghost', instrument: 'builder' }, { agentId: 'tester', instrument: 'checker' }] });
  const r = await managerTick(base({ chat }));
  assert.ok(r.played); assert.ok(r.formed);
  const band = listBands().find(x => x.id === r.formed);
  assert.equal(band.name, 'Patch Kit');
  assert.deepEqual(band.members.map(m => [m.instrument, m.agent_id]).sort(), [['builder', 'coder'], ['checker', 'tester']]);
  assert.match(r.fixes.join(' '), /ghost/);
});

test('a leader that passes plays nothing', async () => {
  const r = await managerTick(base({ chat: async () => JSON.stringify({ pass: true }) }));
  assert.equal(r.skipped, 'leader_passed'); assert.deepEqual(played, []);
});

test("an unusable leader reply falls back to the code's own choice", async () => {
  const r = await managerTick(base({ chat: async () => 'I think the band should be great' }));
  assert.ok(r.played); assert.match(r.fixes.join(' '), /fallback/);
});

test('at most 3 bands are formed a day', async () => {
  for (let i = 0; i < 3; i++) createBand({ name: `F${i}`, templateId: 'build-crew', formedBy: 'manager', members: [{ agentId: `z${i}`, instrument: 'architect' }] });
  const r = await managerTick(base({ chat: async () => JSON.stringify({ workId: 'g1', template: 'fix-it-duo', name: 'One more' }) }));
  assert.equal(r.skipped, 'form_limit');
});

test('waiting work lists goals and a batch of dreams', () => {
  db.prepare(`INSERT OR REPLACE INTO research_items (id, source, title, status, fetched_at, published_at) VALUES ('dream:5', 'dream', 'lesson five', 'dream_new', ?, 1)`).run(Date.now());
  const w = waitingWork();
  assert.ok(w.some(x => x.kind === 'goal' && x.id === 'g1'));
  const d = w.find(x => x.kind === 'dream'); assert.deepEqual(d.ids, ['dream:5']);
});

test('the bandleader naming the same line-up as a ready band gets that band, not a duplicate (live, 2026-12-06)', async () => {
  const b = createBand({ name: 'Patch Kit', templateId: 'fix-it-duo', formedBy: 'bandleader', members: [{ agentId: 'coder', instrument: 'builder' }, { agentId: 'tester', instrument: 'checker' }] });
  const chat = async () => JSON.stringify({ workId: 'g1', template: 'fix-it-duo', name: 'Patch Kit', members: [{ agentId: 'coder', instrument: 'builder' }, { agentId: 'tester', instrument: 'checker' }] });
  const before = listBands().length;
  const r = await managerTick(base({ chat }));
  assert.equal(r.band, b.id); assert.equal(r.formed, null); assert.equal(listBands().length, before);
});

test('a template that does not fit the work is replaced by one that does: dream work never goes to the studio band', async () => {
  const { validateLeaderAnswer } = await import('../server/bands/recruit.js');
  const { listTemplates } = await import('../server/bands/store.js');
  const work = [{ id: 'dreams-1', kind: 'dream', objective: 'translate waiting dreams', ids: ['dream:1'] }];
  const v = validateLeaderAnswer({ workId: 'dreams-1', template: 'studio-band', members: [] }, { agents, templates: listTemplates(), work, retired: () => false, full: () => false });
  assert.ok(v.ok); assert.notEqual(v.plan.templateId, 'studio-band');
  assert.ok(listTemplates().find(t => t.id === v.plan.templateId).kinds.includes('dream'));
  assert.match(v.fixes.join(' '), /does not play dream work/);
});
