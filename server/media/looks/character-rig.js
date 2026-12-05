/**
 * Chandra's own rig for two-legged characters (pure — no model, no download, every rule readable and changeable):
 * a skeleton found from the mesh's shape, skin weights from the mesh to the bones, and walk / wave / idle animations,
 * written as a standard glTF skin (plays in Blender, game engines and the library viewer). UniRig (a trained model,
 * any shape) is the other rigger; this one is the one the system can measure and improve.
 *
 * Frame: glTF y-up, the character facing +z (as Hunyuan3D builds it), its own left on +x.
 */
import { bounds } from './model-prep.js';

// ── skeleton ──────────────────────────────────────────────────────────────────────────────────────────────────────
const SLICES = 100;

/**
 * Pure: the separate pieces of each horizontal slice, found in two dimensions (x and z: a backpack behind the body
 * must not join the arms beside it). → [{y, pieces: [{x0, x1, z0, z1, n, sx, sz, verts}]}].
 */
export function slicePieces(positions, { slices = SLICES, cell = 0.025, reach = 2 } = {}) {
  const B = bounds(positions), H = B.size[1], L = Math.max(...B.size), n = positions.length / 3, bins = Array.from({ length: slices }, () => []);
  for (let v = 0; v < n; v++) { const k = Math.min(slices - 1, Math.floor(((positions[v * 3 + 1] - B.min[1]) / H) * slices)); bins[k].push(v); }
  const c = cell * L;
  return bins.map((vs, k) => {
    const cells = new Map();
    for (const v of vs) { const key = `${Math.floor(positions[v * 3] / c)},${Math.floor(positions[v * 3 + 2] / c)}`; (cells.get(key) || cells.set(key, []).get(key)).push(v); }
    const seen = new Set(), pieces = [];
    for (const start of cells.keys()) {
      if (seen.has(start)) continue;
      const stack = [start], verts = []; seen.add(start);
      while (stack.length) {
        const key = stack.pop(), [i, j] = key.split(',').map(Number); verts.push(...cells.get(key));
        for (let di = -reach; di <= reach; di++) for (let dj = -reach; dj <= reach; dj++) { const q = `${i + di},${j + dj}`; if (cells.has(q) && !seen.has(q)) { seen.add(q); stack.push(q); } }
      }
      const p = { x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity, n: verts.length, sx: 0, sz: 0, verts };
      for (const v of verts) { const x = positions[v * 3], z = positions[v * 3 + 2]; p.x0 = Math.min(p.x0, x); p.x1 = Math.max(p.x1, x); p.z0 = Math.min(p.z0, z); p.z1 = Math.max(p.z1, z); p.sx += x; p.sz += z; }
      pieces.push(p);
    }
    return { y: B.min[1] + ((k + 0.5) / slices) * H, pieces: pieces.filter(p => p.n >= 3) };
  });
}

/** The joints of the standard biped skeleton, parent first (glTF needs parents before children in our writer). */
export const BONES = ['hips', 'spine', 'chest', 'neck', 'head', 'headEnd',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToe', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToe',
  'leftUpperArm', 'leftLowerArm', 'leftHand', 'leftHandEnd', 'rightUpperArm', 'rightLowerArm', 'rightHand', 'rightHandEnd'];
export const PARENT = { hips: null, spine: 'hips', chest: 'spine', neck: 'chest', head: 'neck', headEnd: 'head',
  leftUpperLeg: 'hips', leftLowerLeg: 'leftUpperLeg', leftFoot: 'leftLowerLeg', leftToe: 'leftFoot',
  rightUpperLeg: 'hips', rightLowerLeg: 'rightUpperLeg', rightFoot: 'rightLowerLeg', rightToe: 'rightFoot',
  leftUpperArm: 'chest', leftLowerArm: 'leftUpperArm', leftHand: 'leftLowerArm', leftHandEnd: 'leftHand',
  rightUpperArm: 'chest', rightLowerArm: 'rightUpperArm', rightHand: 'rightLowerArm', rightHandEnd: 'rightHand' };

const mid = p => [p.sx / p.n, p.sz / p.n];
const overlaps = (a, b, pad) => a.x0 - pad <= b.x1 && b.x0 - pad <= a.x1 && a.z0 - pad <= b.z1 && b.z0 - pad <= a.z1;

/**
 * Pure: a biped skeleton from the shape, plus which body region each vertex belongs to.
 * Facing +z, y up: the character's own left is +x. Legs = two pieces at the bottom, either side of the middle, up to
 * where they join (the hips). Arms = a piece either side traced from its lowest slice upward until it joins the body
 * (the shoulder). Everything else is the torso and head; the neck is the narrowest body slice in the lower part of the
 * span between shoulders and top (else 35 % of it).
 * → { joints, region: Uint8Array (0 torso, 1 left leg, 2 right leg, 3 left arm, 4 right arm), found, notes, height }.
 * Throws `not_biped` when no two legs stand at the bottom.
 */
export function findSkeleton(positions) {
  const B = bounds(positions), H = B.size[1], cx = (B.min[0] + B.max[0]) / 2, S = slicePieces(positions), notes = [];
  const region = new Uint8Array(positions.length / 3), lerp = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
  // a limb: follow a piece upward through overlapping pieces until it joins something much wider (the body)
  const trace = (k0, start, side, through = 0) => {
    let cur = start, k = k0, topK = k0, miss = 0, merged = 0; const chain = [start];
    while (k < 95 && miss <= 2 + merged) {
      k++;
      // the overlapping piece whose middle is nearest this one's (the largest would be the body beside a thin arm)
      const c0 = mid(cur), dist = p => Math.hypot(mid(p)[0] - c0[0], mid(p)[1] - c0[1]);
      const next = S[k].pieces.filter(p => overlaps(p, cur, 0.02)).reduce((a, b) => (!a || dist(b) < dist(a) ? b : a), null);
      if (!next) { miss++; continue; }
      if (next.x1 - next.x0 > (cur.x1 - cur.x0) * 2.5 + 0.05 || (side > 0 ? next.x0 < cx - 0.02 : next.x1 > cx + 0.02)) {
        // an arm can rest against the body for a few slices (hands on the hips): look past them for the arm again
        if (merged < through) { merged++; miss++; continue; }
        break;
      }
      chain.push(next); cur = next; topK = k; miss = 0;
    }
    return { chain, top: cur, topK };
  };
  const legAt = k => { const ps = S[k]?.pieces || [], L = ps.filter(p => p.x0 > cx), R = ps.filter(p => p.x1 < cx); return L.length && R.length ? [L.reduce((a, b) => (b.n > a.n ? b : a)), R.reduce((a, b) => (b.n > a.n ? b : a))] : null; };
  let bottom = 0; while (bottom < 20 && !legAt(bottom)) bottom++;
  if (!legAt(bottom)) throw Object.assign(new Error('no two legs stand at the bottom of this model: it is not a two-legged figure (UniRig rigs any shape)'), { code: 'not_biped' });
  const [lBot, rBot] = legAt(bottom), lLeg = trace(bottom, lBot, 1), rLeg = trace(bottom, rBot, -1);
  for (const p of lLeg.chain) for (const v of p.verts) region[v] = 1;
  for (const p of rLeg.chain) for (const v of p.verts) region[v] = 2;
  const hipK = Math.round((lLeg.topK + rLeg.topK) / 2), lTop = lLeg.top, rTop = rLeg.top, legMid = (mid(lTop)[0] - mid(rTop)[0]) / 2;
  const hipY = S[hipK].y + H * 0.01, groundY = B.min[1], hipZ = (mid(lTop)[1] + mid(rTop)[1]) / 2;
  // two legs leave empty space between them under the crotch; a ball, a dress or a blob does not
  let between = 0;
  for (let v = 0; v < positions.length / 3; v++) if (Math.abs(positions[v * 3] - cx) < B.size[0] * 0.03 && positions[v * 3 + 1] < S[hipK].y - H * 0.03) between++;
  if (hipK - bottom < 6 || between > 8) throw Object.assign(new Error(`this model has no clear gap between two legs (${between} points under the crotch, legs ${hipK - bottom} % of the height): it is not a two-legged figure (UniRig rigs any shape)`), { code: 'not_biped' });
  const used = new Set([...lLeg.chain, ...rLeg.chain]);
  // arms: from the lowest slice that has a piece well outside the legs, follow it up through overlapping pieces
  const arm = side => {
    const out = p => !used.has(p) && side * (mid(p)[0] - cx) > Math.max(legMid * 1.35, 0) && !(side > 0 ? p.x0 < cx : p.x1 > cx);
    let k0 = bottom; while (k0 < 80 && !(S[k0].pieces.some(out))) k0++;
    if (k0 >= 80) return null;
    const hand = S[k0].pieces.filter(out).reduce((a, b) => (side * mid(b)[0] > side * mid(a)[0] ? b : a)), { chain, top, topK } = trace(k0, hand, side, 4);
    if (topK - k0 < 3) return null;
    for (const p of chain) for (const v of p.verts) region[v] = side > 0 ? 3 : 4;
    const ext = p => (side > 0 ? p.x1 : p.x0), handTip = [ext(hand), S[k0].y, mid(hand)[1]];
    return { shoulder: [mid(top)[0], S[topK].y + H * 0.02, mid(top)[1]], hand: handTip, chain };
  };
  const L = arm(+1), R = arm(-1);
  // a figure is close to mirror-symmetric: a shoulder found clearly lower than the other (the trace stopped early
  // where the arm touched the body) takes the mirror image of the higher one
  if (L && R && Math.abs(L.shoulder[1] - R.shoulder[1]) > H * 0.03) {
    const [hi, lo] = L.shoulder[1] > R.shoulder[1] ? [L, R] : [R, L];
    lo.shoulder = [2 * cx - hi.shoulder[0], hi.shoulder[1], hi.shoulder[2]];
    notes.push('one shoulder was found lower than the other: it was mirrored from the higher one');
  }
  const chestY = L && R ? (L.shoulder[1] + R.shoulder[1]) / 2 : hipY + (B.max[1] - hipY) * 0.35;
  const chestZ = L && R ? (L.shoulder[2] + R.shoulder[2]) / 2 : hipZ;
  // the neck: the narrowest body slice (by x width × z depth) between 10 % and 60 % of the way from shoulders to top
  const body = k => S[k].pieces.reduce((a, b) => (b.n > (a?.n || 0) ? b : a), null), span = B.max[1] - chestY;
  const areas = []; for (let k = 0; k < SLICES; k++) { const y = S[k].y; if (y < chestY + span * 0.1 || y > chestY + span * 0.6) continue; const b = body(k); if (b && b.n > 10) areas.push({ k, a: (b.x1 - b.x0) * (b.z1 - b.z0) }); }
  const med = areas.map(a => a.a).sort((a, b) => a - b)[Math.floor(areas.length / 2)] || 0, thin = areas.reduce((a, b) => (b.a < (a?.a ?? Infinity) ? b : a), null);
  const neckY = thin && thin.a < med * 0.8 ? S[thin.k].y : chestY + span * 0.35;
  if (!(thin && thin.a < med * 0.8)) notes.push('no clear neck: placed 35 % of the way from the shoulders to the top');
  const headZ = (() => { let s = 0, c = 0; for (let k = 0; k < SLICES; k++) if (S[k].y > neckY) for (const p of S[k].pieces) { s += p.sz; c += p.n; } return c ? s / c : chestZ; })();
  const j = {};
  j.hips = [cx, hipY, hipZ]; j.spine = [cx, hipY + (chestY - hipY) * 0.5, (hipZ + chestZ) / 2]; j.chest = [cx, chestY, chestZ];
  j.neck = [cx, neckY, (chestZ + headZ) / 2]; j.head = [cx, neckY + (B.max[1] - neckY) * 0.25, headZ]; j.headEnd = [cx, B.max[1], headZ];
  for (const [side, top, bot] of [['left', mid(lTop), mid(lBot)], ['right', mid(rTop), mid(rBot)]]) {
    j[`${side}UpperLeg`] = [top[0], hipY - H * 0.02, top[1]];
    j[`${side}Foot`] = [bot[0], groundY + H * 0.07, bot[1]];
    j[`${side}LowerLeg`] = lerp(j[`${side}UpperLeg`], j[`${side}Foot`], 0.5);
    j[`${side}Toe`] = [bot[0], groundY + H * 0.02, bot[1] + B.size[2] * 0.12];
  }
  for (const [side, a, sgn] of [['left', L, 1], ['right', R, -1]]) {
    const s = a ? a.shoulder : [cx + sgn * B.size[0] * 0.25, chestY, chestZ], h = a ? a.hand : [s[0] + sgn * 0.01, chestY - H * 0.25, chestZ];
    j[`${side}UpperArm`] = s; j[`${side}LowerArm`] = lerp(s, h, 0.5); j[`${side}Hand`] = lerp(s, h, 0.85); j[`${side}HandEnd`] = h;
    if (!a) notes.push(`no ${side} arm found: a short stub is placed`);
  }
  // body vertices pressed against a limb (a hand on the hip) belong to the limb: clearly nearer its bones than the
  // body's, and within its thickness
  const limbs = [[1, 'leftUpperLeg', 'leftFoot', lLeg.chain], [2, 'rightUpperLeg', 'rightFoot', rLeg.chain]];
  if (L) limbs.push([3, 'leftUpperArm', 'leftHandEnd', L.chain]); if (R) limbs.push([4, 'rightUpperArm', 'rightHandEnd', R.chain]);
  const thick = limbs.map(([, , , ch]) => { const w = ch.map(p => Math.max(p.x1 - p.x0, p.z1 - p.z0) / 2).sort((a, b) => a - b); return w[Math.floor(w.length / 2)] * 1.4; });
  const spineSegs = [[j.hips, j.chest], [j.chest, j.neck], [j.neck, j.headEnd]];
  let moved = 0;
  for (let v = 0; v < region.length; v++) {
    if (region[v]) continue;
    const p = [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]], dBody = Math.min(...spineSegs.map(([a, b]) => segDist(p, a, b)));
    let best = -1, bd = Infinity;
    limbs.forEach(([rg, a, b], i) => { const d = segDist(p, j[a], j[b]); if (d < thick[i] && d < dBody * 0.6 && d < bd) { bd = d; best = rg; } });
    if (best > 0) { region[v] = best; moved++; }
  }
  if (moved) notes.push(`${moved} body vertices touching a limb were given to it`);
  return { joints: j, region, found: { legs: true, arms: !!(L && R) }, notes, height: H };
}

// ── skin weights ──────────────────────────────────────────────────────────────────────────────────────────────────
/** Distance from a point to the segment a→b. */
function segDist(p, a, b) {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]], L = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2;
  const t = L ? Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / L)) : 0;
  return Math.hypot(ap[0] - ab[0] * t, ap[1] - ab[1] * t, ap[2] - ab[2] * t);
}
/** The deforming bones: each is a joint and the segment to its child (end joints only mark where a bone ends). */
export const DEFORM = BONES.filter(b => !/End$|Toe$/.test(b));
const CHILD = Object.fromEntries(DEFORM.map(b => [b, BONES.find(c => PARENT[c] === b && !(b === 'chest' && /Arm$/.test(c)) && !(b === 'hips' && /Leg$/.test(c))) || b]));
/** Which bones each region may follow (0 torso, 1 left leg, 2 right leg, 3 left arm, 4 right arm). */
const REGION_BONES = [['hips', 'spine', 'chest', 'neck', 'head'], ['hips', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot'], ['hips', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot'],
  ['chest', 'leftUpperArm', 'leftLowerArm', 'leftHand'], ['chest', 'rightUpperArm', 'rightLowerArm', 'rightHand']];
const LIMB_ROOT = { 1: 'leftUpperLeg', 2: 'rightUpperLeg', 3: 'leftUpperArm', 4: 'rightUpperArm' };

/**
 * Pure: up to 4 bone weights per vertex, falling off as distance^-power, among the bones of the vertex's own region;
 * torso vertices close to a hip or shoulder (within `blend` × height) may also follow that limb, so the joint bends
 * smoothly instead of tearing. → { joints: Uint8Array(n*4) (index into DEFORM), weights: Float32Array(n*4) }.
 */
export function skinWeights(positions, skeleton, { power = 4, blend = 0.05 } = {}) {
  const J = skeleton.joints, n = positions.length / 3, idx = Object.fromEntries(DEFORM.map((b, i) => [b, i]));
  const seg = b => [J[b], J[CHILD[b]] || J[b]], r = blend * skeleton.height;
  const joints = new Uint8Array(n * 4), weights = new Float32Array(n * 4);
  for (let v = 0; v < n; v++) {
    const p = [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]], reg = skeleton.region?.[v] || 0, bones = [...REGION_BONES[reg]];
    if (reg === 0) for (const [rg, root] of Object.entries(LIMB_ROOT)) if (Math.hypot(p[0] - J[root][0], p[1] - J[root][1], p[2] - J[root][2]) < r) bones.push(root);
    const ds = bones.map(b => ({ i: idx[b], d: segDist(p, ...seg(b)) })).sort((a, b) => a.d - b.d).slice(0, 4);
    const w = ds.map(x => 1 / (Math.pow(x.d, power) + 1e-12)), sum = w.reduce((a, b) => a + b, 0);
    ds.forEach((x, k) => { joints[v * 4 + k] = x.i; weights[v * 4 + k] = w[k] / sum; });
  }
  return { joints, weights };
}

/**
 * Pure: weights averaged with their mesh neighbours for `passes` rounds (each vertex half its own, half its
 * neighbours'), then cut back to the 4 strongest bones. A seam where one vertex follows the arm and the next the body
 * becomes a gradient over a few triangles instead of one torn triangle.
 */
export function smoothWeights(skin, indices, { passes = 16 } = {}) {
  const n = skin.joints.length / 4, B = DEFORM.length;
  let w = new Float32Array(n * B);
  for (let v = 0; v < n; v++) for (let k = 0; k < 4; k++) w[v * B + skin.joints[v * 4 + k]] += skin.weights[v * 4 + k];
  const deg = new Uint32Array(n), nb = [];
  for (let t = 0; t < indices.length; t += 3) for (let e = 0; e < 3; e++) { const a = indices[t + e], b = indices[t + (e + 1) % 3]; nb.push(a, b, b, a); deg[a] += 2; deg[b] += 2; }
  for (let p = 0; p < passes; p++) {
    const acc = new Float32Array(n * B);
    for (let i = 0; i < nb.length; i += 2) { const a = nb[i], b = nb[i + 1]; for (let k = 0; k < B; k++) acc[a * B + k] += w[b * B + k]; }
    for (let v = 0; v < n; v++) if (deg[v]) for (let k = 0; k < B; k++) acc[v * B + k] = 0.5 * w[v * B + k] + 0.5 * acc[v * B + k] / deg[v]; else for (let k = 0; k < B; k++) acc[v * B + k] = w[v * B + k];
    w = acc;
  }
  const joints = new Uint8Array(n * 4), weights = new Float32Array(n * 4);
  for (let v = 0; v < n; v++) {
    const top = Array.from({ length: B }, (_, k) => [k, w[v * B + k]]).sort((a, b) => b[1] - a[1]).slice(0, 4), sum = top.reduce((a, b) => a + b[1], 0) || 1;
    top.forEach(([k, x], i) => { joints[v * 4 + i] = k; weights[v * 4 + i] = x / sum; });
  }
  return { joints, weights };
}

// ── animation ─────────────────────────────────────────────────────────────────────────────────────────────────────
const quat = (ax, ay, az, deg) => { const r = (deg * Math.PI) / 360, l = Math.hypot(ax, ay, az) || 1, s = Math.sin(r); return [(ax / l) * s, (ay / l) * s, (az / l) * s, Math.cos(r)]; };
/** Pure: key frames {name: {times, rotations: {bone: [[x,y,z,w]…]}, hipsY: [dy…]}} for walk, wave and idle. */
export function animations(skeleton, { frames = 24 } = {}) {
  const H = skeleton.height, out = {};
  const times = Array.from({ length: frames + 1 }, (_, i) => +(i / frames).toFixed(4));
  const make = (seconds, fn) => { const r = {}, hy = []; times.forEach((t, i) => { const pose = fn(t * 2 * Math.PI); for (const [b, q] of Object.entries(pose.rot)) (r[b] = r[b] || []).push(q); hy.push(pose.hipsY || 0); }); return { times: times.map(t => t * seconds), rotations: r, hipsY: hy }; };
  // walk: legs swing ±24° about the side-to-side axis, the trailing knee bends, arms swing against the legs
  out.walk = make(1.0, a => ({ hipsY: Math.abs(Math.sin(a)) * H * 0.015,
    rot: { leftUpperLeg: quat(1, 0, 0, -24 * Math.sin(a)), rightUpperLeg: quat(1, 0, 0, 24 * Math.sin(a)),
      leftLowerLeg: quat(1, 0, 0, 30 * Math.max(0, Math.sin(a + 1.2))), rightLowerLeg: quat(1, 0, 0, 30 * Math.max(0, Math.sin(a + 1.2 + Math.PI))),
      leftUpperArm: quat(1, 0, 0, 18 * Math.sin(a)), rightUpperArm: quat(1, 0, 0, -18 * Math.sin(a)),
      spine: quat(0, 1, 0, 4 * Math.sin(a)), head: quat(0, 1, 0, -3 * Math.sin(a)) } }));
  // wave: the right arm raised out to the side, the forearm swinging
  out.wave = make(1.2, a => ({ rot: { rightUpperArm: quat(0, 0, 1, -130), rightLowerArm: quat(0, 0, 1, -25 + 22 * Math.sin(a * 2)), head: quat(0, 0, 1, 5 * Math.sin(a)) } }));
  // idle: breathing and a slow look around
  out.idle = make(3.0, a => ({ hipsY: Math.sin(a) * H * 0.004, rot: { chest: quat(1, 0, 0, 2 * Math.sin(a)), head: quat(0, 1, 0, 8 * Math.sin(a)), leftUpperArm: quat(0, 0, 1, 3 * Math.sin(a)), rightUpperArm: quat(0, 0, 1, -3 * Math.sin(a)) } }));
  return out;
}

// ── posing (CPU skinning, for checks and for our own renderer) ──────────────────────────────────────────────────
const qmul = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
const qrot = (q, v) => { const u = [q[0], q[1], q[2]], s = q[3], d = u[0] * v[0] + u[1] * v[1] + u[2] * v[2], c = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], uu = u[0] ** 2 + u[1] ** 2 + u[2] ** 2; return [0, 1, 2].map(i => 2 * d * u[i] + (s * s - uu) * v[i] + 2 * s * c[i]); };

/** Pure: the world rotation and position of every joint for local rotations `rot` and a hips lift. */
export function poseJoints(skeleton, rot = {}, hipsY = 0) {
  const J = skeleton.joints, out = {};
  for (const b of BONES) {
    const p = PARENT[b], local = rot[b] || [0, 0, 0, 1];
    if (!p) { out[b] = { q: local, pos: [J[b][0], J[b][1] + hipsY, J[b][2]] }; continue; }
    const P = out[p], off = [J[b][0] - J[p][0], J[b][1] - J[p][1], J[b][2] - J[p][2]], r = qrot(P.q, off);
    out[b] = { q: qmul(P.q, local), pos: [P.pos[0] + r[0], P.pos[1] + r[1], P.pos[2] + r[2]] };
  }
  return out;
}

/** Pure: skinned positions (linear blend) for a pose. */
export function skinPositions(positions, skeleton, skin, pose) {
  const J = skeleton.joints, n = positions.length / 3, out = new Float32Array(positions.length);
  for (let v = 0; v < n; v++) {
    const p = [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]]; let x = 0, y = 0, z = 0;
    for (let k = 0; k < 4; k++) {
      const w = skin.weights[v * 4 + k]; if (!w) continue;
      const b = DEFORM[skin.joints[v * 4 + k]], P = pose[b], rest = J[b], r = qrot(P.q, [p[0] - rest[0], p[1] - rest[1], p[2] - rest[2]]);
      x += w * (P.pos[0] + r[0]); y += w * (P.pos[1] + r[1]); z += w * (P.pos[2] + r[2]);
    }
    out[v * 3] = x; out[v * 3 + 1] = y; out[v * 3 + 2] = z;
  }
  return out;
}

/** Pure: how much the worst triangle stretched in a pose (longest edge now / at rest), over the 99.5th percentile. */
export function stretch(positions, posed, indices) {
  const r = [];
  for (let t = 0; t < indices.length; t += 3) {
    let a = 0, b = 0;
    for (let e = 0; e < 3; e++) { const u = indices[t + e] * 3, w = indices[t + (e + 1) % 3] * 3; a = Math.max(a, Math.hypot(positions[u] - positions[w], positions[u + 1] - positions[w + 1], positions[u + 2] - positions[w + 2])); b = Math.max(b, Math.hypot(posed[u] - posed[w], posed[u + 1] - posed[w + 1], posed[u + 2] - posed[w + 2])); }
    if (a > 1e-9) r.push(b / a);
  }
  r.sort((x, y) => x - y);
  return { p995: +r[Math.floor(r.length * 0.995)].toFixed(2), max: +r[r.length - 1].toFixed(2) };
}

// ── glTF ──────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Pure: a rigged .glb — the mesh (positions, colours), a skin over the deforming bones (nodes in a hierarchy with
 * local translations), inverse bind matrices for the rest pose, and one animation per clip (rotations, hips lift).
 */
export function buildRiggedGlb(mesh, skeleton, skin, clips) {
  const J = skeleton.joints, chunks = [], views = [], accessors = [];
  let offset = 0;
  const add = (typed, target, accessor) => {
    const buf = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength), pad = (4 - (buf.length % 4)) % 4;
    views.push({ buffer: 0, byteOffset: offset, byteLength: buf.length, ...(target ? { target } : {}) });
    chunks.push(buf, Buffer.alloc(pad)); offset += buf.length + pad;
    accessors.push({ bufferView: views.length - 1, ...accessor }); return accessors.length - 1;
  };
  const pmin = [Infinity, Infinity, Infinity], pmax = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.positions.length; i += 3) for (let k = 0; k < 3; k++) { pmin[k] = Math.min(pmin[k], mesh.positions[i + k]); pmax[k] = Math.max(pmax[k], mesh.positions[i + k]); }
  const n = mesh.positions.length / 3;
  const aPos = add(mesh.positions, 34962, { componentType: 5126, count: n, type: 'VEC3', min: pmin, max: pmax });
  const aIdx = add(mesh.indices, 34963, { componentType: 5125, count: mesh.indices.length, type: 'SCALAR' });
  const aCol = mesh.colors ? add(mesh.colors, 34962, { componentType: 5121, normalized: true, count: n, type: 'VEC4' }) : null;
  const j16 = Uint16Array.from(skin.joints);
  const aJ = add(j16, 34962, { componentType: 5123, count: n, type: 'VEC4' }), aW = add(skin.weights, 34962, { componentType: 5126, count: n, type: 'VEC4' });
  // nodes: 0 = the mesh, then one per bone (BONES order) with its translation relative to its parent
  const nodeOf = b => 1 + BONES.indexOf(b);
  const nodes = [{ mesh: 0, skin: 0, name: 'character' }];
  for (const b of BONES) { const p = PARENT[b], t = p ? [J[b][0] - J[p][0], J[b][1] - J[p][1], J[b][2] - J[p][2]] : J[b]; nodes.push({ name: b, translation: t, children: BONES.filter(c => PARENT[c] === b).map(nodeOf) }); }
  // inverse bind matrices: the rest pose has no rotation, so each is a translation by minus the joint's position (column-major)
  const ibm = new Float32Array(DEFORM.length * 16);
  DEFORM.forEach((b, i) => { ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -J[b][0], -J[b][1], -J[b][2], 1], i * 16); });
  const aIbm = add(ibm, null, { componentType: 5126, count: DEFORM.length, type: 'MAT4' });
  const anims = Object.entries(clips).map(([name, c]) => {
    const tArr = Float32Array.from(c.times), aT = add(tArr, null, { componentType: 5126, count: tArr.length, type: 'SCALAR', min: [tArr[0]], max: [tArr[tArr.length - 1]] });
    const samplers = [], channels = [];
    for (const [b, qs] of Object.entries(c.rotations)) { const a = add(Float32Array.from(qs.flat()), null, { componentType: 5126, count: qs.length, type: 'VEC4' }); samplers.push({ input: aT, output: a, interpolation: 'LINEAR' }); channels.push({ sampler: samplers.length - 1, target: { node: nodeOf(b), path: 'rotation' } }); }
    if (c.hipsY?.some(y => y)) { const a = add(Float32Array.from(c.hipsY.flatMap(dy => [J.hips[0], J.hips[1] + dy, J.hips[2]])), null, { componentType: 5126, count: c.hipsY.length, type: 'VEC3' }); samplers.push({ input: aT, output: a, interpolation: 'LINEAR' }); channels.push({ sampler: samplers.length - 1, target: { node: nodeOf('hips'), path: 'translation' } }); }
    return { name, samplers, channels };
  });
  const json = { asset: { version: '2.0', generator: 'chandra rig' }, scene: 0, scenes: [{ nodes: [0, nodeOf('hips')] }], nodes,
    meshes: [{ primitives: [{ attributes: { POSITION: aPos, JOINTS_0: aJ, WEIGHTS_0: aW, ...(aCol != null ? { COLOR_0: aCol } : {}) }, indices: aIdx, mode: 4 }] }],
    skins: [{ joints: DEFORM.map(nodeOf), inverseBindMatrices: aIbm, skeleton: nodeOf('hips') }],
    animations: anims, buffers: [{ byteLength: offset }], bufferViews: views, accessors };
  const pad = (b, f) => (b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4), f)]) : b);
  const jb = pad(Buffer.from(JSON.stringify(json)), 0x20), bb = Buffer.concat(chunks);
  const head = Buffer.alloc(12); head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + jb.length + 8 + bb.length, 8);
  const ch = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32LE(body.length, 0); h.writeUInt32LE(type, 4); return Buffer.concat([h, body]); };
  return Buffer.concat([head, ch(0x4e4f534a, jb), ch(0x004e4942, bb)]);
}

// ── retargeting: our clips onto any rigged .glb with a two-legged skeleton (e.g. UniRig's, which has no motion) ──────
const m4mul = (a, b) => { const o = new Float64Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]; return o; };
function m4inv(m) {
  const a = Array.from(m), inv = new Float64Array(16);
  inv[0] = a[5] * a[10] * a[15] - a[5] * a[11] * a[14] - a[9] * a[6] * a[15] + a[9] * a[7] * a[14] + a[13] * a[6] * a[11] - a[13] * a[7] * a[10];
  inv[4] = -a[4] * a[10] * a[15] + a[4] * a[11] * a[14] + a[8] * a[6] * a[15] - a[8] * a[7] * a[14] - a[12] * a[6] * a[11] + a[12] * a[7] * a[10];
  inv[8] = a[4] * a[9] * a[15] - a[4] * a[11] * a[13] - a[8] * a[5] * a[15] + a[8] * a[7] * a[13] + a[12] * a[5] * a[11] - a[12] * a[7] * a[9];
  inv[12] = -a[4] * a[9] * a[14] + a[4] * a[10] * a[13] + a[8] * a[5] * a[14] - a[8] * a[6] * a[13] - a[12] * a[5] * a[10] + a[12] * a[6] * a[9];
  inv[1] = -a[1] * a[10] * a[15] + a[1] * a[11] * a[14] + a[9] * a[2] * a[15] - a[9] * a[3] * a[14] - a[13] * a[2] * a[11] + a[13] * a[3] * a[10];
  inv[5] = a[0] * a[10] * a[15] - a[0] * a[11] * a[14] - a[8] * a[2] * a[15] + a[8] * a[3] * a[14] + a[12] * a[2] * a[11] - a[12] * a[3] * a[10];
  inv[9] = -a[0] * a[9] * a[15] + a[0] * a[11] * a[13] + a[8] * a[1] * a[15] - a[8] * a[3] * a[13] - a[12] * a[1] * a[11] + a[12] * a[3] * a[9];
  inv[13] = a[0] * a[9] * a[14] - a[0] * a[10] * a[13] - a[8] * a[1] * a[14] + a[8] * a[2] * a[13] + a[12] * a[1] * a[10] - a[12] * a[2] * a[9];
  inv[2] = a[1] * a[6] * a[15] - a[1] * a[7] * a[14] - a[5] * a[2] * a[15] + a[5] * a[3] * a[14] + a[13] * a[2] * a[7] - a[13] * a[3] * a[6];
  inv[6] = -a[0] * a[6] * a[15] + a[0] * a[7] * a[14] + a[4] * a[2] * a[15] - a[4] * a[3] * a[14] - a[12] * a[2] * a[7] + a[12] * a[3] * a[6];
  inv[10] = a[0] * a[5] * a[15] - a[0] * a[7] * a[13] - a[4] * a[1] * a[15] + a[4] * a[3] * a[13] + a[12] * a[1] * a[7] - a[12] * a[3] * a[5];
  inv[14] = -a[0] * a[5] * a[14] + a[0] * a[6] * a[13] + a[4] * a[1] * a[14] - a[4] * a[2] * a[13] - a[12] * a[1] * a[6] + a[12] * a[2] * a[5];
  inv[3] = -a[1] * a[6] * a[11] + a[1] * a[7] * a[10] + a[5] * a[2] * a[11] - a[5] * a[3] * a[10] - a[9] * a[2] * a[7] + a[9] * a[3] * a[6];
  inv[7] = a[0] * a[6] * a[11] - a[0] * a[7] * a[10] - a[4] * a[2] * a[11] + a[4] * a[3] * a[10] + a[8] * a[2] * a[7] - a[8] * a[3] * a[6];
  inv[11] = -a[0] * a[5] * a[11] + a[0] * a[7] * a[9] + a[4] * a[1] * a[11] - a[4] * a[3] * a[9] - a[8] * a[1] * a[7] + a[8] * a[3] * a[5];
  inv[15] = a[0] * a[5] * a[10] - a[0] * a[6] * a[9] - a[4] * a[1] * a[10] + a[4] * a[2] * a[9] + a[8] * a[1] * a[6] - a[8] * a[2] * a[5];
  const det = a[0] * inv[0] + a[1] * inv[4] + a[2] * inv[8] + a[3] * inv[12];
  return inv.map(x => x / det);
}
const nodeMatrix = n => { if (n.matrix) return Float64Array.from(n.matrix); const [x, y, z, w] = n.rotation || [0, 0, 0, 1], t = n.translation || [0, 0, 0], s = n.scale || [1, 1, 1];
  return Float64Array.from([(1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0, 2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0, 2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0, t[0], t[1], t[2], 1]); };
function rotOf(m) { // unit quaternion of a matrix's rotation (scale removed)
  const sx = Math.hypot(m[0], m[1], m[2]), sy = Math.hypot(m[4], m[5], m[6]), sz = Math.hypot(m[8], m[9], m[10]);
  const a = [m[0] / sx, m[1] / sx, m[2] / sx, m[4] / sy, m[5] / sy, m[6] / sy, m[8] / sz, m[9] / sz, m[10] / sz], t = a[0] + a[4] + a[8];
  let q; if (t > 0) { const s = Math.sqrt(t + 1) * 2; q = [(a[5] - a[7]) / s, (a[6] - a[2]) / s, (a[1] - a[3]) / s, s / 4]; }
  else if (a[0] > a[4] && a[0] > a[8]) { const s = Math.sqrt(1 + a[0] - a[4] - a[8]) * 2; q = [s / 4, (a[3] + a[1]) / s, (a[6] + a[2]) / s, (a[5] - a[7]) / s]; }
  else if (a[4] > a[8]) { const s = Math.sqrt(1 + a[4] - a[0] - a[8]) * 2; q = [(a[3] + a[1]) / s, s / 4, (a[7] + a[5]) / s, (a[6] - a[2]) / s]; }
  else { const s = Math.sqrt(1 + a[8] - a[0] - a[4]) * 2; q = [(a[6] + a[2]) / s, (a[7] + a[5]) / s, s / 4, (a[1] - a[3]) / s]; }
  const l = Math.hypot(...q); return q.map(x => x / l);
}
const qinv = q => [-q[0], -q[1], -q[2], q[3]];

/** Pure: the JSON and binary chunk of a .glb, and a way to read an accessor. */
export function readGlbChunks(buf) {
  const jl = buf.readUInt32LE(12), json = JSON.parse(buf.subarray(20, 20 + jl).toString('utf8'));
  const binStart = 20 + jl + 8, binLen = buf.readUInt32LE(20 + jl), bin = buf.subarray(binStart, binStart + binLen);
  const T = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array }, PER = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
  const read = i => { const a = json.accessors[i], v = json.bufferViews[a.bufferView], C = T[a.componentType], n = a.count * PER[a.type], off = (v.byteOffset || 0) + (a.byteOffset || 0);
    return new C(bin.buffer.slice(bin.byteOffset + off, bin.byteOffset + off + n * C.BYTES_PER_ELEMENT)); };
  return { json, bin, read };
}

/**
 * Pure: our biped bones on another skeleton, by structure (not by nearest position — a misplaced shoulder would map
 * the upper arm onto the elbow): a hand/foot = the skin joint nearest our hand/foot, its parent and grandparent the
 * lower and upper limb; chest = where the two arm chains meet; hips = the skeleton's root; spine = halfway between;
 * neck and head = the next two joints from the chest toward the highest joint. Joint positions come from the inverse
 * bind matrices (the mesh's own space, where our skeleton was found). → { map: {ourBone: node}, notes } or throws.
 */
export function mapBiped(json, ibm, anatomy) {
  const skin = json.skins[0], joints = skin.joints, parent = {};
  json.nodes.forEach((n, i) => (n.children || []).forEach(c => { parent[c] = i; }));
  const bind = Object.fromEntries(joints.map((n, k) => [n, m4inv(ibm.subarray(k * 16, k * 16 + 16))]));
  const pos = n => [bind[n][12], bind[n][13], bind[n][14]], isJoint = new Set(joints);
  const up = n => { const c = []; for (let p = n; p !== undefined && isJoint.has(p); p = parent[p]) c.push(p); return c; };
  const nearest = (p, exclude = new Set()) => joints.filter(n => !exclude.has(n)).reduce((b, n) => { const q = pos(n), d = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]); return d < b.d ? { n, d } : b; }, { n: -1, d: Infinity }).n;
  const J = anatomy.joints, map = {}, used = new Set(), ENDS = [['leftHand', 'leftLowerArm', 'leftUpperArm'], ['rightHand', 'rightLowerArm', 'rightUpperArm'], ['leftFoot', 'leftLowerLeg', 'leftUpperLeg'], ['rightFoot', 'rightLowerLeg', 'rightUpperLeg']];
  const kids = n => (json.nodes[n].children || []).filter(c => isJoint.has(c)), below = n => { const out = new Set([n]); for (const c of kids(n)) for (const d of below(c)) out.add(d); return out; };
  const raw = Object.fromEntries(ENDS.map(([e]) => [e, nearest(J[e])]));
  // a hand with fingers: the nearest joint may be a finger; the hand is where the fingers branch, below the spine
  const endOf = e => { let h = raw[e]; for (const p of up(raw[e]).slice(1)) { const sub = below(p); if (ENDS.some(([o]) => o !== e && sub.has(raw[o]))) break; if (kids(p).length >= 2) h = p; } return h; };
  for (const [hand, lower, upper] of ENDS) {
    const h = endOf(hand), chain = up(h);
    if (chain.length < 4) throw Object.assign(new Error(`the ${hand.replace(/([A-Z])/g, ' $1').toLowerCase()} has too short a chain to the body (${chain.length} joints)`), { code: 'not_biped' });
    [map[hand], map[lower], map[upper]] = chain; chain.slice(0, 3).forEach(n => used.add(n));
  }
  const L = up(map.leftUpperArm), R = new Set(up(map.rightUpperArm)), chest = L.find(n => R.has(n));
  const root = up(map.leftUpperLeg).pop();
  if (chest === undefined || root === undefined) throw Object.assign(new Error('the arms do not meet on one spine'), { code: 'not_biped' });
  map.chest = chest; map.hips = root;
  const spineChain = up(chest).reverse();                       // root … chest
  map.spine = spineChain[Math.floor((spineChain.length - 1) / 2)] ?? chest;
  if (map.spine === map.hips || map.spine === map.chest) delete map.spine;
  const top = joints.reduce((b, n) => (pos(n)[1] > pos(b)[1] ? n : b), joints[0]), headChain = up(top).reverse(), at = headChain.indexOf(chest);
  if (at >= 0 && headChain.length > at + 1) { map.neck = headChain[at + 1]; if (headChain.length > at + 2) map.head = headChain[at + 2]; else { map.head = map.neck; delete map.neck; } }
  const notes = [];
  if (map.head === undefined) notes.push('no joint above the chest: the head does not move');
  return { map, bind, notes };
}

/**
 * Pure: our clips as animation channels on another skeleton. Each of our rotations is about axes of the model's space
 * at the joint; on the target bone it becomes local' = local · B⁻¹ q B (B = that bone's rest rotation in the mesh's
 * space, from its inverse bind matrix), so chains compose as they do on our rig. The hips lift is turned into the
 * root's parent frame. → [{name, channels: [{node, path, times, values}]}].
 */
export function retargetClips(json, ibm, anatomy, clips) {
  const { map, bind, notes } = mapBiped(json, ibm, anatomy), out = [];
  for (const [name, C] of Object.entries(clips)) {
    const channels = [];
    for (const [bone, qs] of Object.entries(C.rotations)) {
      const node = map[bone]; if (node === undefined) continue;
      const B = rotOf(bind[node]), local = json.nodes[node].rotation || (json.nodes[node].matrix ? rotOf(json.nodes[node].matrix) : [0, 0, 0, 1]);
      channels.push({ node, path: 'rotation', times: Float32Array.from(C.times), values: Float32Array.from(qs.flatMap(q => qmul(local, qmul(qinv(B), qmul(q, B))))) });
    }
    if (C.hipsY?.some(y => y) && map.hips !== undefined) {
      const n = json.nodes[map.hips], t = n.translation || [0, 0, 0];
      // the root's parent frame in mesh space: B_parent = B_root · local⁻¹
      const Bp = m4mul(bind[map.hips], m4inv(nodeMatrix(n))), inv = m4inv(Bp);
      const d = dy => [inv[4] * dy, inv[5] * dy, inv[6] * dy];
      channels.push({ node: map.hips, path: 'translation', times: Float32Array.from(C.times), values: Float32Array.from(C.hipsY.flatMap(dy => { const v = d(dy); return [t[0] + v[0], t[1] + v[1], t[2] + v[2]]; })) });
    }
    out.push({ name, channels });
  }
  return { animations: out, map, notes };
}

/** Pure: the same .glb with animations appended (their data added to the end of the binary chunk). */
export function addAnimations(buf, animations) {
  const { json, bin } = readGlbChunks(buf), extra = [];
  let off = bin.length + ((4 - (bin.length % 4)) % 4);
  const pad0 = Buffer.alloc(off - bin.length);
  const add = (arr, accessor) => { const b = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength); json.bufferViews.push({ buffer: 0, byteOffset: off, byteLength: b.length }); extra.push(b); const p = (4 - (b.length % 4)) % 4; if (p) extra.push(Buffer.alloc(p)); off += b.length + p; json.accessors.push({ bufferView: json.bufferViews.length - 1, componentType: 5126, ...accessor }); return json.accessors.length - 1; };
  json.animations = json.animations || [];
  for (const a of animations) {
    const samplers = [], channels = [];
    for (const c of a.channels) {
      const ti = add(c.times, { count: c.times.length, type: 'SCALAR', min: [c.times[0]], max: [c.times[c.times.length - 1]] });
      const per = c.path === 'rotation' ? 4 : 3, vi = add(c.values, { count: c.values.length / per, type: per === 4 ? 'VEC4' : 'VEC3' });
      samplers.push({ input: ti, output: vi, interpolation: 'LINEAR' }); channels.push({ sampler: samplers.length - 1, target: { node: c.node, path: c.path } });
    }
    json.animations.push({ name: a.name, samplers, channels });
  }
  const nb = Buffer.concat([bin, pad0, ...extra]); json.buffers[0].byteLength = nb.length;
  const jb0 = Buffer.from(JSON.stringify(json)), jb = jb0.length % 4 ? Buffer.concat([jb0, Buffer.alloc(4 - (jb0.length % 4), 0x20)]) : jb0;
  const head = Buffer.alloc(12); head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + jb.length + 8 + nb.length, 8);
  const ch = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32LE(body.length, 0); h.writeUInt32LE(type, 4); return Buffer.concat([h, body]); };
  return Buffer.concat([head, ch(0x4e4f534a, jb), ch(0x004e4942, nb)]);
}
