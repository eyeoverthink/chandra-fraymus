#!/usr/bin/env node
// Site brief matrix: 22 short, varied briefs (5 verticals × 4, plus the round-5 alpine group and Houston clinics: different locales, cities in different countries,
// missing optional facts, brand names with accents and punctuation) → briefToSpec → buildSite → runQualityGate,
// offline (no model), in a scratch data folder. Reports the first-try pass rate, the gate minimums and every failure
// message. A brief passes when the spec, the preview build and the gate all pass; placeholder facts and untranslated
// strings are expected (they block publishing, not previewing) and are counted, not failed.
//
//   node scripts/site-matrix.mjs --out <folder> [--only <name,…>] [--lh-all]
//
// Lighthouse runs on each site's home page (--lh-all: every page); axe, the no-JS check and the header/footer layout
// check (1440/1024/390) run on every page.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = resolve(arg('--out', 'site-matrix-out'));
const ONLY = arg('--only', '') ? new Set(arg('--only').split(',')) : null;
const LH_ALL = process.argv.includes('--lh-all');
mkdirSync(OUT, { recursive: true });
const DATA = join(OUT, 'data'); rmSync(DATA, { recursive: true, force: true }); mkdirSync(DATA, { recursive: true });
process.env.CHANDRA_DATA_DIR = DATA; process.env.CHANDRA_NO_LOOPS = '1';
const { briefToSpec } = await import('../server/media/site-spec.js');
const { buildSite, runQualityGate } = await import('../server/media/site-builder.js');

const addr = (street, city, postalCode, country, region) => ({ street, city, postalCode, country, ...(region ? { region } : {}) });
export const BRIEFS = {
  // hospitality
  'aurelia-group': { vertical: 'hotel', brand: { name: 'Aurelia Hotels', tagline: 'Three houses on the Mediterranean, kept like homes.' }, locales: ['en', 'fr', 'es'], currency: 'EUR', bookingUrl: 'https://book.aurelia.example/availability', contact: { phone: '+33 4 93 00 00 00', email: 'stay@aurelia.example', address: addr('12 Promenade du Soleil', 'Nice', '06000', 'FR') }, properties: [{ id: 'nice', name: 'Aurelia Nice', city: 'Nice', country: 'FR' }, { id: 'amalfi', name: 'Aurelia Amalfi', city: 'Amalfi', country: 'IT' }, { id: 'deia', name: 'Aurelia Deià', city: 'Deià', country: 'ES' }] },
  'ecrins-chamonix': { vertical: 'hospitality', brand: { name: 'Hôtel Les Écrins & Spa' }, locales: ['fr', 'en'], bookingUrl: 'https://resa.ecrins.example/', contact: { email: 'bonjour@ecrins.example', address: addr('7 rue du Lac', 'Chamonix-Mont-Blanc', '74400', 'FR') } },
  'ryokan-kyoto': { vertical: 'hotel', brand: { name: 'Ryokan Ōkami — 大神' }, locales: ['en', 'ja'], currency: 'JPY', bookingUrl: 'https://book.okami.example/', contact: { phone: '+81 75 000 0000', address: addr('12 Gionmachi', 'Kyoto', '605-0073', 'JP') } },
  // round 5: an alpine group (the art must show mountains, not the sea) and a Houston clinic group (one urban, one suburban)
  'valsorda-alpine': { vertical: 'hotel', brand: { name: 'Valsorda Alpine Houses', tagline: 'Three mountain houses, one quiet standard.' }, locales: ['en', 'it', 'de'], currency: 'CHF', bookingUrl: 'https://book.valsorda.example/', contact: { phone: '+41 27 000 00 00', email: 'stay@valsorda.example', address: addr('Bahnhofstrasse 4', 'Zermatt', '3920', 'CH') }, properties: [{ id: 'zermatt', name: 'Valsorda Zermatt', city: 'Zermatt', country: 'CH' }, { id: 'cortina', name: 'Valsorda Cortina', city: "Cortina d'Ampezzo", country: 'IT' }, { id: 'lech', name: 'Valsorda Lech', city: 'Lech am Arlberg', country: 'AT' }], rooms: [{ type: 'alpine', price: { from: 420 }, sleeps: 2, sizeM2: 32 }] },
  'bayou-family-houston': { vertical: 'healthcare', brand: { name: 'Bayou Family Clinics' }, locales: ['en', 'es', 'vi'], requestUrl: 'https://intake.bayou.example/request', contact: { phone: '+1 713 555 0123', address: addr('1200 Travis St', 'Houston', '77002', 'US', 'TX') }, clinics: [{ id: 'midtown', name: 'Midtown', street: '1200 Travis St', city: 'Houston', region: 'TX', postalCode: '77002', services: ['family', 'lab'] }, { id: 'alief', name: 'Alief', street: '11000 Bellaire Blvd', city: 'Houston', region: 'TX', postalCode: '77072', services: ['pediatrics'], hours: 'saturday' }, { id: 'pasadena', name: 'Pasadena', street: '300 Southmore Ave', city: 'Pasadena', region: 'TX', postalCode: '77502' }], providers: [{ name: 'Dr. Minh Tran', credentials: 'MD', specialty: 'family', languages: ['en', 'vi'], clinic: 'alief' }, { name: 'Rosa Delgado', credentials: 'PA-C', languages: ['en', 'es'], clinic: 'midtown' }], nearby: true },
  'casa-doro': { vertical: 'hotel', brand: { name: "Casa d'Oro" }, locales: ['it', 'en'], bookingUrl: 'https://prenota.casadoro.example/', contact: { address: addr("Via de' Tornabuoni 3", 'Firenze', '50123', 'IT', 'FI') }, rooms: [{ type: 'classic', price: { from: 180 }, sleeps: 2, sizeM2: 20 }, { type: 'city', price: { from: 320 } }] },
  // clinic
  'meridian-portland': { vertical: 'healthcare', brand: { name: 'Meridian Health' }, locales: ['en', 'es'], requestUrl: 'https://intake.meridian.example/request', contact: { phone: '+1 503 555 0140', address: addr('400 SW Main St', 'Portland', '97204', 'US', 'OR') }, clinics: [{ id: 'downtown', name: 'Downtown', street: '400 SW Main St', city: 'Portland', region: 'OR', postalCode: '97204', services: ['family', 'lab'] }, { id: 'gresham', name: 'Gresham', street: '25 NE Division St', city: 'Gresham', region: 'OR', postalCode: '97030', services: ['pediatrics'] }, { id: 'beaverton', name: 'Beaverton', street: '9 SW Canyon Rd', city: 'Beaverton', region: 'OR', postalCode: '97005' }], providers: [{ name: 'Dr. Ana Ruiz', credentials: 'MD', specialty: 'family', languages: ['en', 'es'], clinic: 'downtown' }, { name: 'Lee Park', credentials: 'FNP', languages: ['en', 'ko'], clinic: 'beaverton' }] },
  'sun-valley-phoenix': { vertical: 'clinic', brand: { name: 'Sun Valley Care' }, locales: ['en', 'es'], requestUrl: 'https://intake.sunvalley.example/r', contact: { phone: '+1 602 555 0100', address: addr('1 Main St', 'Phoenix', '85004', 'US', 'AZ') }, clinics: [{ id: 'central', name: 'Central', street: '1 Main St', city: 'Phoenix', region: 'AZ', postalCode: '85004', services: ['family'], hours: 'extended' }, { id: 'east', name: 'East', street: '9 E Rd', city: 'Mesa', region: 'AZ', postalCode: '85201', services: ['pediatrics'], hours: 'saturday' }] },
  'sao-jose-lisboa': { vertical: 'clinic', brand: { name: 'Clínica São José' }, locales: ['pt', 'en'], emergencyNumber: '112', requestUrl: 'https://marcacoes.saojose.example/pedido', contact: { phone: '+351 21 000 0000', address: addr('Rua Augusta 100', 'Lisboa', '1100-053', 'PT') }, clinics: [{ id: 'baixa', name: 'Baixa', street: 'Rua Augusta 100', city: 'Lisboa', postalCode: '1100-053', country: 'PT' }] },
  'aerztehaus-berlin': { vertical: 'clinic', brand: { name: 'Ärztehaus Müller-Lüdenscheidt' }, locales: ['de', 'en'], emergencyNumber: '112', requestUrl: 'https://termine.mueller.example/anfrage', contact: { address: addr('Torstraße 12', 'Berlin', '10119', 'DE') } },
  // restaurant
  'marrow-london': { vertical: 'restaurant', brand: { name: 'Marrow' }, locales: ['en'], reservationsUrl: 'https://tables.marrow.example/book', contact: { phone: '+44 20 7946 0000', address: addr('1 Exmouth Market', 'London', 'EC1R 4QL', 'GB') } },
  'chez-lami-jean': { vertical: 'restaurant', brand: { name: "Chez L'Ami Jean" }, locales: ['fr', 'en'], contact: { phone: '+33 1 47 05 86 89', address: addr('27 rue Malar', 'Paris', '75007', 'FR') } },
  'taqueria-guero': { vertical: 'food', brand: { name: 'Taquería El Güero!' }, locales: ['es', 'en'], contact: { address: addr('Calle Durango 200', 'Ciudad de México', '06700', 'MX') } },
  'goldene-gans': { vertical: 'restaurant', brand: { name: 'Zur Goldenen Gans' }, locales: ['de', 'en'], contact: { address: addr('Torstraße 1', 'Berlin', '10119', 'DE') } },
  // professional
  'ledger-lane': { vertical: 'professional', brand: { name: 'Ledger & Lane' }, locales: ['en', 'es'], contact: { email: 'hello@ledger.example', address: addr('1 High Street', 'Bath', 'BA1 1AA', 'GB') } },
  'obrien-son': { vertical: 'law', brand: { name: "O'Brien + Søn Advokater" }, locales: ['en', 'da'], contact: { phone: '+45 33 00 00 00', address: addr('Bredgade 30', 'København', '1260', 'DK') }, services: [{ title: 'Employment law', text: 'Contracts, dismissals and disputes.' }] },
  'dupre-leveque': { vertical: 'consulting', brand: { name: 'Cabinet Dupré-Lévêque' }, locales: ['fr'], contact: { email: 'contact@dupre.example', address: addr('5 place Bellecour', 'Lyon', '69002', 'FR') } },
  'nakamura-kk': { vertical: 'professional', brand: { name: 'Nakamura & Partners K.K.' }, locales: ['en'] },
  // retail
  'common-goods': { vertical: 'retail', brand: { name: 'Common Goods' }, locales: ['en'], currency: 'GBP', contact: { address: addr('4 Walcot Street', 'Bath', 'BA1 5BG', 'GB') } },
  'fabrica-7': { vertical: 'shop', brand: { name: 'Fábrica №7' }, locales: ['es', 'en'], currency: 'EUR', contact: { address: addr('Calle de Fuencarral 7', 'Madrid', '28004', 'ES') }, products: [{ title: 'Botijo', text: 'Barro de Talavera.', price: 34 }] },
  'atelier-the': { vertical: 'store', brand: { name: "L'Atelier du Thé" }, locales: ['fr', 'en'], currency: 'CAD', contact: { phone: '+1 514 555 0199', address: addr('300 rue Saint-Paul O', 'Montréal', 'H2Y 2A3', 'CA', 'QC') } },
  'hardig-co': { vertical: 'retail', brand: { name: 'Härdig & Co.' }, locales: ['sv', 'en'], currency: 'SEK', contact: { address: addr('Götgatan 9', 'Stockholm', '116 46', 'SE') } },
};

const results = [];
for (const [name, brief] of Object.entries(BRIEFS)) {
  if (ONLY && !ONLY.has(name)) continue;
  const dir = join(OUT, name); rmSync(dir, { recursive: true, force: true });
  const r = { name, vertical: brief.vertical, locales: brief.locales, stage: 'spec', ok: false, failures: [] };
  const t0 = Date.now();
  try {
    const { spec, report } = await briefToSpec(brief, { imageDir: join(dir, 'img') });
    r.spec = { pages: report.pages.length, placeholders: report.placeholders.count, needsTranslation: report.needsTranslation, uiNeedsTranslation: report.uiNeedsTranslation };
    r.stage = 'build';
    const build = await buildSite(spec, { outDir: join(dir, 'site'), baseDir: join(dir, 'img') });
    r.build = { pages: build.pages.length, warnings: build.warnings, publishable: build.publishable, repeatedImages: build.repeatedImages.length };
    r.stage = 'gate';
    const gate = await runQualityGate(join(dir, 'site'), LH_ALL ? {} : { lighthousePages: [`/${build.locales[0]}/`] });
    r.gate = { ok: gate.ok, axe: gate.axe.violations, axeSeriousCritical: gate.axe.serious + gate.axe.critical, layoutOverlaps: gate.layout.overlaps, hiddenAtLoad: gate.hiddenAtLoad?.count ?? null, lhMin: gate.lighthouse.min, failures: gate.failures };
    r.failures.push(...gate.failures);
    r.ok = gate.ok; r.stage = 'done';
  } catch (e) { r.failures.push(...(e.problems || [e.message])); }
  r.ms = Date.now() - t0;
  results.push(r);
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${name} (${r.stage}, ${Math.round(r.ms / 1000)} s)${r.failures.length ? '\n  ' + r.failures.slice(0, 6).join('\n  ') : ''}`);
}
const passed = results.filter(r => r.ok).length;
const gated = results.filter(r => r.gate);
const min = k => Math.min(...gated.map(r => r.gate.lhMin[k]));
const summary = {
  at: new Date().toISOString(), briefs: results.length, passedFirstTry: passed, passRate: `${passed}/${results.length}`,
  gateMinimums: gated.length ? { lighthouse: Object.fromEntries(Object.keys(gated[0].gate.lhMin).map(k => [k, min(k)])), axeViolationsMax: Math.max(...gated.map(r => r.gate.axe)), axeSeriousCriticalTotal: gated.reduce((n, r) => n + r.gate.axeSeriousCritical, 0), layoutOverlapsTotal: gated.reduce((n, r) => n + r.gate.layoutOverlaps, 0), hiddenAtLoadTotal: gated.reduce((n, r) => n + (r.gate.hiddenAtLoad || 0), 0), repeatedImagesTotal: results.reduce((n, r) => n + (r.build?.repeatedImages || 0), 0) } : null,
  placeholdersTotal: results.reduce((n, r) => n + (r.spec?.placeholders || 0), 0), needsTranslationTotal: results.reduce((n, r) => n + (r.spec?.needsTranslation || 0), 0),
  failures: results.filter(r => !r.ok).map(r => ({ name: r.name, stage: r.stage, failures: r.failures })),
  results,
};
writeFileSync(join(OUT, 'matrix.json'), JSON.stringify(summary, null, 1));
console.log(`\n${summary.passRate} passed first try; gate minimums ${JSON.stringify(summary.gateMinimums)}`);
process.exit(passed === results.length ? 0 : 1);
