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
const brief = { vertical: 'clinic', brand: { name: 'Seeblick Gesundheitszentren' }, locales: ['de', 'fr', 'it'], currency: 'CHF', emergencyNumber: '144', requestUrl: 'https://termin.seeblick.example/anfrage',
  contact: { phone: '+41 44 000 00 00', address: addr('Bahnhofstrasse 40', 'Zürich', '8001', 'CH', 'ZH') },
  clinics: [{ id: 'zuerich', name: 'Zürich', street: 'Bahnhofstrasse 40', city: 'Zürich', postalCode: '8001', country: 'CH', services: ['family', 'lab'] }, { id: 'lausanne', name: 'Lausanne', street: 'Avenue de la Gare 10', city: 'Lausanne', postalCode: '1003', country: 'CH' }],
  nearby: true };

const { spec } = await briefToSpec(brief, { imageDir: join(ROOT, 'img'), useModel: false });
const OUT = join(ROOT, 'site');
const report = await buildSite(spec, { outDir: OUT, baseDir: join(ROOT, 'img') });
const read = p => readFileSync(join(OUT, p), 'utf8');
const htmlLang = h => /<html lang="([^"]+)"/.exec(h)?.[1];

test('R10: the German default page does not claim German over French text; it falls back to the source language, marked', () => {
  const de = read('de/index.html');
  assert.match(de, /\[FR\]/, 'the probe: the German page does hold French text (no model ran)');
  assert.equal(htmlLang(de), 'fr', 'the page says what language it is in');
  assert.match(de, /data-locale-fallback="de" data-fallback-from="fr"/, 'and that it stands in for German');
  assert.ok(!/<link rel="alternate" hreflang="de"/.test(de), 'no hreflang alternate claims this page is German');
  assert.match(de, /<meta name="fraymus-locale-fallback" content="de:fr">/);
});

test('R10: the root (x-default) page is the source-language page, not French under de', () => {
  const root = read('index.html');
  assert.equal(htmlLang(root), 'fr');
  assert.match(root, /<link rel="alternate" hreflang="x-default" href="[^"]*\/fr\/">/);
  assert.ok(!/<link rel="alternate" hreflang="de"/.test(root));
  assert.equal(htmlLang(read('404.html')), 'fr');
});

test('R10: the source-language pages are unmarked, and every page declares the language of its text', () => {
  const fr = read('fr/index.html');
  assert.equal(htmlLang(fr), 'fr'); assert.ok(!/data-locale-fallback/.test(fr));
  assert.match(fr, /<link rel="alternate" hreflang="fr"/);
  const walk = d => readdirSync(join(OUT, d), { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(d, e.name)) : /\.html$/.test(e.name) ? [join(d, e.name)] : []);
  for (const loc of ['de', 'fr', 'it']) for (const f of walk(loc)) {
    const h = read(f);
    if (htmlLang(h) !== loc) assert.match(h, new RegExp(`data-locale-fallback="${loc}"`), `test/r10-site-locale-fallback.test.js is lang=${htmlLang(h)} and says it stands in for ${loc}`);
  }
});

test('R10: a fully translated site is unchanged (en/fr clinic: lang matches, no fallback marks)', async () => {
  const b = { ...brief, locales: ['en', 'fr'], brand: { name: 'Harbor Health' } };
  const { spec: s2 } = await briefToSpec(b, { imageDir: join(ROOT, 'img2'), useModel: false });
  const out2 = join(ROOT, 'site2'); await buildSite(s2, { outDir: out2, baseDir: join(ROOT, 'img2') });
  for (const f of ['index.html', 'en/index.html', 'fr/index.html']) { const h = readFileSync(join(out2, f), 'utf8'); assert.ok(!/data-locale-fallback/.test(h), f); }
  assert.equal(htmlLang(readFileSync(join(out2, 'en/index.html'), 'utf8')), 'en');
});
