#!/usr/bin/env node
// Site brief matrix: 44 short, varied briefs (5 verticals × 4, the round-5 alpine group and Houston clinics, the six round-6 audit briefs, a
// 40-character brand, the seven round-7 and the eight round-8 audit briefs; briefs live in site-matrix-briefs.mjs: different locales, cities in different countries,
// missing optional facts, brand names with accents and punctuation) → briefToSpec → buildSite → runQualityGate,
// offline (no model), in a scratch data folder. Reports the first-try pass rate, the gate minimums and every failure
// message. A brief passes when the spec, the preview build and the gate all pass; placeholder facts and untranslated
// strings are expected (they block publishing, not previewing) and are counted, not failed.
//
//   node scripts/site-matrix.mjs --out <folder> [--only <name,…>] [--lh-all]
//
// Lighthouse runs on each site's home page (--lh-all: every page); axe, the no-JS check and the header/footer layout
// check (1440/1024/390, including "desktop navigation on screen" at 1440/1024) run on every page. Round-6 briefs also run
// the R6 regression checks in CHECKS below (art setting, copy, room type, distance sort in a browser, RTL and lang).
// No model is used (CHANDRA_SITE_MODEL=off) unless --model is given.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = resolve(arg('--out', 'site-matrix-out'));
const ONLY = arg('--only', '') ? new Set(arg('--only').split(',')) : null;
const LH_ALL = process.argv.includes('--lh-all');
if (!process.argv.includes('--model')) process.env.CHANDRA_SITE_MODEL = 'off';
mkdirSync(OUT, { recursive: true });
const DATA = join(OUT, 'data'); rmSync(DATA, { recursive: true, force: true }); mkdirSync(DATA, { recursive: true });
process.env.CHANDRA_DATA_DIR = DATA; process.env.CHANDRA_NO_LOOPS = '1';
const { briefToSpec } = await import('../server/media/site-spec.js');
const { buildSite, runQualityGate, serveStatic } = await import('../server/media/site-builder.js');
const { artSvg } = await import('../server/media/site-art.js');
const { readFileSync, existsSync, readdirSync } = await import('node:fs');

import { BRIEFS } from './site-matrix-briefs.mjs';
export { BRIEFS };

// ── round-6 regression checks (each returns a list of failure messages) ─────────────────────────────────────────────
const html = (site, p) => (existsSync(join(site, p)) ? readFileSync(join(site, p), 'utf8') : '');
const pagesOf = (site, build) => build.pages.map(p => join(p.path || '', 'index.html')).map(p => html(site, p));
const artsOf = spec => { const a = []; JSON.stringify(spec, (k, v) => { if (k === 'art') a.push(v); return v; }); return a; };
const heroArt = spec => spec.pages[0].sections[0].image?.art || '';
const noDistanceWarning = build => (build.warnings.some(w => /sort by distance is off/.test(w)) ? ['distance sort is off: ' + build.warnings.find(w => /sort by distance/.test(w))] : []);
const footerProblems = pages => pages.some(h => /<footer[\s\S]*<h2>[^<]*<\/h2><ul><\/ul>/.test(h)) ? ['a footer heading sits over an empty list'] : [];
const noSaguaro = spec => artsOf(spec).filter(a => /^(medina|aegean|canal|texture):/.test(a)).map(a => { const [setting, subject, seed] = a.split(':'); return /saguaro/.test(artSvg({ setting, subject, seed: Number(seed) })) ? `saguaro in ${a}` : null; }).filter(Boolean);
// round 7 helpers: the emergency number in every page's footer (and never the wrong one), interface strings left in
// English, and the finder page of a locale (its slug may be translated)
const emergency = (site, build, want) => { const other = want === '911' ? /\b112\b/ : /\b911\b/; const feet = pagesOf(site, build).filter(h => h.includes('<footer')).map(h => h.slice(h.indexOf('<footer'))); return [...(feet.every(f => new RegExp(`\\b${want}\\b`).test(f)) ? [] : [`a footer without ${want}`]), ...(pagesOf(site, build).some(h => other.test(h)) ? [`${other.source} on a page`] : [])]; };
const uiLeft = build => (build.translations?.uiNeedsTranslation?.length ? [`interface strings still English: ${build.translations.uiNeedsTranslation.join(', ')}`] : []);
// round 11: English left in a locale's interface (the home page's header, footer and forms): an unmarked English span or an [EN] run;
// the brief's own English tagline and room types are the brief's copy and do not count
const chromeEnglish = (site, loc, name) => {
  const h = html(site, `${loc}/index.html`).replace(/<script[\s\S]*?<\/script>/g, ''), brief = BRIEFS[name] || {};
  let part = [...(h.match(/<header[\s\S]*?<\/header>/) || []), ...(h.match(/<footer[\s\S]*?<\/footer>/) || []), ...(h.match(/<form[\s\S]*?<\/form>/g) || [])].join('');
  for (const t of [brief.brand?.tagline, ...(brief.rooms || []).map(r => r.type && r.type[0].toUpperCase() + r.type.slice(1))].filter(Boolean)) part = part.split(`[EN] ${t}`).join('').split(t).join('');
  return /<span lang="en" dir="ltr">[^<]+<\/span>/.test(part) || /\[EN\]/.test(part) ? [`English interface text on /${loc}/`] : [];
};
const finderPath = (site, loc) => { const dir = join(site, loc); const d = readdirSync(dir).find(x => html(site, join(loc, x, 'index.html')).includes('data-finder-near')); return `/${loc}/${d}/`; };
async function zipOrder(site, path, zip) {
  const puppeteer = (await import('puppeteer')).default;
  const { chromiumSandboxArgs } = await import('../server/browser/sandbox-flags.js');
  const srv = await serveStatic(site); const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  try {
    const tab = await browser.newPage(); await tab.goto(srv.origin + path, { waitUntil: 'load' });
    await tab.type('[data-finder-near] input', zip); await tab.click('[data-finder-near] button');
    await tab.waitForFunction(() => /\S/.test(document.querySelector('[data-finder-status]').textContent), { timeout: 5000 });
    return await tab.evaluate(() => [...document.querySelectorAll('.clinics [data-clinic]')].map(li => li.id));
  } finally { await browser.close(); await srv.close(); }
}
// round 8 helpers: a regional tag in <html lang> and in every hreflang, and a phone number laid out left to right on
// an RTL page (each glyph of the footer's tel: link further right than the one before it, in DOM order)
const langTag = (site, dir, tag) => { const h = html(site, `${dir}/index.html`); return [...(h.includes(`<html lang="${tag}"`) ? [] : [`${dir} page is not <html lang="${tag}">`]), ...(h.includes(`hreflang="${tag}"`) ? [] : [`no hreflang="${tag}"`]), ...(/hreflang="[a-z]{2}-[a-z]{2}"/.test(h) ? ['a lower-case regional hreflang'] : [])]; };
async function phoneReadsLtr(site, path) {
  const puppeteer = (await import('puppeteer')).default;
  const { chromiumSandboxArgs } = await import('../server/browser/sandbox-flags.js');
  const srv = await serveStatic(site); const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  try {
    const tab = await browser.newPage(); await tab.setViewport({ width: 1440, height: 900 }); await tab.goto(srv.origin + path, { waitUntil: 'load' });
    const r = await tab.evaluate(() => {
      const a = document.querySelector('footer a[href^="tel:"]'); if (!a) return { error: 'no tel link in the footer' };
      const node = document.createTreeWalker(a, NodeFilter.SHOW_TEXT).nextNode(); const text = node.textContent; const xs = [];
      for (let i = 0; i < text.length; i++) { if (text[i] === ' ') continue; const rg = document.createRange(); rg.setStart(node, i); rg.setEnd(node, i + 1); xs.push(rg.getBoundingClientRect().left); }
      return { text, direction: getComputedStyle(node.parentElement).direction, ltr: xs.every((x, i) => !i || x > xs[i - 1]) };
    });
    return r.error ? [r.error] : [...(r.text === '+971 4 000 0000' ? [] : [`footer phone text is "${r.text}"`]), ...(r.direction === 'ltr' ? [] : [`footer phone direction is ${r.direction}`]), ...(r.ltr ? [] : ['footer phone glyphs are not laid out left to right'])];
  } finally { await browser.close(); await srv.close(); }
}
const CHECKS = {
  'kyma-santorini': ({ spec, build, site }) => [
    ...(/^aegean:/.test(heroArt(spec)) ? [] : [`hero art is ${heroArt(spec)}, not aegean`]),
    ...(pagesOf(site, build).some(h => /A few houses|Small hotels, kept/.test(h)) ? ['single-hotel brief shows group copy'] : []),
    ...(html(site, 'el/index.html').includes('<html lang="el" dir="ltr">') ? [] : ['el page lang/dir']),
    ...(build.translations.uiNeedsTranslation.length ? ['el interface strings are English copies'] : []),
  ],
  'zahra-riads': ({ spec, build, site }) => {
    const ar = html(site, 'ar/index.html'), body = ar.slice(ar.indexOf('<body'));
    return [
      ...(/^medina:/.test(heroArt(spec)) ? [] : [`hero art is ${heroArt(spec)}, not medina`]),
      ...(artsOf(spec).some(a => /^desert:/.test(a)) ? ['desert (cactus) art in a Moroccan site'] : []), ...noSaguaro(spec),
      ...(/Courtyard room/.test(html(site, 'en/rooms/index.html')) && !/Classic room/.test(html(site, 'en/rooms/index.html')) ? [] : ['the brief room type "courtyard" was not kept']),
      ...(ar.includes('<html lang="ar" dir="rtl">') ? [] : ['ar page is not lang="ar" dir="rtl"']),
      ...(build.translations.uiNeedsTranslation.length ? ['ar interface strings are English copies'] : []),
      ...(body.replace(/<span lang="en" dir="ltr">\[EN\]/g, '').match(/>\s*\[EN\]/) ? ['an [EN] fallback run is not marked lang="en"'] : []),
    ];
  },
  'grachtenhuis-ams': ({ spec, build, site }) => [...(/^canal:/.test(heroArt(spec)) ? [] : [`hero art is ${heroArt(spec)}, not canal`]), ...footerProblems(pagesOf(site, build)), ...(build.translations.uiNeedsTranslation.length ? ['nl interface strings are English copies'] : [])],
  'lakeshore-toronto': async ({ build, site }) => { const ids = await zipOrder(site, '/en/find-a-clinic/', 'M1P 4P5'); return [...noDistanceWarning(build), ...(ids[0] === 'clinic-scarborough' ? [] : [`M1P 4P5 sorted ${ids.join(',')}`])]; },
  'harbor-miami': async ({ build, site }) => { const ids = await zipOrder(site, '/en/find-a-clinic/', '33127'); return [...noDistanceWarning(build), ...(ids[0] === 'clinic-littlehaiti' ? [] : [`33127 sorted ${ids.join(',')}`]), ...(build.translations.uiNeedsTranslation.length ? ['ht interface strings are English copies'] : [])]; },
  'mesa-abq': ({ build, site }) => {
    const all = pagesOf(site, build);
    return [...noDistanceWarning(build), ...(all.some(h => /\b1 clínicas\b/.test(h)) ? ['"1 clínicas"'] : []), ...(all.some(h => / Main\b/.test(h)) ? ['an invented "Main" clinic name'] : []), ...footerProblems(all),
      ...(/Un equipo, una clínica/.test(html(site, 'es/index.html')) ? [] : ['es intro is not "Un equipo, una clínica"'])];
  },
  // round 7 (F:/Claude-Work/chandra-gauntlet/r7-site.md): country-correct facts, scenery per property, copy that fits
  'r7-kinoya-ryokan': ({ spec, build, site }) => [...(/^japan:/.test(heroArt(spec)) ? [] : [`hero art is ${heroArt(spec)}, not japan`]), ...(/\[JA\]/.test(html(site, 'en/index.html')) ? ['the English tagline is labelled [JA] on /en/'] : []), ...uiLeft(build)],
  'r7-alfama-clinica': async ({ build, site }) => { const ids = await zipOrder(site, finderPath(site, 'pt'), '1300-085'); return [...emergency(site, build, '112'), ...noDistanceWarning(build), ...(ids[0] === 'clinic-belem' ? [] : [`1300-085 sorted ${ids.join(',')}`])]; },
  'r7-mara-lodge': ({ spec, build, site }) => [...(/^savanna:/.test(heroArt(spec)) ? [] : [`hero art is ${heroArt(spec)}, not savanna`]), ...(artsOf(spec).some(a => /^(forest|alpine|desert):/.test(a)) ? ['forest/alpine/desert art at a safari lodge'] : []), ...(pagesOf(site, build).some(h => /A small spa|Fast Wi-Fi/.test(h)) ? ['spa or Wi-Fi claimed though the brief never says so'] : []), ...uiLeft(build)],
  'r7-zahnwerk-berlin': async ({ build, site }) => { const ids = await zipOrder(site, finderPath(site, 'de'), '13597'); return [...emergency(site, build, '112'), ...noDistanceWarning(build), ...(ids[0] === 'clinic-spandau' ? [] : [`13597 sorted ${ids.join(',')}`]), ...uiLeft(build)]; },
  'r7-nordik-quebec': ({ site }) => (/Bains chauds et froids/.test(html(site, 'fr/experiences/index.html')) ? [] : ['the spa has no spa copy']),
  'r7-aurelia-world': ({ spec }) => { const items = spec.pages[0].sections.find(s => s.type === 'properties').items; const a = id => items.find(h => h.id === id)?.image?.art || ''; return [...(/^japan:/.test(a('kyoto')) ? [] : [`Kyoto drawn as ${a('kyoto')}`]), ...(/^eurocity:/.test(a('paris')) ? [] : [`Paris drawn as ${a('paris')}`]), ...(/^alpine:/.test(a('zermatt')) ? [] : [`Zermatt drawn as ${a('zermatt')}`]), ...(/^coastal:/.test(a('amalfi')) ? [] : [`Amalfi drawn as ${a('amalfi')}`])]; },
  'r7-meridian-seattle': async ({ build, site }) => { const ids = await zipOrder(site, '/en/find-a-clinic/', '98402'); return [...emergency(site, build, '911'), ...noDistanceWarning(build), ...(ids[0] === 'clinic-tacoma' ? [] : [`98402 sorted ${ids.join(',')}`])]; },
  // round 8 (F:/Claude-Work/chandra-gauntlet/r8-site.md): scenery and kind from meaning, regional tags, claims, bidi, postcodes
  'r8-casa-tonala': ({ spec, site }) => [...(/^city:/.test(heroArt(spec)) ? [] : [`hero art is ${heroArt(spec)}, not city (Roma Norte is in Mexico City, not Rome)`]), ...langTag(site, 'es-mx', 'es-MX'),
    ...(/<span lang="en" dir="ltr">\[EN\] Rooftop mezcal bar/.test(html(site, 'es-mx/experiencias/index.html')) ? [] : ['the English amenity "Rooftop mezcal bar" is not marked English on the es-MX page'])],
  'r8-klipdrift-wine': ({ spec, build, site }) => [...(/^vineyard:/.test(heroArt(spec)) ? [] : [`hero art is ${heroArt(spec)}, not vineyard`]), ...(artsOf(spec).some(a => /^(savanna|forest):/.test(a)) ? ['savanna/forest art at a wine estate'] : []),
    ...(pagesOf(site, build).some(h => /safari|animals/i.test(h.replace(/<script[\s\S]*?<\/script>/g, ''))) ? ['"safari" or "animals" on a wine-estate page'] : []), ...(/Wine estate/.test(html(site, 'en/index.html')) ? [] : ['no wine-estate subline'])],
  'r8-seoul-derma': async ({ build, site }) => { const near = await zipOrder(site, '/en/find-a-clinic/', '06234'), far = await zipOrder(site, '/en/find-a-clinic/', '05551'); return [...emergency(site, build, '119'), ...noDistanceWarning(build), ...(near[0] === 'clinic-gangnam' ? [] : [`06234 sorted ${near.join(',')}`]), ...(far[0] === 'clinic-jamsil' ? [] : [`05551 sorted ${far.join(',')}`]), ...(pagesOf(site, build).some(h => /Family medicine|[Pp]ediatrics/.test(h)) ? ['family medicine / pediatrics named at a dermatology group'] : []), ...(/Dermatology, in/.test(html(site, 'en/index.html')) ? [] : ['the hero does not name dermatology'])]; },
  'r8-dubai-jumeirah': async ({ spec, site }) => [...(/^gulf:/.test(heroArt(spec)) ? [] : [`hero art is ${heroArt(spec)}, not gulf`]), ...(artsOf(spec).some(a => /^(coastal|medina):/.test(a)) ? ['Amalfi/medina art in Dubai'] : []),
    ...(/<a href="tel:\+97140000000"><bdi dir="ltr">\+971 4 000 0000<\/bdi><\/a>/.test(html(site, 'ar/index.html').slice(html(site, 'ar/index.html').indexOf('<footer'))) ? [] : ['the ar footer phone is not isolated left-to-right']), ...(await phoneReadsLtr(site, '/ar/'))],
  'r8-geiranger-fjord': ({ spec, site }) => [...(/^fjord:/.test(heroArt(spec)) ? [] : [`hero art is ${heroArt(spec)}, not fjord`]), ...(/\[NB\]/.test(html(site, 'en/index.html')) ? ['the English tagline is labelled [NB] on /en/'] : []), ...(/Twenty rooms above the Geirangerfjord/.test(html(site, 'en/index.html')) ? [] : ['the English tagline is missing on /en/'])],
  'r8-ardwick-gp': async ({ build, site }) => { const ids = await zipOrder(site, '/en-gb/find-a-clinic/', 'M19 3BP'); return [...langTag(site, 'en-gb', 'en-GB'), ...emergency(site, build, '999'), ...noDistanceWarning(build), ...(ids[0] === 'clinic-levenshulme' ? [] : [`M19 3BP sorted ${ids.join(',')}`])]; },
  'r8-clinica-vila-sp': async ({ build, site }) => { const ids = await zipOrder(site, finderPath(site, 'pt-br'), '04028-001'); return [...langTag(site, 'pt-br', 'pt-BR'), ...emergency(site, build, '192'), ...noDistanceWarning(build), ...(ids[0] === 'clinic-moema' ? [] : [`04028-001 sorted ${ids.join(',')}`])]; },
  'r8-hotel-plateau-fr-ca': ({ site }) => [...langTag(site, 'fr-ca', 'fr-CA'), ...(/>FR-CA<span class="sr"> Français \(Canada\)<\/span>/.test(html(site, 'en/index.html')) ? [] : ['the switcher does not show FR-CA / Français (Canada)'])],
    // round 11 (F:/Claude-Work/chandra-gauntlet/r11-site.md): a heritage-town scene for Hoi An, th/pl/uk/hi interface strings, TH and PL postcodes
  'r11-hoian-vn': ({ spec, build, site }) => [...(/^heritage:/.test(heroArt(spec)) ? [] : [`hero art is ${heroArt(spec)}, not heritage (Hoi An is an old town on a river, not rice terraces)`]), ...uiLeft(build), ...chromeEnglish(site, 'vi', 'r11-hoian-vn')],
  'r11-bkk-clinics': async ({ build, site }) => { const ids = await zipOrder(site, finderPath(site, 'en'), '10900'); return [...emergency(site, build, '1669'), ...noDistanceWarning(build), ...uiLeft(build), ...chromeEnglish(site, 'th', 'r11-bkk-clinics'), ...(ids[0] === 'clinic-ladprao' ? [] : [`10900 sorted ${ids.join(',')}`])]; },
  'r11-krakow-med': async ({ build, site }) => { const ids = await zipOrder(site, finderPath(site, 'pl'), '31-923'); return [...noDistanceWarning(build), ...uiLeft(build), ...chromeEnglish(site, 'pl', 'r11-krakow-med'), ...chromeEnglish(site, 'uk', 'r11-krakow-med'), ...(ids[0] === 'clinic-nowa-huta' ? [] : [`31-923 sorted ${ids.join(',')}`])]; },
  'r11-kerala-backwaters': ({ build, site }) => [...uiLeft(build), ...chromeEnglish(site, 'hi', 'r11-kerala-backwaters')],
  'r11-queenstown-nz': ({ build }) => uiLeft(build),
// the gate's desktop-navigation check covers 1440/1024 on every page; this asserts the long name is really 40 characters
  'long-brand-40': ({ spec, build }) => [...([...spec.brand.name].length === 40 ? [] : ['brand is not 40 characters']), ...(build.header.alwaysMenu ? ['always a menu'] : [])],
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
    if (CHECKS[name]) { r.stage = 'checks'; const bad = await CHECKS[name]({ spec, report, build, site: join(dir, 'site') }); r.checks = { failed: bad.length }; r.failures.push(...bad.map(x => `R6 check: ${x}`)); }
    r.ok = gate.ok && !r.failures.length; r.stage = 'done';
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
