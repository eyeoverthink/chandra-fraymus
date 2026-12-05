/**
 * Files attached to a home-screen command.
 *
 * Pictures and clips are saved straight onto the shelf (data/media, data/video) under a bare name, so every
 * Looks tool (`looks.convert {file}`, `looks.animate`, `looks.layers`, …) and the image tools take them as they
 * are. Documents and audio go to data/uploads. The agent never gets bytes in its prompt: it gets each file's
 * name, type, size and id, and reads or absorbs a file with `attachment.read` / `attachment.absorb`, which
 * reuse the parsers that already exist (documents/parse.js for PDF and ZIP-based Office files, the Windows OCR
 * engine for pictures, the STT cascade for audio). Nothing here leaves the machine.
 */
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { DATA_DIR } from '../config.js';

// one page of attachment.read; the tool declares maxResultChars so a page (with its JSON) passes the fleet harness
// bound whole (fleet/runtime.js caps any tool at 16,000). Most documents fit in one page, so a small model needs one call.
export const READ_PAGE_CHARS = 12000;
export const READ_RESULT_CHARS = 14000;
export const ATTACHMENT_LIMITS = Object.freeze({ maxFiles: 8, maxBytes: 25 * 1024 * 1024 });

// extension → [kind, mime]. Anything not listed is refused by name.
const TYPES = {
  png: ['image', 'image/png'], jpg: ['image', 'image/jpeg'], jpeg: ['image', 'image/jpeg'], webp: ['image', 'image/webp'], gif: ['image', 'image/gif'],
  mp4: ['video', 'video/mp4'], webm: ['video', 'video/webm'], mov: ['video', 'video/quicktime'], mkv: ['video', 'video/x-matroska'],
  wav: ['audio', 'audio/wav'], mp3: ['audio', 'audio/mpeg'], ogg: ['audio', 'audio/ogg'], m4a: ['audio', 'audio/mp4'], flac: ['audio', 'audio/flac'],
  pdf: ['document', 'application/pdf'],
  docx: ['document', 'application/zip'], xlsx: ['document', 'application/zip'], pptx: ['document', 'application/zip'], odt: ['document', 'application/zip'], zip: ['document', 'application/zip'],
};
const TEXT_EXT = ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'html', 'htm', 'xml', 'yaml', 'yml', 'log', 'ini', 'toml',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'c', 'h', 'cpp', 'cs', 'go', 'rs', 'rb', 'php', 'sh', 'ps1', 'sql', 'css', 'srt', 'vtt'];
for (const ext of TEXT_EXT) TYPES[ext] = ['text', 'text/plain'];

export function attachmentType(name) {
  const ext = extname(String(name || '')).slice(1).toLowerCase();
  const found = TYPES[ext];
  return found ? { ext, kind: found[0], mime: found[1] } : null;
}

/** A display-safe name: no folders, no control characters, at most 120 characters. */
export function cleanName(name) {
  const base = basename(String(name || 'file').replace(/\\/g, '/')).replace(/[\x00-\x1f<>:"|?*]/g, '').trim();
  return (base || 'file').slice(-120);
}

const stampName = (id, ext) => `${Date.now()}-att-${id.slice(4, 12)}.${ext}`;

// PDF pages with less text than this are pictures of text (scans, slides): render and OCR them, at most this many per file
export const PDF_OCR_MIN_CHARS = 40;
export const PDF_OCR_MAX_PAGES = 12;

/**
 * Join a parsed PDF's pages, reading the ones without a text layer by OCR.
 * `spans` come from documents/worker.js ({page, start, end} into `text`); `ocrPage(n)` returns that page's OCR text.
 */
export async function pdfTextWithOcr(doc, ocrPage, { minChars = PDF_OCR_MIN_CHARS, maxPages = PDF_OCR_MAX_PAGES } = {}) {
  const pages = typeof doc.pages === 'number' ? doc.pages : 0;
  const byPage = new Map();
  for (const span of doc.spans || []) if (span.page) byPage.set(span.page, (byPage.get(span.page) || '') + (doc.text || '').slice(span.start, span.end));
  const thin = [];
  for (let n = 1; n <= pages; n += 1) if ((byPage.get(n) || '').replace(/\s+/g, '').length < minChars) thin.push(n);
  if (!thin.length) return { text: doc.text || '', ocrPages: [], skippedPages: [] };
  const tried = thin.slice(0, maxPages), ocrPages = [], failures = [];
  const ocrText = new Map();
  for (const n of tried) {
    try { const t = String(await ocrPage(n) || '').trim(); if (t) { ocrText.set(n, t); ocrPages.push(n); } }
    catch (error) { failures.push(`page ${n}: ${String(error.message).slice(0, 120)}`); }
  }
  const parts = [];
  for (let n = 1; n <= pages; n += 1) {
    const own = (byPage.get(n) || '').trim();
    const read = ocrText.get(n);
    if (read) parts.push(`[Page ${n} — read by OCR]\n${read}${own ? `\n${own}` : ''}`);
    else if (own) parts.push(own);
  }
  return { text: parts.join('\n\n'), ocrPages, skippedPages: thin.slice(maxPages), failures };
}

/** Audio → text with faster-whisper on a worker machine (kind "transcribe"), or null with a note when none can take it. */
async function defaultTranscribeOnWorker(row, bytes) {
  const { pickWorker, runOnWorker } = await import('../media/workers.js');
  const picked = await pickWorker('transcribe');
  if (!picked.worker) return { text: null, note: `no machine can run Whisper (${String(picked.why).slice(0, 160)})` };
  const outDir = join(DATA_DIR, 'uploads', `${row.id}-transcript`);
  mkdirSync(outDir, { recursive: true });
  const r = await runOnWorker(picked.worker, { id: `${row.id}-stt`, kind: 'transcribe', spec: {}, files: { [`audio.${row.ext}`]: bytes }, purpose: `transcript of attachment ${row.name}` },
    { outDir, timeoutMs: 900_000 });
  const f = r.outputs.find(o => o.name === 'transcript.json');
  if (!f) throw new Error('the worker sent no transcript');
  const segs = JSON.parse(readFileSync(f.path, 'utf8'));
  return { text: segs.map(s => s.text).join(' ').replace(/\s+/g, ' '), by: picked.worker.name };
}

/** A camera take saved from a walkable world ("Save take"): JSON whose kind is "chandra-take". Read from the file's start only. */
export function isTakeFile(row) {
  if (!row || row.kind !== 'text' || !/\.json$/i.test(row.name || '')) return false;
  try { const fd = openSync(row.path, 'r'), buf = Buffer.alloc(400); const n = readSync(fd, buf, 0, 400, 0); closeSync(fd); return /"kind"\s*:\s*"chandra-take"/.test(buf.subarray(0, n).toString('utf8')); }
  catch (e) { console.error('[attachments] isTakeFile:', e.message); return false; }
}

export function createAttachmentStore({ db, dataDir = DATA_DIR, renderPdfPage = null, ocrImage = null, transcribeOnWorker = null }) {
  const cache = new Map();   // id → read result: OCR of a scanned PDF takes seconds a page; paging must not repeat it
  const dirs = { image: join(dataDir, 'media'), video: join(dataDir, 'video'), other: join(dataDir, 'uploads') };
  db.exec(`CREATE TABLE IF NOT EXISTS fraymus_os_attachments (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL, ext TEXT NOT NULL,
    bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL, shelf_file TEXT, absorbed INTEGER DEFAULT 0, created_at INTEGER NOT NULL)`);

  function save({ buffer, name }) {
    const clean = cleanName(name);
    const type = attachmentType(clean);
    if (!type) throw Object.assign(new Error(`${clean}: this file type is not supported. Pictures, video, audio, PDF, Office files, ZIP and text files are.`), { status: 415 });
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw Object.assign(new Error(`${clean} is empty`), { status: 400 });
    if (buffer.length > ATTACHMENT_LIMITS.maxBytes) throw Object.assign(new Error(`${clean} is larger than ${ATTACHMENT_LIMITS.maxBytes / 1048576} MB`), { status: 413 });
    const id = `att_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const onShelf = type.kind === 'image' || type.kind === 'video';
    const dir = onShelf ? dirs[type.kind] : dirs.other;
    mkdirSync(dir, { recursive: true });
    const file = stampName(id, type.ext);
    const path = join(dir, file);
    writeFileSync(path, buffer);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    db.prepare(`INSERT INTO fraymus_os_attachments (id, name, kind, mime, ext, bytes, sha256, path, shelf_file, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, clean, type.kind, type.mime, type.ext, buffer.length, sha256, path, onShelf ? file : null, Date.now());
    return get(id);
  }

  function get(id) {
    const row = db.prepare(`SELECT id, name, kind, mime, ext, bytes, sha256, path, shelf_file AS shelfFile, absorbed, created_at AS createdAt
      FROM fraymus_os_attachments WHERE id = ?`).get(String(id || ''));
    return row || null;
  }

  /** The attachments a command names, in order; an unknown id is an error the person sees. */
  function resolve(ids) {
    if (ids == null) return [];
    if (!Array.isArray(ids)) throw Object.assign(new Error('attachments must be a list of attachment ids'), { status: 400 });
    if (ids.length > ATTACHMENT_LIMITS.maxFiles) throw Object.assign(new Error(`at most ${ATTACHMENT_LIMITS.maxFiles} files per command`), { status: 400 });
    return [...new Set(ids.map(String))].map(id => {
      const row = get(id);
      if (!row || !existsSync(row.path)) throw Object.assign(new Error(`attachment ${id} not found`), { status: 404 });
      return row;
    });
  }

  /** What the agent is told about the files: enough to pick a tool, nothing it could mistake for content. */
  function describe(rows) {
    if (!rows.length) return '';
    const lines = rows.map(row => {
      const size = row.bytes < 1048576 ? `${(row.bytes / 1024).toFixed(1)} KB` : `${(row.bytes / 1048576).toFixed(2)} MB`;
      const how = {
        image: `shelf file "${row.shelfFile}" — pass it as {"file": "${row.shelfFile}"} to looks.convert (e.g. look "8bit"), looks.animate, looks.layers, looks.vector, looks.motion or looks.avatar; attachment.read reads any text in it (OCR)`,
        video: `shelf file "${row.shelfFile}" — pass it as {"file": "${row.shelfFile}"} to looks.convert, looks.vector or looks.extend`,
        audio: 'attachment.read transcribes it',
        document: 'attachment.read returns its text; attachment.absorb stores it in your memory',
        text: 'attachment.read returns its text; attachment.absorb stores it in your memory',
      }[row.kind];
      if (isTakeFile(row)) return `- ${row.name} (a CAMERA TAKE recorded in a walkable world, ${size}) — attachment id ${row.id}; it is a camera path, not data to summarise: to make a video from it call world.film_take with {"attachment": "${row.id}", "prompt": what the film should look like}.`;
      return `- ${row.name} (${row.kind}, ${row.mime}, ${size}) — attachment id ${row.id}; ${how}.`;
    });
    return `[Attached files — the person attached these to this message. Use the attachment id or shelf file named; never invent file contents, read them with a tool.]\n${lines.join('\n')}`;
  }

  /** The file's text: read for text, parsed for PDF/Office/ZIP, OCR for pictures, transcribed for audio. */
  async function readText(id, { signal } = {}) {
    if (cache.has(id)) return cache.get(id);
    const result = await readUncached(id, { signal });
    cache.set(id, result);
    if (cache.size > 20) cache.delete(cache.keys().next().value);
    return result;
  }

  async function ocrPng(png, mimeType = 'image/png') {
    if (ocrImage) return ocrImage(png, mimeType);
    const { ocrRecognize } = await import('../media/ocr-engine.js');
    return (await ocrRecognize(png, { mimeType })).text || '';
  }

  async function readUncached(id, { signal } = {}) {
    const row = get(id);
    if (!row || !existsSync(row.path)) throw Object.assign(new Error(`attachment ${id} not found`), { status: 404 });
    const bytes = readFileSync(row.path);
    if (row.kind === 'text') return { row, text: bytes.toString('utf8'), method: 'text' };
    if (row.kind === 'document') {
      const { parseDocument } = await import('../documents/parse.js');
      const doc = await parseDocument(bytes, row.mime, { signal });
      const pages = typeof doc.pages === 'number' ? doc.pages : undefined;
      if (row.mime !== 'application/pdf') return { row, text: doc.text || '', method: 'zip', warnings: doc.warnings || [] };
      const render = renderPdfPage || (await import('../ocr/pdf.js')).renderPdfPage;
      const read = await pdfTextWithOcr(doc, async n => ocrPng((await render(bytes, n, { signal })).png));
      const warnings = (doc.warnings || []).filter(w => !/no OCR is performed|have no extractable text/.test(w));
      if (read.ocrPages.length) warnings.push(`${read.ocrPages.length === 1 ? 'Page' : 'Pages'} ${read.ocrPages.join(', ')} had no text layer and ${read.ocrPages.length === 1 ? 'was' : 'were'} read by OCR; check names and numbers from ${read.ocrPages.length === 1 ? 'it' : 'them'}.`);
      if (read.skippedPages.length) warnings.push(`${read.skippedPages.length} more page(s) without a text layer were not read (OCR is limited to ${PDF_OCR_MAX_PAGES} pages per file).`);
      if (read.failures?.length) warnings.push(`OCR failed on ${read.failures.length} page(s): ${read.failures.slice(0, 2).join('; ')}`);
      return { row, text: read.text, method: read.ocrPages.length ? 'pdf+ocr' : 'pdf', warnings, pages, ocrPages: read.ocrPages };
    }
    if (row.kind === 'image') {
      if (!['image/png', 'image/jpeg'].includes(row.mime)) throw new Error(`OCR reads PNG and JPEG; ${row.name} is ${row.mime}. Convert it first or describe what you need.`);
      return { row, text: await ocrPng(bytes, row.mime), method: 'ocr' };
    }
    if (row.kind === 'audio') {
      // Whisper on a worker first (fraymus-home has faster-whisper; this PC may only have Windows SAPI, which turned a
      // clear narration into "Blasted clinically minor you love your" at confidence 0.06), then the local cascade.
      const notes = [];
      try {
        const heard = await (transcribeOnWorker || defaultTranscribeOnWorker)(row, bytes);
        if (heard?.text?.trim()) return { row, text: heard.text.trim(), method: `whisper:${heard.by}`, warnings: [] };
        if (heard?.note) notes.push(heard.note);
      } catch (error) { notes.push(`Whisper on a worker failed (${String(error.message).slice(0, 160)})`); }
      const { sttTranscribe } = await import('../media/stt-engine.js');
      const result = await sttTranscribe(row.path);
      const text = String(result.transcript ?? result.text ?? '').trim();
      const confidence = typeof result.confidence === 'number' ? result.confidence : null;
      const warnings = notes.map(n => `${n}; used this machine's speech engine instead.`);
      if (confidence != null && confidence < 0.5) warnings.push(`The local speech engine (${result.engine || 'local'}) is unsure of this transcript (confidence ${confidence.toFixed(2)}): it may be wrong. Say so rather than relying on it.`);
      return { row, text, method: `stt:${result.engine || 'local'}`, warnings, ...(confidence != null ? { confidence } : {}) };
    }
    throw new Error(`${row.name} is a ${row.kind}; it has no text to read. Use it as shelf file "${row.shelfFile}" with a Looks tool.`);
  }

  const markAbsorbed = id => db.prepare('UPDATE fraymus_os_attachments SET absorbed = absorbed + 1 WHERE id = ?').run(id);
  return { save, get, resolve, describe, readText, markAbsorbed, dirs };
}

/** Split text into memory-sized pieces at paragraph or sentence ends. */
export function chunkText(text, size = 1500, max = 40) {
  const clean = String(text || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  const out = [];
  let rest = clean;
  while (rest && out.length < max) {
    if (rest.length <= size) { out.push(rest); break; }
    let cut = rest.lastIndexOf('\n\n', size);
    if (cut < size * 0.5) cut = rest.lastIndexOf('. ', size) + 1;
    if (cut < size * 0.5) cut = size;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return { chunks: out.filter(Boolean), truncated: !!rest && out.length >= max };
}

/** Fleet tools so every agent can use what a person attached (all local; nothing leaves the machine). */
export function createAttachmentTools(store, { storeMemory } = {}) {
  const idParam = { type: 'string', maxLength: 40, description: 'The attachment id from the [Attached files] list, e.g. att_1a2b3c…' };
  return [
    {
      name: 'attachment.read',
      group: 'attachment',
      risk: 'safe',
      maxResultChars: READ_RESULT_CHARS,
      description: 'Read a file the person attached: the text of a PDF, Word/Excel/PowerPoint, text or code file, the words in a picture (OCR), or a transcript of audio. Use this to summarise, analyse or answer questions about an attached document. Returns up to 12000 characters; for a longer file it gives nextOffset — call again with it to read on.',
      parameters: { type: 'object', properties: { id: idParam, offset: { type: 'integer', description: 'Character to start from (0 = the beginning; use nextOffset from the previous call)' } }, required: ['id'] },
      execute: async ({ args }) => {
                const { row, text, method, warnings, pages } = await store.readText(String(args.id));
        const start = Math.min(text.length, Math.max(0, parseInt(args.offset, 10) || 0));
        const end = Math.min(text.length, start + READ_PAGE_CHARS);
        const more = end < text.length;
        return { id: row.id, name: row.name, kind: row.kind, method, ...(pages ? { pages } : {}), totalChars: text.length,
          from: start, to: end, text: text.slice(start, end),
          ...(more ? { nextOffset: end, note: `Part ${Math.floor(start / READ_PAGE_CHARS) + 1} of ${Math.ceil(text.length / READ_PAGE_CHARS)}. Call attachment.read again with offset ${end} to read on; read every part before summarising the whole file.` } : { note: 'End of file.' }),
          ...(warnings?.length && start === 0 ? { warnings: warnings.slice(0, 2).map(w => String(w).slice(0, 200)) } : {}),
          ...(!text.trim() ? { note: 'No text was found in this file (a scanned PDF or a picture without words reads empty).' } : {}) };
      },
    },
    {
      name: 'attachment.absorb',
      group: 'attachment',
      risk: 'safe',
      description: 'Absorb an attached document into your long-term memory: its text is split into pieces and stored so you (and later runs) can recall it. Use when the person asks you to learn, remember, absorb or study a file.',
      parameters: { type: 'object', properties: { id: idParam, note: { type: 'string', maxLength: 300, description: 'Optional one-line description of what the file is' } }, required: ['id'] },
      execute: async ({ args }, ctx) => {
        if (!storeMemory) throw new Error('memory store unavailable');
        const agentId = ctx?.agentId || 'system';
        const { row, text, method } = await store.readText(String(args.id));
        if (!text.trim()) return { absorbed: 0, name: row.name, note: 'No text was found to absorb.' };
        const { chunks, truncated } = chunkText(text);
        chunks.forEach((chunk, i) => storeMemory(agentId, 'document', `attachment:${row.id}:${i + 1}`,
          `[${row.name}${args.note ? ` — ${String(args.note).slice(0, 300)}` : ''}, part ${i + 1}/${chunks.length}]\n${chunk}`, { confidence: 0.9, source: 'attachment' }));
        store.markAbsorbed?.(row.id);
        return { absorbed: chunks.length, agentId, name: row.name, method, chars: text.length, truncated,
          ...(truncated ? { note: `Only the first ${chunks.length} pieces were stored.` } : {}) };
      },
    },
  ];
}
