// Round 17 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r17-site.md). No network, no worker, no model.
//   1. the hotel and clinic starter copy in every language with interface strings: with the model off, the audit's five
//      briefs (ar/fr/en riads, ja/en/zh-TW resort, pt-PT, es-MX and sw clinics) show only the brief's own free text as
//      untranslated (under 6 strings per locale, was 61–71), no "[EN]" in any menu, and ar pages stay right to left;
//   2. region variants: zh-TW reads Traditional Chinese (預訂, 選單), never Simplified; a Traditional request with only a
//      Simplified string counts as missing instead of silently using it;
//   3. clinics with geo { lat, lng } and no bundled postal table (Mexico) keep distance sort (an area picker built from
//      the clinics' own coordinates), with no warning; Kenya (no table, no geo) is still refused honestly.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import puppeteer from 'puppeteer';
import { buildSite, missingUiStrings, serveStatic, uiTable } from '../server/media/site-builder.js';
import { briefToSpec, emergencyLine } from '../server/media/site-spec.js';
import { localeChain, pickLocale } from '../server/media/site-ui-strings.js';
import { STARTER_KEYS, STARTER_LINES } from '../server/media/site-starter-i18n.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';

process.env.CHANDRA_SITE_MODEL = 'off';
const ROOT = mkdtempSync(join(os.tmpdir(), 'site-r17-fix-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const pagesIn = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? pagesIn(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : []));

// the audit's five briefs, unchanged (fictional businesses, .example domains)
const addr = (street, city, postalCode, country, region) => ({ street, city, postalCode, country, ...(region ? { region } : {}) });
const BRIEFS = {
  maroc: { vertical: 'hotel', brand: { name: 'Aurelia Riads Maroc', tagline: 'Two riads: one in the Marrakech medina, one on the Essaouira ramparts.' }, description: 'Restored riads with tiled courtyards, roof terraces and hammams; walk to the souks in Marrakech, or to the fishing port and Atlantic beach in Essaouira.', locales: ['ar', 'fr', 'en'], currency: 'MAD', bookingUrl: 'https://book.aurelia-maroc.example/', contact: { phone: '+212 524 000 000', email: 'riads@aurelia-maroc.example', address: addr('Derb Sidi Bouloukat 12', 'Marrakech', '40000', 'MA') }, properties: [{ id: 'marrakech', name: 'Riad Aurelia Marrakech', city: 'Marrakech', country: 'MA', bookingCode: 'AUR-RAK' }, { id: 'essaouira', name: 'Riad Aurelia Essaouira', city: 'Essaouira', country: 'MA', bookingCode: 'AUR-ESS' }], rooms: [{ property: 'marrakech', type: 'courtyard room', price: { from: 1900 }, sleeps: 2, sizeM2: 26 }, { property: 'essaouira', type: 'ocean suite', price: { from: 2600 }, sleeps: 3, sizeM2: 40 }] },
  ishigaki: { vertical: 'hotel', brand: { name: 'Aurelia Ishigaki Reef Resort', tagline: 'Twenty villas on a coral beach in the Yaeyama islands.' }, description: 'A beach resort on Ishigaki island, Okinawa: turquoise water over a coral reef, snorkelling at Kabira Bay, mangrove kayaking and Yaeyama soba under the palm trees.', locales: ['ja', 'en', 'zh-TW'], currency: 'JPY', bookingUrl: 'https://book.aurelia-ishigaki.example/', contact: { phone: '+81 980 00 0000', email: 'stay@aurelia-ishigaki.example', address: addr('1-2 Kabira', 'Ishigaki', '907-0453', 'JP', 'Okinawa') }, rooms: [{ type: 'reef villa', price: { from: 68000 }, sleeps: 2, sizeM2: 52 }, { type: 'garden room', price: { from: 39000 }, sleeps: 2, sizeM2: 34 }] },
  pt: { vertical: 'clinic', brand: { name: 'Meridian Clínicas' }, locales: ['pt-PT', 'en'], requestUrl: 'https://marcacoes.meridian-pt.example/', contact: { phone: '+351 21 000 0000', address: addr('Avenida da Liberdade 100', 'Lisboa', '1250-146', 'PT') }, clinics: [{ id: 'liberdade', name: 'Liberdade', street: 'Avenida da Liberdade 100', city: 'Lisboa', postalCode: '1250-146', country: 'PT', services: ['family', 'vaccinations'] }, { id: 'alvalade', name: 'Alvalade', street: 'Avenida da Igreja 20', city: 'Lisboa', postalCode: '1700-239', country: 'PT', services: ['family', 'pediatrics'] }, { id: 'boavista', name: 'Boavista', street: 'Avenida da Boavista 1200', city: 'Porto', postalCode: '4100-130', country: 'PT', services: ['family', 'lab'] }], providers: [{ name: 'Dra. Inês Carvalho', credentials: 'Médica de Família', specialty: 'family', languages: ['pt', 'en'], clinic: 'alvalade' }], nearby: true },
  mx: { vertical: 'clinic', brand: { name: 'Meridian Clínicas México' }, locales: ['es-MX', 'en'], requestUrl: 'https://citas.meridian-mx.example/', contact: { phone: '+52 55 0000 0000', address: addr('Av. Álvaro Obregón 120', 'Ciudad de México', '06700', 'MX', 'CDMX') }, clinics: [{ id: 'roma', name: 'Roma Norte', street: 'Av. Álvaro Obregón 120', city: 'Ciudad de México', postalCode: '06700', country: 'MX', geo: { lat: 19.4194, lng: -99.1617 }, services: ['family', 'womens'] }, { id: 'coyoacan', name: 'Coyoacán', street: 'Av. Miguel Ángel de Quevedo 500', city: 'Ciudad de México', postalCode: '04000', country: 'MX', geo: { lat: 19.3467, lng: -99.1617 }, services: ['family', 'pediatrics'] }, { id: 'polanco', name: 'Polanco', street: 'Av. Presidente Masaryk 200', city: 'Ciudad de México', postalCode: '11560', country: 'MX', geo: { lat: 19.4326, lng: -99.1950 }, services: ['family', 'dermatology'] }], providers: [{ name: 'Dra. Mariana López', credentials: 'Médica General', specialty: 'family', languages: ['es', 'en'], clinic: 'roma' }], nearby: true },
  ke: { vertical: 'clinic', brand: { name: 'Meridian Kliniki Kenya' }, locales: ['sw', 'en'], requestUrl: 'https://miadi.meridian-ke.example/', contact: { phone: '+254 20 000 0000', address: addr('Ngong Road 45', 'Nairobi', '00100', 'KE') }, clinics: [{ id: 'kilimani', name: 'Kilimani', street: 'Ngong Road 45', city: 'Nairobi', postalCode: '00100', country: 'KE', services: ['family', 'vaccinations'] }, { id: 'westlands', name: 'Westlands', street: 'Waiyaki Way 12', city: 'Nairobi', postalCode: '00800', country: 'KE', services: ['family', 'pediatrics', 'lab'] }, { id: 'nyali', name: 'Nyali', street: 'Links Road 3', city: 'Mombasa', postalCode: '80118', country: 'KE', services: ['family'] }], providers: [{ name: 'Dkt. Achieng Otieno', credentials: 'MBChB', specialty: 'family', languages: ['sw', 'en'], clinic: 'westlands' }], nearby: true },
};

const built = {};
async function build(name, brief = BRIEFS[name]) {
  if (built[name] && brief === BRIEFS[name]) return built[name];
  const img = join(ROOT, name, 'img'), out = join(ROOT, name, 'site');
  const { spec, report } = await briefToSpec(brief, { imageDir: img });
  const b = await buildSite(JSON.parse(JSON.stringify(spec)), { outDir: out, baseDir: img });
  const r = { spec, report, build: b, out };
  if (brief === BRIEFS[name]) built[name] = r;
  return r;
}
/** needsTranslation cells per locale in a spec. */
function untranslatedPerLocale(spec) {
  const codes = spec.locales.map(l => (typeof l === 'string' ? l : l.code).toLowerCase());
  const n = Object.fromEntries(codes.map(c => [c, []]));
  const visit = v => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== 'object') return;
    for (const c of codes) { const x = v[c]; if (x && typeof x === 'object' && x.needsTranslation === true) n[c].push(String(x.text).slice(0, 60)); }
    Object.values(v).forEach(visit);
  };
  visit(spec);
  return n;
}
const navsOf = html => [...html.matchAll(/<nav\b[^>]*>[\s\S]*?<\/nav>/g)].map(m => m[0]).filter(n => !/class="langs"/.test(n));
const visible = html => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '');

// ── 1. starter copy ────────────────────────────────────────────────────────────────────────────────────────────────
test('starter table: every language covers every key, and every line keeps the English {vars}', () => {
  const vars = s => [...String(s).matchAll(/\{(\w+)\}/g)].map(x => x[1]).sort().join(',');
  const full = ['ar', 'ja', 'zh-Hans', 'zh-Hant', 'sw', 'pt', 'de', 'it', 'nl', 'vi', 'th', 'pl', 'uk', 'hi'];
  for (const loc of full) {
    const lines = STARTER_LINES[loc];
    assert.ok(lines, `${loc} has starter lines`);
    const missing = [...STARTER_KEYS.keys()].filter(id => !lines.has(id));
    assert.deepEqual(missing, [], `${loc} covers every starter key`);
  }
  for (const [loc, lines] of Object.entries(STARTER_LINES)) for (const [id, text] of lines) {
    assert.ok(STARTER_KEYS.has(id), `${loc}: ${id} is a known key`);
    assert.equal(vars(text), vars(STARTER_KEYS.get(id)), `${loc} ${id}: same {vars} as the English`);
    assert.ok(text.trim() && !/^TODO\b/.test(text), `${loc} ${id}: not empty`);
  }
});

for (const name of Object.keys(BRIEFS)) {
  test(`${name}: with the model off, fewer than 6 untranslated strings per locale and no [EN] in any menu`, async () => {
    const { spec, report, build: b, out } = await build(name);
    const per = untranslatedPerLocale(spec);
    for (const [loc, list] of Object.entries(per)) assert.ok(list.length < 6, `${name} ${loc}: ${list.length} untranslated: ${list.join(' | ')}`);
    assert.deepEqual(report.uiNeedsTranslation, [], `${name}: interface strings exist for every locale`);
    // publishing still waits for a person (sample facts, the brief's own untranslated text)
    assert.equal(b.publishable, false, `${name}: not publishable with the model off`);
    for (const f of pagesIn(out)) {
      const html = readFileSync(f, 'utf8');
      const lang = (html.match(/<html[^>]*\blang="([^"]+)"/) || [])[1] || '';
      if (lang.startsWith('en')) continue;
      for (const nav of navsOf(html)) assert.ok(!/\[EN\]/.test(nav) && !/lang="en"/.test(nav), `${name} ${f.slice(out.length)}: menu has English: ${nav.slice(0, 300)}`);
      if (lang === 'ar') assert.match(html, /<html[^>]*\bdir="rtl"/, `${name} ${f.slice(out.length)}: ar page is right to left`);
    }
  });
}

test('the brief\'s own untranslated text still shows marked [EN] in the preview (never silently English)', async () => {
  const { out } = await build('ishigaki');
  const ja = readFileSync(join(out, 'ja', 'index.html'), 'utf8');
  // round 21: marked as English by lang="en"; no "[EN]" marker in built output
  assert.match(ja, /<span lang="en" dir="ltr">Twenty villas on a coral beach/);
  assert.doesNotMatch(ja, /\[EN\]/);
  assert.match(ja, /ホテル/, 'the Japanese starter copy is there');
});

test('known room words: "garden room" and "courtyard room" are starter rooms, "ocean suite" a known word', async () => {
  const { spec } = await build('maroc');
  const rooms = spec.pages.find(p => p.id === 'rooms').sections.find(s => s.type === 'cards').items;
  assert.equal(rooms[0].title.ar, 'غرفة مطلة على الفناء');
  assert.equal(rooms[0].title.fr, 'Chambre côté patio');
  assert.equal(rooms[1].title.en, 'Ocean suite');
  assert.equal(typeof rooms[1].title.ar, 'string');
  const { spec: s2 } = await build('ishigaki');
  const r2 = s2.pages.find(p => p.id === 'rooms').sections.find(s => s.type === 'cards').items;
  assert.equal(r2[1].title.ja, 'ガーデンルーム');
  assert.equal(r2[1].title['zh-tw'], '花園客房');
});

// ── 2. region variants ─────────────────────────────────────────────────────────────────────────────────────────────
test('localeChain: zh-TW / zh-HK / zh-Hant never reach Simplified zh; zh-CN does; pt-BR reads pt-BR then pt', () => {
  for (const c of ['zh-TW', 'zh-tw', 'zh-HK', 'zh-Hant', 'zh-Hant-TW', 'zh-MO']) {
    assert.ok(!localeChain(c).includes('zh'), `${c} skips zh`);
    assert.ok(localeChain(c).includes('zh-Hant'), `${c} reads zh-Hant`);
  }
  for (const c of ['zh', 'zh-CN', 'zh-SG', 'zh-Hans']) assert.ok(localeChain(c).includes('zh'), `${c} reads zh`);
  const br = localeChain('pt-BR');
  assert.ok(br.includes('pt-BR') && br.indexOf('pt-BR') < br.indexOf('pt'), br.join());
  assert.ok(!localeChain('pt-PT').includes('pt-BR'));
  assert.equal(pickLocale({ zh: '简体' }, 'zh-TW'), undefined, 'only Simplified: missing, not silently Simplified');
  assert.equal(pickLocale({ zh: '简体', 'zh-Hant': '繁體' }, 'zh-tw'), '繁體');
  assert.equal(pickLocale({ es: 'Hola' }, 'es-MX'), 'Hola');
  assert.deepEqual(missingUiStrings('zh-tw'), []);
  assert.deepEqual(missingUiStrings('zh-hk'), []);
  // a spec.ui override for zh (Simplified) is not applied to a Traditional page
  assert.deepEqual(missingUiStrings('zh-tw', { zh: { menu: '菜单' } }), []);
  // a starter phrase with only a Simplified line is not used on a Traditional page
  const line = emergencyLine({ en: 'In an emergency call {emergency}.', zh: '如遇紧急情况，请拨打 {emergency}。' }, 'zh-tw', '119');
  assert.ok(!/紧急|请/.test(line), line);
  assert.match(line, /119/);
});

test('Okinawa zh-TW pages are Traditional Chinese: 預訂 and 選單, no 预订, 菜单 or 内容', async () => {
  const { out, report } = await build('ishigaki');
  const home = readFileSync(join(out, 'zh-tw', 'index.html'), 'utf8');
  assert.match(home, /預訂/);
  assert.match(home, /選單/);
  for (const f of pagesIn(join(out, 'zh-tw'))) {
    const h = visible(readFileSync(f, 'utf8'));
    for (const simp of ['预订', '菜单', '内容', '酒店']) assert.ok(!h.includes(simp), `${f}: Simplified "${simp}"`);
  }
  assert.ok(!report.uiNeedsTranslation.includes('zh-tw'));
});

// ── 3. distance sort from clinic coordinates ───────────────────────────────────────────────────────────────────────
const clinicsPage = (out, loc) => pagesIn(join(out, loc)).map(f => [f, readFileSync(f, 'utf8')]).find(([, h]) => /<div class="finder" data-finder>/.test(h));

test('Mexico: every clinic has geo, so distance sort stays on (no warning), with data-lat on all 3 clinics', async () => {
  const { build: b, out } = await build('mx');
  assert.ok(!b.warnings.some(w => /sort by distance is off/.test(w)), b.warnings.join('\n'));
  const [, html] = clinicsPage(out, 'es-mx');
  assert.equal((html.match(/data-lat="/g) || []).length, 3);
  assert.match(html, /<form class="finder-controls" data-finder-near[^>]*data-area/);
  assert.match(html, /<select[^>]*id="cf-[^"]*-area"/);
});

test('one clinic without geo and no table: the other two still sort (area picker); the warning names only that clinic', async () => {
  // round 18 (controller ruling): an uncovered clinic is listed after the sortable ones ("distance unknown") instead of
  // switching distance sort off for the whole network
  const brief = JSON.parse(JSON.stringify(BRIEFS.mx));
  delete brief.clinics[1].geo;
  const { build: b, out } = await build('mx-partial', brief);
  assert.ok(!b.warnings.some(x => /sort by distance is off/.test(x)), b.warnings.join('\n'));
  const w = b.warnings.find(x => /distance unknown/.test(x));
  assert.ok(w, 'warned');
  assert.match(w, /coyoacan \(04000\)/);
  assert.ok(!/roma|polanco/.test(w), w);
  const [, html] = clinicsPage(out, 'es-mx');
  assert.match(html, /<form[^>]*data-finder-near[^>]*data-area/);
  assert.deepEqual([...html.matchAll(/<option value="(A\d+)"/g)].map(m => m[1]), ['A0', 'A2']);
});

test('Kenya (no table, no geo) is still refused honestly; Portugal still sorts by postcode', async () => {
  const ke = await build('ke');
  assert.ok(ke.build.warnings.some(w => /sort by distance is off/.test(w) && /kilimani/.test(w)));
  const [, kh] = clinicsPage(ke.out, 'sw');
  assert.ok(!/data-lat=|<form[^>]*data-finder-near/.test(kh));
  const pt = await build('pt');
  assert.ok(!pt.build.warnings.some(w => /sort by distance is off/.test(w)));
  const [, ph] = clinicsPage(pt.out, 'pt-pt');
  assert.match(ph, /data-finder-near[^>]*data-cc="pt"/i);
  assert.match(ph, /<input id="cf-[^"]*-zip"/);
});

test('in a browser: choosing Coyoacán lists Coyoacán first, then Roma Norte, then Polanco', async () => {
  const { out } = await build('mx');
  const [file] = clinicsPage(out, 'es-mx');
  const path = '/' + file.slice(out.length + 1).split(/[\\/]/).join('/');
  const srv = await serveStatic(out);
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  try {
    const tab = await browser.newPage();
    await tab.goto(srv.origin + path, { waitUntil: 'networkidle0' });
    assert.equal(await tab.$eval('[data-finder-near]', f => f.hidden), false);
    const value = await tab.$eval('[data-finder-near] select', s => [...s.options].find(o => /Coyoac/.test(o.textContent)).value);
    await tab.select('[data-finder-near] select', value);
    await tab.$eval('[data-finder-near]', f => f.requestSubmit());
    await tab.waitForFunction(() => document.querySelector('[data-finder-status]').textContent.length > 0);
    const order = await tab.$$eval('[data-clinic] h3', hs => hs.map(h => h.textContent));
    assert.deepEqual(order.map(x => x.replace(/^Meridian Clínicas México /, '')), ['Coyoacán', 'Roma Norte', 'Polanco']);
    const status = await tab.$eval('[data-finder-status]', s => s.textContent);
    assert.match(status, /Coyoacán/);
    const dist = await tab.$$eval('[data-clinic] [data-dist]', ds => ds.map(d => d.textContent));
    assert.match(dist[1], /\d/, 'Roma Norte shows a distance');
  } finally { await browser.close(); await srv.close?.(); }
});

// ── review fixes ───────────────────────────────────────────────────────────────────────────────────────────────────
test('the FAQ quotes the request form\'s own "new patient" option in every starter locale (uiTable(l).visitNew)', async () => {
  const locales = ['en', 'fr', 'es', 'ar', 'ja', 'zh', 'zh-TW', 'sw', 'pt-PT', 'pt-BR', 'de', 'it', 'nl', 'vi', 'th', 'pl', 'uk', 'hi'];
  const brief = { vertical: 'clinic', brand: { name: 'Polyglot Health' }, locales, emergencyNumber: '112', requestUrl: 'https://req.polyglot.example/', contact: { phone: '+1 000', address: addr('1 Main St', 'Springfield', '00000', 'US') }, clinics: [{ id: 'main', name: 'Main', street: '1 Main St', city: 'Springfield', postalCode: '00000', country: 'US', services: ['family'] }], providers: [{ name: 'Ada Example', specialty: 'family', clinic: 'main' }] };
  const { spec } = await briefToSpec(brief, { imageDir: join(ROOT, 'poly', 'img') });
  const faq = spec.pages.find(p => p.id === 'home').sections.find(s => s.type === 'faq').items[0];
  for (const l of locales.map(x => x.toLowerCase())) {
    const label = uiTable(l, spec.ui).visitNew;
    assert.equal(typeof faq.a[l], 'string', `${l}: FAQ answer is translated`);
    assert.ok(faq.a[l].includes(label), `${l}: "${faq.a[l]}" quotes the form's "${label}"`);
    assert.ok(!/\{visitNew\}/.test(faq.a[l]), l);
  }
  assert.equal(uiTable('pt-br').visitNew, 'Paciente novo');
  assert.equal(uiTable('pt-pt').visitNew, 'Novo utente');
  const nav = spec.pages.find(p => p.id === 'providers').navLabel;
  assert.equal(nav.ar, 'الفريق الطبي'); assert.equal(nav.de, 'Behandlungsteam'); assert.equal(nav.vi, 'Đội ngũ y tế'); assert.equal(nav.th, 'ทีมบุคลากรการแพทย์');
});

test('area mode: the status names an area, never a postal code or area; options are keyed by position', async () => {
  const { out } = await build('mx');
  for (const loc of ['es-mx', 'en']) {
    const [, html] = clinicsPage(out, loc);
    const form = html.match(/<form class="finder-controls" data-finder-near[^>]*>/)[0];
    const attr = k => (form.match(new RegExp(`${k}="([^"]*)"`)) || [])[1];
    for (const k of ['data-sorted', 'data-same']) assert.ok(!/postal|post code|ZIP|código/i.test(attr(k).replace('{zip}', '')), `${loc} ${k}: ${attr(k)}`);
    assert.deepEqual([...html.matchAll(/<option value="(A\d+)"/g)].map(m => m[1]), ['A0', 'A1', 'A2']);
  }
});
