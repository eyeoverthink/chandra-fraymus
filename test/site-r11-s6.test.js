// Round 11 website fixes, part S6 (audit: F:/Claude-Work/chandra-gauntlet/r11-site.md). No network, no worker, no model.
//   1. interface strings, the emergency line and the request notice for th, pl, uk and hi: no English chrome, no [EN]
//      runs in the header, footer, skip link, forms, breadcrumbs or preview notes with the model off;
//   2. a heritage-town scene (old town / riverside: lanterns, ochre walls, tiled roofs, a river, wooden boats) chosen
//      from the brief's own words and a short place list (Hoi An, Hue, Luang Prabang, Malacca, Kyoto Gion …), for the
//      drawn art and the generated-photo prompt alike; rice terraces stay for terrace and countryside briefs;
//   3. Bangkok (TH) and Kraków (PL) postcode tables, so those clinic finders sort by distance.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import puppeteer from 'puppeteer';
import sharp from 'sharp';
import { buildSite, missingUiStrings, serveStatic } from '../server/media/site-builder.js';
import { briefToSpec, emergencyLine, CLINIC_STARTER } from '../server/media/site-spec.js';
import { artSvg, detectSetting } from '../server/media/site-art.js';
import { photoPrompt } from '../server/media/site-photos.js';
import { nationalLookup, NATIONAL_POSTAL } from '../server/media/postal-centroids.js';
import { pickZipTable } from '../server/media/zip-centroids.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';
import { BRIEFS } from '../scripts/site-matrix-briefs.mjs';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-r11-s6-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const pagesIn = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? pagesIn(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : []));
async function build(name, brief = BRIEFS[name], opts = {}) {
  const img = join(ROOT, name, 'img'), out = join(ROOT, name, 'site');
  const { spec, report } = await briefToSpec(brief, { imageDir: img, ...opts });
  const b = await buildSite(JSON.parse(JSON.stringify(spec)), { outDir: out, baseDir: img });
  return { spec, report, build: b, out };
}

// ── 1. interface strings ───────────────────────────────────────────────────────────────────────────────────
// The parts of a page that are the interface, not the brief's own copy: the skip link, header, footer, forms, breadcrumbs
// and preview notes. With the model off the brief's body copy stays [EN] where no starter text exists; the chrome must not.
const chromeOf = html => {
  const h = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '');
  const grab = re => [...h.matchAll(re)].map(m => m[0]);
  return [
    ...grab(/<a class="skip"[\s\S]*?<\/a>/g), ...grab(/<header[\s\S]*?<\/header>/g), ...grab(/<footer[\s\S]*?<\/footer>/g),
    ...grab(/<form[\s\S]*?<\/form>/g), ...grab(/<nav class="crumbs"[\s\S]*?<\/nav>/g), ...grab(/<div class="wrap preview-banner"[\s\S]*?<\/div>/g),
  ].join('\n');
};
// the brief's own English tagline in the header is the brief's copy, not interface (a model would translate it)
// (and the brief's own room types, which the booking form lists as the brief wrote them)
const briefCopy = b => [b.brand?.tagline, ...(b.rooms || []).map(r => r.type && r.type[0].toUpperCase() + r.type.slice(1))].filter(Boolean);
const withoutTagline = (chrome, brief) => briefCopy(brief).reduce((c, t) => c.split(`[EN] ${t}`).join('').split(t).join(''), chrome);
const englishLeft = (html, brief) => (withoutTagline(chromeOf(html), brief).match(/<span lang="en" dir="ltr">[^<]+<\/span>/g) || []);

test('th, pl, uk and hi have every interface string; the emergency line and notice are in the language', () => {
  for (const l of ['th', 'pl', 'uk', 'hi']) assert.deepEqual(missingUiStrings(l), [], l);
  assert.equal(emergencyLine({ en: 'Call {emergency}.' }, 'pl', '999 lub 112'), 'Numer alarmowy: 999 lub 112', 'a language without its own phrase still gets the label');
  const sentence = { th: /ฉุกเฉิน/, pl: /nagłym wypadku/, uk: /невідкладної/, hi: /आपात/ };
  for (const [l, re] of Object.entries(sentence)) {
    // the starter phrase is bundled: the footer line and the request notice are not English
    const t = emergencyLine(CLINIC_STARTER.footerNote, l, '112');
    assert.match(t, re, `${l} footer line: ${t}`);
    assert.doesNotMatch(t, /emergency/i, l);
    const n = emergencyLine(CLINIC_STARTER.notice, l, '112');
    assert.match(n, re, `${l} request notice: ${n}`);
    assert.doesNotMatch(n, /\b(symptoms|diagnoses|emergency)\b/i, l);
  }
});

for (const [name, dirs] of [['r11-bkk-clinics', ['th']], ['r11-krakow-med', ['pl', 'uk']], ['r11-kerala-backwaters', ['hi']], ['r11-hoian-vn', ['vi']]]) {
  test(`${name}: ${dirs.join(', ')} pages carry no English chrome and no [EN] in the interface (model off)`, async () => {
    const r = await build(name);
    assert.deepEqual(r.spec.uiNeedsTranslation || [], [], 'no interface string falls back to English');
    for (const d of dirs) for (const f of pagesIn(join(r.out, d))) {
      const html = readFileSync(f, 'utf8'), chrome = withoutTagline(chromeOf(html), BRIEFS[name]);
      assert.deepEqual(englishLeft(html, BRIEFS[name]), [], `${d}: English chrome in ${f}`);
      assert.doesNotMatch(chrome, /\[EN\]/, `${d}: an [EN] run in the interface of ${f}: ${(chrome.match(/[^<>]*\[EN\][^<>]*/) || [''])[0]}`);
    }
  });
}

// ── 2. the heritage-town scene ────────────────────────────────────────────────────────────────────────────────
const hotel = (name, city, country, text, extra = {}) => ({ vertical: 'hotel', brand: { name }, description: text, locales: ['en'], contact: { address: { street: '1 Main Street', city, country } }, ...extra });

test('Hoi An: the heritage scene, drawn with lanterns, ochre walls, tiled roofs, a river and wooden boats, never rice terraces', () => {
  const look = detectSetting(BRIEFS['r11-hoian-vn'], 'hospitality', { explain: true });
  assert.equal(look.setting, 'heritage', JSON.stringify(look.scores));
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const svg = artSvg({ subject: 'hero', setting: 'heritage', seed, country: 'VN' });
    for (const cls of ['lantern', 'ochre-wall', 'tiled-roof', 'river', 'wooden-boat']) assert.match(svg, new RegExp(`class="${cls}`), `seed ${seed}: ${cls}`);
    assert.doesNotMatch(svg, /rice-terrace|thatched-villa|class="cypress"|class="terracotta"/, `seed ${seed}`);
  }
  const p = photoPrompt({ subject: 'hero', setting: 'heritage', kind: null, season: 'summer', city: 'Hoi An', country: 'VN' }).prompt;
  for (const w of [/lantern/i, /ochre/i, /tiled roof/i, /river/i, /boat/i]) assert.match(p, w);
  assert.doesNotMatch(p, /rice terrace|thatched/i);
});

test('the Hoi An brief built with generated photos asks for the heritage scene, not terraces', async () => {
  const seen = [];
  const painter = async items => Promise.all(items.map(async (it, i) => { seen.push(it); return { ok: true, buffer: await sharp({ create: { width: it.width, height: it.height, channels: 3, background: { r: 120, g: 90, b: 60 } } }).png().toBuffer(), seed: it.seed, model: 'fake-sdxl', paintedOn: 'fake' }; }));
  const r = await build('r11-hoian-photos', { ...BRIEFS['r11-hoian-vn'], siteImages: 'generated' }, { photoPainter: painter });
  assert.ok(seen.length >= 4, `painted ${seen.length}`);
  for (const it of seen) assert.doesNotMatch(it.prompt, /rice terrace/i, it.prompt);
  assert.ok(seen.some(it => /lantern/i.test(it.prompt) && /river/i.test(it.prompt)), seen.map(i => i.prompt).join('\n'));
  assert.equal(r.report.look.setting, 'heritage');
});

test('heritage towns route to the scene from the brief itself (words and a short place list); terraces and Europe keep theirs', () => {
  const rows = [
    ['Hue', hotel('Perfume River House', 'Huế', 'VN', 'A small hotel beside the Perfume River near the Imperial City.'), 'heritage'],
    ['Luang Prabang', hotel('Maison Mekong', 'Luang Prabang', 'LA', 'A guesthouse in a restored colonial house where the Nam Khan meets the Mekong.'), 'heritage'],
    ['Malacca', hotel('Jonker House', 'Malacca', 'MY', 'A boutique hotel in a restored shophouse on the Malacca River.'), 'heritage'],
    ['Kyoto Gion', hotel('Machiya Gion Shirakawa', 'Kyoto', 'JP', 'A restored machiya in Gion, beside the Shirakawa canal.'), 'heritage'],
    ['Penang George Town', hotel('Clan Jetty Inn', 'George Town', 'MY', 'Heritage shophouse rooms in George Town, a UNESCO old town.'), 'heritage'],
    ['words only', hotel('Lantern Quarter Guesthouse', 'Somewhere', 'TH', 'A guesthouse in the heritage old town, silk lanterns along the river lanes.'), 'heritage'],
    ['Bali terraces', BRIEFS['r9-bali-villas'], 'tropical'],
    ['Sapa terraces', hotel('Terrace Homestay', 'Sapa', 'VN', 'A countryside homestay among rice terraces and bamboo, trekking in the hills.'), 'tropical'],
    ['Prague old town', hotel('Hotel Staré Město', 'Prague', 'CZ', 'A hotel in the old town of Prague, steps from the square.'), 'eurocity'],
    ['Lisbon old town', hotel('Casa Alfama', 'Lisbon', 'PT', 'A townhouse hotel in the old town, with heritage tiles and lanterns on the street.'), 'eurocity'],
  ];
  const bad = rows.map(([n, b, want]) => ({ n, want, got: detectSetting(b, 'hospitality').setting })).filter(x => x.want !== x.got);
  assert.deepEqual(bad, []);
  // rice terraces are still drawn for a terrace brief
  assert.ok([1, 2, 3, 4, 5, 6].some(seed => /class="rice-terrace"/.test(artSvg({ subject: 'hero', setting: 'tropical', seed, country: 'VN' }))));
  assert.match(artSvg({ subject: 'hero', setting: 'heritage', seed: 3, country: 'JP' }), /class="wooden-boat/);
});

// ── 3. Bangkok and Kraków postcodes ─────────────────────────────────────────────────────────────────────────
test('Thai and Polish postcode tables: approximate centroids, labelled hand-built', () => {
  for (const cc of ['TH', 'PL']) assert.match(NATIONAL_POSTAL[cc].label, /approximat/i, cc);
  const near = (a, b, tol) => Math.abs(a[0] - b[0]) < tol && Math.abs(a[1] - b[1]) < tol;
  assert.ok(near(nationalLookup('TH', '10110'), [13.73, 100.57], 0.03), 'Khlong Toei / Phrom Phong');
  assert.ok(near(nationalLookup('TH', '10900'), [13.82, 100.57], 0.05), 'Chatuchak / Lat Phrao');
  assert.ok(near(nationalLookup('TH', '50200'), [18.79, 98.98], 0.1), 'Chiang Mai falls back to its province');
  assert.equal(nationalLookup('TH', '1011'), null, 'not a Thai postcode');
  assert.ok(near(nationalLookup('PL', '31-019'), [50.06, 19.94], 0.02), 'Kraków Stare Miasto');
  assert.ok(near(nationalLookup('PL', '31923'), [50.07, 20.04], 0.03), 'Nowa Huta, written without the dash');
  assert.ok(near(nationalLookup('PL', '00-950'), [52.23, 21.01], 0.1), 'Warsaw');
  assert.equal(nationalLookup('PL', '310190'), null, 'not a Polish postcode');
  assert.equal(pickZipTable(true, ['10110', '10900'], { countries: ['TH', 'TH'] }).id, 'th-postal');
  assert.equal(pickZipTable(true, ['31-019', '30-504'], { countries: ['PL', 'PL'] }).id, 'pl-postal');
});

test('every country with a clinic brief in the site matrix has a postcode table', () => {
  const have = new Set(['US', 'CA', ...Object.keys(NATIONAL_POSTAL)]), missing = new Set();
  for (const b of Object.values(BRIEFS)) if (/clinic|health|medical/.test(b.vertical)) for (const c of [b.contact?.address?.country, ...(b.clinics || []).map(x => x.country)].filter(Boolean)) if (!have.has(String(c).toUpperCase())) missing.add(c);
  assert.deepEqual([...missing], []);
});

test('in a browser: Bangkok and Kraków clinics sort by distance, with no "sort is off" warning', async () => {
  const bkk = await build('r11-bkk-clinics'), krk = await build('r11-krakow-med');
  for (const r of [bkk, krk]) assert.ok(!r.build.warnings.some(w => /sort by distance is off/.test(w)), r.build.warnings.join(' | '));
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  const pathOf = (r, l) => '/' + pagesIn(join(r.out, l)).find(f => /<form[^>]*data-finder-near/.test(readFileSync(f, 'utf8'))).slice(r.out.length + 1).replace(/\\/g, '/').replace(/index\.html$/, '');
  const order = async (r, l, zip) => {
    const srv = await serveStatic(r.out);
    try {
      const tab = await browser.newPage(); await tab.goto(srv.origin + pathOf(r, l), { waitUntil: 'load' });
      await tab.type('[data-finder-near] input', zip); await tab.click('[data-finder-near] button');
      return await tab.evaluate(() => ({ ids: [...document.querySelectorAll('[data-clinic]')].map(li => li.id), status: document.querySelector('[data-finder-status]').textContent }));
    } finally { await srv.close(); }
  };
  try {
    for (const [zip, first] of [['10110', 'clinic-phrom'], ['10900', 'clinic-ladprao'], ['10700', 'clinic-thonburi']]) {
      const o = await order(bkk, 'en', zip); assert.equal(o.ids[0], first, `${zip}: ${JSON.stringify(o)}`);
      assert.match(o.status, /^Sorted by distance from/, o.status);
    }
    for (const [zip, first] of [['31-923', 'clinic-nowa-huta'], ['30-504', 'clinic-podgorze'], ['31-019', 'clinic-stare']]) {
      const o = await order(krk, 'en', zip); assert.equal(o.ids[0], first, `${zip}: ${JSON.stringify(o)}`);
      assert.match(o.status, /^Sorted by distance from/, o.status);
    }
    // the Thai and Polish pages sort too, in their own language
    const th = await order(bkk, 'th', '10900'); assert.equal(th.ids[0], 'clinic-ladprao');
    const pl = await order(krk, 'pl', '31-923'); assert.equal(pl.ids[0], 'clinic-nowa-huta'); assert.match(pl.status, /Posortowano/);
  } finally { await browser.close(); }
});
