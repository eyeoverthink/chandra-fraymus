// Round-18 review fixes (review of 6eab0bd..c88ea49, evidence F:/Claude-Work/sites-r18-fix/review/). No network, no model.
//   1. the emergency check never skips: a clinic country written as a name ("Philippines", "Pilipinas") or ISO alpha-3
//      ("PHL") is normalised to ISO-2 and checked; a country that cannot be resolved blocks publishing (owner override
//      allowed);
//   2. a non-English default locale with no starter copy (el, cs) lists its untranslated starter keys like any other
//      locale, and machineTranslationLater waives it the same way;
//   3. publishing from the CMS re-runs the emergency check on the current clinics (a clinic added later in another
//      country), and a raw imported spec cannot carry its own emergency override or machineTranslationLater flag;
//   4. a visitor's postcode is read against the table country's full format when the network spans countries (Lima
//      "15074" is not a Brazilian CEP);
//   5. the language switcher names a language without a bundled name by its endonym (Čeština, not cs).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { buildSite, publishProblems } from '../server/media/site-builder.js';
import { briefToSpec } from '../server/media/site-spec.js';
import * as EMERGENCY from '../server/media/emergency-numbers.js';
import { assembleSpec, createSiteFromBrief, getSite, importSite, saveItem } from '../server/site-cms/index.js';

process.env.CHANDRA_SITE_MODEL = 'off';
const countryCode = EMERGENCY.countryCode || (() => undefined);
const ROOT = mkdtempSync(join(process.env.CHANDRA_DATA_DIR || os.tmpdir(), 'site-r18-review-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const clone = x => JSON.parse(JSON.stringify(x));
const pagesIn = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? pagesIn(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : []));
const confirmAll = spec => { const s = clone(spec); const v = x => { if (Array.isArray(x)) return x.forEach(v); if (!x || typeof x !== 'object') return; delete x.placeholder; Object.values(x).forEach(v); }; v(s); return s; };
const EMERG = /\(brief emergencyNumber\)|emergency number cannot be checked/;
const addr = (street, city, postalCode, country, region) => ({ street, city, postalCode, country, ...(region ? { region } : {}) });
const MANILA = { vertical: 'clinic', brand: { name: 'Meridian Klinika' }, locales: ['en'], requestUrl: 'https://appointment.meridian-ph.example/', emergencyNumber: '117', contact: { phone: '+63 2 8000 0000', address: addr('Ayala Avenue 6750', 'Makati', '1226', 'PH', 'Metro Manila') }, clinics: [{ id: 'makati', name: 'Makati', street: 'Ayala Avenue 6750', city: 'Makati', postalCode: '1226', country: 'PH', services: ['family'] }, { id: 'qc', name: 'Quezon City', street: 'Tomas Morato Avenue 80', city: 'Quezon City', postalCode: '1103', country: 'PH', services: ['family'] }] };
const withCountry = (b, cc) => { const x = clone(b); x.contact.address.country = cc; x.clinics.forEach(c => { c.country = cc; }); if (cc == null) { delete x.contact.address.country; x.clinics.forEach(c => delete c.country); } return x; };
let n = 0;
const spec = async brief => (await briefToSpec(clone(brief), { imageDir: join(ROOT, `img-${n++}`) })).spec;

// ── 1. emergency check never skipped ───────────────────────────────────────────────────────────────────────────────
test('countryCode: ISO-2, ISO alpha-3, English and local names, any case and spacing', () => {
  for (const x of ['PH', ' ph ', 'PHL', 'phl', 'Philippines', 'the Philippines', 'Pilipinas', 'Filipinas']) assert.equal(countryCode(x), 'PH', x);
  assert.equal(countryCode('Deutschland'), 'DE'); assert.equal(countryCode('DEU'), 'DE'); assert.equal(countryCode('Türkiye'), 'TR'); assert.equal(countryCode('Turkey'), 'TR');
  assert.equal(countryCode('United Kingdom'), 'GB'); assert.equal(countryCode('UK'), 'GB'); assert.equal(countryCode('Україна'), 'UA'); assert.equal(countryCode('საქართველო'), 'GE');
  assert.equal(countryCode('Atlantis'), null); assert.equal(countryCode(''), null); assert.equal(countryCode(null), null);
});

for (const cc of ['Philippines', 'PHL', ' ph ', 'Pilipinas']) {
  test(`emergencyNumber 117 with clinic country ${JSON.stringify(cc)}: checked against PH (911) and refused`, async () => {
    const s = await spec(withCountry(MANILA, cc));
    assert.equal(s.emergency?.mismatch, true, JSON.stringify(s.emergency));
    const p = publishProblems(confirmAll(s)).find(x => EMERG.test(x));
    assert.ok(p && /117/.test(p) && /911/.test(p), String(p));
    // with the right number there is no emergency problem
    const ok = await spec({ ...withCountry(MANILA, cc), emergencyNumber: '911' });
    assert.ok(!publishProblems(confirmAll(ok)).some(x => EMERG.test(x)), publishProblems(confirmAll(ok)).join('\n'));
  });
}

test('a country that cannot be resolved (missing, or "Atlantis") blocks publishing with a clear reason; the owner override clears it', async () => {
  for (const cc of [null, 'Atlantis']) {
    const s = await spec(withCountry(MANILA, cc));
    const p = publishProblems(confirmAll(s)).find(x => EMERG.test(x));
    assert.ok(p, `${cc}: ${publishProblems(confirmAll(s)).join('\n')}`);
    assert.match(p, /country/i);
    assert.match(p, /emergencyNumberOverride/);
    const ov = await spec({ ...withCountry(MANILA, cc), emergencyNumberOverride: true });
    assert.ok(!publishProblems(confirmAll(ov)).some(x => EMERG.test(x)), `${cc} override: ${publishProblems(confirmAll(ov)).join('\n')}`);
  }
});

// ── 2. non-English default locale ──────────────────────────────────────────────────────────────────────────────────
const NAFPLIO = { vertical: 'hotel', brand: { name: 'Thalassa Houses' }, bookingUrl: 'https://book.thalassa.example/', contact: { phone: '+30 210 000 0000', email: 'stay@thalassa.example', address: addr('Dionysiou Areopagitou 20', 'Athens', '11742', 'GR') } };
test('el / cs site with no English: the preview builds, and publish lists each locale\'s untranslated starter keys', async () => {
  const s = await spec({ ...NAFPLIO, locales: ['el', 'cs'] });
  const b = await buildSite(clone(s), { outDir: join(ROOT, 'elcs', 'site'), baseDir: join(ROOT, `img-${n - 1}`) });
  assert.ok(b.pages.length >= 4);
  assert.match(readFileSync(join(ROOT, 'elcs', 'site', 'el', 'index.html'), 'utf8'), /<span lang="en" dir="ltr">[^<\[]/, 'English starter text is marked (lang="en", round 21: no "[EN]"), never silent');
  const probs = publishProblems(s);
  for (const l of ['el', 'cs']) {
    const p = probs.find(x => x.startsWith(`locale "${l}": `) && /untranslated starter string/.test(x));
    assert.ok(p, `${l}: ${probs.join('\n')}`);
    assert.ok(p.includes('h.roomsTitle') || p.includes('o.introText'), p.slice(0, 300));
    assert.ok(!p.includes('…'), 'no key list cut off');
  }
  const later = await spec({ ...NAFPLIO, locales: ['el', 'cs'], machineTranslationLater: true });
  assert.ok(!publishProblems(later).some(x => /untranslated starter string/.test(x)), publishProblems(later).join('\n'));
});

// ── 3. CMS: checks re-run on the current spec; raw specs cannot bring their own flags ───────────────────────────
test('CMS: a clinic added later in another country re-runs the emergency check at publish', async () => {
  const slug = 'r18-review-manila';
  await createSiteFromBrief(slug, { ...clone(MANILA), emergencyNumber: '911' }, { by: 'test' });
  assert.ok(!publishProblems(assembleSpec(slug)).some(x => EMERG.test(x)));
  const tokyo = { ...clone(getSite(slug).collections.clinics[0].data), id: 'tokyo', name: 'Meridian Klinika Tokyo', address: { street: '1-1 Marunouchi', city: 'Tokyo', postalCode: '100-0005', country: 'JP' } };
  saveItem(slug, 'clinics', 'tokyo', tokyo, { by: 'staff:test' });
  const p = publishProblems(assembleSpec(slug)).find(x => EMERG.test(x));
  assert.ok(p && /911/.test(p) && /JP/.test(p) && /119/.test(p), String(p));
});

test('CMS: a raw imported spec cannot carry its own emergency override or machineTranslationLater', async () => {
  const s = await spec({ ...withCountry(MANILA, 'PH'), locales: ['el', 'en'] });
  const raw = { ...clone(s), emergency: { given: '117', override: true, mismatch: false }, machineTranslationLater: true };
  importSite('r18-review-raw', raw, { by: 'test' });
  const a = assembleSpec('r18-review-raw');
  assert.equal(a.machineTranslationLater, undefined);
  assert.ok(!a.emergency || a.emergency.override !== true, JSON.stringify(a.emergency));
  assert.ok(publishProblems(a).some(x => /untranslated starter string/.test(x)), 'el starter strings still block');
  // the brief path keeps the owner's flags
  await createSiteFromBrief('r18-review-brief', { ...withCountry(MANILA, 'PH'), locales: ['el', 'en'], emergencyNumberOverride: true, machineTranslationLater: true }, { by: 'test' });
  const fromBrief = assembleSpec('r18-review-brief');
  assert.equal(fromBrief.machineTranslationLater, true);
  assert.equal(fromBrief.emergency?.override, true);
  assert.ok(!publishProblems(fromBrief).some(x => EMERG.test(x) || /untranslated starter string/.test(x)), publishProblems(fromBrief).join('\n'));
});

// ── 4. visitor postcodes in a cross-border network ──────────────────────────────────────────────────────────────
const ANDES = { vertical: 'clinic', brand: { name: 'Clinica Andina' }, locales: ['pt-BR', 'es-PE', 'en'], requestUrl: 'https://agenda.andina.example/', emergencyNumber: '192 (Brasil) / 106 (Peru)', contact: { phone: '+55 11 0000 0000', address: addr('Avenida Paulista 1000', 'Sao Paulo', '01310-100', 'BR') }, clinics: [{ id: 'paulista', name: 'Paulista', street: 'Avenida Paulista 1000', city: 'Sao Paulo', postalCode: '01310-100', country: 'BR', services: ['family'] }, { id: 'copacabana', name: 'Copacabana', street: 'Avenida Atlantica 1702', city: 'Rio de Janeiro', postalCode: '22021-001', country: 'BR', services: ['family'] }, { id: 'miraflores', name: 'Miraflores', street: 'Avenida Larco 300', city: 'Lima', postalCode: '15074', country: 'PE', services: ['family'] }], nearby: true };
test('BR + PE network: the Brazilian table reads only full CEPs, so Lima "15074" is unknown, not a São Paulo distance', async () => {
  const s = await spec(ANDES);
  const out = join(ROOT, 'andes', 'site');
  await buildSite(clone(s), { outDir: out, baseDir: join(ROOT, `img-${n - 1}`) });
  const html = pagesIn(join(out, 'pt-br')).map(f => readFileSync(f, 'utf8')).find(h => /<form[^>]*data-finder-near/.test(h));
  const pat = html.match(/<form[^>]*data-finder-near[^>]*data-pat="([^"]+)"/)[1].replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const re = new RegExp(pat);
  assert.equal(re.test('15074'), false, `${pat} must not accept a 5-digit code`);
  assert.equal(re.test('22040-002'), true); assert.equal(re.test('01310200'), true);
  assert.ok(!/data-lat/.test(html.match(/<li class="clinic" id="clinic-miraflores"[^>]*>/)[0]));
  // an all-Brazilian network keeps accepting the 5-digit CEP prefix
  const br = await spec({ ...clone(ANDES), clinics: ANDES.clinics.slice(0, 2) });
  const out2 = join(ROOT, 'andes-br', 'site');
  await buildSite(clone(br), { outDir: out2, baseDir: join(ROOT, `img-${n - 1}`) });
  const h2 = pagesIn(join(out2, 'pt-br')).map(f => readFileSync(f, 'utf8')).find(h => /<form[^>]*data-finder-near/.test(h));
  assert.equal(new RegExp(h2.match(/data-pat="([^"]+)"/)[1]).test('01310'), true);
});

// ── 5. endonyms in the language switcher ────────────────────────────────────────────────────────────────────────
test('the language switcher names Czech "Čeština", never the bare code', async () => {
  const s = await spec({ ...NAFPLIO, locales: ['en', 'cs'] });
  const out = join(ROOT, 'encs', 'site');
  await buildSite(clone(s), { outDir: out, baseDir: join(ROOT, `img-${n - 1}`) });
  const nav = readFileSync(join(out, 'en', 'index.html'), 'utf8').match(/<nav class="langs"[\s\S]*?<\/nav>/)[0];
  assert.match(nav, /Čeština/);
  assert.ok(!/<span class="sr"> cs<\/span>/.test(nav), nav);
});
