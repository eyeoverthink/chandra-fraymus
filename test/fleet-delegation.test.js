// Delegation is bounded in width, and a stopped run withdraws its approval (the 2026-12-05 delegation storm).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';

migrateWorkspaces();
const { delegationAllowed, recordDelegation, cancelRun, decideApproval } = await import('../server/fleet/runtime.js');

test('a conversation may not send the same task to the same agent twice, nor delegate without end', () => {
  const root = randomUUID();
  const first = delegationAllowed(root, 'forge_keeper', 'Model the full-stack primitives as ECS components');
  assert.equal(first.ok, true);
  recordDelegation(first);
  const again = delegationAllowed(root, 'forge_keeper', '  Model the full-stack   primitives as ECS components ');
  assert.equal(again.ok, false);
  assert.match(again.reason, /already given this task/);
  // the same task to another agent is a different delegation
  const other = delegationAllowed(root, 'fraymus_java_baremetal', 'Model the full-stack primitives as ECS components');
  assert.equal(other.ok, true);
  recordDelegation(other);
  for (const n of [1, 2]) { const d = delegationAllowed(root, 'dev_archivist', `part ${n}`); assert.equal(d.ok, true); recordDelegation(d); }
  const fifth = delegationAllowed(root, 'creation-director', 'one more');
  assert.equal(fifth.ok, false);
  assert.match(fifth.reason, /limit 4/);
  // a new conversation starts with its own allowance
  assert.equal(delegationAllowed(randomUUID(), 'creation-director', 'one more').ok, true);
});

test('stopping a run withdraws the approval it was waiting on, so no orphan card is left', async () => {
  const thread = randomUUID(), run = randomUUID(), id = randomUUID(), t = Date.now();
  db.prepare('INSERT INTO threads (id, user_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(thread, 'local', 'forge_keeper', 'Delegated: test', t, t);
  db.prepare("INSERT INTO runs (id, thread_id, user_id, status, provider, model, steps, created_at, updated_at) VALUES (?, ?, 'local', 'awaiting_approval', 'ollama', 'forge_keeper:default', 1, ?, ?)").run(run, thread, t, t);
  db.prepare("INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at) VALUES (?, ?, ?, 'local', 'c1', 'agent_forge', '{}', 'pending', ?)").run(id, run, thread, t);
  assert.equal(cancelRun(run, 'test'), true);
  assert.equal(db.prepare('SELECT status FROM runs WHERE id = ?').get(run).status, 'cancelled');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(id).status, 'cancelled');
  // a click on the old card can no longer restart the run
  await assert.rejects(() => decideApproval('local', id, true), /Already decided/);
  assert.equal(cancelRun(run), false, 'an ended run is left alone');
});
