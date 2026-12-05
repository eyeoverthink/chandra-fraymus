import React, { useEffect, useRef, useState } from 'react';

/**
 * A .glb on the shelf, drawn so it can be looked at: drag to turn, wheel to zoom, double-click to reset.
 * Plain WebGL2, no library. Hunyuan3D meshes keep no single winding and carry no normals, so each triangle's normal is
 * taken in the fragment shader from the screen-space change of position and both sides are lit alike.
 */

import { parseGlb, posed } from './glb.js';
export { parseGlb, posed };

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
  const [clips, setClips] = useState([]), [playing, setPlaying] = useState(null), play = useRef(null);
  play.current = playing;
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
        const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, mesh.skin ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
        const live = mesh.skin?.clips.length ? new Float32Array(mesh.positions.length) : null, t0 = performance.now();
        if (mesh.skin) { setClips(mesh.skin.clips.map(c => c.name)); setPlaying(mesh.skin.clips[0]?.name ?? null); }
        const loc = gl.getAttribLocation(prog, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
        const cb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, cb); gl.bufferData(gl.ARRAY_BUFFER, mesh.colors || new Float32Array(mesh.positions.length).fill(0.8), gl.STATIC_DRAW);
        const cl = gl.getAttribLocation(prog, 'c'); gl.enableVertexAttribArray(cl); gl.vertexAttribPointer(cl, 3, gl.FLOAT, false, 0, 0);
        const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
        const uMvp = gl.getUniformLocation(prog, 'mvp'), uMv = gl.getUniformLocation(prog, 'mv');
        gl.enable(gl.DEPTH_TEST);
        setState({ status: 'ready', note: `${mesh.triangles.toLocaleString()} triangles${mesh.colors ? ', coloured' : ''}${mesh.skin ? `, rigged (${mesh.skin.joints.length} bones${mesh.skin.clips.length ? '' : ', no animations'})` : ''} · drag to turn, scroll to zoom, double-click to reset` });
        const frame = () => {
          if (stop) return;
          const w = cv.clientWidth, h = cv.clientHeight, dpr = Math.min(2, window.devicePixelRatio || 1);
          if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
          if (view.auto) view.yaw += 0.006;
          if (live) {
            const clip = mesh.skin.clips.find(c => c.name === play.current) || null;
            posed(mesh, clip, (performance.now() - t0) / 1000, live);
            gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferSubData(gl.ARRAY_BUFFER, 0, live);
          }
          const { mv, mvp } = mat(view.yaw, view.pitch, view.dist, cv.width / Math.max(1, cv.height));
          gl.viewport(0, 0, cv.width, cv.height); gl.clearColor(0.09, 0.1, 0.13, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
          gl.uniformMatrix4fv(uMvp, false, mvp); gl.uniformMatrix4fv(uMv, false, mv);
          gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_INT, 0);
          raf = requestAnimationFrame(frame);
        };
        frame();
        window.__chandraModelViewer = { triangles: mesh.triangles, view, clips: mesh.skin ? mesh.skin.clips.map(c => c.name) : [], playing: () => play.current, live };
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
      {clips.length > 0 && (
        <div className="model-clips" role="group" aria-label="Animations" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '6px 0' }}>
          {[...clips, null].map(c => (
            <button key={c || 'still'} type="button" className={playing === c ? 'chip active' : 'chip'} aria-pressed={playing === c} onClick={() => setPlaying(c)}>{c || 'Still'}</button>
          ))}
        </div>
      )}
      <p className="muted">{state.status === 'loading' ? 'Loading the model…' : state.note}</p>
    </div>
  );
}
