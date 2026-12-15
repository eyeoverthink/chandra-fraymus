// Round 5 site visuals: brief-aware placeholder art (the setting follows the brief; no picture is reused; clinicians get
// abstract initials), content visible at load (a full-page capture shows every section), richer home pages (teasers
// of rooms / clinics / clinicians, a location strip, a CTA band), photos first (wizard uploads attach to a slot; the
// review list leads with "add real photos"), and request-form bot friction (honeypot + minimum time to submit).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { artSvg, detectSetting, initialsOf, settingOf } from '../server/media/site-art.js';
import { briefToSpec } from '../server/media/site-spec.js';
import { buildSite, FORM_RECEIVER_DUTIES, hiddenAtLoad, placeholderImages, repeatedImages, serveStatic } from '../server/media/site-builder.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-art-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const addr = (street, city, postalCode, country, region) => ({ street, city, postalCode, country, ...(region ? { region } : {}) });
const ALPINE = { vertical: 'hotel', brand: { name: 'Valsorda Alpine Houses', tagline: 'Two mountain houses, one quiet standard.' }, locales: ['en', 'fr'], currency: 'CHF', bookingUrl: 'https://book.valsorda.example/', contact: { phone: '+41 27 000 00 00', email: 'stay@valsorda.example', address: addr('Bahnhofstrasse 4', 'Zermatt', '3920', 'CH') }, properties: [{ id: 'zermatt', name: 'Valsorda Zermatt', city: 'Zermatt', country: 'CH' }, { id: 'lech', name: 'Valsorda Lech', city: 'Lech am Arlberg', country: 'AT' }] };
const CLINIC = { vertical: 'clinic', brand: { name: 'Bayou Family Clinics' }, locales: ['en', 'es'], requestUrl: 'https://intake.bayou.example/request', contact: { phone: '+1 713 555 0123', address: addr('1200 Travis St', 'Houston', '77002', 'US', 'TX') }, clinics: [{ id: 'midtown', name: 'Midtown', street: '1200 Travis St', city: 'Houston', region: 'TX', postalCode: '77002', services: ['family'] }, { id: 'pasadena', name: 'Pasadena', street: '300 Southmore Ave', city: 'Pasadena', region: 'TX', postalCode: '77502', hours: 'saturday' }], providers: [{ name: 'Dr. Minh Tran', credentials: 'MD', specialty: 'family', languages: ['en'], clinic: 'midtown' }, { name: 'Rosa Delgado', credentials: 'PA-C', languages: ['en', 'es'], clinic: 'pasadena' }] };
const artsOf = spec => { const a = []; JSON.stringify(spec, (k, v) => { if (k === 'art') a.push(v); return v; }); return a; };
const hashes = dir => readdirSync(dir).filter(f => /\.(jpe?g|png)$/.test(f)).map(f => createHash('sha256').update(readFileSync(join(dir, f))).digest('hex'));

test('the setting comes from the brief: explicit setting/season win, else the words and cities in it', () => {
  assert.deepEqual(detectSetting(ALPINE, 'hospitality'), { setting: 'alpine', season: 'winter', accent: null });
  assert.equal(detectSetting({ brand: { name: 'Aurelia', tagline: 'Three houses on the Mediterranean' }, properties: [{ city: 'Nice' }, { city: 'Amalfi' }] }, 'hospitality').setting, 'coastal');
  // round 7: a European old town is drawn as its own street of stone townhouses (eurocity), not a generic skyline
  assert.equal(detectSetting({ brand: { name: 'Casa' }, contact: { address: { city: 'Firenze' } } }, 'hospitality').setting, 'eurocity');
  assert.equal(detectSetting({ brand: { name: 'Hotel' }, contact: { address: { city: 'Chicago' } } }, 'hospitality').setting, 'city', 'other big cities keep the street scene');
  assert.equal(detectSetting({ brand: { name: 'Mesa Inn' }, properties: [{ city: 'Scottsdale' }] }, 'hospitality').setting, 'desert');
  assert.equal(detectSetting({ brand: { name: 'Pine Lodge' } }, 'hospitality').setting, 'forest');
  assert.deepEqual(detectSetting({ brand: { name: 'x' }, setting: 'mountain', season: 'autumn' }, 'hospitality'), { setting: 'alpine', season: 'autumn', accent: null });
  assert.equal(detectSetting(CLINIC, 'clinic').setting, 'urban-clinic');
  assert.equal(detectSetting({ brand: { name: 'Care' }, clinics: [{ city: 'Smallville' }] }, 'clinic').setting, 'suburban-clinic');
  assert.equal(detectSetting({ brand: { name: 'x' } }, 'restaurant').setting, 'restaurant');
  assert.equal(detectSetting({ brand: { name: 'x' } }, 'professional').setting, 'studio');
  assert.equal(detectSetting({ brand: { name: 'x' } }, 'retail').setting, 'shop');
  assert.equal(settingOf("Cortina d'Ampezzo"), 'alpine'); assert.equal(settingOf('Bath', 'city'), 'city');
  assert.equal(initialsOf('Dr. Minh Tran'), 'MT'); assert.equal(initialsOf('Rosa Delgado, PA-C'), 'RD');
  // the same arguments draw the same picture; another seed draws another
  const a = artSvg({ subject: 'exterior', setting: 'alpine', seed: 5 });
  assert.equal(a, artSvg({ subject: 'exterior', setting: 'alpine', seed: 5 }));
  assert.notEqual(a, artSvg({ subject: 'exterior', setting: 'alpine', seed: 6 }));
  assert.match(a, /data-setting="alpine"/);
  // an avatar is shapes and stroked initials: no <text> (the rasteriser has no fonts) and nothing face-like
  const av = artSvg({ subject: 'avatar', initials: 'MT', seed: 2, w: 400, h: 500 });
  assert.doesNotMatch(av, /<text|ellipse/); assert.match(av, /<polyline/);
});

test('round 6: the country and region pick the scene (Santorini by day, riads without cacti, canals), unknown places get a neutral texture', () => {
  const kyma = { brand: { name: 'Kyma Suites — Κύμα' }, contact: { address: addr('Oia Main St 3', 'Oia', '847 02', 'GR') } };
  assert.equal(detectSetting(kyma, 'hospitality').setting, 'aegean');
  assert.equal(detectSetting({ brand: { name: 'Blue Door' }, contact: { address: addr('1 Odos', 'Somewhere', '1', 'GR') } }, 'hospitality').setting, 'aegean', 'the country alone decides');
  const zahra = { brand: { name: 'Zahra Riads', tagline: 'Three riads, one courtyard silence.' }, contact: { address: addr('Derb 12', 'Marrakech', '40000', 'MA') }, properties: [{ name: 'Zahra Marrakech', city: 'Marrakech', country: 'MA' }, { name: 'Zahra Fès', city: 'Fès', country: 'MA' }, { name: 'Zahra Agafay Camp', city: 'Agafay', country: 'MA' }] };
  assert.equal(detectSetting(zahra, 'hospitality').setting, 'medina');
  for (const p of zahra.properties) assert.equal(settingOf(`${p.city} ${p.name}`, null, { country: p.country }), 'medina', p.name);
  assert.equal(detectSetting({ brand: { name: 'Het Grachtenhuis' }, contact: { address: addr('Keizersgracht 123', 'Amsterdam', '1015 CJ', 'NL') } }, 'hospitality').setting, 'canal');
  assert.equal(detectSetting({ brand: { name: 'Desert Rest' }, contact: { address: addr('1 Rd', 'Truth or Consequences', '87901', 'US', 'NM') } }, 'hospitality').setting, 'desert', 'a US region decides');
  assert.equal(detectSetting({ brand: { name: 'Haus Nirgendwo' }, contact: { address: addr('1 Str', 'Kleinstadt', '12345', 'DE') } }, 'hospitality').setting, 'texture', 'no recognisable place: no skyline');
  assert.equal(detectSetting({ brand: { name: 'x' }, contact: { address: addr('1 Rd', 'Doha', '1', 'QA') } }, 'hospitality').setting, 'gulf', 'round 8: a Gulf city is drawn as the Gulf coast (towers, beach, dhow), not a medina');
  // the drawings: deterministic, daylight for the Aegean (no night/dusk sky), no saguaro outside the American desert
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const aeg = artSvg({ subject: 'hero', setting: 'aegean', seed });
    assert.match(aeg, /data-setting="aegean"/); assert.doesNotMatch(aeg, /#0b1026|#1b2142/, 'no night or dusk sky');
    assert.equal(aeg, artSvg({ subject: 'hero', setting: 'aegean', seed }));
    for (const subject of ['hero', 'exterior', 'room', 'suite', 'garden']) assert.doesNotMatch(artSvg({ subject, setting: 'medina', seed }), /saguaro/, `medina ${subject} ${seed}`);
    assert.doesNotMatch(artSvg({ subject: 'hero', setting: 'canal', seed }), /saguaro/);
    assert.doesNotMatch(artSvg({ subject: 'hero', setting: 'texture', seed }), /saguaro|<rect x="[^"]+" y="[^"]+" width="[^"]+" height="[^"]+" fill="#cfe0ea"/);
  }
  assert.match([1, 2, 3, 4, 5].map(seed => artSvg({ subject: 'hero', setting: 'desert', seed })).join(''), /saguaro/, 'the American desert keeps its cacti');
});

let alpine, clinic;
test('two hotels in an alpine brief get mountain scenes, and no two images in the site share a hash', async () => {
  const img = join(ROOT, 'alpine', 'img');
  const { spec } = await briefToSpec(ALPINE, { imageDir: img });
  const home = spec.pages[0];
  const props = home.sections.find(s => s.type === 'properties').items;
  assert.equal(props.length, 2);
  for (const h of props) {
    assert.match(h.image.art, /^alpine:exterior:\d+$/, `${h.id} is drawn in the mountains`);
    assert.match(h.image.alt.en, /snow-capped mountains/); assert.doesNotMatch(h.image.alt.en, /sea/);
  }
  assert.match(home.sections[0].image.art, /^alpine:hero:/);
  for (const r of spec.pages.find(p => p.id === 'rooms').sections[1].items) assert.match(r.image.art, /^alpine:(room|suite|garden):/);
  const arts = artsOf(spec);
  assert.equal(new Set(arts).size, arts.length, 'every picture has its own art');
  const h = hashes(img);
  assert.ok(h.length >= 8, `${h.length} images`);
  assert.equal(new Set(h).size, h.length, 'no two image files share a hash');
  assert.deepEqual(repeatedImages(spec), []);
  // home summarises the site: hotels, a rooms teaser, a location strip and a booking band
  assert.deepEqual(home.sections.map(s => s.type + (s.of ? `:${s.of}` : '')), ['hero', 'intro', 'properties', 'teaser:rooms', 'location', 'cta']);
  const build = await buildSite(spec, { outDir: join(ROOT, 'alpine', 'site'), baseDir: img });
  assert.deepEqual(build.repeatedImages, []);
  assert.equal(build.placeholderImages.onlyPlaceholders, true);
  const en = readFileSync(join(ROOT, 'alpine', 'site', 'en', 'index.html'), 'utf8');
  // the rooms teaser shows invented rates with the Sample badge next to the price
  const teaser = en.slice(en.indexOf('aria-labelledby="h-teaser"'), en.indexOf('</section>', en.indexOf('aria-labelledby="h-teaser"')));
  assert.match(teaser, /class="price"[^]*?sample-badge/);
  assert.match(teaser, /class="sample-note"/);
  alpine = join(ROOT, 'alpine', 'site');
});

test('clinics are drawn in their own city, clinicians get abstract initials (never a face); home lists clinics with hours', async () => {
  const img = join(ROOT, 'clinic', 'img');
  const { spec } = await briefToSpec(CLINIC, { imageDir: img });
  const clinics = spec.pages.find(p => p.id === 'clinics').sections[1].items;
  assert.match(clinics.find(c => c.id === 'midtown').image.art, /^urban-clinic:clinic:/);
  assert.match(clinics.find(c => c.id === 'pasadena').image.art, /^suburban-clinic:clinic:/);
  for (const v of spec.pages.find(p => p.id === 'providers').sections[1].items) {
    assert.match(v.image.art, /:avatar:/); assert.match(v.image.alt.en, /initials of/); assert.doesNotMatch(v.image.alt.en, /portrait/);
  }
  const h = hashes(img);
  assert.equal(new Set(h).size, h.length);
  const home = spec.pages[0];
  assert.deepEqual(home.sections.map(s => s.type + (s.of ? `:${s.of}` : '')), ['hero', 'intro', 'teaser:clinics', 'teaser:providers', 'cta', 'faq']);
  const build = await buildSite(spec, { outDir: join(ROOT, 'clinic', 'site'), baseDir: img });
  const en = readFileSync(join(ROOT, 'clinic', 'site', 'en', 'index.html'), 'utf8');
  assert.match(en, /class="hours"/); assert.match(en, /Bayou Family Clinics Pasadena/); assert.match(en, /tperson__img/);
  // request form: honeypot (off-screen, aria-hidden, not tabbable), elapsed-time field, minimum time, receiver duties
  const form = readFileSync(join(ROOT, 'clinic', 'site', 'en', 'request-an-appointment', 'index.html'), 'utf8');
  assert.match(form, /<div class="hp" aria-hidden="true"><label for="[^"]+-hp">Website<\/label><input id="[^"]+-hp" name="website" type="text" tabindex="-1" autocomplete="off" data-hp><\/div>/);
  assert.match(form, /<input type="hidden" name="form_ms" value="" data-elapsed>/);
  assert.match(form, /data-request data-min-ms="3000"/);
  assert.equal(build.requestForms.length, 1);
  assert.equal(build.requestForms[0].action, 'https://intake.bayou.example/request');
  assert.deepEqual(build.requestForms[0].receiverMust, FORM_RECEIVER_DUTIES);
  assert.ok(FORM_RECEIVER_DUTIES.some(d => /rate-limit/.test(d)));
  clinic = join(ROOT, 'clinic', 'site');
});

test('full-page headless capture: no section is hidden at load (JS on, unscrolled), and the request form holds bots', async () => {
  const puppeteer = (await import('puppeteer')).default;
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  const servers = [await serveStatic(alpine), await serveStatic(clinic)];
  try {
    for (const [srv, paths] of [[servers[0], ['/en/', '/fr/', '/en/rooms/']], [servers[1], ['/en/', '/es/', '/en/find-a-clinic/']]]) for (const p of paths) for (const w of [1440, 390]) {
      const tab = await browser.newPage();
      await tab.setViewport({ width: w, height: 900 });
      await tab.goto(srv.origin + p, { waitUntil: 'load' });
      assert.deepEqual(await tab.evaluate(hiddenAtLoad), [], `${p} at ${w}`);
      // every section's computed opacity is 1 and it is visible, before any scrolling
      const bad = await tab.evaluate(() => [...document.querySelectorAll('main section, [data-reveal]')].filter(e => { const s = getComputedStyle(e); return Number(s.opacity) < 1 || s.visibility === 'hidden'; }).length);
      assert.equal(bad, 0);
      const png = await tab.screenshot({ fullPage: true });
      assert.ok(png.length > 20_000, 'a full-page capture was taken');
      await tab.close();
    }
    // bot friction in the page: a filled honeypot never submits; a submit faster than the minimum is held, then sent
    const tab = await browser.newPage();
    await tab.setRequestInterception(true);
    tab.on('request', r => (r.url().startsWith(servers[1].origin) ? r.continue() : r.abort()));
    await tab.goto(servers[1].origin + '/en/request-an-appointment/', { waitUntil: 'load' });
    const r = await tab.evaluate(async () => {
      const f = document.querySelector('form[data-request]');
      let sent = 0; HTMLFormElement.prototype.submit = function () { sent++; };
      for (const el of f.querySelectorAll('input[required]')) { if (el.type === 'checkbox') el.checked = true; else if (el.type === 'email') el.value = 'a@b.example'; else if (el.type === 'tel') el.value = '+1 555 0100'; else if (el.type === 'date') el.value = '2099-01-01'; else el.value = 'Test Person'; }
      const hp = f.querySelector('[data-hp]');
      hp.value = 'http://spam.example';
      let prevented = null; const spy = e => { prevented = e.defaultPrevented; };
      f.addEventListener('submit', e => setTimeout(() => spy(e)));
      f.requestSubmit(); await new Promise(r => setTimeout(r, 50));
      const honeypot = { prevented, sent };
      hp.value = '';
      f.requestSubmit(); await new Promise(r => setTimeout(r, 50));
      const early = { prevented, sent, ms: Number(f.querySelector('[data-elapsed]').value) };
      await new Promise(r => setTimeout(r, 3300));
      return { honeypot, early, later: { sent, ms: Number(f.querySelector('[data-elapsed]').value) }, tabIndex: hp.tabIndex, hidden: hp.closest('[aria-hidden="true"]') != null };
    });
    assert.deepEqual(r.honeypot, { prevented: true, sent: 0 });
    assert.equal(r.early.prevented, true); assert.equal(r.early.sent, 0); assert.ok(r.early.ms < 3000);
    assert.equal(r.later.sent, 1, 'the held submit goes out once the minimum time has passed'); assert.ok(r.later.ms >= 3000);
    assert.equal(r.tabIndex, -1); assert.equal(r.hidden, true);
    await tab.close();
  } finally { await browser.close(); for (const s of servers) await s.close(); }
});

test('photos first: the review list leads with "add real photos"; a wizard upload attaches to its slot', async () => {
  const { createSiteFromBrief, getSite, uploadImage } = await import('../server/site-cms/index.js');
  const sharp = (await import('sharp')).default;
  const slug = 'art-alpine';
  await createSiteFromBrief(slug, ALPINE);
  let review = getSite(slug).review;
  assert.equal(review[0].kind, 'photos');
  assert.equal(review[0].onlyPlaceholders, true);
  const before = review[0].placeholders;
  const png = (await sharp({ create: { width: 640, height: 480, channels: 3, background: '#7a8a9a' } }).png().toBuffer()).toString('base64');
  const alt = { en: 'The Lech house in snow', fr: 'La maison de Lech sous la neige' };
  await assert.rejects(uploadImage(slug, { name: 'lech.png', mime: 'image/png', data: png, alt, attach: 'castle:1' }), /attach must be/);
  await assert.rejects(uploadImage(slug, { name: 'lech.png', mime: 'image/png', data: png, alt: { en: 'only English' }, attach: 'property#1' }), /alt text is missing for fr/);
  await assert.rejects(uploadImage(slug, { name: 'x.gif', mime: 'image/gif', data: png, alt, attach: 'hero' }), e => /mime must be/.test(e.detail));   // round 20 review: developer wording lives in detail
  const up = await uploadImage(slug, { name: 'lech.png', mime: 'image/png', data: png, alt, attach: 'property#1' });
  assert.deepEqual({ collection: up.attached.collection, id: up.attached.id }, { collection: 'properties', id: 'lech' });
  const lech = getSite(slug).collections.properties.find(p => p.id === 'lech').data;
  assert.equal(lech.image.src, up.src); assert.equal(lech.image.art, undefined); assert.equal(lech.image.alt.fr, alt.fr);
  await uploadImage(slug, { name: 'hero.png', mime: 'image/png', data: png, alt: { en: 'Zermatt at dusk', fr: 'Zermatt au crépuscule' }, attach: 'hero' });
  review = getSite(slug).review;
  assert.equal(review[0].kind, 'photos');
  assert.equal(review[0].placeholders, before - 2); assert.equal(review[0].onlyPlaceholders, false);
  assert.equal(placeholderImages({ pages: [{ sections: [{ type: 'hero', image: { src: 'a.jpg', alt: 'x' } }] }] }).placeholders, 0);
});
