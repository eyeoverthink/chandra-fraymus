// Traffic network — routed trips over a real street graph, with the same driver model the junction lab
// validated against Webster (traffic-lab.js). Pure and seeded: no DOM, network or clock.
//
// Gate for this layer (fixed before the first run, 2026-12-03):
//   1. reduction: a network that is one crossroads reproduces the junction lab's mean delay within 10 %;
//   2. conservation: every trip created is delivered or still in the network — none vanish;
//   3. low demand: mean trip delay equals the sum over the trip's signals of Webster's uniform delay
//      c(1−λ)²/2 within ±25 % (at near-zero flow the other terms of his formula vanish).
// `validateNetwork()` runs all three. What it does NOT model yet, and so may not be used to judge:
// conflicts at junctions without lights (cars there pass through each other), turning speeds, lanes
// (one per direction), one-way streets, parking, pedestrians.

import { IDM, idmAccel, rng, signalPlan, lightAt, fitSaturation } from './traffic-lab.js';

const AMBER_STOP_DECEL = 3.0;

// ── Street graph ──────────────────────────────────────────────────────────────────────────────────
// roads: [{ line: [[x, z], …], w, major, path }] in metres (cityData's shape). Drivable streets are split
// wherever they cross or meet; crossings within `merge` metres are one node.
export function buildNetwork(roads, { merge = 8, snap = 2, minWidth = 5, speeds = { major: 13.9, minor: 11.1 } } = {}) {
  const drive = roads.filter(r => !r.path && (r.w ?? 7) >= minWidth && r.line && r.line.length >= 2);
  const R = drive.map(r => {
    const cum = [0];
    for (let i = 1; i < r.line.length; i++) cum.push(cum[i - 1] + Math.hypot(r.line[i][0] - r.line[i - 1][0], r.line[i][1] - r.line[i - 1][1]));
    return { line: r.line, cum, L: cum[cum.length - 1], major: !!r.major, name: r.name || null };
  }).filter(r => r.L >= 3);

  // Crossings: segment pairs within shared 25 m cells, plus endpoints that touch another street.
  const CELL = 25, cells = new Map(), segs = [];
  R.forEach((r, ri) => {
    for (let j = 1; j < r.line.length; j++) {
      const a = r.line[j - 1], b = r.line[j], si = segs.length;
      segs.push({ ri, j, a, b, s0: r.cum[j - 1], len: r.cum[j] - r.cum[j - 1] });
      const x0 = Math.floor(Math.min(a[0], b[0]) / CELL), x1 = Math.floor(Math.max(a[0], b[0]) / CELL);
      const z0 = Math.floor(Math.min(a[1], b[1]) / CELL), z1 = Math.floor(Math.max(a[1], b[1]) / CELL);
      for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
        const k = x + ',' + z; if (!cells.has(k)) cells.set(k, []); cells.get(k).push(si);
      }
    }
  });
  const hits = [], seen = new Set();
  for (const list of cells.values()) {
    for (let p = 0; p < list.length; p++) for (let q = p + 1; q < list.length; q++) {
      const A = segs[list[p]], B = segs[list[q]];
      if (A.ri === B.ri) continue;
      const key = list[p] < list[q] ? list[p] + ':' + list[q] : list[q] + ':' + list[p];
      if (seen.has(key)) continue; seen.add(key);
      const rx = A.b[0] - A.a[0], rz = A.b[1] - A.a[1], sx = B.b[0] - B.a[0], sz = B.b[1] - B.a[1];
      const den = rx * sz - rz * sx;
      if (Math.abs(den) < 1e-9) continue;
      const qx = B.a[0] - A.a[0], qz = B.a[1] - A.a[1];
      const t = (qx * sz - qz * sx) / den, u = (qx * rz - qz * rx) / den;
      const ea = snap / Math.max(A.len, 1e-9), eb = snap / Math.max(B.len, 1e-9);
      if (t < -ea || t > 1 + ea || u < -eb || u > 1 + eb) continue;
      const tc = Math.max(0, Math.min(1, t)), uc = Math.max(0, Math.min(1, u));
      hits.push({ x: A.a[0] + rx * tc, z: A.a[1] + rz * tc, cuts: [{ ri: A.ri, s: A.s0 + A.len * tc }, { ri: B.ri, s: B.s0 + B.len * uc }] });
    }
  }
  // Endpoints touching (tiles cut streets at their borders; continuations share an end).
  const ends = [];
  R.forEach((r, ri) => { ends.push({ ri, s: 0, p: r.line[0] }, { ri, s: r.L, p: r.line[r.line.length - 1] }); });
  for (let i = 0; i < ends.length; i++) for (let j = i + 1; j < ends.length; j++) {
    const A = ends[i], B = ends[j];
    if (A.ri !== B.ri && Math.hypot(A.p[0] - B.p[0], A.p[1] - B.p[1]) <= snap) {
      hits.push({ x: (A.p[0] + B.p[0]) / 2, z: (A.p[1] + B.p[1]) / 2, cuts: [{ ri: A.ri, s: A.s }, { ri: B.ri, s: B.s }] });
    }
  }
  // Cluster hits within `merge` metres into nodes (union–find).
  const parent = hits.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < hits.length; i++) for (let j = i + 1; j < hits.length; j++) {
    if (Math.hypot(hits[i].x - hits[j].x, hits[i].z - hits[j].z) <= merge) parent[find(i)] = find(j);
  }
  const nodes = [], nodeOf = new Map();
  hits.forEach((h, i) => {
    const root = find(i);
    if (!nodeOf.has(root)) { nodeOf.set(root, nodes.length); nodes.push({ id: nodes.length, x: 0, z: 0, n: 0 }); }
    const nd = nodes[nodeOf.get(root)]; nd.x += h.x; nd.z += h.z; nd.n++;
  });
  nodes.forEach(nd => { nd.x /= nd.n; nd.z /= nd.n; delete nd.n; });
  // Cuts per street: one per node (the median position when a street meets a node twice).
  const cutsBy = R.map(() => new Map());
  hits.forEach((h, i) => {
    const nid = nodeOf.get(find(i));
    for (const c of h.cuts) { const m = cutsBy[c.ri]; if (!m.has(nid)) m.set(nid, []); m.get(nid).push(c.s); }
  });
  const edges = [], edgeKey = new Map();
  const addNode = (x, z) => { const nd = { id: nodes.length, x, z }; nodes.push(nd); return nd.id; };
  const pointAt = (r, s) => {
    let i = 1; while (i < r.cum.length - 1 && r.cum[i] < s) i++;
    const a = r.line[i - 1], b = r.line[i], seg = r.cum[i] - r.cum[i - 1] || 1, u = Math.max(0, Math.min(1, (s - r.cum[i - 1]) / seg));
    return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
  };
  R.forEach((r, ri) => {
    const cuts = [...cutsBy[ri].entries()].map(([nid, ss]) => { ss.sort((a, b) => a - b); return { nid, s: ss[Math.floor(ss.length / 2)] }; });
    cuts.sort((a, b) => a.s - b.s);
    if (!cuts.length || cuts[0].s > merge) cuts.unshift({ nid: addNode(...r.line[0]), s: 0 });
    if (cuts[cuts.length - 1].s < r.L - merge) cuts.push({ nid: addNode(...r.line[r.line.length - 1]), s: r.L });
    for (let k = 1; k < cuts.length; k++) {
      const A = cuts[k - 1], B = cuts[k];
      if (A.nid === B.nid) continue;
      const len = B.s - A.s;
      if (len < 1) continue;
      const key = A.nid < B.nid ? A.nid + '-' + B.nid : B.nid + '-' + A.nid;
      if (edgeKey.has(key) && edges[edgeKey.get(key)].len <= len) continue;
      // Bearings leaving each end, taken 10 m (or half the edge) inside it.
      const inA = pointAt(r, A.s + Math.min(10, len / 2)), inB = pointAt(r, B.s - Math.min(10, len / 2));
      const na = nodes[A.nid], nb = nodes[B.nid];
      const e = { a: A.nid, b: B.nid, len, major: r.major, name: r.name,
        bearA: Math.atan2(inA[1] - na.z, inA[0] - na.x), bearB: Math.atan2(inB[1] - nb.z, inB[0] - nb.x) };
      if (edgeKey.has(key)) edges[edgeKey.get(key)] = e; else { edgeKey.set(key, edges.length); edges.push(e); }
    }
  });
  // Directed links, one lane each way.
  const links = [];
  edges.forEach((e, ei) => {
    const v0 = e.major ? speeds.major : speeds.minor;
    links.push({ id: links.length, from: e.a, to: e.b, len: e.len, v0, edge: ei, arrive: e.bearB, name: e.name });
    links.push({ id: links.length, from: e.b, to: e.a, len: e.len, v0, edge: ei, arrive: e.bearA, name: e.name });
  });
  const out = nodes.map(() => []), inn = nodes.map(() => []);
  links.forEach(l => { out[l.from].push(l.id); inn[l.to].push(l.id); });
  // Signals where three or more streets meet and they run in two directions; each incoming link gets
  // the group of the street it arrives on (parallel to the first arm → 0, across it → 1).
  nodes.forEach((nd, i) => {
    nd.degree = new Set(inn[i].map(id => links[id].edge)).size;
    nd.group = null;
    if (nd.degree < 3) return;
    const ang0 = links[inn[i][0]].arrive, group = {};
    for (const id of inn[i]) {
      let d = Math.abs(links[id].arrive - ang0) % Math.PI;
      if (d > Math.PI / 2) d = Math.PI - d;
      group[id] = d < Math.PI / 4 ? 0 : 1;
    }
    if (new Set(Object.values(group)).size === 2) nd.group = group;
  });
  return { nodes, links, out, inn, edges };
}

// Signal timing for every signalised node: { [nodeId]: { cycle, split, offset } }.
export function defaultTiming(net, { cycle = 60, split = 0.5, offset = 0 } = {}) {
  const t = {};
  net.nodes.forEach(nd => { if (nd.group) t[nd.id] = { cycle, split, offset }; });
  return t;
}

// ── Routing ───────────────────────────────────────────────────────────────────────────────────────
// Shortest free-flow travel time, with `signalPenalty` seconds added per signalised node passed.
export function route(net, from, to, { signalPenalty = 0 } = {}) {
  const n = net.nodes.length, dist = new Float64Array(n).fill(Infinity), via = new Int32Array(n).fill(-1);
  dist[from] = 0;
  const heap = [[0, from]];
  const push = (d, v) => { heap.push([d, v]); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  while (heap.length) {
    const [d, u] = pop();
    if (d > dist[u]) continue;
    if (u === to) break;
    for (const id of net.out[u]) {
      const l = net.links[id];
      const nd = d + l.len / l.v0 + (net.nodes[l.to].group && l.to !== to ? signalPenalty : 0);
      if (nd < dist[l.to]) { dist[l.to] = nd; via[l.to] = id; push(nd, l.to); }
    }
  }
  if (dist[to] === Infinity) return null;
  const path = [];
  for (let v = to; v !== from; v = net.links[via[v]].from) path.unshift(via[v]);
  return path;
}

// ── Simulation ────────────────────────────────────────────────────────────────────────────────────
// trips: [{ from, to, vph }] — Poisson arrivals per pair, each car follows the pair's route.
export function simulateNetwork(net, {
  trips, timing = defaultTiming(net), amber = 3, allRed = 1, seed = 1, duration = 3600, warmup = 600, dt = 0.25,
  idm = IDM, routeOpts = {}, stuckAfter = 300,
} = {}) {
  const rand = rng(seed);
  const sigs = {};
  for (const [nid, tm] of Object.entries(timing)) sigs[nid] = { sig: signalPlan({ cycle: tm.cycle, split: tm.split, amber, allRed }), offset: tm.offset || 0 };
  const lightFor = (link, t) => {
    const nd = net.nodes[link.to];
    if (!nd.group || !sigs[link.to]) return 'green';
    const s = sigs[link.to];
    return lightAt(s.sig, nd.group[link.id], t + s.offset);
  };
  const lane = net.links.map(() => []);           // cars on each link, front (largest x) first
  const prev = net.links.map(() => 'green');
  const sources = [];
  for (const tr of trips) {
    const path = route(net, tr.from, tr.to, routeOpts);
    if (!path || !path.length) continue;
    const q = tr.vph / 3600;
    const free = path.reduce((s, id) => s + net.links[id].len / net.links[id].v0, 0);
    sources.push({ ...tr, path, q, free, waiting: [], next: q > 0 ? -Math.log(1 - rand()) / q : Infinity });
  }
  const end = warmup + duration, done = [];
  let t = 0, created = 0, lastMove = 0, stuck = false, idSeq = 0;
  const nodeWait = {};                            // seconds cars stood (< 1 m/s) on links into each light, after warmup

  while (t < end) {
    // Arrivals and entry.
    for (const src of sources) {
      while (src.next <= t) { src.waiting.push(src.next); src.next += -Math.log(1 - rand()) / src.q; created++; }
      if (!src.waiting.length) continue;
      const first = net.links[src.path[0]], cars = lane[first.id], last = cars[cars.length - 1];
      if (!last || last.x - idm.len - idm.s0 >= Math.max(last.v, 0) * idm.T) {
        const v = last ? Math.min(first.v0, last.v) : first.v0;
        cars.push({ id: idSeq++, src, k: 0, x: 0, v, born: src.waiting.shift(), committed: false, stops: 0, stopped: false, signals: [] });
      }
    }
    // Amber decisions.
    for (const link of net.links) {
      const light = lightFor(link, t);
      if (light === 'amber' && prev[link.id] !== 'amber') {
        for (const c of lane[link.id]) { const d = link.len - c.x; c.committed = d > 0 && (c.v * c.v) / (2 * d) > AMBER_STOP_DECEL; }
      }
      if (light === 'green') for (const c of lane[link.id]) c.committed = false;
      prev[link.id] = light;
    }
    // Accelerations (from the state at the start of the step).
    const acc = new Map();
    for (const link of net.links) {
      const cars = lane[link.id];
      if (!cars.length) continue;
      const light = lightFor(link, t), p = { ...idm, v0: link.v0 };
      cars.forEach((c, i) => {
        let gap = Infinity, dv = 0;
        if (i > 0) { const L = cars[i - 1]; gap = L.x - idm.len - c.x; dv = c.v - L.v; }
        else {
          const nextId = c.src.path[c.k + 1];
          if (nextId !== undefined) {
            const nc = lane[nextId], back = nc[nc.length - 1];
            if (back) { gap = link.len - c.x + back.x - idm.len; dv = c.v - back.v; }
          }
        }
        if (light !== 'green' && !c.committed) { const d = link.len - c.x; if (d >= 0 && d < gap) { gap = d; dv = c.v; } }
        acc.set(c, idmAccel(c.v, gap, dv, p));
      });
    }
    // Move, then hand over to the next link or deliver.
    let moved = false;
    const arrivals = new Map();
    for (const link of net.links) {
      const cars = lane[link.id];
      if (!cars.length) continue;
      const keep = [];
      for (const c of cars) {
        const a = acc.get(c), v1 = c.v + a * dt;
        if (v1 < 0) { c.x += -(c.v * c.v) / (2 * a); c.v = 0; } else { c.x += c.v * dt + 0.5 * a * dt * dt; c.v = v1; }
        if (c.v > 0.1) moved = true;
        if (c.v < 1 && t >= warmup && net.nodes[link.to].group) nodeWait[link.to] = (nodeWait[link.to] || 0) + dt;
        if (c.v < 1 && !c.stopped) { c.stopped = true; c.stops++; } else if (c.v > 5) c.stopped = false;
        if (c.x >= link.len) {
          if (net.nodes[link.to].group) c.signals.push({ node: link.to, link: link.id });
          const nextId = c.src.path[c.k + 1];
          if (nextId === undefined) { done.push({ ...c, src: undefined, srcRef: c.src, at: t + dt }); continue; }
          c.x -= link.len; c.k++; c.committed = false;
          if (!arrivals.has(nextId)) arrivals.set(nextId, []);
          arrivals.get(nextId).push(c);
          continue;
        }
        keep.push(c);
      }
      lane[link.id] = keep;
    }
    for (const [id, list] of arrivals) { lane[id].push(...list); lane[id].sort((p, q) => q.x - p.x); }
    if (moved) lastMove = t;
    else if (t - lastMove > stuckAfter && lane.some(l => l.length)) { stuck = true; break; }
    t += dt;
  }

  const inNetwork = lane.reduce((s, l) => s + l.length, 0);
  const waiting = sources.reduce((s, src) => s + src.waiting.length, 0);
  const counted = done.filter(c => c.born >= warmup && c.born < end);
  const delays = counted.map(c => c.at - c.born - c.srcRef.free);
  const mean = xs => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  return {
    seed, created, delivered: done.length, inNetwork, waiting, stuck, endedAt: t,
    conserved: created === done.length + inNetwork + waiting,
    trips: counted.length,
    meanDelay: mean(delays),
    meanTravel: mean(counted.map(c => c.at - c.born)),
    stopsPerTrip: mean(counted.map(c => c.stops)),
    signalsPerTrip: mean(counted.map(c => c.signals.length)),
    nodeWait,
    finished: counted,
  };
}

// ── The gate ──────────────────────────────────────────────────────────────────────────────────────
export const NETWORK_GATE = Object.freeze({ reductionTolerance: 0.10, lowDemandTolerance: 0.25 });

// A plain crossroads in the junction lab's shape: each trip runs 400 m in and 120 m out (the lab's
// 20 m box + 100 m), so every axis has nodes at ±400, ±120 and 0.
export function crossroads({ arm = 400, out = 120 } = {}) {
  const P = [-arm, -out, 0, out, arm], roads = [];
  for (let i = 1; i < P.length; i++) {
    roads.push({ line: [[0, P[i - 1]], [0, P[i]]], w: 8, major: true });
    roads.push({ line: [[P[i - 1], 0], [P[i], 0]], w: 8, major: true });
  }
  return roads;
}

const near = (net, x, z) => net.nodes.reduce((b, nd) => (Math.hypot(nd.x - x, nd.z - z) < Math.hypot(b.x - x, b.z - z) ? nd : b)).id;

// Uniform delay c(1−λ)²/2 for one approach, with effective green from the fitted lost time.
export function uniformDelay({ cycle, green, amber, lost }) {
  const lam = (green + amber - lost) / cycle;
  return (cycle * (1 - lam) ** 2) / 2;
}

export function validateNetwork({ seeds = 4, sat = fitSaturation() } = {}) {
  const lost = sat.lostPerPhase, amber = 3, allRed = 1;
  // 1. Reduction to the junction lab.
  const net = buildNetwork(crossroads(), { speeds: { major: IDM.v0, minor: IDM.v0 } });
  const N = near(net, 0, -400), S = near(net, 0, 400), W = near(net, -400, 0), E = near(net, 400, 0), C = near(net, 0, 0);
  const Nout = near(net, 0, -120), Sout = near(net, 0, 120), Wout = near(net, -120, 0), Eout = near(net, 120, 0);
  const flows = { N: 500, S: 450, E: 350, W: 300 };
  const cycle = 63, split = 0.6;
  const timing = { [C]: { cycle, split, offset: 0 } };
  // Phase 0 must be the north–south street: if the first arm grouped east–west, swap the split.
  const nsGroup = net.nodes[C].group[net.links.find(l => l.from === N && l.to === C)?.id ?? -1];
  if (nsGroup === 1) timing[C].split = 1 - split;
  const trips = [{ from: N, to: Sout, vph: flows.N }, { from: S, to: Nout, vph: flows.S }, { from: E, to: Wout, vph: flows.E }, { from: W, to: Eout, vph: flows.W }];
  const netDelays = [], labDelays = [];
  return import('./traffic-lab.js').then(({ simulateJunction }) => {
    for (let k = 0; k < seeds; k++) {
      const r = simulateNetwork(net, { trips, timing, seed: 3000 + k });
      netDelays.push(r.meanDelay);
      labDelays.push(simulateJunction({ flows, cycle, split, seed: 3000 + k }).meanDelay);
    }
    const nd = netDelays.reduce((s, x) => s + x, 0) / seeds, ld = labDelays.reduce((s, x) => s + x, 0) / seeds;
    const reduction = { network: +nd.toFixed(2), junctionLab: +ld.toFixed(2), error: +((nd - ld) / ld).toFixed(3) };
    reduction.pass = Math.abs(reduction.error) <= NETWORK_GATE.reductionTolerance;

    // 2 + 3. A 4×4 grid, 200 m blocks, near-zero demand on many routes.
    const grid = gridStreets({ n: 4, block: 200 });
    const gnet = buildNetwork(grid, { speeds: { major: IDM.v0, minor: IDM.v0 } });
    const gt = defaultTiming(gnet, { cycle: 60, split: 0.5 });
    const rand = rng(99);
    Object.values(gt).forEach(tm => { tm.offset = Math.floor(rand() * 60); });
    const ends = gnet.nodes.filter(nd => nd.degree === 1).map(nd => nd.id);
    const gtrips = [];
    for (let i = 0; i < ends.length; i++) for (let j = 0; j < ends.length; j++) if (i !== j) gtrips.push({ from: ends[i], to: ends[j], vph: 2 });
    let conserved = true, predicted = [], observed = [];
    for (let k = 0; k < seeds; k++) {
      const r = simulateNetwork(gnet, { trips: gtrips, timing: gt, seed: 4000 + k });
      conserved = conserved && r.conserved && !r.stuck;
      for (const c of r.finished) {
        let p = 0;
        for (const s of c.signals) {
          const tm = gt[s.node], grp = gnet.nodes[s.node].group[s.link];
          const sig = signalPlan({ cycle: tm.cycle, split: tm.split, amber, allRed });
          p += uniformDelay({ cycle: tm.cycle, green: sig.green[grp], amber, lost });
        }
        predicted.push(p);
        observed.push(c.at - c.born - c.srcRef.free);
      }
    }
    const mp = predicted.reduce((s, x) => s + x, 0) / predicted.length, mo = observed.reduce((s, x) => s + x, 0) / observed.length;
    const lowDemand = { trips: observed.length, predicted: +mp.toFixed(2), observed: +mo.toFixed(2), error: +((mo - mp) / mp).toFixed(3) };
    lowDemand.pass = Math.abs(lowDemand.error) <= NETWORK_GATE.lowDemandTolerance;
    return { gate: NETWORK_GATE, reduction, conservation: { pass: conserved }, lowDemand, pass: reduction.pass && conserved && lowDemand.pass };
  });
}

// An n×n grid of straight streets `block` metres apart, extending one block past the outer ones so
// every street ends in a dead end (where trips start and finish).
export function gridStreets({ n = 4, block = 200 } = {}) {
  const lo = -block, hi = n * block;
  const out = [];
  for (let i = 0; i <= n - 1; i++) {
    const c = i * block;
    out.push({ line: [[c, lo], [c, hi]], w: 8, major: true });
    out.push({ line: [[lo, c], [hi, c]], w: 8, major: true });
  }
  return out;
}
