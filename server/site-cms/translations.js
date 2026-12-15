// Round 21 (2026-12-12): translation files for the Site CMS, CSV and XLIFF 2.0.
//
// The R21 audit found that a language outside the builder's starter set (Amharic, Afaan Oromo, Mongolian, Armenian)
// had to be typed string by string in the CMS (56 to 84 strings per locale), with no bulk path. The owner (or their
// translator) now exports every string of one locale, fills it in a spreadsheet or a translation tool, and imports it
// back; the CMS shows what will change before anything is written.
//
// Both formats carry, per string: the key (where the string lives; never edited), the English source, the current text
// in the locale (empty when it is not translated yet) and a context note. Only the text column (CSV "current", XLIFF
// <target>) is read back. Pure functions: no file system, no database. Every refusal is a TranslationFileError whose
// message is a plain sentence for the site owner.

export class TranslationFileError extends Error {
  constructor(message) { super(message); this.name = 'TranslationFileError'; this.status = 400; }
}
const fail = m => { throw new TranslationFileError(m); };

// ── CSV (RFC 4180; UTF-8 with a byte-order mark so spreadsheet programs open it as UTF-8) ─────────────────────────────
export const CSV_COLUMNS = ['key', 'english', 'current', 'context'];
// a cell a spreadsheet would run as a formula is written with a leading apostrophe (and read back without it)
const FORMULA_START = /^[=+\-@\t\r]/;
const csvCell = v => {
  let s = String(v ?? '');
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n;]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/** rows: [{ key, english, current, context }] → CSV text. */
export function toCsv(rows) {
  const lines = [CSV_COLUMNS.join(','), ...rows.map(r => CSV_COLUMNS.map(c => csvCell(r[c])).join(','))];
  return `﻿${lines.join('\r\n')}\r\n`;
}

/** CSV text → records (arrays of cells) with the line each starts on. Refuses an unclosed quote. */
function csvRecords(text, delim) {
  const out = [];
  let rec = [], cell = '', i = 0, q = false, line = 1, start = 1, quotedAt = 0;
  const endCell = () => { rec.push(cell); cell = ''; };
  const endRec = () => { endCell(); if (!(rec.length === 1 && rec[0] === '')) out.push({ line: start, cells: rec }); rec = []; };
  while (i < text.length) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i += 2; continue; } q = false; i++; continue; }
      if (ch === '\n') line++;
      cell += ch; i++; continue;
    }
    if (ch === '"' && cell === '') { q = true; quotedAt = line; i++; continue; }
    if (ch === delim) { endCell(); i++; continue; }
    if (ch === '\r') { i++; continue; }
    if (ch === '\n') { endRec(); line++; start = line; i++; continue; }
    cell += ch; i++;
  }
  if (q) fail(`Line ${quotedAt} of the file opens a quote (") that is never closed. Check that line in your spreadsheet and save the file again as CSV.`);
  if (cell !== '' || rec.length) endRec();
  return out;
}

/** CSV text → [{ line, key, text }] (text = the "current" column). */
export function parseCsv(input) {
  let text = String(input ?? '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) fail('The file is empty. Export the translation file again and fill in the "current" column.');
  const head = text.slice(0, text.search(/\r?\n|$/));
  // spreadsheets in some countries save with semicolons or tabs instead of commas
  const delim = [',', ';', '\t'].map(d => [d, head.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const recs = csvRecords(text, delim);
  const cols = recs[0].cells.map(c => c.trim().toLowerCase());
  const keyAt = cols.indexOf('key');
  const textAt = cols.indexOf('current') >= 0 ? cols.indexOf('current') : cols.indexOf('translation');
  if (keyAt < 0 || textAt < 0) fail('This is not a translation file from this CMS: its first line must name the columns key, english, current and context. Export the file again from the Translations panel and fill in the "current" column.');
  return recs.slice(1).map(r => {
    let t = r.cells[textAt] ?? '';
    if (/^'[=+\-@\t\r]/.test(t)) t = t.slice(1);
    return { line: r.line, key: String(r.cells[keyAt] ?? '').trim(), text: t };
  }).filter(r => r.key || r.text);
}

// ── round 24: any CMS table file (opening hours per clinic) in the same CSV dialect ──────────────────────────────────
/** columns + rows ([{ column: value }]) → CSV text (UTF-8 BOM, CRLF, formula-safe cells), like the translation file. */
export function toCsvTable(columns, rows) {
  return `﻿${[columns.join(','), ...rows.map(r => columns.map(c => csvCell(r[c])).join(','))].join('\r\n')}\r\n`;
}
/**
 * CSV text → { columns (lower-case, trimmed), rows: [{ line, cells: { column: value } }] }. Comma, semicolon or tab
 * separated; a cell written with a leading apostrophe against formulas is read back without it.
 */
export function parseCsvTable(input) {
  let text = String(input ?? '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) fail('The file is empty. Export the file again and fill it in.');
  const head = text.slice(0, text.search(/\r?\n|$/));
  const delim = [',', ';', '\t'].map(d => [d, head.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const recs = csvRecords(text, delim);
  const columns = recs[0].cells.map(c => c.trim().toLowerCase());
  const rows = recs.slice(1).map(r => ({ line: r.line, cells: Object.fromEntries(columns.map((c, i) => { let v = r.cells[i] ?? ''; if (/^'[=+\-@\t\r]/.test(v)) v = v.slice(1); return [c, v]; })) }))
    .filter(r => Object.values(r.cells).some(v => String(v).trim()));
  return { columns, rows };
}

// ── XLIFF 2.0 (OASIS XML Localisation Interchange File Format, urn:oasis:names:tc:xliff:document:2.0) ────────────────
// One <unit> per string: name = the key (an id must be an NMTOKEN, so ids are u1, u2, …), a <note> with the context and
// the English source, and one <segment> whose <source> is the English and whose <target> is the current text.
const XML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const xml = s => String(s ?? '').replace(/[&<>"']/g, c => XML_ESC[c]);
const LANG_TAG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
/** { srcLang, trgLang, original, units: [{ key, english, current, context }] } → XLIFF 2.0 text. */
export function toXliff({ srcLang = 'en', trgLang, original = 'site', units }) {
  if (!LANG_TAG.test(trgLang)) throw new TypeError('trgLang must be a language tag');
  const body = units.map((u, i) => `  <unit id="u${i + 1}" name="${xml(u.key)}">
   <notes><note category="context">${xml(u.context)}</note></notes>
   <segment state="${u.current ? 'translated' : 'initial'}">
    <source>${xml(u.english)}</source>
    <target>${xml(u.current)}</target>
   </segment>
  </unit>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<xliff xmlns="urn:oasis:names:tc:xliff:document:2.0" version="2.0" srcLang="${xml(srcLang)}" trgLang="${xml(trgLang)}">
 <file id="f1" original="${xml(original)}">
${body}
 </file>
</xliff>
`;
}

const attrsOf = s => Object.fromEntries([...String(s).matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g)].map(m => [m[1], decode(m[3] ?? m[4] ?? '')]));
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[A-Za-z]+);?/g, (m, e) => {
    if (!m.endsWith(';')) fail('The file has a stray "&" that is not written as &amp;. Save it again from your translation tool.');
    if (e[0] === '#') { const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); if (!(n > 0 && n <= 0x10ffff)) fail('The file has a character reference that is not a valid character.'); return String.fromCodePoint(n); }
    if (!(e in NAMED)) fail(`The file uses the entity "&${e};", which XLIFF files do not define. Save it again from your translation tool.`);
    return NAMED[e];
  });
}
const lineOf = (text, at) => text.slice(0, at).split('\n').length;

/** XLIFF 2.0 text → [{ line, key, text }] for target language trgLang. */
export function parseXliff(input, { trgLang } = {}) {
  let text = String(input ?? '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) fail('The file is empty. Export the translation file again and fill in the targets.');
  // no document type declarations or entities: translation files never need them, and they are how XML files attack readers
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) fail('The file declares a DOCTYPE or entities, which translation files never need. Export a fresh file from this CMS and fill that one.');
  const root = /<xliff\b([^>]*)>/.exec(text);
  if (!root) fail('This is not an XLIFF file (there is no <xliff> element). Export the file again as XLIFF 2.0, or use the CSV file.');
  const ra = attrsOf(root[1]);
  if (ra.version !== '2.0') fail(`This XLIFF file is version ${ra.version || 'unknown'}; the CMS reads XLIFF 2.0. Save it as XLIFF 2.0, or use the CSV file.`);
  if (ra.xmlns && ra.xmlns !== 'urn:oasis:names:tc:xliff:document:2.0') fail('This XLIFF file does not use the XLIFF 2.0 namespace. Save it as XLIFF 2.0, or use the CSV file.');
  if (!/<\/xliff>\s*$/.test(text)) fail('The XLIFF file is cut off: it does not end with </xliff>. Save it again from your translation tool.');
  if (!ra.trgLang) fail('The XLIFF file does not say which language it is in (trgLang). Export a fresh file for this language.');
  if (trgLang && String(ra.trgLang).toLowerCase() !== String(trgLang).toLowerCase()) fail(`This XLIFF file is for ${langName(ra.trgLang)} (${ra.trgLang}), not for ${langName(trgLang)} (${trgLang}). Choose the matching language, or export a file for ${langName(trgLang)}.`);
  const opens = (text.match(/<unit\b/g) || []).length, closes = (text.match(/<\/unit>/g) || []).length;
  if (opens !== closes) fail('The XLIFF file is damaged: a <unit> is not closed. Save it again from your translation tool.');
  const out = [];
  for (const m of text.matchAll(/<unit\b([^>]*)>([\s\S]*?)<\/unit>/g)) {
    const a = attrsOf(m[1]), line = lineOf(text, m.index);
    const key = String(a.name ?? a.id ?? '').trim();
    let target = '', problem = null;
    // round 22: a problem inside one unit (markup, a bad character reference) refuses that unit only, named by its line
    // and key (importTranslations lists it and still applies the others)
    for (const seg of m[2].matchAll(/<segment\b[^>]*>([\s\S]*?)<\/segment>/g)) {
      const t = /<target\b[^>]*?(?:\/>|>([\s\S]*?)<\/target>)/.exec(seg[1]);
      if (!t || t[1] == null) continue;
      if (/</.test(t[1])) { problem = 'the target contains markup (inline codes). Type plain text only.'; break; }
      try { target += decode(t[1]); } catch (e) { if (!(e instanceof TranslationFileError)) throw e; problem = e.message.replace(/^The file /, 'the target ').replace(/ Save it again from your translation tool\.$/, ''); break; }
    }
    out.push(problem ? { line, key, text: '', problem } : { line, key, text: target });
  }
  return out;
}
const langName = code => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch { return code; } };
