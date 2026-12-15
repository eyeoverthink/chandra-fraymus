// Round 22 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r22-site.md). No network, no worker, no model.
//   1. translation round trip: every key the CMS exports imports back and applies (the hotel booking note was refused
//      by apply after preview accepted it); a refusal names each line and why, and the valid lines still apply;
//   2. the site address: a CMS control (public https, no reserved or placeholder name) and a brief field; publishing is
//      blocked while it is a placeholder; canonical, hreflang, sitemap.xml, robots.txt and og:url use it;
//   3. the finder for every country: a text search over towns, districts and postcodes (case, spaces, diacritics and
//      native digits folded), a static town index with anchors for visitors without JavaScript, the region-grouped list;
//   4. native digits typed into any CMS number field (emergency number, phone, postcode, prices, hours) are saved as
//      ASCII digits.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import puppeteer from 'puppeteer';
import { buildSite, ownerProblems, serveStatic } from '../server/media/site-builder.js';
import { briefToSpec } from '../server/media/site-spec.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';
import * as cms from '../server/site-cms/index.js';

process.env.CHANDRA_SITE_MODEL = 'off';
const ROOT = mkdtempSync(join(process.env.CHANDRA_DATA_DIR || os.tmpdir(), 'site-r22-fix-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const clone = x => JSON.parse(JSON.stringify(x));
const DEV_WORDS = /server\/|spec\.|\bbrief\b|\.js\b|emergencyNumber|requestUrl|bookingUrl|baseUrl|siteUrl|undefined|null|NaN/;
const walkFiles = d => readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walkFiles(p) : [p]; });
const TEXT_FILE = /\.(html|xml|txt|json|js|css|webmanifest)$/;
const q = c => (/[",\r\n]/.test(c) ? `"${String(c).replace(/"/g, '""')}"` : String(c));
const csvOf = rows => ['key,english,current,context', ...rows.map(r => [r.key, r.english, r.current, r.context].map(q).join(','))].join('\r\n');

// ── the audit's briefs (fictional businesses, .example domains), from r22-site/briefs.mjs ───────────────────────────
const addr = (street, city, postalCode, country, region) => ({ street, city, ...(postalCode ? { postalCode } : {}), country, ...(region ? { region } : {}) });
const NL = [
  ['Amsterdam', '1012 AB', 52.373, 4.893], ['Amsterdam', '1071 XX', 52.358, 4.881], ['Rotterdam', '3011 AD', 51.922, 4.479], ['Den Haag', '2511 CV', 52.080, 4.311],
  ['Utrecht', '3511 LX', 52.091, 5.119], ['Eindhoven', '5611 EM', 51.441, 5.478], ['Groningen', '9711 LM', 53.219, 6.568], ['Leeuwarden', '8911 BK', 53.201, 5.799],
  ['Tilburg', '5038 ED', 51.560, 5.091], ['Almere', '1315 HG', 52.371, 5.222], ['Breda', '4811 XJ', 51.589, 4.776], ['Nijmegen', '6511 PP', 51.842, 5.858],
  ['Maastricht', '6211 CL', 50.851, 5.691], ['Zwolle', '8011 PK', 52.512, 6.091], ['Haarlem', '2011 RL', 52.381, 4.637],
];
const SVC = [['family', 'pediatrics'], ['family', 'lab'], ['family', 'vaccinations'], ['family', 'womens'], ['family', 'dermatology']];
const nlClinics = n => Array.from({ length: n }, (_, i) => {
  const [city, pc, lat, lng] = NL[i % NL.length];
  return { id: `nl${i}`, name: `${city} ${i + 1}`, street: `Hoofdstraat ${1 + i}`, city, postalCode: pc, country: 'NL', ...(i % 4 ? { geo: { lat: lat + (i % 5) * 0.003, lng: lng - (i % 3) * 0.003 } } : {}), services: SVC[i % 5] };
});
const BRIEFS = {
  netherlands: {
    vertical: 'clinic', brand: { name: 'Meridian Zorg Nederland' }, locales: ['nl', 'fy', 'en'], requestUrl: 'https://afspraak.meridian-nl.example/aanvraag',
    emergencyNumber: '112', contact: { phone: '+31 20 555 0100', address: addr('Hoofdstraat 1', 'Amsterdam', '1012 AB', 'NL') },
    clinics: nlClinics(120), nearby: true,
  },
  iran: {
    vertical: 'clinic', brand: { name: 'Meridian Tehran' }, locales: ['fa', 'en'], requestUrl: 'https://nobat.meridian-ir.example/request',
    emergencyNumber: '۱۱۵', contact: { phone: '+98 21 0000 0000', address: addr('Vali Asr St 100', 'Tehran', '1434843111', 'IR') },
    clinics: [
      { id: 'valiasr', name: 'Vali Asr', street: 'Vali Asr St 100', city: 'Tehran', postalCode: '1434843111', country: 'IR', geo: { lat: 35.757, lng: 51.410 }, services: ['family', 'pediatrics'] },
      { id: 'tajrish', name: 'Tajrish', street: 'Shariati St 4', city: 'Tehran', postalCode: '1966713111', country: 'IR', geo: { lat: 35.804, lng: 51.434 }, services: ['family', 'lab'] },
      { id: 'isfahan', name: 'Isfahan', street: 'Chaharbagh 9', city: 'Isfahan', postalCode: '8173614111', country: 'IR', services: ['family', 'vaccinations'] },
    ],
    providers: [{ name: 'Dr. Leila Karimi', credentials: 'MD, family medicine', specialty: 'family', languages: ['fa', 'en'], clinic: 'valiasr' }],
    nearby: true,
  },
  albania: {
    vertical: 'clinic', brand: { name: 'Meridian Shqipëri' }, locales: ['sq', 'en', 'it'], requestUrl: 'https://takim.meridian-al.example/kerkese',
    emergencyNumber: '127', contact: { phone: '+355 4 000 0000', address: addr('Rruga e Kavajës 10', 'Tiranë', '1001', 'AL') },
    clinics: [
      { id: 'tirana', name: 'Tiranë Qendër', street: 'Rruga e Kavajës 10', city: 'Tiranë', postalCode: '1001', country: 'AL', geo: { lat: 41.327, lng: 19.815 }, services: ['family', 'pediatrics'] },
      { id: 'durres', name: 'Durrës', street: 'Rruga Taulantia 3', city: 'Durrës', postalCode: '2001', country: 'AL', geo: { lat: 41.313, lng: 19.446 }, services: ['family', 'lab'] },
      { id: 'shkoder', name: 'Shkodër', street: 'Rruga Kolë Idromeno 7', city: 'Shkodër', postalCode: '4001', country: 'AL', services: ['family', 'womens'] },
    ],
    nearby: true,
  },
  iceland: {
    vertical: 'hotel', brand: { name: 'Aurelia Ísland', tagline: 'Two quiet houses at the edge of the lava fields.' }, description: 'Two small hotels in Reykjavík and Vík, with a hot pool and sauna in Vík.',
    locales: ['is', 'en'], currency: 'ISK', bookingUrl: 'https://book.aurelia-island.example/',
    contact: { phone: '+354 500 0000', email: 'dvol@aurelia-island.example', address: addr('Laugavegur 20', 'Reykjavík', '101', 'IS') },
    properties: [{ id: 'reykjavik', name: 'Aurelia Laugavegur', city: 'Reykjavík', country: 'IS' }, { id: 'vik', name: 'Aurelia Vík', city: 'Vík', country: 'IS' }],
  },
  srilanka: {
    vertical: 'hotel', brand: { name: 'Aurelia Lanka', tagline: 'Tea-country bungalows and a house by the Galle fort.' }, description: 'Three small hotels in Galle, Ella and Kandy.',
    locales: ['si', 'en'], currency: 'LKR', bookingUrl: 'https://book.aurelia-lanka.example/',
    contact: { phone: '+94 91 000 0000', email: 'stay@aurelia-lanka.example', address: addr('Church Street 12', 'Galle', '80000', 'LK') },
    properties: [{ id: 'galle', name: 'Aurelia Galle Fort', city: 'Galle', country: 'LK' }, { id: 'ella', name: 'Aurelia Ella', city: 'Ella', country: 'LK' }, { id: 'kandy', name: 'Aurelia Kandy', city: 'Kandy', country: 'LK' }],
  },
};
const REAL = {
  netherlands: { form: 'https://afspraak.meridianzorg.nl/aanvraag', site: 'https://www.meridianzorg.nl' },
  iran: { form: 'https://nobat.meridian.ir/request', site: 'https://meridian.ir' },
  albania: { form: 'https://takim.meridian.al/kerkese', site: 'https://www.meridian.al/' },
  iceland: { form: 'https://book.aurelia.is/', site: 'https://aurelia.is' },
  srilanka: { form: 'https://book.aurelia.lk/', site: 'https://www.aurelia.lk' },
};
const FILL = { fa: 'فا ', fy: 'FY ', sq: 'SQ ', si: 'සිං ', it: 'IT ', is: 'IS ', nl: 'NL ', en: 'EN ' };
const slugs = {};
const created = (async () => {
  for (const name of Object.keys(BRIEFS)) {
    slugs[name] = `r22-${name}-${Date.now()}`;
    await cms.createSiteFromBrief(slugs[name], clone(BRIEFS[name]), { by: 'owner', useModel: false });
  }
})();

/** Every control a Review line points at, used the way the Site CMS panel uses them. */
async function fixWithPanelControls(name) {
  const slug = slugs[name];
  for (let pass = 0; pass < 3; pass++) {
    const s = cms.getSite(slug);
    for (const r of s.review) {
      const a = r.action?.type;
      if (a === 'confirm') {
        if (r.group) cms.confirmPlaceholder(slug, { items: r.items.map(x => ({ collection: x.collection, id: x.id, path: x.path })), field: r.field }, { by: 'owner' });
        else cms.confirmPlaceholder(slug, { collection: r.collection, id: r.id, path: r.path }, { by: 'owner' });
      } else if (a === 'formUrl') cms.setFormUrl(slug, { field: r.action.field, url: REAL[name].form }, { by: 'owner' });
      else if (a === 'siteUrl') cms.setSiteUrl(slug, { url: REAL[name].site }, { by: 'owner' });
      else if (a === 'emergency' && r.canConfirm) await cms.setEmergencyNumber(slug, { number: r.given, confirm: true }, { by: 'owner' });
      else if (a === 'claim') cms.confirmClaim(slug, { key: r.key || r.action.key }, { by: 'owner' });
      // round 22 ruling: an example email address is retyped as the business's real one
      else if (a === 'text' && r.kind === 'placeholderHost') cms.setText(slug, { collection: r.collection, id: r.id, path: r.path, value: `info@${new URL(REAL[name].site).hostname.replace(/^www\./, '')}` }, { by: 'owner' });
    }
  }
}

// ── 1. translation round trip ───────────────────────────────────────────────────────────────────────────────────────
test('the booking note and every other text the Review list offers can be typed (hotels: no "That is not a text on the site")', async () => {
  const slug = `r22-typeit-${Date.now()}`;
  await cms.createSiteFromBrief(slug, clone(BRIEFS.iceland), { by: 'owner', useModel: false });
  const units = cms.translationUnits(slug, 'is');
  const note = units.find(u => u.key === 'site/booking.note');
  assert.ok(note, 'the booking note is exported');
  assert.equal(cms.setText(slug, { collection: 'site', id: slug, path: note.path, value: 'Þú heldur áfram á bókunarsíðuna okkar.' }, { by: 'owner' }).value, 'Þú heldur áfram á bókunarsíðuna okkar.');
  for (const r of cms.getSite(slug).review.filter(x => x.action?.type === 'text')) cms.setText(slug, { collection: r.collection, id: r.id, path: r.path, value: r.kind === 'placeholderHost' ? 'dvol@aurelia.is' : 'IS texti' }, { by: 'owner' });
  // the classification is the exporter's: every exported key is writable, nothing else (a form address is not text)
  for (const u of cms.translationUnits(slug, 'is').filter(x => !x.ui)) cms.setText(slug, { collection: u.collection, id: u.id, path: u.path, value: u.current || `IS ${u.english}` }, { by: 'owner' });
  assert.throws(() => cms.setText(slug, { collection: 'site', id: slug, path: 'booking.engineUrl', value: 'https://evil.example.org/' }), e => e.status === 400 && /not a text/.test(e.message));
});

test('every locale of every audit brief: export, import, apply succeeds with 0 changes; filled files apply with nothing left', async () => {
  await created;
  for (const [name, brief] of Object.entries(BRIEFS)) {
    const slug = slugs[name];
    for (const l of brief.locales) {
      for (const format of ['csv', 'xliff']) {
        const ex = cms.exportTranslations(slug, l, { format });
        const pv = cms.importTranslations(slug, l, { format, content: ex.content });
        assert.equal(pv.changed, 0, `${name} ${l} ${format}: ${JSON.stringify(pv.changes.slice(0, 2))}`);
        assert.deepEqual(pv.refused || [], [], `${name} ${l} ${format}`);
        const ap = cms.importTranslations(slug, l, { format, content: ex.content, apply: true }, { by: 'owner' });
        assert.equal(ap.changed, 0, `${name} ${l} ${format} apply`);
        assert.deepEqual(ap.refused || [], []);
      }
      // fill every empty row and apply: preview and apply agree, nothing is refused, nothing is left to translate
      const units = cms.translationUnits(slug, l);
      const filled = csvOf(units.map(u => ({ ...u, current: u.current || `${FILL[l]}${u.english}` })));
      const pv = cms.importTranslations(slug, l, { format: 'csv', content: filled });
      assert.deepEqual(pv.refused || [], [], `${name} ${l}: ${JSON.stringify(pv.refused)}`);
      const ap = cms.importTranslations(slug, l, { format: 'csv', content: filled, apply: true }, { by: 'owner' });
      assert.equal(ap.changed, pv.changed, `${name} ${l}: apply wrote what preview showed`);
      assert.deepEqual(ap.refused || [], []);
      assert.equal(ap.missingAfter, 0, `${name} ${l}`);
      const again = cms.exportTranslations(slug, l, { format: 'xliff' });
      assert.equal(again.missing, 0);
      assert.equal(cms.importTranslations(slug, l, { format: 'xliff', content: again.content }).changed, 0, `${name} ${l} round trip after filling`);
    }
  }
});

test('a file with bad lines names each line and why; the valid lines still apply, and the preview shows both', async () => {
  const slug = `r22-partial-${Date.now()}`;
  await cms.createSiteFromBrief(slug, clone(BRIEFS.albania), { by: 'owner', useModel: false });
  const units = cms.translationUnits(slug, 'sq');
  const good = units.find(u => !u.ui && !u.current);
  const ph = units.find(u => u.ui === 'finderCount');
  const rows = [{ ...good, current: 'Mirë se vini' }, { ...ph, current: 'Klinika' }, { key: 'pages/nope/title', english: 'x', current: 'y', context: 'z' }, { ...good, current: 'Dyfish' }];
  const content = csvOf(rows);
  const pv = cms.importTranslations(slug, 'sq', { format: 'csv', content });
  assert.equal(pv.changed, 1);
  assert.equal(pv.refused.length, 3, JSON.stringify(pv.refused));
  for (const x of pv.refused) { assert.ok(x.line >= 2 && x.key && x.message, JSON.stringify(x)); assert.doesNotMatch(x.message, /server\/|\.js\b/); }
  assert.ok(pv.refused.some(x => x.key === 'ui/finderCount' && /\{n\}/.test(x.message)));
  assert.ok(pv.refused.some(x => x.key === 'pages/nope/title' && /does not have/.test(x.message)));
  assert.ok(pv.refused.some(x => x.key === good.key && /twice/.test(x.message)));
  const ap = cms.importTranslations(slug, 'sq', { format: 'csv', content, apply: true }, { by: 'owner' });
  assert.equal(ap.applied, true);
  assert.equal(ap.changed, 1);
  assert.equal(ap.refused.length, 3);
  assert.equal(cms.translationUnits(slug, 'sq').find(u => u.key === good.key).current, 'Mirë se vini');
  // XLIFF: one unit with markup in its target is refused by its line and key; the next unit still applies
  let n = 0;
  const xl = cms.exportTranslations(slug, 'sq', { format: 'xliff' }).content.replace(/<source>([\s\S]*?)<\/source>(\s*)<target><\/target>/g, (m, src, sp) => { n++; return `<source>${src}</source>${sp}<target>${n === 1 ? 'SQ &lt;b&gt;x&lt;/b&gt; <b>bold</b>' : n === 2 ? 'SQ e mirë' : ''}</target>`; });
  const xp = cms.importTranslations(slug, 'sq', { format: 'xliff', content: xl });
  assert.equal(xp.refused.length, 1, JSON.stringify(xp.refused));
  assert.match(xp.refused[0].message, /^Line \d+ \(".+"\): the target contains markup/);
  assert.equal(xp.changed, 1);
  // a file with only bad lines is refused, naming every one of them
  assert.throws(() => cms.importTranslations(slug, 'sq', { format: 'csv', content: csvOf(rows.slice(1, 3)) }), e => e.status === 400 && /line 2/i.test(e.message) && /line 3/i.test(e.message) && /finderCount/.test(e.message) && /pages\/nope\/title/.test(e.message));
});

// ── 2. the site address ─────────────────────────────────────────────────────────────────────────────────────────────
test('the site address: placeholder names block publishing with a control; the confirmed address is in every built URL', async () => {
  await created;
  const slug = slugs.albania;
  const spec0 = cms.assembleSpec(slug);
  const p = ownerProblems(spec0).find(x => x.kind === 'siteUrl');
  assert.ok(p, 'an unset address blocks publishing');
  assert.doesNotMatch(p.message, DEV_WORDS, p.message);
  assert.match(p.message, /address/i);
  const s = cms.getSite(slug);
  assert.ok(s.blocking.some(b => b.kind === 'siteUrl' && b.action.type === 'siteUrl'), JSON.stringify(s.blocking.map(b => b.action)));
  assert.ok(s.review.some(r => r.kind === 'siteUrl' && r.action?.type === 'siteUrl'));
  await assert.rejects(cms.publish(slug, { gate: { lighthouse: false } }), e => e.status === 409 && e.actions.some(a => a.type === 'siteUrl'));
  for (const bad of ['https://www.example.com', 'https://shop.example.org/', 'https://example.net', 'https://clinic.test', 'https://foo.invalid', 'https://site.localhost', 'http://www.meridian.al', 'https://127.0.0.1', 'https://www.yourdomain.com', 'https://www.meridian.al/?x=1', 'not a url']) {
    assert.throws(() => cms.setSiteUrl(slug, { url: bad }, { by: 'owner' }), e => e.status === 400 && !DEV_WORDS.test(e.message) && e.message.length > 20, bad);
  }
  const ok = cms.setSiteUrl(slug, { url: 'https://www.meridian.al/' }, { by: 'owner' });
  assert.equal(ok.url, 'https://www.meridian.al');
  assert.equal(cms.getSite(slug).settings.siteUrl.url, 'https://www.meridian.al');
  assert.ok(cms.getSite(slug).confirmations.some(c => c.path === 'siteUrl' && c.by === 'owner'));
  assert.ok(!ownerProblems(cms.assembleSpec(slug)).some(x => x.kind === 'siteUrl'));
  await fixWithPanelControls('albania');
  assert.deepEqual(ownerProblems(cms.assembleSpec(slug)).map(x => x.message), []);
  const pv = await cms.preview(slug);
  const out = pv.build.outDir;
  const hits = walkFiles(out).filter(f => TEXT_FILE.test(f) && /example\.(com|org|net)/i.test(readFileSync(f, 'utf8')));
  assert.deepEqual(hits.map(f => f.slice(out.length)), [], 'no example.com anywhere in the built site');
  const home = readFileSync(join(out, 'sq', 'index.html'), 'utf8');
  assert.match(home, /rel="canonical" href="https:\/\/www\.meridian\.al\/sq\/"/);
  assert.match(home, /hreflang="it" href="https:\/\/www\.meridian\.al\/it\/"/);
  assert.match(home, /property="og:url" content="https:\/\/www\.meridian\.al\/sq\/"/);
  assert.match(readFileSync(join(out, 'sitemap.xml'), 'utf8'), /<loc>https:\/\/www\.meridian\.al\//);
  assert.match(readFileSync(join(out, 'robots.txt'), 'utf8'), /Sitemap: https:\/\/www\.meridian\.al\/sitemap\.xml/);
});

test('the brief wizard takes the site address, and a brief that gives a public one has nothing to fix there', async () => {
  const jsx = readFileSync(new URL('../client/src/panels/SiteCms.jsx', import.meta.url), 'utf8');
  assert.match(jsx, /id="?bw-siteUrl|\['siteUrl',/, 'a site address field in the wizard');
  assert.match(jsx, /set-siteUrl/, 'a site address control in Site settings');
  const { spec } = await briefToSpec({ ...clone(BRIEFS.albania), siteUrl: 'https://www.meridian.al/' }, { imageDir: join(ROOT, 'al-img'), useModel: false });
  assert.equal(spec.baseUrl, 'https://www.meridian.al');
  assert.ok(!ownerProblems(spec).some(x => x.kind === 'siteUrl'));
  await assert.rejects(briefToSpec({ ...clone(BRIEFS.albania), siteUrl: 'https://www.example.com' }, { imageDir: join(ROOT, 'al-img2'), useModel: false }), e => (e.messages || []).some(m => /address/i.test(m) && !DEV_WORDS.test(m)));
});

// ── 1 (end to end). the hotels publish in their own language ────────────────────────────────────────────────────────
test('Iceland and Sri Lanka hotels reach a pending deploy in Icelandic and Sinhala, with no hidden language', async () => {
  await created;
  for (const [name, l] of [['iceland', 'is'], ['srilanka', 'si']]) {
    const slug = slugs[name];
    await fixWithPanelControls(name);
    assert.deepEqual(ownerProblems(cms.assembleSpec(slug)).map(x => x.message), [], name);
    const pub = await cms.publish(slug, { gate: { lighthouse: false }, requestedBy: 'owner' });
    assert.equal(pub.deploy.status, 'pending', name);
    const st = cms.getSite(slug).settings;
    assert.deepEqual(st.hiddenLocales, [], name);
    assert.deepEqual(st.englishForNow, {}, name);
    const home = readFileSync(join(pub.deploy.siteDir, l, 'index.html'), 'utf8');
    assert.match(home, new RegExp(`<html lang="${l}"`));
    assert.match(home, new RegExp(`hreflang="${l}"`));
    assert.doesNotMatch(home, /<span lang="en" dir="ltr">/, `${name}: nothing on /${l}/ is left in English`);
    assert.doesNotMatch(readFileSync(join(pub.deploy.siteDir, 'sitemap.xml'), 'utf8'), /example\.com/);
  }
});

// ── 3. the finder ───────────────────────────────────────────────────────────────────────────────────────────────────
const finderFile = out => walkFiles(out).find(f => f.endsWith('.html') && /data-finder[\s>]/.test(readFileSync(f, 'utf8')) && /data-clinic/.test(readFileSync(f, 'utf8')));
const visibleCities = tab => tab.$$eval('[data-finder] [data-clinic]', lis => lis.filter(li => !li.hidden).map(li => li.getAttribute('data-city')));
async function search(tab, value) {
  await tab.$eval('[data-finder-search] input', (i, v) => { i.value = v; }, value);
  await tab.$eval('[data-finder-search]', f => f.requestSubmit());
  return { cities: await visibleCities(tab), status: await tab.$eval('[data-finder-status]', e => e.textContent) };
}

test('finder: a search box on every finder (towns, postcodes, any language, native digits), a no-JS town index, accessible', async () => {
  await created;
  const sites = {};
  for (const name of ['netherlands', 'iran', 'albania']) { const pv = await cms.preview(slugs[name]); sites[name] = pv.build.outDir; }
  // a custom spec: towns named per language, regions, a district
  const { spec } = await briefToSpec({ vertical: 'clinic', brand: { name: 'Meridian Test' }, locales: ['nl', 'en'], requestUrl: 'https://afspraak.meridianzorg.nl/x', emergencyNumber: '112', siteUrl: 'https://www.meridianzorg.nl',
    clinics: [
      { id: 'hague', name: 'Spui', street: 'Spui 1', city: 'Den Haag', region: 'Zuid-Holland', postalCode: '2511 CV', country: 'NL', geo: { lat: 52.08, lng: 4.31 } },
      { id: 'delft', name: 'Delft', street: 'Markt 2', city: 'Delft', region: 'Zuid-Holland', postalCode: '2611 GW', country: 'NL', geo: { lat: 52.01, lng: 4.36 } },
      { id: 'leeuw', name: 'Ljouwert', street: 'Nieuwestad 3', city: 'Leeuwarden', region: 'Fryslân', postalCode: '8911 CM', country: 'NL', geo: { lat: 53.2, lng: 5.8 } },
    ], nearby: true }, { imageDir: join(ROOT, 'nl-img'), useModel: false });
  const hague = spec.pages.flatMap(p => p.sections).find(x => x.type === 'clinicFinder').items.find(c => c.id === 'hague');
  hague.address = { ...hague.address, city: { nl: 'Den Haag', en: 'The Hague' }, district: 'Centrum' };
  await buildSite(spec, { outDir: join(ROOT, 'nl-small'), baseDir: join(ROOT, 'nl-img') });
  sites.small = join(ROOT, 'nl-small');

  // the plain HTML: a labelled search form that works as a form (it goes to the town index), a live region, anchors
  const nlHtml = readFileSync(finderFile(sites.netherlands), 'utf8');
  const form = /<form[^>]*data-finder-search[^>]*>[\s\S]*?<\/form>/.exec(nlHtml)?.[0] || '';
  assert.ok(form, 'a search form');
  assert.doesNotMatch(form.slice(0, form.indexOf('>')), /\shidden/, 'the form is there without JavaScript');
  assert.match(form, /role="search"/);
  const action = /action="#([^"]+)"/.exec(form)?.[1];
  assert.ok(action && new RegExp(`id="${action}"`).test(nlHtml), 'without JavaScript the form goes to the town index');
  const inputId = /<input[^>]*id="([^"]+)"[^>]*type="search"/.exec(form)?.[1] || /<input[^>]*type="search"[^>]*id="([^"]+)"/.exec(form)?.[1];
  assert.ok(inputId && new RegExp(`<label for="${inputId}"`).test(form), 'the box has a label');
  assert.match(nlHtml, /data-finder-status role="status" aria-live="polite"/);
  const index = new RegExp(`id="${action}"[\\s\\S]*?</nav>`).exec(nlHtml)?.[0] || '';
  // round 23: the town index links each clinic's own page (the card's heading links the same page)
  for (let i = 0; i < 120; i++) {
    const own = new RegExp(`id="clinic-nl${i}"[^>]*>[\\s\\S]*?<h3><a href="([^"]+)">`).exec(nlHtml)?.[1];
    assert.ok(own && index.includes(`href="${own}"`), `the town index links clinic nl${i}`);
  }
  assert.match(index, /Amsterdam/);
  // the select list stays, grouped by region where the clinics have one
  const smallHtml = readFileSync(finderFile(sites.small), 'utf8');
  assert.match(smallHtml, /<optgroup label="Zuid-Holland">/);
  assert.match(smallHtml, /<optgroup label="Fryslân">/);
  for (const f of [sites.netherlands, sites.iran, sites.albania].map(finderFile)) assert.match(readFileSync(f, 'utf8'), /data-finder-search/, f);

  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  const servers = [];
  try {
    const open = async (dir, page) => { const srv = await serveStatic(dir); servers.push(srv); const tab = await browser.newPage(); await tab.goto(srv.origin + '/' + page.slice(dir.length + 1).replace(/\\/g, '/').replace(/index\.html$/, ''), { waitUntil: 'load' }); return tab; };
    const nl = await open(sites.netherlands, finderFile(sites.netherlands));
    for (const v of ['1012 ab', '1012AB', ' 1012  Ab ', '1012']) {
      const r = await search(nl, v);
      assert.ok(r.cities.length >= 8, `${v}: ${r.cities.length}`);
      assert.equal(r.cities[0], 'amsterdam', v);
      const firstOther = r.cities.findIndex(c => c !== 'amsterdam');
      assert.ok(firstOther === -1 || r.cities.slice(firstOther).every(c => c !== 'amsterdam'), `${v}: every Amsterdam clinic comes first`);
      assert.match(r.status, /\d/);
    }
    assert.ok((await search(nl, 'den haag')).cities.every(c => c === 'den-haag'));
    assert.ok((await search(nl, 'HAARL')).cities.every(c => c === 'haarlem'));
    assert.equal((await search(nl, '9711')).cities[0], 'groningen');
    const none = await search(nl, 'zzqx');
    assert.equal(none.cities.length, 0);
    assert.match(none.status, /zzqx/);
    // with a postcode table absent, the distance sort by clinic area is still there
    assert.ok(await nl.$('[data-finder-near]'), 'the distance control stays');

    const al = await open(sites.albania, finderFile(sites.albania));
    assert.deepEqual((await search(al, 'tirane')).cities.slice(0, 1), ['tirane'], 'diacritics folded');
    assert.equal((await search(al, 'DURRËS')).cities[0], 'durres');
    assert.equal((await search(al, '400')).cities[0], 'shkoder', 'a partial postcode');

    const ir = await open(sites.iran, finderFile(sites.iran));
    const fa = await search(ir, '۱۴۳۴');
    assert.equal(fa.cities[0], 'tehran', 'Persian digits fold to the postcode');
    assert.equal((await search(ir, '٨١٧٣')).cities[0], 'isfahan', 'Arabic-Indic digits too');

    const small = await open(sites.small, finderFile(sites.small));
    assert.deepEqual((await search(small, 'the hague')).cities, ['den-haag'], 'a town name in another of the site\'s languages');
    assert.deepEqual((await search(small, 'fryslan')).cities, ['leeuwarden'], 'a region, diacritics folded');
    assert.deepEqual((await search(small, 'centrum')).cities, ['den-haag'], 'a district');
    // a search that came in without JavaScript (?q= in the address) is run when the page loads
    const srv = servers.at(-1);
    const tab = await browser.newPage();
    await tab.goto(`${srv.origin}/${finderFile(sites.small).slice(sites.small.length + 1).replace(/\\/g, '/').replace(/index\.html$/, '')}?q=delft`, { waitUntil: 'load' });
    assert.deepEqual(await visibleCities(tab), ['delft']);
  } finally { await browser.close(); for (const s of servers) await s.close(); }
});

// ── 4. native digits ────────────────────────────────────────────────────────────────────────────────────────────────
test('native digits in every CMS number field are saved as ASCII digits', async () => {
  await created;
  const { foldDigits } = await import('../server/media/digits.js');
  assert.equal(foldDigits('۱۱۵'), '115');
  assert.equal(foldDigits('١١٢'), '112');
  assert.equal(foldDigits('१०८'), '108');
  assert.equal(foldDigits('৯৯৯'), '999');
  assert.equal(foldDigits('๑๙๑'), '191');
  assert.equal(foldDigits('１１２'), '112');
  assert.equal(foldDigits('+۹۸ ۲۱'), '+98 21');
  const slug = slugs.iran;
  // the brief's "۱۱۵" was saved as 115 (no refusal, no "115 does not match 115")
  assert.equal(cms.assembleSpec(slug).emergency.given, '115');
  assert.ok(!ownerProblems(cms.assembleSpec(slug)).some(p => p.kind === 'emergency'), JSON.stringify(ownerProblems(cms.assembleSpec(slug)).filter(p => p.kind === 'emergency')));
  const r = await cms.setEmergencyNumber(slug, { number: '۱۱۵' }, { by: 'owner' });
  assert.equal(r.emergency.given, '115');
  assert.equal(r.emergency.blocked, false);
  assert.equal(cms.getSite(slug).settings.emergency.given, '115');
  // phone, postcode and hours of a clinic
  const c = cms.getSite(slug).collections.clinics.find(x => x.id === 'valiasr').data;
  const saved = cms.saveItem(slug, 'clinics', 'valiasr', { ...c, phone: '۰۲۱ ۸۸۰۰ ۱۲۳۴', address: { ...c.address, postalCode: '۱۴۳۴۸۴۳۱۱۱' }, hours: [{ days: ['Sa', 'Su'], opens: '۰۸:۰۰', closes: '۱۶:۳۰' }] }, { by: 'owner' }).data;
  assert.equal(saved.phone, '021 8800 1234');
  assert.equal(saved.address.postalCode, '1434843111');
  assert.deepEqual([saved.hours[0].opens, saved.hours[0].closes], ['08:00', '16:30']);
  // prices on a hotel's room cards
  const hs = slugs.iceland;
  const page = cms.getSite(hs).collections.pages.map(p => p.data).find(p => (p.sections || []).some(s => s.type === 'cards' && (s.items || []).length));
  const sec = page.sections.find(s => s.type === 'cards' && s.items.length);
  const done = cms.updateSection(hs, page.id, sec.id, { 'items[0].price.from': '٤٥٠٠٠', 'items[0].sleeps': '۲' }, { by: 'owner' });
  const it = done.page.sections.find(s => s.id === sec.id).items[0];
  assert.equal(it.price.from, 45000);
  assert.equal(it.sleeps, 2);
});

// ── round 22 follow-up: no placeholder host ships ──────────────────────────────────────────────────────────────────
test('no placeholder host anywhere: a hotel without a booking address, an example email or link block publishing, each with its control', async () => {
  const { placeholderHostsIn } = await import('../server/media/public-url.js');
  assert.deepEqual(placeholderHostsIn('Write to a@b.example.com or see https://shop.example.org/x, //cdn.foo.test/a.png, mailto:x@hotel.example; not /re/.test(s) or v1.example'), ['b.example.com', 'shop.example.org', 'cdn.foo.test', 'hotel.example']);
  assert.deepEqual(placeholderHostsIn('https://www.aurelia.is/ and info@aurelia.is'), []);
  const slug = `r22-noph-${Date.now()}`;
  const brief = { ...clone(BRIEFS.iceland), siteUrl: 'https://aurelia.is' };
  delete brief.bookingUrl;
  await cms.createSiteFromBrief(slug, brief, { by: 'owner', useModel: false });
  const probs = ownerProblems(cms.assembleSpec(slug));
  const book = probs.find(p => p.kind === 'formUrl' && p.field === 'bookingUrl');
  assert.ok(book, 'booking.example.com blocks publishing');
  assert.doesNotMatch(book.message, DEV_WORDS, book.message);
  const line = cms.getSite(slug).review.find(r => r.kind === 'formUrl' && r.field === 'bookingUrl');
  assert.equal(line.action.type, 'formUrl');
  assert.equal(line.action.remove?.type, 'removeBooking', 'a second button removes the booking form');
  const mail = probs.find(p => p.kind === 'placeholderHost' && /aurelia-island\.example/.test(p.message));
  assert.ok(mail, JSON.stringify(probs.map(p => p.kind)));
  assert.doesNotMatch(mail.message, DEV_WORDS, mail.message);
  const mline = cms.getSite(slug).review.find(r => r.kind === 'placeholderHost');
  assert.equal(mline.action.type, 'text');
  assert.throws(() => cms.setFormUrl(slug, { field: 'bookingUrl', url: 'https://booking.example.com/x' }), e => e.status === 400);
  await assert.rejects(cms.publish(slug, { gate: { lighthouse: false } }), e => e.status === 409 && e.actions.some(a => a.type === 'formUrl') && e.actions.some(a => a.type === 'text'));
  // the controls clear both
  cms.setFormUrl(slug, { field: 'bookingUrl', url: 'https://book.aurelia.is/' }, { by: 'owner' });
  assert.throws(() => cms.setText(slug, { collection: mline.collection, id: mline.id, path: mline.path, value: 'not an email' }), e => e.status === 400);
  assert.throws(() => cms.setText(slug, { collection: mline.collection, id: mline.id, path: mline.path, value: 'info@aurelia.example' }), e => e.status === 400);
  cms.setText(slug, { collection: mline.collection, id: mline.id, path: mline.path, value: 'dvol@aurelia.is' }, { by: 'owner' });
  assert.ok(!ownerProblems(cms.assembleSpec(slug)).some(p => p.kind === 'placeholderHost' || p.kind === 'formUrl'), JSON.stringify(ownerProblems(cms.assembleSpec(slug)).filter(p => /Host|formUrl/.test(p.kind))));
  // a link typed into page text is caught too, and Type it fixes it
  const home = cms.translationUnits(slug, 'is').find(u => u.collection === 'pages' && /text\.is$/.test(u.path));
  cms.setText(slug, { collection: home.collection, id: home.id, path: home.path, value: 'Sjá https://shop.example.org/tilbod' }, { by: 'owner' });
  const link = ownerProblems(cms.assembleSpec(slug)).find(p => p.kind === 'placeholderHost');
  assert.ok(link && /shop\.example\.org/.test(link.message));
  // removing the booking section is the other way out for the booking address
  const slug2 = `r22-noph2-${Date.now()}`;
  await cms.createSiteFromBrief(slug2, brief, { by: 'owner', useModel: false });
  assert.ok(cms.removeBooking(slug2, { by: 'owner' }).removed >= 1);
  const left = ownerProblems(cms.assembleSpec(slug2));
  assert.ok(!left.some(p => p.kind === 'formUrl' || /booking\.example\.com/.test(p.message)), JSON.stringify(left.map(p => p.message)));
  assert.doesNotMatch(JSON.stringify(cms.assembleSpec(slug2)), /booking\.example\.com/);
});
