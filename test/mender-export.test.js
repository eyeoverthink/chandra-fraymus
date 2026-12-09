import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportMenderWorld, installMenderExportRoutes, sealCitySnapshot, writeCitySnapshot } from '../server/media/mender-export.js';

const kit = fileURLToPath(new URL('../server/media/page-kit/city.js', import.meta.url));
const square = (x, z, s) => [[x, z], [x + s, z], [x + s, z + s], [x, z + s]];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'chandra-mender-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'test-city');
  mkdirSync(dir);
  const city = { ok: true, archive: 'test archive', radiusM: 10, centre: { lat: 1, lon: 2 },
    ground: { size: 3, halfM: 10, h: [1, 2, 3, 2, 3, 4, 3, 4, 5] }, groundNote: null,
    buildings: [{ ring: square(-1, -1, 2), h: 5, kind: 'building' }],
    roads: [{ line: [[-5, 5], [5, 5]], w: 2, path: false, major: false }],
    green: [], water: [square(-10, -10, 10)], signs: [], start: { x: 0, z: 0, yaw: 0 }, stats: {} };
  const save = c => {
    const digest = writeCitySnapshot(dir, c, kit);
    writeFileSync(join(dir, 'index.html'), 'test page');
    sealCitySnapshot(dir, 'test page');
    return digest;
  };
  const digest = save(city);
  writeFileSync(join(dir, 'page.json'), JSON.stringify({ slug: 'test-city', title: 'Test city', view: 'city', madeAt: '2026-01-01T00:00:00.000Z' }));
  const take = { kind: 'chandra-take', version: 1, page: '/sites/test-city/', geometry_sha256: digest, fov: 1.15, aspect: 1.5, mode: 'walk', durationS: 1,
    frames: [[0.1, 0, 1.7, 0, 0, 0], [0.1, 1, 1.7, 0, 0, 0], [1, 2, 1.7, 0, 0.1, 0]] };
  return { root, dir, city, take, save };
}

test('exports renderer-derived terrain, water, buildings and roads with exact take and source', t => {
  const { root, city, take } = fixture(t);
  const result = JSON.parse(exportMenderWorld({ take, sitesDir: root }));
  assert.equal(result.kind, 'chandra-mender-world');
  assert.equal(result.coordinate_system, 'x-east-y-up-z-south-metres');
  assert.deepEqual(result.camera, take);
  assert.deepEqual(result.source_city, city);
  assert.equal(result.site.geometry_sha256, take.geometry_sha256);
  assert.match(result.provenance.attribution, /OpenStreetMap/);
  assert.equal(result.provenance.elevation_source, 'AWS Open Data Terrain Tiles (Terrarium)');
  assert.ok(result.geometry.ground.length && result.geometry.water.length && result.geometry.buildings.length && result.geometry.roads.length);
  assert.deepEqual(result.geometry.green, []);
  const water = result.geometry.water.flatMap(m => m.vertices);
  assert.ok(water.every(v => Math.abs(v[1] - 1.02) < 1e-8));
  const ground = result.geometry.ground.flatMap(m => m.vertices);
  assert.ok(ground.some(v => v[0] === -10 && v[2] === -10 && v[1] === 0.4), 'water lowers grid under shore level');
  for (const meshes of Object.values(result.geometry)) for (const m of meshes) {
    assert.equal(m.indices.length % 3, 0);
    assert.ok(m.indices.every(i => Number.isInteger(i) && i >= 0 && i < m.vertices.length));
    assert.ok(m.vertices.every(v => v.length === 3 && v.every(Number.isFinite)));
  }
});

test('rejects unbound, mismatched and malformed takes without changing them', t => {
  const { root, take } = fixture(t);
  for (const badTake of [
    { ...take, geometry_sha256: undefined }, { ...take, geometry_sha256: '0'.repeat(64) },
    { ...take, page: '/sites/another/' }, { ...take, version: 2 },
    { ...take, fov: NaN }, { ...take, frames: [[0, 0, 0, 0, 0, 0, 9], [1, 0, 0, 0, 0, 0]] },
    { ...take, frames: [[1, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]] },
    { ...take, durationS: 3 },
  ]) assert.throws(() => exportMenderWorld({ take: badTake, sitesDir: root }));
});

test('preserves duplicate times and enforces the exact sample and duration limits', t => {
  const { root, take } = fixture(t);
  const frame = [0, 0, 1.7, 0, 0, 0];
  const atLimit = { ...take, durationS: 60, frames: [...Array.from({ length: 19_999 }, () => frame), [60, 0, 1.7, 0, 0, 0]] };
  assert.equal(JSON.parse(exportMenderWorld({ take: atLimit, sitesDir: root })).camera.frames.length, 20_000);
  assert.throws(() => exportMenderWorld({ take: { ...atLimit, frames: [...atLimit.frames, atLimit.frames.at(-1)] }, sitesDir: root }), /20000/);
  assert.throws(() => exportMenderWorld({ take: { ...atLimit, durationS: 60.1, frames: [frame, [60.1, 0, 1.7, 0, 0, 0]] }, sitesDir: root }), /60 seconds/);
});

test('rejects changed renderer, changed page and source corruption', t => {
  const { root, dir, city, take, save } = fixture(t);
  const meta = JSON.parse(readFileSync(join(dir, 'city-export.json')));
  meta.renderer_sha256 = 'f'.repeat(64);
  writeFileSync(join(dir, 'city-export.json'), JSON.stringify(meta));
  assert.throws(() => exportMenderWorld({ take, sitesDir: root }), /renderer has changed/);
  take.geometry_sha256 = save(city);
  writeFileSync(join(dir, 'index.html'), 'changed page');
  assert.throws(() => exportMenderWorld({ take, sitesDir: root }), /page has changed/);
  take.geometry_sha256 = save(city);
  writeFileSync(join(dir, 'city.json'), '{}');
  assert.throws(() => exportMenderWorld({ take, sitesDir: root }), /do not match/);
});

test('exports real self-intersecting renderer geometry and discloses fallback', async t => {
  const { root, city, take, save } = fixture(t);
  const vm = await import('node:vm');
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(readFileSync(kit, 'utf8'), ctx);
  const rings = [
    [[7.6, 3], [7.9, 5.3], [2.9, 7.2], [7.4, 13.7], [9, 12.8], [9.3, 14.4], [4.3, 18.9], [0.1, 13]],
    [[-93.1, -154.5], [-90.8, -155], [-93.6, -172.5], [-84.4, -174], [-88.7, -200.9], [-77.1, -202.8], [-77.6, -206.5]],
  ];
  for (const [index, ring] of rings.entries()) {
    city.buildings[0].ring = ring;
    take.geometry_sha256 = save(city);
    const result = JSON.parse(exportMenderWorld({ take, sitesDir: root }));
    assert.deepEqual(result.source_city.buildings[0].ring, ring);
    if (index === 0) assert.match(result.limitations.find(s => s.includes('self-intersecting')), /1 self-intersecting/);
    const diagnostics = { fallbacks: 0 };
    const triangles = ctx.window.ChandraCity.triangulate(ring, false, diagnostics);
    if (index === 1) assert.equal(diagnostics.fallbacks, 1, 'this real footprint exercises the fan fallback');
    const roof = result.geometry.buildings.find(m => m.vertices.length === triangles.length);
    assert.ok(roof);
    assert.deepEqual(roof.vertices.map(v => [v[0], v[2]]), Array.from(triangles, i => ring[i]));
    assert.match(result.limitations.find(s => s.includes('fan fallback')), new RegExp(`fan fallback on ${diagnostics.fallbacks} polygons`));
  }
});
test('HTTP export returns a downloadable JSON document or a clear error', async t => {
  const { root, take } = fixture(t);
  const { default: express } = await import('express');
  const app = express();
  app.use(express.json({ limit: '8mb' }));
  installMenderExportRoutes(app, { sitesDir: root });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/worlds/mender-export`;
  const post = take => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ take }) });
  const ok = await post(take);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-disposition'), /attachment/);
  assert.deepEqual((await ok.json()).camera, take);
  const invalid = await post({ ...take, geometry_sha256: null });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /not bound/);
});

test('a sandboxed city exposes a bound take for copying and export', async t => {
  const { root, dir, city, take } = fixture(t);
  const { cityPage } = await import('../server/media/world-builder.js');
  const { withBrowserPage, closeBrowser } = await import('../server/media/page-builder.js');
  t.after(() => closeBrowser());
  const html = cityPage({ name: 'Test city', summary: 'Test', city }, { signals: false, geometryHash: take.geometry_sha256 });
  writeFileSync(join(dir, 'index.html'), html);
  sealCitySnapshot(dir, html);
  const server = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'; sandbox allow-scripts allow-forms allow-popups-to-escape-sandbox");
    if (req.url.endsWith('.js')) { res.setHeader('Content-Type', 'application/javascript'); return res.end(''); }
    res.setHeader('Content-Type', 'text/html'); res.end(html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const recorded = await withBrowserPage(async page => {
    await page.goto(`http://127.0.0.1:${server.address().port}/sites/test-city/`);
    await page.waitForFunction(() => window.__chandraCity?.state().frames > 3, { timeout: 30000 });
    await page.evaluate(async () => {
      window.__chandraCity.startRecording();
      await new Promise(resolve => setTimeout(resolve, 300));
      window.__chandraCity.stopRecording();
    });
    await page.waitForSelector('#take button');
    await page.click('#take button');
    return page.$eval('textarea[aria-label="Recorded take JSON"]', el => {
      if (el.style.display === 'none' || el.selectionStart !== 0 || el.selectionEnd !== el.value.length) throw new Error('take text was not shown and selected');
      return JSON.parse(el.value);
    });
  });
  assert.equal(recorded.geometry_sha256, take.geometry_sha256);
  const exported = JSON.parse(exportMenderWorld({ take: recorded, sitesDir: root }));
  assert.deepEqual(exported.camera, recorded);
});
