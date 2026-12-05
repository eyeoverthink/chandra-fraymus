/**
 * Reading a .glb in the browser (and in tests): the triangle mesh with its colours, centred and scaled to a unit box,
 * and — when it carries a skin — the joints, weights, bind matrices, node tree and animations, with `posed()` giving
 * the skinned positions at any moment of a clip (standard glTF skinning, so any rigged file plays, not only ours).
 */
const GLB_MAGIC = 0x46546c67, CHUNK_JSON = 0x4e4f534a, CHUNK_BIN = 0x004e4942;
const PER = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const TYPES = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array };

/** ArrayBuffer of a .glb → { positions: Float32Array, indices: Uint32Array } with every triangle primitive merged. */
export function parseGlb(ab) {
  const dv = new DataView(ab);
  if (dv.byteLength < 20 || dv.getUint32(0, true) !== GLB_MAGIC) throw new Error('not a .glb file');
  let off = 12, json = null, bin = null;
  while (off + 8 <= dv.byteLength) {
    const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
    if (type === CHUNK_JSON) json = JSON.parse(new TextDecoder().decode(new Uint8Array(ab, off + 8, len)));
    else if (type === CHUNK_BIN) bin = { offset: off + 8, length: len };
    off += 8 + len;
  }
  if (!json || !bin) throw new Error('the .glb has no JSON or no binary chunk');
  const read = i => {
    const acc = json.accessors[i], view = json.bufferViews[acc.bufferView], T = TYPES[acc.componentType], per = PER[acc.type];
    if (!T) throw new Error(`component type ${acc.componentType} is not supported`);
    const start = bin.offset + (view.byteOffset || 0) + (acc.byteOffset || 0), stride = view.byteStride || 0, n = acc.count * per;
    if (!stride || stride === per * T.BYTES_PER_ELEMENT) return new T(ab.slice(start, start + n * T.BYTES_PER_ELEMENT));
    const out = new T(n);
    for (let k = 0; k < acc.count; k++) for (let c = 0; c < per; c++) out[k * per + c] = new T(ab.slice(start + k * stride + c * T.BYTES_PER_ELEMENT, start + k * stride + (c + 1) * T.BYTES_PER_ELEMENT))[0];
    return out;
  };
  const pos = [], idx = [], col = []; let base = 0, anyColor = false;
  for (const m of json.meshes || []) for (const p of m.primitives || []) {
    if (p.mode !== undefined && p.mode !== 4) continue;
    const v = read(p.attributes.POSITION), count = v.length / 3; pos.push(v);
    // COLOR_0 baked by model-prep: normalised bytes or floats, RGB or RGBA → RGB floats 0–1
    let c = null;
    if (p.attributes.COLOR_0 !== undefined) {
      const acc = json.accessors[p.attributes.COLOR_0], raw = read(p.attributes.COLOR_0), per = PER[acc.type], k = acc.componentType === 5121 ? 255 : acc.componentType === 5123 ? 65535 : 1;
      c = new Float32Array(count * 3); for (let q = 0; q < count; q++) for (let ch = 0; ch < 3; ch++) c[q * 3 + ch] = raw[q * per + ch] / k; anyColor = true;
    }
    col.push(c || new Float32Array(count * 3).fill(0.8));
    const ix = p.indices !== undefined ? read(p.indices) : Uint32Array.from({ length: count }, (_, k) => k);
    const u = new Uint32Array(ix.length); for (let k = 0; k < ix.length; k++) u[k] = ix[k] + base; idx.push(u);
    base += count;
  }
  if (!base) throw new Error('the .glb has no triangle mesh');
  // a skin (one skinned primitive): joints, weights, bind matrices, the node tree and the animations, for playback
  let skin = null;
  const prims = (json.meshes || []).flatMap(m => m.primitives || []);
  if (json.skins?.length && prims.length === 1 && prims[0].attributes.JOINTS_0 !== undefined && prims[0].attributes.WEIGHTS_0 !== undefined) {
    const sk = json.skins[0], wAcc = json.accessors[prims[0].attributes.WEIGHTS_0], wRaw = read(prims[0].attributes.WEIGHTS_0);
    const wk = wAcc.componentType === 5121 ? 255 : wAcc.componentType === 5123 ? 65535 : 1;
    const ibm = sk.inverseBindMatrices !== undefined ? read(sk.inverseBindMatrices) : null;
    skin = { joints: sk.joints, ibm: ibm || new Float32Array(sk.joints.length * 16).map((_, i) => (i % 16 % 5 === 0 ? 1 : 0)), J: Uint16Array.from(read(prims[0].attributes.JOINTS_0)), W: Float32Array.from(wRaw, x => x / wk),
      nodes: json.nodes.map(n => ({ t: n.translation || [0, 0, 0], r: n.rotation || [0, 0, 0, 1], s: n.scale || [1, 1, 1], m: n.matrix || null, children: n.children || [] })),
      roots: (json.scenes?.[json.scene || 0]?.nodes) || [],
      clips: (json.animations || []).map((a, i) => { const ch = a.channels.map(c => { const smp = a.samplers[c.sampler]; return { node: c.target.node, path: c.target.path, times: read(smp.input), values: read(smp.output) }; }).filter(c => ['translation', 'rotation', 'scale'].includes(c.path)); return { name: a.name || `clip ${i + 1}`, channels: ch, duration: Math.max(0, ...ch.map(c => c.times[c.times.length - 1])) }; }).filter(c => c.channels.length && c.duration > 0) };
  }
  const positions = new Float32Array(base * 3); let o = 0; for (const p of pos) { positions.set(p, o); o += p.length; }
  const rest = skin ? positions.slice() : null;
  const indices = new Uint32Array(idx.reduce((s, a) => s + a.length, 0)); o = 0; for (const a of idx) { indices.set(a, o); o += a.length; }
  // centre and scale to a unit box so every model frames the same way
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < positions.length; k += 3) for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], positions[k + c]); hi[c] = Math.max(hi[c], positions[k + c]); }
  const mid = lo.map((l, c) => (l + hi[c]) / 2), s = 2 / Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-6);
  for (let k = 0; k < positions.length; k += 3) for (let c = 0; c < 3; c++) positions[k + c] = (positions[k + c] - mid[c]) * s;
  const colors = anyColor ? new Float32Array(base * 3) : null; if (colors) { o = 0; for (const c of col) { colors.set(c, o); o += c.length; } }
  return { positions, indices, colors, triangles: indices.length / 3, skin: skin && skin.clips.length ? { ...skin, rest, mid, scale: s } : null };
}

const VS = `#version 300 es
in vec3 p; in vec3 c; uniform mat4 mvp; uniform mat4 mv; out vec3 vp; out vec3 vc;
void main() { vp = (mv * vec4(p, 1.0)).xyz; vc = c; gl_Position = mvp * vec4(p, 1.0); }`;
const FS = `#version 300 es
precision highp float; in vec3 vp; in vec3 vc; out vec4 o;
void main() {
  vec3 n = normalize(cross(dFdx(vp), dFdy(vp)));
  if (n.z < 0.0) n = -n;                                   // both sides lit alike: the mesh keeps no single winding
  vec3 key = normalize(vec3(-0.5, 0.7, 0.6)), fill = normalize(vec3(0.6, -0.2, 0.5));
  float l = 0.3 + 0.62 * max(dot(n, key), 0.0) + 0.22 * max(dot(n, fill), 0.0);
  o = vec4(min(vc * l + 0.18 * pow(1.0 - n.z, 3.0), 1.0), 1.0);
}`;

// ── skinning (glTF: world matrix of each joint × its inverse bind matrix, blended by the vertex weights) ──
const mul = (a, b) => { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]; return o; };
const trs = (t, q, s) => { const [x, y, z, w] = q; return new Float32Array([(1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0, 2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0, 2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0, t[0], t[1], t[2], 1]); };
export function sample(c, t) {
  const T = c.times, per = c.values.length / T.length; let i = 0; while (i < T.length - 1 && T[i + 1] < t) i++;
  const j = Math.min(T.length - 1, i + 1), u = T[j] > T[i] ? Math.max(0, Math.min(1, (t - T[i]) / (T[j] - T[i]))) : 0, a = c.values.subarray(i * per, i * per + per), b = c.values.subarray(j * per, j * per + per);
  if (c.path !== 'rotation') return Array.from(a, (v, k) => v + (b[k] - v) * u);
  const d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3], sg = d < 0 ? -1 : 1, q = Array.from(a, (v, k) => v * (1 - u) + sg * b[k] * u), l = Math.hypot(...q) || 1;
  return q.map(v => v / l);
}
/** The skinned, unit-scaled positions of a model at time t of a clip (null clip = rest pose). */
export function posed(mesh, clip, t, out) {
  const S = mesh.skin, local = S.nodes.map(n => ({ t: n.t, r: n.r, s: n.s, m: n.m }));
  if (clip) for (const c of clip.channels) { const v = sample(c, t % clip.duration); const L = local[c.node]; if (c.path === 'translation') L.t = v; else if (c.path === 'rotation') L.r = v; else L.s = v; L.m = null; }
  const world = new Array(S.nodes.length), walk = (i, parent) => { const L = local[i], m = L.m ? Float32Array.from(L.m) : trs(L.t, L.r, L.s); world[i] = parent ? mul(parent, m) : m; for (const c of S.nodes[i].children) walk(c, world[i]); };
  for (const r of S.roots) walk(r, null);
  const jm = S.joints.map((n, k) => mul(world[n] || trs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]), S.ibm.subarray(k * 16, k * 16 + 16)));
  const R = S.rest, n = R.length / 3;
  for (let v = 0; v < n; v++) {
    const x = R[v * 3], y = R[v * 3 + 1], z = R[v * 3 + 2]; let px = 0, py = 0, pz = 0;
    for (let k = 0; k < 4; k++) { const w = S.W[v * 4 + k]; if (!w) continue; const m = jm[S.J[v * 4 + k]]; px += w * (m[0] * x + m[4] * y + m[8] * z + m[12]); py += w * (m[1] * x + m[5] * y + m[9] * z + m[13]); pz += w * (m[2] * x + m[6] * y + m[10] * z + m[14]); }
    out[v * 3] = (px - S.mid[0]) * S.scale; out[v * 3 + 1] = (py - S.mid[1]) * S.scale; out[v * 3 + 2] = (pz - S.mid[2]) * S.scale;
  }
  return out;
}

