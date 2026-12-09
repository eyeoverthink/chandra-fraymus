// R8 audit 2026-12-08: a music job read `status: 'error'` ("interrupted by restart") about 40 s into its run and kept
// that error text after it completed. Cause: a second process on the same data folder (a render beside the song) loaded
// music.js and its boot recovery closed EVERY running row. Now rows name their process (job-owner.js) and recovery
// closes only rows whose process is gone; a finished job clears any error text; a stage update heals a row of this
// process that was closed by mistake. The same for worker_jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { db } from '../server/db.js';
import { getSong, recoverMusicJobs, songTransitions } from '../server/media/music.js';
import { ownerAlive, closeOrphans, OWNER } from '../server/media/job-owner.js';

const ins = (id, status, owner) => db.prepare(`INSERT OR REPLACE INTO music_jobs (id, request, source, status, stage, created_at, owner) VALUES (?, 'test', 'test', ?, 'composing', ?, ?)`).run(id, status, Date.now(), owner);
/** The PID of a process that has exited. */
const deadPid = () => String(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout.trim());

test('ownerAlive: this process and a running one are alive; an exited one, an empty owner and junk are not', () => {
  assert.equal(ownerAlive(OWNER), true);
  assert.equal(ownerAlive(String(process.ppid)), true);
  assert.equal(ownerAlive(deadPid()), false);
  assert.equal(ownerAlive(null), false); assert.equal(ownerAlive(''), false); assert.equal(ownerAlive('abc'), false);
  assert.equal(ownerAlive('123', { kill: () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); } }), true);
});

test('recovery leaves a job of a live process running, and closes those of a dead process and legacy rows', t => {
  t.after(() => db.prepare(`DELETE FROM music_jobs WHERE id LIKE 'music-st-%'`).run());
  ins('music-st-live', 'running', OWNER);
  ins('music-st-other', 'running', String(process.ppid));     // another live process's job (the R8 case, seen from the second process)
  ins('music-st-dead', 'running', deadPid());
  ins('music-st-legacy', 'queued', null);
  ins('music-st-done', 'completed', deadPid());
  const n = recoverMusicJobs();
  assert.ok(n >= 2);
  assert.equal(getSong('music-st-live').status, 'running');
  assert.equal(getSong('music-st-live').error, null);
  assert.equal(getSong('music-st-other').status, 'running');
  assert.equal(getSong('music-st-dead').status, 'error'); assert.equal(getSong('music-st-dead').error, 'interrupted by restart');
  assert.equal(getSong('music-st-legacy').status, 'error');
  assert.equal(getSong('music-st-done').status, 'completed', 'a finished row is never touched');
});

test('importing music.js a second time (a second module instance) does not close a running job', async t => {
  t.after(() => db.prepare(`DELETE FROM music_jobs WHERE id LIKE 'music-st-%'`).run());
  ins('music-st-twice', 'running', OWNER);
  await import(`../server/media/music.js?second=${Date.now()}`);
  assert.equal(getSong('music-st-twice').status, 'running');
});

test('status transitions: a mistaken close is healed by the next stage update; completion clears the error text', t => {
  t.after(() => db.prepare(`DELETE FROM music_jobs WHERE id LIKE 'music-st-%'`).run());
  // the R8 row: running in this process, closed by an older recovery
  ins('music-st-r8', 'running', OWNER);
  db.prepare(`UPDATE music_jobs SET status = 'error', error = 'interrupted by restart', completed_at = ? WHERE id = 'music-st-r8'`).run(Date.now());
  songTransitions.stage('music-st-r8', 'home: listening for the words');
  let s = getSong('music-st-r8');
  assert.equal(s.status, 'running'); assert.equal(s.error, null); assert.equal(s.completedAt, null); assert.equal(s.stage, 'home: listening for the words');
  db.prepare(`UPDATE music_jobs SET status = 'error', error = 'interrupted by restart' WHERE id = 'music-st-r8'`).run();
  songTransitions.done('music-st-r8', { file: 'x.mp3', check_result: { ok: true } });
  s = getSong('music-st-r8');
  assert.equal(s.status, 'completed'); assert.equal(s.error, null, 'completed never keeps "interrupted by restart"'); assert.ok(s.completedAt > 0);
  // a real failure is not healed by a late stage update, and another process's closed row is not either
  ins('music-st-failed', 'running', OWNER);
  db.prepare(`UPDATE music_jobs SET status = 'error', error = 'the worker said no' WHERE id = 'music-st-failed'`).run();
  songTransitions.stage('music-st-failed', 'late');
  assert.equal(getSong('music-st-failed').status, 'error');
  ins('music-st-foreign', 'running', deadPid());
  db.prepare(`UPDATE music_jobs SET status = 'error', error = 'interrupted by restart' WHERE id = 'music-st-foreign'`).run();
  songTransitions.stage('music-st-foreign', 'late');
  assert.equal(getSong('music-st-foreign').status, 'error');
});

test('worker_jobs: the same owner rule', t => {
  t.after(() => db.prepare(`DELETE FROM worker_jobs WHERE id LIKE 'wj-st-%'`).run());
  const put = (id, owner) => db.prepare(`INSERT OR REPLACE INTO worker_jobs (id, worker, kind, state, created_at, owner) VALUES (?, 'w', 'i2v', 'running', ?, ?)`).run(id, Date.now(), owner);
  put('wj-st-live', OWNER); put('wj-st-dead', deadPid());
  closeOrphans(db, 'worker_jobs', { set: `state = 'error', error = 'interrupted by restart', completed_at = ?`, args: [Date.now()] });
  assert.equal(db.prepare(`SELECT state FROM worker_jobs WHERE id = 'wj-st-live'`).get().state, 'running');
  assert.equal(db.prepare(`SELECT state FROM worker_jobs WHERE id = 'wj-st-dead'`).get().state, 'error');
});
