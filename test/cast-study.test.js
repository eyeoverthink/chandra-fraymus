import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { createEntity, setComponent, setStatus, getComponent, entityLog } from '../server/cast/store.js';
import { studyOnce, studyMaterial, studyPrompt, setStudyMakers, startStudy } from '../server/cast/study.js';
import { sweepAgentQuality } from '../server/intelligence/agent-quality.js';
import { ensureGoalExecutionsTable } from '../server/intelligence/goal-executions-schema.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces();

function ready(name, profession = 'librarian') {
  const { id } = createEntity({ name, agentId: `ag-${name.toLowerCase()}` });
  setComponent(id, 'identity', { name, profession, skills: ['archives'] });
  setStatus(id, 'ready');
  return id;
}
const runner = (calls) => async (agent, task) => { calls.push({ agent, task }); return { status: 'done', lastReply: 'Note one from the library.' }; };

test('studyOnce stores a study memory and last_study; a second call the same day is refused', async () => {
  const id = ready('Ada'); const calls = [];
  setStudyMakers({ constrained: () => false, embed: async () => null, run: runner(calls), library: () => ({ search: async () => ({ results: [{ title: 'Archives', path: 'wiki/Archives' }] }) }) });
  const r = await studyOnce(id);
  assert.equal(r.studied, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].task, /Archives/);
  assert.ok(getComponent(id, 'mind').last_study);
  const m = db.prepare(`SELECT value FROM agent_memories WHERE agent_id = ? AND category = 'study'`).get('ag-ada');
  assert.match(m.value, /Note one/);
  assert.ok(entityLog(id).some(l => l.action === 'studied'));
  const again = await studyOnce(id);
  assert.deepEqual(again, { studied: false, reason: 'already today' });
  assert.equal(calls.length, 1);
});

test('resource pressure skips; a failed run is not recorded as studied', async () => {
  const id = ready('Bo');
  setStudyMakers({ constrained: () => true, embed: async () => null, run: runner([]), library: () => null });
  assert.equal((await studyOnce(id)).reason, 'resource pressure');
  setStudyMakers({ constrained: () => false, embed: async () => null, run: async () => ({ status: 'error', lastReply: '' }), library: () => null });
  assert.equal((await studyOnce(id)).studied, false);
  assert.equal(getComponent(id, 'mind')?.last_study, undefined);
});

test('study material: research by word overlap, at most five, unreachable library tolerated', async () => {
  db.prepare(`CREATE TABLE IF NOT EXISTS research_items (id TEXT PRIMARY KEY, source TEXT NOT NULL, ext_id TEXT, title TEXT NOT NULL, abstract TEXT, url TEXT, published_at INTEGER, topic TEXT, relevance REAL, relevance_terms TEXT, status TEXT NOT NULL DEFAULT 'new', fetched_at INTEGER NOT NULL)`).run();
  for (let i = 0; i < 8; i++) db.prepare(`INSERT INTO research_items (id, source, title, abstract, url, fetched_at) VALUES (?, 'x', ?, '', ?, ?)`).run(`r${i}`, i < 3 ? `Librarian archives study ${i}` : `Unrelated physics ${i}`, `http://x/${i}`, i);
  setStudyMakers({ embed: async () => null, library: () => ({ search: async () => { throw new Error('down'); } }) });
  const id = ready('Cy');
  const person = { name: 'Cy', components: { identity: { profession: 'librarian', skills: ['archives'] } } };
  const mat = await studyMaterial(person);
  assert.ok(mat.length <= 5 && mat.length >= 3);
  assert.equal(mat.filter(m => /Librarian archives/.test(m.title)).length, 3);
  assert.ok(studyPrompt(person, mat).includes('Librarian archives'));
  assert.equal(startStudy().started, false);
  assert.ok(id);
});

test('sweepAgentQuality leaves cast agents un-retired with reason cast_member', () => {
  ensureGoalExecutionsTable();
  try { db.prepare(`ALTER TABLE goal_executions ADD COLUMN quality REAL`).run(); } catch (_) {}
  ready('Di');
  for (const agent of ['ag-di', 'ag-plain']) for (let i = 0; i < 6; i++)
    db.prepare(`INSERT INTO goal_executions (id, goal_id, agent_id, status, started_at, quality) VALUES (?, ?, ?, 'completed', ?, 0.05)`).run(`${agent}-${i}`, `g${i}`, agent, Date.now());
  const r = sweepAgentQuality({ agents: [{ id: 'ag-di', source: 'forged' }, { id: 'ag-plain', source: 'forged' }] });
  assert.ok(r.exempt.some(e => e.agentId === 'ag-di' && e.reason === 'cast_member'));
  assert.ok(!r.retired.some(x => x.agentId === 'ag-di'));
  assert.ok(r.retired.some(x => x.agentId === 'ag-plain'));
});
