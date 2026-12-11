// Site builder, round-3 fixes: strict per-locale copy and alt text, locale date hints, a header that collapses instead
// of wrapping, 24 px targets, machine translations marked needsReview, a hotel group's property picker, and the clinic
// finder's sort by distance from a ZIP code (bundled centroid table, no geocoding service).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { buildSite, collapseWidth, dateFormatHint, headerWidth, localeProblems, serveStatic, SiteBuildError } from '../server/media/site-builder.js';
import { briefToSpec } from '../server/media/site-spec.js';
import { ZIP_TABLES, pickZipTable } from '../server/media/zip-centroids.js';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-h5-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const IMG = join(ROOT, 'img');
const clone = o => JSON.parse(JSON.stringify(o));
const fails = async (spec, re, opts = {}) => {
  await assert.rejects(buildSite(spec, { outDir: join(ROOT, 'bad-' + Math.random().toString(36).slice(2)), baseDir: IMG, ...opts }), e => e instanceof SiteBuildError && e.problems.some(p => re.test(p)), String(re));
};

const hotelBrief = {
  vertical: 'hospitality', brand: { name: 'Aurelia' }, locales: ['en', 'fr', 'es'], baseUrl: 'https://www.aurelia.example', bookingUrl: 'https://reservations.aurelia.example/availability',
  contact: { phone: '+39 089 000 1200', email: 'stay@aurelia.example', address: { street: 'Via del Mare 12', city: 'Positano', postalCode: '84017', country: 'IT' } },
  properties: [{ id: 'positano', name: 'Aurelia Positano', city: 'Positano', country: 'IT', bookingCode: 'AUR-POS' }, { id: 'lisboa', name: 'Aurelia Lisboa', city: 'Lisboa', country: 'PT', bookingCode: 'AUR-LIS' }],
  rooms: [{ property: 'positano', type: 'suite', price: { from: 890 } }, { property: 'lisboa', type: 'garden', price: { from: 260 } }],
};
const clinicBrief = {
  vertical: 'clinic', brand: { name: 'Meridian Health' }, locales: ['en', 'es'], baseUrl: 'https://www.meridian.example', requestUrl: 'https://intake.meridian.example/request',
  contact: { phone: '+1 602 555 0140', address: { street: '400 N Central Ave', city: 'Phoenix', region: 'AZ', postalCode: '85004', country: 'US' } },
  clinics: [
    { id: 'downtown', name: 'Downtown', street: '400 N Central Ave', city: 'Phoenix', region: 'AZ', postalCode: '85004', services: ['family'] },
    { id: 'tempe', name: 'Tempe', street: '1010 W Southern Ave', city: 'Tempe', region: 'AZ', postalCode: '85282', services: ['pediatrics'] },
    { id: 'north', name: 'North', street: '6501 N 19th Ave', city: 'Phoenix', region: 'AZ', postalCode: '85015', services: ['family'] }],
  providers: [{ id: 'dr-a', name: 'Dr. Ana Ruiz', specialty: 'family', languages: ['en', 'es'], clinic: 'downtown' }],
};
const hotel = (await briefToSpec(hotelBrief, { imageDir: IMG })).spec;
const clinic = (await briefToSpec(clinicBrief, { imageDir: IMG })).spec;
const HOUT = join(ROOT, 'hotel'), COUT = join(ROOT, 'clinic');
const hReport = await buildSite(clone(hotel), { outDir: HOUT, baseDir: IMG });
const cReport = await buildSite(clone(clinic), { outDir: COUT, baseDir: IMG });
const read = (dir, p) => readFileSync(join(dir, p), 'utf8');
const ld = html => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));

test('missing copy or alt text in any locale fails the build (no English fallback)', async () => {
  const noFrDesc = clone(hotel); delete noFrDesc.pages[1].description.fr;
  await fails(noFrDesc, /pages\[1\]\.description: no text for "fr"/);
  const noEsAlt = clone(hotel); delete noEsAlt.pages[0].sections[0].image.alt.es;
  await fails(noEsAlt, /has no alt text for "es"/);
  const oneAlt = clone(hotel); oneAlt.pages[0].sections[0].image.alt = 'A terrace';
  await fails(oneAlt, /one alt text for 3 languages/);
  const noEsCard = clone(hotel); const rooms = noEsCard.pages.find(p => p.id === 'rooms').sections[1]; rooms.items[0].text.es = '  ';
  await fails(noEsCard, /items\[0\]\.text: no text for "es"/);
  const noFaq = clone(hotel); noFaq.pages.find(p => p.id === 'contact').sections.find(s => s.type === 'faq').items[1].a = { en: 'Yes.' };
  await fails(noFaq, /\.a: no text for "fr"/);
  const plainDesc = clone(clinic); plainDesc.pages[1].description = 'Our clinics';
  await fails(plainDesc, /description: one plain string on a 2-language site/);
  // a name stays a plain string in every language (brand, provider and property names are not translated)
  assert.equal(localeProblems({ locales: [{ code: 'en' }, { code: 'fr' }], pages: [{ id: 'x', title: 'Aurelia', sections: [] }] }).problems.length, 0);
});

test('date hints follow the locale: es dd/mm/aaaa, fr jj/mm/aaaa, en-US mm/dd/yyyy, en-GB dd/mm/yyyy', () => {
  assert.equal(dateFormatHint('es-ES'), 'dd/mm/aaaa'); assert.equal(dateFormatHint('fr-FR'), 'jj/mm/aaaa');
  assert.equal(dateFormatHint('en-US'), 'mm/dd/yyyy'); assert.equal(dateFormatHint('en-GB'), 'dd/mm/yyyy');
  assert.match(read(HOUT, 'es/reservar/index.html'), /<p class="hint" id="bk-booking-hint"[^>]*>Formato: dd\/mm\/aaaa<\/p>/);
  assert.match(read(HOUT, 'fr/reserver/index.html'), />Format : jj\/mm\/aaaa<\/p>/);
  assert.match(read(HOUT, 'en/book/index.html'), />Format: dd\/mm\/yyyy<\/p>/);   // en → en_GB by default
  // the clinic is in the US: en-US and es-US
  assert.match(read(COUT, 'en/request-an-appointment/index.html'), /id="rq-request-preferredDate-hint">Format: mm\/dd\/yyyy<\/p>/);
  assert.match(read(COUT, 'es/pedir-una-cita/index.html'), /id="rq-request-preferredDate-hint">Formato: dd\/mm\/aaaa<\/p>/);
  for (const h of [read(HOUT, 'es/reservar/index.html'), read(HOUT, 'fr/reserver/index.html')]) assert.ok(!/year-month-day|año-mes-día|année-mois-jour/.test(h));
});

test('header: one row above a measured width, a disclosure menu below it; compact language codes; no wrap at 1440', () => {
  assert.equal(hReport.header.alwaysMenu, false);
  assert.ok(hReport.header.collapseBelowPx >= 1024 && hReport.header.collapseBelowPx < 1440, JSON.stringify(hReport.header));
  const h = read(HOUT, 'en/index.html');
  assert.match(h, new RegExp(`<header class="site-header" data-collapse-at="${hReport.header.collapseBelowPx}">`));
  assert.match(h, /<button class="nav-toggle" type="button" data-nav-toggle aria-controls="site-nav" aria-expanded="false">Menu<\/button>/);
  assert.match(h, new RegExp(`@media \\(max-width:${hReport.header.collapseBelowPx - 0.02}px\\)\\{\\.js \\.bar\\{flex-wrap:wrap\\}`));
  assert.match(h, /\.js \.site-header\.nav-compact \.nav-toggle\{display:inline-flex\}/);   // the browser's own measurement can collapse it early
  assert.match(h, /\.bar\{[^}]*flex-wrap:nowrap/);
  assert.match(h, /<a href="\.\.\/fr\/" hreflang="fr" lang="fr">FR<span class="sr"> Français<\/span><\/a>/);
  const js = read(HOUT, 'assets/site.js');
  assert.match(js, /data-collapse-at/); assert.match(js, /bar\.scrollWidth>bar\.clientWidth\+1/); assert.match(js, /e\.key==='Escape'/);
  // the estimate: a long row never fits → always a menu; a short one collapses below 1024 at the latest
  assert.equal(collapseWidth(headerWidth({ brand: 'A VERY LONG BRAND NAME INDEED', nav: Array(9).fill('NAVIGATION'), cta: 'BOOK A STAY' })), null);
  assert.ok(collapseWidth(headerWidth({ brand: 'AURELIA', nav: ['ROOMS'] })) < 1024);
});

test('links are at least 24 px tall themselves (no spacing exception): tel, clinic and footer links', () => {
  const h = read(COUT, 'en/our-clinicians/index.html');
  assert.match(h, /\.link,\.crumbs a,\.facts dd a,\.stats dd a,\.site-footer a,\.notice a,\.langs a\{display:inline-flex;align-items:center;min-height:max\(24px,1\.5rem\);min-width:24px\}/);
});

test('machine translations: needsReview cells build and are counted; strictTranslations refuses them', async () => {
  const s = clone(hotel);
  s.pages[0].sections[1].body.fr = { text: 'Chaque hôtel est petit.', needsReview: true };
  const out = join(ROOT, 'review');
  const r = await buildSite(s, { outDir: out, baseDir: IMG });
  assert.equal(r.translations.needsReview, 1); assert.deepEqual(r.translations.paths, ['pages[0].sections[1].body.fr']);
  assert.ok(r.warnings.some(w => /1 machine-translated string/.test(w)));
  assert.match(read(out, 'fr/index.html'), /<p>Chaque hôtel est petit\.<\/p>/);
  await fails(clone(s), /pages\[0\]\.sections\[1\]\.body\.fr: machine translation not reviewed yet/, { strictTranslations: true });
  await fails({ ...clone(s), strictTranslations: true }, /not reviewed yet/);
});

test('hotel group: a required property picker in the booking form, rooms grouped by property, Hotel JSON-LD per property', () => {
  const h = read(HOUT, 'en/book/index.html');
  assert.match(h, /<form class="bform" data-booking [^>]*data-err-property="Please choose a hotel\.">/);
  assert.match(h, /<label for="bk-booking-pr">Hotel<\/label><select id="bk-booking-pr" name="hotel" required data-property data-prefill="property"><option value="">Choose a hotel<\/option><option value="AUR-POS">Aurelia Positano — Positano<\/option><option value="AUR-LIS">Aurelia Lisboa — Lisboa<\/option><\/select>/);
  assert.match(h, /<optgroup label="Aurelia Positano"><option value="[^"]+">Sea-view suite<\/option><\/optgroup><optgroup label="Aurelia Lisboa">/);
  assert.match(read(HOUT, 'fr/reserver/index.html'), /<option value="">Choisissez un hôtel<\/option>/);
  const home = read(HOUT, 'en/index.html');
  assert.match(home, /<li class="card" id="property-positano">[\s\S]*?href="book\/\?property=AUR-POS#booking">Book this hotel<span class="sr"> \(Aurelia Positano\)<\/span><\/a>/);
  const hotels = ld(home).filter(x => x['@type'] === 'Hotel');
  assert.equal(hotels.length, 2);
  assert.deepEqual(hotels[0].parentOrganization, { '@id': 'https://www.aurelia.example/#org' });
  assert.equal(hotels[1].address.addressCountry, 'PT');
  assert.ok(ld(home).some(x => x['@type'] === 'Organization' && x['@id'] === 'https://www.aurelia.example/#org'));
  assert.match(read(HOUT, 'assets/site.js'), /if\(pr&&!pr\.value\)\{bad=pr;t=f\.getAttribute\('data-err-property'\)\}/);
  assert.match(read(HOUT, 'assets/site.js'), /d\.querySelectorAll\('form select\[data-prefill\]'\)/);
});

test('property ids are unique and a room names an existing property', async () => {
  const s = clone(hotel); s.pages.find(p => p.id === 'rooms').sections[1].items[0].property = 'roma';
  await fails(s, /names property "roma", which is not in any properties section/);
});

test('clinic finder: ZIP sort from a bundled centroid table, clinics carry coordinates, codes outside the table are refused', async () => {
  const h = read(COUT, 'en/find-a-clinic/index.html');
  assert.match(h, /<form class="finder-controls" data-finder-near hidden role="search" aria-label="Sort by distance" data-zips="\{[^"]*&quot;85003&quot;:\[33\.451,-112\.078\]/);
  assert.match(h, /data-unit="mi"/);
  assert.match(h, /<label for="cf-clinics-zip">ZIP or postal code<\/label><input id="cf-clinics-zip" name="zip" type="text" inputmode="numeric" autocomplete="postal-code"/);
  assert.match(h, /id="clinic-downtown" data-clinic data-city="phoenix" data-services="family-medicine" data-lat="33\.452" data-lng="-112\.069"/);
  assert.match(read(COUT, 'es/buscar-clinica/index.html'), /data-sorted="Ordenadas por distancia desde \{zip\}\. Las distancias son aproximadas\."/);
  assert.equal(pickZipTable(true, ['85004', '85282']).id, 'us-az-phoenix');
  assert.ok(Object.keys(ZIP_TABLES['us-az-phoenix'].zips).length >= 40);
  const away = clone(clinic); away.pages.find(p => p.id === 'clinics').sections[1].items[2].address.postalCode = '10001';
  // round 6: a clinic elsewhere in the US is sorted with the ZIP3 area table (no warning)
  const autoUs = await buildSite(clone(away), { outDir: join(ROOT, 'zip-auto-us'), baseDir: IMG });
  assert.ok(!autoUs.warnings.some(w => /sort by distance is off/.test(w)), autoUs.warnings.join('\n'));
  assert.match(read(join(ROOT, 'zip-auto-us'), 'en/find-a-clinic/index.html'), /id="clinic-north"[^>]*data-lat="40\.78" data-lng="-73\.97"/);
  // automatic table (nearby: true): a clinic no table covers is listed after the others, marked "distance unknown" (round 18
  // controller ruling: it no longer turns distance sort off for the whole network); an explicit table refuses
  const abroad = clone(clinic); abroad.pages.find(p => p.id === 'clinics').sections[1].items[2].address.postalCode = '1100-053';
  const auto = await buildSite(abroad, { outDir: join(ROOT, 'zip-auto'), baseDir: IMG });
  assert.ok(!auto.warnings.some(w => /sort by distance is off/.test(w)), auto.warnings.join('\n'));
  assert.ok(auto.warnings.some(w => /sort by distance covers 2 of 3 clinics; north \(1100-053\) is listed after the others, marked "distance unknown"/.test(w)), auto.warnings.join('\n'));
  assert.doesNotMatch(read(join(ROOT, 'zip-auto'), 'en/find-a-clinic/index.html').match(/<li class="clinic" id="clinic-north"[^>]*>/)[0], /data-lat/);
  away.pages.find(p => p.id === 'clinics').sections[1].nearby = { table: 'us-az-phoenix' };
  await fails(away, /postal code "10001" is not in us-az-phoenix; give the clinic geo/);
  const okGeo = clone(away); okGeo.pages.find(p => p.id === 'clinics').sections[1].items[2].geo = { lat: 40.75, lng: -73.99 };
  await buildSite(okGeo, { outDir: join(ROOT, 'geo'), baseDir: IMG });
  const badTable = clone(clinic); badTable.pages.find(p => p.id === 'clinics').sections[1].nearby = { table: 'nowhere' };
  await fails(badTable, /nearby\.table "nowhere" is not a bundled postal-code table/);
});

test('in a browser: the header stays one row at 1440 px and collapses at 390 px; the ZIP sort reorders clinics by distance', async () => {
  const puppeteer = (await import('puppeteer')).default;
  const { chromiumSandboxArgs } = await import('../server/browser/sandbox-flags.js');
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  const hs = await serveStatic(HOUT), cs = await serveStatic(COUT);
  try {
    const tab = await browser.newPage();
    for (const lang of ['en', 'fr', 'es']) {
      await tab.setViewport({ width: 1440, height: 900 });
      await tab.goto(`${hs.origin}/${lang}/`, { waitUntil: 'networkidle0' });
      const wide = await tab.evaluate(() => ({ h: document.querySelector('.site-header').getBoundingClientRect().height, toggle: getComputedStyle(document.querySelector('.nav-toggle')).display, compact: document.querySelector('.site-header').classList.contains('nav-compact') }));
      assert.ok(wide.h <= 80, `${lang} header at 1440 is ${wide.h}px tall`); assert.equal(wide.toggle, 'none'); assert.equal(wide.compact, false);
    }
    await tab.setViewport({ width: 390, height: 844 });
    await tab.goto(`${hs.origin}/en/`, { waitUntil: 'networkidle0' });
    assert.notEqual(await tab.evaluate(() => getComputedStyle(document.querySelector('.nav-toggle')).display), 'none');   // a flex item: inline-flex computes to flex
    assert.equal(await tab.evaluate(() => getComputedStyle(document.getElementById('site-nav')).display), 'none');
    await tab.click('[data-nav-toggle]');
    assert.equal(await tab.evaluate(() => document.querySelector('[data-nav-toggle]').getAttribute('aria-expanded')), 'true');
    await tab.keyboard.press('Escape');
    assert.equal(await tab.evaluate(() => document.querySelector('[data-nav-toggle]').getAttribute('aria-expanded')), 'false');
    // every link on the clinicians page is at least 24 x 24 CSS px itself (inline links in running text aside)
    await tab.setViewport({ width: 1440, height: 900 });
    await tab.goto(`${cs.origin}/en/our-clinicians/`, { waitUntil: 'networkidle0' });
    const small = await tab.evaluate(() => [...document.querySelectorAll('a')].filter(a => !a.closest('p') && a.offsetParent).map(a => a.getBoundingClientRect()).filter(r => r.height < 24 || r.width < 24).length);
    assert.equal(small, 0);
    // ZIP sort: from 85282 (Tempe) the Tempe clinic comes first, then downtown Phoenix, then north Phoenix
    await tab.goto(`${cs.origin}/en/find-a-clinic/`, { waitUntil: 'networkidle0' });
    await tab.type('#cf-clinics-zip', '85282');
    await tab.click('[data-finder-near] button[type=submit]');
    const order = await tab.evaluate(() => [...document.querySelectorAll('.clinics > li')].map(li => li.id));
    assert.deepEqual(order, ['clinic-tempe', 'clinic-downtown', 'clinic-north']);
    assert.match(await tab.evaluate(() => document.querySelector('[data-finder-status]').textContent), /Sorted by distance from 85282/);
    assert.match(await tab.evaluate(() => document.querySelector('#clinic-tempe [data-dist]').textContent), /About [\d.]+ mi(les?)? away/);
    // clear the field directly (a triple-click select-all is not reliable in current headless Chromium)
    await tab.$eval('#cf-clinics-zip', el => { el.value = ''; }); await tab.type('#cf-clinics-zip', '99999');
    await tab.click('[data-finder-near] button[type=submit]');
    assert.match(await tab.evaluate(() => document.querySelector('[data-finder-status]').textContent), /We do not know the code 99999/);
  } finally { await browser.close(); await hs.close(); await cs.close(); }
});
