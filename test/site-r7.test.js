// Round 7 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r7-site.md), on the seven R7 briefs (scripts/
// site-matrix-briefs.mjs, "r7-…"): country-correct facts (the emergency number from each clinic's country, flagged as a
// fact to confirm; a postcode read only in its own country, in km, or sorting off with a warning), scenery per property
// (savanna, Japan and European-city settings; Kyoto and Paris are not alpine), and copy and language that fit the brief
// (brief text filed under the language it is written in, safari/ryokan/spa copy, no unasked spa or Wi-Fi, Swahili and
// Turkish interface tables), and a model-on run (a stub, offline) that reaches zero untranslated strings and publishes
// once the facts are confirmed. No network.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { buildSite, missingUiStrings, publishProblems, serveStatic, UI_STRINGS } from '../server/media/site-builder.js';
import { briefToSpec, detectLang, hotelKind } from '../server/media/site-spec.js';
import { artSvg, detectSetting, propertySetting, settingOf } from '../server/media/site-art.js';
import { emergencyNumbersFor, emergencyText } from '../server/media/emergency-numbers.js';
import { nationalLookup } from '../server/media/postal-centroids.js';
import { pickZipTable, zipLookup } from '../server/media/zip-centroids.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';
import { BRIEFS } from '../scripts/site-matrix-briefs.mjs';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-r7-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const read = (dir, p) => readFileSync(join(dir, p), 'utf8');
const pagesIn = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? pagesIn(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : []));
const built = {};
async function build(name, brief = BRIEFS[name], opts = {}) {
  const img = join(ROOT, name, 'img'), out = join(ROOT, name, 'site');
  const { spec, report } = await briefToSpec(brief, { imageDir: img, ...opts });
  const b = await buildSite(JSON.parse(JSON.stringify(spec)), { outDir: out, baseDir: img });
  return (built[name] = { spec, report, build: b, out });
}
const sectionsOf = (spec, page) => spec.pages.find(p => p.id === page).sections;
const artsOf = spec => { const a = []; JSON.stringify(spec, (k, v) => { if (k === 'art') a.push(v); return v; }); return a; };

test('the seven R7 briefs build offline', async () => {
  for (const n of Object.keys(BRIEFS).filter(k => k.startsWith('r7-'))) {
    const r = await build(n);
    assert.equal(r.report.model.used, false, n);
    assert.ok(r.build.pages.length >= 4, n);
  }
});

test('1 emergency numbers come from the clinic country: Lisbon and Berlin say 112 on every page, never 911; Seattle keeps 911', () => {
  assert.deepEqual(emergencyNumbersFor('PT'), ['112']); assert.deepEqual(emergencyNumbersFor('de'), ['112']);
  assert.deepEqual(emergencyNumbersFor('US'), ['911']); assert.deepEqual(emergencyNumbersFor('GB'), ['999', '112']);
  assert.deepEqual(emergencyNumbersFor('JP'), ['119']); assert.deepEqual(emergencyNumbersFor('AU'), ['000', '112']);
  assert.equal(emergencyText(['FR'], 'fr').text, '15 ou 112');
  assert.equal(emergencyText(['DE', 'GB'], 'en').text, '112 (Germany); 999 or 112 (United Kingdom)', 'a group across countries names each');
  assert.deepEqual(emergencyText(['XX'], 'en'), { text: 'your local emergency number', known: false }, 'unknown country: no guessed number');
  assert.equal(emergencyText(['PT'], 'en', { given: '112' }).text, '112');
  for (const n of ['r7-alfama-clinica', 'r7-zahnwerk-berlin']) {
    const pages = pagesIn(built[n].out).map(p => readFileSync(p, 'utf8')).filter(h => h.includes('<footer'));
    assert.ok(pages.length >= 10, n);
    for (const h of pages) {
      assert.doesNotMatch(h, /\b911\b/, `${n}: 911 on a page`);
      assert.match(h.slice(h.indexOf('<footer')), /\b112\b/, `${n}: every page's footer gives 112`);
    }
  }
  // the line reads in the visitor's language without a model
  assert.match(read(built['r7-alfama-clinica'].out, 'pt/index.html'), /Em caso de emergência, ligue 112\./);
  assert.match(read(built['r7-zahnwerk-berlin'].out, 'de/index.html'), /Im Notfall rufen Sie 112 an\./);
  assert.match(read(built['r7-zahnwerk-berlin'].out, 'tr/index.html'), /112/);
  for (const h of pagesIn(built["r7-meridian-seattle"].out).map(p => readFileSync(p, "utf8")).filter(x => x.includes("<footer"))) assert.doesNotMatch(h.slice(h.indexOf('<footer')), /\b112\b/);
  assert.match(read(built['r7-meridian-seattle'].out, 'en/index.html'), /If this is an emergency, call 911\./);
});

test('1 the emergency line is a fact to confirm: flagged placeholder, publishing blocked until confirmed; a brief-given number is not flagged', async () => {
  const { spec } = built['r7-alfama-clinica'];
  assert.deepEqual(spec.footer.placeholder, ['note']);
  assert.ok(publishProblems(spec).some(p => /^footer.*emergency number .*sample value/.test(p)), publishProblems(spec).join('\n'));
  const notice = sectionsOf(spec, 'request').find(s => s.type === 'requestForm');
  assert.ok(notice.placeholder.includes('notice')); assert.match(notice.notice.pt, /ligue 112\.$/); assert.match(notice.notice.en, /call 112\.$/);
  const given = await briefToSpec({ ...BRIEFS['r7-alfama-clinica'], emergencyNumber: '112' }, { imageDir: join(ROOT, 'given', 'img') });
  assert.equal(given.spec.footer.placeholder, undefined);
  // no country anywhere: never a guessed number
  const nowhere = await briefToSpec({ vertical: 'clinic', brand: { name: 'Somewhere Care' }, locales: ['en'], clinics: [{ id: 'a', name: 'A', street: '1 Road', city: 'Town', postalCode: '1000' }] }, { imageDir: join(ROOT, 'nowhere', 'img') });
  assert.equal(nowhere.spec.footer.note.en, 'If this is an emergency, call your local emergency number.');
  assert.deepEqual(nowhere.spec.footer.placeholder, ['note']);
});

test('1 distance sort reads a postcode only in its own country: Berlin and Lisbon in km, never the US table; France turns sorting off', async () => {
  const de = pickZipTable(true, ['10967', '13349', '13597'], { countries: ['DE', 'DE', 'DE'] });
  assert.equal(de.id, 'de-postal'); assert.equal(de.unit, 'km'); assert.ok(!de.zips['981'], 'no US ZIP3 keys in a German table');
  assert.deepEqual(zipLookup(de, '13597'), nationalLookup('DE', '13597'));
  assert.equal(nationalLookup('DE', '1359'), null, 'a code in the wrong format is not looked up');
  assert.ok(nationalLookup('DE', '99084'), 'every Leitregion resolves');
  assert.equal(pickZipTable(true, ['1100-445', '1300-085'], { countries: ['PT', 'PT'] }).unit, 'km');
  assert.equal(pickZipTable(true, ['75001'], { countries: ['FR'] }), null);
  assert.equal(pickZipTable(true, ['10967', 'SW1A 1AA'], { countries: ['DE', 'GB'] }), null, 'mixed countries: no table');
  assert.equal(pickZipTable(true, ['98101', '98402'], { countries: ['US', 'US'] }).unit, 'mi', 'the US still sorts in miles');
  // the builds: no "sort is off" warning for Berlin/Lisbon; the finder page carries the country table
  for (const n of ['r7-zahnwerk-berlin', 'r7-alfama-clinica', 'r7-meridian-seattle']) assert.ok(!built[n].build.warnings.some(w => /sort by distance is off/.test(w)), `${n}: ${built[n].build.warnings.join(' | ')}`);
  const berlinFinder = pagesIn(join(built['r7-zahnwerk-berlin'].out, 'de')).map(p => readFileSync(p, 'utf8')).find(h => /<form[^>]*data-finder-near/.test(h));   // the form, not the stylesheet's [data-finder-near]
  assert.match(berlinFinder, /data-cc="de"/); assert.match(berlinFinder, /data-unit="km"/);
  // France (no bundled table): sorting off, with the warning, and the finder description does not promise it
  const lyon = await build('lyon', { vertical: 'clinic', brand: { name: 'Santé Lyon' }, locales: ['fr', 'en'], contact: { address: { street: '5 place Bellecour', city: 'Lyon', postalCode: '69002', country: 'FR' } }, clinics: [{ id: 'bellecour', name: 'Bellecour', street: '5 place Bellecour', city: 'Lyon', postalCode: '69002', country: 'FR', services: ['family'] }, { id: 'croix', name: 'Croix-Rousse', street: '1 rue d’Austerlitz', city: 'Lyon', postalCode: '69004', country: 'FR', services: ['family'] }] });
  assert.ok(lyon.build.warnings.some(w => /sort by distance is off/.test(w)), lyon.build.warnings.join('\n'));
  assert.doesNotMatch(JSON.stringify(lyon.spec.pages.find(p => p.id === 'clinics').description), /distance|code postal/);
  assert.match(read(lyon.out, 'fr/index.html'), /appelez le 15 ou 112\./);
  // in a browser: 13597 → Spandau first, in km; 1300-085 → Belém first; the US still works (98402 → Tacoma)
  const puppeteer = (await import('puppeteer')).default;
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  const order = async (n, loc, zip) => {
    const srv = await serveStatic(built[n].out);
    try {
      const dir = join(built[n].out, loc);
      const page = readdirSync(dir).find(d => { try { return /<form[^>]*data-finder-near/.test(read(dir, join(d, 'index.html'))); } catch { return false; } });
      const tab = await browser.newPage();
      await tab.goto(`${srv.origin}/${loc}/${page}/`, { waitUntil: 'load' });
      await tab.type('[data-finder-near] input', zip);
      await tab.click('[data-finder-near] button');
      await tab.waitForFunction(() => /\S/.test(document.querySelector('[data-finder-status]').textContent));
      const r = await tab.evaluate(() => ({ ids: [...document.querySelectorAll('.clinics [data-clinic]')].map(li => li.id), status: document.querySelector('[data-finder-status]').textContent, dists: [...document.querySelectorAll('.clinics [data-dist]')].map(x => x.textContent) }));
      await tab.close();
      return r;
    } finally { await srv.close(); }
  };
  try {
    const spandau = await order('r7-zahnwerk-berlin', 'de', '13597');
    assert.equal(spandau.ids[0], 'clinic-spandau', JSON.stringify(spandau));
    assert.ok(spandau.dists.every(d => /km/.test(d) && !/mi\b/.test(d)), JSON.stringify(spandau.dists));
    const far = Number(spandau.dists[2].replace(/[^\d,.]/g, '').replace(',', '.'));
    assert.ok(far > 5 && far < 40, `Kreuzberg is a Berlin distance away from Spandau, not 148 mi: ${spandau.dists}`);
    const kreuzberg = await order('r7-zahnwerk-berlin', 'en', '10967');
    assert.equal(kreuzberg.ids[0], 'clinic-kreuzberg', JSON.stringify(kreuzberg));
    const uk = await order('r7-zahnwerk-berlin', 'en', 'SW1A 1AA');
    assert.match(uk.status, /do not know the code SW1A1AA/, 'a code in another country\'s format is not guessed');
    const belem = await order('r7-alfama-clinica', 'pt', '1300-085');
    assert.equal(belem.ids[0], 'clinic-belem', JSON.stringify(belem)); assert.ok(belem.dists.every(d => /km/.test(d)));
    const tacoma = await order('r7-meridian-seattle', 'en', '98402');
    assert.equal(tacoma.ids[0], 'clinic-tacoma', JSON.stringify(tacoma)); assert.match(tacoma.dists[0], /mi/);
  } finally { await browser.close(); }
});

test('2 scenery per property: Kyoto is Japan and Paris a European street (not alpine), the Mara lodge is savanna, earlier picks unchanged', () => {
  const props = sectionsOf(built['r7-aurelia-world'].spec, 'home').find(s => s.type === 'properties').items;
  const art = id => props.find(h => h.id === id).image.art;
  assert.match(art('kyoto'), /^japan:exterior:/); assert.match(art('paris'), /^eurocity:exterior:/);
  assert.match(art('zermatt'), /^alpine:exterior:/); assert.match(art('amalfi'), /^coastal:exterior:/);
  assert.match(props.find(h => h.id === 'kyoto').image.alt.en, /torii/);
  assert.match(sectionsOf(built['r7-mara-lodge'].spec, 'home')[0].image.art, /^savanna:hero:/);
  assert.ok(artsOf(built['r7-mara-lodge'].spec).every(a => !/^(forest|alpine|desert):/.test(a)), 'no pine forest, chalet or cactus at the Mara');
  assert.match(sectionsOf(built['r7-kinoya-ryokan'].spec, 'home')[0].image.art, /^japan:hero:/);
  // words beat the generic "lodge"; the country decides when the words do not; unknown places stay neutral
  assert.equal(settingOf('Olkeri Mara Safari Lodge'), 'savanna'); assert.equal(settingOf('Pine Lodge'), 'forest');
  assert.equal(settingOf('Arusha', null, { country: 'TZ' }), 'savanna'); assert.equal(settingOf('Hakone Ryokan'), 'japan');
  assert.equal(settingOf('Hakuba'), 'alpine', 'Japanese ski towns stay alpine'); assert.equal(settingOf('Vienna'), 'eurocity');
  assert.equal(propertySetting({ city: 'Kyoto', country: 'JP' }, 'alpine'), 'japan');
  assert.equal(propertySetting({ city: 'Lille', country: 'FR' }, 'alpine'), 'texture', 'a known country with an unknown town: neutral, never the group scene');
  assert.equal(propertySetting({ name: 'House' }, 'alpine'), 'alpine', 'no place at all: the group scene');
  // R6 picks unchanged
  assert.equal(detectSetting(BRIEFS['zahra-riads'], 'hospitality').setting, 'medina');
  assert.equal(detectSetting(BRIEFS['kyma-santorini'], 'hospitality').setting, 'aegean');
  assert.equal(detectSetting(BRIEFS['grachtenhuis-ams'], 'hospitality').setting, 'canal');
  assert.equal(detectSetting({ brand: { name: 'Mesa Inn' }, properties: [{ city: 'Scottsdale' }] }, 'hospitality').setting, 'desert');
  // the drawings show their place, deterministically
  for (const setting of ['savanna', 'japan', 'eurocity']) for (const subject of ['hero', 'exterior']) {
    const svg = artSvg({ subject, setting, seed: 7 });
    assert.equal(svg, artSvg({ subject, setting, seed: 7 }), 'same arguments, same picture');
    assert.doesNotMatch(svg, /saguaro/);
  }
  assert.match(artSvg({ subject: 'hero', setting: 'savanna', seed: 3 }), /class="acacia"[\s\S]*class="safari-tent"/);
  assert.match(artSvg({ subject: 'hero', setting: 'japan', seed: 3 }), /class="ryokan"[\s\S]*class="torii"/);
  assert.doesNotMatch(artSvg({ subject: 'exterior', setting: 'eurocity', seed: 3 }), /class="(acacia|torii|ryokan)"/);
});

test('3 brief text is filed under the language it is written in: the English tagline of a ja/en ryokan is English on /en/', () => {
  assert.equal(detectLang('Hot springs, cedar baths and kaiseki in Hakone.', ['ja', 'en'], 'ja'), 'en');
  assert.equal(detectLang('箱根の温泉旅館', ['ja', 'en'], 'ja'), 'ja');
  assert.equal(detectLang('Chaud, froid, repos — au bord du lac.', ['fr', 'en'], 'fr'), 'fr');
  assert.equal(detectLang('Twelve tents on the edge of the Maasai Mara.', ['sw', 'en'], 'sw'), 'en');
  assert.equal(detectLang('Hema kumi na mbili katika mbuga ya Maasai Mara na kwa familia.', ['en', 'sw'], 'en'), 'sw');
  assert.equal(detectLang('Botijo', ['es', 'en'], 'es'), 'es', 'no evidence: the default locale');
  const { spec, out } = built['r7-kinoya-ryokan'];
  assert.equal(spec.brand.tagline.en, 'Hot springs, cedar baths and kaiseki in Hakone.');
  assert.equal(spec.brand.tagline.ja.needsTranslation, true); assert.equal(spec.brand.tagline.ja.from, 'en');
  const en = read(out, 'en/index.html');
  assert.match(en, /<h1 id="h-top">Hot springs, cedar baths and kaiseki in Hakone\.<\/h1>/);
  assert.doesNotMatch(en, /\[JA\]/);
  assert.match(read(out, 'ja/index.html'), /<span lang="en" dir="ltr">Hot springs/, 'the Japanese page marks the English run as English');
  // the tatami room is kept
  assert.match(read(out, 'en/rooms/index.html'), /Tatami room/);
});

test('3 copy fits the kind of house: the Mara lodge is a safari camp (no spa, no Wi-Fi), the ryokan and the spa have their own', () => {
  assert.equal(hotelKind(BRIEFS['r7-mara-lodge'], 'savanna'), 'safari'); assert.equal(hotelKind(BRIEFS['r7-kinoya-ryokan']), 'ryokan');
  assert.equal(hotelKind(BRIEFS['r7-nordik-quebec']), 'spa'); assert.equal(hotelKind(BRIEFS['ecrins-chamonix']), null, 'a hotel with a spa is a hotel');
  assert.equal(hotelKind(BRIEFS['kyma-santorini']), null);
  const mara = pagesIn(built['r7-mara-lodge'].out).map(p => readFileSync(p, 'utf8'));
  for (const h of mara) assert.doesNotMatch(h, /A small spa|Fast Wi-Fi|indoor pool|small hotel/i);
  const exp = read(built['r7-mara-lodge'].out, 'en/experiences/index.html');
  assert.match(exp, /Game drives with a guide/); assert.match(exp, /At camp/);
  assert.match(read(built['r7-mara-lodge'].out, 'en/index.html'), /A camp, not a hotel/);
  assert.match(read(built['r7-mara-lodge'].out, 'en/rooms/index.html'), />Tent</, 'the brief\'s tents are kept');
  assert.match(read(built['r7-kinoya-ryokan'].out, 'en/experiences/index.html'), /Hot-spring baths/);
  assert.match(read(built['r7-nordik-quebec'].out, 'fr/experiences/index.html'), /Bains chauds et froids/);
  // a plain hotel that never mentions a spa or Wi-Fi gets neither as a sample; one that does keeps it
  const plain = sectionsOf(built['r7-aurelia-world'].spec, 'experiences').find(s => s.type === 'amenities').items.map(i => i.icon);
  assert.ok(!plain.includes('spa') && !plain.includes('wifi'), plain.join());
  // amenities the brief lists are taken as given (not samples)
  return briefToSpec({ ...BRIEFS['r7-mara-lodge'], amenities: ['drives', 'wifi', { title: 'Sundowners on the escarpment' }] }, { imageDir: join(ROOT, 'amen', 'img') }).then(({ spec }) => {
    const items = sectionsOf(spec, 'experiences').find(s => s.type === 'amenities').items;
    assert.deepEqual(items.map(i => i.icon), ['car', 'wifi', 'star']);
    assert.ok(items.every(i => !i.placeholder));
    assert.equal(items[1].title.en, 'Fast Wi-Fi', 'Wi-Fi appears when the brief says so');
  });
});

test('3 Swahili and Turkish interface strings are bundled: uiNeedsTranslation is empty for sw and tr', () => {
  for (const l of ['sw', 'tr']) {
    assert.deepEqual(missingUiStrings(l), [], l);
    for (const [k, v] of Object.entries(UI_STRINGS[l])) for (const ph of UI_STRINGS.en[k].match(/\{\w+\}/g) || []) assert.ok(v.includes(ph), `${l}.${k} keeps ${ph}`);
  }
  assert.deepEqual(built['r7-mara-lodge'].report.uiNeedsTranslation, []);
  assert.deepEqual(built['r7-zahnwerk-berlin'].report.uiNeedsTranslation, []);
  const sw = read(built['r7-mara-lodge'].out, 'sw/index.html');
  assert.match(sw, /<html lang="sw"/); assert.match(sw, />Ruka hadi maudhui</); assert.doesNotMatch(sw, />Skip to content</);
  assert.match(read(built['r7-zahnwerk-berlin'].out, 'tr/index.html'), />İçeriğe geç</);
});

// a stub model (offline): translates by tagging each value with the target language; refuses nothing
const stubChat = async msgs => {
  const m = /into .+ \(([a-z-]+)\)/i.exec(msgs[0].content);
  if (!m) return '{}';   // fillCopy: no rewrite
  const src = JSON.parse(msgs[1].content);
  return JSON.stringify(Object.fromEntries(Object.entries(src).map(([k, v]) => [k, `${v} ⟨${m[1]}⟩`])));
};

test('3 with a model (stub) translating: no untranslated strings or [EN]/[JA] markers remain, and once the facts are confirmed it publishes', async () => {
  const { confirmPlaceholder, createSiteFromBrief, getSite, assembleSpec } = await import('../server/site-cms/index.js');
  for (const n of ['r7-kinoya-ryokan', 'r7-mara-lodge', 'r7-zahnwerk-berlin', 'r7-alfama-clinica']) {
    const slug = `r7-stub-${n}`;
    // round 19 review: a .example receiver is refused at publish (reserved name); round 22 ruling: so is example.com, so
    // this publish test posts to a realistic demo domain
    const pub = u => (u ? u.replace(/\.example(?=[/?#]|$)/, '-demo.com') : u);
    // round 22: an unset site address (www.example.com) blocks publishing, so the brief gives one
    const site = await createSiteFromBrief(slug, { ...BRIEFS[n], siteUrl: `https://www.${n}.com`, ...(BRIEFS[n].bookingUrl ? { bookingUrl: pub(BRIEFS[n].bookingUrl) } : {}), ...(BRIEFS[n].requestUrl ? { requestUrl: pub(BRIEFS[n].requestUrl) } : {}), ...(BRIEFS[n].contact?.email ? { contact: { ...BRIEFS[n].contact, email: BRIEFS[n].contact.email.replace(/\.example$/, '-demo.com') } } : {}) }, { by: 'test', chat: stubChat });
    assert.equal(site.brief.needsTranslation, 0, n); assert.deepEqual(site.brief.uiNeedsTranslation, [], n);
    // round 17: the clinic starter ships in pt and en, so the Alfama brief (pt/en, no free text) leaves nothing to translate;
    // round 18: the same for Zahnwerk (de/tr/en, no free text) now that the starter ships in tr
    if (n !== 'r7-alfama-clinica' && n !== 'r7-zahnwerk-berlin') assert.ok(site.brief.model.translated > 0, n);
    // publishing is still blocked by the sample facts (the emergency line among them for clinics) until confirmed
    const before = publishProblems(assembleSpec(slug));
    assert.ok(before.length > 0 && before.every(p => /sample value/.test(p)), `${n}: ${before.join('\n')}`);
    if (n.includes('alfama') || n.includes('zahnwerk')) assert.ok(before.some(p => /^footer.*emergency number/.test(p)), n);
    for (const r of getSite(slug).review.filter(x => x.kind === 'placeholder')) confirmPlaceholder(slug, r, { by: 'test' });
    const spec = assembleSpec(slug);
    assert.deepEqual(publishProblems(spec), [], n);
    const out = join(ROOT, slug, 'pub');
    const b = await buildSite(spec, { outDir: out, baseDir: getSite(slug).baseDir, publish: true });
    assert.ok(b.pages.length >= 4, n);
    for (const p of pagesIn(out)) assert.doesNotMatch(readFileSync(p, 'utf8'), /\[(EN|JA|DE|PT|SW|TR)\]/, `${n}: ${p}`);
  }
  // a locale no table bundles (Czech; Polish had none until round 11): the model translates the interface too, for a person to review
  const cz = await briefToSpec({ ...BRIEFS['r7-mara-lodge'], locales: ['en', 'cs'] }, { imageDir: join(ROOT, 'cs', 'img'), chat: stubChat });
  assert.deepEqual(cz.report.uiNeedsTranslation, []); assert.deepEqual(cz.report.uiNeedsReview, ['cs']);
  assert.deepEqual(missingUiStrings('cs', cz.spec.ui), []);
  assert.match(cz.spec.ui.cs.zipSorted, /\{zip\}/);
});
