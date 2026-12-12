// Round-10 websites audit: the Swiss clinic brief (de/fr/it) put French text on the German default page, under
// <html lang="de">. A page in locale X never shows another locale's text as if it were X's: with no model to translate,
// the page falls back to the brief's source language, says so, and the default (root) page is the source-language one.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { briefToSpec } from '../server/media/site-spec.js';
import { buildSite } from '../server/media/site-builder.js';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-r10-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const addr = (street, city, postalCode, country, region) => ({ street, city, postalCode, country, ...(region ? { region } : {}) });
const brief = { vertical: 'clinic', brand: { name: 'Seeblick Gesundheitszentren' }, locales: ['da', 'fr', 'it'], currency: 'CHF', emergencyNumber: '144', requestUrl: 'https://termin.seeblick.example/anfrage',
  contact: { phone: '+41 44 000 00 00', address: addr('Bahnhofstrasse 40', 'Zürich', '8001', 'CH', 'ZH') },
  clinics: [{ id: 'zuerich', name: 'Zürich', street: 'Bahnhofstrasse 40', city: 'Zürich', postalCode: '8001', country: 'CH', services: ['family', 'lab'] }, { id: 'lausanne', name: 'Lausanne', street: 'Avenue de la Gare 10', city: 'Lausanne', postalCode: '1003', country: 'CH' }],
  nearby: true };

const { spec } = await briefToSpec(brief, { imageDir: join(ROOT, 'img'), useModel: false });
const OUT = join(ROOT, 'site');
const report = await buildSite(spec, { outDir: OUT, baseDir: join(ROOT, 'img') });
// round 17: the clinic starter now ships in German (site-starter-i18n.js), so the probe locale is Danish: it has interface
// strings but no starter copy, which is the case R10 is about (a page whose text would otherwise be another locale's).
const read = p => readFileSync(join(OUT, p), 'utf8');
const htmlLang = h => /<html lang="([^"]+)"/.exec(h)?.[1];

test('R10: the German page holding French stand-in text says so (marked spans + data-locale-fallback), and is not the site default', () => {
  const de = read('da/index.html');
  // round 21: the stand-in text carries no "[FR]" marker; its lang="fr" span is how the page says it is French
  assert.match(de, /<span lang="fr" dir="ltr">/, 'the probe: the Danish page does hold French text (no model ran)');
  assert.doesNotMatch(de, /\[FR\]/);
  assert.equal(htmlLang(de), 'da', 'the page keeps its locale; the French stand-in text is marked in place');
  assert.match(de, /lang="fr"/, 'the stand-in text carries lang="fr"');
  assert.match(de, /<meta name="fraymus-locale-fallback" content="da:fr">/);
});

test('R10: the root (x-default) page is the source-language page, not French under de', () => {
  const root = read('index.html');
  assert.equal(htmlLang(root), 'fr');
  assert.match(root, /<link rel="alternate" hreflang="x-default" href="[^"]*\/fr\/">/);
  assert.equal(htmlLang(read('404.html')), 'fr');
});

test('R10: the source-language pages are unmarked, and every page declares the language of its text', () => {
  const fr = read('fr/index.html');
  assert.equal(htmlLang(fr), 'fr'); assert.ok(!/fraymus-locale-fallback/.test(fr));
  assert.match(fr, /<link rel="alternate" hreflang="fr"/);
  const walk = d => readdirSync(join(OUT, d), { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(d, e.name)) : /\.html$/.test(e.name) ? [join(d, e.name)] : []);
  for (const loc of ['da', 'fr', 'it']) for (const f of walk(loc)) {
    const h = read(f);
    assert.equal(htmlLang(h), loc, `${f} keeps its locale`);
  }
});

test('R10: a fully translated site is unchanged (en/fr clinic: lang matches, no fallback marks)', async () => {
  const b = { ...brief, locales: ['en', 'fr'], brand: { name: 'Harbor Health' } };
  const { spec: s2 } = await briefToSpec(b, { imageDir: join(ROOT, 'img2'), useModel: false });
  const out2 = join(ROOT, 'site2'); await buildSite(s2, { outDir: out2, baseDir: join(ROOT, 'img2') });
  for (const f of ['index.html', 'en/index.html', 'fr/index.html']) { const h = readFileSync(join(out2, f), 'utf8'); assert.ok(!/fraymus-locale-fallback/.test(h), f); }
  assert.equal(htmlLang(readFileSync(join(out2, 'en/index.html'), 'utf8')), 'en');
});

test('R17: with German starter copy the German page is German (no French stand-in, no fallback)', async () => {
  const b = { ...brief, locales: ['de', 'fr', 'it'] };
  const { spec: s3 } = await briefToSpec(b, { imageDir: join(ROOT, 'img3'), useModel: false });
  const out3 = join(ROOT, 'site3'); await buildSite(s3, { outDir: out3, baseDir: join(ROOT, 'img3') });
  const de = readFileSync(join(out3, 'de/index.html'), 'utf8');
  assert.equal(htmlLang(de), 'de');
  assert.ok(!/fraymus-locale-fallback/.test(de) && !/\[FR\]/.test(de) && !/<span lang="fr"/.test(de));
  assert.match(de, /Versorgung in Ihrer Nähe/);
});
