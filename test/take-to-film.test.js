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
  assert.equal(version, '1.9.1');
  // no reference picture: the look comes from the prompt alone (a blocky take frame leaks into the film)
  assert.ok(!noRefClasses.includes('LoadImage'), 'no picture is loaded');
  assert.ok(!noRefInputs.includes('ref_image') && noRefInputs.includes('control_video'));
});
