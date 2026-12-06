import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REAL_DATA_DIR } from '../server/config.js';
import { animatedPayload } from '../server/media/figures.js';

const HIKER = join(REAL_DATA_DIR, 'media', '1796515892522-e03ddcc0.glb');   // rigged by UniRig, with walk / wave / idle

test('a rigged walk is baked for the city page: slim, the asked height, feet on the ground, and it moves', { skip: !existsSync(HIKER) && 'the hiker model is not on this machine' }, () => {
  const p = animatedPayload(readFileSync(HIKER), { clip: 'walk', height: 1.7 });
  assert.ok(!p.error, p.error);
  assert.ok(p.triangles <= 8000 && p.triangles > 1000, `${p.triangles} triangles`);
  const A = p.anim, ints = new Int16Array(Buffer.from(A.frames, 'base64').buffer.slice(0)), k = A.verts;
  assert.equal(ints.length, A.frameCount * k * 3);
  let lo = Infinity, hi = -Infinity; for (let c = 0; c < k; c++) { lo = Math.min(lo, ints[c * 3 + 1] * A.q); hi = Math.max(hi, ints[c * 3 + 1] * A.q); }
  assert.ok(Math.abs(hi - lo - 1.7) < 0.05 && Math.abs(lo) < 0.02, `height ${hi - lo}, feet ${lo}`);
  let moved = 0; for (let i = 0; i < k * 3; i++) moved = Math.max(moved, Math.abs(ints[i] - ints[(A.frameCount / 2) * k * 3 + i]) * A.q);
  assert.ok(moved > 0.1, `limbs move ${moved} m between half-cycles`);
  assert.match(animatedPayload(readFileSync(HIKER), { clip: 'dance' }).error, /no "dance" clip/);
});
