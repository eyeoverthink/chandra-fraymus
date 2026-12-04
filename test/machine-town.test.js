// The Town in the machine city: every saved thing is a structure, in save order, and opening it does the thing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { townPlot, townStructure, townOrigin, townRoads, townRows, townItems, townStructures, machineLayout, machineScript, itemScript, TOWN, TOWN_KINDS, LAYOUT } from '../server/media/machine-city.js';

const box = s => [s.x, s.z, s.x + s.w, s.z + s.d];
const overlap = (a, b) => !(a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1]);

test('plots never overlap each other, the districts or a Town street, and a plot keeps its place as the Town grows', () => {
  const o = townOrigin(), plots = Array.from({ length: 700 }, (_, i) => townPlot(i, o));
  for (let i = 0; i < plots.length; i++) for (let j = i + 1; j < Math.min(plots.length, i + 40); j++) assert.ok(!overlap(box(plots[i]), box(plots[j])), `plots ${i} and ${j}`);
  const city = machineLayout({ districts: [{ id: 'fleet', name: 'Fleet', cat: 'civic', items: [{ name: 'a', value: 5, label: 'x' }] }] }, { townCount: 700 });
  for (const b of city.buildings) { const bb = [Math.min(...b.ring.map(p => p[0])), Math.min(...b.ring.map(p => p[1])), Math.max(...b.ring.map(p => p[0])), Math.max(...b.ring.map(p => p[1]))]; for (const p of plots) assert.ok(!overlap(bb, box(p)), 'a Town plot on a district building'); }
  const roads = townRoads(townRows(700), o);
  for (const r of roads) for (const p of plots) {
    const [[x1, z1], [x2]] = r.line, half = r.w / 2, b = box(p);
    if (x1 === x2) assert.ok(b[2] <= x1 - half || b[0] >= x1 + half); else assert.ok(b[3] <= z1 - half || b[1] >= z1 + half);
  }
  assert.ok(city.radiusM >= Math.max(...plots.map(p => Math.max(Math.abs(p.x), Math.abs(p.z + p.d)))), 'the ground reaches the far end of the Town');
  assert.deepEqual(townPlot(5, o), plots[5], 'the same index is the same plot');
});

test('each kind of saved thing is its own kind of place', () => {
  const s = townStructure({ key: 'dream:1', type: 'dream', title: 'a lesson', at: 1, open: { type: 'text', text: 'x' } }, 3);
  assert.equal(s.home, true); assert.match(s.label, /^Home: a lesson/); assert.equal(s.verb, 'read');
  const c = townStructure({ key: 'video:a.mp4', type: 'video', title: 'A film', at: 2, open: { type: 'video', src: '/v' } }, 4);
  assert.match(c.label, /^Cinema/); assert.equal(c.verb, 'watch'); assert.ok(c.h > s.h);
  assert.ok(TOWN_KINDS.radio && TOWN_KINDS.song.verb === 'play');
});

test('dreams and uploaded files become structures, oldest first, with the radio station on plot 0', async () => {
  const { db } = await import('../server/db.js');
  const { migrateWorkspaces } = await import('../server/db-migrate.js');
  migrateWorkspaces();
  const t = Date.now();
  db.prepare("INSERT INTO agent_memories (agent_id, category, key, value, confidence, source, created_at, updated_at) VALUES ('system', 'dream', 'd1', 'Older lesson about timeouts', 0.7, 'daemon-dream-grounded', ?, ?)").run(t - 5000, t - 5000);
  db.prepare("INSERT INTO agent_memories (agent_id, category, key, value, confidence, source, created_at, updated_at) VALUES ('system', 'dream', 'd2', 'Newer lesson about retries', 0.7, 'daemon-dream-grounded', ?, ?)").run(t, t);
  const items = await townItems({ fresh: true });
  assert.equal(items[0].type, 'radio');
  const dreams = items.filter(i => i.type === 'dream');
  assert.deepEqual(dreams.map(d => d.title), ['Older lesson about timeouts', 'Newer lesson about retries'], 'oldest first');
  assert.equal(dreams[1].open.type, 'text'); assert.match(dreams[1].open.text, /retries/);
  const st = await townStructures();
  assert.equal(st.length, items.length);
  assert.ok(st.every(x => Number.isFinite(x.x) && x.label && x.open));
});

test('in a real browser: structures arrive live, block you, and open — picture, film, text and a script-loaded report', async t => {
  const { cityPage } = await import('../server/media/world-builder.js');
  const { withBrowserPage, closeBrowser } = await import('../server/media/page-builder.js');
  const sharp = (await import('sharp')).default;
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#c04020' } }).png().toBuffer();
  const city = machineLayout({ districts: [{ id: 'fleet', name: 'Fleet', cat: 'civic', items: Array.from({ length: 21 }, (_, i) => ({ name: 'a' + i, value: 21 - i, label: 'x' })) }] }, { townCount: 40 });
  const html = cityPage({ name: 'Town test', summary: 't', city }, { live: 'machine.js', liveEveryMs: 60000, signals: false, beacons: true, town: true, card: 'test' });
  const o = townOrigin();
  const items = [
    { key: 'radio:narrator', type: 'radio', title: 'the narrator', at: 0, open: { type: 'text', title: 'Radio', text: 'on air' } },
    { key: 'image:p.png', type: 'image', title: 'A red square', at: 1, open: { type: 'image', src: '/pic.png' } },
    { key: 'dream:9', type: 'dream', title: 'A lesson', at: 2, open: { type: 'text', text: 'The verifier passed after the retry.' } },
    { key: 'report:r.md', type: 'report', title: 'A report', at: 3, open: { type: 'script', src: 'item.js?kind=report&id=r.md' } },
  ].map((it, i) => townStructure(it, i, o));
  const sv = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'");
    if (req.url.startsWith('/machine.js')) { res.setHeader('Content-Type', 'application/javascript'); return res.end(machineScript({ available: false }, [], items)); }
    if (req.url.startsWith('/item.js')) { res.setHeader('Content-Type', 'application/javascript'); return res.end(itemScript({ title: 'A report', text: 'Report body: all four proofs passed.' })); }
    if (req.url.startsWith('/pic.png')) { res.setHeader('Content-Type', 'image/png'); return res.end(png); }
    res.setHeader('Content-Type', 'text/html'); res.end(html);
  });
  await new Promise(r => sv.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => sv.close(r)); await closeBrowser(); });
  const seen = await withBrowserPage(async page => {
    await page.goto(`http://127.0.0.1:${sv.address().port}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__chandraCity?.state().structures === 4, { timeout: 15000 });
    const out = {};
    for (const id of ['image:p.png', 'dream:9', 'report:r.md']) {
      await page.evaluate(i => window.__chandraCity.goToStructure(i), id);
      await new Promise(r => setTimeout(r, 300));
      out[id] = await page.evaluate(() => { const s = window.__chandraCity.state(); return { near: s.nearStructure, hud: document.getElementById('near').textContent }; });
      await page.evaluate(() => window.__chandraCity.openNearest());
      // wait for what was opened to arrive (a report comes by script, which can be slow on a busy machine)
      await page.waitForFunction(() => { const o = window.__chandraCity.state().opened; return o && (o.type !== 'script' || o.loaded); }, { timeout: 15000 });
      await new Promise(r => setTimeout(r, 200));
      out[id].panel = await page.evaluate(() => { const p = document.querySelector('body > div[style*="translate(-50%"]'); return p ? { text: p.textContent, img: !!p.querySelector('img'), loaded: p.querySelector('img')?.naturalWidth || 0 } : null; });
      out[id].opened = await page.evaluate(() => window.__chandraCity.state().opened);
      await page.keyboard.press('Escape');
    }
    // a structure blocks you: walk into the gallery
    await page.evaluate(() => window.__chandraCity.goToStructure('image:p.png'));
    const b0 = await page.evaluate(() => window.__chandraCity.state().blocked);
    await page.evaluate(() => window.__chandraCity.press('KeyW', 2500)); await new Promise(r => setTimeout(r, 2800));
    out.blocked = (await page.evaluate(() => window.__chandraCity.state().blocked)) > b0;
    return out;
  });
  assert.equal(seen['image:p.png'].near, 'image:p.png');
  assert.match(seen['image:p.png'].hud, /Gallery: A red square · press Enter to look/);
  assert.ok(seen['image:p.png'].panel.img && seen['image:p.png'].panel.loaded === 8, 'the gallery shows its picture');
  assert.match(seen['dream:9'].panel.text, /The verifier passed after the retry/);
  assert.match(seen['report:r.md'].panel.text, /Report body: all four proofs passed/);
  assert.equal(seen['report:r.md'].opened.loaded, true, 'long text arrives through item.js');
  assert.ok(seen.blocked, 'a Town building is solid');
});

test('the Town is sent as a delta: only buildings after the last one the page has, and the page ends with the same list', async t => {
  const { townDelta } = await import('../server/media/machine-city.js');
  const mk = n => [{ id: 'radio:narrator', type: 'radio' }, ...Array.from({ length: n }, (_, i) => ({ id: `dream:${i}`, type: 'dream' }))];
  assert.equal(townDelta(mk(5)).items.length, 5, 'first load: everything');
  const d = townDelta(mk(7), 'dream:4');
  assert.deepEqual(d.append.map(x => x.id), ['dream:5', 'dream:6']); assert.equal(d.total, 7); assert.equal(d.radio.id, 'radio:narrator');
  assert.ok(townDelta(mk(7), 'dream:99').items, 'a page out of step gets the full list');

  // in a real browser: first poll full, second poll only the new building, sizes measured
  const { cityPage } = await import('../server/media/world-builder.js');
  const { withBrowserPage, closeBrowser } = await import('../server/media/page-builder.js');
  const city = machineLayout({ districts: [{ id: 'fleet', name: 'Fleet', cat: 'civic', items: Array.from({ length: 21 }, (_, i) => ({ name: 'a' + i, value: 21 - i, label: 'x' })) }] }, { townCount: 40 });
  const html = cityPage({ name: 'Delta test', summary: 't', city }, { live: 'machine.js', liveEveryMs: 1500, signals: false, beacons: true, town: true, card: 't' });
  const o = townOrigin();
  let count = 6; const sizes = [];
  const build = n => [{ key: 'radio:narrator', type: 'radio', title: `${n} clips`, at: 0, open: { type: 'text', text: `on air ${n}` } },
    ...Array.from({ length: n }, (_, i) => ({ key: `dream:${i}`, type: 'dream', title: `lesson ${i}`, at: i + 1, open: { type: 'text', text: `l${i}` } }))].map((it, i) => townStructure(it, i, o));
  const sv = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'");
    if (req.url.startsWith('/machine.js')) {
      const after = new URL(req.url, 'http://x').searchParams.get('after');
      const body = machineScript({ available: false }, [], townDelta(build(count), after)); sizes.push({ after, bytes: body.length });
      count++; res.setHeader('Content-Type', 'application/javascript'); return res.end(body);
    }
    res.setHeader('Content-Type', 'text/html'); res.end(html);
  });
  await new Promise(r => sv.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => sv.close(r)); await closeBrowser(); });
  const seen = await withBrowserPage(async page => {
    await page.goto(`http://127.0.0.1:${sv.address().port}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__chandraCity?.state().structures >= 9, { timeout: 15000 });
    return page.evaluate(() => ({ n: window.__chandraCity.state().structures, last: window.__chandraTownLast }));
  });
  assert.equal(sizes[0].after, null, 'the first poll asks for everything');
  assert.ok(sizes.slice(1).every(s => s.after), 'later polls name the last building they have');
  assert.ok(sizes[1].bytes < sizes[0].bytes, `a delta is smaller (${sizes[1].bytes} < ${sizes[0].bytes} bytes)`);
  assert.equal(seen.last, `dream:${seen.n - 2}`, 'the page holds the radio plus every building in order');
});
