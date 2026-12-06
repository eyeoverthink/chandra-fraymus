/**
 * Placement checks for things put into a walkable city (2026-12-05, from VibeWorlding, arXiv 2608.15265: placements
 * are judged by plain geometry, not by a model looking at pictures). Pure: no files, no DOM.
 *
 * A placed thing is a circle on the ground: centre (x, z) in the city's metres (x east, z south) and radius r. It may
 * not stand inside a building outline, on water, or overlapping another placed thing by more than `slack` metres.
 * Every check says what is in the way and how deep, so a refusal can be read.
 */

export const SLACK_M = 0.3, SEARCH_M = 40;

export function pointInRing(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance from (x, z) to the nearest edge of an outline. */
export function distToRing(x, z, ring) {
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, az] = ring[j], [bx, bz] = ring[i], dx = bx - ax, dz = bz - az, L = dx * dx + dz * dz;
    const t = L ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L)) : 0;
    best = Math.min(best, Math.hypot(x - (ax + t * dx), z - (az + t * dz)));
  }
  return best;
}

/**
 * What a circle (x, z, r) runs into: [{what: 'building'|'water'|'figure', name, depth}] — depth is how far it reaches in
 * (metres). `others` are other placed circles {name, x, z, r}; buildings {ring, h}; water: outlines.
 */
export function blockers(x, z, r, { buildings = [], water = [], others = [], slack = SLACK_M } = {}) {
  const out = [];
  for (const [i, b] of buildings.entries()) {
    if (!b.ring || b.ring.length < 3 || !(b.h > 0.3)) continue;
    const inside = pointInRing(x, z, b.ring), d = distToRing(x, z, b.ring);
    if (inside || d < r - slack) out.push({ what: 'building', name: b.name || `building ${i}`, depth: +(inside ? r + d : r - d).toFixed(2) });
  }
  for (const [i, ring] of water.entries()) if (ring && ring.length >= 3 && pointInRing(x, z, ring)) out.push({ what: 'water', name: `water ${i}`, depth: +(r + distToRing(x, z, ring)).toFixed(2) });
  for (const o of others) { const gap = Math.hypot(o.x - x, o.z - z) - (o.r + r); if (gap < -slack) out.push({ what: 'figure', name: o.name, depth: +(-gap).toFixed(2) }); }
  return out;
}

/** The nearest spot to (x, z) where the circle runs into nothing: rings of 16 directions, 1 m apart, out to `maxM`. */
export function freeSpot(x, z, r, ctx, { maxM = SEARCH_M, step = 1 } = {}) {
  if (!blockers(x, z, r, ctx).length) return { x, z, moved: 0 };
  for (let d = step; d <= maxM; d += step) {
    let best = null;
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * 2 * Math.PI, px = x + Math.cos(a) * d, pz = z + Math.sin(a) * d;
      if (!blockers(px, pz, r, ctx).length) { best = { x: +px.toFixed(2), z: +pz.toFixed(2), moved: d }; break; }
    }
    if (best) return best;
  }
  return null;
}

/** The city spec a city page was built with (the object handed to ChandraCity.mount), or null. */
export function citySpecFromPage(html) {
  const key = "ChandraCity.mount(document.getElementById('city'), ";
  const at = html.indexOf(key);
  if (at < 0) return null;
  const s = html.slice(at + key.length);
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}' && --depth === 0) { end = i; break; }
  }
  if (end < 0) return null;
  try { return JSON.parse(s.slice(0, end + 1)); } catch { return null; }
}

/** Where the page's walk starts (city.js: spec.start, stepped out of a building and backed off up to 14 m). */
export function walkStart(spec) {
  const st = spec.start || { x: 0, z: 20, yaw: 0 }, ctx = { buildings: spec.buildings || [] };
  const solid = (x, z) => blockers(x, z, 0.01, { ...ctx, slack: 0 }).length > 0;
  let x = st.x, z = st.z; const yaw = st.yaw || 0;
  if (solid(x, z)) z += 8;
  for (let back = 14; back > 0; back -= 2) { const bx = x - Math.sin(yaw) * back, bz = z + Math.cos(yaw) * back; if (!solid(bx, bz)) { x = bx; z = bz; break; } }
  return { x, z, yaw };
}

/** The spot city.js gives the n-th character with no position: 7 m ahead of the walk's start, spread sideways. */
export function defaultSpot(start, n) {
  const fx = Math.sin(start.yaw), fz = -Math.cos(start.yaw), side = (n % 2 ? 1 : -1) * Math.ceil(n / 2) * 2.6;
  return { x: start.x + fx * 7 - fz * side, z: start.z + fz * 7 + fx * side };
}

/** The way a figure faces (radians, city.js convention: 0 = south, π/2 = east): its own, else toward the start. */
export function facing(fig, start) { return fig.yaw != null ? fig.yaw : Math.atan2(start.x - fig.at[0], start.z - fig.at[1]); }
export const COMPASS = { south: 0, east: Math.PI / 2, north: Math.PI, west: -Math.PI / 2 };
export const angleDiff = (a, b) => { const d = ((a - b) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI; return Math.abs(d); };
