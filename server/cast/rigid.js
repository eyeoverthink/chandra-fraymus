// Rigid bodies as data, computed from a character's skeleton. Pure: no DB, no I/O. Nothing simulates this yet;
// a future physics step reads it. Joints map and parent map come from server/media/looks/character-rig.js.
import { PARENT as RIG_PARENT, BONES } from '../media/looks/character-rig.js';

// Segment mass fractions: Dempster, as tabulated by Winter (Biomechanics and Motor Control of Human Movement).
// Per side for limbs; head+neck and trunk (hips+spine+chest) are single shares.
const SHARE = { headNeck: 0.081, trunk: 0.497, upperArm: 0.028, forearm: 0.016, hand: 0.006, thigh: 0.100, shank: 0.0465, foot: 0.0145 };
// Body mass = BMI x height^2.
const BMI = { slim: 19, average: 22, heavy: 26 };
// Capsule radius as a fraction of height, per class.
const RADIUS = { head: 0.060, neck: 0.025, trunk: 0.090, upperArm: 0.035, forearm: 0.028, hand: 0.022, thigh: 0.055, shank: 0.040, foot: 0.028 };

const classOf = b => {
  if (b === 'head') return 'head'; if (b === 'neck') return 'neck';
  if (b === 'hips' || b === 'spine' || b === 'chest') return 'trunk';
  if (/UpperArm$/.test(b)) return 'upperArm'; if (/LowerArm$/.test(b)) return 'forearm'; if (/Hand$/.test(b)) return 'hand';
  if (/UpperLeg$/.test(b)) return 'thigh'; if (/LowerLeg$/.test(b)) return 'shank'; if (/Foot$/.test(b)) return 'foot';
  return null;
};
// Joints with several children name their main line explicitly (arms and legs are their own bones).
const PRIMARY = { hips: 'spine', chest: 'neck' };
const isEnd = b => /End$|Toe$/.test(b);
const BALL_LIMITS = {
  trunk: { cone: 25, twist: 20 }, neck: { cone: 45, twist: 60 }, head: { cone: 45, twist: 60 },
  upperArm: { cone: 120, twist: 80 }, thigh: { cone: 100, twist: 40 }, hand: { cone: 60, twist: 30 }, foot: { cone: 40, twist: 15 },
};

/** joints: the findSkeleton joints map {name: [x,y,z]}. → {bodies, joints, totalMass, rule} */
export function rigidBodies(joints, { heightM, build = 'average', parent = RIG_PARENT, modelHeight } = {}) {
  if (!(heightM > 0)) throw new Error('heightM must be positive');
  if (!BMI[build]) throw new Error(`unknown build "${build}"`);
  const missing = BONES.filter(n => !Array.isArray(joints[n]) || joints[n].length < 3);
  if (missing.length) throw new Error(`missing joints: ${missing.join(', ')}`);
  const ys = BONES.map(n => joints[n][1]), low = Math.min(...ys), top = modelHeight ?? Math.max(...ys) - low;
  if (!(top > 0)) throw new Error(`height must be positive, got ${top}`);
  const k = heightM / top, S = p => [p[0] * k, (p[1] - low) * k, p[2] * k];
  const kids = {}; for (const [c, p] of Object.entries(parent)) if (p) (kids[p] ||= []).push(c);
  const names = BONES.filter(n => !isEnd(n) && kids[n]?.length);
  const bones = names.map(n => {
    const child = PRIMARY[n] ?? kids[n][0];
    const from = S(joints[n]), to = S(joints[child]);
    return { bone: n, cls: classOf(n), from, to, len: Math.hypot(...to.map((v, i) => v - from[i])), child };
  });
  const total = BMI[build] * heightM * heightM;
  const sum = cls => bones.filter(b => b.cls === cls).reduce((s, b) => s + b.len, 0);
  const trunkLen = sum('trunk'), hnLen = sum('head') + sum('neck');
  const bodies = bones.map(b => {
    let share;
    if (b.cls === 'trunk') share = SHARE.trunk * b.len / trunkLen;
    else if (b.cls === 'head' || b.cls === 'neck') share = SHARE.headNeck * b.len / hnLen;
    else share = SHARE[b.cls];
    return { bone: b.bone, from: b.from, to: b.to, radius: RADIUS[b.cls] * heightM, mass: share * total };
  });
  const have = new Set(bodies.map(b => b.bone));
  const jts = [];
  for (const b of bodies) {
    const p = parent[b.bone]; if (!p || !have.has(p)) continue;
    const cls = classOf(b.bone);
    if (cls === 'shank') jts.push({ a: p, b: b.bone, type: 'hinge', limits: { flex: [0, 150] } });
    else if (cls === 'forearm') jts.push({ a: p, b: b.bone, type: 'hinge', limits: { flex: [0, 145] } });
    else jts.push({ a: p, b: b.bone, type: 'ball', limits: BALL_LIMITS[cls] || { cone: 30, twist: 15 } });
  }
  const rule = 'Segment masses: Dempster fractions as tabulated by Winter (head+neck 0.081, trunk 0.497 split over hips/spine/chest by bone length, upper arm 0.028, forearm 0.016, hand 0.006, thigh 0.100, shank 0.0465, foot 0.0145 per side) of body mass = BMI x height^2 (BMI slim 19, average 22, heavy 26). Capsule radius = fraction of height (head .06, neck .025, trunk .09, upper arm .035, forearm .028, hand .022, thigh .055, shank .04, foot .028). Knees/elbows hinge, others ball.';
  return { bodies, joints: jts, totalMass: total, rule };
}
