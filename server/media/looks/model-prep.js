/**
 * A generated 3-D model made usable elsewhere (pure — no files, no model): the floor sheet the source picture's shadow
 * became is cut away, colour from the source picture is baked into every vertex, and a light version is made for games
 * and walkable worlds. Each step is measured: what was cut, how much of the figure each light version keeps.
 *
 * Meshes: { positions: Float32Array xyz, indices: Uint32Array, colors?: Uint8Array rgba }. glTF is y-up.
 */
import { renderMesh, normalize } from './mesh3d.js';

/** Bounds of the positions. */
export function bounds(p) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { if (p[i + k] < min[k]) min[k] = p[i + k]; if (p[i + k] > max[k]) max[k] = p[i + k]; }
  return { min, max, size: [0, 1, 2].map(k => max[k] - min[k]) };
}

/** Keep only the vertices the triangles use; colours follow. */
export function compact(mesh) {
  const map = new Int32Array(mesh.positions.length / 3).fill(-1); let n = 0;
  for (const v of mesh.indices) if (map[v] < 0) map[v] = n++;
  const positions = new Float32Array(n * 3), colors = mesh.colors ? new Uint8Array(n * 4) : null, indices = new Uint32Array(mesh.indices.length);
  for (let v = 0; v < map.length; v++) if (map[v] >= 0) { positions.set(mesh.positions.subarray(v * 3, v * 3 + 3), map[v] * 3); if (colors) colors.set(mesh.colors.subarray(v * 4, v * 4 + 4), map[v] * 4); }
  for (let i = 0; i < indices.length; i++) indices[i] = map[mesh.indices[i]];
  return { positions, indices, ...(colors ? { colors } : {}) };
}

/** Connected pieces (by shared vertices): triangle → piece id, and piece sizes. Union-find over vertices. */
export function pieces(mesh) {
  const nv = mesh.positions.length / 3, parent = new Int32Array(nv).map((_, i) => i);
  const find = a => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const ix = mesh.indices;
  for (let t = 0; t < ix.length; t += 3) { const a = find(ix[t]), b = find(ix[t + 1]), c = find(ix[t + 2]); parent[b] = a; parent[c] = a; }
  const of = new Int32Array(ix.length / 3), size = new Map();
  for (let t = 0; t < of.length; t++) { const r = find(ix[t * 3]); of[t] = r; size.set(r, (size.get(r) || 0) + 1); }
  return { of, size };
}

/**
 * Cut away a floor sheet: seen from above on a grid, a cell where nothing rises above `thickness` × height from the
 * lowest point holds only floor (a shadow the picture showed under the figure); feet stand in cells that do rise.
 * Triangles lying wholly in such cells and that low go, then pieces left smaller than `minPiece` of the triangles.
 * → { mesh, removedTriangles, sheetShare (of the ground footprint), pieces dropped }.
 */
export function removeFloorSheet(mesh, { thickness = 0.035, near = 0.06, grid = 128, minPiece = 0.004 } = {}) {
  const p = mesh.positions, B = bounds(p), H = B.size[1], low = B.min[1] + H * near;
  const gx = x => Math.min(grid - 1, Math.max(0, Math.floor((x - B.min[0]) / Math.max(1e-9, B.size[0]) * grid)));
  const gz = z => Math.min(grid - 1, Math.max(0, Math.floor((z - B.min[2]) / Math.max(1e-9, B.size[2]) * grid)));
  // floor is a THIN layer at the bottom WITH A GAP ABOVE IT: per cell, which 1 %-of-height bands near the bottom hold
  // geometry. A shoe rises without a break from its sole; the sheet under the robot's body has the body far above it
  // but nothing just above the sheet (a "how thick is the cell" rule kept that part and left a line under the feet).
  // The sheet's edges curl up a little, so the layer may reach `thickness`; the gap is checked up to 2 × thickness.
  const BANDS = 16, band = H * 0.01, layer = Math.max(1, Math.round(thickness / 0.01)), gapTo = Math.min(BANDS, layer * 2 + 1);
  // by TRIANGLES, not vertices: every band a triangle spans, over every cell its footprint covers — on a curved
  // surface the next vertex up often lands in another cell, which read as a false gap and cut a sphere's underside
  const occ = new Uint16Array(grid * grid), ix0 = mesh.indices, colTop = new Float32Array(grid * grid).fill(-Infinity);
  for (let t = 0; t < ix0.length; t += 3) {
    const a = ix0[t] * 3, b = ix0[t + 1] * 3, c = ix0[t + 2] * 3;
    const yMin = Math.min(p[a + 1], p[b + 1], p[c + 1]), yMax = Math.max(p[a + 1], p[b + 1], p[c + 1]), b0 = Math.floor((yMin - B.min[1]) / band);
    const x0 = gx(Math.min(p[a], p[b], p[c])), x1 = gx(Math.max(p[a], p[b], p[c])), z0 = gz(Math.min(p[a + 2], p[b + 2], p[c + 2])), z1 = gz(Math.max(p[a + 2], p[b + 2], p[c + 2]));
    // the highest surface over each cell, also by triangles: a cell with no vertex in it once read as "nothing above"
    for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) if (yMax > colTop[z * grid + x]) colTop[z * grid + x] = yMax;
    if (b0 >= BANDS) continue;
    const b1 = Math.min(BANDS - 1, Math.floor((Math.max(p[a + 1], p[b + 1], p[c + 1]) - B.min[1]) / band));
    const bits = ((1 << (b1 + 1)) - 1) & ~((1 << b0) - 1);
    for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) occ[z * grid + x] |= bits;
  }
  const gapMask = ((1 << gapTo) - 1) & ~((1 << layer) - 1), layerMask = (1 << layer) - 1;
  // the models are hollow shells, so a shoe's sole also looks like "a thin bottom layer with a gap above" (the gap rule
  // alone cut the robot's soles: 141k triangles). Floor is told apart by where it is: it joins the open floor around
  // the figure. Seeds = cells with nothing at all above the floor layer; flood across floor-like cells (bottom layer,
  // gap above). The sheet under the body is reached through the gap between body and floor; a sole is ringed by the
  // shoe's walls, which rise without a break, so the flood never enters it.
  const floorLike = k => (occ[k] & layerMask) && !(occ[k] & gapMask);
  const sheetCell = new Uint8Array(grid * grid), queue = [];
  for (let k = 0; k < occ.length; k++) if ((occ[k] & layerMask) && colTop[k] <= B.min[1] + H * thickness * 2) { sheetCell[k] = 1; queue.push(k); }
  while (queue.length) {
    const k = queue.pop(), z = Math.floor(k / grid), x = k % grid;
    for (const [dz, dx] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const zz = z + dz, xx = x + dx; if (zz < 0 || zz >= grid || xx < 0 || xx >= grid) continue; const q = zz * grid + xx; if (!sheetCell[q] && floorLike(q)) { sheetCell[q] = 1; queue.push(q); } }
  }
  // everything not floor is solid, and a cell touching solid is a foot's edge: kept
  const tall = new Uint8Array(grid * grid);
  for (let z = 0; z < grid; z++) for (let x = 0; x < grid; x++) { const k = z * grid + x; if (!occ[k] || sheetCell[k]) continue; for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) { const zz = z + dz, xx = x + dx; if (zz >= 0 && zz < grid && xx >= 0 && xx < grid) tall[zz * grid + xx] = 1; } }
  for (let k = 0; k < tall.length; k++) if (!sheetCell[k]) tall[k] = 1;
  const top = occ; // for the ground count below (cells with a bottom layer)
  let ground = 0, sheet = 0;
  for (let k = 0; k < top.length; k++) if (top[k] & layerMask) { ground++; if (!tall[k]) sheet++; }
  const isSheet = v => p[v * 3 + 1] <= low && !tall[gz(p[v * 3 + 2]) * grid + gx(p[v * 3])];
  const ix = mesh.indices, keep = [];
  let removed = 0, droppedTriangles = 0;
  for (let t = 0; t < ix.length; t += 3) { if (isSheet(ix[t]) && isSheet(ix[t + 1]) && isSheet(ix[t + 2])) { removed++; continue; } keep.push(ix[t], ix[t + 1], ix[t + 2]); }
  let out = compact({ ...mesh, indices: Uint32Array.from(keep) });
  // shreds of the sheet left at its border, and other loose bits, are tiny pieces of their own
  const pc = pieces(out), total = out.indices.length / 3, small = new Set([...pc.size].filter(([, n]) => n < total * minPiece).map(([r]) => r));
  // a separate piece that is flat and lies at floor level is floor, whatever its size (one corner of the robot's sheet: 3,516 triangles)
  const span = new Map();
  for (let t = 0; t < pc.of.length; t++) for (let k = 0; k < 3; k++) { const y = out.positions[out.indices[t * 3 + k] * 3 + 1], s = span.get(pc.of[t]) || [Infinity, -Infinity]; s[0] = Math.min(s[0], y); s[1] = Math.max(s[1], y); span.set(pc.of[t], s); }
  const biggest = [...pc.size].sort((a, b) => b[1] - a[1])[0]?.[0];
  for (const [r, [lo, hi]] of span) if (r !== biggest && hi - lo < H * thickness && lo <= low) small.add(r);
  if (small.size) {
    const kept = []; let dropped = 0;
    for (let t = 0; t < pc.of.length; t++) { if (small.has(pc.of[t])) { dropped++; continue; } kept.push(out.indices[t * 3], out.indices[t * 3 + 1], out.indices[t * 3 + 2]); }
    out = compact({ ...out, indices: Uint32Array.from(kept) }); removed += dropped; droppedTriangles = dropped;
  }
  return { mesh: out, removedTriangles: removed, sheetShare: ground ? +(sheet / ground).toFixed(3) : 0, droppedPieces: small.size, droppedTriangles, floorAt: +low.toFixed(4) };
}

/** Positions turned about the vertical axis by `yaw` (radians). */
export function turned(positions, yaw) {
  const c = Math.cos(yaw), s = Math.sin(yaw), out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) { out[i] = positions[i] * c + positions[i + 2] * s; out[i + 1] = positions[i + 1]; out[i + 2] = -positions[i] * s + positions[i + 2] * c; }
  return out;
}

/**
 * Which way the source picture saw the model. Image models often paint a figure turned three-quarters, while the 3-D
 * model is rebuilt facing straight ahead — projecting the picture straight on put the robot's red backpack on its face.
 * The model is turned in 5° steps and its silhouette (box-normalised, seen orthographically) compared with the figure
 * in the picture (pixels clearly unlike the picture's corner colour). → { yaw, iou, straightIou }.
 */
export function facingYaw(img, mesh, { grid = 96, tolerance = 40, range = 90, step = 5, figure = null } = {}) {
  // the figure: a matte when given ({mask 0–255, w, h} — U²-Net keeps a white robot on a white studio, which a colour
  // test against the backdrop loses), else pixels clearly unlike the picture's corner colour
  let fig;
  if (figure?.mask) fig = (x, y) => figure.mask[Math.min(figure.h - 1, Math.floor(y * figure.h / img.h)) * figure.w + Math.min(figure.w - 1, Math.floor(x * figure.w / img.w))] > 127;
  else {
    const k = Math.max(2, Math.round(Math.min(img.w, img.h) * 0.04)), bg = [0, 0, 0]; let n = 0;
    for (const [cx, cy] of [[0, 0], [img.w - k, 0], [0, img.h - k], [img.w - k, img.h - k]]) for (let y = cy; y < cy + k; y++) for (let x = cx; x < cx + k; x++) { const q = (y * img.w + x) * 3; bg[0] += img.d[q]; bg[1] += img.d[q + 1]; bg[2] += img.d[q + 2]; n++; }
    for (let c = 0; c < 3; c++) bg[c] /= n;
    fig = (x, y) => { const q = (y * img.w + x) * 3; return Math.abs(img.d[q] - bg[0]) + Math.abs(img.d[q + 1] - bg[1]) + Math.abs(img.d[q + 2] - bg[2]) > tolerance * 3; };
  }
  let x0 = img.w, x1 = -1, y0 = img.h, y1 = -1;
  for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) if (fig(x, y)) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 <= x0 || y1 <= y0) return { yaw: 0, iou: null, straightIou: null };
  const want = new Uint8Array(grid * grid);
  for (let gy = 0; gy < grid; gy++) for (let gx = 0; gx < grid; gx++) want[gy * grid + gx] = fig(Math.round(x0 + (gx + 0.5) / grid * (x1 - x0)), Math.round(y0 + (gy + 0.5) / grid * (y1 - y0))) ? 1 : 0;
  const iouAt = yaw => {
    const p = turned(mesh.positions, yaw); let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity;
    for (let i = 0; i < p.length; i += 3) { if (p[i] < mnx) mnx = p[i]; if (p[i] > mxx) mxx = p[i]; if (p[i + 1] < mny) mny = p[i + 1]; if (p[i + 1] > mxy) mxy = p[i + 1]; }
    const got = new Uint8Array(grid * grid);
    for (let i = 0; i < p.length; i += 3) got[Math.min(grid - 1, Math.floor((mxy - p[i + 1]) / (mxy - mny) * grid)) * grid + Math.min(grid - 1, Math.floor((p[i] - mnx) / (mxx - mnx) * grid))] = 1;
    let both = 0, either = 0; for (let q = 0; q < got.length; q++) { if (got[q] && want[q]) both++; if (got[q] || want[q]) either++; }
    return either ? both / either : 0;
  };
  let best = { yaw: 0, iou: -1 };
  for (let d = -range; d <= range; d += step) { const v = iouAt((d * Math.PI) / 180); if (v > best.iou) best = { yaw: (d * Math.PI) / 180, iou: v }; }
  return { yaw: best.yaw, degrees: Math.round((best.yaw * 180) / Math.PI), iou: +best.iou.toFixed(3), straightIou: +iouAt(0).toFixed(3), box: { x0, x1, y0, y1 } };
}

/**
 * Which vertices the source picture saw: turned to the angle it was taken from (`seenPositions`), a vertex is seen
 * when it is the front-most surface along its line of sight (within `depth` × the model's size). → Uint8Array 0/1.
 */
export function seenMask(seenPositions, { grid = 192, depth = 0.03, indices = null } = {}) {
  const p = seenPositions, B = bounds(p), D = depth * Math.max(...B.size), n = p.length / 3;
  const gx = x => Math.min(grid - 1, Math.max(0, Math.floor((x - B.min[0]) / Math.max(1e-9, B.size[0]) * grid)));
  const gy = y => Math.min(grid - 1, Math.max(0, Math.floor((y - B.min[1]) / Math.max(1e-9, B.size[1]) * grid)));
  const front = new Float32Array(grid * grid).fill(-Infinity);
  // the front-most surface by TRIANGLES (each over the cells its outline covers): read by vertices, a side wall seen
  // edge-on leaves cells with no vertex of its own, and the back face behind showed through as "seen" (5,128 points
  // on the robot's backpack back, which then coloured it in patches)
  if (indices) {
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3, z = Math.max(p[a + 2], p[b + 2], p[c + 2]);
      const x0 = gx(Math.min(p[a], p[b], p[c])), x1 = gx(Math.max(p[a], p[b], p[c])), y0 = gy(Math.min(p[a + 1], p[b + 1], p[c + 1])), y1 = gy(Math.max(p[a + 1], p[b + 1], p[c + 1]));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (z > front[y * grid + x]) front[y * grid + x] = z;
    }
  }
  for (let v = 0; v < n; v++) { const k = gy(p[v * 3 + 1]) * grid + gx(p[v * 3]); if (p[v * 3 + 2] > front[k]) front[k] = p[v * 3 + 2]; }
  const seen = new Uint8Array(n);
  for (let v = 0; v < n; v++) if (p[v * 3 + 2] >= front[gy(p[v * 3 + 1]) * grid + gx(p[v * 3])] - D) seen[v] = 1;
  return seen;
}

/**
 * Colours for what the picture never saw. A projected picture paints the hidden side as a blur of the whole figure
 * (the robot's left-side backpack came out pale grey beside a red right side; its back a red-white smear). Generated
 * characters are near mirror-symmetric left to right in their own frame (facing +z), so an unseen vertex takes the
 * colour of the seen vertex nearest its mirror image (x reflected about the figure's middle) when one is within
 * `reach` × size; otherwise the nearest seen vertex in 3-D (the backpack's back takes the red of its own seen edge).
 * → { colors (new), filled, mirrored, nearest }.
 */
export function fillUnseen(mesh, seen, { reach = 0.04, cells = 96, smoothPasses = 60 } = {}) {
  const p = mesh.positions, n = p.length / 3, B = bounds(p), S = Math.max(...B.size), cx = (B.min[0] + B.max[0]) / 2, step = S / cells;
  const key = (x, y, z) => `${Math.floor((x - B.min[0]) / step)},${Math.floor((y - B.min[1]) / step)},${Math.floor((z - B.min[2]) / step)}`;
  const grid = new Map();
  for (let v = 0; v < n; v++) if (seen[v]) { const k = key(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]); let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(v); }
  // nearest seen vertex to a point, searching rings of cells outward up to `maxRing`
  const nearest = (x, y, z, maxRing) => {
    const i0 = Math.floor((x - B.min[0]) / step), j0 = Math.floor((y - B.min[1]) / step), k0 = Math.floor((z - B.min[2]) / step);
    let best = -1, bd = Infinity;
    for (let r = 0; r <= maxRing; r++) {
      for (let i = i0 - r; i <= i0 + r; i++) for (let j = j0 - r; j <= j0 + r; j++) for (let k = k0 - r; k <= k0 + r; k++) {
        if (Math.max(Math.abs(i - i0), Math.abs(j - j0), Math.abs(k - k0)) !== r) continue;   // this ring's shell only
        const a = grid.get(`${i},${j},${k}`); if (!a) continue;
        for (const v of a) { const d = (p[v * 3] - x) ** 2 + (p[v * 3 + 1] - y) ** 2 + (p[v * 3 + 2] - z) ** 2; if (d < bd) { bd = d; best = v; } }
      }
      if (best >= 0 && Math.sqrt(bd) <= r * step) break;                                          // nothing closer can lie further out
    }
    return { v: best, d: Math.sqrt(bd) };
  };
  const colors = Uint8Array.from(mesh.colors);
  const near = Math.max(1, Math.ceil((reach * S) / step));
  let mirrored = 0, nearestN = 0;
  const filledBy = new Uint8Array(n);   // 1 = mirrored, 2 = by the surface walk
  for (let v = 0; v < n; v++) {
    if (seen[v]) continue;
    const hit = nearest(2 * cx - p[v * 3], p[v * 3 + 1], p[v * 3 + 2], near);
    if (hit.v >= 0 && hit.d <= reach * S) { mirrored++; filledBy[v] = 1; colors.set(mesh.colors.subarray(hit.v * 4, hit.v * 4 + 4), v * 4); }
  }
  // the rest along the SURFACE: a breadth-first walk over the mesh from every seen or mirrored vertex; each hidden
  // vertex takes the colour that reaches it first. (Searching 3-D space outward took 7 minutes on the robot once the
  // seen mask stopped leaking, and jumped through the air between unrelated parts.)
  const adjAll = Array.from({ length: n }, () => []), ix = mesh.indices;
  for (let t = 0; t < ix.length; t += 3) for (let a = 0; a < 3; a++) { const u = ix[t + a], w = ix[t + (a + 1) % 3]; adjAll[u].push(w); adjAll[w].push(u); }
  const done = new Uint8Array(n), queue = new Int32Array(n); let head = 0, tail = 0;
  for (let v = 0; v < n; v++) if (seen[v] || filledBy[v] === 1) { done[v] = 1; queue[tail++] = v; }
  while (head < tail) {
    const u = queue[head++];
    for (const w of adjAll[u]) if (!done[w]) { done[w] = 1; filledBy[w] = 2; nearestN++; colors.set(colors.subarray(u * 4, u * 4 + 4), w * 4); queue[tail++] = w; }
  }
  // a hidden area filled by the walk is a patchwork of the colours at its border: smooth it across the surface (each
  // such vertex takes the mean of its neighbours; seen and mirrored ones never change), so colour flows in as gradients
  if (smoothPasses > 0 && nearestN) {
    const byNearest = Uint8Array.from(filledBy, f => (f === 2 ? 1 : 0));
    const adj = adjAll;
    const cur = new Float32Array(n * 3); for (let v = 0; v < n; v++) for (let c = 0; c < 3; c++) cur[v * 3 + c] = colors[v * 4 + c];
    for (let pass = 0; pass < smoothPasses; pass++) {
      const next = Float32Array.from(cur);
      for (let v = 0; v < n; v++) { if (!byNearest[v] || !adj[v].length) continue; let r = 0, g = 0, b = 0; for (const w of adj[v]) { r += cur[w * 3]; g += cur[w * 3 + 1]; b += cur[w * 3 + 2]; } const k = adj[v].length; next[v * 3] = r / k; next[v * 3 + 1] = g / k; next[v * 3 + 2] = b / k; }
      cur.set(next);
    }
    for (let v = 0; v < n; v++) if (byNearest[v]) for (let c = 0; c < 3; c++) colors[v * 4 + c] = Math.round(cur[v * 3 + c]);
  }
  return { colors, filled: mirrored + nearestN, mirrored, nearest: nearestN };
}

/** Colour every vertex from a sampler (mesh3d.pictureSampler): x, y, z → [r, g, b]. */
export function bakeColors(mesh, sample) {
  const p = mesh.positions, n = p.length / 3, colors = new Uint8Array(n * 4);
  for (let v = 0; v < n; v++) { const c = sample(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]); colors[v * 4] = c[0]; colors[v * 4 + 1] = c[1]; colors[v * 4 + 2] = c[2]; colors[v * 4 + 3] = 255; }
  return { ...mesh, colors };
}

/** Vertex clustering on a grid of `cells` along the longest side: one vertex per occupied cell (mean position and colour). */
export function cluster(mesh, cells) {
  const p = mesh.positions, B = bounds(p), step = Math.max(...B.size) / cells, n = p.length / 3;
  const key = new Map(), of = new Int32Array(n), sum = [];
  for (let v = 0; v < n; v++) {
    const k = `${Math.floor((p[v * 3] - B.min[0]) / step)},${Math.floor((p[v * 3 + 1] - B.min[1]) / step)},${Math.floor((p[v * 3 + 2] - B.min[2]) / step)}`;
    let id = key.get(k); if (id === undefined) { id = key.size; key.set(k, id); sum.push([0, 0, 0, 0, 0, 0, 0]); }
    of[v] = id; const s = sum[id]; s[0] += p[v * 3]; s[1] += p[v * 3 + 1]; s[2] += p[v * 3 + 2]; s[3]++;
    if (mesh.colors) { s[4] += mesh.colors[v * 4]; s[5] += mesh.colors[v * 4 + 1]; s[6] += mesh.colors[v * 4 + 2]; }
  }
  const positions = new Float32Array(sum.length * 3), colors = mesh.colors ? new Uint8Array(sum.length * 4) : null;
  sum.forEach((s, i) => { positions[i * 3] = s[0] / s[3]; positions[i * 3 + 1] = s[1] / s[3]; positions[i * 3 + 2] = s[2] / s[3]; if (colors) { colors[i * 4] = s[4] / s[3]; colors[i * 4 + 1] = s[5] / s[3]; colors[i * 4 + 2] = s[6] / s[3]; colors[i * 4 + 3] = 255; } });
  const seen = new Set(), idx = [];
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const a = of[mesh.indices[t]], b = of[mesh.indices[t + 1]], c = of[mesh.indices[t + 2]];
    if (a === b || b === c || a === c) continue;                                    // collapsed into a line or a point
    const k = [a, b, c].sort((x, y) => x - y).join(',');
    if (seen.has(k)) continue; seen.add(k); idx.push(a, b, c);
  }
  return compact({ positions, indices: Uint32Array.from(idx), ...(colors ? { colors } : {}) });
}

/** The finest clustering at or under `target` triangles (binary search over the grid). → {mesh, cells}. */
export function simplify(mesh, target) {
  if (mesh.indices.length / 3 <= target) return { mesh, cells: null };
  let lo = 16, hi = 1024, best = null;
  for (let i = 0; i < 9 && hi - lo > 2; i++) {
    const mid = Math.round((lo + hi) / 2), m = cluster(mesh, mid), tris = m.indices.length / 3;
    if (tris <= target) { best = { mesh: m, cells: mid }; lo = mid; } else hi = mid;
  }
  return best || { mesh: cluster(mesh, lo), cells: lo };
}

/** How well a light version keeps the figure: silhouette overlap (IoU) with the full model from `views` angles. */
export function silhouetteMatch(full, light, { views = 8, size = 256 } = {}) {
  // both drawn in the full model's frame, so a light version that shrinks or shifts shows as a loss
  const B = bounds(full.positions), c = [0, 1, 2].map(k => (B.min[k] + B.max[k]) / 2), s = 1 / Math.max(...B.size);
  const inFrame = m => { const out = new Float32Array(m.positions.length); for (let i = 0; i < out.length; i += 3) for (let k = 0; k < 3; k++) out[i + k] = (m.positions[i + k] - c[k]) * s; return { positions: out, indices: m.indices }; };
  const A = inFrame(full), L = inFrame(light), bg = [0, 0, 0], ious = [];
  for (let v = 0; v < views; v++) {
    const yaw = (v / views) * Math.PI * 2;
    const a = renderMesh(A, { w: size, h: size, yaw, background: bg }), b = renderMesh(L, { w: size, h: size, yaw, background: bg });
    let both = 0, either = 0;
    for (let i = 0; i < size * size; i++) { const x = a.d[i * 3] + a.d[i * 3 + 1] + a.d[i * 3 + 2] > 3, y = b.d[i * 3] + b.d[i * 3 + 1] + b.d[i * 3 + 2] > 3; if (x && y) both++; if (x || y) either++; }
    ious.push(either ? both / either : 1);
  }
  return { min: +Math.min(...ious).toFixed(3), mean: +(ious.reduce((x, y) => x + y, 0) / ious.length).toFixed(3) };
}

/**
 * A turnaround from geometry: the same model from every side, which a painted or filmed turnaround cannot promise.
 * yaw in degrees (0 = the model's front, +z), pitch in renderMesh's sign (positive looks down from above).
 */
export const SHEET_ANGLES = [
  { name: 'front', yaw: 0, pitch: 0.12 }, { name: 'front three-quarter right', yaw: 45, pitch: 0.12 }, { name: 'right side', yaw: 90, pitch: 0.12 },
  { name: 'back three-quarter right', yaw: 135, pitch: 0.12 }, { name: 'back', yaw: 180, pitch: 0.12 }, { name: 'back three-quarter left', yaw: 225, pitch: 0.12 },
  { name: 'left side', yaw: 270, pitch: 0.12 }, { name: 'front three-quarter left', yaw: 315, pitch: 0.12 },
  { name: 'front, from above', yaw: 20, pitch: 0.6 }, { name: 'front, from below', yaw: -20, pitch: -0.3 },
];
/**
 * How a rendered view is repainted (img2img over the whole picture): the prompt says which side is seen, and a back
 * view is repainted lightly. Measured on the robot: at denoise 0.65 the front and three-quarter views became finished
 * renders with the shape kept (silhouette 0.94–0.96), but the BACK view got a second robot face painted on its
 * backpack — the outline was right (0.955), so a silhouette check cannot catch it. Back views stay at 0.45.
 */
export function repaintPlan(angle, description) {
  const y = ((angle.yaw % 360) + 360) % 360, back = y > 110 && y < 250, side = !back && y > 60 && y < 300;
  const seen = back ? 'seen from behind, back view, the back of the figure, no face visible' : side ? 'seen from the side, side view' : 'facing the camera, front view';
  const pitch = angle.pitch > 0.3 ? ', seen from slightly above' : angle.pitch < -0.1 ? ', seen from slightly below' : '';
  return { denoise: back ? 0.45 : 0.6, prompt: `${description}, ${seen}${pitch}, full body, studio photograph, soft light, plain grey backdrop, highly detailed`, negative: `blurry, low quality, deformed, extra limbs, text, watermark${back ? ', face, eyes, second face, face on the back' : ''}` };
}

/** Render a (normalised) mesh from every sheet angle. → [{ ...angle, img (RGB looks image), cover (share of the frame) }]. */
export function renderViews(mesh, { w = 640, h = 800, background = [214, 214, 220], angles = SHEET_ANGLES, zoom = 1.05 } = {}) {
  return angles.map(a => {
    const img = renderMesh(mesh, { w, h, yaw: (a.yaw * Math.PI) / 180, pitch: a.pitch, zoom, background });
    let n = 0; for (let i = 0; i < w * h; i++) { const y = Math.floor(i / w), t = y / h; if (Math.abs(img.d[i * 3] - background[0] * (1 - 0.35 * t)) > 3) n++; }
    return { ...a, img, cover: +(n / (w * h)).toFixed(3) };
  });
}

export { normalize };
