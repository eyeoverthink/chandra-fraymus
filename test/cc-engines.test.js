import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import '../server/intelligence/swarm.js';
import { sweepStaleTransients, sweepOrphansFromPreviousProcess } from '../server/intelligence/transient-sweeper.js';

const ins = (id, status, age) => db.prepare("INSERT INTO swarm_sessions (id, task, status, created_at) VALUES (?, 't', ?, ?)").run(id, status, Date.now() - age);

test('stale running swarm sessions are closed by the sweep', () => {
  ins('sw-old', 'running', 3 * 3600_000);
  ins('sw-new', 'running', 60_000);
  ins('sw-done', 'completed', 3 * 3600_000);
  const r = sweepStaleTransients({ trigger: 'test' });
  assert.equal(r.swarm_sessions, 1);
  const get = id => db.prepare('SELECT status, synthesis FROM swarm_sessions WHERE id = ?').get(id);
  assert.equal(get('sw-old').status, 'error');
  assert.match(get('sw-old').synthesis, /swept: interrupted/);
  assert.equal(get('sw-new').status, 'running');
  assert.equal(get('sw-done').status, 'completed');
});

test('boot orphan sweep closes swarm sessions from before this process', () => {
  ins('sw-orphan', 'running', 60_000);
  const r = sweepOrphansFromPreviousProcess();
  assert.ok(r.swarm_sessions >= 1);
  assert.equal(db.prepare("SELECT status FROM swarm_sessions WHERE id = 'sw-orphan'").get().status, 'error');
});
