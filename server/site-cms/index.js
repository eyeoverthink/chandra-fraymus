// Staff CMS for built sites (first version): site content lives as collections in SQLite, keyed by site slug.
//
//   site_cms_sites  (slug) → the spec without pages/clinics/providers, and where its images resolve
//   site_cms_items  (site, collection, id) → one row per page, clinic or provider (JSON), ordered by position
//
// A clinicFinder section in a page holds { source: 'clinics' } instead of items, a providers section
// { source: 'providers' }; assembleSpec() puts the collections back, so staff edit a clinic once and every page
// that lists clinics shows the change. Both tables are CREATE IF NOT EXISTS (additive; no scan of existing data).
//
//   preview(slug)  → rebuild into data/site-cms/<slug>/preview (served by GET /api/sites/cms/<slug>/preview/…)
//   publish(slug)  → rebuild into a fresh release folder, run the quality gate, and open a PENDING deploy to
//                    data/sites/<slug> (served at /sites/<slug>/). Nothing goes live until a person approves the
//                    deploy (server/deploy-site): the approval writes the files and a signed receipt.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, isAbsolute } from 'node:path';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';
import { buildSite, defaultClinicSpec, runQualityGate } from '../media/site-builder.js';
import { withSitesSandbox } from '../sites-sandbox.js';
import { approveDeploy, DeployError, getDeploy, listDeploys, rejectDeploy, requestDeploy, SITES_ROOT } from '../deploy-site/index.js';

export const CMS_ROOT = join(DATA_DIR, 'site-cms');
export const COLLECTIONS = ['pages', 'clinics', 'providers'];
const SOURCE_OF = { clinicFinder: 'clinics', providers: 'providers' };

db.exec(`CREATE TABLE IF NOT EXISTS site_cms_sites (slug TEXT PRIMARY KEY, spec TEXT NOT NULL, base_dir TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS site_cms_items (site TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL, updated_by TEXT, PRIMARY KEY (site, collection, id));
CREATE INDEX IF NOT EXISTS idx_site_cms_items_order ON site_cms_items(site, collection, position);`);

const slugOf = s => String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const idOf = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const first = v => (typeof v === 'string' ? v : v && typeof v === 'object' ? Object.values(v)[0] : '');
const err = (m, s = 400) => new DeployError(m, s);
export const siteDir = slug => join(CMS_ROOT, slugOf(slug));

function siteRow(slug) {
  const r = db.prepare('SELECT * FROM site_cms_sites WHERE slug = ?').get(slugOf(slug));
  if (!r) throw err(`no CMS site ${slug}`, 404);
  return r;
}

/** Split a full site spec into the base spec + pages/clinics/providers rows (replaces what the site had). */
export function importSite(slug, spec, { baseDir, by = 'import' } = {}) {
  slug = slugOf(slug);
  if (!slug) throw err('slug is required');
  if (!spec?.pages?.length) throw err('spec.pages is required');
  const base = JSON.parse(JSON.stringify(spec));
  const pages = base.pages; delete base.pages;
  const coll = { clinics: [], providers: [] };
  for (const p of pages) for (const s of p.sections || []) {
    const c = SOURCE_OF[s.type];
    if (!c) continue;
    for (const it of s.items || []) {
      if (it.photo && !it.image) { it.image = it.photo; delete it.photo; }
      it.id = idOf(it.id || first(it.name));
      if (!coll[c].some(x => x.id === it.id)) coll[c].push(it);
    }
    delete s.items; s.source = c;
  }
  const t = Date.now();
  db.transaction(() => {
    db.prepare(`INSERT INTO site_cms_sites (slug, spec, base_dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET spec = excluded.spec, base_dir = excluded.base_dir, updated_at = excluded.updated_at`).run(slug, JSON.stringify(base), resolve(baseDir || join(siteDir(slug), 'media')), t, t);
    db.prepare('DELETE FROM site_cms_items WHERE site = ?').run(slug);
    const ins = db.prepare('INSERT INTO site_cms_items (site, collection, id, data, position, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)');
    pages.forEach((p, i) => ins.run(slug, 'pages', idOf(p.id || first(p.title)) || `page-${i}`, JSON.stringify(p), i, t, by));
    for (const c of ['clinics', 'providers']) coll[c].forEach((it, i) => ins.run(slug, c, it.id, JSON.stringify(it), i, t, by));
  })();
  return getSite(slug);
}

/** A starter clinic site (English + Spanish, placeholder images) stored as CMS collections. */
export async function createClinicSite(slug, { name, city, region, requestUrl, baseUrl } = {}) {
  slug = slugOf(slug);
  const media = join(siteDir(slug), 'media');
  const spec = await defaultClinicSpec({ name: name || slug, city, region, requestUrl, baseUrl, imageDir: media });
  return importSite(slug, spec, { baseDir: media, by: 'starter' });
}

export function listSites() {
  return db.prepare(`SELECT s.slug, s.updated_at, (SELECT COUNT(*) FROM site_cms_items i WHERE i.site = s.slug AND i.collection = 'clinics') clinics,
    (SELECT COUNT(*) FROM site_cms_items i WHERE i.site = s.slug AND i.collection = 'providers') providers,
    (SELECT COUNT(*) FROM site_cms_items i WHERE i.site = s.slug AND i.collection = 'pages') pages FROM site_cms_sites s ORDER BY s.updated_at DESC`).all()
    .map(r => ({ slug: r.slug, updatedAt: r.updated_at, counts: { pages: r.pages, clinics: r.clinics, providers: r.providers }, name: first(JSON.parse(siteRow(r.slug).spec).brand?.name) }));
}

const items = (slug, c) => db.prepare('SELECT id, data, position, updated_at, updated_by FROM site_cms_items WHERE site = ? AND collection = ? ORDER BY position, id').all(slug, c)
  .map(r => ({ id: r.id, position: r.position, updatedAt: r.updated_at, updatedBy: r.updated_by, data: JSON.parse(r.data) }));

export function getSite(slug) {
  const r = siteRow(slug);
  const deploys = listDeploys({ limit: 200 }).filter(d => d.meta?.cmsSite === r.slug).slice(0, 10);
  return {
    slug: r.slug, baseDir: r.base_dir, base: JSON.parse(r.spec), updatedAt: r.updated_at,
    collections: Object.fromEntries(COLLECTIONS.map(c => [c, items(r.slug, c)])),
    publishes: deploys, live: deploys.find(d => d.status === 'deployed') || null, pending: deploys.find(d => d.status === 'pending') || null,
  };
}

/** The full spec the builder takes: base + pages in order, collection-backed sections filled. */
export function assembleSpec(slug) {
  const r = siteRow(slug);
  const spec = JSON.parse(r.spec);
  const coll = { clinics: items(r.slug, 'clinics').map(x => x.data), providers: items(r.slug, 'providers').map(x => x.data) };
  spec.pages = items(r.slug, 'pages').map(x => x.data).map(p => ({ ...p, sections: (p.sections || []).map(s => (s.source && coll[s.source] ? { ...s, items: coll[s.source] } : s)) }));
  return spec;
}

function validateItem(collection, data) {
  const p = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ['data must be an object'];
  if (collection === 'clinics') {
    if (!first(data.name)) p.push('a clinic needs a name');
    if (!data.address?.street || !data.address?.city) p.push('a clinic needs address.street and address.city');
  }
  if (collection === 'providers' && !first(data.name)) p.push('a provider needs a name');
  if (collection === 'pages') {
    if (!first(data.title)) p.push('a page needs a title');
    if (!Array.isArray(data.sections) || !data.sections.length) p.push('a page needs sections');
  }
  if (JSON.stringify(data).length > 200_000) p.push('item is too large (200 KB max)');
  return p;
}

/** Create or replace one item. The id in the URL wins over data.id. */
export function saveItem(slug, collection, id, data, { by = 'staff', position = null } = {}) {
  const r = siteRow(slug);
  if (!COLLECTIONS.includes(collection)) throw err(`collection must be one of ${COLLECTIONS.join(', ')}`);
  id = idOf(id || data?.id || first(data?.name) || first(data?.title));
  if (!id) throw err('an id is required');
  const problems = validateItem(collection, data);
  if (problems.length) throw err(problems.join('; '));
  const row = { ...data, id };
  const t = Date.now();
  const existing = db.prepare('SELECT position FROM site_cms_items WHERE site = ? AND collection = ? AND id = ?').get(r.slug, collection, id);
  const pos = position ?? existing?.position ?? ((db.prepare('SELECT MAX(position) m FROM site_cms_items WHERE site = ? AND collection = ?').get(r.slug, collection)?.m ?? -1) + 1);
  db.prepare(`INSERT INTO site_cms_items (site, collection, id, data, position, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(site, collection, id) DO UPDATE SET data = excluded.data, position = excluded.position, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
    .run(r.slug, collection, id, JSON.stringify(row), pos, t, String(by).slice(0, 120));
  db.prepare('UPDATE site_cms_sites SET updated_at = ? WHERE slug = ?').run(t, r.slug);
  return { id, position: pos, data: row };
}

export function deleteItem(slug, collection, id) {
  const r = siteRow(slug);
  const n = db.prepare('DELETE FROM site_cms_items WHERE site = ? AND collection = ? AND id = ?').run(r.slug, collection, idOf(id)).changes;
  if (!n) throw err('no such item', 404);
  return { deleted: idOf(id) };
}

const confine = root => file => { const rel = relative(resolve(root), resolve(file)); if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw err(`image ${file} is outside the site's media folder ${root}`); };

/**
 * Rebuild the preview from the current collections. The build goes to a scratch folder and replaces the served preview
 * only when it passed (red-team r3 V1: a build that failed its link check used to leave its files where they are served).
 */
export async function preview(slug) {
  const r = siteRow(slug);
  const outDir = join(siteDir(r.slug), 'preview');
  const scratch = join(siteDir(r.slug), `.preview-${Date.now()}-${process.pid}`);
  mkdirSync(scratch, { recursive: true });
  let build;
  try { build = await buildSite(assembleSpec(r.slug), { outDir: scratch, baseDir: r.base_dir, allowPath: confine(r.base_dir) }); }
  catch (e) { rmSync(scratch, { recursive: true, force: true }); throw e; }
  rmSync(outDir, { recursive: true, force: true });
  renameSync(scratch, outDir);
  build.outDir = outDir;
  return { build, url: `/api/sites/cms/${r.slug}/preview/` };
}

/**
 * Rebuild into a new release folder, gate it, and open a pending deploy to data/sites/<slug>. Throws (status 422,
 * with .gate) when the gate fails. The gate always runs (gate.lighthouse: false skips only Lighthouse), and a release
 * whose build or gate failed is deleted, so only a gated build can be deployed (red-team r3 V1).
 */
export async function publish(slug, { gate = { lighthouse: true }, requestedBy = 'staff', target = null } = {}) {
  const r = siteRow(slug);
  const rel = join(siteDir(r.slug), 'releases');
  mkdirSync(rel, { recursive: true });
  const outDir = join(rel, String(Date.now()));
  let build, gateResult;
  try {
    build = await buildSite(assembleSpec(r.slug), { outDir, baseDir: r.base_dir, allowPath: confine(r.base_dir) });
    gateResult = await runQualityGate(outDir, { lighthouse: gate?.lighthouse !== false });
    if (!gateResult.ok) { const e = err(`quality gate failed: ${gateResult.failures.slice(0, 5).join('; ')}`, 422); e.gate = gateResult; throw e; }
  } catch (e) { rmSync(outDir, { recursive: true, force: true }); throw e; }
  const summary = gateResult && { ok: gateResult.ok, axe: gateResult.axe && { violations: gateResult.axe.violations, serious: gateResult.axe.serious, critical: gateResult.axe.critical }, lighthouseMin: gateResult.lighthouse?.min || null };
  const deploy = requestDeploy({ siteDir: outDir, target: target || { adapter: 'folder', path: join(SITES_ROOT, r.slug), zip: false }, requestedBy, note: `CMS publish of ${r.slug}`, meta: { cmsSite: r.slug, gate: summary, pages: build.pages.length } });
  // keep the five newest releases that no pending/deployed request points at
  const keep = new Set(listDeploys({ limit: 200 }).filter(d => d.meta?.cmsSite === r.slug && ['pending', 'deployed'].includes(d.status)).map(d => resolve(d.siteDir)));
  readdirSync(rel).filter(n => statSync(join(rel, n)).isDirectory()).sort().slice(0, -5).forEach(n => { if (!keep.has(resolve(join(rel, n)))) rmSync(join(rel, n), { recursive: true, force: true }); });
  return { deploy, build: { pages: build.pages.length, ms: build.ms, warnings: build.warnings }, gate: summary };
}

/** Approve & publish: the pending deploy for this site runs and is receipted. */
export async function approvePublish(slug, deployId, { approver }) {
  const d = getDeploy(deployId, false);
  if (!d || d.meta?.cmsSite !== slugOf(slug)) throw err('no such publish request for this site', 404);
  return approveDeploy(deployId, { approver });
}
export function rejectPublish(slug, deployId, { approver, reason }) {
  const d = getDeploy(deployId, false);
  if (!d || d.meta?.cmsSite !== slugOf(slug)) throw err('no such publish request for this site', 404);
  return rejectDeploy(deployId, { approver, reason });
}

// ── HTTP ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png' };
const who = req => req.principal?.name || req.principal?.sub || req.principal?.tokenId || req.principal?.id || (req.body?.approver ? String(req.body.approver) : null);

export function installSiteCmsRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message, ...(e.gate ? { gate: { failures: e.gate.failures, axe: e.gate.axe && { violations: e.gate.axe.violations }, lighthouseMin: e.gate.lighthouse?.min } } : {}), ...(e.problems ? { problems: e.problems } : {}) }) : e.name === 'SiteBuildError' ? res.status(422).json({ error: 'the site does not build', problems: e.problems }) : next(e)));
  app.get('/api/sites/cms', route((req, res) => res.json({ sites: listSites() })));
  app.post('/api/sites/cms', route(async (req, res) => {
    const { slug, spec, starter, name, city, region, requestUrl, baseUrl } = req.body || {};
    if (!slugOf(slug)) return res.status(400).json({ error: 'slug is required' });
    if (starter === 'clinic') return res.status(201).json(await createClinicSite(slug, { name, city, region, requestUrl, baseUrl }));
    if (!spec) return res.status(400).json({ error: 'send { slug, spec } or { slug, starter: "clinic", name, city }' });
    res.status(201).json(importSite(slug, spec, { by: who(req) || 'staff' }));   // images must be under data/site-cms/<slug>/media
  }));
  app.get('/api/sites/cms/:slug', route((req, res) => res.json(getSite(req.params.slug))));
  app.get('/api/sites/cms/:slug/spec', route((req, res) => res.json(assembleSpec(req.params.slug))));
  app.put('/api/sites/cms/:slug/:collection/:id', route((req, res) => res.json(saveItem(req.params.slug, req.params.collection, req.params.id, req.body?.data ?? req.body, { by: who(req) || 'staff' }))));
  app.delete('/api/sites/cms/:slug/:collection/:id', route((req, res) => res.json(deleteItem(req.params.slug, req.params.collection, req.params.id))));
  app.post('/api/sites/cms/:slug/preview', route(async (req, res) => res.json(await preview(req.params.slug))));
  // the preview is framed by the Site CMS panel: same-origin framing only (overrides the app's DENY for this path)
  app.get(/^\/api\/sites\/cms\/([a-z0-9-]+)\/preview(\/.*)?$/, route((req, res) => {
    const slug = req.params[0], sub = decodeURIComponent(req.params[1] || '/');
    if (!req.params[1]) return res.redirect(301, `/api/sites/cms/${slug}/preview/`);
    const root = join(siteDir(slug), 'preview');
    let f = resolve(root, '.' + sub);
    if (relative(root, f).startsWith('..')) return res.status(403).end();
    if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
    if (!existsSync(f)) return res.status(404).type('text/plain').send('not built yet: POST /api/sites/cms/' + slug + '/preview');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    // a preview never submits patient data anywhere (form-action 'none'), and it runs as an opaque origin like /sites
    // (sandbox without allow-same-origin): script in a spec cannot call Chandra's API as same-origin (red-team r3 V1)
    res.setHeader('Content-Security-Policy', withSitesSandbox("frame-ancestors 'self'; form-action 'none'")[0]);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.type(TYPES[extname(f).toLowerCase()] || 'application/octet-stream').sendFile(f);
  }));
  // ADMIN SCOPE: publish/approve/reject must be in ADMIN_API_ROUTES (server/mcp/auth.js):
  //   /^\/api\/sites\/cms\/[^/]+\/publish(\/|$)/i
  app.post('/api/sites/cms/:slug/publish', route(async (req, res) => res.status(201).json(await publish(req.params.slug, { gate: { lighthouse: req.body?.lighthouse !== false }, requestedBy: who(req) || 'staff' }))));
  app.post('/api/sites/cms/:slug/publish/:id/approve', route(async (req, res) => {
    const approver = who(req);
    if (!approver) return res.status(400).json({ error: 'send { approver } (who is approving)' });
    res.json(await approvePublish(req.params.slug, req.params.id, { approver }));
  }));
  app.post('/api/sites/cms/:slug/publish/:id/reject', route((req, res) => res.json(rejectPublish(req.params.slug, req.params.id, { approver: who(req) || 'staff', reason: req.body?.reason }))));
}
