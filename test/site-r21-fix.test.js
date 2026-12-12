// Round 21 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r21-site.md). No network, no worker, no model.
//   1. no CMS dead ends: every publish refusal and review line the owner sees has a control in the CMS (emergency number
//      and its confirmation, the form receiver address, "publish in English for now", claims), the brief wizard asks for
//      the emergency number, and the audit's Mongolia and Ethiopia briefs reach a pending deploy through the functions
//      the Site CMS panel calls only (no brief edits, no direct spec writes);
//   2. translation files: every string of a locale exports as CSV and as XLIFF 2.0 (key, English source, current text,
//      context) and imports back with a preview, refusing unknown keys and malformed files in plain words; no "[EN]"
//      marker in any built file (an untranslated string is the English text with lang="en");
//   3. finder and locale correctness: a postcode box with letters opens a full keyboard (inputmode="text"), only the
//      clinic countries' postcode areas ship, om/mn/am/hy and native country names resolve, and English text on a site
//      without English is flagged "not translated" (never shown silently as French).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import * as builder from '../server/media/site-builder.js';
const { buildSite, localeProblems, ownerProblems } = builder;
const hiddenLocalesOf = (...a) => builder.hiddenLocalesOf(...a);
const postcodeHasLetters = (...a) => builder.postcodeHasLetters(...a);
import { briefToSpec } from '../server/media/site-spec.js';
import { pickZipTable } from '../server/media/zip-centroids.js';
import { checkEmergencyNumber, countryCode } from '../server/media/emergency-numbers.js';
import * as cms from '../server/site-cms/index.js';

process.env.CHANDRA_SITE_MODEL = 'off';
const ROOT = mkdtempSync(join(process.env.CHANDRA_DATA_DIR || os.tmpdir(), 'site-r21-fix-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const clone = x => JSON.parse(JSON.stringify(x));
const DEV_WORDS = /server\/|spec\.|\bbrief\b|\.js\b|emergencyNumber|requestUrl|bookingUrl|machineTranslationLater/;
const walkFiles = d => readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walkFiles(p) : [p]; });
const TEXT_FILE = /\.(html|xml|txt|json|js|css|webmanifest)$/;
const markerFiles = dir => walkFiles(dir).filter(f => TEXT_FILE.test(f) && /\[(EN|FR|ES|AR|[A-Z]{2})\] /.test(readFileSync(f, 'utf8')));

// ── the audit's briefs (fictional businesses, .example domains), from r21-site/briefs.mjs ───────────────────────────
const addr = (street, city, postalCode, country, region) => ({ street, city, ...(postalCode ? { postalCode } : {}), country, ...(region ? { region } : {}) });
const CA = [
  ['Toronto', 'M5V 2T6', 43.642, -79.387, 'ON'], ['Toronto', 'M4W 1A8', 43.676, -79.388, 'ON'], ['Ottawa', 'K1P 5J2', 45.421, -75.699, 'ON'],
  ['Hamilton', 'L8P 4R5', 43.256, -79.869, 'ON'], ['London', 'N6A 3K7', 42.984, -81.246, 'ON'], ['Montréal', 'H2X 1Y4', 45.508, -73.567, 'QC'],
  ['Montréal', 'H3B 2Y5', 45.501, -73.570, 'QC'], ['Québec', 'G1R 4P5', 46.813, -71.208, 'QC'], ['Gatineau', 'J8X 3X7', 45.428, -75.713, 'QC'],
  ['Sherbrooke', 'J1H 4A7', 45.404, -71.893, 'QC'], ['Vancouver', 'V6B 1A1', 49.282, -123.118, 'BC'], ['Victoria', 'V8W 1N6', 48.428, -123.366, 'BC'],
  ['Calgary', 'T2P 2M5', 51.045, -114.063, 'AB'], ['Edmonton', 'T5J 2R7', 53.544, -113.491, 'AB'], ['Winnipeg', 'R3C 4T3', 49.895, -97.138, 'MB'],
  ['Regina', 'S4P 3Y2', 50.445, -104.618, 'SK'], ['Halifax', 'B3J 3A5', 44.649, -63.575, 'NS'], ['Moncton', 'E1C 4P7', 46.087, -64.778, 'NB'],
  ["St. John's", 'A1C 5M2', 47.561, -52.712, 'NL'], ['Charlottetown', 'C1A 4P3', 46.238, -63.131, 'PE'],
];
const SVC = [['family', 'pediatrics'], ['family', 'lab'], ['family', 'vaccinations'], ['family', 'womens'], ['family', 'dermatology']];
const caClinics = n => Array.from({ length: n }, (_, i) => {
  const [city, pc, lat, lng, region] = CA[i % CA.length];
  return { id: `ca${i}`, name: `${city} ${i + 1}`, street: `${100 + i} Rue Principale`, city, region, postalCode: pc, country: 'CA', ...(i % 3 ? { geo: { lat: lat + (i % 5) * 0.004, lng: lng - (i % 4) * 0.004 } } : {}), services: SVC[i % 5] };
});
const BRIEFS = {
  canada: {
    vertical: 'clinic', brand: { name: 'Meridian Santé Canada' }, locales: ['en', 'fr'], requestUrl: 'https://rdv.meridian-ca.example/new',
    emergencyNumber: '911', contact: { phone: '+1 416 555 0100', address: addr('100 Rue Principale', 'Toronto', 'M5V 2T6', 'CA', 'ON') },
    clinics: caClinics(20), nearby: true,
  },
  lebanon: {
    vertical: 'hotel', brand: { name: 'Aurelia Levant', tagline: 'Three houses between the mountains and the sea.' }, description: 'Three small hotels in Beirut, Byblos and Batroun.',
    locales: ['ar', 'fr', 'hy'], currency: 'USD', bookingUrl: 'https://book.aurelia-levant.example/',
    contact: { phone: '+961 1 000 000', email: 'stay@aurelia-levant.example', address: addr('Rue Gouraud 12', 'Beirut', '2066 8100', 'LB') },
    properties: [{ id: 'beirut', name: 'Aurelia Gemmayzeh', city: 'Beirut', country: 'LB' }, { id: 'byblos', name: 'Aurelia Byblos', city: 'Byblos', country: 'LB' }, { id: 'batroun', name: 'Aurelia Batroun', city: 'Batroun', country: 'LB' }],
  },
  ethiopia: {
    vertical: 'clinic', brand: { name: 'Meridian Ethiopia' }, locales: ['am', 'en', 'om'], requestUrl: 'https://kettero.meridian-et.example/request',
    emergencyNumber: '907', contact: { phone: '+251 11 000 0000', address: addr('Bole Road 1', 'Addis Ababa', '1000', 'ET') },
    clinics: [
      { id: 'bole', name: 'Bole', street: 'Bole Road 1', city: 'Addis Ababa', postalCode: '1000', country: 'ET', geo: { lat: 8.995, lng: 38.79 }, services: ['family', 'pediatrics'] },
      { id: 'piassa', name: 'Piassa', street: 'Churchill Ave 20', city: 'Addis Ababa', postalCode: '1000', country: 'ET', geo: { lat: 9.035, lng: 38.752 }, services: ['family', 'lab'] },
      { id: 'adama', name: 'Adama', street: 'Main St 5', city: 'Adama', postalCode: '1888', country: 'ET', services: ['family', 'vaccinations'] },
    ],
    providers: [{ name: 'Dr. Selam Tesfaye', credentials: 'MD, family medicine', specialty: 'family', languages: ['am', 'en'], clinic: 'bole' }],
    nearby: true,
  },
  mongolia: {
    vertical: 'clinic', brand: { name: 'Meridian Mongolia' }, locales: ['mn', 'en'], requestUrl: 'https://tsag.meridian-mn.example/request',
    emergencyNumber: '103', contact: { phone: '+976 11 000 000', address: addr('Peace Ave 10', 'Ulaanbaatar', '14200', 'MN') },
    clinics: [
      { id: 'ub1', name: 'Sükhbaatar', street: 'Peace Ave 10', city: 'Ulaanbaatar', postalCode: '14200', country: 'MN', services: ['family', 'pediatrics'] },
      { id: 'ub2', name: 'Khan-Uul', street: 'Chinggis Ave 5', city: 'Ulaanbaatar', postalCode: '17010', country: 'MN', services: ['family', 'lab'] },
      { id: 'erd', name: 'Erdenet', street: 'Sükhbaatar St 3', city: 'Erdenet', postalCode: '61000', country: 'MN', services: ['family', 'vaccinations'] },
    ],
    nearby: true,
  },
};

// The owner path: only what the Site CMS panel calls. Each review line's action names the control.
async function fixWithPanelControls(slug, { englishFor = [], requestUrl = null } = {}) {
  const s = cms.getSite(slug);
  for (const r of s.review) {
    if (r.action?.type !== 'confirm') continue;
    if (r.group) cms.confirmPlaceholder(slug, { items: r.items.map(x => ({ collection: x.collection, id: x.id, path: x.path })), field: r.field }, { by: 'owner' });
    else cms.confirmPlaceholder(slug, { collection: r.collection, id: r.id, path: r.path }, { by: 'owner' });
  }
  for (const r of s.review.filter(x => x.action?.type === 'formUrl')) cms.setFormUrl(slug, { field: r.action.field, url: requestUrl }, { by: 'owner' });
  for (const l of englishFor) cms.setEnglishForNow(slug, { locale: l, on: true }, { by: 'owner' });
  // round 22: an unset site address (www.example.com) blocks publishing; the owner sets it in Site settings
  for (const r of s.review.filter(x => x.action?.type === 'siteUrl')) cms.setSiteUrl(slug, { url: `https://www.${new URL(requestUrl || 'https://meridian-clinics.com').hostname.split('.').slice(-2).join('.')}` }, { by: 'owner' });
  // round 21 review: an emergency number from an uncertain table entry (ET, MN) is confirmed with the emergency control
  for (const r of s.review.filter(x => x.action?.type === 'emergency' && x.canConfirm)) await cms.setEmergencyNumber(slug, { number: r.given, confirm: true }, { by: 'owner' });
}

// ── 3. finder and locale correctness ────────────────────────────────────────────────────────────────────────────────
test('country names in om, mn, am and hy, and native names, resolve (the emergency check no longer calls them unknown)', () => {
  for (const l of ['om', 'mn', 'am', 'hy']) {
    const dn = new Intl.DisplayNames([l], { type: 'region', fallback: 'none' });
    for (const c of ['MN', 'ET', 'AM', 'LB', 'CA', 'CL']) { const n = dn.of(c); if (n && n !== c) assert.equal(countryCode(n), c, `${l} "${n}"`); }
  }
  for (const [name, c] of [['Монгол Улс', 'MN'], ['Монгол', 'MN'], ['Հայաստան', 'AM'], ['Ityoophiyaa', 'ET'], ['ኢትዮጵያ', 'ET'], ['Mongoliyaa', 'MN'], ['Kanaadaa', 'CA']]) assert.equal(countryCode(name), c, name);
  const em = checkEmergencyNumber('103', ['Монгол Улс']);
  assert.deepEqual(em.unresolved, []);
  assert.deepEqual(em.unknown, []);
  assert.equal(em.mismatch, false, 'Mongolia uses 103 for an ambulance');
  assert.deepEqual(em.uncertain, ['MN'], 'its table entry is uncertain, so the owner confirms it');
});

test('a postcode box opens a full keyboard when any clinic country has letters; numeric only when all are digits', () => {
  const at = (country, postalCode) => ({ address: { country, postalCode } });
  assert.equal(postcodeHasLetters([at('US', '85004'), at('US', '90210')]), false);
  for (const c of ['CA', 'GB', 'NL', 'IE']) assert.equal(postcodeHasLetters([at('US', '85004'), at(c, '')]), true, c);
  assert.equal(postcodeHasLetters([at('XX', 'AB1 2CD')]), true, 'a code with a letter');
  // only the clinic countries' areas ship: a Canadian network gets FSA areas and no US ZIP3 prefix
  const ca = pickZipTable(true, ['M5V 2T6', 'H2X 1Y4', 'K1P 5J2'], { countries: ['CA', 'CA', 'CA'] });
  assert.ok(Object.keys(ca.zips).length > 0);
  assert.deepEqual(Object.keys(ca.zips).filter(k => /^\d/.test(k)), [], 'no US ZIP3 keys on a Canadian site');
  assert.equal(ca.alpha, true);
  const us = pickZipTable(true, ['14201', '98101'], { countries: ['US', 'US'] });
  assert.deepEqual(Object.keys(us.zips).filter(k => /^[A-Z]/.test(k)), [], 'no Canadian FSA keys on a US site');
  assert.notEqual(us.alpha, true);
});

test('Canada rebuild: inputmode="text" with autocomplete="postal-code", and only Canadian areas in data-zips', async () => {
  const { spec } = await briefToSpec(clone(BRIEFS.canada), { imageDir: join(ROOT, 'ca', 'img'), useModel: false });
  await buildSite(spec, { outDir: join(ROOT, 'ca', 'site'), baseDir: join(ROOT, 'ca', 'img') });
  const page = readFileSync(join(ROOT, 'ca', 'site', 'en', 'find-a-clinic', 'index.html'), 'utf8');
  const input = /<input id="[^"]*-zip"[^>]*>/.exec(page)?.[0] || '';
  assert.match(input, /inputmode="text"/, input);
  assert.match(input, /autocomplete="postal-code"/);
  const zips = JSON.parse(/data-zips="([^"]*)"/.exec(page)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  assert.ok(Object.keys(zips).length > 3);
  assert.deepEqual(Object.keys(zips).filter(k => !/^[A-Z]\d$/.test(k)), [], 'every key is a Canadian FSA area');
  assert.deepEqual(markerFiles(join(ROOT, 'ca', 'site')), []);
});

test('Lebanon rebuild: the English tagline is "not translated" on /fr/ (lang="en"), never silently French', async () => {
  const img = join(ROOT, 'lb', 'img');
  const { spec } = await briefToSpec(clone(BRIEFS.lebanon), { imageDir: img, useModel: false });
  for (const l of ['ar', 'fr', 'hy']) assert.deepEqual(spec.brand.tagline[l], { text: 'Three houses between the mountains and the sea.', needsTranslation: true, from: 'en' }, l);
  assert.ok(ownerProblems(spec).some(p => p.kind === 'translate' && p.locale === 'fr'), 'French has text to translate');
  await buildSite(clone(spec), { outDir: join(ROOT, 'lb', 'site'), baseDir: img });
  const fr = readFileSync(join(ROOT, 'lb', 'site', 'fr', 'index.html'), 'utf8');
  assert.match(fr, /<span lang="en" dir="ltr">Three houses between the mountains and the sea\.<\/span>/);
  assert.deepEqual(markerFiles(join(ROOT, 'lb', 'site')), [], 'no [EN] marker in any built file');
  // the owner's review list says it is not translated, in French
  const slug = 'r21-lb-' + Date.now();
  cms.importSite(slug, clone(spec), { baseDir: img, fromBrief: true });
  const line = cms.getSite(slug).review.find(r => r.kind === 'translate' && r.collection === 'site' && r.path === 'brand.tagline.fr');
  assert.ok(line, 'brand.tagline.fr is on the review list');
  assert.match(line.message, /Not yet in French/);
  assert.equal(line.action?.type, 'text');
  // "Type it" (setText) fixes it there
  cms.setText(slug, { collection: 'site', id: slug, path: 'brand.tagline.fr', value: 'Trois maisons entre la montagne et la mer.' }, { by: 'owner' });
  assert.ok(!cms.getSite(slug).review.some(r => r.path === 'brand.tagline.fr'));
  assert.throws(() => cms.setText(slug, { collection: 'site', id: slug, path: 'booking.engineUrl', value: 'https://evil.example/' }), e => e.status === 400 && !DEV_WORDS.test(e.message));
});

// ── 2. translation files ────────────────────────────────────────────────────────────────────────────────────────────
const parseCsvRows = text => {
  // the test's own small reader (quoted cells, doubled quotes)
  const rows = []; let row = [], cell = '', q = false;
  const s = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; continue; }
    if (ch === '"') q = true; else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
};
const csvLine = cells => cells.map(c => (/[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',');

test('Ethiopia through the CMS only: Amharic exported, filled and imported (CSV), Oromo via XLIFF; 0 untranslated, no [EN], a pending deploy', async () => {
  const slug = 'r21-et-' + Date.now();
  await cms.createSiteFromBrief(slug, clone(BRIEFS.ethiopia), { by: 'owner', useModel: false });
  const before = cms.getSite(slug);
  assert.ok(before.blocking.length > 0);
  for (const b of before.blocking) {
    assert.ok(b.action && b.action.type && b.action.type !== 'none', `no control for: ${b.message}`);
    assert.doesNotMatch(b.message, DEV_WORDS, b.message);
  }
  // export: key, English source, current text and a context note, for every string (page text and interface)
  const ex = cms.exportTranslations(slug, 'am', { format: 'csv' });
  const rows = parseCsvRows(ex.content);
  assert.deepEqual(rows[0], ['key', 'english', 'current', 'context']);
  const body = rows.slice(1);
  assert.equal(body.length, ex.count);
  assert.ok(body.some(r => r[0].startsWith('ui/')) && body.some(r => r[0].startsWith('pages/')));
  assert.ok(body.filter(r => !r[2]).length > 40, 'most Amharic strings are empty before');
  for (const r of body) { assert.ok(r[1], `english source for ${r[0]}`); assert.ok(r[3], `context for ${r[0]}`); }
  // refusals in plain words: a key this site does not have, a malformed file, an XLIFF for another language, a DOCTYPE
  const bad = [['key', 'english', 'current', 'context'], ['pages/nope/title', 'x', 'y', 'z']].map(csvLine).join('\n');
  assert.throws(() => cms.importTranslations(slug, 'am', { format: 'csv', content: bad }), e => e.status === 400 && /does not have/.test(e.message) && /pages\/nope\/title/.test(e.message) && !/server\/|\.js\b/.test(e.message));
  assert.throws(() => cms.importTranslations(slug, 'am', { format: 'csv', content: 'key,english,current,context\npages/home/title,"oops,x,y' }), e => e.status === 400 && /never closed/.test(e.message));
  assert.throws(() => cms.importTranslations(slug, 'am', { format: 'csv', content: 'a,b\n1,2' }), e => e.status === 400 && /first line must name the columns/.test(e.message));
  const omX = cms.exportTranslations(slug, 'om', { format: 'xliff' }).content;
  assert.throws(() => cms.importTranslations(slug, 'am', { format: 'xliff', content: omX }), e => e.status === 400 && /for Oromo \(om\), not for Amharic \(am\)/.test(e.message));
  assert.throws(() => cms.importTranslations(slug, 'om', { format: 'xliff', content: `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]>${omX.replace(/^<\?xml[^>]*>/, '')}` }), e => e.status === 400 && /DOCTYPE/.test(e.message));
  const dropped = [rows[0], ...body.filter(r => r[0] === 'ui/finderCount').map(r => [r[0], r[1], 'ቁጥር', r[3]])].map(csvLine).join('\n');
  assert.throws(() => cms.importTranslations(slug, 'am', { format: 'csv', content: dropped }), e => e.status === 400 && /\{n\}/.test(e.message));
  // fill every row (the interface keeps its {placeholders}) and preview: nothing is written yet
  const filled = [rows[0], ...body.map(r => [r[0], r[1], r[2] || `አማ ${r[1]}`, r[3]])].map(csvLine).join('\r\n');
  const preview = cms.importTranslations(slug, 'am', { format: 'csv', content: filled });
  assert.equal(preview.applied, false);
  assert.equal(preview.changed, body.filter(r => !r[2]).length);
  assert.ok(preview.changes[0].key && preview.changes[0].after.startsWith('አማ '));
  assert.equal(cms.exportTranslations(slug, 'am').missing, ex.missing, 'a preview writes nothing');
  const done = cms.importTranslations(slug, 'am', { format: 'csv', content: filled, apply: true }, { by: 'owner' });
  assert.equal(done.applied, true);
  assert.equal(done.missingAfter, 0);
  // Oromo through XLIFF 2.0: fill every <target>
  assert.match(omX, /<xliff xmlns="urn:oasis:names:tc:xliff:document:2\.0" version="2\.0" srcLang="en" trgLang="om">/);
  assert.match(omX, /<unit id="u1" name="[^"]+">\s*<notes><note category="context">/);
  const omFilled = omX.replace(/<source>([\s\S]*?)<\/source>(\s*)<target>([\s\S]*?)<\/target>/g, (m, src, sp, cur) => `<source>${src}</source>${sp}<target>${cur || `Om ${src}`}</target>`);
  assert.equal(cms.importTranslations(slug, 'om', { format: 'xliff', content: omFilled, apply: true }, { by: 'owner' }).missingAfter, 0);
  const spec = cms.assembleSpec(slug);
  const loc = localeProblems({ ...spec, locales: spec.locales.map(l => (typeof l === 'string' ? { code: l } : l)) });
  assert.equal(loc.untranslated.filter(u => u.locale === 'am').length, 0, JSON.stringify(loc.untranslated.slice(0, 3)));
  assert.equal(loc.untranslated.length, 0);
  assert.ok(!(spec.uiNeedsTranslation || []).includes('am'), 'the Amharic interface is complete');
  // the rest with the panel's controls, then publish: a pending deploy
  await fixWithPanelControls(slug, { requestUrl: 'https://kettero.meridian.et/request' });
  assert.deepEqual(ownerProblems(cms.assembleSpec(slug)).map(p => p.message), []);
  const pub = await cms.publish(slug, { gate: { lighthouse: false }, requestedBy: 'owner' });
  assert.equal(pub.deploy.status, 'pending');
  const out = pub.deploy.siteDir;
  assert.deepEqual(markerFiles(out), [], 'no [EN] marker in any built file');
  const am = readFileSync(join(out, 'am', 'index.html'), 'utf8');
  assert.match(am, /አማ /);
  assert.doesNotMatch(am, /<span lang="en" dir="ltr">/, 'nothing on /am/ is left in English');
});

// ── 1. no CMS dead ends ─────────────────────────────────────────────────────────────────────────────────────────────
test('Mongolia through the CMS only: every refusal has a control; English for now hides /mn/ from the switcher; a pending deploy', async () => {
  const slug = 'r21-mn-' + Date.now();
  await cms.createSiteFromBrief(slug, clone(BRIEFS.mongolia), { by: 'owner', useModel: false });
  const site = cms.getSite(slug);
  // every refusal maps to a Review line with the same control
  const sameControl = (a, r) => r.action && r.action.type === a.type && (a.locale == null || r.action.locale == null || r.action.locale === a.locale) && (a.field == null || r.action.field === a.field);
  for (const b of site.blocking) {
    assert.ok(b.action?.type && b.action.type !== 'none', `no control for: ${b.message}`);
    assert.ok(site.review.some(r => sameControl(b.action, r)), `no review line with the ${b.action.type} control for: ${b.message}`);
  }
  for (const r of site.review) if (r.blocking !== false && r.kind !== 'review') assert.ok(r.action?.type, `review line without a button: ${r.kind} ${r.message}`);
  assert.ok(site.review.some(r => r.kind === 'formUrl' && /reserved name \(\.example\)/.test(r.message)), 'the real reason for the .example receiver');
  assert.ok(site.review.some(r => r.kind === 'language' && r.locale === 'mn' && /Publish in English for now/.test(r.message)));
  await assert.rejects(cms.publish(slug, { gate: { lighthouse: false } }), e => {
    assert.match(e.message, /^Publish blocked: /);
    assert.equal(e.actions.length, e.messages.length);
    assert.ok(e.actions.every(a => a.type && a.type !== 'none'));
    return true;
  });
  await fixWithPanelControls(slug, { englishFor: ['mn'], requestUrl: 'https://tsag.meridian.mn/request' });
  assert.deepEqual(ownerProblems(cms.assembleSpec(slug)).map(p => p.message), []);
  const after = cms.getSite(slug);
  assert.deepEqual(after.settings.hiddenLocales, ['mn']);
  assert.equal(after.settings.englishForNow.mn.by, 'owner');
  assert.ok(after.confirmations.some(c => c.path === 'englishForNow.mn' && c.by === 'owner'), 'recorded as the owner\'s word');
  const pub = await cms.publish(slug, { gate: { lighthouse: false }, requestedBy: 'owner' });
  assert.equal(pub.deploy.status, 'pending');
  const out = pub.deploy.siteDir;
  const en = readFileSync(join(out, 'en', 'index.html'), 'utf8');
  assert.doesNotMatch(en, /href="[^"]*mn\/"/, 'no link from /en/ to /mn/');
  assert.doesNotMatch(en, /hreflang="mn"/);
  assert.doesNotMatch(readFileSync(join(out, 'sitemap.xml'), 'utf8'), /\/mn\//);
  assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /rel="canonical" href="[^"]*\/en\/"/, 'the site root is the English home');
  const mn = readFileSync(join(out, 'mn', 'index.html'), 'utf8');
  assert.match(mn, /<span lang="en" dir="ltr">/, 'the English text on /mn/ says it is English');
  assert.deepEqual(markerFiles(out), [], 'no [EN] marker in any built file');
});

test('emergency number: the CMS confirms or changes it (recorded like a brief), rewrites the printed lines, and refuses *105', async () => {
  const slug = 'r21-em-' + Date.now();
  await cms.createSiteFromBrief(slug, { ...clone(BRIEFS.mongolia), emergencyNumber: '105' }, { by: 'owner', useModel: false });
  const s = cms.getSite(slug);
  const line = s.review.find(r => r.kind === 'emergency');
  assert.ok(line && line.action.type === 'emergency' && line.canConfirm, JSON.stringify(line));
  assert.ok(s.blocking.some(b => b.kind === 'emergency' && b.action.type === 'emergency'));
  await assert.rejects(cms.setEmergencyNumber(slug, { number: '*105', confirm: true }), e => e.status === 400 && /digits only/.test(e.message) && !DEV_WORDS.test(e.message));
  const ok = await cms.setEmergencyNumber(slug, { number: '105', confirm: true }, { by: 'owner' });
  assert.equal(ok.emergency.blocked, false);
  assert.ok(!ownerProblems(cms.assembleSpec(slug)).some(p => p.kind === 'emergency'));
  assert.ok(cms.getSite(slug).confirmations.some(c => c.path === 'emergency' && /105 confirmed/.test(c.field) && c.by === 'owner'));
  assert.equal(cms.assembleSpec(slug).emergency.override, true);
  // changing it rewrites the footer and the request form notice in every language
  const changed = await cms.setEmergencyNumber(slug, { number: '103', confirm: true }, { by: 'owner' });
  assert.equal(changed.emergency.blocked, false, 'the table has 103 for Mongolia (uncertain, so confirmed)');
  const spec = cms.assembleSpec(slug);
  assert.match(String(spec.footer.note.en), /call 103\./);
  const notice = spec.pages.flatMap(p => p.sections).find(x => x.type === 'requestForm').notice;
  assert.match(JSON.stringify(notice), /103/);
  assert.doesNotMatch(JSON.stringify([spec.footer.note, notice]), /105/);
});

test('form receiver address: changed in the CMS with the same public-https checks, refused in plain words', () => {
  const slug = 'r21-url-' + Date.now();
  return cms.createSiteFromBrief(slug, clone(BRIEFS.mongolia), { by: 'owner', useModel: false }).then(() => {
    for (const [u, re] of [['http://tsag.meridian.mn/r', /https:\/\//], ['https://x.meridian.example/r', /reserved name \(\.example\)/], ['https://127.0.0.1/r', /private or local network/], ['not a url', /not a complete web address/]]) {
      assert.throws(() => cms.setFormUrl(slug, { field: 'requestUrl', url: u }), e => e.status === 400 && re.test(e.message) && !DEV_WORDS.test(e.message), u);
    }
    assert.throws(() => cms.setFormUrl(slug, { field: 'bookingUrl', url: 'https://book.meridian.mn/' }), e => e.status === 404);
    const r = cms.setFormUrl(slug, { field: 'requestUrl', url: 'https://tsag.meridian.mn/request' }, { by: 'owner' });
    assert.equal(r.forms, 1);
    assert.equal(cms.siteSettings(slug).requestUrl, 'https://tsag.meridian.mn/request');
    assert.ok(!ownerProblems(cms.assembleSpec(slug)).some(p => p.kind === 'formUrl'));
  });
});

test('a locale published in English for now reappears in the switcher once it is translated', () => {
  const spec = { locales: [{ code: 'en' }, { code: 'mn' }], englishForNow: { mn: { by: 'owner', at: 1 } }, pages: [{ id: 'home', title: { en: 'Home', mn: { text: 'Home', needsTranslation: true, from: 'en' } } }] };
  assert.deepEqual([...hiddenLocalesOf(spec)], ['mn']);
  spec.pages[0].title.mn = 'Нүүр';
  assert.deepEqual([...hiddenLocalesOf(spec)], []);
  spec.uiNeedsTranslation = ['mn'];
  assert.deepEqual([...hiddenLocalesOf(spec)], ['mn'], 'an English interface keeps it hidden');
  assert.deepEqual([...hiddenLocalesOf({ ...spec, englishForNow: { mn: {}, en: {} }, uiNeedsTranslation: ['mn', 'en'] })], [], 'never every locale');
});

test('the Site CMS panel: an emergency field in the brief wizard, a button on every review line, the new controls', () => {
  const src = readFileSync(new URL('../client/src/panels/SiteCms.jsx', import.meta.url), 'utf8');
  assert.match(src, /emergencyNumber/, 'the brief wizard sends emergencyNumber');
  assert.match(src, /Emergency number/);
  for (const route of ['settings/emergency', 'settings/form-url', 'settings/english-for-now', 'review/claim', '/text', 'translations/']) assert.ok(src.includes(route), route);
  assert.match(src, /r\.action/, 'review lines render their action');
  assert.ok(existsSync(new URL('../server/site-cms/translations.js', import.meta.url)));
});

// ── review: "uncertain" is data in the emergency table, and an uncertain number waits for the owner ──────────────────
test('an emergency number from an uncertain table entry blocks publishing until the owner confirms it in the CMS', async () => {
  const en = await import('../server/media/emergency-numbers.js');
  assert.equal(typeof en.emergencyConfidence, 'function');
  assert.equal(en.emergencyConfidence('MN'), 'uncertain');
  assert.equal(en.emergencyConfidence('DE'), 'confirmed');
  for (const c of Object.keys(en.EMERGENCY_NUMBERS)) assert.ok(['confirmed', 'uncertain'].includes(en.emergencyConfidence(c)), c);
  const chk = checkEmergencyNumber('103', ['MN']);
  assert.deepEqual(chk.uncertain, ['MN']);
  assert.equal(chk.blocked, true);
  assert.equal(checkEmergencyNumber('103', ['MN'], { override: true }).blocked, false);
  const slug = 'r21-unc-' + Date.now();
  await cms.createSiteFromBrief(slug, clone(BRIEFS.mongolia), { by: 'owner', useModel: false });
  const msg = "We're not certain of the emergency number for Mongolia (103). Please confirm it or enter the correct one.";
  const p = ownerProblems(cms.assembleSpec(slug)).filter(x => x.kind === 'emergency');
  assert.deepEqual(p.map(x => x.message), [msg]);
  const line = cms.getSite(slug).review.find(r => r.kind === 'emergency');
  assert.ok(line && line.canConfirm && line.action.type === 'emergency');
  // changing the number without confirming leaves it waiting; confirming records the owner's word and lifts it
  assert.equal((await cms.setEmergencyNumber(slug, { number: '103' }, { by: 'owner' })).emergency.blocked, true);
  assert.equal((await cms.setEmergencyNumber(slug, { number: '103', confirm: true }, { by: 'owner' })).emergency.blocked, false);
  assert.ok(cms.getSite(slug).confirmations.some(c => c.path === 'emergency' && /103 confirmed/.test(c.field) && c.by === 'owner'));
  assert.ok(!ownerProblems(cms.assembleSpec(slug)).some(x => x.kind === 'emergency'));
});
