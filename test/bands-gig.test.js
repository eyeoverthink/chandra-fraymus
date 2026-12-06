// Bands, Task 4: the gig — round robin turns over goals and claimed dreams, scored and reviewed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { ensureBandSchema, createBand, createGig, getGig, getBand, breakUp } from '../server/bands/store.js';
import { playGig, claimWork } from '../server/bands/gig.js';

ensureBandSchema();
db.exec(`CREATE TABLE IF NOT EXISTS goal_proposals (id TEXT PRIMARY KEY, objective TEXT NOT NULL, rationale TEXT, priority TEXT, builds_on TEXT,
  complexity TEXT, status TEXT DEFAULT 'proposed', source TEXT, chain_run_id TEXT, landscape_summary TEXT, created_at INTEGER, acted_at INTEGER)`);
db.exec(`CREATE TABLE IF NOT EXISTS research_items (id TEXT PRIMARY KEY, source TEXT NOT NULL, ext_id TEXT, title TEXT NOT NULL, abstract TEXT, url TEXT,
  published_at INTEGER, topic TEXT, relevance REAL, relevance_terms TEXT, status TEXT NOT NULL DEFAULT 'new', fetched_at INTEGER NOT NULL, translate_note TEXT)`);
const goal = (id, status = 'proposed') => db.prepare(`INSERT OR REPLACE INTO goal_proposals (id, objective, status, created_at) VALUES (?, ?, ?, ?)`).run(id, `fix the parser ${id}`, status, Date.now());
const duo = name => createBand({ name, templateId: 'fix-it-duo', members: [{ agentId: `${name}-b`, instrument: 'builder' }, { agentId: `${name}-c`, instrument: 'checker' }] });
const score = async ({ turns }) => ({ quality: turns.some(t => t.status === 'done') ? 0.7 : 0.1, detail: {} });
const opts = (runAgent, extra = {}) => ({ runAgent, cancel: () => {}, score, solo: () => 0.5, translate: async () => ({ translated: [] }), memory: () => {}, timeoutMs: 1000, ...extra });

test('members play in template order; each prompt carries the previous results and its own instrument', async () => {
  const b = duo('order'); goal('g-order');
  const seen = [];
  const run = async (_u, agentId, message) => { seen.push({ agentId, message }); return { runId: `r${seen.length}`, threadId: `t${seen.length}`, status: 'done', lastReply: `part ${seen.length} by ${agentId}` }; };
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'g-order', objective: 'fix the parser' });
  const out = await playGig(g.id, opts(run));
  assert.deepEqual(seen.map(s => s.agentId), ['order-b', 'order-c', 'order-b', 'order-c'], 'fix-it duo plays 2 rounds');
  assert.match(seen[0].message, /Builder/); assert.match(seen[1].message, /Checker/);
  assert.match(seen[1].message, /part 1 by order-b/, 'the hand-off carries the previous result');
  assert.equal(out.status, 'scored'); assert.equal(getGig(g.id).turns.length, 4);
});

test('a timed-out turn is recorded and the next member continues; the gig is still scored', async () => {
  const b = duo('slow'); goal('g-slow');
  let n = 0;
  const run = async (_u, agentId) => { n++; return n === 1 ? { runId: 'x', threadId: 'tx', status: 'timeout', lastReply: '' } : { runId: `r${n}`, threadId: `t${n}`, status: 'done', lastReply: `ok ${agentId}` }; };
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'g-slow', objective: 'o' });
  const out = await playGig(g.id, opts(run));
  assert.equal(out.status, 'scored');
  assert.deepEqual(getGig(g.id).turns.map(t => t.status), ['timeout', 'done', 'done', 'done']);
});

test('a turn awaiting approval is cancelled and recorded', async () => {
  const b = duo('appr'); goal('g-appr');
  const cancelled = [];
  let n = 0;
  const run = async () => { n++; return n === 1 ? { runId: 'needs', threadId: 'ta', status: 'awaiting_approval', lastReply: '' } : { runId: `r${n}`, threadId: `t${n}`, status: 'done', lastReply: 'ok' }; };
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'g-appr', objective: 'o' });
  await playGig(g.id, opts(run, { cancel: id => cancelled.push(id) }));
  assert.deepEqual(cancelled, ['needs']);
  const t = getGig(g.id).turns[0];
  assert.equal(t.status, 'needed_approval'); assert.match(t.excerpt, /needed approval/);
});

test('a goal already taken is refused before any turn', async () => {
  const b = duo('taken'); goal('g-taken', 'executing');
  let calls = 0;
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'g-taken', objective: 'o' });
  const out = await playGig(g.id, opts(async () => { calls++; return {}; }));
  assert.equal(calls, 0); assert.equal(out.status, 'failed'); assert.match(getGig(g.id).result, /taken/);
});

test('breaking the band up mid-gig stops further turns and records the gig', async () => {
  const b = duo('split'); goal('g-split');
  let n = 0;
  const run = async () => { n++; if (n === 1) breakUp(b.id, 'a person broke it up'); return { runId: `r${n}`, threadId: `t${n}`, status: 'done', lastReply: 'ok' }; };
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'g-split', objective: 'o' });
  const out = await playGig(g.id, opts(run));
  assert.equal(n, 1); assert.equal(getGig(g.id).turns.length, 1); assert.ok(['scored', 'failed'].includes(out.status));
  assert.equal(getBand(b.id).status, 'broken_up');
});

test('a goal gig writes a band:<id> goal_executions row and completes the goal', async () => {
  const b = duo('rows'); goal('g-rows');
  const g = createGig({ bandId: b.id, workKind: 'goal', workId: 'g-rows', objective: 'o' });
  await playGig(g.id, opts(async (_u, a) => ({ runId: 'r', threadId: 'tt', status: 'done', lastReply: `ok ${a}` })));
  const row = db.prepare(`SELECT agent_id, quality, status FROM goal_executions WHERE goal_id = 'g-rows'`).get();
  assert.equal(row.agent_id, `band:${b.id}`); assert.equal(row.quality, 0.7); assert.equal(row.status, 'completed');
  assert.equal(db.prepare(`SELECT status FROM goal_proposals WHERE id = 'g-rows'`).get().status, 'completed');
});

test('a dream gig claims its ids; the dream tools no longer see them', async () => {
  for (const i of [1, 2]) db.prepare(`INSERT OR REPLACE INTO research_items (id, source, title, status, fetched_at) VALUES (?, 'dream', ?, 'dream_new', ?)`).run(`dream:9${i}`, `lesson ${i}`, Date.now());
  assert.equal(claimWork({ kind: 'dream', ids: ['dream:91', 'dream:92'] }).ok, true);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM research_items WHERE status = 'band_claimed'`).get().n, 2);
  assert.equal(claimWork({ kind: 'dream', ids: ['dream:91'] }).ok, false, 'a claimed dream cannot be claimed twice');
});
