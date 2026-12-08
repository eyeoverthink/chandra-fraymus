// The worker's "bridge" kind (2026-12-07, longer character films): Wan 2.2 Fun InP 5B films the motion between a checked
// start still and a checked end still. The graph is built in Python, as the worker builds it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const py = body => execFileSync('python', ['-B', '-c', `
import sys, json
sys.path.insert(0, ${JSON.stringify(resolve('scripts/worker'))})
sys.dont_write_bytecode = True
import chandra_worker as w
${body}
`], { encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } }).trim();

test('bridge is a job kind the worker accepts', () => {
  assert.equal(py('print("bridge" in w.KINDS)'), 'True');
});

test('the bridge graph loads Fun InP 5B and feeds the start and end pictures', () => {
  const wf = JSON.parse(py(`c = w.clean_bridge({"prompt": "she turns and walks to the door", "seconds": 3, "width": 960, "height": 544, "seed": 7}, "job-1")
print(json.dumps(w.fun_inpaint_workflow("s.png", "e.png", c)))`));
  const node = cls => Object.entries(wf).find(([, n]) => n.class_type === cls);
  assert.equal(node('UNETLoader')[1].inputs.unet_name, 'wan2.2_fun_inpaint_5B_bf16.safetensors');
  const [, inp] = node('WanFunInpaintToVideo');
  const loads = Object.fromEntries(Object.entries(wf).filter(([, n]) => n.class_type === 'LoadImage').map(([id, n]) => [id, n.inputs.image]));
  assert.equal(loads[inp.inputs.start_image[0]], 's.png');
  assert.equal(loads[inp.inputs.end_image[0]], 'e.png');
  assert.equal((inp.inputs.length - 1) % 4, 0, 'Wan wants 4n+1 frames');
  const [, ks] = node('KSampler');
  assert.equal(ks.inputs.seed, 7);
  assert.deepEqual([ks.inputs.positive[0], ks.inputs.latent_image[0]], [node('WanFunInpaintToVideo')[0], node('WanFunInpaintToVideo')[0]], 'sampled from the inpaint conditioning and latent');
  assert.ok(node('SaveImage'), 'frames are saved for the clip');
});

test('a bridge needs a prompt', () => {
  assert.match(py(`
try:
    w.clean_bridge({"seconds": 2}, "job-2"); print("accepted")
except ValueError as e:
    print("refused:", e)`), /refused/);
});
