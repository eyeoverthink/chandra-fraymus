import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { triageOuroborosBacklog, ouroborosBacklog } from '../server/intelligence/self-modification.js';
await import('../server/intelligence/ouroboros-cycle.js');   // creates the ouroboros tables

const ts = d => d.toISOString().replace('T', ' ').slice(0, 19);
function seed() {
  db.exec(`DELETE FROM ouroboros_proposals; DELETE FROM ouroboros_cycles;`);
  db.prepare(`INSERT INTO ouroboros_cycles (id, status) VALUES ('c1', 'complete')`).run();
  const ins = db.prepare(`INSERT INTO ouroboros_proposals (id, cycle_id, category, title, target_files, status, created_at) VALUES (?, 'c1', 'performance', ?, ?, 'accepted', ?)`);
  const old = ts(new Date(Date.now() - 30 * 86_400_000)), fresh = ts(new Date(Date.now() - 2 * 86_400_000));
  ins.run('gone', 'targets a file that no longer exists', JSON.stringify(['server/does-not-exist-anywhere.js']), fresh);
  ins.run('none', 'names no target at all', JSON.stringify([]), fresh);
  ins.run('stale', 'real target but accepted a month ago', JSON.stringify(['server/media/cutdown.js']), old);
  ins.run('keep', 'real target, accepted two days ago', JSON.stringify(['server/media/cutdown.js']), fresh);
  db.prepare(`INSERT INTO ouroboros_proposals (id, cycle_id, category, title, status, created_at) VALUES ('done', 'c1', 'testing', 'already implemented', 'implemented', ?)`).run(old);
}

test('dry run reports what would expire and changes nothing', () => {
  seed();
  const r = triageOuroborosBacklog({ dryRun: true });
  assert.equal(r.accepted, 4);
  assert.equal(r.expired, 3);
  assert.deepEqual(r.reasons, { noTarget: 2, stale: 1 });
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM ouroboros_proposals WHERE status = 'accepted'`).get().c, 4, 'dry run touched nothing');
});

test('triage expires unbuildable and stale proposals, keeps fresh buildable ones, never deletes', () => {
  seed();
  const r = triageOuroborosBacklog();
  assert.equal(r.expired, 3);
  const st = Object.fromEntries(db.prepare(`SELECT id, status FROM ouroboros_proposals`).all().map(x => [x.id, x.status]));
  assert.deepEqual(st, { gone: 'expired', none: 'expired', stale: 'expired', keep: 'accepted', done: 'implemented' });
  assert.match(db.prepare(`SELECT review_notes n FROM ouroboros_proposals WHERE id = 'stale'`).get().n, /\[triage .*\] expired: accepted over 14 days ago/);
  assert.equal(ouroborosBacklog().accepted, 1, 'the backlog count the gate reads is refreshed');
  assert.equal(triageOuroborosBacklog().expired, 0, 'running it again is a no-op');
});
