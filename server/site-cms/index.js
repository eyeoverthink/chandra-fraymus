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
import { buildSite, cellText, crossGroupPlaceholders, DEFAULT_SECTION_ID, defaultClinicSpec, eachLocalised, emergencyCheckOf, englishForNowOf, FIELD_LABELS, formTargets, groupedSampleWords, hiddenLocalesOf, isUntranslated, ownerProblems, placeholderImages, REVIEW_NOTES, runQualityGate, SECTION_TYPES, UI_STRINGS, uiTable } from '../media/site-builder.js';
import { BUILDER_WRITTEN_LOCALES } from '../media/site-ui-strings.js';
import { bidiControlIn, bidiFields, bidiMessage, codePointOf } from '../media/bidi.js';
import { isPlaceholderHost, placeholderHostsIn, publicUrlPlain, publicUrlProblem, siteUrlNormal, siteUrlPlain } from '../media/public-url.js';
import { foldDigits } from '../media/digits.js';
import { aliasProblems, ALIASES_MAX, PLACE_NAME_MAX, placeNameProblems } from '../media/city-names.js';
import { parseCsv, parseCsvTable, parseXliff, toCsv, toCsvTable, toXliff, TranslationFileError } from './translations.js';
import { hoursText, parseHoursText } from './hours.js';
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
  // round 21: so is "publish in English for now" (englishForNow), which only the CMS control records
  if (!fromBrief) { delete base.emergency; delete base.machineTranslationLater; delete base.nativeReviewConfirmed; delete base.englishForNow; }
  else delete base.englishForNow;
  delete base.siteUrlSet;   // round 22: who set the address is recorded only by the CMS control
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
export async function createClinicSite(slug, { name, city, region, requestUrl, baseUrl, email } = {}) {
  slug = slugOf(slug);
  const media = join(siteDir(slug), 'media');
  const spec = await defaultClinicSpec({ name: name || slug, city, region, requestUrl, baseUrl, ...(email ? { email } : {}), imageDir: media });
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
    if (f.length) out.push({ ...where, path, kind: 'placeholder', fields: f, label: first(node.title) || first(node.name) || first(node.q) || node.id || '', ...(typeof node.reviewNote === 'string' ? { note: node.reviewNote } : {}) });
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
  // round 21: everything else publishing refuses gets a line too, each with the control that fixes it (R21: the
  // emergency confirm, the receiver address and "publish in English" pointed at no control in the CMS)
  const spec = assembleSpec(slug);
  const problems = ownerProblems(spec);
  const englishNow = englishForNowOf(base), hidden = hiddenLocalesOf(spec);
  for (const r of out) if ((r.kind === 'translate' || r.kind === 'ui') && englishNow.has(String(r.locale || /\.([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)$/.exec(r.path || '')?.[1] || '').toLowerCase())) r.blocking = false;
  const emp = problems.filter(p => p.kind === 'emergency');
  if (emp.length) out.push({ collection: 'site', id: slug, path: 'emergency', kind: 'emergency', given: emp[0].given, reasons: emp.map(p => p.reason), canConfirm: emp.every(p => p.reason === 'unchecked' || p.reason === 'mismatch' || p.reason === 'uncertain'), message: emp.map(p => p.message).join(' ') });
  for (const p of problems.filter(x => x.kind === 'siteUrl')) out.push({ collection: 'site', id: slug, path: 'baseUrl', kind: 'siteUrl', url: p.url, message: p.message });
  for (const p of problems.filter(x => x.kind === 'formUrl')) out.push({ collection: 'site', id: slug, path: p.field, kind: 'formUrl', field: p.field, url: p.url, message: p.message });
  // round 22 ruling: a placeholder host anywhere else (an email, a link in a text) is a line with the text control at the
  // place it is written; a booking address left behind by a removed booking form points at the booking controls
  for (const p of problems.filter(x => x.kind === 'placeholderHost')) {
    if (p.field === 'bookingUrl') { out.push({ collection: 'site', id: slug, path: 'bookingUrl', kind: 'formUrl', field: 'bookingUrl', url: p.host, message: p.message }); continue; }
    for (const at of hostPlaces(slug, p.host)) out.push({ ...at, kind: 'placeholderHost', host: p.host, message: p.message });
  }
  for (const p of problems.filter(x => x.kind === 'claim')) out.push({ collection: 'site', id: slug, path: p.path, kind: 'claim', key: p.key, message: p.message });
  for (const c of COLLECTIONS) for (const it of items(slug, c)) for (const f of bidiFields(it.data)) out.push({ collection: c, id: it.id, path: f.path, kind: 'bidi', message: bidiMessage(f) });
  for (const f of bidiFields(base)) out.push({ collection: 'site', id: slug, path: f.path, kind: 'bidi', message: bidiMessage(f, /^brand\.name/.test(f.path) ? 'business name' : null) });
  const byLocale = new Map();
  for (const p of problems) if (p.kind === 'translate' || p.kind === 'ui') { const x = byLocale.get(p.locale) || { count: 0, ui: false }; if (p.kind === 'ui') x.ui = true; else x.count += p.count || 0; byLocale.set(p.locale, x); }
  for (const [l, x] of byLocale) {
    const lang = langEn(l);
    out.push({ collection: 'site', id: slug, path: `language.${l}`, kind: 'language', locale: l, count: x.count, ui: x.ui,
      message: `The ${lang} pages have ${x.count ? `${x.count} text${x.count > 1 ? 's' : ''} not yet in ${lang}` : ''}${x.count && x.ui ? ' and ' : ''}${x.ui ? 'their menu, buttons and form labels in English' : ''}. Fill them all at once with a translation file (export it, fill it, import it), or choose "Publish in English for now": the ${lang} pages then go live in English and stay out of the language menu until they are translated.` });
  }
  for (const l of englishNow) if (hidden.has(l)) {
    const rec = base.englishForNow?.[l] || {};
    out.push({ collection: 'site', id: slug, path: `language.${l}`, kind: 'language', locale: l, englishForNow: true, blocking: false,
      message: `${langEn(l)} is published in English for now (your choice${rec.by ? `, recorded by ${rec.by}` : ''}${rec.at ? ` on ${new Date(rec.at).toISOString().slice(0, 10)}` : ''}). Those pages stay out of the language menu until every text is translated.` });
  }
  // round 23: a language with many texts still to translate is one line, not one per text (R23: Nigeria's first list
  // had 1,379 lines, 681 starter phrases × 2 languages). The language line (translation file, or "Publish in English
  // for now") carries how many and a sample of them, each with its place, so one can still be typed in the editor.
  const lineLocale = r => String(r.locale || /\.([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)$/.exec(r.path || '')?.[1] || '').toLowerCase();
  const toFold = new Map();
  for (const r of out) if (r.kind === 'translate') { const l = lineLocale(r); if (!toFold.has(l)) toFold.set(l, []); toFold.get(l).push(r); }
  const folded = new Set();
  for (const [l, rs] of toFold) {
    const line = rs.length > TRANSLATE_LINES_MAX && out.find(r => r.kind === 'language' && String(r.locale).toLowerCase() === l);
    if (!line) continue;
    line.texts = rs.slice(0, 50).map(r => ({ collection: r.collection, id: r.id, path: r.path, text: r.text, from: r.from }));
    line.textCount = rs.length;
    folded.add(l);
  }
  if (folded.size) out.splice(0, out.length, ...out.filter(r => !((r.kind === 'translate' || r.kind === 'ui') && folded.has(lineLocale(r)))));
  // photos first: while the site still shows generated placeholder art, "add real photos" heads the list (it changes
  // the look more than anything else on it); it names where the placeholders are. Not a publish blocker.
  const pics = placeholderImages(spec);
  if (pics.placeholders) { const n = photosNotice(pics); out.unshift({ collection: 'site', id: slug, path: 'images', kind: 'photos', blocking: false, placeholders: pics.placeholders, real: pics.real, onlyPlaceholders: pics.onlyPlaceholders, where: pics.where.slice(0, 20), label: n.label, message: n.message }); }
  for (const r of out) r.action = reviewAction(r);
  return out;
}

/**
 * Round 24: what the owner reads about the pictures (the Review line, and the publish result). Placeholder art is
 * decoration on a live page (alt="", no link-preview picture), so publishing with it is allowed, knowingly: the line
 * says plainly that the site has no real photos yet. null when every picture is a real photo.
 */
export function photosNotice(pics) {
  if (!pics?.placeholders) return null;
  if (pics.onlyPlaceholders) {
    const label = `Your site has no real photos yet: all ${pics.placeholders} pictures are drawn placeholder art`;
    return { onlyPlaceholders: true, placeholders: pics.placeholders, label, message: `${label}. You can publish it like this: the drawings stay as decoration, screen readers skip them and shared links show no picture. Or upload your own photos in the Images tab first and pick them for each section.` };
  }
  const label = `Add real photos: ${pics.placeholders} of ${pics.total} pictures are still placeholder art`;
  return { onlyPlaceholders: false, placeholders: pics.placeholders, label, message: `${label}. Upload them in the Images tab and pick them for each section. Until then those drawings stay as decoration (screen readers skip them).` };
}

/** Round 22 ruling: where each CMS document writes host as a web or email address: [{ collection, id, path }]. */
function hostPlaces(slug, host) {
  const out = [];
  const walk = (v, path, where) => {
    if (typeof v === 'string') { if (placeholderHostsIn(v).includes(host)) out.push({ ...where, path }); return; }
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`, where));
    if (!isObj(v)) return;
    for (const [k, x] of Object.entries(v)) if (!['ui', 'baseUrl', 'siteUrlSet', 'englishForNow', 'uiTranslatedKeys'].includes(k)) walk(x, path ? `${path}.${k}` : k, where);
  };
  for (const c of COLLECTIONS) for (const it of items(slug, c)) walk(it.data, '', { collection: c, id: it.id });
  walk(JSON.parse(siteRow(slug).spec), '', { collection: 'site', id: slug });
  return out.filter(x => !/(^|\.)(engineUrl|action)$/.test(x.path));
}

/** Round 21: the control for one publish refusal (ownerProblems entry), the same as its Review list line's. */
export function problemAction(p) {
  const kind = p.kind === 'translate' ? 'language' : p.kind;
  return { kind: p.kind, ...(reviewAction({ ...p, kind, items: p.group ? [] : undefined }) || { type: 'none', label: '' }), ...(p.locale ? { locale: p.locale } : {}) };
}

/**
 * Round 21: the control that fixes a review line or a publish refusal (the Site CMS panel puts a button beside each):
 *   images · confirm · text (type it here) · translations (export / import, publish in English for now) · emergency ·
 *   formUrl · claim · siteUrl (round 22: the site's public address)
 */
export function reviewAction(r) {
  switch (r.kind) {
    case 'photos': return { type: 'images', label: 'Open Images' };
    case 'placeholder': {
      const n = r.items?.length || 0;
      // round 24: a big group asks for the count to be typed; clinics' opening hours can come from the hours file instead
      return { type: 'confirm', label: r.group ? `Confirm all ${n || ''}`.trim() : 'Confirm', ...(r.group && n > GROUP_CONFIRM_TYPED_MAX ? { typeCount: n } : {}),
        ...(r.group && r.field === 'hours' && n && r.items.every(x => x.collection === 'clinics') ? { hoursFile: { type: 'hoursFile', label: 'Import opening hours' } } : {}) };
    }
    case 'native': return { type: 'confirm', label: 'Confirm' };
    case 'translate': case 'review': return { type: 'text', label: 'Type it' };
    case 'bidi': return { type: 'text', label: 'Retype it' };
    case 'ui': case 'language': return { type: 'translations', locale: r.locale || /\.([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)$/.exec(r.path || '')?.[1] || null, label: r.englishForNow ? 'Open Translations' : 'Translate or publish in English' };
    case 'emergency': return { type: 'emergency', label: 'Open Emergency number' };
    case 'formUrl': return { type: 'formUrl', field: r.field, label: r.field === 'bookingUrl' ? 'Change the booking address' : 'Change the request form address', ...(r.field === 'bookingUrl' ? { remove: { type: 'removeBooking', label: 'Remove the booking form' } } : {}) };
    case 'placeholderHost': return r.field === 'bookingUrl' ? { type: 'formUrl', field: 'bookingUrl', label: 'Change the booking address', remove: { type: 'removeBooking', label: 'Remove the booking form' } } : { type: 'text', label: 'Retype it' };
    case 'claim': return { type: 'claim', key: r.key, label: 'Confirm' };
    case 'siteUrl': return { type: 'siteUrl', label: 'Set the site address' };
    default: return null;
  }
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
      // round 23 (R23: "The all details of 8 items …", "The description of 4 items … are"): the count is the subject
      if (r.group && r.items.length > GROUP_CONFIRM_TYPED_MAX) return `${groupedSampleWords(r.field, r.items.length)} Change them${r.field === 'hours' && r.items.every(x => x.collection === 'clinics') ? ' or import each clinic\'s own hours from a file' : ''}; if they really are true for every one of them, type ${r.items.length} and press "Confirm all ${r.items.length}".`;
      if (r.group) return `${groupedSampleWords(r.field, r.items.length)} Change them, or press "Confirm all ${r.items.length}" if they are true for every one of them.`;
      const many = (r.fields || []).length > 1 || r.fields?.[0] === '*';
      return `${r.label ? `"${String(r.label).slice(0, 80)}": the ` : 'The '}${fields} ${many ? 'are samples' : 'is a sample'} we filled in.${REVIEW_NOTES[r.note] ? ` ${REVIEW_NOTES[r.note]}` : ''} Change ${many ? 'them' : 'it'}, or press Confirm if ${many ? 'they are' : 'it is'} true for your business.`;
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
// round 23: past this many untranslated texts in one language, the Review list shows them as that language's one line
const TRANSLATE_LINES_MAX = 12;
function groupReview(out) {
  const listOf = path => { const m = /^(.*)\[\d+\]$/.exec(path || ''); return m ? m[1] : null; };
  // a list item (path ending in [n]) groups with its siblings in the same document; a whole collection item (path '')
  // groups with the other items of its collection (clinics, providers)
  const keyOf = (r, f) => (listOf(r.path) != null ? `${r.collection}|${r.id}|${listOf(r.path)}|${f}` : r.collection === 'site' ? null : `${r.collection}||${r.path || ''}|${f}`);
  const by = new Map();
  for (const r of out) if (r.kind === 'placeholder') for (const f of r.fields) { const k = keyOf(r, f); if (k == null) continue; if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
  const big = [...by].filter(([, rs]) => rs.length >= REVIEW_GROUP_MIN);
  if (!big.length) return crossGroup(out);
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
  crossGroup(out);
  return out;
}

/**
 * Round 23: the same sample field left on items of different pages and collections (three page descriptions, say)
 * becomes one "Confirm all" line too, the way publishing groups them (crossGroupPlaceholders). A line with a review
 * note (the privacy text's "have it reviewed") stays on its own, so its advice is read.
 */
function crossGroup(out) {
  const singles = out.filter(r => r.kind === 'placeholder' && !r.group && !r.note);
  const { groups } = crossGroupPlaceholders(singles.map((r, i) => ({ i, fields: r.fields })));
  if (!groups.length) return out;
  const drop = new Map();
  for (const g of groups) for (const x of g.items) { if (!drop.has(x.i)) drop.set(x.i, new Set()); drop.get(x.i).add(g.field); }
  const kept = [];
  for (const r of out) {
    const i = singles.indexOf(r);
    if (i < 0 || !drop.has(i)) { kept.push(r); continue; }
    const rest = r.fields.filter(f => !drop.get(i).has(f));
    if (rest.length) kept.push({ ...r, fields: rest });
  }
  for (const g of groups) {
    const items = g.items.map(x => ({ collection: singles[x.i].collection, id: singles[x.i].id, path: singles[x.i].path, label: singles[x.i].label }));
    kept.push({ collection: null, id: null, path: null, kind: 'placeholder', group: true, cross: true, field: g.field, fields: [g.field], items, label: `${items.length} items: ${items.map(x => x.label || x.id).join(', ')}` });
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

/** Round 24: a grouped confirm of more than this many items needs the owner to type the count. */
export const GROUP_CONFIRM_TYPED_MAX = 20;
// the typed count: the number itself, or its digits as typed (any script's digits; no other characters)
const countMatches = (count, n) => (typeof count === 'number' ? count === n : typeof count === 'string' && /^\p{Nd}+$/u.test(count) && Number(foldDigits(count)) === n);

/** Who confirmed which sample fact, newest first (red-team r5 R5-3: site-level confirms left no record before). */
export function listConfirmations(slug, limit = 200) {
  return db.prepare('SELECT collection, item, path, field, confirmed_by AS "by", confirmed_at AS "at" FROM site_cms_confirmations WHERE site = ? ORDER BY confirmed_at DESC, rowid DESC LIMIT ?').all(slugOf(slug), limit);
}

/**
 * A person confirms that a sample fact is true for this business (field omitted: every field of that object).
 * Admin scope over HTTP; `by` is the authenticated principal or 'local' (the route never reads a name from the body).
 * Every confirm, site-level ones included, is recorded in site_cms_confirmations.
 */
export function confirmPlaceholder(slug, { collection, id, path = '', field = null, items: many = null, count = null } = {}, { by = 'local' } = {}) {
  // round 19: "Confirm all" on a grouped review line confirms one field on every listed item (each recorded on its own)
  if (Array.isArray(many)) {
    if (!many.length || many.length > 500) throw err('Choose between 1 and 500 items to confirm at once.', 400, 'items must list 1 to 500 { collection, id, path } entries');
    if (!field) throw err('Say which detail to confirm for these items (for example the opening hours).', 400, 'a grouped confirm names the field (e.g. "hours")');
    // round 24 (R24: one click made 168 clinics' invented opening hours the business's own): past
    // GROUP_CONFIRM_TYPED_MAX items the owner types how many they are confirming, so the number is read, not clicked past
    if (many.length > GROUP_CONFIRM_TYPED_MAX && !countMatches(count, many.length)) {
      const what = fieldEn(field);
      throw err(`You are confirming the ${what} of ${many.length} places at once. They are samples we filled in, so type ${many.length} to confirm they are true for every one of them${field === 'hours' ? ', or import a file with each clinic\'s own opening hours' : ', or change them one by one'}.`, 400, `a grouped confirm of ${many.length} items (more than ${GROUP_CONFIRM_TYPED_MAX}) needs count: ${many.length}${count == null ? '' : ` (got ${JSON.stringify(count).slice(0, 40)})`}`);
    }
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

// ── round 21: owner controls for what used to need a new brief ──────────────────────────────────────────────────────
// R21: three publish refusals told the owner to do things the CMS had no control for (confirm the emergency number,
// change the receiver address, publish untranslated text in English). Each is a control now, recorded as the owner's
// word the way a brief records it (who and when, in site_cms_confirmations). ADMIN scope over HTTP (they clear the gate).
const saveBase = (r, base) => db.prepare('UPDATE site_cms_sites SET spec = ?, updated_at = ? WHERE slug = ?').run(JSON.stringify(base), Date.now(), r.slug);
const recordOwner = (r, path, field, by) => db.prepare('INSERT INTO site_cms_confirmations (site, collection, item, path, field, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
  .run(r.slug, 'site', r.slug, String(path).slice(0, 300), field == null ? null : String(field).slice(0, 120), String(by || 'local').slice(0, 120), Date.now());
const writeItem = (r, collection, id, data, by) => {
  db.prepare('UPDATE site_cms_items SET data = ?, updated_at = ?, updated_by = ? WHERE site = ? AND collection = ? AND id = ?').run(JSON.stringify(data), Date.now(), String(by).slice(0, 120), r.slug, collection, id);
  db.prepare('UPDATE site_cms_sites SET updated_at = ? WHERE slug = ?').run(Date.now(), r.slug);
};
const hasClinics = spec => (spec.pages || []).some(p => (p.sections || []).some(s => s.type === 'clinicFinder' || s.type === 'requestForm'));

/**
 * The emergency number the site prints ("If this is an emergency, call …"), and the owner's confirmation that it is
 * right for the business (the brief's emergencyNumberOverride). The footer line and the request form's notice are
 * rewritten with the new number in every language. A number that is not plain digits, or that carries another
 * country's calling code, is refused (a confirmation does not lift that, as in a brief).
 */
export async function setEmergencyNumber(slug, { number, confirm = false } = {}, { by = 'local' } = {}) {
  const r = siteRow(slug);
  const base = JSON.parse(r.spec), spec = assembleSpec(r.slug);
  if (!base.emergency && !hasClinics(spec)) throw err('This site has no emergency line to set.', 400, 'no clinic finder or request form on this site');
  // round 22: "۱۱۵" (Persian digits, as on Iranian signs) is 115
  const text = foldDigits(String(number ?? '').trim());
  if (!text) throw err('Type the emergency number visitors should call, for example 112.', 400, 'number is required');
  if (text.length > 60) throw err('Type only the emergency number (at most 60 characters).', 400, 'number longer than 60 characters');
  const prev = base.emergency || null;
  const em = { given: text, override: confirm === true, clinics: Array.isArray(prev?.clinics) ? prev.clinics : [] };
  const check = emergencyCheckOf({ ...spec, emergency: em });
  if (check.badFormat) throw err(`The emergency number "${text}" must be written in digits only (a + in front is fine), for example ${Object.values(check.expected || {})[0]?.[0] || '112'}. Visitors are told to call exactly what is written.`, 400, 'emergency number is not plain digits');
  if (check.wrongCountryCode?.length) throw err(`The emergency number "${text}" starts with the country code ${check.wrongCountryCode.join(', ')}, which is not the code of the country your clinics are in. Write the number as people dial it there.`, 400, `wrong country code ${check.wrongCountryCode.join(', ')}`);
  const { CLINIC_STARTER, emergencyLine } = await import('../media/site-spec.js');
  const { emergencyText } = await import('../media/emergency-numbers.js');
  const countries = (spec.pages || []).flatMap(p => (p.sections || []).filter(s => s.type === 'clinicFinder').flatMap(s => s.items || [])).map(c => c.address?.country).filter(Boolean);
  const codes = localesOf(r);
  const oldText = l => (prev?.given ? String(prev.given) : emergencyText(countries, l).text);
  // a line still as the starter wrote it is written again with the new number; a line the owner changed keeps their
  // words, with the old number replaced where it appears
  const rewrite = (cells, tpl) => {
    if (!isObj(cells)) return cells;
    const outCells = { ...cells };
    for (const l of codes) {
      const cur = cells[l], was = oldText(l);
      if (cur == null) continue;
      if (cellText(cur) === cellText(emergencyLine(tpl, l, was))) outCells[l] = emergencyLine(tpl, l, text);
      else if (was && cellText(cur).includes(was)) outCells[l] = isObj(cur) ? { ...cur, text: cur.text.split(was).join(text) } : String(cur).split(was).join(text);
    }
    return outCells;
  };
  if (base.footer?.note) {
    base.footer.note = rewrite(base.footer.note, CLINIC_STARTER.footerNote);
    if (Array.isArray(base.footer.placeholder)) { base.footer.placeholder = base.footer.placeholder.filter(f => f !== 'note'); if (!base.footer.placeholder.length) delete base.footer.placeholder; }
  }
  const t = Date.now();
  base.emergency = { ...check, clinics: em.clinics, setBy: String(by).slice(0, 120), setAt: t, ...(confirm === true ? { confirmedBy: String(by).slice(0, 120), confirmedAt: t } : {}) };
  db.transaction(() => {
    saveBase(r, base);
    for (const row of items(r.slug, 'pages')) {
      let changed = false;
      for (const s of row.data.sections || []) if (s.type === 'requestForm' && s.notice) { const n = rewrite(s.notice, CLINIC_STARTER.notice); if (JSON.stringify(n) !== JSON.stringify(s.notice)) { s.notice = n; changed = true; } }
      if (changed) writeItem(r, 'pages', row.id, row.data, by);
    }
    recordOwner(r, 'emergency', confirm === true ? `number ${text} confirmed` : `number ${text}`, by);
  })();
  const left = ownerProblems(assembleSpec(r.slug)).filter(p => p.kind === 'emergency');
  return { emergency: { given: text, override: confirm === true, blocked: left.length > 0 }, messages: left.map(p => p.message), by: String(by).slice(0, 120) };
}

/** The address a form sends visitors' details to: requestUrl (appointment request forms) or bookingUrl (booking form). */
export function setFormUrl(slug, { field, url } = {}, { by = 'local' } = {}) {
  const r = siteRow(slug);
  if (!['requestUrl', 'bookingUrl'].includes(field)) throw err('Choose the request form address or the booking address.', 400, 'field must be requestUrl or bookingUrl');
  const u = String(url ?? '').trim();
  const why = publicUrlProblem(u, field);
  if (why) throw err(`That address cannot receive the form: ${publicUrlPlain(u)}. Enter the public https address of the service that receives it.`, 400, why);
  const base = JSON.parse(r.spec);
  let n = 0;
  db.transaction(() => {
    if (field === 'bookingUrl') {
      if (!formTargets(assembleSpec(r.slug)).some(x => x.field === 'bookingUrl') && !base.booking) throw err('This site has no booking form.', 404, 'no booking section or booking settings');
      base.booking = { ...(base.booking || {}), engineUrl: u }; n++;
      saveBase(r, base);
    } else {
      for (const row of items(r.slug, 'pages')) {
        let changed = false;
        for (const s of row.data.sections || []) if (s.type === 'requestForm') { s.action = u; changed = true; n++; }
        if (changed) writeItem(r, 'pages', row.id, row.data, by);
      }
      if (!n) throw err('This site has no appointment request form.', 404, 'no requestForm section');
    }
    recordOwner(r, field, u.slice(0, 120), by);
  })();
  return { field, url: u, forms: n, by: String(by).slice(0, 120) };
}

/**
 * "Publish in English for now" for one locale: its untranslated text (and an English interface) no longer blocks
 * publishing; its pages go live with that text marked lang="en" and stay out of the language switcher, hreflang and the
 * sitemap until every string is translated. Recorded with who and when; on: false takes it back.
 */
export function setEnglishForNow(slug, { locale, on = true } = {}, { by = 'local' } = {}) {
  const r = siteRow(slug);
  const l = String(locale || '').toLowerCase();
  if (!localesOf(r).includes(l)) throw err(`${langEn(l || '?')} is not one of this site's languages.`, 400, `${l} is not one of ${localesOf(r).join(', ')}`);
  const base = JSON.parse(r.spec);
  const now = { ...(isObj(base.englishForNow) ? base.englishForNow : {}) };
  if (on) now[l] = { by: String(by).slice(0, 120), at: Date.now() }; else delete now[l];
  if (Object.keys(now).length) base.englishForNow = now; else delete base.englishForNow;
  db.transaction(() => { saveBase(r, base); recordOwner(r, `englishForNow.${l}`, on ? 'on' : 'off', by); })();
  const spec = assembleSpec(r.slug);
  return { locale: l, on: !!on, hidden: hiddenLocalesOf(spec).has(l), by: String(by).slice(0, 120) };
}

/**
 * Round 22: the site's public address (R22: every deploy said https://www.example.com in canonical, hreflang,
 * sitemap.xml and robots.txt, and nothing in the CMS could change it). The same checks as a form receiver (public https
 * host; no reserved, private or look-alike name) plus no placeholder name and no ?query or #part. Saved as
 * https://host[/path], recorded with who and when; the builder writes every absolute URL from it.
 */
export function setSiteUrl(slug, { url } = {}, { by = 'local' } = {}) {
  const r = siteRow(slug);
  const u = String(url ?? '').trim();
  const normal = siteUrlNormal(u);
  if (!normal) throw err(`That cannot be your site's address: ${siteUrlPlain(u)}. Enter the public address your site will live at, the one people type to reach it (it starts with https://).`, 400, `siteUrl refused: ${u.slice(0, 120)}`);
  const base = JSON.parse(r.spec);
  base.baseUrl = normal;
  base.siteUrlSet = { by: String(by).slice(0, 120), at: Date.now() };
  db.transaction(() => { saveBase(r, base); recordOwner(r, 'siteUrl', normal.slice(0, 120), by); })();
  return { url: normal, by: String(by).slice(0, 120) };
}

/**
 * Round 22 ruling: take the booking form off the site (every booking section, and the booking address with it), the
 * other way out when the owner has no booking engine yet. Recorded with who and when.
 */
export function removeBooking(slug, { by = 'local' } = {}) {
  const r = siteRow(slug);
  let removed = 0;
  db.transaction(() => {
    for (const row of items(r.slug, 'pages')) {
      const keep = (row.data.sections || []).filter(s => s.type !== 'booking');
      if (keep.length !== (row.data.sections || []).length) { removed += row.data.sections.length - keep.length; row.data.sections = keep; writeItem(r, 'pages', row.id, row.data, by); }
    }
    const base = JSON.parse(siteRow(r.slug).spec);
    if (base.booking?.engineUrl) { delete base.booking.engineUrl; saveBase(r, base); }
    recordOwner(r, 'booking', `removed ${removed} booking section(s)`, by);
  })();
  return { removed, by: String(by).slice(0, 120) };
}

/** A claim the site makes that the brief did not (a spa, a service): the owner confirms it is true for the business. */
export function confirmClaim(slug, { key } = {}, { by = 'local' } = {}) {
  const r = siteRow(slug);
  const k = String(key || '');
  if (!ownerProblems(assembleSpec(r.slug)).some(p => p.kind === 'claim' && p.key === k)) throw err('nothing to confirm here: the site makes no such claim that needs you.', 404, `no open claim ${k}`);
  const base = JSON.parse(r.spec);
  base.claims = { ...(isObj(base.claims) ? base.claims : {}), allowed: [...new Set([...(Array.isArray(base.claims?.allowed) ? base.claims.allowed : []), k])] };
  db.transaction(() => { saveBase(r, base); recordOwner(r, 'claims', k, by); })();
  return { confirmed: k, by: String(by).slice(0, 120) };
}

// ── round 21: one text, anywhere (the Review list's "Type it"), and translation files ────────────────────────────────
// Keys of fields that hold words a visitor reads; anything else (addresses of forms, image files, ids, settings) is
// not a text field. A localized cell ({ en, fr }) is text wherever it is.
const TEXT_KEYS = new Set(['email', 'name', 'title', 'text', 'body', 'tagline', 'subline', 'description', 'street', 'city', 'region', 'caption', 'quote', 'q', 'a', 'label', 'note', 'notice', 'bio', 'credentials', 'eyebrow', 'navLabel', 'consent', 'submitLabel', 'metaTitle', 'source', 'alt', 'slug', 'hoursText', 'specialty', 'bed', 'unit']);
// round 22: fields people type numbers into (R22: "۱۱۵" was refused as "not digits" and "not 115"); whatever digits are
// typed (Persian, Arabic-Indic, Devanagari, Bengali, Thai, fullwidth…) are saved as ASCII digits before any check
const DIGIT_FIELDS = new Set(['phone', 'fax', 'postalCode', 'postcode', 'zip', 'hours', 'hoursText', 'opens', 'closes', 'price', 'from', 'sizeM2', 'sleeps', 'number']);
/** Round 22: a copy of data with the digits in its number fields (DIGIT_FIELDS, at any depth) written as ASCII digits. */
function foldNumberFields(data, inField = false) {
  if (typeof data === 'string') return inField ? foldDigits(data) : data;
  if (Array.isArray(data)) return data.map(v => foldNumberFields(v, inField));
  if (!isObj(data)) return data;
  return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, foldNumberFields(v, inField || DIGIT_FIELDS.has(k))]));
}
const NOT_TEXT = new Set(['ui', 'params', 'hidden', 'palette', 'fonts', 'copy', 'security', 'geo', 'claims', 'emergency', 'englishForNow', 'uiTranslatedKeys', 'mapArt', 'action', 'engineUrl', 'url', 'href', 'src', 'id', 'booking', 'baseUrl', 'basePath', 'locales', 'defaultLocale', 'schemaType', 'social', 'images']);
const segsOf = path => String(path || '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
const LOCALE_SEG = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;
// round 22: one list of the localised texts a person may write, used by the translation file (export and import) and by
// "Type it" alike (R22: the export held site/booking.note, which the import's own NOT_TEXT check then refused: every
// hotel's translation file was accepted by the preview and refused by apply). It is the builder's walk over localised
// cells (eachLocalised: configuration subtrees left out), minus cells under a link, an id or a setting.
const NOT_TEXT_CELL = new Set(['action', 'engineUrl', 'url', 'href', 'src', 'id', 'baseUrl', 'basePath', 'schemaType', 'uiTranslatedKeys']);
function eachTextCell(data, codes, fn) {
  eachLocalised(data, codes instanceof Set ? codes : new Set(codes), (v, path) => { if (!segsOf(path).some(s => NOT_TEXT_CELL.has(s))) fn(v, path); });
}
const textCellPaths = (data, codes) => { const out = new Set(); eachTextCell(data, codes, (v, p) => out.add(segsOf(p).join('.'))); return out; };
function docOf(r, collection, id) {
  if (collection === 'site') return { data: JSON.parse(r.spec), save: (data, by) => saveBase(r, data) };
  if (!COLLECTIONS.includes(collection)) throw err('That kind of item cannot be edited here.', 400, `collection must be site or one of ${COLLECTIONS.join(', ')}`);
  const row = db.prepare('SELECT id, data FROM site_cms_items WHERE site = ? AND collection = ? AND id = ?').get(r.slug, collection, idOf(id));
  if (!row) throw err('That item no longer exists.', 404, `no ${collection} item ${id}`);
  return { data: JSON.parse(row.data), save: (data, by) => writeItem(r, collection, row.id, data, by) };
}
/** Where a text goes: the parent object and key, or a plain refusal. locales: the site's locales. */
function textSlot(data, path, locales, cells = null) {
  const seg = segsOf(path);
  if (!seg.length) throw err('That is not a text on the site.', 400, `${path}: not a text field`);
  const last = seg.at(-1), parent = seg.slice(0, -1).reduce((n, k) => (n == null ? n : n[k]), data);
  if (!parent || typeof parent !== 'object') throw err('That text is not on the site (any more).', 404, `${path}: no such field`);
  // a language's cell of a localised text: exactly the cells the translation file exports (eachTextCell)
  if (LOCALE_SEG.test(last) && !Array.isArray(parent) && (cells || textCellPaths(data, locales)).has(seg.slice(0, -1).join('.'))) {
    if (!locales.includes(last.toLowerCase())) throw err(`${langEn(last)} is not one of this site's languages.`, 400, `${path}: ${last} is not one of ${locales.join(', ')}`);
    return { parent, key: last };
  }
  if (seg.some(s => NOT_TEXT.has(s))) throw err('That is not a text on the site.', 400, `${path}: not a text field`);
  if (TEXT_KEYS.has(last) && typeof parent[last] === 'string') return { parent, key: last };
  throw err('That is not a text on the site.', 400, `${path}: not a text field (a localized cell or a plain text field)`);
}
const textProblem = (v, what = 'The text') => {
  if (typeof v !== 'string') return `${what} must be plain text.`;
  if (v.length > TEXT_MAX) return `${what} is too long (${TEXT_MAX} characters at most).`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) return `${what} contains an invisible control character. Type it again as plain text.`;
  const ch = bidiControlIn(v);
  if (ch) return `${what} contains a hidden character (${codePointOf(ch)}) that changes the direction of the text, so it could read differently from what you typed. Type it again without that character.`;
  return null;
};

/** Write one text: { collection, id, path, value }. A translation keeps the sample marks of the fact it translates. */
export function setText(slug, { collection, id, path, value } = {}, { by = 'staff' } = {}) {
  const r = siteRow(slug);
  const doc = docOf(r, collection, id);
  const { parent, key } = textSlot(doc.data, path, localesOf(r));
  let v = typeof value === 'string' ? value.trim() : value;
  // round 22: opening hours are written with ASCII digits, whatever digits were typed
  if (typeof v === 'string' && segsOf(path).some(s => DIGIT_FIELDS.has(s))) v = foldDigits(v);
  const bad = textProblem(v);
  if (bad) throw err(bad, 400, `${path}: refused`);
  if (!v) throw err('Type the text first (it cannot be empty).', 400, `${path}: empty`);
  // round 22 ruling: an email address is a real one (no reserved or placeholder name: it would reach nobody)
  if (key === 'email') {
    const dom = /^[^\s@<>"]+@([^\s@<>"]+\.[^\s@<>"]+)$/.exec(v)?.[1];
    if (!dom) throw err('Type a complete email address, like the one people should write to.', 400, `${path}: not an email address`);
    if (isPlaceholderHost(dom)) throw err(`${dom} is a name used only in examples and tests; email sent there reaches nobody. Type your real email address.`, 400, `${path}: placeholder email domain`);
  }
  parent[key] = v;
  doc.save(doc.data, by);
  return { collection, id, path, value: v };
}

const UI_KEYS = () => Object.keys(UI_STRINGS.en);
const placeholdersOf = s => (String(s).match(/\{\w+\}/g) || []).sort();
function contextOf(collection, docData, path, siteBase) {
  const seg = segsOf(path);
  const field = seg.filter(s => !/^\d+$/.test(s)).at(-1) || path;
  const what = { title: 'heading', text: 'text', body: 'text', description: 'page description (search results)', slug: 'web address part (letters, digits and dashes)', navLabel: 'menu label', eyebrow: 'small heading', q: 'question', a: 'answer', alt: 'picture description (for screen readers)', label: 'button or link text', notice: 'notice above the form', consent: 'consent checkbox', note: 'footer note', tagline: 'tagline', subline: 'line under the business name', name: 'name', caption: 'picture caption', bio: 'biography', submitLabel: 'send button' }[field] || field;
  const label = v => cellText(isObj(v) ? (v.en ?? Object.values(v)[0]) : v);
  if (collection === 'pages') {
    const si = seg[0] === 'sections' ? Number(seg[1]) : null;
    const s = si != null ? docData.sections?.[si] : null;
    return `Page "${label(docData.title) || docData.id}"${s ? `, ${SECTION_WORDS[s.type] || s.type} section` : ''}: ${what}`;
  }
  if (collection === 'clinics') return `Clinic "${label(docData.name)}": ${what}`;
  if (collection === 'providers') return `Clinician "${label(docData.name)}": ${what}`;
  if (collection === 'properties') return `Hotel "${label(docData.name)}": ${what}`;
  return `Whole site (${seg[0] === 'brand' ? 'business' : seg[0] === 'footer' ? 'footer' : seg[0]}): ${what}`;
}
const SECTION_WORDS = { hero: 'top', intro: 'introduction', cards: 'cards', gallery: 'gallery', amenities: 'amenities', testimonials: 'testimonials', location: 'location', faq: 'questions and answers', booking: 'booking', cta: 'call to action', clinicFinder: 'clinic list', providers: 'clinicians', properties: 'hotels', requestForm: 'appointment request form', teaser: 'summary' };

/**
 * Every string of one locale: [{ key, english, current, context, collection, id, path, ui? }]. key is
 * "<collection>/<id>/<path>" ("site/<path>" for the whole site, "ui/<key>" for the interface: menu, buttons, labels).
 * english is the English source (or, on a site with no English, the text the cell came from); current is the locale's
 * own text, empty while it is not translated yet.
 */
export function translationUnits(slug, locale) {
  const r = siteRow(slug);
  const codes = localesOf(r);
  const l = String(locale || '').toLowerCase();
  if (!codes.includes(l)) throw err(`${langEn(l || '?')} is not one of this site's languages (${codes.map(langEn).join(', ')}).`, 400, `${l} is not one of ${codes.join(', ')}`);
  const base = JSON.parse(r.spec);
  const def = String(base.defaultLocale || codes[0]).toLowerCase();
  const out = [];
  const docs = [...COLLECTIONS.flatMap(c => items(r.slug, c).map(it => ({ collection: c, id: it.id, data: it.data }))), { collection: 'site', id: r.slug, data: base }];
  const src = v => {
    if (v.en != null && cellText(v.en) && !isUntranslated(v.en)) return cellText(v.en);
    const un = Object.values(v).find(x => isUntranslated(x) && (x.from || 'en') === 'en');
    if (un) return un.text;
    const own = v[def] != null && !isUntranslated(v[def]) ? cellText(v[def]) : cellText(Object.values(v).find(x => cellText(x) && !isUntranslated(x)));
    return own || cellText(Object.values(v)[0]);
  };
  for (const d of docs) {
    eachTextCell(d.data, codes, (v, path) => {
      const cell = v[l];
      const current = cell == null || isUntranslated(cell) ? '' : cellText(cell);
      const key = d.collection === 'site' ? `site/${path}` : `${d.collection}/${d.id}/${path}`;
      const note = isUntranslated(cell) ? ' (not translated yet)' : isObj(cell) && cell.needsReview ? ' (machine translation: check it)' : '';
      out.push({ key, english: src(v), current, context: contextOf(d.collection, d.data, path, base) + note, collection: d.collection, id: d.id, path: `${path}.${l}` });
    });
  }
  // the interface (menu, buttons, form labels, error messages): a locale with English copies shows them empty
  const pending = new Set((Array.isArray(base.uiNeedsTranslation) ? base.uiNeedsTranslation : []).map(x => String(x).toLowerCase()));
  const done = new Set(Array.isArray(base.uiTranslatedKeys?.[l]) ? base.uiTranslatedKeys[l] : []);
  const have = uiTable(l, base.ui);
  for (const k of UI_KEYS()) {
    const en = UI_STRINGS.en[k];
    const cur = typeof have[k] === 'string' ? have[k] : '';
    const current = pending.has(l) && cur === en && !done.has(k) ? '' : cur;
    const ph = placeholdersOf(en);
    out.push({ key: `ui/${k}`, english: en, current, context: `Interface (menu, button, form label or message)${ph.length ? `: keep ${ph.join(' ')} exactly as written` : ''}${!current ? ' (not translated yet)' : ''}`, ui: k });
  }
  return out;
}

/** Export every string of one locale as CSV or XLIFF 2.0: { filename, mime, content, count, missing }. */
export function exportTranslations(slug, locale, { format = 'csv' } = {}) {
  const r = siteRow(slug);
  const units = translationUnits(r.slug, locale);
  const l = String(locale).toLowerCase();
  const fmt = String(format).toLowerCase();
  const missing = units.filter(u => !u.current).length;
  if (fmt === 'csv') return { filename: `${r.slug}-${l}.csv`, mime: 'text/csv; charset=utf-8', content: toCsv(units), count: units.length, missing };
  if (fmt === 'xliff' || fmt === 'xlf') return { filename: `${r.slug}-${l}.xlf`, mime: 'application/xliff+xml; charset=utf-8', content: toXliff({ srcLang: 'en', trgLang: l, original: r.slug, units }), count: units.length, missing };
  throw err('Choose CSV or XLIFF as the file type.', 400, 'format must be csv or xliff');
}

/**
 * Read a filled translation file back. apply: false (the default) only previews: { changes: [{ key, context, before,
 * after }], unchanged, skipped, refused: [{ line, key, message }] }; apply: true writes the changes. The whole file is
 * refused, with a plain message, when it is not a translation file or is for another language. Round 22: a line that
 * names a key this site does not have (or one a second time), holds text that is too long or has hidden direction
 * characters, or drops an interface {placeholder} is listed in refused with its reason, and the other lines still
 * apply; a file with nothing usable is refused, naming each line. A translation keeps the sample marks of the fact it
 * translates; a locale whose interface is complete leaves uiNeedsTranslation.
 */
export function importTranslations(slug, locale, { format = 'csv', content = '', apply = false } = {}, { by = 'staff' } = {}) {
  const r = siteRow(slug);
  const l = String(locale || '').toLowerCase();
  const units = translationUnits(r.slug, l);
  if (typeof content !== 'string' || content.length > 5_000_000) throw err('Choose the filled translation file (at most 5 MB).', 400, 'content must be a string of at most 5 MB');
  let rows;
  try { rows = String(format).toLowerCase() === 'csv' ? parseCsv(content) : ['xliff', 'xlf'].includes(String(format).toLowerCase()) ? parseXliff(content, { trgLang: l }) : null; }
  catch (e) { if (e instanceof TranslationFileError) throw err(e.message, 400, 'translation file refused'); throw e; }
  if (!rows) throw err('Choose CSV or XLIFF as the file type.', 400, 'format must be csv or xliff');
  const byKey = new Map(units.map(u => [u.key, u]));
  // round 22: every line is judged on its own (R22: one refused key, unnamed, refused a whole hotel file). A line that
  // cannot be used is listed with its line number, key and the reason; the others are previewed and applied. The checks
  // are the ones apply makes (the slot is the exporter's own list, eachTextCell), so apply never refuses what the
  // preview accepted. Only a file with nothing usable in it is refused, and that refusal names every line.
  const locales = localesOf(r);
  const docs = new Map(), cellsOf = new Map();
  const doc = (collection, id) => { const k = `${collection}/${id}`; if (!docs.has(k)) docs.set(k, docOf(r, collection, id)); return docs.get(k); };
  const cells = (collection, id) => { const k = `${collection}/${id}`; if (!cellsOf.has(k)) cellsOf.set(k, textCellPaths(doc(collection, id).data, locales)); return cellsOf.get(k); };
  const keyIn = x => `"${String(x.key || '(empty)').slice(0, 80)}"`;
  const refused = [];
  const refuse = (x, message) => refused.push({ line: x.line, key: String(x.key || '').slice(0, 200), message: `Line ${x.line} (${keyIn(x)}): ${message}` });
  const seen = new Set(), changes = [], skipped = [], same = [], uiFilled = [];
  for (const x of rows) {
    const u = byKey.get(x.key);
    if (!u) { refuse(x, 'this site does not have this text. Do not change the key column; export a fresh file from this site and fill that one.'); continue; }
    if (seen.has(x.key)) { refuse(x, 'this text appears twice in the file; only its first line is used. Keep one line for each text.'); continue; }
    seen.add(x.key);
    if (x.problem) { refuse(x, x.problem); continue; }
    const t = x.text.trim();
    if (!t) { skipped.push(x.key); continue; }
    const p = textProblem(t, 'The text');
    if (p) { refuse(x, p); continue; }
    if (u.ui && placeholdersOf(u.english).join() !== placeholdersOf(t).join()) { refuse(x, `it must keep ${placeholdersOf(u.english).join(' ') || 'no {placeholders}'} exactly as in the English (they are filled in on the page).`); continue; }
    if (!u.ui) { try { textSlot(doc(u.collection, u.id).data, u.path, locales, cells(u.collection, u.id)); } catch (e) { refuse(x, e.message); continue; } }
    if (u.ui) uiFilled.push(u.ui);
    if (t === u.current) { same.push(x.key); continue; }
    changes.push({ key: x.key, context: u.context, before: u.current, after: t, u });
  }
  const listed = xs => `${xs.slice(0, 10).map(x => x.message).join(' ')}${xs.length > 10 ? ` And ${xs.length - 10} more lines.` : ''}`;
  if (refused.length && !changes.length) {
    const e = err(`The file was not imported: ${refused.length === 1 ? 'its line' : `${refused.length} of its lines`} could not be used, and no other line changes anything. ${listed(refused)}`, 400, `${refused.length} line(s) refused: ${refused.slice(0, 20).map(x => `${x.line} ${x.key}`).join(', ')}`);
    e.refused = refused; e.messages = refused.map(x => x.message);
    throw e;
  }
  const preview = { locale: l, format: String(format).toLowerCase(), rows: rows.length, changes: changes.slice(0, 500).map(({ u, ...c }) => c), changed: changes.length, unchanged: same.length, skipped: skipped.length, refused, refusedMessage: refused.length ? `${refused.length} line${refused.length > 1 ? 's' : ''} will not be imported: ${listed(refused)}` : null, missingAfter: units.filter(u => !u.current).length - changes.filter(c => !c.before).length, applied: false };
  if (!apply || !changes.length) return preview;
  db.transaction(() => {
    const uiDone = [];
    for (const c of changes) {
      if (c.u.ui) { uiDone.push([c.u.ui, c.after]); continue; }
      const d = doc(c.u.collection, c.u.id);
      const { parent, key } = textSlot(d.data, c.u.path, locales, cells(c.u.collection, c.u.id));
      parent[key] = c.after;
    }
    if (uiFilled.length) {
      const site = doc('site', r.slug).data;
      site.ui = { ...(site.ui || {}), [l]: { ...(site.ui?.[l] || {}) } };
      for (const [k, v] of uiDone) site.ui[l][k] = v;
      const doneKeys = new Set([...(Array.isArray(site.uiTranslatedKeys?.[l]) ? site.uiTranslatedKeys[l] : []), ...uiFilled]);
      site.uiTranslatedKeys = { ...(isObj(site.uiTranslatedKeys) ? site.uiTranslatedKeys : {}), [l]: [...doneKeys] };
      if (Array.isArray(site.uiNeedsTranslation) && site.uiNeedsTranslation.map(x => String(x).toLowerCase()).includes(l)) {
        const have = uiTable(l, site.ui);
        if (UI_KEYS().every(k => doneKeys.has(k) || (typeof have[k] === 'string' && have[k] !== UI_STRINGS.en[k]))) {
          site.uiNeedsTranslation = site.uiNeedsTranslation.filter(x => String(x).toLowerCase() !== l);
          if (!site.uiNeedsTranslation.length) delete site.uiNeedsTranslation;
        }
      }
    }
    for (const d of docs.values()) d.save(d.data, by);
    recordOwner(r, `translations.${l}`, `${changes.length} imported${refused.length ? `, ${refused.length} line(s) refused` : ''}`, by);
  })();
  return { ...preview, applied: true, missingAfter: translationUnits(r.slug, l).filter(u => !u.current).length };
}

// ── round 24: opening hours per clinic from a file ─────────────────────────────────────────────────────────────────
// R24: 168 clinics got sample opening hours, and one click confirmed them all. The owner exports one line per clinic
// (its sample hours shown beside an empty "hours" column), fills the column in a spreadsheet, previews the import and
// applies it: each clinic gets its own hours and its sample mark for them goes. The round trip follows the translation
// file's: the key column is never edited, a bad line is listed with its line number and reason while the good lines
// still import, and a file with nothing usable is refused as a whole. Editing the hours is 'run' scope, like setText.
export const HOURS_COLUMNS = ['key', 'clinic', 'address', 'sample', 'hours'];
const isSampleHours = d => d.placeholder === true || (Array.isArray(d.placeholder) && (d.placeholder.includes('hours') || d.placeholder.includes('*')));
const clinicRows = slug => items(slug, 'clinics').map(it => ({ id: it.id, data: it.data }));
const clinicName = d => first(d.name) || d.id || '';
const clinicPlace = d => [first(d.address?.street), first(d.address?.city)].filter(Boolean).join(', ');

/** One line per clinic: { filename, mime, content, count, missing } (missing: clinics whose hours are still a sample). */
export function exportHours(slug) {
  const r = siteRow(slug);
  const rows = clinicRows(r.slug).map(({ id, data }) => {
    const sample = isSampleHours(data);
    return { key: `clinics/${id}`, clinic: clinicName(data), address: clinicPlace(data), sample: sample ? hoursText(data.hours) : '', hours: sample ? '' : hoursText(data.hours) };
  });
  if (!rows.length) throw err('This site has no clinics, so there are no opening hours to export.', 400, 'no clinics collection items');
  return { filename: `${r.slug}-opening-hours.csv`, mime: 'text/csv; charset=utf-8', content: toCsvTable(HOURS_COLUMNS, rows), count: rows.length, missing: rows.filter(x => !x.hours).length };
}

/**
 * Read a filled hours file back. apply: false (the default) previews: { rows, changes: [{ key, clinic, before, after }],
 * changed, unchanged, skipped, refused: [{ line, key, message }], refusedMessage, missingAfter }; apply: true writes the
 * changes and records them as the owner's word.
 */
export function importHours(slug, { content = '', apply = false } = {}, { by = 'staff' } = {}) {
  const r = siteRow(slug);
  if (typeof content !== 'string' || content.length > 2_000_000) throw err('Choose the filled opening hours file (at most 2 MB).', 400, 'content must be a string of at most 2 MB');
  let table;
  try { table = parseCsvTable(content); } catch (e) { if (e instanceof TranslationFileError) throw err(e.message, 400, 'hours file refused'); throw e; }
  if (!table.columns.includes('key') || !table.columns.includes('hours')) throw err('This is not an opening hours file from this site: its first line must name the columns key, clinic, address, sample and hours. Export the file again and type each clinic\'s hours in the "hours" column.', 400, 'hours file: no key/hours columns');
  const clinics = new Map(clinicRows(r.slug).map(c => [c.id, c]));
  const refused = [], changes = [], skipped = [], same = [], seen = new Set();
  const refuse = (x, key, message) => refused.push({ line: x.line, key: String(key).slice(0, 200), message: `Line ${x.line} ("${String(key || '(empty)').slice(0, 80)}"): ${message}` });
  for (const x of table.rows) {
    const key = String(x.cells.key || '').trim();
    const id = /^clinics\/(.+)$/.exec(key)?.[1];
    const c = id != null ? clinics.get(id) : null;
    if (!c) { refuse(x, key, 'this site does not have this clinic. Do not change the key column; export a fresh file from this site and fill that one.'); continue; }
    if (seen.has(id)) { refuse(x, key, 'this clinic appears twice in the file; only its first line is used. Keep one line for each clinic.'); continue; }
    seen.add(id);
    const typed = String(x.cells.hours || '').trim();
    if (!typed) { skipped.push(key); continue; }
    const got = parseHoursText(typed);
    if (got.problem) { refuse(x, key, `${clinicName(c.data)}: ${got.problem}`); continue; }
    const before = isSampleHours(c.data) ? '' : hoursText(c.data.hours);
    if (before && JSON.stringify(got.hours) === JSON.stringify(c.data.hours)) { same.push(key); continue; }
    changes.push({ key, clinic: clinicName(c.data), before, after: hoursText(got.hours), id, hours: got.hours });
  }
  const listed = xs => `${xs.slice(0, 10).map(x => x.message).join(' ')}${xs.length > 10 ? ` And ${xs.length - 10} more lines.` : ''}`;
  if (refused.length && !changes.length) {
    const e = err(`The file was not imported: ${refused.length === 1 ? 'its line' : `${refused.length} of its lines`} could not be used, and no other line changes anything. ${listed(refused)}`, 400, `${refused.length} line(s) refused`);
    e.refused = refused; e.messages = refused.map(x => x.message);
    throw e;
  }
  if (!changes.length && !same.length) throw err('The file has no opening hours filled in. Type each clinic\'s hours in the "hours" column (the "sample" column only shows what the site says now), then import it again.', 400, 'hours file: every hours cell is empty');
  const stillSample = [...clinics.values()].filter(c => isSampleHours(c.data) && !changes.some(x => x.id === c.id)).length;
  const preview = { rows: table.rows.length, changes: changes.slice(0, 500).map(({ id, hours, ...c }) => c), changed: changes.length, unchanged: same.length, skipped: skipped.length, refused, refusedMessage: refused.length ? `${refused.length} line${refused.length > 1 ? 's' : ''} will not be imported: ${listed(refused)}` : null, missingAfter: stillSample };
  if (!apply || !changes.length) return preview;
  db.transaction(() => {
    for (const ch of changes) {
      const data = clinics.get(ch.id).data;
      data.hours = ch.hours;
      delete data.hoursText;
      // the owner typed these hours: they are no longer a sample (as when the hours are edited in the CMS)
      if (Array.isArray(data.placeholder)) { data.placeholder = data.placeholder.filter(f => f !== 'hours'); if (!data.placeholder.length) delete data.placeholder; }
      writeItem(r, 'clinics', ch.id, data, by);
    }
    recordOwner(r, 'hours', `${changes.length} clinics imported from the hours file${refused.length ? `, ${refused.length} line(s) refused` : ''}`, by);
  })();
  return { ...preview, applied: true, missingAfter: clinicRows(r.slug).filter(c => isSampleHours(c.data) || !Array.isArray(c.data.hours) || !c.data.hours.length).length };
}

export function getSite(slug) {
  const r = siteRow(slug);
  const deploys = listDeploys({ limit: 200 }).filter(d => d.meta?.cmsSite === r.slug);
  return {
    slug: r.slug, baseDir: r.base_dir, base: JSON.parse(r.spec), updatedAt: r.updated_at, locales: localesOf(r),
    collections: Object.fromEntries(COLLECTIONS.map(c => [c, items(r.slug, c)])),
    publishes: deploys.slice(0, 10), live: deploys.find(d => d.status === 'deployed') || null, pending: deploys.find(d => d.status === 'pending') || null,
    releases: listReleases(r.slug), shares: listShares(r.slug), images: listImages(r.slug), review: reviewList(r.slug), confirmations: listConfirmations(r.slug, 50),
    settings: siteSettings(r.slug), blocking: ownerProblems(assembleSpec(r.slug)).map(p => ({ message: p.message, kind: p.kind, action: problemAction(p) })),
  };
}

/** Round 21: what the Site settings controls show (emergency number, form addresses, English-for-now languages). */
export function siteSettings(slug) {
  const r = siteRow(slug);
  const base = JSON.parse(r.spec), spec = assembleSpec(r.slug);
  const forms = formTargets(spec);
  return {
    emergency: base.emergency || hasClinics(spec) ? { given: base.emergency?.given || null, override: base.emergency?.override === true, confirmedBy: base.emergency?.confirmedBy || null, confirmedAt: base.emergency?.confirmedAt || null } : null,
    requestUrl: forms.find(x => x.field === 'requestUrl')?.url ?? null,
    bookingUrl: forms.find(x => x.field === 'bookingUrl')?.url ?? null,
    englishForNow: base.englishForNow || {},
    // round 22: the site's public address; set is false while it is missing, reserved or a placeholder
    siteUrl: { url: base.baseUrl || null, set: !!siteUrlNormal(base.baseUrl || ''), message: siteUrlNormal(base.baseUrl || '') ? null : siteUrlPlain(base.baseUrl || ''), by: base.siteUrlSet?.by || null, at: base.siteUrlSet?.at || null },
    hiddenLocales: [...hiddenLocalesOf(spec)],
    languages: localesOf(r).map(l => ({ code: l, name: langEn(l) })),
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
  // round 23: the town and district are a name, or one name per language; other names are a list of names
  if (collection === 'clinics' || collection === 'properties') {
    const what = collection === 'clinics' ? 'clinic' : 'hotel';
    for (const [f, word] of [['city', 'town'], ['district', 'district']]) {
      const why = placeNameProblems(data.address?.[f]);
      if (why.includes('tooLong')) p.push(`the ${what}'s ${word} is too long (80 characters at most)`);
      else if (why.length) p.push(`the ${what}'s ${word} must be a name, or one name for each language of the site`);
    }
    if (aliasProblems(data.aliases).length) p.push(`the ${what}'s other names must be a list of names (at most ${ALIASES_MAX}, each up to ${PLACE_NAME_MAX} characters)`);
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

/**
 * Round 23: a town or district typed for one language only keeps the name it had in the other languages (the clinic
 * editor has one City field per site language); one name for every language is stored as a plain name. Other names
 * are trimmed, emptied ones dropped.
 */
function settlePlaceNames(data, was, codes) {
  const out = { ...data, address: data.address ? { ...data.address } : data.address };
  for (const f of ['city', 'district']) {
    const v = out.address?.[f];
    if (!v || typeof v !== 'object') continue;
    const old = was?.address?.[f];
    const given = Object.fromEntries(Object.entries(v).map(([k, x]) => [k.toLowerCase(), String(x).trim()]).filter(([, x]) => x));
    const fallback = typeof old === 'string' ? old : null;
    const full = Object.fromEntries(codes.map(l => [l, given[l] || (old && typeof old === 'object' ? cellText(old[l]) : '') || fallback || Object.values(given)[0]]));
    for (const [k, x] of Object.entries(given)) if (!codes.includes(k)) full[k] = x;   // a language the site may add later
    out.address[f] = new Set(Object.values(full)).size === 1 && Object.keys(full).every(k => codes.includes(k)) ? Object.values(full)[0] : full;
  }
  if (Array.isArray(out.aliases)) { const a = [...new Set(out.aliases.map(x => String(x).trim()).filter(Boolean))]; if (a.length) out.aliases = a; else delete out.aliases; }
  return out;
}

/** Create or replace one item. The id in the URL wins over data.id. */
export function saveItem(slug, collection, id, data, { by = 'staff', position = null } = {}) {
  const r = siteRow(slug);
  if (!COLLECTIONS.includes(collection)) throw err('That kind of item cannot be edited here.', 400, `collection must be one of ${COLLECTIONS.join(', ')}`);
  id = idOf(id || data?.id || first(data?.name) || first(data?.title));
  if (!id) throw err('Give the item a name.', 400, 'an id is required');
  data = foldNumberFields(data);   // round 22: phone, postcode, hours and prices in ASCII digits
  const problems = validateItem(collection, data);
  if (problems.length) throw err(problems.join('; '));
  const existing = db.prepare('SELECT position, data FROM site_cms_items WHERE site = ? AND collection = ? AND id = ?').get(r.slug, collection, id);
  if (collection === 'clinics' || collection === 'properties') data = settlePlaceNames(data, existing ? JSON.parse(existing.data) : null, localesOf(r));
  const row = { ...data, id };
  if (collection === 'pages') ensureSectionIds(row);
  const t = Date.now();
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
      const n = Number(typeof value === 'string' ? foldDigits(value).trim() : value);   // round 22: "٤٥٠٠٠" is 45000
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
  // round 21: the sentence starts with a capital (R21: "publish blocked: …"), and each problem carries the control that
  // fixes it (actions[i] for messages[i]; the panel shows a button for each)
  if (blocked.length) { const e = err(`Publish blocked: ${blocked.length === 1 ? 'one thing needs' : `${blocked.length} things need`} you before this site can go live. The first: ${blocked[0].message}`, 409); e.messages = blocked.map(x => x.message); e.problems = e.messages; e.detail = blocked.map(x => x.detail); e.actions = blocked.map(problemAction); throw e; }
  const outDir = join(rel, String(Date.now()));
  let build, gateResult;
  try {
    build = await buildSite(assembleSpec(r.slug), { outDir, baseDir: r.base_dir, allowPath: confine(r.base_dir), publish: true });
    // round 22 ruling: the built files themselves carry no reserved or placeholder host (the last check before the gate)
    const left = builtPlaceholderHosts(outDir);
    if (left.length) { const e = err(`Publish blocked: the built site still contains ${left.slice(0, 3).map(x => x.host).join(', ')}, a name used only in examples and tests. Replace it in the Review list before publishing.`, 409, left.slice(0, 20).map(x => `${x.file}: ${x.host}`)); e.messages = [e.message]; e.actions = [{ type: 'none', label: '' }]; throw e; }
    gateResult = await runQualityGate(outDir, { lighthouse: gate?.lighthouse !== false });
    if (!gateResult.ok) { const e = err(`quality gate failed: ${gateResult.failures.slice(0, 5).join('; ')}`, 422); e.gate = gateResult; throw e; }
  } catch (e) { rmSync(outDir, { recursive: true, force: true }); throw e; }
  writeFileSync(`${outDir}.gate.json`, JSON.stringify(gateResult, null, 1));   // beside the release, not inside it (it is not a site file)
  const deploy = requestDeploy({ siteDir: outDir, target: target || { adapter: 'folder', path: join(SITES_ROOT, r.slug), zip: false }, requestedBy, note: `CMS publish of ${r.slug}`, meta: { cmsSite: r.slug, pages: build.pages.length, needsReview: build.translations?.needsReview || 0 }, gate: gateResult });
  pruneReleases(r.slug);
  // round 24: publishing with placeholder art is allowed, and the result says so in the owner's words
  const photos = photosNotice(placeholderImages(assembleSpec(r.slug)));
  return { deploy, build: { pages: build.pages.length, ms: build.ms, warnings: build.warnings }, gate: deploy.meta.gate, ...(photos ? { photos } : {}) };
}

/** Round 22 ruling: [{ file, host }] for every built text file that writes a placeholder host as an address. */
function builtPlaceholderHosts(dir) {
  const out = [];
  const walk = d => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.(html|xml|txt|json|js|css|webmanifest)$/i.test(f)) for (const host of placeholderHostsIn(readFileSync(p, 'utf8'))) out.push({ file: relative(dir, p), host }); } };
  walk(dir);
  return out;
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
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message, ...(e.gate ? { gate: { failures: e.gate.failures, axe: e.gate.axe && { violations: e.gate.axe.violations }, lighthouseMin: e.gate.lighthouse?.min } } : {}), ...(e.messages ? { messages: e.messages } : {}), ...(e.actions ? { actions: e.actions } : {}), ...(e.problems ? { problems: e.problems } : {}), ...(e.detail != null ? { detail: e.detail } : {}) }) : e.name === 'SiteBuildError' ? res.status(422).json({ error: 'the site does not build', problems: e.problems }) : next(e)));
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
    const { slug, spec, starter, brief, name, city, region, requestUrl, baseUrl, email } = req.body || {};
    if (!slugOf(slug)) return res.status(400).json({ error: 'slug is required' });
    if (starter === 'clinic') return res.status(201).json(await createClinicSite(slug, { name, city, region, requestUrl, baseUrl, email }));
    if (brief) return res.status(201).json(await createSiteFromBrief(slug, brief, { by: who(req), useModel: req.body?.useModel === false ? false : req.body?.useModel === true ? true : 'auto' }));
    if (!spec) return res.status(400).json({ error: 'send { slug, spec }, { slug, brief } or { slug, starter: "clinic", name, city }' });
    res.status(201).json(importSite(slug, spec, { by: who(req) }));   // images must be under data/site-cms/<slug>/media
  }));
  app.get('/api/sites/cms/:slug', route((req, res) => res.json(getSite(req.params.slug))));
  app.get('/api/sites/cms/:slug/spec', route((req, res) => res.json(assembleSpec(req.params.slug))));
  app.get('/api/sites/cms/:slug/section-types', route((req, res) => res.json({ fields: SECTION_FIELDS, addable: ADDABLE_SECTIONS, all: SECTION_TYPES })));
  // a person confirms a sample fact from the review list (registered before the generic /:collection/:id routes).
  // ADMIN scope (r5 R5-3): it clears the publish gate. Only collection/id/path/field are read from the body.
  // round 21: owner controls (ADMIN scope: they clear publish checks) and text / translation files ('run', like edits)
  app.post('/api/sites/cms/:slug/settings/emergency', route(async (req, res) => res.json(await setEmergencyNumber(req.params.slug, { number: req.body?.number, confirm: req.body?.confirm === true }, { by: who(req) }))));
  app.post('/api/sites/cms/:slug/settings/remove-booking', route((req, res) => res.json(removeBooking(req.params.slug, { by: who(req) }))));
  app.post('/api/sites/cms/:slug/settings/site-url', route((req, res) => res.json(setSiteUrl(req.params.slug, { url: req.body?.url }, { by: who(req) }))));
  app.post('/api/sites/cms/:slug/settings/form-url', route((req, res) => res.json(setFormUrl(req.params.slug, { field: req.body?.field, url: req.body?.url }, { by: who(req) }))));
  app.post('/api/sites/cms/:slug/settings/english-for-now', route((req, res) => res.json(setEnglishForNow(req.params.slug, { locale: req.body?.locale, on: req.body?.on !== false }, { by: who(req) }))));
  app.post('/api/sites/cms/:slug/review/claim', route((req, res) => res.json(confirmClaim(req.params.slug, { key: req.body?.key }, { by: who(req) }))));
  app.patch('/api/sites/cms/:slug/text', route((req, res) => res.json(setText(req.params.slug, { collection: req.body?.collection, id: req.body?.id, path: req.body?.path, value: req.body?.value }, { by: who(req) }))));
  app.get('/api/sites/cms/:slug/translations/:locale/export', route((req, res) => {
    const x = exportTranslations(req.params.slug, req.params.locale, { format: req.query?.format || 'csv' });
    res.setHeader('Content-Disposition', `attachment; filename="${x.filename.replace(/[^a-z0-9._-]/gi, '_')}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type(x.mime).send(x.content);
  }));
  app.post('/api/sites/cms/:slug/translations/:locale/import', route((req, res) => res.json(importTranslations(req.params.slug, req.params.locale, { format: req.body?.format, content: req.body?.content, apply: req.body?.apply === true }, { by: who(req) }))));
  app.post('/api/sites/cms/:slug/review/confirm', route((req, res) => {
    const { collection, id, path, field, items: many, count } = req.body || {};
    res.json(confirmPlaceholder(req.params.slug, { collection, id, path, field, items: Array.isArray(many) ? many.map(x => ({ collection: x?.collection, id: x?.id, path: x?.path })) : null, count: typeof count === 'number' || typeof count === 'string' ? count : null }, { by: who(req) }));
  }));
  // round 24: opening hours per clinic as a file ('run' scope, like the translation file: it edits the hours)
  app.get('/api/sites/cms/:slug/hours/export', route((req, res) => {
    const x = exportHours(req.params.slug);
    res.setHeader('Content-Disposition', `attachment; filename="${x.filename.replace(/[^a-z0-9._-]/gi, '_')}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type(x.mime).send(x.content);
  }));
  app.post('/api/sites/cms/:slug/hours/import', route((req, res) => res.json(importHours(req.params.slug, { content: req.body?.content, apply: req.body?.apply === true }, { by: who(req) }))));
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
