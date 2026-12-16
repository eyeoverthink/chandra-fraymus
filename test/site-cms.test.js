// Staff CMS: collections in SQLite → preview rebuild → publish (gate + pending deploy) → approval → live + receipt.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { db } from '../server/db.js';
import { assembleSpec, createClinicSite, getSite, installSiteCmsRoutes, resolveShare, saveItem, siteDir, updateSection } from '../server/site-cms/index.js';
import { SITES_ROOT, verifyDeploy } from '../server/deploy-site/index.js';
import { apiScopeFor } from '../server/mcp/auth.js';

const SLUG = 'cms-harbor';
let server, base, FIRST_RELEASE;
before(async () => {
  await createClinicSite(SLUG, { name: 'Harbor Health', city: 'Port Alder', region: 'OR', requestUrl: 'https://scheduling.harbor-demo.com/request', baseUrl: 'https://www.harbor-health-clinics.com', email: 'appointments@harbor-health-clinics.com' });   // round 22: a reserved site address blocks publishing
  const app = express(); app.use(express.json({ limit: '6mb' }));
  app.use((req, _res, next) => { if (req.headers['x-test-principal']) req.principal = { name: req.headers['x-test-principal'] }; next(); });
  installSiteCmsRoutes(app);
  app.use((e, _q, res, _n) => res.status(500).json({ error: e.message }));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());
const call = (method, p, b, h = {}) => fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...h }, body: b ? JSON.stringify(b) : undefined }).then(async r => ({ status: r.status, headers: r.headers, body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text() }));

test('a site is stored as collections keyed by slug; sections point at collections instead of copying items', () => {
  const s = getSite(SLUG);
  assert.equal(s.collections.pages.length, 4); assert.equal(s.collections.clinics.length, 2); assert.equal(s.collections.providers.length, 2);
  const stored = db.prepare("SELECT data FROM site_cms_items WHERE site = ? AND collection = 'pages' AND id = 'providers'").get(SLUG);
  const sec = JSON.parse(stored.data).sections.find(x => x.type === 'providers');
  assert.equal(sec.source, 'providers'); assert.equal(sec.items, undefined);
  assert.equal(assembleSpec(SLUG).pages[2].sections[1].items.length, 2);
  // the items table has its (site, collection, position) index
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_site_cms_items_order'").get());
});

test('edit a provider → the preview rebuild shows it; the preview is framable by the panel only', async () => {
  const p = getSite(SLUG).collections.providers.find(x => x.id === 'dr-cole');
  const r = await call('PUT', `/api/sites/cms/${SLUG}/providers/dr-cole`, { data: { ...p.data, bio: { en: 'Pediatrician; now also sees teenagers on Saturdays.', es: 'Pediatra; ahora también atiende a adolescentes los sábados.' }, languages: ['en', 'es'] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const bad = await call('PUT', `/api/sites/cms/${SLUG}/clinics/broken`, { data: { name: 'No address' } });
  assert.equal(bad.status, 400); assert.match(bad.body.error, /address/);
  const pv = await call('POST', `/api/sites/cms/${SLUG}/preview`);
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  const en = await call('GET', `/api/sites/cms/${SLUG}/preview/en/our-clinicians/`);
  assert.equal(en.status, 200);
  assert.match(en.body, /now also sees teenagers on Saturdays/);
  assert.match(en.body, /id="provider-dr-cole"[\s\S]*?<dt>Languages<\/dt><dd>English, Spanish<\/dd>/);
  assert.match((await call('GET', `/api/sites/cms/${SLUG}/preview/es/profesionales/`)).body, /adolescentes los sábados/);
  assert.equal(en.headers.get('x-frame-options'), 'SAMEORIGIN'); assert.match(en.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.equal((await call('GET', `/api/sites/cms/${SLUG}/preview/../../../package.json`)).status === 200, false);
  // collection edits persist: one row, not a copy per page
  assert.equal(db.prepare("SELECT COUNT(*) n FROM site_cms_items WHERE site = ? AND collection = 'providers'").get(SLUG).n, 2);
});

test('publish rebuilds and gates, but nothing goes live until a person approves; approval writes the site and a receipt', async () => {
  const live = join(SITES_ROOT, SLUG);
  saveItem(SLUG, 'clinics', 'north', { ...getSite(SLUG).collections.clinics.find(c => c.id === 'north').data, phone: '+1 555 010 7777' }, { by: 'staff:test' });
  const pub = await call('POST', `/api/sites/cms/${SLUG}/publish`, { lighthouse: false });   // axe + no-JS gate (Lighthouse is the route default)
  assert.equal(pub.status, 201, JSON.stringify(pub.body));
  assert.equal(pub.body.gate.ok, true); assert.equal(pub.body.gate.axe.serious + pub.body.gate.axe.critical, 0);
  assert.equal(pub.body.deploy.status, 'pending');
  assert.ok(!existsSync(join(live, 'index.html')), 'not live before approval');
  assert.equal(getSite(SLUG).pending.id, pub.body.deploy.id);
  // the approver is the authenticated principal (a test header stands in for a verified token); a body name is ignored
  const ok = await call('POST', `/api/sites/cms/${SLUG}/publish/${pub.body.deploy.id}/approve`, { approver: 'Mallory (not signed in)' }, { 'x-test-principal': 'dana@harbor' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, 'deployed');
  assert.match(readFileSync(join(live, 'en', 'find-a-clinic', 'index.html'), 'utf8'), /\+1 555 010 7777/);
  assert.match(readFileSync(join(live, 'en', 'our-clinicians', 'index.html'), 'utf8'), /teenagers on Saturdays/);
  const v = verifyDeploy(pub.body.deploy.id);
  const rec = JSON.parse(ok.body.deliverable);
  assert.equal(v.ok, true); assert.equal(rec.approver, 'dana@harbor');
  // the gate that let this build through is inside the signed statement
  assert.equal(rec.gate.ok, true); assert.equal(rec.gate.pages, 13);   // round 23: 9 + a page per clinic and language (2 × 2) assert.equal(rec.gate.axe.serious + rec.gate.axe.critical, 0); assert.match(rec.gate.sha256, /^[0-9a-f]{64}$/);
  assert.match(rec.site.siteJsonSha256, /^[0-9a-f]{64}$/);
  assert.equal(getSite(SLUG).live.id, pub.body.deploy.id);
  FIRST_RELEASE = pub.body.deploy.id;
});

test('admin scope: CMS import, deletes, rollback and share links; section edits, uploads and previews stay run', () => {
  assert.equal(apiScopeFor('POST', '/api/sites/cms'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/sites/cms/'), 'admin');
  assert.equal(apiScopeFor('DELETE', '/api/sites/cms/s1/clinics/north'), 'admin');
  assert.equal(apiScopeFor('DELETE', '/api/sites/cms/s1/pages/home/sections/faq'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/sites/cms/s1/releases/sd-1/rollback'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/sites/cms/s1/shares'), 'admin');
  assert.equal(apiScopeFor('DELETE', '/api/sites/cms/s1/shares/abc'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/sites/cms/s1/publish/sd-1/approve'), 'admin');
  assert.equal(apiScopeFor('PUT', '/api/sites/cms/s1/clinics/north'), 'run');
  assert.equal(apiScopeFor('PATCH', '/api/sites/cms/s1/pages/home/sections/intro'), 'run');
  assert.equal(apiScopeFor('POST', '/api/sites/cms/s1/images'), 'run');
  assert.equal(apiScopeFor('POST', '/api/sites/cms/s1/preview'), 'run');
  assert.equal(apiScopeFor('GET', '/api/sites/cms/s1'), 'read');
});

test('pages: edit a section text per locale, add, reorder and remove sections from the typed set; the preview shows it', async () => {
  const home = getSite(SLUG).collections.pages.find(p => p.id === 'home').data;
  assert.deepEqual(home.sections.map(s => s.id), ['top', 'intro']);
  let r = await call('PATCH', `/api/sites/cms/${SLUG}/pages/home/sections/intro`, { set: { 'title.es': 'Un equipo, dos clínicas, un expediente', 'cta.label.en': 'Find your clinic' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  for (const [set, re] of [[{ 'action': 'https://evil.example' }, /not an editable field/], [{ 'title.de': 'x' }, /de is not one of this site's locales/], [{ 'title.en': 42 }, /text must be a string/]]) {
    const bad = await call('PATCH', `/api/sites/cms/${SLUG}/pages/home/sections/intro`, { set });
    assert.equal(bad.status, 400); assert.match(`${bad.body.error} ${bad.body.detail || ''}`, re);   // round 20 review: developer wording lives in detail
  }
  const src = await call('PATCH', `/api/sites/cms/${SLUG}/pages/clinics/sections/clinics`, { set: { 'items[0].name.en': 'x' } });
  assert.match(src.body.detail, /lists the clinics collection: edit it in the clinics tab/);   // round 20 review: developer wording lives in detail
  assert.match(src.body.error, /edited in the clinics tab/);
  r = await call('POST', `/api/sites/cms/${SLUG}/pages/home/sections`, { type: 'faq', after: 'top', data: { title: { en: 'Questions', es: 'Preguntas' }, items: [{ q: { en: 'Do you take walk-ins?', es: '¿Atienden sin cita?' }, a: { en: 'Yes, mornings.', es: 'Sí, por la mañana.' } }] } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body.page.sections.map(s => s.id), ['top', 'faq', 'intro']);
  assert.equal((await call('POST', `/api/sites/cms/${SLUG}/pages/home/sections`, { type: 'requestForm' })).status, 400, 'a request form is not in the addable set');
  r = await call('PATCH', `/api/sites/cms/${SLUG}/pages/home/sections/faq`, { set: { 'items[0].a.es': 'Sí, de lunes a viernes por la mañana.' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await call('POST', `/api/sites/cms/${SLUG}/pages/home/order`, { order: ['faq', 'top', 'intro'] })).status, 400, 'the hero stays first');
  r = await call('POST', `/api/sites/cms/${SLUG}/pages/home/order`, { order: ['top', 'intro', 'faq'] });
  assert.deepEqual(r.body.page.sections.map(s => s.id), ['top', 'intro', 'faq']);
  assert.equal((await call('DELETE', `/api/sites/cms/${SLUG}/pages/home/sections/top`)).status, 400, 'a page keeps its hero');
  const pv = await call('POST', `/api/sites/cms/${SLUG}/preview`);
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  const es = (await call('GET', `/api/sites/cms/${SLUG}/preview/es/`)).body;
  assert.match(es, /Un equipo, dos clínicas, un expediente/); assert.match(es, /Sí, de lunes a viernes por la mañana\./);
  assert.ok(es.indexOf('id="intro"') < es.indexOf('id="faq"'));
  assert.match((await call('GET', `/api/sites/cms/${SLUG}/preview/en/`)).body, />Find your clinic</);
  // a section added with a missing language does not build, and says which string
  await call('POST', `/api/sites/cms/${SLUG}/pages/home/sections`, { type: 'cta', data: { title: { en: 'Call us' } } });
  const fail = await call('POST', `/api/sites/cms/${SLUG}/preview`);
  assert.equal(fail.status, 422); assert.ok(fail.body.problems.some(p => /sections\[3\]\.title: no text for "es"/.test(p)), JSON.stringify(fail.body.problems));
  assert.equal((await call('DELETE', `/api/sites/cms/${SLUG}/pages/home/sections/cta`)).status, 200);
});

test('machine translations show up for review; saving the text marks it reviewed', () => {
  const home = getSite(SLUG).collections.pages.find(p => p.id === 'home').data;
  home.sections.find(s => s.id === 'intro').text.es = { text: 'Su expediente le sigue.', needsReview: true };
  saveItem(SLUG, 'pages', 'home', home, { by: 'translator' });
  // round 24: the starter's drawings are placeholder art, so a non-blocking "no real photos yet" line leads the list
  assert.deepEqual(getSite(SLUG).review.filter(x => x.kind !== 'photos').map(x => `${x.collection}/${x.id}:${x.path}`), ['pages/home:sections[1].text.es']);
  updateSection(SLUG, 'home', 'intro', { 'text.es': 'Su expediente le acompaña entre nuestras clínicas.' }, { by: 'dana' });
  assert.equal(getSite(SLUG).review.filter(x => x.kind !== 'photos').length, 0);
});

test('images: type, size and alt text are checked; an upload lands in the media folder and can be used in a section', async () => {
  const sharp = (await import('sharp')).default;
  const png = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#2a6f66' } }).png().toBuffer();
  const up = b => call('POST', `/api/sites/cms/${SLUG}/images`, b);
  assert.match((await up({ name: 'a.png', mime: 'image/png', data: png.toString('base64') })).body.error, /alt text is required/);
  assert.match((await up({ name: 'a.png', mime: 'image/png', data: png.toString('base64'), alt: { en: 'Waiting room' } })).body.error, /alt text is missing for es/);
  assert.match((await up({ name: 'a.gif', mime: 'image/gif', data: png.toString('base64'), alt: { en: 'x', es: 'x' } })).body.error, /image\/jpeg or image\/png/);
  assert.match((await up({ name: 'a.png', mime: 'image/png', data: Buffer.from('<svg onload=alert(1)>').toString('base64'), alt: { en: 'x', es: 'x' } })).body.error, /image refused/);
  const ok = await up({ name: 'Waiting Room.png', mime: 'image/png', data: png.toString('base64'), alt: { en: 'The waiting room at Harbor North', es: 'La sala de espera de Harbor Norte' } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.match(ok.body.src, /^waiting-room-[0-9a-f]{10}\.png$/); assert.equal(ok.body.width, 1200);
  assert.ok(existsSync(join(siteDir(SLUG), 'media', ok.body.src)));
  assert.equal(getSite(SLUG).images[0].src, ok.body.src);
  assert.equal((await call('PATCH', `/api/sites/cms/${SLUG}/pages/home/sections/intro`, { set: { image: { src: 'not-uploaded.png' } } })).status, 400);
  const use = await call('PATCH', `/api/sites/cms/${SLUG}/pages/home/sections/intro`, { set: { image: { src: ok.body.src } } });
  assert.equal(use.status, 200, JSON.stringify(use.body));
  assert.deepEqual(use.body.page.sections.find(s => s.id === 'intro').image.alt, { en: 'The waiting room at Harbor North', es: 'La sala de espera de Harbor Norte' });
  assert.equal((await call('POST', `/api/sites/cms/${SLUG}/preview`)).status, 200);
  const es = (await call('GET', `/api/sites/cms/${SLUG}/preview/es/`)).body;
  assert.match(es, /<img src="[^"]*waiting-room-[0-9a-f]{10}-[0-9a-f]{8}-800\.webp"[^>]*alt="La sala de espera de Harbor Norte"/);
  assert.equal((await fetch(`${base}/api/sites/cms/${SLUG}/media/${ok.body.src}`)).status, 200);
  assert.equal((await fetch(`${base}/api/sites/cms/${SLUG}/media/..%2F..%2Fsite.json`)).status === 200, false);
});

test('share links: signed, expiring, read-only snapshots; a tampered or revoked link is refused', async () => {
  const s = await call('POST', `/api/sites/cms/${SLUG}/shares`, { hours: 2 }, { 'x-test-principal': 'dana@harbor' });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.match(s.body.url, /^\/site-share\/[a-f0-9]{16}\.[a-z0-9]+\.[A-Za-z0-9_-]{43}\/$/);
  const page = await fetch(`${base}${s.body.url}es/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /La sala de espera de Harbor Norte/);
  assert.match(page.headers.get('content-security-policy'), /form-action 'none'/); assert.match(page.headers.get('content-security-policy'), /sandbox/);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
  // a snapshot: later edits do not leak into a link already sent
  await call('PATCH', `/api/sites/cms/${SLUG}/pages/home/sections/intro`, { set: { 'title.en': 'Changed after sharing' } });
  await call('POST', `/api/sites/cms/${SLUG}/preview`);
  assert.doesNotMatch(await (await fetch(`${base}${s.body.url}en/`)).text(), /Changed after sharing/);
  const [id, exp, sig] = s.body.token.split('.');
  const flip = sig[0] === 'A' ? 'B' : 'A';
  assert.equal((await fetch(`${base}/site-share/${id}.${exp}.${flip}${sig.slice(1)}/`)).status, 404, 'tampered signature');
  assert.equal((await fetch(`${base}/site-share/${id}.${(parseInt(exp, 36) + 3600_000).toString(36)}.${sig}/`)).status, 404, 'extended expiry');
  assert.ok(resolveShare(s.body.token));
  assert.equal(resolveShare(s.body.token, s.body.expiresAt + 1), null, 'expired');
  assert.equal((await call('POST', `/api/sites/cms/${SLUG}/shares`, { hours: 24 * 365 })).status, 400);
  assert.equal((await call('DELETE', `/api/sites/cms/${SLUG}/shares/${id}`)).status, 200);
  assert.equal((await fetch(`${base}${s.body.url}`)).status, 404, 'revoked');
  assert.equal(getSite(SLUG).shares.find(x => x.id === id).active, false);
});

test('rollback: an earlier release goes back live only after approval, with its own receipt', async () => {
  const live = join(SITES_ROOT, SLUG);
  const pub = await call('POST', `/api/sites/cms/${SLUG}/publish`, { lighthouse: false });
  assert.equal(pub.status, 201, JSON.stringify(pub.body));
  await call('POST', `/api/sites/cms/${SLUG}/publish/${pub.body.deploy.id}/approve`, {});
  assert.match(readFileSync(join(live, 'en', 'index.html'), 'utf8'), /Changed after sharing/);
  const rel = getSite(SLUG).releases;
  assert.deepEqual(rel.map(r => r.deployId), [pub.body.deploy.id, FIRST_RELEASE]); assert.equal(rel[0].live, true); assert.equal(rel[1].available, true);
  const rb = await call('POST', `/api/sites/cms/${SLUG}/releases/${FIRST_RELEASE}/rollback`, {});
  assert.equal(rb.status, 201, JSON.stringify(rb.body));
  assert.equal(rb.body.status, 'pending'); assert.equal(rb.body.meta.rollbackOf, FIRST_RELEASE);
  assert.match(readFileSync(join(live, 'en', 'index.html'), 'utf8'), /Changed after sharing/, 'nothing changes before approval');
  assert.equal((await call('POST', `/api/sites/cms/${SLUG}/releases/${FIRST_RELEASE}/rollback`, {})).status, 409, 'one pending request at a time');
  const ok = await call('POST', `/api/sites/cms/${SLUG}/publish/${rb.body.id}/approve`, {}, { 'x-test-principal': 'dana@harbor' });
  assert.equal(ok.body.status, 'deployed');
  assert.doesNotMatch(readFileSync(join(live, 'en', 'index.html'), 'utf8'), /Changed after sharing/);
  const rec = JSON.parse(ok.body.deliverable);
  assert.equal(rec.rollbackOf, FIRST_RELEASE); assert.equal(rec.approver, 'dana@harbor'); assert.equal(rec.gate.ok, true);
  assert.equal(verifyDeploy(rb.body.id).ok, true);
  assert.equal(getSite(SLUG).releases[0].rollbackOf, FIRST_RELEASE);
});

test('hotel group from a brief: properties are a collection; editing one shows in the booking picker', async () => {
  const brief = { vertical: 'hospitality', brand: { name: 'Aurelia' }, locales: ['en', 'fr'], bookingUrl: 'https://reservations.aurelia-demo.com/a', contact: { address: { street: 'Via del Mare 12', city: 'Positano', country: 'IT' } }, properties: [{ id: 'positano', name: 'Aurelia Positano', city: 'Positano', country: 'IT' }, { id: 'paris', name: 'Aurelia Paris', city: 'Paris', country: 'FR' }] };
  const r = await call('POST', '/api/sites/cms', { slug: 'cms-aurelia', brief });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.collections.properties.length, 2); assert.equal(r.body.brief.vertical, 'hospitality');
  const paris = r.body.collections.properties.find(p => p.id === 'paris');
  assert.equal((await call('PUT', '/api/sites/cms/cms-aurelia/properties/paris', { data: { ...paris.data, name: 'Aurelia Saint-Germain' } })).status, 200);
  assert.equal((await call('POST', '/api/sites/cms/cms-aurelia/preview')).status, 200);
  assert.match((await call('GET', '/api/sites/cms/cms-aurelia/preview/fr/reserver/')).body, /<option value="PARIS">Aurelia Saint-Germain — Paris<\/option>/);
});
