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
  function triangulate(r, strict, diagnostics) {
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
    else if (strict) throw new Error('city polygon cannot be triangulated without a fallback');
    else {
      if (diagnostics) diagnostics.fallbacks++;
      for (var f = 1; f + 1 < idx.length; f++) out.push(idx[0], idx[f], idx[f + 1]);
    }
    return out;
  }

  // ── geometry: 14 floats a vertex = pos3 normal3 uv2 colour3 kind1 extra2 (height, seed) ───────────────────────────
  function Mesh(limit) { this.v = []; this.limit = limit; }
  Mesh.prototype.vert = function (x, y, z, nx, ny, nz, u, w, c, kind, h, seed) {
    if (this.limit && ++this.limit.vertices > this.limit.max) throw new Error('city geometry exceeds the vertex limit');
    this.v.push(x, y, z, nx, ny, nz, u, w, c[0], c[1], c[2], kind, h, seed);
  };
  Mesh.prototype.tri = function (a, b, c) { for (var i = 0; i < 3; i++) { var p = [a, b, c][i]; this.vert.apply(this, p); } };
  Mesh.prototype.quad = function (p0, p1, p2, p3) { this.tri(p0, p1, p2); this.tri(p0, p2, p3); };
  function flat(mesh, ring, y, col, kind, strict) {
    var t = triangulate(ring, strict, mesh.limit);
    for (var i = 0; i < t.length; i += 3) for (var k = 0; k < 3; k++) { var p = ring[t[i + k]]; mesh.vert(p[0], y, p[1], 0, 1, 0, p[0], p[1], col, kind, 0, 0); }
  }
  // a street-like strip laid on the ground: cut into pieces of at most 5 m so it follows the slope (G gives the ground
  // height at x, z; y lifts it a little above the ground)
  function strip(mesh, line, w, y, col, kind, G) {
    var u = 0;
    G = G || function () { return 0; };
    for (var i = 1; i < line.length; i++) {
      var a = line[i - 1], b = line[i], dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz) || 1, nx = -dz / L * w / 2, nz = dx / L * w / 2;
      var pieces = Math.max(1, Math.ceil(L / 5));
      var P = function (x, z, uu, vv) { return [x, G(x, z) + y, z, 0, 1, 0, uu, vv, col, kind, w, 0]; };
      for (var q0 = 0; q0 < pieces; q0++) {
        var t0 = q0 / pieces, t1 = (q0 + 1) / pieces, ax = a[0] + dx * t0, az = a[1] + dz * t0, bx = a[0] + dx * t1, bz = a[1] + dz * t1;
        mesh.quad(P(ax + nx, az + nz, u + L * t0, 1), P(bx + nx, bz + nz, u + L * t1, 1), P(bx - nx, bz - nz, u + L * t1, 0), P(ax - nx, az - nz, u + L * t0, 0));
      }
      u += L;
    }
    // round the joints and ends so streets meet without gaps
    for (var j = 0; j < line.length; j++) {
      var c = line[j], r = w / 2, s = 8;
      for (var q = 0; q < s; q++) {
        var a0 = q / s * Math.PI * 2, a1 = (q + 1) / s * Math.PI * 2;
        var cx0 = c[0] + Math.cos(a0) * r, cz0 = c[1] + Math.sin(a0) * r, cx1 = c[0] + Math.cos(a1) * r, cz1 = c[1] + Math.sin(a1) * r;
        mesh.tri([c[0], G(c[0], c[1]) + y, c[1], 0, 1, 0, 0, 0.5, col, kind, w, 0], [cx0, G(cx0, cz0) + y, cz0, 0, 1, 0, 0, 0.5, col, kind, w, 0], [cx1, G(cx1, cz1) + y, cz1, 0, 1, 0, 0, 0.5, col, kind, w, 0]);
      }
    }
  }
  // the ground as a draped grid: heights from the city's elevation grid, parks painted into its colours
  var PARK = [0.3, 0.47, 0.26], PAVED = [0.42, 0.42, 0.4];
  function terrain(mesh, grid, greenAt) {
    var n = grid.size, h = grid.h, step = (2 * grid.halfM) / (n - 1), x0 = -grid.halfM;
    var H = function (i, j) { return h[Math.max(0, Math.min(n - 1, j)) * n + Math.max(0, Math.min(n - 1, i))]; };
    var cache = new Array(n * n);
    var V = function (i, j) {
      var k = j * n + i;
      if (cache[k]) return cache[k];
      var x = x0 + i * step, z = x0 + j * step, nx = H(i - 1, j) - H(i + 1, j), nz = H(i, j - 1) - H(i, j + 1), ny = 2 * step, L = Math.hypot(nx, ny, nz);
      return (cache[k] = [x, H(i, j), z, nx / L, ny / L, nz / L, x, z, greenAt && greenAt[k] ? PARK : PAVED, 0, 0, 0]);
    };
    for (var j = 0; j < n - 1; j++) for (var i = 0; i < n - 1; i++) mesh.quad(V(i, j), V(i + 1, j), V(i + 1, j + 1), V(i, j + 1));
  }
  var FACADES = [[0.72, 0.69, 0.64], [0.62, 0.6, 0.58], [0.66, 0.46, 0.38], [0.78, 0.74, 0.66], [0.55, 0.57, 0.6], [0.7, 0.62, 0.52], [0.5, 0.52, 0.56], [0.82, 0.8, 0.76]];
  // a building stands on the lowest ground under its outline (b.base): on a slope its uphill walls go into the ground
  // instead of leaving a gap downhill; storeys are counted from that base
  // aoWall(x, y, z, nx, nz) → 0–1, how much sky a point on a wall sees (baked ambient occlusion), or none (all 1)
  function building(mesh, b, id, aoWall, strict) {
    var r = b.ring, h = b.h, base = b.base || 0, seed = hash(id);
    var col = b.col ? b.col : b.target ? [0.74, 0.36, 0.3] : h > 40 ? [0.42 + seed * 0.12, 0.5 + seed * 0.1, 0.58 + seed * 0.08] : FACADES[Math.floor(seed * FACADES.length)];
    var u = 0, n = r.length;
    // a wall is cut at 8 m when taller, so the darkening at its foot is not stretched over its whole height
    var rows = h > 10 ? [0, 8, h] : [0, h];
    for (var i = 0; i < n; i++) {
      var a = r[i], c = r[(i + 1) % n], dx = c[0] - a[0], dz = c[1] - a[1], L = Math.hypot(dx, dz);
      if (L < 0.05) continue;
      var nx = dz / L, nz = -dx / L;   // outward for a ring with positive area() (see city-data.js)
      var V = function (x, y, z, uu) { var o = aoWall ? aoWall(x, base + y, z, nx, nz) : 1; return [x, base + y, z, nx * o, 0, nz * o, uu, y, col, 1, h, seed]; };
      for (var q = 0; q + 1 < rows.length; q++) mesh.quad(V(a[0], rows[q], a[1], u), V(c[0], rows[q], c[1], u + L), V(c[0], rows[q + 1], c[1], u + L), V(a[0], rows[q + 1], a[1], u));
      u += L;
    }
    var roof = [col[0] * 0.62, col[1] * 0.62, col[2] * 0.64];
    var t = triangulate(r, strict, mesh.limit);
    for (var k = 0; k < t.length; k += 3) for (var m = 0; m < 3; m++) { var p = r[t[k + m]]; mesh.vert(p[0], base + h, p[1], 0, 1, 0, p[0], p[1], roof, 2, h, seed); }
  }

  // ── shaders ────────────────────────────────────────────────────────────────────────────────────────────────────
  var VS = [
    'attribute vec3 aPos; attribute vec3 aNorm; attribute vec2 aUv; attribute vec3 aCol; attribute float aKind; attribute vec2 aExtra;',
    'uniform mat4 uProj; uniform mat4 uView; uniform mat4 uLight;',
    'varying vec3 vPos; varying vec3 vNorm; varying vec2 vUv; varying vec3 vCol; varying float vKind; varying vec2 vExtra; varying vec4 vLight;',
    'void main(){ vPos=aPos; vNorm=aNorm; vUv=aUv; vCol=aCol; vKind=aKind; vExtra=aExtra; vLight=uLight*vec4(aPos,1.0); gl_Position=uProj*uView*vec4(aPos,1.0); }'].join('\n');
  // the shadow pass: depth seen from the sun, packed into RGBA (WebGL 1 has no depth texture without an extension)
  var SVS = 'attribute vec3 aPos; uniform mat4 uLight; void main(){ gl_Position = uLight*vec4(aPos,1.0); }';
  var SFS = ['precision highp float;',
    'void main(){ vec4 e = fract(gl_FragCoord.z * vec4(1.0, 255.0, 65025.0, 16581375.0)); e -= e.yzww * vec4(1.0/255.0, 1.0/255.0, 1.0/255.0, 0.0); gl_FragColor = e; }'].join('\n');
  var FS = [
    'precision highp float;',
    'varying vec3 vPos; varying vec3 vNorm; varying vec2 vUv; varying vec3 vCol; varying float vKind; varying vec2 vExtra; varying vec4 vLight;',
    'uniform sampler2D uShadow; uniform float uShadowOn; uniform float uShadowTexel;',
    'float unpackD(vec4 e){ return dot(e, vec4(1.0, 1.0/255.0, 1.0/65025.0, 1.0/16581375.0)); }',
    // 1 = in sunlight, 0 = in shadow; a 3x3 percentage-closer filter softens the edges
    'float sunlit(float ndl){ if (uShadowOn < 0.5) return 1.0; vec3 p = vLight.xyz / vLight.w * 0.5 + 0.5; if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0 || p.z > 1.0) return 1.0;',
    '  float bias = 0.0008 + 0.003*(1.0 - ndl); float s = 0.0; for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) s += step(p.z - bias, unpackD(texture2D(uShadow, p.xy + vec2(float(i), float(j))*uShadowTexel)));',
    '  return s / 9.0; }',
    'uniform vec3 uEye; uniform vec3 uSun; uniform vec3 uSky; uniform sampler2D uAtlas; uniform float uTime;',
    'uniform float uAmb; uniform float uSunAmt; uniform vec2 uFog; uniform float uWet; uniform float uNight;',
    'uniform float uPass; uniform float uDepthFar;',
    'float h21(vec2 p){ p = mod(p, 251.0); vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }',
    'void main(){',
    // ambient occlusion rides in the normal's length (baked at load: 1 = open sky, less where buildings hide it)
    '  vec3 c = vCol; float ao = clamp(length(vNorm), 0.0, 1.0); vec3 n = vNorm / max(ao, 0.001); float k = vKind;',
    '  float ndl = max(dot(n, uSun), 0.0); float sl = sunlit(ndl);',
    // render passes for a take: 1 clay (grey forms, sun shading only), 2 depth (near white, far black)
    '  if (uPass > 1.5) { float dd = 1.0 - clamp(log(1.0 + distance(vPos, uEye)) / log(1.0 + uDepthFar), 0.0, 1.0); gl_FragColor = vec4(vec3(dd), 1.0); return; }',
    '  if (uPass > 0.5) { float sh = 0.36*ao + 0.64*ndl*sl; vec3 g = vec3(0.76) * sh; if (k > 2.5 && k < 7.5) g *= 0.82; gl_FragColor = vec4(g, 1.0); return; }',
    // ambient from the sky dome (a little more from above), dimmed where buildings hide the sky; the sun only where it reaches
    '  float light = uAmb*ao*(0.82 + 0.18*n.y) + 0.62*uSunAmt*ndl*sl;',
    '  if (k > 0.5 && k < 1.5) {',                      // walls: storeys of windows, a glass shopfront at street level
    '    float fw = 3.1, fh = 3.4; float y = vUv.y; float H = vExtra.x;',
    '    vec2 cell = vec2(vUv.x/fw, (y-0.4)/fh); vec2 f = fract(cell);',
    '    if (y < 3.6) {',
    '      float mull = step(0.06, fract(vUv.x/4.2)) * step(fract(vUv.x/4.2), 0.94);',
    '      if (y > 0.45 && y < 3.1 && mull > 0.5) { c = mix(vec3(0.16,0.2,0.24), vec3(0.95,0.85,0.6), step(0.55, h21(vec2(floor(vUv.x/4.2), floor(vExtra.y*97.0))))*0.45); light = 1.0; }',
    '      else c *= 0.72;',
    '    } else if (y < H - 0.9 && f.x > 0.18 && f.x < 0.82 && f.y > 0.22 && f.y < 0.8) {',
    '      float lit = step(0.8 - 0.45*uNight, h21(floor(cell) + floor(vExtra.y*61.0)));',
    // glass reflects more sky at grazing angles (Fresnel), and the sun where it is lit
    '      float fres = pow(1.0 - abs(dot(normalize(uEye - vPos), n)), 3.0);',
    '      vec3 glass = mix(vec3(0.2,0.26,0.32), uSky*0.9, 0.3 + 0.2*h21(floor(cell)) + 0.5*fres);',
    '      glass += vec3(1.0,0.95,0.85)*0.35*uSunAmt*sl*pow(max(dot(reflect(normalize(vPos - uEye), n), uSun), 0.0), 40.0);',
    '      c = mix(glass, vec3(1.0,0.86,0.58), lit); if (lit > 0.5) light = 1.0;',
    '    }',
    '    if (y > H - 0.6) c *= 0.82;',                    // parapet
    '  } else if (k > 1.5 && k < 2.5) {',                // roofs: gravel with vents
    '    c *= 0.92 + 0.08*h21(floor(vUv*1.5));',
    '  } else if (k > 2.5 && k < 3.5) {',                // asphalt
    '    c = vec3(0.19,0.19,0.21) * (0.92 + 0.08*h21(floor(vUv*2.0))); c = mix(c, c*0.55 + uSky*0.22, uWet);',
    '  } else if (k > 6.5 && k < 7.5) {',                // centre line: dashed yellow
    '    if (fract(vUv.x/6.0) > 0.55) discard; c = vec3(0.95,0.78,0.2); light = 1.0;',
    '  } else if (k > 7.5 && k < 8.5) {',                // sign board face: the name from the atlas
    '    vec4 t = texture2D(uAtlas, vUv); c = t.rgb; light = 1.0;',
    '  } else if (k > 9.5 && k < 11.5) {',               // a lit lamp (10) or a beacon (11): its own colour, not shaded
    '    light = 1.0;',
    '  } else if (k > 8.5 && k < 9.5) {',                // car paint and glass: a little sky in it
    '    c = mix(c, uSky, 0.1 + 0.22*max(n.y, 0.0));',
    '  } else if (k > 5.5 && k < 6.5) {',                // water
    '    c = mix(vec3(0.12,0.3,0.42), uSky, 0.18 + 0.08*sin(vPos.x*0.6 + uTime) * sin(vPos.z*0.5 - uTime*0.7)); light = 1.0;',
    '  }',
    '  c *= light;',
    '  float d = distance(vPos, uEye);',
    '  float fogK = smoothstep(uFog.x, uFog.y, d); if (k > 10.5 && k < 11.5) fogK *= 0.3;',   // beacons are seen across the city
    '  c = mix(c, uSky, fogK);',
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

  // ── traffic: cars on the streets, people on the sidewalks ─────────────────────────────────────────────────────
  // Moved on the CPU each frame along the real street lines. At a street's end an agent turns onto another street
  // sharing that end (ends snapped to 2 m: tiles cut streets at their borders), else turns back. Cars drive on the
  // right, at a speed by street type, and slow behind the car ahead in their lane. People keep to one side of a street,
  // a sidewalk's width from the kerb, and gather where the shops are.
  function makeTraffic(R, signs, seed, start, G, lightGreen) {
    G = G || function () { return 0; };
    var st = seed >>> 0 || 1;
    function rnd() { st = (st + 0x6d2b79f5) >>> 0; var t = st; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
    var roads = [];
    R.forEach(function (r) {
      var cum = [0];
      for (var i = 1; i < r.line.length; i++) cum.push(cum[i - 1] + Math.hypot(r.line[i][0] - r.line[i - 1][0], r.line[i][1] - r.line[i - 1][1]));
      if (cum[cum.length - 1] >= 3) roads.push({ line: r.line, cum: cum, L: cum[cum.length - 1], w: r.w, major: r.major, path: r.path });
    });
    var drive = roads.filter(function (r) { return !r.path && r.w >= 5; }), walk = roads;
    function key(p) { return Math.round(p[0] / 2) + ',' + Math.round(p[1] / 2); }
    function graph(list) {
      var g = {};
      list.forEach(function (r, i) { [0, 1].forEach(function (e) { var k = key(e ? r.line[r.line.length - 1] : r.line[0]); (g[k] = g[k] || []).push({ i: i, end: e }); }); });
      return g;
    }
    var gD = graph(drive), gW = graph(walk);
    function at(r, s) {
      var i = 1; while (i < r.cum.length - 1 && r.cum[i] < s) i++;
      var a = r.line[i - 1], b = r.line[i], seg = r.cum[i] - r.cum[i - 1] || 1, u = Math.max(0, Math.min(1, (s - r.cum[i - 1]) / seg));
      return { x: a[0] + (b[0] - a[0]) * u, z: a[1] + (b[1] - a[1]) * u, dx: (b[0] - a[0]) / seg, dz: (b[1] - a[1]) / seg };
    }
    function advance(a, list, g, dist) {
      a.s += a.dir * dist;
      var r = list[a.r];
      if (a.s >= 0 && a.s <= r.L) return;
      var atEnd = a.s > r.L, node = key(atEnd ? r.line[r.line.length - 1] : r.line[0]);
      var opts = (g[node] || []).filter(function (o) { return o.i !== a.r; });
      if (opts.length) { var o = opts[Math.floor(rnd() * opts.length)]; a.r = o.i; a.dir = o.end === 0 ? 1 : -1; a.s = o.end === 0 ? 0 : list[o.i].L; }
      else { a.dir = -a.dir; a.s = Math.max(0, Math.min(r.L, a.s)); }
    }
    // streets near where the walk starts get six times their share, so the traffic is where you are
    var sx0 = start ? start.x : 0, sz0 = start ? start.z : 0;
    function weight(r) { if (r.wt == null) { r.wt = r.L; for (var k = 0; k < r.line.length; k++) if (Math.hypot(r.line[k][0] - sx0, r.line[k][1] - sz0) < 250) { r.wt = r.L * 6; break; } } return r.wt; }
    function pick(list) { var tot = 0; list.forEach(function (r) { tot += weight(r); }); var x = rnd() * tot; for (var i = 0; i < list.length; i++) { x -= weight(list[i]); if (x <= 0) return i; } return list.length - 1; }
    var BUSPAINT = [[0.85, 0.2, 0.15], [0.15, 0.45, 0.25], [0.95, 0.75, 0.15], [0.2, 0.35, 0.65]];
    var HAIR = [[0.08, 0.06, 0.05], [0.3, 0.18, 0.1], [0.55, 0.4, 0.22], [0.8, 0.7, 0.45], [0.5, 0.5, 0.52]];
    var PAINT = [[0.85, 0.85, 0.86], [0.12, 0.12, 0.13], [0.55, 0.57, 0.6], [0.72, 0.12, 0.12], [0.15, 0.25, 0.5], [0.95, 0.78, 0.15], [0.3, 0.42, 0.32], [0.9, 0.9, 0.88], [0.4, 0.4, 0.42]];
    var SHIRT = [[0.85, 0.3, 0.25], [0.2, 0.35, 0.7], [0.9, 0.9, 0.88], [0.15, 0.15, 0.17], [0.3, 0.6, 0.35], [0.95, 0.75, 0.2], [0.6, 0.35, 0.6], [0.45, 0.55, 0.65]];
    var PANTS = [[0.15, 0.2, 0.35], [0.12, 0.12, 0.13], [0.45, 0.4, 0.32], [0.3, 0.3, 0.32]];
    var SKIN = [[0.96, 0.8, 0.66], [0.85, 0.65, 0.48], [0.62, 0.43, 0.3], [0.42, 0.28, 0.19]];
    var lenD = 0, lenW = 0; drive.forEach(function (r) { lenD += r.L; }); walk.forEach(function (r) { lenW += r.L; });
    var cars = [], people = [];
    if (drive.length) for (var c = 0, nc = Math.min(140, Math.round(lenD / 55)); c < nc; c++) {
      var ri = pick(drive), major = drive[ri].major;
      var base = major ? 10 + rnd() * 4 : 6 + rnd() * 3;
      var roll = rnd(), type = major && roll < 0.08 ? 'bus' : roll < 0.2 ? 'van' : 'car';
      if (type === 'bus') base = Math.min(base, 9);
      cars.push({ r: ri, s: rnd() * drive[ri].L, dir: rnd() < 0.5 ? 1 : -1, v: base, base: base, type: type, len: type === 'bus' ? 11 : type === 'van' ? 5.2 : 4.4,
        col: type === 'bus' ? BUSPAINT[Math.floor(rnd() * BUSPAINT.length)] : PAINT[Math.floor(rnd() * PAINT.length)] });
    }
    // people: half near a shop or place (on the street nearest it), half anywhere
    var nearShop = [];
    signs.forEach(function (s) {
      var best = null;
      walk.forEach(function (r, i) { for (var k = 0; k < r.line.length; k++) { var d = Math.hypot(r.line[k][0] - s.x, r.line[k][1] - s.z); if (d < 60 && (!best || d < best.d)) best = { i: i, s: r.cum[k], d: d }; } });
      if (best) nearShop.push(best);
    });
    if (walk.length) for (var p = 0, np = Math.min(360, Math.round(lenW / 18)); p < np; p++) {
      var spot = nearShop.length && rnd() < 0.5 ? nearShop[Math.floor(rnd() * nearShop.length)] : null;
      var wi = spot ? spot.i : pick(walk);
      people.push({ r: wi, s: spot ? Math.max(0, Math.min(walk[wi].L, spot.s + (rnd() - 0.5) * 30)) : rnd() * walk[wi].L, dir: rnd() < 0.5 ? 1 : -1, v: 1.05 + rnd() * 0.55,
        side: rnd() < 0.5 ? 1 : -1, phase: rnd() * 6.28, hair: HAIR[Math.floor(rnd() * HAIR.length)], tall: 0.92 + rnd() * 0.16, shirt: SHIRT[Math.floor(rnd() * SHIRT.length)], pants: PANTS[Math.floor(rnd() * PANTS.length)], skin: SKIN[Math.floor(rnd() * SKIN.length)] });
    }
    // ── junctions and traffic lights ─────────────────────────────────────────────────────────────────────────────
    // A junction is where two or more drivable streets cross or meet, found by geometry: the map's lines are simplified,
    // so two straight streets usually cross with no shared vertex (a shared-vertex test found 14 junctions in the Union
    // Square grid). Segments are tested pairwise within 25 m cells; crossings within 8 m are one junction (a divided road
    // crosses twice). A meeting point with fewer than three arms, or whose arms all run one way (a bend, a fork), gets no
    // light. Arms are put in two groups by direction relative to the first arm, so a grid turned off north (downtown
    // Seattle) works like a straight one; the groups take turns: green, yellow, then red while the other has its green.
    // Only junctions within 450 m of the start get lights (90 at most).
    var GREEN = lightGreen || 18, YELLOW = 3, CYCLE = 2 * (GREEN + YELLOW), CELL = 25;
    var cellsJ = {}, segs = [];
    drive.forEach(function (r, ri) {
      for (var i = 1; i < r.line.length; i++) {
        var a = r.line[i - 1], b = r.line[i], sg = { ri: ri, i: i, a: a, b: b };
        if (Math.min(Math.hypot(a[0] - sx0, a[1] - sz0), Math.hypot(b[0] - sx0, b[1] - sz0)) > 520) continue;
        segs.push(sg);
        for (var gx = Math.floor(Math.min(a[0], b[0]) / CELL); gx <= Math.floor(Math.max(a[0], b[0]) / CELL); gx++)
          for (var gz = Math.floor(Math.min(a[1], b[1]) / CELL); gz <= Math.floor(Math.max(a[1], b[1]) / CELL); gz++) (cellsJ[gx + ',' + gz] = cellsJ[gx + ',' + gz] || []).push(sg);
      }
    });
    var hits = [], seenPair = {};
    Object.keys(cellsJ).forEach(function (ck) {
      var list = cellsJ[ck];
      for (var p = 0; p < list.length; p++) for (var q = p + 1; q < list.length; q++) {
        var A = list[p], Bs = list[q];
        if (A.ri === Bs.ri) continue;
        var pk = A.ri + ':' + A.i + '|' + Bs.ri + ':' + Bs.i;
        if (seenPair[pk]) continue; seenPair[pk] = 1;
        var rx = A.b[0] - A.a[0], rz = A.b[1] - A.a[1], sx = Bs.b[0] - Bs.a[0], sz = Bs.b[1] - Bs.a[1], den = rx * sz - rz * sx;
        if (Math.abs(den) < 1e-6) continue;   // parallel
        var qx = Bs.a[0] - A.a[0], qz = Bs.a[1] - A.a[1], t = (qx * sz - qz * sx) / den, u = (qx * rz - qz * rx) / den;
        var la = Math.hypot(rx, rz), lb = Math.hypot(sx, sz), ea = 1 / la, eb = 1 / lb;   // 1 m of slack at the ends (T-junctions)
        if (t < -ea || t > 1 + ea || u < -eb || u > 1 + eb) continue;
        t = Math.max(0, Math.min(1, t)); u = Math.max(0, Math.min(1, u));
        var ra = drive[A.ri], rb = drive[Bs.ri];
        hits.push({ x: A.a[0] + rx * t, z: A.a[1] + rz * t, occ: [{ ri: A.ri, s: ra.cum[A.i - 1] + la * t }, { ri: Bs.ri, s: rb.cum[Bs.i - 1] + lb * u }] });
      }
    });
    // crossings within 8 m are one junction; each street appears once, at its crossing nearest the junction's centre
    var junctions = [], used = new Array(hits.length);
    hits.forEach(function (h, hi) {
      if (used[hi]) return;
      var group = [h]; used[hi] = true;
      for (var k2 = hi + 1; k2 < hits.length; k2++) if (!used[k2] && Math.hypot(hits[k2].x - h.x, hits[k2].z - h.z) < 8) { group.push(hits[k2]); used[k2] = true; }
      var cx = 0, cz = 0; group.forEach(function (g) { cx += g.x / group.length; cz += g.z / group.length; });
      var d0 = Math.hypot(cx - sx0, cz - sz0);
      if (d0 > 450) return;
      var byRoad = {};
      group.forEach(function (g) { g.occ.forEach(function (o) { var r = drive[o.ri], pt = at(r, o.s), dd = Math.hypot(pt.x - cx, pt.z - cz); if (!byRoad[o.ri] || dd < byRoad[o.ri].dd) byRoad[o.ri] = { ri: o.ri, s: o.s, dd: dd }; }); });
      var occ = Object.keys(byRoad).map(function (k3) { return byRoad[k3]; }), arms = [];
      occ.forEach(function (o) {
        var r = drive[o.ri], pt = at(r, o.s);
        if (o.s > 3) arms.push({ dx: -pt.dx, dz: -pt.dz, w: r.w, ri: o.ri });          // the arm back along the street
        if (o.s < r.L - 3) arms.push({ dx: pt.dx, dz: pt.dz, w: r.w, ri: o.ri });      // the arm on along it
      });
      if (arms.length < 3) return;
      arms.forEach(function (a) { a.ang = Math.atan2(a.dz, a.dx); });
      arms.forEach(function (a) { var d = Math.abs(((a.ang - arms[0].ang) % Math.PI + Math.PI) % Math.PI); a.axis = d < Math.PI / 4 || d > 3 * Math.PI / 4 ? 0 : 1; });
      if (!arms.some(function (a) { return a.axis === 1; })) return;
      junctions.push({ x: cx, z: cz, arms: arms, occ: occ, off: rnd() * CYCLE, d: d0 });
    });
    junctions.sort(function (p, q) { return p.d - q.d; }); junctions.length = Math.min(junctions.length, 90);
    junctions.forEach(function (j, ji) {
      j.crossW = {};
      [0, 1].forEach(function (ax) { var w = 0; j.arms.forEach(function (a) { if (a.axis !== ax) w = Math.max(w, a.w); }); j.crossW[ax] = w; });
      j.occ.forEach(function (o) {
        var arm = j.arms.filter(function (a) { return a.ri === o.ri; })[0];
        if (!arm) return;
        var r = drive[o.ri]; (r.jl = r.jl || []).push({ s: o.s, j: ji, axis: arm.axis, crossW: j.crossW[arm.axis] });
      });
    });
    // A tuned plan (Chandra's, from the simulator) replaces a junction's fixed timing: two phases, each green → amber 3 s
    // → all-red 1 s, the plan's split of the green, its cycle and offset — the simulator's signalPlan()/lightAt().
    function planLight(pl, axis, t) {
      var phase = pl.flip ? 1 - axis : axis, u = (((t + pl.offset) % pl.cycle) + pl.cycle) % pl.cycle;
      for (var i = 0; i < pl.steps.length; i++) { var st = pl.steps[i]; if (u < st.dur) return st.phase === phase ? st.state : 'r'; u -= st.dur; }
      return 'r';
    }
    function light(j, axis, t) {
      if (j.plan) return planLight(j.plan, axis, t);
      var tt = (t + j.off) % CYCLE;
      if (axis === 0) return tt < GREEN ? 'g' : tt < GREEN + YELLOW ? 'y' : 'r';
      return tt < GREEN + YELLOW ? 'r' : tt < 2 * GREEN + YELLOW ? 'g' : 'y';
    }
    // the next light ahead on this street: distance to its stop line, and whether to stop there
    function stopAhead(r, s, dir, t, stopBack) {
      var best = null;
      (r.jl || []).forEach(function (it) {
        var ahead = (it.s - s) * dir;
        if (ahead <= 0) return;
        var d = ahead - (it.crossW / 2 + stopBack);
        if (!best || d < best.d) best = { d: d, state: light(junctions[it.j], it.axis, t) };
      });
      return best;
    }

    // Match the plan's lights to these junctions by position (≤ 20 m); phase 0 goes to whichever of the junction's two
    // axes lies along the plan's phase-0 street. Junctions with no light in the plan keep their fixed timing.
    function applyPlan(lights) {
      var n = 0;
      junctions.forEach(function (j) {
        j.plan = null;
        var best = null;
        (lights || []).forEach(function (L) { var d = Math.hypot(L.x - j.x, L.z - j.z); if (d <= 20 && (!best || d < best.d)) best = { d: d, L: L }; });
        if (!best) return;
        var L = best.L, green = L.cycle - 2 * (3 + 1);
        if (!(green >= 8)) return;
        var a0 = j.arms[0].ang, d = Math.abs((((a0 - L.axis) % Math.PI) + Math.PI) % Math.PI), along = d < Math.PI / 4 || d > 3 * Math.PI / 4;
        var g0 = green * L.split;
        j.plan = { cycle: L.cycle, offset: L.offset || 0, flip: !along, split: L.split,
          steps: [{ phase: 0, state: 'g', dur: g0 }, { phase: 0, state: 'y', dur: 3 }, { phase: 0, state: 'r', dur: 1 },
                  { phase: 1, state: 'g', dur: green - g0 }, { phase: 1, state: 'y', dur: 3 }, { phase: 1, state: 'r', dur: 1 }] };
        n++;
      });
      return n;
    }
    var T = { applyPlan: applyPlan, lightAtTime: light, cars: cars, people: people, junctions: junctions, carTravel: 0, walkTravel: 0, t: 0, redStopped: 0, redStopSeconds: 0, waiting: 0, waitSeconds: 0, yielding: 0,
      maxVerts: (cars.length * 11 * 12 + people.length * 7 * 12 + junctions.reduce(function (n, j) { return n + j.arms.length * 5; }, 0) * 36) * 3 + 3 };
    T.light = function (j, axis) { return light(j, axis, T.t); };
    // where a person is now (for screenshots): the same placement fill() draws
    T.personAt = function (a) { var r = walk[a.r], p = at(r, a.s), off = r.path ? 0.6 : r.w / 2 + 1.7; return { x: p.x - p.dz * a.side * off, z: p.z + p.dx * a.side * off, fx: p.dx * a.dir, fz: p.dz * a.dir }; };
    T.update = function (dt, ex, ez) {
      T.t += dt;
      var redNow = 0, yieldNow = 0, waitNow = 0;
      cars.forEach(function (a) {
        var target = a.base, r = drive[a.r];
        cars.forEach(function (o) { if (o === a || o.r !== a.r || o.dir !== a.dir) return; var ahead = (o.s - a.s) * a.dir, gap = (a.len + o.len) / 2 + 1.5; if (ahead > 0 && ahead < gap + 5) target = Math.min(target, Math.max(0, (ahead - gap) * 1.6)); });
        // red: stop at the line; yellow: stop if there is room, else go through
        var st = stopAhead(r, a.s, a.dir, T.t, 4);
        // braking at a steady 3 m/s² reaches zero at the line (a speed proportional to the distance only creeps up to it)
        if (st && st.d > -1 && st.d < 35 && (st.state === 'r' || (st.state === 'y' && st.d > 6))) { target = Math.min(target, st.d < 0.4 ? 0 : Math.sqrt(6 * st.d)); if (a.v < 1) redNow++; }
        // you: a car brakes for the walker standing in its lane
        if (ex != null) {
          var p = at(r, a.s), fx = p.dx * a.dir, fz = p.dz * a.dir, off = Math.max(1.6, r.w / 4), cx = p.x - fz * off, cz = p.z + fx * off;
          var vx = ex - cx, vz = ez - cz, along = vx * fx + vz * fz, lat = Math.abs(vx * -fz + vz * fx);
          if (along > 0 && along < 14 && lat < 2.2) { target = Math.min(target, Math.max(0, (along - 4.5) * 1.2)); yieldNow++; }
        }
        a.v += (target - a.v) * Math.min(1, dt * 2.5);
        var d = a.v * dt; T.carTravel += d; advance(a, drive, gD, d);
      });
      // people walking along a street cross the side street when their own street's direction is green
      people.forEach(function (a) {
        var speed = a.v, r = walk[a.r];
        var st = r.jl ? stopAhead(r, a.s, a.dir, T.t, 1.5) : null;
        if (st && st.d > -0.3 && st.d < 1.2 && st.state !== 'g') { speed = 0; waitNow++; }
        var d = speed * dt; T.walkTravel += d; if (speed) a.phase += dt * speed * 5.5; advance(a, walk, gW, d);
      });
      T.redStopped = redNow; T.yielding = yieldNow; T.waiting = waitNow;
      if (redNow) T.redStopSeconds += dt; if (waitNow) T.waitSeconds += dt;
    };
    // a box around a centre, turned to face (fx, fz)
    var FACES = [[1, 0, 0, [[1, -1, -1], [1, -1, 1], [1, 1, 1], [1, 1, -1]]], [-1, 0, 0, [[-1, -1, -1], [-1, 1, -1], [-1, 1, 1], [-1, -1, 1]]],
      [0, 1, 0, [[-1, 1, -1], [1, 1, -1], [1, 1, 1], [-1, 1, 1]]], [0, -1, 0, [[-1, -1, -1], [-1, -1, 1], [1, -1, 1], [1, -1, -1]]],
      [0, 0, 1, [[-1, -1, 1], [-1, 1, 1], [1, 1, 1], [1, -1, 1]]], [0, 0, -1, [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1]]]];
    function box(arr, n, cx, cy, cz, fx, fz, hl, hh, hw, col, kind) {
      var rx = -fz, rz = fx;
      for (var f = 0; f < 6; f++) {
        var F = FACES[f], nx = F[0] * fx + F[2] * rx, ny = F[1], nz = F[0] * fz + F[2] * rz, q = F[3];
        var order = [0, 1, 2, 0, 2, 3];
        for (var k = 0; k < 6; k++) {
          var c = q[order[k]], o = n * 14;
          arr[o] = cx + fx * hl * c[0] + rx * hw * c[2]; arr[o + 1] = cy + hh * c[1]; arr[o + 2] = cz + fz * hl * c[0] + rz * hw * c[2];
          arr[o + 3] = nx; arr[o + 4] = ny; arr[o + 5] = nz; arr[o + 6] = 0; arr[o + 7] = 0;
          arr[o + 8] = col[0]; arr[o + 9] = col[1]; arr[o + 10] = col[2]; arr[o + 11] = kind; arr[o + 12] = 0; arr[o + 13] = 0;
          n++;
        }
      }
      return n;
    }
    var GLASS = [0.1, 0.13, 0.17], TYRE = [0.06, 0.06, 0.07], HEAD = [1, 0.96, 0.82], TAIL = [0.95, 0.08, 0.06];
    T.fill = function (arr, ex, ez) {
      var n = 0;
      cars.forEach(function (a) {
        var r = drive[a.r], p = at(r, a.s), fx = p.dx * a.dir, fz = p.dz * a.dir, off = Math.max(1.6, r.w / 4);
        var x = p.x - fz * off, z = p.z + fx * off;   // the right-hand lane: right of travel is (-fz, fx)
        if (Math.abs(x - ex) > 380 || Math.abs(z - ez) > 380) return;
        var gy = G(x, z), rx = -fz, rz = fx, half = a.len / 2;
        var at2 = function (along, lat) { return [x + fx * along + rx * lat, z + fz * along + rz * lat]; };
        var hw = a.type === 'bus' ? 1.25 : a.type === 'van' ? 0.95 : 0.9, wr = a.type === 'bus' ? 0.5 : 0.34, q;
        if (a.type === 'bus') {
          n = box(arr, n, x, gy + 1.75, z, fx, fz, half, 1.25, hw, a.col, 9);                      // body
          n = box(arr, n, x, gy + 2.15, z, fx, fz, half - 0.15, 0.45, hw + 0.02, GLASS, 9);          // a band of windows
        } else {
          n = box(arr, n, x, gy + 0.74, z, fx, fz, half, 0.32, hw, a.col, 9);                       // body
          var cl = a.type === 'van' ? half * 0.78 : half * 0.52, ch = a.type === 'van' ? 0.46 : 0.28;
          n = box(arr, n, x - fx * (a.type === 'van' ? -0.15 : 0.25), gy + 1.06 + ch, z - fz * (a.type === 'van' ? -0.15 : 0.25), fx, fz, cl, ch, hw - 0.1, a.type === 'van' ? a.col : GLASS, 9);   // cabin
        }
        // four wheels, a little outside the body
        [[half - wr - 0.45, 1], [half - wr - 0.45, -1], [-(half - wr - 0.45), 1], [-(half - wr - 0.45), -1]].forEach(function (w) {
          q = at2(w[0], w[1] * (hw + 0.04)); n = box(arr, n, q[0], gy + wr, q[1], fx, fz, wr, wr, 0.13, TYRE, 2);
        });
        // headlights at the front, taillights at the back (lit)
        var ly = a.type === 'bus' ? gy + 0.9 : gy + 0.8;
        [1, -1].forEach(function (sd) {
          q = at2(half + 0.02, sd * (hw - 0.28)); n = box(arr, n, q[0], ly, q[1], fx, fz, 0.03, 0.08, 0.15, HEAD, 10);
          q = at2(-half - 0.02, sd * (hw - 0.28)); n = box(arr, n, q[0], ly, q[1], fx, fz, 0.03, 0.08, 0.15, TAIL, 10);
        });
      });
      people.forEach(function (a) {
        var r = walk[a.r], p = at(r, a.s), fx = p.dx * a.dir, fz = p.dz * a.dir;
        var off = r.path ? 0.6 : r.w / 2 + 1.7, nx = -p.dz * a.side * off, nz = p.dx * a.side * off;
        var x = p.x + nx, z = p.z + nz;
        if (Math.abs(x - ex) > 200 || Math.abs(z - ez) > 200) return;
        var t = a.tall || 1, sw = Math.sin(a.phase) * 0.14, rx = -fz, rz = fx, bob = Math.abs(Math.cos(a.phase)) * 0.03 + G(x, z);
        // legs swing one way, arms the other, as people walk
        n = box(arr, n, x + rx * 0.1 + fx * sw, bob + 0.42 * t, z + rz * 0.1 + fz * sw, fx, fz, 0.09, 0.42 * t, 0.08, a.pants, 0);
        n = box(arr, n, x - rx * 0.1 - fx * sw, bob + 0.42 * t, z - rz * 0.1 - fz * sw, fx, fz, 0.09, 0.42 * t, 0.08, a.pants, 0);
        n = box(arr, n, x, bob + 1.15 * t, z, fx, fz, 0.12, 0.3 * t, 0.2, a.shirt, 0);
        n = box(arr, n, x + rx * 0.27 - fx * sw * 0.8, bob + 1.12 * t, z + rz * 0.27 - fz * sw * 0.8, fx, fz, 0.06, 0.29 * t, 0.06, a.shirt, 0);
        n = box(arr, n, x - rx * 0.27 + fx * sw * 0.8, bob + 1.12 * t, z - rz * 0.27 + fz * sw * 0.8, fx, fz, 0.06, 0.29 * t, 0.06, a.shirt, 0);
        n = box(arr, n, x, bob + 1.58 * t, z, fx, fz, 0.11, 0.12, 0.1, a.skin, 0);
        n = box(arr, n, x - fx * 0.02, bob + 1.58 * t + 0.13, z - fz * 0.02, fx, fz, 0.12, 0.04, 0.11, a.hair || [0.1, 0.08, 0.06], 0);
      });
      // signal heads: one per arm on the right-hand corner, facing the traffic coming in on that arm
      junctions.forEach(function (j) {
        if (Math.abs(j.x - ex) > 260 || Math.abs(j.z - ez) > 260) return;
        j.arms.forEach(function (a) {
          var back = j.crossW[a.axis] / 2 + 2.5, side = a.w / 2 + 1.3;
          var px = j.x + a.dx * back - a.dz * side, pz = j.z + a.dz * back + a.dx * side, gy = G(px, pz), s = light(j, a.axis, T.t);
          n = box(arr, n, px, gy + 2.4, pz, a.dx, a.dz, 0.07, 2.4, 0.07, POLE, 2);
          n = box(arr, n, px, gy + 4.3, pz, a.dx, a.dz, 0.16, 0.56, 0.2, POLE, 2);
          n = box(arr, n, px + a.dx * 0.17, gy + 4.68, pz + a.dz * 0.17, a.dx, a.dz, 0.03, 0.13, 0.12, s === 'r' ? RED : DIM, 10);
          n = box(arr, n, px + a.dx * 0.17, gy + 4.32, pz + a.dz * 0.17, a.dx, a.dz, 0.03, 0.13, 0.12, s === 'y' ? AMBER : DIM, 10);
          n = box(arr, n, px + a.dx * 0.17, gy + 3.96, pz + a.dz * 0.17, a.dx, a.dz, 0.03, 0.13, 0.12, s === 'g' ? GO : DIM, 10);
        });
      });
      return n;
    };
    var POLE = [0.16, 0.17, 0.18], RED = [1, 0.12, 0.08], AMBER = [1, 0.7, 0.05], GO = [0.15, 1, 0.45], DIM = [0.08, 0.08, 0.09];
    return T;
  }

  // What the sky, light, fog and precipitation look like for a forecast (an api.weather.gov hourly period). Pure.
  function weatherLook(w) {
    var now = (w && w.available !== false && w.now) || null;
    var t = String((now && now.shortForecast) || '').toLowerCase(), pop = now ? Number(now.pop || 0) / 100 : 0;
    var chance = /chance|slight|isolated|scattered/.test(t) ? 0.5 : 1;
    var thunder = /thunder|t-storm/.test(t);
    var snow = /blizzard|heavy snow/.test(t) ? 1 : /snow|flurr|sleet|wintry/.test(t) ? 0.6 : 0;
    var rain = /heavy rain|downpour/.test(t) ? 1 : thunder ? 0.8 : /rain|shower/.test(t) ? 0.45 : /drizzle/.test(t) ? 0.22 : 0;
    rain *= chance; snow *= chance;
    if (rain && pop) rain = Math.max(rain * 0.6, rain * Math.min(1, pop + 0.3));
    var cloud = /overcast/.test(t) ? 0.95 : /mostly cloudy/.test(t) ? 0.75 : /partly/.test(t) ? 0.4 : /cloudy/.test(t) ? 0.85 : /sunny|clear|fair/.test(t) ? 0.05 : 0.3;
    if (rain || snow || thunder) cloud = Math.max(cloud, 0.85);
    var fog = /dense fog/.test(t) ? 1 : /patchy fog|areas of fog/.test(t) ? 0.5 : /fog|mist/.test(t) ? 0.8 : /haze|smoke/.test(t) ? 0.4 : 0;
    var night = now ? (now.isDaytime === false ? 1 : 0) : 0;
    var lerp = function (a, b, k) { return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]; };
    var sky = night ? lerp([0.04, 0.06, 0.13], [0.1, 0.11, 0.14], cloud) : lerp([0.55, 0.72, 0.92], [0.62, 0.65, 0.7], cloud);
    if (!night && thunder) sky = lerp(sky, [0.33, 0.36, 0.42], 0.6);
    if (fog) sky = lerp(sky, night ? [0.16, 0.17, 0.19] : [0.78, 0.79, 0.81], fog * 0.8);
    var far = 760 - 620 * fog - 300 * Math.max(rain, snow), near = Math.max(15, 220 - 200 * fog - 140 * Math.max(rain, snow));
    // wind blows TOWARD (from + 180°); x east, z south
    var from = now && Number.isFinite(now.windFromDeg) ? now.windFromDeg : null, mps = now ? Number(now.windMps || 0) : 0;
    var to = from == null ? 0 : (from + 180) * Math.PI / 180;
    return { available: !!now, night: night, cloud: +cloud.toFixed(2), rain: +rain.toFixed(2), snow: +snow.toFixed(2), fog: +fog.toFixed(2), thunder: thunder,
      sky: sky, amb: night ? 0.3 : 0.42 + 0.16 * cloud, sunAmt: night ? 0 : 1 - 0.8 * cloud, wet: Math.max(rain, snow * 0.5),
      fogNear: Math.round(near), fogFar: Math.round(Math.max(near + 60, far)),
      windX: from == null ? 0 : +(Math.sin(to) * mps).toFixed(2), windZ: from == null ? 0 : +(-Math.cos(to) * mps).toFixed(2) };
  }
  var pendingWeather = null, applyWeather = null, pendingSignals = null, applySignals = null;
  function setSignals(p) { if (applySignals) applySignals(p); else pendingSignals = p; }
  // A route from a to b along the streets (pure): the road segments, cut where they cross each other and where a and b
  // meet the nearest street, as a graph; Dijkstra over it. Returns [a, onto the street, …corners…, off the street, b],
  // or the straight line [a, b] when the streets do not connect them.
  function gridRoute(roads, a, b) {
    var segs = [];
    (roads || []).forEach(function (r) { if (r.path || !r.line) return; for (var i = 1; i < r.line.length; i++) segs.push({ p: r.line[i - 1], q: r.line[i], pts: [] }); });
    if (!segs.length) return [a, b];
    function onto(pt) {
      var best = null;
      segs.forEach(function (sg, si) {
        var dx = sg.q[0] - sg.p[0], dz = sg.q[1] - sg.p[1], L2 = dx * dx + dz * dz || 1, t = Math.max(0, Math.min(1, ((pt[0] - sg.p[0]) * dx + (pt[1] - sg.p[1]) * dz) / L2));
        var x = sg.p[0] + t * dx, z = sg.p[1] + t * dz, d = Math.hypot(pt[0] - x, pt[1] - z);
        if (!best || d < best.d) best = { si: si, t: t, x: x, z: z, d: d };
      });
      return best;
    }
    for (var i = 0; i < segs.length; i++) for (var j = i + 1; j < segs.length; j++) {
      var A = segs[i], B = segs[j], r1 = [A.q[0] - A.p[0], A.q[1] - A.p[1]], r2 = [B.q[0] - B.p[0], B.q[1] - B.p[1]], den = r1[0] * r2[1] - r1[1] * r2[0];
      if (Math.abs(den) < 1e-9) continue;
      var wx = B.p[0] - A.p[0], wz = B.p[1] - A.p[1], t = (wx * r2[1] - wz * r2[0]) / den, u = (wx * r1[1] - wz * r1[0]) / den;
      if (t < -1e-6 || t > 1 + 1e-6 || u < -1e-6 || u > 1 + 1e-6) continue;
      A.pts.push(t); B.pts.push(u);
    }
    var sa = onto(a), sb = onto(b);
    segs[sa.si].pts.push(sa.t); segs[sb.si].pts.push(sb.t);
    var nodes = {}, key = function (x, z) { return Math.round(x * 2) + ',' + Math.round(z * 2); };
    function node(x, z) { var k = key(x, z); return nodes[k] || (nodes[k] = { x: x, z: z, k: k, e: [] }); }
    segs.forEach(function (sg) {
      var ts = sg.pts.concat([0, 1]).sort(function (m, n) { return m - n; }), prev = null;
      ts.forEach(function (t) {
        var nd = node(sg.p[0] + t * (sg.q[0] - sg.p[0]), sg.p[1] + t * (sg.q[1] - sg.p[1]));
        if (prev && prev !== nd) { var w = Math.hypot(nd.x - prev.x, nd.z - prev.z); prev.e.push([nd, w]); nd.e.push([prev, w]); }
        prev = nd;
      });
    });
    var start = node(sa.x, sa.z), goal = node(sb.x, sb.z), dist = {}, via = {}, open = [start], done = {};
    dist[start.k] = 0;
    while (open.length) {
      var bi = 0; for (var o = 1; o < open.length; o++) if (dist[open[o].k] < dist[open[bi].k]) bi = o;
      var cur = open.splice(bi, 1)[0];
      if (done[cur.k]) continue; done[cur.k] = true;
      if (cur === goal) break;
      cur.e.forEach(function (ed) { var nd = ed[0], d = dist[cur.k] + ed[1]; if (dist[nd.k] === undefined || d < dist[nd.k]) { dist[nd.k] = d; via[nd.k] = cur; open.push(nd); } });
    }
    if (dist[goal.k] === undefined) return [a, b];
    var path = [], c = goal; while (c) { path.unshift([c.x, c.z]); c = via[c.k]; }
    return [a].concat(path, [b]);
  }

  // couriers: real events travelling the streets between buildings ({events: [{from, to, color, what, at}]})
  var pendingCouriers = null, applyCouriers = null;
  function setCouriers(p) { if (applyCouriers) applyCouriers(p); else pendingCouriers = p; }

  // the Works: construction sites re-sent whole each minute, drawn with the structures ({items: [...]})
  var pendingWorks = null, applyWorks = null;
  function setWorks(p) { if (applyWorks) applyWorks(p); else pendingWorks = p; }
  // structures: buildings added while the page is open, that open something ({items: [{id, x, z, w, d, h, col, label, verb, open}]})
  var pendingStructures = null, applyStructures = null;
  function setStructures(p) { if (applyStructures) applyStructures(p); else pendingStructures = p; }
  // beacons: a pulsing column of light on each named building that is busy right now ({active: [{name, color?}]})
  // figures: 3-D characters placed in the city ([{id, name, about, height, tris, cols, at?, yaw?}])
  var pendingFigures = null, applyFigures = null;
  function setFigures(list) { if (applyFigures) applyFigures(list); else pendingFigures = list; }
  var pendingBeacons = null, applyBeacons = null;
  function setBeacons(p) { if (applyBeacons) applyBeacons(p); else pendingBeacons = p; }
  function setWeather(w) { if (applyWeather) applyWeather(w); else pendingWeather = w; }

  function prepareGround(spec) {
    var B = spec.buildings || [];
    // the real ground (spec.ground: heights in metres above the city's lowest point), or flat when there is none
    var grid = spec.ground && spec.ground.h && spec.ground.size > 1 ? { size: spec.ground.size, halfM: spec.ground.halfM, h: spec.ground.h.slice() } : null;
    var ext = spec.radiusM || 600;
    function bbox(r) { var b = [Infinity, Infinity, -Infinity, -Infinity]; r.forEach(function (p) { b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]); b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]); }); return b; }
    function G(x, z) {
      if (!grid) return 0;
      var n = grid.size, step = (2 * grid.halfM) / (n - 1);
      var fx = Math.max(0, Math.min(n - 1.001, (x + grid.halfM) / step)), fz = Math.max(0, Math.min(n - 1.001, (z + grid.halfM) / step));
      var i = Math.floor(fx), j = Math.floor(fz), u = fx - i, w = fz - j, h = grid.h;
      return (h[j * n + i] * (1 - u) + h[j * n + i + 1] * u) * (1 - w) + (h[(j + 1) * n + i] * (1 - u) + h[(j + 1) * n + i + 1] * u) * w;
    }
    // the grid points inside an outline, by scanline (one pass per row; testing every point against a bay's thousands
    // of vertices kept the Pike Place Market page from loading within 20 s)
    function eachInside(ring, fn) {
      var n = grid.size, step = (2 * grid.halfM) / (n - 1), b = bbox(ring);
      var j0 = Math.max(0, Math.ceil((b[1] + grid.halfM) / step)), j1 = Math.min(n - 1, Math.floor((b[3] + grid.halfM) / step));
      for (var j = j0; j <= j1; j++) {
        var z = -grid.halfM + j * step, xs = [];
        for (var a = 0, c = ring.length - 1; a < ring.length; c = a++) {
          var za = ring[a][1], zc = ring[c][1];
          if ((za > z) !== (zc > z)) xs.push(ring[a][0] + (z - za) / (zc - za) * (ring[c][0] - ring[a][0]));
        }
        xs.sort(function (p, q) { return p - q; });
        for (var k = 0; k + 1 < xs.length; k += 2) {
          var i0 = Math.max(0, Math.ceil((xs[k] + grid.halfM) / step)), i1 = Math.min(n - 1, Math.floor((xs[k + 1] + grid.halfM) / step));
          for (var i = i0; i <= i1; i++) fn(j * n + i);
        }
      }
    }
    // water is flat: each lake or bay at the lowest ground on its shore, and the ground under it lowered below that
    var waters = (spec.water || []).map(function (r) { var lvl = Infinity; r.forEach(function (p) { lvl = Math.min(lvl, G(p[0], p[1])); }); return { ring: r, level: isFinite(lvl) ? lvl : 0 }; });
    var greenAt = grid ? new Uint8Array(grid.size * grid.size) : null;
    if (grid) {
      waters.forEach(function (wtr) { eachInside(wtr.ring, function (k) { grid.h[k] = Math.min(grid.h[k], wtr.level - 0.6); }); });
      (spec.green || []).forEach(function (r) { eachInside(r, function (k) { greenAt[k] = 1; }); });
    }
    var greens = (spec.green || []).map(function (r) { return { ring: r }; });
    B.forEach(function (b) { var lo = Infinity; b.ring.forEach(function (p) { lo = Math.min(lo, G(p[0], p[1])); }); b.base = isFinite(lo) ? lo : 0; });
    return { grid: grid, ext: ext, G: G, bbox: bbox, waters: waters, greenAt: greenAt, greens: greens };
  }

  function staticMeshes(spec, ground, aoWall, limit, strict) {
    var meshes = { ground: new Mesh(limit), buildings: new Mesh(limit), roads: new Mesh(limit), water: new Mesh(limit), green: new Mesh(limit) };
    var ext = ground.ext, G = ground.G, R = spec.roads || [];
    flat(meshes.ground, [[-ext * 1.6, -ext * 1.6], [ext * 1.6, -ext * 1.6], [ext * 1.6, ext * 1.6], [-ext * 1.6, ext * 1.6]].reverse(), -0.5, PAVED, 0, strict);
    if (ground.grid) terrain(meshes.ground, ground.grid, ground.greenAt);
    else ground.greens.forEach(function (g) { flat(meshes.green, g.ring, 0, PARK, 5, strict); });
    ground.waters.forEach(function (w) { flat(meshes.water, w.ring, w.level + 0.02, [0.15, 0.35, 0.45], 6, strict); });
    R.forEach(function (r) { if (!r.path) strip(meshes.roads, r.line, r.w + 4.5, 0.04, [0.62, 0.61, 0.58], 4, G); });
    R.forEach(function (r) { if (r.path) strip(meshes.roads, r.line, r.w, 0.05, [0.7, 0.68, 0.62], 4, G); else strip(meshes.roads, r.line, r.w, 0.06, [0.2, 0.2, 0.22], 3, G); });
    R.forEach(function (r) { if (r.major) strip(meshes.roads, r.line, 0.25, 0.08, [0.95, 0.8, 0.2], 7, G); });
    (spec.buildings || []).forEach(function (b, i) { building(meshes.buildings, b, i + 1, aoWall, strict); });
    return meshes;
  }

  function exportStatic(spec, maxVertices) {
    var limit = { vertices: 0, max: maxVertices, fallbacks: 0 };
    var meshes = staticMeshes(spec, prepareGround(spec), null, limit, false), result = {};
    Object.keys(meshes).forEach(function (category) {
      var v = meshes[category].v, grouped = new Map();
      for (var i = 0; i < v.length; i += 42) {
        var color = [v[i + 8], v[i + 9], v[i + 10]], key = color.join(',');
        var mesh = grouped.get(key);
        if (!mesh) { mesh = { vertices: [], indices: [], color: color }; grouped.set(key, mesh); }
        for (var j = 0; j < 3; j++) {
          var off = i + j * 14;
          mesh.indices.push(mesh.vertices.length);
          mesh.vertices.push([v[off], v[off + 1], v[off + 2]]);
        }
      }
      result[category] = Array.from(grouped.values());
    });
    return { geometry: result, fallbacks: limit.fallbacks };
  }

  function mount(canvas, spec, geometryHash) {
    var gl = canvas.getContext('webgl', { antialias: true }) || canvas.getContext('experimental-webgl');
    var state = { x: 0, y: 1.7, z: 0, yaw: 0, pitch: -0.04, mode: 'walk', frames: 0, triangles: 0, glError: null, blocked: 0, nearest: null };
    window.__chandraCity = { state: function () { return Object.assign({}, state, { buildings: (spec.buildings || []).length, signs: (spec.signs || []).length }); }, press: press, setMode: function (m) { state.mode = m; if (typeof updateMode === 'function') updateMode(); } };
    if (!gl) { state.glError = 'no WebGL'; return; }
    var B = spec.buildings || [], R = spec.roads || [], ground = prepareGround(spec);
    var grid = ground.grid, ext = ground.ext, G = ground.G, bbox = ground.bbox, waters = ground.waters, greenAt = ground.greenAt, greens = ground.greens;
    var mountStart = performance.now();

    // ── baked ambient occlusion: how much sky each wall, street and patch of ground sees, once at load ──────────────
    // A 2 m grid holds the top of the tallest building in each cell. From a point, look out along a few directions
    // and find the highest angle a building rises to; the sky left over is the light that point gets from the sky.
    var LIGHTING = spec.lighting !== false;
    var OC = 2, ON = Math.ceil(ext * 2.6 / OC), OH = ON * OC / 2, occ = new Float32Array(ON * ON).fill(-1e9);
    if (LIGHTING) B.forEach(function (b) {
      var top = b.base + b.h, r = b.ring, bb = bbox(r);
      var j0 = Math.max(0, Math.floor((bb[1] + OH) / OC)), j1 = Math.min(ON - 1, Math.floor((bb[3] + OH) / OC));
      for (var j = j0; j <= j1; j++) {
        var z = -OH + (j + 0.5) * OC, xs = [];
        for (var a = 0, c = r.length - 1; a < r.length; c = a++) { var za = r[a][1], zc = r[c][1]; if ((za > z) !== (zc > z)) xs.push(r[a][0] + (z - za) / (zc - za) * (r[c][0] - r[a][0])); }
        xs.sort(function (p, q) { return p - q; });
        for (var k = 0; k + 1 < xs.length; k += 2) {
          var i0 = Math.max(0, Math.floor((xs[k] + OH) / OC)), i1 = Math.min(ON - 1, Math.floor((xs[k + 1] + OH) / OC));
          for (var i = i0; i <= i1; i++) { var o = j * ON + i; if (top > occ[o]) occ[o] = top; }
        }
      }
    });
    function occAt(x, z) { var i = Math.floor((x + OH) / OC), j = Math.floor((z + OH) / OC); return i < 0 || j < 0 || i >= ON || j >= ON ? -1e9 : occ[j * ON + i]; }
    // sky seen along one direction from (x, y, z): 1 = open to the horizon, 0 = a wall rising straight up
    function openAlong(x, y, z, dx, dz, start, reach) {
      var best = 0;
      for (var d = start; d <= reach; d += d < 12 ? 1.5 : 3) { var hh = occAt(x + dx * d, z + dz * d) - y; if (hh > 0) { var ang = Math.atan2(hh, d); if (ang > best) best = ang; } }
      return 1 - best / (Math.PI / 2);
    }
    var WALL_DIRS = [-0.9, -0.45, 0, 0.45, 0.9];
    function aoWall(x, y, z, nx, nz) {
      var s = 0;
      for (var q = 0; q < WALL_DIRS.length; q++) { var a = WALL_DIRS[q], ca = Math.cos(a), sa = Math.sin(a); s += openAlong(x, y, z, nx * ca - nz * sa, nx * sa + nz * ca, 1.5, 80); }
      var open = s / WALL_DIRS.length, foot = Math.min(1, 0.72 + 0.28 * Math.min(1, (y - G(x, z)) / 2.5));   // the wall's foot meets the ground
      return Math.max(0.3, (0.38 + 0.62 * open) * foot);
    }
    // the ground: 8 directions round the sky, cached per 2 m cell and blended between cells
    var groundAo = new Float32Array(ON * ON).fill(-1), GD = [];
    for (var q8 = 0; q8 < 8; q8++) GD.push([Math.cos(q8 * Math.PI / 4), Math.sin(q8 * Math.PI / 4)]);
    function aoCell(i, j) {
      i = Math.max(0, Math.min(ON - 1, i)); j = Math.max(0, Math.min(ON - 1, j));
      var o = j * ON + i;
      if (groundAo[o] < 0) {
        var x = -OH + (i + 0.5) * OC, z = -OH + (j + 0.5) * OC, y = G(x, z) + 0.2, s = 0;
        for (var q = 0; q < 8; q++) s += openAlong(x, y, z, GD[q][0], GD[q][1], 1, 60);
        groundAo[o] = Math.max(0.35, 0.3 + 0.7 * s / 8);
      }
      return groundAo[o];
    }
    function aoGround(x, z) {
      var fx = (x + OH) / OC - 0.5, fz = (z + OH) / OC - 0.5, i = Math.floor(fx), j = Math.floor(fz), u = fx - i, w = fz - j;
      return (aoCell(i, j) * (1 - u) + aoCell(i + 1, j) * u) * (1 - w) + (aoCell(i, j + 1) * (1 - u) + aoCell(i + 1, j + 1) * u) * w;
    }
    // scale the normals of a finished mesh's ground-lying vertices (water keeps full light)
    function bakeGround(m) {
      for (var v = 0; v < m.v.length; v += 14) {
        var kind = m.v[v + 11]; if (kind > 5.5 && kind < 6.5) continue;
        var o = aoGround(m.v[v], m.v[v + 2]); m.v[v + 3] *= o; m.v[v + 4] *= o; m.v[v + 5] *= o;
      }
    }
    // solid: the ground, buildings, signs (depth-tested); over: water and streets laid on the ground (drawn after it)
    var statics = staticMeshes(spec, ground, LIGHTING ? aoWall : null), groundM = statics.ground, solidM = statics.buildings, overM = new Mesh();
    overM.v = statics.green.v.concat(statics.water.v, statics.roads.v);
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
      var gy = G(cx, cz); s.py = gy;
      var rx = fz, rz = -fx, w = 1.9, y0 = gy + 3.0, y1 = gy + 3.95, uv = s._uv, col = SIGN_COL[s.cat] || [0.3, 0.3, 0.3];
      for (var side = 0; side < 2; side++) {
        var o = side ? -0.06 : 0.06, nx = side ? -fx : fx, nz = side ? -fz : fz, sx = side ? -1 : 1;
        var P = function (dx, y, uu, vv) { return [cx + rx * dx * sx + fx * o, y, cz + rz * dx * sx + fz * o, nx, 0, nz, uu, vv, col, 8, 0, 0]; };
        solidM.quad(P(-w, y0, uv[0], uv[3]), P(w, y0, uv[2], uv[3]), P(w, y1, uv[2], uv[1]), P(-w, y1, uv[0], uv[1]));
      }
      var post = function (dx, dz2, y) { return [cx + dx, y, cz + dz2, 1, 0, 0, 0, 0, [0.15, 0.15, 0.16], 2, 0, 0]; };
      solidM.quad(post(-0.06, 0, gy - 0.3), post(0.06, 0, gy - 0.3), post(0.06, 0, y0), post(-0.06, 0, y0));
    });

    var traffic = makeTraffic(R, signs, spec.seed || 1, spec.start, G, spec.lightGreen);
    // the tuned light plan (signals.js): which junctions follow it, and a line saying so
    state.signals = { tuned: 0, of: traffic.junctions.length, reason: 'not loaded' };
    var sigEl = document.getElementById('sig');
    applySignals = function (p) {
      var n = p && p.available ? traffic.applyPlan(p.lights) : traffic.applyPlan([]);
      state.signals = { tuned: n, of: traffic.junctions.length, reason: p && p.available ? null : (p && p.reason) || 'none', tuningId: p && p.tuningId || null };
      if (sigEl) {
        var h = p && p.holdout;
        sigEl.textContent = n ? 'Traffic lights: ' + n + ' of ' + traffic.junctions.length + ' on the plan Chandra tuned' + (h ? ' (delay ' + h.before + ' → ' + h.after + ' s in the simulator)' : '')
          : p && p.pending ? 'Traffic lights: Chandra is still tuning them' : '';
        // what the look-ahead found: scenarios where the plan does worse than the old timing, and today's weather case
        var wi = n && p && p.whatif;
        if (wi && wi.verdicts) {
          var weak = Object.keys(wi.verdicts).filter(function (k) { return wi.verdicts[k] !== 'holds'; });
          var line = document.createElement('div');
          line.textContent = 'What-ifs: ' + (weak.length ? 'weaker with ' + weak.join(', ') : 'holds in every case tried') + (wi.relevantNow ? ' · today: ' + wi.relevantNow.because + ' — rain case ' + (wi.verdicts['rain on the roads'] || 'not run') : '');
          sigEl.appendChild(line);
        }
        state.signals.whatif = wi || null;
      }
    };
    if (pendingSignals) { applySignals(pendingSignals); pendingSignals = null; }
    // zebra crossings on every arm of a junction with lights, just inside the stop line
    traffic.junctions.forEach(function (j) {
      j.arms.forEach(function (a) {
        var mid = j.crossW[a.axis] / 2 + 2, bars = Math.max(2, Math.floor(a.w / 1.2)), px = -a.dz, pz = a.dx;
        for (var b = 0; b < bars; b++) {
          var lat = -a.w / 2 + 0.6 + b * (a.w - 1.2) / Math.max(1, bars - 1);
          var cx = j.x + a.dx * mid + px * lat, cz = j.z + a.dz * mid + pz * lat;
          strip(overM, [[cx - a.dx * 1.4, cz - a.dz * 1.4], [cx + a.dx * 1.4, cz + a.dz * 1.4]], 0.55, 0.1, [0.9, 0.9, 0.88], 4, G);
        }
      });
    });

    var aoStart = performance.now();
    if (LIGHTING) { bakeGround(groundM); bakeGround(overM); }
    state.lighting = { on: LIGHTING, aoMs: Math.round(performance.now() - aoStart), shadows: false, shadowRenders: 0 };

    var prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS)); gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.bindAttribLocation(prog, 0, 'aPos'); gl.linkProgram(prog);   // aPos at 0 in both programs: one set of pointers serves both
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { state.glError = gl.getProgramInfoLog(prog); return; }
    gl.useProgram(prog);
    function upload(m) { var buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(m.v), gl.STATIC_DRAW); return { buf: buf, count: m.v.length / 14 }; }
    var groundG = upload(groundM), solidG = upload(solidM), overG = upload(overM);

    // ── sun shadows: the buildings and signs drawn from the sun into a 2048² map round the walker, redrawn only
    // when the walker has moved SHADOW_MOVE metres (cars and people are not in it, so it stays valid while they move)
    var SHADOW_SIZE = 2048, SHADOW_HALF = 240, SHADOW_MOVE = 25, shadow = null;
    if (LIGHTING) {
      try {
        var sprog = gl.createProgram();
        gl.attachShader(sprog, compile(gl, gl.VERTEX_SHADER, SVS)); gl.attachShader(sprog, compile(gl, gl.FRAGMENT_SHADER, SFS));
        gl.bindAttribLocation(sprog, 0, 'aPos'); gl.linkProgram(sprog);
        if (!gl.getProgramParameter(sprog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(sprog));
        var stex = gl.createTexture(); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, stex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, SHADOW_SIZE, SHADOW_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        var sfb = gl.createFramebuffer(), srb = gl.createRenderbuffer();
        gl.bindRenderbuffer(gl.RENDERBUFFER, srb); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, SHADOW_SIZE, SHADOW_SIZE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, sfb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, stex, 0);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, srb);
        var ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.activeTexture(gl.TEXTURE0);
        if (!ok) throw new Error('shadow framebuffer incomplete');
        shadow = { prog: sprog, tex: stex, fb: sfb, uLight: gl.getUniformLocation(sprog, 'uLight'), at: null, mat: null };
        state.lighting.shadows = true;
      } catch (e) { state.lighting.shadowError = String(e.message || e).slice(0, 200); shadow = null; }
    }
    // column-major 4×4 helpers for the sun's camera
    function mul4(a, b) { var o = new Array(16); for (var c = 0; c < 4; c++) for (var r = 0; r < 4; r++) { var s = 0; for (var k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; } return o; }
    function sunMatrix(cx, cy, cz, d) {
      var R = 900, ex = cx + d[0] * R, ey = cy + d[1] * R, ez = cz + d[2] * R;
      var fx = -d[0], fy = -d[1], fz = -d[2];                                     // forward: toward the ground
      var ux0 = 0, uy0 = 1, uz0 = 0; if (Math.abs(fy) > 0.98) { uy0 = 0; uz0 = 1; }
      var sx = fy * uz0 - fz * uy0, sy = fz * ux0 - fx * uz0, sz = fx * uy0 - fy * ux0, sL = Math.hypot(sx, sy, sz); sx /= sL; sy /= sL; sz /= sL;
      var ux = sy * fz - sz * fy, uy = sz * fx - sx * fz, uz = sx * fy - sy * fx;
      var view = [sx, ux, -fx, 0, sy, uy, -fy, 0, sz, uz, -fz, 0, -(sx * ex + sy * ey + sz * ez), -(ux * ex + uy * ey + uz * ez), fx * ex + fy * ey + fz * ez, 1];
      var l = -SHADOW_HALF, r = SHADOW_HALF, n = 1, f = R * 2;
      var proj = [2 / (r - l), 0, 0, 0, 0, 2 / (r - l), 0, 0, 0, 0, -2 / (f - n), 0, 0, 0, -(f + n) / (f - n), 1];
      return mul4(proj, view);
    }
    var dynBuf = gl.createBuffer(), dynArr = new Float32Array(traffic.maxVerts * 14);
    state.mountMs = Math.round(performance.now() - mountStart);
    state.triangles = (groundG.count + solidG.count + overG.count) / 3; state.relief = spec.ground ? spec.ground.relief || 0 : 0;
    var attrs = [['aPos', 3, 0], ['aNorm', 3, 3], ['aUv', 2, 6], ['aCol', 3, 8], ['aKind', 1, 11], ['aExtra', 2, 12]].map(function (a) { return [gl.getAttribLocation(prog, a[0]), a[1], a[2]]; });
    function bind(g) { gl.bindBuffer(gl.ARRAY_BUFFER, g.buf); attrs.forEach(function (a) { if (a[0] < 0) return; gl.enableVertexAttribArray(a[0]); gl.vertexAttribPointer(a[0], a[1], gl.FLOAT, false, 56, a[2] * 4); }); }
    var U = {}; ['uProj', 'uView', 'uEye', 'uSun', 'uSky', 'uAtlas', 'uTime', 'uAmb', 'uSunAmt', 'uFog', 'uWet', 'uNight', 'uPass', 'uDepthFar', 'uLight', 'uShadow', 'uShadowOn', 'uShadowTexel'].forEach(function (n) { U[n] = gl.getUniformLocation(prog, n); });
    gl.uniform1i(U.uShadow, 1); gl.uniform1f(U.uShadowTexel, 1 / SHADOW_SIZE); gl.uniform1f(U.uShadowOn, 0);
    gl.uniformMatrix4fv(U.uLight, false, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    if (atlas) {
      var tex = gl.createTexture(); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(U.uAtlas, 0);
    }
    var sun = [0.45, 0.62, 0.38], sl = Math.hypot(sun[0], sun[1], sun[2]);
    gl.uniform3f(U.uSun, sun[0] / sl, sun[1] / sl, sun[2] / sl);
    // weather: a clear day until weather.js answers (then live, re-read every 10 minutes)
    var look = weatherLook(null), wxRaw = null, flashUntil = 0, nextFlash = 0;
    look.sky = [0.68, 0.78, 0.9];
    var wxEl = document.getElementById('wx');
    applyWeather = function (w) {
      wxRaw = w; look = weatherLook(w);
      if (!look.available) look.sky = [0.68, 0.78, 0.9];
      state.weather = { available: look.available, forecast: w && w.now ? w.now.shortForecast : null, rain: look.rain, snow: look.snow, fog: look.fog, cloud: look.cloud, night: look.night, thunder: look.thunder, windX: look.windX, windZ: look.windZ, alerts: (w && w.alerts || []).length };
      if (wxEl) {
        wxEl.textContent = '';
        if (w && w.now) {
          var line = document.createElement('span');
          line.textContent = (w.label || 'Live weather') + ': ' + w.now.shortForecast + (w.now.temperature != null ? ' · ' + w.now.temperature + '°' + (w.now.unit || 'F') : '') + (w.now.windSpeed ? (w.label ? ' · ' : ' · wind ') + w.now.windSpeed + (w.now.windDirection ? ' ' + w.now.windDirection : '') : '');
          wxEl.appendChild(line);
          (w.alerts || []).forEach(function (a) { var b = document.createElement('b'); b.textContent = ' ⚠ ' + a.event; wxEl.appendChild(b); });
        }
      }
    };
    state.weather = { available: false };
    if (pendingWeather) { applyWeather(pendingWeather); pendingWeather = null; }
    // rain and snow: particles in a box around the eye, falling with the wind, drawn as thin unlit streaks
    // beacons on busy buildings (setBeacons): matched by building name, drawn unlit, pulsing, 45 m tall
    var BMAX = 64, beacons = [], beaconBuf = gl.createBuffer(), beaconArr = new Float32Array(BMAX * 12 * 14), byName = {};
    B.forEach(function (b) { if (b.name) byName[b.name] = b; });
    applyBeacons = function (p) {
      beacons = [];
      ((p && p.active) || []).forEach(function (a) {
        if (beacons.length >= BMAX) return;
        var b = byName[a.name];
        if (!b) { var st = (town || []).filter(function (q) { return q.id === a.name; })[0]; if (st) beacons.push({ x: st.x + st.w / 2, z: st.z + st.d / 2, y: (st.base || 0) + st.h, col: a.color || [1, 0.82, 0.3], name: a.name }); return; }
        var cx = 0, cz = 0; b.ring.forEach(function (q) { cx += q[0] / b.ring.length; cz += q[1] / b.ring.length; });
        beacons.push({ x: cx, z: cz, y: (b.base || 0) + b.h, col: a.color || [1, 0.82, 0.3], name: a.name });
      });
      state.beacons = { lit: beacons.length, asked: ((p && p.active) || []).length, names: beacons.map(function (q) { return q.name; }) };
    };
    state.beacons = { lit: 0, asked: 0, names: [] };
    if (pendingBeacons) { applyBeacons(pendingBeacons); pendingBeacons = null; }
    function fillBeacons(t) {
      var o = 0;
      function v(x, y, z, c) { beaconArr.set([x, y, z, 0, 1, 0, 0, 0, c[0], c[1], c[2], 11, 0, 0], o); o += 14; }
      beacons.forEach(function (q, i) {
        var k = 0.85 + 0.15 * Math.sin(t * 3 + i * 1.7), c = [Math.min(1, q.col[0] * k * 1.15), Math.min(1, q.col[1] * k * 1.15), Math.min(1, q.col[2] * k * 1.15)], w = 2.6, y0 = q.y, y1 = q.y + 60;
        [[w, 0], [0, w]].forEach(function (d) {
          v(q.x - d[0], y0, q.z - d[1], c); v(q.x + d[0], y0, q.z + d[1], c); v(q.x + d[0], y1, q.z + d[1], c);
          v(q.x - d[0], y0, q.z - d[1], c); v(q.x + d[0], y1, q.z + d[1], c); v(q.x - d[0], y1, q.z - d[1], c);
        });
      });
      return o / 14;
    }
    var PMAX = 1400, DROPS = [], precipBuf = gl.createBuffer(), precipArr = new Float32Array(PMAX * 6 * 14);
    for (var pi = 0; pi < PMAX; pi++) DROPS.push({ x: (Math.random() - 0.5) * 60, y: Math.random() * 24, z: (Math.random() - 0.5) * 60, s: 0.8 + Math.random() * 0.4 });
    function fillPrecip(dt) {
      var amount = Math.max(look.rain, look.snow); if (!(amount > 0)) return 0;
      var n = Math.min(PMAX, Math.round(PMAX * amount)), snowy = look.snow > look.rain;
      var fall = snowy ? 1.3 : 9, drift = snowy ? 0.5 : 0.8, rx = Math.cos(state.yaw), rz = Math.sin(state.yaw);
      var col = snowy ? [0.95, 0.96, 1] : look.night ? [0.42, 0.46, 0.55] : [0.74, 0.78, 0.86], w = snowy ? 0.035 : 0.011, o = 0;
      function v(x, y, z) { precipArr.set([x, y, z, 0, 1, 0, 0, 0, col[0], col[1], col[2], 10, 0, 0], o); o += 14; }
      for (var i = 0; i < n; i++) {
        var p = DROPS[i];
        p.y -= fall * p.s * dt; p.x += look.windX * drift * dt; p.z += look.windZ * drift * dt;
        if (snowy) { p.x += Math.sin((p.y + i) * 1.7) * 0.3 * dt; }
        if (p.y < 0) { p.y += 24; p.x = (Math.random() - 0.5) * 60; p.z = (Math.random() - 0.5) * 60; }
        if (p.x > 30) p.x -= 60; if (p.x < -30) p.x += 60; if (p.z > 30) p.z -= 60; if (p.z < -30) p.z += 60;
        var X = state.x + p.x, Y = state.y - 6 + p.y, Z = state.z + p.z;
        if (p.x * p.x + p.z * p.z < 2.25 && Math.abs(Y - state.y) < 2) continue;   // a drop at the lens would be a giant streak across the view
        var L = snowy ? 0.05 : 0.5, bx = X - look.windX * drift * 0.05, bz = Z - look.windZ * drift * 0.05, by = Y - L;
        v(X - rx * w, Y, Z - rz * w); v(X + rx * w, Y, Z + rz * w); v(bx + rx * w, by, bz + rz * w);
        v(X - rx * w, Y, Z - rz * w); v(bx + rx * w, by, bz + rz * w); v(bx - rx * w, by, bz - rz * w);
      }
      return o / 14;
    }

    // collision: buildings by 20 m grid cell
    var GRID = 20, cells = {};
    B.forEach(function (b, i) {
      var x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      b.ring.forEach(function (p) { x0 = Math.min(x0, p[0]); z0 = Math.min(z0, p[1]); x1 = Math.max(x1, p[0]); z1 = Math.max(z1, p[1]); });
      for (var gx = Math.floor(x0 / GRID); gx <= Math.floor(x1 / GRID); gx++) for (var gz = Math.floor(z0 / GRID); gz <= Math.floor(z1 / GRID); gz++) (cells[gx + ',' + gz] = cells[gx + ',' + gz] || []).push(i);
    });
    function solidAt(x, z, y) {
      var list = cells[Math.floor(x / GRID) + ',' + Math.floor(z / GRID)] || [];
      // walking: a building blocks wherever its roof stands more than a kerb above the ground there (on a steep hill a
      // small building's roof can be below the eye uphill, and the old 'below the roof' test let you walk over it);
      // flying: it blocks below its roof
      var gnd = G(x, z);
      for (var i = 0; i < list.length; i++) {
        var b = B[list[i]], top = (b.base || 0) + b.h;
        if ((state.mode === 'walk' ? top > gnd + 0.3 : y < top + 0.5) && inRing(x, z, b.ring)) return b;
      }
      var tl = townCells[Math.floor(x / GRID) + ',' + Math.floor(z / GRID)] || [];
      for (var t = 0; t < tl.length; t++) {
        var q = town[tl[t]], qtop = (q.base || 0) + q.h;
        if ((state.mode === 'walk' ? qtop > gnd + 0.3 : y < qtop + 0.5) && x >= q.x && x <= q.x + q.w && z >= q.z && z <= q.z + q.d) return q;
      }
      for (var fi = 0; fi < (figures || []).length; fi++) { var fg = figures[fi]; if ((state.mode === 'walk' || y < fg.base + fg.h + 0.3) && Math.hypot(x - fg.cx, z - fg.cz) < fg.r * 0.8) return fg; }
      return null;
    }

    // ── structures added live (setStructures): their own mesh, rebuilt when the list changes; Enter opens the nearest ──
    var town = [], townCells = {}, townG = null, townKey = '';
    // district buildings with something behind them (spec buildings carrying `open`) are openable like the Town's
    var openables = B.filter(function (b) { return b.open; }).map(function (b) {
      var x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      b.ring.forEach(function (p) { x0 = Math.min(x0, p[0]); z0 = Math.min(z0, p[1]); x1 = Math.max(x1, p[0]); z1 = Math.max(z1, p[1]); });
      return { id: b.name || b.label, x: x0, z: z0, w: x1 - x0, d: z1 - z0, h: b.h, label: b.label || b.name, verb: b.verb || 'open', open: b.open, type: 'district' };
    });
    var townList = [], worksList = [];
    applyWorks = function (p) { worksList = (p && p.items) || []; state.works = worksList.length; applyStructures({}); };
    applyStructures = function (p) {
      p = p || {};
      // a delta: the buildings after the last one this page has, then drop the oldest down to the server's total
      if (p.append && townList.length && townList[townList.length - 1].id === p.after) townList = townList.concat(p.append);
      else if (p.items) townList = p.items.filter(function (it) { return it.type !== 'radio'; });
      if (p.total != null && townList.length > p.total) townList = townList.slice(townList.length - p.total);
      if (townList.length) window.__chandraTownLast = townList[townList.length - 1].id;
      if (!p.radio && p.items) p.radio = p.items.filter(function (it) { return it.type === 'radio'; })[0] || null;
      var items = (p.radio ? [p.radio] : town.filter(function (q) { return q.type === 'radio'; }).map(function (q) { return q.src; })).concat(townList, worksList);
      var key = items.length + ':' + (townList.length ? townList[townList.length - 1].id : '') + ':' + worksList.map(function (w) { return w.id + '=' + w.stage; }).join(',');
      state.structures = items.length - worksList.length;
      if (key === townKey) {
        // the same buildings: only the radio's latest clip (and its label) can have changed
        if (p.radio) town.forEach(function (q) { if (q.type === 'radio') { q.open = p.radio.open; q.label = p.radio.label; q.src = p.radio; } });
        return;
      }
      townKey = key; town = []; townCells = {};
      var m = new Mesh();
      items.forEach(function (it, i) {
        var ring = [[it.x, it.z], [it.x + it.w, it.z], [it.x + it.w, it.z + it.d], [it.x, it.z + it.d]];
        var lo = Infinity; ring.forEach(function (q) { lo = Math.min(lo, G(q[0], q[1])); });
        var b = { ring: ring, h: it.h, col: it.col, base: isFinite(lo) ? lo : 0 };
        building(m, b, 'town:' + it.id);
        town.push({ id: it.id, x: it.x, z: it.z, w: it.w, d: it.d, h: it.h, base: b.base, label: it.label, verb: it.verb || 'open', open: it.open, type: it.type, stage: it.stage, src: it });
        for (var gx = Math.floor(it.x / GRID); gx <= Math.floor((it.x + it.w) / GRID); gx++) for (var gz = Math.floor(it.z / GRID); gz <= Math.floor((it.z + it.d) / GRID); gz++) (townCells[gx + ',' + gz] = townCells[gx + ',' + gz] || []).push(i);
      });
      if (townG) gl.deleteBuffer(townG.buf);
      townG = m.v.length ? upload(m) : null;
      if (shadow) shadow.at = null;   // new buildings in the Town: redraw the sun's view
    };
    state.structures = 0;
    if (pendingStructures) { applyStructures(pendingStructures); pendingStructures = null; }
    if (pendingWorks) { applyWorks(pendingWorks); pendingWorks = null; }
    function nearestStructure(maxD) {
      var best = null;
      // the one you are facing wins over one at your back: distance plus a penalty for how far it is off your heading
      var fx = Math.sin(state.yaw), fz = -Math.cos(state.yaw);
      openables.concat(town, figures || []).forEach(function (q) {
        var dx = Math.max(q.x - state.x, 0, state.x - (q.x + q.w)), dz = Math.max(q.z - state.z, 0, state.z - (q.z + q.d)), d = Math.hypot(dx, dz);
        if (d > maxD) return;
        var cx = q.x + q.w / 2 - state.x, cz = q.z + q.d / 2 - state.z, L = Math.hypot(cx, cz) || 1, facing = (cx * fx + cz * fz) / L;
        var score = d + 8 * (1 - facing);
        if (!best || score < best.score) best = { q: q, d: d, score: score };
      });
      return best;
    }
    // the open panel: a film plays, a song plays, a picture shows, a site opens in a new tab, text is read
    var panel = null;
    function closePanel() { if (panel) { panel.remove(); panel = null; state.opened = null; } }
    function openStructure(q) {
      closePanel();
      var o = q.open || {};
      if (o.type === 'link') { window.open(o.src, '_blank', 'noopener'); state.opened = { id: q.id, type: 'link' }; return; }
      panel = document.createElement('div');
      panel.setAttribute('style', 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);max-width:min(860px,92vw);max-height:84vh;overflow:auto;background:rgba(10,14,24,.94);border:1px solid rgba(255,255,255,.2);border-radius:12px;padding:14px 16px;z-index:10;color:#eef2f8');
      var h = document.createElement('div'); h.textContent = q.label; h.setAttribute('style', 'font-weight:600;margin-bottom:8px'); panel.appendChild(h);
      var el;
      if (o.type === 'video' || o.type === 'audio') { el = document.createElement(o.type); el.src = o.src; el.controls = true; el.autoplay = true; el.setAttribute('style', 'max-width:100%;display:block'); }
      else if (o.type === 'image') { el = document.createElement('img'); el.src = o.src; el.alt = q.label; el.setAttribute('style', 'max-width:100%;max-height:70vh;display:block'); }
      else { el = document.createElement('pre'); el.setAttribute('style', 'white-space:pre-wrap;font:13px/1.5 ui-monospace,Consolas,monospace;margin:0'); el.textContent = o.text || 'Loading…'; }
      panel.appendChild(el);
      var foot = document.createElement('div'); foot.textContent = 'Esc to close'; foot.setAttribute('style', 'opacity:.6;font-size:12px;margin-top:8px'); panel.appendChild(foot);
      document.body.appendChild(panel);
      state.opened = { id: q.id, type: o.type };
      // long text comes as a script beside the page (pages cannot fetch): item.js?kind=&id= calls __chandraOpenText
      if (o.type === 'script') {
        window.__chandraOpenText = function (r) {
          if (!(panel && state.opened && state.opened.id === q.id)) return;
          el.textContent = (r && r.text) || 'Nothing to show.'; state.opened.loaded = true;
          if (r && r.title) h.textContent = r.title;
          if (r && r.media && /^(video|audio|image)$/.test(r.media.type)) {
            var me = document.createElement(r.media.type === 'image' ? 'img' : r.media.type); me.src = r.media.src;
            if (r.media.type !== 'image') { me.controls = true; me.autoplay = true; }
            me.setAttribute('style', 'max-width:100%;max-height:52vh;display:block;margin-bottom:8px'); panel.insertBefore(me, el); state.opened.media = r.media.type;
          }
        };
        var sc = document.createElement('script'); sc.src = o.src; sc.onload = sc.onerror = function () { sc.remove(); }; document.head.appendChild(sc);
      }
    }
    addEventListener('keydown', function (e) {
      if (e.code === 'Escape') { closePanel(); return; }
      if ((e.code === 'Enter' || e.code === 'NumpadEnter') && !e.repeat) { var n = nearestStructure(12); if (n) openStructure(n.q); }
    });
    // couriers: each event resolves its two buildings (a district fallback for names without one), routes along the
    // streets and travels at least 25 m/s, so even the far end of the Town is reached within about 40 s
    var couriers = [], seen = {}, courierBuf = gl.createBuffer(), courierArr = new Float32Array(120 * 36 * 14);
    state.couriers = { active: 0, sent: 0, unresolved: 0 };
    function placeOf(name) {
      var t = town.filter(function (q) { return q.id === name; })[0];
      if (t) return { x: t.x + t.w / 2, z: t.z + t.d / 2 };
      var b = byName[name];
      if (!b && /:\*$/.test(name)) { var pre = name.slice(0, -1); for (var k in byName) if (k.indexOf(pre) === 0) { b = byName[k]; break; } }
      if (!b && name.indexOf(':') > 0) { var pre2 = name.split(':')[0] + ':'; for (var k2 in byName) if (k2.indexOf(pre2) === 0) { b = byName[k2]; break; } }
      if (!b) return null;
      var cx = 0, cz = 0; b.ring.forEach(function (q) { cx += q[0] / b.ring.length; cz += q[1] / b.ring.length; });
      return { x: cx, z: cz };
    }
    applyCouriers = function (p) {
      var list = (p && p.events) || [], t0 = performance.now() / 1000, first = list.length ? list[0].at : 0;
      list.forEach(function (ev) {
        var k = ev.from + '>' + ev.to + '@' + ev.at; if (seen[k]) return; seen[k] = 1;
        var A = placeOf(ev.from), Bp = placeOf(ev.to);
        if (!A || !Bp) { state.couriers.unresolved++; return; }
        var path = gridRoute(R, [A.x, A.z], [Bp.x, Bp.z]), L = 0, legs = [];
        for (var i = 1; i < path.length; i++) { var d = Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]); legs.push(d); L += d; }
        if (couriers.length >= 120) couriers.shift();
        // spread a minute's events over the next minute in the order they happened
        couriers.push({ path: path, legs: legs, L: L, speed: Math.max(25, L / 40), start: t0 + Math.min(55, Math.max(0, (ev.at - first) / 1000)), col: ev.color || [1, 1, 1], what: ev.what });
        state.couriers.sent++;
      });
    };
    if (pendingCouriers) { applyCouriers(pendingCouriers); pendingCouriers = null; }
    function fillCouriers(tNow) {
      var o = 0, live = 0;
      function v(x, y, z, c) { courierArr.set([x, y, z, 0, 1, 0, 0, 0, c[0], c[1], c[2], 11, 0, 0], o); o += 14; }
      couriers = couriers.filter(function (c) { return tNow - c.start < c.L / c.speed + 1; });
      couriers.forEach(function (c) {
        var s = (tNow - c.start) * c.speed; if (s < 0 || s > c.L) return;
        var i = 0; while (i < c.legs.length - 1 && s > c.legs[i]) { s -= c.legs[i]; i++; }
        var a = c.path[i], b = c.path[i + 1], f = c.legs[i] ? s / c.legs[i] : 0, x = a[0] + (b[0] - a[0]) * f, z = a[1] + (b[1] - a[1]) * f;
        var dx = (b[0] - a[0]) / (c.legs[i] || 1), dz = (b[1] - a[1]) / (c.legs[i] || 1), y = G(x, z) + 0.3;
        live++;
        // a glowing body 4 m long, 2 m wide, 1.5 m tall, along the street, and a thin 10 m mast of light above it
        var px = -dz, pz = dx, hl = 2, hw = 1;
        var P = function (u, w, h) { return [x + dx * u + px * w, y + h, z + dz * u + pz * w]; };
        var box = [[-hl, -hw], [hl, -hw], [hl, hw], [-hl, hw]];
        for (var e = 0; e < 4; e++) { var p0 = box[e], p1 = box[(e + 1) % 4], q0 = P(p0[0], p0[1], 0), q1 = P(p1[0], p1[1], 0), q2 = P(p1[0], p1[1], 1.5), q3 = P(p0[0], p0[1], 1.5);
          v(q0[0], q0[1], q0[2], c.col); v(q1[0], q1[1], q1[2], c.col); v(q2[0], q2[1], q2[2], c.col); v(q0[0], q0[1], q0[2], c.col); v(q2[0], q2[1], q2[2], c.col); v(q3[0], q3[1], q3[2], c.col); }
        var t0 = P(-hl, -hw, 1.5), t1 = P(hl, -hw, 1.5), t2 = P(hl, hw, 1.5), t3 = P(-hl, hw, 1.5);
        v(t0[0], t0[1], t0[2], c.col); v(t1[0], t1[1], t1[2], c.col); v(t2[0], t2[1], t2[2], c.col); v(t0[0], t0[1], t0[2], c.col); v(t2[0], t2[1], t2[2], c.col); v(t3[0], t3[1], t3[2], c.col);
        var m = 0.25, top = y + 11.5, mc = [c.col[0] * 0.8, c.col[1] * 0.8, c.col[2] * 0.8];
        v(x - px * m, y + 1.5, z - pz * m, mc); v(x + px * m, y + 1.5, z + pz * m, mc); v(x + px * m, top, z + pz * m, mc);
        v(x - px * m, y + 1.5, z - pz * m, mc); v(x + px * m, top, z + pz * m, mc); v(x - px * m, top, z - pz * m, mc);
      });
      state.couriers.active = live;
      return o / 14;
    }
    window.__chandraCity.openNearest = function () { var n = nearestStructure(12); if (!n) return null; openStructure(n.q); return state.opened; };
    window.__chandraCity.goToStructure = function (id) {
      var q = town.concat(openables).filter(function (t) { return t.id === id; })[0]; if (!q) return false;
      // stand on its street side (north, where the Town's streets run), facing it (yaw π = facing +z)
      state.x = q.x + q.w / 2; state.z = q.z - 1.2; state.yaw = Math.PI; return true;
    };

    // for checks: turn toward the nearest building (its centroid)
    window.__chandraCity.faceNearestBuilding = function () {
      var best = null;
      // the nearest point on the wall of a building that stands above the ground: walking straight at an outline's
      // closest point always reaches that wall first (aiming at a centre can pass through an L-shape's or courtyard's gap)
      B.forEach(function (b) {
        var r = b.ring;
        for (var i = 0; i < r.length; i++) {
          var ax = r[i][0], az = r[i][1], bx = r[(i + 1) % r.length][0], bz = r[(i + 1) % r.length][1], dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1;
          var u = Math.max(0, Math.min(1, ((state.x - ax) * dx + (state.z - az) * dz) / L2)), px = ax + u * dx, pz = az + u * dz;
          if ((b.base || 0) + b.h < G(px, pz) + 2) continue;
          var d = Math.hypot(px - state.x, pz - state.z);
          if (d > 0.5 && (!best || d < best.d)) best = { cx: px, cz: pz, d: d };
        }
      });
      if (best) { state.yaw = Math.atan2(best.cx - state.x, -(best.cz - state.z)); state.pitch = 0; }
      return best ? +best.d.toFixed(1) : null;
    };
    // for checks and screenshots: stand back from the nearest junction with lights, looking at it
    window.__chandraCity.viewJunction = function (back) {
      var js = traffic.junctions;
      if (!js.length) return null;
      var j = js.slice().sort(function (p, q) { return Math.hypot(p.x - state.x, p.z - state.z) - Math.hypot(q.x - state.x, q.z - state.z); })[0], a = j.arms[0], d = back || 25;
      state.x = j.x + a.dx * d - a.dz * (a.w / 2 + 2.5); state.z = j.z + a.dz * d + a.dx * (a.w / 2 + 2.5);
      state.yaw = Math.atan2(j.x - state.x, -(j.z - state.z)); state.pitch = 0.05; state.mode = 'walk';
      return { x: +j.x.toFixed(1), z: +j.z.toFixed(1), arms: j.arms.length };
    };
    window.__chandraCity.viewPerson = function (d) {
      var best = null;
      traffic.people.forEach(function (a) { var q = traffic.personAt(a), dd = Math.hypot(q.x - state.x, q.z - state.z); if (!best || dd < best.dd) best = { q: q, dd: dd }; });
      if (!best) return null;
      var q = best.q, k = d || 4;
      state.x = q.x + q.fx * k; state.z = q.z + q.fz * k; state.yaw = Math.atan2(q.x - state.x, -(q.z - state.z)); state.pitch = -0.12; state.mode = 'walk';
      return true;
    };
    var st = spec.start || { x: 0, z: 20, yaw: 0 };
    state.x = st.x; state.z = st.z; state.yaw = st.yaw;
    if (solidAt(state.x, state.z, 1.7)) { state.z += 8; }
    for (var back = 14; back > 0; back -= 2) {
      var bx = state.x - Math.sin(state.yaw) * back, bz = state.z + Math.cos(state.yaw) * back;
      if (!solidAt(bx, bz, 1.7)) { state.x = bx; state.z = bz; break; }
    }
    state.pitch = 0.12;
    // signs stand on the sidewalk too: step along the street until none is within 4 m (one stood 1 m in front of the eye)
    var clear = function (x, z) { return !solidAt(x, z, 1.7) && !signs.some(function (s) { return Math.hypot(s.px - x, s.pz - z) < 4; }); };
    if (!clear(state.x, state.z)) {
      for (var step = 2; step <= 30; step += 2) {
        var ok = false;
        for (var sgn = -1; sgn <= 1 && !ok; sgn += 2) {
          var nx2 = state.x + Math.sin(state.yaw) * step * sgn, nz2 = state.z - Math.cos(state.yaw) * step * sgn;
          if (clear(nx2, nz2)) { state.x = nx2; state.z = nz2; ok = true; }
        }
        if (ok) break;
      }
    }

    var keys = {}, held = {};
    function press(key, ms) { held[key] = true; setTimeout(function () { held[key] = false; }, ms || 200); }
    addEventListener('keydown', function (e) {
      keys[e.code] = true;
      // a held key repeats keydown: without the repeat test a slightly long press of F flew and landed again at once
      if (e.code === 'KeyF' && !e.repeat) toggleFly();
    });
    addEventListener('keyup', function (e) { keys[e.code] = false; });
    var drag = null;
    canvas.addEventListener('pointerdown', function (e) { drag = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); });
    canvas.addEventListener('pointermove', function (e) { if (!drag) return; state.yaw += (e.clientX - drag.x) * 0.005; state.pitch = Math.max(-1.3, Math.min(1.2, state.pitch - (e.clientY - drag.y) * 0.004)); drag = { x: e.clientX, y: e.clientY }; });
    canvas.addEventListener('pointerup', function () { drag = null; });
    var modeEl = document.getElementById('mode');
    function updateMode() { if (modeEl) modeEl.textContent = state.mode === 'fly' ? 'flying' : 'walking'; }
    // F: take off 30 m and look down a little (before, F only changed the mode and nothing moved until Space was held)
    function toggleFly() {
      if (state.mode === 'fly') { state.mode = 'walk'; }
      else { state.mode = 'fly'; state.y = G(state.x, state.z) + 30; state.pitch = Math.min(state.pitch, -0.3); }
      updateMode();
    }
    window.__chandraCity.toggleFly = toggleFly;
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
    var DEPTH_FAR = 400, FOV = 1.15;
    var sunDir = [sun[0] / sl, sun[1] / sl, sun[2] / sl];
    function updateShadow() {
      if (!shadow) return;
      if (!shadow.at || Math.hypot(state.x - shadow.at[0], state.z - shadow.at[1]) > SHADOW_MOVE) {
        shadow.at = [state.x, state.z];
        shadow.mat = sunMatrix(state.x, G(state.x, state.z), state.z, sunDir);
        gl.bindFramebuffer(gl.FRAMEBUFFER, shadow.fb); gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
        gl.clearColor(1, 1, 1, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.useProgram(shadow.prog); gl.uniformMatrix4fv(shadow.uLight, false, shadow.mat);
        gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.depthFunc(gl.LESS); gl.disable(gl.POLYGON_OFFSET_FILL);
        bind(solidG); gl.drawArrays(gl.TRIANGLES, 0, solidG.count);
        if (townG) { bind(townG); gl.drawArrays(gl.TRIANGLES, 0, townG.count); }
        if (figG) { bind(figG); gl.drawArrays(gl.TRIANGLES, 0, figG.count); }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.useProgram(prog);
        state.lighting.shadowRenders++;
      }
      gl.uniformMatrix4fv(U.uLight, false, shadow.mat); gl.uniform1f(U.uShadowOn, 1);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, shadow.tex); gl.activeTexture(gl.TEXTURE0);
    }
    function draw(now, dt, pass) {
      updateShadow();
      var w = canvas.clientWidth, h = canvas.clientHeight;
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      gl.viewport(0, 0, w, h);
      var sky = look.sky, amb = look.amb;
      if (look.thunder) {
        if (now > nextFlash) { flashUntil = now + 110; nextFlash = now + 5000 + Math.random() * 15000; state.flashes = (state.flashes || 0) + 1; }
        if (now < flashUntil) { sky = [sky[0] * 0.3 + 0.6, sky[1] * 0.3 + 0.62, sky[2] * 0.3 + 0.7]; amb = amb + 0.7; }
      }
      gl.uniform3f(U.uSky, sky[0], sky[1], sky[2]); gl.uniform1f(U.uAmb, amb); gl.uniform1f(U.uSunAmt, look.sunAmt);
      gl.uniform2f(U.uFog, look.fogNear, look.fogFar); gl.uniform1f(U.uWet, look.wet); gl.uniform1f(U.uNight, look.night);
      gl.uniform1f(U.uPass, pass); gl.uniform1f(U.uDepthFar, DEPTH_FAR);
      if (pass === 1) gl.clearColor(0.86, 0.87, 0.88, 1); else if (pass === 2) gl.clearColor(0, 0, 0, 1); else gl.clearColor(sky[0], sky[1], sky[2], 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniformMatrix4fv(U.uProj, false, perspective(FOV, w / Math.max(1, h), 0.3, 3000));
      gl.uniformMatrix4fv(U.uView, false, lookDir([state.x, state.y, state.z], state.yaw, state.pitch));
      gl.uniform3f(U.uEye, state.x, state.y, state.z); gl.uniform1f(U.uTime, (now - t0) / 1000);
      gl.enable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
      // the ground and solid things first, writing depth; then water and streets laid on them in order, tested
      // against that depth (a hill in front hides a street behind it) but not writing it, pulled forward a little
      gl.depthMask(true); gl.depthFunc(gl.LESS); bind(groundG); gl.drawArrays(gl.TRIANGLES, 0, groundG.count);
      bind(solidG); gl.drawArrays(gl.TRIANGLES, 0, solidG.count);
      if (townG) { bind(townG); gl.drawArrays(gl.TRIANGLES, 0, townG.count); }
      if (figG && !figuresHidden) { bind(figG); gl.drawArrays(gl.TRIANGLES, 0, figG.count); }
      var afc = figuresHidden ? 0 : animFigures(now);
      if (afc) { gl.bindBuffer(gl.ARRAY_BUFFER, animBuf); gl.bufferData(gl.ARRAY_BUFFER, animArr.subarray(0, afc * 14), gl.DYNAMIC_DRAW); bind({ buf: animBuf }); gl.drawArrays(gl.TRIANGLES, 0, afc); }
      gl.depthMask(false); gl.depthFunc(gl.LEQUAL); gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-2, -6);
      bind(overG); gl.drawArrays(gl.TRIANGLES, 0, overG.count);
      gl.disable(gl.POLYGON_OFFSET_FILL); gl.depthMask(true); gl.depthFunc(gl.LESS);
      // cars and people: moved on the CPU, rebuilt into one dynamic buffer each frame, only those near the eye
      traffic.update(dt, state.x, state.z);
      var dynCount = traffic.fill(dynArr, state.x, state.z);
      gl.bindBuffer(gl.ARRAY_BUFFER, dynBuf); gl.bufferData(gl.ARRAY_BUFFER, dynArr.subarray(0, dynCount * 14), gl.DYNAMIC_DRAW);
      bind({ buf: dynBuf }); if (dynCount && !trafficHidden) gl.drawArrays(gl.TRIANGLES, 0, dynCount);
      if (pass) { state.frames++; return; }   // a take's clay and depth passes: the set and its traffic only
      var cc = fillCouriers(performance.now() / 1000);
      if (cc) { gl.bindBuffer(gl.ARRAY_BUFFER, courierBuf); gl.bufferData(gl.ARRAY_BUFFER, courierArr.subarray(0, cc * 14), gl.DYNAMIC_DRAW); bind({ buf: courierBuf }); gl.drawArrays(gl.TRIANGLES, 0, cc); }
      var bc = fillBeacons(performance.now() / 1000); state.beaconsDrawn = bc / 12;
      if (bc) { gl.disable(gl.CULL_FACE); gl.bindBuffer(gl.ARRAY_BUFFER, beaconBuf); gl.bufferData(gl.ARRAY_BUFFER, beaconArr.subarray(0, bc * 14), gl.DYNAMIC_DRAW); bind({ buf: beaconBuf }); gl.drawArrays(gl.TRIANGLES, 0, bc); }
      var pc = fillPrecip(dt); state.precipDrawn = pc / 6;
      if (pc) { gl.depthMask(false); gl.bindBuffer(gl.ARRAY_BUFFER, precipBuf); gl.bufferData(gl.ARRAY_BUFFER, precipArr.subarray(0, pc * 14), gl.DYNAMIC_DRAW); bind({ buf: precipBuf }); gl.drawArrays(gl.TRIANGLES, 0, pc); gl.depthMask(true); }
      state.cars = traffic.cars.length; state.people = traffic.people.length; state.lights = traffic.junctions.length; state.redStopped = traffic.redStopped; state.redStopSeconds = +traffic.redStopSeconds.toFixed(1); state.waiting = traffic.waiting; state.waitSeconds = +traffic.waitSeconds.toFixed(1); state.yielding = traffic.yielding; state.carTravel = traffic.carTravel; state.walkTravel = traffic.walkTravel; state.drawnTraffic = dynCount / 3;
      var err = gl.getError(); if (err) state.glError = 'GL error ' + err;
      state.frames++;
    }


    // ── takes: record the camera, reset, re-take, replay; draw any moment of a take as colour, clay or depth ─────
    // R starts and stops recording, P puts the camera back where the take (or the walk) began, O plays the last take.
    // A take is JSON: { kind:'chandra-take', version:1, fov, aspect, durationS, frames:[[t, x, y, z, yaw, pitch], …] }.
    var startPose = { x: state.x, y: state.y, z: state.z, yaw: state.yaw, pitch: state.pitch, mode: state.mode };

    // ── characters: 3-D models placed in the city (setFigures, from figures.js beside the page). Each stands on the
    // ground, faces the walker's start, casts a shadow, blocks walking, and Enter shows its card. Triangles arrive as
    // base64 Float32 (9 numbers each, metres, feet at y 0) with one RGB colour per triangle; drawn flat-shaded, each
    // normal turned outward from the figure's middle (generated meshes keep no single winding).
    var figures = [], figG = null, figuresHidden = false;   // renderFrame({hideFigures}) draws a moment without them
    // renderFrame({hideTraffic}): cars and people advance frame by frame from page load, so a measurement of the city's
    // characters (take-render figureTimeline) draws without them to get the same answer every time
    var trafficHidden = false;
    // characters that move (a rigged clip baked by the server: figures.js animatedPayload) are rebuilt every frame
    var animFigs = [], animArr = new Float32Array(0), animBuf = gl.createBuffer();
    function b64(s, T) { var bin = atob(s), u = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new T(u.buffer); }
    // the moving characters at time `now` (ms): blend the two nearest baked frames; a walker goes walkM metres along its
    // facing and back at 1.2 m/s. Writes the triangles into animArr; returns the vertex count.
    function animFigures(now) {
      if (!animFigs.length) return 0;
      var total = 0; animFigs.forEach(function (a) { total += a.ix.length; });
      if (animArr.length < total * 14) animArr = new Float32Array(total * 14);
      // time since the page started, not the page's absolute clock: renderFrame draws moment t as t0 + t, so a take's
      // moment puts every walker in the same place however long after loading it is drawn
      var o = 0, sec = Math.max(0, now - t0) / 1000;
      animFigs.forEach(function (a) {
        var A = a.A, k = A.verts, F = A.frameCount, tt = sec * A.fps, i = Math.floor(tt) % F, j = (i + 1) % F, u = tt - Math.floor(tt), q = A.q;
        var bx = a.x, bz = a.z, head = a.face;
        if (a.walkM > 0) {
          var L = a.walkM, sp = 1.2, per = 2 * L / sp, ph = sec % per, out = ph < L / sp, d = out ? ph * sp : 2 * L - ph * sp;
          bx = a.x + Math.sin(a.face) * d; bz = a.z + Math.cos(a.face) * d; if (!out) head = a.face + Math.PI;
        }
        a.cx = bx; a.cz = bz;
        var gy = G(bx, bz), c = Math.cos(head), s = Math.sin(head), fr = a.fr, I0 = i * k * 3, I1 = j * k * 3;
        var P = function (v) { var b = v * 3, px = (fr[I0 + b] * (1 - u) + fr[I1 + b] * u) * q, py = (fr[I0 + b + 1] * (1 - u) + fr[I1 + b + 1] * u) * q, pz = (fr[I0 + b + 2] * (1 - u) + fr[I1 + b + 2] * u) * q; return [bx + px * c + pz * s, gy + py, bz - px * s + pz * c]; };
        for (var t = 0; t < a.ix.length; t += 3) {
          var p0 = P(a.ix[t]), p1 = P(a.ix[t + 1]), p2 = P(a.ix[t + 2]);
          var ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2], vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
          var nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, nl = Math.hypot(nx, ny, nz) || 1;
          var mx = (p0[0] + p1[0] + p2[0]) / 3 - bx, my = (p0[1] + p1[1] + p2[1]) / 3 - gy - a.h / 2, mz = (p0[2] + p1[2] + p2[2]) / 3 - bz;
          if (nx * mx + ny * my + nz * mz < 0) { nx = -nx; ny = -ny; nz = -nz; }
          var r = a.cols[t] / 255, g = a.cols[t + 1] / 255, bl = a.cols[t + 2] / 255;
          [p0, p1, p2].forEach(function (p) { animArr[o++] = p[0]; animArr[o++] = p[1]; animArr[o++] = p[2]; animArr[o++] = nx / nl; animArr[o++] = ny / nl; animArr[o++] = nz / nl; animArr[o++] = 0; animArr[o++] = 0; animArr[o++] = r; animArr[o++] = g; animArr[o++] = bl; animArr[o++] = 0; animArr[o++] = 0; animArr[o++] = 0; });
        }
      });
      return o / 14;
    }
    applyFigures = function (list) {
      list = Array.isArray(list) ? list : [];
      var m = new Mesh(); figures = []; animFigs = [];
      list.forEach(function (f, n) {
        // where: given in the city's metres, else beside the walk's start, a few metres ahead and spread sideways
        var fx = Math.sin(startPose.yaw), fz = -Math.cos(startPose.yaw), side = (n % 2 ? 1 : -1) * Math.ceil(n / 2) * 2.6;
        var x = f.at ? f.at[0] : startPose.x + fx * 7 - fz * side, z = f.at ? f.at[1] : startPose.z + fz * 7 + fx * side, gy = G(x, z);
        var face = f.yaw != null ? f.yaw : Math.atan2(startPose.x - x, startPose.z - z);   // turned toward the start
        if (f.anim) {
          animFigs.push({ x: x, z: z, face: face, h: f.height || 1.7, walkM: f.walkM || 0, A: f.anim, fr: b64(f.anim.frames, Int16Array), ix: b64(f.anim.indices, Uint32Array), cols: b64(f.anim.cols, Uint8Array) });
          var ra = f.r || 0.5;
          figures.push({ id: 'figure:' + (f.id || n), x: x - ra, z: z - ra, w: 2 * ra, d: 2 * ra, cx: x, cz: z, r: ra, h: f.height || 1.7, base: gy, label: f.name || 'A character', verb: 'meet', open: { type: 'text', text: f.about || f.name || '' }, type: 'figure', moving: f.anim.clip });
          return;
        }
        var tris = b64(f.tris, Float32Array), cols = b64(f.cols, Uint8Array);
        var c = Math.cos(face), s = Math.sin(face), r = 0;
        for (var t = 0; t < tris.length; t += 9) {
          var P = [0, 1, 2].map(function (k) { var px = tris[t + k * 3], py = tris[t + k * 3 + 1], pz = tris[t + k * 3 + 2]; return [x + px * c + pz * s, gy + py, z - px * s + pz * c]; });
          for (var k2 = 0; k2 < 3; k2++) r = Math.max(r, Math.hypot(P[k2][0] - x, P[k2][2] - z));
          var ux = P[1][0] - P[0][0], uy = P[1][1] - P[0][1], uz = P[1][2] - P[0][2], vx = P[2][0] - P[0][0], vy = P[2][1] - P[0][1], vz = P[2][2] - P[0][2];
          var nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, nl = Math.hypot(nx, ny, nz) || 1;
          var mx = (P[0][0] + P[1][0] + P[2][0]) / 3 - x, my = (P[0][1] + P[1][1] + P[2][1]) / 3 - gy - (f.height || 1.7) / 2, mz = (P[0][2] + P[1][2] + P[2][2]) / 3 - z;
          if (nx * mx + ny * my + nz * mz < 0) { nx = -nx; ny = -ny; nz = -nz; }
          var col = [cols[t / 3] / 255, cols[t / 3 + 1] / 255, cols[t / 3 + 2] / 255];
          for (var k3 = 0; k3 < 3; k3++) m.vert(P[k3][0], P[k3][1], P[k3][2], nx / nl, ny / nl, nz / nl, 0, 0, col, 0, 0, 0);
        }
        figures.push({ id: 'figure:' + (f.id || n), x: x - r, z: z - r, w: 2 * r, d: 2 * r, cx: x, cz: z, r: r, h: f.height || 1.7, base: gy, label: f.name || 'A character', verb: 'meet', open: { type: 'text', text: f.about || f.name || '' }, type: 'figure' });
      });
      if (figG) gl.deleteBuffer(figG.buf);
      figG = m.v.length ? upload(m) : null;
      state.figures = figures.map(function (q) { return { name: q.label, x: +q.cx.toFixed(1), z: +q.cz.toFixed(1), r: +q.r.toFixed(2), moving: q.moving || null }; });
      state.animFigures = animFigs.length;
      if (shadow) shadow.at = null;
    };
    state.figures = [];
    if (pendingFigures) { applyFigures(pendingFigures); pendingFigures = null; }
    var take = { recording: null, last: null, playing: null, frozen: false };
    function pose() { return { x: state.x, y: state.y, z: state.z, yaw: state.yaw, pitch: state.pitch, mode: state.mode }; }
    function setPose(p) { state.x = p.x; state.y = p.y; state.z = p.z; state.yaw = p.yaw; state.pitch = p.pitch; if (p.mode) state.mode = p.mode; }
    function recordSample(now) {
      var r = take.recording, t = (now - r.at) / 1000;
      if (t < 0) return;
      if (r.frames.length && t - r.frames[r.frames.length - 1][0] < 1 / 60) return;
      r.frames.push([+t.toFixed(4), +state.x.toFixed(3), +state.y.toFixed(3), +state.z.toFixed(3), +state.yaw.toFixed(5), +state.pitch.toFixed(5)]);
    }
    function startRecording() { take.playing = null; take.recording = { at: performance.now(), from: pose(), frames: [] }; state.recording = true; }
    function stopRecording() {
      var r = take.recording; take.recording = null; state.recording = false;
      if (!r || r.frames.length < 2) return null;
      var w = canvas.clientWidth, h = canvas.clientHeight;
      take.last = { kind: 'chandra-take', version: 1, page: location.pathname, fov: FOV, aspect: +(w / Math.max(1, h)).toFixed(4), mode: r.from.mode, durationS: r.frames[r.frames.length - 1][0], frames: r.frames };
      if (geometryHash) take.last.geometry_sha256 = geometryHash;
      state.takes = (state.takes || 0) + 1; offerDownload(take.last);
      return take.last;
    }
    function resetPose() { take.playing = null; setPose(take.last ? frameToPose(take.last.frames[0], take.last.mode) : startPose); }
    function frameToPose(f, mode) { return { x: f[1], y: f[2], z: f[3], yaw: f[4], pitch: f[5], mode: mode }; }
    // linear between samples; yaw the short way round
    function sampleTake(tk, t) {
      var F = tk.frames, i = 0;
      if (t <= F[0][0]) return frameToPose(F[0], tk.mode);
      if (t >= F[F.length - 1][0]) return frameToPose(F[F.length - 1], tk.mode);
      var lo = 0, hi = F.length - 1; while (hi - lo > 1) { i = (lo + hi) >> 1; if (F[i][0] <= t) lo = i; else hi = i; }
      var a = F[lo], b = F[hi], u = (t - a[0]) / Math.max(1e-6, b[0] - a[0]);
      var dy = b[4] - a[4]; dy = dy - Math.round(dy / (2 * Math.PI)) * 2 * Math.PI;
      return { x: a[1] + (b[1] - a[1]) * u, y: a[2] + (b[2] - a[2]) * u, z: a[3] + (b[3] - a[3]) * u, yaw: a[4] + dy * u, pitch: a[5] + (b[5] - a[5]) * u, mode: tk.mode };
    }
    var takeEl = document.createElement('div');
    takeEl.id = 'take';
    // in a page with a dock (world-builder's city page) the take bar joins the bottom-left column; else it stands alone
    var dock = document.getElementById('dock');
    takeEl.style.cssText = (dock ? 'position:static;' : 'position:fixed;left:12px;bottom:12px;z-index:5;') + 'font:13px system-ui,sans-serif;color:#fff;background:rgba(0,0,0,.55);padding:6px 10px;border-radius:8px;pointer-events:auto';
    (dock || document.body).appendChild(takeEl);
    var takeLink = null, takeTextButton = null;
    var takeText = document.createElement('textarea');
    takeText.setAttribute('aria-label', 'Recorded take JSON');
    takeText.readOnly = true;
    takeText.style.cssText = 'display:none;width:min(420px,80vw);height:90px;font:11px monospace';
    (dock || document.body).appendChild(takeText);
    function offerDownload(tk) {
      try {
        if (takeLink) URL.revokeObjectURL(takeLink.href);
        takeLink = document.createElement('a');
        takeLink.href = URL.createObjectURL(new Blob([JSON.stringify(tk)], { type: 'application/json' }));
        takeLink.download = 'take-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
        takeLink.textContent = 'Save take (' + tk.durationS.toFixed(1) + ' s)'; takeLink.style.color = '#ffd166'; takeLink.style.marginLeft = '8px';
      } catch (e) { takeLink = null; }
      takeText.value = JSON.stringify(tk);
      takeText.style.display = 'none';
      takeTextButton = document.createElement('button');
      takeTextButton.textContent = 'Show take JSON';
      takeTextButton.style.marginLeft = '8px';
      takeTextButton.onclick = function () { takeText.style.display = 'block'; takeText.focus(); takeText.select(); };
    }
    var hudKey = '';
    function updateTakeHud(now) {
      var text = take.recording ? '● REC ' + ((now - take.recording.at) / 1000).toFixed(1) + ' s · R to stop'
        : take.playing ? '▶ playing take · ' + ((now - take.playing.at) / 1000).toFixed(1) + ' s'
        : take.last ? 'Take ' + take.last.durationS.toFixed(1) + ' s · O play · P reset · R re-take'
        : 'R record a camera take · P reset pose';
      var key = text.replace(/[\d.]+ s/g, '') + (take.recording || take.playing ? Math.floor(now / 100) : '') + (takeLink ? takeLink.href : '');
      if (key === hudKey) return; hudKey = key;
      takeEl.textContent = text;
      if (!take.recording && takeLink) takeEl.appendChild(takeLink);
      if (!take.recording && takeTextButton) takeEl.appendChild(takeTextButton);
    }
    addEventListener('keydown', function (e) {
      if (e.repeat) return;
      if (e.code === 'KeyR') { if (take.recording) stopRecording(); else startRecording(); }
      else if (e.code === 'KeyP') resetPose();
      else if (e.code === 'KeyO' && take.last && !take.recording) { setPose(frameToPose(take.last.frames[0], take.last.mode)); take.playing = { take: take.last, at: performance.now() }; }
    });
    var PASSES = { color: 0, clay: 1, depth: 2 };
    Object.assign(window.__chandraCity, {
      startRecording: startRecording, stopRecording: stopRecording, resetPose: resetPose, lastTake: function () { return take.last; },
      sampleTake: sampleTake, pose: pose, setPose: setPose,
      // stop the live loop and draw exactly one moment of a take, returned as an image (used by the take renderer)
      freeze: function (on) { take.frozen = !!on; },
      renderFrame: function (o) {
        var p = o.take ? sampleTake(o.take, o.t || 0) : o.pose;
        if (p) setPose(p);
        if (o.take && o.take.fov) FOV = o.take.fov;
        var tms = (o.time != null ? o.time : (o.t || 0)) * 1000;
        figuresHidden = !!o.hideFigures; trafficHidden = !!o.hideTraffic;
        draw(t0 + tms, o.dt != null ? o.dt : 1 / 24, PASSES[o.pass] || 0);
        figuresHidden = false; trafficHidden = false;
        var url = canvas.toDataURL(o.type || 'image/jpeg', o.quality || 0.9);
        if (!o.stats) return url;
        // brightness spread of a small copy, read in the same task (the drawing buffer is not kept after it)
        var sc = document.createElement('canvas'); sc.width = 64; sc.height = 36; var sx = sc.getContext('2d');
        sx.drawImage(canvas, 0, 0, 64, 36); var d = sx.getImageData(0, 0, 64, 36).data, sum = 0, sq = 0, n = d.length / 4;
        for (var i = 0; i < d.length; i += 4) { var v = (d[i] + d[i + 1] + d[i + 2]) / 3; sum += v; sq += v * v; }
        var mean = sum / n; return { url: url, mean: mean, std: Math.sqrt(Math.max(0, sq / n - mean * mean)) };
      },
    });
    function frame(now) {
      if (take.frozen) { requestAnimationFrame(frame); return; }   // a take is being rendered frame by frame
      var dt = Math.min(0.1, (now - last) / 1000); last = now;
      if (take.playing) {
        var pt = (now - take.playing.at) / 1000;
        if (pt > take.playing.take.durationS) take.playing = null; else setPose(sampleTake(take.playing.take, pt));
      }
      var k = take.playing ? function () { return false; } : function (c) { return keys[c] || held[c]; };
      var run = state.mode === 'walk' && (k('ShiftLeft') || k('ShiftRight')), speed = state.mode === 'fly' ? 28 : run ? 11 : 4.5;
      if (k('ArrowLeft')) state.yaw -= 1.6 * dt; if (k('ArrowRight')) state.yaw += 1.6 * dt;
      var fwd = (k('KeyW') || k('ArrowUp') ? 1 : 0) - (k('KeyS') || k('ArrowDown') ? 1 : 0), side = (k('KeyD') ? 1 : 0) - (k('KeyA') ? 1 : 0);
      // flying, W/S go where you look (up or down too); walking, along the ground
      var flat = state.mode === 'fly' ? Math.cos(state.pitch) : 1;
      if (fwd && state.mode === 'fly') state.y += Math.sin(state.pitch) * fwd * speed * dt;
      if (fwd || side) {
        var dx = (Math.sin(state.yaw) * fwd * flat + Math.cos(state.yaw) * side) * speed * dt, dz = (-Math.cos(state.yaw) * fwd * flat + Math.sin(state.yaw) * side) * speed * dt;
        // slide along walls: try each axis on its own
        if (!solidAt(state.x + dx, state.z, state.y)) state.x += dx; else state.blocked++;
        if (!solidAt(state.x, state.z + dz, state.y)) state.z += dz; else state.blocked++;
      }
      var gnd = G(state.x, state.z);
      if (state.mode === 'fly') { if (k('Space') || k('KeyE')) state.y += 18 * dt; if (k('ShiftLeft') || k('ShiftRight') || k('KeyQ')) state.y -= 18 * dt; state.y = Math.max(gnd + 1.7, state.y); }
      else state.y = gnd + 1.7;
      state.ground = gnd;
      var lim = ext * 1.5; state.x = Math.max(-lim, Math.min(lim, state.x)); state.z = Math.max(-lim, Math.min(lim, state.z));

      draw(now, dt, 0);
      if (take.recording) recordSample(now);
      updateTakeHud(now);

      // the nearest named place, for the HUD
      var near = null;
      signs.forEach(function (s) { var d = Math.hypot(s.px - state.x, s.pz - state.z); if (!near || d < near.d) near = { name: s.name, cat: s.cat, d: d }; });
      var ns = town.length || openables.length || (figures && figures.length) ? nearestStructure(12) : null;
      state.nearest = ns ? ns.q.label : near && near.d < 60 ? near.name : null;
      state.nearStructure = ns ? ns.q.id : null;
      var hud = document.getElementById('near');
      if (hud) hud.textContent = ns ? ns.q.label + ' · press Enter to ' + ns.q.verb : near && near.d < 60 ? (SIGN_ICON[near.cat] || '') + ' ' + near.name + ' · ' + Math.round(near.d) + ' m' : '';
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

  window.ChandraCity = { mount: mount, triangulate: triangulate, exportStatic: exportStatic, makeTraffic: makeTraffic, weatherLook: weatherLook, setWeather: setWeather, setSignals: setSignals, setBeacons: setBeacons, setStructures: setStructures, setFigures: setFigures, setWorks: setWorks, setCouriers: setCouriers, gridRoute: gridRoute };
})();
