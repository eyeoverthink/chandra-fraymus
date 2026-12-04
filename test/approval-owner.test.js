// Approvals raised by autonomous runs (user 'system') can be decided by the person running Chandra ('local').
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';

migrateWorkspaces();
const { decideApproval } = await import('../server/fleet/runtime.js');

function seed(userId) {
  const thread = randomUUID(), run = randomUUID(), id = randomUUID(), t = Date.now();
  db.prepare('INSERT INTO threads (id, user_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(thread, userId, 'concierge', 'test', t, t);
  db.prepare("INSERT INTO runs (id, thread_id, user_id, status, provider, model, steps, created_at, updated_at) VALUES (?, ?, ?, 'awaiting_approval', 'ollama', 'concierge:default', 1, ?, ?)").run(run, thread, userId, t, t);
  db.prepare("INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at) VALUES (?, ?, ?, ?, 'c1', 'creation.full_pipeline', '{}', 'pending', ?)").run(id, run, thread, userId, t);
  return id;
}

test('the operator can decide an approval raised by an autonomous run', async () => {
  const id = seed('system');
  const r = await decideApproval(undefined, id, false);
  assert.equal(r.status, 'rejected');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(id).status, 'rejected');
  await assert.rejects(() => decideApproval('local', id, false), /Already decided/);
});

test("another user's approval is still not found", async () => {
  const id = seed('someone-else');
  await assert.rejects(() => decideApproval('local', id, true), /Approval not found/);
});
