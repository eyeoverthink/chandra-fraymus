// The machine city: Chandra's subsystems as districts, built from its own tables; its sky is the system's health.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { machineLayout, machineWeather, machineFacts, heightOf, ringOrder, machineScript, LAYOUT } from '../server/media/machine-city.js';

const items = (n, base) => Array.from({ length: n }, (_, i) => ({ name: `${base}${i}`, value: (n - i) * 10, label: `${(n - i) * 10} things` }));
const FACTS = { districts: [
  { id: 'fleet', name: 'Fleet', cat: 'civic', items: items(12, 'agent') }, { id: 'memory', name: 'Memory', cat: 'culture', items: items(9, 'cat') },
  { id: 'models', name: 'Models', cat: 'money', items: items(3, 'host') }, { id: 'studio', name: 'Studio', cat: 'shop', items: items(5, 'look') },
  { id: 'intelligence', name: 'Intelligence', cat: 'health', items: items(8, 'loop') }, { id: 'receipts', name: 'Receipts', cat: 'address', items: [] },
], health: { runsHour: 10, errorsHour: 1, blocking: [], approvals: 0, lastCycle: Date.now(), callsHour: 40 } };

test('ringOrder covers every plot once, outside first', () => {
  for (const n of [1, 2, 3, 5, 6]) {
    const r = ringOrder(n), keys = new Set(r.map(p => p.join(',')));
    assert.equal(r.length, n * n); assert.equal(keys.size, n * n);
    if (n > 2) assert.ok(r.slice(0, 4 * (n - 1)).every(([x, z]) => x === 0 || z === 0 || x === n - 1 || z === n - 1), 'the outer ring comes first');
  }
});

test('every building is one real item, heights follow the measured value, no two buildings overlap, empty districts are parks', () => {
  const c = machineLayout(FACTS);
  assert.equal(c.buildings.length, 12 + 9 + 3 + 5 + 8);
  assert.equal(c.green.length, 1, 'the empty Receipts district is a park');
  const fleet = c.buildings.filter(b => b.kind === 'fleet').map(b => b.h);
  for (let i = 1; i < fleet.length; i++) assert.ok(fleet[i] <= fleet[i - 1], 'a busier agent is never shorter');
  assert.ok(heightOf(0) === 4 && heightOf(1e6, 1e6) <= 116 + 1e-9);
  const box = b => [Math.min(...b.ring.map(p => p[0])), Math.min(...b.ring.map(p => p[1])), Math.max(...b.ring.map(p => p[0])), Math.max(...b.ring.map(p => p[1]))];
  const boxes = c.buildings.map(box);
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const [a, b] = [boxes[i], boxes[j]];
    assert.ok(a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1], `buildings ${i} and ${j} overlap`);
  }
  // every building has its sign, saying the number behind its height
  assert.ok(c.signs.some(s => s.name.startsWith('agent0: 120 things')));
  assert.ok(c.signs.filter(s => s.kind === 'district').length === 6);
  // buildings stay off the streets
  for (const r of c.roads) for (const b of boxes) {
    const [[x1, z1], [x2, z2]] = r.line, half = r.w / 2;
    if (x1 === x2) assert.ok(b[2] <= x1 - half || b[0] >= x1 + half, 'a building on an avenue');
    else assert.ok(b[3] <= z1 - half || b[1] >= z1 + half, 'a building on a street');
  }
});

test('the sky: failures bring rain or storms, findings and approvals are alerts, a stopped daemon is night', () => {
  assert.match(machineWeather({ runsHour: 10, errorsHour: 0, lastCycle: Date.now() }).now.shortForecast, /^Sunny/);
  assert.match(machineWeather({ runsHour: 10, errorsHour: 2, lastCycle: Date.now() }).now.shortForecast, /^Rain — 2 of 10/);
  assert.match(machineWeather({ runsHour: 10, errorsHour: 5, lastCycle: Date.now() }).now.shortForecast, /^Thunderstorms/);
  assert.match(machineWeather({ runsHour: 2, errorsHour: 2, lastCycle: Date.now() }).now.shortForecast, /^Sunny/, 'two runs are too few to call a storm');
  const w = machineWeather({ runsHour: 10, errorsHour: 0, blocking: [{ check_name: 'repeated_action', subject: 'x' }], approvals: 2, lastCycle: Date.now() });
  assert.match(w.now.shortForecast, /^Mostly Cloudy/);
  assert.deepEqual(w.alerts.map(a => a.severity), ['Severe', 'Minor']);
  assert.equal(machineWeather({ runsHour: 0, lastCycle: Date.now() - 5 * 3_600_000 }).now.isDaytime, false);
  assert.match(machineScript({ a: '</script>' }), /\\u003c\/script>/);
});

test('facts come from the tables that exist, never invented', () => {
  const f = machineFacts();
  assert.equal(f.districts.length, 6);
  for (const d of f.districts) for (const t of d.items) assert.ok(Number.isFinite(t.value) && t.name && t.label);
  assert.ok(Number.isFinite(f.health.runsHour));
});

test('in a real browser: the machine city draws, walks, and shows its system weather', async t => {
  const { cityPage, cityWalkCheck } = await import('../server/media/world-builder.js');
  const { closeBrowser, withBrowserPage } = await import('../server/media/page-builder.js');
  const city = machineLayout(FACTS);
  const html = cityPage({ name: 'Machine', summary: 'test', city }, { live: 'machine.js', liveEveryMs: 60000, signals: false });
  assert.ok(!html.includes('window.__chandraSignals = function'), 'no traffic plan for the machine');
  const sky = machineWeather({ runsHour: 10, errorsHour: 5, lastCycle: Date.now(), approvals: 1, callsHour: 300 });
  const sv = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'");
    if (req.url.startsWith('/machine.js')) { res.setHeader('Content-Type', 'application/javascript'); return res.end(machineScript(sky)); }
    res.setHeader('Content-Type', 'text/html'); res.end(html);
  });
  await new Promise(r => sv.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => sv.close(r)); await closeBrowser(); });
  const url = `http://127.0.0.1:${sv.address().port}/`;
  const seen = await withBrowserPage(async page => {
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__chandraCity?.state().weather?.available, { timeout: 15000 });
    return page.evaluate(() => ({ w: window.__chandraCity.state().weather, text: document.getElementById('wx').textContent, b: window.__chandraCity.state().buildings }));
  });
  assert.ok(seen.w.thunder, 'a failing system is a thunderstorm');
  assert.match(seen.text, /^System weather: Thunderstorms — 5 of 10 agent runs failed/);
  assert.match(seen.text, /1 approval waiting for you/);
  assert.equal(seen.b, city.buildings.length);
  const walk = await cityWalkCheck(url, { minBuildings: 20 });
  assert.ok(walk.ok, JSON.stringify(walk.problems));
});
