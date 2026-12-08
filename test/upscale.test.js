// Upscale to 1080p: Real-ESRGAN through ComfyUI under the GPU lease, lanczos on the CPU when the card is busy.
// No ComfyUI here: the ESRGAN call is a stand-in. The frame plumbing and the fallback run real ffmpeg.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import { createUpscaler, targetFor, laplacianVariance, frameCount, createUpscaleTools } from '../server/media/upscale.js';

assert.notEqual(DATA_DIR, REAL_DATA_DIR, 'tests must not run on the real data folder');
const MEDIA = join(DATA_DIR, 'media'), VIDEO = join(DATA_DIR, 'video');
mkdirSync(MEDIA, { recursive: true }); mkdirSync(VIDEO, { recursive: true });

// a small picture with hard edges and texture: something an upscaler can keep sharp or blur
async function edgyPng(w = 64, h = 36) {
  const px = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3, on = ((x >> 2) + (y >> 2)) % 2 === 0;
    px[i] = on ? 240 : 20; px[i + 1] = (x * 7) % 255; px[i + 2] = on ? 30 : 220;
  }
  return sharp(px, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}
const putPicture = async (name, w, h) => { writeFileSync(join(MEDIA, name), await edgyPng(w, h)); return name; };

function makeClip(name, { w = 64, h = 36, fps = 12, frames = 6, audio = true } = {}) {
  const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=${fps}`];
  if (audio) args.push('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000');
  args.push('-frames:v', String(frames), '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
  if (audio) args.push('-c:a', 'aac', '-shortest');
  args.push(join(VIDEO, name));
  const r = spawnSync('ffmpeg', args, { windowsHide: true });
  assert.equal(r.status, 0, `ffmpeg could not make the test clip: ${r.stderr}`);
  return name;
}
const probe = path => JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', path]).stdout.toString()).streams;

// stand-ins for the ComfyUI call: a crisp ×4 (nearest neighbour), a blurry one, and a busy card
const crisp = { calls: 0, async session(purpose, fn) { return fn(async buf => { crisp.calls++; const m = await sharp(buf).metadata(); return sharp(buf).resize(m.width * 4, m.height * 4, { kernel: 'nearest' }).png().toBuffer(); }); } };
const blurry = { async session(purpose, fn) { return fn(async buf => { const m = await sharp(buf).metadata(); return sharp(buf).resize(m.width * 4, m.height * 4).blur(12).png().toBuffer(); }); } };
const busy = { async session() { throw Object.assign(new Error('GPU is not available: held (held by studio)'), { code: 'gpu_unavailable' }); } };

after(() => { /* the scratch data folder is removed by config.js at exit */ });

test('targetFor picks 1080p by shape and accepts only the two 1080p targets', () => {
  assert.deepEqual(targetFor(640, 360), { w: 1920, h: 1080, name: '1920x1080' });
  assert.deepEqual(targetFor(360, 640), { w: 1080, h: 1920, name: '1080x1920' });
  assert.deepEqual(targetFor(640, 360, '9:16'), { w: 1080, h: 1920, name: '1080x1920' });
  assert.deepEqual(targetFor(640, 360, '1080x1920'), { w: 1080, h: 1920, name: '1080x1920' });
  assert.throws(() => targetFor(640, 360, '4k'), /1920x1080 or 1080x1920/);
});

test('laplacianVariance: hard edges score higher than the same picture blurred', async () => {
  const png = await edgyPng(128, 72);
  const g = async b => { const { data, info } = await sharp(b).greyscale().raw().toBuffer({ resolveWithObject: true }); return laplacianVariance(data, info.width, info.height); };
  const sharpScore = await g(png), soft = await g(await sharp(png).blur(3).png().toBuffer());
  assert.ok(sharpScore > soft * 2, `sharp ${sharpScore} vs blurred ${soft}`);
});

test('a picture through the ESRGAN path: 1920x1080, on the shelf, sharper than the lanczos baseline', async () => {
  const up = createUpscaler({ esrgan: crisp });
  const name = await putPicture('pic-crisp.png', 64, 36);
  const r = await up.upscalePicture({ file: name });
  assert.equal(r.engine, 'esrgan');
  assert.equal(r.width, 1920); assert.equal(r.height, 1080);
  const meta = await sharp(join(MEDIA, r.file)).metadata();
  assert.equal(meta.width, 1920); assert.equal(meta.height, 1080);
  assert.equal(r.check.sizeOk, true);
  assert.ok(r.check.sharpness.ratio > 1, `ratio ${r.check.sharpness.ratio}`);
  assert.equal(r.check.sharpness.aboveLanczos, true);
  assert.equal(r.check.ok, true);
});

test('busy card: the picture falls back to lanczos on the CPU and says why', async () => {
  const up = createUpscaler({ esrgan: busy });
  const r = await up.upscalePicture({ file: await putPicture('pic-busy.png', 40, 72) });
  assert.equal(r.engine, 'lanczos');
  assert.match(r.fallbackReason, /GPU is not available/);
  assert.equal(r.width, 1080); assert.equal(r.height, 1920);   // portrait source → portrait target
  assert.equal(r.check.sizeOk, true);
  assert.equal(r.check.sharpness.aboveLanczos, null);         // the baseline itself: nothing to beat
});

test('an ESRGAN result no sharper than lanczos is refused and the lanczos result is kept', async () => {
  const up = createUpscaler({ esrgan: blurry });
  const r = await up.upscalePicture({ file: await putPicture('pic-blurry.png', 64, 36) });
  assert.equal(r.engine, 'lanczos');
  assert.match(r.fallbackReason, /not sharper than lanczos/);
  assert.equal(r.check.sizeOk, true);
});

test('engine "esrgan" with a busy card is an error, not a silent fallback', async () => {
  const up = createUpscaler({ esrgan: busy });
  await assert.rejects(up.upscalePicture({ file: await putPicture('pic-forced.png', 64, 36), engine: 'esrgan' }), e => e.status === 409);
});

test('a clip through the ESRGAN path keeps every frame, its frame rate and its sound', async () => {
  crisp.calls = 0;
  const up = createUpscaler({ esrgan: crisp });
  const name = makeClip('clip-crisp.mp4', { frames: 6, fps: 12 });
  const r = await up.upscaleClip({ file: name });
  assert.equal(r.engine, 'esrgan');
  assert.equal(r.check.framesIn, 6); assert.equal(r.check.framesOut, 6); assert.equal(r.check.framesKept, true);
  assert.equal(r.check.sizeOk, true);
  assert.equal(r.check.sharpness.aboveLanczos, true);
  assert.ok(crisp.calls >= 6, `ESRGAN stand-in called ${crisp.calls} times`);
  const out = join(VIDEO, r.file);
  assert.equal(await frameCount(out), 6);
  const s = probe(out), v = s.find(x => x.codec_type === 'video');
  assert.equal(v.width, 1920); assert.equal(v.height, 1080);
  assert.equal(v.r_frame_rate, '12/1');
  assert.ok(s.some(x => x.codec_type === 'audio'), 'sound kept');
  const left = readdirSync(join(DATA_DIR, 'creations')).filter(d => d.startsWith(r.jobId));
  for (const d of left) assert.equal(existsSync(join(DATA_DIR, 'creations', d, 'frames-in')), false, 'frame folders removed');
});

test('busy card: a portrait clip falls back to lanczos with real ffmpeg, frame count kept', async () => {
  const up = createUpscaler({ esrgan: busy });
  const r = await up.upscaleClip({ file: makeClip('clip-busy.mp4', { w: 36, h: 64, frames: 5, fps: 10, audio: false }) });
  assert.equal(r.engine, 'lanczos');
  assert.match(r.fallbackReason, /GPU is not available/);
  assert.equal(r.check.framesIn, 5); assert.equal(r.check.framesOut, 5);
  const v = probe(join(VIDEO, r.file)).find(x => x.codec_type === 'video');
  assert.equal(v.width, 1080); assert.equal(v.height, 1920);
});

test('looks.upscale tool: picture answered at once, bad names refused', async () => {
  const [tool] = createUpscaleTools({ upscaler: createUpscaler({ esrgan: busy }) });
  assert.equal(tool.name, 'looks.upscale');
  const r = await tool.execute({ args: { file: await putPicture('pic-tool.png', 64, 36) } }, {});
  assert.match(r.replyToUser, /1920x1080/);
  assert.match(r.replyToUser, /lanczos/);
  await assert.rejects(tool.execute({ args: { file: '../.env' } }, {}), /bare file name/);
});

test('looks.upscale parameters pass the fleet tool schema checker', async () => {
  const { checkSchema, assertSchema } = await import('../server/agent/schema.js');
  const [tool] = createUpscaleTools();
  checkSchema(tool.parameters);
  assertSchema({ file: 'a.png', target: '1080x1920', engine: 'lanczos' }, tool.parameters);
  assert.throws(() => assertSchema({ file: 'a.png', target: '4k' }, tool.parameters));
});
