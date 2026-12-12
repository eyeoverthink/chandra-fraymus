// Round-4 site fixes: invented facts are marked placeholder and block publishing (preview shows "Sample"), repeated
// placeholder art is flagged, addresses follow the country's order, the footer/header never overlap at 1440/1024/390
// (headless Chromium), ZIP sort turns itself off without a covering table, and a brief with no model previews with
// untranslated strings marked needsTranslation while publish refuses them with the exact fix.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { addressLines, buildSite, checkLayout, publishProblems, repeatedImages, SiteBuildError } from '../server/media/site-builder.js';
import { briefToSpec } from '../server/media/site-spec.js';
import { confirmPlaceholder, createSiteFromBrief, getSite, preview, publish, saveItem, updateSection } from '../server/site-cms/index.js';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-facts-'));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
const clone = o => JSON.parse(JSON.stringify(o));
const read = (dir, p) => readFileSync(join(dir, p), 'utf8');

const MERIDIAN = {
  vertical: 'healthcare', brand: { name: 'Meridian Health' }, locales: ['en', 'es'], baseUrl: 'https://www.meridian.example', requestUrl: 'https://intake.meridian.example.com/request',
  contact: { phone: '+1 503 555 0140', email: 'care@meridian.example', address: { street: '400 SW Main St', city: 'Portland', region: 'OR', postalCode: '97204', country: 'US' } },
  clinics: [{ id: 'downtown', name: 'Downtown', street: '400 SW Main St', city: 'Portland', region: 'OR', postalCode: '97204', services: ['family', 'lab'] }, { id: 'gresham', name: 'Gresham', street: '25 NE Division St', city: 'Gresham', region: 'OR', postalCode: '97030', services: ['pediatrics'] }],
  providers: [{ name: 'Dr. Ana Ruiz', credentials: 'MD', specialty: 'family', languages: ['en', 'es'], clinic: 'downtown' }],
};
const AURELIA_EN_ONLY = {
  vertical: 'hotel', brand: { name: 'Aurelia Hotels', tagline: 'Three houses on the Mediterranean, kept like homes.' }, locales: ['en', 'fr', 'es'], baseUrl: 'https://www.aurelia.example', currency: 'EUR', bookingUrl: 'https://book.aurelia.example.com/availability',
  contact: { phone: '+33 4 93 00 00 00', email: 'stay@aurelia.example', address: { street: '12 Promenade du Soleil', city: 'Nice', postalCode: '06000', country: 'FR' } },
  properties: [{ id: 'nice', name: 'Aurelia Nice', city: 'Nice', country: 'FR' }, { id: 'amalfi', name: 'Aurelia Amalfi', city: 'Amalfi', country: 'IT' }],
};

const mer = await briefToSpec(MERIDIAN, { imageDir: join(ROOT, 'mer-img') });
const MOUT = join(ROOT, 'mer-site');
const mBuild = await buildSite(clone(mer.spec), { outDir: MOUT, baseDir: join(ROOT, 'mer-img') });
const aur = await briefToSpec(AURELIA_EN_ONLY, { imageDir: join(ROOT, 'aur-img') });
const AOUT = join(ROOT, 'aur-site');
const aBuild = await buildSite(clone(aur.spec), { outDir: AOUT, baseDir: join(ROOT, 'aur-img') });

test('1 invented facts: marked placeholder, listed in the build report, shown as Sample in the preview, refused at publish', async () => {
  const rooms = aur.spec.pages.find(p => p.id === 'rooms').sections.find(s => s.type === 'cards').items;
  assert.ok(rooms.every(r => r.placeholder === true), 'rooms the brief never gave are wholly sample');
  const props = aur.spec.pages[0].sections.find(s => s.type === 'properties');
  assert.deepEqual(props.placeholder, ['text'], '"same rate as anywhere else" is a sample policy');
  assert.ok(props.items.every(h => h.placeholder?.includes('text')), '"20 rooms and suites" is a sample fact');
  const faq = aur.spec.pages.find(p => p.id === 'contact').sections.find(s => s.type === 'faq');
  assert.ok(faq.items.every(q => q.placeholder?.includes('a')), 'check-in time and cancellation are sample policies');
  const clinics = mer.spec.pages.find(p => p.id === 'clinics').sections.find(s => s.type === 'clinicFinder').items;
  assert.ok(clinics.every(c => c.placeholder?.includes('hours')), 'Mon–Fri 8–5 for every clinic is a sample');
  assert.ok(aBuild.placeholders.count >= 10 && mBuild.placeholders.count >= 4, JSON.stringify([aBuild.placeholders.count, mBuild.placeholders.count]));
  assert.equal(aBuild.publishable, false);
  assert.ok(aBuild.warnings.some(w => /hold sample facts the brief did not give/.test(w)));
  const roomsHtml = read(AOUT, 'en/rooms/index.html');
  assert.match(roomsHtml, /class="sample-note"[^>]*><b class="sample-badge">Sample<\/b>[^<]*Classic room: all details/);
  assert.match(roomsHtml, /class="sample-note"[^>]*><b class="sample-badge">Sample<\/b>[^<]*Where you will sleep: description/);
  assert.match(read(AOUT, 'fr/index.html'), /sample-badge">Exemple</);
  // repeated art across properties/clinics is flagged
  // (round 5: starters now draw every item its own picture, so nothing repeats; a reused image is still caught)
  assert.deepEqual(mBuild.repeatedImages, []); assert.deepEqual(aBuild.repeatedImages, []);
  const reused = clone(mer.spec), cl = reused.pages.find(p => p.id === 'clinics').sections.find(s => s.type === 'clinicFinder').items;
  cl[1].image = { ...cl[0].image };
  assert.ok(repeatedImages(reused).some(r => r.page === 'clinics' && r.sameArt && r.items.length === 2), JSON.stringify(repeatedImages(reused)));
  // a publish build refuses every sample fact, naming the fix
  await assert.rejects(buildSite(clone(mer.spec), { outDir: join(ROOT, 'pub'), baseDir: join(ROOT, 'mer-img'), publish: true }),
    e => e instanceof SiteBuildError && e.problems.some(p => /^publish blocked: .*opening hours .*Fix: edit it in the Site CMS, or press Confirm/.test(p)));
});

test('1 CMS: review list shows sample facts; publish refuses (409); an edit or a confirm clears each; then nothing blocks', async () => {
  const slug = 'facts-meridian';
  await createSiteFromBrief(slug, { ...MERIDIAN, siteUrl: 'https://www.meridian-health-clinics.com' }, { by: 'test' });   // round 22: the site address is set
  const review = getSite(slug).review;
  const ph = review.filter(r => r.kind === 'placeholder');
  assert.ok(ph.some(r => r.collection === 'clinics' && r.fields.includes('hours')), JSON.stringify(ph));
  await assert.rejects(publish(slug, { gate: { lighthouse: false } }), e => e.status === 409 && /publish blocked/i.test(e.message) && e.problems.length === ph.length);
  // a person edits Downtown's hours: that field stops being a sample (saveItem compares with what was stored)
  const site = getSite(slug);
  const dt = site.collections.clinics.find(c => c.id === 'downtown').data;
  saveItem(slug, 'clinics', 'downtown', { ...dt, hours: [{ days: ['Monday', 'Tuesday'], opens: '07:30', closes: '18:00' }] });
  assert.ok(!getSite(slug).review.some(r => r.kind === 'placeholder' && r.id === 'downtown'));
  // editing a section's text through updateSection clears that field too
  const home = site.collections.pages.find(p => p.id === 'home').data;
  const intro = home.sections.find(s => s.type === 'intro');
  updateSection(slug, 'home', intro.id, { 'text.en': 'Two clinics in the Portland area.', 'text.es': 'Dos clínicas en Portland.' });
  assert.ok(!getSite(slug).review.some(r => r.kind === 'placeholder' && r.collection === 'pages' && r.id === 'home' && r.path === `sections[${home.sections.indexOf(intro)}]`));
  // confirm the rest
  for (const r of getSite(slug).review.filter(x => x.kind === 'placeholder')) confirmPlaceholder(slug, r, { by: 'test' });
  assert.equal(getSite(slug).review.filter(x => x.kind === 'placeholder').length, 0);
  const { assembleSpec } = await import('../server/site-cms/index.js');
  assert.deepEqual(publishProblems(assembleSpec(slug)), []);
  assert.throws(() => confirmPlaceholder(slug, { collection: 'clinics', id: 'gresham' }), /nothing to confirm/);
});

test('2 addresses follow the country: US City, ST ZIP; FR postcode city; GB town then postcode; IT with province', () => {
  assert.deepEqual(addressLines({ street: '400 SW Main St', city: 'Portland', region: 'OR', postalCode: '97204', country: 'US', countryName: 'United States' }), ['400 SW Main St', 'Portland, OR 97204', 'United States']);
  assert.deepEqual(addressLines({ street: '12 Promenade du Soleil', city: 'Nice', postalCode: '06000', country: 'FR' }), ['12 Promenade du Soleil', '06000 Nice', 'FR']);
  assert.deepEqual(addressLines({ street: '1 High Street', city: 'Bath', postalCode: 'BA1 1AA', country: 'GB' }, undefined, 'en', { withCountry: false }), ['1 High Street', 'Bath', 'BA1 1AA']);
  assert.deepEqual(addressLines({ street: 'Via Marina 4', city: 'Amalfi', postalCode: '84011', country: 'IT', region: 'SA' }, undefined, 'en', { withCountry: false }), ['Via Marina 4', '84011 Amalfi SA']);
  const footer = read(MOUT, 'en/index.html').split('<footer')[1];
  assert.match(footer, /400 SW Main St<br>Portland, OR 97204<br>/);
  assert.doesNotMatch(footer, /97204 Portland/);
  assert.match(read(AOUT, 'fr/index.html').split('<footer')[1], /12 Promenade du Soleil<br>06000 Nice<br>/);
});

test('2 layout (headless Chromium): no overlapping boxes in header or footer at 1440, 1024 and 390; a forced overlap is caught', async () => {
  const pages = ['/en/', '/es/', '/en/find-a-clinic/'];
  const runs = await checkLayout(MOUT, { pages });
  assert.equal(runs.length, pages.length * 3);
  assert.deepEqual(runs.filter(r => r.overlaps.length), []);
  const aRuns = await checkLayout(AOUT, { pages: ['/en/', '/fr/'] });
  assert.deepEqual(aRuns.filter(r => r.overlaps.length), []);
  // control: the round-4 defect (the footer wordmark not wrapping, wider than its column) is detected
  const f = join(MOUT, 'en', 'index.html');
  writeFileSync(f, read(MOUT, 'en/index.html').replace('</head>', '<style>.site-footer .brand b{white-space:nowrap!important;font-size:3.2rem!important}</style></head>'));
  const bad = await checkLayout(MOUT, { pages: ['/en/'], widths: [1440] });
  assert.ok(bad[0].overlaps.some(o => /footer: b .*overlaps|wider than the footer/.test(o)), JSON.stringify(bad));
});

test('3 ZIP sort: Portland sorts by ZIP3 area (round 6); a clinic outside the US/Canada turns it off with a warning; an explicit table still must cover', async () => {
  const finder = mer.spec.pages.find(p => p.id === 'clinics').sections.find(s => s.type === 'clinicFinder');
  assert.equal(finder.nearby, true, 'the brief default asks for distance sort');
  assert.ok(!mBuild.warnings.some(w => /sort by distance is off/.test(w)), mBuild.warnings.join('\n'));
  assert.match(read(MOUT, 'en/find-a-clinic/index.html'), /data-dist/);
  const abroad = clone(mer.spec); abroad.pages.find(p => p.id === 'clinics').sections.find(s => s.type === 'clinicFinder').items[1].address.postalCode = '1100-053';
  const abroadBuild = await buildSite(abroad, { outDir: join(ROOT, 'zip-abroad'), baseDir: join(ROOT, 'mer-img') });
  assert.ok(abroadBuild.warnings.some(w => /sort by distance is off: no bundled postal-code table covers gresham \(1100-053\)/.test(w)), abroadBuild.warnings.join('\n'));
  assert.doesNotMatch(read(join(ROOT, 'zip-abroad'), 'en/find-a-clinic/index.html'), /data-dist/);
  const explicit = clone(mer.spec); explicit.pages.find(p => p.id === 'clinics').sections.find(s => s.type === 'clinicFinder').nearby = { table: 'us-az-phoenix' };
  await assert.rejects(buildSite(explicit, { outDir: join(ROOT, 'zip-explicit'), baseDir: join(ROOT, 'mer-img') }), e => e instanceof SiteBuildError && e.problems.some(p => /postal code "97204" is not in us-az-phoenix/.test(p)));
});

test('4 no model: the preview builds with untranslated strings marked [EN]; only publish refuses them, naming the fix', async () => {
  assert.equal(aur.report.model.used, false);
  assert.ok(aur.report.needsTranslation >= 4, String(aur.report.needsTranslation));
  assert.deepEqual(aur.spec.brand.tagline.fr, { text: 'Three houses on the Mediterranean, kept like homes.', needsTranslation: true, from: 'en' });
  assert.equal(aBuild.translations.needsTranslation, aur.report.needsTranslation);
  const fr = read(AOUT, 'fr/index.html');
  // round 21: the fallback is the English text itself (lang="en"), with no "[EN]" marker in built output
  assert.match(fr, /<h1[^>]*><span lang="en" dir="ltr">Three houses on the Mediterranean/);
  assert.doesNotMatch(fr, /\[EN\]/);
  assert.match(fr, /class="wrap preview-banner"[^>]*>.*texte\(s\) de cette page sont affichés en anglais/s);
  const pp = publishProblems(aur.spec);
  assert.ok(pp.some(p => /have no "fr" text yet and are shown in "en".*Fix: type the fr text for each in the Site CMS.*or start the model pool/.test(p)), pp.join('\n'));
  // a locale with no built-in interface strings (Finnish; de has one since round 6) previews too (English chrome,
  // flagged) and publish names that fix
  const de = await briefToSpec({ vertical: 'restaurant', brand: { name: 'Zur Goldenen Gans' }, locales: ['fi', 'en'], contact: { address: { street: 'Torstraße 1', city: 'Berlin', postalCode: '10119', country: 'DE' } } }, { imageDir: join(ROOT, 'de-img') });
  assert.deepEqual(de.report.uiNeedsTranslation, ['fi']);
  const deBuild = await buildSite(de.spec, { outDir: join(ROOT, 'de-site'), baseDir: join(ROOT, 'de-img') });
  assert.equal(deBuild.publishable, false);
  assert.ok(publishProblems(de.spec).some(p => /locale "fi": the menu, buttons and form labels are English copies\. Fix: add spec\.ui\.fi/.test(p)));
  // CMS: the review list carries the untranslated strings; typing the fr text clears one
  const slug = 'facts-aurelia';
  await createSiteFromBrief(slug, AURELIA_EN_ONLY, { by: 'test' });
  const tr = getSite(slug).review.filter(r => r.kind === 'translate');
  assert.ok(tr.length >= 4 && tr.every(r => r.from === 'en'), JSON.stringify(tr));
  const home = getSite(slug).collections.pages.find(p => p.id === 'home').data;
  updateSection(slug, 'home', home.sections[0].id, { 'title.fr': 'Trois maisons sur la Méditerranée.' });
  assert.equal(getSite(slug).review.filter(r => r.kind === 'translate').length, tr.length - 1);
  const pv = await preview(slug);
  assert.ok(pv.build.translations.needsTranslation > 0);
  await assert.rejects(publish(slug, { gate: { lighthouse: false } }), e => e.status === 409 && e.detail.some(p => /no "es" text yet/.test(p)) && e.problems.some(p => /no Spanish version yet/.test(p)));
});
