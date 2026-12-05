// A camera take becomes a film (docs/WORLD-TO-FILM-OUTLINE.md step 4): the "does it follow the take?" measure, the
// worker's Wan 2.2 Fun Control job, and the hub's checks before anything is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { followScore, FOLLOW } from '../server/media/looks/convert.js';
import { startFromTake, takeFolder } from '../server/media/looks/index.js';

// a scene of bars, filmed by a camera that pans fast, pauses, then pans back
const W = 48, H = 27, N = 49;
const speed = t => (t < 16 ? 1.2 : t < 30 ? 0 : -0.9);
const posAt = t => { let p = 0; for (let i = 0; i < t; i++) p += speed(i); return p; };
const scene = (x, y) => ((Math.floor(x / 5) * 37 + Math.floor(y / 9) * 11) % 7) * 30;
const frame = (p, look) => { const f = new Uint8Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) f[y * W + x] = look(scene(x + p, y)); return f; };
const clipOf = (pos, look = v => v) => Array.from({ length: N }, (_, t) => frame(pos(t), look));

test('a clip follows its control video only when it moves where and when the control moves', () => {
  const control = clipOf(posAt);
  const repainted = clipOf(posAt, v => 255 - v * 0.6);                        // other colours, same moves at the same times
  const followed = followScore(control, repainted);
  assert.ok(followed.ok, JSON.stringify(followed));
  assert.ok(followed.margin >= FOLLOW.margin);
  const backwards = followScore(control, clipOf(t => posAt(N - 1 - t), v => 255 - v * 0.6));
  assert.equal(backwards.ok, false, `the same moves at the wrong times: ${JSON.stringify(backwards)}`);
  const steady = followScore(control, clipOf(t => t));
  assert.equal(steady.ok, false, `moving all the time is not following: ${JSON.stringify(steady)}`);
  const still = followScore(control, clipOf(() => 0));
  assert.equal(still.ok, false);
  // a longer output is resampled to the control's length
  const long = followScore(control, Array.from({ length: N * 2 - 1 }, (_, i) => frame(posAt(i / 2), v => 255 - v)));
  assert.ok(long.ok, JSON.stringify(long));
});

test('a take is named by its render id and must have colour and depth', () => {
  assert.throws(() => takeFolder('../etc'), e => e.status === 400);
  assert.throws(() => takeFolder('take-zzzzzzzz'), e => e.status === 400);
  assert.throws(() => takeFolder('take-00000000'), e => e.status === 404 && /no color\.mp4/.test(e.message));
  assert.throws(() => startFromTake({ take: 'take-00000000', prompt: 'x' }), e => e.status === 400, 'a prompt is needed');
  assert.throws(() => startFromTake({ take: 'take-00000000', prompt: 'a rainy night street', look: 'nope' }), e => e.status === 400);
});

test('the worker builds a Wan 2.2 Fun Control job: frame count from the control video, the native graph', t => {
  const python = process.env.PYTHON || 'python';
  if (spawnSync(python, ['-I', '-c', 'print(1)'], { encoding: 'utf8' }).status !== 0) { t.skip('python is not available'); return; }
  const code = `import sys, json; sys.path.insert(0, 'scripts/worker'); import chandra_worker as w
out = []
for spec in [{"prompt": "rainy night", "frames": 141, "width": 960, "height": 544}, {"prompt": "x", "frames": 30}]:
    out.append(w.clean_control(spec, "job1"))
for bad in [{"prompt": "x"}, {"prompt": "  ", "frames": 50}]:
    try:
        w.clean_control(bad, "j"); out.append("no error")
    except ValueError: out.append("refused")
g = w.fun_control_workflow("ref.png", "control.mp4", out[0])
out.append(sorted(n["class_type"] for n in g.values()))
ctl = [n for n in g.values() if n["class_type"] == "Wan22FunControlToVideo"][0]["inputs"]
out.append({k: ctl[k] for k in ("length", "width", "height")})
out.append("control" in w.KINDS and w.VERSION)
g2 = w.fun_control_workflow(None, "control.mp4", out[0])
out.append([sorted(n["class_type"] for n in g2.values()), sorted([n for n in g2.values() if n["class_type"] == "Wan22FunControlToVideo"][0]["inputs"])])
print(json.dumps(out))`;
  const r = spawnSync(python, ['-I', '-c', code], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  const [a, b, noFrames, noPrompt, classes, ctl, version, [noRefClasses, noRefInputs]] = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(a.frames, 121, 'at most 5 s at 24 fps');
  assert.equal(b.frames, 29, 'cut to 4n+1');
  assert.deepEqual([a.width, a.height], [960, 544]);
  assert.equal(noFrames, 'refused'); assert.equal(noPrompt, 'refused');
  for (const n of ['UNETLoader', 'CLIPLoader', 'VAELoader', 'LoadImage', 'LoadVideo', 'GetVideoComponents', 'Wan22FunControlToVideo', 'KSampler', 'VAEDecode', 'SaveImage']) assert.ok(classes.includes(n), n);
  assert.deepEqual(ctl, { length: 121, width: 960, height: 544 });
  assert.equal(version, '1.10.0');
  // no reference picture: the look comes from the prompt alone (a blocky take frame leaks into the film)
  assert.ok(!noRefClasses.includes('LoadImage'), 'no picture is loaded');
  assert.ok(!noRefInputs.includes('ref_image') && noRefInputs.includes('control_video'));
});

test('a long take is planned as overlapping pieces of at most 121 frames that cover it', async () => {
  const { planPieces } = await import('../server/media/looks/convert.js');
  assert.deepEqual(planPieces(121), [{ start: 0, frames: 121 }]);
  assert.deepEqual(planPieces(30), [{ start: 0, frames: 29 }]);
  for (const total of [122, 140, 241, 400, 720]) {
    const plan = planPieces(total);
    assert.equal(plan[0].start, 0);
    for (const p of plan) { assert.equal((p.frames - 1) % 4, 0, `${p.frames} is 4n+1`); assert.ok(p.frames <= 121 && p.frames >= 49, `${total}: piece of ${p.frames}`); }
    for (let k = 1; k < plan.length; k++) assert.ok(plan[k - 1].start + plan[k - 1].frames - plan[k].start >= 12, `${total}: pieces ${k} and ${k + 1} share at least 12 frames`);
    const last = plan[plan.length - 1];
    assert.ok(last.start + last.frames >= total, `${total}: covered`);
  }
});

test('the look across a join: the same instants painted alike pass, a different look fails', async () => {
  const { overlapDrift } = await import('../server/media/looks/convert.js');
  const f = (v, t) => Uint8Array.from({ length: 64 }, (_, i) => Math.max(0, Math.min(255, v + ((i + t) % 8) * 3)));
  const a = Array.from({ length: 12 }, (_, t) => f(100, t)), same = Array.from({ length: 12 }, (_, t) => f(104, t)), other = Array.from({ length: 12 }, (_, t) => f(180, t));
  assert.ok(overlapDrift(a, same).ok, JSON.stringify(overlapDrift(a, same)));
  assert.equal(overlapDrift(a, other).ok, false, JSON.stringify(overlapDrift(a, other)));
});

test('pieces are cross-faded on the take timeline into one clip of the right length', async t => {
  const { crossfadeJoin, greyFrames } = await import('../server/media/looks/convert.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'chandra-join-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // piece 1 dark (frames 0-120), piece 2 light (frames 91-139): the join fades over frames 109-120
  const mk = (file, grey, n) => spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0x${grey}${grey}${grey}:s=96x54:r=24`, '-frames:v', String(n), '-pix_fmt', 'yuv420p', join(dir, file)]);
  mk('a.mp4', '20', 121); mk('b.mp4', 'e0', 49);
  const out = join(dir, 'film.mp4');
  await crossfadeJoin([{ path: join(dir, 'a.mp4'), start: 0, frames: 121 }, { path: join(dir, 'b.mp4'), start: 91, frames: 49 }], out, { overlap: 12, fps: 24, total: 140 });
  const frames = await greyFrames(out);
  assert.equal(frames.length, 140, 'one frame per take frame');
  const mean = i => frames[i].reduce((s, v) => s + v, 0) / frames[i].length;
  assert.ok(mean(100) < 60, `before the fade: piece 1 (${mean(100)})`);
  assert.ok(mean(114) > 60 && mean(114) < 200, `inside the fade: a mix (${mean(114)})`);
  assert.ok(mean(130) > 200, `after the fade: piece 2 (${mean(130)})`);
});
