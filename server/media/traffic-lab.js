// Traffic lab — a microscopic traffic simulator that has to earn trust before it predicts anything.
//
// Cars follow the Intelligent Driver Model (Treiber, Hennecke & Helbing 2000): each car accelerates toward
// the speed limit and brakes for the car ahead or for a red light. Nothing about queue discharge is typed
// in: how fast a queue empties at green (saturation flow) and how much green is lost at each phase change
// both EMERGE from that behaviour, and are measured, not assumed (`measureSaturation`).
//
// Validation gate (written before the first run, 2026-12-03): with saturation flow and lost time measured
// from the simulation, Webster's (1958) optimum cycle C0 = (1.5L + 5) / (1 − Y) and his delay formula must
// agree with what the simulation itself finds — the delay-minimising cycle within ±25 % of C0, and mean
// delay at C0 within ±25 % of Webster's — for undersaturated demand. Webster's formulas come from a much
// simpler queue model; agreement between the two is evidence the simulator's signals and queues behave
// like real ones. `validateAgainstWebster` runs it. Until it passes, no prediction from here counts.
//
// Pure and deterministic: no DOM, no network, no clock; a seed fixes every random draw.

// Treiber & Kesting, "Traffic Flow Dynamics" (2013), table 11.2, city traffic. The general default
// T = 1.5 s was tried first and failed the gate's first check: it discharged a queue at 1,378 veh/h, below
// the real single-lane band of 1,600–2,100. City drivers leaving a green follow closer; T = 1.0 s gives
// 1,677 veh/h and 2.9 s lost per phase. That is the published set, not a value tuned to pass.
export const IDM = Object.freeze({
  v0: 13.9,   // desired speed, m/s (50 km/h)
  T: 1.0,     // desired time headway, s
  s0: 2.0,    // minimum gap when stopped, m
  a: 1.0,     // maximum acceleration, m/s²
  b: 1.5,     // comfortable deceleration, m/s²
  len: 5.0,   // vehicle length, m
});

const AMBER_STOP_DECEL = 3.0;   // a driver stops at amber if it needs no harder braking than this (m/s²)
const CROSSING = 20;            // width of the junction box, m

export function rng(seed) {
  let st = (seed >>> 0) || 1;
  return () => {
    st = (st + 0x6d2b79f5) >>> 0;
    let t = st;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// IDM acceleration toward a leader `gap` metres ahead closing at `dv` m/s (leader slower → dv > 0).
export function idmAccel(v, gap, dv, p = IDM) {
  const free = 1 - Math.pow(v / p.v0, 4);
  if (gap === Infinity) return p.a * free;
  const sStar = p.s0 + Math.max(0, v * p.T + (v * dv) / (2 * Math.sqrt(p.a * p.b)));
  return p.a * (free - Math.pow(sStar / Math.max(gap, 0.01), 2));
}

// ── Webster (1958) ────────────────────────────────────────────────────────────────────────────────
// L: total lost time per cycle (s); Y: sum over phases of the critical flow ratio q/s.
export function websterCycle(L, Y) {
  if (!(Y < 1)) return Infinity;
  return (1.5 * L + 5) / (1 - Y);
}

// Mean delay per vehicle (s) on one approach: c cycle (s), g effective green (s), q arrivals and
// s saturation flow (both veh/s). Third term is Webster's empirical correction.
export function websterDelay({ c, g, q, s }) {
  const lam = g / c, x = q / (s * lam);
  if (!(x < 1)) return Infinity;
  return (c * (1 - lam) ** 2) / (2 * (1 - lam * x))
    + (x * x) / (2 * q * (1 - x))
    - 0.65 * Math.cbrt(c / (q * q)) * Math.pow(x, 2 + 5 * lam);
}

// ── Signal plan ───────────────────────────────────────────────────────────────────────────────────
// Two phases: 0 = north–south through traffic, 1 = east–west. `split` = share of the green time given
// to phase 0. Each phase is green, then amber, then all-red.
export function signalPlan({ cycle, split = 0.5, amber = 3, allRed = 1 }) {
  const green = cycle - 2 * (amber + allRed);
  if (green < 8) throw new Error(`cycle ${cycle}s leaves too little green`);
  const g0 = green * split, g1 = green - g0;
  const plan = [
    { phase: 0, state: 'green', dur: g0 }, { phase: 0, state: 'amber', dur: amber }, { phase: 0, state: 'red', dur: allRed },
    { phase: 1, state: 'green', dur: g1 }, { phase: 1, state: 'amber', dur: amber }, { phase: 1, state: 'red', dur: allRed },
  ];
  return { cycle, green: [g0, g1], amber, allRed, plan };
}

// What an approach of `phase` sees at time t: 'green' | 'amber' | 'red'.
export function lightAt(sig, phase, t) {
  let u = ((t % sig.cycle) + sig.cycle) % sig.cycle;
  for (const step of sig.plan) {
    if (u < step.dur) return step.phase === phase ? step.state : 'red';
    u -= step.dur;
  }
  return 'red';
}

const APPROACHES = [['N', 0], ['S', 0], ['E', 1], ['W', 1]];

// ── One isolated junction ─────────────────────────────────────────────────────────────────────────
// flows: veh/h per approach {N, S, E, W}; each approach is one lane `upstream` m long to the stop line,
// then the junction box, then `downstream` m. Arrivals are Poisson. Returns per-vehicle delay measured
// as travel time minus free-flow time over the whole route, so waiting to enter counts too.
export function simulateJunction({
  flows, cycle, split, amber = 3, allRed = 1, seed = 1, duration = 3600, warmup = 600, dt = 0.25,
  upstream = 400, downstream = 100, idm = IDM, saturateUntil = null, onCross = null,
} = {}) {
  const p = idm, rand = rng(seed);
  const sig = signalPlan({ cycle, split: split ?? 0.5, amber, allRed });
  const stopLine = upstream, exitAt = upstream + CROSSING + downstream;
  const freeTime = exitAt / p.v0;
  const lanes = APPROACHES.map(([name, phase]) => {
    const q = (flows?.[name] || 0) / 3600;
    const lane = { name, phase, q, cars: [], waiting: [], next: Infinity, served: [], delays: [], lineDelays: [], crossed: 0, stops: 0, maxQueue: 0 };
    lane.next = q > 0 ? -Math.log(1 - rand()) / q : Infinity;
    return lane;
  });
  const end = warmup + duration;
  let t = 0, prevLight = {};

  while (t < end) {
    for (const lane of lanes) {
      const light = lightAt(sig, lane.phase, t);
      // Arrivals into the entry buffer (a saturated test can force a standing queue).
      while (lane.next <= t) {
        lane.waiting.push(lane.next);
        lane.next += -Math.log(1 - rand()) / lane.q;
      }
      if (saturateUntil != null && t < saturateUntil && lane.waiting.length < 40) lane.waiting.push(t);
      // Enter when there is room behind the last car.
      const last = lane.cars[lane.cars.length - 1];
      if (lane.waiting.length && (!last || last.x - p.len - p.s0 >= Math.max(last.v, 0) * p.T)) {
        const v = last ? Math.min(p.v0, last.v) : p.v0;
        lane.cars.push({ x: 0, v, born: lane.waiting.shift(), committed: false, stopped: false, id: lane.served.length + lane.cars.length });
      }
      // Amber onset: decide for each car before the line whether it can stop comfortably.
      if (light === 'amber' && prevLight[lane.name] !== 'amber') {
        for (const c of lane.cars) {
          const d = stopLine - c.x;
          if (d <= 0) continue;
          c.committed = (c.v * c.v) / (2 * d) > AMBER_STOP_DECEL;
        }
      }
      if (light === 'green') for (const c of lane.cars) c.committed = false;
      prevLight[lane.name] = light;

      // Accelerations from the current state, then one ballistic step.
      const acc = lane.cars.map((c, i) => {
        let gap = Infinity, dv = 0;
        if (i > 0) { const L = lane.cars[i - 1]; gap = L.x - p.len - c.x; dv = c.v - L.v; }
        const beforeLine = c.x < stopLine;
        if (beforeLine && light !== 'green' && !c.committed) {
          const g2 = stopLine - c.x;
          if (g2 < gap) { gap = g2; dv = c.v; }
        }
        return idmAccel(c.v, gap, dv, p);
      });
      lane.cars.forEach((c, i) => {
        const a = acc[i], v1 = c.v + a * dt, before = c.x;
        if (v1 < 0) { c.x += -(c.v * c.v) / (2 * a); c.v = 0; }
        else { c.x += c.v * dt + 0.5 * a * dt * dt; c.v = v1; }
        if (before < stopLine && c.x >= stopLine) {
          // Interpolated crossing time; Webster's delay = crossing − free-flow arrival at the line.
          const tc = t + dt * ((stopLine - before) / Math.max(c.x - before, 1e-9));
          c.lineAt = tc;
          if (onCross) onCross(lane.name, tc, c);
          if (tc >= warmup && tc < end) lane.crossed++;
          if (c.born >= warmup && c.born < end) lane.lineDelays.push(tc - c.born - stopLine / p.v0);
        }
        if (c.v < 1 && !c.stopped && c.x < stopLine) { c.stopped = true; if (c.born >= warmup) lane.stops++; }
      });
      let queued = 0;
      for (const c of lane.cars) if (c.x < stopLine && c.v < 1) queued++;
      if (t >= warmup) lane.maxQueue = Math.max(lane.maxQueue, queued + lane.waiting.length);
      // Exits.
      while (lane.cars.length && lane.cars[0].x >= exitAt) {
        const c = lane.cars.shift();
        lane.served.push({ born: c.born, crossed: t });
        if (c.born >= warmup && c.born < end) lane.delays.push(t - c.born - freeTime);
      }
    }
    t += dt;
  }

  const per = {}, all = [], line = [];
  let stops = 0;
  for (const lane of lanes) {
    const n = lane.delays.length;
    per[lane.name] = {
      flowVph: lane.q * 3600, served: n,
      meanDelay: n ? lane.delays.reduce((s, d) => s + d, 0) / n : null,
      meanLineDelay: lane.lineDelays.length ? lane.lineDelays.reduce((s, d) => s + d, 0) / lane.lineDelays.length : null,
      throughputVph: lane.crossed * 3600 / duration,
      stopsPerVehicle: n ? lane.stops / n : null,
      maxQueue: lane.maxQueue,
      leftWaiting: lane.waiting.length + lane.cars.filter(c => c.x < stopLine).length,
    };
    all.push(...lane.delays);
    line.push(...lane.lineDelays);
    stops += lane.stops;
  }
  return {
    cycle, split: split ?? 0.5, green: sig.green, seed,
    meanDelay: all.length ? all.reduce((s, d) => s + d, 0) / all.length : null,
    // Delay at the stop line: what Webster's formula describes (no acceleration after the line).
    lineDelay: line.length ? line.reduce((s, d) => s + d, 0) / line.length : null,
    served: all.length, stopsPerVehicle: all.length ? stops / all.length : null,
    approaches: per,
  };
}

// ── Measuring what emerges ────────────────────────────────────────────────────────────────────────
// A standing queue discharges through one long green: the steady headway between stop-line crossings
// (vehicles 5 onward) is the saturation headway; green + amber not converted into crossings at that
// rate is the lost time per phase.
// Crossing times at the stop line for a saturated approach, measured directly.
export function dischargeHeadways({ idm = IDM, green = 60, amber = 3 } = {}) {
  const p = idm, dt = 0.05, stopLine = 600;
  // A queue of 40 cars standing at the line, spaced at the jam gap.
  const cars = [];
  for (let i = 0; i < 40; i++) cars.push({ x: stopLine - p.s0 - i * (p.len + p.s0) - 0.01, v: 0 });
  const crossings = [];
  let t = 0;
  const end = green + amber + 30;
  while (t < end) {
    const red = t >= green + amber;   // amber: cars already committed keep going; approximated below
    const acc = cars.map((c, i) => {
      let gap = Infinity, dv = 0;
      if (i > 0) { const L = cars[i - 1]; gap = L.x - p.len - c.x; dv = c.v - L.v; }
      if (c.x < stopLine) {
        const inAmber = t >= green && t < green + amber;
        const d = stopLine - c.x;
        const mustStop = red || (inAmber && (c.v * c.v) / (2 * Math.max(d, 0.01)) <= AMBER_STOP_DECEL);
        if (mustStop && d < gap) { gap = d; dv = c.v; }
      }
      return idmAccel(c.v, gap, dv, p);
    });
    cars.forEach((c, i) => {
      const a = acc[i], v1 = c.v + a * dt, before = c.x;
      if (v1 < 0) { c.x += -(c.v * c.v) / (2 * a); c.v = 0; } else { c.x += c.v * dt + 0.5 * a * dt * dt; c.v = v1; }
      if (before < stopLine && c.x >= stopLine) crossings.push(t + dt);
    });
    t += dt;
  }
  const steady = crossings.slice(4);
  const heads = steady.slice(1).map((c, i) => c - steady[i]);
  const h = heads.slice(0, 15).reduce((s, x) => s + x, 0) / Math.min(15, heads.length);
  const served = crossings.length;
  // Effective green = served × h; lost time in this phase = (green + amber) − effective green.
  const effective = served * h;
  return {
    crossings, served,
    saturationHeadway: h, saturationFlowVph: 3600 / h,
    startUpLost: crossings[0] !== undefined ? (crossings.length > 5 ? crossings[4] - 5 * h : null) : null,
    lostPerPhase: green + amber - effective,
  };
}

// Webster's model: cars served in one saturated green = s × (green + amber − l). So s and l are read
// from the junction itself across the green lengths it actually uses: one approach is oversupplied,
// the cars crossing the line per cycle are counted for greens from 10 to 60 s, and a straight line is
// fitted. (The first version read s from cars 5–20 of a single 60 s green; IDM queues take ~12 cars to
// reach full flow, so short greens lost far more than that implied and the gate failed for it.)
export function fitSaturation({ idm = IDM, amber = 3, allRed = 1, greens = [10, 15, 20, 25, 30, 40, 50, 60], cycles = 12 } = {}) {
  const pts = greens.map(g => {
    const cycle = 2 * g + 2 * (amber + allRed);
    const per = [];
    let k = 0, start = 0;
    const counts = new Map();
    simulateJunction({
      flows: { N: 4000, S: 0, E: 0, W: 0 }, cycle, split: 0.5, amber, allRed, idm,
      duration: (cycles + 3) * cycle, warmup: 3 * cycle, upstream: 1200,
      onCross: (lane, t) => { const n = Math.floor(t / cycle); counts.set(n, (counts.get(n) || 0) + 1); },
    });
    for (let n = 4; n < 4 + cycles; n++) per.push(counts.get(n) || 0);
    return { green: g, x: g + amber, served: per.reduce((s, v) => s + v, 0) / per.length };
  });
  // Least squares: served = s·x − s·l.
  const n = pts.length, mx = pts.reduce((s, p) => s + p.x, 0) / n, my = pts.reduce((s, p) => s + p.served, 0) / n;
  let sxy = 0, sxx = 0;
  for (const p of pts) { sxy += (p.x - mx) * (p.served - my); sxx += (p.x - mx) ** 2; }
  const slope = sxy / sxx, icpt = my - slope * mx;
  const lost = -icpt / slope;
  const resid = Math.sqrt(pts.reduce((s, p) => s + (p.served - (slope * p.x + icpt)) ** 2, 0) / n);
  return { saturationFlowVph: slope * 3600, saturationHeadway: 1 / slope, lostPerPhase: lost, points: pts, residual: resid };
}

// ── The gate ──────────────────────────────────────────────────────────────────────────────────────
export const GATE = Object.freeze({
  satFlowVph: [1600, 2100],     // real single-lane base saturation flows sit in this band
  cycleTolerance: 0.25,         // simulated best cycle within ±25 % of Webster's C0
  delayTolerance: 0.25,         // simulated delay at C0 within ±25 % of Webster's formula
});

function meanOf(xs) { return xs.reduce((s, x) => s + x, 0) / xs.length; }

// One demand pattern: measure, compute Webster's C0, sweep cycles, compare. `seeds` runs per cycle.
export function validateDemand({ flows, sat, allRed = 1, amber = 3, seeds = 6, cycles = null, duration = 3600, warmup = 600 }) {
  const s = sat.saturationFlowVph / 3600;
  const y0 = Math.max(flows.N, flows.S) / 3600 / s, y1 = Math.max(flows.E, flows.W) / 3600 / s;
  const Y = y0 + y1;
  const L = 2 * (sat.lostPerPhase + allRed);
  const c0 = websterCycle(L, Y);
  const split = y0 / Y;
  const list = cycles || (() => { const out = []; for (let c = 30; c <= 160; c += 5) out.push(c); return out; })();
  const sweep = list.filter(c => c - 2 * (amber + allRed) >= 8).map(c => {
    const runs = [];
    for (let k = 0; k < seeds; k++) runs.push(simulateJunction({ flows, cycle: c, split, amber, allRed, seed: 1000 + k, duration, warmup }).meanDelay);
    return { cycle: c, meanDelay: meanOf(runs.filter(d => d != null)) };
  });
  const best = sweep.reduce((m, r) => (r.meanDelay < m.meanDelay ? r : m));
  // Delay at C0 (rounded to a whole second) from the simulation, and Webster's prediction there.
  const cRun = Math.round(c0);
  const simAtC0 = meanOf(Array.from({ length: seeds }, (_, k) => simulateJunction({ flows, cycle: cRun, split, amber, allRed, seed: 2000 + k, duration, warmup }).meanDelay));
  const greenTotal = cRun - L;
  let wSum = 0, qSum = 0;
  for (const [name, phase] of APPROACHES) {
    const q = flows[name] / 3600;
    if (!q) continue;
    const g = greenTotal * (phase === 0 ? split : 1 - split);
    wSum += q * websterDelay({ c: cRun, g, q, s });
    qSum += q;
  }
  const websterAtC0 = wSum / qSum;
  const cycleError = (best.cycle - c0) / c0;
  const delayError = (simAtC0 - websterAtC0) / websterAtC0;
  return {
    flows, Y: +Y.toFixed(3), L: +L.toFixed(2), webster: { c0: +c0.toFixed(1), delayAtC0: +websterAtC0.toFixed(2) },
    sim: { bestCycle: best.cycle, bestDelay: +best.meanDelay.toFixed(2), delayAtC0: +simAtC0.toFixed(2) },
    cycleError: +cycleError.toFixed(3), delayError: +delayError.toFixed(3),
    pass: Math.abs(cycleError) <= GATE.cycleTolerance && Math.abs(delayError) <= GATE.delayTolerance,
    sweep,
  };
}

export const DEMANDS = Object.freeze([
  { name: 'light',    flows: { N: 300, S: 250, E: 200, W: 180 } },
  { name: 'moderate', flows: { N: 500, S: 450, E: 350, W: 300 } },
  { name: 'busy',     flows: { N: 650, S: 600, E: 450, W: 400 } },
]);

export function validateAgainstWebster({ seeds = 6, duration = 3600, warmup = 600 } = {}) {
  const sat = fitSaturation();
  const satOk = sat.saturationFlowVph >= GATE.satFlowVph[0] && sat.saturationFlowVph <= GATE.satFlowVph[1];
  const cases = DEMANDS.map(d => ({ name: d.name, ...validateDemand({ flows: d.flows, sat, seeds, duration, warmup }) }));
  return {
    gate: GATE,
    saturation: { flowVph: +sat.saturationFlowVph.toFixed(0), headway: +sat.saturationHeadway.toFixed(3), lostPerPhase: +sat.lostPerPhase.toFixed(2), pass: satOk },
    cases,
    pass: satOk && cases.every(c => c.pass),
  };
}
