// The street-network layer of the traffic lab: graph building, its gate, and the green wave.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNetwork, crossroads, gridStreets, route, simulateNetwork, validateNetwork, NETWORK_GATE } from '../server/media/traffic-network.js';
import { IDM } from '../server/media/traffic-lab.js';

const near = (net, x, z) => net.nodes.reduce((b, nd) => (Math.hypot(nd.x - x, nd.z - z) < Math.hypot(b.x - x, b.z - z) ? nd : b)).id;

test('a crossroads becomes one signalised node with four directed arms each way', () => {
  const net = buildNetwork(crossroads());
  const lit = net.nodes.filter(n => n.group);
  assert.equal(lit.length, 1);
  assert.equal(net.inn[lit[0].id].length, 4);
  // Opposite arms share a group; crossing arms do not.
  const g = lit[0].group, from = id => net.nodes[net.links[id].from];
  const ns = net.inn[lit[0].id].filter(id => Math.abs(from(id).x) < 1).map(id => g[id]);
  const ew = net.inn[lit[0].id].filter(id => Math.abs(from(id).z) < 1).map(id => g[id]);
  assert.equal(new Set(ns).size, 1); assert.equal(new Set(ew).size, 1); assert.notEqual(ns[0], ew[0]);
});

test('streets that cross with no shared point are still split at the crossing', () => {
  const net = buildNetwork([{ line: [[0, -100], [0, 100]], w: 8 }, { line: [[-100, 3], [100, 3]], w: 8 }, { line: [[-100, -50], [100, -50]], w: 8 }]);
  assert.equal(net.nodes.filter(n => n.degree === 4).length, 2);
});

test('routes follow the shortest drive and are null when unreachable', () => {
  const net = buildNetwork(gridStreets({ n: 3, block: 100 }));
  const a = near(net, 0, -100), b = near(net, 200, 300);
  const p = route(net, a, b);
  assert.ok(p && p.length > 1);
  assert.equal(net.links[p[0]].from, a); assert.equal(net.links[p[p.length - 1]].to, b);
  const len = p.reduce((s, id) => s + net.links[id].len, 0);
  assert.ok(Math.abs(len - 600) < 2, `route ${len} m`);
  const island = buildNetwork([{ line: [[0, 0], [50, 0]], w: 8 }, { line: [[500, 0], [550, 0]], w: 8 }]);
  assert.equal(route(island, near(island, 0, 0), near(island, 550, 0)), null);
});

test('the network gate passes: reduction, conservation and low-demand delay', async () => {
  const r = await validateNetwork({ seeds: 2 });
  assert.ok(r.reduction.pass, `reduction ${JSON.stringify(r.reduction)}`);
  assert.ok(r.conservation.pass);
  assert.ok(r.lowDemand.pass, `low demand ${JSON.stringify(r.lowDemand)}`);
  assert.ok(Math.abs(r.reduction.error) <= NETWORK_GATE.reductionTolerance);
});

test('a green wave cuts stops on an avenue compared with random offsets', () => {
  const n = 5, gap = 200, roads = [{ line: [[-300, 0], [n * gap + 100, 0]], w: 10, major: true }];
  for (let i = 0; i < n; i++) roads.push({ line: [[i * gap, -200], [i * gap, 200]], w: 7, major: true });
  const net = buildNetwork(roads, { speeds: { major: IDM.v0, minor: IDM.v0 } });
  const W = near(net, -300, 0), E = near(net, n * gap + 100, 0);
  const lights = net.nodes.filter(nd => nd.group).sort((a, b) => a.x - b.x);
  const mainGroup = nd => nd.group[net.links.find(l => l.to === nd.id && Math.abs(net.nodes[l.from].z) < 1 && net.nodes[l.from].x < nd.x).id];
  const timing = kind => Object.fromEntries(lights.map((nd, i) => [nd.id, {
    cycle: 60, split: mainGroup(nd) === 0 ? 0.65 : 0.35,
    offset: kind === 'wave' ? -(i * gap) / IDM.v0 : [0, 37, 11, 52, 23][i],
  }]));
  const stops = kind => {
    const r = simulateNetwork(net, { trips: [{ from: W, to: E, vph: 500 }], timing: timing(kind), seed: 1, duration: 1200, warmup: 300 });
    assert.ok(r.conserved && !r.stuck);
    return r.stopsPerTrip;
  };
  const random = stops('random'), wave = stops('wave');
  assert.ok(wave < random * 0.6, `wave ${wave} vs random ${random}`);
});
