import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';

const dir = mkdtempSync(join(tmpdir(), 'chandra-media-tools-'));
process.env.CHANDRA_DATA_DIR = dir;
process.env.TOOLS_TEST_KEY = 'sk-tools-3';
const { db } = await import('../server/db.js');
const reg = await import('../server/media/providers/registry.js');
const { createMediaProviderTools } = await import('../server/media/providers/tools.js');
const { getJob } = await import('../server/media/providers/jobs.js');

const fake = {
  capabilities: () => ['inpaint'],
  status: async () => ({ ready: true, why: '' }),
  run: async (i, cap, input, ctx) => {
    const m = await sharp(input.image).metadata();
    mkdirSync(ctx.outDir, { recursive: true });
    const p = join(ctx.outDir, 'g.png');
    await sharp(randomBytes(m.width * m.height * 3), { raw: { width: m.width, height: m.height, channels: 3 } }).png().toFile(p);
    return { files: [{ path: p, mime: 'image/png' }], meta: {} };
  },
};

before(async () => {
  reg.registerAdapter('fake', fake);
  const cfg = join(dir, 'p.json');
  writeFileSync(cfg, JSON.stringify([{ id: 'fake-inpaint', type: 'fake', capabilities: ['inpaint'], keyEnv: 'TOOLS_TEST_KEY', endpoint: 'https://tools-host.example' }]));
  reg.loadProviders({ path: cfg, env: {} });
  mkdirSync(join(dir, 'media'), { recursive: true });
  await sharp(randomBytes(32 * 32 * 3), { raw: { width: 32, height: 32, channels: 3 } }).png().toFile(join(dir, 'media', 'pic.png'));
  const m = Buffer.alloc(32 * 32); for (let i = 0; i < 16 * 32; i++) m[i] = 255;
  await sharp(m, { raw: { width: 32, height: 32, channels: 1 } }).png().toFile(join(dir, 'media', 'pic-mask.png'));
});
after(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); } throw new Error('timed out'); }
const tool = (tools, name) => tools.find(t => t.name === name);

test('tools have names, a media group and object schemas', () => {
  const tools = createMediaProviderTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ['media.inpaint', 'media.job', 'media.providers', 'media.timeline.render']);
  for (const t of tools) { assert.equal(t.group, 'media'); assert.equal(t.parameters.type, 'object'); assert.equal(typeof t.execute, 'function'); }
});

test('media.providers lists providers without secrets', async () => {
  const out = JSON.stringify(await tool(createMediaProviderTools(), 'media.providers').execute({ args: { capability: 'inpaint' } }));
  assert.match(out, /fake-inpaint/);
  for (const bad of ['sk-tools-3', 'TOOLS_TEST_KEY', 'tools-host.example']) assert.ok(!out.includes(bad));
});

test('media.inpaint goes through the paste-back: the unpainted half is unchanged', async () => {
  const tools = createMediaProviderTools({ assertCardBudget: () => {} });
  const r = await tool(tools, 'media.inpaint').execute({ args: { file: 'pic.png', maskFile: 'pic-mask.png', prompt: 'clouds' } });
  const job = await until(() => { const j = getJob(r.jobId); return j.status === 'done' && j; });
  const base = await sharp(join(dir, 'media', 'pic.png')).raw().toBuffer();
  const out = await sharp(join(dir, 'media', job.output.file)).raw().toBuffer();
  assert.deepEqual(out.subarray(16 * 32 * 3), base.subarray(16 * 32 * 3));
  const status = await tool(tools, 'media.job').execute({ args: { id: r.jobId } });
  assert.equal(status.job.status, 'done');
});

test('an agent over its card budget is stopped before a job is made', async () => {
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM media_jobs').get().n;
  const before = count();
  const tools = createMediaProviderTools({ assertCardBudget: () => { throw Object.assign(new Error('over budget'), { code: 'card_budget' }); } });
  await assert.rejects(tool(tools, 'media.inpaint').execute({ args: { file: 'pic.png', maskFile: 'pic-mask.png', prompt: 'x' } }), /over budget/);
  assert.equal(count(), before);
});
