/**
 * A picture as ground, from what it shows rather than how bright it is: every pixel is placed where the camera saw it.
 *
 * Input: the picture's colours, a relative depth per pixel (Depth Anything V2: 0 far … 1 near, inverse depth, no
 * fixed scale) and the sky mask. Each land pixel is put back into the scene — sideways and up by its position in the
 * frame, outward by its depth — and the scene is laid on a top-down grid: the highest point that lands in a cell is
 * its height, the picture's colour there its ground. The camera stands at the bottom middle, looking up the map.
 * Cells nothing lands in (behind a tree, beyond the frame's sides) are filled from their neighbours. Pure.
 */
import { fillHole } from './looks/layers.js';

export const NEAR_FAR = 0.06;          // relative depth 1 → distance 1, relative depth 0 → distance 1 / NEAR_FAR
export const HFOV_DEG = 60;            // an ordinary photograph or painting
export const RELIEF_EXAGGERATION = 1.0;
export const MAX_PICTURE_ELEVATION = 0.9;   // a forest's trees are tall for its depth: at the renderer's 2 the first view was a wall
export const FAR_CUT = 0.03;

/** Relative inverse depth (0 far … 1 near) → distance (1 near … 1/NEAR_FAR far). Pure. */
export const distanceOf = d => 1 / (Math.min(1, Math.max(0, d)) * (1 - NEAR_FAR) + NEAR_FAR);

const quantile = (arr, q) => { const s = Float64Array.from(arr).sort(); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };

/**
 * The sky by depth: everything reachable from the top edge whose depth stays within `margin` of the depth range from the farthest value
 * in the picture. The colour test (skyLike) misses a sky that is not drawn blue — the woodblock lighthouse's sky is
 * black and cream stripes, and its clouds stood as walls — but the depth model still puts it at the back. Pure.
 */
export function depthSkyMask(depth, w, h, { margin = 0.1 } = {}) {
  const far = quantile(depth, 0.02), thr = far + margin * (quantile(depth, 0.98) - far), sky = new Uint8Array(w * h), stack = [];
  for (let x = 0; x < w; x++) if (depth[x] <= thr) { sky[x] = 1; stack.push(x); }
  while (stack.length) {
    const i = stack.pop(), x = i % w, y = (i / w) | 0;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) {
      if (j >= 0 && !sky[j] && depth[j] <= thr) { sky[j] = 1; stack.push(j); }
    }
  }
  return sky;
}

export const EDGE_SPREAD = 0.12;     // a 3×3 window whose depth spans more than this sits on an edge

/**
 * Pixels on a depth edge ("flying pixels"): the model blends a thing with what is behind it, so an edge pixel gets a
 * distance between the two — the lighthouse's spire and lantern edges were placed halfway to the horizon, high in
 * the frame, and drew a tall streak across the map. Left out; the cells around fill in. Pure.
 */
export function depthEdges(depth, w, h, { spread = EDGE_SPREAD } = {}) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let lo = 1, hi = 0;
    for (let k = -1; k <= 1; k++) for (let q = -1; q <= 1; q++) { const yy = y + k, xx = x + q; if (yy < 0 || yy >= h || xx < 0 || xx >= w) continue; const v = depth[yy * w + xx]; if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi - lo > spread) out[y * w + x] = 1;
  }
  return out;
}

export const UPRIGHT_STEP = 0.004;   // a row up that recedes by less than this share of its distance is standing up
export const UPRIGHT_JUMP = 0.03;    // …and one that comes nearer by more than this in one row is a new thing in front

/**
 * Distance per pixel, with upright things standing up. Going up a column, ground recedes (each row is farther than the
 * one below by at least ~1/(rows to the horizon)); an upright surface — a tower, a trunk, a wall — keeps its distance.
 * The model's depth drifts slightly up such a surface, and 1/depth turns that drift into a long smear away from the
 * camera (the woodblock lighthouse became a ridge from the camera to the horizon). So a run of rows that does not
 * recede takes the distance of the row where it meets the ground. Depth is first smoothed over 5 rows. Pure.
 */
export function uprightDistances(depth, w, h, { step = UPRIGHT_STEP } = {}) {
  const Z = new Float32Array(w * h);
  for (let x = 0; x < w; x++) {
    const col = new Float32Array(h);
    for (let y = 0; y < h; y++) { let s = 0, n = 0; for (let k = -2; k <= 2; k++) { const yy = y + k; if (yy >= 0 && yy < h) { s += depth[yy * w + x]; n++; } } col[y] = distanceOf(s / n); }
    let base = col[h - 1];
    Z[(h - 1) * w + x] = base;
    for (let y = h - 2; y >= 0; y--) {
      const below = col[y + 1], here = col[y];
      // receding (ground, or a farther thing seen over this one): a new base. A sudden jump nearer: a thing in front
      // starts here. A slow drift either way is the model's error along one upright surface (the lighthouse's top read
      // 20 % nearer than its middle, one row at a time): the row stays on its base
      if (here > below * (1 + step) || here < below * (1 - UPRIGHT_JUMP)) base = here;
      Z[y * w + x] = base;
    }
  }
  return Z;
}

/**
 * rgb: w·h·3 bytes; depth: Float32Array w·h (1 = near); sky: 0/1 per pixel or null (joined with the sky by depth).
 * Returns { size, heights (Buffer), colours (Buffer), elevation, start, coverage, kept } or null when too little of
 * the picture is land to place (under 5 %).
 */
export function depthToTerrain(rgb, depth, w, h, { size = 256, sky: skyIn = null, hfovDeg = HFOV_DEG } = {}) {
  let sky = skyIn;
  const f = (w / 2) / Math.tan((hfovDeg * Math.PI / 180) / 2);
  const deepSky = depthSkyMask(depth, w, h);
  sky = sky ? sky.map((v, i) => v | deepSky[i]) : deepSky;
  const Zat = uprightDistances(depth, w, h), edge = depthEdges(depth, w, h);
  const pts = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    // sky, and the far end of the depth range: a relative depth this small has no usable distance left
    if (sky?.[i] || depth[i] < FAR_CUT || edge[i]) continue;
    const Z = Zat[i];
    pts.push({ X: ((x - w / 2) / f) * Z, Y: ((h / 2 - y) / f) * Z, Z, i });
  }
  if (pts.length < w * h * 0.05) return null;
  // the area worth mapping: depth and width up to the 97th percentile (a few stray far pixels must not shrink the rest)
  const zs = pts.map(p => p.Z), xs = pts.map(p => Math.abs(p.X));
  const zNear = quantile(zs, 0.01), zFar = quantile(zs, 0.97), xMax = quantile(xs, 0.97);
  const span = Math.max(zFar - zNear, 2 * xMax, 1e-6) * 1.04;
  // height above the local ground, not above the camera: per distance band the lowest points seen there are the ground.
  // A relative depth squashes the far distance, so far ground keeps its frame position but loses distance and, measured
  // from the camera, stands up as a wall at the back of the map (seen on the first synthetic scene)
  const BANDS = 32, band = Z => Math.min(BANDS - 1, Math.max(0, Math.floor(((Z - zNear) / Math.max(1e-6, zFar - zNear)) * BANDS)));
  const inBand = Array.from({ length: BANDS }, () => []);
  for (const p of pts) if (p.Z <= zFar * 1.02) inBand[band(p.Z)].push(p.Y);
  const base = inBand.map(ys => (ys.length >= 3 ? quantile(ys, 0.05) : null));
  for (let k = 0; k < BANDS; k++) if (base[k] == null) {      // an empty band takes the nearest bands around it
    let a = k - 1; while (a >= 0 && base[a] == null) a--; let b = k + 1; while (b < BANDS && base[b] == null) b++;
    base[k] = a >= 0 && b < BANDS ? base[a] + (base[b] - base[a]) * (k - a) / (b - a) : a >= 0 ? base[a] : b < BANDS ? base[b] : 0;
  }
  const smooth = base.map((_, k) => { let s = 0, n = 0; for (let q = k - 2; q <= k + 2; q++) if (q >= 0 && q < BANDS) { s += base[q]; n++; } return s / n; });
  for (const p of pts) p.Y -= smooth[band(p.Z)];
  const N = size, best = new Float32Array(N * N).fill(-Infinity), col = new Uint8Array(N * N * 3);
  let kept = 0;
  for (const p of pts) {
    if (p.Z > zFar * 1.02) continue;
    const gx = Math.floor((p.X / span + 0.5) * N), gz = Math.floor((1 - (p.Z - zNear) / span) * (N - 1) - 2);
    if (gx < 0 || gx >= N || gz < 0 || gz >= N) continue;
    const c = gz * N + gx;
    kept++;
    if (p.Y > best[c]) { best[c] = p.Y; col[c * 3] = rgb[p.i * 3]; col[c * 3 + 1] = rgb[p.i * 3 + 1]; col[c * 3 + 2] = rgb[p.i * 3 + 2]; }
  }
  const empty = new Uint8Array(N * N);
  let filled = 0;
  for (let c = 0; c < N * N; c++) { if (best[c] === -Infinity) empty[c] = 1; else filled++; }
  const ys = []; for (let c = 0; c < N * N; c++) if (!empty[c]) ys.push(best[c]);
  // the height range is the ground's: a tower over the 99th percentile is clipped to the top, not the yardstick
  const lo = quantile(ys, 0.02), hi = quantile(ys, 0.99);
  const hb = new Uint8Array(N * N * 3);
  for (let c = 0; c < N * N; c++) if (!empty[c]) hb[c * 3] = hb[c * 3 + 1] = hb[c * 3 + 2] = Math.round(Math.min(1, Math.max(0, (best[c] - lo) / Math.max(1e-6, hi - lo))) * 255);
  // cells nothing landed in take their neighbours' height and colour (push-pull), so there are no pits and no holes
  const H = fillHole({ w: N, h: N, d: hb }, empty), C = fillHole({ w: N, h: N, d: col }, empty);
  // far points land sparsely: smooth twice (3×3 box) so the gaps between them are slopes, not spikes
  let hf = Float32Array.from({ length: N * N }, (_, c) => H.d[c * 3]);
  for (let pass = 0; pass < 2; pass++) {
    const o = new Float32Array(N * N);
    for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) { let s2 = 0, n = 0; for (let k = -1; k <= 1; k++) for (let q = -1; q <= 1; q++) { const zz = z + k, xx = x + q; if (zz >= 0 && zz < N && xx >= 0 && xx < N) { s2 += hf[zz * N + xx]; n++; } } o[z * N + x] = s2 / n; }
    hf = o;
  }
  let hmax = 1; for (const v of hf) if (v > hmax) hmax = v;
  const heights = Buffer.alloc(N * N); for (let c = 0; c < N * N; c++) heights[c] = Math.round((hf[c] / hmax) * 255);
  // the renderer draws the top of the height range at 0.13 × elevation of the map's width; the scene's true relief is
  // (hi − lo) / span of it, drawn RELIEF_EXAGGERATION times taller
  const elevation = +Math.min(MAX_PICTURE_ELEVATION, Math.max(0.3, ((hi - lo) / span) * RELIEF_EXAGGERATION / 0.13)).toFixed(2);
  let skyN = 0; for (const v of sky) skyN += v;
  return { size: N, heights, colours: Buffer.from(C.d), skyShare: +(skyN / (w * h)).toFixed(3), elevation, start: { x: 0, z: 0.85 }, coverage: +(filled / (N * N)).toFixed(3), kept };
}
