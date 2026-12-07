// Staff CMS: collections in SQLite → preview rebuild → publish (gate + pending deploy) → approval → live + receipt.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { db } from '../server/db.js';
import { assembleSpec, createClinicSite, getSite, installSiteCmsRoutes, saveItem } from '../server/site-cms/index.js';
import { SITES_ROOT, verifyDeploy } from '../server/deploy-site/index.js';

const SLUG = 'cms-harbor';
let server, base;
before(async () => {
  await createClinicSite(SLUG, { name: 'Harbor Health', city: 'Port Alder', region: 'OR', requestUrl: 'https://scheduling.harbor.example/request', baseUrl: 'https://www.harbor.example' });
  const app = express(); app.use(express.json()); installSiteCmsRoutes(app);
  app.use((e, _q, res, _n) => res.status(500).json({ error: e.message }));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());
const call = (method, p, b) => fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(async r => ({ status: r.status, headers: r.headers, body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text() }));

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
  assert.equal((await call('POST', `/api/sites/cms/${SLUG}/publish/${pub.body.deploy.id}/approve`, {})).status, 400, 'an approver is required');
  const ok = await call('POST', `/api/sites/cms/${SLUG}/publish/${pub.body.deploy.id}/approve`, { approver: 'Dana (practice manager)' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, 'deployed');
  assert.match(readFileSync(join(live, 'en', 'find-a-clinic', 'index.html'), 'utf8'), /\+1 555 010 7777/);
  assert.match(readFileSync(join(live, 'en', 'our-clinicians', 'index.html'), 'utf8'), /teenagers on Saturdays/);
  const v = verifyDeploy(pub.body.deploy.id);
  assert.equal(v.ok, true); assert.equal(JSON.parse(ok.body.deliverable).approver, 'Dana (practice manager)');
  assert.equal(getSite(SLUG).live.id, pub.body.deploy.id);
});
