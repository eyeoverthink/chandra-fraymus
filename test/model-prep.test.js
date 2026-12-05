import test from 'node:test';
import assert from 'node:assert/strict';
import { removeFloorSheet, simplify, silhouetteMatch, facingYaw, turned, bakeColors, bounds } from '../server/media/looks/model-prep.js';
import { sphere, buildGlb, parseGlb } from '../server/media/looks/mesh3d.js';
import { image } from '../server/media/looks/filters.js';

// a figure (a sphere standing on a thin wide sheet that touches it), the way Hunyuan3D builds a painted floor shadow
function figureOnSheet() {
  const s = sphere(48, 32), pos = Array.from(s.positions), idx = Array.from(s.indices);
  for (let i = 0; i < pos.length; i += 3) pos[i + 1] += 0.5;                      // sphere from y 0 to 1
  const base = pos.length / 3, n = 40, half = 1.2;                                  // a 40×40 sheet, 0.01 thick, at y 0..0.01
  for (let z = 0; z <= n; z++) for (let x = 0; x <= n; x++) pos.push(-half + (2 * half * x) / n, 0.004 + 0.003 * Math.sin(x), -half + (2 * half * z) / n);
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) { const a = base + z * (n + 1) + x; idx.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2); }
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx), sphereTriangles: s.indices.length / 3 };
}

test('the floor sheet goes and the figure stays', () => {
  const m = figureOnSheet();
  const r = removeFloorSheet(m);
  const B = bounds(r.mesh.positions);
  assert.ok(B.size[0] < 1.1 && B.size[2] < 1.1, `footprint ${B.size[0]} × ${B.size[2]} should be the sphere's, not the sheet's 2.4`);
  assert.ok(B.size[1] > 0.95, 'the figure keeps its height');
  assert.ok(r.mesh.indices.length / 3 >= m.sphereTriangles * 0.95, 'the figure keeps its triangles');
});

test('a light version is smaller and keeps the silhouette', () => {
  const s = sphere(160, 120), full = { positions: s.positions, indices: s.indices };
  const light = simplify(full, 4000);
  assert.ok(light.mesh.indices.length / 3 <= 4000 && light.mesh.indices.length / 3 > 1000, String(light.mesh.indices.length / 3));
  assert.ok(silhouetteMatch(full, light.mesh, { views: 4, size: 128 }).min > 0.95);
});

test('the angle a picture saw the model from is found by silhouette', () => {
  // an L-shaped figure: a tall post and an arm along +x; the picture shows it turned 40°
  const box = (x0, x1, y0, y1, z0, z1, pos, idx) => { const b = pos.length / 3; for (const [x, y, z] of [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]]) pos.push(x, y, z);
    for (const f of [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 3, 7, 4]]) idx.push(b + f[0], b + f[1], b + f[2], b + f[0], b + f[2], b + f[3]); };
  // a figure that is not mirror-symmetric front to back (a shape that is gives the same silhouette at +40° and −40°;
  // the robot's backpack makes real figures like this): a post, an arm along +x, a block standing out in front (+z)
  const pos = [], idx = []; box(-0.1, 0.1, 0, 1, -0.1, 0.1, pos, idx); box(0.1, 0.9, 0.6, 0.75, -0.1, 0.1, pos, idx); box(-0.1, 0.1, 0.2, 0.45, 0.1, 0.7, pos, idx);
  const mesh = { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
  // densify vertices: the search reads vertex positions, so sample points over the faces
  const dense = []; for (let i = 0; i < idx.length; i += 3) for (let a = 0; a <= 8; a++) for (let b = 0; b <= 8 - a; b++) { const c = 8 - a - b; for (let k = 0; k < 3; k++) dense.push((pos[idx[i] * 3 + k] * a + pos[idx[i + 1] * 3 + k] * b + pos[idx[i + 2] * 3 + k] * c) / 8); }
  const pts = { positions: new Float32Array(dense), indices: new Uint32Array(0) };
  // the "picture": the figure turned 40°, drawn orthographically as white on black
  const seen = turned(pts.positions, (40 * Math.PI) / 180), W = 200, img = image(W, W);
  let mnx = 9, mxx = -9, mny = 9, mxy = -9; for (let i = 0; i < seen.length; i += 3) { mnx = Math.min(mnx, seen[i]); mxx = Math.max(mxx, seen[i]); mny = Math.min(mny, seen[i + 1]); mxy = Math.max(mxy, seen[i + 1]); }
  for (let i = 0; i < seen.length; i += 3) { const x = Math.round(20 + (seen[i] - mnx) / (mxx - mnx) * 159), y = Math.round(20 + (mxy - seen[i + 1]) / (mxy - mny) * 159); for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const q = ((y + dy) * W + x + dx) * 3; img.d[q] = img.d[q + 1] = img.d[q + 2] = 255; } }
  const f = facingYaw(img, pts);
  assert.ok(Math.abs(f.degrees - 40) <= 10, `found ${f.degrees}°`);
  assert.ok(f.iou > f.straightIou);
  void mesh;
});

test('colours are baked into the model file and read back', () => {
  const s = sphere(12, 8), m = bakeColors({ positions: s.positions, indices: s.indices }, (x, y) => [y > 0 ? 220 : 20, 40, 60]);
  const buf = buildGlb(m.positions, m.indices, m.colors);
  assert.equal(parseGlb(buf).triangles, s.indices.length / 3);
  const json = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString());
  const acc = json.accessors[json.meshes[0].primitives[0].attributes.COLOR_0];
  assert.equal(acc.componentType, 5121); assert.equal(acc.normalized, true); assert.equal(acc.type, 'VEC4');
});

test('a turnaround from geometry: every angle draws the figure, the views differ, colours come from the model', async () => {
  const { renderViews, SHEET_ANGLES } = await import('../server/media/looks/model-prep.js');
  const s = sphere(24, 16), pos = Array.from(s.positions);
  for (let i = 0; i < pos.length; i += 3) pos[i] *= 0.6;                                   // an oval, so turning shows
  const colors = new Uint8Array(pos.length / 3 * 4).map((_, i) => (i % 4 === 0 ? 220 : i % 4 === 3 ? 255 : 30)); // red
  const views = renderViews({ positions: new Float32Array(pos), indices: s.indices, colors }, { w: 120, h: 150 });
  assert.equal(views.length, SHEET_ANGLES.length);
  assert.ok(views.every(v => v.cover > 0.1), views.map(v => v.cover).join(' '));
  assert.ok(Math.abs(views[0].cover - views[2].cover) > 0.03, 'front and side of an oval cover different areas');
  const mid = views[0].img.d, q = (75 * 120 + 60) * 3;
  assert.ok(mid[q] > mid[q + 1] * 2, 'drawn in the model\'s own red');
});

test('what the picture saw: a front face with few vertices still hides what is behind it', async () => {
  const { seenMask } = await import('../server/media/looks/model-prep.js');
  // a front square of 2 big triangles (4 vertices) at z 0.5, and a dense back square at z -0.5 behind it
  const pos = [-1, -1, 0.5, 1, -1, 0.5, 1, 1, 0.5, -1, 1, 0.5], idx = [0, 1, 2, 0, 2, 3], N = 30;
  for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) pos.push(-0.9 + 1.8 * i / N, -0.9 + 1.8 * j / N, -0.5);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const a = 4 + j * (N + 1) + i; idx.push(a, a + 1, a + N + 2, a, a + N + 2, a + N + 1); }
  const P = new Float32Array(pos), I = new Uint32Array(idx);
  const byVertices = seenMask(P), byTriangles = seenMask(P, { indices: I });
  const back = m => m.slice(4).reduce((s, x) => s + x, 0);
  assert.ok(back(byVertices) > 100, 'read by vertices, the back shows through the gaps (the leak)');
  assert.equal(back(byTriangles), 0, 'read by triangles, nothing behind the front face is seen');
});

test('hidden colours come from the mirrored side, then along the surface', async () => {
  const { fillUnseen } = await import('../server/media/looks/model-prep.js');
  const s = sphere(40, 30), n = s.positions.length / 3, seen = new Uint8Array(n), colors = new Uint8Array(n * 4);
  // the picture saw only the +x side, which is red; the rest got a pale blur
  for (let v = 0; v < n; v++) { const x = s.positions[v * 3]; seen[v] = x > 0.05 ? 1 : 0; colors.set(seen[v] ? [220, 30, 30, 255] : [190, 185, 185, 255], v * 4); }
  const f = fillUnseen({ positions: s.positions, indices: s.indices, colors }, seen);
  let redLeft = 0, left = 0;
  for (let v = 0; v < n; v++) if (s.positions[v * 3] < -0.1) { left++; if (f.colors[v * 4] > 180 && f.colors[v * 4 + 1] < 80) redLeft++; }
  assert.ok(f.mirrored > 0 && redLeft / left > 0.95, `the hidden −x side takes the seen side's red: ${redLeft}/${left}`);
});
