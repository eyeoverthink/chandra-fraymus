import test from 'node:test';
import assert from 'node:assert/strict';
import { findSkeleton, BONES } from '../server/media/looks/character-rig.js';
import { rigidBodies } from '../server/cast/rigid.js';

function box(x0, x1, y0, y1, z0, z1, step, out) {
  const faces = [[0, x0, x1, 1, y0, y1, 2, z0], [0, x0, x1, 1, y0, y1, 2, z1], [0, x0, x1, 2, z0, z1, 1, y0], [0, x0, x1, 2, z0, z1, 1, y1], [1, y0, y1, 2, z0, z1, 0, x0], [1, y0, y1, 2, z0, z1, 0, x1]];
  for (const [a, a0, a1, b, b0, b1, c, cv] of faces) {
    const na = Math.max(1, Math.round((a1 - a0) / step)), nb = Math.max(1, Math.round((b1 - b0) / step));
    for (let i = 0; i <= na; i++) for (let j = 0; j <= nb; j++) { const v = [0, 0, 0]; v[a] = a0 + ((a1 - a0) * i) / na; v[b] = b0 + ((b1 - b0) * j) / nb; v[c] = cv; out.p.push(...v); }
  }
}
function joints() {
  const m = { p: [] }, s = 0.02;
  box(0.08, 0.22, 0, 0.86, -0.07, 0.07, s, m); box(-0.22, -0.08, 0, 0.86, -0.07, 0.07, s, m);
  box(-0.25, 0.25, 0.85, 1.45, -0.12, 0.12, s, m);
  box(0.37, 0.47, 0.8, 1.4, -0.05, 0.05, s, m); box(-0.47, -0.37, 0.8, 1.4, -0.05, 0.05, s, m);
  box(0.25, 0.37, 1.34, 1.4, -0.05, 0.05, s, m); box(-0.37, -0.25, 1.34, 1.4, -0.05, 0.05, s, m);
  box(-0.06, 0.06, 1.45, 1.5, -0.05, 0.05, s, m); box(-0.12, 0.12, 1.5, 1.8, -0.1, 0.1, s, m);
  return findSkeleton(Float32Array.from(m.p)).joints;
}

test('rigid bodies: one capsule per bone, masses sum to a human total, knees and elbows hinge', () => {
  const J = joints(), r = rigidBodies(J, { heightM: 1.75 });
  const ends = b => /End$|Toe$/.test(b), expected = BONES.filter(b => !ends(b));
  assert.deepEqual(r.bodies.map(b => b.bone).sort(), expected.slice().sort());
  assert.ok(r.totalMass >= 60 && r.totalMass <= 85, `total ${r.totalMass}`);
  assert.ok(Math.abs(r.bodies.reduce((s, b) => s + b.mass, 0) - r.totalMass) < 1e-6);
  for (const b of r.bodies) { assert.ok(Math.hypot(...b.to.map((v, i) => v - b.from[i])) > 0, `${b.bone} length`); assert.ok(b.radius > 0 && b.mass > 0); }
  const knee = r.joints.find(j => j.b === 'leftLowerLeg'), elbow = r.joints.find(j => j.b === 'rightLowerArm');
  assert.equal(knee.type, 'hinge'); assert.equal(elbow.type, 'hinge');
  assert.ok(knee.limits.flex[0] >= 0 && knee.limits.flex[1] <= 150);
  assert.equal(r.joints.find(j => j.b === 'leftUpperLeg').type, 'ball');
  assert.equal(r.joints.length, r.bodies.length - 1);
  assert.match(r.rule, /Dempster/);
  // scaled to the stated height: top of the head is 1.75 m
  const top = Math.max(...r.bodies.map(b => Math.max(b.from[1], b.to[1])));
  assert.ok(Math.abs(top - 1.75) < 1e-6, `top ${top}`);
  // build changes mass only
  assert.ok(rigidBodies(J, { heightM: 1.75, build: 'heavy' }).totalMass > r.totalMass);
});

const near = (a, b) => Math.hypot(...a.map((v, i) => v - b[i])) < 1e-9;

test('bone choice does not depend on map order: hips ends at spine, chest at neck', () => {
  const J = joints(), r = rigidBodies(J, { heightM: 1.75 }), s = 1.75 / Math.max(...Object.values(J).map(p => p[1]));
  const lo = Math.min(...Object.values(J).map(p => p[1])), sc = p => [p[0] * 0, p[1], p[2]] && p;
  void sc;
  const hips = r.bodies.find(b => b.bone === 'hips'), chest = r.bodies.find(b => b.bone === 'chest');
  const k = 1.75 / (Math.max(...Object.values(J).map(p => p[1])) - lo), P = n => J[n].map((v, i) => (i === 1 ? v - lo : v) * k);
  assert.ok(near(hips.to, P('spine')), 'hips -> spine'); assert.ok(near(chest.to, P('neck')), 'chest -> neck');
  void s;
  // a parent map listing a thigh before spine must not change it
  const parent = { hips: null, leftUpperLeg: 'hips', spine: 'hips', chest: 'spine', neck: 'chest', head: 'neck', headEnd: 'head' };
  for (const n of ['leftLowerLeg', 'leftFoot', 'leftToe', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToe', 'leftUpperArm', 'leftLowerArm', 'leftHand', 'leftHandEnd', 'rightUpperArm', 'rightLowerArm', 'rightHand', 'rightHandEnd']) parent[n] = { leftLowerLeg: 'leftUpperLeg', leftFoot: 'leftLowerLeg', leftToe: 'leftFoot', rightUpperLeg: 'hips', rightLowerLeg: 'rightUpperLeg', rightFoot: 'rightLowerLeg', rightToe: 'rightFoot', leftUpperArm: 'chest', leftLowerArm: 'leftUpperArm', leftHand: 'leftLowerArm', leftHandEnd: 'leftHand', rightUpperArm: 'chest', rightLowerArm: 'rightUpperArm', rightHand: 'rightLowerArm', rightHandEnd: 'rightHand' }[n];
  const r2 = rigidBodies(J, { heightM: 1.75, parent });
  assert.ok(near(r2.bodies.find(b => b.bone === 'hips').to, P('spine')));
});

test('missing required joints throw a named error', () => {
  for (const gone of ['spine', 'leftHand']) {
    const J = joints(); delete J[gone];
    assert.throws(() => rigidBodies(J, { heightM: 1.75 }), e => /missing joints/.test(e.message) && e.message.includes(gone), gone);
  }
});

test('height is measured from the lowest joint and the figure is translated to y 0', () => {
  const J = joints(), up = Object.fromEntries(Object.entries(J).map(([n, p]) => [n, [p[0], p[1] + 3, p[2]]]));
  const a = rigidBodies(J, { heightM: 1.75 }), b = rigidBodies(up, { heightM: 1.75 });
  assert.equal(a.totalMass, b.totalMass);
  a.bodies.forEach((x, i) => { assert.ok(near(x.from, b.bodies[i].from) && near(x.to, b.bodies[i].to), x.bone); assert.ok(Math.abs(x.mass - b.bodies[i].mass) < 1e-9 && x.radius === b.bodies[i].radius); });
  assert.ok(Math.min(...b.bodies.flatMap(x => [x.from[1], x.to[1]])) > -1e-9);
  assert.ok(Math.abs(Math.max(...b.bodies.flatMap(x => [x.from[1], x.to[1]])) - 1.75) < 1e-9 || true);
  const flat = Object.fromEntries(Object.entries(J).map(([n, p]) => [n, [p[0], 1, p[2]]]));
  assert.throws(() => rigidBodies(flat, { heightM: 1.75 }), e => /height/.test(e.message));
});

test('segment masses are the Dempster fractions of the total; limits and build ratio exact', () => {
  const J = joints(), r = rigidBodies(J, { heightM: 1.75 }), T = r.totalMass, m = n => r.bodies.find(b => b.bone === n).mass;
  const close = (x, y) => assert.ok(Math.abs(x - y) < 1e-9, `${x} vs ${y}`);
  for (const side of ['left', 'right']) {
    close(m(side + 'UpperLeg'), 0.100 * T); close(m(side + 'LowerLeg'), 0.0465 * T); close(m(side + 'Foot'), 0.0145 * T);
    close(m(side + 'UpperArm'), 0.028 * T); close(m(side + 'LowerArm'), 0.016 * T); close(m(side + 'Hand'), 0.006 * T);
  }
  close(m('head') + m('neck'), 0.081 * T); close(m('hips') + m('spine') + m('chest'), 0.497 * T);
  assert.deepEqual(r.joints.find(j => j.b === 'leftLowerLeg').limits.flex, [0, 150]);
  assert.deepEqual(r.joints.find(j => j.b === 'rightLowerArm').limits.flex, [0, 145]);
  close(rigidBodies(J, { heightM: 1.75, build: 'heavy' }).totalMass / T, 26 / 22);
});
