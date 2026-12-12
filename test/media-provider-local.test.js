import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import sharp from 'sharp';

const dir = mkdtempSync(join(tmpdir(), 'chandra-media-local-'));
process.env.CHANDRA_DATA_DIR = dir;
process.env.CHANDRA_STUDIO_DIR = join(dir, 'no-studio-here');

// a fake ComfyUI: uploads, prompt, history (finished on the 2nd poll, or an error), view, free
const seen = { uploads: [], prompts: [], frees: 0, polls: 0 };
let historyError = false;
const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 200, b: 30 } } }).png().toBuffer();
const app = express();
app.get('/system_stats', (_q, r) => r.json({ system: { os: 'fake' } }));
app.post('/upload/image', (req, res) => {
  let body = Buffer.alloc(0);
  req.on('data', c => { body = Buffer.concat([body, c]); });
  req.on('end', () => { const m = /filename="([^"]+)"/.exec(body.toString('latin1')); seen.uploads.push(m?.[1]); res.json({ name: m?.[1], subfolder: '', type: 'input' }); });
});
app.post('/prompt', express.json({ limit: '5mb' }), (req, res) => { seen.prompts.push(req.body.prompt); seen.polls = 0; res.json({ prompt_id: `p${seen.prompts.length}` }); });
app.get('/history/:id', (req, res) => {
  seen.polls++;
  if (seen.polls < 2) return res.json({});
  if (historyError) return res.json({ [req.params.id]: { status: { status_str: 'error', messages: [['execution_error', { exception_message: 'oom' }]] }, outputs: {} } });
  res.json({ [req.params.id]: { status: { status_str: 'success' }, outputs: { 9: { images: [{ filename: 'chandra-inpaint_0001.png', subfolder: '', type: 'output' }] } } } });
});
app.get('/view', (_q, r) => r.type('image/png').send(png));
app.post('/free', (_q, r) => { seen.frees++; r.json({}); });
const server = app.listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
process.env.COMFYUI_URL = `http://127.0.0.1:${server.address().port}`;

const { db } = await import('../server/db.js');
const local = (await import('../server/media/providers/adapters/local-comfy.js')).default;
const { inpaintGraph } = await import('../server/media/providers/adapters/local-comfy.js');

after(() => { try { server.close(); } catch {} try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const lease = (owner, opts, fn) => { assert.equal(owner, 'media-providers'); return fn(); };
const instance = { id: 'local-sdxl', type: 'local' };

async function inputs() {
  const image = join(dir, 'base.png'), mask = join(dir, 'mask.png');
  await sharp({ create: { width: 64, height: 64, channels: 3, background: '#808080' } }).png().toFile(image);
  await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).png().toFile(mask);
  return { image, mask };
}

test('inpaintGraph wires the mask into SetLatentNoiseMask with denoise = strength', () => {
  const g = inpaintGraph({ imageName: 'a.png', maskName: 'm.png', prompt: 'a red hat', negative: 'blur', seed: 7, strength: 0.6, checkpoint: 'x.safetensors' });
  const nodes = Object.entries(g);
  const by = t => nodes.find(([, n]) => n.class_type === t);
  const [setId, setNode] = by('SetLatentNoiseMask');
  const [maskId, maskNode] = by('LoadImageMask');
  assert.equal(maskNode.inputs.image, 'm.png');
  assert.equal(maskNode.inputs.channel, 'red');
  assert.deepEqual(setNode.inputs.mask, [maskId, 0]);
  const [, ks] = by('KSampler');
  assert.equal(ks.inputs.denoise, 0.6);
  assert.equal(ks.inputs.seed, 7);
  assert.deepEqual(ks.inputs.latent_image, [setId, 0]);
  assert.equal(by('LoadImage')[1].inputs.image, 'a.png');
  assert.equal(by('CheckpointLoaderSimple')[1].inputs.ckpt_name, 'x.safetensors');
  assert.match(by('SaveImage')[1].inputs.filename_prefix, /^chandra-inpaint/);
});

test('local adapter lists inpaint and is ready while ComfyUI answers', async () => {
  assert.deepEqual(local.capabilities(instance), ['inpaint']);
  assert.equal((await local.status(instance)).ready, true);
});

test('run uploads image and mask, returns a png in outDir and frees ComfyUI', async () => {
  const { image, mask } = await inputs();
  const outDir = join(dir, 'out');
  const progress = [];
  const r = await local.run(instance, 'inpaint', { image, mask, prompt: 'a red hat', seed: 3, strength: 0.8 },
    { jobId: 'mj_test', outDir, onProgress: (s, p) => progress.push([s, p]), signal: new AbortController().signal, lease });
  assert.equal(seen.uploads.length, 2);
  assert.equal(seen.prompts.length, 1);
  assert.equal(r.files.length, 1);
  assert.equal(r.files[0].mime, 'image/png');
  assert.ok(existsSync(r.files[0].path) && r.files[0].path.startsWith(outDir));
  assert.deepEqual(readFileSync(r.files[0].path).subarray(0, 4), png.subarray(0, 4));
  assert.equal(r.meta.seed, 3);
  assert.equal(seen.frees, 1);
  assert.ok(progress.length >= 1);
});

test('a ComfyUI error still frees the card and throws', async () => {
  historyError = true;
  const { image, mask } = await inputs();
  await assert.rejects(local.run(instance, 'inpaint', { image, mask, prompt: 'x' },
    { jobId: 'mj_test2', outDir: join(dir, 'out'), onProgress: () => {}, signal: new AbortController().signal, lease }), /render failed/);
  assert.equal(seen.frees, 2);
  historyError = false;
});

test('refuses capabilities it does not have', async () => {
  await assert.rejects(local.run(instance, 't2v', { prompt: 'x' }, { outDir: dir, onProgress: () => {}, signal: new AbortController().signal, lease }), /inpaint only/);
});

test('status is not ready when ComfyUI does not answer and nothing is installed', async () => {
  await new Promise(r => server.close(r));
  const s = await local.status(instance);
  assert.equal(s.ready, false);
  assert.match(s.why, /ComfyUI/);
});
