// Round 24 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r24-site.md). No network, no worker, no model, no photos.
//   1. the quality gate checks reflow at 320 px (WCAG 1.4.10) beside 375 and 1280, and long words (Tamil, Khmer,
//      Malayalam headings) wrap instead of making a page scroll sideways;
//   2. drawn placeholder art never announces itself on a live page: alt="" (decorative), no og:image / twitter:image
//      while only placeholders exist, and a plain Review line says the site has no real photos yet (not a blocker);
//   3. a grouped confirm of more than 20 sample facts (168 clinics' invented opening hours) needs the owner to type the
//      count; opening hours come in per clinic from an hours CSV (export, fill, preview, import), like translations.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import os from 'node:os';
import { buildSite, OVERFLOW_WIDTHS, placeholderImages, runQualityGate } from '../server/media/site-builder.js';
import { briefToSpec } from '../server/media/site-spec.js';
import { STARTER_LINES } from '../server/media/site-starter-i18n.js';
import * as cms from '../server/site-cms/index.js';

process.env.CHANDRA_SITE_MODEL = 'off';
const ROOT = mkdtempSync(join(process.env.CHANDRA_DATA_DIR || os.tmpdir(), 'site-r24-fix-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const clone = x => JSON.parse(JSON.stringify(x));
const DEV_WORDS = /server\/|spec\.|\bbrief\b|\.js\b|TypeError|Iterable|undefined|null|NaN|\[object|acknowledge|items\b/;
const walkFiles = d => readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walkFiles(p) : [p]; });
const htmlOf = d => walkFiles(d).filter(f => f.endsWith('.html'));
const pagePath = (dir, f) => '/' + f.slice(dir.length + 1).split(sep).join('/').replace(/index\.html$/, '');
// "Placeholder image" in every language the builder ever wrote it in (the starter tables, plus fr and es)
const PH_WORDS = [...new Set(['Placeholder image', 'Image provisoire', 'Imagen provisional', ...Object.values(STARTER_LINES).map(x => x.get('ph')).filter(Boolean).map(s => s.replace(/\s*[:：]\s*\{what\}\s*$/, '').trim())])];
const PH_RE = new RegExp(PH_WORDS.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');

// ── the audit's five briefs (fictional businesses; hosts and emails on demo domains), from r24-site/briefs.mjs ───────
const addr = (street, city, postalCode, country, region) => ({ street, city, ...(postalCode ? { postalCode } : {}), country, ...(region ? { region } : {}) });
const PK = [
  ['Lahore', 'لاہور', 'Punjab', '54000', 31.549, 74.343], ['Karachi', 'کراچی', 'Sindh', '74200', 24.861, 67.010],
  ['Islamabad', 'اسلام آباد', 'ICT', '44000', 33.684, 73.048], ['Rawalpindi', 'راولپنڈی', 'Punjab', '46000', 33.600, 73.068],
  ['Faisalabad', 'فیصل آباد', 'Punjab', '38000', 31.418, 73.079, ['Lyallpur']], ['Multan', 'ملتان', 'Punjab', '60000', 30.157, 71.524],
  ['Peshawar', 'پشاور', 'Khyber Pakhtunkhwa', '25000', 34.015, 71.524], ['Quetta', 'کوئٹہ', 'Balochistan', '87300', 30.180, 66.975],
  ['Hyderabad', 'حیدرآباد', 'Sindh', '71000', 25.396, 68.377], ['Gujranwala', 'گوجرانوالہ', 'Punjab', '52250', 32.161, 74.188],
  ['Sialkot', 'سیالکوٹ', 'Punjab', '51310', 32.492, 74.531], ['Bahawalpur', 'بہاولپور', 'Punjab', '63100', 29.395, 71.683],
  ['Sargodha', 'سرگودھا', 'Punjab', '40100', 32.083, 72.671], ['Sukkur', 'سکھر', 'Sindh', '65200', 27.705, 68.857],
  ['Abbottabad', 'ایبٹ آباد', 'Khyber Pakhtunkhwa', '22010', 34.146, 73.211], ['Mardan', 'مردان', 'Khyber Pakhtunkhwa', '23200', 34.198, 72.045],
  ['Larkana', 'لاڑکانہ', 'Sindh', '77150', 27.558, 68.212], ['Gilgit', 'گلگت', 'Gilgit-Baltistan', '15100', 35.920, 74.308],
  ['Muzaffarabad', 'مظفر آباد', 'Azad Kashmir', '13100', 34.370, 73.471], ['Dera Ghazi Khan', 'ڈیرہ غازی خان', 'Punjab', '32200', 30.046, 70.640],
  ['Sahiwal', 'ساہیوال', 'Punjab', '57000', 30.664, 73.102, ['Montgomery']],
];
const SVC = [['family', 'pediatrics'], ['family', 'lab'], ['family', 'vaccinations'], ['family', 'womens'], ['family', 'dermatology']];
const pkClinics = n => Array.from({ length: n }, (_, i) => {
  const [en, ur, region, pc, lat, lng, aliases] = PK[i % PK.length];
  return { id: `pk${i}`, name: `${en} ${Math.floor(i / PK.length) + 1}`, street: `${10 + i} Jinnah Road`, city: { ur, en }, region, postalCode: pc, country: 'PK',
    ...(aliases ? { aliases } : {}), ...(i % 4 ? { geo: { lat: lat + (i % 7) * 0.003, lng: lng - (i % 3) * 0.003 } } : {}), services: SVC[i % 5] };
});
const BRIEFS = {
  pakistan: {
    vertical: 'clinic', brand: { name: 'Meridian Sehat Pakistan' }, locales: ['ur', 'en'], siteUrl: 'https://www.meridian-sehat-demo.com',
    requestUrl: 'https://appointments.meridian-sehat-demo.com/request', emergencyNumber: '1122',
    contact: { phone: '+92 42 3555 0100', email: 'care@meridian-sehat-demo.com', address: addr('10 Jinnah Road', 'Lahore', '54000', 'PK', 'Punjab') },
    clinics: pkClinics(168), nearby: true,
  },
  kazakhstan: {
    vertical: 'clinic', brand: { name: 'Meridian Qazaqstan' }, locales: ['kk', 'ru', 'en'], siteUrl: 'https://www.meridian-kz-demo.com',
    requestUrl: 'https://zapis.meridian-kz-demo.com/request', emergencyNumber: '103',
    contact: { phone: '+7 727 355 0100', email: 'info@meridian-kz-demo.com', address: addr('Abay Avenue 52', 'Almaty', '050000', 'KZ') },
    clinics: [
      { id: 'almaty-abay', name: 'Abay', street: 'Abay Avenue 52', city: { kk: 'Алматы', ru: 'Алматы', en: 'Almaty' }, aliases: ['Alma-Ata'], postalCode: '050000', country: 'KZ', geo: { lat: 43.240, lng: 76.915 }, services: ['family', 'pediatrics'] },
      { id: 'almaty-medeu', name: 'Medeu', street: 'Dostyk Avenue 180', city: { kk: 'Алматы', ru: 'Алматы', en: 'Almaty' }, district: { kk: 'Медеу', ru: 'Медеу', en: 'Medeu' }, postalCode: '050051', country: 'KZ', geo: { lat: 43.215, lng: 76.960 }, services: ['family', 'lab'] },
      { id: 'astana', name: 'Yesil', street: 'Kabanbay Batyr Avenue 11', city: { kk: 'Астана', ru: 'Астана', en: 'Astana' }, aliases: ['Nur-Sultan', 'Akmola', 'Tselinograd'], postalCode: '010000', country: 'KZ', geo: { lat: 51.128, lng: 71.430 }, services: ['family', 'vaccinations'] },
      { id: 'shymkent', name: 'Shymkent', street: 'Tauke Khan Avenue 40', city: { kk: 'Шымкент', ru: 'Шымкент', en: 'Shymkent' }, aliases: ['Chimkent'], postalCode: '160000', country: 'KZ', services: ['family', 'womens'] },
      { id: 'karaganda', name: 'Karaganda', street: 'Bukhar Zhyrau Avenue 30', city: { kk: 'Қарағанды', ru: 'Караганда', en: 'Karaganda' }, aliases: ['Qaraghandy'], postalCode: '100000', country: 'KZ', services: ['family', 'dermatology'] },
      { id: 'aktobe', name: 'Aktobe', street: 'Abilkayir Khan Avenue 5', city: { kk: 'Ақтөбе', ru: 'Актобе', en: 'Aktobe' }, postalCode: '030000', country: 'KZ', geo: { lat: 50.283, lng: 57.167 }, services: ['family', 'lab'] },
    ],
    nearby: true,
  },
  malaysia: {
    vertical: 'clinic', brand: { name: 'Meridian Klinik Malaysia' }, locales: ['ms', 'en', 'zh-Hans', 'ta'], siteUrl: 'https://www.meridian-klinik-demo.com',
    requestUrl: 'https://temujanji.meridian-klinik-demo.com/request', emergencyNumber: '999',
    contact: { phone: '+60 3 2555 0100', email: 'hello@meridian-klinik-demo.com', address: addr('Jalan Ampang 88', 'Kuala Lumpur', '50450', 'MY') },
    clinics: [
      { id: 'klcc', name: 'KLCC', street: 'Jalan Ampang 88', city: { ms: 'Kuala Lumpur', en: 'Kuala Lumpur', 'zh-Hans': '吉隆坡', ta: 'கோலாலம்பூர்' }, aliases: ['KL'], postalCode: '50450', country: 'MY', geo: { lat: 3.158, lng: 101.712 }, services: ['family', 'pediatrics'] },
      { id: 'georgetown', name: 'George Town', street: 'Lebuh Chulia 21', city: { ms: 'George Town', en: 'George Town', 'zh-Hans': '乔治市', ta: 'ஜார்ஜ் டவுன்' }, aliases: ['Penang', 'Pulau Pinang', '槟城'], postalCode: '10200', country: 'MY', geo: { lat: 5.416, lng: 100.333 }, services: ['family', 'lab'] },
      { id: 'jb', name: 'Johor Bahru', street: 'Jalan Wong Ah Fook 3', city: { ms: 'Johor Bahru', en: 'Johor Bahru', 'zh-Hans': '新山', ta: 'ஜொகூர் பாரு' }, aliases: ['JB'], postalCode: '80000', country: 'MY', services: ['family', 'vaccinations'] },
      { id: 'ipoh', name: 'Ipoh', street: 'Jalan Sultan Idris Shah 7', city: { ms: 'Ipoh', en: 'Ipoh', 'zh-Hans': '怡保', ta: 'ஈப்போ' }, postalCode: '30000', country: 'MY', geo: { lat: 4.597, lng: 101.090 }, services: ['family', 'womens'] },
      { id: 'kuching', name: 'Kuching', street: 'Jalan Padungan 15', city: { ms: 'Kuching', en: 'Kuching', 'zh-Hans': '古晋', ta: 'கூச்சிங்' }, postalCode: '93100', country: 'MY', services: ['family', 'dermatology'] },
    ],
    nearby: true,
  },
  cambodia: {
    vertical: 'hotel', brand: { name: 'Aurelia Kampuchea', tagline: 'Small hotels by the river and the temples.' },
    description: 'Four small hotels in Phnom Penh, Siem Reap, Kampot and Kep, each in a restored shophouse or villa.',
    locales: ['km', 'en', 'zh-Hans'], currency: 'USD', bookingUrl: 'https://book.aurelia-kh-demo.com/', siteUrl: 'https://www.aurelia-kh-demo.com',
    contact: { phone: '+855 23 555 010', email: 'stay@aurelia-kh-demo.com', address: addr('Street 178, No. 21', 'Phnom Penh', '12206', 'KH') },
    properties: [
      { id: 'phnom-penh', name: 'Aurelia Riverside', city: { km: 'ភ្នំពេញ', en: 'Phnom Penh', 'zh-Hans': '金边' }, country: 'KH' },
      { id: 'siem-reap', name: 'Aurelia Angkor', city: { km: 'សៀមរាប', en: 'Siem Reap', 'zh-Hans': '暹粒' }, country: 'KH' },
      { id: 'kampot', name: 'Aurelia Kampot', city: { km: 'កំពត', en: 'Kampot', 'zh-Hans': '贡布' }, country: 'KH' },
      { id: 'kep', name: 'Aurelia Kep', city: { km: 'កែប', en: 'Kep', 'zh-Hans': '白马' }, country: 'KH' },
    ],
  },
  ukraine: {
    vertical: 'hotel', brand: { name: 'Aurelia Ukraina', tagline: 'Old-town houses with a few rooms each.' },
    description: 'Four small hotels in Lviv, Kyiv, Odesa and Chernivtsi, each in a restored nineteenth-century townhouse.',
    locales: ['uk', 'en'], currency: 'UAH', bookingUrl: 'https://book.aurelia-ua-demo.com/', siteUrl: 'https://www.aurelia-ua-demo.com',
    contact: { phone: '+380 32 255 0100', email: 'stay@aurelia-ua-demo.com', address: addr('Rynok Square 14', 'Lviv', '79008', 'UA') },
    properties: [
      { id: 'lviv', name: 'Aurelia Rynok', city: { uk: 'Львів', en: 'Lviv' }, aliases: ['Lvov', 'Lwów'], country: 'UA' },
      { id: 'kyiv', name: 'Aurelia Podil', city: { uk: 'Київ', en: 'Kyiv' }, aliases: ['Kiev'], country: 'UA' },
      { id: 'odesa', name: 'Aurelia Prymorskyi', city: { uk: 'Одеса', en: 'Odesa' }, aliases: ['Odessa'], country: 'UA' },
      { id: 'chernivtsi', name: 'Aurelia Bukovyna', city: { uk: 'Чернівці', en: 'Chernivtsi' }, country: 'UA' },
    ],
  },
};

const builds = new Map();
async function built(name) {
  if (builds.has(name)) return builds.get(name);
  const img = join(ROOT, name, 'img'), out = join(ROOT, name, 'site');
  const { spec } = await briefToSpec(clone(BRIEFS[name]), { imageDir: img, useModel: false });
  const report = await buildSite(clone(spec), { outDir: out, baseDir: img });
  const b = { spec, report, out };
  builds.set(name, b);
  return b;
}
const cssFileOf = dir => walkFiles(join(dir, 'assets')).find(f => /site-[0-9a-f]{8}\.css$/.test(f));
// the stylesheet as it was before round 24 (the r24 reflow block taken out), to show what the old gate missed
const withOldCss = (dir, to) => {
  cpSync(dir, to, { recursive: true });
  const f = cssFileOf(to), css = readFileSync(f, 'utf8');
  assert.match(css, /\/\*r24-reflow\*\/[\s\S]*?\/\*\/r24-reflow\*\//, 'the reflow rules are one marked block');
  writeFileSync(f, css.replace(/\/\*r24-reflow\*\/[\s\S]*?\/\*\/r24-reflow\*\//, ''));
  return to;
};
const overflowOnly = { axe: false, layout: false, lighthouse: false };

// ── 1. reflow at 320 px ─────────────────────────────────────────────────────────────────────────────────────────────
test('r24 gap 1: the gate checks no sideways scroll at 320 px as well as 375 and 1280', () => {
  assert.deepEqual([...OVERFLOW_WIDTHS].sort((a, b) => a - b), [320, 375, 1280]);
});

test('r24 gap 1: every page of the Malaysia brief (ms, en, zh-Hans, ta; location pages too) has no horizontal scroll at 320 px', async () => {
  const { out } = await built('malaysia');
  const pages = htmlOf(out).filter(f => !/[\\/]404\.html$/.test(f)).map(f => pagePath(out, f));
  assert.ok(pages.length >= 40, `${pages.length} pages`);
  const g = await runQualityGate(out, { ...overflowOnly, pages, overflowWidths: [320] });
  assert.deepEqual(g.overflow.widths, [320]);
  assert.equal(g.overflow.checked, g.pages.length);
  assert.deepEqual(g.overflow.list, [], JSON.stringify(g.overflow.list.slice(0, 5)));
  assert.equal(g.ok, true, g.failures.join('\n'));
});

test('r24 gap 1: the Tamil request heading scrolled sideways at 320 px; the old gate widths missed it and the new ones catch it', async () => {
  const { out } = await built('malaysia');
  const old = withOldCss(out, join(ROOT, 'malaysia', 'site-old-css'));
  const ta = htmlOf(old).filter(f => f.startsWith(join(old, 'ta') + sep)).map(f => pagePath(old, f));
  const req = ta.filter(p => /உங்களை எப்படித் தொடர்புகொள்வது/.test(readFileSync(join(old, decodeURIComponent(p), 'index.html'), 'utf8')));
  assert.ok(req.length >= 1, 'the Tamil request heading is on a page');
  const oldGate = await runQualityGate(old, { ...overflowOnly, pages: req, overflowWidths: [375, 1280] });
  assert.equal(oldGate.ok, true, 'the old widths pass it');
  const newGate = await runQualityGate(old, { ...overflowOnly, pages: req });
  assert.equal(newGate.ok, false, 'the new widths catch it');
  assert.ok(newGate.overflow.list.every(x => x.width === 320) && newGate.overflow.list.length >= 1, JSON.stringify(newGate.overflow.list));
  const fixed = await runQualityGate(out, { ...overflowOnly, pages: req });
  assert.equal(fixed.ok, true, fixed.failures.join('\n'));
});

test('r24 gap 1: a 60-character Tamil heading fails the old gate logic and passes the new one', async () => {
  const { out } = await built('malaysia');
  const word = [...'உங்களைஎப்படித்தொடர்புகொள்வதுஎன்றுசொல்லுங்கள்தொடர்புகொள்வதுஉங்களை'].slice(0, 60).join('');
  assert.equal([...word].length, 60);
  const fixture = (dir, css) => {
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'assets', 'site.css'), css);
    writeFileSync(join(dir, 'index.html'), `<!doctype html><html lang="ta" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>சோதனை</title><link rel="stylesheet" href="assets/site.css"></head><body><main id="main"><section class="sec"><div class="wrap"><div class="head"><p class="eyebrow">${word}</p><h2>${word}</h2><p class="lede">${word}</p></div><div class="booking"><div><h3>${word}</h3></div><form class="bform"><div class="field"><label for="x">${word}</label><input id="x"></div></form></div></div></section></main></body></html>`);
    return dir;
  };
  const css = readFileSync(cssFileOf(out), 'utf8');
  const oldCss = css.replace(/\/\*r24-reflow\*\/[\s\S]*?\/\*\/r24-reflow\*\//, '');
  assert.notEqual(oldCss, css);
  const oldDir = fixture(join(ROOT, 'tamil-old'), oldCss), newDir = fixture(join(ROOT, 'tamil-new'), css);
  const oldGate = await runQualityGate(oldDir, { ...overflowOnly, pages: ['/'], overflowWidths: [375, 1280] });
  assert.equal(oldGate.ok, false, 'the old stylesheet scrolls sideways even at 375 px');
  const oldAt320 = await runQualityGate(oldDir, { ...overflowOnly, pages: ['/'] });
  assert.ok(oldAt320.overflow.list.some(x => x.width === 320));
  const newGate = await runQualityGate(newDir, { ...overflowOnly, pages: ['/'] });
  assert.equal(newGate.ok, true, newGate.failures.join('\n'));
  assert.deepEqual(newGate.overflow.widths, OVERFLOW_WIDTHS);
});

// ── 2. placeholder art ──────────────────────────────────────────────────────────────────────────────────────────────
test('r24 gap 2: the built pages of all five briefs never say "Placeholder image" in any language; placeholder art is decorative; no share image', async () => {
  assert.ok(PH_WORDS.length >= 20 && PH_WORDS.includes('Тимчасове зображення') && PH_WORDS.includes('தற்காலிகப் படம்'), PH_WORDS.join(' | '));
  for (const name of Object.keys(BRIEFS)) {
    const { spec, out } = await built(name);
    assert.equal(placeholderImages(spec).onlyPlaceholders, true, `${name}: photos off, so every picture is placeholder art`);
    let hits = 0, imgs = 0;
    for (const f of htmlOf(out)) {
      const h = readFileSync(f, 'utf8');
      hits += (h.match(PH_RE) || []).length;
      for (const m of h.matchAll(/<img\b[^>]*>/g)) { imgs++; assert.match(m[0], /\salt=""/, `${name} ${pagePath(out, f)}: ${m[0].slice(0, 160)}`); }
      assert.doesNotMatch(h, /property="og:image|name="twitter:image|og:image:alt/, `${name} ${pagePath(out, f)}: no share image while only placeholder art exists`);
      assert.doesNotMatch(h, /twitter:card" content="summary_large_image"/, `${name}: a summary card without an image`);
      for (const block of h.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) assert.doesNotMatch(block[1], /"image"/, `${name}: no placeholder art in structured data`);
    }
    assert.equal(hits, 0, `${name}: "Placeholder image" (or its translation) appears ${hits} time(s)`);
    assert.ok(imgs > 0, `${name}: pictures are still shown`);
  }
});

test('r24 gap 2: a real photo keeps its alt text and becomes the share image', async () => {
  const { spec } = await built('ukraine');
  const s = clone(spec);
  const hero = s.pages[0].sections[0].image;
  assert.ok(hero?.art, 'the home hero is placeholder art');
  delete hero.art;
  hero.alt = { uk: 'Фасад готелю на площі Ринок', en: 'The hotel front on Rynok Square' };
  const out = join(ROOT, 'ukraine', 'site-real-hero');
  await buildSite(s, { outDir: out, baseDir: join(ROOT, 'ukraine', 'img') });
  const home = readFileSync(join(out, 'en', 'index.html'), 'utf8');
  assert.match(home, /alt="The hotel front on Rynok Square"/);
  assert.match(home, /<meta property="og:image" content="https:\/\/www\.aurelia-ua-demo\.com\/[^"]+">/);
  assert.match(home, /<meta property="og:image:alt" content="The hotel front on Rynok Square">/);
  assert.match(home, /<meta name="twitter:image" /);
});

test('r24 gap 2: the starter clinic and hotel specs mark their drawings as placeholder art (no "Placeholder image" alt goes live)', async () => {
  const slug = `r24-starter-${Date.now()}`;
  await cms.createClinicSite(slug, { name: 'Harbor Health', city: 'Portside', requestUrl: 'https://scheduling.harbor-health-demo.com/request', baseUrl: 'https://www.harbor-health-demo.com' });
  const pv = await cms.preview(slug);
  let hits = 0;
  for (const f of htmlOf(pv.build.outDir)) hits += (readFileSync(f, 'utf8').match(PH_RE) || []).length;
  assert.equal(hits, 0);
  const photos = cms.getSite(slug).review.find(r => r.kind === 'photos');
  assert.ok(photos && photos.blocking === false, 'the photos line is there and does not block');
});

test('r24 gap 2: the Review list says plainly that the site has no real photos yet; the owner can still publish, and the live HTML never says "Placeholder image"', async () => {
  const slug = `r24-photos-${Date.now()}`;
  const brief = { vertical: 'hotel', brand: { name: 'Aurelia Kyiv House', tagline: 'A small hotel in Podil.' }, description: 'One small hotel in a restored townhouse in Podil.',
    locales: ['en'], currency: 'UAH', bookingUrl: 'https://book.aurelia-ua-demo.com/', siteUrl: 'https://www.aurelia-kyiv-demo.com',
    contact: { phone: '+380 44 255 0100', email: 'stay@aurelia-kyiv-demo.com', address: addr('Sahaidachnoho Street 10', 'Kyiv', '04070', 'UA') } };
  await cms.createSiteFromBrief(slug, brief, { by: 'owner', useModel: false });
  let site = cms.getSite(slug);
  const line = site.review.find(r => r.kind === 'photos');
  assert.ok(line, 'a photos line');
  assert.equal(line.onlyPlaceholders, true);
  assert.equal(line.blocking, false);
  assert.match(line.message, /no real photos yet/i);
  assert.match(line.message, /publish/i);
  assert.doesNotMatch(line.message, DEV_WORDS);
  assert.ok(!site.blocking.some(b => b.kind === 'photos'), 'photos never block publishing');
  await clearReview(slug, brief);
  site = cms.getSite(slug);
  assert.deepEqual(site.blocking.map(b => b.message), []);
  const pub = await cms.publish(slug, { gate: { lighthouse: false }, requestedBy: 'owner' });
  assert.equal(pub.deploy.status, 'pending');
  assert.equal(pub.photos?.onlyPlaceholders, true);
  assert.match(pub.photos.message, /no real photos yet/i);
  let hits = 0;
  for (const f of htmlOf(pub.deploy.siteDir)) { const h = readFileSync(f, 'utf8'); hits += (h.match(PH_RE) || []).length; assert.doesNotMatch(h, /property="og:image/); }
  assert.equal(hits, 0);
  assert.ok(pub.gate.overflow.widths.includes(320), 'the publish gate measured 320 px');
});

// the owner's walk-through (r24-site/owner.mjs): every Review line with the panel's own control
async function clearReview(slug, brief) {
  for (let pass = 0; pass < 8; pass++) {
    const site = cms.getSite(slug);
    if (!site.blocking.length) return;
    let did = 0;
    for (const r of site.review) {
      const a = r.action || {};
      if (r.kind === 'photos') continue;
      if (a.type === 'confirm') {
        cms.confirmPlaceholder(slug, r.group ? { field: r.field, items: r.items.map(x => ({ collection: x.collection, id: x.id, path: x.path })), ...(a.typeCount ? { count: a.typeCount } : {}) } : { collection: r.collection, id: r.id, path: r.path }, { by: 'owner' }); did++;
      } else if (a.type === 'claim') { cms.confirmClaim(slug, { key: a.key }, { by: 'owner' }); did++; }
      else if (a.type === 'emergency') { await cms.setEmergencyNumber(slug, { number: brief.emergencyNumber, confirm: true }, { by: 'owner' }); did++; }
      else if (a.type === 'siteUrl') { cms.setSiteUrl(slug, { url: brief.siteUrl }, { by: 'owner' }); did++; }
    }
    if (!did) return;
  }
}

// ── 3. many invented facts at once ──────────────────────────────────────────────────────────────────────────────────
const PK_SLUG = `r24-pk-${Date.now()}`;
let pkReady = null;
const pakistan = () => (pkReady ||= cms.createSiteFromBrief(PK_SLUG, clone(BRIEFS.pakistan), { by: 'owner', useModel: false }));
const hoursLine = site => site.review.find(r => r.kind === 'placeholder' && r.group && r.field === 'hours');
const itemsOf = r => r.items.map(x => ({ collection: x.collection, id: x.id, path: x.path }));

test('r24 gap 3: "Confirm all 168" opening hours needs the owner to type 168; without it, or with another number, it is refused in plain words', async () => {
  await pakistan();
  let line = hoursLine(cms.getSite(PK_SLUG));
  assert.ok(line, 'one grouped hours line');
  assert.equal(line.items.length, 168);
  assert.equal(line.action.type, 'confirm');
  assert.equal(line.action.typeCount, 168, 'the control asks for the count');
  assert.match(line.message, /type 168/i);
  assert.equal(line.action.hoursFile?.type, 'hoursFile', 'the line also offers the hours file');
  for (const count of [undefined, '', 167, 169, '168 ', 'all', true]) {
    assert.throws(() => cms.confirmPlaceholder(PK_SLUG, { field: 'hours', items: itemsOf(line), ...(count === undefined ? {} : { count }) }, { by: 'owner' }), e => {
      assert.equal(e.status, 400, String(count));
      assert.match(e.message, /168/);
      assert.match(e.message, /type/i);
      assert.doesNotMatch(e.message, DEV_WORDS);
      return true;
    }, `count ${JSON.stringify(count)}`);
  }
  assert.equal(hoursLine(cms.getSite(PK_SLUG)).items.length, 168, 'nothing was confirmed by a refused attempt');
  // a group of 20 or fewer is still one click
  const twenty = itemsOf(line).slice(0, 20);
  const r20 = cms.confirmPlaceholder(PK_SLUG, { field: 'hours', items: twenty }, { by: 'owner' });
  assert.equal(r20.confirmed.length, 20);
  line = hoursLine(cms.getSite(PK_SLUG));
  assert.equal(line.items.length, 148);
  assert.equal(line.action.typeCount, 148);
  const ok = cms.confirmPlaceholder(PK_SLUG, { field: 'hours', items: itemsOf(line), count: 148 }, { by: 'owner' });
  assert.equal(ok.confirmed.length, 148);
  assert.equal(hoursLine(cms.getSite(PK_SLUG)), undefined, 'the hours line is gone');
  assert.ok(cms.listConfirmations(PK_SLUG, 500).filter(c => c.field === 'hours').length >= 168, 'each clinic recorded on its own');
});

test('r24 gap 3: an hours CSV per clinic (export, fill, preview, import) sets each clinic\'s hours and clears their Review lines', async () => {
  const slug = `r24-pk-csv-${Date.now()}`;
  await cms.createSiteFromBrief(slug, clone(BRIEFS.pakistan), { by: 'owner', useModel: false });
  assert.equal(hoursLine(cms.getSite(slug)).items.length, 168);
  const ex = cms.exportHours(slug);
  assert.equal(ex.count, 168);
  assert.equal(ex.missing, 168);
  assert.match(ex.filename, /\.csv$/);
  const rows = ex.content.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  assert.deepEqual(rows[0].split(','), ['key', 'clinic', 'address', 'sample', 'hours']);
  assert.equal(rows.length, 169);
  // the sample hours are shown beside an empty column: re-importing the file unchanged confirms nothing
  assert.throws(() => cms.importHours(slug, { content: ex.content, apply: true }, { by: 'owner' }), e => e.status === 400 && !DEV_WORDS.test(e.message));
  const hoursFor = i => (i % 3 === 0 ? 'Mon-Fri 08:00-17:00; Sat 09:00-13:00' : i % 3 === 1 ? 'Monday–Saturday 9:00–21:00' : 'Mon, Wed, Fri ۰۸:۳۰-۱۶:۰۰');
  const filled = rows.map((line, n) => (n === 0 ? line : `${line}"${hoursFor(n - 1)}"`)).join('\r\n');
  const pv = cms.importHours(slug, { content: filled }, { by: 'owner' });
  assert.equal(pv.applied, undefined);
  assert.equal(pv.changed, 168);
  assert.deepEqual(pv.refused, []);
  assert.equal(hoursLine(cms.getSite(slug)).items.length, 168, 'a preview writes nothing');
  const ap = cms.importHours(slug, { content: filled, apply: true }, { by: 'owner' });
  assert.equal(ap.applied, true);
  assert.equal(ap.changed, 168);
  assert.equal(ap.missingAfter, 0);
  const site = cms.getSite(slug);
  assert.equal(hoursLine(site), undefined, 'the hours Review line is gone');
  assert.ok(!site.review.some(r => r.kind === 'placeholder' && (r.fields || []).includes('hours')));
  const byId = Object.fromEntries(site.collections.clinics.map(c => [c.id, c.data]));
  assert.deepEqual(byId.pk0.hours, [{ days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], opens: '08:00', closes: '17:00' }, { days: ['Saturday'], opens: '09:00', closes: '13:00' }]);
  assert.deepEqual(byId.pk1.hours, [{ days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], opens: '09:00', closes: '21:00' }]);
  assert.deepEqual(byId.pk2.hours, [{ days: ['Monday', 'Wednesday', 'Friday'], opens: '08:30', closes: '16:00' }]);
  assert.ok(site.collections.clinics.every(c => !(Array.isArray(c.data.placeholder) && c.data.placeholder.includes('hours')) && c.data.placeholder !== true));
  assert.ok(cms.listConfirmations(slug, 50).some(c => c.path === 'hours' && /168/.test(c.field || '')), 'the import is recorded as the owner\'s word');
  // round trip: the export now carries each clinic's own hours
  const again = cms.exportHours(slug);
  assert.equal(again.missing, 0);
  assert.match(again.content, /Mon–Fri 08:00–17:00; Sat 09:00–13:00/);
  // the built location page shows the imported hours
  const pvb = await cms.preview(slug);
  const lds = htmlOf(pvb.build.outDir).map(f => readFileSync(f, 'utf8')).filter(h => /\sdata-location[\s=>]/.test(h.slice(0, 400)))
    .flatMap(h => [...h.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap(m => [JSON.parse(m[1])].flat()));
  const pk0 = lds.find(x => x['@type'] === 'MedicalClinic' && x.address?.streetAddress === '10 Jinnah Road' && x.openingHoursSpecification);
  assert.ok(pk0, 'the first clinic has a location page with its hours');
  assert.deepEqual(pk0.openingHoursSpecification.map(h => [h.dayOfWeek.length, h.opens, h.closes]), [[5, '08:00', '17:00'], [1, '09:00', '13:00']]);
});

test('r24 gap 3: bad lines in an hours file are listed with their line and reason; the good lines still import', async () => {
  const slug = `r24-kz-csv-${Date.now()}`;
  await cms.createSiteFromBrief(slug, clone(BRIEFS.kazakhstan), { by: 'owner', useModel: false });
  const ex = cms.exportHours(slug);
  assert.equal(ex.count, 6);
  const rows = ex.content.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const fill = ['Mon-Fri 08:00-18:00', 'Funday 08:00-18:00', 'Mon-Fri 25:00-26:00', 'Mon-Fri 18:00-08:00', 'Mon-Fri 8-18', ''];
  const content = [rows[0], ...rows.slice(1).map((l, i) => `${l}${fill[i]}`), 'clinics/nowhere,Nowhere,,,Mon 09:00-10:00'].join('\n');
  const pv = cms.importHours(slug, { content }, { by: 'owner' });
  assert.equal(pv.changed, 1);
  assert.equal(pv.skipped, 1);
  assert.equal(pv.refused.length, 5, JSON.stringify(pv.refused));
  for (const x of pv.refused) { assert.match(x.message, /^Line \d+/); assert.doesNotMatch(x.message, DEV_WORDS); }
  assert.match(pv.refused.map(x => x.message).join(' '), /Funday/);
  assert.match(pv.refused.map(x => x.message).join(' '), /does not have this clinic|not one of this site's clinics/i);
  const ap = cms.importHours(slug, { content, apply: true }, { by: 'owner' });
  assert.equal(ap.changed, 1);
  assert.equal(ap.missingAfter, 5);
  // a file with nothing usable is refused as a whole, in plain words
  assert.throws(() => cms.importHours(slug, { content: 'hello,world\n1,2' }, { by: 'owner' }), e => e.status === 400 && !DEV_WORDS.test(e.message));
  assert.throws(() => cms.importHours(slug, { content: [rows[0], `${rows[2]}Funday 08:00-18:00`].join('\n') }, { by: 'owner' }), e => e.status === 400 && /Funday/.test(e.message));
});
