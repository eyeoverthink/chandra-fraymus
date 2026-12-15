// Round 10, fix S5 (websites): generated pictures beyond the hero and gallery (room cards, clinic cards, the about
// section), a priority and a per-build cap, and an offline "Find us" location card.
// Items under test: server/media/site-photos.js (planPhotos, cap), site-spec.js (queue priorities), site-map.js, and the
// location section of site-builder.js. No network, no worker, no model (a fake painter; a fetch spy proves the build asks nobody).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import { buildSite, publishProblems, placeholderImages } from '../server/media/site-builder.js';
import { briefToSpec } from '../server/media/site-spec.js';
import { planPhotos, photoPrompt, PHOTO_CAP } from '../server/media/site-photos.js';
import { locationCardSvg, coordsLabel, mapLinks, offlineMapArt, validGeo } from '../server/media/site-map.js';
import { BRIEFS } from '../scripts/site-matrix-briefs.mjs';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-r10-s5-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const pagesIn = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? pagesIn(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : []));
const sections = spec => spec.pages.flatMap(p => p.sections);
async function build(name, brief, opts = {}) {
  const img = join(ROOT, name, 'img'), out = join(ROOT, name, 'site');
  const { spec, report } = await briefToSpec(brief, { imageDir: img, ...opts });
  const b = await buildSite(JSON.parse(JSON.stringify(spec)), { outDir: out, baseDir: img });
  return { spec, report, build: b, out };
}
const fakePainter = (seen = []) => async items => Promise.all(items.map(async (it, i) => {
  seen.push(it);
  return { ok: true, buffer: await sharp({ create: { width: it.width, height: it.height, channels: 3, background: { r: 30 + i * 20, g: 110, b: 150 } } }).png().toBuffer(), seed: it.seed, model: 'fake-sdxl', paintedOn: 'fake' };
}));
const generatedImages = spec => {
  const out = [];
  const walk = (v, path) => { if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`)); else if (v && typeof v === 'object') { if (v.generated && v.src) out.push({ path, im: v }); for (const [k, x] of Object.entries(v)) if (k !== 'generated') walk(x, `${path}.${k}`); } };
  walk(spec.pages, 'pages');
  return out;
};

const HOTEL = { ...BRIEFS['r9-bali-villas'], properties: undefined, brand: { name: 'Rumah Sawah Villas', tagline: 'Villas among Bali rice terraces.' }, siteImages: 'generated', contact: { phone: '+62 361 000 000', geo: { lat: -8.4337, lng: 115.2788 }, address: { street: 'Jl. Raya Tegallalang 8', city: 'Ubud', postalCode: '80571', country: 'ID' } },
  rooms: [{ type: 'suite', price: { from: 2800000 } }, { type: 'courtyard', price: { from: 1800000 } }, { type: 'classic', price: { from: 1200000 } }], locales: ['en'] };

test('planPhotos: best slots first, a hero counts its phone crop, the rest keep their art and are listed', () => {
  const q = [{ name: 'location', priority: 5 }, { name: 'hero', priority: 0, mobile: true }, { name: 'room-1', priority: 1 }, { name: 'room-2', priority: 1 }, { name: 'about', priority: 2 }, { name: 'dining', priority: 3 }, { name: 'view', priority: 3 }, { name: 'room-3', priority: 4 }, { name: 'landscape', priority: 4 }];
  const p = planPhotos(q);
  assert.equal(PHOTO_CAP, 8);
  assert.equal(p.items, 8);
  assert.deepEqual(p.queue.map(x => x.name), ['hero', 'room-1', 'room-2', 'about', 'dining', 'view', 'room-3'], 'queue order kept');
  assert.deepEqual(p.skipped.map(x => x.image).sort(), ['landscape', 'location']);
  assert.match(p.skipped[0].reason, /cap of 8/);
  assert.equal(planPhotos(q, 20).skipped.length, 0, 'a brief that asks for more gets more');
});

test('hotel: room cards and the about section are painted, not only the hero and gallery; cap 8 holds; the rest keep their art', async () => {
  const seen = [];
  const r = await build('hotel', HOTEL, { photoPainter: fakePainter(seen) });
  const im = r.report.images;
  assert.equal(r.build.ok, true);
  assert.ok(seen.length <= 8, `at most 8 pictures per build, painter saw ${seen.length}`);
  assert.equal(seen.length, 8);
  const gen = generatedImages(r.spec).map(x => x.path);
  assert.ok(gen.some(p => /rooms|cards/.test(p) || /items\[\d\]\.image/.test(p) && /sections\[1\]/.test(p)), `a room card is generated: ${gen.join(' | ')}`);
  const cards = sections(r.spec).find(s => s.type === 'cards' && s.schema === 'rooms');
  assert.ok(cards.items[0].image.generated && cards.items[1].image.generated, 'the first two room cards are painted');
  assert.ok(cards.items[2].image.art && !cards.items[2].image.generated, 'the third room keeps its drawn art (over the cap)');
  const intro = sections(r.spec).find(s => s.type === 'intro' && s.image);
  assert.ok(intro?.image.generated, 'the about (intro) section is painted');
  assert.ok(r.spec.pages[0].sections[0].image.generated && r.spec.pages[0].sections[0].image.mobile, 'hero with its phone crop');
  assert.ok(im.skipped.length >= 1 && im.skipped.every(s => /cap of 8/.test(s.reason)), JSON.stringify(im.skipped));
  assert.equal(im.cap, 8); assert.equal(im.generated, im.requested);
  assert.ok(seen.every(it => /no people/.test(it.prompt) && /people/.test(it.negative)), 'never people');
  assert.ok(seen.some(it => /empty.*(suite|bedroom)/.test(it.prompt)), 'room prompts are rooms');
  // the brief asks for more: nothing is skipped
  const more = []; const r2 = await build('hotel-more', { ...HOTEL, maxSitePhotos: 20 }, { photoPainter: fakePainter(more) });
  assert.ok(more.length > 8 && r2.report.images.skipped.length === 0, `${more.length} pictures with maxSitePhotos 20`);
});

test('publishing stays blocked while any generated picture (room, about, hero) is unconfirmed; art mode is unchanged', async () => {
  const r = await build('hotel-pub', HOTEL, { photoPainter: fakePainter() });
  const probs = publishProblems(JSON.parse(JSON.stringify(r.spec)));
  assert.ok(probs.some(p => /illustrative generated photo/.test(p)));
  const gen = generatedImages(r.spec);
  assert.ok(gen.length >= 6, `${gen.length} generated pictures`);
  assert.ok(gen.every(g => g.im.placeholder.includes('illustrative')));
  assert.ok(gen.every(g => /^Illustrative picture/.test(typeof g.im.alt === 'object' ? g.im.alt.en : g.im.alt)), 'every alt says illustrative');
  assert.ok(placeholderImages(r.spec).placeholders >= gen.length);
  // confirming only the hero leaves the others blocking
  const spec = JSON.parse(JSON.stringify(r.spec));
  spec.pages[0].sections[0].image.placeholder = spec.pages[0].sections[0].image.placeholder.filter(x => x !== 'illustrative');
  assert.ok(publishProblems(spec).some(p => /illustrative generated photo/.test(p)), 'room and about pictures still block publishing');
  // art mode: no image on the intro, no generated field anywhere, the cap and skip list absent
  const art = await build('hotel-art', { ...HOTEL, siteImages: undefined }, {});
  assert.equal(generatedImages(art.spec).length, 0);
  assert.ok(!sections(art.spec).some(s => s.type === 'intro' && s.image), 'no extra pictures without generation');
  assert.equal(art.report.images.mode, 'art');
});

test('clinic: clinic cards and the about section are painted (rooms and exteriors, never people); providers stay initials', async () => {
  const seen = [];
  const r = await build('clinic', { ...BRIEFS['r9-sg-clinics'], siteImages: 'generated', locales: ['en'] }, { photoPainter: fakePainter(seen) });
  assert.ok(seen.length <= 8);
  const finder = sections(r.spec).find(s => s.type === 'clinicFinder');
  assert.ok(finder.items.every(c => c.image.generated), 'every clinic card is painted');
  const intro = sections(r.spec).find(s => s.type === 'intro' && s.image);
  assert.ok(intro?.image.generated, 'about section painted');
  assert.ok(sections(r.spec).find(s => s.type === 'providers').items.every(v => !v.image?.generated));
  assert.ok(seen.every(it => /no people/.test(it.prompt) && /doctor|nurse|patient|staff/.test(it.negative)));
  assert.match(photoPrompt({ subject: 'about', vertical: 'clinic' }).prompt, /empty calm clinic waiting area/);
  assert.ok(publishProblems(JSON.parse(JSON.stringify(r.spec))).some(p => /illustrative generated photo/.test(p)));
});

// ── the map card ─────────────────────────────────────────────────────────────────────────────────────────────────
const EXTERNAL = /(?:\bsrc|srcset|poster|\bdata|\baction)\s*=\s*"https?:|<link\b[^>]*\brel="(?:stylesheet|preload|prefetch|icon|modulepreload|preconnect|dns-prefetch)"[^>]*\bhref="https?:|<iframe|<object|<embed|@import|url\(\s*['"]?https?:/i;

test('Find us: a location card is drawn from the coordinates with no external request (build or page), CSP unchanged', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (...a) => { calls.push(String(a[0])); return Promise.reject(new Error('no network in this test')); };
  let r;
  try { r = await build('map', { ...HOTEL, siteImages: undefined }); } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(calls, [], 'the build made no request');
  assert.equal(r.report.map.mode, 'card'); assert.equal(r.report.map.geo, true);
  const pages = pagesIn(r.out).map(f => [f, readFileSync(f, 'utf8')]);
  const withLoc = pages.filter(([, h]) => /class="wrap loc"/.test(h));
  assert.ok(withLoc.length >= 2, 'the home strip and the contact page both have Find us');
  for (const [f, h] of withLoc) {
    assert.match(h, /<figure class="map"><svg class="map-svg"[^>]*role="img"[^>]*aria-labelledby="map-[a-z0-9]+"><title id="map-[a-z0-9]+">Address: Rumah Sawah Villas, Jl\. Raya Tegallalang 8/, f);
    assert.match(h, /<figcaption>8\.4337° S, 115\.2788° E<\/figcaption>/, 'the coordinates are the caption');
    assert.match(h, /<path class="m-pin"/);
    assert.match(h, /href="https:\/\/www\.openstreetmap\.org\/\?mlat=-8\.4337&amp;mlon=115\.2788#map=16\/-8\.4337\/115\.2788" rel="noopener"/, 'the link out is a click, not a load');
    assert.doesNotMatch(h, EXTERNAL, `${f}: nothing external loads with the page`);
  }
  const headers = readFileSync(join(r.out, '_headers'), 'utf8');
  assert.match(headers, /img-src 'self' data:/); assert.doesNotMatch(headers, /frame-src|openstreetmap|google/);
  assert.doesNotMatch(headers, /img-src[^;\n]*https?:/);
  // deterministic: the same input draws the same bytes
  assert.equal(locationCardSvg({ geo: { lat: 1, lng: 2 }, title: 'a', seed: 's' }), locationCardSvg({ geo: { lat: 1, lng: 2 }, title: 'a', seed: 's' }));
});

test('Find us without coordinates: still a card with the address and an OpenStreetMap search link, nothing empty', async () => {
  const r = await build('map-nogeo', { ...HOTEL, siteImages: undefined, contact: { ...HOTEL.contact, geo: undefined } });
  assert.equal(r.report.map.geo, false);
  const h = pagesIn(r.out).map(f => readFileSync(f, 'utf8')).find(x => /class="wrap loc"/.test(x));
  assert.match(h, /<figure class="map"><svg/); assert.doesNotMatch(h, /<figcaption>[\d.]+°/);
  assert.match(h, /href="https:\/\/www\.openstreetmap\.org\/search\?query=/);
  assert.doesNotMatch(h, /google\.com\/maps/); assert.doesNotMatch(h, EXTERNAL);
});

test('map helpers: coordinates validated and formatted per locale, links built from them', () => {
  assert.equal(validGeo({ lat: 91, lng: 0 }), null); assert.equal(validGeo({ lat: 'x', lng: 0 }), null); assert.deepEqual(validGeo({ lat: '47.3', lng: '8.5' }), { lat: 47.3, lng: 8.5 });
  assert.equal(coordsLabel({ lat: 47.3769, lng: 8.5417 }, 'en'), '47.3769° N, 8.5417° E');
  assert.equal(coordsLabel({ lat: 47.3769, lng: 8.5417 }, 'de'), '47,3769° N, 8,5417° E');
  assert.equal(coordsLabel(null), '');
  assert.equal(mapLinks({}).open, null);
});

test('offline map: an archive on this network draws roads and water at build time; no archive, an error or a timeout leaves the card', async () => {
  // no archive covers the point
  const none = await offlineMapArt({ lat: -8.43, lng: 115.27 }, { list: [{ name: 'gb', url: 'http://x/gb', bounds: { west: -8, south: 50, east: 2, north: 61 }, minZoom: 0, maxZoom: 15 }] });
  assert.equal(none.art, null); assert.match(none.why, /no offline map archive covers/);
  // an archive covers it but has no tiles
  const empty = await offlineMapArt({ lat: 55.9, lng: -3.2 }, { list: [{ name: 'gb', url: 'http://x/gb', bounds: { west: -8, south: 50, east: 2, north: 61 }, minZoom: 0, maxZoom: 15 }], tile: async () => null });
  assert.equal(empty.art, null);
  // the source throws: never throws out
  const bad = await offlineMapArt({ lat: 55.9, lng: -3.2 }, { list: [{ name: 'gb', url: 'http://x/gb', bounds: { west: -8, south: 50, east: 2, north: 61 }, minZoom: 0, maxZoom: 15 }], tile: async () => { throw new Error('down'); } });
  assert.equal(bad.art, null);
  assert.equal((await offlineMapArt(null)).why, 'no coordinates');
  // timeout
  const slow = await offlineMapArt({ lat: 55.9, lng: -3.2 }, { timeoutMs: 20, list: [{ name: 'gb', url: 'http://x/gb', bounds: { west: -8, south: 50, east: 2, north: 61 }, minZoom: 0, maxZoom: 15 }], tile: () => new Promise(() => {}) });
  assert.match(slow.why, /timed out/);
  // a map source that answers: its art is drawn into every Find us card, and the report says so
  const art = { water: ['M0,0L100,0L100,100z'], parks: [], buildings: [], roads: { major: ['M0,240L640,240'], minor: ['M320,0L320,480'], path: [] } };
  const r = await build('map-offline', { ...HOTEL, siteImages: undefined, siteMap: 'offline' }, { mapSource: async () => ({ art, source: 'test.pmtiles', tiles: 9 }) });
  assert.deepEqual(r.report.map, { mode: 'offline', geo: true, source: 'test.pmtiles', tiles: 9 });
  const h = pagesIn(r.out).map(f => readFileSync(f, 'utf8')).find(x => /class="wrap loc"/.test(x));
  assert.match(h, /<path class="m-road m-road--major" d="M0,240L640,240"\/>/); assert.match(h, /class="m-water"/); assert.doesNotMatch(h, /class="m-ring"/);
  assert.doesNotMatch(h, EXTERNAL);
  // a failing source: the card, the build passes
  const f = await build('map-offline-fail', { ...HOTEL, siteImages: undefined, siteMap: 'offline' }, { mapSource: async () => { throw new Error('tailnet down'); } });
  assert.equal(f.report.map.mode, 'card'); assert.match(f.report.map.why, /tailnet down/); assert.equal(f.build.ok, true);
});
