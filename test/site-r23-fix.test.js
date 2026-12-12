// Round 23 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r23-site.md). No network, no worker, no model.
//   1. town names per language: a clinic or hotel takes its city (and district) once per site language plus other names
//      (old names, common spellings: Chittagong for Chattogram), in the brief and in the CMS editor; the finder search
//      matches all of them with case, accents and digits folded; a bad per-language city is a plain message, never a
//      raw TypeError;
//   2. a page for every location in every language (name, address, hours, phone, emergency line, map link, the request
//      or booking form for that place, MedicalClinic / Hotel JSON-LD), linked from the finder and the town index, in
//      the sitemap with hreflang; small (shared stylesheet); the gate checks a sample of them;
//   3. no builder note on a published page (the privacy text's "starting point … before the site goes live" lives on
//      the Review line only, until the owner confirms); the first Review list of a large network is 25 lines or fewer.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, sep } from 'node:path';
import os from 'node:os';
import puppeteer from 'puppeteer';
import { buildSite, gatePages, runQualityGate, serveStatic } from '../server/media/site-builder.js';
import { briefToSpec, CLINIC_STARTER } from '../server/media/site-spec.js';
import { STARTER_LINES, STARTER_KEYS } from '../server/media/site-starter-i18n.js';
import { searchNorm } from '../server/media/digits.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';
import * as cms from '../server/site-cms/index.js';

process.env.CHANDRA_SITE_MODEL = 'off';
const ROOT = mkdtempSync(join(process.env.CHANDRA_DATA_DIR || os.tmpdir(), 'site-r23-fix-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const clone = x => JSON.parse(JSON.stringify(x));
const DEV_WORDS = /server\/|spec\.|\bbrief\b|\.js\b|TypeError|Iterable|undefined|null|NaN|\[object/;
const walkFiles = d => readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walkFiles(p) : [p]; });
const htmlOf = d => walkFiles(d).filter(f => f.endsWith('.html'));
const isLocation = f => /^<!doctype html>\s*<html[^>]*\sdata-location[\s=>]/i.test(readFileSync(f, 'utf8').slice(0, 400));
const q = c => (/[",\r\n]/.test(c) ? `"${String(c).replace(/"/g, '""')}"` : String(c));
const csvOf = rows => ['key,english,current,context', ...rows.map(r => [r.key, r.english, r.current, r.context].map(q).join(','))].join('\r\n');
const ld = html => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
// the builder's note in any language it was ever written in (en, fr, es, de, it, nl, pt …): never on a live page
const NOTE = /starting point|before the site goes live|reviewed against|point de départ|avant la mise en ligne|punto de partida|antes de publicar la web|Ausgangspunkt|vor dem Livegang|punto di partenza|startpunt|ponto de partida/i;

// ── the audit's briefs (fictional businesses), from r23-site/briefs.mjs ─────────────────────────────────────────────
const addr = (street, city, postalCode, country, region) => ({ street, city, ...(postalCode ? { postalCode } : {}), country, ...(region ? { region } : {}) });
const NG = [
  ['Lagos', 'Lagos', '100001', 6.524, 3.379], ['Ikeja', 'Lagos', '100271', 6.601, 3.351], ['Ibadan', 'Oyo', '200001', 7.377, 3.947],
  ['Ògbómọ̀ṣọ́', 'Oyo', '210001', 8.133, 4.240], ['Ọ̀yọ́', 'Oyo', '211001', 7.851, 3.931], ['Abeokuta', 'Ogun', '110001', 7.145, 3.327],
  ['Ilé-Ifẹ̀', 'Osun', '220001', 7.482, 4.560], ['Ilorin', 'Kwara', '240001', 8.497, 4.542], ['Kano', 'Kano', '700001', 12.000, 8.517],
  ['Kaduna', 'Kaduna', '800001', 10.523, 7.440], ['Zaria', 'Kaduna', '810001', 11.085, 7.711], ['Abuja', 'FCT', '900001', 9.076, 7.399],
  ['Jos', 'Plateau', '930001', 9.897, 8.858], ['Sokoto', 'Sokoto', '840001', 13.006, 5.247], ['Maiduguri', 'Borno', '600001', 11.831, 13.151],
  ['Enugu', 'Enugu', '400001', 6.458, 7.548], ['Onitsha', 'Anambra', '434001', 6.149, 6.786], ['Owerri', 'Imo', '460001', 5.484, 7.035],
  ['Port Harcourt', 'Rivers', '500001', 4.815, 7.049], ['Calabar', 'Cross River', '540001', 4.958, 8.326], ['Benin City', 'Edo', '300001', 6.335, 5.627],
  ['Katsina', 'Katsina', '820001', 12.990, 7.601],
];
const SVC = [['family', 'pediatrics'], ['family', 'lab'], ['family', 'vaccinations'], ['family', 'womens'], ['family', 'dermatology']];
const ngClinics = n => Array.from({ length: n }, (_, i) => {
  const [city, region, pc, lat, lng] = NG[i % NG.length];
  return { id: `ng${i}`, name: `${city} ${Math.floor(i / NG.length) + 1}`, street: `${12 + i} Hospital Road`, city, region, postalCode: pc, country: 'NG', ...(i % 5 ? { geo: { lat: lat + (i % 7) * 0.004, lng: lng - (i % 3) * 0.004 } } : {}), services: SVC[i % 5] };
});
const BRIEFS = {
  nigeria: {
    vertical: 'clinic', brand: { name: 'Meridian Health Nigeria' }, locales: ['en', 'yo', 'ha'], siteUrl: 'https://www.meridianhealth.ng',
    requestUrl: 'https://appointments.meridianhealth.ng/request', emergencyNumber: '112',
    contact: { phone: '+234 1 555 0100', email: 'care@meridianhealth.ng', address: addr('12 Hospital Road', 'Lagos', '100001', 'NG', 'Lagos') },
    clinics: ngClinics(160), nearby: true,
  },
  bangladesh: {
    vertical: 'clinic', brand: { name: 'Meridian Bangladesh' }, locales: ['bn', 'en'],
    requestUrl: 'https://appointment.meridian-bd.com.bd/request', emergencyNumber: '৯৯৯', siteUrl: 'https://www.meridian-bd.com.bd',
    contact: { phone: '+880 2 5550 0100', address: addr('House 12, Road 5, Dhanmondi', 'Dhaka', '1205', 'BD') },
    clinics: [
      { id: 'dhanmondi', name: 'Dhanmondi', street: 'House 12, Road 5', city: 'Dhaka', district: 'Dhanmondi', postalCode: '1205', country: 'BD', geo: { lat: 23.746, lng: 90.376 }, services: ['family', 'pediatrics'] },
      { id: 'gulshan', name: 'Gulshan', street: 'Road 90, Gulshan 2', city: 'Dhaka', district: 'Gulshan', postalCode: '1212', country: 'BD', geo: { lat: 23.794, lng: 90.414 }, services: ['family', 'lab'] },
      { id: 'ctg', name: 'Agrabad', street: 'Agrabad C/A 7', city: 'Chattogram', postalCode: '4100', country: 'BD', geo: { lat: 22.325, lng: 91.812 }, services: ['family', 'vaccinations'] },
      { id: 'sylhet', name: 'Zindabazar', street: 'Zindabazar 3', city: 'Sylhet', postalCode: '3100', country: 'BD', services: ['family', 'womens'] },
      { id: 'khulna', name: 'Khulna Sadar', street: 'KDA Avenue 22', city: 'Khulna', postalCode: '9100', country: 'BD', services: ['family', 'dermatology'] },
    ],
    providers: [{ name: 'Dr. Nusrat Jahan', credentials: 'MBBS, FCPS (Medicine)', specialty: 'family', languages: ['bn', 'en'], clinic: 'dhanmondi' }],
    nearby: true,
  },
  egypt: {
    vertical: 'clinic', brand: { name: 'Meridian Misr' }, locales: ['ar', 'en'], siteUrl: 'https://www.meridian-eg.com',
    requestUrl: 'https://booking.meridian-eg.com/request', emergencyNumber: '١٢٣', emergencyNumberOverride: true,
    contact: { phone: '+20 2 2555 0100', address: addr('15 Tahrir Street', 'Cairo', '11511', 'EG') },
    clinics: [
      { id: 'tahrir', name: 'Tahrir', street: '15 Tahrir Street', city: 'Cairo', postalCode: '11511', country: 'EG', geo: { lat: 30.044, lng: 31.235 }, services: ['family', 'pediatrics'] },
      { id: 'dokki', name: 'Dokki', street: '4 Mossadak Street', city: 'Giza', postalCode: '12611', country: 'EG', geo: { lat: 30.038, lng: 31.212 }, services: ['family', 'lab'] },
      { id: 'alex', name: 'Smouha', street: '9 Victor Emmanuel Square', city: 'Alexandria', postalCode: '21615', country: 'EG', geo: { lat: 31.215, lng: 29.944 }, services: ['family', 'womens'] },
      { id: 'luxor', name: 'Luxor', street: '2 Corniche El Nile', city: 'Luxor', postalCode: '85951', country: 'EG', services: ['family', 'vaccinations'] },
    ],
    nearby: true,
  },
  croatia: {
    vertical: 'hotel', brand: { name: 'Aurelia Hrvatska', tagline: 'Stone houses on the Adriatic, a few rooms each.' },
    description: 'Four small hotels in Dubrovnik, Split, Hvar and Rovinj, each in a restored stone house near the sea.',
    locales: ['hr', 'en', 'it'], currency: 'EUR', bookingUrl: 'https://book.aurelia-hotels.hr/', siteUrl: 'https://www.aurelia-hotels.hr',
    contact: { phone: '+385 20 555 010', email: 'stay@aurelia-hotels.hr', address: addr('Ulica od Puča 8', 'Dubrovnik', '20000', 'HR') },
    properties: [
      { id: 'dubrovnik', name: 'Aurelia Stradun', city: 'Dubrovnik', country: 'HR' }, { id: 'split', name: 'Aurelia Peristil', city: 'Split', country: 'HR' },
      { id: 'hvar', name: 'Aurelia Hvar', city: 'Hvar', country: 'HR' }, { id: 'rovinj', name: 'Aurelia Rovinj', city: 'Rovinj', country: 'HR' },
    ],
  },
};
// Bangladesh with the towns named per language and Chattogram's old name, as the audit's fix asks
const bdPerLanguage = () => {
  const b = clone(BRIEFS.bangladesh);
  b.clinics[0].city = { bn: 'ঢাকা', en: 'Dhaka' };
  b.clinics[1].city = { bn: 'ঢাকা', en: 'Dhaka' };
  b.clinics[1].district = { bn: 'গুলশান', en: 'Gulshan' };
  b.clinics[2].city = { bn: 'চট্টগ্রাম', en: 'Chattogram' };
  b.clinics[2].aliases = ['Chittagong'];
  return b;
};
const finderItems = spec => spec.pages.flatMap(p => p.sections).find(s => s.type === 'clinicFinder').items;
const finderIn = (out, lang) => htmlOf(join(out, lang)).find(f => !isLocation(f) && /data-finder[\s>]/.test(readFileSync(f, 'utf8')));
const urlOf = (out, f) => '/' + f.slice(out.length + 1).split(sep).join('/').replace(/index\.html$/, '');

const built = {};
async function buildBrief(name, brief) {
  const img = join(ROOT, name, 'img'), out = join(ROOT, name, 'site');
  const { spec } = await briefToSpec(clone(brief), { imageDir: img, useModel: false });
  const t0 = Date.now();
  const report = await buildSite(clone(spec), { outDir: out, baseDir: img });
  built[name] = { spec, out, img, report, ms: Date.now() - t0 };
  return built[name];
}

// ── 1. town names per language ──────────────────────────────────────────────────────────────────────────────────────
test('a brief may name each town once per site language, plus other names; it builds cleanly and the pages show the town in their language', async () => {
  const { spec, out } = await buildBrief('bd-lang', bdPerLanguage());
  const items = finderItems(spec);
  assert.deepEqual(items.find(c => c.id === 'dhanmondi').address.city, { bn: 'ঢাকা', en: 'Dhaka' });
  assert.deepEqual(items.find(c => c.id === 'gulshan').address.district, { bn: 'গুলশান', en: 'Gulshan' });
  assert.ok(items.find(c => c.id === 'ctg').aliases.includes('Chittagong'), 'the old name is kept as another name');
  const bn = readFileSync(finderIn(out, 'bn'), 'utf8'), en = readFileSync(finderIn(out, 'en'), 'utf8');
  assert.match(bn, /<span class="finder-town">ঢাকা<\/span>/, 'the bn town index names Dhaka in Bengali');
  assert.match(en, /<span class="finder-town">Dhaka<\/span>/);
  // the city filter keeps one entry per town even when the default-language names are not Latin
  const opts = /data-filter-city[^>]*>([\s\S]*?)<\/select>/.exec(bn)?.[1] || '';
  const values = [...opts.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(values).size, values.length, 'no two towns share a filter value');
  assert.equal(values.length, 4, `Dhaka, Chattogram, Sylhet and Khulna: ${values.join(', ')}`);
});

test('a bad per-language town name is a plain message, never a crash', async () => {
  const bad = [
    c => { c.city = { bn: 42, en: 'Dhaka' }; },
    c => { c.city = ['Dhaka']; },
    c => { c.city = { 'not a language!': 'Dhaka' }; },
    c => { c.city = {}; },
    c => { c.aliases = 'Dacca'; c.city = 'Dhaka'; },
    c => { c.aliases = ['x'.repeat(300)]; },
    c => { c.district = { bn: { text: 1 } }; },
  ];
  for (const [i, f] of bad.entries()) {
    const b = clone(BRIEFS.bangladesh); f(b.clinics[0]);
    await assert.rejects(briefToSpec(b, { imageDir: join(ROOT, 'bad', String(i)), useModel: false }), e => {
      assert.equal(e.name, 'SiteBuildError', `case ${i}: ${e.stack}`);
      assert.ok(Array.isArray(e.messages) && e.messages.length, `case ${i}: plain messages`);
      for (const m of e.messages) { assert.doesNotMatch(m, DEV_WORDS, `case ${i}: ${m}`); assert.match(m, /Dhanmondi/, `case ${i} names the clinic: ${m}`); }
      return true;
    });
  }
  // a hotel's city too
  const h = clone(BRIEFS.croatia); h.properties[1].city = { hr: ['Split'] };
  await assert.rejects(briefToSpec(h, { imageDir: join(ROOT, 'bad', 'h'), useModel: false }), e => e.name === 'SiteBuildError' && e.messages.every(m => !DEV_WORDS.test(m)) && e.messages.some(m => /Aurelia Peristil/.test(m)));
  // the CMS shows the same plain sentence
  await assert.rejects(cms.createSiteFromBrief('r23-bad-' + Date.now(), (() => { const b = clone(BRIEFS.bangladesh); b.clinics[0].city = { bn: 42 }; return b; })(), { useModel: false }), e => e.status === 400 && !DEV_WORDS.test(e.message));
  // a city per language for a language the site does not have is another name (an alias), not an error
  const b = clone(BRIEFS.bangladesh); b.clinics[3].city = { en: 'Sylhet', bn: 'সিলেট', hi: 'सिलहट' };
  const { spec } = await briefToSpec(b, { imageDir: join(ROOT, 'bad', 'ok'), useModel: false });
  const s = finderItems(spec).find(c => c.id === 'sylhet');
  assert.deepEqual(s.address.city, { bn: 'সিলেট', en: 'Sylhet' });
  assert.ok(s.aliases.includes('सिलहट'));
});

const visibleIds = tab => tab.$$eval('[data-finder] [data-clinic]', lis => lis.filter(li => !li.hidden).map(li => li.id.replace(/^clinic-/, '')));
async function search(tab, value) {
  await tab.$eval('[data-finder-search] input', (i, v) => { i.value = v; }, value);
  await tab.$eval('[data-finder-search]', f => f.requestSubmit());
  return visibleIds(tab);
}

test('finder: native-script names and old names find their town first, on every language\'s page (Bangladesh, Egypt)', async () => {
  if (!built['bd-lang']) await buildBrief('bd-lang', bdPerLanguage());
  await buildBrief('bd-plain', BRIEFS.bangladesh);
  await buildBrief('eg-plain', BRIEFS.egypt);
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  const servers = [];
  try {
    const open = async (name, lang) => { const { out } = built[name]; const srv = await serveStatic(out); servers.push(srv); const tab = await browser.newPage(); await tab.goto(srv.origin + urlOf(out, finderIn(out, lang)), { waitUntil: 'load' }); return tab; };
    for (const name of ['bd-lang', 'bd-plain']) for (const lang of ['bn', 'en']) {
      const tab = await open(name, lang);
      const dhaka = await search(tab, 'ঢাকা');
      assert.deepEqual(new Set(dhaka.slice(0, 2)), new Set(['dhanmondi', 'gulshan']), `${name} /${lang}/ ঢাকা: ${dhaka}`);
      for (const v of ['chittagong', 'CHITTAGONG', 'Chattogram', 'চট্টগ্রাম']) assert.equal((await search(tab, v))[0], 'ctg', `${name} /${lang}/ ${v}`);
      assert.equal((await search(tab, 'dhaka'))[0] === 'dhanmondi' || (await search(tab, 'dhaka'))[0] === 'gulshan', true);
      assert.equal((await search(tab, '১২১২'))[0], 'gulshan', 'Bengali digits still fold to the postcode');
      await tab.close();
    }
    const bdl = await open('bd-lang', 'bn');
    assert.equal((await search(bdl, 'গুলশান'))[0], 'gulshan', 'a district named in Bengali');
    for (const lang of ['ar', 'en']) {
      const tab = await open('eg-plain', lang);
      assert.equal((await search(tab, 'القاهرة'))[0], 'tahrir', `/${lang}/ القاهرة`);
      assert.equal((await search(tab, 'الإسكندرية'))[0], 'alex', `/${lang}/ الإسكندرية`);
      assert.equal((await search(tab, 'cairo'))[0], 'tahrir');
      await tab.close();
    }
  } finally { await browser.close(); for (const s of servers) await s.close(); }
});

test('CMS: the clinic editor takes the town per language and other names; the finder searches them', async () => {
  const slug = 'r23-bd-cms-' + Date.now();
  await cms.createSiteFromBrief(slug, clone(BRIEFS.bangladesh), { by: 'owner', useModel: false });
  const it = cms.getSite(slug).collections.clinics.find(c => c.id === 'sylhet');
  assert.ok(it, 'the Sylhet clinic is a CMS item');
  // only the Bengali name is typed: the other language keeps the name it had
  const saved = cms.saveItem(slug, 'clinics', 'sylhet', { ...it.data, address: { ...it.data.address, city: { bn: 'সিলেট' } }, aliases: ['Srihatta', ' Silhet '] }, { by: 'owner' });
  assert.deepEqual(saved.data.address.city, { bn: 'সিলেট', en: 'Sylhet' });
  assert.deepEqual(saved.data.aliases, ['Srihatta', 'Silhet']);
  assert.throws(() => cms.saveItem(slug, 'clinics', 'sylhet', { ...it.data, aliases: [42] }, { by: 'owner' }), e => e.status === 400 && !DEV_WORDS.test(e.message));
  assert.throws(() => cms.saveItem(slug, 'clinics', 'sylhet', { ...it.data, address: { ...it.data.address, city: { bn: 7 } } }, { by: 'owner' }), e => e.status === 400 && !DEV_WORDS.test(e.message));
  const pv = await cms.preview(slug);
  const bn = readFileSync(finderIn(pv.build.outDir, 'bn'), 'utf8');
  const dq = /id="clinic-sylhet"[^>]*data-q="([^"]+)"/.exec(bn)?.[1] || '';
  for (const n of ['সিলেট', 'Sylhet', 'Srihatta', 'Silhet']) assert.ok(dq.split('|').includes(searchNorm(n)), `${n} in ${dq}`);
  assert.match(bn, /<span class="finder-town">সিলেট<\/span>/);
  // the panel's editor: one City field per site language, a district field and an "other names" field
  const jsx = readFileSync(new URL('../client/src/panels/SiteCms.jsx', import.meta.url), 'utf8');
  assert.match(jsx, /id="c-city" label=\{`City \(\$\{lang\}\)`\}/);
  assert.match(jsx, /id="c-district"/);
  assert.match(jsx, /id="c-aliases"/);
  assert.match(jsx, /id="h-city" label=\{`City \(\$\{lang\}\)`\}/);
});

// ── 2. a page for every location ────────────────────────────────────────────────────────────────────────────────────
test('location pages: one per clinic and language for 160 Nigerian clinics, linked, in the sitemap, small, built fast', async () => {
  // time and memory of brief → built site in a process of its own (this one carries the earlier tests' heap)
  const dir = join(ROOT, 'ng-solo');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'brief.json'), JSON.stringify(BRIEFS.nigeria));
  const lib = new URL('../server/media/', import.meta.url).href;
  writeFileSync(join(dir, 'run.mjs'), `import { readFileSync } from 'node:fs';
const { briefToSpec } = await import(${JSON.stringify(lib + 'site-spec.js')});
const { buildSite } = await import(${JSON.stringify(lib + 'site-builder.js')});
let peak = 0; const tick = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 25);
const t0 = Date.now();
const { spec } = await briefToSpec(JSON.parse(readFileSync(${JSON.stringify(join(dir, 'brief.json'))}, 'utf8')), { imageDir: ${JSON.stringify(join(dir, 'img'))}, useModel: false });
const t1 = Date.now();
const r = await buildSite(spec, { outDir: ${JSON.stringify(join(dir, 'site'))}, baseDir: ${JSON.stringify(join(dir, 'img'))} });
clearInterval(tick); peak = Math.max(peak, process.memoryUsage().rss);
console.log(JSON.stringify({ briefMs: t1 - t0, buildMs: Date.now() - t1, totalMs: Date.now() - t0, peakMB: Math.round(peak / 1048576), loc: r.locationPages }));
process.exit(0);
`);
  const solo = JSON.parse(execFileSync(process.execPath, [join(dir, 'run.mjs')], { env: { ...process.env, CHANDRA_SITE_MODEL: 'off' }, encoding: 'utf8' }).trim().split('\n').at(-1));
  assert.equal(solo.loc, 480);
  assert.ok(solo.buildMs < 30_000, `the build took ${solo.buildMs} ms (brief to site ${solo.totalMs} ms)`);
  assert.ok(solo.peakMB < 600, `peak memory ${solo.peakMB} MB`);
  const { out, spec } = await buildBrief('ng', BRIEFS.nigeria);
  const all = htmlOf(out), locs = all.filter(isLocation);
  assert.equal(locs.length, 480, '160 clinics × 3 languages');
  for (const l of ['en', 'yo', 'ha']) assert.equal(locs.filter(f => f.startsWith(join(out, l) + sep)).length, 160, l);
  // small pages: the stylesheet is shared, not repeated in each page
  const sizes = locs.map(f => statSync(f).size).sort((a, b) => a - b);
  assert.ok(sizes[sizes.length - 1] < 24 * 1024, `largest location page ${sizes.at(-1)} bytes`);
  const css = walkFiles(join(out, 'assets')).filter(f => /site-[0-9a-f]+\.css$/.test(f));
  assert.equal(css.length, 1, 'one shared stylesheet');

  // one page: everything a visitor needs at that clinic
  const ng0 = finderItems(spec).find(c => c.id === 'ng0');
  const page = locs.find(f => f.startsWith(join(out, 'en') + sep) && readFileSync(f, 'utf8').includes('data-clinic-page="ng0"'));
  assert.ok(page, 'the en page of clinic ng0');
  const html = readFileSync(page, 'utf8');
  assert.match(html, /<link rel="stylesheet" href="[^"]*assets\/site-[0-9a-f]+\.css">/);
  assert.doesNotMatch(html, /<style>[^<]{2000,}<\/style>/, 'no full stylesheet inline');
  assert.match(html, new RegExp(`<h1[^>]*>${ng0.name.en ?? ng0.name}</h1>`));
  assert.match(html, /<address>12 Hospital Road/);
  assert.match(html, /<ul class="hours">/);
  assert.match(html, /href="tel:\+23415550100"/);
  assert.match(html, /If this is an emergency, call 112\./, 'the emergency line');
  assert.match(html, /href="https:\/\/www\.openstreetmap\.org\/search\?query=|href="https:\/\/www\.google\.com\/maps\/(dir|search)\//, 'a map link');
  assert.match(html, /<form class="bform" data-request[^>]*action="https:\/\/appointments\.meridianhealth\.ng\/request"/, 'the request form');
  assert.match(html, /<select[^>]*data-prefill="clinic"[^>]*><option value="ng0" selected>/, 'this clinic is chosen in the form');
  const canonical = /<link rel="canonical" href="([^"]+)">/.exec(html)[1];
  const clinicLd = ld(html).find(x => x['@type'] === 'MedicalClinic');
  assert.ok(clinicLd, 'MedicalClinic JSON-LD');
  assert.equal(clinicLd.url, canonical);
  assert.equal(clinicLd.address.streetAddress, '12 Hospital Road');
  assert.ok(clinicLd.openingHoursSpecification?.length);
  assert.ok(ld(html).some(x => x['@type'] === 'BreadcrumbList' && x.itemListElement.length === 3), 'Home › Clinics › this clinic');
  for (const l of ['en', 'yo', 'ha', 'x-default']) assert.match(html, new RegExp(`<link rel="alternate" hreflang="${l}" href="https://www\\.meridianhealth\\.ng/`));

  // linked from the finder results and from the town index
  const finder = readFileSync(finderIn(out, 'en'), 'utf8');
  const rel = page.slice(join(out, 'en').length + 1).split(sep).join('/').replace(/index\.html$/, '');
  const fromFinder = rel.split('/').slice(1).join('/');   // relative to the finder page's folder
  const cards = /<ul class="clinics">([\s\S]*?)<\/ul><nav class="finder-places"/.exec(finder)?.[1] || '';
  assert.match(cards, new RegExp(`<h3><a href="${fromFinder}">`), 'the card links its page');
  const index = /<nav class="finder-places"[\s\S]*?<\/nav>/.exec(finder)?.[0] || '';
  assert.match(index, new RegExp(`href="${fromFinder}"`), 'the town index links the page');
  assert.equal((cards.match(/<h3><a href="/g) || []).length, 160);

  // the sitemap lists them with every language and x-default
  const sm = readFileSync(join(out, 'sitemap.xml'), 'utf8');
  const urls = sm.match(/<url>[\s\S]*?<\/url>/g) || [];
  const base = spec.pages.length * 3;
  assert.equal(urls.length, base + 480);
  const locUrl = urls.find(u => u.includes(`<loc>${canonical}</loc>`));
  assert.ok(locUrl, 'the page is in the sitemap');
  assert.equal((locUrl.match(/hreflang="/g) || []).length, 4);

  // the gate checks a sample of them (one template), never all 480
  const g = gatePages(out);
  assert.equal(g.locationTotal, 480);
  assert.ok(g.pages.length <= spec.pages.length * 3 + 9, `${g.pages.length} pages`);
  for (const l of ['en', 'yo', 'ha']) assert.ok(g.pages.some(p => p.startsWith(`/${l}/`) && g.location.includes(p)), `a ${l} location page is checked`);
});

test('location pages pass the gate: Lighthouse ≥ 98, axe 0, no sideways scroll at 320/375 px (Nigeria sample)', async () => {
  if (!built.ng) await buildBrief('ng', BRIEFS.nigeria);
  const { out } = built.ng;
  const g = gatePages(out);
  const sample = g.location.slice(0, 3);
  const lhPage = sample[0];
  const r = await runQualityGate(out, { pages: sample, lighthousePages: [lhPage], layout: false, thresholds: { performance: 98, accessibility: 98, 'best-practices': 98, seo: 98 }, retryPauseMs: 500 });
  assert.equal(r.axe.violations, 0, JSON.stringify(r.axe.list));
  assert.equal(r.overflow.list.length, 0, JSON.stringify(r.overflow.list));
  const s = r.lighthouse.runs[0].scores;
  for (const k of Object.keys(s)) assert.ok(s[k] >= 98, `${k} ${s[k]} on ${lhPage}`);
  assert.deepEqual(r.failures, []);
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  const srv = await serveStatic(out);
  try {
    const tab = await browser.newPage();
    for (const width of [320, 375]) {
      await tab.setViewport({ width, height: 800 });
      for (const p of sample) {
        await tab.goto(srv.origin + encodeURI(p), { waitUntil: 'load' });
        const m = await tab.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
        assert.ok(m[0] <= m[1] + 1, `${p} at ${width}: ${m}`);
      }
    }
  } finally { await browser.close(); await srv.close(); }
});

test('hotel group: a page per property and language with Hotel data and the booking form for that house (Croatia)', async () => {
  const { out } = await buildBrief('hr', BRIEFS.croatia);
  const locs = htmlOf(out).filter(isLocation);
  assert.equal(locs.length, 12, '4 houses × 3 languages');
  const page = locs.find(f => f.startsWith(join(out, 'en') + sep) && readFileSync(f, 'utf8').includes('data-property-page="split"'));
  const html = readFileSync(page, 'utf8');
  assert.match(html, /<h1[^>]*>Aurelia Peristil<\/h1>/);
  const hotel = ld(html).find(x => x['@type'] === 'Hotel' && x.name === 'Aurelia Peristil');
  assert.ok(hotel && hotel.url === /<link rel="canonical" href="([^"]+)">/.exec(html)[1], 'Hotel JSON-LD with the page address');
  assert.match(html, /<form class="bform" data-booking[^>]*action="https:\/\/book\.aurelia-hotels\.hr\/"/);
  assert.match(html, /<select[^>]*data-property[^>]*><option value="SPLIT" selected>/, 'this house is chosen');
  assert.match(html, /href="tel:\+38520555010"/);
  const hotels = readFileSync(htmlOf(join(out, 'en')).find(f => !isLocation(f) && /id="property-split"/.test(readFileSync(f, 'utf8'))), 'utf8');
  assert.match(hotels, /<h3><a href="[^"]+">Aurelia Peristil<\/a><\/h3>/, 'the hotels list links the page');
});

// ── 3. builder notes and the Review list ────────────────────────────────────────────────────────────────────────────
test('the privacy text carries no builder note in any language; the note is on its Review line until the owner confirms', async () => {
  for (const [l, v] of Object.entries(CLINIC_STARTER.privacyBody)) assert.doesNotMatch(v, NOTE, l);
  for (const [l, v] of Object.entries(CLINIC_STARTER.privacyBody)) assert.ok(!String(v).includes('\n\n'), `${l}: one paragraph, the note is gone`);
  assert.doesNotMatch(STARTER_KEYS.get('k.privacyBody'), NOTE);
  for (const [l, lines] of Object.entries(STARTER_LINES)) if (lines.get('k.privacyBody')) {
    assert.ok(!lines.get('k.privacyBody').includes('\n\n'), `${l}: the privacy text is one paragraph`);
    assert.doesNotMatch(lines.get('k.privacyBody'), /\bv\.\w+=/, `${l}: the next line was not joined to it`);
  }
  const slug = 'r23-bd-note-' + Date.now();
  await cms.createSiteFromBrief(slug, clone(BRIEFS.bangladesh), { by: 'owner', useModel: false });
  const line = cms.getSite(slug).review.find(r => r.kind === 'placeholder' && /What we collect and why/.test(r.message || ''));
  assert.ok(line, 'the privacy text has its Review line');
  assert.match(line.message, /starting point/);
  assert.match(line.message, /before the site goes live/);
  assert.equal(line.action.type, 'confirm');
  // the owner path to a release: translations, every Review line, publish (the real path, gate without Lighthouse)
  const units = cms.translationUnits(slug, 'bn');
  const filled = csvOf(units.map(u => ({ ...u, current: `বাংলা ${u.english}` })));
  cms.importTranslations(slug, 'bn', { format: 'csv', content: filled, apply: true }, { by: 'owner' });
  for (let pass = 0; pass < 3; pass++) for (const r of cms.getSite(slug).review) {
    if (r.action?.type !== 'confirm') continue;
    if (r.group) cms.confirmPlaceholder(slug, { items: r.items.map(x => ({ collection: x.collection, id: x.id, path: x.path })), field: r.field }, { by: 'owner' });
    else cms.confirmPlaceholder(slug, { collection: r.collection, id: r.id, path: r.path }, { by: 'owner' });
  }
  assert.ok(!cms.getSite(slug).review.some(r => NOTE.test(r.message || '')), 'confirmed: the note is gone from the list');
  assert.deepEqual(cms.getSite(slug).blocking.map(b => b.message), []);
  const pub = await cms.publish(slug, { gate: { lighthouse: false }, requestedBy: 'owner' });
  const files = walkFiles(pub.deploy.siteDir).filter(f => /\.(html|xml|txt|json|js|css)$/.test(f));
  assert.ok(files.length > 10);
  for (const f of files) if (!f.endsWith('site.json')) assert.doesNotMatch(readFileSync(f, 'utf8'), NOTE, f);
  const privacy = files.filter(f => /privacy|গোপনীয়তা/i.test(f) || /What we collect and why|বাংলা What we collect/.test(readFileSync(f, 'utf8'))).filter(f => f.endsWith('.html'));
  assert.ok(privacy.length >= 2, 'the privacy pages were published');
});

test('Review list: the first list for 160 clinics is 25 lines or fewer, grouped per language and per field; grouped messages read right', async () => {
  const slug = 'r23-ng-review-' + Date.now();
  await cms.createSiteFromBrief(slug, clone(BRIEFS.nigeria), { by: 'owner', useModel: false });
  const s = cms.getSite(slug);
  assert.ok(s.review.length <= 25, `${s.review.length} lines: ${JSON.stringify(s.review.map(r => r.kind))}`);
  assert.ok(!s.review.some(r => r.kind === 'translate' && !r.group), 'no line per untranslated text on a large site');
  for (const l of ['yo', 'ha']) {
    const lines = s.review.filter(r => r.kind === 'language' && r.locale === l);
    assert.equal(lines.length, 1, `one line for ${l}`);
    assert.ok(lines[0].count >= 600, `${l}: ${lines[0].count}`);
    assert.equal(lines[0].action.type, 'translations');
    assert.ok(Array.isArray(lines[0].texts) && lines[0].texts.length > 0 && lines[0].texts.length <= 50, 'a sample of the texts, each with its place');
    assert.ok(lines[0].texts.every(x => x.path && typeof x.text === 'string'));
  }
  // grouped messages: no "The all details …", no singular noun with "are"
  const msgs = [...s.review.map(r => r.message), ...s.blocking.map(b => b.message)];
  for (const m of msgs) {
    assert.doesNotMatch(m, /\bThe all\b/i, m);
    assert.doesNotMatch(m, /\bThe (description|name|text|answer|bio|price|size|occupancy|reply time|opening hours|services) of \d+ items[^.]*\bare samples/, m);
  }
  const hours = s.review.find(r => r.group && r.field === 'hours');
  assert.ok(hours && hours.items.length === 160);
  assert.match(hours.message, /^160 items have sample opening hours we filled in\./);
  // Croatia: grouped lines per field read right too
  const hs = 'r23-hr-review-' + Date.now();
  await cms.createSiteFromBrief(hs, clone(BRIEFS.croatia), { by: 'owner', useModel: false });
  const h = cms.getSite(hs);
  for (const r of h.review.filter(x => x.group)) assert.match(r.message, /^(\d+ items have (a )?sample [a-z ]+ we filled in|All the details of \d+ items are samples we filled in)\./, r.message);
  for (const b of h.blocking.filter(x => x.kind === 'placeholder')) assert.doesNotMatch(b.message, /\bThe (description|answer|name) of \d+ items/, b.message);
});
