// Round 19 website fixes (audit: F:/Claude-Work/chandra-gauntlet/r19-site.md). No network, no worker, no model.
//   1. a request or booking URL on a loopback, private, link-local, CGNAT or local-only host (any IPv4 / IPv6 spelling),
//      or with a scheme other than https, is refused at publish with the brief's field name;
//   2. the appointment request form validates in the page language: aria-invalid on bad fields, an error summary
//      (role=alert, focused, linking to each field) and inline messages tied with aria-describedby; native bubbles are
//      suppressed only when the page script runs; the error strings exist in every interface language;
//   3. Korean particles after {brand} / {langList} follow the filled-in word's final syllable (R19: "Meridian 의원가");
//   4. the 60-clinic Germany + Austria network: built in under a minute, a sensible size, one review line per sample
//      field, Austrian postcodes sort, Austria's 144 is shown with Germany's 112, and the finder folds full-width digits
//      and refuses an unknown code (99999).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import puppeteer from 'puppeteer';
import { buildSite, publishProblems, serveStatic, UI_STRINGS } from '../server/media/site-builder.js';
import { briefToSpec } from '../server/media/site-spec.js';
import * as uiStrings from '../server/media/site-ui-strings.js';
import { STARTER_LINES } from '../server/media/site-starter-i18n.js';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';

process.env.CHANDRA_SITE_MODEL = 'off';
const ROOT = mkdtempSync(join(process.env.CHANDRA_DATA_DIR || os.tmpdir(), 'site-r19-fix-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const filesIn = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? filesIn(join(dir, e.name)) : [join(dir, e.name)]));
const pagesIn = dir => filesIn(dir).filter(f => f.endsWith('.html'));
const clone = x => JSON.parse(JSON.stringify(x));
const webPath = (out, file) => '/' + file.slice(out.length + 1).split(/[\\/]/).join('/');

// the audit's briefs (fictional businesses, .example domains)
const addr = (street, city, postalCode, country, region) => ({ street, city, postalCode, country, ...(region ? { region } : {}) });
const DE_CITIES = [
  ['Berlin', '10115', 52.532, 13.384], ['Berlin', '12043', 52.481, 13.435], ['Berlin', '13353', 52.545, 13.352], ['Hamburg', '20095', 53.551, 10.0], ['Hamburg', '22767', 53.549, 9.958],
  ['München', '80331', 48.137, 11.575], ['München', '81675', 48.135, 11.6], ['Köln', '50667', 50.938, 6.957], ['Köln', '51103', 50.935, 7.0], ['Frankfurt am Main', '60311', 50.111, 8.682],
  ['Stuttgart', '70173', 48.778, 9.18], ['Düsseldorf', '40213', 51.225, 6.776], ['Dortmund', '44135', 51.514, 7.465], ['Essen', '45127', 51.455, 7.012], ['Leipzig', '04109', 51.34, 12.373],
  ['Bremen', '28195', 53.079, 8.802], ['Dresden', '01067', 51.05, 13.737], ['Hannover', '30159', 52.374, 9.738], ['Nürnberg', '90402', 49.452, 11.077], ['Duisburg', '47051', 51.434, 6.762],
  ['Bochum', '44787', 51.481, 7.216], ['Wuppertal', '42103', 51.256, 7.15], ['Bielefeld', '33602', 52.021, 8.535], ['Bonn', '53111', 50.737, 7.098], ['Münster', '48143', 51.962, 7.626],
  ['Mannheim', '68159', 49.488, 8.466], ['Karlsruhe', '76133', 49.009, 8.404], ['Augsburg', '86150', 48.366, 10.894], ['Wiesbaden', '65183', 50.082, 8.24], ['Mönchengladbach', '41061', 51.195, 6.442],
  ['Gelsenkirchen', '45879', 51.517, 7.085], ['Aachen', '52062', 50.776, 6.084], ['Braunschweig', '38100', 52.264, 10.523], ['Kiel', '24103', 54.323, 10.135], ['Chemnitz', '09111', 50.833, 12.92],
  ['Halle (Saale)', '06108', 51.483, 11.97], ['Magdeburg', '39104', 52.13, 11.629], ['Freiburg im Breisgau', '79098', 47.995, 7.85], ['Krefeld', '47798', 51.333, 6.563], ['Mainz', '55116', 49.999, 8.273],
  ['Lübeck', '23552', 53.866, 10.686], ['Erfurt', '99084', 50.978, 11.029], ['Rostock', '18055', 54.092, 12.099], ['Kassel', '34117', 51.312, 9.48], ['Saarbrücken', '66111', 49.234, 6.996],
  ['Potsdam', '14467', 52.396, 13.058], ['Oldenburg', '26122', 53.143, 8.214], ['Regensburg', '93047', 49.013, 12.101], ['Würzburg', '97070', 49.794, 9.929], ['Ulm', '89073', 48.398, 9.991],
];
const AT_CITIES = [['Wien', '1010'], ['Wien', '1100'], ['Graz', '8010'], ['Linz', '4020'], ['Salzburg', '5020'], ['Innsbruck', '6020'], ['Klagenfurt', '9020'], ['Villach', '9500'], ['Wels', '4600'], ['St. Pölten', '3100']];
const SERVICES = [['family', 'pediatrics'], ['family', 'dermatology'], ['family', 'lab'], ['family', 'vaccinations'], ['family', 'womens']];
const clinics60 = [
  ...DE_CITIES.map(([city, pc, lat, lng], i) => ({ id: `de${i}`, name: `Praxis ${city} ${i + 1}`, street: `Hauptstraße ${i + 1}`, city, postalCode: pc, country: 'DE', ...(i % 3 === 0 ? { geo: { lat, lng } } : {}), services: SERVICES[i % 5] })),
  ...AT_CITIES.map(([city, pc], i) => ({ id: `at${i}`, name: `Ordination ${city} ${i + 1}`, street: `Landstraße ${i + 1}`, city, postalCode: pc, country: 'AT', services: SERVICES[i % 5] })),
];
const BRIEFS = {
  rhein: { vertical: 'clinic', brand: { name: 'Meridian Praxisnetz' }, locales: ['de', 'en', 'tr'], requestUrl: 'https://termin.meridian-de.example/', emergencyNumber: '112', contact: { phone: '+49 30 0000 0000', address: addr('Hauptstraße 1', 'Berlin', '10115', 'DE') }, clinics: clinics60, providers: [{ name: 'Dr. med. Jana Becker', credentials: 'Fachärztin für Allgemeinmedizin', specialty: 'family', languages: ['de', 'en'], clinic: 'de0' }, { name: 'Dr. Mehmet Aydın', credentials: 'Facharzt für Kinder- und Jugendmedizin', specialty: 'pediatrics', languages: ['de', 'tr'], clinic: 'de1' }], nearby: true },
  seoul: { vertical: 'clinic', brand: { name: 'Meridian 의원' }, locales: ['ko', 'en'], requestUrl: 'https://yeyak.meridian-kr.example/', emergencyNumber: '119', contact: { phone: '+82 2 000 0000', address: addr('Teheran-ro 100', 'Seoul', '06134', 'KR') }, clinics: [{ id: 'gangnam', name: '강남', street: 'Teheran-ro 100', city: 'Seoul', postalCode: '06134', country: 'KR', services: ['family', 'dermatology'] }, { id: 'mapo', name: '마포', street: 'World Cup-ro 50', city: 'Seoul', postalCode: '04001', country: 'KR', services: ['family', 'pediatrics'] }, { id: 'haeundae', name: '해운대', street: 'Haeundaehaebyeon-ro 30', city: 'Busan', postalCode: '48094', country: 'KR', services: ['family', 'lab'] }], providers: [{ name: '김지현', credentials: '가정의학과 전문의', specialty: 'family', languages: ['ko', 'en'], clinic: 'gangnam' }], nearby: true },
  vik: { vertical: 'hotel', brand: { name: 'Aurelia Suðurland', tagline: 'Black-sand beach rooms under the Reynisfjall cliffs.' }, description: 'Northern lights from the hot pot in winter; puffins on Dyrhólaey in summer; Skógafoss and the glacier walk are forty minutes away.', locales: ['is', 'en'], currency: 'ISK', bookingUrl: 'https://book.aurelia-sudurland.example/', contact: { phone: '+354 400 0000', email: 'stay@aurelia-sudurland.example', address: addr('Víkurbraut 1', 'Vík', '870', 'IS') }, rooms: [{ type: 'cliff room', price: { from: 38000 }, sleeps: 2, sizeM2: 26 }, { type: 'glacier loft', price: { from: 61000 }, sleeps: 4, sizeM2: 48 }] },
};

const built = {};
async function build(name, brief = BRIEFS[name]) {
  if (built[name]) return built[name];
  const dir = join(ROOT, name);
  const t0 = Date.now();
  const { spec, report } = await briefToSpec(clone(brief), { imageDir: join(dir, 'img') });
  const out = join(dir, 'site');
  const b = await buildSite(clone(spec), { outDir: out, baseDir: join(dir, 'img') });
  built[name] = { spec, report, build: b, out, ms: Date.now() - t0 };
  return built[name];
}

// ── 1. form targets ─────────────────────────────────────────────────────────────────────────────────────────────────
const PRIVATE = [
  'https://127.0.0.1:8787/api/admin', 'https://10.0.0.5/', 'https://[::1]/', 'https://intake.local/', 'https://localhost/x', 'https://LOCALHOST./', 'https://api.localhost/',
  'https://svc.internal/', 'https://192.168.1.10/', 'https://172.16.0.1/', 'https://172.31.255.255/', 'https://169.254.169.254/latest', 'https://100.64.0.1/', 'https://100.127.255.254/',
  'https://0.0.0.0/', 'https://2130706433/', 'https://0x7f000001/', 'https://0177.0.0.1/', 'https://127.1/', 'https://0x0a.0.0.1/', 'https://3232235777/',
  'https://[::ffff:127.0.0.1]/', 'https://[::ffff:7f00:1]/', 'https://[::ffff:192.168.0.1]/', 'https://[::ffff:0a00:0001]/', 'https://[fe80::1]/', 'https://[fc00::1]/', 'https://[fd12:3456::1]/',
  'https://[::]/', 'https://[64:ff9b::a00:1]/', 'https://[2002:c0a8:101::1]/', 'https://intranet/', 'https://router.lan/', 'https://nas.home.arpa/',
  'http://appointments.example.com/', 'javascript:alert(1)', 'mailto:x@example.com', 'ftp://files.example.com/', 'https://user:pw@appointments.example.com/',
  'https://appointments.meridian-in.example/new?x="><svg onload=alert(1)>',
];
const PUBLIC = ['https://appointments.meridian-in.example/new', 'https://scheduling.example.com/request', 'https://8.8.8.8/', 'https://100.128.0.1/', 'https://172.32.0.1/', 'https://[2606:4700:4700::1111]/', 'https://book.aurelia-sudurland.example/?ref=a&b=c'];

test('publicUrlProblem refuses every loopback / private / link-local / CGNAT / local-only host and non-https scheme, naming the field', async () => {
  const { publicUrlProblem } = await import('../server/media/public-url.js');
  for (const u of PRIVATE) {
    const p = publicUrlProblem(u, 'requestUrl');
    assert.ok(p, `accepted: ${u}`);
    assert.match(p, /^requestUrl must be a public https:\/\/ URL/, u);
  }
  for (const u of PUBLIC) assert.equal(publicUrlProblem(u, 'bookingUrl'), null, u);
  assert.match(publicUrlProblem('https://127.0.0.1:8787/api/admin', 'requestUrl'), /loopback/);
  assert.match(publicUrlProblem('https://[::ffff:10.0.0.1]/', 'requestUrl'), /private/);
  assert.match(publicUrlProblem('https://100.64.0.1/', 'requestUrl'), /carrier-grade NAT/);
});

test('a clinic whose requestUrl is loopback previews but is refused at publish with the field name; a hotel bookingUrl on [::1] likewise', async () => {
  const { spec } = await build('seoul-loop', { ...BRIEFS.seoul, requestUrl: 'https://127.0.0.1:8787/api/admin' });
  const pp = publishProblems(spec);
  assert.ok(pp.some(p => /^requestUrl must be a public https:\/\/ URL: the host 127\.0\.0\.1 is loopback/.test(p) && /appointment request form/.test(p)), pp.join('\n'));
  const { spec: hs } = await build('vik-v6', { ...BRIEFS.vik, bookingUrl: 'https://[::ffff:192.168.1.1]/book' });
  assert.ok(publishProblems(hs).some(p => /^bookingUrl must be a public https:\/\/ URL/.test(p) && /booking form/.test(p)), publishProblems(hs).join('\n'));
  // a CMS edit that moves the form to a private host is caught too (publishProblems reads the spec, not the brief)
  const edited = clone(built.seoul ? built.seoul.spec : (await build('seoul')).spec);
  for (const p of edited.pages) for (const s of p.sections) if (s.type === 'requestForm') s.action = 'https://intake.internal/new';
  assert.ok(publishProblems(edited).some(p => /^requestUrl .*intake\.internal/.test(p)));
  assert.ok(!publishProblems((await build('seoul')).spec).some(p => /public https/.test(p)), 'the real receiver is fine');
});

// ── 2. accessible form errors ───────────────────────────────────────────────────────────────────────────────────────
test('the request form error strings exist in every interface language, never the English text outside English', () => {
  const keys = ['errSummary', 'errFieldRequired', 'errEmail', 'errPhone', 'errConsent', 'errDateMin'];
  for (const [code, table] of Object.entries(UI_STRINGS)) for (const k of keys) {
    assert.ok(typeof table[k] === 'string' && table[k].trim(), `${code}.${k} missing`);
    if (code !== 'en') assert.notEqual(table[k], UI_STRINGS.en[k], `${code}.${k} is English`);
  }
});

test('the request form markup: summary slot (role=alert), inline error slots, tel pattern, no novalidate in the HTML (no-JS keeps native checks)', async () => {
  const { out } = await build('seoul');
  const file = pagesIn(join(out, 'ko')).find(f => /<form[^>]*data-request/.test(readFileSync(f, 'utf8')));
  const html = readFileSync(file, 'utf8');
  const form = html.match(/<form class="bform" data-request[^>]*>/)[0];
  assert.ok(!/novalidate/i.test(form), form);
  assert.match(form, /data-err-field="필수 항목입니다\."/);
  assert.match(html, /<div class="err-summary" data-err-box role="alert" tabindex="-1" hidden><h3>다음 항목을 확인해 주세요:<\/h3>/);
  assert.match(html, /<input id="rq-[^"]+-phone" [^>]*type="tel"[^>]*pattern="/);
  assert.match(html, /<span class="field-err" id="rq-[^"]+-name-err" data-field-err hidden><\/span>/);
  assert.match(html, /<span class="field-err" id="rq-[^"]+-consent-err" data-field-err hidden><\/span>/);
});

test('in a browser (Seoul, ko): an empty submit focuses a Korean error summary linking to each field, marks fields aria-invalid with Korean inline messages, and sends nothing; a valid request is sent once', async () => {
  const { out } = await build('seoul');
  const file = pagesIn(join(out, 'ko')).find(f => /<form[^>]*data-request/.test(readFileSync(f, 'utf8')));
  const srv = await serveStatic(out);
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  try {
    const tab = await browser.newPage();
    const posts = [];
    await tab.setRequestInterception(true);
    tab.on('request', r => { if (r.url().startsWith('https://yeyak.meridian-kr.example')) { if (r.method() === 'POST') posts.push(r.postData() || ''); r.respond({ status: 200, contentType: 'text/plain', body: 'ok' }); } else r.continue(); });
    await tab.goto(srv.origin + webPath(out, file), { waitUntil: 'networkidle0' });
    assert.equal(await tab.$eval('form[data-request]', f => f.noValidate), true, 'the page script took over validation');
    await tab.click('form[data-request] button[type=submit]');
    await tab.waitForFunction(() => !document.querySelector('[data-err-box]').hidden);
    const st = await tab.evaluate(() => {
      const box = document.querySelector('[data-err-box]'), name = document.querySelector('input[id$="-name"]'), phone = document.querySelector('input[type=tel]'), consent = document.querySelector('input[type=checkbox][required]');
      const said = el => (el.getAttribute('aria-describedby') || '').split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' | ');
      return { focused: document.activeElement === box, role: box.getAttribute('role'), text: box.textContent, links: [...box.querySelectorAll('a')].map(a => a.getAttribute('href')), nameInvalid: name.getAttribute('aria-invalid'), phoneInvalid: phone.getAttribute('aria-invalid'), consentInvalid: consent.getAttribute('aria-invalid'), nameSaid: said(name), consentSaid: said(consent), nameId: name.id };
    });
    assert.equal(st.focused, true, 'focus moved to the summary');
    assert.equal(st.role, 'alert');
    assert.match(st.text, /다음 항목을 확인해 주세요/);
    assert.match(st.text, /필수 항목입니다/);
    assert.match(st.text, /요청을 보내려면 이 확인란을 선택하세요/);
    assert.ok(!/Please fill|fill out/i.test(st.text));
    assert.ok(st.links.includes(`#${st.nameId}`) && st.links.length >= 3, st.links.join());
    assert.equal(st.nameInvalid, 'true'); assert.equal(st.phoneInvalid, 'true'); assert.equal(st.consentInvalid, 'true');
    assert.match(st.nameSaid, /필수 항목입니다/);
    assert.match(st.consentSaid, /확인란/);
    // the summary link moves focus to its field
    await tab.click('[data-err-box] a');
    assert.equal(await tab.evaluate(() => document.activeElement.id), st.nameId);
    // a phone of letters gets the phone message; the fixed name clears its own error as it is typed
    await tab.type(`#${st.nameId}`, '김민수');
    assert.equal(await tab.$eval(`#${st.nameId}`, x => x.getAttribute('aria-invalid')), null);
    await tab.type('input[type=tel]', 'abc');
    await tab.click('form[data-request] button[type=submit]');
    await tab.waitForFunction(() => /전화번호/.test(document.querySelector('[data-err-box]').textContent));
    assert.match(await tab.evaluate(() => document.getElementById(document.querySelector('input[type=tel]').id + '-err').textContent), /전화번호를 숫자로 입력하세요/);
    assert.equal(posts.length, 0, 'nothing was sent while the form was invalid');
    // valid: Korean digits and punctuation, consent ticked → one POST (after the bot hold)
    await tab.$eval('input[type=tel]', x => { x.value = ''; });
    await tab.type('input[type=tel]', '010-1234-5678');
    await tab.click('input[type=checkbox][required]');
    await tab.click('form[data-request] button[type=submit]');
    await tab.waitForFunction(() => document.querySelector('[data-err-box]').hidden);
    for (let i = 0; i < 80 && !posts.length; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(posts.length, 1);
    assert.match(decodeURIComponent(posts[0]), /010-1234-5678/);
    // without JavaScript the browser's own validation stays on (no novalidate)
    const nojs = await browser.newPage();
    await nojs.setJavaScriptEnabled(false);
    await nojs.goto(srv.origin + webPath(out, file), { waitUntil: 'load' });
    assert.equal(await nojs.$eval('form[data-request]', f => f.noValidate), false);
  } finally { await browser.close(); await srv.close?.(); }
});

// ── 3. Korean particles ─────────────────────────────────────────────────────────────────────────────────────────────
const PARTICLE_AFTER_VAR = /\{(\w+)\}(이|가|은|는|을|를|와|과|으로|로)(?!\()/u;
test('no Korean line puts a fixed batchim-dependent particle after a placeholder (starter, UI and spec phrases)', () => {
  const bad = [];
  for (const [k, v] of STARTER_LINES.ko || []) if (PARTICLE_AFTER_VAR.test(v)) bad.push(`starter ${k}: ${v}`);
  for (const [k, v] of Object.entries(UI_STRINGS.ko)) if (typeof v === 'string' && PARTICLE_AFTER_VAR.test(v)) bad.push(`ui ${k}: ${v}`);
  for (const f of ['site-spec.js', 'site-builder.js', 'site-ui-strings.js', 'site-starter-i18n.js', 'emergency-numbers.js']) {
    for (const m of readFileSync(new URL(`../server/media/${f}`, import.meta.url), 'utf8').matchAll(/ko: '([^']*)'/g)) if (PARTICLE_AFTER_VAR.test(m[1])) bad.push(`${f}: ${m[1]}`);
  }
  assert.deepEqual(bad, []);
});

test('every Korean line with a placeholder reads right for names with and without a final consonant', () => {
  const samples = [
    { v: 'Meridian 의원', 이가: '이', 은는: '은', 을를: '을', 과와: '과', 로: '으로' },   // 원: ㄴ
    { v: '서울 치과', 이가: '가', 은는: '는', 을를: '를', 과와: '와', 로: '로' },         // 과: none
    { v: '한결', 이가: '이', 은는: '은', 을를: '을', 과와: '과', 로: '로' },              // 결: ㄹ takes 로
    { v: 'Aurelia', 이가: '가', 은는: '는', 을를: '를', 과와: '와', 로: '로' },
    { v: 'Meridian Clinic', 이가: '이', 은는: '은', 을를: '을', 과와: '과', 로: '으로' },
    { v: '한국어 및 영어', 이가: '가', 은는: '는', 을를: '를', 과와: '와', 로: '로' },
  ];
  const lines = [...(STARTER_LINES.ko || new Map()).values()].filter(v => /\{\w+\}/.test(v));
  assert.ok(lines.length > 10);
  let checked = 0;
  for (const line of lines) for (const s of samples) {
    const out = uiStrings.koParticles(line.replace(/\{\w+\}/g, s.v));
    assert.ok(!/이\(가\)|은\(는\)|을\(를\)|과\(와\)|\(으\)로/.test(out), out);
    for (const m of line.matchAll(/\{\w+\}(이\(가\)|은\(는\)|을\(를\)|과\(와\)|\(으\)로)/g)) {
      const want = { '이(가)': s.이가, '은(는)': s.은는, '을(를)': s.을를, '과(와)': s.과와, '(으)로': s.로 }[m[1]];
      assert.ok(out.includes(s.v + want), `${line} with ${s.v}: ${out}`);
      checked++;
    }
  }
  assert.ok(checked >= 7 * samples.length, `checked ${checked}`);
});

test('the Seoul pages: "Meridian 의원이 … 동의합니다" in the consent label, "Meridian 의원은", never 의원가 / 의원는 / 의원로; a brand without batchim keeps 가 / 는', async () => {
  const { out, spec } = await build('seoul');
  const ko = pagesIn(join(out, 'ko')).map(f => readFileSync(f, 'utf8')).join('\n');
  for (const wrong of ['의원가 ', '의원는 ', '의원로 ']) assert.ok(!ko.includes(wrong), wrong);
  assert.match(ko, /<label for="rq-[^"]+-consent">Meridian 의원이 이 요청과 관련하여 저에게 연락하는 데 동의합니다\.<\/label>/);
  assert.match(ko, /Meridian 의원은 /);
  const consent = s => s.pages.flatMap(p => p.sections).find(x => x.type === 'requestForm').consent.ko;
  assert.match(consent(spec), /^Meridian 의원이 /);
  const { spec: s2 } = await briefToSpec(clone({ ...BRIEFS.seoul, brand: { name: '서울 치과' } }), { imageDir: join(ROOT, 'seoul-chigwa', 'img') });
  assert.match(consent(s2), /^서울 치과가 /);
});

// ── 4. scale: 60 clinics across Germany and Austria ─────────────────────────────────────────────────────────────────
test('rhein (60 clinics, DE + AT): brief to built site in under 60 s, under 3 MB, one shared drawing per few clinics', async () => {
  const { ms, out } = await build('rhein');
  const bytes = filesIn(out).reduce((a, f) => a + statSync(f).size, 0);
  assert.ok(ms <= 60000, `took ${ms} ms`);
  assert.ok(bytes < 3 * 1024 * 1024, `${Math.round(bytes / 1024)} KB`);
  const imgs = new Set(built.rhein.spec.pages.flatMap(p => p.sections).filter(s => s.type === 'clinicFinder').flatMap(s => s.items.map(c => c.image.src)));
  assert.ok(imgs.size <= 12, `${imgs.size} distinct clinic drawings`);
  // each clinic keeps its own alt text
  const finder = built.rhein.spec.pages.flatMap(p => p.sections).find(s => s.type === 'clinicFinder');
  assert.match(JSON.stringify(finder.items.at(-1).image.alt), /St\. Pölten/);
});

test('rhein: the 60 opening-hours samples are one publish line naming every clinic (not 60), and the Review list groups them', async () => {
  const { spec } = await build('rhein');
  const pp = publishProblems(spec);
  const hours = pp.filter(p => /opening hours/.test(p));
  assert.equal(hours.length, 1, hours.join('\n'));
  assert.match(hours[0], /on 60 items/);
  assert.match(hours[0], /Praxis Berlin 1,/);
  assert.match(hours[0], /Ordination St\. Pölten 10/);
  assert.ok(pp.length <= 12, `${pp.length} lines:\n${pp.join('\n')}`);
});

test('rhein: Austria\'s 144 is shown with Germany\'s 112 (from the table), in the footer and the request notice', async () => {
  const { out } = await build('rhein');
  const de = readFileSync(join(out, 'de', 'index.html'), 'utf8');
  assert.match(de, /112 \(Deutschland\)/);
  assert.match(de, /144 oder 112 \(Österreich\)/);
  const req = pagesIn(join(out, 'de')).map(f => readFileSync(f, 'utf8')).find(h => /<form[^>]*data-request/.test(h));
  assert.match(req, /Im Notfall rufen Sie 112 \(Deutschland\); 144 oder 112 \(Österreich\) an/);
  const en = readFileSync(join(out, 'en', 'index.html'), 'utf8');
  assert.match(en, /144 or 112 \(Austria\)/);
});

test('in a browser (rhein, de): 1010 and A-1010 sort Vienna first, 10117 / D-10117 / full-width １０１１７ sort Berlin first, 99999 is refused with the usual order', async () => {
  const { out } = await build('rhein');
  const file = pagesIn(join(out, 'de')).find(f => /<form[^>]*data-finder-near/.test(readFileSync(f, 'utf8')));
  const html = readFileSync(file, 'utf8');
  assert.match(html, /data-more="[^"]*&quot;cc&quot;:&quot;at&quot;/);
  assert.ok(!/data-clinic[^>]*id="clinic-at0"[^>]*>/.test(html) || /id="clinic-at0"[^>]*data-lat=/.test(html), 'Austrian clinics are placed');
  const srv = await serveStatic(out);
  const browser = await puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
  try {
    const tab = await browser.newPage();
    await tab.goto(srv.origin + webPath(out, file), { waitUntil: 'networkidle0' });
    const ids = () => tab.$$eval('[data-clinic]', ls => ls.map(l => l.id.replace('clinic-', '')));
    const dist = id => tab.$eval(`#clinic-${id} [data-dist]`, d => d.textContent.trim());
    const status = () => tab.$eval('[data-finder-status]', s => s.textContent);
    const usual = await ids();
    const submit = async code => {
      await tab.$eval('[data-finder-near] input', (i, v) => { i.value = v; }, code);
      await tab.$eval('[data-finder-status]', s => { s.textContent = ''; });
      await tab.$eval('[data-finder-near]', f => f.requestSubmit());
      await tab.waitForFunction(() => document.querySelector('[data-finder-status]').textContent.length > 0);
    };
    for (const code of ['1010', 'A-1010', 'a-1010']) {
      await submit(code);
      const o = await ids();
      assert.deepEqual(o.slice(0, 2).sort(), ['at0', 'at1'], `${code}: ${o.slice(0, 5)}`);
      assert.match(await dist('at2'), /km/, 'Graz has a distance');
      assert.match(await status(), /1010/);
    }
    for (const code of ['10117', 'D-10117', '１０１１７', ' 10 117 ']) {
      await submit(code);
      const o = await ids();
      assert.ok(['de0', 'de1', 'de2'].includes(o[0]), `${code}: ${o.slice(0, 5)}`);
      assert.match(await status(), /10117/, code);
      assert.match(await dist('at0'), /km/, 'Vienna has a distance from Berlin too');
    }
    await submit('99999');
    assert.deepEqual(await ids(), usual, '99999: the usual order is back');
    const unknown = await tab.$eval('[data-finder-near]', f => f.getAttribute('data-unknown'));
    assert.equal(await status(), unknown.replace('{zip}', '99999'));
    assert.deepEqual((await tab.$$eval('[data-clinic] [data-dist]', ds => ds.map(d => d.textContent.trim()))).filter(Boolean), []);
    await submit('0999');
    assert.deepEqual(await ids(), usual, 'an Austrian code below 1010 is unknown too');
  } finally { await browser.close(); await srv.close?.(); }
});

test('the Site CMS review list shows one "Confirm all" line per sample field across clinics, and confirming it clears every clinic', async () => {
  const { importSite, getSite, confirmPlaceholder } = await import('../server/site-cms/index.js');
  const { spec } = await build('seoul');
  importSite('r19-group', clone(spec), { baseDir: join(ROOT, 'seoul', 'img'), fromBrief: true });
  const review = getSite('r19-group').review;
  const groups = review.filter(r => r.kind === 'placeholder' && r.group && r.field === 'hours');
  assert.equal(groups.length, 1, JSON.stringify(review.filter(r => r.kind === 'placeholder')));
  assert.equal(groups[0].items.length, 3);
  assert.ok(groups[0].items.every(x => x.collection === 'clinics'));
  assert.ok(!review.some(r => r.kind === 'placeholder' && !r.group && r.fields.includes('hours')), 'no per-clinic hours lines left');
  const res = confirmPlaceholder('r19-group', { field: 'hours', items: groups[0].items }, { by: 'test' });
  assert.equal(res.confirmed.length, 3);
  assert.ok(!getSite('r19-group').review.some(r => r.kind === 'placeholder' && r.fields.includes('hours')));
  assert.throws(() => confirmPlaceholder('r19-group', { items: groups[0].items }), /names the field/);
});
