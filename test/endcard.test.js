// End-card layout (R5 media audit 2026-12-07, client 4 D1): the logo, the product, a tagline and the caption band
// never overlap in any shape, the product stands beside or below the logo and never under it, scene props are dropped
// from the end card (only the product stands there), and the end-card check fails on a crowded frame by layout and by
// pixels. CPU only, no ffmpeg.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { endCardLayout, endCardOverlaps, boxesOverlap, scaleBox, endCardShot, checkEndCardFrame, castBox, POP_OVERSHOOT } from '../server/media/flat/endcard.js';
import { commercialScript, endCardCheck, SHAPES } from '../server/media/commercial.js';

const ASPECTS = [null, 0.43, 1, 2.2];
const pic = (w, h, colour) => { const c = createCanvas(w, h), g = c.getContext('2d'); g.fillStyle = colour; g.fillRect(0, 0, w, h); return c; };
const assets = (productAspect = 0.43) => ({ logo: pic(400, 400, '#ff8c42'), product: productAspect ? { canvas: pic(Math.round(300 * productAspect), 300, '#2a9d8f'), width: Math.round(300 * productAspect), height: 300 } : null });

test('end-card layout per shape: no overlapping boxes at the pop-in overshoot, inside the title-safe area, product beside (wide) or below (tall) the logo', () => {
  for (const shape of SHAPES) for (const pa of ASPECTS) for (const tagline of ['', 'Sun on, worry off']) {
    const L = endCardLayout(shape, { logoAspect: 1, productAspect: pa, tagline });
    assert.deepEqual(endCardOverlaps(L), [], `${shape} product ${pa} tagline "${tagline}"`);
    assert.ok(L.logo, 'the logo has a box');
    for (const [a, b] of [['logo', 'product'], ['logo', 'caption'], ['product', 'caption'], ['logo', 'tagline'], ['product', 'tagline'], ['tagline', 'caption']]) {
      if (L[a] && L[b]) assert.equal(boxesOverlap(scaleBox(L[a], POP_OVERSHOOT), scaleBox(L[b], b === 'caption' ? 1 : POP_OVERSHOOT)), false, `${shape}: ${a} × ${b}`);
    }
    if (pa) {
      assert.equal(L.arrangement, shape === '9:16' ? 'below' : 'beside', shape);
      // never under the logo: beside → wholly to its right; below → starts under the logo's bottom edge
      if (L.arrangement === 'beside') assert.ok(L.product.x >= L.logo.x + L.logo.w, `${shape}: the product is right of the logo`);
      else assert.ok(L.product.y >= L.logo.y + L.logo.h, `${shape}: the product starts below the logo`);
      assert.ok(L.product.h >= L.logo.h * 0.4, `${shape}: the product is not shrunk to a speck (${L.product.h} vs ${L.logo.h})`);
    }
  }
});

test('endCardOverlaps names a crowded layout: the product under the logo, overlapping boxes, a box over the caption', () => {
  const L = endCardLayout('16:9', { logoAspect: 1, productAspect: 0.5 });
  const crowded = { ...L, product: { x: L.logo.x + L.logo.w * 0.25, y: L.logo.y + L.logo.h * 0.6, w: L.logo.w * 0.5, h: L.logo.h * 0.8 } };
  const found = endCardOverlaps(crowded);
  assert.ok(found.includes('logo overlaps product'), found.join('|'));
  assert.ok(found.includes('the product is under the logo'), found.join('|'));
  const low = { ...L, logo: { ...L.logo, y: L.caption.y - L.logo.h / 2 } };
  assert.ok(endCardOverlaps(low).includes('logo overlaps caption'));
});

test('the end card drops scene props (the R5 Vanta car) and the product comes only from the brief or brand kit', () => {
  const brand = { name: 'Vanta', logo: 'logo.png' };
  const s = commercialScript({ shots: [
    { say: 'Vanta Records presents a brand new single, out this Friday everywhere you listen.', where: 'city', show: ['logo'], who: ['nilo'] },
    { say: 'Turn it up loud on the drive home and sing along with the windows down.', where: 'city', show: ['car'], who: ['dot'] },
    { say: 'Out Friday on every streaming service. Vanta Records. Press play this weekend.', where: 'sunset', show: ['logo', 'car', 'heart'], who: ['nilo'] },
  ] }, { seconds: 15, brand, briefText: 'Vanta Records: a spot announcing a new single. Out Friday on every streaming service.' });
  assert.equal(s.ok, true, s.reason);
  const end = s.shots.at(-1);
  assert.equal(end.endCard, true); assert.deepEqual(end.props, [], 'no scene props on the end card');
  assert.equal(end.productProp, undefined, 'a car one line mentions is not the product');
  assert.equal(s.product.prop, null);
  assert.ok(s.shots[1].props.includes('car'), 'the car stays in the shot that asked for it');
  assert.ok(s.fixes.some(f => /end card: scene props dropped/.test(f)), s.fixes.join('|'));
  // a product prop the brief names is kept — as the product, in its own box, not as a ground prop
  const nl = commercialScript({ shots: [
    { say: 'City traffic eats a whole hour of every single morning.', where: 'city', show: ['car'], who: ['nilo'] },
    { say: 'Meet Northlight, built for the commute and charged at home.', where: 'city', show: ['gust'], who: ['nilo'] },
    { say: 'Northlight. Ride home early. Book a test ride this weekend.', where: 'sunset', show: ['logo', 'car'], who: ['nilo'] },
  ] }, { seconds: 13, brand: { name: 'Northlight', logo: 'logo.png' }, briefText: 'Northlight e-bikes for commuters' });
  assert.equal(nl.ok, true, nl.reason);
  assert.equal(nl.shots.at(-1).productProp, 'bike'); assert.deepEqual(nl.shots.at(-1).props, []);
  // the renderer's end-card shot is filtered the same way even when a shot list arrives with props
  const L = endCardLayout('16:9', { logoAspect: 1, productAspect: 0.5 });
  const es = endCardShot({ setting: 'sunset', props: ['car', 'heart'], cast: [{ who: 'nilo', feel: 'proud', at: 'left' }, { who: 'zee', feel: 'happy', at: 'right' }], camera: 'still', label: 'SALE', say: 'x', endCard: true }, '16:9', L);
  assert.deepEqual(es.shot.props, []); assert.equal(es.shot.label, ''); assert.deepEqual(es.droppedProps, ['car', 'heart']);
  for (const c of es.shot.cast) assert.ok(c.who, 'kept cast stays whole');
});

test('end-card frame check: a clean layout shares no pixel between logo, product and caption; a crowded one fails by pixels and by layout', async () => {
  const shot = { setting: 'sunset', props: [], cast: [{ who: 'nilo', feel: 'proud', at: 'left', act: 'cheer' }], camera: 'rise', label: '', say: 'Pack a bottle this weekend.', logo: true, product: true, endCard: true };
  const a = assets(0.43);
  for (const shape of SHAPES) {
    const r = await checkEndCardFrame({ shot, format: shape, assets: a, caption: { words: ['bottle', 'this', 'weekend.'], hot: 2 }, tagline: 'Sun on, worry off' });
    assert.equal(r.ok, true, `${shape}: ${r.problems.join('; ')}`);
    assert.ok(Object.values(r.shared).every(n => n === 0));
    for (const n of ['logo', 'product', 'caption', 'tagline']) assert.ok(r.pixels[n]?.pixels > 100, `${shape}: ${n} was drawn`);
    // every cast member kept stands clear of the logo and product boxes
    for (const c of (await import('../server/media/flat/scene.js')).layoutOf(endCardShot(shot, shape, r.layout).shot, shape).cast) assert.equal(boxesOverlap(castBox(c), r.layout.logo), false);
  }
  // the R5 fault, built on purpose: the product drawn under the logo
  const L = endCardLayout('16:9', { logoAspect: 1, productAspect: 0.43 });
  const bad = { ...L, product: { x: L.logo.x + L.logo.w * 0.3, y: L.logo.y + L.logo.h * 0.55, w: L.logo.w * 0.35, h: L.logo.h * 0.8 } };
  const r = await checkEndCardFrame({ shot, format: '16:9', assets: a, caption: { words: ['bottle'], hot: 0 }, layout: bad });
  assert.equal(r.ok, false);
  assert.ok(r.shared['logo × product'] > 0, 'the pixels overlap');
  assert.ok(r.problems.some(p => /product is under the logo/.test(p)), r.problems.join('|'));
});

test('commercial.js endCardCheck: settled end-card frame per shape from a timeline, written as a PNG', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'endcard-'));
  try {
    const logo = join(dir, 'logo.png'); writeFileSync(logo, pic(400, 400, '#1d3557').toBuffer('image/png'));
    const shots = [{ setting: 'room', props: ['clock'], cast: [{ who: 'zee', feel: 'tired' }], camera: 'still', label: '', say: 'Late invoices again.' },
      { setting: 'sunset', props: [], cast: [{ who: 'zee', feel: 'proud', at: 'left' }], camera: 'rise', label: '', say: 'Ledgerly. Sign up today.', logo: true, endCard: true }];
    const timeline = { spans: [{ from: 0, to: 3 }, { from: 3, to: 6 }], captions: [{ at: 3.2, until: 5, words: ['Sign', 'up', 'today.'], times: [3.2, 3.5, 3.8] }] };
    for (const shape of SHAPES) {
      const r = await endCardCheck({ shots, format: shape, timeline, brand: { logo }, frameOut: join(dir, `${shape.replace(':', 'x')}.png`) });
      assert.equal(r.ok, true, r.problems.join('; ')); assert.equal(r.arrangement, 'logo'); assert.ok(r.frame);
    }
    assert.equal(await endCardCheck({ shots: shots.slice(0, 1), format: '16:9', timeline, brand: { logo } }), null, 'no end card, no check');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
