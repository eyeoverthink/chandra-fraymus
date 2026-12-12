// Brief → spec (server/media/site-spec.js): every vertical's starter turns a short brief into a site that passes the
// quality gate offline (no model); a model only fills copy and missing locales, each translation marked needsReview.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { buildSite, runQualityGate, SiteBuildError } from '../server/media/site-builder.js';
import { briefProblems, briefToSpec, fillCopy, normaliseVertical, translateSpec, VERTICALS } from '../server/media/site-spec.js';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-spec-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const contact = { phone: '+44 20 7946 0000', email: 'hello@brand.example', address: { street: '1 High Street', city: 'Bath', postalCode: 'BA1 1AA', country: 'GB' } };
const BRIEFS = {
  hospitality: { vertical: 'hotel', brand: { name: 'Halden House' }, locales: ['en', 'fr', 'es'], contact, bookingUrl: 'https://book.halden.example/availability', properties: [{ id: 'bath', name: 'Halden Bath', city: 'Bath', country: 'GB' }, { id: 'york', name: 'Halden York', city: 'York', country: 'GB' }] },
  clinic: { vertical: 'clinic', brand: { name: 'Sun Valley Care' }, locales: ['en', 'es'], requestUrl: 'https://intake.sunvalley.example/r', contact: { phone: '+1 602 555 0100', address: { street: '1 Main St', city: 'Phoenix', region: 'AZ', postalCode: '85004', country: 'US' } }, clinics: [{ id: 'central', name: 'Central', street: '1 Main St', city: 'Phoenix', region: 'AZ', postalCode: '85004', services: ['family', 'lab'] }, { id: 'east', name: 'East', street: '9 E Rd', city: 'Mesa', region: 'AZ', postalCode: '85201', services: ['pediatrics'] }], providers: [{ name: 'Dr. Kim Lee', specialty: 'pediatrics', languages: ['en'], clinic: 'east' }] },
  restaurant: { vertical: 'restaurant', brand: { name: 'Marrow' }, locales: ['en', 'fr'], contact, reservationsUrl: 'https://tables.marrow.example/book' },
  professional: { vertical: 'professional', brand: { name: 'Ledger & Lane' }, locales: ['en', 'es'], contact },
  retail: { vertical: 'retail', brand: { name: 'Common Goods' }, locales: ['en'], contact, currency: 'GBP' },
};

test('briefs are validated before any work; vertical names have aliases', () => {
  assert.deepEqual(briefProblems({ brand: { name: 'x' } }).length, 1);
  assert.match(briefProblems({ vertical: 'spaceship', brand: { name: 'x' } })[0], /vertical must be one of/);
  assert.match(briefProblems({ vertical: 'clinic', brand: { name: 'x' }, pages: ['menu'] })[0], /pages menu are not clinic pages/);
  assert.match(briefProblems({ vertical: 'clinic', brand: { name: 'x' }, requestUrl: 'http://x.example/' })[0], /requestUrl must be https/);
  assert.equal(normaliseVertical('hotel'), 'hospitality'); assert.equal(normaliseVertical('healthcare'), 'clinic'); assert.equal(VERTICALS.length, 5);
});

for (const v of VERTICALS) {
  test(`${v}: brief → spec → build → quality gate (axe + no-JS on every page, Lighthouse on the home page), offline`, async () => {
    const img = join(ROOT, v, 'img'), out = join(ROOT, v, 'site');
    const { spec, report } = await briefToSpec(BRIEFS[v], { imageDir: img });
    assert.equal(report.vertical, v); assert.equal(report.model.used, false); assert.equal(report.needsReview, 0); assert.equal(report.untranslated, 0);
    const build = await buildSite(spec, { outDir: out, baseDir: img });
    assert.equal(build.pages.length, spec.pages.length * spec.locales.length);
    assert.equal(build.translations.needsReview, 0);
    assert.equal(build.header.alwaysMenu, false, `${v}: the header fits one row at desktop widths`);
    const home = `/${build.locales[0]}/`;
    const gate = await runQualityGate(out, { lighthousePages: [home] });
    assert.equal(gate.ok, true, `${v}: ${gate.failures.join('; ')}`);
    assert.equal(gate.axe.violations, 0, JSON.stringify(gate.axe.list));
    for (const [k, n] of Object.entries(gate.lighthouse.min)) assert.ok(n >= 95, `${v} lighthouse ${k} ${n}`);
  });
}

test('a locale the starters do not cover: without a model the preview builds with the strings marked needsTranslation; publish refuses them', async () => {
  const { spec, report } = await briefToSpec({ ...BRIEFS.professional, locales: ['en', 'fi'] }, { imageDir: join(ROOT, 'fi', 'img') });
  assert.ok(report.untranslated > 20, String(report.untranslated));
  assert.equal(report.needsTranslation, report.untranslated);
  assert.deepEqual(report.uiNeedsTranslation, ['fi']);
  const build = await buildSite(spec, { outDir: join(ROOT, 'fi', 'site'), baseDir: join(ROOT, 'fi', 'img') });
  assert.equal(build.translations.needsTranslation, report.untranslated);
  assert.match(readFileSync(join(ROOT, 'fi', 'site', 'fi', 'index.html'), 'utf8'), /<span lang="en" dir="ltr">/);   // round 21: marked by lang="en", no "[EN]"
  await assert.rejects(buildSite(spec, { outDir: join(ROOT, 'fi', 'site2'), baseDir: join(ROOT, 'fi', 'img'), publish: true }), e => e instanceof SiteBuildError && e.problems.some(p => /publish blocked: \d+ string\(s\) have no "fi" text yet/.test(p)) && e.problems.some(p => /locale "fi": the menu/.test(p)));
  // a raw spec with a cell simply missing still fails the build (no fallback outside the needsTranslation marker)
  const raw = JSON.parse(JSON.stringify(spec)); delete raw.pages[0].description.fi;
  await assert.rejects(buildSite(raw, { outDir: join(ROOT, 'fi', 'site3'), baseDir: join(ROOT, 'fi', 'img') }), e => e instanceof SiteBuildError && e.problems.some(p => /pages\[0\]\.description: no text for "fi"/.test(p)));
});

test('translation: missing locales are filled by the model and marked needsReview; the build passes and counts them; strict refuses', async () => {
  const calls = [];
  const fake = async msgs => { calls.push(msgs); if (!/translate/.test(msgs[0].content)) return '{}'; const src = JSON.parse(msgs[1].content); return JSON.stringify(Object.fromEntries(Object.entries(src).map(([k, s]) => [k, `[IT] ${s}`]))); };
  const brief = { ...BRIEFS.restaurant, locales: ['en', 'it'], ui: undefined, tagline: 'Fire, bread and wine.' };
  const img = join(ROOT, 'it', 'img');
  const { spec, report } = await briefToSpec(brief, { imageDir: img, chat: fake });
  assert.ok(report.model.translated > 20); assert.equal(report.untranslated, 0); assert.equal(report.needsReview, report.model.translated);
  assert.match(calls.at(-1)[0].content, /translate website copy into Italian \(it\)/);
  assert.deepEqual(spec.brand.tagline.it, { text: '[IT] Fire, bread and wine.', needsReview: true });
  assert.equal(spec.brand.tagline.en, 'Fire, bread and wine.');
  // Italian has a built-in date order but no built-in interface strings: the spec supplies them, as a person would
  const { UI_STRINGS } = await import('../server/media/site-builder.js');
  spec.ui = { it: Object.fromEntries(Object.entries(UI_STRINGS.en).map(([k, s]) => [k, `[IT] ${s}`])) };
  const out = join(ROOT, 'it', 'site');
  const build = await buildSite(spec, { outDir: out, baseDir: img });
  assert.equal(build.translations.needsReview, report.needsReview);
  assert.match(readFileSync(join(out, 'it', 'index.html'), 'utf8'), /\[IT\] Fire, bread and wine\./);
  await assert.rejects(buildSite(spec, { outDir: join(ROOT, 'it', 'strict'), baseDir: img, strictTranslations: true }), /machine translation not reviewed yet/);
  await assert.rejects(briefToSpec(brief, { imageDir: img, chat: fake, strictTranslations: true }).then(r => buildSite(r.spec, { outDir: join(ROOT, 'it', 'strict2'), baseDir: img })), /not reviewed yet|no built-in interface strings/);
});

test('fillCopy: the model rewrites default-locale copy within bounds; a rewritten string drops its other-language cells for re-translation', async () => {
  const { spec } = await briefToSpec(BRIEFS.professional, { imageDir: join(ROOT, 'copy', 'img') });
  const before = JSON.parse(JSON.stringify(spec));
  const model = async msgs => { const c = msgs[1].content; assert.match(c, /^Brief: Two partners/); const src = JSON.parse(c.slice(c.indexOf('{'))); return JSON.stringify({ 0: `${src[0]} (rewritten)`, 1: 'x'.repeat(5000), 2: '<script>alert(1)</script>' }); };
  const r = await fillCopy(spec, model, { brief: 'Two partners, tax and payroll' });
  assert.equal(r.changed, 1);
  const changed = JSON.stringify(spec).match(/"en":"([^"]*\(rewritten\))"/);
  assert.ok(changed, 'the one valid rewrite is applied');
  assert.notDeepEqual(spec, before);
  const t = await translateSpec(spec, async msgs => { const src = JSON.parse(msgs[1].content); return JSON.stringify(Object.fromEntries(Object.entries(src).map(([k, s]) => [k, `ES: ${s}`]))); });
  assert.equal(t.translated, 1, 'only the rewritten string needed translating again');
  assert.equal((await fillCopy(spec, async () => 'not json')).changed, 0, 'a bad model answer changes nothing');
});
