// Series bible: a show's look measured from references, described by a vision model, written as fixed STYLE / FINISH /
// EXCLUSIONS text, and every result measured against it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const dir = mkdtempSync(join(tmpdir(), 'chandra-series-'));
process.env.CHANDRA_DATA_DIR = dir;
test.after(async () => { try { (await import('../server/db.js')).db.close(); } catch (_) { /* closed */ } rmSync(dir, { recursive: true, force: true }); });
const sharp = createRequire(import.meta.url)('sharp');
const S = await import('../server/media/series.js');
const { image } = await import('../server/media/looks/filters.js');

// a picture of bands of the given colours, each a share of the width
function bands(cols, w = 120, h = 60) {
  const img = image(w, h);
  let x0 = 0;
  for (const [rgb, share] of cols) { const x1 = Math.round(x0 + share * w); for (let y = 0; y < h; y++) for (let x = x0; x < x1; x++) { const p = (y * w + x) * 3; img.d[p] = rgb[0]; img.d[p + 1] = rgb[1]; img.d[p + 2] = rgb[2]; } x0 = x1; }
  return img;
}
const DUSK = [[[24, 28, 52], 0.5], [[210, 120, 60], 0.3], [[240, 200, 150], 0.2]];   // dark blue night, orange lamps, warm highlights
const MINT = [[[200, 240, 220], 0.6], [[90, 200, 160], 0.4]];                         // bright pastel greens

test('the measured half: palette with shares, key, saturation and warmth come from the pixels', () => {
  const m = S.measureStyle(bands(DUSK));
  const near = (hex, rgb) => { const v = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)); return Math.hypot(...v.map((c, i) => c - rgb[i])) < 20; };
  assert.ok(near(m.palette[0].hex, DUSK[0][0]) && Math.abs(m.palette[0].share - 0.5) < 0.08, JSON.stringify(m.palette));
  assert.ok(m.palette.some(c => near(c.hex, DUSK[1][0])));
  const mint = S.measureStyle(bands(MINT));
  assert.ok(mint.key > m.key, 'the pastel picture is brighter');
  assert.ok(m.warmth > mint.warmth, 'the dusk picture is warmer');
  const merged = S.mergeMeasures([m, S.measureStyle(bands(DUSK.map(([c, s]) => [c.map(v => v + 3), s])))]);
  assert.ok(merged.palette.length <= 6 && Math.abs(merged.palette.reduce((a, c) => a + c.share, 0) - 1) < 0.01, 'near-identical colours merge and shares sum to 1');
});

test('a picture in the series look matches; one in another look does not', () => {
  const series = S.mergeMeasures([S.measureStyle(bands(DUSK))]);
  const same = S.styleMatch(S.measureStyle(bands(DUSK.map(([c, s]) => [c.map(v => Math.min(255, v + 8)), s]))), series);
  const other = S.styleMatch(S.measureStyle(bands(MINT)), series);
  assert.ok(same.ok && same.score > 0.85, JSON.stringify(same));
  assert.equal(other.ok, false, JSON.stringify(other));
  assert.ok(other.paletteDistance > same.paletteDistance * 3);
});

test('the fixed texts: measured words and palette, the described look, notes, exclusions; names are not passed on', () => {
  const measured = S.mergeMeasures([S.measureStyle(bands(DUSK))]);
  const checked = S.checkDescription(JSON.stringify({ lighting: 'sodium street lamps against a deep blue sky', colour: 'teal shadows and orange highlights', lens_camera: 'wide lens at eye level', rendering: 'photographic, like Goku in a film still', texture: 'fine film grain', atmosphere: 'humid evening haze', composition: 'centred subject, deep perspective', avoid: 'daylight, pastel colours' }));
  assert.ok(checked.described, checked.note);
  assert.ok(!/goku/i.test(checked.described.rendering), 'a franchise name is replaced');
  const b = S.styleBlock({ measured, described: checked.described, notes: 'always a wet street', exclusions: 'no snow' });
  for (const want of [measured.palette[0].hex, 'sodium street lamps', 'always a wet street']) assert.ok(b.style.includes(want), `STYLE holds ${want}`);
  assert.match(b.finish, /film grain/);
  assert.match(b.exclusions, /no snow/); assert.match(b.exclusions, /daylight/);
  assert.equal(S.checkDescription('not json').described, null);
  assert.equal(S.checkDescription('{"lighting":"x"}').described, null, 'too few parts of the look is no description');
  const w = S.withSeries('a cat on a wall', 'blurry', { style: 'STYLE-X', finish: 'FIN-Y', exclusions: 'EX-Z' });
  assert.match(w.prompt, /a cat on a wall\. STYLE: STYLE-X\. FINISH: FIN-Y\./); assert.equal(w.negative, 'blurry, EX-Z');
});

test('a series made from shelf pictures, described through a stand-in vision model, then measured against', async () => {
  mkdirSync(join(dir, 'media'), { recursive: true });
  const png = img => sharp(Buffer.from(img.d), { raw: { width: img.w, height: img.h, channels: 3 } }).png();
  await png(bands(DUSK)).toFile(join(dir, 'media', '1796000000001-dusk.png'));
  await png(bands(DUSK.map(([c, s]) => [c.map(v => Math.min(255, v + 10)), s]))).toFile(join(dir, 'media', '1796000000002-dusk.png'));
  await png(bands(MINT)).toFile(join(dir, 'media', '1796000000003-mint.png'));
  // the vision model is a stand-in: the real one is exercised live, not in tests
  let sent = null;
  const fake = async (url, opts) => { sent = JSON.parse(opts.body); return { ok: true, json: async () => ({ message: { content: JSON.stringify({ lighting: 'street lamps at dusk', colour: 'navy and amber', lens_camera: 'wide, eye level', rendering: 'photographic', texture: 'soft grain', atmosphere: 'warm haze', composition: 'deep street perspective', avoid: 'daylight' }) } }) }; };
  const d = await S.describeReferences([Buffer.from('x')], { fetchImpl: fake });
  assert.ok(d.described && sent.format === 'json' && sent.messages[0].images.length === 1);
  const s = await S.createSeries({ name: 'Night Streets', refs: ['1796000000001-dusk.png', '1796000000002-dusk.png'], notes: 'wet asphalt', describe: false });
  assert.equal(s.id, 'night-streets'); assert.equal(s.refs.length, 2); assert.match(s.describeNote, /not described/);
  assert.match(s.style, /wet asphalt/);
  assert.ok((await S.matchFile('night-streets', '1796000000001-dusk.png')).ok, 'a reference matches its own series');
  assert.equal((await S.matchFile('night-streets', '1796000000003-mint.png')).ok, false, 'a picture in another look does not');
  const again = await S.createSeries({ name: 'Night Streets', refs: ['1796000000003-mint.png'], describe: false });
  assert.equal(again.id, 'night-streets-2', 'a second series of the same name gets its own id');
  const u = await S.updateSeries('night-streets', { exclusions: 'no snow' });
  assert.match(u.exclusions, /no snow/);
  await assert.rejects(S.createSeries({ name: 'x', refs: [] }), e => e.status === 400);
  await assert.rejects(S.createSeries({ name: 'Bad', refs: ['nope.png'], describe: false }), e => e.status === 404);
  assert.throws(() => S.requireSeries('missing'), e => e.status === 404 && /night-streets/.test(e.message));
  assert.equal(S.deleteSeries('night-streets-2').deleted, true);
});
