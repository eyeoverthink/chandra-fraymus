// Staff CMS for built sites: site content lives as collections in SQLite, keyed by site slug.
//
//   site_cms_sites   (slug) → the spec without pages/collections, and where its images resolve (the media folder)
//   site_cms_items   (site, collection, id) → one row per page, clinic, provider or property (JSON), ordered by position
//   site_cms_images  (site, file) → images uploaded into the media folder, with their alt text per locale
//   site_cms_shares  (id) → signed, expiring, read-only links to a snapshot of the preview
//
// A clinicFinder section in a page holds { source: 'clinics' } instead of items (providers → 'providers', properties →
// 'properties'); assembleSpec() puts the collections back, so staff edit a clinic once and every page listing it shows it.
// Pages are edited section by section (updateSection / addSection / removeSection / reorderSections): text fields per
// locale from the section type's field list, numbers (price, size, sleeps), and images picked from the uploaded set.
// Tables are CREATE IF NOT EXISTS (additive; no scan of existing data).
//
//   preview(slug)        → rebuild into data/site-cms/<slug>/preview (served by GET /api/sites/cms/<slug>/preview/…)
//   createShare(slug)    → copy the preview into shares/<id>, return /site-share/<id>.<exp>.<hmac>/ (no login, read-only,
//                          noindex, expires; revocable)
//   publish(slug)        → rebuild into a fresh release folder, run the quality gate, and open a PENDING deploy to
//                          data/sites/<slug> with the gate result attached (it goes into the signed receipt)
//   rollback(slug, id)   → a PENDING deploy of an earlier release (unchanged since it was published); approval and a
//                          receipt as for any publish. Releases that were ever live are kept (newest 20).
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve, isAbsolute } from 'node:path';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';
import { buildSite, cellText, DEFAULT_SECTION_ID, defaultClinicSpec, FIELD_LABELS, ownerProblems, placeholderImages, runQualityGate, SECTION_TYPES } from '../media/site-builder.js';
import { BUILDER_WRITTEN_LOCALES } from '../media/site-ui-strings.js';
import { bidiFields, bidiMessage } from '../media/bidi.js';
import { withSitesSandbox } from '../sites-sandbox.js';
import { validateImage } from '../image-validation.js';
import { KEYS_DIR, sealSecret, unsealSecret, writeSecretFile } from '../key-store.js';
import { actorOf, approveDeploy, DeployError, getDeploy, hashSite, listDeploys, rejectDeploy, requestDeploy, SITES_ROOT } from '../deploy-site/index.js';

export const CMS_ROOT = join(DATA_DIR, 'site-cms');
export const COLLECTIONS = ['pages', 'clinics', 'providers', 'properties'];
const SOURCE_OF = { clinicFinder: 'clinics', providers: 'providers', properties: 'properties' };

db.exec(`CREATE TABLE IF NOT EXISTS site_cms_sites (slug TEXT PRIMARY KEY, spec TEXT NOT NULL, base_dir TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS site_cms_items (site TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL, updated_by TEXT, PRIMARY KEY (site, collection, id));
CREATE INDEX IF NOT EXISTS idx_site_cms_items_order ON site_cms_items(site, collection, position);
CREATE TABLE IF NOT EXISTS site_cms_images (site TEXT NOT NULL, file TEXT NOT NULL, alt TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, width INTEGER, height INTEGER,
  uploaded_by TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (site, file));
CREATE TABLE IF NOT EXISTS site_cms_shares (id TEXT PRIMARY KEY, site TEXT NOT NULL, dir TEXT NOT NULL, expires_at INTEGER NOT NULL, created_by TEXT, created_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_site_cms_shares_site ON site_cms_shares(site);
CREATE TABLE IF NOT EXISTS site_cms_confirmations (site TEXT NOT NULL, collection TEXT NOT NULL, item TEXT, path TEXT, field TEXT, confirmed_by TEXT NOT NULL, confirmed_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_site_cms_confirmations_site ON site_cms_confirmations(site, confirmed_at);`);

/** Strip leading/trailing '-' in linear time (CodeQL js/polynomial-redos: /^-+|-+$/ is quadratic on long dash runs). */
const trimDashes = s => { let a = 0, b = s.length; while (a < b && s[a] === '-') a++; while (b > a && s[b - 1] === '-') b--; return s.slice(a, b); };
const slugOf = s => trimDashes(String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-')).slice(0, 60);
const idOf = s => trimDashes(String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9-]+/g, '-')).slice(0, 60);
const first = v => (typeof v === 'string' ? v : v && typeof v === 'object' ? cellText(Object.values(v)[0]) : '');
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
// round 20 review: m is what the site owner reads (plain words); detail, when given, is the developer's line (field paths,
// collection names, API routes), returned beside it and never shown by the Site CMS panel
const err = (m, s = 400, detail = null) => Object.assign(new DeployError(m, s), detail != null ? { detail } : {});
const SLUG_MSG = 'Give the site a short web name (letters, digits and dashes).';
export const siteDir = slug => join(CMS_ROOT, slugOf(slug));

function siteRow(slug) {
  const r = db.prepare('SELECT * FROM site_cms_sites WHERE slug = ?').get(slugOf(slug));
  if (!r) throw err(`no CMS site ${slug}`, 404);
  return r;
}
const localesOf = r => (JSON.parse(r.spec).locales || ['en']).map(l => String(typeof l === 'string' ? l : l.code).toLowerCase());

/** Stable section ids (the builder's own rule), so a section can be edited by id. */
function ensureSectionIds(page) {
  const seen = new Set();
  (page.sections || []).forEach((s, j) => {
    let id = idOf(s.id || DEFAULT_SECTION_ID[s.type] || s.type) || `s${j}`;
    while (seen.has(id)) id += '-' + j;
    seen.add(id); s.id = id;
  });
  return page;
}

/** Split a full site spec into the base spec + page and collection rows (replaces what the site had). */
export function importSite(slug, spec, { baseDir, by = 'import', fromBrief = false } = {}) {
  slug = slugOf(slug);
  if (!slug) throw err(SLUG_MSG, 400, 'slug is required');
  if (!spec?.pages?.length) throw err('The site has no pages to import.', 400, 'spec.pages is required');
  const base = JSON.parse(JSON.stringify(spec));
  // round 18 review: the emergency-number record (with its owner override) and machineTranslationLater are the owner's
  // word, given in a brief; a raw imported spec cannot bring its own (they would waive publish checks)
  if (!fromBrief) { delete base.emergency; delete base.machineTranslationLater; delete base.nativeReviewConfirmed; }
  const pages = base.pages; delete base.pages;
  const coll = { clinics: [], providers: [], properties: [] };
  for (const p of pages) {
    for (const s of p.sections || []) {
      const c = SOURCE_OF[s.type];
      if (!c) continue;
      for (const it of s.items || []) {
        if (it.photo && !it.image) { it.image = it.photo; delete it.photo; }
        it.id = idOf(it.id || first(it.name));
        if (!coll[c].some(x => x.id === it.id)) coll[c].push(it);
      }
      delete s.items; s.source = c;
    }
    ensureSectionIds(p);
  }
  const t = Date.now();
  db.transaction(() => {
    db.prepare(`INSERT INTO site_cms_sites (slug, spec, base_dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET spec = excluded.spec, base_dir = excluded.base_dir, updated_at = excluded.updated_at`).run(slug, JSON.stringify(base), resolve(baseDir || join(siteDir(slug), 'media')), t, t);
    db.prepare('DELETE FROM site_cms_items WHERE site = ?').run(slug);
    const ins = db.prepare('INSERT INTO site_cms_items (site, collection, id, data, position, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)');
    pages.forEach((p, i) => ins.run(slug, 'pages', idOf(p.id || first(p.title)) || `page-${i}`, JSON.stringify(p), i, t, by));
    for (const c of ['clinics', 'providers', 'properties']) coll[c].forEach((it, i) => ins.run(slug, c, it.id, JSON.stringify(it), i, t, by));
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

/** A site from a short brief (server/media/site-spec.js): starter per vertical, the model fills copy when one answers. */
export async function createSiteFromBrief(slug, brief, { by = 'brief', chat = null, useModel = 'auto', strictTranslations = false } = {}) {
  slug = slugOf(slug);
  if (!slug) throw err(SLUG_MSG, 400, 'slug is required');
  const { briefToSpec } = await import('../media/site-spec.js');
  const media = join(siteDir(slug), 'media');
  let made;
  // round 20 review: a refused brief reaches the owner as plain sentences (SiteBuildError.messages); the developer lines
  // ("brief: brand.name is required") stay in detail
  try { made = await briefToSpec(brief, { imageDir: media, chat, useModel, strictTranslations }); }
  catch (e) { if (e?.name === 'SiteBuildError' && Array.isArray(e.messages)) { const x = err(`The site could not be created: ${e.messages.join(' ')}`, 400, e.problems); x.messages = e.messages; throw x; } throw e; }
  const { spec, report } = made;
  return { ...importSite(slug, spec, { baseDir: media, by, fromBrief: true }), brief: report };
}

export function listSites() {
  // one deploy scan for the list: Library needs honest published vs draft without N+1 getSite calls
  const liveSlugs = new Set(listDeploys({ limit: 200, status: 'deployed' }).map(d => d.meta?.cmsSite).filter(Boolean));
  return db.prepare('SELECT slug, updated_at FROM site_cms_sites ORDER BY updated_at DESC').all().map(r => {
    const counts = Object.fromEntries(COLLECTIONS.map(c => [c, db.prepare('SELECT COUNT(*) n FROM site_cms_items WHERE site = ? AND collection = ?').get(r.slug, c).n]));
    const live = liveSlugs.has(r.slug);
    return { slug: r.slug, updatedAt: r.updated_at, counts, name: first(JSON.parse(siteRow(r.slug).spec).brand?.name), live, status: live ? 'published' : 'draft' };
  });
}

const items = (slug, c) => db.prepare('SELECT id, data, position, updated_at, updated_by FROM site_cms_items WHERE site = ? AND collection = ? ORDER BY position, id').all(slug, c)
  .map(r => ({ id: r.id, position: r.position, updatedAt: r.updated_at, updatedBy: r.updated_by, data: JSON.parse(r.data) }));

/**
 * What a person still has to look at, per page/collection item:
 *   kind 'review'      a machine translation ({ text, needsReview }): publish allowed, badge shown
 *   kind 'translate'   no text in this locale yet ({ text, needsTranslation, from }): the preview shows the source
 *                      language marked [EN]; publish refuses until someone types this locale's text
 *   kind 'placeholder' facts the starter invented (placeholder: [fields] | true): the preview marks them "Sample";
 *                      publish refuses until each is edited (saveItem notices the change) or confirmed (confirmPlaceholder)
 *   kind 'ui'          a locale whose menu/buttons/form labels are English copies (base spec uiNeedsTranslation)
 */
const placeholderFields = node => (node.placeholder === true ? ['*'] : Array.isArray(node.placeholder) ? node.placeholder.filter(x => typeof x === 'string') : []);
function reviewList(slug) {
  const out = [];
  const walk = (node, path, where) => {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`, where));
    if (!isObj(node)) return;
    if (typeof node.text === 'string' && node.needsTranslation === true) return out.push({ ...where, path, kind: 'translate', from: node.from || null, text: node.text.slice(0, 300) });
    if (typeof node.text === 'string' && node.needsReview === true) return out.push({ ...where, path, kind: 'review' });
    const f = placeholderFields(node);
    if (f.length) out.push({ ...where, path, kind: 'placeholder', fields: f, label: first(node.title) || first(node.name) || first(node.q) || node.id || '' });
    for (const [k, v] of Object.entries(node)) if (k !== 'ui' && v && typeof v === 'object') walk(v, path ? `${path}.${k}` : k, where);
  };
  for (const c of COLLECTIONS) for (const it of items(slug, c)) walk(it.data, '', { collection: c, id: it.id });
  const base = JSON.parse(siteRow(slug).spec);
  walk(base, '', { collection: 'site', id: slug });
  for (const l of base.uiNeedsTranslation || []) out.push({ collection: 'site', id: slug, path: `ui.${l}`, kind: 'ui', locale: l });
  // round 20: Hebrew, Tamil, isiZulu and Afrikaans wording was written by the builder (native review recommended):
  // one line per such locale until the owner confirms a native speaker has read it (then publishing may go ahead)
  const confirmedNative = new Set((base.nativeReviewConfirmed || []).map(x => String(x).toLowerCase()));
  for (const l of localesOf(siteRow(slug))) {
    const b = String(l).toLowerCase().split('-')[0];
    if (BUILDER_WRITTEN_LOCALES.includes(b) && !confirmedNative.has(String(l).toLowerCase()) && !confirmedNative.has(b)) out.push({ collection: 'site', id: slug, path: `native.${b}`, kind: 'native', locale: b });
  }
  groupReview(out);
  for (const r of out) r.message = reviewMessage(r);
  // photos first: while the site still shows generated placeholder art, "add real photos" heads the list (it changes
  // the look more than anything else on it); it names where the placeholders are. Not a publish blocker.
  const pics = placeholderImages(assembleSpec(slug));
  if (pics.placeholders) { const label = pics.onlyPlaceholders ? `Add real photos: all ${pics.placeholders} pictures are placeholder art` : `Add real photos: ${pics.placeholders} of ${pics.total} pictures are still placeholder art`; out.unshift({ collection: 'site', id: slug, path: 'images', kind: 'photos', placeholders: pics.placeholders, real: pics.real, onlyPlaceholders: pics.onlyPlaceholders, where: pics.where.slice(0, 20), label, message: `${label}. Upload them in the Images tab and pick them for each section.` }); }
  return out;
}

// ── round 20: what the owner reads ──────────────────────────────────────────────────────────────────────────────────
// Every review line and publish refusal has a plain sentence for the site owner (message): no file names, no spec
// paths, no brief fields and no code flags (R20: "add lines to server/media/site-starter-i18n-*.js", "add spec.ui.he"
// inside the CMS). The developer's line, where there is one, stays in a separate field (detail / details).
const langEn = code => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch { return code; } };
const fieldEn = f => (f === '*' ? 'details' : (FIELD_LABELS[f] || f).replace(/ \(.*\)$/, ''));
const andEn = xs => { try { return new Intl.ListFormat('en', { type: 'conjunction' }).format(xs); } catch { return xs.join(', '); } };
function reviewMessage(r) {
  const loc = r.locale || /\.([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)$/.exec(r.path || '')?.[1] || '';
  const lang = loc ? langEn(loc) : 'this language';
  switch (r.kind) {
    case 'photos': return `${r.label}.`;
    case 'placeholder': {
      const fields = andEn((r.fields || []).map(fieldEn));
      if (r.group) return `The ${fields} of ${r.items.length} items are samples we filled in. Change them, or press "Confirm all ${r.items.length}" if they are true for every one of them.`;
      const many = (r.fields || []).length > 1 || r.fields?.[0] === '*';
      return `${r.label ? `"${String(r.label).slice(0, 80)}": the ` : 'The '}${fields} ${many ? 'are samples' : 'is a sample'} we filled in. Change ${many ? 'them' : 'it'}, or press Confirm if ${many ? 'they are' : 'it is'} true for your business.`;
    }
    case 'translate': return `Not yet in ${lang}: "${String(r.text || '').slice(0, 80)}" is shown in ${r.from ? langEn(r.from) : 'another language'} for now. Type the ${lang} text in the editor.`;
    case 'ui': return `The ${lang} pages still have their menu, buttons and form labels in English. Add the ${lang} wording for them.`;
    case 'native': return `The ${lang} wording was written by our site builder, not by a native speaker (native review recommended). Press Confirm once a native speaker of ${lang} has read those pages.`;
    default: return `This ${lang} text was translated by machine. Check it, then save it to mark it reviewed.`;
  }
}

/**
 * Round 19: the same sample field on many items (R19: opening hours on each of 60 clinics gave 66 near-identical review
 * lines) becomes one line per field naming every item: { kind: 'placeholder', group: true, field, fields: [field],
 * items: [{ collection, id, path, label }] }. "Confirm all" sends them back (confirmPlaceholder with items + field).
 * Items in a collection group by collection and path; the base spec's list items by their list.
 */
const REVIEW_GROUP_MIN = 3;
function groupReview(out) {
  const listOf = path => { const m = /^(.*)\[\d+\]$/.exec(path || ''); return m ? m[1] : null; };
  // a list item (path ending in [n]) groups with its siblings in the same document; a whole collection item (path '')
  // groups with the other items of its collection (clinics, providers)
  const keyOf = (r, f) => (listOf(r.path) != null ? `${r.collection}|${r.id}|${listOf(r.path)}|${f}` : r.collection === 'site' ? null : `${r.collection}||${r.path || ''}|${f}`);
  const by = new Map();
  for (const r of out) if (r.kind === 'placeholder') for (const f of r.fields) { const k = keyOf(r, f); if (k == null) continue; if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
  const big = [...by].filter(([, rs]) => rs.length >= REVIEW_GROUP_MIN);
  if (!big.length) return out;
  const taken = new Set(big.map(([k]) => k));
  const kept = [];
  for (const r of out) {
    if (r.kind !== 'placeholder') { kept.push(r); continue; }
    const rest = r.fields.filter(f => !taken.has(keyOf(r, f)));
    if (rest.length) kept.push({ ...r, fields: rest });
  }
  for (const [k, rs] of big) {
    const field = k.slice(k.lastIndexOf('|') + 1);
    const items = rs.map(r => ({ collection: r.collection, id: r.id, path: r.path, label: r.label }));
    kept.push({ collection: rs[0].collection, id: listOf(rs[0].path) != null ? rs[0].id : null, path: listOf(rs[0].path) ?? rs[0].path, kind: 'placeholder', group: true, field, fields: [field], items, label: `${items.length} items: ${items.map(x => x.label || x.id).join(', ')}` });
  }
  out.splice(0, out.length, ...kept);
  return out;
}

// a.b[2].c → the node at that path (or undefined)
const nodeAt = (root, path) => String(path || '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean).reduce((n, k) => (n == null ? n : n[k]), root);
/**
 * Placeholder facts a person changed are no longer placeholders: for each object in the new data that still carries
 * placeholder fields, a field whose value differs from the stored one is dropped (placeholder: true drops when anything
 * in the object changed). New objects keep what they were sent with.
 */
function settlePlaceholders(oldData, data) {
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const strip = o => { const { placeholder, ...rest } = o || {}; return rest; };
  // arrays match by id where elements have one (sections are reordered and removed), else by position
  const walk = (node, was) => {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, Array.isArray(was) ? (isObj(v) && v.id != null ? was.find(x => isObj(x) && x.id === v.id) : was[i]) : undefined));
    if (!isObj(node)) return;
    if (isObj(was) && node.placeholder != null) {
      if (node.placeholder === true) { if (!same(strip(was), strip(node))) delete node.placeholder; }
      else if (Array.isArray(node.placeholder)) {
        node.placeholder = node.placeholder.filter(f => same(nodeAt(was, f), nodeAt(node, f)));
        if (!node.placeholder.length) delete node.placeholder;
      }
    }
    for (const [k, v] of Object.entries(node)) if (k !== 'placeholder' && v && typeof v === 'object') walk(v, isObj(was) ? was[k] : undefined);
  };
  if (isObj(oldData)) walk(data, oldData);
  return data;
}

/** Who confirmed which sample fact, newest first (red-team r5 R5-3: site-level confirms left no record before). */
export function listConfirmations(slug, limit = 200) {
  return db.prepare('SELECT collection, item, path, field, confirmed_by AS "by", confirmed_at AS "at" FROM site_cms_confirmations WHERE site = ? ORDER BY confirmed_at DESC, rowid DESC LIMIT ?').all(slugOf(slug), limit);
}

/**
 * A person confirms that a sample fact is true for this business (field omitted: every field of that object).
 * Admin scope over HTTP; `by` is the authenticated principal or 'local' (the route never reads a name from the body).
 * Every confirm, site-level ones included, is recorded in site_cms_confirmations.
 */
export function confirmPlaceholder(slug, { collection, id, path = '', field = null, items: many = null } = {}, { by = 'local' } = {}) {
  // round 19: "Confirm all" on a grouped review line confirms one field on every listed item (each recorded on its own)
  if (Array.isArray(many)) {
    if (!many.length || many.length > 500) throw err('Choose between 1 and 500 items to confirm at once.', 400, 'items must list 1 to 500 { collection, id, path } entries');
    if (!field) throw err('Say which detail to confirm for these items (for example the opening hours).', 400, 'a grouped confirm names the field (e.g. "hours")');
    // all or nothing (round 19 review): one item that cannot be confirmed rolls every other back
    const done = db.transaction(() => many.map(x => confirmPlaceholder(slug, { collection: x?.collection, id: x?.id, path: x?.path || '', field }, { by }).confirmed))();
    return { confirmed: done, field, by: String(by || 'local').slice(0, 120) };
  }
  const r = siteRow(slug);
  by = String(by || 'local').slice(0, 120);
  const record = item => db.prepare('INSERT INTO site_cms_confirmations (site, collection, item, path, field, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(r.slug, String(collection), item ?? null, path ? String(path).slice(0, 300) : null, field ? String(field).slice(0, 120) : null, by, Date.now());
  const drop = node => {
    if (!isObj(node) || node.placeholder == null) throw err('nothing to confirm here: this is not a sample we filled in.', 404, `nothing to confirm at ${collection}/${id} ${path || '(item)'}`);
    // round 8: what a person confirmed is remembered (node.confirmed), so a confirmed sample's claims (a spa, a
    // service) count as the business's own and claimProblems no longer refuses them
    const was = node.placeholder;
    if (field === '*') field = null;
    if (field && Array.isArray(node.placeholder)) { node.placeholder = node.placeholder.filter(f => f !== field); if (!node.placeholder.length) delete node.placeholder; }
    else delete node.placeholder;
    const fields = field ? [field] : was === true ? true : Array.isArray(was) ? was : true;
    node.confirmed = node.confirmed === true || fields === true ? true : [...new Set([...(Array.isArray(node.confirmed) ? node.confirmed : []), ...fields])];
  };
  // round 20: the owner confirms that a native speaker has read the builder-written wording of one locale (path native.<code>)
  const native = collection === 'site' ? /^native\.([a-z]{2,3})$/.exec(String(path || '')) : null;
  if (native) {
    if (!BUILDER_WRITTEN_LOCALES.includes(native[1])) throw err('nothing to confirm here: this is not a sample we filled in.', 404, `nothing to confirm at ${path}`);
    const base = JSON.parse(r.spec);
    base.nativeReviewConfirmed = [...new Set([...(Array.isArray(base.nativeReviewConfirmed) ? base.nativeReviewConfirmed : []), native[1]])];
    db.prepare('UPDATE site_cms_sites SET spec = ?, updated_at = ? WHERE slug = ?').run(JSON.stringify(base), Date.now(), r.slug);
    record(id ? String(id).slice(0, 120) : null);
    return { confirmed: { collection, id, path, field: null }, by };
  }
  if (collection === 'site') {
    const base = JSON.parse(r.spec);
    drop(path ? nodeAt(base, path) : base);
    db.prepare('UPDATE site_cms_sites SET spec = ?, updated_at = ? WHERE slug = ?').run(JSON.stringify(base), Date.now(), r.slug);
    record(id ? String(id).slice(0, 120) : null);
    return { confirmed: { collection, id, path, field }, by };
  }
  if (!COLLECTIONS.includes(collection)) throw err('That kind of item cannot be confirmed here.', 400, `collection must be site or one of ${COLLECTIONS.join(', ')}`);
  const row = db.prepare('SELECT data FROM site_cms_items WHERE site = ? AND collection = ? AND id = ?').get(r.slug, collection, idOf(id));
  if (!row) throw err('That item no longer exists.', 404, `no ${collection} item ${id}`);
  const data = JSON.parse(row.data);
  drop(path ? nodeAt(data, path) : data);
  db.prepare('UPDATE site_cms_items SET data = ?, updated_at = ?, updated_by = ? WHERE site = ? AND collection = ? AND id = ?').run(JSON.stringify(data), Date.now(), String(by).slice(0, 120), r.slug, collection, idOf(id));
  db.prepare('UPDATE site_cms_sites SET updated_at = ? WHERE slug = ?').run(Date.now(), r.slug);
  record(idOf(id));
  return { confirmed: { collection, id: idOf(id), path, field }, by };
}

export function getSite(slug) {
  const r = siteRow(slug);
  const deploys = listDeploys({ limit: 200 }).filter(d => d.meta?.cmsSite === r.slug);
  return {
    slug: r.slug, baseDir: r.base_dir, base: JSON.parse(r.spec), updatedAt: r.updated_at, locales: localesOf(r),
    collections: Object.fromEntries(COLLECTIONS.map(c => [c, items(r.slug, c)])),
    publishes: deploys.slice(0, 10), live: deploys.find(d => d.status === 'deployed') || null, pending: deploys.find(d => d.status === 'pending') || null,
    releases: listReleases(r.slug), shares: listShares(r.slug), images: listImages(r.slug), review: reviewList(r.slug), confirmations: listConfirmations(r.slug, 50),
  };
}

/** The full spec the builder takes: base + pages in order, collection-backed sections filled. */
export function assembleSpec(slug) {
  const r = siteRow(slug);
  const spec = JSON.parse(r.spec);
  const coll = Object.fromEntries(['clinics', 'providers', 'properties'].map(c => [c, items(r.slug, c).map(x => x.data)]));
  spec.pages = items(r.slug, 'pages').map(x => x.data).map(p => ({ ...p, sections: (p.sections || []).map(s => (s.source && coll[s.source] ? { ...s, items: coll[s.source] } : s)) }));
  return spec;
}

function validateItem(collection, data) {
  const p = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ['nothing to save was sent'];
  if (collection === 'clinics') {
    if (!first(data.name)) p.push('a clinic needs a name');
    if (!data.address?.street || !data.address?.city) p.push('a clinic needs a street address and a city');
  }
  if ((collection === 'providers' || collection === 'properties') && !first(data.name)) p.push(`a ${collection === 'providers' ? 'provider' : 'property'} needs a name`);
  if (collection === 'pages') {
    if (!first(data.title)) p.push('a page needs a title');
    if (!Array.isArray(data.sections) || !data.sections.length) p.push('a page needs sections');
    else if (data.sections[0]?.type !== 'hero') p.push('the first section of a page must be its hero');
  }
  if (JSON.stringify(data).length > 200_000) p.push('this item is too large (200 KB at most)');
  // round 20: a hidden text-direction character in a name or title (R20: U+202E reversed the brand on every page)
  for (const f of bidiFields(data)) p.push(bidiMessage(f));
  return p;
}

/** Create or replace one item. The id in the URL wins over data.id. */
export function saveItem(slug, collection, id, data, { by = 'staff', position = null } = {}) {
  const r = siteRow(slug);
  if (!COLLECTIONS.includes(collection)) throw err('That kind of item cannot be edited here.', 400, `collection must be one of ${COLLECTIONS.join(', ')}`);
  id = idOf(id || data?.id || first(data?.name) || first(data?.title));
  if (!id) throw err('Give the item a name.', 400, 'an id is required');
  const problems = validateItem(collection, data);
  if (problems.length) throw err(problems.join('; '));
  const row = { ...data, id };
  if (collection === 'pages') ensureSectionIds(row);
  const t = Date.now();
  const existing = db.prepare('SELECT position, data FROM site_cms_items WHERE site = ? AND collection = ? AND id = ?').get(r.slug, collection, id);
  if (existing) settlePlaceholders(JSON.parse(existing.data), row);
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

// ── pages and sections ─────────────────────────────────────────────────────────────────────────────────────────────
// What staff may edit per section type: text fields (per locale), item text fields, numbers, images, a call to action.
export const SECTION_FIELDS = {
  hero: { text: ['eyebrow', 'title', 'text'], image: true, cta: true },
  intro: { text: ['eyebrow', 'title', 'body', 'text'], image: true, cta: true },   // the builder reads body, else text
  cards: { text: ['eyebrow', 'title', 'text'], items: { text: ['title', 'text'], numbers: ['sleeps', 'sizeM2', 'price.from'], image: true, cta: true }, cta: true },
  gallery: { text: ['eyebrow', 'title', 'text'], items: { text: ['caption'], image: true } },
  amenities: { text: ['eyebrow', 'title', 'text'], items: { text: ['title', 'text'] } },
  testimonials: { text: ['eyebrow', 'title', 'text'], items: { text: ['quote', 'name', 'source'] } },
  location: { text: ['eyebrow', 'title', 'text'], image: true },
  faq: { text: ['eyebrow', 'title', 'text'], items: { text: ['q', 'a'] } },
  booking: { text: ['eyebrow', 'title', 'text'] },
  cta: { text: ['eyebrow', 'title', 'text'], cta: true },
  clinicFinder: { text: ['eyebrow', 'title', 'text'], source: 'clinics' },
  providers: { text: ['eyebrow', 'title', 'text'], source: 'providers' },
  properties: { text: ['eyebrow', 'title', 'text'], source: 'properties' },
  requestForm: { text: ['eyebrow', 'title', 'text', 'notice', 'note', 'consent', 'submitLabel'] },
  teaser: { text: ['eyebrow', 'title', 'text'], cta: true },   // home summary: its items come from the rooms/clinics/… they summarise
};
// sections staff can add from the panel (a request form needs its https receiver configured, so it is not one of them)
export const ADDABLE_SECTIONS = ['intro', 'cards', 'gallery', 'amenities', 'testimonials', 'location', 'faq', 'cta', 'booking', 'clinicFinder', 'providers', 'properties'];

const pageRow = (slug, pageId) => {
  const r = siteRow(slug);
  const row = db.prepare("SELECT data FROM site_cms_items WHERE site = ? AND collection = 'pages' AND id = ?").get(r.slug, idOf(pageId));
  if (!row) throw err(`no page ${pageId}`, 404);
  return { r, page: ensureSectionIds(JSON.parse(row.data)) };
};
const sectionOf = (page, sid) => { const i = page.sections.findIndex(s => s.id === idOf(sid)); if (i < 0) throw err(`no section ${sid} on page ${page.id}`, 404); return i; };

const TEXT_MAX = 5000;
/**
 * Apply { "<path>": value } edits to one section. Paths name the type's own fields only:
 *   title.fr = "…" · items[2].text.es = "…" · items[0].price.from = 450 · cta.label.en = "…" · image = { src, alt }
 * Writing a locale's text replaces its cell, so a machine translation ({ text, needsReview }) counts as reviewed.
 */
export function updateSection(slug, pageId, sectionId, set, { by = 'staff' } = {}) {
  const { r, page } = pageRow(slug, pageId);
  const locales = new Set(localesOf(r));
  const s = page.sections[sectionOf(page, sectionId)];
  const f = SECTION_FIELDS[s.type];
  if (!f) throw err('This part of the page cannot be edited here.', 400, `section type ${s.type} cannot be edited here`);
  if (!isObj(set) || !Object.keys(set).length) throw err('Nothing to change was sent.', 400, 'send { set: { "<field path>": value } }');
  if (Object.keys(set).length > 200) throw err('too many edits in one request (200 max)');
  for (const [path, value] of Object.entries(set)) {
    const seg = String(path).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
    let node = s, spec = f, i = 0;
    if (seg[0] === 'items') {
      if (f.source) throw err(`This list is edited in the ${f.source} tab.`, 400, `${s.type} lists the ${f.source} collection: edit it in the ${f.source} tab`);
      if (!f.items || !/^\d+$/.test(seg[1] || '')) throw err('This part of the page has no items to edit.', 400, `${path}: this section has no items to edit`);
      node = (s.items || [])[Number(seg[1])];
      if (!node) throw err('That item is not on this page.', 400, `${path}: no item ${seg[1]}`);
      spec = f.items; i = 2;
    }
    const rest = seg.slice(i), key = rest.join('.');
    const setLocale = (obj, k, loc, v) => {
      if (!locales.has(loc)) throw err(`${loc} is not one of this site's locales (${[...locales].join(', ')}).`, 400, `${path}: ${loc} is not one of this site's locales`);
      if (typeof v !== 'string' || v.length > TEXT_MAX) throw err(`The text must be plain text of at most ${TEXT_MAX} characters.`, 400, `${path}: text must be a string of at most ${TEXT_MAX} characters`);
      const cur = obj[k];
      obj[k] = { ...(isObj(cur) && !('text' in cur) ? cur : typeof cur === 'string' && cur ? Object.fromEntries([...locales].map(l => [l, cur])) : {}), [loc]: v };
    };
    if (rest.length === 2 && spec.text?.includes(rest[0])) setLocale(node, rest[0], rest[1], value);
    else if (rest.length === 3 && rest[0] === 'cta' && rest[1] === 'label' && spec.cta) { node.cta = node.cta || {}; setLocale(node.cta, 'label', rest[2], value); }
    else if (rest.length === 3 && rest[0] === 'image' && rest[1] === 'alt' && spec.image && node.image) setLocale(node.image, 'alt', rest[2], value);
    else if (spec.numbers?.includes(key)) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || n > 1e7) throw err('Enter a number of 0 or more.', 400, `${path}: must be a number ≥ 0`);
      if (key === 'price.from') node.price = { ...(node.price || {}), from: n }; else node[key] = n;
    } else if (key === 'image' && spec.image) {
      if (value === null) { delete node.image; continue; }
      node.image = imageRef(r, value, locales);
    } else throw err('That is not an editable field of this part of the page.', 400, `${path}: not an editable field of a ${s.type} section (text: ${(spec.text || []).join(', ') || 'none'}${spec.numbers ? `; numbers: ${spec.numbers.join(', ')}` : ''}${spec.image ? '; image' : ''}${spec.cta ? '; cta.label' : ''})`);
  }
  return savePage(r, page, by);
}

function savePage(r, page, by) {
  saveItem(r.slug, 'pages', page.id, page, { by });
  return { page: pageRow(r.slug, page.id).page };
}

/** A new section from the typed set, inserted after `after` (default: the end). Text starts empty in every locale. */
export function addSection(slug, pageId, { type, after = null, data = {} } = {}, { by = 'staff' } = {}) {
  const { r, page } = pageRow(slug, pageId);
  if (!ADDABLE_SECTIONS.includes(type)) throw err('That kind of section cannot be added.', 400, `type must be one of ${ADDABLE_SECTIONS.join(', ')}`);
  const locales = localesOf(r);
  const blank = () => Object.fromEntries(locales.map(l => [l, '']));
  const s = { type, title: blank() };
  if (SECTION_FIELDS[type].source) s.source = SECTION_FIELDS[type].source;
  else if (SECTION_FIELDS[type].items) s.items = [];
  for (const k of ['title', 'text', 'eyebrow']) if (isObj(data[k])) s[k] = Object.fromEntries(locales.map(l => [l, typeof data[k][l] === 'string' ? data[k][l].slice(0, TEXT_MAX) : '']));
  if (Array.isArray(data.items) && SECTION_FIELDS[type].items) s.items = data.items.slice(0, 50).map(it => (isObj(it) ? JSON.parse(JSON.stringify(it)) : {}));
  if (data.tone && ['dark', 'surface'].includes(data.tone)) s.tone = data.tone;
  const at = after ? sectionOf(page, after) + 1 : page.sections.length;
  if (at === 0) throw err('the hero stays first');
  page.sections.splice(at, 0, s);
  return savePage(r, page, by);
}

export function removeSection(slug, pageId, sectionId, { by = 'staff' } = {}) {
  const { r, page } = pageRow(slug, pageId);
  const i = sectionOf(page, sectionId);
  if (i === 0 || page.sections[i].type === 'hero') throw err('a page keeps its hero (it carries the page heading)');
  page.sections.splice(i, 1);
  return savePage(r, page, by);
}

/** order: every section id of the page, in the new order; the hero stays first. */
export function reorderSections(slug, pageId, order, { by = 'staff' } = {}) {
  const { r, page } = pageRow(slug, pageId);
  const ids = (Array.isArray(order) ? order : []).map(idOf);
  if (ids.length !== page.sections.length || new Set(ids).size !== ids.length || !ids.every(id => page.sections.some(s => s.id === id))) throw err('Put every section of the page in the new order exactly once.', 400, `order must list each section id once: ${page.sections.map(s => s.id).join(', ')}`);
  if (ids[0] !== page.sections[0].id) throw err('the hero stays first');
  page.sections = ids.map(id => page.sections.find(s => s.id === id));
  return savePage(r, page, by);
}

// ── images: uploads into the site's media folder (type/size checked, alt text required in every locale) ─────────────
const IMAGE_MIME = { 'image/jpeg': '.jpg', 'image/png': '.png' };
function altFor(alt, locales) {
  const a = typeof alt === 'string' && locales.size === 1 ? { [[...locales][0]]: alt } : alt;
  const names = ls => ls.map(l => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(l) || l; } catch { return l; } }).join(', ');
  if (!isObj(a)) throw err(`alt text is required: describe the picture in every language of the site (${names([...locales])}).`, 400, `alt text is required for every locale (${[...locales].join(', ')}): { ${[...locales].map(l => `${l}: "…"`).join(', ')} }`);
  const missing = [...locales].filter(l => !(typeof a[l] === 'string' && a[l].trim()));
  if (missing.length) throw err(`alt text is missing for ${missing.join(', ')}: describe the picture in ${names(missing)} too.`, 400, `alt text is missing for ${missing.join(', ')} (describe the image in each language; mark decorative images in the spec instead)`);
  return Object.fromEntries([...locales].map(l => [l, a[l].trim().slice(0, 300)]));
}
function imageRef(r, value, locales) {
  if (!isObj(value) || typeof value.src !== 'string') throw err('Choose one of the pictures you uploaded.', 400, 'image must be { src, alt } with src an uploaded image file');
  const file = value.src.replace(/^.*[\\/]/, '');
  const known = db.prepare('SELECT alt FROM site_cms_images WHERE site = ? AND file = ?').get(r.slug, file);
  if (!known && !existsSync(join(r.base_dir, file))) throw err(`image ${file} is not in this site's media folder: upload it first`);
  return { src: file, alt: altFor(value.alt ?? (known ? JSON.parse(known.alt) : null), locales) };
}

/** Upload: bytes are framing-checked (server/image-validation.js: PNG/JPEG, ≤ 4 MiB, ≤ 8192 px), decoded once by sharp. */
export async function uploadImage(slug, { name = 'image', mime, data, alt, attach = null } = {}, { by = 'staff' } = {}) {
  const r = siteRow(slug);
  const locales = new Set(localesOf(r));
  if (!IMAGE_MIME[mime]) throw err('Upload a JPEG or PNG picture (image/jpeg or image/png).', 400, 'mime must be image/jpeg or image/png');
  const a = altFor(alt, locales);
  if (attach != null) photoSlot(r.slug, attach);   // a bad slot fails before any bytes are written
  const buf = Buffer.isBuffer(data) ? data : typeof data === 'string' && /^[A-Za-z0-9+/=\s]+$/.test(data) ? Buffer.from(data, 'base64') : null;
  if (!buf?.length) throw err('The picture did not arrive. Try uploading it again.', 400, 'data must be the image bytes, base64-encoded');
  try { validateImage(buf, mime); } catch (e) { throw err(`image refused: ${e.message}`); }
  let width = null, height = null;
  try { const sharp = (await import('sharp')).default; const m = await sharp(buf).metadata(); width = m.width; height = m.height; } catch (e) { if (!/Cannot find (package|module)/.test(e.message)) throw err(`image does not decode: ${e.message}`); }
  const stem = idOf(String(name).replace(/\.[a-z0-9]+$/i, '')) || 'image';
  const file = `${stem}-${createHash('sha256').update(buf).digest('hex').slice(0, 10)}${IMAGE_MIME[mime]}`;
  mkdirSync(r.base_dir, { recursive: true });
  const to = resolve(r.base_dir, file);
  if (relative(resolve(r.base_dir), to).startsWith('..')) throw err('That file name cannot be used.', 400, 'bad file name');
  writeFileSync(to, buf);
  db.prepare(`INSERT INTO site_cms_images (site, file, alt, mime, bytes, width, height, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(site, file) DO UPDATE SET alt = excluded.alt, uploaded_by = excluded.uploaded_by`).run(r.slug, file, JSON.stringify(a), mime, buf.length, width, height, String(by).slice(0, 120), Date.now());
  const attached = attach != null ? attachPhoto(r.slug, attach, { src: file, alt: a }, { by }) : null;
  return { src: file, alt: a, bytes: buf.length, width, height, ...(attached ? { attached } : {}) };
}

/**
 * Where a wizard photo goes (the brief wizard uploads photos right after the site is created):
 *   'hero'                    the home page's hero
 *   'property:<id>' / 'property#<n>', 'clinic:…', 'provider:…'   that collection item (by id, or by position from 0)
 *   'room#<n>'                the n-th room card (rooms page)
 * The photo replaces the placeholder art (its art marker goes, so the review list stops counting it).
 */
const SLOT_COLLECTION = { property: 'properties', clinic: 'clinics', provider: 'providers' };
function photoSlot(slug, slot) {
  const m = /^(hero)$|^(property|clinic|provider)(?::([a-z0-9-]{1,60})|#(\d{1,3}))$|^(room)#(\d{1,3})$/.exec(String(slot));
  if (!m) throw err("attach must be 'hero', 'property:<id>', 'property#<n>', 'clinic:…', 'provider:…' or 'room#<n>'");
  if (m[1]) {
    const row = db.prepare("SELECT id, data FROM site_cms_items WHERE site = ? AND collection = 'pages' ORDER BY position LIMIT 1").get(slug);
    const page = row && JSON.parse(row.data);
    const sec = page?.sections?.find(s => s.type === 'hero');
    if (!sec) throw err('the home page has no hero to attach a photo to', 404);
    return { collection: 'pages', id: row.id, data: page, node: sec };
  }
  if (m[5]) {
    for (const row of db.prepare("SELECT id, data FROM site_cms_items WHERE site = ? AND collection = 'pages' ORDER BY position").all(slug)) {
      const page = JSON.parse(row.data);
      const sec = (page.sections || []).find(s => s.type === 'cards' && s.schema === 'rooms');
      if (sec) { const it = sec.items?.[Number(m[6])]; if (!it) throw err(`no room ${m[6]} (the rooms section has ${sec.items?.length || 0})`, 404); return { collection: 'pages', id: row.id, data: page, node: it }; }
    }
    throw err('this site has no rooms section', 404);
  }
  const c = SLOT_COLLECTION[m[2]];
  const row = m[3] != null ? db.prepare('SELECT id, data FROM site_cms_items WHERE site = ? AND collection = ? AND id = ?').get(slug, c, m[3])
    : db.prepare('SELECT id, data FROM site_cms_items WHERE site = ? AND collection = ? ORDER BY position, id LIMIT 1 OFFSET ?').get(slug, c, Number(m[4]));
  if (!row) throw err(`no ${m[2]} ${m[3] ?? '#' + m[4]}`, 404);
  const data = JSON.parse(row.data);
  return { collection: c, id: row.id, data, node: data };
}
export function attachPhoto(slug, slot, image, { by = 'staff' } = {}) {
  const r = siteRow(slug);
  const target = photoSlot(r.slug, slot);
  target.node.image = imageRef(r, image, new Set(localesOf(r)));
  db.prepare('UPDATE site_cms_items SET data = ?, updated_at = ?, updated_by = ? WHERE site = ? AND collection = ? AND id = ?').run(JSON.stringify(target.data), Date.now(), String(by).slice(0, 120), r.slug, target.collection, target.id);
  db.prepare('UPDATE site_cms_sites SET updated_at = ? WHERE slug = ?').run(Date.now(), r.slug);
  return { slot: String(slot), collection: target.collection, id: target.id, src: target.node.image.src };
}
export function listImages(slug) {
  return db.prepare('SELECT file, alt, mime, bytes, width, height, created_at FROM site_cms_images WHERE site = ? ORDER BY created_at DESC').all(slugOf(slug))
    .map(x => ({ src: x.file, alt: JSON.parse(x.alt), mime: x.mime, bytes: x.bytes, width: x.width, height: x.height, createdAt: x.created_at }));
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

// ── share links: signed, expiring, read-only snapshots of the preview ─────────────────────────────────────────────────
let shareKey = null;
function shareSecret() {
  if (shareKey) return shareKey;
  const file = join(KEYS_DIR, 'site-share-key.json');
  if (existsSync(file)) shareKey = unsealSecret(JSON.parse(readFileSync(file, 'utf8')).key);
  else { const k = randomBytes(32); writeSecretFile('site-share-key.json', JSON.stringify({ v: 1, key: sealSecret(k), note: 'HMAC key for Site CMS share links. Rotating it revokes every link.' })); shareKey = k; }
  return shareKey;
}
const b64u = b => Buffer.from(b).toString('base64url');
const shareSig = (id, exp, site) => b64u(createHmac('sha256', shareSecret()).update(`site-share|${id}|${exp}|${site}`).digest());
export const SHARE_MAX_HOURS = 24 * 30;

/** Snapshot the current preview and return a link anyone can open until it expires (or is revoked). */
export function createShare(slug, { hours = 72, by = 'staff' } = {}) {
  const r = siteRow(slug);
  const pv = join(siteDir(r.slug), 'preview');
  if (!existsSync(join(pv, 'index.html'))) throw err('Build the preview first (press "Rebuild preview"), then create the share link.', 409, 'build the preview first (POST /api/sites/cms/<slug>/preview)');
  const h = Number(hours);
  if (!Number.isFinite(h) || h < 0.05 || h > SHARE_MAX_HOURS) throw err(`hours must be between 0.05 and ${SHARE_MAX_HOURS}`);
  const id = randomUUID().replace(/-/g, '').slice(0, 16), exp = Date.now() + Math.round(h * 3600_000);
  const dir = join(siteDir(r.slug), 'shares', id);
  cpSync(pv, dir, { recursive: true });
  db.prepare('INSERT INTO site_cms_shares (id, site, dir, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, r.slug, dir, exp, String(by).slice(0, 120), Date.now());
  const token = `${id}.${exp.toString(36)}.${shareSig(id, exp, r.slug)}`;
  return { id, token, url: `/site-share/${token}/`, expiresAt: exp };
}
export function listShares(slug) {
  return db.prepare('SELECT id, expires_at, created_by, created_at, revoked_at FROM site_cms_shares WHERE site = ? ORDER BY created_at DESC LIMIT 50').all(slugOf(slug))
    .map(s => ({ id: s.id, expiresAt: s.expires_at, createdBy: s.created_by, createdAt: s.created_at, revokedAt: s.revoked_at, active: !s.revoked_at && s.expires_at > Date.now() }));
}
export function revokeShare(slug, id) {
  const r = siteRow(slug);
  const row = db.prepare('SELECT dir FROM site_cms_shares WHERE id = ? AND site = ?').get(String(id), r.slug);
  if (!row) throw err('no such share link', 404);
  db.prepare('UPDATE site_cms_shares SET revoked_at = ? WHERE id = ?').run(Date.now(), String(id));
  rmSync(row.dir, { recursive: true, force: true });
  return { revoked: String(id) };
}
/** A share token → its snapshot folder, or null (bad signature, expired, revoked, unknown). Constant-time compare. */
export function resolveShare(token, now = Date.now()) {
  const m = /^([a-f0-9]{16})\.([a-z0-9]{1,12})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ''));
  if (!m) return null;
  const [, id, exp36, sig] = m, exp = parseInt(exp36, 36);
  const row = db.prepare('SELECT site, dir, expires_at, revoked_at FROM site_cms_shares WHERE id = ?').get(id);
  if (!row || row.revoked_at || row.expires_at !== exp) return null;
  const want = Buffer.from(shareSig(id, exp, row.site)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (exp <= now) return null;
  return { id, site: row.site, dir: row.dir, expiresAt: exp };
}

// ── publish, releases and rollback ─────────────────────────────────────────────────────────────────────────────────
/**
 * Rebuild into a new release folder, gate it, and open a pending deploy to data/sites/<slug>. Throws (status 422,
 * with .gate) when the gate fails. The gate always runs (gate.lighthouse: false skips only Lighthouse), and a release
 * whose build or gate failed is deleted, so only a gated build can be deployed (red-team r3 V1). The gate result goes
 * into the deploy request and from there into the signed receipt; gate.json beside the release keeps the full JSON.
 */
export async function publish(slug, { gate = { lighthouse: true }, requestedBy = 'staff', target = null } = {}) {
  const r = siteRow(slug);
  const rel = join(siteDir(r.slug), 'releases');
  mkdirSync(rel, { recursive: true });
  // sample facts nobody confirmed and strings still in another language never go live (the preview shows both)
  // round 20: the owner reads plain sentences (messages); the developer lines stay in details (and problems, as before)
  const blocked = ownerProblems(assembleSpec(r.slug));
  if (blocked.length) { const e = err(`publish blocked: ${blocked.length === 1 ? 'one thing needs' : `${blocked.length} things need`} you before this site can go live. The first: ${blocked[0].message}`, 409); e.messages = blocked.map(x => x.message); e.problems = e.messages; e.detail = blocked.map(x => x.detail); throw e; }
  const outDir = join(rel, String(Date.now()));
  let build, gateResult;
  try {
    build = await buildSite(assembleSpec(r.slug), { outDir, baseDir: r.base_dir, allowPath: confine(r.base_dir), publish: true });
    gateResult = await runQualityGate(outDir, { lighthouse: gate?.lighthouse !== false });
    if (!gateResult.ok) { const e = err(`quality gate failed: ${gateResult.failures.slice(0, 5).join('; ')}`, 422); e.gate = gateResult; throw e; }
  } catch (e) { rmSync(outDir, { recursive: true, force: true }); throw e; }
  writeFileSync(`${outDir}.gate.json`, JSON.stringify(gateResult, null, 1));   // beside the release, not inside it (it is not a site file)
  const deploy = requestDeploy({ siteDir: outDir, target: target || { adapter: 'folder', path: join(SITES_ROOT, r.slug), zip: false }, requestedBy, note: `CMS publish of ${r.slug}`, meta: { cmsSite: r.slug, pages: build.pages.length, needsReview: build.translations?.needsReview || 0 }, gate: gateResult });
  pruneReleases(r.slug);
  return { deploy, build: { pages: build.pages.length, ms: build.ms, warnings: build.warnings }, gate: deploy.meta.gate };
}

/** Keep every release a pending request points at, the 20 newest that were ever live, and the 5 newest of the rest. */
function pruneReleases(slug) {
  const rel = join(siteDir(slug), 'releases');
  if (!existsSync(rel)) return;
  const mine = listDeploys({ limit: 200 }).filter(d => d.meta?.cmsSite === slug);
  const keep = new Set([...mine.filter(d => d.status === 'pending'), ...mine.filter(d => d.status === 'deployed').slice(0, 20)].map(d => resolve(d.siteDir)));
  const dirs = readdirSync(rel).filter(n => statSync(join(rel, n)).isDirectory()).sort();
  dirs.filter(n => !keep.has(resolve(join(rel, n)))).slice(0, -5).forEach(n => { rmSync(join(rel, n), { recursive: true, force: true }); rmSync(join(rel, `${n}.gate.json`), { force: true }); });
}

/** Every release that went live, newest first; `live` marks the one served now; `available` whether it can be restored. */
export function listReleases(slug) {
  const mine = listDeploys({ limit: 200 }).filter(d => d.meta?.cmsSite === slugOf(slug) && d.status === 'deployed');
  return mine.map((d, i) => ({ deployId: d.id, live: i === 0, decidedAt: d.decidedAt, approver: d.approver, siteRoot: d.siteRoot, files: d.files, pages: d.meta?.pages ?? null, gate: d.meta?.gate ? { ok: d.meta.gate.ok, lighthouseMin: d.meta.gate.lighthouse?.min || null, axe: d.meta.gate.axe?.violations ?? null } : null, rollbackOf: d.meta?.rollbackOf || null, receiptId: d.receiptId, available: existsSync(d.siteDir) }));
}

/** Ask to put an earlier release back live: a pending deploy of the same files (checked unchanged), approved as usual. */
export function rollback(slug, deployId, { requestedBy = 'staff' } = {}) {
  const r = siteRow(slug);
  const d = getDeploy(deployId, false);
  if (!d || d.meta?.cmsSite !== r.slug) throw err('no such release for this site', 404);
  if (d.status !== 'deployed') throw err(`deploy ${deployId} is ${d.status}; only a release that went live can be restored`, 409);
  if (!existsSync(d.siteDir)) throw err('that release folder is no longer kept', 410);
  if (hashSite(d.siteDir).root !== d.siteRoot) throw err('that release changed on disk since it was published; refusing to restore it', 409);
  if (listDeploys({ limit: 200 }).some(x => x.meta?.cmsSite === r.slug && x.status === 'pending')) throw err('another publish is waiting for approval: approve or reject it first', 409);
  return requestDeploy({ siteDir: d.siteDir, target: d.target, requestedBy, note: `CMS rollback of ${r.slug} to ${deployId}`, meta: { cmsSite: r.slug, rollbackOf: deployId, gate: d.meta?.gate ?? null, pages: d.meta?.pages ?? null } });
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
// who acts: the authenticated principal, else 'local'; never a name from the request body (round-3 audit D5)
const who = actorOf;

/** Serve a file from a built folder (preview or share snapshot), confined to it. */
function serveFrom(root, sub, res, { csp, frame }) {
  let f = resolve(root, '.' + sub);
  const rel = relative(resolve(root), f);
  if (rel.startsWith('..') || isAbsolute(rel)) return res.status(403).end();
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
  if (!existsSync(f)) return res.status(404).type('text/plain').send('not found');
  if (frame) res.setHeader('X-Frame-Options', frame);
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.type(TYPES[extname(f).toLowerCase()] || 'application/octet-stream').sendFile(f);
}

export function installSiteCmsRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message, ...(e.gate ? { gate: { failures: e.gate.failures, axe: e.gate.axe && { violations: e.gate.axe.violations }, lighthouseMin: e.gate.lighthouse?.min } } : {}), ...(e.messages ? { messages: e.messages } : {}), ...(e.problems ? { problems: e.problems } : {}), ...(e.detail != null ? { detail: e.detail } : {}) }) : e.name === 'SiteBuildError' ? res.status(422).json({ error: 'the site does not build', problems: e.problems }) : next(e)));
  // Share links live outside /api: whoever holds a valid, unexpired, unrevoked signed link may read the snapshot, and
  // nothing else. Read-only: forms post nowhere, scripts run in an opaque-origin sandbox, search engines are told no.
  app.get(/^\/site-share\/([A-Za-z0-9._-]+)(\/.*)?$/, (req, res) => {
    const s = resolveShare(req.params[0]);
    if (!s) return res.status(404).type('text/plain').send('This preview link is not valid or has expired.');
    if (!req.params[1]) return res.redirect(301, `/site-share/${req.params[0]}/`);
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    serveFrom(s.dir, decodeURIComponent(req.params[1]), res, { csp: withSitesSandbox("frame-ancestors 'none'; form-action 'none'")[0], frame: 'DENY' });
  });
  app.get('/api/sites/cms', route((req, res) => res.json({ sites: listSites() })));
  // ADMIN SCOPE (server/mcp/auth.js ADMIN_API_ROUTES): import (POST /api/sites/cms), item and section DELETE,
  // publish/approve/reject, release rollback and share links. Section edits, uploads and previews are 'run'.
  app.post('/api/sites/cms', route(async (req, res) => {
    const { slug, spec, starter, brief, name, city, region, requestUrl, baseUrl } = req.body || {};
    if (!slugOf(slug)) return res.status(400).json({ error: 'slug is required' });
    if (starter === 'clinic') return res.status(201).json(await createClinicSite(slug, { name, city, region, requestUrl, baseUrl }));
    if (brief) return res.status(201).json(await createSiteFromBrief(slug, brief, { by: who(req), useModel: req.body?.useModel === false ? false : req.body?.useModel === true ? true : 'auto' }));
    if (!spec) return res.status(400).json({ error: 'send { slug, spec }, { slug, brief } or { slug, starter: "clinic", name, city }' });
    res.status(201).json(importSite(slug, spec, { by: who(req) }));   // images must be under data/site-cms/<slug>/media
  }));
  app.get('/api/sites/cms/:slug', route((req, res) => res.json(getSite(req.params.slug))));
  app.get('/api/sites/cms/:slug/spec', route((req, res) => res.json(assembleSpec(req.params.slug))));
  app.get('/api/sites/cms/:slug/section-types', route((req, res) => res.json({ fields: SECTION_FIELDS, addable: ADDABLE_SECTIONS, all: SECTION_TYPES })));
  // a person confirms a sample fact from the review list (registered before the generic /:collection/:id routes).
  // ADMIN scope (r5 R5-3): it clears the publish gate. Only collection/id/path/field are read from the body.
  app.post('/api/sites/cms/:slug/review/confirm', route((req, res) => {
    const { collection, id, path, field, items: many } = req.body || {};
    res.json(confirmPlaceholder(req.params.slug, { collection, id, path, field, items: Array.isArray(many) ? many.map(x => ({ collection: x?.collection, id: x?.id, path: x?.path })) : null }, { by: who(req) }));
  }));
  // pages and sections (registered before the generic /:collection/:id routes)
  app.patch('/api/sites/cms/:slug/pages/:page/sections/:sid', route((req, res) => res.json(updateSection(req.params.slug, req.params.page, req.params.sid, req.body?.set, { by: who(req) }))));
  app.post('/api/sites/cms/:slug/pages/:page/sections', route((req, res) => res.status(201).json(addSection(req.params.slug, req.params.page, req.body || {}, { by: who(req) }))));
  app.delete('/api/sites/cms/:slug/pages/:page/sections/:sid', route((req, res) => res.json(removeSection(req.params.slug, req.params.page, req.params.sid, { by: who(req) }))));
  app.post('/api/sites/cms/:slug/pages/:page/order', route((req, res) => res.json(reorderSections(req.params.slug, req.params.page, req.body?.order, { by: who(req) }))));
  // images
  app.get('/api/sites/cms/:slug/images', route((req, res) => res.json({ images: listImages(req.params.slug) })));
  app.post('/api/sites/cms/:slug/images', route(async (req, res) => res.status(201).json(await uploadImage(req.params.slug, req.body || {}, { by: who(req) }))));
  app.get('/api/sites/cms/:slug/media/:file', route((req, res) => {
    const r = siteRow(req.params.slug), file = String(req.params.file);
    if (!/^[a-z0-9._-]+\.(jpe?g|png|webp)$/i.test(file)) return res.status(400).end();
    serveFrom(r.base_dir, '/' + file, res, { csp: "default-src 'none'; img-src 'self'", frame: 'SAMEORIGIN' });
  }));
  // share links (admin)
  app.post('/api/sites/cms/:slug/shares', route((req, res) => res.status(201).json(createShare(req.params.slug, { hours: req.body?.hours ?? 72, by: who(req) }))));
  app.delete('/api/sites/cms/:slug/shares/:id', route((req, res) => res.json(revokeShare(req.params.slug, req.params.id))));
  // releases and rollback (admin)
  app.get('/api/sites/cms/:slug/releases', route((req, res) => res.json({ releases: listReleases(req.params.slug) })));
  app.post('/api/sites/cms/:slug/releases/:id/rollback', route((req, res) => res.status(201).json(rollback(req.params.slug, req.params.id, { requestedBy: who(req) }))));
  // collection items
  app.put('/api/sites/cms/:slug/:collection/:id', route((req, res) => res.json(saveItem(req.params.slug, req.params.collection, req.params.id, req.body?.data ?? req.body, { by: who(req) }))));
  app.delete('/api/sites/cms/:slug/:collection/:id', route((req, res) => res.json(deleteItem(req.params.slug, req.params.collection, req.params.id))));
  app.post('/api/sites/cms/:slug/preview', route(async (req, res) => res.json(await preview(req.params.slug))));
  // the preview is framed by the Site CMS panel: same-origin framing only (overrides the app's DENY for this path)
  app.get(/^\/api\/sites\/cms\/([a-z0-9-]+)\/preview(\/.*)?$/, route((req, res) => {
    const slug = req.params[0];
    if (!req.params[1]) return res.redirect(301, `/api/sites/cms/${slug}/preview/`);
    const root = join(siteDir(slug), 'preview');
    if (!existsSync(join(root, 'index.html'))) return res.status(404).type('text/plain').send('not built yet: POST /api/sites/cms/' + slug + '/preview');
    // a preview never submits patient data anywhere (form-action 'none'), and it runs as an opaque origin like /sites
    // (sandbox without allow-same-origin): script in a spec cannot call Chandra's API as same-origin (red-team r3 V1)
    serveFrom(root, decodeURIComponent(req.params[1]), res, { csp: withSitesSandbox("frame-ancestors 'self'; form-action 'none'")[0], frame: 'SAMEORIGIN' });
  }));
  app.post('/api/sites/cms/:slug/publish', route(async (req, res) => res.status(201).json(await publish(req.params.slug, { gate: { lighthouse: req.body?.lighthouse !== false }, requestedBy: who(req) }))));
  // the approver is the authenticated principal (or 'local' on a trusted loopback request), never a body field
  app.post('/api/sites/cms/:slug/publish/:id/approve', route(async (req, res) => res.json(await approvePublish(req.params.slug, req.params.id, { approver: who(req) }))));
  app.post('/api/sites/cms/:slug/publish/:id/reject', route((req, res) => res.json(rejectPublish(req.params.slug, req.params.id, { approver: who(req), reason: req.body?.reason }))));
}
