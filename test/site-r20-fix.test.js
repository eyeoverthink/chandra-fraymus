// Round 20 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r20-site.md). No network, no worker, no model.
//   1. Hebrew (right to left), Tamil, isiZulu and Afrikaans interface and starter strings: with the model off the
//      audit's Israel and South Africa briefs and a Tamil India build show 0 untranslated starter strings, and the four
//      locales are marked as written by the builder (native review recommended) in the code and the owner review list;
//   2. postcode search for India (6-digit PIN), Israel (7 digits) and South Africa (4 digits), with native digits folded
//      (४००००१ reads as 400001), a valid range per table, every clinic reachable (no 60-item cap) and no doubled brand
//      in clinic names ("Meridian Health India Meridian Mumbai 1");
//   3. every refusal or review message the site owner sees in the CMS is in plain words (no file names, spec. paths,
//      "brief" or .js), with the developer line kept in a separate detail field;
//   4. bidirectional control characters in names and titles, private / internal TLDs as form targets, and emergency
//      numbers that are not plain digits (*101) are refused with plain messages.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import puppeteer from 'puppeteer';
import { buildSite, localeProblems, publishProblems, serveStatic, UI_STRINGS } from '../server/media/site-builder.js';
import { briefToSpec, CLINIC_STARTER } from '../server/media/site-spec.js';
import * as uiStrings from '../server/media/site-ui-strings.js';
import { STARTER_KEYS, STARTER_LINES, CLINIC_COUNT, starterKeyOf } from '../server/media/site-starter-i18n.js';
import * as postal from '../server/media/postal-centroids.js';
import { checkEmergencyNumber } from '../server/media/emergency-numbers.js';
import { publicUrlProblem } from '../server/media/public-url.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';

process.env.CHANDRA_SITE_MODEL = 'off';
const ROOT = mkdtempSync(join(process.env.CHANDRA_DATA_DIR || os.tmpdir(), 'site-r20-fix-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const clone = x => JSON.parse(JSON.stringify(x));
const DEV_WORDS = /server\/|spec\.|\bbrief\b|\.js\b/;
const NEW = ['he', 'ta', 'zu', 'af'];

// ── the audit's briefs (fictional businesses, .example domains), copied from r20-site/briefs.mjs ─────────────────────
const addr = (street, city, postalCode, country, region) => ({ street, city, postalCode, country, ...(region ? { region } : {}) });
const IN_CITIES = [
  ['Mumbai', '400001', 18.938, 72.835, 'Maharashtra'], ['Mumbai', '400050', 19.06, 72.83, 'Maharashtra'], ['Pune', '411001', 18.52, 73.856, 'Maharashtra'],
  ['Delhi', '110001', 28.632, 77.219, 'Delhi'], ['Delhi', '110017', 28.53, 77.21, 'Delhi'], ['Gurugram', '122001', 28.459, 77.026, 'Haryana'],
  ['Bengaluru', '560001', 12.976, 77.603, 'Karnataka'], ['Bengaluru', '560034', 12.935, 77.624, 'Karnataka'], ['Chennai', '600001', 13.09, 80.287, 'Tamil Nadu'],
  ['Chennai', '600040', 13.085, 80.21, 'Tamil Nadu'], ['Coimbatore', '641001', 11.0, 76.96, 'Tamil Nadu'], ['Madurai', '625001', 9.925, 78.12, 'Tamil Nadu'],
  ['Hyderabad', '500001', 17.385, 78.486, 'Telangana'], ['Kolkata', '700001', 22.572, 88.363, 'West Bengal'], ['Ahmedabad', '380001', 23.022, 72.571, 'Gujarat'],
  ['Jaipur', '302001', 26.912, 75.787, 'Rajasthan'], ['Lucknow', '226001', 26.847, 80.946, 'Uttar Pradesh'], ['Kochi', '682001', 9.931, 76.267, 'Kerala'],
  ['Bhopal', '462001', 23.259, 77.412, 'Madhya Pradesh'], ['Chandigarh', '160017', 30.741, 76.779, 'Chandigarh'],
];
const SVC = [['family', 'pediatrics'], ['family', 'lab'], ['family', 'dermatology'], ['family', 'vaccinations'], ['family', 'womens']];
const clinics120 = Array.from({ length: 120 }, (_, i) => {
  const [city, pc, lat, lng, region] = IN_CITIES[i % IN_CITIES.length];
  return { id: `in${i}`, name: `Meridian ${city} ${i + 1}`, street: `${i + 1} MG Road`, city, region, postalCode: pc, country: 'IN', ...(i % 2 === 0 ? { geo: { lat: lat + (i % 7) * 0.003, lng } } : {}), services: SVC[i % 5] };
});
const BRIEFS = {
  india: {
    vertical: 'clinic', brand: { name: 'Meridian Health India' }, locales: ['en', 'hi', 'ta'], requestUrl: 'https://appointments.meridian-in.example/new',
    emergencyNumber: '112', contact: { phone: '+91 22 0000 0000', address: addr('1 MG Road', 'Mumbai', '400001', 'IN', 'Maharashtra') },
    clinics: clinics120, providers: [{ name: 'Dr. Ananya Rao', credentials: 'MBBS, MD (Family Medicine)', specialty: 'family', languages: ['en', 'hi', 'ta'], clinic: 'in0' }], nearby: true,
  },
  israel: {
    vertical: 'clinic', brand: { name: 'Meridian Israel' }, locales: ['he', 'ar', 'ru', 'en'], requestUrl: 'https://tor.meridian-il.example/request',
    emergencyNumber: '101', contact: { phone: '+972 3 000 0000', address: addr('Rothschild Blvd 1', 'Tel Aviv-Yafo', '6688101', 'IL') },
    clinics: [
      { id: 'tlv', name: 'Tel Aviv', street: 'Rothschild Blvd 1', city: 'Tel Aviv-Yafo', postalCode: '6688101', country: 'IL', services: ['family', 'pediatrics'] },
      { id: 'hfa', name: 'Haifa', street: 'HaNassi Ave 10', city: 'Haifa', postalCode: '3463401', country: 'IL', services: ['family', 'lab'] },
      { id: 'naz', name: 'Nazareth', street: 'Paulus VI St 20', city: 'Nazareth', postalCode: '1610001', country: 'IL', services: ['family', 'womens'] },
      { id: 'bsh', name: 'Beersheba', street: 'Rager Blvd 5', city: 'Beersheba', postalCode: '8410501', country: 'IL', services: ['family', 'vaccinations'] },
    ],
    providers: [{ name: 'Dr. Noa Levi', credentials: 'MD, family medicine', specialty: 'family', languages: ['he', 'en', 'ru'], clinic: 'tlv' }, { name: 'Dr. Rami Haddad', credentials: 'MD, paediatrics', specialty: 'pediatrics', languages: ['ar', 'he'], clinic: 'naz' }],
    nearby: true,
  },
  southafrica: {
    vertical: 'clinic', brand: { name: 'Meridian Klinieke' }, locales: ['en', 'af', 'zu'], requestUrl: 'https://booking.meridian-za.example/',
    contact: { phone: '+27 21 000 0000', address: addr('1 Long Street', 'Cape Town', '8001', 'ZA', 'Western Cape') },
    clinics: [
      { id: 'cpt', name: 'Cape Town', street: '1 Long Street', city: 'Cape Town', postalCode: '8001', country: 'ZA', services: ['family', 'lab'] },
      { id: 'stb', name: 'Stellenbosch', street: '5 Dorp Street', city: 'Stellenbosch', postalCode: '7600', country: 'ZA', services: ['family', 'pediatrics'] },
      { id: 'dbn', name: 'Durban', street: '12 Florida Road', city: 'Durban', postalCode: '4001', country: 'ZA', services: ['family', 'vaccinations'] },
    ],
    nearby: true,
  },
  // a hotel in Hebrew, Afrikaans, isiZulu and Tamil (the hotel starter copy in the four new languages)
  hotel: {
    vertical: 'hotel', brand: { name: 'Aurelia Coast', tagline: 'A small hotel by the sea.' }, description: 'A small hotel by the sea.',
    locales: ['en', 'he', 'af', 'zu', 'ta'], currency: 'ZAR', bookingUrl: 'https://book.aurelia-coast.example/',
    contact: { phone: '+27 21 000 0001', email: 'stay@aurelia-coast.example', address: addr('2 Beach Road', 'Hermanus', '7200', 'ZA') },
    rooms: [{ type: 'sea-view room', price: { from: 1800 }, sleeps: 2, sizeM2: 28 }, { type: 'garden room', price: { from: 1400 }, sleeps: 2, sizeM2: 24 }],
  },
};

const built = {};
async function build(name) {
  if (built[name]) return built[name];
  const dir = join(ROOT, name);
  const { spec } = await briefToSpec(clone(BRIEFS[name]), { imageDir: join(dir, 'img'), useModel: false });
  await buildSite(clone(spec), { outDir: join(dir, 'site'), baseDir: join(dir, 'img') });
  built[name] = { spec, out: join(dir, 'site'), img: join(dir, 'img') };
  return built[name];
}
const untranslatedOf = spec => {
  const codes = (spec.locales || []).map(l => (typeof l === 'string' ? l : l.code));
  const loc = localeProblems({ ...spec, locales: codes.map(c => ({ code: c })) });
  const by = {}, starter = {};
  for (const u of loc.untranslated) { by[u.locale] = (by[u.locale] || 0) + 1; if (starterKeyOf(u.text)) starter[u.locale] = (starter[u.locale] || 0) + 1; }
  return { by, starter, list: loc.untranslated };
};

// ── 1. the four new languages ──────────────────────────────────────────────────────────────────────────────────────
const varsOf = s => [...String(s).matchAll(/\{(\w+)\}/g)].map(x => x[1]).sort().join(',');
test('he, ta, zu and af have every interface key (with the same {vars}) and every starter line', () => {
  const en = UI_STRINGS.en;
  for (const l of NEW) {
    const ui = UI_STRINGS[l];
    assert.ok(ui, `no interface table for ${l}`);
    const missing = Object.keys(en).filter(k => typeof ui[k] !== 'string' || !ui[k].trim());
    assert.deepEqual(missing, [], `${l} interface keys missing`);
    const badVars = Object.keys(en).filter(k => varsOf(ui[k]) !== varsOf(en[k]));
    assert.deepEqual(badVars, [], `${l} interface {vars} differ`);
    for (const k of ['errSummary', 'errFieldRequired', 'errEmail', 'errPhone', 'errConsent', 'errDateMin', 'zipAmbiguous', 'zipPrimary', 'zipPrimaryOther', 'distanceUnknown']) assert.ok(ui[k], `${l}.${k}`);
    const lines = STARTER_LINES[l];
    assert.ok(lines, `no starter copy for ${l}`);
    const absent = [...STARTER_KEYS.keys()].filter(k => !lines.get(k));
    assert.deepEqual(absent, [], `${l} starter keys missing`);
    const mism = [...STARTER_KEYS].filter(([k, v]) => varsOf(lines.get(k)) !== varsOf(v)).map(([k]) => k);
    assert.deepEqual(mism, [], `${l} starter {vars} differ`);
    assert.ok(CLINIC_COUNT[l]?.other?.includes('{n}'), `${l} clinic count`);
    assert.ok(uiStrings.pickLocale(CLINIC_STARTER.footerNote, l)?.includes('{emergency}'), `${l} emergency footer`);
    assert.ok(uiStrings.pickLocale(CLINIC_STARTER.notice, l)?.includes('{emergency}'), `${l} request notice`);
    assert.ok(uiStrings.pickLocale(uiStrings.SAMPLE_EXTRA, l)?.badge, `${l} preview notes`);
    assert.ok(uiStrings.pickLocale(uiStrings.AREA_UI, l)?.areaSorted, `${l} area status`);
  }
});

test('the four new locales are marked as written by the builder, native review recommended', () => {
  assert.deepEqual([...uiStrings.BUILDER_WRITTEN_LOCALES].sort(), [...NEW].sort());
  const src = readFileSync(new URL('../server/media/site-ui-strings.js', import.meta.url), 'utf8');
  assert.match(src, /written by the builder; native review recommended/);
});

test('Israel brief (he, ar, ru, en) with the model off: 0 untranslated strings, Hebrew interface, right to left', async () => {
  const { spec, out } = await build('israel');
  const u = untranslatedOf(spec);
  assert.deepEqual(u.by, {}, JSON.stringify(u.list.slice(0, 8)));
  assert.deepEqual(spec.uiNeedsTranslation || [], []);
  const home = readFileSync(join(out, 'he', 'index.html'), 'utf8');
  assert.match(home, /<html[^>]*lang="he"[^>]*dir="rtl"|<html[^>]*dir="rtl"[^>]*lang="he"/);
  assert.doesNotMatch(home, /\[EN\]/);
  const req = readFileSync(join(out, 'he', 'בקשת-תור', 'index.html'), 'utf8');   // round 20 review: native-script slug
  assert.ok(req.includes(UI_STRINGS.he.errSummary), 'the he error summary is Hebrew');
  assert.ok(!req.includes('Please check these fields'), 'no English error text on the he page');
});

test('South Africa brief (en, af, zu) and the Tamil India build: 0 untranslated starter strings', async () => {
  const za = await build('southafrica');
  const uz = untranslatedOf(za.spec);
  assert.deepEqual(uz.by, {}, JSON.stringify(uz.list.slice(0, 8)));
  assert.deepEqual(za.spec.uiNeedsTranslation || [], []);
  const india = await build('india');
  const ui = untranslatedOf(india.spec);
  assert.equal(ui.starter.ta || 0, 0, JSON.stringify(ui.list.filter(x => x.locale === 'ta').slice(0, 8)));
  assert.equal(ui.by.ta || 0, 0, JSON.stringify(ui.list.filter(x => x.locale === 'ta').slice(0, 8)));
  assert.deepEqual(india.spec.uiNeedsTranslation || [], []);
});

test('the hotel starter in he, af, zu and ta has no untranslated strings either', async () => {
  const { spec } = await build('hotel');
  const u = untranslatedOf(spec);
  for (const l of NEW) assert.equal(u.starter[l] || 0, 0, `${l}: ${JSON.stringify(u.list.filter(x => x.locale === l).slice(0, 6))}`);
});

test('the builder-written locales need the owner to confirm before publishing, and say so in plain words', async () => {
  const { spec } = await build('southafrica');
  const lines = publishProblems(spec);
  assert.ok(lines.some(l => /\baf\b/.test(l) && /native/i.test(l)), lines.join('\n'));
  assert.ok(lines.some(l => /\bzu\b/.test(l) && /native/i.test(l)));
  const ok = publishProblems({ ...clone(spec), nativeReviewConfirmed: ['af', 'zu'] });
  assert.ok(!ok.some(l => /native/i.test(l)));
});

// ── 2. postcode search ─────────────────────────────────────────────────────────────────────────────────────────────
const near = (ll, [lat, lng], tol = 0.6) => ll && Math.abs(ll[0] - lat) < tol && Math.abs(ll[1] - lng) < tol;
test('India, Israel and South Africa postcode tables, each with a valid range', () => {
  for (const cc of ['IN', 'IL', 'ZA']) { const t = postal.NATIONAL_POSTAL[cc]; assert.ok(t, cc); assert.ok(t.lo && t.hi, `${cc} range`); }
  assert.ok(near(postal.nationalLookup('IN', '625001'), [9.93, 78.12]), 'Madurai');
  assert.ok(near(postal.nationalLookup('IN', '160017'), [30.74, 76.78]), 'Chandigarh');
  assert.ok(near(postal.nationalLookup('IN', '400001'), [18.94, 72.84]), 'Mumbai');
  assert.ok(near(postal.nationalLookup('IN', '600040'), [13.08, 80.27]), 'Chennai');
  assert.ok(near(postal.nationalLookup('IL', '6688101'), [32.07, 34.78]), 'Tel Aviv');
  assert.ok(near(postal.nationalLookup('IL', '3463401'), [32.79, 34.99]), 'Haifa');
  assert.ok(near(postal.nationalLookup('IL', '8410501'), [31.25, 34.79]), 'Beersheba');
  assert.ok(near(postal.nationalLookup('ZA', '8001'), [-33.92, 18.42]), 'Cape Town');
  assert.ok(near(postal.nationalLookup('ZA', '4001'), [-29.86, 31.02]), 'Durban');
  assert.ok(near(postal.nationalLookup('ZA', '2001'), [-26.2, 28.04]), 'Johannesburg');
  for (const [cc, code] of [['IN', '000001'], ['IN', '999999'], ['IL', '0000000'], ['ZA', '0000'], ['IN', '12345'], ['ZA', '99999']]) assert.equal(postal.nationalLookup(cc, code), null, `${cc} ${code} refused`);
});

test('native digits fold to ASCII before a code is read (४००००१ works like 400001)', () => {
  assert.equal(postal.foldDigits('४००००१'), '400001');
  assert.equal(postal.foldDigits('௬௨௫௦௦௧'), '625001');
  assert.equal(postal.foldDigits('٦٦٨٨١٠١'), '6688101');
  assert.equal(postal.foldDigits('۴۰۰۱'), '4001');
  assert.equal(postal.foldDigits('๕๐๒๐๐'), '50200');
  assert.equal(postal.foldDigits('４００１'), '4001');
  assert.deepEqual(postal.nationalLookup('IN', '४००००१'), postal.nationalLookup('IN', '400001'));
  assert.deepEqual(postal.nationalLookup('IL', '٦٦٨٨١٠١'), postal.nationalLookup('IL', '6688101'));
});

test('a clinic name that already carries the brand is not prefixed again', async () => {
  const { spec } = await build('india');
  const names = spec.pages.flatMap(p => p.sections).find(s => s.type === 'clinicFinder').items.map(c => (typeof c.name === 'string' ? c.name : c.name.en));
  assert.ok(names.includes('Meridian Mumbai 1'), names.slice(0, 3).join(' | '));
  assert.ok(!names.some(n => /India Meridian/.test(n)));
  const il = await build('israel');
  const ilNames = il.spec.pages.flatMap(p => p.sections).find(s => s.type === 'clinicFinder').items.map(c => (typeof c.name === 'string' ? c.name : c.name.en));
  assert.ok(ilNames.includes('Meridian Israel Tel Aviv'), ilNames.join(' | '));
});

test('a finder without a postal table lists every clinic in its picker, grouped by city (no cap, none dropped)', async () => {
  // Nigeria has no postcode table: the picker is the area list. 120 clinics, half with coordinates, in 20 cities.
  const b = clone(BRIEFS.india);
  b.brand = { name: 'Meridian Nigeria' }; b.locales = ['en']; b.emergencyNumber = '112';
  b.clinics = b.clinics.map(c => ({ ...c, country: 'NG', postalCode: '100001' }));
  b.contact.address.country = 'NG';
  const dir = join(ROOT, 'ng');
  const { spec } = await briefToSpec(b, { imageDir: join(dir, 'img'), useModel: false });
  await buildSite(clone(spec), { outDir: join(dir, 'site'), baseDir: join(dir, 'img') });
  const html = readFileSync(join(dir, 'site', 'en', 'find-a-clinic', 'index.html'), 'utf8');
  const form = /<form[^>]*data-finder-near[^>]*>[\s\S]*?<\/form>/.exec(html)?.[0] || '';
  assert.equal((form.match(/<option /g) || []).length, 120, 'every clinic in the picker');
  assert.ok((form.match(/<optgroup /g) || []).length >= 10, 'grouped by city');
  assert.equal((html.match(/data-clinic[\s>]/g) || []).length, 120);
  // a clinic without geo cannot be placed (no table, no geocoder), but it is still in the picker, marked so that choosing
  // it brings it to the top of the list (it is never left out); the ones with geo sort by distance
  const lat = (html.match(/data-lat="/g) || []).length, only = (form.match(/data-only="/g) || []).length;
  assert.equal(lat, 60, 'the 60 clinics with geo are placed');
  assert.equal(lat + only, 120);
});

test('finder in the browser: PIN, native digits, Chandigarh, Israel and South Africa codes, out-of-range refused', async t => {
  const india = await build('india');
  const il = await build('israel');
  const za = await build('southafrica');
  let browser;
  try { browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() }); }
  catch (e) { if (/Could not find Chrome|Failed to launch|Browser was not found|ENOENT/i.test(e.message)) return t.skip(`Chromium is not available: ${e.message.split('\n')[0]}`); throw e; }
  const servers = [];
  try {
    const open = async (site, path) => {
      const srv = await serveStatic(site.out); servers.push(srv);
      const tab = await browser.newPage();
      await tab.goto(`${srv.origin}${path}`, { waitUntil: 'networkidle0' });
      return tab;
    };
    const sortBy = async (tab, code) => {
      await tab.$eval('[data-finder-near] input', (i, v) => { i.value = v; }, code);
      await tab.$eval('[data-finder-status]', s => { s.textContent = ''; });
      await tab.$eval('[data-finder-near]', f => f.requestSubmit());
      await tab.waitForFunction(() => document.querySelector('[data-finder-status]').textContent.length > 0, { timeout: 5000 });
      return tab.evaluate(() => ({ status: document.querySelector('[data-finder-status]').textContent, first: [...document.querySelectorAll('[data-clinic]')].filter(l => !l.hidden).slice(0, 3).map(l => l.querySelector('h3').textContent) }));
    };
    const tab = await open(india, '/en/find-a-clinic/');
    assert.equal(await tab.$$eval('[data-clinic]', ls => ls.length), 120, 'all 120 clinics on the page');
    assert.ok(await tab.$('[data-finder-near] input'), 'a PIN input');
    const usual = await tab.$$eval('[data-clinic]', ls => ls.map(l => l.id).join());
    let r = await sortBy(tab, '625001');
    assert.match(r.first[0], /Madurai/, JSON.stringify(r));
    r = await sortBy(tab, '160017');
    assert.match(r.first[0], /Chandigarh/, JSON.stringify(r));
    r = await sortBy(tab, '४००००१');
    assert.match(r.first[0], /Mumbai/, JSON.stringify(r));
    const r2 = await sortBy(tab, '400001');
    assert.deepEqual(r.first, r2.first);
    r = await sortBy(tab, '999999');
    assert.ok(r.status.includes('999999'), r.status);
    assert.equal(await tab.$$eval('[data-clinic]', ls => ls.map(l => l.id).join()), usual, 'an out-of-range code keeps the usual order');
    assert.ok(!(await tab.$$eval('[data-clinic] h3', hs => hs.some(h => /India Meridian/.test(h.textContent)))));
    const he = await open(il, `/he/${encodeURIComponent('מציאת-מרפאה')}/`);
    assert.ok(await he.$('[data-finder-near] input'), 'the he finder has a postcode input');
    r = await sortBy(he, '3463401');
    assert.match(r.first[0], /Haifa/, JSON.stringify(r));
    r = await sortBy(he, '8410501');
    assert.match(r.first[0], /Beersheba/, JSON.stringify(r));
    const zu = await open(za, '/zu/thola-umtholampilo/');
    r = await sortBy(zu, '4001');
    assert.match(r.first[0], /Durban/, JSON.stringify(r));
    r = await sortBy(zu, '7600');
    assert.match(r.first[0], /Stellenbosch/, JSON.stringify(r));
  } finally { await browser.close(); for (const s of servers) await s.close?.(); }
});

// ── 3. plain words for the owner ───────────────────────────────────────────────────────────────────────────────────
test('every publish problem has a plain owner message (no file names, spec paths, "brief" or .js) and a detail', async () => {
  const { ownerProblems } = await import('../server/media/site-builder.js');
  for (const name of ['israel', 'southafrica', 'india']) {
    const { spec } = await build(name);
    const lines = publishProblems(spec);
    const owner = ownerProblems(spec);
    assert.equal(owner.length, lines.length);
    for (const o of owner) {
      assert.ok(o.message && o.detail, JSON.stringify(o));
      assert.doesNotMatch(o.message, DEV_WORDS, o.message);
    }
  }
  // the inputs refused below, and an untranslated locale, in plain words too
  const { spec } = await build('israel');
  const bad = clone(spec);
  bad.brand.name = 'Meridian \u202Eskinilk';
  bad.emergency = { ...bad.emergency, given: '*101' };
  bad.uiNeedsTranslation = ['he'];
  bad.locales = [...bad.locales, { code: 'kk' }];
  for (const p of bad.pages) for (const s of p.sections) if (s.type === 'requestForm') s.action = 'https://meridian.home/request';
  for (const o of ownerProblems(bad)) assert.doesNotMatch(o.message, DEV_WORDS, o.message);
  assert.ok(ownerProblems(bad).some(o => /direction/i.test(o.message)));
  assert.ok(ownerProblems(bad).some(o => /\*101/.test(o.message) && /digits/i.test(o.message)));
});

test('the CMS review list and the publish refusal show the owner plain words; the detail is separate', async () => {
  const { importSite, getSite, publish } = await import('../server/site-cms/index.js');
  const { spec, img } = await build('israel');
  const slug = 'r20-owner-' + Date.now();
  importSite(slug, clone(spec), { baseDir: img, fromBrief: true });
  const review = getSite(slug).review;
  assert.ok(review.length > 0);
  for (const r of review) {
    assert.ok(typeof r.message === 'string' && r.message.trim(), JSON.stringify(r).slice(0, 200));
    assert.doesNotMatch(r.message, DEV_WORDS, r.message);
    if (r.label) assert.doesNotMatch(r.label, DEV_WORDS, r.label);
  }
  assert.ok(review.some(r => r.kind === 'native' && r.locale === 'he' && /native/i.test(r.message)), 'the review list says Hebrew was written by the builder');
  await assert.rejects(publish(slug, { gate: { lighthouse: false } }), e => {
    assert.equal(e.status, 409);
    assert.doesNotMatch(e.message, DEV_WORDS, e.message);
    assert.ok(Array.isArray(e.messages) && e.messages.length > 0);
    for (const m of e.messages) assert.doesNotMatch(m, DEV_WORDS, m);
    assert.ok(Array.isArray(e.detail) && e.detail.length === e.messages.length);
    return true;
  });
});

// ── 4. three inputs to refuse ──────────────────────────────────────────────────────────────────────────────────────
test('bidirectional control characters in brand, name and title fields are refused with a plain message', async () => {
  for (const ch of ['\u202E', '\u202A', '\u2066', '\u2069', '\u200F']) {
    const b = clone(BRIEFS.southafrica);
    b.brand.name = `Meridian ${ch}skinilk`;
    await assert.rejects(briefToSpec(b, { imageDir: join(ROOT, 'bidi', 'img'), useModel: false }), e => {
      const msgs = e.messages || [];
      assert.ok(msgs.some(m => /direction/i.test(m)), JSON.stringify(e.problems));
      for (const m of msgs) assert.doesNotMatch(m, DEV_WORDS, m);
      return true;
    }, `U+${ch.codePointAt(0).toString(16)}`);
  }
  const c = clone(BRIEFS.southafrica);
  c.clinics[0].name = 'Cape\u2066 Town';
  await assert.rejects(briefToSpec(c, { imageDir: join(ROOT, 'bidi', 'img'), useModel: false }), e => (e.messages || []).some(m => /direction/i.test(m)));
  // a right-to-left mark inside Hebrew text is needed there and stays allowed
  const ok = clone(BRIEFS.israel);
  ok.clinics[0].name = 'תל אביב\u200F';
  await briefToSpec(ok, { imageDir: join(ROOT, 'bidi', 'img2'), useModel: false });
  // publishProblems flags one that arrived another way (a CMS edit, an imported spec)
  const { spec } = await build('southafrica');
  const s = clone(spec); s.brand.name = 'Meridian \u202Eskinilk';
  assert.ok(publishProblems(s).some(p => /202E|direction/i.test(p)));
  const s2 = clone(spec); s2.pages[0].title = { en: 'Home\u202D', af: 'Tuis', zu: 'Ikhaya' };
  assert.ok(publishProblems(s2).some(p => /direction/i.test(p)));
  // and the CMS refuses it when the owner saves a clinic
  const { importSite, saveItem } = await import('../server/site-cms/index.js');
  const slug = 'r20-bidi-' + Date.now();
  importSite(slug, clone(spec), { baseDir: built.southafrica.img, fromBrief: true });
  assert.throws(() => saveItem(slug, 'clinics', 'x', { name: 'Durban \u202E', address: { street: '1 Road', city: 'Durban', country: 'ZA' } }), e => /direction/i.test(e.message) && !DEV_WORDS.test(e.message));
});

test('private and internal TLDs are refused as form targets', () => {
  for (const tld of ['home', 'lan', 'local', 'internal', 'corp', 'intranet', 'localdomain', 'home.arpa']) {
    assert.ok(publicUrlProblem(`https://meridian.${tld}/request`, 'requestUrl'), `.${tld}`);
    assert.ok(publicUrlProblem(`https://book.meridian.${tld}./`, 'bookingUrl'), `.${tld} with a trailing dot`);
  }
  assert.equal(publicUrlProblem('https://appointments.meridian-in.com/new', 'requestUrl'), null);
  assert.equal(publicUrlProblem('https://homeclinic.co.za/', 'requestUrl'), null);
});

test('an emergency number must be plain digits (optional leading +) and match the country list', () => {
  const r = checkEmergencyNumber('*101', ['IL']);
  assert.equal(r.blocked, true);
  assert.equal(r.badFormat, true);
  assert.equal(checkEmergencyNumber('*101', ['IL'], { override: true }).blocked, true, 'an override does not make *101 diallable');
  for (const n of ['#101', '101#', '1-0-1', '101a', '١٠١']) assert.equal(checkEmergencyNumber(n, ['IL']).blocked, true, n);
  assert.equal(checkEmergencyNumber('101', ['IL']).blocked, false);
  assert.equal(checkEmergencyNumber('+972 101', ['IL']).blocked, false);
  assert.equal(checkEmergencyNumber('112 or 108', ['IN']).blocked, false);
  assert.equal(checkEmergencyNumber('192 (Brasil) / 106 (Peru)', ['BR', 'PE']).blocked, false);
  assert.equal(checkEmergencyNumber('100', ['IL']).blocked, true);
  assert.equal(checkEmergencyNumber('100', ['IL'], { override: true }).blocked, false, 'the owner can override the country list');
});
