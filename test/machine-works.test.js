// The Works: Chandra's self-modification experiments and code proposals as construction sites, by stage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { worksPlot, worksRoads, worksOrigin, worksStructures, worksDetail, machineActive, machineLayout, machineScript, itemScript, WORKS_LOOK, BEACON, townPlot, townOrigin } from '../server/media/machine-city.js';

const box = s => [s.x, s.z, s.x + s.w, s.z + s.d];
const overlap = (a, b) => !(a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1]);

test('sites sit east of the districts, clear of each other, of the districts, the Town and their streets', () => {
  const plots = Array.from({ length: 120 }, (_, i) => worksPlot(i));
  for (let i = 0; i < plots.length; i++) for (let j = i + 1; j < plots.length; j++) assert.ok(!overlap(box(plots[i]), box(plots[j])));
  const city = machineLayout({ districts: [{ id: 'fleet', name: 'F', cat: 'civic', items: [{ name: 'a', value: 1, label: 'x' }] }] }, { worksCount: 120 });
  for (const b of city.buildings) { const bb = [Math.min(...b.ring.map(p => p[0])), Math.min(...b.ring.map(p => p[1])), Math.max(...b.ring.map(p => p[0])), Math.max(...b.ring.map(p => p[1]))]; for (const p of plots) assert.ok(!overlap(bb, box(p))); }
  const town = Array.from({ length: 300 }, (_, i) => townPlot(i, townOrigin()));
  for (const p of plots) for (const t of town) assert.ok(!overlap(box(p), box(t)), 'a Works site on a Town plot');
  for (const r of worksRoads(120)) for (const p of plots) {
    const [[x1, z1], [x2]] = r.line, half = r.w / 2, b = box(p);
    if (x1 === x2) assert.ok(b[2] <= x1 - half || b[0] >= x1 + half); else assert.ok(b[3] <= z1 - half || b[1] >= z1 + half);
  }
  assert.ok(plots.every(p => p.x >= worksOrigin().left));
});

test('each stage looks different, and details come from the kernel', async () => {
  const { db } = await import('../server/db.js');
  const smk = await import('../server/intelligence/self-modification.js');
  assert.ok(smk.getExperiment);
  const t = Date.now();
  db.prepare("INSERT INTO smk_experiments (id, tunable, before_value, after_value, hypothesis, source, rule, window_ms, verdict, delta, reason, started_at, evaluated_at) VALUES ('wx1', 'goals.max_pending', 12, 18, 'a deeper queue keeps agents busy', 'rule', 'starved_queue', 3600000, 'kept', 0.04, 'objective rose', ?, ?)").run(t - 5000, t);
  db.prepare("INSERT INTO smk_experiments (id, tunable, before_value, after_value, hypothesis, source, window_ms, started_at) VALUES ('wx2', 'narrator.min_gap_ms', 45000, 30000, 'more lines', 'llm', 3600000, ?)").run(t - 4000);
  db.prepare("INSERT INTO smk_code_proposals (id, source, title, target_file, status, check_passed, tests_selected, tests_passed, summary, created_at, updated_at) VALUES ('wc1', 'convention', 'clamp a query parameter', 'server/x.js', 'ready', 1, 3, 3, 'limit clamped to 1..500', ?, ?)").run(t - 3000, t - 3000);
  const sites = worksStructures().filter(s => /:(wx1|wx2|wc1)$/.test(s.id));
  assert.deepEqual(sites.map(s => s.stage), ['kept', 'running', 'ready'], 'oldest first, each with its stage');
  assert.deepEqual(sites[2].col, WORKS_LOOK.ready.col); assert.match(sites[2].label, /^Ready for you to inspect: clamp a query parameter/);
  const e = await worksDetail('works:exp:wx1');
  assert.match(e.text, /goals\.max_pending: 12 → 18/); assert.match(e.text, /Verdict: kept — objective rose/);
  const c = await worksDetail('works:code:wc1');
  assert.match(c.text, /tests 3 of 3 passed/); assert.match(c.text, /Waiting for you/);
  db.prepare("INSERT INTO smk_code_proposals (id, source, title, target_file, status, check_passed, tests_selected, tests_passed, created_at, updated_at) VALUES ('wc2', 'convention', 'untested', 'server/y.js', 'ready', 1, 0, 1, ?, ?)").run(t, t);
  assert.match((await worksDetail('works:code:wc2')).text, /NO TEST covers this file/);
  const act = machineActive();
  assert.deepEqual(act.find(a => a.name === 'works:code:wc1').color, BEACON.waiting);
  assert.deepEqual(act.find(a => a.name === 'works:exp:wx2').color, BEACON.thinking);
});

test('in a real browser: the Works arrive, a ready site carries a red beacon and opens its tests', async t => {
  const { cityPage } = await import('../server/media/world-builder.js');
  const { withBrowserPage, closeBrowser } = await import('../server/media/page-builder.js');
  const city = machineLayout({ districts: [{ id: 'fleet', name: 'Fleet', cat: 'civic', items: Array.from({ length: 21 }, (_, i) => ({ name: 'a' + i, value: 21 - i, label: 'x' })) }] }, { worksCount: 8 });
  const html = cityPage({ name: 'Works test', summary: 't', city }, { live: 'machine.js', liveEveryMs: 60000, signals: false, beacons: true, town: true, card: 't' });
  const site = (id, stage, i) => { const p = worksPlot(i), L = WORKS_LOOK[stage]; return { id, type: 'works', ...p, h: L.h, col: L.col, label: `${L.label}: x`, verb: 'inspect', stage, open: { type: 'script', src: `works.js?id=${id}` } }; };
  const works = [site('works:exp:a', 'kept', 0), site('works:code:b', 'ready', 1)];
  const sv = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'");
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/machine.js') { res.setHeader('Content-Type', 'application/javascript'); return res.end(machineScript({ available: false }, [{ name: 'works:code:b', color: BEACON.waiting }], { items: [] }, [], works)); }
    if (u.pathname === '/works.js') { res.setHeader('Content-Type', 'application/javascript'); return res.end(itemScript({ title: 'Code: b', text: 'tests 3 of 3 passed. Waiting for you.' })); }
    res.setHeader('Content-Type', 'text/html'); res.end(html);
  });
  await new Promise(r => sv.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => sv.close(r)); await closeBrowser(); });
  const seen = await withBrowserPage(async page => {
    await page.goto(`http://127.0.0.1:${sv.address().port}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__chandraCity?.state().works === 2, { timeout: 15000 });
    const beacons = await page.evaluate(() => window.__chandraCity.state().beacons);
    await page.evaluate(() => window.__chandraCity.goToStructure('works:code:b')); await new Promise(r => setTimeout(r, 300));
    await page.evaluate(() => window.__chandraCity.openNearest());
    await page.waitForFunction(() => window.__chandraCity.state().opened?.loaded, { timeout: 10000 });
    return { beacons, opened: await page.evaluate(() => window.__chandraCity.state().opened), text: await page.evaluate(() => document.querySelector('body > div[style*="translate(-50%"]').textContent) };
  });
  assert.deepEqual(seen.beacons.names, ['works:code:b'], 'the ready site carries its beacon on the first load');
  assert.equal(seen.opened.id, 'works:code:b');
  assert.match(seen.text, /tests 3 of 3 passed/);
});
