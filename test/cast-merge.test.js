import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { ensureGoalExecutionsTable } from '../server/intelligence/goal-executions-schema.js';
import { isRetired } from '../server/intelligence/agent-quality.js';
import { recallMemories, storeMemory } from '../server/fleet/agent-memory.js';
import { listEntities, getEntity } from '../server/cast/store.js';
import { eligibleAgents } from '../server/cast/agents.js';
import { duplicateGroups, applyMerge, undoMerge, MERGE_THRESHOLD } from '../server/cast/merge.js';

db.exec(`CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, run_id TEXT, role TEXT NOT NULL, content TEXT, tool_calls TEXT, tool_call_id TEXT, name TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, user_id TEXT DEFAULT 'local', status TEXT, error TEXT, provider TEXT, model TEXT, steps INTEGER DEFAULT 0, created_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS agent_memories (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'general', key TEXT NOT NULL, value TEXT NOT NULL, confidence REAL DEFAULT 1.0, source TEXT DEFAULT 'agent', access_count INTEGER DEFAULT 0, verified_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS agent_retirements (agent_id TEXT PRIMARY KEY, quality REAL, samples INTEGER, reason TEXT, retired_at INTEGER, restored_at INTEGER, restored_by TEXT);`);
ensureGoalExecutionsTable();

const now = Date.now();
const run = (id, agent) => db.prepare(`INSERT INTO runs (id, thread_id, status, model, created_at, updated_at) VALUES (?,?,?,?,?,?)`).run(id, 't', 'done', `${agent}:default`, now, now);
const tool = (runId, name) => db.prepare(`INSERT INTO messages (thread_id, run_id, role, name, created_at) VALUES ('t', ?, 'tool', ?, ?)`).run(runId, name, now);
// bridge-comm-v1: 3 runs, bridge-communication-v1: 1, communication-bridge-v1: 2
for (const [id, a] of [['m1', 'bridge-comm-v1'], ['m2', 'bridge-comm-v1'], ['m3', 'bridge-comm-v1'], ['m4', 'bridge-communication-v1'], ['m5', 'communication-bridge-v1'], ['m6', 'communication-bridge-v1'], ['m7', 'fraymus_prime']]) {
  run(id, a);
  tool(id, a === 'fraymus_prime' ? 'other.tool' : 'bus_dm');
}
storeMemory('bridge-communication-v1', 'insight', 'k1', 'knows about relays');
storeMemory('communication-bridge-v1', 'insight', 'k2', 'knows about hives');

const agents = [
  { id: 'bridge-comm-v1', name: 'Bridge Comm', role: 'bridge', description: 'sends bridge messages' },
  { id: 'bridge-communication-v1', name: 'Bridge Communication', role: 'bridge', description: 'sends bridge messages' },
  { id: 'communication-bridge-v1', name: 'Communication Bridge', role: 'bridge', description: 'sends bridge messages' },
  { id: 'fraymus_prime', name: 'Fraymus Prime', role: 'prime', description: 'runs everything' },
];
const embed = async texts => texts.map(t => (/bridge|communication/i.test(t.split('.')[0]) ? Float32Array.from([1, 0]) : Float32Array.from([0, 1])));

test('threshold is a sane cosine', () => { assert.ok(MERGE_THRESHOLD > 0.5 && MERGE_THRESHOLD < 1); });

test('three bridge agents form one group, keep = most runs; prime stays alone', async () => {
  const groups = await duplicateGroups({ agents, embed });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].keep, 'bridge-comm-v1');
  assert.deepEqual([...groups[0].merge].sort(), ['bridge-communication-v1', 'communication-bridge-v1']);
  assert.ok(groups[0].similarity >= MERGE_THRESHOLD);
});

test('no vectors means no groups', async () => {
  assert.deepEqual(await duplicateGroups({ agents, embed: async () => null }), []);
});

test('apply then undo one', async () => {
  const [g] = await duplicateGroups({ agents, embed });
  const { entityId } = applyMerge(g, agents);
  assert.ok(entityId);
  for (const id of g.merge) assert.equal(isRetired(id), true);
  assert.equal(isRetired('bridge-comm-v1'), false);
  assert.ok(recallMemories('bridge-comm-v1', { query: 'relays' }).some(m => m.source === 'merge:bridge-communication-v1'));
  const e = getEntity(entityId);
  assert.equal(e.agentId, 'bridge-comm-v1');
  assert.deepEqual([...e.components.merge.merged].map(m => m.agentId).sort(), [...g.merge].sort());

  undoMerge(entityId, 'bridge-communication-v1');
  assert.equal(isRetired('bridge-communication-v1'), false);
  assert.equal(isRetired('communication-bridge-v1'), true);
  assert.deepEqual(getEntity(entityId).components.merge.merged.map(m => m.agentId), ['communication-bridge-v1']);
  assert.ok(eligibleAgents(agents).some(a => a.id === 'bridge-communication-v1'));
  assert.equal(recallMemories('bridge-comm-v1', { query: 'relays' }).length, 0);
  assert.equal(listEntities().filter(x => x.agentId === 'bridge-comm-v1').length, 1);
});

test('applying the same group twice is idempotent', async () => {
  const dup = [
    { id: 'dup-a', name: 'Dup A', role: 'r', description: 'd' },
    { id: 'dup-b', name: 'Dup B', role: 'r', description: 'd' },
  ];
  run('d1', 'dup-a'); run('d2', 'dup-a'); run('d3', 'dup-b');
  storeMemory('dup-b', 'insight', 'only', 'one fact');
  storeMemory('dup-b', 'insight', 'two', 'another fact');
  const g = { keep: 'dup-a', merge: ['dup-b'], similarity: 0.99 };
  const first = applyMerge(g, dup);
  const second = applyMerge(g, dup);
  assert.equal(first.entityId, second.entityId);
  const copies = db.prepare(`SELECT COUNT(*) n FROM agent_memories WHERE agent_id='dup-a' AND source='merge:dup-b'`).get().n;
  assert.equal(copies, 2);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM agent_retirements WHERE agent_id='dup-b'`).get().n, 1);
  assert.equal(listEntities().filter(x => x.agentId === 'dup-a').length, 1);
  assert.deepEqual(getEntity(first.entityId).components.merge.merged.map(m => m.agentId), ['dup-b']);
  const logged = db.prepare(`SELECT COUNT(*) n FROM entity_log WHERE entity_id=? AND action='merged'`).get(first.entityId).n;
  assert.equal(logged, 1);
});
