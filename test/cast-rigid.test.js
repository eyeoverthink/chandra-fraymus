import test from 'node:test';
import assert from 'node:assert/strict';
import { findSkeleton, BONES, PARENT } from '../server/media/looks/character-rig.js';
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
