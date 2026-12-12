// Round 18 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r18-site.md). No network, no worker, no model.
//   1. starter copy and interface strings for tr, id, ko, ka, ru and fil: with the model off, the audit's five briefs
//      (Tbilisi ka/ru, Ubud id/ko, Istanbul tr/ar, Kraków+Lviv pl/uk, Manila fil) show under 6 untranslated strings per
//      locale (were 65–71) and no English interface; a served locale that still has untranslated STARTER strings is
//      refused at publish with the exact count and the starter keys, unless the brief opts into "machine translation
//      later"; a villa hotel with a spa is not classed as a spa;
//   2. a brief emergency number that contradicts the country table (Manila: 117, the Philippines use 911) blocks
//      publishing with a clear reason unless the brief carries an explicit owner override; every emergency line is
//      labelled, never a bare number;
//   3. the clinic finder: a clinic no table or coordinates cover is listed after the sortable ones ("distance unknown")
//      instead of switching distance sort off for the whole network; after an unrecognised code the usual order and
//      empty distance labels come back, so the list matches the status line.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import puppeteer from 'puppeteer';
import { buildSite, missingUiStrings, publishProblems, serveStatic, uiTable } from '../server/media/site-builder.js';
import { briefToSpec, emergencyLine, hotelKind } from '../server/media/site-spec.js';
import { STARTER_KEYS, STARTER_LINES, starterKeyOf } from '../server/media/site-starter-i18n.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';

process.env.CHANDRA_SITE_MODEL = 'off';
const ROOT = mkdtempSync(join(process.env.CHANDRA_DATA_DIR || os.tmpdir(), 'site-r18-fix-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const pagesIn = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? pagesIn(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : []));
const clone = x => JSON.parse(JSON.stringify(x));

// the audit's five briefs, unchanged (fictional businesses, .example domains)
const addr = (street, city, postalCode, country, region) => ({ street, city, postalCode, country, ...(region ? { region } : {}) });
const BRIEFS = {
  tbilisi: { vertical: 'hotel', brand: { name: 'Aurelia Tbilisi', tagline: 'Two houses: a carved-balcony mansion in Old Tbilisi and a mountain lodge under Mount Kazbek.' }, description: 'Sulfur baths and wine cellars a short walk from the Old Town house; the Kazbegi lodge looks straight at Gergeti Trinity Church and the glacier.', locales: ['ka', 'ru', 'en'], currency: 'GEL', bookingUrl: 'https://book.aurelia-tbilisi.example.com/', contact: { phone: '+995 32 200 0000', email: 'stay@aurelia-tbilisi.example', address: addr('Kote Afkhazi 18', 'Tbilisi', '0105', 'GE') }, properties: [{ id: 'oldtown', name: 'Aurelia Old Tbilisi', city: 'Tbilisi', country: 'GE', bookingCode: 'AUR-TBS' }, { id: 'kazbegi', name: 'Aurelia Kazbegi Lodge', city: 'Stepantsminda', country: 'GE', bookingCode: 'AUR-KZB' }], rooms: [{ property: 'oldtown', type: 'balcony room', price: { from: 420 }, sleeps: 2, sizeM2: 28 }, { property: 'kazbegi', type: 'glacier-view suite', price: { from: 690 }, sleeps: 3, sizeM2: 45 }] },
  ubud: { vertical: 'hotel', brand: { name: 'Aurelia Ubud <img src=x onerror=alert(1)>', tagline: 'Jungle villas over the Ayung river gorge.' }, description: 'Rice terraces at Tegallalang, a morning walk on the Campuhan ridge, temple ceremonies in the village and a spa above the river.', locales: ['id', 'en', 'ko'], currency: 'IDR', bookingUrl: 'https://book.aurelia-ubud.example.com/?ref=<script>alert(1)</script>', contact: { phone: '+62 361 000 000', email: 'stay@aurelia-ubud.example', address: addr('Jalan Raya Sayan 9', 'Ubud', '80571', 'ID', 'Bali') }, rooms: [{ type: 'river villa', price: { from: 4200000 }, sleeps: 2, sizeM2: 70 }, { type: 'jungle room', price: { from: 2100000 }, sleeps: 2, sizeM2: 38 }] },
  istanbul: { vertical: 'clinic', brand: { name: 'Meridian Klinik' }, locales: ['tr', 'en', 'ar'], requestUrl: 'https://randevu.meridian-tr.example.com/', contact: { phone: '+90 216 000 0000', address: addr('Bağdat Caddesi 210', 'İstanbul', '34728', 'TR') }, clinics: [{ id: 'kadikoy', name: 'Kadıköy', street: 'Bağdat Caddesi 210', city: 'İstanbul', postalCode: '34728', country: 'TR', geo: { lat: 40.9690, lng: 29.0590 }, services: ['family', 'pediatrics'] }, { id: 'besiktas', name: 'Beşiktaş', street: 'Barbaros Bulvarı 40', city: 'İstanbul', postalCode: '34353', country: 'TR', geo: { lat: 41.0430, lng: 29.0060 }, services: ['family', 'dermatology'] }, { id: 'cankaya', name: 'Çankaya', street: 'Atatürk Bulvarı 150', city: 'Ankara', postalCode: '06680', country: 'TR', services: ['family', 'lab'] }], providers: [{ name: 'Dr. Elif Yıldız', credentials: 'Aile Hekimi', specialty: 'family', languages: ['tr', 'en', 'ar'], clinic: 'kadikoy' }], nearby: true },
  krakow: { vertical: 'clinic', brand: { name: 'Meridian Przychodnie' }, locales: ['pl', 'uk', 'en'], requestUrl: 'https://rejestracja.meridian-pl.example.com/', contact: { phone: '+48 12 000 00 00', address: addr('ul. Długa 12', 'Kraków', '31-147', 'PL') }, clinics: [{ id: 'kazimierz', name: 'Kazimierz', street: 'ul. Józefa 5', city: 'Kraków', postalCode: '31-056', country: 'PL', services: ['family', 'vaccinations'] }, { id: 'nowahuta', name: 'Nowa Huta', street: 'os. Centrum A 1', city: 'Kraków', postalCode: '31-929', country: 'PL', services: ['family', 'pediatrics'] }, { id: 'mokotow', name: 'Mokotów', street: 'ul. Puławska 100', city: 'Warszawa', postalCode: '02-620', country: 'PL', services: ['family', 'lab'] }, { id: 'lviv', name: 'Львів', street: 'вул. Городоцька 50', city: 'Lviv', postalCode: '79000', country: 'UA', services: ['family'] }], providers: [{ name: 'lek. Oksana Kowalczuk', credentials: 'Lekarz rodzinny', specialty: 'family', languages: ['pl', 'uk', 'en'], clinic: 'kazimierz' }], nearby: true },
  manila: { vertical: 'clinic', brand: { name: 'Meridian Klinika' }, siteUrl: 'https://www.meridian-klinika.ph', locales: ['fil', 'en'], requestUrl: 'https://appointment.meridian-ph.example.com/', emergencyNumber: '117', contact: { phone: '+63 2 8000 0000', address: addr('Ayala Avenue 6750', 'Makati', '1226', 'PH', 'Metro Manila') }, clinics: [{ id: 'makati', name: 'Makati', street: 'Ayala Avenue 6750', city: 'Makati', postalCode: '1226', country: 'PH', services: ['family', 'womens'] }, { id: 'qc', name: 'Quezon City', street: 'Tomas Morato Avenue 80', city: 'Quezon City', postalCode: '1103', country: 'PH', services: ['family', 'pediatrics'] }, { id: 'cebu', name: 'Cebu IT Park', street: 'Salinas Drive 2', city: 'Cebu City', postalCode: '6000', country: 'PH', services: ['family', 'lab'] }], providers: [{ name: 'Dr. Maria Santos', credentials: 'MD, FPAFP', specialty: 'family', languages: ['fil', 'en'], clinic: 'makati' }], nearby: true },
};

const built = {};
async function build(name, brief = BRIEFS[name], opts = {}) {
  const key = `${name}${opts.publish ? ':pub' : ''}`;
  if (built[key] && brief === BRIEFS[name]) return built[key];
  const img = join(ROOT, name, 'img'), out = join(ROOT, name, opts.publish ? 'pub' : 'site');
  const { spec, report } = await briefToSpec(clone(brief), { imageDir: img });
  const b = await buildSite(clone(spec), { outDir: out, baseDir: img });
  const r = { spec, report, build: b, out, img };
  if (brief === BRIEFS[name]) built[key] = r;
  return r;
}
function untranslatedPerLocale(spec, { full = false } = {}) {
  const codes = spec.locales.map(l => (typeof l === 'string' ? l : l.code).toLowerCase());
  const n = Object.fromEntries(codes.map(c => [c, []]));
  const visit = v => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== 'object') return;
    for (const c of codes) { const x = v[c]; if (x && typeof x === 'object' && x.needsTranslation === true) n[c].push(full ? String(x.text) : String(x.text).slice(0, 60)); }
    Object.values(v).forEach(visit);
  };
  visit(spec);
  return n;
}
/** A spec with every sample value confirmed (what pressing Confirm in the Review list does). */
function confirmAll(spec) {
  const s = clone(spec);
  const visit = v => { if (Array.isArray(v)) return v.forEach(visit); if (!v || typeof v !== 'object') return; delete v.placeholder; Object.values(v).forEach(visit); };
  visit(s);
  return s;
}
const visible = html => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const NEW = ['tr', 'id', 'ko', 'ka', 'ru', 'fil'];

// ── 1. starter copy, interface strings, publish check, hotel kind ─────────────────────────────────────────────────────
test('starter table: tr, id, ko, ka, ru and fil cover every key with the English {vars}', () => {
  const vars = s => [...String(s).matchAll(/\{(\w+)\}/g)].map(x => x[1]).sort().join(',');
  for (const loc of NEW) {
    const lines = STARTER_LINES[loc];
    assert.ok(lines, `${loc} has starter lines`);
    assert.deepEqual([...STARTER_KEYS.keys()].filter(id => !lines.has(id)), [], `${loc} covers every starter key`);
    for (const [id, text] of lines) {
      assert.ok(STARTER_KEYS.has(id), `${loc}: ${id} is a known key`);
      assert.equal(vars(text), vars(STARTER_KEYS.get(id)), `${loc} ${id}: same {vars} as the English`);
    }
  }
});

test('interface strings: ka, ru, fil (and tl) have every key, with the English {placeholders}', () => {
  const ph = s => [...String(s).matchAll(/\{(\w+)\}/g)].map(x => x[1]).sort().join(',');
  const en = uiTable('en');
  for (const c of ['ka', 'ru', 'fil', 'tl', 'tr', 'id', 'ko']) {
    assert.deepEqual(missingUiStrings(c), [], `${c}: every interface key`);
    const t = uiTable(c);
    for (const k of Object.keys(en)) assert.equal(ph(t[k]), ph(en[k]), `${c} ${k}: placeholders`);
  }
});

for (const name of Object.keys(BRIEFS)) {
  test(`${name}: with the model off, fewer than 6 untranslated strings per locale and no English interface`, async () => {
    const { spec, report } = await build(name);
    const per = untranslatedPerLocale(spec, { full: true });
    // what is left is the brief's own free text (tagline, room types, and the placeholder alt that names a room type),
    // never a starter line on its own, and fewer than 6 distinct strings per locale (were 65–71 cells)
    const fold = x => String(x).toLowerCase().replace(/[-\s]+/g, ' ');
    const own = [BRIEFS[name].brand?.tagline, BRIEFS[name].description, ...(BRIEFS[name].rooms || []).map(r => r.type), ...(BRIEFS[name].providers || []).map(p => p.credentials)].filter(Boolean).map(fold);
    for (const [loc, list] of Object.entries(per)) {
      const distinct = [...new Set(list)];
      assert.ok(distinct.length < 6, `${name} ${loc}: ${distinct.length} distinct untranslated: ${distinct.join(' | ')}`);
      for (const x of distinct) assert.ok(own.some(o => fold(x).includes(o)), `${name} ${loc}: "${x}" is the brief's own text`);
      // no starter key at all is left English (a placeholder alt is the "ph" line around a brief room type)
      assert.deepEqual(distinct.map(starterKeyOf).filter(k => k && k !== 'ph'), [], `${name} ${loc}`);
    }
    assert.deepEqual(report.uiNeedsTranslation, [], `${name}: interface strings exist for every locale`);
  });
}

test('the FAQ quotes the form\'s "new patient" option, and the clinician pages never say "doctors"', async () => {
  const locales = ['tr', 'id', 'ko', 'ka', 'ru', 'fil', 'en'];
  const brief = { vertical: 'clinic', brand: { name: 'Polyglot Health' }, locales, emergencyNumber: '112', requestUrl: 'https://req.polyglot.example.com/', contact: { phone: '+90 000', address: addr('1 Ana Cadde', 'İzmir', '35000', 'TR') }, clinics: [{ id: 'main', name: 'Main', street: '1 Ana Cadde', city: 'İzmir', postalCode: '35000', country: 'TR', services: ['family'] }], providers: [{ name: 'Ada Example', specialty: 'family', clinic: 'main' }] };
  const { spec } = await briefToSpec(brief, { imageDir: join(ROOT, 'poly', 'img') });
  const faq = spec.pages.find(p => p.id === 'home').sections.find(s => s.type === 'faq').items[0];
  for (const l of locales) {
    const label = uiTable(l, spec.ui).visitNew;
    assert.ok(typeof faq.a[l] === 'string' && faq.a[l].includes(label), `${l}: "${JSON.stringify(faq.a[l])}" quotes "${label}"`);
  }
  const DOCTOR = { tr: /doktor/i, id: /dokter/i, ko: /의사/, ka: /ექიმ/, ru: /врач/i, fil: /doktor|duktor/i };
  const nav = spec.pages.find(p => p.id === 'providers').navLabel;
  for (const l of NEW) assert.ok(typeof nav[l] === 'string' && !DOCTOR[l].test(nav[l]), `${l} nav: ${JSON.stringify(nav[l])}`);
  for (const l of NEW) for (const id of ['k.navClinicians', 'k.clinicians', 'k.teamTeaser']) assert.ok(!DOCTOR[l].test(STARTER_LINES[l].get(id)), `${l} ${id}: ${STARTER_LINES[l].get(id)}`);
});

test('publish refuses a served locale with untranslated starter strings, naming the exact count and keys', async () => {
  // Greek has interface strings but no starter copy: every starter line stays English on the el pages
  const brief = { vertical: 'hotel', brand: { name: 'Aurelia Nafplio' }, locales: ['el', 'en'], currency: 'EUR', bookingUrl: 'https://book.aurelia-nafplio.example.com/', contact: { phone: '+30 27520 00000', email: 'stay@aurelia-nafplio.example', address: addr('Vasileos Konstantinou 1', 'Nafplio', '21100', 'GR') } };
  const { spec } = await briefToSpec(clone(brief), { imageDir: join(ROOT, 'el', 'img') });
  const elCount = untranslatedPerLocale(spec).el.length;
  assert.ok(elCount > 20, `el: ${elCount} untranslated`);
  const probs = publishProblems(spec);
  const p = probs.find(x => /^locale "el": \d+ untranslated starter string/.test(x));
  assert.ok(p, probs.join('\n'));
  const n = Number(p.match(/^locale "el": (\d+)/)[1]);
  assert.equal(n, elCount, 'the exact count (the brief gave no free text, so every untranslated string is starter copy)');
  for (const k of ['o.introText', 'h.roomsTitle', 'c.contact']) assert.ok(p.includes(k), `names ${k}: ${p.slice(0, 400)}`);
  assert.ok(!p.includes('…'), 'every key is listed, none cut off');
  // the brief opts into machine translation later: the starter strings no longer block publishing
  const later = await briefToSpec({ ...clone(brief), machineTranslationLater: true }, { imageDir: join(ROOT, 'el2', 'img') });
  assert.equal(later.spec.machineTranslationLater, true);
  assert.ok(!publishProblems(later.spec).some(x => /starter string|no "el" text yet/.test(x)), publishProblems(later.spec).join('\n'));
  // an English locale never counts; a fully covered locale (tr) has no starter problem
  const { spec: tr } = await build('istanbul');
  assert.ok(!publishProblems(tr).some(x => /^locale "(tr|ar|en)": \d+ untranslated starter/.test(x)), publishProblems(tr).join('\n'));
});

test('a villa hotel that also has a spa is a hotel, not a spa; a spa named as one still is', async () => {
  assert.equal(hotelKind(BRIEFS.ubud), null);
  assert.equal(hotelKind({ vertical: 'hotel', brand: { name: 'Bains Nordiques du Lac', tagline: 'Chaud, froid, repos — au bord du lac.' }, locales: ['fr', 'en'] }), 'spa');
  assert.equal(hotelKind({ vertical: 'hotel', brand: { name: 'Ayung Spa', tagline: 'A day spa above the river.' }, description: 'Massage, baths and a sauna.' }), 'spa');
  const { spec, out } = await build('ubud');
  const navs = spec.pages.map(p => p.navLabel?.en).filter(Boolean);
  assert.ok(!navs.some(n => /spa/i.test(n)), navs.join());
  const home = readFileSync(join(out, 'en', 'index.html'), 'utf8');
  assert.ok(!/is a spa in/i.test(home), 'JSON-LD does not call it a spa');
  assert.ok(!/cold plunge/i.test(visible(home)), 'no invented spa copy');
});

// ── 2. emergency numbers ──────────────────────────────────────────────────────────────────────────────────────────────
test('Manila: emergencyNumber 117 contradicts the PH table (911): publishing is refused, naming both numbers', async () => {
  const { spec, report } = await build('manila');
  const probs = publishProblems(spec);
  const p = probs.find(x => /\(brief emergencyNumber\)/.test(x) && /117/.test(x));
  assert.ok(p, probs.join('\n'));
  assert.match(p, /911/);
  assert.match(p, /PH|Philippines/);
  assert.match(p, /emergencyNumberOverride/);
  assert.ok(report.emergency && report.emergency.mismatch === true, JSON.stringify(report.emergency));
  // even with every sample confirmed, the publish build refuses for the number alone
  const conf = confirmAll(spec);
  assert.deepEqual(publishProblems(conf).filter(x => !/\(brief emergencyNumber\)/.test(x) && !/no "fil" text yet|no "en" text yet/.test(x)), [], publishProblems(conf).join('\n'));
  await assert.rejects(buildSite(clone(conf), { outDir: join(ROOT, 'manila', 'pub-refused'), baseDir: join(ROOT, 'manila', 'img'), publish: true }), e => (e.problems || []).some(x => /\(brief emergencyNumber\)/.test(x) && /117/.test(x) && /911/.test(x)));
});

test('Manila with 911, or 117 with the owner override: no emergency problem; the line is labelled in Filipino', async () => {
  const ok = await build('manila-911', { ...clone(BRIEFS.manila), emergencyNumber: '911' });
  assert.ok(!publishProblems(ok.spec).some(x => /\(brief emergencyNumber\)/.test(x)), publishProblems(ok.spec).join('\n'));
  const ov = await build('manila-ov', { ...clone(BRIEFS.manila), emergencyNumberOverride: true });
  assert.ok(!publishProblems(ov.spec).some(x => /\(brief emergencyNumber\)/.test(x)), publishProblems(ov.spec).join('\n'));
  assert.equal(ov.report.emergency.override, true);
  // everything else confirmed: the publish build goes through, and every page labels the number
  const conf = confirmAll(ov.spec);
  const pubOut = join(ROOT, 'manila-ov', 'pub');
  const remaining = publishProblems(conf);
  if (!remaining.length) {
    const b = await buildSite(clone(conf), { outDir: pubOut, baseDir: ov.img, publish: true });
    assert.equal(b.publishable, true);
  }
  assert.deepEqual(remaining.filter(x => !/no "(fil|en)" text yet/.test(x)), [], remaining.join('\n'));
  for (const f of pagesIn(ov.out)) {
    const v = visible(readFileSync(f, 'utf8'));
    for (const m of v.matchAll(/117/g)) {
      const around = v.slice(Math.max(0, m.index - 60), m.index);
      assert.match(around, /emergency|Emergency|pang-emergency/, `${f.slice(ov.out.length)}: "${around}117" is labelled`);
    }
  }
  const fil = visible(readFileSync(join(ov.out, 'fil', 'index.html'), 'utf8'));
  assert.match(fil, /emergency[^.]{0,30}117/i);
  assert.ok(!/\[EN\][^.]*117/.test(fil), 'the fil line is Filipino, not English');
});

test('no brief number: the PH line reads 911 from the table; emergencyLine never returns a bare number', async () => {
  const b = { ...clone(BRIEFS.manila) };
  delete b.emergencyNumber;
  const r = await build('manila-table', b);
  assert.match(visible(readFileSync(join(r.out, 'fil', 'index.html'), 'utf8')), /emergency[^.]{0,30}911/i);
  assert.ok(!publishProblems(r.spec).some(x => /\(brief emergencyNumber\)/.test(x)));
  for (const lang of ['fil', 'tl', 'ka', 'ru', 'xx', 'qaa']) {
    const line = emergencyLine({ en: 'If this is an emergency, call {emergency}.' }, lang, '112');
    const text = typeof line === 'string' ? line : line?.text;
    assert.match(String(text), /112/);
    assert.match(String(text).replace('112', ''), /\p{L}{3,}/u, `${lang}: "${text}" is labelled`);
  }
});

// ── 3. the clinic finder ──────────────────────────────────────────────────────────────────────────────────────────────
const clinicsPage = (out, loc) => pagesIn(join(out, loc)).map(f => [f, readFileSync(f, 'utf8')]).find(([, h]) => /<div class="finder" data-finder>/.test(h));

test('Kraków + Lviv: the Polish clinics sort by postcode; Lviv (no table, no geo) is listed after them, no "off" warning', async () => {
  const { build: b, out } = await build('krakow');
  assert.ok(!b.warnings.some(w => /sort by distance is off/.test(w)), b.warnings.join('\n'));
  const w = b.warnings.find(x => /distance unknown/.test(x));
  assert.ok(w && /lviv/.test(w) && !/kazimierz|mokotow|nowahuta/.test(w), w);
  const [, html] = clinicsPage(out, 'pl');
  assert.match(html, /data-finder-near[^>]*data-cc="pl"/);
  assert.match(html, /data-nodist="[^"]+"/);
  const lviv = html.match(/<li class="clinic" id="clinic-lviv"[^>]*>/)[0];
  assert.ok(!/data-lat/.test(lviv), lviv);
  assert.equal((html.match(/<li class="clinic"[^>]*data-lat=/g) || []).length, 3);
});

test('Istanbul: two clinics with geo give an area picker; Ankara (no geo) is listed after them', async () => {
  const { build: b, out } = await build('istanbul');
  assert.ok(!b.warnings.some(w => /sort by distance is off/.test(w)), b.warnings.join('\n'));
  const [, html] = clinicsPage(out, 'tr');
  assert.match(html, /<form class="finder-controls" data-finder-near[^>]*data-area/);
  assert.deepEqual([...html.matchAll(/<option value="(A\d+)"/g)].map(m => m[1]), ['A0', 'A1']);
  assert.ok(!/data-lat/.test(html.match(/<li class="clinic" id="clinic-cankaya"[^>]*>/)[0]));
});

test('Manila (no table, no geo anywhere) still turns distance sort off honestly', async () => {
  const { build: b, out } = await build('manila');
  assert.ok(b.warnings.some(w => /sort by distance is off/.test(w)));
  const [, html] = clinicsPage(out, 'fil');
  assert.ok(!/<form[^>]*data-finder-near/.test(html));
});

test('in a browser: 31-060 lists Kazimierz first and Lviv last ("distance unknown"); 00-950 then "abc" restores the usual order with no distances', async () => {
  const { out } = await build('krakow');
  const [file] = clinicsPage(out, 'pl');
  const path = '/' + file.slice(out.length + 1).split(/[\\/]/).join('/');
  const srv = await serveStatic(out);
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  try {
    const tab = await browser.newPage();
    await tab.goto(srv.origin + path, { waitUntil: 'networkidle0' });
    const ids = () => tab.$$eval('[data-clinic]', ls => ls.map(l => l.id.replace('clinic-', '')));
    const dists = () => tab.$$eval('[data-clinic] [data-dist]', ds => ds.map(d => d.textContent.trim()));
    const usual = await ids();
    const submit = async code => {
      await tab.$eval('[data-finder-near] input', (i, v) => { i.value = v; }, code);
      await tab.$eval('[data-finder-status]', s => { s.textContent = ''; });
      await tab.$eval('[data-finder-near]', f => f.requestSubmit());
      await tab.waitForFunction(() => document.querySelector('[data-finder-status]').textContent.length > 0);
    };
    await submit('31-060');
    let order = await ids();
    assert.equal(order[0], 'kazimierz', order.join());
    assert.equal(order.at(-1), 'lviv', order.join());
    const nodist = await tab.$eval('[data-finder-near]', f => f.getAttribute('data-nodist'));
    assert.equal((await dists()).at(-1), nodist, 'Lviv is marked "distance unknown"');
    assert.match((await dists())[1], /\d/);
    await submit('00-950');
    order = await ids();
    assert.equal(order[0], 'mokotow', order.join());
    assert.equal(order.at(-1), 'lviv');
    await submit('abc');
    assert.deepEqual(await ids(), usual, 'the usual order is back');
    assert.deepEqual((await dists()).filter(Boolean), [], 'no distance labels left');
    const status = await tab.$eval('[data-finder-status]', s => s.textContent);
    assert.match(status, /ABC/);
    const shown = await tab.$$eval('[data-clinic] [data-dist]', ds => ds.filter(d => d.offsetParent && /km/.test(d.textContent)).length);
    assert.equal(shown, 0);
  } finally { await browser.close(); await srv.close?.(); }
});
