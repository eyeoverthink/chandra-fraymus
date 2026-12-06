// Bands — fixes from the final whole-branch review (2026-12-06). One test per finding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { db } from '../server/db.js';
import { ensureBandSchema, createBand, createGig, getGig, getBand, breakUp, updateGig, setBandStatus, listBands } from '../server/bands/store.js';
import { playGig, sweepInterruptedGigs } from '../server/bands/gig.js';
import { managerTick } from '../server/bands/manager.js';
import { reviewGig } from '../server/bands/review.js';
import { installBandRoutes } from '../server/bands/routes.js';
import { FANOUT_TOOLS } from '../server/fleet/runtime.js';

ensureBandSchema();
db.exec(`CREATE TABLE IF NOT EXISTS goal_proposals (id TEXT PRIMARY KEY, objective TEXT NOT NULL, rationale TEXT, priority TEXT, builds_on TEXT,
  complexity TEXT, status TEXT DEFAULT 'proposed', source TEXT, chain_run_id TEXT, landscape_summary TEXT, created_at INTEGER, acted_at INTEGER)`);
const goal = (id, status = 'proposed') => db.prepare(`INSERT OR REPLACE INTO goal_proposals (id, objective, priority, status, created_at) VALUES (?, ?, 'high', ?, ?)`).run(id, `fix the parser ${id}`, status, Date.now());
const goalStatus = id => db.prepare(`SELECT status FROM goal_proposals WHERE id = ?`).get(id).status;
const duo = name => createBand({ name, templateId: 'fix-it-duo', members: [{ agentId: `${name}-b`, instrument: 'builder' }, { agentId: `${name}-c`, instrument: 'checker' }] });
const score = async ({ turns }) => ({ quality: turns.some(t => t.status === 'done') ? 0.7 : 0.1, detail: {} });
const opts = (runAgent, extra = {}) => ({ runAgent, cancel: () => {}, score, solo: () => 0.5, translate: async () => ({}), memory: () => {}, timeoutMs: 1000, ...extra });
const done = async (_u, a) => ({ runId: 'r', threadId: 't', status: 'done', lastReply: `ok ${a}` });
const agents = [{ id: 'fx-b', name: 'B', description: 'builder' }, { id: 'fx-c', name: 'C', description: 'checker' }];
const open = { paused: () => false, constrained: () => false, suppressed: () => false, executorBusy: () => false };
const mbase = (extra = {}) => ({ agents, score: async (a, ins) => (a.description === ins.id ? 1 : 0.1), gates: open, budget: () => 12, leaderAgent: () => 'fx-b', retired: () => false, chat: async () => JSON.stringify({ pass: true }), ...extra });
const clearQueue = () => db.exec(`UPDATE band_gigs SET status = 'failed' WHERE status IN ('queued', 'playing')`);

test('I1: two manager ticks never run at once', async () => {
  clearQueue();
  let release; const slow = new Promise(r => { release = r; });
  const first = managerTick(mbase({ chat: async () => { await slow; return JSON.stringify({ pass: true }); } }));
  goal('fx-i1');
  const second = await managerTick(mbase());
  assert.equal(second.skipped, 'tick_in_flight');
  release(); await first;
});

test('I1: the sweep closes a manager gig left queued, never a handed-in one', () => {
  const b = duo('i1q');
  const lost = createGig({ bandId: b.id, workKind: 'request', objective: 'left behind by an overlapping tick' });
  const handed = createGig({ bandId: b.id, workKind: 'request', objective: 'a person asked for this', handedBy: 'person' });
  db.prepare(`UPDATE band_gigs SET created_at = ? WHERE id IN (?, ?)`).run(Date.now() - 3_600_000, lost.id, handed.id);
  sweepInterruptedGigs({ before: Date.now(), staleQueuedBefore: Date.now() - 1_800_000 });
  assert.equal(getGig(lost.id).status, 'failed'); assert.equal(getGig(handed.id).status, 'queued');
});

test('I2: breaking a band up cancels its queued gigs; a broken band claims nothing', async () => {
  const b = duo('i2'); goal('fx-i2');
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'fx-i2', objective: 'o', handedBy: 'person' });
  breakUp(b.id, 'changed my mind');
  assert.equal(getGig(g.id).status, 'failed'); assert.match(getGig(g.id).result, /broke up/);
  const b2 = duo('i2b'); goal('fx-i2b');
  const g2 = createGig({ bandId: b2.id, workKind: 'goal', workId: 'fx-i2b', objective: 'o', handedBy: 'person' });
  db.prepare(`UPDATE bands SET status = 'broken_up' WHERE id = ?`).run(b2.id);   // broken up without the cancel
  const out = await playGig(g2.id, opts(async () => { throw new Error('must not play'); }));
  assert.equal(out.status, 'failed'); assert.equal(goalStatus('fx-i2b'), 'proposed', 'the goal was never claimed');
  assert.equal(getGig(g2.id).lift, null);
});

test('I3: a gig whose last instrument did not finish is failed, not completed, and capped', async () => {
  const b = duo('i3'); goal('fx-i3');
  let n = 0;
  const run = async (_u, a) => { n++; return n === 4 ? { runId: 'x', threadId: 'tx', status: 'timeout', lastReply: '' } : { runId: `r${n}`, threadId: `t${n}`, status: 'done', lastReply: `ok ${a}` }; };
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'fx-i3', objective: 'o' });
  const out = await playGig(g.id, opts(run));
  assert.equal(out.status, 'failed'); assert.equal(goalStatus('fx-i3'), 'failed');
  assert.ok(getGig(g.id).quality <= 0.2, `quality ${getGig(g.id).quality}`);
  assert.equal(db.prepare(`SELECT status FROM goal_executions WHERE goal_id = 'fx-i3'`).get().status, 'failed');
});

test('I4: a gig an agent hands in obeys the budget and the gates; a person\'s does not', async () => {
  clearQueue();
  const b = duo('i4');
  const ag = createGig({ bandId: b.id, workKind: 'request', objective: 'an agent wants this', handedBy: 'agent:x' });
  const played = [];
  const play = async id => { played.push(id); updateGig(id, { status: 'scored' }); return {}; };
  let r = await managerTick(mbase({ play, budget: () => 0 }));
  assert.equal(r.skipped, 'daily_budget_spent'); assert.deepEqual(played, []);
  r = await managerTick(mbase({ play, gates: { ...open, constrained: () => true } }));
  assert.equal(r.skipped, 'resource_constrained');
  r = await managerTick(mbase({ play }));
  assert.equal(r.played, ag.id);
  const ps = createGig({ bandId: b.id, workKind: 'request', objective: 'a person wants this', handedBy: 'person' });
  r = await managerTick(mbase({ play, budget: () => 0, gates: { ...open, constrained: () => true } }));
  assert.equal(r.played, ps.id);
});

test('I5: a band that never plays breaks up as idle on a manager tick', async () => {
  clearQueue();
  const b = duo('i5');
  db.prepare(`UPDATE bands SET formed_at = ? WHERE id = ?`).run(Date.now() - 8 * 86_400_000, b.id);
  await managerTick(mbase());
  assert.equal(getBand(b.id).status, 'broken_up'); assert.match(getBand(b.id).break_reason, /idle/);
});

test('I6: a band is "playing" while its gig plays, then back to ready', async () => {
  const b = duo('i6'); goal('fx-i6');
  const seen = [];
  const run = async (_u, a) => { seen.push(getBand(b.id).status); return { runId: 'r', threadId: 't', status: 'done', lastReply: `ok ${a}` }; };
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'fx-i6', objective: 'o' });
  await playGig(g.id, opts(run));
  assert.ok(seen.every(s => s === 'playing'), seen.join());
  assert.equal(getBand(b.id).status, 'ready');
});

test('M2: a goal gig where no turn finished gets no lift', async () => {
  const b = duo('m2'); goal('fx-m2');
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'fx-m2', objective: 'o' });
  await playGig(g.id, opts(async () => ({ runId: 'x', threadId: 'tx', status: 'timeout', lastReply: '' })));
  assert.equal(getGig(g.id).lift, null);
});

test('M1: an unrated gig does not restart a resting band\'s rest', async () => {
  const b = duo('m1');
  for (const l of [-0.02, -0.02, -0.02]) { const x = createGig({ bandId: b.id, workKind: 'goal', workId: 'none', objective: 'o' }); updateGig(x.id, { status: 'scored', lift: l, finished_at: Date.now() - 1000 }); }
  const until = Date.now() + 3_600_000;
  setBandStatus(b.id, 'resting', { until });
  const req = createGig({ bandId: b.id, workKind: 'request', objective: 'unrated work' });
  updateGig(req.id, { status: 'scored', finished_at: Date.now() });
  await reviewGig(req.id, { quality: 0.6 });
  assert.equal(getBand(b.id).rest_until, until);
});

test('M5: a person\'s forced goal run is not refused while a gig plays', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../server/intelligence/goal-executor.js', import.meta.url), 'utf8');
  assert.match(src, /if \(!force && isGigPlaying\(\)\)/);
});

test('M6: forming a band with too-short work refuses before any band exists', async () => {
  const app = express(); app.use(express.json());
  installBandRoutes(app, { agents: () => agents, score: async (a, ins) => (a.description === ins.id ? 1 : 0.1), kick: () => {} });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const before = listBands().length;
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/bands`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ template: 'fix-it-duo', work: 'x' }) });
  server.close();
  assert.equal(r.status, 400); assert.equal(listBands().length, before);
});

test('M10: a handed-in gig that throws is failed, so it cannot block every later tick', async () => {
  clearQueue();
  const b = duo('m10');
  const g = createGig({ bandId: b.id, workKind: 'request', objective: 'breaks on play', handedBy: 'person' });
  const r = await managerTick(mbase({ play: async () => { throw new Error('module missing'); } }));
  assert.equal(getGig(g.id).status, 'failed'); assert.match(getGig(g.id).result, /module missing/);
  assert.ok(r.error || r.played);
});

test('M9: joining or leaving a band is refused inside a gig too', () => {
  assert.ok(FANOUT_TOOLS.has('band.leave')); assert.ok(FANOUT_TOOLS.has('band.join'));
});
