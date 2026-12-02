#!/usr/bin/env node
/**
 * Build "Chandra Library": Chandra's finished, checked output as a ZIM book that Project NOMAD's Kiwix serves offline.
 *
 *   node scripts/build-chandra-zim.mjs [--out data/zim] [--python <python with libzim>] [--dry-run]
 *
 * What goes in (only what passed its own checks):
 *   films   — flat, stick and explainer films: title, request, every narrated line, where the facts came from. A
 *             language model wrote the words, so each page says it is a draft no person has reviewed (CLAUDE.md:
 *             the tides explainer contained a factual error).
 *   worlds  — completed walkable worlds, the newest per place (Isle of Skye was built eight times), whole site folder
 *   games   — completed platform games, whole site folder (a picture game has its hero and backdrop beside the page)
 *   skills  — active forged skills: what each does, its examples, its code (each passed its own smoke test)
 *   reports — REA reverse-engineering reports, with their PROVEN / LIKELY / UNVERIFIED labels as written
 * Written with scripts/offline-wiki.py make (libzim). File name chandra_en_library_<YYYY-MM>.zim, the shape NOMAD's
 * library expects. Nothing here touches NOMAD: server/media/chandra-library-sync.js places it (or an operator does).
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MIME = { '.html': 'text/html', '.htm': 'text/html', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.json': 'application/json', '.js': 'application/javascript', '.css': 'text/css', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
const STYLE = `<style>body{font-family:system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;line-height:1.55;color:#1d1d1f}
h1{font-size:1.6rem}h2{margin-top:2rem;border-bottom:1px solid #ddd}.draft{background:#fff4d6;border:1px solid #e0b84a;padding:.6rem .9rem;border-radius:6px}
.meta{color:#666;font-size:.9rem}ol li{margin:.3rem 0}pre{background:#f4f4f6;padding:.8rem;overflow:auto;border-radius:6px}a{color:#0b5cad}</style>`;
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>${STYLE}</head><body>${body}</body></html>`;
const slugOf = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'item';

export function collectBook({ root = ROOT, dataDir = join(root, 'data'), db } = {}) {
  const pages = [], sections = { films: [], worlds: [], games: [], skills: [], reports: [] }, skipped = [];
  const q = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch (e) { skipped.push(`query: ${e.message}`); return []; } };

  // films ------------------------------------------------------------------------------------------------------------
  const cdir = join(dataDir, 'creations');
  for (const id of existsSync(cdir) ? readdirSync(cdir).sort() : []) {
    const f = join(cdir, id, 'lineage.json');
    if (!existsSync(f)) continue;
    let j; try { j = JSON.parse(readFileSync(f, 'utf8')); } catch { skipped.push(`unreadable lineage ${id}`); continue; }
    const style = j.plan?.style;
    if (!['flat', 'stick', 'explainer'].includes(style) || !j.output?.file) continue;
    const shots = j.script?.shots || j.script?.scenes || [];
    const lines = shots.map(s => s.say).filter(Boolean);
    if (!lines.length) { skipped.push(`film ${id}: no narration`); continue; }
    const title = j.script?.title || j.request || id, path = `films/${id}`;
    const facts = j.facts || {};
    const factsLine = facts.source
      ? `Facts looked up in: ${facts.url ? `<a href="${esc(facts.url)}">${esc(facts.source)}</a>` : esc(facts.source)}`
      : `Facts: ${esc(facts.warning || facts.note || facts.why || 'written from the model\'s memory')}`;
    pages.push({ path, title: `${title} (film)`, html: page(title, `<h1>${esc(title)}</h1>
<p class="draft"><b>Draft.</b> A language model wrote these words and no person has reviewed them. Read them before you rely on them.</p>
<p class="meta">A ${esc(style)} film, ${Math.round(j.output.seconds || 0)} s, made ${esc(String(j.madeAt || '').slice(0, 10))}. Asked for: “${esc(j.request)}”.<br>${factsLine}</p>
<h2>What it says</h2><ol>${lines.map(l => `<li>${esc(l)}</li>`).join('')}</ol>`) });
    sections.films.push({ path, title, note: `${style}, ${Math.round(j.output.seconds || 0)} s` });
  }

  // worlds and games: the whole site folder, newest per place ---------------------------------------------------------
  const addSites = (kind, rows) => {
    const seen = new Set();
    for (const r of rows) {
      let spec = {}; try { spec = JSON.parse(r.spec || '{}'); } catch { /* spec is optional */ }
      const name = spec.name || spec.title || r.request || r.slug;
      const key = slugOf(name);
      if (!r.slug || seen.has(key)) continue;
      const dir = join(dataDir, 'sites', r.slug);
      if (!existsSync(join(dir, 'index.html'))) { skipped.push(`${kind} ${r.slug}: no site folder`); continue; }
      seen.add(key);
      for (const file of readdirSync(dir)) {
        const full = join(dir, file);
        if (!statSync(full).isFile() || file === 'page.json') continue;
        const ext = extname(file).toLowerCase(), mimetype = MIME[ext];
        if (!mimetype) { skipped.push(`${kind} ${r.slug}: ${file} (unknown type)`); continue; }
        const path = `${kind}/${r.slug}/${file}`;
        if (file === 'index.html') pages.push({ path, title: `${name} (${kind === 'worlds' ? 'walkable world' : 'game'})`, html: readFileSync(full, 'utf8') });
        else pages.push({ path, file: full, mimetype });
      }
      sections[kind].push({ path: `${kind}/${r.slug}/index.html`, title: name, note: r.request });
    }
  };
  addSites('worlds', q(`SELECT * FROM worlds WHERE status = 'completed' ORDER BY completed_at DESC`));
  addSites('games', q(`SELECT * FROM games WHERE status = 'completed' ORDER BY completed_at DESC`));

  // skills ------------------------------------------------------------------------------------------------------------
  for (const s of q(`SELECT name, description, examples, code, calls FROM forged_skills WHERE status = 'active' ORDER BY name`)) {
    s.name = String(s.name).replace(/^skill\./, ''); // stored as "skill.x" already
    let ex = []; try { ex = JSON.parse(s.examples || '[]'); } catch { /* shown as none */ }
    const path = `skills/${slugOf(s.name)}`;
    // titled in words: Kiwix's search reads "skill.palindrome_checker" as one token, so "palindrome checker" found nothing
    const title = `${s.name.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase())} (skill.${s.name})`;
    pages.push({ path, title, html: page(title, `<h1>${esc(title)}</h1><p>${esc(s.description)}</p>
<p class="meta">A program Chandra wrote, proved by running it, and turned into a tool its agents can call (${s.calls || 0} calls so far). Input is one JSON object on stdin; output one JSON object on stdout.</p>
<h2>Examples</h2>${ex.map(e => `<pre>${esc(JSON.stringify(e.input))}\n→ ${esc(JSON.stringify(e.expect))}</pre>`).join('') || '<p>none</p>'}
<h2>Code</h2><pre>${esc(s.code)}</pre>`) });
    sections.skills.push({ path, title, note: s.description });
  }

  // reports -----------------------------------------------------------------------------------------------------------
  const rdir = join(dataDir, 'rea');
  for (const f of existsSync(rdir) ? readdirSync(rdir).filter(x => x.endsWith('.md')).sort() : []) {
    const md = readFileSync(join(rdir, f), 'utf8'), title = (md.match(/^#\s+(.+)$/m) || [])[1] || f;
    const path = `reports/${f.replace(/\.md$/, '')}`;
    pages.push({ path, title: `${title} (report)`, html: page(title, `<p class="meta">A reverse-engineering report. Claims are labelled PROVEN (a check ran and passed), LIKELY (cites collected facts) or UNVERIFIED.</p><pre style="white-space:pre-wrap">${esc(md)}</pre>`) });
    sections.reports.push({ path, title });
  }

  // the main page -----------------------------------------------------------------------------------------------------
  const NAMES = { films: 'Films (narration and sources)', worlds: 'Walkable worlds', games: 'Games', skills: 'Skills (tested programs)', reports: 'Reports' };
  const list = k => sections[k].length ? `<h2>${NAMES[k]} (${sections[k].length})</h2><ul>${sections[k].map(i => `<li><a href="${esc(i.path)}">${esc(i.title)}</a>${i.note ? ` <span class="meta">— ${esc(String(i.note).slice(0, 120))}</span>` : ''}</li>`).join('')}</ul>` : '';
  pages.unshift({ path: 'index', title: 'Chandra Library', html: page('Chandra Library', `<h1>Chandra Library</h1>
<p>What Chandra-FRAYMUS has made on Vaughn's machines and checked: films with the words they say and where their facts came from, worlds you can walk through, games, the programs it wrote and proved, and its reports. Everything here works with no internet.</p>
<p class="draft">Films were written by a language model; each page says so. Worlds and games ran in a real browser before they were kept. Skills passed their own tests.</p>
${Object.keys(NAMES).map(list).join('')}`) });
  return { pages, sections, skipped };
}

/**
 * What the book says, as one hash: every page's path, title and text, and the bytes of every file a page carries.
 * The ZIM itself differs on every build (its Date), so this is what tells a real change from a rebuild. Pure but for
 * reading the files pages point at.
 */
export function bookSignature(pages) {
  const h = createHash('sha256');
  for (const p of [...pages].sort((a, b) => String(a.path).localeCompare(String(b.path)))) {
    h.update(JSON.stringify([p.path, p.title || '', p.mimetype || '']));
    if (p.html != null) h.update(String(p.html));
    else if (p.file) { try { h.update(readFileSync(p.file)); } catch (e) { h.update(`missing:${p.file}`); } }
    h.update('|');
  }
  return h.digest('hex');
}

export const DEFAULT_PYTHON = process.env.OFFLINE_WIKI_PYTHON || 'F:/Claude-Work/offline-vault/tools/zim-env/Scripts/python.exe';

/**
 * Collect the book and write it as data/zim/chandra_en_library_<YYYY-MM>.zim. `db` is read only. With `dryRun` only
 * collects. Returns the file, its size and SHA-256, the content signature and the counts. Throws when libzim fails.
 */
export function buildBook({ db, outDir = join(ROOT, 'data', 'zim'), python = DEFAULT_PYTHON, now = new Date(), dryRun = false } = {}) {
  const { pages, sections, skipped } = collectBook({ db });
  const month = now.toISOString().slice(0, 7), date = now.toISOString().slice(0, 10);
  const counts = Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.length]));
  const signature = bookSignature(pages);
  // stamped into the main page after hashing, so whoever places the book can read back what Kiwix really serves
  const main = pages.find(p => p.path === 'index');
  if (main) main.html = main.html.replace('<head>', `<head><meta name="chandra-signature" content="${signature}">`);
  const name = `chandra_en_library_${month}`;
  if (dryRun) return { name, pages: pages.length, counts, skipped, signature };
  mkdirSync(outDir, { recursive: true });
  const zim = join(outDir, `${name}.zim`), spec = join(outDir, `${name}.json`);
  rmSync(zim, { force: true }); // libzim's Creator will not write over an existing file: a rebuild replaces it
  writeFileSync(spec, JSON.stringify({
    main: 'index',
    meta: { Name: 'chandra_en_library', Title: 'Chandra Library', Language: 'eng', Date: date, Creator: 'Chandra-FRAYMUS', Publisher: 'Chandra-FRAYMUS',
      Description: 'Films, walkable worlds, games, tested programs and reports made by Chandra-FRAYMUS', Tags: '_ftindex:yes;_category:other;chandra' },
    pages,
  }));
  const r = spawnSync(python, ['-I', join(ROOT, 'scripts', 'offline-wiki.py'), zim, 'make', spec], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0) throw new Error(`libzim failed: ${String(r.stderr || r.error?.message || '').slice(-400)}`);
  // libzim prints its own progress on stdout first; the reader's JSON is the last line
  const made = JSON.parse(r.stdout.trim().split(/\r?\n/).pop()).made;
  const sha256 = createHash('sha256').update(readFileSync(zim)).digest('hex');
  return { name, zim, bytes: statSync(zim).size, sha256, made, pages: pages.length, counts, skipped, signature };
}

function main() {
  const args = process.argv.slice(2), opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  const db = new Database(join(ROOT, 'data', 'chandra.db'), { readonly: true });
  try {
    const r = buildBook({ db, outDir: resolve(opt('--out') || join(ROOT, 'data', 'zim')), python: opt('--python') || DEFAULT_PYTHON, dryRun: args.includes('--dry-run') });
    if (r.dryRun || !r.zim) for (const s of r.skipped) console.log('skipped:', s);
    console.log(JSON.stringify({ ...r, skipped: r.skipped.length }));
  } finally { db.close(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
