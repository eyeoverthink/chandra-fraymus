// The first cast body (2026-12-06) was a figure in front of a slab made of its grey studio backdrop: the picture went to
// Hunyuan3D with its background. cutOutOnWhite puts the figure on white first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { DATA_DIR } from '../server/config.js';
import { cutOutOnWhite } from '../server/media/looks/index.js';

const W = 40, H = 40;
const inBox = (x, y) => x >= 10 && x < 30 && y >= 5 && y < 35;
async function picture() {   // grey studio, a dark figure in the middle
  const px = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const v = inBox(x, y) ? 30 : 128; px.fill(v, (y * W + x) * 3, (y * W + x) * 3 + 3); }
  return sharp(px, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
}
async function maskFile(keep) {
  const m = Buffer.alloc(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) m[y * W + x] = keep(x, y) ? 255 : 0;
  const dir = join(DATA_DIR, 'test-cutout'); mkdirSync(dir, { recursive: true });
  const p = join(dir, `mask-${Math.random().toString(36).slice(2)}.png`);
  writeFileSync(p, await sharp(m, { raw: { width: W, height: H, channels: 1 } }).png().toBuffer());
  return p;
}
const worker = { name: 'stand-in' };
const at = async (png, x, y) => { const r = await sharp(png).removeAlpha().raw().toBuffer(); return r[(y * W + x) * 3]; };

test('the figure stays, the studio becomes white', async () => {
  const mask = await maskFile(inBox);
  const r = await cutOutOnWhite(await picture(), { id: 'look-test1' }, { pick: async () => ({ worker }), run: async () => ({ outputs: [{ name: 'mask.png', path: mask }] }) });
  assert.match(r.by, /U\^2-Net on stand-in/);
  assert.equal(await at(r.png, 20, 20), 30);    // figure kept
  assert.equal(await at(r.png, 2, 2), 255);     // backdrop white
});

test('no worker, no mask, or a mask that keeps nearly everything: the picture goes unchanged and says why', async () => {
  const pic = await picture();
  const none = await cutOutOnWhite(pic, { id: 'look-test2' }, { pick: async () => ({ worker: null, why: 'nobody free' }) });
  assert.match(none.by, /no matte worker: nobody free/); assert.equal(await at(none.png, 2, 2), 128);
  const all = await maskFile(() => true);
  const r = await cutOutOnWhite(pic, { id: 'look-test3' }, { pick: async () => ({ worker }), run: async () => ({ outputs: [{ name: 'mask.png', path: all }] }) });
  assert.match(r.by, /kept 100 %/); assert.equal(await at(r.png, 2, 2), 128);
  const broken = await cutOutOnWhite(pic, { id: 'look-test4' }, { pick: async () => ({ worker }), run: async () => { throw new Error('worker fell over'); } });
  assert.match(broken.by, /worker fell over/);
});
