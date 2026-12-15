import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import sharp from 'sharp';

const dir = mkdtempSync(join(tmpdir(), 'chandra-media-routes-'));
process.env.CHANDRA_DATA_DIR = dir;
process.env.ROUTES_TEST_KEY = 'sk-routes-7';
const { db } = await import('../server/db.js');
const reg = await import('../server/media/providers/registry.js');
const { installMediaProviderRoutes } = await import('../server/media/providers/routes.js');
const { getJob } = await import('../server/media/providers/jobs.js');

const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
let hold = null;
const fake = {
  capabilities: i => i.capabilities,
  status: async () => ({ ready: true, why: '' }),
  run: async (i, cap, input, ctx) => {
    if (hold) await hold;
    mkdirSync(ctx.outDir, { recursive: true });
    const p = join(ctx.outDir, 'out.mp4');
    writeFileSync(p, mp4);
    fake.lastInput = input;
    return { files: [{ path: p, mime: 'video/mp4' }], meta: {} };
  },
};

let server, url;
before(async () => {
  reg.registerAdapter('fake', fake);
  const cfg = join(dir, 'providers.json');
  writeFileSync(cfg, JSON.stringify([
    { id: 'fake-video', type: 'fake', capabilities: ['t2v', 'i2v'], keyEnv: 'ROUTES_TEST_KEY', endpoint: 'https://secret-host.example/v1' },
  ]));
  reg.loadProviders({ path: cfg, env: {} });
  const app = express();
  app.use(express.json());
  installMediaProviderRoutes(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => { try { server.close(); } catch {} try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const post = (path, body) => fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); } throw new Error('timed out'); }

test('a t2v job runs on the provider and its clip lands in data/video', async () => {
  const r = await post('/api/media/jobs', { capability: 't2v', input: { prompt: 'a robot waves', seconds: 4 } });
  assert.equal(r.status, 202);
  const { jobId } = await r.json();
  const job = await until(() => { const j = getJob(jobId); return j.status === 'done' && j; });
  assert.equal(job.providerId, 'fake-video');
  const f = job.output.files[0];
  assert.match(f.file, /^\d{13}-[0-9a-f]{8}\.mp4$/);
  assert.equal(f.url, `/video/${f.file}`);
  assert.ok(existsSync(join(dir, 'video', f.file)));
});

test('an unknown provider is a 409 that lists the ready ones', async () => {
  const r = await post('/api/media/jobs', { capability: 't2v', providerId: 'nope', input: { prompt: 'x', seconds: 2 } });
  assert.equal(r.status, 409);
  assert.deepEqual((await r.json()).ready, ['fake-video']);
});

test('bad input is a 400: seconds out of range, missing prompt, unknown capability, inpaint', async () => {
  for (const body of [
    { capability: 't2v', input: { prompt: 'x', seconds: 31 } },
    { capability: 't2v', input: { seconds: 3 } },
    { capability: 'teleport', input: { prompt: 'x' } },
    { capability: 'i2v', input: { prompt: 'x', seconds: 3, image: '../chandra.db' } },
  ]) assert.equal((await post('/api/media/jobs', body)).status, 400, JSON.stringify(body));
  const r = await post('/api/media/jobs', { capability: 'inpaint', input: { prompt: 'x' } });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /\/api\/media\/inpaint/);
});

test('i2v resolves the start image inside data/media and passes a full path to the provider', async () => {
  mkdirSync(join(dir, 'media'), { recursive: true });
  await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toFile(join(dir, 'media', 'start.png'));
  const r = await post('/api/media/jobs', { capability: 'i2v', input: { prompt: 'go', seconds: 3, image: '/media/start.png' } });
  assert.equal(r.status, 202);
  const { jobId } = await r.json();
  await until(() => getJob(jobId).status === 'done');
  assert.equal(fake.lastInput.image, join(dir, 'media', 'start.png'));
  assert.equal(getJob(jobId).input.image, 'start.png');
});

test('ids query returns jobs in order; cancel marks a queued or running job cancelled', async () => {
  let release; hold = new Promise(r => { release = r; });
  const a = await (await post('/api/media/jobs', { capability: 't2v', input: { prompt: 'a', seconds: 2 } })).json();
  const b = await (await post('/api/media/jobs', { capability: 't2v', input: { prompt: 'b', seconds: 2 } })).json();
  const list = await (await fetch(`${url}/api/media/jobs?ids=${b.jobId},${a.jobId}`)).json();
  assert.deepEqual(list.jobs.map(j => j.id), [b.jobId, a.jobId]);
  const one = await (await fetch(`${url}/api/media/jobs/${a.jobId}`)).json();
  assert.equal(one.job.id, a.jobId);
  assert.equal((await fetch(`${url}/api/media/jobs/mj_000000000000`)).status, 404);
  assert.equal((await post(`/api/media/jobs/${a.jobId}/cancel`, {})).status, 200);
  hold = null; release();
  await until(() => getJob(a.jobId).status === 'cancelled');
  await until(() => getJob(b.jobId).status === 'done');
});

test('job JSON never contains the key, its env name or the endpoint', async () => {
  const r = await post('/api/media/jobs', { capability: 't2v', input: { prompt: 'z', seconds: 2 } });
  const { jobId } = await r.json();
  await until(() => getJob(jobId).status === 'done');
  const text = await (await fetch(`${url}/api/media/jobs/${jobId}`)).text();
  for (const bad of ['sk-routes-7', 'ROUTES_TEST_KEY', 'secret-host.example', dir.replace(/\\/g, '\\\\')]) assert.ok(!text.includes(bad), `${bad} leaked`);
});
