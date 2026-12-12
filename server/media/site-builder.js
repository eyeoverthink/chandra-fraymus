// Site builder: a typed site spec (JSON) → a static, multi-page, multi-language website folder, plus a quality gate.
//
// Model-optional by design. Every page is rendered from deterministic, accessible section templates; a model, when
// one answers, may only rewrite the copy strings inside the same spec (writeCopy). Markup, structure, SEO, contrast
// and images never depend on a model.
//
// buildSite(spec, { outDir, baseDir })      → folder: /index.html, /<lang>/<page>/index.html, assets/, sitemap.xml,
//                                              robots.txt, 404.html, site.json (normalised spec + build report)
// runQualityGate(outDir, { baseUrl })        → axe-core on every page + Lighthouse (mobile) per page, served from an
//                                              ephemeral 127.0.0.1 static server; fails on any serious/critical axe
//                                              violation or any Lighthouse category below 95
// checkLinks(outDir)                         → every internal href/src/srcset resolves to a file, every #fragment to an id
// contrast helpers                           → WCAG 2.x ratios; palettes are adjusted until every text pair is ≥ AA
//
// The build fails (throws SiteBuildError with a list of problems) when an image has no alt text, an internal link or
// anchor is missing, a page has no title, or (contrast: 'strict') a palette pair fails AA.
//
// Beyond hospitality (2026-12-07): clinicFinder (locations, hours, phone, services, a JS-only filter over a plain
// list, MedicalClinic JSON-LD), providers (Physician JSON-LD) and requestForm (POST to https only, whitelisted fields
// from REQUEST_FIELDS, a required notice, no free-text medical field without allowMedicalText, no payment wording).
// Booking engines must be https too. Every locale needs every interface string (built-in en/fr/es or spec.ui), the
// copy writer's industry/voice come from spec.copy, and each build writes _headers (HSTS, CSP, nosniff,
// Referrer-Policy, Permissions-Policy) plus a meta CSP on every page. defaultClinicSpec() is the clinic starter.
//
// Round-3 site fixes (2026-12-07): every localised string and alt text must exist in every locale (localeProblems; no
// English fallback), machine translations { text, needsReview } build but are counted (strictTranslations refuses
// them), date hints follow the locale (dateFormatHint), the header collapses into a disclosure menu below a measured
// width instead of wrapping (measureHeader), stand-alone links are ≥ 24 px themselves, a hotel group has a properties
// section with a required property picker in the booking form, and the clinic finder can sort by distance from a ZIP
// code using a bundled centroid table (server/media/zip-centroids.js). Briefs → specs: server/media/site-spec.js.
//
// Round-4 site fixes (2026-12-07): facts a starter invented carry placeholder: [fields] (placeholderList); the preview
// shows a "Sample" note per section, the report lists them, and buildSite { publish: true } / publishProblems refuse
// them, as they do needsTranslation cells (no model: the source text shows marked [EN]) and English interface copies
// (uiNeedsTranslation). repeatedImages flags the same art on several items. Addresses follow the country
// (addressLines). The gate checks header/footer boxes for overlaps at 1440/1024/390 (checkLayout). ZIP sort with
// nearby: true turns itself off with a warning when no bundled table covers the clinics.

import { locationCardSvg, coordsLabel, mapLinks, validGeo, MAP_CSS } from './site-map.js';
import { artPhoto } from './site-art.js';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromiumSandboxArgs } from '../browser/sandbox-flags.js';
import { nationalTable, pickZipTable, postalKey, ZIP_TABLES, zipLookup } from './zip-centroids.js';
import { placeholderHostsIn, publicUrlPlain, publicUrlProblem, siteUrlPlain, siteUrlProblem } from './public-url.js';
import { searchNorm } from './digits.js';
import { knownTownNames, namesOf } from './city-names.js';
import { NATIONAL_POSTAL, POSTAL_FORMATS } from './postal-centroids.js';
import { BUILDER_WRITTEN_LOCALES, DATE_LETTERS_EXTRA, FORM_ERRORS, LOCALE_INFO_EXTRA, SAMPLE_EXTRA, SEARCH_UI, UI_EXTRA, AREA_UI, localeChain, pickLocale } from './site-ui-strings.js';
import { starterKeyOf } from './site-starter-i18n.js';
import { checkEmergencyNumber } from './emergency-numbers.js';
import { bidiFields, bidiMessage } from './bidi.js';

export class SiteBuildError extends Error {
  constructor(problems) { super(`site build failed:\n- ${problems.join('\n- ')}`); this.name = 'SiteBuildError'; this.problems = problems; }
}

// ── small helpers ─────────────────────────────────────────────────────────────────────────────────────────────────
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** A clinic (or any item) with usable coordinates: geo { lat, lng } numeric and on the globe. */
const hasGeo = c => { const la = Number(c?.geo?.lat), lo = Number(c?.geo?.lng); return c?.geo != null && Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180; };
/**
 * Round 18: how a clinic finder sorts by distance. The postal table (the automatic choice over all clinics, else a
 * national table for the country with the most placeable clinics) that places the most clinics wins; a clinic is placed
 * by its own geo, else by its postcode in that table, read only in the table's own country (a Lviv 79000 is never looked
 * up as a Polish code). tbl null with two or more geo clinics: the area picker. on: at least two clinics can be placed
 * (one, on a one-clinic site). Returns { tbl, areas, on, sortable: Set, uncovered: [] }.
 */
// Round 21: countries whose postcodes contain letters (R21: the Canadian box opened a digits keypad for "H2X 1Y4").
// The postcode box is inputmode="text" when any clinic country is one of these, any clinic's code has a letter, or a
// table the finder reads is alphanumeric; "numeric" only when every code is digits.
export const ALPHA_POSTCODE_COUNTRIES = new Set(['CA', 'GB', 'UK', 'IE', 'NL', 'MT', 'AR', 'BN', 'SZ', 'SO', 'JM', 'GG', 'JE', 'IM', 'FK', 'GI', 'SH', 'PN', 'TC', 'KY', 'VG', 'BM', 'LC']);
export function postcodeHasLetters(items = [], tbl = null, more = null) {
  if (tbl?.alpha || (more || []).some(m => m.alpha)) return true;
  return items.some(c => ALPHA_POSTCODE_COUNTRIES.has(String(c.address?.country || '').toUpperCase().trim()) || /\p{L}/u.test(String(c.address?.postalCode || '')));
}
function finderPlan(s) {
  const items = s.items || [];
  const explicit = isObj(s.nearby) && s.nearby.table;
  const cc = c => String(c.address?.country || '').toUpperCase().trim();
  const inTable = (tbl, c) => {
    if (!tbl) return false;
    if (!explicit && cc(c) && (tbl.national ? cc(c) !== String(tbl.cc).toUpperCase() : !['US', 'CA'].includes(cc(c)))) return false;
    return !!zipLookup(tbl, c.address?.postalCode);
  };
  let placed = tbl => items.filter(c => hasGeo(c) || inTable(tbl, c));
  const pick = list => pickZipTable(s.nearby, list.map(c => c.address?.postalCode), { countries: list.map(c => c.address?.country) });
  const candidates = [pick(items)];
  if (!explicit && !candidates[0]) for (const country of new Set(items.map(cc).filter(Boolean))) candidates.push(pick(items.filter(c => cc(c) === country)));
  let tbl = null, best = -1;
  for (const t of candidates.filter(Boolean)) { const n = placed(t).length; if (n > best) { tbl = t; best = n; } }
  // round 19: a network across countries also reads every other clinic country's own national table (R19: 50 German
  // and 10 Austrian clinics; Austrians could not sort and the Austrian clinics had no distance). tbl.more holds them;
  // each clinic is placed only by its own country's table, and a visitor's code by the table whose format it has
  if (tbl?.national && !explicit) {
    const more = [...new Set(items.map(cc).filter(Boolean))].filter(k => k !== String(tbl.cc).toUpperCase()).map(nationalTable).filter(Boolean);
    if (more.length) tbl = { ...tbl, more };
  }
  const posIn = c => {
    if (hasGeo(c)) return [Number(c.geo.lat), Number(c.geo.lng)];
    if (!tbl) return null;
    if (inTable(tbl, c)) return zipLookup(tbl, c.address?.postalCode);
    const own = (tbl.more || []).find(t => String(t.cc).toUpperCase() === cc(c));
    return own ? zipLookup(own, c.address?.postalCode) : null;
  };
  if (tbl?.more) { const p = items.filter(c => posIn(c)); placed = () => p; }
  const sortable = tbl ? placed(tbl) : items.filter(hasGeo);
  const areas = !tbl && sortable.length > 1;
  const on = !!s.nearby && (tbl ? sortable.length >= Math.min(2, items.length) && sortable.length > 0 : areas);
  return { tbl: on || explicit ? tbl : null, areas: on && areas, on: on || !!explicit, sortable: new Set(sortable), uncovered: items.filter(c => !sortable.includes(c)), pos: posIn };
}
// round 20 review: Hebrew, Arabic, Tamil and Hindi pages get slugs in their own script (/he/מציאת-מרפאה/), written to disk
// as is and percent-encoded in every link (encPath); the English slugs those pages had before stay as redirect pages
export const NATIVE_SLUG_LOCALES = ['he', 'ar', 'ta', 'hi'];
const slugifyNative = s => String(s || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
const encPath = p => String(p).split('/').map(x => (x === '' || x === '.' || x === '..' ? x : encodeURIComponent(x))).join('/');
// the English slug each starter page had in these locales before round 20 (kept working as a redirect)
const OLD_SLUGS = { contact: 'contact', rooms: 'rooms', experiences: 'experiences', book: 'book', clinics: 'find-a-clinic', providers: 'our-clinicians', request: 'request-an-appointment', privacy: 'privacy' };
const slugify = s => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const paragraphs = v => (Array.isArray(v) ? v : String(v || '').split(/\n\s*\n/)).map(s => String(s).trim()).filter(Boolean);
const sha8 = buf => createHash('sha256').update(buf).digest('hex').slice(0, 8);

// ── localised values ─────────────────────────────────────────────────────────────────────────────────────────────────
// A copy value is a plain string (the same in every language: names, codes) or { en: "…", fr: "…" }. A locale's cell
// may also be { text, needsReview: true } when a machine translated it (server/media/site-spec.js): it renders like a
// string, the build report counts it, the CMS shows a review badge, and strictTranslations refuses it.
const LOC_KEY = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;
/** The text of one locale cell: a string, or a machine translation { text, needsReview }. */
export const cellText = x => (isObj(x) ? (typeof x.text === 'string' ? x.text : '') : x == null ? '' : String(x));
const isCell = x => typeof x === 'string' || typeof x === 'number' || (isObj(x) && typeof x.text === 'string' && Object.keys(x).every(k => k === 'text' || k === 'needsReview' || k === 'needsTranslation' || k === 'from'));
/** A cell that holds another language's text because no model could translate it: { text, needsTranslation, from }. */
export const isUntranslated = x => isObj(x) && x.needsTranslation === true && typeof x.text === 'string';

// ── placeholder facts (2026-12-07) ────────────────────────────────────────────────────────────────────────────────
// A starter (server/media/site-spec.js) that has to default a fact the brief did not give (a room count, a price, a
// size, opening hours, a policy, a service list, a bio) marks the object holding it: placeholder: ['price', 'hours'].
// The preview shows a visible "sample" note on that section, the build report lists them, the CMS review list shows
// them, and a publish build (buildSite { publish: true }) refuses until each is edited or confirmed by a person.
const PLACEHOLDER_SKIP = new Set(['englishForNow', 'ui', 'palette', 'fonts', 'copy', 'security', 'params', 'hidden', 'claims', 'emergency']);
/** Every object in the spec that still carries placeholder facts: [{ path, fields, label }]. */
export function placeholderList(spec) {
  const out = [];
  const label = node => cellText(isObj(node.title) ? Object.values(node.title)[0] : node.title) || cellText(isObj(node.name) ? Object.values(node.name)[0] : node.name) || cellText(isObj(node.q) ? Object.values(node.q)[0] : node.q) || node.id || '';
  const walk = (node, path) => {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (!isObj(node)) return;
    const f = node.placeholder === true ? ['*'] : Array.isArray(node.placeholder) ? node.placeholder.filter(x => typeof x === 'string') : [];
    if (f.length) out.push({ path: path || '(site)', fields: f, label: String(label(node)).slice(0, 80), ...(typeof node.reviewNote === 'string' ? { note: node.reviewNote } : {}) });
    for (const [k, v] of Object.entries(node)) if (k !== 'placeholder' && !PLACEHOLDER_SKIP.has(k) && v && typeof v === 'object') walk(v, path ? `${path}.${k}` : k);
  };
  walk(spec, '');
  return out;
}
const SAMPLE_UI = {
  en: { badge: 'Sample', note: 'Not from your brief, shown as an example: {list}. Edit or confirm each in the Site CMS before publishing.', page: 'Preview: {n} string(s) on this page are shown in {from} because no {lang} text exists yet. Translate them in the Site CMS before publishing.', chrome: 'Preview: the menu, buttons and form labels are shown in English until {lang} interface text is added.' },
  fr: { badge: 'Exemple', note: 'Absent de votre brief, montré à titre d’exemple : {list}. Modifiez ou confirmez chaque élément dans le CMS avant publication.', page: 'Aperçu : {n} texte(s) de cette page sont affichés en {from} faute de texte en {lang}. Traduisez-les dans le CMS avant publication.', chrome: 'Aperçu : le menu, les boutons et le formulaire restent en anglais tant que les textes d’interface en {lang} manquent.' },
  es: { badge: 'Ejemplo', note: 'No figura en su brief, se muestra como ejemplo: {list}. Edite o confirme cada elemento en el CMS antes de publicar.', page: 'Vista previa: {n} texto(s) de esta página se muestran en {from} porque aún no hay texto en {lang}. Tradúzcalos en el CMS antes de publicar.', chrome: 'Vista previa: el menú, los botones y el formulario se muestran en inglés hasta que se añadan los textos de interfaz en {lang}.' },
};
const FIELD_LABEL = { illustrative: 'illustrative generated photo (replace it with a real photo, or confirm it)', note: 'emergency number', price: 'price', 'price.from': 'price', sizeM2: 'size', sleeps: 'occupancy', hours: 'opening hours', services: 'services', text: 'description', body: 'text', a: 'answer', bio: 'bio', notice: 'reply time', description: 'description', title: 'name', street: 'address', items: 'items', '*': 'all details' };
/** Round 20: the owner-facing names of sample fields (the Site CMS review list). */
export const FIELD_LABELS = FIELD_LABEL;
/** Whether v is a { <locale>: text } object for a site with these locale codes. */
export function isLocalised(v, codes) {
  if (!isObj(v)) return false;
  const keys = Object.keys(v);
  return keys.length > 0 && keys.every(k => LOC_KEY.test(k)) && keys.some(k => codes.has(k.toLowerCase())) && Object.values(v).every(isCell);
}
// subtrees that hold configuration, not copy
const NOT_COPY = new Set(['englishForNow', 'ui', 'params', 'hidden', 'palette', 'fonts', 'copy', 'security', 'geo', 'translations', 'claims', 'mapArt', 'emergency']);
/** Visit every localised value in a spec: fn(value, path). */
export function eachLocalised(spec, codes, fn) {
  const walk = (node, path) => {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (!isObj(node)) return;
    if (isLocalised(node, codes)) return fn(node, path);
    for (const [k, v] of Object.entries(node)) if (!NOT_COPY.has(k) && v && typeof v === 'object') walk(v, path ? `${path}.${k}` : k);
  };
  walk(spec, '');
}
/**
 * Locale completeness (no English fallback): every localised value needs a non-empty cell for every site locale, and
 * prose that is always language-specific (image alt text, meta descriptions, request notices) cannot be one plain
 * string on a multi-language site. strictTranslations: a machine translation still waiting for review fails too.
 */
export function localeProblems(spec, { strictTranslations = false } = {}) {
  const codes = new Set(spec.locales.map(l => l.code));
  const out = [], review = [], untranslated = [];
  eachLocalised(spec, codes, (v, path) => {
    for (const c of codes) {
      if (!cellText(v[c]).trim()) out.push(`${path}: no text for "${c}" (a page never falls back to another language)`);
      else if (isUntranslated(v[c])) untranslated.push({ path: `${path}.${c}`, locale: c, from: v[c].from || null, text: v[c].text });
      else if (isObj(v[c]) && v[c].needsReview) review.push(`${path}.${c}`);
    }
  });
  if (codes.size > 1) {
    const prose = (v, where) => { if (typeof v === 'string' && v.trim()) out.push(`${where}: one plain string on a ${codes.size}-language site; give it per locale ({ ${[...codes].join(', ')} })`); };
    for (const p of spec.pages || []) {
      prose(p.description, `page ${p.id} description`);
      for (const s of p.sections || []) if (s.type === 'requestForm') prose(s.notice, `page ${p.id} section ${s.id} notice`);
    }
  }
  if (strictTranslations) for (const r of review) out.push(`${r}: machine translation not reviewed yet (strictTranslations)`);
  return { problems: out, needsReview: review, untranslated };
}
// JSON-LD sits inside <script>: escape <, > and & (no "</script>" or "<!--" can form) and the JS line separators.
const jsonLd = obj => `<script type="application/ld+json">${JSON.stringify(obj).replace(/[<>&\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))}</script>`;

// Font stacks are written into <style>. Each family must be a plain name (letters, digits, spaces, hyphens), optionally
// quoted; the stack is re-serialised from the parsed names, so no spec value reaches the CSS verbatim (red-team r3 V1:
// fonts.display = `x}</style><script src=…>` broke out of the style block).
const FONT_FAMILY = /^[A-Za-z0-9 \-]+$/;
const GENERIC_FONTS = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong']);
/** A safe CSS font-family list from a spec value, or null when any family is not a plain name. */
export function fontStack(v) {
  if (typeof v !== 'string' || !v.trim() || v.length > 300) return null;
  const out = [];
  for (const raw of v.split(',')) {
    const name = raw.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
    if (!name || !FONT_FAMILY.test(name)) return null;
    out.push(GENERIC_FONTS.has(name.toLowerCase()) ? name.toLowerCase() : `"${name}"`);
  }
  return out.join(',');
}

// ── colour and contrast (WCAG 2.x) ──────────────────────────────────────────────────────────────────────────────────
export function parseHex(hex) {
  let h = String(hex || '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(h)) h = h.split('').map(c => c + c).join('');
  if (!/^[0-9a-f]{6}$/i.test(h)) throw new Error(`not a colour: ${hex}`);
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
}
export const toHex = rgb => '#' + rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
export function luminance(hex) {
  const [r, g, b] = parseHex(hex).map(v => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrastRatio(a, b) { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); }
export const mix = (a, b, t) => toHex(parseHex(a).map((v, i) => v + (parseHex(b)[i] - v) * t));
const round2 = n => Math.round(n * 100) / 100;

// Move fg toward black or white (whichever the background allows more contrast with) until it reaches min.
export function ensureContrast(fg, bg, min) {
  const before = contrastRatio(fg, bg);
  if (before >= min) return { color: fg, before, after: before, changed: false };
  const target = contrastRatio('#000000', bg) >= contrastRatio('#ffffff', bg) ? '#000000' : '#ffffff';
  for (let t = 0.04; t <= 1.0001; t += 0.04) {
    const c = mix(fg, target, Math.min(1, t));
    const r = contrastRatio(c, bg);
    if (r >= min) return { color: c, before, after: r, changed: true };
  }
  return { color: target, before, after: contrastRatio(target, bg), changed: true };
}

export const DEFAULT_PALETTE = {
  bg: '#f6f1e7', surface: '#ede4d3', text: '#1e1b16', muted: '#5a5246', accent: '#7a5a22', onAccent: '#ffffff',
  dark: '#15201c', onDark: '#f2ece0', mutedOnDark: '#bdb6a8', accentOnDark: '#d9b97a', line: '#8a8170',
};
// [fg, bg, minimum, what]: text needs 4.5:1 (AA, normal size); borders and focus rings need 3:1 (1.4.11).
const CONTRAST_PAIRS = [
  ['text', 'bg', 4.5, 'body text'], ['text', 'surface', 4.5, 'body text on panels'],
  ['muted', 'bg', 4.5, 'secondary text'], ['muted', 'surface', 4.5, 'secondary text on panels'],
  ['accent', 'bg', 4.5, 'links and eyebrows'], ['accent', 'surface', 4.5, 'links on panels'],
  ['onAccent', 'accent', 4.5, 'button text'],
  ['onDark', 'dark', 4.5, 'text on dark bands'], ['mutedOnDark', 'dark', 4.5, 'secondary text on dark bands'],
  ['accentOnDark', 'dark', 4.5, 'accent on dark bands'],
  ['line', 'bg', 3, 'form borders'], ['line', 'surface', 3, 'form borders on panels'],
];

// Returns the palette with every pair at or above its minimum, plus what was changed. strict → throw instead.
export function enforcePalette(input = {}, { strict = false } = {}) {
  const p = { ...DEFAULT_PALETTE };
  for (const [k, v] of Object.entries(input || {})) if (k in DEFAULT_PALETTE && v) p[k] = toHex(parseHex(v));
  const adjustments = [], failures = [];
  for (const [fg, bg, min, what] of CONTRAST_PAIRS) {
    const r = ensureContrast(p[fg], p[bg], min);
    if (!r.changed) continue;
    if (strict) { failures.push(`${what}: ${fg} ${p[fg]} on ${bg} ${p[bg]} is ${round2(r.before)}:1, needs ${min}:1`); continue; }
    adjustments.push({ pair: `${fg} on ${bg}`, what, from: p[fg], to: r.color, before: round2(r.before), after: round2(r.after), min });
    p[fg] = r.color;
  }
  if (failures.length) throw new SiteBuildError(failures.map(f => `contrast ${f}`));
  // hero text sits on a photo under a scrim of the dark colour. Assume the worst pixel (pure white) and raise the
  // scrim opacity until hero text still clears 4.5:1 — legibility then does not depend on the photo.
  let scrim = 0.35;
  while (scrim < 0.95 && contrastRatio(p.onDark, mix('#ffffff', p.dark, scrim)) < 4.5) scrim += 0.01;
  const report = CONTRAST_PAIRS.map(([fg, bg, min, what]) => ({ pair: `${fg} on ${bg}`, what, ratio: round2(contrastRatio(p[fg], p[bg])), min }));
  report.push({ pair: 'onDark on hero scrim over white', what: 'hero text (worst case)', ratio: round2(contrastRatio(p.onDark, mix('#ffffff', p.dark, scrim))), min: 4.5 });
  return { palette: p, adjustments, report, scrim: round2(scrim) };
}

// ── built-in interface strings (spec.ui overrides) ──────────────────────────────────────────────────────────────────
// Every locale a site uses must have every key below, from this table or from spec.ui[<locale>]: the build fails
// otherwise, so a Spanish page can never fall back to English chrome. Request-form strings carry no payment wording.
const UI = {
  en: { skip: 'Skip to content', menu: 'Menu', mainNav: 'Main', langNav: 'Language', footerNav: 'Footer', breadcrumb: 'Breadcrumb', home: 'Home', book: 'Book a stay', arrival: 'Arrival', departure: 'Departure', adults: 'Adults', children: 'Children', rooms: 'Rooms', roomType: 'Room or suite', anyRoom: 'Any room or suite', promo: 'Promo code (optional)', search: 'Check availability', guests: 'Guests', stay: 'Your stay', errDates: 'Your departure date must be after your arrival date.', errRequired: 'Please choose an arrival and a departure date.', bookingNote: 'You will continue to our secure reservations partner to choose a rate and confirm. No payment is taken on this page.', from: 'From', perNight: 'per night', directions: 'Get directions', openMap: 'Open the map', notFound: 'Page not found', notFoundText: 'The page you were looking for has moved or no longer exists.', backHome: 'Return to the home page', address: 'Address', contact: 'Contact', follow: 'Follow us', rights: 'All rights reserved.', phone: 'Telephone', email: 'Email', dateHint: 'Format: {format}', sleeps: 'Sleeps', size: 'Size',
    request: 'Request an appointment', finderFilter: 'Filter clinics', byService: 'Service', byCity: 'City', allServices: 'All services', allCities: 'All cities', finderCount: '{n} of {total} clinics shown', finderNone: 'No clinic matches these filters. Choose “All” to see every clinic.', hours: 'Opening hours', services: 'Services', specialties: 'Specialties', languages: 'Languages', clinic: 'Clinic', acceptingNew: 'Accepting new patients', yourDetails: 'Your details', yourVisit: 'Your visit', fName: 'Full name', fEmail: 'Email', fPhone: 'Phone number', fContactMethod: 'How should we contact you?', contactPhone: 'Phone call', contactEmail: 'Email', fClinic: 'Clinic', anyClinic: 'Any clinic', fProvider: 'Clinician', anyProvider: 'No preference', fVisitType: 'Visit type', visitNew: 'New patient', visitReturning: 'Returning patient', fPreferredDate: 'Preferred date', fPreferredTime: 'Preferred time of day', timeAny: 'Any time', timeMorning: 'Morning', timeAfternoon: 'Afternoon', fReason: 'Reason for the visit (optional)', reasonHint: 'Share only what you are comfortable sharing.', optional: '(optional)', noticeTitle: 'Before you send', submitRequest: 'Send request', requestNote: 'We will contact you to confirm a time. Sending this form does not book an appointment.', privacy: 'Privacy notice',
    property: 'Hotel', chooseProperty: 'Choose a hotel', errProperty: 'Please choose a hotel.', zipLabel: 'ZIP or postal code', zipSort: 'Sort by distance', zipSorted: 'Sorted by distance from {zip}. Distances are approximate.', zipSameArea: 'Sorted by distance from {zip}. Clinics in the same postal area cannot be told apart, so they are listed by name, any clinic with exactly this code first. Distances are approximate.', zipUnknown: 'We do not know the code {zip}. The clinics are shown in the usual order.', distanceAway: 'About {d} away', distanceUnknown: 'Distance unknown' },
  fr: { skip: 'Aller au contenu', menu: 'Menu', mainNav: 'Principale', langNav: 'Langue', footerNav: 'Pied de page', breadcrumb: "Fil d'Ariane", home: 'Accueil', book: 'Réserver', arrival: 'Arrivée', departure: 'Départ', adults: 'Adultes', children: 'Enfants', rooms: 'Chambres', roomType: 'Chambre ou suite', anyRoom: 'Toutes les chambres et suites', promo: 'Code promotionnel (facultatif)', search: 'Voir les disponibilités', guests: 'Voyageurs', stay: 'Votre séjour', errDates: "La date de départ doit être postérieure à la date d'arrivée.", errRequired: "Veuillez choisir une date d'arrivée et une date de départ.", bookingNote: 'Vous serez redirigé vers notre partenaire de réservation sécurisé pour choisir un tarif et confirmer. Aucun paiement n’est demandé sur cette page.', from: 'À partir de', perNight: 'par nuit', directions: "Obtenir l'itinéraire", openMap: 'Ouvrir la carte', notFound: 'Page introuvable', notFoundText: "La page que vous cherchez a été déplacée ou n'existe plus.", backHome: "Retour à l'accueil", address: 'Adresse', contact: 'Contact', follow: 'Nous suivre', rights: 'Tous droits réservés.', phone: 'Téléphone', email: 'Courriel', dateHint: 'Format : {format}', sleeps: 'Capacité', size: 'Surface',
    request: 'Demander un rendez-vous', finderFilter: 'Filtrer les centres', byService: 'Service', byCity: 'Ville', allServices: 'Tous les services', allCities: 'Toutes les villes', finderCount: '{n} centre(s) affiché(s) sur {total}', finderNone: 'Aucun centre ne correspond à ces filtres. Choisissez « Tous » pour tout afficher.', hours: "Heures d'ouverture", services: 'Services', specialties: 'Spécialités', languages: 'Langues', clinic: 'Centre', acceptingNew: 'Accepte de nouveaux patients', yourDetails: 'Vos coordonnées', yourVisit: 'Votre consultation', fName: 'Nom complet', fEmail: 'Courriel', fPhone: 'Numéro de téléphone', fContactMethod: 'Comment souhaitez-vous être contacté ?', contactPhone: 'Appel téléphonique', contactEmail: 'Courriel', fClinic: 'Centre', anyClinic: "N'importe quel centre", fProvider: 'Praticien', anyProvider: 'Sans préférence', fVisitType: 'Type de consultation', visitNew: 'Nouveau patient', visitReturning: 'Patient déjà suivi', fPreferredDate: 'Date souhaitée', fPreferredTime: 'Moment de la journée', timeAny: "N'importe quand", timeMorning: 'Matin', timeAfternoon: 'Après-midi', fReason: 'Motif de la consultation (facultatif)', reasonHint: 'Ne partagez que ce que vous souhaitez partager.', optional: '(facultatif)', noticeTitle: 'Avant d’envoyer', submitRequest: 'Envoyer la demande', requestNote: 'Nous vous contacterons pour confirmer un horaire. Ce formulaire ne réserve pas de rendez-vous.', privacy: 'Politique de confidentialité',
    property: 'Hôtel', chooseProperty: 'Choisissez un hôtel', errProperty: 'Veuillez choisir un hôtel.', zipLabel: 'Code postal', zipSort: 'Trier par distance', zipSorted: 'Triés par distance depuis {zip}. Les distances sont approximatives.', zipSameArea: 'Triés par distance depuis {zip}. Les distances sont approximatives. Les centres d’une même zone postale ne peuvent pas être départagés : ils sont classés par nom, celui qui a exactement ce code en premier.', zipUnknown: 'Nous ne connaissons pas le code {zip}. Les centres sont affichés dans l’ordre habituel.', distanceAway: 'À environ {d}', distanceUnknown: 'Distance inconnue' },
  es: { skip: 'Saltar al contenido', menu: 'Menú', mainNav: 'Principal', langNav: 'Idioma', footerNav: 'Pie de página', breadcrumb: 'Ruta de navegación', home: 'Inicio', book: 'Reservar', arrival: 'Llegada', departure: 'Salida', adults: 'Adultos', children: 'Niños', rooms: 'Habitaciones', roomType: 'Habitación o suite', anyRoom: 'Cualquier habitación o suite', promo: 'Código promocional (opcional)', search: 'Ver disponibilidad', guests: 'Huéspedes', stay: 'Su estancia', errDates: 'La fecha de salida debe ser posterior a la de llegada.', errRequired: 'Elija una fecha de llegada y una de salida.', bookingNote: 'Continuará en la página segura de nuestro socio de reservas para elegir una tarifa y confirmar. En esta página no se cobra nada.', from: 'Desde', perNight: 'por noche', directions: 'Cómo llegar', openMap: 'Abrir el mapa', notFound: 'Página no encontrada', notFoundText: 'La página que busca se ha movido o ya no existe.', backHome: 'Volver a la página de inicio', address: 'Dirección', contact: 'Contacto', follow: 'Síganos', rights: 'Todos los derechos reservados.', phone: 'Teléfono', email: 'Correo electrónico', dateHint: 'Formato: {format}', sleeps: 'Capacidad', size: 'Superficie',
    request: 'Pedir una cita', finderFilter: 'Filtrar clínicas', byService: 'Servicio', byCity: 'Ciudad', allServices: 'Todos los servicios', allCities: 'Todas las ciudades', finderCount: 'Se muestran {n} de {total} clínicas', finderNone: 'Ninguna clínica coincide con estos filtros. Elija «Todos» para verlas todas.', hours: 'Horario', services: 'Servicios', specialties: 'Especialidades', languages: 'Idiomas', clinic: 'Clínica', acceptingNew: 'Acepta pacientes nuevos', yourDetails: 'Sus datos', yourVisit: 'Su consulta', fName: 'Nombre completo', fEmail: 'Correo electrónico', fPhone: 'Número de teléfono', fContactMethod: '¿Cómo prefiere que le contactemos?', contactPhone: 'Llamada telefónica', contactEmail: 'Correo electrónico', fClinic: 'Clínica', anyClinic: 'Cualquier clínica', fProvider: 'Profesional', anyProvider: 'Sin preferencia', fVisitType: 'Tipo de consulta', visitNew: 'Paciente nuevo', visitReturning: 'Paciente actual', fPreferredDate: 'Fecha preferida', fPreferredTime: 'Momento del día', timeAny: 'Cualquier hora', timeMorning: 'Mañana', timeAfternoon: 'Tarde', fReason: 'Motivo de la consulta (opcional)', reasonHint: 'Comparta solo lo que desee compartir.', optional: '(opcional)', noticeTitle: 'Antes de enviar', submitRequest: 'Enviar solicitud', requestNote: 'Le contactaremos para confirmar la hora. Enviar este formulario no reserva una cita.', privacy: 'Aviso de privacidad',
    property: 'Hotel', chooseProperty: 'Elija un hotel', errProperty: 'Elija un hotel.', zipLabel: 'Código postal', zipSort: 'Ordenar por distancia', zipSorted: 'Ordenadas por distancia desde {zip}. Las distancias son aproximadas.', zipSameArea: 'Ordenadas por distancia desde {zip}. Las distancias son aproximadas. Las clínicas de la misma zona postal no se pueden distinguir: se listan por nombre, primero la que tiene exactamente este código.', zipUnknown: 'No conocemos el código {zip}. Las clínicas se muestran en el orden habitual.', distanceAway: 'A unos {d}', distanceUnknown: 'Distancia desconocida' },
};
// round 6: de, it, pt, nl, da, af, el, ht, vi, ko, ja, zh, ar (server/media/site-ui-strings.js)
Object.assign(UI, UI_EXTRA);
// round 19: the request form's error messages (site-ui-strings.js FORM_ERRORS) in en / fr / es too
for (const c of ['en', 'fr', 'es']) Object.assign(UI[c], FORM_ERRORS[c]);
// round 22: the finder's search box (site-ui-strings.js SEARCH_UI), in every built-in table
for (const [c, t] of Object.entries(SEARCH_UI)) UI[c] = { ...(UI[c] || {}), ...t };
Object.assign(SAMPLE_UI, SAMPLE_EXTRA);
/** The interface-string keys a locale is missing (built-in table + spec.ui), so the build can refuse English fallbacks. */
export function missingUiStrings(code, specUi = {}) {
  const have = uiTable(code, specUi);
  return Object.keys(UI.en).filter(k => typeof have[k] !== 'string');
}
/**
 * A locale's interface strings: built-in tables and spec.ui merged along localeChain (round 17: the full tag first, so
 * zh-TW reads the Traditional table and never the Simplified one; pt-BR reads pt-BR, then pt). No English filled in.
 */
export function uiTable(code, specUi = {}) {
  const out = {};
  for (const k of localeChain(code).reverse()) Object.assign(out, UI[k] || {}, specUi?.[k] || {});
  return out;
}
export const UI_LOCALES = Object.keys(UI);
/** Built-in English interface strings (tests use them to prove a non-English page carries none). */
export const UI_STRINGS = UI;
// Date hints follow the locale's own day/month/year order and words for them, the way a date picker in that locale
// shows it: es "dd/mm/aaaa", fr "jj/mm/aaaa", en-US "mm/dd/yyyy", en-GB "dd/mm/yyyy". The region comes from the
// locale code (en-US), else locale.dateLocale, else its og locale (en_GB by default for "en").
const DATE_LETTERS = { en: ['dd', 'mm', 'yyyy'], fr: ['jj', 'mm', 'aaaa'], es: ['dd', 'mm', 'aaaa'], it: ['gg', 'mm', 'aaaa'], pt: ['dd', 'mm', 'aaaa'], de: ['TT', 'MM', 'JJJJ'], nl: ['dd', 'mm', 'jjjj'], ...DATE_LETTERS_EXTRA };
export const dateTagOf = l => l.dateLocale || (l.code.includes('-') ? l.code : String(l.og || l.code).replace('_', '-'));
export function dateFormatHint(tag, letters) {
  const [D, M, Y] = Array.isArray(letters) && letters.length === 3 ? letters : DATE_LETTERS[String(tag).split('-')[0].toLowerCase()] || DATE_LETTERS.en;
  let parts;
  try { parts = new Intl.DateTimeFormat(tag, { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' }).formatToParts(new Date(Date.UTC(2026, 10, 23))); } catch { return `${Y}-${M}-${D}`; }
  return parts.map(p => (p.type === 'day' ? D : p.type === 'month' ? M : p.type === 'year' ? Y : p.value.replace(/[‎‏]/g, ''))).join('');
}
const LOCALE_INFO = { en: ['English', 'en_GB'], fr: ['Français', 'fr_FR'], de: ['Deutsch', 'de_DE'], es: ['Español', 'es_ES'], it: ['Italiano', 'it_IT'], pt: ['Português', 'pt_PT'], nl: ['Nederlands', 'nl_NL'], ja: ['日本語', 'ja_JP'], zh: ['中文', 'zh_CN'], ar: ['العربية', 'ar_AR'], he: ['עברית', 'he_IL'], ...LOCALE_INFO_EXTRA };
const RTL = new Set(['ar', 'he', 'fa', 'ur']);
/** A locale code in canonical BCP 47 case (pt-br → pt-BR, zh-tw → zh-TW); the code itself when Intl cannot parse it. */
export const langTag = code => { try { return Intl.getCanonicalLocales(String(code))[0] || String(code); } catch { return String(code); } };
// "Português (Brasil)": the language's own name for a regional tag, first letter upper case
const regionalName = (tag, fallback) => { try { const n = new Intl.DisplayNames([tag], { type: 'language', languageDisplay: 'standard' }).of(tag); return n ? n.charAt(0).toLocaleUpperCase(tag) + n.slice(1) : fallback; } catch { return fallback; } };

// ── spec normalisation ──────────────────────────────────────────────────────────────────────────────────────────────
export const SECTION_TYPES = ['hero', 'intro', 'cards', 'gallery', 'amenities', 'testimonials', 'location', 'faq', 'booking', 'cta', 'clinicFinder', 'providers', 'requestForm', 'properties', 'teaser'];
// teaser: a summary of another page's items on the home page (of: rooms | properties | clinics | providers, limit)
export const TEASER_OF = ['rooms', 'properties', 'clinics', 'providers'];
/** The items a teaser section summarises, read from the sections that own them (one source of truth). */
export function teaserSource(spec, of) {
  const secs = (spec.pages || []).flatMap(p => p.sections || []);
  if (of === 'rooms') return secs.filter(s => s.type === 'cards' && s.schema === 'rooms').flatMap(s => s.items || []);
  const type = { properties: 'properties', clinics: 'clinicFinder', providers: 'providers' }[of];
  return type ? secs.filter(s => s.type === type).flatMap(s => s.items || []) : [];
}
export const DEFAULT_SECTION_ID = { booking: 'booking', hero: 'top', clinicFinder: 'clinics', providers: 'providers', requestForm: 'request', properties: 'hotels' };
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
// schema.org MedicalSpecialty enumeration members (for JSON-LD medicalSpecialty; free-text specialties are shown, not emitted)
export const MEDICAL_SPECIALTIES = ['Anesthesia', 'Cardiovascular', 'CommunityHealth', 'Dentistry', 'Dermatology', 'DietNutrition', 'Emergency', 'Endocrine', 'Gastroenterologic', 'Genetic', 'Geriatric', 'Gynecologic', 'Hematologic', 'Infectious', 'LaboratoryScience', 'Midwifery', 'Musculoskeletal', 'Neurologic', 'Nursing', 'Obstetric', 'Oncologic', 'Optometric', 'Otolaryngologic', 'Pathology', 'Pediatric', 'PharmacySpecialty', 'Physiotherapy', 'PlasticSurgery', 'Podiatric', 'PrimaryCare', 'Psychiatric', 'PublicHealth', 'Pulmonary', 'Radiography', 'Renal', 'RespiratoryTherapy', 'Rheumatologic', 'SpeakingTherapy', 'Surgical', 'Toxicologic', 'Urologic'];

// Request-form fields the builder knows. A spec picks from this list only; anything else (a diagnosis box, a card
// number) is refused. `medical` fields collect free text that may hold health information: they need an explicit
// allowMedicalText: true on the section, and the build report then carries a warning.
// Request-form bot friction (round 5). The page adds a honeypot field (off-screen, aria-hidden, tabindex -1) and the time
// the form was open (form_ms); site.js holds a submit made sooner than minSubmitMs (default 3 s) and drops one with the
// honeypot filled. That is friction, not protection: a bot can POST straight to the receiver. The receiver owns
// enforcement — FORM_RECEIVER_DUTIES goes into every build report next to each form's action.
export const FORM_MIN_MS = 3000;
export const formMinMs = s => Math.max(0, Math.min(20000, Math.floor(Number(s?.minSubmitMs ?? FORM_MIN_MS)) || 0));
export const FORM_RECEIVER_DUTIES = [
  'drop (accept silently, do not store or forward) any request whose honeypot field is not empty',
  'treat form_ms below the form\'s minimum as a bot signal; an empty form_ms means the page ran without JavaScript, not a bot',
  'rate-limit per client address and per contact (phone/email), e.g. 5 requests per hour, and answer 429 beyond it',
  'validate every field server-side again (lengths, allowed values); the page\'s checks are for people, not a boundary',
];
export const REQUEST_FIELDS = {
  name: { group: 'you', kind: 'text', label: 'fName', autocomplete: 'name', maxlength: 120 },
  email: { group: 'you', kind: 'email', label: 'fEmail', autocomplete: 'email', maxlength: 200 },
  phone: { group: 'you', kind: 'tel', label: 'fPhone', autocomplete: 'tel', maxlength: 40 },
  contactMethod: { group: 'you', kind: 'select', label: 'fContactMethod', options: [['phone', 'contactPhone'], ['email', 'contactEmail']] },
  clinic: { group: 'visit', kind: 'clinic', label: 'fClinic' },
  provider: { group: 'visit', kind: 'provider', label: 'fProvider' },
  visitType: { group: 'visit', kind: 'select', label: 'fVisitType', options: [['new', 'visitNew'], ['returning', 'visitReturning']] },
  preferredDate: { group: 'visit', kind: 'date', label: 'fPreferredDate' },
  preferredTime: { group: 'visit', kind: 'select', label: 'fPreferredTime', options: [['any', 'timeAny'], ['morning', 'timeMorning'], ['afternoon', 'timeAfternoon']] },
  reason: { group: 'visit', kind: 'textarea', label: 'fReason', hint: 'reasonHint', maxlength: 500, medical: true },
};
// Words that make a request form read like a checkout. Refused in form copy unless the section sets allowPaymentWording.
const PAYMENT_WORDS = /\b(pay|pays|paying|payment|payments|paid|prepay|credit card|debit card|card number|cvv|deposit|checkout|billing|pago|pagos|pagar|tarjeta|dep[oó]sito|cobro|paiement|payer|carte bancaire|acompte)\b/i;

/** An https: URL or a reason it is not one. http: targets are refused: form data must not travel in clear text. */
function httpsProblem(url, what) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:') return `${what} must use https:// (http: is refused: the form would send visitors' data unencrypted): ${url}`;
    if (u.protocol !== 'https:') return `${what} must be an absolute https:// URL: ${url}`;
    return null;
  } catch { return `${what} must be an absolute https:// URL`; }
}
// round 19: what a telephone field accepts, for the browser's own check (no JavaScript) and the page script's: digits in
// any script (\p{N}: Devanagari, Arabic-Indic, full-width) with spaces and + ( ) - . /, 5 to 40 characters
export const TEL_PATTERN = '[\\p{N}\\s\\+\\(\\)\\-\\.\\/]{5,40}';
const fieldList = s => (Array.isArray(s.fields) && s.fields.length ? s.fields : ['name', 'phone', 'email', 'contactMethod', 'clinic', 'visitType', 'preferredDate', 'preferredTime'])
  .map(f => (typeof f === 'string' ? { name: f } : { ...f }));

function normaliseSpec(raw) {
  const problems = [], warnings = [];
  const spec = JSON.parse(JSON.stringify(raw || {}));
  if (!spec.brand?.name) problems.push('brand.name is required');
  const locales = (spec.locales?.length ? spec.locales : ['en']).map(l => {
    const code = (typeof l === 'string' ? l : l.code || '').toLowerCase();
    if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(code)) problems.push(`locale code ${JSON.stringify(code)} is not a BCP 47 language tag`);
    // round 8: a regional tag (pt-BR, es-MX, en-GB, fr-CA, zh-TW) reads its base language's strings and keeps its full
    // tag (canonical case) in <html lang>, hreflang, og:locale and the switcher; its name says the region
    const tag = langTag(code), base = code.split('-')[0];
    // round 18 review: a language without a bundled name is named by its endonym (Čeština, not "cs")
    const endonym = () => { try { const n = new Intl.DisplayNames([base], { type: 'language', fallback: 'none' }).of(base); return n ? n.charAt(0).toLocaleUpperCase(base) + n.slice(1) : code; } catch { return code; } };
    const [name0, og0] = LOCALE_INFO[base] || [endonym(), code.replace('-', '_')];
    const regional = code.includes('-');
    const name = regional ? regionalName(tag, name0) : name0;
    const og = regional ? tag.replace('-', '_') : og0;
    return { code, tag, name: (typeof l === 'object' && l.name) || name, og: (typeof l === 'object' && l.og) || og, dir: RTL.has(base) ? 'rtl' : 'ltr' };
  });
  if (new Set(locales.map(l => l.code)).size !== locales.length) problems.push('locales repeat');
  spec.locales = locales;
  spec.defaultLocale = spec.defaultLocale || locales[0]?.code;
  if (!locales.some(l => l.code === spec.defaultLocale)) problems.push(`defaultLocale ${spec.defaultLocale} is not in locales`);
  spec.baseUrl = String(spec.baseUrl || 'https://www.example.com').replace(/\/+$/, '');
  try { const u = new URL(spec.baseUrl); if (!/^https?:$/.test(u.protocol)) throw new Error(); } catch { problems.push('baseUrl must be an absolute http(s) URL'); }
  if (!Array.isArray(spec.pages) || !spec.pages.length) problems.push('pages must be a non-empty array');
  const ids = new Set();
  (spec.pages || []).forEach((p, i) => {
    if (!p.id) p.id = i === 0 ? 'home' : slugify(typeof p.title === 'string' ? p.title : `page-${i}`);
    if (ids.has(p.id)) problems.push(`page id ${p.id} repeats`); ids.add(p.id);
    p.home = i === 0;
    if (!p.title) problems.push(`page ${p.id}: title is required`);
    if (!Array.isArray(p.sections) || !p.sections.length) problems.push(`page ${p.id}: sections must be a non-empty array`);
    const sectionIds = new Set();
    (p.sections || []).forEach((s, j) => {
      if (!SECTION_TYPES.includes(s.type)) problems.push(`page ${p.id} section ${j}: unknown type ${JSON.stringify(s.type)} (allowed: ${SECTION_TYPES.join(', ')})`);
      s.id = slugify(s.id || DEFAULT_SECTION_ID[s.type] || s.type) || `s${j}`;
      const where = `page ${p.id} section ${j} (${s.type})`;
      if (s.type === 'clinicFinder') {
        if (!Array.isArray(s.items) || !s.items.length) problems.push(`${where}: items must list at least one clinic`);
        (s.items || []).forEach((c, k) => {
          if (!c.name) problems.push(`${where} clinic ${k}: name is required`);
          if (!c.address?.street || !c.address?.city) problems.push(`${where} clinic ${k}: address.street and address.city are required`);
          c.id = slugify(c.id || (typeof c.name === 'string' ? c.name : Object.values(c.name || {})[0]) || `clinic-${k}`);
          for (const h of c.hours || []) {
            const bad = (h.days || []).filter(d => !DAYS.includes(d));
            if (!Array.isArray(h.days) || !h.days.length || bad.length) problems.push(`${where} clinic ${c.id}: hours days must be schema.org day names (${DAYS.join(', ')})${bad.length ? `, not ${bad.join(', ')}` : ''}`);
            if (!/^\d{2}:\d{2}$/.test(h.opens || '') || !/^\d{2}:\d{2}$/.test(h.closes || '')) problems.push(`${where} clinic ${c.id}: hours opens/closes must be HH:MM`);
          }
          for (const m of c.schemaSpecialties || []) if (!MEDICAL_SPECIALTIES.includes(m)) problems.push(`${where} clinic ${c.id}: schemaSpecialties "${m}" is not a schema.org MedicalSpecialty`);
          if (c.geo && !(Number.isFinite(Number(c.geo.lat)) && Number.isFinite(Number(c.geo.lng)))) problems.push(`${where} clinic ${c.id}: geo needs numeric lat and lng`);
        });
        if (s.nearby) {
          // an explicit table (nearby: { table }) is a promise the site made, so a wrong one fails the build; the automatic
          // choice (nearby: true, the brief default) turns distance sort off with a warning when no bundled table covers
          // every clinic (round-4: a Portland brief failed because only a Phoenix table ships). See zip-centroids.js
          // for how to add a region.
          const explicit = isObj(s.nearby) && s.nearby.table;
          if (explicit && !ZIP_TABLES[s.nearby.table]) problems.push(`${where}: nearby.table ${JSON.stringify(s.nearby.table)} is not a bundled postal-code table (have: ${Object.keys(ZIP_TABLES).join(', ')})`);
          // Round 17: a clinic with geo { lat, lng } needs no table; with geo on every clinic the finder sorts by distance
          // from a clinic area the visitor picks. Round 18: a clinic that neither a table nor its own coordinates place is
          // listed after the sortable ones, marked "distance unknown", instead of switching distance sort off for the
          // whole network (R18: one clinic in Lviv, or one in Ankara without geo, did that). Sorting is off only when
          // fewer than two clinics can be placed.
          const plan = finderPlan(s);
          const uncovered = plan.uncovered;
          const named = list => list.map(c => `${c.id} (${c.address?.postalCode || 'no postal code'})`).join(', ');
          const bundled = `bundled: every US ZIP code and Canadian postal code at area level, national tables for ${Object.keys(NATIONAL_POSTAL).join(', ')}, plus ${Object.keys(ZIP_TABLES).join(', ')}`;
          if (explicit) {
            if (plan.tbl) for (const c of uncovered) problems.push(`${where} clinic ${c.id}: postal code ${JSON.stringify(c.address?.postalCode)} is not in ${plan.tbl.id}; give the clinic geo { lat, lng } so it can be sorted by distance`);
          } else if (!plan.on) {
            // name the clinics whose own code no bundled table knows (the ones that keep the others from sorting)
            const own = uncovered.filter(c => !pickZipTable(true, [c.address?.postalCode], { countries: [c.address?.country] }));
            if (own.length) uncovered.splice(0, uncovered.length, ...own);
            warnings.push(`${where}: sort by distance is off: no bundled postal-code table covers ${named(uncovered)} (${bundled}). Give ${uncovered.length === 1 ? 'that clinic' : 'each of these clinics'} geo { lat, lng } (with geo on every clinic the finder sorts by distance from a clinic area the visitor picks), or add a table to server/media/zip-centroids.js.`);
            delete s.nearby;
          } else if (uncovered.length) {
            warnings.push(`${where}: sort by distance covers ${plan.sortable.size} of ${(s.items || []).length} clinics; ${named(uncovered)} ${uncovered.length === 1 ? 'is' : 'are'} listed after the others, marked "distance unknown": no bundled postal-code table covers ${uncovered.length === 1 ? 'it' : 'them'} and ${uncovered.length === 1 ? 'it has' : 'they have'} no geo (${bundled}). Give ${uncovered.length === 1 ? 'that clinic' : 'each of these clinics'} geo { lat, lng } to sort ${uncovered.length === 1 ? 'it' : 'them'} too.`);
          }
        }
      }
      if (s.type === 'properties') {
        if (!Array.isArray(s.items) || !s.items.length) problems.push(`${where}: items must list at least one property`);
        (s.items || []).forEach((h, k) => {
          if (!h.name) problems.push(`${where} property ${k}: name is required`);
          h.id = slugify(h.id || (typeof h.name === 'string' ? h.name : cellText(Object.values(h.name || {})[0])) || `property-${k}`);
          if (h.bookingCode != null && !/^[A-Za-z0-9_.-]{1,40}$/.test(String(h.bookingCode))) problems.push(`${where} property ${h.id}: bookingCode must be letters, digits, . _ - (it is sent to the booking engine)`);
        });
      }
      if (s.type === 'providers') {
        if (!Array.isArray(s.items) || !s.items.length) problems.push(`${where}: items must list at least one provider`);
        (s.items || []).forEach((v, k) => {
          if (!v.name) problems.push(`${where} provider ${k}: name is required`);
          v.id = slugify(v.id || (typeof v.name === 'string' ? v.name : Object.values(v.name || {})[0]) || `provider-${k}`);
          if (v.photo && !v.image) v.image = v.photo;
          for (const m of v.schemaSpecialties || []) if (!MEDICAL_SPECIALTIES.includes(m)) problems.push(`${where} provider ${v.id}: schemaSpecialties "${m}" is not a schema.org MedicalSpecialty`);
          for (const l of v.languages || []) if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(l)) problems.push(`${where} provider ${v.id}: languages must be BCP 47 codes (e.g. "en", "es"), not ${JSON.stringify(l)}`);
        });
      }
      if (s.type === 'teaser') {
        if (!TEASER_OF.includes(s.of)) problems.push(`${where}: of must be one of ${TEASER_OF.join(', ')}`);
        if (s.limit != null && !(Number.isInteger(s.limit) && s.limit >= 1 && s.limit <= 12)) problems.push(`${where}: limit must be a whole number from 1 to 12`);
      }
      if (s.type === 'requestForm') {
        const hp = httpsProblem(s.action, `${where}: action`);
        if (hp) problems.push(hp);
        if (s.method && String(s.method).toLowerCase() !== 'post') problems.push(`${where}: method must be POST (a GET form puts what people type into URLs, logs and browser history)`);
        const seen = new Set();
        for (const f of fieldList(s)) {
          const def = REQUEST_FIELDS[f.name];
          if (!def) { problems.push(`${where}: field ${JSON.stringify(f.name)} is not allowed (allowed: ${Object.keys(REQUEST_FIELDS).join(', ')})`); continue; }
          if (seen.has(f.name)) problems.push(`${where}: field ${f.name} repeats`); seen.add(f.name);
          if (def.medical && s.allowMedicalText !== true) problems.push(`${where}: field ${f.name} collects free-text health information; set allowMedicalText: true on the section to opt in (the build report then carries a warning)`);
        }
        if (!seen.has('phone') && !seen.has('email')) problems.push(`${where}: a request form needs a phone or email field (otherwise nobody can reply)`);
      }
      while (sectionIds.has(s.id)) s.id += '-' + j;
      sectionIds.add(s.id);
    });
    if ((p.sections || [])[0]?.type !== 'hero') problems.push(`page ${p.id}: the first section must be a hero (it carries the page's one h1)`);
    if ((p.sections || []).filter(s => s.type === 'hero').length > 1) problems.push(`page ${p.id}: only one hero per page (one h1 per page)`);
  });
  // fonts and basePath end up in <style> and in href attributes: allow-list them (red-team r3 V1)
  if (spec.fonts != null && !isObj(spec.fonts)) problems.push('fonts must be an object { display, body }');
  for (const k of ['display', 'body']) {
    const v = isObj(spec.fonts) ? spec.fonts[k] : null;
    if (v == null || v === '') continue;
    const stack = fontStack(v);
    if (!stack) problems.push(`fonts.${k} must be a comma-separated list of font family names (letters, digits, spaces and hyphens, optionally quoted)`);
    else spec.fonts[k] = stack;
  }
  if (spec.basePath != null && !/^\/[A-Za-z0-9._~/-]{0,200}$/.test(String(spec.basePath))) problems.push('basePath must be a URL path like /sites/<slug>/ (letters, digits, . _ ~ - and slashes)');
  spec.palette = spec.palette || {};
  spec.booking = { method: 'get', params: {}, hidden: {}, maxAdults: 6, maxChildren: 4, maxRooms: 4, ...(spec.booking || {}) };
  for (const [k, d] of [['maxAdults', 6], ['maxChildren', 4], ['maxRooms', 4]]) spec.booking[k] = Math.max(1, Math.min(20, Math.floor(Number(spec.booking[k])) || d));
  spec.booking.params = { arrival: 'arrival', departure: 'departure', adults: 'adults', children: 'children', rooms: 'rooms', roomType: 'room', promo: 'promo', lang: 'lang', property: 'hotel', ...spec.booking.params };
  if ((spec.pages || []).some(p => (p.sections || []).some(s => s.type === 'booking'))) {
    const hp = httpsProblem(spec.booking.engineUrl, 'booking.engineUrl (needed when a page has a booking section)');
    if (hp) problems.push(hp);
  }
  // providers may name a clinic: it must exist in some clinicFinder section
  const clinics = (spec.pages || []).flatMap(p => (p.sections || []).filter(s => s.type === 'clinicFinder').flatMap(s => s.items || []));
  const clinicIds = new Set(clinics.map(c => c.id));
  if (new Set(clinics.map(c => c.id)).size !== clinics.length) problems.push('clinic ids repeat across clinicFinder sections');
  for (const p of spec.pages || []) for (const s of p.sections || []) if (s.type === 'providers') for (const v of s.items || []) {
    for (const c of [].concat(v.clinic || [], v.clinics || [])) if (!clinicIds.has(c)) problems.push(`provider ${v.id}: clinic ${JSON.stringify(c)} is not a clinic id in any clinicFinder section (${[...clinicIds].join(', ') || 'none'})`);
  }
  // a hotel group: property ids are unique, and a room that names a property names one that exists
  const props = (spec.pages || []).flatMap(p => (p.sections || []).filter(s => s.type === 'properties').flatMap(s => s.items || []));
  const propIds = new Set(props.map(h => h.id));
  if (propIds.size !== props.length) problems.push('property ids repeat across properties sections');
  for (const p of spec.pages || []) for (const s of p.sections || []) if (s.type === 'cards') for (const it of s.items || []) {
    if (it.property != null && !propIds.has(it.property)) problems.push(`page ${p.id} section ${s.id}: item names property ${JSON.stringify(it.property)}, which is not in any properties section (${[...propIds].join(', ') || 'none'})`);
  }
  for (const l of locales) {
    const miss = missingUiStrings(l.code, spec.ui);
    if (miss.length) problems.push(`locale "${l.code}" has no built-in interface strings for ${miss.length} key(s) (${miss.slice(0, 8).join(', ')}${miss.length > 8 ? ', …' : ''}): add spec.ui.${l.code} with every key, or use a locale with a built-in table (${UI_LOCALES.join(', ')}). Pages never fall back to English chrome.`);
  }
  return { spec, problems, warnings };
}

// ── postal addresses in the country's own order ────────────────────────────────────────────────────────────────────
// US/CA/AU: street / City, ST ZIP · GB/IE: street / town / postcode · elsewhere (FR, DE, IT, ES, NL…): street /
// postcode city (Italy adds the province: 84011 Amalfi SA). The country line follows when withCountry is set.
const CITY_REGION_ZIP = new Set(['US', 'CA', 'AU', 'PR']);
const TOWN_THEN_POSTCODE = new Set(['GB', 'IE', 'UK']);
export function addressLines(a = {}, tt = v => cellText(v), lang = 'en', { withCountry = true, country } = {}) {
  const cc = String(a.country || country || '').toUpperCase();
  const city = tt(a.city, lang), street = tt(a.street, lang);
  const lines = [street];
  if (CITY_REGION_ZIP.has(cc)) lines.push([city, [a.region, a.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', '));
  else if (TOWN_THEN_POSTCODE.has(cc)) lines.push(city, a.postalCode);
  else lines.push([a.postalCode, city, cc === 'IT' ? a.region : null].filter(Boolean).join(' '));
  if (withCountry) lines.push(tt(a.countryName || a.country, lang));
  return lines.map(x => String(x ?? '').trim()).filter(Boolean);
}

// pick a localised value: "text" | { en: "…", fr: "…" }
function makeT(spec, { raw = false, plain = false } = {}) {
  return (v, lang) => {
    if (v == null) return '';
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    // buildSite has already refused a missing locale (localeProblems), so the fallback here only serves direct callers.
    // A cell still in another language (no model translated it) shows that language's code in front, so a preview
    // reader sees exactly which strings are waiting; a publish build refuses such cells.
    // Round 6: the fallback text is also marked with its own language (langMark → <span lang="en" dir="ltr"> in the
    // page, WCAG 3.1.2), so an Arabic preview keeps English punctuation in order and screen readers switch voice.
    // Round 21: never a "[EN]" marker in built output (R21: a screen reader read "[EN] I agree that…" aloud on /am/ and
    // /mn/). The fallback is the source text itself, marked with its language (lang="en"); the preview banner and the
    // owner's review list say which strings are waiting. `plain` is kept for callers; it no longer changes anything.
    if (isObj(v)) { const c = v[lang] ?? v[spec.defaultLocale] ?? Object.values(v)[0] ?? ''; return isUntranslated(c) && !raw ? langMark(c.from || 'en', c.text) : cellText(c); }
    return String(v);
  };
}
// ── language of parts (round 6) ──────────────────────────────────────────────────────────────────────────────────────
// Text in another language than the page is wrapped in private-use markers while the page is assembled; langParts()
// turns each marked run in element text into <span lang dir>, and strips the markers inside tags, <title>, <option>,
// <script> and <style> (where an element cannot go). Each paragraph is marked on its own, so paragraphs() keeps them.
const LM_OPEN = '', LM_MID = '', LM_CLOSE = '';
export function langMark(code, text) {
  const c = String(code || 'en').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'en';
  return String(text).split(/(\n\s*\n)/).map((x, i) => (i % 2 || !x.trim() ? x : `${LM_OPEN}${c}${LM_MID}${x}${LM_CLOSE}`)).join('');
}
const LM_RUN = /([a-z0-9-]{2,12})([^-]*)/g;
// ── bidi isolation on right-to-left pages (round 8) ─────────────────────────────────────────────────────────────────
// In an RTL paragraph a phone number such as "+971 4 000 0000" is laid out as "0000 000 4 971+" (each digit group is a
// left-to-right run, but the runs and the "+" follow the paragraph's right-to-left order). Each phone number, email
// address, URL and numeral in the page's text is wrapped in <bdi dir="ltr">, which keeps its characters in DOM order and
// shows them left to right. Text inside <head>, <script>, <style>, <title>, <option>, <textarea> and existing <bdi> is
// left alone, and attribute values are never touched (the HTML is split on tags).
const BIDI_RUN = /(https?:\/\/[^\s<]+|www\.[^\s<]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\+?\d[\d\s(). /-]*\d|\d)/g;
const BIDI_SKIP = new Set(['head', 'script', 'style', 'title', 'option', 'textarea', 'bdi', 'svg']);
export function bidiIsolate(html) {
  const parts = String(html).split(/(<[^>]*>)/);
  const stack = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i % 2) {
      const m = part.match(/^<(\/?)([a-zA-Z][\w-]*)/);
      if (m && BIDI_SKIP.has(m[2].toLowerCase()) && !/\/>$/.test(part)) { if (m[1]) { const k = stack.lastIndexOf(m[2].toLowerCase()); if (k >= 0) stack.splice(k); } else stack.push(m[2].toLowerCase()); }
      continue;
    }
    if (stack.length || !/\d|@|www\.|https?:/.test(part)) continue;
    // character references (&#39;, &amp;) are kept whole
    parts[i] = part.split(/(&#?\w+;)/).map((t, k) => (k % 2 ? t : t.replace(BIDI_RUN, run => `<bdi dir="ltr">${run}</bdi>`))).join('');
  }
  return parts.join('');
}

export function langParts(html) {
  if (!html.includes(LM_OPEN)) return html;
  return html.split(/(<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<title>[\s\S]*?<\/title>|<option[^>]*>[\s\S]*?<\/option>|<textarea[\s\S]*?<\/textarea>|<[^>]*>)/i)
    .map((part, i) => (i % 2 ? part.replace(LM_RUN, '$2') : part.replace(LM_RUN, (m, code, text) => `<span lang="${code}" dir="${RTL.has(code.split('-')[0]) ? 'rtl' : 'ltr'}">${text}</span>`)))
    .join('').replace(/[a-z0-9-]*/g, '').replace(/[-]/g, '');
}

// ── images ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const WIDTHS = [480, 800, 1200, 1600, 2000];

async function loadSharp() { try { return (await import('sharp')).default; } catch { return null; } }

// Collect every image reference in the spec (with where it is used) so alt text can be checked before any work.
function collectImages(spec) {
  const refs = [];
  const visit = (img, where) => { if (img) refs.push({ img, where }); };
  visit(spec.brand?.ogImage, 'brand.ogImage');
  for (const p of spec.pages) for (const [j, s] of (p.sections || []).entries()) {
    const w = `page ${p.id} section ${j} (${s.type})`;
    visit(s.image, w);
    for (const [k, it] of (s.items || []).entries()) visit(it?.image, `${w} item ${k}`);  }
  return refs;
}

function altProblems(spec, refs, t) {
  const out = [];
  for (const { img, where } of refs) {
    if (typeof img === 'string') { out.push(`${where}: image ${img} has no alt text (give { src, alt } or { src, decorative: true })`); continue; }
    if (!img.src) { out.push(`${where}: image has no src`); continue; }
    if (img.decorative === true) continue;
    // strict per locale: { en } alone on an en/fr/es site is missing fr and es, never "English everywhere"
    for (const l of spec.locales) {
      const v = isObj(img.alt) ? cellText(img.alt[l.code]) : t(img.alt, l.code);
      if (!v.trim()) out.push(`${where}: image ${img.src} has no alt text for "${l.code}"`);
    }
    if (spec.locales.length > 1 && typeof img.alt === 'string' && img.alt.trim()) out.push(`${where}: image ${img.src} has one alt text for ${spec.locales.length} languages; give it per locale`);
  }
  return out;
}

async function processImages(spec, refs, { baseDir, outDir, allowPath, sharp }) {
  const done = new Map(), notes = [];
  const imgDir = join(outDir, 'assets', 'img');
  mkdirSync(imgDir, { recursive: true });
  // round 9: a generated photo may carry a portrait crop for phones (img.mobile), processed like any other source
  const all = [...refs];
  for (const { img, where } of refs) if (isObj(img) && typeof img.mobile === 'string' && img.mobile) all.push({ img: { src: img.mobile, generated: img.generated }, where: `${where} (mobile crop)` });
  for (const { img, where } of all) {
    const src = typeof img === 'string' ? img : img.src;
    if (done.has(src)) continue;
    const file = isAbsolute(src) ? src : resolve(baseDir, src);
    if (allowPath) allowPath(file);
    if (!existsSync(file)) throw new SiteBuildError([`${where}: image file not found: ${file}`]);
    const buf = readFileSync(file);
    const stem = slugify(basename(file, extname(file))) || 'image';
    const h = sha8(buf);
    if (sharp) {
      const meta = await sharp(buf).metadata();
      const W = meta.width, H = meta.height;
      const widths = [...new Set([...WIDTHS.filter(w => w < W), Math.min(W, WIDTHS.at(-1))])].sort((a, b) => a - b);
      const variants = [];
      for (const w of widths) {
        const name = `${stem}-${h}-${w}.webp`;
        const out = await sharp(buf).rotate().resize({ width: w }).webp({ quality: 74, effort: 5 }).toBuffer({ resolveWithObject: true });
        writeFileSync(join(imgDir, name), out.data);
        variants.push({ w, h: out.info.height, path: `assets/img/${name}`, bytes: out.data.length });
      }
      const ogName = `${stem}-${h}-og.jpg`;
      const og = await sharp(buf).rotate().resize({ width: 1200, height: 630, fit: 'cover' }).jpeg({ quality: 80, mozjpeg: true }).toBuffer();
      writeFileSync(join(imgDir, ogName), og);
      // round 9: a generated photo (photographic, so worth it) also ships AVIF at every width and one JPEG fallback;
      // the page serves <picture> with AVIF, then WebP, then the JPEG for browsers that read neither
      let avif = null, jpeg = null;
      if (isObj(img) && img.generated) {
        avif = [];
        for (const w of widths) {
          const name = `${stem}-${h}-${w}.avif`;
          const out = await sharp(buf).rotate().resize({ width: w }).avif({ quality: 50, effort: 2 }).toBuffer({ resolveWithObject: true });
          writeFileSync(join(imgDir, name), out.data);
          avif.push({ w, h: out.info.height, path: `assets/img/${name}`, bytes: out.data.length });
        }
        const jw = (widths.find(w => w >= 800) || widths.at(-1)), jn = `${stem}-${h}-${jw}.jpg`;
        const jo = await sharp(buf).rotate().resize({ width: jw }).jpeg({ quality: 78, mozjpeg: true, progressive: true }).toBuffer({ resolveWithObject: true });
        writeFileSync(join(imgDir, jn), jo.data);
        jpeg = { w: jw, h: jo.info.height, path: `assets/img/${jn}`, bytes: jo.data.length };
      }
      done.set(src, { width: W, height: H, variants, og: `assets/img/${ogName}`, ...(avif ? { avif, jpeg } : {}) });
    } else {
      // no sharp: copy as-is and emit width/height only if the caller gave them
      const name = `${stem}-${h}${extname(file).toLowerCase()}`;
      writeFileSync(join(imgDir, name), buf);
      const W = Number(img.width) || 1600, H = Number(img.height) || 1067;
      notes.push(`sharp is not available: ${src} copied at one size (no srcset)`);
      done.set(src, { width: W, height: H, variants: [{ w: W, h: H, path: `assets/img/${name}`, bytes: buf.length }], og: `assets/img/${name}` });
    }
  }
  return { images: done, notes };
}

// ── icons (amenities) ───────────────────────────────────────────────────────────────────────────────────────────────
const ICONS = {
  pool: '<path d="M3 17c2 0 2-1.5 4.5-1.5S9.5 17 12 17s2.5-1.5 4.5-1.5S19 17 21 17M3 21c2 0 2-1.5 4.5-1.5S9.5 21 12 21s2.5-1.5 4.5-1.5S19 21 21 21M8 14V5a2 2 0 0 1 4 0M16 14V5a2 2 0 0 0-4 0M8 9h8"/>',
  spa: '<path d="M12 21c-4.5 0-8-3-8-7 3 0 6 1.5 8 4 2-2.5 5-4 8-4 0 4-3.5 7-8 7ZM12 18c-2-3-2-7 0-11 2 4 2 8 0 11Z"/>',
  dining: '<path d="M6 3v7a2 2 0 0 0 4 0V3M8 10v11M17 21V3c-2 1.5-3 4-3 7h3"/>',
  concierge: '<path d="M4 18h16M5 18a7 7 0 0 1 14 0M12 8V6M10 6h4"/>',
  wifi: '<path d="M2.5 9a14 14 0 0 1 19 0M5.5 12.5a9.5 9.5 0 0 1 13 0M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19" r="1"/>',
  car: '<path d="M5 16V11l2-5h10l2 5v5M5 16h14M5 16v2M19 16v2M5 11h14"/><circle cx="8" cy="13.5" r=".8"/><circle cx="16" cy="13.5" r=".8"/>',
  gym: '<path d="M6 7v10M3 9v6M18 7v10M21 9v6M6 12h12"/>',
  beach: '<path d="M4 20h16M12 20 8 8M5 9a7 7 0 0 1 12-3L5 9ZM14 20c0-2 1-3 3-3"/>',
  garden: '<path d="M12 21v-8M12 13c-4 0-6-3-6-7 4 0 6 3 6 7ZM12 13c4 0 6-3 6-7-4 0-6 3-6 7Z"/>',
  bar: '<path d="M5 4h14l-7 8-7-8ZM12 12v8M8 20h8"/>',
  child: '<circle cx="12" cy="6" r="2.5"/><path d="M8 21v-6l-2-3 3-2h6l3 2-2 3v6"/>',
  pet: '<circle cx="7" cy="9" r="1.6"/><circle cx="17" cy="9" r="1.6"/><circle cx="10" cy="5.5" r="1.6"/><circle cx="14" cy="5.5" r="1.6"/><path d="M12 12c-3 0-5 3-5 5.5 0 1.5 1.5 2 3 1.5 1-.3 3-.3 4 0 1.5.5 3 0 3-1.5C17 15 15 12 12 12Z"/>',
  key: '<circle cx="8" cy="12" r="3.5"/><path d="M11.5 12H21M18 12v3M15 12v2"/>',
  star: '<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3Z"/>',
};
const icon = name => `<svg class="ico" viewBox="0 0 24 24" width="28" height="28" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ICONS.star}</svg>`;

// ── theme (CSS) ─────────────────────────────────────────────────────────────────────────────────────────────────────
// ── header: one row, or a disclosure menu below a measured width ────────────────────────────────────────────────────
// The header is estimated at build time from its real labels (brand, nav, language codes, call to action) at the theme's
// font sizes and letter spacing; below the viewport width where that row fits, the nav collapses behind a Menu button
// (aria-expanded / aria-controls, Escape closes). site.js re-measures in the browser and collapses early if the row
// would still overflow (wider fonts, zoom). Without JS the collapsed nav is a scrollable row, never hidden.
const HEADER_CH = { brand: 23.2, sub: 9.4, nav: 10.5, btn: 11.3 };   // px per upper-case character, incl. letter spacing
export function headerWidth({ brand = '', subline = '', nav = [], langs = [], cta = '' }) {
  const len = s => [...String(s)].length;
  const brandW = Math.max(len(brand) * HEADER_CH.brand, len(subline) * HEADER_CH.sub);
  const navW = nav.reduce((s, x) => s + len(x) * HEADER_CH.nav, 0) + Math.max(0, nav.length - 1) * 28.8;
  const langW = langs.length > 1 ? langs.reduce((s, x) => s + Math.max(24, len(x) * HEADER_CH.nav), 0) + (langs.length - 1) * 14.4 : 0;
  const ctaW = cta ? len(cta) * HEADER_CH.btn + 40.4 : 0;
  const parts = [navW, langW, ctaW].filter(Boolean);
  return Math.ceil(brandW + 24 + parts.reduce((a, b) => a + b, 0) + Math.max(0, parts.length - 1) * 34.6);
}
/** The viewport width (px) below which the nav collapses, or null when the row never fits the 76rem content column. */
export function collapseWidth(rowPx) {
  const need = rowPx * 1.06 + 8;                       // 6% margin for font differences between systems
  if (need > 1216) return null;                        // wider than .wrap's max (76rem): always a menu
  return Math.ceil(need + 128 <= 1280 ? need / 0.9 : need + 128);   // .wrap gutter is 5vw up to 64px each side
}
// Round 6 (R6: "Harbor Community Health" and "Kyma Suites — Κύμα" showed only a MENU button at 1440 px): between the
// one-row width and the menu width the header stacks — the brand on its own line (wrapping if it must), the nav, the
// language switcher and the call to action on a full-width row below — so a desktop never hides its navigation behind
// a button because the brand name is long. The menu stays for viewports below 1024 px (or below where even the nav row
// alone does not fit).
function stackRules(P) { return `${P} .bar{flex-wrap:wrap;row-gap:0}${P} .bar .brand{flex:1 1 100%;min-width:0;padding-top:.4rem}${P} .bar .brand b{white-space:normal;overflow-wrap:anywhere;line-height:1.25}${P} .bar .brand span{white-space:normal}${P} .nav-panel{flex:1 1 100%;justify-content:space-between;min-width:0;flex-wrap:wrap;row-gap:.25rem}`; }
function collapseCss(at, stackAt = null) {
  const rules = P => `${P} .bar{flex-wrap:wrap}${P} .nav-toggle{display:inline-flex}${P} .nav-panel{display:none;width:100%;flex-direction:column;align-items:flex-start;padding:1rem 0 1.5rem;gap:1rem}${P} .nav-panel.open{display:flex}${P} .nav-panel ul{flex-direction:column;gap:0}${P} .nav-panel a{padding:.8rem 0;font-size:.85rem}${P} .langs ul{flex-direction:row;gap:1.25rem}`;
  const noJs = 'html:not(.js) .bar{flex-wrap:wrap}html:not(.js) .nav-panel{width:100%;justify-content:space-between;flex-wrap:wrap}html:not(.js) .nav-panel>nav:first-child{width:100%;overflow-x:auto}';
  const media = at ? `@media (max-width:${at - 0.02}px)` : '@media all';
  // stacked: from the menu width up to the one-row width (stackAt), or every width above the menu when one row never fits
  const stack = at && stackAt !== at ? `@media (min-width:${at}px)${stackAt ? ` and (max-width:${stackAt - 0.02}px)` : ''}{${stackRules('')}html{scroll-padding-top:9rem}}\n` : '';
  return `${stack}${media}{${rules('.js')}\n${noJs}}\n${stackRules('.js .site-header.nav-stack')}\n${rules('.js .site-header.nav-compact')}`;
}

function themeCss(p, scrim, fonts = {}, collapseAt = 1024, stackAt = null) {
  // checked in normaliseSpec; re-checked here so a direct caller cannot write raw CSS either
  const display = fontStack(fonts?.display) || '"Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua","URW Palladio L",Georgia,serif';
  const body = fontStack(fonts?.body) || '"Avenir Next","Segoe UI","Helvetica Neue",Helvetica,Arial,system-ui,sans-serif';
  const scrimRgb = parseHex(p.dark).join(',');
  return `:root{--bg:${p.bg};--surface:${p.surface};--text:${p.text};--muted:${p.muted};--accent:${p.accent};--on-accent:${p.onAccent};--dark:${p.dark};--on-dark:${p.onDark};--muted-dark:${p.mutedOnDark};--accent-dark:${p.accentOnDark};--line:${p.line};--display:${display};--body:${body};--wrap:min(76rem,100% - 2*clamp(1.25rem,5vw,4rem));--sec:clamp(4.5rem,11vw,9.5rem);color-scheme:light}
*,*::before,*::after{box-sizing:border-box}html{-webkit-text-size-adjust:100%;text-size-adjust:100%;scroll-padding-top:5.5rem}
body{margin:0;background:var(--bg);color:var(--text);font:400 1.0625rem/1.7 var(--body);font-kerning:normal;text-rendering:optimizeLegibility;-webkit-font-smoothing:antialiased}
img{display:block;max-width:100%;height:auto}a{color:inherit;text-underline-offset:.22em;text-decoration-thickness:1px}
h1,h2,h3{font-family:var(--display);font-weight:400;line-height:1.08;letter-spacing:-.012em;margin:0;text-wrap:balance}
h1{font-size:clamp(2.6rem,7.2vw,6.2rem)}h2{font-size:clamp(2rem,4.6vw,3.5rem)}h3{font-size:clamp(1.35rem,2.2vw,1.7rem);line-height:1.2}
p{margin:0 0 1.1em;max-width:62ch}p:last-child{margin-bottom:0}
.wrap{width:var(--wrap);margin-inline:auto}
.sr{position:absolute!important;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.skip{position:absolute;inset-inline-start:1rem;top:-4rem;z-index:100;background:var(--dark);color:var(--on-dark);padding:.75rem 1.1rem;border-radius:2px;text-decoration:none}.skip:focus{top:1rem}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px;border-radius:1px}
.on-dark :focus-visible,.hero :focus-visible,.site-footer :focus-visible{outline-color:var(--on-dark)}
.eyebrow{font:600 .75rem/1.4 var(--body);letter-spacing:.24em;text-transform:uppercase;color:var(--accent);margin:0 0 1.25rem}
.lede{font-size:clamp(1.1rem,1.6vw,1.3rem);line-height:1.6;color:var(--muted)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:.6em;min-height:3rem;padding:.85rem 1.75rem;background:var(--accent);color:var(--on-accent);font:600 .8rem/1 var(--body);letter-spacing:.18em;text-transform:uppercase;text-decoration:none;border:1px solid var(--accent);border-radius:0;cursor:pointer;transition:background-color .25s,color .25s}
.btn:hover{background:transparent;color:var(--accent)}.btn--light{background:var(--on-dark);color:var(--dark);border-color:var(--on-dark)}.btn--light:hover{background:transparent;color:var(--on-dark)}
.link{color:var(--accent);font:600 .8rem/1.4 var(--body);letter-spacing:.16em;text-transform:uppercase;text-decoration:none;border-bottom:1px solid currentColor;padding-bottom:.2rem;display:inline-block;margin-top:.4rem}.link:hover{border-bottom-width:2px}
/* header */
.site-header{position:sticky;top:0;z-index:50;background:color-mix(in srgb,var(--bg) 94%,transparent);backdrop-filter:saturate(1.2) blur(10px);border-bottom:1px solid color-mix(in srgb,var(--line) 35%,transparent)}
.bar{display:flex;align-items:center;justify-content:space-between;gap:1.5rem;min-height:4.75rem;flex-wrap:nowrap;padding-block:.5rem}
.brand{display:flex;flex-direction:column;text-decoration:none;line-height:1;flex:none}.brand b{font:400 1.45rem/1 var(--display);letter-spacing:.32em;text-transform:uppercase;white-space:nowrap}.brand span{font:600 .62rem/1 var(--body);letter-spacing:.3em;text-transform:uppercase;color:var(--muted);margin-top:.45rem;white-space:nowrap}
.nav-panel{display:flex;align-items:center;gap:clamp(1rem,2.4vw,2.25rem);flex-wrap:nowrap}
.nav-panel ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:nowrap;gap:.25rem clamp(.9rem,2vw,1.9rem)}
.nav-panel a{font:500 .78rem/1 var(--body);letter-spacing:.16em;text-transform:uppercase;text-decoration:none;padding:.9rem 0;display:inline-block;white-space:nowrap}
.nav-panel a[aria-current="page"]{box-shadow:inset 0 -1px 0 currentColor}.nav-panel a:hover{color:var(--accent)}
.langs ul{gap:.9rem}.langs a{color:var(--muted);min-width:24px;text-align:center}.langs a[aria-current="true"]{color:var(--text);box-shadow:inset 0 -1px 0 currentColor}
.nav-panel .btn{min-height:2.75rem;padding:.75rem 1.2rem;color:var(--on-accent);white-space:nowrap}.nav-panel .btn:hover{color:var(--accent)}
.nav-toggle{display:none;background:none;border:1px solid var(--line);color:var(--text);font:600 .75rem/1 var(--body);letter-spacing:.2em;text-transform:uppercase;padding:.85rem 1rem;min-height:2.75rem;cursor:pointer}
${collapseCss(collapseAt, stackAt)}
/* hero */
.hero{position:relative;color:var(--on-dark);background:var(--dark);isolation:isolate;display:grid;align-items:end;min-height:min(88vh,56rem);overflow:hidden}
.hero--page{min-height:min(62vh,38rem)}.hero--plain{min-height:auto;padding-top:clamp(4rem,10vw,8rem)}
.hero__img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:-2}
picture{display:contents}
.gallery li:nth-child(4):last-child{grid-column:1/-1}
.gallery li:nth-child(4):last-child img{aspect-ratio:21/9;height:auto}
.hero__scrim{position:absolute;inset:0;z-index:-1;background:linear-gradient(180deg,rgba(${scrimRgb},.18) 0%,rgba(${scrimRgb},${Math.max(0.3, scrim - 0.25).toFixed(2)}) 38%,rgba(${scrimRgb},${scrim}) 70%,rgba(${scrimRgb},${Math.min(0.96, scrim + 0.08).toFixed(2)}) 100%)}
.hero__inner{padding-block:clamp(7rem,16vh,10rem) clamp(3.5rem,9vh,6rem)}
.hero h1{max-width:16ch;margin-bottom:1.5rem}.hero .lede{color:var(--on-dark);max-width:46ch;margin-bottom:2.25rem}
.hero .eyebrow{color:var(--accent-dark)}
.crumbs ol{list-style:none;display:flex;flex-wrap:wrap;gap:.6rem;margin:0 0 2rem;padding:0;font:600 .7rem/1.4 var(--body);letter-spacing:.2em;text-transform:uppercase}
.crumbs li+li::before{content:"/";margin-inline-end:.6rem;opacity:.7}.crumbs a{text-decoration:none}.crumbs a:hover{text-decoration:underline}
/* sections */
.sec{padding-block:var(--sec)}.sec--surface{background:var(--surface)}.sec--dark{background:var(--dark);color:var(--on-dark)}.sec--dark .eyebrow{color:var(--accent-dark)}.sec--dark .lede,.sec--dark .muted{color:var(--muted-dark)}.sec--dark .link{color:var(--accent-dark)}
.head{display:grid;gap:1.25rem;margin-bottom:clamp(2.5rem,6vw,4.5rem);max-width:48rem}.head h2{margin:0}
.muted{color:var(--muted)}
.intro{display:grid;gap:clamp(2.5rem,6vw,6rem);align-items:center}
@media (min-width:56rem){.intro--img{grid-template-columns:1.05fr .95fr}.intro--img.flip>figure{order:-1}}
.intro .body p{font-size:1.125rem}.intro figure{margin:0}.intro figure img{width:100%;aspect-ratio:4/5;object-fit:cover}
.stats{display:flex;flex-wrap:wrap;gap:2.5rem;margin:2.5rem 0 0;padding:2rem 0 0;border-top:1px solid color-mix(in srgb,var(--line) 45%,transparent)}
.stats div{display:flex;flex-direction:column-reverse}.stats dt{font:600 .7rem/1.4 var(--body);letter-spacing:.2em;text-transform:uppercase;color:var(--muted)}.stats dd{margin:0 0 .35rem;font:400 2.4rem/1 var(--display)}
.cards{list-style:none;margin:0;padding:0;display:grid;gap:clamp(2.5rem,4vw,3.5rem) clamp(1.5rem,3vw,2.5rem);grid-template-columns:repeat(auto-fill,minmax(min(100%,19rem),1fr))}
.card{display:flex;flex-direction:column;gap:1rem}.card img{width:100%;aspect-ratio:4/3;object-fit:cover}.card h3{margin-top:.35rem}
.card .meta{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:.35rem 1.2rem;font:600 .7rem/1.4 var(--body);letter-spacing:.18em;text-transform:uppercase;color:var(--muted)}
.price{font-family:var(--display);font-size:1.15rem;margin:0}.price small{font:600 .7rem/1 var(--body);letter-spacing:.16em;text-transform:uppercase;color:var(--muted)}
.gallery{list-style:none;margin:0;padding:0;display:grid;gap:clamp(.75rem,1.6vw,1.25rem);grid-template-columns:repeat(2,1fr)}
@media (min-width:48rem){.gallery{grid-template-columns:repeat(3,1fr)}.gallery li:first-child{grid-column:span 2;grid-row:span 2}}
.gallery figure{margin:0;height:100%;display:flex;flex-direction:column;gap:.6rem}.gallery img{width:100%;height:100%;min-height:12rem;object-fit:cover;flex:1}.gallery figcaption{font-size:.85rem;color:var(--muted)}
.amen{list-style:none;margin:0;padding:0;display:grid;gap:2.5rem 2rem;grid-template-columns:repeat(auto-fill,minmax(min(100%,15rem),1fr))}
.amen li{border-top:1px solid color-mix(in srgb,var(--line) 45%,transparent);padding-top:1.5rem}.amen .ico{color:var(--accent);margin-bottom:1rem}.sec--dark .amen .ico{color:var(--accent-dark)}.amen h3{font-size:1.3rem;margin-bottom:.6rem}.amen p{font-size:.98rem}
.quotes{list-style:none;margin:0;padding:0;display:grid;gap:3rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr))}
.quotes figure{margin:0}.quotes blockquote{margin:0 0 1.25rem;font:400 clamp(1.3rem,2.2vw,1.65rem)/1.45 var(--display)}.quotes blockquote p{max-width:none}.quotes blockquote p::before{content:"\\201C"}.quotes blockquote p::after{content:"\\201D"}
.quotes figcaption{font:600 .72rem/1.5 var(--body);letter-spacing:.18em;text-transform:uppercase}.quotes figcaption span{display:block;color:var(--muted);font-weight:500}.sec--dark .quotes figcaption span{color:var(--muted-dark)}
.loc{display:grid;gap:clamp(2.5rem,6vw,5rem)}@media (min-width:56rem){.loc{grid-template-columns:1fr 1fr;align-items:start}}
.loc address{font-style:normal;font-size:1.1rem;line-height:1.7;margin-bottom:1.5rem}.loc dl{margin:0;display:grid;gap:1.25rem}.loc dt{font:600 .7rem/1.4 var(--body);letter-spacing:.2em;text-transform:uppercase;color:var(--muted)}.loc dd{margin:.25rem 0 0}
.loc figure{margin:0}.loc img{width:100%;aspect-ratio:4/3;object-fit:cover}${MAP_CSS}.loc .actions{display:flex;flex-wrap:wrap;gap:1rem 2rem;margin-top:2rem}
.faq{max-width:52rem;border-top:1px solid color-mix(in srgb,var(--line) 55%,transparent)}
.faq details{border-bottom:1px solid color-mix(in srgb,var(--line) 55%,transparent)}
.faq summary{cursor:pointer;list-style:none;display:flex;justify-content:space-between;gap:1.5rem;padding:1.5rem 0;font:400 clamp(1.15rem,1.8vw,1.35rem)/1.35 var(--display)}
.faq summary::-webkit-details-marker{display:none}.faq summary::after{content:"+";font:300 1.6rem/1 var(--body);color:var(--accent);transition:transform .25s}.faq details[open] summary::after{transform:rotate(45deg)}
.faq .a{padding:0 0 1.75rem}
.booking{display:grid;gap:clamp(2rem,5vw,4rem)}@media (min-width:60rem){.booking{grid-template-columns:.8fr 1.2fr;align-items:start}}
.bform{background:var(--bg);padding:clamp(1.5rem,4vw,3rem);border:1px solid color-mix(in srgb,var(--line) 45%,transparent);display:grid;gap:1.5rem}
.sec--surface .bform{background:var(--bg)}
.bform fieldset{border:0;margin:0;padding:0;display:grid;gap:1.25rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,10.5rem),1fr))}
.bform legend{font:600 .72rem/1.4 var(--body);letter-spacing:.22em;text-transform:uppercase;color:var(--accent);margin-bottom:1rem;padding:0}
.field{display:flex;flex-direction:column;gap:.45rem}.field label{font:600 .78rem/1.3 var(--body);letter-spacing:.06em}.field .hint{font-size:.78rem;color:var(--muted)}
.field input,.field select{font:inherit;font-size:1rem;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:0;min-height:3rem;padding:.65rem .8rem;width:100%}
.field input:focus-visible,.field select:focus-visible{outline:3px solid var(--accent);outline-offset:1px}
.field [aria-invalid="true"]{border-color:#a3261b;border-width:2px}
.err{color:#a3261b;font-weight:600;min-height:1.5em;margin:0}
.field-err{display:block;color:#a3261b;font-weight:600;font-size:.85rem;margin:0}
.err-summary{border:2px solid #a3261b;padding:1rem 1.25rem;background:var(--bg);color:var(--text)}.err-summary:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.err-summary h3{margin:0 0 .5rem;font:600 1rem/1.4 var(--body);color:#a3261b}.err-summary ul{margin:0;padding-inline-start:1.25rem;display:grid;gap:.25rem}.err-summary a{color:#a3261b;font-weight:600;display:inline-flex;align-items:center;min-height:max(24px,1.5rem);min-width:24px}
.bform .note{font-size:.85rem;color:var(--muted);margin:0}
.cta-band{text-align:center;display:grid;justify-items:center;gap:1.5rem}.cta-band p{margin-inline:auto}
[hidden]{display:none!important}
/* WCAG 2.5.8: every stand-alone link is at least 24x24 CSS px itself (no reliance on the spacing exception) */
.link,.crumbs a,.facts dd a,.stats dd a,.site-footer a,.notice a,.langs a{display:inline-flex;align-items:center;min-height:max(24px,1.5rem);min-width:24px}
.facts dd a,.stats dd a{padding-block:.15rem}.dist{display:block;font-size:.9rem;color:var(--muted);margin-top:.25rem}.dist:empty{display:none}
/* clinic finder, providers, request form */
.finder-controls{display:grid;gap:1.25rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr));max-width:40rem;margin-bottom:1rem}
.finder-status{min-height:1.7em;color:var(--muted);margin-bottom:2rem}
.finder-places{margin-top:2.5rem;overflow-wrap:anywhere}.finder-places h3{font-size:1.15rem;margin-bottom:.75rem}.finder-places ul{list-style:none;padding:0;margin:0}.finder-places li{margin:.4rem 0;line-height:1.75}.finder-places li ul{margin:.2rem 0 .8rem 1rem}.finder-region,.finder-town{font-weight:600}
.field input[type=search]{-webkit-appearance:none;appearance:none}
/* the JS-only finder forms take their place from the first paint (the "js" class is set in <head>), so revealing them
   does not shift the list (CLS); without JS they stay hidden and the plain list shows */
.js [data-finder-controls][hidden],.js [data-finder-near][hidden]{display:grid!important}
.clinics,.providers{list-style:none;margin:0;padding:0;display:grid;gap:clamp(2.5rem,4vw,3.5rem) clamp(1.5rem,3vw,2.5rem)}
.clinics{grid-template-columns:repeat(auto-fill,minmax(min(100%,20rem),1fr))}
.clinic{display:flex;flex-direction:column;gap:1rem;border-top:1px solid color-mix(in srgb,var(--line) 45%,transparent);padding-top:1.5rem}.clinic img{width:100%;aspect-ratio:4/3;object-fit:cover}
.clinic address{font-style:normal;margin:.75rem 0 1rem}.clinic .actions{display:flex;flex-wrap:wrap;gap:.75rem 1.75rem;margin-top:1rem}
.facts{margin:0 0 1rem;display:grid;gap:.9rem}.facts dt{font:600 .7rem/1.4 var(--body);letter-spacing:.18em;text-transform:uppercase;color:var(--muted)}.facts dd{margin:.2rem 0 0}
.sec--dark .facts dt{color:var(--muted-dark)}
.hours{list-style:none;margin:0;padding:0}.tags{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:.4rem}
.tags li{border:1px solid var(--line);padding:.15rem .6rem;font-size:.85rem;border-radius:999px}
.providers{grid-template-columns:repeat(auto-fill,minmax(min(100%,30rem),1fr))}
.provider{display:grid;gap:1.5rem;align-items:start}@media (min-width:36rem){.provider{grid-template-columns:10rem 1fr}}
.provider__photo{width:100%;max-width:12rem;aspect-ratio:4/5;object-fit:cover}.provider h3{margin-bottom:1rem}.provider .cred{font-size:.75em;color:var(--muted)}
.badge{display:inline-block;font:600 .72rem/1.4 var(--body);letter-spacing:.12em;text-transform:uppercase;border:1px solid var(--accent);color:var(--accent);padding:.3rem .7rem}
.field textarea{font:inherit;font-size:1rem;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:0;padding:.65rem .8rem;width:100%;resize:vertical}
.field textarea:focus-visible{outline:3px solid var(--accent);outline-offset:1px}.field--wide{grid-column:1/-1}
.notice{border-inline-start:3px solid var(--accent);padding-block:.25rem;padding-inline:1.25rem 0}.notice h3{font:600 .8rem/1.4 var(--body);letter-spacing:.16em;text-transform:uppercase;margin-bottom:.75rem}.notice p{font-size:.95rem}
.check{display:flex;gap:.75rem;align-items:flex-start}.check input{width:1.5rem;height:1.5rem;margin:.15rem 0 0;accent-color:var(--accent);flex:none}
/* footer */
.site-footer{background:var(--dark);color:var(--on-dark);padding-block:clamp(4rem,9vw,7rem) 2.5rem;font-size:.95rem}
.site-footer .brand span{color:var(--muted-dark)}
.fgrid{display:grid;gap:3rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));margin-bottom:4rem}
@media (max-width:40rem){.bar .brand{flex:0 1 auto;min-width:0}.bar .brand b{white-space:normal;overflow-wrap:anywhere;letter-spacing:.16em;line-height:1.2}.bar .nav-toggle{flex:none}}
.fgrid>*{min-width:0}.site-footer .brand{flex:initial;max-width:100%}.site-footer .brand b{white-space:normal;overflow-wrap:anywhere;font-size:1.25rem;line-height:1.3}.site-footer .brand span{white-space:normal}
/* preview only: placeholder facts and untranslated strings (a publish build refuses both, so no live page has these) */
.sample-note{grid-column:1/-1;max-width:none;margin:1.5rem 0 0;padding:.6rem .9rem;background:#fff4c2;color:#1d1a10;border:2px dashed #7a5c00;font:500 .9rem/1.5 var(--body)}
.sample-badge{display:inline-block;margin-inline-end:.5rem;padding:.05rem .45rem;background:#1d1a10;color:#fff4c2;font:700 .72rem/1.5 var(--body);letter-spacing:.12em;text-transform:uppercase}
.preview-banner{padding-block:.75rem}.preview-banner .sample-note{margin:.4rem 0}
.site-footer h2{font:600 .72rem/1.4 var(--body);letter-spacing:.22em;text-transform:uppercase;color:var(--accent-dark);margin-bottom:1.25rem}
.site-footer ul{list-style:none;margin:0;padding:0;display:grid;gap:.15rem}.site-footer ul a{display:inline-block;padding:.45rem 0;text-decoration:none}.site-footer a:hover{text-decoration:underline}
.site-footer address{font-style:normal;line-height:1.8}.site-footer .fine{border-top:1px solid color-mix(in srgb,var(--on-dark) 22%,transparent);padding-top:2rem;display:flex;flex-wrap:wrap;justify-content:space-between;gap:1rem;color:var(--muted-dark);font-size:.85rem}
.site-footer .fine p{max-width:none}
/* home teasers: people with their initials avatar, labels for sample hours */
.tpeople{list-style:none;margin:0;padding:0;display:grid;gap:2rem clamp(1.5rem,3vw,2.5rem);grid-template-columns:repeat(auto-fill,minmax(min(100%,17rem),1fr))}
.tperson{display:flex;gap:1.25rem;align-items:center}.tperson__img{width:6rem;height:6rem;border-radius:50%;object-fit:cover;flex:none}.tperson>div{flex:1;min-width:0}.tperson h3{font-size:1.2rem;margin:0 0 .35rem}.tperson p{margin:0}
.tlabel{font:600 .72rem/1.4 var(--body);letter-spacing:.16em;text-transform:uppercase;color:var(--muted);margin:1rem 0 .35rem}
.card h3 a,.tperson h3 a{color:inherit;text-decoration:none}.card h3 a:hover,.tperson h3 a:hover,.card h3 a:focus-visible,.tperson h3 a:focus-visible{text-decoration:underline}
.price .sample-badge,.tlabel .sample-badge{margin:0 0 0 .5rem;vertical-align:middle}
/* request-form honeypot: off-screen and aria-hidden (people and screen readers never meet it; bots that fill every field do) */
.hp{position:absolute!important;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
/* round 24: reflow at 320 CSS px (WCAG 1.4.10). A word longer than the line (a Tamil, Khmer or Malayalam heading, a
   long email address) breaks inside itself instead of pushing the page sideways, and grid and flex children may shrink
   below their longest word. The block is marked so a test can take it out and show what the gate would have missed. */
/*r24-reflow*/body{overflow-wrap:anywhere}h1,h2,h3,h4,summary,legend{hyphens:auto}
.head>*,.intro>*,.intro .body,.loc>*,.loc dl>*,.booking>*,.bform>*,.bform fieldset>*,.field>*,.cards>li,.card>*,.clinics>li,.clinic>*,.providers>li,.provider>*,.amen>li,.quotes>li,.gallery>li,.stats>div,.tpeople>li,.tperson>*,.finder-controls>*,.facts>*,.cta-band>*,.hero__inner>*,.faq summary,.check>*,.actions>*,.crumbs li,.tags li,.site-footer .fine>*{min-width:0}/*/r24-reflow*/
/* progressive enhancement: content is always visible (no opacity 0, no visibility hidden, so a full-page capture, a
   print or a no-scroll reader sees every section); with JS, sections below the fold rise a few pixels as they enter */
.js .pre.in{animation:rise .9s cubic-bezier(.2,.7,.2,1) both}
@keyframes rise{from{transform:translateY(18px)}to{transform:none}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
@media print{.site-header,.nav-toggle,.bform{display:none}.hero{color:#000;background:none}.hero__img,.hero__scrim{display:none}}`;
}

const SITE_JS = `(function(){var d=document;
var btn=d.querySelector('[data-nav-toggle]'),panel=d.getElementById('site-nav');
if(btn&&panel){var set=function(o){btn.setAttribute('aria-expanded',o?'true':'false');panel.classList.toggle('open',o)};set(false);
btn.addEventListener('click',function(){set(btn.getAttribute('aria-expanded')!=='true')});
d.addEventListener('keydown',function(e){if(e.key==='Escape'&&btn.getAttribute('aria-expanded')==='true'){set(false);btn.focus()}});
var hdr=d.querySelector('.site-header'),bar=hdr&&hdr.querySelector('.bar'),at=hdr&&Number(hdr.getAttribute('data-collapse-at'))||0;
if(bar){var over=function(){return bar.scrollWidth>bar.clientWidth+1||panel.scrollWidth>panel.clientWidth+1};var fit=function(){var was=hdr.classList.contains('nav-compact');hdr.classList.remove('nav-compact','nav-stack');var narrow=at?innerWidth<at:true;if(!narrow&&over()){hdr.classList.add('nav-stack');if(over()){hdr.classList.remove('nav-stack');hdr.classList.add('nav-compact')}}else if(was&&!narrow){set(false)}};
fit();var tm;addEventListener('resize',function(){clearTimeout(tm);tm=setTimeout(fit,80)})}}
var iso=function(x){return x.getFullYear()+'-'+String(x.getMonth()+1).padStart(2,'0')+'-'+String(x.getDate()).padStart(2,'0')};
d.querySelectorAll('form[data-booking]').forEach(function(f){var a=f.querySelector('[data-arrival]'),b=f.querySelector('[data-departure]'),msg=f.querySelector('[data-error]'),pr=f.querySelector('[data-property]');if(!a||!b)return;f.noValidate=true;
a.min=iso(new Date());var sync=function(){if(!a.value)return;var n=new Date(a.value+'T12:00:00');n.setDate(n.getDate()+1);b.min=iso(n);if(!b.value||b.value<=a.value)b.value=iso(n)};
a.addEventListener('change',sync);
f.addEventListener('submit',function(e){msg.textContent='';[a,b,pr].forEach(function(x){if(x)x.removeAttribute('aria-invalid')});var bad=null,t='';
if(pr&&!pr.value){bad=pr;t=f.getAttribute('data-err-property')}else if(!a.value){bad=a;t=f.getAttribute('data-err-required')}else if(!b.value){bad=b;t=f.getAttribute('data-err-required')}else if(b.value<=a.value){bad=b;t=f.getAttribute('data-err-dates')}
if(bad){e.preventDefault();bad.setAttribute('aria-invalid','true');msg.textContent=t;bad.focus()}})});
d.querySelectorAll('form[data-request] input[data-min-today]').forEach(function(x){x.min=iso(new Date())});
d.querySelectorAll('form[data-request]').forEach(function(f){var t0=Date.now(),min=Number(f.getAttribute('data-min-ms'))||0,hp=f.querySelector('[data-hp]'),el=f.querySelector('[data-elapsed]'),held=false,box=f.querySelector('[data-err-box]');
if(box){f.noValidate=true;var A=function(k){return f.getAttribute(k)||''};
var msgOf=function(x){var v=x.validity;if(v.valueMissing)return A(x.type==='checkbox'?'data-err-consent':'data-err-field');if(x.type==='tel'&&x.value&&(v.patternMismatch||(x.value.match(/\\p{N}/gu)||[]).length<5))return A('data-err-phone');if(v.typeMismatch&&x.type==='email')return A('data-err-email');if(v.rangeUnderflow&&x.type==='date')return A('data-err-date');return v.valid?'':A('data-err-field')};
var slot=function(x){return d.getElementById(x.id+'-err')};
var desc=function(x,on){var ids=(x.getAttribute('aria-describedby')||'').split(/\\s+/).filter(function(i){return i&&i!==x.id+'-err'});if(on)ids.push(x.id+'-err');if(ids.length)x.setAttribute('aria-describedby',ids.join(' '));else x.removeAttribute('aria-describedby')};
var mark=function(x,m){x.setAttribute('aria-invalid','true');var s=slot(x);if(s){s.textContent=m;s.hidden=false;desc(x,true)}};
var clear=function(x){x.removeAttribute('aria-invalid');var s=slot(x);if(s){s.textContent='';s.hidden=true;desc(x,false)}};
var fields=function(){return[].filter.call(f.elements,function(x){return x.id&&x.name&&x.willValidate&&x.type!=='hidden'&&!x.hasAttribute('data-hp')})};
var check=function(){var bad=[];fields().forEach(function(x){var m=msgOf(x);if(m){mark(x,m);bad.push([x,m])}else clear(x)});return bad};
var fix=function(e){var x=e.target;if(x&&x.getAttribute&&x.getAttribute('aria-invalid')==='true'&&!msgOf(x))clear(x)};f.addEventListener('input',fix);f.addEventListener('change',fix)}
f.addEventListener('submit',function(e){if(box&&!held){var bad=check(),ul=box.querySelector('ul');ul.textContent='';if(bad.length){e.preventDefault();bad.forEach(function(p){var li=d.createElement('li'),a=d.createElement('a'),lb=f.querySelector('label[for="'+p[0].id+'"]');a.href='#'+p[0].id;a.textContent=(lb?lb.textContent.trim()+': ':'')+p[1];a.addEventListener('click',function(ev){ev.preventDefault();p[0].focus()});li.appendChild(a);ul.appendChild(li)});box.hidden=false;box.focus();return}box.hidden=true}var ms=Date.now()-t0;if(el)el.value=String(ms);if(hp&&hp.value){e.preventDefault();return}if(held){e.preventDefault();return}if(ms<min){e.preventDefault();held=true;setTimeout(function(){if(el)el.value=String(Date.now()-t0);HTMLFormElement.prototype.submit.call(f)},min-ms)}})});
var q=new URLSearchParams(location.search);d.querySelectorAll('form select[data-prefill]').forEach(function(s){var v=q.get(s.getAttribute('data-prefill'));if(v&&s.querySelector('option[value="'+v.replace(/[^a-z0-9-]/g,'')+'"]'))s.value=v.replace(/[^a-z0-9-]/g,'')});
d.querySelectorAll('[data-finder]').forEach(function(f){var c=f.querySelector('[data-finder-controls]'),st=f.querySelector('[data-finder-status]'),items=[].slice.call(f.querySelectorAll('[data-clinic]'));if(!c)return;c.hidden=false;
var sv=c.querySelector('[data-filter-service]'),ct=c.querySelector('[data-filter-city]');
var run=function(){var s=sv?sv.value:'',k=ct?ct.value:'',n=0;items.forEach(function(li){var ok=(!s||(' '+li.getAttribute('data-services')+' ').indexOf(' '+s+' ')>=0)&&(!k||li.getAttribute('data-city')===k);li.hidden=!ok;if(ok)n++});
st.textContent=n?c.getAttribute('data-count').replace('{n}',n).replace('{total}',items.length):c.getAttribute('data-none')};
c.addEventListener('change',run);c.addEventListener('submit',function(e){e.preventDefault();run()})});
d.querySelectorAll('[data-finder-near]').forEach(function(n){var f=n.closest('[data-finder]'),st=f.querySelector('[data-finder-status]'),list=f.querySelector('.clinics'),z=JSON.parse(n.getAttribute('data-zips')||'{}'),u=n.getAttribute('data-unit')==='mi'?'mi':'km',orig=[].slice.call(list.querySelectorAll('[data-clinic]'));n.hidden=false;
var Z=[1632,1776,1984,2406,2534,2662,2790,2918,3046,3174,3302,3430,3558,3664,3792,3872,4160,4240,6112,6160,65296],fold=function(s){return s.replace(/\\p{Nd}/gu,function(ch){var c=ch.charCodeAt(0);for(var i=0;i<Z.length;i++)if(c>=Z[i]&&c<=Z[i]+9)return String(c-Z[i]);return ch})};
n.addEventListener('submit',function(e){e.preventDefault();var inp=n.querySelector('input,select'),raw=fold((inp.value||'').normalize('NFKC')).toUpperCase().replace(/\\s+/g,''),k=/^\\d{5}-?\\d{4}$/.test(raw)?raw.slice(0,5):raw,cc=n.getAttribute('data-cc'),c=null,only=null,safe=raw.replace(/[^A-Z0-9-]/g,'').slice(0,16),note='';if(inp.tagName==='SELECT'&&inp.selectedIndex>=0){safe=inp.options[inp.selectedIndex].textContent;var one=inp.options[inp.selectedIndex].getAttribute('data-only');if(one){var li1=d.getElementById('clinic-'+one);orig.forEach(function(li){list.appendChild(li);var o=li.querySelector('[data-dist]');if(o)o.textContent=''});if(li1){list.insertBefore(li1,list.firstChild);var o1=li1.querySelector('[data-dist]');if(o1)o1.textContent=n.getAttribute('data-nodist')||''}st.textContent=safe+': '+(n.getAttribute('data-nodist')||'');return}}
if(cc){var pre=/^([A-Z]{1,3})-(?=\\d)/.exec(raw),cands=[{cc:cc,fit:n.getAttribute('data-fit')||n.getAttribute('data-pat'),veh:n.getAttribute('data-veh'),lo:n.getAttribute('data-lo'),hi:n.getAttribute('data-hi'),alpha:n.getAttribute('data-alpha'),zips:z,name:n.getAttribute('data-name')}].concat(JSON.parse(n.getAttribute('data-more')||'[]'),JSON.parse(n.getAttribute('data-formats')||'[]'));if(pre){cands=cands.filter(function(t){return t.veh===pre[1]||String(t.cc).toUpperCase()===pre[1]});raw=raw.slice(pre[0].length)}k=raw;var fits=cands.filter(function(t){if(!t.fit||!new RegExp(t.fit).test(raw))return false;if(t.lo){var g=raw.replace(/\\D/g,'');if(!g||g.length>t.lo.length||g<t.lo.slice(0,g.length)||g>t.hi.slice(0,g.length))return false}return true});var withT=fits.filter(function(t){return t.zips}),pc=n.getAttribute('data-primary'),nm=function(t){return t.name||String(t.cc).toUpperCase()},ex=function(t){return(t.veh||String(t.cc).toUpperCase())+'-'+raw},lf=function(ts){var a=ts.map(nm);try{return new Intl.ListFormat(d.documentElement.lang,{type:'disjunction'}).format(a)}catch(x){return a.join(' / ')}};if(fits.length>1){var pt=pc?withT.filter(function(t){return String(t.cc).toLowerCase()===pc})[0]:null;if(pt){var oth=withT.filter(function(t){return t!==pt});note=(n.getAttribute('data-primary-msg')||'').replace('{country}',nm(pt)).replace('{zip}',safe)+(oth.length?' '+(n.getAttribute('data-primary-other')||'').replace('{others}',lf(oth)).replace('{example}',ex(oth[0])):'');fits=[pt]}else if(withT.length){orig.forEach(function(li){list.appendChild(li);var o=li.querySelector('[data-dist]');if(o)o.textContent=''});st.textContent=(n.getAttribute('data-ambiguous')||'').replace('{zip}',safe).replace('{countries}',lf(withT)).replace('{example}',ex(withT[0]));return}else fits=[]}var tb=fits[0];if(tb&&tb.zips){only=String(tb.cc).toLowerCase();var tz=tb.zips;if(tb.alpha){var ow=raw.length>4?raw.slice(0,-3):raw;c=tz[ow]||tz[ow.replace(/\\d.*$/,'')]||null}else for(var dg=raw.replace(/\\D/g,''),i=dg.length;i>0&&!c;i--)c=tz[dg.slice(0,i)]||null}}else c=z[k]||(/^\\d{5}$/.test(k)?z[k.slice(0,3)]:/^[A-Z]\\d[A-Z]/.test(k)?z[k.slice(0,2)]:null);
if(!c){orig.forEach(function(li){list.appendChild(li);var o=li.querySelector('[data-dist]');if(o)o.textContent=''});st.textContent=n.getAttribute('data-unknown').replace('{zip}',safe);return}
var R=u==='mi'?3958.8:6371,rad=Math.PI/180,fmt=new Intl.NumberFormat(d.documentElement.lang,{style:'unit',unit:u==='mi'?'mile':'kilometer',maximumFractionDigits:1});
var nm=function(li){var t=li.querySelector('h3');return t?t.textContent:''},ex=function(li){return(li.getAttribute('data-postal')||'')===k},tie=false;
var ds=[].slice.call(list.querySelectorAll('[data-clinic]')).map(function(li){var la=parseFloat(li.getAttribute('data-lat')),lo=parseFloat(li.getAttribute('data-lng'));if(isNaN(la)||isNaN(lo)||(only&&li.getAttribute('data-cc')!==only))return[Infinity,li];var x=Math.sin((la-c[0])*rad/2),y=Math.sin((lo-c[1])*rad/2),h=x*x+Math.cos(la*rad)*Math.cos(c[0]*rad)*y*y;return[2*R*Math.asin(Math.sqrt(h)),li]});
ds.forEach(function(p){p[2]=isFinite(p[0])&&ds.some(function(q){return q!==p&&Math.abs(q[0]-p[0])<0.05});if(p[2])tie=true});
ds.sort(function(p,q){if(Math.abs(p[0]-q[0])>=0.05)return p[0]-q[0];if(ex(p[1])!==ex(q[1]))return ex(p[1])?-1:1;return nm(p[1]).localeCompare(nm(q[1]),d.documentElement.lang)}).forEach(function(p){list.appendChild(p[1]);var o=p[1].querySelector('[data-dist]');if(o)o.textContent=!isFinite(p[0])?(n.getAttribute('data-nodist')||''):p[2]?'':n.getAttribute('data-away').replace('{d}',fmt.format(p[0]))});
st.textContent=note||n.getAttribute(tie?'data-same':'data-sorted').replace('{zip}',safe)})});
d.querySelectorAll('[data-finder-search]').forEach(function(n){var f=n.closest('[data-finder]'),st=f.querySelector('[data-finder-status]'),list=f.querySelector('.clinics'),inp=n.querySelector('input'),orig=[].slice.call(list.querySelectorAll('[data-clinic]'));
var nd=function(c){return c>0&&/\\p{Nd}/u.test(String.fromCodePoint(c))},F=function(s){return s.replace(/\\p{Nd}/gu,function(ch){var c=ch.codePointAt(0),z=c;while(c-z<100&&nd(z-1))z--;return String((c-z)%10)})};
var N=function(s){return F(String(s||'').normalize('NFKD')).replace(/\\p{M}+/gu,'').toLowerCase().replace(/[\\u064a\\u0649]/g,'\\u06cc').replace(/\\u0643/g,'\\u06a9').replace(/[\\u200c\\u200d]/g,'').replace(/[^\\p{L}\\p{N}]+/gu,' ').trim()};
var go=function(v){var q=N(v),qc=q.replace(/ /g,''),dg=/\\d/.test(qc),k=0,ds=[];if(!q){orig.forEach(function(li){li.hidden=false;list.appendChild(li)});st.textContent='';return}
orig.forEach(function(li,i){var s=0,pc=li.getAttribute('data-pc')||'';if(dg&&pc){if(pc===qc)s=1000;else if(pc.indexOf(qc)===0)s=600+qc.length;else{var L=0;while(L<qc.length&&L<pc.length&&qc.charAt(L)===pc.charAt(L))L++;if(L>=2)s=100+L}}
(li.getAttribute('data-q')||'').split('|').forEach(function(p){if(!p)return;var t=p===q?900:p.indexOf(q)===0?700:(' '+p).indexOf(' '+q)>=0?500:q.length>2&&p.indexOf(q)>=0?300:0;if(dg)t=t/10;if(t>s)s=t});ds.push([s,i,li])});
ds.sort(function(a,b){return b[0]-a[0]||a[1]-b[1]}).forEach(function(p){p[2].hidden=!p[0];list.appendChild(p[2]);var o=p[2].querySelector('[data-dist]');if(o)o.textContent='';if(p[0])k++});
st.textContent=k?n.getAttribute('data-count').replace('{n}',k).replace('{total}',orig.length):n.getAttribute('data-none').replace('{q}',String(v).trim().slice(0,60))};
n.addEventListener('submit',function(e){e.preventDefault();go(inp.value)});var q0=null;try{q0=new URLSearchParams(location.search).get('q')}catch(x){}if(q0){inp.value=q0.slice(0,60);go(q0)}});
if('IntersectionObserver' in window&&!matchMedia('(prefers-reduced-motion: reduce)').matches){var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){e.target.classList.add('in');io.unobserve(e.target)}})},{rootMargin:'0px 0px -8% 0px'});
d.querySelectorAll('[data-reveal]').forEach(function(el){if(el.getBoundingClientRect().top>innerHeight*1.05){el.classList.add('pre');io.observe(el)}})}
})();
`;

// ── security headers ────────────────────────────────────────────────────────────────────────────────────────────────
// The only inline script is the one-line "js" class flag, allowed by its hash; site.js is same-origin. Inline styles
// stay allowed (the theme is one <style> block plus a few style attributes). form-action names exactly the origins the
// booking/request forms post to. Meta CSP cannot carry frame-ancestors or upgrade-insecure-requests, so those live
// only in the _headers file (Netlify / Cloudflare Pages format), together with HSTS and the other response headers.
const JS_FLAG = 'document.documentElement.classList.add("js")';
const JS_FLAG_HASH = `'sha256-${createHash('sha256').update(JS_FLAG).digest('base64')}'`;
export function securityPolicy(spec) {
  const formOrigins = new Set();
  if (spec.pages.some(p => p.sections.some(s => s.type === 'booking'))) formOrigins.add(new URL(spec.booking.engineUrl).origin);
  for (const p of spec.pages) for (const s of p.sections) if (s.type === 'requestForm') formOrigins.add(new URL(s.action).origin);
  const base = ["default-src 'self'", `script-src 'self' ${JS_FLAG_HASH}`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "font-src 'self'", "connect-src 'self'", `form-action 'self'${[...formOrigins].map(o => ' ' + o).join('')}`, "base-uri 'self'", "object-src 'none'"];
  const headers = {
    'Strict-Transport-Security': `max-age=63072000; includeSubDomains${spec.security?.hstsPreload ? '; preload' : ''}`,
    'Content-Security-Policy': [...base, "frame-ancestors 'none'", 'upgrade-insecure-requests'].join('; '),
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()',
    'X-Frame-Options': 'DENY', 'Cross-Origin-Opener-Policy': 'same-origin',
  };
  return { meta: base.join('; '), headers };
}
const headersFile = h => `/*\n${Object.entries(h).map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n`;

// ── page rendering ──────────────────────────────────────────────────────────────────────────────────────────────────
const langCode = l => l.code.toUpperCase();
/** The header row's estimated width in every locale, and the viewport width below which the nav collapses. */
export function measureHeader(spec) {
  const t = makeT(spec);
  const navPages = spec.pages.filter(x => x.nav !== false);
  const isB = s => s.type === 'booking' || s.type === 'requestForm';
  const bs = spec.pages.flatMap(p => p.sections).find(isB);
  const perLocale = {}, navOnly = {};
  for (const l of spec.locales) {
    const ui = { ...UI.en, ...uiTable(l.code, spec.ui) };
    const up = s => String(s).toLocaleUpperCase(l.code);
    const row = { nav: navPages.map(x => up(t(x.navLabel || x.title, l.code))), langs: spec.locales.length > 1 ? spec.locales.map(langCode) : [], cta: bs ? up(bs.type === 'requestForm' ? ui.request : ui.book) : '' };
    perLocale[l.code] = headerWidth({ brand: up(t(spec.brand.name, l.code)), subline: spec.brand.subline ? up(t(spec.brand.subline, l.code)) : '', ...row });
    // stacked, the nav row may wrap once: the page links on one line, the languages and the call to action on the next
    navOnly[l.code] = Math.max(headerWidth({ nav: row.nav }), headerWidth({ langs: row.langs, cta: row.cta }));
  }
  const rowPx = Math.max(...Object.values(perLocale)), navRowPx = Math.max(...Object.values(navOnly));
  const single = collapseWidth(rowPx), stacked = collapseWidth(navRowPx);
  // the menu appears below 1024 px, or below the width where the nav row alone fits; between that and the one-row
  // width the header stacks (stackBelowPx: null = one row never fits, so every desktop width stacks)
  const menuAt = single != null ? Math.max(1024, Math.min(single, stacked ?? single)) : stacked != null ? Math.max(1024, stacked) : null;
  const stackBelow = menuAt == null || (single != null && single <= menuAt) ? menuAt : single;
  return { rowPx, navRowPx, perLocale, collapseAt: menuAt, stackBelowPx: stackBelow };
}

function render(spec, ctx) {
  // round 18: a publish build of a brief that opted into machine translation later shows its remaining starter lines in
  // the source language, marked with that language (lang="en"), without the preview's "[EN]" prefix or banner
  const t = makeT(spec, { plain: !!ctx.plainUntranslated });
  const { images, palette, scrim } = ctx;
  const brand = spec.brand;
  const L = code => {
    const ui = { ...UI.en, ...uiTable(code, spec.ui) };
    const l = spec.locales.find(x => x.code === code);
    // interface strings still English copies (uiNeedsTranslation, preview only): marked as English text
    if (uiUntranslated.has(code)) for (const k of Object.keys(ui)) if (typeof ui[k] === 'string' && ui[k] === UI.en[k] && !/\{/.test(ui[k])) ui[k] = langMark('en', ui[k]);
    return { ...ui, dateHint: String(ui.dateHint).replace('{format}', dateFormatHint(dateTagOf(l || { code }), spec.ui?.[code]?.dateLetters)) };
  };
  const tRaw = makeT(spec, { raw: true });
  const nativeSlug = lang => NATIVE_SLUG_LOCALES.includes(String(lang).split('-')[0].toLowerCase());
  const pageSlug = (p, lang) => p.home ? '' : (nativeSlug(lang) && /[^\u0000-\u007f]/.test(tRaw(p.slug || p.id, lang)) ? slugifyNative(tRaw(p.slug || p.id, lang)) : slugify(tRaw(p.slug || p.id, lang))) || p.id;
  // preview markers: placeholder facts per section, untranslated strings per page (a publish build has none of either)
  // a locale with no preview-note table reads them in English, marked as English (langMark)
  const sampleUi = lang => pickLocale(SAMPLE_UI, lang) || Object.fromEntries(Object.entries(SAMPLE_UI.en).map(([k, v]) => [k, langMark('en', v)]));
  const langLabel = (code, lang) => { try { return new Intl.DisplayNames([lang], { type: 'language' }).of(code) || code; } catch { return code; } };
  const sampleNote = (s, lang) => {
    const list = placeholderList(s).map(x => `${x.label ? `${x.label}: ` : ''}${x.fields.map(f => FIELD_LABEL[f] || f).join(', ')}`);
    if (!list.length) return '';
    const u = sampleUi(lang);
    return `<p class="sample-note" role="note"><b class="sample-badge">${esc(u.badge)}</b> ${esc(u.note.replace('{list}', [...new Set(list)].slice(0, 8).join('; ') + (list.length > 8 ? '; …' : '')))}</p>`;
  };
  const untranslatedOn = (p, lang) => { const n = []; eachLocalised(p, new Set([lang]), v => { if (isUntranslated(v[lang])) n.push(v[lang].from); }); return n; };
  const uiUntranslated = new Set(Array.isArray(spec.uiNeedsTranslation) ? spec.uiNeedsTranslation : []);
  // relative to the site root; round 23: a location page sits under the page that lists it (find-a-clinic/<place>/)
  const pagePath = (p, lang) => (p.parent ? `${lang}/${pageSlug(byId[p.parent], lang)}/${p.slug}/` : `${lang}/${p.home ? '' : pageSlug(p, lang) + '/'}`);
  const abs = path => `${spec.baseUrl}/${encPath(path)}`;
  // round 22: the email example in the request form's error message names the site's own domain once it has a real
  // address (the built site never says example.com)
  const siteHost = siteUrlProblem(spec.baseUrl) ? null : new URL(spec.baseUrl).hostname.replace(/^www\./, '');
  const emailHint = m => (siteHost ? String(m).replace(/example\.com/g, siteHost) : m);
  const byId = Object.fromEntries(spec.pages.map(p => [p.id, p]));
  const isBookingSec = s => s.type === 'booking' || s.type === 'requestForm';
  const bookingPage = spec.pages.find(p => p.sections.some(isBookingSec));
  const bookingSec = bookingPage?.sections.find(isBookingSec);
  const allClinics = spec.pages.flatMap(pg => pg.sections.filter(s => s.type === 'clinicFinder').flatMap(s => s.items));
  const clinicPage = spec.pages.find(pg => pg.sections.some(s => s.type === 'clinicFinder'));
  const allProviders = spec.pages.flatMap(pg => pg.sections.filter(s => s.type === 'providers').flatMap(s => s.items));
  const allProperties = spec.pages.flatMap(pg => pg.sections.filter(s => s.type === 'properties').flatMap(s => s.items));
  const propertyKey = h => String(h.bookingCode || h.id);
  const teaserItems = s => teaserSource(spec, s.of);
  const isHotel = !brand.schemaType || /hotel|resort|lodging|inn|motel|hostel|bedandbreakfast/i.test(brand.schemaType);
  const orgId = `${spec.baseUrl}/#${isHotel ? 'hotel' : 'org'}`;
  // round 23: a town named per language (address.city { bn, en }) is written in the page's language
  const postal = (a, lang = spec.defaultLocale) => a && { '@type': 'PostalAddress', streetAddress: a.street, addressLocality: t(a.city, lang) || undefined, postalCode: a.postalCode, addressRegion: a.region, addressCountry: a.country };
  // weekday names and times come from Intl, so no day or clock word needs a translation table
  const dayName = (d, lang) => new Intl.DateTimeFormat(lang, { weekday: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 1 + DAYS.indexOf(d))));
  const clock = (hm, lang) => { const [h, m] = hm.split(':').map(Number); return new Intl.DateTimeFormat(lang, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 1, h, m))); };
  const daysLabel = (days, lang) => {
    const idx = days.map(d => DAYS.indexOf(d)).sort((a, b) => a - b);
    const run = idx.length > 2 && idx.every((v, i) => !i || v === idx[i - 1] + 1);
    return run ? `${dayName(DAYS[idx[0]], lang)}–${dayName(DAYS[idx.at(-1)], lang)}` : idx.map(i => dayName(DAYS[i], lang)).join(', ');
  };
  const langName = (code, lang) => { try { const n = new Intl.DisplayNames([lang], { type: 'language' }).of(code); return n ? n[0].toLocaleUpperCase(lang) + n.slice(1) : code; } catch { return code; } };
  const serviceKey = (sv) => slugify(typeof sv === 'string' ? sv : cellText(sv?.[spec.defaultLocale] ?? Object.values(sv || {})[0] ?? ''));
  // round 23: a town's filter key is its default-language name as a slug, else another language's name (a Bengali
  // default locale has no Latin slug: every town collided on ""), else a short hash of the folded name
  const townKey = a => slugify(t(a?.city, spec.defaultLocale)) || namesOf(a?.city).map(x => slugify(cellText(x))).find(Boolean)
    || `t${[...searchNorm(t(a?.city, spec.defaultLocale))].reduce((h, ch) => (Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0), 2166136261).toString(36)}`;
  // round 23: a location page's meta description, built from its facts (no sentence to translate): name, address,
  // opening hours, phone
  const hoursLine = (c, lang) => (c.hours || []).map(h => `${daysLabel(h.days, lang)} ${clock(h.opens, lang)}–${clock(h.closes, lang)}`).join(', ');
  // the country written out in the page's language (an address gives the code: NG → Nigeria, Najeriya)
  const placeAddress = (a = {}, lang) => { if (a.countryName || !a.country) return a; try { return { ...a, countryName: new Intl.DisplayNames([lang], { type: 'region' }).of(String(a.country).toUpperCase()) }; } catch { return a; } };
  const placeDescription = (it, lang) => {
    const parts = [`${t(it.name, lang)}: ${addressLines(placeAddress(it.address, lang), t, lang).join(', ')}`, hoursLine(it, lang), it.phone || spec.contact?.phone || ''].filter(Boolean);
    const s = parts.join(' · ');
    return s.length <= 160 ? s : `${s.slice(0, 157).replace(/\s+\S*$/, '')}…`;
  };

  // a page knows its depth; every link is relative so the folder works under any sub-path (e.g. /sites/<slug>/)
  const linker = fromPath => target => {
    const r = posix.relative('/' + fromPath, '/' + target);
    return r ? encPath(r) + (target.endsWith('/') ? '/' : '') : './';
  };
  const imgTag = (img, lang, { sizes = '100vw', eager = false, cls = '' } = {}) => {
    const src = typeof img === 'string' ? img : img.src;
    const im = images.get(src);
    const v = im.variants;
    const mid = v.find(x => x.w >= 800) || v.at(-1);
    // round 24: drawn placeholder art (image.art) is decoration, not a picture of the business: alt="" so no screen
    // reader announces "Placeholder image: …" on a live page (R24: every hero said so, in every language)
    const alt = img.decorative || isPlaceholderArt(img) ? '' : t(img.alt, lang);
    const mob = isObj(img) && typeof img.mobile === 'string' ? images.get(img.mobile) : null;
    if (im.avif || mob) {
      // round 9: generated photos. Sources in order: the phone crop (portrait, below 48rem) as AVIF then WebP, then the
      // landscape photo as AVIF then WebP; the <img> itself is the JPEG fallback with explicit width/height
      const set = (list, rel) => list.map(x => `${rel(x.path)} ${x.w}w`).join(', ');
      const src = (list, type, media, rel) => (list?.length ? `<source${media ? ` media="${media}"` : ''} type="${type}" srcset="${esc(set(list, rel))}" sizes="${esc(media ? '100vw' : sizes)}">` : '');
      const fb = im.jpeg || mid;
      return { html: rel => `<picture>${mob ? src(mob.avif, 'image/avif', '(max-width: 47.99rem)', rel) + src(mob.variants, 'image/webp', '(max-width: 47.99rem)', rel) : ''}${src(im.avif, 'image/avif', null, rel)}${src(v, 'image/webp', null, rel)}<img${cls ? ` class="${cls}"` : ''} src="${esc(rel(fb.path))}" width="${im.width}" height="${im.height}" alt="${esc(alt)}"${eager ? ' fetchpriority="high" decoding="async"' : ' loading="lazy" decoding="async"'}></picture>`, im, mob };
    }
    return { html: (rel) => `<img${cls ? ` class="${cls}"` : ''} src="${esc(rel(mid.path))}"${v.length > 1 ? ` srcset="${esc(v.map(x => `${rel(x.path)} ${x.w}w`).join(', '))}" sizes="${esc(sizes)}"` : ''} width="${im.width}" height="${im.height}" alt="${esc(alt)}"${eager ? ' fetchpriority="high" decoding="async"' : ' loading="lazy" decoding="async"'}>`, im };
  };
  const ctaHref = (cta, lang, rel) => {
    if (!cta) return null;
    if (cta.href) return /^#|^https?:|^mailto:|^tel:/.test(cta.href) ? cta.href : rel(cta.href);
    const target = cta.page ? byId[cta.page] : (cta.booking !== false ? bookingPage : null);
    if (!target) return null;
    const anchor = cta.anchor || (target === bookingPage && !cta.page ? bookingSec.id : '');
    return rel(pagePath(target, lang)) + (anchor ? '#' + anchor : '');
  };

  const pages = [];
  for (const loc of spec.locales) {
    const lang = loc.code, ui = L(lang);
    for (const p of spec.pages) {
      const path = pagePath(p, lang);
      pages.push({ page: p, lang, path, depth: path.split('/').filter(Boolean).length, html: null });
    }
  }
  // ---- round 23: a page for every location (R23: 160 Nigerian clinics shared one finder page; Webflow and Wix give each
  // location its own page from a CMS template). One page per clinic or hotel and language, under the page that lists it:
  // name, address, opening hours, phone, the emergency line, a map link, the request (or booking) form with that place
  // chosen, and MedicalClinic / Hotel JSON-LD. Derived at build time from the finder and properties sections (nothing to
  // keep in step in the CMS); the slug is the place's name in the default language (the brand dropped), the same in
  // every language so hreflang pairs them. They share one stylesheet file instead of each carrying it inline.
  const locPages = [], locOf = new Map();
  {
    const brandSlug = slugify(t(brand.name, spec.defaultLocale)), used = new Set();
    const slugFor = it => {
      let s = slugify(cellText(isObj(it.name) ? (it.name[spec.defaultLocale] ?? Object.values(it.name)[0]) : it.name));
      if (brandSlug && s.startsWith(`${brandSlug}-`)) s = s.slice(brandSlug.length + 1);
      s = s || slugify(it.id) || 'place';
      if (used.has(s)) s = `${s}-${slugify(it.id)}`;
      for (let k = 2; used.has(s); k++) s = `${s.replace(/-\d+$/, '')}-${k}`;
      used.add(s);
      return s;
    };
    const add = (parent, it, kind) => {
      const form = kind === 'clinic' ? (bookingSec?.type === 'requestForm' ? { ...bookingSec, preset: { clinic: it.id } } : null)
        : (bookingSec?.type === 'booking' ? { ...bookingSec, preset: { property: propertyKey(it), id: it.id } } : null);
      const lp = { id: `loc-${kind}-${it.id}`, derived: kind, parent: parent.id, slug: slugFor(it), title: it.name, nav: false, item: it, sections: [{ type: 'hero', id: 'top', title: it.name }, { type: 'place', id: 'place', kind, item: it }, ...(form ? [form] : [])] };
      locPages.push(lp); locOf.set(`${kind}:${it.id}`, lp); byId[lp.id] = lp;
    };
    for (const pg of spec.pages) for (const s of pg.sections) {
      if (s.type === 'clinicFinder') for (const c of s.items) add(pg, c, 'clinic');
      if (s.type === 'properties') for (const h of s.items) add(pg, h, 'property');
    }
  }
  const locPath = (kind, id, lang) => { const lp = locOf.get(`${kind}:${id}`); return lp ? pagePath(lp, lang) : null; };
  const locEntries = [];
  for (const loc of spec.locales) for (const p of locPages) { const path = pagePath(p, loc.code); locEntries.push({ page: p, lang: loc.code, path, depth: path.split('/').filter(Boolean).length, html: null }); }
  // R10 audit (websites): a locale whose copy is mostly another language's text (no model translated it) must not pass as
  // that locale's page: its pages declare the source language, say which locale they stand in for, carry no hreflang for
  // the locale, and the site root (x-default) is the source-language page when the default locale is such a fallback
  const fallbackLang = new Map();
  for (const l of spec.locales) {
    let total = 0, un = 0; const froms = new Set();
    eachLocalised(spec, new Set([l.code]), v => { total++; if (isUntranslated(v[l.code])) { un++; froms.add(String(v[l.code].from || '')); } });
    const from = froms.size === 1 ? [...froms][0] : '';
    if (total && un / total >= 0.5 && from && from !== l.code && spec.locales.some(x => x.code === from)) fallbackLang.set(l.code, from);
  }
  let effectiveDefault = fallbackLang.get(spec.defaultLocale) || spec.defaultLocale;
  // round 21: a locale published in English for now is built but not linked: the switcher, hreflang, the sitemap and
  // the site root leave it out until its text is translated (hiddenLocalesOf)
  const hidden = hiddenLocalesOf(spec);
  const isHidden = code => hidden.has(String(code).toLowerCase());
  const shownLocales = spec.locales.filter(l => !isHidden(l.code));
  if (isHidden(effectiveDefault)) effectiveDefault = shownLocales[0].code;
  // the site root is the default-locale home (the source-language home when the default is a fallback), canonical to /<that>/
  const rootOf = pages.find(x => x.page.home && x.lang === effectiveDefault);

  const renderPage = (entry, { isRoot = false } = {}) => {
    const { page: p, lang } = entry;
    const rel = linker(isRoot ? '' : entry.path);
    const ui = L(lang);
    const loc = spec.locales.find(l => l.code === lang);
    const title = t(p.title, lang);
    const brandName = t(brand.name, lang);
    const placeCity = p.derived ? t(p.item.address?.city, lang) : '';
    const docTitle = p.home ? `${brandName} — ${t(p.metaTitle || brand.tagline || title, lang)}`
      : p.derived && title.includes(brandName) ? [title, placeCity].filter(Boolean).filter((x, i, a) => i === 0 || !a[0].includes(x)).join(', ')
        : `${t(p.metaTitle || title, lang)} — ${brandName}`;
    const firstText = p.sections.map(s => t(s.text, lang)).find(Boolean) || t(brand.tagline, lang);
    const description = p.derived ? placeDescription(p.item, lang) : t(p.description, lang) || String(firstText).slice(0, 155);
    const canonical = abs(entry.path);
    const hero = p.sections[0];
    // share image: this page's hero, else the brand's og image, else the home page's hero. Round 24: never placeholder
    // art (a link preview of a drawing, captioned "Placeholder image"); with only placeholders there is no share image
    const ogImg = [hero.image, brand.ogImage, spec.pages[0].sections[0].image].find(x => x && !isPlaceholderArt(x)) || null;
    const ogSrc = ogImg && images.get(typeof ogImg === 'string' ? ogImg : ogImg.src);
    const ogAlt = ogImg ? t(ogImg.alt, lang) : '';
    const fb = fallbackLang.get(lang);
    const linkLocales = spec.locales.filter(l => !isHidden(l.code) || l.code === lang);
    const alternates = linkLocales.map(l => ({ lang: l.tag || l.code, href: abs(pagePath(p, l.code)) }));
    const navPages = spec.pages.filter(x => x.nav !== false);
    const contact = spec.contact || {};
    const sameAs = (spec.social || []).map(s => s.url);

    // ---- structured data
    const ld = [];
    const hotelUrl = abs(pagePath(spec.pages[0], lang));
    const hotel = {
      '@context': 'https://schema.org', '@type': brand.schemaType || 'Hotel', '@id': orgId, name: brandName,
      description: t(brand.description || brand.tagline, lang), url: hotelUrl,
      ...(ogSrc ? { image: [abs(ogSrc.og)] } : {}), ...(brand.logo ? { logo: abs(brand.logo) } : {}),
      ...(contact.phone ? { telephone: contact.phone } : {}), ...(contact.email ? { email: contact.email } : {}),
      ...(contact.address ? { address: { '@type': 'PostalAddress', streetAddress: contact.address.street, addressLocality: contact.address.city, postalCode: contact.address.postalCode, addressRegion: contact.address.region, addressCountry: contact.address.country } } : {}),
      ...(contact.geo ? { geo: { '@type': 'GeoCoordinates', latitude: contact.geo.lat, longitude: contact.geo.lng } } : {}),
      ...(brand.priceRange ? { priceRange: brand.priceRange } : {}), ...(brand.stars ? { starRating: { '@type': 'Rating', ratingValue: String(brand.stars) } } : {}),
      ...(brand.checkinTime ? { checkinTime: brand.checkinTime } : {}), ...(brand.checkoutTime ? { checkoutTime: brand.checkoutTime } : {}),
      availableLanguage: spec.locales.map(l => l.name), ...(sameAs.length ? { sameAs } : {}),
      ...(brand.amenities?.length ? { amenityFeature: brand.amenities.map(a => ({ '@type': 'LocationFeatureSpecification', name: t(a, lang), value: true })) } : {}),
    };
    const roomsSec = p.sections.find(s => s.type === 'cards' && s.schema === 'rooms');
    if (roomsSec) hotel.containsPlace = roomsSec.items.map(r => ({ '@type': r.schemaType || 'HotelRoom', name: t(r.title, lang), description: t(r.text, lang), ...(r.sleeps ? { occupancy: { '@type': 'QuantitativeValue', maxValue: r.sleeps } } : {}), ...(r.sizeM2 ? { floorSize: { '@type': 'QuantitativeValue', value: r.sizeM2, unitCode: 'MTK' } } : {}), ...(r.bed ? { bed: t(r.bed, lang) } : {}) }));
    // a location page names the organisation by @id only (parentOrganization); the full object is on the other pages
    if (p.home || p.schema === 'hotel' || roomsSec || p.sections.some(s => s.type === 'location' || s.type === 'clinicFinder')) ld.push(hotel);
    if (p.home) ld.push({ '@context': 'https://schema.org', '@type': 'WebSite', name: brandName, url: hotelUrl, inLanguage: lang });
    const faqSecs = p.sections.filter(s => s.type === 'faq');
    if (faqSecs.length) ld.push({ '@context': 'https://schema.org', '@type': 'FAQPage', inLanguage: lang, mainEntity: faqSecs.flatMap(s => s.items).map(q => ({ '@type': 'Question', name: t(q.q, lang), acceptedAnswer: { '@type': 'Answer', text: paragraphs(t(q.a, lang)).join(' ') } })) });
    const clinicLd = c => ({
      '@context': 'https://schema.org', '@type': c.schemaType || 'MedicalClinic', '@id': `${spec.baseUrl}/#clinic-${c.id}`, name: t(c.name, lang),
      url: locPath('clinic', c.id, lang) ? abs(locPath('clinic', c.id, lang)) : `${abs(pagePath(clinicPage, lang))}#clinic-${c.id}`, parentOrganization: { '@id': orgId }, address: postal(c.address, lang),
      ...(c.phone ? { telephone: c.phone } : {}), ...(c.email ? { email: c.email } : {}),
      ...(c.geo ? { geo: { '@type': 'GeoCoordinates', latitude: c.geo.lat, longitude: c.geo.lng } } : {}),
      ...(c.hours?.length ? { openingHoursSpecification: c.hours.map(h => ({ '@type': 'OpeningHoursSpecification', dayOfWeek: h.days, opens: h.opens, closes: h.closes })) } : {}),
      ...(c.schemaSpecialties?.length ? { medicalSpecialty: c.schemaSpecialties } : {}),
      ...(typeof c.acceptingNewPatients === 'boolean' ? { isAcceptingNewPatients: c.acceptingNewPatients } : {}),
      ...(c.image && !isPlaceholderArt(c.image) ? { image: abs((images.get(typeof c.image === 'string' ? c.image : c.image.src).variants.find(x => x.w >= 800) || images.get(typeof c.image === 'string' ? c.image : c.image.src).variants.at(-1)).path) } : {}),
    });
    for (const s of p.sections.filter(x => x.type === 'clinicFinder')) for (const c of s.items) ld.push(clinicLd(c));
    for (const s of p.sections.filter(x => x.type === 'place' && x.kind === 'clinic')) ld.push(clinicLd(s.item));
    // a hotel group: the brand is the organisation, each property a Hotel that names it as parentOrganization
    if (p.sections.some(x => x.type === 'properties') && !ld.includes(hotel)) ld.push(hotel);
    for (const s of p.sections.filter(x => x.type === 'properties' || (x.type === 'place' && x.kind === 'property'))) for (const h of (s.type === 'place' ? [s.item] : s.items)) {
      // round 24: structured data names a real photo only (placeholder art is not a picture of the hotel)
      const im = h.image && !isPlaceholderArt(h.image) && images.get(typeof h.image === 'string' ? h.image : h.image.src);
      ld.push({
        '@context': 'https://schema.org', '@type': h.schemaType || 'Hotel', '@id': `${spec.baseUrl}/#property-${h.id}`, name: t(h.name, lang),
        url: locPath('property', h.id, lang) ? abs(locPath('property', h.id, lang)) : `${canonical}#property-${h.id}`, parentOrganization: { '@id': orgId }, ...(h.text ? { description: paragraphs(t(h.text, lang)).join(' ') } : {}),
        ...(h.address ? { address: postal({ ...h.address, city: t(h.address.city, lang) }) } : {}), ...(h.phone ? { telephone: h.phone } : {}),
        ...(h.geo ? { geo: { '@type': 'GeoCoordinates', latitude: h.geo.lat, longitude: h.geo.lng } } : {}),
        ...(h.stars ? { starRating: { '@type': 'Rating', ratingValue: String(h.stars) } } : {}),
        ...(im ? { image: abs((im.variants.find(x => x.w >= 800) || im.variants.at(-1)).path) } : {}),
      });
    }
    for (const s of p.sections.filter(x => x.type === 'providers')) for (const v of s.items) {
      const c = allClinics.find(x => x.id === [].concat(v.clinic || v.clinics || [])[0]);
      const im = v.image && !isPlaceholderArt(v.image) && images.get(typeof v.image === 'string' ? v.image : v.image.src);
      ld.push({
        '@context': 'https://schema.org', '@type': 'Physician', '@id': `${spec.baseUrl}/#provider-${v.id}`, name: t(v.name, lang),
        url: `${canonical}#provider-${v.id}`, ...(v.bio ? { description: paragraphs(t(v.bio, lang)).join(' ') } : {}),
        ...(im ? { image: abs((im.variants.find(x => x.w >= 800) || im.variants.at(-1)).path) } : {}),
        ...(v.schemaSpecialties?.length ? { medicalSpecialty: v.schemaSpecialties } : {}),
        ...(v.languages?.length ? { knowsLanguage: v.languages } : {}),
        ...(typeof v.acceptingNewPatients === 'boolean' ? { isAcceptingNewPatients: v.acceptingNewPatients } : {}),
        ...(c ? { address: postal(c.address, lang),...(c.phone ? { telephone: c.phone } : {}), memberOf: { '@id': `${spec.baseUrl}/#clinic-${c.id}` } } : { memberOf: { '@id': orgId } }),
      });
    }
    const parentPage = p.parent ? byId[p.parent] : null;
    if (!p.home) ld.push({ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: ui.home, item: hotelUrl }, ...(parentPage ? [{ '@type': 'ListItem', position: 2, name: t(parentPage.navLabel || parentPage.title, lang), item: abs(pagePath(parentPage, lang)) }] : []), { '@type': 'ListItem', position: parentPage ? 3 : 2, name: title, item: canonical }] });

    // ---- head
    const head = [
      '<meta charset="utf-8">', `<meta http-equiv="Content-Security-Policy" content="${esc(ctx.csp)}">`, '<meta name="referrer" content="strict-origin-when-cross-origin">',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      `<title>${esc(docTitle)}</title>`, `<meta name="description" content="${esc(description)}">`,
      `<link rel="canonical" href="${esc(canonical)}">`,
      ...alternates.map(a => `<link rel="alternate" hreflang="${a.lang}" href="${esc(a.href)}">`),
      `<link rel="alternate" hreflang="x-default" href="${esc(abs(pagePath(p, effectiveDefault)))}">`,
      ...(fb ? [`<meta name="fraymus-locale-fallback" content="${esc(lang)}:${esc(fb)}">`] : []),
      `<meta name="robots" content="${spec.noindex ? 'noindex,nofollow' : 'index,follow,max-image-preview:large'}">`,
      `<meta name="theme-color" content="${palette.dark}">`, '<meta name="color-scheme" content="light">',
      `<meta property="og:type" content="website">`, `<meta property="og:site_name" content="${esc(brandName)}">`,
      `<meta property="og:title" content="${esc(p.home ? brandName : title)}">`, `<meta property="og:description" content="${esc(description)}">`,
      `<meta property="og:url" content="${esc(canonical)}">`, `<meta property="og:locale" content="${esc(loc.og)}">`,
      ...linkLocales.filter(l => l.code !== lang).map(l => `<meta property="og:locale:alternate" content="${esc(l.og)}">`),
      ...(ogSrc ? [`<meta property="og:image" content="${esc(abs(ogSrc.og))}">`, '<meta property="og:image:width" content="1200">', '<meta property="og:image:height" content="630">', `<meta property="og:image:alt" content="${esc(ogAlt)}">`] : []),
      `<meta name="twitter:card" content="${ogSrc ? 'summary_large_image' : 'summary'}">`, `<meta name="twitter:title" content="${esc(p.home ? brandName : title)}">`, `<meta name="twitter:description" content="${esc(description)}">`,
      ...(ogSrc ? [`<meta name="twitter:image" content="${esc(abs(ogSrc.og))}">`, `<meta name="twitter:image:alt" content="${esc(ogAlt)}">`] : []),
      ...(spec.twitter ? [`<meta name="twitter:site" content="${esc(spec.twitter)}">`] : []),
      `<link rel="icon" href="${rel('favicon.svg')}" type="image/svg+xml">`, `<link rel="apple-touch-icon" href="${rel('apple-touch-icon.png')}">`,
    ];
    if (hero.image) {
      const { im, mob } = imgTag(hero.image, lang, { eager: true });
      const pre = (list, type, media) => `<link rel="preload" as="image" type="${type}"${media ? ` media="${media}"` : ''} imagesrcset="${esc(list.map(x => `${rel(x.path)} ${x.w}w`).join(', '))}" imagesizes="100vw" fetchpriority="high">`;
      if (im.avif) {
        if (mob?.avif) head.push(pre(mob.avif, 'image/avif', '(max-width: 47.99rem)'));
        head.push(pre(im.avif, 'image/avif', mob?.avif ? '(min-width: 48rem)' : null));
      } else if (im.variants.length > 1) head.push(`<link rel="preload" as="image" href="${esc(rel((im.variants.find(x => x.w >= 800) || im.variants.at(-1)).path))}" imagesrcset="${esc(im.variants.map(x => `${rel(x.path)} ${x.w}w`).join(', '))}" imagesizes="100vw" fetchpriority="high">`);
    }
    // round 23: location pages (hundreds on a large network) share the stylesheet file; the other pages keep it inline
    head.push(`<script>${JS_FLAG}</script>`, p.derived && ctx.cssHref ? `<link rel="stylesheet" href="${esc(rel(ctx.cssHref))}">` : `<style>${ctx.css}</style>`, ...ld.map(jsonLd));

    // ---- header
    const navItems = navPages.map(x => `<li><a href="${esc(rel(pagePath(x, lang)))}"${x === p ? ' aria-current="page"' : ''}>${esc(t(x.navLabel || x.title, lang))}</a></li>`).join('');
    // compact language switcher: the visible code starts the accessible name (2.5.3 label in name), the full name follows
    const langItems = linkLocales.length > 1 ? `<nav class="langs" aria-label="${esc(ui.langNav)}"><ul>${linkLocales.map(l => `<li><a href="${esc(rel(pagePath(p, l.code)))}" hreflang="${l.tag || l.code}" lang="${l.tag || l.code}"${l.code === lang ? ' aria-current="true"' : ''}>${esc(langCode(l))}<span class="sr"> ${esc(l.name)}</span></a></li>`).join('')}</ul></nav>` : '';
    const bookHref = bookingPage ? rel(pagePath(bookingPage, lang)) + '#' + bookingSec.id : null;
    const header = `<a class="skip" href="#main">${esc(ui.skip)}</a>
<header class="site-header" data-collapse-at="${ctx.collapseAt || 0}"><div class="wrap bar"><a class="brand" href="${esc(rel(pagePath(spec.pages[0], lang)))}"><b>${esc(brandName)}</b>${brand.subline ? `<span>${esc(t(brand.subline, lang))}</span>` : ''}</a>
<button class="nav-toggle" type="button" data-nav-toggle aria-controls="site-nav" aria-expanded="false">${esc(ui.menu)}</button>
<div class="nav-panel" id="site-nav"><nav aria-label="${esc(ui.mainNav)}"><ul>${navItems}</ul></nav>${langItems}${bookHref && p !== bookingPage ? `<a class="btn" href="${esc(bookHref)}">${esc(bookingSec.type === 'requestForm' ? ui.request : ui.book)}</a>` : ''}</div></div></header>`;

    // ---- sections
    const sectionHtml = (s, idx) => {
      const tone = s.tone === 'dark' ? ' sec--dark on-dark' : s.tone === 'surface' ? ' sec--surface' : '';
      const hid = `h-${s.id}`;
      const headBlock = (extra = '') => `<div class="head">${s.eyebrow ? `<p class="eyebrow">${esc(t(s.eyebrow, lang))}</p>` : ''}<h2 id="${hid}">${esc(t(s.title, lang))}</h2>${s.text ? paragraphs(t(s.text, lang)).map(x => `<p class="lede">${esc(x)}</p>`).join('') : ''}${extra}</div>`;
      const ctaLink = (cta, cls = 'link') => { const h = ctaHref(cta, lang, rel); return h ? `<a class="${cls}" href="${esc(h)}">${esc(t(cta.label, lang))}</a>` : ''; };
      // a clinic's or provider's call to action opens the request form with that clinic/provider chosen (?clinic=id)
      const ctaFor = (cta, key, id, name) => {
        if (!cta) return '';
        if (cta.href || cta.page || cta.booking === false || bookingSec?.type !== 'requestForm') return ctaLink(cta);
        const h = rel(pagePath(bookingPage, lang)) + `?${key}=${encodeURIComponent(id)}#${bookingSec.id}`;
        return `<a class="link" href="${esc(h)}">${esc(t(cta.label, lang))}<span class="sr"> (${esc(name)})</span></a>`;
      };
      switch (s.type) {
        case 'hero': {
          const variant = s.image ? (p.home ? 'hero--full' : 'hero--page') : 'hero--plain';
          const crumbs = p.home ? '' : `<nav class="crumbs" aria-label="${esc(ui.breadcrumb)}"><ol><li><a href="${esc(rel(pagePath(spec.pages[0], lang)))}">${esc(ui.home)}</a></li>${parentPage ? `<li><a href="${esc(rel(pagePath(parentPage, lang)))}">${esc(t(parentPage.navLabel || parentPage.title, lang))}</a></li>` : ''}<li aria-current="page">${esc(title)}</li></ol></nav>`;
          const img = s.image ? imgTag(s.image, lang, { eager: true, cls: 'hero__img' }).html(rel) + '<div class="hero__scrim"></div>' : '';
          const cta = s.cta ? ctaLink(s.cta, 'btn btn--light') : '';
          return `<section class="hero ${variant}" id="${s.id}" aria-labelledby="${hid}">${img}<div class="wrap hero__inner">${crumbs}${s.eyebrow ? `<p class="eyebrow">${esc(t(s.eyebrow, lang))}</p>` : ''}<h1 id="${hid}">${esc(t(s.title || p.title, lang))}</h1>${s.text ? `<p class="lede">${esc(t(s.text, lang))}</p>` : ''}${cta}</div></section>`;
        }
        case 'intro': {
          const body = paragraphs(t(s.body || s.text, lang)).map(x => `<p>${esc(x)}</p>`).join('');
          const stats = s.stats?.length ? `<dl class="stats">${s.stats.map(st => `<div><dt>${esc(t(st.label, lang))}</dt><dd>${esc(t(st.value, lang))}</dd></div>`).join('')}</dl>` : '';
          const fig = s.image ? `<figure>${imgTag(s.image, lang, { sizes: '(min-width: 56rem) 45vw, 100vw' }).html(rel)}${s.image.caption ? `<figcaption class="muted">${esc(t(s.image.caption, lang))}</figcaption>` : ''}</figure>` : '';
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap intro${s.image ? ' intro--img' : ''}${s.flip ? ' flip' : ''}" data-reveal><div class="body">${s.eyebrow ? `<p class="eyebrow">${esc(t(s.eyebrow, lang))}</p>` : ''}<h2 id="${hid}" style="margin-bottom:1.75rem">${esc(t(s.title, lang))}</h2>${body}${s.cta ? ctaLink(s.cta) : ''}${stats}</div>${fig}</div></section>`;
        }
        case 'cards': {
          const items = s.items.map(it => {
            const meta = [it.sizeM2 ? `${ui.size} ${it.sizeM2} m²` : '', it.sleeps ? `${ui.sleeps} ${it.sleeps}` : '', ...(it.meta || []).map(m => t(m, lang))].filter(Boolean);
            const price = it.price ? `<p class="price"><small>${esc(ui.from)}</small> ${esc(new Intl.NumberFormat(lang, { style: 'currency', currency: it.price.currency || 'EUR', maximumFractionDigits: 0 }).format(it.price.from))}${it.price.per === 'none' ? '' : ` <small>${esc(ui.perNight)}</small>`}</p>` : '';
            return `<li class="card">${it.image ? imgTag(it.image, lang, { sizes: '(min-width: 72rem) 24rem, (min-width: 44rem) 50vw, 100vw' }).html(rel) : ''}<h3>${esc(t(it.title, lang))}</h3>${meta.length ? `<ul class="meta">${meta.map(m => `<li>${esc(m)}</li>`).join('')}</ul>` : ''}${paragraphs(t(it.text, lang)).map(x => `<p class="muted">${esc(x)}</p>`).join('')}${price}${it.cta ? ctaLink(it.cta) : ''}</li>`;
          }).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<ul class="cards">${items}</ul>${s.cta ? `<p style="margin-top:3rem">${ctaLink(s.cta, 'btn')}</p>` : ''}</div></section>`;
        }
        case 'properties': {
          // a hotel group's houses: each links to the booking form with that property chosen (?property=<code>)
          const items = s.items.map(h => {
            const name = t(h.name, lang), a = h.address || {};
            const book = bookingPage && bookingSec?.type === 'booking' && !(h.cta && (h.cta.href || h.cta.page))
              ? `<a class="link" href="${esc(rel(pagePath(bookingPage, lang)) + `?property=${encodeURIComponent(propertyKey(h))}#${bookingSec.id}`)}">${esc(t(h.cta?.label, lang) || ui.book)}<span class="sr"> (${esc(name)})</span></a>`
              : h.cta ? ctaLink(h.cta) : '';
            const where = [t(a.city, lang), t(a.countryName || a.country, lang)].filter(Boolean).join(', ');
            return `<li class="card" id="property-${esc(h.id)}">${h.image ? imgTag(h.image, lang, { sizes: '(min-width: 72rem) 24rem, (min-width: 44rem) 50vw, 100vw' }).html(rel) : ''}<h3>${locPath('property', h.id, lang) ? `<a href="${esc(rel(locPath('property', h.id, lang)))}">${esc(name)}</a>` : esc(name)}</h3>${where ? `<ul class="meta"><li>${esc(where)}</li></ul>` : ''}${paragraphs(t(h.text, lang)).map(x => `<p class="muted">${esc(x)}</p>`).join('')}${book}</li>`;
          }).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<ul class="cards">${items}</ul></div></section>`;
        }
        case 'gallery': {
          const items = s.items.map((it, k) => `<li><figure>${imgTag(it.image, lang, { sizes: k === 0 ? '(min-width: 48rem) 66vw, 100vw' : '(min-width: 48rem) 33vw, 50vw' }).html(rel)}${it.caption ? `<figcaption>${esc(t(it.caption, lang))}</figcaption>` : ''}</figure></li>`).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<ul class="gallery">${items}</ul></div></section>`;
        }
        case 'amenities': {
          const items = s.items.map(it => `<li>${icon(it.icon)}<h3>${esc(t(it.title, lang))}</h3>${it.text ? `<p class="muted">${esc(t(it.text, lang))}</p>` : ''}</li>`).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<ul class="amen">${items}</ul></div></section>`;
        }
        case 'testimonials': {
          const items = s.items.map(it => `<li><figure><blockquote${it.cite ? ` cite="${esc(it.cite)}"` : ''}><p>${esc(t(it.quote, lang))}</p></blockquote><figcaption>${esc(t(it.name, lang))}${it.source ? `<span>${esc(t(it.source, lang))}</span>` : ''}</figcaption></figure></li>`).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<ul class="quotes">${items}</ul></div></section>`;
        }
        case 'location': {
          // round 10: always a card of its own, drawn here (site-map.js): nothing is loaded from anywhere; the links go out on a click
          const a = contact.address || {};
          const geo = validGeo(s.geo || contact.geo);
          const addr = [t(brand.name, lang), ...addressLines(a, t, lang)];
          const links = mapLinks({ geo, query: addressLines(a, t, lang).join(', ') });
          const routes = (s.directions || []).map(d => `<div><dt>${esc(t(d.mode, lang))}</dt><dd>${esc(t(d.text, lang))}</dd></div>`).join('');
          const photo = s.image ? `<figure>${imgTag(s.image, lang, { sizes: '(min-width: 56rem) 50vw, 100vw' }).html(rel)}</figure>` : '';
          const coords = coordsLabel(geo, lang);
          const card = `<figure class="map">${locationCardSvg({ geo, art: s.mapArt || null, title: `${ui.address}: ${addr.join(', ')}${coords ? ` (${coords})` : ''}`, seed: addr.join('|') })}${coords ? `<figcaption>${esc(coords)}</figcaption>` : ''}</figure>`;
          const actions = links.open ? `<div class="actions"><a class="link" href="${esc(links.open)}" rel="noopener">${esc(ui.openMap)}<span class="sr"> (OpenStreetMap)</span></a>${links.directions ? `<a class="link" href="${esc(links.directions)}" rel="noopener">${esc(ui.directions)}<span class="sr"> (Google Maps)</span></a>` : ''}</div>` : '';
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap loc" data-reveal><div>${headBlock()}<address>${addr.map(esc).join('<br>')}</address>${routes ? `<dl>${routes}</dl>` : ''}${actions}</div><div class="stack">${photo}${card}</div></div></section>`;
        }
        case 'faq': {
          const items = s.items.map(it => `<details><summary>${esc(t(it.q, lang))}</summary><div class="a">${paragraphs(t(it.a, lang)).map(x => `<p>${esc(x)}</p>`).join('')}</div></details>`).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<div class="faq">${items}</div></div></section>`;
        }
        case 'booking': {
          const b = spec.booking, P = b.params, fid = `bk-${s.id}`;
          const opts = (n, min, sel) => Array.from({ length: n - min + 1 }, (_, i) => i + min).map(i => `<option value="${i}"${i === sel ? ' selected' : ''}>${i}</option>`).join('');
          // round 23: on a hotel's own page the form books that hotel (chosen) and offers its rooms only
          const only = s.preset?.property ? allProperties.find(h => propertyKey(h) === s.preset.property) : null;
          const roomTypes = spec.pages.flatMap(pg => pg.sections).filter(x => x.type === 'cards' && x.schema === 'rooms').flatMap(x => x.items).filter(r => r.bookingCode && (!only || !r.property || r.property === only.id));
          // a hotel group: the guest picks the property first (required; ?property=<code> preselects it), and the room
          // list is grouped by property so a room is never offered without its hotel
          const propSel = allProperties.length ? `<div class="field field--wide"><label for="${fid}-pr">${esc(ui.property)}</label><select id="${fid}-pr" name="${esc(P.property)}" required data-property data-prefill="property">${only ? '' : `<option value="">${esc(ui.chooseProperty)}</option>`}${(only ? [only] : allProperties).map(h => `<option value="${esc(propertyKey(h))}"${only ? ' selected' : ''}>${esc(t(h.name, lang))}${h.address?.city ? ` — ${esc(t(h.address.city, lang))}` : ''}</option>`).join('')}</select></div>` : '';
          const roomOpts = rs => rs.map(r => `<option value="${esc(r.bookingCode)}">${esc(t(r.title, lang))}</option>`).join('');
          const grouped = allProperties.length && roomTypes.some(r => r.property)
            ? allProperties.map(h => { const rs = roomTypes.filter(r => r.property === h.id); return rs.length ? `<optgroup label="${esc(t(h.name, lang))}">${roomOpts(rs)}</optgroup>` : ''; }).join('') + roomOpts(roomTypes.filter(r => !r.property))
            : roomOpts(roomTypes);
          const hidden = Object.entries(b.hidden || {}).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('') + (P.lang ? `<input type="hidden" name="${esc(P.lang)}" value="${esc(lang)}">` : '');
          const contactDl = `<dl class="stats" style="border:0;padding:0;margin-top:2rem">${contact.phone ? `<div><dt>${esc(ui.phone)}</dt><dd style="font-size:1.3rem"><a href="tel:${esc(contact.phone.replace(/\s+/g, ''))}">${esc(contact.phone)}</a></dd></div>` : ''}${contact.email ? `<div><dt>${esc(ui.email)}</dt><dd style="font-size:1.3rem"><a href="mailto:${esc(contact.email)}">${esc(contact.email)}</a></dd></div>` : ''}</dl>`;
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap booking"><div>${headBlock()}${contactDl}</div>
<form class="bform" data-booking action="${esc(b.engineUrl)}" method="get"${b.target ? ` target="${esc(b.target)}"` : ''} aria-labelledby="${hid}" data-err-dates="${esc(ui.errDates)}" data-err-required="${esc(ui.errRequired)}"${propSel ? ` data-err-property="${esc(ui.errProperty)}"` : ''}>
<fieldset><legend>${esc(ui.stay)}</legend>${propSel}
<div class="field"><label for="${fid}-arr">${esc(ui.arrival)}</label><input id="${fid}-arr" name="${esc(P.arrival)}" type="date" required data-arrival aria-describedby="${fid}-hint"></div>
<div class="field"><label for="${fid}-dep">${esc(ui.departure)}</label><input id="${fid}-dep" name="${esc(P.departure)}" type="date" required data-departure aria-describedby="${fid}-hint"></div>
<p class="hint" id="${fid}-hint" style="grid-column:1/-1;margin:0">${esc(ui.dateHint)}</p>
</fieldset>
<fieldset><legend>${esc(ui.guests)}</legend>
<div class="field"><label for="${fid}-ad">${esc(ui.adults)}</label><select id="${fid}-ad" name="${esc(P.adults)}">${opts(b.maxAdults, 1, 2)}</select></div>
<div class="field"><label for="${fid}-ch">${esc(ui.children)}</label><select id="${fid}-ch" name="${esc(P.children)}">${opts(b.maxChildren, 0, 0)}</select></div>
<div class="field"><label for="${fid}-rm">${esc(ui.rooms)}</label><select id="${fid}-rm" name="${esc(P.rooms)}">${opts(b.maxRooms, 1, 1)}</select></div>
</fieldset>
<fieldset>${roomTypes.length ? `<div class="field"><label for="${fid}-rt">${esc(ui.roomType)}</label><select id="${fid}-rt" name="${esc(P.roomType)}"><option value="">${esc(ui.anyRoom)}</option>${grouped}</select></div>` : ''}
<div class="field"><label for="${fid}-pc">${esc(ui.promo)}</label><input id="${fid}-pc" name="${esc(P.promo)}" type="text" autocomplete="off" maxlength="24" spellcheck="false"></div></fieldset>
${hidden}<p class="err" data-error role="alert" aria-live="assertive"></p>
<button class="btn" type="submit">${esc(ui.search)}</button><p class="note">${esc(t(b.note, lang) || ui.bookingNote)}</p></form></div></section>`;
        }
        case 'place': {
          // round 23: one clinic or hotel on its own page: address, hours, phone, services, the emergency line, map links
          const it = s.item, a = it.address || {}, name = t(it.name, lang), clinic = s.kind === 'clinic';
          const hours = it.hours?.length ? `<ul class="hours">${it.hours.map(h => `<li>${esc(daysLabel(h.days, lang))} ${esc(clock(h.opens, lang))}–${esc(clock(h.closes, lang))}</li>`).join('')}</ul>` : it.hoursText ? esc(t(it.hoursText, lang)) : '';
          const phone = it.phone || contact.phone;
          const svc = (it.services || []).length ? `<ul class="tags">${it.services.map(sv => `<li>${esc(t(sv, lang))}</li>`).join('')}</ul>` : '';
          const facts = [hours && [ui.hours, hours], phone && [ui.phone, `<a href="tel:${esc(phone.replace(/\s+/g, ''))}">${esc(phone)}</a>`], it.email && [ui.email, `<a href="mailto:${esc(it.email)}">${esc(it.email)}</a>`], svc && [ui.services, svc]].filter(Boolean);
          const lines = addressLines(placeAddress(a, lang), t, lang, { country: a.country });
          const links = mapLinks({ geo: validGeo(it.geo), query: [name, ...lines].join(', ') });
          const actions = `<div class="actions">${links.open ? `<a class="link" href="${esc(links.open)}" rel="noopener">${esc(ui.openMap)}<span class="sr"> (${esc(name)}, OpenStreetMap)</span></a>` : ''}${links.directions ? `<a class="link" href="${esc(links.directions)}" rel="noopener">${esc(ui.directions)}<span class="sr"> (${esc(name)}, Google Maps)</span></a>` : ''}${parentPage ? `<a class="link" href="${esc(rel(pagePath(parentPage, lang)))}">${esc(t(parentPage.navLabel || parentPage.title, lang))}</a>` : ''}</div>`;
          // the emergency line the site prints in its footer ("If this is an emergency, call 112."), at the top of the facts
          const em = clinic && spec.footer?.note ? `<div class="notice" role="note"><p><strong>${esc(t(spec.footer.note, lang))}</strong></p></div>` : '';
          const text = paragraphs(t(it.text, lang)).map(x => `<p class="muted">${esc(x)}</p>`).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}" data-${clinic ? 'clinic' : 'property'}-page="${esc(it.id)}"><div class="wrap loc"><div><div class="head"><h2 id="${hid}">${esc(ui.address)}</h2></div><address>${lines.map(esc).join('<br>')}</address>${text}${actions}</div><div>${em}${facts.length ? `<dl class="facts">${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>` : ''}</div></div></section>`;
        }
        case 'clinicFinder': {
          const services = new Map(), cities = new Map(), fid = `cf-${s.id}`;
          for (const c of s.items) {
            for (const sv of c.services || []) services.set(serviceKey(sv), t(sv, lang));
            cities.set(townKey(c.address), t(c.address.city, lang));
          }
          const sel = (id, label, all, map, attr) => `<div class="field"><label for="${fid}-${id}">${esc(label)}</label><select id="${fid}-${id}" ${attr}><option value="">${esc(all)}</option>${[...map].sort((x, y) => x[1].localeCompare(y[1], lang)).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join('')}</select></div>`;
          const filters = (services.size > 1 ? sel('svc', ui.byService, ui.allServices, services, 'data-filter-service') : '') + (cities.size > 1 ? sel('city', ui.byCity, ui.allCities, cities, 'data-filter-city') : '');
          // the filter only appears with JavaScript (it is a progressive enhancement); without it the full list shows
          // sort by distance from a ZIP/postal code: a bundled centroid table (server/media/zip-centroids.js), computed
          // in the page, never sent anywhere. JS only, like the filter; clinics carry their own coordinates.
          // round 17: no postal table, but the clinics have geo (Mexico City): the visitor picks a clinic area and the list
          // sorts by distance from it, computed in the page from the clinics' own coordinates. Round 18: finderPlan places
          // what it can; a clinic it cannot place is listed last, marked "distance unknown" (data-nodist)
          const plan = s.nearby ? finderPlan(s) : null;
          const tbl = plan?.on ? plan.tbl : null;
          const areas = !!plan?.areas;
          const placeable = c => !!plan?.sortable.has(c);
          const unit = (isObj(s.nearby) && s.nearby.unit) || tbl?.unit || (areas && s.items.every(c => ['US', 'GB'].includes(String(c.address?.country || '').toUpperCase())) ? 'mi' : 'km');
          const brandName0 = t(brand.name, lang);
          const areaName = c => { const nm = t(c.name, lang); return nm.startsWith(`${brandName0} `) && nm.length > brandName0.length + 1 ? nm.slice(brandName0.length + 1) : nm; };
          // keys by position (clinic ids differ only in case after the page script upper-cases the value)
          const areaKey = c => `A${s.items.indexOf(c)}`;
          const areaUi = pickLocale(AREA_UI, lang) || { areaSorted: ui.zipSorted, areaSame: ui.zipSorted };
          // round 20: every placeable clinic is in the picker (no cap); a long list is grouped by city (optgroup), so all
          // of them stay reachable from the keyboard and a screen reader announces the city
          // a clinic that cannot be placed (no geo, no clinic with geo in its city) is still listed: choosing it brings it
          // to the top of the list, marked "distance unknown" (data-only), instead of being left out of the picker
          const areaOptions = () => {
            const opts = s.items;
            const opt = c => (placeable(c) ? `<option value="${esc(areaKey(c))}">${esc(areaName(c))}</option>` : `<option value="U${s.items.indexOf(c)}" data-only="${esc(c.id)}">${esc(areaName(c))}</option>`);
            // round 22: grouped by region where the clinics name more than one (else, past 12 clinics, by town as before)
            const byRegion = new Set(opts.map(c => t(c.address?.region, lang)).filter(Boolean)).size > 1;
            if (opts.length <= 12 && !byRegion) return opts.map(opt).join('');
            const by = new Map();
            for (const c of opts) { const city = (byRegion ? t(c.address?.region, lang) : '') || t(c.address?.city, lang) || ''; if (!by.has(city)) by.set(city, []); by.get(city).push(c); }
            return [...by].sort((x, y) => x[0].localeCompare(y[0], lang)).map(([city, cs]) => `<optgroup label="${esc(city || ui.clinic)}">${cs.map(opt).join('')}</optgroup>`).join('');
          };
          const nearAreas = areas ? `<form class="finder-controls" data-finder-near data-area hidden role="search" aria-label="${esc(ui.zipSort)}" data-zips="${esc(JSON.stringify(Object.fromEntries(s.items.filter(placeable).map(c => [areaKey(c), plan.pos(c)]))))}" data-unit="${esc(unit)}" data-sorted="${esc(areaUi.areaSorted)}" data-same="${esc(areaUi.areaSame)}" data-unknown="${esc(ui.zipUnknown)}" data-away="${esc(ui.distanceAway)}" data-nodist="${esc(ui.distanceUnknown)}"><div class="field"><label for="${fid}-area">${esc(ui.clinic)}</label><select id="${fid}-area" name="area">${areaOptions()}</select></div><div class="field" style="justify-content:flex-end"><button class="btn" type="submit">${esc(ui.zipSort)}</button></div></form>` : '';
          // round 18 review: when the network spans countries, a visitor's code is read against the table country's full
          // format only (a Lima "15074" is not a five-digit Brazilian CEP prefix)
          const crossBorder = !!tbl?.national && s.items.some(c => { const k = String(c.address?.country || '').toUpperCase(); return k && k !== String(tbl.cc).toUpperCase(); });
          const visitorPattern = tbl?.national ? (crossBorder && tbl.full ? tbl.full : tbl.pattern) : '';
          const pos = c => (!placeable(c) ? null : plan.pos(c));
          // round 19: the other clinic countries' tables (finderPlan tbl.more), each read in its own format and range
          const regionIn = cc => { try { return new Intl.DisplayNames([lang], { type: 'region' }).of(String(cc).toUpperCase()) || String(cc).toUpperCase(); } catch { return String(cc).toUpperCase(); } };
          const moreTables = tbl?.more?.length ? tbl.more.map(m => ({ cc: m.cc, fit: m.pattern, name: regionIn(m.cc), ...(m.veh ? { veh: m.veh } : {}), ...(m.lo ? { lo: m.lo, hi: m.hi } : {}), ...(m.alpha ? { alpha: 1 } : {}), zips: m.zips })) : null;
          // round 19 review: the formats of clinic countries with no table (FR, ES, …), so a visitor code that fits two of the
          // network's countries is named as ambiguous instead of being read in one of them
          const tableCcs = new Set([tbl?.cc, ...(tbl?.more || []).map(m => m.cc)].filter(Boolean).map(x => String(x).toUpperCase()));
          const formats = tbl?.national ? [...new Set(s.items.map(c => String(c.address?.country || '').toUpperCase()).filter(k => k && !tableCcs.has(k) && POSTAL_FORMATS[k]))].map(k => ({ cc: k.toLowerCase(), fit: POSTAL_FORMATS[k][0], veh: POSTAL_FORMATS[k][1], name: regionIn(k) })) : [];
          const primary = String(spec.primaryCountry || '').toLowerCase();
          const primaryAttr = primary && tableCcs.has(primary.toUpperCase()) ? ` data-primary="${esc(primary)}" data-primary-msg="${esc(ui.zipPrimary)}" data-primary-other="${esc(ui.zipPrimaryOther)}"` : '';
          const nearExtra = tbl?.national ? `${primaryAttr} data-fit="${esc(tbl.pattern)}" data-name="${esc(regionIn(tbl.cc))}" data-ambiguous="${esc(ui.zipAmbiguous)}"${formats.length ? ` data-formats="${esc(JSON.stringify(formats))}"` : ''}${tbl.veh ? ` data-veh="${esc(tbl.veh)}"` : ''}${tbl.lo ? ` data-lo="${esc(tbl.lo)}" data-hi="${esc(tbl.hi)}"` : ''}${moreTables ? ` data-more="${esc(JSON.stringify(moreTables))}"` : ''}` : '';
          const near = tbl ? `<form class="finder-controls" data-finder-near hidden role="search" aria-label="${esc(ui.zipSort)}" data-zips="${esc(JSON.stringify(tbl.zips))}" data-unit="${esc(unit)}"${tbl.national ? ` data-cc="${esc(tbl.cc)}" data-pat="${esc(visitorPattern)}"${tbl.alpha ? ' data-alpha="1"' : ''}${nearExtra}` : ''} data-sorted="${esc(ui.zipSorted)}" data-same="${esc(ui.zipSameArea)}" data-unknown="${esc(ui.zipUnknown)}" data-away="${esc(ui.distanceAway)}" data-nodist="${esc(ui.distanceUnknown)}"><div class="field"><label for="${fid}-zip">${esc(ui.zipLabel)}</label><input id="${fid}-zip" name="zip" type="text" inputmode="${postcodeHasLetters(s.items, tbl, moreTables) ? 'text' : 'numeric'}" autocomplete="postal-code" maxlength="16" spellcheck="false"></div><div class="field" style="justify-content:flex-end"><button class="btn" type="submit">${esc(ui.zipSort)}</button></div></form>` : nearAreas;
          // round 22: a search box on every finder (R22: outside the US and Canada a visitor could not type "1012 AB" or a
          // town anywhere). It matches the clinics' towns (in every language of the site), regions, districts, names and
          // postcodes, with case, spaces, accents and native digits folded (digits.js searchNorm; the page script does the
          // same to what is typed). It is a plain form: without JavaScript it goes to the town index below the list
          // (anchors to every clinic); with JavaScript it lists the matching clinics, best first, and says how many in
          // the live region. A ?q= in the address runs the search when the page opens.
          const allText = v => (v == null ? [] : typeof v === 'string' ? [v] : isObj(v) ? ('text' in v ? [cellText(v)] : Object.values(v).map(cellText)) : []);
          // round 23: the clinic's other names (aliases: old names, common spellings) and the well-known names of its town
          // and district (city-names.js: ঢাকা for Dhaka, Chittagong for Chattogram) are searched too, never shown
          const searchKeys = c => { const own = [c.address?.city, c.address?.region, c.address?.district, c.address?.neighbourhood, c.address?.neighborhood, c.name].flatMap(allText); const towns = [c.address?.city, c.address?.district].flatMap(allText); return [...new Set([...own, ...(Array.isArray(c.aliases) ? c.aliases : []), ...knownTownNames(towns)].map(searchNorm).filter(Boolean))].join('|'); };
          const pcKey = c => searchNorm(c.address?.postalCode || '').replace(/ /g, '');
          const searchForm = `<form class="finder-controls" data-finder-search role="search" aria-label="${esc(ui.searchLabel)}" action="#${fid}-places" data-count="${esc(ui.finderCount)}" data-none="${esc(ui.searchNone)}"><div class="field"><label for="${fid}-q">${esc(ui.searchLabel)}</label><input id="${fid}-q" name="q" type="search" autocomplete="off" spellcheck="false" maxlength="60"></div><div class="field" style="justify-content:flex-end"><button class="btn" type="submit">${esc(ui.finderFilter)}</button></div></form>`;
          const controls = `${searchForm}${near}${filters ? `<form class="finder-controls" data-finder-controls hidden role="search" aria-label="${esc(ui.finderFilter)}" data-count="${esc(ui.finderCount)}" data-none="${esc(ui.finderNone)}">${filters}</form>` : ''}<p class="finder-status" data-finder-status role="status" aria-live="polite"></p>`;
          // the town index: towns (grouped by region where the clinics name one), each with a link to every clinic there
          const placesIndex = (() => {
            const byRegion = s.items.some(c => t(c.address?.region, lang));
            const regions = new Map();
            for (const c of s.items) {
              const rg = byRegion ? t(c.address?.region, lang) || '' : '', town = t(c.address?.city, lang) || '';
              if (!regions.has(rg)) regions.set(rg, new Map());
              const towns = regions.get(rg);
              if (!towns.has(town)) towns.set(town, []);
              towns.get(town).push(c);
            }
            const cmp = (x, y) => x[0].localeCompare(y[0], lang);
            const townList = towns => `<ul>${[...towns].sort(cmp).map(([town, cs]) => `<li><span class="finder-town">${esc(town || ui.clinic)}</span>: ${cs.map(c => `<a href="${esc(locPath('clinic', c.id, lang) ? rel(locPath('clinic', c.id, lang)) : `#clinic-${c.id}`)}">${esc(areaName(c))}${c.address?.postalCode && !areaName(c).includes(c.address.postalCode) ? ` (${esc(c.address.postalCode)})` : ''}</a>`).join(', ')}</li>`).join('')}</ul>`;
            const body = byRegion ? `<ul>${[...regions].sort(cmp).map(([rg, towns]) => `<li><span class="finder-region">${esc(rg || ui.clinic)}</span>${townList(towns)}</li>`).join('')}</ul>` : townList(regions.get(''));
            return `<nav class="finder-places" id="${fid}-places" aria-labelledby="${fid}-places-h"><h3 id="${fid}-places-h">${esc(ui.placesTitle)}</h3>${body}</nav>`;
          })();
          const items = s.items.map(c => {
            const a = c.address, name = t(c.name, lang);
            const hours = c.hours?.length ? `<ul class="hours">${c.hours.map(h => `<li>${esc(daysLabel(h.days, lang))} ${esc(clock(h.opens, lang))}–${esc(clock(h.closes, lang))}</li>`).join('')}</ul>` : c.hoursText ? esc(t(c.hoursText, lang)) : '';
            const svc = (c.services || []).length ? `<ul class="tags">${c.services.map(sv => `<li>${esc(t(sv, lang))}</li>`).join('')}</ul>` : '';
            const facts = [hours && [ui.hours, hours], c.phone && [ui.phone, `<a href="tel:${esc(c.phone.replace(/\s+/g, ''))}">${esc(c.phone)}</a>`], svc && [ui.services, svc]].filter(Boolean);
            const dir = c.geo ? `https://www.google.com/maps/dir/?api=1&destination=${c.geo.lat},${c.geo.lng}` : null;
            const img = c.image ? imgTag(c.image, lang, { sizes: '(min-width: 72rem) 24rem, (min-width: 44rem) 50vw, 100vw' }).html(rel) : '';
            const ll = tbl || areas ? pos(c) : null;
            return `<li class="clinic" id="clinic-${esc(c.id)}" data-clinic${tbl?.national ? ` data-cc="${esc(String(a.country || '').toLowerCase())}"` : ''} data-city="${esc(townKey(a))}" data-services="${esc((c.services || []).map(serviceKey).join(' '))}"${ll ? ` data-lat="${ll[0]}" data-lng="${ll[1]}"` : ''}${ll && a.postalCode ? ` data-postal="${esc(postalKey(a.postalCode))}"` : ''} data-q="${esc(searchKeys(c))}"${pcKey(c) ? ` data-pc="${esc(pcKey(c))}"` : ''}>${img}<div class="clinic__body"><h3>${locPath('clinic', c.id, lang) ? `<a href="${esc(rel(locPath('clinic', c.id, lang)))}">${esc(name)}</a>` : esc(name)}</h3>${tbl || areas ? '<span class="dist" data-dist></span>' : ''}<address>${addressLines(a, t, lang, { withCountry: false, country: a.country || 'US' }).map(esc).join('<br>')}</address>${facts.length ? `<dl class="facts">${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>` : ''}${paragraphs(t(c.text, lang)).map(x => `<p class="muted">${esc(x)}</p>`).join('')}<div class="actions">${dir ? `<a class="link" href="${esc(dir)}" rel="noopener">${esc(ui.directions)}<span class="sr"> (${esc(name)}, Google Maps)</span></a>` : ''}${ctaFor(c.cta, 'clinic', c.id, name)}</div></div></li>`;
          }).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<div class="finder" data-finder>${controls}<ul class="clinics">${items}</ul>${placesIndex}</div></div></section>`;
        }
        case 'providers': {
          const items = s.items.map(v => {
            const name = t(v.name, lang);
            const cl = [].concat(v.clinic || [], v.clinics || []).map(id => allClinics.find(c => c.id === id)).filter(Boolean);
            const facts = [
              v.specialties?.length && [ui.specialties, esc(v.specialties.map(x => t(x, lang)).join(', '))],
              v.languages?.length && [ui.languages, esc(v.languages.map(l => langName(l, lang)).join(', '))],
              cl.length && [ui.clinic, cl.map(c => clinicPage ? `<a href="${esc(rel(pagePath(clinicPage, lang)))}#clinic-${esc(c.id)}">${esc(t(c.name, lang))}</a>` : esc(t(c.name, lang))).join(', ')],
            ].filter(Boolean);
            const img = v.image ? imgTag(v.image, lang, { sizes: '(min-width: 44rem) 12rem, 40vw', cls: 'provider__photo' }).html(rel) : '';
            return `<li class="provider" id="provider-${esc(v.id)}">${img}<div><h3>${esc(name)}${v.credentials ? `<span class="cred">, ${esc(t(v.credentials, lang))}</span>` : ''}</h3>${facts.length ? `<dl class="facts">${facts.map(([k, x]) => `<div><dt>${esc(k)}</dt><dd>${x}</dd></div>`).join('')}</dl>` : ''}${paragraphs(t(v.bio || v.text, lang)).map(x => `<p class="muted">${esc(x)}</p>`).join('')}${v.acceptingNewPatients === true ? `<p class="badge">${esc(ui.acceptingNew)}</p>` : ''}${ctaFor(v.cta, 'provider', v.id, name)}</div></li>`;
          }).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<ul class="providers">${items}</ul></div></section>`;
        }
        case 'requestForm': {
          const fid = `rq-${s.id}`, P = s.params || {};
          const fields = fieldList(s);
          const names = new Set(fields.map(f => f.name));
          // someone must be able to reply: phone is required when present, else email (a spec may override per field)
          const isReq = f => f.required ?? (f.name === 'name' || f.name === 'phone' || (f.name === 'email' && !names.has('phone')));
          const control = f => {
            const def = REQUEST_FIELDS[f.name], id = `${fid}-${f.name}`, nm = esc(P[f.name] || f.name), req = isReq(f) ? ' required' : '';
            const label = `${ui[def.label]}${!isReq(f) && !def.medical && !['select', 'clinic', 'provider'].includes(def.kind) ? ` ${ui.optional}` : ''}`;
            const hintId = def.kind === 'date' ? `${id}-hint` : def.hint ? `${id}-hint` : null;
            const hint = hintId ? `<p class="hint" id="${hintId}">${esc(def.kind === 'date' ? ui.dateHint : ui[def.hint])}</p>` : '';
            // round 19: the page script writes this field's error here, in the page language, and ties it to the control
            // with aria-describedby (R19: an empty submit only showed the browser's own bubble, in the browser's language)
            const errSlot = `<span class="field-err" id="${id}-err" data-field-err hidden></span>`;
            const desc = hintId ? ` aria-describedby="${hintId}"` : '';
            const opts = list => list.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
            let input;
            // round 19: a telephone number is digits in any script plus spaces and + ( ) - . / (R19: "abc" was accepted)
            if (['text', 'email', 'tel'].includes(def.kind)) input = `<input id="${id}" name="${nm}" type="${def.kind}" autocomplete="${def.autocomplete}" maxlength="${def.maxlength}"${def.kind === 'tel' ? ` pattern="${esc(TEL_PATTERN)}"` : ''}${req}${desc}>`;
            else if (def.kind === 'date') input = `<input id="${id}" name="${nm}" type="date" data-min-today${req}${desc}>`;
            else if (def.kind === 'select') input = `<select id="${id}" name="${nm}"${req}>${opts(def.options.map(([v, k]) => [v, ui[k]]))}</select>`;
            // round 23: on a clinic's own page the form asks for that clinic only (chosen, not a list of 160)
            else if (def.kind === 'clinic' && s.preset?.clinic) { const c = allClinics.find(x => x.id === s.preset.clinic); input = `<select id="${id}" name="${nm}" data-prefill="clinic"${req}><option value="${esc(c.id)}" selected>${esc(t(c.name, lang))}</option></select>`; }
            else if (def.kind === 'clinic') input = `<select id="${id}" name="${nm}" data-prefill="clinic"${req}><option value="">${esc(ui.anyClinic)}</option>${opts(allClinics.map(c => [c.id, t(c.name, lang)]))}</select>`;
            else if (def.kind === 'provider') input = `<select id="${id}" name="${nm}" data-prefill="provider"${req}><option value="">${esc(ui.anyProvider)}</option>${opts(allProviders.map(v => [v.id, t(v.name, lang)]))}</select>`;
            else input = `<textarea id="${id}" name="${nm}" rows="4" maxlength="${def.maxlength}"${req}${desc}></textarea>`;
            return `<div class="field${def.kind === 'textarea' ? ' field--wide' : ''}"><label for="${id}">${esc(label)}</label>${input}${hint}${errSlot}</div>`;
          };
          const group = (g, legend) => { const fs = fields.filter(f => REQUEST_FIELDS[f.name].group === g); return fs.length ? `<fieldset><legend>${esc(legend)}</legend>${fs.map(control).join('')}</fieldset>` : ''; };
          const privacyHref = s.privacy ? ctaHref({ booking: false, ...s.privacy }, lang, rel) : null;
          const notice = `<div class="notice" id="${fid}-notice"><h3>${esc(t(s.noticeTitle, lang) || ui.noticeTitle)}</h3>${paragraphs(t(s.notice, lang)).map(x => `<p>${esc(x)}</p>`).join('')}${privacyHref ? `<p><a class="link" href="${esc(privacyHref)}">${esc(t(s.privacy.label, lang) || ui.privacy)}</a></p>` : ''}</div>`;
          const consent = s.consent ? `<div class="check"><input id="${fid}-consent" name="${esc(P.consent || 'consent')}" type="checkbox" value="yes" required><label for="${fid}-consent">${esc(t(s.consent, lang))}</label></div><span class="field-err" id="${fid}-consent-err" data-field-err hidden></span>` : '';
          // round 19: the error summary at the top of the form (role=alert; the page script fills it, moves focus to it
          // and links each entry to its field). Without JavaScript the browser's own validation runs instead.
          const errBox = `<div class="err-summary" data-err-box role="alert" tabindex="-1" hidden><h3>${esc(ui.errSummary)}</h3><ul></ul></div>`;
          const errAttrs = ` data-err-field="${esc(ui.errFieldRequired)}" data-err-email="${esc(emailHint(ui.errEmail))}" data-err-phone="${esc(ui.errPhone)}" data-err-consent="${esc(ui.errConsent)}" data-err-date="${esc(ui.errDateMin)}"`;
          const hidden = Object.entries(s.hidden || {}).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('') + `<input type="hidden" name="${esc(P.lang || 'lang')}" value="${esc(lang)}">`;
          // bot friction, client side only (see formSecurity): a honeypot people never see or reach, and the time the
          // form was open in ms (site.js fills it and holds a submit made faster than data-min-ms until that much time has
          // passed). The receiver must still drop filled honeypots, distrust form_ms and rate-limit by address.
          const trap = `<div class="hp" aria-hidden="true"><label for="${fid}-hp">Website</label><input id="${fid}-hp" name="${esc(P.honeypot || 'website')}" type="text" tabindex="-1" autocomplete="off" data-hp></div><input type="hidden" name="${esc(P.elapsed || 'form_ms')}" value="" data-elapsed>`;
          const contactDl = `<dl class="stats" style="border:0;padding:0;margin-top:2rem">${contact.phone ? `<div><dt>${esc(ui.phone)}</dt><dd style="font-size:1.3rem"><a href="tel:${esc(contact.phone.replace(/\s+/g, ''))}">${esc(contact.phone)}</a></dd></div>` : ''}${contact.email ? `<div><dt>${esc(ui.email)}</dt><dd style="font-size:1.3rem"><a href="mailto:${esc(contact.email)}">${esc(contact.email)}</a></dd></div>` : ''}</dl>`;
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap booking"><div>${headBlock()}${contactDl}</div>
<form class="bform" data-request data-min-ms="${formMinMs(s)}" action="${esc(s.action)}" method="post" accept-charset="utf-8" aria-labelledby="${hid}"${errAttrs}>
${errBox}${group('you', ui.yourDetails)}${group('visit', ui.yourVisit)}${notice}${consent}${hidden}${trap}
<button class="btn" type="submit" aria-describedby="${fid}-notice">${esc(t(s.submitLabel, lang) || ui.submitRequest)}</button><p class="note">${esc(t(s.note, lang) || ui.requestNote)}</p></form></div></section>`;
        }
        case 'teaser': {
          // a home-page summary of another page's items (rooms, properties, clinics, providers), read from the spec so
          // there is one source of truth: an edit or a confirmed sample shows here too. Sample prices/hours carry the
          // preview badge next to the value itself (and the section's sample note), never a silent invented number.
          const list = teaserItems(s).slice(0, s.limit || 3);
          if (!list.length) return '';
          const isSample = (it, f) => it.placeholder === true || (Array.isArray(it.placeholder) && (it.placeholder.includes(f) || it.placeholder.includes('*')));
          const badge = (it, f) => isSample(it, f) ? ` <b class="sample-badge">${esc(sampleUi(lang).badge)}</b>` : '';
          const target = it => {
            const pg = s.of === 'rooms' ? spec.pages.find(pg => pg.sections.some(x => x.type === 'cards' && x.schema === 'rooms')) : s.of === 'clinics' ? clinicPage : s.of === 'providers' ? spec.pages.find(pg => pg.sections.some(x => x.type === 'providers')) : spec.pages.find(pg => pg.sections.some(x => x.type === 'properties'));
            return pg ? rel(pagePath(pg, lang)) + (it.id && s.of !== 'rooms' ? `#${s.of === 'clinics' ? 'clinic' : s.of === 'providers' ? 'provider' : 'property'}-${encodeURIComponent(it.id)}` : '') : null;
          };
          const head = (it, name) => (target(it) ? `<a href="${esc(target(it))}">${esc(name)}</a>` : esc(name));
          const pic = (it, cls = '') => it.image ? imgTag(it.image, lang, { sizes: s.of === 'providers' ? '6rem' : '(min-width: 72rem) 24rem, (min-width: 44rem) 50vw, 100vw', cls }).html(rel) : '';
          let items;
          if (s.of === 'providers') items = list.map(v => `<li class="tperson">${pic(v, 'tperson__img')}<div><h3>${head(v, t(v.name, lang))}${v.credentials ? `<span class="cred">, ${esc(t(v.credentials, lang))}</span>` : ''}</h3>${v.specialties?.length ? `<p class="muted">${esc(v.specialties.map(x => t(x, lang)).join(', '))}</p>` : ''}</div></li>`).join('');
          else if (s.of === 'clinics') items = list.map(c => {
            const hours = c.hours?.length ? `<ul class="hours">${c.hours.map(h => `<li>${esc(daysLabel(h.days, lang))} ${esc(clock(h.opens, lang))}–${esc(clock(h.closes, lang))}</li>`).join('')}</ul>` : '';
            return `<li class="card">${pic(c)}<h3>${head(c, t(c.name, lang))}</h3><p class="muted">${esc(addressLines(c.address || {}, t, lang, { withCountry: false, country: c.address?.country || 'US' }).join(', '))}</p>${hours ? `<p class="tlabel">${esc(ui.hours)}${badge(c, 'hours')}</p>${hours}` : ''}</li>`;
          }).join('');
          else items = list.map(it => {
            const name = t(it.title || it.name, lang);
            const where = s.of === 'rooms' ? (it.meta || []).map(m => t(m, lang)).join(', ') : [t(it.address?.city, lang), t(it.address?.countryName || it.address?.country, lang)].filter(Boolean).join(', ');
            const price = it.price ? `<p class="price"><small>${esc(ui.from)}</small> ${esc(new Intl.NumberFormat(lang, { style: 'currency', currency: it.price.currency || 'EUR', maximumFractionDigits: 0 }).format(it.price.from))}${it.price.per === 'none' ? '' : ` <small>${esc(ui.perNight)}</small>`}${badge(it, 'price')}</p>` : '';
            return `<li class="card">${pic(it)}<h3>${head(it, name)}</h3>${where ? `<ul class="meta"><li>${esc(where)}</li></ul>` : ''}${price}</li>`;
          }).join('');
          const cls = s.of === 'providers' ? 'tpeople' : 'cards';
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<ul class="${cls}">${items}</ul>${s.cta ? `<p style="margin-top:2.5rem">${ctaLink(s.cta, 'btn')}</p>` : ''}</div></section>`;
        }
        case 'cta':
          return `<section class="sec${tone || ' sec--dark on-dark'}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap cta-band" data-reveal>${s.eyebrow ? `<p class="eyebrow">${esc(t(s.eyebrow, lang))}</p>` : ''}<h2 id="${hid}">${esc(t(s.title, lang))}</h2>${s.text ? `<p class="lede">${esc(t(s.text, lang))}</p>` : ''}${s.cta ? ctaLink(s.cta, (s.tone || 'dark') === 'dark' ? 'btn btn--light' : 'btn') : ''}</div></section>`;
        default: return '';
      }
    };
    // a section holding placeholder facts carries a visible note at the end of its content column
    // a teaser shows other sections' facts: its note lists the sample values it actually shows (rates, hours)
    const SHOWN = { rooms: ['price'], clinics: ['hours'], properties: [], providers: [] };
    const shownSample = (it, of) => { const f = it.placeholder === true ? ['*'] : Array.isArray(it.placeholder) ? it.placeholder : []; return SHOWN[of].filter(x => f.includes(x) || f.includes('*')); };
    const noteSource = s => (s.type !== 'teaser' ? s : { items: teaserItems(s).slice(0, s.limit || 3).map(it => ({ title: it.title || it.name, placeholder: shownSample(it, s.of) })).filter(x => x.placeholder.length) });
    const withSample = (s, i) => { const html = sectionHtml(s, i), note = sampleNote(noteSource(s), lang); if (!note) return html; const k = html.lastIndexOf('</div></section>'); return k < 0 ? html : html.slice(0, k) + note + html.slice(k); };
    const untr = ctx.plainUntranslated ? [] : untranslatedOn(p, lang), su = sampleUi(lang);
    const banner = [
      ...(untr.length ? [su.page.replace('{n}', untr.length).replace('{from}', langLabel(untr[0] || spec.defaultLocale, lang)).replace('{lang}', langLabel(lang, lang))] : []),
      ...(uiUntranslated.has(lang) ? [su.chrome.replace('{lang}', langLabel(lang, lang))] : []),
      ...(p.placeholder ? [su.note.replace('{list}', placeholderList({ placeholder: p.placeholder, title: p.title }).flatMap(x => x.fields.map(f => FIELD_LABEL[f] || f)).join(', '))] : []),
    ];
    const bannerHtml = banner.length ? `<div class="wrap preview-banner" role="note">${banner.map(b => `<p class="sample-note"><b class="sample-badge">${esc(su.badge)}</b> ${esc(b)}</p>`).join('')}</div>` : '';
    const main = `<main id="main" tabindex="-1">${bannerHtml}${p.sections.map(withSample).join('\n')}</main>`;

    // ---- footer
    const a = contact.address || {};
    const footer = `<footer class="site-footer"><div class="wrap"><div class="fgrid">
<div><a class="brand" href="${esc(rel(pagePath(spec.pages[0], lang)))}"><b>${esc(brandName)}</b>${brand.subline ? `<span>${esc(t(brand.subline, lang))}</span>` : ''}</a>${brand.tagline ? `<p style="margin-top:1.5rem;color:var(--muted-dark)">${esc(t(brand.tagline, lang))}</p>` : ''}</div>
${addressLines(a, t, lang).length ? `<div><h2>${esc(ui.address)}</h2><address>${addressLines(a, t, lang).map(esc).join('<br>')}</address></div>` : ''}
${contact.phone || contact.email ? `<div><h2>${esc(ui.contact)}</h2><ul>${contact.phone ? `<li><a href="tel:${esc(contact.phone.replace(/\s+/g, ''))}">${esc(contact.phone)}</a></li>` : ''}${contact.email ? `<li><a href="mailto:${esc(contact.email)}">${esc(contact.email)}</a></li>` : ''}</ul></div>` : ''}
<nav aria-label="${esc(ui.footerNav)}"><h2>${esc(t(spec.footer?.exploreLabel, lang) || brandName)}</h2><ul>${navPages.map(x => `<li><a href="${esc(rel(pagePath(x, lang)))}">${esc(t(x.navLabel || x.title, lang))}</a></li>`).join('')}</ul></nav>
${(spec.social || []).length ? `<div><h2>${esc(ui.follow)}</h2><ul>${spec.social.map(s => `<li><a href="${esc(s.url)}" rel="noopener">${esc(s.label)}</a></li>`).join('')}</ul></div>` : ''}
</div><div class="fine"><p>© ${new Date().getFullYear()} ${esc(t(spec.footer?.legalName || brand.name, lang))}. ${esc(ui.rights)}</p>${spec.footer?.note ? `<p>${esc(t(spec.footer.note, lang))}</p>` : ''}</div></div></footer>`;

    return langParts(`<!doctype html>
<html lang="${loc.tag || lang}" dir="${loc.dir}"${p.derived ? ` data-location="${p.derived}"` : ''}>
<head>
${head.join('\n')}
</head>
<body>
${header}
${main}
${footer}
<script src="${rel('assets/site.js')}" defer></script>
</body>
</html>
`);
  };

  for (const e of pages) e.html = renderPage(e);
  for (const e of locEntries) e.html = renderPage(e);
  const root = { ...rootOf, path: '', depth: 0, html: renderPage(rootOf, { isRoot: true }) };

  // ---- 404 (served at any depth by hosts, so links are root-absolute under basePath)
  const base = (spec.basePath || '/').replace(/\/?$/, '/');
  const nf = shownLocales.map(l => ({ l, ui: L(l.code) }));
  const notFound = `<!doctype html>
<html lang="${langTag(effectiveDefault)}" dir="${spec.locales.find(l => l.code === effectiveDefault)?.dir || 'ltr'}">
<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${esc(ctx.csp)}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(nf[0].ui.notFound)} — ${esc(t(brand.name, spec.defaultLocale))}</title><meta name="robots" content="noindex"><meta name="description" content="${esc(nf[0].ui.notFoundText)}"><style>${ctx.css}</style></head>
<body><main id="main" class="sec"><div class="wrap"><p class="eyebrow">404</p><h1 style="margin-bottom:2rem">${esc(nf[0].ui.notFound)}</h1>${nf.map(({ l, ui }) => `<div lang="${l.tag || l.code}" dir="${l.dir}" style="margin-bottom:2rem"><p class="lede">${esc(ui.notFoundText)}</p><a class="link" href="${esc(base)}${l.code}/">${esc(ui.backHome)}</a></div>`).join('')}</div></main></body></html>
`;

  // ---- sitemap with hreflang alternates
  const today = new Date().toISOString().slice(0, 10);
  const urls = [];
  for (const p of [...spec.pages, ...locPages]) for (const l of shownLocales) urls.push(`<url><loc>${esc(abs(pagePath(p, l.code)))}</loc><lastmod>${today}</lastmod>${shownLocales.map(o => `<xhtml:link rel="alternate" hreflang="${o.tag || o.code}" href="${esc(abs(pagePath(p, o.code)))}"/>`).join('')}<xhtml:link rel="alternate" hreflang="x-default" href="${esc(abs(pagePath(p, effectiveDefault)))}"/></url>`);
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`;
  const robots = spec.noindex ? `User-agent: *\nDisallow: /\n` : `User-agent: *\nAllow: /\n\nSitemap: ${spec.baseUrl}/sitemap.xml\n`;

  // round 20 review: the old English slug of a native-script page answers with a redirect (a page for static hosts, and a
  // _redirects line for hosts that read one); never listed in the sitemap
  const aliases = [];
  const taken = new Set(pages.map(e => e.path));
  for (const l of spec.locales) {
    if (!nativeSlug(l.code)) continue;
    for (const p of spec.pages) {
      const old = OLD_SLUGS[p.id];
      if (!old || p.home) continue;
      const to = pagePath(p, l.code), from = `${l.code}/${old}/`;
      if (from === to || taken.has(from)) continue;
      taken.add(from);
      const title = t(p.title, l.code), dir = RTL.has(l.code.split('-')[0]) ? 'rtl' : 'ltr';
      const href = `../${encPath(pageSlug(p, l.code))}/`;
      aliases.push({ path: from, to, html: `<!doctype html>
<html lang="${esc(l.tag || l.code)}" dir="${dir}" data-alias><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><meta name="robots" content="noindex"><link rel="canonical" href="${esc(abs(to))}"><meta http-equiv="refresh" content="0; url=${esc(href)}"></head><body><main><h1><a href="${esc(href)}">${esc(title)}</a></h1></main></body></html>
` });
    }
  }
  const redirects = aliases.map(a => `/${encPath(a.path)} /${encPath(a.to)} 301`).join('\n');
  return { pages, locationPages: locEntries, root, notFound, sitemap, robots, pagePath, aliases, redirects };
}

function faviconSvg(name, palette) {
  const letter = esc((String(name || 'A').trim()[0] || 'A').toUpperCase());   // upper-case BEFORE escaping: '&lt;' → '&LT;' is not XML
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${palette.dark}"/><text x="32" y="44" text-anchor="middle" font-family="Georgia,serif" font-size="38" fill="${palette.accentOnDark}">${letter}</text></svg>`;
}

// ── link check (no missing pages, files or anchors) ─────────────────────────────────────────────────────────────────
export function listHtml(dir) {
  const out = [];
  const walk = d => { for (const e of readdirSync(d, { withFileTypes: true })) { const f = join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name.endsWith('.html')) out.push(f); } };
  walk(dir);
  return out.sort();
}
export function checkLinks(outDir, { baseUrl } = {}) {
  const problems = [];
  const idCache = new Map();
  const idsOf = file => { if (!idCache.has(file)) idCache.set(file, new Set([...readFileSync(file, 'utf8').matchAll(/\sid="([^"]+)"/g)].map(m => m[1]))); return idCache.get(file); };
  const resolveFile = (fromFile, ref) => {
    let target = resolve(dirname(fromFile), decodeURIComponent(ref));
    if (ref.endsWith('/') || ref === '' || ref === '.' || ref === './') target = join(target, 'index.html');
    else if (existsSync(target) && statSync(target).isDirectory()) target = join(target, 'index.html');
    return target;
  };
  for (const file of listHtml(outDir)) {
    if (basename(file) === '404.html') continue;
    const html = readFileSync(file, 'utf8');
    const refs = [];
    for (const m of html.matchAll(/\s(href|src|action)="([^"]*)"/g)) refs.push(m[2].replace(/&amp;/g, '&'));
    for (const m of html.matchAll(/\s(?:srcset|imagesrcset)="([^"]*)"/g)) for (const part of m[1].split(',')) refs.push(part.trim().split(/\s+/)[0]);
    const relName = relative(outDir, file).split(sep).join('/');
    for (let ref of refs) {
      if (!ref) { problems.push(`${relName}: empty link`); continue; }
      let fromFile = file;
      if (baseUrl && ref.startsWith(baseUrl + '/')) { ref = ref.slice(baseUrl.length + 1) || './'; fromFile = join(outDir, 'index.html'); }   // absolute site URL → resolve from the root
      if (/^(https?:|mailto:|tel:|data:)/.test(ref)) continue;
      const [path, frag] = ref.split('#');
      const target = path ? resolveFile(fromFile, path.split('?')[0]) : file;
      if (!target.startsWith(resolve(outDir))) { problems.push(`${relName}: link leaves the site: ${ref}`); continue; }
      if (!existsSync(target)) { problems.push(`${relName}: missing target ${ref}`); continue; }
      if (frag && target.endsWith('.html') && !idsOf(target).has(frag)) problems.push(`${relName}: missing anchor ${ref} (no element with id "${frag}")`);
    }
  }
  return problems;
}

// ── build ───────────────────────────────────────────────────────────────────────────────────────────────────────────
// options: outDir (required), baseDir (where relative image paths resolve), allowPath(file) (throws to refuse a
// path), clean (default true: empty outDir first), contrast: 'enforce' (default) | 'strict'
/**
 * What stops a site from being published (as opposed to previewed): placeholder facts nobody has edited or confirmed,
 * strings still shown in another language, and interface text copied from English. Each problem names its fix.
 */
// ── claims only from the brief (round 8) ─────────────────────────────────────────────────────────────────────────
// The R8 audit found "Restaurante, spa y…" on a hotel whose brief had neither, and "Family medicine, pediatrics and more"
// on a dermatology group. A spec made by briefToSpec carries claims.allowed: the claim keys its brief's own text makes
// (spa, restaurant, pool, gym, wifi, safari, svc:<clinic service>) plus those the kind of business implies (a
// restaurant serves meals, a spa has baths). Every other string in the spec that makes a claim must sit in a field
// marked placeholder (a sample that blocks publishing until a person confirms it), else claimProblems names it: the
// quality gate fails and publishing is refused. Image alt text describes the placeholder picture, not the business,
// and is not read. A hand-written spec (no claims block) is its own source and is not checked.
export const CLAIMS = {
  spa: /\b(spa|spas|sauna|saunas|hammam|wellness|thermal|thermes?|termas?|terme|onsen|hot[- ]springs?|massages?|bains|banos|baths)\b|温泉/u,
  restaurant: /\b(restaurants?|restaurante|ristorante|dining|dinners?|lunch|kaiseki|diner|dejeuner|cena|comidas?|abendessen|bistro|brasserie|room service)\b/u,
  pool: /\b(pools?|swimming|piscines?|piscinas?|schwimmbad|zwembad|swembad|basseng)\b/u,
  gym: /\b(gym|gyms|fitness|gimnasio|salle de sport|palestra)\b/u,
  wifi: /\b(wi-?fi|internet)\b/u,
  safari: /\b(safaris?|game drives?|wildlife|animals?|animaux|animales|bush|brousse|ranger)\b/u,
  'svc:family': /\b(family medicine|family doctors?|general practice|medecine generale|medicina familiar|medicina de familia|primary care|hausarzt\w*|allgemeinmedizin)\b/u,
  'svc:pediatrics': /\b(pa?ediatrics?|pa?ediatricians?|pediatrie|pediatres?|pediatria|kinderarzt\w*|kinderheilkunde)\b/u,
  'svc:dental': /\b(dental|dentistry|dentists?|dentaire|odontologia|zahnarzt\w*|zahnmedizin)\b/u,
  'svc:dermatology': /\b(dermatolog\w*)\b/u,
  'svc:womens': /\b(women'?s health|sante des femmes|salud de la mujer|gyn(a)?ecolog\w*)\b/u,
  'svc:behavioral': /\b(behavioral health|mental health|sante mentale|salud mental|psychiatr\w*|therapy)\b/u,
  'svc:lab': /\b(lab tests?|laboratory|analyses|analisis clinicos)\b/u,
  'svc:vaccines': /\b(vaccinations?|vaccines?|vacunas?)\b/u,
};
const CLAIM_SKIP = new Set(['aliases', 'reviewNote', 'englishForNow', 'mapArt', 'icon', 'confirmed', 'generated', 'mobile', 'ui', 'palette', 'fonts', 'copy', 'security', 'params', 'hidden', 'geo', 'claims', 'image', 'photo', 'alt', 'art', 'src', 'href', 'url', 'engineUrl', 'action', 'id', 'bookingCode', 'schemaSpecialties', 'schemaType', 'og', 'baseUrl', 'from', 'locales', 'defaultLocale', 'contact', 'translations', 'uiNeedsTranslation', 'uiNeedsReview', 'strictTranslations', 'fields', 'privacy', 'social', 'emergency', 'machineTranslationLater']);
const foldClaim = t => String(t).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’]/g, "'");
/** The claim keys a piece of text makes. */
export function claimsIn(text) {
  const n = foldClaim(text), out = [];
  for (const [k, re] of Object.entries(CLAIMS)) { const m = n.match(re); if (m) out.push({ key: k, word: m[0] }); }
  return out;
}
/** Claims in the spec that neither its brief made nor a placeholder flag covers: ["path: …"]. [] without spec.claims. */
export function claimProblems(spec) {
  if (!isObj(spec?.claims) || !Array.isArray(spec.claims.allowed)) return [];
  const allowed = new Set(spec.claims.allowed), out = [], seen = new Set();
  const walk = (node, path) => {
    if (typeof node === 'string') {
      for (const { key, word } of claimsIn(node)) if (!allowed.has(key) && !seen.has(`${path}|${key}`)) { seen.add(`${path}|${key}`); out.push(`${path}: says "${word}" (${key.replace('svc:', 'service: ')}), which the brief does not. Fix: remove it, mark the field placeholder (a sample a person must confirm), or add it to the brief`); }
      return;
    }
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (!isObj(node)) return;
    // a marked sample (placeholder) or a sample a person confirmed in the CMS (confirmed) is not refused here
    if (node.placeholder === true || node.confirmed === true) return;
    const ph = new Set([...(Array.isArray(node.placeholder) ? node.placeholder : []), ...(Array.isArray(node.confirmed) ? node.confirmed : [])]);
    for (const [k, v] of Object.entries(node)) if (k !== 'placeholder' && !CLAIM_SKIP.has(k) && !ph.has(k)) walk(v, path ? `${path}.${k}` : k);
  };
  walk(spec, '');
  return out;
}

/** Round 18 review: the emergency number check on the spec as it is now (see publishProblems). */
export function emergencyCheckOf(spec) {
  const em = spec?.emergency;
  if (!em || !em.given) return null;
  const clinics = (spec.pages || []).flatMap(p => (p.sections || []).filter(s => s.type === 'clinicFinder').flatMap(s => s.items || []));
  const seen = new Set();
  const countries = clinics.filter(c => (seen.has(c.id) ? false : seen.add(c.id))).map(c => {
    const st = (em.clinics || []).find(x => x.id === c.id);
    return st && st.as === c.address?.country ? st.raw : c.address?.country;
  });
  return checkEmergencyNumber(em.given, countries.length ? countries : [spec.contact?.address?.country], { override: em.override === true });
}
/**
 * Round 21: the locales the owner chose to publish in English for now (Site CMS "Publish in English for now", recorded
 * with who and when in spec.englishForNow = { <code>: { by, at } }). Their untranslated text does not block publishing.
 */
export function englishForNowOf(spec) {
  const e = spec?.englishForNow;
  return new Set((isObj(e) ? Object.keys(e) : Array.isArray(e) ? e : []).map(x => String(x).toLowerCase()));
}
/**
 * Round 21: the English-for-now locales that still have English text in them (untranslated strings or an English
 * interface). Their pages are built, but no other page links to them: the language switcher, hreflang, the sitemap and
 * the site root leave them out until they are translated. Never every locale.
 */
export function hiddenLocalesOf(spec) {
  const now = englishForNowOf(spec);
  if (!now.size) return new Set();
  const codes = (spec.locales || []).map(l => String(typeof l === 'string' ? l : l.code).toLowerCase());
  const open = new Set(Array.isArray(spec.uiNeedsTranslation) ? spec.uiNeedsTranslation.map(x => String(x).toLowerCase()) : []);
  eachLocalised(spec, new Set(codes), v => { for (const c of codes) if (now.has(c) && isUntranslated(v[c])) open.add(c); });
  const hidden = new Set(codes.filter(c => now.has(c) && open.has(c)));
  return hidden.size >= codes.length ? new Set() : hidden;
}
export function publishProblems(spec, loc) { return publishIssues(spec, loc).map(x => x.detail); }
/**
 * Round 20: the same problems for the site owner. Each is { message, detail }: message is the plain sentence the Site CMS
 * shows (no file names, no spec paths, no brief fields, no code flags: R20 found "add lines to server/media/site-starter-
 * i18n-*.js" and "add spec.ui.he" inside the CMS); detail is the developer line publishProblems returns.
 */
export function ownerProblems(spec, loc) { return publishIssues(spec, loc); }
const langNameEn = code => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch { return code; } };
const regionEn = c => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(c) || c; } catch { return c; } };
const listEn = (xs, type = 'conjunction') => { try { return new Intl.ListFormat('en', { type }).format(xs); } catch { return xs.join(', '); } };
const quoteList = (xs, n = 4) => `${xs.slice(0, n).map(x => `"${x}"`).join(', ')}${xs.length > n ? ` and ${xs.length - n} more` : ''}`;
function publishIssues(spec, loc = localeProblems({ ...spec, locales: (spec.locales?.length ? spec.locales : ['en']).map(l => (typeof l === 'string' ? { code: l.toLowerCase() } : { ...l, code: String(l.code).toLowerCase() })) })) {
  const out = [];
  // round 21: each problem says what kind it is (kind, plus the locale, field, key or path it is about), so the Site CMS
  // can put a button beside it that opens the control which fixes it (R21: three refusals pointed at no control at all)
  const add = (detail, message, extra = {}) => out.push({ message, detail, ...extra });
  const englishNow = englishForNowOf(spec);
  // round 19: the same sample field on many items of one list (R19: opening hours on each of 60 clinics gave 66
  // near-identical lines) is one line per field, naming every item; the Review list confirms them together
  const { groups, single } = groupPlaceholders(placeholderList(spec));
  const fieldWords = fs => listEn(fs.map(f => (FIELD_LABEL[f] || f).replace(/ \(.*\)$/, '')));
  // round 21 (R21: "the all details is a sample"): "all details" reads "all the details are samples"
  const allWords = fs => (fs.length === 1 && fs[0] === '*');
  for (const x of single) add(`${x.path}${x.label ? ` (${x.label})` : ''}: ${x.fields.map(f => FIELD_LABEL[f] || f).join(', ')} ${x.fields.length > 1 ? 'are' : 'is a'} sample value${x.fields.length > 1 ? 's' : ''} the brief did not give. Fix: edit it in the Site CMS, or press Confirm in the Review list if the sample is true for this business.`,
    allWords(x.fields) ? `${x.label ? `"${x.label}": all the details are samples` : 'All the details here are samples'} we filled in. Change them, or press Confirm in the Review list if they are true for your business.`
      : `${x.label ? `"${x.label}": the ` : 'The '}${fieldWords(x.fields)} ${x.fields.length > 1 ? 'are samples' : 'is a sample'} we filled in.${REVIEW_NOTES[x.note] ? ` ${REVIEW_NOTES[x.note]}` : ''} Change ${x.fields.length > 1 ? 'them' : 'it'}, or press Confirm in the Review list if ${x.fields.length > 1 ? 'they are' : 'it is'} true for your business.`,
    { kind: 'placeholder', path: x.path, fields: x.fields });
  for (const g of groups) add(`${g.list || 'several pages'}: ${FIELD_LABEL[g.field] || g.field} is a sample value the brief did not give on ${g.items.length} items (${g.items.map(x => x.label || x.path).join(', ')}). Fix: edit them in the Site CMS, or press "Confirm all" on that line of the Review list if the sample is true for every one of them.`,
    `${groupedSampleWords(g.field, g.items.length).replace(/ we filled in\.$/, '')} (${quoteList(g.items.map(x => x.label || 'an item'))}) we filled in. Change them, or press "Confirm all" in the Review list if they are true for every one of them.`,
    { kind: 'placeholder', group: true, list: g.list, field: g.field });
  // round 18: a served locale whose STARTER copy (site-starter-i18n.js) is still English is named with the exact count
  // and every starter key (R18: a Turkish clinic previewed 149 [EN] runs). The brief can opt into publishing them in the
  // source language until the model pool translates them (machineTranslationLater: true); the brief's own text is
  // never waived.
  const later = spec.machineTranslationLater === true;
  const starterBy = new Map(), byLoc = new Map();
  for (const u of loc.untranslated) {
    const key = starterKeyOf(u.text);
    if (key) { if (!starterBy.has(u.locale)) starterBy.set(u.locale, []); starterBy.get(u.locale).push(key); continue; }
    const k = `${u.locale}|${u.from || '?'}`; if (!byLoc.has(k)) byLoc.set(k, []); byLoc.get(k).push(u.path);
  }
  // round 21: a locale the owner chose to publish in English for now (Site CMS, recorded as their word) waits for no
  // translation: its pages go live with the English text marked lang="en", hidden from the language switcher
  if (!later) for (const [l, keys] of starterBy) {
    if (englishNow.has(l)) continue;
    const n = new Map(); for (const k of keys) n.set(k, (n.get(k) || 0) + 1);
    const list = [...n].sort((a, b) => a[0].localeCompare(b[0])).map(([k, c]) => (c > 1 ? `${k} ×${c}` : k));
    add(`locale "${l}": ${keys.length} untranslated starter string(s) are still English on the "${l}" pages (no "${l}" starter copy). Starter keys (${n.size}): ${list.join(', ')}. Fix: add "${l}" lines for these keys to server/media/site-starter-i18n-*.js, or type the ${l} text for each in the Site CMS, or start the model pool and rebuild; or set machineTranslationLater: true in the brief to publish them in English until they are translated.`,
      `The ${langNameEn(l)} pages still show ${keys.length} English phrase${keys.length > 1 ? 's' : ''} from our starter text. Type the ${langNameEn(l)} wording in the editor or fill them all at once with a translation file, or choose "Publish in English for now" for ${langNameEn(l)}.`,
      { kind: 'translate', locale: l, starter: true, count: keys.length });
  }
  for (const [k, paths] of byLoc) {
    const [l, from] = k.split('|');
    if (englishNow.has(l)) continue;
    add(`${paths.length} string(s) have no "${l}" text yet and are shown in "${from}" (no model was available to translate them): ${paths.slice(0, 6).join(', ')}${paths.length > 6 ? ', …' : ''}. Fix: type the ${l} text for each in the Site CMS (Review list → edit), or start the model pool (Ollama on 127.0.0.1:11434) and rebuild the site from its brief so translateSpec fills them (marked needsReview).`,
      `${paths.length} text${paths.length > 1 ? 's have' : ' has'} no ${langNameEn(l)} version yet and ${paths.length > 1 ? 'are' : 'is'} shown in ${from && from !== '?' ? langNameEn(from) : 'another language'}. Type the ${langNameEn(l)} text for ${paths.length > 1 ? 'each' : 'it'} in the Review list or with a translation file, or choose "Publish in English for now" for ${langNameEn(l)}.`,
      { kind: 'translate', locale: l, count: paths.length, paths: paths.slice(0, 50) });
  }
  // round 18: an emergency number the country table contradicts (R18: 117 for the Philippines, which use 911)
  // round 18 review: re-run on the clinics the spec has now (a CMS edit may have added one in another country); a
  // clinic still as the brief wrote it keeps the brief's own country (so an unresolved or missing one is not hidden by
  // the address default)
  const em = emergencyCheckOf(spec);
  if (em && em.blocked) {
    const region = regionEn;
    const fix = `Fix: correct emergencyNumber or the clinic countries in the brief (ISO codes such as PH, DE), or, if the owner confirms "${em.given}" is right for this business, set emergencyNumberOverride: true in the brief.`;
    // round 20: a number that is not plain digits (R20: "*101" would have been printed as the number to call)
    if (em.badFormat) add(`emergency number "${em.given}" (brief emergencyNumber) must be written in plain digits, with an optional leading + (for example 101); "*", "#", dashes, letters and other scripts' digits are refused because the site prints it as the number to call. Fix: correct emergencyNumber in the brief (an override does not lift this).`,
      `The emergency number "${em.given}" must be written in digits only (a + in front is fine), for example ${Object.values(em.expected || {})[0]?.[0] || '112'}. Visitors are told to call exactly what is written. Correct it under Emergency number.`,
      { kind: 'emergency', reason: 'badFormat', given: em.given });
    // round 20 review: a country code that is not a clinic country's ("+44 999" on a South African site)
    if (em.wrongCountryCode?.length) {
      const own = Object.entries(em.dialCodes || {}).map(([c, d]) => `${region(c)} (+${d})`);
      add(`emergency number "${em.given}" (brief emergencyNumber) starts with the country code ${em.wrongCountryCode.join(', ')}, which is not the calling code of ${Object.keys(em.dialCodes || {}).join(', ') || 'the clinic countries'}${own.length ? ` (${own.join(', ')})` : ''}. Fix: write the local number, or use the clinic country's code (an override does not lift this).`,
        `The emergency number "${em.given}" starts with the country code ${em.wrongCountryCode.join(', ')}, which is not the code for ${own.length ? listEn(own) : 'the country of your clinics'}. Write the number as people dial it there (for example ${Object.values(em.expected || {})[0]?.[0] || '112'}), or use the right country code. Correct it under Emergency number.`,
        { kind: 'emergency', reason: 'wrongCountryCode', given: em.given });
    }
    if (em.unresolved.length || em.unknown.length) add(`emergency number cannot be checked: ${[...em.unresolved.map(r => (r === '(no country)' ? 'a clinic has no country' : `clinic country "${r}" is not a country we can resolve`)), ...em.unknown.map(c => `${c} (${region(c)}) has no entry in the emergency number table`)].join('; ')}. The brief gives "${em.given}" (brief emergencyNumber). ${fix}`,
      `We cannot check the emergency number "${em.given}": ${listEn([...em.unresolved.map(r => (r === '(no country)' ? 'a clinic has no country' : `we do not recognise the country "${r}"`)), ...em.unknown.map(c => `we have no emergency number on file for ${region(c)}`)])}. Give each clinic its country, or confirm under Emergency number that "${em.given}" is right for your business.`,
      { kind: 'emergency', reason: 'unchecked', given: em.given });
    if (em.mismatch) {
      const exp = Object.entries(em.expected || {}).map(([c, nums]) => `${c} (${region(c)}): ${nums.join(' or ')}`).join('; ');
      add(`emergency number "${em.given}" (brief emergencyNumber) is not a listed emergency number for ${(em.wrongFor?.length ? em.wrongFor : Object.keys(em.expected || {})).join(', ')}${em.unlisted?.length ? ` (${em.unlisted.join(', ')} is not listed for any clinic country)` : ''}; the table says ${exp}. ${fix}`,
        `The emergency number "${em.given}" does not match the number we have for ${listEn(Object.entries(em.expected || {}).map(([c, nums]) => `${region(c)} (${listEn(nums, 'disjunction')})`))}. Correct it under Emergency number, or confirm there that "${em.given}" is right for your business.`,
        { kind: 'emergency', reason: 'mismatch', given: em.given });
    }
    // round 21 review: the number matches a table entry whose source is not confirmed (emergencyConfidence 'uncertain')
    if (em.uncertain?.length && !em.badFormat && !em.wrongCountryCode?.length) {
      const which = listEn(em.uncertain.map(c => `${region(c)} (${listEn(em.expected?.[c] || [], 'disjunction')})`));
      add(`emergency number "${em.given}" matches the table for ${em.uncertain.join(', ')}, whose entry is marked uncertain (emergency-numbers.js UNCERTAIN_EMERGENCY). Fix: the owner confirms it in the Site CMS emergency control (recorded as their word), or enters the correct number.`,
        `We're not certain of the emergency number for ${which}. Please confirm it or enter the correct one.`,
        { kind: 'emergency', reason: 'uncertain', given: em.given });
    }
  }
  // round 21: a claim carries its key, so "Confirm" in the Review list records it as the owner's word (claims.allowed)
  for (const c of claimProblems(spec)) {
    const said = /says "([^"]*)"/.exec(c)?.[1], key = /says "[^"]*" \(([^)]*)\)/.exec(c)?.[1]?.replace(/^service: /, 'svc:');
    add(`claim not in the brief: ${c}`, `The site says "${said || 'something'}", which you did not tell us. Remove it, or press Confirm in the Review list if it is true for your business.`, { kind: 'claim', key: key || null, path: c.slice(0, c.indexOf(': says ')) });
  }
  // round 19: a form on a public site posts only to a public https receiver (R19: https://127.0.0.1:8787/api/admin
  // published cleanly, so every visitor's browser would have sent patient details to its own loopback)
  for (const x of formTargets(spec)) {
    const why = publicUrlProblem(x.url, x.field);
    // round 21: the owner reads the real reason (R21: an https address on .example was called "not https")
    if (why) add(`${why} (${x.where})`, `The ${x.field === 'bookingUrl' ? 'booking form' : 'appointment request form'} sends visitors' details to ${JSON.stringify(String(x.url ?? '').slice(0, 120))}, but ${publicUrlPlain(x.url) || 'that is not a public secure (https) web address'}. Enter the public https address of the service that receives them under ${x.field === 'bookingUrl' ? 'Booking address' : 'Request form address'}.`,
      { kind: 'formUrl', field: x.field, url: String(x.url ?? '').slice(0, 300) });
  }
  // round 22 ruling: no reserved or placeholder host ships anywhere (emails, links, assets, a booking address whose form
  // was removed). The site address and form receivers have their own lines above; interface strings name the site's own
  // domain once it has an address (site.json and the pages), so they are not listed.
  for (const x of placeholderHostPlaces(spec)) add(`${x.path}: "${x.host}" is a reserved or placeholder host (${x.email ? 'email address' : 'web address'}); no built page may carry it. Fix: replace it in the Site CMS.`,
    `Your site still shows ${x.email ? `the email address ${x.text}` : `the address ${x.host}`}${x.label ? ` (${x.label})` : ''}, a name used only in examples and tests that reaches nobody. Replace it with your real ${x.email ? 'email address' : 'address'} before publishing.`,
    { kind: 'placeholderHost', host: x.host, path: x.path, field: x.field });
  for (const l of Array.isArray(spec.uiNeedsTranslation) ? spec.uiNeedsTranslation : []) if (!englishNow.has(l)) add(`locale "${l}": the menu, buttons and form labels are English copies. Fix: add spec.ui.${l} with every key translated (UI_STRINGS.en lists them) and remove "${l}" from uiNeedsTranslation.`,
    `The ${langNameEn(l)} pages still have their menu, buttons and form labels in English. Add the ${langNameEn(l)} wording for them (a translation file fills them all at once), or choose "Publish in English for now" for ${langNameEn(l)}.`,
    { kind: 'ui', locale: l });
  // round 22: the site's own address (R22: canonical, hreflang, sitemap.xml and robots.txt said www.example.com on every
  // deploy, and no refusal mentioned it). A reserved, private or placeholder name never goes live.
  const siteWhy = siteUrlProblem(spec.baseUrl || '');
  if (siteWhy) add(`${siteWhy}. Fix: set the site address in the Site CMS (Site settings, Site address) or give siteUrl in the brief; canonical, hreflang, sitemap.xml, robots.txt and og:url are built from it.`,
    `Your site's web address is not set yet: ${siteUrlPlain(spec.baseUrl || '')}. Search engines and shared links would point there instead of to your site. Enter the address your site will live at (it starts with https://) under Site address.`,
    { kind: 'siteUrl', url: String(spec.baseUrl || '').slice(0, 300) });
  // round 20: a bidirectional control character in a name or title (a CMS edit or an imported spec; briefs are refused)
  for (const f of bidiFields(spec)) add(`${f.path}: the ${f.key} contains the bidirectional control character ${f.ch}, which reverses or re-orders the text after it on every page (<title> included). Fix: retype it in the Site CMS without that character.`, bidiMessage(f, /^brand\.name/.test(f.path) ? 'business name' : null), { kind: 'bidi', path: f.path, key: f.key });
  // round 20: the four languages whose interface and starter text the builder wrote (site-ui-strings.js
  // BUILDER_WRITTEN_LOCALES) go live only after the owner confirms a native speaker has read them
  const confirmed = new Set((Array.isArray(spec.nativeReviewConfirmed) ? spec.nativeReviewConfirmed : []).map(x => String(x).toLowerCase()));
  for (const l of (spec.locales || []).map(x => String(typeof x === 'string' ? x : x.code).toLowerCase())) {
    const base = l.split('-')[0];
    if (!BUILDER_WRITTEN_LOCALES.includes(base) || confirmed.has(l) || confirmed.has(base)) continue;
    add(`locale "${l}": the ${base} interface and starter text were written by the builder; native review recommended. Fix: have a native ${langNameEn(base)} speaker read the ${l} pages, then confirm it in the Site CMS Review list (or set nativeReviewConfirmed: ["${base}"] in the brief).`,
      `The ${langNameEn(base)} wording on your site was written by our site builder, not by a native speaker. Ask a native speaker of ${langNameEn(base)} to read those pages, then press Confirm in the Review list.`,
      { kind: 'native', locale: base });
  }
  return out;
}

/**
 * Round 19: placeholder entries grouped by list and field. An item of a list (path ending in [n]) whose field is a sample
 * on at least PLACEHOLDER_GROUP_MIN items of the same list joins that field's group; what is left is listed per item.
 * Returns { groups: [{ list, field, items: [{ path, label }] }], single: [{ path, fields, label }] }.
 */
export const PLACEHOLDER_GROUP_MIN = 3;
export function groupPlaceholders(list) {
  const listOf = path => { const m = /^(.*)\[\d+\]$/.exec(path); return m ? m[1] : null; };
  const by = new Map();
  for (const x of list) { const l = listOf(x.path); if (l == null) continue; for (const f of x.fields) { const k = `${l}|${f}`; if (!by.has(k)) by.set(k, []); by.get(k).push(x); } }
  const grouped = new Set([...by].filter(([, xs]) => xs.length >= PLACEHOLDER_GROUP_MIN).map(([k]) => k));
  const groups = [...grouped].map(k => { const [l, field] = k.split('|'); return { list: l, field, items: by.get(k).map(x => ({ path: x.path, label: x.label })) }; });
  const single = list.map(x => ({ ...x, fields: x.fields.filter(f => !grouped.has(`${listOf(x.path)}|${f}`)) })).filter(x => x.fields.length);
  // round 23: what is left, grouped by field across lists and pages (three page descriptions are one line); an entry
  // with a review note (the privacy text) stays on its own so its advice is read
  const cross = crossGroupPlaceholders(single.filter(x => !x.note));
  if (!cross.groups.length) return { groups, single };
  const taken = new Map();
  for (const g of cross.groups) for (const x of g.items) { if (!taken.has(x)) taken.set(x, new Set()); taken.get(x).add(g.field); }
  return {
    groups: [...groups, ...cross.groups.map(g => ({ list: null, field: g.field, items: g.items.map(x => ({ path: x.path, label: x.label })) }))],
    single: single.map(x => (taken.has(x) ? { ...x, fields: x.fields.filter(f => !taken.get(x).has(f)) } : x)).filter(x => x.fields.length),
  };
}
/** Round 23: entries ({ fields }) sharing a field on at least PLACEHOLDER_GROUP_MIN of them → { groups: [{ field, items }] }. */
export function crossGroupPlaceholders(entries) {
  const by = new Map();
  for (const x of entries) for (const f of x.fields || []) { if (!by.has(f)) by.set(f, []); by.get(f).push(x); }
  return { groups: [...by].filter(([, xs]) => xs.length >= PLACEHOLDER_GROUP_MIN).map(([field, items]) => ({ field, items })) };
}
/** Round 23: advice a Review line adds for one sample (spec reviewNote), never shown on a page. */
export const REVIEW_NOTES = { privacy: 'This text is a starting point: have it reviewed against your own obligations before the site goes live.' };
/** Round 23: "160 items have sample opening hours we filled in." (R23: "The all details of 8 items", "The description of 4 items … are"). */
export function groupedSampleWords(field, n) {
  if (field === '*') return `All the details of ${n} items are samples we filled in.`;
  const w = (FIELD_LABEL[field] || field).replace(/ \(.*\)$/, '');
  return `${n} items have ${/[^s]s$/.test(w) ? '' : 'a '}sample ${w} we filled in.`;
}

/**
 * Round 22 ruling: every string in the spec that writes a reserved or placeholder host as a web or email address, except
 * the site address (siteUrl line), the form receivers (formUrl lines) and the interface tables (the builder writes the
 * site's own domain into their email example). [{ path, host, email, text, label, field }], one per host and path.
 */
const HOST_SCAN_SKIP = new Set(['ui', 'baseUrl', 'englishForNow', 'uiTranslatedKeys', 'siteUrlSet', 'emergency', 'claims', 'confirmed', 'placeholder']);
export function placeholderHostPlaces(spec) {
  const out = [];
  const forms = formTargets(spec);
  const skipUrl = new Set(forms.map(x => String(x.url ?? '')));
  const walk = (v, path, key) => {
    if (typeof v === 'string') {
      if (skipUrl.has(v) && (key === 'engineUrl' || key === 'action')) return;
      for (const host of placeholderHostsIn(v)) {
        const email = new RegExp(`@${host.replace(/[.]/g, '\\.')}`, 'i').test(v);
        const text = email ? (new RegExp(`[^\\s<>"'(),;:]+@${host.replace(/[.]/g, '\\.')}`, 'i').exec(v)?.[0] || host) : host;
        const field = key === 'engineUrl' ? 'bookingUrl' : null;
        out.push({ path, host, email, text, field, label: key === 'email' ? 'contact email' : key === 'engineUrl' ? 'booking address' : key === 'href' || key === 'url' ? 'a link' : null });
      }
      return;
    }
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`, key));
    if (!isObj(v)) return;
    for (const [k, x] of Object.entries(v)) if (!HOST_SCAN_SKIP.has(k)) walk(x, path ? `${path}.${k}` : k, LOC_KEY.test(k) ? key : k);
  };
  walk(spec, '', '');
  // one line per address (a clinic listed on several pages is one line)
  const seen = new Set();
  return out.filter(x => { const k = `${x.host}|${x.text}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Every URL a form on the site sends visitors' input to: [{ field (the brief's name for it), where, url }]. */
export function formTargets(spec) {
  const out = [];
  const pages = spec.pages || [];
  if (spec.booking?.engineUrl != null && pages.some(p => (p.sections || []).some(s => s.type === 'booking'))) out.push({ field: 'bookingUrl', where: 'booking.engineUrl, the booking form', url: spec.booking.engineUrl });
  for (const p of pages) for (const s of p.sections || []) if (s.type === 'requestForm') out.push({ field: 'requestUrl', where: `page ${p.id}, section ${s.id || s.type}: the appointment request form`, url: s.action });
  return out;
}

/** Round 24: a picture that is drawn placeholder art (a starter's image.art), shown as decoration only. */
export const isPlaceholderArt = img => isObj(img) && typeof img.art === 'string' && img.art.length > 0;
/** Images that are still generated placeholder art (image.art set by a starter) versus real photos. */
export function placeholderImages(spec) {
  const refs = collectImages({ ...spec, pages: spec.pages || [] }).filter(x => x.img && typeof x.img === 'object' && x.img.src);
  const bySrc = new Map(refs.map(x => [x.img.src, x]));
  const art = [...bySrc.values()].filter(x => x.img.art || x.img.generated);
  return { total: bySrc.size, placeholders: art.length, real: bySrc.size - art.length, onlyPlaceholders: bySrc.size > 0 && art.length === bySrc.size, where: art.slice(0, 60).map(x => x.where) };
}
/** Images used by more than one property, clinic, room, product or provider (same file, or the same placeholder art). */
export function repeatedImages(spec) {
  const out = [];
  for (const p of spec.pages || []) for (const s of p.sections || []) {
    if (!['properties', 'clinicFinder', 'cards', 'providers'].includes(s.type)) continue;
    const seen = new Map();
    (s.items || []).forEach((it, i) => {
      const im = it.image || it.photo;
      if (!im) return;
      const key = isObj(im) && im.art ? `art:${im.art}` : `src:${typeof im === 'string' ? im : im.src}`;
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push(cellText(isObj(it.name) ? Object.values(it.name)[0] : it.name) || cellText(isObj(it.title) ? Object.values(it.title)[0] : it.title) || it.id || `item ${i}`);
    });
    for (const [key, names] of seen) if (names.length > 1) out.push({ page: p.id, section: s.id || s.type, image: key.replace(/^(art|src):/, ''), sameArt: key.startsWith('art:'), items: names });
  }
  return out;
}

export async function buildSite(rawSpec, { outDir, baseDir = process.cwd(), allowPath, clean = true, contrast = 'enforce', strictTranslations, publish = false } = {}) {
  const t0 = Date.now();
  if (!outDir) throw new Error('outDir is required');
  const { spec, problems, warnings: specWarnings } = normaliseSpec(rawSpec);
  if (problems.length) throw new SiteBuildError(problems);
  const t = makeT(spec);
  const refs = collectImages(spec);
  const altP = altProblems(spec, refs, t);
  // every localised copy string, in every locale, or the build fails (round 3: a missing fr description or es alt
  // used to fall back to English silently)
  const loc = localeProblems(spec, { strictTranslations: strictTranslations ?? spec.strictTranslations === true });
  // copy checks: every page needs a title and description in every locale (SEO), every section a title where shown
  const copyP = [...altP, ...loc.problems, ...(publish ? publishProblems(spec, loc).map(x => `publish blocked: ${x}`) : [])];
  for (const p of spec.pages) for (const l of spec.locales) {
    if (!t(p.title, l.code).trim()) copyP.push(`page ${p.id}: no title for "${l.code}"`);
    if (!t(p.description, l.code).trim()) copyP.push(`page ${p.id}: no meta description for "${l.code}"`);
    for (const s of p.sections) if (s.type !== 'hero' && !t(s.title, l.code).trim()) copyP.push(`page ${p.id} section ${s.id}: no title for "${l.code}" (every section has a heading)`);
    for (const s of p.sections.filter(x => x.type === 'requestForm')) {
      // strict: a notice in another language does not count (t() would fall back to the default locale)
      if (!cellText(isObj(s.notice) ? s.notice[l.code] : s.notice).trim()) copyP.push(`page ${p.id} section ${s.id}: a request form needs a notice for "${l.code}" (what is collected, who reads it, what not to send, what to do in an emergency)`);
      if (!s.allowPaymentWording) for (const k of ['title', 'text', 'notice', 'note', 'submitLabel', 'consent', 'noticeTitle']) {
        const v = t(s[k], l.code);
        const m = v.match(PAYMENT_WORDS);
        if (m) copyP.push(`page ${p.id} section ${s.id}: ${k} for "${l.code}" mentions payment ("${m[0]}"); a request form takes no payment. Remove it, or set allowPaymentWording: true`);
      }
    }
  }
  if (copyP.length) throw new SiteBuildError(copyP);
  const warnings = [...specWarnings];
  const placeholders = placeholderList(spec), repeats = repeatedImages(spec);
  if (placeholders.length) warnings.push(`${placeholders.length} item(s) hold sample facts the brief did not give (${placeholders.slice(0, 4).map(x => `${x.label || x.path}: ${x.fields.map(f => FIELD_LABEL[f] || f).join(', ')}`).join('; ')}${placeholders.length > 4 ? '; …' : ''}); the preview marks them and publishing refuses them until a person edits or confirms each`);
  if (loc.untranslated.length) warnings.push(`${loc.untranslated.length} string(s) are shown in another language until translated (needsTranslation); the preview marks them and publishing refuses them`);
  const claimP = claimProblems(spec);
  for (const c of claimP) warnings.push(`claim not in the brief: ${c}`);
  for (const r of repeats) warnings.push(`page ${r.page} section ${r.section}: ${r.items.length} items share ${r.sameArt ? 'the same placeholder art' : 'the same image'} (${r.image}): ${r.items.join(', ')}. Give each its own photo`);
  for (const p of spec.pages) for (const s of p.sections) if (s.type === 'requestForm' && fieldList(s).some(f => REQUEST_FIELDS[f.name]?.medical)) {
    warnings.push(`page ${p.id} section ${s.id}: collects free-text health information (allowMedicalText: true). The form target must be covered by a BAA/DPA and must not log request bodies.`);
  }
  if (loc.needsReview.length) warnings.push(`${loc.needsReview.length} machine-translated string(s) are marked needsReview: a person should check them (strictTranslations refuses them)`);
  const security = securityPolicy(spec);

  const { palette, adjustments, report: contrastReport, scrim } = enforcePalette(spec.palette, { strict: contrast === 'strict' });
  outDir = resolve(outDir);
  if (clean && existsSync(outDir)) for (const e of readdirSync(outDir)) rmSync(join(outDir, e), { recursive: true, force: true });
  mkdirSync(join(outDir, 'assets'), { recursive: true });
  const sharp = await loadSharp();
  const { images, notes } = await processImages(spec, refs, { baseDir, outDir, allowPath, sharp });
  const hdr = measureHeader(spec);
  const css = themeCss(palette, scrim, spec.fonts, hdr.collapseAt, hdr.stackBelowPx);
  // round 23: the shared stylesheet of the location pages, named by its content (cached as immutable under /assets/)
  const cssHref = `assets/site-${sha8(css)}.css`;
  const r = render(spec, { images, palette, scrim, css, cssHref, csp: security.meta, collapseAt: hdr.collapseAt, plainUntranslated: publish && spec.machineTranslationLater === true });

  const written = [];
  const put = (rel, content) => { const f = join(outDir, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, content); written.push(rel.split(sep).join('/')); };
  // round 8: on right-to-left pages, phone numbers, emails, URLs and numerals are isolated left-to-right (R8: the Dubai
  // footer read "0000 000 4 971+")
  const rtlPage = code => RTL.has(String(code || '').split('-')[0]);
  for (const e of r.pages) put(join(e.path, 'index.html'), rtlPage(e.lang) ? bidiIsolate(e.html) : e.html);
  for (const e of r.locationPages) put(join(e.path, 'index.html'), rtlPage(e.lang) ? bidiIsolate(e.html) : e.html);
  if (r.locationPages.length) put(cssHref, css);
  put('index.html', rtlPage(spec.defaultLocale) ? bidiIsolate(r.root.html) : r.root.html);
  for (const a of r.aliases) put(join(a.path, 'index.html'), a.html);
  if (r.redirects) put('_redirects', `${r.redirects}\n`);
  put('404.html', r.notFound);
  put('sitemap.xml', r.sitemap);
  put('robots.txt', r.robots);
  put('_headers', headersFile(security.headers));
  put('assets/site.js', SITE_JS);
  put('favicon.svg', faviconSvg(t(spec.brand.name, spec.defaultLocale), palette));
  if (sharp) put('apple-touch-icon.png', await sharp(Buffer.from(faviconSvg(t(spec.brand.name, spec.defaultLocale), palette))).resize(180, 180).png().toBuffer());
  else notes.push('no apple-touch-icon.png (sharp unavailable)');

  const linkProblems = checkLinks(outDir, { baseUrl: spec.baseUrl });
  if (linkProblems.length) throw new SiteBuildError(linkProblems);

  const imageBytes = [...images.values()].reduce((s, im) => s + im.variants.reduce((a, v) => a + v.bytes, 0), 0);
  const report = {
    ok: true, ms: Date.now() - t0, outDir, pages: r.pages.map(e => ({ id: e.page.id, lang: e.lang, path: e.path || './' })), locationPages: r.locationPages.length,
    locales: spec.locales.map(l => l.code), files: written.length + images.size, images: images.size, imageBytes,
    contrast: { adjustments, report: contrastReport, heroScrim: scrim }, notes, warnings, sharp: !!sharp,
    translations: { needsReview: loc.needsReview.length, paths: loc.needsReview.slice(0, 500), needsTranslation: loc.untranslated.length, untranslated: loc.untranslated.slice(0, 500), uiNeedsTranslation: spec.uiNeedsTranslation || [] },
    placeholders: { count: placeholders.length, fields: placeholders.reduce((n, x) => n + x.fields.length, 0), list: placeholders.slice(0, 500) },
    repeatedImages: repeats, publishable: publishProblems(spec, loc).length === 0, claims: { checked: !!spec.claims, problems: claimP },
    header: { rowPx: hdr.rowPx, navRowPx: hdr.navRowPx, collapseBelowPx: hdr.collapseAt, stackBelowPx: hdr.stackBelowPx, stacksOnDesktop: hdr.collapseAt != null && hdr.stackBelowPx !== hdr.collapseAt, alwaysMenu: hdr.collapseAt == null },
    security: { csp: security.meta, headersFile: '_headers', headers: Object.keys(security.headers) },
    // the page only adds friction; the receiver behind each action must enforce (FORM_RECEIVER_DUTIES)
    requestForms: spec.pages.flatMap(p => p.sections.filter(s => s.type === 'requestForm').map(s => ({ page: p.id, section: s.id, action: s.action, honeypot: s.params?.honeypot || 'website', elapsedField: s.params?.elapsed || 'form_ms', minSubmitMs: formMinMs(s), receiverMust: FORM_RECEIVER_DUTIES }))),
    placeholderImages: placeholderImages(spec),
  };
  // round 22: the interface's email example names the site's own domain here too (as on the pages), never example.com
  const host = siteUrlProblem(spec.baseUrl) ? null : new URL(spec.baseUrl).hostname.replace(/^www\./, '');
  const shownSpec = host && isObj(rawSpec.ui) ? { ...rawSpec, ui: Object.fromEntries(Object.entries(rawSpec.ui).map(([l, t]) => [l, isObj(t) && typeof t.errEmail === 'string' ? { ...t, errEmail: t.errEmail.replace(/example\.com/g, host) } : t])) } : rawSpec;
  writeFileSync(join(outDir, 'site.json'), JSON.stringify({ spec: shownSpec, build: report }, null, 2));
  return report;
}

// ── optional model copy: the model may only rewrite existing strings for one locale ────────────────────────────────
// The writer's industry and voice come from the spec (spec.copy = { industry, voice }), else from brand.schemaType:
// a clinic is not written like a hotel.
const INDUSTRY_BY_SCHEMA = [
  [/hotel|resort|lodging|inn|motel|hostel|bedandbreakfast/i, 'luxury hospitality', 'editorial and restrained'],
  [/medical|clinic|physician|hospital|dentist|pharmacy|optician|health/i, 'healthcare', 'plain, warm and reassuring; short sentences a 12-year-old can read'],
  [/restaurant|cafe|bakery|bar|food/i, 'restaurant', 'warm and concrete'],
];
export function copyPrompt(spec = {}) {
  const hit = INDUSTRY_BY_SCHEMA.find(([re]) => re.test(spec.brand?.schemaType || '')) || (spec.brand?.schemaType ? null : INDUSTRY_BY_SCHEMA[0]);
  const industry = String(spec.copy?.industry || spec.industry || hit?.[1] || 'small business').slice(0, 80);
  const voice = String(spec.copy?.voice || spec.voice || hit?.[2] || 'clear and friendly').slice(0, 200);
  const health = /health|medical|clinic|dental|care/i.test(industry);
  return `You are a ${industry} copywriter. Rewrite the values of the JSON object you are given: same keys, same language, same facts, tone: ${voice}. No superlatives that cannot be checked, no new facts, no prices.${health ? ' No medical claims, no promised outcomes, no advice about symptoms or diagnosis.' : ''} Keep each value within 1.5x its length. Reply with the JSON object only.`;
}
// chat: async (messages) => string. Returns { spec, changed, used }. Never throws for a bad model answer.
export async function writeCopy(spec, chat, { locale, brief = '' } = {}) {
  const lang = locale || (spec.locales?.[0]?.code || spec.locales?.[0] || 'en');
  const fields = {};
  const walk = (node, path) => {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (!isObj(node)) return;
    for (const [k, v] of Object.entries(node)) {
      const pth = path ? `${path}.${k}` : k;
      if (['title', 'text', 'body', 'bio', 'eyebrow', 'description', 'tagline', 'quote', 'q', 'a', 'caption', 'label'].includes(k)) {
        if (typeof v === 'string' && lang === (spec.locales?.[0]?.code || spec.locales?.[0])) fields[pth] = v;
        else if (isObj(v) && typeof v[lang] === 'string') fields[`${pth}.${lang}`] = v[lang];
      } else if (k !== 'image' && k !== 'alt' && typeof v === 'object') walk(v, pth);
    }
  };
  walk({ brand: spec.brand, pages: spec.pages }, '');
  if (!Object.keys(fields).length || typeof chat !== 'function') return { spec, changed: 0, used: false };
  let reply;
  try {
    reply = await chat([
      { role: 'system', content: copyPrompt(spec) },
      { role: 'user', content: `${brief ? `Brief: ${brief}\n\n` : ''}${JSON.stringify(fields, null, 1)}` },
    ]);
  } catch { return { spec, changed: 0, used: false }; }
  let out;
  try { out = JSON.parse(String(reply).replace(/^[\s\S]*?(\{[\s\S]*\})[\s\S]*$/, '$1')); } catch { return { spec, changed: 0, used: false }; }
  const next = JSON.parse(JSON.stringify(spec));
  let changed = 0;
  const root = { brand: next.brand, pages: next.pages };
  for (const [pth, old] of Object.entries(fields)) {
    const v = out?.[pth];
    if (typeof v !== 'string' || !v.trim() || v.length > old.length * 1.5 + 80) continue;
    const keys = pth.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
    let o = root; for (const k of keys.slice(0, -1)) o = o?.[k];
    if (o && typeof o[keys.at(-1)] === 'string') { o[keys.at(-1)] = v.trim(); changed++; }
  }
  return { spec: next, changed, used: changed > 0 };
}

// ── placeholder photography (sharp + SVG): stands in until real photos arrive ───────────────────────────────────────
function rng(seed) { let s = seed >>> 0 || 1; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; }
export function sceneSvg(kind, w = 2400, h = 1600, seed = 7) {
  const r = rng(seed);
  const grain = `<filter id="g"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" seed="${seed}"/><feColorMatrix values="0 0 0 0 .5 0 0 0 0 .5 0 0 0 0 .5 0 0 0 .55 0"/></filter><filter id="b"><feGaussianBlur stdDeviation="${w / 160}"/></filter><filter id="b2"><feGaussianBlur stdDeviation="${w / 600}"/></filter>`;
  const grainRect = `<rect width="${w}" height="${h}" filter="url(#g)" opacity=".16" style="mix-blend-mode:overlay"/>`;
  let body = '';
  if (kind === 'coast') {
    const hz = h * 0.6;
    body = `<defs>${grain}<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#26324f"/><stop offset=".45" stop-color="#9b6a6a"/><stop offset=".8" stop-color="#e6a874"/><stop offset="1" stop-color="#f4cf98"/></linearGradient><linearGradient id="sea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3e5a70"/><stop offset="1" stop-color="#0e1b26"/></linearGradient><radialGradient id="sun" cx=".52" cy="${(hz / h) - 0.02}" r=".35"><stop offset="0" stop-color="#ffe3b0" stop-opacity=".95"/><stop offset=".25" stop-color="#ffc98a" stop-opacity=".45"/><stop offset="1" stop-color="#ffc98a" stop-opacity="0"/></radialGradient></defs>
<rect width="${w}" height="${hz}" fill="url(#sky)"/><rect width="${w}" height="${h}" fill="url(#sun)"/><rect y="${hz}" width="${w}" height="${h - hz}" fill="url(#sea)"/>
${Array.from({ length: 40 }, () => { const y = hz + (h - hz) * r() ** 1.6; const x = w * (0.45 + r() * 0.4); return `<rect x="${x}" y="${y}" width="${w * (0.02 + r() * 0.12)}" height="${2 + r() * 3}" fill="#ffd9a6" opacity="${0.15 + r() * 0.4}"/>`; }).join('')}
<g transform="translate(${w} 0) scale(-1 1)"><path d="M0 ${hz - h * 0.08} C ${w * 0.12} ${hz - h * 0.16}, ${w * 0.22} ${hz - h * 0.12}, ${w * 0.34} ${hz - h * 0.03} L ${w * 0.38} ${hz} L 0 ${hz} Z" fill="#2a2a33" opacity=".85" filter="url(#b2)"/>
<g fill="#1a1613"><rect x="${w * 0.04}" y="${hz - h * 0.2}" width="${w * 0.2}" height="${h * 0.2 + 4}"/><rect x="${w * 0.08}" y="${hz - h * 0.27}" width="${w * 0.12}" height="${h * 0.08}"/><path d="M${w * 0.075} ${hz - h * 0.27} L${w * 0.14} ${hz - h * 0.31} L${w * 0.205} ${hz - h * 0.27} Z"/></g>
<g fill="#ffcf8a">${Array.from({ length: 14 }, (_, i) => `<rect x="${w * (0.055 + (i % 7) * 0.026)}" y="${hz - h * (i < 7 ? 0.17 : 0.1)}" width="${w * 0.012}" height="${h * 0.035}" rx="${w * 0.006}" opacity="${0.55 + r() * 0.45}"/>`).join('')}</g>
${Array.from({ length: 6 }, (_, i) => `<ellipse cx="${w * (0.27 + i * 0.03)}" cy="${hz - h * 0.09}" rx="${w * 0.009}" ry="${h * (0.08 + r() * 0.05)}" fill="#141813"/>`).join('')}
</g><rect x="0" y="${hz + h * 0.25}" width="${w}" height="${h}" fill="#0b141b" opacity=".5"/>`;
  } else if (kind === 'room' || kind === 'suite') {
    const view = kind === 'suite';
    body = `<defs>${grain}<linearGradient id="wall" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ece0cb"/><stop offset="1" stop-color="#b9a283"/></linearGradient><linearGradient id="floor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6b4a33"/><stop offset="1" stop-color="#3a271b"/></linearGradient><linearGradient id="win" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${view ? '#9fc3d8' : '#fff8e8'}"/><stop offset="${view ? '.55' : '1'}" stop-color="${view ? '#cfe0e6' : '#ffeccc'}"/>${view ? '<stop offset=".56" stop-color="#3f6f8c"/><stop offset="1" stop-color="#2b5470"/>' : ''}</linearGradient><radialGradient id="lamp" cx=".18" cy=".45" r=".25"><stop offset="0" stop-color="#ffd59a" stop-opacity=".9"/><stop offset="1" stop-color="#ffd59a" stop-opacity="0"/></radialGradient></defs>
<rect width="${w}" height="${h}" fill="url(#wall)"/><rect y="${h * 0.74}" width="${w}" height="${h * 0.26}" fill="url(#floor)"/>
<rect x="${w * 0.56}" y="${h * 0.12}" width="${w * 0.34}" height="${h * 0.56}" fill="url(#win)"/><g stroke="#f4ecdf" stroke-width="${w * 0.006}" fill="none"><rect x="${w * 0.56}" y="${h * 0.12}" width="${w * 0.34}" height="${h * 0.56}"/><line x1="${w * 0.73}" y1="${h * 0.12}" x2="${w * 0.73}" y2="${h * 0.68}"/></g>
<path d="M${w * 0.56} ${h * 0.68} L${w * 0.9} ${h * 0.68} L${w * 0.75} ${h} L${w * 0.2} ${h} Z" fill="#fff4dc" opacity=".22" filter="url(#b)"/>
<rect x="${w * 0.5}" y="${h * 0.08}" width="${w * 0.06}" height="${h * 0.66}" fill="#d9c7a8"/><rect x="${w * 0.9}" y="${h * 0.08}" width="${w * 0.06}" height="${h * 0.66}" fill="#d9c7a8"/>
<rect width="${w}" height="${h}" fill="url(#lamp)"/>
<rect x="${w * 0.08}" y="${h * 0.38}" width="${w * 0.42}" height="${h * 0.2}" rx="${w * 0.01}" fill="#8a6f55"/>
<rect x="${w * 0.04}" y="${h * 0.55}" width="${w * 0.5}" height="${h * 0.22}" rx="${w * 0.012}" fill="#f6f1e8"/><rect x="${w * 0.04}" y="${h * 0.68}" width="${w * 0.5}" height="${h * 0.12}" rx="${w * 0.01}" fill="#d8cdbb"/>
<rect x="${w * 0.1}" y="${h * 0.5}" width="${w * 0.13}" height="${h * 0.08}" rx="${w * 0.02}" fill="#fffaf1"/><rect x="${w * 0.3}" y="${h * 0.5}" width="${w * 0.13}" height="${h * 0.08}" rx="${w * 0.02}" fill="#fffaf1"/>
<rect x="${w * 0.04}" y="${h * 0.62}" width="${w * 0.5}" height="${h * 0.05}" fill="#a48b5c" opacity=".85"/>
<rect x="${w * 0.005}" y="${h * 0.5}" width="${w * 0.03}" height="${h * 0.26}" fill="#5b4330"/><ellipse cx="${w * 0.02}" cy="${h * 0.44}" rx="${w * 0.03}" ry="${h * 0.04}" fill="#ffe2b5"/>`;
  } else if (kind === 'dining') {
    body = `<defs>${grain}<radialGradient id="bgd" cx=".5" cy=".35" r=".9"><stop offset="0" stop-color="#4a3123"/><stop offset="1" stop-color="#120c09"/></radialGradient></defs>
<rect width="${w}" height="${h}" fill="url(#bgd)"/><rect y="${h * 0.62}" width="${w}" height="${h * 0.38}" fill="#efe6d6" opacity=".92"/><rect y="${h * 0.62}" width="${w}" height="${h * 0.02}" fill="#c9b99c"/>
${Array.from({ length: 9 }, (_, i) => { const x = w * (0.08 + i * 0.105 + r() * 0.02), y = h * (0.5 + r() * 0.06); return `<circle cx="${x}" cy="${y}" r="${w * 0.07}" fill="#ffb764" opacity=".18" filter="url(#b)"/><rect x="${x - w * 0.004}" y="${y}" width="${w * 0.008}" height="${h * 0.12}" fill="#f7ecd8"/><ellipse cx="${x}" cy="${y - h * 0.012}" rx="${w * 0.004}" ry="${h * 0.014}" fill="#ffe1a3"/>`; }).join('')}
${Array.from({ length: 6 }, (_, i) => { const x = w * (0.14 + i * 0.15); return `<path d="M${x - w * 0.018} ${h * 0.5} Q${x} ${h * 0.6} ${x + w * 0.018} ${h * 0.5} Z" fill="#ffffff" opacity=".35"/><rect x="${x - w * 0.002}" y="${h * 0.55}" width="${w * 0.004}" height="${h * 0.07}" fill="#ffffff" opacity=".4"/><ellipse cx="${x + w * 0.05}" cy="${h * 0.75}" rx="${w * 0.05}" ry="${h * 0.025}" fill="#ffffff" stroke="#d6c9b2" stroke-width="3"/>`; }).join('')}`;
  } else if (kind === 'spa') {
    body = `<defs>${grain}<linearGradient id="st" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e4dccf"/><stop offset="1" stop-color="#b8ad9c"/></linearGradient><linearGradient id="pool" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8cc6c0"/><stop offset="1" stop-color="#2b6a70"/></linearGradient></defs>
<rect width="${w}" height="${h}" fill="url(#st)"/>${Array.from({ length: 7 }, (_, i) => `<line x1="0" y1="${h * (0.08 + i * 0.07)}" x2="${w}" y2="${h * (0.08 + i * 0.07)}" stroke="#a89c89" stroke-width="2" opacity=".5"/>`).join('')}
<rect x="${w * 0.1}" y="${h * 0.55}" width="${w * 0.8}" height="${h * 0.38}" fill="url(#pool)"/>
${Array.from({ length: 26 }, () => `<ellipse cx="${w * (0.12 + r() * 0.76)}" cy="${h * (0.58 + r() * 0.33)}" rx="${w * (0.02 + r() * 0.06)}" ry="${h * 0.006}" fill="#e9fbf7" opacity="${0.2 + r() * 0.35}"/>`).join('')}
<rect x="${w * 0.08}" y="${h * 0.52}" width="${w * 0.84}" height="${h * 0.035}" fill="#d7cebf"/>
<ellipse cx="${w * 0.5}" cy="${h * 0.42}" rx="${w * 0.45}" ry="${h * 0.12}" fill="#ffffff" opacity=".35" filter="url(#b)"/>
<rect x="${w * 0.7}" y="${h * 0.18}" width="${w * 0.12}" height="${h * 0.3}" fill="#f2ede5"/><circle cx="${w * 0.2}" cy="${h * 0.38}" r="${w * 0.05}" fill="#6f8a5f"/><rect x="${w * 0.19}" y="${h * 0.4}" width="${w * 0.02}" height="${h * 0.12}" fill="#5d4a39"/>`;
  } else if (kind === 'garden') {
    body = `<defs>${grain}<linearGradient id="sk" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9ec4dc"/><stop offset="1" stop-color="#eef0e2"/></linearGradient></defs>
<rect width="${w}" height="${h}" fill="url(#sk)"/><rect y="${h * 0.42}" width="${w}" height="${h * 0.12}" fill="#4c7f9d"/><rect y="${h * 0.54}" width="${w}" height="${h * 0.46}" fill="#6d7f4c"/>
${Array.from({ length: 12 }, (_, i) => { const x = w * (0.04 + i * 0.085 + r() * 0.03), y = h * (0.5 + r() * 0.25), s = w * (0.05 + r() * 0.04); return `<rect x="${x - s * 0.06}" y="${y}" width="${s * 0.12}" height="${h * 0.2}" fill="#4a3a2a"/><circle cx="${x}" cy="${y}" r="${s}" fill="#3f5d2e"/>${Array.from({ length: 6 }, () => `<circle cx="${x + (r() - 0.5) * s * 1.4}" cy="${y + (r() - 0.5) * s * 1.2}" r="${s * 0.09}" fill="#f2cf3e"/>`).join('')}`; }).join('')}
<g stroke="#efe6d3" stroke-width="${w * 0.008}">${Array.from({ length: 6 }, (_, i) => `<line x1="${w * (0.05 + i * 0.18)}" y1="${h * 0.05}" x2="${w * (0.05 + i * 0.18)}" y2="${h * 0.9}"/>`).join('')}<line x1="0" y1="${h * 0.06}" x2="${w}" y2="${h * 0.06}"/></g>`;
  } else if (kind === 'clinic') {
    const tint = ['#7fa7a0', '#9bb3c9', '#b7a98d'][seed % 3];
    body = `<defs>${grain}<linearGradient id="csky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#cfe3ea"/><stop offset="1" stop-color="#f3efe6"/></linearGradient></defs>
<rect width="${w}" height="${h}" fill="url(#csky)"/><rect y="${h * 0.8}" width="${w}" height="${h * 0.2}" fill="#9a9a8c"/>
<rect x="${w * 0.12}" y="${h * 0.3}" width="${w * 0.76}" height="${h * 0.5}" fill="#f4f1ea"/><rect x="${w * 0.12}" y="${h * 0.26}" width="${w * 0.76}" height="${h * 0.05}" fill="${tint}"/>
${Array.from({ length: 10 }, (_, i) => `<rect x="${w * (0.16 + (i % 5) * 0.145)}" y="${h * (i < 5 ? 0.36 : 0.52)}" width="${w * 0.09}" height="${h * 0.1}" fill="#a9c6d3" stroke="#dcd6c8" stroke-width="${w * 0.004}"/>`).join('')}
<rect x="${w * 0.44}" y="${h * 0.62}" width="${w * 0.12}" height="${h * 0.18}" fill="${tint}"/><rect x="${w * 0.47}" y="${h * 0.66}" width="${w * 0.06}" height="${h * 0.14}" fill="#dfeef2"/>
<g transform="translate(${w * 0.5} ${h * 0.215})"><rect x="${-w * 0.012}" y="${-h * 0.04}" width="${w * 0.024}" height="${h * 0.08}" fill="#ffffff"/><rect x="${-h * 0.04}" y="${-w * 0.012}" width="${h * 0.08}" height="${w * 0.024}" fill="#ffffff"/></g>
${Array.from({ length: 5 }, (_, i) => `<circle cx="${w * (0.05 + i * 0.22)}" cy="${h * 0.78}" r="${w * (0.03 + r() * 0.02)}" fill="#5f7d4f"/>`).join('')}`;
  } else if (kind === 'portrait') {
    const skin = ['#8d5a3b', '#e0b08f', '#c68a62', '#5a3a28'][seed % 4], hair = ['#1d1612', '#4a3020', '#2b2b2b', '#6b4a2b'][seed % 4];
    body = `<defs>${grain}<linearGradient id="pbg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#dfe8e4"/><stop offset="1" stop-color="#b9cbc6"/></linearGradient></defs>
<rect width="${w}" height="${h}" fill="url(#pbg)"/>
<path d="M${w * 0.12} ${h} C ${w * 0.14} ${h * 0.72}, ${w * 0.3} ${h * 0.64}, ${w * 0.5} ${h * 0.64} S ${w * 0.86} ${h * 0.72}, ${w * 0.88} ${h} Z" fill="#fbfbf8"/>
<path d="M${w * 0.42} ${h * 0.64} L${w * 0.5} ${h * 0.8} L${w * 0.58} ${h * 0.64} Z" fill="#7aa6a0"/>
<rect x="${w * 0.45}" y="${h * 0.52}" width="${w * 0.1}" height="${h * 0.13}" fill="${skin}"/>
<ellipse cx="${w * 0.5}" cy="${h * 0.4}" rx="${w * 0.15}" ry="${h * 0.16}" fill="${skin}"/>
<path d="M${w * 0.35} ${h * 0.4} C ${w * 0.33} ${h * 0.18}, ${w * 0.67} ${h * 0.18}, ${w * 0.65} ${h * 0.4} C ${w * 0.6} ${h * 0.28}, ${w * 0.42} ${h * 0.28}, ${w * 0.35} ${h * 0.4} Z" fill="${hair}"/>
<path d="M${w * 0.4} ${h * 0.7} q ${w * 0.03} ${h * 0.12} ${w * 0.1} ${h * 0.12}" stroke="#555" stroke-width="${w * 0.006}" fill="none"/>`;
  } else { // 'map'
    body = `<defs>${grain}</defs><rect width="${w}" height="${h}" fill="#bcd6df"/><path d="M0 ${h * 0.25} C ${w * 0.25} ${h * 0.35}, ${w * 0.4} ${h * 0.2}, ${w * 0.6} ${h * 0.45} S ${w * 0.85} ${h * 0.55}, ${w} ${h * 0.5} L ${w} 0 L 0 0 Z" fill="#ece5d4"/>
<g stroke="#ffffff" stroke-width="${w * 0.006}" fill="none" opacity=".9"><path d="M0 ${h * 0.15} C ${w * 0.3} ${h * 0.22}, ${w * 0.5} ${h * 0.12}, ${w} ${h * 0.3}"/><path d="M${w * 0.3} 0 L${w * 0.42} ${h * 0.3}"/><path d="M${w * 0.7} 0 C ${w * 0.66} ${h * 0.2}, ${w * 0.74} ${h * 0.3}, ${w * 0.72} ${h * 0.45}"/></g>
<g fill="#cfd9b8">${Array.from({ length: 8 }, () => `<circle cx="${w * r()}" cy="${h * 0.2 * r()}" r="${w * (0.02 + r() * 0.03)}"/>`).join('')}</g>
<circle cx="${w * 0.58}" cy="${h * 0.36}" r="${w * 0.03}" fill="#7a5a22" opacity=".25"/><circle cx="${w * 0.58}" cy="${h * 0.36}" r="${w * 0.012}" fill="#7a5a22" stroke="#fff" stroke-width="${w * 0.004}"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}${grainRect}</svg>`;
}
export async function placeholderPhoto(file, kind, { width = 2400, height = 1600, seed = 7 } = {}) {
  const sharp = await loadSharp();
  if (!sharp) throw new Error('sharp is needed to make placeholder photos');
  mkdirSync(dirname(file), { recursive: true });
  await sharp(Buffer.from(sceneSvg(kind, width, height, seed))).jpeg({ quality: 86, mozjpeg: true }).toFile(file);
  return file;
}

// ── a complete default spec from a few facts (no model) ─────────────────────────────────────────────────────────────
// Round 24: the starter specs' drawings are placeholder art like a brief's (image.art): decorative on the page (alt=""),
// never the share image, and counted by the Review list's "no real photos yet" line.
function markStarterArt(spec) {
  const walk = v => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!isObj(v)) return;
    if (typeof v.src === 'string' && v.alt && !v.art && /\.(jpe?g|png|webp)$/i.test(v.src)) v.art = `starter:${v.src}`;
    for (const x of Object.values(v)) if (x && typeof x === 'object') walk(x);
  };
  walk(spec);
  return spec;
}
export async function defaultHotelSpec({ name, city = '', tagline, bookingUrl = 'https://booking.example.com/availability', baseUrl = 'https://www.example.com', imageDir }) {
  if (!imageDir) throw new Error('imageDir is required (placeholder photos are written there)');
  // brief-aware art (site-art.js): a house by the sea, each picture with its own seed
  const shot = async (n, subject, seed) => (await artPhoto(join(imageDir, `${n}.jpg`), { subject, setting: 'coastal', season: 'summer', seed }), `${n}.jpg`);
  const img = { hero: await shot('hero', 'hero', 3), room: await shot('room', 'room', 5), suite: await shot('suite', 'suite', 9), dining: await shot('dining', 'dining', 11), spa: await shot('spa', 'spa', 13) };
  const alt = (en) => ({ en });
  return markStarterArt({
    brand: { name, tagline: tagline || `A quiet house by the sea${city ? ' in ' + city : ''}.`, subline: city, description: `${name} is a small hotel${city ? ' in ' + city : ''}.` },
    locales: ['en'], baseUrl, booking: { engineUrl: bookingUrl },
    contact: { address: { city } },
    pages: [
      { id: 'home', title: name, description: `${name}${city ? ', ' + city : ''}: rooms, dining and spa. Book direct for the best rate.`, sections: [
        { type: 'hero', title: tagline || name, image: { src: img.hero, alt: alt('Placeholder image: the hotel facade at dusk above the sea') }, cta: { label: 'Check availability' } },
        { type: 'cards', schema: 'rooms', title: 'Rooms and suites', items: [
          { title: 'Classic room', text: 'Calm, light and quiet.', image: { src: img.room, alt: alt('Placeholder image: a bright bedroom with linen and a tall window') } },
          { title: 'Sea suite', text: 'A sitting room and a view of the water.', image: { src: img.suite, alt: alt('Placeholder image: a suite with a window onto the sea') } }] },
        { type: 'gallery', title: 'The house', items: [{ image: { src: img.dining, alt: alt('Placeholder image: a candle-lit dining room') } }, { image: { src: img.spa, alt: alt('Placeholder image: an indoor pool in pale stone') } }] }] },
      { id: 'book', title: 'Book', description: `Check availability and book your stay at ${name}.`, sections: [{ type: 'hero', title: 'Book your stay' }, { type: 'booking', title: 'Choose your dates' }] },
    ],
  });
}

// A clinic group's starter: English + Spanish, two clinics, two providers, a POST request form with a notice and no
// free-text medical field. Every string a patient sees exists in both languages; edit it in the CMS afterwards.
export async function defaultClinicSpec({ name, city = 'Springfield', region = '', requestUrl = 'https://scheduling.example.com/request', baseUrl = 'https://www.example.com', imageDir, phone = '+1 555 010 0000', email = 'appointments@example.com' }) {
  if (!imageDir) throw new Error('imageDir is required (placeholder images are written there)');
  if (!name) throw new Error('name is required');
  // brief-aware art (site-art.js): each clinic its own drawing; clinicians get abstract initials, never a drawn face
  const shot = async (n, subject, setting, seed, { width = 2400, height = 1600, initials } = {}) => (await artPhoto(join(imageDir, `${n}.jpg`), { subject, setting, season: 'summer', seed, w: width, h: height, initials }), `${n}.jpg`);
  const img = { hero: await shot('hero', 'clinic', 'suburban-clinic', 1), north: await shot('clinic-north', 'clinic', 'urban-clinic', 2, { width: 1600, height: 1200 }), south: await shot('clinic-south', 'clinic', 'suburban-clinic', 3, { width: 1600, height: 1200 }), p1: await shot('provider-1', 'avatar', 'suburban-clinic', 4, { width: 960, height: 1200, initials: 'AR' }), p2: await shot('provider-2', 'avatar', 'suburban-clinic', 5, { width: 960, height: 1200, initials: 'SC' }) };
  const L = (en, es) => ({ en, es });
  const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const notice = L('Please do not include symptoms, diagnoses or other medical details. We use what you send only to arrange your visit, and our scheduling team replies within one working day. In an emergency, call 911.',
    'No incluya síntomas, diagnósticos ni otros datos médicos. Usamos lo que envía solo para organizar su visita; nuestro equipo de citas responde en un día hábil. En caso de emergencia, llame al 911.');
  return markStarterArt({
    brand: { name, schemaType: 'MedicalOrganization', subline: L('Family clinics', 'Clínicas familiares'), tagline: L(`Care close to home in ${city}.`, `Atención cerca de casa en ${city}.`), description: L(`${name} runs family clinics in ${city}.`, `${name} tiene clínicas familiares en ${city}.`) },
    copy: { industry: 'healthcare', voice: 'plain, warm and reassuring' },
    locales: [{ code: 'en', og: 'en_US' }, { code: 'es', og: 'es_US' }], baseUrl,
    palette: { bg: '#f7f8f6', surface: '#e9efed', text: '#14211f', muted: '#4a5a57', accent: '#1f6f66', onAccent: '#ffffff', dark: '#12302c', onDark: '#f2f6f5', mutedOnDark: '#b9ccc8', accentOnDark: '#8fd3c8', line: '#6f7f7c' },
    contact: { phone, email, address: { street: '100 Main Street', city, region, postalCode: '00000', country: 'US', countryName: L('United States', 'Estados Unidos') } },
    pages: [
      { id: 'home', title: L(name, name), description: L(`${name}: family clinics in ${city}. Find a clinic, meet our clinicians and request an appointment.`, `${name}: clínicas familiares en ${city}. Busque una clínica, conozca a nuestros profesionales y pida una cita.`), sections: [
        { type: 'hero', title: L('Care close to home', 'Atención cerca de casa'), text: L('Family medicine and pediatrics, in English and Spanish.', 'Medicina familiar y pediatría, en inglés y en español.'), image: { src: img.hero, alt: L('Placeholder illustration of a clinic building', 'Ilustración provisional de un edificio de clínica') }, cta: { label: L('Request an appointment', 'Pedir una cita') } },
        { type: 'intro', title: L('One team, two clinics', 'Un equipo, dos clínicas'), text: L('Your record follows you between our clinics, so you can visit whichever is closest.', 'Su expediente le acompaña entre nuestras clínicas, así que puede ir a la que le quede más cerca.'), cta: { page: 'clinics', label: L('Find a clinic', 'Buscar una clínica') } }] },
      { id: 'clinics', slug: L('find-a-clinic', 'buscar-clinica'), title: L('Find a clinic', 'Buscar una clínica'), description: L(`Addresses, opening hours and services of every ${name} clinic in ${city}.`, `Direcciones, horarios y servicios de todas las clínicas de ${name} en ${city}.`), sections: [
        { type: 'hero', title: L('Find a clinic', 'Buscar una clínica') },
        { type: 'clinicFinder', title: L('Our clinics', 'Nuestras clínicas'), items: [
          { id: 'north', name: L(`${name} North`, `${name} Norte`), address: { street: '100 Main Street', city, region, postalCode: '00000', country: 'US' }, phone, hours: [{ days: weekdays, opens: '08:00', closes: '18:00' }, { days: ['Saturday'], opens: '09:00', closes: '13:00' }], services: [L('Family medicine', 'Medicina familiar'), L('Vaccinations', 'Vacunas')], schemaSpecialties: ['PrimaryCare'], image: { src: img.north, alt: L('Placeholder illustration of the North clinic', 'Ilustración provisional de la clínica Norte') }, cta: { label: L('Request an appointment here', 'Pedir cita aquí') } },
          { id: 'south', name: L(`${name} South`, `${name} Sur`), address: { street: '20 Park Avenue', city, region, postalCode: '00000', country: 'US' }, phone, hours: [{ days: weekdays, opens: '09:00', closes: '17:00' }], services: [L('Pediatrics', 'Pediatría'), L('Vaccinations', 'Vacunas')], schemaSpecialties: ['Pediatric'], image: { src: img.south, alt: L('Placeholder illustration of the South clinic', 'Ilustración provisional de la clínica Sur') }, cta: { label: L('Request an appointment here', 'Pedir cita aquí') } }] }] },
      { id: 'providers', slug: L('our-clinicians', 'profesionales'), title: L('Our clinicians', 'Nuestros profesionales'), description: L(`Meet the doctors and nurse practitioners of ${name}: specialties, languages and clinics.`, `Conozca a los médicos y enfermeros de ${name}: especialidades, idiomas y clínicas.`), sections: [
        { type: 'hero', title: L('Our clinicians', 'Nuestros profesionales') },
        { type: 'providers', title: L('Meet the team', 'Conozca al equipo'), items: [
          { id: 'dr-rivera', name: 'Dr. Ana Rivera', credentials: 'MD', specialties: [L('Family medicine', 'Medicina familiar')], schemaSpecialties: ['PrimaryCare'], languages: ['en', 'es'], clinic: 'north', acceptingNewPatients: true, bio: L('Family physician with a special interest in preventive care.', 'Médica de familia con especial interés en la prevención.'), image: { src: img.p1, alt: L('Placeholder image: the initials of Dr. Ana Rivera', 'Imagen provisional: las iniciales de la Dra. Ana Rivera') }, cta: { label: L('Request a visit with Dr. Rivera', 'Pedir cita con la Dra. Rivera') } },
          { id: 'dr-cole', name: 'Dr. Sam Cole', credentials: 'MD', specialties: [L('Pediatrics', 'Pediatría')], schemaSpecialties: ['Pediatric'], languages: ['en'], clinic: 'south', bio: L('Pediatrician caring for children from birth to 18.', 'Pediatra que atiende a niños desde el nacimiento hasta los 18 años.'), image: { src: img.p2, alt: L('Placeholder image: the initials of Dr. Sam Cole', 'Imagen provisional: las iniciales del Dr. Sam Cole') }, cta: { label: L('Request a visit with Dr. Cole', 'Pedir cita con el Dr. Cole') } }] }] },
      { id: 'request', slug: L('request-an-appointment', 'pedir-una-cita'), title: L('Request an appointment', 'Pedir una cita'), description: L(`Ask ${name} for an appointment. We reply within one working day.`, `Pida una cita a ${name}. Respondemos en un día hábil.`), sections: [
        { type: 'hero', title: L('Request an appointment', 'Pedir una cita') },
        { type: 'requestForm', title: L('Tell us how to reach you', 'Díganos cómo contactarle'), action: requestUrl, fields: ['name', 'phone', 'email', 'contactMethod', 'clinic', 'provider', 'visitType', 'preferredDate', 'preferredTime'], notice }] },
    ],
  });
}

// ── quality gate ────────────────────────────────────────────────────────────────────────────────────────────────────
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.xml': 'application/xml; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.avif': 'image/avif', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };

// Ephemeral static server on 127.0.0.1 with gzip, cache headers and a 404 page. rewriteFrom → the absolute site URL
// in HTML/XML/TXT is rewritten to this server's origin so canonical/hreflang/sitemap are checked as same-origin.
export function serveStatic(dir, { rewriteFrom } = {}) {
  return new Promise((ok, fail) => {
    let origin = '';
    const server = createServer((req, res) => {
      try {
        const u = new URL(req.url, 'http://x');
        let f = join(dir, decodeURIComponent(u.pathname));
        if (!resolve(f).startsWith(resolve(dir))) { res.writeHead(403); return res.end(); }
        if (existsSync(f) && statSync(f).isDirectory()) {
          if (!u.pathname.endsWith('/')) { res.writeHead(301, { Location: u.pathname + '/' }); return res.end(); }
          f = join(f, 'index.html');
        }
        let status = 200;
        if (!existsSync(f)) { status = 404; f = join(dir, '404.html'); if (!existsSync(f)) { res.writeHead(404); return res.end('not found'); } }
        const ext = extname(f).toLowerCase();
        let body = readFileSync(f);
        if (rewriteFrom && ['.html', '.xml', '.txt'].includes(ext)) body = Buffer.from(body.toString('utf8').split(rewriteFrom).join(origin));
        const headers = { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': u.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' };
        if (/gzip/.test(req.headers['accept-encoding'] || '') && /text|json|xml|svg|javascript/.test(headers['Content-Type'])) { body = gzipSync(body); headers['Content-Encoding'] = 'gzip'; headers.Vary = 'Accept-Encoding'; }
        headers['Content-Length'] = body.length;
        res.writeHead(status, headers);
        res.end(req.method === 'HEAD' ? undefined : body);
      } catch (e) { res.writeHead(500); res.end(String(e.message)); }
    });
    server.on('error', fail);
    server.listen(0, '127.0.0.1', () => { origin = `http://127.0.0.1:${server.address().port}`; ok({ origin, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }) }); });
  });
}

export const GATE_THRESHOLDS = { performance: 95, accessibility: 95, 'best-practices': 95, seo: 95 };

/** Only performance depends on machine load; a performance score under its threshold earns two more runs. */
export const needsLighthouseRetry = (scores, thresholds = GATE_THRESHOLDS) => thresholds.performance != null && scores.performance < thresholds.performance;
/** Per-category median of several Lighthouse runs (the lower middle value for an even count). */
export function medianScores(runs) {
  const keys = [...new Set(runs.flatMap(r => Object.keys(r)))];
  return Object.fromEntries(keys.map(k => { const v = runs.map(r => r[k]).filter(x => typeof x === 'number').sort((a, b) => a - b); return [k, v[Math.floor((v.length - 1) / 2)]]; }));
}

/**
 * The pages the quality gate checks: every page of the site, except old-slug redirect pages (data-alias) and, round 23,
 * all but a sample of the location pages (data-location): they are one template filled with each place's facts, so
 * LOCATION_SAMPLE per language stand for the rest (R23: 480 Nigerian location pages would add an hour of axe and
 * Lighthouse runs). Returns { pages, location (the sampled ones), locationTotal }.
 */
export const LOCATION_SAMPLE = 2;
export function gatePages(dir) {
  const pages = [], location = [], per = new Map();
  let locationTotal = 0;
  for (const f of listHtml(dir)) {
    if (basename(f) === '404.html') continue;
    const head = readFileSync(f, 'utf8').slice(0, 400);
    // round 20 review: an old-slug redirect page (data-alias) is not a page of the site; it only forwards to one
    if (/^<!doctype html>\s*<html[^>]*\sdata-alias[\s>]/i.test(head)) continue;
    const url = '/' + relative(dir, f).split(sep).join('/').replace(/index\.html$/, '');
    if (/^<!doctype html>\s*<html[^>]*\sdata-location[\s=>]/i.test(head)) {
      locationTotal++;
      const lang = url.split('/')[1], n = per.get(lang) || 0;
      if (n >= LOCATION_SAMPLE) continue;
      per.set(lang, n + 1); location.push(url);
    }
    pages.push(url);
  }
  return { pages, location, locationTotal };
}
function sitePages(dir) { return gatePages(dir).pages; }

async function launchBrowser() {
  const puppeteer = (await import('puppeteer')).default;
  // the sandbox stays on; off only with the explicit CHANDRA_BROWSER_NO_SANDBOX=1 opt-in (server/browser/sandbox-flags.js)
  return puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
}

// ── layout check: no two visible boxes in the header or footer overlap (round 4: Meridian's footer brand ran over the
// "Address" heading at 1440 px). Runs in a real browser at each width; an element and its own descendants never count.
export const LAYOUT_WIDTHS = [1440, 1024, 390];
function overlapsInPage() {
  const out = [];
  for (const root of document.querySelectorAll('header.site-header, footer.site-footer')) {
    const els = [...root.querySelectorAll('a, b, span, h2, h3, p, address, button, li, img, svg, input, select, nav')].filter(e => {
      if (e.closest('.sr')) return false;
      const s = getComputedStyle(e);
      if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
      const r = e.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && e.getClientRects().length > 0;
    });
    const name = e => `${e.tagName.toLowerCase()}${e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\s+/).join('.') : ''} "${(e.textContent || '').trim().slice(0, 30)}"`;
    for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) {
      const a = els[i], b = els[j];
      if (a.contains(b) || b.contains(a)) continue;
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left), h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (w > 2 && h > 2) out.push(`${root.tagName.toLowerCase()}: ${name(a)} overlaps ${name(b)} by ${Math.round(w)}×${Math.round(h)} px`);
    }
    if (root.scrollWidth > root.clientWidth + 1) out.push(`${root.tagName.toLowerCase()}: content is ${root.scrollWidth - root.clientWidth} px wider than the ${root.tagName.toLowerCase()}`);
  }
  return out;
}
/**
 * With JavaScript ON and nothing scrolled: every section, heading, paragraph and list item in <main> must already be
 * visible (round 5: reveal-on-scroll left blank bands in full-page captures). Off-screen helpers (.sr, .hp) and
 * closed <details> content do not count.
 */
export function hiddenAtLoad() {
  return [...document.querySelectorAll('main section, main [data-reveal], main h1, main h2, main h3, main p, main li, main img')].filter(e => {
    if (e.closest('.sr, .hp, details:not([open]) > :not(summary), [hidden]')) return false;
    for (let n = e; n && n !== document.body; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.visibility === 'hidden' || Number(s.opacity) < 0.99) return true;
    }
    return false;
  }).map(e => `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''} "${(e.textContent || e.getAttribute('alt') || '').trim().slice(0, 30)}"`);
}
/** In the page: is the Menu button showing, and how many main-nav links are on screen (inside the viewport, visible)? */
export function navInPage() {
  const vis = e => { if (!e) return false; const s = getComputedStyle(e); if (s.display === 'none' || s.visibility === 'hidden') return false; const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && r.right <= innerWidth + 1 && r.left >= -1; };
  const links = [...document.querySelectorAll('#site-nav nav:first-child a')];
  return { menuButton: vis(document.querySelector('[data-nav-toggle]')), links: links.length, visibleLinks: links.filter(vis).length, mode: document.querySelector('.site-header')?.classList.contains('nav-compact') ? 'compact' : document.querySelector('.site-header')?.classList.contains('nav-stack') ? 'stack' : 'css' };
}
/** Header/footer overlap check over pages × widths with an open browser; returns [{ page, width, overlaps }]. */
async function layoutRuns(browser, origin, pages, widths = LAYOUT_WIDTHS) {
  const runs = [];
  for (const p of pages) for (const w of widths) {
    const tab = await browser.newPage();
    await tab.setViewport({ width: w, height: 900, deviceScaleFactor: 1 });
    await tab.goto(origin + p, { waitUntil: 'load' });
    await tab.evaluate(() => document.fonts && document.fonts.ready);
    runs.push({ page: p, width: w, overlaps: await tab.evaluate(overlapsInPage), hidden: await tab.evaluate(hiddenAtLoad), nav: await tab.evaluate(navInPage) });
    await tab.close();
  }
  return runs;
}
/** Stand-alone layout check of a built site folder (the gate runs the same check). */
export async function checkLayout(outDir, { pages, widths = LAYOUT_WIDTHS, baseUrl } = {}) {
  outDir = resolve(outDir);
  if (!baseUrl) { try { baseUrl = JSON.parse(readFileSync(join(outDir, 'site.json'), 'utf8')).spec?.baseUrl?.replace(/\/+$/, ''); } catch { /* no site.json */ } }
  const srv = await serveStatic(outDir, { rewriteFrom: baseUrl });
  let browser;
  try { browser = await launchBrowser(); return await layoutRuns(browser, srv.origin, pages || sitePages(outDir), widths); }
  finally { if (browser) await browser.close().catch(() => {}); await srv.close(); }
}

// options: lighthouse (true), axe (true), layout (true: header/footer overlap at LAYOUT_WIDTHS), pages (all),
// lighthousePages (all), thresholds, baseUrl (from site.json)
/**
 * Round 20 review: the widths at which the gate checks that no page scrolls sideways. Round 24: 320 CSS px too, the
 * reflow width of WCAG 1.4.10 (R24: a Tamil request heading made every Tamil page 351 px wide at 320 px; the gate
 * measured 375 and 1280 only and reported no overflow).
 */
export const OVERFLOW_WIDTHS = [320, 375, 1280];
export async function runQualityGate(outDir, { lighthouse: runLh = true, axe: runAxe = true, layout: runLayout = true, overflow: runOverflow = true, overflowWidths = OVERFLOW_WIDTHS, pages, lighthousePages, thresholds = GATE_THRESHOLDS, baseUrl, log = () => {}, retryPauseMs = 15_000 } = {}) {
  outDir = resolve(outDir);
  if (!baseUrl) { try { baseUrl = JSON.parse(readFileSync(join(outDir, 'site.json'), 'utf8')).spec?.baseUrl?.replace(/\/+$/, ''); } catch { /* no site.json */ } }
  // round 20 review: a page named by its old slug (a redirect page, data-alias) is checked as the page it forwards to
  const unalias = p => {
    try {
      const html = readFileSync(join(outDir, decodeURIComponent(p), 'index.html'), 'utf8').slice(0, 1200);
      const to = /\sdata-alias[\s>]/.test(html) && /http-equiv="refresh" content="0; url=([^"]+)"/.exec(html)?.[1];
      return to ? posix.normalize(posix.join(p, to)) : p;
    } catch { return p; }
  };
  const gp = pages ? null : gatePages(outDir);
  const all = pages ? [...new Set(pages.map(unalias))] : gp.pages;
  const srv = await serveStatic(outDir, { rewriteFrom: baseUrl });
  const result = { ok: false, origin: srv.origin, rewrittenFrom: baseUrl || null, thresholds, pages: all, ...(gp?.locationTotal ? { locationPages: { total: gp.locationTotal, checked: gp.location } } : {}), axe: null, noJs: null, lighthouse: null, failures: [], at: new Date().toISOString() };
  // round 8: every claim on the site comes from the brief or is a marked sample (claimProblems; site.json holds the spec)
  try { const built = JSON.parse(readFileSync(join(outDir, 'site.json'), 'utf8')).spec; result.claims = claimProblems(built); for (const c of result.claims) result.failures.push(`claim not in the brief: ${c}`); } catch { result.claims = null; }
  let browser;
  try {
    browser = await launchBrowser();
    if (runAxe) {
      const axeSource = (await import('axe-core')).default.source;
      const perPage = [];
      for (const p of all) {
        const tab = await browser.newPage();
        await tab.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
        await tab.goto(srv.origin + p, { waitUntil: 'networkidle0' });
        // reveal everything first, so contrast is judged on the final state rather than mid-animation
        await tab.evaluate(() => document.querySelectorAll('.pre').forEach(e => e.classList.add('in')));
        await new Promise(r => setTimeout(r, 1100));
        await tab.evaluate(axeSource);
        const r = await tab.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] }, resultTypes: ['violations'] }));
        perPage.push({ page: p, violations: r.violations.map(v => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length, sample: v.nodes[0]?.target?.join(' ') })) });
        await tab.close();
      }
      const vs = perPage.flatMap(x => x.violations.map(v => ({ ...v, page: x.page })));
      result.axe = { pages: perPage.length, violations: vs.length, serious: vs.filter(v => v.impact === 'serious').length, critical: vs.filter(v => v.impact === 'critical').length, moderate: vs.filter(v => v.impact === 'moderate').length, minor: vs.filter(v => v.impact === 'minor').length, list: vs };
      for (const v of vs.filter(v => v.impact === 'serious' || v.impact === 'critical')) result.failures.push(`axe ${v.impact}: ${v.id} on ${v.page} (${v.help})`);
      log(`axe: ${vs.length} violation(s) on ${perPage.length} page(s)`);

      // content must be readable with JavaScript off: every section in <main> visible, nothing at opacity 0
      const nj = [];
      for (const p of all) {
        const tab = await browser.newPage();
        await tab.setJavaScriptEnabled(false);
        await tab.goto(srv.origin + p, { waitUntil: 'load' });
        const hidden = await tab.evaluate(() => [...document.querySelectorAll('main section, main h1, main h2, main p')].filter(e => { const s = getComputedStyle(e); return s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) < 0.99; }).length);
        nj.push({ page: p, hidden });
        if (hidden) result.failures.push(`no-JS: ${hidden} element(s) hidden on ${p}`);
        await tab.close();
      }
      result.noJs = nj;
    }
    if (runLayout) {
      const runs = await layoutRuns(browser, srv.origin, all);
      result.layout = { widths: LAYOUT_WIDTHS, pages: all.length, overlaps: runs.reduce((n, r) => n + r.overlaps.length, 0), list: runs.filter(r => r.overlaps.length) };
      for (const r of result.layout.list) result.failures.push(`layout at ${r.width} px on ${r.page}: ${r.overlaps.slice(0, 3).join('; ')}`);
      const hiddenRuns = runs.filter(r => r.hidden.length);
      result.hiddenAtLoad = { count: hiddenRuns.reduce((n, r) => n + r.hidden.length, 0), list: hiddenRuns.map(r => ({ page: r.page, width: r.width, hidden: r.hidden.slice(0, 10) })) };
      // round 6: at desktop widths (>= 1024 px) the main navigation is on screen, not behind the Menu button
      const navRuns = runs.filter(r => r.width >= 1024 && r.nav && (r.nav.menuButton || r.nav.visibleLinks < r.nav.links));
      result.desktopNav = { hiddenOn: navRuns.map(r => ({ page: r.page, width: r.width, ...r.nav })) };
      for (const r of navRuns) result.failures.push(`desktop navigation hidden at ${r.width} px on ${r.page}: ${r.nav.menuButton ? 'only the Menu button shows' : `${r.nav.visibleLinks} of ${r.nav.links} links visible`}`);
      for (const r of hiddenRuns) result.failures.push(`hidden at load (JS on, unscrolled) at ${r.width} px on ${r.page}: ${r.hidden.slice(0, 3).join('; ')}`);
      log(`layout: ${result.layout.overlaps} overlap(s) over ${all.length} page(s) × ${LAYOUT_WIDTHS.length} widths`);
    }
    // round 20 review: no page may scroll sideways, in either direction, at a phone or a desktop width (R20 review: the
    // honeypot at left:-10000px made every Hebrew and Arabic request page 10,375 px wide; axe and Lighthouse passed it).
    // Every page is measured, LTR and RTL locales alike: scrollWidth must not exceed clientWidth (1 px of rounding).
    if (runOverflow) {
      const list = [];
      let checked = 0;
      for (const width of overflowWidths) {
        const tab = await browser.newPage();
        await tab.setViewport({ width, height: 900, deviceScaleFactor: 1 });
        for (const p of all) {
          await tab.goto(srv.origin + encodeURI(p), { waitUntil: 'load' });
          const m = await tab.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, dir: getComputedStyle(document.documentElement).direction }));
          checked++;
          if (m.sw > m.cw + 1) list.push({ page: p, width, ...m });
        }
        await tab.close();
      }
      result.overflow = { widths: [...overflowWidths], pages: all.length, checked, maxExcess: list.reduce((n, r) => Math.max(n, r.sw - r.cw), 0), list };
      for (const r of list) result.failures.push(`horizontal scroll at ${r.width} px on ${r.page} (${r.dir}): scrollWidth ${r.sw} > clientWidth ${r.cw}`);
      log(`overflow: ${list.length} page/width pair(s) scroll sideways (${checked} checked)`);
    }
    if (runLh) {
      const lighthouse = (await import('lighthouse')).default;
      const port = Number(new URL(browser.wsEndpoint()).port);
      const lhPages = lighthousePages || all;
      const runs = [];
      const runOnce = async p => {
        const r = await lighthouse(srv.origin + p, { port, output: 'json', logLevel: 'error', onlyCategories: Object.keys(thresholds), formFactor: 'mobile' });
        return { lhr: r.lhr, scores: Object.fromEntries(Object.keys(thresholds).map(k => [k, Math.round((r.lhr.categories[k]?.score ?? 0) * 100)])) };
      };
      for (const p of lhPages) {
        let { lhr, scores } = await runOnce(p);
        // performance depends on machine load: a failing score is re-run twice and judged on the median (2026-12-08)
        let perfRuns = null;
        if (needsLighthouseRetry(scores, thresholds)) {
          // spaced out: a load burst (a server restart beside the build, 2026-12-08) lasts longer than three back-to-back runs
          const pause = () => new Promise(r => setTimeout(r, Math.max(0, Number(retryPauseMs) || 0)));
          const more = [];
          for (let k = 0; k < 2; k++) { await pause(); more.push(await runOnce(p)); }
          perfRuns = [scores.performance, ...more.map(m => m.scores.performance)];
          scores = medianScores([scores, ...more.map(m => m.scores)]);
          log(`lighthouse ${p}: performance re-run (${perfRuns.join(', ')}) → median ${scores.performance}`);
        }
        const failing = Object.values(lhr.audits).filter(a => a.score !== null && a.score < 0.9 && a.scoreDisplayMode === 'binary').map(a => a.id);
        runs.push({ page: p, scores, lcpMs: Math.round(lhr.audits['largest-contentful-paint']?.numericValue || 0), cls: lhr.audits['cumulative-layout-shift']?.numericValue ?? null, tbtMs: Math.round(lhr.audits['total-blocking-time']?.numericValue || 0), failingAudits: failing, runWarnings: lhr.runWarnings, ...(perfRuns ? { performanceRuns: perfRuns } : {}) });
        for (const [k, min] of Object.entries(thresholds)) if (scores[k] < min) result.failures.push(`lighthouse ${k} ${scores[k]} < ${min} on ${p}${failing.length ? ` (failing: ${failing.join(', ')})` : ''}`);
        log(`lighthouse ${p}: ${JSON.stringify(scores)}`);
      }
      const min = Object.fromEntries(Object.keys(thresholds).map(k => [k, Math.min(...runs.map(r => r.scores[k]))]));
      result.lighthouse = { formFactor: 'mobile', throttling: 'simulated (Lighthouse default)', runs, min };
    }
    result.ok = result.failures.length === 0;
    return result;
  } finally {
    if (browser) await browser.close().catch(() => {});
    await srv.close();
  }
}

// Desktop and mobile full-page screenshots of the given site paths.
export async function captureScreenshots(outDir, shots, saveDir, { baseUrl } = {}) {
  outDir = resolve(outDir);
  if (!baseUrl) { try { baseUrl = JSON.parse(readFileSync(join(outDir, 'site.json'), 'utf8')).spec?.baseUrl; } catch { /* none */ } }
  const srv = await serveStatic(outDir, { rewriteFrom: baseUrl });
  const browser = await launchBrowser();
  const files = [];
  try {
    for (const { path, name } of shots) for (const [vp, view] of [['desktop', { width: 1440, height: 900, deviceScaleFactor: 1 }], ['mobile', { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }]]) {
      const tab = await browser.newPage();
      await tab.setViewport(view);
      await tab.goto(srv.origin + path, { waitUntil: 'networkidle0' });
      await tab.evaluate(() => document.querySelectorAll('.pre').forEach(e => e.classList.add('in')));
      // a full-page capture never scrolls, so lazy images would stay empty: load them all first
      await tab.evaluate(async () => { const imgs = [...document.images]; imgs.forEach(i => { i.loading = 'eager'; }); await Promise.all(imgs.map(i => i.complete ? null : new Promise(r => { i.onload = i.onerror = r; }))); });
      await new Promise(r => setTimeout(r, 1200));
      const file = join(saveDir, `${name}-${vp}.png`);
      await tab.screenshot({ path: file, fullPage: true });
      files.push(file);
      await tab.close();
    }
  } finally { await browser.close().catch(() => {}); await srv.close(); }
  return files;
}
