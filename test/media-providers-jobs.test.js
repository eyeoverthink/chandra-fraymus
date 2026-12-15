import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'chandra-media-jobs-'));
process.env.CHANDRA_DATA_DIR = dir;
const { db } = await import('../server/db.js');
const jobs = await import('../server/media/providers/jobs.js');
const secrets = await import('../server/media/providers/secrets.js');

after(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await wait(10); }
  throw new Error('timed out');
}

test('creates, updates and lists jobs', () => {
  const a = jobs.createJob({ capability: 't2v', providerId: 'p1', input: { prompt: 'a' } });
  const b = jobs.createJob({ capability: 'music', providerId: 'p2', input: { prompt: 'b' } });
  assert.match(a.id, /^mj_[0-9a-f]{12}$/);
  assert.equal(a.status, 'queued');
  assert.equal(a.progress, 0);
  jobs.updateJob(a.id, { status: 'running', progress: 0.5, stage: 'sampling' });
  const got = jobs.getJob(a.id);
  assert.equal(got.status, 'running');
  assert.equal(got.progress, 0.5);
  assert.equal(got.stage, 'sampling');
  assert.deepEqual(got.input, { prompt: 'a' });
  assert.deepEqual(jobs.listJobs([b.id, a.id]).map(j => j.id), [b.id, a.id]);
  assert.equal(jobs.getJob('mj_000000000000'), null);
});

test('gpu lane runs one at a time; remote lane honours its cap of 2', async () => {
  const log = [];
  let live = 0, maxLive = 0;
  const runFn = name => async () => { live++; maxLive = Math.max(maxLive, live); log.push(`s${name}`); await wait(30); log.push(`e${name}`); live--; return { ok: name }; };
  const ids = [1, 2, 3].map(n => {
    const j = jobs.createJob({ capability: 'inpaint', providerId: 'local', input: {} });
    jobs.enqueue(j, runFn(n), { lane: 'gpu' });
    return j.id;
  });
  await until(() => ids.every(id => jobs.getJob(id).status === 'done'));
  assert.equal(maxLive, 1);
  assert.deepEqual(log, ['s1', 'e1', 's2', 'e2', 's3', 'e3']);
  assert.deepEqual(jobs.getJob(ids[0]).output, { ok: 1 });
  assert.equal(jobs.getJob(ids[0]).progress, 1);

  live = 0; maxLive = 0;
  const rids = [1, 2, 3].map(n => {
    const j = jobs.createJob({ capability: 't2v', providerId: 'remote', input: {} });
    jobs.enqueue(j, runFn(n), { lane: 'remote' });
    return j.id;
  });
  await until(() => rids.every(id => jobs.getJob(id).status === 'done'));
  assert.equal(maxLive, 2);
});

test('a throwing run marks the job failed with the message', async () => {
  const j = jobs.createJob({ capability: 't2v', providerId: 'x', input: {} });
  jobs.enqueue(j, async () => { throw new Error('boom'); }, { lane: 'remote' });
  await until(() => jobs.getJob(j.id).status === 'failed');
  assert.match(jobs.getJob(j.id).error, /boom/);
});

test('onProgress updates stage and progress', async () => {
  const j = jobs.createJob({ capability: 't2v', providerId: 'x', input: {} });
  let release;
  jobs.enqueue(j, async ctx => { ctx.onProgress('sampling', 0.4); await new Promise(r => { release = r; }); return {}; }, { lane: 'remote' });
  await until(() => jobs.getJob(j.id).stage === 'sampling');
  assert.equal(jobs.getJob(j.id).progress, 0.4);
  assert.equal(jobs.getJob(j.id).status, 'running');
  release();
  await until(() => jobs.getJob(j.id).status === 'done');
});

test('cancel a queued job: it is cancelled and never runs', async () => {
  let release;
  const busy = jobs.createJob({ capability: 'inpaint', providerId: 'local', input: {} });
  jobs.enqueue(busy, () => new Promise(r => { release = () => r({}); }), { lane: 'gpu' });
  let ran = false;
  const second = jobs.createJob({ capability: 'inpaint', providerId: 'local', input: {} });
  jobs.enqueue(second, async () => { ran = true; return {}; }, { lane: 'gpu' });
  await until(() => jobs.getJob(busy.id).status === 'running');
  assert.equal(jobs.cancelJob(second.id), true);
  assert.equal(jobs.getJob(second.id).status, 'cancelled');
  release();
  await until(() => jobs.getJob(busy.id).status === 'done');
  await wait(30);
  assert.equal(ran, false);
  assert.equal(jobs.getJob(second.id).status, 'cancelled');
});

test('cancel a running job aborts its signal and ends cancelled', async () => {
  const j = jobs.createJob({ capability: 't2v', providerId: 'x', input: {} });
  jobs.enqueue(j, ctx => new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('aborted')))), { lane: 'remote' });
  await until(() => jobs.getJob(j.id).status === 'running');
  assert.equal(jobs.cancelJob(j.id), true);
  await until(() => jobs.getJob(j.id).status === 'cancelled');
});

test('closeStaleJobs marks rows of a dead process failed with "server restarted"', () => {
  const now = Date.now();
  db.prepare(`INSERT INTO media_jobs (id, capability, provider_id, status, progress, input_json, owner, created_at, updated_at)
              VALUES ('mj_deadbeef0001', 't2v', 'x', 'running', 0.3, '{}', '999999999', ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO media_jobs (id, capability, provider_id, status, progress, input_json, owner, created_at, updated_at)
              VALUES ('mj_deadbeef0002', 't2v', 'x', 'queued', 0, '{}', '999999999', ?, ?)`).run(now, now);
  jobs.closeStaleJobs();
  for (const id of ['mj_deadbeef0001', 'mj_deadbeef0002']) {
    const j = jobs.getJob(id);
    assert.equal(j.status, 'failed');
    assert.equal(j.error, 'server restarted');
  }
});

test('redact strips key values, key names, bearer tokens, query keys and urls', () => {
  process.env.TEST_MEDIA_KEY = 'sk-abc123';
  secrets.registerSecretSource(() => ['TEST_MEDIA_KEY']);
  const out = secrets.redact('401 sk-abc123 TEST_MEDIA_KEY Bearer xyz.tok https://h.example/v1?key=sk-abc123 token=zz9');
  for (const bad of ['sk-abc123', 'TEST_MEDIA_KEY', 'xyz.tok', 'https://', 'h.example', 'zz9']) assert.ok(!out.includes(bad), `${bad} leaked: ${out}`);
  assert.match(out, /\[redacted\]/);
  assert.equal(secrets.keyFor({ keyEnv: 'TEST_MEDIA_KEY' }), 'sk-abc123');
  assert.equal(secrets.keyFor({}), null);
});

test('updateJob stores the error redacted', () => {
  process.env.TEST_MEDIA_KEY = 'sk-abc123';
  secrets.registerSecretSource(() => ['TEST_MEDIA_KEY']);
  const j = jobs.createJob({ capability: 't2v', providerId: 'x', input: {} });
  jobs.updateJob(j.id, { status: 'failed', error: 'denied for sk-abc123' });
  assert.ok(!jobs.getJob(j.id).error.includes('sk-abc123'));
});
