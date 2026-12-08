// Round 8 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r8-site.md), on the R8 briefs (scripts/
// site-matrix-briefs.mjs, "r8-…") and the R6/R7 briefs as regressions:
//   1. regional locale tags (pt-BR, es-MX, en-GB, fr-CA) build, read their base language's strings and keep the full
//      tag in <html lang>, hreflang and the switcher;
//   2. the scene and the kind of house come from a scored classifier over the brief's meaning (server/media/site-
//      classify.js): whole place names whose country agrees, subject words, a weak country prior, optional embedding
//      evidence that cannot outvote a named place; safari copy only when the brief says safari;
//   3. claims only from the brief (claimProblems), brief strings filed under the language each is written in, bidi-
//      isolated numbers on RTL pages, and postcode tables for GB, BR and KR.
// No network: the embedding model is a stub here.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import puppeteer from 'puppeteer';
import { bidiIsolate, buildSite, claimProblems, langTag, publishProblems, serveStatic } from '../server/media/site-builder.js';
import { briefClaims, briefToSpec, detectLang, hotelKind } from '../server/media/site-spec.js';
import { artSvg, detectSetting, propertySetting, settingOf } from '../server/media/site-art.js';
import { embeddingEvidence, pickKind, scoreKinds } from '../server/media/site-classify.js';
import { nationalLookup } from '../server/media/postal-centroids.js';
import { pickZipTable } from '../server/media/zip-centroids.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';
import { BRIEFS } from '../scripts/site-matrix-briefs.mjs';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-r8-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const read = (dir, p) => readFileSync(join(dir, p), 'utf8');
const pagesIn = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? pagesIn(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : []));
async function build(name, brief = BRIEFS[name]) {
  const img = join(ROOT, name, 'img'), out = join(ROOT, name, 'site');
  const { spec, report } = await briefToSpec(brief, { imageDir: img });
  const b = await buildSite(JSON.parse(JSON.stringify(spec)), { outDir: out, baseDir: img });
  return { spec, report, build: b, out };
}
const kindOf = v => (/clinic|health/.test(v) ? 'clinic' : 'hospitality');

test('regional tags pt-BR, es-MX, en-GB and fr-CA build; <html lang> and hreflang carry the full tag', async () => {
  for (const [name, dir, tag] of [['r8-clinica-vila-sp', 'pt-br', 'pt-BR'], ['r8-casa-tonala', 'es-mx', 'es-MX'], ['r8-ardwick-gp', 'en-gb', 'en-GB'], ['r8-hotel-plateau-fr-ca', 'fr-ca', 'fr-CA']]) {
    const r = await build(name);
    assert.ok(r.build.locales.includes(dir), name);
    const home = read(r.out, `${dir}/index.html`);
    assert.match(home, new RegExp(`<html lang="${tag}" dir="ltr">`), name);
    assert.match(home, new RegExp(`<link rel="alternate" hreflang="${tag}" href="[^"]*/${dir}/">`), name);
    assert.ok(!/hreflang="[a-z]{2}-[a-z]{2}"/.test(home), `${name}: a lower-case regional hreflang`);
    assert.match(home, new RegExp(`hreflang="${tag}" lang="${tag}"[^>]*>${tag.toUpperCase()}<span class="sr"> `), `${name}: the switcher shows ${tag.toUpperCase()}`);
    assert.match(read(r.out, 'sitemap.xml'), new RegExp(`hreflang="${tag}"`), name);
    // the base language's strings: no "no text for pt-br"
    assert.equal(r.build.ok, true, name);
  }
  // es-MX reads the Spanish starter copy; fr-CA the French; the region shows in the language name
  const mx = await build('r8-casa-tonala');
  assert.match(read(mx.out, 'es-mx/index.html'), /Ver disponibilidad/);
  const ca = await build('r8-hotel-plateau-fr-ca');
  assert.match(read(ca.out, 'en/index.html'), /Français \(Canada\)/);
  assert.equal(langTag('zh-tw'), 'zh-TW'); assert.equal(langTag('en'), 'en');
});

// the expected scene (and, for hotels, the kind of house) for the R6, R7 and R8 audit briefs
const EXPECT = {
  'zahra-riads': ['medina', null], 'kyma-santorini': ['aegean', null], 'grachtenhuis-ams': ['canal', null],
  'lakeshore-toronto': ['urban-clinic'], 'harbor-miami': ['urban-clinic'], 'mesa-abq': ['desert'],
  'r7-kinoya-ryokan': ['japan', 'ryokan'], 'r7-alfama-clinica': ['urban-clinic'], 'r7-mara-lodge': ['savanna', 'safari'], 'r7-zahnwerk-berlin': ['urban-clinic'],
  'r7-nordik-quebec': [null, 'spa'], 'r7-aurelia-world': ['alpine', null], 'r7-meridian-seattle': ['urban-clinic'],
  'r8-casa-tonala': ['city', null], 'r8-klipdrift-wine': ['vineyard', 'wine'], 'r8-seoul-derma': ['urban-clinic'], 'r8-dubai-jumeirah': ['gulf', null],
  'r8-geiranger-fjord': ['fjord', null], 'r8-ardwick-gp': ['urban-clinic'], 'r8-clinica-vila-sp': ['urban-clinic'],
};
test('the R6, R7 and R8 briefs get the right scene and kind of house', () => {
  for (const [name, [setting, kind]] of Object.entries(EXPECT)) {
    const b = BRIEFS[name], v = kindOf(b.vertical);
    if (setting) assert.equal(detectSetting(b, v).setting, setting, name);
    if (v === 'hospitality') assert.equal(hotelKind(b), kind, name);
  }
  // each Aurelia house from its own city (R7), and the R8 places read only in their own country
  const items = BRIEFS['r7-aurelia-world'].properties;
  assert.deepEqual(items.map(h => propertySetting(h, 'alpine')), ['alpine', 'japan', 'eurocity', 'coastal']);
  assert.notEqual(settingOf('Tonalá 120, Roma Norte', null, { country: 'MX' }), 'eurocity', 'Roma Norte is not Rome');
  assert.equal(settingOf('Via Roma 3, Roma', null, { country: 'IT' }), 'eurocity');
  assert.equal(propertySetting({ city: 'Paris', country: 'US', region: 'TX' }, 'texture'), 'texture', 'Paris, Texas is not Paris');
  assert.equal(settingOf('A nice hotel by the station', null, { country: 'DE' }), null, 'the word "nice" is not Nice');
  assert.equal(settingOf('Nice', null, { country: 'FR' }), 'coastal');
  assert.equal(settingOf('Hotel Dubai Marina', null, { country: 'AE' }), 'gulf');
  assert.equal(settingOf('Sognefjord view rooms', null, { country: 'NO' }), 'fjord');
  assert.equal(settingOf('Napa Valley inn', null, { country: 'US' }), 'vineyard');
  // held-out briefs the keyword lists never saw
  assert.equal(detectSetting({ brand: { name: 'Bodega Los Andes', tagline: 'Habitaciones entre viñedos al pie de la cordillera.' }, contact: { address: { city: 'Luján de Cuyo', country: 'AR' } } }, 'hospitality').setting, 'vineyard');
  assert.equal(detectSetting({ brand: { name: 'Lysefjord Lodge', tagline: 'Rooms on the water below Preikestolen.' }, contact: { address: { city: 'Forsand', country: 'NO' } } }, 'hospitality').setting, 'fjord');
  assert.equal(detectSetting({ brand: { name: 'Pearl Bay Hotel', tagline: 'Rooms over the corniche.' }, contact: { address: { city: 'Doha', country: 'QA' } } }, 'hospitality').setting, 'gulf');
  assert.equal(hotelKind({ brand: { name: 'Kruger Gate Hotel', tagline: 'A hotel at the park gate.' } }), null, 'no safari words: a hotel, even next to a park');
  assert.equal(hotelKind({ brand: { name: 'Leopard Hills', tagline: 'Game drives twice a day in the Sabi Sand.' } }), 'safari');
  assert.equal(hotelKind({ brand: { name: 'Domaine des Vignes', tagline: 'Chambres au cœur du vignoble.' } }), 'wine');
  assert.equal(hotelKind({ brand: { name: 'City Hotel' }, amenities: ['Wine bar'] }), null, 'a wine bar does not make a wine estate');
});

test('the wine estate is drawn among vines and never written as a safari camp', async () => {
  const r = await build('r8-klipdrift-wine');
  assert.match(r.spec.pages[0].sections[0].image.art, /^vineyard:hero:/);
  assert.equal(r.report.look.setting, 'vineyard'); assert.equal(r.report.look.kind, 'wine'); assert.equal(r.report.look.method, 'tokens');
  for (const f of pagesIn(r.out)) assert.doesNotMatch(readFileSync(f, 'utf8').replace(/<script[\s\S]*?<\/script>/g, ''), /safari|animals/i, f);
  assert.match(read(r.out, 'en/index.html'), /Wine estate/);
  const svg = artSvg({ setting: 'vineyard', subject: 'hero', seed: 3 });
  assert.match(svg, /class="vines"/); assert.match(svg, /class="gable"/); assert.doesNotMatch(svg, /acacia|safari-tent/);
  assert.match(artSvg({ setting: 'fjord', subject: 'hero', seed: 3 }), /class="water"[\s\S]*class="cliff"/);
  const gulf = artSvg({ setting: 'gulf', subject: 'hero', seed: 3 });
  assert.match(gulf, /class="tower"/); assert.match(gulf, /class="dhow"/); assert.doesNotMatch(gulf, /cypress|villa/);
});

test('embedding evidence is bounded: it breaks a close call, never a named place', async () => {
  // a stub embedder: the brief text is "closest" to the label named in it
  const labels = ['alpine', 'coastal', 'aegean', 'medina', 'canal', 'desert', 'savanna', 'japan', 'eurocity', 'vineyard', 'fjord', 'gulf', 'forest', 'city', 'texture'];
  const vec = t => labels.map(l => (new RegExp(l === 'vineyard' ? 'vine|wine' : l).test(t) ? 1 : 0.01));
  const embed = async texts => texts.map(vec);
  const ev = await embeddingEvidence('a quiet place among the vines', embed);
  assert.ok(ev.vineyard > 0 && ev.vineyard <= 3, JSON.stringify(ev));
  assert.ok(Object.values(ev).every(v => v >= -1.5 && v <= 3));
  // a lake lodge (forest 1.5 from "lodge") vs "fjord" from the embedding: extra only adds to labels with evidence
  const tie = { brand: { name: 'Lakeside Lodge' } };
  assert.equal(detectSetting(tie, 'hospitality', { extra: { fjord: 3 } }).setting, 'forest', 'no evidence of its own: the embedding cannot invent a scene');
  // Dubai stays gulf however hard the embedding pushes coastal
  assert.equal(detectSetting(BRIEFS['r8-dubai-jumeirah'], 'hospitality', { extra: { coastal: 3, gulf: -1.5 } }).setting, 'gulf');
});

test('claims only from the brief: unflagged spa or services fail; samples and brief claims pass', async () => {
  const r = await build('r8-casa-tonala');
  assert.deepEqual(r.spec.claims.allowed, []);
  assert.deepEqual(claimProblems(r.spec), [], 'Casa Tonalá: no spa or restaurant claimed');
  assert.deepEqual(r.build.claims.problems, []);
  for (const f of pagesIn(r.out)) assert.doesNotMatch(readFileSync(f, 'utf8'), /Restaurante, spa|Dining, spa/, f);
  // a spa claim typed into an unflagged field is named, and publishing refuses it
  const bad = JSON.parse(JSON.stringify(r.spec));
  bad.pages.find(p => p.id === 'experiences').description = { 'es-mx': 'Spa y restaurante en Casa Tonalá.', en: 'Spa and restaurant at Casa Tonalá.' };
  const probs = claimProblems(bad);
  assert.ok(probs.some(p => /pages\[\d\]\.description.*\(spa\)/.test(p)), probs.join('\n'));
  assert.ok(probs.some(p => /\(restaurant\)/.test(p)));
  assert.ok(publishProblems(bad).some(p => /^claim not in the brief/.test(p)));
  // the same text as a marked sample is fine (publishing already waits for a person)
  bad.pages.find(p => p.id === 'experiences').placeholder = ['description'];
  assert.deepEqual(claimProblems(bad), []);
  // ... and so is a sample a person confirmed in the CMS (confirmPlaceholder records node.confirmed)
  const exp = bad.pages.find(p => p.id === 'experiences'); delete exp.placeholder; exp.confirmed = ['description'];
  assert.deepEqual(claimProblems(bad), []);
  // icon names are not text
  assert.deepEqual(claimProblems({ claims: { allowed: [] }, items: [{ icon: 'dining', title: { en: 'Bicycles' } }] }), []);
  // the dermatology group: the hero names dermatology, never family medicine or pediatrics
  const d = await build('r8-seoul-derma');
  assert.deepEqual(d.spec.claims.allowed, ['svc:dermatology']);
  assert.deepEqual(claimProblems(d.spec), []);
  const en = read(d.out, 'en/index.html');
  assert.match(en, /Dermatology, in Korean and English\./);
  for (const f of pagesIn(d.out)) assert.doesNotMatch(readFileSync(f, 'utf8'), /Family medicine|[Pp]ediatrics/, f);
  // a brief with an amenity claims it; a restaurant's meals are implied
  assert.deepEqual(briefClaims(BRIEFS['r8-klipdrift-wine'], 'hospitality', 'wine'), ['pool']);
  assert.ok(briefClaims(BRIEFS['marrow-london'], 'restaurant').includes('restaurant'));
  // every matrix brief's starter is clean
  for (const n of ['r7-mara-lodge', 'r7-kinoya-ryokan', 'r7-nordik-quebec', 'ecrins-chamonix', 'bayou-family-houston']) {
    const x = await briefToSpec(BRIEFS[n], { imageDir: join(ROOT, `claims-${n}`) });
    assert.deepEqual(claimProblems(x.spec), [], n);
  }
});

test('brief strings are filed under the language each is written in', async () => {
  assert.equal(detectLang('Twenty rooms above the Geirangerfjord.', ['nb', 'en'], 'nb'), 'en');
  assert.equal(detectLang('Rooftop mezcal bar', ['es-mx', 'en'], 'es-mx'), 'en');
  assert.equal(detectLang('Bicycles to borrow', ['es', 'en'], 'es'), 'en');
  assert.equal(detectLang('Doce habitaciones en una casona de 1910 en la colonia Roma.', ['es', 'en'], 'es'), 'es');
  assert.equal(detectLang('Tjue rom over fjorden, med frokost hver morgen.', ['en', 'nb'], 'en'), 'nb');
  assert.equal(detectLang('Botijo', ['es', 'en'], 'es'), 'es', 'no evidence: the default locale');
  const g = await build('r8-geiranger-fjord');
  assert.equal(g.spec.brand.tagline.en, 'Twenty rooms above the Geirangerfjord.');
  assert.doesNotMatch(read(g.out, 'en/index.html'), /\[NB\]/);
  assert.match(g.spec.pages[0].sections[0].image.art, /^fjord:/);
});

test('RTL pages isolate phone numbers, emails, URLs and numerals; the Dubai footer phone reads left to right', async () => {
  const h = bidiIsolate('<head><title>2026</title></head><body><p>اتصل <a href="tel:+97140000000">+971 4 000 0000</a> &#39;x&#39; www.x.example a@b.example</p><script>var n=12;</script><select><option>12</option></select></body>');
  assert.match(h, /<a href="tel:\+97140000000"><bdi dir="ltr">\+971 4 000 0000<\/bdi><\/a>/);
  assert.match(h, /&#39;x&#39;/, 'character references stay whole');
  assert.match(h, /<bdi dir="ltr">www\.x\.example<\/bdi>/); assert.match(h, /<bdi dir="ltr">a@b\.example<\/bdi>/);
  assert.match(h, /<title>2026<\/title>/); assert.match(h, /var n=12;/); assert.match(h, /<option>12<\/option>/);
  const r = await build('r8-dubai-jumeirah');
  assert.match(r.spec.pages[0].sections[0].image.art, /^gulf:hero:/);
  const ar = read(r.out, 'ar/index.html');
  assert.match(ar, /<html lang="ar" dir="rtl">/);
  assert.match(ar.slice(ar.indexOf('<footer')), /<a href="tel:\+97140000000"><bdi dir="ltr">\+971 4 000 0000<\/bdi><\/a>/);
  assert.doesNotMatch(read(r.out, 'en/index.html'), /<bdi/, 'LTR pages are unchanged');
  const srv = await serveStatic(r.out); const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  try {
    const tab = await browser.newPage(); await tab.setViewport({ width: 1440, height: 900 }); await tab.goto(srv.origin + '/ar/', { waitUntil: 'load' });
    const res = await tab.evaluate(() => {
      const a = document.querySelector('footer a[href^="tel:"]'); const node = document.createTreeWalker(a, NodeFilter.SHOW_TEXT).nextNode(); const xs = [];
      for (let i = 0; i < node.textContent.length; i++) { if (node.textContent[i] === ' ') continue; const rg = document.createRange(); rg.setStart(node, i); rg.setEnd(node, i + 1); xs.push(rg.getBoundingClientRect().left); }
      return { text: a.textContent, dir: getComputedStyle(node.parentElement).direction, ltr: xs.every((x, i) => !i || x > xs[i - 1]) };
    });
    assert.deepEqual(res, { text: '+971 4 000 0000', dir: 'ltr', ltr: true });
  } finally { await browser.close(); await srv.close(); }
});

test('distance sort works in the UK, Brazil and South Korea (approximate tables, km)', async () => {
  assert.deepEqual(nationalLookup('GB', 'M19 3BP'), [53.437, -2.193]);
  assert.deepEqual(nationalLookup('GB', 'EH1 1YZ'), [55.95, -3.19], 'outside Manchester: the postcode area');
  assert.equal(nationalLookup('GB', '12345'), null, 'not a UK postcode');
  assert.deepEqual(nationalLookup('BR', '04028-001'), [-23.61, -46.66]);
  assert.deepEqual(nationalLookup('KR', '06234'), [37.495, 127.04]);
  assert.equal(pickZipTable(true, ['M12 4AA', 'M19 3BP'], { countries: ['GB', 'GB'] }).id, 'gb-postal');
  assert.equal(pickZipTable(true, ['06234'], { countries: ['KR'] }).unit, 'km');
  for (const n of ['r8-seoul-derma', 'r8-ardwick-gp', 'r8-clinica-vila-sp']) {
    const r = await build(n);
    assert.ok(!r.build.warnings.some(w => /sort by distance is off/.test(w)), `${n}: ${r.build.warnings.join(' | ')}`);
  }
  const gb = await build('r8-ardwick-gp');
  assert.match(read(gb.out, 'en-gb/find-a-clinic/index.html'), /data-alpha="1"[\s\S]*inputmode="text"/);
});
