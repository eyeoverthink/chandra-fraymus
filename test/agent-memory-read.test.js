// Looking at an agent's memory is not the agent using it: GET /api/fleet/memory/:agentId leaves access_count alone
// (audit 2026-12-07: every GET wrote one UPDATE per row). An agent's own recall still counts, in one statement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { db } from '../server/db.js';

migrateWorkspaces();
const { storeMemory, recallMemories, installAgentMemoryRoutes } = await import('../server/fleet/agent-memory.js');

const agent = `mem-read-${Date.now()}`;
for (const k of ['a', 'b', 'c']) storeMemory(agent, 'general', `key-${k}`, `value ${k}`);
const counts = () => db.prepare('SELECT key, access_count FROM agent_memories WHERE agent_id = ? ORDER BY key').all(agent).map(r => r.access_count);

// a stand-in express app: collect the handlers the module installs
const handlers = {};
const app = new Proxy({}, { get: (_, method) => (path, fn) => { handlers[`${String(method).toUpperCase()} ${path}`] = fn; } });
installAgentMemoryRoutes(app);
const call = (key, req) => new Promise((resolve, reject) => {
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json: body => resolve({ status: res.statusCode, body }) };
  handlers[key]({ params: {}, query: {}, body: {}, ...req }, res, reject);
});

test('GET /api/fleet/memory/:agentId returns memories and writes nothing', async () => {
  const before = counts();
  const { status, body } = await call('GET /api/fleet/memory/:agentId', { params: { agentId: agent } });
  assert.equal(status, 200);
  assert.equal(body.count, 3);
  assert.deepEqual(counts(), before, 'access_count unchanged by a read');
  assert.equal(recallMemories(agent, { touch: false }).length, 3);
  assert.deepEqual(counts(), before, 'touch:false is a pure read');
});

test('an agent recall still counts each row once', () => {
  const before = counts();
  const rows = recallMemories(agent, { limit: 2 });
  assert.equal(rows.length, 2);
  const after = counts();
  assert.equal(after.reduce((s, n) => s + n, 0) - before.reduce((s, n) => s + n, 0), 2, 'two rows recalled, two accesses counted');
});
