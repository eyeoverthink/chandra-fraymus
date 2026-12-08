/**
 * Site audit — SEO lint and basic accessibility checks over one HTML page (pure: no DOM, no network,
 * no browser, no model).
 *
 * Why it exists (2026-12-07, R1-16 in F:/Claude-Work/chandra-competitive/2026-12-07/PLAN.md): the page
 * builder proves a page runs and moves in a real browser, and nothing more. A page with no language,
 * no description, an image a screen reader cannot name, or grey text on grey was kept as finished.
 * This reports those things. It is a report, not a gate: the page builder writes it beside a kept page
 * and never changes what passes or fails because of it.
 *
 * What it checks (rule → severity when broken):
 *   html-lang                 <html lang> missing                                          error
 *   title / title-length      no <title>; title under 10 or over 60 characters             error / warning
 *   meta-description(-length) no description; under 50 or over 160 characters             warning / warning
 *   viewport                  no <meta name=viewport> (phones get a desktop-width page)    error
 *   canonical                 no <link rel=canonical>                                      info
 *   h1                        no h1 / more than one                                        error / warning
 *   heading-order             a heading more than one level deeper than the one before     warning
 *   img-alt                   <img> with no alt attribute (alt="" is fine: decorative)     error
 *   form-label                input/select/textarea with no label, aria-label, aria-labelledby or title  error
 *   link-name / link-text     link with no accessible name / "click here", "more"…         error / warning
 *   button-name               button with no accessible name                               error
 *   contrast                  declared text and background colours under WCAG 2.x 4.5:1
 *                             (3:1 for large text: ≥ 24px, or ≥ 18.66px bold)              error
 *   json-ld                   a <script type=application/ld+json> that is not valid JSON   error
 *
 * Contrast is checked only where both colours are written down and solid: an inline style (the
 * background may come from an ancestor's inline style) or one <style> rule that sets both. Colours
 * from variables, gradients, images, translucency or the cascade across rules are skipped, not
 * guessed — the browser check (axe-core, Round 2) is the place for those. The luminance formula is
 * the WCAG one already in flat/morph.js.
 */
import { parse } from 'parse5';
import { contrastRatio } from './flat/morph.js';

export const SEVERITIES = ['error', 'warning', 'info'];
const VAGUE_LINK = /^(click here|here|more|read more|link|this|this link|go|learn more|details)$/i;
const NAMED = { white: '#ffffff', black: '#000000', red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00',
  gray: '#808080', grey: '#808080', silver: '#c0c0c0', navy: '#000080', maroon: '#800000', purple: '#800080',
  teal: '#008080', olive: '#808000', orange: '#ffa500', lime: '#00ff00', aqua: '#00ffff', fuchsia: '#ff00ff',
  lightgray: '#d3d3d3', lightgrey: '#d3d3d3', darkgray: '#a9a9a9', darkgrey: '#a9a9a9', whitesmoke: '#f5f5f5' };

/** A CSS colour as #rrggbb, or null when it is not a plain solid colour this checker can read. */
export function parseColor(v) {
  const s = String(v ?? '').trim().toLowerCase().replace(/\s*!important$/, '');
  if (NAMED[s]) return NAMED[s];
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
  if (m) return '#' + (m[1].length === 3 ? m[1].split('').map(c => c + c).join('') : m[1]);
  m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(s);
  if (m) {
    if (m[4] !== undefined && Number(m[4]) < 1) return null;
    const rgb = [m[1], m[2], m[3]].map(Number);
    if (rgb.some(x => x > 255)) return null;
    return '#' + rgb.map(x => x.toString(16).padStart(2, '0')).join('');
  }
  return null;
}

function declarations(text) {
  const out = {};
  for (const part of String(text || '').split(';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return out;
}

const backgroundOf = d => parseColor(d['background-color'] ?? d.background ?? null);

function isLarge(d) {
  const m = /^([\d.]+)(px|pt|rem|em)$/.exec(String(d['font-size'] || '').trim().toLowerCase());
  if (!m) return false;
  const px = Number(m[1]) * ({ px: 1, pt: 4 / 3, rem: 16, em: 16 }[m[2]]);
  const bold = /^(bold|bolder|[7-9]00)$/.test(String(d['font-weight'] || '').trim());
  return px >= 24 || (bold && px >= 18.66);
}

function contrastFinding(fg, bg, large, where) {
  const ratio = contrastRatio(fg, bg);
  const need = large ? 3 : 4.5;
  if (ratio + 1e-9 >= need) return null;
  return { rule: 'contrast', severity: 'error', where,
    message: `Text ${fg} on ${bg} has a contrast of ${ratio.toFixed(2)}:1; ${need}:1 is the minimum for ${large ? 'large' : 'normal'} text (WCAG 1.4.3).` };
}

const attr = (n, name) => n.attrs?.find(a => a.name === name)?.value;
const hasAttr = (n, name) => !!n.attrs?.some(a => a.name === name);
const kids = n => (n.nodeName === 'template' ? n.content?.childNodes : n.childNodes) || [];

function textOf(n) {
  if (n.nodeName === '#text') return n.value;
  if (n.tagName === 'img') return attr(n, 'alt') || '';
  if (n.tagName === 'script' || n.tagName === 'style') return '';
  return kids(n).map(textOf).join('');
}

function accessibleName(n) {
  for (const a of ['aria-label', 'title']) { const v = attr(n, a); if (v && v.trim()) return v.trim(); }
  if (attr(n, 'aria-labelledby')) return '(labelled by another element)';
  return textOf(n).replace(/\s+/g, ' ').trim();
}

const where = n => {
  const id = attr(n, 'id'); const cls = attr(n, 'class');
  return `<${n.tagName}${id ? `#${id}` : ''}${cls ? `.${cls.split(/\s+/)[0]}` : ''}>`;
};

/**
 * Audit one page. Returns { findings: [{rule, severity, message, where}], counts, checked }.
 * Never throws: input that is not HTML gives findings about what is missing.
 */
export function auditPage(html) {
  const findings = [];
  const add = (rule, severity, message, w = null) => findings.push({ rule, severity, message, where: w });
  let doc;
  try { doc = parse(String(html ?? '')); }
  catch (e) { add('parse', 'error', `The page could not be parsed: ${e.message}`); return finish(findings); }

  const all = [];
  const walk = (n, ancestors) => {
    if (n.tagName) all.push({ n, ancestors });
    const next = n.tagName ? ancestors.concat(n) : ancestors;
    for (const c of kids(n)) walk(c, next);
  };
  walk(doc, []);
  const tags = t => all.filter(x => x.n.tagName === t);

  // document level
  const htmlEl = tags('html')[0]?.n;
  if (!htmlEl || !(attr(htmlEl, 'lang') || '').trim()) add('html-lang', 'error', 'The <html> element has no lang attribute; screen readers cannot pick the right voice (WCAG 3.1.1).', '<html>');

  const title = tags('title')[0]?.n;
  const titleText = title ? textOf(title).replace(/\s+/g, ' ').trim() : '';
  if (!titleText) add('title', 'error', 'The page has no <title>; search results and browser tabs show nothing useful.', '<head>');
  else if (titleText.length < 10 || titleText.length > 60) add('title-length', 'warning', `The title is ${titleText.length} characters; 10–60 shows in full in search results.`, '<title>');

  const metas = tags('meta').map(x => x.n);
  const metaNamed = name => metas.find(m => (attr(m, 'name') || '').toLowerCase() === name);
  const desc = metaNamed('description');
  const descText = (desc && attr(desc, 'content') || '').trim();
  if (!descText) add('meta-description', 'warning', 'No <meta name="description">; search engines will make up a snippet.', '<head>');
  else if (descText.length < 50 || descText.length > 160) add('meta-description-length', 'warning', `The description is ${descText.length} characters; 50–160 is what search results show.`, '<meta name="description">');
  if (!metaNamed('viewport')) add('viewport', 'error', 'No <meta name="viewport">; phones will render a desktop-width page shrunk to fit.', '<head>');

  const canonical = tags('link').some(x => (attr(x.n, 'rel') || '').toLowerCase().split(/\s+/).includes('canonical') && attr(x.n, 'href'));
  if (!canonical) add('canonical', 'info', 'No <link rel="canonical">; if this page is served at more than one address, search engines may split its ranking.', '<head>');

  // headings
  const headings = all.filter(x => /^h[1-6]$/.test(x.n.tagName)).map(x => x.n);
  const h1s = headings.filter(h => h.tagName === 'h1');
  if (!h1s.length) add('h1', 'error', 'The page has no <h1>; it has no main heading for search engines or screen readers.', '<body>');
  else if (h1s.length > 1) add('h1', 'warning', `The page has ${h1s.length} <h1> elements; one main heading is clearer.`, where(h1s[1]));
  let prev = 0;
  for (const h of headings) {
    const level = Number(h.tagName[1]);
    if (prev && level > prev + 1) add('heading-order', 'warning', `<${h.tagName}> follows <h${prev}>: a heading level was skipped (WCAG 1.3.1).`, where(h));
    prev = level;
  }

  // images
  for (const { n } of tags('img')) if (!hasAttr(n, 'alt')) add('img-alt', 'error', `An image has no alt attribute (${attr(n, 'src') || 'no src'}); give it alt text, or alt="" if it is decorative (WCAG 1.1.1).`, where(n));

  // form fields
  const labelFor = new Set(tags('label').map(x => attr(x.n, 'for')).filter(Boolean));
  const SKIP_INPUT = new Set(['hidden', 'submit', 'reset', 'button']);
  for (const { n, ancestors } of all.filter(x => ['input', 'select', 'textarea'].includes(x.n.tagName))) {
    const type = (attr(n, 'type') || 'text').toLowerCase();
    if (n.tagName === 'input' && SKIP_INPUT.has(type)) continue;
    if (n.tagName === 'input' && type === 'image') {
      if (!(attr(n, 'alt') || '').trim()) add('form-label', 'error', 'An image button has no alt text.', where(n));
      continue;
    }
    const id = attr(n, 'id');
    const named = (id && labelFor.has(id)) || ancestors.some(a => a.tagName === 'label')
      || ['aria-label', 'aria-labelledby', 'title'].some(a => (attr(n, a) || '').trim());
    if (!named) add('form-label', 'error', `A form field (<${n.tagName}${n.tagName === 'input' ? ` type=${type}` : ''}>) has no label (WCAG 1.3.1, 4.1.2).`, where(n));
  }

  // links and buttons
  for (const { n } of tags('a')) {
    if (!hasAttr(n, 'href')) continue;
    const name = accessibleName(n);
    if (!name) add('link-name', 'error', `A link to ${attr(n, 'href') || '(empty)'} has no text or label (WCAG 2.4.4).`, where(n));
    else if (VAGUE_LINK.test(name)) add('link-text', 'warning', `Link text "${name}" does not say where it goes (WCAG 2.4.4).`, where(n));
  }
  for (const { n } of tags('button')) if (!accessibleName(n)) add('button-name', 'error', 'A button has no text or label (WCAG 4.1.2).', where(n));

  // structured data
  for (const { n } of tags('script')) {
    if ((attr(n, 'type') || '').toLowerCase() !== 'application/ld+json') continue;
    try { JSON.parse(kids(n).map(c => c.value || '').join('')); }
    catch (e) { add('json-ld', 'error', `Structured data (JSON-LD) is not valid JSON: ${e.message}`, '<script type="application/ld+json">'); }
  }

  // contrast — inline styles (background may come from an ancestor's inline style)
  for (const { n, ancestors } of all) {
    const own = declarations(attr(n, 'style'));
    const fg = parseColor(own.color);
    if (!fg) continue;
    let bg = backgroundOf(own);
    for (let i = ancestors.length - 1; !bg && i >= 0; i--) bg = backgroundOf(declarations(attr(ancestors[i], 'style')));
    if (!bg) continue;
    const f = contrastFinding(fg, bg, isLarge(own), where(n));
    if (f) findings.push(f);
  }
  // contrast — single <style> rules that set both colours
  for (const { n } of tags('style')) {
    const css = kids(n).map(c => c.value || '').join('').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
      const d = declarations(m[2]);
      const fg = parseColor(d.color), bg = backgroundOf(d);
      if (!fg || !bg) continue;
      const f = contrastFinding(fg, bg, isLarge(d), `style rule "${m[1].trim().slice(0, 60)}"`);
      if (f) findings.push(f);
    }
  }

  return finish(findings);
}

function finish(findings) {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return { findings, counts, checked: ['html-lang', 'title', 'meta-description', 'viewport', 'canonical', 'h1', 'heading-order', 'img-alt', 'form-label', 'link-name', 'link-text', 'button-name', 'json-ld', 'contrast'] };
}
