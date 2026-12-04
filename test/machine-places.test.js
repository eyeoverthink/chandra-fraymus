// Every district building in the machine city opens what it stands for (an agent's runs, a look's newest film, …).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { buildingDetail, machineLayout, machineScript, itemScript } from '../server/media/machine-city.js';

test('details come from the live tables', async () => {
  const { db } = await import('../server/db.js');
  const { migrateWorkspaces } = await import('../server/db-migrate.js');
  migrateWorkspaces();
  await import('../server/media/make.js');                          // creates creation_jobs
  const t = Date.now();
  db.prepare("INSERT INTO threads (id, user_id, agent_id, title, created_at, updated_at) VALUES ('mp-t', 'local', 'helix', 'x', ?, ?)").run(t, t);
  db.prepare("INSERT INTO messages (thread_id, run_id, role, content, created_at) VALUES ('mp-t', 'mp-r', 'user', 'Find the slow route in the scheduler', ?)").run(t);
  db.prepare("INSERT INTO runs (id, thread_id, user_id, status, provider, model, steps, created_at, updated_at) VALUES ('mp-r', 'mp-t', 'local', 'done', 'ollama', 'helix:default', 2, ?, ?)").run(t, t);
  db.prepare("INSERT INTO agent_memories (agent_id, category, key, value, confidence, source, created_at, updated_at) VALUES ('helix', 'outcome', 'mp1', 'The scheduler drops background work first', 0.8, 'agent', ?, ?)").run(t, t);
  db.prepare("INSERT INTO creation_jobs (id, request, kind, style, status, output, source, created_at) VALUES ('mp-j', 'a short about a lighthouse', 'video', 'flat', 'completed', ?, 'api', ?)").run(JSON.stringify({ kind: 'video', url: '/api/hermes/artifacts/media?kind=video&id=f.mp4' }), t);
  const a = await buildingDetail('fleet:helix');
  assert.match(a.text, /Today: 1 done/); assert.match(a.text, /Find the slow route in the scheduler/); assert.match(a.text, /\[outcome\] The scheduler drops background work first/);
  const s = await buildingDetail('studio:flat films');
  assert.deepEqual(s.media, { type: 'video', src: '/api/hermes/artifacts/media?kind=video&id=f.mp4' });
  assert.match(s.text, /a short about a lighthouse/);
  const m = await buildingDetail('memory:outcome');
  assert.match(m.text, /helix: The scheduler drops background work first/);
  const r = await buildingDetail('receipts:run receipts');
  assert.match(r.text, /npx @eyeoverthink\/ai-receipt verify receipt.json deliverable.txt --key [0-9a-f]{64}/);
  assert.match((await buildingDetail('nonsense')).text, /No such building/);
});

test('in a real browser: Enter at an agent shows its runs; at a studio look the newest film plays above the list', async t => {
  const { cityPage } = await import('../server/media/world-builder.js');
  const { withBrowserPage, closeBrowser } = await import('../server/media/page-builder.js');
  const items = (n, b) => Array.from({ length: n }, (_, i) => ({ name: b + i, value: n - i, label: 'x' }));
  const city = machineLayout({ districts: [{ id: 'fleet', name: 'Fleet', cat: 'civic', items: items(12, 'agent') }, { id: 'studio', name: 'Studio', cat: 'shop', items: [{ name: 'flat films', value: 3, label: 'x' }] }, { id: 'memory', name: 'Memory', cat: 'culture', items: items(9, 'c') }] });
  assert.ok(city.buildings.every(b => b.open && /^place\.js\?name=/.test(b.open.src)), 'every district building opens something');
  const html = cityPage({ name: 'Places test', summary: 't', city }, { live: 'machine.js', liveEveryMs: 60000, signals: false, beacons: true, town: true, card: 't' });
  const sv = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'");
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/machine.js') { res.setHeader('Content-Type', 'application/javascript'); return res.end(machineScript({ available: false })); }
    if (u.pathname === '/place.js') { res.setHeader('Content-Type', 'application/javascript'); const n = u.searchParams.get('name');
      return res.end(itemScript(n === 'studio:flat films' ? { title: 'Studio: flat films', text: 'Latest jobs: a lighthouse', media: { type: 'video', src: '/clip.mp4' } } : { title: `Agent: ${n}`, text: `runs of ${n}` })); }
    if (u.pathname === '/clip.mp4') { res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', 'text/html'); res.end(html);
  });
  await new Promise(r => sv.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => sv.close(r)); await closeBrowser(); });
  const seen = await withBrowserPage(async page => {
    await page.goto(`http://127.0.0.1:${sv.address().port}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__chandraCity?.goToStructure, { timeout: 15000 });
    const out = {};
    for (const id of ['fleet:agent3', 'studio:flat films']) {
      await page.evaluate(i => window.__chandraCity.goToStructure(i), id);
      await new Promise(r => setTimeout(r, 300));
      out[id] = { hud: await page.evaluate(() => document.getElementById('near').textContent) };
      await page.evaluate(() => window.__chandraCity.openNearest());
      await page.waitForFunction(() => window.__chandraCity.state().opened?.loaded, { timeout: 10000 });
      out[id].opened = await page.evaluate(() => window.__chandraCity.state().opened);
      out[id].text = await page.evaluate(() => document.querySelector('body > div[style*="translate(-50%"]').textContent);
      out[id].video = await page.evaluate(() => !!document.querySelector('body > div[style*="translate(-50%"] video'));
      await page.keyboard.press('Escape');
    }
    return out;
  });
  assert.match(seen['fleet:agent3'].hud, /Fleet: agent3 · press Enter to look inside/);
  assert.equal(seen['fleet:agent3'].opened.id, 'fleet:agent3');
  assert.match(seen['fleet:agent3'].text, /runs of fleet:agent3/);
  assert.ok(seen['studio:flat films'].video && seen['studio:flat films'].opened.media === 'video', 'the film plays above the text');
  assert.match(seen['studio:flat films'].text, /Studio: flat films.*Latest jobs: a lighthouse/s);
});
