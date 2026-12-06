// Bands, Task 5: fitting into the system — the executor waits for a gig, band rows stay out of agent stats, the sweeper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { ensureBandSchema, createBand, createGig, updateGig, getGig, getBand } from '../server/bands/store.js';
import { playGig, sweepInterruptedGigs } from '../server/bands/gig.js';
import { runGoalExecutorCycle } from '../server/intelligence/goal-executor.js';
import { fleetQualityStats } from '../server/intelligence/outcome-scorer.js';
import { ensureGoalExecutionsTable } from '../server/intelligence/goal-executions-schema.js';

ensureBandSchema(); ensureGoalExecutionsTable();
for (const c of ['quality REAL', 'quality_detail TEXT']) { try { db.prepare(`ALTER TABLE goal_executions ADD COLUMN ${c}`).run(); } catch {} }
db.exec(`CREATE TABLE IF NOT EXISTS goal_proposals (id TEXT PRIMARY KEY, objective TEXT NOT NULL, rationale TEXT, priority TEXT, builds_on TEXT,
  complexity TEXT, status TEXT DEFAULT 'proposed', source TEXT, chain_run_id TEXT, landscape_summary TEXT, created_at INTEGER, acted_at INTEGER)`);
db.exec(`CREATE TABLE IF NOT EXISTS research_items (id TEXT PRIMARY KEY, source TEXT NOT NULL, ext_id TEXT, title TEXT NOT NULL, abstract TEXT, url TEXT,
  published_at INTEGER, topic TEXT, relevance REAL, relevance_terms TEXT, status TEXT NOT NULL DEFAULT 'new', fetched_at INTEGER NOT NULL, translate_note TEXT)`);

test('the executor skips its own cycle while a gig plays (a forced run is not refused: bands-fixes M5)', async () => {
  const b = createBand({ name: 'Hold', templateId: 'fix-it-duo', members: [{ agentId: 'h1', instrument: 'builder' }, { agentId: 'h2', instrument: 'checker' }] });
  db.prepare(`INSERT INTO goal_proposals (id, objective, status, created_at) VALUES ('g-hold', 'x', 'proposed', ?)`).run(Date.now());
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'g-hold', objective: 'x' });
  let seen = null;
  const run = async () => { seen = await runGoalExecutorCycle({ trigger: 'test' }); return { runId: 'r', threadId: 't', status: 'done', lastReply: 'ok' }; };
  await playGig(g.id, { runAgent: run, cancel: () => {}, score: async () => ({ quality: 0.6, detail: {} }), solo: () => 0.5, translate: async () => ({}), memory: () => {}, timeoutMs: 1000 });
  assert.equal(seen.executed, false); assert.equal(seen.reason, 'band_playing');
});

test('band rows are left out of fleet quality stats', () => {
  const t = Date.now();
  db.prepare(`INSERT INTO goal_executions (id, goal_id, agent_id, status, started_at, quality) VALUES ('e-solo', 'g', 'solo-agent', 'completed', ?, 0.4), ('e-band', 'g', 'band:band_x', 'completed', ?, 0.9)`).run(t, t);
  const ids = fleetQualityStats().map(s => s.agent_id);
  assert.ok(ids.includes('solo-agent')); assert.ok(!ids.some(id => String(id).startsWith('band:')));
});

test('the sweep closes a playing gig, frees the band, returns its goal and its dreams', () => {
  const b = createBand({ name: 'Crash', templateId: 'fix-it-duo', members: [{ agentId: 'k1', instrument: 'builder' }, { agentId: 'k2', instrument: 'checker' }] });
  db.prepare(`INSERT INTO goal_proposals (id, objective, status, created_at) VALUES ('g-crash', 'x', 'executing', ?)`).run(Date.now());
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'g-crash', objective: 'x' });
  updateGig(g.id, { status: 'playing', started_at: Date.now() - 5000 });
  db.prepare(`UPDATE bands SET status = 'playing' WHERE id = ?`).run(b.id);
  db.prepare(`INSERT INTO research_items (id, source, title, status, fetched_at) VALUES ('dream:777', 'dream', 'l', 'band_claimed', ?)`).run(Date.now() - 5000);
  const r = sweepInterruptedGigs({ before: Date.now() });
  assert.equal(r.gigs, 1); assert.equal(r.dreams, 1);
  assert.equal(getGig(g.id).status, 'failed'); assert.match(getGig(g.id).result, /interrupted by restart/);
  assert.equal(getBand(b.id).status, 'ready');
  assert.equal(db.prepare(`SELECT status FROM goal_proposals WHERE id = 'g-crash'`).get().status, 'proposed');
  assert.equal(db.prepare(`SELECT status FROM research_items WHERE id = 'dream:777'`).get().status, 'dream_new');
});
