import React, { useEffect, useRef, useState } from 'react';

/**
 * A .glb on the shelf, drawn so it can be looked at: drag to turn, wheel to zoom, double-click to reset.
 * Plain WebGL2, no library. Hunyuan3D meshes keep no single winding and carry no normals, so each triangle's normal is
 * taken in the fragment shader from the screen-space change of position and both sides are lit alike.
 */

const GLB_MAGIC = 0x46546c67, CHUNK_JSON = 0x4e4f534a, CHUNK_BIN = 0x004e4942;
const PER = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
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
  const positions = new Float32Array(base * 3); let o = 0; for (const p of pos) { positions.set(p, o); o += p.length; }
  const indices = new Uint32Array(idx.reduce((s, a) => s + a.length, 0)); o = 0; for (const a of idx) { indices.set(a, o); o += a.length; }
  // centre and scale to a unit box so every model frames the same way
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < positions.length; k += 3) for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], positions[k + c]); hi[c] = Math.max(hi[c], positions[k + c]); }
  const mid = lo.map((l, c) => (l + hi[c]) / 2), s = 2 / Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-6);
  for (let k = 0; k < positions.length; k += 3) for (let c = 0; c < 3; c++) positions[k + c] = (positions[k + c] - mid[c]) * s;
  const colors = anyColor ? new Float32Array(base * 3) : null; if (colors) { o = 0; for (const c of col) { colors.set(c, o); o += c.length; } }
  return { positions, indices, colors, triangles: indices.length / 3 };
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

function mat(yaw, pitch, dist, aspect) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  // model-view: rotate by yaw (y), then pitch (x), then push back
  const mv = [cy, sp * sy, -cp * sy, 0, 0, cp, sp, 0, sy, -sp * cy, cp * cy, 0, 0, 0, -dist, 1];
  const f = 1 / Math.tan(0.4), near = 0.05, far = 50;
  const pr = [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0];
  const mvp = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) mvp[c * 4 + r] += pr[k * 4 + r] * mv[c * 4 + k];
  return { mv, mvp };
}

export default function ModelViewer({ src }) {
  const canvas = useRef(null);
  const [state, setState] = useState({ status: 'loading', note: '' });
  useEffect(() => {
    let stop = false, raf = 0;
    const cv = canvas.current, gl = cv.getContext('webgl2', { antialias: true });
    if (!gl) { setState({ status: 'error', note: 'this browser cannot draw 3-D (no WebGL2)' }); return undefined; }
    const view = { yaw: 0.6, pitch: -0.25, dist: 3.2, auto: true, drag: null };
    const sh = (type, s) => { const x = gl.createShader(type); gl.shaderSource(x, s); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x)); return x; };
    const onDown = e => { view.auto = false; view.drag = { x: e.clientX, y: e.clientY, yaw: view.yaw, pitch: view.pitch }; cv.setPointerCapture?.(e.pointerId); };
    const onMove = e => { if (!view.drag) return; view.yaw = view.drag.yaw + (e.clientX - view.drag.x) * 0.01; view.pitch = Math.max(-1.4, Math.min(1.4, view.drag.pitch + (e.clientY - view.drag.y) * 0.01)); };
    const onUp = () => { view.drag = null; };
    const onWheel = e => { e.preventDefault(); view.dist = Math.max(1.4, Math.min(9, view.dist * (e.deltaY > 0 ? 1.1 : 0.9))); };
    const onReset = () => Object.assign(view, { yaw: 0.6, pitch: -0.25, dist: 3.2, auto: true });
    cv.addEventListener('pointerdown', onDown); cv.addEventListener('pointermove', onMove); cv.addEventListener('pointerup', onUp);
    cv.addEventListener('wheel', onWheel, { passive: false }); cv.addEventListener('dblclick', onReset);
    (async () => {
      try {
        const res = await fetch(src);
        if (!res.ok) throw new Error(`the file could not be loaded (${res.status})`);
        const mesh = parseGlb(await res.arrayBuffer());
        if (stop) return;
        const prog = gl.createProgram(); gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(prog);
        gl.useProgram(prog);
        const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
        const loc = gl.getAttribLocation(prog, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
        const cb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, cb); gl.bufferData(gl.ARRAY_BUFFER, mesh.colors || new Float32Array(mesh.positions.length).fill(0.8), gl.STATIC_DRAW);
        const cl = gl.getAttribLocation(prog, 'c'); gl.enableVertexAttribArray(cl); gl.vertexAttribPointer(cl, 3, gl.FLOAT, false, 0, 0);
        const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
        const uMvp = gl.getUniformLocation(prog, 'mvp'), uMv = gl.getUniformLocation(prog, 'mv');
        gl.enable(gl.DEPTH_TEST);
        setState({ status: 'ready', note: `${mesh.triangles.toLocaleString()} triangles${mesh.colors ? ', coloured' : ''} · drag to turn, scroll to zoom, double-click to reset` });
        const frame = () => {
          if (stop) return;
          const w = cv.clientWidth, h = cv.clientHeight, dpr = Math.min(2, window.devicePixelRatio || 1);
          if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
          if (view.auto) view.yaw += 0.006;
          const { mv, mvp } = mat(view.yaw, view.pitch, view.dist, cv.width / Math.max(1, cv.height));
          gl.viewport(0, 0, cv.width, cv.height); gl.clearColor(0.09, 0.1, 0.13, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
          gl.uniformMatrix4fv(uMvp, false, mvp); gl.uniformMatrix4fv(uMv, false, mv);
          gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_INT, 0);
          raf = requestAnimationFrame(frame);
        };
        frame();
        window.__chandraModelViewer = { triangles: mesh.triangles, view };
      } catch (e) { if (!stop) setState({ status: 'error', note: e.message }); }
    })();
    return () => {
      stop = true; cancelAnimationFrame(raf);
      cv.removeEventListener('pointerdown', onDown); cv.removeEventListener('pointermove', onMove); cv.removeEventListener('pointerup', onUp);
      cv.removeEventListener('wheel', onWheel); cv.removeEventListener('dblclick', onReset);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    };
  }, [src]);
  return (
    <div className="model-viewer">
      <canvas ref={canvas} style={{ width: '100%', height: '420px', display: 'block', borderRadius: 8, cursor: 'grab', touchAction: 'none' }} aria-label="3-D model" />
      <p className="muted">{state.status === 'loading' ? 'Loading the model…' : state.note}</p>
    </div>
  );
}
