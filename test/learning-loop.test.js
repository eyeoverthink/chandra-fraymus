// Learning Loop rebuild (2026-12-06): measured sections, grounded decisions, Apply that does something real,
// and Chandra's attribution tags on Shopify orders.
import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import {
  measureAll, ruleDecisions, numbersGrounded, modelNotes, storeDecisions, listDecisions, applyDecision,
  goalKind, typicalMultiple, NO_TAG_REASON,
} from '../server/commerce/learning-loop-measure.js';
import { initLearningLoopTables, readOrderTags, processShopifyWebhook, getRevenueSummary } from '../server/commerce/learning-loop.js';

const NOW = Date.now();
const H = 3_600_000;

function seed() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS goal_proposals (id TEXT PRIMARY KEY, objective TEXT NOT NULL, rationale TEXT, priority TEXT, builds_on TEXT,
      complexity TEXT, status TEXT DEFAULT 'proposed', source TEXT, chain_run_id TEXT, landscape_summary TEXT, created_at INTEGER, acted_at INTEGER);
    CREATE TABLE IF NOT EXISTS goal_executions (id TEXT PRIMARY KEY, goal_id TEXT, agent_id TEXT, status TEXT, error TEXT,
      started_at INTEGER, finished_at INTEGER, quality REAL, quality_machine REAL, quality_human REAL);
    CREATE TABLE IF NOT EXISTS outcome_feedback (id TEXT PRIMARY KEY, exec_id TEXT, goal_id TEXT, agent_id TEXT, rating INTEGER, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS creation_jobs (id TEXT PRIMARY KEY, kind TEXT, style TEXT, status TEXT, error TEXT, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS card_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, machine TEXT, card TEXT, kind TEXT, seconds REAL, job TEXT, origin TEXT);
    CREATE TABLE IF NOT EXISTS outlier_board (id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT, title TEXT, channel_title TEXT, view_count INTEGER,
      subscriber_count INTEGER, outlier_ratio REAL, outlier_tier TEXT, notes TEXT, created_at INTEGER);
  `);
  let i = 0;
  const ex = (agent, q, status, kind, error = null, machine = q) => {
    const gid = `g${++i}`;
    db.prepare(`INSERT INTO goal_proposals (id, objective, builds_on, source, created_at) VALUES (?, ?, ?, 'motor', ?)`).run(gid, `objective ${i}`, kind, NOW - 2 * H);
    db.prepare(`INSERT INTO goal_executions (id, goal_id, agent_id, status, error, started_at, quality, quality_machine) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(`e${i}`, gid, agent, status, error, NOW - (100 - i) * 60_000, q, machine);
    return `e${i}`;
  };
  for (let k = 0; k < 6; k++) ex('weak-agent-v1', 0.1, k < 3 ? 'failed' : 'completed', 'P3', k < 3 ? 'timeout' : null);
  for (let k = 0; k < 14; k++) ex('good-agent', 0.7, 'completed', 'stream', k < 8 ? 'timeout' : null);
  // the judge disagrees with the human on 20 of 24 votes
  for (let k = 0; k < 24; k++) {
    const e = ex('good-agent', 0.6, 'completed', 'stream', null, k < 20 ? 0.8 : 0.2);
    db.prepare(`INSERT INTO outcome_feedback (id, exec_id, agent_id, rating, created_at) VALUES (?, ?, 'good-agent', ?, ?)`).run(`f${k}`, e, k < 20 ? -1 : -1, NOW - H);
  }
  db.prepare(`INSERT INTO goal_executions (id, agent_id, status, started_at, quality) VALUES ('old', 'weak-agent-v1', 'completed', ?, 0.9)`).run(NOW - 30 * 86_400_000);
  for (let k = 0; k < 5; k++) db.prepare(`INSERT INTO creation_jobs (id, kind, style, status, error, created_at) VALUES (?, 'video', 'flat', ?, ?, ?)`)
    .run(`cj${k}`, k < 3 ? 'error' : 'completed', k < 3 ? 'TTS failed: CUDA error' : null, NOW - H);
  for (let k = 0; k < 3; k++) db.prepare(`INSERT INTO creation_jobs (id, kind, style, status, created_at) VALUES (?, 'still', '8bit', 'completed', ?)`).run(`cs${k}`, NOW - H);
  db.prepare(`INSERT INTO card_ledger (at, machine, card, kind, seconds, job, origin) VALUES (?, 'here', 'gpu', 'voice', 120, 'cj3', 'api'), (?, 'here', 'gpu', 'model', 30, 'cj4', 'api'), (?, 'home', 'gpu', 'paint', 9, 'cs0', 'api'), (?, 'home', 'gpu', 'motion', 400, 'looks-xyz', 'api')`)
    .run(NOW - H, NOW - H, NOW - H, NOW - H);
  db.prepare(`INSERT INTO outlier_board (video_id, title, channel_title, outlier_tier, notes, created_at) VALUES ('v1', 'How I built 3 robots', 'Maker Lab', 'none', ?, ?)`)
    .run('Found by watching Maker Lab: 4.2× this channel\'s typical views (58,541).', NOW - H);
}

seed();
initLearningLoopTables();

test('helpers: kinds, outlier multiples, grounded numbers', () => {
  assert.equal(goalKind('P7', 'motor'), 'measured problem');
  assert.equal(goalKind('stream', 'motor'), 'stream');
  assert.equal(goalKind(null, 'daemon'), 'source: daemon');
  assert.equal(typicalMultiple('Found by watching X: 12.2× this channel\'s typical views (7,003).'), 12.2);
  assert.equal(numbersGrounded('3 of 6 failed (50%) in 7 days', { failed: 3, jobs: 6, rate: 0.5, days: 7 }).ok, true);
  const bad = numbersGrounded('revenue rose 40% to $1200', { orders: 2, revenue: 80 });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.unknown, [40, 1200]);
});

test('the four sections measure what the tables hold', () => {
  const m = measureAll();
  // revenue: empty, with the honest reason
  assert.equal(m.revenue.orders, 0);
  assert.equal(m.revenue.attributed, 0);
  assert.ok(m.revenue.attributionNote.includes(NO_TAG_REASON));
  // agents: 44 runs in the window (the 30-day-old one is out), 11 timeouts
  assert.equal(m.agents.executions, 44);
  assert.equal(m.agents.timeouts, 11);
  const weak = m.agents.byAgent.find(a => a.agent === 'weak-agent-v1');
  assert.equal(weak.scored, 6); assert.equal(weak.mean, 0.1); assert.equal(weak.failed, 3);
  assert.ok(m.agents.byKind.some(k => k.kind === 'measured problem' && k.n === 6));
  assert.equal(m.agents.feedback.votes, 24); assert.equal(m.agents.feedback.down, 24);
  assert.equal(m.agents.feedback.agreement, +(4 / 24).toFixed(3));
  // makers: flat 3 of 5 failed, card seconds joined by job id; the looks job is not tied to a listed maker
  const flat = m.makers.makers.find(k => k.maker === 'Make: flat video');
  assert.equal(flat.failed, 3); assert.equal(flat.jobs, 5);
  assert.equal(flat.mediaSeconds, 120); assert.equal(flat.modelSeconds, 30);
  assert.equal(flat.secondsPerCompleted, 75);
  assert.equal(flat.topError, 'TTS failed: CUDA error');
  assert.equal(m.makers.unjoinedMediaSeconds, 400);
  // world: the outlier and its multiple; no A/B tables → no note
  assert.equal(m.world.outliers[0].multiple, 4.2);
});

test('rules: each decision names numbers that are in its evidence, and picks a real action', () => {
  const m = measureAll();
  const tunables = { get: () => 600_000, registry: { 'goals.run_wait_ms': { min: 120_000, max: 1_800_000, step: 30_000 } } };
  const d = ruleDecisions(m, { tunables });
  const by = r => d.filter(x => x.rule === r);
  assert.equal(by('goal_timeouts')[0].action.kind, 'experiment');
  assert.equal(by('goal_timeouts')[0].action.value, 720_000);
  assert.equal(by('agent_low_quality')[0].action.kind, 'goal');
  assert.ok(by('agent_low_quality')[0].action.objective.includes('weak-agent-v1'));
  assert.equal(by('judge_disagrees')[0].action.kind, 'goal');
  assert.equal(by('maker_failing')[0].evidence.maker, 'Make: flat video');
  assert.equal(by('world_outlier')[0].action.kind, 'goal');
  assert.ok(/do not publish/i.test(by('world_outlier')[0].action.objective));
  assert.equal(by('maker_cost').length, 1, 'the cost note survives its own number check');
  for (const x of d) assert.ok(numbersGrounded(`${x.title} ${x.recommendation}`, x.evidence).ok, `${x.rule} states a number not in its evidence`);
});

test('a model note whose numbers are not in the data is refused', async () => {
  const m = measureAll();
  const chat = async () => JSON.stringify({ notes: [
    { title: 'Flat fails', recommendation: 'Make: flat video failed 3 of 5 jobs.' },
    { title: 'Invented', recommendation: 'Revenue will grow 35% next month.' },
  ] });
  const r = await modelNotes(m, [], { chat });
  assert.equal(r.notes.length, 1);
  assert.equal(r.notes[0].action.kind, 'note');
  assert.equal(r.refused.length, 1);
  assert.match(r.refused[0].reason, /35/);
});

test('Apply makes a goal proposal or an experiment; notes cannot be applied; no duplicates', async () => {
  const m = measureAll();
  const tunables = { get: () => 600_000, registry: { 'goals.run_wait_ms': { min: 120_000, max: 1_800_000, step: 30_000 } } };
  const d = ruleDecisions(m, { tunables });
  const note = { rule: 'test_note', key: 'test_note', type: 'note', title: 'n', recommendation: 'just a note', evidence: {}, action: { kind: 'note' } };
  const { stored } = storeDecisions([...d, note]);
  assert.equal(storeDecisions([...d, note]).stored.length, 0, 'a waiting decision is not stored twice');

  const goalD = stored.find(x => x.rule === 'agent_low_quality');
  const g = await applyDecision(goalD.id);
  assert.equal(g.applied, true);
  const row = db.prepare(`SELECT * FROM goal_proposals WHERE id = ?`).get(g.outcome.goalId);
  assert.equal(row.source, 'learning-loop');
  assert.equal(row.status, 'proposed');
  assert.match(row.objective, /Done when:/);
  assert.equal((await applyDecision(goalD.id)).status, 409, 'applied twice is refused');

  const expD = stored.find(x => x.rule === 'goal_timeouts');
  const calls = [];
  const e = await applyDecision(expD.id, { startExperiment: async a => { calls.push(a); return { started: true, id: 'exp_t1', before: 600000, after: 720000 }; } });
  assert.equal(e.applied, true);
  assert.equal(calls[0].tunable, 'goals.run_wait_ms');
  assert.equal(calls[0].value, 720_000);
  assert.match(calls[0].source, /^learning-loop:/);
  const refusedExp = stored.find(x => x.rule === 'judge_disagrees');
  assert.equal(refusedExp.action.kind, 'goal');

  const n = await applyDecision(stored.find(x => x.rule === 'test_note').id);
  assert.equal(n.applied, false); assert.equal(n.status, 400);

  // a kernel refusal leaves the decision un-applied with the reason
  const d2 = storeDecisions([{ ...d.find(x => x.rule === 'goal_timeouts'), key: 'goal_timeouts:2' }]).stored[0];
  const r2 = await applyDecision(d2.id, { startExperiment: async () => ({ started: false, reason: 'recently_tested' }) });
  assert.equal(r2.applied, false); assert.match(r2.reason, /recently_tested/);

  const listed = listDecisions({ limit: 50 });
  const lg = listed.find(x => x.id === goalD.id);
  assert.equal(lg.followUp.goalStatus, 'proposed');
  assert.equal(listed.find(x => x.id === expD.id).outcome.experimentId, 'exp_t1');
});

test('orders: Chandra tags are read from landing_site and note_attributes', async () => {
  assert.deepEqual(readOrderTags({ landing_site: '/products/x?utm_source=youtube&utm_campaign=Emu%20War&chandra_dist=Draft_AbC1' }),
    { chandraDist: 'Draft_AbC1', source: 'youtube', campaign: 'Emu War', medium: null });
  assert.equal(readOrderTags({ note_attributes: [{ name: 'chandra_dist', value: 'd-77' }] }).chandraDist, 'd-77');
  assert.equal(readOrderTags({ landing_site: '/' }).chandraDist, null);

  const r1 = await processShopifyWebhook({ id: 9001, total_price: '25.00', landing_site: '/p?chandra_dist=d-1&utm_campaign=tides', line_items: [] });
  assert.equal(r1.method, 'chandra_tag');
  const r2 = await processShopifyWebhook({ id: 9002, total_price: '10.00', referring_site: 'https://www.youtube.com/watch', line_items: [] });
  assert.equal(r2.method, 'referrer');
  const s = getRevenueSummary();
  assert.equal(s.totalOrders, 2);
  assert.equal(s.attributedOrders, 1);
  assert.equal(s.unattributedOrders, 1);
  const m = measureAll();
  assert.equal(m.revenue.attributed, 1);
  assert.equal(m.revenue.referrerOnly, 1);
  assert.equal(m.revenue.attributionNote, null);
});

test('routes: measure answers, apply of a note is refused with a reason', async () => {
  const { default: express } = await import('express');
  const { installLearningLoopRoutes } = await import('../server/commerce/learning-loop-routes.js');
  const app = express(); app.use(express.json());
  installLearningLoopRoutes(app, {});
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const m = await (await fetch(`${base}/api/commerce/learning/measure?days=7`)).json();
    assert.equal(m.agents.days, 7);
    assert.equal(m.poller.on, false, 'no poller under the test runner');
    const note = storeDecisions([{ rule: 'route_note', key: 'route_note', type: 'note', title: 't', recommendation: 'x', evidence: {}, action: { kind: 'note' } }]).stored[0];
    const r = await fetch(`${base}/api/commerce/learning/decisions/${note.id}/apply`, { method: 'POST' });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /note/);
    const s = await (await fetch(`${base}/api/commerce/revenue/summary`)).json();
    assert.equal(typeof s.attributedOrders, 'number');
  } finally { server.close(); }
});
