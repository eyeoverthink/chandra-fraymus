// Round 20 review fixes (blind review F:/Claude-Work/sites-r20-fix/REVIEW.md, controller rulings). Offline, no model.
//   1. no horizontal scroll in right-to-left pages (the honeypot sat at left:-10000px, so a Hebrew request page was
//      10,375 px wide); logical CSS only; the quality gate measures scrollWidth at 375 and 1280 px and blocks on overflow;
//   2. emergency numbers in international and list form: "+27 10111", "10111 or 112", "+972 101"; a country code that is
//      not the clinic country's is refused in plain words;
//   3. bidirectional controls refused in every owner-entered text field (one validator over all strings);
//   4. no developer words in what the site owner sees from brief and CMS refusals (detail kept apart);
//   5. ZA 30/31 postcodes; native-script page slugs for he, ar, ta and hi with the old slugs kept as redirects; host names
//      that mix alphabets in a label or spell a private name with look-alike letters are refused.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import puppeteer from 'puppeteer';
import { buildSite, ownerProblems, publishProblems, runQualityGate, serveStatic } from '../server/media/site-builder.js';
import { briefToSpec } from '../server/media/site-spec.js';
import { checkEmergencyNumber } from '../server/media/emergency-numbers.js';
import { nationalLookup } from '../server/media/postal-centroids.js';
import { publicUrlProblem } from '../server/media/public-url.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';

const ROOT = mkdtempSync(join(process.env.CHANDRA_DATA_DIR || os.tmpdir(), 'site-r20b-fix-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const clone = x => JSON.parse(JSON.stringify(x));
const DEV = /\bbrief\b|brand\.|spec\.|\/api\/|server\/|\.js\b|POST|GET/;
const addr = (street, city, postalCode, country) => ({ street, city, postalCode, country });

// new inputs (fictional businesses, .example domains)
const BRIEFS = {
  galil: {
    vertical: 'clinic', brand: { name: 'Galil Care' }, locales: ['he', 'ar', 'en'], requestUrl: 'https://tor.galil-care.example/request', emergencyNumber: '+972 101',
    contact: { phone: '+972 4 000 0000', address: addr('HaAtzmaut 5', 'Haifa', '3303105', 'IL') },
    clinics: [
      { id: 'hfa', name: 'Haifa Port', street: 'HaAtzmaut 5', city: 'Haifa', postalCode: '3303105', country: 'IL', services: ['family'] },
      { id: 'akko', name: 'Akko', street: 'Ben Ami 12', city: 'Akko', postalCode: '2422412', country: 'IL', services: ['family', 'pediatrics'] },
    ],
    nearby: true,
  },
  kaveri: {
    vertical: 'clinic', brand: { name: 'Kaveri Clinics' }, locales: ['ta', 'hi', 'en'], requestUrl: 'https://book.kaveri.example/', emergencyNumber: '112',
    contact: { phone: '+91 44 0000 0000', address: addr('2 Anna Salai', 'Chennai', '600002', 'IN') },
    clinics: [
      { id: 'chn', name: 'Anna Salai', street: '2 Anna Salai', city: 'Chennai', postalCode: '600002', country: 'IN', services: ['family'] },
      { id: 'try', name: 'Srirangam', street: '9 East Chitrai St', city: 'Tiruchirappalli', postalCode: '620006', country: 'IN', services: ['family', 'lab'] },
    ],
    nearby: true,
  },
  natal: {
    vertical: 'clinic', brand: { name: 'Thukela Health' }, locales: ['en', 'zu'], requestUrl: 'https://book.thukela.example/', emergencyNumber: '+27 10111',
    contact: { phone: '+27 34 000 0000', address: addr('8 Church St', 'Vryheid', '3100', 'ZA') },
    clinics: [
      { id: 'vry', name: 'Vryheid', street: '8 Church St', city: 'Vryheid', postalCode: '3100', country: 'ZA', services: ['family'] },
      { id: 'dun', name: 'Dundee', street: '3 Victoria St', city: 'Dundee', postalCode: '3000', country: 'ZA', services: ['family'] },
    ],
    nearby: true,
  },
};
const built = {};
async function build(name, brief = BRIEFS[name]) {
  if (built[name]) return built[name];
  const dir = join(ROOT, name);
  const { spec } = await briefToSpec(clone(brief), { imageDir: join(dir, 'img'), useModel: false });
  await buildSite(clone(spec), { outDir: join(dir, 'site'), baseDir: join(dir, 'img') });
  return (built[name] = { spec, out: join(dir, 'site'), img: join(dir, 'img') });
}
const files = d => readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]));
async function withBrowser(t, fn) {
  let browser;
  try { browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() }); }
  catch (e) { if (/Could not find Chrome|Failed to launch|Browser was not found|ENOENT/i.test(e.message)) return t.skip('Chromium is not available'); throw e; }
  try { return await fn(browser); } finally { await browser.close(); }
}

// ── 1. no horizontal scroll in RTL ─────────────────────────────────────────────────────────────────────────────────
test('the built CSS uses logical properties only (no left/right offsets, margins, paddings, borders or text-align)', async () => {
  const { out } = await build('galil');
  const css = [...readFileSync(join(out, 'he', 'index.html'), 'utf8').matchAll(/<style>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n') + files(out).filter(f => f.endsWith('.css')).map(f => readFileSync(f, 'utf8')).join('\n');
  assert.ok(css.length > 1000, 'found the stylesheet');
  assert.doesNotMatch(css, /-10000px/);
  const physical = css.match(/(?:^|[;{\s])(?:left|right|margin-left|margin-right|padding-left|padding-right|border-left|border-right)\s*:[^;}]*/g) || [];
  assert.deepEqual(physical, []);
  assert.doesNotMatch(css, /text-align\s*:\s*(?:left|right)/);
  assert.match(css, /\.hp\{[^}]*clip-path:inset\(50%\)/);
});

test('Hebrew and Arabic pages have no horizontal scroll at 375 and 1280 px (request page included)', async t => {
  const { out } = await build('galil');
  await withBrowser(t, async browser => {
    const srv = await serveStatic(out);
    try {
      for (const lang of ['he', 'ar', 'en']) {
        const pages = files(join(out, lang)).filter(f => f.endsWith('index.html') && !/data-alias/.test(readFileSync(f, 'utf8').slice(0, 400))).map(f => '/' + f.slice(out.length + 1).split(/[\\/]/).join('/').replace(/index\.html$/, ''));
        assert.ok(pages.length >= 4);
        for (const width of [375, 1280]) for (const p of pages) {
          const tab = await browser.newPage();
          await tab.setViewport({ width, height: 900 });
          await tab.goto(srv.origin + encodeURI(p), { waitUntil: 'load' });
          const m = await tab.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
          await tab.close();
          assert.ok(m.sw <= m.cw + 1, `${p} at ${width}px: scrollWidth ${m.sw} > clientWidth ${m.cw}`);
        }
      }
    } finally { await srv.close(); }
  });
});

test('the quality gate measures horizontal overflow at 375 and 1280 px and blocks on it', async () => {
  const { out } = await build('galil');
  const ok = await runQualityGate(out, { lighthouse: false, axe: false, layout: false });
  assert.ok(ok.overflow, 'the gate reports overflow');
  assert.deepEqual(ok.overflow.widths, [320, 375, 1280]);   // round 24: 320 px reflow (WCAG 1.4.10) too
  assert.equal(ok.overflow.list.length, 0, JSON.stringify(ok.overflow.list));
  assert.ok(ok.overflow.pages >= 10);
  // a page that scrolls sideways in RTL fails the gate
  const bad = join(ROOT, 'galil-bad');
  for (const f of files(out)) { const to = join(bad, f.slice(out.length)); (await import('node:fs')).mkdirSync(join(to, '..'), { recursive: true }); copyFileSync(f, to); }
  const home = join(bad, 'he', 'index.html');
  writeFileSync(home, readFileSync(home, 'utf8').replace('</body>', '<div style="position:absolute;top:0;left:-4000px;width:20px;height:20px"></div></body>'));
  const g = await runQualityGate(bad, { lighthouse: false, axe: false, layout: false });
  assert.equal(g.ok, false);
  assert.ok(g.failures.some(f => /horizontal scroll/.test(f) && /\/he\//.test(f)), g.failures.join('\n'));
});

// ── 2. emergency numbers ───────────────────────────────────────────────────────────────────────────────────────────
test('international and list formats are read per number: +27 10111, 10111 or 112, +972 101 are accepted', () => {
  for (const n of ['+27 10111', '10111', '10111 or 112', '+27 112', '+27 10177', '10111 / 112', '10111, 112', '+27 10111 or +27 112', '+2710111']) assert.equal(checkEmergencyNumber(n, ['ZA']).blocked, false, n);
  for (const n of ['+972 101', '101', '+972101']) assert.equal(checkEmergencyNumber(n, ['IL']).blocked, false, n);
  assert.equal(checkEmergencyNumber('+91 112', ['IN']).blocked, false);
  const wrong = checkEmergencyNumber('+44 999', ['ZA']);
  assert.equal(wrong.blocked, true);
  assert.deepEqual(wrong.wrongCountryCode, ['+44']);
  assert.equal(checkEmergencyNumber('+44 10111', ['ZA'], { override: true }).blocked, true, 'an override does not make a foreign country code right');
  assert.equal(checkEmergencyNumber('+101', ['IL']).blocked, true, '+101 is no country code of Israel');
  assert.equal(checkEmergencyNumber('911', ['ZA']).blocked, true);
});

test('a brief with +27 10111 builds with no emergency problem; a foreign country code is refused in plain words', async () => {
  const { spec } = await build('natal');
  assert.ok(!publishProblems(spec).some(p => /emergency/i.test(p)), publishProblems(spec).join('\n'));
  const bad = clone(spec); bad.emergency = { ...bad.emergency, given: '+44 999' };
  const o = ownerProblems(bad).filter(x => /emergency/i.test(x.message));
  assert.ok(o.some(x => /\+44/.test(x.message) && /country code/i.test(x.message) && /\+27/.test(x.message)), JSON.stringify(o));
  for (const x of o) assert.doesNotMatch(x.message, DEV);
});

// ── 3. bidi controls in every text field ───────────────────────────────────────────────────────────────────────────
test('bidi controls are refused in street, city, description, hours and staff names (brief)', async () => {
  const cases = [
    b => { b.clinics[0].street = 'HaAtzmaut \u202E5'; },
    b => { b.clinics[1].city = 'Ak\u202Eko'; },
    b => { b.description = 'We care \u2067for you'; },
    b => { b.clinics[0].hours = 'Sun\u2066-Thu 8-16'; },
    b => { b.providers = [{ name: 'Dr. Dana \u202DCohen', specialty: 'family' }]; },
    b => { b.contact.address.street = 'Main\u200E Street'; },
  ];
  for (const [i, f] of cases.entries()) {
    const b = clone(BRIEFS.galil); f(b);
    await assert.rejects(briefToSpec(b, { imageDir: join(ROOT, 'bidi', 'img'), useModel: false }), e => (e.messages || []).some(m => /direction/i.test(m) && !DEV.test(m)), `case ${i}`);
  }
  // a right-to-left mark inside Hebrew or Arabic text is allowed in any field
  const ok = clone(BRIEFS.galil); ok.clinics[0].street = 'העצמאות 5\u200F'; ok.description = 'מרפאה בחיפה\u200F';
  await briefToSpec(ok, { imageDir: join(ROOT, 'bidi', 'img2'), useModel: false });
});

test('bidi controls are refused in every CMS text field (one validator): items, page SEO text, sections', async () => {
  const { importSite, saveItem, updateSection, assembleSpec } = await import('../server/site-cms/index.js');
  const { spec, img } = await build('galil');
  const slug = 'r20b-bidi-' + Date.now();
  importSite(slug, clone(spec), { baseDir: img, fromBrief: true });
  const refused = (fn, what) => assert.throws(fn, e => /direction/i.test(e.message) && !DEV.test(e.message), what);
  refused(() => saveItem(slug, 'clinics', 'x1', { name: 'Tiberias', address: { street: 'Main \u202ESt 1', city: 'Tiberias', country: 'IL' } }), 'street');
  refused(() => saveItem(slug, 'clinics', 'x2', { name: 'Tiberias', address: { street: 'Main St 1', city: 'Tibe\u2068rias', country: 'IL' } }), 'city');
  refused(() => saveItem(slug, 'clinics', 'x3', { name: 'Tiberias', text: { en: 'Open \u202Bdaily' }, address: { street: 'Main St 1', city: 'Tiberias', country: 'IL' } }), 'description');
  refused(() => saveItem(slug, 'providers', 'p1', { name: 'Dr. A', bio: { en: 'Family \u2069doctor' } }), 'bio');
  const s = assembleSpec(slug);
  const page = s.pages.find(p => !p.home);
  refused(() => saveItem(slug, 'pages', page.id, { ...clone(page), description: { ...(page.description || {}), en: 'SEO \u202Etext' } }), 'page description');
  const hero = page.sections[0];
  refused(() => updateSection(slug, page.id, hero.id, { 'title.en': 'Hello \u2066world' }), 'section title');
  // Hebrew text with a right-to-left mark is fine
  saveItem(slug, 'clinics', 'x4', { name: 'טבריה', address: { street: 'הגליל 1\u200F', city: 'טבריה', country: 'IL' } });
});

// ── 4. no developer words for the owner ────────────────────────────────────────────────────────────────────────────
test('every refusal from the brief and CMS paths reads in plain words; the detail is kept apart', async () => {
  const cms = await import('../server/site-cms/index.js');
  const { spec, img } = await build('galil');
  const slug = 'r20b-words-' + Date.now();
  cms.importSite(slug, clone(spec), { baseDir: img, fromBrief: true });
  const caught = [];
  const grab = async (what, fn) => { try { await fn(); caught.push({ what, ok: true }); } catch (e) { caught.push({ what, e }); } };
  await grab('brief with no name', () => cms.createSiteFromBrief('r20b-a', { vertical: 'clinic' }, { useModel: false }));
  await grab('brief with a bad vertical', () => cms.createSiteFromBrief('r20b-b', { vertical: 'spaceport', brand: { name: 'X' } }, { useModel: false }));
  await grab('brief with a bidi brand', () => cms.createSiteFromBrief('r20b-c', { ...clone(BRIEFS.galil), brand: { name: 'Galil \u202ECare' } }, { useModel: false }));
  await grab('brief with an http request URL', () => cms.createSiteFromBrief('r20b-d', { ...clone(BRIEFS.galil), requestUrl: 'http://tor.galil.example/' }, { useModel: false }));
  await grab('import with no pages', () => cms.importSite('r20b-e', { brand: { name: 'X' } }));
  await grab('import with no slug', () => cms.importSite('', clone(spec)));
  await grab('save into an unknown collection', () => cms.saveItem(slug, 'widgets', 'a', { name: 'A' }));
  await grab('save a clinic with no address', () => cms.saveItem(slug, 'clinics', 'a', { name: 'A' }));
  await grab('confirm in an unknown collection', () => cms.confirmPlaceholder(slug, { collection: 'widgets', id: 'a' }));
  await grab('confirm something that is not a sample', () => cms.confirmPlaceholder(slug, { collection: 'site', id: slug, path: 'brand' }));
  await grab('share before a preview', () => cms.createShare(slug));
  const page = cms.assembleSpec(slug).pages.find(p => !p.home);
  await grab('section edit with no changes', () => cms.updateSection(slug, page.id, page.sections[0].id, null));
  await grab('section edit of an unknown field', () => cms.updateSection(slug, page.id, page.sections[0].id, { 'nonsense.en': 'x' }));
  await grab('image with no alt text', () => cms.uploadImage(slug, { name: 'a.png', mime: 'image/png', data: Buffer.from('x').toString('base64') }));
  await grab('publish while blocked', () => cms.publish(slug, { gate: { lighthouse: false } }));
  for (const c of caught) {
    assert.ok(c.e, `${c.what}: expected a refusal`);
    const shown = [c.e.message, ...(c.e.messages || []), ...(c.e.problems || [])];
    for (const m of shown) assert.doesNotMatch(String(m), DEV, `${c.what}: ${m}`);
  }
  const pub = caught.find(c => c.what === 'publish while blocked').e;
  assert.ok(Array.isArray(pub.detail) && pub.detail.length === pub.messages.length, 'publish keeps the developer lines in detail');
  assert.ok(caught.find(c => c.what === 'brief with no name').e.detail, 'a brief refusal keeps the developer line in detail');
});

// ── 5. small items ─────────────────────────────────────────────────────────────────────────────────────────────────
test('ZA postcodes 30xx and 31xx (Dundee, Vryheid) and the other filled gaps are placed', () => {
  const near = (ll, [a, b]) => ll && Math.abs(ll[0] - a) < 0.6 && Math.abs(ll[1] - b) < 0.6;
  assert.ok(near(nationalLookup('ZA', '3100'), [-27.77, 30.79]), 'Vryheid');
  assert.ok(near(nationalLookup('ZA', '3000'), [-28.17, 30.23]), 'Dundee');
  assert.ok(near(nationalLookup('ZA', '8460'), [-27.45, 23.43]), 'Kuruman');
  assert.ok(near(nationalLookup('ZA', '5880'), [-32.17, 25.62]), 'Cradock');
});

test('he, ar, ta and hi pages get native-script slugs, percent-encoded in links; the old English slugs redirect', async () => {
  const il = await build('galil');
  const inn = await build('kaveri');
  const expect = [[il.out, 'he', 'מציאת-מרפאה'], [il.out, 'ar', 'ابحث-عن-عيادة'], [inn.out, 'ta', 'கிளினிக்கைக்-கண்டறிய'], [inn.out, 'hi', 'क्लिनिक-खोजें']];
  for (const [out, lang, slug] of expect) {
    assert.ok(existsSync(join(out, lang, slug, 'index.html')), `${lang}/${slug}`);
    const home = readFileSync(join(out, lang, 'index.html'), 'utf8');
    assert.ok(home.includes(`href="${encodeURIComponent(slug)}/"`), `${lang} links to the encoded slug`);
    const old = readFileSync(join(out, lang, 'find-a-clinic', 'index.html'), 'utf8');
    assert.ok(old.includes(`http-equiv="refresh" content="0; url=../${encodeURIComponent(slug)}/"`), `${lang}: the old slug redirects`);
    assert.match(old, /<link rel="canonical"/);
  }
  // the sitemap lists only the real pages, with encoded URLs
  const map = readFileSync(join(il.out, 'sitemap.xml'), 'utf8');
  assert.ok(map.includes(encodeURIComponent('מציאת-מרפאה')));
  assert.ok(!/\/he\/find-a-clinic\//.test(map));
  const redirects = readFileSync(join(il.out, '_redirects'), 'utf8');
  assert.match(redirects, /^\/he\/find-a-clinic\/ \/he\/%[0-9A-F]{2}.* 301$/m);
});

test('host names that mix alphabets in a label, or spell a private name with look-alike letters, are refused', () => {
  for (const u of ['https://forms.l\u0430n/', 'https://x.h\u043Eme/', 'https://p\u0430ypal.com/', 'https://book.loc\u0430l/', 'https://b\u03BFok.example.co.za/']) assert.ok(publicUrlProblem(u, 'requestUrl'), u);
  for (const u of ['https://\u043F\u043E\u0447\u0442\u0430.\u0440\u0444/', 'https://xn--bcher-kva.de/', 'https://\u4F8B\u3048.jp/', 'https://home.example.co.za/']) assert.equal(publicUrlProblem(u, 'requestUrl'), null, u);
});
