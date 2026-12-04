// Couriers: real events travel the machine city's streets from the building that did something to the one it was done to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { machineLayout, machineScript, machineEvents, COURIER } from '../server/media/machine-city.js';

const kit = () => { const ctx = { window: {}, Math, Object, performance }; vm.createContext(ctx); vm.runInContext(readFileSync(new URL('../server/media/page-kit/city.js', import.meta.url), 'utf8'), ctx); return ctx.window.ChandraCity; };
const onRoad = (roads, [x, z]) => roads.some(r => { const [[x1, z1], [x2, z2]] = r.line; return (Math.abs(x1 - x2) < 1e-6 && Math.abs(x - x1) < 0.6 && z >= Math.min(z1, z2) - 0.6 && z <= Math.max(z1, z2) + 0.6) || (Math.abs(z1 - z2) < 1e-6 && Math.abs(z - z1) < 0.6 && x >= Math.min(x1, x2) - 0.6 && x <= Math.max(x1, x2) + 0.6); });

test('a route goes onto the nearest street, along streets only, and off at the other end', () => {
  const roads = [0, 100, 200].flatMap(c => [{ line: [[c, -10], [c, 210]], w: 10 }, { line: [[-10, c], [210, c]], w: 10 }]);
  const r = kit().gridRoute(roads, [50, 40], [160, 170]);
  assert.equal(JSON.stringify(r[0]), '[50,40]'); assert.equal(JSON.stringify(r.at(-1)), '[160,170]');
  for (const p of r.slice(1, -1)) assert.ok(onRoad(roads, p), `${p} is off the street`);
  for (let i = 2; i < r.length - 1; i++) assert.ok(r[i][0] === r[i - 1][0] || r[i][1] === r[i - 1][1], 'every leg runs along a street');
  const len = r.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - r[i][0], p[1] - r[i][1]), 0);
  // onto the nearest street (z = 0, 40 m), along it and up x = 100 to z = 200, across to x = 160, off it (30 m): 380 m
  assert.ok(Math.abs(len - 380) < 1, `the shortest way along the streets (${len.toFixed(0)} m)`);
  assert.equal(JSON.stringify(kit().gridRoute([], [0, 0], [5, 5])), '[[0,0],[5,5]]', 'no streets: a straight line');
});

test('events come from the live tables: model calls, receipts, kept dreams', async () => {
  const { db } = await import('../server/db.js');
  const { migrateWorkspaces } = await import('../server/db-migrate.js');
  migrateWorkspaces();
  await import('../server/fleet/runtime.js');                       // creates fleet_model_calls
  await import('../server/fleet/receipts.js');
  const t = Date.now();
  db.prepare('INSERT INTO fleet_model_calls (run_id, agent_id, host, model, ms, ok, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('r1', 'helix', 'home', 'qwen3:14b', 900, 1, t - 1000);
  db.prepare("INSERT INTO agent_memories (agent_id, category, key, value, confidence, source, created_at, updated_at) VALUES ('system', 'dream', 'cd1', 'A fresh lesson', 0.7, 'daemon-dream-grounded', ?, ?)").run(t, t);
  const ev = await machineEvents(t - 60_000);
  const call = ev.find(e => e.to === 'models:home');
  assert.equal(call.from, 'fleet:helix'); assert.deepEqual(call.color, COURIER.model);
  const dream = ev.find(e => e.to.startsWith('dream:'));
  assert.ok(dream && dream.from === 'intelligence:daemon cycles');
  assert.ok(ev.every((e, i) => i === 0 || e.at >= ev[i - 1].at), 'oldest first');
});

test('in a real browser: couriers leave, travel the streets and arrive; a name without a building uses its district', async t => {
  const { cityPage } = await import('../server/media/world-builder.js');
  const { withBrowserPage, closeBrowser } = await import('../server/media/page-builder.js');
  const items = (n, b) => Array.from({ length: n }, (_, i) => ({ name: b + i, value: n - i, label: 'x' }));
  const city = machineLayout({ districts: [{ id: 'fleet', name: 'Fleet', cat: 'civic', items: items(12, 'agent') }, { id: 'memory', name: 'Memory', cat: 'culture', items: items(9, 'c') }, { id: 'models', name: 'Models', cat: 'money', items: [{ name: 'home', value: 5, label: 'x' }] }] });
  const html = cityPage({ name: 'Courier test', summary: 't', city }, { live: 'machine.js', liveEveryMs: 60000, signals: false, beacons: true, town: true, card: 't' });
  const at = Date.now();
  const events = [{ from: 'fleet:agent0', to: 'models:home', color: COURIER.model, what: 'agent0 asked home', at }, { from: 'fleet:not-a-building', to: 'models:home', color: COURIER.model, what: 'x', at: at + 1 }, { from: 'nowhere:x', to: 'models:home', color: COURIER.model, what: 'y', at: at + 2 }];
  const sv = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'");
    if (req.url.startsWith('/machine.js')) { res.setHeader('Content-Type', 'application/javascript'); return res.end(machineScript({ available: false }, [], [], events)); }
    res.setHeader('Content-Type', 'text/html'); res.end(html);
  });
  await new Promise(r => sv.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => sv.close(r)); await closeBrowser(); });
  const seen = await withBrowserPage(async page => {
    await page.goto(`http://127.0.0.1:${sv.address().port}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__chandraCity?.state().couriers?.active > 0, { timeout: 15000 });
    const a = await page.evaluate(() => window.__chandraCity.state().couriers);
    await page.waitForFunction(() => window.__chandraCity.state().couriers.active === 0, { timeout: 60000 });
    const b = await page.evaluate(() => window.__chandraCity.state().couriers);
    return { a, b };
  });
  assert.equal(seen.a.sent, 2, 'the district fallback found a building for the agent without one');
  assert.equal(seen.a.unresolved, 1, 'a district that does not exist sends nothing');
  assert.ok(seen.a.active >= 1);
  assert.equal(seen.b.active, 0, 'every courier arrives (within 40 s at most) and is gone');
});
