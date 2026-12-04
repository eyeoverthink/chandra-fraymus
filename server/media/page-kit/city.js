/* ChandraCity — a street-level city you can walk through, in plain WebGL (no library, no network).
 * Input (from server/media/city-data.js): { buildings: [{ring, h, kind, target?}], roads: [{line, w, major, path}],
 * green: [ring], water: [ring], signs: [{name, cat, x, z}], start: {x, z, yaw} } in metres, x east, z south, y up.
 * Buildings are extruded from their real outlines (walls + flat roof); windows, lit windows and shopfronts are drawn
 * on the walls by the shader; shops and venues get 3-D sign boards with their names (a canvas texture atlas), so a
 * building in front hides a sign behind it. You cannot walk through a building.
 * Test hook: window.__chandraCity = { state(), press(key, ms), setMode(m) }.
 */
(function () {
  'use strict';
  var SIGN_COL = { address: [0.82, 0.12, 0.16], food: [0.86, 0.22, 0.2], shop: [0.18, 0.45, 0.86], money: [0.15, 0.6, 0.35], culture: [0.6, 0.3, 0.75], civic: [0.45, 0.45, 0.5],
    health: [0.1, 0.62, 0.62], stay: [0.75, 0.55, 0.15], park: [0.25, 0.6, 0.25], transit: [0.95, 0.7, 0.1] };
  var SIGN_ICON = { address: '📍', food: '\u{1F374}', shop: '\u{1F6CD}', money: '$', culture: '\u{1F3AD}', civic: '\u{1F3DB}', health: '+', stay: '\u{1F6CF}', park: '\u{1F333}', transit: '\u{1F68C}' };

  function hash(i) { var x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); }
  // signed area, standard shoelace: positive for a counter-clockwise ring in (x, z), as city-data.js stores them
  function area(r) { var a = 0; for (var i = 0; i < r.length; i++) { var p = r[i], q = r[(i + 1) % r.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; }
  function inRing(x, z, r) { var c = false; for (var i = 0, j = r.length - 1; i < r.length; j = i++) { var xi = r[i][0], zi = r[i][1], xj = r[j][0], zj = r[j][1]; if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) c = !c; } return c; }

  // ear clipping for a simple polygon with positive area(); falls back to a fan
  function triangulate(r) {
    var n = r.length, idx = [], out = [];
    for (var i = 0; i < n; i++) idx.push(i);
    function cross(a, b, c) { return (r[b][0] - r[a][0]) * (r[c][1] - r[a][1]) - (r[b][1] - r[a][1]) * (r[c][0] - r[a][0]); }
    // p inside triangle abc: the same side of all three edges
    function inside(p, a, b, c) { var s1 = cross(a, b, p), s2 = cross(b, c, p), s3 = cross(c, a, p); return (s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0); }
    var sign = area(r) > 0 ? 1 : -1, guard = 0;
    while (idx.length > 3 && guard++ < 4 * n) {
      var cut = false;
      for (var k = 0; k < idx.length; k++) {
        var a = idx[(k + idx.length - 1) % idx.length], b = idx[k], c = idx[(k + 1) % idx.length];
        // an ear turns the same way as the polygon: for a ring with positive area() a convex corner has cross > 0
        if (cross(a, b, c) * sign <= 0) continue;
        var ok = true;
        for (var m = 0; m < idx.length && ok; m++) { var p = idx[m]; if (p !== a && p !== b && p !== c && inside(p, a, b, c)) ok = false; }
        if (!ok) continue;
        out.push(a, b, c); idx.splice(k, 1); cut = true; break;
      }
      if (!cut) break;
    }
    if (idx.length === 3) out.push(idx[0], idx[1], idx[2]);
    else for (var f = 1; f + 1 < idx.length; f++) out.push(idx[0], idx[f], idx[f + 1]);
    return out;
  }

  // ── geometry: 14 floats a vertex = pos3 normal3 uv2 colour3 kind1 extra2 (height, seed) ───────────────────────────
  function Mesh() { this.v = []; }
  Mesh.prototype.vert = function (x, y, z, nx, ny, nz, u, w, c, kind, h, seed) { this.v.push(x, y, z, nx, ny, nz, u, w, c[0], c[1], c[2], kind, h, seed); };
  Mesh.prototype.tri = function (a, b, c) { for (var i = 0; i < 3; i++) { var p = [a, b, c][i]; this.vert.apply(this, p); } };
  Mesh.prototype.quad = function (p0, p1, p2, p3) { this.tri(p0, p1, p2); this.tri(p0, p2, p3); };
  function flat(mesh, ring, y, col, kind) {
    var t = triangulate(ring);
    for (var i = 0; i < t.length; i += 3) for (var k = 0; k < 3; k++) { var p = ring[t[i + k]]; mesh.vert(p[0], y, p[1], 0, 1, 0, p[0], p[1], col, kind, 0, 0); }
  }
  function strip(mesh, line, w, y, col, kind) {
    var u = 0;
    for (var i = 1; i < line.length; i++) {
      var a = line[i - 1], b = line[i], dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz) || 1, nx = -dz / L * w / 2, nz = dx / L * w / 2;
      var P = function (x, z, uu, vv) { return [x, y, z, 0, 1, 0, uu, vv, col, kind, w, 0]; };
      mesh.quad(P(a[0] + nx, a[1] + nz, u, 1), P(b[0] + nx, b[1] + nz, u + L, 1), P(b[0] - nx, b[1] - nz, u + L, 0), P(a[0] - nx, a[1] - nz, u, 0));
      u += L;
    }
    // round the joints and ends so streets meet without gaps
    for (var j = 0; j < line.length; j++) {
      var c = line[j], r = w / 2, s = 8;
      for (var q = 0; q < s; q++) {
        var t0 = q / s * Math.PI * 2, t1 = (q + 1) / s * Math.PI * 2;
        mesh.tri([c[0], y, c[1], 0, 1, 0, 0, 0.5, col, kind, w, 0], [c[0] + Math.cos(t0) * r, y, c[1] + Math.sin(t0) * r, 0, 1, 0, 0, 0.5, col, kind, w, 0], [c[0] + Math.cos(t1) * r, y, c[1] + Math.sin(t1) * r, 0, 1, 0, 0, 0.5, col, kind, w, 0]);
      }
    }
  }
  var FACADES = [[0.72, 0.69, 0.64], [0.62, 0.6, 0.58], [0.66, 0.46, 0.38], [0.78, 0.74, 0.66], [0.55, 0.57, 0.6], [0.7, 0.62, 0.52], [0.5, 0.52, 0.56], [0.82, 0.8, 0.76]];
  function building(mesh, b, id) {
    var r = b.ring, h = b.h, seed = hash(id);
    var col = b.target ? [0.74, 0.36, 0.3] : h > 40 ? [0.42 + seed * 0.12, 0.5 + seed * 0.1, 0.58 + seed * 0.08] : FACADES[Math.floor(seed * FACADES.length)];
    var u = 0, n = r.length;
    for (var i = 0; i < n; i++) {
      var a = r[i], c = r[(i + 1) % n], dx = c[0] - a[0], dz = c[1] - a[1], L = Math.hypot(dx, dz);
      if (L < 0.05) continue;
      var nx = dz / L, nz = -dx / L;   // outward for a ring with positive area() (see city-data.js)
      var V = function (x, y, z, uu) { return [x, y, z, nx, 0, nz, uu, y, col, 1, h, seed]; };
      mesh.quad(V(a[0], 0, a[1], u), V(c[0], 0, c[1], u + L), V(c[0], h, c[1], u + L), V(a[0], h, a[1], u));
      u += L;
    }
    var roof = [col[0] * 0.62, col[1] * 0.62, col[2] * 0.64];
    var t = triangulate(r);
    for (var k = 0; k < t.length; k += 3) for (var m = 0; m < 3; m++) { var p = r[t[k + m]]; mesh.vert(p[0], h, p[1], 0, 1, 0, p[0], p[1], roof, 2, h, seed); }
  }

  // ── shaders ────────────────────────────────────────────────────────────────────────────────────────────────────
  var VS = [
    'attribute vec3 aPos; attribute vec3 aNorm; attribute vec2 aUv; attribute vec3 aCol; attribute float aKind; attribute vec2 aExtra;',
    'uniform mat4 uProj; uniform mat4 uView;',
    'varying vec3 vPos; varying vec3 vNorm; varying vec2 vUv; varying vec3 vCol; varying float vKind; varying vec2 vExtra;',
    'void main(){ vPos=aPos; vNorm=aNorm; vUv=aUv; vCol=aCol; vKind=aKind; vExtra=aExtra; gl_Position=uProj*uView*vec4(aPos,1.0); }'].join('\n');
  var FS = [
    'precision highp float;',
    'varying vec3 vPos; varying vec3 vNorm; varying vec2 vUv; varying vec3 vCol; varying float vKind; varying vec2 vExtra;',
    'uniform vec3 uEye; uniform vec3 uSun; uniform vec3 uSky; uniform sampler2D uAtlas; uniform float uTime;',
    'float h21(vec2 p){ p = mod(p, 251.0); vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }',
    'void main(){',
    '  vec3 c = vCol; vec3 n = normalize(vNorm); float k = vKind;',
    '  float light = 0.42 + 0.62*max(dot(n, uSun), 0.0);',
    '  if (k > 0.5 && k < 1.5) {',                      // walls: storeys of windows, a glass shopfront at street level
    '    float fw = 3.1, fh = 3.4; float y = vUv.y; float H = vExtra.x;',
    '    vec2 cell = vec2(vUv.x/fw, (y-0.4)/fh); vec2 f = fract(cell);',
    '    if (y < 3.6) {',
    '      float mull = step(0.06, fract(vUv.x/4.2)) * step(fract(vUv.x/4.2), 0.94);',
    '      if (y > 0.45 && y < 3.1 && mull > 0.5) { c = mix(vec3(0.16,0.2,0.24), vec3(0.95,0.85,0.6), step(0.55, h21(vec2(floor(vUv.x/4.2), floor(vExtra.y*97.0))))*0.45); light = 1.0; }',
    '      else c *= 0.72;',
    '    } else if (y < H - 0.9 && f.x > 0.18 && f.x < 0.82 && f.y > 0.22 && f.y < 0.8) {',
    '      float lit = step(0.8, h21(floor(cell) + floor(vExtra.y*61.0)));',
    '      vec3 glass = mix(vec3(0.2,0.26,0.32), uSky*0.9, 0.35 + 0.35*n.y + 0.2*h21(floor(cell)));',
    '      c = mix(glass, vec3(1.0,0.86,0.58), lit); if (lit > 0.5) light = 1.0;',
    '    }',
    '    if (y > H - 0.6) c *= 0.82;',                    // parapet
    '  } else if (k > 1.5 && k < 2.5) {',                // roofs: gravel with vents
    '    c *= 0.92 + 0.08*h21(floor(vUv*1.5));',
    '  } else if (k > 2.5 && k < 3.5) {',                // asphalt
    '    c = vec3(0.19,0.19,0.21) * (0.92 + 0.08*h21(floor(vUv*2.0)));',
    '  } else if (k > 6.5 && k < 7.5) {',                // centre line: dashed yellow
    '    if (fract(vUv.x/6.0) > 0.55) discard; c = vec3(0.95,0.78,0.2); light = 1.0;',
    '  } else if (k > 7.5 && k < 8.5) {',                // sign board face: the name from the atlas
    '    vec4 t = texture2D(uAtlas, vUv); c = t.rgb; light = 1.0;',
    '  } else if (k > 5.5 && k < 6.5) {',                // water
    '    c = mix(vec3(0.12,0.3,0.42), uSky, 0.18 + 0.08*sin(vPos.x*0.6 + uTime) * sin(vPos.z*0.5 - uTime*0.7)); light = 1.0;',
    '  }',
    '  c *= light;',
    '  float d = distance(vPos, uEye);',
    '  c = mix(c, uSky, smoothstep(220.0, 760.0, d));',
    '  gl_FragColor = vec4(c, 1.0);',
    '}'].join('\n');

  function compile(gl, type, src) { var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; }
  function perspective(fov, aspect, near, far) { var f = 1 / Math.tan(fov / 2), nf = 1 / (near - far); return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]; }
  function lookDir(eye, yaw, pitch) {
    // yaw 0 = north (-z), clockwise; pitch up positive
    var fx = Math.sin(yaw) * Math.cos(pitch), fy = Math.sin(pitch), fz = -Math.cos(yaw) * Math.cos(pitch);
    var rx = Math.cos(yaw), rz = Math.sin(yaw);             // right
    var ux = -rz * fy - 0, uy = rz * fx * 0 + (rx * (-fz) - (-rz) * fx) * 0, uz = 0;
    // up = right × forward
    ux = 0 * fz - rz * fy; uy = rz * fx - rx * fz; uz = rx * fy - 0 * fx;
    return [rx, ux, -fx, 0, 0, uy, -fy, 0, rz, uz, -fz, 0,
      -(rx * eye[0] + rz * eye[2]), -(ux * eye[0] + uy * eye[1] + uz * eye[2]), (fx * eye[0] + fy * eye[1] + fz * eye[2]), 1];
  }

  function signAtlas(signs) {
    var W = 2048, cw = 256, ch = 64, cols = W / cw, rows = Math.max(1, Math.ceil(signs.length / cols)), H = 1;
    while (H < rows * ch) H *= 2;
    var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    var g = cv.getContext('2d');
    signs.forEach(function (s, i) {
      var x = (i % cols) * cw, y = Math.floor(i / cols) * ch, col = SIGN_COL[s.cat] || [0.3, 0.3, 0.3];
      g.fillStyle = 'rgb(' + col.map(function (v) { return Math.round(v * 255); }).join(',') + ')'; g.fillRect(x, y, cw, ch);
      g.fillStyle = 'rgba(255,255,255,0.18)'; g.fillRect(x, y, cw, 6);
      g.fillStyle = '#fff'; g.font = '600 26px system-ui, Segoe UI, sans-serif'; g.textBaseline = 'middle';
      var label = (SIGN_ICON[s.cat] ? SIGN_ICON[s.cat] + ' ' : '') + s.name, size = 26;
      while (g.measureText(label).width > cw - 16 && size > 12) { size -= 2; g.font = '600 ' + size + 'px system-ui, Segoe UI, sans-serif'; }
      g.fillText(label, x + 8, y + ch / 2 + 2, cw - 16);
      s._uv = [x / W, y / H, (x + cw) / W, (y + ch) / H];
    });
    return cv;
  }

  function mount(canvas, spec) {
    var gl = canvas.getContext('webgl', { antialias: true }) || canvas.getContext('experimental-webgl');
    var state = { x: 0, y: 1.7, z: 0, yaw: 0, pitch: -0.04, mode: 'walk', frames: 0, triangles: 0, glError: null, blocked: 0, nearest: null };
    window.__chandraCity = { state: function () { return Object.assign({}, state, { buildings: (spec.buildings || []).length, signs: (spec.signs || []).length }); }, press: press, setMode: function (m) { state.mode = m; if (typeof updateMode === 'function') updateMode(); } };
    if (!gl) { state.glError = 'no WebGL'; return; }
    var B = spec.buildings || [], R = spec.roads || [];
    // flat layers (drawn first, without writing depth) and solid things (buildings, signs)
    var flatM = new Mesh(), solidM = new Mesh();
    var ext = spec.radiusM || 600;
    flat(flatM, [[-ext * 1.6, -ext * 1.6], [ext * 1.6, -ext * 1.6], [ext * 1.6, ext * 1.6], [-ext * 1.6, ext * 1.6]].reverse(), 0, [0.42, 0.42, 0.4], 0);
    (spec.green || []).forEach(function (r) { flat(flatM, r, 0, [0.3, 0.47, 0.26], 5); });
    (spec.water || []).forEach(function (r) { flat(flatM, r, 0, [0.15, 0.35, 0.45], 6); });
    R.forEach(function (r) { if (!r.path) strip(flatM, r.line, r.w + 4.5, 0, [0.62, 0.61, 0.58], 4); });
    R.forEach(function (r) { if (r.path) strip(flatM, r.line, r.w, 0, [0.7, 0.68, 0.62], 4); else strip(flatM, r.line, r.w, 0, [0.2, 0.2, 0.22], 3); });
    R.forEach(function (r) { if (r.major) strip(flatM, r.line, 0.25, 0, [0.95, 0.8, 0.2], 7); });
    B.forEach(function (b, i) { building(solidM, b, i + 1); });
    // signs: a two-sided board on a post, facing the nearest street
    var signs = (spec.signs || []).slice(0, 160), atlas = signs.length ? signAtlas(signs) : null;
    var segs = [];
    R.forEach(function (r) { if (!r.path) for (var i = 1; i < r.line.length; i++) segs.push([r.line[i - 1], r.line[i]]); });
    signs.forEach(function (s) {
      var best = null;
      segs.forEach(function (sg) {
        var a = sg[0], b = sg[1], dx = b[0] - a[0], dz = b[1] - a[1], L2 = dx * dx + dz * dz || 1, u = Math.max(0, Math.min(1, ((s.x - a[0]) * dx + (s.z - a[1]) * dz) / L2));
        var px = a[0] + u * dx, pz = a[1] + u * dz, d = Math.hypot(px - s.x, pz - s.z);
        if (!best || d < best.d) best = { px: px, pz: pz, d: d };
      });
      var fx = best && best.d > 0.5 ? (best.px - s.x) / best.d : 0, fz = best && best.d > 0.5 ? (best.pz - s.z) / best.d : 1;
      // stand the sign at the kerb side of the place, a little toward the street
      var cx = s.x + fx * Math.min(6, (best ? best.d : 0) * 0.5), cz = s.z + fz * Math.min(6, (best ? best.d : 0) * 0.5);
      s.px = cx; s.pz = cz;
      var rx = fz, rz = -fx, w = 1.9, y0 = 3.0, y1 = 3.95, uv = s._uv, col = SIGN_COL[s.cat] || [0.3, 0.3, 0.3];
      for (var side = 0; side < 2; side++) {
        var o = side ? -0.06 : 0.06, nx = side ? -fx : fx, nz = side ? -fz : fz, sx = side ? -1 : 1;
        var P = function (dx, y, uu, vv) { return [cx + rx * dx * sx + fx * o, y, cz + rz * dx * sx + fz * o, nx, 0, nz, uu, vv, col, 8, 0, 0]; };
        solidM.quad(P(-w, y0, uv[0], uv[3]), P(w, y0, uv[2], uv[3]), P(w, y1, uv[2], uv[1]), P(-w, y1, uv[0], uv[1]));
      }
      var post = function (dx, dz2, y) { return [cx + dx, y, cz + dz2, 1, 0, 0, 0, 0, [0.15, 0.15, 0.16], 2, 0, 0]; };
      solidM.quad(post(-0.06, 0, 0), post(0.06, 0, 0), post(0.06, 0, y0), post(-0.06, 0, y0));
    });

    var prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS)); gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS)); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { state.glError = gl.getProgramInfoLog(prog); return; }
    gl.useProgram(prog);
    function upload(m) { var buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(m.v), gl.STATIC_DRAW); return { buf: buf, count: m.v.length / 14 }; }
    var flatG = upload(flatM), solidG = upload(solidM);
    state.triangles = (flatG.count + solidG.count) / 3;
    var attrs = [['aPos', 3, 0], ['aNorm', 3, 3], ['aUv', 2, 6], ['aCol', 3, 8], ['aKind', 1, 11], ['aExtra', 2, 12]].map(function (a) { return [gl.getAttribLocation(prog, a[0]), a[1], a[2]]; });
    function bind(g) { gl.bindBuffer(gl.ARRAY_BUFFER, g.buf); attrs.forEach(function (a) { if (a[0] < 0) return; gl.enableVertexAttribArray(a[0]); gl.vertexAttribPointer(a[0], a[1], gl.FLOAT, false, 56, a[2] * 4); }); }
    var U = {}; ['uProj', 'uView', 'uEye', 'uSun', 'uSky', 'uAtlas', 'uTime'].forEach(function (n) { U[n] = gl.getUniformLocation(prog, n); });
    if (atlas) {
      var tex = gl.createTexture(); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(U.uAtlas, 0);
    }
    var sky = [0.68, 0.78, 0.9], sun = [0.45, 0.62, 0.38], sl = Math.hypot(sun[0], sun[1], sun[2]);
    gl.uniform3f(U.uSun, sun[0] / sl, sun[1] / sl, sun[2] / sl); gl.uniform3f(U.uSky, sky[0], sky[1], sky[2]);

    // collision: buildings by 20 m grid cell
    var GRID = 20, cells = {};
    B.forEach(function (b, i) {
      var x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      b.ring.forEach(function (p) { x0 = Math.min(x0, p[0]); z0 = Math.min(z0, p[1]); x1 = Math.max(x1, p[0]); z1 = Math.max(z1, p[1]); });
      for (var gx = Math.floor(x0 / GRID); gx <= Math.floor(x1 / GRID); gx++) for (var gz = Math.floor(z0 / GRID); gz <= Math.floor(z1 / GRID); gz++) (cells[gx + ',' + gz] = cells[gx + ',' + gz] || []).push(i);
    });
    function solidAt(x, z, y) {
      var list = cells[Math.floor(x / GRID) + ',' + Math.floor(z / GRID)] || [];
      for (var i = 0; i < list.length; i++) { var b = B[list[i]]; if (y < b.h + 0.5 && inRing(x, z, b.ring)) return b; }
      return null;
    }

    var st = spec.start || { x: 0, z: 20, yaw: 0 };
    state.x = st.x; state.z = st.z; state.yaw = st.yaw;
    if (solidAt(state.x, state.z, 1.7)) { state.z += 8; }
    for (var back = 14; back > 0; back -= 2) {
      var bx = state.x - Math.sin(state.yaw) * back, bz = state.z + Math.cos(state.yaw) * back;
      if (!solidAt(bx, bz, 1.7)) { state.x = bx; state.z = bz; break; }
    }
    state.pitch = 0.12;

    var keys = {}, held = {};
    function press(key, ms) { held[key] = true; setTimeout(function () { held[key] = false; }, ms || 200); }
    addEventListener('keydown', function (e) {
      keys[e.code] = true;
      if (e.code === 'KeyF') { state.mode = state.mode === 'fly' ? 'walk' : 'fly'; if (state.mode === 'walk') state.y = 1.7; updateMode(); }
    });
    addEventListener('keyup', function (e) { keys[e.code] = false; });
    var drag = null;
    canvas.addEventListener('pointerdown', function (e) { drag = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); });
    canvas.addEventListener('pointermove', function (e) { if (!drag) return; state.yaw += (e.clientX - drag.x) * 0.005; state.pitch = Math.max(-1.3, Math.min(1.2, state.pitch - (e.clientY - drag.y) * 0.004)); drag = { x: e.clientX, y: e.clientY }; });
    canvas.addEventListener('pointerup', function () { drag = null; });
    var modeEl = document.getElementById('mode');
    function updateMode() { if (modeEl) modeEl.textContent = state.mode === 'fly' ? 'flying' : 'walking'; }
    updateMode();

    // minimap: drawn once, then the walker on top
    var mini = document.getElementById('minimap'), mctx = mini && mini.getContext('2d'), base = null, MS = 220, mscale = MS / (2 * ext);
    if (mctx) {
      base = document.createElement('canvas'); base.width = base.height = MS;
      var g = base.getContext('2d'), P = function (p) { return [(p[0] + ext) * mscale, (p[1] + ext) * mscale]; };
      g.fillStyle = '#5c5c58'; g.fillRect(0, 0, MS, MS);
      var poly = function (r, fill) { g.beginPath(); r.forEach(function (p, i) { var q = P(p); if (i) g.lineTo(q[0], q[1]); else g.moveTo(q[0], q[1]); }); g.closePath(); g.fillStyle = fill; g.fill(); };
      (spec.green || []).forEach(function (r) { poly(r, '#4a7a3e'); }); (spec.water || []).forEach(function (r) { poly(r, '#2f6a86'); });
      R.forEach(function (r) { g.beginPath(); r.line.forEach(function (p, i) { var q = P(p); if (i) g.lineTo(q[0], q[1]); else g.moveTo(q[0], q[1]); }); g.strokeStyle = r.path ? '#9a978c' : '#d8d6cf'; g.lineWidth = Math.max(0.6, r.w * mscale); g.stroke(); });
      B.forEach(function (b) { poly(b.ring, b.target ? '#e63946' : '#2b2d33'); });
    }

    var last = performance.now(), t0 = last;
    function frame(now) {
      var dt = Math.min(0.1, (now - last) / 1000); last = now;
      var k = function (c) { return keys[c] || held[c]; };
      var run = state.mode === 'walk' && (k('ShiftLeft') || k('ShiftRight')), speed = state.mode === 'fly' ? 28 : run ? 11 : 4.5;
      if (k('ArrowLeft')) state.yaw -= 1.6 * dt; if (k('ArrowRight')) state.yaw += 1.6 * dt;
      var fwd = (k('KeyW') || k('ArrowUp') ? 1 : 0) - (k('KeyS') || k('ArrowDown') ? 1 : 0), side = (k('KeyD') ? 1 : 0) - (k('KeyA') ? 1 : 0);
      if (fwd || side) {
        var dx = (Math.sin(state.yaw) * fwd + Math.cos(state.yaw) * side) * speed * dt, dz = (-Math.cos(state.yaw) * fwd + Math.sin(state.yaw) * side) * speed * dt;
        // slide along walls: try each axis on its own
        if (!solidAt(state.x + dx, state.z, state.y)) state.x += dx; else state.blocked++;
        if (!solidAt(state.x, state.z + dz, state.y)) state.z += dz; else state.blocked++;
      }
      if (state.mode === 'fly') { if (k('Space')) state.y += 18 * dt; if (k('ShiftLeft') || k('ShiftRight')) state.y = Math.max(1.7, state.y - 18 * dt); }
      var lim = ext * 1.5; state.x = Math.max(-lim, Math.min(lim, state.x)); state.z = Math.max(-lim, Math.min(lim, state.z));

      var w = canvas.clientWidth, h = canvas.clientHeight;
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      gl.viewport(0, 0, w, h);
      gl.clearColor(sky[0], sky[1], sky[2], 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniformMatrix4fv(U.uProj, false, perspective(1.15, w / Math.max(1, h), 0.3, 3000));
      gl.uniformMatrix4fv(U.uView, false, lookDir([state.x, state.y, state.z], state.yaw, state.pitch));
      gl.uniform3f(U.uEye, state.x, state.y, state.z); gl.uniform1f(U.uTime, (now - t0) / 1000);
      gl.enable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
      // flat layers in order, not writing depth, so later layers lie on earlier ones without fighting
      gl.depthMask(false); gl.depthFunc(gl.ALWAYS); bind(flatG); gl.drawArrays(gl.TRIANGLES, 0, flatG.count);
      gl.depthMask(true); gl.depthFunc(gl.LESS); bind(solidG); gl.drawArrays(gl.TRIANGLES, 0, solidG.count);
      var err = gl.getError(); if (err) state.glError = 'GL error ' + err;
      state.frames++;

      // the nearest named place, for the HUD
      var near = null;
      signs.forEach(function (s) { var d = Math.hypot(s.px - state.x, s.pz - state.z); if (!near || d < near.d) near = { name: s.name, cat: s.cat, d: d }; });
      state.nearest = near && near.d < 60 ? near.name : null;
      var hud = document.getElementById('near');
      if (hud) hud.textContent = near && near.d < 60 ? (SIGN_ICON[near.cat] || '') + ' ' + near.name + ' · ' + Math.round(near.d) + ' m' : '';
      if (mctx) {
        mctx.drawImage(base, 0, 0);
        var mx = (state.x + ext) * mscale, mz = (state.z + ext) * mscale;
        mctx.save(); mctx.translate(mx, mz); mctx.rotate(state.yaw);
        mctx.beginPath(); mctx.moveTo(0, -7); mctx.lineTo(5, 6); mctx.lineTo(-5, 6); mctx.closePath(); mctx.fillStyle = '#ffd166'; mctx.fill(); mctx.restore();
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  window.ChandraCity = { mount: mount, triangulate: triangulate };
})();
