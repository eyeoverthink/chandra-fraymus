import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sphere, buildGlb } from '../server/media/looks/mesh3d.js';
import { figurePayload, withCurrentKit } from '../server/media/figures.js';

test('figure data: feet on the ground, the asked height, slimmed, one colour a triangle', () => {
  const s = sphere(80, 60), colors = new Uint8Array(s.positions.length / 3 * 4).fill(200);
  const f = figurePayload({ positions: s.positions, indices: s.indices, colors }, { height: 2, maxTriangles: 3000 });
  const tris = new Float32Array(Buffer.from(f.tris, 'base64').buffer.slice(0)), cols = Buffer.from(f.cols, 'base64');
  let lo = Infinity, hi = -Infinity; for (let i = 1; i < tris.length; i += 3) { lo = Math.min(lo, tris[i]); hi = Math.max(hi, tris[i]); }
  assert.ok(Math.abs(lo) < 1e-4 && Math.abs(hi - 2) < 1e-3, `${lo} … ${hi}`);
  assert.ok(f.triangles <= 3000 && cols.length === f.triangles * 3 && f.coloured);
  assert.equal(withCurrentKit('<p>no kit</p>', 'x'), null);
  assert.equal(withCurrentKit('<script>old; window.ChandraCity = {a:1};</script><script>mount()</script>', 'NEW'), '<script>NEW</script><script>mount()</script>');
});

test('a 3-D character stands in a city page: drawn in its colour ahead of the walker, solid, and Enter opens its card', async t => {
  const { cityPage } = await import('../server/media/world-builder.js');
  const { SITES_DIR, withBrowserPage, closeBrowser } = await import('../server/media/page-builder.js');
  const { DATA_DIR } = await import('../server/config.js');
  const { placeCharacter } = await import('../server/media/figures.js');
  const block = (x, z, w, d, h) => ({ ring: [[x, z], [x + w, z], [x + w, z + d], [x, z + d]], h, kind: 'building' });
  const city = { radiusM: 200, buildings: [block(-30, -60, 15, 15, 20), block(20, -60, 15, 15, 12), block(-40, 20, 15, 15, 9), block(25, 20, 15, 15, 9)],
    roads: [{ line: [[0, 150], [0, -150]], w: 14, major: true, path: false }], green: [], water: [], signs: [{ name: 'Test Square', cat: 'address', x: 0, z: -40 }],
    start: { x: 0, z: 0, yaw: 0 }, stats: { buildings: 4, mappedHeights: 4, estimatedHeights: 0, signs: 1, roads: 1, green: 0, water: 0, tiles: 0 } };
  const slug = `test-figures-${process.pid}`, dir = join(SITES_DIR, slug);
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'index.html'), cityPage({ name: 'Test Square', summary: 'A test square.', city }));
  // a bright red stand-in character on the shelf
  const s = sphere(40, 30), colors = new Uint8Array(s.positions.length / 3 * 4).map((_, i) => (i % 4 === 0 ? 230 : i % 4 === 3 ? 255 : 20));
  const media = join(DATA_DIR, 'media'); mkdirSync(media, { recursive: true });
  const name = `${Date.now()}-figtest.glb`; writeFileSync(join(media, name), buildGlb(s.positions, s.indices, colors));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(join(media, name), { force: true }); });
  const placed = placeCharacter({ site: `/sites/${slug}`, model: name, name: 'Red Ball', about: 'A test character.', height: 2.2 });
  assert.equal(placed.figures, 1); assert.equal(placed.coloured, true);
  assert.match(readFileSync(join(dir, 'index.html'), 'utf8'), /src="figures\.js"/);
  const server = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'");
    const f = req.url.startsWith('/figures.js') ? 'figures.js' : 'index.html';
    if (/\.js$/.test(f) || req.url.startsWith('/weather.js') || req.url.startsWith('/signals.js')) res.setHeader('Content-Type', 'application/javascript'); else res.setHeader('Content-Type', 'text/html');
    if (req.url.startsWith('/weather.js') || req.url.startsWith('/signals.js')) return res.end('');
    res.end(readFileSync(join(dir, f)));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const r = await withBrowserPage(async page => {
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__chandraCity && window.__chandraCity.state().figures?.length === 1, { timeout: 20000 });
    const st = await page.evaluate(() => window.__chandraCity.state());
    await new Promise(x => setTimeout(x, 800));
    // the middle of the screen, where the figure stands 7 m ahead: red
    const shot = await page.screenshot({ type: 'png' });
    const { createRequire } = await import('node:module'); const sharp = createRequire(import.meta.url)('sharp');
    const { data, info } = await sharp(shot).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    // its own red across the middle third of the frame (one fixed pixel missed it: the horizon is not the screen's middle)
    let red = 0, n = 0; for (let y = Math.floor(info.height / 3); y < Math.floor(info.height * 2 / 3); y += 2) for (let x = Math.floor(info.width / 3); x < Math.floor(info.width * 2 / 3); x += 2) { const q = (y * info.width + x) * 3; n++; if (data[q] > 120 && data[q] > data[q + 1] * 2.5 && data[q] > data[q + 2] * 2.5) red++; }
    const px = +(red / n).toFixed(3);
    if (process.env.FIGURE_SHOT) writeFileSync(process.env.FIGURE_SHOT, shot);
    // walk straight at it: the walker must stop before reaching its middle
    await page.evaluate(() => window.__chandraCity.press('KeyW', 4000));
    await new Promise(x => setTimeout(x, 4300));
    const after = await page.evaluate(() => window.__chandraCity.state());
    await page.keyboard.press('Enter'); await new Promise(x => setTimeout(x, 300));
    const opened = await page.evaluate(() => window.__chandraCity.state().opened);
    return { st, px, after, opened, errors };
  });
  assert.deepEqual(r.errors, []);
  // 7 m ahead of where the walk starts (the page turns the start to face along the street, so read its heading)
  const f = r.st.figures[0], ax = r.st.x + Math.sin(r.st.yaw) * 7, az = r.st.z - Math.cos(r.st.yaw) * 7;
  assert.equal(f.name, 'Red Ball'); assert.ok(Math.hypot(f.x - ax, f.z - az) < 0.6, `${JSON.stringify(f)} vs ahead ${ax.toFixed(1)},${az.toFixed(1)}`);
  assert.ok(r.px > 0.05, `drawn in its own red: ${r.px} of the middle third is red`);
  const d0 = Math.hypot(r.st.x - f.x, r.st.z - f.z), d1 = Math.hypot(r.after.x - f.x, r.after.z - f.z);
  assert.ok(d1 < d0 - 2 && d1 > f.r * 0.5, `walked toward it and was stopped short of its middle (${d0.toFixed(1)} m → ${d1.toFixed(1)} m, radius ${f.r})`);
  assert.equal(r.opened?.id, f.name ? r.opened.id : null); assert.ok(r.opened?.id?.startsWith('figure:'), JSON.stringify(r.opened));
  await closeBrowser();
});

test('a game hero from a 3-D model: its side view, cropped, transparent around it and solid inside, its own colours kept (black parts too)', async () => {
  const { heroFromModel } = await import('../server/media/game-builder.js');
  const { createRequire } = await import('node:module'); const sharp = createRequire(import.meta.url)('sharp');
  // half black, half red: a colour key would make the black half transparent
  const s = sphere(30, 20), colors = new Uint8Array(s.positions.length / 3 * 4);
  for (let v = 0; v < s.positions.length / 3; v++) { const red = s.positions[v * 3 + 1] > 0; colors[v * 4] = red ? 220 : 0; colors[v * 4 + 3] = 255; }
  const png = await heroFromModel(buildGlb(s.positions, s.indices, colors), { size: 256 });
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.channels, 4);
  const at = (x, y) => data.slice((y * info.width + x) * 4, (y * info.width + x) * 4 + 4);
  assert.equal(at(0, 0)[3], 0, 'a corner outside the ball is transparent');
  const mid = at(Math.floor(info.width / 2), Math.floor(info.height * 0.8));
  assert.equal(mid[3], 255, 'the dark lower half is solid, not keyed out');
  assert.ok(info.width > 100 && info.height > 100, `cropped to the figure: ${info.width}×${info.height}`);
});
