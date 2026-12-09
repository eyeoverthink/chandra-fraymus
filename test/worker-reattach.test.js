// R8 audit 2026-12-08, Halo gap 1: the hub dropped a running generated shot after 8 missed polls, gave back the card
// and shipped the flat shot while the worker finished the clip. A fake worker on loopback, a fake clock (sleep advances
// it at once): 60 s of failed fetches mid-job still delivers the clip; a definitive error falls back; the deadline
// cancels the job on the worker; the card lease is given back exactly once, never while the worker reports the job running.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runOnWorker, jobDigest, POLL } from '../server/media/workers.js';
import { prepareGeneratedShots, wanGenerate } from '../server/media/generated-shot.js';
import { db } from '../server/db.js';
import { DATA_DIR } from '../server/config.js';

const SCRATCH = join(DATA_DIR, 'test-scratch', 'worker-reattach');
const sha = b => createHash('sha256').update(b).digest('hex');

/** A moving 2 s clip, made once. */
function makeClip() {
  mkdirSync(SCRATCH, { recursive: true });
  const f = join(SCRATCH, 'fake-clip.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=160x288:r=24:d=2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', f], { timeout: 60_000 });
  return readFileSync(f);
}

/**
 * A fake worker. `script(t, job)` → what it does at fake time t (seconds since the job was posted): 'drop' (destroys the
 * connection: no answer), 'running', 'done', 'error', or a number (an HTTP status). Cancel makes the job end in error
 * after `cancelAfterS`.
 */
async function fakeWorker({ clock, script, clip, cancelAfterS = 4 }) {
  const jobs = new Map(), log = { polls: 0, drops: 0, cancels: 0, gets: [] };
  const server = createServer((req, res) => {
    let body = ''; req.on('data', d => { body += d; });
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const parts = req.url.split('/').filter(Boolean);
      if (req.method === 'POST' && req.url === '/jobs') {
        const j = JSON.parse(body), files = Object.fromEntries(Object.entries(j.files || {}).map(([k, v]) => [k, Buffer.from(v, 'base64')]));
        const job = { id: j.id, nonce: j.nonce, digest: jobDigest(j.kind, j.spec, files), postedAt: clock(), cancelledAt: null };
        jobs.set(j.id, job);
        return send(200, { id: j.id, state: 'running', stage: 'starting', progress: 0, digest: job.digest });
      }
      const job = jobs.get(parts[1]);
      if (!job) return send(404, { error: 'no such job' });
      const t = (clock() - job.postedAt) / 1000;
      const state = () => {
        if (job.cancelledAt != null) return (clock() - job.cancelledAt) / 1000 >= cancelAfterS ? 'error' : 'running';
        return script(t, job);
      };
      if (req.method === 'POST' && parts[2] === 'cancel') { log.cancels++; if (state() !== 'running') return send(409, { error: 'not running', state: state() }); job.cancelledAt = clock(); return send(202, { id: job.id, state: 'running', stage: 'cancelling' }); }
      if (req.method === 'POST' && parts[2] === 'ack') return send(200, { ok: true });
      if (req.method === 'GET' && parts[2] === 'files') return (res.writeHead(200, { 'Content-Type': 'video/mp4' }), res.end(clip));
      if (req.method === 'GET' && parts.length === 2) {
        log.polls++;
        const s = state();
        log.gets.push([+t.toFixed(1), typeof s === 'string' ? s : String(s)]);
        if (s === 'drop') { log.drops++; return req.socket.destroy(); }
        if (typeof s === 'number') return send(s, { error: `fake ${s}` });
        if (s === 'done') return send(200, { id: job.id, state: 'done', stage: 'done', progress: 1, files: [{ name: 'clip.mp4', sha256: sha(clip) }],
          receipt: { id: job.id, nonce: job.nonce, digest: job.digest, outputs: { 'clip.mp4': sha(clip) }, seconds: t, worker: 'fake', detail: { engine: 'fake-wan' } } });
        if (s === 'error') return send(200, { id: job.id, state: 'error', stage: 'failed', error: job.cancelledAt != null ? 'cancelled by the hub' : 'CUDA out of memory' });
        return send(200, { id: job.id, state: 'running', stage: 'sampling', progress: Math.min(0.99, t / 100) });
      }
      send(404, { error: 'not found' });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const worker = { name: 'fake', url: `http://127.0.0.1:${server.address().port}`, gpuLock: { held: false } };
  return { worker, jobs, log, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}

/** A clock that only moves when the code under test sleeps. */
function fakeTime() {
  let t = 1_000_000;
  return { clock: () => t, sleep: async ms => { t += ms; await new Promise(r => setImmediate(r)); }, advance: ms => { t += ms; } };
}

/** A lease that counts its releases and records whether the worker still reported the job running at that moment. */
function countingLease(fw) {
  const releases = [];
  return { releases, acquire: async () => ({ ok: true, worker: fw.worker, release: async () => {
    const states = [...fw.jobs.values()].map(j => (j.cancelledAt != null ? 'cancel-pending' : 'posted'));
    const last = fw.log.gets.at(-1)?.[1] ?? null;
    releases.push({ lastPollState: last, jobs: states.length });
  } }) };
}

const SHOT = [{ say: 'Halo headphones on the night bus', setting: 'city', product: true }];

test('60 s of failed fetches in the middle of a job: the hub re-attaches by id and delivers the clip', async t => {
  const clip = makeClip(), time = fakeTime();
  // running 0–20 s, NO ANSWER 20–80 s (60 s), running again until 100 s, then done
  const fw = await fakeWorker({ clock: time.clock, clip, script: s => (s < 20 ? 'running' : s < 80 ? 'drop' : s < 100 ? 'running' : 'done') });
  t.after(async () => { await fw.close(); db.prepare(`DELETE FROM worker_jobs WHERE worker = 'fake'`).run(); rmSync(SCRATCH, { recursive: true, force: true }); });
  const lease = countingLease(fw);
  const r = await prepareGeneratedShots({ shots: SHOT, brand: { name: 'Halo' }, briefText: 'Halo headphones', shapes: ['9:16'], workDir: join(SCRATCH, 'a'),
    deps: { lease, generate: args => wanGenerate({ ...args, runOpts: { sleep: time.sleep, clock: time.clock } }) } });
  const row = r.report[0];
  assert.equal(row.status, 'generated', row.why);
  assert.ok(r.clips[0]?.file, 'the clip is delivered');
  // R9: a flat-look clip is stylised to the drawn world; the worker's own file is kept as its source
  assert.ok(r.clips[0].stylized, 'the flat look stylises the clip');
  assert.equal(sha(readFileSync(r.clips[0].stylized.source)), sha(clip), 'the delivered clip is the worker\'s, hash for hash');
  assert.ok(fw.log.drops >= 5, `polls failed during the gap (${fw.log.drops})`);
  const v = row.variants.portrait;
  assert.equal(v.contact.reattached, 1);
  assert.ok(v.contact.longestGapS >= 55, `the gap without contact was ~60 s (${v.contact.longestGapS})`);
  assert.equal(fw.log.cancels, 0, 'nothing was cancelled');
  assert.equal(lease.releases.length, 1, 'the lease is given back exactly once');
  assert.equal(lease.releases[0].lastPollState, 'done', 'the lease is given back after the worker reported the job done');
  const dbRow = db.prepare(`SELECT state FROM worker_jobs WHERE worker = 'fake' ORDER BY created_at DESC LIMIT 1`).get();
  assert.equal(dbRow.state, 'done');
});

test('a definitive worker error falls back to the flat shot at once; the lease is given back once', async t => {
  const clip = makeClip(), time = fakeTime();
  const fw = await fakeWorker({ clock: time.clock, clip, script: s => (s < 30 ? 'running' : 'error') });
  t.after(async () => { await fw.close(); db.prepare(`DELETE FROM worker_jobs WHERE worker = 'fake'`).run(); rmSync(SCRATCH, { recursive: true, force: true }); });
  const lease = countingLease(fw);
  const r = await prepareGeneratedShots({ shots: SHOT, brand: { name: 'Halo' }, shapes: ['9:16'], workDir: join(SCRATCH, 'b'),
    deps: { lease, generate: args => wanGenerate({ ...args, runOpts: { sleep: time.sleep, clock: time.clock } }) } });
  assert.equal(r.report[0].status, 'fallback');
  assert.match(r.report[0].why, /CUDA out of memory/);
  assert.equal(lease.releases.length, 1);
  assert.equal(lease.releases[0].lastPollState, 'error');
  assert.equal(fw.log.cancels, 0, 'a job that already ended is not cancelled');
  // and it gave up promptly: no 30-min wait
  assert.ok(fw.log.gets.at(-1)[0] < 40, `stopped at ${fw.log.gets.at(-1)[0]} s`);
});

test('a worker that forgets the job (404) and one that refuses the token (401) are definitive', async t => {
  const clip = makeClip(), time = fakeTime();
  const fw = await fakeWorker({ clock: time.clock, clip, script: s => (s < 10 ? 'running' : 401) });
  t.after(async () => { await fw.close(); db.prepare(`DELETE FROM worker_jobs WHERE worker = 'fake'`).run(); rmSync(SCRATCH, { recursive: true, force: true }); });
  await assert.rejects(() => runOnWorker(fw.worker, { id: 'reattach-401', kind: 'i2v', spec: { a: 1 }, files: {} }, { outDir: join(SCRATCH, 'c'), sleep: time.sleep, clock: time.clock, poll: { cancelWaitMs: 20_000 } }),
    e => /fake 401 while it worked; cancelled on the worker/.test(e.message));
  assert.equal(fw.log.cancels, 1, 'giving up on a job that may still run cancels it');
  fw.jobs.clear();
  const time2 = fakeTime();
  const fw2 = await fakeWorker({ clock: time2.clock, clip, script: () => 'running' });
  t.after(() => fw2.close());
  const p = runOnWorker(fw2.worker, { id: 'reattach-404', kind: 'i2v', spec: { a: 2 }, files: {} }, { outDir: join(SCRATCH, 'd'), sleep: async ms => { await time2.sleep(ms); if (time2.clock() > 1_000_000 + 10_000) fw2.jobs.clear(); }, clock: time2.clock });
  await assert.rejects(() => p, e => /no longer has the job/.test(e.message) && e.workerState === 'gone');
});

test('at the deadline the job is cancelled on the worker, and the hub waits until it stops before the lease goes back', async t => {
  const clip = makeClip(), time = fakeTime();
  const fw = await fakeWorker({ clock: time.clock, clip, cancelAfterS: 6, script: () => 'running' });   // never finishes on its own
  t.after(async () => { await fw.close(); db.prepare(`DELETE FROM worker_jobs WHERE worker = 'fake'`).run(); rmSync(SCRATCH, { recursive: true, force: true }); });
  const lease = countingLease(fw);
  const r = await prepareGeneratedShots({ shots: SHOT, brand: { name: 'Halo' }, shapes: ['9:16'], workDir: join(SCRATCH, 'e'),
    deps: { lease, generate: args => wanGenerate({ ...args, timeoutMs: 120_000, runOpts: { sleep: time.sleep, clock: time.clock } }) } });
  assert.equal(r.report[0].status, 'fallback');
  assert.match(r.report[0].why, /no result after 2 min; cancelled on the worker \(the job is error now\)/);
  assert.equal(fw.log.cancels, 1);
  assert.equal(lease.releases.length, 1);
  assert.equal(lease.releases[0].lastPollState, 'error', 'the lease went back only after the worker stopped the job');
});

test('poll backoff: gaps grow by POLL.factor to POLL.maxMs, and reset after an answer', async t => {
  const clip = makeClip(), time = fakeTime();
  const gaps = [];
  const fw = await fakeWorker({ clock: time.clock, clip, script: s => (s < 300 ? 'drop' : 'done') });
  t.after(async () => { await fw.close(); db.prepare(`DELETE FROM worker_jobs WHERE worker = 'fake'`).run(); rmSync(SCRATCH, { recursive: true, force: true }); });
  const r = await runOnWorker(fw.worker, { id: 'reattach-backoff', kind: 'i2v', spec: { a: 3 }, files: {} }, { outDir: join(SCRATCH, 'f'), sleep: async ms => { gaps.push(ms); await time.sleep(ms); }, clock: time.clock });
  assert.equal(r.outputs[0].sha256, sha(clip));
  assert.equal(gaps[0], POLL.firstMs);
  for (let i = 1; i < gaps.length; i++) assert.ok(gaps[i] >= gaps[i - 1] && gaps[i] <= POLL.maxMs, `gap ${i}: ${gaps[i]}`);
  assert.equal(Math.max(...gaps), POLL.maxMs);
  assert.ok(gaps.length < 25, `${gaps.length} polls over 300 s, not 150`);
});
