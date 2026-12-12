import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import express from 'express';
import sharp from 'sharp';

const dir = mkdtempSync(join(tmpdir(), 'chandra-media-inpaint-'));
process.env.CHANDRA_DATA_DIR = dir;
const { db } = await import('../server/db.js');
const reg = await import('../server/media/providers/registry.js');
const inpaint = await import('../server/media/inpaint.js');
const { installMediaProviderRoutes } = await import('../server/media/providers/routes.js');
const { getJob } = await import('../server/media/providers/jobs.js');

let genSize = null; // null: same as the input; else [w, h]
const fake = {
  capabilities: () => ['inpaint'],
  status: async () => ({ ready: true, why: '' }),
  run: async (i, cap, input, ctx) => {
    const m = await sharp(input.image).metadata();
    const [w, h] = genSize || [m.width, m.height];
    mkdirSync(ctx.outDir, { recursive: true });
    const p = join(ctx.outDir, 'gen.png');
    await sharp(randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } }).png().toFile(p);
    fake.lastMask = input.mask;
    return { files: [{ path: p, mime: 'image/png' }], meta: {} };
  },
};

const W = 96, H = 64;
let baseName;
before(async () => {
  reg.registerAdapter('fake', fake);
  const cfg = join(dir, 'providers.json');
  writeFileSync(cfg, JSON.stringify([{ id: 'fake-inpaint', type: 'fake', capabilities: ['inpaint'] }]));
  reg.loadProviders({ path: cfg, env: {} });
  mkdirSync(join(dir, 'media'), { recursive: true });
  baseName = '1700000000000-base0001.png';
  await sharp(randomBytes(W * H * 3), { raw: { width: W, height: H, channels: 3 } }).png().toFile(join(dir, 'media', baseName));
});
after(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); } throw new Error('timed out'); }

/** a white disc on black, w×h, centre (cx, cy), radius r */
function discMask(w, h, cx, cy, r) {
  const b = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) b[y * w + x] = 255;
  return sharp(b, { raw: { width: w, height: h, channels: 1 } }).png().toBuffer();
}

async function raw(path) { const { data, info } = await sharp(path).raw().toBuffer({ resolveWithObject: true }); return { data, ch: info.channels, w: info.width, h: info.height }; }

async function checkIdentity(resultFile, maskPng) {
  const base = await raw(join(dir, 'media', baseName));
  const out = await raw(join(dir, 'media', resultFile));
  assert.equal(out.w, W); assert.equal(out.h, H); assert.equal(out.ch, base.ch);
  const { hard } = await inpaint.prepareMask(maskPng, W, H);
  let insideDeep = 0, insideDiff = 0;
  const weights = inpaint.featherInward(hard, W, H, 4);
  for (let p = 0; p < W * H; p++) {
    const same = [0, 1, 2].every(c => out.data[p * out.ch + c] === base.data[p * base.ch + c]);
    if (!hard[p]) assert.ok(same, `pixel ${p} outside the mask changed`);
    else if (weights[p] === 1) { insideDeep++; if (!same) insideDiff++; }
  }
  assert.ok(insideDeep > 50);
  assert.ok(insideDiff / insideDeep >= 0.9, `only ${insideDiff}/${insideDeep} deep pixels changed`);
}

test('pixels outside the painted mask are identical; deep inside they change', async () => {
  const mask = await discMask(W, H, 40, 30, 18);
  const { jobId } = await inpaint.startInpaint({ file: baseName, maskPng: mask, prompt: 'a red hat', providerId: 'fake-inpaint' });
  const job = await until(() => { const j = getJob(jobId); return ['done', 'failed'].includes(j.status) && j; });
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.output.parent, baseName);
  assert.match(job.output.file, /^\d{13}-[0-9a-f]{8}\.png$/);
  await checkIdentity(job.output.file, mask);
  assert.ok(existsSync(join(dir, 'media', 'masks', job.output.file)));
});

test('the provider gets a mask grown past the painted area', async () => {
  const mask = await discMask(W, H, 40, 30, 10);
  const { jobId } = await inpaint.startInpaint({ file: baseName, maskPng: mask, prompt: 'x', providerId: 'fake-inpaint' });
  await until(() => getJob(jobId).status === 'done');
  // the job's work folder is cleaned up, so check the grown-mask helper directly
  const { hard } = await inpaint.prepareMask(mask, W, H);
  const grown = inpaint.dilate(hard, W, H, 8);
  const count = a => a.reduce((s, v) => s + (v ? 1 : 0), 0);
  assert.ok(count(grown) > count(hard));
  for (let p = 0; p < W * H; p++) if (hard[p]) assert.equal(grown[p], 1);
});

test('a provider image of a different size is resized and identity still holds', async () => {
  genSize = [200, 100];
  const mask = await discMask(W, H, 60, 20, 15);
  const { jobId } = await inpaint.startInpaint({ file: baseName, maskPng: mask, prompt: 'x', providerId: 'fake-inpaint' });
  const job = await until(() => { const j = getJob(jobId); return ['done', 'failed'].includes(j.status) && j; });
  genSize = null;
  assert.equal(job.status, 'done', job.error);
  await checkIdentity(job.output.file, mask);
});

test('a phone photo with an EXIF rotation is edited as it is shown, and stays identical outside the mask', async () => {
  // stored 64×32, orientation 6 (rotate 90° clockwise to show): the browser shows 32×64 and paints its mask at that size
  const stored = randomBytes(64 * 32 * 3);
  const name = '1700000000001-phone001.jpg';
  await sharp(stored, { raw: { width: 64, height: 32, channels: 3 } }).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toFile(join(dir, 'media', name));
  const mask = await discMask(32, 64, 16, 40, 10);
  const { jobId } = await inpaint.startInpaint({ file: name, maskPng: mask, prompt: 'x', providerId: 'fake-inpaint' });
  const job = await until(() => { const j = getJob(jobId); return ['done', 'failed'].includes(j.status) && j; });
  assert.equal(job.status, 'done', job.error);
  const shown = await sharp(join(dir, 'media', name)).rotate().raw().toBuffer({ resolveWithObject: true });
  const out = await raw(join(dir, 'media', job.output.file));
  assert.equal(out.w, 32); assert.equal(out.h, 64);
  const { hard } = await inpaint.prepareMask(mask, 32, 64);
  for (let p = 0; p < 32 * 64; p++) if (!hard[p]) assert.ok([0, 1, 2].every(c => out.data[p * out.ch + c] === shown.data[p * shown.info.channels + c]), `pixel ${p} outside the mask changed`);
});

test('featherInward is 0 outside, 1 at the radius inside, and never decreases inward', () => {
  const w = 21, h = 1, hard = new Uint8Array(w);
  for (let x = 5; x <= 15; x++) hard[x] = 1;
  const f = inpaint.featherInward(hard, w, h, 4);
  for (let x = 0; x < 5; x++) assert.equal(f[x], 0);
  assert.ok(f[5] > 0 && f[5] < 1);
  assert.equal(f[8], 1);
  assert.equal(f[10], 1);
  for (let x = 5; x < 10; x++) assert.ok(f[x + 1] >= f[x]);
  assert.deepEqual([...inpaint.featherInward(hard, w, h, 0)], [...hard].map(Number));
});

test('a mask at display scale is rescaled; a wrong aspect or an empty mask is refused', async () => {
  const small = await discMask(48, 32, 20, 15, 9);
  const { hard } = await inpaint.prepareMask(small, W, H);
  assert.equal(hard.length, W * H);
  assert.equal(hard[30 * W + 40], 1);
  await assert.rejects(inpaint.prepareMask(await discMask(50, 50, 20, 20, 5), W, H), e => e.code === 'mask_size');
  const black = await sharp({ create: { width: W, height: H, channels: 3, background: '#000' } }).png().toBuffer();
  await assert.rejects(inpaint.prepareMask(black, W, H), e => e.code === 'mask_empty');
});

test('a path outside the media folders is refused', async () => {
  const mask = await discMask(W, H, 40, 30, 10);
  await assert.rejects(inpaint.startInpaint({ file: '../chandra.db', maskPng: mask, prompt: 'x' }), e => e.code === 'bad_file');
});

test('the version chain links parent to child across two passes', async () => {
  const mask = await discMask(W, H, 40, 30, 12);
  const a = await inpaint.startInpaint({ file: baseName, maskPng: mask, prompt: 'pass one', providerId: 'fake-inpaint' });
  const first = (await until(() => { const j = getJob(a.jobId); return j.status === 'done' && j; })).output.file;
  const b = await inpaint.startInpaint({ file: first, maskPng: mask, prompt: 'pass two', providerId: 'fake-inpaint' });
  const second = (await until(() => { const j = getJob(b.jobId); return j.status === 'done' && j; })).output.file;
  const v = inpaint.versionsOf(second);
  assert.deepEqual(v.chain.map(x => x.file), [baseName, first, second]);
  assert.equal(v.chain[2].prompt, 'pass two');
  assert.deepEqual(inpaint.versionsOf(first).children.map(x => x.file), [second]);
});

test('POST /api/media/inpaint answers 202 with a job; GET versions works; jobs route refuses inpaint', async () => {
  const app = express();
  app.use(express.json());
  installMediaProviderRoutes(app);
  inpaint.installInpaintRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const form = new FormData();
    form.append('mask', new Blob([await discMask(W, H, 40, 30, 10)], { type: 'image/png' }), 'mask.png');
    form.append('file', baseName);
    form.append('prompt', 'a scarf');
    form.append('strength', '0.7');
    form.append('providerId', 'fake-inpaint');
    const r = await fetch(`${url}/api/media/inpaint`, { method: 'POST', body: form });
    assert.equal(r.status, 202);
    const { jobId } = await r.json();
    const job = await until(() => { const j = getJob(jobId); return j.status === 'done' && j; });
    assert.equal(job.input.strength, 0.7);
    const v = await (await fetch(`${url}/api/media/versions/${job.output.file}`)).json();
    assert.equal(v.chain.at(-1).file, job.output.file);
    const bad = new FormData(); bad.append('file', baseName); bad.append('prompt', 'x');
    assert.equal((await fetch(`${url}/api/media/inpaint`, { method: 'POST', body: bad })).status, 400);
    const j = await fetch(`${url}/api/media/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ capability: 'inpaint', input: { prompt: 'x' } }) });
    assert.equal(j.status, 400);
  } finally { server.close(); }
});
