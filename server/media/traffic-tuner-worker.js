// Worker thread for the traffic tuner: the simulation is synchronous and takes minutes, so it never runs on the
// server's main thread. Messages out: { type: 'progress', ... } then { type: 'done', result } or { type: 'error' }.
import { parentPort, workerData } from 'node:worker_threads';
import { validateAgainstWebster } from './traffic-lab.js';
import { buildNetwork, defaultTiming, validateNetwork } from './traffic-network.js';
import { tuneSignals, edgeDemand } from './traffic-tuner.js';
import { runWhatIfs } from './traffic-whatif.js';

const { mode, roads, demand = {}, timing = {}, cfg = {} } = workerData || {};
try {
  if (mode === 'whatif') {
    // the same streets and demand the plan was tuned on; plans arrive keyed by junction id
    const net = buildNetwork(roads);
    const d = edgeDemand(net, demand);
    const start = defaultTiming(net, { cycle: timing.cycle ?? 60, split: timing.split ?? 0.5, offset: 0 });
    const kept = workerData.kept || {};
    const missing = Object.keys(start).filter(k => !kept[k]);
    if (missing.length) throw new Error(`the kept plan does not match these streets (${missing.length} lights missing): the map changed since tuning`);
    const results = runWhatIfs(net, { trips: d.trips, start, kept, ...cfg, onProgress: p => parentPort.postMessage({ type: 'progress', ...p }) });
    parentPort.postMessage({ type: 'done', result: { results } });
  } else if (mode === 'gates') {
    const lab = validateAgainstWebster();
    parentPort.postMessage({ type: 'progress', stage: 'junction gate done; checking the network gate' });
    const network = await validateNetwork();
    parentPort.postMessage({ type: 'done', result: { lab, network } });
  } else {
    const net = buildNetwork(roads);
    const d = edgeDemand(net, demand);
    const start = defaultTiming(net, { cycle: timing.cycle ?? 60, split: timing.split ?? 0.5, offset: 0 });
    const result = tuneSignals(net, { trips: d.trips, timing: start, gates: workerData.gates, ...cfg,
      onProgress: p => parentPort.postMessage({ type: 'progress', ...p }) });
    // Junction positions, so a plan can be applied to a drawn city by place, not by internal id.
    // axis: the direction of the street that gets phase 0 (the first arm's line, mod π), so a page can tell which of its
    // own two axes the plan's phase 0 is.
    const axisOf = k => { const g = net.nodes[k].group, id = Object.keys(g).find(i => g[i] === 0); const a = net.links[id].arrive; return +(((a % Math.PI) + Math.PI) % Math.PI).toFixed(4); };
    const where = Object.fromEntries(Object.keys(start).map(k => [k, { x: +net.nodes[k].x.toFixed(1), z: +net.nodes[k].z.toFixed(1), axis: axisOf(k) }]));
    parentPort.postMessage({ type: 'done', result: { ...result, network: { nodes: net.nodes.length, links: net.links.length, signals: Object.keys(start).length }, demand: { vph: demand.vph, entries: d.entries, pairs: d.pairs, trips: d.trips.length }, where } });
  }
} catch (e) {
  parentPort.postMessage({ type: 'error', error: String(e?.stack || e) });
}
