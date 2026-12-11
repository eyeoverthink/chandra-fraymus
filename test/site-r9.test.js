// Round 9 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r9-site.md), on the R9 audit briefs (scripts/
// site-matrix-briefs.mjs, "r9-…") and ten new scenery briefs (test/fixtures/site-r9-scenery.mjs):
//   A. opt-in generated pictures (siteImages: 'generated', server/media/site-photos.js), here with a fake painter:
//      painted pictures replace the drawn art, a failed one keeps the art with the reason, AVIF + WebP + JPEG with a
//      phone crop, marked illustrative (publishing waits), clinics never ask for people;
//   B1. scenery: tropical and volcanic scenes, Atlas/Toubkal → mountains, no cypress or terracotta outside the
//       Mediterranean, "lagoon" alone is not a Mediterranean coast;
//   B2. distance sort: SG sectors and CH PLZ tables; ties in one postal area are listed by name (an exact code first)
//       and the page says so instead of claiming a precise order;
//   B3. the emergency line is in the page's language on every clinic page; is/ms/id interface strings; sample prices
//       scaled by currency.
// No network, no worker, no model.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import puppeteer from 'puppeteer';
import sharp from 'sharp';
import { buildSite, missingUiStrings, publishProblems, serveStatic, placeholderImages } from '../server/media/site-builder.js';
import { briefToSpec, emergencyLine, samplePrice, UNITS_PER_EUR } from '../server/media/site-spec.js';
import { artSettingFor, artSvg, detectSetting } from '../server/media/site-art.js';
import { applyGeneratedPhotos, photoPrompt, workerPainter } from '../server/media/site-photos.js';
import { nationalLookup } from '../server/media/postal-centroids.js';
import { pickZipTable } from '../server/media/zip-centroids.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';
import { BRIEFS } from '../scripts/site-matrix-briefs.mjs';
import { SCENERY_BRIEFS } from './fixtures/site-r9-scenery.mjs';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-r9-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const read = (dir, p) => readFileSync(join(dir, p), 'utf8');
const pagesIn = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? pagesIn(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : []));
async function build(name, brief = BRIEFS[name], opts = {}) {
  const img = join(ROOT, name, 'img'), out = join(ROOT, name, 'site');
  const { spec, report } = await briefToSpec(brief, { imageDir: img, ...opts });
  const b = await buildSite(JSON.parse(JSON.stringify(spec)), { outDir: out, baseDir: img });
  return { spec, report, build: b, out };
}
const vert = v => (/clinic|health/.test(v) ? 'clinic' : 'hospitality');
// a painter that "paints" flat colours at the asked size; item `failAt` fails
const fakePainter = (failAt = -1, seen = []) => async items => Promise.all(items.map(async (it, i) => {
  seen.push(it);
  if (i === failAt) return { ok: false, error: 'the card was busy (fake)' };
  return { ok: true, buffer: await sharp({ create: { width: it.width, height: it.height, channels: 3, background: { r: 30 + i * 25, g: 110, b: 150 } } }).png().toBuffer(), seed: it.seed, model: 'fake-sdxl', paintedOn: 'fake' };
}));

// ── B1 scenery ───────────────────────────────────────────────────────────────────────────────────────────────────────
const AUDIT_SCENE = { 'r9-myvatn-iceland': ['volcanic'], 'r9-atlas-ecolodge': ['alpine'], 'r9-patagonia-estancia': ['alpine'], 'r9-bali-villas': ['tropical'] };
test('scenery: the R9 hotels and ten new briefs get a scene that fits (≥ 16 of 17), no Mediterranean props outside it', () => {
  const rows = [];
  for (const [name, x] of [...Object.entries(AUDIT_SCENE).map(([k, e]) => [k, { brief: BRIEFS[k], expect: e, noMed: true }]), ...Object.entries(SCENERY_BRIEFS)]) {
    const l = detectSetting(x.brief, vert(x.brief.vertical));
    const cc = x.brief.contact?.address?.country;
    const svg = artSvg({ subject: 'hero', setting: l.setting, season: l.season, seed: 3, country: cc });
    const med = /class="cypress"|class="terracotta"/.test(svg);
    rows.push({ name, ok: x.expect.includes(l.setting) && !(x.noMed && med), got: l.setting, med });
  }
  // the three R9 clinic briefs keep their clinic scenes (they are part of the 17)
  for (const k of ['r9-sg-clinics', 'r9-swiss-physio', 'r9-texas-rural']) rows.push({ name: k, ok: /clinic|desert/.test(detectSetting(BRIEFS[k], 'clinic').setting) });
  const ok = rows.filter(r => r.ok).length;
  assert.ok(ok >= 16, `${ok}/${rows.length}: ${JSON.stringify(rows.filter(r => !r.ok))}`);
  assert.equal(rows.length, 17);
});

test('scenery: tropical, volcanic and shore scenes draw their own props; Atlas is mountains; a lagoon alone is not the Mediterranean', () => {
  const bali = artSvg({ subject: 'hero', setting: 'tropical', seed: 2, country: 'ID' });
  assert.match(bali, /class="coconut-palm"/); assert.match(bali, /class="thatched-villa"/);
  assert.doesNotMatch(bali, /class="cypress"|class="terracotta"/);
  const ice = artSvg({ subject: 'hero', setting: 'volcanic', season: 'winter', seed: 2, country: 'IS' });
  assert.match(ice, /class="volcano"/); assert.match(ice, /class="geothermal-pool"/); assert.match(ice, /class="turf-hotel"/);
  assert.equal(artSettingFor('coastal', 'US'), 'shore'); assert.equal(artSettingFor('coastal', 'IT'), 'coastal'); assert.equal(artSettingFor('coastal', null), 'coastal');
  const cape = artSvg({ subject: 'hero', setting: 'coastal', seed: 2, country: 'US' });
  assert.match(cape, /data-setting="shore"/); assert.doesNotMatch(cape, /class="cypress"|class="terracotta"/);
  assert.match(artSvg({ subject: 'hero', setting: 'coastal', seed: 2, country: 'IT' }), /class="cypress"/, 'the Mediterranean keeps its cypresses');
  assert.equal(detectSetting({ vertical: 'hotel', brand: { name: 'Riad Atlas View', tagline: 'A riad in the medina of Marrakech' }, contact: { address: { city: 'Marrakech', country: 'MA' } } }).setting, 'medina', 'a riad in Marrakech stays a medina');
  assert.notEqual(detectSetting({ vertical: 'hotel', brand: { name: 'Lagoon House' }, description: 'A guesthouse by a quiet lagoon.', contact: { address: { city: 'Somewhere', country: 'IS' } } }).setting, 'coastal');
});

// ── B2 distance sort ─────────────────────────────────────────────────────────────────────────────────────────────────
test('distance tables: Singapore sectors and Swiss PLZ areas; the R9 clinic groups sort with no warning', async () => {
  assert.deepEqual(nationalLookup('SG', '738343'), [1.436, 103.786]);
  assert.deepEqual(nationalLookup('SG', '529510'), [1.353, 103.945]);
  assert.deepEqual(nationalLookup('CH', '6900'), [46, 8.95]);
  assert.equal(nationalLookup('CH', '69000'), null, 'not a Swiss PLZ');
  assert.equal(pickZipTable(true, ['048616', '738343'], { countries: ['SG', 'SG'] }).id, 'sg-postal');
  for (const n of ['r9-sg-clinics', 'r9-swiss-physio']) {
    const r = await build(n);
    assert.ok(!r.build.warnings.some(w => /sort by distance is off/.test(w)), `${n}: ${r.build.warnings.join(' | ')}`);
  }
});

test('in a browser: 738343 lists Woodlands first, 6900 Lugano first, 79845 Presidio first with the honest same-area message', async () => {
  const sg = await build('r9-sg-clinics'), ch = await build('r9-swiss-physio'), tx = await build('r9-texas-rural');
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  const order = async (r, path, zip) => {
    const srv = await serveStatic(r.out);
    try {
      const tab = await browser.newPage(); await tab.goto(srv.origin + path, { waitUntil: 'load' });
      await tab.type('[data-finder-near] input', zip); await tab.click('[data-finder-near] button');
      return await tab.evaluate(() => ({ ids: [...document.querySelectorAll('[data-clinic]')].map(li => li.id), status: document.querySelector('[data-finder-status]').textContent, dist: [...document.querySelectorAll('[data-dist]')].map(x => x.textContent) }));
    } finally { await srv.close(); }
  };
  try {
    // the finder page of a locale: the page under that locale's folder that carries the distance form
    const pathOf = (r, l) => '/' + pagesIn(join(r.out, l)).find(f => /<form[^>]*data-finder-near/.test(readFileSync(f, 'utf8'))).slice(r.out.length + 1).replace(/\\/g, '/').replace(/index\.html$/, '');
    const a = await order(sg, pathOf(sg, 'en'), '738343');
    assert.equal(a.ids[0], 'clinic-woodlands', JSON.stringify(a));
    const b = await order(ch, pathOf(ch, 'de-ch'), '6900');
    assert.equal(b.ids[0], 'clinic-lugano', JSON.stringify(b));
    const c = await order(tx, pathOf(tx, 'en'), '79845');
    assert.equal(c.ids[0], 'clinic-presidio', JSON.stringify(c));
    assert.match(c.status, /same postal area/, 'a ZIP3 tie is named, not presented as a precise order');
    assert.deepEqual(c.ids.slice(1, 3), ['clinic-alpine', 'clinic-marfa'], 'the rest of the area by name');
    assert.equal(c.ids[3], 'clinic-fortstockton');
    assert.ok(!c.dist.some(d => /\b0(\.0)? ?(mi|km)/.test(d)), `no "about 0 mi away": ${c.dist}`);
    const d = await order(tx, pathOf(tx, 'en'), '79735');
    assert.equal(d.ids[0], 'clinic-fortstockton');
    assert.match(d.status, /^Sorted by distance from 79735\..*same postal area/, 'Alpine, Marfa and Presidio still tie behind it, and the page says so');
    const e = await order(sg, pathOf(sg, 'en'), '529510');
    assert.equal(e.ids[0], 'clinic-tampines');
    assert.match(e.status, /^Sorted by distance from 529510\. Distances are approximate\.$/, 'no tie anywhere: the plain message');
  } finally { await browser.close(); }
});

// ── B3 languages, emergency line, prices ─────────────────────────────────────────────────────────────────────────────
test('the emergency line is never English on a non-English clinic page; is, ms and id have interface strings', async () => {
  for (const l of ['is', 'ms', 'id']) assert.deepEqual(missingUiStrings(l), [], l);
  assert.equal(emergencyLine({ en: 'Call {emergency}.' }, 'fi', '112'), 'Hätänumero: 112', 'no phrase: the localized label and the number');
  // round 18 (controller ruling): never a bare number; an unknown language gets the English line marked untranslated
  assert.deepEqual(emergencyLine({ en: 'Call {emergency}.' }, 'xx', '112'), { text: 'Call 112.', needsTranslation: true, from: 'en' }, 'unknown language: the English line, marked [EN] until translated');
  const sg = await build('r9-sg-clinics');
  for (const [dir, want] of [['zh-sg', /如遇紧急情况，请拨打 995。/], ['ms', /Jika ini kecemasan, hubungi 995\./]]) {
    for (const f of pagesIn(join(sg.out, dir))) {
      const html = readFileSync(f, 'utf8'), foot = html.slice(html.indexOf('<footer'));
      assert.match(foot, want, f);
      assert.doesNotMatch(foot, /\[EN\][^<]*(emergency|995)/i, `${f}: an English emergency line`);
    }
  }
  assert.deepEqual(sg.spec.uiNeedsTranslation || [], [], 'zh, en and ms all have interface strings');
  const req = pagesIn(join(sg.out, 'ms')).map(f => readFileSync(f, 'utf8')).find(h => /data-request|<form[^>]*request/.test(h)) || '';
  if (req) assert.doesNotMatch(req, /\[EN\][^<]*995/, 'the request notice carries no English emergency sentence');
  for (const n of ['r9-myvatn-iceland', 'r9-bali-villas', 'r9-atlas-ecolodge', 'r9-patagonia-estancia', 'r9-swiss-physio', 'r9-texas-rural']) {
    const { spec } = await briefToSpec(BRIEFS[n], { imageDir: join(ROOT, `${n}-ui`) });
    assert.deepEqual(spec.uiNeedsTranslation || [], [], `${n}: uiNeedsTranslation`);
  }
});

test('sample prices are scaled by currency: no "Rp 240"', async () => {
  for (const [cur, eur] of Object.entries({ EUR: 240, IDR: 240, ISK: 240, ARS: 480, MAD: 220 })) {
    const v = samplePrice(eur, cur), ref = eur * UNITS_PER_EUR[cur];
    assert.ok(v >= ref * 0.5 && v <= ref * 3, `${cur}: ${v} vs ${ref}`);
  }
  assert.equal(samplePrice(240, 'XYZ'), 240, 'unknown currency: unchanged');
  const { spec } = await briefToSpec(BRIEFS['r9-bali-villas'], { imageDir: join(ROOT, 'bali-price') });
  const rooms = spec.pages.flatMap(p => p.sections || []).filter(s => s.schema === 'rooms').flatMap(s => s.items);
  assert.ok(rooms.length);
  for (const r of rooms) { assert.equal(r.price.currency, 'IDR'); assert.ok(r.price.from >= 1_000_000, `IDR ${r.price.from}`); }
});

// ── A generated pictures ─────────────────────────────────────────────────────────────────────────────────────────────
test('generated pictures: painted ones replace the art (AVIF, WebP, JPEG, phone crop), a failed one keeps the art, all marked illustrative', async () => {
  const seen = [];
  const r = await build('r9-myvatn-iceland', { ...BRIEFS['r9-myvatn-iceland'], siteImages: 'generated' }, { photoPainter: fakePainter(2, seen) });
  const im = r.report.images;
  assert.equal(im.mode, 'generated');
  assert.ok(im.requested >= 5, JSON.stringify(im));
  assert.equal(im.fallback.length, 1, 'the one failed picture is reported'); assert.match(im.fallback[0].reason, /busy/);
  assert.equal(im.generated, im.requested - 1);
  assert.equal(r.build.ok, true);
  const hero = r.spec.pages[0].sections[0].image;
  assert.equal(hero.src, 'hero-photo.jpg'); assert.equal(hero.mobile, 'hero-photo-m.jpg'); assert.equal(hero.art, undefined);
  assert.ok(hero.placeholder.includes('illustrative')); assert.match(hero.generated.prompt, /geothermal|lava/); assert.match(hero.generated.prompt, /Iceland/);
  assert.match(hero.alt.en, /^Illustrative picture \(generated, not a photo of this place\)/);
  assert.ok(seen.every(it => /no people/.test(it.prompt) && /people/.test(it.negative)));
  assert.ok(seen.some(it => it.width === 1344 && it.height === 768) && seen.some(it => it.width === 832 && it.height === 1024), 'a 16:9 hero and a portrait phone crop');
  const gallery = r.spec.pages.flatMap(p => p.sections).find(s => s.type === 'gallery');
  assert.equal(gallery.items.length, 4, 'four gallery pictures in generated mode');
  // the failed picture kept its drawn art
  assert.ok(r.spec.pages.flatMap(p => p.sections).some(s => s.image?.art || (s.items || []).some(i => i.image?.art)));
  const home = read(r.out, 'en/index.html');
  assert.match(home, /<picture><source media="\(max-width: 47\.99rem\)" type="image\/avif"/);
  assert.match(home, /<img class="hero__img" src="[^"]+\.jpg" width="1344" height="768"/);
  assert.match(home, /<link rel="preload" as="image" type="image\/avif" media="\(max-width: 47\.99rem\)"/);
  const exp = pagesIn(join(r.out, 'en')).map(f => readFileSync(f, 'utf8')).find(h => /class="gallery"/.test(h));
  assert.ok(/class="gallery"[\s\S]*loading="lazy"/.test(exp), 'gallery pictures load lazily');
  assert.ok(readdirSync(join(r.out, 'assets', 'img')).some(f => f.endsWith('.avif')));
  assert.ok(publishProblems(r.spec).some(p => /illustrative generated photo/.test(p)), 'publishing waits for a real photo or a confirmation');
  assert.ok(placeholderImages(r.spec).placeholders >= im.generated, 'generated pictures count as placeholder pictures');
});

test('generated pictures for clinics: rooms and exteriors only, never people; no painter → the art stays and the build passes', async () => {
  const seen = [];
  const r = await build('r9-sg-clinics', { ...BRIEFS['r9-sg-clinics'], siteImages: 'generated' }, { photoPainter: fakePainter(-1, seen) });
  assert.ok(r.report.images.generated >= 2);
  assert.ok(seen.every(it => /no people/.test(it.prompt) && !/doctor|nurse|staff|patient/.test(it.prompt.replace(/no people/, ''))), seen.map(x => x.prompt).join(' | '));
  assert.ok(seen.every(it => /doctor|nurse|patient|staff/.test(it.negative)));
  const providers = r.spec.pages.flatMap(p => p.sections).find(s => s.type === 'providers');
  assert.ok(providers.items.every(v => !v.image?.generated), 'clinician portraits stay abstract initials');
  // painter throws / worker unavailable: every picture keeps its art, the build still passes
  const down = await build('r9-swiss-physio', { ...BRIEFS['r9-swiss-physio'], siteImages: 'generated' }, { photoPainter: async () => { throw new Error('worker unreachable'); } });
  assert.equal(down.report.images.generated, 0); assert.ok(down.report.images.fallback.length >= 1); assert.equal(down.build.ok, true);
  assert.ok(down.spec.pages[0].sections[0].image.art);
});

test('workerPainter: no worker → every item fails with the reason; a locked card is waited for, then given up (bounded)', async () => {
  const items = [{ prompt: 'x', width: 1024, height: 1024 }];
  const none = await workerPainter({ pick: async () => ({ worker: null, why: 'no workers are configured' }) })(items);
  assert.deepEqual(none, [{ ok: false, error: 'no workers are configured' }]);
  let t = 0, polls = 0;
  const locked = await workerPainter({ waitMs: 60_000, pollMs: 10_000, clock: () => t, sleep: async ms => { t += ms; }, pick: async () => { polls++; return { worker: { name: 'home', gpuLock: { held: true, mine: false, holder: 'looks job' } } }; } })(items);
  assert.match(locked[0].error, /locked by looks job/);
  assert.ok(polls >= 5 && polls <= 7, `polled ${polls} times within 60 s`);
  const ran = await workerPainter({ pick: async () => ({ worker: { name: 'home', gpuLock: { held: false } } }), run: async (w, job) => ({ receipt: { detail: { items: job.spec.items.map((_, i) => ({ ok: true, file: `still-0${i}.png`, seed: 7 })) } }, outputs: [{ name: 'still-00.png', path: '/x/still-00.png' }] }), outDir: join(ROOT, 'wp') })(items);
  assert.deepEqual(ran, [{ ok: true, file: '/x/still-00.png', seed: 7, model: 'sdxl', paintedOn: 'home', seconds: undefined }]);
  assert.match(photoPrompt({ subject: 'hero', setting: 'tropical', country: 'ID', city: 'Ubud' }).prompt, /rice terraces.*near Ubud, Indonesia/);
  assert.doesNotMatch(photoPrompt({ subject: 'hero', setting: 'tropical', country: 'JM' }).prompt, /rice/);
  const q = await applyGeneratedPhotos([], { imageDir: join(ROOT, 'none'), painter: async () => [] });
  assert.equal(q.generated, 0);
  assert.ok(!existsSync(join(ROOT, 'none')));
});
