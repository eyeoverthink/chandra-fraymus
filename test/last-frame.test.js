// The last frame of a take, the start of the next one (2026-12-07, multi-take films).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { lastFrame } from '../server/media/looks/face-id.js';
import { DATA_DIR } from '../server/config.js';

test('the last frame of a clip is extracted as a picture of its final moment', async () => {
  const dir = mkdtempSync(join(DATA_DIR, 'last-frame-'));
  const clip = join(dir, 'clip.mp4');
  // 0.5 s red then 0.5 s blue
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.5:r=24', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=0.5:r=24',
    '-filter_complex', '[0][1]concat=n=2:v=1', '-pix_fmt', 'yuv420p', clip]);
  const png = await lastFrame(clip, join(dir, 'last.png'));
  assert.ok(png && existsSync(png));
  const { data } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[2] > 150 && data[0] < 80, `blue, the final colour (got rgb ${data[0]},${data[1]},${data[2]})`);
});

test('a missing clip gives null, not an exception', async () => {
  assert.equal(await lastFrame(join(DATA_DIR, 'no-such-clip.mp4'), join(DATA_DIR, 'x.png')), null);
});
