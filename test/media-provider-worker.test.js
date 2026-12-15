import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';

const dir = mkdtempSync(join(tmpdir(), 'chandra-media-worker-'));
process.env.CHANDRA_DATA_DIR = dir;
const { db } = await import('../server/db.js');
const { createWorkerAdapter } = await import('../server/media/providers/adapters/worker.js');

after(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const health = [{ name: 'home', ok: true, busy: false, capabilities: { inpaint: { ready: true }, i2v: { ready: true }, music: { ready: false, problems: ['no model'] }, video: { ready: true }, matte: { ready: true } } }];

function deps(over = {}) {
  const calls = { run: [], cancel: [] };
  return {
    calls,
    workersStatus: async () => health,
    runOnWorker: async (worker, job, opts) => {
      calls.run.push({ worker, job, opts });
      opts.onProgress?.('sampling', 0.5);
      mkdirSync(opts.outDir, { recursive: true });
      const p = join(opts.outDir, job.kind === 'inpaint' ? 'plate.png' : 'clip.mp4');
      writeFileSync(p, 'x');
      return { receipt: {}, outputs: [{ name: job.kind === 'inpaint' ? 'plate.png' : 'clip.mp4', path: p, bytes: 1, sha256: 'a' }], seconds: 1 };
    },
    cancelOnWorker: async (name, id) => { calls.cancel.push([name, id]); },
    ...over,
  };
}

const instance = { id: 'worker-home', type: 'worker', worker: 'home' };
const ctx = (extra = {}) => ({ jobId: 'mj_abc', outDir: join(dir, 'out'), onProgress: () => {}, signal: new AbortController().signal, ...extra });

test('maps the worker kinds it reports to capabilities', async () => {
  const d = deps();
  const a = createWorkerAdapter(d);
  await a.status(instance);   // capabilities come from the last health read
  assert.deepEqual(a.capabilities(instance).sort(), ['i2v', 'inpaint', 'music']);
  assert.deepEqual(await a.status(instance), { ready: true, why: '' });
  assert.deepEqual(await a.status({ ...instance, worker: 'gone' }), { ready: false, why: 'worker gone is not configured' });
});

test('inpaint sends an RGBA picture whose alpha is 0 inside the mask and 255 outside', async () => {
  const d = deps();
  const a = createWorkerAdapter(d);
  const image = join(dir, 'base.png'), mask = join(dir, 'mask.png');
  await sharp({ create: { width: 32, height: 16, channels: 3, background: '#3366cc' } }).png().toFile(image);
  const m = Buffer.alloc(32 * 16); for (let y = 0; y < 16; y++) for (let x = 0; x < 8; x++) m[y * 32 + x] = 255; // left quarter white
  await sharp(m, { raw: { width: 32, height: 16, channels: 1 } }).png().toFile(mask);
  const r = await a.run(instance, 'inpaint', { image, mask, prompt: 'a cat', strength: 0.7, seed: 5 }, ctx());
  const job = d.calls.run[0].job;
  assert.equal(job.kind, 'inpaint');
  assert.equal(job.spec.prompt, 'a cat');
  assert.equal(job.spec.denoise, 0.7);
  assert.equal(job.spec.seed, 5);
  const { data, info } = await sharp(job.files['image.png']).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.channels, 4);
  assert.equal(data[(0 * info.width + 2) * 4 + 3], 0);      // inside the mask
  assert.equal(data[(0 * info.width + 20) * 4 + 3], 255);   // outside
  assert.equal(data[(0 * info.width + 20) * 4 + 2], 0xcc);  // colour kept outside
  assert.deepEqual(r.files.map(f => f.mime), ['image/png']);
});

test('i2v sends the start picture and seconds; progress is forwarded', async () => {
  const d = deps();
  const a = createWorkerAdapter(d);
  const image = join(dir, 'start.png');
  await sharp({ create: { width: 16, height: 16, channels: 3, background: '#000' } }).png().toFile(image);
  const progress = [];
  const r = await a.run(instance, 'i2v', { image, prompt: 'waves', seconds: 4 }, ctx({ onProgress: (s, p) => progress.push([s, p]) }));
  const job = d.calls.run[0].job;
  assert.equal(job.kind, 'i2v');
  assert.deepEqual(Object.keys(job.files), ['start.png']);
  assert.equal(job.spec.seconds, 4);
  assert.deepEqual(progress[0], ['sampling', 0.5]);
  assert.deepEqual(r.files.map(f => f.mime), ['video/mp4']);
});

test('abort cancels the job on the worker', async () => {
  const ac = new AbortController();
  const d = deps({ runOnWorker: (worker, job) => new Promise((_, rej) => { setTimeout(() => { ac.abort(); setTimeout(() => rej(new Error('stopped')), 10); }, 10); }) });
  const a = createWorkerAdapter(d);
  await assert.rejects(a.run(instance, 'music', { prompt: 'calm piano', seconds: 30 }, ctx({ signal: ac.signal })));
  assert.equal(d.calls.cancel.length, 1);
  assert.equal(d.calls.cancel[0][0], 'home');
});

test('refuses a capability the worker does not offer', async () => {
  const a = createWorkerAdapter(deps());
  await assert.rejects(a.run(instance, 'voice', { text: 'hi' }, ctx()), /does not do voice/);
});
