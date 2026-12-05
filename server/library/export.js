/**
 * The artifact library's way out (2026-12-04, Vaughn: "make sure chandra allows for export, download and has a complete
 * artifact library"). Everything listed by listArtifacts() (server/hermes/free-tools.js) can leave the machine:
 *
 *   GET /api/library/download?kind=&id=          one item in its own format (a site or a camera take as a .zip folder)
 *   GET /api/library/bundle?kind=&id=            one item + provenance.json + the job folder that made it (script,
 *                                                lineage, checks, refused drafts), as a .zip
 *   GET /api/library/export/estimate?kind=&q=    how many items and bytes an export would hold
 *   GET /api/library/export?kind=&q=&narration=1 every matching item as one .zip with index.json and index.csv
 *
 * ZIPs are written as they are read (stored entries with data descriptors; no compression — video, pictures and audio
 * are already compressed), so a gigabyte export never sits in memory. Plain ZIP, no ZIP64: one export stays under
 * MAX_EXPORT_BYTES and 65,000 entries, and says so before starting when it would not.
 */
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join, basename, extname, relative, sep } from 'node:path';
import { crc32 } from 'node:zlib';
import { db } from '../db.js';
import { listArtifacts, readArtifact, mediaFile, SITES_DIR, CREATIONS_DIR, ARTIFACT_KINDS } from '../hermes/free-tools.js';

export const MAX_EXPORT_BYTES = 3_900_000_000;   // under the 4 GiB a plain ZIP can address
const MAX_ENTRIES = 65_000;
const MEDIA = new Set(['image', 'video', 'audio', 'model']);
const SAFE = /^[\w.-]{1,160}$/;

// ── a ZIP written straight to a stream ────────────────────────────────────────────────────────────────────────────
function dosTime(ms) {
  const d = new Date(ms || Date.now());
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}
export class ZipWriter {
  constructor(out) { this.out = out; this.offset = 0; this.entries = []; }
  async write(buf) { this.offset += buf.length; if (!this.out.write(buf)) await new Promise((resolve, reject) => { this.out.once('drain', resolve); this.out.once('error', reject); }); }
  async begin(name, mtime) {
    if (this.entries.length >= MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} files: export one kind at a time`);
    const n = Buffer.from(name.replace(/\\/g, '/'), 'utf8'), t = dosTime(mtime), h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0808, 6); h.writeUInt16LE(0, 8);   // bit 3: sizes follow; bit 11: UTF-8 name
    h.writeUInt16LE(t.time, 10); h.writeUInt16LE(t.date, 12); h.writeUInt16LE(n.length, 26);
    const e = { name: n, t, at: this.offset, crc: 0, size: 0 };
    await this.write(Buffer.concat([h, n]));
    return e;
  }
  async end(e) {
    const dd = Buffer.alloc(16); dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(e.crc >>> 0, 4); dd.writeUInt32LE(e.size, 8); dd.writeUInt32LE(e.size, 12);
    await this.write(dd); this.entries.push(e);
    if (this.offset > 0xFFFFFFFF) throw new Error('the export passed 4 GiB: export one kind at a time');
  }
  async addBuffer(name, buf, mtime) { const e = await this.begin(name, mtime); e.crc = crc32(buf); e.size = buf.length; await this.write(buf); await this.end(e); }
  async addFile(name, path) {
    const st = statSync(path), e = await this.begin(name, st.mtimeMs);
    for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) { e.crc = crc32(chunk, e.crc); e.size += chunk.length; await this.write(chunk); }
    await this.end(e);
  }
  async addDir(prefix, dir) { for (const f of walk(dir)) await this.addFile(`${prefix}/${relative(dir, f).split(sep).join('/')}`, f); }
  async finish() {
    const start = this.offset;
    for (const e of this.entries) {
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0808, 8); c.writeUInt16LE(0, 10);
      c.writeUInt16LE(e.t.time, 12); c.writeUInt16LE(e.t.date, 14); c.writeUInt32LE(e.crc >>> 0, 16); c.writeUInt32LE(e.size, 20); c.writeUInt32LE(e.size, 24);
      c.writeUInt16LE(e.name.length, 28); c.writeUInt32LE(e.at, 42);
      await this.write(Buffer.concat([c, e.name]));
    }
    const z = Buffer.alloc(22); z.writeUInt32LE(0x06054b50, 0); z.writeUInt16LE(this.entries.length, 8); z.writeUInt16LE(this.entries.length, 10);
    z.writeUInt32LE(this.offset - start, 12); z.writeUInt32LE(start, 16);
    await this.write(z);
  }
}
function walk(dir) { const out = []; for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) out.push(...walk(p)); else if (e.isFile()) out.push(p); } return out; }
const sizeOf = p => { try { const s = statSync(p); return s.isDirectory() ? walk(p).reduce((n, f) => n + statSync(f).size, 0) : s.size; } catch (_) { return 0; } };

// ── what one artifact is on disk ─────────────────────────────────────────────────────────────────────────────────
/** { name, files: [{ path, as }] | dir: { path, as } | text: { body, as } } for one listed item, or null. */
export function artifactSource(kind, id) {
  kind = String(kind || ''); id = String(id || '');
  if (!ARTIFACT_KINDS.includes(kind)) return null;
  if (MEDIA.has(kind)) { const f = mediaFile(kind, id); return f ? { name: id, file: f.path } : null; }
  if (kind === 'site') return SAFE.test(id) && existsSync(join(SITES_DIR, id, 'index.html')) ? { name: id, dir: join(SITES_DIR, id) } : null;
  if (kind === 'take') return /^take-[0-9a-f]{8}$/.test(id) && existsSync(join(CREATIONS_DIR, id, 'take.json')) ? { name: id, dir: join(CREATIONS_DIR, id) } : null;
  if (kind === 'document') {
    const m = /^creations\/([\w.-]{1,120})\/([\w.-]{1,160}\.pdf)$/i.exec(id);
    if (m) { const p = join(CREATIONS_DIR, m[1], m[2]); return existsSync(p) ? { name: m[2], file: p } : null; }
    const u = /^upload\/([\w-]{1,80})$/.exec(id);
    if (u) { try { const r = db.prepare(`SELECT name, path FROM fraymus_os_attachments WHERE id = ?`).get(u[1]); return r && r.path && existsSync(r.path) ? { name: basename(String(r.name || r.path)).replace(/[^\w.() -]+/g, '_'), file: r.path } : null; } catch (_) { return null; } }
    return null;
  }
  if (kind === 'skill') { try { const r = db.prepare(`SELECT name, file FROM forged_skills WHERE id = ?`).get(id); return r && r.file && existsSync(r.file) ? { name: `skill.${r.name}.mjs`, file: r.file } : null; } catch (_) { return null; } }
  const a = readArtifact(kind, id);   // wiki, client, report: a file; draft: text from the database
  if (!a) return null;
  if (a.path) return { name: basename(a.path), file: a.path };
  return { name: `${String(a.title || id).replace(/[^\w.() -]+/g, '_').slice(0, 80)}.md`, text: a.text };
}
export function sourceBytes(src) { return src.file ? sizeOf(src.file) : src.dir ? sizeOf(src.dir) : Buffer.byteLength(src.text || ''); }

/** How it was made: the media record, the job that made it, and that job's folder (script, lineage, checks). */
export function provenanceOf(kind, id) {
  const p = { kind, id };
  try { const m = db.prepare(`SELECT op, prompt, params, source, created_at FROM media_meta WHERE file = ?`).get(id); if (m) p.media = { ...m, params: safeJson(m.params) }; } catch (_) { /* no record */ }
  let folder = null;
  try {
    const like = `%"file":"${id.replace(/[\\%_"]/g, c => `\\${c}`)}"%`;
    const j = db.prepare(`SELECT id, request, kind, style, status, title, output, source, agent_id, seconds, created_at, completed_at FROM creation_jobs WHERE output LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 1`).get(like);
    if (j) { const out = safeJson(j.output); p.job = { ...j, output: out }; if (out && out.folder) folder = out.folder; }
  } catch (_) { /* no job */ }
  const pf = p.media?.params?.folder;
  if (!folder && typeof pf === 'string') folder = pf;
  if (kind === 'take') folder = join(CREATIONS_DIR, id);
  const inside = f => f && existsSync(f) && relative(CREATIONS_DIR, f) && !relative(CREATIONS_DIR, f).startsWith('..');
  if (inside(folder)) p.folder = folder;
  // a film made from a camera take: the take (path + colour, clay, depth) is part of how it was made
  const tk = p.media?.params?.take;
  if (typeof tk === 'string' && /^take-[0-9a-f]{8}$/.test(tk) && inside(join(CREATIONS_DIR, tk)) && kind !== 'take') p.takeFolder = join(CREATIONS_DIR, tk);
  return p;
}
function safeJson(s) { try { return typeof s === 'string' ? JSON.parse(s) : s; } catch (_) { return s; } }

// ── responses ───────────────────────────────────────────────────────────────────────────────────────────────────
const INLINE_TEXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.yaml', '.yml', '.xml', '.js', '.mjs', '.ts', '.py', '.java', '.c', '.cpp', '.h', '.cs', '.go', '.rs', '.rb', '.sh', '.ps1', '.sql', '.ini', '.toml', '.html', '.htm', '.css']);
export const inlineDocument = name => { const e = extname(String(name)).toLowerCase(); return e === '.pdf' ? 'pdf' : INLINE_TEXT.has(e) ? 'text' : null; };
function attachment(res, name, type) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
}
async function addSource(zip, src, prefix) {
  if (src.file) await zip.addFile(`${prefix}${src.name}`, src.file);
  else if (src.dir) await zip.addDir(`${prefix}${src.name}`, src.dir);
  else await zip.addBuffer(`${prefix}${src.name}`, Buffer.from(src.text || '', 'utf8'));
}
const EXPORT_LIMIT = 100_000;
function exportItems({ kind, q, narration }) {
  const r = listArtifacts({ kind: kind || null, q: q || '', limit: EXPORT_LIMIT });
  let items = r.artifacts;
  // the unfiltered listing keeps only the newest narration clips; an export of audio, or narration=1, takes them all
  if (!kind && narration) items = items.concat(listArtifacts({ kind: 'audio', limit: EXPORT_LIMIT }).artifacts.filter(a => !items.some(b => b.kind === a.kind && b.id === a.id)));
  return items.map(a => ({ a, src: artifactSource(a.kind, a.id) })).filter(x => x.src);
}
export function estimateExport(opts) {
  const items = exportItems(opts);
  const bytes = items.reduce((n, x) => n + sourceBytes(x.src), 0);
  const byKind = {};
  for (const x of items) { const k = byKind[x.a.kind] || (byKind[x.a.kind] = { items: 0, bytes: 0 }); k.items++; k.bytes += sourceBytes(x.src); }
  return { items: items.length, bytes, byKind, fits: bytes < MAX_EXPORT_BYTES, maxBytes: MAX_EXPORT_BYTES };
}
const csvCell = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

export function installLibraryRoutes(app) {
  const kindOf = q => (ARTIFACT_KINDS.includes(String(q.kind || '')) ? String(q.kind) : null);
  app.get('/api/library/download', (req, res, next) => {
    try {
      const kind = String(req.query.kind || ''), id = String(req.query.id || ''), src = artifactSource(kind, id);
      if (!src) return res.status(404).json({ error: 'artifact not found' });
      // inline=1 (documents only): a PDF opens in the browser's viewer, a text file as plain text — never as HTML, so an
      // uploaded page cannot run; anything else still downloads
      if (src.file && req.query.inline === '1' && kind === 'document') {
        const ext = extname(src.name).toLowerCase(), type = ext === '.pdf' ? 'application/pdf' : INLINE_TEXT.has(ext) ? 'text/plain; charset=utf-8' : null;
        if (type) {
          res.setHeader('Content-Type', type); res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Content-Disposition', `inline; filename="${String(src.name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"`);
          if (type.startsWith('text/')) res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
          return res.sendFile(src.file, err => { if (err && !res.headersSent) next(err); });
        }
      }
      if (src.file) { attachment(res, src.name, mediaFile(kind, id)?.mime || (extname(src.name) === '.pdf' ? 'application/pdf' : 'application/octet-stream')); return res.sendFile(src.file, err => { if (err && !res.headersSent) next(err); }); }
      if (src.text != null) { attachment(res, src.name, 'text/markdown; charset=utf-8'); return res.end(src.text); }
      attachment(res, `${src.name}.zip`, 'application/zip');
      const zip = new ZipWriter(res);
      zip.addDir(src.name, src.dir).then(() => zip.finish()).then(() => res.end(), e => { console.error('[library] download:', e.message); res.destroy(e); });
    } catch (e) { next(e); }
  });
  app.get('/api/library/bundle', (req, res, next) => {
    try {
      const kind = String(req.query.kind || ''), id = String(req.query.id || ''), src = artifactSource(kind, id);
      if (!src) return res.status(404).json({ error: 'artifact not found' });
      const prov = provenanceOf(kind, id);
      attachment(res, `${src.name.replace(/\.[^.]+$/, '')}-bundle.zip`, 'application/zip');
      const zip = new ZipWriter(res);
      (async () => {
        await addSource(zip, src, 'artifact/');
        await zip.addBuffer('provenance.json', Buffer.from(JSON.stringify({ ...prov, folder: prov.folder ? relative(CREATIONS_DIR, prov.folder) : null, takeFolder: prov.takeFolder ? relative(CREATIONS_DIR, prov.takeFolder) : null, exportedAt: new Date().toISOString() }, null, 2)));
        if (prov.folder && !(src.dir && src.dir === prov.folder)) await zip.addDir(`made-in/${basename(prov.folder)}`, prov.folder);
        if (prov.takeFolder) await zip.addDir(`made-from/${basename(prov.takeFolder)}`, prov.takeFolder);
        await zip.finish();
      })().then(() => res.end(), e => { console.error('[library] bundle:', e.message); res.destroy(e); });
    } catch (e) { next(e); }
  });
  app.get('/api/library/export/estimate', (req, res, next) => {
    try { res.json(estimateExport({ kind: kindOf(req.query), q: String(req.query.q || '').slice(0, 80), narration: req.query.narration === '1' })); } catch (e) { next(e); }
  });
  app.get('/api/library/export', (req, res, next) => {
    try {
      const opts = { kind: kindOf(req.query), q: String(req.query.q || '').slice(0, 80), narration: req.query.narration === '1' };
      const items = exportItems(opts), bytes = items.reduce((n, x) => n + sourceBytes(x.src), 0);
      if (bytes >= MAX_EXPORT_BYTES) return res.status(413).json({ error: `this export would hold ${(bytes / 1e9).toFixed(2)} GB; one ZIP can hold ${(MAX_EXPORT_BYTES / 1e9).toFixed(1)} GB. Export one kind at a time.`, bytes, ...estimateExport(opts) });
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      attachment(res, `chandra-library-${opts.kind || 'all'}-${stamp}.zip`, 'application/zip');
      const zip = new ZipWriter(res);
      (async () => {
        const index = [], used = new Set();
        for (const { a, src } of items) {
          let prefix = `${a.kind}/`, name = src.name;
          for (let k = 2; used.has(prefix + name); k++) name = src.name.replace(/(\.[^.]+)?$/, m => `-${k}${m}`);
          used.add(prefix + name);
          await addSource(zip, { ...src, name }, prefix);
          index.push({ kind: a.kind, id: a.id, title: a.title, made: new Date(a.at || 0).toISOString(), op: a.op || null, prompt: a.prompt || null, path: prefix + name + (src.dir ? '/' : ''), bytes: sourceBytes(src) });
        }
        await zip.addBuffer('index.json', Buffer.from(JSON.stringify({ exportedAt: new Date().toISOString(), kind: opts.kind || 'all', query: opts.q || null, items: index }, null, 2)));
        const cols = ['kind', 'id', 'title', 'made', 'op', 'prompt', 'path', 'bytes'];
        await zip.addBuffer('index.csv', Buffer.from([cols.join(','), ...index.map(r => cols.map(c => csvCell(r[c])).join(','))].join('\r\n')));
        await zip.finish();
      })().then(() => res.end(), e => { console.error('[library] export:', e.message); res.destroy(e); });
    } catch (e) { next(e); }
  });
}
