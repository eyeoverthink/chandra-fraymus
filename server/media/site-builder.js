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

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromiumSandboxArgs } from '../browser/sandbox-flags.js';

export class SiteBuildError extends Error {
  constructor(problems) { super(`site build failed:\n- ${problems.join('\n- ')}`); this.name = 'SiteBuildError'; this.problems = problems; }
}

// ── small helpers ─────────────────────────────────────────────────────────────────────────────────────────────────
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const slugify = s => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const paragraphs = v => (Array.isArray(v) ? v : String(v || '').split(/\n\s*\n/)).map(s => String(s).trim()).filter(Boolean);
const sha8 = buf => createHash('sha256').update(buf).digest('hex').slice(0, 8);
const jsonLd = obj => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, '\\u003c')}</script>`;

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
const UI = {
  en: { skip: 'Skip to content', menu: 'Menu', mainNav: 'Main', langNav: 'Language', footerNav: 'Footer', breadcrumb: 'Breadcrumb', home: 'Home', book: 'Book a stay', arrival: 'Arrival', departure: 'Departure', adults: 'Adults', children: 'Children', rooms: 'Rooms', roomType: 'Room or suite', anyRoom: 'Any room or suite', promo: 'Promo code (optional)', search: 'Check availability', guests: 'Guests', stay: 'Your stay', errDates: 'Your departure date must be after your arrival date.', errRequired: 'Please choose an arrival and a departure date.', bookingNote: 'You will continue to our secure reservations partner to choose a rate and confirm. No payment is taken on this page.', from: 'From', perNight: 'per night', directions: 'Get directions', openMap: 'Open the map', notFound: 'Page not found', notFoundText: 'The page you were looking for has moved or no longer exists.', backHome: 'Return to the home page', address: 'Address', contact: 'Contact', follow: 'Follow us', rights: 'All rights reserved.', phone: 'Telephone', email: 'Email', dateHint: 'Format: year-month-day', sleeps: 'Sleeps', size: 'Size' },
  fr: { skip: 'Aller au contenu', menu: 'Menu', mainNav: 'Principale', langNav: 'Langue', footerNav: 'Pied de page', breadcrumb: "Fil d'Ariane", home: 'Accueil', book: 'Réserver', arrival: 'Arrivée', departure: 'Départ', adults: 'Adultes', children: 'Enfants', rooms: 'Chambres', roomType: 'Chambre ou suite', anyRoom: 'Toutes les chambres et suites', promo: 'Code promotionnel (facultatif)', search: 'Voir les disponibilités', guests: 'Voyageurs', stay: 'Votre séjour', errDates: "La date de départ doit être postérieure à la date d'arrivée.", errRequired: "Veuillez choisir une date d'arrivée et une date de départ.", bookingNote: 'Vous serez redirigé vers notre partenaire de réservation sécurisé pour choisir un tarif et confirmer. Aucun paiement n’est demandé sur cette page.', from: 'À partir de', perNight: 'par nuit', directions: "Obtenir l'itinéraire", openMap: 'Ouvrir la carte', notFound: 'Page introuvable', notFoundText: "La page que vous cherchez a été déplacée ou n'existe plus.", backHome: "Retour à l'accueil", address: 'Adresse', contact: 'Contact', follow: 'Nous suivre', rights: 'Tous droits réservés.', phone: 'Téléphone', email: 'Courriel', dateHint: 'Format : année-mois-jour', sleeps: 'Capacité', size: 'Surface' },
};
const LOCALE_INFO = { en: ['English', 'en_GB'], fr: ['Français', 'fr_FR'], de: ['Deutsch', 'de_DE'], es: ['Español', 'es_ES'], it: ['Italiano', 'it_IT'], pt: ['Português', 'pt_PT'], nl: ['Nederlands', 'nl_NL'], ja: ['日本語', 'ja_JP'], zh: ['中文', 'zh_CN'], ar: ['العربية', 'ar_AR'], he: ['עברית', 'he_IL'] };
const RTL = new Set(['ar', 'he', 'fa', 'ur']);

// ── spec normalisation ──────────────────────────────────────────────────────────────────────────────────────────────
export const SECTION_TYPES = ['hero', 'intro', 'cards', 'gallery', 'amenities', 'testimonials', 'location', 'faq', 'booking', 'cta'];

function normaliseSpec(raw) {
  const problems = [];
  const spec = JSON.parse(JSON.stringify(raw || {}));
  if (!spec.brand?.name) problems.push('brand.name is required');
  const locales = (spec.locales?.length ? spec.locales : ['en']).map(l => {
    const code = (typeof l === 'string' ? l : l.code || '').toLowerCase();
    if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(code)) problems.push(`locale code ${JSON.stringify(code)} is not a BCP 47 language tag`);
    const [name, og] = LOCALE_INFO[code.split('-')[0]] || [code, code.replace('-', '_')];
    return { code, name: (typeof l === 'object' && l.name) || name, og: (typeof l === 'object' && l.og) || og, dir: RTL.has(code.split('-')[0]) ? 'rtl' : 'ltr' };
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
      s.id = slugify(s.id || (s.type === 'booking' ? 'booking' : s.type === 'hero' ? 'top' : s.type)) || `s${j}`;
      while (sectionIds.has(s.id)) s.id += '-' + j;
      sectionIds.add(s.id);
    });
    if ((p.sections || [])[0]?.type !== 'hero') problems.push(`page ${p.id}: the first section must be a hero (it carries the page's one h1)`);
    if ((p.sections || []).filter(s => s.type === 'hero').length > 1) problems.push(`page ${p.id}: only one hero per page (one h1 per page)`);
  });
  spec.palette = spec.palette || {};
  spec.booking = { method: 'get', params: {}, hidden: {}, maxAdults: 6, maxChildren: 4, maxRooms: 4, ...(spec.booking || {}) };
  spec.booking.params = { arrival: 'arrival', departure: 'departure', adults: 'adults', children: 'children', rooms: 'rooms', roomType: 'room', promo: 'promo', lang: 'lang', ...spec.booking.params };
  if ((spec.pages || []).some(p => (p.sections || []).some(s => s.type === 'booking'))) {
    try { const u = new URL(spec.booking.engineUrl); if (!/^https?:$/.test(u.protocol)) throw new Error(); } catch { problems.push('booking.engineUrl must be an absolute http(s) URL when a page has a booking section'); }
  }
  return { spec, problems };
}

// pick a localised value: "text" | { en: "…", fr: "…" }
function makeT(spec) {
  return (v, lang) => {
    if (v == null) return '';
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    if (isObj(v)) return v[lang] ?? v[spec.defaultLocale] ?? Object.values(v)[0] ?? '';
    return String(v);
  };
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
    for (const [k, it] of (s.items || []).entries()) visit(it?.image, `${w} item ${k}`);
  }
  return refs;
}

function altProblems(spec, refs, t) {
  const out = [];
  for (const { img, where } of refs) {
    if (typeof img === 'string') { out.push(`${where}: image ${img} has no alt text (give { src, alt } or { src, decorative: true })`); continue; }
    if (!img.src) { out.push(`${where}: image has no src`); continue; }
    if (img.decorative === true) continue;
    for (const l of spec.locales) if (!t(img.alt, l.code).trim()) out.push(`${where}: image ${img.src} has no alt text for "${l.code}"`);
  }
  return out;
}

async function processImages(spec, refs, { baseDir, outDir, allowPath, sharp }) {
  const done = new Map(), notes = [];
  const imgDir = join(outDir, 'assets', 'img');
  mkdirSync(imgDir, { recursive: true });
  for (const { img, where } of refs) {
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
      done.set(src, { width: W, height: H, variants, og: `assets/img/${ogName}` });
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
function themeCss(p, scrim, fonts = {}) {
  const display = fonts.display || '"Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua","URW Palladio L",Georgia,serif';
  const body = fonts.body || '"Avenir Next","Segoe UI","Helvetica Neue",Helvetica,Arial,system-ui,sans-serif';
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
.skip{position:absolute;left:1rem;top:-4rem;z-index:100;background:var(--dark);color:var(--on-dark);padding:.75rem 1.1rem;border-radius:2px;text-decoration:none}.skip:focus{top:1rem}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px;border-radius:1px}
.on-dark :focus-visible,.hero :focus-visible,.site-footer :focus-visible{outline-color:var(--on-dark)}
.eyebrow{font:600 .75rem/1.4 var(--body);letter-spacing:.24em;text-transform:uppercase;color:var(--accent);margin:0 0 1.25rem}
.lede{font-size:clamp(1.1rem,1.6vw,1.3rem);line-height:1.6;color:var(--muted)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:.6em;min-height:3rem;padding:.85rem 1.75rem;background:var(--accent);color:var(--on-accent);font:600 .8rem/1 var(--body);letter-spacing:.18em;text-transform:uppercase;text-decoration:none;border:1px solid var(--accent);border-radius:0;cursor:pointer;transition:background-color .25s,color .25s}
.btn:hover{background:transparent;color:var(--accent)}.btn--light{background:var(--on-dark);color:var(--dark);border-color:var(--on-dark)}.btn--light:hover{background:transparent;color:var(--on-dark)}
.link{color:var(--accent);font:600 .8rem/1.4 var(--body);letter-spacing:.16em;text-transform:uppercase;text-decoration:none;border-bottom:1px solid currentColor;padding-bottom:.2rem;display:inline-block;margin-top:.4rem}.link:hover{border-bottom-width:2px}
/* header */
.site-header{position:sticky;top:0;z-index:50;background:color-mix(in srgb,var(--bg) 94%,transparent);backdrop-filter:saturate(1.2) blur(10px);border-bottom:1px solid color-mix(in srgb,var(--line) 35%,transparent)}
.bar{display:flex;align-items:center;justify-content:space-between;gap:1.5rem;min-height:4.75rem;flex-wrap:wrap;padding-block:.5rem}
.brand{display:flex;flex-direction:column;text-decoration:none;line-height:1}.brand b{font:400 1.45rem/1 var(--display);letter-spacing:.32em;text-transform:uppercase}.brand span{font:600 .62rem/1 var(--body);letter-spacing:.3em;text-transform:uppercase;color:var(--muted);margin-top:.45rem}
.nav-panel{display:flex;align-items:center;gap:clamp(1rem,2.4vw,2.25rem);flex-wrap:wrap}
.nav-panel ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:.25rem clamp(.9rem,2vw,1.9rem)}
.nav-panel a{font:500 .78rem/1 var(--body);letter-spacing:.16em;text-transform:uppercase;text-decoration:none;padding:.9rem 0;display:inline-block}
.nav-panel a[aria-current="page"]{box-shadow:inset 0 -1px 0 currentColor}.nav-panel a:hover{color:var(--accent)}
.langs ul{gap:.9rem}.langs a{color:var(--muted)}.langs a[aria-current="true"]{color:var(--text);box-shadow:inset 0 -1px 0 currentColor}
.nav-panel .btn{min-height:2.75rem;padding:.75rem 1.2rem;color:var(--on-accent)}.nav-panel .btn:hover{color:var(--accent)}
.nav-toggle{display:none;background:none;border:1px solid var(--line);color:var(--text);font:600 .75rem/1 var(--body);letter-spacing:.2em;text-transform:uppercase;padding:.85rem 1rem;min-height:2.75rem;cursor:pointer}
@media (max-width:63.99rem){.js .nav-toggle{display:inline-flex}.js .nav-panel{display:none;width:100%;flex-direction:column;align-items:flex-start;padding:1rem 0 1.5rem;gap:1rem}.js .nav-panel.open{display:flex}.js .nav-panel ul{flex-direction:column;gap:0}.js .nav-panel a{padding:.8rem 0;font-size:.85rem}.js .langs ul{flex-direction:row;gap:1.25rem}
html:not(.js) .nav-panel{width:100%;justify-content:space-between}html:not(.js) .nav-panel>nav:first-child{width:100%;overflow-x:auto}}
/* hero */
.hero{position:relative;color:var(--on-dark);background:var(--dark);isolation:isolate;display:grid;align-items:end;min-height:min(88vh,56rem);overflow:hidden}
.hero--page{min-height:min(62vh,38rem)}.hero--plain{min-height:auto;padding-top:clamp(4rem,10vw,8rem)}
.hero__img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:-2}
.hero__scrim{position:absolute;inset:0;z-index:-1;background:linear-gradient(180deg,rgba(${scrimRgb},.18) 0%,rgba(${scrimRgb},${Math.max(0.3, scrim - 0.25).toFixed(2)}) 38%,rgba(${scrimRgb},${scrim}) 70%,rgba(${scrimRgb},${Math.min(0.96, scrim + 0.08).toFixed(2)}) 100%)}
.hero__inner{padding-block:clamp(7rem,16vh,10rem) clamp(3.5rem,9vh,6rem)}
.hero h1{max-width:16ch;margin-bottom:1.5rem}.hero .lede{color:var(--on-dark);max-width:46ch;margin-bottom:2.25rem}
.hero .eyebrow{color:var(--accent-dark)}
.crumbs ol{list-style:none;display:flex;flex-wrap:wrap;gap:.6rem;margin:0 0 2rem;padding:0;font:600 .7rem/1.4 var(--body);letter-spacing:.2em;text-transform:uppercase}
.crumbs li+li::before{content:"/";margin-right:.6rem;opacity:.7}.crumbs a{text-decoration:none}.crumbs a:hover{text-decoration:underline}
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
.loc figure{margin:0}.loc img{width:100%;aspect-ratio:4/3;object-fit:cover}.loc .actions{display:flex;flex-wrap:wrap;gap:1rem 2rem;margin-top:2rem}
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
.bform .note{font-size:.85rem;color:var(--muted);margin:0}
.cta-band{text-align:center;display:grid;justify-items:center;gap:1.5rem}.cta-band p{margin-inline:auto}
/* footer */
.site-footer{background:var(--dark);color:var(--on-dark);padding-block:clamp(4rem,9vw,7rem) 2.5rem;font-size:.95rem}
.site-footer .brand span{color:var(--muted-dark)}
.fgrid{display:grid;gap:3rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));margin-bottom:4rem}
.site-footer h2{font:600 .72rem/1.4 var(--body);letter-spacing:.22em;text-transform:uppercase;color:var(--accent-dark);margin-bottom:1.25rem}
.site-footer ul{list-style:none;margin:0;padding:0;display:grid;gap:.15rem}.site-footer ul a{display:inline-block;padding:.45rem 0;text-decoration:none}.site-footer a:hover{text-decoration:underline}
.site-footer address{font-style:normal;line-height:1.8}.site-footer .fine{border-top:1px solid color-mix(in srgb,var(--on-dark) 22%,transparent);padding-top:2rem;display:flex;flex-wrap:wrap;justify-content:space-between;gap:1rem;color:var(--muted-dark);font-size:.85rem}
.site-footer .fine p{max-width:none}
/* progressive enhancement: only with JS, only below the fold, only without reduced motion */
.js .pre{opacity:0;transform:translateY(28px)}.js .pre.in{opacity:1;transform:none;transition:opacity .9s ease,transform 1s cubic-bezier(.2,.7,.2,1)}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}.js .pre{opacity:1;transform:none}}
@media print{.site-header,.nav-toggle,.bform{display:none}.hero{color:#000;background:none}.hero__img,.hero__scrim{display:none}}`;
}

const SITE_JS = `(function(){var d=document;
var btn=d.querySelector('[data-nav-toggle]'),panel=d.getElementById('site-nav');
if(btn&&panel){var set=function(o){btn.setAttribute('aria-expanded',o?'true':'false');panel.classList.toggle('open',o)};set(false);
btn.addEventListener('click',function(){set(btn.getAttribute('aria-expanded')!=='true')});
d.addEventListener('keydown',function(e){if(e.key==='Escape'&&btn.getAttribute('aria-expanded')==='true'){set(false);btn.focus()}})}
var iso=function(x){return x.getFullYear()+'-'+String(x.getMonth()+1).padStart(2,'0')+'-'+String(x.getDate()).padStart(2,'0')};
d.querySelectorAll('form[data-booking]').forEach(function(f){var a=f.querySelector('[data-arrival]'),b=f.querySelector('[data-departure]'),msg=f.querySelector('[data-error]');if(!a||!b)return;
a.min=iso(new Date());var sync=function(){if(!a.value)return;var n=new Date(a.value+'T12:00:00');n.setDate(n.getDate()+1);b.min=iso(n);if(!b.value||b.value<=a.value)b.value=iso(n)};
a.addEventListener('change',sync);
f.addEventListener('submit',function(e){msg.textContent='';[a,b].forEach(function(x){x.removeAttribute('aria-invalid')});var bad=null,t='';
if(!a.value){bad=a;t=f.getAttribute('data-err-required')}else if(!b.value){bad=b;t=f.getAttribute('data-err-required')}else if(b.value<=a.value){bad=b;t=f.getAttribute('data-err-dates')}
if(bad){e.preventDefault();bad.setAttribute('aria-invalid','true');msg.textContent=t;bad.focus()}})});
if('IntersectionObserver' in window&&!matchMedia('(prefers-reduced-motion: reduce)').matches){var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){e.target.classList.add('in');io.unobserve(e.target)}})},{rootMargin:'0px 0px -8% 0px'});
d.querySelectorAll('[data-reveal]').forEach(function(el){if(el.getBoundingClientRect().top>innerHeight*1.05){el.classList.add('pre');io.observe(el)}})}
})();
`;

// ── page rendering ──────────────────────────────────────────────────────────────────────────────────────────────────
function render(spec, ctx) {
  const t = makeT(spec);
  const { images, palette, scrim } = ctx;
  const brand = spec.brand;
  const L = code => ({ ...UI.en, ...(UI[code.split('-')[0]] || {}), ...((spec.ui || {})[code] || {}) });
  const pageSlug = (p, lang) => p.home ? '' : slugify(t(p.slug || p.id, lang)) || p.id;
  const pagePath = (p, lang) => `${lang}/${p.home ? '' : pageSlug(p, lang) + '/'}`;   // relative to the site root
  const abs = path => `${spec.baseUrl}/${path}`;
  const byId = Object.fromEntries(spec.pages.map(p => [p.id, p]));
  const bookingPage = spec.pages.find(p => p.sections.some(s => s.type === 'booking'));

  // a page knows its depth; every link is relative so the folder works under any sub-path (e.g. /sites/<slug>/)
  const linker = fromPath => target => {
    const r = posix.relative('/' + fromPath, '/' + target);
    return r ? r + (target.endsWith('/') ? '/' : '') : './';
  };
  const imgTag = (img, lang, { sizes = '100vw', eager = false, cls = '' } = {}) => {
    const src = typeof img === 'string' ? img : img.src;
    const im = images.get(src);
    const v = im.variants;
    const mid = v.find(x => x.w >= 800) || v.at(-1);
    const alt = img.decorative ? '' : t(img.alt, lang);
    return { html: (rel) => `<img${cls ? ` class="${cls}"` : ''} src="${esc(rel(mid.path))}"${v.length > 1 ? ` srcset="${esc(v.map(x => `${rel(x.path)} ${x.w}w`).join(', '))}" sizes="${esc(sizes)}"` : ''} width="${im.width}" height="${im.height}" alt="${esc(alt)}"${eager ? ' fetchpriority="high" decoding="async"' : ' loading="lazy" decoding="async"'}>`, im };
  };
  const ctaHref = (cta, lang, rel) => {
    if (!cta) return null;
    if (cta.href) return /^#|^https?:|^mailto:|^tel:/.test(cta.href) ? cta.href : rel(cta.href);
    const target = cta.page ? byId[cta.page] : (cta.booking !== false ? bookingPage : null);
    if (!target) return null;
    const anchor = cta.anchor || (target === bookingPage && !cta.page ? 'booking' : '');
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
  // the site root is the default-locale home, canonical to /<default>/
  const rootOf = pages.find(x => x.page.home && x.lang === spec.defaultLocale);

  const renderPage = (entry, { isRoot = false } = {}) => {
    const { page: p, lang } = entry;
    const rel = linker(isRoot ? '' : entry.path);
    const ui = L(lang);
    const loc = spec.locales.find(l => l.code === lang);
    const title = t(p.title, lang);
    const brandName = t(brand.name, lang);
    const docTitle = p.home ? `${brandName} — ${t(p.metaTitle || brand.tagline || title, lang)}` : `${t(p.metaTitle || title, lang)} — ${brandName}`;
    const firstText = p.sections.map(s => t(s.text, lang)).find(Boolean) || t(brand.tagline, lang);
    const description = t(p.description, lang) || String(firstText).slice(0, 155);
    const canonical = abs(entry.path);
    const hero = p.sections[0];
    // share image: this page's hero, else the brand's og image, else the home page's hero
    const ogImg = hero.image || brand.ogImage || spec.pages[0].sections[0].image;
    const ogSrc = ogImg && images.get(typeof ogImg === 'string' ? ogImg : ogImg.src);
    const ogAlt = ogImg ? t(ogImg.alt, lang) : '';
    const alternates = spec.locales.map(l => ({ lang: l.code, href: abs(pagePath(p, l.code)) }));
    const navPages = spec.pages.filter(x => x.nav !== false);
    const contact = spec.contact || {};
    const sameAs = (spec.social || []).map(s => s.url);

    // ---- structured data
    const ld = [];
    const hotelUrl = abs(pagePath(spec.pages[0], lang));
    const hotel = {
      '@context': 'https://schema.org', '@type': brand.schemaType || 'Hotel', '@id': `${spec.baseUrl}/#hotel`, name: brandName,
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
    if (p.home || p.schema === 'hotel' || roomsSec || p.sections.some(s => s.type === 'location')) ld.push(hotel);
    if (p.home) ld.push({ '@context': 'https://schema.org', '@type': 'WebSite', name: brandName, url: hotelUrl, inLanguage: lang });
    const faqSecs = p.sections.filter(s => s.type === 'faq');
    if (faqSecs.length) ld.push({ '@context': 'https://schema.org', '@type': 'FAQPage', inLanguage: lang, mainEntity: faqSecs.flatMap(s => s.items).map(q => ({ '@type': 'Question', name: t(q.q, lang), acceptedAnswer: { '@type': 'Answer', text: paragraphs(t(q.a, lang)).join(' ') } })) });
    if (!p.home) ld.push({ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: ui.home, item: hotelUrl }, { '@type': 'ListItem', position: 2, name: title, item: canonical }] });

    // ---- head
    const head = [
      '<meta charset="utf-8">', '<meta name="viewport" content="width=device-width,initial-scale=1">',
      `<title>${esc(docTitle)}</title>`, `<meta name="description" content="${esc(description)}">`,
      `<link rel="canonical" href="${esc(canonical)}">`,
      ...alternates.map(a => `<link rel="alternate" hreflang="${a.lang}" href="${esc(a.href)}">`),
      `<link rel="alternate" hreflang="x-default" href="${esc(abs(pagePath(p, spec.defaultLocale)))}">`,
      `<meta name="robots" content="${spec.noindex ? 'noindex,nofollow' : 'index,follow,max-image-preview:large'}">`,
      `<meta name="theme-color" content="${palette.dark}">`, '<meta name="color-scheme" content="light">',
      `<meta property="og:type" content="website">`, `<meta property="og:site_name" content="${esc(brandName)}">`,
      `<meta property="og:title" content="${esc(p.home ? brandName : title)}">`, `<meta property="og:description" content="${esc(description)}">`,
      `<meta property="og:url" content="${esc(canonical)}">`, `<meta property="og:locale" content="${esc(loc.og)}">`,
      ...spec.locales.filter(l => l.code !== lang).map(l => `<meta property="og:locale:alternate" content="${esc(l.og)}">`),
      ...(ogSrc ? [`<meta property="og:image" content="${esc(abs(ogSrc.og))}">`, '<meta property="og:image:width" content="1200">', '<meta property="og:image:height" content="630">', `<meta property="og:image:alt" content="${esc(ogAlt)}">`] : []),
      `<meta name="twitter:card" content="${ogSrc ? 'summary_large_image' : 'summary'}">`, `<meta name="twitter:title" content="${esc(p.home ? brandName : title)}">`, `<meta name="twitter:description" content="${esc(description)}">`,
      ...(ogSrc ? [`<meta name="twitter:image" content="${esc(abs(ogSrc.og))}">`, `<meta name="twitter:image:alt" content="${esc(ogAlt)}">`] : []),
      ...(spec.twitter ? [`<meta name="twitter:site" content="${esc(spec.twitter)}">`] : []),
      `<link rel="icon" href="${rel('favicon.svg')}" type="image/svg+xml">`, `<link rel="apple-touch-icon" href="${rel('apple-touch-icon.png')}">`,
    ];
    if (hero.image) {
      const { im } = imgTag(hero.image, lang, { eager: true });
      if (im.variants.length > 1) head.push(`<link rel="preload" as="image" href="${esc(rel((im.variants.find(x => x.w >= 800) || im.variants.at(-1)).path))}" imagesrcset="${esc(im.variants.map(x => `${rel(x.path)} ${x.w}w`).join(', '))}" imagesizes="100vw" fetchpriority="high">`);
    }
    head.push('<script>document.documentElement.classList.add("js")</script>', `<style>${ctx.css}</style>`, ...ld.map(jsonLd));

    // ---- header
    const navItems = navPages.map(x => `<li><a href="${esc(rel(pagePath(x, lang)))}"${x === p ? ' aria-current="page"' : ''}>${esc(t(x.navLabel || x.title, lang))}</a></li>`).join('');
    const langItems = spec.locales.length > 1 ? `<nav class="langs" aria-label="${esc(ui.langNav)}"><ul>${spec.locales.map(l => `<li><a href="${esc(rel(pagePath(p, l.code)))}" hreflang="${l.code}" lang="${l.code}"${l.code === lang ? ' aria-current="true"' : ''}>${esc(l.name)}</a></li>`).join('')}</ul></nav>` : '';
    const bookHref = bookingPage ? rel(pagePath(bookingPage, lang)) + '#booking' : null;
    const header = `<a class="skip" href="#main">${esc(ui.skip)}</a>
<header class="site-header"><div class="wrap bar"><a class="brand" href="${esc(rel(pagePath(spec.pages[0], lang)))}"><b>${esc(brandName)}</b>${brand.subline ? `<span>${esc(t(brand.subline, lang))}</span>` : ''}</a>
<button class="nav-toggle" type="button" data-nav-toggle aria-controls="site-nav" aria-expanded="false">${esc(ui.menu)}</button>
<div class="nav-panel" id="site-nav"><nav aria-label="${esc(ui.mainNav)}"><ul>${navItems}</ul></nav>${langItems}${bookHref && p !== bookingPage ? `<a class="btn" href="${esc(bookHref)}">${esc(ui.book)}</a>` : ''}</div></div></header>`;

    // ---- sections
    const sectionHtml = (s, idx) => {
      const tone = s.tone === 'dark' ? ' sec--dark on-dark' : s.tone === 'surface' ? ' sec--surface' : '';
      const hid = `h-${s.id}`;
      const headBlock = (extra = '') => `<div class="head">${s.eyebrow ? `<p class="eyebrow">${esc(t(s.eyebrow, lang))}</p>` : ''}<h2 id="${hid}">${esc(t(s.title, lang))}</h2>${s.text ? paragraphs(t(s.text, lang)).map(x => `<p class="lede">${esc(x)}</p>`).join('') : ''}${extra}</div>`;
      const ctaLink = (cta, cls = 'link') => { const h = ctaHref(cta, lang, rel); return h ? `<a class="${cls}" href="${esc(h)}">${esc(t(cta.label, lang))}</a>` : ''; };
      switch (s.type) {
        case 'hero': {
          const variant = s.image ? (p.home ? 'hero--full' : 'hero--page') : 'hero--plain';
          const crumbs = p.home ? '' : `<nav class="crumbs" aria-label="${esc(ui.breadcrumb)}"><ol><li><a href="${esc(rel(pagePath(spec.pages[0], lang)))}">${esc(ui.home)}</a></li><li aria-current="page">${esc(title)}</li></ol></nav>`;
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
            const price = it.price ? `<p class="price"><small>${esc(ui.from)}</small> ${esc(new Intl.NumberFormat(lang, { style: 'currency', currency: it.price.currency || 'EUR', maximumFractionDigits: 0 }).format(it.price.from))} <small>${esc(ui.perNight)}</small></p>` : '';
            return `<li class="card">${it.image ? imgTag(it.image, lang, { sizes: '(min-width: 72rem) 24rem, (min-width: 44rem) 50vw, 100vw' }).html(rel) : ''}<h3>${esc(t(it.title, lang))}</h3>${meta.length ? `<ul class="meta">${meta.map(m => `<li>${esc(m)}</li>`).join('')}</ul>` : ''}${paragraphs(t(it.text, lang)).map(x => `<p class="muted">${esc(x)}</p>`).join('')}${price}${it.cta ? ctaLink(it.cta) : ''}</li>`;
          }).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<ul class="cards">${items}</ul>${s.cta ? `<p style="margin-top:3rem">${ctaLink(s.cta, 'btn')}</p>` : ''}</div></section>`;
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
          const a = contact.address || {};
          const geo = s.geo || contact.geo;
          const osm = geo ? `https://www.openstreetmap.org/?mlat=${geo.lat}&mlon=${geo.lng}#map=16/${geo.lat}/${geo.lng}` : null;
          const dir = geo ? `https://www.google.com/maps/dir/?api=1&destination=${geo.lat},${geo.lng}` : null;
          const routes = (s.directions || []).map(d => `<div><dt>${esc(t(d.mode, lang))}</dt><dd>${esc(t(d.text, lang))}</dd></div>`).join('');
          const fig = s.image ? `<figure>${imgTag(s.image, lang, { sizes: '(min-width: 56rem) 50vw, 100vw' }).html(rel)}</figure>` : '';
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap loc" data-reveal><div>${headBlock()}<address>${esc(t(brand.name, lang))}<br>${esc(a.street || '')}<br>${esc([a.postalCode, a.city].filter(Boolean).join(' '))}<br>${esc(t(a.countryName || a.country, lang))}</address>${routes ? `<dl>${routes}</dl>` : ''}<div class="actions">${osm ? `<a class="link" href="${esc(osm)}" rel="noopener">${esc(ui.openMap)}<span class="sr"> (OpenStreetMap)</span></a>` : ''}${dir ? `<a class="link" href="${esc(dir)}" rel="noopener">${esc(ui.directions)}<span class="sr"> (Google Maps)</span></a>` : ''}</div></div>${fig}</div></section>`;
        }
        case 'faq': {
          const items = s.items.map(it => `<details><summary>${esc(t(it.q, lang))}</summary><div class="a">${paragraphs(t(it.a, lang)).map(x => `<p>${esc(x)}</p>`).join('')}</div></details>`).join('');
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap" data-reveal>${headBlock()}<div class="faq">${items}</div></div></section>`;
        }
        case 'booking': {
          const b = spec.booking, P = b.params, fid = `bk-${s.id}`;
          const opts = (n, min, sel) => Array.from({ length: n - min + 1 }, (_, i) => i + min).map(i => `<option value="${i}"${i === sel ? ' selected' : ''}>${i}</option>`).join('');
          const roomTypes = spec.pages.flatMap(pg => pg.sections).filter(x => x.type === 'cards' && x.schema === 'rooms').flatMap(x => x.items).filter(r => r.bookingCode);
          const hidden = Object.entries(b.hidden || {}).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('') + (P.lang ? `<input type="hidden" name="${esc(P.lang)}" value="${esc(lang)}">` : '');
          const contactDl = `<dl class="stats" style="border:0;padding:0;margin-top:2rem">${contact.phone ? `<div><dt>${esc(ui.phone)}</dt><dd style="font-size:1.3rem"><a href="tel:${esc(contact.phone.replace(/\s+/g, ''))}">${esc(contact.phone)}</a></dd></div>` : ''}${contact.email ? `<div><dt>${esc(ui.email)}</dt><dd style="font-size:1.3rem"><a href="mailto:${esc(contact.email)}">${esc(contact.email)}</a></dd></div>` : ''}</dl>`;
          return `<section class="sec${tone}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap booking"><div>${headBlock()}${contactDl}</div>
<form class="bform" data-booking action="${esc(b.engineUrl)}" method="get"${b.target ? ` target="${esc(b.target)}"` : ''} aria-labelledby="${hid}" data-err-dates="${esc(ui.errDates)}" data-err-required="${esc(ui.errRequired)}">
<fieldset><legend>${esc(ui.stay)}</legend>
<div class="field"><label for="${fid}-arr">${esc(ui.arrival)}</label><input id="${fid}-arr" name="${esc(P.arrival)}" type="date" required data-arrival aria-describedby="${fid}-hint"></div>
<div class="field"><label for="${fid}-dep">${esc(ui.departure)}</label><input id="${fid}-dep" name="${esc(P.departure)}" type="date" required data-departure aria-describedby="${fid}-hint"></div>
<p class="hint" id="${fid}-hint" style="grid-column:1/-1;margin:0">${esc(ui.dateHint)}</p>
</fieldset>
<fieldset><legend>${esc(ui.guests)}</legend>
<div class="field"><label for="${fid}-ad">${esc(ui.adults)}</label><select id="${fid}-ad" name="${esc(P.adults)}">${opts(b.maxAdults, 1, 2)}</select></div>
<div class="field"><label for="${fid}-ch">${esc(ui.children)}</label><select id="${fid}-ch" name="${esc(P.children)}">${opts(b.maxChildren, 0, 0)}</select></div>
<div class="field"><label for="${fid}-rm">${esc(ui.rooms)}</label><select id="${fid}-rm" name="${esc(P.rooms)}">${opts(b.maxRooms, 1, 1)}</select></div>
</fieldset>
<fieldset>${roomTypes.length ? `<div class="field"><label for="${fid}-rt">${esc(ui.roomType)}</label><select id="${fid}-rt" name="${esc(P.roomType)}"><option value="">${esc(ui.anyRoom)}</option>${roomTypes.map(r => `<option value="${esc(r.bookingCode)}">${esc(t(r.title, lang))}</option>`).join('')}</select></div>` : ''}
<div class="field"><label for="${fid}-pc">${esc(ui.promo)}</label><input id="${fid}-pc" name="${esc(P.promo)}" type="text" autocomplete="off" maxlength="24" spellcheck="false"></div></fieldset>
${hidden}<p class="err" data-error role="alert" aria-live="assertive"></p>
<button class="btn" type="submit">${esc(ui.search)}</button><p class="note">${esc(t(b.note, lang) || ui.bookingNote)}</p></form></div></section>`;
        }
        case 'cta':
          return `<section class="sec${tone || ' sec--dark on-dark'}" id="${s.id}" aria-labelledby="${hid}"><div class="wrap cta-band" data-reveal>${s.eyebrow ? `<p class="eyebrow">${esc(t(s.eyebrow, lang))}</p>` : ''}<h2 id="${hid}">${esc(t(s.title, lang))}</h2>${s.text ? `<p class="lede">${esc(t(s.text, lang))}</p>` : ''}${s.cta ? ctaLink(s.cta, (s.tone || 'dark') === 'dark' ? 'btn btn--light' : 'btn') : ''}</div></section>`;
        default: return '';
      }
    };
    const main = `<main id="main" tabindex="-1">${p.sections.map(sectionHtml).join('\n')}</main>`;

    // ---- footer
    const a = contact.address || {};
    const footer = `<footer class="site-footer"><div class="wrap"><div class="fgrid">
<div><a class="brand" href="${esc(rel(pagePath(spec.pages[0], lang)))}"><b>${esc(brandName)}</b>${brand.subline ? `<span>${esc(t(brand.subline, lang))}</span>` : ''}</a>${brand.tagline ? `<p style="margin-top:1.5rem;color:var(--muted-dark)">${esc(t(brand.tagline, lang))}</p>` : ''}</div>
<div><h2>${esc(ui.address)}</h2><address>${esc(a.street || '')}<br>${esc([a.postalCode, a.city].filter(Boolean).join(' '))}<br>${esc(t(a.countryName || a.country, lang))}</address></div>
<div><h2>${esc(ui.contact)}</h2><ul>${contact.phone ? `<li><a href="tel:${esc(contact.phone.replace(/\s+/g, ''))}">${esc(contact.phone)}</a></li>` : ''}${contact.email ? `<li><a href="mailto:${esc(contact.email)}">${esc(contact.email)}</a></li>` : ''}</ul></div>
<nav aria-label="${esc(ui.footerNav)}"><h2>${esc(t(spec.footer?.exploreLabel, lang) || brandName)}</h2><ul>${navPages.map(x => `<li><a href="${esc(rel(pagePath(x, lang)))}">${esc(t(x.navLabel || x.title, lang))}</a></li>`).join('')}</ul></nav>
${(spec.social || []).length ? `<div><h2>${esc(ui.follow)}</h2><ul>${spec.social.map(s => `<li><a href="${esc(s.url)}" rel="noopener">${esc(s.label)}</a></li>`).join('')}</ul></div>` : ''}
</div><div class="fine"><p>© ${new Date().getFullYear()} ${esc(t(spec.footer?.legalName || brand.name, lang))}. ${esc(ui.rights)}</p>${spec.footer?.note ? `<p>${esc(t(spec.footer.note, lang))}</p>` : ''}</div></div></footer>`;

    return `<!doctype html>
<html lang="${lang}" dir="${loc.dir}">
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
`;
  };

  for (const e of pages) e.html = renderPage(e);
  const root = { ...rootOf, path: '', depth: 0, html: renderPage(rootOf, { isRoot: true }) };

  // ---- 404 (served at any depth by hosts, so links are root-absolute under basePath)
  const base = (spec.basePath || '/').replace(/\/?$/, '/');
  const nf = spec.locales.map(l => ({ l, ui: L(l.code) }));
  const notFound = `<!doctype html>
<html lang="${spec.defaultLocale}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(nf[0].ui.notFound)} — ${esc(t(brand.name, spec.defaultLocale))}</title><meta name="robots" content="noindex"><meta name="description" content="${esc(nf[0].ui.notFoundText)}"><style>${ctx.css}</style></head>
<body><main id="main" class="sec"><div class="wrap"><p class="eyebrow">404</p><h1 style="margin-bottom:2rem">${esc(nf[0].ui.notFound)}</h1>${nf.map(({ l, ui }) => `<div lang="${l.code}" style="margin-bottom:2rem"><p class="lede">${esc(ui.notFoundText)}</p><a class="link" href="${base}${l.code}/">${esc(ui.backHome)}</a></div>`).join('')}</div></main></body></html>
`;

  // ---- sitemap with hreflang alternates
  const today = new Date().toISOString().slice(0, 10);
  const urls = [];
  for (const p of spec.pages) for (const l of spec.locales) urls.push(`<url><loc>${esc(abs(pagePath(p, l.code)))}</loc><lastmod>${today}</lastmod>${spec.locales.map(o => `<xhtml:link rel="alternate" hreflang="${o.code}" href="${esc(abs(pagePath(p, o.code)))}"/>`).join('')}<xhtml:link rel="alternate" hreflang="x-default" href="${esc(abs(pagePath(p, spec.defaultLocale)))}"/></url>`);
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`;
  const robots = spec.noindex ? `User-agent: *\nDisallow: /\n` : `User-agent: *\nAllow: /\n\nSitemap: ${spec.baseUrl}/sitemap.xml\n`;

  return { pages, root, notFound, sitemap, robots, pagePath };
}

function faviconSvg(name, palette) {
  const letter = esc(String(name || 'A').trim()[0] || 'A').toUpperCase();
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
export async function buildSite(rawSpec, { outDir, baseDir = process.cwd(), allowPath, clean = true, contrast = 'enforce' } = {}) {
  const t0 = Date.now();
  if (!outDir) throw new Error('outDir is required');
  const { spec, problems } = normaliseSpec(rawSpec);
  if (problems.length) throw new SiteBuildError(problems);
  const t = makeT(spec);
  const refs = collectImages(spec);
  const altP = altProblems(spec, refs, t);
  if (altP.length) throw new SiteBuildError(altP);
  // copy checks: every page needs a title and description in every locale (SEO), every section a title where shown
  const copyP = [];
  for (const p of spec.pages) for (const l of spec.locales) {
    if (!t(p.title, l.code).trim()) copyP.push(`page ${p.id}: no title for "${l.code}"`);
    if (!t(p.description, l.code).trim()) copyP.push(`page ${p.id}: no meta description for "${l.code}"`);
    for (const s of p.sections) if (s.type !== 'hero' && !t(s.title, l.code).trim()) copyP.push(`page ${p.id} section ${s.id}: no title for "${l.code}" (every section has a heading)`);
  }
  if (copyP.length) throw new SiteBuildError(copyP);

  const { palette, adjustments, report: contrastReport, scrim } = enforcePalette(spec.palette, { strict: contrast === 'strict' });
  outDir = resolve(outDir);
  if (clean && existsSync(outDir)) for (const e of readdirSync(outDir)) rmSync(join(outDir, e), { recursive: true, force: true });
  mkdirSync(join(outDir, 'assets'), { recursive: true });
  const sharp = await loadSharp();
  const { images, notes } = await processImages(spec, refs, { baseDir, outDir, allowPath, sharp });
  const css = themeCss(palette, scrim, spec.fonts);
  const r = render(spec, { images, palette, scrim, css });

  const written = [];
  const put = (rel, content) => { const f = join(outDir, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, content); written.push(rel.split(sep).join('/')); };
  for (const e of r.pages) put(join(e.path, 'index.html'), e.html);
  put('index.html', r.root.html);
  put('404.html', r.notFound);
  put('sitemap.xml', r.sitemap);
  put('robots.txt', r.robots);
  put('assets/site.js', SITE_JS);
  put('favicon.svg', faviconSvg(t(spec.brand.name, spec.defaultLocale), palette));
  if (sharp) put('apple-touch-icon.png', await sharp(Buffer.from(faviconSvg(t(spec.brand.name, spec.defaultLocale), palette))).resize(180, 180).png().toBuffer());
  else notes.push('no apple-touch-icon.png (sharp unavailable)');

  const linkProblems = checkLinks(outDir, { baseUrl: spec.baseUrl });
  if (linkProblems.length) throw new SiteBuildError(linkProblems);

  const imageBytes = [...images.values()].reduce((s, im) => s + im.variants.reduce((a, v) => a + v.bytes, 0), 0);
  const report = {
    ok: true, ms: Date.now() - t0, outDir, pages: r.pages.map(e => ({ id: e.page.id, lang: e.lang, path: e.path || './' })),
    locales: spec.locales.map(l => l.code), files: written.length + images.size, images: images.size, imageBytes,
    contrast: { adjustments, report: contrastReport, heroScrim: scrim }, notes, sharp: !!sharp,
  };
  writeFileSync(join(outDir, 'site.json'), JSON.stringify({ spec: rawSpec, build: report }, null, 2));
  return report;
}

// ── optional model copy: the model may only rewrite existing strings for one locale ────────────────────────────────
// chat: async (messages) => string. Returns { spec, changed, used }. Never throws for a bad model answer.
export async function writeCopy(spec, chat, { locale, brief = '' } = {}) {
  const lang = locale || (spec.locales?.[0]?.code || spec.locales?.[0] || 'en');
  const fields = {};
  const walk = (node, path) => {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (!isObj(node)) return;
    for (const [k, v] of Object.entries(node)) {
      const pth = path ? `${path}.${k}` : k;
      if (['title', 'text', 'body', 'eyebrow', 'description', 'tagline', 'quote', 'q', 'a', 'caption', 'label'].includes(k)) {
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
      { role: 'system', content: 'You are a luxury hospitality copywriter. Rewrite the values of the JSON object you are given: same keys, same language, same facts, editorial and restrained tone, no superlatives that cannot be checked, no new facts, no prices. Keep each value within 1.5x its length. Reply with the JSON object only.' },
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
export async function defaultHotelSpec({ name, city = '', tagline, bookingUrl = 'https://booking.example.com/availability', baseUrl = 'https://www.example.com', imageDir }) {
  if (!imageDir) throw new Error('imageDir is required (placeholder photos are written there)');
  const shot = async (n, kind, seed) => (await placeholderPhoto(join(imageDir, `${n}.jpg`), kind, { seed }), `${n}.jpg`);
  const img = { hero: await shot('hero', 'coast', 3), room: await shot('room', 'room', 5), suite: await shot('suite', 'suite', 9), dining: await shot('dining', 'dining', 11), spa: await shot('spa', 'spa', 13) };
  const alt = (en) => ({ en });
  return {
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
  };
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

function sitePages(dir) {
  return listHtml(dir).filter(f => basename(f) !== '404.html').map(f => '/' + relative(dir, f).split(sep).join('/').replace(/index\.html$/, ''));
}

async function launchBrowser() {
  const puppeteer = (await import('puppeteer')).default;
  // the sandbox stays on; off only with the explicit CHANDRA_BROWSER_NO_SANDBOX=1 opt-in (server/browser/sandbox-flags.js)
  return puppeteer.launch({ headless: true, args: chromiumSandboxArgs() });
}

// options: lighthouse (true), axe (true), pages (all), lighthousePages (all), thresholds, baseUrl (from site.json)
export async function runQualityGate(outDir, { lighthouse: runLh = true, axe: runAxe = true, pages, lighthousePages, thresholds = GATE_THRESHOLDS, baseUrl, log = () => {} } = {}) {
  outDir = resolve(outDir);
  if (!baseUrl) { try { baseUrl = JSON.parse(readFileSync(join(outDir, 'site.json'), 'utf8')).spec?.baseUrl?.replace(/\/+$/, ''); } catch { /* no site.json */ } }
  const all = pages || sitePages(outDir);
  const srv = await serveStatic(outDir, { rewriteFrom: baseUrl });
  const result = { ok: false, origin: srv.origin, rewrittenFrom: baseUrl || null, thresholds, pages: all, axe: null, noJs: null, lighthouse: null, failures: [], at: new Date().toISOString() };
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
    if (runLh) {
      const lighthouse = (await import('lighthouse')).default;
      const port = Number(new URL(browser.wsEndpoint()).port);
      const lhPages = lighthousePages || all;
      const runs = [];
      for (const p of lhPages) {
        const r = await lighthouse(srv.origin + p, { port, output: 'json', logLevel: 'error', onlyCategories: Object.keys(thresholds), formFactor: 'mobile' });
        const lhr = r.lhr;
        const scores = Object.fromEntries(Object.keys(thresholds).map(k => [k, Math.round((lhr.categories[k]?.score ?? 0) * 100)]));
        const failing = Object.values(lhr.audits).filter(a => a.score !== null && a.score < 0.9 && a.scoreDisplayMode === 'binary').map(a => a.id);
        runs.push({ page: p, scores, lcpMs: Math.round(lhr.audits['largest-contentful-paint']?.numericValue || 0), cls: lhr.audits['cumulative-layout-shift']?.numericValue ?? null, tbtMs: Math.round(lhr.audits['total-blocking-time']?.numericValue || 0), failingAudits: failing, runWarnings: lhr.runWarnings });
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
