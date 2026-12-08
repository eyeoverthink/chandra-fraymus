import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import os from 'node:os';
import { buildSite, checkLinks, contrastRatio, enforcePalette, listHtml, placeholderPhoto, runQualityGate, SiteBuildError } from '../server/media/site-builder.js';

// Scratch builds go to SITE_BUILDER_SCRATCH when set (a folder you keep), otherwise to a temp folder removed after.
const ROOT = process.env.SITE_BUILDER_SCRATCH ? (mkdirSync(process.env.SITE_BUILDER_SCRATCH, { recursive: true }), mkdtempSync(join(process.env.SITE_BUILDER_SCRATCH, 'run-'))) : mkdtempSync(join(os.tmpdir(), 'site-builder-'));
after(() => { if (!process.env.SITE_BUILDER_SCRATCH) rmSync(ROOT, { recursive: true, force: true }); });

const IMG = join(ROOT, 'img');
await placeholderPhoto(join(IMG, 'hero.jpg'), 'coast', { width: 1600, height: 1000 });
await placeholderPhoto(join(IMG, 'room.jpg'), 'room', { width: 1200, height: 900 });

const alt = (en, fr) => ({ en, fr });
const spec = () => ({
  brand: { name: 'Test House', tagline: alt('A small house by the sea.', 'Une petite maison au bord de la mer.'), stars: 4 },
  locales: ['en', 'fr'], baseUrl: 'https://www.test-house.example',
  palette: { muted: '#a8a296', accent: '#c9a35a' },        // both fail AA on the default ivory → must be adjusted
  contact: { phone: '+33 4 00 00 00 01', email: 'hi@test-house.example', address: { street: '1 Rue Test', postalCode: '06000', city: 'Nice', country: 'FR' }, geo: { lat: 43.7, lng: 7.26 } },
  booking: { engineUrl: 'https://booking.test-house.example/search', hidden: { hotel: 'TH1' } },
  pages: [
    { id: 'home', title: alt('Test House', 'Test House'), description: alt('A small test hotel by the sea in Nice, with rooms and a booking form.', 'Un petit hôtel de test au bord de la mer à Nice.'), sections: [
      { type: 'hero', title: alt('By the sea', 'Au bord de la mer'), image: { src: 'img/hero.jpg', alt: alt('The house at dusk', 'La maison au crépuscule') }, cta: { label: alt('Book now', 'Réserver') } },
      { type: 'cards', schema: 'rooms', title: alt('Rooms', 'Chambres'), items: [{ title: alt('Room', 'Chambre'), bookingCode: 'R1', sleeps: 2, sizeM2: 25, text: alt('Calm.', 'Calme.'), image: { src: 'img/room.jpg', alt: alt('A bright room', 'Une chambre claire') }, price: { from: 300, currency: 'EUR' }, cta: { page: 'book', anchor: 'booking', label: alt('Book the room', 'Réserver la chambre') } }] },
      { type: 'faq', title: alt('Questions', 'Questions'), items: [{ q: alt('Pets?', 'Animaux ?'), a: alt('Yes.', 'Oui.') }] }] },
    { id: 'book', slug: alt('book', 'reserver'), title: alt('Book', 'Réserver'), description: alt('Check availability and book your stay at Test House in Nice.', 'Vérifiez les disponibilités et réservez à Test House.'), sections: [
      { type: 'hero', title: alt('Book your stay', 'Réservez') }, { type: 'booking', title: alt('Dates', 'Dates') }] },
  ],
});

const OUT = join(ROOT, 'site');
const report = await buildSite(spec(), { outDir: OUT, baseDir: ROOT });
const files = listHtml(OUT);
const pages = files.filter(f => !f.endsWith('404.html'));
const read = f => readFileSync(f, 'utf8');
const rel = f => relative(OUT, f).split(sep).join('/');

test('every locale gets every page, plus root, 404, sitemap and robots', () => {
  assert.deepEqual(pages.map(rel).sort(), ['en/book/index.html', 'en/index.html', 'fr/index.html', 'fr/reserver/index.html', 'index.html']);
  for (const f of ['404.html', 'sitemap.xml', 'robots.txt', 'assets/site.js', 'favicon.svg', 'site.json']) assert.ok(existsSync(join(OUT, f)), f);
  assert.equal(report.pages.length, 4);
  assert.match(read(join(OUT, 'robots.txt')), /Sitemap: https:\/\/www\.test-house\.example\/sitemap\.xml/);
});

test('landmarks, skip link and exactly one h1 per page, headings never skip a level', () => {
  for (const f of pages) {
    const h = read(f), n = rel(f);
    for (const tag of ['<header', '<nav', '<main id="main"', '<footer']) assert.ok(h.includes(tag), `${n}: ${tag}`);
    assert.match(h, /<a class="skip" href="#main">/, n);
    assert.equal((h.match(/<h1[\s>]/g) || []).length, 1, `${n}: one h1`);
    const levels = [...h.matchAll(/<h([1-6])[\s>]/g)].map(m => +m[1]);
    for (let i = 1; i < levels.length; i++) assert.ok(levels[i] <= levels[i - 1] + 1, `${n}: h${levels[i - 1]} → h${levels[i]}`);
    assert.match(h, /<html lang="(en|fr)" dir="ltr">/, n);
    for (const m of ['<meta name="description"', '<link rel="canonical"', 'property="og:title"', 'property="og:image"', 'name="twitter:card"']) assert.ok(h.includes(m), `${n}: ${m}`);
  }
});

test('hreflang alternates come in complete reciprocal sets, with x-default', () => {
  const alts = f => Object.fromEntries([...read(f).matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)">/g)].map(m => [m[1], m[2]]));
  const en = alts(join(OUT, 'en/book/index.html')), fr = alts(join(OUT, 'fr/reserver/index.html'));
  assert.deepEqual(en, fr);
  assert.deepEqual(en, { en: 'https://www.test-house.example/en/book/', fr: 'https://www.test-house.example/fr/reserver/', 'x-default': 'https://www.test-house.example/en/book/' });
  assert.match(read(join(OUT, 'fr/reserver/index.html')), /<link rel="canonical" href="https:\/\/www\.test-house\.example\/fr\/reserver\/">/);
  // the language switcher links to the same page in the other language
  // compact switcher: the visible code starts the accessible name, the full name follows for screen readers
  assert.match(read(join(OUT, 'en/book/index.html')), /<a href="\.\.\/\.\.\/fr\/reserver\/" hreflang="fr" lang="fr">FR<span class="sr"> Français<\/span><\/a>/);
});

test('JSON-LD parses: Hotel, FAQPage and BreadcrumbList where they belong', () => {
  const ld = f => [...read(f).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
  const home = ld(join(OUT, 'en/index.html'));
  const hotel = home.find(x => x['@type'] === 'Hotel');
  assert.ok(hotel); assert.equal(hotel.address.addressLocality, 'Nice'); assert.equal(hotel.geo.latitude, 43.7); assert.equal(hotel.containsPlace[0].name, 'Room');
  assert.ok(home.find(x => x['@type'] === 'FAQPage').mainEntity[0].acceptedAnswer.text);
  const crumbs = ld(join(OUT, 'fr/reserver/index.html')).find(x => x['@type'] === 'BreadcrumbList');
  assert.equal(crumbs.itemListElement.length, 2); assert.equal(crumbs.itemListElement[1].name, 'Réserver');
});

test('the sitemap lists every page in every language with alternates', () => {
  const xml = read(join(OUT, 'sitemap.xml'));
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]).sort();
  assert.deepEqual(locs, ['https://www.test-house.example/en/', 'https://www.test-house.example/en/book/', 'https://www.test-house.example/fr/', 'https://www.test-house.example/fr/reserver/']);
  assert.equal((xml.match(/hreflang="x-default"/g) || []).length, 4);
});

test('every img has alt text, width/height and a srcset', () => {
  let n = 0;
  for (const f of pages) for (const m of read(f).matchAll(/<img\b[^>]*>/g)) {
    n++;
    assert.match(m[0], /\salt="[^"]+"/, `${rel(f)}: ${m[0].slice(0, 80)}`);
    assert.match(m[0], /\swidth="\d+" height="\d+"/);
    assert.match(m[0], /\ssrcset="[^"]+ 480w, /);
  }
  assert.ok(n >= 6, `${n} images`);
});

test('the booking form: labelled fields, date inputs, validation and a GET to the engine', () => {
  const h = read(join(OUT, 'fr/reserver/index.html'));
  const form = h.match(/<form class="bform"[\s\S]*?<\/form>/)[0];
  assert.match(form, /action="https:\/\/booking\.test-house\.example\/search" method="get"/);
  for (const m of form.matchAll(/<(input|select)\b[^>]*>/g)) {
    if (/type="hidden"/.test(m[0])) continue;
    const id = m[0].match(/\sid="([^"]+)"/)?.[1];
    assert.ok(id && form.includes(`<label for="${id}">`), `label for ${m[0].slice(0, 70)}`);
  }
  assert.equal((form.match(/type="date" required/g) || []).length, 2);
  assert.match(form, /role="alert"/); assert.match(form, /data-err-dates="/);
  assert.match(form, /<input type="hidden" name="hotel" value="TH1">/); assert.match(form, /name="lang" value="fr"/);
  assert.match(form, /<option value="R1">Chambre<\/option>/);
  assert.doesNotMatch(form, /card|cvv|payment"/i);
});

test('no missing pages, files or anchors; the hero CTA reaches the booking form', () => {
  assert.deepEqual(checkLinks(OUT, { baseUrl: 'https://www.test-house.example' }), []);
  assert.match(read(join(OUT, 'en/index.html')), /href="book\/#booking"/);
});

test('content is visible without JavaScript: animation hooks only apply under .js', () => {
  const h = read(join(OUT, 'en/index.html'));
  assert.doesNotMatch(h.match(/<style>([\s\S]*?)<\/style>/)[1].replace(/\.js [^{]*\{[^}]*\}/g, ''), /opacity:0/);
  assert.match(h, /prefers-reduced-motion:reduce/); assert.match(h, /:focus-visible\{outline:3px/);
});

test('contrast: failing palette colours are adjusted to AA, or refused in strict mode', () => {
  const adj = report.contrast.adjustments.map(a => a.pair);
  assert.ok(adj.includes('muted on bg') && adj.includes('accent on bg'), adj.join(', '));
  for (const r of report.contrast.report) assert.ok(r.ratio >= r.min, `${r.pair} ${r.ratio}`);
  const { palette } = enforcePalette({ muted: '#a8a296' });
  assert.ok(contrastRatio(palette.muted, palette.bg) >= 4.5);
  assert.equal(Math.round(contrastRatio('#000000', '#ffffff')), 21);
  assert.throws(() => enforcePalette({ muted: '#a8a296' }, { strict: true }), SiteBuildError);
});

test('the build fails when an image has no alt text, or a link has no target', async () => {
  const s = spec(); delete s.pages[0].sections[0].image.alt;
  await assert.rejects(buildSite(s, { outDir: join(ROOT, 'bad'), baseDir: ROOT }), e => e instanceof SiteBuildError && /no alt text for "en"/.test(e.message));
  const s2 = spec(); s2.pages[0].sections[1].items[0].image.alt.fr = '';
  await assert.rejects(buildSite(s2, { outDir: join(ROOT, 'bad'), baseDir: ROOT }), /no alt text for "fr"/);
  const s3 = spec(); s3.pages[0].sections[0].cta = { label: 'Go', href: '#nowhere' };
  await assert.rejects(buildSite(s3, { outDir: join(ROOT, 'bad'), baseDir: ROOT }), /missing anchor #nowhere/);
  const s4 = spec(); s4.pages[0].sections[1].type = 'carousel';
  await assert.rejects(buildSite(s4, { outDir: join(ROOT, 'bad'), baseDir: ROOT }), /unknown type "carousel"/);
});

test('hermes.scrollpage: a fragment CTA has a target, sections are visible without JS, main landmark', async () => {
  const { scrollPageHtml } = await import('../server/hermes/free-tools.js');
  const h = scrollPageHtml({ title: 'T', tagline: 'x', sections: [{ heading: 'A', body: 'b' }], cta: { label: 'Book', href: '#book' }, accent: '#22d3ee' });
  assert.match(h, /<a href="#book">Book<\/a>/); assert.match(h, /id="book"/);
  assert.match(h, /<main id="main"/); assert.match(h, /<a class="skip" href="#main">/);
  assert.doesNotMatch(h.match(/<style>([\s\S]*?)<\/style>/)[1].replace(/\.js [^{]*\{[^}]*\}/g, ''), /opacity:0/);
  const h2 = scrollPageHtml({ title: 'T', tagline: '', sections: [{ heading: 'A', body: 'b' }], cta: { label: 'Up' } });
  assert.match(h2, /href="#top"/); assert.match(h2, /id="top"/);
});

test('hermes.site_build wraps a starter into Site CMS preview (not live /sites), and refuses a spec it cannot build', async () => {
  const { createHermesTools, SITES_DIR } = await import('../server/hermes/free-tools.js');
  const tool = createHermesTools().find(x => x.name === 'hermes.site_build');
  assert.ok(tool, 'registered next to hermes.scrollpage');
  const r = await tool.execute({ args: { slug: 'starter-test', brand_name: 'Maison Test', city: 'Nice' } }, { agentId: 'test' });
  const out = r.result ?? r;
  assert.equal(out.error, undefined, JSON.stringify(out).slice(0, 400));
  assert.equal(out.pages, 2);
  assert.equal(out.cms, true);
  assert.match(out.url, /\/api\/sites\/cms\/starter-test\/preview\/$/);
  assert.equal(existsSync(join(SITES_DIR, 'starter-test', 'index.html')), false, 'live /sites must stay empty until receipted CMS publish');
  assert.ok(existsSync(join(out.dir, 'en', 'book', 'index.html')));
  const bad = await tool.execute({ args: { slug: 'bad-test', spec: { brand: { name: 'X' }, pages: [{ title: 'Home', description: 'd', sections: [{ type: 'hero', title: 'Hi', image: { src: 'nope.jpg' } }] }] } } }, { agentId: 'test' });
  assert.match(JSON.stringify(bad), /no alt text/);
});

// The slow gate: axe-core + mobile Lighthouse in headless Chromium. Skips (with the reason) when Chromium is missing.
test('quality gate: zero serious/critical axe violations and Lighthouse ≥ 95 in all four categories', { timeout: 600_000 }, async t => {
  let gate;
  try { gate = await runQualityGate(OUT, { lighthousePages: ['/en/', '/fr/reserver/'] }); }
  catch (e) { if (/Could not find Chrome|Failed to launch|Browser was not found|ENOENT/i.test(e.message)) return t.skip(`Chromium is not available: ${e.message.split('\n')[0]}`); throw e; }
  assert.equal(gate.axe.serious + gate.axe.critical, 0, JSON.stringify(gate.axe.list));
  for (const r of gate.lighthouse.runs) for (const [k, v] of Object.entries(r.scores)) assert.ok(v >= 95, `${r.page} ${k} ${v}`);
  assert.ok(gate.noJs.every(x => x.hidden === 0));
  assert.equal(gate.ok, true, gate.failures.join('\n'));
});
