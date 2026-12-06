import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { ensureGoalExecutionsTable } from '../server/intelligence/goal-executions-schema.js';
import { eligibleAgents, agentFacts } from '../server/cast/agents.js';

db.exec(`CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, run_id TEXT, role TEXT NOT NULL, content TEXT, tool_calls TEXT, tool_call_id TEXT, name TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, user_id TEXT DEFAULT 'local', status TEXT, error TEXT, provider TEXT, model TEXT, steps INTEGER DEFAULT 0, created_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS agent_memories (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'general', key TEXT NOT NULL, value TEXT NOT NULL, confidence REAL DEFAULT 1.0, source TEXT DEFAULT 'agent', access_count INTEGER DEFAULT 0, verified_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS agent_retirements (agent_id TEXT PRIMARY KEY, quality REAL, samples INTEGER, reason TEXT, retired_at INTEGER, restored_at INTEGER, restored_by TEXT);`);
ensureGoalExecutionsTable();

const now = Date.now();
const run = (id, agent, status) => db.prepare(`INSERT INTO runs (id, thread_id, status, model, created_at, updated_at) VALUES (?,?,?,?,?,?)`).run(id, 't', status, `${agent}:default`, now, now);
const tool = (runId, name) => db.prepare(`INSERT INTO messages (thread_id, run_id, role, name, created_at) VALUES ('t', ?, 'tool', ?, ?)`).run(runId, name, now);
const mem = (agent, cat, key, at) => db.prepare(`INSERT INTO agent_memories (agent_id, category, key, value, created_at, updated_at) VALUES (?,?,?,?,?,?)`).run(agent, cat, key, 'v', at, at);

run('r1', 'ariadne', 'done'); run('r2', 'ariadne', 'done'); run('r3', 'ariadne', 'error'); run('r4', 'zed_forged', 'done');
tool('r1', 'web.search'); tool('r1', 'web.search'); tool('r2', 'web.search'); tool('r2', 'file.read'); tool('r4', 'other');
mem('ariadne', 'insight', 'k1', now - 3000); mem('ariadne', 'insight', 'k2', now - 2000); mem('ariadne', 'note', 'k3', now - 1000);
db.prepare(`INSERT INTO agent_retirements (agent_id, quality, samples, reason, retired_at) VALUES ('zed_forged', 0.1, 6, 'low', ?)`).run(now);

const agents = [
  { id: 'ariadne', name: 'Ariadne', role: 'guide', description: 'threads' },
  { id: 'zed_forged', name: 'Zed', role: 'x', description: 'forged' },
];

test('eligibleAgents excludes retired agents', () => {
  assert.deepEqual(eligibleAgents(agents).map(a => a.id), ['ariadne']);
});

test('agentFacts returns exact counts and the top tool first', () => {
  const f = agentFacts('ariadne', agents);
  assert.equal(f.name, 'Ariadne');
  assert.equal(f.handWritten, true);
  assert.deepEqual(f.runs, { total: 3, done: 2, error: 1 });
  assert.deepEqual(f.topTools[0], { name: 'web.search', count: 3 });
  assert.equal(f.topTools.length, 2);
  assert.equal(f.memoryThemes[0], 'insight');
  assert.ok(f.memoryThemes.includes('k3'));
  assert.equal(f.qualityMean, null);
  assert.equal(agentFacts('zed_forged', agents).handWritten, false);
});
