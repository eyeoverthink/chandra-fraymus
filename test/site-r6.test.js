// Round 6 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r6-site.md), on the six R6 briefs plus a 40-character
// brand: copy that fits the brief (one hotel is not "a few houses", per-locale plurals, no invented clinic name, no
// empty footer block), brief facts kept (a "courtyard" room stays a courtyard room), distance sort in any US/Canadian
// city, interface strings for 15 languages with lang/dir right (Arabic RTL, English fallback marked lang="en"), the
// desktop navigation on screen at 1440/1024 px for a long brand, and the model translating by default when one answers.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { buildSite, checkLayout, langMark, langParts, missingUiStrings, runQualityGate, serveStatic, UI_LOCALES, UI_STRINGS } from '../server/media/site-builder.js';
import { briefToSpec, plural, roomKind } from '../server/media/site-spec.js';
import { areaOf, km, postalCountry } from '../server/media/postal-centroids.js';
import { pickZipTable, zipLookup } from '../server/media/zip-centroids.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';
import { BRIEFS } from '../scripts/site-matrix-briefs.mjs';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-r6-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const read = (dir, p) => readFileSync(join(dir, p), 'utf8');
const built = {};
async function build(name, brief = BRIEFS[name], opts = {}) {
  const img = join(ROOT, name, 'img'), out = join(ROOT, name, 'site');
  const { spec, report } = await briefToSpec(brief, { imageDir: img, ...opts });
  const b = await buildSite(spec, { outDir: out, baseDir: img });
  return (built[name] = { spec, report, build: b, out });
}
const sectionsOf = (spec, page) => spec.pages.find(p => p.id === page).sections;

test('the six R6 briefs and the long brand build offline', async () => {
  for (const n of ['zahra-riads', 'kyma-santorini', 'grachtenhuis-ams', 'lakeshore-toronto', 'harbor-miami', 'mesa-abq', 'long-brand-40']) {
    const r = await build(n);
    assert.equal(r.report.model.used, false, n);
    assert.ok(r.build.pages.length >= 4, n);
  }
});

test('art fits the place: Santorini is the Aegean by day, Moroccan riads are a medina (no saguaro), Amsterdam is canals', () => {
  const art = spec => { const a = []; JSON.stringify(spec, (k, v) => { if (k === 'art') a.push(v); return v; }); return a; };
  assert.match(sectionsOf(built['kyma-santorini'].spec, 'home')[0].image.art, /^aegean:hero:/);
  assert.match(sectionsOf(built['kyma-santorini'].spec, 'home')[0].image.alt.en, /whitewashed houses and blue domes/);
  const zahra = built['zahra-riads'].spec;
  assert.match(sectionsOf(zahra, 'home')[0].image.art, /^medina:hero:/);
  for (const h of sectionsOf(zahra, 'home').find(s => s.type === 'properties').items) assert.match(h.image.art, /^medina:exterior:/, h.id);
  assert.ok(art(zahra).every(a => !/^desert:/.test(a)), 'no desert (cactus) art anywhere in the Moroccan site');
  assert.match(sectionsOf(built['grachtenhuis-ams'].spec, 'home')[0].image.art, /^canal:hero:/);
});

test('copy fits the brief: one hotel is one house, plurals per locale, no invented clinic name, no empty footer block', () => {
  const kyma = read(built['kyma-santorini'].out, 'en/index.html');
  assert.doesNotMatch(kyma, /A few houses|Small hotels/);
  assert.match(kyma, /One house, kept with care/);
  const zahraEn = read(built['zahra-riads'].out, 'en/index.html');
  assert.match(zahraEn, /A few houses, one way of keeping them/, 'a group keeps the group copy');
  const mesaEs = read(built['mesa-abq'].out, 'es/index.html'), mesaEn = read(built['mesa-abq'].out, 'en/index.html');
  assert.doesNotMatch(mesaEs, /1 clínicas/); assert.match(mesaEs, /Un equipo, una clínica/);
  assert.match(mesaEn, /One team, one clinic/);
  for (const h of [mesaEs, mesaEn, read(built['mesa-abq'].out, 'es/buscar-clinica/index.html')]) assert.doesNotMatch(h, / Main\b/, 'no invented "Main" clinic');
  // Mesa has no phone and no email: no CONTACTO heading over an empty list
  const footer = mesaEs.slice(mesaEs.indexOf('<footer'));
  assert.doesNotMatch(footer, /<h2>Contacto<\/h2><ul><\/ul>/); assert.doesNotMatch(footer, /<ul><\/ul>/);
  const harbor = read(built['harbor-miami'].out, 'en/index.html');
  assert.match(harbor, /One team, 2 clinics/);
  assert.deepEqual(plural({ en: { one: 'one clinic', other: '{n} clinics' }, ar: { one: 'عيادة', two: 'عيادتان', few: '{n} عيادات', other: '{n} عيادة' } }, 2, ['en', 'ar']), { en: '2 clinics', ar: 'عيادتان' });
  assert.deepEqual(plural({ en: { one: 'one clinic', other: '{n} clinics' } }, 1, ['en-US']), { 'en-US': 'one clinic' });
});

test('brief facts kept: a "courtyard" room is a courtyard room (never "Classic room"); unknown words are title-cased and marked for translation', () => {
  const rooms = sectionsOf(built['zahra-riads'].spec, 'rooms').find(s => s.schema === 'rooms').items;
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].title.en, 'Courtyard room'); assert.equal(rooms[0].title.fr, 'Chambre côté patio');
  // round 17: the starter's courtyard room ships in Arabic (site-starter-i18n.js); unknown words are still marked (below)
  assert.equal(rooms[0].title.ar, 'غرفة مطلة على الفناء');
  const html = read(built['zahra-riads'].out, 'en/rooms/index.html');
  assert.match(html, /Courtyard room/); assert.doesNotMatch(html, /Classic room/);
  const odd = roomKind('rooftop-hammam', 'medina');
  assert.deepEqual(odd.title(() => ({}), 'en', ['en', 'fr']), { en: 'Rooftop hammam room', fr: { text: 'Rooftop hammam room', needsTranslation: true, from: 'en' } });
  assert.equal(roomKind('suite', 'aegean').known, true);
  assert.equal(roomKind('suite', 'aegean').title(p => p, 'en').en, 'Sea-view suite');
  assert.equal(roomKind('suite', 'medina').title(p => p, 'en').en, 'Suite', 'the sea is named only by the sea');
});

test('postal areas: any US ZIP and Canadian postal code resolves; Toronto, Miami and Albuquerque sort by distance; elsewhere warns', async () => {
  assert.equal(postalCountry('33127'), 'us'); assert.equal(postalCountry('M5H 2N2'), 'ca'); assert.equal(postalCountry('1100-053'), null);
  assert.deepEqual(areaOf('87106').ll, [35.08, -106.65]);
  assert.ok(km(areaOf('M5H 2N2').ll, areaOf('M1P 4P5').ll) > 10, 'downtown Toronto and Scarborough are apart');
  for (const n of ['lakeshore-toronto', 'harbor-miami', 'mesa-abq']) {
    const { build: b, out, spec } = built[n];
    assert.ok(!b.warnings.some(w => /sort by distance is off/.test(w)), `${n}: ${b.warnings.join(' | ')}`);
    const finder = read(out, `${spec.locales[0].code || spec.locales[0]}/${n === 'mesa-abq' ? 'buscar-clinica' : 'find-a-clinic'}/index.html`);
    assert.match(finder, /data-finder-near/); assert.match(finder, /data-lat="/);
  }
  const t = pickZipTable(true, ['M5H 2N2', 'M1P 4P5', 'L5B 1M2']);
  assert.equal(t.unit, 'km'); assert.ok(zipLookup(t, 'M1P4P5')); assert.ok(t.zips.M5 && !t.zips['331'], 'only the areas near the clinics are embedded');
  assert.equal(pickZipTable(true, ['33127', '33012']).unit, 'mi');
  assert.equal(pickZipTable(true, ['1100-053']), null, 'outside the US and Canada: no table, so the build warns');
  // in a browser: typing a ZIP orders the clinics by distance from it
  const puppeteer = (await import('puppeteer')).default;
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  const order = async (n, path, zip) => {
    const srv = await serveStatic(built[n].out);
    try {
      const tab = await browser.newPage();
      await tab.goto(srv.origin + path, { waitUntil: 'load' });
      await tab.type('[data-finder-near] input', zip);
      await tab.click('[data-finder-near] button');
      await tab.waitForFunction(() => /\S/.test(document.querySelector('[data-finder-status]').textContent));
      const r = await tab.evaluate(() => ({ ids: [...document.querySelectorAll('.clinics [data-clinic]')].map(li => li.id), status: document.querySelector('[data-finder-status]').textContent, dist: document.querySelector('.clinics [data-dist]').textContent }));
      await tab.close();
      return r;
    } finally { await srv.close(); }
  };
  try {
    const miami = await order('harbor-miami', '/en/find-a-clinic/', '33127');
    assert.equal(miami.ids[0], 'clinic-littlehaiti', JSON.stringify(miami)); assert.match(miami.status, /Sorted by distance from 33127/);
    const hialeah = await order('harbor-miami', '/en/find-a-clinic/', '33012-1234');
    assert.equal(hialeah.ids[0], 'clinic-hialeah', JSON.stringify(hialeah));
    const toronto = await order('lakeshore-toronto', '/en/find-a-clinic/', 'm1p 4p5');
    assert.equal(toronto.ids[0], 'clinic-scarborough', JSON.stringify(toronto)); assert.match(toronto.dist, /km/);
    const sauga = await order('lakeshore-toronto', '/fr/trouver-un-centre/', 'L5B 1M2');
    assert.equal(sauga.ids[0], 'clinic-mississauga'); assert.match(sauga.status, /Triés par distance/);
  } finally { await browser.close(); }
  // a clinic abroad with no bundled table: distance sort turns itself off with a warning (never a build failure).
  // (Round 7 bundles German and Portuguese postcode tables, so this case moved from Lisbon to Lyon.)
  const abroad = await build('abroad', { ...BRIEFS['mesa-abq'], contact: { address: { street: '5 place Bellecour', city: 'Lyon', postalCode: '69002', country: 'FR' } }, locales: ['fr', 'en'], emergencyNumber: '112' });
  assert.ok(abroad.build.warnings.some(w => /sort by distance is off/.test(w)), abroad.build.warnings.join('\n'));
});

test('languages: 15 bundled interface tables; Arabic pages are lang="ar" dir="rtl" with Arabic chrome and English fallback marked lang="en"', async () => {
  for (const l of ['ar', 'el', 'nl', 'ht', 'fr', 'es', 'de', 'it', 'pt', 'vi', 'ko', 'ja', 'zh', 'af', 'da']) {
    assert.ok(UI_LOCALES.includes(l), l); assert.deepEqual(missingUiStrings(l), [], l);
    for (const [k, v] of Object.entries(UI_STRINGS[l])) if (/\{\w+\}/.test(UI_STRINGS.en[k])) for (const ph of UI_STRINGS.en[k].match(/\{\w+\}/g)) assert.ok(v.includes(ph), `${l}.${k} keeps ${ph}`);
  }
  for (const n of ['zahra-riads', 'kyma-santorini', 'grachtenhuis-ams', 'harbor-miami']) assert.deepEqual(built[n].report.uiNeedsTranslation, [], n);
  const ar = read(built['zahra-riads'].out, 'ar/index.html');
  assert.match(ar, /<html lang="ar" dir="rtl">/);
  assert.match(ar, /data-nav-toggle[^>]*>القائمة</); assert.match(ar, />انتقل إلى المحتوى</);
  assert.doesNotMatch(ar, />Skip to content<|>Menu</);
  // every [EN] fallback run sits in a span that says it is English, left-to-right (WCAG 3.1.2; bidi punctuation)
  const body = ar.slice(ar.indexOf('<body'));
  // (round 17: the starter copy is Arabic now, so only the brief's own English text is left to mark)
  assert.ok((body.match(/<span lang="en" dir="ltr">\[EN\]/g) || []).length > 0);
  assert.equal(body.replace(/<span lang="en" dir="ltr">\[EN\]/g, '').match(/>\s*\[EN\]/g), null, 'every [EN] text run in the page is wrapped (attributes cannot be)');
  assert.doesNotMatch(ar, /[\uE000-\uE002]/, 'no marker characters leak');
  assert.match(read(built['kyma-santorini'].out, 'el/index.html'), /<html lang="el" dir="ltr">[\s\S]*Μενού/);
  assert.match(read(built['harbor-miami'].out, 'ht/index.html'), /Mande yon randevou/);
  assert.match(read(built['zahra-riads'].out, '404.html'), /<div lang="ar" dir="rtl"/);
  // the marker helper: paragraphs keep their own spans; markers inside tags and <title> are stripped
  const html = langParts(`<title>${langMark('en', 'Hi')}</title><p title="${langMark('en', 'x')}">${langMark('en', 'one\n\ntwo')}</p>`);
  assert.equal(html, '<title>Hi</title><p title="x"><span lang="en" dir="ltr">one</span>\n\n<span lang="en" dir="ltr">two</span></p>');
  // axe (valid-lang, html-has-lang, every WCAG AA rule) passes on the Arabic and Greek previews
  const gate = await runQualityGate(built['zahra-riads'].out, { lighthouse: false, layout: false, pages: ['/ar/', '/ar/rooms/', '/fr/'] });
  assert.equal(gate.axe.violations, 0, JSON.stringify(gate.axe.list));
});

test('the desktop navigation stays on screen for a 40-character brand (and the R6 long names) at 1440 and 1024 px', async () => {
  assert.equal(BRIEFS['long-brand-40'].brand.name.length, 40);
  for (const n of ['long-brand-40', 'harbor-miami', 'kyma-santorini']) {
    const { build: b, out } = built[n];
    assert.equal(b.header.alwaysMenu, false, n); assert.equal(b.header.collapseBelowPx, 1024, `${n}: ${JSON.stringify(b.header)}`);
    const runs = await checkLayout(out, { pages: [`/${b.locales[0]}/`, `/${b.locales.at(-1)}/`], widths: [1440, 1024] });
    for (const r of runs) {
      assert.equal(r.nav.menuButton, false, `${n} ${r.page} ${r.width}: ${JSON.stringify(r.nav)}`);
      assert.equal(r.nav.visibleLinks, r.nav.links, `${n} ${r.page} ${r.width}`);
      assert.deepEqual(r.overlaps, [], `${n} ${r.page} ${r.width}`);
    }
    // phones keep the menu
    const phone = await checkLayout(out, { pages: [`/${b.locales[0]}/`], widths: [390] });
    assert.equal(phone[0].nav.menuButton, true);
  }
});

test('translation runs by default when a model answers (useModel "auto"), and only then; no model keeps [EN] and blocks publishing', async () => {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const brief = BRIEFS['kyma-santorini'];
    const fake = async msgs => { const o = JSON.parse(msgs[1].content); return JSON.stringify(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, `ΕΛ ${v}`]))); };
    let probed = 0;
    const withModel = await briefToSpec(brief, { imageDir: join(ROOT, 'auto', 'img'), probe: async () => { probed++; return true; }, chatFactory: async () => fake });
    assert.equal(probed, 1); assert.equal(withModel.report.model.auto, true); assert.equal(withModel.report.model.used, true);
    assert.equal(withModel.report.needsTranslation, 0); assert.ok(withModel.report.needsReview > 20);
    assert.equal(withModel.report.model.copy, 0, 'auto only translates; it does not rewrite the copy');
    const without = await briefToSpec(brief, { imageDir: join(ROOT, 'auto2', 'img'), probe: async () => false, chatFactory: async () => { throw new Error('never asked'); } });
    assert.equal(without.report.model.auto, false); assert.ok(without.report.needsTranslation > 20);
    // an en/fr/es site never probes (the starters write it); CHANDRA_SITE_MODEL=off never probes
    let p2 = 0; await briefToSpec(BRIEFS['aurelia-group'], { imageDir: join(ROOT, 'auto3', 'img'), probe: async () => { p2++; return true; } });
    process.env.CHANDRA_SITE_MODEL = 'off';
    await briefToSpec(brief, { imageDir: join(ROOT, 'auto4', 'img'), probe: async () => { p2++; return true; } });
    assert.equal(p2, 0);
  } finally { if (saved != null) process.env.NODE_TEST_CONTEXT = saved; delete process.env.CHANDRA_SITE_MODEL; }
});
