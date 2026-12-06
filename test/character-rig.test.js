import test from 'node:test';
import assert from 'node:assert/strict';
import { findSkeleton, skinWeights, smoothWeights, animations, poseJoints, skinPositions, stretch, buildRiggedGlb, DEFORM, BONES, PARENT, readGlbChunks, retargetClips, addAnimations, mapBiped } from '../server/media/looks/character-rig.js';
import { sphere, parseGlb } from '../server/media/looks/mesh3d.js';

// A box with its faces gridded (the skeleton is read from vertices, so a figure needs them on every face).
function box(x0, x1, y0, y1, z0, z1, step = 0.02, out = { p: [], i: [] }) {
  const faces = [[0, x0, x1, 1, y0, y1, 2, z0], [0, x0, x1, 1, y0, y1, 2, z1], [0, x0, x1, 2, z0, z1, 1, y0], [0, x0, x1, 2, z0, z1, 1, y1], [1, y0, y1, 2, z0, z1, 0, x0], [1, y0, y1, 2, z0, z1, 0, x1]];
  for (const [a, a0, a1, b, b0, b1, c, cv] of faces) {
    const na = Math.max(1, Math.round((a1 - a0) / step)), nb = Math.max(1, Math.round((b1 - b0) / step)), base = out.p.length / 3;
    for (let i = 0; i <= na; i++) for (let j = 0; j <= nb; j++) { const v = [0, 0, 0]; v[a] = a0 + ((a1 - a0) * i) / na; v[b] = b0 + ((b1 - b0) * j) / nb; v[c] = cv; out.p.push(...v); }
    for (let i = 0; i < na; i++) for (let j = 0; j < nb; j++) { const q = base + i * (nb + 1) + j; out.i.push(q, q + nb + 1, q + 1, q + 1, q + nb + 1, q + nb + 2); }
  }
  return out;
}
// A figure 1.8 tall facing +z: legs ±0.15, hips at 0.85, shoulders at 1.4, hands at 0.8, head 1.5–1.8.
function figure() {
  const m = { p: [], i: [] };
  box(0.08, 0.22, 0, 0.86, -0.07, 0.07, 0.02, m); box(-0.22, -0.08, 0, 0.86, -0.07, 0.07, 0.02, m);       // legs (left on +x)
  box(-0.25, 0.25, 0.85, 1.45, -0.12, 0.12, 0.02, m);                                                     // torso
  box(0.37, 0.47, 0.8, 1.4, -0.05, 0.05, 0.02, m); box(-0.47, -0.37, 0.8, 1.4, -0.05, 0.05, 0.02, m);     // arms, clear of the body
  box(0.25, 0.37, 1.34, 1.4, -0.05, 0.05, 0.02, m); box(-0.37, -0.25, 1.34, 1.4, -0.05, 0.05, 0.02, m);   // shoulders joining them
  box(-0.06, 0.06, 1.45, 1.5, -0.05, 0.05, 0.02, m); box(-0.12, 0.12, 1.5, 1.8, -0.1, 0.1, 0.02, m);      // neck, head
  return { positions: Float32Array.from(m.p), indices: Uint32Array.from(m.i) };
}

test('a box figure: legs, hips, shoulders, hands and neck found where they are, left on +x; a ball is refused', () => {
  const m = figure(), sk = findSkeleton(m.positions), J = sk.joints, near = (a, b, tol, what) => assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < tol, `${what}: ${a.map(x => x.toFixed(2))} vs ${b}`);
  assert.equal(sk.found.arms, true, JSON.stringify(sk.notes));
  near(J.leftUpperLeg, [0.15, 0.85, 0], 0.08, 'left hip'); near(J.rightUpperLeg, [-0.15, 0.85, 0], 0.08, 'right hip');
  near(J.leftFoot, [0.15, 0.13, 0], 0.08, 'left foot');
  near(J.leftUpperArm, [0.42, 1.4, 0], 0.1, 'left shoulder'); near(J.rightUpperArm, [-0.42, 1.4, 0], 0.1, 'right shoulder');
  near(J.leftHandEnd, [0.47, 0.8, 0], 0.08, 'left hand');
  assert.ok(J.neck[1] > 1.4 && J.neck[1] < 1.56, `neck at ${J.neck[1]}`);
  // regions: a vertex in the middle of each limb belongs to it
  const at = (x, y) => { let best = 0, bd = Infinity; for (let v = 0; v < m.positions.length / 3; v++) { const d = Math.hypot(m.positions[v * 3] - x, m.positions[v * 3 + 1] - y); if (d < bd) { bd = d; best = v; } } return sk.region[best]; };
  assert.equal(at(0.22, 0.4), 1); assert.equal(at(-0.22, 0.4), 2); assert.equal(at(0.47, 1.1), 3); assert.equal(at(-0.47, 1.1), 4); assert.equal(at(0, 1.1), 0);
  const ball = sphere(40, 30);
  assert.throws(() => findSkeleton(ball.positions), e => e.code === 'not_biped');
});

test('posed: walking moves the legs and not the body; smoothing removes the torn seam; idle barely stretches', () => {
  const m = figure(), sk = findSkeleton(m.positions), raw = skinWeights(m.positions, sk), skin = smoothWeights(raw, m.indices), clips = animations(sk);
  for (let v = 0; v < m.positions.length / 3; v++) { let s = 0; for (let k = 0; k < 4; k++) s += skin.weights[v * 4 + k]; assert.ok(Math.abs(s - 1) < 1e-4); }
  const frame = (c, i) => { const C = clips[c]; return poseJoints(sk, Object.fromEntries(Object.entries(C.rotations).map(([b, q]) => [b, q[i]])), C.hipsY[i]); };
  const walk = skinPositions(m.positions, sk, skin, frame('walk', 6));
  let footMove = 0, chestMove = 0;
  for (let v = 0; v < m.positions.length / 3; v++) {
    const d = Math.hypot(walk[v * 3] - m.positions[v * 3], walk[v * 3 + 1] - m.positions[v * 3 + 1], walk[v * 3 + 2] - m.positions[v * 3 + 2]), y = m.positions[v * 3 + 1];
    if (y < 0.1) footMove = Math.max(footMove, d); if (y > 1.2 && y < 1.3 && Math.abs(m.positions[v * 3]) < 0.2) chestMove = Math.max(chestMove, d);
  }
  assert.ok(footMove > 0.2, `a foot swings forward: ${footMove.toFixed(3)}`);
  assert.ok(chestMove < 0.06, `the chest stays put: ${chestMove.toFixed(3)}`);
  const torn = stretch(m.positions, skinPositions(m.positions, sk, raw, frame('walk', 6)), m.indices), smooth = stretch(m.positions, walk, m.indices);
  assert.ok(smooth.max <= torn.max, `smoothing never tears more: ${smooth.max} vs ${torn.max}`);
  assert.ok(stretch(m.positions, skinPositions(m.positions, sk, skin, frame('idle', 6)), m.indices).max < 1.5);
});

test('the rigged .glb: one skin over the deforming bones, a bone hierarchy, bind matrices, three clips aimed at real bones', () => {
  const m = figure(), sk = findSkeleton(m.positions), skin = smoothWeights(skinWeights(m.positions, sk), m.indices);
  const colors = new Uint8Array(m.positions.length / 3 * 4).fill(200), glb = buildRiggedGlb({ ...m, colors }, sk, skin, animations(sk));
  assert.equal(glb.readUInt32LE(0), 0x46546c67); assert.equal(glb.readUInt32LE(8), glb.length);
  const jl = glb.readUInt32LE(12), json = JSON.parse(glb.subarray(20, 20 + jl)), binLen = glb.readUInt32LE(20 + jl);
  assert.equal(json.buffers[0].byteLength, binLen);
  for (const v of json.bufferViews) assert.ok(v.byteOffset % 4 === 0 && v.byteOffset + v.byteLength <= binLen);
  const s = json.skins[0]; assert.equal(s.joints.length, DEFORM.length); assert.equal(json.accessors[s.inverseBindMatrices].count, DEFORM.length);
  assert.equal(json.nodes.length, 1 + BONES.length);
  for (const b of BONES) { const node = json.nodes.find(n => n.name === b); if (PARENT[b]) assert.ok(json.nodes.find(n => n.name === PARENT[b]).children.includes(json.nodes.indexOf(node)), `${b} under ${PARENT[b]}`); }
  assert.deepEqual(json.animations.map(a => a.name), ['walk', 'wave', 'idle']);
  for (const a of json.animations) for (const c of a.channels) { assert.ok(json.nodes[c.target.node].name); const smp = a.samplers[c.sampler]; assert.equal(json.accessors[smp.input].count, json.accessors[smp.output].count); }
  const at = json.meshes[0].primitives[0].attributes; assert.ok(at.JOINTS_0 != null && at.WEIGHTS_0 != null && at.COLOR_0 != null);
  const back = parseGlb(glb); assert.equal(back.positions.length, m.positions.length);
});

test('the library viewer plays the rigged file exactly as the rig posed it (standard glTF skinning, every clip)', async () => {
  const { parseGlb: viewGlb, posed } = await import('../client/src/fraymus/glb.js');
  const m = figure(), sk = findSkeleton(m.positions), skin = smoothWeights(skinWeights(m.positions, sk), m.indices), clips = animations(sk);
  const glb = buildRiggedGlb(m, sk, skin, clips), v = viewGlb(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength));
  assert.deepEqual(v.skin.clips.map(c => c.name), ['walk', 'wave', 'idle']);
  const out = new Float32Array(v.positions.length);
  for (const [name, C] of Object.entries(clips)) for (const i of [0, 5, 13]) {
    const ours = skinPositions(m.positions, sk, skin, poseJoints(sk, Object.fromEntries(Object.entries(C.rotations).map(([b, q]) => [b, q[i]])), C.hipsY[i]));
    posed(v, v.skin.clips.find(c => c.name === name), C.times[i], out);
    let worst = 0; for (let k = 0; k < out.length; k++) worst = Math.max(worst, Math.abs(out[k] / v.skin.scale + v.skin.mid[k % 3] - ours[k]));
    assert.ok(worst < 1e-3, `${name} frame ${i}: viewer and rig differ by ${worst}`);
  }
  posed(v, null, 0, out);   // still: the rest pose
  let rest = 0; for (let k = 0; k < out.length; k++) rest = Math.max(rest, Math.abs(out[k] - v.positions[k])); assert.ok(rest < 1e-4);
});

test('retargeting: our clips put onto a rigged file with no motion play exactly as on our rig; bones are mapped by structure', async () => {
  const { parseGlb: viewGlb, posed } = await import('../client/src/fraymus/glb.js');
  const m = figure(), sk = findSkeleton(m.positions), skin = smoothWeights(skinWeights(m.positions, sk), m.indices), clips = animations(sk);
  const bare = buildRiggedGlb(m, sk, skin, {}), { json, read } = readGlbChunks(bare);
  assert.equal(json.animations.length, 0);
  const ibm = read(json.skins[0].inverseBindMatrices), { map } = mapBiped(json, ibm);
  for (const b of ['hips', 'spine', 'chest', 'neck', 'head', 'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot']) assert.equal(json.nodes[map[b]].name, b, `${b} mapped to ${json.nodes[map[b]].name}`);
  const { animations: anims } = retargetClips(json, ibm, clips), glb = addAnimations(bare, anims);
  const v = viewGlb(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength)), out = new Float32Array(v.positions.length);
  for (const [name, C] of Object.entries(clips)) for (const i of [3, 9]) {
    const ours = skinPositions(m.positions, sk, skin, poseJoints(sk, Object.fromEntries(Object.entries(C.rotations).map(([b, q]) => [b, q[i]])), C.hipsY[i]));
    posed(v, v.skin.clips.find(c => c.name === name), C.times[i], out);
    let worst = 0; for (let k = 0; k < out.length; k++) worst = Math.max(worst, Math.abs(out[k] / v.skin.scale + v.skin.mid[k % 3] - ours[k]));
    assert.ok(worst < 1e-3, `${name} frame ${i}: retargeted differs by ${worst}`);
  }
});

test('which rigger: UniRig whenever a worker is free, our own otherwise; "unirig" never falls back silently', async () => {
  const { chooseRigEngine } = await import('../server/media/looks/index.js');
  const free = { name: 'home' };
  assert.equal(chooseRigEngine({ worker: free }).engine, 'unirig');
  assert.match(chooseRigEngine({ worker: free }).why, /home is free/);
  const none = chooseRigEngine({ worker: null, why: 'home: busy' });
  assert.equal(none.engine, 'own'); assert.match(none.why, /home: busy/);
  assert.equal(chooseRigEngine({ engine: 'own', worker: free }).engine, 'own');
  const insist = chooseRigEngine({ engine: 'unirig', worker: null, why: 'home: busy' });
  assert.equal(insist.engine, null); assert.match(insist.why, /home: busy/);
});

test('wave: "left" raises the left hand (+x) above the head and leaves the right arm down; the default stays the right', () => {
  const m = figure(), sk = findSkeleton(m.positions);
  const up = (side, opt) => { const C = animations(sk, opt).wave, i = 6; const pose = poseJoints(sk, Object.fromEntries(Object.entries(C.rotations).map(([b, q]) => [b, q[i]])), C.hipsY[i]); return pose[side + 'Hand'].pos; };
  const head = sk.joints.head[1];
  assert.ok(up('left', { wave: 'left' })[1] > head, 'left hand above the head');
  assert.ok(up('right', { wave: 'left' })[1] < sk.joints.chest[1], 'right hand stays down');
  assert.ok(up('right', {})[1] > head, 'default: right hand up');
  assert.ok(up('left', {})[1] < sk.joints.chest[1], 'default: left hand down');
});

test('adaptClips: a tearing wave tries the other arm then goes; a tearing walk holds the arms, then shortens the stride; clean clips are left alone', async () => {
  const { adaptClips, WAVE_TEAR, WALK_TEAR } = await import('../server/media/looks/character-rig.js');
  // the fox, measured 2026-12-05: both waves tear; arms still 3.47, stride 0.7 + arms still 2.55
  const fox = o => ({ walk: { p995: o.armSwing === 0 ? (o.stride === 0.7 ? 2.55 : o.stride === 0.5 ? 1.96 : 3.47) : 4.33 }, idle: { p995: 1.29 }, ...(o.noWave ? {} : { wave: { p995: o.wave === 'left' ? 11.7 : 13.24 } }) });
  const a = adaptClips(fox);
  assert.equal(a.options.noWave, true); assert.equal(a.options.armSwing, 0); assert.equal(a.options.stride, 0.7);
  assert.equal(a.measured.walk.p995, 2.55); assert.equal(a.measured.wave, undefined);
  assert.ok(a.notes.some(n => /no wave/.test(n)) && a.notes.some(n => /walk/.test(n)));
  // the knight: nothing changes and the measure is called once
  let calls = 0; const knight = () => (calls++, { walk: { p995: 2.8 }, wave: { p995: 2.99 }, idle: { p995: 1.09 } });
  const k = adaptClips(knight); assert.deepEqual(k.options, {}); assert.equal(calls, 1); assert.equal(k.notes.length, 0);
  // a figure whose left arm is free waves with it
  const l = adaptClips(o => ({ walk: { p995: 2 }, wave: { p995: o.wave === 'left' ? 3.2 : 9 } }));
  assert.equal(l.options.wave, 'left');
  assert.ok(WAVE_TEAR > 3.6 && WALK_TEAR >= 2.8);
});
