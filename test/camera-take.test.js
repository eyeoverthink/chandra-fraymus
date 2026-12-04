// Camera takes (docs/WORLD-TO-FILM-OUTLINE.md step 1): record a camera path in a city page, reset, replay it
// exactly, and render it headlessly as colour, clay and depth videos.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { checkTake, takeJitter, renderTake } from '../server/media/take-render.js';

test('a take is checked before anything is rendered', () => {
  assert.match(checkTake(null).error, /JSON object/);
  assert.match(checkTake({ kind: 'x', frames: [] }).error, /not a Chandra take/);
  assert.match(checkTake({ kind: 'chandra-take', frames: [[0, 0, 0, 0, 0, 0]] }).error, /at least two/);
  assert.match(checkTake({ kind: 'chandra-take', frames: [[1, 0, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0]] }).error, /backwards/);
  assert.match(checkTake({ kind: 'chandra-take', frames: [[0, 0, 0, 0, 0, 0], [61, 1, 0, 0, 0, 0]] }).error, /at most 60 s/);
  assert.match(checkTake({ kind: 'chandra-take', frames: [[0, 0, 0, 0, 0, 'a'], [1, 1, 0, 0, 0, 0]] }).error, /all numbers/);
  const ok = checkTake({ kind: 'chandra-take', fov: 9, frames: [[5, 0, 1.7, 0, 0, 0], [6.5, 3, 1.7, 0, 0.2, 0]] });
  assert.equal(ok.take.durationS, 1.5); assert.equal(ok.take.frames[0][0], 0, 'times start at zero'); assert.equal(ok.take.fov, 2.2, 'field of view clamped');
});

test('jitter separates a hand-held path from a smooth one', () => {
  const smooth = { frames: Array.from({ length: 60 }, (_, i) => [i / 60, 0, 1.7, 0, i * 0.01, 0]) };
  const hand = { frames: Array.from({ length: 60 }, (_, i) => [i / 60, 0, 1.7, 0, i * 0.01 + Math.sin(i * 2.3) * 0.004, Math.cos(i * 1.7) * 0.003]) };
  assert.ok(takeJitter(smooth) < 1e-9);
  assert.ok(takeJitter(hand) > 1e-3);
});

test('record, reset and replay in a real city page; the take renders as colour, clay and depth video', async t => {
  const { cityPage } = await import('../server/media/world-builder.js');
  const { withBrowserPage, closeBrowser } = await import('../server/media/page-builder.js');
  t.after(() => closeBrowser());
  const block = (x, z, w, d, h) => ({ ring: [[x, z], [x + w, z], [x + w, z + d], [x, z + d]], h, kind: 'building' });
  const city = {
    radiusM: 200,
    buildings: [block(-10, -40, 20, 20, 30), block(20, -40, 15, 15, 12), block(-40, -40, 15, 18, 18), block(-10, 20, 25, 20, 9), block(30, 15, 12, 12, 40)],
    roads: [{ line: [[-150, 0], [150, 0]], w: 12, major: true, path: false }],
    green: [], water: [], signs: [{ name: 'Take Street', cat: 'address', x: 0, z: -18 }],
    start: { x: 0, z: 0, yaw: 0 }, stats: { buildings: 5, mappedHeights: 5, estimatedHeights: 0, signs: 1, roads: 1, green: 0, water: 0, tiles: 0 },
  };
  const html = cityPage({ name: 'Take Street', summary: 'A test street.', city }, { signals: false });
  const server = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'none'");
    if (req.url.endsWith('.js')) { res.setHeader('Content-Type', 'application/javascript'); return res.end(''); }
    res.setHeader('Content-Type', 'text/html'); res.end(html);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const rec = await withBrowserPage(async page => {
    await page.setViewport({ width: 960, height: 540 });
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__chandraCity && window.__chandraCity.state().frames > 3, { timeout: 30_000 });
    return page.evaluate(async () => {
      const C = window.__chandraCity, wait = ms => new Promise(r => setTimeout(r, ms));
      const before = C.pose();
      C.startRecording(); C.press('KeyW', 1200); C.press('ArrowRight', 600);
      await wait(1600);
      const take = C.stopRecording();
      await wait(150);   // the HUD and its save link update on the next drawn frame
      const hud = document.getElementById('take').textContent;
      const after = C.pose();
      C.resetPose();
      const reset = C.pose();
      // replay matches the recording at the recorded instants
      const errs = take.frames.filter((_, i) => i % 5 === 0).map(f => { const p = C.sampleTake(take, f[0]); return Math.max(Math.abs(p.x - f[1]), Math.abs(p.z - f[3]), Math.abs(p.yaw - f[4])); });
      return { take, hud, before, after, reset, maxErr: Math.max(...errs), link: !!document.querySelector('#take a[download]') };
    });
  });
  assert.ok(rec.take.frames.length > 10, `samples recorded: ${rec.take.frames.length}`);
  assert.ok(Math.hypot(rec.after.x - rec.before.x, rec.after.z - rec.before.z) > 1, 'the camera moved while recording');
  assert.ok(Math.abs(rec.after.yaw - rec.before.yaw) > 0.1, 'and turned');
  assert.ok(Math.hypot(rec.reset.x - rec.take.frames[0][1], rec.reset.z - rec.take.frames[0][3]) < 1e-6, 'P puts the camera back where the take began');
  assert.ok(rec.maxErr < 1e-9, 'replay is the recording');
  assert.ok(rec.link, 'the take can be saved');
  assert.match(rec.hud, /Take .* s/);

  const out = mkdtempSync(join(tmpdir(), 'chandra-take-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const { take } = checkTake(rec.take);
  const r = await renderTake({ url, take, aspect: '16:9', outDir: out });
  for (const p of ['color', 'clay', 'depth']) {
    assert.ok(existsSync(r.files[p]), `${p}.mp4 written`);
    const dur = +execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', r.files[p]], { encoding: 'utf8' }).trim();
    assert.ok(Math.abs(dur - take.durationS) < 0.15, `${p} lasts the take (${dur} vs ${take.durationS})`);
  }
  assert.ok(r.stats.depth.meanStd > 8, `depth is not flat (spread ${r.stats.depth.meanStd})`);
  assert.ok(r.stats.clay.meanStd > 4, `clay shows forms (spread ${r.stats.clay.meanStd})`);
  assert.notEqual(r.stats.clay.firstMean, r.stats.color.firstMean, 'clay is not the colour picture');
});
