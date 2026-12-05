// The city page's boxes never cover each other, with every box full (long traffic + what-ifs, weather with two alerts,
// the controls line, the take bar), at desktop and phone size. Vaughn's screenshot 2026-12-04: they were stacked on
// top of each other because each had its own fixed bottom offset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cityPage } from '../server/media/world-builder.js';
import { withBrowserPage, closeBrowser } from '../server/media/page-builder.js';

test('city page boxes do not overlap at desktop and phone size', async t => {
  t.after(() => closeBrowser());
  const block = (x, z, w, d, h) => ({ ring: [[x, z], [x + w, z], [x + w, z + d], [x, z + d]], h, kind: 'building' });
  const city = { radiusM: 200, buildings: [block(-10, -40, 20, 20, 30)], roads: [{ line: [[-150, 0], [150, 0]], w: 12, major: true, path: false }], green: [], water: [],
    signs: [{ name: 'Loro Piana', cat: 'shop', x: 0, z: -18 }], start: { x: 0, z: 0, yaw: 0 }, stats: { buildings: 1, mappedHeights: 1, estimatedHeights: 0, signs: 1, roads: 1, green: 0, water: 0, tiles: 0 } };
  const html = cityPage({ name: 'Union Square', summary: 'Street level around Union Square: every building from the offline map extruded from its real outline, the streets by type, parks and water.', city }, { signals: false });
  const server = createServer((req, res) => { if (req.url.includes('.js')) { res.setHeader('Content-Type', 'application/javascript'); return res.end(''); } res.setHeader('Content-Type', 'text/html'); res.end(html); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  for (const [name, w, h] of [['desktop', 1113, 908], ['phone', 390, 844]]) {
    const boxes = await withBrowserPage(async page => {
      await page.setViewport({ width: w, height: h });
      await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'load' });
      await page.waitForFunction(() => window.__chandraCity && window.__chandraCity.state().frames > 1, { timeout: 60000 });
      return page.evaluate(() => {
        document.getElementById('sig').innerHTML = 'Traffic lights: 40 of 41 on the plan Chandra tuned (delay 33.04 → 24.05 s in the simulator)<div>What-ifs: holds in every case tried</div>';
        document.getElementById('wx').innerHTML = 'Live weather: Sunny · 54°F · wind 7 mph NNE <b>⚠ Coastal Flood Advisory</b> <b>⚠ Beach Hazards Statement</b>';
        document.getElementById('near').textContent = '🏬 Loro Piana · 3 m';
        return ['#sig', '#wx', '#take', '#near', '#mode', '#minimap', '.help', '.card'].map(sel => { const b = document.querySelector(sel).getBoundingClientRect(); return { sel, x: b.x, y: b.y, w: b.width, h: b.height }; });
      });
    });
    const shown = boxes.filter(b => b.w > 0 && b.h > 0);
    assert.equal(shown.length, 8, `${name}: every box is shown`);
    for (let i = 0; i < shown.length; i++) for (let j = i + 1; j < shown.length; j++) {
      const a = shown[i], b = shown[j];
      assert.ok(!(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h), `${name}: ${a.sel} and ${b.sel} overlap`);
    }
    for (const b of shown) assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= w + 1 && b.y + b.h <= h + 1, `${name}: ${b.sel} is on screen`);
  }
});
